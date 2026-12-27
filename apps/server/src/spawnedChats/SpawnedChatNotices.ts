/**
 * Tells a chat what became of the chats it started with `project_chat`.
 *
 * Each started chat is followed through the events its thread produces and
 * through the scheduler's signal that its queued work changed. When it
 * finishes, stops to wait for an answer, or cannot go on, the chat that
 * started it gets one message saying so, and decides for itself whether to do
 * anything. `spawnedChatStatus` (shared) is the rule for reading the state;
 * this service is the plumbing around it:
 *
 * - Nothing is announced on the strength of one event. An event only takes a
 *   glance; if the chat is not plainly working, it is looked at properly once
 *   it has been quiet for `SPAWNED_CHAT_SETTLE_MS`. A turn's session settles
 *   just before its final reply is written, and a follow-up ends one turn just
 *   before the next starts, so the state read at a single event is often one
 *   the chat is only passing through.
 * - One notice per state. The watch row records the last state announced, and
 *   the notice's command and message ids are derived from it, so a restart or
 *   a crash between sending and recording cannot repeat one.
 * - The notice is recorded as sent by the started chat, because it quotes it:
 *   the turn it starts is trusted as another chat's message, never as the
 *   person's.
 * - A starter on a provider that cannot take a message mid-turn (Antigravity,
 *   Deep Code, Kimi) would have its running turn cut off by one. The notice is
 *   held until that chat stops working.
 * - A starter that just got the same turn's reply from its own waiting
 *   `workspace_consult ask` is not told again.
 * - A stopped agent's chat is not woken by one, as `ask` would not wake it.
 *   The notice is held until that chat next does something.
 *
 * @module spawnedChats/SpawnedChatNotices
 */
import {
  CommandId,
  MessageId,
  ThreadId,
  type OrchestrationEvent,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import {
  SPAWNED_CHAT_SETTLE_MS,
  spawnedChatNoticeMessageId,
  spawnedChatNoticeText,
  spawnedChatStatus,
} from "@t3tools/shared/spawnedChats";
import { isThreadSessionWorking, isThreadWorking } from "@t3tools/shared/threadWorking";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ThreadPendingWorkSignal } from "../persistence/Services/ThreadPendingWorkSignal.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import {
  availableAlternativeProviders,
  detectThreadUsageLimit,
} from "../provider/usageLimitStatus.ts";
import { sendOrHold } from "../vibe/sendOrHold.ts";
import { VibeBoards } from "../vibe/VibeBoards.ts";
import { resolveOwningVmAgent } from "../vm/owningAgent.ts";
import {
  isAskWaiting,
  processAskWaits,
  wasAnsweredByAsk,
  wasReportedByAsk,
  type AskWaits,
} from "./askWaits.ts";
import {
  forgetSpawnedChat,
  loadSpawnedChatWatches,
  processSpawnedChats,
  recordSpawnedChatNotice,
  type SpawnedChatIndex,
} from "./SpawnedChatWatches.ts";

/** Messages read to find the chat's last reply and whether one is still being written. */
const REPLY_READ_LIMIT = 20;

/**
 * Activity rows a turn writes by the hundred, none of which changes what the
 * chat is doing. Background tasks (`task.*`) are not among them: a chat whose
 * turn has settled is still working until its last task reports.
 */
const WORK_ROW_KINDS = ["tool.", "reasoning.", "context-window.", "provider.usage."];

/**
 * The thread an event belongs to, and whether the event can change that
 * chat's state. Streaming text and work rows cannot, and reading two thread
 * shells for each of them would cost more than everything else here.
 */
export const threadEventCause = (
  event: OrchestrationEvent,
): { readonly threadId: string; readonly canChangeState: boolean } | null => {
  if (event.aggregateKind !== "thread") return null;
  const canChangeState =
    event.type === "thread.message-sent"
      ? !event.payload.streaming
      : event.type === "thread.activity-appended"
        ? !WORK_ROW_KINDS.some((prefix) => event.payload.activity.kind.startsWith(prefix))
        : true;
  return { threadId: event.aggregateId, canChangeState };
};

export interface SpawnedChatNoticesOptions {
  readonly index?: SpawnedChatIndex;
  readonly askWaits?: AskWaits;
}

/**
 * The service's work, separate from its layer so tests can drive one look at
 * a chat at a time.
 */
export const makeSpawnedChatNotices = Effect.fn("SpawnedChatNotices.make")(function* (
  options: SpawnedChatNoticesOptions = {},
) {
  const index = options.index ?? processSpawnedChats;
  const askWaits = options.askWaits ?? processAskWaits;
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* OrchestrationEngineService;
  const projections = yield* ProjectionSnapshotQuery;
  const providers = yield* ProviderService;
  const providerRegistry = yield* ProviderRegistry;
  const agents = yield* VmAgentStore;
  const withSql = Effect.provideService(SqlClient.SqlClient, sql);
  const boards = yield* Effect.serviceOption(VibeBoards);

  /** Notices waiting for a busy starter, with how the look that produced each was prompted. */
  const held = new Map<string, { readonly schedulerSettled: boolean }>();

  const cannotJoinRunningTurn = (spawner: OrchestrationThreadShell) => {
    const instanceId = spawner.session?.providerInstanceId ?? spawner.modelSelection.instanceId;
    return providers.getCapabilities(instanceId).pipe(
      Effect.map((capabilities) => capabilities.liveSteering === "unsupported"),
      // Unknown capabilities are not a reason to hold a notice back.
      Effect.orElseSucceed(() => false),
    );
  };

  /** The starter is a stopped agent's chat (or its side chat), which a message must not wake. */
  const isStoppedAgentChat = (spawner: OrchestrationThreadShell) =>
    resolveOwningVmAgent({
      threadId: spawner.id,
      getAgentByThreadId: (id) => agents.getByThreadId(id),
      getThreadShellById: (id) => projections.getThreadShellById(id),
    }).pipe(
      Effect.map(
        (agent) =>
          Option.isSome(agent) &&
          (agent.value.status === "stopped" || agent.value.status === "stopping"),
      ),
    );

  /**
   * Look at one started chat. With `settled` false this is the glance an
   * event prompts: it keeps the books (a wait that was answered) and returns
   * true when the chat should be looked at again once it has been quiet. With
   * `settled` true the chat has been quiet, and its starter is told if its
   * state is news. `schedulerSettled` and `afterRestart`: see
   * `spawnedChatStatus`.
   */
  const evaluate = Effect.fn("SpawnedChatNotices.evaluate")(
    function* (
      childThreadId: string,
      schedulerSettled: boolean,
      settled = true,
      afterRestart = false,
    ): Effect.fn.Return<boolean, unknown> {
      const watch = index.byChild.get(childThreadId);
      if (watch === undefined) return false;
      const child = yield* projections.getThreadShellById(ThreadId.make(childThreadId));
      const spawner = yield* projections.getThreadShellById(ThreadId.make(watch.spawnerThreadId));
      if (Option.isNone(child)) {
        // Deleted: nothing left to watch.
        held.delete(childThreadId);
        yield* forgetSpawnedChat(childThreadId, index).pipe(withSql);
        return false;
      }
      // Nobody to tell, or nothing the person still wants reported. The watch
      // stays: restoring an archived chat resumes it, and it is also what marks
      // this chat as one that may not start chats of its own.
      if (
        Option.isNone(spawner) ||
        child.value.archivedAt !== null ||
        spawner.value.archivedAt !== null
      ) {
        held.delete(childThreadId);
        return false;
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const at = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
      const turn = child.value.latestTurn;
      // The reply is only read for a quiet chat that has a turn to quote.
      const detail =
        settled && turn !== null && !isThreadWorking(child.value, nowMs)
          ? yield* projections.getThreadDetailById(child.value.id, {
              messageLimit: REPLY_READ_LIMIT,
              activityLimit: 0,
            })
          : Option.none();
      const messages = Option.isSome(detail) ? detail.value.messages : [];
      const replies = messages.filter(
        (message) => message.role === "assistant" && message.text.trim().length > 0,
      );
      const lastReply =
        replies.findLast((message) => message.turnId === turn?.turnId) ?? replies.at(-1);
      const status = spawnedChatStatus(child.value, {
        nowMs,
        schedulerSettled,
        replyStreaming: messages.some(
          (message) => message.role === "assistant" && message.streaming,
        ),
        afterRestart,
      });

      if (status.kind === "working") {
        held.delete(childThreadId);
        // The wait was answered. A later wait in the same turn is news again.
        if (watch.lastNoticeKey?.startsWith("waiting:")) {
          yield* recordSpawnedChatNotice(
            {
              childThreadId,
              lastNoticeKey: null,
              waitingEpisodes: watch.waitingEpisodes + 1,
              at,
            },
            index,
          ).pipe(withSql);
        }
        return false;
      }
      // Possibly passing through: come back when it has been quiet.
      if (!settled) return true;
      if (status.kind === "unsettled") return false;
      const key = status.kind === "waiting" ? `${status.key}:${watch.waitingEpisodes}` : status.key;
      if (key === watch.lastNoticeKey) {
        held.delete(childThreadId);
        return false;
      }
      const told = recordSpawnedChatNotice(
        { childThreadId, lastNoticeKey: key, waitingEpisodes: watch.waitingEpisodes, at },
        index,
      ).pipe(withSql);

      if (status.kind === "ended" && turn !== null) {
        // Its own waiting ask is about to return this reply, or already did.
        // Held rather than dropped: an ask that times out as the turn settles
        // returns without the reply, and the starter's next event looks again.
        if (isAskWaiting(childThreadId, watch.spawnerThreadId, askWaits)) {
          held.set(childThreadId, { schedulerSettled });
          return false;
        }
        if (wasAnsweredByAsk(childThreadId, watch.spawnerThreadId, turn.turnId, askWaits)) {
          held.delete(childThreadId);
          yield* told;
          return false;
        }
      }
      const isUsageLimitBlocked =
        status.kind === "blocked" &&
        (status.reason === "usage-limit" || status.reason === "out-of-credits");
      if (isUsageLimitBlocked) {
        if (isAskWaiting(childThreadId, watch.spawnerThreadId, askWaits)) {
          held.set(childThreadId, { schedulerSettled });
          return false;
        }
        if (wasReportedByAsk(childThreadId, watch.spawnerThreadId, key, askWaits)) {
          held.delete(childThreadId);
          yield* told;
          return false;
        }
      }
      // Only a turn in flight can be cut off. Between an Agent-mode chat's
      // turns the notice simply becomes its next one.
      if (isThreadSessionWorking(spawner.value) && (yield* cannotJoinRunningTurn(spawner.value))) {
        held.set(childThreadId, { schedulerSettled });
        return false;
      }
      if (yield* isStoppedAgentChat(spawner.value)) {
        held.set(childThreadId, { schedulerSettled });
        return false;
      }
      let usageLimitNoticeContext:
        | {
            readonly providerInstanceId?: string;
            readonly providerName?: string;
            readonly accountLabel?: string;
            readonly model?: string;
            readonly resetsAt?: string;
            readonly alternatives?: ReadonlyArray<string>;
          }
        | undefined;
      if (isUsageLimitBlocked) {
        const providerSnapshots = yield* providerRegistry.getProviders.pipe(
          Effect.orElseSucceed(() => []),
        );
        const detected = detectThreadUsageLimit(child.value, providerSnapshots, nowMs, {
          checkProviderHeadroom: false,
        });
        if (detected !== null) {
          usageLimitNoticeContext = {
            providerInstanceId: detected.providerInstanceId,
            providerName: detected.providerName,
            ...(detected.accountLabel ? { accountLabel: detected.accountLabel } : {}),
            ...(detected.model ? { model: detected.model } : {}),
            ...(detected.resetsAt ? { resetsAt: detected.resetsAt } : {}),
            alternatives: availableAlternativeProviders(
              providerSnapshots,
              detected.providerInstanceId,
              nowMs,
            ),
          };
        }
      }
      held.delete(childThreadId);
      const messageId = MessageId.make(spawnedChatNoticeMessageId(status.kind, childThreadId, key));
      const text = spawnedChatNoticeText({
        status,
        title: child.value.title,
        threadId: childThreadId,
        interactionMode: child.value.interactionMode,
        lastReply: status.kind === "ended" ? lastReply?.text : undefined,
        errorMessage:
          status.kind === "blocked" ? (child.value.session?.lastError ?? undefined) : undefined,
        ...(usageLimitNoticeContext ? { usageLimit: usageLimitNoticeContext } : {}),
      });
      yield* sendOrHold({
        boards,
        message: {
          threadId: spawner.value.id,
          messageId,
          senderThreadId: child.value.id,
          senderTitle: child.value.title,
          text,
        },
        send: engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`spawned-chat-notice:${childThreadId}:${key}`),
          threadId: spawner.value.id,
          message: {
            messageId,
            role: "user",
            senderThreadId: child.value.id,
            senderThreadTitle: child.value.title,
            text,
            attachments: [],
          },
          runtimeMode: spawner.value.runtimeMode,
          interactionMode: spawner.value.interactionMode,
          createdAt: at,
        }),
        onBoardError: (error) => error,
      });
      yield* told;
      return false;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("spawned-chat-notice.look-failed", { cause }).pipe(Effect.as(false)),
    ),
  );

  /**
   * A thread did something. Glance at it if it is watched and the event could
   * have changed its state, and look again at any notice held for it as a
   * starter. Returns true when the thread is a started chat that should be
   * looked at properly once it has been quiet.
   */
  const touched = Effect.fn("SpawnedChatNotices.touched")(function* (
    threadId: string,
    canChangeState = true,
  ) {
    const comeBack =
      canChangeState && index.byChild.has(threadId)
        ? yield* evaluate(threadId, false, false)
        : false;
    if (held.size > 0) {
      for (const childThreadId of index.bySpawner.get(threadId) ?? []) {
        const waiting = held.get(childThreadId);
        if (waiting !== undefined) yield* evaluate(childThreadId, waiting.schedulerSettled);
      }
    }
    return comeBack;
  });

  return { evaluate, touched, heldCount: () => held.size };
});

type Cause =
  | { readonly kind: "event"; readonly threadId: string; readonly canChangeState: boolean }
  | { readonly kind: "scheduler"; readonly threadId: string }
  | { readonly kind: "quiet"; readonly threadId: string; readonly generation: number };

/**
 * Loads the watches and follows them for the life of the server. Looks are
 * taken one at a time, in the order their causes arrived, so a chat is never
 * announced twice by two looks racing.
 */
export const makeLayer = (options: { readonly settleMillis?: number } = {}) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const pendingWork = yield* ThreadPendingWorkSignal;
      const settle = Duration.millis(options.settleMillis ?? SPAWNED_CHAT_SETTLE_MS);
      yield* loadSpawnedChatWatches();
      const notices = yield* makeSpawnedChatNotices();

      // Chats waiting to go quiet. Each new cause for a chat starts its wait
      // again, by making the earlier wake-ups stale.
      const waits = new Map<
        string,
        { generation: number; schedulerSettled: boolean; afterRestart: boolean }
      >();
      const wakeUps = yield* Queue.unbounded<Cause>();
      const lookWhenQuiet = Effect.fn("SpawnedChatNotices.lookWhenQuiet")(function* (
        threadId: string,
        fromScheduler: boolean,
        afterRestart = false,
      ) {
        const waiting = waits.get(threadId);
        const generation = (waiting?.generation ?? 0) + 1;
        waits.set(threadId, {
          generation,
          schedulerSettled: fromScheduler || (waiting?.schedulerSettled ?? false),
          // Anything that happens to the chat after start-up makes it an ordinary look.
          afterRestart,
        });
        yield* Effect.sleep(settle).pipe(
          Effect.andThen(Queue.offer(wakeUps, { kind: "quiet", threadId, generation })),
          Effect.forkScoped,
        );
      });

      const handle = Effect.fn("SpawnedChatNotices.handle")(function* (cause: Cause) {
        if (cause.kind === "quiet") {
          const waiting = waits.get(cause.threadId);
          if (waiting?.generation !== cause.generation) return;
          waits.delete(cause.threadId);
          yield* notices.evaluate(
            cause.threadId,
            waiting.schedulerSettled,
            true,
            waiting.afterRestart,
          );
          return;
        }
        const comeBack = yield* notices.touched(
          cause.threadId,
          cause.kind === "scheduler" || cause.canChangeState,
        );
        if (comeBack) yield* lookWhenQuiet(cause.threadId, cause.kind === "scheduler");
        // Working again: whatever was waiting to be announced no longer holds.
        else if (cause.kind === "scheduler" || cause.canChangeState) waits.delete(cause.threadId);
      });

      yield* Stream.mergeAll(
        [
          engine.streamDomainEvents.pipe(
            Stream.map(threadEventCause),
            Stream.filter((cause) => cause !== null),
            Stream.map((cause): Cause => ({ kind: "event", ...cause })),
          ),
          pendingWork.changes.pipe(
            Stream.map((threadId): Cause => ({ kind: "scheduler", threadId: String(threadId) })),
          ),
          Stream.fromQueue(wakeUps),
        ],
        { concurrency: "unbounded" },
      ).pipe(Stream.runForEach(handle), Effect.forkScoped({ startImmediately: true }));

      // Catch up on a chat that finished just before the server went down.
      // A turn the shutdown cut off is left to the look its resuming brings.
      yield* Effect.forEach(
        [...processSpawnedChats.byChild.keys()],
        (childThreadId) => lookWhenQuiet(childThreadId, false, true),
        { discard: true },
      );
    }),
  );

export const layer = makeLayer();
