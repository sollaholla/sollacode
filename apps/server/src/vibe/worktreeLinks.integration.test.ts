// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Builds throwaway git repositories and real folder links in a temp directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  UnlinkFolderLink,
  detachWorktreeLinks,
  restoreWorktreeLinks,
} from "../vcs/worktreeLinks.ts";
import type { VerificationCommand, VerificationProject } from "./verification/config.ts";
import { hashFile, isWindows } from "./verification/files.ts";
import { resolveGitBinary, runGit as git } from "./verification/integration.test-fixture.ts";
import { openReceiptStore } from "./verification/receipts.ts";
import {
  linkReadOnlyNodeModulesAsync,
  receiptKey,
  runVerification,
} from "./verification/runner.ts";
import {
  cleanUpOrphanedVibeWorktree,
  cleanUpPartialVibeWorktree,
  forceRemoveVibeWorktreeDetailed,
  inspectVibeWorktreeCleanupStatus,
  prepareVibeReviewWorktree,
  pruneStaleVibeWorktreeRegistrations,
  removeVibeReviewWorktree,
  type VibeGitRunner,
} from "./vibeGit.ts";

/**
 * Removing a worktree must never empty the folders its links lead to. Only Git
 * for Windows follows such links, and only junctions, so the proof is this file
 * on Windows, where every link below is a real junction. Elsewhere the links
 * are symlinks and the host is reported as Windows: that covers finding,
 * detaching and restoring them, and that Git runs only once they are gone.
 */

const packages = {
  plain: "node_modules/pkg-a",
  scoped: "node_modules/@acme/pkg-b",
  nested: "a/b/node_modules/pkg-c",
};
const packagePaths = Object.values(packages);

let scratch: string;
let repo: string;

const write = (path: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, text);
};
const isLink = (path: string) =>
  NodeFS.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
const linksIn = (worktree: string) =>
  packagePaths.filter((path) => isLink(NodePath.join(worktree, path)));

const report = (line: string) => console.log(line);
/** Windows allows real symlinks only to administrators and in developer mode. */
const linkRelatively = (target: string, path: string) => {
  try {
    NodeFS.symlinkSync(target, path, "dir");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    report("WORKTREE_LINK_SKIPPED: this account may not create symlinks");
    return false;
  }
};

/** How many of the main checkout's package files still have their contents. */
const survivors = () =>
  packagePaths.flatMap((path) =>
    ["package.json", "lib/index.js"].filter((file) => {
      const full = NodePath.join(repo, path, file);
      return NodeFS.existsSync(full) && NodeFS.readFileSync(full, "utf8") === `${path}/${file}\n`;
    }),
  ).length;
const allFiles = packagePaths.length * 2;

/** What `git worktree remove` found when it ran: the package links still in the worktree. */
let linksSeenByGit: Array<ReadonlyArray<string>>;

const runner: VibeGitRunner = {
  run: (cwd, args, options) =>
    Effect.sync(() => {
      if (args[0] === "worktree" && args[1] === "remove")
        linksSeenByGit.push(linksIn(args.at(-1)!));
      const result = NodeChildProcess.spawnSync("git", args, {
        cwd,
        encoding: "utf8",
        env: { ...process.env, ...options?.env },
      });
      options?.consumeStdout?.(Buffer.from(result.stdout ?? ""));
      return {
        exitCode: result.status ?? 1,
        stdout: options?.consumeStdout ? "" : (result.stdout ?? ""),
        stderr: result.stderr ?? "",
      };
    }),
  createWorktree: () => Effect.die("not used"),
};

const onWindows = Effect.provideService(HostProcessPlatform, "win32");
/** Every link refuses to go, as one held open or without delete rights does. */
const withStuckLinks = Effect.provideService(UnlinkFolderLink, () =>
  Promise.reject(Object.assign(new Error("not permitted"), { code: "EPERM" })),
);

const writePackages = () => {
  for (const path of packagePaths)
    for (const file of ["package.json", "lib/index.js"])
      write(NodePath.join(repo, path, file), `${path}/${file}\n`);
};

const initRepo = (options: { readonly ignoreNodeModules?: boolean } = {}) => {
  NodeFS.mkdirSync(repo);
  git(repo, "init", "-q", "--initial-branch=main");
  write(NodePath.join(repo, "app.txt"), "one\n");
  // The linker only follows folders the commit has.
  write(NodePath.join(repo, "a/b/tracked.txt"), "tracked\n");
  if (options.ignoreNodeModules !== false)
    write(NodePath.join(repo, ".gitignore"), "node_modules/\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  writePackages();
};

const linkPackages = (worktree: string) =>
  Effect.promise(() => linkReadOnlyNodeModulesAsync(repo, worktree)).pipe(
    Effect.andThen(Effect.sync(() => expect(linksIn(worktree)).toEqual(packagePaths))),
  );

const addLinkedWorktree = Effect.fn("addLinkedWorktree")(function* (
  name: string,
  ...args: ReadonlyArray<string>
) {
  const worktree = NodePath.join(scratch, name);
  git(repo, "worktree", "add", "-q", ...args, worktree, "main");
  yield* linkPackages(worktree);
  return worktree;
});

const expectRemoved = (worktree: string) => {
  expect(survivors()).toBe(allFiles);
  expect(NodeFS.existsSync(worktree)).toBe(false);
  expect(git(repo, "worktree", "list")).not.toContain(NodePath.basename(worktree));
};
const expectKept = (worktree: string) => {
  expect(survivors()).toBe(allFiles);
  expect(linksIn(worktree)).toEqual(packagePaths);
  expect(NodeFS.existsSync(NodePath.join(worktree, "app.txt"))).toBe(true);
  expect(git(repo, "worktree", "list")).toContain(NodePath.basename(worktree));
};
const stuckReason =
  /Could not detach the folder link .*pkg-.* \(EPERM\), so the worktree was kept\./u;

beforeEach(() => {
  // Windows runners can hand out a short path name; Git prints the long one.
  scratch = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "worktree-links-")),
  );
  repo = NodePath.join(scratch, "repo");
  linksSeenByGit = [];
});
// Retries ride out antivirus or a process that is still exiting on Windows.
afterEach(() =>
  NodeFS.promises.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
);

describe(`worktree removal with ${isWindows ? "real junctions" : "symlinks standing in for junctions"}`, () => {
  // Not an assertion: a Git that stops doing this must not fail the build, but
  // the lines say whether the tests below had something to prevent.
  it.effect("records what git alone does to the linked packages", () =>
    Effect.gen(function* () {
      initRepo({ ignoreNodeModules: false });
      const record = (command: string) =>
        report(
          `WORKTREE_LINK_CONTROL: ${git(repo, "--version")}; ${survivors()} of ${allFiles} package files survive ${command}`,
        );
      const raw = (cwd: string, ...args: ReadonlyArray<string>) =>
        NodeChildProcess.spawnSync("git", args, { cwd });
      const worktree = yield* addLinkedWorktree("control", "--detach");
      raw(worktree, "clean", "-fd");
      record("git clean -fd");

      raw(repo, "worktree", "remove", "--force", "--force", "--", worktree);
      writePackages();
      const second = yield* addLinkedWorktree("control-2", "--detach");
      raw(repo, "worktree", "remove", "--force", "--force", "--", second);
      record("git worktree remove --force --force");
    }),
  );

  it.effect("a review worktree is prepared, refreshed and removed", () =>
    Effect.gen(function* () {
      initRepo();
      const commit = git(repo, "rev-parse", "HEAD");
      const worktreePath = NodePath.join(scratch, "vibe-review-aaaaaaaa");
      const input = { repositoryRoot: repo, worktreePath, commit, linkNodeModulesFrom: repo };
      expect((yield* prepareVibeReviewWorktree(runner, input)).ok).toBe(true);
      expect(linksIn(worktreePath)).toEqual(packagePaths);
      expect((yield* prepareVibeReviewWorktree(runner, input)).ok).toBe(true);
      expect(linksIn(worktreePath)).toEqual(packagePaths);

      expect(yield* removeVibeReviewWorktree(runner, input)).toBeNull();
      expect(linksSeenByGit).toEqual([[]]);
      expectRemoved(worktreePath);
    }).pipe(onWindows),
  );

  it.effect("refreshing leaves the packages alone when node_modules is not ignored", () =>
    Effect.gen(function* () {
      initRepo({ ignoreNodeModules: false });
      const commit = git(repo, "rev-parse", "HEAD");
      const worktreePath = NodePath.join(scratch, "vibe-review-aaaaaaaa");
      const input = { repositoryRoot: repo, worktreePath, commit, linkNodeModulesFrom: repo };
      expect((yield* prepareVibeReviewWorktree(runner, input)).ok).toBe(true);
      write(NodePath.join(worktreePath, "scratch.log"), "reviewer scratch\n");

      expect((yield* prepareVibeReviewWorktree(runner, input)).ok).toBe(true);
      expect(survivors()).toBe(allFiles);
      expect(linksIn(worktreePath)).toEqual(packagePaths);
      expect(NodeFS.existsSync(NodePath.join(worktreePath, "scratch.log"))).toBe(false);
    }).pipe(onWindows),
  );

  it.effect("a kept item worktree and an orphaned review worktree are cleaned up", () =>
    Effect.gen(function* () {
      initRepo();
      const item = yield* addLinkedWorktree("vibe-item-1", "-b", "vibe/item-1");
      const cleaned = yield* cleanUpOrphanedVibeWorktree(runner, {
        root: repo,
        worktree: item,
        branch: "vibe/item-1",
        baseBranch: "main",
        stillInactive: Effect.succeed(true),
      });
      expect(cleaned).toEqual({ worktreeRemoved: true, branchDeleted: true, notes: [] });
      expectRemoved(item);

      const review = yield* addLinkedWorktree("vibe-review-bbbbbbbb", "--detach");
      const orphan = yield* cleanUpOrphanedVibeWorktree(runner, {
        root: repo,
        worktree: review,
        branch: null,
      });
      expect(orphan.worktreeRemoved).toBe(true);
      expect(linksSeenByGit).toEqual([[], []]);
      expectRemoved(review);
    }).pipe(onWindows),
  );

  it.effect("a discarded item worktree, an interrupted one and a stale registration go", () =>
    Effect.gen(function* () {
      initRepo();
      const dirty = yield* addLinkedWorktree("vibe-dirty", "-b", "vibe/dirty");
      write(NodePath.join(dirty, "app.txt"), "local edit\n");
      const target = { root: repo, worktree: dirty, branch: "vibe/dirty", baseBranch: "main" };
      const { discard } = yield* inspectVibeWorktreeCleanupStatus(runner, {
        ...target,
        requireMergedAncestor: true,
      });
      const forced = yield* forceRemoveVibeWorktreeDetailed(runner, {
        ...target,
        discardTokens: new Set([discard!.token]),
      });
      expect(forced.worktreeRemoved).toBe(true);
      expectRemoved(dirty);

      const lock = ["--lock", "--reason", "initializing"];
      const interrupted = yield* addLinkedWorktree("vibe-half", ...lock, "-b", "vibe/half");
      expect(
        yield* cleanUpPartialVibeWorktree(runner, {
          root: repo,
          branch: "vibe/half",
          baseBranch: "main",
        }),
      ).toEqual({ cleared: true });
      expectRemoved(interrupted);

      const stale = yield* addLinkedWorktree("vibe-review-cccccccc", ...lock, "--detach");
      const pruned = yield* pruneStaleVibeWorktreeRegistrations(runner, {
        repositoryRoot: repo,
        ownedPath: () => Effect.succeed(true),
        minAgeMs: 0,
      });
      expect(pruned).toHaveLength(1);
      expect(linksSeenByGit).toEqual([[], [], []]);
      expectRemoved(stale);
    }).pipe(onWindows),
  );

  it("a verification run's own checkout is removed", async () => {
    initRepo();
    const store = openReceiptStore(NodePath.join(scratch, "state"))!;
    const gitPath = resolveGitBinary(repo);
    const checkLinks = `for (const p of ${JSON.stringify(packagePaths)}) if (!require("node:fs").lstatSync(p).isSymbolicLink()) process.exit(6)`;
    const command: VerificationCommand = {
      id: "links",
      argv: [process.execPath, "-e", checkLinks],
      timeoutSeconds: 60,
      resultFiles: [],
    };
    const project: VerificationProject = {
      repositoryRoot: repo,
      codex: { path: "host-worktree", sha256: "0".repeat(64) },
      git: { path: gitPath, sha256: (await hashFile(gitPath, 2 ** 31))! },
      limits: { diskReserveBytes: 1, memoryReserveBytes: 0 },
      commands: [command],
    };
    const commit = git(repo, "rev-parse", "HEAD");
    const runsDirectory = NodePath.join(scratch, "state", "runs");
    const kept: Array<string> = [];
    const receipt = await runVerification({
      store,
      runsDirectory,
      project,
      command,
      commit,
      key: receiptKey(project, command, commit),
      now: () => "2026-12-22T12:00:00.000Z",
      adHoc: true,
      executionMode: "host-worktree",
      linkNodeModules: true,
      checkRoom: async () => null,
      onRunFolderKept: (folder) => kept.push(folder),
    });
    expect([receipt.status, receipt.reason]).toEqual(["passed", undefined]);
    expect(survivors()).toBe(allFiles);
    expect(NodeFS.readdirSync(runsDirectory)).toEqual([]);
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(kept).toEqual([]);
    // Finding leftover processes takes most of a minute on a Windows runner.
  }, 180_000);

  it.effect("links Git can handle itself are left to it", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = yield* addLinkedWorktree("vibe-review-dddddddd", "--detach");
      write(NodePath.join(scratch, "elsewhere", "keep.txt"), "keep\n");
      if (!linkRelatively("../elsewhere", NodePath.join(worktree, "relative"))) return;
      let relativeSeen = false;
      const watching: VibeGitRunner = {
        ...runner,
        run: (cwd, args, options) => {
          if (args[1] === "remove") relativeSeen = isLink(NodePath.join(worktree, "relative"));
          return runner.run(cwd, args, options);
        },
      };
      yield* removeVibeReviewWorktree(watching, { repositoryRoot: repo, worktreePath: worktree });
      expect(relativeSeen).toBe(true);
      expect(NodeFS.readFileSync(NodePath.join(scratch, "elsewhere", "keep.txt"), "utf8")).toBe(
        "keep\n",
      );
      expectRemoved(worktree);
    }).pipe(onWindows),
  );
});

describe("a folder link that cannot be detached", () => {
  it.effect("keeps a review worktree and says why", () =>
    Effect.gen(function* () {
      initRepo();
      const worktreePath = yield* addLinkedWorktree("vibe-review-aaaaaaaa", "--detach");
      const target = { repositoryRoot: repo, worktreePath };
      expect(yield* removeVibeReviewWorktree(runner, target)).toMatch(stuckReason);
      const orphan = yield* cleanUpOrphanedVibeWorktree(runner, {
        root: repo,
        worktree: worktreePath,
        branch: null,
      });
      expect(orphan.worktreeRemoved).toBe(false);
      expect(orphan.notes.join()).toMatch(stuckReason);
      // A commit this repository does not have: the refresh fails, so it is removed first.
      const prepared = yield* prepareVibeReviewWorktree(runner, {
        ...target,
        commit: "0".repeat(40),
      });
      expect(prepared).toMatchObject({ ok: false, detail: expect.stringMatching(stuckReason) });
      expect(linksSeenByGit).toEqual([]);
      expectKept(worktreePath);
    }).pipe(withStuckLinks, onWindows),
  );

  it.effect("keeps an item worktree and says why", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = yield* addLinkedWorktree("vibe-item-1", "-b", "vibe/item-1");
      const cleaned = yield* cleanUpOrphanedVibeWorktree(runner, {
        root: repo,
        worktree,
        branch: "vibe/item-1",
        baseBranch: "main",
        stillInactive: Effect.succeed(true),
      });
      expect(cleaned).toMatchObject({ worktreeRemoved: false, branchDeleted: false });
      expect(cleaned.notes.join()).toMatch(stuckReason);
      expect(linksSeenByGit).toEqual([]);
      expectKept(worktree);

      // Interrupted while it was being added: it stays marked as such.
      git(repo, "worktree", "lock", "--reason", "initializing", worktree);
      const partial = yield* cleanUpPartialVibeWorktree(runner, {
        root: repo,
        branch: "vibe/item-1",
        baseBranch: "main",
        worktreePath: worktree,
      });
      expect(partial).toMatchObject({ cleared: false, detail: expect.stringMatching(stuckReason) });
      expect(git(repo, "worktree", "list", "--porcelain")).toContain("locked initializing");
      expect(linksSeenByGit).toEqual([]);
      expectKept(worktree);
    }).pipe(withStuckLinks, onWindows),
  );
});

describe("GitVcsDriver.removeWorktree", () => {
  const layer = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "worktree-links-config-" })),
    Layer.provideMerge(NodeServices.layer),
  );

  it.effect("keeps the linked packages, and a worktree it cannot remove keeps its links", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = yield* addLinkedWorktree("feature", "-b", "feature");
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const remove = driver.removeWorktree({ cwd: repo, path: "../feature", force: true });

      const stuck = yield* remove.pipe(withStuckLinks, Effect.flip);
      expect(stuck).toMatchObject({
        _tag: "GitCommandError",
        operation: "GitVcsDriver.removeWorktree",
        detail: expect.stringMatching(stuckReason),
      });
      expectKept(worktree);

      // Git's own refusal: the links were detached, so they have to come back.
      git(repo, "worktree", "lock", worktree);
      expect((yield* Effect.flip(remove)).detail).toMatch(/locked/u);
      expectKept(worktree);

      git(repo, "worktree", "unlock", worktree);
      yield* remove;
      expectRemoved(worktree);
    }).pipe(onWindows, Effect.provide(layer)),
  );
});

describe("detachWorktreeLinks", () => {
  const signal = new AbortController().signal;
  const unlink = (path: string) => NodeFS.promises.unlink(path);

  it.effect("takes only folder links that lead out of the worktree, and can put them back", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = yield* addLinkedWorktree("linked", "--detach");
      const link = (target: string, name: string) =>
        NodeFS.symlinkSync(target, NodePath.join(worktree, name), "junction");
      link(NodePath.join(worktree, "a"), "inside");
      link(NodePath.join(scratch, "gone"), "dangling");
      if (!isWindows) link(NodePath.join(repo, "app.txt"), "file");

      const links = yield* Effect.promise(() => detachWorktreeLinks(worktree, { signal, unlink }));
      expect(links.map(({ path }) => path).toSorted()).toEqual(
        [...packagePaths, "dangling"].map((path) => NodePath.join(worktree, path)).toSorted(),
      );
      expect(linksIn(worktree)).toEqual([]);
      expect(isLink(NodePath.join(worktree, "inside"))).toBe(true);
      if (!isWindows) expect(isLink(NodePath.join(worktree, "file"))).toBe(true);
      expect(survivors()).toBe(allFiles);

      // A link whose folder is gone, or whose name is taken, is not a failure.
      NodeFS.rmSync(NodePath.join(worktree, "a/b/node_modules"), { recursive: true });
      write(NodePath.join(worktree, "dangling"), "taken\n");
      expect(yield* Effect.promise(() => restoreWorktreeLinks(links))).toEqual([]);
      expect(linksIn(worktree)).toEqual([packages.plain, packages.scoped]);
    }),
  );

  it.effect("puts back what it detached when a later link fails or it is stopped", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = yield* addLinkedWorktree("linked", "--detach");
      for (const stop of ["fail", "abort"]) {
        const controller = new AbortController();
        let calls = 0;
        const attempt = detachWorktreeLinks(worktree, {
          signal: controller.signal,
          unlink: async (path) => {
            calls += 1;
            if (stop === "fail" && calls === packagePaths.length)
              throw Object.assign(new Error("busy"), { code: "EBUSY" });
            await unlink(path);
            if (stop === "abort" && calls === packagePaths.length) controller.abort();
          },
        });
        yield* Effect.promise(() =>
          stop === "fail"
            ? expect(attempt).rejects.toThrow(/\(EBUSY\), so the worktree was kept/u)
            : expect(attempt).rejects.toThrow(/abort/iu),
        );
        expect(calls).toBe(packagePaths.length);
        expectKept(worktree);
      }
    }),
  );

  it.effect("never touches a checkout that is not a linked worktree", () =>
    Effect.gen(function* () {
      initRepo();
      const outside = NodePath.join(scratch, "outside");
      NodeFS.mkdirSync(outside);
      NodeFS.symlinkSync(outside, NodePath.join(repo, "shared"), "junction");
      expect(yield* Effect.promise(() => detachWorktreeLinks(repo, { signal, unlink }))).toEqual(
        [],
      );
      expect(isLink(NodePath.join(repo, "shared"))).toBe(true);
    }),
  );

  it.effect.skipIf(isWindows || process.getuid?.() === 0)("fails when a folder is unreadable", () =>
    Effect.gen(function* () {
      initRepo();
      const worktree = yield* addLinkedWorktree("linked", "--detach");
      for (const [folder, reason] of [
        [worktree, /EACCES/u],
        [NodePath.join(worktree, "a"), /Could not check a for folder links \(EACCES\)/u],
      ] as const) {
        NodeFS.chmodSync(folder, 0o000);
        yield* Effect.promise(() =>
          expect(detachWorktreeLinks(worktree, { signal, unlink })).rejects.toThrow(reason),
        ).pipe(Effect.ensuring(Effect.sync(() => NodeFS.chmodSync(folder, 0o755))));
      }
      expectKept(worktree);
    }),
  );
});

describe("a verification run folder that cannot be deleted", () => {
  it.skipIf(isWindows || process.getuid?.() === 0)("is reported", async () => {
    initRepo();
    const store = openReceiptStore(NodePath.join(scratch, "state"))!;
    const gitPath = resolveGitBinary(repo);
    const command: VerificationCommand = {
      id: "locked",
      argv: [
        process.execPath,
        "-e",
        'const fs = require("node:fs"); fs.mkdirSync("locked"); fs.writeFileSync("locked/x", ""); fs.chmodSync("locked", 0o500)',
      ],
      timeoutSeconds: 60,
      resultFiles: [],
    };
    const project: VerificationProject = {
      repositoryRoot: repo,
      codex: { path: "host-worktree", sha256: "0".repeat(64) },
      git: { path: gitPath, sha256: (await hashFile(gitPath, 2 ** 31))! },
      limits: { diskReserveBytes: 1, memoryReserveBytes: 0 },
      commands: [command],
    };
    const commit = git(repo, "rev-parse", "HEAD");
    const runsDirectory = NodePath.join(scratch, "state", "runs");
    const kept: Array<string> = [];
    await runVerification({
      store,
      runsDirectory,
      project,
      command,
      commit,
      key: receiptKey(project, command, commit),
      now: () => "2026-12-22T12:00:00.000Z",
      adHoc: true,
      executionMode: "host-worktree",
      checkRoom: async () => null,
      onRunFolderKept: (folder) => kept.push(folder),
    });
    const [aside] = NodeFS.readdirSync(runsDirectory);
    NodeFS.chmodSync(NodePath.join(runsDirectory, aside!, "work", "locked"), 0o700);
    expect(aside).toMatch(/^\.discarded-/u);
    expect(kept.map((folder) => NodePath.dirname(folder))).toEqual([runsDirectory]);
  });
});
