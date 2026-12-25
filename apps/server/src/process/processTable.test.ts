import { describe, expect, it } from "@effect/vitest";

import { isSameProcess, parsePosixProcessTable, parseWindowsProcessTable } from "./processTable.ts";

describe("process table", () => {
  it("reads the start times ps prints in UTC", () => {
    expect(
      parsePosixProcessTable(
        "    1     0 Tue Dec 22 17:25:29 2026    \n  335     1 Sat Jan  3 07:05:01 2026\nnoise\n",
      ),
    ).toEqual([
      { pid: 1, parentPid: 0, startedAtMs: Date.UTC(2026, 11, 22, 17, 25, 29) },
      { pid: 335, parentPid: 1, startedAtMs: Date.UTC(2026, 0, 3, 7, 5, 1) },
    ]);
  });

  it("reads the Windows listing and skips lines it does not understand", () => {
    expect(parseWindowsProcessTable("4 0 1766424329123\r\n\r\nWARNING: slow\r\n9 4 nope")).toEqual([
      { pid: 4, parentPid: 0, startedAtMs: 1766424329123 },
    ]);
  });

  it("tells a reused number apart by its start time", () => {
    const saved = { pid: 4321, startedAtMs: 1_000_000 };
    expect(isSameProcess(saved, { pid: 4321, startedAtMs: 1_001_000 })).toBe(true);
    expect(isSameProcess(saved, { pid: 4321, startedAtMs: 1_060_000 })).toBe(false);
    expect(isSameProcess(saved, { pid: 4322, startedAtMs: 1_000_000 })).toBe(false);
  });
});
