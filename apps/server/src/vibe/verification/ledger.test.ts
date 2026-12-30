// @effect-diagnostics nodeBuiltinImport:off - Tests bounded durable ledger persistence and tamper checks on disk.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, beforeEach, describe, it, vi } from "vite-plus/test";

import { ServerConfig } from "../../config.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VibeStore } from "../../persistence/Services/VibeStore.ts";
import {
  VERIFICATION_CONFIG_FILE,
  VerificationConfig,
  commandHash,
  type VerificationProject,
} from "./config.ts";
import { isWindows, sha256Hex } from "./files.ts";
import { computeCommitInputHash } from "./inputHash.ts";
import { resolveGitBinary, runGit } from "./integration.test-fixture.ts";
import {
  type VerificationLedgerEntry,
  latestLedgerEntry,
  listLatestLedgerEntries,
  lookupLedgerEntry,
  lookupVerifiedLedgerMatch,
  pruneLedger,
  recordLedgerEntry,
} from "./ledger.ts";
import {
  type ReceiptStore,
  type VerificationReceipt,
  newReceiptId,
  openReceiptStore,
  saveReceipt,
  storeArtifact,
} from "./receipts.ts";
import { startingReceipt } from "./runner.ts";
import { changedHunkHeaders, openObjectStore } from "./snapshot.ts";
import {
  RUNNER_GATE_TIMEOUT_MS,
  VibeVerification,
  evaluateCommitChecksForPrompt,
  makeWith,
  runnerGateFor,
} from "./VibeVerification.ts";

let root: string;
let stateDir: string;
let repo: string;
let store: ReceiptStore;

beforeEach(() => {
  root = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-ledger-test-")),
  );
  stateDir = NodePath.join(root, "state");
  repo = NodePath.join(root, "repo");
  NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(repo, { recursive: true });
  const opened = openReceiptStore(stateDir);
  NodeAssert.ok(opened);
  store = opened;
});

afterEach(() => {
  NodeFS.rmSync(root, { recursive: true, force: true });
});

const hex = (char: string, len = 64) => char.repeat(len);
const encodeConfig = Schema.encodeSync(Schema.fromJsonString(VerificationConfig));

function makePassingReceipt(overrides: Partial<VerificationReceipt> = {}): VerificationReceipt {
  const receiptId = overrides.receiptId ?? newReceiptId();
  return {
    version: 1,
    receiptId,
    key: hex("k", 64).replaceAll("k", "a"),
    status: "passed",
    repositoryRoot: repo,
    commit: hex("1", 40),
    tree: hex("2", 40),
    commandId: "unit-tests",
    commandHash: hex("3", 64),
    inputHash: hex("4", 64),
    inputScope: "traced",
    required: true,
    adapter: {
      codexPath: "/opt/example/codex",
      codexSha256: hex("5", 64),
      platform: "macos",
      windowsMxc: false,
    },
    selfTest: { passed: true, checks: [{ name: "isolated", passed: true }] },
    process: {
      exitCode: 0,
      signal: null,
      timedOut: false,
      outputLimit: false,
      survivors: false,
      durationMs: 25,
    },
    artifacts: [],
    startedAt: "2026-12-28T10:00:00.000Z",
    finishedAt: "2026-12-28T10:00:01.000Z",
    ...overrides,
  };
}

function makeLedgerEntry(
  receipt: VerificationReceipt,
  overrides: Partial<VerificationLedgerEntry> = {},
): VerificationLedgerEntry {
  return {
    version: 1,
    repositoryRoot: receipt.repositoryRoot,
    checkId: receipt.commandId,
    inputHash: receipt.inputHash ?? hex("4", 64),
    inputScope: receipt.inputScope ?? "traced",
    commandHash: receipt.commandHash,
    receiptId: receipt.receiptId,
    commit: receipt.commit,
    ...(receipt.tree ? { tree: receipt.tree } : {}),
    criteria: ["C1"],
    stage: "review",
    verifiedAt: receipt.finishedAt ?? receipt.startedAt,
    inputBlobs: [
      { path: "test/app.test.ts", oid: hex("a", 40), category: "test" },
      { path: "src/app.ts", oid: hex("b", 40), category: "production" },
    ],
    ...overrides,
  };
}

describe("durable verification ledger", () => {
  it("persists entries for O(1) lookup, tracks latest per check, and isolates repositories", async () => {
    const first = makePassingReceipt({
      commit: hex("1", 40),
      inputHash: hex("a", 64),
      finishedAt: "2026-12-28T10:00:00.000Z",
    });
    const second = makePassingReceipt({
      commit: hex("2", 40),
      inputHash: hex("b", 64),
      finishedAt: "2026-12-28T10:05:00.000Z",
    });
    const otherRepo = NodePath.join(root, "other-repo");
    NodeFS.mkdirSync(otherRepo);
    const foreign = makePassingReceipt({
      repositoryRoot: otherRepo,
      inputHash: hex("a", 64),
      finishedAt: "2026-12-28T10:10:00.000Z",
    });

    for (const r of [first, second, foreign]) saveReceipt(store, r);

    // Record newer first, then older: latest must still stay on `second`.
    NodeAssert.equal(await recordLedgerEntry(store, makeLedgerEntry(second)), true);
    NodeAssert.equal(await recordLedgerEntry(store, makeLedgerEntry(first)), true);
    NodeAssert.equal(await recordLedgerEntry(store, makeLedgerEntry(foreign)), true);

    const exactFirst = await lookupLedgerEntry(store, {
      repositoryRoot: `${repo}/`,
      checkId: "unit-tests",
      inputHash: hex("a", 64),
    });
    NodeAssert.equal(exactFirst?.receiptId, first.receiptId);

    const exactSecond = await lookupLedgerEntry(store, {
      repositoryRoot: repo,
      checkId: "unit-tests",
      inputHash: hex("b", 64),
    });
    NodeAssert.equal(exactSecond?.receiptId, second.receiptId);

    const latest = await latestLedgerEntry(store, {
      repositoryRoot: repo,
      checkId: "unit-tests",
    });
    NodeAssert.equal(latest?.receiptId, second.receiptId);

    const listed = await listLatestLedgerEntries(store, repo);
    NodeAssert.equal(listed.length, 1);
    NodeAssert.equal(listed[0]?.receiptId, second.receiptId);
  });

  it("verifies receipt pass criteria and rejects missing or tampered artifacts", async () => {
    const receiptId = newReceiptId();
    const artifact = storeArtifact(store, receiptId, "stdout.txt", Buffer.from("ok 3 tests\n"));
    const receipt = makePassingReceipt({ receiptId, artifacts: [artifact] });
    saveReceipt(store, receipt);
    await recordLedgerEntry(store, makeLedgerEntry(receipt));

    const query = {
      repositoryRoot: repo,
      checkId: receipt.commandId,
      commandHash: receipt.commandHash,
      inputHash: receipt.inputHash!,
    };

    // Intact receipt + artifact carries forward cleanly.
    const intact = await lookupVerifiedLedgerMatch(store, query);
    NodeAssert.equal(intact?.receipt.receiptId, receiptId);

    // Mismatched commandHash refuses carry-forward.
    NodeAssert.equal(
      await lookupVerifiedLedgerMatch(store, { ...query, commandHash: hex("f", 64) }),
      undefined,
    );

    // Tampered artifact refuses carry-forward.
    const artifactPath = NodePath.join(store.artifacts, receiptId, "stdout.txt");
    NodeFS.writeFileSync(artifactPath, "ok 3 tests!\n");
    NodeAssert.equal(await lookupVerifiedLedgerMatch(store, query), undefined);

    // Deleted artifact refuses carry-forward.
    NodeFS.rmSync(artifactPath, { force: true });
    NodeAssert.equal(await lookupVerifiedLedgerMatch(store, query), undefined);

    // Skipped unittest receipt refuses carry-forward even with no artifacts.
    const skippedReceipt = makePassingReceipt({
      inputHash: hex("c", 64),
      unittest: {
        ran: 3,
        failures: 0,
        errors: 0,
        skipped: 1,
        expectedFailures: 0,
        unexpectedSuccesses: 0,
        ok: true,
      },
    });
    saveReceipt(store, skippedReceipt);
    await recordLedgerEntry(store, makeLedgerEntry(skippedReceipt));
    NodeAssert.equal(
      await lookupVerifiedLedgerMatch(store, {
        ...query,
        inputHash: skippedReceipt.inputHash!,
      }),
      undefined,
    );
  });

  it("prunes entries whose backing receipt disappeared and enforces maxEntries cap", async () => {
    const receipts: VerificationReceipt[] = [];
    for (let i = 0; i < 4; i += 1) {
      const r = makePassingReceipt({
        inputHash: hex(String(i + 1), 64),
        finishedAt: `2026-12-28T10:0${i}:00.000Z`,
      });
      saveReceipt(store, r);
      await recordLedgerEntry(store, makeLedgerEntry(r));
      receipts.push(r);
    }

    // Delete receipt 3 directly; pruning should drop its ledger entry and enforce cap=2.
    NodeFS.rmSync(NodePath.join(store.receipts, `${receipts[3]!.receiptId}.json`), { force: true });
    await pruneLedger(store, 2);

    NodeAssert.equal(
      await lookupLedgerEntry(store, {
        repositoryRoot: repo,
        checkId: "unit-tests",
        inputHash: receipts[3]!.inputHash!,
      }),
      undefined,
    );

    const remainingEntries = NodeFS.readdirSync(NodePath.join(store.ledger, "entries"));
    NodeAssert.equal(remainingEntries.length, 2);
  });
});

describe("VibeVerification ledger carry-forward, tamper rejection, and evaluateCommitChecks", () => {
  const writeRepoFile = (relPath: string, content: string) => {
    const abs = NodePath.join(repo, ...relPath.split("/"));
    NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
    NodeFS.writeFileSync(abs, content, "utf8");
  };

  const commitRepo = (msg: string) => {
    runGit(repo, "add", "-A");
    runGit(repo, "commit", "-q", "--allow-empty", "-m", msg);
    return runGit(repo, "rev-parse", "HEAD");
  };

  effectIt.effect(
    "carries forward intact passing configured receipts across unrelated commits/merges, satisfies gate/run/list/get, rejects tampered artifacts, and reports STALE with exact changed paths on semantic overlap",
    () =>
      Effect.gen(function* () {
        runGit(repo, "init", "-q", "-b", "main");
        writeRepoFile("src/math.ts", "export const add = (a: number, b: number) => a + b;\n");
        writeRepoFile(
          "test/math.test.ts",
          'import { add } from "../src/math";\nif (add(1, 2) !== 3) process.exit(1);\n',
        );
        writeRepoFile("fixtures/seed.json", '{"v":1}\n');
        writeRepoFile("README.md", "# Example\n");
        const commit1 = commitRepo("initial");

        const gitPath = resolveGitBinary(repo);
        const gitPin = { path: gitPath, sha256: sha256Hex(NodeFS.readFileSync(gitPath)) };
        const nodePath = NodeFS.realpathSync.native(process.execPath);
        const configuredProject: VerificationProject = {
          repositoryRoot: repo,
          codex: { path: "/opt/example/codex", sha256: "a".repeat(64) },
          git: gitPin,
          commands: [
            {
              id: "math-tests",
              argv: [nodePath, "test/math.test.ts"],
              watchPaths: ["fixtures/seed.json"],
              timeoutSeconds: 60,
              resultFiles: [],
              captureStdout: true,
              criteria: ["C1"],
              required: true,
            },
          ],
        };
        NodeFS.writeFileSync(
          NodePath.join(stateDir, VERIFICATION_CONFIG_FILE),
          encodeConfig({
            version: 1,
            projects: [configuredProject],
          }),
        );

        let reviewedCommit = commit1;
        let runCount = 0;
        const layer = Layer.effect(
          VibeVerification,
          makeWith({
            runner: async (request) => {
              runCount += 1;
              const base = startingReceipt(request);
              const stdoutArtifact = storeArtifact(
                request.store,
                base.receiptId,
                "stdout.txt",
                Buffer.from(`passed run #${runCount}\n`),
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
                  durationMs: 10,
                },
                artifacts: [stdoutArtifact],
                stdoutTail: `passed run #${runCount}\n`,
                finishedAt: request.now(),
              };
              saveReceipt(request.store, passed);
              return passed;
            },
          }),
        ).pipe(
          Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))),
          Layer.provide(
            Layer.succeed(
              VibeStore,
              VibeStore.of({
                getReviewByThread: () =>
                  Effect.succeed(
                    Option.some({
                      reviewId: "r-ledger",
                      itemId: "i-ledger",
                      status: "running",
                      reviewedCommit,
                    }),
                  ),
                getItem: () =>
                  Effect.succeed(
                    Option.some({
                      itemId: "i-ledger",
                      projectId: "p-ledger",
                      activeReviewId: "r-ledger",
                      repositoryRoot: repo,
                    }),
                  ),
                getBoard: () => Effect.succeed(Option.none()),
              } as never),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const verification = yield* VibeVerification;
          const thread = "vibe-review:i-ledger" as never;

          // Before running: missing status and required gate blocker.
          const beforeEval = yield* verification.evaluateCommitChecks({
            repositoryRoot: repo,
            commit: commit1,
          });
          NodeAssert.equal(beforeEval.enabled, true);
          NodeAssert.equal(beforeEval.checks[0]?.status, "missing");
          NodeAssert.equal(beforeEval.checks[0]?.inputScope, "traced");

          // Commit 1: runs once, passes, records durable ledger entry.
          const firstRun = yield* verification.run(thread, "math-tests", 30);
          NodeAssert.equal(runCount, 1);
          NodeAssert.equal(firstRun.reused, false);
          NodeAssert.equal(firstRun.receipt.status, "passed");
          NodeAssert.equal(firstRun.receipt.provesCommit, true);
          NodeAssert.equal(firstRun.receipt.inputScope, "traced");
          NodeAssert.ok(firstRun.receipt.inputHash);

          // Commit 2: clean merge of main touching ONLY unrelated README.md.
          runGit(repo, "checkout", "-q", "-b", "feature/carry");
          writeRepoFile("docs/feature-note.md", "unrelated\n");
          commitRepo("feature doc");
          runGit(repo, "checkout", "-q", "main");
          writeRepoFile("README.md", "# Example v2\n");
          commitRepo("main docs");
          runGit(repo, "checkout", "-q", "feature/carry");
          runGit(repo, "merge", "-q", "--no-ff", "main", "-m", "clean unrelated merge");
          const commit2 = runGit(repo, "rev-parse", "HEAD");
          reviewedCommit = commit2;

          // evaluateCommitChecks reports VALID carried forward from commit1.
          const eval2 = yield* verification.evaluateCommitChecks({
            repositoryRoot: repo,
            commit: commit2,
            stage: "merge",
          });
          NodeAssert.equal(eval2.stage, "merge");
          NodeAssert.equal(eval2.checks[0]?.status, "valid");
          NodeAssert.equal(eval2.checks[0]?.carriedForwardFromCommit, commit1);
          NodeAssert.equal(eval2.checks[0]?.receiptId, firstRun.receipt.receiptId);
          NodeAssert.equal(eval2.checks[0]?.inputHash, firstRun.receipt.inputHash);

          // list() surfaces VALID + carriedForwardFromCommit + proving receipt,
          // even when commit2 also has an earlier non-proving receipt on disk.
          saveReceipt(store, {
            ...makePassingReceipt({
              commit: commit2,
              commandId: "math-tests",
              commandHash: commandHash(configuredProject, configuredProject.commands[0]!),
              status: "failed",
            }),
          });
          const listed2 = yield* verification.list(thread);
          NodeAssert.equal(listed2.commands[0]?.status, "valid");
          NodeAssert.equal(listed2.commands[0]?.carriedForwardFromCommit, commit1);
          NodeAssert.equal(listed2.commands[0]?.receipt?.receiptId, firstRun.receipt.receiptId);
          NodeAssert.equal(listed2.commands[0]?.receipt?.provesCommit, true);

          // gate() satisfies required command and bound C1 WITHOUT re-running!
          const gate2 = yield* verification.gate({ repositoryRoot: repo, commit: commit2 });
          NodeAssert.deepEqual(gate2.blockers, []);
          NodeAssert.deepEqual(gate2.provenReceipts.get(firstRun.receipt.receiptId), {
            commandId: "math-tests",
            adHoc: false,
            criteria: ["C1"],
          });

          // run() reuses commit1's receipt with carriedForwardFromCommit and does not execute again.
          const reusedRun = yield* verification.run(thread, "math-tests", 30);
          NodeAssert.equal(runCount, 1);
          NodeAssert.equal(reusedRun.reused, true);
          NodeAssert.equal(reusedRun.receipt.receiptId, firstRun.receipt.receiptId);
          NodeAssert.equal(reusedRun.receipt.carriedForwardFromCommit, commit1);
          NodeAssert.equal(reusedRun.receipt.provesCommit, true);

          // get() confirms commit1's receipt proves commit2.
          const got2 = yield* verification.get(thread, firstRun.receipt.receiptId);
          NodeAssert.equal(got2.provesCommit, true);

          // Tamper commit1's stored artifact -> gate refuses carry-forward, evaluateCommitChecks refuses VALID, run re-executes!
          const artifactPath = NodePath.join(
            store.artifacts,
            firstRun.receipt.receiptId,
            "stdout.txt",
          );
          NodeFS.writeFileSync(artifactPath, "tampered!\n");
          const evalTampered = yield* verification.evaluateCommitChecks({
            repositoryRoot: repo,
            commit: commit2,
          });
          NodeAssert.equal(evalTampered.checks[0]?.status, "missing");

          const gateTampered = yield* verification.gate({ repositoryRoot: repo, commit: commit2 });
          NodeAssert.equal(gateTampered.blockers.length, 1);
          NodeAssert.equal(gateTampered.provenReceipts.has(firstRun.receipt.receiptId), false);

          const rerunAfterTamper = yield* verification.run(thread, "math-tests", 30);
          NodeAssert.equal(runCount, 2);
          NodeAssert.equal(rerunAfterTamper.reused, false);
          NodeAssert.equal(rerunAfterTamper.receipt.status, "passed");

          // Commit 3: semantic overlap from main modifying transitive production dep `src/math.ts`.
          runGit(repo, "checkout", "-q", "main");
          writeRepoFile(
            "src/math.ts",
            "export const add = (a: number, b: number) => a + b + 10;\n",
          );
          commitRepo("main edits src/math.ts");
          runGit(repo, "checkout", "-q", "feature/carry");
          runGit(repo, "merge", "-q", "--no-ff", "main", "-m", "merge semantic overlap");
          const commit3 = runGit(repo, "rev-parse", "HEAD");
          reviewedCommit = commit3;

          const eval3 = yield* verification.evaluateCommitChecks({
            repositoryRoot: repo,
            commit: commit3,
          });
          NodeAssert.equal(eval3.checks[0]?.status, "stale");
          NodeAssert.notEqual(eval3.checks[0]?.inputHash, firstRun.receipt.inputHash);
          NodeAssert.deepEqual(eval3.checks[0]?.changedInputs, [
            {
              path: "src/math.ts",
              category: "production",
              change: "modified",
              hunkHeaders: ["@@ -1 +1 @@ export const add = (a: number, b: number) => a + b + 10;"],
            },
          ]);

          const gate3 = yield* verification.gate({ repositoryRoot: repo, commit: commit3 });
          NodeAssert.equal(gate3.blockers.length, 1);
          NodeAssert.equal(gate3.provenReceipts.size, 0);

          const got3 = yield* verification.get(thread, rerunAfterTamper.receipt.receiptId);
          NodeAssert.equal(got3.provesCommit, false);
        }).pipe(Effect.provide(layer));
      }),
  );

  effectIt.effect(
    "carries forward intact passing ad-hoc receipts across unrelated commits in runAdHoc, gate, list, and evaluateCommitChecks, and invalidates on watchPaths changes",
    () =>
      Effect.gen(function* () {
        runGit(repo, "init", "-q", "-b", "main");
        writeRepoFile("app.py", "def val(): return 1\n");
        writeRepoFile("test_app.py", "import app\nassert app.val() == 1\n");
        writeRepoFile("config/profile.json", '{"v":1}\n');
        writeRepoFile("docs/notes.md", "v1\n");
        const commit1 = commitRepo("initial python");

        let reviewedCommit = commit1;
        let runCount = 0;
        const layer = Layer.effect(
          VibeVerification,
          makeWith({
            runner: async (request) => {
              runCount += 1;
              const base = startingReceipt(request);
              const stdoutArtifact = storeArtifact(
                request.store,
                base.receiptId,
                "stdout.txt",
                Buffer.from("ok\n"),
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
                  durationMs: 8,
                },
                artifacts: [stdoutArtifact],
                stdoutTail: "ok\n",
                finishedAt: request.now(),
              };
              saveReceipt(request.store, passed);
              return passed;
            },
          }),
        ).pipe(
          Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))),
          Layer.provide(
            Layer.succeed(
              VibeStore,
              VibeStore.of({
                getReviewByThread: () =>
                  Effect.succeed(
                    Option.some({
                      reviewId: "r-adhoc-carry",
                      itemId: "i-adhoc-carry",
                      status: "running",
                      reviewedCommit,
                    }),
                  ),
                getItem: () =>
                  Effect.succeed(
                    Option.some({
                      itemId: "i-adhoc-carry",
                      projectId: "p-adhoc",
                      activeReviewId: "r-adhoc-carry",
                      repositoryRoot: repo,
                      workerThreadId: "vibe-item:i-adhoc-carry:builder",
                    }),
                  ),
                getBoard: () => Effect.succeed(Option.none()),
              } as never),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              ProjectionSnapshotQuery,
              ProjectionSnapshotQuery.of({
                getThreadShellById: () =>
                  Effect.succeed(Option.some({ runtimeMode: "full-access" } as never)),
              } as never),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const verification = yield* VibeVerification;
          const thread = "vibe-review:i-adhoc-carry" as never;
          const nodeBin = NodeFS.realpathSync.native(process.execPath);

          // Use node with a real Python/JS seed: here pass test_app.py directly to verify ad-hoc tracing + watchPaths.
          const first = yield* verification.runAdHoc(thread, {
            argv: [nodeBin, "test_app.py"],
            criteria: ["C2"],
            watchPaths: ["config/profile.json"],
            waitSeconds: 30,
          });
          NodeAssert.equal(runCount, 1);
          NodeAssert.equal(first.reused, false);
          NodeAssert.equal(first.receipt.status, "passed");
          NodeAssert.equal(first.receipt.inputScope, "traced");

          // Commit 2 touches only unrelated docs/notes.md -> carried forward in gate, evaluateCommitChecks, and runAdHoc!
          writeRepoFile("docs/notes.md", "v2\n");
          const commit2 = commitRepo("unrelated docs");
          reviewedCommit = commit2;

          const gate2 = yield* verification.gate({ repositoryRoot: repo, commit: commit2 });
          NodeAssert.equal(gate2.provenReceipts.has(first.receipt.receiptId), true);
          NodeAssert.deepEqual(gate2.provenReceipts.get(first.receipt.receiptId)?.criteria, ["C2"]);

          const eval2 = yield* verification.evaluateCommitChecks({
            repositoryRoot: repo,
            commit: commit2,
            stage: "review",
          });
          NodeAssert.equal(eval2.checks[0]?.adHoc, true);
          NodeAssert.equal(eval2.checks[0]?.status, "valid");
          NodeAssert.equal(eval2.checks[0]?.carriedForwardFromCommit, commit1);

          const second = yield* verification.runAdHoc(thread, {
            argv: [nodeBin, "test_app.py"],
            criteria: ["C2"],
            watchPaths: ["config/profile.json"],
            waitSeconds: 30,
          });
          NodeAssert.equal(runCount, 1);
          NodeAssert.equal(second.reused, true);
          NodeAssert.equal(second.receipt.receiptId, first.receipt.receiptId);
          NodeAssert.equal(second.receipt.carriedForwardFromCommit, commit1);

          // Commit 3 edits watched fixture `config/profile.json` -> STALE, gate drops receipt, runAdHoc reruns!
          writeRepoFile("config/profile.json", '{"v":2}\n');
          const commit3 = commitRepo("edit watched config");
          reviewedCommit = commit3;

          const gate3 = yield* verification.gate({ repositoryRoot: repo, commit: commit3 });
          NodeAssert.equal(gate3.provenReceipts.has(first.receipt.receiptId), false);

          const eval3 = yield* verification.evaluateCommitChecks({
            repositoryRoot: repo,
            commit: commit3,
          });
          NodeAssert.equal(eval3.checks[0]?.status, "stale");
          NodeAssert.deepEqual(eval3.checks[0]?.changedInputs, [
            {
              path: "config/profile.json",
              category: "harness",
              change: "modified",
              hunkHeaders: ['@@ -1 +1 @@ {"v":2}'],
            },
          ]);

          const third = yield* verification.runAdHoc(thread, {
            argv: [nodeBin, "test_app.py"],
            criteria: ["C2"],
            watchPaths: ["config/profile.json"],
            waitSeconds: 30,
          });
          NodeAssert.equal(runCount, 2);
          NodeAssert.equal(third.reused, false);
          NodeAssert.notEqual(third.receipt.receiptId, first.receipt.receiptId);
        }).pipe(Effect.provide(layer));
      }),
  );

  effectIt.effect(
    "forwards project.env.PYTHONPATH into inputHash and handles python3 <dir> without throwing in evaluateCommitChecks, list, and gate",
    () =>
      Effect.gen(function* () {
        runGit(repo, "init", "-q", "-b", "main");
        writeRepoFile("extra_lib/mod.py", "VAL = 1\n");
        writeRepoFile("check.py", "import mod\nassert mod.VAL == 1\n");
        writeRepoFile("empty_dir/notes.txt", "hello\n");
        const commit1 = commitRepo("pythonpath initial");

        const gitPath = resolveGitBinary(repo);
        const gitPin = { path: gitPath, sha256: sha256Hex(NodeFS.readFileSync(gitPath)) };
        const configuredProject: VerificationProject = {
          repositoryRoot: repo,
          codex: { path: "/opt/example/codex", sha256: "a".repeat(64) },
          git: gitPin,
          env: { PYTHONPATH: "extra_lib" },
          commands: [
            {
              id: "py-env-check",
              argv: ["/usr/bin/python3", "check.py"],
              timeoutSeconds: 60,
              resultFiles: [],
              criteria: ["C1"],
              required: true,
            },
            {
              id: "py-dir-check",
              argv: ["/usr/bin/python3", "empty_dir"],
              timeoutSeconds: 60,
              resultFiles: [],
            },
          ],
        };
        NodeFS.writeFileSync(
          NodePath.join(stateDir, VERIFICATION_CONFIG_FILE),
          encodeConfig({ version: 1, projects: [configuredProject] }),
        );

        let reviewedCommit = commit1;
        const layer = Layer.effect(
          VibeVerification,
          makeWith({
            runner: async (request) => {
              const passed: VerificationReceipt = {
                ...startingReceipt(request),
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
                artifacts: [],
                finishedAt: request.now(),
              };
              saveReceipt(request.store, passed);
              return passed;
            },
          }),
        ).pipe(
          Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))),
          Layer.provide(
            Layer.succeed(
              VibeStore,
              VibeStore.of({
                getReviewByThread: () =>
                  Effect.succeed(
                    Option.some({
                      reviewId: "r-py",
                      itemId: "i-py",
                      status: "running",
                      reviewedCommit,
                    }),
                  ),
                getItem: () =>
                  Effect.succeed(
                    Option.some({
                      itemId: "i-py",
                      projectId: "p-py",
                      activeReviewId: "r-py",
                      repositoryRoot: repo,
                    }),
                  ),
                getBoard: () => Effect.succeed(Option.none()),
              } as never),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const verification = yield* VibeVerification;
          const thread = "vibe-review:i-py" as never;

          const first = yield* verification.run(thread, "py-env-check", 30);
          NodeAssert.equal(first.receipt.status, "passed");
          NodeAssert.equal(first.receipt.inputScope, "traced");

          // list(), evaluateCommitChecks(), and gate() all succeed cleanly with python3 <dir> present.
          const listed = yield* verification.list(thread);
          NodeAssert.equal(listed.commands.length, 2);
          NodeAssert.equal(listed.commands[1]?.inputScope, "full-tree");

          const gate1 = yield* verification.gate({ repositoryRoot: repo, commit: commit1 });
          NodeAssert.deepEqual(gate1.blockers, []);

          // Editing extra_lib/mod.py (resolved via project.env.PYTHONPATH) invalidates py-env-check!
          writeRepoFile("extra_lib/mod.py", "VAL = 2\n");
          const commit2 = commitRepo("edit pythonpath module");
          reviewedCommit = commit2;

          const eval2 = yield* verification.evaluateCommitChecks({
            repositoryRoot: repo,
            commit: commit2,
          });
          NodeAssert.equal(eval2.checks[0]?.status, "stale");
          NodeAssert.deepEqual(eval2.checks[0]?.changedInputs, [
            {
              path: "extra_lib/mod.py",
              category: "production",
              change: "modified",
              hunkHeaders: ["@@ -1 +1 @@ VAL = 2"],
            },
          ]);

          const gate2 = yield* verification.gate({ repositoryRoot: repo, commit: commit2 });
          NodeAssert.equal(gate2.blockers.length, 1);
        }).pipe(Effect.provide(layer));
      }),
  );

  effectIt.effect(
    "excludes whole-system commands from per-branch required blockers, supports read-only Merge and deploy-stage Deploy verification runs, and diffs Deploy against latest-deploy",
    () =>
      Effect.gen(function* () {
        runGit(repo, "init", "-q", "-b", "main");
        writeRepoFile("src/calc.ts", "export const double = (x: number) => x * 2;\n");
        writeRepoFile(
          "test/calc.test.ts",
          'import { double } from "../src/calc";\nif (double(2) !== 4) process.exit(1);\n',
        );
        writeRepoFile("sim/scenario.txt", "v1\n");
        writeRepoFile("README.md", "hello\n");
        const commit1 = commitRepo("initial");

        const gitPath = resolveGitBinary(repo);
        const gitPin = { path: gitPath, sha256: sha256Hex(NodeFS.readFileSync(gitPath)) };
        const nodePath = NodeFS.realpathSync.native(process.execPath);
        const configuredProject: VerificationProject = {
          repositoryRoot: repo,
          codex: { path: "/opt/example/codex", sha256: "a".repeat(64) },
          git: gitPin,
          commands: [
            {
              id: "item-tests",
              argv: [nodePath, "test/calc.test.ts"],
              timeoutSeconds: 60,
              resultFiles: [],
              captureStdout: true,
              criteria: ["C1"],
              required: true,
              scope: "item",
            },
            {
              id: "whole-sim",
              argv: [nodePath, "-e", "process.exit(0)"],
              includeRoots: ["sim"],
              timeoutSeconds: 600,
              resultFiles: [],
              captureStdout: true,
              criteria: ["C2"],
              required: true,
              scope: "whole-system",
            },
          ],
        };
        NodeFS.writeFileSync(
          NodePath.join(stateDir, VERIFICATION_CONFIG_FILE),
          encodeConfig({ version: 1, projects: [configuredProject] }),
        );

        let reviewedCommit = commit1;
        let deployedCommit = commit1;
        let deployStatus: "running" | "succeeded" = "running";
        let runCount = 0;
        const layer = Layer.effect(
          VibeVerification,
          makeWith({
            runner: async (request) => {
              runCount += 1;
              const base = startingReceipt(request);
              const stdoutArtifact = storeArtifact(
                request.store,
                base.receiptId,
                "stdout.txt",
                Buffer.from(`ok #${runCount}\n`),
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
                stdoutTail: `ok #${runCount}\n`,
                finishedAt: request.now(),
              };
              saveReceipt(request.store, passed);
              return passed;
            },
          }),
        ).pipe(
          Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))),
          Layer.provide(
            Layer.succeed(
              VibeStore,
              VibeStore.of({
                getReviewByThread: () =>
                  Effect.succeed(
                    Option.some({
                      reviewId: "r-scope",
                      itemId: "i-scope",
                      status: "running",
                      reviewedCommit,
                    }),
                  ),
                getItem: () =>
                  Effect.succeed(
                    Option.some({
                      itemId: "i-scope",
                      projectId: "p-scope",
                      activeReviewId: "r-scope",
                      repositoryRoot: repo,
                    }),
                  ),
                getItemByReleaseThread: () =>
                  Effect.succeed(
                    Option.some({
                      itemId: "i-scope",
                      projectId: "p-scope",
                      repositoryRoot: repo,
                      worktreePath: repo,
                      mergeGroupId: null,
                    }),
                  ),
                getReleaseByDeployThread: () =>
                  Effect.succeed(
                    Option.some({
                      releaseId: "rel-scope",
                      projectId: "p-scope",
                      workspaceRoot: repo,
                      deployedCommit,
                      landedCommits: [deployedCommit],
                      deployStatus,
                    }),
                  ),
                getBoard: () => Effect.succeed(Option.none()),
              } as never),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const verification = yield* VibeVerification;
          const reviewThread = "vibe-review:i-scope" as never;
          const mergeThread = "vibe-release:i-scope" as never;
          const deployThread = "vibe-deploy:rel-scope" as never;

          // Gate blocks ONLY on required item-scoped command (NOT whole-system).
          const gateBefore = yield* verification.gate({ repositoryRoot: repo, commit: commit1 });
          NodeAssert.equal(gateBefore.blockers.length, 1);
          NodeAssert.match(gateBefore.blockers[0]!, /item-tests/u);
          NodeAssert.ok(!gateBefore.blockers.some((b) => b.includes("whole-sim")));

          // Reviewer runs item-tests -> per-branch gate is completely clear even without whole-sim.
          const itemRun = yield* verification.run(reviewThread, "item-tests", 30);
          NodeAssert.equal(itemRun.receipt.status, "passed");
          const gateAfterItem = yield* verification.gate({ repositoryRoot: repo, commit: commit1 });
          NodeAssert.deepEqual(gateAfterItem.blockers, []);

          // Merge thread has read-only list & get, and run is rejected cleanly.
          const mergeList = yield* verification.list(mergeThread);
          NodeAssert.equal(mergeList.enabled, true);
          NodeAssert.equal(mergeList.commands.find((c) => c.id === "item-tests")?.scope, "item");
          NodeAssert.equal(
            mergeList.commands.find((c) => c.id === "whole-sim")?.scope,
            "whole-system",
          );
          const mergeGet = yield* verification.get(mergeThread, itemRun.receipt.receiptId);
          NodeAssert.equal(mergeGet.provesCommit, true);
          const mergeRunErr = yield* Effect.flip(verification.run(mergeThread, "whole-sim", 30));
          NodeAssert.match(mergeRunErr.detail, /read-only/u);

          // Deploy thread runs whole-sim on commit1 -> records deploy-stage baseline.
          const deployRun1 = yield* verification.run(deployThread, "whole-sim", 30);
          NodeAssert.equal(deployRun1.reused, false);
          NodeAssert.equal(deployRun1.receipt.status, "passed");
          NodeAssert.equal(runCount, 2);

          // Deploy thread cannot call ad-hoc or citeHandIn.
          const deployAdHocErr = yield* Effect.flip(
            verification.runAdHoc(deployThread, { argv: [nodePath, "-v"], criteria: ["C1"] }),
          );
          NodeAssert.match(deployAdHocErr.detail, /reviewer/u);

          // Commit 2: unrelated README edit -> Deploy evaluates whole-sim as VALID (carried forward) and reuses without running!
          writeRepoFile("README.md", "hello v2\n");
          const commit2 = commitRepo("docs only");
          deployedCommit = commit2;
          const evalDeploy2 = yield* verification.evaluateCommitChecks({
            repositoryRoot: repo,
            commit: commit2,
            stage: "deploy",
          });
          const wholeEval2 = evalDeploy2.checks.find((c) => c.checkId === "whole-sim");
          NodeAssert.equal(wholeEval2?.scope, "whole-system");
          NodeAssert.equal(wholeEval2?.status, "valid");
          NodeAssert.equal(wholeEval2?.carriedForwardFromCommit, commit1);
          NodeAssert.equal(wholeEval2?.receiptId, deployRun1.receipt.receiptId);
          const deployRun2 = yield* verification.run(deployThread, "whole-sim", 30);
          NodeAssert.equal(deployRun2.reused, true);
          NodeAssert.equal(deployRun2.receipt.receiptId, deployRun1.receipt.receiptId);
          NodeAssert.equal(runCount, 2);

          // Intermediate branch review run of whole-sim on commit3 must NOT overwrite Deploy's baseline from commit1.
          writeRepoFile("sim/scenario.txt", "v2-branch\n");
          const commit3 = commitRepo("branch sim tweak");
          reviewedCommit = commit3;
          const branchWhole = yield* verification.run(reviewThread, "whole-sim", 30);
          NodeAssert.equal(branchWhole.reused, false);
          // Even when run on branch, gate().provenReceipts includes whole-sim for explicit brief citations.
          const gateBranch = yield* verification.gate({ repositoryRoot: repo, commit: commit3 });
          NodeAssert.ok(gateBranch.provenReceipts.has(branchWhole.receipt.receiptId));

          // Commit 4 edits sim/scenario.txt again (and adds sim/extra.txt) -> Deploy diffs against commit1 (last verified deploy), not commit3!
          writeRepoFile("sim/scenario.txt", "v3-deploy\n");
          writeRepoFile("sim/extra.txt", "added\n");
          const commit4 = commitRepo("deploy sim update");
          deployedCommit = commit4;
          const evalDeploy4 = yield* verification.evaluateCommitChecks({
            repositoryRoot: repo,
            commit: commit4,
            stage: "deploy",
          });
          const wholeEval4 = evalDeploy4.checks.find((c) => c.checkId === "whole-sim");
          NodeAssert.equal(wholeEval4?.status, "stale");
          NodeAssert.equal(wholeEval4?.verifiedCommit, commit1);
          NodeAssert.deepEqual(wholeEval4?.changedInputs?.map((entry) => entry.path).toSorted(), [
            "sim/extra.txt",
            "sim/scenario.txt",
          ]);

          // Completed deployment cannot start new runs.
          deployStatus = "succeeded";
          const closedErr = yield* Effect.flip(verification.run(deployThread, "whole-sim", 30));
          NodeAssert.match(closedErr.detail, /actively running deployment/u);
        }).pipe(Effect.provide(layer));
      }),
  );

  effectIt.effect(
    "extracts bounded, sanitized git-object hunk headers on STALE heavy checks while preserving fail-closed inputHash and degrading cleanly on binary/oversized diffs",
    () =>
      Effect.gen(function* () {
        runGit(repo, "init", "-q", "-b", "main");
        const hubLines = [
          "export class SharedHub {",
          "  enabled = false;",
          "  stepA() {",
          "    return 1;",
          "  }",
          "  stepB() {",
          "    return 2;",
          "  }",
          "  stepC() {",
          "    return 3;",
          "  }",
          "  stepD() {",
          "    return 4;",
          "  }",
          "  stepE() {",
          "    return 5;",
          "  }",
          "  stepF() {",
          "    return 6;",
          "  }",
          "}",
          "",
        ].join("\n");
        writeRepoFile("src/hub.ts", hubLines);
        writeRepoFile(
          "sim/runner.ts",
          'import { SharedHub } from "../src/hub";\nnew SharedHub().stepA();\n',
        );
        NodeFS.mkdirSync(NodePath.join(repo, "assets"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(repo, "assets", "blob.bin"),
          Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff]),
        );
        const commit1 = commitRepo("initial hub + binary");

        const gitPath = resolveGitBinary(repo);
        const gitPin = { path: gitPath, sha256: sha256Hex(NodeFS.readFileSync(gitPath)) };
        const nodePath = NodeFS.realpathSync.native(process.execPath);
        const configuredProject: VerificationProject = {
          repositoryRoot: repo,
          codex: { path: "/opt/example/codex", sha256: "a".repeat(64) },
          git: gitPin,
          commands: [
            {
              id: "heavy-sim",
              argv: [nodePath, "sim/runner.ts"],
              watchPaths: ["assets/blob.bin"],
              timeoutSeconds: 600,
              resultFiles: [],
              scope: "whole-system",
              entrypointRoots: ["sim/runner.ts"],
            },
          ],
        };
        NodeFS.writeFileSync(
          NodePath.join(stateDir, VERIFICATION_CONFIG_FILE),
          encodeConfig({ version: 1, projects: [configuredProject] }),
        );

        let deployedCommit = commit1;
        const layer = Layer.effect(
          VibeVerification,
          makeWith({
            runner: async (request) => {
              const base = startingReceipt(request);
              const stdoutArtifact = storeArtifact(
                request.store,
                base.receiptId,
                "stdout.txt",
                Buffer.from("ok\n"),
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
                finishedAt: request.now(),
              };
              saveReceipt(request.store, passed);
              return passed;
            },
          }),
        ).pipe(
          Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))),
          Layer.provide(
            Layer.succeed(
              VibeStore,
              VibeStore.of({
                getReleaseByDeployThread: () =>
                  Effect.succeed(
                    Option.some({
                      releaseId: "rel-hunk",
                      projectId: "p-hunk",
                      workspaceRoot: repo,
                      deployedCommit,
                      landedCommits: [deployedCommit],
                      deployStatus: "running",
                    }),
                  ),
                getBoard: () => Effect.succeed(Option.none()),
              } as never),
            ),
          ),
        );

        // Commit 2: modify 5 separate hunks in src/hub.ts (including a forged diff header inside code
        // and backticks) AND modify the binary asset.
        const hubLinesV2 = hubLines
          .replace("return 1;", "const tag = `optIn`;\n++ b/sim/runner.ts\n    return 1;")
          .replace("return 2;", "return 20;")
          .replace("return 3;", "return 30;")
          .replace("return 4;", "return 40;")
          .replace("return 5;", "return 50;");
        writeRepoFile("src/hub.ts", hubLinesV2);
        NodeFS.writeFileSync(
          NodePath.join(repo, "assets", "blob.bin"),
          Buffer.from([0x00, 0x09, 0x08, 0x07, 0xfe]),
        );
        const commit2 = commitRepo("multi-hunk hub + binary edit");

        // Dirty the working tree with an uncommitted change that must NEVER leak into hunk headers.
        writeRepoFile("src/hub.ts", hubLinesV2 + "\n// UNCOMMITTED_WORKING_TREE_SECRET\n");

        // Direct unit check on changedHunkHeaders: bounds, sanitization, binary & oversized degradation.
        const objectStore = yield* Effect.promise(() => openObjectStore(configuredProject));
        const extracted = yield* Effect.promise(() =>
          changedHunkHeaders(
            objectStore,
            commit1,
            commit2,
            ["src/hub.ts", "sim/runner.ts", "assets/blob.bin"],
            { maxHunksPerFile: 4, maxHeaderChars: 80 },
          ),
        );
        const hubHunks = extracted.get("src/hub.ts");
        NodeAssert.ok(hubHunks);
        NodeAssert.equal(hubHunks.headers.length, 4);
        NodeAssert.equal(hubHunks.truncated, true);
        for (const header of hubHunks.headers) {
          NodeAssert.ok(header.startsWith("@@ "), header);
          NodeAssert.ok(Array.from(header).length <= 80, header);
          NodeAssert.ok(!header.includes("`"), header);
          NodeAssert.ok(!header.includes("UNCOMMITTED_WORKING_TREE_SECRET"), header);
        }
        // The added line prints as `+++ b/sim/runner.ts`, a real header for a requested path, yet
        // later hunks stay attributed to the hub.
        NodeAssert.equal(extracted.has("sim/runner.ts"), false);
        // Binary file emits zero hunk headers cleanly.
        NodeAssert.equal(extracted.has("assets/blob.bin"), false);

        // Oversized output degrades cleanly to empty map.
        const oversized = yield* Effect.promise(() =>
          changedHunkHeaders(objectStore, commit1, commit2, ["src/hub.ts"], {
            maxOutputBytes: 32,
          }),
        );
        NodeAssert.equal(oversized.size, 0);

        // Invalid commit SHA degrades cleanly to empty map.
        const invalidSha = yield* Effect.promise(() =>
          changedHunkHeaders(objectStore, "not-a-sha", commit2, ["src/hub.ts"]),
        );
        NodeAssert.equal(invalidSha.size, 0);

        // End-to-end evaluateCommitChecks keeps inputHash fail-closed (STALE) and attaches
        // costTier, entrypointRoots, and bounded hunkHeaders for modified text files only.
        yield* Effect.gen(function* () {
          const verification = yield* VibeVerification;
          const deployThread = "vibe-deploy:rel-hunk" as never;
          const pass1 = yield* verification.run(deployThread, "heavy-sim", 30);
          NodeAssert.equal(pass1.receipt.status, "passed");

          deployedCommit = commit2;
          const eval2 = yield* verification.evaluateCommitChecks({
            repositoryRoot: repo,
            commit: commit2,
            stage: "deploy",
          });
          const check = eval2.checks.find((entry) => entry.checkId === "heavy-sim");
          NodeAssert.ok(check);
          NodeAssert.equal(check.status, "stale");
          NodeAssert.equal(check.costTier, "heavy");
          NodeAssert.deepEqual(check.entrypointRoots, ["sim/runner.ts"]);
          const hubChange = check.changedInputs?.find((entry) => entry.path === "src/hub.ts");
          NodeAssert.ok(hubChange);
          NodeAssert.equal(hubChange.hunkHeaders?.length, 4);
          NodeAssert.equal(hubChange.hunkHeadersTruncated, true);
          const binChange = check.changedInputs?.find((entry) => entry.path === "assets/blob.bin");
          NodeAssert.ok(binChange);
          NodeAssert.equal(binChange.hunkHeaders, undefined);
        }).pipe(Effect.provide(layer));
      }),
  );

  effectIt.live(
    "evaluateCommitChecksForPrompt degrades cleanly to null on timeout, error, or absent service",
    () =>
      Effect.gen(function* () {
        // Absent service -> null
        const absent = yield* evaluateCommitChecksForPrompt({
          repositoryRoot: repo,
          commit: "a".repeat(40),
        });
        NodeAssert.equal(absent, null);

        // Timed-out probe -> null without stalling
        const slowLayer = Layer.mock(VibeVerification)({
          evaluateCommitChecks: () => Effect.never,
        });
        const timedOut = yield* evaluateCommitChecksForPrompt(
          { repositoryRoot: repo, commit: "a".repeat(40) },
          15,
        ).pipe(Effect.provide(slowLayer));
        NodeAssert.equal(timedOut, null);

        // Failing probe -> null
        const failingLayer = Layer.mock(VibeVerification)({
          evaluateCommitChecks: () => Effect.die(new Error("boom")),
        });
        const failed = yield* evaluateCommitChecksForPrompt({
          repositoryRoot: repo,
          commit: "a".repeat(40),
        }).pipe(Effect.provide(failingLayer));
        NodeAssert.equal(failed, null);
      }),
  );
});

describe.skipIf(isWindows)("gates on a busy computer", () => {
  const CHECKS = 6;
  const control = (name: string) => NodePath.join(root, name);
  const lines = (name: string) =>
    NodeFS.existsSync(control(name))
      ? NodeFS.readFileSync(control(name), "utf8").split("\n").filter(Boolean).length
      : 0;

  /**
   * A repository whose required checks all passed at an earlier commit, read by
   * a stand-in git that logs its starts and every object asked for. Writing
   * `stall-after` makes it answer that many lines and then hang; writing `end`
   * makes it run that instead.
   */
  const busyRepo = async () => {
    runGit(repo, "init", "-q", "-b", "main");
    for (let index = 0; index < CHECKS; index++) {
      const file = (path: string, text: string) => {
        const absolute = NodePath.join(repo, `part${index}`, path);
        NodeFS.mkdirSync(NodePath.dirname(absolute), { recursive: true });
        NodeFS.writeFileSync(absolute, text);
      };
      file("lib/value.mjs", `export const value = ${index};\n`);
      file("check.mjs", 'import { value } from "./lib/value.mjs";\nprocess.exit(value < 0);\n');
    }
    runGit(repo, "add", "-A");
    runGit(repo, "commit", "-q", "-m", "checks");
    const first = runGit(repo, "rev-parse", "HEAD");
    runGit(repo, "commit", "-q", "--allow-empty", "-m", "nothing the checks read");
    const commit = runGit(repo, "rev-parse", "HEAD");

    const gitPath = control("git");
    NodeFS.writeFileSync(
      gitPath,
      [
        "#!/bin/sh",
        `echo start >> '${control("starts")}'`,
        `[ -f '${control("end")}' ] && . '${control("end")}'`,
        `case "$*" in *--batch-command*) ;; *) exec '${resolveGitBinary(repo)}' "$@" ;; esac`,
        `if [ -f '${control("stall-after")}' ]; then`,
        `  left=$(cat '${control("stall-after")}')`,
        '  while [ "$left" -gt 0 ] && read -r line; do',
        '    echo "$line"; left=$((left - 1))',
        `  done | '${resolveGitBinary(repo)}' "$@"`,
        `  : > '${control("stalled")}'`,
        "  exec sleep 600",
        "fi",
        `tee -a '${control("asked")}' | '${resolveGitBinary(repo)}' "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const tool = control("tool");
    NodeFS.writeFileSync(tool, "#!/bin/sh\n", { mode: 0o755 });
    const project: VerificationProject = {
      repositoryRoot: repo,
      codex: { path: "/opt/example/codex", sha256: hex("a") },
      git: { path: gitPath, sha256: sha256Hex(NodeFS.readFileSync(gitPath)) },
      commands: Array.from({ length: CHECKS }, (_, index) => ({
        id: `check-${index}`,
        argv: [tool, `part${index}/check.mjs`],
        watchPaths: [`part${index}`],
        timeoutSeconds: 60,
        resultFiles: [],
        required: true,
      })),
    };
    NodeFS.writeFileSync(
      NodePath.join(stateDir, VERIFICATION_CONFIG_FILE),
      encodeConfig({ version: 1, projects: [project] }),
    );
    const receipts: VerificationReceipt[] = [];
    for (const command of project.commands) {
      const { inputHash, inputScope } = await computeCommitInputHash(project, first, {
        commandHash: commandHash(project, command),
        toolSha256: sha256Hex(NodeFS.readFileSync(tool)),
        argv: command.argv,
        watchPaths: command.watchPaths!,
      });
      const receiptId = newReceiptId();
      const receipt = makePassingReceipt({
        receiptId,
        commit: first,
        commandId: command.id,
        commandHash: commandHash(project, command),
        inputHash,
        inputScope,
        artifacts: [storeArtifact(store, receiptId, "stdout.txt", Buffer.from("passed\n"))!],
      });
      saveReceipt(store, receipt);
      await recordLedgerEntry(store, makeLedgerEntry(receipt));
      receipts.push(receipt);
    }
    for (const name of ["starts", "asked"]) NodeFS.rmSync(control(name), { force: true });
    return { ask: runnerGateFor({ repositoryRoot: repo, commit }), commit, receipts };
  };

  /** Runs with a verification service of its own, which knows no hashes yet. */
  const freshService = <A, E>(effect: Effect.Effect<A, E, VibeVerification>) =>
    effect.pipe(
      Effect.provide(
        Layer.effect(VibeVerification, makeWith()).pipe(
          Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))),
          Layer.provide(Layer.succeed(VibeStore, VibeStore.of({} as never))),
        ),
      ),
    );

  effectIt.effect("a check cut short goes on from what it had worked out, and finishes", () =>
    Effect.gen(function* () {
      const { ask, receipts } = yield* Effect.promise(busyRepo);
      const expected = yield* freshService(ask);
      NodeAssert.deepEqual(expected.blockers, []);
      NodeAssert.deepEqual(
        [...expected.provenReceipts.keys()].toSorted(),
        receipts.map((receipt) => receipt.receiptId).toSorted(),
      );
      const wholeCheck = lines("asked");
      NodeFS.rmSync(control("asked"));
      yield* freshService(
        Effect.gen(function* () {
          NodeFS.writeFileSync(control("stall-after"), String(Math.floor(wholeCheck / 2)));
          const asking = yield* Effect.forkChild(Effect.flip(ask));
          yield* Effect.promise(() =>
            vi.waitFor(() => NodeAssert.ok(NodeFS.existsSync(control("stalled"))), 30_000),
          );
          yield* TestClock.adjust(RUNNER_GATE_TIMEOUT_MS);
          const unanswered = yield* Fiber.join(asking);
          NodeAssert.equal(unanswered._tag, "RunnerGateUnanswered");
          NodeAssert.equal(unanswered.input.repositoryRoot, repo);

          NodeFS.rmSync(control("stall-after"));
          NodeAssert.deepEqual(yield* ask, expected);
          const rest = lines("asked");
          NodeAssert.ok(rest > 0 && rest < wholeCheck, `${rest} of ${wholeCheck} reads repeated`);

          // With every hash known, only the receipts are read again.
          const starts = lines("starts");
          NodeAssert.deepEqual(yield* ask, expected);
          NodeAssert.equal(lines("starts"), starts);
        }),
      );
    }),
  );

  effectIt.effect("a warm check still refuses a removed receipt and a changed artifact", () =>
    Effect.gen(function* () {
      const { ask, commit, receipts } = yield* Effect.promise(busyRepo);
      yield* freshService(
        Effect.gen(function* () {
          NodeAssert.deepEqual((yield* ask).blockers, []);
          const [removed, changed] = receipts;
          NodeFS.rmSync(NodePath.join(store.receipts, `${removed!.receiptId}.json`));
          NodeFS.writeFileSync(
            NodePath.join(store.artifacts, changed!.receiptId, "stdout.txt"),
            "edited\n",
          );
          const answered = yield* ask;
          NodeAssert.deepEqual(
            answered.blockers,
            ["check-0", "check-1"].map(
              (id) =>
                `Required runner check ${id} has no passed receipt for ${commit.slice(0, 12)}`,
            ),
          );
          NodeAssert.equal(answered.provenReceipts.size, CHECKS - 2);
        }),
      );
    }),
  );

  effectIt.effect("a git the computer ended is no answer, and one that fails is a refusal", () =>
    Effect.gen(function* () {
      const { ask } = yield* Effect.promise(busyRepo);
      yield* freshService(
        Effect.gen(function* () {
          NodeFS.writeFileSync(control("end"), "kill -KILL $$\n");
          const unanswered = yield* Effect.flip(ask);
          NodeAssert.equal(unanswered._tag, "RunnerGateUnanswered");
          NodeAssert.equal(unanswered.timeoutMs, undefined);

          NodeFS.writeFileSync(control("end"), "exit 128\n");
          NodeAssert.equal((yield* ask).blockers.length, CHECKS);

          // Neither was remembered: the same check passes once git runs again.
          NodeFS.rmSync(control("end"));
          NodeAssert.deepEqual((yield* ask).blockers, []);
        }),
      );
    }),
  );
});
