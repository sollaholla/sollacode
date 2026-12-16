import {
  ApprovalRequestId,
  CommandId,
  type AgentModeAutoAnswer,
  type AgentModeAutoAnswerHoldInput,
  type AgentModeAutoAnswersSnapshot,
  type OrchestrationEvent,
  type ProviderUserInputAnswers,
  type ThreadId,
} from "@t3tools/contracts";
import { ACTION_APPROVAL_QUESTION_ID } from "@t3tools/shared/actionApproval";
import { agentModeAnswersForRequest } from "@t3tools/shared/agentMode";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { vibeQuestionDecision, vibeQuestionRole } from "../vibe/questionPolicy.ts";
import { agentModeAnswersEnabled } from "./agentModeSettings.ts";
import { AGENT_MODE_ANSWER_DELAY_MS, makeAutoAnswerSchedule } from "./autoAnswerSchedule.ts";
import { loadOpenUserInputRequests, type OpenUserInputRequest } from "./openUserInputRequests.ts";

/**
 * A question this much older than its event's arrival is replayed history,
 * not one just raised: it is remembered as open (so switching modes still
 * counts it down) but no countdown starts from the live stream. Questions
 * genuinely open at startup are found by the startup scan instead.
 */
const LIVE_REQUEST_MAX_AGE_MS = 10 * 60_000;
const MAX_OPEN_REQUESTS = 512;

export interface AgentModeAnswer {
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly answers: ProviderUserInputAnswers;
  readonly createdAt: string;
}

/**
 * What Agent mode answers to a question in this chat, or null when only the
 * person can. A Vibe Builder, Reviewer or Advisor question is answered only
 * inside the Vibe safety boundary ({@link vibeQuestionDecision}); everything
 * else waits for the owner on the board.
 */
export function agentModeAnswerForThreadRequest(
  threadId: string,
  payload: unknown,
): Pick<AgentModeAnswer, "requestId" | "answers"> | null {
  if (vibeQuestionRole(threadId) === null) return agentModeAnswersForRequest(payload);
  const decision = vibeQuestionDecision(payload);
  return decision.kind === "answer"
    ? { requestId: decision.requestId, answers: decision.answers }
    : null;
}

/** The question in an event that Agent mode can answer for the person, if any. */
export function agentModeAnswerForEvent(event: OrchestrationEvent): AgentModeAnswer | null {
  if (event.type !== "thread.activity-appended") return null;
  const { threadId, activity } = event.payload;
  if (activity.kind !== "user-input.requested") return null;
  const answer = agentModeAnswerForThreadRequest(threadId, activity.payload);
  return answer === null ? null : { threadId, ...answer, createdAt: activity.createdAt };
}

/**
 * Whether Agent mode will answer this event's question itself (after its
 * countdown), so ringing the person about it would ask for nothing they need
 * to do. Pushes still go out: the countdown is the person's chance to answer.
 */
export const agentModeAnswersEvent = Effect.fn("AgentMode.answersEvent")(function* (
  event: OrchestrationEvent,
) {
  const answer = agentModeAnswerForEvent(event);
  if (answer === null) return false;
  if (!(yield* agentModeAnswersEnabled)) return false;
  const projections = yield* ProjectionSnapshotQuery;
  const thread = yield* projections
    .getThreadShellById(answer.threadId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  return Option.isSome(thread) && thread.value.interactionMode === "agent";
});

/**
 * The questions still waiting per thread, so switching a chat to Agent mode
 * answers what was asked before the switch.
 */
export function makeOpenAgentModeRequests() {
  const open = new Map<string, AgentModeAnswer>();
  return {
    remember(answer: AgentModeAnswer) {
      open.delete(answer.requestId);
      open.set(answer.requestId, answer);
      for (const requestId of open.keys()) {
        if (open.size <= MAX_OPEN_REQUESTS) break;
        open.delete(requestId);
      }
    },
    forget(requestId: string) {
      open.delete(requestId);
    },
    /** Every question still waiting, oldest first. */
    list(): ReadonlyArray<AgentModeAnswer> {
      return [...open.values()];
    },
    takeForThread(threadId: ThreadId): ReadonlyArray<AgentModeAnswer> {
      const taken = [...open.values()].filter((answer) => answer.threadId === threadId);
      for (const answer of taken) open.delete(answer.requestId);
      return taken;
    },
  };
}

function resolvedRequestId(event: OrchestrationEvent): string | null {
  if (event.type !== "thread.activity-appended") return null;
  const { activity } = event.payload;
  if (activity.kind !== "user-input.resolved") return null;
  const requestId = (activity.payload as { readonly requestId?: unknown } | null)?.requestId;
  return typeof requestId === "string" ? requestId : null;
}

/** Approval cards keep their one-word answer and are answered at once, as before. */
const answersAtOnce = (answer: AgentModeAnswer) => ACTION_APPROVAL_QUESTION_ID in answer.answers;

/**
 * Agent mode's countdowns on open questions. A question in a chat in Agent
 * mode, while the person lets Agent mode answer for them, is answered with
 * its recommended choice {@link AGENT_MODE_ANSWER_DELAY_MS} after it was
 * raised. This runs on the server so the answer never depends on a client
 * having that chat open; clients show the countdown and hold it.
 */
export class AgentModeAutoAnswers extends Context.Service<
  AgentModeAutoAnswers,
  {
    /** Every countdown now. */
    readonly snapshot: Effect.Effect<AgentModeAutoAnswersSnapshot>;
    /** The snapshot now, then a new one on every change. */
    readonly stream: Stream.Stream<AgentModeAutoAnswersSnapshot>;
    /** Holds or releases one question's countdown. Unknown questions are ignored. */
    readonly hold: (input: AgentModeAutoAnswerHoldInput) => Effect.Effect<void>;
  }
>()("t3/agentMode/AgentModeAnswerReactor/AgentModeAutoAnswers") {}

/** The countdown for one question in a snapshot, if it has one. */
export const autoAnswerFor = (
  snapshot: AgentModeAutoAnswersSnapshot,
  requestId: string,
): AgentModeAutoAnswer | null =>
  snapshot.entries.find((entry) => entry.requestId === requestId) ?? null;

export const makeAgentModeAutoAnswersLayer = <E, R>(
  loadOpen: Effect.Effect<ReadonlyArray<OpenUserInputRequest>, E, R>,
) =>
  Layer.effect(
    AgentModeAutoAnswers,
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const projections = yield* ProjectionSnapshotQuery;
      const settings = yield* ServerSettingsService;
      const open = makeOpenAgentModeRequests();
      const schedule = makeAutoAnswerSchedule<AgentModeAnswer>();
      const changes = yield* PubSub.unbounded<AgentModeAutoAnswersSnapshot>();
      const wake = yield* Queue.sliding<void>(1);

      const snapshot = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        return {
          serverTime: DateTime.formatIso(DateTime.makeUnsafe(now)),
          entries: schedule.snapshot(now),
        } satisfies AgentModeAutoAnswersSnapshot;
      });
      /** Tells clients and wakes the timer after the book changed. */
      const changed = Effect.gen(function* () {
        yield* PubSub.publish(changes, yield* snapshot);
        yield* Queue.offer(wake, undefined);
      });

      const isAgentModeChat = (threadId: ThreadId) =>
        projections.getThreadShellById(threadId).pipe(
          Effect.map((thread) => Option.isSome(thread) && thread.value.interactionMode === "agent"),
          Effect.orElseSucceed(() => false),
        );

      const respond = (answer: AgentModeAnswer) =>
        Effect.gen(function* () {
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          yield* engine.dispatch({
            type: "thread.user-input.respond",
            commandId: CommandId.make(`server:agent-mode-answer:${answer.requestId}`),
            threadId: answer.threadId,
            requestId: ApprovalRequestId.make(answer.requestId),
            answers: answer.answers,
            createdAt,
          });
          open.forget(answer.requestId);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Agent mode could not answer a question", {
              threadId: answer.threadId,
              requestId: answer.requestId,
              cause,
            }),
          ),
        );

      /** Starts a countdown from now, or answers an approval card at once. */
      const start = (answer: AgentModeAnswer) =>
        Effect.gen(function* () {
          if (answersAtOnce(answer)) return yield* respond(answer);
          if (schedule.has(answer.requestId)) return;
          schedule.schedule(answer, (yield* Clock.currentTimeMillis) + AGENT_MODE_ANSWER_DELAY_MS);
          yield* changed;
        });

      /** A countdown ran out: answer only if nothing changed meanwhile. */
      const fire = (answer: AgentModeAnswer) =>
        Effect.gen(function* () {
          if (!open.list().some((entry) => entry.requestId === answer.requestId)) return;
          if (!(yield* agentModeAnswersEnabled)) return;
          if (!(yield* isAgentModeChat(answer.threadId))) return;
          yield* respond(answer);
        }).pipe(Effect.provideService(ServerSettingsService, settings));

      // One timer for every countdown: sleeps to the nearest deadline or hold
      // lapse, or until the book changes.
      yield* Effect.gen(function* () {
        while (true) {
          // Cleared first, so a change made while firing still wakes the next wait.
          yield* Queue.clear(wake);
          yield* Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const { due, changed: lapsed } = schedule.advance(now);
            if (due.length > 0 || lapsed) yield* PubSub.publish(changes, yield* snapshot);
            for (const answer of due) yield* fire(answer);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Agent mode countdown failed", { cause }),
            ),
          );
          const next = schedule.nextWakeAt();
          if (next === null) {
            yield* Queue.take(wake);
          } else {
            const wait = Math.max(0, next - (yield* Clock.currentTimeMillis));
            yield* Effect.raceFirst(Queue.take(wake), Effect.sleep(Duration.millis(wait)));
          }
        }
      }).pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped({ startImmediately: true }));

      yield* engine.streamDomainEvents.pipe(
        Stream.runForEach(
          Effect.fn("AgentMode.onEvent")(
            function* (event) {
              const resolved = resolvedRequestId(event);
              if (resolved !== null) {
                open.forget(resolved);
                if (schedule.cancel(resolved)) yield* changed;
                return;
              }

              if (event.type === "thread.interaction-mode-set") {
                const { threadId } = event.payload;
                if (event.payload.interactionMode !== "agent") {
                  // Leaving Agent mode: the question just waits for the person.
                  if (schedule.cancelThread(threadId).length > 0) yield* changed;
                  return;
                }
                if (!(yield* agentModeAnswersEnabled)) return;
                for (const answer of open.list()) {
                  if (answer.threadId === threadId) yield* start(answer);
                }
                return;
              }

              const answer = agentModeAnswerForEvent(event);
              if (answer === null) return;
              open.remember(answer);
              const now = yield* Clock.currentTimeMillis;
              if (now - Date.parse(answer.createdAt) > LIVE_REQUEST_MAX_AGE_MS) return;
              if (!(yield* agentModeAnswersEnabled)) return;
              if (yield* isAgentModeChat(answer.threadId)) yield* start(answer);
            },
            Effect.provideService(ServerSettingsService, settings),
            Effect.ignoreCause({ log: true }),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );

      // Turning "Agent mode answers for you" on starts countdowns on what
      // chats in Agent mode were already waiting on; turning it off stops them.
      let answering = yield* agentModeAnswersEnabled.pipe(
        Effect.provideService(ServerSettingsService, settings),
      );
      yield* settings.streamChanges.pipe(
        Stream.runForEach(
          Effect.fn("AgentMode.onSettings")(
            function* (current) {
              const was = answering;
              answering = current.agentModeAnswers;
              if (was === answering) return;
              if (!answering) {
                if (schedule.cancelAll()) yield* changed;
                return;
              }
              for (const answer of open.list()) {
                if (yield* isAgentModeChat(answer.threadId)) yield* start(answer);
              }
            },
            Effect.ignoreCause({ log: true }),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );

      // Questions still open from before a restart get a fresh countdown from
      // now rather than all firing at once on whatever they had left.
      const waiting = yield* loadOpen.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Agent mode could not read open questions", { cause }).pipe(
            Effect.as([] as ReadonlyArray<OpenUserInputRequest>),
          ),
        ),
      );
      for (const request of waiting) {
        const answer = agentModeAnswerForThreadRequest(request.threadId, request.payload);
        if (answer === null) continue;
        open.remember({
          threadId: request.threadId as ThreadId,
          ...answer,
          createdAt: request.createdAt,
        });
      }
      // Approval cards are not touched at startup, as before: they are approved
      // when a chat switches into Agent mode or the setting turns on.
      if (answering) {
        for (const answer of open.list()) {
          if (answersAtOnce(answer)) continue;
          if (yield* isAgentModeChat(answer.threadId)) yield* start(answer);
        }
      }

      return AgentModeAutoAnswers.of({
        snapshot,
        stream: Stream.unwrap(
          Effect.gen(function* () {
            const subscription = yield* PubSub.subscribe(changes);
            return Stream.concat(
              Stream.fromEffect(snapshot),
              Stream.fromSubscription(subscription),
            );
          }),
        ),
        hold: (input) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            if (schedule.hold({ ...input, now })) yield* changed;
          }),
      });
    }),
  );

/** Agent mode's countdowns, restarting from the projection at startup. */
export const AgentModeAutoAnswersLive = makeAgentModeAutoAnswersLayer(loadOpenUserInputRequests);
