// @effect-diagnostics nodeBuiltinImport:off - Tests use a temporary SQLite database.
import * as NodePath from "node:path";

import {
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ORCHESTRATOR_THREAD_ID,
  ThreadId,
  VibeHostResourceName,
  VibeItemId,
  VibeResourceLeaseId,
  VibeReviewId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { makeRemoteThreadId } from "@t3tools/shared/relayedEnvironments";
import { findVibeStuckWaits } from "@t3tools/shared/vibe";
import { describeVibeAttention } from "@t3tools/shared/vibeAttention";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { ownerCards } from "./ownerDecisions.ts";
import {
  buildServerLayer,
  callMergeWait,
  finishTurn,
  type HarnessWorld,
  makeWorld,
  model,
  orchestratorSends,
  projectA,
  withTempRepos,
} from "./testing/waitHarness.ts";
import { VibeBoards } from "./VibeBoards.ts";
import { VibeScheduler } from "./VibeScheduler.ts";
import { waitRefusal } from "./waits.ts";

const START = Date.parse("2026-06-01T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const RESULTS = ThreadId.make("chat-results");
const OTHER = ThreadId.make("chat-other");
const STEERING = ThreadId.make("chat-steering");
const steering = { kind: "chat" as const, threadId: STEERING, title: "Planning" };
const SENTENCE = "ten scans are still running";
const CRITERIA = "## Acceptance criteria\n- The page loads\n- The ten scans pass\n- The menu opens";

const chatTarget = (threadId: ThreadId, title: string) => ({
  kind: "chat" as const,
  chat: { threadId, title, environmentId: null, computer: null },
});
const results = chatTarget(RESULTS, "Test results");

/** Adds an ordinary chat, which a ticket can wait for. */
const addChat = (world: HarnessWorld, threadId: ThreadId, title: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = at(START);
    world.shells.set(threadId, {
      id: threadId,
      projectId: projectA,
      title,
      modelSelection: model,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      latestTurn: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      session: null,
      latestUserMessageAt: null,
      pendingWork: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      settledAt: null,
      settledOverride: null,
      isSideChat: false,
      sideChatParentThreadId: null,
    });
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
        created_at, updated_at
      ) VALUES (
        ${threadId}, ${projectA}, ${title}, '{}', 'full-access', 'default', ${now}, ${now}
      )
    `;
  });

/** Runs the board until nothing is left to do: one pass starts a ticket, the next sends its prompt. */
const steadyScheduler = Effect.gen(function* () {
  const store = yield* VibeStore;
  const scheduler = yield* VibeScheduler;
  // The stand-in providers stop at once, which a real one reports back.
  const stopped = Effect.flatMap(
    store.listPendingInterrupts(projectA),
    Effect.forEach(({ threadId, commandId }) =>
      store.recordInterruptOutcome({ threadId, commandId, stopped: true, dispatchFailed: false }),
    ),
  );
  const pass = Effect.andThen(stopped, scheduler.drain);
  return { drain: pass.pipe(Effect.andThen(pass), Effect.andThen(pass)) };
});

const setUp = (world: HarnessWorld, slots = 1) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    yield* runMigrations();
    yield* addChat(world, RESULTS, "Test results");
    yield* addChat(world, OTHER, "Side work");
    yield* addChat(world, STEERING, "Planning");
    const boards = yield* VibeBoards;
    yield* boards.updateBoard({
      projectId: projectA,
      status: "running",
      maxConcurrentAgents: NonNegativeInt.make(slots),
    });
    return { boards, scheduler: yield* steadyScheduler, store: yield* VibeStore };
  });

const addItem = (title: string, description = CRITERIA) =>
  Effect.flatMap(VibeBoards, (boards) =>
    boards.createItem({ projectId: projectA, title, description }),
  );

const record = (itemId: VibeItemId) =>
  Effect.flatMap(VibeStore, (store) => Effect.map(store.getItem(itemId), Option.getOrThrow));

const workerOf = (itemId: VibeItemId) =>
  Effect.map(record(itemId), ({ workerThreadId }) => {
    assert.ok(workerThreadId, "the ticket has a Builder");
    return workerThreadId;
  });

/** The prompts a chat was sent, oldest first. */
const promptsTo = (world: HarnessWorld, threadId: ThreadId) =>
  world.commands.flatMap((command) =>
    command.type === "thread.turn.start" && command.threadId === threadId
      ? [command.message.text]
      : [],
  );

const occurrences = (texts: ReadonlyArray<string>, part: string) =>
  texts.join("\n").split(part).length - 1;

let nextMessage = 0;
/** What another chat's message to `to` comes to: kept, or sent on as usual. */
const writeTo = (to: ThreadId, from: ThreadId, title: string, text: string) =>
  Effect.gen(function* () {
    const boards = yield* VibeBoards;
    nextMessage += 1;
    return yield* boards.relayToBuilder(
      {
        threadId: to,
        messageId: MessageId.make(`message-${nextMessage}`),
        senderThreadId: from,
        senderTitle: title,
        text,
      },
      Effect.succeed("sent as usual" as const),
    );
  });

/** Runs one scenario on a fresh board with a stand-in for every chat. */
const scenario = <E>(
  run: (
    world: HarnessWorld,
  ) => Effect.Effect<void, E, Layer.Success<ReturnType<typeof buildServerLayer>>>,
) =>
  withTempRepos(({ rootA, rootB }) => {
    const world = makeWorld(rootA, rootB);
    return run(world).pipe(Effect.provide(buildServerLayer({ world, runtimeEpoch: "epoch-1" })));
  });

describe("a ticket that waits for a chat", () => {
  it.effect("gives up its slot and device, and goes on by itself with each message once", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { boards, scheduler, store } = yield* setUp(world);
        yield* boards.updateBoard({
          projectId: projectA,
          hostResources: [
            { name: VibeHostResourceName.make("Simulator"), capacity: NonNegativeInt.make(1) },
          ],
        });
        const waiting = yield* addItem("Publish the report");
        const behind = yield* addItem("Add a menu");
        yield* scheduler.drain;
        const builder = yield* workerOf(waiting.itemId);
        const lease = yield* boards.requestResourceLease({
          threadId: builder,
          resource: "Simulator",
        });
        assert.strictEqual(lease.status, "granted");

        const { result } = yield* callMergeWait(builder, {
          action: "wait",
          chatThreadId: RESULTS,
          reason: SENTENCE,
          criteria: ["C2"],
        });
        assert.strictEqual(result.status, "waiting");
        assert.include(result.detail, "AGENT_STOP");
        assert.include(result.detail, builder, "the Builder can tell the chat where to write");
        finishTurn(world, builder);

        const shown = (yield* boards.snapshot(projectA)).items.find(
          (item) => item.itemId === waiting.itemId,
        );
        assert.strictEqual(shown?.status, "waiting-merge");
        assert.isNull(shown?.attention ?? null);
        assert.isUndefined(shown?.mergeWait);
        assert.deepStrictEqual(shown?.wait, {
          target: { kind: "chat", threadId: RESULTS, title: "Test results" },
          sentence: SENTENCE,
          setBy: { kind: "builder" },
          setAt: at(START),
          latestAt: at(START + 24 * HOUR),
          criteria: [{ id: "C2", text: "The ten scans pass" }],
          state: "waiting",
        });
        assert.isEmpty((yield* boards.slotHolders()).map(({ itemId }) => itemId));

        // Its slot goes to the next ticket.
        yield* scheduler.drain;
        assert.strictEqual((yield* record(behind.itemId)).status, "working");
        const freed = yield* boards.requestResourceLease({
          threadId: yield* workerOf(behind.itemId),
          resource: "Simulator",
        });
        assert.strictEqual(freed.status, "granted", "the waiting ticket gave its device up");

        // Another chat's message is kept, and the ticket still waits.
        assert.deepStrictEqual(yield* writeTo(builder, OTHER, "Side work", "The colour is blue."), {
          held: true,
          itemTitle: "Publish the report",
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* record(waiting.itemId)).status, "waiting-merge");
        assert.lengthOf(promptsTo(world, builder), 1);

        // The named chat ends the wait, but the board has no free slot yet.
        yield* writeTo(builder, RESULTS, "Test results", "All ten scans passed.");
        yield* scheduler.drain;
        assert.strictEqual((yield* record(waiting.itemId)).status, "waiting-merge");
        assert.lengthOf(promptsTo(world, builder), 1);
        assert.deepStrictEqual(
          (yield* boards.slotHolders()).map(({ itemId }) => itemId),
          [behind.itemId],
        );

        // The other ticket makes room, so this one goes on.
        yield* boards.setWait(
          { itemId: behind.itemId, request: { target: results, sentence: "the menu labels" } },
          { kind: "owner" },
        );
        yield* scheduler.drain;
        assert.strictEqual((yield* record(waiting.itemId)).status, "working");
        const prompts = promptsTo(world, builder);
        assert.lengthOf(prompts, 2);
        const resumed = prompts[1]!;
        assert.include(resumed, `You were waiting for Test results chat (${SENTENCE})`);
        assert.include(resumed, "> All ten scans passed.");
        assert.include(resumed, "> The colour is blue.");
        assert.include(resumed, "not from the owner");
        assert.strictEqual(occurrences(prompts, "All ten scans passed."), 1);
        assert.strictEqual(occurrences(prompts, "The colour is blue."), 1);
        assert.isTrue(Option.isNone(yield* store.getMergeWait(waiting.itemId)));

        // Working again, it is written to as usual.
        assert.deepStrictEqual(yield* writeTo(builder, OTHER, "Side work", "And the font?"), {
          held: false,
          sent: "sent as usual",
        });
      }),
    ),
  );

  it.effect("only the named chat on the named computer ends the wait", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { boards, scheduler } = yield* setUp(world);
        const item = yield* addItem("Publish the report");
        yield* scheduler.drain;
        const builder = yield* workerOf(item.itemId);
        const studio = EnvironmentId.make("env-studio");
        yield* boards.requestWait({
          threadId: builder,
          request: {
            target: {
              kind: "chat",
              chat: {
                threadId: RESULTS,
                title: "Test results",
                environmentId: studio,
                computer: "Studio Mac",
              },
            },
            sentence: SENTENCE,
          },
        });

        finishTurn(world, builder);

        // The same id on this computer, and on a third one, is another chat.
        yield* writeTo(builder, RESULTS, "Test results", "From here.");
        yield* writeTo(
          builder,
          makeRemoteThreadId(EnvironmentId.make("env-office"), RESULTS),
          "Test results (Office PC)",
          "From the office.",
        );
        yield* scheduler.drain;
        assert.strictEqual((yield* record(item.itemId)).status, "waiting-merge");

        yield* writeTo(
          builder,
          makeRemoteThreadId(studio, RESULTS, 2),
          "Test results (Studio Mac)",
          "From the studio.",
        );
        yield* scheduler.drain;
        assert.strictEqual((yield* record(item.itemId)).status, "working");
        const resumed = promptsTo(world, builder).at(-1)!;
        assert.include(resumed, "You were waiting for Test results chat on Studio Mac");
        for (const text of ["> From here.", "> From the office.", "> From the studio."]) {
          assert.include(resumed, text);
        }
        assert.include(resumed, "environmentId env-studio", "the Builder can answer that chat");
      }),
    ),
  );

  it.effect("goes on when the Orchestrator it waits for answers with its own tool", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { boards, scheduler, store } = yield* setUp(world);
        yield* addChat(world, ORCHESTRATOR_THREAD_ID, "Orchestrator");
        const waiting = yield* addItem("Publish the report");
        const behind = yield* addItem("Add a menu");
        yield* scheduler.drain;
        const builder = yield* workerOf(waiting.itemId);
        yield* callMergeWait(builder, {
          action: "wait",
          chatThreadId: ORCHESTRATOR_THREAD_ID,
          reason: SENTENCE,
        });
        finishTurn(world, builder);
        yield* scheduler.drain;
        assert.strictEqual((yield* record(behind.itemId)).status, "working");

        // The board's only slot is taken, so its answers are kept and start nothing.
        for (const text of ["All ten passed.", "The log is attached."]) {
          const sent = yield* orchestratorSends(world, builder, text);
          assert.deepInclude(sent, { action: "send_to_thread", delivered: false });
          assert.include("detail" in sent ? sent.detail : "", "do not send it again");
        }
        yield* scheduler.drain;
        const row = Option.getOrThrow(yield* store.getMergeWait(waiting.itemId));
        assert.strictEqual(row.state, "ready");
        assert.strictEqual(row.outcome, "message");
        assert.lengthOf(yield* store.listHeldMessages(waiting.itemId), 2);
        assert.lengthOf(promptsTo(world, builder), 1);
        assert.deepStrictEqual(
          (yield* boards.slotHolders()).map(({ itemId }) => itemId),
          [behind.itemId],
        );

        yield* boards.setWait(
          { itemId: behind.itemId, request: { target: results, sentence: "the menu labels" } },
          { kind: "owner" },
        );
        yield* scheduler.drain;
        const prompts = promptsTo(world, builder);
        assert.lengthOf(prompts, 2);
        assert.include(prompts[1], `You were waiting for Orchestrator chat (${SENTENCE})`);
        assert.include(prompts[1], "> All ten passed.");
        assert.include(prompts[1], "> The log is attached.");

        // This one waits for another chat, so what the Orchestrator posts for the person arrives at
        // once, as if they had typed it, and the wait goes on.
        const other = yield* workerOf(behind.itemId);
        finishTurn(world, other);
        const before = promptsTo(world, other).length;
        assert.deepInclude(yield* orchestratorSends(world, other, "Use blue."), {
          delivered: true,
        });
        assert.strictEqual(promptsTo(world, other).at(-1), "Use blue.");
        assert.lengthOf(promptsTo(world, other), before + 1);
        assert.strictEqual(
          Option.getOrThrow(yield* store.getMergeWait(behind.itemId)).state,
          "waiting",
        );
      }),
    ),
  );

  it.effect("the Orchestrator may answer while it works for another computer", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { boards, scheduler, store } = yield* setUp(world, 2);
        yield* addChat(world, ORCHESTRATOR_THREAD_ID, "Orchestrator");
        const waiting = yield* addItem("Publish the report");
        const other = yield* addItem("Add a menu");
        yield* scheduler.drain;
        const builder = yield* workerOf(waiting.itemId);
        const otherBuilder = yield* workerOf(other.itemId);
        for (const [itemId, target] of [
          [waiting.itemId, chatTarget(ORCHESTRATOR_THREAD_ID, "Orchestrator")],
          [other.itemId, results],
        ] as const) {
          yield* boards.setWait({ itemId, request: { target, sentence: SENTENCE } }, steering);
        }
        yield* scheduler.drain;
        finishTurn(world, builder);
        finishTurn(world, otherBuilder);
        const far = makeRemoteThreadId(EnvironmentId.make("env-studio"), ORCHESTRATOR_THREAD_ID);

        // It speaks for that computer, not for the person here, so this counts as any chat's message.
        const prompts = promptsTo(world, otherBuilder).length;
        assert.deepInclude(yield* orchestratorSends(world, otherBuilder, "Use blue.", [far]), {
          delivered: false,
        });
        assert.lengthOf(promptsTo(world, otherBuilder), prompts);
        assert.strictEqual(
          Option.getOrThrow(yield* store.getMergeWait(other.itemId)).state,
          "waiting",
        );

        yield* orchestratorSends(world, builder, "All ten passed.", [far]);
        const [kept] = yield* store.listHeldMessages(waiting.itemId);
        assert.strictEqual(kept?.senderThreadId, far, "it keeps the sender approvals read");
        yield* scheduler.drain;
        assert.strictEqual((yield* record(waiting.itemId)).status, "working");
        assert.include(promptsTo(world, builder).at(-1), "> All ten passed.");
      }),
    ),
  );

  it.effect("goes on after a restart of Solla, with a message that came before it", () =>
    withTempRepos(({ tmp, rootA, rootB }) => {
      const world = makeWorld(rootA, rootB);
      const databasePath = NodePath.join(tmp, "state.sqlite");
      return Effect.gen(function* () {
        const ids = yield* Effect.gen(function* () {
          const { boards, scheduler } = yield* setUp(world, 2);
          const written = yield* addItem("Publish the report");
          const silent = yield* addItem("Translate the report");
          const queued = yield* addItem("Add a menu");
          yield* boards.setWait(
            { itemId: queued.itemId, request: { target: results, sentence: "the menu labels" } },
            steering,
          );
          yield* scheduler.drain;
          for (const { itemId } of [written, silent]) {
            const threadId = yield* workerOf(itemId);
            yield* boards.requestWait({
              threadId,
              request: { target: results, sentence: SENTENCE },
            });
            finishTurn(world, threadId);
          }
          yield* writeTo(yield* workerOf(written.itemId), RESULTS, "Test results", "Report is in.");
          return { written: written.itemId, silent: silent.itemId, queued: queued.itemId };
        }).pipe(Effect.provide(buildServerLayer({ world, databasePath, runtimeEpoch: "epoch-1" })));

        yield* Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* steadyScheduler;
          yield* scheduler.drain;
          assert.strictEqual((yield* record(ids.written)).status, "working");
          const builder = yield* workerOf(ids.written);
          assert.strictEqual(occurrences(promptsTo(world, builder), "Report is in."), 1);

          const items = (yield* boards.snapshot(projectA)).items;
          const silent = items.find(({ itemId }) => itemId === ids.silent);
          assert.strictEqual(silent?.status, "waiting-merge");
          assert.strictEqual(silent?.wait?.sentence, SENTENCE);
          const queued = items.find(({ itemId }) => itemId === ids.queued);
          assert.strictEqual(queued?.status, "queued");
          assert.deepStrictEqual(queued?.wait?.setBy, steering);

          yield* writeTo(yield* workerOf(ids.silent), RESULTS, "Test results", "Second one is in.");
          yield* scheduler.drain;
          assert.strictEqual((yield* record(ids.silent)).status, "working");
        }).pipe(Effect.provide(buildServerLayer({ world, databasePath, runtimeEpoch: "epoch-2" })));
      });
    }),
  );

  it.effect("keeps the message when Solla closes just as the prompt that carries it is sent", () =>
    withTempRepos(({ tmp, rootA, rootB }) => {
      const world = makeWorld(rootA, rootB);
      const databasePath = NodePath.join(tmp, "state.sqlite");
      return Effect.gen(function* () {
        const { itemId, builder } = yield* Effect.gen(function* () {
          const { boards, scheduler } = yield* setUp(world);
          const item = yield* addItem("Publish the report");
          yield* scheduler.drain;
          const threadId = yield* workerOf(item.itemId);
          yield* boards.requestWait({ threadId, request: { target: results, sentence: SENTENCE } });
          finishTurn(world, threadId);
          yield* writeTo(threadId, RESULTS, "Test results", "Report is in.");
          world.loseTurns = true;
          yield* scheduler.drain;
          assert.strictEqual((yield* record(item.itemId)).status, "working");
          return { itemId: item.itemId, builder: threadId };
        }).pipe(Effect.provide(buildServerLayer({ world, databasePath, runtimeEpoch: "epoch-1" })));
        assert.strictEqual(occurrences(promptsTo(world, builder), "Report is in."), 0);

        world.loseTurns = false;
        yield* Effect.gen(function* () {
          const scheduler = yield* steadyScheduler;
          for (let pass = 0; pass < 4; pass += 1) {
            yield* TestClock.adjust(10 * MINUTE);
            yield* scheduler.drain;
          }
          assert.strictEqual((yield* record(itemId)).status, "working");
          assert.isAtLeast(occurrences(promptsTo(world, builder), "Report is in."), 1);
          const sent = world.commands.flatMap((command) =>
            command.type === "thread.turn.start" && command.message.text.includes("Report is in.")
              ? [command.message.messageId]
              : [],
          );
          assert.lengthOf([...new Set(sent)], 1, "a prompt sent again is the same message");
        }).pipe(Effect.provide(buildServerLayer({ world, databasePath, runtimeEpoch: "epoch-2" })));
      });
    }),
  );

  it.effect("goes to Needs you when its time is up or the chat is gone, saying what to do", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { boards, scheduler } = yield* setUp(world, 4);
        const sql = yield* SqlClient.SqlClient;
        const day = yield* addItem("Waits a day");
        const short = yield* addItem("Waits two hours");
        const archived = yield* addItem("Waits for a chat that is archived");
        const deleted = yield* addItem("Waits for a chat that is deleted");
        yield* scheduler.drain;
        yield* boards.setWait(
          { itemId: day.itemId, request: { target: results, sentence: `${SENTENCE}.` } },
          steering,
        );
        yield* boards.setWait(
          {
            itemId: short.itemId,
            request: { target: results, sentence: SENTENCE, latestAt: at(START + 2 * HOUR) },
          },
          steering,
        );
        yield* boards.setWait(
          {
            itemId: archived.itemId,
            request: { target: chatTarget(OTHER, "Side work"), sentence: "the colours" },
          },
          steering,
        );
        yield* boards.setWait(
          {
            itemId: deleted.itemId,
            request: { target: chatTarget(STEERING, "Planning"), sentence: "the plan" },
          },
          { kind: "owner" },
        );
        const stopOf = (itemId: VibeItemId) =>
          Effect.map(record(itemId), ({ status, attention }) =>
            status === "needs-you" ? (attention?.message ?? "") : status,
          );
        /** What the card, the banner, notifications and calls say about it. */
        const cardOf = (itemId: VibeItemId) =>
          Effect.map(record(itemId), ({ attention }) =>
            attention ? describeVibeAttention(attention).sentence : null,
          );

        yield* sql`UPDATE projection_threads SET archived_at = ${at(START)} WHERE thread_id = ${OTHER}`;
        yield* sql`UPDATE projection_threads SET deleted_at = ${at(START)} WHERE thread_id = ${STEERING}`;
        yield* scheduler.drain;
        assert.strictEqual(
          yield* stopOf(archived.itemId),
          "This ticket was waiting for the Side work chat, but that chat was archived, so no answer can come from it. What was missing: the colours. Get the answer another way and tell the Builder, or choose Retry to go on without it.",
        );
        assert.strictEqual(
          yield* cardOf(archived.itemId),
          "The Side work chat this ticket waited for was archived, so get the answer another way, then retry.",
        );
        assert.include(yield* stopOf(deleted.itemId), "that chat was deleted");
        assert.strictEqual(yield* stopOf(short.itemId), "waiting-merge");

        yield* TestClock.adjust(2 * HOUR);
        yield* scheduler.drain;
        assert.include(
          yield* stopOf(short.itemId),
          "This ticket waited 2 hours for the Test results chat, and nothing came. What was missing: ten scans are still running.",
        );
        assert.strictEqual(
          yield* cardOf(short.itemId),
          "This ticket waited 2 hours for the Test results chat and nothing came, so check on it, then retry.",
        );
        assert.strictEqual(yield* stopOf(day.itemId), "waiting-merge");

        yield* TestClock.adjust(22 * HOUR);
        yield* scheduler.drain;
        assert.include(yield* stopOf(day.itemId), "waited 24 hours");
        assert.include(yield* stopOf(day.itemId), "choose Retry to go on.");
      }),
    ),
  );

  it.effect("is refused when it could never end, or when the message is already here", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { boards, scheduler } = yield* setUp(world);
        const sql = yield* SqlClient.SqlClient;
        const item = yield* addItem("Publish the report");
        const queued = yield* addItem("Add a menu");
        yield* scheduler.drain;
        const builder = yield* workerOf(item.itemId);
        const refusal = (input: Omit<Parameters<typeof callMergeWait>[1], "action">) =>
          Effect.map(
            Effect.flip(callMergeWait(builder, { action: "wait", ...input })),
            ({ detail }) => detail,
          );

        assert.include(yield* refusal({}), "exactly one of itemId, chatThreadId or until");
        assert.include(
          yield* refusal({ chatThreadId: RESULTS, itemId: queued.itemId }),
          "exactly one of",
        );
        assert.include(yield* refusal({ chatThreadId: RESULTS }), "one plain sentence");
        assert.include(
          yield* refusal({ chatThreadId: ThreadId.make("chat-unknown"), reason: SENTENCE }),
          "No such open chat",
        );
        assert.include(
          yield* refusal({ chatThreadId: builder, reason: SENTENCE }),
          "one of this ticket's own chats",
        );
        assert.include(
          yield* refusal({ chatThreadId: RESULTS, reason: SENTENCE, criteria: ["C9"] }),
          "no criterion C9",
        );
        assert.include(
          yield* refusal({ until: at(START - MINUTE), reason: SENTENCE }),
          "in the future",
        );
        assert.include(
          yield* refusal({ until: at(START + 31 * 24 * HOUR), reason: SENTENCE }),
          "30 days at most",
        );
        assert.include(
          yield* refusal({ until: "2026-06-02T09:00", reason: SENTENCE }),
          "with its time zone",
        );

        // Two tickets whose chats wait for each other would both wait for ever.
        yield* boards.setWait(
          { itemId: queued.itemId, request: { target: { kind: "item", itemId: item.itemId } } },
          steering,
        );
        assert.include(yield* refusal({ itemId: queued.itemId }), "cycle");

        yield* sql`
          INSERT INTO thread_work_obligations
            (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
              created_at, updated_at)
          VALUES ('early', ${builder}, 'turn-start:early', 'active-turn-recovery', 'pending',
            'mock-provider', ${at(START)}, ${at(START)})
        `;
        assert.include(
          yield* refusal({ chatThreadId: RESULTS, reason: SENTENCE }),
          "already arrived",
        );
        assert.strictEqual((yield* record(item.itemId)).status, "working");
      }),
    ),
  );
});

describe("a wait that ran out", () => {
  it.effect("tells the owner once, and Retry starts the ticket, also one that never ran", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { boards, scheduler, store } = yield* setUp(world, 2);
        const started = yield* addItem("Publish the report");
        yield* scheduler.drain;
        const queued = yield* addItem("Add a menu");
        const request = { target: results, sentence: SENTENCE, latestAt: at(START + HOUR) };
        for (const { itemId } of [started, queued]) {
          yield* boards.setWait({ itemId, request }, steering);
        }
        yield* scheduler.drain;
        assert.strictEqual((yield* record(started.itemId)).status, "waiting-merge");
        assert.strictEqual((yield* record(queued.itemId)).status, "queued");
        // Every alert about a ticket that needs the owner is read from this list.
        assert.isEmpty(yield* store.attentionItems());

        yield* TestClock.adjust(HOUR);
        yield* scheduler.drain;
        const alerts = yield* store.attentionItems();
        assert.sameMembers(
          alerts.map(({ itemId }) => itemId),
          [started.itemId, queued.itemId],
        );
        yield* TestClock.adjust(MINUTE);
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* store.attentionItems(), alerts);

        for (const { itemId } of [started, queued]) {
          assert.isTrue(Option.isNone(yield* store.getMergeWait(itemId)));
          const detail = yield* boards.itemDetail(itemId);
          assert.lengthOf(
            detail.notes.filter(({ text }) => text.startsWith("Needs you:")),
            1,
          );
          yield* boards.retryItem(itemId, "end");
        }
        yield* scheduler.drain;
        assert.strictEqual((yield* record(started.itemId)).status, "working");
        assert.strictEqual((yield* record(queued.itemId)).status, "working");
        assert.isEmpty(yield* store.attentionItems());
      }),
    ),
  );
});

describe("a ticket that waits for a time", () => {
  it.effect("goes on when the time comes, also while Solla was closed", () =>
    withTempRepos(({ tmp, rootA, rootB }) => {
      const world = makeWorld(rootA, rootB);
      const databasePath = NodePath.join(tmp, "state.sqlite");
      return Effect.gen(function* () {
        const itemId = yield* Effect.gen(function* () {
          const { scheduler } = yield* setUp(world);
          const item = yield* addItem("Publish the report");
          yield* scheduler.drain;
          const builder = yield* workerOf(item.itemId);
          yield* callMergeWait(builder, {
            action: "wait",
            until: at(START + 3 * HOUR),
            reason: "the nightly build is not done",
          });
          finishTurn(world, builder);
          yield* TestClock.adjust(HOUR);
          yield* scheduler.drain;
          assert.strictEqual((yield* record(item.itemId)).status, "waiting-merge");
          return item.itemId;
        }).pipe(Effect.provide(buildServerLayer({ world, databasePath, runtimeEpoch: "epoch-1" })));

        yield* TestClock.adjust(5 * HOUR);
        yield* Effect.gen(function* () {
          const scheduler = yield* steadyScheduler;
          yield* scheduler.drain;
          const resumed = yield* record(itemId);
          assert.strictEqual(resumed.status, "working");
          const prompt = promptsTo(world, yield* workerOf(itemId)).at(-1)!;
          assert.include(
            prompt,
            "You were waiting for 2026-06-01 15:00 UTC (the nightly build is not done). That time has come.",
          );
        }).pipe(Effect.provide(buildServerLayer({ world, databasePath, runtimeEpoch: "epoch-2" })));
      });
    }),
  );
});

describe("a queued ticket that waits", () => {
  it.effect("is passed over, keeps its place, and starts by itself when the wait ends", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { boards, scheduler } = yield* setUp(world);
        const waiting = yield* addItem("Publish the report");
        const second = yield* addItem("Add a menu");
        const third = yield* addItem("Fix the footer");
        const shown = yield* boards.setWait(
          { itemId: waiting.itemId, request: { target: results, sentence: SENTENCE } },
          steering,
        );
        assert.strictEqual(shown.status, "queued");
        assert.deepStrictEqual(shown.wait?.setBy, steering);
        assert.include(
          (yield* Effect.flip(boards.startItem(waiting.itemId))).message,
          "wait",
          "Start does not skip the wait",
        );

        yield* scheduler.drain;
        assert.strictEqual((yield* record(waiting.itemId)).status, "queued");
        assert.strictEqual((yield* record(second.itemId)).status, "working");

        // Nothing is held up, so no card asks for Start.
        const { items } = yield* boards.snapshot(projectA);
        assert.isFalse(
          findVibeStuckWaits({
            items,
            boardStatus: "running",
            autoDequeue: false,
            nowMs: START,
          }).has(waiting.itemId),
        );

        // It survives a paused board and a new wait replaces the old one.
        yield* boards.updateBoard({ projectId: projectA, status: "paused" });
        yield* scheduler.drain;
        yield* boards.updateBoard({ projectId: projectA, status: "running" });
        const changed = yield* boards.setWait(
          {
            itemId: waiting.itemId,
            request: {
              target: { kind: "time", at: at(START + HOUR) },
              sentence: "the server moves",
            },
          },
          { kind: "owner" },
        );
        assert.strictEqual(changed.wait?.target.kind, "time");
        assert.deepStrictEqual(changed.wait?.setBy, { kind: "owner" });

        yield* TestClock.adjust(HOUR);
        yield* scheduler.drain;
        const released = (yield* boards.snapshot(projectA)).items.find(
          (item) => item.itemId === waiting.itemId,
        );
        assert.isNull(released?.wait ?? null);

        // A free slot goes to it first, since it kept its place.
        yield* boards.setWait(
          { itemId: second.itemId, request: { target: results, sentence: "the labels" } },
          steering,
        );
        yield* scheduler.drain;
        assert.strictEqual((yield* record(waiting.itemId)).status, "working");
        assert.strictEqual((yield* record(third.itemId)).status, "queued");
      }),
    ),
  );
});

describe("ending a wait", () => {
  it.effect("a steering chat parks a running Builder and lets it go on without skipping", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { boards, scheduler, store } = yield* setUp(world);
        const item = yield* addItem("Publish the report");
        yield* scheduler.drain;
        const builder = yield* workerOf(item.itemId);
        yield* boards.setWait(
          {
            itemId: item.itemId,
            request: { target: results, sentence: SENTENCE, criteria: ["C2"] },
          },
          steering,
        );
        assert.isTrue(
          world.commands.some(
            (command) => command.type === "thread.turn.interrupt" && command.threadId === builder,
          ),
        );
        assert.strictEqual((yield* record(item.itemId)).status, "waiting-merge");

        yield* boards.clearMergeWait(item.itemId, steering);
        yield* scheduler.drain;
        assert.strictEqual((yield* record(item.itemId)).status, "working");
        assert.include(
          promptsTo(world, builder).at(-1)!,
          "That wait was ended without skipping any check.",
        );
        assert.isEmpty(yield* store.listOwnerDecisions(item.itemId));
      }),
    ),
  );

  it.effect("Continue anyway waives exactly the checks the owner was shown", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { boards, scheduler, store } = yield* setUp(world);
        const item = yield* addItem("Publish the report");
        yield* scheduler.drain;
        const builder = yield* workerOf(item.itemId);
        yield* callMergeWait(builder, {
          action: "wait",
          chatThreadId: RESULTS,
          reason: SENTENCE,
          criteria: ["C2"],
        });
        finishTurn(world, builder);
        const { itemId } = item;
        const stale = (input: { expectedSetAt: string; criteria: ReadonlyArray<string> }) =>
          Effect.map(
            Effect.flip(boards.continueAnyway({ itemId, ...input } as never)),
            ({ message }) => message,
          );
        assert.include(
          yield* stale({ expectedSetAt: at(START - MINUTE), criteria: ["C2"] }),
          "changed while you looked at it",
        );
        assert.include(
          yield* stale({ expectedSetAt: at(START), criteria: ["C2", "C3"] }),
          "changed while you looked at it",
        );

        yield* boards.continueAnyway({
          itemId,
          expectedSetAt: at(START) as never,
          criteria: ["C2"],
        });
        const cards = ownerCards(yield* record(itemId), yield* store.listOwnerDecisions(itemId));
        assert.deepStrictEqual(
          cards.waivers.map(({ criterion, state }) => ({ criterion, state })),
          [{ criterion: "C2", state: "whole" }],
        );
        yield* scheduler.drain;
        const resumed = promptsTo(world, builder).at(-1)!;
        assert.include(resumed, "The owner chose to go on without it and waived C2.");
        assert.include(resumed, "Every other check still counts.");
        assert.strictEqual((yield* record(itemId)).status, "working");
        assert.include(
          yield* stale({ expectedSetAt: at(START), criteria: ["C2"] }),
          "no longer waits",
        );
      }),
    ),
  );

  it.effect(
    "refuses putting a Reviewer-owned waiting-resource item into a Builder wait while still allowing a Builder-owned waiting-resource item",
    () =>
      scenario((world) =>
        Effect.gen(function* () {
          const { boards, store } = yield* setUp(world);
          const now = IsoDateTime.make(at(START));
          const gpu = VibeHostResourceName.make("GPU");
          yield* boards.updateBoard({
            projectId: projectA,
            hostResources: [{ name: gpu, mode: "percentage", capacity: NonNegativeInt.make(90) }],
          });
          const item = yield* addItem("Verify lighting under GPU contention");
          const reviewId = VibeReviewId.make("rev-waiting-resource-1");
          const reviewerThreadId = ThreadId.make(`vibe-review:${item.itemId}`);
          const workerThreadId = ThreadId.make(`vibe-item:${item.itemId}`);

          // Builder-owned waiting-resource item (activeReviewId === null) is still allowed to wait.
          const builderWaitRow = {
            ...(yield* record(item.itemId)),
            status: "waiting-resource" as const,
            workerThreadId,
            activeReviewId: null,
            resumeReviewId: null,
            updatedAt: now,
          };
          assert.strictEqual(waitRefusal(builderWaitRow), null);

          // Reviewer-owned waiting-resource item (activeReviewId !== null) MUST be refused.
          yield* store.insertReview({
            reviewId,
            itemId: item.itemId,
            round: 1,
            reviewerThreadId,
            status: "running",
            targetGrade: "A+",
            grades: [],
            summary: null,
            reviewedCommit: "abc1234",
            workspaceFingerprint: null,
            promptMessageId: MessageId.make("vibe-prompt:review:1"),
            promptDispatchedAt: now,
            promptAttempts: 0,
            nudgedAt: null,
            evidence: null,
            fastMode: false,
            createdAt: now,
            completedAt: null,
          });
          const reviewerWaitRow = {
            ...builderWaitRow,
            activeReviewId: reviewId,
            submittedAt: now,
            reviewRound: 1,
          };
          yield* store.saveItem(reviewerWaitRow);
          yield* store.insertResourceLease({
            leaseId: VibeResourceLeaseId.make("lease-rev-wait-refusal"),
            resourceKey: "gpu",
            resourceName: gpu,
            projectId: projectA,
            itemId: item.itemId,
            threadId: reviewerThreadId,
            state: "waiting",
            origin: "on-demand",
            amount: 50,
            unit: "percent",
            processToken: null,
            holderEpoch: null,
            processObserved: false,
            requestedAt: now,
            grantedAt: null,
          });

          const refusal = waitRefusal(reviewerWaitRow);
          assert.isNotNull(refusal);
          assert.include(refusal!, "review");

          const err = yield* Effect.flip(
            boards.setWait(
              {
                itemId: item.itemId,
                request: { target: results, sentence: SENTENCE },
              },
              { kind: "owner" },
            ),
          );
          assert.strictEqual(err._tag, "VibeInvalidRequestError");

          // Open review, activeReviewId, waiting-resource status, and lease remain untouched.
          const after = yield* record(item.itemId);
          assert.strictEqual(after.status, "waiting-resource");
          assert.strictEqual(after.activeReviewId, reviewId);
          assert.strictEqual(Option.getOrThrow(yield* store.getReview(reviewId)).status, "running");
          assert.strictEqual((yield* store.listItemResourceLeases(item.itemId)).length, 1);
        }),
      ),
  );
});
