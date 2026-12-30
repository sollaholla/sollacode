import {
  NonNegativeInt,
  ProviderInstanceId,
  ThreadId,
  VIBE_DEFAULT_TAGS,
  VIBE_ITEM_PRIORITIES,
  VIBE_ITEM_TYPES,
  VIBE_MAX_ALLOWED_TAGS,
  VibeHostResourceName,
  VibeItemId,
  VibeMergeGroupId,
  VibeReleaseId,
  type ProjectId,
  type VibeActor,
  type VibeBlockerWaitCause,
  type VibeItem,
  type VibeItemWait,
  type VibeMergeAfter,
  type VibeReleaseHistoryEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  compareVibeAllocationRank,
  vibeAllocationOutranks,
  vibeAllocationRank,
  countVibeRunningItems,
  deriveVibeItemTags,
  vibeCheckLabel,
  buildLatestActiveDeployByScope,
  buildLatestDeployedByScope,
  canAcceptVibeItem,
  compareVibeReleaseOrder,
  describeVibeAcceptOutcome,
  describeVibeComputerWait,
  describeVibeBlockerWait,
  describeVibeFinishedWorktrees,
  describeVibeSpaceCameBack,
  describeVibeStuckWait,
  describeVibeUnmeasured,
  describeVibeWorktreeFreed,
  sumVibeWorktreeSpace,
  findNewerActiveDeploy,
  findNewerActiveDeployFromMap,
  findSupersedingDeployedRelease,
  findSupersedingDeployedReleaseFromMap,
  findVibeStuckWaits,
  formatVibeItemStatusLabel,
  formatVibeActor,
  formatVibeMergeAfterLabel,
  formatVibeMergeGroupLabel,
  formatVibeMergeStopped,
  formatVibeMergeWaitLabel,
  formatVibeWaitLabel,
  formatVibePriorityBlockerRefusal,
  formatVibeQueuedBehindBlocker,
  formatVibeReleaseDeployLabel,
  formatVibeStuckBadge,
  getVibeItemAcceptIneligibilityReason,
  hasUnacknowledgedDeployFailure,
  hasVibeDeployConfig,
  hasVibeReleaseEverDeployed,
  isKnownVibeItemStatus,
  isVibeItemAcceptHeld,
  isVibeItemInShippedArchive,
  isVibeMergeBlockedByLocalChanges,
  isVibeContained,
  vibeContainedInRefusal,
  isVibeContainedUnreviewedBroken,
  isVibeMergeCancelled,
  isVibeReleaseRetestPause,
  isVibeReleaseContentCompacted,
  isVibeReleaseDeployable,
  isVibeReleaseOpen,
  isVibeReleaseSupersededByDeploy,
  isVibeReviewAcceptable,
  isVibeReviewInvalidatedForAccept,
  resolveVibeManualDeployBannerState,
  resolveVibeRepairedDeployBannerState,
  isVibeTagAllowed,
  latestAcceptableVibeReview,
  lowestVibeGrade,
  normalizeVibeAllowedTags,
  normalizeVibeDeployWorkflowFiles,
  normalizeVibeHumanTags,
  normalizeVibePathForCompare,
  normalizeVibeReleaseBranch,
  resolveUsableVibeAllowedTags,
  resolveVibeAllowedTags,
  resolveVibeItemWorkflowChats,
  resolveVibePendingManualDeploy,
  resolveVibeReleaseItemChats,
  resolveVibeReleaseLegacyFallbackScope,
  resolveVibeThreadRole,
  formatVibeChatInactiveDetail,
  parseVibeChatInactiveDetail,
  vibeItemIdForThread,
  sameVibeWorkspacePath,
  validateVibeAgentTags,
  validateVibeDeployWorkflowPath,
  vibeActivationBlocker,
  VIBE_BOARD_HOLDING_STATUSES,
  vibeItemHoldsBoard,
  vibeItemHoldVetoedAt,
  vibeHoldStaleToken,
  vibeColumnForItem,
  vibeColumnForStatus,
  isVibeReviewerResourceWait,
  vibeHoldDecisionRefusal,
  vibeItemHoldStopped,
  vibeItemHoldVetoed,
  vibeGradeMeetsTarget,
  vibeItemHasLegacyTags,
  vibeItemHoldsAgentSlot,
  vibeItemReservesAgentCapacity,
  vibeItemTakesAgentSlot,
  vibeMergeParkedBehindHold,
  describeVibeBoardHold,
  vibeBoardBlockerKind,
  vibeCanActivate,
  vibeCanResume,
  vibeGoesFirst,
  vibeWaitsForStoppingChats,
  formatVibeHeldMergeWait,
  isVibeUsageLimitedAttention,
  vibeReleaseDeployScopeKey,
  vibeReviewPasses,
  resolveVibeFastMode,
  VIBE_COMPUTER_BUSY_PREFIX,
  VIBE_RELEASE_RETEST_PREFIX,
  isVibeComputerBusyPause,
  vibeItemCanRequeue,
  vibeItemCanReset,
  vibeUsagePauseCovers,
  vibeUsagePauseRole,
} from "./vibe.ts";

const graded = (...grades: Array<"A+" | "A" | "A-" | "B+" | "B" | "F">) =>
  grades.map((grade, index) => ({ discipline: `Discipline ${index}`, grade, findings: "" }));

describe("vibe grades", () => {
  it("treats the target and anything better as meeting it", () => {
    expect(vibeGradeMeetsTarget("A+", "A")).toBe(true);
    expect(vibeGradeMeetsTarget("A", "A")).toBe(true);
    expect(vibeGradeMeetsTarget("A-", "A")).toBe(false);
    expect(vibeGradeMeetsTarget("B", "B+")).toBe(false);
    expect(vibeGradeMeetsTarget("F", "F")).toBe(true);
  });

  it("passes a review only when every discipline meets the target", () => {
    expect(vibeReviewPasses(graded("A", "A+"), "A")).toBe(true);
    expect(vibeReviewPasses(graded("A", "A-"), "A")).toBe(false);
    expect(vibeReviewPasses(graded("B+", "A"), "B+")).toBe(true);
  });

  it("never passes a review with no grades", () => {
    expect(vibeReviewPasses([], "F")).toBe(false);
  });

  it("finds the worst grade", () => {
    expect(lowestVibeGrade(graded("A", "B", "A+"))).toBe("B");
    expect(lowestVibeGrade([])).toBeNull();
  });
});

describe("vibe columns", () => {
  it("shows merging in done and keeps needs-you separate", () => {
    expect(vibeColumnForStatus("merging")).toBe("done");
    expect(vibeColumnForStatus("reviewing")).toBe("in-review");
    expect(vibeColumnForStatus("needs-you")).toBe("needs-you");
    expect(vibeColumnForStatus("queued")).toBe("queue");
  });

  it("archives done worktree or merged-commit items as shipped", () => {
    expect(isVibeItemInShippedArchive({ status: "done", workspaceKind: "worktree" })).toBe(true);
    expect(
      isVibeItemInShippedArchive({
        status: "done",
        workspaceKind: "folder",
        mergedCommit: "abc1234",
      }),
    ).toBe(true);
    expect(
      isVibeItemInShippedArchive({ status: "done", workspaceKind: "folder", mergedCommit: null }),
    ).toBe(false);
    expect(isVibeItemInShippedArchive({ status: "done", workspaceKind: null })).toBe(false);
    expect(
      isVibeItemInShippedArchive({
        status: "merging",
        workspaceKind: "worktree",
        mergedCommit: "abc1234",
      }),
    ).toBe(false);
    expect(
      isVibeItemInShippedArchive({ status: "ready-to-release", workspaceKind: "worktree" }),
    ).toBe(false);
  });

  it("counts only active items against the agent limit", () => {
    expect(vibeItemHoldsAgentSlot("working")).toBe(true);
    expect(vibeItemHoldsAgentSlot("reviewing")).toBe(true);
    expect(vibeItemHoldsAgentSlot("merging")).toBe(true);
    expect(vibeItemHoldsAgentSlot("queued")).toBe(false);
    expect(vibeItemHoldsAgentSlot("needs-you")).toBe(false);
    expect(vibeItemReservesAgentCapacity({ status: "needs-you" })).toBe(true);
    expect(vibeItemHoldsAgentSlot("done")).toBe(false);
  });

  it("frees the slot of a merged recovery that only waits for its deploy", () => {
    const deployRecovery = {
      releaseId: VibeReleaseId.make("release-v2"),
      targetBranch: "main",
      deployThreadId: null,
      failedAt: "2026-12-14T10:00:00.000Z",
      reason: "The build broke.",
      manual: true,
    };
    const waiting = { status: "needs-you" as const, mergedCommit: "abc1234", deployRecovery };
    expect(vibeItemReservesAgentCapacity(waiting)).toBe(false);
    // An unmerged recovery still has work left, and a new repair takes a slot again.
    expect(vibeItemReservesAgentCapacity({ ...waiting, mergedCommit: null })).toBe(true);
    expect(vibeItemReservesAgentCapacity({ ...waiting, status: "working" })).toBe(true);
  });

  it("frees the slot of a worktree item that only waits for a busy computer", () => {
    const waiting = {
      status: "needs-you" as const,
      workspaceKind: "worktree" as const,
      attention: {
        kind: "scheduler-timeout" as const,
        message: `${VIBE_COMPUTER_BUSY_PREFIX} to check this item's verification receipts.`,
        at: "2026-12-22T10:00:00.000Z",
      },
    };
    expect(isVibeComputerBusyPause(waiting)).toBe(true);
    expect(vibeItemReservesAgentCapacity(waiting)).toBe(false);
    // Other work in the same folder would change what the review covers.
    expect(vibeItemReservesAgentCapacity({ ...waiting, workspaceKind: "folder" })).toBe(true);
    // An older step timeout, a real merge block and running work are not this pause.
    for (const attention of [
      { ...waiting.attention, message: "The step did not finish within 12 minutes." },
      { ...waiting.attention, kind: "merge-blocked" as const },
    ]) {
      expect(isVibeComputerBusyPause({ ...waiting, attention })).toBe(false);
      expect(vibeItemReservesAgentCapacity({ ...waiting, attention })).toBe(true);
    }
    expect(isVibeComputerBusyPause({ ...waiting, status: "merging" })).toBe(false);
  });

  it("frees the slot of a worktree item while it waits for the computer in its lane", () => {
    const since = "2026-12-22T10:00:00.000Z";
    for (const status of ["working", "reviewing", "merging"] as const) {
      const waiting = { status, workspaceKind: "worktree" as const, computerWait: { since } };
      expect(vibeItemReservesAgentCapacity(waiting)).toBe(false);
      // One of its chats still runs, so it keeps the slot until that ends.
      expect(
        vibeItemReservesAgentCapacity({ ...waiting, computerWait: { since, agentRunning: true } }),
      ).toBe(true);
      // Other work in the same folder would change what the check covers.
      expect(vibeItemReservesAgentCapacity({ ...waiting, workspaceKind: "folder" })).toBe(true);
      expect(vibeItemReservesAgentCapacity({ status, workspaceKind: "worktree" })).toBe(true);
    }
  });

  it("says that a waiting item carries on by itself, and for how long it has waited", () => {
    const since = "2026-12-22T10:00:00.000Z";
    const after = (minutes: number) =>
      describeVibeComputerWait({ since }, Date.parse(since) + minutes * 60_000);
    expect(after(12)).toBe(
      "Waiting for this computer to have time to check the work. It will carry on by itself. Waiting 12 min.",
    );
    for (const [minutes, waited] of [
      [0.5, "less than a minute"],
      [-5, "less than a minute"],
      [60, "1 h"],
      [185, "3 h 5 min"],
      [24 * 60, "1 d"],
      [50 * 60 + 7, "2 d 2 h"],
    ] as const) {
      expect(after(minutes)).toContain(` Waiting ${waited}.`);
    }
    expect(after(12)).not.toMatch(/retry|close|heavy|too busy/iu);
  });

  it("gives the slots of merges parked behind another item's hold back to the board", () => {
    const blockerId = VibeItemId.make("blocker");
    const merging = {
      itemId: VibeItemId.make("parked"),
      status: "merging" as const,
      workspaceKind: "worktree" as const,
      attention: null,
    };
    expect(vibeMergeParkedBehindHold(merging, blockerId)).toBe(true);
    expect(vibeItemTakesAgentSlot(merging, blockerId)).toBe(false);
    // No hold, the blocker's own merge, and folder merges (never gated) keep their slot.
    expect(vibeItemTakesAgentSlot(merging, null)).toBe(true);
    expect(vibeItemTakesAgentSlot({ ...merging, itemId: blockerId }, blockerId)).toBe(true);
    expect(vibeItemTakesAgentSlot({ ...merging, workspaceKind: "folder" }, blockerId)).toBe(true);
    // Running work behind the hold still holds its slot.
    expect(vibeItemTakesAgentSlot({ ...merging, status: "working" }, blockerId)).toBe(true);
    expect(vibeItemTakesAgentSlot({ ...merging, status: "queued" }, blockerId)).toBe(false);
    // An audit that was already running is a running agent until it ends.
    const auditing = { ...merging, releaseAuditRunning: true };
    expect(vibeMergeParkedBehindHold(auditing, blockerId)).toBe(false);
    expect(vibeItemTakesAgentSlot(auditing, blockerId)).toBe(true);
    expect(countVibeRunningItems([merging, auditing], blockerId)).toBe(1);
  });

  it("says what a board's blocker is doing and what the owner must do when it cannot move", () => {
    const at = "2026-06-01T12:00:00.000Z";
    const mergeResolution = {
      source: "release-kickback" as const,
      targetBranch: "main",
      conflictFiles: [],
      reviewedCommit: null,
      detail: null,
      since: at,
    };
    const deployRecovery = {
      releaseId: VibeReleaseId.make("release-1"),
      targetBranch: "main",
      deployThreadId: null,
      failedAt: at,
      manual: false,
    };
    const hold = (
      blocker: Omit<Parameters<typeof describeVibeBoardHold>[0]["blocker"], "itemId">,
      options: Partial<Parameters<typeof describeVibeBoardHold>[0]> = {},
    ) =>
      describeVibeBoardHold({
        blocker: { ...blocker, itemId: VibeItemId.make("blocker") },
        boardStatus: "running",
        items: [],
        ...options,
      });
    const queued = { status: "queued" as const, mergeResolution };
    expect(hold(queued)).toBe(
      "It starts next. If every agent slot is busy, Vibe pauses a running ticket for it. Other board work waits until it lands.",
    );
    expect(hold({ status: "queued", mergeResolution: null, deployRecovery })).toBe(
      "It starts next. If every agent slot is busy, Vibe pauses a running ticket for it. New starts and merges wait until it finishes.",
    );
    expect(hold(queued, { boardStatus: "paused" })).toBe(
      "The board is paused. Resume it to start the blocker.",
    );
    // A blocker explicitly stopped by the owner stays parked in Queue until started/escalated or decided.
    expect(
      hold({ status: "queued", mergeResolution: { ...mergeResolution, holdStoppedAt: at } }),
    ).toBe(
      "You stopped it and returned it to Queue. Start or escalate it to resume, or decide on the hold.",
    );
    expect(
      hold(
        { status: "queued", mergeResolution: { ...mergeResolution, holdStoppedAt: at } },
        { boardStatus: "paused" },
      ),
    ).toBe(
      "The board is paused and you stopped the blocker. Resume the board and start it to continue, or decide on the hold.",
    );
    expect(
      hold({
        status: "queued",
        mergeResolution: null,
        deployRecovery: { ...deployRecovery, holdStoppedAt: at },
      }),
    ).toBe(
      "You stopped it and returned it to Queue. Start or escalate it to resume, or decide on the hold. New starts and merges wait until it finishes.",
    );
    expect(
      vibeItemHoldStopped({ mergeResolution: { ...mergeResolution, holdStoppedAt: at } }),
    ).toBe(true);
    expect(vibeItemHoldStopped({ deployRecovery: { ...deployRecovery, holdStoppedAt: at } })).toBe(
      true,
    );
    expect(vibeItemHoldStopped({ mergeResolution, deployRecovery })).toBe(false);
    const usagePause = {
      itemId: VibeItemId.make("usage-paused"),
      status: "needs-you" as const,
      attention: { kind: "usage-limit" as const, message: "Builder paused on a usage limit.", at },
    };
    // Another ticket's pause only matters when the scheduler says it needs that account too.
    expect(hold(queued, { items: [usagePause] })).toBe(hold(queued));
    expect(hold({ ...queued, status: "working" })).toBe(
      "It is running now. Other board work waits until it lands.",
    );
    expect(
      hold({ ...queued, status: "merging", computerWait: { since: "2026-06-01T12:00:00.000Z" } }),
    ).toBe(
      "Waiting for this computer to have time to check the work. It will carry on by itself. Other board work waits until it lands.",
    );
    expect(hold({ ...queued, status: "waiting-resource" })).toBe(
      "Waiting for a device resource. It is next in line. Other board work waits until it lands.",
    );
    expect(hold({ ...queued, status: "needs-you" })).toBe(
      "It stopped before landing and still holds the board. Open it to retry, or decide on the hold.",
    );
    expect(hold({ status: "needs-you", mergeResolution: null, deployRecovery })).toBe(
      "It stopped and needs you. Open it to see why and retry, or decide on the hold. New starts and merges wait until it finishes.",
    );
    // Recoveries that cannot be retried or escalated say what does work.
    expect(
      hold({ status: "needs-you", deployRecovery: { ...deployRecovery, capacityHold: true } }),
    ).toBe(
      "It has no recovery to run. Investigate the failures in Merge History, then Cancel blocker to leave them open, or Abandon deploy & delete. New starts and merges wait until you do.",
    );
    expect(
      hold({ status: "queued", deployRecovery: { ...deployRecovery, targetBranch: null } }),
    ).toBe(
      "Merge History has no Git target for this deploy, so Vibe cannot run the recovery. Resolve the deploy directly, then Cancel blocker or Veto hold. New starts and merges wait until you do.",
    );
    expect(formatVibeHeldMergeWait({ title: "Fix auth race", status: "needs-you" })).toBe(
      'waiting for priority item "Fix auth race", which stopped and needs you. Open it to retry, or decide on its hold',
    );
    expect(formatVibeHeldMergeWait({ title: "Fix auth race", status: "queued" })).toBe(
      'waiting for priority item "Fix auth race" to finish first',
    );
    expect(isVibeUsageLimitedAttention(usagePause.attention)).toBe(true);
    expect(isVibeUsageLimitedAttention(null)).toBe(false);
  });

  describe("waits that nothing on the board will end", () => {
    const at = "2026-06-01T12:00:00.000Z";
    const nowMs = Date.parse(at);
    const item = (id: string, status: VibeItem["status"], fields: Partial<VibeItem> = {}) =>
      ({
        itemId: VibeItemId.make(id),
        title: `Ticket ${id}`,
        status,
        attention: null,
        mergePriority: false,
        workspaceKind: "worktree",
        startedAt: at,
        workerThreadId: null,
        ...fields,
      }) as VibeItem;
    const waitingOn = (target: string, state: "waiting" | "ready" = "waiting") => ({
      mergeWait: {
        targetItemId: VibeItemId.make(target),
        targetItemTitle: `Ticket ${target}`,
        reason: null,
        state,
        resolution: state === "ready" ? ("merged" as const) : null,
        requestedAt: at,
        readyAt: null,
      },
    });
    const mergeResolution = {
      source: "release-kickback" as const,
      targetBranch: "main",
      conflictFiles: [],
      reviewedCommit: null,
      detail: null,
      since: at,
    };
    const deployRecovery = {
      releaseId: VibeReleaseId.make("release-1"),
      targetBranch: "main",
      deployThreadId: null,
      failedAt: at,
      manual: false,
    };
    const usagePaused = item("U", "needs-you", {
      attention: { kind: "usage-limit", message: "Builder paused on a usage limit.", at },
    });
    const neverStarted = { startedAt: null, workerThreadId: null };
    const schedule = (enabled: boolean) =>
      ({ kind: "once", runAt: "2026-06-02T12:00:00.000Z", enabled }) as const;
    type Board = Partial<
      Pick<Parameters<typeof findVibeStuckWaits>[0], "autoDequeue" | "boardStatus" | "blockerWait">
    >;
    /** Ticket A's result, as `root reason action`, or `null` when it moves on by itself. */
    const stuckOn = (items: ReadonlyArray<VibeItem>, board: Board = {}) => {
      const stuck = findVibeStuckWaits({
        items,
        boardStatus: "running",
        autoDequeue: false,
        nowMs,
        ...board,
      }).get(VibeItemId.make("A"));
      return stuck ? `${stuck.itemId} ${stuck.reason} ${stuck.action}` : null;
    };
    const waiter = item("A", "waiting-merge", waitingOn("B"));
    const auto = { autoDequeue: true };
    const blocker = item("C", "queued", { mergePriority: true, mergeResolution });

    it.each<[string, VibeItem, Board, string | null]>([
      ["queued on Manual", item("B", "queued"), {}, "B needs-start start"],
      ["queued on Auto", item("B", "queued"), auto, null],
      ["running", item("B", "working"), {}, null],
      ["merging", item("B", "merging"), {}, null],
      ["done", item("B", "done"), {}, null],
      ["stopped", item("B", "needs-you"), auto, "B needs-you open"],
      [
        "cancelled",
        item("B", "needs-you", {
          attention: { kind: "reviewer-edit-cancelled", message: "Cancelled.", at },
        }),
        {},
        null,
      ],
      [
        "merged and waiting for its deploy",
        item("B", "needs-you", { mergedCommit: "abc1234", deployRecovery }),
        {},
        null,
      ],
      ["passed, not approved", item("B", "ready-to-release"), auto, "B release-approval open"],
      ["passed, approved", item("B", "ready-to-release", { releaseApprovedAt: at }), auto, null],
      [
        "a capacity hold",
        item("B", "queued", { deployRecovery: { ...deployRecovery, capacityHold: true } }),
        auto,
        "B hold-decision open",
      ],
      [
        "a recovery without a branch",
        item("B", "queued", { deployRecovery: { ...deployRecovery, targetBranch: null } }),
        auto,
        "B hold-decision open",
      ],
      [
        "a vetoed hold",
        item("B", "queued", { mergeResolution: { ...mergeResolution, holdVetoedAt: at } }),
        {},
        "B hold-vetoed open",
      ],
      [
        "queued on a paused board",
        item("B", "queued"),
        { boardStatus: "paused" },
        "B board-paused open",
      ],
      [
        "started and waiting for disk space",
        item("B", "queued", { spaceWait: { kind: "space", message: "Low disk." } as never }),
        {},
        null,
      ],
      [
        "schedule paused, on Auto",
        item("B", "queued", { ...neverStarted, schedule: schedule(false) }),
        auto,
        "B schedule-paused start",
      ],
      [
        "schedule paused after it started, on Auto",
        item("B", "queued", { schedule: schedule(false) }),
        auto,
        null,
      ],
      [
        "scheduled for later, on Auto",
        item("B", "queued", {
          ...neverStarted,
          schedule: schedule(true),
          nextRunAt: "2026-06-02T12:00:00.000Z",
        }),
        auto,
        null,
      ],
    ])("follows a merge wait to a ticket that is %s", (_name, target, board, expected) => {
      expect(stuckOn([waiter, target], board)).toBe(expected);
    });

    it("names a stuck blocker for everything its hold keeps waiting, while runnable queued blockers start on Manual too", () => {
      const parked = item("B", "merging");
      // A runnable queued blocker starts automatically on both Manual and Auto boards.
      expect(stuckOn([waiter, parked, blocker])).toBeNull();
      expect(stuckOn([waiter, parked, blocker], auto)).toBeNull();
      expect(stuckOn([waiter, item("B", "queued"), blocker])).toBeNull();
      expect(stuckOn([item("A", "merging"), blocker])).toBeNull();
      expect(stuckOn([item("A", "waiting-resource"), blocker])).toBeNull();
      expect(stuckOn([item("A", "waiting-merge", waitingOn("B", "ready")), blocker])).toBeNull();
      // A runnable queued blocker on Manual still reports paused boards, usage limits, and non-runnable/stopped holds.
      expect(stuckOn([waiter, parked, blocker], { boardStatus: "paused" })).toBe(
        "C board-paused open",
      );
      // Another ticket's usage pause stops it only when it needs that same account.
      expect(stuckOn([waiter, parked, blocker, usagePaused])).toBeNull();
      expect(
        stuckOn([waiter, parked, blocker, usagePaused], {
          blockerWait: {
            itemId: blocker.itemId,
            cause: { kind: "usage-limit", title: "Ticket U" },
          },
        }),
      ).toBe("U usage-limit open");
      expect(
        stuckOn([
          waiter,
          parked,
          item("C", "queued", {
            mergePriority: true,
            deployRecovery: { ...deployRecovery, capacityHold: true },
          }),
        ]),
      ).toBe("C hold-decision open");
      expect(
        stuckOn([
          waiter,
          parked,
          item("C", "queued", {
            mergePriority: true,
            deployRecovery: { ...deployRecovery, targetBranch: null },
          }),
        ]),
      ).toBe("C hold-decision open");
      expect(stuckOn([waiter, parked, { ...blocker, status: "needs-you" }])).toBe(
        "C needs-you open",
      );
      expect(stuckOn([waiter, parked, { ...blocker, status: "needs-you" }], auto)).toBe(
        "C needs-you open",
      );
      // An owner-stopped queued blocker stays parked until started, on both Manual and Auto.
      const ownerStoppedBlocker = item("C", "queued", {
        mergePriority: true,
        mergeResolution: { ...mergeResolution, holdStoppedAt: at },
      });
      expect(stuckOn([waiter, parked, ownerStoppedBlocker])).toBe("C needs-start start");
      expect(stuckOn([waiter, parked, ownerStoppedBlocker], auto)).toBe("C needs-start start");
      expect(stuckOn([item("A", "merging"), ownerStoppedBlocker])).toBe("C needs-start start");
      expect(stuckOn([waiter, parked, ownerStoppedBlocker], { boardStatus: "paused" })).toBe(
        "C board-paused open",
      );
      // A merge-priority item whose own merge is held on purpose does not hold the board, so Manual still needs Start.
      expect(
        stuckOn([
          waiter,
          item("B", "queued", {
            mergePriority: true,
            mergeResolution,
            mergeAfter: { condition: { kind: "release" }, mergeWhenMet: false, setAt: at },
          }),
        ]),
      ).toBe("B needs-start start");
      // A blocker or an audit that is running gets there by itself.
      expect(stuckOn([waiter, parked, { ...blocker, status: "working" }])).toBeNull();
      expect(stuckOn([waiter, { ...parked, releaseAuditRunning: true }, blocker])).toBeNull();
    });

    it("follows a chain of merge waits, and gives up on a loop or a missing ticket", () => {
      const middle = item("B", "waiting-merge", waitingOn("D"));
      expect(stuckOn([waiter, middle, item("D", "queued")])).toBe("D needs-start start");
      expect(stuckOn([waiter, middle, waiter])).toBeNull();
      expect(stuckOn([waiter, item("B", "waiting-merge", waitingOn("A"))])).toBeNull();
      expect(stuckOn([waiter])).toBeNull();
    });

    it("follows the server on which ticket a usage pause keeps waiting", () => {
      const switchable = {
        ...usagePaused,
        usagePause: { role: "builder" as const, instanceId: null, model: null },
      };
      const held = { usageHeldBy: switchable.itemId };
      const waiting = item("A", "waiting-merge", waitingOn("B", "ready"));
      expect(stuckOn([waiting, switchable], auto)).toBeNull();
      expect(stuckOn([{ ...waiting, ...held }, switchable], auto)).toBe("U usage-limit open");
      expect(stuckOn([waiter, item("B", "queued", held), switchable], auto)).toBe(
        "U usage-limit open",
      );
      // The paused ticket went on since, so nothing holds the other one any more.
      expect(stuckOn([{ ...waiting, ...held }], auto)).toBeNull();
    });

    it("sees that pickup skips a paused or usage-limited board", () => {
      const ready = item("A", "waiting-merge", waitingOn("B", "ready"));
      const granted = item("A", "waiting-resource", {
        resourceWait: { state: "granted" } as never,
      });
      for (const resuming of [ready, granted]) {
        expect(stuckOn([resuming])).toBeNull();
        expect(stuckOn([resuming], { boardStatus: "paused" })).toBe("A board-paused open");
        expect(stuckOn([resuming, usagePaused], auto)).toBe("U usage-limit open");
      }
      expect(stuckOn([waiter, item("B", "queued"), usagePaused], auto)).toBe("U usage-limit open");
      // Start does not look at the usage pause, so it still works on Manual.
      expect(stuckOn([waiter, item("B", "queued"), usagePaused])).toBe("B needs-start start");
    });

    it("says what keeps a held merge from ending by itself, and nothing about a chosen wait", () => {
      const after = (
        condition: VibeMergeAfter["condition"],
        fields: Partial<VibeMergeAfter> = {},
      ) =>
        item("A", "ready-to-release", {
          mergeAfter: { condition, mergeWhenMet: false, setAt: at, ...fields },
        });
      const behind = (...targets: ReadonlyArray<string>) =>
        after({
          kind: "items",
          targets: targets.map((target) => ({
            itemId: VibeItemId.make(target),
            title: `Ticket ${target}`,
            state: "waiting",
          })),
        });
      expect(stuckOn([behind("B"), item("B", "working")])).toBeNull();
      expect(stuckOn([behind("B"), item("B", "queued")])).toBe("B needs-start start");
      expect(stuckOn([behind("B", "C"), item("B", "working"), item("C", "needs-you")], auto)).toBe(
        "C needs-you open",
      );
      expect(stuckOn([after({ kind: "time", at })], auto)).toBeNull();
      expect(stuckOn([after({ kind: "release" })], auto)).toBeNull();
      // What waits for a held ticket is told about the hold.
      const held = item("B", "ready-to-release", {
        mergeAfter: { condition: { kind: "release" }, mergeWhenMet: false, setAt: at },
      });
      expect(stuckOn([waiter, held], auto)).toBe("B merge-held open");
      const words = (waiting: VibeItem, items: ReadonlyArray<VibeItem>, board: Board = {}) => {
        const stuck = findVibeStuckWaits({
          items: [waiting, ...items],
          boardStatus: "running",
          autoDequeue: false,
          nowMs,
          ...board,
        }).get(waiting.itemId);
        const badge = stuck && formatVibeStuckBadge(waiting, stuck);
        return stuck && badge
          ? [describeVibeStuckWait(waiting, stuck), `${badge.lead} · ${badge.need}`]
          : null;
      };
      expect(words(behind("B"), [item("B", "queued")])).toEqual([
        "Merges after Ticket B, which is queued and needs Start.",
        "Merges after Ticket B · Needs Start",
      ]);
      expect(words(behind("B"), [held])).toEqual([
        "Merges after Ticket B, which is held until someone releases it.",
        "Merges after Ticket B · Held",
      ]);
      expect(
        words(after({ kind: "release" }, { metAt: at }), [], { boardStatus: "paused" }),
      ).toEqual(["Ready to merge, but the board is paused.", "Ready to merge · Board paused"]);
      // Once the hold is over, a runnable queued priority ticket starts on its own, while a
      // stopped priority ticket is what keeps the merge waiting.
      const over = after({ kind: "release" }, { metAt: at });
      expect(words(over, [blocker])).toBeNull();
      expect(words(over, [{ ...blocker, status: "needs-you" }])).toEqual([
        "Waiting to merge, held up by Ticket C, which needs you.",
        "Waiting to merge behind Ticket C · Needs you",
      ]);
      expect(words(over, [blocker], { boardStatus: "paused" })).toEqual([
        "Ready to merge, but the board is paused.",
        "Ready to merge · Board paused",
      ]);
      expect(words(over, [])).toBeNull();
      expect(words(after({ kind: "release" }), [blocker])).toBeNull();
    });

    it("follows a contained ticket to the one that contains it, never to itself", () => {
      const inside = (id: string, container: string, fields: Partial<VibeItem> = {}) =>
        item(id, "queued", {
          mergeAfter: {
            condition: {
              kind: "contained",
              target: {
                itemId: VibeItemId.make(container),
                title: `Ticket ${container}`,
                state: "waiting",
              },
            },
            mergeWhenMet: false,
            setAt: at,
          },
          ...fields,
        });
      const words = (items: readonly [VibeItem, ...VibeItem[]]) => {
        const stuck = findVibeStuckWaits({
          items,
          boardStatus: "running",
          autoDequeue: false,
          nowMs,
        }).get(items[0].itemId);
        if (!stuck) return null;
        const { lead, need } = formatVibeStuckBadge(items[0], stuck);
        return [describeVibeStuckWait(items[0], stuck), `${lead} · ${need}`];
      };
      for (const status of ["queued", "ready-to-release"] as const) {
        const a = inside("A", "B", { status });
        expect(words([a, item("B", "working")])).toBeNull();
        expect(words([a, item("B", "done")])).toBeNull();
        expect(words([a])).toBeNull();
        expect(words([a, item("B", "queued")])).toEqual([
          "Contained in Ticket B, which is queued and needs Start.",
          "Contained in Ticket B · Needs Start",
        ]);
        expect(words([a, inside("B", "C"), item("C", "needs-you")])).toEqual([
          "Contained in Ticket B. That is held up by Ticket C, which needs you.",
          "Held up by Ticket C · Needs you",
        ]);
      }
      // A ticket that waits for a contained one is never told to start it.
      expect(stuckOn([waiter, inside("B", "C"), item("C", "working")])).toBeNull();
      expect(stuckOn([waiter, inside("B", "C"), item("C", "queued")])).toBe("C needs-start start");
    });

    it("follows a merge group to the ticket that keeps the others waiting", () => {
      const members = (...unready: ReadonlyArray<string>) =>
        ["A", "B", "C"].map((id) => ({
          itemId: VibeItemId.make(id),
          title: `Ticket ${id}`,
          ready: !unready.includes(id),
        }));
      const group = (id: string, status: VibeItem["status"], ...unready: ReadonlyArray<string>) =>
        item(id, status, {
          mergeGroup: {
            groupId: VibeMergeGroupId.make("group-1"),
            members: members(...unready),
            setAt: at,
          },
        });
      const passed = group("A", "ready-to-release", "B", "C");
      expect(
        stuckOn([passed, group("B", "working", "B", "C"), group("C", "reviewing", "B", "C")]),
      ).toBeNull();
      const stopped = group("C", "needs-you", "B", "C");
      const items = [passed, group("B", "working", "B", "C"), stopped];
      expect(stuckOn(items, auto)).toBe("C needs-you open");
      const stuck = { itemId: stopped.itemId, title: "Ticket C", reason: "needs-you" } as const;
      expect(describeVibeStuckWait(passed, { ...stuck, action: "open" })).toBe(
        "Merges together with Ticket C, which needs you.",
      );
      expect(formatVibeStuckBadge(passed, { ...stuck, action: "open" })).toEqual({
        lead: "Merges together with Ticket C",
        need: "Needs you",
      });
      // A complete group waits for its approval in Staged, like any passed ticket.
      const complete = ["A", "B", "C"].map((id) => group(id, "ready-to-release"));
      expect(stuckOn(complete)).toBeNull();
      const approved = complete.map((entry) => ({ ...entry, releaseApprovedAt: at }));
      expect(stuckOn(approved)).toBeNull();
      expect(stuckOn(approved, { boardStatus: "paused" })).toBe("A board-paused open");
      // Approved and complete, so only a stopped priority ticket keeps it from merging.
      const holder = item("H", "needs-you", { mergePriority: true });
      expect(stuckOn([...approved, holder])).toBe("H needs-you open");
      const landing = approved.map((entry) => ({
        ...entry,
        mergeGroup: { ...entry.mergeGroup!, merging: true },
      }));
      expect(stuckOn([...landing, holder])).toBeNull();
    });

    it("puts it into words, and leaves an ordinary wait's wording alone", () => {
      const words = (items: readonly [VibeItem, ...VibeItem[]], board: Board = {}) => {
        const stuck = findVibeStuckWaits({
          items,
          boardStatus: "running",
          autoDequeue: false,
          nowMs,
          ...board,
        }).get(items[0].itemId);
        if (!stuck) return null;
        const { lead, need } = formatVibeStuckBadge(items[0], stuck);
        return [describeVibeStuckWait(items[0], stuck), `${lead} · ${need}`];
      };
      expect(words([waiter, item("B", "queued")])).toEqual([
        "Waiting on Ticket B, which is queued and needs Start.",
        "Waiting on Ticket B · Needs Start",
      ]);
      const stoppedBlocker = { ...blocker, status: "needs-you" as const };
      expect(words([waiter, item("B", "merging"), blocker])).toBeNull();
      expect(words([waiter, item("B", "merging"), stoppedBlocker])).toEqual([
        "Waiting on Ticket B to merge. It is held up by Ticket C, which needs you.",
        "Held up by Ticket C · Needs you",
      ]);
      expect(words([item("A", "merging"), blocker])).toBeNull();
      expect(words([item("A", "merging"), stoppedBlocker])).toEqual([
        "Waiting to merge, held up by Ticket C, which needs you.",
        "Waiting to merge behind Ticket C · Needs you",
      ]);
      const ready = item("A", "waiting-merge", waitingOn("B", "ready"));
      expect(words([ready, blocker])).toBeNull();
      expect(words([ready, stoppedBlocker])).toEqual([
        "Ready to resume, but held up by Ticket C, which needs you.",
        "Held up by Ticket C · Needs you",
      ]);
      expect(words([ready], { boardStatus: "paused" })).toEqual([
        "Ready to resume, but the board is paused.",
        "Ready to resume · Board paused",
      ]);
      expect(words([waiter, item("B", "queued")], auto)).toBeNull();
      expect(formatVibeMergeWaitLabel(waiter.mergeWait)).toBe("Waiting on Ticket B to merge");
    });

    it("leaves a wait for a chat or a time alone, and follows a queued ticket to what it waits for", () => {
      const waitFor = (
        target: VibeItemWait["target"],
        state: VibeItemWait["state"] = "waiting",
      ) => ({
        wait: { target, sentence: null, setAt: at, criteria: [], state },
      });
      const chat = { kind: "chat", threadId: ThreadId.make("chat-1"), title: "Results" } as const;
      const time = { kind: "time", at } as const;
      const paused = { boardStatus: "paused" } as const;
      for (const target of [chat, time]) {
        // Nothing has to be started or resumed for it, on Manual or on a paused board.
        expect(stuckOn([item("A", "waiting-merge", waitFor(target)), blocker], paused)).toBeNull();
        expect(stuckOn([item("A", "queued", waitFor(target)), blocker], paused)).toBeNull();
        expect(stuckOn([item("A", "waiting-merge", waitFor(target, "ready"))], paused)).toBe(
          "A board-paused open",
        );
        // Whoever waits for such a ticket is not stuck either.
        expect(stuckOn([waiter, item("B", "queued", waitFor(target))])).toBeNull();
      }
      const queued = item("A", "queued", {
        ...waitFor({ kind: "item", itemId: VibeItemId.make("B"), title: "Ticket B" }),
        ...waitingOn("B"),
      });
      expect(stuckOn([queued, item("B", "queued")])).toBe("B needs-start start");
      expect(stuckOn([queued, item("B", "queued", waitFor(time))])).toBeNull();
      const stuck = findVibeStuckWaits({
        items: [queued, item("B", "queued")],
        boardStatus: "running",
        autoDequeue: false,
        nowMs,
      }).get(queued.itemId);
      expect(stuck && describeVibeStuckWait(queued, stuck)).toBe(
        "Waiting on Ticket B, which is queued and needs Start.",
      );
    });
  });

  it("says how many items carry on beside a deploy recovery, and nothing of the kind for a priority merge", () => {
    const blockerId = VibeItemId.make("blocker");
    const deployRecovery = {
      releaseId: VibeReleaseId.make("release-1"),
      targetBranch: "main",
      deployThreadId: null,
      failedAt: "2026-06-01T12:00:00.000Z",
      manual: false,
    };
    const entry = (id: string, status: VibeItem["status"]) => ({
      itemId: VibeItemId.make(id),
      status,
      attention: null as VibeItem["attention"],
    });
    const idle = [entry("queued", "queued"), entry("parked", "merging"), entry("shipped", "done")];
    const hold = (
      status: VibeItem["status"],
      running: ReadonlyArray<ReturnType<typeof entry>>,
      options: Partial<Parameters<typeof describeVibeBoardHold>[0]> = {},
    ) =>
      describeVibeBoardHold({
        blocker: { itemId: blockerId, status, deployRecovery, mergeResolution: null },
        boardStatus: "running",
        items: [entry("blocker", status), ...idle, ...running],
        ...options,
      });
    const building = entry("building", "working");
    const reviewing = entry("reviewing", "reviewing");

    // One that waits may still pause some of them, so it does not promise that they carry on.
    for (const status of ["queued", "waiting-resource"] as const) {
      expect(hold(status, [building, reviewing])).toMatch(
        / New starts and merges wait until it finishes\.$/u,
      );
      expect(hold(status, [building, reviewing])).not.toContain("carr");
    }
    // The recovery itself is not one of the items that carry on.
    expect(hold("working", [building])).toBe(
      "It is running now. 1 running item carries on; new starts and merges wait until it finishes.",
    );
    expect(hold("working", [])).toBe(
      "It is running now. New starts and merges wait until it finishes.",
    );
    expect(hold("queued", [], { boardStatus: "paused" })).toBe(
      "The board is paused. Resume it to start the blocker.",
    );
    expect(
      describeVibeBoardHold({
        blocker: { itemId: blockerId, status: "working", mergeResolution: null },
        boardStatus: "running",
        items: [building],
      }),
    ).toBe("It is running now. Other board work waits until it lands.");
  });

  it("names what a board's blocker waits for, and what is done about it", () => {
    const cpu = VibeHostResourceName.make("CPU");
    const memory = VibeHostResourceName.make("Memory");
    const none = NonNegativeInt.make(0);
    const cases: ReadonlyArray<readonly [VibeBlockerWaitCause, string]> = [
      [
        { kind: "resource", resources: [cpu], pausing: NonNegativeInt.make(1) },
        "Waiting for CPU. Pausing 1 ticket to free it.",
      ],
      [
        { kind: "resource", resources: [cpu, memory], pausing: NonNegativeInt.make(2) },
        "Waiting for CPU and Memory. Pausing 2 tickets to free them.",
      ],
      [
        { kind: "resource", resources: [cpu], pausing: none },
        "Waiting for CPU. It is next in line.",
      ],
      [
        {
          kind: "resource",
          resources: [cpu],
          pausing: none,
          inTheWay: { kind: "deploy", title: "v1.2.0" },
        },
        "Waiting for CPU. “v1.2.0” is running and finishes first.",
      ],
      [
        {
          kind: "resource",
          resources: [cpu],
          pausing: none,
          inTheWay: { kind: "blocker", title: "Fix login" },
        },
        "Waiting for CPU. “Fix login” is a blocker too and asked first.",
      ],
      [
        { kind: "slot", inTheWay: { kind: "merge", title: "Add footer" } },
        "Waiting for an agent slot. “Add footer” is merging and finishes first.",
      ],
      [
        { kind: "slot", inTheWay: { kind: "stopping" } },
        "Waiting for an agent slot. A chat that was told to stop is still stopping.",
      ],
      [{ kind: "slot" }, "Waiting for an agent slot. It gets the next free one."],
      [
        { kind: "memory", inTheWay: { kind: "busy", title: "Add footer" } },
        "Waiting for memory on this computer. “Add footer” has it and can't be paused right now.",
      ],
      [
        { kind: "merge", detail: "another merge into this repository is still running" },
        "Waiting to merge: another merge into this repository is still running.",
      ],
      [
        { kind: "usage-limit", title: "Add footer" },
        "Waiting for usage: it needs the same provider account as “Add footer”, which is paused on a usage limit. Escalate it to start it now, or give either ticket another model.",
      ],
      [{ kind: "own-chat" }, "Its own chat is still stopping. It goes on by itself after that."],
    ];
    const itemId = VibeItemId.make("blocker");
    const blocker = { itemId, status: "waiting-resource" as const, mergeResolution: null };
    const describe = (input: Partial<Parameters<typeof describeVibeBoardHold>[0]>) =>
      describeVibeBoardHold({ blocker, boardStatus: "running", items: [], ...input });
    for (const [cause, copy] of cases) {
      expect(describeVibeBlockerWait(cause)).toBe(copy);
      expect(describe({ blockerWait: { itemId, cause } })).toBe(
        `${copy} Other board work waits until it lands.`,
      );
    }
    // A wait the server noted for an earlier blocker says nothing about this one.
    expect(
      describe({ blockerWait: { itemId: VibeItemId.make("old"), cause: { kind: "slot" } } }),
    ).toContain("Waiting for a device resource.");
    // A newer server may name a cause or an obstacle this client does not know.
    expect(describeVibeBlockerWait({ kind: "tide" } as unknown as VibeBlockerWaitCause)).toBeNull();
    expect(
      describeVibeBlockerWait({
        kind: "slot",
        inTheWay: { kind: "tide" },
      } as unknown as VibeBlockerWaitCause),
    ).toBe("Waiting for an agent slot. It gets the next free one.");
    expect(describe({ blocker: { ...blocker, status: "queued" }, blockerInterrupts: true })).toBe(
      "Its own chat is still stopping. It goes on by itself after that. Other board work waits until it lands.",
    );
    // What its card says about disk space or memory is the reason, so the banner says it too.
    expect(
      describe({
        blocker: {
          ...blocker,
          status: "queued",
          spaceWait: {
            message: "Waiting for disk space.",
            neededBytes: null,
            freeBytes: null,
          },
        },
      }),
    ).toBe("Waiting for disk space. Other board work waits until it lands.");
  });

  it("lets a paused item that kept its slot resume behind a deploy recovery only", () => {
    const blockerId = VibeItemId.make("blocker");
    const gate = { blockerId, pendingInterrupts: false, blockerIsDeployRecovery: true };
    const paused = {
      itemId: VibeItemId.make("paused"),
      status: "needs-you" as const,
      workspaceKind: "worktree" as const,
      attention: {
        kind: "turn-failed" as const,
        message: "Provider error",
        at: "2026-06-01T12:00:00.000Z",
      },
    };
    expect(vibeCanResume(gate, paused)).toBe(true);
    expect(vibeCanResume({ ...gate, blockerIsDeployRecovery: false }, paused)).toBe(false);
    expect(vibeCanResume({ ...gate, pendingInterrupts: true }, paused)).toBe(false);
    // Queued work and a pause that gave its slot back are new starts.
    expect(vibeCanResume(gate, { ...paused, status: "queued", attention: null })).toBe(false);
    expect(
      vibeCanResume(gate, {
        ...paused,
        attention: { ...paused.attention, kind: "reviewer-edit-cancelled" },
      }),
    ).toBe(false);
    expect(vibeCanResume(gate, { ...paused, itemId: blockerId, status: "queued" })).toBe(true);
    expect(
      vibeCanResume({ ...gate, blockerId: null, blockerIsDeployRecovery: false }, paused),
    ).toBe(true);
  });

  it("makes a blocker wait only for the stopping chats it needs itself", () => {
    const blockerId = VibeItemId.make("blocker");
    const other = VibeItemId.make("other");
    const gate = { blockerId, pendingInterrupts: true, blockerInterrupts: false };
    expect(vibeCanActivate(gate, blockerId)).toBe(true);
    expect(vibeCanActivate({ ...gate, blockerInterrupts: true }, blockerId)).toBe(false);
    // A server that doesn't say which chats they are: wait for all of them.
    expect(vibeCanActivate({ blockerId, pendingInterrupts: true }, blockerId)).toBe(false);
    expect(vibeCanActivate({ ...gate, pendingInterrupts: false }, other)).toBe(false);
    expect(vibeCanActivate({ ...gate, blockerId: null }, other)).toBe(false);
    expect(vibeWaitsForStoppingChats({ ...gate, blockerId: null })).toBe(true);
  });

  it("formats named priority-blocker refusals, queued-merge notices, and open release states", () => {
    const itemId = VibeItemId.make("item-42");
    expect(formatVibePriorityBlockerRefusal({ itemId, title: "Fix auth race" })).toBe(
      "Fix auth race (item-42) is a priority merge and holds this board until it lands. Escalate it to resume the merge now, Cancel blocker to turn it into an ordinary item, Veto hold to let other work continue while it stays visible, or delete it.",
    );
    expect(
      formatVibePriorityBlockerRefusal({
        itemId,
        title: "Fix staging deploy",
        isDeployRecovery: true,
      }),
    ).toBe(
      "Fix staging deploy (item-42) is a priority deploy recovery and holds this board. Escalate it to start the recovery now, Cancel blocker to turn it into an ordinary item, Abandon deploy & delete to remove it and record the deploy as abandoned, or Veto hold to let other work continue while it stays visible.",
    );
    const capacity = formatVibePriorityBlockerRefusal({
      itemId,
      title: "Capacity hold",
      isDeployRecovery: true,
      isCapacityHold: true,
    });
    expect(capacity).toContain("deploy recovery capacity hold");
    expect(capacity).toContain("Cancel blocker");
    expect(capacity).toContain("Veto hold");
    expect(capacity).not.toContain("Escalate");
    expect(
      formatVibePriorityBlockerRefusal({
        itemId,
        title: "Fix staging deploy",
        isDeployRecovery: true,
        isActive: true,
      }),
    ).toContain(
      "move it back to Queue first to Cancel blocker or Veto hold; it keeps the hold there",
    );
    expect(
      formatVibeQueuedBehindBlocker(
        { itemId, title: "Fix staging deploy", isDeployRecovery: true },
        "main",
      ),
    ).toContain("finishes. Escalate it to start the recovery now");
    expect(formatVibeQueuedBehindBlocker({ itemId, title: "Fix auth race" }, "main")).toBe(
      "Queued to merge into main automatically once priority merge Fix auth race (item-42) lands. Escalate it to resume the merge now, Cancel blocker to turn it into an ordinary item, Veto hold to let other work continue while it stays visible, or delete it.",
    );
    expect(isVibeReleaseOpen("shipping")).toBe(true);
    expect(isVibeReleaseOpen("changes-requested")).toBe(true);
    expect(isVibeReleaseOpen("shipped")).toBe(false);
    expect(isVibeReleaseOpen("cancelled")).toBe(false);
  });
});

describe("vibe deploy-recovery hold decisions", () => {
  const now = "2026-12-16T10:00:00.000Z" as NonNullable<VibeItem["completedAt"]>;
  const recovery = {
    releaseId: VibeReleaseId.make("release-1"),
    targetBranch: "main",
    deployThreadId: null,
    failedAt: now,
    manual: false,
  } satisfies NonNullable<VibeItem["deployRecovery"]>;
  const hold = {
    status: "queued",
    attention: null,
    mergePriority: true,
    deployRecovery: recovery,
  } satisfies Pick<VibeItem, "status" | "attention" | "mergePriority" | "deployRecovery">;
  const vetoed = {
    ...hold,
    mergePriority: false,
    deployRecovery: { ...recovery, holdVetoedAt: now },
  };

  it("allows every decision on a queued or stalled hold", () => {
    for (const decision of ["escalate", "cancel", "veto", "reinstate"] as const) {
      expect(vibeHoldDecisionRefusal(hold, decision)).toBeNull();
      expect(
        vibeHoldDecisionRefusal(
          {
            ...hold,
            status: "needs-you",
            attention: { kind: "review-cap", message: "Cap.", at: now },
          },
          decision,
        ),
      ).toBeNull();
      expect(vibeHoldDecisionRefusal(vetoed, decision)).toBeNull();
    }
    expect(vibeItemHoldVetoed(vetoed)).toBe(true);
    expect(vibeItemHoldVetoed(hold)).toBe(false);
  });

  it("explains what to do first when a decision cannot apply", () => {
    const { deployRecovery: _none, ...ordinary } = hold;
    expect(vibeHoldDecisionRefusal(ordinary, "veto")).toContain(
      "Only deploy-recovery and merge-priority items",
    );
    expect(vibeHoldDecisionRefusal({ ...hold, mergePriority: false }, "veto")).toBe(
      "This item does not hold the board.",
    );
    expect(vibeHoldDecisionRefusal({ ...hold, status: "working" }, "cancel")).toBe(
      "Move it back to Queue first.",
    );
    expect(vibeHoldDecisionRefusal({ ...hold, status: "merging" }, "cancel")).toContain(
      "landing now",
    );
    expect(
      vibeHoldDecisionRefusal(
        {
          ...hold,
          status: "needs-you",
          attention: { kind: "owner-question", message: "Which branch?", at: now },
        },
        "veto",
      ),
    ).toContain("Answer the question");
    expect(
      vibeHoldDecisionRefusal(
        {
          ...hold,
          status: "needs-you",
          attention: { kind: "reviewer-edited", message: "Changed.", at: now },
        },
        "cancel",
      ),
    ).toContain("paused checkout");
    expect(
      vibeHoldDecisionRefusal(
        { ...hold, deployRecovery: { ...recovery, capacityHold: true } },
        "escalate",
      ),
    ).toContain("capacity hold has no recovery to run");
    expect(
      vibeHoldDecisionRefusal(
        { ...hold, deployRecovery: { ...recovery, targetBranch: null } },
        "escalate",
      ),
    ).toContain("no Git target");
    expect(
      vibeHoldDecisionRefusal(
        { ...hold, deployRecovery: { ...recovery, capacityHold: true } },
        "cancel",
      ),
    ).toBeNull();
  });

  it("drops a vetoed hold from the client activation gate", () => {
    const item = (overrides: Partial<VibeItem>) =>
      ({ itemId: "x", ...hold, ...overrides }) as unknown as VibeItem;
    expect(vibeActivationBlocker([item({ itemId: VibeItemId.make("held") })])?.itemId).toBe("held");
    expect(vibeActivationBlocker([item({ ...vetoed, itemId: VibeItemId.make("vetoed") })])).toBe(
      undefined,
    );
  });
});

describe("vibe deploy helpers", () => {
  it("detects when deploy config is present or empty", () => {
    expect(hasVibeDeployConfig({})).toBe(false);
    expect(hasVibeDeployConfig({ deployWorkflowFiles: [], deployPrompt: "   " })).toBe(false);
    expect(hasVibeDeployConfig({ deployWorkflowFiles: ["scripts/deploy.sh"] })).toBe(true);
    expect(hasVibeDeployConfig({ deployPrompt: "Deploy to prod" })).toBe(true);
  });

  it("normalizes valid repo-relative workflow paths and rejects traversal, absolute, control chars, and backticks", () => {
    expect(validateVibeDeployWorkflowPath("./.github\\workflows/deploy.yml")).toEqual({
      ok: true,
      normalized: ".github/workflows/deploy.yml",
    });
    expect(validateVibeDeployWorkflowPath("")).toMatchObject({ ok: false });
    expect(validateVibeDeployWorkflowPath("../secrets.sh")).toMatchObject({ ok: false });
    expect(validateVibeDeployWorkflowPath("scripts/../../etc/passwd")).toMatchObject({ ok: false });
    expect(validateVibeDeployWorkflowPath("/etc/passwd")).toMatchObject({ ok: false });
    expect(validateVibeDeployWorkflowPath("C:/Windows/deploy.bat")).toMatchObject({ ok: false });
    expect(validateVibeDeployWorkflowPath("scripts/deploy\nrm -rf /")).toMatchObject({
      ok: false,
    });
    expect(validateVibeDeployWorkflowPath("scripts/deploy\0.sh")).toMatchObject({ ok: false });
    expect(validateVibeDeployWorkflowPath("scripts/`whoami`.sh")).toMatchObject({ ok: false });
  });

  it("deduplicates, preserves order, and enforces max workflow file count", () => {
    expect(
      normalizeVibeDeployWorkflowFiles(["./scripts/a.sh", "scripts/b.sh", "scripts/a.sh"]),
    ).toEqual({
      ok: true,
      files: ["scripts/a.sh", "scripts/b.sh"],
    });
    const tooMany = Array.from({ length: 17 }, (_, i) => `scripts/step-${i}.sh`);
    expect(normalizeVibeDeployWorkflowFiles(tooMany)).toMatchObject({ ok: false });
  });

  it("identifies releases superseded by a newer deployed release on the same branch", () => {
    const olderUnshippedDeploy = {
      releaseId: "rel-1" as never,
      baseBranch: "main",
      status: "shipped" as const,
      createdAt: "2026-12-10T14:15:00.000Z",
      shippedAt: "2026-12-10T14:18:00.000Z",
      deployStatus: null,
    };
    const olderSucceeded = {
      releaseId: "rel-2" as never,
      baseBranch: "main",
      status: "shipped" as const,
      createdAt: "2026-12-10T14:30:00.000Z",
      shippedAt: "2026-12-10T14:35:00.000Z",
      deployStatus: "succeeded" as const,
    };
    const latestDeployed = {
      releaseId: "rel-3" as never,
      baseBranch: "main",
      status: "shipped" as const,
      createdAt: "2026-12-10T15:05:00.000Z",
      shippedAt: "2026-12-10T15:08:00.000Z",
      deployStatus: "succeeded" as const,
    };
    const newerUndeployed = {
      releaseId: "rel-4" as never,
      baseBranch: "main",
      status: "shipped" as const,
      createdAt: "2026-12-10T16:00:00.000Z",
      shippedAt: "2026-12-10T16:02:00.000Z",
      deployStatus: null,
    };
    const newerFailed = {
      releaseId: "rel-5" as never,
      baseBranch: "main",
      status: "shipped" as const,
      createdAt: "2026-12-10T16:10:00.000Z",
      shippedAt: "2026-12-10T16:12:00.000Z",
      deployStatus: "failed" as const,
    };
    const otherBranchOlder = {
      releaseId: "rel-6" as never,
      baseBranch: "staging",
      status: "shipped" as const,
      createdAt: "2026-12-10T13:00:00.000Z",
      shippedAt: "2026-12-10T13:05:00.000Z",
      deployStatus: null,
    };
    const all = [
      newerFailed,
      newerUndeployed,
      latestDeployed,
      olderSucceeded,
      olderUnshippedDeploy,
      otherBranchOlder,
    ];

    expect(compareVibeReleaseOrder(olderUnshippedDeploy, latestDeployed)).toBeLessThan(0);
    expect(compareVibeReleaseOrder(latestDeployed, latestDeployed)).toBe(0);
    expect(compareVibeReleaseOrder(newerUndeployed, latestDeployed)).toBeGreaterThan(0);

    expect(findSupersedingDeployedRelease(olderUnshippedDeploy, all)?.releaseId).toBe("rel-3");
    expect(isVibeReleaseSupersededByDeploy(olderUnshippedDeploy, all)).toBe(true);
    expect(isVibeReleaseSupersededByDeploy(olderSucceeded, all)).toBe(true);
    expect(isVibeReleaseSupersededByDeploy(latestDeployed, all)).toBe(false);
    expect(isVibeReleaseSupersededByDeploy(newerUndeployed, all)).toBe(false);
    expect(isVibeReleaseSupersededByDeploy(newerFailed, all)).toBe(false);
    expect(isVibeReleaseSupersededByDeploy(otherBranchOlder, all)).toBe(false);
  });

  it("handles branch fallback, ever-deployed redeploys, timestamp precision, shippedAt null, tie-breakers, and newer active deploys", () => {
    expect(normalizeVibeReleaseBranch("", "main")).toBe("main");
    expect(normalizeVibeReleaseBranch("  ", "main")).toBe("main");
    expect(normalizeVibeReleaseBranch(null, "main")).toBe("main");
    expect(normalizeVibeReleaseBranch("staging", "main")).toBe("staging");

    const redeploying = {
      releaseId: "rel-2" as never,
      baseBranch: "main",
      status: "shipped" as const,
      createdAt: "2026-12-10T15:00:00Z",
      shippedAt: "2026-12-10T15:00:00.500Z",
      deployStatus: "running" as const,
      hasSucceededDeploy: true,
    };
    const olderNullBranch = {
      releaseId: "rel-1" as never,
      baseBranch: null,
      status: "shipped" as const,
      createdAt: "2026-12-10T15:00:00Z",
      shippedAt: null,
      deployStatus: null,
    };
    const tieLowerId = {
      releaseId: "rel-a" as never,
      baseBranch: "main",
      status: "shipped" as const,
      createdAt: "2026-12-10T15:00:00.500Z",
      shippedAt: "2026-12-10T15:00:00.500Z",
      deployStatus: null,
    };
    const tieHigherId = {
      releaseId: "rel-b" as never,
      baseBranch: "main",
      status: "shipped" as const,
      createdAt: "2026-12-10T15:00:00.500Z",
      shippedAt: "2026-12-10T15:00:00.500Z",
      deployStatus: "succeeded" as const,
    };

    expect(hasVibeReleaseEverDeployed(redeploying)).toBe(true);
    expect(compareVibeReleaseOrder(olderNullBranch, redeploying)).toBeLessThan(0);
    expect(compareVibeReleaseOrder(tieLowerId, tieHigherId)).toBeLessThan(0);

    const map = buildLatestDeployedByScope([redeploying], "main");
    expect(findSupersedingDeployedReleaseFromMap(olderNullBranch, map, "main")?.releaseId).toBe(
      "rel-2",
    );
    expect(findSupersedingDeployedReleaseFromMap(redeploying, map, "main")).toBeNull();
    const activeMap = buildLatestActiveDeployByScope([redeploying], "main");
    expect(findNewerActiveDeployFromMap(olderNullBranch, activeMap, "main")?.releaseId).toBe(
      "rel-2",
    );
    expect(findNewerActiveDeploy(olderNullBranch, [redeploying], "main")?.releaseId).toBe("rel-2");
    expect(findNewerActiveDeploy(redeploying, [redeploying], "main")).toBeNull();
  });

  it("isolates superseding across repositories and standalone workspaces", () => {
    const repoADeployed = {
      releaseId: "rel-repo-a-new" as never,
      workspaceRoot: "/Users/me/repo-a",
      baseBranch: "main",
      status: "shipped" as const,
      createdAt: "2026-12-10T16:00:00.000Z",
      shippedAt: "2026-12-10T16:05:00.000Z",
      deployStatus: "succeeded" as const,
    };
    const repoBOlder = {
      releaseId: "rel-repo-b-old" as never,
      workspaceRoot: "/Users/me/repo-b",
      baseBranch: "main",
      status: "shipped" as const,
      createdAt: "2026-12-10T14:00:00.000Z",
      shippedAt: "2026-12-10T14:05:00.000Z",
      deployStatus: null,
    };
    const standaloneADeployed = {
      releaseId: "rel-site-a-new" as never,
      workspaceRoot: "/Users/me/site-a",
      baseBranch: null,
      status: "shipped" as const,
      createdAt: "2026-12-10T16:00:00.000Z",
      shippedAt: "2026-12-10T16:05:00.000Z",
      deployStatus: "succeeded" as const,
    };
    const standaloneBOlder = {
      releaseId: "rel-site-b-old" as never,
      workspaceRoot: "/Users/me/site-b",
      baseBranch: null,
      status: "shipped" as const,
      createdAt: "2026-12-10T14:00:00.000Z",
      shippedAt: "2026-12-10T14:05:00.000Z",
      deployStatus: null,
    };
    const scope = { fallbackWorkspaceRoot: "/Users/me/repo-a", fallbackBranch: "main" };
    const all = [repoADeployed, repoBOlder, standaloneADeployed, standaloneBOlder];

    // Repo A main must not supersede Repo B main, and standalone workspace A must not supersede B.
    expect(isVibeReleaseSupersededByDeploy(repoBOlder, all, scope)).toBe(false);
    expect(isVibeReleaseSupersededByDeploy(standaloneBOlder, all, scope)).toBe(false);

    // Explicit-workspace standalone deploy on the project root (baseBranch: null) must NOT inherit fallbackBranch.
    const explicitRootStandalone = {
      releaseId: "rel-root-standalone" as never,
      workspaceRoot: "/Users/me/repo-a",
      baseBranch: null,
      status: "shipped" as const,
      createdAt: "2026-12-10T14:00:00.000Z",
      shippedAt: "2026-12-10T14:05:00.000Z",
      deployStatus: null,
    };
    const legacyNullWorkspace = {
      releaseId: "rel-legacy-null" as never,
      workspaceRoot: null,
      baseBranch: null,
      status: "shipped" as const,
      createdAt: "2026-12-10T14:00:00.000Z",
      shippedAt: "2026-12-10T14:05:00.000Z",
      deployStatus: null,
    };
    expect(vibeReleaseDeployScopeKey(explicitRootStandalone, scope)).toBe("/Users/me/repo-a\0");
    expect(vibeReleaseDeployScopeKey(legacyNullWorkspace, scope)).toBe("/Users/me/repo-a\0main");
    expect(isVibeReleaseSupersededByDeploy(explicitRootStandalone, all, scope)).toBe(false);
    expect(isVibeReleaseSupersededByDeploy(legacyNullWorkspace, all, scope)).toBe(true);
  });

  it("resolves legacy fallback scope consistently across pre-multi-repo and multi-repo servers", () => {
    // Pre-multi-repo server (repositoryRoot omitted): worktree board keeps fallbackBranch.
    expect(
      resolveVibeReleaseLegacyFallbackScope({
        usesWorktrees: true,
        deployWorkspaceRoot: "/Users/me/acme",
        repositoryRoot: undefined,
        targetBranch: "main",
      }),
    ).toEqual({
      fallbackWorkspaceRoot: "/Users/me/acme",
      fallbackBranch: "main",
    });

    // Multi-repo server where deploy workspace matches repository root: keeps fallbackBranch.
    expect(
      resolveVibeReleaseLegacyFallbackScope({
        usesWorktrees: true,
        deployWorkspaceRoot: "/Users/me/acme",
        repositoryRoot: "/Users/me/acme",
        targetBranch: "release",
      }),
    ).toEqual({
      fallbackWorkspaceRoot: "/Users/me/acme",
      fallbackBranch: "release",
    });

    // Multi-repo server with separate standalone deploy workspace: suppresses fallbackBranch.
    expect(
      resolveVibeReleaseLegacyFallbackScope({
        usesWorktrees: true,
        deployWorkspaceRoot: "/Users/me/site",
        repositoryRoot: "/Users/me/acme",
        targetBranch: "main",
      }),
    ).toEqual({
      fallbackWorkspaceRoot: "/Users/me/site",
      fallbackBranch: null,
    });

    // Non-worktree board: suppresses fallbackBranch.
    expect(
      resolveVibeReleaseLegacyFallbackScope({
        usesWorktrees: false,
        deployWorkspaceRoot: "/Users/me/site",
        repositoryRoot: undefined,
        targetBranch: "main",
      }),
    ).toEqual({
      fallbackWorkspaceRoot: "/Users/me/site",
      fallbackBranch: null,
    });

    // Windows slash/casing mismatch between Git (`D:/AcmeRepo`) and Node realpath (`D:\AcmeRepo`):
    // still treated as the same repository and keeps fallbackBranch.
    expect(
      resolveVibeReleaseLegacyFallbackScope({
        usesWorktrees: true,
        deployWorkspaceRoot: "D:\\AcmeRepo",
        repositoryRoot: "d:/AcmeRepo/",
        targetBranch: "main",
      }),
    ).toEqual({
      fallbackWorkspaceRoot: "d:/AcmeRepo",
      fallbackBranch: "main",
    });
  });

  it("canonicalizes Windows workspace paths for equality without distorting POSIX paths", () => {
    expect(normalizeVibePathForCompare("D:\\AcmeRepo\\")).toBe("d:/AcmeRepo");
    expect(normalizeVibePathForCompare("d:/AcmeRepo")).toBe("d:/AcmeRepo");
    expect(normalizeVibePathForCompare("\\\\Server\\Share\\Acme\\")).toBe("//server/share/acme");
    expect(normalizeVibePathForCompare("/Users/me/Acme/")).toBe("/Users/me/Acme");
    expect(normalizeVibePathForCompare("/")).toBe("/");
    expect(normalizeVibePathForCompare("  ")).toBeNull();

    expect(sameVibeWorkspacePath("D:\\AcmeRepo", "D:/AcmeRepo")).toBe(true);
    expect(sameVibeWorkspacePath("d:\\AcmeRepo\\", "D:/AcmeRepo")).toBe(true);
    expect(sameVibeWorkspacePath("D:\\AcmeRepo", "D:\\OtherRepo")).toBe(false);
    expect(sameVibeWorkspacePath("/Users/me/Acme", "/Users/me/acme")).toBe(false);
    expect(sameVibeWorkspacePath(null, "D:/AcmeRepo")).toBe(false);

    // Shipped releases recorded with forward slashes and backslashes share one deploy scope.
    const olderSlash = {
      releaseId: "rel-win-1" as never,
      workspaceRoot: "D:/AcmeRepo",
      baseBranch: "main",
      status: "shipped" as const,
      createdAt: "2026-12-10T10:00:00.000Z",
      shippedAt: "2026-12-10T10:05:00.000Z",
      deployStatus: null,
    };
    const newerBackslash = {
      releaseId: "rel-win-2" as never,
      workspaceRoot: "D:\\AcmeRepo",
      baseBranch: "main",
      status: "shipped" as const,
      createdAt: "2026-12-10T11:00:00.000Z",
      shippedAt: "2026-12-10T11:05:00.000Z",
      deployStatus: "succeeded" as const,
    };
    expect(isVibeReleaseSupersededByDeploy(olderSlash, [olderSlash, newerBackslash])).toBe(true);
  });

  it("identifies merge-blocked errors caused by overlapping target local changes or untracked files", () => {
    expect(
      isVibeMergeBlockedByLocalChanges(
        "Cannot merge into main: the checked-out workspace has uncommitted local changes in src/app.ts. Commit, stash, or discard them in the target checkout, then retry.",
      ),
    ).toBe(true);
    expect(
      isVibeMergeBlockedByLocalChanges(
        "Cannot merge into main: untracked files in the checked-out workspace would be overwritten (draft.txt). Move, commit, or remove them in the target checkout, then retry.",
      ),
    ).toBe(true);
    expect(
      isVibeMergeBlockedByLocalChanges("error: Entry 'src/app.ts' not uptodate. Cannot merge."),
    ).toBe(true);
    expect(
      isVibeMergeBlockedByLocalChanges(
        "error: Untracked working tree file 'draft.txt' would be overwritten by merge.",
      ),
    ).toBe(true);
    expect(
      isVibeMergeBlockedByLocalChanges("The Release Agent chat was archived repeatedly."),
    ).toBe(false);
    expect(isVibeMergeBlockedByLocalChanges(null)).toBe(false);
  });

  it("deploys only versioned item releases and workspace deploys by default", () => {
    const item = [VibeItemId.make("item-1")];
    expect(isVibeReleaseDeployable({ releaseVersion: "v0.1.2", itemIds: item })).toBe(true);
    expect(isVibeReleaseDeployable({ releaseVersion: null, itemIds: item })).toBe(false);
    expect(isVibeReleaseDeployable({ releaseVersion: "  ", itemIds: item })).toBe(false);
    // Deploy workspace creates a release with no items and no version.
    expect(isVibeReleaseDeployable({ releaseVersion: null, itemIds: [] })).toBe(true);
  });

  it("detects compacted overflow release entries even when one item id is retained", () => {
    expect(
      isVibeReleaseContentCompacted({
        itemTitles: [],
        landedCommits: [],
      }),
    ).toBe(true);
    expect(
      isVibeReleaseContentCompacted({
        itemTitles: ["Shipped feature"],
        landedCommits: [],
      }),
    ).toBe(false);
    expect(
      isVibeReleaseContentCompacted({
        itemTitles: [],
        landedCommits: ["abc1234"],
      }),
    ).toBe(false);
  });

  it("formats short release deploy labels from version, commit SHA, or release id", () => {
    expect(
      formatVibeReleaseDeployLabel({
        releaseId: VibeReleaseId.make("release-123456789"),
        releaseVersion: "v0.1.42",
        landedCommits: ["abcdef1234567890"],
      }),
    ).toBe("v0.1.42");
    expect(
      formatVibeReleaseDeployLabel({
        releaseId: VibeReleaseId.make("release-123456789"),
        releaseVersion: null,
        landedCommits: ["abcdef1234567890"],
      }),
    ).toBe("abcdef1");
    expect(
      formatVibeReleaseDeployLabel({
        releaseId: VibeReleaseId.make("release-123456789"),
        releaseVersion: "   ",
        landedCommits: [],
      }),
    ).toBe("release-");
  });

  it("resolves pending manual deploys and hides them when auto, unconfigured, deployed, active, or empty", () => {
    const manualBoard = {
      deployMode: "manual" as const,
      deployWorkflowFiles: ["scripts/deploy.sh"],
      deployPrompt: null,
      targetBranch: "main",
    };
    const makeRelease = (
      overrides: Omit<Partial<VibeReleaseHistoryEntry>, "releaseId"> & {
        readonly releaseId: string;
      },
    ): VibeReleaseHistoryEntry => {
      const { releaseId, ...rest } = overrides;
      return {
        releaseId: VibeReleaseId.make(releaseId),
        projectId: "proj-1" as ProjectId,
        baseBranch: "main",
        releaseVersion: "v0.1.10",
        status: "shipped",
        autoApproved: true,
        itemIds: [VibeItemId.make("item-1")],
        itemTitles: ["Shipped feature"],
        landedCommits: ["1111111111111111"],
        createdAt: "2026-12-10T10:00:00.000Z",
        shippedAt: "2026-12-10T10:05:00.000Z",
        deployStatus: null,
        deployThreadId: null,
        deploySummary: null,
        deployError: null,
        deployStartedAt: null,
        deployCompletedAt: null,
        deployFailureAcknowledgedAt: null,
        deployConfigured: true,
        ...rest,
      };
    };

    const r1Deployed = makeRelease({
      releaseId: "rel-1",
      releaseVersion: "v0.1.1",
      createdAt: "2026-12-10T10:00:00.000Z",
      shippedAt: "2026-12-10T10:05:00.000Z",
      deployStatus: "succeeded",
    });
    const r2Pending = makeRelease({
      releaseId: "rel-2",
      releaseVersion: "v0.1.2",
      createdAt: "2026-12-10T11:00:00.000Z",
      shippedAt: "2026-12-10T11:05:00.000Z",
      deployStatus: null,
    });
    const r3Pending = makeRelease({
      releaseId: "rel-3",
      releaseVersion: "v0.1.3",
      createdAt: "2026-12-10T12:00:00.000Z",
      shippedAt: "2026-12-10T12:05:00.000Z",
      deployStatus: null,
    });

    // Multiple undeployed releases land after a deployed one: picks newest + reports count (even unsorted).
    const multi = resolveVibePendingManualDeploy({
      board: manualBoard,
      recentReleases: [r2Pending, r1Deployed, r3Pending],
    });
    expect(multi?.latestRelease.releaseId).toBe("rel-3");
    expect(multi?.pendingCount).toBe(2);

    // Hidden in auto deploy mode.
    expect(
      resolveVibePendingManualDeploy({
        board: { ...manualBoard, deployMode: "auto" },
        recentReleases: [r3Pending],
      }),
    ).toBeNull();

    // Hidden when deploy is not configured on board or release.
    expect(
      resolveVibePendingManualDeploy({
        board: { ...manualBoard, deployWorkflowFiles: [], deployPrompt: "   " },
        recentReleases: [r3Pending],
      }),
    ).toBeNull();
    expect(
      resolveVibePendingManualDeploy({
        board: manualBoard,
        recentReleases: [makeRelease({ releaseId: "rel-unconf", deployConfigured: false })],
      }),
    ).toBeNull();

    // Works when configured via deployPrompt alone.
    expect(
      resolveVibePendingManualDeploy({
        board: { ...manualBoard, deployWorkflowFiles: [], deployPrompt: "Deploy to prod" },
        recentReleases: [r3Pending],
      })?.latestRelease.releaseId,
    ).toBe("rel-3");

    // Hidden when latest shipped release is already succeeded, running, queued, or failed.
    expect(
      resolveVibePendingManualDeploy({
        board: manualBoard,
        recentReleases: [r1Deployed],
      }),
    ).toBeNull();
    expect(
      resolveVibePendingManualDeploy({
        board: manualBoard,
        recentReleases: [
          makeRelease({
            releaseId: "rel-running",
            createdAt: "2026-12-10T13:00:00.000Z",
            shippedAt: "2026-12-10T13:05:00.000Z",
            deployStatus: "running",
          }),
          r3Pending,
        ],
      }),
    ).toBeNull();
    expect(
      resolveVibePendingManualDeploy({
        board: manualBoard,
        recentReleases: [
          makeRelease({
            releaseId: "rel-failed",
            createdAt: "2026-12-10T13:00:00.000Z",
            shippedAt: "2026-12-10T13:05:00.000Z",
            deployStatus: "failed",
          }),
          r3Pending,
        ],
      }),
    ).toBeNull();

    // Shown when a strictly newer undeployed release lands while an older release is still running.
    const newerWhileOlderRunning = resolveVibePendingManualDeploy({
      board: manualBoard,
      recentReleases: [
        r3Pending,
        makeRelease({
          releaseId: "rel-2-running",
          releaseVersion: "v0.1.2",
          createdAt: "2026-12-10T11:00:00.000Z",
          shippedAt: "2026-12-10T11:05:00.000Z",
          deployStatus: "running",
        }),
      ],
    });
    expect(newerWhileOlderRunning?.latestRelease.releaseId).toBe("rel-3");
    expect(newerWhileOlderRunning?.pendingCount).toBe(1);

    // A newer versionless release (no build changes, or recorded before versioning) is not
    // deployable: it neither shows as pending nor hides the older versioned release.
    const versionless = makeRelease({
      releaseId: "rel-versionless",
      releaseVersion: null,
      releaseVersionSkip: "no-build-changes",
      createdAt: "2026-12-10T13:00:00.000Z",
      shippedAt: "2026-12-10T13:05:00.000Z",
    });
    const behindVersionless = resolveVibePendingManualDeploy({
      board: manualBoard,
      recentReleases: [
        versionless,
        makeRelease({
          releaseId: "rel-legacy",
          releaseVersion: null,
          createdAt: "2026-12-10T12:30:00.000Z",
          shippedAt: "2026-12-10T12:35:00.000Z",
        }),
        r3Pending,
      ],
    });
    expect(behindVersionless?.latestRelease.releaseId).toBe("rel-3");
    expect(behindVersionless?.pendingCount).toBe(1);

    // Skips empty shipped releases with neither commits nor version, and skips shipping/cancelled releases.
    expect(
      resolveVibePendingManualDeploy({
        board: manualBoard,
        recentReleases: [
          makeRelease({
            releaseId: "rel-empty",
            releaseVersion: null,
            landedCommits: [],
          }),
        ],
      }),
    ).toBeNull();
    expect(
      resolveVibePendingManualDeploy({
        board: manualBoard,
        recentReleases: [
          makeRelease({
            releaseId: "rel-shipping",
            releaseVersion: "v0.1.4",
            status: "shipping",
            createdAt: "2026-12-10T13:00:00.000Z",
            shippedAt: null,
          }),
          r3Pending,
        ],
      })?.latestRelease.releaseId,
    ).toBe("rel-3");

    // Skips superseded/blocked releases, including a newer duplicate marked supersededByDeploy.
    expect(
      resolveVibePendingManualDeploy({
        board: manualBoard,
        recentReleases: [
          makeRelease({
            releaseId: "rel-superseded",
            supersededByDeploy: true,
          }),
        ],
      }),
    ).toBeNull();
    expect(
      resolveVibePendingManualDeploy({
        board: manualBoard,
        recentReleases: [
          makeRelease({
            releaseId: "rel-dup",
            releaseVersion: "v0.1.4",
            createdAt: "2026-12-10T13:00:00.000Z",
            shippedAt: "2026-12-10T13:05:00.000Z",
            supersededByDeploy: true,
          }),
          r3Pending,
        ],
      })?.latestRelease.releaseId,
    ).toBe("rel-3");
  });
});

describe("vibe curated tags", () => {
  it("defines default canonical tags without overlapping itemType or priority labels", () => {
    const metadataLabels = new Set<string>([...VIBE_ITEM_TYPES, ...VIBE_ITEM_PRIORITIES]);
    expect(VIBE_DEFAULT_TAGS.length).toBeGreaterThanOrEqual(8);
    expect(VIBE_DEFAULT_TAGS.length).toBeLessThanOrEqual(12);
    for (const tag of VIBE_DEFAULT_TAGS) {
      expect(metadataLabels.has(tag)).toBe(false);
    }
    expect(resolveVibeAllowedTags(null)).toEqual(VIBE_DEFAULT_TAGS);
    expect(resolveVibeAllowedTags(undefined)).toEqual(VIBE_DEFAULT_TAGS);
    expect(resolveVibeAllowedTags([])).toEqual(VIBE_DEFAULT_TAGS);
  });

  it("validates and normalizes board-level curated allowedTags", () => {
    expect(normalizeVibeAllowedTags([" Rendering ", "SHADERS", "rendering"])).toEqual({
      ok: true,
      tags: ["rendering", "shaders"],
    });
    expect(normalizeVibeAllowedTags([])).toMatchObject({ ok: false });
    expect(normalizeVibeAllowedTags(["  "])).toMatchObject({ ok: false });
    expect(normalizeVibeAllowedTags(["perf"])).toMatchObject({
      ok: false,
      detail: expect.stringContaining("itemType or priority"),
    });
    expect(normalizeVibeAllowedTags(["high"])).toMatchObject({
      ok: false,
      detail: expect.stringContaining("itemType or priority"),
    });
    expect(
      normalizeVibeAllowedTags(
        Array.from({ length: VIBE_MAX_ALLOWED_TAGS + 1 }, (_, i) => `t${i}`),
      ),
    ).toMatchObject({ ok: false });
  });

  it("maps case and safe aliases for agent tags while rejecting arbitrary or redundant tags", () => {
    expect(validateVibeAgentTags(["UI", "qa", "testing", "frontend"], null)).toEqual({
      ok: true,
      tags: ["ui", "testing"],
    });

    const rejectedRedundant = validateVibeAgentTags(["ui", "performance", "high"], null);
    expect(rejectedRedundant.ok).toBe(false);
    if (!rejectedRedundant.ok) {
      expect(rejectedRedundant.invalidTags).toEqual(["performance", "high"]);
      expect(rejectedRedundant.redundantTags).toEqual(["performance", "high"]);
      expect(rejectedRedundant.detail).toContain("itemType or priority");
      expect(rejectedRedundant.detail).toContain("ui, ux, mobile");
    }

    const rejectedArbitrary = validateVibeAgentTags(["collision", "hygiene", "constructor"], null);
    expect(rejectedArbitrary.ok).toBe(false);
    if (!rejectedArbitrary.ok) {
      expect(rejectedArbitrary.invalidTags).toEqual(["collision", "hygiene", "constructor"]);
      expect(rejectedArbitrary.redundantTags).toEqual([]);
    }

    // Custom board vocabulary only allows its own tags and does not alias to disabled default tags.
    expect(validateVibeAgentTags(["Rendering", "SHADERS"], ["rendering", "shaders"])).toEqual({
      ok: true,
      tags: ["rendering", "shaders"],
    });
    expect(validateVibeAgentTags(["qa"], ["rendering", "shaders"]).ok).toBe(false);
    // Explicit custom tag matching an alias key keeps its own identity.
    expect(validateVibeAgentTags(["qa"], ["qa", "rendering"])).toEqual({
      ok: true,
      tags: ["qa"],
    });
  });

  it("preserves legacy tags for human edits and accurately flags legacy tags", () => {
    expect(normalizeVibeHumanTags(["UI", "rendering", "ui"], null)).toEqual(["ui", "rendering"]);
    expect(isVibeTagAllowed("UI", null)).toBe(true);
    expect(isVibeTagAllowed("rendering", null)).toBe(false);
    expect(isVibeTagAllowed("rendering", ["rendering", "shaders"])).toBe(true);
    expect(vibeItemHasLegacyTags(["ui", "mobile"], null)).toBe(false);
    expect(vibeItemHasLegacyTags(["ui", "collision"], null)).toBe(true);
  });

  it("distinguishes explicit empty allowedTags from unset defaults in resolveUsableVibeAllowedTags", () => {
    expect(resolveUsableVibeAllowedTags(null)).toEqual(VIBE_DEFAULT_TAGS);
    expect(resolveUsableVibeAllowedTags(undefined)).toEqual(VIBE_DEFAULT_TAGS);
    expect(resolveUsableVibeAllowedTags([])).toEqual([]);
    expect(resolveUsableVibeAllowedTags(["  ", "perf", "high"])).toEqual([]);
    expect(resolveUsableVibeAllowedTags([" Rendering ", "perf", "SHADERS"])).toEqual([
      "rendering",
      "shaders",
    ]);
  });

  it("derives appropriate tags from default and custom allowed sets without inventing tags", () => {
    // Default board vocabulary: UI/mobile bug
    const uiTags = deriveVibeItemTags({
      title: "Fix mobile modal focus trap in dark theme",
      description: "Keyboard accessibility fails on narrow screen viewports.",
      itemType: "bug",
      allowedTags: null,
    });
    expect(uiTags.length).toBeGreaterThanOrEqual(1);
    expect(uiTags.length).toBeLessThanOrEqual(3);
    expect(uiTags).toContain("ui");
    expect(uiTags).toContain("mobile");

    // Default board vocabulary: deploy-recovery auth blocker
    const authBlocker = deriveVibeItemTags({
      title: "Deploy failed for release v1.2.3: OAuth login token expired",
      description: "Authentication credential expired during deploy.",
      kind: "deploy-recovery",
      failureCategory: "authentication",
      allowedTags: null,
    });
    expect(authBlocker).toContain("auth");
    expect(authBlocker).toContain("infra");

    // Custom board vocabulary only selects from custom tags, never inventing defaults
    const custom = deriveVibeItemTags({
      title: "Fix specular shader seam in terrain rendering",
      description: "Normal map seams appear on sloped chunks.",
      allowedTags: ["rendering", "shaders", "audio"],
    });
    expect(custom).toEqual(["rendering", "shaders"]);

    // Custom vocabulary with no direct keyword hit still derives a valid tag from the allowed list
    const customFallback = deriveVibeItemTags({
      title: "Adjust default retry backoff",
      description: "Tune backoff curve.",
      allowedTags: ["gameplay", "audio"],
    });
    expect(customFallback).toEqual(["gameplay"]);

    // Board with no usable tags returns [] gracefully without inventing tags
    expect(
      deriveVibeItemTags({
        title: "Urgent deploy blocker",
        description: "Production deploy failed.",
        kind: "deploy-recovery",
        failureCategory: "code",
        allowedTags: [],
      }),
    ).toEqual([]);
    expect(
      deriveVibeItemTags({
        title: "Urgent fix",
        description: "All configured tags are invalid reserved names.",
        allowedTags: ["perf", "high"],
      }),
    ).toEqual([]);
  });
});

describe("Vibe review accept cutoff", () => {
  const grade = [{ discipline: "Engineering", grade: "B+" as const, findings: "" }];
  const makeReview = (
    round: number,
    overrides: Partial<{
      readonly status: "running" | "paused" | "passed" | "failed" | "invalid";
      readonly grades: typeof grade;
      readonly createdAt: string;
      readonly completedAt: string | null;
    }> = {},
  ) => ({
    round,
    status: overrides.status ?? "failed",
    grades: overrides.grades ?? grade,
    createdAt: overrides.createdAt ?? `2026-12-10T10:0${round}:00.000Z`,
    completedAt:
      overrides.completedAt === undefined
        ? `2026-12-10T10:0${round}:30.000Z`
        : overrides.completedAt,
  });

  it("disallows reviews before or at reviewInvalidatedThroughRound and allows post-cutoff rounds", () => {
    const item = { reviewInvalidatedThroughRound: 3 };
    const r1 = makeReview(1, { status: "failed" });
    const r2 = makeReview(2, { status: "failed" });
    const r3 = makeReview(3, { status: "passed" });
    const r4 = makeReview(4, { status: "failed" });
    const r5 = makeReview(5, { status: "running", grades: [], completedAt: null });

    expect(isVibeReviewInvalidatedForAccept(item, r1)).toBe(true);
    expect(isVibeReviewInvalidatedForAccept(item, r2)).toBe(true);
    expect(isVibeReviewInvalidatedForAccept(item, r3)).toBe(true);
    expect(isVibeReviewInvalidatedForAccept(item, r4)).toBe(false);
    expect(isVibeReviewInvalidatedForAccept(item, r5)).toBe(false);

    expect(isVibeReviewAcceptable(item, r1)).toBe(false);
    expect(isVibeReviewAcceptable(item, r2)).toBe(false);
    expect(isVibeReviewAcceptable(item, r3)).toBe(false);
    expect(isVibeReviewAcceptable(item, r4)).toBe(true);
    expect(isVibeReviewAcceptable(item, r5)).toBe(false);

    expect(latestAcceptableVibeReview(item, [r1, r2, r3])).toBeNull();
    expect(latestAcceptableVibeReview(item, [r1, r2, r3, r4, r5])).toBe(r4);
  });

  it("falls back to deployRecovery.failedAt for items without a persisted round cutoff", () => {
    const item = {
      deployRecovery: {
        releaseId: "rel-1" as never,
        targetBranch: "main",
        deployThreadId: null,
        failedAt: "2026-12-10T10:03:30.000Z",
        manual: false,
      },
    };
    const beforeError = makeReview(1, {
      status: "passed",
      createdAt: "2026-12-10T10:02:00.000Z",
    });
    const afterError = makeReview(2, {
      status: "failed",
      createdAt: "2026-12-10T10:04:00.000Z",
    });
    const sameMsAsFailure = makeReview(2, {
      status: "failed",
      createdAt: "2026-12-10T10:03:30.000Z",
    });

    expect(isVibeReviewInvalidatedForAccept(item, beforeError)).toBe(true);
    expect(isVibeReviewAcceptable(item, beforeError)).toBe(false);
    expect(isVibeReviewAcceptable(item, afterError)).toBe(true);
    expect(isVibeReviewAcceptable(item, sameMsAsFailure)).toBe(true);
    expect(latestAcceptableVibeReview(item, [beforeError])).toBeNull();
    expect(latestAcceptableVibeReview(item, [beforeError, afterError])).toBe(afterError);
  });

  it("allows all completed graded reviews when no cutoff or deploy failure applies", () => {
    const item = { reviewInvalidatedThroughRound: null };
    const r1 = makeReview(1, { status: "failed" });
    const r2 = makeReview(2, { status: "paused" });
    const r3 = makeReview(3, { status: "invalid" });
    expect(isVibeReviewAcceptable(item, r1)).toBe(true);
    expect(isVibeReviewAcceptable(item, r2)).toBe(false);
    expect(isVibeReviewAcceptable(item, r3)).toBe(false);
    expect(latestAcceptableVibeReview(item, [r1, r2, r3])).toBe(r1);
  });

  it("accepts the round whose grades only wait for the computer, not the one before it", () => {
    const reviewing = { reviewInvalidatedThroughRound: null, status: "reviewing" as const };
    const item = { ...reviewing, computerWait: { since: "2026-12-10T10:00:00.000Z" } };
    const failed = makeReview(1, { status: "failed" });
    const graded = makeReview(2, { status: "running" });
    expect(latestAcceptableVibeReview(item, [failed, graded])).toBe(graded);
    expect(latestAcceptableVibeReview(reviewing, [failed, graded])).toBe(failed);
    expect(isVibeReviewAcceptable(item, { ...graded, grades: [] })).toBe(false);
    expect(isVibeReviewAcceptable(item, { ...graded, status: "invalid" })).toBe(false);
  });

  it("disallows accepting any review round while an item is merging or has mergePriority", () => {
    const r1 = makeReview(1, { status: "failed" });
    const r2 = makeReview(2, { status: "passed" });

    for (const blockedItem of [
      { reviewInvalidatedThroughRound: null, status: "merging" as const, mergePriority: false },
      { reviewInvalidatedThroughRound: null, status: "merging" as const, mergePriority: true },
      { reviewInvalidatedThroughRound: null, status: "working" as const, mergePriority: true },
      { reviewInvalidatedThroughRound: null, status: "reviewing" as const, mergePriority: true },
      {
        reviewInvalidatedThroughRound: null,
        status: "waiting-resource" as const,
        mergePriority: true,
      },
      { reviewInvalidatedThroughRound: null, status: "needs-you" as const, mergePriority: true },
      { reviewInvalidatedThroughRound: null, status: "queued" as const, mergePriority: true },
    ]) {
      expect(isVibeReviewAcceptable(blockedItem, r1)).toBe(false);
      expect(isVibeReviewAcceptable(blockedItem, r2)).toBe(false);
      expect(latestAcceptableVibeReview(blockedItem, [r1, r2])).toBeNull();
    }
  });
});

describe("Vibe item accept gating and outcome descriptions", () => {
  const baseItem = {
    status: "working" as const,
    attention: null,
    reviewRound: 1,
    submittedSummary: null,
    worktreePath: "/Users/me/worktrees/acme/vibe-demo",
    workspaceKind: "worktree" as const,
    branch: "vibe/demo",
    baseBranch: "main",
    mergePriority: false,
  };

  it("gates ineligible statuses, error states, and holds consistently", () => {
    expect(canAcceptVibeItem(baseItem)).toBe(true);
    expect(canAcceptVibeItem({ ...baseItem, status: "reviewing" })).toBe(true);
    expect(
      canAcceptVibeItem({
        ...baseItem,
        status: "needs-you",
        attention: { kind: "review-cap", message: "Reached limit", at: "2026-12-10T10:00:00.000Z" },
      }),
    ).toBe(true);
    // A release-gate retest is the owner's call: Accept as-is overrides the missing evidence.
    const retest = {
      ...baseItem,
      status: "needs-you" as const,
      attention: {
        kind: "merge-blocked" as const,
        message: `${VIBE_RELEASE_RETEST_PREFIX} Files in the worktree changed after the passing review.`,
        at: "2026-12-10T10:00:00.000Z",
      },
    };
    expect(isVibeReleaseRetestPause(retest.attention)).toBe(true);
    expect(canAcceptVibeItem(retest)).toBe(true);
    expect(
      isVibeReleaseRetestPause({ ...retest.attention, kind: "release-commit-blocked" as const }),
    ).toBe(false);
    expect(isVibeReleaseRetestPause(null)).toBe(false);

    for (const ineligible of [
      { ...baseItem, status: "queued" as const },
      { ...baseItem, status: "ready-to-release" as const },
      { ...baseItem, status: "merging" as const },
      { ...baseItem, status: "done" as const },
      {
        ...baseItem,
        status: "needs-you" as const,
        attention: {
          kind: "merge-blocked" as const,
          message: "Merge conflict",
          at: "2026-12-10T10:00:00.000Z",
        },
      },
      {
        ...baseItem,
        status: "needs-you" as const,
        worktreePath: null,
        attention: {
          kind: "setup-failed" as const,
          message: "Setup failed",
          at: "2026-12-10T10:00:00.000Z",
        },
      },
      {
        ...baseItem,
        status: "needs-you" as const,
        worktreePath: null,
        attention: {
          kind: "low-disk" as const,
          message: "Low disk",
          at: "2026-12-10T10:00:00.000Z",
        },
      },
      {
        ...baseItem,
        status: "needs-you" as const,
        reviewRound: 0,
        submittedSummary: null,
        worktreePath: null,
        attention: {
          kind: "dispatch-failed" as const,
          message: "Dispatch failed",
          at: "2026-12-10T10:00:00.000Z",
        },
      },
      { ...baseItem, status: "working" as const, mergePriority: true },
      { ...baseItem, status: "reviewing" as const, mergePriority: true },
      { ...baseItem, status: "waiting-resource" as const, mergePriority: true },
      { ...baseItem, status: "waiting-merge" as const, mergePriority: true },
      {
        ...baseItem,
        status: "needs-you" as const,
        mergePriority: true,
        attention: {
          kind: "review-cap" as const,
          message: "Reached limit",
          at: "2026-12-10T10:00:00.000Z",
        },
      },
      { ...baseItem, status: "queued" as const, mergePriority: true },
    ]) {
      expect(canAcceptVibeItem(ineligible)).toBe(false);
      expect(getVibeItemAcceptIneligibilityReason(ineligible)).toBeTruthy();
    }

    expect(getVibeItemAcceptIneligibilityReason({ ...baseItem, status: "merging" })).toContain(
      "already merging",
    );
    // One that only waits for its check has not started to merge.
    const waitingMerge = {
      ...baseItem,
      status: "merging" as const,
      computerWait: { since: "2026-12-10T10:00:00.000Z" },
    };
    expect(getVibeItemAcceptIneligibilityReason(waitingMerge)).toBeNull();
    expect(
      getVibeItemAcceptIneligibilityReason({ ...waitingMerge, mergePriority: true }),
    ).toContain("merge-priority blocker");

    for (const status of [
      "working",
      "reviewing",
      "waiting-resource",
      "waiting-merge",
      "needs-you",
      "queued",
    ] as const) {
      const reason = getVibeItemAcceptIneligibilityReason({
        ...baseItem,
        status,
        mergePriority: true,
      });
      expect(reason).toContain("merge-priority blocker");
    }

    expect(isVibeItemAcceptHeld(baseItem, "Blocker active")).toBe(true);
    expect(isVibeItemAcceptHeld({ status: "working", workspaceKind: "folder" }, "Blocker")).toBe(
      false,
    );
    expect(isVibeItemAcceptHeld({ status: "needs-you", workspaceKind: "folder" }, "Blocker")).toBe(
      true,
    );
  });

  it("describes snapshot reset, release destination, and live merge/deploy pipeline safety accurately", () => {
    const autoOutcome = describeVibeAcceptOutcome({
      item: baseItem,
      targetReview: {
        round: 2,
        reviewedCommit: "abcdef1234567890",
        grades: [{ discipline: "Code", grade: "B+", findings: "" }],
      },
      releaseApproval: "auto",
      targetBranch: "main",
      activeMergeCount: 2,
      activeDeployCount: 1,
    });
    expect(autoOutcome.willResetWorktree).toBe(true);
    expect(autoOutcome.willStopActiveTurn).toBe(true);
    expect(autoOutcome.snapshotSummary).toContain("abcdef12");
    expect(autoOutcome.destinationSummary).toContain("Safely queues behind 2 active merges");
    expect(autoOutcome.pipelineSafetySummary).toContain("2 active merges");
    expect(autoOutcome.pipelineSafetySummary).toContain("the active deployment");

    const manualOutcome = describeVibeAcceptOutcome({
      item: { ...baseItem, status: "needs-you" },
      targetReview: null,
      releaseApproval: "manual",
      targetBranch: "release/v1",
    });
    expect(manualOutcome.willResetWorktree).toBe(false);
    expect(manualOutcome.willStopActiveTurn).toBe(false);
    expect(manualOutcome.destinationSummary).toContain("Stages on vibe/demo");
    expect(manualOutcome.destinationSummary).toContain("release/v1");
  });

  it("describes accepting an item that only waits for the computer", () => {
    const computerWait = { since: "2026-12-10T10:00:00.000Z" };
    const outcome = (item: Partial<Parameters<typeof describeVibeAcceptOutcome>[0]["item"]>) =>
      describeVibeAcceptOutcome({
        item: { ...baseItem, computerWait, ...item },
        releaseApproval: "manual",
        targetBranch: "main",
      });
    // No turn runs, so none is stopped, unless one of its chats is still at work.
    expect(outcome({ status: "reviewing" }).willStopActiveTurn).toBe(false);
    expect(
      outcome({ status: "reviewing", computerWait: { ...computerWait, agentRunning: true } })
        .willStopActiveTurn,
    ).toBe(true);
    // Its merge was approved already, so it goes on merging on a board that asks first too.
    expect(outcome({ status: "merging" }).willAutoMerge).toBe(true);
    // The board counts it among its merges, but it does not queue behind itself.
    const queued = (activeMergeCount: number) =>
      describeVibeAcceptOutcome({
        item: { ...baseItem, computerWait, status: "merging" },
        targetBranch: "main",
        activeMergeCount,
      }).destinationSummary;
    expect(queued(1)).toBe("Queues for Auto-merge into main.");
    expect(queued(2)).toContain("behind the active merge");
    expect(outcome({ status: "reviewing" }).willAutoMerge).toBe(false);
  });
});

describe("vibeCheckLabel", () => {
  it("never labels a client-unverifiable runner receipt as attested", () => {
    const check = { criterion: "C1", kind: "execution", status: "passed" } as const;
    expect(vibeCheckLabel({ ...check, source: "runner" })).toBe(
      "C1 · Execution (runner receipt cited) · runner · passed",
    );
    expect(vibeCheckLabel({ ...check, source: "reviewer" })).toBe(
      "C1 · Execution (reviewer) · reviewer · passed",
    );
  });

  it("labels waived checks honestly without claiming execution", () => {
    expect(
      vibeCheckLabel({
        criterion: "C2",
        kind: "inspection",
        source: "reviewer",
        status: "waived",
      }),
    ).toBe("C2 · Waived · reviewer · waived");
    expect(
      vibeCheckLabel({
        criterion: "C3",
        kind: "execution",
        source: "reviewer",
        status: "waived",
      }),
    ).toBe("C3 · Waived · reviewer · waived");
  });
});

describe("Vibe chat inactive refusals", () => {
  it("reads the remedy back through a provider wrapper and drops the wrapper", () => {
    for (const remedy of ["retry", "wait", "ended"] as const) {
      const detail = formatVibeChatInactiveDetail(remedy, "Explanation.");
      expect(
        parseVibeChatInactiveDetail(
          `Provider rejected the request as invalid: Provider validation failed in ProviderService.startSession: ${detail}`,
        ),
      ).toEqual({ remedy, message: detail });
    }
  });

  it("ignores other failures and oversized text", () => {
    expect(
      parseVibeChatInactiveDetail(
        "Provider validation failed in ProviderService.startSession: Cannot verify Vibe process ownership.",
      ),
    ).toBeNull();
    const detail = formatVibeChatInactiveDetail("retry", "Explanation.");
    expect(parseVibeChatInactiveDetail("x".repeat(2000) + detail)).toBeNull();
  });

  it("maps only item-scoped workflow chats to their item", () => {
    expect(vibeItemIdForThread("vibe-review:item-1")).toBe("item-1");
    expect(vibeItemIdForThread("vibe-advisor:item-1")).toBe("item-1");
    expect(vibeItemIdForThread("vibe-item:item-1:3")).toBe("item-1");
    expect(vibeItemIdForThread("vibe-deploy:release-1")).toBeNull();
    expect(vibeItemIdForThread("vibe-review:")).toBeNull();
    expect(vibeItemIdForThread("thread-1")).toBeNull();
  });
});

describe("resolveVibeThreadRole", () => {
  it("resolves plain workflow role labels from Vibe thread ID prefixes", () => {
    expect(resolveVibeThreadRole("vibe-item:abc")).toEqual({
      role: "builder",
      label: "Builder chat",
      shortLabel: "Builder",
    });
    expect(resolveVibeThreadRole("vibe-advisor:abc")).toEqual({
      role: "advisor",
      label: "Advisor chat",
      shortLabel: "Advisor",
    });
    expect(resolveVibeThreadRole("vibe-review:abc")).toEqual({
      role: "reviewer",
      label: "Review chat",
      shortLabel: "Review",
    });
    expect(resolveVibeThreadRole("vibe-release:abc")).toEqual({
      role: "release",
      label: "Merge chat",
      shortLabel: "Merge",
    });
    expect(resolveVibeThreadRole("vibe-deploy:abc")).toEqual({
      role: "deploy",
      label: "Deploy chat",
      shortLabel: "Deploy",
    });
    expect(resolveVibeThreadRole("vibe-intake:abc")?.shortLabel).toBe("Auto-route");
    expect(resolveVibeThreadRole("vibe-tag:abc")?.shortLabel).toBe("Auto-tag");
    expect(resolveVibeThreadRole("regular-thread-1")).toBeNull();
    expect(resolveVibeThreadRole(null)).toBeNull();
  });
});

describe("resolveVibeItemWorkflowChats", () => {
  const itemId = VibeItemId.make("item-1");
  const baseItem = {
    itemId,
    status: "working" as const,
    workerThreadId: ThreadId.make("vibe-item:1"),
    advisorThreadId: null,
    releaseThreadId: null,
    attention: null,
  };

  it("returns all workflow chats in stage order and selects primary chat by status", () => {
    const result = resolveVibeItemWorkflowChats({
      item: {
        ...baseItem,
        status: "reviewing",
        advisorThreadId: ThreadId.make("vibe-advisor:1"),
        releaseThreadId: ThreadId.make("vibe-release:1"),
      },
      reviews: [
        { round: 1, reviewerThreadId: ThreadId.make("vibe-review:r1"), status: "failed" },
        { round: 2, reviewerThreadId: ThreadId.make("vibe-review:r2"), status: "running" },
      ],
      recentReleases: [
        {
          releaseId: VibeReleaseId.make("rel-1"),
          itemIds: [itemId],
          deployThreadId: ThreadId.make("vibe-deploy:1"),
          deployStatus: "succeeded",
          createdAt: "2026-12-10T00:00:00.000Z",
          shippedAt: "2026-12-10T00:05:00.000Z",
        },
      ],
    });

    expect(result.chats.map((c) => [c.role, c.threadId, c.detail, c.active])).toEqual([
      ["builder", "vibe-item:1", undefined, false],
      ["advisor", "vibe-advisor:1", undefined, false],
      ["reviewer", "vibe-review:r2", "R2", true],
      ["release", "vibe-release:1", undefined, false],
      ["deploy", "vibe-deploy:1", undefined, false],
    ]);
    expect(result.primaryChat?.role).toBe("reviewer");
    expect(result.primaryChat?.threadId).toBe("vibe-review:r2");
  });

  it("prioritizes Release chat when merging or merge-blocked and Deploy chat on active/failed deploy", () => {
    const merging = resolveVibeItemWorkflowChats({
      item: {
        ...baseItem,
        status: "merging",
        releaseThreadId: ThreadId.make("vibe-release:2"),
      },
    });
    expect(merging.primaryChat?.role).toBe("release");
    expect(merging.primaryChat?.active).toBe(true);

    const mergeBlocked = resolveVibeItemWorkflowChats({
      item: {
        ...baseItem,
        status: "needs-you",
        releaseThreadId: ThreadId.make("vibe-release:2"),
        attention: {
          kind: "merge-blocked",
          message: "Merge blocked",
          at: "2026-12-10T00:00:00.000Z",
        },
      },
    });
    expect(mergeBlocked.primaryChat?.role).toBe("release");

    const doneFailedDeploy = resolveVibeItemWorkflowChats({
      item: {
        ...baseItem,
        status: "done",
        releaseThreadId: ThreadId.make("vibe-release:2"),
      },
      recentReleases: [
        {
          releaseId: VibeReleaseId.make("rel-2"),
          itemIds: [itemId],
          deployThreadId: ThreadId.make("vibe-deploy:2"),
          deployStatus: "failed",
          createdAt: "2026-12-10T00:00:00.000Z",
          shippedAt: "2026-12-10T00:05:00.000Z",
        },
      ],
    });
    expect(doneFailedDeploy.primaryChat?.role).toBe("deploy");
  });

  it("omits deploy recovery chat while capacityHold is active and deduplicates threads", () => {
    const held = resolveVibeItemWorkflowChats({
      item: {
        ...baseItem,
        status: "needs-you",
        deployRecovery: {
          releaseId: VibeReleaseId.make("rel-3"),
          targetBranch: "main",
          deployThreadId: ThreadId.make("vibe-deploy:held"),
          failedAt: "2026-12-10T00:00:00.000Z",
          manual: true,
          capacityHold: true,
        },
      },
    });
    expect(held.chats.map((c) => c.role)).toEqual(["builder"]);
  });

  it("never exposes a Review chat link when reviewerThreadExists is false and falls back primaryChat to builder", () => {
    const pendingFirstRound = resolveVibeItemWorkflowChats({
      item: {
        ...baseItem,
        status: "reviewing",
      },
      reviews: [
        {
          round: 1,
          reviewerThreadId: ThreadId.make("vibe-review:pending-r1"),
          reviewerThreadExists: false,
          status: "running",
        },
      ],
    });
    expect(pendingFirstRound.chats.map((c) => c.role)).toEqual(["builder"]);
    expect(pendingFirstRound.primaryChat?.role).toBe("builder");

    const pendingSecondRound = resolveVibeItemWorkflowChats({
      item: {
        ...baseItem,
        status: "reviewing",
      },
      reviews: [
        {
          round: 1,
          reviewerThreadId: ThreadId.make("vibe-review:r1"),
          reviewerThreadExists: true,
          status: "failed",
        },
        {
          round: 2,
          reviewerThreadId: ThreadId.make("vibe-review:pending-r2"),
          reviewerThreadExists: false,
          status: "running",
        },
      ],
    });
    expect(pendingSecondRound.chats.map((c) => [c.role, c.threadId, c.active])).toEqual([
      ["builder", "vibe-item:1", false],
      ["reviewer", "vibe-review:r1", false],
    ]);
    expect(pendingSecondRound.primaryChat?.role).toBe("builder");

    const abandonedWhileWorking = resolveVibeItemWorkflowChats({
      item: {
        ...baseItem,
        status: "working",
      },
      reviews: [
        {
          round: 1,
          reviewerThreadId: ThreadId.make("vibe-review:abandoned-r1"),
          reviewerThreadExists: false,
          status: "invalid",
        },
      ],
    });
    expect(abandonedWhileWorking.chats.map((c) => c.role)).toEqual(["builder"]);
    expect(abandonedWhileWorking.primaryChat?.role).toBe("builder");
  });

  it("keeps Reviewer waiting-resource cards in In review with the active Review chat link", () => {
    const reviewerWaitingItem = {
      ...baseItem,
      status: "waiting-resource" as const,
      resourceWait: {
        resource: VibeHostResourceName.make("GPU"),
        position: NonNegativeInt.make(1),
        state: "waiting" as const,
        amount: NonNegativeInt.make(50),
        unit: "percent" as const,
        role: "reviewer" as const,
        requestedAt: "2026-12-28T10:00:00.000Z",
        grantedAt: null,
      },
    };
    const runningReview = {
      round: 2,
      reviewerThreadId: ThreadId.make("vibe-review:item-1"),
      reviewerThreadExists: true,
      status: "running" as const,
    };

    expect(isVibeReviewerResourceWait(reviewerWaitingItem, [runningReview])).toBe(true);
    expect(vibeColumnForItem(reviewerWaitingItem, [runningReview])).toBe("in-review");

    const chats = resolveVibeItemWorkflowChats({
      item: reviewerWaitingItem,
      reviews: [runningReview],
    });
    expect(chats.primaryChat?.role).toBe("reviewer");
    expect(chats.primaryChat?.threadId).toBe("vibe-review:item-1");
    expect(chats.primaryChat?.active).toBe(true);

    // Pre-start Reviewer wait before chat exists stays in In review without a broken Review chat link.
    const preStart = resolveVibeItemWorkflowChats({
      item: reviewerWaitingItem,
      reviews: [{ ...runningReview, reviewerThreadExists: false }],
    });
    expect(preStart.chats.some((c) => c.role === "reviewer")).toBe(false);
    expect(preStart.primaryChat?.role).toBe("builder");

    // Builder resource wait stays in In progress with Builder chat as primary.
    const builderWaitingItem = {
      ...baseItem,
      status: "waiting-resource" as const,
      resourceWait: {
        ...reviewerWaitingItem.resourceWait,
        role: "builder" as const,
      },
    };
    expect(isVibeReviewerResourceWait(builderWaitingItem)).toBe(false);
    expect(vibeColumnForItem(builderWaitingItem)).toBe("in-progress");
    expect(
      resolveVibeItemWorkflowChats({ item: builderWaitingItem, reviews: [] }).primaryChat?.role,
    ).toBe("builder");
  });

  it("resolves unique release chats for release history entries", () => {
    const item2 = VibeItemId.make("item-2");
    const itemsById = new Map([
      [itemId, { itemId, title: "Fix header", releaseThreadId: ThreadId.make("vibe-release:1") }],
      [
        item2,
        { itemId: item2, title: "Fix cards", releaseThreadId: ThreadId.make("vibe-release:1") },
      ],
    ]);
    expect(resolveVibeReleaseItemChats({ itemIds: [itemId, item2], itemsById })).toEqual([
      { itemId, itemTitle: "Fix header", releaseThreadId: "vibe-release:1" },
    ]);
  });
});

describe("waiting-merge status and labels", () => {
  it("places waiting-merge items in In progress without holding an agent slot", () => {
    expect(vibeColumnForStatus("waiting-merge")).toBe("in-progress");
    expect(vibeItemHoldsAgentSlot("waiting-merge")).toBe(false);
    expect(vibeItemReservesAgentCapacity({ status: "waiting-merge" })).toBe(false);
  });

  it("says who or what a ticket waits for, and why, in one line", () => {
    const label = (
      target: VibeItemWait["target"],
      sentence: string | null = "ten scans are still running",
      state: VibeItemWait["state"] = "waiting",
    ) => formatVibeWaitLabel({ target, sentence, state }, () => "Mon 9:00");
    const chat = {
      kind: "chat",
      threadId: ThreadId.make("chat-1"),
      title: "Test results",
    } as const;
    expect(label(chat)).toBe("Waiting for Test results chat: ten scans are still running");
    expect(label({ ...chat, title: "Planning chat", computer: "Studio Mac" }, null)).toBe(
      "Waiting for Planning chat on Studio Mac",
    );
    expect(label({ kind: "time", at: "2026-06-02T09:00:00.000Z" })).toBe(
      "Waiting until Mon 9:00: ten scans are still running",
    );
    expect(label({ kind: "item", itemId: VibeItemId.make("B"), title: "Add login" }, null)).toBe(
      "Waiting for Add login to merge",
    );
    expect(label(chat, null, "ready")).toBe("The wait is over · next slot");
    // A target a newer server sends still reads as a sentence.
    expect(label({ kind: "robot" } as never, null)).toBe("Waiting for something else");
    expect(formatVibeActor({ kind: "builder" }, "you")).toBe("the Builder");
  });

  it("formats merge wait badge labels for waiting and ready resolutions", () => {
    expect(formatVibeMergeWaitLabel(null)).toBe("Waiting on merge");
    expect(
      formatVibeMergeWaitLabel({
        targetItemTitle: "Shared API schema",
        state: "waiting",
        resolution: null,
      }),
    ).toBe("Waiting on Shared API schema to merge");
    expect(
      formatVibeMergeWaitLabel({
        targetItemTitle: "Shared API schema",
        state: "ready",
        resolution: "merged",
      }),
    ).toBe("Shared API schema merged · next slot");
    expect(
      formatVibeMergeWaitLabel({
        targetItemTitle: "Shared API schema",
        state: "ready",
        resolution: "deleted",
      }),
    ).toBe("Shared API schema deleted · next slot");
    expect(
      formatVibeMergeWaitLabel({
        targetItemTitle: "Shared API schema",
        state: "ready",
        resolution: "cancelled",
      }),
    ).toBe("Shared API schema cancelled · next slot");
    expect(
      formatVibeMergeWaitLabel({
        targetItemTitle: "Shared API schema",
        state: "ready",
        resolution: "cleared",
      }),
    ).toBe("Merge wait cleared · next slot");
  });
});

describe("unknown future VibeItemStatus fallbacks", () => {
  it("recognizes known statuses and treats future statuses as unknown", () => {
    expect(isKnownVibeItemStatus("waiting-merge")).toBe(true);
    expect(isKnownVibeItemStatus("working")).toBe(true);
    expect(isKnownVibeItemStatus("waiting-deploy")).toBe(false);
    expect(isKnownVibeItemStatus("staging_approval")).toBe(false);
  });

  it("maps unknown future statuses to In progress without reserving an agent slot", () => {
    expect(vibeColumnForStatus("waiting-deploy")).toBe("in-progress");
    expect(vibeItemHoldsAgentSlot("waiting-deploy")).toBe(false);
    expect(vibeItemReservesAgentCapacity({ status: "waiting-deploy" })).toBe(false);
  });

  it("formats readable fallback labels for known and unknown statuses", () => {
    expect(formatVibeItemStatusLabel("done")).toBe("Staged");
    expect(formatVibeItemStatusLabel("waiting-merge")).toBe("Waiting");
    expect(formatVibeItemStatusLabel("waiting-deploy")).toBe("Waiting deploy");
    expect(formatVibeItemStatusLabel("staging_approval")).toBe("Staging approval");
    expect(formatVibeItemStatusLabel("v2:canary-check")).toBe("V2 canary check");
    expect(formatVibeItemStatusLabel("---")).toBe("Unknown status");
  });

  it("uses Staged terminology for done-status accept reasons and accept outcome copy", () => {
    expect(
      getVibeItemAcceptIneligibilityReason({
        status: "done",
        attention: null,
        reviewRound: 1,
        submittedSummary: null,
        worktreePath: null,
        mergePriority: false,
      }),
    ).toBe("This item is already staged.");

    const folderOutcome = describeVibeAcceptOutcome({
      item: {
        status: "working",
        workspaceKind: "folder",
        branch: null,
        baseBranch: null,
      },
    });
    expect(folderOutcome.snapshotSummary).toContain("marks the current workspace state Staged.");
    expect(folderOutcome.destinationSummary).toBe("Moves this item straight to Staged.");
    expect(folderOutcome.buttonTooltip).toContain("move to Staged");

    const manualWorktreeOutcome = describeVibeAcceptOutcome({
      item: {
        status: "working",
        workspaceKind: "worktree",
        branch: "vibe/demo-feature",
        baseBranch: "main",
      },
      releaseApproval: "manual",
      targetBranch: "main",
    });
    expect(manualWorktreeOutcome.destinationSummary).toBe(
      "Stages on vibe/demo-feature in the Staged lane (Ready to merge) until you merge into main from Merge.",
    );
    expect(formatVibeItemStatusLabel("ready-to-release")).toBe("Ready to merge");
    expect(
      isVibeReleaseRetestPause({ kind: "merge-blocked", message: "Retest before merge. C1" }),
    ).toBe(true);
    expect(
      isVibeReleaseRetestPause({ kind: "merge-blocked", message: "Retest before release. C1" }),
    ).toBe(true);
  });

  it("blocks direct Accept and review-round acceptance for unrecognized future statuses", () => {
    const unknownItem = {
      status: "waiting-deploy",
      attention: null,
      reviewRound: 1,
      submittedSummary: "Done",
      worktreePath: "/Users/me/wt",
      mergePriority: false,
      reviewInvalidatedThroughRound: null,
    };
    expect(canAcceptVibeItem(unknownItem)).toBe(false);
    expect(getVibeItemAcceptIneligibilityReason(unknownItem)).toContain('"waiting-deploy"');
    expect(
      isVibeReviewAcceptable(unknownItem, {
        round: 1,
        status: "failed",
        grades: graded("A-"),
        createdAt: "2026-12-14T10:00:00.000Z",
        completedAt: "2026-12-14T10:05:00.000Z",
      }),
    ).toBe(false);
  });
});

describe("resolveVibeThreadRole board steering support", () => {
  it("resolves vibe-steer thread IDs as Steering chat", () => {
    expect(resolveVibeThreadRole("vibe-steer:proj-acme:abc123")).toEqual({
      role: "steer",
      label: "Steering chat",
      shortLabel: "Steer",
    });
  });
});

describe("resolveVibeFastMode", () => {
  it("uses the item override, else the board default, else standard", () => {
    expect(resolveVibeFastMode({ fastMode: true }, { fastMode: false })).toBe(true);
    expect(resolveVibeFastMode({ fastMode: false }, { fastMode: true })).toBe(false);
    expect(resolveVibeFastMode({ fastMode: null }, { fastMode: true })).toBe(true);
    expect(resolveVibeFastMode({}, { fastMode: false })).toBe(false);
    expect(resolveVibeFastMode({}, null)).toBe(false);
  });
});

describe("vibe merge-priority board hold", () => {
  const now = "2026-12-16T10:00:00.000Z" as NonNullable<VibeItem["completedAt"]>;
  const resolution = {
    source: "release-kickback",
    targetBranch: "main",
    conflictFiles: ["src/a.ts"],
    reviewedCommit: "0123456789abcdef0123456789abcdef01234567",
    detail: "Resolve the import conflict.",
    since: now,
  } satisfies NonNullable<VibeItem["mergeResolution"]>;
  const item = (itemId: string, overrides: Partial<VibeItem>) =>
    ({
      itemId: VibeItemId.make(itemId),
      status: "queued",
      attention: null,
      mergePriority: false,
      ...overrides,
    }) as unknown as VibeItem;

  it("holds the board in every status a stopped merge can sit in, whatever stopped it", () => {
    for (const status of VIBE_BOARD_HOLDING_STATUSES) {
      expect(vibeItemHoldsBoard({ status, mergePriority: true })).toBe(true);
      expect(vibeItemHoldsBoard({ status, mergePriority: false })).toBe(false);
    }
    expect(vibeItemHoldsBoard({ status: "waiting-merge", mergePriority: true })).toBe(false);
    expect(vibeItemHoldsBoard({ status: "done", mergePriority: true })).toBe(false);
    for (const kind of ["dispatch-failed", "turn-failed", "merge-blocked", "review-cap"] as const) {
      const stopped = item("stopped", {
        status: "needs-you",
        mergePriority: true,
        mergeResolution: resolution,
        attention: { kind, message: "Stopped.", at: now },
      });
      expect(vibeActivationBlocker([item("other", {}), stopped])?.itemId).toBe("stopped");
    }
  });

  it("prefers a running holder, then a queued one, then a stopped one", () => {
    const stopped = item("stopped", {
      status: "needs-you",
      mergePriority: true,
      attention: { kind: "turn-failed", message: "Provider error.", at: now },
    });
    const queued = item("queued", { mergePriority: true });
    const waiting = item("waiting", { status: "waiting-resource", mergePriority: true });
    expect(vibeActivationBlocker([stopped, queued, waiting])?.itemId).toBe("waiting");
    expect(vibeActivationBlocker([stopped, queued])?.itemId).toBe("queued");
    expect(vibeActivationBlocker([stopped])?.itemId).toBe("stopped");
  });

  it("offers every hold decision on a stopped merge, and a vetoed one no longer holds", () => {
    const held = {
      status: "needs-you",
      attention: { kind: "turn-failed", message: "Provider error.", at: now },
      mergePriority: true,
      mergeResolution: resolution,
    } satisfies Pick<VibeItem, "status" | "attention" | "mergePriority" | "mergeResolution">;
    for (const decision of ["escalate", "cancel", "veto", "reinstate"] as const) {
      expect(vibeHoldDecisionRefusal(held, decision)).toBeNull();
    }
    expect(vibeHoldDecisionRefusal({ ...held, status: "working" }, "veto")).toBe(
      "Move it back to Queue first.",
    );
    const vetoed = {
      ...held,
      mergePriority: false,
      mergeResolution: { ...resolution, holdVetoedAt: now },
    };
    expect(vibeItemHoldVetoed(vetoed)).toBe(true);
    expect(vibeItemHoldVetoedAt(vetoed)).toBe(now);
    expect(vibeHoldStaleToken(vetoed)).toBe(now);
    expect(vibeHoldDecisionRefusal(vetoed, "reinstate")).toBeNull();
    // A resolution that never held the board can only go back to a normal round.
    const ordinary = { ...held, mergePriority: false };
    expect(vibeHoldDecisionRefusal(ordinary, "cancel")).toBeNull();
    expect(vibeHoldDecisionRefusal(ordinary, "veto")).toBe("This item does not hold the board.");
    expect(vibeHoldDecisionRefusal(ordinary, "escalate")).toBe(
      "This item does not hold the board.",
    );
    expect(vibeActivationBlocker([item("vetoed", vetoed)])).toBe(undefined);
  });
});

describe("resolveVibeManualDeployBannerState", () => {
  const baseBoard = {
    deployMode: "manual" as const,
    deployWorkflowFiles: ["scripts/deploy.sh"],
    deployPrompt: null,
    targetBranch: "main",
  };
  const makeRelease = (
    id: string,
    version: string,
    shippedAt: string,
    overrides: Partial<VibeReleaseHistoryEntry> = {},
  ): VibeReleaseHistoryEntry => ({
    releaseId: VibeReleaseId.make(id),
    projectId: "proj-1" as ProjectId,
    baseBranch: "main",
    releaseVersion: version,
    status: "shipped",
    autoApproved: true,
    itemIds: [VibeItemId.make("item-1")],
    itemTitles: ["Shipped feature"],
    landedCommits: ["1111111111111111"],
    createdAt: shippedAt,
    shippedAt,
    deployStatus: null,
    deployThreadId: null,
    deploySummary: null,
    deployError: null,
    deployStartedAt: null,
    deployCompletedAt: null,
    deployFailureAcknowledgedAt: null,
    deployConfigured: true,
    ...overrides,
  });

  it("returns ready, queued, and running states for manual deploy boards and hides once deployed", () => {
    const r1 = makeRelease("rel-1", "v0.1.1", "2026-12-18T10:00:00.000Z");
    const r2 = makeRelease("rel-2", "v0.1.2", "2026-12-18T11:00:00.000Z");

    const ready = resolveVibeManualDeployBannerState({
      board: baseBoard,
      recentReleases: [r2, r1],
      repositoryRoot: "/repo",
    });
    expect(ready?.status).toBe("ready");
    expect(ready?.latestRelease.releaseId).toBe(r2.releaseId);
    expect(ready?.pendingCount).toBe(2);

    const queued = resolveVibeManualDeployBannerState({
      board: baseBoard,
      recentReleases: [{ ...r2, deployStatus: "queued" }, r1],
      repositoryRoot: "/repo",
    });
    expect(queued?.status).toBe("queued");
    expect(queued?.latestRelease.releaseId).toBe(r2.releaseId);
    expect(queued?.pendingCount).toBe(2);

    const running = resolveVibeManualDeployBannerState({
      board: baseBoard,
      recentReleases: [
        { ...r2, deployStatus: "running", deployThreadId: ThreadId.make("t-1") },
        r1,
      ],
      repositoryRoot: "/repo",
    });
    expect(running?.status).toBe("running");
    expect(running?.latestRelease.deployThreadId).toBe("t-1");

    expect(
      resolveVibeManualDeployBannerState(
        {
          board: baseBoard,
          recentReleases: [{ ...r2, deployStatus: "running" }, r1],
          repositoryRoot: "/repo",
        },
        { includeActive: false },
      ),
    ).toBeNull();

    expect(
      resolveVibeManualDeployBannerState({
        board: baseBoard,
        recentReleases: [
          { ...r2, deployStatus: "succeeded" },
          { ...r1, supersededByDeploy: true },
        ],
        repositoryRoot: "/repo",
      }),
    ).toBeNull();

    expect(
      resolveVibeManualDeployBannerState({
        board: { ...baseBoard, deployMode: "auto" },
        recentReleases: [r2],
        repositoryRoot: "/repo",
      }),
    ).toBeNull();
  });

  it("treats repaired failed deploys as cleared alerts and resolves the calm post-repair deploy banner", () => {
    const failedRepaired = makeRelease("rel-1", "v0.1.1", "2026-12-27T09:50:00.000Z", {
      deployStatus: "failed",
      deployError: "Build failed",
      deployCompletedAt: "2026-12-27T09:53:00.000Z",
      deployFailureRepairedAt: "2026-12-27T10:14:00.000Z",
    });
    const failedUnrepaired = makeRelease("rel-2", "v0.1.2", "2026-12-27T09:55:00.000Z", {
      baseBranch: "staging",
      deployStatus: "failed",
      deployError: "Staging failed",
      deployCompletedAt: "2026-12-27T09:56:00.000Z",
    });

    expect(hasUnacknowledgedDeployFailure(failedRepaired)).toBe(false);
    expect(hasUnacknowledgedDeployFailure(failedUnrepaired)).toBe(true);

    const calm = resolveVibeRepairedDeployBannerState({
      board: baseBoard,
      recentReleases: [failedUnrepaired, failedRepaired],
      repositoryRoot: "/repo",
    });
    expect(calm?.repairedRelease.releaseId).toBe(failedRepaired.releaseId);
    expect(calm?.targetRelease.releaseId).toBe(failedRepaired.releaseId);
    expect(calm?.pendingTargetCount).toBe(1);

    // A newer undeployed shipped release on the same target becomes the Deploy button target.
    const newerUndeployed = makeRelease("rel-3", "v0.1.3", "2026-12-27T10:20:00.000Z");
    const withNewer = resolveVibeRepairedDeployBannerState({
      board: baseBoard,
      recentReleases: [newerUndeployed, failedRepaired],
      repositoryRoot: "/repo",
    });
    expect(withNewer?.repairedRelease.releaseId).toBe(failedRepaired.releaseId);
    expect(withNewer?.targetRelease.releaseId).toBe(newerUndeployed.releaseId);

    // Queueing a newer deploy on that target ends the calm state.
    expect(
      resolveVibeRepairedDeployBannerState({
        board: baseBoard,
        recentReleases: [{ ...newerUndeployed, deployStatus: "queued" }, failedRepaired],
        repositoryRoot: "/repo",
      }),
    ).toBeNull();

    // A newer deploy failing on that target also ends the calm state (red alert replaces it).
    expect(
      resolveVibeRepairedDeployBannerState({
        board: baseBoard,
        recentReleases: [{ ...newerUndeployed, deployStatus: "failed" }, failedRepaired],
        repositoryRoot: "/repo",
      }),
    ).toBeNull();

    // Retrying the repaired release itself (queued or failed again without repair) ends the calm state.
    expect(
      resolveVibeRepairedDeployBannerState({
        board: baseBoard,
        recentReleases: [
          { ...failedRepaired, deployStatus: "failed", deployFailureRepairedAt: null },
        ],
        repositoryRoot: "/repo",
      }),
    ).toBeNull();
  });
});

describe("merges held on purpose", () => {
  const at = "2026-06-01T12:00:00.000Z";
  const label = (
    condition: VibeMergeAfter["condition"],
    status: VibeItem["status"] = "ready-to-release",
    fields: Partial<VibeMergeAfter> = {},
  ) =>
    formatVibeMergeAfterLabel(
      { status, mergeAfter: { condition, mergeWhenMet: false, setAt: at, ...fields } },
      () => "Mon 28 Dec, 09:00",
    );
  const targets = (...states: ReadonlyArray<"waiting" | "landed" | "gone">) =>
    ({
      kind: "items",
      targets: states.map((state, index) => ({
        itemId: VibeItemId.make(`item-${index}`),
        title: ["Add shared schema", "Add the parser", "Add the form"][index] ?? "More",
        state,
      })),
    }) as const;

  it("says in one line what holds the merge", () => {
    expect(label(targets("waiting"))).toBe("Merges after Add shared schema");
    expect(label(targets("landed", "waiting"))).toBe("Merges after Add the parser");
    expect(label(targets("waiting", "waiting"))).toBe(
      "Merges after Add shared schema and Add the parser",
    );
    expect(label(targets("waiting", "waiting", "waiting"))).toBe(
      "Merges after Add shared schema and 2 others",
    );
    expect(label(targets("gone", "waiting"))).toBe("Merge held: Add shared schema will not land");
    expect(label({ kind: "time", at })).toBe("Merges Mon 28 Dec, 09:00");
    expect(label({ kind: "release" })).toBe("Merge held until released");
    expect(label({ kind: "release" }, "reviewing", { metAt: at })).toBe(
      "Merges once its review passes",
    );
    // A kind this version does not know.
    expect(label({ kind: "season" } as never)).toBe("Merge held");
  });

  it("knows a contained ticket while it waits, and once it needs the owner", () => {
    const target = { itemId: VibeItemId.make("item-0"), title: "Add shared schema" } as const;
    const landed = { commit: "a".repeat(40), branch: "main" };
    const waiting = { kind: "contained", target: { ...target, state: "waiting" } } as const;
    const checking = {
      kind: "contained",
      target: { ...target, state: "landed" },
      landed,
    } as const;
    expect(label(waiting, "queued")).toBe("Contained in Add shared schema");
    expect(label(checking)).toBe(
      "Contained in Add shared schema, which landed. Checking its commits",
    );
    expect(label({ ...checking, checkFailed: { at, attempts: 1 } })).toBe(
      "Contained in Add shared schema, which landed. Git could not check it yet",
    );
    expect(
      label({ kind: "contained", target: { ...target, state: "gone" } }, "needs-you", {
        brokenAt: at,
      }),
    ).toBe("Contained in Add shared schema, which will not land");
    expect(label(checking, "needs-you", { brokenAt: at })).toBe(
      "Contained in Add shared schema, which landed. This one was not closed",
    );

    const mark = { condition: checking, mergeWhenMet: false, setAt: at };
    expect(isVibeContained({ mergeAfter: mark })).toBe(true);
    expect(isVibeContained({ mergeAfter: { ...mark, condition: { kind: "release" } } })).toBe(
      false,
    );
    expect(isVibeContained({})).toBe(false);
    const stopped = (resumeStatus: "queued" | "merging", brokenAt = at) => ({
      status: "needs-you" as const,
      attention: { kind: "merge-blocked" as const, message: "Part is missing.", at, resumeStatus },
      mergeAfter: { ...mark, brokenAt },
    });
    expect(isVibeContained(stopped("queued"))).toBe(false);
    expect(isVibeContainedUnreviewedBroken(stopped("queued"))).toBe(true);
    expect(isVibeContainedUnreviewedBroken(stopped("merging"))).toBe(false);
    // A later stop is about something else.
    expect(isVibeContainedUnreviewedBroken(stopped("queued", "2026-06-01T11:00:00.000Z"))).toBe(
      false,
    );

    const queued = {
      status: "queued",
      workspaceKind: "worktree",
      worktreePath: "/repo/a",
    } as const;
    expect(vibeItemCanReset(queued)).toBe(true);
    expect(vibeItemCanReset({ ...queued, mergeAfter: mark })).toBe(false);
  });

  it("only requeues a paused ticket whose pause has no answer of its own", () => {
    type Ticket = Parameters<typeof vibeItemCanRequeue>[0];
    const paused = (kind: string, fields: Partial<Ticket> = {}) =>
      ({
        status: "needs-you",
        attention: { kind, message: "Stopped.", at },
        mergedCommit: null,
        ...fields,
      }) as Ticket;
    expect(vibeItemCanRequeue(paused("no-submit"))).toBe(true);
    expect(vibeItemCanRequeue(paused("merge-blocked"))).toBe(true);
    expect(vibeItemCanRequeue(paused("owner-question"))).toBe(false);
    expect(vibeItemCanRequeue(paused("reviewer-edited"))).toBe(false);
    expect(vibeItemCanRequeue(paused("no-submit", { status: "queued" }))).toBe(false);
    expect(vibeItemCanRequeue(paused("no-submit", { attention: null }))).toBe(false);
  });

  it("says why a ticket cannot be marked as contained in another one", () => {
    type Ticket = Parameters<typeof vibeContainedInRefusal>[0];
    const queued: Ticket = {
      status: "queued",
      attention: null,
      mergePriority: false,
      workspaceKind: null,
      mergedCommit: null,
    };
    const refusal = (fields: Partial<Ticket>) => vibeContainedInRefusal({ ...queued, ...fields });
    const attention = (kind: string, fields = {}) =>
      ({
        status: "needs-you",
        attention: { kind, message: "Stopped.", at, ...fields },
      }) as Partial<Ticket>;
    const mergeAfter = (condition: VibeMergeAfter["condition"]) => ({
      mergeAfter: { condition, mergeWhenMet: false, setAt: at },
    });
    const target = { itemId: VibeItemId.make("item-0"), title: "Add shared schema" } as const;

    for (const fields of [
      {},
      { status: "ready-to-release", workspaceKind: "worktree" },
      attention("merge-blocked"),
      attention("no-progress"),
      // Another ticket can be named instead.
      mergeAfter({ kind: "contained", target: { ...target, state: "waiting" } }),
    ] as ReadonlyArray<Partial<Ticket>>) {
      expect(refusal(fields)).toBeNull();
    }
    for (const [fields, reason] of [
      [{ status: "done" }, "already merged or done"],
      [{ workspaceKind: "folder" }, "without a Git branch"],
      [{ schedule: { type: "once" } }, "runs on a schedule"],
      [mergeAfter({ kind: "release" }), "Lift the hold first"],
      [{ mergeGroup: { groupId: "group-1", members: [], setAt: at } }, "Undo that group first"],
      [{ status: "merging" }, "Cancel its merge first"],
      [{ status: "working" }, "Move it back to Queue first"],
      [{ status: "reviewing" }, "Move it back to Queue first"],
      [{ status: "waiting-merge" }, "Move it back to Queue first"],
      [attention("reviewer-edit-cancelled"), "was given up"],
      [attention("owner-question"), "Answer the question"],
      [attention("reviewer-edited"), "Resolve the paused checkout first"],
    ] as unknown as ReadonlyArray<readonly [Partial<Ticket>, string]>) {
      expect(refusal(fields)).toContain(reason);
    }
  });

  it("names the tickets it merges together with", () => {
    const grouped = (count: number, merging?: boolean) =>
      formatVibeMergeGroupLabel({
        itemId: VibeItemId.make("item-0"),
        mergeGroup: {
          groupId: VibeMergeGroupId.make("group-1"),
          members: ["Show the new field", "Add shared schema", "Add the parser", "Add the form"]
            .slice(0, count)
            .map((title, index) => ({
              itemId: VibeItemId.make(`item-${index}`),
              title,
              ready: true,
            })),
          setAt: at,
          ...(merging ? { merging } : {}),
        },
      });
    expect(grouped(2)).toBe("Merges together with Add shared schema");
    expect(grouped(3)).toBe("Merges together with Add shared schema and Add the parser");
    expect(grouped(4, true)).toBe("Merging together with Add shared schema and 2 others");
  });

  it("names who stopped a merge, and still knows merges cancelled before that was kept", () => {
    const stopped = (message: string, stoppedBy?: VibeActor) =>
      isVibeMergeCancelled({
        status: "needs-you",
        attention: { kind: "merge-blocked", message, at, ...(stoppedBy ? { stoppedBy } : {}) },
      });
    const chat: VibeActor = {
      kind: "chat",
      threadId: ThreadId.make("chat-1"),
      title: "Plan the spring release",
    };
    expect(formatVibeMergeStopped({ kind: "owner" }, "main")).toMatch(
      /^You cancelled the merge into main\. Nothing landed\./u,
    );
    expect(formatVibeMergeStopped(chat, "main")).toMatch(
      /^The chat "Plan the spring release" stopped the merge into main\. Nothing landed\./u,
    );
    expect(formatVibeMergeStopped({ ...chat, title: null }, "main")).toMatch(
      /^Another chat stopped the merge into main\./u,
    );
    expect(stopped(formatVibeMergeStopped(chat, "main"), chat)).toBe(true);
    expect(stopped("You cancelled the merge into main. Nothing landed.")).toBe(true);
    expect(stopped("The merge conflicted.")).toBe(false);
  });
});

describe("priority resource allocation order", () => {
  type Ranked = Parameters<typeof vibeAllocationRank>[0];
  const item = (patch: Partial<Ranked> = {}): Ranked => ({
    status: "queued",
    mergePriority: false,
    mergeResolution: null,
    ...patch,
  });
  const rank = (
    allocated: boolean,
    priority: VibeItem["priority"] = null,
    patch: Partial<Ranked> = {},
  ) => vibeAllocationRank(item({ priorityResourceAllocation: allocated, priority, ...patch }));
  const at = "2026-12-28T12:00:00.000Z";
  const recovery: NonNullable<VibeItem["deployRecovery"]> = {
    releaseId: VibeReleaseId.make("release"),
    targetBranch: "main",
    deployThreadId: null,
    failedAt: at,
    manual: false,
  };
  const resolution: NonNullable<VibeItem["mergeResolution"]> = {
    source: "release-kickback",
    targetBranch: "main",
    conflictFiles: [],
    reviewedCommit: null,
    detail: null,
    since: at,
  };
  const heldMerge: NonNullable<VibeItem["mergeAfter"]> = {
    condition: { kind: "time", at },
    mergeWhenMet: false,
    setAt: at,
  };
  const mergeBlocker = item({ mergePriority: true, mergeResolution: resolution });
  const deployBlocker = item({ mergePriority: true, deployRecovery: recovery });

  it("puts allocated tickets first, then sorts by ticket priority", () => {
    const line = [
      rank(false, "blocker"),
      rank(true, "low"),
      rank(true),
      rank(false, "low"),
      rank(false),
      rank(true, "medium"),
      rank(true, "high"),
      rank(true, "blocker"),
    ].toSorted(compareVibeAllocationRank);
    expect(line.map(({ allocated, priority }) => [allocated, priority])).toEqual([
      [true, "blocker"],
      [true, "high"],
      [true, "medium"],
      [true, "low"],
      [true, null],
      [false, "blocker"],
      // Among ordinary tickets, no priority still counts as medium.
      [false, null],
      [false, "low"],
    ]);
    const schedule = { kind: "interval" as const, everyMinutes: 60, priority: true };
    expect(vibeAllocationRank(item({ schedule }))).toEqual({
      blocker: null,
      allocated: true,
      priority: null,
    });
  });

  it("puts a board's blocker ahead of every other ticket, whatever its own priority", () => {
    for (const blocker of [mergeBlocker, deployBlocker]) {
      for (const status of VIBE_BOARD_HOLDING_STATUSES) {
        const first = vibeAllocationRank({ ...blocker, status, priority: "low" });
        expect(vibeGoesFirst(first)).toBe(true);
        for (const other of [rank(true, "blocker"), rank(true), rank(false, "blocker")]) {
          expect(compareVibeAllocationRank(first, other)).toBeLessThan(0);
          expect(vibeAllocationOutranks(first, other)).toBe(true);
          expect(vibeAllocationOutranks(other, first)).toBe(false);
        }
      }
    }
    expect(vibeBoardBlockerKind(mergeBlocker)).toBe("merge");
    expect(vibeBoardBlockerKind(deployBlocker)).toBe("deploy");
    // The ticket's own setting is left alone: the owner can still see that it is off.
    expect(vibeAllocationRank(mergeBlocker).allocated).toBe(false);
  });

  it("ranks two blockers equal, so neither takes from the other", () => {
    const merge = vibeAllocationRank({ ...mergeBlocker, priority: "low" });
    const deploy = vibeAllocationRank({
      ...deployBlocker,
      priority: "blocker",
      priorityResourceAllocation: true,
    });
    expect(compareVibeAllocationRank(merge, deploy)).toBe(0);
    expect(vibeAllocationOutranks(merge, deploy)).toBe(false);
    expect(vibeAllocationOutranks(deploy, merge)).toBe(false);
  });

  it("drops the top place as soon as the hold ends or has nothing to run", () => {
    const ended: ReadonlyArray<Ranked> = [
      { ...mergeBlocker, mergePriority: false },
      { ...mergeBlocker, status: "merged" },
      { ...mergeBlocker, status: "cancelled" },
      { ...mergeBlocker, mergeResolution: { ...resolution, holdVetoedAt: at } },
      { ...mergeBlocker, mergeResolution: { ...resolution, holdStoppedAt: at } },
      { ...deployBlocker, deployRecovery: { ...recovery, holdVetoedAt: at } },
      { ...deployBlocker, deployRecovery: { ...recovery, holdStoppedAt: at } },
      { ...deployBlocker, deployRecovery: { ...recovery, capacityHold: true } },
      { ...deployBlocker, deployRecovery: { ...recovery, targetBranch: null } },
      { ...mergeBlocker, mergeAfter: heldMerge },
    ];
    for (const ticket of ended) {
      expect(vibeAllocationRank(ticket).blocker).toBeNull();
      expect(compareVibeAllocationRank(rank(true, "low"), vibeAllocationRank(ticket))).toBeLessThan(
        0,
      );
    }
    // The owner's own setting still counts once the hold is gone.
    expect(
      vibeGoesFirst(vibeAllocationRank({ ...ended[0]!, priorityResourceAllocation: true })),
    ).toBe(true);
  });

  it("lets a ticket take over only from one it strictly outranks", () => {
    expect(vibeAllocationOutranks(rank(true, "low"), rank(false, "blocker"))).toBe(true);
    expect(vibeAllocationOutranks(rank(true, "high"), rank(true, "medium"))).toBe(true);
    expect(vibeAllocationOutranks(rank(true, "high"), rank(true, "high"))).toBe(false);
    expect(vibeAllocationOutranks(rank(true, "low"), rank(true))).toBe(true);
    expect(vibeAllocationOutranks(rank(true), rank(true, "low"))).toBe(false);
    expect(vibeAllocationOutranks(rank(true), rank(true))).toBe(false);
    expect(vibeAllocationOutranks(rank(true, "low"), rank(true, "high"))).toBe(false);
    expect(vibeAllocationOutranks(rank(false, "blocker"), rank(false, "low"))).toBe(false);
  });
});

describe("worktree space wording", () => {
  const MiB = 1024 ** 2;
  const GB = 1024 ** 3;

  it("describes shared, nearly private, very little, zero and unknown private sizes", () => {
    expect(describeVibeWorktreeFreed({ bytes: 0 })).toEqual({
      amount: "0 B",
      frees: "frees 0 B",
      note: null,
      folderSize: null,
      bytes: 0,
    });

    expect(describeVibeWorktreeFreed({ bytes: 75 * GB })).toEqual({
      amount: "up to 75 GB",
      frees: "frees up to 75 GB",
      note: "Files shared with other copies stay in use, so it can be less.",
      folderSize: null,
      bytes: 75 * GB,
    });

    expect(describeVibeWorktreeFreed({ bytes: 75 * GB, privateBytes: 68 * GB })).toEqual({
      amount: "about 68 GB",
      frees: "frees about 68 GB",
      note: null,
      folderSize: null,
      bytes: 68 * GB,
    });

    expect(
      describeVibeWorktreeFreed({ bytes: 75 * GB, privateBytes: 68 * GB, count: 2, unmeasured: 1 }),
    ).toEqual({
      amount: "at least 68 GB",
      frees: "frees at least 68 GB",
      note: null,
      folderSize: null,
      bytes: 68 * GB,
    });

    expect(describeVibeWorktreeFreed({ bytes: 75 * GB, privateBytes: 11 * GB })).toEqual({
      amount: "at least 11 GB",
      frees: "frees at least 11 GB",
      note: "The folder is 75 GB, but most of it is shared with other copies.",
      folderSize: "75 GB",
      bytes: 11 * GB,
    });

    expect(describeVibeWorktreeFreed({ bytes: 75 * GB, privateBytes: 50 * GB })).toEqual({
      amount: "at least 50 GB",
      frees: "frees at least 50 GB",
      note: "The folder is 75 GB, but part of it is shared with other copies.",
      folderSize: "75 GB",
      bytes: 50 * GB,
    });

    expect(describeVibeWorktreeFreed({ bytes: 10 * GB, privateBytes: 512 * 1024 })).toEqual({
      amount: "very little",
      frees: "may free very little",
      note: "The folder is 10 GB, but most of it is shared with other copies.",
      folderSize: "10 GB",
      bytes: 512 * 1024,
    });

    expect(describeVibeSpaceCameBack(11.2 * GB)).toBe("About 11.2 GB of disk space came back.");
    expect(describeVibeUnmeasured(2, 0)).toBeNull();
    expect(describeVibeUnmeasured(1, 1)).toBe("Its size isn't known yet.");
    expect(describeVibeUnmeasured(3, 3)).toBe("Their sizes aren't known yet.");
    expect(describeVibeUnmeasured(3, 1)).toBe("1 size isn't known yet.");
    expect(describeVibeUnmeasured(3, 2)).toBe("2 sizes aren't known yet.");
  });

  it("totals mixed known, unknown and unmeasured worktrees without overpromising", () => {
    const mixed = sumVibeWorktreeSpace([
      { bytes: 75 * GB, privateBytes: 11 * GB },
      { bytes: 25 * GB, privateBytes: undefined },
    ]);
    expect(mixed).toEqual({
      count: 2,
      bytes: 100 * GB,
      privateBytes: 11 * GB,
      partial: true,
      unmeasured: 0,
    });
    expect(describeVibeWorktreeFreed(mixed)).toEqual({
      amount: "at least 11 GB",
      frees: "frees at least 11 GB",
      note: "The folders are 100 GB together, and some of that may be shared with other copies.",
      folderSize: "100 GB",
      bytes: 11 * GB,
    });

    const tinyKnownPlusUnknown = sumVibeWorktreeSpace([
      { bytes: 10 * GB, privateBytes: MiB - 1 },
      { bytes: 20 * GB, privateBytes: null },
    ]);
    expect(tinyKnownPlusUnknown.privateBytes).toBeUndefined();
    expect(describeVibeWorktreeFreed(tinyKnownPlusUnknown).amount).toBe("up to 30 GB");

    const allUnmeasured = sumVibeWorktreeSpace([{ bytes: null }, { bytes: null }]);
    expect(allUnmeasured).toEqual({ count: 2, bytes: 0, unmeasured: 2 });

    const withUnmeasured = sumVibeWorktreeSpace([
      { bytes: 75 * GB, privateBytes: 11 * GB },
      { bytes: null },
    ]);
    expect(describeVibeWorktreeFreed(withUnmeasured)).toEqual({
      amount: "at least 11 GB",
      frees: "frees at least 11 GB",
      note: "The measured folder is 75 GB, but most of it is shared with other copies.",
      folderSize: "75 GB",
      bytes: 11 * GB,
    });
  });
});

describe("describeVibeFinishedWorktrees", () => {
  const GB = 1024 ** 3;
  const line = (count: number, gb: number, unmeasured = 0, privateGb?: number) =>
    describeVibeFinishedWorktrees({
      count,
      bytes: gb * GB,
      ...(privateGb === undefined ? {} : { privateBytes: privateGb * GB }),
      unmeasured,
    });

  it("gives what removing finished worktrees frees, and uses up to when private size is unknown", () => {
    expect(line(3, 52)).toBe(
      "3 finished tickets still have worktrees here. Removing them frees up to 52 GB.",
    );
    expect(line(1, 4.5)).toBe(
      "1 finished ticket still has a worktree here. Removing it frees up to 4.50 GB.",
    );
    expect(line(3, 75, 0, 11)).toBe(
      "3 finished tickets still have worktrees here. Removing them frees at least 11 GB.",
    );
    expect(line(2, 10, 0, 9.5)).toBe(
      "2 finished tickets still have worktrees here. Removing them frees about 9.50 GB.",
    );
    expect(line(1, 10, 0, 0)).toBe(
      "1 finished ticket still has a worktree here. Removing it may free very little.",
    );
  });

  it("says when sizes are missing from the total", () => {
    expect(line(3, 40, 1)).toBe(
      "3 finished tickets still have worktrees here. Removing them frees up to 40 GB. 1 size isn't known yet.",
    );
    expect(line(4, 40, 2, 40)).toBe(
      "4 finished tickets still have worktrees here. Removing them frees at least 40 GB. 2 sizes aren't known yet.",
    );
    expect(line(3, 0, 3)).toBe(
      "3 finished tickets still have worktrees here. Their sizes aren't known yet.",
    );
    expect(line(1, 0, 1)).toBe(
      "1 finished ticket still has a worktree here. Its size isn't known yet.",
    );
  });
});

describe("usage pauses", () => {
  it.each([
    ["usage-limit", "Builder paused on a usage limit. Switch the Builder model.", "builder"],
    ["usage-limit", "Advisor paused on a usage limit: try at 3pm", "advisor"],
    ["usage-limit", "Reviewer paused on provider usage limit: 429", "reviewer"],
    ["usage-limit", "Merge Agent paused on provider usage limit: 429", "release"],
    ["usage-limit", "Release Agent paused on provider usage limit: 429", "release"],
    ["usage-limit", "Something else ran out.", null],
    ["dispatch-failed", "The provider reported a usage or credit limit. Switch it.", "builder"],
    ["dispatch-failed", "The reviewer reported a usage or credit limit.", "reviewer"],
    ["dispatch-failed", "The builder timed out while starting its provider.", null],
    ["turn-failed", "Builder paused on a usage limit.", null],
  ] as const)("reads the role that ran out from %s: %s", (kind, message, role) => {
    expect(vibeUsagePauseRole({ kind, message })).toBe(role);
  });

  it("covers the same account and model, and whatever it cannot tell apart", () => {
    const account = (id: string) => ProviderInstanceId.make(id);
    const paused = { instanceId: account("claude"), model: "opus" };
    expect(vibeUsagePauseCovers(paused, { ...paused })).toBe(true);
    expect(vibeUsagePauseCovers(paused, { ...paused, model: "sonnet" })).toBe(false);
    expect(vibeUsagePauseCovers(paused, { ...paused, instanceId: account("claude-2") })).toBe(
      false,
    );
    expect(vibeUsagePauseCovers({ ...paused, model: null }, { ...paused, model: "x" })).toBe(true);
    expect(vibeUsagePauseCovers({ instanceId: null, model: null }, paused)).toBe(true);
    expect(vibeUsagePauseCovers(paused, null)).toBe(true);
  });
});
