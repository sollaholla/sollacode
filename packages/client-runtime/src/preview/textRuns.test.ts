import { describe, expect, it } from "vite-plus/test";

import { splitTextRuns } from "./textRuns.ts";

describe("splitTextRuns", () => {
  it("keeps short text whole and drops empty text", () => {
    expect(splitTextRuns("hello", 10)).toEqual(["hello"]);
    expect(splitTextRuns("", 10)).toEqual([]);
  });

  it("cuts long text into runs no longer than the limit", () => {
    expect(splitTextRuns("abcdefg", 3)).toEqual(["abc", "def", "g"]);
  });

  it("never splits a character made of two units", () => {
    const runs = splitTextRuns("ab😀cd", 3);
    expect(runs).toEqual(["ab", "😀c", "d"]);
    expect(runs.join("")).toBe("ab😀cd");
    for (const run of runs) expect(run.length).toBeLessThanOrEqual(3);
  });
});
