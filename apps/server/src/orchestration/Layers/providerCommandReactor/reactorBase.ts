import { BackgroundTaskProcesses } from "../../../backgroundTasks/BackgroundTaskProcesses.ts";
import { sharedProviderSelection } from "@t3tools/shared/serverSettings";
import { VibeStore } from "../../../persistence/Services/VibeStore.ts";
import { resolveThreadModelPolicies, modelPolicyError } from "../../modelAccessPolicy.ts";
import {
  clearMessagesPermissionNotice,
  peekMessagesPermissionNotice,
} from "../../../messages/messagesPermissionNotices.ts";
import { isHeldMessageId } from "@t3tools/shared/heldMessages";
import {
  CommandId,
  PROVIDER_CAPACITY_ACTIVITY_KIND,
  PROVIDER_SHARED_TURN_KIND,
  type ProviderSharedTurnState,
  EventId,
  MessageId,
  ModelSelection,
  type OrchestrationThread,
  type ProjectId,
  type OrchestrationSession,
  ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import {
  formatSollaToolUpdateChipLabel,
  SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
} from "@t3tools/shared/sollaToolUpdate";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import { AgentContacts } from "../../../messages/ContactsHost.ts";
import { ServerConfig } from "../../../config.ts";
import { ProviderAdapterRequestError } from "../../../provider/Errors.ts";
import { ProjectCheckStore } from "../../../provider/projectCheckHook.ts";
import { SollaSkillsStore } from "../../../provider/sollaSkills.ts";
import { formatProviderFailureDetail } from "../../../provider/providerFailureMessage.ts";
import { TextGeneration } from "../../../textGeneration/TextGeneration.ts";
import {
  ProviderService,
  type DeliveredSollaToolUpdate,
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
import { ServerSettingsService } from "../../../serverSettings.ts";
import { VcsStatusBroadcaster } from "../../../vcs/VcsStatusBroadcaster.ts";
import { GitWorkflowService } from "../../../git/GitWorkflowService.ts";
import { ActionApprovalBroker } from "../../../mcp/toolkits/actionApproval/ActionApprovalBroker.ts";
import { recoveryDeliverySourceMessageId } from "../../agentModeContinuation.ts";
import {
  HANDLED_TURN_START_KEY_MAX,
  HANDLED_TURN_START_KEY_TTL,
  PENDING_FORK_DELIVERY_REASON,
  PENDING_FORK_SETTLE_TIMEOUT,
  RESOLVE_THREAD_MESSAGE_LIMIT,
  threadMessageWindowMayBeTruncated,
  isPersonIntentMessage,
  providerErrorLabelFromInstanceHint,
  queuedPromotionCoveredMessageIds,
} from "../ProviderCommandReactor.logic.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export interface ProviderCommandReactorLiveOptions {
  readonly providerSilenceRestartMs?: number;
  readonly providerMidTurnSilenceRestartMs?: number;
  readonly staleSteerReconcileGraceMs?: number;
}

export const makeProviderCommandReactorBase = () =>
  Effect.gen(function* () {
    // Stamped once at construction so the background-task gate can tell a task
    // this process is actually supervising from one stranded by a restart.
    const processStartedAtEpochMs = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
    const crypto = yield* Crypto.Crypto;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const providerService = yield* ProviderService;
    const vibeStore = yield* VibeStore;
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
    const backgroundTaskProcesses = Option.getOrUndefined(
      yield* Effect.serviceOption(BackgroundTaskProcesses),
    );
    const serverCommandId = (tag: string) =>
      crypto.randomUUIDv4.pipe(Effect.map((uuid) => CommandId.make(`server:${tag}:${uuid}`)));
    const serverEventId = () => crypto.randomUUIDv4.pipe(Effect.map(EventId.make));
    const handledTurnStartKeys = yield* Cache.make<string, true>({
      capacity: HANDLED_TURN_START_KEY_MAX,
      timeToLive: HANDLED_TURN_START_KEY_TTL,
      lookup: () => Effect.succeed(true),
    });
    const deliveryStateWaiters = new Map<string, Set<Deferred.Deferred<void>>>();
    /**
     * Runs `use` with an effect that completes at the thread's next event.
     * Events that land while `use` is still working count too, so nothing
     * between its reads and its wait is missed.
     */
    const withNextThreadEvent = <A, E, R>(
      threadId: ThreadId,
      use: (nextEvent: Effect.Effect<void>) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> => {
      const key = String(threadId);
      return Effect.acquireUseRelease(
        Deferred.make<void>().pipe(
          Effect.tap((waiter) =>
            Effect.sync(() => {
              const waiters = deliveryStateWaiters.get(key) ?? new Set<Deferred.Deferred<void>>();
              waiters.add(waiter);
              deliveryStateWaiters.set(key, waiters);
            }),
          ),
        ),
        (waiter) => use(Deferred.await(waiter)),
        (waiter) =>
          Effect.sync(() => {
            const waiters = deliveryStateWaiters.get(key);
            waiters?.delete(waiter);
            if (waiters?.size === 0) deliveryStateWaiters.delete(key);
          }),
      );
    };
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
    /**
     * Latest explicit Stop timestamp per thread, recorded immediately when
     * `thread.turn-interrupt-requested` or `thread.session-stop-requested`
     * arrives on the control lane so an in-flight startup failure caused by
     * that Stop is never recorded as a provider/usage failure.
     */
    const manualStopRequestedAt = new Map<ThreadId, string>();
    const noteManualStopRequested = (threadId: ThreadId, createdAt: string) => {
      const existing = manualStopRequestedAt.get(threadId);
      if (existing === undefined || createdAt >= existing) {
        manualStopRequestedAt.set(threadId, createdAt);
      }
      if (manualStopRequestedAt.size > 2_000) {
        const oldest = manualStopRequestedAt.keys().next().value;
        if (oldest !== undefined) manualStopRequestedAt.delete(oldest);
      }
    };
    /**
     * Latest interrupt per thread that kept the messages queued behind it
     * (`keepQueuedMessages`). It ends one turn and is not a person's Stop, so
     * those messages wait while `closing`, as the session they would be sent to
     * is being shut down, and a failed send of theirs is not blamed on it.
     */
    const queueKeepingInterrupts = new Map<
      ThreadId,
      { readonly turnId: TurnId | undefined; readonly createdAt: string; closing: boolean }
    >();
    const noteQueueKeepingInterrupt = (input: {
      readonly threadId: ThreadId;
      readonly turnId?: TurnId | undefined;
      readonly createdAt: string;
    }) => {
      queueKeepingInterrupts.delete(input.threadId);
      queueKeepingInterrupts.set(input.threadId, {
        turnId: input.turnId,
        createdAt: input.createdAt,
        closing: true,
      });
      if (queueKeepingInterrupts.size > 2_000) {
        const oldest = queueKeepingInterrupts.keys().next().value;
        if (oldest !== undefined) queueKeepingInterrupts.delete(oldest);
      }
    };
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
    // Keep the selection used by the live session separately so a
    // metadata update cannot make a stale Claude session look current.
    const providerSessionModelSelections = new Map<
      string,
      { selection: ModelSelection; assigned: ModelSelection }
    >();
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
    const resolveThread = Effect.fnUntraced(function* (
      threadId: ThreadId,
      options?: { readonly includeArchived?: boolean },
    ) {
      const includeArchived = options?.includeArchived === true;
      const recent = yield* projectionSnapshotQuery
        .getThreadDetailById(threadId, {
          activityLimit: THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
          messageLimit: RESOLVE_THREAD_MESSAGE_LIMIT,
          includeQueuedHeldMessages: true,
          ...(includeArchived ? { includeArchived: true } : {}),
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
          ...(includeArchived ? { includeArchived: true } : {}),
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

    const resolveSharedSelection = Effect.fn("resolveSharedSelection")(function* (
      instanceId: ModelSelection["instanceId"],
    ) {
      const settings = yield* serverSettingsService.getSettings;
      if (settings.chatMode !== "shared-backend") return undefined;
      return sharedProviderSelection(settings, instanceId, yield* providerRegistry.getProviders);
    });

    const reportSharedTurn = Effect.fn("reportSharedTurn")(
      function* (threadId: ThreadId, turnId: TurnId, state: ProviderSharedTurnState) {
        const createdAt = yield* nowIso;
        yield* orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: yield* serverCommandId("shared-turn"),
          threadId,
          activity: {
            id: yield* serverEventId(),
            tone: "info",
            kind: PROVIDER_SHARED_TURN_KIND,
            summary: "Shared Backend status",
            payload: { state },
            turnId,
            createdAt,
          },
          createdAt,
        });
      },
      Effect.catch((error) => Effect.logWarning("Could not report shared turn status", { error })),
    );

    const reportCapacityWait = Effect.fn("reportCapacityWait")(
      function* (
        threadId: ThreadId,
        messageId: MessageId,
        status:
          | import("../../../provider/Services/ProviderAdapter.ts").ProviderCapacityWaitStatus
          | null,
      ) {
        const createdAt = yield* nowIso;
        yield* orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: yield* serverCommandId("provider-capacity"),
          threadId,
          activity: {
            id: yield* serverEventId(),
            tone: "info",
            kind: PROVIDER_CAPACITY_ACTIVITY_KIND,
            summary:
              status === null
                ? "Queue wait ended"
                : `Waiting for provider capacity (#${status.queuePosition} of ${status.queueTotal})`,
            payload:
              status === null
                ? {
                    messageId,
                    limit: null,
                    queuePosition: null,
                    queueTotal: null,
                    activeCount: null,
                    providerInstanceId: null,
                  }
                : {
                    messageId,
                    limit: status.limit,
                    queuePosition: status.queuePosition,
                    queueTotal: status.queueTotal,
                    activeCount: status.activeCount,
                    ...(status.providerInstanceId !== undefined
                      ? { providerInstanceId: status.providerInstanceId }
                      : {}),
                    ...(status.savingUsage ? { savingUsage: true } : {}),
                  },
            turnId: null,
            createdAt,
          },
          createdAt,
        });
      },
      Effect.catch((error) =>
        Effect.logWarning("Could not display provider queue status", { error }),
      ),
    );

    const sendPreparedTurn = Effect.fn("sendPreparedTurn")(function* (
      request: Parameters<typeof providerService.sendTurn>[0],
      options?: Parameters<typeof providerService.sendTurn>[1],
    ) {
      const thread = yield* resolveThread(request.threadId);
      if (!thread)
        return yield* Effect.die(new Error(`Thread '${request.threadId}' was not found.`));
      const session = providerSessionModelSelections.get(request.threadId);
      const assigned = threadModelSelections.get(request.threadId) ?? thread.modelSelection;
      yield* checkModelPolicy(
        request.threadId,
        request.modelSelection ?? session?.selection ?? assigned,
      );
      noteHeldMessageDispatched(request.messageId);
      let deliveredSollaToolUpdate: DeliveredSollaToolUpdate | undefined;
      const messageId =
        request.messageId &&
        (recoveryDeliverySourceMessageId(request.threadId, String(request.messageId)) ??
          request.messageId);
      return yield* providerService
        .sendTurn(request, {
          ...options,
          ...(messageId
            ? {
                onCapacityWait: (status) =>
                  reportCapacityWait(request.threadId, messageId, status).pipe(
                    Effect.andThen(options?.onCapacityWait?.(status) ?? Effect.void),
                  ),
              }
            : {}),
          onSollaToolUpdateDelivered: (update) => {
            deliveredSollaToolUpdate = update;
            options?.onSollaToolUpdateDelivered?.(update);
          },
        })
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              // An in-session switch may have changed effort alone. Remember the
              // actual selection so a later send can restore the saved assignment.
              if (
                !request.liveSteerTarget &&
                request.modelSelection &&
                providerSessionModelSelections.get(request.threadId) === session
              ) {
                providerSessionModelSelections.set(request.threadId, {
                  selection: request.modelSelection,
                  assigned,
                });
              }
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
        yield* withNextThreadEvent(input.threadId, (nextEvent) =>
          // Registered before this re-read, so an event can neither land
          // between the check and the wait nor strand it.
          deliveryIsDurable.pipe(
            Effect.flatMap((delivered) => (delivered ? Effect.void : nextEvent)),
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
      vibeStore,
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
      backgroundTaskProcesses,
      serverCommandId,
      serverEventId,
      handledTurnStartKeys,
      deliveryStateWaiters,
      withNextThreadEvent,
      wakeDeliveryStateWaiters,
      hasHandledTurnStartRecently,
      threadModelSelections,
      deferredSteerRetries,
      pendingForks,
      forkHeldDeliveries,
      dispatchedHeldMessageIds,
      noteHeldMessageDispatched,
      manualStopRequestedAt,
      noteManualStopRequested,
      queueKeepingInterrupts,
      noteQueueKeepingInterrupt,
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
      resolveSharedSelection,
      reportSharedTurn,
      sendPreparedTurn,
      heldMessageNeverSent,
      messageDeliveryRecorded,
      waitForMessageDelivery,
      messagesFollowingThreadSelection,
      followThreadSelection,
      deliveryFollowsThreadSelection,
      getPersistedTurnStartContext,
    };
  });

export type ProviderCommandReactorBase = Effect.Success<
  ReturnType<typeof makeProviderCommandReactorBase>
>;
