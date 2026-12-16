/**
 * SharedBackendPoolManager — app-wide core service managing Shared Backend
 * pools across all eligible Solla Code chats (main project chats, follow-ups,
 * side chats, delegated chats, background workers) and multiple concurrent Git
 * worktrees per pool.
 *
 * Strictly driver-agnostic. Each pool gets its host from
 * `resolveHostFactory`: Antigravity runs its own ACP host, every other
 * provider instance runs through `AdapterSharedBackendHost` on the instance's
 * adapter. A thread whose instance has no host stays on a dedicated session.
 * Zero coupling to `apps/server/src/vibe/`.
 *
 * @module provider/sharedBackend/SharedBackendPoolManager
 */
import * as NodeCrypto from "node:crypto";
import {
  EventId,
  SharedBackendError,
  SharedBackendPoolId,
  TurnId,
  type ChatMode,
  type ModelAccessPolicy,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type RuntimeMode,
  type ServerSettings,
  type SharedBackendRotatePoolInput,
  type SharedBackendSetConcurrencyInput,
  type SharedBackendStatusSnapshot,
  type SharedBackendStopPoolInput,
  type ThreadId,
  type MessageId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";

import { HostProcessPlatform } from "@t3tools/shared/hostProcess";

import { ServerConfig } from "../../config.ts";
import { createMcpShellBridge, removeMcpShellBridge } from "../../mcp/McpShellBridge.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ANTIGRAVITY_DRIVER_KIND } from "../antigravityRuntime.ts";
import { ProviderInstanceRegistry } from "../Services/ProviderInstanceRegistry.ts";
import { makeAdapterSharedBackendHostFactory } from "./AdapterSharedBackendHost.ts";
import { makeAntigravityAcpSharedBackendHostFactory } from "./AntigravityAcpSharedBackendHost.ts";
import {
  buildSharedBackendPoolKey,
  canonicalModelSelectionKey,
  DEFAULT_SHARED_BACKEND_ELIGIBILITY_POLICY,
  evaluateSharedBackendEligibility,
  resolveEffectiveSharedConcurrency,
  resolveEffectiveSharedModelSelection,
  type SharedBackendEligibilityDecision,
  type SharedBackendEligibilityPolicy,
} from "./eligibility.ts";
import { SharedBackendMuxBroker } from "./SharedBackendMuxBroker.ts";
import { makeSharedBackendPool, type SharedBackendPoolShape } from "./SharedBackendPool.ts";
import type {
  SharedBackendPoolKey,
  SharedBackendSessionHostFactory,
  SharedMuxAttachment,
  SharedMuxHistoryMessage,
  SharedMuxTurnOutcome,
} from "./types.ts";

export interface SharedBackendThreadRoutingInput {
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly modelSelection: ModelSelection;
  readonly projectId: ProjectId | null;
  readonly projectWorkspaceRoot: string | null;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly workingDirectory: string;
  readonly isSideChat?: boolean | undefined;
  readonly isDelegatedChat?: boolean | undefined;
  readonly isVmAgent?: boolean | undefined;
  readonly vmAgentId?: string | null | undefined;
  readonly threadModelPolicy?: ModelAccessPolicy | undefined;
  readonly hasAttachments?: boolean | undefined;
  readonly hasUnreadableAttachments?: boolean | undefined;
  readonly isStandaloneSlashCommand?: boolean | undefined;
  readonly hasLiveSteerTarget?: boolean | undefined;
  readonly hasPendingContextRecovery?: boolean | undefined;
}

export interface SharedBackendSubmitTurnInput extends SharedBackendThreadRoutingInput {
  readonly prompt: string;
  readonly messageId?: MessageId | undefined;
  readonly turnId?: TurnId | undefined;
  readonly previousMessages?: ReadonlyArray<SharedMuxHistoryMessage> | undefined;
  readonly attachments?: ReadonlyArray<SharedMuxAttachment> | undefined;
}

export interface SharedBackendSubmitTurnResult {
  readonly poolId: SharedBackendPoolId;
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly effectiveModelSelection: ModelSelection;
  readonly phase: "active" | "queued";
  readonly queuePosition: number | null;
  readonly queueDepth: number;
  readonly completion: Deferred.Deferred<SharedMuxTurnOutcome>;
}

interface VirtualThreadSessionRecord {
  readonly threadId: ThreadId;
  readonly provider: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly runtimeMode: RuntimeMode;
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly projectWorkspaceRoot: string | null;
  readonly branch: string | null;
  readonly modelSelection: ModelSelection;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly poolId: SharedBackendPoolId | null;
  readonly activeTurnId: TurnId | null;
}

export interface SharedBackendPoolManagerShape {
  /** Evaluate eligibility and pool/trust-boundary key under current server settings. */
  readonly evaluateRoute: (input: SharedBackendThreadRoutingInput) => Effect.Effect<{
    readonly decision: SharedBackendEligibilityDecision;
    readonly effectiveModelSelection: ModelSelection;
  }>;

  /** Register or refresh a thread's virtual Shared Backend session (never persists a pool resume cursor). */
  readonly registerVirtualSession: (
    input: SharedBackendThreadRoutingInput,
  ) => Effect.Effect<ProviderSession>;

  /** Submit an eligible thread turn to its shared backend pool. */
  readonly submitTurn: (
    input: SharedBackendSubmitTurnInput,
  ) => Effect.Effect<SharedBackendSubmitTurnResult, SharedBackendError>;

  /** Cancel ONLY the targeted thread's queued or active turn without disturbing sibling threads. */
  readonly interruptTurn: (threadId: ThreadId, turnId?: TurnId) => Effect.Effect<boolean>;

  /** Stop ONLY the targeted thread's virtual session and cancel any in-flight turn for it. */
  readonly stopThread: (threadId: ThreadId) => Effect.Effect<boolean>;

  readonly hasThread: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly hasActiveOrQueuedTurn: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly listVirtualSessions: () => Effect.Effect<ReadonlyArray<ProviderSession>>;

  /** Live Shared Backend status snapshot for RPCs and subscriptions. */
  readonly getStatus: Effect.Effect<SharedBackendStatusSnapshot, SharedBackendError>;

  readonly subscribe: Effect.Effect<
    {
      readonly latest: SharedBackendStatusSnapshot;
      readonly changes: Stream.Stream<SharedBackendStatusSnapshot>;
    },
    SharedBackendError,
    Scope.Scope
  >;

  /** Apply concurrency updates live across all matching active pools (persists via ServerSettingsService). */
  readonly setConcurrency: (
    input: SharedBackendSetConcurrencyInput,
  ) => Effect.Effect<SharedBackendStatusSnapshot, SharedBackendError>;

  /** Gracefully rotate one pool, all pools for an instance, or all active pools. */
  readonly rotatePool: (
    input: SharedBackendRotatePoolInput,
  ) => Effect.Effect<SharedBackendStatusSnapshot, SharedBackendError>;

  /** Gracefully drain/stop one pool, all pools for an instance, or all active pools. */
  readonly stopPool: (
    input: SharedBackendStopPoolInput,
  ) => Effect.Effect<SharedBackendStatusSnapshot, SharedBackendError>;

  /** Canonical runtime events translated from all pools for `ProviderService.streamEvents`. */
  readonly streamEvents: Stream.Stream<ProviderRuntimeEvent>;

  /** Wait for all currently draining/rotating pools to finish closing cleanly. */
  readonly awaitDrainingPools: Effect.Effect<void>;

  /** Close all pools and child processes immediately on server shutdown. */
  readonly stopAll: Effect.Effect<void>;
}

export class SharedBackendPoolManager extends Context.Service<
  SharedBackendPoolManager,
  SharedBackendPoolManagerShape
>()("t3/provider/sharedBackend/SharedBackendPoolManager") {}

/**
 * Resolves a check for "this thread currently runs through a Shared Backend
 * pool". Reactors that rely on a dedicated session's behaviour (Claude's
 * native project-check hook, idle compaction, message-delivery receipts,
 * monitor cleanup, model-change restarts) skip those assumptions for pooled
 * threads. A thread stays pooled from its first shared turn until it is
 * routed back to a dedicated session or Chat Mode returns to Standard.
 */
export const sharedBackendThreadCheck: Effect.Effect<
  (threadId: ThreadId) => Effect.Effect<boolean>
> = Effect.serviceOption(SharedBackendPoolManager).pipe(
  Effect.map((manager) =>
    Option.isSome(manager)
      ? (threadId: ThreadId) => manager.value.hasThread(threadId)
      : () => Effect.succeed(false),
  ),
);

export interface SharedBackendPoolManagerOptions {
  readonly policy?: SharedBackendEligibilityPolicy | undefined;
  readonly hostFactories?:
    | ReadonlyMap<ProviderDriverKind, SharedBackendSessionHostFactory>
    | undefined;
  readonly maxCrashRetries?: number | undefined;
  readonly maxStalledContinuations?: number | undefined;
  readonly neutralAnchorDir?: string | undefined;
}

function toSharedBackendError(message: string, cause?: unknown): SharedBackendError {
  return new SharedBackendError({
    message,
    ...(cause !== undefined ? { cause } : {}),
  });
}

export const makeSharedBackendPoolManager = Effect.fn("SharedBackendPoolManager.make")(function* (
  options: SharedBackendPoolManagerOptions = {},
) {
  const serverSettings = yield* ServerSettingsService;
  const muxBroker = yield* SharedBackendMuxBroker;
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig);
  const policy = options.policy ?? DEFAULT_SHARED_BACKEND_ELIGIBILITY_POLICY;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const neutralAnchorDir =
    options.neutralAnchorDir ??
    (Option.isSome(serverConfigOpt) ? serverConfigOpt.value.quickChatWorkspaceDir : process.cwd());

  // Tests pin their own factories by driver kind; nothing else is consulted then.
  const pinnedHostFactories = options.hostFactories;
  let antigravityHostFactory: SharedBackendSessionHostFactory | undefined;
  if (pinnedHostFactories === undefined) {
    const spawnerOpt = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    const fsOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
    const pathOpt = yield* Effect.serviceOption(Path.Path);
    if (Option.isSome(spawnerOpt) && Option.isSome(fsOpt) && Option.isSome(pathOpt)) {
      antigravityHostFactory = yield* makeAntigravityAcpSharedBackendHostFactory().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawnerOpt.value),
        Effect.provideService(FileSystem.FileSystem, fsOpt.value),
        Effect.provideService(Path.Path, pathOpt.value),
      );
    }
  }
  const instanceRegistry = yield* ProviderInstanceRegistry;
  const hostPlatform = yield* HostProcessPlatform;
  const adapterHostFactories = new Map<ProviderInstanceId, SharedBackendSessionHostFactory>();

  const adapterHostFactoryFor = (
    registry: ProviderInstanceRegistry["Service"],
    instanceId: ProviderInstanceId,
    driverKind: ProviderDriverKind,
  ): SharedBackendSessionHostFactory => {
    const cached = adapterHostFactories.get(instanceId);
    if (cached !== undefined && cached.driverKind === driverKind) return cached;
    const stateDir = Option.isSome(serverConfigOpt) ? serverConfigOpt.value.stateDir : undefined;
    const factory = makeAdapterSharedBackendHostFactory({
      instanceId,
      driverKind,
      resolveInstance: registry.getInstance(instanceId),
      subscribeInstanceChanges: registry.subscribeChanges,
      ...(stateDir !== undefined
        ? {
            createShellBridge: (config) =>
              Effect.tryPromise(() => createMcpShellBridge(config, stateDir, hostPlatform)).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("shared-backend.shell-bridge.create-failed", {
                    instanceId,
                    cause,
                  }).pipe(Effect.as(undefined)),
                ),
              ),
            removeShellBridge: (config) =>
              Effect.tryPromise(() => removeMcpShellBridge(config, stateDir)).pipe(Effect.ignore),
          }
        : {}),
    });
    adapterHostFactories.set(instanceId, factory);
    return factory;
  };

  /**
   * The host a pool on this instance runs, or undefined when none can run it.
   * Adapter hosts need a live, enabled instance of the same driver.
   */
  const resolveHostFactory = Effect.fn("SharedBackendPoolManager.resolveHostFactory")(function* (
    instanceId: ProviderInstanceId,
    driverKind: ProviderDriverKind,
  ) {
    if (pinnedHostFactories !== undefined) return pinnedHostFactories.get(driverKind);
    const instance = yield* instanceRegistry.getInstance(instanceId);
    if (instance === undefined || !instance.enabled || instance.driverKind !== driverKind) {
      return undefined;
    }
    if (driverKind === ANTIGRAVITY_DRIVER_KIND) return antigravityHostFactory;
    return adapterHostFactoryFor(instanceRegistry, instanceId, driverKind);
  });

  const runtimeEventPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<ProviderRuntimeEvent>(),
    PubSub.shutdown,
  );
  const statusChangesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<SharedBackendStatusSnapshot>(),
    PubSub.shutdown,
  );

  const managerMutex = yield* Semaphore.make(1);
  const poolsByIdRef = yield* Ref.make(new Map<SharedBackendPoolId, SharedBackendPoolShape>());
  const activePoolIdByKeyRef = yield* Ref.make(new Map<string, SharedBackendPoolId>());
  const virtualSessionsRef = yield* Ref.make(new Map<ThreadId, VirtualThreadSessionRecord>());
  const threadPoolRef = yield* Ref.make(new Map<ThreadId, SharedBackendPoolId>());
  const lastSettingsRef = yield* Ref.make<ServerSettings | null>(null);
  let poolSequence = 0;

  const readSettings = Effect.fn("SharedBackendPoolManager.readSettings")(function* () {
    return yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) =>
        toSharedBackendError("Failed to read server settings for Shared Backend.", cause),
      ),
    );
  });

  const collectAllowedRoots = (
    settings: ServerSettings,
    anchorCwd: string,
  ): ReadonlyArray<string> => {
    const roots = new Set<string>([anchorCwd]);
    if (Option.isSome(serverConfigOpt)) {
      roots.add(serverConfigOpt.value.worktreesDir);
      // Image turns hand the pool agent saved copies from here.
      roots.add(serverConfigOpt.value.attachmentsDir);
    }
    const backupDir = settings.backupWorktreesDir.trim();
    if (backupDir.length > 0) {
      roots.add(backupDir);
    }
    return [...roots];
  };

  const buildStatusSnapshot = Effect.fn("SharedBackendPoolManager.buildStatusSnapshot")(function* (
    chatModeOverride?: ChatMode,
  ): Effect.fn.Return<SharedBackendStatusSnapshot, SharedBackendError> {
    const chatMode = chatModeOverride ?? (yield* readSettings()).chatMode;
    const poolsMap = yield* Ref.get(poolsByIdRef);
    const slices = yield* Effect.forEach([...poolsMap.values()], (pool) => pool.getSnapshot(), {
      concurrency: "unbounded",
    });
    const updatedAt = yield* nowIso;
    const pools = slices.map(({ threads: _threads, ...poolStatus }) => poolStatus);
    const threads = slices.flatMap((slice) => slice.threads);
    return {
      chatMode,
      pools,
      threads,
      updatedAt,
    };
  });

  const publishStatusSnapshot = (chatModeOverride?: ChatMode) =>
    buildStatusSnapshot(chatModeOverride).pipe(
      Effect.tap((snapshot) => PubSub.publish(statusChangesPubSub, snapshot)),
      Effect.catchCause((cause) =>
        Effect.logWarning("shared-backend.status.publish-failed", { cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    );

  const createPoolUnlocked = Effect.fn("SharedBackendPoolManager.createPoolUnlocked")(function* (
    poolKey: SharedBackendPoolKey,
    settings: ServerSettings,
  ) {
    const hostFactory = yield* resolveHostFactory(poolKey.instanceId, poolKey.driverKind);
    if (!hostFactory) {
      return yield* toSharedBackendError(
        `No Shared Backend session host can run provider instance '${poolKey.instanceId}'.`,
      );
    }
    const poolId = SharedBackendPoolId.make(
      `pool:${poolKey.instanceId}:${++poolSequence}:${NodeCrypto.randomUUID().slice(0, 8)}`,
    );
    const initialMaxActiveThreads = resolveEffectiveSharedConcurrency(settings, poolKey.instanceId);
    const allowedRoots = collectAllowedRoots(settings, poolKey.trustBoundary.anchorCwd);

    const pool = yield* makeSharedBackendPool({
      poolId,
      poolKey,
      initialMaxActiveThreads,
      contextRotationTokens: settings.sharedBackend.contextRotationTokens,
      allowedRoots,
      hostFactory,
      maxCrashRetries: options.maxCrashRetries,
      maxStalledContinuations: options.maxStalledContinuations,
      callbacks: {
        emitRuntimeEvent: (event) =>
          Effect.gen(function* () {
            if (event.type === "turn.completed") {
              yield* Ref.update(virtualSessionsRef, (current) => {
                const existing = current.get(event.threadId);
                if (!existing || existing.activeTurnId !== event.turnId) return current;
                const next = new Map(current);
                next.set(event.threadId, {
                  ...existing,
                  activeTurnId: null,
                  updatedAt: event.createdAt,
                });
                return next;
              });
              yield* Ref.update(threadPoolRef, (current) => {
                if (current.get(event.threadId) !== poolId) return current;
                const next = new Map(current);
                next.delete(event.threadId);
                return next;
              });
            }
            yield* PubSub.publish(runtimeEventPubSub, event);
          }),
        onSnapshotChanged: () => publishStatusSnapshot().pipe(Effect.asVoid),
        onRotationThresholdReached: (targetPoolId) =>
          rotatePool({
            poolId: targetPoolId,
            reason: "Context window rotation threshold reached",
          }).pipe(Effect.ignore, Effect.forkDetach, Effect.asVoid),
        onPoolClosed: (closedPoolId) =>
          Effect.gen(function* () {
            yield* Ref.update(poolsByIdRef, (current) => {
              if (!current.has(closedPoolId)) return current;
              const next = new Map(current);
              next.delete(closedPoolId);
              return next;
            });
            yield* Ref.update(activePoolIdByKeyRef, (current) => {
              let changed = false;
              const next = new Map(current);
              for (const [k, id] of current) {
                if (id === closedPoolId) {
                  next.delete(k);
                  changed = true;
                }
              }
              return changed ? next : current;
            });
          }),
      },
    }).pipe(Effect.provideService(SharedBackendMuxBroker, muxBroker));

    yield* Ref.update(poolsByIdRef, (current) => {
      const next = new Map(current);
      next.set(poolId, pool);
      return next;
    });
    yield* Ref.update(activePoolIdByKeyRef, (current) => {
      const next = new Map(current);
      next.set(poolKey.key, poolId);
      return next;
    });
    return pool;
  });

  const getOrCreateAcceptingPoolUnlocked = Effect.fn(
    "SharedBackendPoolManager.getOrCreateAcceptingPoolUnlocked",
  )(function* (poolKey: SharedBackendPoolKey, settings: ServerSettings) {
    const keyMap = yield* Ref.get(activePoolIdByKeyRef);
    const poolsMap = yield* Ref.get(poolsByIdRef);
    const existingId = keyMap.get(poolKey.key);
    if (existingId !== undefined) {
      const existing = poolsMap.get(existingId);
      if (existing && (yield* existing.isAcceptingAdmissions())) {
        return existing;
      }
    }
    return yield* createPoolUnlocked(poolKey, settings);
  });

  const selectPools = (
    poolsMap: ReadonlyMap<SharedBackendPoolId, SharedBackendPoolShape>,
    filter: {
      readonly poolId?: SharedBackendPoolId | null | undefined;
      readonly instanceId?: ProviderInstanceId | null | undefined;
    },
  ): ReadonlyArray<SharedBackendPoolShape> => {
    const all = [...poolsMap.values()];
    if (filter.poolId !== undefined && filter.poolId !== null) {
      const target = poolsMap.get(filter.poolId);
      return target ? [target] : [];
    }
    if (filter.instanceId !== undefined && filter.instanceId !== null) {
      return all.filter((pool) => pool.poolKey.instanceId === filter.instanceId);
    }
    return all;
  };

  const rotatePoolsUnlocked = Effect.fn("SharedBackendPoolManager.rotatePoolsUnlocked")(function* (
    targets: ReadonlyArray<SharedBackendPoolShape>,
    settings: ServerSettings,
    options?: {
      readonly overrideModelSelectionByInstance?: ReadonlyMap<ProviderInstanceId, ModelSelection>;
      readonly spawnSuccessorWhenEmpty?: boolean;
    },
  ) {
    for (const agingPool of targets) {
      if (!(yield* agingPool.isAcceptingAdmissions())) continue;

      // Detach aging pool from the active key lookup BEFORE draining so new
      // turns immediately route to the successor pool.
      yield* Ref.update(activePoolIdByKeyRef, (current) => {
        if (current.get(agingPool.poolKey.key) !== agingPool.poolId) return current;
        const next = new Map(current);
        next.delete(agingPool.poolKey.key);
        return next;
      });

      const { migratedEntries } = yield* agingPool.beginDraining("rotating");

      if (migratedEntries.length > 0 || options?.spawnSuccessorWhenEmpty === true) {
        const nextModelSelection =
          options?.overrideModelSelectionByInstance?.get(agingPool.poolKey.instanceId) ??
          resolveEffectiveSharedModelSelection(
            settings,
            agingPool.poolKey.instanceId,
            agingPool.poolKey.modelSelection,
          );
        const successorKey = buildSharedBackendPoolKey({
          instanceId: agingPool.poolKey.instanceId,
          driverKind: agingPool.poolKey.driverKind,
          modelSelection: nextModelSelection,
          trustBoundary: agingPool.poolKey.trustBoundary,
        });
        // Reuse an existing accepting pool for `successorKey` if one already exists
        // (e.g. during a model/effort transition onto an active target pool); for
        // same-key rotation, `agingPool` was already removed from `activePoolIdByKeyRef`
        // above so this creates a fresh successor pool.
        const successor = yield* getOrCreateAcceptingPoolUnlocked(successorKey, settings);
        const migratedAt = yield* nowIso;
        for (const entry of migratedEntries) {
          const submission = entry.submission;
          // Update `threadPoolRef` and `virtualSessionsRef` BEFORE submitting to the
          // successor pool so a fast completion in `emitRuntimeEvent` always observes
          // the successor pool binding and never leaves a stale `threadPoolRef` entry.
          yield* Ref.update(threadPoolRef, (current) => {
            const next = new Map(current);
            next.set(submission.threadId, successor.poolId);
            return next;
          });
          yield* Ref.update(virtualSessionsRef, (current) => {
            const existing = current.get(submission.threadId);
            if (!existing) return current;
            const next = new Map(current);
            next.set(submission.threadId, {
              ...existing,
              poolId: successor.poolId,
              modelSelection: nextModelSelection,
              updatedAt: migratedAt,
            });
            return next;
          });
          yield* successor.submitTurn(submission, entry.completionDeferred);
        }
      }
    }
  });

  /**
   * Eligibility under current settings, failing closed to a dedicated session
   * when no host can run the thread's provider instance.
   */
  const decideRoute = Effect.fn("SharedBackendPoolManager.decideRoute")(function* (
    input: SharedBackendThreadRoutingInput,
    settings: ServerSettings,
    effectiveModelSelection: ModelSelection,
  ) {
    const decision = evaluateSharedBackendEligibility(
      {
        chatMode: settings.chatMode,
        threadId: input.threadId,
        instanceId: input.instanceId,
        driverKind: input.driverKind,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        projectId: input.projectId,
        projectWorkspaceRoot: input.projectWorkspaceRoot,
        worktreePath: input.worktreePath,
        isSideChat: input.isSideChat,
        isDelegatedChat: input.isDelegatedChat,
        isVmAgent: input.isVmAgent,
        vmAgentId: input.vmAgentId,
        effectiveModelSelection,
        threadModelPolicy: input.threadModelPolicy,
        hasAttachments: input.hasAttachments,
        hasUnreadableAttachments: input.hasUnreadableAttachments,
        isStandaloneSlashCommand: input.isStandaloneSlashCommand,
        hasLiveSteerTarget: input.hasLiveSteerTarget,
        hasPendingContextRecovery: input.hasPendingContextRecovery,
        neutralAnchorDir,
      },
      policy,
    );
    if (!decision.eligible) return decision;
    const hostFactory = yield* resolveHostFactory(input.instanceId, input.driverKind);
    if (hostFactory === undefined) {
      return {
        eligible: false,
        surface: decision.surface,
        reason: "provider_unsupported",
      } satisfies SharedBackendEligibilityDecision;
    }
    if (
      hostFactory.supportedRuntimeModes !== undefined &&
      !hostFactory.supportedRuntimeModes.has(input.runtimeMode)
    ) {
      return {
        eligible: false,
        surface: decision.surface,
        reason: "runtime_mode_isolated",
      } satisfies SharedBackendEligibilityDecision;
    }
    return decision;
  });

  const evaluateRoute: SharedBackendPoolManagerShape["evaluateRoute"] = Effect.fn(
    "SharedBackendPoolManager.evaluateRoute",
  )(function* (input) {
    const settings = yield* readSettings().pipe(Effect.orDie);
    const effectiveModelSelection = resolveEffectiveSharedModelSelection(
      settings,
      input.instanceId,
      input.modelSelection,
    );
    const decision = yield* decideRoute(input, settings, effectiveModelSelection);
    return { decision, effectiveModelSelection };
  });

  const toProviderSession = (record: VirtualThreadSessionRecord): ProviderSession => ({
    threadId: record.threadId,
    provider: record.provider,
    providerInstanceId: record.providerInstanceId,
    status: record.activeTurnId !== null ? "running" : "ready",
    runtimeMode: record.runtimeMode,
    // CRITICAL: Always keep cwd = thread's own workingDirectory (worktreePath ?? projectWorkspaceRoot),
    // never the shared backend's anchorCwd, so CheckpointReactor captures diffs on the thread's worktree.
    cwd: record.cwd,
    model: record.modelSelection.model,
    // CRITICAL: Never persist a shared pool's native sessionId as resumeCursor so
    // switching chatMode back to "standard" cleanly starts a dedicated session.
    resumeCursor: undefined,
    ...(record.activeTurnId !== null ? { activeTurnId: record.activeTurnId } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });

  const registerVirtualSession: SharedBackendPoolManagerShape["registerVirtualSession"] = Effect.fn(
    "SharedBackendPoolManager.registerVirtualSession",
  )(function* (input) {
    const settings = yield* readSettings().pipe(Effect.orDie);
    const effectiveModelSelection = resolveEffectiveSharedModelSelection(
      settings,
      input.instanceId,
      input.modelSelection,
    );
    const ts = yield* nowIso;
    const record = yield* Ref.modify(virtualSessionsRef, (current) => {
      const existing = current.get(input.threadId);
      const nextRecord: VirtualThreadSessionRecord = {
        threadId: input.threadId,
        provider: input.driverKind,
        providerInstanceId: input.instanceId,
        runtimeMode: input.runtimeMode,
        cwd: input.workingDirectory,
        worktreePath: input.worktreePath,
        projectWorkspaceRoot: input.projectWorkspaceRoot,
        branch: input.branch,
        modelSelection: effectiveModelSelection,
        createdAt: existing?.createdAt ?? ts,
        updatedAt: ts,
        poolId: existing?.poolId ?? null,
        activeTurnId: existing?.activeTurnId ?? null,
      };
      const next = new Map(current);
      next.set(input.threadId, nextRecord);
      return [nextRecord, next] as const;
    });
    return toProviderSession(record);
  });

  const submitTurn: SharedBackendPoolManagerShape["submitTurn"] = Effect.fn(
    "SharedBackendPoolManager.submitTurn",
  )(function* (input) {
    return yield* managerMutex.withPermits(1)(
      Effect.gen(function* () {
        const settings = yield* readSettings();
        const effectiveModelSelection = resolveEffectiveSharedModelSelection(
          settings,
          input.instanceId,
          input.modelSelection,
        );
        const decision = yield* decideRoute(input, settings, effectiveModelSelection);

        if (!decision.eligible) {
          return yield* toSharedBackendError(
            `Thread '${input.threadId}' is not eligible for Shared Backend (${decision.reason}).`,
          );
        }

        const pool = yield* getOrCreateAcceptingPoolUnlocked(decision.poolKey, settings);
        const turnId = input.turnId ?? TurnId.make(`shared-mux-${NodeCrypto.randomUUID()}`);
        const submittedAt = yield* nowIso;

        yield* Ref.update(virtualSessionsRef, (current) => {
          const existing = current.get(input.threadId);
          const next = new Map(current);
          next.set(input.threadId, {
            threadId: input.threadId,
            provider: input.driverKind,
            providerInstanceId: input.instanceId,
            runtimeMode: input.runtimeMode,
            cwd: input.workingDirectory,
            worktreePath: input.worktreePath,
            projectWorkspaceRoot: input.projectWorkspaceRoot,
            branch: input.branch,
            modelSelection: effectiveModelSelection,
            createdAt: existing?.createdAt ?? submittedAt,
            updatedAt: submittedAt,
            poolId: pool.poolId,
            activeTurnId: turnId,
          });
          return next;
        });
        yield* Ref.update(threadPoolRef, (current) => {
          const next = new Map(current);
          next.set(input.threadId, pool.poolId);
          return next;
        });

        const submitted = yield* pool.submitTurn({
          threadId: input.threadId,
          turnId,
          ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
          prompt: input.prompt,
          workingDirectory: input.workingDirectory,
          worktreePath: input.worktreePath,
          projectWorkspaceRoot: input.projectWorkspaceRoot,
          branch: input.branch,
          projectId: input.projectId,
          surface: decision.surface,
          previousMessages: input.previousMessages,
          attachments: input.attachments,
          submittedAt,
        });

        return {
          poolId: pool.poolId,
          threadId: input.threadId,
          turnId,
          effectiveModelSelection,
          phase: submitted.phase,
          queuePosition: submitted.queuePosition,
          queueDepth: submitted.queueDepth,
          completion: submitted.completion,
        } satisfies SharedBackendSubmitTurnResult;
      }),
    );
  });

  const interruptTurn: SharedBackendPoolManagerShape["interruptTurn"] = Effect.fn(
    "SharedBackendPoolManager.interruptTurn",
  )(function* (threadId, _turnId) {
    const poolId = (yield* Ref.get(threadPoolRef)).get(threadId);
    if (poolId === undefined) return false;
    const pool = (yield* Ref.get(poolsByIdRef)).get(poolId);
    if (!pool) return false;
    const result = yield* pool.cancelThread(threadId, "Turn interrupted by user");
    if (result.cancelled) {
      const ts = yield* nowIso;
      yield* Ref.update(virtualSessionsRef, (current) => {
        const existing = current.get(threadId);
        if (!existing) return current;
        const next = new Map(current);
        next.set(threadId, { ...existing, activeTurnId: null, updatedAt: ts });
        return next;
      });
      yield* Ref.update(threadPoolRef, (current) => {
        const next = new Map(current);
        next.delete(threadId);
        return next;
      });
    }
    return result.cancelled;
  });

  const stopThread: SharedBackendPoolManagerShape["stopThread"] = Effect.fn(
    "SharedBackendPoolManager.stopThread",
  )(function* (threadId) {
    const cancelled = yield* interruptTurn(threadId);
    const removed = yield* Ref.modify(virtualSessionsRef, (current) => {
      if (!current.has(threadId)) return [false, current] as const;
      const next = new Map(current);
      next.delete(threadId);
      return [true, next] as const;
    });
    return cancelled || removed;
  });

  const hasThread: SharedBackendPoolManagerShape["hasThread"] = Effect.fn(
    "SharedBackendPoolManager.hasThread",
  )(function* (threadId) {
    const hasVirtual = (yield* Ref.get(virtualSessionsRef)).has(threadId);
    if (hasVirtual) return true;
    return (yield* Ref.get(threadPoolRef)).has(threadId);
  });

  const hasActiveOrQueuedTurn: SharedBackendPoolManagerShape["hasActiveOrQueuedTurn"] = Effect.fn(
    "SharedBackendPoolManager.hasActiveOrQueuedTurn",
  )(function* (threadId) {
    const poolId = (yield* Ref.get(threadPoolRef)).get(threadId);
    if (poolId === undefined) return false;
    const pool = (yield* Ref.get(poolsByIdRef)).get(poolId);
    if (!pool) return false;
    return yield* pool.hasThread(threadId);
  });

  const listVirtualSessions: SharedBackendPoolManagerShape["listVirtualSessions"] = Effect.fn(
    "SharedBackendPoolManager.listVirtualSessions",
  )(function* () {
    const records = yield* Ref.get(virtualSessionsRef);
    return [...records.values()].map(toProviderSession);
  });

  const getStatus: SharedBackendPoolManagerShape["getStatus"] = buildStatusSnapshot();

  const subscribe: SharedBackendPoolManagerShape["subscribe"] = managerMutex.withPermits(1)(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(statusChangesPubSub);
      const latest = yield* buildStatusSnapshot();
      return {
        latest,
        changes: Stream.fromSubscription(subscription),
      };
    }),
  );

  const applySettingsTransitionUnlocked = Effect.fn(
    "SharedBackendPoolManager.applySettingsTransitionUnlocked",
  )(function* (previous: ServerSettings | null, next: ServerSettings) {
    const poolsMap = yield* Ref.get(poolsByIdRef);
    const pools = [...poolsMap.values()];

    // 1. Reversible chatMode switch: "shared-backend" -> "standard" gracefully
    //    drains all active pools without dropping any in-flight or already-queued turns.
    if (previous?.chatMode === "shared-backend" && next.chatMode === "standard") {
      yield* Ref.set(activePoolIdByKeyRef, new Map());
      for (const pool of pools) {
        yield* pool.beginDraining("draining", { extractQueued: false });
      }
      // Clear idle virtual sessions (active turns stay visible until they finish).
      yield* Ref.update(virtualSessionsRef, (current) => {
        const remaining = new Map<ThreadId, VirtualThreadSessionRecord>();
        for (const [tid, rec] of current) {
          if (rec.activeTurnId !== null) {
            remaining.set(tid, rec);
          }
        }
        return remaining;
      });
    }

    // 2. Dynamic concurrency scaling on all live pools.
    for (const pool of pools) {
      const nextLimit = resolveEffectiveSharedConcurrency(next, pool.poolKey.instanceId);
      yield* pool.setMaxActiveThreads(nextLimit);
      yield* pool.setContextRotationTokens(next.sharedBackend.contextRotationTokens);
    }

    // 3. Model / effort change draining & rolling rotation per provider instance.
    if (next.chatMode === "shared-backend") {
      const poolsToRotate: SharedBackendPoolShape[] = [];
      for (const pool of pools) {
        if (!(yield* pool.isAcceptingAdmissions())) continue;
        const desiredModel = resolveEffectiveSharedModelSelection(
          next,
          pool.poolKey.instanceId,
          pool.poolKey.modelSelection,
        );
        if (
          canonicalModelSelectionKey(desiredModel) !==
          canonicalModelSelectionKey(pool.poolKey.modelSelection)
        ) {
          poolsToRotate.push(pool);
        }
      }
      if (poolsToRotate.length > 0) {
        yield* rotatePoolsUnlocked(poolsToRotate, next);
      }
    }
  });

  const setConcurrency: SharedBackendPoolManagerShape["setConcurrency"] = Effect.fn(
    "SharedBackendPoolManager.setConcurrency",
  )(function* (input) {
    const patch =
      input.instanceId !== undefined && input.instanceId !== null
        ? {
            sharedBackend: {
              instances: {
                [input.instanceId]: {
                  maxActiveThreads: input.maxActiveThreads,
                },
              },
            },
          }
        : input.maxActiveThreads !== null
          ? {
              sharedBackend: {
                maxActiveThreads: input.maxActiveThreads,
              },
            }
          : null;

    if (patch === null) {
      return yield* toSharedBackendError("Global Shared Backend concurrency cannot be null.");
    }

    return yield* managerMutex.withPermits(1)(
      Effect.gen(function* () {
        const previous = yield* Ref.get(lastSettingsRef);
        const updatedSettings = yield* serverSettings
          .updateSettings(patch)
          .pipe(
            Effect.mapError((cause) =>
              toSharedBackendError("Failed to persist Shared Backend concurrency.", cause),
            ),
          );
        yield* Ref.set(lastSettingsRef, updatedSettings);
        yield* applySettingsTransitionUnlocked(previous, updatedSettings);
        const snapshot = yield* buildStatusSnapshot(updatedSettings.chatMode);
        yield* PubSub.publish(statusChangesPubSub, snapshot);
        return snapshot;
      }),
    );
  });

  const rotatePool: SharedBackendPoolManagerShape["rotatePool"] = Effect.fn(
    "SharedBackendPoolManager.rotatePool",
  )(function* (input) {
    return yield* managerMutex.withPermits(1)(
      Effect.gen(function* () {
        const settings = yield* readSettings();
        const poolsMap = yield* Ref.get(poolsByIdRef);
        const targets = selectPools(poolsMap, input);
        yield* rotatePoolsUnlocked(targets, settings);
        const snapshot = yield* buildStatusSnapshot(settings.chatMode);
        yield* PubSub.publish(statusChangesPubSub, snapshot);
        return snapshot;
      }),
    );
  });

  const stopPool: SharedBackendPoolManagerShape["stopPool"] = Effect.fn(
    "SharedBackendPoolManager.stopPool",
  )(function* (input) {
    return yield* managerMutex.withPermits(1)(
      Effect.gen(function* () {
        const settings = yield* readSettings();
        const poolsMap = yield* Ref.get(poolsByIdRef);
        const targets = selectPools(poolsMap, input);
        for (const pool of targets) {
          yield* Ref.update(activePoolIdByKeyRef, (current) => {
            if (current.get(pool.poolKey.key) !== pool.poolId) return current;
            const next = new Map(current);
            next.delete(pool.poolKey.key);
            return next;
          });
          const { migratedEntries } = yield* pool.beginDraining("draining");
          // Stop cancels unadmitted queued turns cleanly while letting active turns drain.
          for (const entry of migratedEntries) {
            const queued = entry.submission;
            const reason = input.reason ?? "Shared Backend pool stopped";
            yield* Deferred.succeed(entry.completionDeferred, {
              status: "interrupted",
              reason,
            }).pipe(Effect.ignore);
            const ts = yield* nowIso;
            yield* PubSub.publish(runtimeEventPubSub, {
              eventId: EventId.make(
                `shared-mux-stop:${pool.poolId}:${queued.threadId}:${queued.turnId}`,
              ),
              provider: pool.poolKey.driverKind,
              providerInstanceId: pool.poolKey.instanceId,
              threadId: queued.threadId,
              turnId: queued.turnId,
              createdAt: ts,
              type: "turn.completed",
              payload: {
                state: "interrupted",
                errorMessage: reason,
              },
            });
            yield* Ref.update(threadPoolRef, (current) => {
              const next = new Map(current);
              next.delete(queued.threadId);
              return next;
            });
            yield* Ref.update(virtualSessionsRef, (current) => {
              const existing = current.get(queued.threadId);
              if (!existing) return current;
              const next = new Map(current);
              next.set(queued.threadId, {
                ...existing,
                activeTurnId:
                  existing.activeTurnId === queued.turnId ? null : existing.activeTurnId,
                updatedAt: ts,
              });
              return next;
            });
          }
        }
        const snapshot = yield* buildStatusSnapshot(settings.chatMode);
        yield* PubSub.publish(statusChangesPubSub, snapshot);
        return snapshot;
      }),
    );
  });

  const awaitDrainingPools: SharedBackendPoolManagerShape["awaitDrainingPools"] = Effect.gen(
    function* () {
      const pools = [...(yield* Ref.get(poolsByIdRef)).values()];
      const draining: SharedBackendPoolShape[] = [];
      for (const pool of pools) {
        if (!(yield* pool.isAcceptingAdmissions())) {
          draining.push(pool);
        }
      }
      yield* Effect.forEach(draining, (pool) => pool.awaitClosed, {
        concurrency: "unbounded",
        discard: true,
      });
    },
  );

  const stopAll: SharedBackendPoolManagerShape["stopAll"] = Effect.gen(function* () {
    const pools = [...(yield* Ref.get(poolsByIdRef)).values()];
    yield* Effect.forEach(
      pools,
      (pool) => pool.close({ failPendingReason: "Server shutting down." }).pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true },
    );
    yield* Ref.set(poolsByIdRef, new Map());
    yield* Ref.set(activePoolIdByKeyRef, new Map());
    yield* Ref.set(virtualSessionsRef, new Map());
    yield* Ref.set(threadPoolRef, new Map());
  }).pipe(Effect.withSpan("SharedBackendPoolManager.stopAll"));

  // Subscribe to ServerSettings changes synchronously before reading initial
  // settings so no transition is dropped during startup.
  const settingsChanges = yield* serverSettings.subscribeChanges;
  const initialSettings = yield* serverSettings.getSettings.pipe(Effect.option);
  if (Option.isSome(initialSettings)) {
    yield* Ref.set(lastSettingsRef, initialSettings.value);
  }

  yield* Stream.runForEach(settingsChanges, (nextSettings) =>
    managerMutex.withPermits(1)(
      Effect.gen(function* () {
        const previous = yield* Ref.get(lastSettingsRef);
        const sharedChanged =
          previous === null ||
          previous.chatMode !== nextSettings.chatMode ||
          !Equal.equals(previous.sharedBackend, nextSettings.sharedBackend);
        yield* Ref.set(lastSettingsRef, nextSettings);
        if (!sharedChanged) return;
        yield* applySettingsTransitionUnlocked(previous, nextSettings);
        const snapshot = yield* buildStatusSnapshot(nextSettings.chatMode);
        yield* PubSub.publish(statusChangesPubSub, snapshot);
      }),
    ),
  ).pipe(Effect.forkScoped);

  yield* Effect.addFinalizer(() => stopAll.pipe(Effect.ignore));

  return SharedBackendPoolManager.of({
    evaluateRoute,
    registerVirtualSession,
    submitTurn,
    interruptTurn,
    stopThread,
    hasThread,
    hasActiveOrQueuedTurn,
    listVirtualSessions,
    getStatus,
    subscribe,
    setConcurrency,
    rotatePool,
    stopPool,
    get streamEvents() {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
    awaitDrainingPools,
    stopAll,
  });
});

export const SharedBackendPoolManagerLive = Layer.effect(
  SharedBackendPoolManager,
  makeSharedBackendPoolManager(),
);

export function makeSharedBackendPoolManagerLive(options?: SharedBackendPoolManagerOptions) {
  return Layer.effect(SharedBackendPoolManager, makeSharedBackendPoolManager(options));
}
