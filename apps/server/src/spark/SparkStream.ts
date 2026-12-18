/**
 * Spark's live feed: the host's domain events, narrowed to what a phone
 * texting agents shows. Replies stream as text pieces; status, `#team` and
 * call changes arrive as small notices the phone acts on. Bursts are folded
 * per chat so a long tool run costs a phone one update a second at most.
 */
import { Clock, DateTime, Deferred, Effect, Option, PubSub, Queue, Stream } from "effect";
import {
  ORCHESTRATOR_THREAD_ID,
  ORCHESTRATOR_THREAD_TITLE,
  type OrchestrationEvent,
  type SparkStreamEvent,
} from "@t3tools/contracts";
import { hasChatSender } from "@t3tools/shared/senderIntroduction";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { AgentCalls } from "../vm/AgentCalls.ts";
import { AgentModeAutoAnswers } from "../agentMode/AgentModeAnswerReactor.ts";
import { SparkService } from "./SparkService.ts";
import { SparkSummaries } from "./SparkSummaries.ts";
import {
  INITIAL_SPARK_STREAM_PIECE_STATE,
  boundText,
  chatAuthor,
  isShownInSpark,
  isTeamPostId,
  sparkStreamPiece,
  toSparkMessage,
  type SparkStreamPieceState,
} from "./sparkFeed.ts";

const AGENT_UPDATE_MS = 1_000;
const TEAM_UPDATE_MS = 1_500;
const INBOX_UPDATE_MS = 500;
/** Activity that changes what is waiting on the person, in any chat. */
const INBOX_ACTIVITY_KINDS = new Set([
  "user-input.requested",
  "user-input.resolved",
  "provider.user-input.respond.failed",
  "approval.requested",
  "approval.resolved",
  "provider.approval.respond.failed",
]);

/** Whether an event changes Spark's "Waiting on you" list. */
export const changesInbox = (event: OrchestrationEvent) =>
  (event.type === "thread.activity-appended" &&
    INBOX_ACTIVITY_KINDS.has(event.payload.activity.kind)) ||
  event.type === "thread.deleted";
/** Agents are re-read this often, so one created while a phone watches shows up. */
const LOOKUP_REFRESH_MS = 30_000;

/** Which chats a message event concerns, for the pure decision below. */
export function streamReactionFor(
  event: OrchestrationEvent,
  isContactThread: (threadId: string) => boolean,
): {
  readonly message: boolean;
  readonly agentThreadId: string | null;
  readonly team: boolean;
} {
  switch (event.type) {
    case "thread.message-sent": {
      const payload = event.payload;
      const threadId = String(payload.threadId);
      const contact = isContactThread(threadId);
      // Only new #team entries. A reply finishing is a message event the
      // phone matches against the #team it shows, so busy hosts don't make
      // every phone refetch on every answer.
      const team =
        isTeamPostId(String(payload.messageId)) ||
        (payload.role === "user" && hasChatSender(payload));
      return {
        message: contact,
        agentThreadId: contact && !payload.streaming ? threadId : null,
        team,
      };
    }
    case "thread.session-set":
    case "thread.activity-appended": {
      const threadId = String(event.payload.threadId);
      return {
        message: false,
        agentThreadId: isContactThread(threadId) ? threadId : null,
        team: false,
      };
    }
    default:
      return { message: false, agentThreadId: null, team: false };
  }
}

export const sparkStream = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const spark = yield* SparkService;
  const calls = yield* AgentCalls;
  const summaries = yield* SparkSummaries;
  const countdowns = yield* Effect.serviceOption(AgentModeAutoAnswers);

  return Stream.callback<SparkStreamEvent>((queue) =>
    Effect.gen(function* () {
      const empty = { agents: [], byThreadId: () => undefined };
      let lookup: Effect.Success<typeof spark.lookup> = empty;
      let lookupAt = 0;
      const lookupReady = yield* Deferred.make<void>();
      const isContactThread = (threadId: string) =>
        threadId === String(ORCHESTRATOR_THREAD_ID) || lookup.byThreadId(threadId) !== undefined;

      const offer = (event: SparkStreamEvent) => Queue.offer(queue, event).pipe(Effect.asVoid);
      // Streaming replies in flight, so their Agent-mode signoff never reaches the phone.
      const pieces = new Map<string, SparkStreamPieceState>();
      const scheduled = new Set<string>();
      /** Runs `emit` once after `ms`, however many times it is asked for meanwhile. */
      const later = (key: string, ms: number, emit: Effect.Effect<void>) =>
        scheduled.has(key)
          ? Effect.void
          : Effect.sync(() => scheduled.add(key)).pipe(
              Effect.andThen(Effect.sleep(ms)),
              Effect.andThen(Effect.sync(() => scheduled.delete(key))),
              Effect.andThen(emit),
              Effect.ignoreCause({ log: true }),
              Effect.forkScoped,
              Effect.asVoid,
            );

      const emitAgent = (threadId: string) =>
        spark.agent(threadId).pipe(
          Effect.flatMap((agent) =>
            Option.isSome(agent) ? offer({ type: "agent", agent: agent.value }) : Effect.void,
          ),
          Effect.ignoreCause({ log: true }),
        );

      yield* offer({ type: "hello", serverTime: DateTime.formatIso(yield* DateTime.now) });

      // Attach live subscriptions synchronously before awaiting the initial
      // contact lookup so events emitted during setup are buffered instead of dropped.
      const summarySubscription = yield* PubSub.subscribe(summaries.changes);

      // `AgentCalls.changes` is a SubscriptionRef stream: it emits the current
      // snapshot first and then every subsequent change without a gap.
      yield* Effect.forkScoped(
        calls.changes.pipe(
          Stream.runForEach((snapshot) => offer({ type: "calls", calls: snapshot.calls })),
        ),
        { startImmediately: true },
      );

      // Agent mode countdowns starting, pausing or stopping change the cards.
      if (Option.isSome(countdowns)) {
        yield* Effect.forkScoped(
          countdowns.value.stream.pipe(
            Stream.drop(1),
            Stream.runForEach(() => later("inbox", INBOX_UPDATE_MS, offer({ type: "inbox" }))),
          ),
          { startImmediately: true },
        );
      }

      // A long update's summary lands after the update itself: replace it in place.
      yield* Effect.forkScoped(
        Stream.fromSubscription(summarySubscription).pipe(
          Stream.runForEach(({ row }) =>
            Deferred.await(lookupReady).pipe(
              Effect.andThen(
                offer({
                  type: "message",
                  mode: "replace",
                  message: toSparkMessage(
                    row,
                    row.threadId === String(ORCHESTRATOR_THREAD_ID)
                      ? {
                          kind: "agent" as const,
                          name: ORCHESTRATOR_THREAD_TITLE,
                          threadId: ORCHESTRATOR_THREAD_ID,
                          vmAgentId: null,
                          avatarColor: null,
                        }
                      : chatAuthor(row.threadId, null, lookup),
                    lookup,
                  ),
                }),
              ),
            ),
          ),
        ),
        { startImmediately: true },
      );

      yield* Effect.forkScoped(
        engine.streamDomainEvents.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              yield* Deferred.await(lookupReady);
              const nowMs = yield* Clock.currentTimeMillis;
              if (nowMs - lookupAt > LOOKUP_REFRESH_MS) {
                lookup = yield* spark.lookup.pipe(Effect.orElseSucceed(() => lookup));
                lookupAt = nowMs;
              }
              const reaction = streamReactionFor(event, isContactThread);
              if (reaction.message && event.type === "thread.message-sent") {
                const payload = event.payload;
                const threadId = String(payload.threadId);
                const row = {
                  messageId: String(payload.messageId),
                  threadId,
                  role: payload.role,
                  text: payload.text,
                  isStreaming: payload.streaming,
                  createdAt: payload.createdAt,
                  inputOrigin: payload.inputOrigin ?? null,
                  senderThreadId: payload.senderThreadId ?? null,
                  senderThreadTitle: payload.senderThreadTitle ?? null,
                };
                const owner =
                  threadId === String(ORCHESTRATOR_THREAD_ID)
                    ? {
                        kind: "agent" as const,
                        name: ORCHESTRATOR_THREAD_TITLE,
                        threadId: ORCHESTRATOR_THREAD_ID,
                        vmAgentId: null,
                        avatarColor: null,
                      }
                    : chatAuthor(threadId, null, lookup);
                if (row.role === "assistant" && !row.isStreaming) pieces.delete(row.messageId);
                const emitCommittedMessage = spark.message(row.messageId).pipe(
                  Effect.flatMap((persisted) =>
                    Option.isSome(persisted) && !persisted.value.streaming
                      ? offer({
                          type: "message",
                          mode: "replace",
                          message: persisted.value,
                        })
                      : Effect.void,
                  ),
                  Effect.ignoreCause({ log: true }),
                );
                if (row.role === "assistant" && !row.isStreaming && row.text.length === 0) {
                  // The end of a streamed reply: emit the committed message when the
                  // projection already flushed, otherwise end streaming and re-emit
                  // once SQLite has the final text so images, PDFs, and links land.
                  const persisted = yield* spark
                    .message(row.messageId)
                    .pipe(Effect.orElseSucceed(() => Option.none()));
                  if (Option.isSome(persisted) && !persisted.value.streaming) {
                    yield* offer({
                      type: "message",
                      mode: "replace",
                      message: persisted.value,
                    });
                  } else {
                    yield* offer({
                      type: "message",
                      mode: "append",
                      message: toSparkMessage(row, owner, lookup),
                    });
                    yield* later(`message:${row.messageId}`, 300, emitCommittedMessage);
                  }
                } else if (isShownInSpark(row)) {
                  const append = row.isStreaming && payload.textMode !== "replace";
                  const message = toSparkMessage(row, owner, lookup);
                  if (append && row.role === "assistant") {
                    const piece = sparkStreamPiece(
                      pieces.get(row.messageId) ?? INITIAL_SPARK_STREAM_PIECE_STATE,
                      row.text,
                    );
                    pieces.delete(row.messageId);
                    pieces.set(row.messageId, piece.state);
                    if (pieces.size > 64) {
                      const oldest = pieces.keys().next().value;
                      if (oldest !== undefined) pieces.delete(oldest);
                    }
                    if (piece.text.length > 0) {
                      yield* offer({
                        type: "message",
                        mode: "append",
                        message: { ...message, text: boundText(piece.text) },
                      });
                    }
                  } else {
                    yield* offer({
                      type: "message",
                      mode: append ? "append" : "replace",
                      message,
                    });
                    if (
                      row.role === "assistant" &&
                      !row.isStreaming &&
                      payload.textMode !== "replace"
                    ) {
                      yield* later(`message:${row.messageId}`, 300, emitCommittedMessage);
                    }
                  }
                }
              }
              if (reaction.agentThreadId !== null) {
                const threadId = reaction.agentThreadId;
                yield* later(`agent:${threadId}`, AGENT_UPDATE_MS, emitAgent(threadId));
              }
              if (reaction.team) {
                yield* later("team", TEAM_UPDATE_MS, offer({ type: "team" }));
              }
              if (changesInbox(event)) {
                yield* later("inbox", INBOX_UPDATE_MS, offer({ type: "inbox" }));
              }
            }).pipe(Effect.ignoreCause({ log: true })),
          ),
        ),
        { startImmediately: true },
      );

      lookup = yield* spark.lookup.pipe(Effect.orElseSucceed(() => empty));
      lookupAt = yield* Clock.currentTimeMillis;
      yield* Deferred.succeed(lookupReady, undefined);
    }),
  );
});
