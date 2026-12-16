/**
 * Scoped runtime state, concurrency locks, MCP/agent context preparation,
 * runtime event publication, and dynamic adapter subscription wiring for
 * `ProviderService`.
 *
 * @module providerService/serviceRuntime
 */
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import {
  checkProjectScript,
  projectScriptCwd,
  projectScriptRuntimeEnv,
} from "@t3tools/shared/projectScripts";
import { isAgentBuilderThreadId } from "@t3tools/shared/vmAgents";
import {
  type MessageId,
  type ModelAccessPolicy,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type ProviderPendingContextRecovery,
  type ProviderRuntimeEvent,
  type ProviderSendTurnInput,
  type ProviderSession,
  type ProviderTurnAdeInjection,
  type RuntimeMode,
  type ThreadId,
  isVibeAdvisorThreadId,
  isVibeDeployThreadId,
  isVibeReleaseThreadId,
  isVibeReviewThreadId,
  isVibeWorkerThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as NodeOS from "node:os";

import { ServerConfig } from "../../../config.ts";
import { isForbiddenWorkspaceRootPath } from "../../../fileView.ts";
import { makeKeyedSemaphore } from "../../../keyedSemaphore.ts";
import * as McpProviderSession from "../../../mcp/McpProviderSession.ts";
import * as McpSessionRegistry from "../../../mcp/McpSessionRegistry.ts";
import { createMcpShellBridge, removeMcpShellBridge } from "../../../mcp/McpShellBridge.ts";
import { AgentMessages } from "../../../messages/AgentMessages.ts";
import { increment, providerRuntimeEventsTotal } from "../../../observability/Metrics.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentCollaborationStore } from "../../../persistence/Services/VmAgentCollaborations.ts";
import { VibeStore } from "../../../persistence/Services/VibeStore.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import { VibeInactiveOwnerError } from "../../../vibe/processRegistry.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import * as AnalyticsService from "../../../telemetry/AnalyticsService.ts";
import {
  validateVibeDeployExecution,
  vibeDirectoryIdentity,
} from "../../../vibe/vibeRepository.ts";
import { resolveOwningVmAgent } from "../../../vm/owningAgent.ts";
import { VM_AGENT_MANAGE_AGENTS_CAPABILITY } from "../../../vm/VmAgentCollaboration.ts";
import { boundVmAgentClaudeRules, resolveVmAgentRulesPath } from "../../../vm/VmAgentRules.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterRequestError,
  type ProviderValidationError,
  VIBE_DEPLOY_ADMISSION_OPERATION,
} from "../../Errors.ts";
import { ProjectCheckStore } from "../../projectCheckHook.ts";
import * as SessionAgentContext from "../../sessionAgentContext.ts";
import { SollaSkillsStore } from "../../sollaSkills.ts";
import type { ProviderAdapterShape } from "../../Services/ProviderAdapter.ts";
import * as ProviderAdapterRegistry from "../../Services/ProviderAdapterRegistry.ts";
import * as ProviderSessionDirectory from "../../Services/ProviderSessionDirectory.ts";
import {
  SharedBackendPoolManager,
  type SharedBackendThreadRoutingInput,
} from "../../sharedBackend/SharedBackendPoolManager.ts";
import {
  deliverSharedBackendHostEvent,
  isAccountWideRuntimeEvent,
} from "../../sharedBackend/hostThreads.ts";
import type { SharedMuxHistoryMessage } from "../../sharedBackend/types.ts";
import * as ProviderEventLoggers from "../ProviderEventLoggers.ts";
import {
  correlateRuntimeEventWithInstance,
  pendingContextRecoveriesMatch,
  pendingContextRecoveryIdentityMatches,
  readPendingContextRecovery,
  toRuntimePayloadFromSession,
  toRuntimeStatus,
  toValidationError,
  type ProviderServiceLiveOptions,
  type SessionRuntimePayloadExtra,
} from "./bindingHelpers.ts";

export interface PendingTurnAnalyticsEntry {
  readonly adeInjection: ProviderTurnAdeInjection;
  readonly automatedKind?: string;
}

export const makeProviderServiceRuntime = Effect.fnUntraced(function* (
  options?: ProviderServiceLiveOptions,
) {
  const analytics = yield* Effect.service(AnalyticsService.AnalyticsService);
  const eventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
  // Options-provided logger wins (test overrides); otherwise we take whatever
  // the `ProviderEventLoggers` tag exposes — `undefined` means "no canonical
  // log writer is attached", which downstream code already handles as a
  // no-op.
  const canonicalEventLogger = options?.canonicalEventLogger ?? eventLoggers.canonical;

  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistry;
  const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
  const sharedBackendPoolManager = Option.getOrUndefined(
    yield* Effect.serviceOption(SharedBackendPoolManager),
  );
  const projectCheckStore = Option.getOrUndefined(yield* Effect.serviceOption(ProjectCheckStore));
  const sollaSkillsStore = Option.getOrUndefined(yield* Effect.serviceOption(SollaSkillsStore));
  const vibeStore = Option.getOrUndefined(yield* Effect.serviceOption(VibeStore));
  const validateDeployAdmission = Effect.fn("ProviderService.validateVibeDeploy")(function* (
    threadId: ThreadId,
    cwd: string | undefined,
  ) {
    if (!isVibeDeployThreadId(threadId)) return;
    const operation = VIBE_DEPLOY_ADMISSION_OPERATION;
    const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
    if (!vibeStore) {
      return yield* toValidationError(operation, "Could not read the deployment approval.");
    }
    const binding = yield* vibeStore.getReleaseByDeployThread(threadId).pipe(
      Effect.map(Option.getOrNull),
      Effect.mapError(() =>
        toValidationError(operation, "Could not read the deployment approval."),
      ),
    );
    if (binding?.deployStatus !== "running" || !binding.deployExecution || !binding.workspaceRoot) {
      return yield* toValidationError(
        operation,
        "This deployment requires approval before starting another provider turn.",
      );
    }
    const approvedRoot = binding.workspaceRoot;
    const detail =
      cwd !== approvedRoot
        ? "The requested working directory differs from the approved deployment directory."
        : yield* validateVibeDeployExecution(approvedRoot, binding.deployExecution, (root) =>
            vibeDirectoryIdentity(root, (path) =>
              isForbiddenWorkspaceRootPath(path, {
                homeDir: NodeOS.homedir(),
                stateDir: config?.stateDir,
                baseDir: config?.baseDir,
              }),
            ),
          );
    if (detail !== null) {
      // Persist the revocation before returning. An automated retry cannot
      // use the old approval even if the original path is put back.
      yield* vibeStore
        .invalidateDeployExecution(threadId, detail)
        .pipe(Effect.mapError(() => toValidationError(operation, detail)));
      return yield* toValidationError(operation, detail);
    }
  });
  const contextRecoveryLocks = yield* makeKeyedSemaphore<ThreadId>();
  const liveSteerLocks = yield* makeKeyedSemaphore<string>();
  const sessionLifecycleLocks = yield* makeKeyedSemaphore<ThreadId>();
  const withContextRecoveryLock = <A, E, R>(threadId: ThreadId, effect: Effect.Effect<A, E, R>) =>
    contextRecoveryLocks.withPermit(threadId, effect);
  const withLiveSteerLock = <A, E, R>(
    threadId: ThreadId,
    providerInstanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
  ) => liveSteerLocks.withPermit(`${threadId}\u0000${providerInstanceId}`, effect);
  const withSessionLifecycleLock = <A, E, R>(threadId: ThreadId, effect: Effect.Effect<A, E, R>) =>
    sessionLifecycleLocks.withPermit(threadId, effect);
  const runtimeEventPubSub = yield* PubSub.unbounded<ProviderRuntimeEvent>();
  const deliveryReceiptPublicationLock = yield* Semaphore.make(1);
  const publishedDeliveryReceiptKeys = new Map<string, true>();
  const maxPublishedDeliveryReceiptKeys = 65_536;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const removeSessionShellBridge = (config: McpProviderSession.McpProviderSessionConfig) =>
    Effect.gen(function* () {
      const hostConfig = yield* Effect.serviceOption(ServerConfig);
      if (Option.isSome(hostConfig))
        yield* Effect.tryPromise(() =>
          removeMcpShellBridge(config, hostConfig.value.stateDir),
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("provider.mcp-session.helper-cleanup-failed", {
              threadId: config.threadId,
              cause,
            }),
          ),
        );
    });
  // An agent's working directory holds its own AGENTS.md, which it grows at
  // will. Bound what Claude imports before any session in that directory
  // starts or takes a turn; a runaway file otherwise overflows every fresh
  // session. Directories outside the agents root are never touched.
  const boundAgentRules = (cwd: string | undefined) =>
    Effect.gen(function* () {
      if (cwd === undefined) return null;
      const [config, fileSystem, path] = yield* Effect.all([
        Effect.serviceOption(ServerConfig),
        Effect.serviceOption(FileSystem.FileSystem),
        Effect.serviceOption(Path.Path),
      ]);
      if (Option.isNone(config) || Option.isNone(fileSystem) || Option.isNone(path)) return null;
      const rulesPath = resolveVmAgentRulesPath(path.value, config.value.agentsWorkspaceDir, cwd);
      if (rulesPath === null) return null;
      return yield* boundVmAgentClaudeRules({
        fileSystem: fileSystem.value,
        path: path.value,
        workspaceDir: path.value.dirname(rulesPath),
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("could not bound agent rules for Claude", { cause, cwd }).pipe(
          Effect.as(null),
        ),
      ),
    );

  /**
   * Whether `threadId` is a delegated worker granted agent management, while
   * the orchestrator still has full authority (lowering it takes the tool
   * from workers already started).
   */
  const isAgentManagingWorker = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if (!threadId.startsWith("delegation-worker:")) return false;
      const [store, settings] = yield* Effect.all([
        Effect.serviceOption(VmAgentCollaborationStore),
        Effect.serviceOption(ServerSettingsService),
      ]);
      if (Option.isNone(store) || Option.isNone(settings)) return false;
      const { orchestrator } = yield* settings.value.getSettings;
      if (orchestrator.authority !== "full") return false;
      const delegation = yield* store.value.getByWorkerThreadId(threadId);
      return (
        Option.isSome(delegation) &&
        delegation.value.requestedCapabilities.includes(VM_AGENT_MANAGE_AGENTS_CAPABILITY)
      );
    }).pipe(Effect.orElseSucceed(() => false));

  const prepareMcpSession = (threadId: ThreadId, providerInstanceId: ProviderInstanceId) =>
    Effect.gen(function* () {
      const previous = McpProviderSession.readMcpProviderSession(threadId);
      if (previous) {
        yield* McpSessionRegistry.revokeActiveMcpProviderSession(previous.providerSessionId);
        yield* removeSessionShellBridge(previous);
        McpProviderSession.clearMcpProviderSession(threadId);
      }
      // A custom agent's own thread — and the side chats forked from it,
      // including delegated workers, which act on the agent's behalf — get the
      // "vm" capability (historical name). It marks the thread as agent-owned
      // and gates agent_workspace; workspace_consult is open to every chat
      // through "collaboration". VmAgentStore is optional (absent in unit
      // tests, where no thread is an agent anyway).
      const snapshotQuery = yield* Effect.serviceOption(ProjectionSnapshotQuery);
      const isVmAgent = yield* Option.match(yield* Effect.serviceOption(VmAgentStore), {
        onNone: () => Effect.succeed(false),
        onSome: (store) =>
          resolveOwningVmAgent({
            threadId,
            getAgentByThreadId: store.getByThreadId,
            getThreadShellById: (id) =>
              Option.match(snapshotQuery, {
                onNone: () => Effect.succeed(Option.none()),
                onSome: (query) => query.getThreadShellById(id),
              }),
          }).pipe(
            Effect.map(Option.isSome),
            Effect.orElseSucceed(() => false),
          ),
      });
      // Agent Builder chats are identified by their thread-id prefix; they get
      // the agent-builder capability, so the tool that creates and deletes
      // whole agents is unreachable from other chats. The orchestrator holds it
      // too, since it acts for the person, and so does a worker the
      // orchestrator's voice started at full authority: the person asked it, by
      // voice, for an agent.
      const threadShell = yield* Option.match(snapshotQuery, {
        onNone: () => Effect.succeed(Option.none()),
        onSome: (query) =>
          query.getThreadShellById(threadId).pipe(Effect.orElseSucceed(() => Option.none())),
      });
      const isVibeReviewer = isVibeReviewThreadId(threadId);
      const isVibeAdvisor = isVibeAdvisorThreadId(threadId);
      const isVibeRelease = isVibeReleaseThreadId(threadId);
      const isVibeDeploy = isVibeDeployThreadId(threadId);
      const isVibeSupportChat = isVibeReviewer || isVibeAdvisor || isVibeRelease || isVibeDeploy;
      const isVibeChat =
        isVibeReviewer || isVibeRelease || isVibeDeploy || isVibeWorkerThreadId(threadId);
      const canUpdateDesktopApp =
        !isVmAgent &&
        !isVibeSupportChat &&
        Option.isSome(threadShell) &&
        threadShell.value.runtimeMode === "full-access" &&
        threadShell.value.interactionMode !== "plan";
      const managesAgents =
        isAgentBuilderThreadId(threadId) ||
        isOrchestratorThreadId(threadId) ||
        (yield* isAgentManagingWorker(threadId));
      const messagesService = yield* Effect.serviceOption(AgentMessages);
      const contactsEnabled = yield* Option.match(messagesService, {
        onNone: () => Effect.succeed(false),
        onSome: (messages) =>
          messages.contactsApprovalMode.pipe(
            Effect.map((mode) => mode !== "disabled"),
            Effect.orElseSucceed(() => false),
          ),
      });
      const canAccessContacts = contactsEnabled && (isVmAgent || isOrchestratorThreadId(threadId));
      const extraCapabilities = [
        ...(canUpdateDesktopApp ? ["app-update" as const] : []),
        ...(canAccessContacts ? ["contacts" as const] : []),
        ...(isVmAgent ? ["vm" as const] : []),
        ...(managesAgents ? ["agent-builder" as const] : []),
        ...(isVibeChat ? ["vibe" as const] : []),
      ];
      const credential = yield* McpSessionRegistry.issueActiveMcpCredential({
        threadId,
        providerInstanceId,
        ...(extraCapabilities.length > 0
          ? {
              capabilities: new Set([
                ...McpSessionRegistry.DEFAULT_MCP_CAPABILITIES,
                ...extraCapabilities,
              ]),
            }
          : {}),
      });
      if (credential) {
        const hostConfig = yield* Effect.serviceOption(ServerConfig);
        const hostPlatform = yield* HostProcessPlatform;
        const shellBridgeInstructions = Option.isSome(hostConfig)
          ? yield* Effect.tryPromise({
              try: () =>
                createMcpShellBridge(credential.config, hostConfig.value.stateDir, hostPlatform),
              catch: (cause) =>
                new ProviderAdapterRequestError({
                  provider: "mcp",
                  method: "prepareMcpSession",
                  detail: "Could not prepare host MCP tools",
                  cause,
                }),
            }).pipe(Effect.orDie)
          : undefined;
        McpProviderSession.setMcpProviderSession({
          ...credential.config,
          ...(shellBridgeInstructions ? { shellBridgeInstructions } : {}),
        });
      } else {
        // The registry is only absent when /mcp never came up. Silence here
        // read downstream as "this thread has no host tools" and providers
        // fell back to whatever stale credential they had cached, so the
        // failure surfaced as an unexplained HTTP 401 several layers away.
        yield* Effect.logWarning("provider.mcp-session.credential-unavailable", {
          threadId,
          providerInstanceId,
        });
      }
      return credential;
    });
  /**
   * Sets what a session's adapter builds into it at start: the standing agent
   * or side-chat context (sendTurn refreshes that before every turn) and the
   * project check behind Claude's Stop hook (picked up on the next session).
   * Best effort: a failed lookup means the message carries the context and
   * the session runs without a check.
   */
  const prepareSessionAgentContext = (threadId: ThreadId) =>
    Effect.gen(function* () {
      // Generic side-chat context advertises collaboration and browser tools.
      if (isVibeReviewThreadId(threadId)) {
        SessionAgentContext.setSessionAgentContext(threadId, null);
        sollaSkillsStore?.setEnabled(threadId, false);
        projectCheckStore?.set(threadId, null);
        return;
      }
      const snapshotQuery = yield* Effect.serviceOption(ProjectionSnapshotQuery);
      const shell = Option.isSome(snapshotQuery)
        ? Option.getOrUndefined(yield* snapshotQuery.value.getThreadShellById(threadId))
        : undefined;
      const isSideChat = shell?.isSideChat === true;
      const vmAgentIdentity = isSideChat
        ? null
        : yield* Option.match(yield* Effect.serviceOption(VmAgentStore), {
            onNone: () => Effect.succeed(null),
            onSome: (store) => store.getByThreadId(threadId).pipe(Effect.map(Option.getOrNull)),
          });
      SessionAgentContext.setSessionAgentContext(
        threadId,
        SessionAgentContext.sessionAgentContextFor({ isSideChat, vmAgentIdentity }),
      );
      const settings = yield* Effect.serviceOption(ServerSettingsService);
      sollaSkillsStore?.setEnabled(
        threadId,
        Option.isSome(settings)
          ? yield* settings.value.getSettings.pipe(
              Effect.map((current) => current.sollaSkills),
              Effect.orElseSucceed(() => true),
            )
          : false,
      );
      // A side chat defaults to read-only work, so it is not held to the check.
      const project =
        shell && !isSideChat && Option.isSome(snapshotQuery)
          ? Option.getOrUndefined(yield* snapshotQuery.value.getProjectShellById(shell.projectId))
          : undefined;
      const checkScript = project
        ? checkProjectScript(project.scripts, project.id, threadId)
        : null;
      projectCheckStore?.set(
        threadId,
        project && checkScript
          ? {
              name: checkScript.name,
              command: checkScript.command,
              cwd: projectScriptCwd({
                project: { cwd: project.workspaceRoot },
                worktreePath: shell?.worktreePath ?? null,
              }),
              env: projectScriptRuntimeEnv({
                project: { cwd: project.workspaceRoot },
                worktreePath: shell?.worktreePath ?? null,
              }),
            }
          : null,
      );
    }).pipe(Effect.orElseSucceed(() => undefined));
  const clearMcpSession = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const current = McpProviderSession.readMcpProviderSession(threadId);
      if (current) {
        yield* McpSessionRegistry.revokeActiveMcpProviderSession(current.providerSessionId);
        yield* removeSessionShellBridge(current);
      }
      McpProviderSession.clearMcpProviderSession(threadId);
      SessionAgentContext.clearSessionAgentContext(threadId);
      sollaSkillsStore?.setEnabled(threadId, false);
      projectCheckStore?.set(threadId, null);
    });

  const pendingTurnAnalytics = new Map<string, PendingTurnAnalyticsEntry>();
  const maxPendingTurnAnalytics = 512;
  const recordPendingTurnAnalytics = (
    threadId: ThreadId,
    turnId: string | undefined,
    entry: PendingTurnAnalyticsEntry,
  ) => {
    const keys = turnId ? [`${threadId}\u0000${turnId}`, threadId] : [threadId];
    for (const key of keys) {
      pendingTurnAnalytics.delete(key);
      pendingTurnAnalytics.set(key, entry);
      if (pendingTurnAnalytics.size > maxPendingTurnAnalytics) {
        const oldest = pendingTurnAnalytics.keys().next();
        if (!oldest.done) pendingTurnAnalytics.delete(oldest.value);
      }
    }
  };
  const attachPendingTurnAnalyticsTurnId = (
    threadId: ThreadId,
    turnId: string | undefined,
    expected: PendingTurnAnalyticsEntry,
  ) => {
    if (!turnId || pendingTurnAnalytics.get(threadId) !== expected) return;
    recordPendingTurnAnalytics(threadId, turnId, expected);
  };
  const clearPendingTurnAnalyticsIfCurrent = (
    threadId: ThreadId,
    expected: PendingTurnAnalyticsEntry,
  ) => {
    if (pendingTurnAnalytics.get(threadId) === expected) {
      pendingTurnAnalytics.delete(threadId);
    }
  };
  const consumePendingTurnAnalytics = (threadId: ThreadId, turnId: string | undefined) => {
    const exactKey = turnId ? `${threadId}\u0000${turnId}` : undefined;
    const matched =
      (exactKey ? pendingTurnAnalytics.get(exactKey) : undefined) ??
      pendingTurnAnalytics.get(threadId);
    if (exactKey) pendingTurnAnalytics.delete(exactKey);
    pendingTurnAnalytics.delete(threadId);
    return matched;
  };

  const publishRuntimeEventUnchecked = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
    Effect.succeed(event).pipe(
      Effect.tap((canonicalEvent) =>
        canonicalEventLogger
          ? canonicalEventLogger.write(canonicalEvent, canonicalEvent.threadId)
          : Effect.void,
      ),
      Effect.flatMap((canonicalEvent) => PubSub.publish(runtimeEventPubSub, canonicalEvent)),
      Effect.asVoid,
    );

  const publishRuntimeEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> => {
    if (event.type !== "message.delivered") return publishRuntimeEventUnchecked(event);
    const key = `${event.providerInstanceId ?? event.provider}\u0000${event.threadId}\u0000${event.payload.messageId}`;
    return deliveryReceiptPublicationLock.withPermit(
      Effect.gen(function* () {
        if (publishedDeliveryReceiptKeys.has(key)) return;
        yield* publishRuntimeEventUnchecked(event);
        publishedDeliveryReceiptKeys.set(key, true);
        if (publishedDeliveryReceiptKeys.size <= maxPublishedDeliveryReceiptKeys) return;
        const oldest = publishedDeliveryReceiptKeys.keys().next();
        if (!oldest.done) publishedDeliveryReceiptKeys.delete(oldest.value);
      }),
    );
  };

  const requireBindingInstanceId = (
    operation: string,
    payload: {
      readonly providerInstanceId?: ProviderInstanceId | undefined;
      readonly provider?: ProviderDriverKind | undefined;
    },
  ): Effect.Effect<ProviderInstanceId, ProviderValidationError> =>
    payload.providerInstanceId !== undefined
      ? Effect.succeed(payload.providerInstanceId)
      : Effect.fail(
          toValidationError(
            operation,
            payload.provider
              ? `Provider instance id is required for provider '${payload.provider}'.`
              : "Provider instance id is required.",
          ),
        );

  const persistPendingContextRecovery = Effect.fn("persistPendingContextRecovery")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly provider: ProviderDriverKind;
      readonly providerInstanceId: ProviderInstanceId;
      readonly runtimeMode: ProviderSession["runtimeMode"];
      readonly cwd?: string | undefined;
      readonly modelSelection?: ModelSelection | undefined;
      readonly sourceMessageId: MessageId | null;
      readonly existing?: ProviderPendingContextRecovery | undefined;
      readonly reason?: string | undefined;
    }) {
      const reason = input.reason?.trim();
      const pendingContextRecovery: ProviderPendingContextRecovery =
        input.existing?.providerInstanceId === input.providerInstanceId
          ? { ...input.existing, ...(reason ? { reason } : {}) }
          : {
              version: 1 as const,
              kind: "native-resume-timeout" as const,
              sourceMessageId: input.sourceMessageId,
              providerInstanceId: input.providerInstanceId,
              createdAt: yield* nowIso,
              ...(reason ? { reason } : {}),
            };
      yield* directory.upsert({
        threadId: input.threadId,
        provider: input.provider,
        providerInstanceId: input.providerInstanceId,
        runtimeMode: input.runtimeMode,
        resumeCursor: null,
        runtimePayload: {
          pendingContextRecovery,
          ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
          ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
        },
      });
      return pendingContextRecovery;
    },
  );

  const requireLiveSteerTarget = Effect.fn("requireLiveSteerTarget")(function* (input: {
    readonly threadId: ThreadId;
    readonly liveSteerTarget?: ProviderSendTurnInput["liveSteerTarget"];
  }) {
    const target = input.liveSteerTarget;
    if (target === undefined) return;

    const binding = Option.getOrUndefined(yield* directory.getBinding(input.threadId));
    if (binding?.providerInstanceId !== target.providerInstanceId) {
      return yield* new ProviderAdapterRequestError({
        provider: binding?.provider ?? String(target.providerInstanceId),
        method: "turn/steer",
        detail: `Live steer target '${target.providerInstanceId}/${target.activeTurnId}' no longer matches the provider binding for thread '${input.threadId}'.`,
      });
    }

    const adapter = yield* registry.getByInstance(target.providerInstanceId);
    const liveSession = (yield* adapter.listSessions()).find(
      (session) => session.threadId === input.threadId,
    );
    if (liveSession?.status !== "running" || liveSession.activeTurnId !== target.activeTurnId) {
      return yield* new ProviderAdapterRequestError({
        provider: adapter.provider,
        method: "turn/steer",
        detail: `Live steer target '${target.activeTurnId}' is no longer the active turn for thread '${input.threadId}'.`,
      });
    }
  });

  const requireMatchingContextRecovery = Effect.fn("requireMatchingContextRecovery")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly messageId?: MessageId | undefined;
      readonly contextRecovery?: ProviderPendingContextRecovery | undefined;
      readonly liveSteerTarget?: ProviderSendTurnInput["liveSteerTarget"];
    }) {
      const binding = Option.getOrUndefined(yield* directory.getBinding(input.threadId));
      let pendingContextRecovery = readPendingContextRecovery(binding?.runtimePayload);
      if (
        pendingContextRecovery !== undefined &&
        pendingContextRecovery.providerInstanceId !== binding?.providerInstanceId
      ) {
        if (binding?.providerInstanceId !== undefined) {
          yield* directory.upsert({
            threadId: input.threadId,
            provider: binding.provider,
            providerInstanceId: binding.providerInstanceId,
            runtimeMode: binding.runtimeMode ?? "full-access",
            runtimePayload: { pendingContextRecovery: null },
          });
        }
        pendingContextRecovery = undefined;
      }
      if (pendingContextRecovery !== undefined) {
        if (binding === undefined) {
          return yield* toValidationError(
            "ProviderService.sendTurn",
            "A pending context recovery requires a persisted provider binding.",
          );
        }
        const contextRecoveryIdentityMatches =
          input.contextRecovery !== undefined &&
          pendingContextRecoveryIdentityMatches(input.contextRecovery, pendingContextRecovery);
        const suppliedMarkerIsCurrent =
          input.contextRecovery !== undefined &&
          pendingContextRecoveriesMatch(input.contextRecovery, pendingContextRecovery);
        const suppliedMarkerIsClaimEcho =
          contextRecoveryIdentityMatches &&
          input.messageId !== undefined &&
          pendingContextRecovery.sourceMessageId === input.messageId;
        if (input.liveSteerTarget !== undefined) {
          // The bounded handoff already owns the running turn. New human input
          // targets that turn through the adapter's native steer API; making it
          // repeat (or wait behind) the recovery handoff defeats steering. The
          // exact provider and turn were checked immediately before this call.
          return undefined;
        }
        if (
          input.messageId === undefined ||
          (!suppliedMarkerIsCurrent && !suppliedMarkerIsClaimEcho)
        ) {
          return yield* new ProviderAdapterRequestError({
            provider: binding.provider,
            method: "thread/context-recovery",
            detail:
              "A timed-out native resume requires its exact bounded context-recovery handoff before raw input can be sent.",
          });
        }
        if (pendingContextRecovery.sourceMessageId !== input.messageId) {
          const claimedContextRecovery = {
            ...pendingContextRecovery,
            sourceMessageId: input.messageId,
          };
          yield* directory.upsert({
            threadId: input.threadId,
            provider: binding.provider,
            providerInstanceId: pendingContextRecovery.providerInstanceId,
            runtimeMode: binding.runtimeMode ?? "full-access",
            runtimePayload: { pendingContextRecovery: claimedContextRecovery },
          });
          return claimedContextRecovery;
        }
        return pendingContextRecovery;
      } else if (input.contextRecovery !== undefined) {
        const isSupersedingBoundedHandoff =
          input.messageId !== undefined &&
          input.contextRecovery.sourceMessageId !== null &&
          input.messageId !== input.contextRecovery.sourceMessageId &&
          binding?.providerInstanceId === input.contextRecovery.providerInstanceId;
        if (!isSupersedingBoundedHandoff) {
          return yield* toValidationError(
            "ProviderService.sendTurn",
            "The supplied context-recovery handoff is no longer pending.",
          );
        }
      }
      return undefined;
    },
  );

  const upsertSessionBinding = (
    session: ProviderSession,
    threadId: ThreadId,
    extra?: SessionRuntimePayloadExtra,
  ) =>
    Effect.gen(function* () {
      const providerInstanceId = yield* requireBindingInstanceId(
        "ProviderService.upsertSessionBinding",
        session,
      );
      yield* directory.upsert({
        threadId,
        provider: session.provider,
        providerInstanceId,
        runtimeMode: session.runtimeMode,
        status: toRuntimeStatus(session),
        ...(session.resumeCursor !== undefined ? { resumeCursor: session.resumeCursor } : {}),
        runtimePayload: toRuntimePayloadFromSession(session, extra),
      });
    });

  const processRuntimeEvent = (
    source: {
      readonly instanceId: ProviderInstanceId;
      readonly provider: ProviderDriverKind;
    },
    event: ProviderRuntimeEvent,
  ): Effect.Effect<void> =>
    Effect.sync(() => {
      const correlated = correlateRuntimeEventWithInstance(source, event);
      if (correlated.type !== "turn.completed") return correlated;
      const pending = consumePendingTurnAnalytics(correlated.threadId, correlated.turnId);
      if (pending === undefined || correlated.payload.turnUsage === undefined) return correlated;
      return {
        ...correlated,
        payload: {
          ...correlated.payload,
          turnUsage: {
            ...correlated.payload.turnUsage,
            ...(correlated.payload.turnUsage.adeInjection === undefined
              ? { adeInjection: pending.adeInjection }
              : {}),
            ...(correlated.payload.turnUsage.automatedKind === undefined &&
            pending.automatedKind !== undefined
              ? { automatedKind: pending.automatedKind }
              : {}),
          },
        },
      };
    }).pipe(
      Effect.flatMap((canonicalEvent) =>
        increment(providerRuntimeEventsTotal, {
          provider: canonicalEvent.provider,
          eventType: canonicalEvent.type,
        }).pipe(Effect.andThen(publishRuntimeEvent(canonicalEvent))),
      ),
    );

  // `subscribedAdapters` is our source-of-truth for "which instance adapters
  // are currently wired into the runtime event bus". It both tracks the set
  // of live subscriptions (so `reconcileInstanceSubscriptions` can diff and
  // fork only the *new* or *rebuilt* ones) and serves as the dynamic adapter
  // list consumed by `stopStaleSessionsForThread`, `listSessions`, and
  // `runStopAll` — replacing the pre-Slice-D startup snapshot so hot-added
  // instances become visible to those call sites as soon as settings edits
  // land.
  const subscribedAdapters = yield* Ref.make(
    new Map<ProviderInstanceId, ProviderAdapterShape<ProviderAdapterError>>(),
  );

  const getAdapterEntries = Ref.get(subscribedAdapters).pipe(
    Effect.map((map) => Array.from(map.entries())),
  );

  // Rebuild the map of id → adapter from the registry and fork a new event
  // subscription for every instance that is either brand new or whose adapter
  // identity changed (indicating the underlying `ProviderInstance` was torn
  // down and rebuilt by `ProviderInstanceRegistry.reconcile`). Orphaned
  // fibers for removed/replaced instances exit on their own because their
  // adapter's `streamEvents` source terminates when the old scope closes.
  const reconcileInstanceSubscriptions = Effect.gen(function* () {
    const previous = yield* Ref.get(subscribedAdapters);
    const currentIds = yield* registry.listInstances();
    const next = new Map<ProviderInstanceId, ProviderAdapterShape<ProviderAdapterError>>();
    for (const id of currentIds) {
      const adapterOption = yield* registry
        .getByInstance(id)
        .pipe(Effect.tapError(Effect.logWarning), Effect.option);
      if (Option.isNone(adapterOption)) continue;
      const adapter = adapterOption.value;
      next.set(id, adapter);
      if (previous.get(id) !== adapter) {
        const source = { instanceId: id, provider: adapter.provider };
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          // A Shared Backend pool's hidden host thread is not a chat: its
          // events go to the pool's host. Account-wide events still reach
          // ProviderService so usage and sign-in state stay current.
          deliverSharedBackendHostEvent(event).pipe(
            Effect.flatMap((hostOwned) =>
              hostOwned && !isAccountWideRuntimeEvent(event)
                ? Effect.void
                : processRuntimeEvent(source, event),
            ),
          ),
        ).pipe(Effect.forkScoped);
      }
    }
    yield* Ref.set(subscribedAdapters, next);
  });

  const instanceChanges = yield* registry.subscribeChanges;
  yield* reconcileInstanceSubscriptions;
  yield* Stream.runForEach(
    Stream.fromSubscription(instanceChanges),
    () => reconcileInstanceSubscriptions,
  ).pipe(Effect.forkScoped);

  if (sharedBackendPoolManager !== undefined) {
    yield* Stream.runForEach(sharedBackendPoolManager.streamEvents, (event) =>
      event.providerInstanceId === undefined
        ? Effect.void
        : processRuntimeEvent(
            {
              instanceId: event.providerInstanceId,
              provider: event.provider,
            },
            event,
          ),
    ).pipe(Effect.forkScoped);
  }

  const resolveSharedBackendRoute = Effect.fn("ProviderService.resolveSharedBackendRoute")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
      readonly driverKind: ProviderDriverKind;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode?: ProviderInteractionMode | undefined;
      readonly modelSelection?: ModelSelection | undefined;
      readonly cwd?: string | undefined;
      readonly isSideChat?: boolean | undefined;
      readonly hasAttachments?: boolean | undefined;
      readonly hasUnreadableAttachments?: boolean | undefined;
      readonly isStandaloneSlashCommand?: boolean | undefined;
      readonly hasLiveSteerTarget?: boolean | undefined;
      readonly hasPendingContextRecovery?: boolean | undefined;
    }) {
      if (sharedBackendPoolManager === undefined) return undefined;

      const snapshotQuery = yield* Effect.serviceOption(ProjectionSnapshotQuery);
      const threadShell = Option.isSome(snapshotQuery)
        ? Option.getOrUndefined(
            yield* snapshotQuery.value
              .getThreadShellById(input.threadId)
              .pipe(Effect.orElseSucceed(() => Option.none())),
          )
        : undefined;
      const projectShell =
        Option.isSome(snapshotQuery) && threadShell !== undefined
          ? Option.getOrUndefined(
              yield* snapshotQuery.value
                .getProjectShellById(threadShell.projectId)
                .pipe(Effect.orElseSucceed(() => Option.none())),
            )
          : undefined;

      const owningVmAgent = yield* Option.match(yield* Effect.serviceOption(VmAgentStore), {
        onNone: () => Effect.void,
        onSome: (store) =>
          resolveOwningVmAgent({
            threadId: input.threadId,
            getAgentByThreadId: store.getByThreadId,
            getThreadShellById: (id) =>
              Option.match(snapshotQuery, {
                onNone: () => Effect.succeed(Option.none()),
                onSome: (query) =>
                  query.getThreadShellById(id).pipe(Effect.orElseSucceed(() => Option.none())),
              }),
          }).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          ),
      });

      const settingsOpt = yield* Effect.serviceOption(ServerSettingsService);
      const threadModelPolicy: ModelAccessPolicy | undefined = Option.isSome(settingsOpt)
        ? yield* settingsOpt.value.getSettings.pipe(
            Effect.map((settings) => {
              const direct = settings.threadModelPolicies[input.threadId];
              if (direct !== undefined) return direct;
              if (threadShell?.sideChatParentThreadId) {
                return settings.threadModelPolicies[threadShell.sideChatParentThreadId];
              }
              return undefined;
            }),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;

      const serverConfigOpt = yield* Effect.serviceOption(ServerConfig);
      const fallbackAnchor = Option.isSome(serverConfigOpt)
        ? serverConfigOpt.value.quickChatWorkspaceDir
        : process.cwd();
      const worktreePath = threadShell?.worktreePath ?? null;
      const projectWorkspaceRoot = projectShell?.workspaceRoot ?? null;
      const workingDirectory = worktreePath ?? input.cwd ?? projectWorkspaceRoot ?? fallbackAnchor;
      const modelSelection = input.modelSelection ??
        threadShell?.modelSelection ?? {
          instanceId: input.instanceId,
          model: "default",
        };
      const interactionMode =
        input.interactionMode ?? threadShell?.interactionMode ?? ("default" as const);

      const routingInput: SharedBackendThreadRoutingInput = {
        threadId: input.threadId,
        instanceId: input.instanceId,
        driverKind: input.driverKind,
        runtimeMode: input.runtimeMode,
        interactionMode,
        modelSelection,
        projectId: threadShell?.projectId ?? null,
        projectWorkspaceRoot,
        worktreePath,
        branch: threadShell?.branch ?? null,
        workingDirectory,
        isSideChat: input.isSideChat ?? threadShell?.isSideChat,
        isDelegatedChat: input.threadId.startsWith("delegation-worker:"),
        isVmAgent: owningVmAgent !== undefined,
        vmAgentId: owningVmAgent?.vmAgentId ?? null,
        threadModelPolicy,
        hasAttachments: input.hasAttachments,
        hasUnreadableAttachments: input.hasUnreadableAttachments,
        isStandaloneSlashCommand: input.isStandaloneSlashCommand,
        hasLiveSteerTarget: input.hasLiveSteerTarget,
        hasPendingContextRecovery: input.hasPendingContextRecovery,
      };

      const evaluated = yield* sharedBackendPoolManager.evaluateRoute(routingInput);
      return {
        ...evaluated,
        routingInput,
      } as const;
    },
  );

  const isVibeInactiveOwnerError = Schema.is(VibeInactiveOwnerError);
  // A chat the board has no work for gets its reason and remedy. Any other
  // ownership failure keeps a fixed message; its detail goes to the server log.
  const vibeOwnershipFailure =
    (operation: string, issue: string) =>
    (error: unknown): Effect.Effect<never, ProviderValidationError> =>
      isVibeInactiveOwnerError(error)
        ? Effect.fail(toValidationError(operation, error.detail))
        : Effect.logWarning("Vibe process ownership check failed", {
            operation,
            detail: (error instanceof Error ? error.message : String(error)).slice(0, 500),
          }).pipe(Effect.andThen(Effect.fail(toValidationError(operation, issue))));

  const MAX_SHARED_BACKEND_HISTORY_MESSAGES = 24;
  const MAX_SHARED_BACKEND_HISTORY_MESSAGE_CHARS = 8_000;

  const loadSharedBackendPreviousMessages = Effect.fn(
    "ProviderService.loadSharedBackendPreviousMessages",
  )(function* (input: {
    readonly threadId: ThreadId;
    readonly currentMessageId?: MessageId | undefined;
    readonly currentPrompt?: string | undefined;
  }): Effect.fn.Return<ReadonlyArray<SharedMuxHistoryMessage>> {
    const snapshotQuery = yield* Effect.serviceOption(ProjectionSnapshotQuery);
    if (Option.isNone(snapshotQuery)) return [];

    const detailOpt = yield* snapshotQuery.value
      .getThreadDetailById(input.threadId, { messageLimit: 40, activityLimit: 0 })
      .pipe(Effect.orElseSucceed(() => Option.none()));

    const rawMessages = Option.isSome(detailOpt)
      ? detailOpt.value.messages
      : Option.match(
          yield* snapshotQuery.value
            .getThreadIngestionContext(input.threadId)
            .pipe(Effect.orElseSucceed(() => Option.none())),
          {
            onNone: () => [],
            onSome: (ctx) => ctx.messages,
          },
        );

    const eligible = rawMessages.filter(
      (msg): msg is typeof msg & { readonly role: "user" | "assistant" } =>
        (msg.role === "user" || msg.role === "assistant") &&
        msg.text.trim().length > 0 &&
        (input.currentMessageId === undefined || msg.id !== input.currentMessageId),
    );

    const trimmedCurrentPrompt = input.currentPrompt?.trim();
    const deduped =
      input.currentMessageId === undefined &&
      trimmedCurrentPrompt &&
      eligible.length > 0 &&
      eligible[eligible.length - 1]!.role === "user" &&
      eligible[eligible.length - 1]!.text.trim() === trimmedCurrentPrompt
        ? eligible.slice(0, -1)
        : eligible;

    return deduped.slice(-MAX_SHARED_BACKEND_HISTORY_MESSAGES).map((msg) => ({
      role: msg.role,
      text:
        msg.text.length > MAX_SHARED_BACKEND_HISTORY_MESSAGE_CHARS
          ? `${msg.text.slice(0, MAX_SHARED_BACKEND_HISTORY_MESSAGE_CHARS)}\n[truncated]`
          : msg.text,
    }));
  });

  return {
    analytics,
    registry,
    directory,
    sharedBackendPoolManager,
    resolveSharedBackendRoute,
    loadSharedBackendPreviousMessages,
    runtimeEventPubSub,
    nowIso,
    withContextRecoveryLock,
    withLiveSteerLock,
    withSessionLifecycleLock,
    removeSessionShellBridge,
    boundAgentRules,
    startProcesses: (
      thread: ThreadId,
      cwd: string | undefined,
      adapter: ProviderAdapterShape<ProviderAdapterError> | undefined,
    ) =>
      vibeStore?.processes
        ?.start(
          thread,
          cwd,
          adapter?.capabilities.reusesExistingSession
            ? adapter.hasSession(thread)
            : Effect.succeed(false),
        )
        .pipe(
          Effect.catch(
            vibeOwnershipFailure(
              "ProviderService.startSession",
              "Cannot verify Vibe process ownership.",
            ),
          ),
        ) ?? Effect.void,
    finishProcessLaunch: (thread: ThreadId) =>
      vibeStore?.processes?.finishLaunch(thread) ?? Effect.void,
    stopProcesses: (thread: ThreadId) => vibeStore?.processes?.stop(thread) ?? Effect.void,
    processRecovery: (thread: ThreadId, turn?: { cwd: string | undefined }) =>
      vibeStore?.processes
        ?.recovery(thread, turn)
        .pipe(
          Effect.catch(
            vibeOwnershipFailure("ProviderService.sendTurn", "Cannot verify Vibe job recovery."),
          ),
        ) ?? Effect.succeed(undefined),
    validateDeployAdmission,
    prepareMcpSession,
    prepareSessionAgentContext,
    clearMcpSession,
    recordPendingTurnAnalytics,
    attachPendingTurnAnalyticsTurnId,
    clearPendingTurnAnalyticsIfCurrent,
    publishRuntimeEvent,
    requireBindingInstanceId,
    persistPendingContextRecovery,
    requireLiveSteerTarget,
    requireMatchingContextRecovery,
    upsertSessionBinding,
    getAdapterEntries,
  };
});

export type ProviderServiceRuntime = Effect.Success<ReturnType<typeof makeProviderServiceRuntime>>;
