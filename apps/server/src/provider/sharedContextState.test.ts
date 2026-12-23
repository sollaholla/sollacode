import { ThreadId, TurnId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import type { SharedMessageRole } from "./sharedRequestGoal.ts";
import {
  SharedContextState,
  type SharedContextCheckpointEvent,
  type SharedRequestImageRef,
  type SharedRequestReceiptRef,
} from "./sharedContextState.ts";
import { SharedWorkMemory } from "./sharedWorkMemory.ts";

const chatId = ThreadId.make("chat-one");
const turn = (name: string) => TurnId.make(name);
const receipt = (receiptId: string, kind = "recorded_submission"): SharedRequestReceiptRef => ({
  kind,
  toolName: "send_message",
  receiptId,
  summary: `Result of ${receiptId}`,
  recordedAt: 5,
});
const image = (name: string): SharedRequestImageRef => ({
  position: 1,
  attachmentId: name,
  name,
  mimeType: "image/png",
  path: `/images/${name}.png`,
});

const open = (workMemory = new SharedWorkMemory()) => {
  const saved: SharedContextCheckpointEvent[] = [];
  const state = new SharedContextState({
    workMemory,
    onCheckpointChange: (event) => saved.push(event),
  });
  const send = (
    requestId: string,
    message: string,
    options: {
      readonly role?: SharedMessageRole;
      readonly followUp?: boolean;
      readonly images?: ReadonlyArray<SharedRequestImageRef>;
    } = {},
  ) =>
    state.upsertRequest({
      chatId,
      requestId: turn(requestId),
      workingDirectory: "/work",
      mode: "default",
      message,
      followUp: false,
      timestamp: 1,
      ...options,
    });
  return { state, saved, send };
};
const receiptIds = (receipts: ReadonlyArray<SharedRequestReceiptRef> | undefined) =>
  receipts?.map(({ receiptId }) => receiptId);

describe("what a request takes from the one before it", () => {
  it("drops the question an answer settles, but not when Solla only restarts the work", () => {
    const { state, send } = open();
    for (const role of ["reply", "continue"] as const) {
      send("asked", "Book the room");
      state.recordToolReceipt(chatId, turn("asked"), receipt("question", "pending_user_input"));
      state.recordDisconnectedCheckpoint(chatId, turn("asked"), "Cut short", 2);
      const next = send("answered", role === "reply" ? "yes" : "Continue", { role });
      assert.equal(next.originalIntent, "Book the room");
      assert.deepEqual(receiptIds(next.receipts), role === "reply" ? [] : ["question"]);
      state.forgetChat(chatId);
    }
  });

  it("knows how the work ended once its submission is recorded", () => {
    const { state, send } = open();
    send("first", "Send the report");
    state.markUnknownOutcome(chatId, turn("first"), "Follow-up failed", 2);
    assert.isTrue(state.getActiveRecord(chatId)?.unknownOutcome);
    state.recordToolReceipt(chatId, turn("first"), receipt("sent"));
    assert.isFalse(state.getActiveRecord(chatId)?.unknownOutcome);
    assert.isNull(state.getActiveRecord(chatId)?.unknownOutcomeReason);
  });

  it("asks to check first when the person stopped the work", () => {
    const { state, send } = open();
    send("first", "Send the report");
    state.recordCompletedRequest(chatId, turn("first"), "stopped");
    send("second", "Continue", { role: "continue" });
    const [entry] = state.buildRecoveryEntries(new Map([[chatId, turn("second")]]));
    assert.equal(entry?.originalIntent, "Send the report");
    assert.include(entry?.reconcileBeforeRetry, "stopped before it finished");
  });

  it("does not carry a finished request's images or limits into a new goal", () => {
    const { state, send } = open();
    send("first", "Never use red.", { images: [image("draft")] });
    state.recordCompletedRequest(chatId, turn("first"));
    const next = send("second", "Write the summary");
    assert.deepEqual(next.images, []);
    assert.deepEqual(next.constraints, []);
    assert.isUndefined(next.continues);
  });

  it("keeps every image's position when a follow-up adds more", () => {
    const { send } = open();
    send("first", "Compare these", { images: [image("one"), image("two")] });
    const { images } = send("first", "And this", { followUp: true, images: [image("three")] });
    assert.deepEqual(
      images.map(({ position, name }) => [position, name]),
      [
        [1, "one"],
        [2, "two"],
        [3, "three"],
      ],
    );
  });
});

describe("whose receipt it is", () => {
  it("credits a late one to the ended request that made the call", () => {
    const { state, send } = open();
    send("first", "Send the report");
    state.recordDisconnectedCheckpoint(chatId, turn("first"), "Cut short", 2);
    assert.isTrue(state.recordToolReceipt(chatId, turn("first"), receipt("sent")));
    const next = send("second", "Continue", { role: "continue" });
    assert.deepEqual(receiptIds(next.receipts), ["sent"]);
    assert.isFalse(next.unknownOutcome);
  });

  it("credits nobody when no request was running, or a different one made the call", () => {
    const { state, send } = open();
    send("first", "Send the report");
    assert.isFalse(state.recordToolReceipt(chatId, null, receipt("idle")));
    assert.isFalse(state.recordToolReceipt(chatId, turn("older"), receipt("older")));
    assert.isTrue(state.recordToolReceipt(chatId, undefined, receipt("unknown-caller")));
    assert.deepEqual(receiptIds(state.getActiveRecord(chatId)?.receipts), ["unknown-caller"]);
  });

  it("never lets progress notes push out an action, and records each receipt once", () => {
    const { state, send } = open();
    send("first", "Send the report");
    state.recordToolReceipt(chatId, turn("first"), receipt("sent"));
    for (let index = 0; index < 20; index += 1) {
      state.recordToolReceipt(chatId, turn("first"), receipt(`note-${index}`, "progress_note"));
    }
    state.recordToolReceipt(chatId, turn("first"), receipt("sent"));
    assert.deepEqual(receiptIds(state.getActiveRecord(chatId)?.receipts), ["sent", "note-19"]);
  });
});

describe("work memory", () => {
  it("forgets a chat that left shared mode, on disk too", () => {
    const { state, saved, send } = open();
    send("first", "Send the report");
    state.forgetChat(chatId);
    assert.deepEqual(saved.at(-1), { kind: "delete", chatId });
    const next = send("second", "Continue", { role: "continue" });
    assert.notEqual(next.originalIntent, "Send the report");
  });

  it("puts a refused request's predecessor back as it was", () => {
    const { state, saved, send } = open();
    send("first", "Send the report");
    state.recordToolReceipt(chatId, turn("first"), receipt("sent"));
    state.recordDisconnectedCheckpoint(chatId, turn("first"), "Cut short", 2);
    const prior = state.priorWork(chatId);
    send("refused", "Now book the room");
    state.dropRefusedRequest(chatId, turn("refused"), prior);
    const last = saved.at(-1);
    assert.equal(last?.kind === "upsert" ? last.record.requestId : undefined, turn("first"));
    const next = send("third", "Continue", { role: "continue" });
    assert.equal(next.originalIntent, "Send the report");
    assert.deepEqual(receiptIds(next.receipts), ["sent"]);
  });

  it("does not bring back a saved row older than what the chat did on another account", () => {
    const memory = new SharedWorkMemory();
    const one = open(memory);
    one.send("old", "Old work");
    const row = one.state.getActiveRecord(chatId)!;
    const two = open(memory);
    two.state.upsertRequest({
      chatId,
      requestId: turn("new"),
      workingDirectory: "/work",
      mode: "default",
      message: "New work",
      followUp: false,
      timestamp: 9,
    });
    two.state.recordDisconnectedCheckpoint(chatId, turn("new"), "Cut short", 10);
    assert.equal(open(memory).state.hydrateRestartCheckpoints([row]), 0);
    assert.equal(memory.recall(chatId)?.record.originalIntent, "New work");
  });

  it("stays bounded", () => {
    const memory = new SharedWorkMemory();
    const { send } = open();
    const record = send("first", "Send the report");
    for (let index = 0; index < 300; index += 1) {
      memory.remember({
        ending: "finished",
        record: { ...record, chatId: ThreadId.make(`chat-${index}`) },
      });
    }
    assert.isUndefined(memory.recall(ThreadId.make("chat-43")));
    assert.isDefined(memory.recall(ThreadId.make("chat-44")));
  });
});
