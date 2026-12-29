import {
  VmAgentTask,
  VmAgentTaskId,
  VmAgentTaskRun,
  VmAgentTaskRunId,
  VmAgentTaskSchedule,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import type {
  ClaimVmAgentTaskInput,
  CompleteVmAgentTaskRunInput,
  CreateVmAgentTaskInput,
  SetVmAgentTaskRunRunningInput,
  UpdateVmAgentTaskInput,
  VmAgentWorkspaceStoreShape,
} from "../../Services/VmAgentWorkspaces.ts";
import type { makeVmAgentInboxAndArtifactsStore } from "./inboxAndArtifacts.ts";
import {
  AgentRef,
  MISSED_OCCURRENCE_ATTEMPTS,
  MISSED_OCCURRENCE_BACKOFF_MINUTES,
  NOTIFICATION_KEEP_RECENT,
  RUN_HISTORY_KEEP_RECENT,
  RUN_HISTORY_RETENTION_DAYS,
  TaskRef,
  mapWorkspaceSqlError,
} from "./shared.ts";

const VmAgentTaskDb = VmAgentTask.mapFields(
  Struct.assign({
    completionCriteria: Schema.fromJsonString(Schema.Array(Schema.String)),
    schedule: Schema.NullOr(Schema.fromJsonString(VmAgentTaskSchedule)),
  }),
);

const RunObservationDb = VmAgentTaskRun.mapFields(
  Struct.assign({
    projectionState: Schema.NullOr(
      Schema.Literals(["pending", "running", "interrupted", "incomplete", "completed", "error"]),
    ),
    projectionTurnId: Schema.NullOr(Schema.String),
    assistantText: Schema.NullOr(Schema.String),
  }),
);

const taskColumns = (sql: SqlClient.SqlClient) => sql`
  task_id AS "taskId",
  vm_agent_id AS "vmAgentId",
  title,
  prompt,
  completion_criteria_json AS "completionCriteria",
  status,
  schedule_json AS "schedule",
  next_run_at AS "nextRunAt",
  created_by AS "createdBy",
  approval_state AS "approvalState",
  notification_policy AS "notificationPolicy",
  artifact_id AS "artifactId",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

type PruneNotificationsQuery = ReturnType<
  typeof makeVmAgentInboxAndArtifactsStore
>["pruneNotifications"];

export function makeVmAgentTasksAndRunsStore(
  sql: SqlClient.SqlClient,
  deps: { readonly pruneNotifications: PruneNotificationsQuery },
) {
  const { pruneNotifications } = deps;

  const listTasks = SqlSchema.findAll({
    Request: AgentRef,
    Result: VmAgentTaskDb,
    execute: ({ vmAgentId }) => sql`
      SELECT ${taskColumns(sql)}
      FROM vm_agent_tasks
      WHERE vm_agent_id = ${vmAgentId} AND delegation_id IS NULL
      ORDER BY
        CASE status WHEN 'active' THEN 0 WHEN 'draft' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,
        next_run_at ASC,
        updated_at DESC
      LIMIT 500
    `,
  });

  const getTaskRow = SqlSchema.findOneOption({
    Request: TaskRef,
    Result: VmAgentTaskDb,
    execute: ({ vmAgentId, taskId }) => sql`
      SELECT ${taskColumns(sql)}
      FROM vm_agent_tasks
      WHERE vm_agent_id = ${vmAgentId} AND task_id = ${taskId}
    `,
  });

  const insertTask = SqlSchema.void({
    Request: VmAgentTaskDb,
    execute: (task) => sql`
      INSERT INTO vm_agent_tasks (
        task_id, vm_agent_id, title, prompt, completion_criteria_json, status,
        schedule_json, next_run_at, created_by, approval_state,
        notification_policy, artifact_id, created_at, updated_at
      ) VALUES (
        ${task.taskId}, ${task.vmAgentId}, ${task.title}, ${task.prompt},
        ${task.completionCriteria}, ${task.status}, ${task.schedule}, ${task.nextRunAt},
        ${task.createdBy}, ${task.approvalState}, ${task.notificationPolicy},
        ${task.artifactId}, ${task.createdAt}, ${task.updatedAt}
      )
    `,
  });

  const updateTaskRow = SqlSchema.void({
    Request: VmAgentTaskDb,
    execute: (task) => sql`
      UPDATE vm_agent_tasks
      SET title = ${task.title},
          prompt = ${task.prompt},
          completion_criteria_json = ${task.completionCriteria},
          status = ${task.status},
          schedule_json = ${task.schedule},
          next_run_at = ${task.nextRunAt},
          approval_state = ${task.approvalState},
          notification_policy = ${task.notificationPolicy},
          updated_at = ${task.updatedAt}
      WHERE vm_agent_id = ${task.vmAgentId} AND task_id = ${task.taskId}
    `,
  });

  const deleteTaskRow = SqlSchema.void({
    Request: TaskRef,
    execute: ({ vmAgentId, taskId }) => sql`
      DELETE FROM vm_agent_tasks
      WHERE vm_agent_id = ${vmAgentId} AND task_id = ${taskId}
    `,
  });

  const purgeCompletedTasksRow = SqlSchema.findAll({
    Request: Schema.Struct({ cutoff: VmAgentTask.fields.updatedAt }),
    Result: AgentRef,
    execute: ({ cutoff }) => sql`
      DELETE FROM vm_agent_tasks
      WHERE status = 'completed'
        AND delegation_id IS NULL
        AND updated_at < ${cutoff}
        AND NOT EXISTS (
          SELECT 1
          FROM vm_agent_task_runs AS run
          WHERE run.task_id = vm_agent_tasks.task_id
            AND run.status IN ('queued', 'booting', 'running')
        )
      RETURNING vm_agent_id AS "vmAgentId"
    `,
  });

  const listRuns = SqlSchema.findAll({
    Request: AgentRef,
    Result: VmAgentTaskRun,
    execute: ({ vmAgentId }) => sql`
      SELECT
        run_id AS "runId", task_id AS "taskId", vm_agent_id AS "vmAgentId", status,
        message_id AS "messageId", turn_id AS "turnId", scheduled_for AS "scheduledFor",
        started_at AS "startedAt", completed_at AS "completedAt",
        result_summary AS "resultSummary", error, created_at AS "createdAt", updated_at AS "updatedAt"
      FROM vm_agent_task_runs
      WHERE vm_agent_id = ${vmAgentId}
      ORDER BY created_at DESC
      LIMIT 100
    `,
  });

  const insertRun = SqlSchema.void({
    Request: VmAgentTaskRun,
    execute: (run) => sql`
      INSERT INTO vm_agent_task_runs (
        run_id, task_id, vm_agent_id, status, message_id, turn_id, scheduled_for,
        started_at, completed_at, result_summary, error, created_at, updated_at
      ) VALUES (
        ${run.runId}, ${run.taskId}, ${run.vmAgentId}, ${run.status}, ${run.messageId},
        ${run.turnId}, ${run.scheduledFor}, ${run.startedAt}, ${run.completedAt},
        ${run.resultSummary}, ${run.error}, ${run.createdAt}, ${run.updatedAt}
      )
    `,
  });

  const findNextDue = SqlSchema.findOneOption({
    Request: Schema.Struct({ now: VmAgentTask.fields.createdAt }),
    Result: VmAgentTaskDb,
    execute: ({ now }) => sql`
      SELECT ${taskColumns(sql)}
      FROM vm_agent_tasks AS task
      WHERE task.status = 'active'
        AND task.approval_state = 'approved'
        AND task.next_run_at IS NOT NULL
        AND task.next_run_at <= ${now}
        -- One turn at a time in the agent's own chat. Delegated work is
        -- exempt (same predicate as idx_vm_agent_task_runs_one_active_per_agent):
        -- each delegation runs in its own worker thread, its simultaneity is
        -- bounded by the family's active-children ceiling, and the thread work
        -- scheduler's automatic-turn caps pace how many turns actually run.
        AND CASE
          WHEN task.task_id LIKE 'delegation-task:%' THEN
            -- A pending follow-up re-arms the task while the worker's current
            -- run may still be live; one live run per delegation at a time.
            NOT EXISTS (
              SELECT 1 FROM vm_agent_task_runs AS own_run
              WHERE own_run.task_id = task.task_id
                AND own_run.status IN ('queued', 'booting', 'running')
            )
          ELSE
            NOT EXISTS (
              SELECT 1 FROM vm_agent_task_runs AS active_run
              WHERE active_run.vm_agent_id = task.vm_agent_id
                AND active_run.status IN ('queued', 'booting', 'running')
                AND active_run.task_id NOT LIKE 'delegation-task:%'
            )
        END
        -- A stopped agent's due work stays due (next_run_at untouched) but is
        -- never claimed; it resumes the moment the agent is started again.
        AND NOT EXISTS (
          SELECT 1 FROM vm_agents AS agent
          WHERE agent.vm_agent_id = task.vm_agent_id
            AND agent.status <> 'running'
        )
      ORDER BY task.next_run_at ASC, task.created_at ASC
      LIMIT 1
    `,
  });

  const advanceClaimedTask = SqlSchema.void({
    Request: Schema.Struct({
      taskId: VmAgentTaskId,
      nextRunAt: Schema.NullOr(VmAgentTask.fields.createdAt),
      updatedAt: VmAgentTask.fields.updatedAt,
    }),
    execute: ({ taskId, nextRunAt, updatedAt }) => sql`
      UPDATE vm_agent_tasks
      SET next_run_at = ${nextRunAt}, updated_at = ${updatedAt}
      WHERE task_id = ${taskId}
    `,
  });

  const listObservations = SqlSchema.findAll({
    Request: Schema.Void,
    Result: RunObservationDb,
    execute: () => sql`
      SELECT
        run.run_id AS "runId", run.task_id AS "taskId", run.vm_agent_id AS "vmAgentId",
        run.status, run.message_id AS "messageId", run.turn_id AS "turnId",
        run.scheduled_for AS "scheduledFor", run.started_at AS "startedAt",
        run.completed_at AS "completedAt", run.result_summary AS "resultSummary",
        run.error, run.created_at AS "createdAt", run.updated_at AS "updatedAt",
        turn.state AS "projectionState", turn.turn_id AS "projectionTurnId",
        assistant.text AS "assistantText"
      FROM vm_agent_task_runs AS run
      LEFT JOIN vm_agents AS agent ON agent.vm_agent_id = run.vm_agent_id
      LEFT JOIN vm_agent_delegations AS delegation ON delegation.task_id = run.task_id
      LEFT JOIN projection_turns AS turn
        ON turn.thread_id = COALESCE(delegation.worker_thread_id, agent.thread_id)
        AND turn.pending_message_id = run.message_id
      LEFT JOIN projection_thread_messages AS assistant
        ON assistant.message_id = turn.assistant_message_id
      WHERE run.status IN ('queued', 'booting', 'running')
      ORDER BY run.created_at ASC
    `,
  });

  const setRunBootingRow = SqlSchema.void({
    Request: Schema.Struct({ runId: VmAgentTaskRunId, updatedAt: VmAgentTaskRun.fields.updatedAt }),
    execute: ({ runId, updatedAt }) => sql`
      UPDATE vm_agent_task_runs SET status = 'booting', updated_at = ${updatedAt}
      WHERE run_id = ${runId} AND status = 'queued'
    `,
  });

  const setRunRunningRow = SqlSchema.void({
    Request: Schema.Struct({
      runId: VmAgentTaskRunId,
      messageId: VmAgentTaskRun.fields.messageId,
      startedAt: VmAgentTaskRun.fields.scheduledFor,
    }),
    // 'running' is included so a stalled-dispatch retry restarts the stall
    // clock: with only queued/booting matched, a retry was a silent no-op on
    // started_at, the next drain tick still saw the run stalled, and the whole
    // retry budget burned in consecutive ticks seconds apart. Terminal states
    // stay excluded so a finished run can never regress to running.
    execute: ({ runId, messageId, startedAt }) => sql`
      UPDATE vm_agent_task_runs
      SET status = 'running', message_id = ${messageId}, started_at = ${startedAt}, updated_at = ${startedAt}
      WHERE run_id = ${runId} AND status IN ('queued', 'booting', 'running')
    `,
  });

  const completeRunRow = SqlSchema.void({
    Request: Schema.Struct({
      runId: VmAgentTaskRunId,
      status: Schema.Literals(["completed", "failed", "cancelled"]),
      turnId: Schema.NullOr(Schema.String),
      resultSummary: Schema.NullOr(Schema.String),
      error: Schema.NullOr(Schema.String),
      completedAt: VmAgentTaskRun.fields.scheduledFor,
    }),
    execute: (input) => sql`
      UPDATE vm_agent_task_runs
      SET status = ${input.status}, turn_id = ${input.turnId},
          result_summary = ${input.resultSummary}, error = ${input.error},
          completed_at = ${input.completedAt}, updated_at = ${input.completedAt}
      WHERE run_id = ${input.runId}
    `,
  });

  const completeOneTimeTask = SqlSchema.void({
    Request: Schema.Struct({ runId: VmAgentTaskRunId, updatedAt: VmAgentTask.fields.updatedAt }),
    execute: ({ runId, updatedAt }) => sql`
      UPDATE vm_agent_tasks
      SET status = 'completed', next_run_at = NULL, updated_at = ${updatedAt}
      WHERE task_id = (SELECT task_id FROM vm_agent_task_runs WHERE run_id = ${runId})
        AND (schedule_json IS NULL OR json_extract(schedule_json, '$.kind') = 'once')
    `,
  });

  /**
   * Failed attempts at an occurrence that never reached the agent at all.
   *
   * A run with no turn id never got a turn started, so the work did not
   * happen — as opposed to a run whose turn ran and errored, which did.
   */
  const countUnrunAttempts = SqlSchema.findOne({
    Request: Schema.Struct({ runId: VmAgentTaskRunId }),
    Result: Schema.Struct({ attempts: Schema.Int }),
    execute: ({ runId }) => sql`
      SELECT COUNT(*) AS attempts
      FROM vm_agent_task_runs
      WHERE task_id = (SELECT task_id FROM vm_agent_task_runs WHERE run_id = ${runId})
        AND status = 'failed'
        AND turn_id IS NULL
    `,
  });

  /**
   * Puts a one-time task back on the schedule after an occurrence never ran.
   *
   * Claiming clears `next_run_at`, because a one-time task has no later
   * occurrence to point at. If the claimed run then dies without starting, the
   * task is left active with nothing to run at — unclaimable by `findNextDue`
   * and un-terminal, so it sits in the list forever announcing work that will
   * never happen. Re-arming is what makes the occurrence survive a transient
   * scheduler fault rather than being silently dropped.
   *
   * Only for `once`: an interval task already had its next occurrence written
   * at claim time, and a task with no schedule is waiting on the user, not on
   * a clock.
   */
  const rearmOnceTask = SqlSchema.void({
    Request: Schema.Struct({
      runId: VmAgentTaskRunId,
      retryAt: VmAgentTask.fields.updatedAt,
      updatedAt: VmAgentTask.fields.updatedAt,
    }),
    execute: ({ runId, retryAt, updatedAt }) => sql`
      UPDATE vm_agent_tasks
      SET next_run_at = ${retryAt}, updated_at = ${updatedAt}
      WHERE task_id = (SELECT task_id FROM vm_agent_task_runs WHERE run_id = ${runId})
        AND status = 'active'
        AND json_extract(schedule_json, '$.kind') = 'once'
    `,
  });

  /**
   * Retires a one-time task that will not be attempted again.
   *
   * Narrower than `completeOneTimeTask`, which also matches a task with no
   * schedule: an unscheduled task is run by hand and stays active between
   * runs, so a failure must not retire it.
   */
  const retireOnceTask = SqlSchema.void({
    Request: Schema.Struct({ runId: VmAgentTaskRunId, updatedAt: VmAgentTask.fields.updatedAt }),
    execute: ({ runId, updatedAt }) => sql`
      UPDATE vm_agent_tasks
      SET status = 'completed', next_run_at = NULL, updated_at = ${updatedAt}
      WHERE task_id = (SELECT task_id FROM vm_agent_task_runs WHERE run_id = ${runId})
        AND json_extract(schedule_json, '$.kind') = 'once'
    `,
  });

  /**
   * Drops run history that is both old and long superseded.
   *
   * Runs are written forever and read back with a limit, so a failure that
   * nobody can act on any more still occupies the store and, for an agent that
   * runs rarely, still occupies the list. Age alone is the wrong test — an
   * agent that runs monthly would lose everything it has — so a run has to be
   * both past the cutoff and outside the most recent few before it goes.
   */
  const pruneRunHistory = SqlSchema.void({
    Request: Schema.Struct({
      runId: VmAgentTaskRunId,
      cutoff: VmAgentTaskRun.fields.createdAt,
      keep: Schema.Int,
    }),
    execute: ({ runId, cutoff, keep }) => sql`
      DELETE FROM vm_agent_task_runs
      WHERE vm_agent_id = (SELECT vm_agent_id FROM vm_agent_task_runs WHERE run_id = ${runId})
        AND status IN ('completed', 'failed', 'cancelled')
        AND created_at < ${cutoff}
        AND run_id NOT IN (
          SELECT run_id FROM vm_agent_task_runs
          WHERE vm_agent_id = (SELECT vm_agent_id FROM vm_agent_task_runs WHERE run_id = ${runId})
            AND status IN ('completed', 'failed', 'cancelled')
          ORDER BY created_at DESC
          LIMIT ${keep}
        )
    `,
  });

  const getTask: VmAgentWorkspaceStoreShape["getTask"] = (vmAgentId, taskId) =>
    getTaskRow({ vmAgentId, taskId }).pipe(mapWorkspaceSqlError("getTask"));

  const createTask: VmAgentWorkspaceStoreShape["createTask"] = (input: CreateVmAgentTaskInput) => {
    const task: VmAgentTask = { ...input, updatedAt: input.createdAt };
    return insertTask(task).pipe(mapWorkspaceSqlError("createTask"), Effect.as(task));
  };

  const updateTask: VmAgentWorkspaceStoreShape["updateTask"] = (input: UpdateVmAgentTaskInput) => {
    const task: VmAgentTask = {
      ...input,
      createdBy: "user",
      artifactId: null,
      createdAt: input.updatedAt,
    };
    return getTaskRow({ vmAgentId: input.vmAgentId, taskId: input.taskId }).pipe(
      mapWorkspaceSqlError("updateTask.read"),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(task),
          onSome: (current) => {
            const updated = {
              ...task,
              createdBy: current.createdBy,
              artifactId: current.artifactId,
              createdAt: current.createdAt,
            } satisfies VmAgentTask;
            return updateTaskRow(updated).pipe(
              mapWorkspaceSqlError("updateTask.write"),
              Effect.as(updated),
            );
          },
        }),
      ),
    );
  };

  const deleteTask: VmAgentWorkspaceStoreShape["deleteTask"] = (vmAgentId, taskId) =>
    deleteTaskRow({ vmAgentId, taskId }).pipe(mapWorkspaceSqlError("deleteTask"));

  const purgeCompletedTasks: VmAgentWorkspaceStoreShape["purgeCompletedTasks"] = ({ cutoff }) =>
    purgeCompletedTasksRow({ cutoff }).pipe(
      mapWorkspaceSqlError("purgeCompletedTasks"),
      Effect.map((rows) => [...new Set(rows.map(({ vmAgentId }) => vmAgentId))]),
    );

  const runTaskNow: VmAgentWorkspaceStoreShape["runTaskNow"] = ({ vmAgentId, taskId, now }) =>
    getTaskRow({ vmAgentId, taskId }).pipe(
      mapWorkspaceSqlError("runTaskNow.read"),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.die(new Error(`Unknown task ${taskId}`)),
          onSome: (task) => {
            const updated = {
              ...task,
              status: "active" as const,
              nextRunAt: now,
              updatedAt: now,
            };
            return updateTaskRow(updated).pipe(
              mapWorkspaceSqlError("runTaskNow.write"),
              Effect.as(updated),
            );
          },
        }),
      ),
    );

  const prepareResume: VmAgentWorkspaceStoreShape["prepareResume"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const tasks = (yield* listTasks({ vmAgentId: input.vmAgentId })).filter(
            (task) =>
              task.status === "active" &&
              task.approvalState === "approved" &&
              task.nextRunAt !== null &&
              task.nextRunAt <= input.now,
          );
          if (!input.policy || tasks.length === 0) return tasks.length;
          // The agent is still stopped. Consume the old occurrences atomically
          // before its status changes, so the scheduler cannot dispatch the backlog.
          for (const task of tasks) {
            yield* updateTaskRow({
              ...task,
              status: task.schedule?.kind === "interval" ? "active" : "paused",
              nextRunAt:
                task.schedule?.kind === "interval"
                  ? DateTime.formatIso(
                      DateTime.add(DateTime.makeUnsafe(input.now), {
                        minutes: task.schedule.everyMinutes,
                      }),
                    )
                  : null,
              updatedAt: input.now,
            });
          }
          if (input.policy === "combine") {
            const details = tasks
              .map(
                (task) =>
                  `Task ${task.taskId}: ${task.title}\n${task.prompt}\nCompletion criteria: ${task.completionCriteria.join("; ")}`,
              )
              .join("\n\n");
            const index = tasks
              .map((task) => `${task.taskId}: ${task.title.slice(0, 40)}`)
              .join("\n");
            const prompt =
              "The user chose one catch-up message for overdue scheduled work. Reconcile this backlog with current progress, discard obsolete instructions, and continue only remaining authorized work. Do not repeat finished work. Original task records remain available through list_tasks.\n\n" +
              (details.length < 49000
                ? details
                : "Read the retained task records for the full instructions and criteria:\n" +
                  index);
            yield* insertTask({
              taskId: input.catchUpTaskId,
              vmAgentId: input.vmAgentId,
              title: `Catch up on ${tasks.length} overdue tasks`,
              prompt,
              completionCriteria: [],
              status: "active",
              schedule: { kind: "once", runAt: input.now },
              nextRunAt: input.now,
              createdBy: "user",
              approvalState: "approved",
              notificationPolicy: "failure",
              artifactId: null,
              createdAt: input.now,
              updatedAt: input.now,
            });
          }
          return 0;
        }),
      )
      .pipe(mapWorkspaceSqlError("prepareResume"));

  const claimNextDue: VmAgentWorkspaceStoreShape["claimNextDue"] = (input: ClaimVmAgentTaskInput) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const due = yield* findNextDue({ now: input.now });
          if (Option.isNone(due)) return Option.none();
          const task = due.value;
          const nextRunAt =
            task.schedule?.kind === "interval"
              ? DateTime.formatIso(
                  DateTime.add(DateTime.makeUnsafe(input.now), {
                    minutes: task.schedule.everyMinutes,
                  }),
                )
              : null;
          const run: VmAgentTaskRun = {
            runId: input.runId,
            taskId: task.taskId,
            vmAgentId: task.vmAgentId,
            status: "queued",
            messageId: null,
            turnId: null,
            scheduledFor: task.nextRunAt ?? input.now,
            startedAt: null,
            completedAt: null,
            resultSummary: null,
            error: null,
            createdAt: input.now,
            updatedAt: input.now,
          };
          yield* insertRun(run);
          yield* advanceClaimedTask({ taskId: task.taskId, nextRunAt, updatedAt: input.now });
          return Option.some({ task: { ...task, nextRunAt, updatedAt: input.now }, run });
        }),
      )
      .pipe(mapWorkspaceSqlError("claimNextDue"));

  const setRunBooting: VmAgentWorkspaceStoreShape["setRunBooting"] = (runId, updatedAt) =>
    setRunBootingRow({ runId, updatedAt }).pipe(mapWorkspaceSqlError("setRunBooting"));

  const setRunRunning: VmAgentWorkspaceStoreShape["setRunRunning"] = (
    input: SetVmAgentTaskRunRunningInput,
  ) => setRunRunningRow(input).pipe(mapWorkspaceSqlError("setRunRunning"));

  /**
   * Decides what an unsuccessful run means for a one-time task.
   *
   * Claiming already cleared the task's `next_run_at`, so doing nothing here
   * strands it: active, unclaimable, and permanently advertising work that
   * will never happen. Either it goes back on the clock or it retires.
   */
  const settleOnceTaskAfterUnsuccessfulRun = Effect.fn(
    "VmAgentWorkspaceStore.settleOnceTaskAfterUnsuccessfulRun",
  )(function* (input: CompleteVmAgentTaskRunInput) {
    // A turn id means a turn ran and ended badly, and `cancelled` means the
    // user stopped it. Both are occurrences that happened; repeating them
    // would repeat whatever they already did out in the world.
    if (input.status !== "failed" || input.turnId !== null) {
      return yield* retireOnceTask({ runId: input.runId, updatedAt: input.completedAt });
    }
    // This run is already written as failed, so it counts as an attempt.
    const { attempts } = yield* countUnrunAttempts({ runId: input.runId });
    if (attempts >= MISSED_OCCURRENCE_ATTEMPTS) {
      return yield* retireOnceTask({ runId: input.runId, updatedAt: input.completedAt });
    }
    yield* rearmOnceTask({
      runId: input.runId,
      retryAt: DateTime.formatIso(
        DateTime.add(DateTime.makeUnsafe(input.completedAt), {
          minutes: MISSED_OCCURRENCE_BACKOFF_MINUTES,
        }),
      ),
      updatedAt: input.completedAt,
    });
  });

  const completeRun: VmAgentWorkspaceStoreShape["completeRun"] = (
    input: CompleteVmAgentTaskRunInput,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* completeRunRow(input);
          if (input.status === "completed") {
            yield* completeOneTimeTask({ runId: input.runId, updatedAt: input.completedAt });
          } else {
            yield* settleOnceTaskAfterUnsuccessfulRun(input);
          }
          // Pruning rides on run completion rather than a timer: it is the only
          // moment new history appears, and it bounds the work to one agent.
          const cutoff = DateTime.formatIso(
            DateTime.subtract(DateTime.makeUnsafe(input.completedAt), {
              days: RUN_HISTORY_RETENTION_DAYS,
            }),
          );
          yield* pruneRunHistory({
            runId: input.runId,
            cutoff,
            keep: RUN_HISTORY_KEEP_RECENT,
          });
          yield* pruneNotifications({
            runId: input.runId,
            cutoff,
            keep: NOTIFICATION_KEEP_RECENT,
          });
        }),
      )
      .pipe(mapWorkspaceSqlError("completeRun"));

  const listRunObservations: VmAgentWorkspaceStoreShape["listRunObservations"] = () =>
    listObservations(undefined).pipe(
      mapWorkspaceSqlError("listRunObservations"),
      Effect.map((rows) =>
        rows.map(({ projectionState, projectionTurnId, assistantText, ...run }) => ({
          run,
          projectionState,
          projectionTurnId,
          assistantText,
        })),
      ),
    );

  return {
    listTasks,
    listRuns,
    getTask,
    createTask,
    updateTask,
    deleteTask,
    purgeCompletedTasks,
    runTaskNow,
    prepareResume,
    claimNextDue,
    setRunBooting,
    setRunRunning,
    completeRun,
    listRunObservations,
  };
}
