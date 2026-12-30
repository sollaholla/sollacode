import {
  NonNegativeInt,
  VIBE_DEFAULT_TAGS,
  VIBE_DEPLOY_THREAD_TITLE,
  VIBE_DEPLOY_WORKFLOW_FILE_MAX_LENGTH,
  VIBE_GRADES,
  VIBE_HOST_RESOURCE_MODES,
  VIBE_HOST_RESOURCE_NAME_MAX_LENGTH,
  VIBE_INTAKE_THREAD_TITLE,
  VIBE_ITEM_PRIORITIES,
  VIBE_ITEM_TYPES,
  VIBE_KNOWN_ITEM_STATUSES,
  VIBE_MAX_ALLOWED_TAGS,
  VIBE_MAX_DEPLOY_WORKFLOW_FILES,
  VIBE_MAX_HOST_RESOURCES,
  VIBE_MAX_HOST_RESOURCE_CAPACITY,
  VIBE_MAX_TAGS_PER_ITEM,
  VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP,
  VIBE_PROMPT_MESSAGE_ID_PREFIX,
  VIBE_RESOURCE_UNITS,
  VIBE_STEER_THREAD_TITLE,
  VIBE_TAG_MAX_LENGTH,
  VibeItemId,
  isVibeAdvisorThreadId,
  isVibeDeployThreadId,
  isVibeIntakeThreadId,
  isVibeReleaseThreadId,
  isVibeReviewThreadId,
  isVibeSteerThreadId,
  isVibeTagThreadId,
  isVibeWorkerThreadId,
  type ThreadId,
  type VibeActor,
  type VibeAttention,
  type VibeBlockerObstacle,
  type VibeBlockerWait,
  type VibeBlockerWaitCause,
  type VibeBoardBlockerKind,
  type VibeItemWait,
  type VibeItemWaitTarget,
  type VibeWaitActor,
  type VibeBoard,
  type VibeDefaultTag,
  type VibeDeployWorkflowFile,
  type VibeDisciplineGrade,
  type VibeFinishedWorktrees,
  type VibeGrade,
  type VibeHostResourceConfig,
  type VibeHostResourceMode,
  type VibeHoldDecision,
  type VibeHostResourceName,
  type VibeItem,
  type VibeItemComputerWait,
  type VibeItemMergeWait,
  type VibeItemPriority,
  type VibeItemResourceWait,
  type VibeItemStatus,
  type VibeItemType,
  type VibeKnownItemStatus,
  type VibeMergeAfter,
  type VibeMergeAfterTarget,
  type VibeMergeGroup,
  type VibeMergeGroupMember,
  type VibeModelRole,
  type VibeReleaseApprovalMode,
  type VibeReleaseHistoryEntry,
  type VibeRequiredResourceInput,
  type VibeResourceEstimate,
  type VibeResourceUnit,
  type VibeReview,
  type VibeTag,
  type VibeUsagePause,
  type VibeWorkspaceKind,
} from "@t3tools/contracts";
import { Option, Schema } from "effect";

import { formatBytes } from "./formatBytes.ts";
import {
  hasVibePriorityAllocation,
  isVibeItemHeldBySchedule,
  isVibeItemSchedulePaused,
} from "./vibeSchedule.ts";

/**
 * Use only canonical IDs and schema labels in public review notes. Clients cannot
 * verify runner receipts, so a runner check only says that it cites one; the
 * server gate decides whether that receipt passed at the reviewed commit.
 */
export function vibeCheckLabel(
  check: NonNullable<VibeReview["reportedChecks"]>[number],
  receipts?: VibeReview["ciReceipts"],
) {
  const id = /^C[1-9]\d{0,2}$/u.test(check.criterion) ? check.criterion : "Unknown check";
  if (check.status === "waived") {
    return `${id} · Waived · ${check.source} · waived`;
  }
  const kind =
    check.kind === "execution"
      ? check.source === "attested-ci" &&
        receipts?.some((receipt) => receipt.criterion === check.criterion)
        ? "Execution (attested)"
        : check.source === "runner"
          ? "Execution (runner receipt cited)"
          : check.source === "reviewer"
            ? "Execution (reviewer)"
            : "Execution (unverified)"
      : check.kind === "inspection"
        ? "Inspection"
        : "Unspecified (legacy)";
  return `${id} · ${kind} · ${check.source} · ${check.status}`;
}

/**
 * What a person can do after a Vibe workflow chat refuses a turn because the
 * board has no work for it: `retry` the item, `wait` for the board's next
 * prompt, or nothing because the chat's work has `ended`.
 */
export type VibeChatInactiveRemedy = "retry" | "wait" | "ended";

// The leading sentence is the stable marker. Server retry supervision and the
// chat's Not sent row both read the remedy from it, so never reword one
// without updating both readers' tests.
const VIBE_CHAT_INACTIVE_LEADS = {
  retry: "This Vibe item needs you before this chat can continue.",
  wait: "This Vibe chat has nothing to do right now.",
  ended: "This Vibe chat's work has ended.",
} as const satisfies Record<VibeChatInactiveRemedy, string>;

const VIBE_CHAT_INACTIVE_MAX_CHARS = 2000;

/** Builds the refusal for a turn a Vibe workflow chat cannot start. */
export function formatVibeChatInactiveDetail(
  remedy: VibeChatInactiveRemedy,
  explanation: string,
): string {
  return `${VIBE_CHAT_INACTIVE_LEADS[remedy]} ${explanation}`;
}

/**
 * Reads a refusal built by `formatVibeChatInactiveDetail`, even when a
 * provider wrapper prefixed it. `message` starts at the marker so the chat can
 * drop the wrapper's internal operation name.
 */
export function parseVibeChatInactiveDetail(
  text: string,
): { readonly remedy: VibeChatInactiveRemedy; readonly message: string } | null {
  if (text.length > VIBE_CHAT_INACTIVE_MAX_CHARS) return null;
  for (const remedy of ["retry", "wait", "ended"] as const) {
    const index = text.indexOf(VIBE_CHAT_INACTIVE_LEADS[remedy]);
    if (index >= 0) return { remedy, message: text.slice(index).trim() };
  }
  return null;
}

const decodeVibeItemId = Schema.decodeUnknownOption(VibeItemId);

/** The board item a Builder, Reviewer or Advisor chat works on. */
export function vibeItemIdForThread(threadId: string): VibeItemId | null {
  if (
    !isVibeWorkerThreadId(threadId) &&
    !isVibeReviewThreadId(threadId) &&
    !isVibeAdvisorThreadId(threadId)
  ) {
    return null;
  }
  return Option.getOrNull(decodeVibeItemId(threadId.split(":")[1]));
}

/** Only the board can retry numbered builder prompts and restart pickups. */
export function isVibeBuilderPickup(messageId: string): boolean {
  return (
    messageId.startsWith(VIBE_PROMPT_MESSAGE_ID_PREFIX) &&
    /^(?:[^:]+:\d+|resume:[^:]+:[^:]+)$/u.test(
      messageId.slice(VIBE_PROMPT_MESSAGE_ID_PREFIX.length),
    )
  );
}

export function isActiveDeploy(entry: {
  readonly deployStatus: string | null;
}): entry is { deployStatus: "queued" | "running" } {
  return entry.deployStatus === "queued" || entry.deployStatus === "running";
}

/**
 * Whether Vibe deploys a release on its own or offers it for deploy. Vibe versions every
 * landing that changes the build, so a release of landed items without a version has
 * nothing to deploy (or predates versioning, and the next versioned deploy carries it).
 * A workspace deploy has no items and no version and is always the owner's own request.
 */
export function isVibeReleaseDeployable(entry: {
  readonly releaseVersion: string | null;
  readonly itemIds: { readonly length: number };
}): boolean {
  return (entry.releaseVersion?.trim() ?? "").length > 0 || entry.itemIds.length === 0;
}

/**
 * Whether a release snapshot entry omits item titles and landed commits (as overflow
 * entries past the recent-release detail window do). Compacted releases of items keep
 * one `itemIds` entry so clients can distinguish them from workspace deploys, so callers
 * must not treat `itemIds.length === 0` as the compacted-overflow sentinel.
 */
export function isVibeReleaseContentCompacted(entry: {
  readonly itemTitles: { readonly length: number };
  readonly landedCommits: { readonly length: number };
}): boolean {
  return entry.itemTitles.length === 0 && entry.landedCommits.length === 0;
}

export function hasUnacknowledgedDeployFailure(
  entry: Pick<
    VibeReleaseHistoryEntry,
    | "deployStatus"
    | "deployFailureAcknowledgedAt"
    | "deployFailureRepairedAt"
    | "deployFailureSuperseded"
    | "blockedByNewerDeploy"
    | "supersededByDeploy"
  >,
): boolean {
  return (
    entry.deployStatus === "failed" &&
    entry.deployFailureAcknowledgedAt == null &&
    entry.deployFailureRepairedAt == null &&
    !entry.deployFailureSuperseded &&
    !entry.blockedByNewerDeploy &&
    !entry.supersededByDeploy
  );
}

export type VibeReleaseDeployOrderEntry = Pick<
  VibeReleaseHistoryEntry,
  "releaseId" | "baseBranch" | "status" | "createdAt" | "shippedAt" | "deployStatus"
> & {
  readonly workspaceRoot?: string | null | undefined;
  readonly hasSucceededDeploy?: boolean | undefined;
};

export interface VibeReleaseDeployScopeOptions {
  readonly fallbackBranch?: string | null | undefined;
  readonly fallbackWorkspaceRoot?: string | null | undefined;
}

export interface VibeReleaseLegacyFallbackScopeInput {
  readonly usesWorktrees: boolean;
  readonly deployWorkspaceRoot: string | null | undefined;
  readonly repositoryRoot?: string | null | undefined;
  readonly targetBranch?: string | null | undefined;
}

function normalizeOptionalTrimmed(
  value: string | null | undefined,
  fallback?: string | null,
): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length > 0) return trimmed;
  const fallbackTrimmed = typeof fallback === "string" ? fallback.trim() : "";
  return fallbackTrimmed.length > 0 ? fallbackTrimmed : null;
}

/** Normalizes a release's target branch, falling back to the board/repo branch when unset. */
export function normalizeVibeReleaseBranch(
  baseBranch: string | null | undefined,
  fallbackBranch?: string | null,
): string | null {
  return normalizeOptionalTrimmed(baseBranch, fallbackBranch);
}

/**
 * Canonicalizes Windows drive/UNC path separator and drive-letter casing differences
 * (such as `D:/Repo` from Git vs `D:\Repo` from Node `realpath`) for equality and
 * scope keys without altering POSIX paths.
 */
export function normalizeVibePathForCompare(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length === 0) return null;
  if (/^[a-zA-Z]:[\\/]/u.test(trimmed)) {
    const drive = trimmed.charAt(0).toLowerCase();
    const rest = trimmed.slice(2).replace(/\\+/gu, "/").replace(/\/+/gu, "/");
    const cleaned = rest.length > 1 ? rest.replace(/\/+$/u, "") : rest;
    return `${drive}:${cleaned}`;
  }
  if (/^\\\\[^\\]/u.test(trimmed)) {
    return `//${trimmed.slice(2).replace(/\\+/gu, "/").replace(/\/+/gu, "/").replace(/\/+$/u, "")}`.toLowerCase();
  }
  return trimmed.length > 1 ? trimmed.replace(/\/+$/u, "") : trimmed;
}

/** True when two Vibe workspace/repository paths refer to the same directory across Windows/POSIX forms. */
export function sameVibeWorkspacePath(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  const normalizedLeft = normalizeVibePathForCompare(left);
  const normalizedRight = normalizeVibePathForCompare(right);
  return normalizedLeft !== null && normalizedRight !== null && normalizedLeft === normalizedRight;
}

/**
 * Opens a merge-gate pause: the merge lacks review evidence for what would
 * ship. Fresh review evidence clears it, and so does the owner's Accept as-is.
 */
export const VIBE_RELEASE_RETEST_PREFIX = "Retest before merge.";

const VIBE_LEGACY_RELEASE_RETEST_PREFIX = "Retest before release.";

/** True for a merge-gate pause the owner may override with Accept as-is. */
export function isVibeReleaseRetestPause(
  attention: Pick<NonNullable<VibeItem["attention"]>, "kind" | "message"> | null | undefined,
): boolean {
  return (
    attention?.kind === "merge-blocked" &&
    (attention.message.startsWith(VIBE_RELEASE_RETEST_PREFIX) ||
      attention.message.startsWith(VIBE_LEGACY_RELEASE_RETEST_PREFIX))
  );
}

/** What an item says while `computerWait` is set. Nobody has to do anything about it. */
export const VIBE_COMPUTER_WAIT_MESSAGE =
  "Waiting for this computer to have time to check the work. It will carry on by itself.";

/** `VIBE_COMPUTER_WAIT_MESSAGE`, with how long the item has waited. */
export function describeVibeComputerWait(
  wait: Pick<VibeItemComputerWait, "since">,
  nowMs: number,
): string {
  // Another computer's clock may be ahead of this one.
  const minutes = Math.max(0, Math.floor((nowMs - Date.parse(wait.since)) / 60_000)) || 0;
  const hours = Math.floor(minutes / 60);
  const parts =
    hours >= 24
      ? [`${Math.floor(hours / 24)} d`, hours % 24 ? `${hours % 24} h` : ""]
      : [hours ? `${hours} h` : "", minutes % 60 ? `${minutes % 60} min` : ""];
  const waited = parts.filter(Boolean).join(" ") || "less than a minute";
  return `${VIBE_COMPUTER_WAIT_MESSAGE} Waiting ${waited}.`;
}

/** True when an item waits for the computer and none of its own chats still runs. */
export const onlyWaitsForVibeComputer = ({
  computerWait,
}: Partial<Pick<VibeItem, "computerWait">>): boolean =>
  computerWait !== undefined && computerWait.agentRunning !== true;

/** Opens the pause older versions made for a check the computer stayed too busy to answer. */
export const VIBE_COMPUTER_BUSY_PREFIX = "This computer is too busy";

/**
 * True for an item an older version sent to Needs you because the computer was
 * too busy to check its verification receipts. Nothing is known to be wrong
 * with the work: its review and grades stand. A server of this version returns
 * such an item to its lane by itself; a connected computer may run an older one.
 */
export function isVibeComputerBusyPause(
  item: Pick<VibeItem, "status" | "attention"> | null | undefined,
): boolean {
  return (
    item?.status === "needs-you" &&
    item.attention?.kind === "scheduler-timeout" &&
    item.attention.message.startsWith(VIBE_COMPUTER_BUSY_PREFIX)
  );
}

/** Opens the `merge-blocked` pause the owner gets by cancelling a merge. */
export const VIBE_MERGE_CANCELLED_PREFIX = "You cancelled the merge";

/** Names who acted, for the middle of a sentence. `owner` is how to address the owner. */
export function formatVibeActor(
  actor: VibeActor | VibeWaitActor | null | undefined,
  owner: string,
): string {
  switch (actor?.kind) {
    case "builder":
      return "the Builder";
    case "owner":
      return owner;
    case "chat": {
      const title = actor.title?.trim();
      return title ? `the chat "${title}"` : "another chat";
    }
    default:
      return "someone";
  }
}

/** The `merge-blocked` message for a merge someone stopped on purpose. */
export function formatVibeMergeStopped(by: VibeActor, targetBranch: string): string {
  const who = formatVibeActor(by, "You");
  const opening =
    by.kind === "owner"
      ? VIBE_MERGE_CANCELLED_PREFIX
      : `${who.charAt(0).toUpperCase()}${who.slice(1)} stopped the merge`;
  return `${opening} into ${targetBranch}. Nothing landed. Retry merge to try again, or delete the item.`;
}

/**
 * True for an item whose merge someone stopped; Retry merge resumes the same merge.
 * Pauses saved before `stoppedBy` existed are known by their message.
 */
export function isVibeMergeCancelled(
  item: Pick<VibeItem, "status" | "attention"> | null | undefined,
): boolean {
  return (
    item?.status === "needs-you" &&
    item.attention?.kind === "merge-blocked" &&
    (item.attention.stoppedBy !== undefined ||
      item.attention.message.startsWith(VIBE_MERGE_CANCELLED_PREFIX))
  );
}

/**
 * True when a `merge-blocked` attention message indicates the checked-out target
 * workspace has overlapping uncommitted local changes or untracked files that
 * can be safely stashed via `git stash push --include-untracked`.
 */
export function isVibeMergeBlockedByLocalChanges(message: string | null | undefined): boolean {
  const text = typeof message === "string" ? message : "";
  if (text.length === 0) return false;
  return (
    /checked-out workspace has (?:uncommitted )?local changes/iu.test(text) ||
    /untracked files in the checked-out workspace would be overwritten/iu.test(text) ||
    /Entry '[^']+' not uptodate\.\s+Cannot merge\./iu.test(text) ||
    /(?:Entry|Untracked working tree file) '[^']+' would be overwritten by merge\./iu.test(text) ||
    /Updating '[^']+' would lose untracked files in it/iu.test(text)
  );
}

/** Normalizes a release's workspace root, falling back to the board's deploy workspace when unset. */
export function normalizeVibeReleaseWorkspaceRoot(
  workspaceRoot: string | null | undefined,
  fallbackWorkspaceRoot?: string | null,
): string | null {
  return normalizeVibePathForCompare(
    normalizeOptionalTrimmed(workspaceRoot, fallbackWorkspaceRoot),
  );
}

/**
 * Resolves the fallback `(workspaceRoot, baseBranch)` scope for legacy releases whose
 * `workspaceRoot` was not persisted. When `repositoryRoot` is omitted (pre-multi-repo servers),
 * worktree boards are assumed to deploy from their repository root.
 */
export function resolveVibeReleaseLegacyFallbackScope(
  input: VibeReleaseLegacyFallbackScopeInput,
): VibeReleaseDeployScopeOptions {
  const fallbackWorkspaceRoot = normalizeVibeReleaseWorkspaceRoot(input.deployWorkspaceRoot);
  const normalizedRepositoryRoot = normalizeVibeReleaseWorkspaceRoot(input.repositoryRoot);
  const deployMatchesRepository =
    input.repositoryRoot === undefined
      ? true
      : fallbackWorkspaceRoot !== null && fallbackWorkspaceRoot === normalizedRepositoryRoot;
  const fallbackBranch =
    input.usesWorktrees && deployMatchesRepository
      ? normalizeVibeReleaseBranch(input.targetBranch)
      : null;
  return {
    fallbackWorkspaceRoot,
    fallbackBranch,
  };
}

/**
 * Computes the canonical `(workspaceRoot, baseBranch)` scope key for deploy superseding.
 * Applies `fallbackWorkspaceRoot` and `fallbackBranch` only when `entry.workspaceRoot` is unset
 * (pre-multi-repo legacy rows), so explicit-workspace standalone deploys with `baseBranch: null`
 * never inherit a Git branch.
 */
export function vibeReleaseDeployScopeKey(
  entry: Pick<VibeReleaseHistoryEntry, "baseBranch"> & {
    readonly workspaceRoot?: string | null | undefined;
  },
  scope?: string | null | VibeReleaseDeployScopeOptions,
): string {
  const fallbackBranch = typeof scope === "string" || scope == null ? scope : scope.fallbackBranch;
  const fallbackWorkspaceRoot =
    typeof scope === "object" && scope !== null ? scope.fallbackWorkspaceRoot : undefined;
  const explicitWorkspace = normalizeVibeReleaseWorkspaceRoot(entry.workspaceRoot);
  if (explicitWorkspace !== null) {
    const branch = normalizeVibeReleaseBranch(entry.baseBranch);
    return `${explicitWorkspace}\0${branch ?? ""}`;
  }
  const workspace = normalizeVibeReleaseWorkspaceRoot(fallbackWorkspaceRoot);
  const branch = normalizeVibeReleaseBranch(entry.baseBranch, fallbackBranch);
  return `${workspace ?? ""}\0${branch ?? ""}`;
}

/** True when a shipped release is currently deployed or has a prior succeeded deploy attempt. */
export function hasVibeReleaseEverDeployed(
  entry: Pick<VibeReleaseDeployOrderEntry, "status" | "deployStatus" | "hasSucceededDeploy">,
): boolean {
  return (
    entry.status === "shipped" &&
    (entry.deployStatus === "succeeded" || entry.hasSucceededDeploy === true)
  );
}

function compareIsoTimestamps(a: string, b: string): number {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (Number.isFinite(aMs) && Number.isFinite(bMs)) {
    if (aMs !== bMs) return aMs < bMs ? -1 : 1;
    return 0;
  }
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * Orders two releases chronologically by effective ship time (`shippedAt ?? createdAt`),
 * breaking ties by `createdAt` and then `releaseId`.
 * Returns `< 0` when `a` is older than `b`, `0` when equal, and `> 0` when `a` is newer.
 */
export function compareVibeReleaseOrder(
  a: Pick<VibeReleaseHistoryEntry, "releaseId" | "createdAt" | "shippedAt">,
  b: Pick<VibeReleaseHistoryEntry, "releaseId" | "createdAt" | "shippedAt">,
): number {
  const effectiveCompare = compareIsoTimestamps(
    a.shippedAt ?? a.createdAt,
    b.shippedAt ?? b.createdAt,
  );
  if (effectiveCompare !== 0) return effectiveCompare;
  const createdCompare = compareIsoTimestamps(a.createdAt, b.createdAt);
  if (createdCompare !== 0) return createdCompare;
  return a.releaseId === b.releaseId ? 0 : a.releaseId < b.releaseId ? -1 : 1;
}

/** Precomputes the newest ever-deployed release per `(workspaceRoot, baseBranch)` scope in O(N). */
export function buildLatestDeployedByScope<T extends VibeReleaseDeployOrderEntry>(
  releases: ReadonlyArray<T>,
  scope?: string | null | VibeReleaseDeployScopeOptions,
): ReadonlyMap<string, T> {
  const latestByScope = new Map<string, T>();
  for (const candidate of releases) {
    if (!hasVibeReleaseEverDeployed(candidate)) continue;
    const key = vibeReleaseDeployScopeKey(candidate, scope);
    const existing = latestByScope.get(key);
    if (existing === undefined || compareVibeReleaseOrder(candidate, existing) > 0) {
      latestByScope.set(key, candidate);
    }
  }
  return latestByScope;
}

/** O(1) lookup against a precomputed per-scope latest-deployed map. */
export function findSupersedingDeployedReleaseFromMap<T extends VibeReleaseDeployOrderEntry>(
  target: Pick<VibeReleaseHistoryEntry, "releaseId" | "baseBranch" | "createdAt" | "shippedAt"> & {
    readonly workspaceRoot?: string | null | undefined;
    readonly status?: VibeReleaseHistoryEntry["status"] | undefined;
  },
  latestByScope: ReadonlyMap<string, T>,
  scope?: string | null | VibeReleaseDeployScopeOptions,
): T | null {
  if (target.status !== undefined && target.status !== "shipped") return null;
  const key = vibeReleaseDeployScopeKey(target, scope);
  const latest = latestByScope.get(key);
  if (latest === undefined || latest.releaseId === target.releaseId) return null;
  return compareVibeReleaseOrder(target, latest) < 0 ? latest : null;
}

/**
 * Returns the newest successfully deployed release in the same `(workspaceRoot, baseBranch)` scope
 * that is strictly newer than `target`, or `null` when `target` is the latest deployed release,
 * newer than it, or no release has deployed in that scope yet.
 */
export function findSupersedingDeployedRelease<T extends VibeReleaseDeployOrderEntry>(
  target: Pick<VibeReleaseHistoryEntry, "releaseId" | "baseBranch" | "createdAt" | "shippedAt"> & {
    readonly workspaceRoot?: string | null | undefined;
    readonly status?: VibeReleaseHistoryEntry["status"] | undefined;
  },
  releases: ReadonlyArray<T>,
  scope?: string | null | VibeReleaseDeployScopeOptions,
): T | null {
  return findSupersedingDeployedReleaseFromMap(
    target,
    buildLatestDeployedByScope(releases, scope),
    scope,
  );
}

/** True when a strictly newer release in the same `(workspaceRoot, baseBranch)` scope has deployed. */
export function isVibeReleaseSupersededByDeploy(
  target: Pick<VibeReleaseHistoryEntry, "releaseId" | "baseBranch" | "createdAt" | "shippedAt"> & {
    readonly workspaceRoot?: string | null | undefined;
    readonly status?: VibeReleaseHistoryEntry["status"] | undefined;
  },
  releases: ReadonlyArray<VibeReleaseDeployOrderEntry>,
  scope?: string | null | VibeReleaseDeployScopeOptions,
): boolean {
  return findSupersedingDeployedRelease(target, releases, scope) !== null;
}

/** Precomputes the newest queued or running shipped release per `(workspaceRoot, baseBranch)` scope in O(N). */
export function buildLatestActiveDeployByScope<T extends VibeReleaseDeployOrderEntry>(
  releases: ReadonlyArray<T>,
  scope?: string | null | VibeReleaseDeployScopeOptions,
): ReadonlyMap<string, T> {
  const latestByScope = new Map<string, T>();
  for (const candidate of releases) {
    if (candidate.status !== "shipped") continue;
    if (!isActiveDeploy(candidate)) continue;
    const key = vibeReleaseDeployScopeKey(candidate, scope);
    const existing = latestByScope.get(key);
    if (existing === undefined || compareVibeReleaseOrder(candidate, existing) > 0) {
      latestByScope.set(key, candidate);
    }
  }
  return latestByScope;
}

/** O(1) lookup against a precomputed per-scope latest-active-deploy map. */
export function findNewerActiveDeployFromMap<T extends VibeReleaseDeployOrderEntry>(
  target: Pick<VibeReleaseHistoryEntry, "releaseId" | "baseBranch" | "createdAt" | "shippedAt"> & {
    readonly workspaceRoot?: string | null | undefined;
    readonly status?: VibeReleaseHistoryEntry["status"] | undefined;
  },
  latestActiveByScope: ReadonlyMap<string, T>,
  scope?: string | null | VibeReleaseDeployScopeOptions,
): T | null {
  if (target.status !== undefined && target.status !== "shipped") return null;
  const key = vibeReleaseDeployScopeKey(target, scope);
  const latest = latestActiveByScope.get(key);
  if (latest === undefined || latest.releaseId === target.releaseId) return null;
  return compareVibeReleaseOrder(target, latest) < 0 ? latest : null;
}

/**
 * Returns the newest queued or running release in the same `(workspaceRoot, baseBranch)` scope
 * that is strictly newer than `target`, or `null` when no strictly newer deploy is currently active.
 */
export function findNewerActiveDeploy<T extends VibeReleaseDeployOrderEntry>(
  target: Pick<VibeReleaseHistoryEntry, "releaseId" | "baseBranch" | "createdAt" | "shippedAt"> & {
    readonly workspaceRoot?: string | null | undefined;
    readonly status?: VibeReleaseHistoryEntry["status"] | undefined;
  },
  releases: ReadonlyArray<T>,
  scope?: string | null | VibeReleaseDeployScopeOptions,
): T | null {
  return findNewerActiveDeployFromMap(
    target,
    buildLatestActiveDeployByScope(releases, scope),
    scope,
  );
}

export interface VibePendingManualDeploy {
  /** The newest shipped release awaiting manual deploy (target of the Deploy action). */
  readonly latestRelease: VibeReleaseHistoryEntry;
  /** Number of shipped undeployed releases awaiting manual deploy in that scope (at least 1). */
  readonly pendingCount: number;
}

export type VibeManualDeployBannerStatus = "ready" | "queued" | "running";

export interface VibeManualDeployBannerState {
  /** Whether the newest deployable release in scope is ready for manual deploy, queued, or actively deploying. */
  readonly status: VibeManualDeployBannerStatus;
  /** The newest shipped release targeted by the Staged tab manual deploy banner. */
  readonly latestRelease: VibeReleaseHistoryEntry;
  /** Number of shipped releases represented by this deploy banner state (at least 1). */
  readonly pendingCount: number;
}

export interface ResolveVibePendingManualDeployInput {
  readonly board:
    | Pick<VibeBoard, "deployMode" | "deployWorkflowFiles" | "deployPrompt" | "targetBranch">
    | null
    | undefined;
  readonly recentReleases: ReadonlyArray<VibeReleaseHistoryEntry>;
  readonly usesWorktrees?: boolean | undefined;
  readonly deployWorkspaceRoot?: string | null | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly repositoryRoot?: string | null | undefined;
  readonly baseBranch?: string | null | undefined;
}

/** Short user-facing label for a release (version badge, short commit SHA, or release ID prefix). */
export function formatVibeReleaseDeployLabel(
  entry: Pick<VibeReleaseHistoryEntry, "releaseId" | "releaseVersion" | "landedCommits">,
): string {
  const version = entry.releaseVersion?.trim();
  if (version) return version;
  const commit = entry.landedCommits[0]?.trim();
  if (commit) return commit.slice(0, 7);
  return entry.releaseId.slice(0, 8);
}

/**
 * Resolves the latest shipped release awaiting manual deploy on a board in manual deploy mode,
 * along with how many undeployed shipped releases have landed in that scope.
 * Returns `null` when the board is not in manual mode, deploy is unconfigured, or no newer
 * undeployed versioned shipped release is waiting.
 */
export function resolveVibePendingManualDeploy(
  input: ResolveVibePendingManualDeployInput,
): VibePendingManualDeploy | null {
  const banner = resolveVibeManualDeployBannerState(input, { includeActive: false });
  return banner && banner.status === "ready"
    ? { latestRelease: banner.latestRelease, pendingCount: banner.pendingCount }
    : null;
}

/**
 * Resolves the Staged tab manual-deploy banner state for a board in manual deploy mode.
 * Returns `"ready"` when the newest versioned shipped release in scope awaits manual deploy,
 * or `"queued"` / `"running"` while that newest release's deploy is queued or actively running
 * so the UI transitions cleanly from an active Deploy button into a disabled progress state
 * instead of flickering or allowing duplicate clicks.
 */
export function resolveVibeManualDeployBannerState(
  input: ResolveVibePendingManualDeployInput,
  options?: { readonly includeActive?: boolean | undefined },
): VibeManualDeployBannerState | null {
  const board = input.board;
  if (!board || board.deployMode !== "manual") return null;
  if (
    !hasVibeDeployConfig({
      deployWorkflowFiles: board.deployWorkflowFiles,
      deployPrompt: board.deployPrompt,
    })
  ) {
    return null;
  }
  if (input.recentReleases.length === 0) return null;

  const includeActive = options?.includeActive !== false;
  const legacyFallbackScope = resolveVibeReleaseLegacyFallbackScope({
    usesWorktrees: input.usesWorktrees === true,
    deployWorkspaceRoot: input.deployWorkspaceRoot ?? input.workspaceRoot ?? null,
    repositoryRoot: input.repositoryRoot,
    targetBranch: board.targetBranch ?? input.baseBranch ?? null,
  });
  const latestDeployedByScope = input.recentReleases.some(
    (entry) => entry.supersededByDeploy === undefined,
  )
    ? buildLatestDeployedByScope(input.recentReleases, legacyFallbackScope)
    : undefined;
  const latestActiveByScope = input.recentReleases.some(
    (entry) => entry.blockedByNewerDeploy === undefined,
  )
    ? buildLatestActiveDeployByScope(input.recentReleases, legacyFallbackScope)
    : undefined;

  const isSuperseded = (entry: VibeReleaseHistoryEntry): boolean =>
    entry.supersededByDeploy === true ||
    Boolean(entry.deploySupersededBy) ||
    (entry.supersededByDeploy === undefined &&
      latestDeployedByScope !== undefined &&
      findSupersedingDeployedReleaseFromMap(entry, latestDeployedByScope, legacyFallbackScope) !==
        null);

  const isBlockedByActive = (entry: VibeReleaseHistoryEntry): boolean =>
    entry.blockedByNewerDeploy === true ||
    (entry.blockedByNewerDeploy === undefined &&
      latestActiveByScope !== undefined &&
      findNewerActiveDeployFromMap(entry, latestActiveByScope, legacyFallbackScope) !== null);

  const shippedByScope = new Map<string, Array<VibeReleaseHistoryEntry>>();
  for (const entry of input.recentReleases) {
    if (entry.status !== "shipped") continue;
    if (entry.deployConfigured === false) continue;
    // Only versioned releases wait for a manual deploy: a versionless release of items
    // is not deployable, and a workspace deploy is never "pending".
    if (!entry.releaseVersion?.trim()) continue;
    const key = vibeReleaseDeployScopeKey(entry, legacyFallbackScope);
    const list = shippedByScope.get(key);
    if (list) list.push(entry);
    else shippedByScope.set(key, [entry]);
  }

  let best: VibeManualDeployBannerState | null = null;
  for (const entries of shippedByScope.values()) {
    entries.sort((left, right) => compareVibeReleaseOrder(right, left));
    const head = entries[0];
    if (!head) continue;

    let candidate: VibeManualDeployBannerState | null = null;
    if (includeActive && isActiveDeploy(head) && !isSuperseded(head)) {
      let pendingCount = 1;
      for (let index = 1; index < entries.length; index += 1) {
        const entry = entries[index]!;
        if (entry.deployStatus !== null) break;
        if (isSuperseded(entry)) continue;
        pendingCount += 1;
      }
      candidate = {
        status: head.deployStatus,
        latestRelease: head,
        pendingCount,
      };
    } else if (head.deployStatus === null) {
      let latestRelease: VibeReleaseHistoryEntry | null = null;
      let pendingCount = 0;
      for (const entry of entries) {
        if (entry.deployStatus !== null) break;
        if (isSuperseded(entry) || isBlockedByActive(entry)) continue;
        if (latestRelease === null) latestRelease = entry;
        pendingCount += 1;
      }
      if (latestRelease !== null) {
        candidate = {
          status: "ready",
          latestRelease,
          pendingCount,
        };
      }
    }
    if (candidate === null) continue;
    if (best === null || compareVibeReleaseOrder(candidate.latestRelease, best.latestRelease) > 0) {
      best = candidate;
    }
  }
  return best;
}

export interface VibeRepairedDeployBannerState {
  /** The newest failed release cleared by a merged repair in this target. */
  readonly repairedRelease: VibeReleaseHistoryEntry;
  /** The release the Deploy action deploys: the newest deployable release in that target. */
  readonly targetRelease: VibeReleaseHistoryEntry;
  /** Number of deploy targets on this board that have a merged fix waiting to be deployed. */
  readonly pendingTargetCount: number;
}

/**
 * Resolves the calm "Fix merged. Deploy when you're ready." state for a board whose
 * failed deploy was repaired by a merged recovery without queueing a new deploy yet.
 * Ends once any newer deploy attempt of the same target is queued, running, deployed, or failed.
 */
export function resolveVibeRepairedDeployBannerState(
  input: ResolveVibePendingManualDeployInput,
): VibeRepairedDeployBannerState | null {
  const board = input.board;
  if (!board || input.recentReleases.length === 0) return null;

  const legacyFallbackScope = resolveVibeReleaseLegacyFallbackScope({
    usesWorktrees: input.usesWorktrees === true,
    deployWorkspaceRoot: input.deployWorkspaceRoot ?? input.workspaceRoot ?? null,
    repositoryRoot: input.repositoryRoot,
    targetBranch: board.targetBranch ?? input.baseBranch ?? null,
  });
  const latestDeployedByScope = input.recentReleases.some(
    (entry) => entry.supersededByDeploy === undefined,
  )
    ? buildLatestDeployedByScope(input.recentReleases, legacyFallbackScope)
    : undefined;
  const latestActiveByScope = input.recentReleases.some(
    (entry) => entry.blockedByNewerDeploy === undefined,
  )
    ? buildLatestActiveDeployByScope(input.recentReleases, legacyFallbackScope)
    : undefined;

  const isSuperseded = (entry: VibeReleaseHistoryEntry): boolean =>
    entry.supersededByDeploy === true ||
    Boolean(entry.deploySupersededBy) ||
    (entry.supersededByDeploy === undefined &&
      latestDeployedByScope !== undefined &&
      findSupersedingDeployedReleaseFromMap(entry, latestDeployedByScope, legacyFallbackScope) !==
        null);

  const isBlockedByActive = (entry: VibeReleaseHistoryEntry): boolean =>
    entry.blockedByNewerDeploy === true ||
    (entry.blockedByNewerDeploy === undefined &&
      latestActiveByScope !== undefined &&
      findNewerActiveDeployFromMap(entry, latestActiveByScope, legacyFallbackScope) !== null);

  const shippedByScope = new Map<string, Array<VibeReleaseHistoryEntry>>();
  for (const entry of input.recentReleases) {
    if (entry.status !== "shipped") continue;
    const key = vibeReleaseDeployScopeKey(entry, legacyFallbackScope);
    const list = shippedByScope.get(key);
    if (list) list.push(entry);
    else shippedByScope.set(key, [entry]);
  }

  const candidates: Array<{
    readonly repairedRelease: VibeReleaseHistoryEntry;
    readonly targetRelease: VibeReleaseHistoryEntry;
  }> = [];

  for (const entries of shippedByScope.values()) {
    entries.sort((left, right) => compareVibeReleaseOrder(right, left));
    if (entries.some(isActiveDeploy)) continue;
    const latestAttemptedIndex = entries.findIndex((entry) => entry.deployStatus !== null);
    if (latestAttemptedIndex < 0) continue;
    const latestAttempted = entries[latestAttemptedIndex]!;
    if (
      latestAttempted.deployStatus !== "failed" ||
      latestAttempted.deployFailureRepairedAt == null ||
      latestAttempted.deployFailureAcknowledgedAt != null ||
      latestAttempted.deployAbandonedAt != null ||
      latestAttempted.deployFailureSuperseded === true ||
      isSuperseded(latestAttempted) ||
      isBlockedByActive(latestAttempted)
    ) {
      continue;
    }
    let targetRelease: VibeReleaseHistoryEntry | null = null;
    for (let index = 0; index <= latestAttemptedIndex; index += 1) {
      const entry = entries[index]!;
      if (isSuperseded(entry) || isBlockedByActive(entry)) continue;
      if (isVibeReleaseDeployable(entry)) {
        targetRelease = entry;
        break;
      }
    }
    candidates.push({
      repairedRelease: latestAttempted,
      targetRelease: targetRelease ?? latestAttempted,
    });
  }

  if (candidates.length === 0) return null;
  let best = candidates[0]!;
  for (let index = 1; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    const repairedTimeCompare = compareIsoTimestamps(
      candidate.repairedRelease.deployFailureRepairedAt!,
      best.repairedRelease.deployFailureRepairedAt!,
    );
    if (
      repairedTimeCompare > 0 ||
      (repairedTimeCompare === 0 &&
        compareVibeReleaseOrder(candidate.repairedRelease, best.repairedRelease) > 0)
    ) {
      best = candidate;
    }
  }
  return {
    repairedRelease: best.repairedRelease,
    targetRelease: best.targetRelease,
    pendingTargetCount: candidates.length,
  };
}

/** Rank of a grade: 0 is the best (`A+`). */
export function vibeGradeRank(grade: VibeGrade): number {
  return VIBE_GRADES.indexOf(grade);
}

/** True when `grade` is `target` or better. */
export function vibeGradeMeetsTarget(grade: VibeGrade, target: VibeGrade): boolean {
  return vibeGradeRank(grade) <= vibeGradeRank(target);
}

/** The worst grade of a review, or `null` for a review with no grades. */
export function lowestVibeGrade(grades: ReadonlyArray<VibeDisciplineGrade>): VibeGrade | null {
  let lowest: VibeGrade | null = null;
  for (const entry of grades) {
    if (lowest === null || vibeGradeRank(entry.grade) > vibeGradeRank(lowest)) {
      lowest = entry.grade;
    }
  }
  return lowest;
}

/**
 * Whether a review passes: at least one discipline was graded and every one
 * of them is at or above the target. An empty review never passes.
 */
export function vibeReviewPasses(
  grades: ReadonlyArray<VibeDisciplineGrade>,
  target: VibeGrade,
): boolean {
  return grades.length > 0 && grades.every((entry) => vibeGradeMeetsTarget(entry.grade, target));
}

export type VibeReviewAcceptabilityItem = Pick<
  VibeItem,
  "reviewInvalidatedThroughRound" | "deployRecovery" | "computerWait"
> & {
  readonly status?: VibeItemStatus | undefined;
  readonly mergePriority?: boolean | undefined;
};

export type VibeReviewAcceptabilityReview = Pick<
  VibeReview,
  "round" | "status" | "grades" | "createdAt" | "completedAt"
>;

/**
 * True when a review round occurred before or at a merge conflict, deployment
 * error or failed release check and must not be accepted (rolling back to it
 * would discard the conflict resolution or deploy fix, or ship a stale review).
 */
export function isVibeReviewInvalidatedForAccept(
  item: VibeReviewAcceptabilityItem,
  review: Pick<VibeReview, "round" | "createdAt" | "completedAt">,
): boolean {
  const cutoffRound = item.reviewInvalidatedThroughRound ?? null;
  if (cutoffRound !== null && cutoffRound > 0 && review.round <= cutoffRound) {
    return true;
  }
  const deployFailedAt = item.deployRecovery?.failedAt ?? null;
  if (deployFailedAt !== null && compareIsoTimestamps(review.createdAt, deployFailedAt) < 0) {
    return true;
  }
  return false;
}

/**
 * True when a review round is a completed, graded review that can be accepted
 * as the item's snapshot (not running/paused/invalid, not on a merging or
 * merge-priority item, and not invalidated by a subsequent merge conflict,
 * release rejection, or deployment error). A round whose grades are in and only
 * wait for the computer to check them is complete too.
 */
export function isVibeReviewAcceptable(
  item: VibeReviewAcceptabilityItem,
  review: VibeReviewAcceptabilityReview,
): boolean {
  if (item.status !== undefined && !isKnownVibeItemStatus(item.status)) {
    return false;
  }
  if (item.status === "merging" || item.mergePriority === true) {
    return false;
  }
  return (
    review.grades.length > 0 &&
    ((review.status !== "running" && review.status !== "paused") ||
      item.computerWait !== undefined) &&
    review.status !== "invalid" &&
    !isVibeReviewInvalidatedForAccept(item, review)
  );
}

/**
 * Returns the highest-round acceptable graded review for an item, or `null` when
 * none are eligible (for example, when all completed reviews occurred before or at
 * a merge conflict, deployment error or failed release check).
 */
export function latestAcceptableVibeReview<T extends VibeReviewAcceptabilityReview>(
  item: VibeReviewAcceptabilityItem,
  reviews: ReadonlyArray<T>,
): T | null {
  let latest: T | null = null;
  for (const review of reviews) {
    if (!isVibeReviewAcceptable(item, review)) continue;
    if (latest === null || review.round > latest.round) {
      latest = review;
    }
  }
  return latest;
}

const VIBE_KNOWN_ITEM_STATUS_SET: ReadonlySet<string> = new Set<string>(VIBE_KNOWN_ITEM_STATUSES);

/** True when `status` is one of the item statuses natively recognized by this build. */
export function isKnownVibeItemStatus(status: string): status is VibeKnownItemStatus {
  return VIBE_KNOWN_ITEM_STATUS_SET.has(status);
}

/** Human-readable fallback label for any known or unrecognized future item status. */
export function formatVibeItemStatusLabel(status: VibeItemStatus): string {
  switch (status) {
    case "queued":
      return "Queued";
    case "working":
      return "In progress";
    case "waiting-resource":
      return "Waiting on host resource";
    // For another item, a chat or a time. `item.wait` says which.
    case "waiting-merge":
      return "Waiting";
    case "reviewing":
      return "In review";
    case "ready-to-release":
      return "Ready to merge";
    case "merging":
      return "Merging";
    case "done":
      return "Staged";
    case "needs-you":
      return "Needs you";
    default: {
      const words = status
        .replace(/[-_:/]+/gu, " ")
        .replace(/\s+/gu, " ")
        .trim();
      if (words.length === 0) return "Unknown status";
      return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
    }
  }
}

/** Board column an item shows in. Passed/merging items sit in `done`; `needs-you` has its own; unrecognized future statuses fall back to `in-progress`. */
export type VibeColumn = "queue" | "in-progress" | "in-review" | "done" | "needs-you";

export function vibeColumnForStatus(status: VibeItemStatus): VibeColumn {
  switch (status) {
    case "queued":
      return "queue";
    case "working":
    case "waiting-resource":
    case "waiting-merge":
      return "in-progress";
    case "reviewing":
      return "in-review";
    case "ready-to-release":
    case "merging":
    case "done":
      return "done";
    case "needs-you":
      return "needs-you";
    default:
      return "in-progress";
  }
}

/** True while a `waiting-resource` item is owned by an active review rather than a Builder. */
export function isVibeReviewerResourceWait(
  item: Pick<VibeItem, "status"> & {
    readonly resourceWait?: VibeItem["resourceWait"] | undefined;
  },
  reviews?: ReadonlyArray<Pick<VibeReview, "status">> | undefined,
): boolean {
  if (item.status !== "waiting-resource") return false;
  if (item.resourceWait?.role === "reviewer") return true;
  if (item.resourceWait?.role === "builder") return false;
  return reviews?.some((review) => review.status === "running") === true;
}

/** Board column an item shows in, keeping Reviewer resource waits in `in-review`. */
export function vibeColumnForItem(
  item: Pick<VibeItem, "status"> & {
    readonly resourceWait?: VibeItem["resourceWait"] | undefined;
  },
  reviews?: ReadonlyArray<Pick<VibeReview, "status">> | undefined,
): VibeColumn {
  return isVibeReviewerResourceWait(item, reviews) ? "in-review" : vibeColumnForStatus(item.status);
}

/** Built-in editable device resource presets offered in Vibe settings. */
export const VIBE_DEVICE_RESOURCE_PRESETS = [
  {
    presetId: "cpu",
    name: "CPU" as VibeHostResourceName,
    defaultMode: "percentage" as VibeHostResourceMode,
    defaultCapacity: VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP,
    description: "Heavy compiles, test sweeps, or multi-core builds",
  },
  {
    presetId: "gpu",
    name: "GPU" as VibeHostResourceName,
    defaultMode: "percentage" as VibeHostResourceMode,
    defaultCapacity: VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP,
    description: "GPU training, rendering, or shader/video pipelines",
  },
  {
    presetId: "memory",
    name: "Memory" as VibeHostResourceName,
    defaultMode: "percentage" as VibeHostResourceMode,
    defaultCapacity: VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP,
    description: "High-RAM builds, indexing, or large datasets",
  },
] as const;

export function inferVibeHostResourcePresetId(name: string): "cpu" | "gpu" | "memory" | null {
  const key = vibeHostResourceKey(name);
  if (key === "cpu") return "cpu";
  if (key === "gpu") return "gpu";
  if (key === "memory" || key === "ram") return "memory";
  return null;
}

/** Resolves a device resource's effective scheduling mode (presets default to percentage; custom defaults to count). */
export function vibeHostResourceEffectiveMode(
  resource: Pick<VibeHostResourceConfig, "name" | "mode" | "presetId">,
): VibeHostResourceMode {
  if (resource.mode === "percentage" || resource.mode === "count") {
    return resource.mode;
  }
  const presetId = resource.presetId ?? inferVibeHostResourcePresetId(resource.name);
  return presetId ? "percentage" : "count";
}

/** Resolves the effective reservation cap for a resource (90% in percentage mode, configured slots in count mode). */
export function vibeHostResourceBudgetCap(
  resource: Pick<VibeHostResourceConfig, "name" | "mode" | "presetId" | "capacity">,
): number {
  return vibeHostResourceEffectiveMode(resource) === "percentage"
    ? VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP
    : Math.max(1, resource.capacity);
}

/** Canonical reservation unit for a device resource scheduling mode. */
export function vibeHostResourceUnit(mode: VibeHostResourceMode): VibeResourceUnit {
  return mode === "percentage" ? "percent" : "count";
}

/** Priority rank for scheduling: blocker (0) > high (1) > medium / unset (2) > low (3). */
export function vibeItemPriorityRank(priority: VibeItemPriority | null | undefined): number {
  switch (priority) {
    case "blocker":
      return 0;
    case "high":
      return 1;
    case "low":
      return 3;
    case "medium":
    default:
      return 2;
  }
}

/** What decides a ticket's place in line for slots, device resources and merges. */
export interface VibeAllocationRank {
  /** Holds its board and can run (`vibeBoardBlockerKind`): ahead of every other ticket. */
  readonly blocker: VibeBoardBlockerKind | null;
  /** Has priority resource allocation, by its own flag or a priority schedule. */
  readonly allocated: boolean;
  readonly priority: VibeItemPriority | null;
}

/** Read from the ticket as it is now and never stored, so a hold that ends takes its rank along. */
export const vibeAllocationRank = (
  item: Pick<VibeItem, "priorityResourceAllocation" | "schedule" | "priority"> &
    Parameters<typeof vibeBoardBlockerKind>[0],
): VibeAllocationRank => ({
  blocker: vibeBoardBlockerKind(item),
  allocated: hasVibePriorityAllocation(item),
  priority: item.priority ?? null,
});

/** Whether a ticket goes ahead of ordinary ones, and may have work paused to make room for it. */
export const vibeGoesFirst = (rank: VibeAllocationRank): boolean =>
  rank.blocker !== null || rank.allocated;

/**
 * `vibeItemPriorityRank`, except that among priority-allocated tickets one without a ticket
 * priority comes last (4) instead of counting as medium.
 */
export const vibeAllocationPriorityRank = ({
  allocated,
  priority,
}: Pick<VibeAllocationRank, "allocated" | "priority">): number =>
  allocated && priority === null ? 4 : vibeItemPriorityRank(priority);

/** The first place in line that does not go ahead of ordinary tickets. */
export const VIBE_ORDINARY_PLACE_IN_LINE = 6;

/**
 * A ticket's place in line as one number, lowest first: 0 for a board's blocker, 1 to 5 for
 * priority-allocated tickets and 6 to 9 for ordinary ones, each by ticket priority. Blockers of
 * different boards are equal, whatever their own priority or allocation.
 *
 * `placeInLine` in `VibeStore` is the same in SQL.
 */
export const vibePlaceInLine = (rank: VibeAllocationRank): number =>
  rank.blocker !== null
    ? 0
    : (rank.allocated ? 1 : VIBE_ORDINARY_PLACE_IN_LINE) + vibeAllocationPriorityRank(rank);

/** Sorts tickets by `vibePlaceInLine`. */
export const compareVibeAllocationRank = (
  left: VibeAllocationRank,
  right: VibeAllocationRank,
): number => vibePlaceInLine(left) - vibePlaceInLine(right);

/**
 * Whether `incoming` may take what `holder` already has. Only a ticket that goes first may:
 * a board's blocker from everything but another blocker, and a priority-allocated ticket from
 * an ordinary one or from a priority-allocated one of strictly lower ticket priority.
 * Equal tickets never outrank each other, so they cannot take turns pausing one another.
 */
export const vibeAllocationOutranks = (
  incoming: VibeAllocationRank,
  holder: VibeAllocationRank,
): boolean => vibeGoesFirst(incoming) && compareVibeAllocationRank(incoming, holder) < 0;

/** Formats a reservation amount and unit for tickets, badges, and queue rows. */
export function formatVibeResourceAmount(amount: number, unit: VibeResourceUnit): string {
  return unit === "percent" ? `${amount}%` : `${amount} ${amount === 1 ? "slot" : "slots"}`;
}

/** Formats a compact resource estimate label (e.g. `GPU 50%` or `Unity Editor · 1 slot`). */
export function formatVibeResourceEstimate(
  estimate: Pick<VibeResourceEstimate, "resource" | "amount" | "unit" | "legacyFallback">,
): string {
  const suffix =
    estimate.unit === "percent"
      ? `${estimate.amount}%`
      : `${estimate.amount} ${estimate.amount === 1 ? "slot" : "slots"}`;
  return estimate.legacyFallback
    ? `${estimate.resource} ${suffix} (legacy)`
    : `${estimate.resource} ${suffix}`;
}

/** Canonical case-insensitive lookup key for a device resource name (normalizing whitespace and separators). */
export function vibeHostResourceKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/gu, "-");
}

/** Extracts the canonical resource name from either a structured estimate or legacy string entry. */
export function vibeRequiredResourceName(entry: VibeRequiredResourceInput): VibeHostResourceName {
  return typeof entry === "string" ? entry : entry.resource;
}

/** Human-readable badge label for an item waiting on a host resource lease. */
export function formatVibeResourceWaitLabel(
  wait:
    | Pick<VibeItemResourceWait, "resource" | "position" | "state" | "amount" | "unit">
    | null
    | undefined,
): string {
  if (!wait) return "Waiting on host resource";
  const amountText =
    wait.amount !== undefined && wait.unit !== undefined
      ? ` ${wait.unit === "percent" ? `${wait.amount}%` : `${wait.amount} ${wait.amount === 1 ? "slot" : "slots"}`}`
      : "";
  if (wait.state === "granted") {
    return `${wait.resource}${amountText} granted · next slot`;
  }
  return `Waiting on ${wait.resource}${amountText} (position ${Math.max(1, wait.position)})`;
}

/** Human-readable badge label for an item waiting on another board item to merge. */
export function formatVibeMergeWaitLabel(
  wait: Pick<VibeItemMergeWait, "targetItemTitle" | "state" | "resolution"> | null | undefined,
): string {
  if (!wait) return "Waiting on merge";
  if (wait.state === "ready") {
    switch (wait.resolution) {
      case "merged":
      case "done":
        return `${wait.targetItemTitle} merged · next slot`;
      case "deleted":
        return `${wait.targetItemTitle} deleted · next slot`;
      case "cancelled":
        return `${wait.targetItemTitle} cancelled · next slot`;
      case "cleared":
        return "Merge wait cleared · next slot";
      default:
        return "Ready to resume · next slot";
    }
  }
  return `Waiting on ${wait.targetItemTitle} to merge`;
}

/** What ends a wait, for the middle of a sentence such as "Waiting for …". */
export function describeVibeWaitTarget(
  target: VibeItemWaitTarget,
  formatTime: (iso: string) => string,
): string {
  switch (target.kind) {
    case "chat": {
      const title = target.title.trim() || "another";
      const chat = /\bchat$/iu.test(title) ? title : `${title} chat`;
      return target.computer ? `${chat} on ${target.computer}` : chat;
    }
    case "time":
      return formatTime(target.at);
    case "item":
      return `${target.title} to merge`;
    default:
      return "something else";
  }
}

/** What a waiting ticket shows: who or what it waits for, and why, in one line. */
export function formatVibeWaitLabel(
  wait: Pick<VibeItemWait, "target" | "sentence" | "state">,
  formatTime: (iso: string) => string,
): string {
  if (wait.state === "ready") return "The wait is over · next slot";
  const lead = `Waiting ${wait.target.kind === "time" ? "until" : "for"} ${describeVibeWaitTarget(wait.target, formatTime)}`;
  return wait.sentence ? `${lead}: ${wait.sentence}` : lead;
}

/** True while something other than a free slot keeps this ticket from going on. */
export function isVibeItemWaiting(item: Partial<Pick<VibeItem, "wait">>): boolean {
  return item.wait?.state === "waiting";
}

/** True while an item's merge is held on purpose and the condition is not met yet. */
export function isVibeMergeHeld(item: Partial<Pick<VibeItem, "mergeAfter">>): boolean {
  return item.mergeAfter != null && item.mergeAfter.metAt === undefined;
}

/**
 * True when a ticket needs the owner because of its merge hold: a ticket it waited for was deleted
 * or given up, or the hold ended (`metAt` is set) and the merge could not start. Retry ends the
 * hold and starts the merge.
 */
export function isVibeMergeAfterBroken(
  item: Pick<VibeItem, "status" | "attention"> & Partial<Pick<VibeItem, "mergeAfter">>,
): boolean {
  return (
    item.status === "needs-you" &&
    item.attention?.kind === "merge-blocked" &&
    item.mergeAfter?.brokenAt !== undefined &&
    item.mergeAfter.brokenAt === item.attention.at
  );
}

type VibeContainedCondition = Extract<VibeMergeAfter["condition"], { readonly kind: "contained" }>;

/**
 * What a ticket's mark says when its work is contained in another ticket, or `null` without one.
 * The mark stays on a ticket that needs the owner because the other one did not bring it along.
 */
export function vibeContainedIn(
  item: Partial<Pick<VibeItem, "mergeAfter">>,
): VibeContainedCondition | null {
  const condition = item.mergeAfter?.condition;
  return condition?.kind === "contained" ? condition : null;
}

/**
 * True while a ticket waits for the ticket that contains its work, or for Git to check that it
 * came along. Nothing may start, ship or reset it until then.
 */
export function isVibeContained(item: Partial<Pick<VibeItem, "mergeAfter">>): boolean {
  return (
    vibeContainedIn(item) !== null &&
    item.mergeAfter?.brokenAt === undefined &&
    item.mergeAfter?.metAt === undefined
  );
}

/**
 * Why a ticket cannot be marked as contained in another one right now, or `null` when the ticket
 * itself allows it. The server also checks the board and the other ticket.
 */
export function vibeContainedInRefusal(
  item: Pick<
    VibeItem,
    "status" | "attention" | "mergePriority" | "workspaceKind" | "mergedCommit" | "deployRecovery"
  > &
    Partial<Pick<VibeItem, "mergeAfter" | "mergeGroup" | "schedule">>,
): string | null {
  if (item.status === "done" || vibeRecoveryAwaitsRedeploy(item)) {
    return "This ticket is already merged or done.";
  }
  if (item.mergeGroup != null) {
    return "This ticket merges together with other tickets. Undo that group first.";
  }
  if (item.workspaceKind === "folder") {
    return "This ticket works in the project folder without a Git branch, so Git cannot tell where its work landed.";
  }
  if (item.deployRecovery) {
    return "This ticket repairs a failed deploy, so another ticket cannot close it.";
  }
  if (item.schedule != null) return "This ticket runs on a schedule. Remove the schedule first.";
  if (isVibeMergeHeld(item) && vibeContainedIn(item) === null && !isVibeMergeAfterBroken(item)) {
    return "This ticket's merge is held. Lift the hold first.";
  }
  switch (item.status) {
    case "queued":
    case "ready-to-release":
      return null;
    case "merging":
      return "This ticket is merging. Cancel its merge first.";
    case "needs-you":
      if (item.attention?.kind === "reviewer-edit-cancelled") {
        return "This ticket was given up. Retry it first.";
      }
      if (item.attention?.kind === "owner-question") {
        return "Answer the question in the agent's chat first.";
      }
      if (vibeItemAwaitsReviewerEditDecision(item) || vibeItemHasBlockedCheckoutCommit(item)) {
        return "Resolve the paused checkout first.";
      }
      return isVibeComputerBusyPause(item)
        ? "This ticket's work is finished and waits for a check. Choose Retry now first."
        : null;
    default:
      return "An agent is on this ticket. Move it back to Queue first.";
  }
}

/**
 * True when a contained ticket that had not passed its review needs the owner, because the other
 * ticket did not bring its work along. Retry puts it back in the queue; there is nothing to merge.
 */
export function isVibeContainedUnreviewedBroken(
  item: Pick<VibeItem, "status" | "attention"> & Partial<Pick<VibeItem, "mergeAfter">>,
): boolean {
  return (
    vibeContainedIn(item) !== null &&
    isVibeMergeAfterBroken(item) &&
    item.attention?.resumeStatus === "queued"
  );
}

/** The tickets a merge hold still waits for. */
export function vibeMergeAfterWaitingTargets(
  mergeAfter: VibeMergeAfter | null | undefined,
): ReadonlyArray<VibeMergeAfterTarget> {
  if (mergeAfter?.condition.kind === "contained") {
    return mergeAfter.condition.target.state === "waiting" ? [mergeAfter.condition.target] : [];
  }
  return mergeAfter?.condition.kind === "items"
    ? mergeAfter.condition.targets.filter((target) => target.state === "waiting")
    : [];
}

/** Joins ticket titles for a sentence: "A", "A and B", or "A and 2 others". */
export function formatVibeTitles(titles: ReadonlyArray<string>): string {
  const [first = "", second] = titles;
  if (second === undefined) return first;
  return titles.length === 2
    ? `${first} and ${second}`
    : `${first} and ${titles.length - 1} others`;
}

/**
 * The one line a held ticket shows, such as "Merges after Add shared schema" or "Merge held
 * until released". `formatTime` writes a UTC timestamp for whoever reads the line, so a client
 * passes the viewer's time zone.
 */
export function formatVibeMergeAfterLabel(
  item: Pick<VibeItem, "status"> & { readonly mergeAfter: VibeMergeAfter },
  formatTime: (iso: string) => string,
): string {
  const { condition, metAt } = item.mergeAfter;
  if (metAt !== undefined) {
    return item.status === "ready-to-release"
      ? "Merges when the board runs"
      : "Merges once its review passes";
  }
  switch (condition.kind) {
    case "items": {
      const gone = condition.targets.filter((target) => target.state === "gone");
      if (gone.length > 0) {
        return `Merge held: ${formatVibeTitles(gone.map(({ title }) => title))} will not land`;
      }
      const waiting = vibeMergeAfterWaitingTargets(item.mergeAfter);
      return `Merges after ${formatVibeTitles(waiting.map(({ title }) => title))}`;
    }
    case "time":
      return `Merges ${formatTime(condition.at)}`;
    case "release":
      return "Merge held until released";
    case "contained": {
      const { target, landed, checkFailed } = condition;
      const label = `Contained in ${target.title}`;
      if (target.state === "gone") return `${label}, which will not land`;
      if (landed === undefined) return label;
      if (item.mergeAfter.brokenAt !== undefined)
        return `${label}, which landed. This one was not closed`;
      return checkFailed
        ? `${label}, which landed. Git could not check it yet`
        : `${label}, which landed. Checking its commits`;
    }
    default:
      return "Merge held";
  }
}

/** The other tickets a ticket merges together with, oldest first; empty for an ordinary ticket. */
export function vibeMergeGroupMates(
  item: Pick<VibeItem, "itemId"> & Partial<Pick<VibeItem, "mergeGroup">>,
): ReadonlyArray<VibeMergeGroupMember> {
  return item.mergeGroup?.members.filter(({ itemId }) => itemId !== item.itemId) ?? [];
}

/** Whether a passed ticket waits for its group, not for approval: another one is not ready yet. */
export function isVibeWaitingForMergeGroup<
  T extends Pick<VibeItem, "itemId" | "status"> & Partial<Pick<VibeItem, "mergeGroup">>,
>(item: T): item is T & { readonly mergeGroup: VibeMergeGroup } {
  return (
    item.status === "ready-to-release" &&
    item.mergeGroup != null &&
    (item.mergeGroup.merging === true || vibeMergeGroupMates(item).some(({ ready }) => !ready))
  );
}

/** The one line a grouped ticket shows, such as "Merges together with Add shared schema". */
export function formatVibeMergeGroupLabel(
  item: Pick<VibeItem, "itemId"> & { readonly mergeGroup: VibeMergeGroup },
): string {
  return `${item.mergeGroup.merging ? "Merging" : "Merges"} together with ${formatVibeTitles(
    vibeMergeGroupMates(item).map(({ title }) => title),
  )}`;
}

/** The same with the reason, such as "Merges together with Add login: one release". */
export function describeVibeMergeGroup(
  item: Pick<VibeItem, "itemId"> & { readonly mergeGroup: VibeMergeGroup },
): string {
  const label = formatVibeMergeGroupLabel(item);
  return item.mergeGroup.reason ? `${label}: ${item.mergeGroup.reason}` : label;
}

/** Validates and deduplicates owner-configured device resource definitions for an execution device. */
export function normalizeVibeHostResources(
  resources: ReadonlyArray<{
    readonly name: string;
    readonly mode?: VibeHostResourceMode | undefined;
    readonly capacity?: number | undefined;
    readonly kind?: "preset" | "custom" | undefined;
    readonly presetId?: "cpu" | "gpu" | "memory" | null | undefined;
  }>,
):
  | { readonly ok: true; readonly resources: ReadonlyArray<VibeHostResourceConfig> }
  | { readonly ok: false; readonly detail: string } {
  const seen = new Set<string>();
  const normalized: Array<VibeHostResourceConfig> = [];
  for (const entry of resources) {
    const trimmed = entry.name.trim().replace(/\s+/gu, " ");
    if (trimmed.length === 0) {
      return { ok: false, detail: "Device resource names cannot be empty." };
    }
    if (containsControlChar(trimmed)) {
      return {
        ok: false,
        detail: `Device resource "${trimmed}" cannot contain control characters.`,
      };
    }
    if (trimmed.length > VIBE_HOST_RESOURCE_NAME_MAX_LENGTH) {
      return {
        ok: false,
        detail: `Device resource "${trimmed.slice(0, 32)}…" exceeds the ${VIBE_HOST_RESOURCE_NAME_MAX_LENGTH}-character limit.`,
      };
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/u.test(trimmed)) {
      return {
        ok: false,
        detail: `Device resource "${trimmed}" must start with a letter or digit and use only letters, digits, spaces, ".", "_" or "-".`,
      };
    }
    const key = vibeHostResourceKey(trimmed);
    if (seen.has(key)) {
      return { ok: false, detail: `Duplicate device resource "${trimmed}".` };
    }
    seen.add(key);
    const presetId =
      entry.presetId !== undefined ? entry.presetId : inferVibeHostResourcePresetId(trimmed);
    const kind = entry.kind ?? (presetId ? "preset" : "custom");
    if (
      entry.mode !== undefined &&
      !(VIBE_HOST_RESOURCE_MODES as ReadonlyArray<string>).includes(entry.mode)
    ) {
      return {
        ok: false,
        detail: `Device resource "${trimmed}" mode must be "percentage" or "count".`,
      };
    }
    const mode: VibeHostResourceMode = entry.mode ?? (presetId ? "percentage" : "count");
    let effectiveCapacity: number;
    if (mode === "percentage") {
      if (entry.capacity !== undefined) {
        if (
          !Number.isFinite(entry.capacity) ||
          !Number.isInteger(entry.capacity) ||
          entry.capacity < 1 ||
          entry.capacity > VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP
        ) {
          return {
            ok: false,
            detail: `Device resource "${trimmed}" is in percentage mode; budget cap is fixed at ${VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP}% (received ${String(entry.capacity)}).`,
          };
        }
      }
      effectiveCapacity = VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP;
    } else {
      const rawCapacity = entry.capacity ?? 1;
      if (
        !Number.isFinite(rawCapacity) ||
        !Number.isInteger(rawCapacity) ||
        rawCapacity < 1 ||
        rawCapacity > VIBE_MAX_HOST_RESOURCE_CAPACITY
      ) {
        return {
          ok: false,
          detail: `Device resource "${trimmed}" capacity must be an integer between 1 and ${VIBE_MAX_HOST_RESOURCE_CAPACITY}.`,
        };
      }
      effectiveCapacity = rawCapacity;
    }
    normalized.push({
      name: trimmed as VibeHostResourceName,
      mode,
      capacity: NonNegativeInt.make(effectiveCapacity),
      kind,
      presetId: presetId ?? null,
    });
    if (normalized.length > VIBE_MAX_HOST_RESOURCES) {
      return {
        ok: false,
        detail: `At most ${VIBE_MAX_HOST_RESOURCES} device resources can be configured per device.`,
      };
    }
  }
  return { ok: true, resources: normalized };
}

/**
 * Validates and resolves an item's requested heavy device resource estimates against the active
 * device pool. Accepts structured `{ resource, amount, unit }` estimates and legacy string names
 * (converting legacy unitless entries into explicit `legacyFallback: true` records).
 */
export function resolveVibeRequiredResources(
  requested: ReadonlyArray<VibeRequiredResourceInput>,
  configured: ReadonlyArray<
    Pick<VibeHostResourceConfig, "name" | "mode" | "capacity" | "presetId">
  >,
):
  | { readonly ok: true; readonly resources: ReadonlyArray<VibeResourceEstimate> }
  | { readonly ok: false; readonly detail: string } {
  if (requested.length === 0) {
    return { ok: true, resources: [] };
  }
  const byKey = new Map<
    string,
    Pick<VibeHostResourceConfig, "name" | "mode" | "capacity" | "presetId">
  >();
  for (const entry of configured) {
    byKey.set(vibeHostResourceKey(entry.name), entry);
  }
  if (byKey.size === 0) {
    return {
      ok: false,
      detail:
        "No device resources are currently enabled on this device. Enable resources in Vibe settings before reserving them.",
    };
  }
  const seen = new Set<string>();
  const resolved: Array<VibeResourceEstimate> = [];
  for (const raw of requested) {
    const isLegacyString = typeof raw === "string";
    const rawName = isLegacyString ? raw : raw.resource;
    const trimmed = typeof rawName === "string" ? rawName.trim() : "";
    if (trimmed.length === 0) {
      if (isLegacyString) continue;
      return {
        ok: false,
        detail: "Device resource estimate name cannot be empty.",
      };
    }
    const key = vibeHostResourceKey(trimmed);
    const canonical = byKey.get(key);
    if (!canonical) {
      const available = [...byKey.values()].map((entry) => entry.name).join(", ");
      return {
        ok: false,
        detail: `Device resource "${trimmed}" is not configured on this device (available: ${available}).`,
      };
    }
    if (seen.has(key)) {
      if (isLegacyString) continue;
      return {
        ok: false,
        detail: `Duplicate device resource estimate for "${canonical.name}".`,
      };
    }
    seen.add(key);

    const mode = vibeHostResourceEffectiveMode(canonical);
    const expectedUnit = vibeHostResourceUnit(mode);
    const cap = vibeHostResourceBudgetCap(canonical);

    if (isLegacyString) {
      resolved.push({
        resource: canonical.name,
        amount: NonNegativeInt.make(
          mode === "percentage" ? VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP : 1,
        ),
        unit: expectedUnit,
        legacyFallback: true,
      });
    } else {
      if (
        !(VIBE_RESOURCE_UNITS as ReadonlyArray<string>).includes(raw.unit) ||
        raw.unit !== expectedUnit
      ) {
        if (raw.legacyFallback === true) {
          // Allow explicit legacy records to adapt cleanly if a device resource switched modes.
          resolved.push({
            resource: canonical.name,
            amount: NonNegativeInt.make(
              mode === "percentage" ? VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP : 1,
            ),
            unit: expectedUnit,
            legacyFallback: true,
          });
        } else {
          return {
            ok: false,
            detail:
              mode === "percentage"
                ? `Device resource "${canonical.name}" uses percentage mode; specify unit "percent" (1-${cap}%) instead of "${String(raw.unit)}".`
                : `Device resource "${canonical.name}" uses count mode; specify unit "count" (1-${cap}) instead of "${String(raw.unit)}".`,
          };
        }
      } else {
        const amount = raw.amount;
        if (!Number.isFinite(amount) || !Number.isInteger(amount) || amount < 1 || amount > cap) {
          return {
            ok: false,
            detail:
              mode === "percentage"
                ? `Estimate for "${canonical.name}" must be a whole percentage between 1 and ${cap}% (received ${String(amount)}).`
                : `Estimate for "${canonical.name}" must be a whole slot count between 1 and ${cap} (received ${String(amount)}).`,
          };
        }
        resolved.push({
          resource: canonical.name,
          amount: NonNegativeInt.make(amount),
          unit: expectedUnit,
          ...(raw.legacyFallback === true ? { legacyFallback: true } : {}),
        });
      }
    }

    if (resolved.length > VIBE_MAX_HOST_RESOURCES) {
      return {
        ok: false,
        detail: `At most ${VIBE_MAX_HOST_RESOURCES} device resources can be reserved per item.`,
      };
    }
  }
  return { ok: true, resources: resolved };
}

/** Worktree items or items with a landed merge commit move to the shipped archive after landing. */
export function isVibeItemInShippedArchive(item: {
  readonly status: VibeItemStatus;
  readonly workspaceKind: VibeWorkspaceKind | null;
  readonly mergedCommit?: string | null | undefined;
}): boolean {
  return (
    item.status === "done" && (item.workspaceKind === "worktree" || Boolean(item.mergedCommit))
  );
}

export function vibeItemAwaitsReviewerEditDecision(item: Pick<VibeItem, "status" | "attention">) {
  return item.status === "needs-you" && item.attention?.kind === "reviewer-edited";
}

/** The user can retry an acknowledged commit in the current attempt. */
export function vibeItemHasBlockedCheckoutCommit(item: Pick<VibeItem, "status" | "attention">) {
  return (
    item.status === "needs-you" &&
    (item.attention?.kind === "review-commit-blocked" ||
      item.attention?.kind === "release-commit-blocked")
  );
}

export type VibeItemAcceptEligibilityInput = Pick<
  VibeItem,
  | "status"
  | "attention"
  | "deployRecovery"
  | "reviewRound"
  | "submittedSummary"
  | "worktreePath"
  | "mergePriority"
> &
  Partial<Pick<VibeItem, "mergeAfter" | "computerWait">>;

/**
 * Returns a plain-language reason why an item cannot currently be accepted as-is,
 * or `null` when the item itself is eligible for the Accept action.
 */
export function getVibeItemAcceptIneligibilityReason(
  item: VibeItemAcceptEligibilityInput,
): string | null {
  if (!isKnownVibeItemStatus(item.status)) {
    return `This item has status "${item.status}", which this version of Solla Code does not recognize yet. Update Solla Code to manage it.`;
  }
  if (vibeItemAwaitsReviewerEditDecision(item)) {
    return "Choose Resume anyway or Cancel on the paused item first.";
  }
  if (item.attention?.kind === "reviewer-edit-cancelled") {
    return "Use Retry now to continue from this state.";
  }
  if (vibeItemHasBlockedCheckoutCommit(item)) {
    return item.attention?.kind === "release-commit-blocked"
      ? "Use Retry merge to continue from this state."
      : "Use Retry now to continue from this state.";
  }
  if (item.deployRecovery?.manual || item.deployRecovery?.capacityHold) {
    return "Retry the recovery item, retry the deploy from Merge History, or use Abandon deploy & delete to release the hold.";
  }
  if (item.status === "done") {
    return "This item is already staged.";
  }
  // A merge that only waits for its check has moved nothing yet.
  if (item.status === "merging" && item.computerWait === undefined) {
    return "This item is already merging into its base branch.";
  }
  if (item.status === "ready-to-release") {
    return "This item is already staged for Merge. Approve & Merge it from Merge instead.";
  }
  if (item.mergePriority) {
    return "This item is fixing a merge-priority blocker and cannot be accepted until it passes review and finishes merging.";
  }
  if (item.status === "queued") {
    return "Queued items have not started yet. Start the item first.";
  }
  if (item.status === "needs-you") {
    if (isVibeContainedUnreviewedBroken(item)) {
      return "This item has not passed its review yet. Use Retry now to put it back in the queue.";
    }
    if (item.attention?.kind === "merge-blocked" && !isVibeReleaseRetestPause(item.attention)) {
      return "This item already finished review and is blocked on merging. Use Retry merge instead.";
    }
    if (item.attention?.kind === "setup-failed" || item.attention?.kind === "low-disk") {
      return "This item does not have a completed workspace yet. Resolve the error and retry instead.";
    }
    if (
      item.attention?.kind === "dispatch-failed" &&
      item.reviewRound === 0 &&
      !item.submittedSummary &&
      !item.worktreePath
    ) {
      return "This item has not started work yet. Use Retry now instead.";
    }
  }
  return null;
}

/** True when the item itself is in a state where Accept as-is is meaningful and allowed. */
export function canAcceptVibeItem(item: VibeItemAcceptEligibilityInput): boolean {
  return getVibeItemAcceptIneligibilityReason(item) === null;
}

/** True when a board-level blocker or pending interrupt hold temporarily blocks accepting this item. */
export function isVibeItemAcceptHeld(
  item: Pick<VibeItem, "status" | "workspaceKind">,
  activationHold: string | null | undefined,
): boolean {
  return (
    Boolean(activationHold) && (item.status === "needs-you" || item.workspaceKind === "worktree")
  );
}

export interface VibeAcceptOutcomeDescription {
  readonly willStopActiveTurn: boolean;
  readonly willResetWorktree: boolean;
  readonly willAutoMerge: boolean;
  readonly effectiveTargetBranch: string;
  readonly snapshotSummary: string;
  readonly destinationSummary: string;
  readonly pipelineSafetySummary: string;
  readonly buttonTooltip: string;
}

/**
 * Summarizes the concrete, isolated effect of accepting an item or a specific graded
 * review snapshot so every Accept entry point communicates identical, accurate behavior.
 */
export function describeVibeAcceptOutcome(input: {
  readonly item: Pick<
    VibeItem,
    "status" | "workspaceKind" | "branch" | "baseBranch" | "deployRecovery" | "computerWait"
  >;
  readonly targetReview?:
    | Pick<VibeReview, "round" | "reviewedCommit" | "grades">
    | null
    | undefined;
  readonly releaseApproval?: VibeReleaseApprovalMode | undefined;
  readonly targetBranch?: string | null | undefined;
  /** Every active merge on the board, `item` included. */
  readonly activeMergeCount?: number | undefined;
  readonly activeDeployCount?: number | undefined;
}): VibeAcceptOutcomeDescription {
  const { item } = input;
  const targetReview = input.targetReview ?? null;
  const releaseApproval = input.releaseApproval ?? "auto";
  // A merge that waits for the computer is one of the active merges itself.
  const activeMergeCount = Math.max(
    0,
    (input.activeMergeCount ?? 0) - (item.status === "merging" ? 1 : 0),
  );
  const activeDeployCount = Math.max(0, input.activeDeployCount ?? 0);
  const isWorktree = item.workspaceKind === "worktree";
  const willStopActiveTurn =
    (item.status === "working" || item.status === "reviewing") && !onlyWaitsForVibeComputer(item);
  const willResetWorktree = isWorktree && Boolean(targetReview?.reviewedCommit);
  const willAutoMerge =
    isWorktree &&
    (releaseApproval === "auto" || item.deployRecovery !== undefined || item.status === "merging");
  const effectiveTargetBranch =
    normalizeOptionalTrimmed(input.targetBranch, item.baseBranch) ?? "base branch";
  const branchLabel = item.branch ?? "this item's branch";
  const activeRoleLabel = item.status === "reviewing" ? "Reviewer" : "Builder";

  let snapshotSummary: string;
  if (willResetWorktree && targetReview?.reviewedCommit) {
    const shortSha = targetReview.reviewedCommit.slice(0, 8);
    snapshotSummary = willStopActiveTurn
      ? `Stops this item's active ${activeRoleLabel} turn and resets only ${branchLabel} to Round ${targetReview.round}'s reviewed commit (${shortSha}). Unreviewed edits on this item after Round ${targetReview.round} will be discarded.`
      : `Resets only ${branchLabel} to Round ${targetReview.round}'s reviewed commit (${shortSha}). Any unreviewed edits on this item after Round ${targetReview.round} will be discarded.`;
  } else if (isWorktree) {
    snapshotSummary = willStopActiveTurn
      ? `Stops this item's active ${activeRoleLabel} turn and keeps all current worktree changes on ${branchLabel}.`
      : `Accepts the current worktree state on ${branchLabel} as-is.`;
  } else {
    snapshotSummary = willStopActiveTurn
      ? `Stops this item's active ${activeRoleLabel} turn and marks the current workspace state Staged.`
      : "Accepts this item's current work and marks it Staged.";
  }

  let destinationSummary: string;
  if (!isWorktree) {
    destinationSummary = "Moves this item straight to Staged.";
  } else if (willAutoMerge) {
    destinationSummary =
      activeMergeCount > 0
        ? `Safely queues behind ${activeMergeCount === 1 ? "the active merge" : `${activeMergeCount} active merges`} to auto-merge into ${effectiveTargetBranch}.`
        : `Queues for Auto-merge into ${effectiveTargetBranch}.`;
  } else {
    destinationSummary = `Stages on ${branchLabel} in the Staged lane (Ready to merge) until you merge into ${effectiveTargetBranch} from Merge.`;
  }

  let pipelineSafetySummary: string;
  if (activeMergeCount > 0 && activeDeployCount > 0) {
    pipelineSafetySummary = `Safe for the board: ${activeMergeCount === 1 ? "the active merge" : `${activeMergeCount} active merges`}, ${activeDeployCount === 1 ? "the active deployment" : `${activeDeployCount} active deployments`}, and other queued items will not be interrupted.`;
  } else if (activeMergeCount > 0) {
    pipelineSafetySummary = `Safe for the board: ${activeMergeCount === 1 ? "the in-flight merge" : `${activeMergeCount} in-flight merges`} and other queued items will not be interrupted.`;
  } else if (activeDeployCount > 0) {
    pipelineSafetySummary = `Safe for the board: ${activeDeployCount === 1 ? "the active deployment" : `${activeDeployCount} active deployments`} and other queued items will not be interrupted.`;
  } else {
    pipelineSafetySummary =
      "Isolated to this item — active merges, deployments, and other queued items are unaffected.";
  }

  const lowest = targetReview ? lowestVibeGrade(targetReview.grades) : null;
  const targetLabel = targetReview
    ? `Round ${targetReview.round}${lowest ? ` (${lowest})` : ""}`
    : "current work";
  const nextStepShort = !isWorktree
    ? "move to Staged"
    : willAutoMerge
      ? `queue for Auto-merge into ${effectiveTargetBranch}`
      : "stage for Merge";
  const buttonTooltip = `Review confirmation to accept ${targetLabel} and ${nextStepShort} without interrupting other merges or deploys.`;

  return {
    willStopActiveTurn,
    willResetWorktree,
    willAutoMerge,
    effectiveTargetBranch,
    snapshotSummary,
    destinationSummary,
    pipelineSafetySummary,
    buttonTooltip,
  };
}

/** Paused work keeps its slot until it is resolved or returned to the queue, except a merged
 * recovery that only waits for its deploy and a worktree item that only waits for a busy
 * computer: no agent has anything left to do on either. A folder item keeps its slot, since
 * other work would change the files its review covers.
 * Keep this separate from live turns so a paused item stays editable and retryable. */
export function vibeItemReservesAgentCapacity(
  item: Pick<VibeItem, "status"> &
    Partial<
      Pick<
        VibeItem,
        "attention" | "mergedCommit" | "deployRecovery" | "workspaceKind" | "computerWait"
      >
    >,
) {
  const onlyWaitsForComputer =
    onlyWaitsForVibeComputer(item) ||
    isVibeComputerBusyPause({ status: item.status, attention: item.attention ?? null });
  if (item.workspaceKind === "worktree" && onlyWaitsForComputer) return false;
  return (
    vibeItemHoldsAgentSlot(item.status) ||
    (item.status === "needs-you" &&
      item.attention?.kind !== "reviewer-edit-cancelled" &&
      !vibeRecoveryAwaitsRedeploy(item))
  );
}

/**
 * True when a merging worktree item waits behind another item's board hold.
 * Its merge step stops at the hold before any Git or Release Agent work, so it
 * gives its agent slot back: counted, parked merges could fill the board and
 * the queued blocker they wait on could never start. An audit already running
 * when the hold began is a running agent, so its merge keeps the slot until the
 * audit ends. `blockerId` is the board gate's current blocker.
 */
export function vibeMergeParkedBehindHold(
  item: Pick<VibeItem, "itemId" | "status" | "workspaceKind" | "releaseAuditRunning">,
  blockerId: VibeItemId | null,
): boolean {
  return (
    item.status === "merging" &&
    item.workspaceKind === "worktree" &&
    item.releaseAuditRunning !== true &&
    blockerId !== null &&
    blockerId !== item.itemId
  );
}

/**
 * Items that take one of the board's agent slots: running work and Needs you
 * items, but not merges parked behind the hold (`vibeMergeParkedBehindHold`).
 */
export function vibeItemTakesAgentSlot(
  item: Pick<VibeItem, "itemId" | "status" | "workspaceKind" | "releaseAuditRunning"> &
    Partial<Pick<VibeItem, "attention" | "mergedCommit" | "deployRecovery" | "computerWait">>,
  blockerId: VibeItemId | null,
): boolean {
  return vibeItemReservesAgentCapacity(item) && !vibeMergeParkedBehindHold(item, blockerId);
}

/**
 * Statuses in which a merge priority holds the board. Needs you is one of them
 * whatever stopped the item (a provider failure, a usage or sign-in pause, a
 * crash or a failed merge step): the merge has not landed, so nothing else
 * starts until it lands, the owner cancels or vetoes the hold, or deletes it.
 * `waiting-merge` is not: a merge priority cannot wait on work the hold stops.
 *
 * `VibeStore.activationBlocker` filters on this same list in SQL.
 */
export const VIBE_BOARD_HOLDING_STATUSES = [
  "working",
  "reviewing",
  "merging",
  "waiting-resource",
  "queued",
  "needs-you",
] as const satisfies ReadonlyArray<VibeItemStatus>;

/** True when this item holds the board's activation gate. A merge held on purpose never does. */
export function vibeItemHoldsBoard(
  item: Pick<VibeItem, "status" | "mergePriority"> & Partial<Pick<VibeItem, "mergeAfter">>,
): boolean {
  return (
    item.mergePriority === true &&
    !isVibeMergeHeld(item) &&
    (VIBE_BOARD_HOLDING_STATUSES as ReadonlyArray<VibeItemStatus>).includes(item.status)
  );
}

/** True for a deploy recovery with nothing to run: only the owner can end its hold. */
export function vibeRecoveryCannotRun(item: Partial<Pick<VibeItem, "deployRecovery">>): boolean {
  return item.deployRecovery?.capacityHold === true || item.deployRecovery?.targetBranch === null;
}

/**
 * The kind of blocker a ticket is while it holds its board and may run, or `null`. Such a
 * ticket goes ahead of every other one. This is narrower than `vibeItemHoldsBoard`: a blocker
 * the owner stopped, or a recovery with nothing to run, keeps the board but not its place.
 */
export function vibeBoardBlockerKind(
  item: Parameters<typeof vibeItemHoldsBoard>[0] & Parameters<typeof vibeItemHoldStopped>[0],
): VibeBoardBlockerKind | null {
  if (
    !vibeItemHoldsBoard(item) ||
    vibeRecoveryCannotRun(item) ||
    vibeItemHoldVetoed(item) ||
    vibeItemHoldStopped(item)
  ) {
    return null;
  }
  return item.deployRecovery ? "deploy" : "merge";
}

/**
 * Selects the item that owns the board's activation gate. Items arrive in queue
 * order. Running holders come first, then queued ones, then the rest; the SQL
 * in `VibeStore.activationBlocker` uses the same order.
 */
export function vibeActivationBlocker(items: ReadonlyArray<VibeItem>): VibeItem | undefined {
  const holders = items.filter(vibeItemHoldsBoard);
  return (
    holders.find(
      (item) =>
        item.status === "waiting-resource" ||
        vibeItemHoldsAgentSlot(item.status) ||
        vibeItemAwaitsReviewerEditDecision(item) ||
        vibeItemHasBlockedCheckoutCommit(item),
    ) ??
    holders.find((item) => item.status === "queued") ??
    holders[0]
  );
}

export const VIBE_MODEL_ROLE_LABELS: Readonly<Record<VibeModelRole, string>> = {
  builder: "Builder",
  advisor: "Advisor",
  reviewer: "Reviewer",
  release: "Merge Agent",
};

const USAGE_PAUSE_PATTERN =
  /^(Builder|Advisor|Reviewer|(?:Merge|Release) Agent) paused on (?:a|provider) usage limit\b/u;

/** The role whose chat ran out of usage, or `null` when the ticket stopped for another reason. */
export function vibeUsagePauseRole(
  attention: Pick<VibeAttention, "kind" | "message"> | null | undefined,
): VibeModelRole | null {
  if (attention?.kind === "usage-limit") {
    switch (USAGE_PAUSE_PATTERN.exec(attention.message)?.[1]) {
      case "Builder":
        return "builder";
      case "Advisor":
        return "advisor";
      case "Reviewer":
        return "reviewer";
      case undefined:
        return null;
      default:
        return "release";
    }
  }
  // The chat was refused before its first turn. Only the Reviewer's note names its role.
  if (
    attention?.kind === "dispatch-failed" &&
    /\busage or credit limit\b/iu.test(attention.message)
  ) {
    return /\breviewer\b/iu.test(attention.message) ? "reviewer" : "builder";
  }
  return null;
}

/**
 * A Builder or Advisor paused on a provider usage limit. While one sits in Needs you, the
 * scheduler starts no work on that board that would run on the same account and model (see
 * `vibeUsagePauseCovers`), so it does not run into the same limit.
 */
export function isVibeUsageLimitedAttention(attention: VibeItem["attention"]): boolean {
  const role = vibeUsagePauseRole(attention);
  return attention?.kind === "usage-limit" && (role === "builder" || role === "advisor");
}

/** The account and model a chat ran on. `null` is a part nobody can tell any more. */
export type VibeModelUse = Pick<VibeUsagePause, "instanceId" | "model">;

/**
 * Whether a chat on `next` would run into the limit that stopped a chat on `paused`. Some limits
 * count one model and some the whole account, and a provider rarely says which. Another model on
 * the account may therefore go on: when the whole account is spent it pauses too, and from then
 * on it holds the rest of its kind back. An unknown account or model counts as the same one.
 */
export function vibeUsagePauseCovers(paused: VibeModelUse, next: VibeModelUse | null): boolean {
  if (next === null || paused.instanceId === null || next.instanceId === null) return true;
  if (paused.instanceId !== next.instanceId) return false;
  return paused.model === null || next.model === null || paused.model === next.model;
}

/**
 * Items being built, reviewed or audited for release now, leaving out `exceptId`.
 */
export function countVibeRunningItems(
  items: ReadonlyArray<Pick<VibeItem, "itemId" | "status" | "releaseAuditRunning">>,
  exceptId: VibeItemId,
): number {
  return items.filter(
    (item) =>
      item.itemId !== exceptId &&
      (item.status === "working" ||
        item.status === "reviewing" ||
        (item.status === "merging" && item.releaseAuditRunning === true)),
  ).length;
}

/** What a deploy recovery's hold stops and what it leaves running. `until` ends "wait until …". */
export function formatVibeRecoveryHoldScope(runningItems: number, until: string): string {
  const held = `new starts and merges wait until ${until}.`;
  if (runningItems === 0) return `N${held.slice(1)}`;
  return runningItems === 1
    ? `1 running item carries on; ${held}`
    : `${runningItems} running items carry on; ${held}`;
}

const VIBE_BLOCKER_OBSTACLE_COPY: Record<
  VibeBlockerObstacle["kind"],
  { readonly someone: string; readonly does: string }
> = {
  deploy: { someone: "A deploy", does: "is running and finishes first" },
  merge: { someone: "Another ticket", does: "is merging and finishes first" },
  blocker: { someone: "Another board's blocker", does: "is a blocker too and asked first" },
  "needs-you": { someone: "Another ticket", does: "still has it and needs you" },
  stopping: { someone: "A chat that was told to stop", does: "is still stopping" },
  busy: { someone: "Another ticket", does: "has it and can't be paused right now" },
};

/**
 * What a board's blocker waits for, and what Vibe does about it or what is in the way.
 * `null` for a cause this version does not know.
 */
export function describeVibeBlockerWait(cause: VibeBlockerWaitCause): string | null {
  const inTheWay = (obstacle: VibeBlockerObstacle | undefined, otherwise: string) => {
    const copy = obstacle && VIBE_BLOCKER_OBSTACLE_COPY[obstacle.kind];
    if (!copy) return otherwise;
    return `${obstacle.title ? `“${obstacle.title}”` : copy.someone} ${copy.does}.`;
  };
  switch (cause.kind) {
    case "resource": {
      const { resources, pausing } = cause;
      const names = new Intl.ListFormat("en").format(resources);
      return `Waiting for ${names}. ${
        pausing > 0
          ? `Pausing ${pausing} ${pausing === 1 ? "ticket" : "tickets"} to free ${resources.length === 1 ? "it" : "them"}.`
          : inTheWay(cause.inTheWay, "It is next in line.")
      }`;
    }
    case "slot":
      return `Waiting for an agent slot. ${inTheWay(cause.inTheWay, "It gets the next free one.")}`;
    case "memory":
      return `Waiting for memory on this computer. ${inTheWay(cause.inTheWay, "It starts as soon as enough is free.")}`;
    case "merge":
      return `Waiting to merge: ${cause.detail}.`;
    case "usage-limit":
      return `Waiting for usage: it needs the same provider account as “${cause.title}”, which is paused on a usage limit. Escalate it to start it now, or give either ticket another model.`;
    case "own-chat":
      return "Its own chat is still stopping. It goes on by itself after that.";
    default:
      return null;
  }
}

/**
 * The queue-hold banner's second line: what the board's blocker is doing, what it waits for
 * and what Vibe does about that. When it cannot move by itself, it names the one thing the
 * owner must do. A deploy recovery that runs or is stuck also says how many other running
 * items carry on beside it; one that waits may still pause some of them, so it doesn't.
 * `blockerWait` and `blockerInterrupts` come from the board's snapshot.
 */
export function describeVibeBoardHold(input: {
  readonly blocker: Pick<VibeItem, "itemId" | "status" | "deployRecovery" | "mergeResolution"> &
    Partial<Pick<VibeItem, "spaceWait" | "computerWait">>;
  readonly boardStatus: "running" | "paused" | null | undefined;
  readonly blockerWait?: VibeBlockerWait | undefined;
  readonly blockerInterrupts?: boolean | undefined;
  readonly items: ReadonlyArray<Pick<VibeItem, "itemId" | "status" | "releaseAuditRunning">>;
}): string {
  const { blocker } = input;
  const state = describeVibeBlockerState(input);
  if (!blocker.deployRecovery) {
    const onItsWay =
      blocker.status !== "needs-you" &&
      input.boardStatus !== "paused" &&
      !vibeItemHoldStopped(blocker);
    return onItsWay ? `${state} Other board work waits until it lands.` : state;
  }
  // A paused board runs nothing, so nothing carries on beside the recovery.
  if (input.boardStatus === "paused") return state;
  const cannotRun = vibeRecoveryCannotRun(blocker);
  const waits =
    (blocker.status === "queued" || blocker.status === "waiting-resource") &&
    !cannotRun &&
    !vibeItemHoldStopped(blocker);
  const running = waits ? 0 : countVibeRunningItems(input.items, blocker.itemId);
  return `${state} ${formatVibeRecoveryHoldScope(running, cannotRun ? "you do" : "it finishes")}`;
}

function describeVibeBlockerState(input: Parameters<typeof describeVibeBoardHold>[0]): string {
  const { blocker } = input;
  // Neither of these can be retried or escalated, whatever their lane.
  if (!vibeItemHoldsAgentSlot(blocker.status) && blocker.deployRecovery?.capacityHold) {
    return "It has no recovery to run. Investigate the failures in Merge History, then Cancel blocker to leave them open, or Abandon deploy & delete.";
  }
  if (!vibeItemHoldsAgentSlot(blocker.status) && blocker.deployRecovery?.targetBranch === null) {
    return "Merge History has no Git target for this deploy, so Vibe cannot run the recovery. Resolve the deploy directly, then Cancel blocker or Veto hold.";
  }
  if (blocker.status === "needs-you") {
    return blocker.mergeResolution && !blocker.deployRecovery
      ? "It stopped before landing and still holds the board. Open it to retry, or decide on the hold."
      : "It stopped and needs you. Open it to see why and retry, or decide on the hold.";
  }
  if (blocker.status === "queued" && vibeItemHoldStopped(blocker)) {
    return input.boardStatus === "paused"
      ? "The board is paused and you stopped the blocker. Resume the board and start it to continue, or decide on the hold."
      : "You stopped it and returned it to Queue. Start or escalate it to resume, or decide on the hold.";
  }
  if (blocker.status === "queued" && input.boardStatus === "paused") {
    return "The board is paused. Resume it to start the blocker.";
  }
  // A wait for disk space or memory that nothing could be paused for, as on its card.
  if (blocker.spaceWait) return blocker.spaceWait.message;
  if (blocker.computerWait) return VIBE_COMPUTER_WAIT_MESSAGE;
  const wait =
    input.blockerWait?.itemId === blocker.itemId
      ? describeVibeBlockerWait(input.blockerWait.cause)
      : null;
  if (wait !== null) return wait;
  switch (blocker.status) {
    case "queued":
      return input.blockerInterrupts
        ? describeVibeBlockerWait({ kind: "own-chat" })!
        : "It starts next. If every agent slot is busy, Vibe pauses a running ticket for it.";
    case "waiting-resource":
      return "Waiting for a device resource. It is next in line.";
    default:
      return "It is running now.";
  }
}

/** Why the ticket at the end of a wait stays where it is until someone acts on it. */
export type VibeStuckReason =
  | "needs-start"
  | "schedule-paused"
  | "needs-you"
  | "release-approval"
  | "hold-vetoed"
  | "hold-decision"
  | "board-paused"
  | "usage-limit"
  | "merge-held";

/** The ticket that keeps another one waiting, and what gets it moving. */
export interface VibeStuckWait {
  /** The ticket to act on: the waiting one itself when only its paused board stops it. */
  readonly itemId: VibeItemId;
  readonly title: string;
  readonly reason: VibeStuckReason;
  /** `start` when Start works on it now, given a free slot; `open` when it needs a decision. */
  readonly action: "start" | "open";
}

/**
 * True for a passed ticket whose merge waits for other tickets, or only for its paused board.
 * One held until a time or until released is where its owner put it, not stuck.
 */
function isVibeStagedBehindHold(item: VibeItem): boolean {
  return (
    item.status === "ready-to-release" &&
    item.mergeAfter != null &&
    (item.mergeAfter.metAt !== undefined || item.mergeAfter.condition.kind === "items")
  );
}

/** True for a passed ticket whose merge waits for its group, or only for its paused board. */
function isVibeStagedBehindGroup(item: VibeItem): boolean {
  return (
    item.status === "ready-to-release" &&
    item.mergeAfter == null &&
    item.mergeGroup != null &&
    (item.releaseApprovedAt != null || vibeMergeGroupMates(item).some(({ ready }) => !ready))
  );
}

/** The ticket this one waits for, or `null` when it waits for a chat, a time or nothing. */
function vibeWaitedTicketId(
  item: Partial<Pick<VibeItem, "wait" | "mergeWait">>,
): VibeItemId | null {
  if (item.wait?.state === "waiting") {
    return item.wait.target.kind === "item" ? item.wait.target.itemId : null;
  }
  return item.mergeWait?.state === "waiting" ? item.mergeWait.targetItemId : null;
}

/** True when a merge wait on this ticket is about to end, so its waiter is not stuck. */
export function vibeItemEndsMergeWaits(item: VibeItem): boolean {
  return (
    item.status === "done" ||
    (item.status === "needs-you" && item.attention?.kind === "reviewer-edit-cancelled") ||
    vibeRecoveryAwaitsRedeploy(item)
  );
}

/**
 * Finds the waiting tickets that nothing on the board will wake by itself, and the ticket
 * each one is really held up by. Follows merge waits and the board's hold to the end of
 * the chain, so a ticket waiting on a merge that is parked behind a queued blocker names
 * the blocker. Tickets left out of the map move on without help. `items` is the board's
 * item list in queue order, as in its snapshot.
 */
export function findVibeStuckWaits(input: {
  readonly items: ReadonlyArray<VibeItem>;
  readonly boardStatus: VibeBoard["status"] | null | undefined;
  readonly autoDequeue: boolean;
  /** What the board's blocker waits for, from its snapshot. */
  readonly blockerWait?: VibeBlockerWait | undefined;
  readonly nowMs: number;
}): ReadonlyMap<VibeItemId, VibeStuckWait> {
  const { items, autoDequeue, nowMs } = input;
  const found = new Map<VibeItemId, VibeStuckWait>();
  const waiting = items.filter(
    (item) =>
      item.status === "waiting-merge" ||
      item.status === "waiting-resource" ||
      item.status === "merging" ||
      isVibeItemWaiting(item) ||
      isVibeContained(item) ||
      isVibeStagedBehindHold(item) ||
      isVibeStagedBehindGroup(item),
  );
  if (waiting.length === 0) return found;

  const byId = new Map(items.map((item) => [item.itemId, item]));
  const blocker = vibeActivationBlocker(items);
  const usageLimited = items.find(
    (item) => item.status === "needs-you" && isVibeUsageLimitedAttention(item.attention),
  );
  const stoppedAt = (
    { itemId, title }: VibeItem,
    reason: VibeStuckReason,
    action: VibeStuckWait["action"] = "open",
  ): VibeStuckWait => ({ itemId, title, reason, action });

  const follow = (item: VibeItem, seen: ReadonlySet<VibeItemId>): VibeStuckWait | null => {
    if (seen.has(item.itemId)) return null;
    const next = (target: VibeItem) => follow(target, new Set([...seen, item.itemId]));
    // A chat or a time ends its wait by itself. Only another ticket can be held up in turn.
    const waitedTicket = () => {
      const targetId = vibeWaitedTicketId(item);
      const target = targetId === null ? undefined : byId.get(targetId);
      return target === undefined || vibeItemEndsMergeWaits(target) ? null : next(target);
    };
    const holder = blocker !== undefined && blocker.itemId !== item.itemId ? blocker : null;
    const usagePause = () => {
      if (!usageLimited) return null;
      if (usageLimited.usagePause !== undefined) {
        const paused = item.usageHeldBy && byId.get(item.usageHeldBy);
        return paused ? stoppedAt(paused, "usage-limit") : null;
      }
      // An older server holds the whole board, and its blocker only when it needs that account.
      return vibeBoardBlockerKind(item) === null || input.blockerWait?.cause.kind === "usage-limit"
        ? stoppedAt(usageLimited, "usage-limit")
        : null;
    };
    // Pickup skips a paused board and tickets a usage pause holds, even when they are ready.
    const waitingForPickup = () => {
      if (holder) return next(holder);
      if (input.boardStatus === "paused") return stoppedAt(item, "board-paused");
      return usagePause();
    };
    // It has no work of its own to get moving, whatever else the board waits for.
    if (item.status !== "needs-you" && isVibeContained(item)) {
      const [container] = vibeMergeAfterWaitingTargets(item.mergeAfter);
      const target = container && byId.get(container.itemId);
      return target && !vibeItemEndsMergeWaits(target) ? next(target) : null;
    }
    switch (item.status) {
      case "waiting-merge": {
        if ((item.wait ?? item.mergeWait)?.state === "ready") return waitingForPickup();
        return waitedTicket();
      }
      case "waiting-resource":
        if (holder) return next(holder);
        return item.resourceWait?.state === "granted" ? waitingForPickup() : null;
      case "merging":
        return holder && vibeMergeParkedBehindHold(item, holder.itemId) ? next(holder) : null;
      case "needs-you":
        return stoppedAt(item, "needs-you");
      case "ready-to-release": {
        if (item.mergeAfter == null) {
          const unready = vibeMergeGroupMates(item).filter(({ ready }) => !ready);
          for (const { itemId } of unready) {
            const mate = byId.get(itemId);
            const stuck = mate && next(mate);
            if (stuck) return stuck;
          }
          if (unready.length > 0) return null;
          if (!item.releaseApprovedAt) return stoppedAt(item, "release-approval");
          if (!item.mergeGroup || item.mergeGroup.merging) return null;
          if (input.boardStatus === "paused") return stoppedAt(item, "board-paused");
          return holder ? next(holder) : null;
        }
        if (!isVibeMergeHeld(item)) {
          if (input.boardStatus === "paused") return stoppedAt(item, "board-paused");
          return holder ? next(holder) : null;
        }
        switch (item.mergeAfter.condition.kind) {
          case "items":
            for (const { itemId } of vibeMergeAfterWaitingTargets(item.mergeAfter)) {
              const target = byId.get(itemId);
              const stuck = target && !vibeItemEndsMergeWaits(target) ? next(target) : null;
              if (stuck) return stuck;
            }
            return null;
          case "time":
            return null;
          default:
            return stoppedAt(item, "merge-held");
        }
      }
      case "queued": {
        // It is passed over in the queue, so nothing else keeps it before its wait ends.
        if (isVibeItemWaiting(item)) return waitedTicket();
        if (holder) return next(holder);
        if (vibeRecoveryCannotRun(item)) {
          return stoppedAt(item, "hold-decision");
        }
        if (vibeItemHoldVetoed(item)) return stoppedAt(item, "hold-vetoed");
        if (input.boardStatus === "paused") return stoppedAt(item, "board-paused");
        if (vibeItemHoldStopped(item)) return stoppedAt(item, "needs-start", "start");
        const heldBySchedule = isVibeItemHeldBySchedule(item, nowMs);
        // A started ticket waiting for disk space, or a runnable merge-priority hold, starts by
        // itself on Manual too.
        if (!item.spaceWait) {
          if (heldBySchedule && isVibeItemSchedulePaused(item)) {
            return stoppedAt(item, "schedule-paused", "start");
          }
          if (!autoDequeue && !vibeItemHoldsBoard(item)) {
            return stoppedAt(item, "needs-start", "start");
          }
        }
        return heldBySchedule ? null : usagePause();
      }
      default:
        return null;
    }
  };

  for (const item of waiting) {
    const stuck = follow(item, new Set());
    if (stuck) found.set(item.itemId, stuck);
  }
  return found;
}

const VIBE_STUCK_COPY: Record<
  VibeStuckReason,
  { readonly clause: string; readonly badge: string }
> = {
  "needs-start": { clause: "is queued and needs Start", badge: "Needs Start" },
  "schedule-paused": { clause: "has a paused schedule and needs Start", badge: "Needs Start" },
  "needs-you": { clause: "needs you", badge: "Needs you" },
  "release-approval": { clause: "needs merge approval", badge: "Needs approval" },
  "hold-vetoed": { clause: "has a vetoed hold and needs a decision", badge: "Needs a decision" },
  "hold-decision": { clause: "cannot run and needs a decision", badge: "Needs a decision" },
  "board-paused": { clause: "cannot start until the board is resumed", badge: "Board paused" },
  "usage-limit": { clause: "is paused on a usage limit", badge: "Usage paused" },
  "merge-held": { clause: "is held until someone releases it", badge: "Held" },
};

type VibeStuckWaiter = Pick<
  VibeItem,
  "itemId" | "status" | "wait" | "mergeWait" | "mergeAfter" | "mergeGroup"
>;

/** Whether the ticket is passed work that merges together with the stuck ticket. */
function vibeMergesWithStuck(item: VibeStuckWaiter, stuck: VibeStuckWait): boolean {
  return (
    item.status === "ready-to-release" &&
    vibeMergeGroupMates(item).some(({ itemId }) => itemId === stuck.itemId)
  );
}

/** Whether the ticket is passed work whose own merge hold names the stuck ticket. */
function vibeMergesAfterStuck(item: VibeStuckWaiter, stuck: VibeStuckWait): boolean {
  return (
    item.status === "ready-to-release" &&
    vibeMergeAfterWaitingTargets(item.mergeAfter).some(({ itemId }) => itemId === stuck.itemId)
  );
}

/** Whether only the merge is left and nothing on purpose holds it any more. */
export function vibeWaitsToMerge(
  item: Pick<VibeItem, "status"> & Partial<Pick<VibeItem, "mergeAfter">>,
): boolean {
  return (
    item.status === "merging" ||
    (item.status === "ready-to-release" && item.mergeAfter?.metAt !== undefined)
  );
}

/** Whether the stuck ticket is the one this ticket's merge wait names. */
function vibeStuckOnTarget(item: VibeStuckWaiter, stuck: VibeStuckWait): boolean {
  return (
    (item.status === "waiting-merge" || item.status === "queued") &&
    vibeWaitedTicketId(item) === stuck.itemId
  );
}

/** The whole story in words, such as "Waiting on Add login, which is queued and needs Start." */
export function describeVibeStuckWait(item: VibeStuckWaiter, stuck: VibeStuckWait): string {
  if (stuck.itemId === item.itemId) {
    return `Ready to ${item.status === "ready-to-release" ? "merge" : "resume"}, but the board is paused.`;
  }
  const cause = `${stuck.title}, which ${VIBE_STUCK_COPY[stuck.reason].clause}.`;
  const container = isVibeContained(item) ? vibeContainedIn(item)?.target : undefined;
  if (container) {
    return container.itemId === stuck.itemId
      ? `Contained in ${cause}`
      : `Contained in ${container.title}. That is held up by ${cause}`;
  }
  if (vibeMergesAfterStuck(item, stuck)) return `Merges after ${cause}`;
  if (vibeMergesWithStuck(item, stuck)) return `Merges together with ${cause}`;
  if (vibeStuckOnTarget(item, stuck)) return `Waiting on ${cause}`;
  if (vibeWaitsToMerge(item)) return `Waiting to merge, held up by ${cause}`;
  if (
    (item.status === "waiting-merge" || item.status === "queued") &&
    item.mergeWait?.state === "waiting"
  ) {
    return `${formatVibeMergeWaitLabel(item.mergeWait)}. It is held up by ${cause}`;
  }
  return item.status === "waiting-merge"
    ? `Ready to resume, but held up by ${cause}`
    : `Held up by ${cause}`;
}

/** The same for a one-line badge: `lead` may be cut short, `need` must stay readable. */
export function formatVibeStuckBadge(
  item: VibeStuckWaiter,
  stuck: VibeStuckWait,
): { readonly lead: string; readonly need: string } {
  const need = VIBE_STUCK_COPY[stuck.reason].badge;
  if (stuck.itemId === item.itemId) {
    return { lead: `Ready to ${item.status === "ready-to-release" ? "merge" : "resume"}`, need };
  }
  if (isVibeContained(item) && vibeContainedIn(item)?.target.itemId === stuck.itemId) {
    return { lead: `Contained in ${stuck.title}`, need };
  }
  if (vibeMergesAfterStuck(item, stuck)) return { lead: `Merges after ${stuck.title}`, need };
  if (vibeMergesWithStuck(item, stuck)) {
    return { lead: `Merges together with ${stuck.title}`, need };
  }
  if (vibeStuckOnTarget(item, stuck)) return { lead: `Waiting on ${stuck.title}`, need };
  return {
    lead: `${vibeWaitsToMerge(item) ? "Waiting to merge behind" : "Held up by"} ${stuck.title}`,
    need,
  };
}

/**
 * Why a merging item is parked behind the board's blocker, for its "Still
 * merging" activity note. Matches `describeVibeBoardHold` when the blocker
 * stopped and needs the owner.
 */
export function formatVibeHeldMergeWait(blocker: {
  readonly title: string;
  readonly status: VibeItemStatus | null;
}): string {
  return blocker.status === "needs-you"
    ? `waiting for priority item "${blocker.title}", which stopped and needs you. Open it to retry, or decide on its hold`
    : `waiting for priority item "${blocker.title}" to finish first`;
}

/** What `VibeBoards.activationGate` says about who may start work on a board. */
export interface VibeActivationGate {
  readonly blockerId: VibeItemId | null;
  /** A chat on the board was told to stop and has not stopped yet. */
  readonly pendingInterrupts: boolean;
  /** Such a chat is one the board's own blocker needs. Counts as all of them when left out. */
  readonly blockerInterrupts?: boolean | undefined;
}

/**
 * Whether chats that are still stopping keep `itemId` from starting. Everything waits for all
 * of them, except the board's own blocker, which waits only for the ones it needs.
 */
export function vibeWaitsForStoppingChats(gate: VibeActivationGate, itemId?: VibeItemId): boolean {
  return gate.blockerId !== null && gate.blockerId === itemId
    ? (gate.blockerInterrupts ?? gate.pendingInterrupts)
    : gate.pendingInterrupts;
}

/** Starting work is exclusive to the current blocker, after the chats it waits for stopped. */
export function vibeCanActivate(gate: VibeActivationGate, itemId?: VibeItemId): boolean {
  return (
    !vibeWaitsForStoppingChats(gate, itemId) &&
    (gate.blockerId === null || gate.blockerId === itemId)
  );
}

/**
 * Whether a paused item may resume by itself. A failed deploy leaves running
 * work alone, so an item that kept its agent slot through a pause carries on
 * behind a deploy recovery. Left waiting, such items could fill every slot and
 * the recovery they wait for could never start. A priority merge still holds them.
 */
export function vibeCanResume(
  gate: VibeActivationGate & { readonly blockerIsDeployRecovery: boolean },
  item: Parameters<typeof vibeItemReservesAgentCapacity>[0] & Pick<VibeItem, "itemId">,
): boolean {
  return (
    vibeCanActivate(gate, item.itemId) ||
    (!gate.pendingInterrupts && gate.blockerIsDeployRecovery && vibeItemReservesAgentCapacity(item))
  );
}

export interface VibeActivationBlockerInfo {
  readonly itemId: VibeItemId;
  readonly title: string;
  readonly isDeployRecovery?: boolean | undefined;
  readonly isCapacityHold?: boolean | undefined;
  /** The blocker is running (in progress, in review or merging), so it must return to Queue before the owner can decide on its hold. */
  readonly isActive?: boolean | undefined;
}

/**
 * Names the owner's ways out of a board hold, matching the controls on the
 * queue-hold banner, the item panel and `vibe_board decide_hold`.
 */
function vibeHoldOptions(blocker: VibeActivationBlockerInfo): string {
  if (blocker.isActive) {
    return "Wait for it to finish, or move it back to Queue first to Cancel blocker or Veto hold; it keeps the hold there.";
  }
  if (!blocker.isDeployRecovery) {
    return "Escalate it to resume the merge now, Cancel blocker to turn it into an ordinary item, Veto hold to let other work continue while it stays visible, or delete it.";
  }
  if (blocker.isCapacityHold) {
    return "Investigate the failures in Merge History, then Cancel blocker to remove it and leave them open, Abandon deploy & delete to remove it and record them as abandoned, or Veto hold to let other work continue while it stays visible.";
  }
  return "Escalate it to start the recovery now, Cancel blocker to turn it into an ordinary item, Abandon deploy & delete to remove it and record the deploy as abandoned, or Veto hold to let other work continue while it stays visible.";
}

/**
 * Formats the refusal message when a board's activation gate is held by a
 * priority merge or deploy-recovery blocker, naming the holding item and how
 * to release the hold.
 */
export function formatVibePriorityBlockerRefusal(
  blocker: VibeActivationBlockerInfo | null | undefined,
): string {
  if (!blocker) {
    return "Resolve the priority blocker before starting other work on this board.";
  }
  const label = `${blocker.title} (${blocker.itemId})`;
  if (blocker.isCapacityHold) {
    return `${label} is a deploy recovery capacity hold and holds this board. ${vibeHoldOptions(blocker)}`;
  }
  if (blocker.isDeployRecovery) {
    return `${label} is a priority deploy recovery and holds this board. ${vibeHoldOptions(blocker)}`;
  }
  return `${label} is a priority merge and holds this board until it lands. ${vibeHoldOptions(blocker)}`;
}

/**
 * Formats the note/detail explaining why an accepted item's merge is queued
 * behind an active priority blocker, naming the holding item and how to
 * release the hold.
 */
export function formatVibeQueuedBehindBlocker(
  blocker: VibeActivationBlockerInfo | null | undefined,
  targetBranch: string,
): string {
  if (!blocker) {
    return `Queued to merge into ${targetBranch} automatically once the priority blocker finishes.`;
  }
  const label = `${blocker.title} (${blocker.itemId})`;
  if (blocker.isCapacityHold) {
    return `Queued to merge into ${targetBranch} automatically once deploy recovery capacity hold ${label} is cleared. ${vibeHoldOptions(blocker)}`;
  }
  if (blocker.isDeployRecovery) {
    return `Queued to merge into ${targetBranch} automatically once priority deploy recovery ${label} finishes. ${vibeHoldOptions(blocker)}`;
  }
  return `Queued to merge into ${targetBranch} automatically once priority merge ${label} lands. ${vibeHoldOptions(blocker)}`;
}

/**
 * True for a deploy recovery whose fix is merged but whose failed release could not be
 * deployed again. No agent work is left on it: only the deploy has to be retried.
 */
export function vibeRecoveryAwaitsRedeploy(
  item: Pick<VibeItem, "status"> & Partial<Pick<VibeItem, "mergedCommit" | "deployRecovery">>,
): boolean {
  return (
    item.status === "needs-you" && item.mergedCommit != null && item.deployRecovery !== undefined
  );
}

/** True when the owner vetoed this deploy recovery's or merge resolution's board hold. */
export function vibeItemHoldVetoed(
  item: Pick<VibeItem, "deployRecovery" | "mergeResolution">,
): boolean {
  return (
    item.deployRecovery?.holdVetoedAt !== undefined ||
    item.mergeResolution?.holdVetoedAt !== undefined
  );
}

/** True when the owner explicitly stopped this running blocker and returned it to Queue. */
export function vibeItemHoldStopped(
  item: Pick<VibeItem, "deployRecovery" | "mergeResolution">,
): boolean {
  return (
    item.deployRecovery?.holdStoppedAt !== undefined ||
    item.mergeResolution?.holdStoppedAt !== undefined
  );
}

/** When the owner vetoed this item's board hold, or `undefined` while it is in force. */
export function vibeItemHoldVetoedAt(
  item: Pick<VibeItem, "deployRecovery" | "mergeResolution">,
): string | undefined {
  return item.deployRecovery?.holdVetoedAt ?? item.mergeResolution?.holdVetoedAt ?? undefined;
}

/**
 * The token a hold decision names so a newer failure is reviewed first:
 * `deployRecovery.failedAt` or `mergeResolution.since`. `null` for items that
 * never hold the board this way.
 */
export function vibeHoldStaleToken(
  item: Pick<VibeItem, "deployRecovery" | "mergeResolution">,
): string | null {
  return item.deployRecovery?.failedAt ?? item.mergeResolution?.since ?? null;
}

/**
 * Why the owner cannot take `decision` on this item's deploy-recovery hold right
 * now, or `null` when the item itself allows it. The server adds board-level
 * checks (paused board, another blocker, agent capacity) on top. Vetoing a
 * vetoed hold or reinstating one in force is allowed and changes nothing.
 */
export function vibeHoldDecisionRefusal(
  item: Pick<
    VibeItem,
    "status" | "attention" | "mergePriority" | "deployRecovery" | "mergeResolution"
  >,
  decision: VibeHoldDecision,
): string | null {
  const recovery = item.deployRecovery;
  if (!recovery && !item.mergeResolution) {
    return "Only deploy-recovery and merge-priority items hold the board this way.";
  }
  const vetoed = vibeItemHoldVetoed(item);
  // A merge resolution that never held the board can still be cancelled back to
  // an ordinary item, so the narrow merge brief is never a one-way door.
  const cancellingResolution = !recovery && decision === "cancel";
  if (!item.mergePriority && !vetoed && !cancellingResolution) {
    return "This item does not hold the board.";
  }
  if (item.status === "merging") return "It is landing now. Wait for the merge to finish.";
  if (item.status !== "queued" && item.status !== "needs-you") {
    return "Move it back to Queue first.";
  }
  if (item.attention?.kind === "owner-question") {
    return "Answer the question in the agent's chat first.";
  }
  if (vibeItemAwaitsReviewerEditDecision(item) || vibeItemHasBlockedCheckoutCommit(item)) {
    return "Resolve the paused checkout first.";
  }
  if (decision === "escalate" && recovery) {
    if (recovery.capacityHold) {
      return "A capacity hold has no recovery to run. Investigate the failures in Merge History, then cancel it.";
    }
    if (recovery.targetBranch === null) {
      return "Merge History has no Git target for this deploy, so Vibe cannot run the recovery. Cancel or veto the hold instead.";
    }
  }
  return null;
}

/** True when a release has not yet reached a terminal state (`shipped` or `cancelled`). */
export function isVibeReleaseOpen(status: VibeReleaseHistoryEntry["status"]): boolean {
  return status === "shipping" || status === "changes-requested";
}

/**
 * Whether Reset applies to an item: it is queued and holds a worktree. The server can
 * still refuse, for example while a deploy or one of the item's chats uses the worktree.
 */
export function vibeItemCanReset(
  item: Pick<VibeItem, "status" | "workspaceKind" | "worktreePath"> &
    Partial<Pick<VibeItem, "mergeAfter">>,
): boolean {
  return (
    item.status === "queued" &&
    !isVibeContained(item) &&
    item.workspaceKind === "worktree" &&
    item.worktreePath !== null
  );
}

/**
 * True when a paused item can go to the end of the queue. The other pauses have their own answer
 * in the item's details: a question, a changed checkout, a vetoed hold, or a deploy or check to retry.
 */
export function vibeItemCanRequeue(
  item: Pick<
    VibeItem,
    "status" | "attention" | "deployRecovery" | "mergeResolution" | "mergedCommit"
  >,
): boolean {
  return (
    item.status === "needs-you" &&
    item.attention !== null &&
    item.attention.kind !== "owner-question" &&
    !vibeItemAwaitsReviewerEditDecision(item) &&
    !vibeItemHoldVetoed(item) &&
    !item.deployRecovery?.capacityHold &&
    item.deployRecovery?.targetBranch !== null &&
    !vibeRecoveryAwaitsRedeploy(item) &&
    !isVibeComputerBusyPause(item)
  );
}

/** Whether the workflow is running. Capacity also includes paused Needs you items. */
export function vibeItemHoldsAgentSlot(status: VibeItemStatus): boolean {
  return status === "working" || status === "reviewing" || status === "merging";
}

/** True when a board has at least one workflow file or a non-empty custom deploy prompt. */
export function hasVibeDeployConfig(board: {
  readonly deployWorkflowFiles?: ReadonlyArray<string> | null | undefined;
  readonly deployPrompt?: string | null | undefined;
}): boolean {
  const hasFiles = (board.deployWorkflowFiles ?? []).some((file) => file.trim().length > 0);
  const hasPrompt = typeof board.deployPrompt === "string" && board.deployPrompt.trim().length > 0;
  return hasFiles || hasPrompt;
}

function containsControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates and normalizes a single repo-relative deploy workflow file path.
 * Rejects empty strings, control characters, backticks, absolute paths, drive letters, and `..` traversal segments.
 */
export function validateVibeDeployWorkflowPath(
  raw: string,
):
  | { readonly ok: true; readonly normalized: VibeDeployWorkflowFile }
  | { readonly ok: false; readonly detail: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, detail: "Workflow file path cannot be empty." };
  }
  if (containsControlChar(trimmed)) {
    return {
      ok: false,
      detail: "Workflow file path cannot contain control characters or newlines.",
    };
  }
  if (trimmed.includes("`")) {
    return {
      ok: false,
      detail: "Workflow file path cannot contain backticks.",
    };
  }
  const slashed = trimmed.replaceAll("\\", "/");
  if (slashed.startsWith("/") || /^[a-zA-Z]:/u.test(slashed)) {
    return {
      ok: false,
      detail: `Workflow file path "${trimmed}" must be relative to the repository root.`,
    };
  }
  const stripped = slashed.replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "");
  if (stripped.length === 0) {
    return { ok: false, detail: `Workflow file path "${trimmed}" must point to a file.` };
  }
  const segments = stripped.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0 || segments.some((segment) => segment === "..")) {
    return {
      ok: false,
      detail: `Workflow file path "${trimmed}" cannot escape the repository root with "..".`,
    };
  }
  const normalized = segments.join("/");
  if (normalized.length > VIBE_DEPLOY_WORKFLOW_FILE_MAX_LENGTH) {
    return {
      ok: false,
      detail: `Workflow file path "${normalized.slice(0, 64)}…" exceeds the ${VIBE_DEPLOY_WORKFLOW_FILE_MAX_LENGTH}-character limit.`,
    };
  }
  return { ok: true, normalized: normalized as VibeDeployWorkflowFile };
}

/** Validates, normalizes, deduplicates, and bounds a list of deploy workflow file paths. */
export function normalizeVibeDeployWorkflowFiles(
  files: ReadonlyArray<string>,
):
  | { readonly ok: true; readonly files: ReadonlyArray<VibeDeployWorkflowFile> }
  | { readonly ok: false; readonly detail: string } {
  const seen = new Set<string>();
  const normalized: Array<VibeDeployWorkflowFile> = [];
  for (const raw of files) {
    const checked = validateVibeDeployWorkflowPath(raw);
    if (!checked.ok) return checked;
    if (seen.has(checked.normalized)) continue;
    seen.add(checked.normalized);
    normalized.push(checked.normalized);
    if (normalized.length > VIBE_MAX_DEPLOY_WORKFLOW_FILES) {
      return {
        ok: false,
        detail: `At most ${VIBE_MAX_DEPLOY_WORKFLOW_FILES} deploy workflow files are allowed.`,
      };
    }
  }
  return { ok: true, files: normalized };
}

/** Structured itemType and priority labels that must not be duplicated as board tags. */
export const VIBE_RESERVED_TAG_NAMES: ReadonlySet<string> = new Set<string>([
  ...VIBE_ITEM_TYPES,
  ...VIBE_ITEM_PRIORITIES,
]);

/** Labels that duplicate structured `itemType` or `priority` fields when agents pass them as tags. */
const VIBE_REDUNDANT_METADATA_TAG_NAMES: ReadonlySet<string> = new Set<string>([
  ...VIBE_RESERVED_TAG_NAMES,
  "performance",
  "documentation",
  "refactoring",
  "bugfix",
  "defect",
  "enhancement",
  "critical",
  "urgent",
  "p0",
  "p1",
  "p2",
  "p3",
]);

/** Unambiguous aliases mapped onto default canonical tags when the target tag is enabled on the board. */
export const VIBE_DEFAULT_TAG_ALIASES: Readonly<Record<string, VibeDefaultTag>> = {
  frontend: "ui",
  "front-end": "ui",
  css: "ui",
  layout: "ui",
  a11y: "ux",
  accessibility: "ux",
  design: "ux",
  usability: "ux",
  ios: "mobile",
  android: "mobile",
  "react-native": "mobile",
  server: "backend",
  "back-end": "backend",
  rpc: "api",
  rest: "api",
  graphql: "api",
  mcp: "api",
  websocket: "api",
  ws: "api",
  authentication: "auth",
  authorization: "auth",
  oauth: "auth",
  login: "auth",
  sso: "auth",
  db: "data",
  database: "data",
  sql: "data",
  sqlite: "data",
  persistence: "data",
  storage: "data",
  devops: "infra",
  infrastructure: "infra",
  ci: "infra",
  cd: "infra",
  deploy: "infra",
  deployment: "infra",
  build: "infra",
  packaging: "infra",
  qa: "testing",
  test: "testing",
  tests: "testing",
  e2e: "testing",
  unit: "testing",
  sec: "security",
  privacy: "security",
  permissions: "security",
};

/** Returns the board's effective curated tag list, falling back to `VIBE_DEFAULT_TAGS`. */
export function resolveVibeAllowedTags(
  allowedTags: ReadonlyArray<string> | null | undefined,
): ReadonlyArray<VibeTag> {
  if (!allowedTags || allowedTags.length === 0) {
    return VIBE_DEFAULT_TAGS;
  }
  const seen = new Set<string>();
  const resolved: Array<VibeTag> = [];
  for (const raw of allowedTags) {
    const cleaned = raw.trim().toLowerCase();
    if (!cleaned || cleaned.length > VIBE_TAG_MAX_LENGTH || containsControlChar(cleaned)) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    resolved.push(cleaned as VibeTag);
    if (resolved.length >= VIBE_MAX_ALLOWED_TAGS) break;
  }
  return resolved.length > 0 ? resolved : VIBE_DEFAULT_TAGS;
}

/**
 * Resolves the board's usable curated tags for creation-time derivation without
 * falling back to `VIBE_DEFAULT_TAGS` when an explicit `allowedTags` list has
 * zero usable entries (so boards with empty or unusable tag configurations never
 * invent tags or block item/blocker creation).
 */
export function resolveUsableVibeAllowedTags(
  allowedTags: ReadonlyArray<string> | null | undefined,
): ReadonlyArray<VibeTag> {
  if (allowedTags == null) {
    return VIBE_DEFAULT_TAGS;
  }
  const seen = new Set<string>();
  const resolved: Array<VibeTag> = [];
  for (const raw of allowedTags) {
    const cleaned = raw.trim().toLowerCase();
    if (
      !cleaned ||
      cleaned.length > VIBE_TAG_MAX_LENGTH ||
      containsControlChar(cleaned) ||
      VIBE_RESERVED_TAG_NAMES.has(cleaned)
    ) {
      continue;
    }
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    resolved.push(cleaned as VibeTag);
    if (resolved.length >= VIBE_MAX_ALLOWED_TAGS) break;
  }
  return resolved;
}

const VIBE_TAG_DERIVATION_KEYWORDS: Readonly<Record<VibeDefaultTag, ReadonlyArray<string>>> = {
  ui: [
    "ui",
    "frontend",
    "front-end",
    "css",
    "layout",
    "button",
    "dialog",
    "modal",
    "panel",
    "card",
    "header",
    "topbar",
    "toolbar",
    "drawer",
    "sidebar",
    "chip",
    "pill",
    "badge",
    "theme",
    "dark",
    "light",
    "icon",
    "style",
    "render",
    "component",
    "visual",
    "board",
    "filter",
  ],
  ux: [
    "ux",
    "a11y",
    "accessibility",
    "design",
    "usability",
    "keyboard",
    "focus",
    "aria",
    "screen-reader",
    "prompt",
    "copy",
    "tooltip",
    "banner",
    "toast",
    "onboarding",
    "recovery",
    "dismiss",
    "empty",
    "error",
    "announce",
  ],
  mobile: [
    "mobile",
    "ios",
    "android",
    "react-native",
    "responsive",
    "narrow",
    "touch",
    "viewport",
    "phone",
    "tablet",
  ],
  backend: [
    "backend",
    "back-end",
    "server",
    "worker",
    "scheduler",
    "queue",
    "daemon",
    "process",
    "service",
    "orchestration",
    "handler",
    "runtime",
    "sync",
    "engine",
  ],
  api: [
    "api",
    "rpc",
    "rest",
    "graphql",
    "mcp",
    "websocket",
    "ws",
    "http",
    "endpoint",
    "webhook",
    "contract",
    "payload",
    "schema",
    "tool",
  ],
  auth: [
    "auth",
    "authentication",
    "authorization",
    "oauth",
    "login",
    "signin",
    "sign-in",
    "sso",
    "token",
    "credential",
    "credentials",
    "session",
    "account",
  ],
  data: [
    "data",
    "db",
    "database",
    "sql",
    "sqlite",
    "persistence",
    "storage",
    "store",
    "migration",
    "migrations",
    "cache",
    "query",
    "snapshot",
    "record",
  ],
  infra: [
    "infra",
    "devops",
    "infrastructure",
    "ci",
    "cd",
    "deploy",
    "deployment",
    "deployments",
    "release",
    "build",
    "packaging",
    "docker",
    "worktree",
    "host",
    "disk",
    "pipeline",
    "merge",
    "git",
    "ops",
    "env",
  ],
  testing: [
    "testing",
    "test",
    "tests",
    "qa",
    "e2e",
    "unit",
    "vitest",
    "playwright",
    "spec",
    "fixture",
    "regression",
    "harness",
    "verify",
    "verification",
  ],
  security: [
    "security",
    "sec",
    "privacy",
    "permissions",
    "permission",
    "secret",
    "secrets",
    "xss",
    "csrf",
    "injection",
    "sanitize",
    "encrypt",
    "vulnerability",
    "audit",
  ],
};

function tokenizeTagText(text: string): ReadonlySet<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  const matches = lower.match(/[a-z0-9]+(?:[-_][a-z0-9]+)*/gu);
  if (!matches) return tokens;
  for (const token of matches) {
    tokens.add(token);
    if (token.includes("-") || token.includes("_")) {
      for (const part of token.split(/[-_]+/u)) {
        if (part.length >= 2) tokens.add(part);
      }
    }
    if (token.length >= 4 && token.endsWith("s") && !token.endsWith("ss")) {
      tokens.add(token.slice(0, -1));
    }
    if (token.length >= 5 && token.endsWith("ing")) {
      tokens.add(token.slice(0, -3));
    }
  }
  return tokens;
}

function tagStemVariants(tag: string): ReadonlyArray<string> {
  const lower = tag.toLowerCase();
  const variants = new Set<string>([lower]);
  if (lower.includes("-") || lower.includes("_")) {
    for (const part of lower.split(/[-_]+/u)) {
      if (part.length >= 2) variants.add(part);
    }
  }
  if (lower.length >= 4 && lower.endsWith("s") && !lower.endsWith("ss")) {
    variants.add(lower.slice(0, -1));
  }
  if (lower.length >= 5 && lower.endsWith("ing")) {
    variants.add(lower.slice(0, -3));
  }
  return [...variants];
}

export interface DeriveVibeItemTagsInput {
  readonly title: string;
  readonly description?: string | null | undefined;
  readonly itemType?: VibeItemType | null | undefined;
  readonly priority?: VibeItemPriority | null | undefined;
  readonly kind?: "default" | "deploy-recovery" | "merge-blocker" | undefined;
  readonly failureCategory?: string | null | undefined;
  readonly allowedTags: ReadonlyArray<string> | null | undefined;
  readonly maxTags?: number | undefined;
}

/**
 * Deterministically derives 1–3 appropriate tags strictly from the board's usable
 * allowed tags for agent-created items and automatic system blockers when caller
 * tags are absent or empty. Returns `[]` gracefully when the board has no usable
 * allowed tags, without inventing tags or throwing.
 */
export function deriveVibeItemTags(input: DeriveVibeItemTagsInput): ReadonlyArray<VibeTag> {
  const usable = resolveUsableVibeAllowedTags(input.allowedTags);
  if (usable.length === 0) return [];
  const cap = Math.max(1, Math.min(input.maxTags ?? 3, VIBE_MAX_TAGS_PER_ITEM));

  const titleTokens = tokenizeTagText(input.title);
  const descTokens = tokenizeTagText(input.description ?? "");
  const scored: Array<{ readonly tag: VibeTag; readonly index: number; readonly score: number }> =
    [];

  for (let index = 0; index < usable.length; index += 1) {
    const tag = usable[index]!;
    const lower = tag.toLowerCase();
    let score = 0;

    // 1. Direct tag / sub-token / simple stem matches (works for both custom and default tags).
    // Take the strongest direct match per surface so an exact token match does not double-count
    // its own stem variant (e.g. `rendering` matching both `rendering` and `render`).
    let titleDirectScore = 0;
    let descDirectScore = 0;
    for (const variant of tagStemVariants(lower)) {
      if (titleTokens.has(variant)) {
        titleDirectScore = Math.max(titleDirectScore, variant === lower ? 10 : 6);
      }
      if (descTokens.has(variant)) {
        descDirectScore = Math.max(descDirectScore, variant === lower ? 4 : 2);
      }
    }
    score += titleDirectScore + descDirectScore;

    // 2. Canonical domain lexicon matches (including reverse-aliased custom tags like `frontend`/`ops`/`qa`).
    const canonicalTarget: VibeDefaultTag | undefined = Object.hasOwn(
      VIBE_TAG_DERIVATION_KEYWORDS,
      lower,
    )
      ? (lower as VibeDefaultTag)
      : Object.hasOwn(VIBE_DEFAULT_TAG_ALIASES, lower)
        ? VIBE_DEFAULT_TAG_ALIASES[lower]
        : undefined;
    if (canonicalTarget) {
      const keywords = VIBE_TAG_DERIVATION_KEYWORDS[canonicalTarget];
      let titleHits = 0;
      let descHits = 0;
      for (const keyword of keywords) {
        if (titleTokens.has(keyword)) titleHits += 1;
        else if (descTokens.has(keyword)) descHits += 1;
      }
      score += Math.min(titleHits, 3) * 5 + Math.min(descHits, 4) * 2;
    }

    // 3. System-blocker domain priors (only when that tag exists in the board's usable set).
    if (input.kind === "deploy-recovery") {
      const isAuthFailure = input.failureCategory === "authentication";
      if (isAuthFailure) {
        if (canonicalTarget === "auth") score += 12;
        if (canonicalTarget === "security") score += 6;
        if (canonicalTarget === "infra") score += 5;
      } else {
        if (canonicalTarget === "infra") score += 12;
        if (canonicalTarget === "backend") score += 3;
      }
      if (lower === "ops" || lower === "deploy" || lower === "deployment" || lower === "release") {
        score += 12;
      }
    } else if (input.kind === "merge-blocker") {
      if (canonicalTarget === "infra") score += 8;
      if (canonicalTarget === "backend") score += 4;
    }

    if (score > 0) {
      scored.push({ tag, index, score });
    }
  }

  if (scored.length > 0) {
    scored.sort((left, right) => right.score - left.score || left.index - right.index);
    const topScore = scored[0]!.score;
    const minScore = Math.max(4, Math.ceil(topScore * 0.4));
    const chosen: Array<VibeTag> = [scored[0]!.tag];
    for (const candidate of scored.slice(1)) {
      if (chosen.length >= cap) break;
      if (candidate.score >= minScore) {
        chosen.push(candidate.tag);
      }
    }
    return chosen;
  }

  // 4. Deterministic fallback when board has usable allowed tags but text had zero keyword hits.
  const usableByLower = new Map<string, VibeTag>(usable.map((tag) => [tag.toLowerCase(), tag]));
  const fallbackOrder: ReadonlyArray<string> =
    input.kind === "deploy-recovery"
      ? input.failureCategory === "authentication"
        ? ["auth", "security", "infra", "backend"]
        : ["infra", "backend", "api"]
      : input.itemType === "chore"
        ? ["infra", "backend", "ui"]
        : input.itemType === "docs"
          ? ["ux", "api", "backend"]
          : ["backend", "ui", "infra"];
  for (const preferred of fallbackOrder) {
    const found = usableByLower.get(preferred);
    if (found) return [found];
  }
  return [usable[0]!];
}

/** True when `tag` matches one of the board's effective curated tags (case-insensitive). */
export function isVibeTagAllowed(
  tag: string,
  allowedTags: ReadonlyArray<string> | null | undefined,
): boolean {
  const key = tag.trim().toLowerCase();
  if (!key) return false;
  return resolveVibeAllowedTags(allowedTags).some((entry) => entry.toLowerCase() === key);
}

/** True when any tag in `tags` is outside the board's effective curated tag list. */
export function vibeItemHasLegacyTags(
  tags: ReadonlyArray<string> | null | undefined,
  allowedTags: ReadonlyArray<string> | null | undefined,
): boolean {
  if (!tags || tags.length === 0) return false;
  const allowedSet = new Set(
    resolveVibeAllowedTags(allowedTags).map((entry) => entry.toLowerCase()),
  );
  return tags.some((tag) => {
    const key = tag.trim().toLowerCase();
    return key.length > 0 && !allowedSet.has(key);
  });
}

/** Validates, lowercases, deduplicates, and bounds a board-level curated `allowedTags` list. */
export function normalizeVibeAllowedTags(
  tags: ReadonlyArray<string>,
):
  | { readonly ok: true; readonly tags: ReadonlyArray<VibeTag> }
  | { readonly ok: false; readonly detail: string } {
  const seen = new Set<string>();
  const normalized: Array<VibeTag> = [];
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return { ok: false, detail: "Allowed tags cannot contain empty values." };
    }
    if (containsControlChar(trimmed)) {
      return { ok: false, detail: `Tag "${trimmed}" cannot contain control characters.` };
    }
    if (trimmed.length > VIBE_TAG_MAX_LENGTH) {
      return {
        ok: false,
        detail: `Tag "${trimmed.slice(0, 32)}…" exceeds the ${VIBE_TAG_MAX_LENGTH}-character limit.`,
      };
    }
    const lower = trimmed.toLowerCase();
    if (VIBE_RESERVED_TAG_NAMES.has(lower)) {
      return {
        ok: false,
        detail: `Tag "${lower}" duplicates an itemType or priority label and cannot be added as a tag.`,
      };
    }
    if (seen.has(lower)) continue;
    seen.add(lower);
    normalized.push(lower as VibeTag);
    if (normalized.length > VIBE_MAX_ALLOWED_TAGS) {
      return {
        ok: false,
        detail: `At most ${VIBE_MAX_ALLOWED_TAGS} allowed tags can be configured per board.`,
      };
    }
  }
  if (normalized.length === 0) {
    return {
      ok: false,
      detail: "At least one allowed tag is required (or pass null to reset to defaults).",
    };
  }
  return { ok: true, tags: normalized };
}

/**
 * Validates and normalizes agent-supplied tags against the board's effective allowed tag list.
 * Case-insensitive matches and safe aliases (when their canonical target is allowed) map cleanly;
 * unknown tags or itemType/priority duplicates are rejected with an actionable error listing the allowed tags.
 */
export function validateVibeAgentTags(
  tags: ReadonlyArray<string> | undefined,
  boardAllowedTags: ReadonlyArray<string> | null | undefined,
):
  | { readonly ok: true; readonly tags: ReadonlyArray<VibeTag> }
  | {
      readonly ok: false;
      readonly invalidTags: ReadonlyArray<string>;
      readonly redundantTags: ReadonlyArray<string>;
      readonly allowedTags: ReadonlyArray<VibeTag>;
      readonly detail: string;
    } {
  const effectiveAllowed = resolveVibeAllowedTags(boardAllowedTags);
  if (!tags || tags.length === 0) {
    return { ok: true, tags: [] };
  }
  const allowedByLower = new Map<string, VibeTag>(
    effectiveAllowed.map((entry) => [entry.toLowerCase(), entry]),
  );
  const seenAccepted = new Set<string>();
  const accepted: Array<VibeTag> = [];
  const seenInvalid = new Set<string>();
  const invalidTags: Array<string> = [];
  const redundantTags: Array<string> = [];

  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    const direct = allowedByLower.get(key);
    const aliasTarget =
      direct === undefined && Object.hasOwn(VIBE_DEFAULT_TAG_ALIASES, key)
        ? VIBE_DEFAULT_TAG_ALIASES[key]
        : undefined;
    const resolved = direct ?? (aliasTarget ? allowedByLower.get(aliasTarget) : undefined);

    if (resolved) {
      const resolvedKey = resolved.toLowerCase();
      if (!seenAccepted.has(resolvedKey) && accepted.length < VIBE_MAX_TAGS_PER_ITEM) {
        seenAccepted.add(resolvedKey);
        accepted.push(resolved);
      }
      continue;
    }

    if (!seenInvalid.has(key)) {
      seenInvalid.add(key);
      invalidTags.push(trimmed);
      if (VIBE_REDUNDANT_METADATA_TAG_NAMES.has(key)) {
        redundantTags.push(trimmed);
      }
    }
  }

  if (invalidTags.length > 0) {
    const invalidList = invalidTags.map((tag) => `"${tag}"`).join(", ");
    const allowedList = effectiveAllowed.join(", ");
    const redundantHint =
      redundantTags.length > 0
        ? ` Use the structured itemType or priority fields instead of duplicating them as tags (${redundantTags.map((tag) => `"${tag}"`).join(", ")}).`
        : "";
    return {
      ok: false,
      invalidTags,
      redundantTags,
      allowedTags: effectiveAllowed,
      detail: `Disallowed tag(s): ${invalidList}. Allowed tags for this board: ${allowedList}.${redundantHint}`,
    };
  }

  return { ok: true, tags: accepted };
}

/**
 * Normalizes human-edited item tags: trims, deduplicates case-insensitively, canonicalizes
 * casing when a tag matches the board's curated list, and preserves legacy tags without error.
 */
export function normalizeVibeHumanTags(
  tags: ReadonlyArray<string> | undefined,
  boardAllowedTags?: ReadonlyArray<string> | null | undefined,
): ReadonlyArray<VibeTag> {
  if (!tags || tags.length === 0) return [];
  const allowedByLower = new Map<string, VibeTag>(
    resolveVibeAllowedTags(boardAllowedTags).map((entry) => [entry.toLowerCase(), entry]),
  );
  const seen = new Set<string>();
  const result: Array<VibeTag> = [];
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push((allowedByLower.get(key) ?? trimmed) as VibeTag);
    if (result.length >= VIBE_MAX_TAGS_PER_ITEM) break;
  }
  return result;
}

export type VibeThreadRole =
  | "builder"
  | "advisor"
  | "reviewer"
  | "release"
  | "deploy"
  | "intake"
  | "tag"
  | "steer";

export type VibeWorkflowChatRole = "builder" | "advisor" | "reviewer" | "release" | "deploy";

export interface VibeThreadRoleInfo {
  readonly role: VibeThreadRole;
  readonly label: string;
  readonly shortLabel: string;
}

/** Identifies a Vibe workflow chat's role and plain-language labels from its thread ID prefix. */
export function resolveVibeThreadRole(
  threadId: string | null | undefined,
): VibeThreadRoleInfo | null {
  if (!threadId) return null;
  if (isVibeWorkerThreadId(threadId)) {
    return { role: "builder", label: "Builder chat", shortLabel: "Builder" };
  }
  if (isVibeAdvisorThreadId(threadId)) {
    return { role: "advisor", label: "Advisor chat", shortLabel: "Advisor" };
  }
  if (isVibeReviewThreadId(threadId)) {
    return { role: "reviewer", label: "Review chat", shortLabel: "Review" };
  }
  if (isVibeReleaseThreadId(threadId)) {
    return { role: "release", label: "Merge chat", shortLabel: "Merge" };
  }
  if (isVibeDeployThreadId(threadId)) {
    return { role: "deploy", label: VIBE_DEPLOY_THREAD_TITLE, shortLabel: "Deploy" };
  }
  if (isVibeIntakeThreadId(threadId)) {
    return { role: "intake", label: VIBE_INTAKE_THREAD_TITLE, shortLabel: "Auto-route" };
  }
  if (isVibeTagThreadId(threadId)) {
    return { role: "tag", label: "Auto-tag chat", shortLabel: "Auto-tag" };
  }
  if (isVibeSteerThreadId(threadId)) {
    return { role: "steer", label: VIBE_STEER_THREAD_TITLE, shortLabel: "Steer" };
  }
  return null;
}

export interface VibeWorkflowChatEntry {
  readonly role: VibeWorkflowChatRole;
  readonly threadId: ThreadId;
  readonly label: string;
  readonly shortLabel: string;
  readonly detail?: string | undefined;
  readonly active: boolean;
}

export interface VibeItemWorkflowChats {
  readonly chats: ReadonlyArray<VibeWorkflowChatEntry>;
  readonly primaryChat: VibeWorkflowChatEntry | null;
}

type VibeWorkflowChatItemInput = Pick<
  VibeItem,
  "itemId" | "status" | "workerThreadId" | "advisorThreadId" | "releaseThreadId" | "attention"
> & {
  readonly deployRecovery?: VibeItem["deployRecovery"] | undefined;
  readonly resourceWait?: VibeItem["resourceWait"] | undefined;
};

type VibeWorkflowChatReviewInput = Pick<
  VibeReview,
  "round" | "reviewerThreadId" | "reviewerThreadExists" | "status"
>;

type VibeWorkflowChatReleaseInput = Pick<
  VibeReleaseHistoryEntry,
  "releaseId" | "itemIds" | "deployThreadId" | "deployStatus" | "createdAt" | "shippedAt"
>;

/**
 * Resolves all directly navigable workflow chats for a Vibe item (Builder, Advisor,
 * latest Reviewer, Release/Merge, and Deploy when available) along with the primary
 * chat matching the item's current stage.
 */
export function resolveVibeItemWorkflowChats(input: {
  readonly item: VibeWorkflowChatItemInput;
  readonly reviews?: ReadonlyArray<VibeWorkflowChatReviewInput> | undefined;
  readonly recentReleases?: ReadonlyArray<VibeWorkflowChatReleaseInput> | undefined;
}): VibeItemWorkflowChats {
  const { item, reviews, recentReleases } = input;
  const chats: VibeWorkflowChatEntry[] = [];
  const seenThreadIds = new Set<string>();

  const pushChat = (entry: VibeWorkflowChatEntry) => {
    if (seenThreadIds.has(entry.threadId)) return;
    seenThreadIds.add(entry.threadId);
    chats.push(entry);
  };

  if (item.workerThreadId) {
    pushChat({
      role: "builder",
      threadId: item.workerThreadId,
      label: "Builder chat",
      shortLabel: "Builder",
      active: item.status === "working" && item.advisorThreadId == null,
    });
  }

  if (item.advisorThreadId) {
    pushChat({
      role: "advisor",
      threadId: item.advisorThreadId,
      label: "Advisor chat",
      shortLabel: "Advisor",
      active: item.status === "working",
    });
  }

  let latestReview: VibeWorkflowChatReviewInput | undefined;
  let latestExistingReview: VibeWorkflowChatReviewInput | undefined;
  if (reviews && reviews.length > 0) {
    for (const candidate of reviews) {
      if (latestReview === undefined || candidate.round >= latestReview.round) {
        latestReview = candidate;
      }
      if (
        candidate.reviewerThreadExists !== false &&
        (latestExistingReview === undefined || candidate.round >= latestExistingReview.round)
      ) {
        latestExistingReview = candidate;
      }
    }
  }
  const isReviewerResourceWait = isVibeReviewerResourceWait(item, reviews);
  const isReviewStage = item.status === "reviewing" || isReviewerResourceWait;
  const latestReviewIsPending =
    isReviewStage && latestReview !== undefined && latestReview.reviewerThreadExists === false;
  if (latestExistingReview?.reviewerThreadId) {
    pushChat({
      role: "reviewer",
      threadId: latestExistingReview.reviewerThreadId,
      label: "Review chat",
      shortLabel: "Review",
      detail: latestExistingReview.round > 0 ? `R${latestExistingReview.round}` : undefined,
      active: isReviewStage && !latestReviewIsPending,
    });
  }

  if (item.releaseThreadId) {
    pushChat({
      role: "release",
      threadId: item.releaseThreadId,
      label: "Merge chat",
      shortLabel: "Merge",
      active: item.status === "merging",
    });
  }

  let matchedRelease: VibeWorkflowChatReleaseInput | undefined;
  if (recentReleases && recentReleases.length > 0) {
    for (const candidate of recentReleases) {
      if (!candidate.deployThreadId || !candidate.itemIds.includes(item.itemId)) continue;
      if (matchedRelease === undefined || compareVibeReleaseOrder(candidate, matchedRelease) > 0) {
        matchedRelease = candidate;
      }
    }
  }

  const recoveryDeployThreadId =
    item.deployRecovery && !item.deployRecovery.capacityHold
      ? item.deployRecovery.deployThreadId
      : null;
  const deployThreadId = recoveryDeployThreadId ?? matchedRelease?.deployThreadId ?? null;
  const deployActive = matchedRelease !== undefined && isActiveDeploy(matchedRelease);
  const deployFailed = recoveryDeployThreadId !== null || matchedRelease?.deployStatus === "failed";

  if (deployThreadId) {
    pushChat({
      role: "deploy",
      threadId: deployThreadId,
      label: "Deploy chat",
      shortLabel: "Deploy",
      active: deployActive,
    });
  }

  const byRole = (role: VibeWorkflowChatRole) => chats.find((entry) => entry.role === role) ?? null;

  let primaryChat: VibeWorkflowChatEntry | null = null;
  switch (item.status) {
    case "reviewing":
      primaryChat = (!latestReviewIsPending ? byRole("reviewer") : null) ?? byRole("builder");
      break;
    case "waiting-resource":
      primaryChat = isReviewerResourceWait
        ? ((!latestReviewIsPending ? byRole("reviewer") : null) ?? byRole("builder"))
        : byRole("builder");
      break;
    case "working":
      primaryChat = byRole("advisor") ?? byRole("builder");
      break;
    case "merging":
    case "ready-to-release":
      primaryChat = byRole("release") ?? byRole("reviewer") ?? byRole("builder");
      break;
    case "needs-you": {
      const kind = item.attention?.kind;
      const pauseSource = item.attention?.reviewerEditPause?.source;
      if (
        kind === "merge-blocked" ||
        kind === "release-commit-blocked" ||
        pauseSource === "release"
      ) {
        primaryChat = byRole("release") ?? byRole("builder");
      } else if (pauseSource === "review") {
        primaryChat = byRole("reviewer") ?? byRole("builder");
      } else if (recoveryDeployThreadId) {
        primaryChat = byRole("deploy") ?? byRole("builder");
      } else if (latestReview?.status === "running" || latestReview?.status === "paused") {
        primaryChat = byRole("reviewer") ?? byRole("builder");
      } else {
        primaryChat = byRole("builder") ?? byRole("reviewer") ?? byRole("release");
      }
      break;
    }
    case "done":
      primaryChat =
        (deployActive || deployFailed ? byRole("deploy") : null) ??
        byRole("release") ??
        byRole("reviewer") ??
        byRole("builder") ??
        byRole("deploy");
      break;
    default:
      primaryChat = byRole("builder");
      break;
  }

  return {
    chats,
    primaryChat: primaryChat ?? chats[0] ?? null,
  };
}

/**
 * Resolves unique Release Agent thread IDs linked to a release history entry's member items.
 */
export function resolveVibeReleaseItemChats(input: {
  readonly itemIds: ReadonlyArray<VibeItemId>;
  readonly itemsById: ReadonlyMap<
    VibeItemId,
    Pick<VibeItem, "itemId" | "title" | "releaseThreadId">
  >;
}): ReadonlyArray<{
  readonly itemId: VibeItemId;
  readonly itemTitle: string;
  readonly releaseThreadId: ThreadId;
}> {
  const seen = new Set<string>();
  const result: Array<{
    readonly itemId: VibeItemId;
    readonly itemTitle: string;
    readonly releaseThreadId: ThreadId;
  }> = [];
  for (const itemId of input.itemIds) {
    const item = input.itemsById.get(itemId);
    if (!item?.releaseThreadId || seen.has(item.releaseThreadId)) continue;
    seen.add(item.releaseThreadId);
    result.push({
      itemId: item.itemId,
      itemTitle: item.title,
      releaseThreadId: item.releaseThreadId,
    });
  }
  return result;
}

/**
 * Effective fast (expedited) build-and-review mode for an item: its own
 * override when set, otherwise the board default, otherwise standard.
 */
export function resolveVibeFastMode(
  item: { readonly fastMode?: boolean | null | undefined },
  board: { readonly fastMode?: boolean | null | undefined } | null | undefined,
): boolean {
  return item.fastMode ?? board?.fastMode ?? false;
}

export type VibeActiveComposerLockRole = "builder" | "reviewer" | "advisor";

export interface VibeActiveComposerLock {
  readonly role: VibeActiveComposerLockRole;
  readonly itemId: VibeItemId;
  readonly message: string;
}

// A dedicated Release chat survives a handoff back to the Builder. The scheduler
// gives it a four-byte hex suffix. Shared project releases use no suffix or :eN.
export function vibeComposerItemId(threadId: ThreadId): VibeItemId | null {
  if (!isVibeReleaseThreadId(threadId)) return vibeItemIdForThread(threadId);
  const [, id, suffix, extra] = threadId.split(":");
  if (extra !== undefined || !suffix || !/^[a-f0-9]{8}$/u.test(suffix)) return null;
  return Option.getOrNull(decodeVibeItemId(id));
}

export function isVibeRoleComposerLockCandidateThreadId(threadId: ThreadId): boolean {
  return vibeComposerItemId(threadId) !== null;
}

/** Only the assigned chat accepts follow-ups while a role owns the item. */
export function resolveVibeActiveComposerLockForThread(input: {
  readonly threadId: ThreadId;
  readonly items: ReadonlyArray<
    Pick<VibeItem, "itemId" | "status" | "workerThreadId" | "advisorThreadId">
  >;
  readonly reviews: ReadonlyArray<Pick<VibeReview, "itemId" | "reviewerThreadId" | "status">>;
}): VibeActiveComposerLock | null {
  const { threadId, items, reviews } = input;
  const itemId = vibeComposerItemId(threadId);
  if (!itemId) return null;
  const item = items.find((row) => row.itemId === itemId);
  if (!item) return null;
  const waiting = item.status === "waiting-resource";
  if (!waiting && item.status !== "working" && item.status !== "reviewing") return null;
  const review = reviews.find((row) => row.itemId === itemId && row.status === "running");
  const reviewing = item.status === "reviewing" || (waiting && review !== undefined);
  const assigned = reviewing
    ? review?.reviewerThreadId
    : (item.advisorThreadId ?? item.workerThreadId);
  if (!assigned || threadId === assigned) return null;
  const role = reviewing ? "reviewer" : item.advisorThreadId ? "advisor" : "builder";
  const message = waiting
    ? `The ${role} is waiting for a host resource. Send follow-ups in the ${role} chat.`
    : `Send follow-ups in the active ${role} chat.`;
  return { role, itemId, message };
}

const VIBE_AUTOMATED_PROMPT_MESSAGE_PREFIXES = [
  VIBE_PROMPT_MESSAGE_ID_PREFIX,
  "vibe-steer:",
  "agent-auto-resume-message:",
  "startup-auto-resume-message:",
  "active-turn-recovery-delivery:",
  "user-question-response:",
  "user-input-response:",
  "response-approval-response:",
  "response-request-nudge:",
] as const;

export function isVibeAutomatedPromptMessageId(messageId: string): boolean {
  return VIBE_AUTOMATED_PROMPT_MESSAGE_PREFIXES.some((prefix) => messageId.startsWith(prefix));
}

const MiB = 1024 ** 2;
const spaceLabel = (bytes: number) => formatBytes(bytes).replace(/\.0+(?= )/u, "");

/** The measured size of one worktree, or of several together. */
export interface VibeWorktreeSpace {
  /** Every block the files use, also those shared with other copies. */
  readonly bytes: number;
  /** The least that removal gives back. Missing when that is unknown. */
  readonly privateBytes?: number | undefined;
  /** How many worktrees the numbers cover. */
  readonly count?: number;
  /** How many of `count` have no known size, and so are missing from `bytes`. */
  readonly unmeasured?: number;
  /** Set when `privateBytes` leaves out some of them because theirs is unknown. */
  readonly partial?: boolean;
}

/** Adds up worktrees. `unmeasured` ones have no known size and are missing from `bytes`. */
export function sumVibeWorktreeSpace(
  sizes: ReadonlyArray<{
    readonly bytes: number | null;
    readonly privateBytes?: number | null | undefined;
  }>,
): VibeWorktreeSpace & { readonly count: number; readonly unmeasured: number } {
  let bytes = 0;
  let privateBytes = 0;
  let unmeasured = 0;
  let unknown = 0;
  for (const size of sizes) {
    if (size.bytes === null) {
      unmeasured += 1;
      continue;
    }
    bytes += size.bytes;
    if (size.privateBytes == null) unknown += 1;
    else privateBytes += size.privateBytes;
  }
  const partial = unknown > 0;
  const noneMeasured = sizes.length > 0 && unmeasured >= sizes.length;
  return {
    count: sizes.length,
    bytes,
    unmeasured,
    // Next to nothing from the known ones says nothing about the others.
    ...(noneMeasured || (partial && privateBytes < MiB) ? {} : { privateBytes }),
    ...(partial ? { partial } : {}),
  };
}

export interface VibeWorktreeFreed {
  /** "at least 11 GB" */
  readonly amount: string;
  /** Continues "Removing it": "frees at least 11 GB". */
  readonly frees: string;
  /** Why the amount is not the size of the folder. Null when there is little to explain. */
  readonly note: string | null;
  /** The full size, when it is clearly more than what comes back. */
  readonly folderSize: string | null;
  /** The number in `amount`, for sorting. */
  readonly bytes: number;
}

/**
 * What removing worktrees gives back. Files copied as clones share their blocks with the
 * original, and those stay in use, so the size of the folder is never promised.
 */
export function describeVibeWorktreeFreed(space: VibeWorktreeSpace): VibeWorktreeFreed {
  const { bytes, privateBytes, count = 1, unmeasured = 0, partial = false } = space;
  if (bytes === 0)
    return { amount: "0 B", frees: "frees 0 B", note: null, folderSize: null, bytes };
  if (privateBytes === undefined) {
    const amount = `up to ${spaceLabel(bytes)}`;
    return {
      amount,
      frees: `frees ${amount}`,
      note: "Files shared with other copies stay in use, so it can be less.",
      folderSize: null,
      bytes,
    };
  }
  if (privateBytes >= bytes * 0.9) {
    const qualifier = unmeasured > 0 ? "at least" : "about";
    const amount = `${qualifier} ${spaceLabel(privateBytes)}`;
    return { amount, frees: `frees ${amount}`, note: null, folderSize: null, bytes: privateBytes };
  }
  const folderSize = spaceLabel(bytes);
  const measuredCount = Math.max(1, count - unmeasured);
  const folders =
    unmeasured > 0
      ? measuredCount === 1
        ? `The measured folder is ${folderSize}`
        : `The measured folders are ${folderSize} together`
      : count === 1
        ? `The folder is ${folderSize}`
        : `The folders are ${folderSize} together`;
  const it = (unmeasured > 0 ? measuredCount : count) === 1 ? "it" : "that";
  const shared = partial
    ? `, and some of ${it} may be shared with other copies.`
    : `, but ${privateBytes * 2 <= bytes ? "most" : "part"} of ${it} is shared with other copies.`;
  const little = privateBytes < MiB;
  const amount = little ? "very little" : `at least ${spaceLabel(privateBytes)}`;
  return {
    amount,
    frees: little ? "may free very little" : `frees ${amount}`,
    note: folders + shared,
    folderSize,
    bytes: privateBytes,
  };
}

/** How much a drive's free space rose. "About", because other work writes at the same time. */
export const describeVibeSpaceCameBack = (bytes: number) =>
  `About ${spaceLabel(bytes)} of disk space came back.`;

/** Says that a total leaves worktrees out. Null when it has all of them. */
export function describeVibeUnmeasured(count: number, unmeasured: number): string | null {
  if (unmeasured === 0) return null;
  if (unmeasured >= count)
    return count === 1 ? "Its size isn't known yet." : "Their sizes aren't known yet.";
  return `${unmeasured} ${unmeasured === 1 ? "size isn't" : "sizes aren't"} known yet.`;
}

/** What removing finished tickets' worktrees gives back, for the board and waiting tickets. */
export function describeVibeFinishedWorktrees(finished: VibeFinishedWorktrees): string {
  const { count, unmeasured } = finished;
  const one = count === 1;
  return [
    `${count} finished ${one ? "ticket still has a worktree" : "tickets still have worktrees"} here.`,
    unmeasured < count
      ? `Removing ${one ? "it" : "them"} ${describeVibeWorktreeFreed(finished).frees}.`
      : null,
    describeVibeUnmeasured(count, unmeasured),
  ]
    .filter((sentence) => sentence !== null)
    .join(" ");
}
