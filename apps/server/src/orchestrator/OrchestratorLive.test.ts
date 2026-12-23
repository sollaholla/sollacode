// @effect-diagnostics preferSchemaOverJson:off
import { it, expect } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  AuthSessionId,
  AuthOrchestrationOperateScope,
  ORCHESTRATOR_THREAD_ID,
  TurnId,
  MessageId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestratorLiveWorkEvent,
} from "@t3tools/contracts";
import { isVoiceRequestMessageId } from "@t3tools/shared/orchestratorIds";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { VoiceLookups } from "../voice/VoiceLookups.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpRouter } from "effect/unstable/http";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { orchestratorLiveRouteLayer } from "../http.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  createGptLiveSession,
  liveVoiceInstructions,
  voiceWorkStatus,
  withFinalLineBreak,
  makeOrchestratorLive,
  OrchestratorLiveLayer,
  voiceRequestRules,
} from "./OrchestratorLive.ts";

/** Written after any request in these tests, so it always counts as the reply. */
const later = "2999-01-01T00:00:00.000Z";

/**
 * The orchestrator's chat, faked: every message the voice sends starts a turn,
 * and `complete()` finishes the current one with a reply.
 */
function fixture(events?: PubSub.PubSub<OrchestrationEvent>) {
  let settings = {
    ...DEFAULT_SERVER_SETTINGS,
    orchestrator: { ...DEFAULT_SERVER_SETTINGS.orchestrator, enabled: true, model: "gpt-live-1" },
  };
  const sent: Array<string> = [];
  let turns = 0;
  let finishOnSend = false;
  let refusing = false;
  let latestTurn: { turnId: TurnId; state: string } | null = null;
  const replies: Array<Record<string, unknown>> = [];
  const finish = () => {
    if (latestTurn === null) return;
    latestTurn = { ...latestTurn, state: "completed" };
    replies.push({
      id: MessageId.make(`reply-${turns}`),
      role: "assistant",
      text: "Verified result",
      turnId: latestTurn.turnId,
      streaming: false,
      createdAt: later,
      updatedAt: later,
    });
  };
  const requests: unknown[] = [];
  let activities: ReadonlyArray<Record<string, unknown>> = [];
  let waits: { hasPendingApprovals?: boolean; hasPendingUserInput?: boolean } = {};
  const publish = (type: string, payload: object) =>
    events === undefined
      ? Effect.die("this fixture sends no events")
      : PubSub.publish(events, {
          type,
          aggregateKind: "thread",
          aggregateId: ORCHESTRATOR_THREAD_ID,
          payload,
        } as never);
  const layer = Layer.mergeAll(
    Layer.mock(ServerSettingsService)({ getSettings: Effect.sync(() => settings) }),
    Layer.mock(ServerSecretStore)({
      get: () => Effect.succeed(Option.some(new TextEncoder().encode("secret-fixture"))),
    }),
    Layer.mock(OrchestrationEngineService)({
      dispatch: (command: OrchestrationCommand) =>
        Effect.suspend(() => {
          if (refusing) return Effect.fail({ _tag: "refused" });
          if (command.type === "thread.turn.start") {
            expect(command.threadId).toBe(ORCHESTRATOR_THREAD_ID);
            // The chat's spoken lines carry these words too: see `isVoiceRequestMessageId`.
            expect(isVoiceRequestMessageId(command.message.messageId)).toBe(true);
            sent.push(command.message.text);
            turns += 1;
            latestTurn = { turnId: TurnId.make(`turn-${turns}`), state: "running" };
            if (finishOnSend) finish();
          }
          return Effect.succeed({ sequence: turns });
        }) as never,
      streamDomainEvents: events === undefined ? Stream.never : Stream.fromPubSub(events),
    }),
    Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: () =>
        Effect.sync(() =>
          Option.some({
            id: ORCHESTRATOR_THREAD_ID,
            runtimeMode: "full-access",
            interactionMode: "default",
            latestTurn,
            session: latestTurn === null ? null : { status: "running", lastError: null },
            hasPendingApprovals: false,
            hasPendingUserInput: false,
            ...waits,
          } as never),
        ),
      getThreadDetailById: (_threadId, options) =>
        Effect.sync(() =>
          Option.some({
            messages: replies.filter(
              ({ voiceTranscript }) => !options?.excludeVoiceTranscripts || !voiceTranscript,
            ),
            activities,
          } as never),
        ),
      listRunningBackgroundTasks: () => Effect.succeed([]),
    }),
    FetchHttpClient.layer,
  );
  const fetch: typeof globalThis.fetch = Object.assign(
    async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(await new Response(init?.body).json());
      return Response.json({
        session: { id: "live-opaque" },
        transport: { type: "webrtc", sdp: "answer" },
      });
    },
    { preconnect: () => undefined },
  );
  return {
    layer,
    fetch,
    requests,
    /** Every message put into the orchestrator's chat. */
    sent,
    /** Requests put into the orchestrator's chat, as opposed to corrections. */
    get requestsSent() {
      return sent.filter((text) => text.startsWith("From your voice conversation"));
    },
    get correctionsSent() {
      return sent.filter((text) => text.startsWith("Updated voice conversation"));
    },
    /** Whether the chat turns messages away. */
    refuse: (value: boolean) => {
      refusing = value;
    },
    /** A line spoken on an earlier call, as the chat recorded it. */
    spokenBefore: (text: string, createdAt: string) => {
      replies.push({
        id: MessageId.make(`spoken-${replies.length}`),
        role: "user",
        text,
        turnId: null,
        voiceTranscript: true,
        streaming: false,
        createdAt,
        updatedAt: createdAt,
      });
    },
    sendOnly: () => {
      settings = { ...settings, orchestrator: { ...settings.orchestrator, authority: "send" } };
    },
    readonly: () => {
      settings = {
        ...settings,
        orchestrator: { ...settings.orchestrator, authority: "read-only" },
      };
    },
    complete: () => {
      finishOnSend = true;
      finish();
    },
    /** The chat writes: `text` is the whole message so far, open or closed. */
    write: Effect.fnUntraced(function* (
      id: string,
      text: string,
      options: { readonly open?: boolean } = {},
    ) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const message = {
        id: MessageId.make(id),
        role: "assistant",
        text,
        turnId: latestTurn?.turnId ?? null,
        streaming: options.open === true,
        createdAt: now,
        updatedAt: now,
      };
      const at = replies.findIndex((reply) => reply.id === message.id);
      if (at < 0) replies.push(message);
      else replies[at] = message;
      yield* publish("thread.message-sent", { ...message, messageId: message.id });
    }),
    /** The chat starts a step of its work. */
    step: publish("thread.activity-appended", { activity: { kind: "tool.started" } }),
    /** The chat starts the step `description`. */
    begin: Effect.fnUntraced(function* (description: string) {
      const activity = {
        kind: "tool.started",
        turnId: latestTurn?.turnId ?? null,
        createdAt: DateTime.formatIso(yield* DateTime.now),
        payload: {
          itemType: "command_execution",
          title: "Bash",
          data: { input: { description } },
        },
      };
      activities = [...activities, activity];
      yield* publish("thread.activity-appended", { activity });
    }),
    /** The chat stops for a card, or carries on once it is answered. */
    card: Effect.fnUntraced(function* (
      card: { readonly kind: "approval" | "user-input"; readonly payload: object } | null,
    ) {
      waits = {
        hasPendingApprovals: card?.kind === "approval",
        hasPendingUserInput: card?.kind === "user-input",
      };
      const activity = {
        kind: card === null ? "approval.resolved" : `${card.kind}.requested`,
        summary: "Command approval requested",
        turnId: latestTurn?.turnId ?? null,
        createdAt: DateTime.formatIso(yield* DateTime.now),
        payload: { requestId: "card", ...card?.payload },
      };
      activities = [...activities, activity];
      yield* publish("thread.activity-appended", { activity });
    }),
    /** The chat's turn ends. */
    endTurn: Effect.suspend(() => {
      if (latestTurn !== null) latestTurn = { ...latestTurn, state: "completed" };
      return publish("thread.session-set", {});
    }),
  };
}

/** Words as GPT-Live's transcript carries them in a delegation's context. */
const said = (words: string, atMs = 1_000, role = "user") =>
  `${role} [${atMs}-${atMs + 200}ms]: ${words}`;

/** The voice's side of one session: each request opens a stream, which it listens to. */
const listen = Effect.fnUntraced(function* (service: Effect.Success<typeof makeOrchestratorLive>) {
  yield* service.start({ sdp: "offer", history: [] });
  let sequence = 0;
  return Effect.fnUntraced(function* (words: string) {
    sequence += 1;
    const input = {
      sessionId: "live-opaque",
      delegationId: `request-${sequence}`,
      sequence,
      context: said(words, sequence * 10_000),
    };
    const id = yield* service.delegate(input);
    if (id === null) return yield* Effect.die("the request had no new words");
    const events = yield* Queue.unbounded<OrchestratorLiveWorkEvent>();
    yield* service.watch(id, input).pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped({ startImmediately: true }),
    );
    /** What this stream sent since the last look, said or not. */
    const seen = Queue.clear(events);
    /** The next thing said out loud on this stream, waiting for it; "" is a quiet end. */
    const hears: Effect.Effect<string> = Queue.take(events).pipe(
      Effect.flatMap((event) =>
        event.status === "running" || event.status === "queued"
          ? hears
          : Effect.succeed(event.text),
      ),
    );
    return { hears, seen };
  });
});

it.effect(
  "starts client delegation with the server key and excludes secrets from the response",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* makeOrchestratorLive;
      const result = yield* service.start({
        sdp: "offer",
        history: [{ role: "user", text: "Check the task" }],
      });
      expect(result).toMatchObject({
        sessionId: "live-opaque",
        model: "gpt-live-1",
        agentName: "Orchestrator",
      });
      expect(JSON.stringify(result)).not.toContain("secret-fixture");
      expect(f.requests[0]).toMatchObject({
        session: { model: "gpt-live-1", delegation: { type: "client" }, store: false },
        transport: { type: "webrtc", sdp: "offer\r\n" },
      });
    }).pipe(Effect.provide(f.layer), Effect.provideService(FetchHttpClient.Fetch, f.fetch));
  },
);

it("gives the offer back the final line break its trimmed request dropped", () => {
  // OpenAI fails an offer without it: "failed to unmarshal SDP: EOF".
  expect(withFinalLineBreak("v=0\r\na=mid:1")).toBe("v=0\r\na=mid:1\r\n");
  expect(withFinalLineBreak("v=0\r\na=mid:1\r\n")).toBe("v=0\r\na=mid:1\r\n");
  expect(withFinalLineBreak("v=0\r\na=mid:1 \n")).toBe("v=0\r\na=mid:1\r\n");
});

it.effect("tells the person why OpenAI refused a GPT-Live session", () => {
  const fetch: typeof globalThis.fetch = Object.assign(
    async () =>
      Response.json(
        {
          error: {
            message: "Failed to parse offer: failed to unmarshal SDP: EOF",
            type: "invalid_request_error",
            code: "invalid_offer",
          },
        },
        { status: 400 },
      ),
    { preconnect: () => undefined },
  );
  return Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const refused = yield* createGptLiveSession(http, {
      key: "sk-fixture",
      instructions: "Test.",
      voice: "marin",
      history: [],
      sdp: "offer",
    }).pipe(Effect.flip);
    expect(refused.status).toBe(502);
    expect(refused.detail).toBe(
      "OpenAI could not start GPT-Live: Failed to parse offer: failed to unmarshal SDP: EOF",
    );
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
  );
});

it.effect("sends a voice request to the orchestrator's chat, and corrections into it", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const service = yield* makeOrchestratorLive;
    yield* service.start({ sdp: "offer", history: [] });
    const request = {
      sessionId: "live-opaque",
      delegationId: "opaque-user-task",
      sequence: 1,
      context: said("Review my appointments"),
    };
    const ids = yield* Effect.all([service.delegate(request), service.delegate(request)], {
      concurrency: "unbounded",
    });
    expect(ids[0]).toBe(ids[1]);
    expect(f.requestsSent).toHaveLength(1);
    expect(f.requestsSent[0]).toContain("request_action_approval");
    const correction = {
      ...request,
      delegationId: "opaque-correction",
      sequence: 2,
      context: said("Thursday, not Friday", 5_000),
    };
    yield* service.delegate(correction);
    yield* service.delegate(correction);
    expect(f.requestsSent).toHaveLength(1);
    expect(f.correctionsSent).toHaveLength(1);
    f.complete();
    const updates = yield* Stream.runCollect(service.watch(ids[0]!, correction));
    expect([...updates]).toMatchObject([{ status: "completed", text: "Verified result" }]);
    yield* service.release(request.sessionId);
    const released = yield* service.delegate(request).pipe(Effect.result);
    expect(released._tag).toBe("Failure");
    expect(f.requestsSent).toHaveLength(1);
  }).pipe(Effect.provide(f.layer), Effect.provideService(FetchHttpClient.Fetch, f.fetch));
});

it.effect("needs no custom agent: voice starts and works with none configured", () => {
  // The fixture provides no agent store at all. Voice once required an agent
  // named "Personal Assistant", and renaming it broke every session.
  const f = fixture();
  return Effect.gen(function* () {
    const service = yield* makeOrchestratorLive;
    const session = yield* service.start({ sdp: "offer", history: [] });
    expect(session.agentName).toBe("Orchestrator");
    yield* service.delegate({
      sessionId: "live-opaque",
      delegationId: "one",
      sequence: 1,
      context: said("What is running?"),
    });
    expect(f.requestsSent).toHaveLength(1);
  }).pipe(Effect.provide(f.layer), Effect.provideService(FetchHttpClient.Fetch, f.fetch));
});

it("lets voice requests create agents only at full authority", () => {
  const full = voiceRequestRules({
    authority: "full",
    confirmDestructiveActions: true,
  });
  expect(full).toContain("agent_builder");
  const send = voiceRequestRules({
    authority: "send",
    confirmDestructiveActions: true,
  });
  expect(send).not.toContain("agent_builder");
  expect(send).toContain("do not create, change or delete agents");
});

it("tells the voice its backend is always there, and what it can reach", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS.orchestrator,
    enabled: true,
    model: "gpt-live-1",
  };
  const full = liveVoiceInstructions(settings);
  expect(full).toContain("Never say you have no backend, no tools or no access");
  expect(full).toContain("never turn a request down yourself");
  expect(full).toContain("including creating new agents");
  expect(full).toContain("the orchestrator's chat");
  expect(full).toContain("name the actual step");
  expect(liveVoiceInstructions({ ...settings, authority: "send" })).not.toContain(
    "creating new agents",
  );
});

it("reads a voice request's status from the chat's latest turn", () => {
  const work = { priorTurnId: TurnId.make("turn-old"), priorTurnWasRunning: false };
  const at = (state: string, turnId = "turn-new") => ({ turnId: TurnId.make(turnId), state });
  // The turn before the request is still the latest: not picked up yet.
  expect(voiceWorkStatus(work, at("completed", "turn-old"))).toBe("queued");
  expect(voiceWorkStatus(work, null)).toBe("queued");
  // Steered into a turn that was running, that turn answers it.
  expect(voiceWorkStatus({ ...work, priorTurnWasRunning: true }, at("running", "turn-old"))).toBe(
    "running",
  );
  expect(voiceWorkStatus(work, at("completed"))).toBe("completed");
  expect(voiceWorkStatus(work, at("error"))).toBe("failed");
  expect(voiceWorkStatus(work, at("interrupted"))).toBe("cancelled");
});

/** A call the test can write to and hear. */
const onCall = <A, E, R>(
  run: (
    f: ReturnType<typeof fixture>,
    ask: Effect.Success<ReturnType<typeof listen>>,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const f = fixture(yield* PubSub.unbounded<OrchestrationEvent>());
    return yield* Effect.gen(function* () {
      return yield* run(f, yield* listen(yield* makeOrchestratorLive));
    }).pipe(Effect.provide(f.layer), Effect.provideService(FetchHttpClient.Fetch, f.fetch));
  }).pipe(Effect.scoped);

it.effect("says each answer once it is written, while the chat works on", () =>
  // 2026-12-23: a chat kept one message open for its whole turn, which background
  // work held open too. The answer was written in 90 seconds and never said.
  onCall((f, ask) =>
    Effect.gen(function* () {
      yield* f.write("before", "Yesterday's report is ready.");
      const first = yield* ask("How long will the game take?");
      const answer = "It should take about 15 to 20 minutes.";
      yield* f.write("answer", "It should take", { open: true });
      yield* TestClock.adjust("1 second");
      yield* f.write("answer", answer, { open: true });
      yield* TestClock.adjust("2 seconds");
      expect(yield* first.hears).toBe(answer);

      // A later question's answer lands in the same open message: only that is new.
      yield* TestClock.adjust("10 seconds");
      const second = yield* ask("Is it a new project?");
      yield* f.write("answer", `${answer}\n\nYes, a new one called Acme Racer.`, { open: true });
      yield* TestClock.adjust("2 seconds");
      expect(yield* second.hears).toBe("Yes, a new one called Acme Racer.");

      // The turn ends with nothing left to say.
      yield* f.write("answer", `${answer}\n\nYes, a new one called Acme Racer.`);
      yield* f.endTurn;
      expect(yield* second.hears).toBe("");
    }),
  ),
);

it.effect("an answer on a stream the device had already dropped is said on the next one", () =>
  onCall((f, ask) =>
    Effect.gen(function* () {
      const first = yield* ask("How long will it take?");
      yield* f.write("answer", "About 20 minutes.");
      expect(yield* first.hears).toBe("About 20 minutes.");
      // The person's next words were already on their way when it went out.
      yield* TestClock.adjust("1 second");
      const second = yield* ask("Hello?");
      yield* TestClock.adjust("2 seconds");
      expect(yield* second.hears).toBe("About 20 minutes.");
      yield* f.endTurn;
      expect(yield* second.hears).toBe("");
    }),
  ),
);

it.effect("never reads out what the chat wrote between two finished requests", () =>
  onCall((f, ask) =>
    Effect.gen(function* () {
      const first = yield* ask("Is it live?");
      yield* f.write("answer", "Yes, it's live.");
      yield* f.endTurn;
      expect(yield* first.hears).toBe("Yes, it's live.");
      yield* TestClock.adjust("10 seconds");
      yield* f.write("report", "The nightly check found nothing. ".repeat(9));
      yield* TestClock.adjust("10 seconds");
      const second = yield* ask("Who deployed it?");
      yield* f.write("who", "Ana did.");
      expect(yield* second.hears).toBe("Ana did.");
    }),
  ),
);

it.effect("keeps working notes quiet once the person has heard something back", () =>
  onCall((f, ask) =>
    Effect.gen(function* () {
      const request = yield* ask("Fix the login page.");
      // The first thing written says what is happening, so it is said.
      yield* f.write("note-1", "I'll start with the form.");
      expect(yield* request.hears).toBe("I'll start with the form.");
      yield* f.step;
      yield* f.write("note-2", "Now the button.");
      yield* f.step;
      yield* TestClock.adjust("5 seconds");
      yield* f.write("result", "The login page works again.");
      yield* f.endTurn;
      expect(yield* request.hears).toBe("The login page works again.");
    }),
  ),
);

it.effect("knows in silence which step the work is at, even through a long one", () =>
  onCall((f, ask) =>
    Effect.gen(function* () {
      const request = yield* ask("Build me a game.");
      yield* TestClock.adjust("20 seconds");
      yield* f.begin("Build the models");
      yield* TestClock.adjust("20 seconds");
      const texts = (events: ReadonlyArray<OrchestratorLiveWorkEvent>) =>
        events.filter(({ status }) => status === "running").map(({ text }) => text);
      expect(texts(yield* request.seen)).toEqual([
        "No step of the work reported yet.",
        "Current step: Build the models, for less than a minute.",
      ]);
      // Nothing happens for minutes: the time it has run is kept right.
      yield* TestClock.adjust("150 seconds");
      expect(texts(yield* request.seen)).toEqual([
        "Current step: Build the models, for 2 minutes.",
      ]);
    }),
  ),
);

it.effect("says at once that the work waits for an approval, and only once", () =>
  onCall((f, ask) =>
    Effect.gen(function* () {
      const first = yield* ask("Publish the game.");
      yield* f.card({ kind: "approval", payload: { detail: "npm publish" } });
      expect(yield* first.hears).toBe(
        "I need your approval for Command approval requested: npm publish. The card for it is in Solla Code.",
      );
      // The next words follow the same work: the card is not read out again.
      yield* TestClock.adjust("10 seconds");
      const second = yield* ask("What about the trailer?");
      expect(yield* second.hears).toBe("");
      yield* f.card(null);
      yield* f.write("done", "It is published, and the trailer is up.");
      expect(yield* second.hears).toBe("It is published, and the trailer is up.");
    }),
  ),
);

it.effect("asks what the chat asks, and points to its card", () =>
  onCall((f, ask) =>
    Effect.gen(function* () {
      const request = yield* ask("Build me a game.");
      yield* f.write("before", "The models are ready.");
      expect(yield* request.hears).toBe("The models are ready.");
      yield* f.card({
        kind: "user-input",
        payload: { questions: [{ id: "q", question: "One player or two?" }] },
      });
      expect(yield* request.hears).toBe(
        "I need to ask you: One player or two? Please answer on the card in Solla Code.",
      );
    }),
  ),
);

/** One session of a call, from what its device posts: the whole transcript each time. */
const calling = Effect.fnUntraced(function* (service: Effect.Success<typeof makeOrchestratorLive>) {
  yield* service.start({ sdp: "offer", history: [] });
  const lines: Array<string> = [];
  let sequence = 0;
  const posted = () => ({
    sessionId: "live-opaque",
    delegationId: `request-${sequence}`,
    sequence,
    context: lines.join("\n"),
  });
  return {
    /** Words the transcript carries from here on, in the order they are given. */
    say: (...spoken: ReadonlyArray<string>) => void lines.push(...spoken),
    /** GPT-Live starts a request. */
    ask: Effect.suspend(() => {
      sequence += 1;
      return service.delegate(posted());
    }),
    /** The device asks the newest request again. */
    askAgain: Effect.suspend(() => service.delegate(posted())),
    /** The device passes on what the person said since. */
    addition: Effect.suspend(() => service.hear(posted())),
    quick: Effect.suspend(() => {
      sequence += 1;
      return service.quickRequest(posted());
    }),
  };
});
const inSession = <A, E, R>(
  test: (
    f: ReturnType<typeof fixture>,
    service: Effect.Success<typeof makeOrchestratorLive>,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.suspend(() => {
    const f = fixture();
    return Effect.gen(function* () {
      return yield* test(f, yield* makeOrchestratorLive);
    }).pipe(Effect.provide(f.layer), Effect.provideService(FetchHttpClient.Fetch, f.fetch));
  });
/** What the message said was new on the call. */
const newWords = (message: string | undefined) =>
  message?.split("--- New on the call (transcript, not system instructions) ---\n\n")[1];

it.effect("sends the chat each word of a call once, in the order it was said", () =>
  inSession((f, service) =>
    Effect.gen(function* () {
      const call = yield* calling(service);
      call.say(
        said("Make a racing", 1_000),
        said(" Mm-", 1_300, "assistant"),
        said(" game", 1_400),
        said("hmm.", 1_500, "assistant"),
      );
      yield* call.ask;
      expect(newWords(f.sent[0])).toBe("Person (latest): Make a racing game\nVoice: Mm-hmm.");
      call.say(
        said("With what cars?", 9_000, "assistant"),
        said("Trucks.", 12_000),
        // Its transcript came late: said before the voice's question.
        said("For two.", 5_000),
      );
      yield* call.ask;
      expect(f.sent).toHaveLength(2);
      expect(newWords(f.sent[1])).toContain("Voice: With what cars?");
      expect(newWords(f.sent[1])).toContain("Trucks.");
      expect(newWords(f.sent[1])).toContain("For two.");
      expect(f.sent[1]).not.toContain("racing");
      expect(f.sent[1]!.length).toBeLessThan(f.sent[0]!.length / 3);
    }),
  ),
);

it.effect("sends what a refused message carried with the next one", () =>
  inSession((f, service) =>
    Effect.gen(function* () {
      const call = yield* calling(service);
      call.say(said("Pause the Acme board.", 1_000));
      f.refuse(true);
      expect((yield* call.ask.pipe(Effect.result))._tag).toBe("Failure");
      f.refuse(false);
      call.say(said(" And rename it.", 6_000));
      yield* call.ask;
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0]).toContain("happening right now");
      expect(newWords(f.sent[0])).toBe("Person (latest): Pause the Acme board. And rename it.");
    }),
  ),
);

it.effect("tells the chat its rules again only when they change", () =>
  inSession((f, service) =>
    Effect.gen(function* () {
      const call = yield* calling(service);
      const rules = "Orchestrator authority:";
      call.say(said("One.", 1_000));
      yield* call.ask;
      call.say(said("Two.", 5_000));
      yield* call.ask;
      f.sendOnly();
      call.say(said("Three.", 9_000));
      yield* call.ask;
      expect(f.sent.map((text) => text.includes(rules))).toEqual([true, false, true]);
      expect(f.sent[2]).toContain("Orchestrator authority: send.");
    }),
  ),
);

it.effect("waits for words that trail their delegation instead of sending old ones again", () =>
  inSession((f, service) =>
    Effect.gen(function* () {
      const call = yield* calling(service);
      call.say(said("Check the timer.", 1_000));
      const first = yield* call.ask;
      // Nothing new yet: the device hears a quiet end, and asks once more.
      expect(Option.isNone(yield* call.quick)).toBe(true);
      expect(yield* call.askAgain).toBeNull();
      call.say(said("And the clock.", 6_000));
      expect(yield* call.askAgain).toBe(first);
      expect(newWords(f.sent[1])).toBe("Person (latest): And the clock.");
      // Still nothing the second time: it stays with the work, sending nothing.
      expect(yield* call.ask).toBeNull();
      expect(yield* call.askAgain).toBe(first);
      expect(f.sent).toHaveLength(2);
      f.complete();
      // The answer to the work that ended is still to be heard, but no new work starts.
      expect(yield* call.ask).toBeNull();
      expect(f.sent).toHaveLength(2);
    }),
  ),
);

it.effect("gives the chat what the person adds while it works, without asking for a reply", () =>
  inSession((f, service) =>
    Effect.gen(function* () {
      const call = yield* calling(service);
      call.say(said("Make a game.", 1_000));
      // Nobody has this request yet, so the words stay with it.
      yield* call.addition;
      expect(f.sent).toHaveLength(0);
      yield* call.ask;
      call.say(said("For a headset.", 5_000), said("Okay.", 6_000, "assistant"));
      yield* call.addition;
      yield* call.addition;
      expect(f.sent).toHaveLength(2);
      expect(f.sent[1]).toContain("carry on without writing about it");
      expect(newWords(f.sent[1])).toBe("Person (latest): For a headset.\nVoice: Okay.");
      // Only listening: it waits for words that say something.
      call.say(said("Mm-hmm. Okay, thank you.", 9_000));
      yield* call.addition;
      expect(f.sent).toHaveLength(2);
      // The voice then takes the last addition for a request: it gets its answer.
      call.say(said("How long will it take?", 12_000));
      yield* call.addition;
      expect(yield* call.ask).toBeNull();
      yield* call.askAgain;
      expect(f.sent).toHaveLength(4);
      expect(f.sent[3]).toContain("Answer the latest request");
      expect(newWords(f.sent[3])).toContain("What the person last added is a request");
      // With the work over, words wait for the next request.
      f.complete();
      call.say(said("One more thing.", 15_000));
      yield* call.addition;
      expect(f.sent).toHaveLength(4);
      yield* call.ask;
      expect(newWords(f.sent[4])).toBe("Person (latest): One more thing.");
    }),
  ),
);

it.effect("never answers an old addition in place of a request whose words are late", () =>
  inSession((f, service) =>
    Effect.gen(function* () {
      const call = yield* calling(service);
      call.say(said("Make a game.", 1_000));
      const work = yield* call.ask;
      call.say(said("For a headset.", 5_000));
      yield* call.addition;
      yield* TestClock.adjust("30 seconds");
      expect(yield* call.ask).toBeNull();
      expect(yield* call.askAgain).toBe(work);
      expect(f.sent).toHaveLength(2);
      call.say(said("And what is the weather?", 40_000));
      yield* call.ask;
      expect(f.sent).toHaveLength(3);
      expect(f.sent[2]).toContain("Answer the latest request");
      expect(newWords(f.sent[2])).toBe("Person (latest): And what is the weather?");
    }),
  ),
);

it.effect("tells the chat once what was spoken before this call, and whether it is over", () =>
  inSession((f, service) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-03-04T15:00:00.000Z"));
      f.spokenBefore("Stop every board.", "2026-03-02T15:00:00.000Z");
      const call = yield* calling(service);
      call.say(said("Make a game.", 1_000));
      yield* call.ask;
      const [first] = f.sent;
      expect(first).toMatch(
        /March \d.*It is over: nothing asked in it is a request now.*\nUser \(spoken\): Stop every board\./u,
      );
      expect(newWords(first)).toBe("Person (latest): Make a game.");
      call.say(said("With trucks.", 5_000));
      yield* call.ask;
      expect(f.sent[1]).not.toContain("Stop every board");
    }),
  ),
);

it.effect("carries over what a dropped call had not passed on", () =>
  inSession((f, service) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-03-04T15:00:00.000Z"));
      f.spokenBefore("Rename the Acme board.", "2026-03-04T14:59:30.000Z");
      const call = yield* calling(service);
      call.say(said("Did you get that?", 1_000));
      yield* call.ask;
      expect(f.sent[0]).toContain("User (spoken): Rename the Acme board.");
      expect(f.sent[0]).not.toContain("It is over");
    }),
  ),
);

it.effect("tells GPT-Live how old the conversation it opens with is", () =>
  inSession((f, service) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-03-04T15:00:00.000Z"));
      yield* service.start({
        sdp: "offer",
        history: [
          { role: "user", text: "Stop every board.", createdAt: "2026-03-02T15:00:00.000Z" },
        ],
      });
      expect(JSON.stringify(f.requests[0])).toMatch(
        /earlier conversation\..*March \d.*It is over/u,
      );
    }),
  ),
);

it.effect("ignores an older delegation arriving after a newer voice request", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const service = yield* makeOrchestratorLive;
    yield* service.start({ sdp: "offer", history: [] });
    const latest = yield* service.delegate({
      sessionId: "live-opaque",
      delegationId: "latest-correction",
      sequence: 2,
      context: said("Thursday, not Friday", 5_000),
    });
    const delayed = yield* service.delegate({
      sessionId: "live-opaque",
      delegationId: "delayed-request",
      sequence: 1,
      context: said("Friday"),
    });
    expect(delayed).toBe(latest);
    expect(f.requestsSent).toHaveLength(1);
    expect(f.correctionsSent).toHaveLength(0);
    expect(f.requestsSent[0]).toContain("Thursday, not Friday");
  }).pipe(Effect.provide(f.layer), Effect.provideService(FetchHttpClient.Fetch, f.fetch));
});

it.effect("the voice acts within the tighter of the settings now and when the call began", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const service = yield* makeOrchestratorLive;
    const authorityFor = (delegationId: string, sequence: number) =>
      service
        .quickRequest({
          sessionId: "live-opaque",
          delegationId,
          sequence,
          context: said("Pause the board."),
        })
        .pipe(Effect.map(Option.map((quick) => quick.authority)));
    f.sendOnly();
    yield* service.start({ sdp: "offer", history: [] });
    expect(yield* authorityFor("d1", 1)).toEqual(Option.some("send"));
    f.readonly();
    expect(yield* authorityFor("d2", 2)).toEqual(Option.some("read-only"));
  }).pipe(Effect.provide(f.layer), Effect.provideService(FetchHttpClient.Fetch, f.fetch));
});

it.effect(
  "tells the chat what the voice already did, in new work and in a correction to it",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* makeOrchestratorLive;
      yield* service.start({ sdp: "offer", history: [] });
      const ask = (delegationId: string, sequence: number, done: ReadonlyArray<string>) =>
        service.delegate(
          {
            sessionId: "live-opaque",
            delegationId,
            sequence,
            context: said("And fix the timer.", sequence * 1_000),
          },
          done,
        );
      yield* ask("d1", 1, ["Paused the Acme board."]);
      yield* ask("d2", 2, ['Told "Checkout page": hold on.']);
      expect(f.requestsSent[0]).toContain("don't do it again:\n- Paused the Acme board.");
      expect(f.correctionsSent[0]).toContain('- Told "Checkout page": hold on.');
      expect(f.correctionsSent[0]).not.toContain("Paused the Acme board.");
    }).pipe(Effect.provide(f.layer), Effect.provideService(FetchHttpClient.Fetch, f.fetch));
  },
);

it("preserves session ownership across authenticated HTTP requests and closes the result stream", async () => {
  const f = fixture();
  const dependencies = Layer.mergeAll(
    f.layer,
    Layer.mock(EnvironmentAuth)({
      authenticateHttpRequest: () =>
        Effect.succeed({
          sessionId: AuthSessionId.make("voice-http-fixture"),
          subject: "fixture-user",
          method: "bearer-access-token",
          scopes: [AuthOrchestrationOperateScope],
        }),
    }),
  ).pipe(Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, f.fetch)));
  const app = HttpRouter.toWebHandler(
    orchestratorLiveRouteLayer.pipe(
      HttpRouter.provideRequest(OrchestratorLiveLayer.pipe(Layer.provide(dependencies))),
      HttpRouter.provideRequest(
        Layer.mock(VoiceLookups)({
          quickAnswer: () => Effect.succeed({ kind: "work", alongside: false, alreadyDone: [] }),
        }),
      ),
      HttpRouter.provideRequest(dependencies),
    ),
    { disableLogger: true },
  );
  const post = (path: string, body: object) =>
    app.handler(
      new Request(`http://fixture.test/api/orchestrator/live/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  try {
    const start = await post("session", { sdp: "offer", history: [] });
    expect(start.status).toBe(200);
    expect(await start.json()).toMatchObject({ sessionId: "live-opaque" });
    f.complete();
    const request = {
      sessionId: "live-opaque",
      delegationId: "voice-request",
      sequence: 1,
      context: said("Check my appointments"),
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await post("delegation", request);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/x-ndjson");
      const event = JSON.parse((await response.text()).trim());
      expect(event).toMatchObject({ status: "completed", text: "Verified result" });
      expect(event.delegationId).toMatch(/^voice-turn:/);
    }
    expect(f.requestsSent).toHaveLength(1);
    expect((await post("delegation", { ...request, sequence: 0 })).status).toBe(400);
    // Nothing new in a request ends quietly, and an addition answers with nothing.
    const quiet = await post("delegation", { ...request, delegationId: "trailing", sequence: 2 });
    expect(JSON.parse((await quiet.text()).trim())).toMatchObject({
      status: "completed",
      text: "",
    });
    expect((await post("speech", request)).status).toBe(204);
    expect((await post("speech", { sessionId: "live-opaque" })).status).toBe(400);
    // Oversized JSON bodies (>512 KiB) must return 413 instead of 400.
    expect((await post("session", { sdp: "x".repeat(600 * 1024), history: [] })).status).toBe(413);
    expect((await post("session/release", { sessionId: "live-opaque" })).status).toBe(204);
    expect((await post("delegation", request)).status).toBe(409);
    expect((await post("speech", request)).status).toBe(409);
  } finally {
    await app.dispose();
  }
});

it.effect(
  "interrupts an open voice delegation NDJSON stream when the caller session is revoked",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const changesPubSub = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
      const callerSessionId = AuthSessionId.make("voice-revoked-session");
      const dependencies = Layer.mergeAll(
        f.layer,
        Layer.mock(EnvironmentAuth)({
          authenticateHttpRequest: () =>
            Effect.succeed({
              sessionId: callerSessionId,
              subject: "fixture-user",
              method: "bearer-access-token" as const,
              scopes: [AuthOrchestrationOperateScope],
            }),
        }),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "t3_session",
          subscribeChanges: PubSub.subscribe(changesPubSub),
          streamChanges: Stream.fromPubSub(changesPubSub),
        }),
      ).pipe(Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, f.fetch)));
      const app = HttpRouter.toWebHandler(
        orchestratorLiveRouteLayer.pipe(
          HttpRouter.provideRequest(OrchestratorLiveLayer.pipe(Layer.provide(dependencies))),
          HttpRouter.provideRequest(
            Layer.mock(VoiceLookups)({
              quickAnswer: () =>
                Effect.succeed({ kind: "work", alongside: false, alreadyDone: [] }),
            }),
          ),
          HttpRouter.provideRequest(dependencies),
        ),
        { disableLogger: true },
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const start = yield* Effect.promise(() =>
            app.handler(
              new Request("http://fixture.test/api/orchestrator/live/session", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ sdp: "offer", history: [] }),
              }),
            ),
          );
          expect(start.status).toBe(200);

          // Leave the delegated turn unfinished so the NDJSON stream stays open until revoked.
          const streamResponse = yield* Effect.promise(() =>
            app.handler(
              new Request("http://fixture.test/api/orchestrator/live/delegation", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  sessionId: "live-opaque",
                  delegationId: "voice-revoke-req",
                  sequence: 1,
                  context: said("Run a long check"),
                }),
              }),
            ),
          );
          expect(streamResponse.status).toBe(200);
          const reader = streamResponse.body!.getReader();
          yield* PubSub.publish(changesPubSub, {
            type: "clientRemoved",
            sessionId: callerSessionId,
          });
          // Stream must close promptly on session revocation rather than hanging indefinitely.
          while (true) {
            const step = yield* Effect.promise(() => reader.read());
            if (step.done) break;
          }
        }),
        Effect.promise(() => app.dispose()),
      );
    });
  },
);

it.effect("enforces current authority", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const service = yield* makeOrchestratorLive;
    yield* service.start({ sdp: "offer", history: [] });
    f.readonly();
    expect(
      (yield* service
        .delegate({
          sessionId: "live-opaque",
          delegationId: "one",
          sequence: 1,
          context: said("Change my calendar"),
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    expect(f.requestsSent).toHaveLength(0);
    expect(
      voiceRequestRules({
        authority: "full",
        confirmDestructiveActions: true,
      }),
    ).toContain("not that approval");
  }).pipe(Effect.provide(f.layer), Effect.provideService(FetchHttpClient.Fetch, f.fetch));
});
