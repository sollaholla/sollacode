import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  VIBE_DEFAULT_RELEASE_APPROVAL,
  VibeBoard,
  VibeItemMoveInput,
  VibeItemStartInput,
  VibeReleasePreviewResult,
  VibeReviewEvidence,
} from "./vibe.ts";

const decodeVibeBoard = Schema.decodeUnknownSync(VibeBoard);
const decodeVibeReleasePreviewResult = Schema.decodeUnknownSync(VibeReleasePreviewResult);
const decodeVibeItemMoveInput = Schema.decodeUnknownSync(VibeItemMoveInput);
const decodeVibeItemStartInput = Schema.decodeUnknownSync(VibeItemStartInput);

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

describe("Vibe quick start/stop RPC inputs", () => {
  it("decodes VibeItemMoveInput with optional pauseAutoDequeue", () => {
    const basic = decodeVibeItemMoveInput({ itemId: "item-1", beforeItemId: null });
    expect(basic.pauseAutoDequeue).toBeUndefined();

    const paused = decodeVibeItemMoveInput({
      itemId: "item-1",
      beforeItemId: "item-2",
      pauseAutoDequeue: true,
    });
    expect(paused.pauseAutoDequeue).toBe(true);
    expect(paused.beforeItemId).toBe("item-2");
  });

  it("decodes VibeItemStartInput with optional replaceItemId", () => {
    const direct = decodeVibeItemStartInput({ itemId: "item-2" });
    expect(direct.replaceItemId).toBeUndefined();

    const swapped = decodeVibeItemStartInput({ itemId: "item-2", replaceItemId: "item-1" });
    expect(swapped.replaceItemId).toBe("item-1");
  });
});

describe("Vibe review evidence decoding", () => {
  const decode = Schema.decodeUnknownSync(VibeReviewEvidence);
  const check = {
    criterion: "C1",
    source: "reviewer",
    status: "passed",
    steps: "Compare the diff",
    result: "Matches",
    artifact: "review.diff",
  };
  it("reads legacy inspections and preserves only reported fields for new checks", () => {
    expect(decode({ revision: "r1", checks: [check] }).checks).toEqual([check]);
    for (const kind of ["inspection", "execution"]) {
      expect(
        decode({ revision: "r1", checks: [{ ...check, kind, attested: true }] }).checks,
      ).toEqual([{ ...check, kind }]);
    }
  });
  it.each([null, "verified", "ci"])("rejects invalid evidence kind %s", (kind) => {
    expect(() => decode({ revision: "r1", checks: [{ ...check, kind }] })).toThrow();
  });
});
