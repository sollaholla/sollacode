import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import type { OrchestrationThreadActivity } from "@t3tools/contracts";

import {
  applyProviderTaskDismissals,
  canStopProviderTask,
  countActiveProviderTasks,
  describeSendOverRunningTasks,
  deriveProviderTasks,
  foldProviderTasks,
  providerTaskStatusLabel,
  providerTaskTypeLabel,
  type ProviderTask,
} from "./providerTasks.ts";

function activity(
  kind: string,
  createdAt: string,
  payload: Record<string, unknown>,
): OrchestrationThreadActivity {
  return { kind, createdAt, payload } as unknown as OrchestrationThreadActivity;
}

describe("a task whose process outlived a restart", () => {
  const rows = [
    activity("task.started", "2026-08-01T10:00:00Z", { taskId: "a1", detail: "Serve the preview" }),
    activity("task.started", "2026-08-01T10:05:00Z", {
      taskId: "a1",
      detail: "Serve the preview",
      survivingProcessId: 4321,
    }),
  ];

  it("stays running after its session ended, without a Stop that can't work", () => {
    const [task] = foldProviderTasks(rows, { providerSessionEnded: true });
    NodeAssert.equal(task?.status, "running");
    NodeAssert.equal(task?.startedAt, "2026-08-01T10:00:00Z");
    NodeAssert.equal(canStopProviderTask({ task: task! }), false);
  });

  it("closes when the server reports the process gone", () => {
    const [task] = foldProviderTasks([
      ...rows,
      activity("task.completed", "2026-08-01T10:10:00Z", { taskId: "a1", status: "stopped" }),
    ]);
    NodeAssert.equal(task?.status, "stopped");
  });
});

describe("deriveProviderTasks", () => {
  it("loads the final metadata replacement from a fresh persisted activity snapshot", () => {
    // The SQL projection replaces progress and completion under one lifecycle ID.
    // Only the started row and final metadata completion survive a fresh reload.
    const rows = [
      activity("task.started", "2026-01-01T00:00:00.000Z", {
        taskId: "codex-subagent:child",
        detail: "Codex subagent child",
        taskType: "local_agent",
      }),
      activity("task.completed", "2026-01-01T00:00:01.000Z", {
        taskId: "codex-subagent:child",
        title: "Codex subagent /root/installed_task_probe",
        status: "completed",
        metadataOnly: true,
        usage: { total_tokens: 1234 },
      }),
    ];
    const tasks = foldProviderTasks(rows);
    NodeAssert.equal(tasks.length, 1);
    NodeAssert.equal(tasks[0]?.title, "Codex subagent /root/installed_task_probe");
    NodeAssert.equal(tasks[0]?.status, "completed");
    NodeAssert.equal(tasks[0]?.totalTokens, 1234);
  });

  it("keeps provider token totals as snapshots and revives only an explicitly restarted task", () => {
    const rows = [
      activity("task.started", "2026-08-01T10:00:00Z", {
        taskId: "codex-subagent:child",
        detail: "Codex subagent image preview",
        taskType: "local_agent",
      }),
      activity("task.progress", "2026-08-01T10:00:05Z", {
        taskId: "codex-subagent:child",
        title: "Codex subagent image preview",
        usage: { total_tokens: 1234 },
      }),
      activity("task.progress", "2026-08-01T10:00:06Z", {
        taskId: "codex-subagent:child",
        title: "Codex subagent image preview",
        usage: { total_tokens: 1234 },
      }),
      activity("task.completed", "2026-08-01T10:00:07Z", {
        taskId: "codex-subagent:child",
        status: "completed",
      }),
    ];
    NodeAssert.equal(foldProviderTasks(rows)[0]?.totalTokens, 1234);
    NodeAssert.equal(foldProviderTasks(rows)[0]?.status, "completed");
    rows.push(
      activity("task.started", "2026-08-01T10:00:08Z", {
        taskId: "codex-subagent:child",
        detail: "Codex subagent image preview",
      }),
    );
    NodeAssert.equal(
      deriveProviderTasks(rows, { nowMs: Date.parse("2026-08-01T10:01:00Z") })[0]?.status,
      "running",
    );
    NodeAssert.equal(
      deriveProviderTasks([rows[0]!], { nowMs: Date.parse("2026-08-01T10:01:00Z") })[0]
        ?.totalTokens,
      null,
    );
  });

  it("folds start, progress and completion into one row", () => {
    const tasks = foldProviderTasks([
      activity("task.started", "2026-08-01T10:00:00Z", {
        taskId: "a1",
        taskType: "local_agent",
        detail: "Explore interaction modes",
      }),
      activity("task.progress", "2026-08-01T10:00:05Z", {
        taskId: "a1",
        title: "Running grep",
        lastToolName: "Bash",
        usage: { tool_uses: 4 },
      }),
      activity("task.completed", "2026-08-01T10:00:09Z", {
        taskId: "a1",
        status: "completed",
        summary: "Found 3 files",
      }),
    ]);

    NodeAssert.equal(tasks.length, 1);
    NodeAssert.deepEqual(
      {
        taskId: tasks[0]?.taskId,
        taskType: tasks[0]?.taskType,
        title: tasks[0]?.title,
        summary: tasks[0]?.summary,
        status: tasks[0]?.status,
        startedAt: tasks[0]?.startedAt,
        toolUses: tasks[0]?.toolUses,
      },
      {
        taskId: "a1",
        taskType: "local_agent",
        title: "Running grep",
        summary: "Found 3 files",
        status: "completed",
        startedAt: "2026-08-01T10:00:00Z",
        toolUses: 4,
      },
    );
  });

  it("keeps a task running until it completes", () => {
    const tasks = deriveProviderTasks(
      [
        activity("task.started", "2026-08-01T10:00:00Z", { taskId: "a1", detail: "Work" }),
        activity("task.progress", "2026-08-01T10:00:05Z", { taskId: "a1", title: "Still going" }),
      ],
      { nowMs: Date.parse("2026-08-01T10:00:10Z") },
    );
    NodeAssert.equal(tasks[0]?.status, "running");
    NodeAssert.equal(countActiveProviderTasks(tasks), 1);
  });

  // Observed 2026-08-05: the "3D Modeling Trial" thread showed a running
  // background task while its session was stopped and nothing was executing.
  // The fold only ever leaves "running" on a `task.completed` event, so a
  // runtime that dies mid-task strands the row as live forever.
  it("reports tasks as stopped once the provider session is torn down", () => {
    const activities = [
      activity("task.started", "2026-08-01T10:00:00Z", { taskId: "a1", detail: "Work" }),
      activity("task.progress", "2026-08-01T10:00:05Z", { taskId: "a1", title: "Still going" }),
    ];
    const nowMs = Date.parse("2026-08-01T10:00:10Z");

    // Same input, live session: still running.
    NodeAssert.equal(deriveProviderTasks(activities, { nowMs })[0]?.status, "running");

    const settled = foldProviderTasks(activities, { providerSessionEnded: true });
    NodeAssert.equal(settled[0]?.status, "stopped");
    NodeAssert.equal(countActiveProviderTasks(settled), 0);
    // Stopped work clears itself from the list, like completed work.
    NodeAssert.equal(
      deriveProviderTasks(activities, { nowMs, providerSessionEnded: true }).length,
      0,
    );
  });

  it("does not rewrite a task that already reported how it finished", () => {
    const settled = foldProviderTasks(
      [
        activity("task.started", "2026-08-01T10:00:00Z", { taskId: "a1", detail: "Work" }),
        activity("task.completed", "2026-08-01T10:00:01Z", { taskId: "a1", status: "failed" }),
      ],
      { providerSessionEnded: true },
    );
    NodeAssert.equal(settled[0]?.status, "failed");
    NodeAssert.equal(
      deriveProviderTasks(
        [
          activity("task.started", "2026-08-01T10:00:00Z", { taskId: "a1", detail: "Work" }),
          activity("task.completed", "2026-08-01T10:00:01Z", { taskId: "a1", status: "failed" }),
        ],
        { nowMs: Date.parse("2026-08-01T10:00:02Z"), providerSessionEnded: true },
      ).length,
      0,
    );
  });

  it("stamps a stopped long-running command with the session end time", () => {
    const activities = [
      activity("task.started", "2026-08-01T10:00:00Z", {
        taskId: "capture",
        taskType: "local_bash",
        detail: "Capture the ground camera",
      }),
    ];
    const options = { providerSessionEnded: true, providerSessionEndedAt: "2026-08-01T11:00:00Z" };
    const tasks = foldProviderTasks(activities, options);
    NodeAssert.equal(tasks[0]?.status, "stopped");
    NodeAssert.equal(tasks[0]?.updatedAt, options.providerSessionEndedAt);
    NodeAssert.equal(
      deriveProviderTasks(activities, { ...options, nowMs: Date.parse("2026-08-01T11:01:00Z") })
        .length,
      0,
    );
  });

  it("preserves a failed status in foldProviderTasks and auto-clears it from deriveProviderTasks", () => {
    const activities = [
      activity("task.started", "2026-08-01T10:00:00Z", { taskId: "a1", detail: "Work" }),
      activity("task.completed", "2026-08-01T10:00:01Z", { taskId: "a1", status: "failed" }),
    ];
    const folded = foldProviderTasks(activities);
    NodeAssert.equal(folded[0]?.status, "failed");
    NodeAssert.equal(countActiveProviderTasks(folded), 0);
    NodeAssert.deepEqual(
      deriveProviderTasks(activities, { nowMs: Date.parse("2026-08-01T10:00:02Z") }),
      [],
    );
  });

  it("shows progress for a task whose start was never seen", () => {
    // The events are independent; dropping these would hide long-running work.
    const tasks = deriveProviderTasks(
      [activity("task.progress", "2026-08-01T10:00:05Z", { taskId: "orphan", title: "Running" })],
      { nowMs: Date.parse("2026-08-01T10:00:10Z") },
    );
    NodeAssert.equal(tasks.length, 1);
    NodeAssert.equal(tasks[0]?.status, "running");
  });

  it("orders running tasks most-recently-updated first and excludes finished work", () => {
    const tasks = deriveProviderTasks(
      [
        activity("task.started", "2026-08-01T09:00:00Z", { taskId: "done", detail: "Done" }),
        activity("task.completed", "2026-08-01T09:00:05Z", { taskId: "done", status: "failed" }),
        activity("task.started", "2026-08-01T09:00:01Z", { taskId: "older-live", detail: "Older" }),
        activity("task.started", "2026-08-01T09:00:04Z", { taskId: "newer-live", detail: "Newer" }),
      ],
      { nowMs: Date.parse("2026-08-01T09:00:10Z") },
    );
    NodeAssert.deepEqual(
      tasks.map((task) => task.taskId),
      ["newer-live", "older-live"],
    );
  });

  it("ignores unrelated activities and entries without a task id", () => {
    const tasks = deriveProviderTasks([
      activity("tool.started", "2026-08-01T10:00:00Z", { itemType: "command_execution" }),
      activity("task.started", "2026-08-01T10:00:01Z", { detail: "no id" }),
    ]);
    NodeAssert.deepEqual(tasks, []);
  });

  it("auto-dismisses a silent running task past the staleness threshold instead of stranding a ghost", () => {
    // The real failure: a runtime dies or finishes without emitting task.completed,
    // and the task lingers as "No updates for Xm" until manually dismissed.
    const nowMs = Date.parse("2026-08-01T14:31:00Z");
    const tasks = deriveProviderTasks(
      [activity("task.started", "2026-08-01T12:33:00Z", { taskId: "ghost", detail: "Render" })],
      { nowMs },
    );
    NodeAssert.deepEqual(tasks, []);
    NodeAssert.equal(
      providerTaskStatusLabel(
        {
          taskId: "ghost",
          taskType: "local_agent",
          title: "Render",
          summary: null,
          lastToolName: null,
          status: "stale",
          startedAt: "2026-08-01T12:33:00Z",
          updatedAt: "2026-08-01T12:33:00Z",
          toolUses: null,
        },
        nowMs,
      ),
      "No updates for 1h",
    );
  });

  it("drops stale and day-old ghosts while keeping recently active tasks", () => {
    const nowMs = Date.parse("2026-08-04T14:00:00Z");
    const tasks = deriveProviderTasks(
      [
        activity("task.started", "2026-08-01T10:00:00Z", { taskId: "g3", detail: "3 days" }),
        activity("task.started", "2026-08-02T10:00:00Z", { taskId: "g2", detail: "2 days" }),
        activity("task.started", "2026-08-03T10:00:00Z", { taskId: "g1", detail: "1 day" }),
        activity("task.started", "2026-08-04T13:00:00Z", { taskId: "stale-1h", detail: "1 hour" }),
        activity("task.started", "2026-08-04T13:45:00Z", { taskId: "recent", detail: "15 min" }),
      ],
      { nowMs },
    );
    NodeAssert.deepEqual(
      tasks.map((task) => task.taskId),
      ["recent"],
    );
    NodeAssert.equal(tasks[0]?.status, "running");
  });

  it("keeps a recently-updated running task running", () => {
    const nowMs = Date.parse("2026-08-01T14:31:00Z");
    const tasks = deriveProviderTasks(
      [activity("task.progress", "2026-08-01T14:29:00Z", { taskId: "live", title: "Working" })],
      { nowMs },
    );
    NodeAssert.equal(tasks[0]?.status, "running");
    NodeAssert.equal(countActiveProviderTasks(tasks), 1);
  });

  it("does not flag a long build that has simply not reported yet", () => {
    // Background commands emit no progress events, so a 20-minute build looks
    // identical to a dead one until the threshold. It must still read running.
    const nowMs = Date.parse("2026-08-01T14:31:00Z");
    const tasks = deriveProviderTasks(
      [activity("task.started", "2026-08-01T14:11:00Z", { taskId: "build", detail: "Building" })],
      { nowMs },
    );
    NodeAssert.equal(tasks[0]?.status, "running");
  });

  it("auto-clears completed, stopped, and failed work while keeping running work", () => {
    const nowMs = Date.parse("2026-08-02T12:00:00Z");
    const tasks = deriveProviderTasks(
      [
        activity("task.started", "2026-08-02T11:30:00Z", { taskId: "old-done", detail: "Old" }),
        activity("task.completed", "2026-08-02T11:40:00Z", {
          taskId: "old-done",
          status: "completed",
        }),
        activity("task.started", "2026-08-02T11:50:00Z", { taskId: "fresh", detail: "New" }),
        activity("task.completed", "2026-08-02T11:55:00Z", {
          taskId: "fresh",
          status: "stopped",
        }),
        activity("task.started", "2026-08-02T11:50:00Z", { taskId: "broke", detail: "Boom" }),
        activity("task.completed", "2026-08-02T11:58:00Z", {
          taskId: "broke",
          status: "failed",
        }),
        activity("task.started", "2026-08-02T11:59:00Z", { taskId: "live", detail: "Active" }),
      ],
      { nowMs },
    );
    NodeAssert.deepEqual(
      tasks.map((task) => task.taskId),
      ["live"],
    );
  });

  it("drops a burst of failed rows while never capping live work", () => {
    const nowMs = Date.parse("2026-08-01T12:06:00Z");
    const burst = Array.from({ length: 25 }, (_, index) =>
      activity("task.completed", `2026-08-01T12:05:${String(index).padStart(2, "0")}Z`, {
        taskId: `t${index}`,
        status: "failed",
      }),
    );
    const tasks = deriveProviderTasks(
      [
        activity("task.progress", "2026-08-01T12:05:59Z", { taskId: "live", title: "Live" }),
        ...burst,
      ],
      { nowMs },
    );
    NodeAssert.deepEqual(
      tasks.map((task) => task.taskId),
      ["live"],
    );
  });

  it("keeps live work while auto-dismissing failed work and stale ghosts", () => {
    const nowMs = Date.parse("2026-08-01T14:00:00Z");
    const tasks = deriveProviderTasks(
      [
        activity("task.started", "2026-08-01T13:59:00Z", { taskId: "done", detail: "Done" }),
        activity("task.completed", "2026-08-01T13:59:30Z", { taskId: "done", status: "failed" }),
        activity("task.started", "2026-08-01T10:00:00Z", { taskId: "ghost", detail: "Ghost" }),
        activity("task.progress", "2026-08-01T13:59:50Z", { taskId: "live", title: "Live" }),
      ],
      { nowMs },
    );
    NodeAssert.deepEqual(
      tasks.map((task) => task.taskId),
      ["live"],
    );
  });

  it("keeps a Monitor watching until the provider reports its terminal state", () => {
    const start = activity("task.started", "2026-08-01T10:00:00Z", {
      taskId: "watch",
      taskType: "local_monitor",
      detail: "Watch the build log",
    });
    const [watching] = deriveProviderTasks([start], { nowMs: Date.parse("2026-08-01T10:01:00Z") });
    NodeAssert.ok(watching);
    NodeAssert.equal(providerTaskTypeLabel(watching), "Monitor");
    NodeAssert.equal(providerTaskStatusLabel(watching), "Watching");
    const [finished] = foldProviderTasks([
      start,
      activity("task.completed", "2026-08-01T10:02:00Z", {
        taskId: "watch",
        status: "completed",
      }),
    ]);
    NodeAssert.ok(finished);
    NodeAssert.equal(providerTaskStatusLabel(finished), "Completed");
    NodeAssert.equal(countActiveProviderTasks([finished]), 0);
  });

  it("labels task types and statuses for display", () => {
    const [task] = deriveProviderTasks(
      [
        activity("task.started", "2026-08-01T10:00:00Z", {
          taskId: "a1",
          taskType: "local_bash",
          detail: "Build",
        }),
        activity("task.progress", "2026-08-01T10:00:01Z", {
          taskId: "a1",
          title: "Build",
          lastToolName: "Bash",
        }),
      ],
      { nowMs: Date.parse("2026-08-01T10:00:10Z") },
    );
    NodeAssert.ok(task);
    NodeAssert.equal(providerTaskTypeLabel(task), "Background command");
    NodeAssert.equal(providerTaskStatusLabel(task), "Running · Bash");
  });
});

describe("provider task dismissals", () => {
  it("keeps a model-switch dismissal hidden until newer runtime activity proves the task is alive", () => {
    const running: ProviderTask = {
      taskId: "ghost",
      taskType: "local_agent",
      title: "Old model task",
      summary: null,
      lastToolName: null,
      status: "running",
      startedAt: "2026-09-01T12:00:00Z",
      updatedAt: "2026-09-01T12:00:05Z",
      toolUses: null,
    };
    const dismissals = { ghost: "2026-09-01T12:00:10Z" };
    NodeAssert.deepEqual(applyProviderTaskDismissals([running], dismissals), []);
    NodeAssert.deepEqual(
      applyProviderTaskDismissals([{ ...running, updatedAt: "2026-09-01T12:00:11Z" }], dismissals),
      [{ ...running, updatedAt: "2026-09-01T12:00:11Z" }],
    );
  });
});

describe("canStopProviderTask", () => {
  function task(overrides: Partial<ProviderTask> = {}): ProviderTask {
    return {
      taskId: "a1",
      taskType: "local_bash",
      title: "Poll the box",
      summary: null,
      lastToolName: null,
      status: "running",
      startedAt: "2026-08-01T10:00:00Z",
      updatedAt: "2026-08-01T10:00:00Z",
      toolUses: null,
      ...overrides,
    };
  }

  /**
   * There is no driver input any more, and that is the fix: only Claude and
   * Grok announce tasks, so a row still showing under Muse belongs to a
   * runtime the provider switch already tore down. Gating the control on the
   * current driver hid it exactly there, leaving the row claiming to run
   * forever with nothing to press. The server settles that row instead.
   */
  it("allows stopping a running task whatever the thread is running now", () => {
    NodeAssert.equal(canStopProviderTask({ task: task() }), true);
  });

  it("refuses on anything not confidently running", () => {
    for (const status of ["stale", "completed", "failed", "stopped"] as const) {
      NodeAssert.equal(canStopProviderTask({ task: task({ status }) }), false, status);
    }
  });

  it("refuses on server-side plan refreshes, which have no provider task behind them", () => {
    NodeAssert.equal(canStopProviderTask({ task: task({ taskType: "plan-refresh" }) }), false);
  });
});

describe("describeSendOverRunningTasks", () => {
  it("names the count and the consequence", () => {
    NodeAssert.equal(
      describeSendOverRunningTasks(1),
      "1 background task is still running. Sending now will cancel it. Send anyway?",
    );
    NodeAssert.equal(
      describeSendOverRunningTasks(3),
      "3 background tasks are still running. Sending now will cancel them. Send anyway?",
    );
  });
});
