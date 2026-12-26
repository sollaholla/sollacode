import { IsoDateTime, type VibeItemSchedule } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  computeInitialVibeNextRunAt,
  computeNextVibeRunAt,
  countAdditionalElapsedVibeRuns,
  hasVibePriorityAllocation,
  isVibeItemHeldBySchedule,
  isVibePriorityAllocationEligible,
  isVibeScheduleEnabled,
  isVibeSchedulePriority,
  isVibeScheduleRecurring,
  isValidIanaTimezone,
  parseVibeCronExpression,
  validateAndNormalizeVibeItemSchedule,
  vibeScheduleTimingsEqual,
  vibeSchedulesEqual,
} from "./vibeSchedule.ts";

const iso = (value: string) => IsoDateTime.make(value);

describe("vibeSchedule validation and normalization", () => {
  it("normalizes one-time offset timestamps to canonical UTC ISO", () => {
    const res = validateAndNormalizeVibeItemSchedule({
      kind: "once",
      runAt: iso("2026-12-20T09:00:00-05:00"),
      timezone: "America/New_York",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.schedule).toEqual({
      kind: "once",
      runAt: "2026-12-20T14:00:00.000Z",
      timezone: "America/New_York",
    });
  });

  it("deduplicates and sorts weekly schedule weekdays", () => {
    const res = validateAndNormalizeVibeItemSchedule({
      kind: "weekly",
      weekdays: [5, 1, 3, 1],
      hour: 9,
      minute: 30,
      timezone: "UTC",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.schedule).toEqual({
      kind: "weekly",
      weekdays: [1, 3, 5],
      hour: 9,
      minute: 30,
      timezone: "UTC",
    });
  });

  it("rejects invalid timezones, invalid cron expressions, and impossible calendar dates", () => {
    expect(isValidIanaTimezone("America/New_York")).toBe(true);
    expect(isValidIanaTimezone("Not/A_Zone")).toBe(false);

    const badTz = validateAndNormalizeVibeItemSchedule({
      kind: "daily",
      hour: 8,
      minute: 0,
      timezone: "Mars/Olympus",
    });
    expect(badTz.ok).toBe(false);

    const badCron = parseVibeCronExpression("0 9 * *");
    expect(badCron.ok).toBe(false);

    const feb31 = validateAndNormalizeVibeItemSchedule(
      {
        kind: "cron",
        expression: "0 0 31 2 *",
        timezone: "UTC",
      },
      "2026-12-15T10:00:00.000Z",
    );
    expect(feb31.ok).toBe(false);
  });

  it("checks schedule equality and flags", () => {
    const a: VibeItemSchedule = {
      kind: "daily",
      hour: 9,
      minute: 0,
      timezone: "UTC",
    };
    const b: VibeItemSchedule = {
      kind: "daily",
      hour: 9,
      minute: 0,
      timezone: "UTC",
      enabled: true,
    };
    const paused: VibeItemSchedule = {
      kind: "daily",
      hour: 9,
      minute: 0,
      timezone: "UTC",
      enabled: false,
    };
    expect(vibeSchedulesEqual(a, b)).toBe(true);
    expect(vibeSchedulesEqual(a, paused)).toBe(false);
    expect(isVibeScheduleEnabled(a)).toBe(true);
    expect(isVibeScheduleEnabled(paused)).toBe(false);
    expect(isVibeScheduleRecurring(a)).toBe(true);
    expect(isVibeScheduleRecurring({ kind: "once", runAt: iso("2026-12-20T10:00:00.000Z") })).toBe(
      false,
    );
  });

  it("normalizes and compares the priority flag on every schedule kind", () => {
    const schedules: ReadonlyArray<VibeItemSchedule> = [
      { kind: "once", runAt: iso("2026-12-20T10:00:00.000Z"), timezone: "UTC" },
      { kind: "interval", everyMinutes: 60, timezone: "UTC" },
      { kind: "daily", hour: 9, minute: 0, timezone: "UTC" },
      { kind: "weekly", weekdays: [1, 3], hour: 9, minute: 0, timezone: "UTC" },
      { kind: "cron", expression: "0 9 * * 1-5", timezone: "UTC" },
    ];
    for (const schedule of schedules) {
      const priority: VibeItemSchedule = { ...schedule, priority: true };
      expect(validateAndNormalizeVibeItemSchedule(priority)).toEqual({
        ok: true,
        schedule: priority,
      });
      // `false` is the default, so it is not stored.
      expect(validateAndNormalizeVibeItemSchedule({ ...schedule, priority: false })).toEqual({
        ok: true,
        schedule,
      });
      expect(isVibeSchedulePriority(priority)).toBe(true);
      expect(isVibeSchedulePriority(schedule)).toBe(false);
      expect(vibeSchedulesEqual(schedule, { ...schedule, priority: false })).toBe(true);
      expect(vibeSchedulesEqual(schedule, priority)).toBe(false);
      expect(vibeScheduleTimingsEqual(schedule, priority)).toBe(true);
      expect(vibeScheduleTimingsEqual(schedule, { ...priority, enabled: false })).toBe(false);
    }
    expect(isVibeSchedulePriority(null)).toBe(false);
  });
});

describe("vibeSchedule next-run calculations", () => {
  it("computes initial and anchored interval nextRunAt without drift or bursts", () => {
    const unanchored: VibeItemSchedule = { kind: "interval", everyMinutes: 60 };
    expect(computeInitialVibeNextRunAt(unanchored, "2026-12-15T10:00:00.000Z")).toBe(
      "2026-12-15T11:00:00.000Z",
    );

    const anchored: VibeItemSchedule = {
      kind: "interval",
      everyMinutes: 60,
      startAt: iso("2026-12-15T10:00:00.000Z"),
    };
    expect(computeInitialVibeNextRunAt(anchored, "2026-12-15T09:15:00.000Z")).toBe(
      "2026-12-15T10:00:00.000Z",
    );
    // Slightly after 10:00 advances cleanly to 11:00 without drift
    expect(computeNextVibeRunAt(anchored, "2026-12-15T10:00:05.000Z")).toBe(
      "2026-12-15T11:00:00.000Z",
    );
    // After 3+ hours of downtime, jumps straight to the next strictly future slot (14:00)
    expect(computeNextVibeRunAt(anchored, "2026-12-15T13:20:00.000Z")).toBe(
      "2026-12-15T14:00:00.000Z",
    );
    expect(
      countAdditionalElapsedVibeRuns(
        anchored,
        "2026-12-15T10:00:00.000Z",
        "2026-12-15T13:20:00.000Z",
      ),
    ).toBe(3);
  });

  it("computes daily schedules across timezone and DST transitions cleanly", () => {
    // Standard winter time in America/New_York (UTC-5)
    const dailyNy: VibeItemSchedule = {
      kind: "daily",
      hour: 9,
      minute: 0,
      timezone: "America/New_York",
    };
    expect(computeNextVibeRunAt(dailyNy, "2026-12-15T13:30:00.000Z")).toBe(
      "2026-12-15T14:00:00.000Z",
    );
    expect(computeNextVibeRunAt(dailyNy, "2026-12-15T14:00:00.000Z")).toBe(
      "2026-12-16T14:00:00.000Z",
    );

    // DST spring-forward in America/New_York: 2026-03-08 clocks jump 02:00 -> 03:00 (EST -> EDT)
    const springForward: VibeItemSchedule = {
      kind: "daily",
      hour: 2,
      minute: 30,
      timezone: "America/New_York",
    };
    // At 01:30 EST (06:30Z), 02:30 doesn't exist -> snaps to 03:00 EDT (07:00Z)
    expect(computeNextVibeRunAt(springForward, "2026-03-08T06:30:00.000Z")).toBe(
      "2026-03-08T07:00:00.000Z",
    );

    // DST fall-back in America/New_York: 2026-11-01 01:30 happens twice (05:30Z EDT and 06:30Z EST)
    const fallBack: VibeItemSchedule = {
      kind: "daily",
      hour: 1,
      minute: 30,
      timezone: "America/New_York",
    };
    // Before first 01:30 EDT -> picks first 01:30 EDT (05:30Z)
    expect(computeNextVibeRunAt(fallBack, "2026-11-01T05:00:00.000Z")).toBe(
      "2026-11-01T05:30:00.000Z",
    );
    // At first 01:30 EDT (05:30Z) -> does NOT double-fire at 01:30 EST; advances to next day (06:30Z)
    expect(computeNextVibeRunAt(fallBack, "2026-11-01T05:30:00.000Z")).toBe(
      "2026-11-02T06:30:00.000Z",
    );
  });

  it("computes weekly schedules on selected weekdays", () => {
    // 2026-12-15 is a Tuesday (weekday = 2)
    const monFri: VibeItemSchedule = {
      kind: "weekly",
      weekdays: [1, 5],
      hour: 10,
      minute: 0,
      timezone: "UTC",
    };
    expect(computeNextVibeRunAt(monFri, "2026-12-15T10:00:00.000Z")).toBe(
      "2026-12-18T10:00:00.000Z", // Friday
    );
    expect(computeNextVibeRunAt(monFri, "2026-12-18T10:00:00.000Z")).toBe(
      "2026-12-21T10:00:00.000Z", // Monday
    );
  });

  it("computes 5-field cron expressions including ranges, steps, aliases, and leap days", () => {
    const weekdaysNine: VibeItemSchedule = {
      kind: "cron",
      expression: "0 9 * * MON-FRI",
      timezone: "UTC",
    };
    // Friday Dec 18 09:00 -> Monday Dec 21 09:00
    expect(computeNextVibeRunAt(weekdaysNine, "2026-12-18T09:00:00.000Z")).toBe(
      "2026-12-21T09:00:00.000Z",
    );

    const every15: VibeItemSchedule = {
      kind: "cron",
      expression: "*/15 * * * *",
      timezone: "UTC",
    };
    expect(computeNextVibeRunAt(every15, "2026-12-15T10:15:00.000Z")).toBe(
      "2026-12-15T10:30:00.000Z",
    );

    // Leap day Feb 29
    const leapDay: VibeItemSchedule = {
      kind: "cron",
      expression: "0 12 29 2 *",
      timezone: "UTC",
    };
    expect(computeNextVibeRunAt(leapDay, "2026-12-15T10:00:00.000Z")).toBe(
      "2028-02-29T12:00:00.000Z",
    );
  });

  it("holds only fresh queued items with future nextRunAt or paused schedule", () => {
    const nowMs = Date.parse("2026-12-15T10:00:00.000Z");
    const futureOnce = {
      status: "queued" as const,
      startedAt: null,
      workerThreadId: null,
      schedule: { kind: "once" as const, runAt: iso("2026-12-15T11:00:00.000Z") },
      nextRunAt: iso("2026-12-15T11:00:00.000Z"),
    };
    expect(isVibeItemHeldBySchedule(futureOnce, nowMs)).toBe(true);
    expect(isVibeItemHeldBySchedule(futureOnce, Date.parse("2026-12-15T11:00:00.000Z"))).toBe(
      false,
    );

    // Paused schedule holds a fresh queued item even with null nextRunAt
    expect(
      isVibeItemHeldBySchedule(
        {
          status: "queued",
          startedAt: null,
          workerThreadId: null,
          schedule: { kind: "interval", everyMinutes: 60, enabled: false },
          nextRunAt: null,
        },
        nowMs,
      ),
    ).toBe(true);

    // Retried mid-run item (startedAt !== null) is NOT held back by future recurrence
    expect(
      isVibeItemHeldBySchedule(
        {
          status: "queued",
          startedAt: iso("2026-12-15T09:50:00.000Z"),
          workerThreadId: null,
          schedule: { kind: "interval", everyMinutes: 60 },
          nextRunAt: iso("2026-12-15T11:00:00.000Z"),
        },
        nowMs,
      ),
    ).toBe(false);
  });

  it("grants priority allocation by the ticket's own flag or a priority schedule", () => {
    const schedule = { kind: "interval" as const, everyMinutes: 60 };
    expect(hasVibePriorityAllocation({})).toBe(false);
    expect(hasVibePriorityAllocation({ priorityResourceAllocation: false, schedule })).toBe(false);
    expect(hasVibePriorityAllocation({ priorityResourceAllocation: true })).toBe(true);
    expect(hasVibePriorityAllocation({ schedule: { ...schedule, priority: true } })).toBe(true);
  });

  it("holds priority allocation back until a schedule is due, and then for good", () => {
    const nowMs = Date.parse("2026-12-15T10:00:00.000Z");
    const due = {
      status: "queued" as const,
      startedAt: null,
      workerThreadId: null,
      schedule: { kind: "interval" as const, everyMinutes: 60, priority: true },
      nextRunAt: iso("2026-12-15T10:00:00.000Z"),
    };
    const eligible = (patch: Partial<Parameters<typeof isVibePriorityAllocationEligible>[0]>) =>
      isVibePriorityAllocationEligible({ ...due, ...patch }, nowMs);
    const later = iso("2026-12-15T11:00:00.000Z");
    const startedAt = iso("2026-12-15T09:00:00.000Z");
    expect(eligible({})).toBe(true);
    expect(eligible({ nextRunAt: later })).toBe(false);
    expect(eligible({ schedule: { ...due.schedule, enabled: false } })).toBe(false);
    // The ticket's own flag does not start a future or paused schedule early either.
    expect(eligible({ nextRunAt: later, priorityResourceAllocation: true })).toBe(false);
    // Once started, the next trigger no longer matters, whatever the ticket is doing.
    expect(eligible({ nextRunAt: later, startedAt })).toBe(true);
    for (const status of ["working", "reviewing", "waiting-resource", "merging"] as const) {
      expect(eligible({ nextRunAt: later, startedAt, status })).toBe(true);
    }
    const plain = { schedule: null, nextRunAt: null };
    expect(eligible(plain)).toBe(false);
    expect(eligible({ ...plain, priorityResourceAllocation: true })).toBe(true);
  });
});
