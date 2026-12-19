import type {
  VibeCarriedReleaseRef,
  VibeDeployRecovery,
  VibeItem,
  VibeReleaseHistoryEntry,
} from "@t3tools/contracts";
import { sameVibeWorkspacePath } from "@t3tools/shared/vibe";

export interface VibeCarriedReleaseProvenanceSummary {
  /** Failing deploy target release label (e.g. "v0.1.1136"), when resolvable. */
  readonly targetLabel: string | null;
  /** Earliest carried uncertified release label (oldest in the chain). */
  readonly earliestUncertifiedLabel: string;
  /** Earliest carried release that itself failed deploy, when known and distinct from target. */
  readonly earliestFailedLabel: string | null;
  /** Ordered carried uncertified release labels (oldest to newest). */
  readonly carriedLabels: readonly string[];
  /** Compact range label, e.g. "v0.1.1133 → v0.1.1135" or "v0.1.1133". */
  readonly rangeLabel: string;
  /** Compact single-line summary suitable for board cards and Release History rows. */
  readonly compactSummary: string;
}

function refLabel(ref: VibeCarriedReleaseRef): string {
  const version = ref.releaseVersion?.trim();
  if (version) return version;
  return ref.label.trim() || ref.releaseId.slice(0, 8);
}

function releaseEntryLabel(
  entry: Pick<VibeReleaseHistoryEntry, "releaseId" | "releaseVersion">,
): string {
  return entry.releaseVersion?.trim() || entry.releaseId.slice(0, 8);
}

function sameReleaseScope(
  a: Pick<VibeReleaseHistoryEntry, "workspaceRoot" | "baseBranch">,
  b: Pick<VibeReleaseHistoryEntry, "workspaceRoot" | "baseBranch">,
): boolean {
  if ((a.baseBranch ?? null) !== (b.baseBranch ?? null)) return false;
  if (a.workspaceRoot && b.workspaceRoot) {
    return sameVibeWorkspacePath(a.workspaceRoot, b.workspaceRoot);
  }
  return (a.workspaceRoot ?? null) === (b.workspaceRoot ?? null);
}

function buildSummary(input: {
  readonly targetLabel: string | null;
  readonly carriedLabels: readonly string[];
  readonly earliestUncertifiedLabel: string;
  readonly earliestFailedLabel: string | null;
}): VibeCarriedReleaseProvenanceSummary {
  const { targetLabel, carriedLabels, earliestUncertifiedLabel } = input;
  const earliestFailedLabel =
    input.earliestFailedLabel && input.earliestFailedLabel !== targetLabel
      ? input.earliestFailedLabel
      : null;
  const newestLabel = carriedLabels[carriedLabels.length - 1] ?? earliestUncertifiedLabel;
  const rangeLabel =
    carriedLabels.length > 1 && newestLabel !== earliestUncertifiedLabel
      ? `${earliestUncertifiedLabel} → ${newestLabel}`
      : earliestUncertifiedLabel;
  const compactSummary =
    carriedLabels.length > 1
      ? `Carries ${carriedLabels.length} uncertified (${rangeLabel})`
      : `Carries ${earliestUncertifiedLabel} (uncertified)`;
  return {
    targetLabel,
    earliestUncertifiedLabel,
    earliestFailedLabel,
    carriedLabels,
    rangeLabel,
    compactSummary,
  };
}

/**
 * Builds carried-release provenance for a deploy-recovery hold item.
 * Returns null for legacy items (no carried metadata) or standalone single-release failures.
 */
export function resolveDeployRecoveryCarriedProvenance(
  recovery: VibeDeployRecovery | null | undefined,
  recentReleases?: ReadonlyArray<Pick<VibeReleaseHistoryEntry, "releaseId" | "releaseVersion">>,
): VibeCarriedReleaseProvenanceSummary | null {
  if (!recovery) return null;
  const rawRefs = recovery.carriedReleases ?? [];
  const earliestRef = recovery.earliestUncertifiedRelease ?? rawRefs[0];
  if (rawRefs.length === 0 && !earliestRef) return null;

  const targetEntry = recentReleases?.find((entry) => entry.releaseId === recovery.releaseId);
  const targetLabel = targetEntry ? releaseEntryLabel(targetEntry) : null;

  const carriedLabels: string[] = [];
  const seen = new Set<string>();
  for (const ref of rawRefs) {
    const label = refLabel(ref);
    if (!seen.has(label) && label !== targetLabel) {
      seen.add(label);
      carriedLabels.push(label);
    }
  }
  const earliestUncertifiedLabel = earliestRef ? refLabel(earliestRef) : carriedLabels[0];
  if (!earliestUncertifiedLabel) return null;
  if (carriedLabels.length === 0) {
    if (earliestUncertifiedLabel === targetLabel) return null;
    carriedLabels.push(earliestUncertifiedLabel);
  }
  const earliestFailedLabel = recovery.earliestFailedRelease
    ? refLabel(recovery.earliestFailedRelease)
    : null;

  return buildSummary({
    targetLabel,
    carriedLabels,
    earliestUncertifiedLabel,
    earliestFailedLabel,
  });
}

/**
 * Builds carried-release provenance for a failed or held Release History entry.
 * Prefers server-persisted deployRecovery provenance from matching board items, falling back
 * to carried older entries present in the loaded Release History list.
 */
export function resolveReleaseEntryCarriedProvenance(
  entry: VibeReleaseHistoryEntry,
  options?: {
    readonly recoveryItems?: ReadonlyArray<Pick<VibeItem, "deployRecovery">> | undefined;
    readonly allReleases?: ReadonlyArray<VibeReleaseHistoryEntry> | undefined;
  },
): VibeCarriedReleaseProvenanceSummary | null {
  if (entry.status !== "shipped") return null;
  const isFailedOrHeld = entry.deployStatus === "failed" || entry.deployApprovalRequired === true;
  if (!isFailedOrHeld) return null;

  const targetLabel = releaseEntryLabel(entry);
  const matchedRecovery = options?.recoveryItems?.find(
    (item) =>
      item.deployRecovery?.releaseId === entry.releaseId &&
      ((item.deployRecovery.carriedReleases?.length ?? 0) > 0 ||
        item.deployRecovery.earliestUncertifiedRelease !== undefined),
  )?.deployRecovery;
  if (matchedRecovery) {
    const resolved = resolveDeployRecoveryCarriedProvenance(matchedRecovery, [
      entry,
      ...(options?.allReleases ?? []),
    ]);
    if (resolved) return resolved;
  }

  const allReleases = options?.allReleases;
  if (!allReleases || allReleases.length <= 1) return null;

  const entryIndex = allReleases.findIndex((candidate) => candidate.releaseId === entry.releaseId);
  const candidates = entryIndex >= 0 ? allReleases.slice(entryIndex + 1) : allReleases;
  const entryKeys = new Set<string>([entry.releaseId, targetLabel]);
  if (entry.releaseVersion) entryKeys.add(entry.releaseVersion);

  const carriedOlder: VibeReleaseHistoryEntry[] = [];
  for (const candidate of candidates) {
    if (candidate.releaseId === entry.releaseId) continue;
    if (!sameReleaseScope(entry, candidate)) continue;
    if (candidate.status === "shipped" && candidate.deployStatus === "succeeded") {
      break;
    }
    if (candidate.status !== "shipped" || candidate.deployAbandonedAt) continue;
    const explicitlyCarried =
      (candidate.carriedBy != null && entryKeys.has(candidate.carriedBy)) ||
      (candidate.deploySupersededBy != null && entryKeys.has(candidate.deploySupersededBy));
    if (explicitlyCarried) {
      carriedOlder.push(candidate);
    }
  }

  if (carriedOlder.length === 0) return null;
  // Release History is newest-first; reverse to oldest-to-newest.
  const ordered = carriedOlder.toReversed();
  const carriedLabels: string[] = [];
  const seen = new Set<string>();
  for (const carried of ordered) {
    const label = releaseEntryLabel(carried);
    if (!seen.has(label) && label !== targetLabel) {
      seen.add(label);
      carriedLabels.push(label);
    }
  }
  const earliestUncertifiedLabel = carriedLabels[0];
  if (!earliestUncertifiedLabel) return null;
  const earliestFailedEntry = ordered.find((carried) => carried.deployStatus === "failed");

  return buildSummary({
    targetLabel,
    carriedLabels,
    earliestUncertifiedLabel,
    earliestFailedLabel: earliestFailedEntry ? releaseEntryLabel(earliestFailedEntry) : null,
  });
}
