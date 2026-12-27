// @effect-diagnostics nodeBuiltinImport:off - Release snapshots use an isolated temporary Git index.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  NonNegativeInt,
  type VibeItemId,
  type VibeKeptWorktreeDetail,
  type VibeKeptWorktreeReason,
  type VibeKnownKeptWorktreeCause,
  type VibeReleaseChangedFile,
  type VibeReleaseCommit,
  type VibeReleaseFileStatus,
  type VibeReleaseMergeStatus,
  type VibeReviewerEditDiff,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { normalizeVibePathForCompare, sameVibeWorkspacePath } from "@t3tools/shared/vibe";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import {
  openVibeRefTransaction,
  type VibeRefTransaction,
  type VibeRefUpdateError,
} from "./vibeRefTransaction.ts";
import {
  findAllSensitiveFilesInFolder,
  findSensitiveFilesInDirectory,
  findSensitiveWorktreePaths,
  reviewWorktreeCaches,
} from "./vibeWorktreeCaches.ts";
import { VIBE_SCRATCH_DIR } from "./scratchPolicy.ts";
import { isDocsScreenshotPath } from "./docsScreenshots.ts";
import { isCheckoutOutOfSpace } from "./vibeStorage.ts";
import { linkReadOnlyNodeModulesAsync } from "./verification/runner.ts";
import type { VibeCheckoutSnapshot } from "../persistence/Services/VibeStore.ts";
import {
  redactGitOutputLine,
  redactHomePath,
  sanitizeGitOutput,
} from "../vcs/gitDriver/failureDetail.ts";
import { isWorktreeLinksError, withWorktreeLinksDetached } from "../vcs/worktreeLinks.ts";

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
      readonly stdin?: string;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
      readonly env?: NodeJS.ProcessEnv;
      readonly allowTruncation?: boolean;
      readonly consumeStdout?: (chunk: Uint8Array) => void;
    },
  ) => Effect.Effect<GitRunResult, VibeGitError>;
  /** Creates a worktree on a new branch from `baseBranch` and returns its path. */
  readonly createWorktree: (input: {
    readonly cwd: string;
    readonly startCommit?: string;
    readonly baseBranch: string;
    readonly branch: string;
    readonly path?: string;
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
  | {
      readonly kind: "folder";
      readonly reason: string;
      readonly repositoryRoot?: string;
      readonly bootstrap?: "missing" | "unborn";
      readonly setupBlocked?: boolean;
    };

export type VibeLandResult =
  | {
      readonly kind: "landed";
      readonly commit: string;
      readonly note: string | null;
      readonly noChanges?: boolean;
      /** Target commit this landing moved from, so callers can read what it changed. */
      readonly previousCommit?: string;
    }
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
    const existingCommit = firstLine(existing.stdout);
    if (existing.exitCode === 0) {
      return {
        ok: true as const,
        created: false,
        commit: existingCommit.length > 0 ? existingCommit : null,
      };
    }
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
    return { ok: true as const, created: true, commit: null as string | null };
  });

const PREVIEW_DIFF_MAX_CHARS = 120_000;
const PREVIEW_MAX_COMMITS = 50;
const DETAIL_MAX_CHARS = 360;
const MAX_LAND_FAST_FORWARD_ATTEMPTS = 3;

const firstLine = (text: string) => text.trim().split(/\r?\n/u)[0]?.trim() ?? "";
/** One line of git's own words for a note: escapes stripped, secrets and the home folder redacted. */
export const brief = (result: GitRunResult) => {
  const raw = sanitizeGitOutput(result.stderr.trim() || result.stdout.trim());
  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const meaningful = lines.filter((line) => !/^hint:/iu.test(line));
  const homeDir = NodeOS.homedir();
  const text = (meaningful.length > 0 ? meaningful : lines)
    .map((line) => redactGitOutputLine(line, homeDir))
    .join(" ")
    .replace(/\s+/gu, " ");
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

/** Whether `worktreePath` matches the derived managed path under any configured worktrees root. */
export function isManagedVibeWorktreePath(input: {
  readonly root: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly worktreesDirs: ReadonlyArray<string>;
}): boolean {
  return input.worktreesDirs.some((worktreesDir) =>
    sameVibeWorkspacePath(
      input.worktreePath,
      expectedVibeWorktreePath({
        root: input.root,
        worktreesDir,
        branch: input.branch,
      }),
    ),
  );
}

/**
 * An item's review worktree path next to its Builder's worktree, e.g.
 * `<worktreesDir>/<repo>/vibe-review-<id8>`. Use it to find checkouts and name new
 * ones. Which folder a new one goes in follows the Builder's destination rules
 * (see `vibeReviewWorktreePathIn`).
 */
export function vibeReviewWorktreePath(itemWorktreePath: string, itemId: string): string | null {
  const suffix = vibeItemIdSuffix(itemId) || "item";
  const candidate = NodePath.resolve(NodePath.dirname(itemWorktreePath), `vibe-review-${suffix}`);
  return sameVibeWorkspacePath(candidate, itemWorktreePath) ? null : candidate;
}

/** The review worktree's path when it is created in `worktreesDir` instead of at `beside`. */
export const vibeReviewWorktreePathIn = (worktreesDir: string, beside: string) =>
  NodePath.resolve(
    worktreesDir,
    NodePath.basename(NodePath.dirname(beside)),
    NodePath.basename(beside),
  );

/**
 * Every place an item's disposable review worktree may be: next to its Builder's
 * worktree first, then the same spot in each worktree folder. A project can
 * change its folder, and a full drive can send a review to another one.
 */
export function vibeReviewWorktreeCandidates(
  item: { readonly itemId: string; readonly worktreePath: string },
  worktreesDirs: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const beside = vibeReviewWorktreePath(item.worktreePath, item.itemId);
  if (beside === null) return [];
  const candidates = [beside];
  for (const worktreesDir of worktreesDirs) {
    const candidate = vibeReviewWorktreePathIn(worktreesDir, beside);
    if (!candidates.some((known) => sameVibeWorkspacePath(known, candidate)))
      candidates.push(candidate);
  }
  return candidates;
}

// A full checkout of a large game or media repository (tens of GiB of tracked
// assets) takes minutes; the old 60-120 s limits killed `git worktree add`
// mid-write on every attempt, leaving an `initializing`-locked registration
// behind each time and never producing a usable review checkout. It has to end
// well inside the scheduler's 12-minute step, or the cleanup after it is cut off.
export const REVIEW_WORKTREE_ADD_TIMEOUT_MS = 10 * 60_000;
export const REVIEW_WORKTREE_REFRESH_TIMEOUT_MS = 10 * 60_000;

/** One `git worktree list --porcelain -z` registration with its lock state. */
export interface WorktreeRegistration {
  readonly path: string;
  /** `refs/heads/<branch>` checked out there, or null when detached or bare. */
  readonly ref: string | null;
  readonly lockReason: string | null;
  readonly prunable: boolean;
  readonly isMain: boolean;
}

/** Parses `git worktree list --porcelain -z` including lock and prune state. */
export function parseWorktreeRegistrations(stdout: string): ReadonlyArray<WorktreeRegistration> {
  const entries: Array<WorktreeRegistration> = [];
  for (const block of stdout.split("\0\0")) {
    const fields = block.split("\0");
    const first = fields[0];
    if (!first || !first.startsWith("worktree ")) continue;
    let lockReason: string | null = null;
    let prunable = false;
    let ref: string | null = null;
    for (const field of fields.slice(1)) {
      if (field.startsWith("branch ")) ref = field.slice("branch ".length);
      else if (field === "locked") lockReason = "";
      else if (field.startsWith("locked ")) lockReason = field.slice("locked ".length);
      else if (field === "prunable" || field.startsWith("prunable ")) prunable = true;
    }
    entries.push({
      path: first.slice("worktree ".length),
      ref,
      lockReason,
      prunable,
      isMain: entries.length === 0,
    });
  }
  return entries;
}

const listWorktreeRegistrations = (git: VibeGitRunner, repositoryRoot: string) =>
  git
    .run(repositoryRoot, ["worktree", "list", "--porcelain", "-z"], {
      timeoutMs: 30_000,
      maxOutputBytes: 4 * 1024 ** 2,
    })
    .pipe(
      Effect.map((listing) =>
        listing.exitCode === 0 && !listing.stdoutTruncated
          ? parseWorktreeRegistrations(listing.stdout)
          : null,
      ),
      Effect.orElseSucceed(() => null),
    );

type WorktreeRemoveResult = GitRunResult & {
  /** Git never ran: a folder link leading out of the worktree could not be detached. */
  readonly keptForLink?: true;
};

/**
 * Every `git worktree remove` goes through here, so that on Windows Git never
 * enters a junction and empties the folder behind it. A link that cannot be
 * detached reads as a failed removal with the reason in `stderr`.
 */
const removeWithoutLinks = <E, R>(
  worktreePath: string,
  remove: Effect.Effect<GitRunResult, E, R>,
): Effect.Effect<WorktreeRemoveResult, E, R> =>
  withWorktreeLinksDetached(worktreePath, remove).pipe(
    Effect.catchIf(isWorktreeLinksError, ({ detail }) =>
      Effect.succeed({ exitCode: 1, stdout: "", stderr: detail, keptForLink: true as const }),
    ),
  );

/**
 * Deregisters one worktree and removes its folder if it is still there. The
 * doubled `--force` accepts a locked entry, so callers check the lock first.
 * Unlike `git worktree prune`, this never touches another registration, such as
 * one on a drive that is only unplugged.
 */
const removeWorktreeRegistration = (
  git: VibeGitRunner,
  repositoryRoot: string,
  worktreePath: string,
  timeoutMs: number,
): Effect.Effect<WorktreeRemoveResult> =>
  removeWithoutLinks(
    worktreePath,
    git.run(repositoryRoot, ["worktree", "remove", "--force", "--force", "--", worktreePath], {
      timeoutMs,
    }),
  ).pipe(
    Effect.tap((result) =>
      result.keptForLink
        ? Effect.logWarning("vibe.worktree.kept_for_folder_link", {
            worktreePath,
            detail: result.stderr,
          })
        : Effect.void,
    ),
    Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })),
  );

/**
 * Removes Git worktree registrations that an interrupted `git worktree add`
 * left behind. Git locks a registration with the reason `initializing` while
 * the checkout is written and unlocks it on success, so a kill or crash
 * mid-add leaves the lock forever, and `git worktree prune`, `worktree
 * remove --force` (single), and automatic cleanup all skip locked entries.
 * Only registrations whose checkout path `ownedPath` accepts (disposable
 * review worktrees and verification sandboxes) and whose checkout is missing
 * or untouched for `minAgeMs` are removed.
 */
export const pruneStaleVibeWorktreeRegistrations = Effect.fn("pruneStaleVibeWorktreeRegistrations")(
  function* (
    git: VibeGitRunner,
    input: {
      readonly repositoryRoot: string;
      readonly ownedPath: (worktreePath: string) => Effect.Effect<boolean>;
      /** Minimum stillness of an existing checkout before it counts as abandoned. */
      readonly minAgeMs?: number;
      /** Leave every checkout that still has a folder alone, however old it is. */
      readonly onlyMissing?: boolean;
    },
  ) {
    const minAgeMs = input.minAgeMs ?? 60 * 60_000;
    const pruned: Array<string> = [];
    const registrations = yield* listWorktreeRegistrations(git, input.repositoryRoot);
    if (registrations === null) return pruned;
    const now = yield* Clock.currentTimeMillis;
    for (const entry of registrations) {
      // `initializing` is the reason Git itself writes during `worktree add`; a
      // registration the user locked on purpose carries their own reason (or an
      // empty one) and is never touched.
      if (entry.isMain || entry.lockReason !== "initializing") continue;
      if (!(yield* input.ownedPath(entry.path))) continue;
      // A folder that cannot be read is not known to be missing.
      const modifiedMs = yield* Effect.tryPromise(() =>
        NodeFSP.lstat(entry.path).then(
          (stat) => stat.mtimeMs,
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return null;
            throw error;
          },
        ),
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (modifiedMs === undefined) continue;
      if (
        modifiedMs !== null &&
        (input.onlyMissing || (minAgeMs > 0 && now - modifiedMs < minAgeMs))
      )
        continue;
      const removed = yield* removeWorktreeRegistration(
        git,
        input.repositoryRoot,
        entry.path,
        120_000,
      );
      if (removed.exitCode === 0) pruned.push(entry.path);
    }
    return pruned;
  },
);

/** The registration Git holds for `worktreePath`, comparing canonical paths as Git prints them. */
const findWorktreeRegistration = Effect.fn("findWorktreeRegistration")(function* (
  registrations: ReadonlyArray<WorktreeRegistration>,
  worktreePath: string,
) {
  const target = yield* canonicalizeMaybeMissingPath(worktreePath);
  let found: WorktreeRegistration | null = null;
  for (const entry of registrations) {
    if (
      NodePath.basename(entry.path) === NodePath.basename(worktreePath) &&
      (yield* canonicalizeMaybeMissingPath(entry.path)) === target
    )
      found = entry;
  }
  return found;
});

/**
 * Whether the `git worktree add` that made this checkout never finished. Its
 * `HEAD` can already name the right commit while most files are missing.
 */
export const isUnfinishedWorktree = Effect.fn("isUnfinishedWorktree")(function* (
  git: VibeGitRunner,
  input: { readonly repositoryRoot: string; readonly worktreePath: string },
) {
  const registrations = yield* listWorktreeRegistrations(git, input.repositoryRoot);
  if (registrations === null) return false;
  const registration = yield* findWorktreeRegistration(registrations, input.worktreePath);
  return registration?.lockReason === "initializing";
});

/**
 * Removes a disposable `vibe-review-*` worktree and its registration. One the
 * owner locked with `git worktree lock` stays, and so does everything when Git
 * cannot say whether it is locked. Returns why the folder could not be removed,
 * or `null` when it is gone or was left to the owner.
 */
export const removeVibeReviewWorktree = (
  git: VibeGitRunner,
  input: {
    readonly repositoryRoot: string;
    readonly worktreePath: string;
  },
) =>
  Effect.gen(function* () {
    const { repositoryRoot, worktreePath } = input;
    if (!NodePath.basename(worktreePath).startsWith("vibe-review-")) return null;
    const registrations = yield* listWorktreeRegistrations(git, repositoryRoot);
    if (registrations === null)
      return (yield* pathExistsOnDisk(worktreePath))
        ? "Git could not list this repository's worktrees, so the review checkout was left in place."
        : null;
    const registration = yield* findWorktreeRegistration(registrations, worktreePath);
    // An interrupted `git worktree add` leaves its own `initializing` lock behind.
    if (registration?.lockReason != null && registration.lockReason !== "initializing") return null;
    const deregister = removeWorktreeRegistration(git, repositoryRoot, worktreePath, 60_000);
    const removed = registration === null ? null : yield* deregister;
    if (removed?.keptForLink) return removed.stderr;
    yield* Effect.tryPromise(() =>
      // Retries ride out antivirus or an editor briefly holding a file on Windows.
      NodeFSP.rm(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 }),
    ).pipe(Effect.ignore);
    // Git refuses a checkout with a damaged `.git` file, but not a missing one.
    if (removed !== null && removed.exitCode !== 0) yield* deregister;
    return (yield* pathExistsOnDisk(worktreePath))
      ? "The review checkout could not be deleted. A program may still be using files in it."
      : null;
  });

export const ensureWorktreeParent = (worktreePath: string) =>
  Effect.tryPromise(() => NodeFSP.mkdir(NodePath.dirname(worktreePath), { recursive: true }));

interface ReviewWorktreeInput {
  readonly repositoryRoot: string;
  readonly worktreePath: string;
  readonly commit: string;
  readonly linkNodeModulesFrom?: string | null;
}

const linkReviewDependencies = (input: ReviewWorktreeInput) => {
  const from = input.linkNodeModulesFrom;
  return from
    ? Effect.tryPromise(() => linkReadOnlyNodeModulesAsync(from, input.worktreePath)).pipe(
        Effect.ignore,
      )
    : Effect.void;
};

/**
 * Moves an existing review worktree to `commit` instead of checking everything
 * out again. False when there is none at this path or it could not be moved.
 */
export const refreshVibeReviewWorktree = Effect.fn("refreshVibeReviewWorktree")(function* (
  git: VibeGitRunner,
  input: ReviewWorktreeInput,
) {
  if (
    !NodePath.basename(input.worktreePath).startsWith("vibe-review-") ||
    !(yield* pathExistsOnDisk(input.worktreePath)) ||
    !(yield* isVibeWorktreeOfRepository(git, input.repositoryRoot, input.worktreePath).pipe(
      Effect.orElseSucceed(() => false),
    ))
  )
    return false;
  const windows = (yield* HostProcessPlatform) === "win32";
  const steps = [
    ["checkout", "--detach", "--force", input.commit],
    // Without `-x`: removes untracked reviewer scratch but keeps the ignored,
    // linked `node_modules`. On Windows those links are junctions, which Git
    // must not enter even in a repository that does not ignore the folder.
    ["clean", "-fd", ...(windows ? ["-e", "node_modules"] : [])],
  ];
  for (const args of steps) {
    const done = yield* git
      .run(input.worktreePath, args, { timeoutMs: REVIEW_WORKTREE_REFRESH_TIMEOUT_MS })
      .pipe(
        Effect.map((result) => result.exitCode === 0),
        Effect.orElseSucceed(() => false),
      );
    if (!done) return false;
  }
  yield* linkReviewDependencies(input);
  return true;
});

/** What Git says when a registration is left over from a checkout whose folder is gone. */
const STALE_WORKTREE_REGISTRATION = /\bis a missing but (?:locked|already registered) worktree\b/iu;

/**
 * Creates (or refreshes in-place) a detached disposable review worktree at
 * `commit` so the Reviewer can run unrestricted commands, builds, and tests
 * without touching the Builder's worktree. A failed checkout is removed again;
 * `outOfSpace` says that it failed because a drive filled up.
 */
export const prepareVibeReviewWorktree = (git: VibeGitRunner, input: ReviewWorktreeInput) =>
  Effect.gen(function* () {
    const failed = (detail: string, outOfSpace = false) => ({
      ok: false as const,
      detail,
      outOfSpace,
    });
    if (!NodePath.basename(input.worktreePath).startsWith("vibe-review-")) {
      return failed("Refused non-review worktree path.");
    }
    if (yield* pathExistsOnDisk(input.worktreePath)) {
      if (yield* refreshVibeReviewWorktree(git, input))
        return { ok: true as const, worktreePath: input.worktreePath };
      const kept = yield* removeVibeReviewWorktree(git, input);
      if (kept !== null) return failed(kept);
    }

    const mkdir = yield* ensureWorktreeParent(input.worktreePath).pipe(Effect.result);
    if (mkdir._tag === "Failure") {
      const reason = String(mkdir.failure.cause ?? mkdir.failure);
      return failed(
        `Could not create review worktree parent directory: ${reason}`,
        isCheckoutOutOfSpace(reason),
      );
    }
    const add = Effect.suspend(() =>
      git.run(
        input.repositoryRoot,
        ["worktree", "add", "--detach", "--force", input.worktreePath, input.commit],
        // The output is matched below, so Git must not translate it.
        { timeoutMs: REVIEW_WORKTREE_ADD_TIMEOUT_MS, env: { LC_ALL: "C" } },
      ),
    ).pipe(
      Effect.map((result) =>
        result.exitCode === 0 ? null : { output: result.stderr, detail: brief(result) },
      ),
      Effect.catch((error) => Effect.succeed({ output: error.detail, detail: String(error) })),
    );
    let failure = yield* add;
    if (failure !== null) {
      yield* removeVibeReviewWorktree(git, input);
      // Only a leftover registration, which is gone now, makes a second try worth it.
      if (STALE_WORKTREE_REGISTRATION.test(failure.output)) {
        failure = yield* add;
        if (failure !== null) yield* removeVibeReviewWorktree(git, input);
      }
    }
    if (failure === null) {
      yield* linkReviewDependencies(input);
      return { ok: true as const, worktreePath: input.worktreePath };
    }
    return failed(
      `Could not create disposable review worktree: ${failure.detail}`,
      isCheckoutOutOfSpace(failure.output),
    );
  });

/** Decides whether a project folder can give each item its own worktree. */
export const detectVibeWorkspace = (git: VibeGitRunner, root: string) =>
  Effect.gen(function* () {
    const inside = yield* git.run(root, ["rev-parse", "--is-inside-work-tree"], {
      env: { LC_ALL: "C" },
    });
    if (inside.exitCode !== 0 || firstLine(inside.stdout) !== "true") {
      return {
        kind: "folder",
        reason: "That directory is not inside a Git work tree.",
        // A failed probe can also mean unsafe ownership, inaccessible metadata or a bare repo.
        ...(inside.exitCode === 128 && /^fatal: not a git repository(?: |:)/u.test(inside.stderr)
          ? { bootstrap: "missing" as const }
          : {}),
      } satisfies VibeWorkspaceDetection;
    }
    const [top, head, branch] = yield* Effect.all(
      [
        git.run(root, ["rev-parse", "--show-toplevel"]),
        git.run(root, ["rev-parse", "--verify", "--quiet", "HEAD"]),
        git.run(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
      ],
      { concurrency: "unbounded" },
    );
    const repositoryRoot = top.stdout.replace(/\r?\n$/u, "");
    if (top.exitCode !== 0 || repositoryRoot.length === 0) {
      return {
        kind: "folder",
        reason: "Could not find the top of the git repository.",
      } satisfies VibeWorkspaceDetection;
    }
    if (head.exitCode !== 0) {
      return {
        kind: "folder",
        repositoryRoot,
        reason: "The repository has no commits yet, so there is nothing to branch from.",
        ...(head.exitCode === 1 && branch.exitCode === 0 && firstLine(branch.stdout)
          ? { bootstrap: "unborn" as const }
          : {}),
      } satisfies VibeWorkspaceDetection;
    }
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

export const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

async function copyGitIndexPreservingTimestamps(source: string, destination: string) {
  const stat = await NodeFSP.stat(source);
  await NodeFSP.copyFile(source, destination, NodeFSP.constants.COPYFILE_FICLONE);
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

const BINARY_ARCHIVE_BASENAME =
  /^.+?\.(?:tar|tgz|tbz2?|txz|tzst|tlz|zip|zipx|7z|rar|gz|bz2|xz|zst|lz|lz4|lzma|cpio|cab|dmg|iso)$/iu;

const HASH_OBJECT_BATCH_SIZE = 64;

/** True when a repo-relative path names a binary archive file (such as `.tar`, `.zip`, `.tgz`). */
export function isBinaryArchivePath(relativePath: string): boolean {
  if (relativePath.length === 0 || relativePath.endsWith("/")) return false;
  const normalized = relativePath.replace(/\\/gu, "/");
  const slash = normalized.lastIndexOf("/");
  const base = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  return BINARY_ARCHIVE_BASENAME.test(base);
}

export function formatUntrackedVibeArchiveDetail(paths: ReadonlyArray<string>): string {
  const plural = paths.length !== 1;
  const noun = plural ? "untracked binary archives" : "an untracked binary archive";
  const pronoun = plural ? "them" : "it";
  const prefix = `Refused to auto-commit ${noun} outside ${VIBE_SCRATCH_DIR} (`;
  const suffix = `). Archives can embed local account names and bypass public-safety checks. Delete ${pronoun}, move scratch archives under ${VIBE_SCRATCH_DIR} or the OS temp dir, or commit ${pronoun} deliberately, then retry.`;
  const list = formatBoundedFileList(paths, 260);
  return `${prefix}${list}${suffix}`;
}

/**
 * Adds `.solla-cache/` to the repository's `info/exclude`, so status, snapshots
 * and leftover commits treat agent scratch as ignored even when the project's
 * `.gitignore` lacks it. Scratch can hold archives whose headers carry local
 * account names, and a commit keeps them in history. Never fails: without the
 * rule Vibe behaves as it did before, so a write error is only logged.
 */
const SCRATCH_EXCLUDE_CACHE_MAX = 256;
const verifiedScratchExcludeCache = new Map<
  string,
  {
    readonly excludePath: string;
    readonly mtimeMs: number;
    readonly size: number;
    readonly ino: number;
  }
>();

export const ensureVibeScratchExcluded = (git: VibeGitRunner, worktree: string) =>
  Effect.gen(function* () {
    const cached = verifiedScratchExcludeCache.get(worktree);
    if (cached) {
      const unchanged = yield* Effect.tryPromise(async () => {
        const stat = await NodeFSP.stat(cached.excludePath);
        return (
          stat.isFile() &&
          stat.mtimeMs === cached.mtimeMs &&
          stat.size === cached.size &&
          stat.ino === cached.ino
        );
      }).pipe(Effect.orElseSucceed(() => false));
      if (unchanged) return;
      verifiedScratchExcludeCache.delete(worktree);
    }
    const located = yield* git.run(worktree, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "info/exclude",
    ]);
    const excludePath = firstLine(located.stdout);
    if (located.exitCode !== 0 || !NodePath.isAbsolute(excludePath)) {
      return yield* new VibeGitError({
        operation: "Locate Git exclude file",
        detail: brief(located),
      });
    }
    yield* Effect.tryPromise({
      try: async () => {
        const current = await NodeFSP.readFile(excludePath, "utf8").catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
          throw error;
        });
        if (!current.split(/\r?\n/u).some((line) => line.trim() === VIBE_SCRATCH_DIR)) {
          await NodeFSP.mkdir(NodePath.dirname(excludePath), { recursive: true });
          const separator = current.length === 0 || current.endsWith("\n") ? "" : "\n";
          await NodeFSP.appendFile(
            excludePath,
            `${separator}# Solla Vibe: agent scratch output is never committed.\n${VIBE_SCRATCH_DIR}\n`,
          );
        }
        const stat = await NodeFSP.stat(excludePath);
        if (stat.isFile()) {
          verifiedScratchExcludeCache.delete(worktree);
          verifiedScratchExcludeCache.set(worktree, {
            excludePath,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            ino: stat.ino,
          });
          while (verifiedScratchExcludeCache.size > SCRATCH_EXCLUDE_CACHE_MAX) {
            const oldest = verifiedScratchExcludeCache.keys().next().value;
            if (oldest === undefined) break;
            verifiedScratchExcludeCache.delete(oldest);
          }
        }
      },
      catch: (error) =>
        new VibeGitError({ operation: "Update Git exclude file", detail: String(error) }),
    });
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not exclude Vibe scratch output", {
        worktree,
        detail: error.detail,
      }),
    ),
  );

const streamNullDelimitedMatchingPaths = Effect.fn("vibeGit.streamNullDelimitedMatchingPaths")(
  function* (
    git: VibeGitRunner,
    worktreeRoot: string,
    args: ReadonlyArray<string>,
    operation: string,
    truncatedDetail: string,
    predicate: (relativePath: string) => boolean,
  ): Effect.fn.Return<ReadonlyArray<string>, VibeGitError> {
    const matches: Array<string> = [];
    let consumed = false;
    let pending: Array<Uint8Array> = [];
    const pushEntry = (bytes: Buffer) => {
      if (bytes.length === 0) return;
      const entry = bytes.toString("utf8");
      if (predicate(entry)) {
        matches.push(entry);
      }
    };
    const consumeStdout = (chunk: Uint8Array) => {
      consumed = true;
      let start = 0;
      for (let index = 0; index < chunk.length; index += 1) {
        if (chunk[index] !== 0) continue;
        if (pending.length > 0) {
          pending.push(chunk.subarray(start, index));
          pushEntry(Buffer.concat(pending));
          pending = [];
        } else {
          pushEntry(Buffer.from(chunk.buffer, chunk.byteOffset + start, index - start));
        }
        start = index + 1;
      }
      if (start < chunk.length) {
        pending.push(Buffer.from(chunk.subarray(start)));
      }
    };
    const result = yield* git.run(worktreeRoot, args, {
      env: { GIT_OPTIONAL_LOCKS: "0" },
      consumeStdout,
    });
    if (result.exitCode !== 0) {
      return yield* new VibeGitError({ operation, detail: brief(result) });
    }
    if (result.stdoutTruncated) {
      return yield* new VibeGitError({ operation, detail: truncatedDetail });
    }
    if (consumed) {
      if (pending.length > 0) {
        pushEntry(Buffer.concat(pending));
        pending = [];
      }
    } else if (result.stdout.length > 0) {
      for (const entry of result.stdout.split("\0")) {
        if (predicate(entry)) {
          matches.push(entry);
        }
      }
    }
    return matches;
  },
);

const filterOutExactDeletedRenames = Effect.fn("vibeGit.filterOutExactDeletedRenames")(function* (
  git: VibeGitRunner,
  worktreeRoot: string,
  candidates: ReadonlyArray<string>,
  compareRef = "HEAD",
): Effect.fn.Return<ReadonlyArray<string>, VibeGitError> {
  if (candidates.length === 0) return [];
  const sortedCandidates = [...new Set(candidates)].toSorted();
  const deletedByPath = new Map<string, string>();
  const collectDeleted = (args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const diff = yield* git.run(worktreeRoot, args, { env: { GIT_OPTIONAL_LOCKS: "0" } });
      if (diff.exitCode !== 0 || diff.stdoutTruncated || diff.stdout.length === 0) return;
      const parts = diff.stdout.split("\0");
      for (let index = 0; index + 1 < parts.length; index += 2) {
        const meta = parts[index]?.trim() ?? "";
        const filePath = parts[index + 1] ?? "";
        if (!meta.startsWith(":") || filePath.length === 0) continue;
        const fields = meta.slice(1).split(" ");
        const oldMode = fields[0] ?? "";
        const oldOid = fields[2] ?? "";
        if (oldMode.startsWith("100") && objectId.test(oldOid)) {
          deletedByPath.set(filePath, oldOid);
        }
      }
    });
  yield* collectDeleted([
    "diff",
    "--no-renames",
    "--no-abbrev",
    "--no-ext-diff",
    "--raw",
    "--diff-filter=D",
    "-z",
    compareRef,
  ]);
  yield* collectDeleted([
    "diff",
    "--no-renames",
    "--no-abbrev",
    "--no-ext-diff",
    "--raw",
    "--diff-filter=D",
    "-z",
  ]);

  if (deletedByPath.size === 0) return sortedCandidates;

  const deletedOidCounts = new Map<string, number>();
  for (const oid of deletedByPath.values()) {
    deletedOidCounts.set(oid, (deletedOidCounts.get(oid) ?? 0) + 1);
  }

  const regularFiles: Array<string> = [];
  const candidateOids = new Map<string, string | null>();
  for (const candidate of sortedCandidates) {
    const isRegularFile = yield* Effect.tryPromise({
      try: async () => (await NodeFSP.lstat(NodePath.join(worktreeRoot, candidate))).isFile(),
      catch: () => false,
    }).pipe(Effect.orElseSucceed(() => false));
    if (isRegularFile) {
      regularFiles.push(candidate);
    } else {
      candidateOids.set(candidate, null);
    }
  }

  for (let offset = 0; offset < regularFiles.length; offset += HASH_OBJECT_BATCH_SIZE) {
    const batch = regularFiles.slice(offset, offset + HASH_OBJECT_BATCH_SIZE);
    const hashed = yield* git.run(worktreeRoot, ["hash-object", "--", ...batch], {
      env: { GIT_OPTIONAL_LOCKS: "0" },
    });
    const lines = hashed.stdout.trimEnd().split(/\r?\n/u);
    if (hashed.exitCode === 0 && !hashed.stdoutTruncated && lines.length === batch.length) {
      for (let index = 0; index < batch.length; index += 1) {
        const oid = lines[index]?.trim() ?? "";
        candidateOids.set(batch[index]!, objectId.test(oid) ? oid : null);
      }
      continue;
    }
    for (const file of batch) {
      const single = yield* git.run(worktreeRoot, ["hash-object", "--", file], {
        env: { GIT_OPTIONAL_LOCKS: "0" },
      });
      const oid = firstLine(single.stdout);
      candidateOids.set(file, single.exitCode === 0 && objectId.test(oid) ? oid : null);
    }
  }

  const blocked: Array<string> = [];
  for (const candidate of sortedCandidates) {
    const oid = candidateOids.get(candidate) ?? null;
    const remaining = oid !== null ? (deletedOidCounts.get(oid) ?? 0) : 0;
    if (oid !== null && remaining > 0) {
      deletedOidCounts.set(oid, remaining - 1);
      continue;
    }
    blocked.push(candidate);
  }
  return blocked;
});

/**
 * Returns repo-relative paths of new (untracked) binary archives outside
 * `.solla-cache/` that Vibe must not auto-commit. Tracked archives that are
 * modified, deleted, staged, or renamed (including unstaged exact-content
 * renames of a deleted tracked file) are allowed.
 */
export const findUntrackedVibeArchives = Effect.fn("vibeGit.findUntrackedVibeArchives")(function* (
  git: VibeGitRunner,
  worktree: string,
): Effect.fn.Return<ReadonlyArray<string>, VibeGitError> {
  const topLevel = yield* git.run(worktree, ["rev-parse", "--show-toplevel"], {
    env: { GIT_OPTIONAL_LOCKS: "0" },
  });
  const worktreeRoot = firstLine(topLevel.stdout);
  if (topLevel.exitCode !== 0 || topLevel.stdoutTruncated || !NodePath.isAbsolute(worktreeRoot)) {
    return yield* new VibeGitError({
      operation: "Locate worktree root",
      detail: topLevel.stdoutTruncated
        ? "Git worktree root path was truncated and could not be verified safely."
        : brief(topLevel),
    });
  }
  yield* ensureVibeScratchExcluded(git, worktreeRoot);
  const candidates = yield* streamNullDelimitedMatchingPaths(
    git,
    worktreeRoot,
    ["ls-files", "--others", "--exclude-standard", "-z"],
    "Check untracked files",
    "Git untracked file listing was truncated and could not be verified safely.",
    isBinaryArchivePath,
  );
  return yield* filterOutExactDeletedRenames(git, worktreeRoot, candidates, "HEAD");
});

/**
 * Returns repo-relative paths of newly added (committed since the merge-base
 * with `baseBranch`, staged, or untracked outside `.solla-cache/`) raster
 * screenshots inside repository docs directories. Pre-existing tracked docs
 * images that are untouched, modified in place, or renamed are not returned.
 */
export const findAddedVibeDocsScreenshots = Effect.fn("vibeGit.findAddedVibeDocsScreenshots")(
  function* (
    git: VibeGitRunner,
    input: {
      readonly worktree: string;
      readonly baseBranch?: string | null;
    },
  ): Effect.fn.Return<ReadonlyArray<string>, VibeGitError> {
    const topLevel = yield* git.run(input.worktree, ["rev-parse", "--show-toplevel"], {
      env: { GIT_OPTIONAL_LOCKS: "0" },
    });
    const worktreeRoot = firstLine(topLevel.stdout);
    if (topLevel.exitCode !== 0 || topLevel.stdoutTruncated || !NodePath.isAbsolute(worktreeRoot)) {
      return yield* new VibeGitError({
        operation: "Locate worktree root",
        detail: topLevel.stdoutTruncated
          ? "Git worktree root path was truncated and could not be verified safely."
          : brief(topLevel),
      });
    }
    yield* ensureVibeScratchExcluded(git, worktreeRoot);

    let compareRef = "HEAD";
    const trimmedBase = input.baseBranch?.trim() ?? "";
    if (trimmedBase.length > 0) {
      let mergeBase = yield* git.run(
        worktreeRoot,
        ["merge-base", `refs/heads/${trimmedBase}`, "HEAD"],
        { env: { GIT_OPTIONAL_LOCKS: "0" } },
      );
      if (mergeBase.exitCode !== 0) {
        mergeBase = yield* git.run(worktreeRoot, ["merge-base", trimmedBase, "HEAD"], {
          env: { GIT_OPTIONAL_LOCKS: "0" },
        });
      }
      const baseCommit = firstLine(mergeBase.stdout);
      if (mergeBase.exitCode === 0 && !mergeBase.stdoutTruncated && objectId.test(baseCommit)) {
        compareRef = baseCommit;
      }
    }

    const diffAdded = yield* streamNullDelimitedMatchingPaths(
      git,
      worktreeRoot,
      ["diff", "-M", "--name-only", "--diff-filter=A", "--no-ext-diff", "-z", compareRef],
      "Check added docs screenshots",
      "Git added file listing was truncated and could not be verified safely.",
      isDocsScreenshotPath,
    );
    const untrackedRaw = yield* streamNullDelimitedMatchingPaths(
      git,
      worktreeRoot,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      "Check untracked docs screenshots",
      "Git untracked file listing was truncated and could not be verified safely.",
      isDocsScreenshotPath,
    );
    const untrackedAdded = yield* filterOutExactDeletedRenames(
      git,
      worktreeRoot,
      untrackedRaw,
      compareRef,
    );
    return [...new Set([...diffAdded, ...untrackedAdded])].toSorted();
  },
);

const snapshotVibeCheckoutInScope = (
  git: VibeGitRunner,
  worktree: string,
  options?: { readonly persistObjects?: boolean },
): Effect.Effect<
  {
    readonly snapshot: VibeCheckoutSnapshot;
    readonly headTree?: string;
    readonly objectEnv?: NodeJS.ProcessEnv;
  },
  VibeGitError,
  Scope.Scope
> =>
  Effect.gen(function* () {
    yield* ensureVibeScratchExcluded(git, worktree);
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
      return { snapshot: { head, indexTree: headTree, worktreeTree: headTree }, headTree };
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

/** A branchless workspace can only be pinned to its own HEAD. */
export const resolveVibeDeployCommit = Effect.fn("resolveVibeDeployCommit")(function* (
  git: VibeGitRunner,
  root: string,
  branch: string | null,
) {
  if (branch !== null && (branch !== branch.trim() || !isValidVibeBranchName(branch))) return null;
  const ref = branch === null ? "HEAD" : `refs/heads/${branch}`;
  const result = yield* git.run(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    maxOutputBytes: 128,
  });
  const sha = result.stdout.replace(/\r?\n$/u, "");
  return result.exitCode === 0 && !result.stdoutTruncated && objectId.test(sha) ? sha : null;
});

/** Most commits `findContainedCommits` checks in one call; the rest count as not contained. */
export const CONTAINED_COMMITS_MAX = 64;
const CONTAINED_MAX_HISTORIES = 4;
const CONTAINED_MAX_ROWS = 20_000;
const CONTAINED_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const CONTAINED_COMMAND_TIMEOUT_MS = 10_000;
const CONTAINED_TOTAL_TIMEOUT_MS = 20_000;

/**
 * The commits from `log` whose content history `tip` also has. `log` holds one
 * `<commit> <tree> <parents…>` row per commit, parents first. Two commits have the same
 * content history when their trees match and so do their parents, in order, all the way
 * down. Messages, authors and dates are ignored; a parent outside `log` must be the very
 * same commit. A matching tree alone proves nothing: an undeployed revert has the tree of
 * an older deployed commit. Returns nothing when a row is malformed or there are too many.
 */
const matchContentHistory = (
  log: string,
  tip: string,
  commits: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const rows = log
    .split(/\r?\n/u)
    .filter((line) => line.length > 0)
    .map((line) => line.trimEnd().split(" "));
  if (
    rows.length > CONTAINED_MAX_ROWS ||
    !rows.every((row) => row.length >= 2 && row.every((id) => objectId.test(id)))
  )
    return [];
  const contentIds = new Map<string, string>();
  const interned = new Map<string, string>();
  for (const [commit, tree, ...parents] of rows) {
    const content = [tree, ...parents.map((parent) => contentIds.get(parent) ?? parent)].join(" ");
    const id = interned.get(content) ?? `#${interned.size}`;
    interned.set(content, id);
    contentIds.set(commit!, id);
  }
  // Children come after their parents, so one backwards pass finds everything `tip` reaches.
  const reachable = new Set([tip]);
  const shipped = new Set<string>();
  for (const [commit, , ...parents] of rows.toReversed()) {
    if (!reachable.has(commit!)) continue;
    shipped.add(contentIds.get(commit!)!);
    for (const parent of parents) reachable.add(parent);
  }
  return commits.filter((commit) => {
    const id = contentIds.get(commit);
    return id !== undefined && shipped.has(id);
  });
};

/**
 * The `commits` (lowercased) that `tip`'s history provably contains: ancestors of `tip`, and
 * commits a history rewrite replaced with identical content (see `matchContentHistory`).
 * Everything else counts as not contained, including malformed or missing commits, Git
 * errors, timeouts, shallow repositories and histories too long to read. Never fails.
 */
export const findContainedCommits = Effect.fn("vibeGit.findContainedCommits")(function* (
  git: VibeGitRunner,
  input: { readonly root: string; readonly tip: string; readonly commits: ReadonlyArray<string> },
) {
  const contained = new Set<string>();
  const tip = input.tip.toLowerCase();
  if (!objectId.test(tip)) return contained;
  const commits = [...new Set(input.commits.map((commit) => commit.toLowerCase()))]
    .filter((commit) => objectId.test(commit))
    .slice(0, CONTAINED_COMMITS_MAX);
  const run = (args: ReadonlyArray<string>, maxOutputBytes: number) =>
    git
      .run(input.root, args, { maxOutputBytes, timeoutMs: CONTAINED_COMMAND_TIMEOUT_MS })
      .pipe(Effect.orElseSucceed(() => null));

  const prove = Effect.gen(function* () {
    /** Commits that are not ancestors of `tip`, by the commit both histories start from. */
    const rewritten = new Map<string | null, Array<string>>();
    for (const commit of commits) {
      const result = yield* run(["merge-base", tip, commit], 1024);
      if (result === null || result.stdoutTruncated) continue;
      const base = result.stdout.trim();
      if (result.exitCode === 0 && base === commit) contained.add(commit);
      // A commit made on top of `tip` is not in it.
      else if (result.exitCode === 0 && objectId.test(base) && base !== tip)
        rewritten.set(base, [...(rewritten.get(base) ?? []), commit]);
      else if (result.exitCode === 1 && base === "")
        rewritten.set(null, [...(rewritten.get(null) ?? []), commit]);
    }
    if (rewritten.size === 0) return;
    // A shallow repository hides parents, so equal histories there may really differ.
    const shallow = yield* run(["rev-parse", "--is-shallow-repository"], 1024);
    if (shallow?.exitCode !== 0 || shallow.stdout.trim() !== "false") return;
    for (const [base, group] of [...rewritten].slice(0, CONTAINED_MAX_HISTORIES)) {
      const log = yield* run(
        [
          "rev-list",
          "--topo-order",
          "--reverse",
          "--no-commit-header",
          "--format=%H %T %P",
          `--max-count=${CONTAINED_MAX_ROWS + 1}`,
          tip,
          ...group,
          ...(base === null ? [] : [`^${base}`]),
        ],
        CONTAINED_MAX_OUTPUT_BYTES,
      );
      if (log?.exitCode !== 0 || log.stdoutTruncated) continue;
      for (const commit of matchContentHistory(log.stdout, tip, group)) contained.add(commit);
    }
  });
  // Commits proven before the time ran out stay proven.
  yield* prove.pipe(Effect.timeoutOption(CONTAINED_TOTAL_TIMEOUT_MS));
  return contained;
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

export type VibeLeftoverCommitResult =
  | { readonly ok: true; readonly committed: boolean }
  | {
      readonly ok: false;
      readonly detail: string;
      readonly reason: "untracked-archive";
      readonly untrackedArchives: ReadonlyArray<string>;
      readonly changed?: undefined;
    }
  | {
      readonly ok: false;
      readonly detail: string;
      readonly changed?: boolean;
      readonly reason?: undefined;
      readonly untrackedArchives?: undefined;
    };

// Both commit paths can reach public history. Keep private board titles out of Git.
const pendingItemMessage = "vibe: Commit pending item changes";

/** Commits whatever the agent left uncommitted, so nothing stays behind when the item stages or lands. */
export const commitVibeWorktreeLeftovers = (
  git: VibeGitRunner,
  input: { readonly worktree: string; readonly title: string; readonly expectedTree?: string },
): Effect.Effect<VibeLeftoverCommitResult, VibeGitError> =>
  Effect.gen(function* () {
    yield* ensureVibeScratchExcluded(git, input.worktree);
    const status = yield* git.run(input.worktree, [
      "status",
      "--porcelain=v1",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ]);
    if (status.exitCode !== 0) return { ok: false as const, detail: brief(status) };
    if (status.stdoutTruncated) {
      return {
        ok: false as const,
        detail: "Git status output was truncated and could not be verified safely.",
      };
    }
    if (status.stdout.trim().length === 0) return { ok: true as const, committed: false };
    if (/(?:^|\n)\?\? /u.test(status.stdout)) {
      const untrackedArchives = yield* findUntrackedVibeArchives(git, input.worktree);
      if (untrackedArchives.length > 0) {
        return {
          ok: false as const,
          reason: "untracked-archive" as const,
          untrackedArchives,
          detail: formatUntrackedVibeArchiveDetail(untrackedArchives),
        };
      }
    }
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
            pendingItemMessage,
          ]);
          if (commit.exitCode !== 0) return { ok: false as const, detail: brief(commit) };
          committed = true;
          return { ok: true as const, committed: true };
        }),
      );
    }
    const add = yield* git.run(input.worktree, ["add", "--all"]);
    if (add.exitCode !== 0) return { ok: false as const, detail: brief(add) };
    // Line-ending normalization (e.g. core.autocrlf on Windows) or a transient file
    // disappearing between `status` and `add` can leave nothing staged against HEAD.
    const stagedDiff = yield* git.run(input.worktree, ["diff", "--cached", "--quiet"]);
    if (stagedDiff.exitCode === 0) {
      const rechecked = yield* git.run(input.worktree, [
        "status",
        "--porcelain=v1",
        "--untracked-files=normal",
        "--ignore-submodules=none",
      ]);
      if (rechecked.exitCode !== 0) return { ok: false as const, detail: brief(rechecked) };
      if (rechecked.stdout.trim().length === 0) {
        return { ok: true as const, committed: false };
      }
    }
    const commit = yield* git.run(input.worktree, ["commit", "--message", pendingItemMessage]);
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
    if (input.commit !== false) {
      const untrackedArchives = yield* findUntrackedVibeArchives(git, worktree);
      if (untrackedArchives.length > 0) {
        return {
          kind: "blocked",
          reason: "untracked-archive",
          untrackedArchives,
          detail: formatUntrackedVibeArchiveDetail(untrackedArchives),
        } as const;
      }
    }
    const { snapshot: current, headTree } = yield* Effect.scoped(
      snapshotVibeCheckoutInScope(git, worktree),
    );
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
      if (
        headTree !== undefined &&
        current.indexTree === accepted.worktreeTree &&
        headTree === accepted.worktreeTree
      ) {
        return { kind: "committed", commit } as const;
      }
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
        if (committed.reason === "untracked-archive") {
          return {
            kind: "blocked",
            reason: "untracked-archive",
            untrackedArchives: committed.untrackedArchives,
            detail: committed.detail,
          } as const;
        }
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
      if (dirty.stdout.length !== 0) {
        const postCommitArchives = yield* findUntrackedVibeArchives(git, worktree);
        if (postCommitArchives.length > 0) {
          return {
            kind: "blocked",
            reason: "untracked-archive",
            untrackedArchives: postCommitArchives,
            detail: formatUntrackedVibeArchiveDetail(postCommitArchives),
          } as const;
        }
        return { kind: "changed" } as const;
      }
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

    const [logResult, nameStatusResult, numstatResult, diffResult, mergeTree] = yield* Effect.all(
      [
        git.run(input.worktree, [
          "log",
          `--max-count=${PREVIEW_MAX_COMMITS}`,
          "--format=%H%x1f%h%x1f%aI%x1f%s",
          rangeDotDot,
        ]),
        git.run(input.worktree, ["diff", "--name-status", "--no-ext-diff", rangeTriple]),
        git.run(input.worktree, ["diff", "--numstat", "--no-ext-diff", rangeTriple]),
        git.run(input.worktree, ["diff", "--no-ext-diff", "--no-color", rangeTriple], {
          maxOutputBytes: PREVIEW_DIFF_MAX_CHARS * 2,
          allowTruncation: true,
        }),
        git.run(input.worktree, ["merge-tree", "--write-tree", input.baseBranch, "HEAD"]),
      ],
      { concurrency: "unbounded" },
    );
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

    const rawDiff = diffResult.exitCode === 0 ? diffResult.stdout : "";
    const diffTruncated =
      diffResult.stdoutTruncated === true || rawDiff.length > PREVIEW_DIFF_MAX_CHARS;
    const diff =
      rawDiff.length > PREVIEW_DIFF_MAX_CHARS ? rawDiff.slice(0, PREVIEW_DIFF_MAX_CHARS) : rawDiff;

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
        detail:
          leftovers.reason === "untracked-archive"
            ? leftovers.detail
            : `Could not commit the work left uncommitted in the item's worktree: ${leftovers.detail}`,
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

    const targetCommit =
      ensured.commit ?? (yield* localBranchHead(git, input.root, input.targetBranch));
    if (targetCommit === null) {
      return { kind: "blocked", detail: `Could not read the branch ${input.targetBranch}.` };
    }
    // Git's default subject includes the item branch, which can contain private title text.
    const merge = yield* git.run(input.worktree, [
      "merge",
      "--no-edit",
      "--no-log",
      "--message",
      "vibe: Merge target changes into item",
      targetCommit,
    ]);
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

export type VibeGroupCandidateResult =
  | { readonly kind: "built"; readonly commit: string; readonly targetCommit: string }
  | {
      readonly kind: "conflict";
      readonly itemId: VibeItemId;
      readonly files: ReadonlyArray<string>;
      /** It conflicts with the target branch by itself, not only with the members before it. */
      readonly withTarget: boolean;
    }
  | { readonly kind: "blocked"; readonly detail: string };

/**
 * Whether `branch` contains `commit`, or `null` when Git cannot tell. A branch or commit that does
 * not exist is a clear no: whatever a branch contains is there.
 */
export const branchHasCommit = (
  git: VibeGitRunner,
  root: string,
  branch: string,
  commit: string,
): Effect.Effect<boolean | null> =>
  Effect.gen(function* () {
    const ref = `refs/heads/${branch}`;
    const { exitCode } = yield* git.run(root, ["merge-base", "--is-ancestor", commit, ref]);
    if (exitCode === 0 || exitCode === 1) return exitCode === 0;
    for (const name of [ref, commit]) {
      const found = yield* git.run(root, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);
      if (found.exitCode === 1) return false;
    }
    return null;
  }).pipe(Effect.orElseSucceed(() => null));

/**
 * Builds the commit that lands a merge group: `targetBranch` with every member's commit merged
 * in, in the order given. It only writes objects, so no branch, checkout or index changes and an
 * interruption leaves nothing to clean up. The messages are fixed because titles are private.
 */
export const buildVibeGroupCandidate = Effect.fn("vibeGit.buildVibeGroupCandidate")(function* (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly targetBranch: string;
    readonly fallbackBaseBranch?: string | null;
    readonly requireExistingTarget?: boolean;
    readonly members: ReadonlyArray<{ readonly itemId: VibeItemId; readonly commit: string }>;
  },
): Effect.fn.Return<VibeGroupCandidateResult, VibeGitError> {
  const ensured = yield* ensureLocalBranch(git, {
    root: input.root,
    branch: input.targetBranch,
    ...(input.fallbackBaseBranch !== undefined ? { fromBranch: input.fallbackBaseBranch } : {}),
    requireExisting: input.requireExistingTarget === true,
  });
  if (!ensured.ok) return { kind: "blocked", detail: ensured.detail };
  const targetCommit =
    ensured.commit ?? (yield* localBranchHead(git, input.root, input.targetBranch));
  if (targetCommit === null) {
    return { kind: "blocked", detail: `Could not read the branch ${input.targetBranch}.` };
  }
  const mergeTree = (ours: string, theirs: string) =>
    git.run(input.root, ["merge-tree", "--write-tree", ours, theirs], {
      timeoutMs: 120_000,
      env: { LC_ALL: "C" },
    });
  let commit = targetCommit;
  for (const member of input.members) {
    const contained = yield* git.run(input.root, [
      "merge-base",
      "--is-ancestor",
      member.commit,
      commit,
    ]);
    if (contained.exitCode === 0) continue;
    const merged = yield* mergeTree(commit, member.commit);
    if (merged.exitCode === 1) {
      const alone =
        commit === targetCommit ? merged : yield* mergeTree(targetCommit, member.commit);
      const withTarget = alone.exitCode === 1;
      const source = withTarget ? alone : merged;
      return {
        kind: "conflict",
        itemId: member.itemId,
        files: parseMergeTreeConflicts(`${source.stdout}\n${source.stderr}`),
        withTarget,
      };
    }
    const tree = firstLine(merged.stdout);
    if (merged.exitCode !== 0 || !objectId.test(tree)) {
      return {
        kind: "blocked",
        detail: `Could not merge the tickets together: ${brief(merged)}`,
      };
    }
    const written = yield* git.run(input.root, [
      "commit-tree",
      tree,
      "-p",
      commit,
      "-p",
      member.commit,
      "-m",
      "vibe: Merge ticket into group",
    ]);
    const next = firstLine(written.stdout);
    if (written.exitCode !== 0 || !objectId.test(next)) {
      return {
        kind: "blocked",
        detail: `Could not commit the tickets merged together: ${brief(written)}`,
      };
    }
    commit = next;
  }
  return { kind: "built", commit, targetCommit };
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
  /^error:\s+Entry '([^']+)' would be overwritten by merge\.(?:\s+Cannot merge\.)?$/iu;
const CHECKED_OUT_UNTRACKED_OVERWRITTEN =
  /^error:\s+Untracked working tree file '([^']+)' would be overwritten by merge\.(?:\s+Cannot merge\.)?$/iu;
const CHECKED_OUT_UNTRACKED_DIR =
  /^error:\s+Updating '([^']+)' would lose untracked files in it\.?$/iu;

function formatBoundedFileList(files: ReadonlyArray<string>, maxChars: number): string {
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
}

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

type StashNotice = (message: string) => Effect.Effect<void>;

// Run under the same HEAD, index and branch locks as read-tree. Only save
// tracked paths changed by both sides. Never scoop up untracked files or
// somebody else's staged work into an automatic stash.
const stashLandingOverlap = Effect.fn("stashLandingOverlap")(function* (
  git: VibeGitRunner,
  target: string,
  indexPath: string,
  staged: string,
  oldCommit: string,
  newCommit: string,
  notify: StashNotice,
) {
  const admin = yield* gitFileOperation("Inspect target operations", () =>
    NodeFSP.readdir(NodePath.dirname(indexPath)),
  );
  if (admin.some((name) => activeOperationAdminEntries.has(name))) return false;
  const options = { env: { GIT_INDEX_FILE: staged } };
  const run = (args: string[]) => git.run(target, args, options);

  const changes = ["diff", "--name-only", "--no-renames", "--ignore-submodules=all", "-z"];
  const incoming = yield* run([...changes, oldCommit, newCommit, "--"]);
  const cached = yield* run([...changes, "--cached", oldCommit, "--"]);
  const local = yield* run([...changes, "--diff-filter=AMD", oldCommit, "--"]);
  if (
    [incoming, local, cached].some(
      (r) => r.exitCode !== 0 || r.stdoutTruncated || r.stdout.includes("\uFFFD"),
    )
  )
    return false;
  const paths = new Set(incoming.stdout.split("\0"));
  const overlap = local.stdout.split("\0").filter((path) => path && paths.has(path));
  // Git stores the entire index as a second parent, even with pathspecs.
  if (cached.stdout.split("\0").some((path) => path && !overlap.includes(path))) return false;
  if (!overlap.length || overlap.join("\0").length > 16000) return false;
  const label = `vibe: local changes before ${newCommit.slice(0, 12)} (${NodeCrypto.randomUUID()})`;
  const saved = yield* run(["--literal-pathspecs", "stash", "push", "-m", label, "--", ...overlap]);
  const head = yield* run(["log", "-1", "--format=%H %s", "refs/stash"]);
  if (head.exitCode !== 0 || !head.stdout.trimEnd().endsWith(label)) return false;
  const sha = head.stdout.split(" ")[0]!;
  yield* notify(
    `Saved overlapping local edits in Git stash ${sha}. Restore with git stash apply ${sha}.`,
  );
  return saved.exitCode === 0;
});

const advanceCheckedOutRef = Effect.fn("advanceCheckedOutRef")(function* (
  git: VibeGitRunner,
  source: string,
  target: string,
  ref: string,
  oldCommit: string,
  newCommit: string,
  onStash?: StashNotice,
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
          const advance = () =>
            git.run(target, ["read-tree", "-m", "-u", oldCommit, newCommit], useIndex);
          let switched = yield* advance();
          if (
            switched.exitCode !== 0 &&
            onStash &&
            switched.stderr
              .split(/\r?\n/u)
              .some(
                (line) =>
                  CHECKED_OUT_ENTRY_NOT_UPTODATE.test(line) ||
                  CHECKED_OUT_ENTRY_OVERWRITTEN.test(line),
              ) &&
            (yield* stashLandingOverlap(
              git,
              target,
              indexPath,
              staged,
              oldCommit,
              newCommit,
              onStash,
            ))
          ) {
            switched = yield* advance();
          }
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
  yield* ensureVibeScratchExcluded(git, input.worktree);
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

/** Release prep adds at most one leftover commit plus a merge per target move; anything longer is not ours. */
const RELEASE_PREP_MAX_COMMITS = 32;

/**
 * The first-parent commits from `head` down to (not including) `base`, newest
 * first, each as `[commit, ...parents]`. `null` when Git fails or the chain is
 * longer than `RELEASE_PREP_MAX_COMMITS`.
 */
const firstParentChain = Effect.fn("vibeGit.firstParentChain")(function* (
  git: VibeGitRunner,
  root: string,
  head: string,
  base: string,
): Effect.fn.Return<ReadonlyArray<ReadonlyArray<string>> | null, VibeGitError> {
  const walk = yield* git.run(root, [
    "rev-list",
    "--first-parent",
    `--max-count=${RELEASE_PREP_MAX_COMMITS + 1}`,
    head,
    `^${base}`,
  ]);
  if (walk.exitCode !== 0) return null;
  const commits = walk.stdout
    .trim()
    .split(/\r?\n/u)
    .filter((line) => line.length > 0);
  if (commits.length > RELEASE_PREP_MAX_COMMITS) return null;
  if (commits.length === 0) return [];
  // Read every parent separately: `--first-parent` output need not list second parents.
  const parents = yield* git.run(root, ["rev-list", "--no-walk=unsorted", "--parents", ...commits]);
  if (parents.exitCode !== 0) return null;
  const parentsOf = new Map(
    parents.stdout
      .trim()
      .split(/\r?\n/u)
      .map((line) => line.split(" "))
      .map(([commit, ...rest]) => [commit, rest] as const),
  );
  return commits.map((commit) => [commit, ...(parentsOf.get(commit) ?? [])]);
});

/**
 * True when the only thing between the reviewed checkout and the current one is
 * Vibe's own release preparation, so the review still describes the content:
 *
 * - the current checkout is clean (index and files equal HEAD's tree);
 * - HEAD already belongs to `targetBranch`, or its first-parent chain reaches
 *   the reviewed HEAD within a few commits, where each commit is either
 *   - the leftover commit `prepareVibeMergeInWorktree` makes first, directly on
 *     the reviewed HEAD with exactly the reviewed worktree's tree, or
 *   - a two-parent merge of a commit already on `targetBranch` whose tree is
 *     exactly what `git merge-tree` computes for its parents (no edits).
 *
 * Any other commit, a hand-resolved or amended merge, a dirty checkout, an
 * unparsable fingerprint or a Git failure answers false, so real post-review
 * edits still stop the release.
 */
export const isReleasePrepOnlyCheckout = Effect.fn("vibeGit.isReleasePrepOnlyCheckout")(function* (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly worktree: string;
    readonly targetBranch: string;
    readonly reviewedFingerprint: string | null;
    readonly currentFingerprint: string | null;
  },
): Effect.fn.Return<boolean, VibeGitError> {
  const reviewed = checkoutFromFingerprint(input.reviewedFingerprint);
  const current = checkoutFromFingerprint(input.currentFingerprint);
  if (reviewed === null || current === null || current.head === reviewed.head) return false;
  if (current.indexTree !== current.worktreeTree) return false;
  const target = yield* localBranchHead(git, input.root, input.targetBranch);
  if (target === null) return false;
  const isAncestor = (commit: string, of: string) =>
    git
      .run(input.root, ["merge-base", "--is-ancestor", commit, of])
      .pipe(Effect.map((result) => result.exitCode === 0));
  const treeOf = (commit: string) =>
    git
      .run(input.root, ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`])
      .pipe(Effect.map((result) => (result.exitCode === 0 ? firstLine(result.stdout) : null)));

  if ((yield* treeOf(current.head)) !== current.worktreeTree) return false;
  if (!(yield* isAncestor(reviewed.head, current.head))) return false;
  // Reviewed files that were never committed must arrive through the leftover commit.
  const reviewedClean =
    reviewed.indexTree === reviewed.worktreeTree &&
    (yield* treeOf(reviewed.head)) === reviewed.worktreeTree;
  // A fast-forward onto the target adds nothing the target does not already have.
  if (reviewedClean && (yield* isAncestor(current.head, target))) return true;

  const chain = yield* firstParentChain(git, input.root, current.head, reviewed.head);
  if (chain === null || chain.length === 0) return false;

  for (let index = 0; index < chain.length; index += 1) {
    const [commit, firstParent, secondParent, ...extra] = chain[index]!;
    const below = index + 1 < chain.length ? chain[index + 1]![0] : reviewed.head;
    if (!commit || !firstParent || firstParent !== below || extra.length > 0) return false;
    const tree = yield* treeOf(commit);
    if (tree === null) return false;
    if (secondParent === undefined) {
      // Only the leftover commit, directly on the reviewed HEAD, holding the reviewed files.
      if (reviewedClean || firstParent !== reviewed.head || tree !== reviewed.worktreeTree) {
        return false;
      }
      continue;
    }
    if (!reviewedClean && firstParent === reviewed.head) return false;
    if (!(yield* isAncestor(secondParent, target))) return false;
    const merged = yield* git.run(input.root, [
      "merge-tree",
      "--write-tree",
      firstParent,
      secondParent,
    ]);
    if (merged.exitCode !== 0 || firstLine(merged.stdout) !== tree) return false;
  }
  return true;
});

export type VibeMergeResolutionCheckout =
  | {
      /** The checkout is the reviewed commit plus only merges of the target. */
      readonly kind: "resolution-only";
      readonly head: string;
      /** Files whose merge result was resolved by hand: each was conflicted in its merge. */
      readonly resolvedFiles: ReadonlyArray<string>;
    }
  | { readonly kind: "edited"; readonly reason: string };

const MERGE_RESOLUTION_MAX_FILES = 200;

/**
 * Decides whether a merge-resolution checkout still carries exactly the reviewed
 * work, so it can skip a full re-review: it is clean, `reviewedCommit` is on its
 * first-parent chain, and every commit since is a two-parent merge of a commit
 * already on `targetBranch` whose tree differs from what `git merge-tree`
 * computes for its parents only in files that merge conflicted. Any other
 * commit, an edit outside a conflicted file, a dirty checkout or a Git failure
 * answers `edited`, which means a normal review round.
 */
export const classifyVibeMergeResolution = Effect.fn("vibeGit.classifyVibeMergeResolution")(
  function* (
    git: VibeGitRunner,
    input: {
      readonly root: string;
      readonly worktree: string;
      readonly targetBranch: string;
      readonly reviewedCommit: string;
    },
  ): Effect.fn.Return<VibeMergeResolutionCheckout, VibeGitError> {
    const edited = (reason: string) => ({ kind: "edited", reason }) as const;
    yield* ensureVibeScratchExcluded(git, input.worktree);
    const status = yield* git.run(input.worktree, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ]);
    if (status.exitCode !== 0) return edited("Git could not read the checkout");
    if (status.stdout.trim().length > 0) return edited("the checkout has uncommitted changes");
    const headResult = yield* git.run(input.worktree, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    const head = firstLine(headResult.stdout);
    if (headResult.exitCode !== 0 || head.length === 0) return edited("Git could not read HEAD");
    if (head === input.reviewedCommit) return { kind: "resolution-only", head, resolvedFiles: [] };
    const target = yield* localBranchHead(git, input.root, input.targetBranch);
    if (target === null) return edited(`\`${input.targetBranch}\` was not found`);
    const isAncestor = (commit: string, of: string) =>
      git
        .run(input.root, ["merge-base", "--is-ancestor", commit, of])
        .pipe(Effect.map((result) => result.exitCode === 0));
    if (!(yield* isAncestor(input.reviewedCommit, head))) {
      return edited("the reviewed commit is no longer in the branch history");
    }
    const chain = yield* firstParentChain(git, input.root, head, input.reviewedCommit);
    if (chain === null) return edited("too many commits since the review");
    const resolved = new Set<string>();
    for (let index = 0; index < chain.length; index += 1) {
      const [commit, firstParent, secondParent, ...extra] = chain[index]!;
      const below = index + 1 < chain.length ? chain[index + 1]![0] : input.reviewedCommit;
      if (!commit || !firstParent || firstParent !== below) {
        return edited("the branch history was rewritten");
      }
      if (secondParent === undefined || extra.length > 0) {
        return edited(`commit ${commit.slice(0, 10)} is not a merge of \`${input.targetBranch}\``);
      }
      if (!(yield* isAncestor(secondParent, target))) {
        return edited(
          `commit ${commit.slice(0, 10)} merges something other than \`${input.targetBranch}\``,
        );
      }
      // Exit 1 means conflicts: the tree then holds conflict markers and the
      // conflicted paths follow it, NUL-separated.
      const merged = yield* git.run(input.root, [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "-z",
        firstParent,
        secondParent,
      ]);
      if (merged.exitCode !== 0 && merged.exitCode !== 1) {
        return edited("Git could not recompute a merge");
      }
      const [autoTree = "", ...conflictPaths] = merged.stdout.split("\0");
      if (!/^[0-9a-f]{40,64}$/u.test(autoTree.trim())) {
        return edited("Git could not recompute a merge");
      }
      const conflicted = new Set(conflictPaths.filter(Boolean));
      const changed = yield* git.run(input.root, [
        "diff-tree",
        "-r",
        "--no-renames",
        "--name-only",
        "-z",
        autoTree.trim(),
        commit,
      ]);
      if (changed.exitCode !== 0) return edited("Git could not compare a merge result");
      for (const path of changed.stdout.split("\0").filter(Boolean)) {
        if (!conflicted.has(path)) {
          return edited(`${path} was edited outside the merge's conflicts`);
        }
        resolved.add(path);
      }
    }
    if (resolved.size > MERGE_RESOLUTION_MAX_FILES) return edited("too many resolved files");
    return { kind: "resolution-only", head, resolvedFiles: [...resolved].toSorted() };
  },
);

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
      readonly onStash?: StashNotice;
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
    if (baseHead === itemHead) {
      return { kind: "landed", commit: itemHead, note: null, noChanges: true };
    }
    // Check whether itemHead is already contained in targetBranch or produces an
    // identical tree (redundant/already-landed work). Skip deployment cleanly.
    const itemAlreadyMerged = yield* git.run(input.root, [
      "merge-base",
      "--is-ancestor",
      itemHead,
      baseHead,
    ]);
    if (itemAlreadyMerged.exitCode === 0) {
      return { kind: "landed", commit: baseHead, note: null, noChanges: true };
    }
    const treeCheck = yield* git.run(input.root, [
      "rev-parse",
      `${baseHead}^{tree}`,
      `${itemHead}^{tree}`,
    ]);
    if (treeCheck.exitCode === 0) {
      const [baseTree, itemTree] = treeCheck.stdout.trim().split(/\r?\n/u);
      if (baseTree && itemTree && baseTree === itemTree) {
        return { kind: "landed", commit: baseHead, note: null, noChanges: true };
      }
    }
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
      const advanced = yield* advanceCheckedOutRef(
        git,
        input.worktree,
        checkout.path,
        baseRef,
        baseHead,
        itemHead,
        input.onStash,
      );
      return advanced.kind === "landed" ? { ...advanced, previousCommit: baseHead } : advanced;
    }

    const landed = {
      kind: "landed",
      commit: itemHead,
      note: null,
      previousCommit: baseHead,
    } as const;
    const update = yield* git.run(input.root, ["update-ref", baseRef, itemHead, baseHead]);
    if (update.exitCode !== 0) {
      const latest = yield* localBranchHead(git, input.root, input.targetBranch);
      if (latest === itemHead) return landed;
      if (latest !== baseHead) return moved;
      return { kind: "blocked", detail: `Could not move ${input.targetBranch}: ${brief(update)}` };
    }
    return landed;
  },
);

/** Most paths read when classifying a landing; a larger landing counts as build-affecting. */
const LANDED_CHANGED_PATHS_MAX = 5_000;

/**
 * Paths a landing changed between `from` and `to`, or `null` when Git cannot
 * say or the list is too long to read in full.
 */
export const listVibeLandedChangedPaths = Effect.fn("vibeGit.listVibeLandedChangedPaths")(
  function* (
    git: VibeGitRunner,
    input: { readonly root: string; readonly from: string; readonly to: string },
  ): Effect.fn.Return<ReadonlyArray<string> | null, VibeGitError> {
    const diff = yield* git.run(
      input.root,
      ["diff", "--name-only", "--no-renames", "-z", input.from, input.to, "--"],
      { maxOutputBytes: 1024 * 1024, allowTruncation: true },
    );
    if (diff.exitCode !== 0 || diff.stdoutTruncated) return null;
    const paths = diff.stdout.split("\0").filter(Boolean);
    return paths.length > LANDED_CHANGED_PATHS_MAX ? null : paths;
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
/**
 * Returns the target branch HEAD commit when the item's worktree is clean and
 * already contained in `targetBranch` (or has an identical tree), meaning zero
 * net code changes remain to merge or deploy; otherwise returns `null`.
 */
export const isVibeNoOpAgainstTarget = Effect.fn("vibeGit.isVibeNoOpAgainstTarget")(function* (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly worktree: string;
    readonly targetBranch: string;
  },
): Effect.fn.Return<string | null, VibeGitError> {
  yield* ensureVibeScratchExcluded(git, input.worktree);
  const status = yield* git.run(input.worktree, [
    "status",
    "--porcelain=v1",
    "--untracked-files=normal",
    "--ignore-submodules=none",
  ]);
  if (status.exitCode !== 0 || status.stdout.trim().length > 0) return null;
  const itemHeadRes = yield* git.run(input.worktree, ["rev-parse", "--verify", "HEAD"]);
  const itemHead = firstLine(itemHeadRes.stdout);
  if (itemHeadRes.exitCode !== 0 || !itemHead) return null;
  const baseHead = yield* localBranchHead(git, input.root, input.targetBranch);
  if (!baseHead) return null;
  if (itemHead === baseHead) return baseHead;
  const alreadyAncestor = yield* git.run(input.root, [
    "merge-base",
    "--is-ancestor",
    itemHead,
    baseHead,
  ]);
  if (alreadyAncestor.exitCode === 0) return baseHead;
  const trees = yield* git.run(input.root, [
    "rev-parse",
    `${baseHead}^{tree}`,
    `${itemHead}^{tree}`,
  ]);
  if (trees.exitCode === 0) {
    const [baseTree, itemTree] = trees.stdout.trim().split(/\r?\n/u);
    if (baseTree && itemTree && baseTree === itemTree) return baseHead;
  }
  return null;
});

/**
 * Reflog subjects of entries that made a new commit on a branch (`commit`,
 * `commit (amend)`, `commit (merge)`, `cherry-pick`, `revert`, a real merge),
 * as opposed to moving it to a commit that already existed (its creation, a
 * fast-forward, a reset or a rebase that only fast-forwarded).
 */
const NEW_COMMIT_REFLOG_SUBJECT =
  /^(?:commit(?: \([a-z -]+\))?|cherry-pick|revert): |: Merge made by /u;

/** A finished rebase on a branch, with the commit it was rebased onto. */
const REBASED_REFLOG_SUBJECT = /\(finish\): refs\/heads\/.+ onto ([0-9a-f]{40,64})$/u;

/** Newest commits made on an item branch that the landed check looks at. */
const LANDED_CHECK_MAX_COMMITS = 16;

/** Whether `commit` is `tip` or one of its ancestors, or `null` when Git cannot tell. */
const isCommitIn = (git: VibeGitRunner, root: string, tip: string, commit: string) =>
  git
    .run(root, ["merge-base", "--is-ancestor", commit, tip])
    .pipe(Effect.map(({ exitCode }) => (exitCode === 0 ? true : exitCode === 1 ? false : null)));

/**
 * Whether `head` holds a commit that was made on `branch` itself, or `null` when Git cannot tell.
 * A branch that was only created, reset or fast-forwarded has none, and neither has one whose
 * rebase left nothing on top of the other branch.
 */
const hasOwnCommits = Effect.fn("vibeGit.hasOwnCommits")(function* (
  git: VibeGitRunner,
  input: { readonly root: string; readonly branch: string; readonly head: string },
) {
  const reflog = yield* git.run(input.root, [
    "reflog",
    "show",
    "--format=%H%x09%gs",
    `refs/heads/${input.branch}`,
    "--",
  ]);
  if (reflog.exitCode !== 0) return null;
  // Newest first. A commit later reset away is not in HEAD and proves nothing.
  const made = new Set<string>();
  for (const line of reflog.stdout.split(/\r?\n/u)) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const commit = line.slice(0, tab);
    const subject = line.slice(tab + 1);
    const rebasedOnto = REBASED_REFLOG_SUBJECT.exec(subject)?.[1];
    if (
      rebasedOnto === undefined ? !NEW_COMMIT_REFLOG_SUBJECT.test(subject) : rebasedOnto === commit
    ) {
      continue;
    }
    made.add(commit);
    if (made.size === LANDED_CHECK_MAX_COMMITS) break;
  }
  let certain = true;
  for (const commit of made) {
    const inHead = yield* isCommitIn(git, input.root, input.head, commit);
    if (inHead) return true;
    if (inHead === null) certain = false;
  }
  return certain ? false : null;
});

/** Whether a checkout has uncommitted or untracked files, or `null` when Git cannot tell. */
const isCheckoutDirty = Effect.fn("vibeGit.isCheckoutDirty")(function* (
  git: VibeGitRunner,
  worktree: string,
) {
  yield* ensureVibeScratchExcluded(git, worktree);
  const status = yield* git.run(worktree, [
    "status",
    "--porcelain=v1",
    "--untracked-files=normal",
    "--ignore-submodules=none",
  ]);
  return status.exitCode === 0 ? status.stdout.trim().length > 0 : null;
});

/**
 * Returns the item's worktree HEAD when a merge already put the item's own work
 * on `targetBranch` without Vibe recording it (a timed-out or failed step, a
 * restart). Own work is a commit made on the item's `branch`, found in its
 * reflog: no other branch has it, so finding it on the target means this
 * branch landed. A branch that was only fast-forwarded to the target has none,
 * so a no-op item still finishes as an empty merge. Also returns `null` when
 * the item still has something to merge or its checkout has uncommitted
 * changes, which the usual merge path decides. Fails when Git cannot run.
 *
 * Side effect: like `isVibeNoOpAgainstTarget`, adds Vibe's scratch folder to the
 * worktree's `info/exclude` before reading its status.
 */
export const findLandedVibeCommit = Effect.fn("vibeGit.findLandedVibeCommit")(function* (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly worktree: string;
    readonly targetBranch: string;
    readonly branch: string;
  },
): Effect.fn.Return<string | null, VibeGitError> {
  const head = yield* git.run(input.worktree, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const itemHead = firstLine(head.stdout);
  if (head.exitCode !== 0 || itemHead.length === 0) return null;
  const targetHead = yield* localBranchHead(git, input.root, input.targetBranch);
  if (targetHead === null) return null;
  if (!(yield* isCommitIn(git, input.root, targetHead, itemHead))) return null;
  const own = { root: input.root, branch: input.branch, head: itemHead };
  if (!(yield* hasOwnCommits(git, own))) return null;
  return (yield* isCheckoutDirty(git, input.worktree)) === false ? itemHead : null;
});

/** What Git says about a ticket whose work should have landed with another ticket. */
export type VibeContainmentCheck =
  /** `exact` when its own commits landed, not the same change under other commit ids. */
  | { readonly kind: "contained"; readonly head: string; readonly exact: boolean }
  | { readonly kind: "missing" | "uncommitted" | "no-own-commits" }
  /** Git could not answer, which says nothing about the work. */
  | { readonly kind: "unknown"; readonly detail: string };

/**
 * Checks that all work on an item's branch is in `landedCommit`, the commit another item landed on
 * `targetBranch`. The branch's commits count when they are ancestors of it, or, after a squash or
 * a cherry-pick, when merging the branch into it would change nothing. Commits that undo each
 * other leave no change to look for and count as missing, like anything else that is in doubt.
 *
 * Never fails: a missing folder, a timeout or an unexpected answer from Git is `unknown`.
 *
 * Side effect: adds Vibe's scratch folder to the worktree's `info/exclude`.
 */
export const checkVibeContainment = Effect.fn("vibeGit.checkVibeContainment")(
  function* (
    git: VibeGitRunner,
    input: {
      readonly root: string;
      readonly worktree: string;
      readonly branch: string;
      readonly targetBranch: string;
      readonly landedCommit: string;
    },
  ): Effect.fn.Return<VibeContainmentCheck, VibeGitError> {
    const { root, worktree, branch, landedCommit } = input;
    const unknown = (detail: string) => ({ kind: "unknown", detail }) as const;
    const head = yield* git.run(worktree, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    const itemHead = firstLine(head.stdout);
    if (head.exitCode !== 0 || itemHead.length === 0) return unknown(brief(head));
    const branchHead = yield* localBranchHead(git, root, branch);
    if (branchHead === null) return unknown(`Git could not read the branch ${branch}.`);
    const dirty = yield* isCheckoutDirty(git, worktree);
    if (dirty === null) return unknown("Git could not read the worktree's status.");
    // A checkout that left its branch can hold work the branch does not have, and the reverse.
    if (dirty || branchHead !== itemHead) return { kind: "uncommitted" };

    const targetHead = yield* localBranchHead(git, root, input.targetBranch);
    if (targetHead === null) return unknown(`Git could not read ${input.targetBranch}.`);
    const landed = yield* isCommitIn(git, root, targetHead, landedCommit);
    if (landed === null) return unknown(`Git could not find the commit ${landedCommit}.`);
    if (!landed) return { kind: "missing" };

    const own = yield* hasOwnCommits(git, { root, branch, head: itemHead });
    if (own === null) return unknown(`Git could not read the history of ${branch}.`);
    if (!own) return { kind: "no-own-commits" };
    const exact = yield* isCommitIn(git, root, landedCommit, itemHead);
    if (exact === null) return unknown("Git could not compare the two tickets.");
    if (exact) return { kind: "contained", head: itemHead, exact };

    const base = yield* git.run(root, ["merge-base", landedCommit, itemHead]);
    if (base.exitCode === 1) return { kind: "missing" };
    if (base.exitCode !== 0) return unknown(brief(base));
    const trees = yield* git.run(root, [
      "rev-parse",
      `${firstLine(base.stdout)}^{tree}`,
      `${itemHead}^{tree}`,
      `${landedCommit}^{tree}`,
    ]);
    const [baseTree, itemTree, landedTree] = trees.stdout.trim().split(/\r?\n/u);
    if (trees.exitCode !== 0 || !landedTree) return unknown(brief(trees));
    if (baseTree === itemTree) return { kind: "missing" };
    // Attributes are ignored, since a `merge=ours` file would hide a change that did not land.
    const emptyTree = yield* git.run(root, ["hash-object", "-w", "-t", "tree", "--stdin"], {
      stdin: "",
    });
    if (emptyTree.exitCode !== 0) return unknown(brief(emptyTree));
    const merged = yield* git.run(
      root,
      ["merge-tree", "--write-tree", "--no-messages", landedCommit, itemHead],
      { env: { GIT_ATTR_SOURCE: firstLine(emptyTree.stdout) } },
    );
    // Exit 1 is a conflict; anything above is a failure.
    if (merged.exitCode > 1 || merged.exitCode < 0) return unknown(brief(merged));
    return merged.exitCode === 0 && firstLine(merged.stdout) === landedTree
      ? { kind: "contained", head: itemHead, exact }
      : { kind: "missing" };
  },
  (check) =>
    Effect.catch(check, (error) =>
      Effect.succeed<VibeContainmentCheck>({ kind: "unknown", detail: error.detail }),
    ),
);

export const landVibeItem = Effect.fn("vibeGit.landVibeItem")(function* (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly worktree: string;
    readonly baseBranch: string;
    readonly fallbackBaseBranch?: string | null;
    readonly requireExistingTarget?: boolean;
    readonly title: string;
    readonly onStash?: StashNotice;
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
      ...(input.onStash ? { onStash: input.onStash } : {}),
      expectedTargetCommit: prepared.targetCommit,
      expectedItemCommit: prepared.commit,
    });
    if (landed.kind !== "target-moved") return landed;
    lastResult = landed;
  }
  return lastResult;
});

export const isMissingPathError = (error: unknown): boolean => {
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

export const pathExistsOnDisk = (target: string) =>
  Effect.tryPromise(() => NodeFSP.lstat(target)).pipe(
    Effect.as(true),
    Effect.catch((cause) =>
      isMissingPathError(cause) ? Effect.succeed(false) : Effect.succeed(true),
    ),
  );

/** Reattach only the item's own branch. Never prune other registrations or reset a ref. */
export const restoreMissingVibeWorktree = Effect.fn("restoreMissingVibeWorktree")(function* (
  git: VibeGitRunner,
  root: string,
  path: string,
  branch: string,
  base: string | null,
  managed: boolean,
) {
  if (!branch.startsWith("vibe/") || !isValidVibeBranchName(branch) || !NodePath.isAbsolute(path))
    return false;
  const listing = yield* git.run(root, ["worktree", "list", "--porcelain", "-z"]);
  if (listing.exitCode !== 0 || listing.stdoutTruncated) return false;
  let stale = false;
  for (const block of listing.stdout.split("\0\0")) {
    const fields = block.split("\0");
    const own = fields.includes("branch refs/heads/" + branch);
    if (fields[0] !== "worktree " + path) {
      if (own) return false;
      continue;
    }
    if (
      !own ||
      !fields.some((f) => f.startsWith("prunable ")) ||
      fields.some((f) => /^locked(?: |$)/u.test(f))
    )
      return false;
    stale = true;
  }
  if (!stale && !managed) return false;
  const head = yield* localBranchHead(git, root, branch);
  // If Git already removed the branch, start only from the recorded local base.
  const start =
    head ?? (base && isValidVibeBranchName(base) ? yield* localBranchHead(git, root, base) : null);
  if (!start || (yield* pathExistsOnDisk(path))) return false;
  const added = yield* git.run(root, [
    "worktree",
    "add",
    ...(stale ? ["--force"] : []),
    ...(head ? [] : ["-b", branch]),
    "--",
    path,
    head ? branch : start,
  ]);
  if (added.exitCode !== 0 || !(yield* isVibeWorktreeOfRepository(git, root, path))) return false;
  yield* ensureVibeScratchExcluded(git, path);
  const ref = yield* git.run(path, ["symbolic-ref", "--quiet", "HEAD"]);
  return (
    ref.exitCode === 0 &&
    ref.stdout.trim() === "refs/heads/" + branch &&
    (yield* headCommit(git, path)) === start
  );
});

export interface VibeItemCleanupResult {
  readonly worktreeRemoved: boolean;
  readonly branchDeleted: boolean;
  readonly notes: ReadonlyArray<string>;
}

type IndexFlagInspection =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly kind: "flags";
      readonly assumeUnchangedCount: number;
      readonly skipWorktreeCount: number;
      readonly flaggedCount: number;
      readonly sampleFiles: ReadonlyArray<string>;
      readonly detail: string;
    }
  | {
      readonly ok: false;
      readonly kind: "incomplete";
      readonly detail: string;
    };

const MAX_SAMPLE_PATH_BYTES = 512;

// With -v -z, "H <path>\0" is an ordinary tracked entry and "M <path>\0" is an
// unmerged entry (which `git status` surfaces prominently). Lowercase flags
// hide working-tree changes (`assume-unchanged`) and "S" skips the worktree
// (`skip-worktree` / sparse checkout). Never buffer normal paths; sample only a
// small bounded prefix of flagged entries for diagnostics.
export const inspectIndexFlags = Effect.fn("vibeGit.inspectIndexFlags")(function* (
  git: VibeGitRunner,
  worktree: string,
): Effect.fn.Return<IndexFlagInspection, VibeGitError> {
  let malformed = false;
  let offset = 0;
  let recordTag = 0;
  let capturing = false;
  const currentPathBytes: Array<number> = [];
  let assumeUnchangedCount = 0;
  let skipWorktreeCount = 0;
  const sampleFiles: Array<string> = [];

  const consumeStdout = (chunk: Uint8Array) => {
    if (malformed) return;
    for (const byte of chunk) {
      if (byte === 0) {
        if (offset < 3) {
          malformed = true;
          return;
        }
        if (recordTag === 0x53) {
          skipWorktreeCount += 1;
        } else if (recordTag >= 0x61 && recordTag <= 0x7a) {
          assumeUnchangedCount += 1;
        }
        if (capturing) {
          const decoded = Buffer.from(currentPathBytes).toString("utf8");
          const prefix = recordTag === 0x53 ? "Skip-worktree · " : "Assume-unchanged · ";
          sampleFiles.push(`${prefix}${decoded}`);
        }
        offset = 0;
        recordTag = 0;
        capturing = false;
        currentPathBytes.length = 0;
      } else if (offset === 0) {
        recordTag = byte;
        if (byte === 0x48 || byte === 0x4d) {
          // 'H' (normal tracked) and 'M' (unmerged conflict, reported by git status)
          capturing = false;
        } else if (byte === 0x53 || (byte >= 0x61 && byte <= 0x7a)) {
          // 'S' (skip-worktree) or lowercase (assume-unchanged)
          capturing = sampleFiles.length < MAX_DIRTY_FILES_SAMPLE;
          currentPathBytes.length = 0;
        } else {
          malformed = true;
          return;
        }
        offset = 1;
      } else if (offset === 1) {
        if (byte !== 0x20) {
          malformed = true;
          return;
        }
        offset = 2;
      } else {
        if (capturing && currentPathBytes.length < MAX_SAMPLE_PATH_BYTES) {
          currentPathBytes.push(byte);
        }
        offset += 1;
      }
    }
  };
  const listing = yield* git.run(worktree, ["ls-files", "-v", "-z"], {
    env: { GIT_OPTIONAL_LOCKS: "0" },
    consumeStdout,
  });
  if (
    listing.stdout !== "" ||
    listing.exitCode !== 0 ||
    listing.stdoutTruncated ||
    listing.stderr.trim() ||
    malformed ||
    offset !== 0
  ) {
    const failureDetail =
      listing.exitCode !== 0 || listing.stderr.trim()
        ? `Git index listing failed: ${brief(listing)}`
        : "Git index listing was incomplete and could not be verified.";
    return { ok: false, kind: "incomplete", detail: failureDetail };
  }
  const flaggedCount = assumeUnchangedCount + skipWorktreeCount;
  if (flaggedCount > 0) {
    const parts: Array<string> = [];
    if (assumeUnchangedCount > 0) {
      parts.push(
        `assume-unchanged on ${assumeUnchangedCount} ${assumeUnchangedCount === 1 ? "file" : "files"}`,
      );
    }
    if (skipWorktreeCount > 0) {
      parts.push(
        `skip-worktree (sparse checkout) on ${skipWorktreeCount} ${skipWorktreeCount === 1 ? "file" : "files"}`,
      );
    }
    return {
      ok: false,
      kind: "flags",
      assumeUnchangedCount,
      skipWorktreeCount,
      flaggedCount,
      sampleFiles,
      detail: `Git index flags (${parts.join(" and ")}) hide working-tree edits from automatic cleanup.`,
    };
  }
  return { ok: true };
});

const checkoutIdentity = (worktree: string, admin: string) =>
  Effect.tryPromise(async () => {
    const requiredFiles = [
      NodePath.join(worktree, ".git"),
      NodePath.join(admin, "HEAD"),
      NodePath.join(admin, "commondir"),
      NodePath.join(admin, "gitdir"),
    ];
    const directory = await NodeFSP.lstat(worktree, { bigint: true });
    if (!directory.isDirectory()) return null;
    const stats = await Promise.all(
      requiredFiles.map((file) => NodeFSP.lstat(file, { bigint: true })),
    );
    if (stats.some((stat) => !stat.isFile())) return null;
    const indexPath = NodePath.join(admin, "index");
    let indexToken: string;
    try {
      const indexStat = await NodeFSP.lstat(indexPath, { bigint: true });
      if (!indexStat.isFile()) return null;
      indexToken = `${indexStat.dev}:${indexStat.ino}:${indexStat.ctimeNs}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        indexToken = "missing";
      } else {
        return null;
      }
    }
    return [
      ...[directory, ...stats].map((stat) => `${stat.dev}:${stat.ino}:${stat.ctimeNs}`),
      indexToken,
    ].join("/");
  }).pipe(Effect.orElseSucceed(() => null));

const adminFiles = new Set([
  "COMMIT_EDITMSG",
  "FETCH_HEAD",
  "commondir",
  "gitdir",
  "HEAD",
  "index",
  "ORIG_HEAD",
]);

const splitIndexFilePattern = /^sharedindex\.[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

const activeOperationAdminEntries = new Set([
  "MERGE_HEAD",
  "MERGE_MODE",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_START",
  "rebase-merge",
  "rebase-apply",
  "sequencer",
]);

const completedOperationHintFiles = new Set(["AUTO_MERGE", "MERGE_MSG", "SQUASH_MSG"]);

type AdminDirectoryInspection =
  | { readonly ok: true; readonly locked: false; readonly digest: string }
  | { readonly ok: false; readonly locked: true; readonly detail: string; readonly digest: string }
  | {
      readonly ok: false;
      readonly locked: false;
      readonly detail: string;
      readonly digest: string;
    };

// Git removes the entire linked admin directory, including files invisible
// to status. Only allow ordinary worktree metadata and the HEAD reflog for
// automatic removal. Leftover REBASE_HEAD/AUTO_MERGE/MERGE_MSG/SQUASH_MSG are
// harmless once no active merge/rebase/cherry-pick/bisect exists, as are Git's
// split-index base (`sharedindex.<hash>`) and `fsmonitor--daemon` runtime dir.
async function inspectAdminDirectory(path: string): Promise<AdminDirectoryInspection | null> {
  if (!(await NodeFSP.lstat(path)).isDirectory()) return null;
  const entries = (await NodeFSP.readdir(path, { withFileTypes: true })).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );
  const hasActiveRebase = entries.some(
    (entry) => entry.name === "rebase-merge" || entry.name === "rebase-apply",
  );
  const hasActiveOperation =
    hasActiveRebase || entries.some((entry) => activeOperationAdminEntries.has(entry.name));

  let locked = false;
  let hasSubmodules = false;
  let hasUnfinishedOp = false;
  let hasRecoveryOrUnknown = false;
  const digestParts: Array<string> = [];

  for (const entry of entries) {
    const entryPath = NodePath.join(path, entry.name);
    const stat = await NodeFSP.lstat(entryPath, { bigint: true });
    const kind = stat.isFile() ? "f" : stat.isDirectory() ? "d" : stat.isSymbolicLink() ? "l" : "o";
    digestParts.push(`${entry.name}:${kind}:${stat.ino}:${stat.size}:${stat.mtimeNs}`);

    if (entry.name === "locked" || entry.name.endsWith(".lock")) {
      locked = true;
      continue;
    }
    if (entry.isFile() && adminFiles.has(entry.name)) continue;
    if (entry.isFile() && entry.name === "REBASE_HEAD" && !hasActiveRebase) continue;
    if (entry.isFile() && completedOperationHintFiles.has(entry.name) && !hasActiveOperation)
      continue;
    if (entry.isFile() && splitIndexFilePattern.test(entry.name)) continue;
    if (entry.isDirectory() && entry.name === "fsmonitor--daemon") continue;

    if (entry.isDirectory() && (entry.name === "refs" || entry.name === "logs")) {
      const children = (await NodeFSP.readdir(entryPath, { withFileTypes: true })).toSorted(
        (a, b) => a.name.localeCompare(b.name),
      );
      digestParts.push(
        `${entry.name}/[${children.map((c) => `${c.name}:${c.isFile() ? "f" : c.isDirectory() ? "d" : "o"}`).join(",")}]`,
      );
      if (children.some((child) => child.name.endsWith(".lock"))) {
        locked = true;
        continue;
      }
      if (
        children.some((child) => entry.name !== "logs" || !child.isFile() || child.name !== "HEAD")
      ) {
        hasRecoveryOrUnknown = true;
      }
      continue;
    }

    if (entry.name === "modules") {
      hasSubmodules = true;
    } else if (activeOperationAdminEntries.has(entry.name)) {
      hasUnfinishedOp = true;
    } else {
      hasRecoveryOrUnknown = true;
    }
  }

  const digest = NodeCrypto.createHash("sha256").update(digestParts.join("\0")).digest("hex");
  if (locked) {
    return {
      ok: false,
      locked: true,
      detail:
        "Worktree metadata contains a Git lock. Unlock it or wait for the active Git operation to finish.",
      digest,
    };
  }
  if (hasSubmodules || hasUnfinishedOp || hasRecoveryOrUnknown) {
    const detail = hasSubmodules
      ? "Worktree has initialized Git submodules that prevent automatic cleanup."
      : hasUnfinishedOp
        ? "Worktree has an unfinished Git operation (merge, rebase, cherry-pick, or bisect) that prevents automatic cleanup."
        : "Worktree metadata contains recovery data or extra Git entries that prevent automatic cleanup.";
    return { ok: false, locked: false, detail, digest };
  }
  return { ok: true, locked: false, digest };
}

interface RemovalGuard {
  readonly stillInactive?: Effect.Effect<boolean>;
  readonly withRemovalLock?: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
}

// Keep the initial inspection outside the board lock. Deployment admission,
// the final ownership and filesystem checks, and removal share that lock.
function guardedRemove(
  input: RemovalGuard,
  remove: () => Effect.Effect<GitRunResult, VibeGitError>,
  confirm: Effect.Effect<boolean, VibeGitError> | undefined,
) {
  const attempt = Effect.gen(function* () {
    if (input.stillInactive && !(yield* input.stillInactive)) return null;
    if (!confirm || !(yield* confirm)) return null;
    return yield* remove();
  });
  return input.withRemovalLock ? input.withRemovalLock(attempt) : attempt;
}

const DEFAULT_WORKTREE_REMOVE_RETRY_DELAYS_MS: ReadonlyArray<number> = [150, 400, 900];

const waitRetryDelay = (delayMs: number): Effect.Effect<void> =>
  delayMs <= 0
    ? Effect.void
    : Effect.callback<void>((resume) => {
        // @effect-diagnostics-next-line globalTimersInEffect:off - Wall-clock OS file-lock backoff avoids hanging TestClock tests.
        const timer = setTimeout(() => resume(Effect.void), delayMs);
        return Effect.sync(() => clearTimeout(timer));
      });

const TRANSIENT_WORKTREE_REMOVAL_ERROR =
  /(?:permission denied|access is denied|ebusy|eperm|eacces|directory not empty|enotempty|resource busy|device or resource busy|being used by another process|used by another process|cannot unlink|unable to unlink|failed to delete|failed to remove|sharing violation)/iu;
const GIT_WORKTREE_LOCKED_ERROR = /(?:is locked|locked working tree)/iu;

/** True when a `git worktree remove` failure looks like a transient OS file lock rather than a Git worktree lock. */
export function isTransientWorktreeRemovalError(
  result: Pick<GitRunResult, "stdout" | "stderr">,
): boolean {
  const combined = `${result.stderr}\n${result.stdout}`;
  if (GIT_WORKTREE_LOCKED_ERROR.test(combined)) return false;
  return TRANSIENT_WORKTREE_REMOVAL_ERROR.test(combined);
}

export const canonicalizeMaybeMissingPath = (target: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    const real = yield* Effect.tryPromise(() => NodeFSP.realpath(target)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (real !== null) return normalizeWorktreePathKey(real, platform);
    const parent = NodePath.dirname(target);
    const base = NodePath.basename(target);
    const realParent = yield* Effect.tryPromise(() => NodeFSP.realpath(parent)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (realParent !== null) {
      return normalizeWorktreePathKey(NodePath.join(realParent, base), platform);
    }
    return normalizeWorktreePathKey(target, platform);
  });

const dotGitPointsToAdminDir = (
  worktree: string,
  expectedAdminDir: string,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const dotGit = NodePath.join(worktree, ".git");
    const stat = yield* Effect.tryPromise(() => NodeFSP.lstat(dotGit)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (stat === null || !stat.isFile() || stat.isSymbolicLink()) return false;
    const text = yield* Effect.tryPromise(() => NodeFSP.readFile(dotGit, "utf8")).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (text === null || !text.startsWith("gitdir:")) return false;
    const rawDir = text.slice("gitdir:".length).trim().split(/\r?\n/u)[0]?.trim() ?? "";
    if (rawDir.length === 0) return false;
    const pointed = NodePath.isAbsolute(rawDir) ? rawDir : NodePath.resolve(worktree, rawDir);
    const [pointedKey, expectedKey] = yield* Effect.all([
      canonicalizeMaybeMissingPath(pointed),
      canonicalizeMaybeMissingPath(expectedAdminDir),
    ]);
    return pointedKey === expectedKey;
  });

/** True when Git's worktree registry still lists `worktree` on `refs/heads/<branch>` and unlocked. */
export const isUnlockedRegisteredVibeWorktree = (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly worktree: string;
    readonly branch: string;
  },
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const listed = yield* git
      .run(input.root, ["worktree", "list", "--porcelain", "-z"])
      .pipe(Effect.orElseSucceed((): GitRunResult => ({ exitCode: 1, stdout: "", stderr: "" })));
    if (listed.exitCode !== 0 || listed.stdoutTruncated) return false;
    const targetKey = yield* canonicalizeMaybeMissingPath(input.worktree);
    const expectedBranch = `branch refs/heads/${input.branch}`;
    for (const block of listed.stdout.split("\0\0")) {
      const fields = block.split("\0");
      const wtField = fields[0] ?? "";
      if (!wtField.startsWith("worktree ")) continue;
      const entryPath = wtField.slice("worktree ".length);
      if ((yield* canonicalizeMaybeMissingPath(entryPath)) !== targetKey) continue;
      if (!fields.includes(expectedBranch)) return false;
      if (fields.some((f) => /^locked(?: |$)/u.test(f))) return false;
      return true;
    }
    return false;
  });

const remnantDirectoryIdentity = (
  worktree: string,
  expectDotGit: boolean,
): Effect.Effect<string | null> =>
  Effect.tryPromise(async () => {
    const dir = await NodeFSP.lstat(worktree, { bigint: true });
    if (!dir.isDirectory() || dir.isSymbolicLink()) return null;
    if (!expectDotGit) {
      try {
        await NodeFSP.lstat(NodePath.join(worktree, ".git"));
        return null;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      }
      return `${dir.dev}:${dir.ino}:no-dotgit`;
    }
    const file = await NodeFSP.lstat(NodePath.join(worktree, ".git"), { bigint: true });
    if (!file.isFile() || file.isSymbolicLink()) return null;
    return `${dir.dev}:${dir.ino}:${file.dev}:${file.ino}:${file.ctimeNs}`;
  }).pipe(Effect.orElseSucceed(() => null));

/**
 * Removes a worktree directory's contents before deleting `.git` and the root
 * directory itself. Keeping `.git` until last ensures that if a transient OS
 * file lock aborts removal halfway, the checkout's `gitdir:` pointer and inode
 * identity remain intact for subsequent retry sweeps.
 */
async function removeWorktreeDirectoryPreservingDotGitLast(worktree: string): Promise<void> {
  let entries: Array<string>;
  try {
    entries = await NodeFSP.readdir(worktree);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  let firstError: unknown = null;
  for (const entry of entries) {
    if (entry === ".git") continue;
    try {
      await NodeFSP.rm(NodePath.join(worktree, entry), { recursive: true, force: true });
    } catch (error) {
      if (firstError === null) firstError = error;
    }
  }
  if (firstError !== null) {
    throw firstError;
  }
  await NodeFSP.rm(worktree, { recursive: true, force: true });
}

/**
 * `git worktree prune` has no path filter, so it runs only when no other
 * prunable registration sits under a missing folder: a disconnected drive
 * must never lose its checkouts' registrations. `except` names a checkout
 * whose own folder is known to be gone. Returns whether the prune ran.
 */
export const pruneWorktreeRegistrationsSafely = (
  git: VibeGitRunner,
  root: string,
  except: string | null = null,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const listed = yield* git.run(root, ["worktree", "list", "--porcelain", "-z"]);
    if (listed.exitCode !== 0 || listed.stdoutTruncated) return false;
    const target = except === null ? null : yield* canonicalizeMaybeMissingPath(except);
    for (const registration of parseWorktreeRegistrations(listed.stdout)) {
      if (registration.isMain || registration.lockReason !== null || !registration.prunable)
        continue;
      if (target !== null && (yield* canonicalizeMaybeMissingPath(registration.path)) === target)
        continue;
      const parentPresent = yield* Effect.tryPromise(() =>
        NodeFSP.stat(NodePath.dirname(registration.path)),
      ).pipe(
        Effect.map((info) => info.isDirectory()),
        Effect.orElseSucceed(() => false),
      );
      if (!parentPresent) return false;
    }
    yield* git.run(root, ["worktree", "prune"]);
    return true;
  }).pipe(Effect.orElseSucceed(() => false));

const removeWorktreeDirectoryShellWithRetries = (
  git: VibeGitRunner,
  input: RemovalGuard & {
    readonly root: string;
    readonly worktree: string;
    readonly expectedAdminDir?: string | null;
    readonly allowMissingDotGit?: boolean;
    readonly retryDelaysMs: ReadonlyArray<number>;
  },
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const resolvedRoot = NodePath.resolve(input.root);
    const resolvedWorktree = NodePath.resolve(input.worktree);
    if (resolvedWorktree === resolvedRoot) return false;
    const withLock = input.withRemovalLock ?? ((eff) => eff);
    for (let attempt = 0; attempt <= input.retryDelaysMs.length; attempt += 1) {
      if (attempt > 0) {
        const delayMs = input.retryDelaysMs[attempt - 1] ?? 0;
        yield* waitRetryDelay(delayMs);
      }
      const outcome = yield* withLock(
        Effect.gen(function* () {
          if (input.stillInactive && !(yield* input.stillInactive)) {
            return "aborted" as const;
          }
          if (!(yield* pathExistsOnDisk(resolvedWorktree))) {
            yield* pruneWorktreeRegistrationsSafely(git, input.root);
            return "removed" as const;
          }
          const stillRegistered = yield* isVibeWorktreeOfRepository(
            git,
            input.root,
            resolvedWorktree,
          ).pipe(Effect.orElseSucceed(() => true));
          if (stillRegistered) return "aborted" as const;
          const hasDotGit = yield* pathExistsOnDisk(NodePath.join(resolvedWorktree, ".git"));
          if (hasDotGit) {
            if (
              !input.expectedAdminDir ||
              !(yield* dotGitPointsToAdminDir(resolvedWorktree, input.expectedAdminDir))
            ) {
              return "aborted" as const;
            }
          } else if (input.allowMissingDotGit !== true) {
            return "aborted" as const;
          }
          yield* Effect.tryPromise(() =>
            removeWorktreeDirectoryPreservingDotGitLast(resolvedWorktree),
          ).pipe(Effect.ignoreCause({ log: false }));
          if (!(yield* pathExistsOnDisk(resolvedWorktree))) {
            yield* pruneWorktreeRegistrationsSafely(git, input.root);
            return "removed" as const;
          }
          return "retry" as const;
        }),
      );
      if (outcome === "removed") return true;
      if (outcome === "aborted") return false;
    }
    return !(yield* pathExistsOnDisk(resolvedWorktree));
  });

const deleteVibeBranchAfterWorktreeRemoval = (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly branch: string;
    readonly forceBranchHead?: string;
  },
): Effect.Effect<{ readonly deleted: boolean; readonly note: string | null }, VibeGitError> =>
  Effect.gen(function* () {
    if (input.forceBranchHead) {
      const ref = `refs/heads/${input.branch}`;
      const worktrees = yield* git.run(input.root, ["worktree", "list", "--porcelain"]);
      if (
        worktrees.exitCode !== 0 ||
        worktrees.stdoutTruncated ||
        parseWorktreeList(worktrees.stdout).some((entry) => entry.branch === ref)
      ) {
        return {
          deleted: false,
          note: `Kept the branch ${input.branch} because exclusive ownership could not be verified.`,
        };
      }
      const deleted = yield* git.run(input.root, [
        "update-ref",
        "--no-deref",
        "-d",
        ref,
        input.forceBranchHead,
      ]);
      if (deleted.exitCode === 0) return { deleted: true, note: null };
      if ((yield* localBranchHead(git, input.root, input.branch)) === null) {
        return { deleted: true, note: null };
      }
      return { deleted: false, note: `Kept the branch ${input.branch}: ${brief(deleted)}` };
    }
    const deleted = yield* git.run(input.root, ["branch", "--delete", "--", input.branch]);
    if (deleted.exitCode === 0) return { deleted: true, note: null };
    if ((yield* localBranchHead(git, input.root, input.branch)) === null) {
      return { deleted: true, note: null };
    }
    return { deleted: false, note: `Kept the branch ${input.branch}: ${brief(deleted)}` };
  });

/**
 * Deletes a checkout folder Git no longer lists, after `inspection.confirm`
 * passes under the removal lock, then prunes its registration and settles the
 * branch: deleted only when the inspection proved it merged.
 */
const removeUnregisteredCheckout = (
  git: VibeGitRunner,
  input: RemovalGuard & {
    readonly root: string;
    readonly worktree: string;
    readonly branch: string;
    readonly inspection: PreparedCleanup;
    readonly remnant: NonNullable<PreparedCleanup["unregisteredRemnant"]>;
    readonly retryDelaysMs: ReadonlyArray<number>;
  },
): Effect.Effect<
  | { readonly ok: true; readonly result: VibeItemCleanupResult }
  | { readonly ok: false; readonly reason: string },
  VibeGitError
> =>
  Effect.gen(function* () {
    const resolvedRoot = NodePath.resolve(input.root);
    const resolvedWorktree = NodePath.resolve(input.worktree);
    const firstAttempt = yield* guardedRemove(
      input,
      () =>
        Effect.gen(function* () {
          if (resolvedWorktree === resolvedRoot) {
            return { exitCode: 1, stdout: "", stderr: "Refused to remove repository root." };
          }
          const rmResult = yield* Effect.tryPromise(() =>
            removeWorktreeDirectoryPreservingDotGitLast(resolvedWorktree),
          ).pipe(Effect.result);
          if (!(yield* pathExistsOnDisk(resolvedWorktree))) {
            yield* pruneWorktreeRegistrationsSafely(git, input.root);
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          const detail =
            rmResult._tag === "Failure"
              ? String(rmResult.failure)
              : "Directory not empty after removal attempt";
          return { exitCode: 1, stdout: "", stderr: detail };
        }),
      input.inspection.confirm,
    );
    if (!firstAttempt) {
      return {
        ok: false as const,
        reason:
          "Activity, checkout identity or cache safety could not be verified. Cleanup deferred.",
      };
    }
    if (firstAttempt.exitCode !== 0) {
      if (!isTransientWorktreeRemovalError(firstAttempt)) {
        return { ok: false as const, reason: brief(firstAttempt) };
      }
      const cleaned = yield* removeWorktreeDirectoryShellWithRetries(git, {
        ...input,
        expectedAdminDir: input.remnant.expectedAdminDir,
        allowMissingDotGit: input.remnant.allowMissingDotGit,
        retryDelaysMs: input.retryDelaysMs,
      });
      if (!cleaned) {
        return {
          ok: false as const,
          reason: `Temporary file lock prevented removal (${brief(firstAttempt)}). Cleanup will retry automatically.`,
        };
      }
    }
    yield* dropShippedIndexCaches(input.inspection.comparisonCaches);
    if (input.inspection.keepBranch) {
      return {
        ok: true as const,
        result: {
          worktreeRemoved: true,
          branchDeleted: false,
          notes: [
            `Kept the branch ${input.inspection.keepBranch} because it has commits that are not on the target branch.`,
          ],
        },
      };
    }
    const branchResult = yield* deleteVibeBranchAfterWorktreeRemoval(git, {
      root: input.root,
      branch: input.branch,
      ...(input.inspection.forceBranchHead
        ? { forceBranchHead: input.inspection.forceBranchHead }
        : {}),
    });
    return {
      ok: true as const,
      result: {
        worktreeRemoved: true,
        branchDeleted: branchResult.deleted,
        notes: branchResult.note ? [branchResult.note] : [],
      },
    };
  });

/**
 * Settles the branch of a Done item whose checkout folder is already gone.
 * Git's registration of the missing folder is pruned first, but only when no
 * other prunable registration sits under a missing folder: `git worktree
 * prune` has no path filter, and a disconnected drive must never lose its
 * checkouts' registrations. The branch is deleted only when the target
 * contains its tip.
 */
export const releaseMissingCheckoutBranch = Effect.fn("releaseMissingCheckoutBranch")(function* (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly worktree: string;
    readonly branch: string;
    readonly baseBranch: string;
  },
): Effect.fn.Return<
  { readonly deleted: boolean; readonly note: string | null; readonly retry: boolean },
  VibeGitError
> {
  if (!input.branch.startsWith("vibe/")) return { deleted: false, note: null, retry: false };
  const keep = (why: string, retry = false) => ({
    deleted: false,
    note: `Kept the branch ${input.branch} because ${why}`,
    retry,
  });
  const listed = yield* git.run(input.root, ["worktree", "list", "--porcelain", "-z"]);
  if (listed.exitCode !== 0 || listed.stdoutTruncated) {
    return keep("Git could not list worktrees.", true);
  }
  const target = yield* canonicalizeMaybeMissingPath(input.worktree);
  let registered = false;
  for (const registration of parseWorktreeRegistrations(listed.stdout)) {
    if ((yield* canonicalizeMaybeMissingPath(registration.path)) === target) registered = true;
  }
  if (registered && !(yield* pruneWorktreeRegistrationsSafely(git, input.root, input.worktree))) {
    return keep("another checkout's folder is unavailable.", true);
  }
  const head = yield* localBranchHead(git, input.root, input.branch);
  if (head === null) return { deleted: false, note: null, retry: false };
  const merged = yield* git.run(input.root, [
    "merge-base",
    "--is-ancestor",
    head,
    `refs/heads/${input.baseBranch}`,
  ]);
  if (merged.exitCode === 1) return keep(`it has commits that are not on ${input.baseBranch}.`);
  if (merged.exitCode !== 0)
    return keep(`Git could not compare it with ${input.baseBranch}.`, true);
  const result = yield* deleteVibeBranchAfterWorktreeRemoval(git, {
    root: input.root,
    branch: input.branch,
    forceBranchHead: head,
  });
  return { ...result, retry: false };
});

/** Revalidate at removal time. Git's normal remove alone silently deletes ignored files. */
export const cleanUpVibeItemDetailed = Effect.fn("cleanUpVibeItemDetailed")(function* (
  git: VibeGitRunner,
  input: RemovalGuard & {
    readonly root: string;
    readonly worktree: string;
    readonly branch: string | null;
    readonly baseBranch?: string | null;
    readonly shippedCommit?: string | null;
    readonly allowIgnoredCaches?: boolean;
    readonly allowFinishedDirty?: boolean;
    readonly allowUnmergedBranch?: boolean;
    readonly retryDelaysMs?: ReadonlyArray<number>;
  },
): Effect.fn.Return<VibeItemCleanupResult, VibeGitError> {
  const keep = (reason: string) => ({
    worktreeRemoved: false,
    branchDeleted: false,
    notes: [`Kept the worktree at ${input.worktree}: ${reason}`],
  });
  if (!input.branch?.startsWith("vibe/")) return keep("Unknown branch ownership.");
  const retryDelaysMs = input.retryDelaysMs ?? DEFAULT_WORKTREE_REMOVE_RETRY_DELAYS_MS;
  const inspection = yield* prepareVibeWorktreeCleanupStatus(git, {
    ...input,
    requireMergedAncestor: true,
  });
  if (!inspection.removableCleanly) return keep(inspection.detail);
  const resolvedRoot = NodePath.resolve(input.root);
  const resolvedWorktree = NodePath.resolve(input.worktree);

  // Deferred sweep for an unregistered partial-removal remnant from an earlier
  // interrupted `git worktree remove` (e.g. a persistent Windows/OS file lock),
  // or a shipped checkout Git no longer lists that matches its shipped commit.
  if (inspection.unregisteredRemnant) {
    const removed = yield* removeUnregisteredCheckout(git, {
      ...input,
      branch: input.branch,
      inspection,
      remnant: inspection.unregisteredRemnant,
      retryDelaysMs,
    });
    return removed.ok ? removed.result : keep(removed.reason);
  }

  const beforeDotGitSnapshot = yield* Effect.tryPromise(async () => {
    const dirStat = await NodeFSP.lstat(resolvedWorktree, { bigint: true });
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;
    const dotGitPath = NodePath.join(resolvedWorktree, ".git");
    const fileStat = await NodeFSP.lstat(dotGitPath);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) return null;
    const bytes = await NodeFSP.readFile(dotGitPath);
    return { dirKey: `${dirStat.dev}:${dirStat.ino}`, bytes };
  }).pipe(Effect.orElseSucceed(() => null));

  const restoreDotGitIfUnlinked = Effect.gen(function* () {
    if (!beforeDotGitSnapshot) return;
    const currentDir = yield* Effect.tryPromise(() =>
      NodeFSP.lstat(resolvedWorktree, { bigint: true }),
    ).pipe(Effect.orElseSucceed(() => null));
    if (
      !currentDir ||
      !currentDir.isDirectory() ||
      currentDir.isSymbolicLink() ||
      `${currentDir.dev}:${currentDir.ino}` !== beforeDotGitSnapshot.dirKey
    ) {
      return;
    }
    // On Linux ext4, `git worktree remove --force` can unlink `<wt>/.git`
    // before hitting EACCES on a locked subdirectory. Restore the exact
    // gitdir pointer (`wx` = never overwrite) so retry and deferred remnant
    // checks still prove ownership of this exact directory inode.
    yield* Effect.tryPromise(() =>
      NodeFSP.writeFile(NodePath.join(resolvedWorktree, ".git"), beforeDotGitSnapshot.bytes, {
        flag: "wx",
        mode: 0o644,
      }),
    ).pipe(Effect.ignoreCause({ log: false }));
  });

  let remove = yield* guardedRemove(
    input,
    () =>
      removeWithoutLinks(
        resolvedWorktree,
        git.run(input.root, [
          "worktree",
          "remove",
          ...(inspection.requiresForce ? ["--force"] : []),
          "--",
          input.worktree,
        ]),
      ),
    inspection.confirm,
  );
  if (!remove)
    return keep(
      "Activity, checkout identity or cache safety could not be verified. Cleanup deferred.",
    );

  // Retry transient OS file-lock failures (e.g. Windows antivirus/indexer or
  // exiting build daemon handles) with short bounded backoff outside the lock.
  // Real `git worktree remove --force` deletes `<repo>/.git/worktrees/<name>`
  // before failing on a locked file, leaving `<wt>/.git` pointing to that
  // captured admin dir; handle both registered and unregistered partial states.
  let removedViaShellFallback = false;
  if (remove.exitCode !== 0 && isTransientWorktreeRemovalError(remove)) {
    yield* restoreDotGitIfUnlinked;
    const expectedRef = `refs/heads/${input.branch}`;
    const allowForceRetry = inspection.requiresForce === true || input.allowFinishedDirty === true;
    const withLock = input.withRemovalLock ?? ((eff) => eff);
    for (const delayMs of retryDelaysMs) {
      yield* waitRetryDelay(delayMs);
      const retryOutcome = yield* withLock(
        Effect.gen(function* () {
          if (input.stillInactive && !(yield* input.stillInactive)) {
            return { kind: "aborted" as const };
          }
          if (!(yield* pathExistsOnDisk(input.worktree))) {
            yield* pruneWorktreeRegistrationsSafely(git, input.root, input.worktree);
            return { kind: "shell-removed" as const };
          }
          const hasDotGit = yield* pathExistsOnDisk(NodePath.join(input.worktree, ".git"));
          const belongs = hasDotGit
            ? yield* isVibeWorktreeOfRepository(git, input.root, input.worktree).pipe(
                Effect.orElseSucceed(() => false),
              )
            : false;
          if (belongs && hasDotGit) {
            const ref = yield* git.run(input.worktree, ["symbolic-ref", "--quiet", "HEAD"]);
            if (ref.exitCode !== 0 || ref.stdout.trim() !== expectedRef) {
              return { kind: "aborted" as const };
            }
            if (inspection.initialHead) {
              const head = yield* git.run(input.worktree, ["rev-parse", "--verify", "HEAD"]);
              if (
                head.exitCode !== 0 ||
                head.stdoutTruncated ||
                head.stdout.trim() !== inspection.initialHead
              ) {
                return { kind: "aborted" as const };
              }
            }
            const next = yield* removeWithoutLinks(
              resolvedWorktree,
              git.run(input.root, [
                "worktree",
                "remove",
                ...(allowForceRetry ? ["--force"] : []),
                "--",
                input.worktree,
              ]),
            );
            return { kind: "git" as const, result: next };
          }

          // Unregistered after our own Attempt 1 (admin dir or .git removed before lock error).
          if (resolvedWorktree === resolvedRoot) return { kind: "aborted" as const };
          if (hasDotGit) {
            if (
              !inspection.adminDir ||
              !(yield* dotGitPointsToAdminDir(input.worktree, inspection.adminDir))
            ) {
              return { kind: "aborted" as const };
            }
          }
          yield* Effect.tryPromise(() =>
            removeWorktreeDirectoryPreservingDotGitLast(resolvedWorktree),
          ).pipe(Effect.ignoreCause({ log: false }));
          if (!(yield* pathExistsOnDisk(resolvedWorktree))) {
            yield* pruneWorktreeRegistrationsSafely(git, input.root, input.worktree);
            return { kind: "shell-removed" as const };
          }
          return { kind: "shell-retry" as const };
        }),
      );
      if (retryOutcome.kind === "aborted") {
        return keep(
          "Activity or checkout ownership changed during removal retry. Cleanup deferred.",
        );
      }
      if (retryOutcome.kind === "shell-removed") {
        removedViaShellFallback = true;
        break;
      }
      if (retryOutcome.kind === "shell-retry") {
        continue;
      }
      remove = retryOutcome.result;
      if (remove.exitCode === 0 || !isTransientWorktreeRemovalError(remove)) {
        break;
      }
      yield* restoreDotGitIfUnlinked;
    }
  }

  if (!removedViaShellFallback && remove.exitCode !== 0) {
    if (isTransientWorktreeRemovalError(remove)) {
      return keep(
        `Temporary file lock prevented removal (${brief(remove)}). Cleanup will retry automatically.`,
      );
    }
    return keep(brief(remove));
  }

  // Windows can occasionally leave an empty or partially-removed shell directory
  // behind after `git worktree remove` unregisters the worktree.
  if (yield* pathExistsOnDisk(input.worktree)) {
    const cleanedShell = yield* removeWorktreeDirectoryShellWithRetries(git, {
      ...input,
      expectedAdminDir: inspection.adminDir ?? null,
      allowMissingDotGit: true,
      retryDelaysMs,
    });
    if (!cleanedShell) {
      return keep(
        "Temporary file lock kept the leftover worktree directory on disk. Cleanup will retry automatically.",
      );
    }
  }

  const branchResult = yield* deleteVibeBranchAfterWorktreeRemoval(git, {
    root: input.root,
    branch: input.branch,
    ...(inspection.forceBranchHead ? { forceBranchHead: inspection.forceBranchHead } : {}),
  });
  return {
    worktreeRemoved: true,
    branchDeleted: branchResult.deleted,
    notes: branchResult.note ? [branchResult.note] : [],
  };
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
  /** The checkout folder is gone while its parent folder is present. */
  readonly checkoutMissing?: boolean;
  readonly reason: VibeKeptWorktreeReason | null;
  /** What keeps it, set where that is decided. Null when cleanup can remove it. */
  readonly cause: VibeKnownKeptWorktreeCause | null;
  readonly ignoredFileCount?: number;
  readonly discard?: { readonly token: string; readonly head: string };
  readonly detail: string;
  readonly dirtyFiles: ReadonlyArray<string>;
  readonly dirtyFileCount: number;
}

const MAX_DIRTY_FILES_SAMPLE = 8;

type CleanupInput = {
  readonly root: string;
  readonly worktree: string;
  readonly baseBranch?: string | null;
  readonly requireMergedAncestor?: boolean;
  readonly shippedCommit?: string | null;
  readonly allowIgnoredCaches?: boolean;
  readonly allowFinishedDirty?: boolean;
  readonly allowUnmergedBranch?: boolean;
  readonly stillInactive?: Effect.Effect<boolean>;
  readonly branch?: string | null;
  readonly ownerId?: string;
};

export const inspectVibeWorktreeCleanupStatus = Effect.fn("inspectVibeWorktreeCleanupStatus")(
  function* (
    git: VibeGitRunner,
    input: CleanupInput,
  ): Effect.fn.Return<VibeWorktreeCleanupInspection, VibeGitError> {
    const {
      confirm,
      requiresForce: _requiresForce,
      forceBranchHead: _forceBranchHead,
      adminDir: _adminDir,
      initialHead: _initialHead,
      unregisteredRemnant: _unregisteredRemnant,
      keepBranch: _keepBranch,
      comparisonCaches: _comparisonCaches,
      sensitiveRecheck: _sensitiveRecheck,
      ...inspection
    } = yield* prepareVibeWorktreeCleanupStatus(git, input);
    if (
      inspection.removableCleanly &&
      input.stillInactive &&
      (!(yield* input.stillInactive) || !confirm || !(yield* confirm))
    ) {
      return {
        ...inspection,
        removableCleanly: false,
        reason: "remove-failed",
        cause: "rechecking",
        detail: "The checkout changed or cache activity could not be ruled out. Cleanup deferred.",
      };
    }
    return inspection;
  },
);

// A removal plan stays on the server. Inventory never exposes its check.
type PreparedCleanup = VibeWorktreeCleanupInspection & {
  readonly confirm?: Effect.Effect<boolean, VibeGitError>;
  readonly requiresForce?: boolean;
  readonly forceBranchHead?: string;
  /** Remove the directory but leave the branch, whose commits are not on the target. */
  readonly keepBranch?: string;
  readonly adminDir?: string;
  readonly initialHead?: string;
  readonly unregisteredRemnant?: {
    readonly expectedAdminDir: string | null;
    readonly allowMissingDotGit: boolean;
  };
  /** Cached comparison indexes to drop once the directory is gone. */
  readonly comparisonCaches?: ReadonlyArray<string>;
  /**
   * Set by the shipped comparison when its whole-folder walk found no local
   * sensitive file, with the same walk to repeat under the removal lock.
   */
  readonly sensitiveRecheck?: Effect.Effect<boolean, VibeGitError>;
};

const prepareUnregisteredRemnantCleanup = Effect.fn("vibeGit.prepareUnregisteredRemnantCleanup")(
  function* (
    git: VibeGitRunner,
    input: CleanupInput,
  ): Effect.fn.Return<PreparedCleanup | null, VibeGitError> {
    if (
      input.allowFinishedDirty !== true ||
      !input.stillInactive ||
      !input.branch?.startsWith("vibe/")
    ) {
      return null;
    }
    const resolvedRoot = NodePath.resolve(input.root);
    const resolvedWorktree = NodePath.resolve(input.worktree);
    if (resolvedWorktree === resolvedRoot) return null;

    const uncertain = (
      detail: string,
      cause: VibeKnownKeptWorktreeCause = "unknown",
    ): PreparedCleanup => ({
      removableCleanly: false,
      reason: "remove-failed",
      cause,
      detail,
      dirtyFiles: [],
      dirtyFileCount: 0,
    });

    const hasDotGit = yield* pathExistsOnDisk(NodePath.join(input.worktree, ".git"));
    let expectedAdminDir: string | null = null;
    if (hasDotGit) {
      const rootCommonKeys = yield* resolveGitCommonDirKeysOnDisk(input.root);
      const classified = yield* classifyCandidateRepoOwnership(rootCommonKeys, input.worktree);
      if (
        classified.ownership !== "this-repo-pruned" ||
        classified.pointedAdminDir === null ||
        NodePath.basename(NodePath.dirname(classified.pointedAdminDir)) !== "worktrees"
      ) {
        return null;
      }
      expectedAdminDir = classified.pointedAdminDir;
    } else {
      const entries = yield* Effect.tryPromise(() => NodeFSP.readdir(input.worktree)).pipe(
        Effect.result,
      );
      if (entries._tag === "Failure") {
        return uncertain(
          "Temporary file lock or permissions prevented inspecting leftover worktree directory. Cleanup will retry automatically.",
          "rechecking",
        );
      }
      if (entries.success.length > 0) {
        const registered = yield* isUnlockedRegisteredVibeWorktree(git, {
          root: input.root,
          worktree: input.worktree,
          branch: input.branch,
        });
        if (!registered) return null;
      }
    }

    if (!(yield* input.stillInactive)) {
      return uncertain("Could not verify inactivity.");
    }
    const beforeIdentity = yield* remnantDirectoryIdentity(input.worktree, hasDotGit);
    if (!beforeIdentity) {
      return uncertain("Could not verify leftover worktree directory metadata.");
    }

    const targetBranch = input.baseBranch?.trim() || null;
    const targetRef = targetBranch ? `refs/heads/${targetBranch}` : "HEAD";
    const branchHead = yield* localBranchHead(git, input.root, input.branch);
    let forceBranchHead: string | undefined;
    if (branchHead !== null && input.requireMergedAncestor) {
      const merged = yield* git.run(input.root, [
        "merge-base",
        "--is-ancestor",
        branchHead,
        targetRef,
      ]);
      if (merged.exitCode !== 0 && merged.exitCode !== 1) {
        return uncertain("Could not verify whether the recorded target contains this branch.");
      }
      if (merged.exitCode === 1) {
        if (input.allowUnmergedBranch !== true) {
          return {
            removableCleanly: false,
            reason: "unmerged-commits",
            cause: "unlanded-commits",
            detail: `Branch has commits not yet merged into ${targetBranch ?? "HEAD"}.`,
            dirtyFiles: [],
            dirtyFileCount: 0,
          };
        }
        forceBranchHead = branchHead;
      } else if (input.shippedCommit) {
        if (
          !objectId.test(input.shippedCommit) ||
          !targetBranch ||
          (yield* git.run(input.root, [
            "merge-base",
            "--is-ancestor",
            branchHead,
            input.shippedCommit,
          ])).exitCode !== 0 ||
          (yield* git.run(input.root, [
            "merge-base",
            "--is-ancestor",
            input.shippedCommit,
            `refs/heads/${targetBranch}`,
          ])).exitCode !== 0
        ) {
          return uncertain("Could not verify the shipped commit against this checkout and target.");
        }
      }
    }

    const sensitiveCheck = yield* Effect.tryPromise(() =>
      findSensitiveFilesInDirectory(input.worktree),
    ).pipe(Effect.result);
    if (sensitiveCheck._tag === "Failure") {
      return uncertain(
        "Temporary file lock or unreadable directory prevented inspecting leftover worktree. Cleanup will retry automatically.",
        "rechecking",
      );
    }
    if (sensitiveCheck.success.length > 0) {
      return {
        removableCleanly: false,
        reason: "uncommitted-changes",
        cause: "sensitive-files",
        detail:
          "Sensitive local files (such as .env or credentials) are preserved from automatic cleanup.",
        dirtyFiles: [...sensitiveCheck.success],
        dirtyFileCount: sensitiveCheck.success.length,
      };
    }

    const capturedAdminDir = expectedAdminDir;
    const capturedBranch = input.branch;
    const confirmRemnant = Effect.gen(function* () {
      if ((yield* remnantDirectoryIdentity(input.worktree, hasDotGit)) !== beforeIdentity) {
        return false;
      }
      if (
        yield* isVibeWorktreeOfRepository(git, input.root, input.worktree).pipe(
          Effect.orElseSucceed(() => true),
        )
      ) {
        return false;
      }
      if (hasDotGit) {
        if (!capturedAdminDir || !(yield* dotGitPointsToAdminDir(input.worktree, capturedAdminDir)))
          return false;
      }
      if (branchHead !== null) {
        if ((yield* localBranchHead(git, input.root, capturedBranch)) !== branchHead) return false;
      }
      return true;
    });

    return {
      confirm: confirmRemnant,
      unregisteredRemnant: {
        expectedAdminDir: capturedAdminDir,
        allowMissingDotGit: !hasDotGit,
      },
      ...(forceBranchHead ? { forceBranchHead } : {}),
      removableCleanly: true,
      reason: null,
      cause: null,
      detail:
        "Interrupted removal of a finished Vibe checkout. Cleanup finishes removing this automatically.",
      dirtyFiles: [],
      dirtyFileCount: 0,
    };
  },
);

// Comparing a large checkout hashes every file once. The refreshed index is
// kept, so the next sweep only re-reads files whose stat data changed, as Git
// does for a registered checkout.
const SHIPPED_INDEX_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const SHIPPED_COMPARE_TIMEOUT_MS = 10 * 60_000;
const SHIPPED_COMPARE_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const SHIPPED_SENSITIVE_SCAN_MAX_ENTRIES = 500_000;
const SHIPPED_SENSITIVE_SCAN_MAX_MATCHES = 256;
const SHIPPED_SIGNATURE_STAT_LIMIT = 4096;
// The repository's sparse, split-index and monitor settings describe its own
// checkouts, never this private index. Sparse patterns would hide edits.
const SHIPPED_COMPARE_CONFIG = [
  "-c",
  "core.sparseCheckout=false",
  "-c",
  "core.sparseCheckoutCone=false",
  "-c",
  "index.sparse=false",
  "-c",
  "core.splitIndex=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
];

const shippedIndexCacheDirectory = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  return yield* Effect.tryPromise(async () => {
    const directory = NodePath.join(NodeOS.tmpdir(), "solla-vibe-shipped-index");
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await NodeFSP.lstat(directory);
    // A shared POSIX temp folder: never reuse a directory someone else controls.
    // Windows has no uid here, but its temp folder is per-user already.
    if (!info.isDirectory() || info.isSymbolicLink()) return null;
    const uid = process.getuid?.();
    if (uid !== undefined && (info.uid !== uid || (info.mode & 0o022) !== 0)) return null;
    for (const entry of await NodeFSP.readdir(directory)) {
      const path = NodePath.join(directory, entry);
      const stat = await NodeFSP.lstat(path).catch(() => null);
      if (stat && now - stat.mtimeMs > SHIPPED_INDEX_CACHE_MAX_AGE_MS) {
        await NodeFSP.rm(path, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    return directory;
  }).pipe(Effect.orElseSucceed(() => null));
});

const shippedIndexCachePath = (cacheDir: string, worktree: string, commit: string) =>
  NodePath.join(
    cacheDir,
    `${NodeCrypto.createHash("sha256").update(`${worktree}\0${commit}`).digest("hex").slice(0, 40)}.index`,
  );

const dropShippedIndexCaches = (paths: ReadonlyArray<string> | undefined) =>
  Effect.forEach(
    paths ?? [],
    (path) => Effect.promise(() => NodeFSP.rm(path, { force: true }).catch(() => undefined)),
    { discard: true },
  );

const splitNul = (text: string) => text.split("\0").filter((entry) => entry.length > 0);

/**
 * Compares a directory with a commit through a private index. Never registers
 * the directory or touches the repository's own index, HEAD or refs. Returns
 * null when Git cannot answer.
 */
const compareDirectoryWithCommit = (
  git: VibeGitRunner,
  input: {
    readonly commonDir: string;
    readonly worktree: string;
    readonly commit: string;
    readonly cacheDir: string | null;
  },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const scratch = yield* Effect.acquireRelease(
        Effect.tryPromise(() =>
          NodeFSP.mkdtemp(NodePath.join(input.cacheDir ?? NodeOS.tmpdir(), "compare-")),
        ),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const index = NodePath.join(scratch, "index");
      const cached = input.cacheDir
        ? shippedIndexCachePath(input.cacheDir, input.worktree, input.commit)
        : null;
      const env = {
        GIT_DIR: input.commonDir,
        GIT_WORK_TREE: input.worktree,
        GIT_INDEX_FILE: index,
      };
      const run = (args: ReadonlyArray<string>) =>
        git.run(input.worktree, [...SHIPPED_COMPARE_CONFIG, ...args], {
          env,
          timeoutMs: SHIPPED_COMPARE_TIMEOUT_MS,
          maxOutputBytes: SHIPPED_COMPARE_MAX_OUTPUT_BYTES,
        });
      const ok = (result: GitRunResult) => result.exitCode === 0 && !result.stdoutTruncated;
      const build = Effect.gen(function* () {
        yield* Effect.promise(() => NodeFSP.rm(index, { force: true }));
        if (!ok(yield* run(["read-tree", input.commit]))) return false;
        return ok(yield* run(["update-index", "-q", "--refresh"]));
      });
      const reused =
        cached !== null &&
        (yield* Effect.tryPromise(() => copyGitIndexPreservingTimestamps(cached, index)).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ));
      // A damaged cached index is rebuilt rather than trusted.
      const ready = reused
        ? ok(yield* run(["update-index", "-q", "--refresh"])) || (yield* build)
        : yield* build;
      if (!ready) return null;
      const changes = yield* run(["diff-files", "-z", "--name-status"]);
      const untracked = yield* run([
        "ls-files",
        "-z",
        "--others",
        "--exclude-standard",
        "--directory",
        "--no-empty-directory",
      ]);
      const ignored = yield* run([
        "ls-files",
        "-z",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
      ]);
      if (!ok(changes) || !ok(untracked) || !ok(ignored)) return null;
      const fields = splitNul(changes.stdout);
      if (fields.length % 2 !== 0) return null;
      const changed: Array<string> = [];
      for (let i = 0; i < fields.length; i += 2) {
        // A deleted file holds nothing the commit does not already keep.
        if (!fields[i]!.startsWith("D")) changed.push(fields[i + 1]!);
      }
      if (cached !== null) {
        yield* Effect.tryPromise(() => NodeFSP.rename(index, cached)).pipe(
          Effect.ignoreCause({ log: false }),
        );
      }
      return {
        changed,
        untracked: splitNul(untracked.stdout),
        ignored: [...new Set(splitNul(ignored.stdout))],
        cache: cached,
      };
    }),
  ).pipe(Effect.orElseSucceed(() => null));

/** What an unregistered checkout holds that no kept commit does. */
interface ShippedContentComparison {
  /** Edited tracked files and untracked paths matching no baseline. Directories end in "/". */
  readonly unique: ReadonlyArray<string>;
  readonly untracked: ReadonlyArray<string>;
  readonly ignored: ReadonlyArray<string>;
  /** Changes whenever the checkout's differences change. Rechecks compare it. */
  readonly signature: string;
  readonly caches: ReadonlyArray<string>;
}

/**
 * A path is unique only if it differs from every baseline. Each comparison
 * lists every deviation (collapsed directories end in "/"), so a path survives
 * a later baseline when that baseline also reports it, a directory above it,
 * or anything inside it.
 */
const compareShippedCheckout = (
  git: VibeGitRunner,
  input: {
    readonly commonDir: string;
    readonly worktree: string;
    readonly baselines: ReadonlyArray<string>;
    readonly cacheDir: string | null;
  },
): Effect.Effect<ShippedContentComparison | null> =>
  Effect.gen(function* () {
    let unique: ReadonlyArray<string> | null = null;
    let untracked: ReadonlyArray<string> = [];
    let ignored: ReadonlyArray<string> = [];
    const caches: Array<string> = [];
    for (const commit of input.baselines) {
      const result = yield* compareDirectoryWithCommit(git, { ...input, commit });
      if (result === null) return null;
      if (result.cache) caches.push(result.cache);
      const differing = [...result.changed, ...result.untracked];
      if (unique === null) {
        unique = differing;
        untracked = result.untracked;
        ignored = result.ignored;
      } else {
        unique = unique.filter((path) =>
          differing.some(
            (other) =>
              other === path ||
              (other.endsWith("/") && path.startsWith(other)) ||
              (path.endsWith("/") && other.startsWith(path)),
          ),
        );
      }
      if (unique.length === 0) break;
    }
    const sorted = [...(unique ?? [])].sort();
    // Names alone miss an edit to a file that already differed, so the
    // signature also covers each differing path's size, change time and inode.
    const stamps = yield* Effect.forEach(sorted.slice(0, SHIPPED_SIGNATURE_STAT_LIMIT), (path) =>
      Effect.tryPromise(() =>
        NodeFSP.lstat(NodePath.join(input.worktree, path), { bigint: true }),
      ).pipe(
        Effect.map((info) => `${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.ino}`),
        Effect.orElseSucceed(() => "missing"),
      ),
    );
    return {
      unique: sorted,
      untracked,
      ignored,
      signature: NodeCrypto.createHash("sha256")
        .update([...sorted, "\0", ...stamps, "\0", ...[...ignored].sort()].join("\0"))
        .digest("hex"),
      caches,
    };
  });

type UnregisteredDotGit =
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable" }
  | { readonly kind: "pointer"; readonly pointed: string | null }
  | { readonly kind: "foreign" };

/**
 * Reads a leftover checkout's `.git` without trusting it. A directory, a link
 * or a pointer into a Git directory that still exists elsewhere means another
 * repository owns the folder. A pointer to nothing proves nothing either way.
 */
const classifyUnregisteredDotGit = (
  rootCommonKeys: ReadonlySet<string>,
  worktree: string,
): Effect.Effect<UnregisteredDotGit> =>
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    const dotGit = NodePath.join(worktree, ".git");
    const stat = yield* Effect.tryPromise(() => NodeFSP.lstat(dotGit)).pipe(Effect.result);
    if (stat._tag === "Failure") {
      return isMissingPathError(stat.failure)
        ? { kind: "missing" as const }
        : { kind: "unreadable" as const };
    }
    if (!stat.success.isFile()) return { kind: "foreign" as const };
    const classified = yield* classifyCandidateRepoOwnership(rootCommonKeys, worktree);
    if (classified.ownership === "this-repo" || classified.ownership === "this-repo-pruned") {
      return { kind: "pointer" as const, pointed: classified.pointedAdminDir };
    }
    const pointed = classified.pointedAdminDir;
    if (pointed === null) return { kind: "pointer" as const, pointed: null };
    const owner =
      NodePath.basename(NodePath.dirname(pointed)) === "worktrees"
        ? NodePath.dirname(NodePath.dirname(pointed))
        : pointed;
    if (rootCommonKeys.has(normalizeWorktreePathKey(owner, platform))) {
      return { kind: "pointer" as const, pointed };
    }
    if ((yield* pathExistsOnDisk(pointed)) || (yield* pathExistsOnDisk(owner))) {
      return { kind: "foreign" as const };
    }
    return { kind: "pointer" as const, pointed };
  });

const UNREGISTERED_FOREIGN_DETAIL =
  "This folder holds a different Git repository, so cleanup never removes it. Move or delete it yourself if you no longer need it.";

/**
 * A shipped Done item's checkout that Git no longer lists: its admin entry was
 * pruned, or its `.git` file is gone or stale. The board record ties the path
 * to the item. The checkout is compared with the shipped commit (and the
 * branch tip, if any) through a private index. It is removed automatically
 * only when nothing in it is unique and no sensitive file is present;
 * otherwise it becomes a reviewed row the owner can discard. Returns null when
 * this does not apply.
 */
const prepareUnregisteredShippedCheckout = Effect.fn("vibeGit.prepareUnregisteredShippedCheckout")(
  function* (
    git: VibeGitRunner,
    input: CleanupInput,
  ): Effect.fn.Return<PreparedCleanup | null, VibeGitError> {
    const shipped = input.shippedCommit ?? null;
    const targetBranch = input.baseBranch?.trim() || null;
    const branch = input.branch ?? null;
    if (
      input.allowFinishedDirty !== true ||
      !input.stillInactive ||
      !branch?.startsWith("vibe/") ||
      shipped === null ||
      !objectId.test(shipped) ||
      targetBranch === null
    ) {
      return null;
    }
    const platform = yield* HostProcessPlatform;
    const location = yield* Effect.tryPromise(async () => {
      const info = await NodeFSP.lstat(input.worktree);
      if (!info.isDirectory() || info.isSymbolicLink()) return null;
      const [real, realParent, realRoot] = await Promise.all([
        NodeFSP.realpath(input.worktree),
        NodeFSP.realpath(NodePath.dirname(input.worktree)),
        NodeFSP.realpath(input.root),
      ]);
      return {
        real,
        expected: NodePath.join(realParent, NodePath.basename(input.worktree)),
        realRoot,
      };
    }).pipe(Effect.orElseSucceed(() => null));
    if (location === null) return null;
    const realKey = normalizeWorktreePathKey(location.real, platform);
    const rootKey = normalizeWorktreePathKey(location.realRoot, platform);
    // The folder itself is no link, and neither holds nor sits inside the repository.
    if (
      realKey !== normalizeWorktreePathKey(location.expected, platform) ||
      realKey === rootKey ||
      realKey.startsWith(`${rootKey}/`) ||
      rootKey.startsWith(`${realKey}/`)
    ) {
      return null;
    }

    const uncertain = (
      detail: string,
      cause: VibeKnownKeptWorktreeCause = "unknown",
    ): PreparedCleanup => ({
      removableCleanly: false,
      reason: "remove-failed",
      cause,
      detail,
      dirtyFiles: [],
      dirtyFileCount: 0,
    });
    const rootCommonKeys = yield* resolveGitCommonDirKeysOnDisk(input.root);
    const dotGit = yield* classifyUnregisteredDotGit(rootCommonKeys, location.real);
    if (dotGit.kind === "foreign") {
      return {
        removableCleanly: false,
        reason: "unregistered",
        cause: "unrecognized-folder",
        detail: UNREGISTERED_FOREIGN_DETAIL,
        dirtyFiles: [],
        dirtyFileCount: 0,
      };
    }
    if (dotGit.kind === "unreadable") {
      return uncertain(
        "Could not read the checkout's .git entry. Cleanup will retry.",
        "rechecking",
      );
    }
    const common = yield* git.run(input.root, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    const commonDir = firstLine(common.stdout);
    if (common.exitCode !== 0 || !NodePath.isAbsolute(commonDir)) {
      return uncertain(
        "Could not read the repository's Git directory. Cleanup will retry.",
        "rechecking",
      );
    }
    const listed = yield* git.run(input.root, ["worktree", "list", "--porcelain", "-z"]);
    if (listed.exitCode !== 0 || listed.stdoutTruncated) {
      return uncertain("Could not read Git's worktree list. Cleanup will retry.", "rechecking");
    }
    for (const registration of parseWorktreeRegistrations(listed.stdout)) {
      if (
        registration.lockReason !== null &&
        (yield* canonicalizeMaybeMissingPath(registration.path)) === realKey
      ) {
        return uncertain("Git still holds a lock on this checkout's old registration.", "git-lock");
      }
    }
    if (!(yield* input.stillInactive)) return uncertain("Could not verify inactivity.");

    const hasDotGit = dotGit.kind === "pointer";
    const identity = yield* remnantDirectoryIdentity(location.real, hasDotGit);
    if (identity === null) return uncertain("Could not verify the checkout folder's metadata.");
    const targetRef = `refs/heads/${targetBranch}`;
    const shippedCheck = yield* git.run(input.root, [
      "merge-base",
      "--is-ancestor",
      shipped,
      targetRef,
    ]);
    if (shippedCheck.exitCode !== 0 && shippedCheck.exitCode !== 1) {
      return uncertain("Could not verify the shipped commit against the target branch.");
    }
    const shippedOnTarget = shippedCheck.exitCode === 0;
    const branchHead = yield* localBranchHead(git, input.root, branch);
    let branchMerged = false;
    if (branchHead !== null) {
      const merged = yield* git.run(input.root, [
        "merge-base",
        "--is-ancestor",
        branchHead,
        targetRef,
      ]);
      if (merged.exitCode !== 0 && merged.exitCode !== 1) {
        return uncertain("Could not verify whether the target contains this branch.");
      }
      branchMerged = merged.exitCode === 0;
    }
    // Every baseline stays reachable: the shipped commit on the target, and the
    // branch tip because an unmerged branch is never deleted here.
    const baselines =
      branchHead !== null && branchHead !== shipped ? [shipped, branchHead] : [shipped];
    const cacheDir = yield* shippedIndexCacheDirectory;
    const compare = compareShippedCheckout(git, {
      commonDir,
      worktree: location.real,
      baselines,
      cacheDir,
    });
    // Walk the whole folder: Git collapses ignored and untracked directories,
    // so a secret deep inside one never shows up in the comparison's lists.
    // A walk that cannot finish means nothing is provably disposable.
    const scanSensitive = (comparison: ShippedContentComparison) =>
      Effect.gen(function* () {
        const scanFailed = (error: unknown) =>
          new VibeGitError({
            operation: "Scan checkout for sensitive files",
            detail: String(error),
          });
        const [listed, walked] = yield* Effect.all([
          Effect.tryPromise({
            try: () =>
              findSensitiveWorktreePaths(location.real, [
                ...comparison.untracked.map((path) => `?? ${path}`),
                ...comparison.ignored.map((path) => `!! ${path}`),
              ]),
            catch: scanFailed,
          }),
          Effect.tryPromise({
            try: () =>
              findAllSensitiveFilesInFolder(location.real, {
                maxEntries: SHIPPED_SENSITIVE_SCAN_MAX_ENTRIES,
                maxMatches: SHIPPED_SENSITIVE_SCAN_MAX_MATCHES,
              }),
            catch: scanFailed,
          }),
        ]);
        if (walked === null) return null;
        // A sensitive name a kept commit tracks, with no local change at or
        // around it, holds nothing that is not already in Git.
        const touched = [...comparison.unique, ...comparison.ignored];
        const candidates = walked.filter(
          (path) =>
            !listed.includes(path) &&
            !touched.some(
              (other) =>
                other === path ||
                (other.endsWith("/") && path.startsWith(other)) ||
                (path.endsWith("/") && other.startsWith(path)),
            ),
        );
        const tracked = new Set<string>();
        if (candidates.length > 0) {
          for (const commit of baselines) {
            const listedInTree = yield* git.run(input.root, [
              "--literal-pathspecs",
              "ls-tree",
              "-z",
              "--name-only",
              commit,
              "--",
              ...candidates.map((path) => path.replace(/\/$/u, "")),
            ]);
            if (listedInTree.exitCode !== 0 || listedInTree.stdoutTruncated) return null;
            for (const path of splitNul(listedInTree.stdout)) tracked.add(path);
          }
        }
        const local = walked.filter(
          (path) => !candidates.includes(path) || !tracked.has(path.replace(/\/$/u, "")),
        );
        return [...new Set([...listed, ...local])];
      }).pipe(Effect.orElseSucceed(() => null));
    const comparison = yield* compare;
    const sensitive = comparison === null ? null : yield* scanSensitive(comparison);
    const signature = comparison?.signature ?? "unavailable";

    // Directory identity alone cannot see an edited file, so every removal
    // re-runs the whole comparison under the board lock.
    const confirmWith = (requireRemovable: boolean) =>
      Effect.gen(function* () {
        if ((yield* remnantDirectoryIdentity(location.real, hasDotGit)) !== identity) return false;
        if (
          yield* isVibeWorktreeOfRepository(git, input.root, location.real).pipe(
            Effect.orElseSucceed(() => true),
          )
        ) {
          return false;
        }
        if (dotGit.kind === "pointer" && dotGit.pointed !== null) {
          if (!(yield* dotGitPointsToAdminDir(location.real, dotGit.pointed))) return false;
        }
        if ((yield* localBranchHead(git, input.root, branch)) !== branchHead) return false;
        const again = yield* compare;
        if (again === null) return !requireRemovable && comparison === null;
        if (again.signature !== signature) return false;
        if (!requireRemovable) return true;
        const latestSensitive = yield* scanSensitive(again);
        return latestSensitive !== null && latestSensitive.length === 0;
      });
    const removal = {
      unregisteredRemnant: {
        expectedAdminDir: dotGit.kind === "pointer" ? dotGit.pointed : null,
        allowMissingDotGit: !hasDotGit,
      },
      ...(branchHead !== null && branchMerged
        ? { forceBranchHead: branchHead }
        : branchHead !== null
          ? { keepBranch: branch }
          : {}),
      comparisonCaches: comparison?.caches ?? [],
      ...(comparison !== null && sensitive !== null && sensitive.length === 0
        ? {
            sensitiveRecheck: Effect.gen(function* () {
              const again = yield* compare;
              if (again === null) return false;
              const latest = yield* scanSensitive(again);
              return latest !== null && latest.length === 0;
            }),
          }
        : {}),
    };

    if (
      comparison !== null &&
      sensitive !== null &&
      shippedOnTarget &&
      comparison.unique.length === 0 &&
      sensitive.length === 0
    ) {
      return {
        ...removal,
        confirm: confirmWith(true),
        removableCleanly: true,
        reason: null,
        cause: null,
        detail:
          "No longer registered with Git, and every file matches the shipped commit. Cleanup removes this automatically.",
        dirtyFiles: [],
        dirtyFileCount: 0,
      };
    }

    const token = NodeCrypto.createHash("sha256")
      .update(
        [
          "unregistered-shipped",
          input.ownerId,
          input.root,
          input.worktree,
          branch,
          targetBranch,
          identity,
          shipped,
          branchHead ?? "",
          String(shippedOnTarget),
          signature,
        ].join("\0"),
      )
      .digest("hex");
    const discard = { token, head: branchHead ?? shipped };
    if (comparison === null || sensitive === null) {
      return {
        ...removal,
        discard,
        confirm: confirmWith(false),
        removableCleanly: false,
        reason: "remove-failed",
        cause: "unknown",
        detail:
          "No longer registered with Git, and its files could not be compared with the shipped commit. Cleanup retries automatically, or discard it after checking the folder.",
        dirtyFiles: [],
        dirtyFileCount: 0,
      };
    }
    const differing = comparison.unique.length;
    const detail = [
      "No longer registered with Git.",
      differing > 0
        ? `${differing.toLocaleString("en-US")} ${differing === 1 ? "file or folder differs" : "files or folders differ"} from the shipped commit.`
        : "",
      sensitive.length > 0
        ? "Sensitive local files (such as .env or credentials) are preserved from automatic cleanup."
        : "",
      shippedOnTarget
        ? ""
        : `The shipped commit is no longer on ${targetBranch}, so this folder may hold the only copy of its files.`,
    ]
      .filter(Boolean)
      .join(" ");
    const ignoredSample = comparison.ignored
      .filter((path) => !sensitive.includes(path))
      .map((path) => `Ignored · ${path}`);
    return {
      ...removal,
      discard,
      confirm: confirmWith(false),
      removableCleanly: false,
      reason: "uncommitted-changes",
      cause:
        sensitive.length > 0
          ? "sensitive-files"
          : differing > 0
            ? "local-changes"
            : "unlanded-commits",
      ...(comparison.ignored.length > 0 ? { ignoredFileCount: comparison.ignored.length } : {}),
      detail,
      dirtyFiles: [...sensitive, ...comparison.unique, ...ignoredSample].slice(
        0,
        MAX_DIRTY_FILES_SAMPLE,
      ),
      dirtyFileCount: comparison.unique.length + comparison.ignored.length,
    };
  },
);

const prepareVibeWorktreeCleanupStatus = Effect.fn("vibeGit.prepareVibeWorktreeCleanupStatus")(
  function* (
    git: VibeGitRunner,
    input: CleanupInput,
  ): Effect.fn.Return<PreparedCleanup, VibeGitError> {
    const exists = yield* pathExistsOnDisk(input.worktree);
    if (!exists) {
      // An unmounted drive looks exactly like a deleted checkout, so only a
      // present parent folder proves the checkout itself is gone.
      const parentPresent = yield* Effect.tryPromise(() =>
        NodeFSP.stat(NodePath.dirname(NodePath.resolve(input.worktree))),
      ).pipe(
        Effect.map((info) => info.isDirectory()),
        Effect.orElseSucceed(() => false),
      );
      return {
        removableCleanly: false,
        reason: "unregistered",
        cause: parentPresent ? "rechecking" : "folder-unavailable",
        ...(parentPresent ? { checkoutMissing: true } : {}),
        detail: parentPresent
          ? "The checkout folder is already gone. Cleanup clears its record."
          : "The folder that held this checkout is unavailable, for example on a disconnected drive. Its record is kept until the folder is back.",
        dirtyFiles: [],
        dirtyFileCount: 0,
      };
    }

    const belongs = yield* isVibeWorktreeOfRepository(git, input.root, input.worktree).pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!belongs) {
      // An interrupted removal finishes on its own. Anything else a shipped
      // item left behind is proven against the shipped commit instead.
      // An interrupted removal finishes on its own, but only once the shipped
      // comparison's whole-folder walk (the remnant scan stops four levels
      // down and cannot tell tracked fixtures from local secrets) agrees,
      // before inspection and again under the removal lock. Anything else
      // takes the shipped result, which carries a discard when it is kept.
      const remnant = yield* prepareUnregisteredRemnantCleanup(git, input);
      const shipped = yield* prepareUnregisteredShippedCheckout(git, input);
      if (shipped === null) {
        if (remnant !== null) return remnant;
      } else if (remnant?.removableCleanly && shipped.sensitiveRecheck) {
        const { confirm: remnantConfirm } = remnant;
        const recheck = shipped.sensitiveRecheck;
        return {
          ...remnant,
          comparisonCaches: shipped.comparisonCaches ?? [],
          confirm: Effect.gen(function* () {
            if (!remnantConfirm || !(yield* remnantConfirm)) return false;
            return yield* recheck;
          }),
        };
      } else {
        return shipped;
      }
      return {
        removableCleanly: false,
        reason: "unregistered",
        cause: "unrecognized-folder",
        detail:
          "No longer registered as a Git worktree of this repository, and no shipped commit proves its contents. Cleanup leaves it in place.",
        dirtyFiles: [],
        dirtyFileCount: 0,
      };
    }

    const uncertain = (
      detail: string,
      cause: VibeKnownKeptWorktreeCause = "unknown",
    ): VibeWorktreeCleanupInspection => ({
      removableCleanly: false,
      reason: "remove-failed",
      cause,
      detail,
      dirtyFiles: [],
      dirtyFileCount: 0,
    });
    let initialHead: string | undefined;
    let checkout: { admin: string; identity: string } | undefined;
    let indexCheck: IndexFlagInspection = { ok: true };
    let adminCheck: AdminDirectoryInspection | null = null;
    let unmerged = "";
    if (input.branch !== undefined) {
      const admin = yield* git.run(input.worktree, ["rev-parse", "--absolute-git-dir", "HEAD"]);
      const [path, head, ...extra] = admin.stdout.trimEnd().split(/\r?\n/u);
      if (
        admin.exitCode !== 0 ||
        admin.stdoutTruncated ||
        !path ||
        !NodePath.isAbsolute(path) ||
        !head ||
        !objectId.test(head) ||
        extra.length
      )
        return uncertain("Could not verify worktree metadata.");
      initialHead = head;

      // Record the checkout and index before scanning flags. If either changes
      // during the scan or ownership lookup, the earlier proof no longer applies.
      const identity = checkoutIdentity(input.worktree, path);
      const before = yield* identity;
      if (!before) {
        return uncertain("Could not verify worktree metadata files.");
      }
      indexCheck = yield* inspectIndexFlags(git, input.worktree);
      if (!indexCheck.ok && indexCheck.kind === "incomplete") {
        return uncertain(indexCheck.detail);
      }
      checkout = { admin: path, identity: before };
      if (input.stillInactive && !(yield* input.stillInactive))
        return uncertain("Could not verify inactivity.");
      adminCheck = yield* Effect.tryPromise(() => inspectAdminDirectory(path)).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (!adminCheck) return uncertain("Could not inspect worktree metadata.");
      if (adminCheck.locked) return uncertain(adminCheck.detail, "git-lock");
      if ((yield* identity) !== before)
        return uncertain("Checkout changed during inspection.", "rechecking");
      const ref = yield* git.run(input.worktree, ["symbolic-ref", "--quiet", "HEAD"]);
      if (
        !input.branch?.startsWith("vibe/") ||
        ref.exitCode !== 0 ||
        ref.stdout.trim() !== `refs/heads/${input.branch}`
      ) {
        return uncertain(
          "Checkout no longer matches the recorded Vibe branch.",
          "unrecognized-folder",
        );
      }
    }
    if (input.requireMergedAncestor === true) {
      const targetBranch = input.baseBranch?.trim() || null;
      const targetRef = targetBranch ? `refs/heads/${targetBranch}` : "HEAD";
      const headRes = yield* git.run(input.worktree, ["rev-parse", "--verify", "HEAD"]);
      if (
        headRes.exitCode !== 0 ||
        headRes.stdoutTruncated ||
        (initialHead !== undefined && initialHead !== headRes.stdout.trim()) ||
        !objectId.test(headRes.stdout.trim())
      ) {
        return {
          removableCleanly: false,
          reason: "remove-failed",
          cause: "unknown",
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
      if (mergedIntoTarget.exitCode !== 0 && mergedIntoTarget.exitCode !== 1)
        return uncertain("Could not verify whether the recorded target contains this branch.");
      if (mergedIntoTarget.exitCode === 1)
        unmerged = `Branch has commits not yet merged into ${targetBranch ?? "HEAD"}.`;
    }

    // Compare the complete porcelain output, never the UI's sample of paths.
    const readStatus = () =>
      git.run(
        input.worktree,
        [
          "status",
          "--porcelain=v1",
          "--untracked-files=normal",
          "--ignored=matching",
          "--ignore-submodules=none",
        ],
        { env: { GIT_OPTIONAL_LOCKS: "0" } },
      );
    const status = yield* readStatus();
    if (status.exitCode !== 0 || status.stdoutTruncated || status.stderr.trim()) {
      return {
        removableCleanly: false,
        reason: "remove-failed",
        cause: "unknown",
        detail: `Could not inspect Git status: ${brief(status)}`,
        dirtyFiles: [],
        dirtyFileCount: 0,
      };
    }
    const statusMatches = Effect.gen(function* () {
      const current = yield* readStatus();
      return (
        current.exitCode === 0 &&
        !current.stdoutTruncated &&
        !current.stderr.trim() &&
        current.stdout === status.stdout
      );
    });
    // Cache and directory identities cannot detect an ignored file added in
    // an unrelated subdirectory. Git remove silently deletes those files, so
    // always read status last, after the lock wait and all other checks.
    const confirm = Effect.gen(function* () {
      if (!checkout || !initialHead) return false;
      const { admin, identity } = checkout;
      if ((yield* checkoutIdentity(input.worktree, admin)) !== identity) return false;
      const latestAdmin = yield* Effect.tryPromise(() => inspectAdminDirectory(admin)).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (!latestAdmin?.ok) return false;
      const head = yield* git.run(input.worktree, ["rev-parse", "--verify", "HEAD"]);
      if (head.exitCode !== 0 || head.stdoutTruncated || head.stdout.trim() !== initialHead)
        return false;
      return yield* statusMatches;
    });
    const dirtyLines = status.stdout.split(/\r?\n/u).filter((line) => line.length > 0);
    if (!indexCheck.ok || (adminCheck !== null && !adminCheck.ok)) {
      const flaggedFiles =
        !indexCheck.ok && indexCheck.kind === "flags" ? indexCheck.sampleFiles : [];
      const flaggedCount =
        !indexCheck.ok && indexCheck.kind === "flags" ? indexCheck.flaggedCount : 0;
      const ignored = dirtyLines.filter((line) => line.startsWith("!! ")).length;
      const untracked = dirtyLines.filter((line) => line.startsWith("?? ")).length;
      const edits = dirtyLines.length - ignored - untracked;
      const counts = [
        edits && `${edits} tracked ${edits === 1 ? "edit" : "edits"}`,
        untracked && `${untracked} untracked`,
        ignored && `${ignored} ignored`,
      ].filter(Boolean);
      const statusSample = dirtyLines
        .slice(0, Math.max(0, MAX_DIRTY_FILES_SAMPLE - flaggedFiles.length))
        .map((line) => {
          const path = line.slice(3).trim();
          return ignored > 0 && ignored < dirtyLines.length && line.startsWith("!! ")
            ? `Ignored · ${path}`
            : path;
        })
        .filter((entry) => entry.length > 0);
      const dirtyFiles = [...flaggedFiles, ...statusSample].slice(0, MAX_DIRTY_FILES_SAMPLE);
      const dirtyFileCount = dirtyLines.length + flaggedCount;
      const detail = [
        unmerged,
        !indexCheck.ok ? indexCheck.detail : "",
        adminCheck && !adminCheck.ok ? adminCheck.detail : "",
        dirtyLines.length ? `Local files or directories (${counts.join(", ")}).` : "",
      ]
        .filter(Boolean)
        .join(" ");
      let discard: VibeWorktreeCleanupInspection["discard"];
      let confirmDiscard: Effect.Effect<boolean, VibeGitError> | undefined;
      if (
        checkout &&
        initialHead &&
        adminCheck &&
        !adminCheck.locked &&
        input.requireMergedAncestor
      ) {
        if ((yield* checkoutIdentity(input.worktree, checkout.admin)) !== checkout.identity)
          return uncertain("Checkout changed during inspection.", "rechecking");
        const expectedDigest = adminCheck.digest;
        const token = NodeCrypto.createHash("sha256")
          .update(
            [
              input.ownerId,
              input.root,
              input.worktree,
              input.branch,
              input.baseBranch,
              checkout.identity,
              initialHead,
              unmerged,
              !indexCheck.ok ? indexCheck.detail : "",
              expectedDigest,
              status.stdout,
            ].join("\0"),
          )
          .digest("hex");
        discard = { token, head: initialHead };
        const capturedCheckout = checkout;
        const capturedHead = initialHead;
        confirmDiscard = Effect.gen(function* () {
          if (
            (yield* checkoutIdentity(input.worktree, capturedCheckout.admin)) !==
            capturedCheckout.identity
          )
            return false;
          const latestAdmin = yield* Effect.tryPromise(() =>
            inspectAdminDirectory(capturedCheckout.admin),
          ).pipe(Effect.orElseSucceed(() => null));
          if (!latestAdmin || latestAdmin.locked || latestAdmin.digest !== expectedDigest)
            return false;
          const head = yield* git.run(input.worktree, ["rev-parse", "--verify", "HEAD"]);
          if (head.exitCode !== 0 || head.stdoutTruncated || head.stdout.trim() !== capturedHead)
            return false;
          return yield* statusMatches;
        });
      }
      return {
        removableCleanly: false,
        reason: "remove-failed",
        cause: indexCheck.ok ? "git-state" : "git-flags",
        ...(discard && confirmDiscard ? { discard, confirm: confirmDiscard } : {}),
        ...(ignored > 0 ? { ignoredFileCount: ignored } : {}),
        detail,
        dirtyFiles,
        dirtyFileCount,
      };
    }
    const ignoredLines = dirtyLines.filter((line) => line.startsWith("!! "));
    const unstagedDeletionLines = dirtyLines.filter((line) => line.startsWith(" D "));
    const onlyIgnoredAndShippedDeletions =
      dirtyLines.length > 0 &&
      ignoredLines.length + unstagedDeletionLines.length === dirtyLines.length &&
      (unstagedDeletionLines.length === 0 || Boolean(input.shippedCommit));
    let cacheRefusal = "";
    /** Why an otherwise removable checkout was refused, when that is not the change itself. */
    let refusalCause: VibeKnownKeptWorktreeCause | null = null;
    const verifyShippedAncestry = Effect.gen(function* () {
      if (!initialHead) return false;
      const shipped = input.shippedCommit ?? null;
      const head = yield* git.run(input.worktree, ["rev-parse", "--verify", "HEAD"]);
      return (
        head.exitCode === 0 &&
        !head.stdoutTruncated &&
        head.stdout.trim() === initialHead &&
        (shipped === null ||
          (objectId.test(shipped) &&
            Boolean(input.baseBranch) &&
            (yield* git.run(input.root, ["merge-base", "--is-ancestor", initialHead, shipped]))
              .exitCode === 0 &&
            (yield* git.run(input.root, [
              "merge-base",
              "--is-ancestor",
              shipped,
              `refs/heads/${input.baseBranch}`,
            ])).exitCode === 0))
      );
    });
    if (
      checkout &&
      initialHead &&
      input.stillInactive &&
      input.allowFinishedDirty === true &&
      input.requireMergedAncestor &&
      (!unmerged || input.allowUnmergedBranch === true) &&
      (dirtyLines.length > 0 || unmerged.length > 0)
    ) {
      const sensitiveCheck =
        dirtyLines.length > 0
          ? yield* Effect.tryPromise(() =>
              findSensitiveWorktreePaths(input.worktree, dirtyLines),
            ).pipe(Effect.result)
          : { _tag: "Success" as const, success: [] as ReadonlyArray<string> };
      if (sensitiveCheck._tag === "Failure") {
        cacheRefusal = "Ignored paths could not be inspected safely for sensitive files.";
        refusalCause = "unknown";
      } else if (sensitiveCheck.success.length > 0) {
        cacheRefusal =
          "Sensitive local files (such as .env or credentials) are preserved from automatic cleanup.";
        refusalCause = "sensitive-files";
      } else {
        if (!(yield* verifyShippedAncestry)) {
          return uncertain("Could not verify the shipped commit against this checkout and target.");
        }
        if (!(yield* statusMatches)) {
          return uncertain("Checkout changed during inspection. Cleanup deferred.", "rechecking");
        }
        return {
          confirm,
          adminDir: checkout.admin,
          initialHead,
          ...(dirtyLines.length > 0 ? { requiresForce: true } : {}),
          ...(unmerged && input.allowUnmergedBranch === true
            ? { forceBranchHead: initialHead }
            : {}),
          removableCleanly: true,
          reason: null,
          cause: null,
          detail: unmerged
            ? "Finished Vibe checkout with superseded commits or build artifacts. Cleanup removes this automatically."
            : "Finished Vibe checkout with build artifacts or generated edits. Cleanup removes this automatically.",
          dirtyFiles: [],
          dirtyFileCount: 0,
        };
      }
    }
    if (
      checkout &&
      initialHead &&
      input.stillInactive &&
      input.allowFinishedDirty !== true &&
      (input.shippedCommit || input.allowIgnoredCaches === true) &&
      input.requireMergedAncestor &&
      !unmerged &&
      onlyIgnoredAndShippedDeletions
    ) {
      const review =
        ignoredLines.length > 0
          ? yield* Effect.tryPromise(() => reviewWorktreeCaches(input.worktree, ignoredLines)).pipe(
              Effect.orElseSucceed(() => "Ignored paths could not be inspected safely."),
            )
          : () => Promise.resolve(true);
      if (typeof review === "string") cacheRefusal = review;
      else {
        if (!(yield* verifyShippedAncestry))
          return uncertain("Could not verify the shipped commit against this checkout and target.");
        // Reject changes during potentially slow per-file reviews before
        // taking the board lock. The locked check still runs independently.
        if (!(yield* statusMatches))
          return uncertain("Checkout changed during inspection. Cleanup deferred.", "rechecking");
        return {
          confirm: Effect.gen(function* () {
            if (!(yield* Effect.tryPromise(review).pipe(Effect.orElseSucceed(() => false))))
              return false;
            return yield* confirm;
          }),
          adminDir: checkout.admin,
          initialHead,
          ...(unstagedDeletionLines.length > 0 ? { requiresForce: true } : {}),
          removableCleanly: true,
          reason: null,
          cause: null,
          detail:
            unstagedDeletionLines.length > 0
              ? "Interrupted removal of a shipped checkout (no local edits or untracked files). Cleanup finishes removing this automatically."
              : "Only verified caches or reproducible dependency/build folders remain. Cleanup removes this automatically.",
          dirtyFiles: [],
          dirtyFileCount: 0,
        };
      }
    }
    // A token describes the checkout the user inspected. Recompute it for
    // each target, including the current merge result even if HEAD is unchanged.
    let discard: VibeWorktreeCleanupInspection["discard"];
    if (checkout && initialHead && input.requireMergedAncestor && (unmerged || dirtyLines.length)) {
      if ((yield* checkoutIdentity(input.worktree, checkout.admin)) !== checkout.identity)
        return uncertain("Checkout changed during inspection.", "rechecking");
      const token = NodeCrypto.createHash("sha256")
        .update(
          [
            input.ownerId,
            input.root,
            input.worktree,
            input.branch,
            input.baseBranch,
            checkout.identity,
            initialHead,
            unmerged,
            status.stdout,
          ].join("\0"),
        )
        .digest("hex");
      discard = { token, head: initialHead };
    }
    if (unmerged || dirtyLines.length > 0) {
      const ignored = dirtyLines.filter((line) => line.startsWith("!! ")).length;
      const untracked = dirtyLines.filter((line) => line.startsWith("?? ")).length;
      const edits = dirtyLines.length - ignored - untracked;
      const counts = [
        edits && `${edits} tracked ${edits === 1 ? "edit" : "edits"}`,
        untracked && `${untracked} untracked`,
        ignored && `${ignored} ignored`,
      ].filter(Boolean);
      const dirtyFiles = dirtyLines
        .slice(0, MAX_DIRTY_FILES_SAMPLE)
        .map((line) => {
          const path = line.slice(3).trim();
          return ignored > 0 && ignored < dirtyLines.length && line.startsWith("!! ")
            ? `Ignored · ${path}`
            : path;
        })
        .filter((entry) => entry.length > 0);
      return {
        removableCleanly: false,
        reason: unmerged ? "unmerged-commits" : "uncommitted-changes",
        cause: refusalCause ?? (unmerged ? "unlanded-commits" : "local-changes"),
        ...(discard ? { discard, confirm } : {}),
        ignoredFileCount: ignored,
        detail: [
          unmerged,
          dirtyLines.length ? `Local files or directories (${counts.join(", ")}).` : "",
          ignored
            ? cacheRefusal || "Ignored paths may include build output or private settings."
            : cacheRefusal,
        ]
          .filter(Boolean)
          .join(" "),
        dirtyFiles,
        dirtyFileCount: dirtyLines.length,
      };
    }

    return {
      confirm,
      ...(checkout ? { adminDir: checkout.admin } : {}),
      ...(initialHead ? { initialHead } : {}),
      removableCleanly: true,
      reason: null,
      cause: null,
      detail: "Clean and safe to remove.",
      dirtyFiles: [],
      dirtyFileCount: 0,
    };
  },
);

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
 * True when `<worktree>/.git` is a regular gitdir pointer file targeting a
 * pruned `<root>/.git/worktrees/<name>` admin directory of `root`.
 */
export const isPrunedVibeWorktreeOfRepository = Effect.fn(
  "vibeGit.isPrunedVibeWorktreeOfRepository",
)(function* (root: string, worktree: string): Effect.fn.Return<boolean> {
  const dotGit = NodePath.join(worktree, ".git");
  const stat = yield* Effect.tryPromise(() => NodeFSP.lstat(dotGit)).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) return false;
  const rootCommonKeys = yield* resolveGitCommonDirKeysOnDisk(root).pipe(
    Effect.orElseSucceed((): ReadonlySet<string> => new Set()),
  );
  if (rootCommonKeys.size === 0) return false;
  const classified = yield* classifyCandidateRepoOwnership(rootCommonKeys, worktree).pipe(
    Effect.orElseSucceed(() => null),
  );
  return (
    classified !== null &&
    classified.ownership === "this-repo-pruned" &&
    classified.pointedAdminDir !== null &&
    NodePath.basename(NodePath.dirname(classified.pointedAdminDir)) === "worktrees"
  );
});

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
    input: RemovalGuard & {
      readonly root: string;
      readonly worktree: string;
      readonly branch: string | null;
      readonly baseBranch: string;
      readonly ownerId?: string;
      /** A shipped item's merged commit, to inspect a checkout Git no longer lists. */
      readonly shippedCommit?: string | null;
      readonly allowFinishedDirty?: boolean;
      readonly discardTokens: ReadonlySet<string>;
    },
  ): Effect.fn.Return<VibeItemCleanupResult, VibeGitError> {
    const notes: Array<string> = [];
    const resolvedRoot = NodePath.resolve(input.root);
    const resolvedWorktree = NodePath.resolve(input.worktree);
    if (resolvedWorktree === resolvedRoot) {
      notes.push(`Refused to remove repository root ${input.worktree}.`);
      return { worktreeRemoved: false, branchDeleted: false, notes };
    }

    const resolvedBranch = input.branch;
    const inspection = yield* prepareVibeWorktreeCleanupStatus(git, {
      ...input,
      requireMergedAncestor: true,
    });
    const { discard } = inspection;
    if (!resolvedBranch || !discard || !input.discardTokens.has(discard.token)) {
      return {
        worktreeRemoved: false,
        branchDeleted: false,
        notes: [
          inspection.reason === "unregistered"
            ? "Missing worktree or different Git repository."
            : "Worktree changed or confirmation is missing. Review the refreshed details and confirm again.",
        ],
      };
    }
    // Git no longer lists this checkout, so `git worktree remove` cannot see
    // it. The folder goes and its commits stay: the branch is deleted only
    // when the inspection proved the target contains it.
    if (inspection.unregisteredRemnant) {
      const removed = yield* removeUnregisteredCheckout(git, {
        ...input,
        branch: resolvedBranch,
        inspection,
        remnant: inspection.unregisteredRemnant,
        retryDelaysMs: DEFAULT_WORKTREE_REMOVE_RETRY_DELAYS_MS,
      });
      return removed.ok
        ? removed.result
        : {
            worktreeRemoved: false,
            branchDeleted: false,
            notes: [
              removed.reason.startsWith("Activity")
                ? "Worktree changed or inactivity could not be verified. Review it again before discarding."
                : removed.reason,
            ],
          };
    }
    // A single --force still respects Git worktree locks.
    const forced = yield* guardedRemove(
      input,
      () =>
        removeWithoutLinks(
          resolvedWorktree,
          git.run(resolvedRoot, ["worktree", "remove", "--force", "--", resolvedWorktree]),
        ),
      inspection.confirm,
    );
    if (!forced)
      return {
        worktreeRemoved: false,
        branchDeleted: false,
        notes: [
          "Worktree changed or inactivity could not be verified. Review it again before discarding.",
        ],
      };
    if (forced.exitCode !== 0)
      return { worktreeRemoved: false, branchDeleted: false, notes: [brief(forced)] };
    // A commit can still arrive between status and removal. Never delete a
    // newer tip, even when the caller confirmed losing unmerged commits.
    const ref = `refs/heads/${resolvedBranch}`;
    const worktrees = yield* git.run(resolvedRoot, ["worktree", "list", "--porcelain"]);
    if (
      worktrees.exitCode !== 0 ||
      worktrees.stdoutTruncated ||
      parseWorktreeList(worktrees.stdout).some((entry) => entry.branch === ref)
    ) {
      return {
        worktreeRemoved: true,
        branchDeleted: false,
        notes: [
          `Kept the branch ${resolvedBranch} because exclusive ownership could not be verified.`,
        ],
      };
    }
    const deleted = yield* git.run(resolvedRoot, [
      "update-ref",
      "--no-deref",
      "-d",
      ref,
      discard.head,
    ]);
    if (deleted.exitCode !== 0) notes.push(`Kept the branch ${resolvedBranch}: ${brief(deleted)}`);
    return { worktreeRemoved: true, branchDeleted: deleted.exitCode === 0, notes };
  },
);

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

/** A bucket scan finds unmatched directories, not proof of item deletion. */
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

    // Empty leftover directory (e.g. Windows transient handle lock after `git worktree remove`)
    // is always safe to remove automatically.
    const childEntries = yield* Effect.tryPromise(() => NodeFSP.readdir(candidate)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (childEntries !== null && childEntries.length === 0) {
      details.push({
        itemId: null,
        discardable: false,
        title: null,
        worktreePath: candidate,
        branch: null,
        mergedCommit: null,
        reason: "unregistered",
        detail: "Empty leftover worktree directory. Cleanup removes this automatically.",
        removableCleanly: true,
      });
      continue;
    }

    let branch: string | null = null;
    if (repoOwnership.ownership === "this-repo") {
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

    // Disposable detached `vibe-review-*` worktrees whose owning item is no longer
    // active/protected can always be reclaimed cleanly.
    if (
      repoOwnership.ownership === "this-repo" &&
      branch === null &&
      entry.name.startsWith("vibe-review-")
    ) {
      const headRes = yield* git
        .run(candidate, ["rev-parse", "--verify", "--quiet", "HEAD"])
        .pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));
      const symRes = yield* git
        .run(candidate, ["symbolic-ref", "--quiet", "HEAD"])
        .pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));
      if (headRes.exitCode === 0 && symRes.exitCode !== 0) {
        details.push({
          itemId: null,
          discardable: false,
          title: null,
          worktreePath: candidate,
          branch: null,
          mergedCommit: null,
          reason: null,
          detail: "Orphaned disposable review worktree. Cleanup removes this automatically.",
          removableCleanly: true,
        });
        continue;
      }
    }

    const inspection = yield* inspectVibeWorktreeCleanupStatus(git, {
      root: input.root,
      worktree: candidate,
      branch,
      baseBranch: input.baseBranch ?? null,
      requireMergedAncestor: true,
      allowIgnoredCaches: branch !== null,
      ...(branch !== null ? { stillInactive: Effect.succeed(true) } : {}),
    }).pipe(
      Effect.orElseSucceed(() => ({
        removableCleanly: false,
        reason: "remove-failed" as const,
        cause: "unknown" as const,
        detail: "Could not inspect orphaned worktree directory.",
        dirtyFiles: [] as ReadonlyArray<string>,
        dirtyFileCount: 0,
      })),
    );

    const removableCleanly =
      repoOwnership.ownership === "this-repo" && branch !== null && inspection.removableCleanly;
    const reason = removableCleanly ? null : (inspection.reason ?? "remove-failed");
    const detail = removableCleanly
      ? "Merged Vibe checkout with no unsaved edits. Cleanup removes this automatically."
      : inspection.detail;

    details.push({
      itemId: null,
      discardable: false,
      ...("ignoredFileCount" in inspection && inspection.ignoredFileCount
        ? { ignoredFileCount: NonNegativeInt.make(inspection.ignoredFileCount) }
        : {}),
      title: null,
      worktreePath: candidate,
      branch,
      mergedCommit: null,
      reason,
      ...(removableCleanly ? {} : { cause: inspection.cause ?? "unknown" }),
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

/** Removes a cleanly-removable orphaned Vibe worktree or empty leftover directory. */
export const cleanUpOrphanedVibeWorktree = Effect.fn("cleanUpOrphanedVibeWorktree")(function* (
  git: VibeGitRunner,
  input: RemovalGuard & {
    readonly root: string;
    readonly worktree: string;
    readonly branch: string | null;
    readonly baseBranch?: string | null;
  },
): Effect.fn.Return<VibeItemCleanupResult, VibeGitError> {
  const entries = yield* Effect.tryPromise(() => NodeFSP.readdir(input.worktree)).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (entries !== null && entries.length === 0) {
    const removed = yield* Effect.tryPromise(async () => {
      await NodeFSP.rmdir(input.worktree);
      return true;
    }).pipe(Effect.orElseSucceed(() => false));
    if (removed) {
      yield* pruneWorktreeRegistrationsSafely(git, input.root, input.worktree);
      return { worktreeRemoved: true, branchDeleted: false, notes: [] };
    }
    return {
      worktreeRemoved: false,
      branchDeleted: false,
      notes: [`Could not remove empty directory at ${input.worktree}.`],
    };
  }
  if (input.branch === null && NodePath.basename(input.worktree).startsWith("vibe-review-")) {
    const confirmed = yield* guardedRemove(
      input,
      () =>
        removeVibeReviewWorktree(git, {
          repositoryRoot: input.root,
          worktreePath: input.worktree,
        }).pipe(
          Effect.map((kept) => ({
            exitCode: kept === null ? 0 : 1,
            stdout: "",
            stderr: kept ?? "",
          })),
        ),
      Effect.gen(function* () {
        const belongs = yield* isVibeWorktreeOfRepository(git, input.root, input.worktree).pipe(
          Effect.orElseSucceed(() => false),
        );
        if (!belongs) return false;
        const sym = yield* git
          .run(input.worktree, ["symbolic-ref", "--quiet", "HEAD"])
          .pipe(Effect.orElseSucceed(() => ({ exitCode: 0, stdout: "", stderr: "" })));
        return sym.exitCode !== 0;
      }),
    );
    if (!confirmed) {
      return {
        worktreeRemoved: false,
        branchDeleted: false,
        notes: [
          `Kept orphaned review worktree at ${input.worktree}: Activity or detached review state could not be verified.`,
        ],
      };
    }
    if (confirmed.exitCode !== 0) {
      return {
        worktreeRemoved: false,
        branchDeleted: false,
        notes: [`Kept orphaned review worktree at ${input.worktree}: ${brief(confirmed)}`],
      };
    }
    const stillExists = yield* pathExistsOnDisk(input.worktree);
    return {
      worktreeRemoved: !stillExists,
      branchDeleted: false,
      notes: stillExists ? [`Could not remove orphaned review worktree at ${input.worktree}.`] : [],
    };
  }
  if (!input.branch?.startsWith("vibe/")) {
    return {
      worktreeRemoved: false,
      branchDeleted: false,
      notes: [`Kept orphaned directory at ${input.worktree}: Unknown branch ownership.`],
    };
  }
  return yield* cleanUpVibeItemDetailed(git, {
    ...input,
    allowIgnoredCaches: true,
  });
});

/**
 * Whether an unregistered folder can only be what an earlier attempt at this
 * worktree left: no `.git` at all (git or a cleanup removed it mid-way), or a
 * `.git` file pointing into this repository at an admin folder that is gone.
 * A live admin folder means git still tracks it; a `.git` directory is a
 * separate repository; anything else is unknown. All of those are kept.
 */
const isLeftoverOfRepository = (root: string, folder: string) =>
  Effect.gen(function* () {
    const self = yield* Effect.tryPromise(() => NodeFSP.lstat(folder)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (self === null || !self.isDirectory()) return false;
    const dotGit = yield* Effect.tryPromise(() =>
      NodeFSP.lstat(NodePath.join(folder, ".git")),
    ).pipe(
      Effect.map((stat) => (stat.isFile() ? ("file" as const) : ("other" as const))),
      Effect.catch((cause) =>
        Effect.succeed(isMissingPathError(cause) ? ("missing" as const) : ("other" as const)),
      ),
    );
    if (dotGit === "missing") return true;
    if (dotGit === "other") return false;
    const rootKeys = yield* resolveGitCommonDirKeysOnDisk(root);
    const { ownership } = yield* classifyCandidateRepoOwnership(rootKeys, folder);
    return ownership === "this-repo-pruned";
  });

export type PartialVibeWorktreeCleanup =
  | { readonly cleared: true }
  | { readonly cleared: false; readonly detail: string };

/**
 * Clears what an earlier or failed `createWorktree` for this item left, so the
 * next attempt starts clean: a registration of its branch that git left
 * locked `initializing` (or whose folder is gone), a checkout of its branch
 * exactly as a fresh add made it, an unregistered leftover folder at
 * `worktreePath`, and the branch when it holds no commits beyond `baseBranch`.
 * A checkout with commits ahead or any local file, even an ignored one, is
 * kept and reported. Run it before an attempt as well as after a
 * failure: a restart, an install or a killed git skips the after-failure pass.
 *
 * Callers must own the item's claim: nothing of the builder's can live there
 * yet. `worktreePath` must be the derived managed path for `branch`; a folder
 * registered to anything else, or holding its own repository, is never
 * touched. Never prunes other registrations (one on an unplugged drive is
 * still real). Reports a leftover it couldn't delete instead of leaving the
 * next `git worktree add` to fail on it.
 */
export const cleanUpPartialVibeWorktree = Effect.fn("cleanUpPartialVibeWorktree")(function* (
  git: VibeGitRunner,
  input: {
    readonly root: string;
    readonly branch: string;
    readonly baseBranch: string;
    readonly worktreePath?: string | null;
  },
): Effect.fn.Return<PartialVibeWorktreeCleanup, never> {
  if (!input.branch.startsWith("vibe/")) return { cleared: true };
  const platform = yield* HostProcessPlatform;
  // Git lists resolved paths (macOS `/private/var`, Windows forward slashes),
  // so compare both the spelled and the resolved form.
  const pathKeys = (target: string) =>
    Effect.tryPromise(() => NodeFSP.realpath(target)).pipe(
      Effect.orElseSucceed(() => target),
      Effect.map(
        (real) =>
          new Set([
            normalizeWorktreePathKey(target, platform),
            normalizeWorktreePathKey(real, platform),
          ]),
      ),
    );
  const removeFolder = (folder: string) =>
    Effect.tryPromise(() =>
      // Retries ride out antivirus or an editor briefly holding a file on Windows.
      NodeFSP.rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 }),
    ).pipe(Effect.ignoreCause({ log: false }));

  const listed = yield* git
    .run(input.root, ["worktree", "list", "--porcelain", "-z"])
    .pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));
  const registrations = listed.exitCode === 0 ? parseWorktreeRegistrations(listed.stdout) : null;
  const targetRef = `refs/heads/${input.branch}`;
  const homeDir = NodeOS.homedir();
  // Zero commits beyond the base: nothing on the branch is anyone's work.
  const ahead = yield* git
    .run(input.root, ["rev-list", "--count", `${input.baseBranch}..${input.branch}`])
    .pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));
  const branchHoldsNothing = ahead.exitCode === 0 && ahead.stdout.trim() === "0";
  let blocked: string | null = null;
  const keptForLink = (reason: string, shown: string) =>
    `The item's earlier worktree is still at ${shown}. ${reason} Close any program using files in it, then Retry.`;
  const own = registrations?.find((entry) => entry.ref === targetRef) ?? null;
  const registered = own?.path ?? null;
  if (own !== null) {
    // Git locks a checkout `initializing` while `worktree add` writes it, so
    // that lock (or a folder already gone) marks an add that never finished:
    // nothing in it is anyone's work.
    const interrupted =
      own.lockReason === "initializing" || own.prunable || !(yield* pathExistsOnDisk(own.path));
    const shown = redactHomePath(own.path, homeDir);
    if (interrupted) {
      // Unlocked only once the links are out: a checkout that has to stay keeps
      // the lock that marks it as interrupted for the next attempt.
      const removed = yield* removeWithoutLinks(
        own.path,
        git
          .run(input.root, ["worktree", "unlock", "--", own.path])
          .pipe(
            Effect.ignoreCause({ log: false }),
            Effect.andThen(
              git.run(input.root, ["worktree", "remove", "--force", "--force", "--", own.path]),
            ),
          ),
      ).pipe(Effect.orElseSucceed(() => null));
      if (removed?.keptForLink) blocked = keptForLink(removed.stderr, shown);
      else yield* removeFolder(own.path);
    } else {
      // A finished checkout of this branch may be a kept one from an earlier
      // run of the same item. Remove it only when it is exactly what a fresh
      // `worktree add` made: no commits ahead, and no changed, untracked or
      // ignored files (an ignored `.env` or build cache is still someone's).
      if (!branchHoldsNothing) {
        blocked = `The item's branch ${input.branch} already has commits, checked out at ${shown} by an earlier run, so Vibe left both. See what's on it with \`git log ${input.baseBranch}..${input.branch}\`. If you don't need it, remove that worktree and delete the branch (\`git branch -D ${input.branch}\`), then Retry.`;
      } else {
        const local = yield* git
          .run(own.path, [
            "status",
            "--porcelain=v1",
            "--untracked-files=all",
            "--ignored=matching",
          ])
          .pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));
        const removed =
          local.exitCode === 0 && local.stdout.trim() === ""
            ? yield* removeWithoutLinks(
                own.path,
                git.run(input.root, ["worktree", "remove", "--", own.path]),
              ).pipe(Effect.orElseSucceed(() => null))
            : null;
        if (removed?.keptForLink) {
          blocked = keptForLink(removed.stderr, shown);
        } else if (removed?.exitCode !== 0) {
          blocked = `The item's branch ${input.branch} is still checked out at ${shown} with local files (changed, untracked or ignored, such as .env) or a lock, so Vibe left it. Move anything you need, remove that worktree, then Retry.`;
        }
      }
    }
  }

  const folder = blocked === null ? (input.worktreePath ?? null) : null;
  const samePath = (left: string, right: string) =>
    Effect.all([pathKeys(left), pathKeys(right)]).pipe(
      Effect.map(([leftKeys, rightKeys]) => [...leftKeys].some((key) => rightKeys.has(key))),
    );
  if (
    folder !== null &&
    registrations !== null &&
    NodePath.basename(folder) === vibeWorktreeDirNameForBranch(input.branch) &&
    (yield* pathExistsOnDisk(folder))
  ) {
    let registeredToOther = false;
    for (const entry of registrations) {
      if (entry.ref !== targetRef && (yield* samePath(entry.path, folder))) {
        registeredToOther = true;
        break;
      }
    }
    // Git still tracking another branch there: leave it, and let git's refusal explain.
    if (!registeredToOther) {
      const shown = redactHomePath(folder, homeDir);
      const ours =
        (registered !== null && (yield* samePath(registered, folder))) ||
        (yield* isLeftoverOfRepository(input.root, folder));
      if (ours) {
        yield* removeFolder(folder);
        if (yield* pathExistsOnDisk(folder)) {
          blocked = `A folder left by an earlier attempt is still at ${shown} and Vibe couldn't delete it. Close any program using files in it (Unity, an editor, antivirus), or delete the folder yourself, then Retry.`;
        }
      } else {
        blocked = `A folder Vibe didn't make is in the way at ${shown}, so Vibe left it alone. Move or delete it, then Retry.`;
      }
    }
  }

  if (branchHoldsNothing) {
    yield* git
      .run(input.root, ["branch", "-D", "--", input.branch])
      .pipe(Effect.ignoreCause({ log: false }));
  }
  return blocked === null ? { cleared: true } : { cleared: false, detail: blocked };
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
