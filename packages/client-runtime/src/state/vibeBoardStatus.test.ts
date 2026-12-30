import { VibeItemId, type VibeItemStatus, type VibeWorkspaceKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  countActiveVibeAgentsFromItems,
  countVibeWorkingItems,
  countActiveVibeAgentsFromSummary,
  formatVibeBoardDisplayStatusTitle,
  resolveVibeBoardDisplayStatus,
  vibeOverviewPriorityRank,
} from "./vibeBoardStatus.ts";

describe("countActiveVibeAgentsFromSummary", () => {
  it("sums working, reviewing, and merging counts and clamps negative values", () => {
    expect(
      countActiveVibeAgentsFromSummary({ working: 1, reviewing: 1, merging: 1, needsYou: 2 }),
    ).toBe(5);
    expect(countActiveVibeAgentsFromSummary({ working: 0, reviewing: 0 })).toBe(0);
    expect(countActiveVibeAgentsFromSummary({ working: 2, reviewing: 1 })).toBe(3);
    expect(countActiveVibeAgentsFromSummary({ working: 1, reviewing: 1, merging: 2 })).toBe(4);
    expect(countActiveVibeAgentsFromSummary({ working: -1, reviewing: 2, merging: -3 })).toBe(2);
  });

  it("leaves out merged recoveries that only wait for their deploy", () => {
    const counts = { working: 1, reviewing: 0, needsYou: 2 };
    expect(countActiveVibeAgentsFromSummary({ ...counts, awaitingRedeploy: 1 })).toBe(2);
    // A stale subset never cancels out other work.
    expect(countActiveVibeAgentsFromSummary({ ...counts, awaitingRedeploy: 5 })).toBe(1);
  });

  it("leaves out tickets that only wait for the computer", () => {
    const counts = { working: 1, reviewing: 2, needsYou: 1 };
    expect(countActiveVibeAgentsFromSummary({ ...counts, awaitingComputer: 2 })).toBe(2);
    // A stale subset never cancels out other work.
    expect(countActiveVibeAgentsFromSummary({ ...counts, awaitingComputer: 9 })).toBe(1);
  });

  it("sanitizes non-finite and fractional counts independently without wiping out the sibling count", () => {
    expect(countActiveVibeAgentsFromSummary({ working: Number.NaN, reviewing: 2 })).toBe(2);
    expect(
      countActiveVibeAgentsFromSummary({
        working: 3,
        reviewing: Number.POSITIVE_INFINITY,
        merging: 1,
      }),
    ).toBe(4);
    expect(
      countActiveVibeAgentsFromSummary({
        working: Number.NEGATIVE_INFINITY,
        reviewing: Number.NaN,
        merging: Number.NaN,
      }),
    ).toBe(0);
    expect(countActiveVibeAgentsFromSummary({ working: 1.9, reviewing: 2.4, merging: 1.8 })).toBe(
      4,
    );
  });
});

const slotItem = (
  id: string,
  status: VibeItemStatus,
  workspaceKind: VibeWorkspaceKind | null = "worktree",
) => ({ itemId: VibeItemId.make(id), status, workspaceKind });

describe("countActiveVibeAgentsFromItems", () => {
  it("counts only items that hold an agent slot (working, reviewing, merging, needs-you)", () => {
    const statuses: ReadonlyArray<VibeItemStatus> = [
      "queued",
      "working",
      "waiting-resource",
      "waiting-merge",
      "waiting-deploy",
      "reviewing",
      "ready-to-release",
      "merging",
      "done",
      "needs-you",
    ];
    expect(
      countActiveVibeAgentsFromItems(
        statuses.map((status, index) => slotItem(`i${index}`, status)),
      ),
    ).toBe(4);
  });

  it("returns 0 when no items reserve capacity", () => {
    const statuses: ReadonlyArray<VibeItemStatus> = [
      "queued",
      "waiting-resource",
      "waiting-merge",
      "waiting-deploy",
      "ready-to-release",
      "done",
    ];
    expect(
      countActiveVibeAgentsFromItems(
        statuses.map((status, index) => slotItem(`i${index}`, status)),
      ),
    ).toBe(0);
    expect(countActiveVibeAgentsFromItems([])).toBe(0);
  });

  it("leaves out worktree merges parked behind another item's hold", () => {
    const items = [
      slotItem("blocker", "queued"),
      slotItem("parked-a", "merging"),
      slotItem("parked-b", "merging"),
      slotItem("folder", "merging", "folder"),
      slotItem("running", "working"),
    ];
    expect(countActiveVibeAgentsFromItems(items)).toBe(4);
    expect(countActiveVibeAgentsFromItems(items, VibeItemId.make("blocker"))).toBe(2);
    // A parked merge whose Release Agent is still running keeps its slot.
    expect(
      countActiveVibeAgentsFromItems(
        [...items, { ...slotItem("auditing", "merging"), releaseAuditRunning: true }],
        VibeItemId.make("blocker"),
      ),
    ).toBe(3);
    // The blocker's own merge still takes its slot.
    expect(
      countActiveVibeAgentsFromItems(
        [slotItem("blocker", "merging"), slotItem("parked-a", "merging")],
        VibeItemId.make("blocker"),
      ),
    ).toBe(1);
  });
});

describe("resolveVibeBoardDisplayStatus", () => {
  it("returns Idle when scheduler is enabled (running) but 0 agents are active", () => {
    expect(
      resolveVibeBoardDisplayStatus({
        boardStatus: "running",
        activeAgents: 0,
      }),
    ).toEqual({
      kind: "idle",
      label: "Idle",
      isSchedulerEnabled: true,
      activeAgents: 0,
      activeDeployCount: 0,
      isDraining: false,
    });
  });

  it("returns Idle for an uninitialized board (null or undefined) instead of Paused", () => {
    expect(
      resolveVibeBoardDisplayStatus({
        boardStatus: null,
        activeAgents: 0,
      }),
    ).toEqual({
      kind: "idle",
      label: "Idle",
      isSchedulerEnabled: true,
      activeAgents: 0,
      activeDeployCount: 0,
      isDraining: false,
    });

    expect(
      resolveVibeBoardDisplayStatus({
        boardStatus: undefined,
        activeAgents: 0,
      }).kind,
    ).toBe("idle");
  });

  it("returns Running only when scheduler is enabled and at least one agent is active", () => {
    expect(
      resolveVibeBoardDisplayStatus({
        boardStatus: "running",
        activeAgents: 2,
      }),
    ).toEqual({
      kind: "running",
      label: "Running",
      isSchedulerEnabled: true,
      activeAgents: 2,
      activeDeployCount: 0,
      isDraining: false,
    });
  });

  it("returns Paused (not draining) when board is explicitly paused with 0 active agents", () => {
    expect(
      resolveVibeBoardDisplayStatus({
        boardStatus: "paused",
        activeAgents: 0,
      }),
    ).toEqual({
      kind: "paused",
      label: "Paused",
      isSchedulerEnabled: false,
      activeAgents: 0,
      activeDeployCount: 0,
      isDraining: false,
    });
  });

  it("returns Pausing with isDraining=true when board is paused while agents are still finishing", () => {
    expect(
      resolveVibeBoardDisplayStatus({
        boardStatus: "paused",
        activeAgents: 1,
      }),
    ).toEqual({
      kind: "paused",
      label: "Pausing",
      isSchedulerEnabled: false,
      activeAgents: 1,
      activeDeployCount: 0,
      isDraining: true,
    });
  });

  it("returns Deploying whenever a release deployment is active, with or without item agents", () => {
    expect(
      resolveVibeBoardDisplayStatus({
        boardStatus: "running",
        activeAgents: 0,
        activeDeployCount: 1,
      }),
    ).toEqual({
      kind: "deploying",
      label: "Deploying",
      isSchedulerEnabled: true,
      activeAgents: 0,
      activeDeployCount: 1,
      isDraining: false,
    });

    expect(
      resolveVibeBoardDisplayStatus({
        boardStatus: "running",
        activeAgents: 2,
        activeDeployCount: 2,
      }),
    ).toEqual({
      kind: "deploying",
      label: "Deploying",
      isSchedulerEnabled: true,
      activeAgents: 2,
      activeDeployCount: 2,
      isDraining: false,
    });

    expect(
      resolveVibeBoardDisplayStatus({
        boardStatus: "paused",
        activeAgents: 1,
        activeDeployCount: 1,
      }),
    ).toEqual({
      kind: "deploying",
      label: "Deploying",
      isSchedulerEnabled: false,
      activeAgents: 1,
      activeDeployCount: 1,
      isDraining: true,
    });
  });

  it("sanitizes negative or non-finite activeAgents and activeDeployCount inputs", () => {
    expect(
      resolveVibeBoardDisplayStatus({
        boardStatus: "running",
        activeAgents: -3,
        activeDeployCount: -2,
      }).kind,
    ).toBe("idle");

    expect(
      resolveVibeBoardDisplayStatus({
        boardStatus: "running",
        activeAgents: Number.NaN,
        activeDeployCount: Number.POSITIVE_INFINITY,
      }).kind,
    ).toBe("idle");
  });
});

describe("formatVibeBoardDisplayStatusTitle", () => {
  it("describes deploying, running, idle, paused, and draining states clearly", () => {
    expect(
      formatVibeBoardDisplayStatusTitle(
        resolveVibeBoardDisplayStatus({
          boardStatus: "running",
          activeAgents: 0,
          activeDeployCount: 1,
        }),
      ),
    ).toBe("Deploying — 1 deployment queued or running");

    expect(
      formatVibeBoardDisplayStatusTitle(
        resolveVibeBoardDisplayStatus({
          boardStatus: "running",
          activeAgents: 2,
          activeDeployCount: 1,
        }),
      ),
    ).toBe("Deploying — 1 deployment queued or running, 2 active agents running");

    expect(
      formatVibeBoardDisplayStatusTitle(
        resolveVibeBoardDisplayStatus({
          boardStatus: "paused",
          activeAgents: 0,
          activeDeployCount: 2,
        }),
      ),
    ).toBe("Deploying — 2 deployments queued or running (board is paused)");

    expect(
      formatVibeBoardDisplayStatusTitle(
        resolveVibeBoardDisplayStatus({
          boardStatus: "paused",
          activeAgents: 1,
          activeDeployCount: 1,
        }),
      ),
    ).toBe(
      "Deploying — 1 deployment queued or running (board is paused — 1 active agent finishing)",
    );

    expect(
      formatVibeBoardDisplayStatusTitle(
        resolveVibeBoardDisplayStatus({ boardStatus: "running", activeAgents: 1 }),
      ),
    ).toBe("1 active agent running");

    expect(
      formatVibeBoardDisplayStatusTitle(
        resolveVibeBoardDisplayStatus({ boardStatus: "running", activeAgents: 3 }),
      ),
    ).toBe("3 active agents running");

    expect(
      formatVibeBoardDisplayStatusTitle(
        resolveVibeBoardDisplayStatus({ boardStatus: "running", activeAgents: 0 }),
      ),
    ).toBe("Board is enabled and idle — no active agents");

    expect(
      formatVibeBoardDisplayStatusTitle(
        resolveVibeBoardDisplayStatus({ boardStatus: "paused", activeAgents: 0 }),
      ),
    ).toBe("Board is paused — queued items will not start automatically");

    expect(
      formatVibeBoardDisplayStatusTitle(
        resolveVibeBoardDisplayStatus({ boardStatus: "paused", activeAgents: 2 }),
      ),
    ).toBe("Board is paused — 2 active agents finishing");
  });
});

describe("vibeOverviewPriorityRank", () => {
  it("ranks deploying, active, needs-you, and ready-to-release boards highest (rank 0)", () => {
    const deploying = resolveVibeBoardDisplayStatus({
      boardStatus: "paused",
      activeAgents: 0,
      activeDeployCount: 1,
    });
    const running = resolveVibeBoardDisplayStatus({ boardStatus: "running", activeAgents: 1 });
    const draining = resolveVibeBoardDisplayStatus({ boardStatus: "paused", activeAgents: 1 });
    const idle = resolveVibeBoardDisplayStatus({ boardStatus: "running", activeAgents: 0 });

    expect(
      vibeOverviewPriorityRank({
        displayStatus: deploying,
        needsYou: 0,
        readyToRelease: 0,
        queued: 0,
        done: 0,
        tokens30d: 0,
      }),
    ).toBe(0);

    expect(
      vibeOverviewPriorityRank({
        displayStatus: running,
        needsYou: 0,
        readyToRelease: 0,
        queued: 0,
        done: 0,
        tokens30d: 0,
      }),
    ).toBe(0);

    expect(
      vibeOverviewPriorityRank({
        displayStatus: draining,
        needsYou: 0,
        readyToRelease: 0,
        queued: 0,
        done: 0,
        tokens30d: 0,
      }),
    ).toBe(0);

    expect(
      vibeOverviewPriorityRank({
        displayStatus: idle,
        needsYou: 1,
        readyToRelease: 0,
        queued: 0,
        done: 0,
        tokens30d: 0,
      }),
    ).toBe(0);

    expect(
      vibeOverviewPriorityRank({
        displayStatus: idle,
        needsYou: 0,
        readyToRelease: 2,
        queued: 0,
        done: 0,
        tokens30d: 0,
      }),
    ).toBe(0);
  });

  it("does not promote an empty enabled board or a loading board ahead of a project with 30d token usage", () => {
    const emptyEnabledBoard = vibeOverviewPriorityRank({
      displayStatus: resolveVibeBoardDisplayStatus({ boardStatus: "running", activeAgents: 0 }),
      needsYou: 0,
      readyToRelease: 0,
      queued: 0,
      done: 0,
      tokens30d: 0,
    });
    const loadingBoard = vibeOverviewPriorityRank({
      displayStatus: null,
      needsYou: 0,
      readyToRelease: 0,
      queued: 0,
      done: 0,
      tokens30d: 0,
    });
    const activeNonVibeProject = vibeOverviewPriorityRank({
      displayStatus: resolveVibeBoardDisplayStatus({ boardStatus: null, activeAgents: 0 }),
      needsYou: 0,
      readyToRelease: 0,
      queued: 0,
      done: 0,
      tokens30d: 12_500,
    });

    expect(emptyEnabledBoard).toBe(4);
    expect(loadingBoard).toBe(4);
    expect(activeNonVibeProject).toBe(3);
    expect(activeNonVibeProject).toBeLessThan(emptyEnabledBoard);
  });

  it("ranks enabled queued boards ahead of paused queued or done-only boards", () => {
    const enabledQueued = vibeOverviewPriorityRank({
      displayStatus: resolveVibeBoardDisplayStatus({ boardStatus: "running", activeAgents: 0 }),
      needsYou: 0,
      readyToRelease: 0,
      queued: 2,
      done: 0,
      tokens30d: 0,
    });
    const pausedQueued = vibeOverviewPriorityRank({
      displayStatus: resolveVibeBoardDisplayStatus({ boardStatus: "paused", activeAgents: 0 }),
      needsYou: 0,
      readyToRelease: 0,
      queued: 2,
      done: 0,
      tokens30d: 0,
    });
    const doneOnly = vibeOverviewPriorityRank({
      displayStatus: resolveVibeBoardDisplayStatus({ boardStatus: "running", activeAgents: 0 }),
      needsYou: 0,
      readyToRelease: 0,
      queued: 0,
      done: 5,
      tokens30d: 0,
    });

    expect(enabledQueued).toBe(1);
    expect(pausedQueued).toBe(2);
    expect(doneOnly).toBe(2);
  });

  it("prioritizes Board held below Deploying and above Paused/Running with contextual title details", () => {
    const deployingOverHeld = resolveVibeBoardDisplayStatus({
      boardStatus: "running",
      activeAgents: 2,
      activeDeployCount: 1,
      isHeld: true,
      failedDeployCount: 1,
      deployMode: "manual",
      uncertifiedCount: 3,
    });
    expect(deployingOverHeld.kind).toBe("deploying");
    expect(deployingOverHeld.label).toBe("Deploying");

    const heldOverPaused = resolveVibeBoardDisplayStatus({
      boardStatus: "paused",
      activeAgents: 1,
      activeDeployCount: 0,
      isHeld: true,
      failedDeployCount: 2,
      deployMode: "manual",
      uncertifiedCount: 3,
    });
    expect(heldOverPaused.kind).toBe("held");
    expect(heldOverPaused.label).toBe("Board held");
    expect(formatVibeBoardDisplayStatusTitle(heldOverPaused)).toBe(
      "Board held · Deploy failed · Manual deploys · 3 uncertified merges",
    );

    const heldRank = vibeOverviewPriorityRank({
      displayStatus: heldOverPaused,
      needsYou: 0,
      readyToRelease: 0,
      queued: 0,
      done: 0,
      tokens30d: 0,
    });
    expect(heldRank).toBe(0);
  });
});

describe("Working column activity", () => {
  const rank = (displayStatus: ReturnType<typeof resolveVibeBoardDisplayStatus>) =>
    vibeOverviewPriorityRank({
      displayStatus,
      needsYou: 0,
      readyToRelease: 0,
      queued: 0,
      done: 0,
      tokens30d: 0,
    });
  it.each(["working", "waiting-resource", "waiting-merge"] as const)(
    "ranks %s with active work even at zero slots",
    (status) => {
      const counts = countVibeWorkingItems([{ status }]);
      for (const activeAgents of [0, 1]) {
        const display = resolveVibeBoardDisplayStatus({
          boardStatus: "running",
          activeAgents,
          counts,
        });
        expect(display.activeAgents).toBe(activeAgents);
        expect(display.label).toBe(
          activeAgents ? "Running" : status === "working" ? "In progress" : "Waiting",
        );
        expect(formatVibeBoardDisplayStatusTitle(display)).not.toContain("0 active agents");
        expect(rank(display)).toBe(0);
      }
    },
  );
  it("keeps waits out of slots and respects deploy, hold and pause precedence", () => {
    const items = (["waiting-merge", "waiting-resource", "queued"] as const).map((status) => ({
      status,
      itemId: VibeItemId.make(status),
      workspaceKind: "worktree" as const,
    }));
    const counts = countVibeWorkingItems(items);
    expect(countActiveVibeAgentsFromItems(items)).toBe(0);
    expect(countActiveVibeAgentsFromSummary({ ...counts, reviewing: 0 })).toBe(0);
    const input = { counts, boardStatus: "paused" as const, activeAgents: 0 };
    expect(resolveVibeBoardDisplayStatus(input).label).toBe("Paused");
    expect(resolveVibeBoardDisplayStatus({ ...input, activeAgents: 1 }).label).toBe("Pausing");
    expect(resolveVibeBoardDisplayStatus({ ...input, isHeld: true }).label).toBe("Board held");
    expect(
      resolveVibeBoardDisplayStatus({ ...input, isHeld: true, activeDeployCount: 1 }).label,
    ).toBe("Deploying");
    const pausedDeploy = resolveVibeBoardDisplayStatus({
      ...input,
      activeDeployCount: 2,
      pausedDeployCount: 1,
    });
    expect(pausedDeploy.kind).toBe("deploy-paused");
    expect(pausedDeploy.label).toBe("Deploy paused");
    expect(formatVibeBoardDisplayStatusTitle(pausedDeploy)).toContain("usage limit");
    expect(formatVibeBoardDisplayStatusTitle(pausedDeploy)).toContain("1 queued behind");
    expect(rank(pausedDeploy)).toBe(0);
    for (const counts of [
      {},
      countVibeWorkingItems([{ status: "queued" }]),
      { waitingMerge: -1, waitingResource: NaN },
    ]) {
      const idle = resolveVibeBoardDisplayStatus({
        boardStatus: "running",
        counts,
        activeAgents: 0,
      });
      expect(idle.label).toBe("Idle");
      expect(rank(idle)).toBeGreaterThan(0);
    }
  });
});
