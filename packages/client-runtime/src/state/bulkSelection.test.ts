import { describe, expect, it } from "vite-plus/test";

import {
  bulkSelection,
  bulkSelectionState,
  matchesBulkQuery,
  pruneBulkSelection,
  setBulkRows,
  toggleBulkRange,
  toggleBulkRow,
} from "./bulkSelection.ts";

const ids = ["a", "b", "c", "d", "e"];

describe("bulk selection", () => {
  it("toggles single rows and remembers the anchor", () => {
    const next = toggleBulkRow(bulkSelection(), "b", true);
    expect([...next.selected]).toEqual(["b"]);
    expect(next.anchor).toBe("b");
    expect(toggleBulkRow(next, "b", false).selected.size).toBe(0);
  });

  it("shift-click ticks and unticks the whole range in display order, either direction", () => {
    const anchored = toggleBulkRow(bulkSelection(), "d", true);
    const ranged = toggleBulkRange(anchored, ids, "b", true);
    expect([...ranged.selected].toSorted()).toEqual(["b", "c", "d"]);
    expect(ranged.anchor).toBe("b");
    const cleared = toggleBulkRange(ranged, ids, "c", false);
    expect([...cleared.selected]).toEqual(["d"]);
  });

  it("falls back to a single toggle when the anchor is filtered out", () => {
    const anchored = toggleBulkRow(bulkSelection(), "a", true);
    const ranged = toggleBulkRange(anchored, ["c", "d", "e"], "e", true);
    expect([...ranged.selected].toSorted()).toEqual(["a", "e"]);
  });

  it("reports none, some and all for tri-state headers", () => {
    const selection = setBulkRows(bulkSelection(), ["a", "b"], true);
    expect(bulkSelectionState(selection, ["c"])).toBe("none");
    expect(bulkSelectionState(selection, ["a", "c"])).toBe("some");
    expect(bulkSelectionState(selection, ["a", "b"])).toBe("all");
    expect(bulkSelectionState(setBulkRows(selection, ["a", "b"], false), ids)).toBe("none");
  });

  it("drops rows that no longer exist and keeps identity when nothing changed", () => {
    const selection = toggleBulkRow(bulkSelection(["a", "z"]), "z", true);
    const pruned = pruneBulkSelection(selection, ids);
    expect([...pruned.selected]).toEqual(["a"]);
    expect(pruned.anchor).toBeNull();
    expect(pruneBulkSelection(pruned, ids)).toBe(pruned);
  });

  it("matches every query word across fields, ignoring case and accents", () => {
    expect(matchesBulkQuery("deploy WEB", ["Web deploy fixes", "Solla"])).toBe(true);
    expect(matchesBulkQuery("cafe", ["Café notes"])).toBe(true);
    expect(matchesBulkQuery("deploy mobile", ["Web deploy fixes"])).toBe(false);
    expect(matchesBulkQuery("   ", ["anything"])).toBe(true);
  });
});
