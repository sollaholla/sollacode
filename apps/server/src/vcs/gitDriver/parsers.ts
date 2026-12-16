import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";

import { GitCommandError, type VcsRef } from "@t3tools/contracts";
import { parseRemoteRefWithRemoteNames } from "../../git/remoteRefs.ts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";

export const DEFAULT_TIMEOUT_MS = 30_000;
// `git worktree add` checks out the full tree, so on large repositories it can
// take well beyond the default 30s (e.g. a 375k-file repo takes ~40s on an idle
// machine). Give it generous headroom while still bounding a genuinely hung git.
export const WORKTREE_ADD_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
export const OUTPUT_TRUNCATED_MARKER = "\n\n[truncated]";
export const PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES = 49_000;
export const RANGE_COMMIT_SUMMARY_MAX_OUTPUT_BYTES = 19_000;
export const RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES = 19_000;
export const RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES = 59_000;
export const REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES = 120_000;
export const REVIEW_UNTRACKED_DIFF_MAX_OUTPUT_BYTES = 80_000;
export const REVIEW_UNTRACKED_MAX_FILES = 50;
export const WORKSPACE_FILES_MAX_OUTPUT_BYTES = 120_000;

export const STATUS_UPSTREAM_REFRESH_ENV = Object.freeze({
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
} satisfies NodeJS.ProcessEnv);

export const DEFAULT_BASE_BRANCH_CANDIDATES = ["main", "master"] as const;
export const GIT_LIST_BRANCHES_DEFAULT_LIMIT = 100;

export const NON_REPOSITORY_STATUS_DETAILS = Object.freeze<GitVcsDriver.GitStatusDetails>({
  isRepo: false,
  hasOriginRemote: false,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
});

export const NON_REPOSITORY_REMOTE_STATUS_DETAILS =
  Object.freeze<GitVcsDriver.GitRemoteStatusDetails>({
    isRepo: false,
    defaultBranch: null,
    isDefaultBranch: false,
    branch: null,
    upstreamRef: null,
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
  });

export interface GitRepositoryPaths {
  readonly gitCommonDir: string;
  readonly worktreeRoot: string | null;
  readonly currentBranch: string | null;
}

export interface GitRefsSnapshot {
  readonly localBranches: ReadonlyArray<VcsRef>;
  readonly remoteBranches: ReadonlyArray<VcsRef>;
  readonly hasPrimaryRemote: boolean;
}

/**
 * Whether to turn on `core.longpaths` for a repository before adding a
 * worktree. Git for Windows refuses paths over 260 characters without it, and
 * a worktree under the Solla home sits much deeper than the main checkout, so
 * a tree that checks out fine in place can fail there. Only when nobody chose:
 * `git config --get` exits 1 for unset; an explicit value, even `false`, or a
 * config git can't read is left alone.
 */
export function shouldEnableGitLongPaths(
  platform: NodeJS.Platform,
  probe: { readonly exitCode: number | null; readonly stdout: string },
): boolean {
  return platform === "win32" && probe.exitCode === 1 && probe.stdout.trim() === "";
}

export interface ExecuteGitOptions {
  stdin?: string | undefined;
  timeoutMs?: number | null | undefined;
  allowNonZeroExit?: boolean | undefined;
  fallbackErrorDetail?: string | undefined;
  /**
   * Plain-language reason for a non-zero exit, from git's raw stderr. Replaces
   * `fallbackErrorDetail` when it returns one; git's own words follow either way.
   */
  describeFailure?: ((stderr: string) => string | null) | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  maxOutputBytes?: number | undefined;
  appendTruncationMarker?: boolean | undefined;
  progress?: GitVcsDriver.ExecuteGitProgress | undefined;
}

export function parseBranchAb(value: string): { ahead: number; behind: number } {
  const match = value.match(/^\+(\d+)\s+-(\d+)$/);
  if (!match) return { ahead: 0, behind: 0 };
  return {
    ahead: Number(match[1] ?? "0"),
    behind: Number(match[2] ?? "0"),
  };
}

export function parseNumstatEntries(
  stdout: string,
): Array<{ path: string; insertions: number; deletions: number }> {
  const entries: Array<{ path: string; insertions: number; deletions: number }> = [];
  for (const line of stdout.split(/\r?\n/g)) {
    if (line.trim().length === 0) continue;
    const [addedRaw, deletedRaw, ...pathParts] = line.split("\t");
    const rawPath =
      pathParts.length > 1 ? (pathParts.at(-1) ?? "").trim() : pathParts.join("\t").trim();
    if (rawPath.length === 0) continue;
    const added = Number.parseInt(addedRaw ?? "0", 10);
    const deleted = Number.parseInt(deletedRaw ?? "0", 10);
    const renameArrowIndex = rawPath.indexOf(" => ");
    const normalizedPath =
      renameArrowIndex >= 0 ? rawPath.slice(renameArrowIndex + " => ".length).trim() : rawPath;
    entries.push({
      path: normalizedPath.length > 0 ? normalizedPath : rawPath,
      insertions: Number.isFinite(added) ? added : 0,
      deletions: Number.isFinite(deleted) ? deleted : 0,
    });
  }
  return entries;
}

export function parsePorcelainPath(line: string): string | null {
  if (line.startsWith("? ") || line.startsWith("! ")) {
    const simple = line.slice(2).trim();
    return simple.length > 0 ? simple : null;
  }

  if (!(line.startsWith("1 ") || line.startsWith("2 ") || line.startsWith("u "))) {
    return null;
  }

  const tabIndex = line.indexOf("\t");
  if (tabIndex >= 0) {
    const fromTab = line.slice(tabIndex + 1);
    const [filePath] = fromTab.split("\t");
    return filePath?.trim().length ? filePath.trim() : null;
  }

  const parts = line.trim().split(/\s+/g);
  const filePath = parts.at(-1) ?? "";
  return filePath.length > 0 ? filePath : null;
}

export function filterBranchesForListQuery(
  refs: ReadonlyArray<VcsRef>,
  query?: string,
): ReadonlyArray<VcsRef> {
  if (!query) {
    return refs;
  }

  const normalizedQuery = query.toLowerCase();
  return refs.filter((refName) => refName.name.toLowerCase().includes(normalizedQuery));
}

export function paginateBranches(input: {
  refs: ReadonlyArray<VcsRef>;
  cursor?: number | undefined;
  limit?: number | undefined;
}): {
  refs: ReadonlyArray<VcsRef>;
  nextCursor: number | null;
  totalCount: number;
} {
  const cursor = input.cursor ?? 0;
  const limit = input.limit ?? GIT_LIST_BRANCHES_DEFAULT_LIMIT;
  const totalCount = input.refs.length;
  const refs = input.refs.slice(cursor, cursor + limit);
  const nextCursor = cursor + refs.length < totalCount ? cursor + refs.length : null;

  return {
    refs,
    nextCursor,
    totalCount,
  };
}

export function parseWorktreeBranchPaths(stdout: string): ReadonlyMap<string, string> {
  const worktreePaths = new Map<string, string>();
  let currentPath: string | null = null;
  let currentBranch: string | null = null;
  let currentPrunable = false;

  const flush = () => {
    if (currentPath !== null && currentBranch !== null && !currentPrunable) {
      worktreePaths.set(currentBranch, currentPath);
    }
    currentPath = null;
    currentBranch = null;
    currentPrunable = false;
  };

  for (const field of stdout.split("\0")) {
    if (field === "") {
      flush();
    } else if (field.startsWith("worktree ")) {
      currentPath = field.slice("worktree ".length);
    } else if (field.startsWith("branch refs/heads/")) {
      currentBranch = field.slice("branch refs/heads/".length);
    } else if (field === "prunable" || field.startsWith("prunable ")) {
      currentPrunable = true;
    }
  }
  flush();

  return worktreePaths;
}

function splitNullSeparatedPaths(input: string, truncated: boolean): string[] {
  const parts = input.split("\0");
  if (parts.length === 0) return [];

  if (truncated && parts[parts.length - 1]?.length) {
    parts.pop();
  }

  return parts.filter((value) => value.length > 0);
}

export function splitNullSeparatedGitStdoutPaths(
  result: Pick<GitVcsDriver.ExecuteGitResult, "stdout" | "stdoutTruncated">,
): string[] {
  return splitNullSeparatedPaths(result.stdout, result.stdoutTruncated);
}

export function sanitizeRemoteName(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized.length > 0 ? sanitized : "fork";
}

export function parseRemoteFetchUrls(stdout: string): Map<string, string> {
  const remotes = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(trimmed);
    if (!match) continue;
    const [, remoteName = "", remoteUrl = "", direction = ""] = match;
    if (direction !== "fetch" || remoteName.length === 0 || remoteUrl.length === 0) {
      continue;
    }
    remotes.set(remoteName, remoteUrl);
  }
  return remotes;
}

export function parseUpstreamRefWithRemoteNames(
  upstreamRef: string,
  remoteNames: ReadonlyArray<string>,
): { upstreamRef: string; remoteName: string; branchName: string } | null {
  const parsed = parseRemoteRefWithRemoteNames(upstreamRef, remoteNames);
  if (!parsed) {
    return null;
  }

  return {
    upstreamRef,
    remoteName: parsed.remoteName,
    branchName: parsed.branchName,
  };
}

export function parseUpstreamRefByFirstSeparator(
  upstreamRef: string,
): { upstreamRef: string; remoteName: string; branchName: string } | null {
  const separatorIndex = upstreamRef.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === upstreamRef.length - 1) {
    return null;
  }

  const remoteName = upstreamRef.slice(0, separatorIndex).trim();
  const branchName = upstreamRef.slice(separatorIndex + 1).trim();
  if (remoteName.length === 0 || branchName.length === 0) {
    return null;
  }

  return {
    upstreamRef,
    remoteName,
    branchName,
  };
}

// Lists the branches at HEAD's commit, so the checked-out branch is among them and %(HEAD)
// marks it. NUL separates the fields because no ref or remote name can contain one.
export const CURRENT_BRANCH_TRACKING_ARGS = [
  "for-each-ref",
  "--points-at=HEAD",
  "--format=%(HEAD)%00%(refname:short)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:track,nobracket)",
  "refs/heads",
] as const;

export interface UpstreamDivergence {
  readonly upstreamRef: string;
  readonly aheadCount: number;
  readonly behindCount: number;
}

export interface CurrentBranchTracking {
  /** Null when HEAD is detached. */
  readonly branch: string | null;
  /** Null without an upstream, or when its remote-tracking ref is gone. */
  readonly upstream:
    | (UpstreamDivergence & {
        /** The branch's configured remote: `.` when it tracks a local branch. */
        readonly remoteName: string;
      })
    | null;
}

function parseTrackCounts(track: string): { aheadCount: number; behindCount: number } | null {
  if (track.length === 0) return { aheadCount: 0, behindCount: 0 };
  const match = /^(?:ahead (\d+)(?:, behind (\d+))?|behind (\d+))$/.exec(track);
  if (!match) return null;
  return {
    aheadCount: Number(match[1] ?? "0"),
    behindCount: Number(match[2] ?? match[3] ?? "0"),
  };
}

/**
 * Reads `CURRENT_BRANCH_TRACKING_ARGS` output the way the step-by-step reads see the same
 * repository. Null when the output is not that shape, so the caller falls back to them.
 */
export function parseCurrentBranchTracking(stdout: string): CurrentBranchTracking | null {
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("*")) continue;
    const fields = line.split("\0");
    if (fields.length !== 5) return null;
    const [, branch = "", upstreamRef = "", remoteName = "", track = ""] = fields;
    if (branch.length === 0) return null;
    // `@{upstream}` fails for a gone upstream, and the step-by-step read only keeps an
    // upstream it can split into remote and branch, so either reads as none.
    if (
      upstreamRef.length === 0 ||
      track === "gone" ||
      parseUpstreamRefByFirstSeparator(upstreamRef) === null
    ) {
      return { branch, upstream: null };
    }
    const counts = parseTrackCounts(track);
    if (counts === null || remoteName.length === 0) return null;
    return { branch, upstream: { upstreamRef, remoteName, ...counts } };
  }
  return { branch: null, upstream: null };
}

export function parseTrackingBranchByUpstreamRef(
  stdout: string,
  upstreamRef: string,
): string | null {
  for (const line of stdout.split("\n")) {
    const trimmedLine = line.trim();
    if (trimmedLine.length === 0) {
      continue;
    }
    const [branchNameRaw, upstreamBranchRaw = ""] = trimmedLine.split("\t");
    const branchName = branchNameRaw?.trim() ?? "";
    const candidateUpstreamRef = upstreamBranchRaw.trim();
    if (branchName.length === 0 || candidateUpstreamRef.length === 0) {
      continue;
    }
    if (candidateUpstreamRef === upstreamRef) {
      return branchName;
    }
  }

  return null;
}

export function deriveLocalBranchNameFromRemoteRef(branchName: string): string | null {
  const separatorIndex = branchName.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === branchName.length - 1) {
    return null;
  }
  const localBranch = branchName.slice(separatorIndex + 1).trim();
  return localBranch.length > 0 ? localBranch : null;
}

export function gitCommandContext(
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
) {
  return {
    operation: input.operation,
    command: "git",
    cwd: input.cwd,
    argumentCount: input.args.length,
  } as const;
}

function isUnsafeGitRef(value: string): boolean {
  if (value.startsWith("-") || value.includes("..") || value.includes("@{")) {
    return true;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f || code === 0x5c || /\s/.test(value[index]!)) {
      return true;
    }
  }
  return false;
}

/**
 * Defense-in-depth validation for Git ref/remote arguments before passing them
 * to `git`, rejecting option-injection prefixes (`-`), range syntax (`..`),
 * reflog syntax (`@{`), backslashes, whitespace, and control characters.
 */
export function assertSafeGitRef(
  operation: string,
  cwd: string,
  value: string,
  label: string,
): Effect.Effect<string, GitCommandError> {
  const trimmed = value.trim();
  if (trimmed.length === 0 || isUnsafeGitRef(trimmed)) {
    return Effect.fail(
      new GitCommandError({
        ...gitCommandContext({ operation, cwd, args: [] }),
        detail: `Invalid Git ${label}: must not be empty, start with '-', or contain whitespace, control characters, '\\', '..', or '@{'.`,
      }),
    );
  }
  return Effect.succeed(trimmed);
}

/**
 * Validates a Git remote URL or config key operand before passing it to `git`,
 * rejecting empty strings, leading `-` flags, whitespace, and control chars.
 */
export function assertSafeGitCliOperand(
  operation: string,
  cwd: string,
  value: string,
  label: string,
): Effect.Effect<string, GitCommandError> {
  const trimmed = value.trim();
  let invalid = trimmed.length === 0 || trimmed.startsWith("-");
  if (!invalid) {
    for (let index = 0; index < trimmed.length; index += 1) {
      const code = trimmed.charCodeAt(index);
      if (code <= 0x1f || code === 0x7f || /\s/.test(trimmed[index]!)) {
        invalid = true;
        break;
      }
    }
  }
  if (invalid) {
    return Effect.fail(
      new GitCommandError({
        ...gitCommandContext({ operation, cwd, args: [] }),
        detail: `Invalid Git ${label}: must not be empty, start with '-', or contain whitespace or control characters.`,
      }),
    );
  }
  return Effect.succeed(trimmed);
}

export function parseDefaultBranchFromRemoteHeadRef(
  value: string,
  remoteName: string,
): string | null {
  const trimmed = value.trim();
  const prefix = `refs/remotes/${remoteName}/`;
  if (!trimmed.startsWith(prefix)) {
    return null;
  }
  const refName = trimmed.slice(prefix.length).trim();
  return refName.length > 0 ? refName : null;
}

export function isMissingGitCwdError(error: GitCommandError): boolean {
  if (!(error.cause instanceof PlatformError.PlatformError)) {
    return false;
  }

  const reason = error.cause.reason;
  if (reason._tag === "NotFound") {
    return reason.pathOrDescriptor === error.cwd;
  }

  return (
    reason._tag === "BadResource" &&
    reason.pathOrDescriptor === error.cwd &&
    typeof reason.cause === "object" &&
    reason.cause !== null &&
    "code" in reason.cause &&
    reason.cause.code === "ENOTDIR"
  );
}

export function isNonRepositoryGitStderr(stderr: string): boolean {
  return stderr.toLowerCase().includes("not a git repository");
}

export function isUnbornHeadStderr(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return (
    normalized.includes("bad revision 'head'") ||
    (normalized.includes("unknown revision") && normalized.includes("path not in the working tree"))
  );
}
