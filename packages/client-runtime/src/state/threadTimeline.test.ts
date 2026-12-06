import { TurnId } from "@t3tools/contracts";
import { SOLLA_TOOLS_UPDATED_ACTIVITY_KIND } from "@t3tools/shared/sollaToolUpdate";
import { describe, expect, it } from "vite-plus/test";

import {
  compareIsoTimestamps,
  computeElapsedMs,
  deriveTimelineEntries,
  deriveTurnFolds,
  deriveUnsettledTurnId,
  formatWorkedLabel,
  isProviderTransitionWorkEntry,
  isSollaToolUpdateWorkEntry,
  isWorkLogMarkerActivityKind,
  maxIsoTimestamp,
  mergeAdjacentTurnFolds,
  partitionWorkLogOverflow,
  type TimelineLatestTurn,
} from "./threadTimeline.ts";
import { type WorkLogEntry } from "./workLogDerivation.ts";

describe("threadTimeline helpers", () => {
  it("merges visible messages, proposed plans, and work entries chronologically and drops Claude no-response lines", () => {
    const entries = deriveTimelineEntries(
      [
        {
          id: "m-1",
          role: "user" as const,
          text: "Ship it",
          createdAt: "2026-04-01T00:00:01.000Z",
        },
        {
          id: "m-no-response",
          role: "assistant" as const,
          text: "No response requested.",
          createdAt: "2026-04-01T00:00:02.000Z",
        },
        {
          id: "m-2",
          role: "assistant" as const,
          text: "Done",
          createdAt: "2026-04-01T00:00:05.000Z",
        },
      ],
      [{ id: "plan-1", createdAt: "2026-04-01T00:00:03.000Z" }],
      [
        {
          id: "work-1",
          createdAt: "2026-04-01T00:00:01.000Z",
          label: "Read file",
          tone: "tool",
        },
      ],
    );

    expect(entries.map((entry) => `${entry.kind}:${entry.id}`)).toEqual([
      "message:m-1",
      "work:work-1",
      "proposed-plan:plan-1",
      "message:m-2",
    ]);
  });

  it("compares ISO timestamps by instant and falls back to lexicographical order for non-dates", () => {
    expect(compareIsoTimestamps("2026-04-01T00:00:00.000Z", "2026-04-01T02:00:00.000+02:00")).toBe(
      0,
    );
    expect(
      compareIsoTimestamps("2026-04-01T00:00:01.000Z", "2026-04-01T00:00:02.000Z"),
    ).toBeLessThan(0);
    expect(compareIsoTimestamps("a", "b")).toBeLessThan(0);
  });

  it("computes elapsed durations, max timestamps, and worked labels safely", () => {
    expect(computeElapsedMs("2026-04-01T00:00:00.000Z", "2026-04-01T00:00:12.000Z")).toBe(12_000);
    expect(computeElapsedMs("2026-04-01T00:00:12.000Z", "2026-04-01T00:00:00.000Z")).toBe(0);
    expect(computeElapsedMs("invalid", "2026-04-01T00:00:00.000Z")).toBeNull();
    expect(maxIsoTimestamp("2026-04-01T00:00:01.000Z", "2026-04-01T00:00:05.000Z")).toBe(
      "2026-04-01T00:00:05.000Z",
    );
    expect(maxIsoTimestamp(null, "2026-04-01T00:00:05.000Z")).toBe("2026-04-01T00:00:05.000Z");
    expect(formatWorkedLabel(12_000)).toBe("Worked for 12s");
    expect(formatWorkedLabel(null)).toBe("Worked");
  });

  it("classifies marker activities, provider transitions, and solla tool updates", () => {
    expect(isWorkLogMarkerActivityKind("turn.follow-up")).toBe(true);
    expect(isWorkLogMarkerActivityKind("queue.message-send-now")).toBe(true);
    expect(isWorkLogMarkerActivityKind("queue.message-removed")).toBe(true);
    expect(isWorkLogMarkerActivityKind("tool.completed")).toBe(false);
    expect(isWorkLogMarkerActivityKind(undefined)).toBe(false);

    const transitionEntry: WorkLogEntry = {
      id: "w-1",
      createdAt: "2026-04-01T00:00:00.000Z",
      label: "Switched provider",
      tone: "info",
      sourceActivityKind: "provider.handoff.completed",
    };
    const sollaUpdateEntry: WorkLogEntry = {
      id: "w-2",
      createdAt: "2026-04-01T00:00:01.000Z",
      label: "Tools updated",
      tone: "info",
      sourceActivityKind: SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
      sollaToolUpdate: {
        label: "1 new Solla tool: preview_snapshot",
        toolNames: ["preview_snapshot"],
        prompt: "prompt",
      },
    };
    expect(isProviderTransitionWorkEntry(transitionEntry)).toBe(true);
    expect(isSollaToolUpdateWorkEntry(transitionEntry)).toBe(false);
    expect(isSollaToolUpdateWorkEntry(sollaUpdateEntry)).toBe(true);
  });

  it("derives unsettled turn ids with running-turn and continuation precedence", () => {
    const turn1 = TurnId.make("turn-1");
    const turn2 = TurnId.make("turn-2");
    const settledTurn: TimelineLatestTurn = {
      turnId: turn1,
      state: "completed",
      startedAt: "2026-04-01T00:00:00.000Z",
      completedAt: "2026-04-01T00:00:05.000Z",
    };
    const runningTurn: TimelineLatestTurn = {
      turnId: turn1,
      state: "running",
      startedAt: "2026-04-01T00:00:00.000Z",
      completedAt: null,
    };

    expect(deriveUnsettledTurnId(settledTurn, turn2, false)).toBe(turn2);
    expect(deriveUnsettledTurnId(runningTurn)).toBe(turn1);
    expect(deriveUnsettledTurnId(settledTurn, null, true)).toBe(turn1);
    expect(deriveUnsettledTurnId(settledTurn, null, false)).toBeNull();
    expect(deriveUnsettledTurnId(null)).toBeNull();
  });

  it("derives turn folds, honors follow-up replacement hold-open, and respects minHiddenEntries", () => {
    type SyntheticEntry = {
      readonly id: string;
      readonly createdAt: string;
      readonly updatedAt?: string;
      readonly turnId: TurnId | null;
      readonly kind: "user" | "assistant" | "work";
      readonly streaming?: boolean;
      readonly terminal?: boolean;
      readonly activityKind?: string;
    };

    const turn1 = TurnId.make("turn-1");
    const turn2 = TurnId.make("turn-2");
    const entries: SyntheticEntry[] = [
      { id: "u-1", createdAt: "2026-04-01T00:00:00.000Z", turnId: null, kind: "user" },
      { id: "w-1", createdAt: "2026-04-01T00:00:02.000Z", turnId: turn1, kind: "work" },
      {
        id: "w-follow",
        createdAt: "2026-04-01T00:00:12.000Z",
        turnId: turn1,
        kind: "work",
        activityKind: "turn.follow-up",
      },
      { id: "u-2", createdAt: "2026-04-01T00:00:13.000Z", turnId: null, kind: "user" },
      {
        id: "w-2",
        createdAt: "2026-04-01T00:00:14.000Z",
        turnId: turn2,
        kind: "work",
      },
      {
        id: "a-2",
        createdAt: "2026-04-01T00:00:20.000Z",
        updatedAt: "2026-04-01T00:00:21.000Z",
        turnId: turn2,
        kind: "assistant",
        terminal: true,
      },
    ];

    const run = (opts: {
      latestTurn: TimelineLatestTurn | null;
      unsettledTurnId: TurnId | null;
      threadIsWorking: boolean;
      minHiddenEntries: number;
      labelIncompleteTurn?: boolean;
    }) =>
      deriveTurnFolds({
        entries,
        ...opts,
        isUserMessage: (entry) => entry.kind === "user",
        getTurnId: (entry) => entry.turnId,
        isTerminalEntry: (entry) => entry.terminal === true,
        isStreamingMessage: (entry) => entry.streaming === true,
        getEntryEndTimestamp: (entry) => entry.updatedAt ?? entry.createdAt,
        getTerminalUpdatedAt: (entry) => entry.updatedAt ?? null,
        hasActivityKind: (entry, kind) => entry.activityKind === kind,
      });

    // While turn-2 is unsettled, turn-1 stays open because it ended with turn.follow-up.
    const whileWorking = run({
      latestTurn: {
        turnId: turn2,
        state: "running",
        startedAt: "2026-04-01T00:00:13.000Z",
        completedAt: null,
      },
      unsettledTurnId: turn2,
      threadIsWorking: true,
      minHiddenEntries: 1,
    });
    expect(whileWorking.size).toBe(0);

    // Once settled, turn-1 folds with the follow-up label; turn-2 only folds when minHiddenEntries <= 1.
    const settledWebThreshold = run({
      latestTurn: {
        turnId: turn2,
        state: "incomplete",
        startedAt: "2026-04-01T00:00:13.000Z",
        completedAt: "2026-04-01T00:00:21.000Z",
      },
      unsettledTurnId: null,
      threadIsWorking: false,
      minHiddenEntries: 2,
      labelIncompleteTurn: true,
    });
    expect(settledWebThreshold.get("w-1")).toMatchObject({
      turnId: turn1,
      label: "Continued with your follow-up after 12s",
      plain: false,
    });
    expect(settledWebThreshold.has("w-2")).toBe(false);

    const settledMobileThreshold = run({
      latestTurn: {
        turnId: turn2,
        state: "incomplete",
        startedAt: "2026-04-01T00:00:13.000Z",
        completedAt: "2026-04-01T00:00:21.000Z",
      },
      unsettledTurnId: null,
      threadIsWorking: false,
      minHiddenEntries: 1,
      labelIncompleteTurn: true,
    });
    expect(settledMobileThreshold.get("w-2")).toMatchObject({
      turnId: turn2,
      label: "Response ended unexpectedly after 8.0s",
      plain: false,
    });
  });

  it("merges consecutive plain folds both collapsed and expanded and splits on unowned rows", () => {
    const turn1 = TurnId.make("turn-1");
    const turn2 = TurnId.make("turn-2");
    const turn3 = TurnId.make("turn-3");

    type Row =
      | {
          readonly kind: "turn-fold";
          readonly id: string;
          readonly turnIds: readonly TurnId[];
          readonly label: string;
          readonly expanded: boolean;
          readonly elapsedMs: number | null;
          readonly mergeable: boolean;
        }
      | { readonly kind: "work"; readonly id: string };

    const isFold = (row: Row): row is Extract<Row, { kind: "turn-fold" }> =>
      row.kind === "turn-fold";

    const collapsed = mergeAdjacentTurnFolds({
      rows: [
        {
          kind: "turn-fold",
          id: "fold:1",
          turnIds: [turn1],
          label: "Worked for 2.0s",
          expanded: false,
          elapsedMs: 2_000,
          mergeable: true,
        },
        {
          kind: "turn-fold",
          id: "fold:2",
          turnIds: [turn2],
          label: "Worked for 4.0s",
          expanded: false,
          elapsedMs: 4_000,
          mergeable: true,
        },
      ],
      foldOwnersByRowId: new Map(),
      isTurnFoldRow: isFold,
    });
    expect(collapsed).toEqual([
      {
        kind: "turn-fold",
        id: "fold:1",
        turnIds: [turn1, turn2],
        label: "Worked for 6.0s",
        expanded: false,
        elapsedMs: 6_000,
        mergeable: true,
      },
    ]);

    const expanded = mergeAdjacentTurnFolds({
      rows: [
        {
          kind: "turn-fold",
          id: "fold:1",
          turnIds: [turn1],
          label: "Worked for 2.0s",
          expanded: true,
          elapsedMs: 2_000,
          mergeable: true,
        },
        { kind: "work", id: "w-1" },
        {
          kind: "turn-fold",
          id: "fold:2",
          turnIds: [turn2],
          label: "Worked for 4.0s",
          expanded: true,
          elapsedMs: 4_000,
          mergeable: true,
        },
        { kind: "work", id: "w-outside" },
        {
          kind: "turn-fold",
          id: "fold:3",
          turnIds: [turn3],
          label: "Worked for 1.0s",
          expanded: true,
          elapsedMs: 1_000,
          mergeable: true,
        },
      ],
      foldOwnersByRowId: new Map([["w-1", new Set([turn1])]]),
      isTurnFoldRow: isFold,
    });

    expect(expanded.filter(isFold)).toEqual([
      {
        kind: "turn-fold",
        id: "fold:1",
        turnIds: [turn1, turn2],
        label: "Worked for 6.0s",
        expanded: true,
        elapsedMs: 6_000,
        mergeable: true,
      },
      {
        kind: "turn-fold",
        id: "fold:3",
        turnIds: [turn3],
        label: "Worked for 1.0s",
        expanded: true,
        elapsedMs: 1_000,
        mergeable: true,
      },
    ]);
  });

  it("partitions work-log overflow runs for collapsed and expanded views", () => {
    expect(partitionWorkLogOverflow(["a"], false)).toEqual({
      overflowed: false,
      rendered: ["a"],
    });
    expect(partitionWorkLogOverflow(["a", "b", "c"], false)).toEqual({
      overflowed: true,
      hidden: ["a", "b"],
      hiddenCount: 2,
      rendered: ["c"],
    });
    expect(partitionWorkLogOverflow(["a", "b", "c"], true)).toEqual({
      overflowed: true,
      hidden: ["a", "b"],
      hiddenCount: 2,
      rendered: ["a", "b", "c"],
    });
  });
});
