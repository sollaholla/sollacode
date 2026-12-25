import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProcessTableReadError, type ProcessTableRow } from "../process/processTable.ts";
import { noteChatProcess } from "../provider/chatProcessRoots.ts";
import {
  markProcessShuttingDown,
  resetProcessShutdownForTesting,
} from "../provider/processShutdown.ts";
import * as BackgroundTaskProcesses from "./BackgroundTaskProcesses.ts";

const T0 = Date.parse("2026-12-24T10:00:00.000Z");
const threadId = "thread-studio";
const build = { threadId, taskId: "task-build" };
const row = (pid: number, parentPid: number, secondsAfter: number): ProcessTableRow => ({
  pid,
  parentPid,
  startedAtMs: T0 + secondsAfter * 1_000,
});
const provider = row(100, 1, 0);
const builder = row(200, 100, 60);

/** One server's life: its own memory over the shared database, and the process list it sees. */
const server = Effect.fn(function* (rows: ReadonlyArray<ProcessTableRow> | "unreadable") {
  const scope = yield* Scope.make();
  const seen = { rows, reads: 0 };
  const tasks = yield* BackgroundTaskProcesses.make({
    readProcessTable: Effect.suspend(() => {
      seen.reads += 1;
      return seen.rows === "unreadable"
        ? Effect.fail(new ProcessTableReadError({ detail: "test" }))
        : Effect.succeed(seen.rows);
    }),
  }).pipe(Scope.provide(scope));
  return { tasks, seen, quit: Scope.close(scope, Exit.void) };
});

/** What the check after a restart reports, by task. */
const statesAfterRestart = Effect.fn(function* (
  tasks: BackgroundTaskProcesses.BackgroundTaskProcesses["Service"],
  open: ReadonlyArray<BackgroundTaskProcesses.TaskKey>,
) {
  let reported: ReadonlyArray<BackgroundTaskProcesses.TaskAfterRestart> = [];
  yield* tasks.afterRestart(open, (entries) =>
    Effect.sync(() => {
      reported = entries;
    }),
  );
  return reported;
});

const startBuild = Effect.fn(function* (rows: ReadonlyArray<ProcessTableRow>) {
  noteChatProcess(threadId, provider.pid, provider.startedAtMs);
  const before = yield* server(rows);
  yield* before.tasks.started({
    ...build,
    taskType: "local_bash",
    startedAt: "2026-12-24T10:01:00.000Z",
  });
  yield* before.tasks.link;
  return before;
});

afterEach(resetProcessShutdownForTesting);

it.layer(SqlitePersistenceMemory, { excludeTestServices: false })(
  "background task processes",
  (it) => {
    it.effect("reports a task whose process outlived the server as running", () =>
      Effect.gen(function* () {
        const before = yield* startBuild([provider, builder]);
        yield* before.quit;
        const after = yield* server([row(200, 1, 60)]);

        expect(yield* statesAfterRestart(after.tasks, [build])).toEqual([
          {
            ...build,
            taskType: null,
            task: { taskId: build.taskId, label: null, state: "running", processId: 200 },
            open: true,
            vibe: false,
          },
        ]);
        expect(yield* after.tasks.survivor(build)).toBe(200);

        // It is checked again by the next server too.
        yield* after.quit;
        const later = yield* server([row(200, 1, 60)]);
        expect((yield* statesAfterRestart(later.tasks, [build]))[0]?.task.state).toBe("running");

        // Once it has gone, it is no longer a survivor.
        later.seen.rows = [provider];
        const { ended, remaining } = yield* later.tasks.recheckSurvivors;
        expect(ended.map((entry) => entry.task.state)).toEqual(["ended"]);
        expect(remaining).toBe(0);
        yield* later.tasks.ended(build);
        expect(yield* later.tasks.survivor(build)).toBeUndefined();
        yield* later.quit;
      }),
    );

    it.effect("does not take a reused process number for the task", () =>
      Effect.gen(function* () {
        const before = yield* startBuild([provider, builder]);
        yield* before.quit;
        const after = yield* server([row(200, 1, 3_600)]);
        const [entry] = yield* statesAfterRestart(after.tasks, [build]);
        expect(entry?.task.state).toBe("ended");
        expect(yield* after.tasks.survivor(build)).toBeUndefined();
        yield* after.quit;
      }),
    );

    it.effect("says it can't confirm a task without a record or when the list can't be read", () =>
      Effect.gen(function* () {
        const before = yield* startBuild([provider, builder]);
        yield* before.quit;
        const unread = yield* server("unreadable");
        expect((yield* statesAfterRestart(unread.tasks, [build]))[0]?.task.state).toBe(
          "unconfirmed",
        );
        yield* unread.quit;

        const after = yield* server([builder]);
        expect((yield* statesAfterRestart(after.tasks, [build]))[0]?.task.state).toBe(
          "unconfirmed",
        );
        // Nothing was on record, so there was nothing to look up.
        expect(after.seen.reads).toBe(0);
        yield* after.quit;
      }),
    );

    it.effect("forgets a task that ended, but not one the shutdown cut off", () =>
      Effect.gen(function* () {
        const finished = yield* startBuild([provider, builder]);
        yield* finished.tasks.ended(build);
        yield* finished.quit;
        const second = yield* server([builder]);
        expect(yield* statesAfterRestart(second.tasks, [])).toEqual([]);
        yield* second.quit;

        const cutOff = yield* startBuild([provider, builder]);
        markProcessShuttingDown();
        yield* cutOff.tasks.ended(build);
        yield* cutOff.quit;
        resetProcessShutdownForTesting();
        const third = yield* server([builder]);
        const [entry] = yield* statesAfterRestart(third.tasks, []);
        expect(entry).toMatchObject({ open: false, task: { state: "running", processId: 200 } });
        yield* third.tasks.ended(build);
        yield* third.quit;
      }),
    );

    it.effect("closes a Vibe chat's tasks even when a process is still running", () =>
      Effect.gen(function* () {
        const vibe = { threadId: "vibe-item:11111111-2222-4333-8444-555555555555:1", taskId: "t" };
        noteChatProcess(vibe.threadId, provider.pid, provider.startedAtMs);
        const before = yield* server([provider, builder]);
        yield* before.tasks.started({
          ...vibe,
          taskType: null,
          startedAt: "2026-12-24T10:01:00.000Z",
        });
        yield* before.tasks.link;
        yield* before.quit;
        const after = yield* server([builder]);
        const [entry] = yield* statesAfterRestart(after.tasks, [vibe]);
        expect(entry).toMatchObject({ vibe: true, task: { state: "running" } });
        expect(yield* after.tasks.survivor(vibe)).toBeUndefined();
        yield* after.quit;
      }),
    );

    it.effect("looks a new task's process up by itself, and not after the task has ended", () =>
      Effect.gen(function* () {
        noteChatProcess(threadId, provider.pid, provider.startedAtMs);
        const running = yield* server([provider, builder]);
        yield* running.tasks.started({
          ...build,
          taskType: "local_bash",
          startedAt: "2026-12-24T10:01:00.000Z",
        });
        yield* TestClock.adjust("1 second");
        expect(running.seen.reads).toBe(1);
        yield* running.tasks.ended(build);
        yield* TestClock.adjust("2 minutes");
        expect(running.seen.reads).toBe(1);
        yield* running.quit;
      }),
    );

    it.effect("reads the process list once for a subagent, which has no process of its own", () =>
      Effect.gen(function* () {
        noteChatProcess(threadId, provider.pid, provider.startedAtMs);
        const running = yield* server([provider]);
        const agent = { threadId, taskId: "task-agent" };
        yield* running.tasks.started({
          ...agent,
          taskType: "local_agent",
          startedAt: "2026-12-24T10:01:00.000Z",
        });
        yield* TestClock.adjust("2 minutes");
        expect(running.seen.reads).toBe(1);
        yield* running.tasks.ended(agent);
        yield* running.quit;
      }),
    );

    it.effect("adds one notice to the next message, with each task's newest state", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { tasks, quit } = yield* server([]);
        yield* tasks.afterRestart([], () => Effect.void);
        expect(yield* tasks.notice(threadId)).toBeUndefined();

        yield* tasks.tell(threadId, [
          { ...build, label: "x", state: "running", processId: 200 },
          { taskId: "task-lint", label: null, state: "unconfirmed" },
        ]);
        const first = yield* tasks.notice(threadId);
        expect(first?.text).toContain("still running as process 200");
        expect(first?.text).toContain("can't be confirmed");
        // The send failed, so nothing was acknowledged: it is said again.
        expect((yield* tasks.notice(threadId))?.text).toBe(first?.text);

        // The build ends before the message is confirmed: that is still to be said.
        yield* tasks.tell(threadId, [{ taskId: build.taskId, label: null, state: "ended" }]);
        yield* first!.acknowledge;
        const second = yield* tasks.notice(threadId);
        expect(second?.text).toContain("no longer running");
        expect(second?.text).not.toContain("process 200");
        yield* second!.acknowledge;
        expect(yield* tasks.notice(threadId)).toBeUndefined();

        yield* tasks.tell(threadId, [{ taskId: build.taskId, label: null, state: "ended" }]);
        yield* tasks.forget(threadId);
        expect(yield* sql`SELECT * FROM background_task_notices`).toEqual([]);
        yield* quit;
      }),
    );

    it.effect("holds a message until the check after a restart is done, and no longer", () =>
      Effect.gen(function* () {
        const { tasks, quit } = yield* server([]);
        const early = yield* tasks.notice(threadId).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        expect(early.pollUnsafe()).toBeUndefined();
        yield* tasks.afterRestart([build], () =>
          tasks.tell(threadId, [{ taskId: build.taskId, label: null, state: "ended" }]),
        );
        const notice = yield* Fiber.join(early);
        expect(notice?.text).toContain("no longer running");
        yield* notice!.acknowledge;
        yield* quit;

        const stuck = yield* server([]);
        const waiting = yield* stuck.tasks.notice(threadId).pipe(Effect.forkChild);
        yield* TestClock.adjust("30 seconds");
        expect(yield* Fiber.join(waiting)).toBeUndefined();
        // Only the first message waits for a check that never finishes.
        expect(yield* stuck.tasks.notice(threadId)).toBeUndefined();
        yield* stuck.quit;
      }),
    );
  },
);

describe("the stored record", () => {
  it.effect("holds process numbers and start times only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const before = yield* startBuild([provider, builder]);
      expect(yield* sql`SELECT * FROM background_task_processes`).toEqual([
        {
          thread_id: threadId,
          task_id: build.taskId,
          processes_json: `[[{"pid":200,"startedAtMs":${builder.startedAtMs}}]]`,
        },
      ]);
      yield* before.quit;
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );
});
