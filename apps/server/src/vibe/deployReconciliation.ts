import type { ProjectId, ThreadId, VibeDeployStopIntent, VibeReleaseId } from "@t3tools/contracts";

/**
 * Verified surviving worker/supervisor process evidence bound to a deploy
 * attempt. Every required identity key must be present and non-empty before
 * reconciliation may consider reattaching.
 */
export interface DeployWorkerEvidence {
  readonly token: string;
  readonly projectId: ProjectId;
  readonly releaseId: VibeReleaseId;
  readonly deployThreadId: ThreadId;
  readonly deployedCommit: string;
  readonly worktree: string;
  readonly checkout: string | null;
  readonly livePids: ReadonlyArray<number>;
  readonly stopping: boolean;
  readonly settled: boolean;
  readonly corrupted?: boolean;
}

export interface DeployReconciliationInput {
  readonly stopIntent: VibeDeployStopIntent;
  readonly projectId: ProjectId;
  readonly releaseId: VibeReleaseId;
  readonly deployThreadId: ThreadId;
  readonly deployedCommit: string | null;
  readonly workspaceRoot: string | null;
  readonly superseded: boolean;
  readonly evidence: ReadonlyArray<DeployWorkerEvidence>;
}

export type DeployReconciliationDecision =
  | {
      readonly kind: "reattach";
      readonly token: string;
      readonly livePids: ReadonlyArray<number>;
    }
  | {
      readonly kind: "retire-superseded";
      readonly reason: string;
    }
  | {
      readonly kind: "stop-without-source-hold";
      readonly stopIntent: VibeDeployStopIntent;
      readonly reason: string;
      readonly rejectedEvidenceReasons: ReadonlyArray<string>;
    };

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/iu;

function normalizePath(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim().replace(/\/+$/u, "");
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Validates one candidate worker evidence record strictly against the 4-key
 * deploy tuple `(projectId, releaseId, deployThreadId, deployedCommit)` plus
 * live process proof and workspace/checkout identity.
 */
export function validateDeployWorkerEvidence(
  candidate: DeployWorkerEvidence,
  expected: {
    readonly projectId: ProjectId;
    readonly releaseId: VibeReleaseId;
    readonly deployThreadId: ThreadId;
    readonly deployedCommit: string | null;
    readonly workspaceRoot: string | null;
  },
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (candidate.corrupted) {
    return { ok: false, reason: "corrupt worker evidence metadata" };
  }
  if (!candidate.token || candidate.token.trim().length === 0) {
    return { ok: false, reason: "missing worker session token" };
  }
  if (candidate.settled) {
    return { ok: false, reason: "worker session is already settled" };
  }
  if (candidate.stopping) {
    return { ok: false, reason: "worker session is already stopping" };
  }
  if (candidate.projectId !== expected.projectId) {
    return { ok: false, reason: "mismatched projectId in worker evidence" };
  }
  if (candidate.releaseId !== expected.releaseId) {
    return { ok: false, reason: "mismatched releaseId in worker evidence" };
  }
  if (candidate.deployThreadId !== expected.deployThreadId) {
    return { ok: false, reason: "mismatched deployThreadId in worker evidence" };
  }
  if (!expected.deployedCommit || !COMMIT_SHA_RE.test(expected.deployedCommit)) {
    return { ok: false, reason: "release lacks a pinned 40-char deployedCommit SHA" };
  }
  if (!candidate.deployedCommit || !COMMIT_SHA_RE.test(candidate.deployedCommit)) {
    return { ok: false, reason: "incomplete or invalid deployedCommit SHA in worker evidence" };
  }
  if (candidate.deployedCommit.toLowerCase() !== expected.deployedCommit.toLowerCase()) {
    return { ok: false, reason: "mismatched deployedCommit SHA in worker evidence" };
  }
  const expectedRoot = normalizePath(expected.workspaceRoot);
  const candidateWorktree = normalizePath(candidate.worktree);
  if (!candidateWorktree) {
    return { ok: false, reason: "incomplete worktree path in worker evidence" };
  }
  if (expectedRoot && candidateWorktree !== expectedRoot) {
    const candidateCheckout = normalizePath(candidate.checkout);
    if (candidateCheckout !== expectedRoot) {
      return { ok: false, reason: "mismatched workspace/checkout identity in worker evidence" };
    }
  }
  const validPids = candidate.livePids.filter((pid) => Number.isInteger(pid) && pid > 0);
  if (validPids.length === 0) {
    return { ok: false, reason: "stale worker evidence without freshly verified live process" };
  }
  return { ok: true };
}

/**
 * Pure policy deciding how to reconcile an interrupted Deploy Agent chat.
 *
 * Invariants:
 * - Never reattaches or restarts work with `cancelled`, `superseded`, or `unknown` stop intent.
 * - Reattaches ONLY when stop intent is proven `recoverable`, the release is not superseded,
 *   and at least one worker evidence record passes full 4-key + live-process verification.
 * - A stopped chat alone NEVER requests a source-defect board hold.
 */
export function decideDeployReconciliation(
  input: DeployReconciliationInput,
): DeployReconciliationDecision {
  if (input.superseded || input.stopIntent === "superseded") {
    return {
      kind: "retire-superseded",
      reason: "Deploy attempt was superseded by a newer release and will not restart.",
    };
  }
  if (input.stopIntent === "cancelled") {
    return {
      kind: "stop-without-source-hold",
      stopIntent: "cancelled",
      reason: "Deploy Agent chat was explicitly cancelled before submitting a result.",
      rejectedEvidenceReasons: [],
    };
  }
  if (input.stopIntent === "unknown") {
    return {
      kind: "stop-without-source-hold",
      stopIntent: "unknown",
      reason:
        "Deploy Agent chat stopped with unknown stop intent before submitting a result; not auto-restarting.",
      rejectedEvidenceReasons: [],
    };
  }

  // Proven recoverable interruption: inspect candidate surviving workers strictly.
  const rejectedEvidenceReasons: string[] = [];
  for (const candidate of input.evidence) {
    const verdict = validateDeployWorkerEvidence(candidate, {
      projectId: input.projectId,
      releaseId: input.releaseId,
      deployThreadId: input.deployThreadId,
      deployedCommit: input.deployedCommit,
      workspaceRoot: input.workspaceRoot,
    });
    if (verdict.ok) {
      return {
        kind: "reattach",
        token: candidate.token,
        livePids: candidate.livePids,
      };
    }
    rejectedEvidenceReasons.push(verdict.reason);
  }

  return {
    kind: "stop-without-source-hold",
    stopIntent: "recoverable",
    reason:
      rejectedEvidenceReasons.length > 0
        ? `Deploy Agent chat was interrupted and surviving worker evidence was rejected (${rejectedEvidenceReasons[0]}); not creating a source-defect hold.`
        : "Deploy Agent chat was interrupted with no verified surviving worker; not creating a source-defect hold.",
    rejectedEvidenceReasons,
  };
}
