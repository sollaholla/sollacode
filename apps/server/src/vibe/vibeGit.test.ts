// @effect-diagnostics nodeBuiltinImport:off - Builds throwaway git repositories in a temp directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  cleanUpVibeItem,
  detectVibeWorkspace,
  fastForwardTargetToWorktree,
  inspectVibeItemChanges,
  isCleanZeroDriftReviewedWorktree,
  itemWorkingDirectory,
  landVibeItem,
  parseWorktreeList,
  vibeBranchName,
  workspaceFingerprint,
  type VibeGitRunner,
} from "./vibeGit.ts";
import { makeVibeGitRunner } from "./vibeGitRunner.ts";

// Real git against a throwaway repository: these paths only ever touch the
// temp directory each test creates.
const runGit = (cwd: string, args: ReadonlyArray<string>) => {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  return { exitCode: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

const addWorktree = (input: { cwd: string; baseBranch: string; branch: string }) => {
  const path = NodePath.join(
    NodePath.dirname(input.cwd),
    `wt-${input.branch.replace(/\//gu, "-")}`,
  );
  const result = runGit(input.cwd, [
    "worktree",
    "add",
    "-b",
    input.branch,
    "--",
    path,
    input.baseBranch,
  ]);
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return path;
};

const runner: VibeGitRunner = {
  run: (cwd, args) => Effect.sync(() => runGit(cwd, args)),
  createWorktree: (input) => Effect.sync(() => addWorktree(input)),
};

let scratch: string;
let repo: string;

const git = (cwd: string, ...args: Array<string>) => {
  const result = runGit(cwd, args);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};
const write = (dir: string, file: string, text: string) =>
  NodeFS.writeFileSync(NodePath.join(dir, file), text);
const read = (dir: string, file: string) => NodeFS.readFileSync(NodePath.join(dir, file), "utf8");

const initRepo = () => {
  NodeFS.mkdirSync(repo);
  git(repo, "init", "--initial-branch=main");
  git(repo, "config", "user.name", "Test Author");
  git(repo, "config", "user.email", "work@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  write(repo, "app.txt", "line one\nline two\n");
  git(repo, "add", "--all");
  git(repo, "commit", "--message", "initial");
};

const makeItemWorktree = () =>
  addWorktree({ cwd: repo, baseBranch: "main", branch: "vibe/item-1" });

beforeEach(() => {
  scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-git-"));
  repo = NodePath.join(scratch, "repo");
});

afterEach(() => {
  NodeFS.rmSync(scratch, { recursive: true, force: true });
});

describe("detectVibeWorkspace", () => {
  it.effect("falls back to the project folder outside git", () =>
    Effect.gen(function* () {
      NodeFS.mkdirSync(repo);
      const detected = yield* detectVibeWorkspace(runner, repo);
      expect(detected.kind).toBe("folder");
    }),
  );

  it.effect("falls back to the project folder in a repository with no commits", () =>
    Effect.gen(function* () {
      NodeFS.mkdirSync(repo);
      git(repo, "init", "--initial-branch=main");
      const detected = yield* detectVibeWorkspace(runner, repo);
      expect(detected).toMatchObject({ kind: "folder" });
    }),
  );

  it.effect("uses worktrees on a branch and finds the repository top", () =>
    Effect.gen(function* () {
      initRepo();
      NodeFS.mkdirSync(NodePath.join(repo, "web"));
      const detected = yield* detectVibeWorkspace(runner, NodePath.join(repo, "web"));
      expect(detected).toMatchObject({ kind: "worktree", baseBranch: "main" });
      if (detected.kind !== "worktree") return;
      expect(NodeFS.realpathSync(detected.repositoryRoot)).toBe(NodeFS.realpathSync(repo));
    }),
  );
});

describe("landVibeItem", () => {
  it.effect("fast-forwards the checked-out base branch to the item's commits", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(worktree, "feature.txt", "new feature\n");
      git(worktree, "add", "--all");
      git(worktree, "commit", "--message", "feature");

      const result = yield* landVibeItem(runner, {
        root: repo,
        worktree,
        baseBranch: "main",
        title: "Add feature",
      });

      expect(result.kind).toBe("landed");
      expect(read(repo, "feature.txt")).toBe("new feature\n");
      expect(git(repo, "rev-parse", "main")).toBe(git(worktree, "rev-parse", "HEAD"));
    }),
  );

  it.effect("commits work the agent left uncommitted before landing it", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(worktree, "notes.txt", "uncommitted\n");

      const result = yield* landVibeItem(runner, {
        root: repo,
        worktree,
        baseBranch: "main",
        title: "Write notes",
      });

      expect(result.kind).toBe("landed");
      expect(read(repo, "notes.txt")).toBe("uncommitted\n");
      expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("vibe: Write notes");
    }),
  );

  it.effect("merges a base branch that moved on without conflict", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(worktree, "feature.txt", "feature\n");
      git(worktree, "add", "--all");
      git(worktree, "commit", "--message", "feature");
      write(repo, "other.txt", "someone else\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "other work");

      const result = yield* landVibeItem(runner, {
        root: repo,
        worktree,
        baseBranch: "main",
        title: "Feature",
      });

      expect(result.kind).toBe("landed");
      expect(read(repo, "feature.txt")).toBe("feature\n");
      expect(read(repo, "other.txt")).toBe("someone else\n");
    }),
  );

  it.effect("reports a conflict and leaves both branches exactly as they were", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(worktree, "app.txt", "item change\nline two\n");
      git(worktree, "commit", "--all", "--message", "item edit");
      write(repo, "app.txt", "base change\nline two\n");
      git(repo, "commit", "--all", "--message", "base edit");
      const itemHead = git(worktree, "rev-parse", "HEAD");
      const baseHead = git(repo, "rev-parse", "main");

      const result = yield* landVibeItem(runner, {
        root: repo,
        worktree,
        baseBranch: "main",
        title: "Conflicting",
      });

      expect(result).toEqual({ kind: "conflict", files: ["app.txt"] });
      expect(git(worktree, "rev-parse", "HEAD")).toBe(itemHead);
      expect(git(repo, "rev-parse", "main")).toBe(baseHead);
      expect(git(worktree, "status", "--porcelain")).toBe("");
      expect(read(worktree, "app.txt")).toBe("item change\nline two\n");
    }),
  );

  it.effect("refuses to overwrite the person's uncommitted changes in the base checkout", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(worktree, "app.txt", "item change\nline two\n");
      git(worktree, "commit", "--all", "--message", "item edit");
      write(repo, "app.txt", "person's unsaved edit\nline two\n");
      const baseHead = git(repo, "rev-parse", "main");

      const result = yield* landVibeItem(runner, {
        root: repo,
        worktree,
        baseBranch: "main",
        title: "Item",
      });

      expect(result.kind).toBe("blocked");
      expect(read(repo, "app.txt")).toBe("person's unsaved edit\nline two\n");
      expect(git(repo, "rev-parse", "main")).toBe(baseHead);
    }),
  );

  it.effect(
    "reports target-moved when a checked-out target branch diverges before fast-forward",
    () =>
      Effect.gen(function* () {
        initRepo();
        const worktree = makeItemWorktree();
        write(worktree, "feature.txt", "feature\n");
        git(worktree, "add", "--all");
        git(worktree, "commit", "--message", "feature");

        // Advance checked-out main after the worktree branched.
        write(repo, "other.txt", "main moved\n");
        git(repo, "add", "--all");
        git(repo, "commit", "--message", "advance main");

        const result = yield* fastForwardTargetToWorktree(runner, {
          root: repo,
          worktree,
          targetBranch: "main",
        });

        expect(result.kind).toBe("target-moved");
        if (result.kind === "target-moved") {
          expect(result.detail).not.toContain("hint:");
        }
      }),
  );

  it.effect(
    "reports target-moved when an unchecked-out target branch diverges before fast-forward",
    () =>
      Effect.gen(function* () {
        initRepo();
        git(repo, "switch", "--create", "elsewhere");
        const worktree = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/item-diverge",
        });
        write(worktree, "feature.txt", "feature\n");
        git(worktree, "add", "--all");
        git(worktree, "commit", "--message", "feature");

        // Advance main while another branch is checked out in repo.
        const otherWorktree = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/other-advance",
        });
        write(otherWorktree, "other.txt", "other\n");
        git(otherWorktree, "add", "--all");
        git(otherWorktree, "commit", "--message", "other");
        const otherHead = git(otherWorktree, "rev-parse", "HEAD");
        git(repo, "update-ref", "refs/heads/main", otherHead);

        const result = yield* fastForwardTargetToWorktree(runner, {
          root: repo,
          worktree,
          targetBranch: "main",
        });

        expect(result.kind).toBe("target-moved");
      }),
  );

  it.effect("strips git hint noise from blocked merge errors", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(worktree, "feature.txt", "feature\n");
      git(worktree, "add", "--all");
      git(worktree, "commit", "--message", "feature");

      const hintyRunner: VibeGitRunner = {
        run: (cwd, args) =>
          Effect.sync(() => {
            if (args.includes("merge") && args.includes("--ff-only")) {
              return {
                exitCode: 128,
                stdout: "",
                stderr: [
                  "hint: Diverging branches can't be fast-forwarded, you need to either:",
                  "hint: ",
                  "hint: \tgit merge --no-ff",
                  'hint: Disable this message with "git config set advice.diverging false"',
                  "fatal: Not possible to fast-forward, aborting.",
                ].join("\n"),
              };
            }
            return runGit(cwd, args);
          }),
        createWorktree: runner.createWorktree,
      };

      const result = yield* fastForwardTargetToWorktree(hintyRunner, {
        root: repo,
        worktree,
        targetBranch: "main",
      });

      expect(result.kind).toBe("blocked");
      if (result.kind === "blocked") {
        expect(result.detail).not.toContain("hint:");
        expect(result.detail).toContain("fatal: Not possible to fast-forward, aborting.");
      }
    }),
  );

  it.effect("moves a base branch nobody has checked out with a compare-and-swap", () =>
    Effect.gen(function* () {
      initRepo();
      git(repo, "switch", "--create", "elsewhere");
      const worktree = addWorktree({ cwd: repo, baseBranch: "main", branch: "vibe/item-2" });
      write(worktree, "feature.txt", "feature\n");
      git(worktree, "add", "--all");
      git(worktree, "commit", "--message", "feature");

      const result = yield* landVibeItem(runner, {
        root: repo,
        worktree,
        baseBranch: "main",
        title: "Feature",
      });

      expect(result.kind).toBe("landed");
      expect(git(repo, "rev-parse", "main")).toBe(git(worktree, "rev-parse", "HEAD"));
      expect(git(repo, "branch", "--show-current")).toBe("elsewhere");
    }),
  );
});

describe("workspaceFingerprint", () => {
  it.effect("changes when a file changes and ignores ignored files", () =>
    Effect.gen(function* () {
      initRepo();
      write(repo, ".gitignore", "coverage/\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "ignore");
      const before = yield* workspaceFingerprint(runner, repo);
      NodeFS.mkdirSync(NodePath.join(repo, "coverage"));
      write(repo, "coverage/report.txt", "generated\n");
      expect(yield* workspaceFingerprint(runner, repo)).toBe(before);
      write(repo, "app.txt", "edited\n");
      const edited = yield* workspaceFingerprint(runner, repo);
      expect(edited).not.toBe(before);
      write(repo, "app.txt", "edited again\n");
      expect(yield* workspaceFingerprint(runner, repo)).not.toBe(edited);
    }),
  );
});

describe("cleanUpVibeItem", () => {
  it.effect("removes a landed item's worktree and branch", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(worktree, "feature.txt", "feature\n");
      git(worktree, "add", "--all");
      git(worktree, "commit", "--message", "feature");
      yield* landVibeItem(runner, { root: repo, worktree, baseBranch: "main", title: "F" });

      const notes = yield* cleanUpVibeItem(runner, { root: repo, worktree, branch: "vibe/item-1" });

      expect(notes).toEqual([]);
      expect(NodeFS.existsSync(worktree)).toBe(false);
      expect(git(repo, "branch", "--list", "vibe/item-1")).toBe("");
    }),
  );

  it.effect("keeps a worktree that still holds files", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(worktree, "stray.txt", "not committed\n");

      const notes = yield* cleanUpVibeItem(runner, { root: repo, worktree, branch: "vibe/item-1" });

      expect(notes).toHaveLength(1);
      expect(read(worktree, "stray.txt")).toBe("not committed\n");
    }),
  );
});

describe("inspectVibeItemChanges", () => {
  it.effect("reports commits, changed files, diff, and detects clean vs conflicting merge", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(worktree, "app.txt", "line 1\nfrom-branch\n");
      git(worktree, "add", "--all");
      git(worktree, "commit", "--message", "branch change");

      const clean = yield* inspectVibeItemChanges(runner, { worktree, baseBranch: "main" });
      expect(clean.commits).toHaveLength(1);
      expect(clean.commits[0]?.subject).toBe("branch change");
      expect(clean.files).toHaveLength(1);
      expect(clean.files[0]?.path).toBe("app.txt");
      expect(clean.totalAdditions).toBeGreaterThanOrEqual(1);
      expect(clean.mergeStatus).toBe("clean");
      expect(clean.diff).toContain("+from-branch");

      // Advance main on the same line -> read-only merge-tree detects conflict without touching worktree.
      write(repo, "app.txt", "line 1\nfrom-main\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "main conflict");

      const conflicted = yield* inspectVibeItemChanges(runner, { worktree, baseBranch: "main" });
      expect(conflicted.mergeStatus).toBe("conflict");
      expect(conflicted.conflictFiles).toContain("app.txt");
      expect(git(worktree, "status", "--porcelain=v1")).toBe("");
    }),
  );

  it.effect(
    "truncates diffs exceeding 240 KB cleanly via makeVibeGitRunner instead of failing preview",
    () =>
      Effect.gen(function* () {
        initRepo();
        const worktree = makeItemWorktree();
        // > 260 KB unified diff exceeds the 240,000-byte preview cap.
        const largeBody = Array.from(
          { length: 4_000 },
          (_, index) => `line-${String(index).padStart(4, "0")}-${"x".repeat(60)}`,
        ).join("\n");
        write(worktree, "large.txt", `${largeBody}\n`);
        git(worktree, "add", "--all");
        git(worktree, "commit", "--message", "add large generated file");

        const driver = yield* GitVcsDriver.GitVcsDriver;
        const productionRunner = makeVibeGitRunner(driver);
        const inspected = yield* inspectVibeItemChanges(productionRunner, {
          worktree,
          baseBranch: "main",
        });

        expect(inspected.commits).toHaveLength(1);
        expect(inspected.commits[0]?.subject).toBe("add large generated file");
        expect(inspected.files).toEqual([
          expect.objectContaining({
            path: "large.txt",
            status: "added",
            additions: 4_000,
            deletions: 0,
          }),
        ]);
        expect(inspected.totalAdditions).toBe(4_000);
        expect(inspected.totalDeletions).toBe(0);
        expect(inspected.mergeStatus).toBe("clean");
        expect(inspected.diffTruncated).toBe(true);
        expect(inspected.diff.length).toBeGreaterThan(0);
        expect(inspected.diff.length).toBeLessThanOrEqual(120_000);
      }).pipe(
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "vibe-git-preview-test-" }),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect(
    "detects clean zero-drift reviewed worktrees and rejects drifted, dirty, or changed heads",
    () =>
      Effect.gen(function* () {
        initRepo();
        const worktree = makeItemWorktree();
        write(worktree, "feature.txt", "ready\n");
        git(worktree, "add", "--all");
        git(worktree, "commit", "--message", "feature commit");
        const reviewedCommit = git(worktree, "rev-parse", "HEAD");

        // Exact clean reviewed commit with no target drift -> true
        expect(
          yield* isCleanZeroDriftReviewedWorktree(runner, {
            root: repo,
            worktree,
            targetBranch: "main",
            reviewedCommit,
          }),
        ).toBe(true);

        // Uncommitted file in worktree -> false
        write(worktree, "untracked.txt", "dirty\n");
        expect(
          yield* isCleanZeroDriftReviewedWorktree(runner, {
            root: repo,
            worktree,
            targetBranch: "main",
            reviewedCommit,
          }),
        ).toBe(false);
        NodeFS.rmSync(NodePath.join(worktree, "untracked.txt"));

        // Mismatched HEAD commit -> false
        write(worktree, "feature.txt", "ready-v2\n");
        git(worktree, "add", "--all");
        git(worktree, "commit", "--message", "post-review commit");
        expect(
          yield* isCleanZeroDriftReviewedWorktree(runner, {
            root: repo,
            worktree,
            targetBranch: "main",
            reviewedCommit,
          }),
        ).toBe(false);
        const latestHead = git(worktree, "rev-parse", "HEAD");
        expect(
          yield* isCleanZeroDriftReviewedWorktree(runner, {
            root: repo,
            worktree,
            targetBranch: "main",
            reviewedCommit: latestHead,
          }),
        ).toBe(true);

        // Target branch moves ahead -> false
        write(repo, "other.txt", "concurrent main commit\n");
        git(repo, "add", "--all");
        git(repo, "commit", "--message", "main advanced");
        expect(
          yield* isCleanZeroDriftReviewedWorktree(runner, {
            root: repo,
            worktree,
            targetBranch: "main",
            reviewedCommit: latestHead,
          }),
        ).toBe(false);

        // fastForwardTargetToWorktree refuses when expectedHead does not match worktree HEAD
        const staleFastForward = yield* fastForwardTargetToWorktree(runner, {
          root: repo,
          worktree,
          targetBranch: "main",
          expectedHead: reviewedCommit,
        });
        expect(staleFastForward.kind).toBe("target-moved");
      }),
  );

  it.effect("marks diffTruncated when stdoutTruncated is reported for shorter UTF-8 output", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(worktree, "app.txt", "line one\nupdated\n");
      git(worktree, "add", "--all");
      git(worktree, "commit", "--message", "update app");

      let sawAllowTruncation = false;
      const truncatingRunner: VibeGitRunner = {
        run: (cwd, args, options) =>
          Effect.sync(() => {
            const result = runGit(cwd, args);
            if (args[0] === "diff" && args.includes("--no-color")) {
              sawAllowTruncation = options?.allowTruncation === true;
              return { ...result, stdoutTruncated: true };
            }
            return result;
          }),
        createWorktree: runner.createWorktree,
      };

      const inspected = yield* inspectVibeItemChanges(truncatingRunner, {
        worktree,
        baseBranch: "main",
      });
      expect(sawAllowTruncation).toBe(true);
      expect(inspected.diffTruncated).toBe(true);
      expect(inspected.files).toHaveLength(1);
    }),
  );
});

describe("helpers", () => {
  it("makes safe branch names from any title", () => {
    expect(vibeBranchName("Fix the login page!", "4F2A9c1e-77")).toBe(
      "vibe/fix-the-login-page-4f2a9c1e",
    );
    expect(vibeBranchName("..--@{}", "abc")).toBe("vibe/abc");
    expect(vibeBranchName("", "")).toBe("vibe/item");
  });

  it("parses git worktree list output", () => {
    expect(
      parseWorktreeList(
        "worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /wt\nHEAD def\ndetached\n",
      ),
    ).toEqual([
      { path: "/repo", branch: "refs/heads/main" },
      { path: "/wt", branch: null },
    ]);
  });

  it("places the item's chat at the project's spot inside the worktree", () => {
    expect(
      itemWorkingDirectory({ projectRoot: "/r/web", repositoryRoot: "/r", worktree: "/w/item" }),
    ).toBe("/w/item/web");
    expect(itemWorkingDirectory({ projectRoot: "/r", repositoryRoot: "/r", worktree: "/w" })).toBe(
      "/w",
    );
  });
});
