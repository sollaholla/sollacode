import { describe, expect, it } from "@effect/vitest";

import type { ProcessTableRow } from "../process/processTable.ts";
import { linkTaskProcesses, taskProcessState, type LinkableTask } from "./taskProcessLinks.ts";

const T0 = 1_800_000_000_000;
const row = (pid: number, parentPid: number, secondsAfter: number): ProcessTableRow => ({
  pid,
  parentPid,
  startedAtMs: T0 + secondsAfter * 1_000,
});
const task = (secondsAfter: number, over: Partial<LinkableTask> = {}): LinkableTask => ({
  taskType: "local_bash",
  startedAtMs: T0 + secondsAfter * 1_000,
  groups: [],
  ...over,
});
const roots = [{ pid: 100, startedAtMs: T0 }];
// The provider, and a tool server it started with the session.
const session = [row(100, 1, 0), row(101, 100, 1)];
const pids = (groups: ReadonlyArray<ReadonlyArray<{ readonly pid: number }>>) =>
  groups.map((group) => group.map((process) => process.pid));

describe("linking background tasks to processes", () => {
  it("links a command to the process started for it, with what that started", () => {
    const [groups] = linkTaskProcesses({
      rows: [...session, row(200, 100, 60), row(201, 200, 61), row(900, 1, 60)],
      roots,
      tasks: [task(60)],
    });
    expect(pids(groups!)).toEqual([[200, 201]]);
  });

  it("leaves out what the provider started with itself", () => {
    const [groups] = linkTaskProcesses({
      rows: [...session, row(200, 100, 6)],
      roots,
      tasks: [task(6)],
    });
    expect(pids(groups!)).toEqual([[200]]);
  });

  it("links a subagent to the provider process it runs in", () => {
    const [groups] = linkTaskProcesses({
      rows: [...session, row(200, 100, 60)],
      roots,
      tasks: [task(60, { taskType: "local_agent" })],
    });
    expect(pids(groups!)).toEqual([[100]]);
  });

  it("does not guess between a task's process and another command", () => {
    const rows = [...session, row(200, 100, 60), row(300, 100, 59)];
    expect(linkTaskProcesses({ rows, roots, tasks: [task(60)] })).toEqual([[]]);
    // The other command has finished by the next look.
    const [groups] = linkTaskProcesses({ rows: rows.slice(0, 3), roots, tasks: [task(60)] });
    expect(pids(groups!)).toEqual([[200]]);
  });

  it("keeps commands that started together as one set until one of them ends", () => {
    const rows = [...session, row(200, 100, 60), row(300, 100, 60)];
    const together = linkTaskProcesses({ rows, roots, tasks: [task(60), task(60)] });
    expect(together.map(pids)).toEqual([
      [[200], [300]],
      [[200], [300]],
    ]);
    expect(taskProcessState(together[0]!, rows)).toEqual({ state: "running", processId: 200 });
    // One is gone: which of the two tasks it was can't be told.
    expect(taskProcessState(together[0]!, rows.slice(0, 3))).toEqual({ state: "unconfirmed" });
    // The provider has reported one of them finished, which settles the other.
    const [rest] = linkTaskProcesses({
      rows: rows.slice(0, 3),
      roots,
      tasks: [task(60, { groups: together[1]! })],
    });
    expect(pids(rest!)).toEqual([[200]]);
  });

  it("ignores a provider number or a parent number that now belongs to something else", () => {
    expect(
      linkTaskProcesses({
        rows: [row(100, 1, 50), row(200, 100, 60)],
        roots,
        tasks: [task(60)],
      }),
    ).toEqual([[]]);
    // 100's number was given to a process newer than its supposed child.
    expect(
      linkTaskProcesses({
        rows: [row(100, 1, 3), row(200, 100, 0)],
        roots,
        tasks: [task(0)],
      }),
    ).toEqual([[]]);
  });

  it("keeps the last known processes when they have all gone", () => {
    const groups = [[{ pid: 200, startedAtMs: T0 + 60_000 }]];
    const [kept] = linkTaskProcesses({ rows: session, roots, tasks: [task(60, { groups })] });
    expect(kept).toEqual(groups);
  });
});

describe("a task after a restart", () => {
  const groups = [
    [
      { pid: 200, startedAtMs: T0 },
      { pid: 201, startedAtMs: T0 + 1_000 },
    ],
  ];

  it("is running while its process or one it started is", () => {
    expect(taskProcessState(groups, [row(200, 1, 0)])).toEqual({
      state: "running",
      processId: 200,
    });
    expect(taskProcessState(groups, [row(201, 1, 1)])).toEqual({
      state: "running",
      processId: 201,
    });
  });

  it("has ended when its number belongs to a newer process", () => {
    expect(taskProcessState(groups, [row(200, 1, 600), row(201, 1, 600)])).toEqual({
      state: "ended",
    });
  });

  it("can't be confirmed when its process was never known", () => {
    expect(taskProcessState([], [row(200, 1, 0)])).toEqual({ state: "unconfirmed" });
  });
});
