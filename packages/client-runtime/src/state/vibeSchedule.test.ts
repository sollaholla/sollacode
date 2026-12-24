import { IsoDateTime, NonNegativeInt, type VibeItemSchedule } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createDefaultVibeScheduleDraft,
  draftToVibeSchedule,
  formatVibeNextRunLabel,
  formatVibeScheduleCadence,
  getVibeItemSchedulePresentation,
  localDateTimeInputToUtcIso,
  vibeScheduleToDraft,
} from "./vibeSchedule.ts";

const iso = (value: string) => IsoDateTime.make(value);

describe("client-runtime vibeSchedule helpers", () => {
  const nowIso = "2026-12-15T14:00:00.000Z";
  const nowMs = Date.parse(nowIso);

  it("round-trips schedules through draft state and validates inputs", () => {
    const schedules: ReadonlyArray<VibeItemSchedule> = [
      { kind: "once", runAt: iso("2026-12-16T15:30:00.000Z"), timezone: "UTC" },
      { kind: "interval", everyMinutes: 60, timezone: "UTC" },
      { kind: "daily", hour: 9, minute: 15, timezone: "America/New_York" },
      { kind: "weekly", weekdays: [1, 3, 5], hour: 8, minute: 0, timezone: "UTC" },
      { kind: "cron", expression: "0 9 * * 1-5", timezone: "UTC" },
    ];

    for (const schedule of schedules) {
      const draft = vibeScheduleToDraft(schedule, nowMs, "UTC");
      const converted = draftToVibeSchedule(draft, nowIso);
      expect(converted.ok).toBe(true);
      if (!converted.ok) continue;
      expect(converted.schedule).toEqual(schedule);
      expect(converted.nextRunAt).not.toBeNull();

      // Priority goes both ways in every mode, and turning it off leaves no trace.
      expect(draft.priority).toBe(false);
      const priority: VibeItemSchedule = { ...schedule, priority: true };
      const priorityDraft = vibeScheduleToDraft(priority, nowMs, "UTC");
      expect(priorityDraft).toEqual({ ...draft, priority: true });
      expect(draftToVibeSchedule(priorityDraft, nowIso)).toMatchObject({ schedule: priority });
      expect(draftToVibeSchedule({ ...priorityDraft, priority: false }, nowIso)).toEqual(converted);
    }

    const emptyDraft = createDefaultVibeScheduleDraft(nowMs, "UTC");
    const none = draftToVibeSchedule(emptyDraft, nowIso);
    expect(none).toEqual({ ok: true, schedule: null, nextRunAt: null });

    const invalidCron = draftToVibeSchedule(
      { ...emptyDraft, mode: "cron", cronExpression: "bad cron" },
      nowIso,
    );
    expect(invalidCron.ok).toBe(false);
  });

  it("formats cadences and next-run labels concisely", () => {
    expect(formatVibeScheduleCadence({ kind: "interval", everyMinutes: 60 })).toBe("Hourly");
    expect(formatVibeScheduleCadence({ kind: "interval", everyMinutes: 30 })).toBe("Every 30m");
    expect(
      formatVibeScheduleCadence({
        kind: "weekly",
        weekdays: [1, 2, 3, 4, 5],
        hour: 9,
        minute: 0,
        timezone: "UTC",
      }),
    ).toBe("Weekdays at 09:00");

    expect(formatVibeNextRunLabel("2026-12-15T14:00:00.000Z", nowMs, "UTC")).toBe("Due now");
    expect(formatVibeNextRunLabel("2026-12-15T14:20:00.000Z", nowMs, "UTC")).toBe("In 20m");
    expect(formatVibeNextRunLabel("2026-12-16T14:00:00.000Z", nowMs, "UTC")).toContain("Tomorrow");
  });

  it("builds distinct presentation states for future-held, due, paused, and recurring done items", () => {
    const futureQueued = getVibeItemSchedulePresentation(
      {
        status: "queued",
        startedAt: null,
        workerThreadId: null,
        schedule: { kind: "daily", hour: 9, minute: 0, timezone: "UTC" },
        nextRunAt: iso("2026-12-16T09:00:00.000Z"),
        lastTriggeredAt: null,
        scheduleRunCount: NonNegativeInt.make(0),
      },
      nowMs,
      "UTC",
    );
    expect(futureQueued.isFutureHeld).toBe(true);
    expect(futureQueued.isDueNow).toBe(false);
    expect(futureQueued.isRecurring).toBe(true);
    expect(futureQueued.badgeLabel).toContain("Daily");
    expect(futureQueued.isPriority).toBe(false);
    expect(futureQueued.fullTooltip).not.toContain("Priority");

    const dueQueued = getVibeItemSchedulePresentation(
      {
        status: "queued",
        startedAt: null,
        workerThreadId: null,
        schedule: { kind: "interval", everyMinutes: 60, timezone: "UTC", priority: true },
        nextRunAt: iso("2026-12-15T13:55:00.000Z"),
        lastTriggeredAt: null,
        scheduleRunCount: NonNegativeInt.make(0),
      },
      nowMs,
      "UTC",
    );
    expect(dueQueued.isFutureHeld).toBe(false);
    expect(dueQueued.isDueNow).toBe(true);
    expect(dueQueued.badgeLabel).toBe("Due now · Hourly");
    expect(dueQueued.isPriority).toBe(true);
    expect(dueQueued.fullTooltip).toContain("· Priority");

    const pausedQueued = getVibeItemSchedulePresentation(
      {
        status: "queued",
        startedAt: null,
        workerThreadId: null,
        schedule: {
          kind: "weekly",
          weekdays: [1],
          hour: 9,
          minute: 0,
          timezone: "UTC",
          enabled: false,
        },
        nextRunAt: null,
        lastTriggeredAt: null,
        scheduleRunCount: NonNegativeInt.make(1),
      },
      nowMs,
      "UTC",
    );
    expect(pausedQueued.isPaused).toBe(true);
    expect(pausedQueued.isFutureHeld).toBe(true);
    expect(pausedQueued.badgeLabel).toBe("Weekly · Paused");
  });

  it("keeps once and interval datetime fields isolated across mode transitions", () => {
    const defaultDraft = createDefaultVibeScheduleDraft(nowMs, "UTC");
    expect(defaultDraft.onceDateTimeLocal).toBe("2026-12-15T15:00");
    expect(defaultDraft.intervalStartAtLocal).toBe("");

    // Switching default draft to Interval + 15m leaves startAt unset (runs after 15m, not at 15:00)
    const interval15m = draftToVibeSchedule(
      { ...defaultDraft, mode: "interval", everyMinutes: "15" },
      nowIso,
    );
    expect(interval15m.ok).toBe(true);
    if (interval15m.ok) {
      expect(interval15m.schedule).toEqual({
        kind: "interval",
        everyMinutes: 15,
        timezone: "UTC",
      });
      expect(interval15m.nextRunAt).toBe("2026-12-15T14:15:00.000Z");
    }

    // Editing an existing unanchored Interval and switching to One-time stays valid with default future time
    const existingIntervalDraft = vibeScheduleToDraft(
      { kind: "interval", everyMinutes: 30, timezone: "UTC" },
      nowMs,
      "UTC",
    );
    expect(existingIntervalDraft.intervalStartAtLocal).toBe("");
    expect(existingIntervalDraft.onceDateTimeLocal).toBe("2026-12-15T15:00");

    const switchedToOnce = draftToVibeSchedule({ ...existingIntervalDraft, mode: "once" }, nowIso);
    expect(switchedToOnce.ok).toBe(true);
    if (switchedToOnce.ok) {
      expect(switchedToOnce.schedule).toEqual({
        kind: "once",
        runAt: iso("2026-12-15T15:00:00.000Z"),
        timezone: "UTC",
      });
    }
  });

  it("rejects non-existent calendar dates instead of rolling them over", () => {
    expect(localDateTimeInputToUtcIso("2026-02-31T09:00", "UTC")).toBeNull();
    expect(localDateTimeInputToUtcIso("2026-02-29T09:00", "UTC")).toBeNull();
    expect(localDateTimeInputToUtcIso("2026-04-31T09:00", "UTC")).toBeNull();
    expect(localDateTimeInputToUtcIso("2028-02-29T09:00", "UTC")).toBe("2028-02-29T09:00:00.000Z");
  });
});
