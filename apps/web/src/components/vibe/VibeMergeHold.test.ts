import type { VibeMergeAfter } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { describeVibeHeldItems, describeVibeMergeHold, formatVibeMergeTime } from "./VibeMergeHold";

describe("formatVibeMergeTime", () => {
  // Built from local parts, so these hold in whatever time zone the viewer is in.
  const now = new Date(2026, 11, 25, 12);

  it("shows the viewer's own day and clock, with the year only when it is another one", () => {
    const soon = formatVibeMergeTime(new Date(2026, 11, 28, 21, 30).toISOString(), "24-hour", now);
    expect(soon).toMatch(/28/u);
    expect(soon).toContain("21:30");
    expect(soon).not.toContain("2026");
    const later = formatVibeMergeTime(new Date(2027, 0, 4, 21, 30).toISOString(), "12-hour", now);
    expect(later).toContain("2027");
    expect(later).toMatch(/9:30\sPM/iu);
  });

  it("never prints an unreadable time", () => {
    expect(formatVibeMergeTime("soon", "locale", now)).toBe("at a set time");
  });
});

describe("what holds a merge, in words", () => {
  const hold = (condition: VibeMergeAfter["condition"], reason?: string): VibeMergeAfter => ({
    condition,
    ...(reason ? { reason } : {}),
    mergeWhenMet: false,
    setBy: { kind: "owner" },
    setAt: "2026-12-10T10:00:00.000Z",
  });
  const staged = (mergeAfter: VibeMergeAfter) =>
    describeVibeMergeHold({ status: "ready-to-release", mergeAfter }, "24-hour");

  it("names a time or a release, with the reason after it", () => {
    const at = new Date(2026, 11, 28, 9, 0).toISOString();
    expect(staged(hold({ kind: "time", at }, "launch day"))).toBe(
      `Merges ${formatVibeMergeTime(at, "24-hour")}: launch day`,
    );
    expect(staged(hold({ kind: "release" }))).toBe("Merge held until released");
  });

  it("lists what a release leaves out, or says nothing", () => {
    expect(describeVibeHeldItems([], "24-hour")).toBeNull();
    expect(
      describeVibeHeldItems(
        [
          { title: "Raise the prices", mergeAfter: hold({ kind: "release" }) },
          { title: "Announce the sale", mergeAfter: hold({ kind: "release" }, "launch day") },
        ],
        "24-hour",
      ),
    ).toBe(
      'Left out, held on purpose: "Raise the prices" (Merge held until released); "Announce the sale" (Merge held until released: launch day).',
    );
  });
});
