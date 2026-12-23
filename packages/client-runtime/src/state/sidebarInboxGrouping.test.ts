import { describe, expect, it } from "vite-plus/test";

import {
  classifySidebarInboxGroup,
  partitionSidebarInboxGroups,
  resolveHeldFinishedThreadKey,
  sanitizeSidebarInboxGroupExpanded,
  sanitizeSidebarThreadViewMode,
} from "./sidebarInboxGrouping.ts";

describe("sidebarInboxGrouping", () => {
  it("sanitizes persisted view mode and group expansion preferences safely", () => {
    expect(sanitizeSidebarThreadViewMode("grouped")).toBe("grouped");
    expect(sanitizeSidebarThreadViewMode("simple")).toBe("simple");
    expect(sanitizeSidebarThreadViewMode("unknown")).toBe("simple");
    expect(sanitizeSidebarThreadViewMode(undefined)).toBe("simple");

    expect(sanitizeSidebarInboxGroupExpanded(undefined)).toEqual({
      working: true,
      finished: true,
      idle: true,
    });
    expect(
      sanitizeSidebarInboxGroupExpanded({
        working: false,
        finished: true,
        idle: "false",
      }),
    ).toEqual({
      working: false,
      finished: true,
      idle: true,
    });
  });

  it("classifies active threads into working, finished, and idle buckets", () => {
    expect(classifySidebarInboxGroup({ status: "working", hasCompletedCheckmark: false })).toBe(
      "working",
    );
    expect(
      classifySidebarInboxGroup({ status: "waiting-for-slot", hasCompletedCheckmark: true }),
    ).toBe("working");
    expect(classifySidebarInboxGroup({ status: "approval", hasCompletedCheckmark: true })).toBe(
      "working",
    );
    expect(classifySidebarInboxGroup({ status: "input", hasCompletedCheckmark: false })).toBe(
      "working",
    );
    expect(classifySidebarInboxGroup({ status: "ready", hasCompletedCheckmark: true })).toBe(
      "finished",
    );
    expect(
      classifySidebarInboxGroup({
        status: "ready",
        hasCompletedCheckmark: false,
        isWoke: true,
      }),
    ).toBe("finished");
    expect(
      classifySidebarInboxGroup({
        status: "ready",
        hasCompletedCheckmark: false,
        isHeldFinished: true,
      }),
    ).toBe("finished");
    expect(classifySidebarInboxGroup({ status: "ready", hasCompletedCheckmark: false })).toBe(
      "idle",
    );
    expect(classifySidebarInboxGroup({ status: "failed", hasCompletedCheckmark: false })).toBe(
      "idle",
    );
  });

  it("holds a finished thread while focused after clearing its checkmark, then releases on unfocus", () => {
    const activeKeys = new Set(["t1", "t2"]);
    const empty = new Set<string>();

    // Step 1: t1 has a green checkmark and becomes focused -> tracked as held.
    const focusedWithCheckmark = resolveHeldFinishedThreadKey({
      previousHeldKey: null,
      focusedThreadKey: "t1",
      rawFinishedKeys: new Set(["t1"]),
      workingKeys: empty,
      activeKeys,
    });
    expect(focusedWithCheckmark).toBe("t1");

    // Step 2: checkmark clears while t1 stays focused -> remains held in Finished.
    const clearedWhileFocused = resolveHeldFinishedThreadKey({
      previousHeldKey: focusedWithCheckmark,
      focusedThreadKey: "t1",
      rawFinishedKeys: empty,
      workingKeys: empty,
      activeKeys,
    });
    expect(clearedWhileFocused).toBe("t1");

    // Step 3: user focuses t2 -> t1 is released and moves to Idle.
    const unfocused = resolveHeldFinishedThreadKey({
      previousHeldKey: clearedWhileFocused,
      focusedThreadKey: "t2",
      rawFinishedKeys: empty,
      workingKeys: empty,
      activeKeys,
    });
    expect(unfocused).toBeNull();
  });

  it("releases a held finished thread immediately if it starts working or leaves the active list", () => {
    expect(
      resolveHeldFinishedThreadKey({
        previousHeldKey: "t1",
        focusedThreadKey: "t1",
        rawFinishedKeys: new Set(),
        workingKeys: new Set(["t1"]),
        activeKeys: new Set(["t1"]),
      }),
    ).toBeNull();

    expect(
      resolveHeldFinishedThreadKey({
        previousHeldKey: "t1",
        focusedThreadKey: "t1",
        rawFinishedKeys: new Set(),
        workingKeys: new Set(),
        activeKeys: new Set(["t2"]),
      }),
    ).toBeNull();
  });

  it("partitions threads in-order across working, finished, and idle", () => {
    const items = [
      { id: "a", group: "idle" as const },
      { id: "b", group: "working" as const },
      { id: "c", group: "finished" as const },
      { id: "d", group: "working" as const },
      { id: "e", group: "idle" as const },
    ];
    const groups = partitionSidebarInboxGroups(items, (item) => item.group);
    expect(groups.working.map((item) => item.id)).toEqual(["b", "d"]);
    expect(groups.finished.map((item) => item.id)).toEqual(["c"]);
    expect(groups.idle.map((item) => item.id)).toEqual(["a", "e"]);
  });
});
