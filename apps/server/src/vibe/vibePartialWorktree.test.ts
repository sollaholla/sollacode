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
  cleanUpPartialVibeWorktree,
  expectedVibeWorktreePath,
  type VibeGitRunner,
} from "./vibeGit.ts";
import { makeVibeGitRunner } from "./vibeGitRunner.ts";

// Real git against a throwaway repository. Reproduces what an interrupted
// `git worktree add` leaves behind and proves the next attempt is not
// poisoned by it.

const runGit = (cwd: string, args: ReadonlyArray<string>) => {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  return { exitCode: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};
const git = (cwd: string, ...args: Array<string>) => {
  const result = runGit(cwd, args);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};
const write = (dir: string, file: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, file)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, file), text);
};

const branch = "vibe/fix-login-timeout-1a2b3c4d";
let scratch: string;
let repo: string;
let worktreesDir: string;
let target: string;
let production: VibeGitRunner;

const DriverLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "vibe-partial-worktree-" })),
  Layer.provideMerge(NodeServices.layer),
);

const withProductionRunner = <A, E>(body: () => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    production = makeVibeGitRunner(yield* GitVcsDriver.GitVcsDriver);
    return yield* body();
  }).pipe(Effect.provide(DriverLayer));

const cleanUp = (worktreePath: string | null = target) =>
  cleanUpPartialVibeWorktree(production, {
    root: repo,
    branch,
    baseBranch: "main",
    worktreePath,
  });

const create = () =>
  production.createWorktree({ cwd: repo, baseBranch: "main", branch, path: target });

/** What the Windows host had: a partial checkout with no `.git`, no registration and no branch. */
const leaveInterruptedCheckout = () => {
  write(target, "Assets/Materials/Grass.mat", "partial\n");
  write(target, "AGENTS.md", "partial\n");
};

beforeEach(() => {
  scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-partial-"));
  repo = NodePath.join(scratch, "Acme");
  worktreesDir = NodePath.join(scratch, "worktrees");
  target = expectedVibeWorktreePath({ root: repo, worktreesDir, branch });
  NodeFS.mkdirSync(repo);
  git(repo, "init", "--initial-branch=main");
  git(repo, "config", "user.name", "Test Author");
  git(repo, "config", "user.email", "work@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  write(repo, "app.txt", "one\n");
  git(repo, "add", "--all");
  git(repo, "commit", "--message", "initial");
});

afterEach(() => {
  NodeFS.chmodSync(scratch, 0o755);
  for (const entry of NodeFS.readdirSync(scratch, { recursive: true })) {
    const full = NodePath.join(scratch, String(entry));
    if (NodeFS.lstatSync(full).isDirectory()) NodeFS.chmodSync(full, 0o755);
  }
  NodeFS.rmSync(scratch, { recursive: true, force: true });
});

describe("retrying a Vibe worktree after a partial attempt", () => {
  it.effect("clears an unregistered leftover checkout so the retry succeeds", () =>
    withProductionRunner(() =>
      Effect.gen(function* () {
        leaveInterruptedCheckout();

        // Before the fix every Retry ended here, with no reason given.
        const refused = yield* create().pipe(Effect.flip);
        expect(refused.detail).toBe(
          `A folder already exists at ${target}. Move or delete it, then Retry.\nGit said: fatal: '${target}' already exists`,
        );

        // Git made the branch before refusing; cleanup takes it back while it holds nothing.
        expect(yield* cleanUp()).toEqual({ cleared: true });
        expect(NodeFS.existsSync(target)).toBe(false);
        expect(git(repo, "branch", "--list", branch)).toBe("");

        const created = yield* create();
        expect(created).toBe(target);
        expect(git(target, "branch", "--show-current")).toBe(branch);
        expect(NodeFS.readFileSync(NodePath.join(target, "app.txt"), "utf8")).toBe("one\n");
      }),
    ),
  );

  it.effect("clears a locked registration a killed checkout left, then retries cleanly", () =>
    withProductionRunner(() =>
      Effect.gen(function* () {
        git(
          repo,
          "worktree",
          "add",
          "--lock",
          "--reason",
          "initializing",
          "-b",
          branch,
          target,
          "main",
        );
        NodeFS.rmSync(NodePath.join(target, "app.txt"));

        expect(yield* cleanUp()).toEqual({ cleared: true });
        expect(NodeFS.existsSync(target)).toBe(false);
        expect(git(repo, "branch", "--list", branch)).toBe("");
        expect(yield* create()).toBe(target);
      }),
    ),
  );

  it.effect("removes a clean finished checkout of the branch, but never one holding work", () =>
    withProductionRunner(() =>
      Effect.gen(function* () {
        // A restart between creating the worktree and saving it: clean, unlocked.
        git(repo, "worktree", "add", "-b", branch, target, "main");
        expect(yield* cleanUp()).toEqual({ cleared: true });
        expect(NodeFS.existsSync(target)).toBe(false);

        // A kept checkout a later run could share a name with. Git reports the
        // resolved path (`/private/var` on macOS).
        const shown = NodeFS.realpathSync(NodePath.dirname(target));
        const localFiles = `The item's branch ${branch} is still checked out at ${NodePath.join(shown, NodePath.basename(target))} with local files (changed, untracked or ignored, such as .env) or a lock, so Vibe left it. Move anything you need, remove that worktree, then Retry.`;
        git(repo, "worktree", "add", "-b", branch, target, "main");
        write(target, "app.txt", "unsaved work\n");
        expect(yield* cleanUp()).toEqual({ cleared: false, detail: localFiles });
        expect(NodeFS.readFileSync(NodePath.join(target, "app.txt"), "utf8")).toBe(
          "unsaved work\n",
        );
        expect(git(repo, "branch", "--list", branch)).not.toBe("");

        // Clean as far as git status goes, but an ignored `.env` is still someone's.
        git(target, "checkout", "--", "app.txt");
        NodeFS.appendFileSync(NodePath.join(repo, ".git", "info", "exclude"), ".env\n");
        write(target, ".env", "SECRET=1\n");
        expect(yield* cleanUp()).toEqual({ cleared: false, detail: localFiles });
        expect(NodeFS.readFileSync(NodePath.join(target, ".env"), "utf8")).toBe("SECRET=1\n");

        // Someone's own lock is respected too.
        NodeFS.rmSync(NodePath.join(target, ".env"));
        git(repo, "worktree", "lock", "--reason", "keep for the demo", target);
        expect(yield* cleanUp()).toEqual({ cleared: false, detail: localFiles });
        expect(NodeFS.existsSync(NodePath.join(target, "app.txt"))).toBe(true);
      }),
    ),
  );

  it.effect(
    "keeps a kept checkout whose branch has commits, with its ignored files, and says how to look",
    () =>
      withProductionRunner(() =>
        Effect.gen(function* () {
          // The reviewer's case: an earlier run of the same item, kept, with work and a `.env`.
          write(repo, ".gitignore", ".env\n");
          git(repo, "add", ".gitignore");
          git(repo, "commit", "--message", "ignore env");
          git(repo, "worktree", "add", "-b", branch, target, "main");
          write(target, "feature.txt", "earlier run\n");
          git(target, "add", "feature.txt");
          git(target, "commit", "--message", "earlier run's work");
          write(target, ".env", "SECRET=1\n");

          const result = yield* cleanUp();
          expect(result).toEqual({
            cleared: false,
            detail: `The item's branch ${branch} already has commits, checked out at ${NodePath.join(NodeFS.realpathSync(NodePath.dirname(target)), NodePath.basename(target))} by an earlier run, so Vibe left both. See what's on it with \`git log main..${branch}\`. If you don't need it, remove that worktree and delete the branch (\`git branch -D ${branch}\`), then Retry.`,
          });
          expect(NodeFS.readFileSync(NodePath.join(target, ".env"), "utf8")).toBe("SECRET=1\n");
          expect(NodeFS.readFileSync(NodePath.join(target, "feature.txt"), "utf8")).toBe(
            "earlier run\n",
          );
          expect(git(repo, "branch", "--list", branch)).not.toBe("");
        }),
      ),
  );

  it.effect("clears a leftover whose .git points into this repository's admin area", () =>
    withProductionRunner(() =>
      Effect.gen(function* () {
        git(repo, "worktree", "add", "-b", branch, target, "main");
        // The admin folder went, the checkout stayed: git no longer lists it.
        NodeFS.rmSync(NodePath.join(repo, ".git", "worktrees", NodePath.basename(target)), {
          recursive: true,
        });
        git(repo, "branch", "-D", branch);

        expect(yield* cleanUp()).toEqual({ cleared: true });
        expect(yield* create()).toBe(target);
      }),
    ),
  );

  it.effect("keeps a folder holding its own repository and says why", () =>
    withProductionRunner(() =>
      Effect.gen(function* () {
        NodeFS.mkdirSync(target, { recursive: true });
        git(target, "init", "--initial-branch=main");
        write(target, "notes.txt", "someone's work\n");

        const result = yield* cleanUp();
        expect(result).toEqual({
          cleared: false,
          detail: `A folder Vibe didn't make is in the way at ${target}, so Vibe left it alone. Move or delete it, then Retry.`,
        });
        expect(NodeFS.readFileSync(NodePath.join(target, "notes.txt"), "utf8")).toBe(
          "someone's work\n",
        );
      }),
    ),
  );

  it.effect("keeps a folder whose .git points at another repository", () =>
    withProductionRunner(() =>
      Effect.gen(function* () {
        const other = NodePath.join(scratch, "Other");
        NodeFS.mkdirSync(other);
        git(other, "init", "--initial-branch=main");
        git(
          other,
          "-c",
          "user.name=T",
          "-c",
          "user.email=t@example.com",
          "commit",
          "--allow-empty",
          "-m",
          "x",
        );
        git(other, "worktree", "add", "-b", branch, target, "main");

        const result = yield* cleanUp();
        expect(result.cleared).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(target, ".git"))).toBe(true);
      }),
    ),
  );

  it.effect(
    "never touches a folder registered to another branch, or one not named for this branch",
    () =>
      withProductionRunner(() =>
        Effect.gen(function* () {
          git(repo, "worktree", "add", "-b", "vibe/someone-else", target, "main");
          write(target, "wip.txt", "unsaved\n");
          expect(yield* cleanUp()).toEqual({ cleared: true });
          expect(NodeFS.readFileSync(NodePath.join(target, "wip.txt"), "utf8")).toBe("unsaved\n");
          expect(git(repo, "branch", "--list", "vibe/someone-else")).not.toBe("");

          const elsewhere = NodePath.join(worktreesDir, "Acme", "not-this-branch");
          write(elsewhere, "keep.txt", "keep\n");
          expect(yield* cleanUp(elsewhere)).toEqual({ cleared: true });
          expect(NodeFS.existsSync(NodePath.join(elsewhere, "keep.txt"))).toBe(true);
        }),
      ),
  );

  it.effect("keeps a branch that already holds commits", () =>
    withProductionRunner(() =>
      Effect.gen(function* () {
        git(repo, "branch", branch, "main");
        git(repo, "checkout", "-q", branch);
        git(repo, "commit", "--allow-empty", "-m", "work");
        git(repo, "checkout", "-q", "main");
        expect(yield* cleanUp()).toEqual({ cleared: true });
        expect(git(repo, "branch", "--list", branch)).not.toBe("");
      }),
    ),
  );

  it.effect.skipIf(process.getuid?.() === 0)(
    "reports a leftover it couldn't delete instead of running a doomed git",
    () =>
      withProductionRunner(() =>
        Effect.gen(function* () {
          leaveInterruptedCheckout();
          // A read-only subfolder stands in for files another program holds open.
          NodeFS.chmodSync(NodePath.join(target, "Assets", "Materials"), 0o555);

          const result = yield* cleanUp();
          expect(result).toEqual({
            cleared: false,
            detail: `A folder left by an earlier attempt is still at ${target} and Vibe couldn't delete it. Close any program using files in it (Unity, an editor, antivirus), or delete the folder yourself, then Retry.`,
          });
          expect(NodeFS.existsSync(target)).toBe(true);
        }),
      ),
  );

  it.effect.skipIf(process.getuid?.() === 0)(
    "reports its own registered checkout that couldn't be deleted as a leftover",
    () =>
      withProductionRunner(() =>
        Effect.gen(function* () {
          git(
            repo,
            "worktree",
            "add",
            "--lock",
            "--reason",
            "initializing",
            "-b",
            branch,
            target,
            "main",
          );
          write(target, "Assets/Materials/Grass.mat", "partial\n");
          NodeFS.chmodSync(NodePath.join(target, "Assets", "Materials"), 0o555);

          const result = yield* cleanUp();
          expect(result.cleared).toBe(false);
          expect(result.cleared ? "" : result.detail).toMatch(
            /^A folder left by an earlier attempt is still at /u,
          );
        }),
      ),
  );
});
