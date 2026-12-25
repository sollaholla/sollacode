import {
  IsoDateTime,
  NonNegativeInt,
  VibeItemId,
  VibeNoteId,
  type VibeNote,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  formatCompactRelativeAgo,
  formatInterruptRollupSummary,
  formatLatestCardNotePreview,
  formatWorkerActivityPresentation,
  groupActivityNotes,
  isStalledEscalation,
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
      expect(vibeCardShowsMovingTime(resting, undefined)).toBe(false);
      expect(vibeCardShowsMovingTime({ ...resting, status: "done" }, undefined)).toBe(false);
      const note = makeNote("p1", { kind: "progress", text: "Building", createdAt: at });
      expect(vibeCardShowsMovingTime(resting, note)).toBe(false);
    });

    it("is true for a schedule, a next run, a live worker and an interrupt notice", () => {
      const schedule = { kind: "once" as const, runAt: at };
      expect(vibeCardShowsMovingTime({ ...resting, schedule }, undefined)).toBe(true);
      expect(vibeCardShowsMovingTime({ ...resting, nextRunAt: at }, undefined)).toBe(true);
      const working = {
        ...resting,
        status: "working",
        workerActivityState: "running",
        lastWorkerActivityAt: at,
      } as const;
      expect(vibeCardShowsMovingTime(working, undefined)).toBe(true);
      const interrupt = makeNote("s1", {
        kind: "system",
        text: "Builder session was interrupted. Retrying.",
        createdAt: at,
      });
      expect(vibeCardShowsMovingTime(resting, interrupt)).toBe(true);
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

      // Card preview summarizes the newest rolled-up run cleanly.
      const preview = formatLatestCardNotePreview(chronological, NOW_MS);
      expect(preview).toEqual({
        isRollup: true,
        count: 3,
        text: "Interrupted 3x, last 3m ago",
        detailText: "Builder session was interrupted. Retrying.",
      });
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
