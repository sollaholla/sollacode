/**
 * Remembers which process runs each background task, so that a restarted
 * server can tell every chat which of its tasks are still running.
 *
 * A provider reports on its tasks only while its session lives, and after a
 * restart that session is gone. A command it started can live on, though, most
 * often after a crash. This service links each task to its process while it is
 * open, and compares number and start time after the restart. It only ever
 * reads the process list: it never ends anything.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { NON_WORK_TASK_TYPES } from "@t3tools/shared/backgroundTasks";

import { describeBackgroundTasks } from "../persistence/BackgroundTaskProjection.ts";
import {
  makeReadProcessTable,
  type ProcessTableRow,
  type ReadProcessTable,
} from "../process/processTable.ts";
import * as ProcessRunner from "../processRunner.ts";
import { chatProcessRoots } from "../provider/chatProcessRoots.ts";
import { isProcessShuttingDown } from "../provider/processShutdown.ts";
import { trackedThread } from "../vibe/processRegistry.ts";
import { restartNoticePrompt, type RestartedTask } from "./restartNotice.ts";
import {
  linkTaskProcesses,
  runsInsideProvider,
  taskProcessState,
  type TaskProcessGroup,
  type TaskProcessState,
} from "./taskProcessLinks.ts";

export interface TaskKey {
  readonly threadId: string;
  readonly taskId: string;
}

export interface TaskAfterRestart extends TaskKey {
  readonly task: RestartedTask;
  readonly taskType: string | null;
  /** The chat still shows the task as open. */
  readonly open: boolean;
  /** Vibe settles its own chats' leftover jobs, so theirs are closed and not announced here. */
  readonly vibe: boolean;
}

export class BackgroundTaskProcesses extends Context.Service<
  BackgroundTaskProcesses,
  {
    /** A provider announced a task. Its process is looked up shortly after. */
    readonly started: (
      task: TaskKey & { readonly taskType: string | null; readonly startedAt: string },
    ) => Effect.Effect<void>;
    /** A task ended. Ignored while the server shuts down: its process may not have. */
    readonly ended: (task: TaskKey) => Effect.Effect<void>;
    /** A chat was deleted. */
    readonly forget: (threadId: string) => Effect.Effect<void>;
    /** Reads the process list once and links the open tasks to it. */
    readonly link: Effect.Effect<void>;
    /**
     * Checks the tasks the previous server left behind and hands them to
     * `report`. `notice` waits until this has finished. Run once, at startup.
     */
    readonly afterRestart: <E, R>(
      open: ReadonlyArray<TaskKey>,
      report: (tasks: ReadonlyArray<TaskAfterRestart>) => Effect.Effect<void, E, R>,
    ) => Effect.Effect<void, E, R>;
    /** The process of a task that outlived the previous server, while it still runs. */
    readonly survivor: (task: TaskKey) => Effect.Effect<number | undefined>;
    /** Looks again at the tasks that outlived the previous server. */
    readonly recheckSurvivors: Effect.Effect<{
      readonly ended: ReadonlyArray<TaskAfterRestart>;
      readonly remaining: number;
    }>;
    /** Queues what the chat's agent is told with its next message. A task's newest state wins. */
    readonly tell: (threadId: string, tasks: ReadonlyArray<RestartedTask>) => Effect.Effect<void>;
    /** What to add to the chat's next message. Acknowledge it once the provider has it. */
    readonly notice: (
      threadId: string,
    ) => Effect.Effect<
      { readonly text: string; readonly acknowledge: Effect.Effect<void> } | undefined
    >;
  }
>()("t3/backgroundTasks/BackgroundTaskProcesses") {}

/**
 * When a new task's process is looked for. The first look is often too early
 * or ambiguous, and the later ones also pick up what the task has started.
 */
const LINK_DELAYS = [Duration.seconds(1), Duration.seconds(9), Duration.seconds(50)];
/** A prompt waits this long at most for the check that follows a restart. */
const RESTART_CHECK_WAIT = Duration.seconds(30);
/** Bounds the wait for a table row: a chat holds a handful of tasks, not hundreds. */
const MAX_NOTICE_TASKS = 50;

const ProcessGroups = Schema.fromJsonString(
  Schema.Array(Schema.Array(Schema.Struct({ pid: Schema.Number, startedAtMs: Schema.Number }))),
);
const NoticeTasks = Schema.fromJsonString(
  Schema.Array(
    Schema.Union([
      Schema.Struct({
        taskId: Schema.String,
        state: Schema.Literal("running"),
        processId: Schema.Number,
      }),
      Schema.Struct({
        taskId: Schema.String,
        state: Schema.Literals(["ended", "unconfirmed"]),
      }),
    ]),
  ),
);
const encodeGroups = Schema.encodeEffect(ProcessGroups);
const decodeGroups = Schema.decodeUnknownEffect(ProcessGroups);
const encodeNotice = Schema.encodeEffect(NoticeTasks);
const decodeNotice = Schema.decodeUnknownEffect(NoticeTasks);

interface OpenTask extends TaskKey {
  readonly taskType: string | null;
  readonly startedAtMs: number;
  groups: ReadonlyArray<TaskProcessGroup>;
}

const keyOf = ({ threadId, taskId }: TaskKey) => `${threadId}\u0000${taskId}`;

export interface BackgroundTaskProcessesOptions {
  readonly readProcessTable: ReadProcessTable;
}

export const make = Effect.fn("BackgroundTaskProcesses.make")(function* (
  options: BackgroundTaskProcessesOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Effect.scope;
  const open = new Map<string, OpenTask>();
  const survivors = new Map<
    string,
    TaskKey & { groups: ReadonlyArray<TaskProcessGroup>; processId: number }
  >();
  const wake = yield* Queue.sliding<void>(1);
  const linking = yield* Semaphore.make(1);
  const noticeWrites = yield* Semaphore.make(1);
  const restartChecked = yield* Deferred.make<void>();

  /** Losing a record costs a "can't be confirmed" after a restart; it must never fail a chat. */
  const logged =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("background-tasks.processes-failed", { operation, cause }),
        ),
      );

  // Read before any task of this server is written, so these are all the previous server's.
  const previous = yield* sql<{
    readonly threadId: string;
    readonly taskId: string;
    readonly processes: string;
  }>`
    SELECT thread_id AS "threadId", task_id AS "taskId", processes_json AS "processes"
    FROM background_task_processes
  `.pipe(
    Effect.flatMap(
      Effect.forEach(({ threadId, taskId, processes }) =>
        decodeGroups(processes).pipe(
          // An unreadable record is no record: the task can't be confirmed.
          Effect.orElseSucceed(() => []),
          Effect.map((groups) => ({ threadId, taskId, groups })),
        ),
      ),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("background-tasks.processes-failed", { operation: "load", cause }).pipe(
        Effect.as([]),
      ),
    ),
  );

  const remove = ({ threadId, taskId }: TaskKey) => sql`
    DELETE FROM background_task_processes WHERE thread_id = ${threadId} AND task_id = ${taskId}
  `;

  // The list is read before taking the permit: that can take a second or more
  // on Windows, and a task that ends must not wait for it.
  const link: BackgroundTaskProcesses["Service"]["link"] = Effect.suspend(() =>
    open.size === 0 ? Effect.succeed([]) : options.readProcessTable,
  ).pipe(
    Effect.flatMap((rows) =>
      Effect.gen(function* () {
        const byThread = Map.groupBy(open.values(), (task) => task.threadId);
        for (const [threadId, tasks] of byThread) {
          const groups = linkTaskProcesses({ rows, roots: chatProcessRoots(threadId), tasks });
          for (const [index, task] of tasks.entries()) {
            const linked = groups[index]!;
            if (linked.length === 0) continue;
            const processes = yield* encodeGroups(linked);
            if (processes === (yield* encodeGroups(task.groups))) continue;
            // The task can end while an earlier row is written.
            if (open.get(keyOf(task)) !== task) continue;
            task.groups = linked;
            yield* sql`
              INSERT INTO background_task_processes (thread_id, task_id, processes_json)
              VALUES (${threadId}, ${task.taskId}, ${processes})
              ON CONFLICT (thread_id, task_id) DO UPDATE SET processes_json = excluded.processes_json
            `;
          }
        }
      }).pipe(linking.withPermits(1)),
    ),
    logged("link"),
  );

  yield* Queue.take(wake).pipe(Effect.andThen(link), Effect.forever, Effect.forkScoped);

  const started: BackgroundTaskProcesses["Service"]["started"] = (task) =>
    Effect.gen(function* () {
      if (task.taskType !== null && NON_WORK_TASK_TYPES.includes(task.taskType)) return;
      const startedAtMs = Option.match(DateTime.make(task.startedAt), {
        onNone: () => null,
        onSome: DateTime.toEpochMillis,
      });
      const entry: OpenTask = {
        threadId: task.threadId,
        taskId: task.taskId,
        taskType: task.taskType,
        startedAtMs: startedAtMs ?? (yield* Clock.currentTimeMillis),
        groups: [],
      };
      open.set(keyOf(task), entry);
      yield* Effect.forEach(
        LINK_DELAYS,
        (delay) =>
          Effect.sleep(delay).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                open.get(keyOf(task)) !== entry ||
                (entry.groups.length > 0 && runsInsideProvider(entry.taskType))
                  ? Effect.void
                  : Queue.offer(wake, undefined),
              ),
            ),
          ),
        { discard: true },
      ).pipe(Effect.forkIn(scope));
    });

  const ended: BackgroundTaskProcesses["Service"]["ended"] = (task) =>
    Effect.gen(function* () {
      if (isProcessShuttingDown()) return;
      const key = keyOf(task);
      const known = open.delete(key);
      if (!survivors.delete(key) && !known) return;
      // Commands started together share their processes until one ends.
      for (const other of open.values()) {
        if (other.threadId === task.threadId && other.groups.length > 1) {
          yield* Queue.offer(wake, undefined);
          break;
        }
      }
      yield* linking.withPermits(1)(remove(task));
    }).pipe(logged("ended"));

  const forget: BackgroundTaskProcesses["Service"]["forget"] = (threadId) =>
    Effect.gen(function* () {
      for (const tasks of [open, survivors]) {
        for (const [key, task] of tasks) if (task.threadId === threadId) tasks.delete(key);
      }
      yield* linking.withPermits(1)(
        sql`DELETE FROM background_task_processes WHERE thread_id = ${threadId}`,
      );
      yield* sql`DELETE FROM background_task_notices WHERE thread_id = ${threadId}`;
    }).pipe(logged("forget"));

  /** The descriptions stay in the chat's own rows; nothing here keeps a copy. */
  const describe = (threadId: string, taskIds: ReadonlyArray<string>) =>
    describeBackgroundTasks(sql, { threadId, taskIds }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("background-tasks.processes-failed", {
          operation: "describe",
          cause,
        }).pipe(Effect.as([])),
      ),
      Effect.map((rows) => new Map(rows.map((row) => [row.taskId, row]))),
    );

  const withDescriptions = (
    tasks: ReadonlyArray<TaskKey & { readonly state: TaskProcessState; readonly open: boolean }>,
  ) =>
    Effect.forEach([...Map.groupBy(tasks, (task) => task.threadId)], ([threadId, ofThread]) =>
      describe(
        threadId,
        ofThread.map((task) => task.taskId),
      ).pipe(
        Effect.map((descriptions) =>
          ofThread.map(
            ({ taskId, state, open }): TaskAfterRestart => ({
              threadId,
              taskId,
              taskType: descriptions.get(taskId)?.taskType ?? null,
              task: { taskId, label: descriptions.get(taskId)?.detail ?? null, ...state },
              open,
              vibe: trackedThread(threadId),
            }),
          ),
        ),
      ),
    ).pipe(Effect.map((groups) => groups.flat()));

  /** Null when the list can't be read: then nothing can be confirmed. */
  const readRows: Effect.Effect<ReadonlyArray<ProcessTableRow> | null> =
    options.readProcessTable.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("background-tasks.processes-failed", { operation: "check", cause }).pipe(
          Effect.as(null),
        ),
      ),
    );

  const afterRestart: BackgroundTaskProcesses["Service"]["afterRestart"] = (openTasks, report) =>
    Effect.gen(function* () {
      const recorded = new Map(previous.map((record) => [keyOf(record), record]));
      const stillOpen = new Set(openTasks.map(keyOf));
      const tasks = new Map<string, TaskKey>([
        ...openTasks.map((task) => [keyOf(task), task] as const),
        ...recorded,
      ]);
      if (tasks.size === 0) return;
      const rows = recorded.size === 0 ? null : yield* readRows;
      const checked = [...tasks].map(([key, { threadId, taskId }]) => {
        const groups = recorded.get(key)?.groups ?? [];
        const state: TaskProcessState =
          rows === null ? { state: "unconfirmed" } : taskProcessState(groups, rows);
        return { key, threadId, taskId, groups, state, open: stillOpen.has(key) };
      });
      for (const { key, threadId, taskId, groups, state } of checked) {
        if (state.state === "running" && !trackedThread(threadId)) {
          survivors.set(key, { threadId, taskId, groups, processId: state.processId });
        } else if (recorded.has(key) && !open.has(key)) {
          yield* linking.withPermits(1)(remove({ threadId, taskId })).pipe(logged("remove"));
        }
      }
      yield* report(yield* withDescriptions(checked));
    }).pipe(Effect.ensuring(Deferred.succeed(restartChecked, undefined)));

  const recheckSurvivors: BackgroundTaskProcesses["Service"]["recheckSurvivors"] = Effect.gen(
    function* () {
      const rows = survivors.size === 0 ? null : yield* readRows;
      const gone = [...survivors.values()].filter(
        (task) => rows !== null && taskProcessState(task.groups, rows).state === "ended",
      );
      const ended = yield* withDescriptions(
        gone.map(({ threadId, taskId }) => ({
          threadId,
          taskId,
          state: { state: "ended" },
          open: true,
        })),
      );
      return { ended, remaining: survivors.size - gone.length };
    },
  );

  const readNotice = (threadId: string) =>
    sql<{ readonly tasks: string }>`
      SELECT tasks_json AS "tasks" FROM background_task_notices WHERE thread_id = ${threadId}
    `.pipe(Effect.map((rows) => rows[0]?.tasks));

  const tell: BackgroundTaskProcesses["Service"]["tell"] = (threadId, tasks) =>
    noticeWrites
      .withPermits(1)(
        Effect.gen(function* () {
          const waiting = yield* readNotice(threadId);
          const merged = new Map(
            (waiting === undefined
              ? []
              : yield* decodeNotice(waiting).pipe(Effect.orElseSucceed(() => []))
            ).map((task) => [task.taskId, task]),
          );
          for (const task of tasks) {
            merged.set(
              task.taskId,
              task.state === "running"
                ? { taskId: task.taskId, state: task.state, processId: task.processId }
                : { taskId: task.taskId, state: task.state },
            );
          }
          const encoded = yield* encodeNotice([...merged.values()].slice(-MAX_NOTICE_TASKS));
          yield* sql`
            INSERT INTO background_task_notices (thread_id, tasks_json)
            VALUES (${threadId}, ${encoded})
            ON CONFLICT (thread_id) DO UPDATE SET tasks_json = excluded.tasks_json
          `;
        }),
      )
      .pipe(logged("tell"));

  const notice: BackgroundTaskProcesses["Service"]["notice"] = (threadId) =>
    Effect.gen(function* () {
      const checked = yield* Deferred.await(restartChecked).pipe(
        Effect.timeoutOption(RESTART_CHECK_WAIT),
      );
      // It failed or hangs. The next message must not wait for it again; what
      // it still finds goes with a later one.
      if (Option.isNone(checked)) yield* Deferred.succeed(restartChecked, undefined);
      const encoded = yield* readNotice(threadId);
      if (encoded === undefined) return undefined;
      const tasks = yield* decodeNotice(encoded);
      const descriptions = yield* describe(
        threadId,
        tasks.map((task) => task.taskId),
      );
      return {
        text: restartNoticePrompt(
          tasks.map((task) => ({ ...task, label: descriptions.get(task.taskId)?.detail ?? null })),
        ),
        // Only what was sent: something may have been added in the meantime.
        acknowledge: sql`
          DELETE FROM background_task_notices
          WHERE thread_id = ${threadId} AND tasks_json = ${encoded}
        `.pipe(logged("acknowledge")),
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("background-tasks.processes-failed", { operation: "notice", cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    );

  return BackgroundTaskProcesses.of({
    started,
    ended,
    forget,
    link,
    afterRestart,
    survivor: (task) => Effect.sync(() => survivors.get(keyOf(task))?.processId),
    recheckSurvivors,
    tell,
    notice,
  });
});

export const layer = Layer.effect(
  BackgroundTaskProcesses,
  makeReadProcessTable.pipe(Effect.flatMap((readProcessTable) => make({ readProcessTable }))),
).pipe(Layer.provide(ProcessRunner.layer));
