// @effect-diagnostics nodeBuiltinImport:off - Release snapshots use an isolated temporary Git index.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  NonNegativeInt,
  type VibeKeptWorktreeDetail,
  type VibeKeptWorktreeReason,
  type VibeReleaseChangedFile,
  type VibeReleaseCommit,
  type VibeReleaseFileStatus,
  type VibeReleaseMergeStatus,
  type VibeReviewerEditDiff,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { normalizeVibePathForCompare } from "@t3tools/shared/vibe";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import {
  openVibeRefTransaction,
  type VibeRefTransaction,
  type VibeRefUpdateError,
} from "./vibeRefTransaction.ts";
import type { VibeCheckoutSnapshot } from "../persistence/Services/VibeStore.ts";

/**
 * Git work for Vibe items: one worktree and branch per item, and landing a
 * passed item on the branch it started from.
 *
 * Every operation here is built so that work is never lost: nothing is ever
 * force-removed, reset or overwritten. When git refuses (a conflict, local
 * changes in the way, a moved branch), the item is left exactly as it was and
 * the caller surfaces the reason on the item.
 */

export interface GitRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated?: boolean;
}

/** The slice of git the Vibe loop needs; production wraps `GitVcsDriver`. */
export interface VibeGitRunner {
  /** Runs `git <args>` in `cwd`. Never fails on a non-zero exit; the caller reads `exitCode`. */
  readonly run: (
    cwd: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
      readonly env?: NodeJS.ProcessEnv;
      readonly allowTruncation?: boolean;
    },
  ) => Effect.Effect<GitRunResult, VibeGitError>;
  /** Creates a worktree on a new branch from `baseBranch` and returns its path. */
  readonly createWorktree: (input: {
    readonly cwd: string;
    readonly baseBranch: string;
    readonly branch: string;
  }) => Effect.Effect<string, VibeGitError>;
  /** Opens a locked Git ref transaction for atomic checked-out branch updates. */
  readonly openRefTransaction?: (input: {
    readonly cwd: string;
    readonly ref: string;
    readonly oldCommit: string;
    readonly newCommit: string;
  }) => Effect.Effect<VibeRefTransaction, VibeRefUpdateError, Scope.Scope>;
}

export class VibeGitError extends Schema.TaggedErrorClass<VibeGitError>()("VibeGitError", {
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `${this.operation}: ${this.detail}`;
  }
}

export type VibeWorkspaceDetection =
  | {
      readonly kind: "worktree";
      readonly baseBranch: string;
      /** Top of the repository; the project folder may sit below it. */
      readonly repositoryRoot: string;
    }
  | { readonly kind: "folder"; readonly reason: string; readonly repositoryRoot?: string };

export type VibeLandResult =
  | { readonly kind: "landed"; readonly commit: string; readonly note: string | null }
  | { readonly kind: "target-moved"; readonly detail: string }
  | { readonly kind: "conflict"; readonly files: ReadonlyArray<string> }
  | {
      readonly kind: "blocked";
      readonly detail: string;
      readonly reason?: "target-moved" | "item-moved";
    };

export type VibePrepareMergeResult =
  | {
      readonly kind: "clean";
      readonly commit: string;
      readonly diffStat: string;
      readonly targetCommit: string;
    }
  | { readonly kind: "conflict"; readonly files: ReadonlyArray<string> }
  | { readonly kind: "blocked"; readonly detail: string };

/** Lightweight safe check for a user-supplied local git branch name. */
export function isValidVibeBranchName(branch: string): boolean {
  const trimmed = branch.trim();
  if (trimmed.length === 0 || trimmed.length > 120) return false;
  if (
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    trimmed.includes("//") ||
    trimmed.includes("\\") ||
    /[\s~^:?*[\]]/u.test(trimmed)
  ) {
    return false;
  }
  for (let index = 0; index < trimmed.length; index += 1) {
    const code = trimmed.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** Lists non-vibe local git branches, placing the repository's current branch first when known. */
export const listLocalBranches = (
  git: VibeGitRunner,
  root: string,
  currentBranch?: string | null,
): Effect.Effect<ReadonlyArray<string>> =>
  git
    .run(root, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"])
    .pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) return currentBranch ? [currentBranch] : [];
        const branches = result.stdout
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter((name) => name.length > 0 && !name.startsWith("vibe/"));
        const unique = [...new Set(branches)];
        if (currentBranch && currentBranch.length > 0) {
          return [currentBranch, ...unique.filter((name) => name !== currentBranch)];
        }
        return unique;
      }),
      Effect.orElseSucceed((): ReadonlyArray<string> => (currentBranch ? [currentBranch] : [])),
    );

/** Ensures `refs/heads/<branch>` exists locally, creating it from `fromBranch` (or HEAD) if missing. */
export const ensureLocalBranch = (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly branch: string;
    readonly fromBranch?: string | null;
    readonly requireExisting?: boolean;
  },
) =>
  Effect.gen(function* () {
    const ref = `refs/heads/${input.branch}`;
    const existing = yield* git.run(input.root, ["rev-parse", "--verify", "--quiet", ref]);
    if (existing.exitCode === 0) return { ok: true as const, created: false };
    if (input.requireExisting) {
      return {
        ok: false as const,
        detail: `Restore the deploy target branch ${input.branch} before proceeding.`,
      };
    }
    const startPoint =
      input.fromBranch && input.fromBranch.trim().length > 0 ? input.fromBranch : "HEAD";
    const created = yield* git.run(input.root, ["branch", "--", input.branch, startPoint]);
    if (created.exitCode !== 0) {
      return {
        ok: false as const,
        detail: `Could not create branch ${input.branch} from ${startPoint}: ${brief(created)}`,
      };
    }
    return { ok: true as const, created: true };
  });

const PREVIEW_DIFF_MAX_CHARS = 120_000;
const PREVIEW_MAX_COMMITS = 50;
const DETAIL_MAX_CHARS = 360;
const MAX_LAND_FAST_FORWARD_ATTEMPTS = 3;

const firstLine = (text: string) => text.trim().split(/\r?\n/u)[0]?.trim() ?? "";
const brief = (result: GitRunResult) => {
  const raw = result.stderr.trim() || result.stdout.trim();
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const meaningful = lines.filter((line) => !/^hint:/iu.test(line));
  const text = (meaningful.length > 0 ? meaningful : lines).join(" ").replace(/\s+/gu, " ");
  return text.length > DETAIL_MAX_CHARS ? `${text.slice(0, DETAIL_MAX_CHARS - 1)}…` : text;
};

/** Normalized 8-char alphanumeric prefix used as the suffix of Vibe branch/worktree names. */
export function vibeItemIdSuffix(itemId: string): string {
  return itemId
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, "")
    .slice(0, 8);
}

/**
 * Branch name for an item: `vibe/<title-slug>-<id prefix>`. Always a safe git
 * ref (lowercase letters, digits and single hyphens), whatever the title holds.
 */
export function vibeBranchName(title: string, itemId: string): string {
  const slug = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40)
    .replace(/-+$/u, "");
  const suffix = vibeItemIdSuffix(itemId);
  return `vibe/${slug.length > 0 ? `${slug}-` : ""}${suffix || "item"}`;
}

/** Derives the managed worktree directory name for a Vibe branch (matches `GitVcsDriver.createWorktree`). */
export function vibeWorktreeDirNameForBranch(branch: string): string {
  return branch.replace(/[/\\]+/gu, "-").replace(/^\.+/u, "") || "worktree";
}

/** Derives the expected managed worktree path for a repository root and Vibe branch. */
export function expectedVibeWorktreePath(input: {
  readonly root: string;
  readonly worktreesDir: string;
  readonly branch: string;
}): string {
  return NodePath.resolve(
    input.worktreesDir,
    NodePath.basename(input.root),
    vibeWorktreeDirNameForBranch(input.branch),
  );
}

/** Decides whether a project folder can give each item its own worktree. */
export const detectVibeWorkspace = (git: VibeGitRunner, root: string) =>
  Effect.gen(function* () {
    const inside = yield* git.run(root, ["rev-parse", "--is-inside-work-tree"]);
    if (inside.exitCode !== 0 || firstLine(inside.stdout) !== "true") {
      return {
        kind: "folder",
        reason: "That directory is not inside a Git work tree.",
      } satisfies VibeWorkspaceDetection;
    }
    const top = yield* git.run(root, ["rev-parse", "--show-toplevel"]);
    const repositoryRoot = top.stdout.replace(/\r?\n$/u, "");
    if (top.exitCode !== 0 || repositoryRoot.length === 0) {
      return {
        kind: "folder",
        reason: "Could not find the top of the git repository.",
      } satisfies VibeWorkspaceDetection;
    }
    const head = yield* git.run(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    if (head.exitCode !== 0) {
      return {
        kind: "folder",
        repositoryRoot,
        reason: "The repository has no commits yet, so there is nothing to branch from.",
      } satisfies VibeWorkspaceDetection;
    }
    const branch = yield* git.run(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const baseBranch = firstLine(branch.stdout);
    if (branch.exitCode !== 0 || baseBranch.length === 0) {
      return {
        kind: "folder",
        repositoryRoot,
        reason: "The repository is on a detached HEAD. Check out a local branch and try again.",
      } satisfies VibeWorkspaceDetection;
    }
    return { kind: "worktree", baseBranch, repositoryRoot } satisfies VibeWorkspaceDetection;
  });

/** Canonical path key for worktree equality across slashes, Windows drive casing, and case-insensitive OSes. */
export function normalizeWorktreePathKey(rawPath: string, platform?: NodeJS.Platform): string {
  const trimmed = rawPath.trim();
  if (/^[a-zA-Z]:[\\/]/u.test(trimmed) || /^\\\\[^\\]/u.test(trimmed)) {
    const compared = normalizeVibePathForCompare(trimmed) ?? trimmed;
    return compared.toLowerCase();
  }
  const resolved = NodePath.resolve(trimmed);
  const compared = normalizeVibePathForCompare(resolved) ?? resolved;
  return platform === "win32" || platform === "darwin" ? compared.toLowerCase() : compared;
}

export interface WorktreePathMatcher {
  readonly matches: (candidatePath: string) => Effect.Effect<boolean>;
}

/**
 * Builds a symlink-, slash-, and platform-case-aware matcher for tracked worktree paths.
 * When `matchDescendants` is true, a tracked path inside `candidatePath` (such as a thread
 * rooted in a nested project subdirectory inside a monorepo worktree) also matches.
 */
export const buildWorktreePathMatcher = (
  trackedPaths: ReadonlySet<string>,
  options?: { readonly matchDescendants?: boolean },
): Effect.Effect<WorktreePathMatcher> =>
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    const keys = new Set<string>();
    for (const trackedPath of trackedPaths) {
      if (trackedPath.trim().length === 0) continue;
      keys.add(normalizeWorktreePathKey(trackedPath, platform));
      const real = yield* Effect.tryPromise(() => NodeFSP.realpath(trackedPath)).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (real !== null) keys.add(normalizeWorktreePathKey(real, platform));
    }
    const keyList = options?.matchDescendants === true ? [...keys] : null;
    const matchesKey = (candidateKey: string): boolean => {
      if (keys.has(candidateKey)) return true;
      if (keyList !== null) {
        const prefix = candidateKey.endsWith("/") ? candidateKey : `${candidateKey}/`;
        for (const tracked of keyList) {
          if (tracked.startsWith(prefix)) return true;
        }
      }
      return false;
    };
    return {
      matches: (candidatePath: string) =>
        Effect.gen(function* () {
          if (matchesKey(normalizeWorktreePathKey(candidatePath, platform))) return true;
          const real = yield* Effect.tryPromise(() => NodeFSP.realpath(candidatePath)).pipe(
            Effect.orElseSucceed(() => null),
          );
          return real !== null && matchesKey(normalizeWorktreePathKey(real, platform));
        }),
    };
  });

/** Verify the stored checkout and repository still share the same Git metadata. */
export const isVibeWorktreeOfRepository = Effect.fn("isVibeWorktreeOfRepository")(function* (
  git: VibeGitRunner,
  root: string,
  worktree: string,
) {
  const platform = yield* HostProcessPlatform;
  const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  const [repo, checkout] = yield* Effect.all([git.run(root, args), git.run(worktree, args)]);
  const repoCommon = repo.stdout.trim();
  const checkoutCommon = checkout.stdout.trim();
  if (
    repo.exitCode !== 0 ||
    checkout.exitCode !== 0 ||
    repoCommon.length === 0 ||
    checkoutCommon.length === 0
  ) {
    return false;
  }
  if (
    normalizeWorktreePathKey(repoCommon, platform) ===
    normalizeWorktreePathKey(checkoutCommon, platform)
  ) {
    return true;
  }
  const [realRepo, realCheckout] = yield* Effect.all([
    Effect.tryPromise(() => NodeFSP.realpath(repoCommon)).pipe(Effect.orElseSucceed(() => null)),
    Effect.tryPromise(() => NodeFSP.realpath(checkoutCommon)).pipe(
      Effect.orElseSucceed(() => null),
    ),
  ]);
  return (
    realRepo !== null &&
    realCheckout !== null &&
    normalizeWorktreePathKey(realRepo, platform) ===
      normalizeWorktreePathKey(realCheckout, platform)
  );
});

export const checkoutFingerprint = ({ head, indexTree, worktreeTree }: VibeCheckoutSnapshot) =>
  `tree-v1:${head}:${indexTree}:${worktreeTree}`;

/** Captures the commit, staged tree and full git-visible checkout, including untracked file contents. */
export const workspaceFingerprint = (
  git: VibeGitRunner,
  cwd: string,
  options?: { readonly persistObjects?: boolean },
) => snapshotVibeCheckout(git, cwd, options).pipe(Effect.map(checkoutFingerprint));

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

async function copyGitIndexPreservingTimestamps(source: string, destination: string) {
  const stat = await NodeFSP.stat(source);
  await NodeFSP.copyFile(source, destination);
  // Floor to whole seconds (>= 1) so destination mtime is never newer than the source
  // index (avoiding sub-ms rounding defeating Git's `istate->timestamp <= ce_mtime`
  // racy-git check, and never writing epoch 0 which disables the check).
  const atime = stat.atimeMs >= 1000 ? Math.floor(stat.atimeMs / 1000) : stat.atime;
  const mtime = stat.mtimeMs >= 1000 ? Math.floor(stat.mtimeMs / 1000) : stat.mtime;
  await NodeFSP.utimes(destination, atime, mtime);
}

function gitAlternateObjectDirectories(realObjectsDir: string): string {
  const quoted = `"${realObjectsDir.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
  const existing = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  return existing ? `${quoted}${NodePath.delimiter}${existing}` : quoted;
}

export function checkoutFromFingerprint(value: string | null): VibeCheckoutSnapshot | null {
  const [version, head, indexTree, worktreeTree, extra] = value?.split(":") ?? [];
  return version === "tree-v1" &&
    extra === undefined &&
    head &&
    indexTree &&
    worktreeTree &&
    [head, indexTree, worktreeTree].every((id) => objectId.test(id))
    ? { head, indexTree, worktreeTree }
    : null;
}

const snapshotVibeCheckoutInScope = (
  git: VibeGitRunner,
  worktree: string,
  options?: { readonly persistObjects?: boolean },
): Effect.Effect<
  { readonly snapshot: VibeCheckoutSnapshot; readonly objectEnv?: NodeJS.ProcessEnv },
  VibeGitError,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const status = yield* git.run(
      worktree,
      ["status", "--porcelain=v2", "--untracked-files=normal", "--ignore-submodules=none"],
      { env: { GIT_OPTIONAL_LOCKS: "0" } },
    );
    if (status.exitCode !== 0) {
      return yield* new VibeGitError({
        operation: "Check checkout status",
        detail: brief(status),
      });
    }
    if (status.stdoutTruncated) {
      return yield* new VibeGitError({
        operation: "Snapshot worktree",
        detail: "Git status output was truncated and could not be verified safely.",
      });
    }
    if (/^[12] [^\s]+ S[C.](?:M.|.U) /mu.test(status.stdout)) {
      return yield* new VibeGitError({
        operation: "Snapshot worktree",
        detail: "A submodule has uncommitted changes that cannot be snapshotted.",
      });
    }
    if (status.stdout.length === 0) {
      const rev = yield* git.run(worktree, ["rev-parse", "HEAD", "HEAD^{tree}"]);
      const lines = rev.stdout.trimEnd().split(/\r?\n/u);
      const [head, headTree] = lines;
      if (
        rev.exitCode !== 0 ||
        lines.length !== 2 ||
        !head ||
        !headTree ||
        !objectId.test(head) ||
        !objectId.test(headTree)
      ) {
        return yield* new VibeGitError({ operation: "Read checkout refs", detail: brief(rev) });
      }
      return { snapshot: { head, indexTree: headTree, worktreeTree: headTree } };
    }

    const directory = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "vibe-index-")),
        catch: (error) =>
          new VibeGitError({ operation: "Create temporary Git index", detail: String(error) }),
      }),
      (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
    );

    const info = yield* git.run(worktree, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "index",
      "--git-path",
      "objects",
      "HEAD",
    ]);
    const infoLines = info.stdout.trimEnd().split(/\r?\n/u);
    const [indexPath, realObjectsDir, head] = infoLines;
    if (
      info.exitCode !== 0 ||
      infoLines.length !== 3 ||
      !indexPath ||
      !realObjectsDir ||
      !head ||
      !NodePath.isAbsolute(indexPath) ||
      !NodePath.isAbsolute(realObjectsDir) ||
      !objectId.test(head)
    ) {
      return yield* new VibeGitError({ operation: "Read checkout refs", detail: brief(info) });
    }

    const tempIndex = NodePath.join(directory, "index");
    yield* Effect.tryPromise({
      try: () => copyGitIndexPreservingTimestamps(indexPath, tempIndex),
      catch: (error) => new VibeGitError({ operation: "Copy Git index", detail: String(error) }),
    });

    let objectEnv: NodeJS.ProcessEnv | undefined;
    if (!options?.persistObjects) {
      const tempObjects = NodePath.join(directory, "objects");
      yield* Effect.tryPromise({
        try: () => NodeFSP.mkdir(tempObjects),
        catch: (error) =>
          new VibeGitError({ operation: "Create temporary Git objects", detail: String(error) }),
      });
      objectEnv = {
        GIT_OBJECT_DIRECTORY: tempObjects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: gitAlternateObjectDirectories(realObjectsDir),
      };
    }

    const env: NodeJS.ProcessEnv = { ...objectEnv, GIT_INDEX_FILE: tempIndex };
    const read = (args: ReadonlyArray<string>) =>
      git
        .run(worktree, args, { env })
        .pipe(
          Effect.flatMap((result) =>
            result.exitCode === 0
              ? Effect.succeed(firstLine(result.stdout))
              : Effect.fail(
                  new VibeGitError({ operation: "Snapshot worktree", detail: brief(result) }),
                ),
          ),
        );

    const indexTree = yield* read(["write-tree"]);
    yield* read(["add", "--all"]);
    const worktreeTree = yield* read(["write-tree"]);
    return {
      snapshot: { head, indexTree, worktreeTree },
      ...(objectEnv ? { objectEnv } : {}),
    };
  });

export const inspectReviewerEdit = Effect.fn("inspectReviewerEdit")(function* (
  git: VibeGitRunner,
  checkout: string,
  baseline: string | null,
): Effect.fn.Return<VibeReviewerEditDiff, VibeGitError> {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const { snapshot: current, objectEnv } = yield* snapshotVibeCheckoutInScope(git, checkout);
      const original = checkoutFromFingerprint(baseline);
      const maxOutputBytes = 256 * 1024;
      const runOptions = objectEnv ? { env: objectEnv } : undefined;
      const compare = (from: string) =>
        git.run(
          checkout,
          [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            from,
            current.worktreeTree,
            "--",
          ],
          { maxOutputBytes, ...(objectEnv ? { env: objectEnv } : {}) },
        );
      let against: VibeReviewerEditDiff["against"] = original === null ? "head" : "check-start";
      let diff = yield* compare(original?.worktreeTree ?? current.head);
      // Git retains committed trees through the repository's refs and reflogs. A
      // temporary dirty baseline can be pruned, so fall back to its start commit.
      if (
        diff.exitCode !== 0 &&
        original !== null &&
        (yield* git.run(
          checkout,
          ["cat-file", "-e", `${original.worktreeTree}^{tree}`],
          runOptions,
        )).exitCode !== 0
      ) {
        const startAvailable =
          (yield* git.run(checkout, ["cat-file", "-e", `${original.head}^{commit}`], runOptions))
            .exitCode === 0;
        against = startAvailable ? "check-start-commit" : "head";
        diff = yield* compare(startAvailable ? original.head : current.head);
      }
      if (diff.exitCode !== 0) {
        return yield* new VibeGitError({ operation: "Read checkout diff", detail: brief(diff) });
      }
      return {
        diff: diff.stdout,
        truncated: diff.stdoutTruncated ?? Buffer.byteLength(diff.stdout) >= maxOutputBytes,
        against,
        checkoutToken: checkoutFingerprint(current),
        ...(original !== null
          ? {
              headChanged: original.head !== current.head,
              indexChanged: original.indexTree !== current.indexTree,
              baselineHead: original.head,
              currentHead: current.head,
            }
          : {}),
      };
    }),
  );
});

/** Returns the worktree's current HEAD commit SHA, or `null` if unavailable. */
export const headCommit = (git: VibeGitRunner, worktree: string) =>
  git
    .run(worktree, ["rev-parse", "--verify", "--quiet", "HEAD"])
    .pipe(
      Effect.map((result) => (result.exitCode === 0 ? firstLine(result.stdout) || null : null)),
    );

/** Reads the staged tree and the tree that git add --all would commit, without changing the item index. */
export const snapshotVibeCheckout = Effect.fn("snapshotVibeCheckout")(function* (
  git: VibeGitRunner,
  worktree: string,
  options?: { readonly persistObjects?: boolean },
): Effect.fn.Return<VibeCheckoutSnapshot, VibeGitError> {
  return yield* Effect.scoped(
    snapshotVibeCheckoutInScope(git, worktree, options).pipe(
      Effect.map(({ snapshot }) => snapshot),
    ),
  );
});

export const localBranchHead = (git: VibeGitRunner, root: string, branch: string) =>
  git
    .run(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])
    .pipe(
      Effect.map((result) => (result.exitCode === 0 ? firstLine(result.stdout) || null : null)),
    );

/**
 * Resets an isolated item worktree cleanly back to a specific reviewed commit,
 * discarding any subsequent in-progress tracked and untracked edits. Only used
 * when the user explicitly confirms accepting an earlier graded snapshot.
 */
export const resetVibeWorktreeToCommit = (
  git: VibeGitRunner,
  input: { readonly worktree: string; readonly commit: string },
) =>
  Effect.gen(function* () {
    const verified = yield* git.run(input.worktree, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${input.commit}^{commit}`,
    ]);
    if (verified.exitCode !== 0) {
      return {
        ok: false as const,
        detail: `Reviewed commit ${input.commit.slice(0, 10)} is no longer available in the worktree.`,
      };
    }
    const reset = yield* git.run(input.worktree, ["reset", "--hard", input.commit]);
    if (reset.exitCode !== 0) {
      return { ok: false as const, detail: brief(reset) };
    }
    const clean = yield* git.run(input.worktree, ["clean", "-fd"]);
    if (clean.exitCode !== 0) {
      return { ok: false as const, detail: brief(clean) };
    }
    return { ok: true as const };
  });

/** Commits whatever the agent left uncommitted, so nothing stays behind when the item stages or lands. */
export const commitVibeWorktreeLeftovers = (
  git: VibeGitRunner,
  input: { readonly worktree: string; readonly title: string; readonly expectedTree?: string },
) =>
  Effect.gen(function* () {
    const status = yield* git.run(input.worktree, [
      "status",
      "--porcelain=v1",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ]);
    if (status.exitCode !== 0) return { ok: false as const, detail: brief(status) };
    if (status.stdout.trim().length === 0) return { ok: true as const, committed: false };
    if (input.expectedTree !== undefined) {
      const indexInfo = yield* git.run(input.worktree, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index",
      ]);
      const indexPath = firstLine(indexInfo.stdout);
      if (indexInfo.exitCode !== 0 || !NodePath.isAbsolute(indexPath)) {
        return { ok: false as const, detail: brief(indexInfo) };
      }
      return yield* Effect.scoped(
        Effect.gen(function* () {
          let committed = false;
          const dir = yield* Effect.acquireRelease(
            Effect.tryPromise({
              try: () => NodeFSP.mkdtemp(NodePath.join(NodePath.dirname(indexPath), "vibe-stage-")),
              catch: (error) =>
                new VibeGitError({ operation: "Backup Git index", detail: String(error) }),
            }),
            (d) => Effect.promise(() => NodeFSP.rm(d, { recursive: true, force: true })),
          );
          const backupIndex = NodePath.join(dir, "original-index");
          yield* Effect.acquireRelease(
            Effect.tryPromise({
              try: () => copyGitIndexPreservingTimestamps(indexPath, backupIndex),
              catch: (error) =>
                new VibeGitError({ operation: "Copy Git index backup", detail: String(error) }),
            }),
            () =>
              committed
                ? Effect.void
                : Effect.tryPromise({
                    try: () => NodeFSP.rename(backupIndex, indexPath),
                    catch: () => undefined,
                  }).pipe(Effect.ignore),
          );
          const add = yield* git.run(input.worktree, ["add", "--all"]);
          if (add.exitCode !== 0) {
            return { ok: false as const, detail: brief(add) };
          }
          const staged = yield* git.run(input.worktree, ["write-tree"]);
          if (staged.exitCode !== 0) {
            return { ok: false as const, detail: brief(staged) };
          }
          if (firstLine(staged.stdout) !== input.expectedTree) {
            return {
              ok: false as const,
              detail: "The staged changes changed before commit.",
              changed: true,
            };
          }
          const head = yield* git.run(input.worktree, ["rev-parse", "HEAD^{tree}"]);
          if (head.exitCode !== 0) {
            return { ok: false as const, detail: brief(head) };
          }
          if (firstLine(head.stdout) === input.expectedTree) {
            committed = true;
            return { ok: true as const, committed: false };
          }
          const commit = yield* git.run(input.worktree, [
            "commit",
            "--message",
            `vibe: ${input.title.replace(/\s+/gu, " ").slice(0, 120)}`,
          ]);
          if (commit.exitCode !== 0) return { ok: false as const, detail: brief(commit) };
          committed = true;
          return { ok: true as const, committed: true };
        }),
      );
    }
    const add = yield* git.run(input.worktree, ["add", "--all"]);
    if (add.exitCode !== 0) return { ok: false as const, detail: brief(add) };
    const commit = yield* git.run(input.worktree, [
      "commit",
      "--message",
      `vibe: ${input.title.replace(/\s+/gu, " ").slice(0, 120)}`,
    ]);
    if (commit.exitCode !== 0) return { ok: false as const, detail: brief(commit) };
    return { ok: true as const, committed: true };
  });

/** Commits the accepted tree, or recovers that exact commit after a scheduler restart. */
export const commitAcknowledgedVibeCheckout = Effect.fn("commitAcknowledgedVibeCheckout")(
  function* (
    git: VibeGitRunner,
    input: {
      readonly worktree: string;
      readonly title: string;
      readonly accepted: VibeCheckoutSnapshot;
      readonly commit?: boolean;
    },
  ) {
    const { worktree, accepted } = input;
    const current = yield* snapshotVibeCheckout(git, worktree);
    if (input.commit === false) {
      return checkoutFingerprint(current) === checkoutFingerprint(accepted)
        ? ({ kind: "committed", commit: current.head } as const)
        : ({ kind: "changed" } as const);
    }
    if (
      current.worktreeTree !== accepted.worktreeTree ||
      (current.indexTree !== accepted.indexTree && current.indexTree !== accepted.worktreeTree)
    ) {
      return { kind: "changed" } as const;
    }
    let commit = current.head;
    if (current.head === accepted.head) {
      const originalTree = yield* git.run(worktree, ["rev-parse", `${current.head}^{tree}`]);
      if (originalTree.exitCode !== 0)
        return { kind: "blocked", detail: brief(originalTree) } as const;
      if (
        current.indexTree === accepted.worktreeTree &&
        firstLine(originalTree.stdout) === accepted.worktreeTree
      ) {
        return { kind: "committed", commit } as const;
      }
      const committed = yield* commitVibeWorktreeLeftovers(git, {
        ...input,
        expectedTree: accepted.worktreeTree,
      });
      if (!committed.ok) {
        if (committed.changed) return { kind: "changed" } as const;
        return { kind: "blocked", detail: committed.detail } as const;
      }
      const updated = yield* git.run(worktree, ["rev-parse", "HEAD"]);
      if (updated.exitCode !== 0) return { kind: "blocked", detail: brief(updated) } as const;
      commit = firstLine(updated.stdout);
      // A successful commit gives us an immutable tree. Check for remaining
      // edits from hooks or other writers without staging the checkout again.
      const dirty = yield* git.run(worktree, [
        "status",
        "--porcelain=v1",
        "--untracked-files=normal",
        "--ignore-submodules=none",
      ]);
      if (dirty.exitCode !== 0) return { kind: "blocked", detail: brief(dirty) } as const;
      if (dirty.stdout.length !== 0) return { kind: "changed" } as const;
    } else if (current.indexTree !== accepted.worktreeTree) {
      return { kind: "changed" } as const;
    }
    const tree = yield* git.run(worktree, ["rev-parse", `${commit}^{tree}`]);
    if (tree.exitCode !== 0) return { kind: "blocked", detail: brief(tree) } as const;
    if (firstLine(tree.stdout) !== accepted.worktreeTree) return { kind: "changed" } as const;
    if (commit !== accepted.head) {
      const parent = yield* git.run(worktree, ["rev-list", "--parents", "-n", "1", commit]);
      if (parent.exitCode !== 0) return { kind: "blocked", detail: brief(parent) } as const;
      if (firstLine(parent.stdout) !== `${commit} ${accepted.head}`)
        return { kind: "changed" } as const;
    }
    return { kind: "committed", commit } as const;
  },
);

const commitLeftovers = (git: VibeGitRunner, worktree: string, title: string) =>
  commitVibeWorktreeLeftovers(git, { worktree, title });

export interface VibeWorktreeChanges {
  readonly commits: ReadonlyArray<VibeReleaseCommit>;
  readonly files: ReadonlyArray<VibeReleaseChangedFile>;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly diff: string;
  readonly diffTruncated: boolean;
  readonly mergeStatus: VibeReleaseMergeStatus;
  readonly conflictFiles: ReadonlyArray<string>;
}

const mapNameStatus = (code: string): VibeReleaseFileStatus => {
  const lead = code.charAt(0).toUpperCase();
  if (lead === "A") return "added";
  if (lead === "M") return "modified";
  if (lead === "D") return "deleted";
  if (lead === "R") return "renamed";
  if (lead === "C") return "copied";
  return "other";
};

const parseMergeTreeConflicts = (output: string): ReadonlyArray<string> => {
  const conflicts = new Set<string>();
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Standard `git merge-tree --write-tree --name-only` prints conflicted paths between blank lines
    // or `CONFLICT (...): Merge conflict in <path>`.
    const match = /Merge conflict in (.+)$/u.exec(line);
    if (match?.[1]) {
      conflicts.add(match[1].trim());
      continue;
    }
    const modifyDelete = /CONFLICT \([^)]+\): (.+?) (?:deleted in|modified in)/u.exec(line);
    if (modifyDelete?.[1]) {
      conflicts.add(modifyDelete[1].trim());
    }
  }
  return [...conflicts];
};

/**
 * Read-only inspection of a staged or shipping worktree item against its base
 * branch: commits, changed files with line stats, bounded unified diff, and a
 * side-effect-free mergeability check via `git merge-tree --write-tree`.
 */
export const inspectVibeItemChanges = (
  git: VibeGitRunner,
  input: {
    readonly worktree: string;
    readonly baseBranch: string;
  },
) =>
  Effect.gen(function* (): Effect.fn.Return<VibeWorktreeChanges, VibeGitError> {
    const rangeDotDot = `${input.baseBranch}..HEAD`;
    const rangeTriple = `${input.baseBranch}...HEAD`;

    const logResult = yield* git.run(input.worktree, [
      "log",
      `--max-count=${PREVIEW_MAX_COMMITS}`,
      "--format=%H%x1f%h%x1f%aI%x1f%s",
      rangeDotDot,
    ]);
    const commits: Array<VibeReleaseCommit> = [];
    if (logResult.exitCode === 0) {
      for (const line of logResult.stdout.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        const [hash = "", shortHash = "", authoredAt = "", ...subjectParts] = line.split("\x1f");
        if (!hash) continue;
        commits.push({
          hash,
          shortHash: shortHash || hash.slice(0, 7),
          authoredAt,
          subject: subjectParts.join("\x1f").trim(),
        });
      }
    }

    const nameStatusResult = yield* git.run(input.worktree, [
      "diff",
      "--name-status",
      "--no-ext-diff",
      rangeTriple,
    ]);
    const statusByPath = new Map<string, VibeReleaseFileStatus>();
    if (nameStatusResult.exitCode === 0) {
      for (const line of nameStatusResult.stdout.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        const code = parts[0]?.trim() ?? "";
        const filePath = (parts[2] ?? parts[1] ?? "").trim();
        if (filePath) statusByPath.set(filePath, mapNameStatus(code));
      }
    }

    const numstatResult = yield* git.run(input.worktree, [
      "diff",
      "--numstat",
      "--no-ext-diff",
      rangeTriple,
    ]);
    const files: Array<VibeReleaseChangedFile> = [];
    let totalAdditions = 0;
    let totalDeletions = 0;
    const seenPaths = new Set<string>();
    if (numstatResult.exitCode === 0) {
      for (const line of numstatResult.stdout.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        if (parts.length < 3) continue;
        const rawAdd = parts[0]?.trim() ?? "0";
        const rawDel = parts[1]?.trim() ?? "0";
        const filePath = parts.slice(2).join("\t").trim();
        if (!filePath) continue;
        const additions = rawAdd === "-" ? 0 : Math.max(0, Number.parseInt(rawAdd, 10) || 0);
        const deletions = rawDel === "-" ? 0 : Math.max(0, Number.parseInt(rawDel, 10) || 0);
        totalAdditions += additions;
        totalDeletions += deletions;
        seenPaths.add(filePath);
        files.push({
          path: filePath,
          status: statusByPath.get(filePath) ?? "modified",
          additions: NonNegativeInt.make(additions),
          deletions: NonNegativeInt.make(deletions),
        });
      }
    }
    for (const [filePath, status] of statusByPath) {
      if (seenPaths.has(filePath)) continue;
      files.push({
        path: filePath,
        status,
        additions: NonNegativeInt.make(0),
        deletions: NonNegativeInt.make(0),
      });
    }

    const diffResult = yield* git.run(
      input.worktree,
      ["diff", "--no-ext-diff", "--no-color", rangeTriple],
      { maxOutputBytes: PREVIEW_DIFF_MAX_CHARS * 2, allowTruncation: true },
    );
    const rawDiff = diffResult.exitCode === 0 ? diffResult.stdout : "";
    const diffTruncated =
      diffResult.stdoutTruncated === true || rawDiff.length > PREVIEW_DIFF_MAX_CHARS;
    const diff =
      rawDiff.length > PREVIEW_DIFF_MAX_CHARS ? rawDiff.slice(0, PREVIEW_DIFF_MAX_CHARS) : rawDiff;

    const mergeTree = yield* git.run(input.worktree, [
      "merge-tree",
      "--write-tree",
      input.baseBranch,
      "HEAD",
    ]);
    let mergeStatus: VibeReleaseMergeStatus = "unknown";
    let conflictFiles: ReadonlyArray<string> = [];
    if (mergeTree.exitCode === 0) {
      mergeStatus = "clean";
    } else if (mergeTree.exitCode === 1) {
      mergeStatus = "conflict";
      conflictFiles = parseMergeTreeConflicts(`${mergeTree.stdout}\n${mergeTree.stderr}`);
    }

    return {
      commits,
      files,
      totalAdditions,
      totalDeletions,
      diff,
      diffTruncated,
      mergeStatus,
      conflictFiles,
    };
  });

interface WorktreeEntry {
  readonly path: string;
  readonly branch: string | null;
}

/** Parses `git worktree list --porcelain`. */
export function parseWorktreeList(output: string): ReadonlyArray<WorktreeEntry> {
  const entries: Array<WorktreeEntry> = [];
  for (const block of output.split(/\n\s*\n/u)) {
    let path: string | null = null;
    let branch: string | null = null;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length).trim();
      else if (line.startsWith("branch ")) branch = line.slice("branch ".length).trim();
    }
    if (path) entries.push({ path, branch });
  }
  return entries;
}

/**
 * Phase 1 of a Release Agent merge: commits worktree leftovers, ensures `targetBranch`
 * exists, and merges `targetBranch` into the item's worktree so the Release Agent can
 * audit the exact candidate final merge commit (or inspect exact conflict files) without
 * touching `targetBranch`.
 */
export const prepareVibeMergeInWorktree = (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly worktree: string;
    readonly targetBranch: string;
    readonly fallbackBaseBranch?: string | null;
    readonly requireExistingTarget?: boolean;
    readonly title: string;
  },
) =>
  Effect.gen(function* (): Effect.fn.Return<VibePrepareMergeResult, VibeGitError> {
    const leftovers = yield* commitLeftovers(git, input.worktree, input.title);
    if (!leftovers.ok) {
      return {
        kind: "blocked",
        detail: `Could not commit the work left uncommitted in the item's worktree: ${leftovers.detail}`,
      };
    }
    const ensured = yield* ensureLocalBranch(git, {
      root: input.root,
      branch: input.targetBranch,
      ...(input.fallbackBaseBranch !== undefined ? { fromBranch: input.fallbackBaseBranch } : {}),
      requireExisting: input.requireExistingTarget === true,
    });
    if (!ensured.ok) {
      return { kind: "blocked", detail: ensured.detail };
    }

    const targetCommit = yield* localBranchHead(git, input.root, input.targetBranch);
    if (targetCommit === null) {
      return { kind: "blocked", detail: `Could not read the branch ${input.targetBranch}.` };
    }
    const merge = yield* git.run(input.worktree, ["merge", "--no-edit", targetCommit]);
    if (merge.exitCode !== 0) {
      const unmerged = yield* git.run(input.worktree, ["diff", "--name-only", "--diff-filter=U"]);
      yield* git.run(input.worktree, ["merge", "--abort"]);
      const files = unmerged.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (files.length > 0) return { kind: "conflict", files };
      return {
        kind: "blocked",
        detail: `Merging ${input.targetBranch} into the item branch failed: ${brief(merge)}`,
      };
    }

    const head = yield* git.run(input.worktree, ["rev-parse", "HEAD"]);
    const itemHead = firstLine(head.stdout);
    if (head.exitCode !== 0 || itemHead.length === 0) {
      return { kind: "blocked", detail: `Could not read the item's commit: ${brief(head)}` };
    }
    const statResult = yield* git.run(
      input.worktree,
      ["diff", "--stat", "--no-color", `${targetCommit}..HEAD`],
      { allowTruncation: true },
    );
    return {
      kind: "clean",
      commit: itemHead,
      targetCommit,
      diffStat: statResult.exitCode === 0 ? statResult.stdout.trim() : "",
    };
  });

const gitFileOperation = <A>(operation: string, perform: () => Promise<A>) =>
  Effect.tryPromise({
    try: perform,
    catch: (error) => new VibeGitError({ operation, detail: String(error) }),
  });

/** Hold the same lock a checkout or index writer would use. */
const lockGitFile = (file: string) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => NodeFSP.open(`${file}.lock`, "wx"),
      catch: (error) =>
        new VibeGitError({
          operation: "Lock target checkout",
          detail:
            (error as NodeJS.ErrnoException).code === "EEXIST"
              ? "Another Git operation holds a lock on the target checkout."
              : String(error),
        }),
    }),
    (handle) =>
      Effect.promise(async () => {
        const owned = await handle.stat().finally(() => handle.close());
        const current = await NodeFSP.lstat(`${file}.lock`);
        if (current.ino === owned.ino && current.dev === owned.dev) {
          await NodeFSP.unlink(`${file}.lock`);
        }
      }).pipe(Effect.ignoreCause({ log: true })),
  );

const CHECKED_OUT_ENTRY_NOT_UPTODATE =
  /^error:\s+Entry '([^']+)' not uptodate\.\s+Cannot merge\.$/iu;
const CHECKED_OUT_ENTRY_OVERWRITTEN =
  /^error:\s+Entry '([^']+)' would be overwritten by merge\.$/iu;
const CHECKED_OUT_UNTRACKED_OVERWRITTEN =
  /^error:\s+Untracked working tree file '([^']+)' would be overwritten by merge\.$/iu;
const CHECKED_OUT_UNTRACKED_DIR =
  /^error:\s+Updating '([^']+)' would lose untracked files in it\.?$/iu;

const formatBoundedFileList = (files: ReadonlyArray<string>, maxChars: number): string => {
  const unique = [...new Set(files)];
  const shown: Array<string> = [];
  let used = 0;
  for (let index = 0; index < unique.length; index += 1) {
    const file = unique[index]!;
    const remaining = unique.length - (index + 1);
    const suffix = remaining > 0 ? `, and ${remaining} more` : "";
    const sep = shown.length > 0 ? ", " : "";
    if (
      shown.length > 0 &&
      (shown.length >= 3 || used + sep.length + file.length + suffix.length > maxChars)
    ) {
      break;
    }
    const entry =
      shown.length === 0 && file.length + suffix.length > maxChars
        ? `${file.slice(0, Math.max(16, maxChars - suffix.length - 1))}…`
        : file;
    shown.push(entry);
    used += sep.length + entry.length;
  }
  const omitted = unique.length - shown.length;
  return omitted > 0 ? `${shown.join(", ")}, and ${omitted} more` : shown.join(", ");
};

/**
 * Turns Git's low-level `read-tree -m -u` plumbing diagnostics into a plain
 * explanation of overlapping local changes or untracked files in the checked-out
 * target workspace, falling back to `brief(result)` for any other Git failure.
 */
export function formatCheckedOutAdvanceError(ref: string, result: GitRunResult): string {
  const raw = result.stderr.trim() || result.stdout.trim();
  const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
  const modifiedFiles: Array<string> = [];
  const untrackedFiles: Array<string> = [];
  for (const rawLine of raw.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const notUptodate = CHECKED_OUT_ENTRY_NOT_UPTODATE.exec(line);
    if (notUptodate?.[1]) {
      modifiedFiles.push(notUptodate[1]);
      continue;
    }
    const entryOverwritten = CHECKED_OUT_ENTRY_OVERWRITTEN.exec(line);
    if (entryOverwritten?.[1]) {
      modifiedFiles.push(entryOverwritten[1]);
      continue;
    }
    const untrackedOverwritten = CHECKED_OUT_UNTRACKED_OVERWRITTEN.exec(line);
    if (untrackedOverwritten?.[1]) {
      untrackedFiles.push(untrackedOverwritten[1]);
      continue;
    }
    const untrackedDir = CHECKED_OUT_UNTRACKED_DIR.exec(line);
    if (untrackedDir?.[1]) {
      untrackedFiles.push(untrackedDir[1]);
    }
  }
  const allFiles = [...modifiedFiles, ...untrackedFiles];
  if (allFiles.length === 0) return brief(result);

  if (modifiedFiles.length > 0 && untrackedFiles.length > 0) {
    const prefix = `Cannot merge into ${branch}: the checked-out workspace has local changes and untracked files that overlap this merge (`;
    const suffix = "). Commit, stash, or move them in the target checkout, then retry.";
    const list = formatBoundedFileList(
      allFiles,
      Math.max(40, DETAIL_MAX_CHARS - prefix.length - suffix.length),
    );
    return `${prefix}${list}${suffix}`;
  }
  if (modifiedFiles.length > 0) {
    const prefix = `Cannot merge into ${branch}: the checked-out workspace has uncommitted local changes in `;
    const suffix = ". Commit, stash, or discard them in the target checkout, then retry.";
    const list = formatBoundedFileList(
      modifiedFiles,
      Math.max(40, DETAIL_MAX_CHARS - prefix.length - suffix.length),
    );
    return `${prefix}${list}${suffix}`;
  }
  const prefix = `Cannot merge into ${branch}: untracked files in the checked-out workspace would be overwritten (`;
  const suffix = "). Move, commit, or remove them in the target checkout, then retry.";
  const list = formatBoundedFileList(
    untrackedFiles,
    Math.max(40, DETAIL_MAX_CHARS - prefix.length - suffix.length),
  );
  return `${prefix}${list}${suffix}`;
}

const advanceCheckedOutRef = Effect.fn("advanceCheckedOutRef")(function* (
  git: VibeGitRunner,
  source: string,
  target: string,
  ref: string,
  oldCommit: string,
  newCommit: string,
): Effect.fn.Return<VibeLandResult, VibeGitError> {
  const moved = {
    kind: "target-moved",
    detail: "The target branch or its checkout moved while the item was landing.",
  } as const;
  const paths = yield* git.run(target, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "HEAD",
    "--git-path",
    "index",
  ]);
  const [headPath, indexPath] = paths.stdout.trimEnd().split(/\r?\n/u);
  if (
    paths.exitCode !== 0 ||
    !headPath ||
    !indexPath ||
    !NodePath.isAbsolute(headPath) ||
    !NodePath.isAbsolute(indexPath)
  ) {
    return { kind: "blocked", detail: "Could not locate the target checkout's Git files." };
  }

  return yield* Effect.scoped(
    Effect.gen(function* (): Effect.fn.Return<VibeLandResult, VibeGitError, Scope.Scope> {
      // The transaction runs from the item's checkout, so Git locks the shared
      // branch ref. Hold the target's HEAD and index locks through the write.
      const headLock = yield* lockGitFile(headPath).pipe(Effect.result);
      if (headLock._tag === "Failure") {
        return { kind: "blocked", detail: headLock.failure.detail };
      }
      const symbolicHead = yield* gitFileOperation("Read target checkout", () =>
        NodeFSP.readFile(headPath, "utf8"),
      );
      if (symbolicHead.trimEnd() !== `ref: ${ref}`) return moved;
      const indexLock = yield* lockGitFile(indexPath).pipe(Effect.result);
      if (indexLock._tag === "Failure") {
        return { kind: "blocked", detail: indexLock.failure.detail };
      }

      const opened = yield* (
        git.openRefTransaction
          ? git.openRefTransaction({ cwd: source, ref, oldCommit, newCommit })
          : openVibeRefTransaction(source, ref, oldCommit, newCommit)
      ).pipe(Effect.result);
      if (opened._tag === "Failure") {
        return { kind: "blocked", detail: opened.failure.message };
      }
      const transaction = opened.success;
      const prepared = yield* transaction.prepare.pipe(Effect.result);
      if (prepared._tag === "Failure") {
        const current = yield* localBranchHead(git, source, ref.slice("refs/heads/".length));
        if (current === newCommit) return { kind: "landed", commit: newCommit, note: null };
        if (current !== oldCommit) return moved;
        return { kind: "blocked", detail: prepared.failure.message };
      }

      const directory = yield* Effect.acquireRelease(
        gitFileOperation("Create target index", () =>
          NodeFSP.mkdtemp(NodePath.join(NodePath.dirname(indexPath), "vibe-land-")),
        ),
        (directory) =>
          Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
      );
      const original = NodePath.join(directory, "original-index");
      const staged = NodePath.join(directory, "index");
      yield* gitFileOperation("Copy target index", async () => {
        await copyGitIndexPreservingTimestamps(indexPath, original);
        await copyGitIndexPreservingTimestamps(original, staged);
      });
      const useIndex = { env: { GIT_INDEX_FILE: staged } };

      return yield* Effect.uninterruptible(
        Effect.gen(function* (): Effect.fn.Return<VibeLandResult, VibeGitError> {
          // Refresh the staged index's stat cache before `read-tree -m -u` so
          // unmodified files whose mtime/ctime/inode drifted (common with IDEs,
          // engines, or file watchers) do not trip "Entry '<path>' not uptodate".
          // Non-zero exits simply mean real local edits exist, which `read-tree`
          // still refuses to overwrite.
          yield* git
            .run(target, ["update-index", "-q", "--ignore-submodules", "--refresh"], useIndex)
            .pipe(Effect.ignore);
          const switched = yield* git.run(
            target,
            ["read-tree", "-m", "-u", oldCommit, newCommit],
            useIndex,
          );
          if (switched.exitCode !== 0) {
            return { kind: "blocked", detail: formatCheckedOutAdvanceError(ref, switched) };
          }
          const installed = yield* gitFileOperation("Install target index", () =>
            NodeFSP.rename(staged, indexPath),
          ).pipe(Effect.result);
          const committed =
            installed._tag === "Success"
              ? yield* transaction.commit.pipe(Effect.result)
              : installed;
          if (committed._tag === "Failure") {
            if (installed._tag === "Success") {
              const current = yield* localBranchHead(git, source, ref.slice("refs/heads/".length));
              if (current === newCommit) return { kind: "landed", commit: newCommit, note: null };
              if (current !== oldCommit) {
                return {
                  kind: "blocked",
                  detail: `The target moved while recovering from a failed ref update: ${committed.failure.message}`,
                };
              }
            }
            // The branch is still at the expected commit. Undo only this tree
            // update, using Git's same local-change checks in the opposite direction.
            if (installed._tag === "Success") {
              const copiedForRollback = yield* gitFileOperation("Read updated target index", () =>
                copyGitIndexPreservingTimestamps(indexPath, staged),
              ).pipe(Effect.result);
              if (copiedForRollback._tag === "Failure") {
                yield* gitFileOperation("Restore target index", () =>
                  NodeFSP.rename(original, indexPath),
                ).pipe(Effect.ignore);
                return {
                  kind: "blocked",
                  detail: `${committed.failure.message}. Could not prepare target checkout rollback: ${copiedForRollback.failure.detail}`,
                };
              }
            }
            yield* git
              .run(target, ["update-index", "-q", "--ignore-submodules", "--refresh"], useIndex)
              .pipe(Effect.ignore);
            const restored = yield* git.run(
              target,
              ["read-tree", "-m", "-u", newCommit, oldCommit],
              useIndex,
            );
            if (restored.exitCode !== 0) {
              return {
                kind: "blocked",
                detail: `${committed.failure.message}. Could not restore the target checkout: ${brief(restored)}`,
              };
            }
            if (installed._tag === "Success") {
              const restoredIndex = yield* gitFileOperation("Restore target index", () =>
                NodeFSP.rename(original, indexPath),
              ).pipe(Effect.result);
              if (restoredIndex._tag === "Failure") {
                return {
                  kind: "blocked",
                  detail: `${committed.failure.message}. Could not restore the target index: ${restoredIndex.failure.detail}`,
                };
              }
            }
            return { kind: "blocked", detail: committed.failure.message };
          }
          return { kind: "landed", commit: newCommit, note: null };
        }),
      );
    }),
  );
});

/**
 * True when `worktree` is completely clean, its HEAD equals `reviewedCommit`,
 * and `targetBranch` is still an ancestor of `reviewedCommit` (meaning zero new
 * commits landed on `targetBranch` and zero files changed since the passed review).
 */
export const isCleanZeroDriftReviewedWorktree = Effect.fn(
  "vibeGit.isCleanZeroDriftReviewedWorktree",
)(function* (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly worktree: string;
    readonly targetBranch: string;
    readonly reviewedCommit: string;
  },
): Effect.fn.Return<boolean, VibeGitError> {
  const head = yield* git.run(input.worktree, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (head.exitCode !== 0 || firstLine(head.stdout) !== input.reviewedCommit) {
    return false;
  }
  const status = yield* git.run(input.worktree, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
  ]);
  if (status.exitCode !== 0 || status.stdout.trim().length > 0) {
    return false;
  }
  const baseRef = `refs/heads/${input.targetBranch}`;
  const baseHead = yield* git.run(input.root, ["rev-parse", "--verify", "--quiet", baseRef]);
  const baseSha = firstLine(baseHead.stdout);
  if (baseHead.exitCode !== 0 || baseSha.length === 0) {
    return false;
  }
  const ancestor = yield* git.run(input.root, [
    "merge-base",
    "--is-ancestor",
    baseSha,
    input.reviewedCommit,
  ]);
  return ancestor.exitCode === 0;
});

/**
 * Phase 2 of a Release Agent merge: fast-forwards `targetBranch` to the already-prepared
 * and Release-Agent-approved commit in `worktree`.
 */
export const fastForwardTargetToWorktree = Effect.fn("vibeGit.fastForwardTargetToWorktree")(
  function* (
    git: VibeGitRunner,
    input: {
      readonly root: string;
      readonly worktree: string;
      readonly targetBranch: string;
      readonly expectedTargetCommit?: string;
      readonly expectedItemCommit?: string;
      readonly expectedHead?: string;
    },
  ): Effect.fn.Return<VibeLandResult, VibeGitError> {
    const head = yield* git.run(input.worktree, ["rev-parse", "HEAD"]);
    const itemHead = firstLine(head.stdout);
    if (head.exitCode !== 0 || itemHead.length === 0) {
      return { kind: "blocked", detail: `Could not read the item's commit: ${brief(head)}` };
    }
    if (input.expectedHead !== undefined && itemHead !== input.expectedHead) {
      return {
        kind: "target-moved",
        detail: "The item's worktree HEAD changed before fast-forwarding.",
      };
    }

    if (input.expectedItemCommit !== undefined && itemHead !== input.expectedItemCommit) {
      return {
        kind: "blocked",
        reason: "item-moved",
        detail: "The item commit changed before it could land.",
      };
    }

    const list = yield* git.run(input.root, ["worktree", "list", "--porcelain"]);
    if (list.exitCode !== 0) {
      return {
        kind: "blocked",
        detail: `Could not list the repository's worktrees: ${brief(list)}`,
      };
    }
    const baseRef = `refs/heads/${input.targetBranch}`;
    const worktrees = parseWorktreeList(list.stdout);
    const checkout = worktrees.find((entry) => entry.branch === baseRef);
    const moved = {
      kind: "target-moved",
      detail: `${input.targetBranch} moved while the item was landing.`,
    } as const;
    const baseHead = yield* localBranchHead(git, input.root, input.targetBranch);
    if (baseHead === null) {
      return { kind: "blocked", detail: `The branch ${input.targetBranch} no longer exists.` };
    }
    if (baseHead === itemHead) return { kind: "landed", commit: itemHead, note: null };
    if (input.expectedTargetCommit !== undefined && baseHead !== input.expectedTargetCommit) {
      return moved;
    }

    const ancestor = yield* git.run(input.root, [
      "merge-base",
      "--is-ancestor",
      baseHead,
      itemHead,
    ]);
    if (ancestor.exitCode !== 0) return moved;
    if (checkout) {
      return yield* advanceCheckedOutRef(
        git,
        input.worktree,
        checkout.path,
        baseRef,
        baseHead,
        itemHead,
      );
    }

    const update = yield* git.run(input.root, ["update-ref", baseRef, itemHead, baseHead]);
    if (update.exitCode !== 0) {
      const latest = yield* localBranchHead(git, input.root, input.targetBranch);
      if (latest === itemHead) return { kind: "landed", commit: itemHead, note: null };
      if (latest !== baseHead) return moved;
      return { kind: "blocked", detail: `Could not move ${input.targetBranch}: ${brief(update)}` };
    }
    return { kind: "landed", commit: itemHead, note: null };
  },
);

export type VibeTargetStashResult =
  | { readonly kind: "stashed"; readonly stashRef: string; readonly message: string }
  | { readonly kind: "nothing-to-stash" }
  | { readonly kind: "failed"; readonly detail: string };

/**
 * Safely stashes uncommitted tracked and untracked changes in the worktree that
 * currently has `targetBranch` checked out, so a blocked Vibe merge can retry
 * without losing local edits (`git stash list` / `git stash pop` restores them).
 */
export const stashCheckedOutTargetChanges = Effect.fn("vibeGit.stashCheckedOutTargetChanges")(
  function* (
    git: VibeGitRunner,
    input: {
      readonly root: string;
      readonly targetBranch: string;
      readonly title: string;
    },
  ): Effect.fn.Return<VibeTargetStashResult, VibeGitError> {
    const list = yield* git.run(input.root, ["worktree", "list", "--porcelain"]);
    if (list.exitCode !== 0) {
      return {
        kind: "failed",
        detail: `Could not list repository worktrees: ${brief(list)}`,
      };
    }
    const baseRef = `refs/heads/${input.targetBranch}`;
    const checkout = parseWorktreeList(list.stdout).find((entry) => entry.branch === baseRef);
    if (!checkout) {
      return { kind: "nothing-to-stash" };
    }
    const status = yield* git.run(checkout.path, [
      "status",
      "--porcelain=v1",
      "--untracked-files=normal",
    ]);
    if (status.exitCode !== 0) {
      return {
        kind: "failed",
        detail: `Could not inspect target checkout status: ${brief(status)}`,
      };
    }
    if (status.stdout.trim().length === 0) {
      return { kind: "nothing-to-stash" };
    }
    const label = input.title.replace(/\s+/gu, " ").trim().slice(0, 96);
    const message = `vibe: saved local changes before merging ${label || "item"}`;
    const stashed = yield* git.run(checkout.path, [
      "stash",
      "push",
      "--include-untracked",
      "--message",
      message,
    ]);
    if (stashed.exitCode !== 0) {
      return {
        kind: "failed",
        detail: `Could not stash local changes in ${input.targetBranch}: ${brief(stashed)}`,
      };
    }
    const refResult = yield* git.run(checkout.path, ["rev-parse", "--short", "stash@{0}"]);
    const stashRef = refResult.exitCode === 0 ? firstLine(refResult.stdout) : "stash@{0}";
    return { kind: "stashed", stashRef: stashRef || "stash@{0}", message };
  },
);

/**
 * Lands a passed item on its target branch in one step (used when autoReleaseReview is off).
 */
export const landVibeItem = Effect.fn("vibeGit.landVibeItem")(function* (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly worktree: string;
    readonly baseBranch: string;
    readonly fallbackBaseBranch?: string | null;
    readonly requireExistingTarget?: boolean;
    readonly title: string;
  },
): Effect.fn.Return<VibeLandResult, VibeGitError> {
  let lastResult: VibeLandResult = {
    kind: "target-moved",
    detail: `${input.baseBranch} moved while the item was landing.`,
  };
  for (let attempt = 0; attempt < MAX_LAND_FAST_FORWARD_ATTEMPTS; attempt += 1) {
    const prepared = yield* prepareVibeMergeInWorktree(git, {
      root: input.root,
      worktree: input.worktree,
      targetBranch: input.baseBranch,
      ...(input.fallbackBaseBranch !== undefined
        ? { fallbackBaseBranch: input.fallbackBaseBranch }
        : {}),
      requireExistingTarget: input.requireExistingTarget === true,
      title: input.title,
    });
    if (prepared.kind !== "clean") return prepared;
    const landed = yield* fastForwardTargetToWorktree(git, {
      root: input.root,
      worktree: input.worktree,
      targetBranch: input.baseBranch,
      expectedTargetCommit: prepared.targetCommit,
      expectedItemCommit: prepared.commit,
    });
    if (landed.kind !== "target-moved") return landed;
    lastResult = landed;
  }
  return lastResult;
});

const isMissingPathError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && (error as { readonly code?: unknown }).code === "ENOENT") return true;
  if ("cause" in error) {
    const inner = (error as { readonly cause?: unknown }).cause;
    return (
      typeof inner === "object" &&
      inner !== null &&
      "code" in inner &&
      (inner as { readonly code?: unknown }).code === "ENOENT"
    );
  }
  return false;
};

const pathExistsOnDisk = (target: string) =>
  Effect.tryPromise(() => NodeFSP.lstat(target)).pipe(
    Effect.as(true),
    Effect.catch((cause) =>
      isMissingPathError(cause) ? Effect.succeed(false) : Effect.succeed(true),
    ),
  );

/**
 * Verifies a worktree has zero modified, staged, or untracked files — including
 * inside initialized submodules — so `--force` removal can safely clean up
 * clean submodule-bearing worktrees that Git otherwise refuses to remove.
 */
const isStrictlyCleanWorktree = Effect.fn("isStrictlyCleanWorktree")(function* (
  git: VibeGitRunner,
  worktree: string,
) {
  const status = yield* git.run(worktree, [
    "status",
    "--porcelain=v1",
    "--untracked-files=normal",
    "--ignore-submodules=none",
  ]);
  return status.exitCode === 0 && status.stdout.trim().length === 0;
});

export interface VibeItemCleanupResult {
  readonly worktreeRemoved: boolean;
  readonly branchDeleted: boolean;
  readonly notes: ReadonlyArray<string>;
}

/**
 * Removes a Vibe item's worktree and branch with structured status.
 *
 * Never destroys uncommitted work: if `git worktree remove` refuses (e.g., on
 * a repository with initialized submodules), `--force` is only attempted after
 * `git status --porcelain=v1 --untracked-files=normal --ignore-submodules=none`
 * confirms the checkout and every submodule are completely clean.
 */
export const cleanUpVibeItemDetailed = Effect.fn("cleanUpVibeItemDetailed")(function* (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly worktree: string;
    readonly branch: string | null;
    readonly deleteUnmergedBranch?: boolean;
  },
): Effect.fn.Return<VibeItemCleanupResult, VibeGitError> {
  const notes: Array<string> = [];
  let worktreeRemoved = false;

  const exists = yield* pathExistsOnDisk(input.worktree);
  if (!exists) {
    worktreeRemoved = true;
  } else {
    const remove = yield* git.run(input.root, ["worktree", "remove", "--", input.worktree]);
    if (remove.exitCode === 0) {
      worktreeRemoved = true;
    } else {
      const clean = yield* isStrictlyCleanWorktree(git, input.worktree).pipe(
        Effect.orElseSucceed(() => false),
      );
      if (clean) {
        const forced = yield* git.run(input.root, [
          "worktree",
          "remove",
          "--force",
          "--",
          input.worktree,
        ]);
        if (forced.exitCode === 0) {
          worktreeRemoved = true;
        } else {
          notes.push(`Kept the worktree at ${input.worktree}: ${brief(forced)}`);
        }
      } else {
        notes.push(`Kept the worktree at ${input.worktree}: ${brief(remove)}`);
      }
    }
  }

  if (!worktreeRemoved) {
    return { worktreeRemoved: false, branchDeleted: false, notes };
  }

  // Prune any stale `.git/worktrees/*` admin entries after worktree removal.
  yield* git.run(input.root, ["worktree", "prune"]).pipe(Effect.ignore);

  let branchDeleted = input.branch === null;
  if (input.branch !== null) {
    const refExists = yield* git.run(input.root, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${input.branch}`,
    ]);
    if (refExists.exitCode !== 0) {
      branchDeleted = true;
    } else {
      const allowForceDelete =
        input.deleteUnmergedBranch === true && input.branch.startsWith("vibe/");
      const deleteBranch = yield* git.run(input.root, [
        "branch",
        allowForceDelete ? "-D" : "--delete",
        "--",
        input.branch,
      ]);
      if (deleteBranch.exitCode === 0) {
        branchDeleted = true;
      } else {
        notes.push(`Kept the branch ${input.branch}: ${brief(deleteBranch)}`);
      }
    }
  }

  return { worktreeRemoved, branchDeleted, notes };
});

/**
 * Removes a landed item's worktree and branch. Best effort and never destroys
 * uncommitted changes: a dirty worktree or unmerged branch is left in place
 * and reported.
 */
export const cleanUpVibeItem = (
  git: VibeGitRunner,
  input: { readonly root: string; readonly worktree: string; readonly branch: string },
) => cleanUpVibeItemDetailed(git, input).pipe(Effect.map((result) => result.notes));

export interface VibeWorktreeCleanupInspection {
  readonly removableCleanly: boolean;
  readonly reason: VibeKeptWorktreeReason | null;
  readonly detail: string;
  readonly dirtyFiles: ReadonlyArray<string>;
  readonly dirtyFileCount: number;
}

const MAX_DIRTY_FILES_SAMPLE = 8;

/**
 * Inspects a finished item's worktree without modifying disk or Git state so
 * the cleanup UI can distinguish safely auto-removable worktrees from ones
 * retained due to uncommitted changes or unmerged commits.
 */
export const inspectVibeWorktreeCleanupStatus = Effect.fn("inspectVibeWorktreeCleanupStatus")(
  function* (
    git: VibeGitRunner,
    input: {
      readonly root: string;
      readonly worktree: string;
      readonly baseBranch?: string | null;
      readonly requireMergedAncestor?: boolean;
    },
  ): Effect.fn.Return<VibeWorktreeCleanupInspection, VibeGitError> {
    const exists = yield* pathExistsOnDisk(input.worktree);
    if (!exists) {
      return {
        removableCleanly: true,
        reason: null,
        detail: "Worktree directory is already gone; safe to clear its record.",
        dirtyFiles: [],
        dirtyFileCount: 0,
      };
    }

    const belongs = yield* isVibeWorktreeOfRepository(git, input.root, input.worktree).pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!belongs) {
      return {
        removableCleanly: false,
        reason: "unregistered",
        detail: "Directory is no longer registered as a Git worktree of this repository.",
        dirtyFiles: [],
        dirtyFileCount: 0,
      };
    }

    const status = yield* git.run(input.worktree, [
      "status",
      "--porcelain=v1",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ]);
    if (status.exitCode !== 0) {
      return {
        removableCleanly: false,
        reason: "remove-failed",
        detail: `Could not inspect Git status: ${brief(status)}`,
        dirtyFiles: [],
        dirtyFileCount: 0,
      };
    }
    const dirtyLines = status.stdout
      .split(/\r?\n/u)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0);
    if (dirtyLines.length > 0) {
      const dirtyFiles = dirtyLines
        .slice(0, MAX_DIRTY_FILES_SAMPLE)
        .map((line) => line.slice(3).trim())
        .filter((entry) => entry.length > 0);
      return {
        removableCleanly: false,
        reason: "uncommitted-changes",
        detail: `${dirtyLines.length} uncommitted or untracked ${dirtyLines.length === 1 ? "change" : "changes"} in worktree.`,
        dirtyFiles,
        dirtyFileCount: dirtyLines.length,
      };
    }

    if (input.requireMergedAncestor === true) {
      const targetBranch = input.baseBranch?.trim() || null;
      const targetRef = targetBranch ? `refs/heads/${targetBranch}` : "HEAD";
      const headRes = yield* git.run(input.worktree, ["rev-parse", "--verify", "HEAD"]);
      if (headRes.exitCode !== 0) {
        return {
          removableCleanly: false,
          reason: "remove-failed",
          detail: "Could not verify the worktree HEAD commit.",
          dirtyFiles: [],
          dirtyFileCount: 0,
        };
      }
      const headCommit = headRes.stdout.trim();
      const mergedIntoTarget = yield* git.run(input.root, [
        "merge-base",
        "--is-ancestor",
        headCommit,
        targetRef,
      ]);
      const mergedIntoHead =
        mergedIntoTarget.exitCode === 0
          ? mergedIntoTarget
          : yield* git.run(input.root, ["merge-base", "--is-ancestor", headCommit, "HEAD"]);
      if (mergedIntoTarget.exitCode !== 0 && mergedIntoHead.exitCode !== 0) {
        return {
          removableCleanly: false,
          reason: "unmerged-commits",
          detail: `Branch has commits not yet merged into ${targetBranch ?? "HEAD"}.`,
          dirtyFiles: [],
          dirtyFileCount: 0,
        };
      }
    }

    return {
      removableCleanly: true,
      reason: null,
      detail: "Clean and safe to remove.",
      dirtyFiles: [],
      dirtyFileCount: 0,
    };
  },
);

const isInsideDirectory = (parent: string, child: string, platform: NodeJS.Platform): boolean => {
  const parentKey = normalizeWorktreePathKey(parent, platform);
  const childKey = normalizeWorktreePathKey(child, platform);
  const prefix = parentKey.endsWith("/") ? parentKey : `${parentKey}/`;
  return childKey.length > prefix.length && childKey.startsWith(prefix);
};

const isInsideDirectoryCanonical = (parent: string, child: string): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    if (isInsideDirectory(parent, child, platform)) return true;
    const [realParent, realChild] = yield* Effect.all([
      Effect.tryPromise(() => NodeFSP.realpath(parent)).pipe(Effect.orElseSucceed(() => null)),
      Effect.tryPromise(() => NodeFSP.realpath(child)).pipe(Effect.orElseSucceed(() => null)),
    ]);
    return (
      realParent !== null &&
      realChild !== null &&
      isInsideDirectory(realParent, realChild, platform)
    );
  });

const resolveGitCommonDirKeysOnDisk = (repoRoot: string): Effect.Effect<ReadonlySet<string>> =>
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    const keys = new Set<string>();
    const addPath = (target: string) =>
      Effect.gen(function* () {
        keys.add(normalizeWorktreePathKey(target, platform));
        const real = yield* Effect.tryPromise(() => NodeFSP.realpath(target)).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (real !== null) keys.add(normalizeWorktreePathKey(real, platform));
      });
    const dotGit = NodePath.join(repoRoot, ".git");
    const stat = yield* Effect.tryPromise(() => NodeFSP.lstat(dotGit)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (stat === null) return keys;
    if (stat.isDirectory()) {
      yield* addPath(dotGit);
      return keys;
    }
    if (stat.isFile()) {
      const text = yield* Effect.tryPromise(() => NodeFSP.readFile(dotGit, "utf8")).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (text !== null && text.startsWith("gitdir:")) {
        const rawDir = text.slice("gitdir:".length).trim().split(/\r?\n/u)[0]?.trim() ?? "";
        if (rawDir.length > 0) {
          const pointed = NodePath.isAbsolute(rawDir) ? rawDir : NodePath.resolve(repoRoot, rawDir);
          const commonFile = yield* Effect.tryPromise(() =>
            NodeFSP.readFile(NodePath.join(pointed, "commondir"), "utf8"),
          ).pipe(Effect.orElseSucceed(() => null));
          if (commonFile !== null && commonFile.trim().length > 0) {
            yield* addPath(NodePath.resolve(pointed, commonFile.trim()));
          } else if (NodePath.basename(NodePath.dirname(pointed)) === "worktrees") {
            yield* addPath(NodePath.dirname(NodePath.dirname(pointed)));
          } else {
            yield* addPath(pointed);
          }
        }
      }
    }
    return keys;
  });

type CandidateRepoOwnership = "this-repo" | "this-repo-pruned" | "other-repo" | "unknown";

/**
 * Classifies whether a `<worktreesDir>/<repoName>/vibe-*` candidate belongs to
 * `rootGitCommonDirKeys`, is a pruned leftover of this repo, or belongs to a
 * different repository that shares the same directory basename.
 */
const classifyCandidateRepoOwnership = (
  rootGitCommonDirKeys: ReadonlySet<string>,
  candidate: string,
): Effect.Effect<{
  readonly ownership: CandidateRepoOwnership;
  readonly pointedAdminDir: string | null;
}> =>
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    const dotGit = NodePath.join(candidate, ".git");
    const stat = yield* Effect.tryPromise(() => NodeFSP.lstat(dotGit)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (stat === null) return { ownership: "unknown", pointedAdminDir: null };
    if (stat.isDirectory()) return { ownership: "other-repo", pointedAdminDir: null };
    if (!stat.isFile()) return { ownership: "unknown", pointedAdminDir: null };

    const text = yield* Effect.tryPromise(() => NodeFSP.readFile(dotGit, "utf8")).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (text === null || !text.startsWith("gitdir:")) {
      return { ownership: "unknown", pointedAdminDir: null };
    }
    const rawDir = text.slice("gitdir:".length).trim().split(/\r?\n/u)[0]?.trim() ?? "";
    if (rawDir.length === 0) return { ownership: "unknown", pointedAdminDir: null };
    const pointed = NodePath.isAbsolute(rawDir) ? rawDir : NodePath.resolve(candidate, rawDir);

    let candidateCommonDir: string;
    const commonFile = yield* Effect.tryPromise(() =>
      NodeFSP.readFile(NodePath.join(pointed, "commondir"), "utf8"),
    ).pipe(Effect.orElseSucceed(() => null));
    if (commonFile !== null && commonFile.trim().length > 0) {
      candidateCommonDir = NodePath.resolve(pointed, commonFile.trim());
    } else if (NodePath.basename(NodePath.dirname(pointed)) === "worktrees") {
      candidateCommonDir = NodePath.dirname(NodePath.dirname(pointed));
    } else {
      candidateCommonDir = pointed;
    }

    const matchesRoot = yield* Effect.gen(function* () {
      if (rootGitCommonDirKeys.size === 0) return false;
      if (rootGitCommonDirKeys.has(normalizeWorktreePathKey(candidateCommonDir, platform))) {
        return true;
      }
      const realCommon = yield* Effect.tryPromise(() => NodeFSP.realpath(candidateCommonDir)).pipe(
        Effect.orElseSucceed(() => null),
      );
      return (
        realCommon !== null &&
        rootGitCommonDirKeys.has(normalizeWorktreePathKey(realCommon, platform))
      );
    });

    const adminExists = yield* pathExistsOnDisk(pointed);
    if (matchesRoot) {
      return {
        ownership: adminExists ? "this-repo" : "this-repo-pruned",
        pointedAdminDir: pointed,
      };
    }
    if (rootGitCommonDirKeys.size > 0) {
      return { ownership: "other-repo", pointedAdminDir: pointed };
    }
    return { ownership: "unknown", pointedAdminDir: pointed };
  });

const buildProtectedDirNameMatchers = (input: {
  readonly protectedBranches?: ReadonlySet<string> | undefined;
  readonly protectedItemIdPrefixes?: ReadonlySet<string> | undefined;
}) => {
  const normalizedBranchDirNames = new Set<string>();
  for (const branch of input.protectedBranches ?? []) {
    if (branch.trim().length === 0) continue;
    normalizedBranchDirNames.add(vibeWorktreeDirNameForBranch(branch).toLowerCase());
  }
  const normalizedPrefixes = new Set<string>();
  for (const prefix of input.protectedItemIdPrefixes ?? []) {
    const clean = prefix.toLowerCase().trim();
    if (clean.length === 8) normalizedPrefixes.add(clean);
  }
  return {
    matchesDirName: (dirName: string): boolean => {
      const lower = dirName.toLowerCase();
      if (normalizedBranchDirNames.has(lower)) return true;
      for (const prefix of normalizedPrefixes) {
        if (lower.endsWith(`-${prefix}`)) return true;
      }
      return false;
    },
    matchesBranch: (branch: string | null): boolean =>
      branch !== null && (input.protectedBranches?.has(branch) ?? false),
  };
};

/**
 * Force-removes a finished Done item's kept worktree after explicit user
 * confirmation. Never touches the repository root or paths outside the
 * verified worktree / worktreesDir boundary.
 */
export const forceRemoveVibeWorktreeDetailed = Effect.fn("forceRemoveVibeWorktreeDetailed")(
  function* (
    git: VibeGitRunner,
    input: {
      readonly root: string;
      readonly worktree: string;
      readonly branch: string | null;
      readonly worktreesDir?: string | null;
    },
  ): Effect.fn.Return<VibeItemCleanupResult, VibeGitError> {
    const notes: Array<string> = [];
    const resolvedRoot = NodePath.resolve(input.root);
    const resolvedWorktree = NodePath.resolve(input.worktree);
    if (resolvedWorktree === resolvedRoot) {
      notes.push(`Refused to remove repository root ${input.worktree}.`);
      return { worktreeRemoved: false, branchDeleted: false, notes };
    }

    let resolvedBranch = input.branch;
    const exists = yield* pathExistsOnDisk(resolvedWorktree);
    let worktreeRemoved = false;
    if (!exists) {
      worktreeRemoved = true;
    } else {
      const belongs = yield* isVibeWorktreeOfRepository(git, resolvedRoot, resolvedWorktree).pipe(
        Effect.orElseSucceed(() => false),
      );
      if (belongs) {
        if (resolvedBranch === null) {
          const branchRes = yield* git
            .run(resolvedWorktree, ["symbolic-ref", "--quiet", "--short", "HEAD"])
            .pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));
          if (branchRes.exitCode === 0 && branchRes.stdout.trim().startsWith("vibe/")) {
            resolvedBranch = branchRes.stdout.trim();
          }
        }
        const forced = yield* git.run(resolvedRoot, [
          "worktree",
          "remove",
          "--force",
          "--",
          resolvedWorktree,
        ]);
        if (forced.exitCode === 0) {
          worktreeRemoved = true;
        } else {
          const doubleForced = yield* git.run(resolvedRoot, [
            "worktree",
            "remove",
            "--force",
            "--force",
            "--",
            resolvedWorktree,
          ]);
          if (doubleForced.exitCode === 0) {
            worktreeRemoved = true;
          } else {
            notes.push(`Could not remove worktree ${input.worktree}: ${brief(doubleForced)}`);
          }
        }
      } else if (
        input.worktreesDir &&
        (yield* isInsideDirectoryCanonical(input.worktreesDir, resolvedWorktree)) &&
        NodePath.basename(resolvedWorktree).startsWith("vibe-")
      ) {
        const rootCommonKeys = yield* resolveGitCommonDirKeysOnDisk(resolvedRoot);
        const ownership = yield* classifyCandidateRepoOwnership(rootCommonKeys, resolvedWorktree);
        if (ownership.ownership === "other-repo") {
          notes.push(
            `Refused to force-remove ${input.worktree}: directory belongs to a different Git repository.`,
          );
        } else {
          const deleted = yield* Effect.tryPromise(() =>
            NodeFSP.rm(resolvedWorktree, { recursive: true, force: true }),
          ).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (deleted) {
            worktreeRemoved = true;
          } else {
            notes.push(`Could not remove unregistered worktree directory ${input.worktree}.`);
          }
        }
      } else {
        notes.push(
          `Refused to force-remove ${input.worktree}: path is not a registered Vibe worktree of this repository.`,
        );
      }
    }

    if (!worktreeRemoved) {
      return { worktreeRemoved: false, branchDeleted: false, notes };
    }

    yield* git.run(resolvedRoot, ["worktree", "prune"]).pipe(Effect.ignore);

    let branchDeleted = resolvedBranch === null;
    if (resolvedBranch !== null) {
      const refExists = yield* git.run(resolvedRoot, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${resolvedBranch}`,
      ]);
      if (refExists.exitCode !== 0) {
        branchDeleted = true;
      } else if (resolvedBranch.startsWith("vibe/")) {
        const deleteBranch = yield* git.run(resolvedRoot, ["branch", "-D", "--", resolvedBranch]);
        if (deleteBranch.exitCode === 0) {
          branchDeleted = true;
        } else {
          notes.push(`Kept the branch ${resolvedBranch}: ${brief(deleteBranch)}`);
        }
      }
    }

    return { worktreeRemoved, branchDeleted, notes };
  },
);

export interface OrphanWorktreePruneResult {
  readonly removedWorktrees: number;
  readonly removedBranches: number;
  readonly keptWorktrees: number;
  readonly notes: ReadonlyArray<string>;
}

/**
 * Counts untracked `<worktreesDir>/<repoName>/vibe-*` directories without
 * spawning Git subprocesses so board snapshots stay fast while never losing
 * visibility of orphaned dirty worktrees left on disk after `clearDone`.
 */
export const countOrphanedVibeWorktreeDirs = Effect.fn("countOrphanedVibeWorktreeDirs")(
  function* (input: {
    readonly root: string;
    readonly worktreesDir: string;
    readonly trackedWorktreePaths: ReadonlySet<string>;
    readonly protectedBranches?: ReadonlySet<string>;
    readonly protectedItemIdPrefixes?: ReadonlySet<string>;
  }): Effect.fn.Return<number> {
    const repoName = NodePath.basename(input.root);
    const bucketDir = NodePath.resolve(input.worktreesDir, repoName);
    const entries = yield* Effect.tryPromise(() =>
      NodeFSP.readdir(bucketDir, { withFileTypes: true }),
    ).pipe(Effect.orElseSucceed(() => []));
    if (entries.length === 0) return 0;

    const [pathMatcher, rootCommonKeys] = yield* Effect.all([
      buildWorktreePathMatcher(input.trackedWorktreePaths, { matchDescendants: true }),
      resolveGitCommonDirKeysOnDisk(input.root),
    ]);
    const nameMatcher = buildProtectedDirNameMatchers(input);

    let count = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("vibe-")) continue;
      if (nameMatcher.matchesDirName(entry.name)) continue;
      const candidate = NodePath.join(bucketDir, entry.name);
      if (yield* pathMatcher.matches(candidate)) continue;
      const { ownership } = yield* classifyCandidateRepoOwnership(rootCommonKeys, candidate);
      if (ownership === "other-repo") continue;
      count += 1;
    }
    return count;
  },
);

/**
 * Read-only inspection of orphaned `<worktreesDir>/<repoName>/vibe-*` directories
 * matching `pruneOrphanedVibeWorktrees` predicates so `dryRun` and cleanup
 * agree on clean removable vs dirty/unmerged orphaned worktrees.
 */
export const inspectOrphanedVibeWorktrees = Effect.fn("inspectOrphanedVibeWorktrees")(function* (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly worktreesDir: string;
    readonly baseBranch?: string | null;
    readonly trackedWorktreePaths: ReadonlySet<string>;
    readonly protectedBranches?: ReadonlySet<string>;
    readonly protectedItemIdPrefixes?: ReadonlySet<string>;
  },
): Effect.fn.Return<ReadonlyArray<VibeKeptWorktreeDetail>, VibeGitError> {
  const repoName = NodePath.basename(input.root);
  const bucketDir = NodePath.resolve(input.worktreesDir, repoName);
  const entries = yield* Effect.tryPromise(() =>
    NodeFSP.readdir(bucketDir, { withFileTypes: true }),
  ).pipe(Effect.orElseSucceed(() => []));
  if (entries.length === 0) return [];

  const [pathMatcher, rootCommonKeys] = yield* Effect.all([
    buildWorktreePathMatcher(input.trackedWorktreePaths, { matchDescendants: true }),
    resolveGitCommonDirKeysOnDisk(input.root),
  ]);
  const nameMatcher = buildProtectedDirNameMatchers(input);

  const details: Array<VibeKeptWorktreeDetail> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("vibe-")) continue;
    if (nameMatcher.matchesDirName(entry.name)) continue;
    const candidate = NodePath.join(bucketDir, entry.name);
    if (yield* pathMatcher.matches(candidate)) {
      continue;
    }
    const repoOwnership = yield* classifyCandidateRepoOwnership(rootCommonKeys, candidate);
    if (repoOwnership.ownership === "other-repo") {
      continue;
    }

    const inspection = yield* inspectVibeWorktreeCleanupStatus(git, {
      root: input.root,
      worktree: candidate,
      baseBranch: input.baseBranch ?? null,
      requireMergedAncestor: true,
    }).pipe(
      Effect.orElseSucceed(() => ({
        removableCleanly: false,
        reason: "remove-failed" as const,
        detail: "Could not inspect orphaned worktree directory.",
        dirtyFiles: [] as ReadonlyArray<string>,
        dirtyFileCount: 0,
      })),
    );

    // Match pruneOrphanedVibeWorktrees: an unregistered metadata-only leftover with a pruned admin entry is auto-removable.
    let removableCleanly = inspection.removableCleanly;
    let reason = inspection.reason;
    let detail = inspection.detail;
    if (reason === "unregistered" && repoOwnership.ownership === "this-repo-pruned") {
      const innerEntries = yield* Effect.tryPromise(() => NodeFSP.readdir(candidate)).pipe(
        Effect.orElseSucceed(() => []),
      );
      const onlyMetadata = innerEntries.every(
        (name) => name === ".git" || name === ".env" || name === ".t3" || name === "node_modules",
      );
      if (onlyMetadata) {
        removableCleanly = true;
        reason = null;
        detail = "Stale metadata-only worktree leftover; safe to remove.";
      }
    }

    let branch: string | null = null;
    if (reason !== "unregistered") {
      const branchRes = yield* git
        .run(candidate, ["symbolic-ref", "--quiet", "--short", "HEAD"])
        .pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));
      if (branchRes.exitCode === 0 && branchRes.stdout.trim().startsWith("vibe/")) {
        branch = branchRes.stdout.trim();
      }
    }
    if (nameMatcher.matchesBranch(branch)) {
      continue;
    }

    details.push({
      itemId: null,
      title: null,
      worktreePath: candidate,
      branch,
      mergedCommit: null,
      reason,
      detail,
      removableCleanly,
      ...(inspection.dirtyFiles.length > 0 ? { dirtyFiles: [...inspection.dirtyFiles] } : {}),
      ...(inspection.dirtyFileCount > 0
        ? { dirtyFileCount: NonNegativeInt.make(inspection.dirtyFileCount) }
        : {}),
    });
  }

  return details;
});

/**
 * Scans `<worktreesDir>/<repoName>/vibe-*` for orphaned Vibe worktree folders
 * not owned by any active item. Only removes directories verified to belong to
 * `root`, be strictly clean (including submodules), and whose checked-out
 * commit is already an ancestor of `baseBranch` or `HEAD`.
 */
export const pruneOrphanedVibeWorktrees = Effect.fn("pruneOrphanedVibeWorktrees")(function* (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly worktreesDir: string;
    readonly baseBranch?: string | null;
    readonly activeWorktreePaths: ReadonlySet<string>;
    readonly protectedBranches?: ReadonlySet<string>;
    readonly protectedItemIdPrefixes?: ReadonlySet<string>;
  },
): Effect.fn.Return<OrphanWorktreePruneResult, VibeGitError> {
  yield* git.run(input.root, ["worktree", "prune"]).pipe(Effect.ignore);

  const repoName = NodePath.basename(input.root);
  const bucketDir = NodePath.resolve(input.worktreesDir, repoName);
  const entries = yield* Effect.tryPromise(() =>
    NodeFSP.readdir(bucketDir, { withFileTypes: true }),
  ).pipe(Effect.orElseSucceed(() => []));

  const [pathMatcher, rootCommonKeys] = yield* Effect.all([
    buildWorktreePathMatcher(input.activeWorktreePaths, { matchDescendants: true }),
    resolveGitCommonDirKeysOnDisk(input.root),
  ]);
  const nameMatcher = buildProtectedDirNameMatchers(input);

  const targetRef =
    input.baseBranch && input.baseBranch.trim().length > 0
      ? `refs/heads/${input.baseBranch.trim()}`
      : "HEAD";

  let removedWorktrees = 0;
  let removedBranches = 0;
  let keptWorktrees = 0;
  const notes: Array<string> = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("vibe-")) continue;
    if (nameMatcher.matchesDirName(entry.name)) continue;
    const candidate = NodePath.join(bucketDir, entry.name);
    if (yield* pathMatcher.matches(candidate)) {
      continue;
    }
    const repoOwnership = yield* classifyCandidateRepoOwnership(rootCommonKeys, candidate);
    if (repoOwnership.ownership === "other-repo") {
      continue;
    }

    const belongs = yield* isVibeWorktreeOfRepository(git, input.root, candidate).pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!belongs) {
      // Unregistered stale vibe-* folder (e.g., its `.git` file points to a pruned
      // admin entry of this repo). Only auto-delete if `.git` references this repo's
      // worktrees dir and no real source files exist — otherwise leave untouched.
      if (repoOwnership.ownership === "this-repo-pruned") {
        const innerEntries = yield* Effect.tryPromise(() => NodeFSP.readdir(candidate)).pipe(
          Effect.orElseSucceed(() => []),
        );
        const onlyMetadata = innerEntries.every(
          (name) => name === ".git" || name === ".env" || name === ".t3" || name === "node_modules",
        );
        if (onlyMetadata) {
          const deleted = yield* Effect.tryPromise(() =>
            NodeFSP.rm(candidate, { recursive: true, force: true }),
          ).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (deleted) {
            removedWorktrees += 1;
            continue;
          }
        }
      }
      keptWorktrees += 1;
      notes.push(`Kept unregistered worktree directory ${candidate}.`);
      continue;
    }

    const branchRes = yield* git.run(candidate, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const branch =
      branchRes.exitCode === 0 && branchRes.stdout.trim().startsWith("vibe/")
        ? branchRes.stdout.trim()
        : null;
    if (nameMatcher.matchesBranch(branch)) {
      continue;
    }

    const clean = yield* isStrictlyCleanWorktree(git, candidate).pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!clean) {
      keptWorktrees += 1;
      notes.push(`Kept dirty orphaned worktree at ${candidate}.`);
      continue;
    }

    const headRes = yield* git.run(candidate, ["rev-parse", "--verify", "HEAD"]);
    if (headRes.exitCode !== 0) {
      keptWorktrees += 1;
      notes.push(`Kept orphaned worktree at ${candidate}: could not verify HEAD.`);
      continue;
    }
    const headCommit = headRes.stdout.trim();
    const mergedIntoTarget = yield* git.run(input.root, [
      "merge-base",
      "--is-ancestor",
      headCommit,
      targetRef,
    ]);
    const mergedIntoHead =
      mergedIntoTarget.exitCode === 0
        ? mergedIntoTarget
        : yield* git.run(input.root, ["merge-base", "--is-ancestor", headCommit, "HEAD"]);
    if (mergedIntoTarget.exitCode !== 0 && mergedIntoHead.exitCode !== 0) {
      keptWorktrees += 1;
      notes.push(`Kept unmerged orphaned worktree at ${candidate}.`);
      continue;
    }

    const cleanup = yield* cleanUpVibeItemDetailed(git, {
      root: input.root,
      worktree: candidate,
      branch,
    });
    if (cleanup.worktreeRemoved) {
      removedWorktrees += 1;
      if (branch !== null && cleanup.branchDeleted) removedBranches += 1;
    } else {
      keptWorktrees += 1;
    }
    notes.push(...cleanup.notes);
  }

  return { removedWorktrees, removedBranches, keptWorktrees, notes };
});

const DEFAULT_CRASH_TEMP_MAX_AGE_MS = 2 * 60 * 60 * 1_000;

/**
 * Sweeps stale crash-leftover Vibe and checkpoint temporary directories older
 * than `maxAgeMs` (default 2 hours): `vibe-index-*` in `tmpDir`, plus
 * `vibe-stage-*`, `vibe-land-*`, and `t3-checkpoint-index-*` inside each
 * repository's git common directory.
 */
export const sweepVibeCrashTempDirs = Effect.fn("sweepVibeCrashTempDirs")(function* (input: {
  readonly git?: VibeGitRunner;
  readonly repoRoots?: ReadonlyArray<string>;
  readonly tmpDir?: string;
  readonly nowMs?: number;
  readonly maxAgeMs?: number;
}): Effect.fn.Return<number> {
  const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_CRASH_TEMP_MAX_AGE_MS;
  const cutoffMs = nowMs - maxAgeMs;
  let removed = 0;

  const sweepDir = (dir: string, prefixes: ReadonlyArray<string>) =>
    Effect.tryPromise(async () => {
      let count = 0;
      let entries;
      try {
        entries = await NodeFSP.readdir(dir, { withFileTypes: true });
      } catch {
        return 0;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (!prefixes.some((prefix) => entry.name.startsWith(prefix))) continue;
        const fullPath = NodePath.join(dir, entry.name);
        try {
          const info = await NodeFSP.lstat(fullPath);
          if (info.mtimeMs <= cutoffMs) {
            await NodeFSP.rm(fullPath, { recursive: true, force: true });
            count += 1;
          }
        } catch {
          // Best effort: skip vanished or locked directories.
        }
      }
      return count;
    }).pipe(Effect.orElseSucceed(() => 0));

  removed += yield* sweepDir(input.tmpDir ?? NodeOS.tmpdir(), ["vibe-index-"]);

  const seenGitDirs = new Set<string>();
  for (const root of input.repoRoots ?? []) {
    let gitCommonDir: string | null = null;
    if (input.git) {
      const res = yield* input.git
        .run(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
        .pipe(Effect.orElseSucceed(() => null));
      if (res && res.exitCode === 0 && res.stdout.trim().length > 0) {
        gitCommonDir = res.stdout.trim();
      }
    }
    gitCommonDir ??= NodePath.join(root, ".git");
    if (seenGitDirs.has(gitCommonDir)) continue;
    seenGitDirs.add(gitCommonDir);
    removed += yield* sweepDir(gitCommonDir, ["vibe-stage-", "vibe-land-", "t3-checkpoint-index-"]);
  }

  return removed;
});

/** Where an item's chat works: inside its worktree, at the project's place in the repository. */
export function itemWorkingDirectory(input: {
  readonly projectRoot: string;
  readonly repositoryRoot: string;
  readonly worktree: string;
}): string {
  const relative = NodePath.relative(input.repositoryRoot, input.projectRoot);
  if (
    relative === ".." ||
    relative.startsWith(`..${NodePath.sep}`) ||
    NodePath.isAbsolute(relative)
  )
    return input.worktree;
  return relative.length === 0 ? input.worktree : NodePath.join(input.worktree, relative);
}
