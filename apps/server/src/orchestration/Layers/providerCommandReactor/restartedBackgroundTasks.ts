import {
  CommandId,
  EventId,
  RuntimeTaskId,
  type OrchestrationEvent,
  type ThreadId,
} from "@t3tools/contracts";
import { survivingTaskProcessId } from "@t3tools/shared/backgroundTasks";
import { describeOutOfMemoryExit } from "@t3tools/shared/serverExit";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { TaskAfterRestart } from "../../../backgroundTasks/BackgroundTaskProcesses.ts";
import { restartNoticeMessage } from "../../../backgroundTasks/restartNotice.ts";
import type { ProviderCommandReactorContext } from "./reactorContext.ts";

const SURVIVOR_RECHECK_INTERVAL = "5 minutes";

const CLOSED_DETAIL = "Solla Code restarted before this task finished.";

function closedDetail({ task, vibe }: TaskAfterRestart): string {
  if (task.state === "running") {
    return `Solla Code restarted before this task finished. Its process, number ${task.processId}, was still running.`;
  }
  return task.state === "ended" || vibe
    ? CLOSED_DETAIL
    : "Solla Code restarted and can't confirm whether this task is still running.";
}

/** Settles the background tasks a previous server left behind, and follows the ones that outlived it. */
export function makeRestartedBackgroundTaskHandlers(
  ctx: Pick<
    ProviderCommandReactorContext,
    | "appendTaskStoppedActivity"
    | "backgroundTaskProcesses"
    | "orchestrationEngine"
    | "processStartedAtEpochMs"
    | "projectionSnapshotQuery"
    | "serverCommandId"
    | "serverEventId"
  > & {
    readonly serverConfig: Pick<ProviderCommandReactorContext["serverConfig"], "outOfMemoryExit">;
  },
) {
  const {
    appendTaskStoppedActivity,
    backgroundTaskProcesses,
    orchestrationEngine,
    processStartedAtEpochMs,
    projectionSnapshotQuery,
    serverCommandId,
    serverConfig,
    serverEventId,
  } = ctx;
  /** Why the previous server stopped, when that is known. */
  const stopReason = serverConfig.outOfMemoryExit
    ? describeOutOfMemoryExit(serverConfig.outOfMemoryExit)
    : null;
  const withStopReason = (detail: string) =>
    stopReason === null ? detail : `${detail} ${stopReason}`;

  /** Keeps the row open. Only this server can vouch for the task now, so the row says so. */
  const markSurvivor = Effect.fn("markSurvivor")(function* (
    entry: TaskAfterRestart,
    processId: number,
    createdAt: string,
  ) {
    yield* orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: yield* serverCommandId("background-task-survived"),
      threadId: entry.threadId as ThreadId,
      activity: {
        id: yield* serverEventId(),
        tone: "info",
        kind: "task.started",
        summary: "Task still running after a restart",
        payload: {
          taskId: entry.taskId,
          ...(entry.taskType === null ? {} : { taskType: entry.taskType }),
          ...(entry.task.label === null ? {} : { detail: entry.task.label }),
          summary: `Started before Solla Code restarted. Still running as process ${processId}.`,
          survivingProcessId: processId,
        },
        turnId: null,
        createdAt,
      },
      createdAt,
    });
  });

  const announce = Effect.fn("announceRestartedTasks")(function* (
    threadId: string,
    entries: ReadonlyArray<TaskAfterRestart>,
    createdAt: string,
  ) {
    const tasks = entries.map((entry) => entry.task);
    const { summary, detail } = restartNoticeMessage(tasks);
    // One id per chat and restart, so it can only ever be shown once.
    const id = `background-tasks-restart:${threadId}:${processStartedAtEpochMs}`;
    yield* backgroundTaskProcesses?.tell(threadId, tasks) ?? Effect.void;
    yield* orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(`server:${id}`),
      threadId: threadId as ThreadId,
      activity: {
        id: EventId.make(id),
        tone: "info",
        kind: "background-tasks.restarted",
        summary,
        // A task that still runs gets no closing message, so the reason is given here too.
        payload: { detail: stopReason === null ? detail : `${stopReason}\n\n${detail}` },
        turnId: null,
        createdAt,
      },
      createdAt,
    });
  });

  const reportAfterRestart = Effect.fn("reportAfterRestart")(function* (
    entries: ReadonlyArray<TaskAfterRestart>,
  ) {
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    for (const [threadId, ofThread] of Map.groupBy(entries, (entry) => entry.threadId)) {
      // One chat's trouble must not keep the others looking busy.
      yield* Effect.gen(function* () {
        for (const entry of ofThread) {
          if (entry.task.state === "running" && !entry.vibe) {
            yield* markSurvivor(entry, entry.task.processId, createdAt);
          } else if (entry.open) {
            yield* appendTaskStoppedActivity({
              threadId: threadId as ThreadId,
              taskId: RuntimeTaskId.make(entry.taskId),
              createdAt,
              detail: withStopReason(closedDetail(entry)),
            });
          }
        }
        const announced = ofThread.filter((entry) => !entry.vibe);
        if (announced.length > 0) yield* announce(threadId, announced, createdAt);
      }).pipe(Effect.ignoreCause({ log: true }));
    }
    yield* Effect.logInfo("provider.background-tasks.restart-settled", {
      count: entries.length,
      stillRunning: entries.filter((entry) => entry.task.state === "running").length,
    });
  });

  /**
   * Closes the background tasks the previous server process left open, except
   * those whose process is still running, and tells each chat which is which.
   *
   * The session that ran them is gone, so nothing will ever report them
   * finished. Left open they read as live work: the task panel lists them as
   * running and the thread summary keeps the thread "working" until they go
   * quiet past the staleness window, after every app update.
   */
  const settleBackgroundTasksFromPreviousProcess = Effect.fn(
    "settleBackgroundTasksFromPreviousProcess",
  )(function* () {
    const tasks =
      (yield* (
        projectionSnapshotQuery.listOpenBackgroundTasksBefore?.({
          before: DateTime.formatIso(DateTime.makeUnsafe(processStartedAtEpochMs)),
        }) ?? Effect.succeed([])
      )) ?? [];
    if (backgroundTaskProcesses !== undefined) {
      return yield* backgroundTaskProcesses.afterRestart(tasks, reportAfterRestart);
    }
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    for (const task of tasks) {
      yield* appendTaskStoppedActivity({
        threadId: task.threadId,
        taskId: RuntimeTaskId.make(task.taskId),
        createdAt,
        detail: withStopReason(CLOSED_DETAIL),
      });
    }
  });

  /** Closes a surviving task once its process has gone. Ends when none is left. */
  const followSurvivingTasks = Effect.fn("followSurvivingTasks")(function* () {
    if (backgroundTaskProcesses === undefined) return;
    while (true) {
      const { ended, remaining } = yield* backgroundTaskProcesses.recheckSurvivors;
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      for (const entry of ended) {
        // A task that couldn't be closed stays a survivor, so the next look tries it again.
        yield* Effect.gen(function* () {
          yield* appendTaskStoppedActivity({
            threadId: entry.threadId as ThreadId,
            taskId: RuntimeTaskId.make(entry.taskId),
            createdAt,
            detail: "This task ended after Solla Code restarted, so its result was not captured.",
          });
          yield* backgroundTaskProcesses.ended(entry);
          yield* backgroundTaskProcesses.tell(entry.threadId, [entry.task]);
        }).pipe(Effect.ignoreCause({ log: true }));
      }
      if (ended.length + remaining === 0) return;
      yield* Effect.sleep(SURVIVOR_RECHECK_INTERVAL);
    }
  });

  /** Keeps the record of each open task's process up to date. */
  const observeTaskEvent = Effect.fn("observeTaskEvent")(function* (event: OrchestrationEvent) {
    if (backgroundTaskProcesses === undefined) return;
    if (event.type === "thread.deleted") {
      return yield* backgroundTaskProcesses.forget(event.payload.threadId);
    }
    if (event.type !== "thread.activity-appended") return;
    const { threadId, activity } = event.payload;
    if (activity.kind !== "task.started" && activity.kind !== "task.completed") return;
    const payload = activity.payload as Record<string, unknown> | null;
    if (typeof payload?.taskId !== "string") return;
    const task = { threadId, taskId: payload.taskId };
    if (activity.kind === "task.completed") {
      if (payload.metadataOnly !== true) yield* backgroundTaskProcesses.ended(task);
    } else if (survivingTaskProcessId(payload) === null) {
      yield* backgroundTaskProcesses.started({
        ...task,
        taskType: typeof payload.taskType === "string" ? payload.taskType : null,
        startedAt: activity.createdAt,
      });
    }
  });

  return { settleBackgroundTasksFromPreviousProcess, followSurvivingTasks, observeTaskEvent };
}
