// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../../config.ts";
import * as GitVcsDriverModule from "../GitVcsDriver.ts";
import { GitVcsDriver } from "../GitVcsDriver.ts";

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeDisposableRepoPair() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-sync-ref-"));
  const remoteDir = NodePath.join(root, "remote.git");
  const cloneA = NodePath.join(root, "clone-a");
  const cloneB = NodePath.join(root, "clone-b");

  NodeFS.mkdirSync(remoteDir);
  runGit(remoteDir, ["init", "--bare", "--initial-branch=main"]);
  runGit(root, ["clone", remoteDir, cloneA]);
  for (const dir of [cloneA]) {
    runGit(dir, ["config", "user.name", "Test User"]);
    runGit(dir, ["config", "user.email", "test@example.com"]);
  }
  NodeFS.writeFileSync(NodePath.join(cloneA, "README.md"), "initial\n", "utf8");
  runGit(cloneA, ["add", "README.md"]);
  runGit(cloneA, ["commit", "-m", "initial commit"]);
  runGit(cloneA, ["push", "-u", "origin", "main"]);

  runGit(root, ["clone", remoteDir, cloneB]);
  runGit(cloneB, ["config", "user.name", "Test User"]);
  runGit(cloneB, ["config", "user.email", "test@example.com"]);

  return {
    root,
    remoteDir,
    cloneA,
    cloneB,
    cleanup: () => {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-sync-divergence-test-",
});
const driverLayer = GitVcsDriverModule.layer.pipe(
  Layer.provide(ServerConfigLayer),
  Layer.provideMerge(NodeServices.layer),
);

describe("Sync ref divergence classification and safe recovery (disposable git repo)", () => {
  it.effect(
    "accurately classifies aligned, ahead-only, behind-only, diverged, and gone-upstream states and verifies safe recovery preserving local edits",
    () =>
      Effect.gen(function* () {
        const repo = makeDisposableRepoPair();
        try {
          const driver = yield* GitVcsDriver;

          // 1. Aligned (0 ahead, 0 behind)
          const aligned = yield* driver.statusDetailsLocal(repo.cloneA);
          assert.equal(aligned.branch, "main");
          assert.equal(aligned.upstreamRef, "origin/main");
          assert.equal(aligned.hasUpstream, true);
          assert.equal(aligned.aheadCount, 0);
          assert.equal(aligned.behindCount, 0);
          assert.equal(aligned.hasWorkingTreeChanges, false);

          // 2. Ahead-only (1 ahead, 0 behind)
          NodeFS.writeFileSync(NodePath.join(repo.cloneA, "local-a.txt"), "from A\n", "utf8");
          runGit(repo.cloneA, ["add", "local-a.txt"]);
          runGit(repo.cloneA, ["commit", "-m", "local commit on A"]);
          const ahead = yield* driver.statusDetailsLocal(repo.cloneA);
          assert.equal(ahead.hasUpstream, true);
          assert.equal(ahead.aheadCount, 1);
          assert.equal(ahead.behindCount, 0);

          // 3. Behind-only on cloneB after cloneA pushes (0 ahead, 1 behind)
          runGit(repo.cloneA, ["push"]);
          runGit(repo.cloneB, ["fetch", "origin"]);
          const behind = yield* driver.statusDetailsLocal(repo.cloneB);
          assert.equal(behind.hasUpstream, true);
          assert.equal(behind.upstreamRef, "origin/main");
          assert.equal(behind.aheadCount, 0);
          assert.equal(behind.behindCount, 1);

          // 4. Diverged on cloneB (1 local commit + 1 remote commit) with uncommitted local edits
          NodeFS.writeFileSync(NodePath.join(repo.cloneB, "local-b.txt"), "from B\n", "utf8");
          runGit(repo.cloneB, ["add", "local-b.txt"]);
          runGit(repo.cloneB, ["commit", "-m", "local commit on B"]);
          const localDraftContent = "uncommitted local work on B\nline 2\n";
          NodeFS.writeFileSync(NodePath.join(repo.cloneB, "draft.txt"), localDraftContent, "utf8");

          const diverged = yield* driver.statusDetailsLocal(repo.cloneB);
          assert.equal(diverged.hasUpstream, true);
          assert.equal(diverged.upstreamRef, "origin/main");
          assert.equal(diverged.aheadCount, 1);
          assert.equal(diverged.behindCount, 1);
          assert.equal(diverged.hasWorkingTreeChanges, true);

          // 5. Safe recovery (preserve local edits via stash -> merge origin/main -> stash pop)
          runGit(repo.cloneB, ["stash", "push", "-u", "-m", "pre-sync-backup"]);
          runGit(repo.cloneB, ["merge", "--no-edit", "origin/main"]);
          runGit(repo.cloneB, ["stash", "pop"]);

          assert.equal(
            NodeFS.readFileSync(NodePath.join(repo.cloneB, "draft.txt"), "utf8"),
            localDraftContent,
          );
          const recovered = yield* driver.statusDetailsLocal(repo.cloneB);
          assert.equal(recovered.hasUpstream, true);
          assert.equal(recovered.aheadCount, 2);
          assert.equal(recovered.behindCount, 0);
          assert.equal(recovered.hasWorkingTreeChanges, true);

          // 6. Gone / pruned upstream tracking ref is NOT misclassified as up to date
          runGit(repo.cloneA, ["checkout", "-b", "feat/gone-test"]);
          NodeFS.writeFileSync(NodePath.join(repo.cloneA, "gone.txt"), "gone\n", "utf8");
          runGit(repo.cloneA, ["add", "gone.txt"]);
          runGit(repo.cloneA, ["commit", "-m", "gone branch commit"]);
          runGit(repo.cloneA, ["push", "-u", "origin", "feat/gone-test"]);
          runGit(repo.remoteDir, ["branch", "-D", "feat/gone-test"]);
          runGit(repo.cloneA, ["fetch", "--prune", "origin"]);

          const goneLocal = yield* driver.statusDetailsLocal(repo.cloneA);
          assert.equal(goneLocal.hasUpstream, false);
          assert.equal(goneLocal.upstreamRef, null);
          const goneRemote = yield* driver.statusDetailsRemote(repo.cloneA, {
            refreshUpstream: false,
          });
          assert.equal(goneRemote.hasUpstream, false);
          assert.equal(goneRemote.upstreamRef, null);
        } finally {
          repo.cleanup();
        }
      }).pipe(Effect.provide(driverLayer)),
  );

  it.effect(
    "reproduces a conflict during rebase recovery and verifies clean abort leaves HEAD and edits intact",
    () =>
      Effect.gen(function* () {
        const repo = makeDisposableRepoPair();
        try {
          const driver = yield* GitVcsDriver;

          // Conflicting edits to README.md on both sides.
          NodeFS.writeFileSync(
            NodePath.join(repo.cloneA, "README.md"),
            "upstream change\n",
            "utf8",
          );
          runGit(repo.cloneA, ["add", "README.md"]);
          runGit(repo.cloneA, ["commit", "-m", "upstream edit"]);
          runGit(repo.cloneA, ["push"]);

          NodeFS.writeFileSync(NodePath.join(repo.cloneB, "README.md"), "local change\n", "utf8");
          runGit(repo.cloneB, ["add", "README.md"]);
          runGit(repo.cloneB, ["commit", "-m", "local edit"]);
          runGit(repo.cloneB, ["fetch", "origin"]);

          const headBefore = runGit(repo.cloneB, ["rev-parse", "HEAD"]);
          const before = yield* driver.statusDetailsLocal(repo.cloneB);
          assert.equal(before.aheadCount, 1);
          assert.equal(before.behindCount, 1);

          let rebaseFailed = false;
          try {
            runGit(repo.cloneB, ["rebase", "origin/main"]);
          } catch {
            rebaseFailed = true;
          }
          assert.equal(rebaseFailed, true);

          // Safe abort restores exact HEAD and file contents.
          runGit(repo.cloneB, ["rebase", "--abort"]);
          assert.equal(runGit(repo.cloneB, ["rev-parse", "HEAD"]), headBefore);
          assert.equal(
            NodeFS.readFileSync(NodePath.join(repo.cloneB, "README.md"), "utf8"),
            "local change\n",
          );
        } finally {
          repo.cleanup();
        }
      }).pipe(Effect.provide(driverLayer)),
  );
});
