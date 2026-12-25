import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import type {
  BackgroundTaskProcesses,
  TaskAfterRestart,
} from "../../../backgroundTasks/BackgroundTaskProcesses.ts";
import { makeRestartedBackgroundTaskHandlers } from "./restartedBackgroundTasks.ts";

const goneTask = (taskId: string): TaskAfterRestart => ({
  threadId: `thread-${taskId}`,
  taskId,
  taskType: null,
  task: { taskId, label: null, state: "ended" },
  open: true,
  vibe: false,
});

it.effect("closes the other survivors when one can't be written, and tries that one again", () =>
  Effect.gen(function* () {
    const survivors = new Map(["first", "second"].map((id) => [id, goneTask(id)]));
    const attempts: Array<string> = [];
    const told: Array<string> = [];
    const unused = () => Effect.die("not used here");
    const processes: BackgroundTaskProcesses["Service"] = {
      started: unused,
      forget: unused,
      link: Effect.void,
      afterRestart: unused,
      survivor: unused,
      notice: unused,
      recheckSurvivors: Effect.sync(() => ({ ended: [...survivors.values()], remaining: 0 })),
      ended: (task) => Effect.sync(() => void survivors.delete(task.taskId)),
      tell: (threadId) => Effect.sync(() => void told.push(threadId)),
    };
    const { followSurvivingTasks } = makeRestartedBackgroundTaskHandlers({
      backgroundTaskProcesses: processes,
      appendTaskStoppedActivity: ({ taskId }) =>
        Effect.suspend(() => {
          attempts.push(taskId);
          return attempts.length === 1
            ? Effect.die("the write failed")
            : Effect.succeed({ sequence: 1 });
        }),
      processStartedAtEpochMs: 0,
      orchestrationEngine: undefined as never,
      projectionSnapshotQuery: undefined as never,
      serverCommandId: undefined as never,
      serverEventId: undefined as never,
    });

    const following = yield* Effect.forkChild(followSurvivingTasks());
    yield* TestClock.adjust("1 second");
    expect(attempts).toEqual(["first", "second"]);
    expect(told).toEqual(["thread-second"]);

    yield* TestClock.adjust("5 minutes");
    expect(attempts).toEqual(["first", "second", "first"]);
    expect(told).toEqual(["thread-second", "thread-first"]);

    // Nothing is left to follow, so it ends.
    yield* TestClock.adjust("5 minutes");
    yield* Fiber.join(following);
    expect(attempts).toHaveLength(3);
  }),
);
