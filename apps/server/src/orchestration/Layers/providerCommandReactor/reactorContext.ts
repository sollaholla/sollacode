import { resolveThreadModelPolicies, modelPolicyError } from "../../modelAccessPolicy.ts";
import {
  getProviderOrchestrationCapabilities,
  isSessionProcessOwnedBackgroundTask,
} from "../../../provider/providerCapabilities.ts";
import { providerTextOfMessages } from "../../messageSender.ts";
import {
  clearMessagesPermissionNotice,
  peekMessagesPermissionNotice,
} from "../../../messages/messagesPermissionNotices.ts";
import { isHeldMessageId, removedHeldMessageIds } from "@t3tools/shared/heldMessages";
import {
  type ChatAttachment,
  CommandId,
  EventId,
  MessageId,
  ModelSelection,
  type OrchestrationThread,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ProjectId,
  type OrchestrationSession,
  ThreadId,
  type ProviderPendingContextRecovery,
  type ProviderLiveSteerTarget,
  type ProviderSession,
  type TurnId,
  RuntimeTaskId,
} from "@t3tools/contracts";
import { sessionNeedsProviderReset } from "@t3tools/shared/agentMode";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import { providerDisplayLabel } from "@t3tools/shared/model";
import { providerDriverHasSollaMcpTools } from "@t3tools/shared/providerDrivers";
import {
  compactsBeforeNextMessage,
  latestIdleCompactionReading,
} from "@t3tools/shared/idleCompaction";
import { SETTINGS_UPDATE_MESSAGE_PREFIX } from "@t3tools/shared/settingsPrompt";
import {
  formatSollaToolUpdateChipLabel,
  SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
} from "@t3tools/shared/sollaToolUpdate";
import { buildVoiceTranscriptTurnInput } from "../../voiceTranscriptContext.ts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import { resolveThreadWorkspaceCwd } from "../../../checkpointing/Utils.ts";
import { AgentContacts } from "../../../messages/ContactsHost.ts";
import { ServerConfig } from "../../../config.ts";
import { boundProviderTurnInput } from "../../providerInputBounding.ts";
import { ProviderAdapterRequestError } from "../../../provider/Errors.ts";
import { ProjectCheckStore } from "../../../provider/projectCheckHook.ts";
import { SollaSkillsStore } from "../../../provider/sollaSkills.ts";
import { historyResetReminderBlock } from "../../../provider/contextRecovery.ts";
import { formatProviderFailureDetail } from "../../../provider/providerFailureMessage.ts";
import { TextGeneration } from "../../../textGeneration/TextGeneration.ts";
import {
  ProviderService,
  type DeliveredSollaToolUpdate,
  type ProviderServiceSendTurnOptions,
} from "../../../provider/Services/ProviderService.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { ProviderSessionDirectory } from "../../../provider/Services/ProviderSessionDirectory.ts";
import { ThreadWorkObligationRepository } from "../../../persistence/Services/ThreadWorkObligations.ts";
import { OrchestrationEngineService } from "../../Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionPersistedTurnStartContext,
} from "../../Services/ProjectionSnapshotQuery.ts";
import { THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT } from "../ProjectionSnapshotQuery.ts";
import { ThreadWorkScheduler } from "../../Services/ThreadWorkScheduler.ts";
import {
  resolveSourceControlWriterModelSelection,
  resolveUtilityAiModelSelection,
  ServerSettingsService,
} from "../../../serverSettings.ts";
import { VcsStatusBroadcaster } from "../../../vcs/VcsStatusBroadcaster.ts";
import { GitWorkflowService } from "../../../git/GitWorkflowService.ts";
import { ActionApprovalBroker } from "../../../mcp/toolkits/actionApproval/ActionApprovalBroker.ts";
import {
  buildOutgoingProviderHandoffContext,
  buildProviderHandoffSummary,
  buildProviderHandoffTurnInput,
  canOutgoingProviderGenerateHandoff,
  deriveProviderHandoffContinuity,
  isValidGeneratedProviderHandoffPrompt,
  type GeneratedProviderHandoff,
} from "../../ProviderHandoff.ts";
import {
  outstandingBackgroundTasks,
  isAgentAutoResumeMessageId,
  recoveryDeliverySourceMessageId,
  startupResumeSourceTurnId,
} from "../../agentModeContinuation.ts";
import {
  PROVIDER_MESSAGE_TEXT_SAMPLE_CHARS,
  isProviderDriverKind,
  type TurnStartRequestedPayload,
  toNonEmptyProviderInput,
  modelSelectionStatusDetail,
  mapProviderSessionStatusToOrchestrationStatus,
  HANDLED_TURN_START_KEY_MAX,
  HANDLED_TURN_START_KEY_TTL,
  PENDING_FORK_DELIVERY_REASON,
  PENDING_FORK_SETTLE_TIMEOUT,
  RESOLVE_THREAD_MESSAGE_LIMIT,
  threadMessageWindowMayBeTruncated,
  isPersonIntentMessage,
  providerErrorLabel,
  providerErrorLabelFromInstanceHint,
  canReplaceThreadTitle,
  isLocalProviderResumeTimeout,
  queuedPromotionCoveredMessageIds,
  buildGeneratedWorktreeBranchName,
  providerInteractionMode,
} from "../ProviderCommandReactor.logic.ts";
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export interface ProviderCommandReactorLiveOptions {
  readonly providerSilenceRestartMs?: number;
  readonly providerMidTurnSilenceRestartMs?: number;
  readonly staleSteerReconcileGraceMs?: number;
}

export const makeProviderCommandReactorContext = (options?: ProviderCommandReactorLiveOptions) =>
  Effect.gen(function* () {
    // Stamped once at construction so the background-task gate can tell a task
    // this process is actually supervising from one stranded by a restart.
    const processStartedAtEpochMs = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
    const crypto = yield* Crypto.Crypto;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const providerService = yield* ProviderService;
    const providerSessionDirectory = yield* ProviderSessionDirectory;
    const actionApprovalBroker = yield* ActionApprovalBroker;
    const providerRegistry = yield* ProviderRegistry;
    const threadWorkObligations = yield* ThreadWorkObligationRepository;
    const threadWorkScheduler = yield* ThreadWorkScheduler;
    const gitWorkflow = yield* GitWorkflowService;
    const vcsStatusBroadcaster = yield* VcsStatusBroadcaster;
    const textGeneration = yield* TextGeneration;
    const serverSettingsService = yield* ServerSettingsService;
    const fileSystem = yield* FileSystem.FileSystem;
    const filePath = yield* Path.Path;
    const serverConfig = yield* ServerConfig;
    const agentContacts = yield* Effect.serviceOption(AgentContacts);
    const projectCheckStore = Option.getOrUndefined(yield* Effect.serviceOption(ProjectCheckStore));
    const sollaSkillsStore = Option.getOrUndefined(yield* Effect.serviceOption(SollaSkillsStore));
    const serverCommandId = (tag: string) =>
      crypto.randomUUIDv4.pipe(Effect.map((uuid) => CommandId.make(`server:${tag}:${uuid}`)));
    const serverEventId = () => crypto.randomUUIDv4.pipe(Effect.map(EventId.make));
    const handledTurnStartKeys = yield* Cache.make<string, true>({
      capacity: HANDLED_TURN_START_KEY_MAX,
      timeToLive: HANDLED_TURN_START_KEY_TTL,
      lookup: () => Effect.succeed(true),
    });
    const deliveryStateWaiters = new Map<string, Set<Deferred.Deferred<void>>>();
    const wakeDeliveryStateWaiters = Effect.fn("wakeDeliveryStateWaiters")(function* (
      threadId: ThreadId,
    ) {
      const key = String(threadId);
      const waiters = deliveryStateWaiters.get(key);
      if (waiters === undefined) return;
      deliveryStateWaiters.delete(key);
      yield* Effect.forEach(waiters, (waiter) => Deferred.succeed(waiter, undefined), {
        discard: true,
      });
    });

    const hasHandledTurnStartRecently = (key: string) =>
      Cache.getOption(handledTurnStartKeys, key).pipe(
        Effect.flatMap((cached) =>
          Cache.set(handledTurnStartKeys, key, true).pipe(Effect.as(Option.isSome(cached))),
        ),
      );

    const threadModelSelections = new Map<string, ModelSelection>();
    /**
     * Mid-turn sends whose steer failed because the turn was ending (its
     * session closing or restarting under the send). Each gets one more steer
     * into the next turn that starts on its thread, so it does not sit behind
     * a whole turn begun by an older queued message. Keyed by thread id; run
     * and cleared by the thread's next running session.
     */
    const deferredSteerRetries = new Map<
      string,
      Array<{
        readonly fromTurnId: string;
        readonly retry: (turnId: TurnId) => Effect.Effect<void, never, Scope.Scope>;
      }>
    >();
    /**
     * Forks whose provider conversation is still being copied, by target thread.
     *
     * A side chat's first message is delivered by the durable scheduler, which
     * polls every second, while the fork runs on this reactor's event worker and
     * can take seconds to copy a long conversation. Starting the session first
     * ran the turn without the parent's context; the fork then landed on the
     * live turn, and its session write (no active turn) settled the turn, so
     * the chat read "done" while the provider kept working (2026-09-25).
     * Registered when the fork event arrives, settled when its handler ends;
     * every session start for that thread waits on it.
     */
    const pendingForks = new Map<string, Deferred.Deferred<void>>();
    /** First deliveries handed back while a fork copied, to re-arm when it settles. */
    const forkHeldDeliveries = new Map<string, Set<string>>();
    /**
     * Queued messages this process has handed to a provider, so a send still
     * waiting for its `provider.queue.promoted` receipt is never mistaken for
     * one that was never sent. Bounded: after a restart the receipts are
     * durable, so only in-flight sends need this.
     */
    const dispatchedHeldMessageIds = new Set<string>();
    const noteHeldMessageDispatched = (messageId: MessageId | undefined) => {
      if (messageId === undefined || !isHeldMessageId(messageId)) return;
      dispatchedHeldMessageIds.delete(String(messageId));
      dispatchedHeldMessageIds.add(String(messageId));
      if (dispatchedHeldMessageIds.size > 2_000) {
        const oldest = dispatchedHeldMessageIds.values().next().value;
        if (oldest !== undefined) dispatchedHeldMessageIds.delete(oldest);
      }
    };
    const awaitPendingFork = (threadId: ThreadId) =>
      Effect.suspend(() => {
        const pending = pendingForks.get(String(threadId));
        if (pending === undefined) return Effect.void;
        return Deferred.await(pending).pipe(
          Effect.timeoutOption(PENDING_FORK_SETTLE_TIMEOUT),
          Effect.flatMap((settled) => {
            if (Option.isSome(settled)) return Effect.void;
            // Never strand the thread behind a fork handler that did not run.
            if (pendingForks.get(String(threadId)) === pending) {
              pendingForks.delete(String(threadId));
            }
            return Effect.logWarning("provider.fork.settle-timeout", { threadId });
          }),
        );
      });
    const settlePendingFork = Effect.fnUntraced(function* (threadId: ThreadId) {
      const pending = pendingForks.get(String(threadId));
      if (pending === undefined) return;
      pendingForks.delete(String(threadId));
      yield* Deferred.succeed(pending, undefined);
      const held = forkHeldDeliveries.get(String(threadId)) ?? new Set<string>();
      forkHeldDeliveries.delete(String(threadId));
      // Due now rather than at their retry time. A row whose hand-back has not
      // been recorded yet is left to that retry.
      const now = yield* nowIso;
      yield* Effect.forEach(
        held,
        (obligationId) =>
          threadWorkObligations.getById(obligationId).pipe(
            Effect.flatMap((row) =>
              Option.isSome(row) &&
              row.value.state === "sleeping" &&
              row.value.blockedReason === PENDING_FORK_DELIVERY_REASON
                ? threadWorkObligations.transition({
                    obligationId,
                    expectedState: "sleeping",
                    expectedAttempt: row.value.attempt,
                    state: "sleeping",
                    nextAttemptAt: now,
                    claimedAt: null,
                    leaseExpiresAt: null,
                    blockedReason: null,
                    updatedAt: now,
                  })
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("provider.fork.rearm-delivery-failed", {
                threadId,
                obligationId,
                cause: Cause.pretty(cause),
              }),
            ),
          ),
        { discard: true },
      );
      yield* threadWorkScheduler.wake();
    });
    const modelSelectionsEqual = (left: ModelSelection, right: ModelSelection): boolean =>
      left.instanceId === right.instanceId &&
      left.model === right.model &&
      JSON.stringify(left.options ?? null) === JSON.stringify(right.options ?? null);
    /**
     * Whether a send's model selection is still the newest one on its thread.
     *
     * A provider can hold a send for the whole turn — ACP adapters resolve
     * `sendTurn` only when the turn ends — and the selection-accepted
     * bookkeeping runs when it resolves. Writing the request's selection back
     * at that point clobbered whatever the user had chosen in the meantime.
     * Observed 2026-09-01: a message queued into a Grok turn at 19:44 resolved
     * at 19:49:16, one second after the user switched the thread to Claude,
     * and wrote Grok back over the switch — the picker flipped back and the
     * switch had to be applied twice. The cache holds the last selection any
     * command put on the thread, so a mismatch means something newer landed
     * and the stale write must be skipped.
     */
    const modelSelectionStillRequested = (
      threadId: ThreadId,
      requested: ModelSelection,
    ): boolean => {
      const latest = threadModelSelections.get(threadId);
      return latest === undefined || modelSelectionsEqual(latest, requested);
    };
    // Desired thread metadata can advance before the provider has applied it.
    // Keep the selection used to configure the live session separately so a
    // metadata update cannot make a stale Claude session look current.
    const providerSessionModelSelections = new Map<string, ModelSelection>();
    const appendProviderFailureActivity = (input: {
      readonly threadId: ThreadId;
      readonly kind:
        | "provider.turn.start.failed"
        | "provider.turn.interrupt.failed"
        | "provider.approval.respond.failed"
        | "provider.user-input.respond.failed"
        | "provider.session.stop.failed"
        | "provider.task.stop.failed"
        | "provider.queue.promote.failed";
      readonly summary: string;
      readonly detail: string;
      readonly turnId: TurnId | null;
      readonly createdAt: string;
      readonly requestId?: string;
      /**
       * The user message a failed turn start was delivering. `cancelled` means
       * nothing will retry it, so clients stop presenting it as queued.
       */
      readonly delivery?: { readonly messageId: MessageId; readonly cancelled: boolean };
    }) =>
      Effect.all({
        commandId: serverCommandId("provider-failure-activity"),
        eventId: serverEventId(),
      }).pipe(
        Effect.flatMap(({ commandId, eventId }) =>
          orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId,
            threadId: input.threadId,
            activity: {
              id: eventId,
              tone: "error",
              kind: input.kind,
              summary: input.summary,
              payload: {
                detail: input.detail,
                ...(input.requestId ? { requestId: input.requestId } : {}),
                ...(input.delivery
                  ? {
                      messageId: input.delivery.messageId,
                      deliveryCancelled: input.delivery.cancelled,
                    }
                  : {}),
              },
              turnId: input.turnId,
              createdAt: input.createdAt,
            },
            createdAt: input.createdAt,
          }),
        ),
      );

    const appendQueuedTurnPromotionActivity = (input: {
      readonly threadId: ThreadId;
      readonly turnId: TurnId | null;
      readonly messageIds: ReadonlyArray<MessageId>;
      readonly requestId: string;
      readonly createdAt: string;
    }) =>
      Effect.all({
        commandId: serverCommandId("provider-queue-promoted-activity"),
        eventId: serverEventId(),
      }).pipe(
        Effect.flatMap(({ commandId, eventId }) =>
          orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId,
            threadId: input.threadId,
            activity: {
              id: eventId,
              tone: "info",
              kind: "provider.queue.promoted",
              summary: "Queued messages sent now",
              payload: { messageIds: input.messageIds, requestId: input.requestId },
              turnId: input.turnId,
              createdAt: input.createdAt,
            },
            createdAt: input.createdAt,
          }),
        ),
      );

    /**
     * A queued message handed to the running turn can no longer be cancelled,
     * but the provider only confirms it at its next step, minutes later during
     * a long command. Tell clients at the hand-off so the queue panel stops
     * offering Cancel and Edit, and again if the hand-off fails and the message
     * goes back to waiting.
     */
    const appendQueuedTurnHandoffActivity = (input: {
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly messageId: MessageId;
      readonly kind: "provider.queue.steered" | "provider.queue.steer-returned";
      readonly createdAt: string;
    }) =>
      Effect.all({
        commandId: serverCommandId("provider-queue-handoff-activity"),
        eventId: serverEventId(),
      }).pipe(
        Effect.flatMap(({ commandId, eventId }) =>
          orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId,
            threadId: input.threadId,
            activity: {
              id: eventId,
              tone: "info",
              kind: input.kind,
              summary:
                input.kind === "provider.queue.steered"
                  ? "Queued message handed to the running turn"
                  : "Queued message waiting again",
              payload: { messageIds: [input.messageId] },
              turnId: input.turnId,
              createdAt: input.createdAt,
            },
            createdAt: input.createdAt,
          }),
        ),
        // Presentation only: never fail a delivery over its announcement.
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("provider.queue.handoff-activity-failed", {
                threadId: input.threadId,
                messageId: input.messageId,
                cause: Cause.pretty(cause),
              }),
        ),
      );

    const formatFailureDetail = (cause: Cause.Cause<unknown>): string =>
      formatProviderFailureDetail(cause);

    const setThreadSession = (input: {
      readonly threadId: ThreadId;
      readonly session: OrchestrationSession;
      readonly createdAt: string;
      readonly expectedSession?: {
        readonly updatedAt: string;
        readonly activeTurnId: TurnId | null;
      };
    }) =>
      serverCommandId("provider-session-set").pipe(
        Effect.flatMap((commandId) =>
          orchestrationEngine.dispatch({
            type: "thread.session.set",
            commandId,
            threadId: input.threadId,
            session: input.session,
            ...(input.expectedSession === undefined
              ? {}
              : { expectedSession: input.expectedSession }),
            createdAt: input.createdAt,
          }),
        ),
      );

    const setThreadSessionErrorOnTurnStartFailure = Effect.fnUntraced(function* (input: {
      readonly threadId: ThreadId;
      readonly detail: string;
      readonly failureKind: Exclude<OrchestrationSession["failureKind"], undefined>;
      readonly createdAt: string;
    }) {
      const thread = yield* resolveThread(input.threadId);
      if (!thread) {
        return;
      }
      const session = thread.session;
      yield* setThreadSession({
        threadId: input.threadId,
        session: {
          ...(session ?? {
            threadId: input.threadId,
            providerName: null,
            providerInstanceId: thread.modelSelection.instanceId,
            runtimeMode: thread.runtimeMode,
          }),
          status: session?.status === "stopped" ? "stopped" : "error",
          activeTurnId: null,
          lastError: input.detail,
          failureKind: input.failureKind,
          updatedAt: input.createdAt,
        },
        createdAt: input.createdAt,
      });
    });

    const resolveProject = Effect.fnUntraced(function* (projectId: ProjectId) {
      return yield* projectionSnapshotQuery
        .getProjectShellById(projectId)
        .pipe(Effect.map(Option.getOrUndefined));
    });

    /**
     * The thread as the reactor needs it: the newest RESOLVE_THREAD_MESSAGE_LIMIT
     * messages plus every held message still queued. Reading all of them cost
     * ~570 ms per call on a 15k-message thread, several times per send, all on
     * the main thread. The reactor's history reads are "since the person last
     * spoke" walks, so a full window with no message of theirs in it (a long
     * autonomous run) falls back to the whole thread rather than miscount.
     */
    const resolveThread = Effect.fnUntraced(function* (threadId: ThreadId) {
      const recent = yield* projectionSnapshotQuery
        .getThreadDetailById(threadId, {
          activityLimit: THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
          messageLimit: RESOLVE_THREAD_MESSAGE_LIMIT,
          includeQueuedHeldMessages: true,
        })
        .pipe(Effect.map(Option.getOrUndefined));
      if (
        recent === undefined ||
        !threadMessageWindowMayBeTruncated(recent) ||
        // A queued held message is added however old it is, so it says
        // nothing about whether the window reaches back far enough.
        recent.messages.some(
          (message) =>
            isPersonIntentMessage(message) &&
            !(isHeldMessageId(message.id) && message.queueState === "queued"),
        )
      ) {
        return recent;
      }
      return yield* projectionSnapshotQuery
        .getThreadDetailById(threadId, {
          activityLimit: THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
        })
        .pipe(Effect.map(Option.getOrUndefined));
    });

    const checkModelPolicy = Effect.fn("checkModelPolicy")(function* (
      threadId: ThreadId,
      selection: ModelSelection,
    ) {
      const policies = yield* resolveThreadModelPolicies({
        threadId,
        settings: yield* serverSettingsService.getSettings,
        getThread: projectionSnapshotQuery.getThreadShellById,
      });
      const detail = modelPolicyError(policies, selection);
      if (detail)
        return yield* new ProviderAdapterRequestError({
          provider: providerErrorLabelFromInstanceHint({
            instanceId: String(selection.instanceId),
          }),
          method: "model.policy",
          detail,
        });
    });

    const sendTurnWithModelPolicy = Effect.fn("sendTurnWithModelPolicy")(function* (
      request: Parameters<typeof providerService.sendTurn>[0],
      options?: Parameters<typeof providerService.sendTurn>[1],
    ) {
      const thread = yield* resolveThread(request.threadId);
      if (!thread)
        return yield* Effect.die(new Error(`Thread '${request.threadId}' was not found.`));
      yield* checkModelPolicy(request.threadId, request.modelSelection ?? thread.modelSelection);
      noteHeldMessageDispatched(request.messageId);
      let deliveredSollaToolUpdate: DeliveredSollaToolUpdate | undefined;
      return yield* providerService
        .sendTurn(request, {
          ...options,
          onSollaToolUpdateDelivered: (update) => {
            deliveredSollaToolUpdate = update;
            options?.onSollaToolUpdateDelivered?.(update);
          },
        })
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              const pendingNotice = peekMessagesPermissionNotice(request.threadId);
              if (pendingNotice !== null && (request.input ?? "").includes(pendingNotice)) {
                clearMessagesPermissionNotice(request.threadId);
              }
            }),
          ),
          Effect.tap((turn) => {
            if (deliveredSollaToolUpdate === undefined) {
              return Effect.void;
            }
            const update = deliveredSollaToolUpdate;
            return Effect.gen(function* () {
              const recoverySourceMessageId =
                request.messageId !== undefined
                  ? recoveryDeliverySourceMessageId(request.threadId, String(request.messageId))
                  : null;
              const originMessageId = recoverySourceMessageId ?? request.messageId;
              // Recovery retries (both active-turn and agent-continuation) run
              // after pre-crash work, so stamp at delivery time rather than
              // backdating before the crashed turn.
              const originMessage =
                recoverySourceMessageId === null && originMessageId !== undefined
                  ? thread.messages.find((entry) => entry.id === originMessageId)
                  : undefined;
              const createdAt = originMessage?.createdAt ?? (yield* nowIso);
              const { commandId, eventId } = yield* Effect.all({
                commandId: serverCommandId("solla-tools-updated"),
                eventId: serverEventId(),
              });
              yield* orchestrationEngine.dispatch({
                type: "thread.activity.append",
                commandId,
                threadId: request.threadId,
                activity: {
                  id: eventId,
                  tone: "info",
                  kind: SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
                  summary: formatSollaToolUpdateChipLabel(update.toolNames),
                  payload: {
                    toolNames: update.toolNames,
                    prompt: update.prompt,
                    ...(originMessageId !== undefined ? { messageId: originMessageId } : {}),
                  },
                  turnId: turn.turnId,
                  createdAt,
                },
                createdAt,
              });
            }).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logWarning("provider.solla-tools-updated.activity-append-failed", {
                      threadId: request.threadId,
                      turnId: turn.turnId,
                      toolCount: update.toolNames.length,
                      cause: Cause.pretty(cause),
                    }),
              ),
            );
          }),
        );
    });

    /**
     * Whether a queued message has provably never been handed to a provider:
     * no send from this process and no delivery receipt on the thread. Every
     * path that sends a queued message records `provider.queue.promoted`
     * (receipt-capable adapters also record `message.delivered`), so a missing
     * receipt means its turn slot was bound to some other turn. Unreadable
     * receipts answer false, keeping the old trust in the bound turn rather
     * than risking a second send.
     */
    const heldMessageNeverSent = (input: {
      readonly thread: OrchestrationThread;
      readonly messageId: MessageId;
    }) =>
      Effect.gen(function* () {
        if (!isHeldMessageId(input.messageId)) return false;
        if (dispatchedHeldMessageIds.has(String(input.messageId))) return false;
        if (queuedPromotionCoveredMessageIds(input.thread.activities).has(String(input.messageId)))
          return false;
        if (!projectionSnapshotQuery.getThreadDeliveredMessageIds) return false;
        const delivered = yield* projectionSnapshotQuery
          .getThreadDeliveredMessageIds(input.thread.id, "1970-01-01T00:00:00.000Z")
          .pipe(Effect.orElseSucceed(() => undefined));
        return delivered !== undefined && !delivered.has(String(input.messageId));
      });

    /**
     * The thread's durable resume cursor when `targetInstanceId` reads the same
     * native sessions as the instance that wrote it, so moving between them
     * (a second Claude login) continues the conversation instead of handing
     * off a digest.
     */
    const resumeCursorAcrossInstances = Effect.fn("resumeCursorAcrossInstances")(
      function* (threadId: ThreadId, targetInstanceId: ProviderInstanceId) {
        const binding = Option.getOrUndefined(yield* providerSessionDirectory.getBinding(threadId));
        const sourceInstanceId = binding?.providerInstanceId;
        if (
          binding === undefined ||
          sourceInstanceId === undefined ||
          sourceInstanceId === targetInstanceId ||
          binding.resumeCursor === null ||
          binding.resumeCursor === undefined
        ) {
          return undefined;
        }
        const [source, target] = yield* Effect.all([
          providerService.getInstanceInfo(sourceInstanceId),
          providerService.getInstanceInfo(targetInstanceId),
        ]);
        return source.continuationIdentity.resumesAcrossInstances === true &&
          source.continuationIdentity.continuationKey ===
            target.continuationIdentity.continuationKey
          ? binding.resumeCursor
          : undefined;
      },
      Effect.orElseSucceed(() => undefined),
    );

    /**
     * What a handoff says about the instance a thread last ran on. A removed
     * instance (a deleted Claude login) no longer resolves, yet the thread must
     * still move to the one the person picked, so the session's own record of
     * its driver stands in.
     */
    const previousInstanceInfo = (
      instanceId: ProviderInstanceId,
      sessionProviderName: string | null | undefined,
      fallbackDriver: ProviderDriverKind,
    ) =>
      providerService.getInstanceInfo(instanceId).pipe(
        Effect.map((info) => ({ driverKind: info.driverKind, displayName: info.displayName })),
        Effect.orElseSucceed(() => ({
          driverKind: isProviderDriverKind(sessionProviderName)
            ? sessionProviderName
            : fallbackDriver,
          displayName: undefined,
        })),
      );

    const ensureSessionForThread = Effect.fn("ensureSessionForThread")(function* (
      threadId: ThreadId,
      createdAt: string,
      options?: {
        readonly modelSelection?: ModelSelection;
        readonly pendingTurnStart?: boolean;
        readonly recoverResumeTimeout?: boolean;
      },
    ) {
      yield* awaitPendingFork(threadId);
      const thread = yield* resolveThread(threadId);
      if (!thread) {
        return yield* Effect.die(new Error(`Thread '${threadId}' was not found in read model.`));
      }

      const desiredRuntimeMode = thread.runtimeMode;
      const requestedModelSelection = options?.modelSelection;
      const resolveActiveSession = (threadId: ThreadId) =>
        providerService
          .listSessions()
          .pipe(
            Effect.map((sessions) => sessions.find((session) => session.threadId === threadId)),
          );

      const activeSession = yield* resolveActiveSession(threadId);
      const resetTrippedProvider = sessionNeedsProviderReset(thread.session);
      const activeThreadSession =
        thread.session !== null &&
        thread.session.status !== "stopped" &&
        !resetTrippedProvider &&
        activeSession
          ? thread.session
          : null;
      if (
        activeThreadSession !== null &&
        activeSession !== undefined &&
        (activeThreadSession.providerInstanceId === undefined ||
          activeSession.providerInstanceId === undefined)
      ) {
        return yield* new ProviderAdapterRequestError({
          provider: providerErrorLabel(activeThreadSession.providerName ?? undefined),
          method: "thread.turn.start",
          detail: `Thread '${threadId}' has an active provider session without a provider instance id.`,
        });
      }
      const currentInstanceId =
        activeThreadSession !== null &&
        activeSession !== undefined &&
        activeSession.providerInstanceId !== undefined
          ? activeSession.providerInstanceId
          : (thread.session?.providerInstanceId ??
            threadModelSelections.get(threadId)?.instanceId ??
            thread.modelSelection.instanceId);
      const desiredModelSelection = requestedModelSelection ?? thread.modelSelection;
      yield* checkModelPolicy(threadId, desiredModelSelection);
      const desiredInstanceId = desiredModelSelection.instanceId;
      const currentInstanceKnown = yield* providerService.getInstanceInfo(currentInstanceId).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!currentInstanceKnown) {
        // The instance this thread last ran on was removed (a deleted Claude
        // login) and nothing runs on it any more: the person's new pick
        // decides. One still holding a live session is a real fault.
        if (activeSession !== undefined || currentInstanceId === desiredInstanceId) {
          return yield* new ProviderAdapterRequestError({
            provider: providerErrorLabelFromInstanceHint({
              instanceId: String(currentInstanceId),
              modelSelectionInstanceId: String(thread.modelSelection.instanceId),
              sessionProvider: thread.session?.providerName ?? undefined,
            }),
            method: "thread.turn.start",
            detail: `Thread '${threadId}' references unknown provider instance '${currentInstanceId}'. The instance is not configured in this build.`,
          });
        }
        yield* Effect.logInfo("provider command reactor previous instance removed", {
          threadId,
          previousInstanceId: currentInstanceId,
          desiredInstanceId,
        });
      }
      const desiredInfo = yield* providerService.getInstanceInfo(desiredInstanceId).pipe(
        Effect.mapError(
          () =>
            new ProviderAdapterRequestError({
              provider: providerErrorLabelFromInstanceHint({
                instanceId: String(desiredModelSelection.instanceId),
              }),
              method: "thread.turn.start",
              detail: `Requested provider instance '${desiredInstanceId}' is not configured in this build.`,
            }),
        ),
      );
      const desiredDriverKind = desiredInfo.driverKind;
      if (!isProviderDriverKind(desiredDriverKind)) {
        return yield* new ProviderAdapterRequestError({
          provider: providerErrorLabel(String(desiredDriverKind)),
          method: "thread.turn.start",
          detail: `Requested provider instance '${desiredInstanceId}' uses unknown provider driver '${desiredDriverKind}'. The driver is not installed in this build.`,
        });
      }
      const preferredProvider: ProviderDriverKind = desiredDriverKind;
      // Every restart reason has to be known HERE, not only where the restart
      // happens further down: this is the last point at which the outgoing
      // turn can still be stopped. When the two disagree the session is
      // replaced underneath a turn that is still running, and the new
      // startSession waits on a lifecycle lane the old one never releases --
      // the switch simply hangs. Reported 2026-09-02: "model switching ...
      // sometimes hangs ... especially when you're trying to get work done or
      // running against usage limits", which is exactly when a model is
      // changed on the SAME provider instance, the case the instance-only
      // guard here used to miss.
      const sessionModelSwitchMode = (yield* providerService.getCapabilities(desiredInstanceId))
        .sessionModelSwitch;
      const activeModel = activeSession?.model ?? thread.modelSelection.model;
      const restartsSessionForModel =
        requestedModelSelection !== undefined &&
        (requestedModelSelection.instanceId !== currentInstanceId ||
          (requestedModelSelection.model !== activeModel &&
            sessionModelSwitchMode === "unsupported") ||
          (getProviderOrchestrationCapabilities(preferredProvider)
            .restartsSessionOnModelSelectionChange &&
            !Equal.equals(providerSessionModelSelections.get(threadId), requestedModelSelection)));
      const switchingProviderDuringActiveTurn =
        activeThreadSession !== null &&
        restartsSessionForModel &&
        activeThreadSession.activeTurnId !== null;
      if (switchingProviderDuringActiveTurn) {
        // A provider change is an explicit handoff, not a validation error. Stop
        // the source turn before rebinding the shared thread id so stale output
        // cannot continue racing the replacement provider. Claude's cooperative
        // interrupt can leave the session running; close it like user Stop.
        yield* providerService
          .interruptTurn({
            threadId,
            ...(activeThreadSession.activeTurnId !== null
              ? { turnId: activeThreadSession.activeTurnId }
              : {}),
          })
          .pipe(
            Effect.timeout("2 seconds"),
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
              return Effect.logWarning("provider.session-handoff.interrupt-failed", {
                threadId,
                cause: Cause.pretty(cause),
              });
            }),
          );
        yield* stopProviderSession({ threadId }).pipe(
          Effect.timeout("10 seconds"),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            return Effect.logWarning("provider.session-handoff.stop-failed", {
              threadId,
              cause: Cause.pretty(cause),
            });
          }),
        );
      }
      const project = yield* resolveProject(thread.projectId);
      const effectiveCwd = resolveThreadWorkspaceCwd({
        thread,
        projects: project ? [project] : [],
      });
      const { autoCompactionThresholdPercentage, claudeTokenOptimizerEnabled } =
        yield* serverSettingsService.getSettings;

      const startProviderSession = Effect.fn("startProviderSession")(function* (input?: {
        readonly resumeCursor?: unknown;
        readonly provider?: ProviderDriverKind;
      }) {
        if (options?.pendingTurnStart === true && thread.session?.status !== "running") {
          yield* setThreadSession({
            threadId,
            session: {
              threadId,
              status: "starting",
              providerName: activeSession?.provider ?? preferredProvider,
              providerInstanceId: activeSession?.providerInstanceId ?? desiredInstanceId,
              runtimeMode: desiredRuntimeMode,
              activeTurnId: null,
              lastError: null,
              updatedAt: createdAt,
            },
            createdAt,
          });
        }
        return yield* providerService.startSession(
          threadId,
          {
            threadId,
            ...(preferredProvider ? { provider: preferredProvider } : {}),
            providerInstanceId: desiredInstanceId,
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            modelSelection: desiredModelSelection,
            ...(input?.resumeCursor !== undefined ? { resumeCursor: input.resumeCursor } : {}),
            autoCompactionThresholdPercentage,
            tokenOptimizerEnabled: claudeTokenOptimizerEnabled,
            runtimeMode: desiredRuntimeMode,
          },
          {
            // ensureSessionForThread already inspected the current session. If a
            // matching replacement appears while ProviderService waits for the
            // lifecycle lane, another restart won the race and must be adopted.
            reuseMatchingSession: input?.resumeCursor !== null,
          },
        );
      });

      const startProviderSessionWithResumeFallback = Effect.fnUntraced(function* (input?: {
        readonly resumeCursor?: unknown;
      }) {
        const resumed = yield* Effect.exit(startProviderSession(input));
        if (resumed._tag === "Success") {
          return resumed.value;
        }
        if (
          options?.recoverResumeTimeout !== true ||
          !getProviderOrchestrationCapabilities(preferredProvider).recoversLocalResumeTimeout ||
          !isLocalProviderResumeTimeout(resumed.cause)
        ) {
          return yield* Effect.failCause(resumed.cause);
        }

        yield* Effect.logWarning(
          "provider native resume timed out; starting a bounded-context replacement session",
          {
            threadId,
            providerInstanceId: desiredInstanceId,
            cause: Cause.pretty(resumed.cause),
          },
        );
        return yield* startProviderSession({ resumeCursor: null });
      });

      const bindSessionToThread = (session: ProviderSession) =>
        Effect.gen(function* () {
          if (session.providerInstanceId === undefined) {
            return yield* new ProviderAdapterRequestError({
              provider: providerErrorLabel(session.provider),
              method: "thread.turn.start",
              detail: `Provider session '${session.threadId}' started without a provider instance id.`,
            });
          }
          providerSessionModelSelections.set(threadId, desiredModelSelection);
          yield* setThreadSession({
            threadId,
            session: {
              threadId,
              status: mapProviderSessionStatusToOrchestrationStatus(session.status),
              providerName: session.provider,
              providerInstanceId: session.providerInstanceId,
              runtimeMode: desiredRuntimeMode,
              // Provider turn ids are not orchestration turn ids.
              activeTurnId: null,
              lastError: session.lastError ?? null,
              updatedAt: session.updatedAt,
            },
            createdAt,
          });
        });

      const existingSessionThreadId =
        thread.session &&
        thread.session.status !== "stopped" &&
        !resetTrippedProvider &&
        activeSession
          ? thread.id
          : null;
      if (resetTrippedProvider && activeSession) {
        // The process is still alive and has already said it will not accept
        // another turn. Reusing it is why dismissing the banner is futile —
        // the next send hits the same breaker. Kill it so startSession below
        // is a real restart.
        yield* stopProviderSession({ threadId }).pipe(Effect.ignore);
      }
      if (existingSessionThreadId) {
        const runtimeModeChanged = thread.runtimeMode !== thread.session?.runtimeMode;
        const cwdChanged = effectiveCwd !== activeSession?.cwd;
        const sessionModelSwitch = sessionModelSwitchMode;
        const modelChanged =
          requestedModelSelection !== undefined &&
          requestedModelSelection.model !== activeSession?.model;
        const instanceChanged =
          requestedModelSelection !== undefined &&
          activeSession?.providerInstanceId !== requestedModelSelection.instanceId;
        const shouldRestartForModelChange = modelChanged && sessionModelSwitch === "unsupported";
        const previousModelSelection = providerSessionModelSelections.get(threadId);
        const shouldRestartForModelSelectionChange =
          getProviderOrchestrationCapabilities(preferredProvider)
            .restartsSessionOnModelSelectionChange &&
          requestedModelSelection !== undefined &&
          !Equal.equals(previousModelSelection, requestedModelSelection);

        if (
          !runtimeModeChanged &&
          !cwdChanged &&
          !instanceChanged &&
          !shouldRestartForModelChange &&
          !shouldRestartForModelSelectionChange
        ) {
          return {
            threadId: existingSessionThreadId,
            pendingContextRecovery: activeSession?.pendingContextRecovery,
          };
        }

        const resumeCursor = instanceChanged
          ? yield* resumeCursorAcrossInstances(threadId, desiredInstanceId)
          : shouldRestartForModelChange
            ? undefined
            : (activeSession?.resumeCursor ?? undefined);
        yield* Effect.logInfo("provider command reactor restarting provider session", {
          threadId,
          existingSessionThreadId,
          currentProvider: activeSession?.provider,
          currentInstanceId,
          desiredInstanceId,
          desiredProvider: desiredModelSelection.instanceId,
          currentRuntimeMode: thread.session?.runtimeMode,
          desiredRuntimeMode: thread.runtimeMode,
          runtimeModeChanged,
          previousCwd: activeSession?.cwd,
          desiredCwd: effectiveCwd,
          cwdChanged,
          modelChanged,
          instanceChanged,
          shouldRestartForModelChange,
          shouldRestartForModelSelectionChange,
          hasResumeCursor: resumeCursor !== undefined,
        });
        const restartedSession = yield* startProviderSessionWithResumeFallback(
          resumeCursor !== undefined ? { resumeCursor } : undefined,
        );
        if (
          getProviderOrchestrationCapabilities(activeSession?.provider)
            .tracksRestartedSessionIdentity &&
          (restartedSession.createdAt !== activeSession?.createdAt ||
            restartedSession.providerInstanceId !== activeSession?.providerInstanceId)
        ) {
          // startSession preserves the old owner when preparing its replacement
          // fails. Only the successful, different generation ends its children.
          yield* settleOwnedBackgroundTasks(
            threadId,
            outstandingBackgroundTasks(thread.activities).filter((task) =>
              task.taskId.startsWith("codex-subagent:"),
            ),
          );
        }
        yield* Effect.logInfo("provider command reactor restarted provider session", {
          threadId,
          previousSessionId: existingSessionThreadId,
          restartedSessionThreadId: restartedSession.threadId,
          provider: restartedSession.provider,
          runtimeMode: restartedSession.runtimeMode,
          cwd: restartedSession.cwd,
        });
        yield* bindSessionToThread(restartedSession);
        return {
          threadId: restartedSession.threadId,
          pendingContextRecovery: restartedSession.pendingContextRecovery,
        };
      }

      const stoppedSessionCursor = yield* resumeCursorAcrossInstances(threadId, desiredInstanceId);
      const startedSession = yield* startProviderSessionWithResumeFallback(
        stoppedSessionCursor !== undefined ? { resumeCursor: stoppedSessionCursor } : undefined,
      );
      yield* bindSessionToThread(startedSession);
      return {
        threadId: startedSession.threadId,
        pendingContextRecovery: startedSession.pendingContextRecovery,
      };
    });

    /**
     * Fit a turn's prompt inside the provider's per-turn ceiling.
     *
     * `ProviderSendTurnInput.input` caps at
     * `PROVIDER_SEND_TURN_MAX_INPUT_CHARS`, and an over-cap prompt used to
     * fail schema decoding inside `sendTurn` — which fails the turn. The
     * message stays in the thread, every retry re-fails it, and the thread
     * cannot move again: one pasted crash report was enough. The overflow is
     * spilled to a file the provider can open instead, and the prompt keeps
     * its head and tail plus a pointer to that file.
     */
    const boundProviderInputForTransport = Effect.fn("boundProviderInputForTransport")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly messageId?: MessageId;
        readonly text: string | undefined;
      }) {
        if (input.text === undefined || input.text.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
          return input.text;
        }
        const fileStem =
          input.messageId === undefined
            ? `turn-${yield* crypto.randomUUIDv4}`
            : String(input.messageId).replace(/[^a-zA-Z0-9._-]+/g, "-");
        const target = filePath.join(
          serverConfig.stateDir,
          "oversized-turn-inputs",
          String(input.threadId),
          `${fileStem}.txt`,
        );
        // Best effort: losing the spill costs the omitted middle, not the turn.
        const spillPath = yield* fileSystem
          .makeDirectory(filePath.dirname(target), { recursive: true })
          .pipe(
            Effect.andThen(fileSystem.writeFileString(target, input.text)),
            Effect.as<string | null>(target),
            Effect.catchCause((cause) =>
              Effect.logWarning("provider.turn-input.spill-failed", {
                threadId: input.threadId,
                target,
                cause,
              }).pipe(Effect.as<string | null>(null)),
            ),
          );
        const bounded = boundProviderTurnInput({ text: input.text, spillPath });
        yield* Effect.logWarning("provider.turn-input.bounded", {
          threadId: input.threadId,
          messageId: input.messageId ?? null,
          originalChars: bounded.originalChars,
          omittedChars: bounded.omittedChars,
          spillPath,
        });
        return bounded.text;
      },
    );

    const buildSendTurnRequestForThread = Effect.fnUntraced(function* (input: {
      readonly threadId: ThreadId;
      /** Forwarded so the adapter can report when the provider consumes this prompt. */
      readonly messageId?: MessageId;
      readonly messageText: string;
      /**
       * What the provider reads for `messageText` when it differs: the same
       * text with a line naming the chat that sent it (`providerTextOf`).
       * `messageText` stays the stored text, for comparisons and prefixes.
       */
      readonly providerText?: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly modelSelection?: ModelSelection;
      readonly interactionMode?: "default" | "plan";
      /** Exact provider-native turn this input must join, or fail closed. */
      readonly liveSteerTarget?: ProviderLiveSteerTarget;
      /** Projected synthetic prompt to omit from a bounded recovery digest. */
      readonly historyMessageId?: MessageId;
      readonly createdAt: string;
    }) {
      const thread = yield* resolveThread(input.threadId);
      if (!thread) {
        return yield* Effect.die(
          new Error(`Thread '${input.threadId}' was not found in read model.`),
        );
      }
      yield* checkModelPolicy(input.threadId, input.modelSelection ?? thread.modelSelection);
      const activeSessionBeforeStart = yield* providerService
        .listSessions()
        .pipe(
          Effect.map((sessions) => sessions.find((session) => session.threadId === input.threadId)),
        );
      const currentInstanceId =
        activeSessionBeforeStart?.providerInstanceId ??
        thread.session?.providerInstanceId ??
        thread.modelSelection.instanceId;
      const requestedInstanceId = input.modelSelection?.instanceId;
      const instanceChanged =
        requestedInstanceId !== undefined && requestedInstanceId !== currentInstanceId;
      const modelChangedOnSameInstance =
        input.modelSelection !== undefined &&
        !instanceChanged &&
        input.modelSelection.model !==
          (activeSessionBeforeStart?.model ?? thread.modelSelection.model);
      const sessionModelSwitchBeforeStart =
        activeSessionBeforeStart === undefined
          ? "in-session"
          : (yield* providerService.getCapabilities(currentInstanceId)).sessionModelSwitch;
      const shouldHandoffForModelRestart =
        modelChangedOnSameInstance && sessionModelSwitchBeforeStart === "unsupported";
      const boundedHistoryMessages = () => {
        const lastMessage = thread.messages.at(-1);
        return thread.messages.filter((message, index) => {
          if (input.historyMessageId !== undefined && message.id === input.historyMessageId) {
            return false;
          }
          if (isAgentAutoResumeMessageId(String(message.id))) return false;
          if (
            message.role === "user" &&
            startupResumeSourceTurnId({ threadId: thread.id, messageId: message.id }) !== null
          ) {
            return false;
          }
          return !(
            index === thread.messages.length - 1 &&
            lastMessage?.role === "user" &&
            lastMessage.text === input.messageText &&
            lastMessage.createdAt === input.createdAt
          );
        });
      };
      const settingsUpdateRequested = input.messageText.startsWith(SETTINGS_UPDATE_MESSAGE_PREFIX);
      if (
        settingsUpdateRequested &&
        thread.session?.status === "running" &&
        thread.session.activeTurnId !== null &&
        (requestedInstanceId === undefined || requestedInstanceId === currentInstanceId)
      ) {
        // Applying effort/mode/access changes is an immediate control action.
        // Stop the in-flight turn first so the update is not merely queued
        // behind work that is still using the previous settings.
        yield* providerService.interruptTurn({
          threadId: input.threadId,
          turnId: thread.session.activeTurnId,
        });
      }
      const messagesPermissionNotice = peekMessagesPermissionNotice(input.threadId);
      const baseRequestText = input.providerText ?? input.messageText;
      const requestText =
        messagesPermissionNotice === null
          ? baseRequestText
          : `${messagesPermissionNotice}\n\n${baseRequestText}`;
      let providerInput = requestText;
      const continuesNativeSession =
        requestedInstanceId !== undefined &&
        instanceChanged &&
        (yield* resumeCursorAcrossInstances(input.threadId, requestedInstanceId)) !== undefined;
      if ((instanceChanged && !continuesNativeSession) || shouldHandoffForModelRestart) {
        const requestedModelSelection = input.modelSelection;
        if (requestedModelSelection === undefined) {
          return yield* Effect.die(
            new Error("Provider switch was requested without a model selection."),
          );
        }
        const desiredInfo = yield* providerService.getInstanceInfo(
          requestedInstanceId ?? currentInstanceId,
        );
        const currentInfo = yield* previousInstanceInfo(
          currentInstanceId,
          thread.session?.providerName,
          desiredInfo.driverKind,
        );
        const historyMessages = boundedHistoryMessages();
        const handoffReason = instanceChanged ? "manual_provider_switch" : "manual_model_switch";
        const rememberedOutgoingSelection = providerSessionModelSelections.get(thread.id);
        const outgoingModel =
          activeSessionBeforeStart?.providerInstanceId === currentInstanceId &&
          activeSessionBeforeStart.model !== undefined
            ? activeSessionBeforeStart.model
            : rememberedOutgoingSelection?.instanceId === currentInstanceId
              ? rememberedOutgoingSelection.model
              : thread.modelSelection.instanceId === currentInstanceId
                ? thread.modelSelection.model
                : "";
        // Omit chat-turn options (e.g. xhigh reasoning) so the one-shot handoff
        // stays fast within its 45s budget and never carries stale prior-model options.
        const outgoingModelSelection: ModelSelection | null =
          outgoingModel.trim().length > 0
            ? { instanceId: currentInstanceId, model: outgoingModel }
            : null;
        const [providers, outgoingCapabilities, project, now] = yield* Effect.all([
          providerRegistry.getProviders,
          providerService
            .getCapabilities(currentInstanceId)
            .pipe(Effect.orElseSucceed(() => undefined)),
          resolveProject(thread.projectId),
          DateTime.now,
        ]);
        const outgoingProvider = providers.find((entry) => entry.instanceId === currentInstanceId);
        const outgoingSessionLastError =
          (activeSessionBeforeStart?.providerInstanceId === currentInstanceId
            ? activeSessionBeforeStart.lastError
            : undefined) ??
          (thread.session?.providerInstanceId === undefined ||
          thread.session.providerInstanceId === currentInstanceId
            ? thread.session?.lastError
            : undefined);
        const handoffEligibility = canOutgoingProviderGenerateHandoff({
          provider: outgoingProvider,
          capabilities: outgoingCapabilities,
          outgoingModel,
          messages: historyMessages,
          sessionLastError: outgoingSessionLastError,
          nowEpochMs: DateTime.toEpochMillis(now),
        });
        let generatedHandoff: GeneratedProviderHandoff | null = null;
        if (!handoffEligibility.eligible || outgoingModelSelection === null) {
          yield* Effect.logDebug("provider.handoff.generation-skipped", {
            threadId: thread.id,
            fromInstanceId: currentInstanceId,
            reason: handoffEligibility.eligible ? "missing_model" : handoffEligibility.reason,
          });
        } else {
          const handoffContext = buildOutgoingProviderHandoffContext({
            messages: historyMessages,
            activities: thread.activities,
            checkpoints: thread.checkpoints,
            proposedPlans: thread.proposedPlans,
          });
          const effectiveCwd =
            resolveThreadWorkspaceCwd({
              thread,
              projects: project ? [project] : [],
            }) ?? serverConfig.cwd;
          const generated = yield* textGeneration
            .generateProviderHandoff({
              cwd: effectiveCwd,
              threadTitle: thread.title,
              branch: thread.branch,
              interactionMode: thread.interactionMode,
              runtimeMode: thread.runtimeMode,
              fromProvider: String(currentInfo.driverKind),
              fromModel: outgoingModel,
              toProvider: String(desiredInfo.driverKind),
              toModel: requestedModelSelection.model,
              reason: handoffReason,
              threadHistoryToolAvailable: providerDriverHasSollaMcpTools(desiredInfo.driverKind),
              earlierRequests: handoffContext.earlierRequests,
              recentTranscript: handoffContext.recentTranscript,
              currentPlanSteps: handoffContext.currentPlanSteps,
              ...(handoffContext.proposedPlanMarkdown !== undefined
                ? { proposedPlanMarkdown: handoffContext.proposedPlanMarkdown }
                : {}),
              workEvidence: handoffContext.workEvidence,
              incomingRequest: settingsUpdateRequested ? "" : baseRequestText,
              modelSelection: outgoingModelSelection,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logWarning("provider.handoff.generation-failed", {
                      threadId: thread.id,
                      fromInstanceId: currentInstanceId,
                      fromModel: outgoingModel,
                      toInstanceId: requestedInstanceId ?? currentInstanceId,
                      cause: Cause.pretty(cause),
                    }).pipe(Effect.as(null)),
              ),
            );
          if (
            generated !== null &&
            isValidGeneratedProviderHandoffPrompt(generated.handoffPrompt)
          ) {
            generatedHandoff = {
              prompt: generated.handoffPrompt,
              authoredByModel: outgoingModel,
            };
            yield* Effect.logInfo("provider.handoff.generated", {
              threadId: thread.id,
              fromInstanceId: currentInstanceId,
              fromModel: outgoingModel,
              toInstanceId: requestedInstanceId ?? currentInstanceId,
              promptChars: generatedHandoff.prompt.length,
            });
          } else if (generated !== null) {
            yield* Effect.logWarning("provider.handoff.generation-invalid", {
              threadId: thread.id,
              fromInstanceId: currentInstanceId,
              fromModel: outgoingModel,
              toInstanceId: requestedInstanceId ?? currentInstanceId,
            });
          }
        }
        const summary = buildProviderHandoffSummary({
          threadId: thread.id,
          threadTitle: thread.title,
          messages: historyMessages,
          from: {
            instanceId: currentInstanceId,
            driver: currentInfo.driverKind,
          },
          to: {
            instanceId: requestedInstanceId ?? currentInstanceId,
            driver: desiredInfo.driverKind,
            modelSelection: requestedModelSelection,
          },
          reason: handoffReason,
          generatedAt: input.createdAt,
          immediateRequirement: settingsUpdateRequested
            ? deriveProviderHandoffContinuity(historyMessages).immediateRequirement
            : input.messageText,
          inProgressWork: deriveProviderHandoffContinuity(historyMessages).inProgressWork,
          ...(generatedHandoff !== null ? { generatedHandoff } : {}),
        });
        providerInput = buildProviderHandoffTurnInput({
          summary,
          currentRequest: requestText,
        });
      } else {
        // Orchestrator thread only: fold spoken conversation the provider has
        // never seen into this prompt. Skipped on provider and model-session
        // handoffs — the digest above already carries the full projected
        // history, voice rows included.
        const voiceInput = buildVoiceTranscriptTurnInput({
          threadId: input.threadId,
          messages: thread.messages,
          outgoingMessageId: input.messageId,
          outgoingText: input.messageText,
        });
        if (voiceInput !== null) {
          providerInput = voiceInput;
        }
      }
      // The running session is the steer target. Re-entering session setup here
      // can queue this input behind the very thread/resume it is meant to
      // preempt (or start a duplicate resume in parallel). ProviderService
      // performs the final live-session check at the adapter boundary.
      const ensuredSession = input.liveSteerTarget
        ? {
            threadId: input.threadId,
            pendingContextRecovery: activeSessionBeforeStart?.pendingContextRecovery,
          }
        : yield* ensureSessionForThread(input.threadId, input.createdAt, {
            ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
            pendingTurnStart: true,
            recoverResumeTimeout: true,
          });
      const pendingContextRecovery: ProviderPendingContextRecovery | undefined =
        ensuredSession.pendingContextRecovery;
      if (pendingContextRecovery !== undefined && input.liveSteerTarget === undefined) {
        const effectiveModelSelection = input.modelSelection ?? thread.modelSelection;
        const desiredInfo = yield* providerService.getInstanceInfo(
          effectiveModelSelection.instanceId,
        );
        const currentInfo = yield* previousInstanceInfo(
          currentInstanceId,
          thread.session?.providerName,
          desiredInfo.driverKind,
        );
        const historyMessages = boundedHistoryMessages();
        const continuity = deriveProviderHandoffContinuity(historyMessages);
        const summary = buildProviderHandoffSummary({
          threadId: thread.id,
          threadTitle: thread.title,
          messages: historyMessages,
          from: {
            instanceId: currentInstanceId,
            driver: currentInfo.driverKind,
          },
          to: {
            instanceId: effectiveModelSelection.instanceId,
            driver: desiredInfo.driverKind,
            modelSelection: effectiveModelSelection,
          },
          reason: "native_resume_timeout_recovery",
          generatedAt: input.createdAt,
          immediateRequirement: continuity.immediateRequirement,
          inProgressWork: continuity.inProgressWork,
        });
        providerInput = buildProviderHandoffTurnInput({
          summary,
          // A reset with a named cause tells the fresh session what ended the
          // last one, or it repeats the same step and resets again.
          currentRequest:
            pendingContextRecovery.reason !== undefined
              ? `${historyResetReminderBlock(pendingContextRecovery.reason)}\n\n${requestText}`
              : requestText,
        });
      }
      if (input.modelSelection !== undefined) {
        threadModelSelections.set(input.threadId, input.modelSelection);
      }
      const normalizedInput = yield* boundProviderInputForTransport({
        threadId: input.threadId,
        ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
        text: toNonEmptyProviderInput(providerInput),
      });
      const normalizedAttachments = input.attachments ?? [];
      const activeSession = input.liveSteerTarget
        ? activeSessionBeforeStart
        : yield* providerService
            .listSessions()
            .pipe(
              Effect.map((sessions) =>
                sessions.find((session) => session.threadId === input.threadId),
              ),
            );
      const sessionModelSwitch =
        activeSession === undefined
          ? "in-session"
          : activeSession.providerInstanceId === undefined
            ? yield* new ProviderAdapterRequestError({
                provider: providerErrorLabel(activeSession.provider),
                method: "thread.turn.start",
                detail: `Active provider session '${activeSession.threadId}' is missing a provider instance id.`,
              })
            : (yield* providerService.getCapabilities(activeSession.providerInstanceId))
                .sessionModelSwitch;
      const requestedModelSelection =
        input.modelSelection ?? threadModelSelections.get(input.threadId) ?? thread.modelSelection;
      const modelForTurn =
        sessionModelSwitch === "unsupported" && input.modelSelection === undefined
          ? activeSession?.model !== undefined
            ? {
                ...requestedModelSelection,
                model: activeSession.model,
              }
            : requestedModelSelection
          : input.modelSelection;
      const {
        autoCompactionThresholdPercentage,
        claudeTokenOptimizerEnabled,
        claudeIdleCompaction,
        claudeIdleCompactionKeptThreadIds,
      } = yield* serverSettingsService.getSettings;
      // A large Claude history whose prompt cache has lapsed is compacted
      // before this message goes in, whoever sent it: a person coming back,
      // another chat, or a scheduled task. Never for a steer, and never when
      // the session is about to start fresh from a digest anyway.
      const idleReading = latestIdleCompactionReading(thread.activities);
      const compactBeforeSend =
        input.liveSteerTarget === undefined &&
        pendingContextRecovery === undefined &&
        !instanceChanged &&
        !shouldHandoffForModelRestart &&
        compactsBeforeNextMessage({
          driver: yield* providerService.getInstanceInfo(currentInstanceId).pipe(
            Effect.map((info) => String(info.driverKind)),
            Effect.orElseSucceed(() => undefined),
          ),
          mode: claudeIdleCompaction,
          exempt: claudeIdleCompactionKeptThreadIds.includes(String(input.threadId)),
          reading: idleReading,
          nowMs: DateTime.toEpochMillis(yield* DateTime.now),
        });
      if (compactBeforeSend) {
        yield* Effect.logInfo("provider.idle-compaction.before-send", {
          threadId: input.threadId,
          usedTokens: idleReading?.usedTokens ?? null,
          readingAt:
            idleReading !== null ? DateTime.formatIso(DateTime.makeUnsafe(idleReading.atMs)) : null,
        });
      }

      return {
        threadId: input.threadId,
        ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
        ...(normalizedInput ? { input: normalizedInput } : {}),
        ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
        ...(modelForTurn !== undefined ? { modelSelection: modelForTurn } : {}),
        ...(input.interactionMode !== undefined ? { interactionMode: input.interactionMode } : {}),
        ...(input.liveSteerTarget !== undefined ? { liveSteerTarget: input.liveSteerTarget } : {}),
        ...(pendingContextRecovery !== undefined && input.liveSteerTarget === undefined
          ? { contextRecovery: pendingContextRecovery }
          : {}),
        ...(thread.isSideChat === true ? { isSideChat: true } : {}),
        autoCompactionThresholdPercentage,
        tokenOptimizerEnabled: claudeTokenOptimizerEnabled,
        ...(compactBeforeSend ? { compactBeforeSend: true } : {}),
        // What was written, without the context Solla wraps around it further
        // down. Bounded: it is only read to judge the message.
        messageText: input.messageText.slice(0, PROVIDER_MESSAGE_TEXT_SAMPLE_CHARS),
      };
    });

    const maybeGenerateAndRenameWorktreeBranchForFirstTurn = Effect.fn(
      "maybeGenerateAndRenameWorktreeBranchForFirstTurn",
    )(function* (input: {
      readonly threadId: ThreadId;
      readonly branch: string | null;
      readonly worktreePath: string | null;
      readonly messageText: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
    }) {
      if (!input.branch || !input.worktreePath) {
        return;
      }
      if (!isTemporaryWorktreeBranch(input.branch)) {
        return;
      }

      const oldBranch = input.branch;
      const cwd = input.worktreePath;
      const attachments = input.attachments ?? [];
      yield* Effect.gen(function* () {
        const settings = yield* serverSettingsService.getSettings;
        const modelSelection =
          settings.sourceControlWriterModelSelection === null
            ? resolveUtilityAiModelSelection(settings)
            : resolveSourceControlWriterModelSelection(
                settings,
                yield* providerRegistry.getProviders,
              );

        const generated = yield* textGeneration.generateBranchName({
          cwd,
          message: input.messageText,
          ...(attachments.length > 0 ? { attachments } : {}),
          modelSelection,
        });
        if (!generated) return;

        const targetBranch = buildGeneratedWorktreeBranchName(generated.branch);
        if (targetBranch === oldBranch) return;

        const renamed = yield* gitWorkflow.renameBranch({
          cwd,
          oldBranch,
          newBranch: targetBranch,
        });
        yield* orchestrationEngine.dispatch({
          type: "thread.meta.update",
          commandId: yield* serverCommandId("worktree-branch-rename"),
          threadId: input.threadId,
          branch: renamed.branch,
          worktreePath: cwd,
        });
        yield* vcsStatusBroadcaster.refreshStatus(cwd).pipe(Effect.ignoreCause({ log: true }));
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "provider command reactor failed to generate or rename worktree branch",
            {
              threadId: input.threadId,
              cwd,
              oldBranch,
              cause: Cause.pretty(cause),
            },
          ),
        ),
      );
    });

    const maybeGenerateThreadTitleForFirstTurn = Effect.fn("maybeGenerateThreadTitleForFirstTurn")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly cwd: string;
        readonly messageText: string;
        readonly attachments?: ReadonlyArray<ChatAttachment>;
        readonly titleSeed?: string;
      }) {
        const attachments = input.attachments ?? [];
        yield* Effect.gen(function* () {
          const modelSelection = resolveUtilityAiModelSelection(
            yield* serverSettingsService.getSettings,
          );

          const generated = yield* textGeneration.generateThreadTitle({
            cwd: input.cwd,
            message: input.messageText,
            ...(attachments.length > 0 ? { attachments } : {}),
            modelSelection,
          });
          if (!generated) return;

          const thread = yield* resolveThread(input.threadId);
          if (!thread) return;
          if (!canReplaceThreadTitle(thread.title, input.titleSeed)) {
            return;
          }

          yield* orchestrationEngine.dispatch({
            type: "thread.meta.update",
            commandId: yield* serverCommandId("thread-title-rename"),
            threadId: input.threadId,
            title: generated.title,
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "provider command reactor failed to generate or rename thread title",
              {
                threadId: input.threadId,
                cwd: input.cwd,
                cause: Cause.pretty(cause),
              },
            ),
          ),
        );
      },
    );

    // Supersede-collapse used to eat message bursts: when several user messages
    // arrived while no turn could start (dead CLI, restart churn), every message
    // except the newest was cancelled as "turn-start was superseded" — and
    // because an attached CLI session never re-reads thread history, the
    // superseded texts were never delivered anywhere. The winning turn therefore
    // carries every recent, still-undelivered predecessor along with it.
    const UNDELIVERED_CARRY_WINDOW_MS = 45 * 60 * 1000;
    const collectUndeliveredPredecessors = Effect.fnUntraced(function* (
      thread: OrchestrationThread,
      source: OrchestrationThread["messages"][number],
    ) {
      const sourceIndex = thread.messages.findIndex((message) => message.id === source.id);
      if (sourceIndex <= 0) return [] as ReadonlyArray<OrchestrationThread["messages"][number]>;
      const sourceCreatedAt = Date.parse(source.createdAt);
      // Receipts from the thread snapshot are bounded to the newest 200 rows,
      // which on a tool-heavy thread is minutes against this 45-minute window.
      // Ask the activity projection directly for the same window so a delivered
      // message cannot look undelivered again once its receipt scrolls out of
      // the snapshot - that is what re-folded the same text into turn after
      // turn. The durable set is unioned with the snapshot one, never swapped
      // for it: a receipt seen either way still stops the replay.
      const carryWindowStart = Number.isFinite(sourceCreatedAt)
        ? DateTime.formatIso(
            DateTime.subtract(DateTime.makeUnsafe(sourceCreatedAt), {
              milliseconds: UNDELIVERED_CARRY_WINDOW_MS,
            }),
          )
        : undefined;
      const durablyDeliveredMessageIds =
        carryWindowStart !== undefined && projectionSnapshotQuery.getThreadDeliveredMessageIds
          ? yield* projectionSnapshotQuery
              .getThreadDeliveredMessageIds(thread.id, carryWindowStart)
              .pipe(
                // A read failure must not resurrect delivered messages, but it
                // also must not strand the turn: fall back to the snapshot set.
                Effect.catchCause(() => Effect.succeed(new Set<string>() as ReadonlySet<string>)),
              )
          : (new Set<string>() as ReadonlySet<string>);
      const snapshotDeliveredMessageIds = queuedPromotionCoveredMessageIds(thread.activities ?? []);
      const deliveredMessageIds = {
        has: (messageId: string): boolean =>
          snapshotDeliveredMessageIds.has(messageId) || durablyDeliveredMessageIds.has(messageId),
      };
      const carried: Array<OrchestrationThread["messages"][number]> = [];
      for (let index = sourceIndex - 1; index >= 0; index -= 1) {
        const candidate = thread.messages[index];
        if (candidate === undefined) break;
        if (candidate.role !== "user") continue;
        if (removedHeldMessageIds(thread.activities).has(candidate.id)) continue;
        if (candidate.inputOrigin === "agent-loop") continue;
        if (candidate.text.startsWith(SETTINGS_UPDATE_MESSAGE_PREFIX)) continue;
        // A message steered into an already-running turn never starts its own
        // provider turn, so the providerTurnId probe below reads it as
        // stranded forever — but the provider consumed it, and the durable
        // message.delivered receipt says so. Without this check every steered
        // message was re-sent (text AND attachments) by every later turn for
        // the whole carry window: observed 2026-08-30 as the same three
        // messages replaying in every post-restart batch, each replay
        // re-embedding their screenshots (~250KB per image per turn).
        if (deliveredMessageIds.has(String(candidate.id))) continue;
        // `removedHeldMessageIds` above still reads `thread.activities`, which
        // is bounded to the newest 200 rows, so a removal receipt can age out
        // on a busy thread. The delivery receipts no longer can — they are read
        // durably above. For a held message the work obligation answers the
        // same question and does not age either.
        if (candidate.queueState !== undefined && candidate.queueState !== "queued") continue;
        const candidateCreatedAt = Date.parse(candidate.createdAt);
        if (
          Number.isFinite(sourceCreatedAt) &&
          Number.isFinite(candidateCreatedAt) &&
          sourceCreatedAt - candidateCreatedAt > UNDELIVERED_CARRY_WINDOW_MS
        ) {
          break;
        }
        // Whether a message reached the provider is decided by its turn, not by
        // a delivery activity: only the claudeAgent driver emits those, and
        // absence would make every predecessor look stranded and get re-sent.
        // A turn-start that produced a real provider turn was delivered; one
        // that produced none was cancelled as superseded and reached nobody.
        const predecessorContext = yield* getPersistedTurnStartContext(
          thread.id,
          candidate.id,
        ).pipe(Effect.map(Option.getOrUndefined));
        if (predecessorContext === undefined) break;
        if (predecessorContext.providerTurnId !== null) break;
        carried.unshift(candidate);
      }
      return carried as ReadonlyArray<OrchestrationThread["messages"][number]>;
    });

    const sendProjectedUserTurn = Effect.fn("sendProjectedUserTurn")(function* (input: {
      readonly thread: OrchestrationThread;
      readonly message: OrchestrationThread["messages"][number];
      readonly context: TurnStartRequestedPayload;
      readonly sendOptions?: ProviderServiceSendTurnOptions;
      /** The transcript already says this message moved to another provider. */
      readonly switchAnnounced?: boolean;
    }) {
      // Delivery records only exist for the claudeAgent driver; other drivers
      // would treat the whole recent history as "undelivered" and re-send it.
      const carryInstanceId =
        input.context.modelSelection?.instanceId ??
        input.thread.session?.providerInstanceId ??
        input.thread.modelSelection.instanceId;
      const removedIds = removedHeldMessageIds(input.thread.activities);
      const coveredIds = queuedPromotionCoveredMessageIds(input.thread.activities);
      // A queued (held) message is released exactly as the person sent it: its
      // own text and attachments as one ordinary turn. Earlier code combined
      // every waiting held message into a single blob; the user's rule
      // (2026-09-06) is that release means "actually sending a message like
      // the user would" — the remaining held messages keep their own delivery
      // obligations and follow one turn at a time, in order.
      const held = isHeldMessageId(input.message.id);
      const heldReleasable =
        held && !removedIds.has(input.message.id) && !coveredIds.has(input.message.id);
      const undeliveredPredecessors = held
        ? []
        : getProviderOrchestrationCapabilities(carryInstanceId).emitsMessageDeliveryActivities
          ? yield* collectUndeliveredPredecessors(input.thread, input.message)
          : [];
      const outgoingText =
        undeliveredPredecessors.length === 0
          ? input.message.text
          : [...undeliveredPredecessors.map((message) => message.text), input.message.text].join(
              "\n\n",
            );
      const carriedAttachments = [
        ...undeliveredPredecessors.flatMap((message) => message.attachments ?? []),
        ...(input.message.attachments ?? []),
      ];
      if (undeliveredPredecessors.length > 0) {
        yield* Effect.logInfo("sendProjectedUserTurn carrying undelivered predecessors").pipe(
          Effect.annotateLogs({
            threadId: input.context.threadId,
            messageId: input.message.id,
            carriedMessageIds: undeliveredPredecessors.map((message) => message.id).join(","),
          }),
        );
      }
      const providerText = providerTextOfMessages(
        [...undeliveredPredecessors, input.message],
        input.context.threadId,
      );
      const sendTurnRequest = yield* buildSendTurnRequestForThread({
        threadId: input.context.threadId,
        messageId: input.message.id,
        messageText: outgoingText,
        ...(providerText !== undefined ? { providerText } : {}),
        ...(carriedAttachments.length > 0 ? { attachments: carriedAttachments } : {}),
        ...(input.context.modelSelection !== undefined
          ? { modelSelection: input.context.modelSelection }
          : {}),
        // Agent mode is a server-owned turn loop; providers still receive the
        // normal interactive mode until the next continuation is scheduled.
        interactionMode: providerInteractionMode(input.context.interactionMode),
        createdAt: input.context.createdAt,
      });

      const requestedModelSelection =
        sendTurnRequest.modelSelection ?? input.context.modelSelection;
      const sourceInstanceId =
        input.thread.session?.providerInstanceId ?? input.thread.modelSelection.instanceId;
      const providerSwitched =
        requestedModelSelection !== undefined &&
        requestedModelSelection.instanceId !== sourceInstanceId;
      const settingsUpdateRequested = input.message.text.startsWith(SETTINGS_UPDATE_MESSAGE_PREFIX);
      return yield* sendTurnWithModelPolicy(sendTurnRequest, input.sendOptions).pipe(
        Effect.tap((turn) =>
          !heldReleasable
            ? Effect.void
            : appendQueuedTurnPromotionActivity({
                threadId: input.thread.id,
                turnId: turn.turnId,
                messageIds: [input.message.id],
                requestId: input.message.id,
                createdAt: input.context.createdAt,
              }),
        ),
        // Carried text reached the provider inside this turn, but only this
        // turn's own message gets a native receipt. Without one for each
        // carried message the walk above found them undelivered again and
        // folded the same text into every later turn of the carry window
        // (thread b084bc7f, 2026-10-14: one "resume" sent four times).
        Effect.tap((turn) =>
          undeliveredPredecessors.length === 0
            ? Effect.void
            : appendQueuedTurnPromotionActivity({
                threadId: input.thread.id,
                turnId: turn.turnId,
                messageIds: undeliveredPredecessors.map((message) => message.id),
                requestId: input.message.id,
                createdAt: input.context.createdAt,
              }).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.failCause(cause)
                    : Effect.logWarning("sendProjectedUserTurn.carried-receipt-failed", {
                        threadId: input.thread.id,
                        messageId: input.message.id,
                        cause: Cause.pretty(cause),
                      }),
                ),
              ),
        ),
        Effect.flatMap((turn) => {
          if (requestedModelSelection === undefined) {
            return Effect.succeed(turn);
          }
          return Effect.gen(function* () {
            if (
              modelSelectionStillRequested(
                input.thread.id,
                input.context.modelSelection ?? input.thread.modelSelection,
              )
            ) {
              yield* orchestrationEngine.dispatch({
                type: "thread.meta.update",
                commandId: yield* serverCommandId("provider-selection-accepted"),
                threadId: input.thread.id,
                modelSelection: requestedModelSelection,
              });
            } else {
              yield* Effect.logInfo("provider.selection-accepted.superseded", {
                threadId: input.thread.id,
                messageId: input.message.id,
                requestedInstanceId: requestedModelSelection.instanceId,
              });
            }
            if (providerSwitched && input.switchAnnounced !== true) {
              const targetInfo = yield* providerService.getInstanceInfo(
                requestedModelSelection.instanceId,
              );
              const sourceInfo = yield* previousInstanceInfo(
                sourceInstanceId,
                input.thread.session?.providerName,
                targetInfo.driverKind,
              );
              const lastAssistantMessage = input.thread.messages
                .toReversed()
                .find((entry) => entry.role === "assistant" && entry.text.trim().length > 0);
              const sourceLabel = providerDisplayLabel(
                sourceInfo.displayName,
                sourceInfo.driverKind,
              );
              const targetLabel = providerDisplayLabel(
                targetInfo.displayName,
                targetInfo.driverKind,
              );
              const { commandId, eventId } = yield* Effect.all({
                commandId: serverCommandId("provider-manual-handoff-activity"),
                eventId: serverEventId(),
              });
              yield* orchestrationEngine.dispatch({
                type: "thread.activity.append",
                commandId,
                threadId: input.thread.id,
                activity: {
                  id: eventId,
                  tone: "info",
                  kind: "provider.handoff.completed",
                  summary: `Switched from ${sourceLabel} to ${targetLabel}`,
                  payload: {
                    detail: modelSelectionStatusDetail(
                      requestedModelSelection,
                      input.context.interactionMode,
                      input.thread.runtimeMode,
                    ),
                    sourceInstanceId,
                    sourceProvider: sourceInfo.driverKind,
                    sourceLabel,
                    targetInstanceId: requestedModelSelection.instanceId,
                    targetProvider: targetInfo.driverKind,
                    targetLabel,
                    targetModel: requestedModelSelection.model,
                    targetOptions: requestedModelSelection.options ?? null,
                    runtimeMode: input.thread.runtimeMode,
                    interactionMode: input.context.interactionMode,
                    immediateRequirement: input.message.text,
                    inProgressWork: lastAssistantMessage?.text.trim() || null,
                  },
                  turnId: turn.turnId,
                  createdAt: input.context.createdAt,
                },
                createdAt: input.context.createdAt,
              });
            } else if (settingsUpdateRequested) {
              const { commandId, eventId } = yield* Effect.all({
                commandId: serverCommandId("thread-settings-applied-activity"),
                eventId: serverEventId(),
              });
              yield* orchestrationEngine.dispatch({
                type: "thread.activity.append",
                commandId,
                threadId: input.thread.id,
                activity: {
                  id: eventId,
                  tone: "info",
                  kind: "thread.settings.applied",
                  summary: "Conversation settings updated",
                  payload: {
                    detail: modelSelectionStatusDetail(
                      requestedModelSelection,
                      input.context.interactionMode,
                      input.thread.runtimeMode,
                    ),
                    targetInstanceId: requestedModelSelection.instanceId,
                    targetModel: requestedModelSelection.model,
                    targetOptions: requestedModelSelection.options ?? null,
                    runtimeMode: input.thread.runtimeMode,
                    interactionMode: input.context.interactionMode,
                  },
                  turnId: turn.turnId,
                  createdAt: input.context.createdAt,
                },
                createdAt: input.context.createdAt,
              });
            }
            return turn;
          });
        }),
      );
    });

    const STALE_STEER_RECONCILE_GRACE_MS = options?.staleSteerReconcileGraceMs ?? 5_000;

    /**
     * Free a thread whose projected turn the provider has already abandoned.
     *
     * A failed steer usually means the live turn is healthy and the parked
     * delivery fires at the natural turn boundary. But when the projection
     * says "running" while the provider no longer runs that turn — a lost
     * settle event, a dead adapter thread — that boundary never comes, and
     * every new message parks behind the phantom turn until the user hits
     * Stop (observed live 2026-08-30: 4m48s of queued messages behind a turn
     * Codex reported as no longer active).
     *
     * Rather than classifying per-adapter error strings, wait out a grace and
     * re-verify both sides: only when the projection still claims the exact
     * steered turn AND the live session disagrees is the same
     * `thread.session.stop` the Stop button sends dispatched. That settles the
     * phantom turn and session, spares parked user-message deliveries (the
     * turn-interrupt cancel mode keeps pending active-turn-recovery rows), and
     * the woken scheduler promotes the parked message. A turn that settled
     * naturally inside the grace fails the projection re-check, so healthy
     * sessions and their queued continuations are never touched.
     */
    const reconcileStaleSteerTarget = Effect.fn("reconcileStaleSteerTarget")(function* (input: {
      readonly threadId: ThreadId;
      readonly staleTurnId: TurnId;
    }) {
      yield* Effect.sleep(STALE_STEER_RECONCILE_GRACE_MS);
      const thread = yield* resolveThread(input.threadId);
      if (!thread) return;
      if (
        thread.session?.status !== "running" ||
        thread.session.activeTurnId !== input.staleTurnId
      ) {
        return;
      }
      const liveSession = (yield* providerService.listSessions()).find(
        (session) => session.threadId === input.threadId,
      );
      if (liveSession?.status === "running" && liveSession.activeTurnId === input.staleTurnId) {
        return;
      }
      yield* Effect.logWarning("provider.steer.stale-turn-reconciled", {
        threadId: input.threadId,
        staleTurnId: input.staleTurnId,
        liveSessionStatus: liveSession?.status ?? null,
      });
      const commandId = yield* serverCommandId("stale-steer-reconcile");
      yield* orchestrationEngine.dispatch({
        type: "thread.session.stop",
        commandId,
        threadId: input.threadId,
        createdAt: yield* nowIso,
      });
      yield* threadWorkScheduler.wake(
        thread.session.providerInstanceId ?? thread.modelSelection.instanceId,
      );
    });

    /**
     * Durable half of interrupting a live turn on the server's own initiative
     * (provider handoff, mid-turn settings update). Mirrors what the Stop
     * button's `thread.turn-interrupt-requested` projection and
     * `processTurnInterruptRequested` do together: cancel the turn's active
     * scheduler owners while sparing queued user deliveries, and clear the
     * session row so the turn settles and the composer stops reading
     * "Working". Both steps are best-effort — a failure is logged and the
     * caller still wakes the scheduler.
     */

    const appendTaskStoppedActivity = (input: {
      readonly threadId: ThreadId;
      readonly taskId: RuntimeTaskId;
      readonly createdAt: string;
      /** Why the row settled, when no runtime carried the kill out. */
      readonly detail?: string | undefined;
    }) =>
      Effect.all({
        commandId: serverCommandId("provider-task-stopped"),
        eventId: serverEventId(),
      }).pipe(
        Effect.flatMap(({ commandId, eventId }) =>
          orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId,
            threadId: input.threadId,
            activity: {
              id: eventId,
              tone: "info",
              kind: "task.completed",
              summary: "Task stopped",
              payload: {
                taskId: input.taskId,
                status: "stopped",
                summary: input.detail ?? "Stopped by the user",
              },
              turnId: null,
              createdAt: input.createdAt,
            },
            createdAt: input.createdAt,
          }),
        ),
      );

    /** Ends session-process-owned child task projections only after their owning process has stopped. */
    const stopProviderSession = Effect.fn("stopProviderSession")(function* (
      input: Parameters<typeof providerService.stopSession>[0],
    ) {
      const before = yield* resolveThread(input.threadId);
      const openTasks = outstandingBackgroundTasks(before?.activities ?? []);
      // Other providers can own remote or detached work. Their adapters must
      // report task completion themselves; closing a local handle is no proof.
      const owner =
        openTasks.length === 0
          ? undefined
          : (yield* providerService.listSessions().pipe(Effect.orElseSucceed(() => []))).find(
              (session) =>
                session.threadId === input.threadId &&
                getProviderOrchestrationCapabilities(session.provider)
                  .tracksRestartedSessionIdentity &&
                session.status !== "closed" &&
                (input.expectedSession === undefined ||
                  (session.providerInstanceId === input.expectedSession.providerInstanceId &&
                    session.createdAt === input.expectedSession.createdAt)),
            );
      const tasks =
        owner === undefined
          ? []
          : openTasks.filter((task) =>
              isSessionProcessOwnedBackgroundTask(owner.provider, task.taskId),
            );
      yield* providerService.stopSession(input);
      if (owner === undefined || tasks.length === 0) return;
      // A conditional stop can succeed without stopping anything when a newer
      // session took ownership. Never close that replacement's task rows.
      const remaining = yield* providerService.listSessions();
      if (
        remaining.some(
          (session) => session.threadId === input.threadId && session.status !== "closed",
        )
      ) {
        return;
      }
      yield* settleOwnedBackgroundTasks(input.threadId, tasks);
    });

    const settleOwnedBackgroundTasks = Effect.fn("settleOwnedBackgroundTasks")(function* (
      threadId: ThreadId,
      tasks: ReturnType<typeof outstandingBackgroundTasks>,
    ) {
      if (tasks.length === 0) return;
      const after = yield* resolveThread(threadId);
      const stillOpen = new Map(
        outstandingBackgroundTasks(after?.activities ?? []).map((task) => [task.taskId, task]),
      );
      const createdAt = yield* nowIso;
      for (const task of tasks) {
        // A task id can be reused by a resumed child. Only settle the lifecycle
        // observed before shutdown, and leave already completed rows alone.
        if (stillOpen.get(task.taskId)?.startedAt !== task.startedAt) continue;
        yield* appendTaskStoppedActivity({
          threadId,
          taskId: RuntimeTaskId.make(task.taskId),
          createdAt,
          detail: "The provider runtime that owned this task stopped.",
        });
      }
    });

    const messageDeliveryRecorded = (
      thread: OrchestrationThread | undefined,
      messageId: MessageId,
    ): boolean =>
      thread?.activities.some((activity) => {
        if (activity.kind !== "message.delivered") return false;
        const payload = activity.payload;
        return (
          typeof payload === "object" &&
          payload !== null &&
          "messageId" in payload &&
          payload.messageId === messageId
        );
      }) ?? false;

    const waitForMessageDelivery = Effect.fn("waitForMessageDelivery")(function* (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly required: boolean;
    }) {
      if (!input.required) return;
      const deliveryIsDurable = Effect.gen(function* () {
        const thread = yield* resolveThread(input.threadId);
        if (!thread) return true;
        if (messageDeliveryRecorded(thread, input.messageId)) return true;
        // The snapshot holds only the newest 200 activities, so on a busy
        // thread the receipt can scroll out before a wake re-reads it, and this
        // wait never ended. Ask the activity projection itself.
        const sentAt = thread.messages.find((message) => message.id === input.messageId)?.createdAt;
        if (sentAt === undefined || !projectionSnapshotQuery.getThreadDeliveredMessageIds) {
          return false;
        }
        return yield* projectionSnapshotQuery
          .getThreadDeliveredMessageIds(input.threadId, sentAt)
          .pipe(
            Effect.map((delivered) => delivered.has(String(input.messageId))),
            Effect.orElseSucceed(() => false),
          );
      });
      while (true) {
        if (yield* deliveryIsDurable) return;
        const waiter = yield* Deferred.make<void>();
        const key = String(input.threadId);
        yield* Effect.sync(() => {
          const waiters = deliveryStateWaiters.get(key) ?? new Set<Deferred.Deferred<void>>();
          waiters.add(waiter);
          deliveryStateWaiters.set(key, waiters);
        });
        yield* Effect.gen(function* () {
          // Register before re-reading so an event can neither land between
          // the snapshot check and subscription nor strand this waiter.
          if (yield* deliveryIsDurable) return;
          yield* Deferred.await(waiter);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              const waiters = deliveryStateWaiters.get(key);
              waiters?.delete(waiter);
              if (waiters?.size === 0) deliveryStateWaiters.delete(key);
            }),
          ),
        );
      }
    });

    /**
     * Queued messages whose delivery goes to the thread's current selection
     * rather than the provider their persisted turn-start names, by thread,
     * each with whether the move was already announced in the transcript.
     *
     * "Send again" on a cancelled delivery puts a message here. Without this
     * the retry went back to the broken provider, and its second failure was
     * read as a failed manual switch and dropped the message.
     */
    const messagesFollowingThreadSelection = new Map<string, Map<string, boolean>>();
    const followThreadSelection = (
      threadId: ThreadId,
      messageId: MessageId,
      switchAnnounced: boolean,
    ) => {
      const threadKey = String(threadId);
      const following = messagesFollowingThreadSelection.get(threadKey) ?? new Map();
      following.set(String(messageId), switchAnnounced);
      messagesFollowingThreadSelection.set(threadKey, following);
    };
    /** Undefined when the message keeps its turn-start selection. */
    const deliveryFollowsThreadSelection = (threadId: ThreadId, messageId: MessageId) =>
      messagesFollowingThreadSelection.get(String(threadId))?.get(String(messageId));

    const getPersistedTurnStartContext = (
      threadId: ThreadId,
      messageId: MessageId,
      targetTurnId?: TurnId,
    ) =>
      projectionSnapshotQuery.getThreadTurnStartContext === undefined
        ? Effect.succeed(Option.none<ProjectionPersistedTurnStartContext>())
        : projectionSnapshotQuery.getThreadTurnStartContext(threadId, messageId, targetTurnId);

    return {
      processStartedAtEpochMs,
      crypto,
      orchestrationEngine,
      projectionSnapshotQuery,
      providerService,
      providerSessionDirectory,
      actionApprovalBroker,
      providerRegistry,
      threadWorkObligations,
      threadWorkScheduler,
      gitWorkflow,
      vcsStatusBroadcaster,
      textGeneration,
      serverSettingsService,
      fileSystem,
      filePath,
      serverConfig,
      agentContacts,
      projectCheckStore,
      sollaSkillsStore,
      serverCommandId,
      serverEventId,
      handledTurnStartKeys,
      deliveryStateWaiters,
      wakeDeliveryStateWaiters,
      hasHandledTurnStartRecently,
      threadModelSelections,
      deferredSteerRetries,
      pendingForks,
      forkHeldDeliveries,
      dispatchedHeldMessageIds,
      noteHeldMessageDispatched,
      awaitPendingFork,
      settlePendingFork,
      modelSelectionsEqual,
      modelSelectionStillRequested,
      providerSessionModelSelections,
      appendProviderFailureActivity,
      appendQueuedTurnPromotionActivity,
      appendQueuedTurnHandoffActivity,
      formatFailureDetail,
      setThreadSession,
      setThreadSessionErrorOnTurnStartFailure,
      resolveProject,
      resolveThread,
      checkModelPolicy,
      sendTurnWithModelPolicy,
      heldMessageNeverSent,
      resumeCursorAcrossInstances,
      previousInstanceInfo,
      ensureSessionForThread,
      boundProviderInputForTransport,
      buildSendTurnRequestForThread,
      maybeGenerateAndRenameWorktreeBranchForFirstTurn,
      maybeGenerateThreadTitleForFirstTurn,
      UNDELIVERED_CARRY_WINDOW_MS,
      collectUndeliveredPredecessors,
      sendProjectedUserTurn,
      STALE_STEER_RECONCILE_GRACE_MS,
      reconcileStaleSteerTarget,
      appendTaskStoppedActivity,
      stopProviderSession,
      settleOwnedBackgroundTasks,
      messageDeliveryRecorded,
      waitForMessageDelivery,
      messagesFollowingThreadSelection,
      followThreadSelection,
      deliveryFollowsThreadSelection,
      getPersistedTurnStartContext,
    };
  });

export type ProviderCommandReactorContext = Effect.Success<
  ReturnType<typeof makeProviderCommandReactorContext>
>;
