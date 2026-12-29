import {
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  VibeItemId,
  VibeNoteId,
  type VibeNote,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeVibeCardActivity,
  formatCompactRelativeAgo,
  formatInterruptRollupSummary,
  formatWorkerActivityPresentation,
  groupActivityNotes,
  isStalledEscalation,
  selectVibeCardNote,
  vibeCardShowsMovingTime,
} from "./vibeWorkerActivity";

const NOW_ISO = "2026-12-18T12:10:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeNote(
  id: string,
  overrides: Partial<VibeNote> & Pick<VibeNote, "kind" | "text" | "createdAt">,
): VibeNote {
  return {
    noteId: VibeNoteId.make(id),
    itemId: VibeItemId.make("item-1"),
    ...overrides,
  };
}

describe("vibeWorkerActivity", () => {
  describe("formatCompactRelativeAgo", () => {
    it("formats relative durations deterministically and rejects invalid timestamps", () => {
      expect(formatCompactRelativeAgo("2026-12-18T12:09:30.000Z", NOW_MS)).toBe("just now");
      expect(formatCompactRelativeAgo("2026-12-18T12:08:00.000Z", NOW_MS)).toBe("2m ago");
      expect(formatCompactRelativeAgo("2026-12-18T10:10:00.000Z", NOW_MS)).toBe("2h ago");
      expect(formatCompactRelativeAgo("2026-12-16T12:10:00.000Z", NOW_MS)).toBe("2d ago");
      expect(formatCompactRelativeAgo("not-a-timestamp", NOW_MS)).toBeNull();
      expect(formatCompactRelativeAgo(null, NOW_MS)).toBeNull();
      expect(formatCompactRelativeAgo(undefined, NOW_MS)).toBeNull();
    });
  });

  describe("vibeCardShowsMovingTime", () => {
    const resting = {
      status: "queued",
      attention: null,
      schedule: null,
      nextRunAt: null,
      workerActivityState: null,
      lastWorkerActivityAt: null,
      consecutiveInterruptCount: NonNegativeInt.make(0),
      updatedAt: IsoDateTime.make("2026-12-18T11:00:00.000Z"),
    } as const;
    const at = IsoDateTime.make("2026-12-18T12:08:00.000Z");

    it("is false for a ticket that just waits or is finished", () => {
      expect(vibeCardShowsMovingTime(resting)).toBe(false);
      expect(vibeCardShowsMovingTime({ ...resting, status: "done" })).toBe(false);
    });

    it("is true for a schedule, a next run and a live or interrupted worker", () => {
      const schedule = { kind: "once" as const, runAt: at };
      expect(vibeCardShowsMovingTime({ ...resting, schedule })).toBe(true);
      expect(vibeCardShowsMovingTime({ ...resting, nextRunAt: at })).toBe(true);
      for (const workerActivityState of ["running", "retrying"] as const) {
        const working = {
          ...resting,
          status: "working",
          workerActivityState,
          lastWorkerActivityAt: at,
        } as const;
        expect(vibeCardShowsMovingTime(working)).toBe(true);
      }
      expect(vibeCardShowsMovingTime({ ...resting, computerWait: { since: at } })).toBe(true);
    });
  });

  describe("card activity", () => {
    const createdAt = IsoDateTime.make("2026-12-18T12:00:00.000Z");
    const progress = makeNote("p1", { kind: "progress", text: "Running the checks", createdAt });
    const cleanup = makeNote("s1", {
      kind: "system",
      text: "Reviewer session interrupted. Interrupted jobs last observed as node (12). No surviving processes.",
      createdAt,
      repeatCount: 4,
    });
    const working = {
      status: "working",
      advisorThreadId: null,
      reviewRound: NonNegativeInt.make(0),
      mergeResolution: null,
      workerActivityState: "running",
      lastWorkerActivityAt: IsoDateTime.make("2026-12-18T12:09:00.000Z"),
      consecutiveInterruptCount: NonNegativeInt.make(0),
    } as const;
    const describeCard = (
      item: Parameters<typeof describeVibeCardActivity>[0],
      notes: ReadonlyArray<VibeNote>,
    ) => describeVibeCardActivity(item, selectVibeCardNote(notes), NOW_MS);

    it("shows the work and not the clean-up after a role that is done", () => {
      expect(describeCard(working, [progress, cleanup])).toEqual({
        kind: "note",
        text: "Running the checks",
      });
      expect(selectVibeCardNote([progress, cleanup])).toBe(progress);
    });

    it("names the stage while there is no note about the work", () => {
      const text = (patch: Partial<Parameters<typeof describeVibeCardActivity>[0]>) =>
        describeCard({ ...working, ...patch }, [cleanup])?.text;
      expect(text({})).toBe("The Builder is working on this ticket.");
      expect(text({ reviewRound: NonNegativeInt.make(2) })).toBe(
        "The Builder is fixing round 2 findings.",
      );
      expect(text({ status: "reviewing", reviewRound: NonNegativeInt.make(2) })).toBe(
        "The Reviewer is checking round 2.",
      );
      expect(text({ advisorThreadId: ThreadId.make("advisor") })).toBe(
        "The Advisor is looking at this ticket.",
      );
      expect(describeCard({ ...working, status: "queued" }, [cleanup])).toBeNull();
    });

    it("drops an earlier pause once the ticket works again", () => {
      const paused = makeNote("s2", {
        kind: "system",
        text: "Needs you: Inspection blocked. C1 · no device",
        createdAt,
      });
      expect(describeCard(working, [progress, paused])?.text).toBe("Running the checks");
    });

    it("still shows an interruption of the role working now", () => {
      const interrupted = (count: number, workerActivityState: "running" | "retrying") =>
        describeCard(
          {
            ...working,
            workerActivityState,
            consecutiveInterruptCount: NonNegativeInt.make(count),
          },
          [progress],
        );
      expect(interrupted(1, "retrying")).toEqual({
        kind: "interruption",
        text: "Interrupted, starting again.",
      });
      expect(interrupted(2, "retrying")).toEqual({
        kind: "interruption",
        text: "Interrupted 2x, last 1m ago",
      });
      expect(interrupted(2, "running")?.text).toBe("Interrupted 2x, working again.");
      // One interruption it already recovered from is over.
      expect(interrupted(1, "running")?.kind).toBe("note");
    });

    it("keeps a stopped Builder's note on its queued card", () => {
      const stopped = makeNote("s3", {
        kind: "system",
        text: "The builder was stopped, so this item went to the back of the queue.",
        createdAt,
      });
      expect(describeCard({ ...working, status: "queued" }, [progress, stopped, cleanup])).toEqual({
        kind: "note",
        text: stopped.text,
      });
    });
  });

  describe("formatWorkerActivityPresentation", () => {
    it("formats running, retrying, queued, and stalled states distinctly from updatedAt", () => {
      const running = formatWorkerActivityPresentation(
        {
          status: "working",
          attention: null,
          workerActivityState: "running",
          lastWorkerActivityAt: IsoDateTime.make("2026-12-18T12:08:00.000Z"),
          consecutiveInterruptCount: NonNegativeInt.make(0),
          updatedAt: IsoDateTime.make("2026-12-18T11:00:00.000Z"),
        },
        NOW_MS,
      );
      expect(running?.label).toBe("Active 2m ago");
      expect(running?.tone).toBe("active");
      expect(running?.tooltip).toContain("last worker activity: 2m ago");
      expect(running?.tooltip).toContain("Last lane change: 1h ago");

      const blocked = formatWorkerActivityPresentation(
        {
          status: "needs-you",
          attention: null,
          workerActivityState: "retrying",
          lastWorkerActivityAt: IsoDateTime.make("2026-12-18T12:09:00.000Z"),
          consecutiveInterruptCount: NonNegativeInt.make(2),
          updatedAt: IsoDateTime.make("2026-12-18T11:30:00.000Z"),
        },
        NOW_MS,
      );
      expect(blocked).toBeNull();
      const retrying = formatWorkerActivityPresentation(
        {
          status: "working",
          attention: null,
          workerActivityState: "retrying",
          lastWorkerActivityAt: IsoDateTime.make("2026-12-18T12:09:00.000Z"),
          consecutiveInterruptCount: NonNegativeInt.make(2),
          updatedAt: IsoDateTime.make("2026-12-18T11:30:00.000Z"),
        },
        NOW_MS,
      );
      expect(retrying?.label).toBe("Retrying · 1m ago");
      expect(retrying?.tone).toBe("retrying");
      expect(retrying?.interruptCount).toBe(2);
      expect(retrying?.tooltip).toContain("Consecutive interrupts without progress: 2");

      const queued = formatWorkerActivityPresentation(
        {
          status: "queued",
          attention: null,
          workerActivityState: "queued",
          lastWorkerActivityAt: IsoDateTime.make("2026-12-18T12:07:00.000Z"),
          consecutiveInterruptCount: NonNegativeInt.make(0),
          updatedAt: IsoDateTime.make("2026-12-18T12:07:00.000Z"),
        },
        NOW_MS,
      );
      expect(queued?.label).toBe("Queued · 3m ago");
      expect(queued?.tone).toBe("queued");

      const stalled = formatWorkerActivityPresentation(
        {
          status: "needs-you",
          attention: {
            kind: "dispatch-failed",
            message: "Worker interrupted 3 times without making progress.",
            at: IsoDateTime.make("2026-12-18T12:06:00.000Z"),
          },
          workerActivityState: "stalled",
          lastWorkerActivityAt: IsoDateTime.make("2026-12-18T12:06:00.000Z"),
          consecutiveInterruptCount: NonNegativeInt.make(3),
          updatedAt: IsoDateTime.make("2026-12-18T12:06:00.000Z"),
        },
        NOW_MS,
      );
      expect(stalled?.label).toBe("Stalled · 4m ago");
      expect(stalled?.tone).toBe("stalled");
      expect(stalled?.isStalled).toBe(true);
    });

    it("degrades gracefully for absent telemetry, invalid timestamps, done items, and cancelled items", () => {
      expect(
        formatWorkerActivityPresentation(
          {
            status: "queued",
            attention: null,
            updatedAt: IsoDateTime.make("2026-12-18T12:00:00.000Z"),
          },
          NOW_MS,
        ),
      ).toBeNull();

      expect(
        formatWorkerActivityPresentation(
          {
            status: "done",
            attention: null,
            workerActivityState: "running",
            lastWorkerActivityAt: IsoDateTime.make("2026-12-18T12:09:00.000Z"),
            updatedAt: IsoDateTime.make("2026-12-18T12:09:00.000Z"),
          },
          NOW_MS,
        ),
      ).toBeNull();

      const invalidTs = formatWorkerActivityPresentation(
        {
          status: "working",
          attention: null,
          workerActivityState: "running",
          lastWorkerActivityAt: "invalid-date" as unknown as IsoDateTime,
          updatedAt: IsoDateTime.make("2026-12-18T12:00:00.000Z"),
        },
        NOW_MS,
      );
      expect(invalidTs?.label).toBe("Active");
      expect(invalidTs?.relativeAge).toBeNull();
    });

    it("shows no activity for a ticket that only waits for a busy computer", () => {
      const at = IsoDateTime.make("2026-12-18T09:00:00.000Z");
      for (const workerActivityState of ["running", "retrying", "queued", null] as const) {
        const waiting = {
          status: "reviewing",
          attention: null,
          workerActivityState,
          lastWorkerActivityAt: at,
          updatedAt: at,
        } as const;
        expect(formatWorkerActivityPresentation(waiting, NOW_MS)).not.toBeNull();
        expect(
          formatWorkerActivityPresentation({ ...waiting, computerWait: { since: at } }, NOW_MS),
        ).toBeNull();
        // One of its chats still works, so its activity is real.
        expect(
          formatWorkerActivityPresentation(
            { ...waiting, computerWait: { since: at, agentRunning: true } },
            NOW_MS,
          ),
        ).not.toBeNull();
      }
    });

    it("recognizes stalled escalation from either workerActivityState or needs-you with 3+ interrupts", () => {
      expect(
        isStalledEscalation({
          status: "needs-you",
          attention: { kind: "dispatch-failed", message: "Stalled", at: IsoDateTime.make(NOW_ISO) },
          workerActivityState: null,
          consecutiveInterruptCount: NonNegativeInt.make(3),
        }),
      ).toBe(true);

      expect(
        isStalledEscalation({
          status: "needs-you",
          attention: {
            kind: "reviewer-edit-cancelled",
            message: "Cancelled",
            at: IsoDateTime.make(NOW_ISO),
          },
          workerActivityState: "stalled",
          consecutiveInterruptCount: NonNegativeInt.make(4),
        }),
      ).toBe(false);
    });
  });

  describe("groupActivityNotes & formatLatestCardNotePreview", () => {
    it("surfaces server-rolled interrupt notes as a single rollup row with bounded timestamps", () => {
      const notes: VibeNote[] = [
        makeNote("n-rollup", {
          kind: "system",
          text: "Builder turn was interrupted before finishing. Retrying automatically.",
          createdAt: IsoDateTime.make("2026-12-18T12:06:00.000Z"),
          repeatCount: NonNegativeInt.make(3),
          firstCreatedAt: IsoDateTime.make("2026-12-18T12:01:00.000Z"),
          lastOccurredAt: IsoDateTime.make("2026-12-18T12:06:00.000Z"),
          recentTimestamps: [
            IsoDateTime.make("2026-12-18T12:01:00.000Z"),
            IsoDateTime.make("2026-12-18T12:03:00.000Z"),
            IsoDateTime.make("2026-12-18T12:06:00.000Z"),
          ],
        }),
      ];

      const grouped = groupActivityNotes(notes);
      expect(grouped).toHaveLength(1);
      expect(grouped[0]?.kind).toBe("interrupt-rollup");
      if (grouped[0]?.kind === "interrupt-rollup") {
        expect(grouped[0].count).toBe(3);
        expect(grouped[0].firstOccurredAt).toBe("2026-12-18T12:01:00.000Z");
        expect(grouped[0].lastOccurredAt).toBe("2026-12-18T12:06:00.000Z");
        expect(grouped[0].recentTimestamps).toHaveLength(3);
        expect(formatInterruptRollupSummary(grouped[0], NOW_MS)).toBe(
          "Interrupted 3x, last 4m ago",
        );
      }
    });

    it("rolls up legacy consecutive identical system interrupt notices while keeping progress and distinct outcomes intact", () => {
      const chronological: VibeNote[] = [
        makeNote("n1", {
          kind: "system",
          text: "Builder session was interrupted. Retrying.",
          createdAt: IsoDateTime.make("2026-12-18T12:01:00.000Z"),
        }),
        makeNote("n2", {
          kind: "system",
          text: "Builder session was interrupted. Retrying.",
          createdAt: IsoDateTime.make("2026-12-18T12:02:00.000Z"),
        }),
        makeNote("n3", {
          kind: "progress",
          text: "Added migration tests and verified build.",
          createdAt: IsoDateTime.make("2026-12-18T12:04:00.000Z"),
        }),
        makeNote("n4", {
          kind: "system",
          text: "Builder session was interrupted. Retrying.",
          createdAt: IsoDateTime.make("2026-12-18T12:05:00.000Z"),
        }),
        makeNote("n5", {
          kind: "system",
          text: "Builder session was interrupted. Retrying.",
          createdAt: IsoDateTime.make("2026-12-18T12:06:00.000Z"),
        }),
        makeNote("n6", {
          kind: "system",
          text: "Builder session was interrupted. Retrying.",
          createdAt: IsoDateTime.make("2026-12-18T12:07:00.000Z"),
        }),
      ];

      // Detail panel passes newest-first order.
      const groupedNewestFirst = groupActivityNotes(chronological.toReversed());
      expect(groupedNewestFirst).toHaveLength(3);
      expect(groupedNewestFirst[0]?.kind).toBe("interrupt-rollup");
      expect(groupedNewestFirst[1]?.kind).toBe("single");
      expect(groupedNewestFirst[2]?.kind).toBe("interrupt-rollup");
      if (groupedNewestFirst[0]?.kind === "interrupt-rollup") {
        expect(groupedNewestFirst[0].count).toBe(3);
        expect(groupedNewestFirst[0].firstOccurredAt).toBe("2026-12-18T12:05:00.000Z");
        expect(groupedNewestFirst[0].lastOccurredAt).toBe("2026-12-18T12:07:00.000Z");
      }
      if (groupedNewestFirst[2]?.kind === "interrupt-rollup") {
        expect(groupedNewestFirst[2].count).toBe(2);
      }
    });

    it("never collapses distinct system outcomes or repeated progress notes", () => {
      const notes: VibeNote[] = [
        makeNote("p1", {
          kind: "progress",
          text: "Running verification checks",
          createdAt: IsoDateTime.make("2026-12-18T12:01:00.000Z"),
        }),
        makeNote("p2", {
          kind: "progress",
          text: "Running verification checks",
          createdAt: IsoDateTime.make("2026-12-18T12:02:00.000Z"),
        }),
        makeNote("s1", {
          kind: "system",
          text: "Review passed Round 1",
          createdAt: IsoDateTime.make("2026-12-18T12:03:00.000Z"),
        }),
        makeNote("s2", {
          kind: "system",
          text: "Merged into main",
          createdAt: IsoDateTime.make("2026-12-18T12:04:00.000Z"),
        }),
      ];

      const grouped = groupActivityNotes(notes);
      expect(grouped).toHaveLength(4);
      expect(grouped.every((entry) => entry.kind === "single")).toBe(true);
    });
  });
});
