// @effect-diagnostics nodeBuiltinImport:off - The worktree test builds a throwaway git repository in a temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  MessageId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VIBE_ADVISOR_THREAD_ID_PREFIX,
  VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD,
  VIBE_RELEASE_THREAD_ID_PREFIX,
  VIBE_REVIEW_THREAD_ID_PREFIX,
  VIBE_WORKER_THREAD_ID_PREFIX,
  VibeItemId,
  VibeReleaseId,
  type ModelSelection,
  type OrchestrationThreadShell,
  type VibeItemCreateInput,
  type VibeItemUpdateInput,
} from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import * as attestedCi from "./attestedCi.ts";
import { reviewRevision } from "./reviewEvidence.ts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import { VibeToolkitHandlersLive } from "../mcp/toolkits/vibe/handlers.ts";
import { VibeToolkit } from "../mcp/toolkits/vibe/tools.ts";
import type { VibeSubmitReviewInput } from "../mcp/toolkits/vibe/types.ts";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { VibeStore, type VibeItemRecord } from "../persistence/Services/VibeStore.ts";
import { HOST_MEMORY_CACHE_MS } from "./hostMemory.ts";
import {
  listPriorityPauseOrder,
  toVibeItem,
  VIBE_PROMPT_START_STALL_MS,
  VibeBoards,
} from "./VibeBoards.ts";
import {
  VIBE_MAX_RELEASE_THREAD_RECOVERIES,
  VIBE_NO_SUBMIT_GRACE_MS,
  VIBE_RESTART_RESUME_GRACE_MS,
  VibeScheduler,
  priorityRunMergesFirst,
} from "./VibeScheduler.ts";
import {
  NOTHING_VISIBLE,
  type World,
  archiveThread,
  decodeInspectionProof,
  decodeInspectionRevision,
  deleteThread,
  drainSettled,
  encodeUnknownJson,
  exhaustBuilder,
  failingGrades,
  getItem,
  gitOutput,
  gradeAndSettle,
  handInAndOpenReview,
  inspectBuilder,
  lastTurnStart,
  makeLayer,
  makeRepository,
  newWorld,
  passingEvidence,
  passingGrades,
  projectId,
  resumeBuilderChat,
  runGit,
  setUp,
  settleTurn,
  spaceWaitOf,
  startItem,
  submitInspected,
  turnStarts,
  withReviewerEditRepo,
} from "./VibeScheduler.test-fixture.ts";

describe("VibeScheduler in a folder project", () => {
  it.effect("keeps only the assigned Vibe composer writable through waits and handoffs", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const item = yield* startItem(world);
      const store = yield* VibeStore;
      const lock = store.getActiveComposerLockForThread!;
      const worker = item.workerThreadId!;
      const advisor = ThreadId.make("vibe-advisor:" + item.itemId);
      assert.isNull(yield* lock(worker));
      assert.strictEqual((yield* lock(advisor))?.role, "builder");
      const release = ThreadId.make("vibe-release:" + item.itemId + ":deadbeef");
      assert.strictEqual((yield* lock(release))?.role, "builder");
      assert.isNull(yield* lock(ThreadId.make("vibe-release:" + item.projectId + ":e1")));
      assert.isNull(yield* lock(ThreadId.make("normal")));
      yield* store.saveItem({ ...item, status: "waiting-resource" });
      assert.isNull(yield* lock(worker));
      assert.include((yield* lock(advisor))!.message, "host resource");
      yield* store.saveItem({ ...item, advisorThreadId: advisor });
      assert.strictEqual((yield* lock(worker))?.role, "advisor");
      assert.isNull(yield* lock(advisor));
      yield* store.saveItem({ ...item, status: "needs-you" });
      assert.isNull(yield* lock(advisor));
      assert.isNull(yield* lock(worker));
      yield* store.saveItem(item);
      const review = yield* handInAndOpenReview(world, item.itemId);
      assert.isNull(yield* lock(review.reviewerThreadId));
      assert.strictEqual((yield* lock(worker))?.role, "reviewer");
      assert.strictEqual((yield* lock(advisor))?.role, "reviewer");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  for (const signal of ["bound", "receipt", "pending", "refused", "quota"] as const) {
    it.effect(`rechecks a queued builder retry at pickup when delivery is ${signal}`, () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const { itemId } = yield* startItem(world);
        const review = yield* handInAndOpenReview(world, itemId);
        yield* gradeAndSettle(world, review, failingGrades);
        yield* scheduler.drain;
        yield* exhaustBuilder(itemId);
        yield* boards.retryItem(itemId, "end");
        yield* scheduler.drain;
        yield* exhaustBuilder(
          itemId,
          signal === "refused"
            ? "Provider rejected the request as invalid: private diagnostic"
            : signal === "quota"
              ? "Gave up after 8 failed attempts: usage limit private diagnostic"
              : undefined,
        );
        const { workerThreadId: threadId, promptMessageId: messageId } = yield* getItem(itemId);
        assert.ok(threadId && messageId);
        const sql = yield* SqlClient.SqlClient;
        const at = DateTime.formatIso(yield* DateTime.now);
        if (signal === "quota")
          assert.include((yield* getItem(itemId)).attention?.message ?? "", "account limits");
        yield* boards.retryItem(itemId, "front");
        const shell = world.shells.get(threadId);
        assert.ok(shell);
        if (signal === "bound") {
          yield* settleTurn(world, { threadId, messageId, state: "completed", reply: "Finished." });
        } else if (signal === "receipt") {
          yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,kind,tone,summary,payload_json,created_at)
          VALUES ('receipt',${threadId},'message.delivered','info','Accepted',json_object('messageId',${messageId}),${at})`;
          yield* boards.startItem(itemId);
        } else if (signal === "pending") {
          world.shells.set(threadId, {
            ...shell,
            pendingWork: { kind: "active-turn-recovery", state: "sleeping", since: at },
          });
        }
        const count = turnStarts(world).length;
        yield* scheduler.drain;
        yield* scheduler.drain;
        const current = yield* getItem(itemId);
        assert.strictEqual(current.workerThreadId, threadId);
        if (signal === "refused" || signal === "quota") {
          assert.lengthOf(turnStarts(world), count + 1);
          assert.notInclude(lastTurnStart(world).message.text, "private diagnostic");
        } else {
          assert.lengthOf(turnStarts(world), count);
          assert.strictEqual(current.promptMessageId, messageId);
        }
      }).pipe(Effect.provide(makeLayer(world)));
    });
  }

  it.effect(
    "binds a motion image to this builder and reuses a matching persisted inspection",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world);
        const threadId = item.workerThreadId!;
        const read = {
          threadId,
          text: "Read current revision",
          inspection: { action: "status" as const },
        };
        const reply = yield* boards.reportProgress(read);
        assert.ok(reply);
        const { revision } = decodeInspectionRevision(reply);
        const capture = (displayedImage: string) =>
          boards.reportProgress({
            ...read,
            inspection: {
              action: "record",
              revision,
              checks: [
                {
                  criterion: "C1",
                  kind: "motion",
                  status: "passed",
                  expected: "The panel opens without touching the hand",
                  risk: "The panel clips the index finger",
                  steps: "Watch the opening in the player camera",
                  observed: "The panel edge stays behind the hand",
                  artifact: "open.mp4",
                  motion: {
                    playerCameraClip: "open.mp4 at 1x",
                    criticalFrames: "14, 16 and 18",
                    zoomedContacts: "The hinge clears both thumbs",
                    rigsPosesLighting: "Both hands reaching in day and night lighting",
                    displayedImage,
                  },
                },
              ],
            },
          });
        assert.include(
          (yield* Effect.flip(capture("agent-image:other"))).message,
          "this builder chat",
        );
        const proof = yield* capture("agent-image:" + threadId);
        assert.ok(proof);
        const notes = yield* boards.store.listItemNotes(item.itemId, 100);
        assert.deepEqual(
          decodeInspectionProof(String(yield* capture("agent-image:" + threadId))),
          decodeInspectionProof(proof),
        );
        assert.deepEqual(
          decodeInspectionProof(String(yield* boards.reportProgress(read))),
          decodeInspectionProof(proof),
        );
        assert.deepEqual(yield* boards.store.listItemNotes(item.itemId, 100), notes);
        assert.include(
          (yield* Effect.flip(
            boards.submitWork({
              threadId,
              summary: "Panel verified",
              inspectionRevision: "obsolete",
            }),
          )).message,
          "inspectionRevision",
        );
        yield* boards.submitWork({
          threadId,
          summary: "Panel verified",
          inspectionRevision: revision,
        });
        yield* boards.submitWork({
          threadId,
          summary: "Repeated hand-in",
          inspectionRevision: revision,
        });
        assert.strictEqual((yield* getItem(item.itemId)).submittedSummary, "Panel verified");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  describe("a Builder that stops on a blocked check", () => {
    /** Records C1 as blocked and ends the turn, as a Builder that set no wait does. */
    const stopBlocked = (world: World, itemId: VibeItemId, handIn = false) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const item = yield* getItem(itemId);
        assert.ok(item.workerThreadId && item.promptMessageId);
        const threadId = item.workerThreadId;
        const status = yield* boards.reportProgress({
          threadId,
          text: "Read inspection",
          inspection: { action: "status" },
        });
        assert.ok(status);
        yield* boards.reportProgress({
          threadId,
          text: "Translation service blocked",
          inspection: {
            action: "record",
            revision: decodeInspectionRevision(status).revision,
            checks: [
              {
                criterion: "C1",
                kind: "behavior",
                status: "blocked",
                expected: "The selected locale persists",
                risk: "The menu resets to English",
                steps: "Reload the translated menu",
                observed: "The locale service requires owner access",
                artifact: "preferences.log:5",
                ask: "Give this computer access to the translation service.",
              },
            ],
          },
        });
        if (handIn) {
          const store = yield* VibeStore;
          yield* store.saveItem({
            ...(yield* getItem(itemId)),
            submittedAt: DateTime.formatIso(yield* DateTime.now) as never,
            submittedSummary: "Everything but the translations.",
          });
        }
        yield* settleTurn(world, {
          threadId,
          messageId: item.promptMessageId,
          state: "completed",
          reply: "Cannot load translations.\nAGENT_STOP",
        });
        yield* drainSettled;
        // The question it may be asked is sent on the next pass.
        yield* (yield* VibeScheduler).drain;
        return yield* getItem(itemId);
      });
    const questionsAsked = (world: World) =>
      turnStarts(world).filter(({ message }) => message.text.includes("Solla asks this once"))
        .length;

    it.effect("is asked once who has to act, and only then goes to the owner", () => {
      const world = newWorld();
      return Effect.gen(function* () {
        yield* setUp;
        world.workspaceRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-blocked-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(world.workspaceRoot, { recursive: true, force: true })),
        );
        const item = yield* startItem(world);
        const asked = yield* stopBlocked(world, item.itemId);
        assert.strictEqual(asked.status, "working");
        assert.isNull(asked.attention);
        assert.strictEqual(questionsAsked(world), 1);
        const question = lastTurnStart(world).message.text;
        assert.include(question, "You stopped with a blocked check: C1.");
        assert.include(question, "vibe_merge_wait");
        assert.include(question, "ask the owner with your question tool");

        // New edits give the round a new content revision. That is no reason to ask again.
        NodeFS.writeFileSync(NodePath.join(world.workspaceRoot, "retry.txt"), "again");
        const paused = yield* stopBlocked(world, item.itemId);
        assert.strictEqual(paused.status, "needs-you");
        assert.isNull(paused.activeReviewId);
        assert.strictEqual(questionsAsked(world), 1);
        assert.strictEqual(paused.inspection?.retries, 0);
      }).pipe(Effect.provide(makeLayer(world)));
    });

    it.effect("is asked once also when it handed the work in", () => {
      const world = newWorld();
      return Effect.gen(function* () {
        yield* setUp;
        const item = yield* startItem(world);
        const asked = yield* stopBlocked(world, item.itemId, true);
        assert.strictEqual(asked.status, "working");
        assert.strictEqual(questionsAsked(world), 1);
        const paused = yield* stopBlocked(world, item.itemId, true);
        assert.strictEqual(paused.status, "needs-you");
        assert.match(
          paused.attention?.message ?? "",
          /^Inspection blocked\. C1 \([^)]+\) · The locale service requires owner access$/u,
        );
        assert.strictEqual(
          toVibeItem(paused).attention?.ask,
          "Give this computer access to the translation service.",
        );
        assert.isNull(paused.activeReviewId);
        assert.strictEqual(questionsAsked(world), 1);
      }).pipe(Effect.provide(makeLayer(world)));
    });

    it.effect("never reaches the owner when it answers with a wait", () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world);
        const asked = yield* stopBlocked(world, item.itemId);
        yield* boards.requestWait({
          threadId: asked.workerThreadId!,
          request: {
            target: { kind: "time", at: "2026-06-01T18:00:00.000Z" },
            sentence: "The translations are delivered this evening.",
          },
        });
        yield* settleTurn(world, {
          threadId: asked.workerThreadId!,
          messageId: asked.promptMessageId!,
          state: "completed",
          reply: "AGENT_STOP",
        });
        yield* drainSettled;
        const waiting = (yield* boards.snapshot(projectId)).items.find(
          ({ itemId }) => itemId === item.itemId,
        );
        assert.strictEqual(waiting?.status, "waiting-merge");
        assert.isNull(waiting?.attention ?? null);
        // It named no check, so the blocked one is the check the wait holds up.
        assert.deepStrictEqual(
          waiting?.wait?.criteria.map(({ id }) => id),
          ["C1"],
        );
      }).pipe(Effect.provide(makeLayer(world)));
    });
  });

  it.effect("holds an uninspected stop and automatically asks for the missing check", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const item = yield* startItem(world);
      assert.ok(item.workerThreadId && item.promptMessageId);
      assert.include(lastTurnStart(world).message.text, "inspectionRevision");
      const refusal = yield* Effect.flip(
        boards.submitWork({ threadId: item.workerThreadId, summary: "All checks passed" }),
      );
      assert.include(refusal.message, "C1 missing");
      yield* settleTurn(world, {
        threadId: item.workerThreadId,
        messageId: item.promptMessageId,
        state: "completed",
        reply: "Looks good.\nAGENT_STOP",
      });
      yield* drainSettled;
      yield* (yield* VibeScheduler).drain;
      const held = yield* getItem(item.itemId);
      assert.strictEqual(held.status, "working");
      assert.isNull(held.activeReviewId);
      assert.isNull(held.submittedAt);
      assert.match(lastTurnStart(world).message.text, /C1 \([^)]+\) missing/u);
      assert.strictEqual(held.inspection?.retries, 1);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("shows the reviewer each reason given in place of motion footage, unverified", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const item = yield* startItem(world, "Smooth the panel animation");
      const status = yield* boards.reportProgress({
        threadId: item.workerThreadId!,
        text: "Read inspection state",
        inspection: { action: "status" },
      });
      assert.include(status, '"motionMark":{"line":"Smooth the panel animation"');
      yield* handInAndOpenReview(world, item.itemId);
      const prompt = lastTurnStart(world).message.text;
      assert.include(prompt, `- C1: "${NOTHING_VISIBLE}"`);
      assert.include(prompt, "check each reason against the diff");
      // The rest of the Builder's account still waits for the first observation.
      assert.notInclude(prompt, "Built and verified.");
      assert.notInclude(prompt, "The heading remained after reload");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "requires independent evidence before exposing claims and resolving a discrepancy",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world);
        const review = yield* handInAndOpenReview(world, item.itemId);
        const threadId = review.reviewerThreadId;
        const revision = reviewRevision(item, review);
        assert.include(lastTurnStart(world).message.text, "independently before reading");
        assert.notInclude(lastTurnStart(world).message.text, "Built and verified.");
        const grade = { threadId, summary: "Reviewed", grades: passingGrades };
        assert.include(
          (yield* Effect.flip(boards.submitReview(grade))).message,
          "independent observation",
        );
        const read = {
          threadId,
          text: "Read inspection",
          inspection: { action: "status" as const },
        };
        assert.include((yield* Effect.flip(boards.reportProgress(read))).message, "independently");
        const initial = {
          action: "review" as const,
          revision,
          criterion: "C1",
          expected: "The heading appears on first load",
          observation: "The heading was missing on first load",
          artifact: "before.diff",
          discrepancy: true,
        };
        for (const observation of [
          "All unit tests passed.",
          "The release build succeeded.",
          "The score reached 100 percent.",
          "The unrelated toggle stayed enabled.",
        ]) {
          const denied = yield* Effect.flip(
            boards.reportProgress({
              ...read,
              inspection: { ...initial, observation },
            }),
          );
          assert.include(denied.message, "specific observation");
          assert.include(
            (yield* Effect.flip(boards.reportProgress(read))).message,
            "independently",
          );
        }
        const claims = yield* boards.reportProgress({ ...read, inspection: initial });
        assert.ok(claims);
        assert.include(claims, "Built and verified.");
        assert.strictEqual(yield* boards.reportProgress(read), claims);
        const evidence = yield* passingEvidence(threadId);
        assert.include(
          (yield* Effect.flip(boards.submitReview({ ...grade, evidence }))).message,
          "reconciliation",
        );
        const resolution = {
          criterion: "C1",
          initialArtifact: initial.artifact,
          retestArtifact: "review.diff",
          outcome: "resolved" as const,
        };
        const resolved = {
          ...evidence,
          resolution,
          checks: evidence.checks.map((check) => ({
            ...check,
            steps: "Open the settings page with an empty cache",
            result: "The saved heading appears on first load",
          })),
          reconciliation:
            "before.diff lacked a heading but the fresh reload in review.diff shows the saved heading.",
        };
        for (const invalid of [
          {
            reconciliation: initial.observation,
            checks: resolved.checks.map((c) => ({ ...c, result: initial.observation })),
          },
          { reconciliation: initial.observation.toUpperCase() + "!" },
          { checks: resolved.checks.map((c) => ({ ...c, result: initial.observation + "." })) },
          {
            reconciliation:
              "before.diff and review.diff still disagree. The missing heading remains unresolved.",
          },
          { resolution: { ...resolution, outcome: "unresolved" as const } },
          { resolution: { ...resolution, criterion: "C2" } },
          { resolution: { ...resolution, initialArtifact: "other.diff" } },
          { resolution: { ...resolution, retestArtifact: "other.diff" } },
          { checks: resolved.checks.map((c) => ({ ...c, criterion: "C2" })) },
          { checks: resolved.checks.map((c) => ({ ...c, result: "All unit tests passed." })) },
          {
            checks: resolved.checks.map((c) => ({ ...c, result: "The heading is still missing." })),
          },
        ]) {
          const denied = yield* Effect.flip(
            boards.submitReview({ ...grade, evidence: { ...resolved, ...invalid } }),
          );
          assert.include(denied.message, "reconciliation");
        }
        yield* boards.submitReview({ ...grade, evidence: resolved });
        assert.ok(
          Option.getOrThrow(yield* (yield* VibeStore).getReview(review.reviewId)).grades.length,
        );
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect("requires explicit acceptance when a folder has no verifiable snapshot", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const item = yield* startItem(world);

      const created = world.commands.find((command) => command.type === "thread.create");
      assert.ok(created && created.type === "thread.create");
      assert.isTrue(created.threadId.startsWith(VIBE_WORKER_THREAD_ID_PREFIX));
      assert.strictEqual(created.runtimeMode, "full-access");
      assert.strictEqual(created.interactionMode, "agent");
      assert.strictEqual(created.worktreePath, null, "a folder project works in place");

      const prompt = lastTurnStart(world);
      assert.strictEqual(prompt.message.messageId, `vibe:${item.itemId}:1`);
      assert.strictEqual(prompt.message.inputOrigin, "agent-loop");
      assert.include(prompt.message.text, "Add a settings page");
      assert.include(prompt.message.text, "vibe_submit_work");

      const review = yield* handInAndOpenReview(world, item.itemId);
      assert.isTrue(review.reviewerThreadId.startsWith(VIBE_REVIEW_THREAD_ID_PREFIX));
      const reviewerPrompt = lastTurnStart(world);
      assert.strictEqual(reviewerPrompt.threadId, review.reviewerThreadId);
      assert.notInclude(reviewerPrompt.message.text, "Built and verified.");
      assert.include(reviewerPrompt.message.text, "vibe_submit_review");

      assert.isNull(review.workspaceFingerprint);
      assert.isNull(review.reviewedCommit);
      yield* gradeAndSettle(world, review, passingGrades);
      const paused = yield* getItem(item.itemId);
      assert.strictEqual(paused.status, "needs-you");
      assert.include(paused.attention?.message ?? "", "No verifiable");
      assert.isNull(paused.completedAt);
      const store = yield* VibeStore;
      const closed = yield* store.getReview(review.reviewId);
      assert.strictEqual(Option.getOrThrow(closed).status, "invalid");
      assert.strictEqual((yield* boards.acceptItem({ itemId: item.itemId })).status, "done");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("sends a failed review back to the same chat with its findings", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const item = yield* startItem(world);
      const review = yield* handInAndOpenReview(world, item.itemId);
      yield* gradeAndSettle(world, review, failingGrades);

      const back = yield* getItem(item.itemId);
      assert.strictEqual(back.status, "working");
      const scheduler = yield* VibeScheduler;
      yield* scheduler.drain;
      const revision = lastTurnStart(world);
      assert.strictEqual(revision.threadId, item.workerThreadId);
      assert.strictEqual(revision.message.messageId, `vibe:${item.itemId}:2`);
      assert.include(revision.message.text, "The save button has no label (page.tsx:40).");

      // By default (reuseChats=true), round 2 reuses the same reviewer side chat with locked disciplines.
      const second = yield* handInAndOpenReview(world, item.itemId);
      assert.strictEqual(second.round, 2);
      assert.strictEqual(second.reviewerThreadId, review.reviewerThreadId);
      assert.strictEqual(world.shells.get(second.reviewerThreadId)?.isSideChat, true);
      const secondReviewPrompt = lastTurnStart(world);
      assert.strictEqual(secondReviewPrompt.threadId, second.reviewerThreadId);
      assert.include(
        secondReviewPrompt.message.text,
        'Keep the locked discipline list from Round 1 ("Programming", "Accessibility")',
      );
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "falls back to full initial review prompt on a warm reused reviewer when Round 1 closed invalid without grades",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const item = yield* startItem(world);
        const r1 = yield* handInAndOpenReview(world, item.itemId);
        // Simulate Round 1 settling on the canonical reused reviewer chat without submitting grades -> invalid.
        yield* store.saveReview({ ...r1, status: "invalid", completedAt: "2026-12-11T00:00:00Z" });
        const revShell = world.shells.get(r1.reviewerThreadId)!;
        world.shells.set(r1.reviewerThreadId, {
          ...revShell,
          latestTurn: {
            turnId: TurnId.make("invalid-r1"),
            state: "error",
            requestedAt: "2026-12-11T00:00:00Z",
            startedAt: "2026-12-11T00:00:00Z",
            completedAt: "2026-12-11T00:00:01Z",
            assistantMessageId: null,
          },
        });
        yield* scheduler.drain; // moves item back to working with submittedAt
        yield* scheduler.drain; // starts Round 2 on the same canonical reviewer thread
        yield* scheduler.drain; // dispatches Round 2 prompt

        const r2 = Option.getOrThrow(yield* store.latestReview(item.itemId));
        assert.strictEqual(r2.round, 2);
        assert.strictEqual(r2.reviewerThreadId, r1.reviewerThreadId);
        const r2Prompt = lastTurnStart(world);
        assert.strictEqual(r2Prompt.threadId, r2.reviewerThreadId);
        assert.include(r2Prompt.message.text, "Choose the disciplines to grade yourself");
        assert.notInclude(r2Prompt.message.text, "verify ONLY:");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "enforces reviewRoundLimit by pausing in Needs you (review-cap) and grants more rounds on retry",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({ projectId, maxReviewRounds: 1 });
        const item = yield* startItem(world);
        assert.strictEqual(item.reviewRoundLimit, 1);

        const review1 = yield* handInAndOpenReview(world, item.itemId);
        assert.strictEqual(review1.round, 1);
        yield* gradeAndSettle(world, review1, failingGrades);
        const afterRound1 = yield* getItem(item.itemId);
        assert.strictEqual(afterRound1.status, "needs-you");
        assert.strictEqual(afterRound1.attention?.kind, "review-cap");
        assert.strictEqual(afterRound1.workerThreadId, item.workerThreadId, "it keeps its chat");

        // Explicit retry increases reviewRoundLimit so the Builder can continue.
        yield* boards.retryItem(item.itemId, "front");
        const retried = yield* getItem(item.itemId);
        assert.strictEqual(retried.status, "queued");
        assert.strictEqual(retried.attention, null);
        assert.isAbove(retried.reviewRoundLimit, 1);

        yield* scheduler.drain; // dequeues back to working
        yield* scheduler.drain; // dispatches resume prompt
        const review2 = yield* handInAndOpenReview(world, item.itemId);
        assert.strictEqual(review2.round, 2);
        yield* gradeAndSettle(world, review2, failingGrades);
        const afterRound2 = yield* getItem(item.itemId);
        assert.strictEqual(afterRound2.status, "needs-you");
        assert.strictEqual(afterRound2.attention?.kind, "review-cap");
        assert.strictEqual(afterRound2.reviewRound, 2);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "adds a root-cause stall warning to the Builder revision prompt when grades stall without an Advisor",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({ projectId, maxReviewRounds: 4, advisorModelSelection: null });
        const item = yield* startItem(world);

        const r1 = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, r1, failingGrades);
        yield* scheduler.drain;
        const rev1Prompt = lastTurnStart(world);
        assert.notInclude(rev1Prompt.message.text, "Stall warning");

        const r2 = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, r2, failingGrades);
        yield* scheduler.drain;
        const rev2Prompt = lastTurnStart(world);
        assert.strictEqual(rev2Prompt.threadId, item.workerThreadId);
        assert.include(rev2Prompt.message.text, "Stall warning (round 2)");
        assert.include(rev2Prompt.message.text, "Stop piling on narrow patches");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "does not propagate legacy maxReviewRounds updates to queued items and does not false-trigger stall warning across a passed review",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, autoDequeue: false, maxReviewRounds: 6 });
        const queued = yield* boards.createItem({
          projectId,
          title: "Untouched queued item",
          description: "",
        });
        assert.strictEqual(queued.reviewRoundLimit, 6);

        // Changing legacy maxReviewRounds does not mutate untouched queued items.
        yield* boards.updateBoard({ projectId, maxReviewRounds: 2 });
        assert.strictEqual((yield* getItem(queued.itemId)).reviewRoundLimit, 6);

        // Round 1 fails (B+), Round 2 passes (A), Round 3 fails (B) after a simulated reopen ->
        // previous review was Round 2 (passed), so Round 3 must NOT falsely trigger a stall warning.
        yield* boards.startItem(queued.itemId);
        yield* scheduler.drain;
        const r1 = yield* handInAndOpenReview(world, queued.itemId);
        yield* gradeAndSettle(world, r1, [
          { discipline: "Programming", grade: "B+", findings: "[Major] Edge case." },
        ]);
        yield* scheduler.drain;

        const r2 = yield* handInAndOpenReview(world, queued.itemId);
        yield* store.saveReview({
          ...r2,
          status: "passed",
          grades: [{ discipline: "Programming", grade: "A", findings: "" }],
          summary: "Passed.",
          completedAt: "2026-12-11T00:05:00Z",
        });
        yield* store.saveItem({
          ...(yield* getItem(queued.itemId)),
          status: "working",
          activeReviewId: null,
          promptMessageId: null,
          promptText: "Resolve post-pass merge issue.",
        });
        yield* scheduler.drain;

        const r3 = yield* handInAndOpenReview(world, queued.itemId);
        assert.strictEqual(r3.round, 3);
        yield* gradeAndSettle(world, r3, [
          { discipline: "Programming", grade: "B", findings: "[Major] New merge bug." },
        ]);
        yield* scheduler.drain;
        const rev3Prompt = lastTurnStart(world);
        assert.notInclude(rev3Prompt.message.text, "Stall warning");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  for (const [event, expected] of [
    [
      "silence",
      "The provider sent nothing for 15 minutes. Solla tried to restart it, but the builder did not resume.",
    ],
    ["turn", null],
    ["session", null],
    ["older", "The builder was interrupted. No reason was recorded."],
    ["unknown", "The builder was interrupted. No reason was recorded."],
  ] as const) {
    it.effect(`explains a builder interruption from its own receipts: ${event}`, () => {
      const world = newWorld();
      return Effect.gen(function* () {
        yield* setUp;
        const item = yield* startItem(world);
        assert.ok(item.workerThreadId && item.promptMessageId);
        const threadId = item.workerThreadId;
        const messageId = item.promptMessageId;
        const sql = yield* SqlClient.SqlClient;
        const at = DateTime.formatIso(yield* DateTime.now);
        const events = ["thread.turn-start-requested"];
        if (event === "turn") events.push("thread.turn-interrupt-requested");
        if (event === "session") events.push("thread.session-stop-requested");
        if (event === "older") events.unshift("thread.session-stop-requested");
        for (const [i, kind] of events.entries()) {
          yield* sql`INSERT INTO orchestration_events
            (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json)
            VALUES (${"event-" + i},'thread',${threadId},${i + 1},${kind},${at},${"command-" + i},'client',
              ${yield* encodeUnknownJson({ threadId, messageId })},'{}')`;
        }
        if (event !== "unknown") {
          yield* sql`INSERT INTO projection_thread_activities
            (activity_id,thread_id,turn_id,kind,tone,summary,payload_json,created_at)
            VALUES ('restart',${threadId},${event === "older" ? "old" : "turn-" + messageId},
              'provider.silence.restart','info','private diagnostic','{"silentForMs":900045}',${at})`;
        }
        yield* settleTurn(world, {
          threadId,
          messageId,
          state: "interrupted",
          lastError: "private diagnostic",
        });
        const boards = yield* VibeBoards;
        const { itemId: waitingId } = yield* boards.createItem({
          projectId,
          title: "Waits behind",
          description: "",
        });
        // A manual board keeps a requeued item in place.
        yield* boards.updateBoard({ projectId, autoDequeue: false });
        yield* drainSettled;
        const paused = yield* getItem(item.itemId);
        if (expected === null) {
          assert.strictEqual(paused.status, "queued");
          assert.isNull(paused.attention);
          assert.isAbove(paused.position, (yield* getItem(waitingId)).position);
          assert.strictEqual(paused.worktreePath, item.worktreePath);
          // The stop already happened. Another interrupt could end a newer message's turn.
          assert.isFalse(world.commands.some((c) => c.type === "thread.turn.interrupt"));
          assert.lengthOf(turnStarts(world), 1);
          yield* boards.deleteItem(waitingId);
          yield* boards.updateBoard({ projectId, autoDequeue: true });
          yield* drainSettled;
          assert.strictEqual((yield* getItem(item.itemId)).status, "working");
          assert.lengthOf(turnStarts(world), 2);
          assert.strictEqual(lastTurnStart(world).threadId, threadId);
          assert.include(lastTurnStart(world).message.text, "Your last turn was stopped.");
          return;
        }
        assert.strictEqual(paused.status, "needs-you");
        assert.strictEqual(paused.attention?.kind, "stopped");
        assert.strictEqual(paused.attention?.message, expected);
        assert.lengthOf(turnStarts(world), 1);
      }).pipe(Effect.provide(makeLayer(world)));
    });
  }

  it.effect("starts review for handed-in work even when the builder's turn was interrupted", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const item = yield* startItem(world);
      assert.ok(item.workerThreadId && item.promptMessageId);
      yield* submitInspected({ threadId: item.workerThreadId, summary: "Built and verified." });
      yield* settleTurn(world, {
        threadId: item.workerThreadId,
        messageId: item.promptMessageId,
        state: "interrupted",
      });
      yield* drainSettled;
      const reviewing = yield* getItem(item.itemId);
      assert.strictEqual(reviewing.status, "reviewing");
      assert.strictEqual(reviewing.reviewRound, 1);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("treats a reply that ends with AGENT_STOP as the hand-in", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const item = yield* startItem(world);
      assert.ok(item.workerThreadId && item.promptMessageId);
      yield* inspectBuilder(item.workerThreadId);
      yield* settleTurn(world, {
        threadId: item.workerThreadId,
        messageId: item.promptMessageId,
        state: "completed",
        reply: "Added the page and its tests.\n\nAGENT_STOP",
      });
      yield* drainSettled;
      const reviewing = yield* getItem(item.itemId);
      assert.strictEqual(reviewing.status, "reviewing");
      assert.strictEqual(reviewing.submittedSummary, "Added the page and its tests.");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  for (const hops of [1, 2]) {
    it.effect(
      `accepts the hand-in after ${hops} linked Agent continuation${hops === 1 ? "" : "s"}`,
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          yield* setUp;
          const item = yield* startItem(world);
          const { workerThreadId: threadId, promptMessageId } = item;
          assert.ok(threadId && promptMessageId);
          yield* inspectBuilder(threadId);
          let messageId: string = promptMessageId;
          yield* settleTurn(world, {
            threadId,
            messageId,
            state: "completed",
            reply: "Working on it.",
          });
          for (let hop = 1; hop <= hops; hop++) {
            messageId = `agent-auto-resume-message:${threadId}:turn-${messageId}`;
            yield* settleTurn(world, {
              threadId,
              messageId,
              state: "completed",
              reply: hop === hops ? "Verified the change.\nAGENT_STOP" : "Running tests.",
            });
          }
          if (hops === 2) {
            yield* TestClock.adjust(Duration.millis(1));
            yield* settleTurn(world, {
              threadId,
              messageId: `agent-auto-resume-message:${threadId}:turn-unrelated`,
              state: "completed",
              reply: "Different task.\nAGENT_STOP",
            });
          }
          yield* drainSettled;
          yield* TestClock.adjust(Duration.millis(VIBE_NO_SUBMIT_GRACE_MS));
          yield* (yield* VibeScheduler).drain;
          const reviewing = yield* getItem(item.itemId);
          assert.strictEqual(reviewing.status, "reviewing");
          assert.strictEqual(reviewing.submittedSummary, "Verified the change.");
          assert.lengthOf(
            turnStarts(world).filter((start) => start.threadId === threadId),
            1,
          );
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );
  }

  it.effect(
    "keeps the outcome of an interrupted Agent continuation across unrelated messages",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        yield* setUp;
        const item = yield* startItem(world);
        const { workerThreadId: threadId, promptMessageId } = item;
        assert.ok(threadId && promptMessageId);
        yield* settleTurn(world, {
          threadId,
          messageId: promptMessageId,
          state: "completed",
          reply: "Checking.",
        });
        yield* settleTurn(world, {
          threadId,
          messageId: `agent-auto-resume-message:${threadId}:turn-${promptMessageId}`,
          state: "interrupted",
        });
        yield* settleTurn(world, {
          threadId,
          messageId: "unrelated",
          state: "completed",
          reply: "Another task.\nAGENT_STOP",
        });
        yield* drainSettled;
        const stopped = yield* getItem(item.itemId);
        assert.strictEqual(stopped.attention?.kind, "stopped");
        assert.lengthOf(turnStarts(world), 1);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  for (const variant of ["generic-ready-null-error", "stalled-after-3-interrupts"] as const) {
    it.effect(
      `recovers an interrupted already-started builder (${variant}) when follow-ups were already delivered to the startup-resumed turn`,
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          yield* setUp;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const sql = yield* SqlClient.SqlClient;
          const item = yield* startItem(world);
          const { workerThreadId: threadId, promptMessageId: messageId } = item;
          assert.ok(threadId && messageId);

          // Turn A starts for the builder prompt, is interrupted across restart,
          // and startup-auto-resume creates turn B which receives both a human
          // follow-up and a consultation follow-up before failing.
          yield* settleTurn(world, { threadId, messageId, state: "interrupted" });
          const turnAId = `turn-${messageId}`;
          const startupMsgId = `startup-auto-resume-message:${threadId}:${turnAId}`;
          yield* settleTurn(world, { threadId, messageId: startupMsgId, state: "error" });
          const turnBId = `turn-${startupMsgId}`;

          const now = DateTime.formatIso(yield* DateTime.now);
          const evSrc = yield* encodeUnknownJson({ threadId, messageId });
          const evHuman = yield* encodeUnknownJson({ threadId, messageId: "human-followup-1" });
          const evHumanDel = yield* encodeUnknownJson({
            threadId,
            activity: {
              kind: "message.delivered",
              payload: { messageId: "human-followup-1" },
              turnId: turnBId,
            },
          });
          const evConsult = yield* encodeUnknownJson({ threadId, messageId: "consult-followup-1" });
          const evConsultDel = yield* encodeUnknownJson({
            threadId,
            activity: {
              kind: "message.delivered",
              payload: { messageId: "consult-followup-1" },
              turnId: turnBId,
            },
          });
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, command_id, actor_kind, payload_json, metadata_json
            ) VALUES
              ('evt-rec-src', 'thread', ${threadId}, 2, 'thread.turn-start-requested', ${now}, 'cmd-rs', 'client',
                ${evSrc}, '{}'),
              ('evt-rec-human', 'thread', ${threadId}, 3, 'thread.turn-start-requested', ${now}, 'cmd-rh', 'user',
                ${evHuman}, '{}'),
              ('evt-rec-human-del', 'thread', ${threadId}, 4, 'thread.activity-appended', ${now}, 'cmd-rhd', 'system',
                ${evHumanDel}, '{}'),
              ('evt-rec-consult', 'thread', ${threadId}, 5, 'thread.turn-start-requested', ${now}, 'cmd-rc', 'user',
                ${evConsult}, '{}'),
              ('evt-rec-consult-del', 'thread', ${threadId}, 6, 'thread.activity-appended', ${now}, 'cmd-rcd', 'system',
                ${evConsultDel}, '{}')
          `;
          // Simulate exact production cancellation reason from activeTurnRecovery / recoverySupervision.
          yield* sql`
            INSERT INTO thread_work_obligations
              (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
               blocked_reason, created_at, updated_at)
            VALUES
              ('old-cancelled-atr', ${threadId}, ${`turn-start:${messageId}`}, 'active-turn-recovery',
               'cancelled', 'codex', 'a later user turn won before native synthetic dispatch', ${now}, ${now}),
              ('old-cancelled-sr', ${threadId}, ${turnAId}, 'startup-resume',
               'cancelled', 'codex', 'a later user turn won before native synthetic dispatch', ${now}, ${now})
          `;

          // Prove the old failure on the same fixture: without absorbed-follow-up awareness,
          // reviewInterruption classifies the absorbed follow-ups + cancellation as "unknown".
          assert.strictEqual(yield* store.reviewInterruption({ threadId, messageId }), "unknown");
          assert.strictEqual(
            yield* store.reviewInterruption({
              threadId,
              messageId,
              allowAbsorbedFollowUps: true,
            }),
            "recoverable",
          );

          const shell = world.shells.get(threadId)!;
          world.shells.set(threadId, {
            ...shell,
            session: {
              ...shell.session!,
              status: "ready",
              activeTurnId: null,
              lastError: null,
            },
          });
          yield* store.saveItem({
            ...item,
            status: "needs-you",
            workerActivityState: variant === "stalled-after-3-interrupts" ? "stalled" : null,
            consecutiveInterruptCount: variant === "stalled-after-3-interrupts" ? 3 : 0,
            attention: {
              kind: "turn-failed",
              message:
                variant === "stalled-after-3-interrupts"
                  ? "Builder interrupted 3 consecutive times with no progress. Inspect the latest logs or click Retry to continue."
                  : "The agent's turn failed.",
              at: now,
            },
          });

          // Before backoff elapses, the builder stays parked.
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(item.itemId)).status, "needs-you");
          assert.lengthOf(turnStarts(world), 1);

          // Concurrent drains under lock after backoff elapses must recover once without duplicating work.
          yield* TestClock.adjust(Duration.millis(VIBE_RESTART_RESUME_GRACE_MS + 1_000));
          yield* Effect.all([scheduler.drain, scheduler.drain, scheduler.drain], {
            concurrency: "unbounded",
          });
          yield* scheduler.drain;
          const recovered = yield* getItem(item.itemId);
          assert.strictEqual(recovered.status, "working");
          assert.strictEqual(recovered.workerThreadId, threadId);
          assert.strictEqual(recovered.worktreePath, item.worktreePath);
          assert.isNull(recovered.attention);
          assert.ok(recovered.promptMessageId && recovered.promptMessageId !== messageId);
          assert.lengthOf(turnStarts(world), 2);
          // Already delivered follow-ups must stay in context without being re-dispatched.
          const dispatchedTexts = turnStarts(world).map((c) => c.message.text);
          assert.isFalse(dispatchedTexts.some((t) => t.includes("human-followup-1")));
          assert.isFalse(dispatchedTexts.some((t) => t.includes("consult-followup-1")));

          // Verify actual new builder activity on the resumed turn, later hand-in, and exactly one review.
          const afterRecoveryNow = DateTime.formatIso(yield* DateTime.now);
          const resumedShell = world.shells.get(threadId)!;
          world.shells.set(threadId, {
            ...resumedShell,
            updatedAt: afterRecoveryNow,
            session: {
              ...resumedShell.session!,
              status: "running",
              activeTurnId: TurnId.make(`turn-${recovered.promptMessageId}`),
            },
          });
          yield* submitInspected({
            threadId,
            summary: "Completed remaining work after automatic builder recovery.",
          });
          yield* settleTurn(world, {
            threadId,
            messageId: recovered.promptMessageId,
            state: "completed",
            lastError: null,
          });
          yield* drainSettled;
          yield* scheduler.drain;
          yield* scheduler.drain;
          const reviewing = yield* getItem(item.itemId);
          assert.strictEqual(reviewing.status, "reviewing");
          assert.ok(reviewing.activeReviewId);
          const reviewRows = yield* sql<{ count: number }>`
            SELECT COUNT(*) AS count FROM vibe_reviews WHERE item_id = ${item.itemId}
          `;
          assert.strictEqual(reviewRows[0]?.count, 1);
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );
  }

  it.effect(
    "progresses interrupted-builder recovery through real bounded attempts (1..3) and retains a useful exhausted reason",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const sql = yield* SqlClient.SqlClient;
        const item = yield* startItem(world);
        const { workerThreadId: threadId, promptMessageId: messageId } = item;
        assert.ok(threadId && messageId);

        // Initial startup-resumed turn B fails with an absorbed follow-up.
        yield* settleTurn(world, { threadId, messageId, state: "interrupted" });
        const turnAId = `turn-${messageId}`;
        const startupMsgId = `startup-auto-resume-message:${threadId}:${turnAId}`;
        yield* settleTurn(world, { threadId, messageId: startupMsgId, state: "error" });
        const now = DateTime.formatIso(yield* DateTime.now);
        const evSrc = yield* encodeUnknownJson({ threadId, messageId });
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, command_id, actor_kind, payload_json, metadata_json
          ) VALUES
            ('evt-prog-src', 'thread', ${threadId}, 2, 'thread.turn-start-requested', ${now}, 'cmd-ps', 'client',
              ${evSrc}, '{}')
        `;

        // Park in Needs you and verify real progression through attempts 1 -> 2 -> 3 -> exhausted.
        let expectedStarts = 1;
        let streamSeq = 3;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          const current = yield* getItem(item.itemId);
          const parkedAt = DateTime.formatIso(yield* DateTime.now);
          const shell = world.shells.get(threadId)!;
          world.shells.set(threadId, {
            ...shell,
            session: { ...shell.session!, status: "ready", activeTurnId: null, lastError: null },
          });
          yield* store.saveItem({
            ...current,
            status: "needs-you",
            workerActivityState: "stalled",
            consecutiveInterruptCount: 3,
            attention: { kind: "turn-failed", message: "The agent's turn failed.", at: parkedAt },
          });
          // Backoff grows exponentially; advancing 6 minutes clears any bounded delay within the 1h window.
          yield* TestClock.adjust(Duration.minutes(6));
          yield* scheduler.drain;
          yield* scheduler.drain;
          expectedStarts += 1;
          const working = yield* getItem(item.itemId);
          assert.strictEqual(working.status, "working");
          assert.include(working.promptText ?? "", `(Recovery follow-up ${attempt} of 3.)`);
          assert.lengthOf(turnStarts(world), expectedStarts);
          assert.ok(working.promptMessageId);
          // Simulate this recovery turn itself failing without another server restart.
          const recMsgId = working.promptMessageId;
          const evRec = yield* encodeUnknownJson({ threadId, messageId: recMsgId });
          const failNow = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, command_id, actor_kind, payload_json, metadata_json
            ) VALUES (
              ${`evt-prog-rec-${attempt}`}, 'thread', ${threadId}, ${streamSeq},
              'thread.turn-start-requested', ${failNow}, ${`cmd-pr-${attempt}`}, 'client',
              ${evRec}, '{}'
            )
          `;
          streamSeq += 1;
          yield* settleTurn(world, { threadId, messageId: recMsgId, state: "error" });
        }

        // After attempt 3 fails, the builder stays in Needs you with an actionable exhausted reason.
        const afterThird = yield* getItem(item.itemId);
        const exhaustedAt = DateTime.formatIso(yield* DateTime.now);
        const shellAfter = world.shells.get(threadId)!;
        world.shells.set(threadId, {
          ...shellAfter,
          session: { ...shellAfter.session!, status: "ready", activeTurnId: null, lastError: null },
        });
        yield* store.saveItem({
          ...afterThird,
          status: "needs-you",
          attention: { kind: "turn-failed", message: "The agent's turn failed.", at: exhaustedAt },
        });
        yield* TestClock.adjust(Duration.minutes(6));
        yield* scheduler.drain;
        yield* scheduler.drain;
        const exhausted = yield* getItem(item.itemId);
        assert.strictEqual(exhausted.status, "needs-you");
        assert.include(
          exhausted.attention?.message ?? "",
          "Automatic recovery stopped after 3 attempts",
        );
        assert.lengthOf(turnStarts(world), expectedStarts);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect("enforces all negative controls before interrupted-builder auto-recovery", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const scheduler = yield* VibeScheduler;
      const store = yield* VibeStore;
      const sql = yield* SqlClient.SqlClient;
      const item = yield* startItem(world);
      const { workerThreadId: threadId, promptMessageId: messageId } = item;
      assert.ok(threadId && messageId);

      yield* settleTurn(world, { threadId, messageId, state: "interrupted" });
      const turnAId = `turn-${messageId}`;
      const startupMsgId = `startup-auto-resume-message:${threadId}:${turnAId}`;
      yield* settleTurn(world, { threadId, messageId: startupMsgId, state: "error" });
      const turnBId = `turn-${startupMsgId}`;
      const now = DateTime.formatIso(yield* DateTime.now);
      const evNegSrc = yield* encodeUnknownJson({ threadId, messageId });
      const evNegUnabsorbed = yield* encodeUnknownJson({
        threadId,
        messageId: "unabsorbed-human-msg",
      });
      const evNegDelivered = yield* encodeUnknownJson({
        threadId,
        activity: {
          kind: "message.delivered",
          payload: { messageId: "unabsorbed-human-msg" },
          turnId: turnBId,
        },
      });
      const evNegStop = yield* encodeUnknownJson({ threadId });

      // 1. Real newer unabsorbed request blocks recovery.
      yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, command_id, actor_kind, payload_json, metadata_json
          ) VALUES
            ('evt-neg-src', 'thread', ${threadId}, 2, 'thread.turn-start-requested', ${now}, 'cmd-ns', 'client',
              ${evNegSrc}, '{}'),
            ('evt-neg-unabsorbed', 'thread', ${threadId}, 3, 'thread.turn-start-requested', ${now}, 'cmd-nu', 'user',
              ${evNegUnabsorbed}, '{}')
        `;
      yield* store.saveItem({
        ...item,
        status: "needs-you",
        workerActivityState: "stalled",
        consecutiveInterruptCount: 3,
        attention: { kind: "turn-failed", message: "The agent's turn failed.", at: now },
      });
      yield* TestClock.adjust(Duration.minutes(6));
      yield* scheduler.drain;
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(item.itemId)).status, "needs-you");
      assert.lengthOf(turnStarts(world), 1);

      // Deliver that follow-up to turnB so remaining negative controls are isolated independently.
      yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, command_id, actor_kind, payload_json, metadata_json
          ) VALUES (
            'evt-neg-unabsorbed-del', 'thread', ${threadId}, 4, 'thread.activity-appended', ${now}, 'cmd-nud', 'system',
            ${evNegDelivered}, '{}'
          )
        `;

      const baseShell = {
        ...world.shells.get(threadId)!,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        session: {
          ...world.shells.get(threadId)!.session!,
          status: "ready" as const,
          activeTurnId: null,
          lastError: null,
        },
      };

      // 2. Pending approval blocks recovery.
      world.shells.set(threadId, { ...baseShell, hasPendingApprovals: true });
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(item.itemId)).status, "needs-you");
      assert.lengthOf(turnStarts(world), 1);

      // 3. Pending question (user input) blocks recovery.
      world.shells.set(threadId, { ...baseShell, hasPendingUserInput: true });
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(item.itemId)).status, "needs-you");
      assert.lengthOf(turnStarts(world), 1);

      // 4. Auth / quota block prevents recovery.
      world.shells.set(threadId, {
        ...baseShell,
        session: { ...baseShell.session, status: "error", lastError: "usage limit reached" },
      });
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(item.itemId)).status, "needs-you");
      assert.lengthOf(turnStarts(world), 1);
      world.shells.set(threadId, baseShell);

      // 5. Paused board blocks recovery.
      const board = Option.getOrThrow(yield* store.getBoard(item.projectId));
      yield* store.saveBoard({ ...board, status: "paused" });
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(item.itemId)).status, "needs-you");
      assert.lengthOf(turnStarts(world), 1);
      yield* store.saveBoard({ ...board, status: "running" });

      // 6. Explicit user stop blocks recovery.
      yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, command_id, actor_kind, payload_json, metadata_json
          ) VALUES (
            'evt-neg-stop', 'thread', ${threadId}, 5, 'thread.turn-interrupt-requested', ${now}, 'cmd-stop', 'client',
            ${evNegStop}, '{}'
          )
        `;
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(item.itemId)).status, "needs-you");
      assert.lengthOf(turnStarts(world), 1);
      yield* sql`DELETE FROM orchestration_events WHERE event_id = 'evt-neg-stop'`;

      // 7. Unknown cancellation reason blocks recovery.
      yield* sql`
          INSERT INTO thread_work_obligations
            (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
             blocked_reason, created_at, updated_at)
          VALUES ('neg-unknown-cancel', ${threadId}, ${`turn-start:${messageId}`}, 'active-turn-recovery',
            'cancelled', 'codex', 'unexpected provider crash', ${now}, ${now})
        `;
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(item.itemId)).status, "needs-you");
      assert.lengthOf(turnStarts(world), 1);
      yield* sql`DELETE FROM thread_work_obligations WHERE obligation_id = 'neg-unknown-cancel'`;

      // 8. Active provider and active tracked process both prevent duplicate recovery dispatch.
      const parkedBeforeActive = yield* getItem(item.itemId);
      world.liveBuilder = threadId;
      yield* scheduler.drain;
      assert.lengthOf(turnStarts(world), 1);
      assert.strictEqual((yield* getItem(item.itemId)).promptMessageId, messageId);
      delete world.liveBuilder;
      yield* store.saveItem(parkedBeforeActive);

      world.liveBackgroundTaskThread = threadId;
      yield* scheduler.drain;
      assert.lengthOf(turnStarts(world), 1);
      assert.strictEqual((yield* getItem(item.itemId)).promptMessageId, messageId);
      world.liveBackgroundTaskThread = undefined;
      yield* store.saveItem(parkedBeforeActive);

      // 9. Existing submission / active review / release thread blocks recovery (never replays hand-in).
      const parkedItem = yield* getItem(item.itemId);
      for (const patch of [
        { submittedAt: now },
        { activeReviewId: "review-existing" as never },
        { releaseThreadId: ThreadId.make("release-existing") },
      ]) {
        yield* store.saveItem({ ...parkedItem, ...patch });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "needs-you");
        assert.lengthOf(turnStarts(world), 1);
      }
      yield* store.saveItem(parkedItem);

      // 10. Superseding attempt (newer non-synthetic turn) blocks recovery.
      yield* settleTurn(world, {
        threadId,
        messageId: MessageId.make("superseding-user-turn-1"),
        state: "error",
      });
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(item.itemId)).status, "needs-you");
      assert.lengthOf(turnStarts(world), 1);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("needs the person when the agent stops without handing in", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const item = yield* startItem(world);
      assert.ok(item.workerThreadId && item.promptMessageId);
      yield* settleTurn(world, {
        threadId: item.workerThreadId,
        messageId: item.promptMessageId,
        state: "completed",
        reply: "I have a question first.",
      });
      yield* drainSettled;
      assert.strictEqual((yield* getItem(item.itemId)).status, "working", "within the grace");
      yield* TestClock.adjust(Duration.millis(VIBE_NO_SUBMIT_GRACE_MS));
      const scheduler = yield* VibeScheduler;
      yield* scheduler.drain;
      const waiting = yield* getItem(item.itemId);
      assert.strictEqual(waiting.status, "needs-you");
      assert.strictEqual(waiting.attention?.kind, "no-submit");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  for (const state of ["pending", "sleeping", "cancelled"] as const) {
    it.effect(`respects ${state} provider delivery across Vibe stall windows`, () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world);
        const { workerThreadId: threadId, promptMessageId: messageId } = item;
        assert.ok(threadId && messageId);
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.formatIso(yield* DateTime.now);
        const scheduler = yield* VibeScheduler;
        yield* sql`
          INSERT INTO thread_work_obligations
            (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
             next_attempt_at, created_at, updated_at)
          VALUES ('delivery', ${threadId}, ${`turn-start:${messageId}`}, 'active-turn-recovery',
            ${state}, 'codex', ${state === "sleeping" ? now : null}, ${now}, ${now})
        `;
        if (state === "sleeping") {
          yield* (yield* VibeStore).saveItem({
            ...item,
            status: "needs-you",
            attention: { kind: "dispatch-failed", message: "Startup stalled.", at: now },
          });
        }
        let warningAt: string | undefined;
        for (let tick = 0; tick < 4; tick++) {
          yield* TestClock.adjust(Duration.millis(VIBE_PROMPT_START_STALL_MS + 1));
          // A different message in this chat must not resolve the cancelled
          // prompt or cause its notification to fire again after it finishes.
          if (state === "cancelled" && tick === 1) {
            const shell = world.shells.get(threadId);
            assert.ok(shell);
            world.shells.set(threadId, {
              ...shell,
              latestTurn: {
                turnId: TurnId.make("turn-unrelated"),
                state: "running",
              } as OrchestrationThreadShell["latestTurn"],
            });
          }
          if (state === "cancelled" && tick === 2) {
            yield* settleTurn(world, { threadId, messageId: "unrelated", state: "completed" });
          }
          yield* scheduler.drain;
          const current = yield* getItem(item.itemId);
          const alerts = (yield* boards.overview).boards[0]?.attentionItems ?? [];
          assert.lengthOf(turnStarts(world), 1);
          if (state === "cancelled") {
            assert.strictEqual(current.status, "needs-you");
            assert.lengthOf(alerts, 1);
            assert.strictEqual(alerts[0]?.kind, "dispatch-failed");
            assert.include(alerts[0]?.message ?? "", "retry");
            warningAt ??= alerts[0]?.at;
            assert.strictEqual(alerts[0]?.at, warningAt);
          } else {
            assert.strictEqual(current.status, "working");
            assert.lengthOf(alerts, 0);
          }
        }
        if (state === "cancelled") return;
        yield* sql`UPDATE thread_work_obligations SET state = 'completed', next_attempt_at = NULL WHERE obligation_id = 'delivery'`;
        yield* submitInspected({ threadId, summary: "Ready." });
        yield* settleTurn(world, { threadId, messageId, state: "completed" });
        // An old Vibe retry may have inserted a newer placeholder after delivery.
        yield* sql`INSERT INTO projection_turns
          (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
          VALUES (${threadId}, NULL, ${messageId}, 'pending', ${now}, '[]')`;
        yield* drainSettled;
        assert.strictEqual((yield* getItem(item.itemId)).status, "reviewing");
        assert.lengthOf(
          turnStarts(world).filter((start) => start.threadId === threadId),
          1,
        );
      }).pipe(Effect.provide(makeLayer(world)));
    });
  }

  for (const lateSuccess of [true, false]) {
    it.effect(
      lateSuccess
        ? "accepts a late builder binding before raising a startup warning"
        : "reports terminal builder delivery once and ignores it after retry",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          const boards = yield* setUp;
          const item = yield* startItem(world);
          const { workerThreadId: threadId, promptMessageId: messageId } = item;
          assert.ok(threadId && messageId);
          const sql = yield* SqlClient.SqlClient;
          const now = DateTime.formatIso(yield* DateTime.now);
          const scheduler = yield* VibeScheduler;
          yield* sql`
          INSERT INTO thread_work_obligations
            (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
             blocked_reason, created_at, updated_at)
          VALUES ('delivery', ${threadId}, ${`turn-start:${messageId}`}, 'active-turn-recovery',
            'cancelled', 'codex', 'Provider startup timed out and its worker was stopped: private diagnostic', ${now}, ${now})
        `;
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(item.itemId)).status, "working");
          if (lateSuccess) {
            yield* settleTurn(world, { threadId, messageId, state: "completed" });
            yield* submitInspected({ threadId, summary: "Finished" });
            yield* drainSettled;
            assert.strictEqual((yield* getItem(item.itemId)).status, "reviewing");
            assert.lengthOf(
              turnStarts(world).filter((start) => start.threadId === threadId),
              1,
            );
          } else {
            yield* drainSettled;
            const card = (yield* boards.itemDetail(item.itemId)).item;
            assert.strictEqual(card.status, "needs-you");
            assert.include(card.attention?.message ?? "", "timed out");
            assert.notInclude(card.attention?.message ?? "", "private diagnostic");
            assert.strictEqual(
              (yield* boards.overview).boards[0]?.attentionItems?.[0]?.message,
              card.attention?.message,
            );
            assert.lengthOf(turnStarts(world), 1);
            yield* boards.retryItem(item.itemId, "front");
            yield* scheduler.drain;
            yield* scheduler.drain;
            assert.notStrictEqual(lastTurnStart(world).message.messageId, messageId);
            yield* sql`UPDATE thread_work_obligations SET updated_at = ${DateTime.formatIso(yield* DateTime.now)} WHERE obligation_id = 'delivery'`;
            yield* drainSettled;
            assert.lengthOf(turnStarts(world), 2);
            assert.strictEqual((yield* getItem(item.itemId)).status, "working");
          }
          const snapshot = (yield* boards.snapshot(projectId)).items.find(
            (entry) => entry.itemId === item.itemId,
          );
          const detail = yield* boards.itemDetail(item.itemId);
          assert.strictEqual(snapshot?.status, detail.item.status);
          assert.isNull(snapshot?.attention);
          assert.isNull(detail.item.attention);
          assert.lengthOf((yield* boards.overview).boards[0]?.attentionItems ?? [], 0);
          assert.lengthOf(
            detail.notes.filter((note) => note.text.startsWith("Needs you:")),
            lateSuccess ? 0 : 1,
          );
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );
  }

  it.effect("does not resend while the chat starts before the provider turn is projected", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const item = yield* startItem(world);
      assert.ok(item.workerThreadId);
      const shell = world.shells.get(item.workerThreadId);
      assert.ok(shell);
      world.shells.set(item.workerThreadId, {
        ...shell,
        session: {
          threadId: item.workerThreadId,
          status: "starting",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        },
      });
      yield* TestClock.adjust(Duration.millis(VIBE_PROMPT_START_STALL_MS + 1));
      yield* (yield* VibeScheduler).drain;
      assert.lengthOf(turnStarts(world), 1);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  for (const delivery of ["sleeping", "bound", "absent"] as const) {
    it.effect(
      `manual front Retry queues once before Start with ${delivery} builder delivery`,
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          const boards = yield* setUp;
          const item = yield* startItem(world);
          const { workerThreadId: threadId, promptMessageId: messageId } = item;
          assert.ok(threadId && messageId);
          const at = DateTime.formatIso(yield* DateTime.now);
          yield* inspectBuilder(threadId);
          yield* boards.store.saveItem({
            ...(yield* getItem(item.itemId)),
            status: "needs-you",
            attention: { kind: "dispatch-failed", at, message: "Startup stalled." },
          });
          if (delivery === "sleeping") {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO thread_work_obligations
            (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
             next_attempt_at, created_at, updated_at)
            VALUES ('delivery', ${threadId}, ${`turn-start:${messageId}`}, 'active-turn-recovery',
              'sleeping', 'codex', ${at}, ${at}, ${at})`;
          } else if (delivery === "bound") {
            yield* settleTurn(world, { threadId, messageId, state: "completed" });
          }
          yield* boards.updateBoard({ projectId, autoDequeue: false });
          const neighbor = yield* boards.createItem({
            projectId,
            title: "Other item",
            description: "Wait here.",
          });
          const queued = yield* boards.retryItem(item.itemId, "front");
          assert.strictEqual(queued.status, "queued");
          yield* Effect.flip(boards.retryItem(item.itemId, "front"));
          yield* drainSettled;
          const snapshot = yield* boards.snapshot(projectId);
          assert.strictEqual(snapshot.board.autoDequeue, false);
          assert.deepEqual(
            snapshot.items.filter((row) => row.status === "queued").map((row) => row.itemId),
            [item.itemId, neighbor.itemId],
          );
          const saved = yield* getItem(item.itemId);
          assert.isNull(saved.attention);
          assert.strictEqual(saved.promptMessageId, messageId);
          assert.strictEqual(saved.promptDispatchedAt, item.promptDispatchedAt);
          assert.lengthOf(turnStarts(world), 1);
          yield* boards.startItem(item.itemId);
          yield* drainSettled;
          assert.strictEqual((yield* getItem(item.itemId)).status, "working");
          assert.strictEqual((yield* getItem(neighbor.itemId)).status, "queued");
          assert.lengthOf(turnStarts(world), delivery === "absent" ? 2 : 1);
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );
  }

  for (const delivery of ["sleeping", "bound"] as const) {
    it.effect(`manual Retry keeps the original ${delivery} builder delivery`, () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world);
        const { workerThreadId: threadId, promptMessageId: messageId } = item;
        assert.ok(threadId && messageId);
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* boards.store.saveItem({
          ...item,
          status: "needs-you",
          attention: { kind: "dispatch-failed", at, message: "Startup stalled." },
        });
        if (delivery === "sleeping") {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO thread_work_obligations
            (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
             next_attempt_at, created_at, updated_at)
            VALUES ('delivery', ${threadId}, ${`turn-start:${messageId}`}, 'active-turn-recovery',
              'sleeping', 'codex', ${at}, ${at}, ${at})`;
        } else {
          yield* settleTurn(world, { threadId, messageId, state: "completed" });
        }
        yield* boards.retryItem(item.itemId, delivery === "sleeping" ? "front" : "end");
        yield* drainSettled;
        const resumed = yield* getItem(item.itemId);
        assert.strictEqual(resumed.status, "working");
        assert.isNull(resumed.attention);
        assert.strictEqual(resumed.promptMessageId, messageId);
        assert.strictEqual(resumed.promptDispatchedAt, item.promptDispatchedAt);
        assert.lengthOf(turnStarts(world), 1);
      }).pipe(Effect.provide(makeLayer(world)));
    });
  }

  for (const matchingFirst of [false, true]) {
    it.effect(
      `clears a startup warning when the late builder finished ${matchingFirst ? "before" : "after"} another message`,
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          const boards = yield* setUp;
          const item = yield* startItem(world);
          const { workerThreadId: threadId, promptMessageId: messageId } = item;
          assert.ok(threadId && messageId);
          const scheduler = yield* VibeScheduler;
          const at = DateTime.formatIso(yield* DateTime.now);
          yield* inspectBuilder(threadId);
          yield* boards.store.saveItem({
            ...(yield* getItem(item.itemId)),
            status: "needs-you",
            attention: { kind: "dispatch-failed", at, message: "Startup stalled." },
          });
          const success = settleTurn(world, {
            threadId,
            messageId,
            state: "completed",
            reply: "Finished.\nAGENT_STOP",
          });
          const other = settleTurn(world, {
            threadId,
            messageId: "unrelated",
            state: "error",
            lastError: "Unrelated failure",
            reply: "Failed.",
          });
          if (matchingFirst) {
            yield* success;
          } else {
            yield* other;
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(item.itemId)).status, "needs-you");
          }
          yield* TestClock.adjust(Duration.millis(1));
          if (matchingFirst) yield* other;
          else yield* success;
          yield* scheduler.drain;
          const recovered = yield* getItem(item.itemId);
          assert.strictEqual(recovered.status, "working");
          assert.isNull(recovered.attention);
          assert.lengthOf((yield* boards.overview).boards[0]?.attentionItems ?? [], 0);
          yield* drainSettled;
          assert.strictEqual((yield* getItem(item.itemId)).status, "reviewing");
          assert.lengthOf(
            turnStarts(world).filter((start) => start.threadId === threadId),
            1,
          );
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );
  }

  it.effect("re-sends a prompt that never started a turn, under a fresh command id", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const item = yield* startItem(world);
      const scheduler = yield* VibeScheduler;
      yield* TestClock.adjust(Duration.millis(VIBE_PROMPT_START_STALL_MS + 1_000));
      yield* scheduler.drain;
      const retry = lastTurnStart(world);
      assert.strictEqual(retry.commandId, `vibe-turn:${item.itemId}:1:retry:1`);
      assert.strictEqual(retry.message.messageId, `vibe:${item.itemId}:1`, "same message");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("keeps queue order at capacity and starts one builder across concurrent drains", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      const active = yield* startItem(world);
      const first = yield* boards.createItem({ projectId, title: "First", description: "" });
      const second = yield* boards.createItem({ projectId, title: "Second", description: "" });
      const waiting = yield* boards.store.listItems(projectId);
      const burst = Effect.all([scheduler.drain, scheduler.drain, scheduler.drain], {
        concurrency: "unbounded",
      });
      yield* burst;
      assert.deepStrictEqual(yield* boards.store.listItems(projectId), waiting);
      assert.lengthOf(turnStarts(world), 1);
      yield* boards.store.saveItem({ ...active, status: "done" });
      yield* burst;
      yield* scheduler.drain;
      const picked = yield* getItem(first.itemId);
      assert.strictEqual(picked.status, "working");
      assert.strictEqual(picked.promptAttempts, 0);
      assert.strictEqual(lastTurnStart(world).threadId, picked.workerThreadId);
      assert.lengthOf(turnStarts(world), 2);
      assert.lengthOf(
        world.commands.filter((command) => command.type === "thread.create"),
        2,
      );
      assert.deepStrictEqual(
        yield* getItem(second.itemId),
        waiting.find((item) => item.itemId === second.itemId),
      );
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "holds a queued retry above and at the limit until a checkout reservation clears",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world);
        const at = DateTime.formatIso(yield* DateTime.now);
        // Temporarily free the folder's single slot so `active` can start, then put `item`
        // back in Needs you (dispatch-failed) alongside `reservation` before retrying it.
        yield* boards.store.saveItem({ ...item, status: "done" });
        const active = yield* startItem(world, "Running");
        yield* boards.store.saveItem({
          ...item,
          status: "needs-you",
          attention: {
            kind: "dispatch-failed",
            at,
            message: "The builder exhausted its provider retries.",
          },
        });
        const held = yield* boards.createItem({
          projectId,
          title: "Blocked commit",
          description: "",
        });
        const reservation = yield* getItem(held.itemId);
        yield* boards.store.saveItem({
          ...reservation,
          status: "needs-you",
          attention: { kind: "review-commit-blocked", at, message: "Commit blocked" },
        });
        yield* boards.retryItem(item.itemId, "front");
        const queued = yield* getItem(item.itemId);
        assert.strictEqual(queued.status, "queued");
        yield* drainSettled;
        assert.deepStrictEqual(yield* getItem(item.itemId), queued);
        yield* boards.store.saveItem({ ...active, status: "done" });
        yield* TestClock.adjust(Duration.millis(VIBE_PROMPT_START_STALL_MS + 1_000));
        yield* drainSettled;
        assert.deepStrictEqual(yield* getItem(item.itemId), queued);
        assert.lengthOf(turnStarts(world), 2);
        yield* boards.store.saveItem({ ...reservation, status: "done" });
        yield* Effect.all([scheduler.drain, scheduler.drain], { concurrency: "unbounded" });
        const resumed = yield* getItem(item.itemId);
        assert.strictEqual(resumed.status, "working");
        assert.strictEqual(resumed.promptAttempts, 0);
        assert.notStrictEqual(resumed.promptMessageId, item.promptMessageId);
        assert.strictEqual(lastTurnStart(world).message.messageId, resumed.promptMessageId);
        assert.include(
          lastTurnStart(world).message.text,
          "It stopped because: The builder exhausted",
        );
        assert.lengthOf(turnStarts(world), 3);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect("keeps the only slot through Needs you and manual resume until requeue", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      yield* boards.updateBoard({ projectId, maxConcurrentAgents: 1, autoDequeue: true });
      const first = yield* startItem(world, "Interrupted");
      assert.ok(first.workerThreadId && first.promptMessageId);
      yield* settleTurn(world, {
        threadId: first.workerThreadId,
        messageId: first.promptMessageId,
        state: "interrupted",
      });
      yield* drainSettled;
      assert.strictEqual((yield* getItem(first.itemId)).status, "needs-you");
      const waiting = yield* boards.createItem({ projectId, title: "Waiting", description: "" });
      const queued = yield* getItem(waiting.itemId);
      const stoppedShell = world.shells.get(first.workerThreadId)!;
      yield* Effect.all([scheduler.drain, scheduler.drain], { concurrency: "unbounded" });
      assert.deepStrictEqual(yield* getItem(waiting.itemId), queued);
      resumeBuilderChat(world, first.workerThreadId);
      yield* scheduler.drain;
      const resumed = yield* getItem(first.itemId);
      assert.strictEqual(resumed.status, "working");
      assert.isNull(resumed.attention);
      assert.strictEqual(resumed.promptMessageId, first.promptMessageId);
      yield* drainSettled;
      assert.strictEqual((yield* getItem(first.itemId)).status, "working");
      assert.deepStrictEqual(yield* getItem(waiting.itemId), queued);
      assert.lengthOf(turnStarts(world), 1);

      world.shells.set(first.workerThreadId, stoppedShell);
      yield* drainSettled;
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(first.itemId)).status, "needs-you");
      assert.deepStrictEqual(yield* getItem(waiting.itemId), queued);
      yield* boards.retryItem(first.itemId, "end");
      yield* scheduler.drain;
      yield* scheduler.drain;
      const picked = yield* getItem(waiting.itemId);
      assert.strictEqual(picked.status, "working");
      assert.strictEqual(lastTurnStart(world).threadId, picked.workerThreadId);
      assert.lengthOf(turnStarts(world), 2);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("retains the same delivery through a missing shell and provider sign-in", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const scheduler = yield* VibeScheduler;
      const {
        itemId,
        workerThreadId: threadId,
        promptMessageId: messageId,
      } = yield* startItem(world);
      assert.ok(threadId && messageId);
      const now = DateTime.formatIso(yield* DateTime.now);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO thread_work_obligations
        (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,created_at,updated_at)
        VALUES ('auth',${threadId},${`turn-start:${messageId}`},'active-turn-recovery','blocked-authentication','codex',${now},${now})`;
      const shell = world.shells.get(threadId)!;
      world.shells.delete(threadId);
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(itemId)).status, "working");
      world.shells.set(threadId, shell);
      yield* drainSettled;
      assert.include((yield* getItem(itemId)).attention?.message ?? "", "Sign in");
      yield* sql`UPDATE thread_work_obligations SET state='pending' WHERE obligation_id='auth'`;
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(itemId)).status, "working");
      assert.lengthOf(turnStarts(world), 1);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "does not revive a stopped fresh builder on a model switch and sends only one explicit Resume",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world);
        const { itemId, workerThreadId: threadId } = item;
        assert.ok(threadId);
        yield* exhaustBuilder(itemId, "thread.turn-interrupt-requested");
        yield* boards.updateBoard({
          projectId,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "alternate" },
        });
        const burst = Effect.all([scheduler.drain, scheduler.drain], { concurrency: "unbounded" });
        yield* burst;
        assert.strictEqual((yield* getItem(itemId)).status, "needs-you");
        assert.lengthOf(turnStarts(world), 1);
        yield* boards.retryItem(itemId, "front");
        yield* burst;
        yield* burst;
        const resumed = lastTurnStart(world);
        assert.include(resumed.message.text, "back up from where it stopped");
        assert.notEqual(resumed.message.messageId, item.promptMessageId);
        assert.lengthOf(turnStarts(world), 2);
        yield* settleTurn(world, {
          threadId,
          messageId: resumed.message.messageId,
          state: "completed",
        });
        yield* submitInspected({ threadId, summary: "Verified." });
        yield* drainSettled;
        assert.strictEqual((yield* getItem(itemId)).status, "reviewing");
        assert.lengthOf(
          turnStarts(world).filter((c) => c.threadId === threadId),
          2,
        );
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect("waits for capacity before resuming an exhausted builder on a new model", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      const item = yield* startItem(world);
      const { workerThreadId: threadId, promptMessageId: messageId } = item;
      assert.ok(threadId && messageId);
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO thread_work_obligations
          (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
           blocked_reason, created_at, updated_at)
        VALUES ('delivery', ${threadId}, ${`turn-start:${messageId}`}, 'active-turn-recovery',
          'cancelled', 'codex', 'Gave up after 8 failed attempts: private diagnostic', ${now}, ${now})
      `;
      yield* drainSettled;
      const paused = yield* getItem(item.itemId);
      assert.include(paused.attention?.message ?? "", "exhausted its provider retries");
      // A legacy board may already have more paused items than available slots.
      const other = yield* boards.createItem({
        projectId,
        title: "Another paused item",
        description: "",
      });
      const active = {
        ...(yield* getItem(other.itemId)),
        status: "needs-you" as const,
        attention: { kind: "no-submit" as const, message: "Awaiting retry", at: now },
      };
      yield* boards.store.saveItem(active);
      const nextModel = { instanceId: ProviderInstanceId.make("codex"), model: "replacement" };
      yield* boards.updateBoard({ projectId, modelSelection: nextModel });
      const burst = Effect.all([scheduler.drain, scheduler.drain], { concurrency: "unbounded" });
      yield* burst;
      const starts = () => turnStarts(world).filter((turn) => turn.threadId === threadId);
      assert.lengthOf(starts(), 1);
      assert.deepStrictEqual(yield* getItem(item.itemId), paused);
      yield* boards.store.saveItem({ ...active, status: "done" });
      yield* burst;
      yield* scheduler.drain;
      assert.lengthOf(starts(), 2);
      assert.deepStrictEqual(starts()[1]?.modelSelection, nextModel);
      assert.strictEqual((yield* getItem(item.itemId)).status, "working");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("snoozes a project on the dashboard without touching its board status", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const summary = Effect.map(
        boards.overview,
        (overview) => overview.boards.find((board) => board.projectId === projectId)!,
      );
      const wakeAt = "2026-06-02T09:00:00.000Z";

      // A project nobody has opened has no board row yet, and an offset time is stored as UTC.
      const snoozed = yield* boards.updateBoard({
        projectId,
        snoozedUntil: "2026-06-02T11:00:00+02:00",
      });
      assert.strictEqual(snoozed.board.snoozedUntil, wakeAt);
      assert.strictEqual(snoozed.board.status, "running");
      assert.strictEqual((yield* summary).snoozedUntil, wakeAt);
      assert.strictEqual((yield* summary).status, "running");

      // Later saves of the same board keep the snooze.
      yield* boards.updateBoard({ projectId, status: "paused" });
      yield* boards.updateBoard({ projectId, maxConcurrentAgents: 3 });
      assert.strictEqual((yield* summary).snoozedUntil, wakeAt);
      assert.strictEqual((yield* summary).status, "paused");

      for (const invalid of ["soon", "2026-05-31T09:00:00.000Z", "2026-06-01T12:00:00.000Z"]) {
        const refused = yield* Effect.flip(
          boards.updateBoard({ projectId, snoozedUntil: invalid }),
        );
        assert.strictEqual(refused._tag, "VibeInvalidRequestError");
        assert.strictEqual((yield* summary).snoozedUntil, wakeAt);
      }

      const woken = yield* boards.updateBoard({ projectId, snoozedUntil: null });
      assert.isNull(woken.board.snoozedUntil);
      assert.isNull((yield* summary).snoozedUntil);
      assert.strictEqual((yield* summary).status, "paused");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("runs one item at a time in a folder, whatever the board allows", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      yield* boards.updateBoard({ projectId, maxConcurrentAgents: 4 });
      yield* boards.createItem({ projectId, title: "First", description: "" });
      yield* boards.createItem({ projectId, title: "Second", description: "" });
      const scheduler = yield* VibeScheduler;
      yield* scheduler.drain;
      const store = yield* VibeStore;
      const items = yield* store.listItems(projectId);
      assert.deepStrictEqual(
        items.map((item) => [item.title, item.status]),
        [
          ["First", "working"],
          ["Second", "queued"],
        ],
      );

      // Another slot would not help a folder, so the count is left alone.
      const refused = yield* Effect.flip(
        boards.startItem(items[1]!.itemId, { addSlotFrom: NonNegativeInt.make(4) }),
      );
      assert.include(refused.message, "one active item at a time");
      assert.strictEqual((yield* boards.ensureBoard(projectId)).maxConcurrentAgents, 4);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  for (const criterion of [
    "[execution] Update the README and verify a saved draft survives a power cycle",
    "[execution] Verify a saved draft survives a power cycle and update the README",
  ] as const) {
    it.effect(
      `blocks inspection-only claims and accepts reviewer execution for ${criterion}`,
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          const boards = yield* setUp;
          const item = yield* startItem(world);
          yield* boards.store.saveItem({
            ...item,
            description: `## Acceptance\n- ${criterion}`,
          });
          const review = yield* handInAndOpenReview(world, item.itemId);
          const threadId = review.reviewerThreadId;
          const evidence = yield* passingEvidence(threadId);
          const inspectionError = yield* boards
            .submitReview({
              threadId,
              grades: passingGrades,
              summary: "Metadata consistent.",
              evidence: {
                ...evidence,
                checks: evidence.checks.map((check) => ({ ...check, kind: "inspection" as const })),
              },
            })
            .pipe(Effect.flip);
          assert.include(inspectionError.message, "C1 requires independent execution proof");
          assert.include(inspectionError.message, "inspection alone");
          const saved = Option.getOrThrow(yield* boards.store.getReview(review.reviewId));
          assert.isEmpty(saved.grades);
          assert.strictEqual((yield* getItem(item.itemId)).status, "reviewing");
          yield* boards.submitReview({
            threadId,
            grades: failingGrades,
            summary: "Needs runtime proof.",
            evidence,
          });
          const live = (yield* boards.snapshot(projectId)).reviews.find(
            (r) => r.reviewId === review.reviewId,
          );
          assert.deepStrictEqual(live?.reportedChecks, [
            { criterion: "C1", kind: "inspection", source: "reviewer", status: "passed" },
          ]);
          assert.isUndefined(live?.evidence);
          const detail = yield* boards.itemDetail(item.itemId);
          assert.isTrue(
            detail.notes.some((note) => note.text.includes("C1 · Inspection · reviewer · passed")),
          );
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );
  }

  it.effect("holds a stale checkout before hand-in and again before review", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world);
        assert.ok(item.workerThreadId && item.worktreePath && item.promptMessageId);
        const threadId = item.workerThreadId;
        const saved = yield* inspectBuilder(threadId);
        const file = NodePath.join(item.worktreePath, "app.txt");
        NodeFS.writeFileSync(file, "edited after inspection");
        const error = yield* Effect.flip(
          boards.submitWork({ threadId, summary: "Ready", ...saved }),
        );
        assert.include(error.message, "C1 stale");
        yield* submitInspected({ threadId, summary: "Checked the edited file" });
        NodeFS.writeFileSync(file, "edited after hand-in");
        yield* settleTurn(world, { threadId, messageId: item.promptMessageId, state: "completed" });
        yield* drainSettled;
        const held = yield* getItem(item.itemId);
        assert.isNull(held.activeReviewId);
        assert.isNull(held.submittedAt);
        assert.strictEqual(held.status, "working");
        assert.include(
          held.resumeNote ?? held.promptText ?? "",
          "C1 ([inspection] Inspect the settings page source.) stale",
        );
      }),
    ),
  );

  it.effect("blocks grade-only approval before automatic release", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const item = yield* startItem(world);
      const review = yield* handInAndOpenReview(world, item.itemId);
      const result = yield* boards
        .submitReview({
          threadId: review.reviewerThreadId,
          grades: passingGrades,
          summary: "Looks good.",
        })
        .pipe(Effect.result);
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure")
        assert.include(result.failure.message, "independent observation");
      const saved = Option.getOrThrow(yield* (yield* VibeStore).getReview(review.reviewId));
      assert.isEmpty(saved.grades);
      assert.strictEqual((yield* getItem(item.itemId)).status, "reviewing");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "refuses stale or missing persisted proof before auto-merge, even without a release agent",
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          yield* boards.updateBoard({
            projectId,
            releaseApproval: "auto",
            autoReleaseReview: false,
          });
          const item = yield* startItem(world);
          assert.ok(item.worktreePath);
          NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "new");
          const review = yield* handInAndOpenReview(world, item.itemId);
          yield* gradeAndSettle(world, review, passingGrades);
          assert.strictEqual((yield* getItem(item.itemId)).status, "merging");
          const store = yield* VibeStore;
          const saved = Option.getOrThrow(yield* store.getReview(review.reviewId));
          assert.ok(saved.evidence);
          assert.deepEqual(
            (yield* boards.itemDetail(item.itemId)).reviews[0]?.evidence,
            saved.evidence,
          );
          yield* store.saveReview({ ...saved, evidence: null });
          yield* (yield* VibeScheduler).drain;
          const blocked = yield* getItem(item.itemId);
          assert.strictEqual(blocked.attention?.kind, "merge-blocked");
          assert.include(blocked.attention?.message ?? "", "Retest");
          assert.strictEqual(gitOutput(world.workspaceRoot, "show", "HEAD:app.txt"), "base");
        }),
      ),
  );

  it.effect(
    "corrects rejected MCP review formats and records only the first valid submission",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        yield* setUp;
        const item = yield* startItem(world);
        const { reviewerThreadId: threadId } = yield* handInAndOpenReview(world, item.itemId);
        const evidence = yield* passingEvidence(threadId);
        const input = { grades: passingGrades, summary: "Good.", evidence };
        const toolkit = yield* VibeToolkit.pipe(Effect.provide(VibeToolkitHandlersLive));
        const submit = (payload: unknown) =>
          toolkit.handle("vibe_submit_review", payload as VibeSubmitReviewInput).pipe(
            Stream.unwrap,
            Stream.runLast,
            Effect.provideService(McpInvocationContext, {
              environmentId: EnvironmentId.make("test"),
              threadId,
              providerInstanceId: ProviderInstanceId.make("mock"),
              providerSessionId: "test",
              capabilities: new Set(["vibe"] as const),
              issuedAt: 1,
            }),
          );
        const check = evidence.checks[0]!;
        const invalid = (value: unknown) => ({
          ...input,
          evidence: { ...evidence, checks: [value] },
        });
        for (const [payload, field, allowed] of [
          [invalid({ criterionId: "C1" }), "evidence.checks[0].criterion", "listed criterion ID"],
          [
            invalid({ ...check, status: "blocked" }),
            "evidence.checks[0].status",
            "passed|failed|skipped|unavailable",
          ],
          [
            invalid({ ...check, source: "private".repeat(10000) }),
            "evidence.checks[0].source",
            "reviewer|builder|runner|attested-ci",
          ],
          [invalid(null), "evidence.checks[0]", "criterion"],
          [{ ...input, summary: null }, "summary", "string"],
          [{ ...input, grades: [] }, "grades", "discipline"],
          [
            { ...input, grades: [{ ...passingGrades[0], grade: "S" }] },
            "grades[0].grade",
            "A+|A|A-",
          ],
        ] as const) {
          const error = yield* submit(payload).pipe(Effect.flip);
          assert.strictEqual(error._tag, "AiError");
          assert.include(error.message, field);
          assert.include(error.message, allowed);
          assert.notInclude(error.message, "private");
          assert.isBelow(error.message.length, 700);
        }
        const store = yield* VibeStore;
        const saved = store.getReviewByThread(threadId).pipe(Effect.map(Option.getOrThrow));
        assert.deepStrictEqual((yield* saved).grades, []);
        const { result } = Option.getOrThrow(yield* submit(input));
        assert.ok("status" in result);
        assert.strictEqual(result.status, "recorded");
        const twice = yield* submit({ ...input, grades: failingGrades }).pipe(Effect.flip);
        assert.include(twice.message, "already submitted");
        assert.deepStrictEqual((yield* saved).grades, passingGrades);
        assert.deepStrictEqual((yield* saved).evidence, evidence);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect("stores CI provenance in item detail and keeps envelopes off the board stream", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world);
        const review = yield* handInAndOpenReview(world, item.itemId);
        const evidence = yield* passingEvidence(review.reviewerThreadId);
        const proof = {
          criterion: "C1",
          digest: "a".repeat(64),
          keySha256: "b".repeat(64),
          envelope: "signed test envelope",
          blocker: null,
        };
        const lookup = vi.spyOn(attestedCi, "readCi").mockReturnValue({ receipts: [proof] });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            lookup.mockRestore();
          }),
        );
        assert.include(yield* boards.ciReceipts(review.reviewerThreadId), proof.digest);
        assert.include(yield* boards.ciReceipts(review.reviewerThreadId, "C1"), proof.envelope);
        yield* boards.submitReview({
          threadId: review.reviewerThreadId,
          grades: passingGrades,
          summary: "Smoke suite verified.",
          evidence: {
            ...evidence,
            checks: evidence.checks.map((c) =>
              c.criterion === "C1"
                ? {
                    ...c,
                    source: "attested-ci" as const,
                    kind: "execution" as const,
                    artifact: proof.digest,
                  }
                : c,
            ),
          },
        });
        const detail = yield* boards.itemDetail(item.itemId);
        assert.isTrue(
          detail.notes.some((note) =>
            note.text.includes("C1 · Execution (attested) · attested-ci · passed"),
          ),
        );
        const saved = detail.reviews[0];
        assert.strictEqual(saved?.evidence?.attestations?.[0]?.envelope, proof.envelope);
        const streamed = (yield* boards.snapshot(projectId)).reviews.find(
          (r) => r.reviewId === review.reviewId,
        );
        assert.deepEqual(streamed?.ciReceipts, [{ criterion: "C1", keySha256: proof.keySha256 }]);
        assert.isUndefined(streamed?.evidence);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("takes grades only from the open review's own chat, and only once", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const item = yield* startItem(world);
      const review = yield* handInAndOpenReview(world, item.itemId);
      assert.ok(item.workerThreadId);

      const deniedLookup = yield* boards.ciReceipts(item.workerThreadId).pipe(Effect.flip);
      assert.strictEqual(deniedLookup._tag, "VibeNotFoundError");
      assert.include(yield* boards.ciReceipts(review.reviewerThreadId), "unsupported");
      const evidence = yield* passingEvidence(review.reviewerThreadId);
      const disabled = yield* boards
        .submitReview({
          threadId: review.reviewerThreadId,
          grades: passingGrades,
          summary: "External",
          evidence: {
            ...evidence,
            checks: evidence.checks.map((check) => ({ ...check, source: "attested-ci" as const })),
          },
        })
        .pipe(Effect.flip);
      assert.include(disabled.message, "unsupported");
      const fromWorker = yield* boards
        .submitReview({ threadId: item.workerThreadId, grades: passingGrades, summary: "Mine." })
        .pipe(Effect.flip);
      assert.strictEqual(fromWorker._tag, "VibeNotFoundError");

      const fromStranger = yield* boards
        .submitReview({
          threadId: ThreadId.make(`${VIBE_REVIEW_THREAD_ID_PREFIX}${item.itemId}:9:forged`),
          grades: passingGrades,
          summary: "Forged.",
        })
        .pipe(Effect.flip);
      assert.strictEqual(fromStranger._tag, "VibeNotFoundError");

      const workAgain = yield* boards
        .submitWork({ threadId: review.reviewerThreadId, summary: "Not mine." })
        .pipe(Effect.flip);
      assert.strictEqual(workAgain._tag, "VibeNotFoundError");

      yield* boards.submitReview({
        threadId: review.reviewerThreadId,
        grades: passingGrades,
        evidence: yield* passingEvidence(review.reviewerThreadId),
        summary: "Good.",
      });
      const twice = yield* boards
        .submitReview({ threadId: review.reviewerThreadId, grades: failingGrades, summary: "No." })
        .pipe(Effect.flip);
      assert.strictEqual(twice._tag, "VibeInvalidRequestError");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("uses separate Builder, Reviewer, and Advisor models when configured", () => {
    const world = newWorld();
    const builderModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("builder-provider"),
      model: "builder-fast",
    };
    const advisorModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("advisor-provider"),
      model: "advisor-deep",
    };
    const reviewerModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("reviewer-provider"),
      model: "reviewer-strict",
    };
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      yield* boards.updateBoard({
        projectId,
        modelSelection: builderModel,
        advisorModelSelection: advisorModel,
        reviewerModelSelection: reviewerModel,
      });

      const createdItem = yield* boards.createItem({
        projectId,
        title: "Build dashboard",
        description: "Show key project metrics.",
      });

      // Claim + worker chat created with builderModel
      yield* scheduler.drain;
      // Start triggers advisor consultation + creates advisor chat with advisorModel
      yield* scheduler.drain;
      // Advisor prompt dispatched
      yield* scheduler.drain;

      const advising = yield* getItem(createdItem.itemId);
      assert.ok(advising.workerThreadId);
      assert.ok(advising.advisorThreadId);
      assert.isTrue(advising.advisorThreadId.startsWith(VIBE_ADVISOR_THREAD_ID_PREFIX));
      assert.strictEqual(advising.advisorReason, "start");
      assert.ok(advising.advisorPromptMessageId);

      const workerCreate = world.commands.find(
        (command) =>
          command.type === "thread.create" && command.threadId === advising.workerThreadId,
      );
      const advisorCreate = world.commands.find(
        (command) =>
          command.type === "thread.create" && command.threadId === advising.advisorThreadId,
      );
      assert.ok(workerCreate && workerCreate.type === "thread.create");
      assert.ok(advisorCreate && advisorCreate.type === "thread.create");
      assert.deepStrictEqual(workerCreate.modelSelection, builderModel);
      assert.deepStrictEqual(advisorCreate.modelSelection, advisorModel);

      // Advisor completes with concrete guidance
      yield* settleTurn(world, {
        threadId: advising.advisorThreadId,
        messageId: advising.advisorPromptMessageId,
        state: "completed",
        reply: "Start by adding KPI cards in OverviewPage.tsx.\n\nAGENT_STOP",
      });
      yield* drainSettled;

      const working = yield* getItem(createdItem.itemId);
      assert.strictEqual(working.advisorThreadId, null);
      assert.ok(working.promptMessageId);
      const builderStart = lastTurnStart(world);
      assert.strictEqual(builderStart.threadId, working.workerThreadId);
      assert.include(builderStart.message.text, "Advisor guidance:");
      assert.include(builderStart.message.text, "Start by adding KPI cards in OverviewPage.tsx.");

      // Hand in work and check that reviewer uses reviewerModel
      const review = yield* handInAndOpenReview(world, createdItem.itemId);
      const reviewerCreate = world.commands.find(
        (command) =>
          command.type === "thread.create" && command.threadId === review.reviewerThreadId,
      );
      assert.ok(reviewerCreate && reviewerCreate.type === "thread.create");
      assert.deepStrictEqual(reviewerCreate.modelSelection, reviewerModel);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "consults the advisor when consecutive failed reviews do not increase the grade",
    () => {
      const world = newWorld();
      const advisorModel: ModelSelection = {
        instanceId: ProviderInstanceId.make("advisor-provider"),
        model: "advisor-deep",
      };
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        // Start without advisor so round 1 begins directly, then enable advisor before reviews.
        const item = yield* startItem(world, "Fix tricky layout bug");
        yield* boards.updateBoard({ projectId, advisorModelSelection: advisorModel });

        // Round 1 fails at C -> first failure, goes directly to builder (no advisor yet)
        const round1 = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, round1, failingGrades);
        const afterRound1 = yield* getItem(item.itemId);
        assert.strictEqual(afterRound1.status, "working");
        assert.strictEqual(afterRound1.advisorThreadId, null);
        yield* scheduler.drain; // dispatch revision 1

        // Round 2 also fails at C (stalled!) -> triggers stuck advisor
        const round2 = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, round2, failingGrades);
        const stuck = yield* getItem(item.itemId);
        assert.strictEqual(stuck.status, "working");
        assert.ok(stuck.advisorThreadId);
        assert.strictEqual(stuck.advisorReason, "stuck");

        // Create advisor chat and send stuck diagnosis prompt
        yield* scheduler.drain;
        yield* scheduler.drain;
        const advisorPrompt = lastTurnStart(world);
        assert.strictEqual(advisorPrompt.threadId, stuck.advisorThreadId);
        assert.include(advisorPrompt.message.text, "C -> C");

        // Advisor replies with recovery plan -> injected into builder revision prompt
        const advising = yield* getItem(item.itemId);
        assert.ok(advising.advisorThreadId && advising.advisorPromptMessageId);
        yield* settleTurn(world, {
          threadId: advising.advisorThreadId,
          messageId: advising.advisorPromptMessageId,
          state: "completed",
          reply: "Add aria-label on SaveButton in page.tsx:40.\n\nAGENT_STOP",
        });
        yield* drainSettled;

        const revised = lastTurnStart(world);
        assert.strictEqual(revised.threadId, item.workerThreadId);
        assert.include(revised.message.text, "Advisor guidance:");
        assert.include(revised.message.text, "Add aria-label on SaveButton in page.tsx:40.");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect("falls back to the builder if the advisor chat is interrupted", () => {
    const world = newWorld();
    const advisorModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("advisor-provider"),
      model: "advisor-deep",
    };
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      yield* boards.updateBoard({ projectId, advisorModelSelection: advisorModel });
      const created = yield* boards.createItem({
        projectId,
        title: "Resilient build",
        description: "Should proceed even if advisor stops.",
      });
      yield* scheduler.drain; // claim + worker chat
      yield* scheduler.drain; // start advisor + create advisor chat
      yield* scheduler.drain; // dispatch advisor prompt
      const advising = yield* getItem(created.itemId);
      assert.ok(advising.advisorThreadId && advising.advisorPromptMessageId);

      yield* settleTurn(world, {
        threadId: advising.advisorThreadId,
        messageId: advising.advisorPromptMessageId,
        state: "interrupted",
      });
      yield* drainSettled;

      const working = yield* getItem(created.itemId);
      assert.strictEqual(working.status, "working");
      assert.strictEqual(working.advisorThreadId, null);
      assert.ok(working.promptMessageId);
      const builderTurn = lastTurnStart(world);
      assert.strictEqual(builderTurn.threadId, working.workerThreadId);
      assert.include(builderTurn.message.text, "Resilient build");
    }).pipe(Effect.provide(makeLayer(world)));
  });
});

describe("VibeScheduler in a git project", () => {
  const withRepository = <A, E, R>(world: World, run: Effect.Effect<A, E, R>) => {
    const scratch = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-add-slot-")),
    );
    world.workspaceRoot = NodePath.join(scratch, "repo");
    makeRepository(world.workspaceRoot);
    return run.pipe(
      Effect.provide(makeLayer(world, { realGit: true })),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
    );
  };
  const agentCount = Effect.gen(function* () {
    const boards = yield* VibeBoards;
    return (yield* boards.snapshot(projectId)).board.maxConcurrentAgents;
  });
  const queueItem = (title: string) =>
    Effect.gen(function* () {
      const boards = yield* VibeBoards;
      return yield* boards.createItem({ projectId, title, description: "" });
    });

  it.effect(
    "adds a slot and starts exactly the chosen item, once, without pausing anything",
    () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const active = yield* startItem(world, "Running item");
          const first = yield* queueItem("First in the queue");
          const target = yield* queueItem("Urgent item");
          const addSlotFrom = yield* agentCount;
          assert.strictEqual(addSlotFrom, 1);

          // Two clients press at once while Auto looks for work to start.
          const start = Effect.option(boards.startItem(target.itemId, { addSlotFrom }));
          const [one, two] = yield* Effect.all([start, start, scheduler.drain], {
            concurrency: "unbounded",
          });
          assert.lengthOf([one, two].filter(Option.isSome), 1);
          yield* scheduler.drain;

          assert.strictEqual(yield* agentCount, 2);
          assert.strictEqual((yield* getItem(active.itemId)).status, "working");
          assert.strictEqual((yield* getItem(target.itemId)).status, "working");
          assert.ok((yield* getItem(target.itemId)).workerThreadId);
          assert.strictEqual((yield* getItem(first.itemId)).status, "queued");
          assert.isFalse(world.commands.some((entry) => entry.type === "thread.turn.interrupt"));
          const notes = yield* boards.store.listItemNotes(target.itemId, 20);
          assert.isTrue(notes.some((note) => note.text.includes("agent count from 1 to 2")));

          // A press that still shows the old count neither starts nor raises again.
          const outdated = yield* Effect.flip(boards.startItem(first.itemId, { addSlotFrom }));
          assert.include(outdated.message, "agent count is now 2");
          assert.strictEqual(yield* agentCount, 2);
          assert.strictEqual((yield* getItem(first.itemId)).status, "queued");
        }),
      );
    },
  );

  describe("priority-scheduled tickets", () => {
    const minutesFromNow = (minutes: number) =>
      Effect.map(DateTime.now, (now) =>
        IsoDateTime.make(DateTime.formatIso(DateTime.add(now, { minutes }))),
      );
    /** Queues a priority-scheduled ticket that comes due in one minute. */
    const queuePriorityRun = (title: string, extra: Partial<VibeItemCreateInput> = {}) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        return yield* boards.createItem({
          projectId,
          title,
          description: "[inspection] Inspect the settings page source.",
          schedule: { kind: "once", runAt: yield* minutesFromNow(1), priority: true },
          ...extra,
        });
      });
    const comesDue = Effect.gen(function* () {
      yield* TestClock.adjust(Duration.minutes(1));
      yield* (yield* VibeScheduler).drain;
    });
    const setPriority = (itemId: VibeItemId, priority: "low" | "high") =>
      Effect.flatMap(VibeBoards, (boards) => boards.updateItem({ itemId, priority }));
    const statusOf = (itemId: VibeItemId) => Effect.map(getItem(itemId), (item) => item.status);
    const noteTexts = (itemId: VibeItemId) =>
      Effect.gen(function* () {
        const notes = yield* (yield* VibeStore).listItemNotes(itemId, 50);
        return notes.map((note) => note.text);
      });
    const interrupted = (world: World) =>
      world.commands.flatMap((command) =>
        command.type === "thread.turn.interrupt" ? [command.threadId] : [],
      );
    const finish = (itemId: VibeItemId) =>
      Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* (yield* VibeStore).saveItem({
          ...(yield* getItem(itemId)),
          status: "done",
          completedAt: now,
        });
      });

    it.effect("pauses the lowest-priority, newest ticket on a full board and resumes it", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({ projectId, maxConcurrentAgents: 3 });
          const started: Array<VibeItemRecord> = [];
          for (const [title, priority] of [
            ["Older low", "low"],
            ["Newer low", "low"],
            ["Newest high", "high"],
          ] as const) {
            const item = yield* startItem(world, title);
            yield* setPriority(item.itemId, priority);
            started.push(yield* getItem(item.itemId));
            yield* TestClock.adjust(Duration.minutes(1));
          }
          const [olderLow, newerLow, newestHigh] = started;
          assert.ok(olderLow && newerLow && newestHigh);
          const waiting = yield* queueItem("Waiting low");
          yield* setPriority(waiting.itemId, "low");
          const urgent = yield* queuePriorityRun("Urgent audit", { priority: "low" });

          // Nothing moves before it is due.
          yield* scheduler.drain;
          assert.strictEqual(yield* statusOf(urgent.itemId), "queued");
          assert.deepStrictEqual(interrupted(world), []);

          yield* comesDue;
          const run = yield* getItem(urgent.itemId);
          assert.strictEqual(run.status, "working");
          assert.strictEqual(run.scheduleRunCount, 1);
          const paused = yield* getItem(newerLow.itemId);
          assert.strictEqual(paused.status, "queued");
          assert.include(paused.resumeNote ?? "", "Pick up right where you left off");
          assert.isBelow(paused.position, (yield* getItem(waiting.itemId)).position);
          assert.deepStrictEqual(interrupted(world), [newerLow.workerThreadId]);
          assert.strictEqual(yield* statusOf(olderLow.itemId), "working");
          assert.strictEqual(yield* statusOf(newestHigh.itemId), "working");
          assert.isTrue(
            (yield* noteTexts(newerLow.itemId)).some(
              (text) => text.startsWith("Paused") && text.includes('"Urgent audit"'),
            ),
          );
          assert.isTrue(
            (yield* noteTexts(urgent.itemId)).some(
              (text) => text.startsWith("Priority schedule") && text.includes('"Newer low"'),
            ),
          );

          // One trigger pauses one ticket, however often the board is looked at.
          yield* scheduler.drain;
          yield* scheduler.drain;
          assert.lengthOf(interrupted(world), 1);
          assert.lengthOf(yield* boards.slotHolders(), 3);

          yield* finish(urgent.itemId);
          yield* scheduler.drain;
          yield* scheduler.drain;
          const resumed = yield* getItem(newerLow.itemId);
          assert.strictEqual(resumed.status, "working");
          assert.strictEqual(resumed.workerThreadId, newerLow.workerThreadId);
          assert.strictEqual(resumed.worktreePath, newerLow.worktreePath);
          assert.include(lastTurnStart(world).message.text, "Pick up right where you left off");
          assert.strictEqual(yield* statusOf(waiting.itemId), "queued");
        }),
      );
    });

    it.effect("gives two runs due together two different tickets to replace", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          const boards = yield* setUp;
          yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });
          const one = yield* startItem(world, "One");
          const two = yield* startItem(world, "Two");
          const first = yield* queuePriorityRun("First audit");
          const second = yield* queuePriorityRun("Second audit");
          const third = yield* queuePriorityRun("Third audit");
          yield* comesDue;
          assert.strictEqual(yield* statusOf(first.itemId), "working");
          assert.strictEqual(yield* statusOf(second.itemId), "working");
          assert.strictEqual(yield* statusOf(one.itemId), "queued");
          assert.strictEqual(yield* statusOf(two.itemId), "queued");

          // Only priority runs are left, and they never pause each other.
          assert.strictEqual(yield* statusOf(third.itemId), "queued");
          const next = (yield* boards.snapshot(projectId)).items.find(
            (item) => item.status === "queued",
          );
          assert.strictEqual(next?.itemId, third.itemId);
          yield* finish(first.itemId);
          yield* (yield* VibeScheduler).drain;
          assert.strictEqual(yield* statusOf(third.itemId), "working");
        }),
      );
    });

    it.effect("pauses nobody while the run could not start anyway", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const active = yield* startItem(world, "Running item");
          const other = yield* queueItem("Other item");
          const urgent = yield* queuePriorityRun("Urgent audit");
          const expectHeld = (why: string) =>
            Effect.gen(function* () {
              yield* scheduler.drain;
              assert.strictEqual(yield* statusOf(urgent.itemId), "queued", why);
              assert.strictEqual(yield* statusOf(active.itemId), "working");
              assert.deepStrictEqual(interrupted(world), []);
            });

          // Manual pickup: the owner starts queued work, but the run still moves up the queue.
          yield* boards.updateBoard({ projectId, autoDequeue: false });
          yield* TestClock.adjust(Duration.minutes(1));
          yield* expectHeld("manual pickup");
          assert.isBelow(
            (yield* getItem(urgent.itemId)).position,
            (yield* getItem(other.itemId)).position,
          );
          yield* boards.updateBoard({ projectId, autoDequeue: true, status: "running" });

          // Another item holds the board.
          const running = yield* getItem(active.itemId);
          yield* boards.store.saveItem({ ...running, mergePriority: true });
          yield* expectHeld("a hold on the board");
          yield* boards.store.saveItem(running);

          // The board's provider is out of usage.
          const limited = yield* getItem(other.itemId);
          yield* boards.store.saveItem({
            ...limited,
            status: "needs-you",
            attention: {
              kind: "usage-limit",
              message: "Builder paused on a usage limit.",
              at: limited.createdAt,
            },
          });
          yield* expectHeld("a usage limit");
          yield* boards.store.saveItem(limited);

          // The computer is short of memory.
          world.hostMemory = { freePercent: 5, lowPercent: 25 };
          yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));
          yield* expectHeld("short on memory");
          world.hostMemory = { freePercent: 60, lowPercent: 25 };
          yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));

          yield* scheduler.drain;
          assert.strictEqual(yield* statusOf(urgent.itemId), "working");
          assert.strictEqual(yield* statusOf(active.itemId), "queued");
        }),
      );
    });

    it.effect("takes over a busy device from the ticket that holds it", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const gpu = [{ resource: "GPU", amount: 60, unit: "percent" as const }];
          yield* boards.updateBoard({
            projectId,
            maxConcurrentAgents: 2,
            hostResources: [
              { name: "GPU", mode: "percentage", capacity: 90, kind: "preset", presetId: "gpu" },
            ],
          });
          const renders = yield* boards.createItem({
            projectId,
            title: "Renders",
            description: "",
            requiredResources: gpu,
          });
          yield* scheduler.drain;
          yield* scheduler.drain;
          yield* TestClock.adjust(Duration.minutes(1));
          const plain = yield* startItem(world, "Plain item");
          const { workerThreadId } = yield* getItem(renders.itemId);
          const urgent = yield* queuePriorityRun("Urgent render", { requiredResources: gpu });

          // It needs the device and a slot, and pausing the one ticket gives it both.
          yield* comesDue;
          assert.strictEqual(yield* statusOf(urgent.itemId), "working");
          assert.strictEqual(yield* statusOf(renders.itemId), "queued");
          assert.strictEqual(yield* statusOf(plain.itemId), "working");
          assert.deepStrictEqual(interrupted(world), [workerThreadId]);
          assert.lengthOf(yield* store.listItemResourceLeases(urgent.itemId), 1);
          assert.isTrue(
            (yield* noteTexts(renders.itemId)).some(
              (text) =>
                text.startsWith("Paused") &&
                text.includes('"Urgent render"') &&
                text.includes('"GPU"'),
            ),
          );
        }),
      );
    });

    it.effect("runs straight through build, review and merge, then re-arms as one ticket", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({ projectId, autoReleaseReview: false });
          const active = yield* startItem(world, "Running item");
          const waiting = yield* queueItem("Waiting item");
          const schedule = {
            kind: "interval" as const,
            everyMinutes: 600,
            startAt: yield* minutesFromNow(1),
            priority: true,
          };
          const urgent = yield* queuePriorityRun("Recurring audit", { schedule });

          /** Takes the running ticket through its review; the queue must not get its slot. */
          const passReview = (file: string) =>
            Effect.gen(function* () {
              yield* scheduler.drain;
              const { worktreePath } = yield* getItem(urgent.itemId);
              assert.ok(worktreePath);
              NodeFS.writeFileSync(NodePath.join(worktreePath, file), "audit\n");
              const review = yield* handInAndOpenReview(world, urgent.itemId);
              assert.strictEqual(yield* statusOf(active.itemId), "queued");
              assert.strictEqual(yield* statusOf(waiting.itemId), "queued");
              yield* gradeAndSettle(world, review, passingGrades);
              yield* scheduler.drain;
            });

          yield* comesDue;
          yield* passReview("first.txt");
          const landed = yield* getItem(urgent.itemId);
          assert.strictEqual(landed.status, "done");
          assert.ok(landed.mergedCommit);
          assert.strictEqual(yield* statusOf(active.itemId), "working");
          assert.strictEqual(yield* statusOf(waiting.itemId), "queued");

          // The next trigger takes the slot again, on the same ticket, still with priority.
          yield* boards.updateBoard({ projectId, releaseApproval: "manual" });
          yield* TestClock.setTime(Date.parse(landed.nextRunAt!));
          yield* scheduler.drain;
          const again = yield* getItem(urgent.itemId);
          assert.strictEqual(again.status, "working");
          assert.strictEqual(again.scheduleRunCount, 2);
          assert.isTrue(again.schedule?.priority);
          assert.strictEqual(yield* statusOf(active.itemId), "queued");
          assert.lengthOf((yield* boards.snapshot(projectId)).items, 3);

          // Priority does not skip the owner's own release approval.
          yield* passReview("second.txt");
          assert.strictEqual(yield* statusOf(urgent.itemId), "ready-to-release");
          assert.isNull((yield* getItem(urgent.itemId)).mergedCommit);
        }),
      );
    });

    it.effect("chooses which ticket to pause by priority, stage and age", () =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const created = yield* boards.createItem({ projectId, title: "Base", description: "" });
        const base: VibeItemRecord = {
          ...(yield* getItem(created.itemId)),
          status: "working",
          workspaceKind: "worktree",
          startedAt: "2026-06-01T10:00:00.000Z",
        };
        const run = {
          ...base,
          itemId: VibeItemId.make("run"),
          status: "queued" as const,
          priorityResourceAllocation: true,
        };
        const make = (id: string, patch: Partial<VibeItemRecord> = {}): VibeItemRecord => ({
          ...base,
          itemId: VibeItemId.make(id),
          ...patch,
        });
        const choose = (
          items: ReadonlyArray<VibeItemRecord>,
          busy: ReadonlyArray<string> = [],
          ticket: VibeItemRecord = run,
        ) =>
          listPriorityPauseOrder(ticket, items, new Set(busy.map((id) => VibeItemId.make(id))))[0]
            ?.itemId;
        const later = "2026-06-01T11:00:00.000Z";

        assert.isUndefined(choose([]));
        // Ticket priority decides first. For ordinary tickets, no priority counts as medium.
        assert.strictEqual(
          choose([
            make("blocker", { priority: "blocker", startedAt: later }),
            make("high", { priority: "high", startedAt: later }),
            make("unset", { priority: null, startedAt: later }),
            make("low", { priority: "low", status: "reviewing" }),
          ]),
          "low",
        );
        // Then building before in review, whichever started last.
        assert.strictEqual(
          choose([make("reviewing", { status: "reviewing", startedAt: later }), make("working")]),
          "working",
        );
        // Then the newest start, then a stable order.
        assert.strictEqual(choose([make("old"), make("new", { startedAt: later })]), "new");
        assert.strictEqual(choose([make("b"), make("a")]), "a");

        const spare = make("spare", { priority: "blocker" });
        const protectedItems: ReadonlyArray<Partial<VibeItemRecord>> = [
          { status: "merging" },
          { status: "needs-you" },
          { status: "waiting-resource" },
          { mergePriority: true },
          { mergeResolution: { since: later } as NonNullable<VibeItemRecord["mergeResolution"]> },
          { deployRecovery: {} as NonNullable<VibeItemRecord["deployRecovery"]> },
          { releaseApprovedAt: later },
          { releaseThreadId: ThreadId.make("vibe-release:x") },
          { releaseDecision: "changes-requested" },
          {
            status: "reviewing",
            reviewAcknowledgment: {} as NonNullable<VibeItemRecord["reviewAcknowledgment"]>,
          },
          { workspaceKind: "folder" },
        ];
        for (const patch of protectedItems) {
          const item = make("protected", { priority: "low", ...patch });
          assert.isUndefined(choose([item]), Object.keys(patch).join(", "));
          assert.strictEqual(choose([item, spare]), "spare");
        }
        assert.strictEqual(choose([make("busy", { priority: "low" }), spare], ["busy"]), "spare");
        // An ordinary schedule is no protection.
        assert.strictEqual(
          choose([make("plain", { schedule: { kind: "interval", everyMinutes: 60 } })]),
          "plain",
        );

        // Ordinary tickets go before allocated ones, whatever their ticket priority.
        const flag = { priorityResourceAllocation: true };
        const allocatedLow = make("allocated-low", { ...flag, priority: "low" });
        assert.strictEqual(choose([allocatedLow, spare]), "spare");
        assert.strictEqual(
          choose([allocatedLow], [], { ...run, priority: "medium" }),
          "allocated-low",
        );
        // Among allocated tickets, one without a priority ranks below a low one.
        assert.isUndefined(choose([allocatedLow]));
        assert.strictEqual(choose([make("unset", flag)], [], { ...run, priority: "low" }), "unset");
        // An allocated ticket of the same or a higher ticket priority is never paused.
        for (const priority of [null, "medium", "high", "blocker"] as const) {
          assert.isUndefined(choose([make("peer", { ...flag, priority })]), String(priority));
        }
        const prioritySchedule = {
          schedule: { kind: "interval" as const, everyMinutes: 60, priority: true },
        };
        assert.isUndefined(choose([make("scheduled", prioritySchedule)]));
        assert.strictEqual(
          choose([make("scheduled", prioritySchedule)], [], { ...run, priority: "high" }),
          "scheduled",
        );
        // Ticket priority alone gives no right to pause anything.
        const ordinary = {
          ...run,
          priority: "blocker" as const,
          priorityResourceAllocation: false,
        };
        assert.isUndefined(choose([make("low", { priority: "low" })], [], ordinary));

        // A runnable board-holding blocker outranks ordinary AND priority-allocated work
        // (pausing ordinary before priority-allocated, lower priority first, working before
        // reviewing, newest startedAt first), while still respecting all safety protections.
        const boardBlocker: VibeItemRecord = {
          ...base,
          itemId: VibeItemId.make("board-blocker"),
          status: "queued",
          priority: "blocker",
          priorityResourceAllocation: false,
          mergePriority: true,
        };
        const allocatedBlocker = make("allocated-blocker", { ...flag, priority: "blocker" });
        assert.strictEqual(
          choose([allocatedBlocker, make("ord-high", { priority: "high" })], [], boardBlocker),
          "ord-high",
        );
        assert.strictEqual(choose([allocatedBlocker], [], boardBlocker), "allocated-blocker");
        assert.strictEqual(
          choose(
            [
              make("alloc-high", { ...flag, priority: "high", startedAt: later }),
              make("alloc-low-old", { ...flag, priority: "low" }),
              make("alloc-low-new", { ...flag, priority: "low", startedAt: later }),
            ],
            [],
            boardBlocker,
          ),
          "alloc-low-new",
        );
        assert.strictEqual(
          choose(
            [
              make("rev", { status: "reviewing", startedAt: later }),
              make("work-old"),
              make("work-new", { startedAt: later }),
            ],
            [],
            boardBlocker,
          ),
          "work-new",
        );
        for (const patch of protectedItems) {
          const item = make("protected-from-blocker", { priority: "low", ...patch });
          assert.isUndefined(choose([item], [], boardBlocker), Object.keys(patch).join(", "));
        }
        assert.isUndefined(
          choose(
            [make("busy-from-blocker", { priority: "low" })],
            ["busy-from-blocker"],
            boardBlocker,
          ),
        );
        // Vetoed holds and non-runnable deploy holds never pause anything.
        const vetoedHold: VibeItemRecord = {
          ...boardBlocker,
          mergePriority: false,
          deployRecovery: {
            releaseId: VibeReleaseId.make("rel-vetoed"),
            targetBranch: "main",
            deployThreadId: null,
            failedAt: later,
            manual: false,
            holdVetoedAt: later,
          },
        };
        const capacityHold: VibeItemRecord = {
          ...boardBlocker,
          deployRecovery: {
            releaseId: VibeReleaseId.make("rel-cap"),
            targetBranch: "main",
            deployThreadId: null,
            failedAt: later,
            manual: true,
            capacityHold: true,
          },
        };
        const noTargetHold: VibeItemRecord = {
          ...boardBlocker,
          deployRecovery: {
            releaseId: VibeReleaseId.make("rel-no-target"),
            targetBranch: null,
            deployThreadId: null,
            failedAt: later,
            manual: true,
          },
        };
        for (const nonRunnable of [vetoedHold, capacityHold, noTargetHold]) {
          assert.isUndefined(choose([make("low", { priority: "low" })], [], nonRunnable));
        }
      }).pipe(Effect.provide(makeLayer(newWorld()))),
    );
  });

  describe("priority resource allocation", () => {
    const statusOf = (itemId: VibeItemId) => Effect.map(getItem(itemId), (item) => item.status);
    const noteTexts = (itemId: VibeItemId) =>
      Effect.gen(function* () {
        const notes = yield* (yield* VibeStore).listItemNotes(itemId, 50);
        return notes.map((note) => note.text);
      });
    const interrupted = (world: World) =>
      world.commands.flatMap((command) =>
        command.type === "thread.turn.interrupt" ? [command.threadId] : [],
      );
    const queueAllocated = (title: string, extra: Partial<VibeItemCreateInput> = {}) =>
      Effect.gen(function* () {
        return yield* (yield* VibeBoards).createItem({
          projectId,
          title,
          description: "",
          priorityResourceAllocation: true,
          ...extra,
        });
      });
    const drain = Effect.gen(function* () {
      yield* (yield* VibeScheduler).drain;
    });

    it.effect("takes a slot on a full board, by ticket priority, and never from an equal", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          const boards = yield* setUp;
          const ordinary = yield* startItem(world, "Ordinary blocker");
          yield* boards.updateItem({ itemId: ordinary.itemId, priority: "blocker" });

          const low = yield* queueAllocated("Allocated low", { priority: "low" });
          yield* drain;
          assert.strictEqual(yield* statusOf(low.itemId), "working");
          assert.strictEqual(yield* statusOf(ordinary.itemId), "queued");
          assert.isTrue(
            (yield* noteTexts(low.itemId)).some(
              (text) =>
                text.startsWith("Priority allocation") && text.includes('"Ordinary blocker"'),
            ),
          );

          // Three come in together. The highest goes first, from a strictly lower one.
          const medium = yield* queueAllocated("Allocated medium", { priority: "medium" });
          const high = yield* queueAllocated("Allocated high", { priority: "high" });
          const equal = yield* queueAllocated("Also high", { priority: "high" });
          yield* drain;
          assert.strictEqual(yield* statusOf(high.itemId), "working");
          assert.strictEqual(yield* statusOf(low.itemId), "queued");
          const pauses = interrupted(world).length;
          assert.strictEqual(pauses, 2);

          // Equal tickets never take turns, however often the board is looked at.
          yield* drain;
          yield* drain;
          assert.strictEqual(yield* statusOf(high.itemId), "working");
          assert.strictEqual(yield* statusOf(equal.itemId), "queued");
          assert.lengthOf(interrupted(world), pauses);

          const finishing = [high, equal, medium, low, ordinary];
          for (const [index, { itemId }] of finishing.entries()) {
            assert.strictEqual(yield* statusOf(itemId), "working", finishing[index]?.title);
            yield* boards.store.saveItem({ ...(yield* getItem(itemId)), status: "done" });
            yield* drain;
          }
          assert.lengthOf(interrupted(world), pauses);
        }),
      );
    });

    it.effect("keeps its place after it started, and gives it up when turned off", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          const boards = yield* setUp;
          const ticket = yield* startItem(world, "Ticket");
          const other = yield* queueItem("Other");
          yield* boards.updateItem({ itemId: ticket.itemId, priorityResourceAllocation: true });

          // Sent back to the end of the queue, it still goes ahead of the other ticket.
          yield* boards.moveItem({ itemId: ticket.itemId, beforeItemId: null });
          yield* drain;
          assert.strictEqual(yield* statusOf(ticket.itemId), "working");
          assert.strictEqual(yield* statusOf(other.itemId), "queued");

          // Stopped for the owner, it takes the slot back on Retry.
          yield* boards.store.saveItem({
            ...(yield* getItem(ticket.itemId)),
            status: "needs-you",
            attention: { kind: "stopped", message: "Stopped.", at: ticket.createdAt },
          });
          yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });
          yield* drain;
          assert.strictEqual(yield* statusOf(other.itemId), "working");
          yield* boards.updateBoard({ projectId, maxConcurrentAgents: 1 });
          yield* boards.retryItem(ticket.itemId, "end");
          yield* drain;
          assert.strictEqual(yield* statusOf(ticket.itemId), "working");
          assert.strictEqual(yield* statusOf(other.itemId), "queued");

          yield* boards.updateItem({ itemId: ticket.itemId, priorityResourceAllocation: false });
          assert.isUndefined((yield* getItem(ticket.itemId)).priorityResourceAllocation);
          yield* boards.moveItem({ itemId: ticket.itemId, beforeItemId: null });
          yield* drain;
          assert.strictEqual(yield* statusOf(other.itemId), "working");
          assert.strictEqual(yield* statusOf(ticket.itemId), "queued");
          const notes = yield* noteTexts(ticket.itemId);
          assert.isTrue(notes.some((text) => text.startsWith("Priority resource allocation → on")));
          assert.isTrue(
            notes.some((text) => text.startsWith("Priority resource allocation → off")),
          );

          // Turned on while it waits, it takes the slot without another trigger.
          yield* boards.updateItem({ itemId: ticket.itemId, priorityResourceAllocation: true });
          yield* drain;
          assert.strictEqual(yield* statusOf(ticket.itemId), "working");
        }),
      );
    });

    it.effect("a started priority-scheduled ticket keeps its authority", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduled = yield* boards.createItem({
            projectId,
            title: "Nightly audit",
            description: "",
            schedule: { kind: "interval", everyMinutes: 60, priority: true },
          });
          const other = yield* queueItem("Other");
          // Not due yet, so the ordinary ticket has the slot to itself.
          yield* drain;
          assert.strictEqual(yield* statusOf(scheduled.itemId), "queued");
          assert.strictEqual(yield* statusOf(other.itemId), "working");

          // Its first run was cut short. It resumes without waiting for the next hour.
          yield* boards.store.saveItem({
            ...(yield* getItem(scheduled.itemId)),
            startedAt: scheduled.createdAt,
          });
          yield* drain;
          assert.strictEqual(yield* statusOf(scheduled.itemId), "working");
          assert.strictEqual(yield* statusOf(other.itemId), "queued");

          // A paused schedule that never started stays put, even with its own flag on.
          const held = yield* queueAllocated("Paused schedule", {
            priority: "blocker",
            schedule: { kind: "interval", everyMinutes: 60, enabled: false },
          });
          yield* drain;
          assert.strictEqual(yield* statusOf(held.itemId), "queued");
          assert.strictEqual(yield* statusOf(scheduled.itemId), "working");
        }),
      );
    });

    it.effect(
      "wakes the scheduler when the switch or an allocated ticket's priority changes",
      () => {
        const world = newWorld();
        return withRepository(
          world,
          Effect.gen(function* () {
            const boards = yield* setUp;
            yield* startItem(world, "Running");
            const { itemId } = yield* queueItem("Waiting");
            const woken = Effect.gen(function* () {
              const fiber = yield* Effect.forkChild(
                boards.takeWake.pipe(Effect.timeoutOption(Duration.millis(10))),
              );
              yield* TestClock.adjust(Duration.millis(20));
              return Option.isSome(yield* Fiber.join(fiber));
            });
            const wakesOn = (update: Omit<VibeItemUpdateInput, "itemId">) =>
              Effect.gen(function* () {
                yield* woken;
                yield* boards.updateItem({ itemId, ...update });
                return yield* woken;
              });
            assert.isFalse(yield* wakesOn({ priority: "low" }));
            assert.isTrue(yield* wakesOn({ priorityResourceAllocation: true }));
            assert.isFalse(yield* wakesOn({ priorityResourceAllocation: true }));
            assert.isTrue(yield* wakesOn({ priority: "high" }));
            assert.isTrue(yield* wakesOn({ priorityResourceAllocation: false }));
          }),
        );
      },
    );

    it.effect("takes a slot back when the merge it waited for has landed", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          const boards = yield* setUp;
          const ticket = yield* startItem(world, "Needs the other change");
          const threadId = ticket.workerThreadId!;
          yield* boards.updateItem({ itemId: ticket.itemId, priorityResourceAllocation: true });
          const target = yield* queueItem("Other change");
          yield* boards.requestMergeWait({ threadId, targetItemId: target.itemId });
          yield* settleTurn(world, {
            threadId,
            messageId: ticket.promptMessageId!,
            state: "completed",
          });
          yield* drain;
          assert.strictEqual(yield* statusOf(ticket.itemId), "waiting-merge");
          assert.strictEqual(yield* statusOf(target.itemId), "working");

          const routine = yield* queueItem("Routine");
          yield* boards.store.saveItem({
            ...(yield* getItem(target.itemId)),
            status: "done",
            mergedCommit: "abc1234",
            completedAt: DateTime.formatIso(yield* DateTime.now),
          });
          yield* drain;
          // The slot went to other work before the wait was settled, so that work steps aside.
          yield* boards.reconcileMergeWaits(projectId);
          yield* drain;
          assert.strictEqual(yield* statusOf(ticket.itemId), "working");
          assert.strictEqual(yield* statusOf(routine.itemId), "queued");
        }),
      );
    });

    it.effect(
      "preempts and auto-resumes displaced holders on a Manual dequeue board without starting untouched queued tickets",
      () => {
        const world = newWorld();
        return withRepository(
          world,
          Effect.gen(function* () {
            const boards = yield* setUp;
            yield* boards.updateBoard({ projectId, autoDequeue: false, maxConcurrentAgents: 1 });

            // Untouched queued tickets (ordinary and Goes first) must wait for explicit Start.
            const untouchedOrdinary = yield* queueItem("Untouched ordinary");
            const untouchedPriority = yield* queueAllocated("Untouched goes first", {
              priority: "blocker",
            });
            yield* drain;
            assert.strictEqual(yield* statusOf(untouchedOrdinary.itemId), "queued");
            assert.strictEqual(yield* statusOf(untouchedPriority.itemId), "queued");

            // Owner starts a Goes first ticket; it waits on a merge, freeing the single slot.
            const waiting = yield* queueAllocated("Waiting goes first", { priority: "high" });
            yield* boards.startItem(waiting.itemId);
            yield* drain;
            const startedWaiting = yield* getItem(waiting.itemId);
            const threadId = startedWaiting.workerThreadId!;
            const target = yield* queueItem("Merge target");
            yield* boards.requestMergeWait({ threadId, targetItemId: target.itemId });
            yield* settleTurn(world, {
              threadId,
              messageId: startedWaiting.promptMessageId!,
              state: "completed",
            });
            yield* drain;
            assert.strictEqual(yield* statusOf(waiting.itemId), "waiting-merge");

            // Owner manually starts an ordinary ticket in the freed slot.
            const holder = yield* queueItem("Manual ordinary holder");
            yield* boards.startItem(holder.itemId);
            yield* drain;
            assert.strictEqual(yield* statusOf(holder.itemId), "working");

            // When the merge target lands, the waiting Goes first ticket preempts the holder.
            yield* boards.store.saveItem({
              ...(yield* getItem(target.itemId)),
              status: "done",
              mergedCommit: "abc1234",
              completedAt: DateTime.formatIso(yield* DateTime.now),
            });
            yield* boards.reconcileMergeWaits(projectId);
            yield* drain;
            assert.strictEqual(yield* statusOf(waiting.itemId), "working");
            assert.strictEqual(yield* statusOf(holder.itemId), "queued");
            assert.ok((yield* getItem(holder.itemId)).preemptedAt);
            assert.isTrue(
              (yield* noteTexts(holder.itemId)).some(
                (text) =>
                  text.startsWith("Paused and returned to the front of the queue") &&
                  text.includes('"Waiting goes first"') &&
                  text.includes("resumes when a slot opens"),
              ),
            );
            assert.strictEqual(yield* statusOf(untouchedOrdinary.itemId), "queued");
            assert.strictEqual(yield* statusOf(untouchedPriority.itemId), "queued");

            // When the Goes first ticket finishes, ONLY the displaced holder resumes automatically.
            yield* boards.store.saveItem({
              ...(yield* getItem(waiting.itemId)),
              status: "done",
            });
            yield* drain;
            assert.strictEqual(yield* statusOf(holder.itemId), "working");
            assert.isUndefined((yield* getItem(holder.itemId)).preemptedAt);
            assert.strictEqual(yield* statusOf(untouchedOrdinary.itemId), "queued");
            assert.strictEqual(yield* statusOf(untouchedPriority.itemId), "queued");
          }),
        );
      },
    );

    it.effect(
      "does not auto-resume a manually swapped item and clears preemption-resume on owner move or board pause",
      () => {
        const world = newWorld();
        return withRepository(
          world,
          Effect.gen(function* () {
            const boards = yield* setUp;
            yield* boards.updateBoard({ projectId, autoDequeue: false, maxConcurrentAgents: 1 });

            // Explicit owner swap on a Manual board must NOT record preemptedAt or auto-resume.
            const first = yield* queueItem("First");
            const second = yield* queueItem("Second");
            yield* boards.startItem(first.itemId);
            yield* drain;
            yield* boards.startItem(second.itemId, { replaceItemId: first.itemId });
            assert.strictEqual(yield* statusOf(first.itemId), "queued");
            assert.isUndefined((yield* getItem(first.itemId)).preemptedAt);
            yield* boards.store.saveItem({ ...(yield* getItem(second.itemId)), status: "done" });
            yield* drain;
            assert.strictEqual(yield* statusOf(first.itemId), "queued");

            // Calling moveItem when alreadyInPlace (sole queued item) clears preemptedAt.
            const sole = yield* queueItem("Sole preempted");
            yield* boards.store.deleteItem(first.itemId);
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* boards.store.saveItem({
              ...(yield* getItem(sole.itemId)),
              preemptedAt: now,
            });
            assert.strictEqual((yield* getItem(sole.itemId)).preemptedAt, now);
            yield* boards.moveItem({ itemId: sole.itemId, beforeItemId: null });
            assert.isUndefined((yield* getItem(sole.itemId)).preemptedAt);
            yield* drain;
            assert.strictEqual(yield* statusOf(sole.itemId), "queued");

            // Pausing the board clears preemptedAt so unpausing a Manual board does not auto-resume.
            yield* boards.store.saveItem({
              ...(yield* getItem(sole.itemId)),
              preemptedAt: now,
            });
            yield* boards.updateBoard({ projectId, status: "paused" });
            assert.isUndefined((yield* getItem(sole.itemId)).preemptedAt);
            yield* boards.updateBoard({ projectId, status: "running" });
            yield* drain;
            assert.strictEqual(yield* statusOf(sole.itemId), "queued");
          }),
        );
      },
    );

    it.effect(
      "respects memory-shortage holds before auto-resuming a displaced holder on a Manual board",
      () => {
        const world = newWorld();
        return withRepository(
          world,
          Effect.gen(function* () {
            const boards = yield* setUp;
            yield* boards.updateBoard({ projectId, autoDequeue: false, maxConcurrentAgents: 2 });
            const running = yield* queueItem("Running");
            yield* boards.startItem(running.itemId);
            yield* drain;
            const displaced = yield* queueItem("Displaced");
            const untouched = yield* queueItem("Untouched");
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* boards.store.saveItem({
              ...(yield* getItem(displaced.itemId)),
              startedAt: now,
              preemptedAt: now,
            });

            world.hostMemory = { freePercent: 5, lowPercent: 25 };
            yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));
            yield* drain;
            assert.strictEqual(yield* statusOf(displaced.itemId), "queued");
            assert.strictEqual(yield* statusOf(untouched.itemId), "queued");
            const snapLow = yield* boards.snapshot(projectId);
            assert.include(
              snapLow.items.find((entry) => entry.itemId === displaced.itemId)?.spaceWait
                ?.message ?? "",
              "low on memory",
            );
            assert.isUndefined(
              snapLow.items.find((entry) => entry.itemId === untouched.itemId)?.spaceWait,
            );

            world.hostMemory = { freePercent: 60, lowPercent: 25 };
            yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));
            yield* drain;
            assert.strictEqual(yield* statusOf(displaced.itemId), "working");
            assert.strictEqual(yield* statusOf(untouched.itemId), "queued");
          }),
        );
      },
    );

    it("steps allocated merges by ticket priority, after one that has the Release Agent", () => {
      const merge = (id: string, patch: Partial<VibeItemRecord>) =>
        ({
          itemId: VibeItemId.make(id),
          status: "merging",
          releaseThreadId: null,
          ...patch,
        }) as VibeItemRecord;
      const flag = { priorityResourceAllocation: true };
      const items = [
        merge("ordinary-blocker", { priority: "blocker" }),
        merge("working", { status: "working", ...flag }),
        merge("unset", flag),
        merge("low", { priority: "low", ...flag }),
        merge("high", { priority: "high", ...flag }),
        merge("releasing", { releaseThreadId: ThreadId.make("vibe-release:x") }),
        merge("scheduled", {
          priority: "high",
          schedule: { kind: "interval", everyMinutes: 60, priority: true },
        }),
      ];
      assert.deepStrictEqual(
        priorityRunMergesFirst(items).map(({ itemId }) => String(itemId)),
        ["releasing", "high", "scheduled", "low", "unset", "ordinary-blocker", "working"],
      );
      const ordinary = items.slice(0, 2);
      assert.strictEqual(priorityRunMergesFirst(ordinary), ordinary);
      // A board's blocker is next, but a merge the Release Agent already checks finishes first.
      const blocker = merge("blocker", { mergePriority: true });
      assert.deepStrictEqual(
        priorityRunMergesFirst([...items, blocker])
          .slice(0, 3)
          .map(({ itemId }) => String(itemId)),
        ["releasing", "blocker", "high"],
      );
    });
  });

  it.effect("leaves the agent count alone when the item cannot start in an added slot", () => {
    const world = newWorld();
    return withRepository(
      world,
      Effect.gen(function* () {
        const boards = yield* setUp;
        const active = yield* startItem(world, "Running item");
        const target = yield* queueItem("Urgent item");
        const refuse = (
          itemId: VibeItemId,
          from: number,
          reason: string,
          replaceItemId?: VibeItemId,
        ) =>
          Effect.gen(function* () {
            const before = yield* agentCount;
            const refused = yield* Effect.flip(
              boards.startItem(itemId, {
                addSlotFrom: NonNegativeInt.make(from),
                ...(replaceItemId ? { replaceItemId } : {}),
              }),
            );
            assert.include(refused.message, reason);
            assert.strictEqual(yield* agentCount, before);
            assert.strictEqual((yield* getItem(target.itemId)).status, "queued");
          });

        yield* refuse(active.itemId, 1, "Only queued items");
        yield* refuse(target.itemId, 1, "not both", active.itemId);

        yield* boards.updateBoard({
          projectId,
          autoDequeue: false,
          maxConcurrentAgents: VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD,
        });
        yield* refuse(target.itemId, VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD, "maximum of 32");

        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 1, status: "paused" });
        yield* refuse(target.itemId, 1, "Resume the board");
      }),
    );
  });

  it.effect("holds queued work while the computer is short of memory", () => {
    const world = newWorld();
    const scratch = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-memory-hold-")),
    );
    world.workspaceRoot = NodePath.join(scratch, "repo");
    makeRepository(world.workspaceRoot);
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });
      world.hostMemory = { freePercent: 5, lowPercent: 25 };
      // One item may always run, so a computer that is always short still gets work done.
      const running = yield* startItem(world, "Runs alone");
      const { itemId } = yield* boards.createItem({
        projectId,
        title: "Waits for memory",
        description: "",
      });
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(running.itemId)).status, "working");
      assert.strictEqual((yield* getItem(itemId)).status, "queued");
      const waitOf = Effect.map(
        boards.snapshot(projectId),
        ({ items }) => items.find((entry) => entry.itemId === itemId)?.spaceWait,
      );
      assert.include((yield* waitOf)?.message ?? "", "low on memory");

      world.hostMemory = { freePercent: 60, lowPercent: 25 };
      yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(itemId)).status, "working");
      assert.isUndefined(yield* waitOf);
    }).pipe(
      Effect.provide(makeLayer(world, { realGit: true })),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
    );
  });

  it.effect("shows the short of memory wait only on the cards that would start next", () => {
    const world = newWorld();
    return withRepository(
      world,
      Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const setAgentCount = (maxConcurrentAgents: number) =>
          boards.updateBoard({ projectId, maxConcurrentAgents });
        const waitingTitles = Effect.map(boards.snapshot(projectId), ({ items }) =>
          items
            .filter((item) => item.spaceWait?.message.includes("low on memory"))
            .map((item) => item.title)
            .toSorted(),
        );
        yield* setAgentCount(3);
        world.hostMemory = { freePercent: 5, lowPercent: 25 };
        yield* startItem(world, "Running item");
        const a = yield* queueItem("A");
        const b = yield* queueItem("B");
        const c = yield* queueItem("C");
        const urgent = yield* boards.createItem({
          projectId,
          title: "Urgent",
          description: "",
          priority: "high",
        });

        // Two slots are free. Priority goes first, then queue order, as at pickup.
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* waitingTitles, ["A", "Urgent"]);

        yield* boards.moveItem({ itemId: b.itemId, beforeItemId: a.itemId });
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* waitingTitles, ["B", "Urgent"]);

        // While a hold that cannot run keeps the board, nothing can start in the free slots.
        const holder = yield* getItem(c.itemId);
        yield* boards.store.saveItem({
          ...holder,
          mergePriority: true,
          deployRecovery: {
            releaseId: VibeReleaseId.make("rel-no-target"),
            targetBranch: null,
            deployThreadId: null,
            failedAt: holder.createdAt,
            manual: true,
          },
        });
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* waitingTitles, []);
        yield* boards.store.saveItem(holder);

        yield* setAgentCount(2);
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* waitingTitles, ["Urgent"]);

        // A full board waits for a slot, not for memory.
        yield* setAgentCount(1);
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* waitingTitles, []);

        yield* setAgentCount(2);
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* waitingTitles, ["Urgent"]);

        world.hostMemory = { freePercent: 60, lowPercent: 25 };
        yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(urgent.itemId)).status, "working");
        assert.deepStrictEqual(yield* waitingTitles, []);
      }),
    );
  });

  describe("while Windows can promise little more memory", () => {
    const GIB = 1024 ** 3;
    /** Plenty of physical memory free, and this much of an 80 GiB limit still promisable. */
    const setPromisable = (world: World, gib: number) =>
      Effect.gen(function* () {
        world.hostMemory = {
          freePercent: 60,
          lowPercent: 10,
          commit: { availableBytes: gib * GIB, limitBytes: 80 * GIB },
        };
        yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));
      });
    const setSlots = (maxConcurrentAgents: number) =>
      Effect.flatMap(VibeBoards, (boards) =>
        boards.updateBoard({ projectId, maxConcurrentAgents }),
      );
    const drain = Effect.flatMap(VibeScheduler, (scheduler) => scheduler.drain);
    const statusOf = (itemId: VibeItemId) => Effect.map(getItem(itemId), (item) => item.status);
    const saysLowMemory = (itemId: VibeItemId) =>
      Effect.map(spaceWaitOf(itemId), (wait) => wait?.message.includes("low on memory") ?? false);
    /** The builder hands in and its turn ends. The loop has not looked at it yet. */
    const handIn = (world: World, itemId: VibeItemId) =>
      Effect.gen(function* () {
        const { workerThreadId, promptMessageId } = yield* getItem(itemId);
        assert.ok(workerThreadId && promptMessageId);
        yield* submitInspected({ threadId: workerThreadId, summary: "Built and verified." });
        yield* settleTurn(world, {
          threadId: workerThreadId,
          messageId: promptMessageId,
          state: "completed",
        });
      });

    const finish = (itemId: VibeItemId) =>
      Effect.gen(function* () {
        const completedAt = DateTime.formatIso(yield* DateTime.now);
        yield* (yield* VibeStore).saveItem({
          ...(yield* getItem(itemId)),
          status: "done",
          completedAt,
        });
      });

    it.effect("starts no queued item and no review, says why, and goes on by itself", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          const store = yield* VibeStore;
          yield* setUp;
          yield* setSlots(3);
          yield* setPromisable(world, 40);
          const running = yield* startItem(world, "Still running");
          const done = yield* startItem(world, "Handed in");
          const queued = yield* queueItem("Queued");

          yield* setPromisable(world, 4.4);
          yield* handIn(world, done.itemId);
          yield* drainSettled;
          const notes = yield* store.listItemNotes(done.itemId, 50);
          // The reading climbs past the low mark but not past the margin, then dips again.
          for (const gib of [12, 14.9, 9]) {
            yield* setPromisable(world, gib);
            yield* drainSettled;
            assert.strictEqual(yield* statusOf(queued.itemId), "queued");
            assert.isTrue(yield* saysLowMemory(queued.itemId));
            assert.strictEqual(yield* statusOf(done.itemId), "working");
            assert.isTrue(yield* saysLowMemory(done.itemId));
          }
          assert.lengthOf(yield* store.listItemReviews(done.itemId), 0);
          assert.lengthOf(yield* store.listItemNotes(done.itemId, 50), notes.length);
          // Work that is running is left alone.
          assert.strictEqual(yield* statusOf(running.itemId), "working");
          assert.isFalse(yield* saysLowMemory(running.itemId));

          yield* setPromisable(world, 15);
          yield* drain;
          assert.strictEqual(yield* statusOf(done.itemId), "reviewing");
          assert.strictEqual(yield* statusOf(queued.itemId), "working");
          assert.isFalse(yield* saysLowMemory(done.itemId));
          assert.isFalse(yield* saysLowMemory(queued.itemId));
        }),
      );
    });

    it.effect("starts a review while only physical memory is low, as on macOS and Linux", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          yield* setUp;
          yield* setSlots(3);
          yield* startItem(world, "Still running");
          const done = yield* startItem(world, "Handed in");
          const queued = yield* queueItem("Queued");
          world.hostMemory = { freePercent: 5, lowPercent: 25 };
          yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));
          yield* handIn(world, done.itemId);
          yield* drainSettled;
          assert.strictEqual(yield* statusOf(done.itemId), "reviewing");
          assert.strictEqual(yield* statusOf(queued.itemId), "queued");
          assert.isTrue(yield* saysLowMemory(queued.itemId));
        }),
      );
    });

    it.effect("leaves a handed-in item untouched through hours of waiting for its review", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          const store = yield* VibeStore;
          yield* setUp;
          yield* setSlots(2);
          const running = yield* startItem(world, "Still running");
          const done = yield* startItem(world, "Handed in");
          yield* setPromisable(world, 4);
          resumeBuilderChat(world, running.workerThreadId!);
          yield* handIn(world, done.itemId);
          yield* drainSettled;
          assert.isTrue(yield* saysLowMemory(done.itemId));
          const held = yield* getItem(done.itemId);
          const notes = yield* store.listItemNotes(done.itemId, 50);
          const commands = world.commands.length;

          for (let hour = 0; hour < 6; hour++) {
            yield* TestClock.adjust(Duration.hours(1));
            yield* drainSettled;
          }
          assert.deepStrictEqual(yield* getItem(done.itemId), held);
          assert.deepStrictEqual(yield* store.listItemNotes(done.itemId, 50), notes);
          assert.isTrue(yield* saysLowMemory(done.itemId));
          assert.deepStrictEqual(
            world.commands
              .slice(commands)
              .filter(
                (command) => "threadId" in command && command.threadId === done.workerThreadId,
              ),
            [],
          );
        }),
      );
    });

    it.effect("starts exactly one of two waiting reviews when nothing else runs", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          yield* setUp;
          yield* setSlots(3);
          const running = yield* startItem(world, "Running");
          const first = yield* startItem(world, "First");
          const second = yield* startItem(world, "Second");
          yield* setPromisable(world, 4);
          yield* handIn(world, first.itemId);
          yield* handIn(world, second.itemId);
          yield* drainSettled;
          assert.isTrue(yield* saysLowMemory(first.itemId));
          assert.isTrue(yield* saysLowMemory(second.itemId));

          yield* finish(running.itemId);
          for (let pass = 0; pass < 3; pass++) yield* drainSettled;
          const statuses = [yield* statusOf(first.itemId), yield* statusOf(second.itemId)];
          assert.sameMembers(statuses, ["reviewing", "working"]);
          const [reviewing, waiting] =
            statuses[0] === "reviewing" ? [first, second] : [second, first];
          assert.isFalse(yield* saysLowMemory(reviewing.itemId));
          assert.isTrue(yield* saysLowMemory(waiting.itemId));

          // Its turn comes when the first is out of the way, still short of memory.
          yield* finish(reviewing.itemId);
          for (let pass = 0; pass < 2; pass++) yield* drainSettled;
          assert.strictEqual(yield* statusOf(waiting.itemId), "reviewing");
        }),
      );
    });

    it.effect("lets one review or one queued item start beside a card in Needs you", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          const boards = yield* setUp;
          yield* setSlots(3);
          const stopped = yield* startItem(world, "Needs a decision");
          const done = yield* startItem(world, "Handed in");
          yield* settleTurn(world, {
            threadId: stopped.workerThreadId!,
            messageId: stopped.promptMessageId!,
            state: "completed",
            lastError: null,
          });
          yield* boards.store.saveItem({
            ...(yield* getItem(stopped.itemId)),
            status: "needs-you",
            attention: {
              kind: "review-cap",
              message: "Stopped at the review limit.",
              at: stopped.createdAt,
            },
          });
          yield* setPromisable(world, 4);
          yield* handIn(world, done.itemId);
          yield* drainSettled;
          assert.strictEqual(yield* statusOf(done.itemId), "reviewing");

          yield* finish(done.itemId);
          const alone = yield* queueItem("Runs alone");
          const next = yield* queueItem("Waits");
          yield* drain;
          yield* drain;
          assert.strictEqual(yield* statusOf(stopped.itemId), "needs-you");
          assert.strictEqual(yield* statusOf(alone.itemId), "working");
          assert.strictEqual(yield* statusOf(next.itemId), "queued");
          assert.isTrue(yield* saysLowMemory(next.itemId));
        }),
      );
    });

    it.effect("drops the reason once the builder of a waiting item is at work again", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          yield* setUp;
          yield* setSlots(2);
          yield* startItem(world, "Running");
          const done = yield* startItem(world, "Handed in");
          yield* setPromisable(world, 4);
          yield* handIn(world, done.itemId);
          yield* drainSettled;
          assert.isTrue(yield* saysLowMemory(done.itemId));

          resumeBuilderChat(world, done.workerThreadId!);
          yield* drain;
          assert.strictEqual(yield* statusOf(done.itemId), "working");
          assert.isFalse(yield* saysLowMemory(done.itemId));
        }),
      );
    });

    it.effect("holds a cancelled review that would go straight back to its Reviewer", () => {
      const world = newWorld();
      return withRepository(
        world,
        Effect.gen(function* () {
          const boards = yield* setUp;
          yield* setSlots(2);
          yield* startItem(world, "Running");
          const done = yield* startItem(world, "Reviewed");
          yield* handInAndOpenReview(world, done.itemId);
          yield* boards.moveItem({
            itemId: done.itemId,
            beforeItemId: null,
            pauseAutoDequeue: true,
          });
          yield* setPromisable(world, 4);
          yield* boards.startItem(done.itemId);
          yield* drainSettled;
          assert.strictEqual(yield* statusOf(done.itemId), "working");
          assert.isTrue(yield* saysLowMemory(done.itemId));

          yield* setPromisable(world, 40);
          yield* drainSettled;
          assert.strictEqual(yield* statusOf(done.itemId), "reviewing");
          assert.isFalse(yield* saysLowMemory(done.itemId));
        }),
      );
    });
  });

  it.effect("works in its own worktree and merges back into the base branch", () => {
    const world = newWorld();
    const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-scheduler-"));
    const repo = NodePath.join(scratch, "repo");
    const git = (cwd: string, ...args: Array<string>) => {
      const result = runGit(cwd, args);
      if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
      return result.stdout.trim();
    };
    NodeFS.mkdirSync(repo);
    git(repo, "init", "--initial-branch=main");
    git(repo, "config", "user.name", "Test Author");
    git(repo, "config", "user.email", "work@example.com");
    git(repo, "config", "commit.gpgsign", "false");
    NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "one\n");
    git(repo, "add", "--all");
    git(repo, "commit", "--message", "initial");
    world.workspaceRoot = repo;

    return Effect.gen(function* () {
      const boards = yield* setUp;
      const initial = yield* boards.snapshot(projectId);
      assert.strictEqual(initial.board.releaseApproval, "auto");
      yield* boards.updateBoard({ projectId, autoReleaseReview: false });
      const item = yield* startItem(world, "Add a second line");
      assert.strictEqual(item.workspaceKind, "worktree");
      assert.strictEqual(item.baseBranch, "main");
      assert.ok(item.worktreePath && item.branch);
      const created = world.commands.find((command) => command.type === "thread.create");
      assert.ok(created && created.type === "thread.create");
      assert.strictEqual(created.worktreePath, item.worktreePath);
      assert.strictEqual(created.branch, item.branch);

      // The agent's work, left uncommitted: auto-release commits it cleanly and enters merging.
      NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "one\ntwo\n");
      const review = yield* handInAndOpenReview(world, item.itemId);
      yield* gradeAndSettle(world, review, passingGrades);

      // Default release mode is auto: passed worktree items enter merging immediately.
      const merging = yield* getItem(item.itemId);
      assert.strictEqual(merging.status, "merging");

      const scheduler = yield* VibeScheduler;
      yield* scheduler.drain;
      const done = yield* getItem(item.itemId);
      assert.strictEqual(done.status, "done");
      assert.ok(done.mergedCommit);
      assert.strictEqual(git(repo, "rev-parse", "main"), done.mergedCommit);
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(repo, "app.txt"), "utf8"), "one\ntwo\n");
      assert.isFalse(NodeFS.existsSync(item.worktreePath), "the worktree is cleaned up");

      // Done item's Builder thread is automatically settled once; its reviewer is a side chat under it.
      const settledIds = new Set(
        world.commands
          .filter((command) => command.type === "thread.settle")
          .map((command) => command.threadId),
      );
      assert.isTrue(settledIds.has(done.workerThreadId!));
      assert.strictEqual(world.shells.get(review.reviewerThreadId)?.isSideChat, true);
      assert.strictEqual(
        world.shells.get(review.reviewerThreadId)?.sideChatParentThreadId,
        done.workerThreadId,
      );

      const afterPreview = yield* boards.releasePreview(projectId);
      assert.strictEqual(afterPreview.releaseApproval, "auto");
      assert.strictEqual(afterPreview.stagedItems.length, 0);
      assert.strictEqual(afterPreview.recentReleases[0]?.status, "shipped");
      assert.strictEqual(afterPreview.recentReleases[0]?.autoApproved, true);
      assert.deepStrictEqual(afterPreview.recentReleases[0]?.landedCommits, [done.mergedCommit]);
    }).pipe(
      Effect.provide(makeLayer(world, { realGit: true })),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
    );
  });

  it.effect(
    "stages passed worktree items with diff preview and ships them when releaseApproval is manual",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-manual-release-"));
      const repo = NodePath.join(scratch, "repo");
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      NodeFS.mkdirSync(repo);
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "one\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: false,
        });
        const item = yield* startItem(world, "Stage manual release");
        assert.ok(item.worktreePath && item.branch);

        // Uncommitted worktree edits are committed cleanly when staging in Release.
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "one\ntwo\n");
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review, passingGrades);

        const staged = yield* getItem(item.itemId);
        assert.strictEqual(staged.status, "ready-to-release");

        const preview = yield* boards.releasePreview(projectId);
        assert.strictEqual(preview.releaseApproval, "manual");
        assert.strictEqual(preview.stagedItems.length, 1);
        assert.strictEqual(preview.stagedItems[0]?.itemId, item.itemId);
        assert.strictEqual(preview.stagedItems[0]?.mergeStatus, "clean");
        assert.strictEqual(preview.stagedItems[0]?.files[0]?.path, "app.txt");
        assert.include(preview.stagedItems[0]?.diff ?? "", "+two");

        // Approve & ship -> lands on main, cleans up worktree, and records manual release history.
        const shipped = yield* boards.shipRelease({ projectId });
        assert.strictEqual(shipped.shippedCount, 1);
        assert.strictEqual((yield* getItem(item.itemId)).status, "merging");

        const scheduler = yield* VibeScheduler;
        yield* scheduler.drain;
        const done = yield* getItem(item.itemId);
        assert.strictEqual(done.status, "done");
        assert.ok(done.mergedCommit);
        assert.strictEqual(git(repo, "rev-parse", "main"), done.mergedCommit);
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(repo, "app.txt"), "utf8"),
          "one\ntwo\n",
        );
        assert.isFalse(NodeFS.existsSync(item.worktreePath), "the worktree is cleaned up");

        const afterPreview = yield* boards.releasePreview(projectId);
        assert.strictEqual(afterPreview.stagedItems.length, 0);
        assert.strictEqual(afterPreview.recentReleases[0]?.status, "shipped");
        assert.strictEqual(afterPreview.recentReleases[0]?.autoApproved, false);
        assert.deepStrictEqual(afterPreview.recentReleases[0]?.landedCommits, [done.mergedCommit]);
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "auto-resolves merge conflicts during release shipping and finishes landing without re-approval",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-release-conflict-"));
      const repo = NodePath.join(scratch, "repo");
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      NodeFS.mkdirSync(repo);
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "base\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({
          projectId,
          maxConcurrentAgents: 2,
          releaseApproval: "manual",
          autoReleaseReview: false,
        });

        const a = yield* boards.createItem({
          projectId,
          title: "Change A",
          description: "[inspection] Inspect the patch",
        });
        const b = yield* boards.createItem({
          projectId,
          title: "Change B",
          description: "[inspection] Inspect the patch",
        });
        yield* scheduler.drain;
        yield* scheduler.drain;
        const itemA = yield* getItem(a.itemId);
        const itemB = yield* getItem(b.itemId);
        assert.ok(itemA.worktreePath && itemB.worktreePath);

        // Both worktrees modify the same line of shared.txt.
        NodeFS.writeFileSync(NodePath.join(itemA.worktreePath, "shared.txt"), "from-A\n");
        NodeFS.writeFileSync(NodePath.join(itemB.worktreePath, "shared.txt"), "from-B\n");

        const reviewA = yield* handInAndOpenReview(world, a.itemId);
        yield* gradeAndSettle(world, reviewA, passingGrades);
        const reviewB = yield* handInAndOpenReview(world, b.itemId);
        yield* gradeAndSettle(world, reviewB, passingGrades);

        // Preview flags overlapping files across the two staged items.
        const preview = yield* boards.releasePreview(projectId);
        assert.strictEqual(preview.stagedItems.length, 2);
        assert.deepStrictEqual(preview.overlappingFiles, ["shared.txt"]);

        // Approve & ship both together: A lands on main, B hits conflict and auto-routes to Builder.
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;

        const doneA = yield* getItem(a.itemId);
        const conflictedB = yield* getItem(b.itemId);
        assert.strictEqual(doneA.status, "done");
        assert.strictEqual(conflictedB.status, "working");
        assert.ok(conflictedB.releaseApprovedAt, "release approval persists across conflict fix");

        // Drain dispatches the merge-conflict prompt to Builder B.
        yield* scheduler.drain;
        const conflictPrompt = lastTurnStart(world);
        assert.strictEqual(conflictPrompt.threadId, conflictedB.workerThreadId);
        assert.include(conflictPrompt.message.text, "shared.txt");

        // Builder B merges main, resolves the conflict cleanly, commits, and re-submits.
        const mergeAttempt = runGit(itemB.worktreePath, ["merge", "main"]);
        assert.notStrictEqual(mergeAttempt.exitCode, 0);
        NodeFS.writeFileSync(NodePath.join(itemB.worktreePath, "shared.txt"), "from-A\nfrom-B\n");
        git(itemB.worktreePath, "add", "shared.txt");
        git(itemB.worktreePath, "commit", "--no-edit");

        const reReviewB = yield* handInAndOpenReview(world, b.itemId);
        yield* gradeAndSettle(world, reReviewB, passingGrades);

        // Because B was already release-approved, passing re-review resumes merging automatically!
        assert.strictEqual((yield* getItem(b.itemId)).status, "merging");
        yield* scheduler.drain;
        const doneB = yield* getItem(b.itemId);
        assert.strictEqual(doneB.status, "done");
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(repo, "shared.txt"), "utf8"),
          "from-A\nfrom-B\n",
        );

        const finalPreview = yield* boards.releasePreview(projectId);
        assert.strictEqual(finalPreview.recentReleases[0]?.status, "shipped");
        assert.strictEqual(finalPreview.recentReleases[0]?.landedCommits.length, 2);
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "supports auto-approve release mode and sending staged items back with feedback",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-release-auto-"));
      const repo = NodePath.join(scratch, "repo");
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      NodeFS.mkdirSync(repo);
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "file.txt"), "v1\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: false,
          reuseChats: false,
        });
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Polish feature");
        assert.ok(item.worktreePath);
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "file.txt"), "v2\n");
        const review1 = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review1, passingGrades);
        assert.strictEqual((yield* getItem(item.itemId)).status, "ready-to-release");

        // Send back from Release with feedback -> returns to working.
        const rejected = yield* boards.rejectReleaseItem({
          itemId: item.itemId,
          feedback: "Include v3 in file.txt.",
        });
        assert.strictEqual(rejected.status, "working");
        yield* scheduler.drain;
        assert.include(lastTurnStart(world).message.text, "Include v3 in file.txt.");

        // Re-submit and pass -> staged again; flipping releaseApproval to auto ships it immediately!
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "file.txt"), "v3\n");
        const review2 = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review2, passingGrades);
        assert.strictEqual((yield* getItem(item.itemId)).status, "ready-to-release");

        yield* boards.updateBoard({ projectId, releaseApproval: "auto" });
        assert.strictEqual((yield* getItem(item.itemId)).status, "merging");
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "done");
        assert.strictEqual(NodeFS.readFileSync(NodePath.join(repo, "file.txt"), "utf8"), "v3\n");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "accepting a lower-graded review resets in-progress worktree edits back to that reviewed commit and settles closed reviewer chats",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-accept-review-"));
      const repo = NodePath.join(scratch, "repo");
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      NodeFS.mkdirSync(repo);
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "feature.txt"), "base\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: false,
          reuseChats: false,
        });
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Accept grade C snapshot");
        assert.ok(item.worktreePath);

        // Round 1 work: produces "grade-c-version" and fails with a C grade.
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "feature.txt"), "grade-c-version\n");
        const review1 = yield* handInAndOpenReview(world, item.itemId);
        assert.ok(review1.reviewedCommit, "startReview records reviewedCommit for worktree");
        assert.include(lastTurnStart(world).message.text, "+grade-c-version");
        assert.strictEqual(lastTurnStart(world).runtimeMode, "full-access");
        yield* gradeAndSettle(world, review1, [
          { discipline: "Quality", grade: "C", findings: "Could be cleaner." },
        ]);

        // Closed reviewer chat is automatically settled even though the item failed and moved back to working.
        yield* scheduler.drain;
        assert.ok(
          world.commands.some(
            (command) =>
              command.type === "thread.settle" && command.threadId === review1.reviewerThreadId,
          ),
          "finished failed reviewer chat is settled automatically",
        );

        // Builder starts Round 2 in-progress edits (both modified and untracked files).
        NodeFS.writeFileSync(
          NodePath.join(item.worktreePath, "feature.txt"),
          "broken-in-progress-round-2\n",
        );
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "wip-scratch.txt"), "untracked\n");

        // User accepts Round 1 (C grade) and ships straight to Done -> interrupts worker, resets worktree to Round 1!
        const accepted = yield* boards.acceptItem({
          itemId: item.itemId,
          reviewId: review1.reviewId,
          shipImmediately: true,
        });
        assert.strictEqual(accepted.status, "merging");
        assert.ok(
          world.commands.some(
            (command) =>
              command.type === "thread.turn.interrupt" && command.threadId === item.workerThreadId,
          ),
        );
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(item.worktreePath, "feature.txt"), "utf8"),
          "grade-c-version\n",
        );
        assert.isFalse(
          NodeFS.existsSync(NodePath.join(item.worktreePath, "wip-scratch.txt")),
          "untracked in-progress files are cleaned when resetting to the reviewed snapshot",
        );

        // Drain lands Round 1 on main and marks Done.
        // First drain lands the merge and queues auto-deploy; second drain launches Deploy Agent.
        yield* scheduler.drain;
        yield* scheduler.drain;
        const done = yield* getItem(item.itemId);
        assert.strictEqual(done.status, "done");
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(repo, "feature.txt"), "utf8"),
          "grade-c-version\n",
        );
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "acceptItem merges immediately without shipImmediately under the default auto releaseApproval mode",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-accept-auto-"));
      const repo = NodePath.join(scratch, "repo");
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      NodeFS.mkdirSync(repo);
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "feature.txt"), "base\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        // Leave releaseApproval at its default ("auto").
        yield* boards.updateBoard({ projectId, autoReleaseReview: false, reuseChats: false });
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Accept grade B under auto default");
        assert.ok(item.worktreePath);

        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "feature.txt"), "grade-b-version\n");
        const review1 = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review1, [
          { discipline: "Quality", grade: "B", findings: "Acceptable." },
        ]);

        // Omitting shipImmediately still enters merging immediately because default releaseApproval is "auto".
        const accepted = yield* boards.acceptItem({
          itemId: item.itemId,
          reviewId: review1.reviewId,
        });
        assert.strictEqual(accepted.status, "merging");

        yield* scheduler.drain;
        const done = yield* getItem(item.itemId);
        assert.strictEqual(done.status, "done");
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(repo, "feature.txt"), "utf8"),
          "grade-b-version\n",
        );
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "Release Agent audits candidate merge into a custom dev branch, records version badge, and settles",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-release-agent-"));
      const repo = NodePath.join(scratch, "repo");
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      NodeFS.mkdirSync(repo);
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "base\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;

        // Target a custom "dev" branch instead of main, with Release Agent audit enabled (default).
        yield* boards.updateBoard({ projectId, releaseApproval: "manual", targetBranch: "dev" });
        const item = yield* startItem(world, "Ship to dev branch");
        assert.strictEqual(item.baseBranch, "dev");
        assert.ok(item.worktreePath);

        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "base\ndev-feature\n");
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review, passingGrades);
        assert.strictEqual((yield* getItem(item.itemId)).status, "ready-to-release");

        // Ship release -> spawns Release Agent thread auditing candidate merge into dev.
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;

        const auditing = yield* getItem(item.itemId);
        assert.strictEqual(auditing.status, "merging");
        assert.ok(auditing.releaseThreadId, "Release Agent thread spawned");
        const releasePrompt = lastTurnStart(world);
        assert.strictEqual(releasePrompt.threadId, auditing.releaseThreadId);
        assert.include(releasePrompt.message.text, "`dev`");

        // Release Agent approves and supplies a version badge.
        yield* boards.submitReleaseDecision({
          threadId: auditing.releaseThreadId!,
          verdict: "approve",
          summary: "Clean merge onto dev; all prior review checks verified.",
          releaseVersion: "v1.4.0",
        });
        yield* scheduler.drain;

        const shipped = yield* getItem(item.itemId);
        assert.strictEqual(shipped.status, "done");
        assert.strictEqual(shipped.releaseVersion, "v1.4.0");
        assert.ok(shipped.mergedCommit);
        // Main stayed untouched while dev advanced to the merged commit!
        assert.strictEqual(git(repo, "rev-parse", "dev"), shipped.mergedCommit);
        assert.notStrictEqual(git(repo, "rev-parse", "main"), shipped.mergedCommit);

        const afterPreview = yield* boards.releasePreview(projectId);
        assert.strictEqual(afterPreview.recentReleases[0]?.status, "shipped");
        assert.strictEqual(afterPreview.recentReleases[0]?.releaseVersion, "v1.4.0");
        assert.strictEqual(afterPreview.recentReleases[0]?.baseBranch, "dev");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "fast-paths zero-drift auto-releases without a Release Agent pass, but still runs Release Agent when targetBranch drifts",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-zero-drift-"));
      const repo = NodePath.join(scratch, "repo");
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      makeRepository(repo);
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "auto",
          autoReleaseReview: true,
        });

        // Case 1: Zero drift on main -> fast-forwards directly without spawning a Release Agent chat.
        const cleanItem = yield* startItem(world, "Zero-drift auto item");
        NodeFS.writeFileSync(NodePath.join(cleanItem.worktreePath!, "clean.txt"), "ok\n");
        const cleanReview = yield* handInAndOpenReview(world, cleanItem.itemId);
        yield* gradeAndSettle(world, cleanReview, passingGrades);
        yield* scheduler.drain;

        const landedClean = yield* getItem(cleanItem.itemId);
        assert.strictEqual(landedClean.status, "done");
        assert.strictEqual(landedClean.releaseThreadId, null);
        assert.strictEqual(git(repo, "rev-parse", "main"), landedClean.mergedCommit);
        const snap1 = yield* boards.snapshot(projectId);
        assert.ok(
          snap1.notes.some(
            (n) =>
              n.itemId === cleanItem.itemId &&
              n.text.includes("Zero-drift fast-forward") &&
              n.text.includes("skipped redundant Merge Agent audit"),
          ),
        );
        const cleanRelease = snap1.recentReleases.find((r) => r.itemIds.includes(cleanItem.itemId));
        assert.strictEqual(cleanRelease?.status, "shipped");
        assert.ok(landedClean.mergedCommit);
        assert.deepStrictEqual(cleanRelease?.landedCommits, [landedClean.mergedCommit]);

        // Case 2: baseBranch !== targetBranch -> Release Agent MUST run so unreviewed dev..main commits are audited.
        git(repo, "branch", "dev");
        const crossBranchItem = yield* startItem(world, "Cross-branch auto item");
        NodeFS.writeFileSync(NodePath.join(crossBranchItem.worktreePath!, "cross.txt"), "cross\n");
        const crossReview = yield* handInAndOpenReview(world, crossBranchItem.itemId);
        yield* boards.updateBoard({ projectId, targetBranch: "dev" });
        yield* gradeAndSettle(world, crossReview, passingGrades);
        yield* scheduler.drain;
        const auditingCross = yield* getItem(crossBranchItem.itemId);
        assert.strictEqual(auditingCross.status, "merging");
        assert.ok(
          auditingCross.releaseThreadId,
          "Release Agent must run when baseBranch !== targetBranch",
        );
        yield* boards.submitReleaseDecision({
          threadId: auditingCross.releaseThreadId!,
          verdict: "approve",
          summary: "Audited cross-branch merge.",
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(crossBranchItem.itemId)).status, "done");
        yield* boards.updateBoard({ projectId, targetBranch: "main" });

        // Case 3: main advances before landing -> Release Agent chat MUST run to audit the merge.
        const driftedItem = yield* startItem(world, "Drifted auto item");
        NodeFS.writeFileSync(NodePath.join(driftedItem.worktreePath!, "drifted.txt"), "feature\n");
        const driftedReview = yield* handInAndOpenReview(world, driftedItem.itemId);
        // Advance main concurrently while the item is in review.
        NodeFS.writeFileSync(NodePath.join(repo, "concurrent.txt"), "main moved\n");
        git(repo, "add", "--all");
        git(repo, "commit", "--message", "concurrent commit on main");

        yield* gradeAndSettle(world, driftedReview, passingGrades);
        yield* scheduler.drain;

        const auditingDrifted = yield* getItem(driftedItem.itemId);
        assert.strictEqual(auditingDrifted.status, "merging");
        assert.ok(
          auditingDrifted.releaseThreadId,
          "Release Agent must run when targetBranch drifted",
        );
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "zero-drift fast-path landings version build changes and record docs-only skips without a Release Agent",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-fast-version-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({ projectId, releaseApproval: "auto", autoReleaseReview: true });
        const landFastPath = (title: string, path: string) =>
          Effect.gen(function* () {
            const item = yield* startItem(world, title);
            assert.ok(item.worktreePath);
            NodeFS.mkdirSync(NodePath.dirname(NodePath.join(item.worktreePath, path)), {
              recursive: true,
            });
            NodeFS.writeFileSync(NodePath.join(item.worktreePath, path), `${title}\n`);
            const review = yield* handInAndOpenReview(world, item.itemId);
            yield* gradeAndSettle(world, review, passingGrades);
            yield* scheduler.drain;
            const landed = yield* getItem(item.itemId);
            assert.strictEqual(landed.status, "done");
            assert.strictEqual(landed.releaseThreadId, null, "fast path runs no Release Agent");
            const snapshot = yield* boards.snapshot(projectId);
            const release = snapshot.recentReleases.find((entry) =>
              entry.itemIds.includes(item.itemId),
            );
            assert.strictEqual(release?.status, "shipped");
            const notes = snapshot.notes.filter((note) => note.itemId === item.itemId);
            return { landed, release, notes };
          });

        // No earlier version on main: the first build change starts the sequence.
        const first = yield* landFastPath("Build change", "src/feature.ts");
        assert.strictEqual(first.release?.releaseVersion, "v0.0.1");
        assert.strictEqual(first.landed.releaseVersion, "v0.0.1");
        assert.ok(first.notes.some((note) => note.text.includes("(v0.0.1)")));

        const docs = yield* landFastPath("Docs change", "docs/guide.md");
        assert.isNull(docs.release?.releaseVersion);
        assert.strictEqual(docs.release?.releaseVersionSkip, "no-build-changes");
        assert.isNull(docs.landed.releaseVersion);
        assert.ok(docs.notes.some((note) => note.text.includes("no version")));

        const second = yield* landFastPath("Second build change", "src/other.ts");
        assert.strictEqual(second.release?.releaseVersion, "v0.0.2");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "Release Agent blocker kicks ticket back with priority, pauses other active work, and holds auto-dequeue until resolved",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-release-blocker-"));
      const repo = NodePath.join(scratch, "repo");
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      NodeFS.mkdirSync(repo);
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "base\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2, releaseApproval: "manual" });

        const a = yield* boards.createItem({
          projectId,
          title: "Item A",
          description: "[inspection] Inspect the patch",
        });
        const b = yield* boards.createItem({
          projectId,
          title: "Item B",
          description: "[inspection] Inspect the patch",
        });
        yield* scheduler.drain;
        yield* scheduler.drain;
        const itemA = yield* getItem(a.itemId);
        const itemB = yield* getItem(b.itemId);
        assert.strictEqual(itemA.status, "working");
        assert.strictEqual(itemB.status, "working");

        // Item A finishes review and enters Release audit while Item B is still working.
        NodeFS.writeFileSync(NodePath.join(itemA.worktreePath!, "app.txt"), "item-a\n");
        const reviewA = yield* handInAndOpenReview(world, a.itemId);
        yield* gradeAndSettle(world, reviewA, passingGrades);
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;

        const auditingA = yield* getItem(a.itemId);
        assert.ok(auditingA.releaseThreadId);

        // Release Agent finds a real merge blocker -> kicks A back with priority and pauses B!
        yield* boards.submitReleaseDecision({
          threadId: auditingA.releaseThreadId!,
          verdict: "request_changes",
          summary: "Breaking regression detected in shared API.",
          issues: "Restore backwards compatibility before landing.",
          blocker: true,
        });

        const kickedA = yield* getItem(a.itemId);
        const pausedB = yield* getItem(b.itemId);
        assert.strictEqual(kickedA.status, "working");
        assert.strictEqual(kickedA.mergePriority, true);
        assert.strictEqual(kickedA.priority, "blocker");
        assert.strictEqual(pausedB.status, "queued");

        // Even with maxConcurrentAgents=2, scheduler holds B queued while merge blocker A runs.
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(b.itemId)).status, "queued");

        // A recovered disk should clear stale attention even while the release
        // has exclusive use of the board. No new builder should start.
        const store = yield* VibeStore;
        const waiting = yield* boards.createItem({
          projectId,
          title: "Waiting for disk",
          description: "",
        });
        const record = Option.getOrThrow(yield* store.getItem(waiting.itemId));
        yield* store.saveItem({
          ...record,
          status: "needs-you",
          attention: { kind: "low-disk", at: record.updatedAt, message: "Not enough space" },
        });
        yield* scheduler.drain;
        const recovered = yield* getItem(waiting.itemId);
        assert.strictEqual(recovered.status, "queued");
        assert.isNull(recovered.attention);
        assert.isNull(recovered.worktreePath);
        assert.isNull(recovered.workerThreadId);
        assert.strictEqual((yield* getItem(a.itemId)).status, "working");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect("autoDequeue=false holds queued items until started manually via startItem", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      yield* boards.updateBoard({ projectId, autoDequeue: false });

      const item = yield* boards.createItem({
        projectId,
        title: "Manual start task",
        description: "",
      });
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(item.itemId)).status, "queued");

      const started = yield* boards.startItem(item.itemId);
      assert.strictEqual(started.status, "working");
      yield* scheduler.drain;
      assert.ok((yield* getItem(item.itemId)).workerThreadId);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "reuseChats=true (default) reuses 1 Reviewer & 1 Advisor side chat per ticket and settles once on Done",
    () => {
      const exercise = Effect.fnUntraced(function* (world: World) {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const advisorModel: ModelSelection = {
          instanceId: ProviderInstanceId.make("mock-provider"),
          model: "advisor-model",
        };
        yield* boards.updateBoard({ projectId, advisorModelSelection: advisorModel });

        const created = yield* boards.createItem({
          projectId,
          title: "Cache-friendly ticket",
          description: "[inspection] Inspect side chat reuse.",
        });

        // Claim -> creates Builder chat -> creates Advisor side chat
        yield* scheduler.drain;
        yield* scheduler.drain;
        yield* scheduler.drain;

        const withAdvisor = yield* getItem(created.itemId);
        assert.ok(withAdvisor.workerThreadId);
        assert.ok(withAdvisor.advisorThreadId);
        const workerId = withAdvisor.workerThreadId;
        const advisorId = withAdvisor.advisorThreadId;
        const advisorShell = world.shells.get(advisorId);
        assert.strictEqual(advisorShell?.isSideChat, true);
        assert.strictEqual(advisorShell?.sideChatParentThreadId, workerId);

        // Complete Advisor guidance turn -> Advisor side chat must NOT be settled individually
        yield* settleTurn(world, {
          threadId: advisorId,
          messageId: withAdvisor.advisorPromptMessageId!,
          state: "completed",
          reply: "Follow the architecture.\nAGENT_STOP",
        });
        yield* drainSettled;
        assert.strictEqual(
          world.commands.some((cmd) => cmd.type === "thread.settle" && cmd.threadId === advisorId),
          false,
        );

        NodeFS.writeFileSync(NodePath.join(withAdvisor.worktreePath!, "app.txt"), "updated");
        // Builder submits Round 1 -> Reviewer side chat created under Builder
        const working1 = yield* getItem(created.itemId);
        yield* submitInspected({ threadId: workerId, summary: "First pass" });
        yield* settleTurn(world, {
          threadId: workerId,
          messageId: working1.promptMessageId!,
          state: "completed",
          reply: "Submitted.\nAGENT_STOP",
        });
        yield* drainSettled;
        // Create + dispatch reviewer side chat
        yield* scheduler.drain;
        yield* scheduler.drain;

        const rev1 = Option.getOrThrow(yield* store.latestReview(created.itemId));
        const reviewerShell = world.shells.get(rev1.reviewerThreadId);
        assert.strictEqual(reviewerShell?.isSideChat, true);
        assert.strictEqual(reviewerShell?.sideChatParentThreadId, workerId);

        // Round 1 fails (grade C) -> Reviewer side chat must NOT be settled mid-item
        yield* boards.submitReview({
          evidence: yield* passingEvidence(rev1.reviewerThreadId),
          threadId: rev1.reviewerThreadId,
          grades: [{ discipline: "Correctness", grade: "C", findings: "Fix edge case" }],
          summary: "Needs revision",
        });
        yield* settleTurn(world, {
          threadId: rev1.reviewerThreadId,
          messageId: rev1.promptMessageId,
          state: "completed",
          reply: "Reviewed.\nAGENT_STOP",
        });
        yield* drainSettled;
        assert.strictEqual(
          world.commands.some(
            (cmd) => cmd.type === "thread.settle" && cmd.threadId === rev1.reviewerThreadId,
          ),
          false,
        );

        // Builder submits Round 2 -> reuses the EXACT SAME Reviewer side chat
        yield* scheduler.drain;
        const working2 = yield* getItem(created.itemId);
        yield* submitInspected({ threadId: workerId, summary: "Second pass" });
        yield* settleTurn(world, {
          threadId: workerId,
          messageId: working2.promptMessageId!,
          state: "completed",
          reply: "Submitted round 2.\nAGENT_STOP",
        });
        yield* drainSettled;
        yield* scheduler.drain;

        const rev2 = Option.getOrThrow(yield* store.latestReview(created.itemId));
        assert.strictEqual(rev2.round, 2);
        assert.strictEqual(rev2.reviewerThreadId, rev1.reviewerThreadId);

        // Round 2 stalls at C -> Advisor reuses the EXACT SAME Advisor side chat
        yield* boards.submitReview({
          evidence: yield* passingEvidence(rev2.reviewerThreadId),
          threadId: rev2.reviewerThreadId,
          grades: [{ discipline: "Correctness", grade: "C", findings: "Still broken" }],
          summary: "Still needs work",
        });
        yield* settleTurn(world, {
          threadId: rev2.reviewerThreadId,
          messageId: rev2.promptMessageId,
          state: "completed",
          reply: "Reviewed round 2.\nAGENT_STOP",
        });
        yield* drainSettled;
        const stuckItem = yield* getItem(created.itemId);
        assert.strictEqual(stuckItem.advisorThreadId, advisorId);

        // Advisor gives recovery guidance -> Builder submits Round 3 -> Reviewer passes -> SINGLE settle on Builder
        yield* scheduler.drain;
        const advisorRetry = yield* getItem(created.itemId);
        yield* settleTurn(world, {
          threadId: advisorId,
          messageId: advisorRetry.advisorPromptMessageId!,
          state: "completed",
          reply: "Recovery guidance.\nAGENT_STOP",
        });
        yield* drainSettled;
        yield* scheduler.drain;

        const working3 = yield* getItem(created.itemId);
        yield* submitInspected({ threadId: workerId, summary: "Fixed completely" });
        yield* settleTurn(world, {
          threadId: workerId,
          messageId: working3.promptMessageId!,
          state: "completed",
          reply: "Submitted round 3.\nAGENT_STOP",
        });
        yield* drainSettled;
        yield* scheduler.drain;

        const rev3 = Option.getOrThrow(yield* store.latestReview(created.itemId));
        assert.strictEqual(rev3.reviewerThreadId, rev1.reviewerThreadId);
        yield* boards.submitReview({
          threadId: rev3.reviewerThreadId,
          grades: [{ discipline: "Correctness", grade: "A", findings: "" }],
          evidence: yield* passingEvidence(rev3.reviewerThreadId),
          summary: "All good",
        });
        yield* settleTurn(world, {
          threadId: rev3.reviewerThreadId,
          messageId: rev3.promptMessageId,
          state: "completed",
          reply: "Passed.\nAGENT_STOP",
        });
        yield* drainSettled;

        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(created.itemId)).status, "done");
        const settleThreadIds = world.commands
          .filter((cmd) => cmd.type === "thread.settle")
          .map((cmd) => cmd.threadId);
        // Single automatic settle: only the main Builder chat is settled once the item is Done.
        assert.deepStrictEqual(settleThreadIds, [workerId]);
      });
      return withReviewerEditRepo(exercise);
    },
  );

  it.effect(
    "reuseChats=false creates separate top-level Reviewer threads per round and settles each after its round",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, reuseChats: false });

        const item = yield* startItem(world);
        yield* submitInspected({ threadId: item.workerThreadId!, summary: "Pass 1" });
        yield* settleTurn(world, {
          threadId: item.workerThreadId!,
          messageId: item.promptMessageId!,
          state: "completed",
          reply: "Pass 1.\nAGENT_STOP",
        });
        yield* drainSettled;
        yield* scheduler.drain;
        yield* scheduler.drain;

        const rev1 = Option.getOrThrow(yield* store.latestReview(item.itemId));
        assert.strictEqual(world.shells.get(rev1.reviewerThreadId)?.isSideChat, false);

        yield* boards.submitReview({
          evidence: yield* passingEvidence(rev1.reviewerThreadId),
          threadId: rev1.reviewerThreadId,
          grades: [{ discipline: "Correctness", grade: "C", findings: "Fix" }],
          summary: "Needs fix",
        });
        yield* settleTurn(world, {
          threadId: rev1.reviewerThreadId,
          messageId: rev1.promptMessageId,
          state: "completed",
          reply: "Reviewed.\nAGENT_STOP",
        });
        yield* drainSettled;
        assert.strictEqual(
          world.commands.some(
            (cmd) => cmd.type === "thread.settle" && cmd.threadId === rev1.reviewerThreadId,
          ),
          true,
        );

        // Round 2 spawns a fresh distinct top-level reviewer thread
        yield* scheduler.drain;
        const working2 = yield* getItem(item.itemId);
        yield* submitInspected({ threadId: item.workerThreadId!, summary: "Pass 2" });
        yield* settleTurn(world, {
          threadId: item.workerThreadId!,
          messageId: working2.promptMessageId!,
          state: "completed",
          reply: "Pass 2.\nAGENT_STOP",
        });
        yield* drainSettled;
        yield* scheduler.drain;
        yield* scheduler.drain;

        const rev2 = Option.getOrThrow(yield* store.latestReview(item.itemId));
        assert.notStrictEqual(rev2.reviewerThreadId, rev1.reviewerThreadId);
        assert.strictEqual(world.shells.get(rev2.reviewerThreadId)?.isSideChat, false);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "recovers cleanly with a fresh Release Agent chat when the canonical Release Agent chat is archived or deleted",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-release-archived-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({ projectId, releaseApproval: "manual" });
        const scheduler = yield* VibeScheduler;
        const canonicalReleaseId = ThreadId.make(`${VIBE_RELEASE_THREAD_ID_PREFIX}${projectId}`);

        // Release 1 creates and uses the canonical Release Agent thread.
        const item1 = yield* startItem(world, "First release item");
        NodeFS.writeFileSync(NodePath.join(item1.worktreePath!, "first.txt"), "one\n");
        const review1 = yield* handInAndOpenReview(world, item1.itemId);
        yield* gradeAndSettle(world, review1, passingGrades);
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;

        const auditing1 = yield* getItem(item1.itemId);
        assert.strictEqual(auditing1.releaseThreadId, canonicalReleaseId);
        yield* boards.submitReleaseDecision({
          threadId: canonicalReleaseId,
          verdict: "approve",
          summary: "First item verified.",
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item1.itemId)).status, "done");

        // User archives the canonical Release Agent chat before Release 2.
        yield* archiveThread(world, canonicalReleaseId);

        const item2 = yield* startItem(world, "Second release item");
        NodeFS.writeFileSync(NodePath.join(item2.worktreePath!, "second.txt"), "two\n");
        const review2 = yield* handInAndOpenReview(world, item2.itemId);
        yield* gradeAndSettle(world, review2, passingGrades);
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;

        const auditing2 = yield* getItem(item2.itemId);
        assert.strictEqual(auditing2.status, "merging");
        assert.ok(auditing2.releaseThreadId);
        assert.notStrictEqual(
          auditing2.releaseThreadId,
          canonicalReleaseId,
          "must skip archived canonical Release Agent chat",
        );
        assert.isTrue(
          auditing2.releaseThreadId.startsWith(`${VIBE_RELEASE_THREAD_ID_PREFIX}${item2.itemId}:`),
        );

        // Another drain keeps the fresh Release Agent chat active instead of looping.
        const turnsBefore = turnStarts(world).length;
        yield* scheduler.drain;
        assert.strictEqual(turnStarts(world).length, turnsBefore);
        assert.strictEqual(
          (yield* getItem(item2.itemId)).releaseThreadId,
          auditing2.releaseThreadId,
        );

        yield* boards.submitReleaseDecision({
          threadId: auditing2.releaseThreadId!,
          verdict: "approve",
          summary: "Second item verified in fresh chat.",
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item2.itemId)).status, "done");

        // Also cover a deleted and purged canonical thread (tombstone only in orchestration_events).
        yield* deleteThread(world, canonicalReleaseId, { purged: true });

        const item3 = yield* startItem(world, "Third release item");
        NodeFS.writeFileSync(NodePath.join(item3.worktreePath!, "third.txt"), "three\n");
        const review3 = yield* handInAndOpenReview(world, item3.itemId);
        yield* gradeAndSettle(world, review3, passingGrades);
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;

        const auditing3 = yield* getItem(item3.itemId);
        assert.strictEqual(auditing3.status, "merging");
        assert.ok(auditing3.releaseThreadId);
        assert.notStrictEqual(auditing3.releaseThreadId, canonicalReleaseId);
        yield* boards.submitReleaseDecision({
          threadId: auditing3.releaseThreadId!,
          verdict: "approve",
          summary: "Third item verified after canonical purge.",
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item3.itemId)).status, "done");
        // Also cover a stale accepted thread.create receipt with no projection row:
        // createChat deduplicates as a no-op, getShell stays none, and scheduler falls back to a fresh chat.
        const item4 = yield* startItem(world, "Fourth release item");
        NodeFS.writeFileSync(NodePath.join(item4.worktreePath!, "fourth.txt"), "four\n");
        const review4 = yield* handInAndOpenReview(world, item4.itemId);
        yield* gradeAndSettle(world, review4, passingGrades);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM orchestration_events WHERE stream_id = ${canonicalReleaseId}`;
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;

        const auditing4 = yield* getItem(item4.itemId);
        assert.strictEqual(auditing4.status, "merging");
        assert.ok(auditing4.releaseThreadId);
        assert.notStrictEqual(auditing4.releaseThreadId, canonicalReleaseId);
        yield* boards.submitReleaseDecision({
          threadId: auditing4.releaseThreadId!,
          verdict: "approve",
          summary: "Fourth item verified after stale create receipt fallback.",
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item4.itemId)).status, "done");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "restarts a Release Agent audit in a fresh chat if archived mid-audit and bounds repeated archiving to needs-you",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-release-midaudit-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({ projectId, releaseApproval: "manual" });
        const scheduler = yield* VibeScheduler;

        const item = yield* startItem(world, "Mid-audit archive recovery");
        NodeFS.writeFileSync(NodePath.join(item.worktreePath!, "mid.txt"), "mid\n");
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review, passingGrades);
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;

        const firstThread = (yield* getItem(item.itemId)).releaseThreadId!;
        assert.ok(firstThread);

        // Archive the active Release Agent chat mid-audit -> recovers automatically in a fresh chat.
        yield* archiveThread(world, firstThread);
        yield* scheduler.drain; // detects archived chat & clears releaseThreadId
        yield* scheduler.drain; // launches fresh chat

        const recovered = yield* getItem(item.itemId);
        assert.strictEqual(recovered.status, "merging");
        assert.ok(recovered.releaseThreadId);
        assert.notStrictEqual(recovered.releaseThreadId, firstThread);

        // Repeatedly archiving before the audit runs hits the recovery cap cleanly instead of looping forever.
        for (let attempt = 1; attempt <= VIBE_MAX_RELEASE_THREAD_RECOVERIES; attempt += 1) {
          const currentThread = (yield* getItem(item.itemId)).releaseThreadId!;
          assert.ok(currentThread);
          yield* archiveThread(world, currentThread);
          yield* scheduler.drain;
          if (attempt < VIBE_MAX_RELEASE_THREAD_RECOVERIES) {
            yield* scheduler.drain;
          }
        }

        const blocked = yield* getItem(item.itemId);
        assert.strictEqual(blocked.status, "needs-you");
        assert.strictEqual(blocked.attention?.kind, "merge-blocked");
        assert.include(blocked.attention?.message ?? "", "archived repeatedly");

        // Retrying resets stale release state and finishes the merge in a fresh chat.
        const retried = yield* boards.retryItem(item.itemId, "front");
        assert.strictEqual(retried.status, "merging");
        assert.strictEqual(retried.releaseThreadId, null);

        yield* scheduler.drain;
        const freshAfterRetry = yield* getItem(item.itemId);
        assert.strictEqual(freshAfterRetry.status, "merging");
        assert.ok(freshAfterRetry.releaseThreadId);
        yield* boards.submitReleaseDecision({
          threadId: freshAfterRetry.releaseThreadId!,
          verdict: "approve",
          summary: "Verified after retry.",
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "done");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "autonomously re-merges and lands when checked-out main advances cleanly during Release Agent audit",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-release-ff-clean-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({ projectId, releaseApproval: "manual" });
        const scheduler = yield* VibeScheduler;

        const item = yield* startItem(world, "Auto-merge diverged clean");
        NodeFS.writeFileSync(NodePath.join(item.worktreePath!, "feature.txt"), "from-item\n");
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review, passingGrades);
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;

        const auditing = yield* getItem(item.itemId);
        assert.strictEqual(auditing.status, "merging");
        assert.ok(auditing.releaseThreadId);

        // Checked-out main advances on an unrelated file while the Release Agent audits.
        NodeFS.writeFileSync(NodePath.join(repo, "other.txt"), "from-main\n");
        runGit(repo, ["add", "--all"]);
        runGit(repo, ["commit", "--message", "advance main during audit"]);

        yield* boards.submitReleaseDecision({
          threadId: auditing.releaseThreadId!,
          verdict: "approve",
          summary: "Audited cleanly.",
        });
        yield* scheduler.drain;

        const landed = yield* getItem(item.itemId);
        assert.strictEqual(landed.status, "done");
        assert.strictEqual(landed.attention, null);
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(repo, "feature.txt"), "utf8"),
          "from-item\n",
        );
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(repo, "other.txt"), "utf8"),
          "from-main\n",
        );
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "autonomously routes conflicts to the Builder when checked-out main diverges with conflicting edits after Release Agent approval",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "vibe-release-ff-conflict-"),
      );
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({ projectId, releaseApproval: "manual" });
        const scheduler = yield* VibeScheduler;

        const item = yield* startItem(world, "Auto-resolve diverged conflict");
        NodeFS.writeFileSync(NodePath.join(item.worktreePath!, "app.txt"), "item-version\n");
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review, passingGrades);
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;

        const auditing = yield* getItem(item.itemId);
        assert.strictEqual(auditing.status, "merging");
        assert.ok(auditing.releaseThreadId);

        // Checked-out main modifies the same file before fast-forward runs.
        NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "main-version\n");
        runGit(repo, ["add", "--all"]);
        runGit(repo, ["commit", "--message", "conflicting main edit"]);

        yield* boards.submitReleaseDecision({
          threadId: auditing.releaseThreadId!,
          verdict: "approve",
          summary: "Audited cleanly before main moved.",
        });
        yield* scheduler.drain;

        const routed = yield* getItem(item.itemId);
        assert.strictEqual(routed.status, "working");
        assert.strictEqual(routed.attention, null);
        assert.ok(routed.releaseApprovedAt, "release approval persists for automatic re-merge");
        assert.strictEqual(routed.releaseDecision, null);
        const prompt = lastTurnStart(world);
        assert.strictEqual(prompt.threadId, routed.workerThreadId);
        assert.include(prompt.message.text, "app.txt");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "refreshes releaseWorkspaceFingerprint after auto-merging diverged main so a subsequent retry never trips reviewer-edited",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-release-ff-retry-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({ projectId, releaseApproval: "manual" });
        const scheduler = yield* VibeScheduler;

        const item = yield* startItem(world, "Retry after dirty main cleared");
        NodeFS.writeFileSync(NodePath.join(item.worktreePath!, "app.txt"), "item-change\n");
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review, passingGrades);
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;

        const auditing = yield* getItem(item.itemId);
        assert.ok(auditing.releaseThreadId);

        // Checked-out main both advances on another file AND holds an uncommitted edit on app.txt.
        NodeFS.writeFileSync(NodePath.join(repo, "other.txt"), "from-main\n");
        runGit(repo, ["add", "other.txt"]);
        runGit(repo, ["commit", "--message", "advance main"]);
        NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "local-unsaved\n");
        // An overlap alone is saved automatically. Unrelated staged work must block it.
        NodeFS.writeFileSync(NodePath.join(repo, "notes.txt"), "keep staged\n");
        gitOutput(repo, "add", "notes.txt");

        yield* boards.submitReleaseDecision({
          threadId: auditing.releaseThreadId!,
          verdict: "approve",
          summary: "Audited cleanly.",
        });
        yield* scheduler.drain;

        // Auto-merge updated the item worktree, then safely blocked on local dirty edit in main.
        const blocked = yield* getItem(item.itemId);
        assert.strictEqual(blocked.status, "needs-you");
        assert.strictEqual(blocked.attention?.kind, "merge-blocked");
        assert.notInclude(blocked.attention?.message ?? "", "hint:");

        assert.equal(
          NodeFS.readFileSync(NodePath.join(repo, "app.txt"), "utf8"),
          "local-unsaved\n",
        );
        assert.equal(gitOutput(repo, "show", ":notes.txt").trim(), "keep staged");
        // Restore just the overlapping edit and retry with the unrelated file still staged.
        runGit(repo, ["checkout", "--", "app.txt"]);
        yield* boards.retryItem(item.itemId, "front");
        yield* scheduler.drain;

        const landed = yield* getItem(item.itemId);
        assert.strictEqual(landed.status, "done");
        assert.equal(gitOutput(repo, "show", ":notes.txt").trim(), "keep staged");
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(repo, "app.txt"), "utf8"),
          "item-change\n",
        );
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "recovers cleanly when canonical Reviewer, Advisor, or idle Builder chats are archived",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const advisorModel: ModelSelection = {
          instanceId: ProviderInstanceId.make("mock-provider"),
          model: "advisor-model",
        };
        yield* boards.updateBoard({ projectId, advisorModelSelection: advisorModel });

        const created = yield* boards.createItem({
          projectId,
          title: "Archived chat recovery across roles",
          description: "Verify advisor, builder, and reviewer recover cleanly.",
        });
        yield* scheduler.drain; // claim + worker + advisor start
        yield* scheduler.drain; // advisor prompt

        const canonicalAdvisorId = ThreadId.make(
          `${VIBE_ADVISOR_THREAD_ID_PREFIX}${created.itemId}`,
        );
        assert.strictEqual((yield* getItem(created.itemId)).advisorThreadId, canonicalAdvisorId);

        // Complete initial advisor so builder runs, then archive the canonical advisor chat.
        yield* settleTurn(world, {
          threadId: canonicalAdvisorId,
          messageId: lastTurnStart(world).message.messageId,
          state: "completed",
          reply: "Initial plan.\nAGENT_STOP",
        });
        yield* drainSettled;
        yield* archiveThread(world, canonicalAdvisorId);

        // Complete builder round 1 and open canonical reviewer chat.
        const worker1 = (yield* getItem(created.itemId)).workerThreadId!;
        yield* submitInspected({ threadId: worker1, summary: "Round 1 implementation" });
        yield* settleTurn(world, {
          threadId: worker1,
          messageId: (yield* getItem(created.itemId)).promptMessageId!,
          state: "completed",
          reply: "Submitted round 1.\nAGENT_STOP",
        });
        yield* drainSettled;
        yield* scheduler.drain; // create reviewer
        yield* scheduler.drain; // dispatch reviewer prompt

        const canonicalReviewerId = ThreadId.make(
          `${VIBE_REVIEW_THREAD_ID_PREFIX}${created.itemId}`,
        );
        const rev1 = Option.getOrThrow(yield* store.latestReview(created.itemId));
        assert.strictEqual(rev1.reviewerThreadId, canonicalReviewerId);

        // Archive the Builder chat while the item is in review, then fail round 1.
        // Round 2 must replace the archived Builder chat cleanly and skip an archived canonical Reviewer chat.
        yield* archiveThread(world, worker1);
        yield* gradeAndSettle(world, rev1, failingGrades);
        yield* archiveThread(world, canonicalReviewerId);

        // Drain lets the newly created replacement Builder chat receive the round 2 revision prompt.
        yield* scheduler.drain;
        const worker2Item = yield* getItem(created.itemId);
        assert.strictEqual(worker2Item.status, "working");
        assert.ok(worker2Item.workerThreadId);
        assert.notStrictEqual(worker2Item.workerThreadId, worker1);
        assert.ok(worker2Item.promptMessageId);

        // Submit round 2 -> Reviewer must skip archived canonical reviewer and spawn a fresh one.
        yield* submitInspected({
          threadId: worker2Item.workerThreadId!,
          summary: "Round 2 implementation",
        });
        yield* settleTurn(world, {
          threadId: worker2Item.workerThreadId!,
          messageId: worker2Item.promptMessageId!,
          state: "completed",
          reply: "Submitted round 2.\nAGENT_STOP",
        });
        yield* drainSettled;
        yield* scheduler.drain; // create fresh reviewer
        yield* scheduler.drain; // dispatch fresh reviewer

        const rev2 = Option.getOrThrow(yield* store.latestReview(created.itemId));
        assert.strictEqual(rev2.round, 2);
        assert.notStrictEqual(rev2.reviewerThreadId, canonicalReviewerId);
        assert.ok(rev2.promptDispatchedAt);

        // Fail round 2 with same lowest grade -> triggers stuck advisor, which must skip
        // the archived canonical advisor and spawn a fresh advisor chat.
        yield* gradeAndSettle(world, rev2, failingGrades);
        yield* scheduler.drain;
        yield* scheduler.drain;

        const advisingStuck = yield* getItem(created.itemId);
        assert.strictEqual(advisingStuck.status, "working");
        assert.ok(advisingStuck.advisorThreadId);
        assert.notStrictEqual(advisingStuck.advisorThreadId, canonicalAdvisorId);
        assert.ok(advisingStuck.advisorPromptDispatchedAt);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );
});
