import { it } from "@effect/vitest";
import { OrchestrationEvent, ThreadId } from "@t3tools/contracts";
import { Context, DateTime, Effect, Layer, Option, Queue, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";

import { ServerSettingsService } from "../serverSettings.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  agentModeAnswerForEvent,
  agentModeAnswersEvent,
  AgentModeAutoAnswers,
  makeAgentModeAutoAnswersLayer,
} from "./AgentModeAnswerReactor.ts";
import type { OpenUserInputRequest } from "./openUserInputRequests.ts";

const agentThread = ThreadId.make("thread-agent-mode");
const plainThread = ThreadId.make("thread-default-mode");
const decodeEvent = Schema.decodeUnknownSync(OrchestrationEvent);
const eventBase = (threadId: string, at: string) => ({
  sequence: 1,
  eventId: "event",
  aggregateKind: "thread",
  aggregateId: threadId,
  occurredAt: at,
  commandId: null,
  causationEventId: null,
  correlationId: null,
  metadata: {},
});
const activityEvent = (input: {
  readonly threadId: string;
  readonly kind: string;
  readonly payload: unknown;
  readonly at?: string;
}) =>
  decodeEvent({
    ...eventBase(input.threadId, input.at ?? "2026-11-09T12:00:00.000Z"),
    type: "thread.activity-appended",
    payload: {
      threadId: input.threadId,
      activity: {
        id: "activity",
        tone: "info",
        kind: input.kind,
        summary: "Question",
        payload: input.payload,
        turnId: null,
        createdAt: input.at ?? "2026-11-09T12:00:00.000Z",
      },
    },
  });
const question = (requestId: string, options: ReadonlyArray<string>, id = "choice") => ({
  requestId,
  questions: [
    {
      id,
      header: "Pick",
      question: "Which one?",
      options: options.map((label) => ({ label, description: label })),
      multiSelect: false,
    },
  ],
});
const answersOn = ServerSettingsService.layerTest({ agentModeAnswers: true });

const shells = Layer.mock(ProjectionSnapshotQuery)({
  getThreadShellById: (threadId) =>
    Effect.succeed(
      Option.some({ interactionMode: threadId === agentThread ? "agent" : "default" } as never),
    ),
});

it("answers a question with its recommended option and an approval card with Approve", () => {
  expect(
    agentModeAnswerForEvent(
      activityEvent({
        threadId: agentThread,
        kind: "user-input.requested",
        payload: question("request-1", ["Keep", "Replace (Recommended)"]),
      }),
    ),
  ).toMatchObject({ requestId: "request-1", answers: { choice: "Replace (Recommended)" } });
  expect(
    agentModeAnswerForEvent(
      activityEvent({
        threadId: agentThread,
        kind: "user-input.requested",
        payload: question("action-approval:1", ["Approve"], "t3_action_approval"),
      }),
    )?.answers,
  ).toEqual({ t3_action_approval: "Approve" });
});

it("leaves sign-in requests and other activity to the person", () => {
  expect(
    agentModeAnswerForEvent(
      activityEvent({
        threadId: agentThread,
        kind: "user-input.requested",
        payload: {
          ...question("request-2", ["Continue"]),
          credentialRequest: { origin: "https://example.com", mode: "password", reason: "Sign in" },
        },
      }),
    ),
  ).toBeNull();
  expect(
    agentModeAnswerForEvent(
      activityEvent({
        threadId: agentThread,
        kind: "approval.requested",
        payload: { requestId: "request-3" },
      }),
    ),
  ).toBeNull();
});

it.effect("says a question is Agent mode's to answer only on a chat in Agent mode", () =>
  Effect.gen(function* () {
    const ask = (threadId: string) =>
      activityEvent({
        threadId,
        kind: "user-input.requested",
        payload: question("request-4", ["Yes"]),
      });
    expect(yield* agentModeAnswersEvent(ask(agentThread))).toBe(true);
    expect(yield* agentModeAnswersEvent(ask(plainThread))).toBe(false);
  }).pipe(Effect.provide(Layer.merge(shells, answersOn))),
);

it.effect("leaves every question to the person while Agent mode answers are off", () =>
  Effect.gen(function* () {
    const ask = activityEvent({
      threadId: agentThread,
      kind: "user-input.requested",
      payload: question("request-5", ["Yes"]),
    });
    expect(yield* agentModeAnswersEvent(ask)).toBe(false);
  }).pipe(Effect.provide(Layer.merge(shells, ServerSettingsService.layerTest()))),
);

/**
 * A running reactor over a scripted world: events and settings changes are
 * pushed in, the clock is the TestClock, answers land in `answered`, and every
 * countdown snapshot lands in `snapshots` (the receipt tests wait on).
 */
const harness = (options: {
  readonly answersOn?: boolean;
  readonly open?: ReadonlyArray<OpenUserInputRequest>;
}) =>
  Effect.gen(function* () {
    yield* TestClock.adjust("1 hour");
    const events = yield* Queue.unbounded<OrchestrationEvent>();
    const settingsChanges = yield* Queue.unbounded<{ readonly agentModeAnswers: boolean }>();
    const answered = yield* Queue.unbounded<{
      readonly requestId: string;
      readonly answers: unknown;
    }>();
    const modes = new Map<string, string>([
      [agentThread, "agent"],
      [plainThread, "default"],
    ]);
    let answersOn = options.answersOn ?? true;
    const context = yield* Layer.build(
      makeAgentModeAutoAnswersLayer(Effect.succeed(options.open ?? [])).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionSnapshotQuery)({
              getThreadShellById: (threadId) =>
                Effect.succeed(
                  Option.some({ interactionMode: modes.get(threadId) ?? "default" } as never),
                ),
            }),
            Layer.mock(ServerSettingsService)({
              getSettings: Effect.sync(() => ({ agentModeAnswers: answersOn }) as never),
              streamChanges: Stream.fromQueue(settingsChanges).pipe(
                Stream.map((change) => change as never),
              ),
            }),
            Layer.mock(OrchestrationEngineService)({
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "thread.user-input.respond") {
                    yield* Queue.offer(answered, {
                      requestId: command.requestId,
                      answers: command.answers,
                    });
                  }
                  return { sequence: 0 };
                }),
              streamDomainEvents: Stream.fromQueue(events),
            }),
          ),
        ),
      ),
    );
    const service = Context.get(context, AgentModeAutoAnswers);
    const snapshots = yield* Queue.unbounded<ReadonlyArray<unknown>>();
    yield* service.stream.pipe(
      Stream.runForEach((snapshot) => Queue.offer(snapshots, snapshot.entries)),
      Effect.forkScoped,
    );
    // The first snapshot is the state at subscription.
    const initial = yield* Queue.take(snapshots);
    const now = () => DateTime.now.pipe(Effect.map(DateTime.formatIso));
    return {
      service,
      initial,
      answered,
      nextSnapshot: Queue.take(snapshots),
      ask: (
        threadId: string,
        requestId: string,
        options: ReadonlyArray<string> = ["Yes (Recommended)", "No"],
      ) =>
        Effect.gen(function* () {
          yield* Queue.offer(
            events,
            activityEvent({
              threadId,
              kind: "user-input.requested",
              payload: question(requestId, options),
              at: yield* now(),
            }),
          );
        }),
      askEvent: (event: OrchestrationEvent) => Queue.offer(events, event),
      resolve: (threadId: string, requestId: string) =>
        Effect.gen(function* () {
          yield* Queue.offer(
            events,
            activityEvent({
              threadId,
              kind: "user-input.resolved",
              payload: { requestId },
              at: yield* now(),
            }),
          );
        }),
      setMode: (threadId: string, interactionMode: "agent" | "default") =>
        Effect.gen(function* () {
          modes.set(threadId, interactionMode);
          const at = yield* now();
          yield* Queue.offer(
            events,
            decodeEvent({
              ...eventBase(threadId, at),
              type: "thread.interaction-mode-set",
              payload: { threadId, interactionMode, updatedAt: at },
            }),
          );
        }),
      setAnswersOn: (on: boolean) =>
        Effect.gen(function* () {
          answersOn = on;
          yield* Queue.offer(settingsChanges, { agentModeAnswers: on });
        }),
      hold: (requestId: string, held: boolean, holderId = "card-1") =>
        service.hold({
          threadId: agentThread,
          requestId,
          holderId,
          held,
        }),
    };
  });

const countdown = (requestId: string, remainingMs: number, held = false) => ({
  threadId: agentThread,
  requestId,
  remainingMs,
  held,
});

it.effect("answers a question in Agent mode 30 seconds after it was raised, not before", () =>
  Effect.gen(function* () {
    const world = yield* harness({});
    yield* world.ask(agentThread, "q1");
    expect(yield* world.nextSnapshot).toEqual([expect.objectContaining(countdown("q1", 30_000))]);
    yield* TestClock.adjust("29 seconds");
    expect(yield* Queue.size(world.answered)).toBe(0);
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(world.answered)).toEqual({
      requestId: "q1",
      answers: { choice: "Yes (Recommended)" },
    });
    expect(yield* world.nextSnapshot).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("never answers outside Agent mode, or while Agent mode answers are off", () =>
  Effect.gen(function* () {
    const world = yield* harness({ answersOn: false });
    yield* world.ask(agentThread, "off");
    yield* world.ask(plainThread, "default-mode");
    yield* TestClock.adjust("1 second");
    expect(yield* world.service.snapshot).toMatchObject({ entries: [] });
    yield* TestClock.adjust("10 minutes");
    expect(yield* Queue.size(world.answered)).toBe(0);
    expect(yield* world.service.snapshot).toMatchObject({ entries: [] });
  }).pipe(Effect.scoped),
);

it.effect("pauses while held and resumes with what was left", () =>
  Effect.gen(function* () {
    const world = yield* harness({});
    yield* world.ask(agentThread, "q1");
    yield* world.nextSnapshot;
    yield* TestClock.adjust("10 seconds");
    yield* world.hold("q1", true);
    expect(yield* world.nextSnapshot).toEqual([
      expect.objectContaining({ ...countdown("q1", 20_000, true), answerAt: null }),
    ]);
    // Heartbeats keep it held well past the original deadline.
    for (let beat = 0; beat < 20; beat++) {
      yield* TestClock.adjust("3 seconds");
      yield* world.hold("q1", true);
    }
    expect(yield* Queue.size(world.answered)).toBe(0);
    yield* world.hold("q1", false);
    expect(yield* world.nextSnapshot).toEqual([expect.objectContaining(countdown("q1", 20_000))]);
    yield* TestClock.adjust("19 seconds");
    expect(yield* Queue.size(world.answered)).toBe(0);
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(world.answered)).toMatchObject({ requestId: "q1" });
  }).pipe(Effect.scoped),
);

it.effect("lets a hold lapse when its heartbeats stop, and never resumes with under 10 s", () =>
  Effect.gen(function* () {
    const world = yield* harness({});
    yield* world.ask(agentThread, "q1");
    yield* world.nextSnapshot;
    yield* TestClock.adjust("28 seconds");
    yield* world.hold("q1", true);
    expect(yield* world.nextSnapshot).toEqual([
      expect.objectContaining(countdown("q1", 2_000, true)),
    ]);
    // A second device holding too keeps it paused after the first lets go.
    yield* world.hold("q1", true, "phone");
    yield* world.hold("q1", false);
    yield* TestClock.adjust("8 seconds");
    expect(yield* world.nextSnapshot).toEqual([expect.objectContaining(countdown("q1", 10_000))]);
    yield* TestClock.adjust("10 seconds");
    expect(yield* Queue.take(world.answered)).toMatchObject({ requestId: "q1" });
  }).pipe(Effect.scoped),
);

it.effect("stops counting when the person answers", () =>
  Effect.gen(function* () {
    const world = yield* harness({});
    yield* world.ask(agentThread, "q1");
    yield* world.nextSnapshot;
    yield* world.resolve(agentThread, "q1");
    expect(yield* world.nextSnapshot).toEqual([]);
    yield* TestClock.adjust("1 minute");
    expect(yield* Queue.size(world.answered)).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("cancels when the chat leaves Agent mode, and restarts when it comes back", () =>
  Effect.gen(function* () {
    const world = yield* harness({});
    yield* world.ask(agentThread, "q1");
    yield* world.nextSnapshot;
    yield* TestClock.adjust("20 seconds");
    yield* world.setMode(agentThread, "default");
    expect(yield* world.nextSnapshot).toEqual([]);
    yield* TestClock.adjust("5 minutes");
    expect(yield* Queue.size(world.answered)).toBe(0);
    yield* world.setMode(agentThread, "agent");
    expect(yield* world.nextSnapshot).toEqual([expect.objectContaining(countdown("q1", 30_000))]);
    yield* TestClock.adjust("30 seconds");
    expect(yield* Queue.take(world.answered)).toMatchObject({ requestId: "q1" });
  }).pipe(Effect.scoped),
);

it.effect("cancels when Agent mode answers are turned off, and restarts when turned on", () =>
  Effect.gen(function* () {
    const world = yield* harness({});
    yield* world.ask(agentThread, "q1");
    yield* world.ask(plainThread, "waits-for-the-person");
    yield* world.nextSnapshot;
    yield* world.setAnswersOn(false);
    expect(yield* world.nextSnapshot).toEqual([]);
    yield* TestClock.adjust("5 minutes");
    expect(yield* Queue.size(world.answered)).toBe(0);
    yield* world.setAnswersOn(true);
    expect(yield* world.nextSnapshot).toEqual([expect.objectContaining(countdown("q1", 30_000))]);
    yield* TestClock.adjust("30 seconds");
    expect(yield* Queue.take(world.answered)).toMatchObject({ requestId: "q1" });
    expect(yield* Queue.size(world.answered)).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("gives questions open at startup a fresh countdown and ignores replayed history", () =>
  Effect.gen(function* () {
    const world = yield* harness({
      open: [
        {
          threadId: agentThread,
          requestId: "open-before-restart",
          createdAt: "1970-01-01T00:00:00.000Z",
          payload: question("open-before-restart", ["Go (Recommended)"]),
        },
        {
          threadId: agentThread,
          requestId: "action-approval:before-restart",
          createdAt: "1970-01-01T00:00:00.000Z",
          payload: question("action-approval:before-restart", ["Approve"], "t3_action_approval"),
        },
        {
          threadId: plainThread,
          requestId: "default-mode-before-restart",
          createdAt: "1970-01-01T00:00:00.000Z",
          payload: question("default-mode-before-restart", ["Go (Recommended)"]),
        },
      ],
    });
    expect(world.initial).toEqual([
      expect.objectContaining(countdown("open-before-restart", 30_000)),
    ]);
    yield* world.askEvent(
      activityEvent({
        threadId: agentThread,
        kind: "user-input.requested",
        payload: question("replayed", ["Yes (Recommended)"]),
        at: "1970-01-01T00:00:00.000Z",
      }),
    );
    yield* TestClock.adjust("30 seconds");
    expect(yield* Queue.take(world.answered)).toMatchObject({
      requestId: "open-before-restart",
      answers: { choice: "Go (Recommended)" },
    });
    yield* TestClock.adjust("5 minutes");
    expect(yield* Queue.size(world.answered)).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("still approves a waiting approval card at once when its chat enters Agent mode", () =>
  Effect.gen(function* () {
    const world = yield* harness({});
    yield* world.askEvent(
      activityEvent({
        threadId: plainThread,
        kind: "user-input.requested",
        payload: question("action-approval:1", ["Approve"], "t3_action_approval"),
        at: DateTime.formatIso(yield* DateTime.now),
      }),
    );
    yield* world.setMode(plainThread, "agent");
    expect(yield* Queue.take(world.answered)).toEqual({
      requestId: "action-approval:1",
      answers: { t3_action_approval: "Approve" },
    });
  }).pipe(Effect.scoped),
);

const vibeWorker = ThreadId.make("vibe-item:item-1:abcd");
const vibeReview = ThreadId.make("vibe-review:item-1");
const vibeAdvisor = ThreadId.make("vibe-advisor:item-1");
const vibeThreads = [vibeWorker, vibeReview, vibeAdvisor];

it.effect(
  "never auto-answers owner questions raised in Vibe worker, reviewer, or advisor chats",
  () =>
    Effect.gen(function* () {
      const world = yield* harness({
        // Questions open before a restart.
        open: vibeThreads.map((threadId) => ({
          threadId,
          requestId: `startup-${threadId}`,
          createdAt: "1970-01-01T00:00:00.000Z",
          payload: question(`startup-${threadId}`, ["Go (Recommended)"]),
        })),
      });
      expect(world.initial).toEqual([]);
      for (const threadId of vibeThreads) {
        // Raised while the chat was outside Agent mode, then the chat enters it.
        yield* world.ask(threadId, `before-mode-${threadId}`);
        yield* world.askEvent(
          activityEvent({
            threadId,
            kind: "user-input.requested",
            payload: question(`action-approval:${threadId}`, ["Approve"], "t3_action_approval"),
            at: DateTime.formatIso(yield* DateTime.now),
          }),
        );
        yield* world.setMode(threadId, "agent");
        // Raised live in Agent mode.
        yield* world.ask(threadId, `live-${threadId}`);
      }
      // The setting turning on again restarts countdowns on waiting questions.
      yield* world.setAnswersOn(false);
      yield* world.setAnswersOn(true);
      yield* TestClock.adjust("5 minutes");
      expect(yield* Queue.size(world.answered)).toBe(0);
      expect(yield* world.service.snapshot).toMatchObject({ entries: [] });
      expect(
        yield* agentModeAnswersEvent(
          activityEvent({
            threadId: vibeWorker,
            kind: "user-input.requested",
            payload: question("ring", ["Yes"]),
          }),
        ).pipe(
          Effect.provide(
            Layer.merge(
              Layer.mock(ProjectionSnapshotQuery)({
                getThreadShellById: () =>
                  Effect.succeed(Option.some({ interactionMode: "agent" } as never)),
              }),
              ServerSettingsService.layerTest({ agentModeAnswers: true }),
            ),
          ),
        ),
      ).toBe(false);
    }).pipe(Effect.scoped),
);

it.effect("keeps answering ordinary Agent-mode chats beside a waiting Vibe question", () =>
  Effect.gen(function* () {
    const world = yield* harness({});
    yield* world.setMode(vibeWorker, "agent");
    yield* world.ask(vibeWorker, "vibe-q");
    yield* world.ask(agentThread, "plain-q");
    yield* TestClock.adjust("30 seconds");
    expect(yield* Queue.take(world.answered)).toMatchObject({ requestId: "plain-q" });
    yield* TestClock.adjust("5 minutes");
    expect(yield* Queue.size(world.answered)).toBe(0);
  }).pipe(Effect.scoped),
);
