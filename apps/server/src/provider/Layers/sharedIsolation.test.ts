// @effect-diagnostics preferSchemaOverJson:off - Prompts and events are searched as plain text.
import { ThreadId, type TurnId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { publishSharedThreadObservation } from "../sharedConversationRegistry.ts";
import {
  makeSharedConversationHarness,
  type SharedEnvelope,
} from "../testUtils/sharedConversationHarness.ts";

/** Repeatable choices, so a failing run can be replayed from its seed. */
const makeChooser = (seed: number) => {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
};

const owners = (value: unknown) => new Set(JSON.stringify(value).match(/mark-\w+/gu) ?? []);

interface SimulatedChat {
  readonly id: ThreadId;
  readonly mark: string;
  readonly past: Array<TurnId>;
  active: TurnId | undefined;
  goal: string;
  steering: string | undefined;
  receipt: string | undefined;
}

const ACTIONS = [
  "send",
  "send",
  "send",
  "steer",
  "steer",
  "update",
  "final",
  "stale reply",
  "crossed reply",
  "stop",
  "compact",
  "receipt",
  "late receipt",
  "result",
  "end turn",
  "end turn",
  "refuse",
  "usage limit",
  "wait",
  "wait",
  "exit",
] as const;

/**
 * Runs chats against one shared conversation in a random order. Everything a chat owns carries
 * its own mark, and every prompt and event is searched for anybody else's.
 */
const simulate = Effect.fn("simulateSharedChats")(function* (seed: number) {
  const h = yield* makeSharedConversationHarness({ instanceId: `isolation-${seed}` });
  const choose = makeChooser(seed);
  const chats = Array.from(
    { length: 5 },
    (_, index): SimulatedChat => ({
      id: ThreadId.make(`sim-${seed}-${index}`),
      mark: `mark-${seed}x${index}`,
      past: [],
      active: undefined,
      goal: "",
      steering: undefined,
      receipt: undefined,
    }),
  );
  const byId = new Map<string, SimulatedChat>(chats.map((entry) => [entry.id, entry]));
  /** Requests whose record the provider lost, until a prompt it accepts restores it. */
  const owed = new Set<TurnId>();
  const seen = { prompts: 0, events: 0, restored: 0, held: 0 };
  let refusedPrompt = -1;
  let step = 0;

  const refresh = Effect.gen(function* () {
    const sessions = yield* h.adapter.listSessions();
    for (const entry of chats) {
      const active = sessions.find(({ threadId }) => threadId === entry.id)?.activeTurnId;
      if (entry.active && entry.active !== active) entry.past.push(entry.active);
      entry.active = active;
    }
  });

  const checkPrompt = (prompt: SharedEnvelope, index: number, listed: ReadonlySet<string>) => {
    const where = `seed ${seed}, step ${step}, prompt ${index}`;
    if (prompt.type === "request" || prompt.type === "followUp" || prompt.type === "cancel") {
      const mark = byId.get(prompt.chatId ?? "")?.mark;
      for (const owner of owners(prompt)) assert.equal(owner, mark, where);
    }
    const { pending = [], activeRecords = [], activeContext, ...rest } = prompt;
    if (prompt.type !== "request" && prompt.type !== "followUp") {
      assert.deepEqual([...owners(rest)], [], where);
    }
    const records = activeContext ? [activeContext, ...activeRecords] : activeRecords;
    for (const part of [...pending, ...records]) {
      const mark = byId.get(part.chatId)?.mark;
      // A refused request never became active, but its own prompt may name it.
      assert.isTrue(
        listed.has(part.requestId) || part.requestId === prompt.requestId,
        `${where}: ${part.requestId} is not active`,
      );
      for (const owner of owners(part)) assert.equal(owner, mark, where);
    }
    // A receipt of a request that ended may only show up as an earlier one.
    for (const { receipts = [] } of records) {
      assert.isFalse(
        receipts.some(({ receiptId }) => receiptId.startsWith("stray")),
        where,
      );
    }
    if (index === refusedPrompt) return;
    for (const { chatId, requestId } of [...pending, ...records]) {
      const entry = byId.get(chatId)!;
      if (requestId !== entry.active || !owed.delete(entry.active)) continue;
      const record = records.find((candidate) => candidate.requestId === requestId);
      assert.include(record?.originalIntent, entry.goal, where);
      assert.equal(record?.workingDirectory, `/work/${entry.mark}`, where);
      if (entry.steering) {
        // A follow-up's own text is in the prompt already, so its record leaves it out.
        const newest = [...(record?.latestSteering ?? []), prompt.message];
        assert.isTrue(
          newest.some((steering) => steering?.includes(entry.steering!)),
          where,
        );
      }
      if (entry.receipt) {
        assert.isTrue(
          record?.receipts?.some(({ receiptId }) => receiptId === entry.receipt),
          where,
        );
      }
      seen.restored += 1;
    }
  };

  for (step = 0; step < 160; step += 1) {
    const action = ACTIONS[choose(ACTIONS.length)]!;
    const entry = chats[choose(chats.length)]!;
    const other = chats[choose(chats.length)]!;
    const text = `${entry.mark} says ${step}`;
    const listed = new Set<string>(chats.flatMap(({ active }) => active ?? []));
    const promptsBefore = h.prompts.length;

    if (action === "send" && !entry.active) {
      if (!(yield* h.adapter.hasSession(entry.id))) {
        yield* h.start(entry.id, `/work/${entry.mark}`);
      }
      const goal = `Work on item ${step} for ${entry.mark}`;
      const sent = yield* h.send(entry.id, goal).pipe(Effect.option);
      if (sent._tag === "Some") {
        listed.add(sent.value.turnId);
        Object.assign(entry, { goal, steering: undefined, receipt: undefined });
        // Taken in while a usage limit lasts. The prompt that ends the wait has to deliver it.
        if (h.prompts.length === promptsBefore) {
          owed.add(sent.value.turnId);
          seen.held += 1;
        }
      }
    } else if (action === "steer" && entry.active) {
      const steering = `Also handle ${step} for ${entry.mark}`;
      const sent = yield* h.send(entry.id, steering).pipe(Effect.option);
      // A refused follow-up stays in the record: the person did say it.
      entry.steering = steering;
      if (sent._tag === "None" || h.prompts.length === promptsBefore) owed.add(entry.active);
    } else if ((action === "update" || action === "final") && entry.active) {
      yield* h.reply(entry.id, entry.active, action, text);
    } else if (action === "stale reply" && entry.past.length) {
      yield* h.reply(entry.id, entry.past.at(-1)!, "final", `stray ${text}`);
    } else if (action === "crossed reply" && other !== entry && other.active) {
      yield* h.reply(entry.id, other.active, "final", `stray ${text}`);
    } else if (action === "stop" && entry.active) {
      yield* h.adapter.interruptTurn(entry.id, entry.active);
    } else if (action === "compact" && h.hostId() && chats.some(({ active }) => active)) {
      yield* h.emitHostEvent("thread.state.changed", { state: "compacted" });
      for (const { active } of chats) if (active) owed.add(active);
    } else if (action === "receipt" && entry.active) {
      entry.receipt = `receipt-${step}-${entry.mark}`;
      publishSharedThreadObservation(entry.id, {
        kind: "tool.receipt",
        toolName: "send_message",
        receiptKind: "recorded_submission",
        receiptId: entry.receipt,
        summary: `Sent for ${entry.mark}`,
        requestId: entry.active,
      });
    } else if (action === "late receipt" && entry.past.length) {
      publishSharedThreadObservation(entry.id, {
        kind: "tool.receipt",
        toolName: "send_message",
        receiptKind: "recorded_submission",
        receiptId: `stray-receipt-${step}`,
        summary: `Sent late for ${entry.mark}`,
        requestId: entry.past.at(-1)!,
      });
    } else if (action === "result" && entry.active) {
      publishSharedThreadObservation(entry.id, {
        kind: "process.exited",
        processId: `build-${step}`,
        label: `Build for ${entry.mark}`,
        exitCode: 0,
      });
    } else if (action === "end turn" && chats.some(({ active }) => active)) {
      yield* h.endHostTurn();
    } else if (action === "refuse") {
      h.refuseNext();
      refusedPrompt = h.prompts.length;
    } else if (action === "usage limit" && chats.some(({ active }) => active)) {
      yield* h.emitHostEvent("turn.completed", {
        state: "failed",
        errorMessage: "You've hit your session limit · resets in 30 minutes",
      });
    } else if (action === "wait") {
      yield* TestClock.adjust("30 seconds");
    } else if (action === "exit" && choose(4) === 0 && h.hostId()) {
      yield* h.emitHostEvent("session.exited", { reason: "crashed", exitKind: "error" });
    }
    yield* h.settle;

    for (; seen.prompts < h.prompts.length; seen.prompts += 1) {
      checkPrompt(h.envelope(seen.prompts), seen.prompts, listed);
    }
    for (const event of h.emitted.slice(seen.events)) {
      const mark = byId.get(event.threadId)?.mark;
      for (const owner of owners(event)) assert.equal(owner, mark, `seed ${seed}, step ${step}`);
      assert.notInclude(JSON.stringify(event), "stray", `seed ${seed}, step ${step}`);
    }
    seen.events = h.emitted.length;
    yield* refresh;
  }
  return seen;
});

describe("many chats on one shared conversation", () => {
  it.effect.each([1, 9])(
    "never mixes chats, and gives back what the provider lost (8 runs from seed %i)",
    (firstSeed) =>
      Effect.gen(function* () {
        let restored = 0;
        let held = 0;
        for (let seed = firstSeed; seed < firstSeed + 8; seed += 1) {
          const seen = yield* simulate(seed).pipe(Effect.scoped);
          restored += seen.restored;
          held += seen.held;
        }
        // Guards against runs that check nothing.
        assert.isAbove(restored, 10);
        assert.isAbove(held, 0);
      }),
  );

  it.effect("gives back a submitted request's record after a refused follow-up (seed 2037)", () =>
    simulate(2037).pipe(Effect.scoped),
  );
});
