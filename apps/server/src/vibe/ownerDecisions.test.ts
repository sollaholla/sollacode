import { ProjectId, ThreadId, VibeItemId } from "@t3tools/contracts";
import {
  ASK_FEWER_QUESTIONS_NOTE,
  VIBE_WORKTREE_QUESTION_NOTE,
} from "@t3tools/shared/userMessagePresentation";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { VibeStoreLive } from "../persistence/Layers/VibeStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { inspectionFor, inspectionStatus, type Observation, recordChecks } from "./inspection.ts";
import {
  applyOwnerInstruction,
  isOwnerAnswerCommand,
  isOwnerInstructionMessageId,
  keepOpenCards,
  ownerCards,
  ownerDecisionLines,
  ownerDecisionStatus,
  ownerWaiverLines,
  recordOwnerAnswer,
} from "./ownerDecisions.ts";
import { vibeQuestionDecision } from "./questionPolicy.ts";
import { ownerCriterionDigest, reviewCriteria } from "./reviewEvidence.ts";

const toJson = Schema.encodeSync(Schema.UnknownFromJsonString);
const layer = () => VibeStoreLive.pipe(Layer.provideMerge(NodeSqliteClient.layerMemory()));

const itemId = VibeItemId.make("acme");
const threadId = ThreadId.make("vibe-item:acme:worker");
const reviewer = ThreadId.make("vibe-review:acme");
const description = [
  "## Acceptance",
  "- Icons show the project status",
  "- A tap on the icon does nothing",
  "- [owner] The owner likes the icons",
].join("\n");

const setUp = Effect.gen(function* () {
  yield* runMigrations();
  const sql = yield* SqlClient.SqlClient;
  const now = "2026-01-01T00:00:00.000Z";
  yield* sql`INSERT INTO vibe_boards
    (project_id, status, max_concurrent_agents, target_grade, max_review_rounds, created_at, updated_at)
    VALUES (${ProjectId.make("project-acme")},'running',1,'A',4,${now},${now})`;
  for (const [id, chat] of [
    ["acme", threadId],
    ["beta", "vibe-item:beta:worker"],
  ])
    yield* sql`INSERT INTO vibe_items
      (item_id, project_id, title, description, status, position, worker_thread_id, review_round_limit, created_at, updated_at)
      VALUES (${id!},'project-acme','Icons',${description},'working',1,${chat!},4,${now},${now})`;
  return yield* VibeStore;
});
const getItem = (id = itemId) =>
  Effect.flatMap(VibeStore, (store) => Effect.map(store.getItem(id), Option.getOrThrow));

const keepTaps = {
  label: "Keep the taps (Recommended)",
  description: "Waives the part of C2 about icon taps.",
};
const fixTaps = { label: "Fix the taps", description: "Takes another hour." };
/** Names criteria and a waiver itself, which must never count for or against one. */
const QUESTION = "C2 says a tap does nothing. Waives C1. Should icons still open the panel?";
type TestOption = { readonly label: string; readonly description: string };

const ask = Effect.fn("test.ask")(function* (
  requestId: string,
  options: ReadonlyArray<TestOption> = [keepTaps, fixTaps],
  chat: ThreadId = threadId,
) {
  const sql = yield* SqlClient.SqlClient;
  const questions = [{ id: "taps", header: "Icon taps", question: QUESTION, options }];
  yield* sql`INSERT INTO projection_thread_activities
    (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at, user_input_request_id)
    VALUES (${`ask-${requestId}`}, ${chat}, NULL, 'approval', 'user-input.requested', 'Question',
      ${toJson({ requestId, questions })}, '2026-01-01T00:00:00.000Z', ${requestId})`;
});
const answer = (
  requestId: string,
  value: string | ReadonlyArray<string>,
  sequence = 10,
  chat: ThreadId = threadId,
  delivered = true,
) =>
  Effect.flatMap(VibeStore, (store) =>
    recordOwnerAnswer(
      store,
      { threadId: chat, requestId, answers: { taps: value }, sequence },
      Effect.succeed(delivered),
    ),
  );
/** Each waiver on the item's cards as "criterion:state". */
const waivers = Effect.gen(function* () {
  const store = yield* VibeStore;
  return ownerCards(yield* getItem(), yield* store.listOwnerDecisions(itemId)).waivers.map(
    ({ criterion, state }) => `${criterion}:${state}`,
  );
});

const answerRunCard = Effect.fn("test.answerRunCard")(function* (wording: string) {
  const store = yield* setUp;
  yield* store.saveItem({
    ...(yield* getItem()),
    description: "## Acceptance\n- C8: Icon taps and keyboard input leave the panel closed",
    scheduleRunCount: 3,
  });
  const option = { label: "Waive C8 for this run (Recommended)", description: wording };
  yield* ask("run", [option, fixTaps]);
  yield* answer("run", option.label);
  const item = yield* getItem();
  const decisions = yield* store.listOwnerDecisions(itemId);
  assert.strictEqual(decisions[0]!.scheduleRun, 3);
  const [status] = ownerDecisionStatus(item, decisions);
  assert.ok(status);
  assert.strictEqual(status.waiver, `card:${decisions[0]!.decisionId}`);
  const revision = "icons";
  const check = {
    criterion: "C8",
    kind: "behavior",
    status: "waived",
    waiver: status.waiver,
    expected: "Icon taps and keyboard input leave the panel closed",
    risk: "Tapping or pressing Enter might open the panel",
    steps: "Read the selected option for the icon check",
    observed: "The card names the icon check for this run",
    artifact: status.waiver,
  } as const;
  const record = (
    target: typeof item,
    observation: typeof Observation.Type,
    cards = ownerCards(target, decisions),
  ) =>
    recordChecks(
      inspectionFor(target),
      { action: "record", revision, checks: [observation] },
      revision,
      reviewCriteria(target),
      target.description,
      cards,
    );
  return { item, decisions, status, revision, check, record };
});

describe("owner decisions", () => {
  it.effect.each([
    ["the current preference text", `\n\n${VIBE_WORKTREE_QUESTION_NOTE}`],
    ["the older preference text", `\n\n${ASK_FEWER_QUESTIONS_NOTE}`],
    ["no preference text", ""],
  ] as const)("keeps the question and the owner's words once, given %s", ([, footer]) =>
    Effect.gen(function* () {
      const store = yield* setUp;
      yield* ask("r1");
      yield* answer("r1", keepTaps.label + footer);
      // A second answer, or the same one retried, changes nothing.
      yield* answer("r1", fixTaps.label, 11);
      const decisions = yield* store.listOwnerDecisions(itemId);
      assert.lengthOf(decisions, 1);
      assert.deepEqual(decisions[0]!.answers, { taps: keepTaps.label });
      assert.strictEqual(decisions[0]!.questions[0]!.question, QUESTION);
      assert.strictEqual(decisions[0]!.role, "builder");
      assert.deepEqual(yield* waivers, ["C2:part"]);

      const notes = yield* store.listItemNotes(itemId, 100);
      assert.lengthOf(notes, 1);
      assert.include(notes[0]!.text, QUESTION);
      assert.include(notes[0]!.text, keepTaps.label);
      assert.notInclude(notes[0]!.text, footer.trim() || "\u0000");
      const [status] = ownerDecisionStatus(yield* getItem(), decisions);
      assert.strictEqual(status!.waiver, `card:${decisions[0]!.decisionId}`);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("keeps several choices without the preference entry", () =>
    Effect.gen(function* () {
      const store = yield* setUp;
      yield* ask("r1");
      yield* answer("r1", [keepTaps.label, "Also rename it", VIBE_WORKTREE_QUESTION_NOTE]);
      const [decision] = yield* store.listOwnerDecisions(itemId);
      assert.deepEqual(decision!.answers, { taps: [keepTaps.label, "Also rename it"] });
    }).pipe(Effect.provide(layer())),
  );

  it.effect("records nothing for a dismissed, closed or undelivered card", () =>
    Effect.gen(function* () {
      const store = yield* setUp;
      const sql = yield* SqlClient.SqlClient;
      yield* ask("dismissed");
      yield* recordOwnerAnswer(
        store,
        { threadId, requestId: "dismissed", answers: {}, sequence: 1 },
        Effect.succeed(true),
      );
      yield* ask("superseded");
      yield* sql`INSERT INTO projection_thread_activities
        (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at, user_input_request_id)
        VALUES ('closed', ${threadId}, NULL, 'info', 'user-input.resolved', 'Superseded',
          ${toJson({ requestId: "superseded" })}, '2026-01-01T00:00:01.000Z', 'superseded')`;
      yield* answer("superseded", keepTaps.label);
      yield* answer("never-asked", keepTaps.label);
      yield* ask("lost");
      yield* answer("lost", keepTaps.label, 5, threadId, false);
      assert.deepEqual(yield* store.listOwnerDecisions(itemId), []);
      assert.deepEqual(yield* store.listItemNotes(itemId, 100), []);
      // An answer that never arrived can be given again.
      yield* answer("lost", fixTaps.label, 6);
      assert.lengthOf(yield* store.listOwnerDecisions(itemId), 1);
      // Only a Vibe role's own chat has an item to keep it on.
      assert.isTrue(yield* answer("x", "y", 7, ThreadId.make("thread-1")));
    }).pipe(Effect.provide(layer())),
  );

  it.effect("drops the record when delivery fails, and passes the failure on", () =>
    Effect.gen(function* () {
      const store = yield* setUp;
      yield* ask("r1");
      const failure = yield* Effect.flip(
        recordOwnerAnswer(
          store,
          { threadId, requestId: "r1", answers: { taps: keepTaps.label }, sequence: 1 },
          Effect.fail("offline" as const),
        ),
      );
      assert.strictEqual(failure, "offline");
      assert.deepEqual(yield* store.listOwnerDecisions(itemId), []);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("waives only what the chosen option names", () =>
    Effect.gen(function* () {
      yield* setUp;
      yield* ask("other-option");
      yield* answer("other-option", fixTaps.label);
      yield* ask("vague", [
        { label: "Keep them", description: "This waives that part of the criterion." },
      ]);
      yield* answer("vague", "Keep them", 11);
      yield* ask("owner-only", [{ label: "Fine", description: "Waives C3." }]);
      yield* answer("owner-only", "Fine", 12);
      yield* ask("twins", [
        { label: "Keep", description: "Waives C1." },
        { label: "Keep", description: "Fix it." },
      ]);
      yield* answer("twins", "Keep", 13);
      assert.deepEqual(yield* waivers, []);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("reads a waiver only from the text the board shows", () =>
    Effect.gen(function* () {
      yield* setUp;
      const padding = "Long background. ".repeat(40);
      yield* ask("hidden", [{ label: "Keep", description: `${padding}Waives C2.` }]);
      yield* answer("hidden", "Keep");
      yield* ask("hidden-limit", [
        { label: "Keep", description: `Waives C2. ${padding}Does not waive C2.` },
      ]);
      yield* answer("hidden-limit", "Keep", 11);
      assert.deepEqual(yield* waivers, []);
      yield* ask("shown", [{ label: "Keep", description: `Waives C2. ${padding}` }]);
      yield* answer("shown", "Keep", 12);
      assert.deepEqual(yield* waivers, ["C2:whole"]);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("keeps a typed answer word for word and holds it to the typed waiver rules", () =>
    Effect.gen(function* () {
      const store = yield* setUp;
      const typed = "Looks fine to me.\n  Keep the taps, thanks";
      yield* ask("r1");
      yield* answer("r1", `${typed}\n\n${VIBE_WORKTREE_QUESTION_NOTE}`);
      assert.deepEqual((yield* store.listOwnerDecisions(itemId))[0]!.answers, { taps: typed });
      assert.deepEqual(yield* waivers, []);
      yield* ask("r2");
      yield* answer("r2", "Waive C2", 11);
      assert.deepEqual(yield* waivers, ["C2:whole"]);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("ends a waiver when the criterion was reworded, even while the card was open", () =>
    Effect.gen(function* () {
      const store = yield* setUp;
      yield* ask("before");
      yield* ask("open");
      yield* answer("before", keepTaps.label);
      const item = yield* getItem();
      yield* keepOpenCards(store, item);
      yield* store.saveItem({
        ...item,
        description: description.replace("does nothing", "opens the panel"),
      });
      yield* answer("open", keepTaps.label, 11);
      assert.deepEqual(yield* waivers, ["C2:changed", "C2:changed"]);
      const lines = ownerDecisionLines(yield* getItem(), yield* store.listOwnerDecisions(itemId));
      assert.include(lines!, "Does not waive C2: its wording changed");
    }).pipe(Effect.provide(layer())),
  );

  it.effect("waives the criterion the brief itself calls C19", () =>
    Effect.gen(function* () {
      const store = yield* setUp;
      yield* store.saveItem({
        ...(yield* getItem()),
        description: [
          "## Acceptance",
          "From this ticket:",
          "- C19: Icons show the project status",
          "- C2: A tap on the icon does nothing",
          "From support:",
          "- C1: Icons load offline",
        ].join("\n"),
      });
      yield* ask("r1", [{ label: "Leave them", description: "Waives C19." }]);
      yield* answer("r1", "Leave them");
      assert.deepEqual(yield* waivers, ["C19:whole"]);
      // C19 now names another check, so the owner's answer does not follow the number.
      const item = yield* getItem();
      yield* store.saveItem({
        ...item,
        description: item.description.replace("C19:", "C20:").replace("C1:", "C19:"),
      });
      assert.deepEqual(yield* waivers, ["C19:changed"]);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("keeps waivers on the earlier numbers for a ticket from before the update", () =>
    Effect.gen(function* () {
      const store = yield* setUp;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE vibe_items SET line_numbered_criteria = 1 WHERE item_id = ${itemId}`;
      yield* store.saveItem({
        ...(yield* getItem()),
        description:
          "## Acceptance\nFrom this ticket:\n- C2: Icons show the project status\n- C1: A tap does nothing",
      });
      const waive = (id: string) => [{ label: "Leave it", description: `Waives ${id}.` }];
      yield* ask("before", waive("C2"));
      yield* ask("open", waive("C3"));
      yield* answer("before", "Leave it");
      yield* answer("open", "Leave it", 11);
      assert.deepEqual(yield* waivers, ["C2:whole", "C3:whole"]);
      // By position: the lead-in line was C1, so C3 is the second list item.
      const [, open] = yield* store.listOwnerDecisions(itemId);
      assert.strictEqual(open!.criteria["C3"], ownerCriterionDigest("C1: A tap does nothing"));
    }).pipe(Effect.provide(layer())),
  );

  it.effect("accepts the whole C8 card from status only for the same item, wording and run", () =>
    Effect.gen(function* () {
      const { item, decisions, status, revision, check, record } =
        yield* answerRunCard("Waives C8.");
      assert.deepInclude(status.waives[0], { criterion: "C8", state: "whole" });
      const recorded = record(item, check);
      if (typeof recorded === "string") return assert.fail(recorded);
      assert.deepInclude(recorded.records[0], check);
      // Recheck the saved citation at hand-in even if the revision itself has not changed.
      const handIn = (target: typeof item) =>
        inspectionStatus(recorded, revision, reviewCriteria(target), ownerCards(target, decisions));
      assert.isTrue(handIn(item).ready);
      for (const other of [
        { ...item, scheduleRunCount: 4 },
        { ...item, itemId: VibeItemId.make("beta") },
      ]) {
        assert.deepEqual(ownerDecisionStatus(other, decisions), []);
        assert.include(String(record(other, check)), "No card");
        assert.deepEqual(handIn(other).missing, ["C8 waiver no longer holds"]);
      }
      const changed = { ...item, description: "## Acceptance\n- C8: A tap opens the panel" };
      assert.strictEqual(ownerDecisionStatus(changed, decisions)[0]!.waives[0]!.state, "changed");
      assert.include(String(record(changed, check)), "earlier wording");
      assert.deepEqual(handIn(changed).missing, ["C8 waiver no longer holds"]);
    }).pipe(Effect.provide(layer())),
  );

  it.effect.each([
    "Do not skip keyboard checks.",
    "Do not skip keyboard checks or C9.",
    "This is limited to icon taps, as in C9.",
    "This does not cover keyboard checks.",
    "This is limited to icon taps.",
    "This applies to icon taps alone.",
    "This covers just icon taps.",
    "The exception concerns icon taps.",
  ])("requires keyboard evidence at hand-in for a C8 card saying %s", (limit) =>
    Effect.gen(function* () {
      const { item, decisions, status, revision, check, record } = yield* answerRunCard(
        `Waives C8. ${limit}`,
      );
      const cards = ownerCards(item, decisions);
      const criteria = reviewCriteria(item);
      assert.deepInclude(status.waives[0], { criterion: "C8", state: "part" });
      assert.include(status.waives[0]!.text, limit);
      const refused = record(item, check);
      assert.include(String(refused), "waives only part");
      assert.include(String(refused), limit);

      // A check recorded under the old whole reading must also fail revalidation.
      const previous = record(item, check, {
        ...cards,
        waivers: cards.waivers.map((waiver) => ({ ...waiver, state: "whole" as const })),
      });
      if (typeof previous === "string") return assert.fail(previous);
      assert.deepEqual(inspectionStatus(previous, revision, criteria, cards).missing, [
        "C8 waiver no longer holds",
      ]);
      const keyboard = {
        ...check,
        status: "passed",
        steps: "Focus the icon and press Enter",
        observed: "The panel stayed closed after keyboard activation",
        artifact: "icons.test.ts:12",
      } as const;
      assert.include(
        String(record(item, { ...keyboard, observed: "All tests passed" })),
        "distinct observed",
      );
      const checked = record(item, keyboard);
      if (typeof checked === "string") return assert.fail(checked);
      assert.isTrue(inspectionStatus(checked, revision, criteria, cards).ready);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("keeps an answer on its own item and its own run", () =>
    Effect.gen(function* () {
      const store = yield* setUp;
      const beta = ThreadId.make("vibe-item:beta:worker");
      yield* ask("r1", [keepTaps], beta);
      yield* answer("r1", keepTaps.label, 10, beta);
      assert.deepEqual(yield* waivers, []);
      yield* ask("r2");
      yield* answer("r2", keepTaps.label, 11);
      assert.deepEqual(yield* waivers, ["C2:part"]);
      const item = yield* getItem();
      const next = { ...item, scheduleRunCount: (item.scheduleRunCount ?? 0) + 1 };
      assert.deepEqual(ownerCards(next, yield* store.listOwnerDecisions(itemId)), {
        ids: [],
        waivers: [],
      });
    }).pipe(Effect.provide(layer())),
  );

  it.effect("lets a later instruction or card take the waiver back, never an earlier one", () =>
    Effect.gen(function* () {
      const store = yield* setUp;
      const item = yield* getItem();
      yield* ask("r1");
      yield* answer("r1", keepTaps.label);
      yield* applyOwnerInstruction(store, item, "C2 must hold", 9);
      yield* applyOwnerInstruction(store, item, "Make the icons larger", 11);
      yield* applyOwnerInstruction(store, item, "Waive C2", 11);
      assert.deepEqual(yield* waivers, ["C2:part"]);
      yield* applyOwnerInstruction(store, item, "C2 has to work after all", 12);
      assert.deepEqual(yield* waivers, ["C2:withdrawn"]);
      const decisions = yield* store.listOwnerDecisions(itemId);
      assert.include(
        ownerDecisionLines(item, decisions)!,
        "a later owner instruction took that back",
      );
      assert.isNull(ownerWaiverLines(item, decisions));

      yield* ask("r2");
      yield* answer("r2", keepTaps.label, 13);
      assert.deepEqual(yield* waivers, ["C2:withdrawn", "C2:part"]);
      yield* ask("r3", [{ label: "Fix it", description: "Does not waive C2." }]);
      yield* answer("r3", "Fix it", 14);
      assert.deepEqual(yield* waivers, ["C2:withdrawn", "C2:withdrawn"]);
    }).pipe(Effect.provide(layer())),
  );

  it.effect(
    "keeps the waiver when the owner confirms it, asks about it or answers another card",
    () =>
      Effect.gen(function* () {
        const store = yield* setUp;
        const item = yield* getItem();
        yield* ask("r1", [{ label: "Keep the taps", description: "Waives C2." }]);
        yield* answer("r1", "Keep the taps");
        for (const said of [
          "Yes, C2 is waived, don't ask again",
          "I already answered the C2 card.",
          "Why is C2 still blocked?",
        ])
          yield* applyOwnerInstruction(store, item, said, 11);
        yield* ask("r2", [{ label: "Blue icons", description: "C2 stays as you decided." }]);
        yield* answer("r2", "Blue icons", 12);
        assert.deepEqual(yield* waivers, ["C2:whole"]);
        const lines = ownerDecisionLines(item, yield* store.listOwnerDecisions(itemId))!;
        assert.include(lines, "Waives C2.");
        assert.notInclude(lines, "took that back");
        yield* applyOwnerInstruction(store, item, "Actually fix C2 instead of waiving it", 13);
        assert.deepEqual(yield* waivers, ["C2:withdrawn"]);
        const reversed = yield* store.listOwnerDecisions(itemId);
        assert.include(ownerDecisionLines(item, reversed)!, "took that back");
        assert.isNull(ownerWaiverLines(item, reversed));
      }).pipe(Effect.provide(layer())),
  );

  it.effect("never reports a storage failure for words that were already sent", () =>
    Effect.gen(function* () {
      const store = yield* setUp;
      const item = yield* getItem();
      yield* (yield* SqlClient.SqlClient)`DROP TABLE vibe_item_decisions`;
      yield* applyOwnerInstruction(store, item, "Forget the waiver", 11);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("applies a steer that overtook the answer", () =>
    Effect.gen(function* () {
      yield* setUp;
      const sql = yield* SqlClient.SqlClient;
      yield* ask("r1");
      const say = (id: string, text: string, extra: Record<string, unknown> = {}) =>
        sql<{ readonly sequence: number }>`
          INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version,
            event_type, occurred_at, actor_kind, payload_json, metadata_json)
          VALUES (${id}, 'thread', ${threadId}, (SELECT COUNT(*) FROM orchestration_events),
            'thread.message-sent', '2026-01-01T00:00:00.000Z', 'client',
            ${toJson({ messageId: id, role: "user", text, ...extra })}, '{}')
          RETURNING sequence`;
      const [first] = yield* say("note", "Hello");
      // Another chat's message and the board's own prompts are not the owner's words.
      yield* say("peer", "C2 must hold", { senderThreadId: "thread-9" });
      yield* say("vibe:work:acme", "C2 must hold");
      yield* answer("r1", keepTaps.label, first!.sequence);
      assert.deepEqual(yield* waivers, ["C2:part"]);
      yield* ask("r2");
      yield* say("vibe-steer:acme:1", "Actually C2 must hold");
      yield* answer("r2", keepTaps.label, first!.sequence);
      assert.include(yield* waivers, "C2:withdrawn");
    }).pipe(Effect.provide(layer())),
  );

  it.effect("gives Reviewer and Release the server's reading of the answer", () =>
    Effect.gen(function* () {
      const store = yield* setUp;
      yield* ask("r1", [keepTaps, fixTaps], reviewer);
      yield* answer("r1", keepTaps.label, 10, reviewer);
      const item = yield* getItem();
      const decisions = yield* store.listOwnerDecisions(itemId);
      const lines = ownerDecisionLines(item, decisions)!;
      assert.include(lines, "Reviewer asked (context only)");
      assert.include(lines, keepTaps.description);
      assert.include(lines, "Waives only this part of C2");
      assert.include(lines, "Verify the rest of C2");
      assert.include(ownerWaiverLines(item, decisions)!, "Owner waived part of C2");
      assert.isNull(ownerDecisionLines(item, []));
    }).pipe(Effect.provide(layer())),
  );
});

describe("whose answer it is", () => {
  it("counts only the owner's own surfaces", () => {
    for (const command of [
      "thread.user-input.respond:1",
      "thread.user-input.respond:vibe-board:1",
      "agent-call:1",
      "call-reply:1",
    ])
      assert.isTrue(isOwnerAnswerCommand(command), command);
    for (const command of [
      "server:agent-mode-answer:1",
      "consult-user-input:1",
      "server:other",
      // The retired Spark phone app is no longer one of the owner's surfaces.
      "spark-user-input:1",
      "mystery",
      null,
    ])
      assert.isFalse(isOwnerAnswerCommand(command), String(command));
    assert.isTrue(isOwnerInstructionMessageId("vibe-steer:acme:1"));
    assert.isTrue(isOwnerInstructionMessageId("8c0f"));
    for (const id of [
      "vibe:work:acme",
      "user-input-response:r1",
      "user-question-response:r1",
      "action-approval-response:r1",
    ])
      assert.isFalse(isOwnerInstructionMessageId(id), id);
  });

  it("never lets Agent mode answer a card that waives something", () => {
    for (const text of [
      "Waives C2.",
      "Waives the part of C2 about icon taps.",
      "C2 is waived.",
      "Waives C2 and C4.",
    ])
      assert.deepInclude(
        vibeQuestionDecision({
          requestId: "r1",
          questions: [
            {
              id: "taps",
              header: "Icons",
              question: "Which icons? (In brief)",
              options: [
                { label: "Keep them (Recommended)", description: text },
                { label: "Fix them", description: "" },
              ],
            },
          ],
        }),
        { kind: "owner", reason: "owner-decision" },
        text,
      );
  });
});
