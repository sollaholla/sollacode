import type {
  ProjectId,
  VibeDeployRecovery,
  VibeItem,
  VibeReleaseHistoryEntry,
  VibeReleaseId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveDeployRecoveryCarriedProvenance,
  resolveReleaseEntryCarriedProvenance,
} from "./vibeCarriedReleaseProvenance";

const PROJECT_ID = "proj-1" as ProjectId;

function makeReleaseEntry(
  overrides: Omit<Partial<VibeReleaseHistoryEntry>, "releaseId"> & { readonly releaseId: string },
): VibeReleaseHistoryEntry {
  return {
    projectId: PROJECT_ID,
    baseBranch: "main",
    workspaceRoot: "/Users/me/repo",
    releaseVersion: null,
    status: "shipped",
    autoApproved: true,
    itemIds: [],
    itemTitles: ["Item"],
    landedCommits: ["abcdef1234567890"],
    createdAt: "2026-12-18T12:00:00.000Z" as VibeReleaseHistoryEntry["createdAt"],
    shippedAt: "2026-12-18T12:01:00.000Z" as VibeReleaseHistoryEntry["shippedAt"],
    deployStatus: null,
    deployThreadId: null,
    deploySummary: null,
    deployError: null,
    deployStartedAt: null,
    deployCompletedAt: null,
    deployFailureAcknowledgedAt: null,
    ...overrides,
    releaseId: overrides.releaseId as VibeReleaseId,
  };
}

describe("vibeCarriedReleaseProvenance", () => {
  it("omits provenance for legacy items or standalone single-release failures", () => {
    expect(resolveDeployRecoveryCarriedProvenance(null)).toBeNull();
    expect(resolveDeployRecoveryCarriedProvenance(undefined)).toBeNull();
    const standalone: VibeDeployRecovery = {
      releaseId: "rel-1" as VibeReleaseId,
      targetBranch: "main",
      deployThreadId: null,
      failedAt: "2026-12-18T12:05:00.000Z" as VibeDeployRecovery["failedAt"],
      manual: false,
    };
    expect(resolveDeployRecoveryCarriedProvenance(standalone)).toBeNull();

    const failedStandalone = makeReleaseEntry({
      releaseId: "rel-1",
      releaseVersion: "v0.1.1136",
      deployStatus: "failed",
      deployError: "Smoke test failed",
    });
    expect(
      resolveReleaseEntryCarriedProvenance(failedStandalone, {
        allReleases: [failedStandalone],
      }),
    ).toBeNull();
  });

  it("formats multi-release carried provenance on deploy-recovery holds", () => {
    const recovery: VibeDeployRecovery = {
      releaseId: "rel-1136" as VibeReleaseId,
      targetBranch: "main",
      deployThreadId: null,
      failedAt: "2026-12-18T12:05:00.000Z" as VibeDeployRecovery["failedAt"],
      manual: false,
      carriedReleases: [
        { releaseId: "rel-1133" as VibeReleaseId, label: "v0.1.1133", releaseVersion: "v0.1.1133" },
        { releaseId: "rel-1134" as VibeReleaseId, label: "v0.1.1134", releaseVersion: "v0.1.1134" },
        { releaseId: "rel-1135" as VibeReleaseId, label: "v0.1.1135", releaseVersion: "v0.1.1135" },
      ],
      earliestUncertifiedRelease: {
        releaseId: "rel-1133" as VibeReleaseId,
        label: "v0.1.1133",
        releaseVersion: "v0.1.1133",
      },
      earliestFailedRelease: {
        releaseId: "rel-1134" as VibeReleaseId,
        label: "v0.1.1134",
        releaseVersion: "v0.1.1134",
      },
    };
    const summary = resolveDeployRecoveryCarriedProvenance(recovery, [
      makeReleaseEntry({
        releaseId: "rel-1136",
        releaseVersion: "v0.1.1136",
        deployStatus: "failed",
      }),
    ]);
    expect(summary).toEqual({
      targetLabel: "v0.1.1136",
      earliestUncertifiedLabel: "v0.1.1133",
      earliestFailedLabel: "v0.1.1134",
      carriedLabels: ["v0.1.1133", "v0.1.1134", "v0.1.1135"],
      rangeLabel: "v0.1.1133 → v0.1.1135",
      compactSummary: "Carries 3 uncertified (v0.1.1133 → v0.1.1135)",
    });
  });

  it("resolves carried provenance for failed/held Release History entries from recovery items or carried list entries", () => {
    const failedCarrier = makeReleaseEntry({
      releaseId: "rel-1136",
      releaseVersion: "v0.1.1136",
      deployStatus: "failed",
      deployError: "Failed",
    });
    const carriedNewer = makeReleaseEntry({
      releaseId: "rel-1135",
      releaseVersion: "v0.1.1135",
      deployStatus: null,
      carriedBy: "v0.1.1136",
    });
    const carriedOlder = makeReleaseEntry({
      releaseId: "rel-1134",
      releaseVersion: "v0.1.1134",
      deployStatus: "failed",
      carriedBy: "v0.1.1136",
    });
    const priorSucceeded = makeReleaseEntry({
      releaseId: "rel-1132",
      releaseVersion: "v0.1.1132",
      deployStatus: "succeeded",
    });

    // Fallback resolution from recentReleases without snapshot recovery items
    const fromHistory = resolveReleaseEntryCarriedProvenance(failedCarrier, {
      allReleases: [failedCarrier, carriedNewer, carriedOlder, priorSucceeded],
    });
    expect(fromHistory).toEqual({
      targetLabel: "v0.1.1136",
      earliestUncertifiedLabel: "v0.1.1134",
      earliestFailedLabel: "v0.1.1134",
      carriedLabels: ["v0.1.1134", "v0.1.1135"],
      rangeLabel: "v0.1.1134 → v0.1.1135",
      compactSummary: "Carries 2 uncertified (v0.1.1134 → v0.1.1135)",
    });

    // Non-failed / succeeded entries never show carried provenance
    expect(
      resolveReleaseEntryCarriedProvenance(priorSucceeded, {
        allReleases: [failedCarrier, carriedNewer, carriedOlder, priorSucceeded],
      }),
    ).toBeNull();

    // Recovery item provenance takes priority when available
    const recoveryItem = {
      deployRecovery: {
        releaseId: "rel-1136" as VibeReleaseId,
        targetBranch: "main",
        deployThreadId: null,
        failedAt: "2026-12-18T12:05:00.000Z" as VibeDeployRecovery["failedAt"],
        manual: false,
        carriedReleases: [
          {
            releaseId: "rel-1133" as VibeReleaseId,
            label: "v0.1.1133",
            releaseVersion: "v0.1.1133",
          },
        ],
        earliestUncertifiedRelease: {
          releaseId: "rel-1133" as VibeReleaseId,
          label: "v0.1.1133",
          releaseVersion: "v0.1.1133",
        },
      },
    } satisfies Pick<VibeItem, "deployRecovery">;

    const fromRecovery = resolveReleaseEntryCarriedProvenance(failedCarrier, {
      recoveryItems: [recoveryItem],
      allReleases: [failedCarrier],
    });
    expect(fromRecovery?.compactSummary).toBe("Carries v0.1.1133 (uncertified)");
    expect(fromRecovery?.earliestUncertifiedLabel).toBe("v0.1.1133");
  });
});
