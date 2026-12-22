// @effect-diagnostics nodeBuiltinImport:off globalDate:off preferSchemaOverJson:off - Runs VibeVerification end to end against a throwaway Git repository.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ServerConfig } from "../../config.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VibeStore } from "../../persistence/Services/VibeStore.ts";
import { VERIFICATION_CONFIG_FILE, type VerificationProject } from "./config.ts";
import { sha256Hex } from "./files.ts";
import {
  assertSandboxPassedOrDiagnose,
  expectedSandboxContainment,
  nodeReadRoots,
  resolveGitBinary,
  runGit,
} from "./integration.test-fixture.ts";
import { VibeVerification, VibeVerificationLive, makeWith } from "./VibeVerification.ts";

const codex = process.env.T3_TEST_CODEX_BINARY;

it.effect(
  "runs a reviewer check with no settings file under Full access and proves the exact commit",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.homedir(), ".solla-vibe-verify-test-"));
      const prevSecret = process.env.T3CODE_TEST_VERIFY_SECRET;
      process.env.T3CODE_TEST_VERIFY_SECRET = "must-not-leak-to-reviewer-check";
      try {
        const repo = NodePath.join(root, "repo");
        const builderWt = NodePath.join(root, "builder-wt");
        const baseDir = NodePath.join(root, ".solla-code");
        const stateDir = NodePath.join(baseDir, "userdata");
        NodeFS.mkdirSync(repo, { recursive: true });
        NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

        runGit(repo, "init", "-q", "-b", "main");
        NodeFS.writeFileSync(NodePath.join(repo, "value.txt"), "base\n");
        runGit(repo, "add", "-A");
        runGit(repo, "commit", "-q", "-m", "base");
        const baseCommit = runGit(repo, "rev-parse", "HEAD");

        runGit(repo, "worktree", "add", "-q", "-b", "vibe/demo-item", builderWt, "main");
        NodeFS.writeFileSync(NodePath.join(builderWt, "value.txt"), "reviewed-commit\n");
        NodeFS.writeFileSync(
          NodePath.join(builderWt, "verify.mjs"),
          [
            'import fs from "node:fs";',
            'if (fs.readFileSync("value.txt", "utf8").trim() !== "reviewed-commit") process.exit(2);',
            'if (fs.existsSync("uncommitted.txt")) process.exit(3);',
            "if (process.env.T3CODE_TEST_VERIFY_SECRET) process.exit(4);",
            'console.log("verified-exact-commit");',
          ].join("\n"),
        );
        runGit(builderWt, "add", "-A");
        runGit(builderWt, "commit", "-q", "-m", "reviewed change");
        const reviewedCommit = runGit(builderWt, "rev-parse", "HEAD");
        // Dirty Builder worktree file must not be visible when verifying the exact reviewed commit.
        NodeFS.writeFileSync(NodePath.join(builderWt, "uncommitted.txt"), "dirty\n");

        // Deliberately no vibe-verification.json in stateDir.
        NodeAssert.equal(
          NodeFS.existsSync(NodePath.join(stateDir, VERIFICATION_CONFIG_FILE)),
          false,
        );

        const review = {
          reviewId: "r-int-adhoc",
          itemId: "i-int-adhoc",
          status: "running",
          reviewedCommit,
        };
        const item = {
          itemId: "i-int-adhoc",
          activeReviewId: "r-int-adhoc",
          repositoryRoot: repo,
          worktreePath: builderWt,
          workerThreadId: "vibe-item:i-int-adhoc:builder",
        };
        let runtimeMode: "full-access" | "approval-required" = "full-access";
        const layer = VibeVerificationLive.pipe(
          Layer.provide(
            Layer.succeed(ServerConfig, ServerConfig.of({ stateDir, baseDir } as never)),
          ),
          Layer.provide(
            Layer.succeed(
              VibeStore,
              VibeStore.of({
                getReviewByThread: () => Effect.succeed(Option.some(review)),
                getItem: () => Effect.succeed(Option.some(item)),
                getBoard: () => Effect.succeed(Option.none()),
              } as never),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              ProjectionSnapshotQuery,
              ProjectionSnapshotQuery.of({
                getThreadShellById: () => Effect.succeed(Option.some({ runtimeMode } as never)),
              } as never),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const verification = yield* VibeVerification;
          const listed = yield* verification.list("vibe-review:i-int-adhoc" as never);
          NodeAssert.equal(listed.enabled, true);
          NodeAssert.equal(listed.adHocSupported, true);
          NodeAssert.equal(listed.commit, reviewedCommit);

          const outcome = yield* verification.runAdHoc("vibe-review:i-int-adhoc" as never, {
            argv: [NodeFS.realpathSync.native(process.execPath), "verify.mjs"],
            criteria: ["C1"],
            waitSeconds: 60,
          });
          NodeAssert.equal(outcome.reused, false);
          NodeAssert.equal(outcome.receipt.status, "passed", outcome.receipt.reason);
          NodeAssert.equal(outcome.receipt.provesCommit, true);
          NodeAssert.match(outcome.receipt.stdoutTail ?? "", /verified-exact-commit/u);

          const detail = yield* verification.get(
            "vibe-review:i-int-adhoc" as never,
            outcome.receipt.receiptId,
          );
          NodeAssert.equal(detail.provesCommit, true);
          NodeAssert.equal(detail.receipt.commit, reviewedCommit);
          NodeAssert.equal(detail.receipt.status, "passed");

          const gateReviewed = yield* verification.gate({
            repositoryRoot: repo,
            worktreePath: builderWt,
            commit: reviewedCommit,
          });
          NodeAssert.equal(gateReviewed.available, true);
          NodeAssert.deepEqual(gateReviewed.blockers, []);
          NodeAssert.equal(gateReviewed.provenReceipts.has(outcome.receipt.receiptId), true);
          NodeAssert.deepEqual(
            gateReviewed.provenReceipts.get(outcome.receipt.receiptId)?.criteria,
            ["C1"],
          );

          const gateBase = yield* verification.gate({
            repositoryRoot: repo,
            worktreePath: builderWt,
            commit: baseCommit,
          });
          NodeAssert.equal(gateBase.provenReceipts.has(outcome.receipt.receiptId), false);

          runtimeMode = "approval-required";
          const denied = yield* Effect.flip(
            verification.runAdHoc("vibe-review:i-int-adhoc" as never, {
              argv: [NodeFS.realpathSync.native(process.execPath), "verify.mjs"],
              criteria: ["C1"],
            }),
          );
          NodeAssert.match(denied.detail, /Full access/iu);
        }).pipe(Effect.provide(layer));
      } finally {
        if (prevSecret === undefined) delete process.env.T3CODE_TEST_VERIFY_SECRET;
        else process.env.T3CODE_TEST_VERIFY_SECRET = prevSecret;
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  120_000,
);

it.effect.skipIf(!codex)(
  "runs an owner-configured real-sandbox check via VibeVerification and proves the exact commit",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.homedir(), ".solla-vibe-sandbox-test-"));
      try {
        const repo = NodePath.join(root, "repo");
        const baseDir = NodePath.join(root, ".solla-code");
        const stateDir = NodePath.join(baseDir, "userdata");
        NodeFS.mkdirSync(repo, { recursive: true });
        NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

        runGit(repo, "init", "-q", "-b", "main");
        NodeFS.writeFileSync(NodePath.join(repo, "marker.txt"), "exact-commit-value\n");
        NodeFS.writeFileSync(
          NodePath.join(repo, "check.mjs"),
          [
            'import fs from "node:fs";',
            'const text = fs.readFileSync("marker.txt", "utf8").trim();',
            'if (text !== "exact-commit-value") process.exit(2);',
            'fs.writeFileSync(process.argv[2], "proved:" + text + "\\n");',
          ].join("\n"),
        );
        runGit(repo, "add", "-A");
        runGit(repo, "commit", "-q", "-m", "exact commit");
        const reviewedCommit = runGit(repo, "rev-parse", "HEAD");

        const binary = NodeFS.realpathSync.native(codex!);
        const gitPath = resolveGitBinary(repo);
        const nodeBinary = NodeFS.realpathSync.native(process.execPath);
        const project: VerificationProject = {
          repositoryRoot: repo,
          codex: { path: binary, sha256: sha256Hex(NodeFS.readFileSync(binary)) },
          git: { path: gitPath, sha256: sha256Hex(NodeFS.readFileSync(gitPath)) },
          readRoots: nodeReadRoots(nodeBinary, root),
          limits: { diskReserveBytes: 1, memoryReserveBytes: 0 },
          commands: [
            {
              id: "verify-commit",
              argv: [nodeBinary, "check.mjs", "{output}/proof.txt"],
              timeoutSeconds: 60,
              resultFiles: ["proof.txt"],
              captureStdout: true,
              required: true,
            },
          ],
        };
        NodeFS.writeFileSync(
          NodePath.join(stateDir, VERIFICATION_CONFIG_FILE),
          JSON.stringify({ version: 1, projects: [project] }, null, 2),
        );

        const review = {
          reviewId: "r-int-sandbox",
          itemId: "i-int-sandbox",
          status: "running",
          reviewedCommit,
        };
        const item = {
          itemId: "i-int-sandbox",
          activeReviewId: "r-int-sandbox",
          repositoryRoot: repo,
        };
        let resolveSettled!: () => void;
        const settled = new Promise<void>((resolve) => {
          resolveSettled = resolve;
        });
        const layer = Layer.effect(
          VibeVerification,
          makeWith({ onSettled: () => resolveSettled() }),
        ).pipe(
          Layer.provide(
            Layer.succeed(ServerConfig, ServerConfig.of({ stateDir, baseDir } as never)),
          ),
          Layer.provide(
            Layer.succeed(
              VibeStore,
              VibeStore.of({
                getReviewByThread: () => Effect.succeed(Option.some(review)),
                getItem: () => Effect.succeed(Option.some(item)),
                getBoard: () => Effect.succeed(Option.none()),
              } as never),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const verification = yield* VibeVerification;
          const beforeGate = yield* verification.gate({
            repositoryRoot: repo,
            commit: reviewedCommit,
          });
          NodeAssert.equal(beforeGate.available, true);
          NodeAssert.equal(beforeGate.blockers.length, 1);

          const started = yield* verification.run(
            "vibe-review:i-int-sandbox" as never,
            "verify-commit",
          );
          NodeAssert.equal(started.reused, false);
          yield* Effect.promise(() => settled);

          const detail = yield* verification.get(
            "vibe-review:i-int-sandbox" as never,
            started.receipt.receiptId,
          );
          assertSandboxPassedOrDiagnose(detail.receipt, binary, root);
          NodeAssert.equal(detail.provesCommit, true);
          NodeAssert.equal(detail.receipt.adapter.containment, expectedSandboxContainment());
          NodeAssert.equal(
            detail.artifacts.find((entry) => entry.name === "proof.txt")?.text?.trim(),
            "proved:exact-commit-value",
          );

          const afterGate = yield* verification.gate({
            repositoryRoot: repo,
            commit: reviewedCommit,
          });
          NodeAssert.deepEqual(afterGate.blockers, []);
          NodeAssert.equal(afterGate.provenReceipts.has(started.receipt.receiptId), true);
        }).pipe(Effect.provide(layer));
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  120_000,
);
