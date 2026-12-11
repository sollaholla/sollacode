// @effect-diagnostics nodeBuiltinImport:off - node:path is used only for pure path arithmetic.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import {
  NonNegativeInt,
  type VibeReleaseChangedFile,
  type VibeReleaseCommit,
  type VibeReleaseFileStatus,
  type VibeReleaseMergeStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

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
      readonly allowTruncation?: boolean;
    },
  ) => Effect.Effect<GitRunResult, VibeGitError>;
  /** Creates a worktree on a new branch from `baseBranch` and returns its path. */
  readonly createWorktree: (input: {
    readonly cwd: string;
    readonly baseBranch: string;
    readonly branch: string;
  }) => Effect.Effect<string, VibeGitError>;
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
  | { readonly kind: "blocked"; readonly detail: string };

export type VibePrepareMergeResult =
  | { readonly kind: "clean"; readonly commit: string; readonly diffStat: string }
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

const FINGERPRINT_MAX_DIFF_BYTES = 32 * 1024 * 1024;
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
  const suffix = itemId
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, "")
    .slice(0, 8);
  return `vibe/${slug.length > 0 ? `${slug}-` : ""}${suffix || "item"}`;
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

/** Verify the stored checkout and repository still share the same Git metadata. */
export const isVibeWorktreeOfRepository = Effect.fn("isVibeWorktreeOfRepository")(function* (
  git: VibeGitRunner,
  root: string,
  worktree: string,
) {
  const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  const [repo, checkout] = yield* Effect.all([git.run(root, args), git.run(worktree, args)]);
  return (
    repo.exitCode === 0 &&
    checkout.exitCode === 0 &&
    repo.stdout.length > 0 &&
    repo.stdout === checkout.stdout
  );
});

/**
 * The checkout's state: its commit plus a hash of every uncommitted change.
 * Two equal fingerprints mean nobody changed tracked or untracked files in
 * between. Ignored files (build output, coverage) are left out on purpose, so
 * a reviewer running the tests does not count as editing.
 */
export const workspaceFingerprint = (git: VibeGitRunner, cwd: string) =>
  Effect.gen(function* () {
    const head = yield* git.run(cwd, ["rev-parse", "HEAD"]);
    const status = yield* git.run(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const diff = yield* git.run(cwd, ["diff", "HEAD", "--binary", "--no-ext-diff"], {
      maxOutputBytes: FINGERPRINT_MAX_DIFF_BYTES,
    });
    if (head.exitCode !== 0 || status.exitCode !== 0) return null;
    return NodeCrypto.createHash("sha256")
      .update(head.stdout)
      .update("\0")
      .update(status.stdout)
      .update("\0")
      .update(diff.stdout)
      .digest("hex");
  });

/** Returns the worktree's current HEAD commit SHA, or `null` if unavailable. */
export const headCommit = (git: VibeGitRunner, worktree: string) =>
  git
    .run(worktree, ["rev-parse", "--verify", "--quiet", "HEAD"])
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
  input: { readonly worktree: string; readonly title: string },
) =>
  Effect.gen(function* () {
    const status = yield* git.run(input.worktree, ["status", "--porcelain=v1"]);
    if (status.exitCode !== 0) return { ok: false as const, detail: brief(status) };
    if (status.stdout.trim().length === 0) return { ok: true as const, committed: false };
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

    const merge = yield* git.run(input.worktree, ["merge", "--no-edit", input.targetBranch]);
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
      ["diff", "--stat", "--no-color", `${input.targetBranch}..HEAD`],
      { allowTruncation: true },
    );
    return {
      kind: "clean",
      commit: itemHead,
      diffStat: statResult.exitCode === 0 ? statResult.stdout.trim() : "",
    };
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

    const baseRef = `refs/heads/${input.targetBranch}`;
    const readBaseHead = () =>
      git
        .run(input.root, ["rev-parse", "--verify", "--quiet", baseRef])
        .pipe(
          Effect.map((result) => (result.exitCode === 0 ? firstLine(result.stdout) || null : null)),
        );
    const baseHead = yield* readBaseHead();
    if (baseHead === null) {
      return { kind: "blocked", detail: `The branch ${input.targetBranch} no longer exists.` };
    }

    const isBaseAncestor = (candidateBaseHead: string) =>
      git
        .run(input.root, ["merge-base", "--is-ancestor", candidateBaseHead, itemHead])
        .pipe(Effect.map((result) => result.exitCode === 0));

    if (!(yield* isBaseAncestor(baseHead))) {
      return {
        kind: "target-moved",
        detail: `${input.targetBranch} moved while the item was landing.`,
      };
    }

    const list = yield* git.run(input.root, ["worktree", "list", "--porcelain"]);
    if (list.exitCode !== 0) {
      return {
        kind: "blocked",
        detail: `Could not list the repository's worktrees: ${brief(list)}`,
      };
    }
    const checkout = parseWorktreeList(list.stdout).find((entry) => entry.branch === baseRef);
    if (checkout) {
      const fastForward = yield* git.run(checkout.path, [
        "-c",
        "advice.diverging=false",
        "merge",
        "--ff-only",
        itemHead,
      ]);
      if (fastForward.exitCode !== 0) {
        const latestBaseHead = yield* readBaseHead();
        if (
          latestBaseHead !== null &&
          latestBaseHead !== baseHead &&
          !(yield* isBaseAncestor(latestBaseHead))
        ) {
          return {
            kind: "target-moved",
            detail: `${input.targetBranch} moved while the item was landing.`,
          };
        }
        return {
          kind: "blocked",
          detail: `Could not fast-forward ${input.targetBranch}: ${brief(fastForward)}`,
        };
      }
      return { kind: "landed", commit: itemHead, note: null };
    }

    const update = yield* git.run(input.root, ["update-ref", baseRef, itemHead, baseHead]);
    if (update.exitCode !== 0) {
      const latestBaseHead = yield* readBaseHead();
      if (latestBaseHead !== null && latestBaseHead !== baseHead) {
        return {
          kind: "target-moved",
          detail: `${input.targetBranch} moved while the item was landing.`,
        };
      }
      return {
        kind: "blocked",
        detail: `Could not move ${input.targetBranch} to the item's work: ${brief(update)}`,
      };
    }
    return { kind: "landed", commit: itemHead, note: null };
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
    });
    if (landed.kind !== "target-moved") return landed;
    lastResult = landed;
  }
  return lastResult;
});

/**
 * Removes a landed item's worktree and branch. Best effort and never forced:
 * a worktree with anything still in it, or a branch git does not consider
 * merged, is left in place and reported.
 */
export const cleanUpVibeItem = (
  git: VibeGitRunner,
  input: { readonly root: string; readonly worktree: string; readonly branch: string },
) =>
  Effect.gen(function* () {
    const notes: Array<string> = [];
    const remove = yield* git.run(input.root, ["worktree", "remove", "--", input.worktree]);
    if (remove.exitCode !== 0) {
      notes.push(`Kept the worktree at ${input.worktree}: ${brief(remove)}`);
      return notes;
    }
    const deleteBranch = yield* git.run(input.root, ["branch", "--delete", "--", input.branch]);
    if (deleteBranch.exitCode !== 0) {
      notes.push(`Kept the branch ${input.branch}: ${brief(deleteBranch)}`);
    }
    return notes;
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
