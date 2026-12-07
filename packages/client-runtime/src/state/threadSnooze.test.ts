// @effect-diagnostics globalDate:off - Test constructs fixed local Date fixtures for calendar-day snooze presets.
import { describe, expect, it } from "vite-plus/test";

import { resolveSnoozePresets, snoozeWakeDescription, snoozeWakeLabel } from "./threadSnooze.ts";

describe("threadSnooze shared presets", () => {
  it("includes This evening earlier in the day and omits it within one hour of 18:00", () => {
    const afternoon = new Date(2026, 7, 10, 14, 0, 0, 0);
    expect(resolveSnoozePresets(afternoon).map((preset) => preset.id)).toEqual([
      "hour",
      "evening",
      "tomorrow",
      "next-week",
    ]);

    const lateAfternoon = new Date(2026, 7, 10, 17, 15, 0, 0);
    expect(resolveSnoozePresets(lateAfternoon).map((preset) => preset.id)).toEqual([
      "hour",
      "tomorrow",
      "next-week",
    ]);
  });

  it("formats compact wake labels and human wake descriptions", () => {
    const now = new Date(2026, 7, 10, 10, 0, 0, 0);
    const twoHoursLater = new Date(now.getTime() + 2 * 60 * 60 * 1_000).toISOString();
    expect(snoozeWakeLabel(twoHoursLater, now)).toBe("2h");
    expect(snoozeWakeDescription(twoHoursLater, now)).toMatch(/12:00/);
  });
});
