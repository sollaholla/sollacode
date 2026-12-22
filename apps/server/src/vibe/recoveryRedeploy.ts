import type { VibeReleaseId } from "@t3tools/contracts";
import type { VibeReleaseDeployScopeOptions } from "@t3tools/shared/vibe";

import type { VibeDeployExecution, VibeReleaseRecord } from "../persistence/Services/VibeStore.ts";

/** What to do with one failed release when the recovery that repairs it lands. */
export type RecoveryRedeployDecision =
  | {
      readonly kind: "ready";
      readonly workspaceRoot: string;
      /** The project's own deploy folder, for older deploy records that name none. */
      readonly fallbackRoot: string;
      readonly execution: VibeDeployExecution;
    }
  /** The deploy directory is set to Manual deploy, so only the owner deploys it. */
  | { readonly kind: "manual" }
  | { readonly kind: "refused"; readonly detail: string };

export interface RecoveryRedeployCandidate {
  readonly releaseId: VibeReleaseId;
  readonly scope: VibeReleaseDeployScopeOptions | undefined;
  readonly decision: RecoveryRedeployDecision;
}

/**
 * The failed releases a recovery repairs, newest first. Prepared under the board lock
 * before the landing's transaction, because it reads files and Git.
 */
export type RecoveryRedeployPlan = ReadonlyArray<RecoveryRedeployCandidate>;

/** What became of each failed release once its repair landed; labels are owner-facing. */
export interface RecoveryRedeployOutcome {
  readonly queued: ReadonlyArray<string>;
  /** Left alone because a newer release in the same target already ships instead. */
  readonly covered: ReadonlyArray<{
    readonly label: string;
    readonly by: string;
    readonly state: "queued" | "running" | "deployed";
  }>;
  readonly manual: ReadonlyArray<string>;
  readonly refused: ReadonlyArray<{
    readonly releaseId: VibeReleaseId;
    readonly label: string;
    readonly detail: string;
  }>;
}

const REASON_MAX_LENGTH = 400;

const names = (labels: ReadonlyArray<string>) =>
  labels.length <= 2 ? labels.join(" and ") : `${labels[0]} and ${labels.length - 1} more`;

const reason = (detail: string) => {
  const text = detail.replace(/\s+/gu, " ").trim();
  if (text.length > REASON_MAX_LENGTH) return `${text.slice(0, REASON_MAX_LENGTH - 1)}…`;
  return /[.!?…]$/u.test(text) ? text : `${text}.`;
};

const COVERED_STATE = {
  queued: "is queued and includes this fix",
  running: "is already deploying. This fix goes out with the next deploy after it",
  deployed: "is already deployed. This fix goes out with the next deploy",
} as const;

/** A failed release still waiting for a deploy: not abandoned, and not replaced by another. */
export const awaitsRecoveryRedeploy = (release: VibeReleaseRecord) =>
  release.status === "shipped" &&
  release.deployStatus === "failed" &&
  !release.deployAbandonedAt &&
  !release.duplicateOf &&
  !release.deploySupersededBy;

/** One line for the item's activity, or `null` when no failed release was left to deploy. */
export const recoveryRedeployNote = (outcome: RecoveryRedeployOutcome): string | null => {
  const parts: Array<string> = [];
  if (outcome.refused.length > 0) {
    parts.push(
      `Needs you: ${names(outcome.refused.map((entry) => entry.label))} could not be deployed again: ${reason(outcome.refused[0]!.detail)}`,
    );
  }
  if (outcome.queued.length > 0) {
    parts.push(`Queued another deploy of ${names(outcome.queued)} with this fix.`);
  }
  const covered = outcome.covered[0];
  // A release behind the one just queued needs no line of its own.
  if (covered && !outcome.queued.includes(covered.by)) {
    parts.push(
      `${names(outcome.covered.map((entry) => entry.label))} ${outcome.covered.length === 1 ? "was" : "were"} not deployed again: the newer ${covered.by} ${COVERED_STATE[covered.state]}.`,
    );
  }
  if (outcome.manual.length > 0) {
    parts.push(
      `This board deploys manually. Deploy ${names(outcome.manual)} from Release History when you are ready.`,
    );
  }
  return parts.length > 0 ? parts.join(" ") : null;
};

/** Why a landed recovery needs the owner: its fix is merged but not deployed. */
export const recoveryRedeployAttention = (
  commit: string,
  refused: RecoveryRedeployOutcome["refused"],
) =>
  `The fix is merged at ${commit.slice(0, 7)}, but ${names(refused.map((entry) => entry.label))} could not be deployed again: ${reason(refused[0]?.detail ?? "Unknown reason")} Fix that, then retry the deploy.`;
