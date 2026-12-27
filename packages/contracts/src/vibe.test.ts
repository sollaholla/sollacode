import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "./orchestration/shared.ts";
import {
  VIBE_DEFAULT_RELEASE_APPROVAL,
  VIBE_ITEM_STATUS_MAX_LENGTH,
  VIBE_KNOWN_ITEM_STATUSES,
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_OWNER_ATTESTATION_NOTE_MAX_LENGTH,
  VIBE_STEER_MESSAGE_MAX_LENGTH,
  VIBE_STEER_THREAD_ID_PREFIX,
  VibeBoard,
  VibeBoardSnapshot,
  VibeBoardSteerInput,
  VibeBoardSteerResult,
  VibeBoardSteeringState,
  VibeBoardStreamItem,
  VibeBoardSummary,
  VibeBoardUpdateInput,
  VibeItem,
  isVibeReadOnlyThreadId,
  isVibeSteerThreadId,
  isVibeThreadId,
  VibeItemAttestInput,
  VibeItemHoldDecisionInput,
  VibeDeployRecovery,
  VibeItemCreateInput,
  VibeItemMoveInput,
  VibeItemResetPreview,
  VibeItemSchedule,
  VibeItemStartInput,
  VibeItemStatus,
  VibeItemSteerInput,
  VibeItemSteerResult,
  VibeItemUpdateInput,
  VibeKnownItemStatus,
  VibeNote,
  VibeReleasePreviewItem,
  VibeReleasePreviewResult,
  VibeReview,
  VibeReviewEvidence,
  VibeSchedulerStall,
} from "./vibe.ts";

const decodeVibeBoard = Schema.decodeUnknownSync(VibeBoard);
const decodeVibeReleasePreviewResult = Schema.decodeUnknownSync(VibeReleasePreviewResult);
const decodeVibeItem = Schema.decodeUnknownSync(VibeItem);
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

  it("bounds VibeItemStartInput.addSlotFrom to a valid agent count", () => {
    const decode = (addSlotFrom: number) =>
      decodeVibeItemStartInput({ itemId: "item-2", addSlotFrom });
    expect(decode(1).addSlotFrom).toBe(1);
    expect(decode(32).addSlotFrom).toBe(32);
    for (const invalid of [0, 33, 1.5]) expect(() => decode(invalid)).toThrow();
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

describe("Vibe deploy-recovery hold decisions", () => {
  const decodeDecision = Schema.decodeUnknownSync(VibeItemHoldDecisionInput);
  const decodeRecovery = Schema.decodeUnknownSync(VibeDeployRecovery);
  const failedAt = "2026-12-16T10:00:00.000Z";

  it("accepts the four decisions with the failure they answer", () => {
    for (const decision of ["escalate", "cancel", "veto", "reinstate"]) {
      expect(decodeDecision({ itemId: "item-1", decision, expectedFailedAt: failedAt })).toEqual({
        itemId: "item-1",
        decision,
        expectedFailedAt: failedAt,
      });
    }
    expect(
      decodeDecision({
        itemId: "item-1",
        decision: "escalate",
        expectedFailedAt: failedAt,
        replaceItemId: "item-2",
      }).replaceItemId,
    ).toBe("item-2");
  });

  it("refuses unknown decisions and a missing failure stamp", () => {
    expect(() =>
      decodeDecision({ itemId: "item-1", decision: "delete", expectedFailedAt: failedAt }),
    ).toThrow();
    expect(() => decodeDecision({ itemId: "item-1", decision: "veto" })).toThrow();
  });

  it("round-trips a vetoed recovery and still reads one written before vetoes existed", () => {
    const base = {
      releaseId: "release-1",
      targetBranch: "main",
      deployThreadId: null,
      failedAt,
      manual: false,
    };
    expect(decodeRecovery(base)).toEqual(base);
    expect(decodeRecovery({ ...base, holdVetoedAt: failedAt }).holdVetoedAt).toBe(failedAt);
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
      { itemId: "item-1", message: "", attachments: [] },
      { itemId: "item-1", message: "x".repeat(VIBE_STEER_MESSAGE_MAX_LENGTH + 1) },
    ]) {
      expect(() => decodeSteerInput(invalid)).toThrow();
    }
  });

  it("validates optional image attachments on VibeItemSteerInput", () => {
    const validAttachment = {
      type: "image" as const,
      name: "mockup.png",
      mimeType: "image/png",
      sizeBytes: 128,
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
    };

    const withTextAndImage = decodeSteerInput({
      itemId: "item-1",
      message: "Match this spacing",
      attachments: [validAttachment],
    });
    expect(withTextAndImage.attachments).toHaveLength(1);
    expect(withTextAndImage.attachments?.[0]?.name).toBe("mockup.png");

    // Image-only steering is allowed when at least one attachment is provided.
    const imageOnly = decodeSteerInput({
      itemId: "item-1",
      message: "   ",
      attachments: [validAttachment],
    });
    expect(imageOnly.message).toBe("");
    expect(imageOnly.attachments).toHaveLength(1);

    // Enforces max attachment count, image MIME prefix, and byte limit.
    expect(() =>
      decodeSteerInput({
        itemId: "item-1",
        message: "Too many",
        attachments: Array.from({ length: VIBE_MAX_ITEM_ATTACHMENTS + 1 }, () => validAttachment),
      }),
    ).toThrow();
    expect(() =>
      decodeSteerInput({
        itemId: "item-1",
        message: "Bad mime",
        attachments: [{ ...validAttachment, mimeType: "application/pdf" }],
      }),
    ).toThrow();
    expect(() =>
      decodeSteerInput({
        itemId: "item-1",
        message: "Too large",
        attachments: [{ ...validAttachment, sizeBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1 }],
      }),
    ).toThrow();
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

describe("Vibe forward-compatible item status decoding", () => {
  const decodeStatus = Schema.decodeUnknownSync(VibeItemStatus);
  const encodeStatus = Schema.encodeSync(VibeItemStatus);
  const decodeKnownStatus = Schema.decodeUnknownSync(VibeKnownItemStatus);
  const decodeStreamItem = Schema.decodeUnknownSync(VibeBoardStreamItem);
  const decodeSnapshot = Schema.decodeUnknownSync(VibeBoardSnapshot);
  const decodeStall = Schema.decodeUnknownSync(VibeSchedulerStall);

  it("decodes every known status including waiting-merge and preserves unknown future statuses on the wire", () => {
    for (const status of VIBE_KNOWN_ITEM_STATUSES) {
      expect(decodeStatus(status)).toBe(status);
      expect(decodeKnownStatus(status)).toBe(status);
    }
    expect(VIBE_KNOWN_ITEM_STATUSES).toContain("waiting-merge");

    expect(decodeStatus("waiting-deploy")).toBe("waiting-deploy");
    expect(decodeStatus("  staging_approval  ")).toBe("staging_approval");
    expect(encodeStatus("waiting-deploy")).toBe("waiting-deploy");
    expect(() => decodeKnownStatus("waiting-deploy")).toThrow();
  });

  it("rejects empty, whitespace, non-string, control-character, and oversized statuses", () => {
    for (const invalid of [
      "",
      "   ",
      null,
      123,
      "bad\nstatus",
      "bad\tstatus",
      "x".repeat(VIBE_ITEM_STATUS_MAX_LENGTH + 1),
    ]) {
      expect(() => decodeStatus(invalid)).toThrow();
    }
  });

  it("decodes a full VibeBoardStreamItem snapshot containing items with unknown future statuses and extra fields", () => {
    const rawStreamItem = {
      kind: "snapshot",
      snapshot: {
        board: {
          projectId: "proj-acme",
          status: "running",
          maxConcurrentAgents: 2,
          targetGrade: "A",
          maxReviewRounds: 6,
          modelSelection: null,
          createdAt: "2026-12-10T00:00:00.000Z",
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
        items: [
          {
            itemId: "item-known",
            projectId: "proj-acme",
            title: "Known waiting-merge item",
            description: "",
            status: "waiting-merge",
            position: 1,
            workerThreadId: "vibe-item:item-known",
            workspaceKind: "worktree",
            branch: "vibe/known",
            baseBranch: "main",
            worktreePath: "/Users/me/wt-known",
            reviewRound: 0,
            reviewRoundLimit: 6,
            submittedSummary: null,
            attention: null,
            mergedCommit: null,
            createdAt: "2026-12-14T10:00:00.000Z",
            updatedAt: "2026-12-14T10:00:00.000Z",
            startedAt: "2026-12-14T10:01:00.000Z",
            completedAt: null,
          },
          {
            itemId: "item-future",
            projectId: "proj-acme",
            title: "Item from newer host",
            description: "Uses a future status not yet known to this client.",
            status: "waiting-deploy",
            futureWaitMetadata: { step: "canary" },
            position: 2,
            workerThreadId: "vibe-item:item-future",
            workspaceKind: "worktree",
            branch: "vibe/future",
            baseBranch: "main",
            worktreePath: "/Users/me/wt-future",
            reviewRound: 1,
            reviewRoundLimit: 6,
            submittedSummary: null,
            attention: null,
            mergedCommit: null,
            createdAt: "2026-12-14T10:05:00.000Z",
            updatedAt: "2026-12-14T10:06:00.000Z",
            startedAt: "2026-12-14T10:05:30.000Z",
            completedAt: null,
          },
        ],
        schedulerStall: {
          since: "2026-12-14T10:07:00.000Z",
          phase: "item",
          itemId: "item-future",
          itemStatus: "waiting-deploy",
        },
        notes: [],
        reviews: [],
        usesWorktrees: true,
      },
    };

    const decodedStream = decodeStreamItem(rawStreamItem);
    if (decodedStream.kind !== "snapshot") throw new Error("Expected a whole board.");
    expect(decodedStream.snapshot.items).toHaveLength(2);
    expect(decodedStream.snapshot.items[0]?.status).toBe("waiting-merge");
    expect(decodedStream.snapshot.items[1]?.status).toBe("waiting-deploy");
    expect(decodedStream.snapshot.schedulerStall?.itemStatus).toBe("waiting-deploy");

    const decodedSnap = decodeSnapshot(rawStreamItem.snapshot);
    expect(decodedSnap.items[1]?.status).toBe("waiting-deploy");
    expect(decodeStall(rawStreamItem.snapshot.schedulerStall).itemStatus).toBe("waiting-deploy");
  });

  it("decodes VibeReleasePreviewResult with an unrecognized future item status", () => {
    const preview = decodeVibeReleasePreviewResult({
      projectId: "proj-acme",
      usesWorktrees: true,
      baseBranch: "main",
      stagedItems: [
        {
          itemId: "item-future-preview",
          title: "Future staged item",
          status: "waiting-approval",
          itemType: null,
          priority: null,
          tags: [],
          branch: "vibe/future",
          baseBranch: "main",
          lowestGrade: "A",
          reviewSummary: null,
          releaseApprovedAt: null,
          commits: [],
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
          diff: "",
          diffTruncated: false,
          mergeStatus: "clean",
          conflictFiles: [],
          error: null,
        },
      ],
      shippingItems: [],
      overlappingFiles: [],
      totalFiles: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      recentReleases: [],
    });

    expect(preview.stagedItems[0]?.status).toBe("waiting-approval");
  });
});

describe("Vibe per-ticket role model overrides", () => {
  const decodeItem = Schema.decodeUnknownSync(VibeItem);
  const decodeCreateInput = Schema.decodeUnknownSync(VibeItemCreateInput);
  const decodeUpdateInput = Schema.decodeUnknownSync(VibeItemUpdateInput);

  it("decodes VibeItem with and without optional per-ticket role model overrides", () => {
    const baseItem = {
      itemId: "item-roles-1",
      projectId: "proj-acme",
      title: "Complex migration",
      description: "Needs stronger model.",
      status: "queued",
      position: 1,
      workerThreadId: null,
      workspaceKind: null,
      branch: null,
      baseBranch: null,
      worktreePath: null,
      reviewRound: 0,
      reviewRoundLimit: 6,
      submittedSummary: null,
      attention: null,
      mergedCommit: null,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
      startedAt: null,
      completedAt: null,
    };

    const legacy = decodeItem(baseItem);
    expect(legacy.builderModelSelection).toBeUndefined();
    expect(legacy.reviewerModelSelection).toBeUndefined();
    expect(legacy.advisorModelSelection).toBeUndefined();

    const withOverrides = decodeItem({
      ...baseItem,
      builderModelSelection: {
        instanceId: "claude_work",
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      },
      reviewerModelSelection: {
        instanceId: "codex",
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "xhigh" }],
      },
      advisorModelSelection: null,
    });
    expect(withOverrides.builderModelSelection).toEqual({
      instanceId: "claude_work",
      model: "claude-opus-4-6",
      options: [{ id: "effort", value: "high" }],
    });
    expect(withOverrides.reviewerModelSelection).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    });
    expect(withOverrides.advisorModelSelection).toBeNull();
  });

  it("decodes VibeItemCreateInput and VibeItemUpdateInput role overrides and null resets", () => {
    const created = decodeCreateInput({
      projectId: "proj-acme",
      title: "Triage cache",
      description: "Check invalidation",
      builderModelSelection: {
        instanceId: "codex",
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      advisorModelSelection: {
        instanceId: "claude",
        model: "claude-opus-4-6",
      },
    });
    expect(created.builderModelSelection?.instanceId).toBe("codex");
    expect(created.advisorModelSelection?.model).toBe("claude-opus-4-6");
    expect(created.reviewerModelSelection).toBeUndefined();

    const reset = decodeUpdateInput({
      itemId: "item-roles-1",
      builderModelSelection: null,
      reviewerModelSelection: null,
      advisorModelSelection: null,
    });
    expect(reset.builderModelSelection).toBeNull();
    expect(reset.reviewerModelSelection).toBeNull();
    expect(reset.advisorModelSelection).toBeNull();
  });
});

describe("board-level Vibe steering contracts", () => {
  it("recognizes vibe-steer thread prefixes as Vibe and read-only threads", () => {
    const steerThreadId = `${VIBE_STEER_THREAD_ID_PREFIX}proj-acme:abc123`;
    expect(isVibeSteerThreadId(steerThreadId)).toBe(true);
    expect(isVibeThreadId(steerThreadId)).toBe(true);
    expect(isVibeReadOnlyThreadId(steerThreadId)).toBe(true);
    expect(isVibeSteerThreadId("vibe-intake:proj-acme:abc123")).toBe(false);
    expect(isVibeSteerThreadId("thread-ordinary")).toBe(false);
  });

  it("validates VibeBoardSteerInput, VibeBoardSteerResult, and VibeBoardSteeringState", () => {
    const decodeInput = Schema.decodeUnknownSync(VibeBoardSteerInput);
    const decodeResult = Schema.decodeUnknownSync(VibeBoardSteerResult);
    const decodeState = Schema.decodeUnknownSync(VibeBoardSteeringState);
    const decodeSummary = Schema.decodeUnknownSync(VibeBoardSummary);

    const parsedInput = decodeInput({
      projectId: "proj-acme",
      prompt: "  Clean up outdated tickets  ",
    });
    expect(parsedInput.prompt).toBe("Clean up outdated tickets");

    const summaryWithoutRouting = decodeSummary({
      projectId: "proj-acme",
      status: "running",
      maxConcurrentAgents: 2,
      targetGrade: "A",
      counts: { queued: 3, scheduled: 1, working: 0, reviewing: 0, done: 0, needsYou: 0 },
      reviewsPassed: 0,
      reviewsFailed: 0,
      activeTitles: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(summaryWithoutRouting.counts.routing).toBeUndefined();

    const summaryWithRouting = decodeSummary({
      projectId: "proj-acme",
      status: "running",
      maxConcurrentAgents: 2,
      targetGrade: "A",
      counts: {
        queued: 3,
        scheduled: 1,
        routing: 2,
        working: 0,
        reviewing: 0,
        done: 0,
        needsYou: 0,
      },
      reviewsPassed: 0,
      reviewsFailed: 0,
      activeTitles: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(summaryWithRouting.counts.routing).toBe(2);
    expect(summaryWithRouting.counts.scheduled).toBe(1);
    expect(summaryWithRouting.counts.queued).toBe(3);
    expect(() => decodeInput({ projectId: "proj-acme", prompt: "   " })).toThrow();
    expect(() => decodeInput({ projectId: "proj-acme", prompt: "", attachments: [] })).toThrow();
    expect(() =>
      decodeInput({
        projectId: "proj-acme",
        prompt: "x".repeat(VIBE_STEER_MESSAGE_MAX_LENGTH + 1),
      }),
    ).toThrow();

    const validAttachment = {
      type: "image" as const,
      name: "board-bug.png",
      mimeType: "image/png",
      sizeBytes: 256,
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
    };
    const withAttachment = decodeInput({
      projectId: "proj-acme",
      prompt: "Triage the bug in this screenshot",
      attachments: [validAttachment],
    });
    expect(withAttachment.attachments).toHaveLength(1);

    const imageOnly = decodeInput({
      projectId: "proj-acme",
      prompt: "",
      attachments: [validAttachment],
    });
    expect(imageOnly.prompt).toBe("");
    expect(imageOnly.attachments).toHaveLength(1);

    expect(() =>
      decodeInput({
        projectId: "proj-acme",
        prompt: "Too many",
        attachments: Array.from({ length: VIBE_MAX_ITEM_ATTACHMENTS + 1 }, () => validAttachment),
      }),
    ).toThrow();
    expect(() =>
      decodeInput({
        projectId: "proj-acme",
        prompt: "Wrong mime",
        attachments: [{ ...validAttachment, mimeType: "text/plain" }],
      }),
    ).toThrow();
    expect(() =>
      decodeInput({
        projectId: "proj-acme",
        prompt: "Too big",
        attachments: [{ ...validAttachment, sizeBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1 }],
      }),
    ).toThrow();

    const steering = decodeState({
      active: true,
      threadId: `${VIBE_STEER_THREAD_ID_PREFIX}proj-acme:run1`,
      startedAt: "2026-12-15T10:00:00.000Z",
      promptSummary: "Clean up outdated tickets",
    });
    expect(steering.active).toBe(true);
    expect(steering.threadId).toBe(`${VIBE_STEER_THREAD_ID_PREFIX}proj-acme:run1`);

    const parsedResult = decodeResult({
      threadId: steering.threadId,
      steering,
    });
    expect(parsedResult.steering.active).toBe(true);

    const summary = decodeSummary({
      projectId: "proj-acme",
      status: "running",
      maxConcurrentAgents: 2,
      targetGrade: "A",
      counts: { queued: 1, working: 0, reviewing: 0, done: 0, needsYou: 0 },
      reviewsPassed: 0,
      reviewsFailed: 0,
      activeTitles: [],
      steering,
      updatedAt: "2026-12-15T10:00:00.000Z",
    });
    expect(summary.steering?.active).toBe(true);
    expect(summary.steering?.threadId).toBe(steering.threadId);
  });
});

describe("VibeReview reviewerThreadExists contract", () => {
  const decodeReview = Schema.decodeUnknownSync(VibeReview);
  const baseReview = {
    reviewId: "rev-1",
    itemId: "item-1",
    round: 1,
    reviewerThreadId: "vibe-review:item-1",
    status: "running" as const,
    targetGrade: "A+" as const,
    grades: [],
    summary: null,
    createdAt: "2026-12-15T10:00:00.000Z",
    completedAt: null,
  };

  it("preserves explicit reviewerThreadExists booleans and accepts legacy payloads omitting it", () => {
    expect(decodeReview(baseReview).reviewerThreadExists).toBeUndefined();
    expect(decodeReview({ ...baseReview, reviewerThreadExists: false }).reviewerThreadExists).toBe(
      false,
    );
    expect(decodeReview({ ...baseReview, reviewerThreadExists: true }).reviewerThreadExists).toBe(
      true,
    );
  });
});

describe("Vibe item schedule contracts", () => {
  const decodeSchedule = Schema.decodeUnknownSync(VibeItemSchedule);
  const decodeCreate = Schema.decodeUnknownSync(VibeItemCreateInput);
  const decodeUpdate = Schema.decodeUnknownSync(VibeItemUpdateInput);

  it("keeps the optional priority flag on every schedule kind", () => {
    const schedules = [
      { kind: "once", runAt: "2026-12-20T14:00:00.000Z" },
      { kind: "interval", everyMinutes: 60 },
      { kind: "daily", hour: 9, minute: 30, timezone: "UTC" },
      { kind: "weekly", weekdays: [1], hour: 8, minute: 0, timezone: "UTC" },
      { kind: "cron", expression: "0 9 * * 1-5", timezone: "UTC" },
    ];
    for (const schedule of schedules) {
      // Schedules saved before the flag existed have no such key, and stay that way.
      expect(decodeSchedule(schedule)).toEqual(schedule);
      expect(decodeSchedule({ ...schedule, priority: true })).toEqual({
        ...schedule,
        priority: true,
      });
      expect(() => decodeSchedule({ ...schedule, priority: "high" })).toThrow();
    }
  });

  it("decodes one-time, interval, daily, weekly, and cron schedules", () => {
    expect(decodeSchedule({ kind: "once", runAt: "2026-12-20T14:00:00.000Z" })).toEqual({
      kind: "once",
      runAt: "2026-12-20T14:00:00.000Z",
    });

    expect(
      decodeSchedule({
        kind: "interval",
        everyMinutes: 60,
        startAt: "2026-12-20T14:00:00.000Z",
        enabled: true,
      }),
    ).toEqual({
      kind: "interval",
      everyMinutes: 60,
      startAt: "2026-12-20T14:00:00.000Z",
      enabled: true,
    });

    expect(
      decodeSchedule({ kind: "daily", hour: 9, minute: 30, timezone: "America/New_York" }),
    ).toEqual({ kind: "daily", hour: 9, minute: 30, timezone: "America/New_York" });

    expect(
      decodeSchedule({
        kind: "weekly",
        weekdays: [1, 3, 5],
        hour: 8,
        minute: 0,
        timezone: "UTC",
        enabled: false,
      }),
    ).toEqual({
      kind: "weekly",
      weekdays: [1, 3, 5],
      hour: 8,
      minute: 0,
      timezone: "UTC",
      enabled: false,
    });

    expect(decodeSchedule({ kind: "cron", expression: "0 9 * * 1-5", timezone: "UTC" })).toEqual({
      kind: "cron",
      expression: "0 9 * * 1-5",
      timezone: "UTC",
    });
  });

  it("rejects out-of-range schedule fields and supports null clearing in update", () => {
    expect(() => decodeSchedule({ kind: "interval", everyMinutes: 0 })).toThrow();
    expect(() => decodeSchedule({ kind: "daily", hour: 24, minute: 0, timezone: "UTC" })).toThrow();
    expect(() =>
      decodeSchedule({ kind: "weekly", weekdays: [], hour: 9, minute: 0, timezone: "UTC" }),
    ).toThrow();

    const created = decodeCreate({
      projectId: "proj-acme",
      title: "Weekly audit",
      description: "Audit dependencies",
      schedule: { kind: "weekly", weekdays: [1], hour: 9, minute: 0, timezone: "UTC" },
    });
    expect(created.schedule?.kind).toBe("weekly");

    const cleared = decodeUpdate({ itemId: "item-1", schedule: null });
    expect(cleared.schedule).toBeNull();
  });
});

const decodeFastItem = Schema.decodeUnknownSync(VibeItem);
const encodeFastBoard = Schema.encodeSync(VibeBoard);
const decodeFastBoardUpdate = Schema.decodeUnknownSync(VibeBoardUpdateInput);
const decodeFastItemCreate = Schema.decodeUnknownSync(VibeItemCreateInput);
const decodeFastItemUpdate = Schema.decodeUnknownSync(VibeItemUpdateInput);
const decodeFastReview = Schema.decodeUnknownSync(VibeReview);

describe("Vibe fast (expedited) modes", () => {
  const baseBoard = {
    projectId: "proj-acme",
    status: "running",
    maxConcurrentAgents: 2,
    targetGrade: "A",
    maxReviewRounds: 6,
    modelSelection: null,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
  };
  const baseItem = {
    itemId: "item-fast-1",
    projectId: "proj-acme",
    title: "Rename a label",
    description: "Small copy change.",
    status: "queued",
    position: 1,
    workerThreadId: null,
    workspaceKind: null,
    branch: null,
    baseBranch: null,
    worktreePath: null,
    reviewRound: 0,
    reviewRoundLimit: 6,
    submittedSummary: null,
    attention: null,
    mergedCommit: null,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
  };

  it("defaults legacy boards to standard build, release and deploy", () => {
    const legacy = decodeVibeBoard(baseBoard);
    expect([legacy.fastMode, legacy.fastRelease, legacy.fastDeploy]).toEqual([false, false, false]);
    const fast = decodeVibeBoard({
      ...baseBoard,
      fastMode: true,
      fastRelease: true,
      fastDeploy: true,
    });
    expect([fast.fastMode, fast.fastRelease, fast.fastDeploy]).toEqual([true, true, true]);
    expect(decodeVibeBoard(encodeFastBoard(fast))).toEqual(fast);
  });

  it("keeps an item's override distinct from inheriting the board", () => {
    expect(decodeFastItem(baseItem).fastMode).toBeUndefined();
    expect(decodeFastItem({ ...baseItem, fastMode: null }).fastMode).toBeNull();
    expect(decodeFastItem({ ...baseItem, fastMode: true }).fastMode).toBe(true);
    expect(decodeFastItem({ ...baseItem, fastMode: false }).fastMode).toBe(false);
    expect(() => decodeFastItem({ ...baseItem, fastMode: "yes" })).toThrow();
  });

  it("carries priority resource allocation, and treats older items as without it", () => {
    expect(decodeFastItem(baseItem).priorityResourceAllocation).toBeUndefined();
    const item = decodeFastItem({ ...baseItem, priorityResourceAllocation: true });
    expect(item.priorityResourceAllocation).toBe(true);
    expect(() => decodeFastItem({ ...baseItem, priorityResourceAllocation: "yes" })).toThrow();
    const brief = { projectId: "proj-acme", title: "Rename a label", description: "" };
    expect(decodeFastItemCreate(brief).priorityResourceAllocation).toBeUndefined();
    expect(
      decodeFastItemCreate({ ...brief, priorityResourceAllocation: true })
        .priorityResourceAllocation,
    ).toBe(true);
    const update = { itemId: "item-fast-1", priorityResourceAllocation: false };
    expect(decodeFastItemUpdate(update).priorityResourceAllocation).toBe(false);
    expect(() => decodeFastItemUpdate({ ...update, priorityResourceAllocation: null })).toThrow();
  });

  it("accepts the settings on board and item inputs, with null resetting an item", () => {
    const board = decodeFastBoardUpdate({
      projectId: "proj-acme",
      fastMode: true,
      fastRelease: false,
      fastDeploy: true,
    });
    expect([board.fastMode, board.fastRelease, board.fastDeploy]).toEqual([true, false, true]);
    expect(() => decodeFastBoardUpdate({ projectId: "proj-acme", fastMode: null })).toThrow();
    const created = decodeFastItemCreate({
      projectId: "proj-acme",
      title: "Rename a label",
      description: "",
      fastMode: true,
    });
    expect(created.fastMode).toBe(true);
    const reset = decodeFastItemUpdate({
      itemId: "item-fast-1",
      fastMode: null,
    });
    expect(reset.fastMode).toBeNull();
  });

  it("carries the mode a review round started under", () => {
    const review = {
      reviewId: "review-1",
      itemId: "item-fast-1",
      round: 1,
      reviewerThreadId: "thread-review-1",
      status: "running",
      targetGrade: "A",
      grades: [],
      summary: null,
      createdAt: "2026-12-15T00:00:00.000Z",
      completedAt: null,
    };
    expect(decodeFastReview(review).fastMode).toBeUndefined();
    expect(decodeFastReview({ ...review, fastMode: true }).fastMode).toBe(true);
  });

  it("defaults legacy release previews to standard release and deploy", () => {
    const preview = decodeVibeReleasePreviewResult({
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
    });
    expect([preview.fastRelease, preview.fastDeploy]).toEqual([false, false]);
  });

  it("decodes legacy VibeItem and VibeNote and round-trips worker telemetry and interrupt rollups", () => {
    const decodeItem = Schema.decodeUnknownSync(VibeItem);
    const decodeNote = Schema.decodeUnknownSync(VibeNote);
    const legacyNote = decodeNote({
      noteId: "note-legacy",
      itemId: "item-1",
      kind: "system",
      text: "Builder session interrupted.",
      createdAt: "2026-12-18T00:00:00.000Z",
    });
    expect(legacyNote.repeatCount).toBeUndefined();
    expect(legacyNote.recentTimestamps).toBeUndefined();

    const rolledNote = decodeNote({
      noteId: "note-rolled",
      itemId: "item-1",
      kind: "system",
      text: "Builder session interrupted. (3 times)",
      createdAt: "2026-12-18T00:03:00.000Z",
      repeatCount: 3,
      firstCreatedAt: "2026-12-18T00:01:00.000Z",
      lastOccurredAt: "2026-12-18T00:03:00.000Z",
      recentTimestamps: [
        "2026-12-18T00:01:00.000Z",
        "2026-12-18T00:02:00.000Z",
        "2026-12-18T00:03:00.000Z",
      ],
    });
    expect(rolledNote.repeatCount).toBe(3);
    expect(rolledNote.recentTimestamps?.length).toBe(3);

    const legacyItem = decodeItem({
      itemId: "item-1",
      projectId: "proj-1",
      title: "Legacy",
      description: "",
      status: "working",
      position: 0,
      workerThreadId: null,
      advisorThreadId: null,
      workspaceKind: "worktree",
      branch: null,
      baseBranch: null,
      worktreePath: null,
      reviewRound: 0,
      reviewRoundLimit: 3,
      activeReviewId: null,
      latestReview: null,
      submittedSummary: null,
      submittedAt: null,
      attention: null,
      mergedCommit: null,
      releaseThreadId: null,
      releaseDecision: null,
      releaseSummary: null,
      releaseVersion: null,
      mergePriority: false,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      startedAt: null,
      completedAt: null,
    });
    expect(legacyItem.workerActivityState).toBeUndefined();
    expect(legacyItem.consecutiveInterruptCount).toBeUndefined();

    const activeItem = decodeItem({
      ...legacyItem,
      workerActivityState: "stalled",
      lastWorkerActivityAt: "2026-12-18T00:03:00.000Z",
      consecutiveInterruptCount: 3,
    });
    expect(activeItem.workerActivityState).toBe("stalled");
    expect(activeItem.consecutiveInterruptCount).toBe(3);
  });

  it("decodes legacy VibeDeployRecovery and round-trips carried-release provenance", () => {
    const decodeRecovery = Schema.decodeUnknownSync(VibeDeployRecovery);
    const legacy = decodeRecovery({
      releaseId: "rel-legacy",
      targetBranch: "main",
      deployThreadId: null,
      failedAt: "2026-12-18T00:00:00.000Z",
      manual: false,
    });
    expect(legacy.carriedReleases).toBeUndefined();
    expect(legacy.earliestUncertifiedRelease).toBeUndefined();
    expect(legacy.earliestFailedRelease).toBeUndefined();

    const withProvenance = decodeRecovery({
      releaseId: "rel-3",
      targetBranch: "main",
      deployThreadId: null,
      failedAt: "2026-12-18T00:05:00.000Z",
      reason: "build failed",
      manual: false,
      carriedReleases: [
        {
          releaseId: "rel-1",
          label: "v1.0.20",
          releaseVersion: "v1.0.20",
          landedCommits: ["aaaa1111bbbb2222cccc3333dddd4444eeee5555"],
        },
        {
          releaseId: "rel-2",
          label: "v1.0.21",
        },
      ],
      earliestUncertifiedRelease: { releaseId: "rel-1", label: "v1.0.20" },
      earliestFailedRelease: { releaseId: "rel-1", label: "v1.0.20" },
    });
    expect(withProvenance.carriedReleases?.length).toBe(2);
    expect(withProvenance.earliestUncertifiedRelease?.label).toBe("v1.0.20");
    expect(withProvenance.earliestFailedRelease?.label).toBe("v1.0.20");
  });

  it("decodes legacy VibeDeployRecovery and round-trips linked chain fields", () => {
    const decodeRecovery = Schema.decodeUnknownSync(VibeDeployRecovery);
    const legacy = decodeRecovery({
      releaseId: "rel-legacy",
      targetBranch: "main",
      deployThreadId: null,
      failedAt: "2026-12-18T00:00:00.000Z",
      manual: false,
    });
    expect(legacy.linkedReleaseIds).toBeUndefined();
    expect(legacy.supersededRecoveryItemIds).toBeUndefined();

    const linked = decodeRecovery({
      releaseId: "rel-2",
      targetBranch: "main",
      deployThreadId: null,
      failedAt: "2026-12-18T00:05:00.000Z",
      manual: false,
      linkedReleaseIds: ["rel-1", "rel-2"],
      supersededRecoveryItemIds: ["item-dup-1"],
    });
    expect(linked.linkedReleaseIds).toEqual(["rel-1", "rel-2"]);
    expect(linked.supersededRecoveryItemIds).toEqual(["item-dup-1"]);
  });

  it("decodes board snoozes from servers with and without them", () => {
    const decodeSummary = Schema.decodeUnknownSync(VibeBoardSummary);
    const decodeUpdate = Schema.decodeUnknownSync(VibeBoardUpdateInput);
    const summary = {
      projectId: "proj-acme",
      status: "running",
      maxConcurrentAgents: 2,
      targetGrade: "A",
      counts: { queued: 0, working: 0, reviewing: 0, done: 0, needsYou: 0 },
      reviewsPassed: 0,
      reviewsFailed: 0,
      activeTitles: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const snoozedUntil = "2026-01-02T09:00:00.000Z";
    expect(decodeSummary(summary)).not.toHaveProperty("snoozedUntil");
    expect(decodeSummary({ ...summary, snoozedUntil: null }).snoozedUntil).toBeNull();
    expect(decodeSummary({ ...summary, snoozedUntil }).snoozedUntil).toBe(snoozedUntil);

    expect(decodeUpdate({ projectId: "proj-acme", snoozedUntil }).snoozedUntil).toBe(snoozedUntil);
    expect(decodeUpdate({ projectId: "proj-acme", snoozedUntil: null }).snoozedUntil).toBeNull();
    expect(decodeUpdate({ projectId: "proj-acme" })).not.toHaveProperty("snoozedUntil");
  });

  it("decodes when Auto-dequeue comes back, and boards and updates without it", () => {
    const decodeUpdate = Schema.decodeUnknownSync(VibeBoardUpdateInput);
    const decodeBoard = Schema.decodeUnknownSync(VibeBoard);
    const board = {
      projectId: "proj-acme",
      status: "running",
      maxConcurrentAgents: 2,
      targetGrade: "A",
      maxReviewRounds: 6,
      modelSelection: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const autoDequeueResumesAt = "2026-01-02T09:00:00.000Z";
    expect(decodeBoard(board)).not.toHaveProperty("autoDequeueResumesAt");
    expect(decodeBoard({ ...board, autoDequeueResumesAt: null }).autoDequeueResumesAt).toBeNull();
    expect(decodeBoard({ ...board, autoDequeueResumesAt }).autoDequeueResumesAt).toBe(
      autoDequeueResumesAt,
    );

    expect(
      decodeUpdate({ projectId: "proj-acme", autoDequeueResumesAt }).autoDequeueResumesAt,
    ).toBe(autoDequeueResumesAt);
    expect(
      decodeUpdate({ projectId: "proj-acme", autoDequeueResumesAt: null }).autoDequeueResumesAt,
    ).toBeNull();
    expect(decodeUpdate({ projectId: "proj-acme" })).not.toHaveProperty("autoDequeueResumesAt");
  });

  it("decodes device resource presets, spaced custom names like Unity Editor, and item requiredResources", () => {
    const decodeUpdateBoard = Schema.decodeUnknownSync(VibeBoardUpdateInput);
    const decodeCreateItem = Schema.decodeUnknownSync(VibeItemCreateInput);
    const decodeUpdateItem = Schema.decodeUnknownSync(VibeItemUpdateInput);

    const updated = decodeUpdateBoard({
      projectId: "proj-acme",
      hostResources: [
        { name: "CPU", capacity: 2, kind: "preset", presetId: "cpu" },
        { name: "Unity Editor", capacity: 1, kind: "custom", presetId: null },
      ],
    });
    expect(updated.hostResources).toHaveLength(2);
    expect(updated.hostResources?.[1]?.name).toBe("Unity Editor");

    const heavyCreate = decodeCreateItem({
      projectId: "proj-acme",
      title: "Bake lighting",
      description: "Needs Unity Editor",
      requiredResources: ["Unity Editor", "CPU"],
    });
    expect(heavyCreate.requiredResources).toEqual(["Unity Editor", "CPU"]);

    const routineCreate = decodeCreateItem({
      projectId: "proj-acme",
      title: "Fix typo",
      description: "Routine text edit",
    });
    expect(routineCreate.requiredResources).toBeUndefined();

    const cleared = decodeUpdateItem({
      itemId: "item-1",
      requiredResources: [],
    });
    expect(cleared.requiredResources).toEqual([]);
  });

  it("validates percentage vs count host resource modes, 90% percentage cap, structured estimates, and legacy string fallback", () => {
    const decodeUpdateBoard = Schema.decodeUnknownSync(VibeBoardUpdateInput);
    const decodeCreateItem = Schema.decodeUnknownSync(VibeItemCreateInput);

    // Percentage mode accepts up to 90%, rejects 91% and 0%.
    const pctBoard = decodeUpdateBoard({
      projectId: "proj-acme",
      hostResources: [
        { name: "CPU", mode: "percentage", capacity: 90, kind: "preset", presetId: "cpu" },
        { name: "GPU", mode: "percentage", capacity: 90, kind: "preset", presetId: "gpu" },
        { name: "Unity Editor", mode: "count", capacity: 2, kind: "custom", presetId: null },
      ],
    });
    expect(pctBoard.hostResources?.[0]?.mode).toBe("percentage");
    expect(pctBoard.hostResources?.[0]?.capacity).toBe(90);
    expect(pctBoard.hostResources?.[2]?.mode).toBe("count");

    expect(() =>
      decodeUpdateBoard({
        projectId: "proj-acme",
        hostResources: [{ name: "GPU", mode: "percentage", capacity: 91 }],
      }),
    ).toThrow();
    expect(() =>
      decodeUpdateBoard({
        projectId: "proj-acme",
        hostResources: [{ name: "GPU", mode: "percentage", capacity: 0 }],
      }),
    ).toThrow();
    expect(() =>
      decodeUpdateBoard({
        projectId: "proj-acme",
        hostResources: [{ name: "Unity Editor", mode: "count", capacity: 33 }],
      }),
    ).toThrow();

    // Structured estimates validate positive integers and percent <= 90%.
    const structured = decodeCreateItem({
      projectId: "proj-acme",
      title: "Render pass",
      description: "Uses GPU + Unity",
      requiredResources: [
        { resource: "GPU", amount: 50, unit: "percent" },
        { resource: "Unity Editor", amount: 1, unit: "count" },
      ],
    });
    expect(structured.requiredResources).toHaveLength(2);

    // Reject 0, negative, >90% percentage, and non-integer estimates.
    for (const bad of [
      { resource: "GPU", amount: 0, unit: "percent" },
      { resource: "GPU", amount: -10, unit: "percent" },
      { resource: "GPU", amount: 91, unit: "percent" },
      { resource: "GPU", amount: 12.5, unit: "percent" },
      { resource: "Unity Editor", amount: 0, unit: "count" },
    ]) {
      expect(() =>
        decodeCreateItem({
          projectId: "proj-acme",
          title: "Bad estimate",
          description: "",
          requiredResources: [bad],
        }),
      ).toThrow();
    }
  });
});

describe("Vibe merges held on purpose", () => {
  const at = "2026-12-24T00:00:00.000Z";
  const held = (mergeAfter: unknown, attention: unknown = null) => ({
    itemId: "item-1",
    projectId: "project-acme",
    title: "Show the new field",
    description: "",
    status: "ready-to-release",
    position: 1,
    workerThreadId: null,
    workspaceKind: "worktree",
    branch: "vibe/show-the-new-field",
    baseBranch: "main",
    worktreePath: null,
    reviewRound: 1,
    reviewRoundLimit: 6,
    submittedSummary: null,
    attention,
    mergedCommit: null,
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    completedAt: null,
    mergeAfter,
  });

  it("reads each kind of hold in full", () => {
    for (const condition of [
      {
        kind: "items",
        targets: [{ itemId: "item-2", title: "Add shared schema", state: "waiting" }],
      },
      { kind: "time", at },
      { kind: "release" },
      {
        kind: "contained",
        target: { itemId: "item-2", title: "Add shared schema", state: "waiting" },
      },
      {
        kind: "contained",
        target: { itemId: "item-2", title: "Add shared schema", state: "landed" },
        landed: { commit: "a".repeat(40), branch: "main" },
        checkFailed: { at, attempts: 2 },
      },
    ]) {
      const mergeAfter = {
        condition,
        reason: "needs the new field",
        mergeWhenMet: true,
        setBy: { kind: "chat", threadId: "chat-1", title: null },
        setAt: at,
      };
      expect(decodeVibeItem(held(mergeAfter)).mergeAfter).toEqual(mergeAfter);
    }
  });

  it("still loads a ticket whose hold or stop a newer computer describes in a new way", () => {
    const item = decodeVibeItem(
      held(
        { condition: { kind: "season", season: "spring" }, mergeWhenMet: false, setAt: at },
        {
          kind: "merge-blocked",
          message: "Stopped.",
          at,
          stoppedBy: { kind: "schedule", name: "Nightly" },
        },
      ),
    );
    expect(item.mergeAfter?.condition).toEqual({ kind: "season" });
    expect(item.attention?.stoppedBy).toEqual({ kind: "schedule" });
    // A known kind that is damaged is refused, not taken for a new one.
    expect(() =>
      decodeVibeItem(held({ condition: { kind: "time" }, mergeWhenMet: false, setAt: at })),
    ).toThrow();
  });
});

describe("Vibe item reset contracts", () => {
  const decodeResetPreview = Schema.decodeUnknownSync(VibeItemResetPreview);

  it("keeps unsavedWorkNote optional on reset previews for older servers", () => {
    const base = {
      refusal: null,
      uncommittedFiles: 2,
      unmergedCommits: 1,
      worktreeBytes: 4096,
      keepWorktree: false,
    };
    const older = decodeResetPreview(base);
    expect("unsavedWorkNote" in older).toBe(false);
    expect(decodeResetPreview({ ...base, unsavedWorkNote: null }).unsavedWorkNote).toBeNull();
    expect(
      decodeResetPreview({
        ...base,
        unsavedWorkNote:
          "Contains another Git repository (vendor), whose files and history will also be deleted.",
      }).unsavedWorkNote,
    ).toBe(
      "Contains another Git repository (vendor), whose files and history will also be deleted.",
    );
  });
});

describe("Vibe skipReview contracts", () => {
  const decodeCreate = Schema.decodeUnknownSync(VibeItemCreateInput);
  const decodeUpdate = Schema.decodeUnknownSync(VibeItemUpdateInput);
  const decodePreviewItem = Schema.decodeUnknownSync(VibeReleasePreviewItem);
  const at = "2026-12-27T08:00:00.000Z";

  it("omits skipReview when absent and preserves boolean values on items, inputs, and release preview items", () => {
    const baseItem = {
      itemId: "item-skip-1",
      projectId: "proj-acme",
      title: "Quick doc tweak",
      description: "",
      status: "queued" as const,
      position: 0,
      workerThreadId: null,
      advisorThreadId: null,
      workspaceKind: null,
      branch: null,
      baseBranch: null,
      worktreePath: null,
      reviewRound: 0,
      reviewRoundLimit: 4,
      submittedSummary: null,
      attention: null,
      mergedCommit: null,
      createdAt: at,
      updatedAt: at,
      startedAt: null,
      completedAt: null,
    };
    const decodedOff = decodeVibeItem(baseItem);
    expect("skipReview" in decodedOff).toBe(false);
    expect(decodeVibeItem({ ...baseItem, skipReview: true }).skipReview).toBe(true);
    expect(() => decodeVibeItem({ ...baseItem, skipReview: "yes" })).toThrow();

    expect(
      decodeCreate({ projectId: "proj-acme", title: "Docs", description: "", skipReview: true })
        .skipReview,
    ).toBe(true);
    expect(
      decodeCreate({ projectId: "proj-acme", title: "Docs", description: "" }).skipReview,
    ).toBeUndefined();
    expect(decodeUpdate({ itemId: "item-skip-1", skipReview: false }).skipReview).toBe(false);
    expect(() => decodeUpdate({ itemId: "item-skip-1", skipReview: null })).toThrow();

    const basePreview = {
      itemId: "item-skip-1",
      title: "Quick doc tweak",
      status: "ready-to-release" as const,
      itemType: null,
      priority: null,
      tags: [],
      branch: "vibe/quick-doc-tweak",
      baseBranch: "main",
      lowestGrade: null,
      reviewSummary: null,
      releaseApprovedAt: null,
      commits: [],
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      diff: "",
      diffTruncated: false,
      mergeStatus: "clean" as const,
      conflictFiles: [],
      error: null,
    };
    expect("skipReview" in decodePreviewItem(basePreview)).toBe(false);
    expect(decodePreviewItem({ ...basePreview, skipReview: true }).skipReview).toBe(true);
  });
});
