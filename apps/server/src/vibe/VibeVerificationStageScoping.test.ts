// @effect-diagnostics nodeBuiltinImport:off - Exercises VibeScheduler with a real throwaway git repository and verification ledger.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  VibeDeployedCommit,
  VibeReleaseId,
  VibeReviewId,
  type ThreadId,
  type VibeDisciplineGrade,
  type VibeItemId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ServerConfig } from "../config.ts";
import { VibeStore, type VibeReviewRecord } from "../persistence/Services/VibeStore.ts";
import { makeInitialReleaseRecord, VibeBoards } from "./VibeBoards.ts";
import { VibeScheduler } from "./VibeScheduler.ts";
import { reviewCriteria, reviewRevision } from "./reviewEvidence.ts";
import { STALE_HEAVY_SUITE_AUDIT_RULE } from "./scopePolicy.ts";
import {
  VERIFICATION_CONFIG_FILE,
  VerificationConfig,
  type VerificationProject,
} from "./verification/config.ts";
import { isWindows, sha256Hex } from "./verification/files.ts";
import { type VerificationReceipt, saveReceipt, storeArtifact } from "./verification/receipts.ts";
import { startingReceipt } from "./verification/runner.ts";
import {
  VibeVerification,
  makeWith as makeVibeVerificationWith,
} from "./verification/VibeVerification.ts";
import { VERIFICATION_LEDGER_STATUS_HEADER } from "./verification/promptStatus.ts";
import {
  type World,
  drainSettled,
  getItem,
  lastTurnStart,
  makeLayer,
  newWorld,
  passingEvidence,
  projectId,
  runGit,
  setUp,
  settleTurn,
  submitInspected,
  turnStarts,
} from "./VibeScheduler.test-fixture.ts";

const encodeConfig = Schema.encodeSync(Schema.fromJsonString(VerificationConfig));

const resolveGitBinary = () => {
  const execPath = NodeChildProcess.execFileSync("git", ["--exec-path"], {
    encoding: "utf8",
  }).trim();
  const candidate = isWindows
    ? NodePath.resolve(execPath, "..", "..", "bin", "git.exe")
    : NodePath.join(execPath, "git");
  return NodeFS.realpathSync.native(candidate);
};

const writeFile = (root: string, relPath: string, content: string) => {
  const abs = NodePath.join(root, ...relPath.split("/"));
  NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
  NodeFS.writeFileSync(abs, content, "utf8");
};

const gitCommit = (cwd: string, message: string) => {
  assert.strictEqual(runGit(cwd, ["add", "-A"]).exitCode, 0);
  assert.strictEqual(runGit(cwd, ["commit", "-m", message]).exitCode, 0);
  const sha = runGit(cwd, ["rev-parse", "HEAD"]);
  assert.strictEqual(sha.exitCode, 0);
  return sha.stdout.trim();
};

const initRepo = (repo: string) => {
  NodeFS.mkdirSync(repo, { recursive: true });
  assert.strictEqual(runGit(repo, ["init", "-b", "main"]).exitCode, 0);
  assert.strictEqual(runGit(repo, ["config", "user.email", "vibe@example.com"]).exitCode, 0);
  assert.strictEqual(runGit(repo, ["config", "user.name", "Vibe Test"]).exitCode, 0);
  writeFile(repo, "src/math.ts", "export const add = (a: number, b: number) => a + b;\n");
  writeFile(
    repo,
    "test/math.test.ts",
    'import { add } from "../src/math";\nif (add(1, 2) !== 3) process.exit(1);\n',
  );
  writeFile(repo, "tools/helper.txt", "helper v1\n");
  writeFile(repo, "sim/world.txt", "sim v1\n");
  writeFile(repo, "docs/notes.md", "notes v1\n");
  return gitCommit(repo, "initial");
};

const makePassingVerificationLayer = (stateDir: string, repo: string) => {
  const gitPath = resolveGitBinary();
  const gitPin = { path: gitPath, sha256: sha256Hex(NodeFS.readFileSync(gitPath)) };
  const nodePath = NodeFS.realpathSync.native(process.execPath);
  const project: VerificationProject = {
    repositoryRoot: repo,
    codex: { path: "/opt/example/codex", sha256: "a".repeat(64) },
    git: gitPin,
    commands: [
      {
        id: "math-tests",
        argv: [nodePath, "test/math.test.ts"],
        timeoutSeconds: 60,
        resultFiles: [],
        captureStdout: true,
        criteria: ["C1"],
        required: true,
        scope: "item",
      },
      {
        id: "tools-check",
        argv: [nodePath, "-e", "process.exit(0)"],
        includeRoots: ["tools"],
        timeoutSeconds: 60,
        resultFiles: [],
        captureStdout: true,
        criteria: ["C2"],
        required: true,
        scope: "item",
      },
      {
        id: "sim-benchmark",
        argv: [nodePath, "-e", "process.exit(0)"],
        includeRoots: ["sim"],
        entrypointRoots: ["sim/world.txt"],
        timeoutSeconds: 600,
        resultFiles: [],
        captureStdout: true,
        required: true,
        scope: "whole-system",
      },
    ],
  };
  NodeFS.writeFileSync(
    NodePath.join(stateDir, VERIFICATION_CONFIG_FILE),
    encodeConfig({ version: 1, projects: [project] }),
  );
  let runCount = 0;
  const layer = Layer.effect(
    VibeVerification,
    makeVibeVerificationWith({
      runner: async (request) => {
        runCount += 1;
        const base = startingReceipt(request);
        const stdoutArtifact = storeArtifact(
          request.store,
          base.receiptId,
          "stdout.txt",
          Buffer.from(`passed #${runCount}\n`),
        );
        const passed: VerificationReceipt = {
          ...base,
          status: "passed",
          selfTest: { passed: true, checks: [{ name: "isolated", passed: true }] },
          process: {
            exitCode: 0,
            signal: null,
            timedOut: false,
            outputLimit: false,
            survivors: false,
            durationMs: 5,
          },
          artifacts: [stdoutArtifact],
          stdoutTail: `passed #${runCount}\n`,
          finishedAt: request.now(),
        };
        saveReceipt(request.store, passed);
        return passed;
      },
    }),
  ).pipe(Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))));
  return { layer, getRunCount: () => runCount };
};

const passingGrades: ReadonlyArray<VibeDisciplineGrade> = [
  { discipline: "Correctness", grade: "A+", findings: "" },
];

const failingGrades: ReadonlyArray<VibeDisciplineGrade> = [
  { discipline: "Correctness", grade: "B", findings: "[Blocker] Fix edge case." },
];

describe("Vibe verification stage-aware suite scoping and content-hashed carry-over", () => {
  const startBriefItem = Effect.fn("test.startBriefItem")(function* (
    title: string,
    description: string,
  ) {
    const boards = yield* VibeBoards;
    const scheduler = yield* VibeScheduler;
    const created = yield* boards.createItem({ projectId, title, description });
    yield* scheduler.drain;
    yield* scheduler.drain;
    const item = yield* getItem(created.itemId);
    assert.ok(item.workerThreadId);
    return item;
  });

  const openReview = Effect.fn("test.openReview")(function* (world: World, itemId: VibeItemId) {
    const scheduler = yield* VibeScheduler;
    const store = yield* VibeStore;
    const item = yield* getItem(itemId);
    yield* submitInspected({
      threadId: item.workerThreadId!,
      summary: "Ready for review.",
    });
    yield* settleTurn(world, {
      threadId: item.workerThreadId!,
      messageId: item.promptMessageId!,
      state: "completed",
    });
    yield* drainSettled;
    yield* scheduler.drain;
    const reviewing = yield* getItem(itemId);
    assert.strictEqual(reviewing.status, "reviewing");
    return Option.getOrThrow(yield* store.getReview(VibeReviewId.make(reviewing.activeReviewId!)));
  });

  const passReviewWithRunner = Effect.fn("test.passReviewWithRunner")(function* (
    world: World,
    review: VibeReviewRecord,
  ) {
    const boards = yield* VibeBoards;
    const verification = yield* VibeVerification;
    const item = yield* getItem(review.itemId);
    // Run the two required item-scoped checks via the verification runner; whole-system is NOT run.
    const mathRun = yield* verification.run(review.reviewerThreadId, "math-tests", 30);
    const toolsRun = yield* verification.run(review.reviewerThreadId, "tools-check", 30);
    assert.strictEqual(mathRun.receipt.status, "passed");
    assert.strictEqual(toolsRun.receipt.status, "passed");

    const criteria = reviewCriteria(item);
    const baseEvidence = yield* passingEvidence(review.reviewerThreadId);
    yield* boards.submitReview({
      threadId: review.reviewerThreadId,
      grades: passingGrades,
      summary: "All item checks passed.",
      evidence: {
        ...baseEvidence,
        revision: reviewRevision(item, review),
        checks: criteria.map((criterion, index) => ({
          criterion: criterion.id,
          source: "runner" as const,
          kind: "execution" as const,
          status: "passed" as const,
          steps:
            index === 0 ? "vibe_verification run math-tests" : "vibe_verification run tools-check",
          result: "passed",
          artifact: `receipt:${index === 0 ? mathRun.receipt.receiptId : toolsRun.receipt.receiptId}`,
        })),
      },
    });
    yield* settleTurn(world, {
      threadId: review.reviewerThreadId,
      messageId: review.promptMessageId!,
      state: "completed",
    });
    yield* drainSettled;
    return {
      mathReceiptId: mathRun.receipt.receiptId,
      toolsReceiptId: toolsRun.receipt.receiptId,
    };
  });

  it.effect(
    "carries forward runner proof on an unrelated resolution-only merge, skips full re-review, and hands Merge Agent VALID + deploy-gated status",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-carry-unrelated-")),
      );
      const repo = NodePath.join(scratch, "repo");
      const stateDir = NodePath.join(scratch, "state");
      NodeFS.mkdirSync(stateDir, { recursive: true });
      initRepo(repo);
      world.workspaceRoot = repo;
      const { layer: verificationLayer, getRunCount } = makePassingVerificationLayer(
        stateDir,
        repo,
      );

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: true,
        });

        const item = yield* startBriefItem(
          "Update docs note",
          "## Acceptance\n- C1 Math tests pass\n- C2 Tools check passes",
        );
        // Edit unrelated docs/notes.md on the branch.
        writeFile(item.worktreePath!, "docs/notes.md", "notes item\n");
        const review1 = yield* openReview(world, item.itemId);
        const { mathReceiptId, toolsReceiptId } = yield* passReviewWithRunner(world, review1);
        assert.strictEqual((yield* getItem(item.itemId)).status, "ready-to-release");
        assert.strictEqual(getRunCount(), 2);

        // Ship -> Merge Agent kicks back so Builder resolves a conflict on unrelated docs/notes.md.
        yield* boards.shipRelease({
          projectId,
          itemIds: [item.itemId],
          releaseVersion: "v1.0.1",
        });
        yield* scheduler.drain;
        const auditing1 = yield* getItem(item.itemId);
        assert.ok(auditing1.releaseThreadId);
        yield* boards.submitReleaseDecision({
          threadId: auditing1.releaseThreadId,
          verdict: "request_changes",
          summary: "Resolve conflict in docs/notes.md.",
          issues: "Merge main and resolve docs/notes.md.",
        });
        yield* scheduler.drain;
        // Builder merge-resolution prompt receives Verification Ledger Status!
        const builderMergePrompt = lastTurnStart(world).message.text;
        assert.include(builderMergePrompt, VERIFICATION_LEDGER_STATUS_HEADER);
        assert.include(builderMergePrompt, "VALID `math-tests`");
        assert.include(builderMergePrompt, "[scope: whole-system, deploy-gated]");

        // main conflicts ONLY on unrelated docs/notes.md.
        writeFile(repo, "docs/notes.md", "notes main\n");
        gitCommit(repo, "main notes edit");
        const wt = auditing1.worktreePath!;
        assert.notStrictEqual(runGit(wt, ["merge", "main"]).exitCode, 0);
        writeFile(wt, "docs/notes.md", "notes main\nnotes item\n");
        assert.strictEqual(runGit(wt, ["add", "docs/notes.md"]).exitCode, 0);
        assert.strictEqual(runGit(wt, ["commit", "--no-edit"]).exitCode, 0);

        const kicked = yield* getItem(item.itemId);
        const reviewsBefore = (yield* store.listItemReviews(item.itemId)).length;
        yield* submitInspected({
          threadId: kicked.workerThreadId!,
          summary: "Resolved docs/notes.md.",
        });
        yield* settleTurn(world, {
          threadId: kicked.workerThreadId!,
          messageId: kicked.promptMessageId!,
          state: "completed",
        });
        yield* drainSettled;

        // Skipped full re-review and moved straight to merging!
        const merging = yield* getItem(item.itemId);
        assert.strictEqual(merging.status, "merging");
        assert.lengthOf(yield* store.listItemReviews(item.itemId), reviewsBefore);
        const notes = (yield* boards.itemDetail(item.itemId)).notes.map((n) => n.text);
        assert.isTrue(notes.some((text) => text.startsWith("Skipped the full re-review")));

        // Merge Agent prompt contains VALID carried-forward checks AND whole-system deploy-gated suite!
        yield* scheduler.drain;
        const auditPrompt = lastTurnStart(world).message.text;
        assert.include(auditPrompt, "UNREVIEWED MERGE RESOLUTION");
        assert.include(auditPrompt, VERIFICATION_LEDGER_STATUS_HEADER);
        assert.include(auditPrompt, "VALID `math-tests`");
        assert.include(auditPrompt, `receipt:${mathReceiptId}`);
        assert.include(auditPrompt, "VALID `tools-check`");
        assert.include(auditPrompt, `receipt:${toolsReceiptId}`);
        assert.include(auditPrompt, "`sim-benchmark` [scope: whole-system, deploy-gated]");
        assert.include(auditPrompt, "MUST NOT re-run or bounce (request_changes)");
        assert.include(auditPrompt, "MUST NOT demand per-branch reruns of scope: whole-system");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true, verificationLayer })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "does NOT carry proof forward when a merge pulls in a transitive dependency or includeRoots edit, and marks STALE with exact paths",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-stale-overlap-")),
      );
      const repo = NodePath.join(scratch, "repo");
      const stateDir = NodePath.join(scratch, "state");
      NodeFS.mkdirSync(stateDir, { recursive: true });
      initRepo(repo);
      world.workspaceRoot = repo;
      const { layer: verificationLayer } = makePassingVerificationLayer(stateDir, repo);

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: true,
        });

        const item = yield* startBriefItem(
          "Feature item",
          "## Acceptance\n- C1 Math tests pass\n- C2 Tools check passes",
        );
        writeFile(item.worktreePath!, "docs/notes.md", "item change\n");
        const review1 = yield* openReview(world, item.itemId);
        yield* passReviewWithRunner(world, review1);

        yield* boards.shipRelease({
          projectId,
          itemIds: [item.itemId],
          releaseVersion: "v1.0.2",
        });
        yield* scheduler.drain;
        const auditing = yield* getItem(item.itemId);
        yield* boards.submitReleaseDecision({
          threadId: auditing.releaseThreadId!,
          verdict: "request_changes",
          summary: "Merge main.",
          issues: "Merge latest main.",
        });
        yield* scheduler.drain;

        // main modifies BOTH a transitive dependency of math-tests (src/math.ts) AND an includeRoots file of tools-check (tools/helper.txt).
        writeFile(repo, "src/math.ts", "export const add = (a: number, b: number) => a + b + 0;\n");
        writeFile(repo, "tools/helper.txt", "helper v2\n");
        gitCommit(repo, "main edits math and tools");
        const wt = auditing.worktreePath!;
        assert.strictEqual(runGit(wt, ["merge", "main", "--no-edit"]).exitCode, 0);

        // Must NOT skip review -> opens Round 2 review with STALE status naming exact changed paths!
        const review2 = yield* openReview(world, item.itemId);
        assert.strictEqual(review2.round, review1.round + 1);
        const notes = (yield* boards.itemDetail(item.itemId)).notes.map((n) => n.text);
        assert.isTrue(
          notes.some((text) => text.startsWith("Full review: the passed review's proof is bound")),
        );
        const review2Prompt = turnStarts(world).findLast(
          (cmd) => cmd.threadId === review2.reviewerThreadId,
        )!.message.text;
        assert.include(review2Prompt, VERIFICATION_LEDGER_STATUS_HEADER);
        assert.include(review2Prompt, "STALE `math-tests`");
        assert.include(review2Prompt, '"src/math.ts" (production, modified)');
        assert.include(review2Prompt, "STALE `tools-check`");
        assert.include(review2Prompt, '"tools/helper.txt" (harness, modified)');

        // Failing Round 2 injects VALID/STALE ledger status into Builder revision prompt too!
        const rev2Item = yield* getItem(item.itemId);
        yield* boards.submitReview({
          threadId: review2.reviewerThreadId,
          grades: failingGrades,
          summary: "Re-run stale checks.",
        });
        yield* settleTurn(world, {
          threadId: review2.reviewerThreadId,
          messageId: review2.promptMessageId!,
          state: "completed",
        });
        yield* drainSettled;
        yield* scheduler.drain;
        const builderRevPrompt = turnStarts(world).findLast(
          (cmd) => cmd.threadId === rev2Item.workerThreadId,
        )!.message.text;
        assert.include(builderRevPrompt, VERIFICATION_LEDGER_STATUS_HEADER);
        assert.include(builderRevPrompt, "STALE `math-tests`");
        assert.include(builderRevPrompt, '"src/math.ts"');
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true, verificationLayer })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "Deploy Agent prompt marks whole-system check VALID when deployedCommit inputHash matches last verified deploy, and STALE with exact changed paths when inputs change",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-ledger-")),
      );
      const repo = NodePath.join(scratch, "repo");
      const stateDir = NodePath.join(scratch, "state");
      NodeFS.mkdirSync(stateDir, { recursive: true });
      const commit1 = initRepo(repo);
      world.workspaceRoot = repo;
      const { layer: verificationLayer } = makePassingVerificationLayer(stateDir, repo);

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const verification = yield* VibeVerification;
        yield* boards.updateBoard({
          projectId,
          deployMode: "manual",
          deployPrompt: "Run deploy steps.",
        });

        const launchDeploy = Effect.fn("test.launchDeploy")(function* (
          id: string,
          version: string,
          commit: string,
        ) {
          const releaseId = VibeReleaseId.make(id);
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* store.insertRelease({
            ...makeInitialReleaseRecord({
              releaseId,
              projectId,
              workspaceRoot: repo,
              baseBranch: "main",
              releaseVersion: version as never,
              status: "shipped",
              autoApproved: false,
              itemIds: [],
              itemTitles: [`Release ${version}`],
              landedCommits: [commit],
              createdAt: now,
              shippedAt: now,
            }),
            deployedCommit: VibeDeployedCommit.make(commit),
          });
          yield* boards.deployRelease({ releaseId });
          yield* scheduler.drain;
          const release = Option.getOrThrow(yield* store.getRelease(releaseId));
          assert.ok(release.deployThreadId);
          const prompt = turnStarts(world).findLast(
            (cmd) => cmd.threadId === release.deployThreadId,
          )!.message.text;
          return { release, prompt };
        });

        const finishDeploy = Effect.fn("test.finishDeploy")(function* (
          deployThreadId: ThreadId,
          promptMessageId: string,
        ) {
          yield* boards.submitDeployResult({
            threadId: deployThreadId,
            status: "succeeded",
            summary: "Deployed.",
          });
          yield* settleTurn(world, {
            threadId: deployThreadId,
            messageId: promptMessageId as never,
            state: "completed",
          });
          yield* drainSettled;
        });

        // Deploy #1 on commit1: sim-benchmark is MISSING -> Deploy runs it via vibe_verification (records deploy baseline).
        const deploy1 = yield* launchDeploy("rel-d1", "v1.0.0", commit1);
        assert.include(deploy1.prompt, VERIFICATION_LEDGER_STATUS_HEADER);
        assert.include(deploy1.prompt, "MISSING `sim-benchmark` [scope: whole-system, required]");
        const simRun1 = yield* verification.run(
          deploy1.release.deployThreadId!,
          "sim-benchmark",
          30,
        );
        assert.strictEqual(simRun1.receipt.status, "passed");
        yield* finishDeploy(
          deploy1.release.deployThreadId!,
          deploy1.release.deployPromptMessageId!,
        );

        // Deploy #2 on commit2 (unrelated docs edit -> unchanged inputHash): Deploy prompt marks sim-benchmark VALID (skip rerun)!
        writeFile(repo, "docs/notes.md", "docs update only\n");
        const commit2 = gitCommit(repo, "docs only");
        const deploy2 = yield* launchDeploy("rel-d2", "v1.0.1", commit2);
        assert.include(deploy2.prompt, VERIFICATION_LEDGER_STATUS_HEADER);
        assert.include(deploy2.prompt, "VALID `sim-benchmark` [scope: whole-system, required]");
        assert.include(deploy2.prompt, `carried forward from \`${commit1.slice(0, 12)}\``);
        assert.include(deploy2.prompt, `receipt:${simRun1.receipt.receiptId}`);
        assert.include(deploy2.prompt, "skip re-running and cite the carried-forward pass");
        yield* finishDeploy(
          deploy2.release.deployThreadId!,
          deploy2.release.deployPromptMessageId!,
        );

        // Deploy #3 on commit3 (edits sim/world.txt inside includeRoots): Deploy prompt marks sim-benchmark STALE with hunk headers, costTier, entrypoints, and pre-launch audit guidance!
        writeFile(repo, "sim/world.txt", "sim v2\n");
        const commit3 = gitCommit(repo, "sim world change");
        const deploy3 = yield* launchDeploy("rel-d3", "v1.0.2", commit3);
        assert.include(deploy3.prompt, VERIFICATION_LEDGER_STATUS_HEADER);
        assert.include(deploy3.prompt, "STALE `sim-benchmark` [scope: whole-system, required]");
        assert.include(deploy3.prompt, "costTier: heavy");
        assert.include(deploy3.prompt, 'entrypoints: "sim/world.txt"');
        assert.include(
          deploy3.prompt,
          '"sim/world.txt" (harness, modified) [hunks: @@ -1 +1 @@ sim v2]',
        );
        assert.include(deploy3.prompt, STALE_HEAVY_SUITE_AUDIT_RULE);
        assert.include(deploy3.prompt, commit1.slice(0, 12));
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true, verificationLayer })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "buildDeployPrompt includes deduplicated item titles from both the current merge and all carriedReleases plus bounded advisory Reviewer notes",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-carried-items-")),
      );
      const repo = NodePath.join(scratch, "repo");
      const commit1 = initRepo(repo);
      writeFile(repo, "docs/notes.md", "notes v2\n");
      const commit2 = gitCommit(repo, "carried change");
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId,
          deployMode: "manual",
          deployQueuePolicy: "newest",
          deployPrompt: "Run deploy checks if relevant.",
        });

        const itemCarried = yield* boards.createItem({
          projectId,
          title: "Add opt-in indoor sensor mode",
          description: "Opt-in mode only.",
        });
        const itemDuplicateTitle = yield* boards.createItem({
          projectId,
          title: "Shared polish item",
          description: "Earlier merge copy.",
        });
        const itemCurrent = yield* boards.createItem({
          projectId,
          title: "Refine status pill spacing",
          description: "UI tweak.",
        });
        const itemCurrentDupTitle = yield* boards.createItem({
          projectId,
          title: "Shared polish item",
          description: "Current merge copy with same title.",
        });

        // Record a passed Reviewer summary on the carried item so Deploy receives advisory context.
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* store.insertReview({
          reviewId: VibeReviewId.make("rev-carried-1"),
          itemId: itemCarried.itemId,
          round: 1 as never,
          reviewerThreadId: "vibe-review:carried-1" as ThreadId,
          status: "passed",
          targetGrade: "A+",
          grades: passingGrades,
          summary: "Shared hub edit is gated behind optInSensor=false; outdoor sim is unreachable.",
          reviewedCommit: commit1 as never,
          workspaceFingerprint: null,
          promptMessageId: "msg-rev-1" as never,
          promptDispatchedAt: now,
          promptAttempts: 1 as never,
          nudgedAt: null,
          createdAt: now,
          completedAt: now,
        });

        // Release 1 (carried earlier merge, queued so release 2 carries it).
        const rel1Id = VibeReleaseId.make("rel-carried-1");
        yield* store.insertRelease({
          ...makeInitialReleaseRecord({
            releaseId: rel1Id,
            projectId,
            workspaceRoot: repo,
            baseBranch: "main",
            releaseVersion: "v2.0.0" as never,
            status: "shipped",
            autoApproved: false,
            itemIds: [itemCarried.itemId, itemDuplicateTitle.itemId],
            itemTitles: ["Add opt-in indoor sensor mode", "Shared polish item"],
            landedCommits: [commit1],
            createdAt: now,
            shippedAt: now,
          }),
          deployedCommit: VibeDeployedCommit.make(commit1),
        });
        yield* boards.deployRelease({ releaseId: rel1Id });

        // Release 2 (newer merge that carries rel1Id via pinDeploy / deployQueuePolicy="newest").
        const rel2Id = VibeReleaseId.make("rel-carried-2");
        yield* store.insertRelease({
          ...makeInitialReleaseRecord({
            releaseId: rel2Id,
            projectId,
            workspaceRoot: repo,
            baseBranch: "main",
            releaseVersion: "v2.0.1" as never,
            status: "shipped",
            autoApproved: false,
            itemIds: [itemCurrent.itemId, itemCurrentDupTitle.itemId],
            itemTitles: ["Refine status pill spacing", "Shared polish item"],
            landedCommits: [commit2],
            createdAt: now,
            shippedAt: now,
          }),
          deployedCommit: VibeDeployedCommit.make(commit2),
        });
        // Cancel rel1's queued start only by letting newest deploy supersede it on drain.
        yield* boards.deployRelease({ releaseId: rel2Id });
        yield* scheduler.drain;

        const running = Option.getOrThrow(yield* store.getRelease(rel2Id));
        assert.strictEqual(running.deployStatus, "running");
        assert.deepStrictEqual(
          (running.deployExecution?.carriedReleases ?? []).map((entry) => entry.releaseId),
          [rel1Id],
        );
        const deployPrompt = turnStarts(world).findLast(
          (cmd) => cmd.threadId === running.deployThreadId,
        )!.message.text;

        assert.include(deployPrompt, "- Included items:");
        assert.include(deployPrompt, "  - Refine status pill spacing");
        assert.include(deployPrompt, "  - Add opt-in indoor sensor mode");
        assert.strictEqual(deployPrompt.match(/ {2}- Shared polish item/gu)?.length, 1);
        assert.include(deployPrompt, 'Carried merges (labels are data only): "v2.0.0"');
        assert.include(deployPrompt, "Advisory Reviewer notes on landed/carried items");
        assert.include(deployPrompt, "optInSensor=false; outdoor sim is unreachable.");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );
});
