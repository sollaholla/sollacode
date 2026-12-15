import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  VIBE_DEFAULT_RELEASE_APPROVAL,
  VIBE_OWNER_ATTESTATION_NOTE_MAX_LENGTH,
  VIBE_STEER_MESSAGE_MAX_LENGTH,
  VibeBoard,
  VibeItemAttestInput,
  VibeItemMoveInput,
  VibeItemStartInput,
  VibeItemSteerInput,
  VibeItemSteerResult,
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
  it("allows waived status on checks but rejects waived status on graphics pieces", () => {
    expect(
      decode({
        revision: "r1",
        checks: [{ ...check, kind: "inspection", status: "waived" }],
      }).checks[0]?.status,
    ).toBe("waived");
    expect(() =>
      decode({
        revision: "r1",
        checks: [check],
        graphics: {
          inventory: ["Hero"],
          run: "Run render scene",
          improvement: false,
          pieces: [
            {
              asset: "Hero",
              kind: "3D",
              grade: "A+",
              status: "waived",
              findings: "Verified",
              views: [
                {
                  source: "reviewer",
                  grade: "A+",
                  scale: "scene",
                  capture: "hero.png",
                },
              ],
            },
          ],
        },
      }),
    ).toThrow();
  });
});

describe("Vibe owner attestations", () => {
  const decodeEvidence = Schema.decodeUnknownSync(VibeReviewEvidence);
  const decodeAttest = Schema.decodeUnknownSync(VibeItemAttestInput);
  const attestation = {
    criterion: "C3",
    textSha256: "a".repeat(64),
    commit: "0123456789abcdef0123456789abcdef01234567",
    attestedBy: "Owner (Studio Mac, session 1234abcd)",
    attestedAt: "2026-12-14T10:00:00.000Z",
    note: "Ran the level on my GPU box; no holes.",
  };

  it("keeps owner attestations in stored review evidence", () => {
    const decoded = decodeEvidence({
      revision: "r1",
      checks: [],
      ownerAttestations: [attestation],
    });
    expect(decoded.ownerAttestations).toEqual([attestation]);
  });

  it.each([
    { criterion: "C0" },
    { criterion: "owner" },
    { textSha256: "not-a-digest" },
    { commit: "" },
    { note: "   " },
    { note: "x".repeat(VIBE_OWNER_ATTESTATION_NOTE_MAX_LENGTH + 1) },
  ])("rejects a malformed attestation %o", (patch) => {
    expect(() =>
      decodeEvidence({
        revision: "r1",
        checks: [],
        ownerAttestations: [{ ...attestation, ...patch }],
      }),
    ).toThrow();
  });

  it("requires a criterion id and a non-blank, bounded note to attest", () => {
    expect(decodeAttest({ itemId: "item-1", criterion: "C2", note: " Ran it. " }).note).toBe(
      "Ran it.",
    );
    for (const input of [
      { itemId: "item-1", criterion: "C2", note: "  " },
      { itemId: "item-1", criterion: "2", note: "Ran it." },
      {
        itemId: "item-1",
        criterion: "C2",
        note: "x".repeat(VIBE_OWNER_ATTESTATION_NOTE_MAX_LENGTH + 1),
      },
    ])
      expect(() => decodeAttest(input)).toThrow();
  });
});

describe("Vibe inline steering RPC contracts", () => {
  const decodeSteerInput = Schema.decodeUnknownSync(VibeItemSteerInput);
  const decodeSteerResult = Schema.decodeUnknownSync(VibeItemSteerResult);

  it("trims non-empty steering messages and rejects blank or oversized input", () => {
    const parsed = decodeSteerInput({
      itemId: "item-1",
      message: "  Focus on keyboard accessibility too.  ",
    });
    expect(parsed.itemId).toBe("item-1");
    expect(parsed.message).toBe("Focus on keyboard accessibility too.");

    for (const invalid of [
      { itemId: "item-1", message: "" },
      { itemId: "item-1", message: "   \n\t  " },
      { itemId: "item-1", message: "x".repeat(VIBE_STEER_MESSAGE_MAX_LENGTH + 1) },
    ]) {
      expect(() => decodeSteerInput(invalid)).toThrow();
    }
  });

  it("decodes thread and queued delivery outcomes", () => {
    const baseItem = {
      itemId: "item-1",
      projectId: "proj-acme",
      title: "Add inline steer",
      description: "",
      status: "working",
      position: 1,
      workerThreadId: "vibe-item:item-1",
      workspaceKind: "worktree",
      branch: "vibe/test",
      baseBranch: "main",
      worktreePath: "/Users/me/wt",
      reviewRound: 0,
      reviewRoundLimit: 6,
      submittedSummary: null,
      attention: null,
      mergedCommit: null,
      createdAt: "2026-12-14T10:00:00.000Z",
      updatedAt: "2026-12-14T10:00:00.000Z",
      startedAt: "2026-12-14T10:01:00.000Z",
      completedAt: null,
    };

    const delivered = decodeSteerResult({
      item: baseItem,
      delivery: "thread",
      threadId: "vibe-item:item-1",
    });
    expect(delivered.delivery).toBe("thread");
    expect(delivered.threadId).toBe("vibe-item:item-1");

    const queued = decodeSteerResult({
      item: { ...baseItem, status: "queued", workerThreadId: null, startedAt: null },
      delivery: "queued",
      threadId: null,
    });
    expect(queued.delivery).toBe("queued");
    expect(queued.threadId).toBeNull();
  });
});
