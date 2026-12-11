import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { VIBE_DEFAULT_RELEASE_APPROVAL, VibeBoard, VibeReleasePreviewResult } from "./vibe.ts";

const decodeVibeBoard = Schema.decodeUnknownSync(VibeBoard);
const decodeVibeReleasePreviewResult = Schema.decodeUnknownSync(VibeReleasePreviewResult);

describe("Vibe releaseApproval decoding defaults", () => {
  it("decodes legacy VibeBoard payloads omitting releaseApproval to auto and preserves explicit modes", () => {
    const baseBoard = {
      projectId: "proj-acme",
      status: "running",
      maxConcurrentAgents: 2,
      targetGrade: "A",
      maxReviewRounds: 6,
      modelSelection: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    };

    const defaulted = decodeVibeBoard(baseBoard);
    expect(defaulted.releaseApproval).toBe(VIBE_DEFAULT_RELEASE_APPROVAL);
    expect(defaulted.releaseApproval).toBe("auto");

    const manual = decodeVibeBoard({ ...baseBoard, releaseApproval: "manual" });
    expect(manual.releaseApproval).toBe("manual");

    const auto = decodeVibeBoard({ ...baseBoard, releaseApproval: "auto" });
    expect(auto.releaseApproval).toBe("auto");
  });

  it("decodes legacy VibeReleasePreviewResult payloads omitting releaseApproval to auto and preserves explicit modes", () => {
    const basePreview = {
      projectId: "proj-acme",
      usesWorktrees: true,
      baseBranch: "main",
      stagedItems: [],
      shippingItems: [],
      overlappingFiles: [],
      totalFiles: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      recentReleases: [],
    };

    const defaulted = decodeVibeReleasePreviewResult(basePreview);
    expect(defaulted.releaseApproval).toBe(VIBE_DEFAULT_RELEASE_APPROVAL);
    expect(defaulted.releaseApproval).toBe("auto");

    const manual = decodeVibeReleasePreviewResult({
      ...basePreview,
      releaseApproval: "manual",
    });
    expect(manual.releaseApproval).toBe("manual");
  });
});
