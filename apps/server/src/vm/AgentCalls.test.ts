import { assert, it } from "@effect/vitest";
import {
  AGENT_CALL_HEARTBEAT_SECONDS,
  AGENT_CALL_LEASE_SECONDS,
  AGENT_CALL_RING_SECONDS,
  AgentCallId,
  DEFAULT_SERVER_SETTINGS,
  ThreadId,
  VmAgentBlockerId,
  VmAgentId,
  VmId,
  type VmAgent,
  type AgentCallRequestTarget,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { BackgroundPolicy } from "../background/BackgroundPolicy.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ORCHESTRATOR_CALLER_ID, isOrchestratorCaller } from "@t3tools/shared/orchestratorCaller";
import {
  AGENT_CALL_AUTOMATIC_COOLDOWN_MS,
  AGENT_CALL_ENDED_RETENTION_MS,
  AGENT_CALL_OUTGOING_RING_SECONDS,
  describeClientDevice,
  make,
} from "./AgentCalls.ts";

const vmAgentId = VmAgentId.make("agent-scout");
const otherAgentId = VmAgentId.make("agent-other");
const iso = "2026-10-28T12:00:00.000Z";
const agentFor = (id: VmAgentId): VmAgent => ({
  vmAgentId: id,
  name: "Scout",
  handle: id,
  purpose: "Watch the dashboards",
  vmId: VmId.make(`vm-${id}`),
  threadId: ThreadId.make(`thread-${id}`),
  status: "running",
  controlMode: "agent",
  icon: null,
  guestIp: null,
  lastError: null,
  createdAt: iso,
  updatedAt: iso,
});

function fixture(
  options: {
    readonly agentCalls?: boolean;
    readonly key?: boolean;
    readonly orchestratorVoice?: string;
    readonly focusedThread?: ThreadId;
  } = {},
) {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    orchestrator: {
      ...DEFAULT_SERVER_SETTINGS.orchestrator,
      agentCalls: options.agentCalls ?? true,
      ...(options.orchestratorVoice === undefined ? {} : { voice: options.orchestratorVoice }),
    },
  };
  return Layer.mergeAll(
    Layer.mock(ServerSettingsService)({ getSettings: Effect.succeed(settings) }),
    Layer.mock(BackgroundPolicy)({
      focusedThread: (ids) => Effect.succeed(ids.find((id) => id === options.focusedThread)),
    }),
    Layer.mock(ServerSecretStore)({
      get: (name) =>
        Effect.succeed(
          (options.key ?? true) && name === "orchestrator-openai-api-key"
            ? Option.some(new TextEncoder().encode("sk-fixture"))
            : Option.none(),
        ),
    }),
    Layer.mock(VmAgentStore)({
      getById: (id) =>
        Effect.succeed(isOrchestratorCaller(id) ? Option.none() : Option.some(agentFor(id))),
    }),
  );
}

it.effect(
  "keeps automatic calls in chat and offers explicit calls above the focused composer",
  () =>
    withCalls({ focusedThread: ThreadId.make(`thread-${vmAgentId}`) }, (calls) =>
      Effect.gen(function* () {
        const automatic = yield* calls.ring({
          vmAgentId,
          reason: "question",
          topic: "Which draft should I use?",
          key: "automatic",
        });
        assert.deepEqual(automatic, { status: "in-chat" });
        assert.isEmpty((yield* calls.snapshot).calls);
        const explicit = yield* calls.ring({
          vmAgentId,
          reason: "request",
          topic: "Which draft should I use?",
          key: "explicit",
        });
        assert(explicit.status === "ringing");
        assert.strictEqual(explicit.call.composerThreadId, agentFor(vmAgentId).threadId);
        const other = yield* calls.ring({
          vmAgentId: otherAgentId,
          reason: "blocker",
          topic: "Choose an account",
          key: "other",
        });
        assert(other.status === "ringing");
        assert.isUndefined(other.call.composerThreadId);
      }),
    ),
);

const withCalls = <A, E>(
  options: Parameters<typeof fixture>[0],
  body: (calls: Effect.Success<typeof make>) => Effect.Effect<A, E>,
) => make.pipe(Effect.flatMap(body), Effect.provide(fixture(options)), Effect.scoped);

const statusOf = (calls: Effect.Success<typeof make>, callId: string) =>
  calls.snapshot.pipe(
    Effect.map((snapshot) => snapshot.calls.find((call) => call.callId === callId)?.status),
  );

it.effect("the first device to answer takes the call; a second learns where it was answered", () =>
  withCalls({}, (calls) =>
    Effect.gen(function* () {
      const requestTarget: AgentCallRequestTarget = {
        kind: "blocker",
        threadId: ThreadId.make("thread-1"),
        blockerId: VmAgentBlockerId.make("one"),
        title: "Sign in to Google",
      };
      const rung = yield* calls.ring({
        vmAgentId,
        reason: "blocker",
        topic: "Sign in to Google",
        key: "blocker:one",
        requestTarget,
      });
      assert.strictEqual(rung.status, "ringing");
      if (rung.status !== "ringing") return;
      assert.strictEqual(rung.call.direction, "incoming");
      assert.strictEqual(rung.call.topic, "Sign in to Google");
      assert.isNotNull(rung.call.expiresAt);
      assert.deepStrictEqual((yield* calls.snapshot).calls[0]?.requestTarget, requestTarget);

      const [first, second] = yield* Effect.all(
        [
          Effect.result(calls.claim(rung.call.callId, "Sol's iPhone")),
          Effect.result(calls.claim(rung.call.callId, "Office Mac")),
        ],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(first._tag, "Success");
      assert.strictEqual(second._tag, "Failure");
      if (first._tag === "Success") {
        assert.strictEqual(first.success.status, "active");
        assert.strictEqual(first.success.answeredBy, "Sol's iPhone");
        assert.isNull(first.success.expiresAt);
      }
      if (second._tag === "Failure")
        assert.strictEqual(second.failure.detail, "Answered on Sol's iPhone");

      // An open call blocks a second ring for the same agent.
      const busy = yield* calls.ring({
        vmAgentId,
        reason: "request",
        topic: null,
        key: "request:two",
      });
      assert.strictEqual(busy.status, "busy");

      yield* calls.end(rung.call.callId);
      yield* calls.end(rung.call.callId);
      yield* calls.decline(rung.call.callId);
      assert.strictEqual(yield* statusOf(calls, rung.call.callId), "ended");
      const ended = yield* Effect.flip(calls.claim(rung.call.callId, "Office Mac"));
      assert.strictEqual(ended.detail, "This call has ended.");
    }),
  ),
);

it.effect("an unanswered ring is missed when the ring window closes", () =>
  withCalls({}, (calls) =>
    Effect.gen(function* () {
      const rung = yield* calls.ring({
        vmAgentId,
        reason: "question",
        topic: "Which account?",
        key: "input:thread:request",
      });
      if (rung.status !== "ringing") return assert.fail(rung.status);
      yield* TestClock.adjust(`${AGENT_CALL_RING_SECONDS - 1} seconds`);
      assert.strictEqual(yield* statusOf(calls, rung.call.callId), "ringing");
      yield* TestClock.adjust("1 second");
      const missed = (yield* calls.get(rung.call.callId)).pipe(Option.getOrUndefined);
      assert.strictEqual(missed?.status, "missed");
      assert.isNotNull(missed?.endedAt);
      assert.isNull(missed?.expiresAt);
      // Too late to answer.
      assert.strictEqual(
        (yield* Effect.flip(calls.claim(rung.call.callId, "Office Mac"))).detail,
        "This call was missed.",
      );
    }),
  ),
);

it.effect("an outgoing call that never opens voice fails, and ended calls prune later", () =>
  withCalls({}, (calls) =>
    Effect.gen(function* () {
      const placed = yield* calls.place({ vmAgentId, deviceLabel: "Office Mac" });
      assert.strictEqual(placed.direction, "outgoing");
      assert.strictEqual(placed.reason, "user");
      assert.strictEqual(placed.answeredBy, "Office Mac");
      assert.strictEqual(
        (yield* Effect.flip(calls.place({ vmAgentId, deviceLabel: "Office Mac" }))).detail,
        "You're already on a call with Scout.",
      );
      yield* TestClock.adjust(`${AGENT_CALL_OUTGOING_RING_SECONDS} seconds`);
      assert.strictEqual(yield* statusOf(calls, placed.callId), "failed");
      yield* TestClock.adjust(`${AGENT_CALL_ENDED_RETENTION_MS} millis`);
      assert.deepStrictEqual((yield* calls.snapshot).calls, []);
    }),
  ),
);

it.effect("an answered call ends when its device stops renewing the lease", () =>
  withCalls({}, (calls) =>
    Effect.gen(function* () {
      const placed = yield* calls.place({ vmAgentId, deviceLabel: "Office Mac" });
      // Only an active call has a lease.
      assert.isFalse(yield* calls.renew(placed.callId));
      yield* calls.claim(placed.callId, "Office Mac");
      // Heartbeats keep it going well past one lease.
      for (let beat = 0; beat < 4; beat++) {
        yield* TestClock.adjust(`${AGENT_CALL_HEARTBEAT_SECONDS} seconds`);
        assert.isTrue(yield* calls.renew(placed.callId));
      }
      assert.strictEqual(yield* statusOf(calls, placed.callId), "active");
      // The device goes away: the call ends once the last renewal lapses.
      yield* TestClock.adjust(`${AGENT_CALL_LEASE_SECONDS - 1} seconds`);
      assert.strictEqual(yield* statusOf(calls, placed.callId), "active");
      yield* TestClock.adjust("1 second");
      const ended = Option.getOrUndefined(yield* calls.get(placed.callId));
      assert.strictEqual(ended?.status, "ended");
      assert.isNotNull(ended?.endedAt);
      assert.isFalse(yield* calls.renew(placed.callId));
    }),
  ),
);

it.effect("automatic rings honour a per-agent cooldown and ring each trigger once", () =>
  withCalls({}, (calls) =>
    Effect.gen(function* () {
      const first = yield* calls.ring({
        vmAgentId,
        reason: "blocker",
        topic: null,
        key: "blocker:one",
      });
      if (first.status !== "ringing") return assert.fail(first.status);
      yield* calls.decline(first.call.callId);
      yield* calls.decline(first.call.callId);
      assert.strictEqual(yield* statusOf(calls, first.call.callId), "declined");

      const tooSoon = yield* calls.ring({
        vmAgentId,
        reason: "approval",
        topic: null,
        key: "approval:thread:two",
      });
      assert.strictEqual(tooSoon.status, "cooldown");
      // Another agent has its own cooldown.
      const other = yield* calls.ring({
        vmAgentId: otherAgentId,
        reason: "approval",
        topic: null,
        key: "approval:thread:three",
      });
      assert.strictEqual(other.status, "ringing");

      yield* TestClock.adjust(`${AGENT_CALL_AUTOMATIC_COOLDOWN_MS} millis`);
      const repeat = yield* calls.ring({
        vmAgentId,
        reason: "blocker",
        topic: null,
        key: "blocker:one",
      });
      assert.strictEqual(repeat.status, "duplicate");
      const later = yield* calls.ring({
        vmAgentId,
        reason: "approval",
        topic: null,
        key: "approval:thread:two",
      });
      assert.strictEqual(later.status, "ringing");
    }),
  ),
);

it.effect("call_user skips the cooldown but is capped per hour", () =>
  withCalls({}, (calls) =>
    Effect.gen(function* () {
      for (let index = 0; index < 3; index++) {
        const rung = yield* calls.ring({
          vmAgentId,
          reason: "request",
          topic: "Quick question",
          key: `request:${index}`,
        });
        if (rung.status !== "ringing") return assert.fail(rung.status);
        yield* calls.decline(rung.call.callId);
      }
      const capped = yield* calls.ring({
        vmAgentId,
        reason: "request",
        topic: null,
        key: "request:3",
      });
      assert.strictEqual(capped.status, "rate-limited");
      yield* TestClock.adjust("1 hour");
      const allowed = yield* calls.ring({
        vmAgentId,
        reason: "request",
        topic: null,
        key: "request:4",
      });
      assert.strictEqual(allowed.status, "ringing");
    }),
  ),
);

it.effect("the orchestrator rings as itself, carrying its voice, with no agent behind it", () =>
  withCalls({ orchestratorVoice: "marin" }, (calls) =>
    Effect.gen(function* () {
      const rung = yield* calls.ring({
        vmAgentId: ORCHESTRATOR_CALLER_ID,
        reason: "request",
        topic: "The release build finished",
        key: "orchestrator-request:1",
      });
      if (rung.status !== "ringing") return assert.fail(rung.status);
      assert.strictEqual(rung.call.vmAgentId, ORCHESTRATOR_CALLER_ID);
      assert.strictEqual(rung.call.callerVoice, "marin");
      const agentRing = yield* calls.ring({
        vmAgentId,
        reason: "request",
        topic: null,
        key: "request:agent",
      });
      if (agentRing.status !== "ringing") return assert.fail(agentRing.status);
      assert.strictEqual(agentRing.call.callerVoice, undefined);
    }),
  ),
);

it.effect("a resolved trigger ends its ringing call but never an answered one", () =>
  withCalls({}, (calls) =>
    Effect.gen(function* () {
      const rung = yield* calls.ring({
        vmAgentId,
        reason: "blocker",
        topic: null,
        key: "blocker:one",
      });
      if (rung.status !== "ringing") return assert.fail(rung.status);
      yield* calls.cancelByKey("blocker:one");
      assert.strictEqual(yield* statusOf(calls, rung.call.callId), "ended");

      const answered = yield* calls.ring({
        vmAgentId: otherAgentId,
        reason: "blocker",
        topic: null,
        key: "blocker:two",
      });
      if (answered.status !== "ringing") return assert.fail(answered.status);
      yield* calls.claim(answered.call.callId, "Office Mac");
      yield* calls.cancelByKey("blocker:two");
      assert.strictEqual(yield* statusOf(calls, answered.call.callId), "active");
      yield* calls.fail(answered.call.callId);
      assert.strictEqual(yield* statusOf(calls, answered.call.callId), "failed");
    }),
  ),
);

it.effect("a cancel only ends a call that is still ringing", () =>
  withCalls({}, (calls) =>
    Effect.gen(function* () {
      const ringing = yield* calls.place({ vmAgentId, deviceLabel: "Sol's iPhone" });
      yield* calls.end(ringing.callId, { ifRinging: true });
      assert.strictEqual(yield* statusOf(calls, ringing.callId), "ended");

      // Answered on another device: a device that never connected leaves it alone.
      const answered = yield* calls.place({ vmAgentId, deviceLabel: "Sol's iPhone" });
      yield* calls.claim(answered.callId, "Office Mac");
      yield* calls.end(answered.callId, { ifRinging: true });
      assert.strictEqual(yield* statusOf(calls, answered.callId), "active");
      yield* calls.end(answered.callId);
      assert.strictEqual(yield* statusOf(calls, answered.callId), "ended");
    }),
  ),
);

it.effect("deleting an agent ends its ringing and active calls, not other agents'", () =>
  withCalls({}, (calls) =>
    Effect.gen(function* () {
      const active = yield* calls.place({ vmAgentId, deviceLabel: "Office Mac" });
      yield* calls.claim(active.callId, "Office Mac");
      const other = yield* calls.ring({
        vmAgentId: otherAgentId,
        reason: "blocker",
        topic: null,
        key: "blocker:other",
      });
      if (other.status !== "ringing") return assert.fail(other.status);
      yield* calls.endForAgent(vmAgentId);
      assert.strictEqual(yield* statusOf(calls, active.callId), "ended");
      assert.strictEqual(yield* statusOf(calls, other.call.callId), "ringing");

      yield* calls.endForAgent(otherAgentId);
      assert.strictEqual(yield* statusOf(calls, other.call.callId), "ended");
    }),
  ),
);

it.effect("nothing rings with calls turned off or without an OpenAI key", () =>
  Effect.gen(function* () {
    const ring = { vmAgentId, reason: "blocker" as const, topic: null, key: "blocker:one" };
    const off = yield* withCalls({ agentCalls: false }, (calls) => calls.ring(ring));
    assert.strictEqual(off.status, "disabled");
    const keyless = yield* withCalls({ key: false }, (calls) =>
      Effect.gen(function* () {
        const outcome = yield* calls.ring(ring);
        const placed = yield* Effect.flip(calls.place({ vmAgentId, deviceLabel: "Office Mac" }));
        return { outcome, placed };
      }),
    );
    assert.strictEqual(keyless.outcome.status, "disabled");
    assert.include(keyless.placed.detail, "OpenAI key");
  }),
);

it("names devices by label, then browser and OS, then kind", () => {
  assert.strictEqual(
    describeClientDevice({ label: "Sol's iPhone", deviceType: "mobile" }),
    "Sol's iPhone",
  );
  assert.strictEqual(
    describeClientDevice({ browser: "Safari", os: "iOS", deviceType: "mobile" }),
    "Safari on iOS",
  );
  assert.strictEqual(describeClientDevice({ deviceType: "tablet" }), "a tablet");
  assert.strictEqual(describeClientDevice(undefined), "another device");
});

const participant = (index: number) => ({
  threadId: ThreadId.make(`thread-chat-${index}`),
  title: `Chat ${index}`,
  vmAgentId: null,
});

it.effect("chats join an active call up to the limit, once each, and leave idempotently", () =>
  withCalls({}, (calls) =>
    Effect.gen(function* () {
      const placed = yield* calls.place({ vmAgentId, deviceLabel: "Office Mac" });
      assert.deepStrictEqual(placed.participants, []);
      assert.strictEqual(
        (yield* Effect.flip(calls.addParticipant(placed.callId, participant(1)))).detail,
        "Answer the call before adding anyone.",
      );
      yield* calls.claim(placed.callId, "Office Mac");

      const added = yield* calls.addParticipant(placed.callId, participant(1));
      assert.deepStrictEqual(added.participants, [participant(1)]);
      // Every device sees who is on the call.
      const snapshot = (yield* calls.snapshot).calls.find((call) => call.callId === placed.callId);
      assert.deepStrictEqual(snapshot?.participants, [participant(1)]);
      assert.strictEqual(
        (yield* Effect.flip(calls.addParticipant(placed.callId, participant(1)))).detail,
        "Chat 1 is already on the call.",
      );
      // The agent called is on the call already.
      assert.strictEqual(
        (yield* Effect.flip(
          calls.addParticipant(placed.callId, {
            threadId: ThreadId.make(`thread-${vmAgentId}`),
            title: "Scout",
            vmAgentId,
          }),
        )).detail,
        "You're already talking to Scout.",
      );
      for (const index of [2, 3, 4]) yield* calls.addParticipant(placed.callId, participant(index));
      assert.strictEqual(
        (yield* Effect.flip(calls.addParticipant(placed.callId, participant(5)))).detail,
        "A call can have at most 4 others on it.",
      );

      const removed = yield* calls.removeParticipant(placed.callId, participant(2).threadId);
      assert.deepStrictEqual(
        removed.participants?.map((entry) => entry.title),
        ["Chat 1", "Chat 3", "Chat 4"],
      );
      const again = yield* calls.removeParticipant(placed.callId, participant(2).threadId);
      assert.deepStrictEqual(again.participants, removed.participants);
      assert.strictEqual(
        (yield* Effect.flip(
          calls.removeParticipant(AgentCallId.make("gone"), participant(1).threadId),
        )).detail,
        "This call has ended.",
      );

      // Adding someone keeps the call's lease: it still ends when its device goes away.
      yield* TestClock.adjust(`${AGENT_CALL_LEASE_SECONDS} seconds`);
      assert.strictEqual(yield* statusOf(calls, placed.callId), "ended");
      assert.strictEqual(
        (yield* Effect.flip(calls.addParticipant(placed.callId, participant(5)))).detail,
        "This call has ended.",
      );
    }),
  ),
);

it.effect("a call carries the whole reason only when its topic had to be cut short", () =>
  withCalls({}, (calls) =>
    Effect.gen(function* () {
      const detail = "Sign in to Google — " + "the reCAPTCHA keeps failing. ".repeat(40);
      const long = yield* calls.ring({
        vmAgentId,
        reason: "blocker",
        topic: detail.slice(0, 500),
        context: detail,
        key: "blocker:long",
      });
      if (long.status !== "ringing") return assert.fail(long.status);
      assert.strictEqual(long.call.topic?.length, 500);
      assert.strictEqual(long.call.context, detail.trim());

      const short = yield* calls.ring({
        vmAgentId: otherAgentId,
        reason: "request",
        topic: "The build finished",
        context: "The build finished",
        key: "request:short",
      });
      if (short.status !== "ringing") return assert.fail(short.status);
      assert.strictEqual(short.call.context, undefined);
    }),
  ),
);
