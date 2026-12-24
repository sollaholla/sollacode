// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - Real temp image files, and prompts searched as plain text.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { MessageId, ThreadId, TurnId, type ChatImageAttachment } from "@t3tools/contracts";
import { AGENT_CONTINUE_PROMPT, AGENT_CONTINUE_PROMPT_WITH_RULES } from "@t3tools/shared/agentMode";
import { SHARED_BACKEND_UPDATE } from "@t3tools/shared/settingsPrompt";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { buildProviderHandoffTurnInput } from "../../orchestration/ProviderHandoff.ts";
import { makeSharedConversationCheckpointStore } from "../../persistence/Layers/SharedConversationCheckpoints.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import {
  getSharedRequestContext,
  publishSharedThreadObservation,
  type SharedLocalObservation,
} from "../sharedConversationRegistry.ts";
import { SharedWorkMemory } from "../sharedWorkMemory.ts";
import { withSideChatAgentContext } from "../sideChatContext.ts";
import {
  makeSharedConversationHarness,
  type SharedEnvelope,
  type SharedEnvelopeRecord,
} from "../testUtils/sharedConversationHarness.ts";

const chat = (name: string) => ThreadId.make(name);

const submission = (requestId?: TurnId | null, receiptId = "submit-1"): SharedLocalObservation => ({
  kind: "tool.receipt",
  toolName: "vibe_submit_work",
  receiptKind: "recorded_submission",
  receiptId,
  summary: "vibe_submit_work recorded",
  ...(requestId === undefined ? {} : { requestId }),
});
const exited = (processId: string): SharedLocalObservation => ({
  kind: "process.exited",
  processId,
  label: processId,
  exitCode: 0,
});

/** The compact record a prompt carries for one chat, wherever that prompt type puts it. */
const recordFor = (prompt: SharedEnvelope, threadId: ThreadId): SharedEnvelopeRecord | undefined =>
  prompt.activeContext?.chatId === threadId
    ? prompt.activeContext
    : prompt.activeRecords?.find((record) => record.chatId === threadId);

describe("receipts belong to the request that earned them", () => {
  it.effect("R1: saves a live tool receipt in the request's record", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r1");
      yield* h.start(a);
      const { turnId } = yield* h.send(a, "Build the export page");
      publishSharedThreadObservation(a, submission(turnId));
      yield* h.settle;
      assert.deepEqual(
        getSharedRequestContext(a, turnId)?.receipts.map(({ receiptId }) => receiptId),
        ["submit-1"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("R1: progress notes neither push out a submission nor ask for an early final", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r1-notes");
      yield* h.start(a);
      const { turnId } = yield* h.send(a, "Build the export page");
      const note = (receiptId: string): SharedLocalObservation => ({
        kind: "tool.receipt",
        toolName: "vibe_report_progress",
        receiptKind: "progress_note",
        receiptId,
        summary: "Reported progress on board",
        requestId: turnId,
      });
      publishSharedThreadObservation(a, note("first"));
      yield* h.settle;
      yield* h.endHostTurn();
      assert.equal(h.envelope(-1).type, "missingReplies");
      assert.notInclude(String(h.envelope(-1).message), "final instead");
      publishSharedThreadObservation(a, submission(turnId));
      for (let index = 0; index < 20; index += 1) {
        publishSharedThreadObservation(a, note(`note-${index}`));
      }
      yield* h.settle;
      const kinds = getSharedRequestContext(a, turnId)?.receipts.map(({ kind }) => kind) ?? [];
      assert.include(kinds, "recorded_submission");
      assert.isAtMost(kinds.length, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("R14: an earlier request's submission is never offered as the new request's", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r14");
      yield* h.start(a);
      const first = yield* h.send(a, "Build the export page");
      publishSharedThreadObservation(a, submission(first.turnId));
      yield* h.settle;
      yield* h.endHostTurn("aborted");
      assert.deepEqual(h.completed(a), ["failed"]);

      const from = h.prompts.length;
      yield* h.send(a, "Changes requested: the page also needs an empty state");
      yield* h.endHostTurn();
      const retry = h.envelope(-1);
      assert.equal(retry.type, "missingReplies");
      assert.notInclude(String(retry.message), "final instead");
      const record = recordFor(retry, a);
      assert.isUndefined(record?.receipts);
      assert.deepEqual(
        record?.earlierReceipts?.map(({ receiptId }) => receiptId),
        ["submit-1"],
      );
      assert.equal(record?.originalIntent.startsWith("Changes requested"), true);
      assert.isAbove(h.prompts.length, from);
    }).pipe(Effect.scoped),
  );

  it.effect("R15: a stopped request's late receipt is not credited to the next request", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r15");
      yield* h.start(a);
      const first = yield* h.send(a, "Build the export page");
      publishSharedThreadObservation(a, {
        kind: "tool.started",
        toolName: "vibe_submit_work",
        requestId: first.turnId,
      } as SharedLocalObservation);
      yield* h.settle;
      yield* h.adapter.interruptTurn(a, first.turnId);
      const from = h.prompts.length;
      const second = yield* h.send(a, "Write the release notes");
      publishSharedThreadObservation(a, submission(first.turnId));
      // A call that began while nothing was running belongs to no request at all.
      publishSharedThreadObservation(a, submission(null, "submit-orphan"));
      yield* h.settle;
      yield* h.endHostTurn();
      assert.notInclude(JSON.stringify(h.envelopes(from)), "submit-");
      assert.deepEqual(getSharedRequestContext(a, second.turnId)?.receipts, []);
    }).pipe(Effect.scoped),
  );
});

/** A real attachments folder with one saved image, removed when the test ends. */
const savedImage = Effect.gen(function* () {
  const attachmentsDir = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-drift-")),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => NodeFS.rmSync(attachmentsDir, { recursive: true, force: true })),
  );
  const id = "11111111-1111-4111-8111-111111111111";
  const imagePath = NodePath.join(attachmentsDir, `${id}.png`);
  NodeFS.writeFileSync(imagePath, "pixels");
  const image: ChatImageAttachment = {
    type: "image",
    id,
    name: "layout.png",
    mimeType: "image/png",
    sizeBytes: 6,
  };
  const storage = {
    attachmentsDir,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
  };
  return { image, imagePath, storage };
});
const imagePaths = (record: SharedEnvelopeRecord | undefined) =>
  record?.images?.map((entry) => entry.path);

describe("the goal a request is judged by", () => {
  it.effect("R2: a restart keeps the unfinished goal and its image", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const checkpointStore = makeSharedConversationCheckpointStore(yield* SqlClient.SqlClient);
      const { image, imagePath, storage } = yield* savedImage;
      const a = chat("r2");
      const boot = makeSharedConversationHarness({ options: { checkpointStore }, storage });

      const before = yield* boot;
      yield* before.start(a);
      yield* before.send(a, "Match the pricing page to this layout", {
        attachments: [image],
        messageId: MessageId.make("message-1"),
      });
      yield* before.adapter.stopAll();

      const after = yield* boot;
      yield* after.start(a);
      yield* after.send(a, "Continue");
      const record = recordFor(after.envelope(-1), a);
      assert.equal(record?.originalIntent, "Match the pricing page to this layout");
      assert.deepEqual(imagePaths(record), [imagePath]);
      yield* after.adapter.stopAll();

      // An image deleted since is left out rather than pointed at.
      NodeFS.rmSync(imagePath);
      const later = yield* boot;
      yield* later.start(a);
      yield* later.send(a, "Continue");
      assert.equal(
        recordFor(later.envelope(-1), a)?.originalIntent,
        "Match the pricing page to this layout",
      );
      assert.isUndefined(recordFor(later.envelope(-1), a)?.images);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(SqlitePersistenceMemory, NodeServices.layer)),
    ),
  );

  it.effect("R10: after a handoff the goal is the request, not the wrapper around it", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r10");
      yield* h.start(a);
      const handoff = buildProviderHandoffTurnInput({
        summary: JSON.stringify({ history: "Earlier discussion. ".repeat(150) }),
        currentRequest: "Add a dark theme to the invoice page",
      });
      const { turnId } = yield* h.send(a, handoff);
      assert.equal(
        getSharedRequestContext(a, turnId)?.originalIntent,
        "Add a dark theme to the invoice page",
      );
      // ProviderService appends its tool instructions to the envelope before it gets here.
      const b = chat("r10-wrapped");
      yield* h.start(b);
      const wrapped = yield* h.send(b, `${handoff}\n\n[Solla host tools]\n[/Solla host tools]`, {
        messageText: "Add a dark theme to the invoice page",
      });
      assert.equal(
        getSharedRequestContext(b, wrapped.turnId)?.originalIntent,
        "Add a dark theme to the invoice page",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("R11: an automatic continue keeps the goal, steering and receipts", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r11");
      yield* h.start(a);
      const first = yield* h.send(a, "Move the billing page to the new layout");
      yield* h.send(a, "Keep the old address working");
      publishSharedThreadObservation(a, submission(first.turnId));
      yield* h.settle;
      yield* h.reply(a, first.turnId, "final", "First half done.");
      assert.deepEqual(h.completed(a), ["completed"]);
      // What ProviderService really sends for an Agent-mode continue.
      const next = yield* h.send(a, AGENT_CONTINUE_PROMPT_WITH_RULES, {
        messageText: AGENT_CONTINUE_PROMPT,
      });
      const record = getSharedRequestContext(a, next.turnId);
      assert.equal(record?.originalIntent, "Move the billing page to the new layout");
      assert.deepEqual(record?.latestSteering, ["Keep the old address working"]);
      assert.deepEqual(
        record?.receipts.map(({ receiptId }) => receiptId),
        ["submit-1"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("R17: Solla's own wrapper text never becomes the goal or its constraints", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r17");
      yield* h.start(a);
      const written = "Check the footer links.\nNever edit the header.";
      const { turnId } = yield* h.send(a, withSideChatAgentContext(written), {
        messageText: written,
      });
      const record = getSharedRequestContext(a, turnId);
      assert.equal(record?.originalIntent, "Check the footer links. Never edit the header.");
      assert.deepEqual(record?.constraints, ["Never edit the header."]);
    }).pipe(Effect.scoped),
  );

  it.effect("a new message after a stop or a finished request starts clean", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      for (const ending of ["stopped", "finished"] as const) {
        const a = chat(`clean-${ending}`);
        yield* h.start(a);
        const first = yield* h.send(a, "Never touch the schema. Rename the old report");
        yield* h.send(a, "Use the short name");
        if (ending === "stopped") yield* h.adapter.interruptTurn(a, first.turnId);
        else yield* h.reply(a, first.turnId, "final", "Renamed.");
        const next = yield* h.send(a, "Draft the changelog");
        const record = getSharedRequestContext(a, next.turnId);
        assert.equal(record?.originalIntent, "Draft the changelog");
        assert.deepEqual(record?.latestSteering, []);
        assert.deepEqual(record?.constraints, []);
        assert.isUndefined(h.envelope(-1).activeContext);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("R16: a model switch keeps the interrupted request's steering and receipts", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r16");
      yield* h.start(a);
      const first = yield* h.send(a, "Translate the help pages");
      yield* h.send(a, "Leave product names in English");
      publishSharedThreadObservation(a, submission(first.turnId));
      yield* h.settle;
      yield* h.adapter.interruptTurn(a, first.turnId);
      yield* h.start(a, "/work/r16", "model-two");
      yield* h.send(
        a,
        buildProviderHandoffTurnInput({ summary: "{}", currentRequest: SHARED_BACKEND_UPDATE }),
        { messageText: SHARED_BACKEND_UPDATE },
      );
      const record = recordFor(h.envelope(-1), a);
      assert.equal(record?.originalIntent, "Translate the help pages");
      assert.deepEqual(record?.latestSteering, ["Leave product names in English"]);
      assert.deepEqual(
        record?.receipts?.map(({ receiptId }) => receiptId),
        ["submit-1"],
      );
      assert.equal(record?.workingDirectory, "/work/r16");
    }).pipe(Effect.scoped),
  );

  it.effect("R18, R19: an account switch keeps them too, and never revives older work", () =>
    Effect.gen(function* () {
      const options = { workMemory: new SharedWorkMemory() };
      const one = yield* makeSharedConversationHarness({ instanceId: "account-one", options });
      const two = yield* makeSharedConversationHarness({ instanceId: "account-two", options });
      const a = chat("r18");
      const handOff = (h: typeof one) =>
        h.send(a, SHARED_BACKEND_UPDATE, { messageText: SHARED_BACKEND_UPDATE });
      yield* one.start(a);
      const first = yield* one.send(a, "Translate the help pages");
      publishSharedThreadObservation(a, submission(first.turnId));
      yield* one.settle;
      yield* one.adapter.stopSession(a);
      yield* two.start(a);
      yield* handOff(two);
      const moved = recordFor(two.envelope(-1), a);
      assert.equal(moved?.originalIntent, "Translate the help pages");
      assert.deepEqual(
        moved?.receipts?.map(({ receiptId }) => receiptId),
        ["submit-1"],
      );

      // A request that failed on account one must not come back after newer work elsewhere.
      yield* two.adapter.stopSession(a);
      yield* one.start(a);
      yield* one.send(a, "Old work that failed");
      yield* one.endHostTurn("aborted");
      yield* one.adapter.stopSession(a);
      yield* two.start(a);
      const newer = yield* two.send(a, "Newer work");
      yield* two.reply(a, newer.turnId, "final", "Done.");
      yield* two.adapter.stopSession(a);
      yield* one.start(a);
      const back = yield* handOff(one);
      assert.equal(getSharedRequestContext(a, back.turnId)?.originalIntent, "Newer work");
    }).pipe(Effect.scoped),
  );
});

describe("compaction", () => {
  const twoOpenChats = Effect.gen(function* () {
    const h = yield* makeSharedConversationHarness();
    const a = chat("compact-a");
    const b = chat("compact-b");
    const turns = new Map<ThreadId, TurnId>();
    for (const [threadId, goal] of [
      [a, "Alpha goal: rebuild search"],
      [b, "Beta goal: rebuild checkout"],
    ] as const) {
      yield* h.start(threadId);
      const { turnId } = yield* h.send(threadId, goal);
      turns.set(threadId, turnId);
      yield* h.reply(threadId, turnId, "working");
    }
    yield* h.emitHostEvent("thread.state.changed", { state: "compacted" });
    return { h, a, b, turns };
  });
  const assertRestored = (prompt: SharedEnvelope, threadId: ThreadId, goal: string) => {
    const record = recordFor(prompt, threadId);
    assert.equal(record?.originalIntent, goal);
    assert.equal(record?.workingDirectory, `/work/${threadId}`);
  };

  it.effect("R3: a wake after compaction carries the rules and that chat's record", () =>
    Effect.gen(function* () {
      const { h, a, b } = yield* twoOpenChats;
      publishSharedThreadObservation(a, exited("search-build"));
      yield* h.settle;
      const wake = h.envelope(-1);
      assert.equal(wake.type, "eventWake");
      assert.isString(wake.protocol);
      assertRestored(wake, a, "Alpha goal: rebuild search");
      assert.isUndefined(recordFor(wake, b));
      assert.notInclude(JSON.stringify(wake), "Beta goal");
    }).pipe(Effect.scoped),
  );

  it.effect("R3: steering one chat first does not leave the other without its goal", () =>
    Effect.gen(function* () {
      const { h, a, b } = yield* twoOpenChats;
      yield* h.send(b, "Beta steering");
      assertRestored(h.envelope(-1), b, "Beta goal: rebuild checkout");
      yield* h.reply(
        b,
        (yield* h.adapter.listSessions()).find((s) => s.threadId === b)!.activeTurnId!,
        "working",
      );
      publishSharedThreadObservation(a, exited("search-build"));
      yield* h.settle;
      assertRestored(h.envelope(-1), a, "Alpha goal: rebuild search");
      // Once delivered, the record is not paid for again.
      publishSharedThreadObservation(a, exited("search-build-2"));
      yield* h.settle;
      assert.equal(h.envelope(-1).type, "eventWake");
      assert.isUndefined(recordFor(h.envelope(-1), a));
    }).pipe(Effect.scoped),
  );

  it.effect("R3: a compaction or a lost connection does not lose the request's image", () =>
    Effect.gen(function* () {
      const { image, imagePath, storage } = yield* savedImage;
      const h = yield* makeSharedConversationHarness({ storage });
      const id = chat("compact-image");
      yield* h.start(id);
      const { turnId } = yield* h.send(id, "Match this layout", { attachments: [image] });
      yield* h.reply(id, turnId, "working");

      yield* h.emitHostEvent("thread.state.changed", { state: "compacted" });
      publishSharedThreadObservation(id, exited("layout-build"));
      yield* h.settle;
      assert.equal(h.envelope(-1).type, "eventWake");
      assert.deepEqual(imagePaths(recordFor(h.envelope(-1), id)), [imagePath]);

      yield* h.emitHostEvent("session.exited", { reason: "lost", exitKind: "error" });
      yield* h.start(id);
      yield* h.send(id, "Continue");
      assert.equal(recordFor(h.envelope(-1), id)?.originalIntent, "Match this layout");
      assert.deepEqual(imagePaths(recordFor(h.envelope(-1), id)), [imagePath]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("R3: a refused prompt does not count as delivering the record", () =>
    Effect.gen(function* () {
      const { h, a } = yield* twoOpenChats;
      h.refuseNext();
      publishSharedThreadObservation(a, exited("search-build"));
      yield* h.settle;
      publishSharedThreadObservation(a, exited("search-build-2"));
      yield* h.settle;
      assertRestored(h.envelope(-1), a, "Alpha goal: rebuild search");
    }).pipe(Effect.scoped),
  );

  it.effect("R3: stopping a chat after compaction restores the rules, not its record", () =>
    Effect.gen(function* () {
      const { h, a, turns } = yield* twoOpenChats;
      yield* h.adapter.interruptTurn(a, turns.get(a)!);
      const cancel = h.envelope(-1);
      assert.equal(cancel.type, "cancel");
      assert.isString(cancel.protocol);
      assert.notInclude(JSON.stringify(cancel), "goal:");
    }).pipe(Effect.scoped),
  );
});

describe("a replaced conversation", () => {
  it.effect("R8: idle chats are let go when the conversation closes", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const idle = chat("r8-idle");
      const busy = chat("r8-busy");
      yield* h.start(idle);
      yield* h.start(busy);
      const first = yield* h.send(idle, "Explain the cache");
      yield* h.reply(idle, first.turnId, "final", "It is a cache.");
      yield* h.send(busy, "Explain the queue");
      yield* h.emitHostEvent("session.exited", { reason: "restarted", exitKind: "error" });
      assert.isFalse(yield* h.adapter.hasSession(idle));
      assert.isFalse(yield* h.adapter.hasSession(busy));
      assert.notInclude(
        (yield* h.adapter.listSessions()).map((session) => session.threadId),
        idle,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("R8: a full conversation is replaced when it goes quiet, before the next prompt", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const first = chat("r8-first");
      const other = chat("r8-other");
      yield* h.start(first);
      yield* h.start(other);
      const opening = yield* h.send(first, "Explain the cache");
      yield* h.reply(first, opening.turnId, "final", "It is a cache.");
      yield* h.endHostTurn();
      assert.isTrue(yield* h.adapter.hasSession(first));
      for (let index = 0; index < 18; index += 1) {
        if (!(yield* h.adapter.hasSession(other))) yield* h.start(other);
        const { turnId } = yield* h.send(other, `Question ${index}`);
        yield* h.reply(other, turnId, "final", `Answer ${index}`);
        yield* h.endHostTurn();
      }
      assert.isFalse(yield* h.adapter.hasSession(first));
    }).pipe(Effect.scoped),
  );

  it.effect("R8: a message already on its way says earlier messages are missing", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r8-race");
      yield* h.start(a);
      const first = yield* h.send(a, "Explain the cache");
      assert.isUndefined(h.envelope(-1).historyNote);
      yield* h.reply(a, first.turnId, "final", "It is a cache.");
      yield* h.emitHostEvent("session.exited", { reason: "restarted", exitKind: "error" });
      const refused = yield* h.send(a, "And how big is it?").pipe(Effect.result);
      assert.isTrue(Result.isFailure(refused));
      if (Result.isFailure(refused)) {
        assert.equal(refused.failure._tag, "ProviderAdapterSessionNotFoundError");
      }
      yield* h.start(a);
      const again = yield* h.send(a, "And how big is it?");
      assert.include(String(h.envelope(-1).historyNote), "not in this conversation");
      yield* h.reply(a, again.turnId, "final", "Small.");
      yield* h.send(a, "Thanks, and how old?");
      assert.isUndefined(h.envelope(-1).historyNote);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "R8: a message still waiting its turn when its chat is let go is refused the same way",
    () =>
      Effect.gen(function* () {
        const h = yield* makeSharedConversationHarness();
        const idle = chat("r8-waiting");
        const busy = chat("r8-sending");
        yield* h.start(idle);
        yield* h.start(busy);
        const first = yield* h.send(idle, "Explain the cache");
        yield* h.reply(idle, first.turnId, "final", "It is a cache.");

        const release = h.holdNext();
        const sending = yield* Effect.forkChild(h.send(busy, "Explain the queue"));
        yield* h.settle;
        yield* h.emitHostEvent("session.exited", { reason: "restarted", exitKind: "error" });
        const waiting = yield* h
          .send(idle, "And how big is it?")
          .pipe(Effect.result, Effect.forkChild);
        yield* h.settle;
        assert.isTrue(yield* h.adapter.hasSession(idle));
        yield* release;
        yield* Fiber.join(sending);

        // The dispatcher answers this error by opening the chat again with its history.
        const refused = yield* Fiber.join(waiting);
        assert.isTrue(Result.isFailure(refused));
        if (Result.isFailure(refused)) {
          assert.equal(refused.failure._tag, "ProviderAdapterSessionNotFoundError");
        }
      }).pipe(Effect.scoped),
  );

  it.effect("R8: chats that come back with their history do not each reinstall the rules", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const ids = ["r8-back-a", "r8-back-b", "r8-back-c"].map(chat);
      for (const id of ids) {
        yield* h.start(id);
        const { turnId } = yield* h.send(id, `Question from ${id}`);
        yield* h.reply(id, turnId, "final", "Answered.");
      }
      yield* h.emitHostEvent("session.exited", { reason: "restarted", exitKind: "error" });
      const from = h.prompts.length;
      for (const id of ids) {
        yield* h.start(id);
        const { turnId } = yield* h.send(
          id,
          buildProviderHandoffTurnInput({
            summary: JSON.stringify({ history: `Earlier: question from ${id}` }),
            currentRequest: `Next question from ${id}`,
          }),
        );
        yield* h.reply(id, turnId, "final", "Answered.");
      }
      assert.deepEqual(
        h
          .envelopes(from)
          .map(({ protocol, historyNote }) => [protocol !== undefined, historyNote !== undefined]),
        [
          [true, false],
          [false, false],
          [false, false],
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("R8: finished work comes back short, unfinished work with its whole history", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const finished = chat("r8-finished");
      const cutOff = chat("r8-cut-off");
      yield* h.start(finished);
      yield* h.start(cutOff);
      const { turnId } = yield* h.send(finished, "Explain the cache");
      yield* h.reply(finished, turnId, "final", "It is a cache.");
      yield* h.send(cutOff, "Explain the queue");
      yield* h.emitHostEvent("session.exited", { reason: "restarted", exitKind: "error" });

      const messages = Array.from({ length: 24 }, (_, index) => ({
        role: index % 2 === 0 ? "user" : "assistant",
        text: `Message ${index}. ${"detail ".repeat(150)}`,
      }));
      const back = (request: string) =>
        buildProviderHandoffTurnInput({
          summary: JSON.stringify({ history: { omittedMessages: 6, messages } }),
          currentRequest: request,
        });
      yield* h.start(finished);
      yield* h.send(finished, back("And how big is it?"));
      const short = h.envelope(-1).message ?? "";
      assert.isBelow(short.length, 4_000);
      assert.include(short, "And how big is it?");
      assert.include(short, "Message 23.");
      assert.notInclude(short, "Message 12.");
      yield* h.start(cutOff);
      yield* h.send(cutOff, back("Continue"));
      assert.equal(h.envelope(-1).message, back("Continue"));
      assert.equal(recordFor(h.envelope(-1), cutOff)?.originalIntent, "Explain the queue");
    }).pipe(Effect.scoped),
  );

  it.effect("what the old conversation still says never reaches a chat in the new one", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const id = chat("retired-host");
      yield* h.start(id);
      yield* h.send(id, "Explain the cache");
      const from = h.hostId()!;
      yield* h.emitHostEvent("session.exited", { reason: "restarted", exitKind: "error" });
      yield* h.start(id);
      const { turnId } = yield* h.send(id, "Explain the queue");
      assert.notEqual(h.hostId(), from);
      const ended = h.completed(id);

      yield* h.emitText(h.frame(id, turnId, "final", "Old news."), { from });
      yield* h.emitHostEvent("turn.completed", { state: "failed" }, { from });
      yield* h.emitHostEvent("session.exited", { reason: "late", exitKind: "error" }, { from });
      assert.deepEqual(h.shown(id), []);
      assert.deepEqual(h.completed(id), ended);

      yield* h.reply(id, turnId, "final", "It is a queue.");
      assert.deepEqual(h.shown(id), ["It is a queue."]);
      assert.deepEqual(h.completed(id), [...ended, "completed"]);
    }).pipe(Effect.scoped),
  );

  it.effect("R8: a chat with its own session still goes straight to the provider", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      yield* h.send(chat("personal"), "Hello");
      assert.equal(h.prompts.at(-1)?.threadId, "personal");
      assert.equal(h.prompts.at(-1)?.input, "Hello");
    }).pipe(Effect.scoped),
  );
});

describe("delivery", () => {
  it.effect("R5: a final already being written does not answer a follow-up sent since", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r5");
      yield* h.start(a);
      const { turnId } = yield* h.send(a, "List the open bugs");
      const old = h.frame(a, turnId, "final", "Three bugs are open.\nAGENT_STOP");
      yield* h.emitText(old.slice(0, 40), { itemId: "i1" });
      yield* h.send(a, "Also say who owns each one");
      yield* h.emitText(old.slice(40), { itemId: "i1" });
      yield* h.emitHostEvent("item.completed", { itemType: "assistant_message" }, { itemId: "i1" });
      assert.deepEqual(h.completed(a), []);
      yield* h.emitText(h.frame(a, turnId, "final", "Ada owns all three."), { itemId: "i2" });
      assert.deepEqual(h.completed(a), ["completed"]);
      assert.deepEqual(h.shown(a), ["Three bugs are open.", "Ada owns all three."]);
    }).pipe(Effect.scoped),
  );

  it.effect("R5: a final that only arrives after the follow-up does not answer it either", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r5-late");
      yield* TestClock.setTime(Date.parse("2026-12-19T00:01:00.000Z"));
      yield* h.start(a);
      const { turnId } = yield* h.send(a, "List the open bugs");
      yield* h.send(a, "Also say who owns each one");
      yield* h.emitText(h.frame(a, turnId, "final", "Three bugs are open."), {
        itemId: "i1",
        createdAt: "2026-12-19T00:00:59.000Z",
      });
      assert.deepEqual(h.completed(a), []);
      yield* h.emitText(h.frame(a, turnId, "final", "Ada owns all three."), {
        itemId: "i2",
        createdAt: "2026-12-19T00:01:02.000Z",
      });
      assert.deepEqual(h.completed(a), ["completed"]);
    }).pipe(Effect.scoped),
  );

  /** Has the agent stop halfway through a final because a follow-up ended that message. */
  const cutShort = Effect.fn("cutShort")(function* (name: string) {
    const h = yield* makeSharedConversationHarness();
    const a = chat(`${name}-a`);
    const b = chat(`${name}-b`);
    yield* h.start(a);
    yield* h.start(b);
    const forA = yield* h.send(a, "List the open bugs");
    const forB = yield* h.send(b, "Name the release");
    const cut = (threadId: ThreadId, turnId: TurnId, text: string) =>
      Effect.gen(function* () {
        const line = h.frame(threadId, turnId, "final", text);
        yield* h.emitText(line.slice(0, -10), { itemId: "i1" });
        yield* h.send(a, "Also say who owns each one");
        yield* h.emitHostEvent(
          "item.completed",
          { itemType: "assistant_message" },
          { itemId: "i1" },
        );
        return line.slice(-10);
      });
    return { h, a, b, forA: forA.turnId, forB: forB.turnId, cut };
  });

  it.effect("R20: a follow-up does not lose the answer another chat is halfway through", () =>
    Effect.gen(function* () {
      const { h, a, b, forA, forB, cut } = yield* cutShort("r20");
      const rest = yield* cut(b, forB, "It is called Harbor.");
      yield* h.emitText(rest, { itemId: "i2" });
      yield* h.emitText(h.frame(a, forA, "final", "Ada owns all three."), { itemId: "i2" });
      assert.deepEqual(h.shown(b), ["It is called Harbor."]);
      assert.deepEqual(h.completed(b), ["completed"]);
      assert.deepEqual(h.completed(a), ["completed"]);
    }).pipe(Effect.scoped),
  );

  it.effect("R20: an answer completed after the follow-up still predates it", () =>
    Effect.gen(function* () {
      const { h, a, forA, cut } = yield* cutShort("r20-old");
      const rest = yield* cut(a, forA, "Three bugs are open.");
      yield* h.emitText(rest, { itemId: "i2" });
      assert.deepEqual(h.shown(a), ["Three bugs are open."]);
      assert.deepEqual(h.completed(a), []);
      yield* h.emitText(h.frame(a, forA, "final", "Ada owns all three."), { itemId: "i2" });
      assert.deepEqual(h.completed(a), ["completed"]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["starts with a reply", ""],
    ["starts with a remark", "Sure, looking now.\n"],
  ] as const)("R20: an answer never finished spoils nothing when the next message %s", ([, lead]) =>
    Effect.gen(function* () {
      const { h, a, b, forA, forB, cut } = yield* cutShort("r20-dropped");
      yield* cut(b, forB, "It is called Harbor.");
      yield* h.emitText(`${lead}${h.frame(a, forA, "final", "Ada owns all three.")}`, {
        itemId: "i2",
      });
      assert.deepEqual(h.shown(a), ["Ada owns all three."]);
      assert.deepEqual(h.completed(a), ["completed"]);
      assert.deepEqual(h.shown(b), []);
    }).pipe(Effect.scoped),
  );

  it.effect("R5: a reply without an item id still closes the request", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r5-no-id");
      yield* h.start(a);
      const { turnId } = yield* h.send(a, "List the open bugs");
      yield* h.send(a, "Also say who owns each one");
      yield* h.reply(a, turnId, "final", "Three, all owned by Ada.");
      assert.deepEqual(h.completed(a), ["completed"]);
    }).pipe(Effect.scoped),
  );

  it.effect("R6: one chat's result survives while another chat is being retried", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness({ options: { wakeCoalesceMs: 600_000 } });
      const ids = ["r6-a", "r6-b", "r6-c"].map(chat);
      for (const id of ids) {
        yield* h.start(id);
        yield* h.send(id, `Work for ${id}`);
      }
      for (let turn = 0; turn < 6 && h.envelope(-1).pending?.length !== 1; turn += 1) {
        yield* h.endHostTurn();
      }
      assert.equal(h.envelope(-1).pending?.length, 1);
      // The last in line: another chat is retried before its own turn comes.
      const waiting = ids.findLast((id) => id !== h.envelope(-1).pending?.[0]?.chatId)!;
      publishSharedThreadObservation(waiting, exited("late-build"));
      yield* h.settle;
      const from = h.prompts.length;
      for (let turn = 0; turn < 6; turn += 1) {
        yield* h.endHostTurn();
        if (h.envelopes(from).some((prompt) => JSON.stringify(prompt).includes("late-build")))
          break;
      }
      const carrying = h
        .envelopes(from)
        .flatMap((prompt) => prompt.pending ?? [])
        .filter((entry) => JSON.stringify(entry).includes("late-build"));
      assert.deepEqual(
        carrying.map(({ chatId }) => chatId),
        [waiting],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("R7: a result is kept when the provider refuses the wake that carried it", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r7");
      yield* h.start(a);
      yield* h.send(a, "Run the build");
      h.refuseNext();
      publishSharedThreadObservation(a, exited("the-build"));
      yield* h.settle;
      const from = h.prompts.length;
      yield* h.endHostTurn();
      assert.include(JSON.stringify(h.envelopes(from)), "the-build");
    }).pipe(Effect.scoped),
  );

  it.effect("R12: a stop the provider missed is named in the next prompt, once", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r12-a");
      const b = chat("r12-b");
      yield* h.start(a);
      yield* h.start(b);
      const stopped = yield* h.send(a, "Alpha task");
      const open = yield* h.send(b, "Beta task");
      yield* h.reply(b, open.turnId, "working");
      h.refuseNext();
      yield* h.adapter.interruptTurn(a, stopped.turnId);
      yield* h.send(b, "Beta steering");
      const next = JSON.stringify(h.envelope(-1).stopped);
      assert.include(next, stopped.turnId);
      assert.notInclude(JSON.stringify(h.envelope(-1)), "Alpha task");
      yield* h.send(b, "More beta steering");
      assert.isUndefined(h.envelope(-1).stopped);
    }).pipe(Effect.scoped),
  );

  it.effect("R12: stopping the only running chat is remembered for the next chat's prompt", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const a = chat("r12-only");
      const b = chat("r12-next");
      yield* h.start(a);
      yield* h.start(b);
      const stopped = yield* h.send(a, "Alpha task");
      yield* h.adapter.interruptTurn(a, stopped.turnId);
      yield* h.send(b, "Beta task");
      assert.include(JSON.stringify(h.envelope(-1).stopped), stopped.turnId);
    }).pipe(Effect.scoped),
  );
});

describe("while a usage limit lasts", () => {
  it.effect("the prompt that ends the wait carries what was taken in, and what was stopped", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const back = chat("limit-back");
      const stopped = chat("limit-stopped");
      yield* h.start(back);
      const first = yield* h.send(back, "Explain the cache");
      yield* h.reply(back, first.turnId, "final", "It is a cache.");
      yield* h.emitHostEvent("session.exited", { reason: "restarted", exitKind: "error" });
      yield* h.start(stopped);
      const running = yield* h.send(stopped, "Explain the queue");
      yield* h.emitHostEvent("turn.completed", {
        state: "failed",
        errorMessage: "You've hit your session limit · resets in 30 minutes",
      });
      const sent = h.prompts.length;
      yield* h.start(back);
      const waiting = yield* h.send(back, "And how big is it?");
      yield* h.adapter.interruptTurn(stopped, running.turnId);
      assert.equal(h.prompts.length, sent);

      yield* TestClock.adjust("1 minute");
      yield* h.settle;
      assert.equal(h.prompts.length, sent + 1);
      const release = h.envelope(-1);
      assert.deepEqual(
        release.pending?.map(({ requestId }) => requestId),
        [waiting.turnId],
      );
      const [message] = release.pending?.[0]?.messages ?? [];
      assert.equal(message?.message, "And how big is it?");
      assert.include(message?.historyNote, "not in this conversation");
      assert.equal(recordFor(release, back)?.originalIntent, "And how big is it?");
      assert.include(JSON.stringify(release.stopped), running.turnId);

      yield* h.reply(back, waiting.turnId, "final", "Small.");
      yield* h.send(back, "Thanks, and how old?");
      assert.isUndefined(h.envelope(-1).historyNote);
      assert.isUndefined(h.envelope(-1).stopped);
    }).pipe(Effect.scoped),
  );

  it.effect("a request the limit cut off gets its own goal back when the wait ends", () =>
    Effect.gen(function* () {
      const h = yield* makeSharedConversationHarness();
      const cutOff = chat("limit-cut-off");
      yield* h.start(cutOff);
      const { turnId } = yield* h.send(cutOff, "Explain the disk");
      yield* h.emitHostEvent("turn.completed", {
        state: "failed",
        errorMessage: "You've hit your session limit · resets in 30 minutes",
      });
      const sent = h.prompts.length;
      yield* TestClock.adjust("1 minute");
      yield* h.settle;
      assert.equal(h.prompts.length, sent + 1);
      const record = recordFor(h.envelope(-1), cutOff);
      assert.equal(record?.requestId, turnId);
      assert.equal(record?.originalIntent, "Explain the disk");
    }).pipe(Effect.scoped),
  );
});

describe("claims the adapter can check", () => {
  const worker = chat("vibe-item:claim:worker");
  const claim = "Done. Submitted with `vibe_submit_work`.\nAGENT_STOP";
  const claimWithoutStop = "Done. Submitted with `vibe_submit_work`.";
  const openWorker = Effect.gen(function* () {
    const h = yield* makeSharedConversationHarness();
    yield* h.start(worker);
    const { turnId } = yield* h.send(worker, "Build the export page and submit it");
    return { h, turnId };
  });

  it.effect("R13: a claimed submission with no receipt is checked once before it counts", () =>
    Effect.gen(function* () {
      const { h, turnId } = yield* openWorker;
      yield* h.reply(worker, turnId, "final", claim);
      assert.deepEqual(h.completed(worker), []);
      assert.deepEqual(h.shown(worker), [claimWithoutStop]);
      assert.include(JSON.stringify(h.envelope(-1).pending), "No receipt is recorded here");
      // Whatever the agent answers after checking is its own to say.
      yield* h.reply(worker, turnId, "final", claim);
      assert.deepEqual(h.completed(worker), ["completed"]);
      assert.deepEqual(h.shown(worker), [claimWithoutStop, claim]);
    }).pipe(Effect.scoped),
  );

  it.effect("R13: a recorded submission passes, even when its receipt only just arrived", () =>
    Effect.gen(function* () {
      const { h, turnId } = yield* openWorker;
      publishSharedThreadObservation(worker, submission(turnId));
      yield* h.reply(worker, turnId, "final", claim);
      assert.deepEqual(h.completed(worker), ["completed"]);
    }).pipe(Effect.scoped),
  );

  it.effect("R13: saying it is not submitted, or claiming it elsewhere, is left alone", () =>
    Effect.gen(function* () {
      const { h, turnId } = yield* openWorker;
      yield* h.reply(worker, turnId, "final", "Not submitted yet: two checks still fail.");
      assert.deepEqual(h.completed(worker), ["completed"]);
      const other = chat("ordinary-chat");
      yield* h.start(other);
      const open = yield* h.send(other, "Tell me about the queue");
      yield* h.reply(other, open.turnId, "final", claim);
      assert.deepEqual(h.completed(other), ["completed"]);
    }).pipe(Effect.scoped),
  );

  it.effect("R13: a restart does not take the unchecked claim as fact", () =>
    Effect.gen(function* () {
      const { h, turnId } = yield* openWorker;
      yield* h.reply(worker, turnId, "final", claim);
      yield* h.emitHostEvent("session.exited", { reason: "crashed", exitKind: "error" });
      assert.deepEqual(h.completed(worker), ["failed"]);
      yield* h.start(worker);
      yield* h.send(worker, "Continue");
      const record = recordFor(h.envelope(-1), worker);
      assert.equal(record?.originalIntent, "Build the export page and submit it");
      assert.isString(record?.reconcileBeforeRetry);
      assert.isUndefined(record?.receipts);
    }).pipe(Effect.scoped),
  );
});
