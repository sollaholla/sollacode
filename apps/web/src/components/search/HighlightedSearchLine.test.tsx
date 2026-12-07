import { describe, expect, it } from "vite-plus/test";

import { ensureTokenContrast } from "~/lib/diffTokenContrast";
import { contrastRatio } from "~/theme/colorThemes";
import { computeSearchLineWindow } from "./HighlightedSearchLine";

describe("HighlightedSearchLine helpers", () => {
  it("windows long lines around late matches while keeping early matches unelided", () => {
    const line =
      "export function summarizeResults(results: ReadonlyArray<TaskResult>): SummaryRecord {";
    const matchStart = line.indexOf("TaskResult");
    const late = computeSearchLineWindow(line, [{ start: matchStart, end: matchStart + 10 }]);
    expect(late.elidedLeading).toBe(true);
    expect(late.sliceStart).toBeGreaterThan(0);
    expect(line.slice(late.sliceStart)).toContain("TaskResult");

    const early = computeSearchLineWindow(line, [{ start: 7, end: 15 }]);
    expect(early).toEqual({ sliceStart: 0, elidedLeading: false });
  });

  it("lifts low-contrast dark and light syntax tokens to WCAG AA 4.5:1", () => {
    const darkAdjusted = ensureTokenContrast("#636363", "#18181b")!;
    expect(contrastRatio(darkAdjusted, "#18181b")).toBeGreaterThanOrEqual(4.5);

    const darkSelected = ensureTokenContrast("#d568ea", "#3a3222")!;
    expect(contrastRatio(darkSelected, "#3a3222")).toBeGreaterThanOrEqual(4.5);

    const lightSelected = ensureTokenContrast("#a631be", "#e5decb")!;
    expect(contrastRatio(lightSelected, "#e5decb")).toBeGreaterThanOrEqual(4.5);
  });
});
