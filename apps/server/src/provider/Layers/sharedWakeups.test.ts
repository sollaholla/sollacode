import { ProviderInstanceId, RuntimeItemId, ThreadId, type TurnId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  publishSharedThreadObservation,
  type SharedLocalObservation,
} from "../sharedConversationRegistry.ts";
import { makeFleet, settle } from "../testUtils/sharedFleet.ts";

const MINUTE = 60_000;
type Fleet = Effect.Success<ReturnType<typeof makeFleet>>;

/** Two chats the shared agent has acknowledged, so neither owns the conversation alone. */
const twoChats = Effect.fn("twoChats")(function* (prefix: string) {
  const fleet = yield* makeFleet({ provider: "codex" });
  const [chat, sibling] = [ThreadId.make(`${prefix}-1`), ThreadId.make(`${prefix}-2`)];
  const turn = yield* fleet.start(chat, "Do task 1");
  const siblingTurn = yield* fleet.start(sibling, "Do task 2");
  fleet.reply(chat, turn, "working");
  fleet.reply(sibling, siblingTurn, "working");
  yield* fleet.advance(1_000);
  const before = fleet.prompts.length;
  return { fleet, chat, sibling, turn, siblingTurn, sent: () => fleet.prompts.slice(before) };
});

const failure = (answeredTo: ProviderInstanceId): SharedLocalObservation => ({
  kind: "tool.completed",
  toolName: "vibe_board",
  callId: "call-1",
  isError: true,
  answeredTo,
});
const submission = (answeredTo: ProviderInstanceId): SharedLocalObservation => ({
  kind: "tool.receipt",
  toolName: "vibe_submit_work",
  receiptKind: "recorded_submission",
  receiptId: "submission-1",
  summary: "Submitted",
  answeredTo,
});
const command = (fleet: Fleet, chat: ThreadId, item: string, status: "started" | "completed") =>
  fleet.emitHost(
    `item.${status}`,
    {
      itemType: "command_execution",
      title: "Command",
      status: status === "started" ? "inProgress" : "completed",
      data: { item: { command: `cd /worktrees/${chat} && pnpm test`, cwd: "/" } },
    },
    { itemId: RuntimeItemId.make(item) },
  );
const checksOf = (fleet: Fleet, chat: ThreadId) =>
  fleet.prompts.filter(
    ({ envelope }) =>
      envelope.type === "statusCheck" && envelope.pending?.some(({ chatId }) => chatId === chat),
  );

describe("Shared mode wake-ups", () => {
  it.effect("does not send the agent a tool failure it is already dealing with", () =>
    Effect.gen(function* () {
      const { fleet, chat, sent } = yield* twoChats("retried");
      publishSharedThreadObservation(chat, failure(fleet.instanceId));
      yield* fleet.advance(5_000);
      publishSharedThreadObservation(chat, {
        kind: "tool.started",
        toolName: "vibe_board",
        callId: "call-2",
      });
      yield* fleet.advance(70_000);
      assert.lengthOf(sent(), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("still raises a tool failure the agent walked away from", () =>
    Effect.gen(function* () {
      const { fleet, chat, sent } = yield* twoChats("ignored");
      const failedAt = yield* fleet.elapsed;
      publishSharedThreadObservation(chat, failure(fleet.instanceId));
      yield* fleet.advance(MINUTE);
      assert.lengthOf(sent(), 1);
      assert.equal(sent()[0]!.envelope.type, "eventWake");
      assert.isAtLeast(sent()[0]!.at - failedAt, 30_000);
      assert.include(sent()[0]!.raw, "vibe_board failed");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a submission until the chat closes, whatever else the agent says", () =>
    Effect.gen(function* () {
      const { fleet, chat, turn, sent } = yield* twoChats("receipt");
      const recordedAt = yield* fleet.elapsed;
      publishSharedThreadObservation(chat, submission(fleet.instanceId));
      yield* fleet.advance(5_000);
      fleet.reply(chat, turn, "update", "Handing in");
      yield* fleet.advance(MINUTE);
      assert.lengthOf(sent(), 1);
      assert.isAtLeast(sent()[0]!.at - recordedAt, 30_000);
      assert.include(sent()[0]!.raw, "submission-1");
      yield* fleet.advance(20_000);
      assert.lengthOf(sent(), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("sends nothing after a submission when the chat closes by itself", () =>
    Effect.gen(function* () {
      const { fleet, chat, turn, sent } = yield* twoChats("closed");
      publishSharedThreadObservation(chat, submission(fleet.instanceId));
      yield* fleet.advance(5_000);
      fleet.reply(chat, turn, "final", "Submitted");
      yield* fleet.advance(70_000);
      assert.lengthOf(sent(), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("wakes the agent at once for a result that went to someone else", () =>
    Effect.gen(function* () {
      const { fleet, chat, sent } = yield* twoChats("elsewhere");
      publishSharedThreadObservation(chat, submission(ProviderInstanceId.make("another-account")));
      yield* fleet.advance(1_000, 100);
      assert.lengthOf(sent(), 1);
      assert.include(sent()[0]!.raw, "submission-1");
    }).pipe(Effect.scoped),
  );

  it.effect("carries a held-back submission into the next prompt when the turn ends first", () =>
    Effect.gen(function* () {
      const { fleet, chat, sent } = yield* twoChats("ended");
      publishSharedThreadObservation(chat, submission(fleet.instanceId));
      yield* fleet.advance(2_000);
      fleet.emitHost("turn.completed", { state: "completed" });
      yield* fleet.advance(2_000);
      assert.lengthOf(sent(), 1);
      assert.include(sent()[0]!.raw, "submission-1");
      yield* fleet.advance(MINUTE);
      assert.lengthOf(sent(), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a chat alone while a command runs in its folder, and only that chat", () =>
    Effect.gen(function* () {
      const { fleet, chat, sibling } = yield* twoChats("busy");
      command(fleet, chat, "long-build", "started");
      yield* fleet.advance(119_000);
      assert.lengthOf(checksOf(fleet, sibling), 1);
      assert.lengthOf(checksOf(fleet, chat), 0);

      // The sibling is looked after by its own checks, not by the busy chat's.
      const answer = (turn: TurnId | undefined) =>
        turn && fleet.reply(sibling, turn, "final", "Done");
      answer(checksOf(fleet, sibling)[0]!.envelope.pending?.[0]?.requestId);
      yield* settle;
      yield* fleet.advance(20 * MINUTE, 5_000);
      assert.lengthOf(checksOf(fleet, chat), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("checks a chat again once its command has run for half an hour", () =>
    Effect.gen(function* () {
      const { fleet, chat, sibling, siblingTurn } = yield* twoChats("hung");
      command(fleet, chat, "hung-build", "started");
      for (let minute = 0; minute < 34; minute += 1) {
        fleet.reply(sibling, siblingTurn, "update", `Step ${minute}`);
        yield* fleet.advance(MINUTE, 5_000);
      }
      const [first] = checksOf(fleet, chat);
      assert.isDefined(first);
      assert.isAtLeast(first!.at, 30 * MINUTE);
    }).pipe(Effect.scoped),
  );

  it.effect("checks chats that are nearly due together, and none of them late", () =>
    Effect.gen(function* () {
      const fleet = yield* makeFleet({ provider: "codex" });
      const [early, late, fresh] = ["early", "late", "fresh"].map((name) => ThreadId.make(name));
      fleet.reply(early!, yield* fleet.start(early!, "Do task 1"), "working");
      yield* fleet.advance(40_000);
      fleet.reply(late!, yield* fleet.start(late!, "Do task 2"), "working");
      yield* fleet.advance(40_000);
      fleet.reply(fresh!, yield* fleet.start(fresh!, "Do task 3"), "working");
      yield* fleet.advance(40_000);

      const [first] = checksOf(fleet, early!);
      assert.isAtMost(first!.at, 2 * MINUTE);
      assert.sameMembers(
        first!.envelope.pending!.map(({ chatId }) => chatId),
        [early!, late!],
      );
      yield* fleet.advance(90_000);
      assert.lengthOf(checksOf(fleet, late!), 1);
      assert.lengthOf(checksOf(fleet, fresh!), 1);
    }).pipe(Effect.scoped),
  );
});
