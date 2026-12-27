// @effect-diagnostics nodeBuiltinImport:off - Builds throwaway git repositories in a temp directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { VibeItemId } from "@t3tools/contracts";
import { ServerConfig } from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  buildVibeGroupCandidate,
  cleanUpOrphanedVibeWorktree,
  cleanUpPartialVibeWorktree,
  cleanUpVibeItem,
  cleanUpVibeItemDetailed,
  commitAcknowledgedVibeCheckout,
  commitVibeWorktreeLeftovers,
  countOrphanedVibeWorktreeDirs,
  detectVibeWorkspace,
  ensureVibeScratchExcluded,
  fastForwardTargetToWorktree,
  findAddedVibeDocsScreenshots,
  findContainedCommits,
  findUntrackedVibeArchives,
  forceRemoveVibeWorktreeDetailed,
  formatCheckedOutAdvanceError,
  formatUntrackedVibeArchiveDetail,
  inspectOrphanedVibeWorktrees,
  inspectReviewerEdit,
  inspectVibeItemChanges,
  inspectVibeWorktreeCleanupStatus,
  isBinaryArchivePath,
  isCleanZeroDriftReviewedWorktree,
  isReleasePrepOnlyCheckout,
  checkVibeContainment,
  classifyVibeMergeResolution,
  isVibeNoOpAgainstTarget,
  isVibeWorktreeOfRepository,
  itemWorkingDirectory,
  landVibeItem,
  normalizeWorktreePathKey,
  parseWorktreeList,
  parseWorktreeRegistrations,
  pruneStaleVibeWorktreeRegistrations,
  prepareVibeMergeInWorktree,
  releaseMissingCheckoutBranch,
  prepareVibeReviewWorktree,
  removeVibeReviewWorktree,
  restoreMissingVibeWorktree,
  snapshotVibeCheckout,
  stashCheckedOutTargetChanges,
  vibeBranchName,
  vibeItemIdSuffix,
  vibeReviewWorktreePath,
  workspaceFingerprint,
  VibeGitError,
  type VibeGitRunner,
} from "./vibeGit.ts";
import { withVibeWorkerQuestionGuidance } from "./vibePrompts.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makeVibeRepositoryBootstrap } from "./vibeRepositoryBootstrap.ts";
import { makeVibeGitRunner } from "./vibeGitRunner.ts";

// Real git against a throwaway repository: these paths only ever touch the
// temp directory each test creates.
const encodeUnknownJson = Schema.encodeEffect(Schema.UnknownFromJsonString);

const runGit = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) => {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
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
  run: (cwd, args, options) =>
    Effect.sync(() => {
      const result = runGit(cwd, args, options?.env);
      if (options?.consumeStdout) {
        options.consumeStdout(Buffer.from(result.stdout));
        result.stdout = "";
      }
      return result;
    }),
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

describe("missing builder checkout", () => {
  it.effect(
    "recreates a missing branch only at the managed destination from the recorded base",
    () =>
      Effect.gen(function* () {
        initRepo();
        const path = NodePath.join(scratch, "vibe-item-1");
        const branch = "vibe/item-1";
        expect(yield* restoreMissingVibeWorktree(runner, repo, path, branch, "main", false)).toBe(
          false,
        );
        expect(yield* restoreMissingVibeWorktree(runner, repo, path, branch, "missing", true)).toBe(
          false,
        );
        expect(yield* restoreMissingVibeWorktree(runner, repo, path, branch, "main", true)).toBe(
          true,
        );
        expect(git(path, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "main"));
        expect(git(path, "branch", "--show-current")).toBe(branch);
        // The restored builder's own `git add -A` already skips agent scratch.
        NodeFS.mkdirSync(NodePath.join(path, ".solla-cache"));
        write(path, ".solla-cache/capture.tar", "scratch\n");
        git(path, "add", "-A");
        expect(git(path, "diff", "--cached", "--name-only")).toBe("");
      }),
  );
  it.effect("refuses an existing destination or a branch already attached elsewhere", () =>
    Effect.gen(function* () {
      initRepo();
      const existing = makeItemWorktree();
      write(existing, "app.txt", "unsaved");
      const path = NodePath.join(scratch, "vibe-item-1");
      expect(
        yield* restoreMissingVibeWorktree(runner, repo, path, "vibe/item-1", "main", true),
      ).toBe(false);
      expect(NodeFS.existsSync(path)).toBe(false);
      NodeFS.mkdirSync(path);
      write(path, "keep", "untouched");
      expect(
        yield* restoreMissingVibeWorktree(runner, repo, path, "vibe/item-2", "main", true),
      ).toBe(false);
      expect(read(path, "keep")).toBe("untouched");
      expect(read(existing, "app.txt")).toBe("unsaved");
    }),
  );
});
describe("Vibe worker verification inputs", () => {
  it("locates missing exports using the suggested Git lookup and respects a denied read", () => {
    initRepo();
    const worktree = makeItemWorktree();
    const asset = "Generated/character.glb";
    NodeFS.mkdirSync(NodePath.join(repo, "Generated"));
    write(repo, asset, "glTF");
    expect(NodeFS.existsSync(NodePath.join(worktree, asset))).toBe(false);
    const before = git(repo, "status", "--porcelain");
    const guidance = withVibeWorkerQuestionGuidance(
      "Verify exports",
      { id: "vibe-item:test:builder", worktreePath: worktree },
      true,
    );
    const lookup = ["worktree", "list", "--porcelain", "-z"];
    expect(guidance).toContain(`git ${lookup.join(" ")}`);
    expect(guidance).toContain("check the project's primary checkout read-only");
    expect(guidance).toContain("Never access peer worktrees");
    const first = git(worktree, ...lookup).split("\0")[0]!;
    expect(first).toBe(`worktree ${NodeFS.realpathSync(repo)}`);
    const main = first.slice("worktree ".length);
    // Exercise the documented read with an enforced filesystem policy, even under root.
    const verify = (allowed: string) =>
      NodeChildProcess.spawnSync(
        process.execPath,
        [
          "--permission",
          `--allow-fs-read=${allowed}`,
          "-e",
          'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))',
          NodePath.join(main, asset),
        ],
        { cwd: worktree, encoding: "utf8" },
      );
    expect(verify(NodePath.join(main, asset))).toMatchObject({ status: 0, stdout: "glTF" });
    const denied = verify(NodeFS.realpathSync(worktree));
    expect(denied.status).toBe(1);
    expect(denied.stderr).toContain("ERR_ACCESS_DENIED");
    expect(guidance).toContain("sandbox denials, and mandatory approvals");
    expect(guidance).toContain("ask once via the required approval flow");
    expect(read(repo, asset)).toBe("glTF");
    expect(git(repo, "status", "--porcelain")).toBe(before);
    expect(NodeFS.existsSync(NodePath.join(worktree, asset))).toBe(false);
  });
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

describe("Vibe initial snapshot", () => {
  const services = Layer.merge(
    GitVcsDriver.layer,
    VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer)),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "vibe-bootstrap-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  const bootstrap = (forbidden: (path: string) => boolean = () => false) =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      return yield* makeVibeRepositoryBootstrap(makeVibeGitRunner(driver), driver, forbidden);
    });

  it.effect(
    "serializes alias opens and refreshes a cached registry miss without a restart",
    () =>
      Effect.gen(function* () {
        NodeFS.mkdirSync(repo);
        const alias = NodePath.join(scratch, "alias");
        NodeFS.symlinkSync(repo, alias, "junction");
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        expect(yield* registry.detect({ cwd: repo })).toBeNull();
        const ensure = yield* bootstrap();
        const results = yield* Effect.all([ensure(repo), ensure(alias)], { concurrency: 2 });
        for (const result of results)
          expect(result).toMatchObject({
            kind: "worktree",
            baseBranch: git(repo, "branch", "--show-current"),
          });
        expect((yield* registry.detect({ cwd: repo }))?.repository.kind).toBe("git");
        expect(git(repo, "rev-list", "--count", "HEAD")).toBe("1");
        expect(git(repo, "ls-tree", "-r", "HEAD")).toBe("");
      }).pipe(Effect.provide(services)),
    15000,
  );

  it.effect(
    "imports project files, keeps staged content private and skips caches and nested repositories",
    () =>
      Effect.gen(function* () {
        NodeFS.mkdirSync(repo);
        git(repo, "init", "--initial-branch=custom");
        for (const dir of ["src", "src/node_modules", ".solla-cache", "nested", "secrets"])
          NodeFS.mkdirSync(NodePath.join(repo, dir));
        git(NodePath.join(repo, "nested"), "init");
        write(repo, ".gitignore", "ignored.txt\n");
        write(repo, "src/a [1].md", "keep");
        NodeFS.symlinkSync(
          NodePath.join(repo, "secrets"),
          NodePath.join(repo, "alias"),
          "junction",
        );
        write(repo, "large.dat", "");
        NodeFS.truncateSync(NodePath.join(repo, "large.dat"), 100 * 1024 * 1024 + 1);
        write(repo, "credentials.json", "staged version");
        git(repo, "add", "credentials.json");
        write(repo, "credentials.json", "local version");
        const excluded = [
          ".env",
          "src/.env.local",
          "src/signing.pem",
          "ignored.txt",
          "secrets/token",
          ".solla-cache/save",
          "src/node_modules/dep",
          "nested/app.md",
          "backup.zip",
        ];
        for (const path of excluded) write(repo, path, "local");
        const ensure = yield* bootstrap();
        expect(yield* ensure(repo)).toMatchObject({ kind: "worktree", baseBranch: "custom" });
        expect(git(repo, "ls-tree", "--name-only", "-r", "HEAD").split("\n")).toEqual([
          ".gitignore",
          "src/a [1].md",
        ]);
        expect(git(repo, "show", ":credentials.json")).toBe("staged version");
        expect(read(repo, "credentials.json")).toBe("local version");
        expect(git(repo, "diff", "--cached", "--name-only")).toBe("credentials.json");
        for (const path of excluded) expect(read(repo, path)).toBe("local");
        expect(read(repo, ".gitignore")).toBe("ignored.txt\n");
        expect(
          read(
            addWorktree({ cwd: repo, baseBranch: "custom", branch: "vibe/example" }),
            "src/a [1].md",
          ),
        ).toBe("keep");
      }).pipe(Effect.provide(services)),
    15000,
  );

  it.effect(
    "keeps credential and state files out of objects, HEAD and worktrees",
    () =>
      Effect.gen(function* () {
        NodeFS.mkdirSync(repo);
        NodeFS.mkdirSync(NodePath.join(repo, "config"));
        const privateFiles = [
          ".secrets.json",
          ".credentials.json",
          "api_key.txt",
          "id_ed25519_sk",
          "terraform.tfstate",
          "client_secret_123.apps.googleusercontent.com.json",
          "test-firebase-adminsdk-123.json",
          ".dev.vars",
          "config/.Secrets.JSON",
          "config/api-key.txt",
          "config/id_ecdsa_sk",
          "config/stack.tfstate.backup",
          "config/.dev.vars.local",
        ];
        for (const name of privateFiles) write(repo, name, "synthetic " + name);
        write(repo, "project.md", "keep");
        const ensure = yield* bootstrap();
        expect((yield* ensure(repo)).kind).toBe("worktree");
        const checkout = addWorktree({
          cwd: repo,
          baseBranch: git(repo, "branch", "--show-current"),
          branch: "vibe/private",
        });
        expect(git(repo, "ls-tree", "-r", "--name-only", "HEAD")).toBe("project.md");
        expect(read(checkout, "project.md")).toBe("keep");
        for (const name of privateFiles) {
          expect(read(repo, name)).toBe("synthetic " + name);
          expect(NodeFS.existsSync(NodePath.join(checkout, name))).toBe(false);
          const blob = git(repo, "hash-object", "--no-filters", "--", name);
          expect(runGit(repo, ["cat-file", "-e", blob]).exitCode).not.toBe(0);
        }
      }).pipe(Effect.provide(services)),
    15000,
  );

  it.effect(
    "omits bare repositories by structure and leaves sibling project files intact",
    () =>
      Effect.gen(function* () {
        NodeFS.mkdirSync(repo);
        NodeFS.mkdirSync(NodePath.join(repo, "archives"));
        write(repo, "archives/project.md", "keep");
        const backups = ["backup.git", "archives/mirror"];
        for (const name of backups) {
          git(repo, "init", "--bare", name);
          const backup = NodePath.join(repo, name);
          git(backup, "hash-object", "-w", NodePath.join(repo, "archives/project.md"));
          write(backup, "notes.md", "nested");
        }
        // Discovery must still work when Git omits marker files from its listing.
        write(repo, ".gitignore", "HEAD\n");
        const ensure = yield* bootstrap();
        expect((yield* ensure(repo)).kind).toBe("worktree");
        expect(git(repo, "ls-tree", "-r", "--name-only", "HEAD").split("\n")).toEqual([
          ".gitignore",
          "archives/project.md",
        ]);
        const checkout = addWorktree({
          cwd: repo,
          baseBranch: git(repo, "branch", "--show-current"),
          branch: "vibe/bare",
        });
        expect(read(checkout, "archives/project.md")).toBe("keep");
        for (const name of backups) {
          expect(NodeFS.existsSync(NodePath.join(checkout, name))).toBe(false);
          expect(read(repo, name + "/notes.md")).toBe("nested");
          expect(git(NodePath.join(repo, name), "rev-parse", "--is-bare-repository")).toBe("true");
        }
      }).pipe(Effect.provide(services)),
    15000,
  );

  for (const scenario of ["empty", "unused", "mixed"] as const) {
    it.effect(
      "creates one initial commit without running filters when " + scenario,
      () =>
        Effect.gen(function* () {
          NodeFS.mkdirSync(repo);
          git(repo, "init", "--initial-branch=trunk");
          git(repo, "config", "filter.example.clean", "echo invoked > ../filter-ran && cat");
          if (scenario !== "empty") {
            write(repo, ".gitattributes", "*.bin filter=example\n*.md -filter\n");
            write(repo, "project.md", "keep");
          }
          if (scenario === "mixed") write(repo, "local.bin", "filtered");
          const ensure = yield* bootstrap();
          expect(yield* ensure(repo)).toMatchObject({ kind: "worktree", baseBranch: "trunk" });
          expect(git(repo, "rev-list", "--count", "HEAD")).toBe("1");
          const checkout = addWorktree({ cwd: repo, baseBranch: "trunk", branch: "vibe/filters" });
          if (scenario !== "empty") expect(read(checkout, "project.md")).toBe("keep");
          if (scenario === "mixed") {
            expect(read(repo, "local.bin")).toBe("filtered");
            expect(NodeFS.existsSync(NodePath.join(checkout, "local.bin"))).toBe(false);
          }
          expect(NodeFS.existsSync(NodePath.join(scratch, "filter-ran"))).toBe(false);
        }).pipe(Effect.provide(services)),
      15000,
    );
  }

  it.effect("refuses a filter selected between attribute inspection and index creation", () =>
    Effect.gen(function* () {
      NodeFS.mkdirSync(repo);
      git(repo, "init", "--initial-branch=trunk");
      git(repo, "config", "filter.example.process", "echo invoked > ../filter-ran && exit 1");
      write(repo, "project.md", "keep");
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const runner = makeVibeGitRunner(driver);
      const ensure = yield* makeVibeRepositoryBootstrap(
        {
          ...runner,
          run: (cwd, args, options) => {
            if (args.includes("update-index"))
              write(repo, ".gitattributes", "*.md filter=example\n");
            return runner.run(cwd, args, options);
          },
        },
        driver,
        () => false,
      );
      expect(yield* ensure(repo)).toMatchObject({ kind: "folder", setupBlocked: true });
      expect(NodeFS.existsSync(NodePath.join(scratch, "filter-ran"))).toBe(false);
      expect(read(repo, "project.md")).toBe("keep");
      expect(git(repo, "branch", "--list")).toBe("");
      expect(NodeFS.existsSync(NodePath.join(repo, ".git/index.lock"))).toBe(false);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses forbidden paths and symlink aliases before any init", () =>
    Effect.gen(function* () {
      NodeFS.mkdirSync(repo);
      const alias = NodePath.join(scratch, "alias");
      NodeFS.symlinkSync(repo, alias, "junction");
      const canonical = NodeFS.realpathSync(repo);
      const ensure = yield* bootstrap((path) => path === canonical);
      for (const path of [canonical, alias])
        expect(yield* ensure(path)).toMatchObject({ kind: "folder", setupBlocked: true });
      expect(NodeFS.existsSync(NodePath.join(repo, ".git"))).toBe(false);
      git(repo, "init", "--initial-branch=trunk");
      expect((yield* ensure(alias)).kind).toBe("folder");
      expect(git(repo, "branch", "--list")).toBe("");
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "leaves existing history, detached HEAD and orphan checkouts alone",
    () =>
      Effect.gen(function* () {
        initRepo();
        const ensure = yield* bootstrap();
        const tip = git(repo, "rev-parse", "HEAD");
        write(repo, "extra", "untracked");
        expect((yield* ensure(repo)).kind).toBe("worktree");
        git(repo, "switch", "--detach");
        expect((yield* ensure(repo)).kind).toBe("folder");
        expect(git(repo, "rev-parse", "HEAD")).toBe(tip);
        git(repo, "switch", "--orphan", "draft");
        expect((yield* ensure(repo)).kind).toBe("folder");
        expect(git(repo, "branch", "--list").trim()).toBe("main");
        expect(git(repo, "rev-parse", "main")).toBe(tip);
        expect(read(repo, "extra")).toBe("untracked");
      }).pipe(Effect.provide(services)),
    15000,
  );

  it.effect("never nests Git under malformed metadata or initializes an unborn ancestor", () =>
    Effect.gen(function* () {
      NodeFS.mkdirSync(repo);
      const child = NodePath.join(repo, "child");
      NodeFS.mkdirSync(child);
      const ensure = yield* bootstrap();
      write(repo, ".git", "invalid metadata");
      expect((yield* ensure(child)).kind).toBe("folder");
      expect(read(repo, ".git")).toBe("invalid metadata");
      expect(NodeFS.existsSync(NodePath.join(child, ".git"))).toBe(false);
      NodeFS.unlinkSync(NodePath.join(repo, ".git"));
      git(repo, "init", "--initial-branch=trunk");
      expect((yield* ensure(child)).kind).toBe("folder");
      expect(git(repo, "branch", "--list")).toBe("");
      expect(NodeFS.existsSync(NodePath.join(child, ".git"))).toBe(false);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "leaves an unrelated index lock intact and recovers on retry",
    () =>
      Effect.gen(function* () {
        NodeFS.mkdirSync(repo);
        git(repo, "init", "--initial-branch=trunk");
        write(repo, ".git/index.lock", "owned elsewhere");
        const ensure = yield* bootstrap();
        expect(yield* ensure(repo)).toMatchObject({ kind: "folder", setupBlocked: true });
        expect(read(repo, ".git/index.lock")).toBe("owned elsewhere");
        expect(git(repo, "branch", "--list")).toBe("");
        NodeFS.unlinkSync(NodePath.join(repo, ".git/index.lock"));
        expect(yield* ensure(repo)).toMatchObject({ kind: "worktree", baseBranch: "trunk" });
      }).pipe(Effect.provide(services)),
    15000,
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
      expect(git(repo, "log", "-1", "--format=%s", "main")).toBe(
        "vibe: Commit pending item changes",
      );
    }),
  );

  it.effect("merges a base branch that moved on without conflict", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(worktree, "feature.txt", "feature\n");
      git(worktree, "add", "--all");
      git(worktree, "commit", "--message", "feature");
      git(worktree, "config", "merge.log", "true");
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
      expect(git(repo, "log", "-1", "--format=%B")).toBe("vibe: Merge target changes into item");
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
        run: (cwd, args, options) =>
          Effect.sync(() => {
            if (args[0] === "read-tree" || (args.includes("merge") && args.includes("--ff-only"))) {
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
            return runGit(cwd, args, options?.env);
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

  it.effect("detects changed bytes at the same untracked path without staging the file", () =>
    Effect.gen(function* () {
      initRepo();
      write(repo, "untracked.txt", "before\n");
      const before = yield* workspaceFingerprint(runner, repo, { persistObjects: true });
      write(repo, "untracked.txt", "after!\n");
      expect(yield* workspaceFingerprint(runner, repo)).not.toBe(before);
      const diff = yield* inspectReviewerEdit(runner, repo, before);
      expect(diff.against).toBe("check-start");
      expect(diff.diff).toContain("-before");
      expect(diff.diff).toContain("+after!");
      expect(git(repo, "status", "--short")).toBe("?? untracked.txt");
    }),
  );

  it.effect("compares against the start commit if Git pruned the dirty baseline tree", () =>
    Effect.gen(function* () {
      initRepo();
      write(repo, "untracked.txt", "temporary baseline\n");
      const baseline = yield* workspaceFingerprint(runner, repo, { persistObjects: true });
      write(repo, "untracked.txt", "current contents\n");
      git(repo, "prune", "--expire=now");
      const diff = yield* inspectReviewerEdit(runner, repo, baseline);
      expect(diff.against).toBe("check-start-commit");
      expect(diff.diff).toContain("+current contents");
      expect(diff.checkoutToken).toBe(yield* workspaceFingerprint(runner, repo));
    }),
  );

  it.effect("fails closed when a Git snapshot command returns an error", () =>
    Effect.gen(function* () {
      initRepo();
      write(repo, "dirty.txt", "trigger dirty snapshot\n");
      const brokenWriteTree: VibeGitRunner = {
        ...runner,
        run: (cwd, args, options) =>
          args[0] === "write-tree"
            ? Effect.succeed({
                exitCode: 1,
                stdout: "partial output",
                stderr: "fixture read error",
              })
            : runner.run(cwd, args, options),
      };
      expect((yield* Effect.result(workspaceFingerprint(brokenWriteTree, repo)))._tag).toBe(
        "Failure",
      );
      const brokenStatus: VibeGitRunner = {
        ...runner,
        run: (cwd, args, options) =>
          args[0] === "status"
            ? Effect.succeed({ exitCode: 128, stdout: "", stderr: "status failed" })
            : runner.run(cwd, args, options),
      };
      expect((yield* Effect.result(workspaceFingerprint(brokenStatus, repo)))._tag).toBe("Failure");
    }),
  );

  it.effect("detects same-size tracked edits made in the same second as git add (racy-git)", () =>
    Effect.gen(function* () {
      initRepo();
      const target = NodePath.join(repo, "app.txt");
      const indexPath = NodePath.join(repo, ".git", "index");
      const pastSeconds = 1_767_225_600; // 2026-01-01T00:00:00Z
      // Stage a 20-byte file with a deterministic past timestamp and align .git/index
      // to that same second (racily clean: ce_mtime === index_mtime < now).
      write(repo, "app.txt", "staged audit change\n");
      NodeFS.utimesSync(target, pastSeconds, pastSeconds);
      git(repo, "add", "app.txt");
      NodeFS.utimesSync(indexPath, pastSeconds, pastSeconds);
      const before = yield* workspaceFingerprint(runner, repo, { persistObjects: true });

      // Overwrite with a different 20-byte payload keeping the exact same timestamp.
      // Because `now` is months after `pastSeconds`, a non-timestamp-preserving index copy
      // would get a newer mtime than ce_mtime and silently skip the edit.
      write(repo, "app.txt", "unseen tracked edit\n");
      NodeFS.utimesSync(target, pastSeconds, pastSeconds);

      const after = yield* workspaceFingerprint(runner, repo);
      expect(after).not.toBe(before);
      const diff = yield* inspectReviewerEdit(runner, repo, before);
      expect(diff.diff).toContain("-staged audit change");
      expect(diff.diff).toContain("+unseen tracked edit");
    }),
  );

  it.effect("does not leave loose objects in the repo during repeated dirty inspections", () =>
    Effect.gen(function* () {
      initRepo();
      const countLoose = () => {
        const objectsDir = NodePath.join(repo, ".git", "objects");
        let count = 0;
        for (const entry of NodeFS.readdirSync(objectsDir)) {
          if (/^[0-9a-f]{2}$/u.test(entry)) {
            count += NodeFS.readdirSync(NodePath.join(objectsDir, entry)).length;
          }
        }
        return count;
      };
      const beforeCount = countLoose();
      write(repo, "scratch-a.txt", "untracked payload one\n");
      yield* workspaceFingerprint(runner, repo);
      write(repo, "scratch-b.txt", "untracked payload two\n");
      yield* inspectReviewerEdit(runner, repo, null);
      expect(countLoose()).toBe(beforeCount);
    }),
  );

  it.effect("reports HEAD-only and index-only changes when the working tree is unchanged", () =>
    Effect.gen(function* () {
      initRepo();
      const baseline = yield* workspaceFingerprint(runner, repo, { persistObjects: true });
      const oldHead = git(repo, "rev-parse", "HEAD");
      git(repo, "commit", "--allow-empty", "-m", "amended metadata");
      const newHead = git(repo, "rev-parse", "HEAD");
      const diff = yield* inspectReviewerEdit(runner, repo, baseline);
      expect(diff.diff).toBe("");
      expect(diff.headChanged).toBe(true);
      expect(diff.baselineHead).toBe(oldHead);
      expect(diff.currentHead).toBe(newHead);
      expect(diff.indexChanged).toBe(false);
    }),
  );

  it.effect("restores the worktree index when expectedTree mismatches during leftover commit", () =>
    Effect.gen(function* () {
      initRepo();
      write(repo, "untracked.txt", "keep unstaged\n");
      const result = yield* commitVibeWorktreeLeftovers(runner, {
        worktree: repo,
        title: "Mismatch test",
        expectedTree: "0".repeat(40),
      });
      expect(result).toMatchObject({ ok: false, changed: true });
      expect(git(repo, "status", "--porcelain=v1")).toContain("?? untracked.txt");
    }),
  );

  it.effect("restores the worktree index when git commit fails under expectedTree", () =>
    Effect.gen(function* () {
      initRepo();
      write(repo, "untracked.txt", "keep unstaged after hook failure\n");
      const snap = yield* workspaceFingerprint(runner, repo);
      const expectedTree = snap.split(":")[3]!;
      const hook = NodePath.join(repo, ".git", "hooks", "pre-commit");
      NodeFS.writeFileSync(hook, "#!/bin/sh\necho 'hook rejected' >&2\nexit 1\n", { mode: 0o755 });
      const result = yield* commitVibeWorktreeLeftovers(runner, {
        worktree: repo,
        title: "Hook fail test",
        expectedTree,
      });
      expect(result.ok).toBe(false);
      expect(git(repo, "status", "--porcelain=v1")).toContain("?? untracked.txt");
    }),
  );

  it.effect("fails closed when git status output is truncated", () =>
    Effect.gen(function* () {
      initRepo();
      const truncatedRunner: VibeGitRunner = {
        ...runner,
        run: (cwd, args, options) =>
          runner
            .run(cwd, args, options)
            .pipe(
              Effect.map((result) =>
                args[0] === "status" ? { ...result, stdoutTruncated: true } : result,
              ),
            ),
      };
      const result = yield* workspaceFingerprint(truncatedRunner, repo).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
    }),
  );

  describe("agent scratch under .solla-cache/", () => {
    const writeScratch = (dir: string) => {
      NodeFS.mkdirSync(NodePath.join(dir, ".solla-cache", "task"), { recursive: true });
      write(dir, ".solla-cache/task/capture.tar", "tar header with a local account name\n");
      NodeFS.mkdirSync(NodePath.join(dir, "apps", ".solla-cache"), { recursive: true });
      write(dir, "apps/.solla-cache/log.txt", "nested scratch\n");
    };
    const committedPaths = (dir: string) => git(dir, "ls-tree", "-r", "--name-only", "HEAD");
    const excludeFile = () => NodePath.join(repo, ".git", "info", "exclude");

    it.effect("leaves scratch out of the leftover commit without a .gitignore rule", () =>
      Effect.gen(function* () {
        initRepo();
        const worktree = makeItemWorktree();
        expect(NodeFS.existsSync(NodePath.join(worktree, ".gitignore"))).toBe(false);
        writeScratch(worktree);
        write(worktree, "feature.txt", "real work\n");

        const result = yield* commitVibeWorktreeLeftovers(runner, {
          worktree,
          title: "Scratch test",
        });

        expect(result).toEqual({ ok: true, committed: true });
        expect(committedPaths(worktree).split("\n").toSorted()).toEqual(["app.txt", "feature.txt"]);
        // The scratch stays on disk for the agent; only the commit skips it.
        expect(read(worktree, ".solla-cache/task/capture.tar")).toContain("tar header");
        expect(git(worktree, "status", "--porcelain=v1", "--untracked-files=all")).toBe("");
      }),
    );

    it.effect("does not commit when scratch is the only leftover", () =>
      Effect.gen(function* () {
        initRepo();
        const worktree = makeItemWorktree();
        const head = git(worktree, "rev-parse", "HEAD");
        writeScratch(worktree);

        const result = yield* commitVibeWorktreeLeftovers(runner, {
          worktree,
          title: "Scratch only",
        });

        expect(result).toEqual({ ok: true, committed: false });
        expect(git(worktree, "rev-parse", "HEAD")).toBe(head);
      }),
    );

    it.effect("keeps the checkout fingerprint unchanged when scratch appears", () =>
      Effect.gen(function* () {
        initRepo();
        const before = yield* workspaceFingerprint(runner, repo);
        writeScratch(repo);
        expect(yield* workspaceFingerprint(runner, repo)).toBe(before);
      }),
    );

    it.effect("commits an accepted snapshot while scratch is present", () =>
      Effect.gen(function* () {
        initRepo();
        const worktree = makeItemWorktree();
        write(worktree, "feature.txt", "accepted work\n");
        writeScratch(worktree);
        const accepted = yield* snapshotVibeCheckout(runner, worktree);

        const outcome = yield* commitAcknowledgedVibeCheckout(runner, {
          worktree,
          title: "Accepted with scratch",
          accepted,
        });

        expect(outcome.kind).toBe("committed");
        expect(committedPaths(worktree)).not.toContain(".solla-cache");
        expect(git(worktree, "show", "HEAD:feature.txt")).toBe("accepted work");
        expect(git(worktree, "log", "-1", "--format=%B")).toBe("vibe: Commit pending item changes");
      }),
    );

    it.effect("keeps scratch out of a builder's own git add -A once excluded", () =>
      Effect.gen(function* () {
        initRepo();
        const worktree = makeItemWorktree();
        yield* ensureVibeScratchExcluded(runner, worktree);
        writeScratch(worktree);
        write(worktree, "feature.txt", "real work\n");
        git(worktree, "add", "-A");
        expect(git(worktree, "diff", "--cached", "--name-only")).toBe("feature.txt");
      }),
    );

    it.effect("adds the exclude rule once, after any existing rules", () =>
      Effect.gen(function* () {
        initRepo();
        NodeFS.mkdirSync(NodePath.dirname(excludeFile()), { recursive: true });
        NodeFS.writeFileSync(excludeFile(), "# local\n*.swp");

        yield* ensureVibeScratchExcluded(runner, repo);
        yield* ensureVibeScratchExcluded(runner, makeItemWorktree());

        const lines = NodeFS.readFileSync(excludeFile(), "utf8").split("\n");
        expect(lines.slice(0, 2)).toEqual(["# local", "*.swp"]);
        expect(lines.filter((line) => line === ".solla-cache/")).toHaveLength(1);
        expect(runGit(repo, ["check-ignore", "-q", ".solla-cache/x"]).exitCode).toBe(0);
      }),
    );

    it.effect("still commits leftovers when the exclude file cannot be written", () =>
      Effect.gen(function* () {
        initRepo();
        const worktree = makeItemWorktree();
        NodeFS.rmSync(NodePath.dirname(excludeFile()), { recursive: true, force: true });
        // A file where the info directory belongs makes the write fail.
        NodeFS.writeFileSync(NodePath.dirname(excludeFile()), "not a directory");
        write(worktree, "feature.txt", "real work\n");

        const result = yield* commitVibeWorktreeLeftovers(runner, {
          worktree,
          title: "Unwritable exclude",
        });

        expect(result).toEqual({ ok: true, committed: true });
        expect(git(worktree, "show", "HEAD:feature.txt")).toBe("real work");
      }),
    );
  });

  describe("untracked binary archives outside .solla-cache/", () => {
    const committedPaths = (dir: string) =>
      git(dir, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean).toSorted();
    const excludeFile = () => NodePath.join(repo, ".git", "info", "exclude");

    const initRepoWithTrackedArchive = () => {
      initRepo();
      NodeFS.mkdirSync(NodePath.join(repo, "apps", "example", "deps"), { recursive: true });
      write(repo, "apps/example/deps/pkg.tgz", "tracked tgz v1\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "track mobile tgz");
    };

    it("points a refused archive at both scratch areas", () => {
      const detail = formatUntrackedVibeArchiveDetail(["out/bundle.zip"]);
      expect(detail).toContain("outside .solla-cache/ (out/bundle.zip)");
      expect(detail).toContain("move scratch archives under .solla-cache/ or the OS temp dir");
    });

    it("recognizes binary archive filenames without matching directories or plain files", () => {
      expect(isBinaryArchivePath("x.tar")).toBe(true);
      expect(isBinaryArchivePath("apps/example/deps/pkg.tgz")).toBe(true);
      expect(isBinaryArchivePath("nested/bundle.tar.gz")).toBe(true);
      expect(isBinaryArchivePath("nested/bundle.TAR.ZST")).toBe(true);
      expect(isBinaryArchivePath("out/release.zip")).toBe(true);
      expect(isBinaryArchivePath("out/archive.7z")).toBe(true);
      expect(isBinaryArchivePath("out/archive.rar")).toBe(true);
      expect(isBinaryArchivePath("out/archive.tbz2")).toBe(true);
      expect(isBinaryArchivePath("out/archive.txz")).toBe(true);
      expect(isBinaryArchivePath("dir.tar/")).toBe(false);
      expect(isBinaryArchivePath("dir.tar/notes.txt")).toBe(false);
      expect(isBinaryArchivePath(".tar")).toBe(false);
      expect(isBinaryArchivePath("x.tar.bak")).toBe(false);
      expect(isBinaryArchivePath("src/index.ts")).toBe(false);
    });

    it.effect(
      "refuses untracked x.tar and nested archives without hiding them in info/exclude",
      () =>
        Effect.gen(function* () {
          initRepoWithTrackedArchive();
          const worktree = makeItemWorktree();
          const head = git(worktree, "rev-parse", "HEAD");
          write(worktree, "feature.txt", "real work\n");
          write(worktree, "x.tar", "tar header bytes\n");
          NodeFS.mkdirSync(NodePath.join(worktree, "out"), { recursive: true });
          write(worktree, "out/bundle.zip", "zip bytes\n");

          const result = yield* commitVibeWorktreeLeftovers(runner, {
            worktree,
            title: "Untracked archive test",
          });

          expect(result).toEqual({
            ok: false,
            reason: "untracked-archive",
            untrackedArchives: ["out/bundle.zip", "x.tar"],
            detail: formatUntrackedVibeArchiveDetail(["out/bundle.zip", "x.tar"]),
          });
          expect(git(worktree, "rev-parse", "HEAD")).toBe(head);
          expect(committedPaths(worktree)).not.toContain("x.tar");
          expect(committedPaths(worktree)).not.toContain("out/bundle.zip");
          // Real leftovers stay safely on disk until the untracked archives are resolved.
          expect(read(worktree, "feature.txt")).toBe("real work\n");
          // Main checkout's own untracked archives stay visible (not hidden in info/exclude).
          write(repo, "owner-backup.tar", "owner archive\n");
          expect(git(repo, "status", "--porcelain=v1", "--untracked-files=all")).toContain(
            "?? owner-backup.tar",
          );
          expect(NodeFS.readFileSync(excludeFile(), "utf8")).not.toContain("*.tar");
        }),
    );

    it.effect("still commits modified, deleted, and renamed tracked .tgz archives", () =>
      Effect.gen(function* () {
        initRepoWithTrackedArchive();
        const worktree = makeItemWorktree();

        // 1. Modify a tracked archive in place.
        write(worktree, "apps/example/deps/pkg.tgz", "tracked tgz v2\n");
        const modified = yield* commitVibeWorktreeLeftovers(runner, {
          worktree,
          title: "Modify tracked archive",
        });
        expect(modified).toEqual({ ok: true, committed: true });
        expect(git(worktree, "show", "HEAD:apps/example/deps/pkg.tgz")).toBe("tracked tgz v2");

        // 2. Rename a tracked archive via plain filesystem rename (unstaged).
        NodeFS.renameSync(
          NodePath.join(worktree, "apps/example/deps/pkg.tgz"),
          NodePath.join(worktree, "apps/example/deps/pkg-renamed.tgz"),
        );
        const renamedPlain = yield* commitVibeWorktreeLeftovers(runner, {
          worktree,
          title: "Plain rename tracked archive",
        });
        expect(renamedPlain).toEqual({ ok: true, committed: true });
        expect(committedPaths(worktree)).toContain("apps/example/deps/pkg-renamed.tgz");
        expect(committedPaths(worktree)).not.toContain("apps/example/deps/pkg.tgz");

        // 3. Rename a tracked archive via git mv and modify its contents.
        git(worktree, "mv", "apps/example/deps/pkg-renamed.tgz", "apps/example/deps/pkg-v3.tgz");
        write(worktree, "apps/example/deps/pkg-v3.tgz", "tracked tgz v3\n");
        const renamedGit = yield* commitVibeWorktreeLeftovers(runner, {
          worktree,
          title: "Git mv tracked archive",
        });
        expect(renamedGit).toEqual({ ok: true, committed: true });
        expect(git(worktree, "show", "HEAD:apps/example/deps/pkg-v3.tgz")).toBe("tracked tgz v3");

        // 4. Delete a tracked archive.
        NodeFS.unlinkSync(NodePath.join(worktree, "apps/example/deps/pkg-v3.tgz"));
        const deleted = yield* commitVibeWorktreeLeftovers(runner, {
          worktree,
          title: "Delete tracked archive",
        });
        expect(deleted).toEqual({ ok: true, committed: true });
        expect(committedPaths(worktree)).not.toContain("apps/example/deps/pkg-v3.tgz");
      }),
    );

    it.effect(
      "allows a deliberately staged archive while refusing a separate untracked archive",
      () =>
        Effect.gen(function* () {
          initRepo();
          const worktree = makeItemWorktree();
          write(worktree, "deliberate.tgz", "explicitly staged\n");
          git(worktree, "add", "deliberate.tgz");
          expect(yield* findUntrackedVibeArchives(runner, worktree)).toEqual([]);

          const committed = yield* commitVibeWorktreeLeftovers(runner, {
            worktree,
            title: "Staged archive",
          });
          expect(committed).toEqual({ ok: true, committed: true });
          expect(committedPaths(worktree)).toContain("deliberate.tgz");
        }),
    );

    it.effect(
      "blocks commitAcknowledgedVibeCheckout cleanly without a changed loop when x.tar is present",
      () =>
        Effect.gen(function* () {
          initRepo();
          const worktree = makeItemWorktree();
          write(worktree, "feature.txt", "accepted work\n");
          const cleanAccepted = yield* snapshotVibeCheckout(runner, worktree);

          // Case 1: x.tar appears AFTER the accepted snapshot.
          write(worktree, "x.tar", "untracked archive\n");
          const afterSnapshot = yield* commitAcknowledgedVibeCheckout(runner, {
            worktree,
            title: "Archive after snapshot",
            accepted: cleanAccepted,
          });
          expect(afterSnapshot.kind).toBe("blocked");
          if (afterSnapshot.kind === "blocked") {
            expect(afterSnapshot.detail).toContain("x.tar");
          }

          // Case 2: x.tar was already present when the snapshot was captured.
          const withArchiveAccepted = yield* snapshotVibeCheckout(runner, worktree);
          const atSnapshot = yield* commitAcknowledgedVibeCheckout(runner, {
            worktree,
            title: "Archive at snapshot",
            accepted: withArchiveAccepted,
          });
          expect(atSnapshot.kind).toBe("blocked");
          if (atSnapshot.kind === "blocked") {
            expect(atSnapshot.detail).toContain("x.tar");
            expect(atSnapshot.detail).not.toContain("The staged changes changed before commit.");
          }
          expect(committedPaths(worktree)).not.toContain("x.tar");

          // Removing x.tar lets the original cleanAccepted snapshot commit immediately.
          NodeFS.unlinkSync(NodePath.join(worktree, "x.tar"));
          const recovered = yield* commitAcknowledgedVibeCheckout(runner, {
            worktree,
            title: "Recovered after removing archive",
            accepted: cleanAccepted,
          });
          expect(recovered.kind).toBe("committed");
          expect(git(worktree, "show", "HEAD:feature.txt")).toBe("accepted work");
          expect(committedPaths(worktree)).not.toContain("x.tar");
        }),
    );

    it.effect(
      "keeps no-op, zero-drift, and landing checks in agreement when an untracked archive or scratch exists",
      () =>
        Effect.gen(function* () {
          initRepo();
          const worktree = makeItemWorktree();
          const head = git(worktree, "rev-parse", "HEAD");

          // Scratch under .solla-cache/ stays ignored across all clean/no-op checks.
          NodeFS.mkdirSync(NodePath.join(worktree, ".solla-cache", "task"), { recursive: true });
          write(worktree, ".solla-cache/task/capture.tar", "scratch archive\n");
          expect(
            yield* isVibeNoOpAgainstTarget(runner, {
              root: repo,
              worktree,
              targetBranch: "main",
            }),
          ).toBe(head);
          expect(
            yield* isCleanZeroDriftReviewedWorktree(runner, {
              root: repo,
              worktree,
              targetBranch: "main",
              reviewedCommit: head,
            }),
          ).toBe(true);

          // An untracked archive outside .solla-cache/ is NOT treated as clean/no-op/zero-drift
          // and blocks landing with its path instead of committing it.
          write(worktree, "x.tar", "stray root archive\n");
          expect(
            yield* isVibeNoOpAgainstTarget(runner, {
              root: repo,
              worktree,
              targetBranch: "main",
            }),
          ).toBeNull();
          expect(
            yield* isCleanZeroDriftReviewedWorktree(runner, {
              root: repo,
              worktree,
              targetBranch: "main",
              reviewedCommit: head,
            }),
          ).toBe(false);

          const prepared = yield* prepareVibeMergeInWorktree(runner, {
            root: repo,
            worktree,
            targetBranch: "main",
            title: "Prepare with x.tar",
          });
          expect(prepared.kind).toBe("blocked");
          if (prepared.kind === "blocked") {
            expect(prepared.detail).toContain("x.tar");
          }

          const landed = yield* landVibeItem(runner, {
            root: repo,
            worktree,
            baseBranch: "main",
            title: "Land with x.tar",
          });
          expect(landed.kind).toBe("blocked");
          if (landed.kind === "blocked") {
            expect(landed.detail).toContain("x.tar");
          }
          expect(committedPaths(worktree)).not.toContain("x.tar");
        }),
    );

    it.effect(
      "detects root-level and sibling untracked archives and reports repo-relative paths when invoked from a worktree subdirectory",
      () =>
        Effect.gen(function* () {
          initRepoWithTrackedArchive();
          NodeFS.mkdirSync(NodePath.join(repo, "packages", "web"), { recursive: true });
          write(repo, "packages/web/index.ts", "export const ok = true;\n");
          git(repo, "add", "--all");
          git(repo, "commit", "--message", "add nested workspace subdir");

          const worktree = makeItemWorktree();
          const subdir = NodePath.join(worktree, "packages", "web");
          const head = git(worktree, "rev-parse", "HEAD");

          write(worktree, "x.tar", "root-level untracked archive\n");
          NodeFS.mkdirSync(NodePath.join(worktree, "other"), { recursive: true });
          write(worktree, "other/sibling.zip", "sibling untracked archive\n");
          write(worktree, "packages/web/local.tgz", "subdir untracked archive\n");

          // All three archives are reported with repo-relative paths from a subdirectory cwd.
          expect(yield* findUntrackedVibeArchives(runner, subdir)).toEqual([
            "other/sibling.zip",
            "packages/web/local.tgz",
            "x.tar",
          ]);

          // commitVibeWorktreeLeftovers invoked from subdir refuses and does not commit any archive.
          const leftover = yield* commitVibeWorktreeLeftovers(runner, {
            worktree: subdir,
            title: "Subdir leftover commit",
          });
          expect(leftover).toEqual({
            ok: false,
            reason: "untracked-archive",
            untrackedArchives: ["other/sibling.zip", "packages/web/local.tgz", "x.tar"],
            detail: formatUntrackedVibeArchiveDetail([
              "other/sibling.zip",
              "packages/web/local.tgz",
              "x.tar",
            ]),
          });
          expect(git(worktree, "rev-parse", "HEAD")).toBe(head);

          // commitAcknowledgedVibeCheckout invoked from subdir returns blocked (never changed or committed).
          const snapshotWithArchives = yield* snapshotVibeCheckout(runner, subdir);
          const acked = yield* commitAcknowledgedVibeCheckout(runner, {
            worktree: subdir,
            title: "Subdir acknowledged commit",
            accepted: snapshotWithArchives,
          });
          expect(acked.kind).toBe("blocked");
          if (acked.kind === "blocked") {
            expect(acked.detail).toContain("x.tar");
            expect(acked.detail).toContain("other/sibling.zip");
            expect(acked.detail).toContain("packages/web/local.tgz");
          }
          expect(committedPaths(worktree)).not.toContain("x.tar");

          // Fails closed with VibeGitError if rev-parse --show-toplevel fails.
          const brokenTopLevel: VibeGitRunner = {
            ...runner,
            run: (cwd, args, options) =>
              args[0] === "rev-parse" && args.includes("--show-toplevel")
                ? Effect.succeed({ exitCode: 128, stdout: "", stderr: "not a git repository" })
                : runner.run(cwd, args, options),
          };
          const failed = yield* findUntrackedVibeArchives(brokenTopLevel, subdir).pipe(
            Effect.result,
          );
          expect(failed._tag).toBe("Failure");

          // Removing the untracked archives lets an unstaged rename of a tracked root archive commit from subdir.
          NodeFS.unlinkSync(NodePath.join(worktree, "x.tar"));
          NodeFS.unlinkSync(NodePath.join(worktree, "other/sibling.zip"));
          NodeFS.unlinkSync(NodePath.join(worktree, "packages/web/local.tgz"));
          NodeFS.renameSync(
            NodePath.join(worktree, "apps/example/deps/pkg.tgz"),
            NodePath.join(worktree, "apps/example/deps/pkg-v2.tgz"),
          );
          const renamed = yield* commitVibeWorktreeLeftovers(runner, {
            worktree: subdir,
            title: "Subdir tracked archive rename",
          });
          expect(renamed).toEqual({ ok: true, committed: true });
          expect(committedPaths(worktree)).toContain("apps/example/deps/pkg-v2.tgz");
          expect(committedPaths(worktree)).not.toContain("apps/example/deps/pkg.tgz");
        }),
    );
  });

  describe("added verification screenshots in repo docs folders", () => {
    const initRepoWithExistingDocsImages = () => {
      initRepo();
      NodeFS.mkdirSync(NodePath.join(repo, "docs", "media", "readme"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(repo, "docs", "dashboards"), { recursive: true });
      write(repo, "docs/media/readme/board.png", "existing board png v1\n");
      write(repo, "docs/dashboards/overview.png", "existing dashboard png v1\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "track intentional docs images");
    };

    it.effect(
      "detects committed, staged, and untracked new docs screenshots while keeping existing tracked docs images intact",
      () =>
        Effect.gen(function* () {
          initRepoWithExistingDocsImages();
          const worktree = makeItemWorktree();

          // Existing tracked docs images untouched or updated in place are not flagged.
          write(worktree, "docs/media/readme/board.png", "existing board png v2\n");
          expect(
            yield* findAddedVibeDocsScreenshots(runner, { worktree, baseBranch: "main" }),
          ).toEqual([]);

          // Scratch captures under .solla-cache/ and non-docs assets are ignored.
          NodeFS.mkdirSync(NodePath.join(worktree, ".solla-cache", "verify", "docs"), {
            recursive: true,
          });
          write(worktree, ".solla-cache/verify/docs/capture.png", "scratch png\n");
          NodeFS.mkdirSync(NodePath.join(worktree, "apps", "web", "public"), { recursive: true });
          write(worktree, "apps/web/public/logo.png", "app asset\n");
          expect(
            yield* findAddedVibeDocsScreenshots(runner, { worktree, baseBranch: "main" }),
          ).toEqual([]);

          // Committed, staged, and untracked new verification screenshots under nested docs/ are all detected.
          NodeFS.mkdirSync(NodePath.join(worktree, "Engine", "docs", "road-capture"), {
            recursive: true,
          });
          write(worktree, "Engine/docs/road-capture/old-low.png", "committed png\n");
          git(worktree, "add", "Engine/docs/road-capture/old-low.png");
          git(worktree, "commit", "--message", "accidental verification screenshot");

          write(worktree, "Engine/docs/road-capture/new-low.png", "staged png\n");
          git(worktree, "add", "Engine/docs/road-capture/new-low.png");

          write(worktree, "Engine/docs/road-capture/moving.png", "untracked png\n");

          expect(
            yield* findAddedVibeDocsScreenshots(runner, { worktree, baseBranch: "main" }),
          ).toEqual([
            "Engine/docs/road-capture/moving.png",
            "Engine/docs/road-capture/new-low.png",
            "Engine/docs/road-capture/old-low.png",
          ]);

          // Removing the committed, staged, and untracked screenshots clears the check.
          NodeFS.unlinkSync(NodePath.join(worktree, "Engine/docs/road-capture/moving.png"));
          git(worktree, "rm", "-f", "Engine/docs/road-capture/new-low.png");
          git(worktree, "rm", "-f", "Engine/docs/road-capture/old-low.png");
          git(worktree, "commit", "--message", "remove verification screenshots");

          expect(
            yield* findAddedVibeDocsScreenshots(runner, { worktree, baseBranch: "main" }),
          ).toEqual([]);
        }),
    );

    it.effect(
      "ignores existing docs images deleted on main after branching and renamed tracked docs images",
      () =>
        Effect.gen(function* () {
          initRepoWithExistingDocsImages();
          const worktree = makeItemWorktree();

          // main deletes an older doc image after this worktree branched off.
          git(repo, "rm", "docs/dashboards/overview.png");
          git(repo, "commit", "--message", "main removed old dashboard");

          // Plain filesystem rename of an existing tracked docs image in the worktree.
          NodeFS.renameSync(
            NodePath.join(worktree, "docs/media/readme/board.png"),
            NodePath.join(worktree, "docs/media/readme/board-renamed.png"),
          );

          expect(
            yield* findAddedVibeDocsScreenshots(runner, { worktree, baseBranch: "main" }),
          ).toEqual([]);
        }),
    );

    it.effect(
      "does not flag pre-existing docs screenshots merged in from a distinct release target branch",
      () =>
        Effect.gen(function* () {
          initRepoWithExistingDocsImages();
          const worktree = makeItemWorktree();
          write(worktree, "feature.txt", "worktree change\n");
          git(worktree, "add", "feature.txt");
          git(worktree, "commit", "--message", "worktree change");

          // Create a separate release target branch that already carries an intentional docs PNG.
          git(repo, "checkout", "-b", "release");
          write(repo, "docs/media/readme/release-guide.png", "release branch png\n");
          git(repo, "add", "docs/media/readme/release-guide.png");
          git(repo, "commit", "--message", "release branch doc screenshot");
          git(repo, "checkout", "main");

          const prepared = yield* prepareVibeMergeInWorktree(runner, {
            root: repo,
            worktree,
            targetBranch: "release",
            title: "Cross-branch release",
          });
          expect(prepared.kind).toBe("clean");

          // Diffing against the merged targetBranch must not flag release-guide.png from that target branch.
          expect(
            yield* findAddedVibeDocsScreenshots(runner, { worktree, baseBranch: "release" }),
          ).toEqual([]);
        }),
    );
  });

  it.effect("commits untracked files even when status.showUntrackedFiles is no", () =>
    Effect.gen(function* () {
      initRepo();
      git(repo, "config", "status.showUntrackedFiles", "no");
      write(repo, "untracked.txt", "created during review\n");
      const snap = yield* workspaceFingerprint(runner, repo);
      const expectedTree = snap.split(":")[3]!;
      const result = yield* commitVibeWorktreeLeftovers(runner, {
        worktree: repo,
        title: "Untracked config test",
        expectedTree,
      });
      expect(result).toEqual({ ok: true, committed: true });
      expect(git(repo, "show", "HEAD:untracked.txt")).toBe("created during review");
    }),
  );

  it.effect(
    "returns committed: false instead of failing when git add normalizes a line-ending-only diff to a clean tree",
    () =>
      Effect.gen(function* () {
        initRepo();
        git(repo, "config", "core.autocrlf", "true");
        write(repo, "app.txt", "line one\r\nline two\r\n");
        expect(git(repo, "status", "--porcelain=v1").trim()).not.toBe("");
        const headBefore = git(repo, "rev-parse", "HEAD");
        const result = yield* commitVibeWorktreeLeftovers(runner, {
          worktree: repo,
          title: "CRLF normalization test",
        });
        expect(result).toEqual({ ok: true, committed: false });
        expect(git(repo, "rev-parse", "HEAD")).toBe(headBefore);
        expect(git(repo, "status", "--porcelain=v1").trim()).toBe("");
      }),
  );

  it.effect(
    "returns committed: false instead of failing when a transient untracked file disappears before git add",
    () =>
      Effect.gen(function* () {
        initRepo();
        write(repo, "transient.tmp", "ephemeral\n");
        const headBefore = git(repo, "rev-parse", "HEAD");
        const racyRunner: VibeGitRunner = {
          ...runner,
          run: (cwd, args, options) => {
            if (args[0] === "add") {
              NodeFS.rmSync(NodePath.join(repo, "transient.tmp"), { force: true });
            }
            return runner.run(cwd, args, options);
          },
        };
        const result = yield* commitVibeWorktreeLeftovers(racyRunner, {
          worktree: repo,
          title: "Transient file race test",
        });
        expect(result).toEqual({ ok: true, committed: false });
        expect(git(repo, "rev-parse", "HEAD")).toBe(headBefore);
      }),
  );
});

describe("fastForwardTargetToWorktree", () => {
  it.effect(
    "refuses to merge into the wrong branch when a checkout switches at the write boundary",
    () =>
      Effect.gen(function* () {
        initRepo();
        const initial = git(repo, "rev-parse", "HEAD");
        const item = makeItemWorktree();
        write(item, "app.txt", "approved change\n");
        git(item, "commit", "-am", "item");
        const candidate = git(item, "rev-parse", "HEAD");
        const switchingRunner: VibeGitRunner = {
          ...runner,
          run: (cwd, args, options) =>
            runner.run(cwd, args, options).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (
                    NodeFS.realpathSync(cwd) === NodeFS.realpathSync(repo) &&
                    args[0] === "rev-parse" &&
                    args.includes("HEAD") &&
                    args.includes("index")
                  )
                    git(repo, "switch", "-c", "other");
                }),
              ),
            ),
        };
        const result = yield* fastForwardTargetToWorktree(switchingRunner, {
          root: repo,
          worktree: item,
          targetBranch: "main",
          expectedItemCommit: candidate,
          expectedTargetCommit: initial,
        });
        expect(result).toMatchObject({ kind: "target-moved" });
        expect(git(repo, "rev-parse", "main", "other")).toBe(`${initial}\n${initial}`);
        expect(git(repo, "status", "--short")).toBe("");
        expect(read(repo, "app.txt")).toBe("line one\nline two\n");
      }),
  );

  it.effect("returns blocked when another Git process holds HEAD.lock on the target checkout", () =>
    Effect.gen(function* () {
      initRepo();
      const initial = git(repo, "rev-parse", "HEAD");
      const item = makeItemWorktree();
      write(item, "app.txt", "approved change\n");
      git(item, "commit", "-am", "item");
      const candidate = git(item, "rev-parse", "HEAD");
      const headLockPath = NodePath.join(repo, ".git", "HEAD.lock");
      NodeFS.writeFileSync(headLockPath, "");
      try {
        const result = yield* fastForwardTargetToWorktree(runner, {
          root: repo,
          worktree: item,
          targetBranch: "main",
          expectedItemCommit: candidate,
          expectedTargetCommit: initial,
        });
        expect(result.kind).toBe("blocked");
        if (result.kind === "blocked") {
          expect(result.detail).toContain("lock");
        }
      } finally {
        NodeFS.rmSync(headLockPath, { force: true });
      }
    }),
  );
  it.effect("locks the checked-out branch and index during the tree write", () =>
    Effect.gen(function* () {
      initRepo();
      const original = git(repo, "rev-parse", "HEAD");
      git(repo, "branch", "other");
      const item = makeItemWorktree();
      write(item, "app.txt", "approved change\n");
      git(item, "commit", "-am", "item");
      const candidate = git(item, "rev-parse", "HEAD");
      let attempted = false;
      const racingRunner: VibeGitRunner = {
        ...runner,
        run: (cwd, args, options) =>
          Effect.sync(() => {
            if (NodeFS.realpathSync(cwd) === NodeFS.realpathSync(repo) && args[0] === "read-tree") {
              attempted = true;
              expect(runGit(repo, ["switch", "other"]).exitCode).not.toBe(0);
              expect(
                runGit(item, ["update-ref", "refs/heads/main", candidate, original]).exitCode,
              ).not.toBe(0);
              expect(git(repo, "rev-parse", "HEAD")).toBe(original);
            }
          }).pipe(Effect.andThen(runner.run(cwd, args, options))),
      };
      const result = yield* fastForwardTargetToWorktree(racingRunner, {
        root: repo,
        worktree: item,
        targetBranch: "main",
        expectedItemCommit: candidate,
        expectedTargetCommit: original,
      });
      expect(attempted).toBe(true);
      expect(result).toMatchObject({ kind: "landed", commit: candidate });
      expect(git(repo, "rev-parse", "main", "other")).toBe(`${candidate}\n${original}`);
      expect(read(repo, "app.txt")).toBe("approved change\n");
      expect(git(repo, "status", "--short")).toBe("");
    }),
  );

  it.effect("does not alter the checkout if Git cannot reserve the target ref", () =>
    Effect.gen(function* () {
      initRepo();
      const original = git(repo, "rev-parse", "HEAD");
      const item = makeItemWorktree();
      write(item, "app.txt", "approved change\n");
      git(item, "commit", "-am", "item");
      const candidate = git(item, "rev-parse", "HEAD");
      const lock = NodePath.join(repo, ".git", "refs", "heads", "main.lock");
      NodeFS.writeFileSync(lock, "fixture lock", { flag: "wx" });
      const result = yield* fastForwardTargetToWorktree(runner, {
        root: repo,
        worktree: item,
        targetBranch: "main",
        expectedItemCommit: candidate,
        expectedTargetCommit: original,
      });
      expect(result.kind).toBe("blocked");
      expect(read(repo, "app.txt")).toBe("line one\nline two\n");
      expect(git(repo, "status", "--short")).toBe("");
      expect(NodeFS.readFileSync(lock, "utf8")).toBe("fixture lock");
    }),
  );

  it.effect(
    "refreshes a stale target stat cache before read-tree so unmodified files still fast-forward",
    () =>
      Effect.gen(function* () {
        initRepo();
        const original = git(repo, "rev-parse", "HEAD");
        const item = makeItemWorktree();
        write(item, "app.txt", "approved change\n");
        git(item, "commit", "-am", "item");
        const candidate = git(item, "rev-parse", "HEAD");

        // Bump mtime/atime without changing content so Git's raw index stat cache
        // goes stale (`read-tree -m -u` alone would fail with "not uptodate").
        const targetFile = NodePath.join(repo, "app.txt");
        const stat = NodeFS.statSync(targetFile);
        const bumpedSeconds = stat.mtimeMs / 1000 + 60;
        NodeFS.utimesSync(targetFile, bumpedSeconds, bumpedSeconds);

        const result = yield* fastForwardTargetToWorktree(runner, {
          root: repo,
          worktree: item,
          targetBranch: "main",
          expectedItemCommit: candidate,
          expectedTargetCommit: original,
        });

        expect(result).toMatchObject({ kind: "landed", commit: candidate });
        expect(git(repo, "rev-parse", "HEAD")).toBe(candidate);
        expect(read(repo, "app.txt")).toBe("approved change\n");
        expect(git(repo, "status", "--short")).toBe("");
      }),
  );

  it.effect(
    "reports a friendly message and preserves local edits when the checked-out target has overlapping uncommitted changes",
    () =>
      Effect.gen(function* () {
        initRepo();
        const original = git(repo, "rev-parse", "HEAD");
        const item = makeItemWorktree();
        write(item, "app.txt", "approved change\n");
        git(item, "commit", "-am", "item");
        const candidate = git(item, "rev-parse", "HEAD");

        write(repo, "app.txt", "local uncommitted work\n");

        const result = yield* fastForwardTargetToWorktree(runner, {
          root: repo,
          worktree: item,
          targetBranch: "main",
          expectedItemCommit: candidate,
          expectedTargetCommit: original,
        });

        expect(result.kind).toBe("blocked");
        if (result.kind === "blocked") {
          expect(result.detail).toContain("Cannot merge into main:");
          expect(result.detail).toContain("uncommitted local changes in app.txt");
          expect(result.detail).toContain("Commit, stash, or discard them");
          expect(result.detail).not.toContain("not uptodate");
        }
        expect(git(repo, "rev-parse", "HEAD")).toBe(original);
        expect(read(repo, "app.txt")).toBe("local uncommitted work\n");
      }),
  );

  it.effect(
    "reports a friendly message and preserves untracked files when they overlap the merge",
    () =>
      Effect.gen(function* () {
        initRepo();
        const original = git(repo, "rev-parse", "HEAD");
        const item = makeItemWorktree();
        write(item, "fresh.txt", "from branch\n");
        git(item, "add", "fresh.txt");
        git(item, "commit", "-m", "add fresh file");
        const candidate = git(item, "rev-parse", "HEAD");

        write(repo, "fresh.txt", "local untracked file\n");

        const result = yield* fastForwardTargetToWorktree(runner, {
          root: repo,
          worktree: item,
          targetBranch: "main",
          expectedItemCommit: candidate,
          expectedTargetCommit: original,
        });

        expect(result.kind).toBe("blocked");
        if (result.kind === "blocked") {
          expect(result.detail).toContain("Cannot merge into main:");
          expect(result.detail).toContain("untracked files in the checked-out workspace");
          expect(result.detail).toContain("fresh.txt");
          expect(result.detail).toContain("Move, commit, or remove them");
        }
        expect(git(repo, "rev-parse", "HEAD")).toBe(original);
        expect(read(repo, "fresh.txt")).toBe("local untracked file\n");
      }),
  );

  it("formats read-tree plumbing diagnostics cleanly across single, mixed, truncated, and fallback cases", () => {
    const single = formatCheckedOutAdvanceError("refs/heads/main", {
      exitCode: 128,
      stdout: "",
      stderr: "error: Entry 'src/shaders/core.cginc' not uptodate. Cannot merge.\n",
    });
    expect(single).toBe(
      "Cannot merge into main: the checked-out workspace has uncommitted local changes in src/shaders/core.cginc. Commit, stash, or discard them in the target checkout, then retry.",
    );

    const mixed = formatCheckedOutAdvanceError("refs/heads/dev", {
      exitCode: 128,
      stdout: "",
      stderr: [
        "error: Entry 'a.ts' would be overwritten by merge.",
        "error: Entry 'a.ts' not uptodate. Cannot merge.",
        "error: Untracked working tree file 'b.ts' would be overwritten by merge.",
      ].join("\n"),
    });
    expect(mixed).toContain("Cannot merge into dev:");
    expect(mixed).toContain("local changes and untracked files");
    expect(mixed).toContain("a.ts, b.ts");
    expect(mixed).toContain("Commit, stash, or move them");

    const many = formatCheckedOutAdvanceError("refs/heads/main", {
      exitCode: 128,
      stdout: "",
      stderr: [
        "error: Entry 'packages/one/deep/nested/path/file-one.ts' not uptodate. Cannot merge.",
        "error: Entry 'packages/two/deep/nested/path/file-two.ts' not uptodate. Cannot merge.",
        "error: Entry 'packages/three/deep/nested/path/file-three.ts' not uptodate. Cannot merge.",
        "error: Entry 'packages/four/deep/nested/path/file-four.ts' not uptodate. Cannot merge.",
        "error: Entry 'packages/five/deep/nested/path/file-five.ts' not uptodate. Cannot merge.",
      ].join("\n"),
    });
    expect(many).toContain("and ");
    expect(many).toContain("more.");
    expect(many).toContain("Commit, stash, or discard them in the target checkout, then retry.");

    const fallback = formatCheckedOutAdvanceError("refs/heads/main", {
      exitCode: 128,
      stdout: "",
      stderr: "hint: ignore me\nfatal: Not possible to fast-forward, aborting.\n",
    });
    expect(fallback).toBe("fatal: Not possible to fast-forward, aborting.");
  });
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

  it.effect("preserves initialized submodules even when Git reports the parent clean", () =>
    Effect.gen(function* () {
      initRepo();
      const subOrigin = NodePath.join(scratch, "sub-origin");
      NodeFS.mkdirSync(subOrigin, { recursive: true });
      git(subOrigin, "init", "--initial-branch=main");
      git(subOrigin, "config", "user.email", "test@example.com");
      git(subOrigin, "config", "user.name", "Test");
      git(subOrigin, "config", "commit.gpgsign", "false");
      write(subOrigin, "lib.txt", "v1\n");
      git(subOrigin, "add", "--all");
      git(subOrigin, "commit", "--message", "init sub");

      git(repo, "-c", "protocol.file.allow=always", "submodule", "add", subOrigin, "deps/sub");
      git(repo, "commit", "--message", "add submodule");

      const dirtyWt = addWorktree({
        cwd: repo,
        baseBranch: "main",
        branch: "vibe/item-sub-dirty",
      });
      git(
        dirtyWt,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "update",
        "--init",
        "--recursive",
      );
      write(dirtyWt, "deps/sub/uncommitted.txt", "wip\n");

      const dirtyResult = yield* cleanUpVibeItemDetailed(runner, {
        root: repo,
        worktree: dirtyWt,
        branch: "vibe/item-sub-dirty",
      });
      expect(dirtyResult.worktreeRemoved).toBe(false);
      expect(NodeFS.existsSync(dirtyWt)).toBe(true);

      // Remove the dirty file so the submodule is clean, then retry cleanup.
      NodeFS.rmSync(NodePath.join(dirtyWt, "deps/sub/uncommitted.txt"));
      const cleanResult = yield* cleanUpVibeItemDetailed(runner, {
        root: repo,
        worktree: dirtyWt,
        branch: "vibe/item-sub-dirty",
      });
      expect(cleanResult.worktreeRemoved).toBe(false);
      expect(NodeFS.existsSync(dirtyWt)).toBe(true);
    }),
  );

  it.effect(
    "marks clean merged Vibe orphans and empty leftover dirs auto-removable while protecting dirty, unmerged, and active worktrees",
    () =>
      Effect.gen(function* () {
        initRepo();
        const worktreesRoot = NodePath.join(scratch, "managed-worktrees");
        const repoBucket = NodePath.join(worktreesRoot, NodePath.basename(repo));
        NodeFS.mkdirSync(repoBucket, { recursive: true });

        const cleanOrphan = NodePath.join(repoBucket, "vibe-clean-orphan");
        const emptyLeftover = NodePath.join(repoBucket, "vibe-empty-leftover");
        const dirtyOrphan = NodePath.join(repoBucket, "vibe-dirty-orphan");
        const unmergedOrphan = NodePath.join(repoBucket, "vibe-unmerged-orphan");
        const activeWt = NodePath.join(repoBucket, "vibe-active-item");

        git(repo, "worktree", "add", "-b", "vibe/clean-orphan", cleanOrphan, "main");
        NodeFS.mkdirSync(emptyLeftover, { recursive: true });
        git(repo, "worktree", "add", "-b", "vibe/dirty-orphan", dirtyOrphan, "main");
        write(dirtyOrphan, "wip.txt", "dirty\n");
        git(repo, "worktree", "add", "-b", "vibe/unmerged-orphan", unmergedOrphan, "main");
        write(unmergedOrphan, "unmerged.txt", "unmerged\n");
        git(unmergedOrphan, "add", "--all");
        git(unmergedOrphan, "commit", "--message", "unmerged");
        git(repo, "worktree", "add", "-b", "vibe/active-item", activeWt, "main");

        const result = yield* inspectOrphanedVibeWorktrees(runner, {
          root: repo,
          worktreesDir: worktreesRoot,
          baseBranch: "main",
          trackedWorktreePaths: new Set([activeWt]),
        });
        expect(result).toHaveLength(4);
        expect(result.find((e) => e.worktreePath === cleanOrphan)?.removableCleanly).toBe(true);
        expect(result.find((e) => e.worktreePath === emptyLeftover)?.removableCleanly).toBe(true);
        expect(result.find((e) => e.worktreePath === dirtyOrphan)?.removableCleanly).toBe(false);
        expect(result.find((e) => e.worktreePath === unmergedOrphan)?.removableCleanly).toBe(false);

        const removedClean = yield* cleanUpOrphanedVibeWorktree(runner, {
          root: repo,
          worktree: cleanOrphan,
          branch: "vibe/clean-orphan",
          baseBranch: "main",
          stillInactive: Effect.succeed(true),
        });
        expect(removedClean.worktreeRemoved).toBe(true);
        expect(removedClean.branchDeleted).toBe(true);
        expect(NodeFS.existsSync(cleanOrphan)).toBe(false);

        const removedEmpty = yield* cleanUpOrphanedVibeWorktree(runner, {
          root: repo,
          worktree: emptyLeftover,
          branch: null,
          baseBranch: "main",
        });
        expect(removedEmpty.worktreeRemoved).toBe(true);
        expect(NodeFS.existsSync(emptyLeftover)).toBe(false);

        // Partial locked worktree from a failed/timed-out setup is unlocked and removed cleanly.
        const lockedStub = NodePath.join(repoBucket, "vibe-locked-stub");
        git(
          repo,
          "worktree",
          "add",
          "--lock",
          "--reason",
          "initializing",
          "-b",
          "vibe/locked-stub",
          lockedStub,
          "main",
        );
        yield* cleanUpPartialVibeWorktree(runner, {
          root: repo,
          branch: "vibe/locked-stub",
          baseBranch: "main",
        });
        expect(NodeFS.existsSync(lockedStub)).toBe(false);
        expect(git(repo, "branch", "--list", "vibe/locked-stub")).toBe("");

        expect(NodeFS.existsSync(dirtyOrphan)).toBe(true);
        expect(NodeFS.existsSync(unmergedOrphan)).toBe(true);
        expect(NodeFS.existsSync(activeWt)).toBe(true);
      }),
  );

  it.effect("requires fresh confirmation when a target rewind leaves the same HEAD unmerged", () =>
    Effect.gen(function* () {
      initRepo();
      const original = git(repo, "rev-parse", "HEAD");
      git(repo, "commit", "--allow-empty", "-m", "Landed change");
      git(repo, "branch", "target");
      const worktree = makeItemWorktree();
      const input = { root: repo, worktree, branch: "vibe/item-1", baseBranch: "target" };
      write(worktree, "local.tmp", "keep");
      const inspected = yield* inspectVibeWorktreeCleanupStatus(runner, {
        ...input,
        requireMergedAncestor: true,
      });
      expect(inspected.reason).toBe("uncommitted-changes");
      git(repo, "branch", "-f", "target", original);
      const rejected = yield* forceRemoveVibeWorktreeDetailed(runner, {
        ...input,
        discardTokens: new Set([inspected.discard!.token]),
      });
      expect(rejected.worktreeRemoved).toBe(false);
      expect(read(worktree, "local.tmp")).toBe("keep");
    }),
  );

  it.effect("keeps a branch advanced during confirmed worktree removal", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      const input = { root: repo, worktree, branch: "vibe/item-1", baseBranch: "main" };
      write(worktree, "local.tmp", "local");
      const inspected = yield* inspectVibeWorktreeCleanupStatus(runner, {
        ...input,
        requireMergedAncestor: true,
      });
      const racing: VibeGitRunner = {
        ...runner,
        run: (cwd, args, options) => {
          if (args[0] === "worktree" && args[1] === "remove")
            git(worktree, "commit", "--allow-empty", "-m", "Concurrent change");
          return runner.run(cwd, args, options);
        },
      };
      const result = yield* forceRemoveVibeWorktreeDetailed(racing, {
        ...input,
        discardTokens: new Set([inspected.discard!.token]),
      });
      expect(result.worktreeRemoved).toBe(true);
      expect(result.branchDeleted).toBe(false);
      expect(git(repo, "log", "-1", "--format=%s", input.branch)).toBe("Concurrent change");
    }),
  );

  it.effect("keeps late ignored files created while checking inactivity", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(repo, ".git/info/exclude", ".env\n");
      // Creating a file inside an existing subdirectory leaves the checkout
      // root's timestamps unchanged. Only the final Git status sees that write.
      NodeFS.mkdirSync(NodePath.join(worktree, "nested"));
      for (const local of [".env", "nested/.env"]) {
        const result = yield* cleanUpVibeItemDetailed(runner, {
          root: repo,
          worktree,
          branch: "vibe/item-1",
          baseBranch: "main",
          stillInactive: Effect.sync(() => {
            write(worktree, local, "local settings");
            return true;
          }),
        });
        expect(result.worktreeRemoved).toBe(false);
        expect(read(worktree, local)).toBe("local settings");
        NodeFS.unlinkSync(NodePath.join(worktree, local));
      }
    }),
  );

  for (const mode of ["clean", "shipped cache", "confirmed discard"]) {
    it.effect(
      `keeps an unrelated ignored file created at the final inactivity check (${mode})`,
      () =>
        Effect.gen(function* () {
          initRepo();
          const worktree = makeItemWorktree();
          const input = { root: repo, worktree, branch: "vibe/item-1", baseBranch: "main" };
          const head = git(repo, "rev-parse", input.branch);
          write(repo, ".git/info/exclude", ".cache/\n.env\n");
          NodeFS.mkdirSync(NodePath.join(worktree, "config"));
          if (mode === "shipped cache") {
            if (
              !NodeFS.existsSync("/usr/bin/python3") ||
              !(NodeFS.existsSync("/usr/sbin/lsof") || NodeFS.existsSync("/usr/bin/lsof"))
            )
              return;
            NodeFS.mkdirSync(NodePath.join(worktree, ".cache"), { mode: 0o700 });
            write(
              worktree,
              ".cache/state.tsbuildinfo",
              yield* encodeUnknownJson({
                version: "5.7.0",
                fileNames: ["app.ts"],
                fileInfos: ["a".repeat(64)],
              }),
            );
          }
          let checks = 0;
          const stillInactive = Effect.sync(() => {
            // This changes neither the root directory nor a reviewed cache.
            if (++checks === 2) write(worktree, "config/.env", "private settings");
            return true;
          });
          const remove =
            mode === "confirmed discard"
              ? Effect.gen(function* () {
                  write(worktree, "local.tmp", "discard");
                  const inspected = yield* inspectVibeWorktreeCleanupStatus(runner, {
                    ...input,
                    requireMergedAncestor: true,
                  });
                  return yield* forceRemoveVibeWorktreeDetailed(runner, {
                    ...input,
                    stillInactive,
                    discardTokens: new Set([inspected.discard!.token]),
                  });
                })
              : cleanUpVibeItemDetailed(runner, { ...input, stillInactive, shippedCommit: head });
          const result = yield* remove;
          expect(checks).toBe(2);
          expect(result.worktreeRemoved).toBe(false);
          expect(result.branchDeleted).toBe(false);
          expect(read(worktree, "config/.env")).toBe("private settings");
          expect(git(repo, "rev-parse", input.branch)).toBe(head);
        }),
    );
  }

  it.effect(
    "rechecks shipped caches and activity even when Git reports the same ignored directory",
    () =>
      Effect.gen(function* () {
        initRepo();
        const worktree = makeItemWorktree();
        write(repo, ".git/info/exclude", ".cache/\n");
        NodeFS.mkdirSync(NodePath.join(worktree, ".cache"), { mode: 0o700 });
        const cache = ".cache/state.tsbuildinfo";
        const data = yield* encodeUnknownJson({
          version: "5.7.0",
          fileNames: ["app.ts"],
          fileInfos: ["a".repeat(64)],
        });
        write(worktree, cache, data);
        const input = {
          root: repo,
          worktree,
          branch: "vibe/item-1",
          baseBranch: "main",
          stillInactive: Effect.succeed(true),
        };
        expect((yield* cleanUpVibeItemDetailed(runner, input)).worktreeRemoved).toBe(false);
        const shipped = { ...input, shippedCommit: git(repo, "rev-parse", "HEAD") };
        write(worktree, ".cache/notes", "keep");
        expect((yield* cleanUpVibeItemDetailed(runner, shipped)).worktreeRemoved).toBe(false);
        NodeFS.unlinkSync(NodePath.join(worktree, ".cache/notes"));
        NodeFS.linkSync(NodePath.join(worktree, cache), NodePath.join(scratch, "alias"));
        expect((yield* cleanUpVibeItemDetailed(runner, shipped)).worktreeRemoved).toBe(false);
        NodeFS.unlinkSync(NodePath.join(scratch, "alias"));
        if (
          !NodeFS.existsSync("/usr/bin/python3") ||
          !(NodeFS.existsSync("/usr/sbin/lsof") || NodeFS.existsSync("/usr/bin/lsof"))
        )
          return;
        let checks = 0;
        let handle: number | undefined;
        try {
          const result = yield* cleanUpVibeItemDetailed(runner, {
            ...shipped,
            stillInactive: Effect.sync(() => {
              if (++checks === 2) handle = NodeFS.openSync(NodePath.join(worktree, cache), "r+");
              return true;
            }),
          });
          expect(handle).toBeDefined();
          expect(result.worktreeRemoved).toBe(false);
          expect(read(worktree, cache)).toBe(data);
        } finally {
          if (handle !== undefined) NodeFS.closeSync(handle);
        }
        for (const change of ["active", "new file", "overwrite"]) {
          let calls = 0;
          const result = yield* cleanUpVibeItemDetailed(runner, {
            ...shipped,
            stillInactive: Effect.sync(() => {
              if (++calls === 1) return true;
              if (change === "active") return false;
              write(worktree, change === "overwrite" ? cache : ".cache/notes", "keep");
              return true;
            }),
          });
          expect(result.worktreeRemoved).toBe(false);
          expect(calls, result.notes.join(" ")).toBe(2);
          if (change === "new file") {
            expect(read(worktree, ".cache/notes")).toBe("keep");
            NodeFS.unlinkSync(NodePath.join(worktree, ".cache/notes"));
          }
        }
        expect(read(worktree, cache)).toBe("keep");
      }),
  );

  it.effect("keeps a changed checkout identity after checking inactivity", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      const result = yield* cleanUpVibeItemDetailed(runner, {
        root: repo,
        worktree,
        branch: "vibe/item-1",
        baseBranch: "main",
        stillInactive: Effect.sync(() => {
          git(worktree, "switch", "-c", "personal");
          return true;
        }),
      });
      expect(result.worktreeRemoved).toBe(false);
      expect(git(worktree, "branch", "--show-current")).toBe("personal");
    }),
  );

  it.effect("fails closed on incomplete flag streams and handles split records", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      const inspect = (tail: string, stdoutTruncated = false) =>
        inspectVibeWorktreeCleanupStatus(
          {
            ...runner,
            run: (cwd, args, options) =>
              args[0] !== "ls-files"
                ? runner.run(cwd, args, options)
                : Effect.sync(() => {
                    for (const part of ["H", " ", "a\nb", "\0H ", tail])
                      options?.consumeStdout?.(Buffer.from(part));
                    return { exitCode: 0, stdout: "", stderr: "", stdoutTruncated };
                  }),
          },
          { root: repo, worktree, branch: "vibe/item-1" },
        );
      expect((yield* inspect("end")).removableCleanly).toBe(false);
      expect((yield* inspect("end\0", true)).removableCleanly).toBe(false);
      expect((yield* inspect("end\0S file\0")).removableCleanly).toBe(false);
      expect((yield* inspect("end\0")).removableCleanly).toBe(true);
    }),
  );

  it.effect("retires a large clean index but detects a hidden flag beyond the capture limit", () =>
    Effect.gen(function* () {
      initRepo();
      // Empty blobs with long paths exceed 4 MiB without a large data fixture.
      const prefix = "x".repeat(205);
      const name = (n: number) => prefix + String(n).padStart(5, "0");
      const count = 20000;
      for (let i = 0; i < count; i++) write(repo, name(i), "");
      git(repo, "add", "--all");
      git(repo, "commit", "-q", "-m", "large index");
      const worktree = makeItemWorktree();
      const last = name(count - 1);
      expect(count * last.length).toBeGreaterThan(4 * 1024 ** 2);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const production = makeVibeGitRunner(driver);
      const input = { root: repo, worktree, branch: "vibe/item-1", baseBranch: "main" };
      git(worktree, "update-index", "--assume-unchanged", last);
      write(worktree, last, "hidden change");
      expect((yield* cleanUpVibeItemDetailed(production, input)).worktreeRemoved).toBe(false);
      expect(read(worktree, last)).toBe("hidden change");
      git(worktree, "update-index", "--no-assume-unchanged", last);
      git(worktree, "restore", last);
      expect((yield* cleanUpVibeItemDetailed(production, input)).worktreeRemoved).toBe(true);
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "vibe-git-index-test-" })),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect(
    "preserves ignored recovery files, changed branch identity and commits outside the target",
    () =>
      Effect.gen(function* () {
        initRepo();
        const worktree = makeItemWorktree();
        const input = { root: repo, worktree, branch: "vibe/item-1", baseBranch: "main" };
        write(repo, ".git/info/exclude", ".env\n");
        write(worktree, ".env", "keep");
        expect((yield* cleanUpVibeItemDetailed(runner, input)).worktreeRemoved).toBe(false);
        expect(read(worktree, ".env")).toBe("keep");
        NodeFS.unlinkSync(NodePath.join(worktree, ".env"));
        git(worktree, "update-index", "--assume-unchanged", "app.txt");
        write(worktree, "app.txt", "hidden edit");
        expect((yield* cleanUpVibeItemDetailed(runner, input)).worktreeRemoved).toBe(false);
        expect(read(worktree, "app.txt")).toBe("hidden edit");
        git(worktree, "update-index", "--no-assume-unchanged", "app.txt");
        git(worktree, "restore", "app.txt");
        git(repo, "worktree", "lock", worktree);
        expect((yield* cleanUpVibeItemDetailed(runner, input)).worktreeRemoved).toBe(false);
        git(repo, "worktree", "unlock", worktree);
        git(worktree, "switch", "-c", "personal");
        expect((yield* cleanUpVibeItemDetailed(runner, input)).worktreeRemoved).toBe(false);
        git(worktree, "switch", input.branch);
        git(worktree, "commit", "--allow-empty", "-m", "local");
        expect((yield* cleanUpVibeItemDetailed(runner, input)).worktreeRemoved).toBe(false);
        expect(NodeFS.existsSync(worktree)).toBe(true);
      }),
  );

  it.effect(
    "inspects clean, dirty, unmerged, and missing worktrees and force-removes confirmed dirty worktrees safely",
    () =>
      Effect.gen(function* () {
        initRepo();
        const worktreesRoot = NodePath.join(scratch, "managed-worktrees");
        const repoBucket = NodePath.join(worktreesRoot, NodePath.basename(repo));
        NodeFS.mkdirSync(repoBucket, { recursive: true });

        const cleanWt = NodePath.join(repoBucket, "vibe-inspect-clean");
        const dirtyWt = NodePath.join(repoBucket, "vibe-inspect-dirty");
        const unmergedWt = NodePath.join(repoBucket, "vibe-inspect-unmerged");
        const missingWt = NodePath.join(repoBucket, "vibe-inspect-missing");

        git(repo, "worktree", "add", "-b", "vibe/inspect-clean", cleanWt, "main");
        git(repo, "worktree", "add", "-b", "vibe/inspect-dirty", dirtyWt, "main");
        NodeFS.mkdirSync(NodePath.join(dirtyWt, "dist"), { recursive: true });
        write(repo, ".git/info/exclude", "dist/\n");
        write(dirtyWt, "app.txt", "edited\n");
        write(dirtyWt, "dist/output.js", "artifact\n");
        write(dirtyWt, "notes.tmp", "temp\n");
        git(repo, "worktree", "add", "-b", "vibe/inspect-unmerged", unmergedWt, "main");
        write(unmergedWt, "feature.txt", "ahead of main\n");
        git(unmergedWt, "add", "--all");
        git(unmergedWt, "commit", "--message", "unmerged work");

        const cleanStatus = yield* inspectVibeWorktreeCleanupStatus(runner, {
          root: repo,
          worktree: cleanWt,
          baseBranch: "main",
        });
        expect(cleanStatus.removableCleanly).toBe(true);
        expect(cleanStatus.reason).toBeNull();
        expect(cleanStatus.cause).toBeNull();

        const dirtyStatus = yield* inspectVibeWorktreeCleanupStatus(runner, {
          root: repo,
          worktree: dirtyWt,
          branch: "vibe/inspect-dirty",
          requireMergedAncestor: true,
          baseBranch: "main",
        });
        expect(dirtyStatus.removableCleanly).toBe(false);
        expect(dirtyStatus.reason).toBe("uncommitted-changes");
        expect(dirtyStatus.cause).toBe("local-changes");
        expect(dirtyStatus.ignoredFileCount).toBe(1);
        expect(dirtyStatus.detail).toContain("1 tracked edit, 1 untracked, 1 ignored");
        expect(dirtyStatus.dirtyFiles).toEqual(
          expect.arrayContaining(["Ignored · dist/", "notes.tmp", "app.txt"]),
        );

        write(repo, ".git/info/exclude", "dist/\n.env\n");
        write(unmergedWt, "app.txt", "edited\n");
        write(unmergedWt, ".env", "local\n");
        const unmergedStatus = yield* inspectVibeWorktreeCleanupStatus(runner, {
          root: repo,
          worktree: unmergedWt,
          baseBranch: "main",
          requireMergedAncestor: true,
        });
        expect(unmergedStatus.removableCleanly).toBe(false);
        expect(unmergedStatus.reason).toBe("unmerged-commits");
        expect(unmergedStatus.dirtyFileCount).toBe(2);
        expect(unmergedStatus.ignoredFileCount).toBe(1);
        expect(unmergedStatus.detail).toContain("1 tracked edit, 1 ignored");
        expect(unmergedStatus.dirtyFiles).toEqual(["app.txt", "Ignored · .env"]);

        const missingStatus = yield* inspectVibeWorktreeCleanupStatus(runner, {
          root: repo,
          worktree: missingWt,
          baseBranch: "main",
        });
        expect(missingStatus.removableCleanly).toBe(false);

        // Force-removal refuses to touch the main repository checkout.
        const refusedRoot = yield* forceRemoveVibeWorktreeDetailed(runner, {
          root: repo,
          worktree: repo,
          branch: "main",
          baseBranch: "main",
          discardTokens: new Set([]),
        });
        expect(refusedRoot.worktreeRemoved).toBe(false);
        expect(NodeFS.existsSync(repo)).toBe(true);

        // Explicit force-removal cleans up the confirmed dirty worktree and its vibe/* branch.
        const forced = yield* forceRemoveVibeWorktreeDetailed(runner, {
          root: repo,
          worktree: dirtyWt,
          branch: "vibe/inspect-dirty",
          baseBranch: "main",
          discardTokens: new Set([dirtyStatus.discard!.token]),
        });
        expect(forced.worktreeRemoved).toBe(true);
        expect(forced.branchDeleted).toBe(true);
        expect(NodeFS.existsSync(dirtyWt)).toBe(false);
        expect(git(repo, "branch", "--list", "vibe/inspect-dirty")).toBe("");
      }),
  );

  it.effect(
    "excludes cross-repo basename collisions, symlinked/nested tracked paths, protected branches/item prefixes, and reports full dirtyFileCount",
    () =>
      Effect.gen(function* () {
        initRepo();
        // Second distinct repository sharing the exact same directory basename ("repo")
        const secondParent = NodePath.join(scratch, "other-org");
        const secondRepo = NodePath.join(secondParent, NodePath.basename(repo));
        NodeFS.mkdirSync(secondRepo, { recursive: true });
        git(secondRepo, "init", "--initial-branch=main");
        git(secondRepo, "config", "user.name", "Test Author");
        git(secondRepo, "config", "user.email", "work@example.com");
        git(secondRepo, "config", "commit.gpgsign", "false");
        write(secondRepo, "other.txt", "repo two\n");
        git(secondRepo, "add", "--all");
        git(secondRepo, "commit", "--message", "initial other");

        const realWorktreesRoot = NodePath.join(scratch, "real-worktrees");
        const symlinkWorktreesRoot = NodePath.join(scratch, "link-worktrees");
        const repoBucket = NodePath.join(realWorktreesRoot, NodePath.basename(repo));
        NodeFS.mkdirSync(repoBucket, { recursive: true });
        NodeFS.symlinkSync(realWorktreesRoot, symlinkWorktreesRoot);

        // 1. Worktree belonging to the OTHER repository in the same basename bucket.
        const otherRepoWt = NodePath.join(repoBucket, "vibe-other-repo-11112222");
        git(secondRepo, "worktree", "add", "-b", "vibe/other-repo-11112222", otherRepoWt, "main");
        write(otherRepoWt, "wip.txt", "belongs to other repo\n");

        // 2. Worktree tracked via symlinked path + nested subdirectory (monorepo thread).
        const nestedTrackedWt = NodePath.join(repoBucket, "vibe-nested-tracked-33334444");
        git(repo, "worktree", "add", "-b", "vibe/nested-tracked-33334444", nestedTrackedWt, "main");
        NodeFS.mkdirSync(NodePath.join(nestedTrackedWt, "apps", "web"), { recursive: true });
        const trackedViaSymlinkSubdir = NodePath.join(
          symlinkWorktreesRoot,
          NodePath.basename(repo),
          "vibe-nested-tracked-33334444",
          "apps",
          "web",
        );

        // 3. Worktree whose itemId prefix / branch is protected (e.g. mid-setup before worktreePath saved).
        const midSetupWt = NodePath.join(repoBucket, "vibe-large-checkout-abcd1234");
        git(repo, "worktree", "add", "-b", "vibe/large-checkout-abcd1234", midSetupWt, "main");
        write(midSetupWt, "partial.tmp", "in progress\n");

        // 4. Genuine orphan with > 8 dirty files (verifies dirtyFileCount vs sampled dirtyFiles).
        const genuineOrphanWt = NodePath.join(repoBucket, "vibe-true-orphan-99998888");
        git(repo, "worktree", "add", "-b", "vibe/true-orphan-99998888", genuineOrphanWt, "main");
        for (let idx = 0; idx < 12; idx += 1) {
          write(genuineOrphanWt, `dirty-${String(idx).padStart(2, "0")}.txt`, `file ${idx}\n`);
        }

        const trackedPaths = new Set([trackedViaSymlinkSubdir]);
        const protectedItemIdPrefixes = new Set([vibeItemIdSuffix("abcd1234-5678-90ab-cdef")]);

        const count = yield* countOrphanedVibeWorktreeDirs({
          root: repo,
          worktreesDir: symlinkWorktreesRoot,
          trackedWorktreePaths: trackedPaths,
          protectedItemIdPrefixes,
        });
        expect(count).toBe(1);

        const inspected = yield* inspectOrphanedVibeWorktrees(runner, {
          root: repo,
          worktreesDir: symlinkWorktreesRoot,
          baseBranch: "main",
          trackedWorktreePaths: trackedPaths,
          protectedItemIdPrefixes,
        });
        expect(inspected).toHaveLength(1);
        expect(inspected[0]?.itemId).toBeNull();
        expect(inspected[0]?.reason).toBe("uncommitted-changes");
        expect(inspected[0]?.dirtyFiles).toHaveLength(8);
        expect(inspected[0]?.dirtyFileCount).toBe(12);

        expect(NodeFS.existsSync(otherRepoWt)).toBe(true);
        expect(NodeFS.existsSync(nestedTrackedWt)).toBe(true);
        expect(NodeFS.existsSync(midSetupWt)).toBe(true);

        // forceRemoveVibeWorktreeDetailed must refuse to delete the other repository's worktree even inside worktreesDir.
        const refusedOtherRepo = yield* forceRemoveVibeWorktreeDetailed(runner, {
          root: repo,
          worktree: otherRepoWt,
          branch: null,
          baseBranch: "main",
          discardTokens: new Set([]),
        });
        expect(refusedOtherRepo.worktreeRemoved).toBe(false);
        expect(refusedOtherRepo.notes.join(" ")).toContain("different Git repository");
        expect(NodeFS.existsSync(otherRepoWt)).toBe(true);
      }),
  );

  it.effect(
    "allows benign Git admin metadata and missing index while keeping assume-unchanged, skip-worktree, and merge conflicts accurately diagnosed and discardable",
    () =>
      Effect.gen(function* () {
        initRepo();

        // 1. Benign Git admin entries (completed AUTO_MERGE/MERGE_MSG/SQUASH_MSG,
        // fsmonitor--daemon, sharedindex.<hex>) must pass verification and auto-clean.
        const benignWt = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/benign-admin",
        });
        const benignAdmin = git(benignWt, "rev-parse", "--absolute-git-dir");
        write(benignAdmin, "AUTO_MERGE", "abc123\n");
        write(benignAdmin, "MERGE_MSG", "Completed merge\n");
        write(benignAdmin, "SQUASH_MSG", "Completed squash\n");
        write(benignAdmin, `sharedindex.${"a".repeat(40)}`, "base");
        NodeFS.mkdirSync(NodePath.join(benignAdmin, "fsmonitor--daemon"), { recursive: true });
        const benignStatus = yield* inspectVibeWorktreeCleanupStatus(runner, {
          root: repo,
          worktree: benignWt,
          branch: "vibe/benign-admin",
          baseBranch: "main",
          requireMergedAncestor: true,
        });
        expect(benignStatus.removableCleanly).toBe(true);
        const benignRemoved = yield* cleanUpVibeItemDetailed(runner, {
          root: repo,
          worktree: benignWt,
          branch: "vibe/benign-admin",
          baseBranch: "main",
        });
        expect(benignRemoved.worktreeRemoved).toBe(true);
        expect(benignRemoved.branchDeleted).toBe(true);

        // 2. Missing admin/index (e.g. --no-checkout) must not falsely report index flags.
        const noIndexWt = NodePath.join(scratch, "wt-no-index");
        git(repo, "worktree", "add", "--no-checkout", "-b", "vibe/no-index", noIndexWt, "main");
        const noIndexStatus = yield* inspectVibeWorktreeCleanupStatus(runner, {
          root: repo,
          worktree: noIndexWt,
          branch: "vibe/no-index",
          baseBranch: "main",
          requireMergedAncestor: true,
        });
        expect(noIndexStatus.detail).not.toContain("Git index flags");
        git(repo, "worktree", "remove", "--force", noIndexWt);
        git(repo, "branch", "-D", "vibe/no-index");

        // 3. Unresolved merge conflict (M entries in ls-files -v + MERGE_HEAD) must NOT
        // fail with an opaque index-flag listing error; it stays protected from auto-clean
        // while surfacing conflicted files and issuing a verifiable discard token.
        const conflictWt = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/merge-conflict",
        });
        write(conflictWt, "app.txt", "branch edit\n");
        git(conflictWt, "add", "app.txt");
        git(conflictWt, "commit", "-m", "branch conflict edit");
        write(repo, "app.txt", "main edit\n");
        git(repo, "add", "app.txt");
        git(repo, "commit", "-m", "main conflict edit");
        const mergeAttempt = runGit(conflictWt, ["merge", "main"]);
        expect(mergeAttempt.exitCode).not.toBe(0);

        const conflictStatus = yield* inspectVibeWorktreeCleanupStatus(runner, {
          root: repo,
          worktree: conflictWt,
          branch: "vibe/merge-conflict",
          baseBranch: "main",
          requireMergedAncestor: true,
          ownerId: "item-conflict",
        });
        expect(conflictStatus.removableCleanly).toBe(false);
        expect(conflictStatus.cause).toBe("git-state");
        expect(conflictStatus.detail).toContain("unfinished Git operation");
        expect(conflictStatus.detail).not.toContain("Git index flags");
        expect(conflictStatus.dirtyFiles).toContain("app.txt");
        expect(conflictStatus.discard?.token).toBeTruthy();

        const autoConflict = yield* cleanUpVibeItemDetailed(runner, {
          root: repo,
          worktree: conflictWt,
          branch: "vibe/merge-conflict",
          baseBranch: "main",
        });
        expect(autoConflict.worktreeRemoved).toBe(false);
        expect(NodeFS.existsSync(conflictWt)).toBe(true);

        const discardedConflict = yield* forceRemoveVibeWorktreeDetailed(runner, {
          root: repo,
          worktree: conflictWt,
          branch: "vibe/merge-conflict",
          baseBranch: "main",
          ownerId: "item-conflict",
          discardTokens: new Set([conflictStatus.discard!.token]),
        });
        expect(discardedConflict.worktreeRemoved).toBe(true);
        expect(discardedConflict.branchDeleted).toBe(true);
        expect(NodeFS.existsSync(conflictWt)).toBe(false);

        // 4. assume-unchanged and skip-worktree flags stay blocked from auto-clean, report
        // accurate diagnostics + sample flagged paths, refuse discard when locked, and discard
        // cleanly once unlocked and explicitly confirmed.
        const flaggedWt = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/flagged-index",
        });
        git(flaggedWt, "update-index", "--assume-unchanged", "app.txt");
        write(flaggedWt, "app.txt", "hidden local edit\n");

        const flaggedStatus = yield* inspectVibeWorktreeCleanupStatus(runner, {
          root: repo,
          worktree: flaggedWt,
          branch: "vibe/flagged-index",
          baseBranch: "main",
          requireMergedAncestor: true,
          ownerId: "item-flagged",
        });
        expect(flaggedStatus.removableCleanly).toBe(false);
        expect(flaggedStatus.reason).toBe("remove-failed");
        expect(flaggedStatus.cause).toBe("git-flags");
        expect(flaggedStatus.detail).toContain("assume-unchanged");
        expect(flaggedStatus.dirtyFiles).toContain("Assume-unchanged · app.txt");
        expect(flaggedStatus.dirtyFileCount).toBe(1);
        expect(flaggedStatus.discard?.token).toBeTruthy();

        // Locking the worktree after inspection must invalidate the discard token and block removal.
        git(repo, "worktree", "lock", flaggedWt);
        const lockedAttempt = yield* forceRemoveVibeWorktreeDetailed(runner, {
          root: repo,
          worktree: flaggedWt,
          branch: "vibe/flagged-index",
          baseBranch: "main",
          ownerId: "item-flagged",
          discardTokens: new Set([flaggedStatus.discard!.token]),
        });
        expect(lockedAttempt.worktreeRemoved).toBe(false);
        expect(NodeFS.existsSync(flaggedWt)).toBe(true);
        const lockedStatus = yield* inspectVibeWorktreeCleanupStatus(runner, {
          root: repo,
          worktree: flaggedWt,
          branch: "vibe/flagged-index",
          baseBranch: "main",
          requireMergedAncestor: true,
          ownerId: "item-flagged",
        });
        expect(lockedStatus.discard).toBeUndefined();
        expect(lockedStatus.cause).toBe("git-lock");
        expect(lockedStatus.detail).toContain("lock");

        git(repo, "worktree", "unlock", flaggedWt);
        const refreshedFlagged = yield* inspectVibeWorktreeCleanupStatus(runner, {
          root: repo,
          worktree: flaggedWt,
          branch: "vibe/flagged-index",
          baseBranch: "main",
          requireMergedAncestor: true,
          ownerId: "item-flagged",
        });
        expect(refreshedFlagged.discard?.token).toBeTruthy();
        const discardedFlagged = yield* forceRemoveVibeWorktreeDetailed(runner, {
          root: repo,
          worktree: flaggedWt,
          branch: "vibe/flagged-index",
          baseBranch: "main",
          ownerId: "item-flagged",
          discardTokens: new Set([refreshedFlagged.discard!.token]),
        });
        expect(discardedFlagged.worktreeRemoved).toBe(true);
        expect(discardedFlagged.branchDeleted).toBe(true);
        expect(NodeFS.existsSync(flaggedWt)).toBe(false);

        // 5. Orphaned detached disposable review worktrees (`vibe-review-*`) are recognized as
        // cleanly removable while active item prefixes remain protected.
        const worktreesRoot = NodePath.join(scratch, "managed-review-orphans");
        const bucket = NodePath.join(worktreesRoot, NodePath.basename(repo));
        NodeFS.mkdirSync(bucket, { recursive: true });
        const orphanReviewWt = NodePath.join(bucket, "vibe-review-11223344");
        const activeReviewWt = NodePath.join(bucket, "vibe-review-55667788");
        git(repo, "worktree", "add", "--detach", orphanReviewWt, "main");
        git(repo, "worktree", "add", "--detach", activeReviewWt, "main");

        const orphans = yield* inspectOrphanedVibeWorktrees(runner, {
          root: repo,
          worktreesDir: worktreesRoot,
          baseBranch: "main",
          trackedWorktreePaths: new Set([activeReviewWt]),
        });
        expect(orphans).toHaveLength(1);
        expect(orphans[0]?.worktreePath).toBe(orphanReviewWt);
        expect(orphans[0]?.removableCleanly).toBe(true);

        const removedReview = yield* cleanUpOrphanedVibeWorktree(runner, {
          root: repo,
          worktree: orphanReviewWt,
          branch: null,
          baseBranch: "main",
          stillInactive: Effect.succeed(true),
        });
        expect(removedReview.worktreeRemoved).toBe(true);
        expect(NodeFS.existsSync(orphanReviewWt)).toBe(false);
        expect(NodeFS.existsSync(activeReviewWt)).toBe(true);
      }),
  );

  it.effect(
    "auto-cleans finished dirty Vibe worktrees with tracked generated edits, ignored build directories, and .solla-cache logs while preserving sensitive secrets and post-ship unmerged commits",
    () =>
      Effect.gen(function* () {
        initRepo();
        NodeFS.mkdirSync(NodePath.join(repo, "generated"), { recursive: true });
        write(repo, "generated/plugin_registrant.cc", "// original generated\n");
        write(repo, ".gitignore", ".dart_tool/\ncustom-build-out/\n");
        git(repo, "add", "--all");
        git(repo, "commit", "--message", "add generated file and gitignore");
        const shippedCommit = git(repo, "rev-parse", "main");

        // 1. Shipped worktree with tracked generated edits, ignored build output,
        // and untracked .solla-cache logs cleans up automatically when allowFinishedDirty is enabled.
        const shippedWt = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/shipped-dirty-build",
        });
        write(shippedWt, "generated/plugin_registrant.cc", "// regenerated during build\n");
        NodeFS.mkdirSync(NodePath.join(shippedWt, ".dart_tool"), { recursive: true });
        write(shippedWt, ".dart_tool/package_config.json", '{"configVersion":2}\n');
        NodeFS.mkdirSync(NodePath.join(shippedWt, "custom-out"), { recursive: true });
        write(shippedWt, "custom-out/app.bin", "binary\n");
        NodeFS.mkdirSync(NodePath.join(shippedWt, ".solla-cache/build-verify/logs"), {
          recursive: true,
        });
        write(shippedWt, ".solla-cache/build-verify/logs/verify-1.txt", "ok\n");

        const inspectedShipped = yield* inspectVibeWorktreeCleanupStatus(runner, {
          root: repo,
          worktree: shippedWt,
          branch: "vibe/shipped-dirty-build",
          baseBranch: "main",
          requireMergedAncestor: true,
          shippedCommit,
          allowFinishedDirty: true,
          stillInactive: Effect.succeed(true),
        });
        expect(inspectedShipped.removableCleanly).toBe(true);
        expect(inspectedShipped.reason).toBeNull();

        const cleanedShipped = yield* cleanUpVibeItemDetailed(runner, {
          root: repo,
          worktree: shippedWt,
          branch: "vibe/shipped-dirty-build",
          baseBranch: "main",
          shippedCommit,
          allowFinishedDirty: true,
          stillInactive: Effect.succeed(true),
          retryDelaysMs: [],
        });
        expect(cleanedShipped.worktreeRemoved).toBe(true);
        expect(cleanedShipped.branchDeleted).toBe(true);
        expect(cleanedShipped.notes).toEqual([]);
        expect(NodeFS.existsSync(shippedWt)).toBe(false);
        expect(git(repo, "branch", "--list", "vibe/shipped-dirty-build")).toBe("");

        // 2. Sensitive local files (.env or nested ignored secrets) still block automatic cleanup.
        const secretWt = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/shipped-with-secret",
        });
        write(repo, ".git/info/exclude", "\nlocal-config/\n");
        write(secretWt, "generated/plugin_registrant.cc", "// regenerated\n");
        NodeFS.mkdirSync(NodePath.join(secretWt, "local-config"), { recursive: true });
        write(secretWt, "local-config/.env", "API_TOKEN=keep-me\n");
        const keptSecret = yield* cleanUpVibeItemDetailed(runner, {
          root: repo,
          worktree: secretWt,
          branch: "vibe/shipped-with-secret",
          baseBranch: "main",
          shippedCommit,
          allowFinishedDirty: true,
          stillInactive: Effect.succeed(true),
          retryDelaysMs: [],
        });
        expect(keptSecret.worktreeRemoved).toBe(false);
        const causeOf = (worktree: string, branch: string) =>
          Effect.map(
            inspectVibeWorktreeCleanupStatus(runner, {
              root: repo,
              worktree,
              branch,
              baseBranch: "main",
              ownerId: "item-shipped",
              shippedCommit,
              requireMergedAncestor: true,
              allowFinishedDirty: true,
              stillInactive: Effect.succeed(true),
            }),
            ({ cause }) => cause,
          );
        expect(yield* causeOf(secretWt, "vibe/shipped-with-secret")).toBe("sensitive-files");
        expect(keptSecret.notes.join(" ")).toContain("Sensitive local files");
        expect(NodeFS.existsSync(NodePath.join(secretWt, "local-config/.env"))).toBe(true);

        // 3. Post-ship manual unmerged commits stay protected unless allowUnmergedBranch is set.
        const postShipCommitWt = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/post-ship-commit",
        });
        write(postShipCommitWt, "manual.txt", "post-ship work\n");
        git(postShipCommitWt, "add", "manual.txt");
        git(postShipCommitWt, "commit", "--message", "post-ship local commit");
        const keptUnmerged = yield* cleanUpVibeItemDetailed(runner, {
          root: repo,
          worktree: postShipCommitWt,
          branch: "vibe/post-ship-commit",
          baseBranch: "main",
          shippedCommit,
          allowFinishedDirty: true,
          stillInactive: Effect.succeed(true),
          retryDelaysMs: [],
        });
        expect(keptUnmerged.worktreeRemoved).toBe(false);
        expect(yield* causeOf(postShipCommitWt, "vibe/post-ship-commit")).toBe("unlanded-commits");
        expect(NodeFS.existsSync(postShipCommitWt)).toBe(true);
      }),
  );

  it.effect(
    "auto-cleans superseded/deleted Vibe worktrees with unmerged commits and retries transient file-lock failures idempotently",
    () =>
      Effect.gen(function* () {
        initRepo();

        // 1. Superseded/deleted worktree with unmerged commits + dirty edits + .solla-cache logs
        // removes both the worktree and its unmerged temporary vibe/* branch cleanly.
        const supersededWt = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/superseded-recovery",
        });
        write(supersededWt, "recovery-attempt.txt", "superseded fix\n");
        git(supersededWt, "add", "recovery-attempt.txt");
        git(supersededWt, "commit", "--message", "superseded attempt");
        write(supersededWt, "app.txt", "local tracked edit\n");
        NodeFS.mkdirSync(NodePath.join(supersededWt, ".solla-cache/deploy-check/logs"), {
          recursive: true,
        });
        write(supersededWt, ".solla-cache/deploy-check/logs/artifact-digests.txt", "sha256\n");

        const cleanedSuperseded = yield* cleanUpVibeItemDetailed(runner, {
          root: repo,
          worktree: supersededWt,
          branch: "vibe/superseded-recovery",
          baseBranch: "main",
          allowFinishedDirty: true,
          allowUnmergedBranch: true,
          stillInactive: Effect.succeed(true),
          retryDelaysMs: [],
        });
        expect(cleanedSuperseded.worktreeRemoved).toBe(true);
        expect(cleanedSuperseded.branchDeleted).toBe(true);
        expect(cleanedSuperseded.notes).toEqual([]);
        expect(NodeFS.existsSync(supersededWt)).toBe(false);
        expect(git(repo, "branch", "--list", "vibe/superseded-recovery")).toBe("");

        // 2. Transient OS file-lock failures (e.g. Windows EBUSY/Permission denied) retry
        // automatically and succeed once the handle is released.
        const lockedWt = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/transient-lock",
        });
        write(lockedWt, "app.txt", "generated edit\n");
        const shippedCommit = git(repo, "rev-parse", "main");
        let removeCalls = 0;
        const flakyRunner: VibeGitRunner = {
          ...runner,
          run: (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "remove") {
              removeCalls += 1;
              if (removeCalls <= 2) {
                return Effect.succeed({
                  exitCode: 128,
                  stdout: "",
                  stderr:
                    "error: failed to delete 'build/output.dll': Permission denied (EBUSY: resource busy)",
                });
              }
            }
            return runner.run(cwd, args, options);
          },
        };
        const retried = yield* cleanUpVibeItemDetailed(flakyRunner, {
          root: repo,
          worktree: lockedWt,
          branch: "vibe/transient-lock",
          baseBranch: "main",
          shippedCommit,
          allowFinishedDirty: true,
          stillInactive: Effect.succeed(true),
          retryDelaysMs: [0, 0, 0],
        });
        expect(removeCalls).toBe(3);
        expect(retried.worktreeRemoved).toBe(true);
        expect(retried.branchDeleted).toBe(true);
        expect(NodeFS.existsSync(lockedWt)).toBe(false);
        expect(git(repo, "branch", "--list", "vibe/transient-lock")).toBe("");

        // 3. Persistent transient lock defers cleanly instead of falsely claiming removal,
        // and succeeds once the lock clears on a subsequent sweep (and stays idempotent after).
        const deferredWt = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/deferred-lock",
        });
        let alwaysLocked = true;
        const toggleRunner: VibeGitRunner = {
          ...runner,
          run: (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "remove" && alwaysLocked) {
              return Effect.succeed({
                exitCode: 128,
                stdout: "",
                stderr: "error: unable to unlink old file: Access is denied",
              });
            }
            return runner.run(cwd, args, options);
          },
        };
        const firstAttempt = yield* cleanUpVibeItemDetailed(toggleRunner, {
          root: repo,
          worktree: deferredWt,
          branch: "vibe/deferred-lock",
          baseBranch: "main",
          shippedCommit,
          allowFinishedDirty: true,
          stillInactive: Effect.succeed(true),
          retryDelaysMs: [0, 0],
        });
        expect(firstAttempt.worktreeRemoved).toBe(false);
        expect(firstAttempt.notes.join(" ")).toContain("retry automatically");
        expect(NodeFS.existsSync(deferredWt)).toBe(true);

        alwaysLocked = false;
        const secondAttempt = yield* cleanUpVibeItemDetailed(toggleRunner, {
          root: repo,
          worktree: deferredWt,
          branch: "vibe/deferred-lock",
          baseBranch: "main",
          shippedCommit,
          allowFinishedDirty: true,
          stillInactive: Effect.succeed(true),
          retryDelaysMs: [0],
        });
        expect(secondAttempt.worktreeRemoved).toBe(true);
        expect(secondAttempt.branchDeleted).toBe(true);
        expect(NodeFS.existsSync(deferredWt)).toBe(false);

        // Idempotent retry after removal already completed does not fail or throw.
        const thirdAttempt = yield* cleanUpVibeItemDetailed(toggleRunner, {
          root: repo,
          worktree: deferredWt,
          branch: "vibe/deferred-lock",
          baseBranch: "main",
          shippedCommit,
          allowFinishedDirty: true,
          stillInactive: Effect.succeed(true),
          retryDelaysMs: [0],
        });
        expect(thirdAttempt.worktreeRemoved).toBe(false);
        expect(NodeFS.existsSync(deferredWt)).toBe(false);
      }),
  );

  it.effect(
    "recovers real-Git partial worktree removal failures mid-retry and on deferred sweeps while preserving retry safety guards, non-ASCII ignored secrets, and staged-new secrets",
    () =>
      Effect.gen(function* () {
        initRepo();
        const shippedCommit = git(repo, "rev-parse", "main");

        // 1. Non-ASCII ignored directory (Git octal-escaped porcelain path) with `.env`
        // AND staged-new secret (`A  .env`) are both preserved from automatic cleanup.
        const unicodeWt = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/unicode-secret",
        });
        write(repo, ".git/info/exclude", "\ndonn\u00e9es/\n");
        NodeFS.mkdirSync(NodePath.join(unicodeWt, "donn\u00e9es"), { recursive: true });
        write(unicodeWt, "donn\u00e9es/.env", "SECRET=keep\n");
        const keptUnicode = yield* cleanUpVibeItemDetailed(runner, {
          root: repo,
          worktree: unicodeWt,
          branch: "vibe/unicode-secret",
          baseBranch: "main",
          shippedCommit,
          allowFinishedDirty: true,
          stillInactive: Effect.succeed(true),
          retryDelaysMs: [],
        });
        expect(keptUnicode.worktreeRemoved).toBe(false);
        expect(keptUnicode.notes.join(" ")).toContain("Sensitive local files");
        expect(NodeFS.existsSync(NodePath.join(unicodeWt, "donn\u00e9es/.env"))).toBe(true);

        const stagedSecretWt = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/staged-secret",
        });
        write(stagedSecretWt, ".env", "STAGED_SECRET=keep\n");
        git(stagedSecretWt, "add", ".env");
        const keptStaged = yield* cleanUpVibeItemDetailed(runner, {
          root: repo,
          worktree: stagedSecretWt,
          branch: "vibe/staged-secret",
          baseBranch: "main",
          shippedCommit,
          allowFinishedDirty: true,
          stillInactive: Effect.succeed(true),
          retryDelaysMs: [],
        });
        expect(keptStaged.worktreeRemoved).toBe(false);
        expect(keptStaged.notes.join(" ")).toContain("Sensitive local files");
        expect(NodeFS.existsSync(NodePath.join(stagedSecretWt, ".env"))).toBe(true);

        // 2. Retry safety: advancing HEAD during a transient retry aborts cleanly,
        // and conservative callers (`allowFinishedDirty: false`) never escalate to `--force`.
        const headRaceWt = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/head-race-retry",
        });
        let raceCalls = 0;
        const observedArgs: Array<ReadonlyArray<string>> = [];
        const headRaceRunner: VibeGitRunner = {
          ...runner,
          run: (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "remove") {
              raceCalls += 1;
              observedArgs.push(args);
              if (raceCalls === 1) {
                git(headRaceWt, "commit", "--allow-empty", "-m", "concurrent commit");
                return Effect.succeed({
                  exitCode: 128,
                  stdout: "",
                  stderr: "error: failed to delete 'app.txt': Permission denied",
                });
              }
            }
            return runner.run(cwd, args, options);
          },
        };
        const abortedHeadRace = yield* cleanUpVibeItemDetailed(headRaceRunner, {
          root: repo,
          worktree: headRaceWt,
          branch: "vibe/head-race-retry",
          baseBranch: "main",
          shippedCommit,
          stillInactive: Effect.succeed(true),
          retryDelaysMs: [0],
        });
        expect(abortedHeadRace.worktreeRemoved).toBe(false);
        expect(raceCalls).toBe(1);
        expect(observedArgs[0]).not.toContain("--force");
        expect(NodeFS.existsSync(headRaceWt)).toBe(true);

        // Conservative caller retry without HEAD change still omits `--force`.
        const conservativeWt = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/conservative-retry",
        });
        let conservativeCalls = 0;
        const conservativeArgs: Array<ReadonlyArray<string>> = [];
        const conservativeRunner: VibeGitRunner = {
          ...runner,
          run: (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "remove") {
              conservativeCalls += 1;
              conservativeArgs.push(args);
              if (conservativeCalls === 1) {
                return Effect.succeed({
                  exitCode: 128,
                  stdout: "",
                  stderr: "error: failed to delete 'app.txt': EBUSY resource busy",
                });
              }
            }
            return runner.run(cwd, args, options);
          },
        };
        const conservativeRemoved = yield* cleanUpVibeItemDetailed(conservativeRunner, {
          root: repo,
          worktree: conservativeWt,
          branch: "vibe/conservative-retry",
          baseBranch: "main",
          shippedCommit,
          stillInactive: Effect.succeed(true),
          retryDelaysMs: [0],
        });
        expect(conservativeRemoved.worktreeRemoved).toBe(true);
        expect(conservativeCalls).toBe(2);
        expect(conservativeArgs[1]).not.toContain("--force");

        // 3. Real-Git partial removal tests (POSIX non-root chmod 0o555 subdir lock):
        // Real `git worktree remove --force` deletes `<repo>/.git/worktrees/<name>`
        // before exiting non-zero, leaving `<wt>/.git` and locked files behind.
        if ((process.getuid?.() ?? 0) !== 0) {
          // 3a. Unlocked mid-retry: Retry #1 verifies captured adminDir and completes removal.
          const midRetryWt = addWorktree({
            cwd: repo,
            baseBranch: "main",
            branch: "vibe/real-git-mid-retry",
          });
          const lockedSubdir = NodePath.join(midRetryWt, "locked-build");
          NodeFS.mkdirSync(lockedSubdir, { recursive: true });
          write(midRetryWt, "locked-build/output.bin", "locked\n");
          write(midRetryWt, "app.txt", "generated edit\n");
          NodeFS.chmodSync(lockedSubdir, 0o555);

          let inactiveChecks = 0;
          const midRetryResult = yield* cleanUpVibeItemDetailed(runner, {
            root: repo,
            worktree: midRetryWt,
            branch: "vibe/real-git-mid-retry",
            baseBranch: "main",
            shippedCommit,
            allowFinishedDirty: true,
            stillInactive: Effect.sync(() => {
              inactiveChecks += 1;
              // Checks 1-2 happen during inspection & Attempt 1; unlock on Retry #1 (check 3).
              if (inactiveChecks >= 3 && NodeFS.existsSync(lockedSubdir)) {
                NodeFS.chmodSync(lockedSubdir, 0o755);
              }
              return true;
            }),
            retryDelaysMs: [0, 0],
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (NodeFS.existsSync(lockedSubdir)) NodeFS.chmodSync(lockedSubdir, 0o755);
              }),
            ),
          );
          expect(midRetryResult.worktreeRemoved).toBe(true);
          expect(midRetryResult.branchDeleted).toBe(true);
          expect(NodeFS.existsSync(midRetryWt)).toBe(false);
          expect(git(repo, "branch", "--list", "vibe/real-git-mid-retry")).toBe("");

          // 3b. Persistent real-Git lock outlasts immediate retries, then unlocks on a later sweep.
          const deferredRealWt = addWorktree({
            cwd: repo,
            baseBranch: "main",
            branch: "vibe/real-git-deferred",
          });
          const deferredSubdir = NodePath.join(deferredRealWt, "locked-build");
          NodeFS.mkdirSync(deferredSubdir, { recursive: true });
          write(deferredRealWt, "locked-build/output.bin", "locked\n");
          write(deferredRealWt, "app.txt", "generated edit\n");
          NodeFS.chmodSync(deferredSubdir, 0o555);

          yield* Effect.gen(function* () {
            const firstPass = yield* cleanUpVibeItemDetailed(runner, {
              root: repo,
              worktree: deferredRealWt,
              branch: "vibe/real-git-deferred",
              baseBranch: "main",
              shippedCommit,
              allowFinishedDirty: true,
              stillInactive: Effect.succeed(true),
              retryDelaysMs: [0],
            });
            expect(firstPass.worktreeRemoved).toBe(false);
            expect(firstPass.notes.join(" ")).toContain("retry automatically");
            expect(NodeFS.existsSync(deferredRealWt)).toBe(true);
            // Confirm real Git actually unregistered the worktree while leaving `<wt>/.git`.
            expect(NodeFS.existsSync(NodePath.join(deferredRealWt, ".git"))).toBe(true);
            expect(yield* isVibeWorktreeOfRepository(runner, repo, deferredRealWt)).toBe(false);

            // Unlock and run the deferred sweep: remnant ownership is verified and cleaned up.
            NodeFS.chmodSync(deferredSubdir, 0o755);
            const secondPass = yield* cleanUpVibeItemDetailed(runner, {
              root: repo,
              worktree: deferredRealWt,
              branch: "vibe/real-git-deferred",
              baseBranch: "main",
              shippedCommit,
              allowFinishedDirty: true,
              stillInactive: Effect.succeed(true),
              retryDelaysMs: [0],
            });
            expect(secondPass.worktreeRemoved).toBe(true);
            expect(secondPass.branchDeleted).toBe(true);
            expect(NodeFS.existsSync(deferredRealWt)).toBe(false);
            expect(git(repo, "branch", "--list", "vibe/real-git-deferred")).toBe("");
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (NodeFS.existsSync(deferredSubdir)) NodeFS.chmodSync(deferredSubdir, 0o755);
              }),
            ),
          );
        }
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

  it.effect(
    "stashCheckedOutTargetChanges stashes tracked and untracked edits so a blocked fast-forward can land and be restored",
    () =>
      Effect.gen(function* () {
        initRepo();
        const worktree = makeItemWorktree();
        write(worktree, "app.txt", "line one\nfrom item\n");
        write(worktree, "new-file.txt", "from item untracked collision\n");
        git(worktree, "add", "--all");
        git(worktree, "commit", "--message", "item work");
        const head = git(worktree, "rev-parse", "HEAD");

        // Clean target checkout -> nothing-to-stash
        const cleanStash = yield* stashCheckedOutTargetChanges(runner, {
          root: repo,
          targetBranch: "main",
          title: "Ice layer",
        });
        expect(cleanStash).toEqual({ kind: "nothing-to-stash" });

        // Dirty checked-out main with overlapping tracked + untracked edits blocks fast-forward.
        write(repo, "app.txt", "line one\nlocal dirty edit\n");
        write(repo, "new-file.txt", "local untracked draft\n");
        const blocked = yield* fastForwardTargetToWorktree(runner, {
          root: repo,
          worktree,
          targetBranch: "main",
          expectedHead: head,
        });
        expect(blocked.kind).toBe("blocked");

        // Stashing saves both tracked + untracked files and unblocks fast-forward.
        const stashed = yield* stashCheckedOutTargetChanges(runner, {
          root: repo,
          targetBranch: "main",
          title: "Ice layer",
        });
        expect(stashed.kind).toBe("stashed");
        if (stashed.kind === "stashed") {
          expect(stashed.stashRef.length).toBeGreaterThan(0);
          expect(stashed.message).toContain("Ice layer");
        }
        expect(git(repo, "status", "--porcelain")).toBe("");

        const landed = yield* fastForwardTargetToWorktree(runner, {
          root: repo,
          worktree,
          targetBranch: "main",
          expectedHead: head,
        });
        expect(landed.kind).toBe("landed");
        expect(NodeFS.readFileSync(NodePath.join(repo, "app.txt"), "utf8")).toBe(
          "line one\nfrom item\n",
        );

        // Stash remains in git stash list for recovery.
        const stashList = git(repo, "stash", "list");
        expect(stashList).toContain("vibe: saved local changes before merging Ice layer");
        expect(git(repo, "stash", "show", "--include-untracked", "--name-only")).toContain(
          "new-file.txt",
        );
      }),
  );

  it.effect(
    "auto-cleans shipped worktrees containing ignored node_modules, tsbuildinfo, FETCH_HEAD, and finished REBASE_HEAD while preserving secrets and active rebases",
    () =>
      Effect.gen(function* () {
        initRepo();
        NodeFS.mkdirSync(NodePath.join(repo, "apps/web"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(repo, "apps/server"), { recursive: true });
        write(repo, "apps/web/package.json", '{"name":"web"}\n');
        write(repo, "apps/server/package.json", '{"name":"server"}\n');
        write(repo, ".gitignore", "node_modules/\n*.tsbuildinfo\n.env\n");
        git(repo, "add", ".gitignore", "apps/web/package.json", "apps/server/package.json");
        git(repo, "commit", "--message", "add gitignore and workspace packages");

        const wt1 = addWorktree({ cwd: repo, baseBranch: "main", branch: "vibe/shipped-caches" });
        write(wt1, "feature.txt", "shipped\n");
        git(wt1, "add", "feature.txt");
        git(wt1, "commit", "--message", "feature");
        const shipped = yield* landVibeItem(runner, {
          root: repo,
          worktree: wt1,
          baseBranch: "main",
          title: "F",
        });
        expect(shipped.kind).toBe("landed");
        const shippedCommit = shipped.kind === "landed" ? shipped.commit : "";

        // Populate root + nested workspace node_modules, valid tsgo tsbuildinfo, and harmless git admin files.
        NodeFS.mkdirSync(NodePath.join(wt1, "node_modules/pkg"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(wt1, "apps/web/node_modules/pkg"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(wt1, "apps/server"), { recursive: true });
        write(wt1, "node_modules/pkg/index.js", "module.exports = 1;\n");
        write(wt1, "apps/web/node_modules/pkg/index.js", "module.exports = 2;\n");
        write(
          wt1,
          "apps/server/tsconfig.tsbuildinfo",
          yield* encodeUnknownJson({
            version: "7.0.0-dev+effect-tsgo.0.13.2",
            fileNames: [
              "./src/routes/settings.$.tsx",
              "../../node_modules/.pnpm/pkg@1.0.0_patch_hash=abcd/node_modules/pkg/index.d.ts",
            ],
            fileInfos: [
              { version: "a".repeat(32), affectsGlobalScope: true, impliedNodeFormat: 1 },
              { version: "b".repeat(32) },
            ],
            root: [1],
            affectedFilesPendingEmit: [[1, 17]],
            options: { strict: true, verbatimModuleSyntax: true, module: 199 },
          }),
        );
        const wt1GitDir = git(wt1, "rev-parse", "--git-dir");
        const resolvedGitDir = NodePath.isAbsolute(wt1GitDir)
          ? wt1GitDir
          : NodePath.resolve(wt1, wt1GitDir);
        NodeFS.writeFileSync(NodePath.join(resolvedGitDir, "FETCH_HEAD"), "0".repeat(40) + "\n");
        NodeFS.writeFileSync(NodePath.join(resolvedGitDir, "REBASE_HEAD"), "0".repeat(40) + "\n");

        const cleaned = yield* cleanUpVibeItemDetailed(runner, {
          root: repo,
          worktree: wt1,
          branch: "vibe/shipped-caches",
          baseBranch: "main",
          shippedCommit,
          stillInactive: Effect.succeed(true),
        });
        expect(cleaned.notes).toEqual([]);
        expect(cleaned.worktreeRemoved).toBe(true);
        expect(NodeFS.existsSync(wt1)).toBe(false);

        // Worktree with an ignored secret (.env) MUST still be preserved even when shipped.
        const wtSecret = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/shipped-secret",
        });
        write(wtSecret, ".env", "API_KEY=keep-me\n");
        const keptSecret = yield* cleanUpVibeItemDetailed(runner, {
          root: repo,
          worktree: wtSecret,
          branch: "vibe/shipped-secret",
          baseBranch: "main",
          shippedCommit,
          stillInactive: Effect.succeed(true),
        });
        expect(keptSecret.worktreeRemoved).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(wtSecret, ".env"))).toBe(true);

        // Worktree with an active rebase-merge directory MUST still be preserved.
        const wtRebase = addWorktree({
          cwd: repo,
          baseBranch: "main",
          branch: "vibe/shipped-active-rebase",
        });
        const wtRebaseGitDir = git(wtRebase, "rev-parse", "--git-dir");
        const resolvedRebaseGitDir = NodePath.isAbsolute(wtRebaseGitDir)
          ? wtRebaseGitDir
          : NodePath.resolve(wtRebase, wtRebaseGitDir);
        NodeFS.mkdirSync(NodePath.join(resolvedRebaseGitDir, "rebase-merge"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(resolvedRebaseGitDir, "REBASE_HEAD"),
          "0".repeat(40) + "\n",
        );
        const keptRebase = yield* cleanUpVibeItemDetailed(runner, {
          root: repo,
          worktree: wtRebase,
          branch: "vibe/shipped-active-rebase",
          baseBranch: "main",
          shippedCommit,
          stillInactive: Effect.succeed(true),
        });
        expect(keptRebase.worktreeRemoved).toBe(false);
        expect(NodeFS.existsSync(wtRebase)).toBe(true);
      }),
  );

  it.effect(
    "detects no-op branches against targetBranch (same HEAD, ancestor, or identical tree) and reports noChanges on fast-forward",
    () =>
      Effect.gen(function* () {
        initRepo();
        const mainHead = git(repo, "rev-parse", "main");
        const wtSame = makeItemWorktree();
        expect(
          yield* isVibeNoOpAgainstTarget(runner, {
            root: repo,
            worktree: wtSame,
            targetBranch: "main",
          }),
        ).toBe(mainHead);

        const ffSame = yield* fastForwardTargetToWorktree(runner, {
          root: repo,
          worktree: wtSame,
          targetBranch: "main",
        });
        expect(ffSame).toEqual({ kind: "landed", commit: mainHead, note: null, noChanges: true });

        // Empty commit with identical tree is also detected as no-op.
        git(wtSame, "commit", "--allow-empty", "--message", "empty redundant");
        expect(
          yield* isVibeNoOpAgainstTarget(runner, {
            root: repo,
            worktree: wtSame,
            targetBranch: "main",
          }),
        ).toBe(mainHead);

        // Real file change is NOT a no-op.
        write(wtSame, "real.txt", "real change\n");
        git(wtSame, "add", "real.txt");
        git(wtSame, "commit", "--message", "real");
        expect(
          yield* isVibeNoOpAgainstTarget(runner, {
            root: repo,
            worktree: wtSame,
            targetBranch: "main",
          }),
        ).toBeNull();
      }),
  );

  it.effect(
    "finishes cleaning up an interrupted shipped worktree removal that only has unstaged deletions and reproducible caches",
    () =>
      Effect.gen(function* () {
        initRepo();
        const worktree = makeItemWorktree();
        const branch = git(worktree, "symbolic-ref", "--quiet", "--short", "HEAD");
        const shippedCommit = git(repo, "rev-parse", "main");
        // Simulate an interrupted `git worktree remove` mid-delete: tracked file deleted on disk
        // and an ignored build cache folder left behind, with zero edits or untracked files.
        NodeFS.appendFileSync(NodePath.join(repo, ".git/info/exclude"), "\nnode_modules/\n");
        NodeFS.mkdirSync(NodePath.join(worktree, "node_modules/pkg"), { recursive: true });
        write(worktree, "node_modules/pkg/index.js", "module.exports = 1;\n");
        NodeFS.rmSync(NodePath.join(worktree, "app.txt"));

        // If a real untracked file exists alongside the deletions, refuse automatic cleanup.
        write(worktree, "unsaved.txt", "keep me\n");
        const kept = yield* cleanUpVibeItemDetailed(runner, {
          root: repo,
          worktree,
          branch,
          baseBranch: "main",
          shippedCommit,
          stillInactive: Effect.succeed(true),
        });
        expect(kept.worktreeRemoved).toBe(false);
        expect(NodeFS.existsSync(worktree)).toBe(true);
        NodeFS.rmSync(NodePath.join(worktree, "unsaved.txt"));

        // With only unstaged tracked deletions + reproducible caches on a shipped commit, finish removal.
        const cleaned = yield* cleanUpVibeItemDetailed(runner, {
          root: repo,
          worktree,
          branch,
          baseBranch: "main",
          shippedCommit,
          stillInactive: Effect.succeed(true),
        });
        expect(cleaned.worktreeRemoved).toBe(true);
        expect(cleaned.branchDeleted).toBe(true);
        expect(NodeFS.existsSync(worktree)).toBe(false);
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

  it("normalizes Windows drive-letter casing and slash forms consistently for worktree comparison", () => {
    expect(normalizeWorktreePathKey("C:\\Users\\Me\\worktrees\\acme\\vibe-1\\")).toBe(
      normalizeWorktreePathKey("c:/users/me/worktrees/acme/vibe-1"),
    );
    expect(normalizeWorktreePathKey("\\\\Server\\Share\\worktrees\\vibe-1\\")).toBe(
      normalizeWorktreePathKey("\\\\server\\share\\worktrees\\vibe-1"),
    );
  });
});

describe("vibe pipeline git efficiency optimizations", () => {
  it.effect(
    "caches verified ensureVibeScratchExcluded entries via stat and re-verifies if info/exclude changes",
    () =>
      Effect.gen(function* () {
        initRepo();
        const worktree = makeItemWorktree();
        let revParseCalls = 0;
        const countingRunner: VibeGitRunner = {
          ...runner,
          run: (cwd, args, options) => {
            if (args[0] === "rev-parse" && args.includes("info/exclude")) {
              revParseCalls += 1;
            }
            return runner.run(cwd, args, options);
          },
        };

        yield* ensureVibeScratchExcluded(countingRunner, worktree);
        expect(revParseCalls).toBe(1);

        // Second call sees unchanged stat (mtimeMs/size/ino) and avoids spawning git.
        yield* ensureVibeScratchExcluded(countingRunner, worktree);
        expect(revParseCalls).toBe(1);

        // External edit removing the rule invalidates the stat cache and re-adds it.
        const excludePath = git(
          worktree,
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "info/exclude",
        );
        NodeFS.writeFileSync(excludePath, "# cleared\n");
        yield* ensureVibeScratchExcluded(countingRunner, worktree);
        expect(revParseCalls).toBe(2);
        expect(NodeFS.readFileSync(excludePath, "utf8")).toContain(".solla-cache/");
      }),
  );

  it.effect(
    "prepareVibeReviewWorktree skips teardown on fresh creation and refreshes existing review worktrees in place",
    () =>
      Effect.gen(function* () {
        initRepo();
        write(repo, ".gitignore", "node_modules/\n");
        NodeFS.mkdirSync(NodePath.join(repo, "node_modules", "sample-pkg"), { recursive: true });
        write(repo, "node_modules/sample-pkg/index.js", "module.exports = 1;\n");
        git(repo, "add", ".gitignore");
        git(repo, "commit", "--message", "ignore node_modules");

        const worktree = makeItemWorktree();
        write(worktree, "app.txt", "round 1\n");
        git(worktree, "add", "--all");
        git(worktree, "commit", "--message", "round 1");
        const commit1 = git(worktree, "rev-parse", "HEAD");

        write(worktree, "app.txt", "round 2\n");
        git(worktree, "add", "--all");
        git(worktree, "commit", "--message", "round 2");
        const commit2 = git(worktree, "rev-parse", "HEAD");

        const reviewPath = vibeReviewWorktreePath(worktree, "item-fast-review")!;
        const commands: Array<ReadonlyArray<string>> = [];
        const recordingRunner: VibeGitRunner = {
          ...runner,
          run: (cwd, args, options) => {
            commands.push(args);
            return runner.run(cwd, args, options);
          },
        };

        // Round 1 (fresh): no wasted `worktree remove` or `worktree prune`.
        const round1 = yield* prepareVibeReviewWorktree(recordingRunner, {
          repositoryRoot: repo,
          worktreePath: reviewPath,
          commit: commit1,
          linkNodeModulesFrom: repo,
        });
        expect(round1.ok).toBe(true);
        expect(commands.some((args) => args[0] === "worktree" && args[1] === "remove")).toBe(false);
        expect(commands.some((args) => args[0] === "worktree" && args[1] === "prune")).toBe(false);
        expect(NodeFS.readFileSync(NodePath.join(reviewPath, "app.txt"), "utf8")).toBe("round 1\n");
        expect(NodeFS.existsSync(NodePath.join(reviewPath, "node_modules", "sample-pkg"))).toBe(
          true,
        );

        // Leave untracked scratch file inside the review worktree, then refresh to commit2.
        write(reviewPath, "reviewer-scratch.log", "temp\n");
        commands.length = 0;
        const round2 = yield* prepareVibeReviewWorktree(recordingRunner, {
          repositoryRoot: repo,
          worktreePath: reviewPath,
          commit: commit2,
          linkNodeModulesFrom: repo,
        });
        expect(round2.ok).toBe(true);
        expect(commands.some((args) => args[0] === "worktree" && args[1] === "add")).toBe(false);
        expect(commands.some((args) => args[0] === "checkout" && args.includes("--detach"))).toBe(
          true,
        );
        expect(NodeFS.readFileSync(NodePath.join(reviewPath, "app.txt"), "utf8")).toBe("round 2\n");
        expect(NodeFS.existsSync(NodePath.join(reviewPath, "reviewer-scratch.log"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(reviewPath, "node_modules", "sample-pkg"))).toBe(
          true,
        );

        yield* removeVibeReviewWorktree(runner, { repositoryRoot: repo, worktreePath: reviewPath });
      }),
  );

  it.effect(
    "prepareVibeMergeInWorktree reuses the branch commit from ensureLocalBranch without duplicating rev-parse",
    () =>
      Effect.gen(function* () {
        initRepo();
        const worktree = makeItemWorktree();
        write(worktree, "app.txt", "clean merge\n");
        git(worktree, "add", "--all");
        git(worktree, "commit", "--message", "change");

        let mainRevParseCount = 0;
        const countingRunner: VibeGitRunner = {
          ...runner,
          run: (cwd, args, options) => {
            if (args[0] === "rev-parse" && args.includes("refs/heads/main")) {
              mainRevParseCount += 1;
            }
            return runner.run(cwd, args, options);
          },
        };

        const prepared = yield* prepareVibeMergeInWorktree(countingRunner, {
          root: repo,
          worktree,
          targetBranch: "main",
          title: "Reuse target commit",
        });
        expect(prepared.kind).toBe("clean");
        expect(mainRevParseCount).toBe(1);
      }),
  );
});

describe("stale locked worktree registrations", () => {
  const lockInitializing = (worktreePath: string) =>
    git(repo, "worktree", "lock", "--reason", "initializing", worktreePath);

  it("parses lock and prune state from porcelain -z output", () => {
    const output = [
      "worktree /repo\0HEAD aaa\0branch refs/heads/main\0\0",
      "worktree /vr/a1b2c3-0/w\0HEAD bbb\0detached\0locked initializing\0\0",
      "worktree /wt/user\0HEAD ccc\0detached\0locked\0\0",
      "worktree /wt/gone\0HEAD ddd\0detached\0prunable gitdir file points to non-existent location\0\0",
    ].join("");
    expect(parseWorktreeRegistrations(output)).toEqual([
      { path: "/repo", ref: "refs/heads/main", lockReason: null, prunable: false, isMain: true },
      {
        path: "/vr/a1b2c3-0/w",
        ref: null,
        lockReason: "initializing",
        prunable: false,
        isMain: false,
      },
      { path: "/wt/user", ref: null, lockReason: "", prunable: false, isMain: false },
      { path: "/wt/gone", ref: null, lockReason: null, prunable: true, isMain: false },
    ]);
  });

  it.effect("prunes an owned initializing-locked registration once it has gone stale", () =>
    Effect.gen(function* () {
      initRepo();
      const work = NodePath.join(scratch, "vr-slot", "w");
      git(repo, "worktree", "add", "--detach", "--force", work, "main");
      lockInitializing(work);
      const owned = () => Effect.succeed(true);
      // A fresh checkout within the default stillness window is never touched.
      expect(
        yield* pruneStaleVibeWorktreeRegistrations(runner, {
          repositoryRoot: repo,
          ownedPath: owned,
        }),
      ).toEqual([]);
      expect(git(repo, "worktree", "list")).toContain("vr-slot");
      // Once stale, it is unlocked, removed, and deregistered.
      const pruned = yield* pruneStaleVibeWorktreeRegistrations(runner, {
        repositoryRoot: repo,
        ownedPath: owned,
        minAgeMs: 0,
      });
      expect(pruned.length).toBe(1);
      expect(NodeFS.existsSync(work)).toBe(false);
      expect(git(repo, "worktree", "list")).not.toContain("vr-slot");
    }),
  );

  it.effect("prunes an owned initializing-locked registration whose checkout is gone", () =>
    Effect.gen(function* () {
      initRepo();
      const work = NodePath.join(scratch, "vr-gone", "w");
      git(repo, "worktree", "add", "--detach", "--force", work, "main");
      lockInitializing(work);
      NodeFS.rmSync(work, { recursive: true, force: true });
      const pruned = yield* pruneStaleVibeWorktreeRegistrations(runner, {
        repositoryRoot: repo,
        ownedPath: () => Effect.succeed(true),
        minAgeMs: 0,
      });
      expect(pruned.length).toBe(1);
      expect(git(repo, "worktree", "list")).not.toContain("vr-gone");
    }),
  );

  it.effect("keeps registrations that are unowned or locked for another reason", () =>
    Effect.gen(function* () {
      initRepo();
      const unowned = NodePath.join(scratch, "vr-unowned", "w");
      git(repo, "worktree", "add", "--detach", "--force", unowned, "main");
      lockInitializing(unowned);
      const userLocked = NodePath.join(scratch, "wt-user");
      git(repo, "worktree", "add", "--detach", "--force", userLocked, "main");
      git(repo, "worktree", "lock", "--reason", "my usb drive", userLocked);
      const ownedKey = normalizeWorktreePathKey(NodeFS.realpathSync(scratch));
      const pruned = yield* pruneStaleVibeWorktreeRegistrations(runner, {
        repositoryRoot: repo,
        // Owns the user-locked path but not the unowned one, so neither the
        // unowned initializing lock nor the owned user lock is pruned.
        ownedPath: (worktreePath) =>
          Effect.succeed(normalizeWorktreePathKey(worktreePath).startsWith(`${ownedKey}/wt-`)),
        minAgeMs: 0,
      });
      expect(pruned).toEqual([]);
      const listing = git(repo, "worktree", "list");
      expect(listing).toContain("vr-unowned");
      expect(listing).toContain("wt-user");
    }),
  );

  it.effect("clears only a missing review checkout, never another missing worktree", () =>
    Effect.gen(function* () {
      initRepo();
      const add = (name: string, reason?: string) => {
        const path = NodePath.join(scratch, name);
        git(repo, "worktree", "add", "--detach", path, "main");
        if (reason) git(repo, "worktree", "lock", "--reason", reason, path);
        return path;
      };
      const stale = add("vibe-review-aaaaaaaa", "initializing");
      const present = add("vibe-review-bbbbbbbb", "initializing");
      const userLocked = add("vibe-review-cccccccc", "my usb drive");
      const builder = add("vibe-builder");
      for (const path of [stale, userLocked, builder]) NodeFS.rmSync(path, { recursive: true });
      const pruned = yield* pruneStaleVibeWorktreeRegistrations(runner, {
        repositoryRoot: repo,
        ownedPath: () => Effect.succeed(true),
        minAgeMs: 0,
        onlyMissing: true,
      });
      expect(pruned.map((path) => NodePath.basename(path))).toEqual(["vibe-review-aaaaaaaa"]);
      const listing = git(repo, "worktree", "list");
      expect(listing).not.toContain("vibe-review-aaaaaaaa");
      for (const path of [present, userLocked, builder])
        expect(listing).toContain(NodePath.basename(path));
      expect(NodeFS.existsSync(present)).toBe(true);
    }),
  );

  const countingAdds = (instead?: ReturnType<VibeGitRunner["run"]>) => {
    const adds: Array<Parameters<VibeGitRunner["run"]>[2]> = [];
    const counting: VibeGitRunner = {
      ...runner,
      run: (cwd, args, options) => {
        if (args[0] !== "worktree" || args[1] !== "add") return runner.run(cwd, args, options);
        adds.push(options);
        return instead ?? runner.run(cwd, args, options);
      },
    };
    return { adds, counting };
  };

  it.effect("tries a failed review checkout once and says when a drive was full", () =>
    Effect.gen(function* () {
      initRepo();
      const input = {
        repositoryRoot: repo,
        worktreePath: NodePath.join(scratch, "vibe-review-abc12345"),
        commit: git(repo, "rev-parse", "main"),
      };
      // Longer than the part of Git's output that is kept for the log.
      const stderr = `${"warning: something else\n".repeat(40)}error: unable to write file a.bin`;
      const full = countingAdds(Effect.succeed({ exitCode: 128, stdout: "", stderr }));
      const filled = yield* prepareVibeReviewWorktree(full.counting, input);
      expect(filled).toMatchObject({ ok: false, outOfSpace: true });
      expect(full.adds).toHaveLength(1);
      // The wording is matched, so Git must not translate it.
      expect(full.adds[0]?.env).toMatchObject({ LC_ALL: "C" });

      const slow = countingAdds(
        Effect.fail(new VibeGitError({ operation: "git worktree", detail: "Git timed out." })),
      );
      const timedOut = yield* prepareVibeReviewWorktree(slow.counting, input);
      expect(timedOut).toMatchObject({ ok: false, outOfSpace: false });
      expect(slow.adds).toHaveLength(1);
    }),
  );

  it.effect("clears a leftover registration and tries the review checkout again", () =>
    Effect.gen(function* () {
      initRepo();
      const worktreePath = NodePath.join(scratch, "vibe-review-abc12345");
      git(repo, "worktree", "add", "--detach", worktreePath, "main");
      lockInitializing(worktreePath);
      NodeFS.rmSync(worktreePath, { recursive: true });
      const { adds, counting } = countingAdds();
      const prepared = yield* prepareVibeReviewWorktree(counting, {
        repositoryRoot: repo,
        worktreePath,
        commit: git(repo, "rev-parse", "main"),
      });
      expect(prepared).toEqual({ ok: true, worktreePath });
      expect(adds).toHaveLength(2);
    }),
  );

  it.effect("never removes a review worktree the owner locked", () =>
    Effect.gen(function* () {
      initRepo();
      const reviewPath = NodePath.join(scratch, "vibe-review-abc12345");
      git(repo, "worktree", "add", "--detach", reviewPath, "main");
      git(repo, "worktree", "lock", reviewPath);
      yield* removeVibeReviewWorktree(runner, { repositoryRoot: repo, worktreePath: reviewPath });
      expect(NodeFS.existsSync(reviewPath)).toBe(true);
      expect(git(repo, "worktree", "list")).toContain("vibe-review-abc12345");
    }),
  );

  it.effect("removes a review worktree whose registration is still locked", () =>
    Effect.gen(function* () {
      initRepo();
      const reviewPath = NodePath.join(scratch, "vibe-review-abc12345");
      git(repo, "worktree", "add", "--detach", "--force", reviewPath, "main");
      lockInitializing(reviewPath);
      yield* removeVibeReviewWorktree(runner, {
        repositoryRoot: repo,
        worktreePath: reviewPath,
      });
      expect(NodeFS.existsSync(reviewPath)).toBe(false);
      expect(git(repo, "worktree", "list")).not.toContain("vibe-review-abc12345");
    }),
  );
});

describe("buildVibeGroupCandidate", () => {
  const schema = VibeItemId.make("schema");
  const icons = VibeItemId.make("icons");
  /** A member's commit, made on its own branch from the current main. */
  const member = (itemId: VibeItemId, files: Record<string, string>) => {
    const worktree = addWorktree({ cwd: repo, baseBranch: "main", branch: `vibe/${itemId}` });
    for (const [file, text] of Object.entries(files)) write(worktree, file, text);
    git(worktree, "add", "--all");
    git(worktree, "commit", "--message", `Private title of ${itemId}`);
    return { itemId, commit: git(worktree, "rev-parse", "HEAD") };
  };
  const build = (members: ReadonlyArray<{ itemId: VibeItemId; commit: string }>) =>
    buildVibeGroupCandidate(runner, { root: repo, targetBranch: "main", members });

  it.effect("merges every member onto the target without moving a branch or a checkout", () =>
    Effect.gen(function* () {
      initRepo();
      const members = [member(schema, { "a.txt": "a\n" }), member(icons, { "b.txt": "b\n" })];
      const before = git(repo, "for-each-ref");
      const built = yield* build(members);
      if (built.kind !== "built") throw new Error(built.kind);
      expect(built.targetCommit).toBe(git(repo, "rev-parse", "main"));
      expect(git(repo, "ls-tree", "--name-only", built.commit).split("\n")).toEqual([
        "a.txt",
        "app.txt",
        "b.txt",
      ]);
      expect(git(repo, "for-each-ref")).toBe(before);
      expect(git(repo, "status", "--porcelain")).toBe("");
      // The messages it writes must not carry ticket titles or branch names.
      const written = git(repo, "log", "--first-parent", "--format=%B", `main..${built.commit}`);
      expect(new Set(written.split("\n").filter(Boolean))).toEqual(
        new Set(["vibe: Merge ticket into group"]),
      );
    }),
  );

  it.effect("names the member that conflicts, and whether the target is enough to cause it", () =>
    Effect.gen(function* () {
      initRepo();
      const first = member(schema, { "app.txt": "first\n" });
      const second = member(icons, { "app.txt": "second\n" });
      expect(yield* build([first, second])).toEqual({
        kind: "conflict",
        itemId: icons,
        files: ["app.txt"],
        withTarget: false,
      });
      write(repo, "app.txt", "moved on\n");
      git(repo, "commit", "--all", "--message", "main moves");
      expect(yield* build([first, second])).toMatchObject({ itemId: schema, withTarget: true });
    }),
  );

  it.effect("answers with the target itself once every member is in it", () =>
    Effect.gen(function* () {
      initRepo();
      const landed = member(schema, { "a.txt": "a\n" });
      git(repo, "merge", "--ff-only", landed.commit);
      expect(yield* build([landed])).toEqual({
        kind: "built",
        commit: landed.commit,
        targetCommit: landed.commit,
      });
    }),
  );
});

describe("isReleasePrepOnlyCheckout", () => {
  const advanceMain = (file: string, text: string) => {
    write(repo, file, text);
    git(repo, "add", "--all");
    git(repo, "commit", "--message", `main: ${file}`);
  };
  // A reviewed item commit, then `main` moves and release prep merges it in.
  const reviewedThenPrepared = Effect.gen(function* () {
    initRepo();
    const worktree = makeItemWorktree();
    write(worktree, "feature.txt", "reviewed work\n");
    git(worktree, "add", "--all");
    git(worktree, "commit", "--message", "feature");
    const reviewed = yield* workspaceFingerprint(runner, worktree);
    advanceMain("main.txt", "landed meanwhile\n");
    const prepared = yield* prepareVibeMergeInWorktree(runner, {
      root: repo,
      worktree,
      targetBranch: "main",
      title: "Feature",
    });
    expect(prepared.kind).toBe("clean");
    return { worktree, reviewed };
  });
  const check = (worktree: string, reviewed: string | null, current?: string | null) =>
    Effect.gen(function* () {
      return yield* isReleasePrepOnlyCheckout(runner, {
        root: repo,
        worktree,
        targetBranch: "main",
        reviewedFingerprint: reviewed,
        currentFingerprint:
          current === undefined ? yield* workspaceFingerprint(runner, worktree) : current,
      });
    });

  it.effect("accepts the clean release-prep merge of the target", () =>
    Effect.gen(function* () {
      const { worktree, reviewed } = yield* reviewedThenPrepared;
      // HEAD is a real two-parent merge, so this exercises the merge-tree comparison.
      expect(git(worktree, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
      expect(yield* check(worktree, reviewed)).toBe(true);
    }),
  );

  it.effect("accepts stacked release-prep merges after the target moved again", () =>
    Effect.gen(function* () {
      const { worktree, reviewed } = yield* reviewedThenPrepared;
      advanceMain("later.txt", "landed later\n");
      const again = yield* prepareVibeMergeInWorktree(runner, {
        root: repo,
        worktree,
        targetBranch: "main",
        title: "Feature",
      });
      expect(again.kind).toBe("clean");
      expect(yield* check(worktree, reviewed)).toBe(true);
    }),
  );

  it.effect("accepts a fast-forward onto the target for a clean reviewed checkout", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      const reviewed = yield* workspaceFingerprint(runner, worktree);
      advanceMain("main.txt", "landed meanwhile\n");
      yield* prepareVibeMergeInWorktree(runner, {
        root: repo,
        worktree,
        targetBranch: "main",
        title: "Feature",
      });
      expect(git(worktree, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "main"));
      expect(yield* check(worktree, reviewed)).toBe(true);
    }),
  );

  it.effect("accepts the leftover commit of a dirty reviewed checkout, and only that", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(worktree, "feature.txt", "reviewed but uncommitted\n");
      const reviewed = yield* workspaceFingerprint(runner, worktree);
      advanceMain("main.txt", "landed meanwhile\n");
      yield* prepareVibeMergeInWorktree(runner, {
        root: repo,
        worktree,
        targetBranch: "main",
        title: "Feature",
      });
      expect(yield* check(worktree, reviewed)).toBe(true);

      // The same merge without the reviewed files must not pass for that review.
      const reviewedHead = git(worktree, "rev-parse", "HEAD~1~1");
      git(worktree, "reset", "--hard", reviewedHead);
      git(worktree, "merge", "--no-edit", "--no-ff", "main");
      expect(yield* check(worktree, reviewed)).toBe(false);
    }),
  );

  it.effect("rejects a commit made after the release-prep merge", () =>
    Effect.gen(function* () {
      const { worktree, reviewed } = yield* reviewedThenPrepared;
      write(worktree, "feature.txt", "edited after review\n");
      git(worktree, "commit", "--all", "--message", "sneaky");
      expect(yield* check(worktree, reviewed)).toBe(false);
    }),
  );

  it.effect("rejects a merge commit whose tree was edited", () =>
    Effect.gen(function* () {
      const { worktree, reviewed } = yield* reviewedThenPrepared;
      write(worktree, "feature.txt", "folded into the merge\n");
      git(worktree, "commit", "--all", "--amend", "--no-edit");
      expect(git(worktree, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
      expect(yield* check(worktree, reviewed)).toBe(false);
    }),
  );

  it.effect("rejects tracked and untracked edits left in the checkout", () =>
    Effect.gen(function* () {
      const { worktree, reviewed } = yield* reviewedThenPrepared;
      write(worktree, "notes.txt", "untracked\n");
      expect(yield* check(worktree, reviewed)).toBe(false);
      NodeFS.unlinkSync(NodePath.join(worktree, "notes.txt"));
      expect(yield* check(worktree, reviewed)).toBe(true);
      write(worktree, "feature.txt", "tracked edit\n");
      expect(yield* check(worktree, reviewed)).toBe(false);
    }),
  );

  it.effect("rejects a merge of a branch that is not on the target", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(worktree, "feature.txt", "reviewed work\n");
      git(worktree, "add", "--all");
      git(worktree, "commit", "--message", "feature");
      const reviewed = yield* workspaceFingerprint(runner, worktree);
      git(repo, "branch", "side", "main");
      git(repo, "checkout", "side");
      advanceMain("side.txt", "never reviewed\n");
      git(repo, "checkout", "main");
      git(worktree, "merge", "--no-edit", "--no-ff", "side");
      expect(yield* check(worktree, reviewed)).toBe(false);
    }),
  );

  it.effect("fails closed on unparsable or identical fingerprints", () =>
    Effect.gen(function* () {
      const { worktree, reviewed } = yield* reviewedThenPrepared;
      expect(yield* check(worktree, null)).toBe(false);
      expect(yield* check(worktree, "tree-v1:not-a-fingerprint")).toBe(false);
      expect(yield* check(worktree, reviewed, null)).toBe(false);
      expect(yield* check(worktree, reviewed, reviewed)).toBe(false);
    }),
  );
});

describe("classifyVibeMergeResolution", () => {
  const commitAll = (dir: string, message: string) => {
    git(dir, "add", "--all");
    git(dir, "commit", "--message", message);
  };
  // A reviewed item that edits app.txt, then main edits the same line.
  const conflicted = () => {
    initRepo();
    const worktree = makeItemWorktree();
    write(worktree, "app.txt", "line one\nitem line\n");
    write(worktree, "feature.txt", "reviewed work\n");
    commitAll(worktree, "feature");
    const reviewedCommit = git(worktree, "rev-parse", "HEAD");
    write(repo, "app.txt", "line one\nmain line\n");
    write(repo, "main.txt", "landed meanwhile\n");
    commitAll(repo, "main moved");
    expect(runGit(worktree, ["merge", "main"]).exitCode).not.toBe(0);
    return { worktree, reviewedCommit };
  };
  /** A fresh repository for a second scenario in the same test. */
  const initRepoAgain = () => {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
    NodeFS.mkdirSync(scratch);
    initRepo();
  };
  const classify = (worktree: string, reviewedCommit: string) =>
    classifyVibeMergeResolution(runner, {
      root: repo,
      worktree,
      targetBranch: "main",
      reviewedCommit,
    });

  it.effect("names the hand-resolved files of a merge that only resolves its conflicts", () =>
    Effect.gen(function* () {
      const { worktree, reviewedCommit } = conflicted();
      write(worktree, "app.txt", "line one\nmain line\nitem line\n");
      git(worktree, "add", "app.txt");
      git(worktree, "commit", "--no-edit");
      const result = yield* classify(worktree, reviewedCommit);
      expect(result).toEqual({
        kind: "resolution-only",
        head: git(worktree, "rev-parse", "HEAD"),
        resolvedFiles: ["app.txt"],
      });
    }),
  );

  it.effect("accepts the reviewed commit itself and a clean merge with nothing resolved", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      write(worktree, "feature.txt", "reviewed work\n");
      commitAll(worktree, "feature");
      const reviewedCommit = git(worktree, "rev-parse", "HEAD");
      expect((yield* classify(worktree, reviewedCommit)).kind).toBe("resolution-only");
      write(repo, "main.txt", "landed meanwhile\n");
      commitAll(repo, "main moved");
      git(worktree, "merge", "--no-edit", "main");
      expect(yield* classify(worktree, reviewedCommit)).toMatchObject({
        kind: "resolution-only",
        resolvedFiles: [],
      });
    }),
  );

  it.effect("sends an edit outside the merge's conflicts to a full review", () =>
    Effect.gen(function* () {
      const { worktree, reviewedCommit } = conflicted();
      write(worktree, "app.txt", "line one\nmain line\nitem line\n");
      write(worktree, "feature.txt", "extended while resolving\n");
      git(worktree, "add", "--all");
      git(worktree, "commit", "--no-edit");
      const result = yield* classify(worktree, reviewedCommit);
      expect(result).toMatchObject({ kind: "edited" });
      expect(result.kind === "edited" ? result.reason : "").toContain("feature.txt");
    }),
  );

  it.effect(
    "sends a new commit, a dirty checkout or a merge of another branch to a full review",
    () =>
      Effect.gen(function* () {
        const { worktree, reviewedCommit } = conflicted();
        write(worktree, "app.txt", "line one\nmain line\nitem line\n");
        git(worktree, "add", "app.txt");
        git(worktree, "commit", "--no-edit");
        write(worktree, "notes.txt", "untracked\n");
        expect((yield* classify(worktree, reviewedCommit)).kind).toBe("edited");
        NodeFS.unlinkSync(NodePath.join(worktree, "notes.txt"));
        write(worktree, "feature.txt", "follow-up\n");
        commitAll(worktree, "follow-up");
        expect(yield* classify(worktree, reviewedCommit)).toMatchObject({ kind: "edited" });

        initRepoAgain();
        const other = makeItemWorktree();
        write(other, "feature.txt", "reviewed work\n");
        commitAll(other, "feature");
        const reviewed = git(other, "rev-parse", "HEAD");
        git(repo, "branch", "side", "main");
        git(repo, "checkout", "side");
        write(repo, "side.txt", "never reviewed\n");
        commitAll(repo, "side");
        git(repo, "checkout", "main");
        git(other, "merge", "--no-edit", "--no-ff", "side");
        expect(yield* classify(other, reviewed)).toMatchObject({ kind: "edited" });
      }),
  );
});

describe("checkVibeContainment", () => {
  const branch = "vibe/item-1";
  const commit = (dir: string, files: Record<string, string>, message = "change") => {
    for (const [file, text] of Object.entries(files)) write(dir, file, text);
    git(dir, "add", "--all");
    git(dir, "commit", "--message", message);
    return git(dir, "rev-parse", "HEAD");
  };
  const lines = (first: string, last: string) =>
    `${first}\n${Array.from({ length: 10 }, (_, index) => `line ${index}\n`).join("")}${last}\n`;
  /** An item with two commits of its own, over a repository with one shared file. */
  const setUp = () => {
    initRepo();
    commit(repo, { "shared.txt": lines("top", "bottom") }, "shared");
    const worktree = makeItemWorktree();
    const first = commit(worktree, { "one.txt": "one\n" }, "first");
    const second = commit(worktree, { "shared.txt": lines("item top", "bottom") }, "second");
    return { worktree, first, second };
  };
  const check = (
    worktree: string,
    landedCommit = git(repo, "rev-parse", "main"),
    runWith: VibeGitRunner = runner,
  ) =>
    checkVibeContainment(runWith, {
      root: repo,
      worktree,
      branch,
      targetBranch: "main",
      landedCommit,
    });

  it.effect("accepts a merge of the item's branch, also after the target moved on", () =>
    Effect.gen(function* () {
      const { worktree, second } = setUp();
      commit(repo, { "app.txt": "main\n" });
      git(repo, "merge", "--no-edit", branch);
      const landed = git(repo, "rev-parse", "HEAD");
      commit(repo, { "shared.txt": lines("rewritten later", "bottom") });
      write(worktree, "note.txt", "");
      NodeFS.rmSync(NodePath.join(worktree, "note.txt"));
      NodeFS.mkdirSync(NodePath.join(worktree, ".solla-cache"));
      write(worktree, ".solla-cache/run.log", "scratch\n");
      expect(yield* check(worktree, landed)).toEqual({
        kind: "contained",
        head: second,
        exact: true,
      });
    }),
  );

  it.effect("accepts the same change under other commit ids", () =>
    Effect.gen(function* () {
      for (const bringOver of [
        (first: string, second: string) => git(repo, "cherry-pick", first, second),
        () => {
          git(repo, "merge", "--squash", branch);
          git(repo, "commit", "--message", "squashed");
        },
      ]) {
        const { worktree, first, second } = setUp();
        commit(repo, { "app.txt": "main\n" });
        bringOver(first, second);
        // The other item changed the same file elsewhere as well.
        commit(repo, { "shared.txt": lines("item top", "container bottom") });
        expect(yield* check(worktree)).toEqual({ kind: "contained", head: second, exact: false });
        NodeFS.rmSync(scratch, { recursive: true, force: true });
        NodeFS.mkdirSync(scratch);
      }
    }),
  );

  it.effect("still finds an item's own commits after a rebase", () =>
    Effect.gen(function* () {
      const { worktree } = setUp();
      commit(repo, { "app.txt": "main\n" });
      git(worktree, "rebase", "main");
      git(repo, "merge", "--ff-only", branch);
      expect(yield* check(worktree)).toMatchObject({ kind: "contained", exact: true });
    }),
  );

  it.effect("calls work missing when any of it is not in the landed commit", () =>
    Effect.gen(function* () {
      const { worktree, first, second } = setUp();
      expect(yield* check(worktree)).toEqual({ kind: "missing" });
      // Keeps the picked commits' ids apart from the item's own.
      commit(repo, { "app.txt": "main\n" });
      git(repo, "cherry-pick", first);
      expect(yield* check(worktree)).toEqual({ kind: "missing" });
      // Both came along, and one was taken out again before it landed.
      git(repo, "cherry-pick", second);
      git(repo, "revert", "--no-edit", "HEAD");
      expect(yield* check(worktree)).toEqual({ kind: "missing" });
      // The same lines were changed in another way.
      commit(repo, { "shared.txt": lines("container top", "bottom") });
      expect(yield* check(worktree)).toEqual({ kind: "missing" });
      // Later commits of the target branch are not what the other item landed.
      const landed = git(repo, "rev-parse", "HEAD");
      git(repo, "merge", "--strategy=recursive", "-Xtheirs", "--no-edit", branch);
      expect(yield* check(worktree, landed)).toEqual({ kind: "missing" });
      expect(yield* check(worktree)).toMatchObject({ kind: "contained", exact: true });
      // A landing that was taken off the target branch again brought nothing.
      const taken = git(repo, "rev-parse", "HEAD");
      git(repo, "reset", "--hard", landed);
      expect(yield* check(worktree, taken)).toEqual({ kind: "missing" });
    }),
  );

  it.effect("does not let commits that undo each other, or merge attributes, hide lost work", () =>
    Effect.gen(function* () {
      const { worktree } = setUp();
      git(worktree, "revert", "--no-edit", "HEAD", "HEAD~1");
      expect(yield* check(worktree)).toEqual({ kind: "missing" });

      NodeFS.rmSync(scratch, { recursive: true, force: true });
      NodeFS.mkdirSync(scratch);
      initRepo();
      git(repo, "config", "merge.ours.driver", "true");
      commit(repo, { ".gitattributes": "app.txt merge=ours\n" });
      const other = makeItemWorktree();
      commit(other, { "app.txt": "item\n" });
      commit(repo, { "app.txt": "container\n" });
      expect(yield* check(other)).toEqual({ kind: "missing" });
    }),
  );

  it.effect("leaves an item with uncommitted work, or none of its own, alone", () =>
    Effect.gen(function* () {
      const { worktree } = setUp();
      git(repo, "merge", "--no-edit", branch);
      write(worktree, "draft.txt", "not committed\n");
      expect(yield* check(worktree)).toEqual({ kind: "uncommitted" });
      NodeFS.rmSync(NodePath.join(worktree, "draft.txt"));
      expect(yield* check(worktree)).toMatchObject({ kind: "contained" });
      // Work that is only on a detached checkout is on no branch.
      git(worktree, "checkout", "--detach");
      commit(worktree, { "detached.txt": "detached\n" });
      expect(yield* check(worktree)).toEqual({ kind: "uncommitted" });

      const empty = addWorktree({ cwd: repo, baseBranch: "main~1", branch: "vibe/item-2" });
      const checkEmpty = () =>
        checkVibeContainment(runner, {
          root: repo,
          worktree: empty,
          branch: "vibe/item-2",
          targetBranch: "main",
          landedCommit: git(repo, "rev-parse", "main"),
        });
      expect(yield* checkEmpty()).toEqual({ kind: "no-own-commits" });
      git(empty, "merge", "--ff-only", "main");
      expect(yield* checkEmpty()).toEqual({ kind: "no-own-commits" });
    }),
  );

  it.effect("says it does not know when Git cannot answer, at every step", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = makeItemWorktree();
      commit(worktree, { "one.txt": "one\n" });
      commit(repo, { "app.txt": "main\n" });
      git(repo, "merge", "--squash", branch);
      git(repo, "commit", "--message", "squashed");
      expect(yield* check(worktree)).toMatchObject({ kind: "contained", exact: false });
      let calls = 0;
      const counting: VibeGitRunner = {
        ...runner,
        run: (...args) => Effect.suspend(() => ((calls += 1), runner.run(...args))),
      };
      yield* check(worktree, undefined, counting);
      const total = calls;
      expect(total).toBeGreaterThan(8);
      for (const failure of [
        () => Effect.succeed({ exitCode: 128, stdout: "", stderr: "fatal: unreadable" }),
        () => Effect.fail(new VibeGitError({ operation: "git", detail: "Git timed out." })),
      ]) {
        for (let failing = 0; failing < total; failing += 1) {
          let call = 0;
          const result = yield* check(worktree, undefined, {
            ...runner,
            run: (...args) =>
              Effect.suspend(() => (call++ === failing ? failure() : runner.run(...args))),
          });
          expect(result.kind, `call ${failing}`).toBe("unknown");
        }
      }
      NodeFS.renameSync(worktree, `${worktree}-away`);
      expect((yield* check(worktree)).kind).toBe("unknown");
    }),
  );
});

describe("unregistered shipped checkouts", () => {
  // A finished item's checkout: its branch carries one commit, fast-forwarded
  // onto main (how a Vibe release lands), and then main moves on.
  const shipItem = (name: string) => {
    write(repo, ".gitignore", "node_modules/\n.env\n");
    git(repo, "add", "--all");
    git(repo, "commit", "--message", "ignore caches");
    const branch = `vibe/${name}`;
    const worktree = addWorktree({ cwd: repo, baseBranch: "main", branch });
    write(worktree, "feature.txt", `${name}\n`);
    git(worktree, "add", "--all");
    git(worktree, "commit", "--message", name);
    git(repo, "merge", "--ff-only", branch);
    const shippedCommit = git(repo, "rev-parse", "main");
    write(repo, "after.txt", "main moved on\n");
    git(repo, "add", "--all");
    git(repo, "commit", "--message", "later work on main");
    // Build caches that Git ignores never count as local work.
    NodeFS.mkdirSync(NodePath.join(worktree, "node_modules", "pkg"), { recursive: true });
    write(worktree, "node_modules/pkg/index.js", "module.exports = 1;\n");
    const input = {
      root: repo,
      worktree,
      branch,
      baseBranch: "main",
      shippedCommit: shippedCommit as string | null,
      allowFinishedDirty: true,
      stillInactive: Effect.succeed(true),
      ownerId: `owner-${name}`,
      retryDelaysMs: [] as ReadonlyArray<number>,
    };
    return { branch, worktree, shippedCommit, input };
  };
  // Git forgets the checkout: the admin entry goes, and optionally the .git file.
  const adminDir = (worktree: string) =>
    NodePath.join(repo, ".git", "worktrees", NodePath.basename(worktree));
  const forget = (worktree: string, dotGit: "keep" | "remove" | "stale") => {
    NodeFS.rmSync(adminDir(worktree), { recursive: true, force: true });
    if (dotGit === "remove") NodeFS.rmSync(NodePath.join(worktree, ".git"));
    if (dotGit === "stale") {
      write(
        worktree,
        ".git",
        `gitdir: ${NodePath.join(scratch, "moved", ".git", "worktrees", "x")}\n`,
      );
    }
  };
  const inspect = (input: ReturnType<typeof shipItem>["input"]) =>
    inspectVibeWorktreeCleanupStatus(runner, { ...input, requireMergedAncestor: true });

  for (const dotGit of ["keep", "remove", "stale"] as const) {
    it.effect(`removes a clean checkout Git no longer lists (.git ${dotGit})`, () =>
      Effect.gen(function* () {
        initRepo();
        const { branch, worktree, input } = shipItem(`clean-${dotGit}`);
        forget(worktree, dotGit);
        expect(yield* isVibeWorktreeOfRepository(runner, repo, worktree)).toBe(false);
        // The comparison never touches the repository's own index or staging.
        write(repo, "app.txt", "staged change\n");
        git(repo, "add", "app.txt");
        const indexBefore = NodeFS.readFileSync(NodePath.join(repo, ".git", "index"));
        const statusBefore = git(repo, "status", "--porcelain=v1");

        const inspected = yield* inspect(input);
        expect(inspected.reason).toBeNull();
        expect(inspected.removableCleanly).toBe(true);
        expect(NodeFS.readFileSync(NodePath.join(repo, ".git", "index"))).toEqual(indexBefore);

        const result = yield* cleanUpVibeItemDetailed(runner, input);
        expect(result).toEqual({ worktreeRemoved: true, branchDeleted: true, notes: [] });
        expect(NodeFS.existsSync(worktree)).toBe(false);
        expect(git(repo, "branch", "--list", branch)).toBe("");
        expect(NodeFS.readFileSync(NodePath.join(repo, ".git", "index"))).toEqual(indexBefore);
        expect(git(repo, "status", "--porcelain=v1")).toBe(statusBefore);
        expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(worktree);
      }),
    );
  }

  it.effect("removes the folder but keeps a branch that gained commits after shipping", () =>
    Effect.gen(function* () {
      initRepo();
      const { branch, worktree, input } = shipItem("later-commit");
      write(worktree, "feature.txt", "follow-up\n");
      git(worktree, "add", "--all");
      git(worktree, "commit", "--message", "follow-up after release");
      const tip = git(worktree, "rev-parse", "HEAD");
      forget(worktree, "remove");

      // The folder matches the branch tip, which stays in Git.
      expect((yield* inspect(input)).removableCleanly).toBe(true);
      const result = yield* cleanUpVibeItemDetailed(runner, input);
      expect(result.worktreeRemoved).toBe(true);
      expect(result.branchDeleted).toBe(false);
      expect(result.notes.join(" ")).toContain("not on the target branch");
      expect(NodeFS.existsSync(worktree)).toBe(false);
      expect(git(repo, "rev-parse", branch)).toBe(tip);
    }),
  );

  it.effect("offers a confirmed discard for local differences instead of deleting them", () =>
    Effect.gen(function* () {
      initRepo();
      const { branch, worktree, input } = shipItem("dirty");
      forget(worktree, "remove");
      write(worktree, "feature.txt", "edited after shipping\n");
      write(worktree, "notes.txt", "untracked work\n");
      NodeFS.rmSync(NodePath.join(worktree, "app.txt"));

      const inspected = yield* inspect(input);
      expect(inspected.removableCleanly).toBe(false);
      expect(inspected.reason).toBe("uncommitted-changes");
      expect(inspected.cause).toBe("local-changes");
      // A deleted tracked file loses nothing: only the edit and the new file count.
      expect(inspected.detail).toContain("2 files or folders differ from the shipped commit");
      expect(inspected.dirtyFiles).toEqual(
        expect.arrayContaining(["feature.txt", "notes.txt", "Ignored · node_modules/"]),
      );
      expect(inspected.dirtyFileCount).toBe(3);
      expect(inspected.ignoredFileCount).toBe(1);
      const token = inspected.discard?.token;
      expect(token).toBeTruthy();

      const kept = yield* cleanUpVibeItemDetailed(runner, input);
      expect(kept.worktreeRemoved).toBe(false);
      expect(read(worktree, "notes.txt")).toBe("untracked work\n");

      // A stale confirmation never discards a checkout that changed since,
      // even when only the content of an already listed file changed.
      write(worktree, "notes.txt", "more untracked work\n");
      const stale = yield* forceRemoveVibeWorktreeDetailed(runner, {
        ...input,
        discardTokens: new Set([token!]),
      });
      expect(stale.worktreeRemoved).toBe(false);
      expect(NodeFS.existsSync(worktree)).toBe(true);

      const refreshed = yield* inspect(input);
      expect(refreshed.discard?.token).not.toBe(token);
      const discarded = yield* forceRemoveVibeWorktreeDetailed(runner, {
        ...input,
        discardTokens: new Set([refreshed.discard!.token]),
      });
      expect(discarded).toEqual({ worktreeRemoved: true, branchDeleted: true, notes: [] });
      expect(NodeFS.existsSync(worktree)).toBe(false);
      expect(git(repo, "branch", "--list", branch)).toBe("");
    }),
  );

  it.effect("preserves sensitive files from automatic cleanup", () =>
    Effect.gen(function* () {
      initRepo();
      const { worktree, input } = shipItem("secret");
      forget(worktree, "stale");
      write(worktree, ".env", "API_TOKEN=keep-me\n");

      const inspected = yield* inspect(input);
      expect(inspected.removableCleanly).toBe(false);
      expect(inspected.reason).toBe("uncommitted-changes");
      expect(inspected.cause).toBe("sensitive-files");
      expect(inspected.detail).toContain("Sensitive local files");
      expect(inspected.dirtyFiles?.[0]).toBe(".env");
      expect(inspected.discard?.token).toBeTruthy();
      expect((yield* cleanUpVibeItemDetailed(runner, input)).worktreeRemoved).toBe(false);
      expect(read(worktree, ".env")).toBe("API_TOKEN=keep-me\n");
    }),
  );

  for (const [dotGit, secret] of [
    ["keep", "local/a/b/.env"],
    ["remove", "local/a/b/.env"],
    // Deeper than the interrupted-removal scan reaches, with .git kept.
    ["keep", "local/a/b/c/d/.env"],
  ] as const) {
    it.effect(`keeps ${secret} inside an ignored folder (.git ${dotGit})`, () =>
      Effect.gen(function* () {
        initRepo();
        write(repo, ".git/info/exclude", "local/\n");
        const { worktree, input } = shipItem(`deep-secret-${dotGit}-${secret.length}`);
        forget(worktree, dotGit);
        NodeFS.mkdirSync(NodePath.join(worktree, NodePath.dirname(secret)), { recursive: true });
        write(worktree, secret, "API_TOKEN=keep-me\n");

        const inspected = yield* inspect(input);
        expect(inspected.removableCleanly).toBe(false);
        expect(inspected.detail).toContain("Sensitive local files");
        expect(inspected.dirtyFiles).toContain(secret);
        const token = inspected.discard?.token;
        expect(token).toBeTruthy();
        expect((yield* cleanUpVibeItemDetailed(runner, input)).worktreeRemoved).toBe(false);
        expect(read(worktree, secret)).toBe("API_TOKEN=keep-me\n");

        // Explicit confirmation still removes it.
        const discarded = yield* forceRemoveVibeWorktreeDetailed(runner, {
          ...input,
          discardTokens: new Set([token!]),
        });
        expect(discarded.worktreeRemoved).toBe(true);
        expect(NodeFS.existsSync(worktree)).toBe(false);
      }),
    );
  }

  for (const dotGit of ["keep", "remove"] as const) {
    it.effect(
      `treats an unchanged key fixture the shipped commit tracks as nothing local (.git ${dotGit})`,
      () =>
        Effect.gen(function* () {
          initRepo();
          NodeFS.mkdirSync(NodePath.join(repo, "test", "fixtures"), { recursive: true });
          write(repo, "test/fixtures/server.key", "public test fixture\n");
          git(repo, "add", "--all");
          git(repo, "commit", "--message", "tracked fixture");
          const { branch, worktree, input } = shipItem(`tracked-fixture-${dotGit}`);
          forget(worktree, dotGit);
          expect((yield* inspect(input)).removableCleanly).toBe(true);
          const result = yield* cleanUpVibeItemDetailed(runner, input);
          expect(result.worktreeRemoved).toBe(true);
          expect(NodeFS.existsSync(worktree)).toBe(false);
          expect(git(repo, "branch", "--list", branch)).toBe("");
        }),
    );
  }

  it.effect("re-walks the folder for secrets before finishing an interrupted removal", () =>
    Effect.gen(function* () {
      initRepo();
      write(repo, ".git/info/exclude", "local/\n");
      const { worktree, input } = shipItem("late-secret");
      forget(worktree, "keep");
      let checks = 0;
      const result = yield* cleanUpVibeItemDetailed(runner, {
        ...input,
        // Inspection checks inactivity twice; the next check runs under the lock.
        stillInactive: Effect.sync(() => {
          checks += 1;
          if (checks === 3) {
            NodeFS.mkdirSync(NodePath.join(worktree, "local", "a", "b", "c", "d"), {
              recursive: true,
            });
            write(worktree, "local/a/b/c/d/.env", "API_TOKEN=late\n");
          }
          return true;
        }),
      });
      expect(result.worktreeRemoved).toBe(false);
      expect(read(worktree, "local/a/b/c/d/.env")).toBe("API_TOKEN=late\n");
    }),
  );

  it.effect("never prunes registrations of checkouts on a disconnected drive", () =>
    Effect.gen(function* () {
      initRepo();
      const { worktree, input } = shipItem("prune-guard");
      forget(worktree, "remove");
      const elsewhere = addWorktree({ cwd: repo, baseBranch: "main", branch: "vibe/on-drive" });
      const drive = NodePath.join(scratch, "drive");
      NodeFS.mkdirSync(drive);
      git(repo, "worktree", "move", elsewhere, NodePath.join(drive, "vibe-on-drive"));
      NodeFS.rmSync(drive, { recursive: true, force: true });

      const result = yield* cleanUpVibeItemDetailed(runner, input);
      expect(result.worktreeRemoved).toBe(true);
      expect(NodeFS.existsSync(worktree)).toBe(false);
      expect(git(repo, "worktree", "list", "--porcelain")).toContain("vibe-on-drive");
    }),
  );

  it.effect("defers removal when a file changes between inspection and removal", () =>
    Effect.gen(function* () {
      initRepo();
      const { worktree, input } = shipItem("racing-edit");
      forget(worktree, "remove");
      let checks = 0;
      const result = yield* cleanUpVibeItemDetailed(runner, {
        ...input,
        // The second check runs under the removal lock, just before the recheck.
        stillInactive: Effect.sync(() => {
          checks += 1;
          if (checks === 2) write(worktree, "feature.txt", "edited during cleanup\n");
          return true;
        }),
      });
      expect(result.worktreeRemoved).toBe(false);
      expect(read(worktree, "feature.txt")).toBe("edited during cleanup\n");
    }),
  );

  it.effect("never touches a folder that holds another repository", () =>
    Effect.gen(function* () {
      initRepo();
      const { worktree, input } = shipItem("foreign");
      forget(worktree, "remove");
      // A nested clone at the same path: its own .git directory.
      git(worktree, "init", "--initial-branch=main");
      const nested = yield* inspect(input);
      expect(nested.reason).toBe("unregistered");
      expect(nested.cause).toBe("unrecognized-folder");
      expect(nested.detail).toContain("different Git repository");
      expect(nested.discard).toBeUndefined();
      expect((yield* cleanUpVibeItemDetailed(runner, input)).worktreeRemoved).toBe(false);
      const discard = yield* forceRemoveVibeWorktreeDetailed(runner, {
        ...input,
        discardTokens: new Set(["anything"]),
      });
      expect(discard.worktreeRemoved).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(worktree, "feature.txt"))).toBe(true);

      // A linked checkout of a different, live repository.
      NodeFS.rmSync(NodePath.join(worktree, ".git"), { recursive: true, force: true });
      const other = NodePath.join(scratch, "other");
      NodeFS.mkdirSync(other);
      git(other, "init", "--initial-branch=main");
      git(other, "config", "user.name", "Test Author");
      git(other, "config", "user.email", "work@example.com");
      git(other, "config", "commit.gpgsign", "false");
      git(other, "commit", "--allow-empty", "--message", "other");
      const otherCheckout = NodePath.join(scratch, "other-checkout");
      git(other, "worktree", "add", "--detach", otherCheckout);
      NodeFS.copyFileSync(NodePath.join(otherCheckout, ".git"), NodePath.join(worktree, ".git"));
      const linked = yield* inspect(input);
      expect(linked.reason).toBe("unregistered");
      expect(linked.detail).toContain("different Git repository");
      expect((yield* cleanUpVibeItemDetailed(runner, input)).worktreeRemoved).toBe(false);
      expect(NodeFS.existsSync(worktree)).toBe(true);
    }),
  );

  it.effect("needs a shipped commit to prove anything", () =>
    Effect.gen(function* () {
      initRepo();
      const { worktree, input } = shipItem("unshipped");
      forget(worktree, "remove");
      const inspected = yield* inspect({ ...input, shippedCommit: null });
      expect(inspected.reason).toBe("unregistered");
      expect(inspected.removableCleanly).toBe(false);
      expect(
        (yield* cleanUpVibeItemDetailed(runner, { ...input, shippedCommit: null })).worktreeRemoved,
      ).toBe(false);
      expect(NodeFS.existsSync(worktree)).toBe(true);
    }),
  );

  it.effect("reports a missing checkout folder only when its parent folder is present", () =>
    Effect.gen(function* () {
      initRepo();
      const { worktree, input } = shipItem("gone");
      NodeFS.rmSync(worktree, { recursive: true, force: true });
      const gone = yield* inspect(input);
      expect(gone.checkoutMissing).toBe(true);
      const unmounted = yield* inspect({
        ...input,
        worktree: NodePath.join(scratch, "unmounted-drive", "repo", "vibe-gone"),
      });
      expect(unmounted.checkoutMissing).toBeUndefined();
      expect(unmounted.detail).toContain("unavailable");
    }),
  );

  it.effect("settles a missing checkout's registration and merged branch", () =>
    Effect.gen(function* () {
      initRepo();
      const { branch, worktree, input } = shipItem("vanished");
      NodeFS.rmSync(worktree, { recursive: true, force: true });
      // Another checkout's folder sits on a disconnected drive: no prune yet.
      const elsewhere = addWorktree({ cwd: repo, baseBranch: "main", branch: "vibe/elsewhere" });
      const drive = NodePath.join(scratch, "drive");
      NodeFS.mkdirSync(drive);
      const onDrive = NodePath.join(drive, "vibe-elsewhere");
      git(repo, "worktree", "move", elsewhere, onDrive);
      NodeFS.rmSync(drive, { recursive: true, force: true });
      const deferred = yield* releaseMissingCheckoutBranch(runner, input);
      expect(deferred.deleted).toBe(false);
      expect(deferred.retry).toBe(true);
      expect(deferred.note).toContain("unavailable");
      expect(git(repo, "worktree", "list", "--porcelain")).toContain("vibe-elsewhere");

      // The drive is back (its checkout was deleted meanwhile): pruning is safe again.
      NodeFS.mkdirSync(drive);
      const released = yield* releaseMissingCheckoutBranch(runner, input);
      expect(released).toEqual({ deleted: true, note: null, retry: false });
      expect(git(repo, "branch", "--list", branch)).toBe("");
      expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(worktree);
    }),
  );
});

describe("findContainedCommits", () => {
  const commitFile = (file: string, text = `${file}\n`) => {
    write(repo, file, text);
    git(repo, "add", "--all");
    git(repo, "commit", "--message", `change ${file}`);
    return git(repo, "rev-parse", "HEAD");
  };
  /** Copies `commit`'s tree onto `parents` under a new message, as a history rewrite does. */
  const rewrite = (commit: string, ...parents: Array<string>) =>
    git(
      repo,
      "commit-tree",
      `${commit}^{tree}`,
      ...parents.flatMap((parent) => ["-p", parent]),
      "-m",
      "rewritten",
    );
  const contained = (tip: string, commits: ReadonlyArray<string>, using = runner) =>
    findContainedCommits(using, { root: repo, tip, commits }).pipe(
      Effect.map((found) => [...found].toSorted()),
    );
  /** `main` with one commit and a merge on top of the first commit, and a rewritten copy. */
  const rewrittenHistory = () => {
    initRepo();
    const base = git(repo, "rev-parse", "HEAD");
    const change = commitFile("change.txt");
    git(repo, "checkout", "-q", "-b", "side", base);
    const side = commitFile("side.txt");
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--no-edit", "side");
    const merge = git(repo, "rev-parse", "HEAD");
    const newChange = rewrite(change, base);
    const newMerge = rewrite(merge, newChange, rewrite(side, base));
    return { base, change, side, merge, newChange, newMerge };
  };
  const failing = (
    matches: (args: ReadonlyArray<string>) => boolean,
    outcome: ReturnType<VibeGitRunner["run"]>,
  ): VibeGitRunner => ({
    ...runner,
    run: (cwd, args, options) => (matches(args) ? outcome : runner.run(cwd, args, options)),
  });

  it.effect("proves ancestors and rewritten commits, including a merge", () =>
    Effect.gen(function* () {
      const { base, change, side, merge, newMerge } = rewrittenHistory();
      expect(git(repo, "merge-base", newMerge, merge)).toBe(base);
      const commits = [base, change, side, merge];
      expect(yield* contained(newMerge, commits)).toEqual(commits.toSorted());
      // Recorded commit ids may be uppercase.
      expect(yield* contained(newMerge.toUpperCase(), [change.toUpperCase()])).toEqual([change]);
    }),
  );

  it.effect("proves a rewrite that reaches back to the first commit", () =>
    Effect.gen(function* () {
      const { base, change } = rewrittenHistory();
      const newBase = rewrite(base);
      const tip = rewrite(change, newBase);
      expect(runGit(repo, ["merge-base", tip, change]).exitCode).toBe(1);
      expect(yield* contained(tip, [base, change])).toEqual([base, change].toSorted());
    }),
  );

  it.effect("does not take an undeployed revert for the older commit whose tree it has", () =>
    Effect.gen(function* () {
      const { change, newMerge } = rewrittenHistory();
      git(repo, "checkout", "-q", "-b", "revert", change);
      commitFile("change.txt", "changed again\n");
      const revert = commitFile("change.txt");
      expect(git(repo, "rev-parse", `${revert}^{tree}`)).toBe(
        git(repo, "rev-parse", `${change}^{tree}`),
      );
      expect(yield* contained(newMerge, [revert, change])).toEqual([change]);
    }),
  );

  it.effect("refuses commits on top of the tip, squashed ones and swapped merge parents", () =>
    Effect.gen(function* () {
      const { base, change, side, merge, newChange, newMerge } = rewrittenHistory();
      expect(yield* contained(newChange, [rewrite(newMerge, newChange)])).toEqual([]);
      const squashed = rewrite(merge, base);
      expect(yield* contained(squashed, [change, side, merge])).toEqual([]);
      const swapped = rewrite(merge, side, change);
      expect(yield* contained(swapped, [merge])).toEqual([]);
    }),
  );

  it.effect("ignores missing and malformed commits without losing a valid one", () =>
    Effect.gen(function* () {
      const { change, newMerge } = rewrittenHistory();
      const commits = ["f".repeat(40), "--all", "main", "", change];
      expect(yield* contained(newMerge, commits)).toEqual([change]);
      expect(yield* contained("main", [change])).toEqual([]);
      expect(yield* contained("e".repeat(40), [change])).toEqual([]);
    }),
  );

  it.effect("proves only ancestors when Git cannot list the history", () =>
    Effect.gen(function* () {
      const { base, change, newMerge } = rewrittenHistory();
      const isRevList = (args: ReadonlyArray<string>) => args[0] === "rev-list";
      const listed = yield* runner.run(repo, [
        "rev-list",
        "--reverse",
        "--topo-order",
        "--no-commit-header",
        "--format=%H %T %P",
        newMerge,
        change,
      ]);
      // The full listing is what proves `change`, so each case below fails for its own reason.
      expect(
        yield* contained(newMerge, [change], failing(isRevList, Effect.succeed(listed))),
      ).toEqual([change]);
      const row = listed.stdout.split("\n")[0]!;
      for (const outcome of [
        Effect.succeed({ ...listed, exitCode: 128 }),
        Effect.succeed({ ...listed, stdoutTruncated: true }),
        Effect.succeed({ ...listed, stdout: `${listed.stdout}not a row\n` }),
        Effect.succeed({ ...listed, stdout: `${`${row}\n`.repeat(20_000)}${listed.stdout}` }),
        Effect.fail(new VibeGitError({ operation: "git rev-list", detail: "timed out" })),
      ])
        expect(yield* contained(newMerge, [base, change], failing(isRevList, outcome))).toEqual([
          base,
        ]);
      const noAnswer = failing(
        (args) => args[0] === "merge-base",
        Effect.fail(new VibeGitError({ operation: "git merge-base", detail: "timed out" })),
      );
      expect(yield* contained(newMerge, [base, change], noAnswer)).toEqual([]);
    }),
  );

  it.effect("proves only ancestors in a shallow repository, which hides parents", () =>
    Effect.gen(function* () {
      const { change, merge, newMerge } = rewrittenHistory();
      write(repo, NodePath.join(".git", "shallow"), `${merge}\n${newMerge}\n`);
      expect(git(repo, "rev-parse", "--is-shallow-repository")).toBe("true");
      expect(yield* contained(newMerge, [newMerge, merge, change])).toEqual([newMerge]);
    }),
  );

  it.effect("bounds the commits, histories, output and time of one check", () =>
    Effect.gen(function* () {
      const { change, newMerge } = rewrittenHistory();
      const calls: Array<{ args: ReadonlyArray<string>; timeoutMs: number | undefined }> = [];
      const oid = (index: number) => index.toString(16).padStart(40, "0");
      // Every commit has its own base, so each one would need its own history listing.
      const counting: VibeGitRunner = {
        ...runner,
        run: (_cwd, args, options) => {
          calls.push({ args, timeoutMs: options?.timeoutMs });
          expect(options?.maxOutputBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
          return Effect.succeed({
            exitCode: 0,
            stdout:
              args[0] === "merge-base"
                ? `${oid(1000 + calls.length)}\n`
                : args[0] === "rev-parse"
                  ? "false\n"
                  : "",
            stderr: "",
          });
        },
      };
      const commits = Array.from({ length: 100 }, (_, index) => oid(index + 1));
      expect(yield* contained(newMerge, commits, counting)).toEqual([]);
      const count = (command: string) => calls.filter((call) => call.args[0] === command).length;
      expect([count("merge-base"), count("rev-parse"), count("rev-list")]).toEqual([64, 1, 4]);
      expect(calls.every((call) => call.timeoutMs === 10_000)).toBe(true);
      expect(calls.at(-1)?.args).toContain("--max-count=20001");

      const stuck = failing((args) => args[0] === "rev-list", Effect.never);
      const fiber = yield* contained(newMerge, [newMerge, change], stuck).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust(20_000);
      expect(yield* Fiber.join(fiber)).toEqual([newMerge]);
    }),
  );
});
