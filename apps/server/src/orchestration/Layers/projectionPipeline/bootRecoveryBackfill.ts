import { MessageId, ProviderInstanceId, ThreadId, TurnId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  emittedAgentStop,
  isProviderAuthenticationFailure,
  shouldAgentContinueAfterReply,
} from "@t3tools/shared/agentMode";
import { isBrowserTabCleanupMessageId } from "@t3tools/shared/browserTabCleanup";
import {
  isProjectStorageCleanupMessageId,
  isTextingNudgeMessageId,
  PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX,
} from "@t3tools/shared/automaticMessages";
import {
  extractResponseApprovalPrompt,
  hasResponseWaitingOnPerson,
  isResponseRequestNudgeMessageId,
} from "@t3tools/shared/responseApprovalPrompt";
import { SETTINGS_UPDATE_MESSAGE_PREFIX } from "@t3tools/shared/settingsPrompt";

import { confirmedRecoveryChain } from "../../../persistence/confirmedRecoveryChain.ts";
import { notTextingNudge } from "../../../persistence/notTextingNudge.ts";
import {
  agentLoopSignedOffSinceUserIntent,
  KILLED_BACKGROUND_TASK_RESUME_MAX_AGE_MS,
  threadLostBackgroundTaskAtRestart,
  threadWorkObligationId,
} from "../../agentModeContinuation.ts";
import { personStoppedTurn } from "../../turnInterrupts.ts";
import { type ProjectionPipelineContext } from "./pipelineContext.ts";

export function makeBootRecoveryBackfill(ctx: ProjectionPipelineContext) {
  const {
    sql,
    projectionThreadMessageRepository,
    threadWorkObligationRepository,
    refreshPendingUserInputSummary,
    getTurnStartCausality,
    resolveTurnCausalSource,
    isSettingsOnlyTurn,
  } = ctx;

  // Whether a real user turn was requested after this turn's own start.
  //
  // Evaluated on demand, per candidate, rather than as a column of the
  // backfill query: the lookup walks the thread's turn-start events and
  // json_extracts their payloads, and as a column it ran for the latest
  // turn of EVERY live thread on every boot -- some 170 threads, each
  // pulling pages of the multi-gigabyte event table into a cold cache.
  // Measured 2026-09-02: 9.4 s of the 10 s between migrations and
  // readiness on a relaunch, with the correlated activity counts already
  // indexed. Only a handful of threads ever pass the cheap predicates
  // below, and only those need this answer. Same SQL, same semantics.
  const laterRealUserTurnExists = Effect.fn("laterRealUserTurnExists")(function* (input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly pendingMessageId: string | null;
  }) {
    const rows = yield* sql<{ readonly hasLaterRealUserTurn: number }>`
      SELECT
        EXISTS (
          SELECT 1
          -- INDEXED BY pins the partial expression index from migration
          -- 072: both lookups are then answered from the index alone, with
          -- no payload page reads. The planner does not always prefer it on
          -- its own (it has no statistics for a freshly built index), and
          -- the whole point of this query's placement is to never touch
          -- the event table's pages on a cold boot.
          FROM orchestration_events AS later INDEXED BY idx_orch_events_turn_start_message
          WHERE later.aggregate_kind = 'thread'
            AND later.stream_id = ${input.threadId}
            AND later.event_type = 'thread.turn-start-requested'
            -- Editing/removing a queued message withdraws that intent. Its
            -- durable removal receipt must not suppress the active turn's resume.
            AND NOT EXISTS (
              SELECT 1 FROM projection_thread_activities AS removed
              WHERE removed.thread_id = later.stream_id
                AND removed.kind = 'queue.message-removed'
                AND json_extract(removed.payload_json, '$.messageId') =
                  json_extract(later.payload_json, '$.messageId')
            )
            AND later.sequence > (
              SELECT MAX(source_start.sequence)
              FROM orchestration_events AS source_start
                INDEXED BY idx_orch_events_turn_start_message
              WHERE source_start.aggregate_kind = 'thread'
                AND source_start.stream_id = ${input.threadId}
                AND source_start.event_type = 'thread.turn-start-requested'
                AND json_extract(source_start.payload_json, '$.messageId') =
                  ${input.pendingMessageId}
            )
            AND json_extract(later.payload_json, '$.messageId') NOT LIKE
              'agent-auto-resume-message:%'
            AND json_extract(later.payload_json, '$.messageId') NOT LIKE
              'startup-auto-resume-message:%'
            AND json_extract(later.payload_json, '$.messageId') NOT GLOB
              ${`${PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX}*`}
            AND ${notTextingNudge(sql, sql`json_extract(later.payload_json, '$.messageId')`)}
            -- Follow-ups delivered into this turn are not a later user
            -- turn. Counting them skipped restart auto-resume (e526d4c2).
            -- Read from the projected activities, which the projector has
            -- fully caught up by the time this runs: keyed by this turn's
            -- id they are a handful of small rows, where the event-store
            -- form json_extracted every activity the thread ever appended
            -- for every later start.
            AND NOT EXISTS (
              SELECT 1
              FROM projection_thread_activities AS absorbed
              WHERE absorbed.turn_id = ${input.turnId}
                AND absorbed.kind = 'message.delivered'
                AND absorbed.thread_id = later.stream_id
                AND json_extract(absorbed.payload_json, '$.messageId') =
                  json_extract(later.payload_json, '$.messageId')
            )
            -- Out-of-order deliveries (e.g. a later message steered into an
            -- earlier turn or promoted ahead via Move to front) were already
            -- consumed before this turn started, so they must not suppress
            -- startup recovery or continuation for this turn. For the same
            -- message, only a confirmed automatic recovery carries steers forward.
            AND NOT EXISTS (
              SELECT 1
              FROM projection_turns AS target_turn
              INNER JOIN projection_turns AS earlier_turn
                ON earlier_turn.thread_id = target_turn.thread_id
                AND earlier_turn.turn_id IS NOT NULL
                AND earlier_turn.row_id < target_turn.row_id
                AND (
                  ${input.pendingMessageId} IS NULL
                  OR earlier_turn.pending_message_id IS NULL
                  OR earlier_turn.pending_message_id <> ${input.pendingMessageId}
                  OR ${confirmedRecoveryChain(sql, sql`target_turn.turn_id`)}
                )
              WHERE target_turn.thread_id = later.stream_id
                AND target_turn.turn_id = ${input.turnId}
                AND (
                  earlier_turn.pending_message_id =
                    json_extract(later.payload_json, '$.messageId')
                  OR EXISTS (
                    SELECT 1
                    FROM projection_thread_activities AS earlier_absorbed
                    WHERE earlier_absorbed.turn_id = earlier_turn.turn_id
                      AND earlier_absorbed.kind = 'message.delivered'
                      AND earlier_absorbed.thread_id = later.stream_id
                      AND json_extract(earlier_absorbed.payload_json, '$.messageId') =
                        json_extract(later.payload_json, '$.messageId')
                  )
                )
            )
        ) AS "hasLaterRealUserTurn"
    `;
    return rows[0]?.hasLaterRealUserTurn ?? 0;
  });

  /** Whether a person stopped this turn. A restart must not undo their Stop. */
  const stoppedByPerson = Effect.fn("stoppedByPerson")(function* (
    threadId: string,
    turnId: string,
  ) {
    const rows = yield* sql<{ readonly stopped: number }>`
      SELECT ${personStoppedTurn(sql, "turn")} AS "stopped"
      FROM projection_turns AS turn
      WHERE turn.thread_id = ${threadId} AND turn.turn_id = ${turnId}
      LIMIT 1
    `;
    return rows[0]?.stopped === 1;
  });

  /**
   * Recover threads whose last turn ended waiting on a background task.
   *
   * These are invisible to the scan above, which only looks at agent-mode
   * threads whose turn ended `incomplete` or `error`. A turn that backgrounds
   * a task and signs off to wait ends perfectly normally, in any interaction
   * mode — the wake it is waiting for comes from the provider harness
   * re-invoking the agent when the task exits, and that owner dies with the
   * process. Nothing else in the system ever fires for it, so the thread sits
   * on "I'll report back when they land" across every later restart.
   */
  const backfillKilledBackgroundTaskResumes = Effect.gen(function* () {
    const bootedAt = yield* DateTime.now;
    const bootedAtEpochMs = DateTime.toEpochMillis(bootedAt);
    const oldestCompletedAt = DateTime.formatIso(
      DateTime.subtract(bootedAt, { milliseconds: KILLED_BACKGROUND_TASK_RESUME_MAX_AGE_MS }),
    );

    let afterThreadId = "";
    while (true) {
      const rows = yield* sql<{
        readonly threadId: string;
        readonly turnId: string;
        readonly completedAt: string;
        readonly assistantText: string | null;
        readonly providerInstanceId: string | null;
      }>`
        SELECT
          threads.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.completed_at AS "completedAt",
          assistant.text AS "assistantText",
          COALESCE(
            sessions.provider_instance_id,
            json_extract(threads.model_selection_json, '$.instanceId')
          ) AS "providerInstanceId"
        FROM projection_threads AS threads
        INNER JOIN projection_turns AS turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        LEFT JOIN projection_thread_messages AS assistant
          ON assistant.message_id = turns.assistant_message_id
          AND assistant.role = 'assistant'
          AND assistant.is_streaming = 0
        LEFT JOIN projection_thread_sessions AS sessions
          ON sessions.thread_id = threads.thread_id
        WHERE threads.thread_id > ${afterThreadId}
          AND threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
          AND COALESCE(threads.settled_override, '') != 'settled'
          AND threads.pending_approval_count = 0
          AND threads.pending_user_input_count = 0
          AND COALESCE(sessions.failure_kind, '') != 'local-control-timeout'
          AND turns.state = 'completed'
          AND turns.completed_at IS NOT NULL
          AND turns.completed_at >= ${oldestCompletedAt}
          -- A newer user message supersedes the wait; that send carries its
          -- own delivery obligation.
          AND (
            threads.latest_user_message_at IS NULL
            OR threads.latest_user_message_at <= turns.completed_at
          )
          -- Cheap narrowing on (thread_id, kind, created_at) so the scan only
          -- reads activities for threads that ever backgrounded work before
          -- their last turn settled.
          AND EXISTS (
            SELECT 1
            FROM projection_thread_activities AS started
            WHERE started.thread_id = threads.thread_id
              AND started.kind = 'task.started'
              AND started.created_at <= turns.completed_at
          )
        ORDER BY threads.thread_id ASC
        LIMIT 128
      `;
      if (rows.length === 0) break;

      for (const row of rows) {
        if (row.providerInstanceId === null) continue;
        // The stop contract wins over any recovery: an assistant that signed
        // off with AGENT_STOP ended its loop on purpose, task or no task.
        if (row.assistantText !== null && emittedAgentStop(row.assistantText)) continue;

        // Only the task rows, only recent ones, newest first: a long-lived
        // thread can hold tens of thousands of activities (86k on the thread
        // this was reported from), and reading them all per candidate would
        // put that on the boot path. Taking the newest rows can only drop a
        // `task.started` whose pair is still present, which makes the task
        // invisible rather than falsely stranded.
        const taskRows = yield* sql<{
          readonly kind: string;
          readonly createdAt: string;
          readonly taskId: string | null;
          readonly taskType: string | null;
          readonly status: string | null;
          readonly survivingProcessId: number | null;
        }>`
          SELECT
            kind,
            created_at AS "createdAt",
            json_extract(payload_json, '$.taskId') AS "taskId",
            json_extract(payload_json, '$.taskType') AS "taskType",
            json_extract(payload_json, '$.status') AS "status",
            json_extract(payload_json, '$.survivingProcessId') AS "survivingProcessId"
          FROM projection_thread_activities
            -- Pinned like the task-title lookup: left to the planner, this
            -- walks every activity since oldestCompletedAt, not just tasks.
            INDEXED BY idx_projection_thread_activities_thread_kind_created_id
          WHERE thread_id = ${row.threadId}
            AND kind IN ('task.started', 'task.completed')
            AND created_at >= ${oldestCompletedAt}
            AND json_valid(payload_json)
          ORDER BY created_at DESC, activity_id DESC
          LIMIT 500
        `;
        if (
          !threadLostBackgroundTaskAtRestart({
            activities: taskRows
              .map((taskRow) => ({
                kind: taskRow.kind,
                createdAt: taskRow.createdAt,
                payload: {
                  ...(taskRow.taskId === null ? {} : { taskId: taskRow.taskId }),
                  ...(taskRow.taskType === null ? {} : { taskType: taskRow.taskType }),
                  ...(taskRow.status === null ? {} : { status: taskRow.status }),
                  ...(taskRow.survivingProcessId === null
                    ? {}
                    : { survivingProcessId: taskRow.survivingProcessId }),
                },
              }))
              .toReversed(),
            turnCompletedAt: row.completedAt,
            bootedAtEpochMs,
          })
        ) {
          continue;
        }

        const threadId = ThreadId.make(row.threadId);
        const sourceTurnId = TurnId.make(row.turnId);
        const kind = "startup-resume" as const;
        // Keyed on the settled turn, so a thread recovered once is not
        // recovered again on the next boot: the obligation row survives as
        // completed and the insert is a no-op. A row that ended CANCELLED is
        // revived instead: live 2026-09-02 the Open World thread's resume of
        // turn 3d09f567 had given up after 11 attempts during an earlier
        // restart storm, the turn ran on until the 16:56 relaunch killed it
        // again, and the plain insert's conflict no-op left it with no
        // resume at all while its siblings recovered.
        yield* threadWorkObligationRepository
          .insert(
            {
              obligationId: threadWorkObligationId({ threadId, sourceTurnId, kind }),
              threadId,
              sourceTurnId,
              kind,
              state: "pending",
              providerInstanceId: ProviderInstanceId.make(row.providerInstanceId),
              attempt: 0,
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: null,
              createdAt: row.completedAt,
              updatedAt: row.completedAt,
            },
            { reviveCancelled: true },
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("boot recovery scan could not enqueue killed-task resume", {
                threadId: row.threadId,
                sourceTurnId: row.turnId,
                cause: Cause.pretty(cause),
              }),
            ),
          );
      }

      afterThreadId = rows.at(-1)!.threadId;
      if (rows.length < 128) break;
    }
  });

  const backfillCurrentThreadWork = Effect.gen(function* () {
    let afterThreadId = "";
    while (true) {
      const rows = yield* sql<{
        readonly threadId: string;
        readonly turnId: string;
        readonly turnState: string;
        readonly completedAt: string | null;
        readonly assistantText: string | null;
        readonly assistantUpdatedAt: string | null;
        readonly pendingMessageId: string | null;
        readonly sourceMessageId: string | null;
        readonly sourceMessageText: string | null;
        readonly latestUserMessageAt: string | null;
        readonly sessionStatus: string | null;
        readonly sessionUpdatedAt: string | null;
        readonly sessionLastError: string | null;
        readonly sessionFailureKind: string | null;
        readonly providerInstanceId: string | null;
        readonly interactionMode: string;
        readonly turnRuntimeErrors: number;
        readonly turnOutputActivities: number;
        readonly assistantAttachmentCount: number;
      }>`
        SELECT
          threads.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state AS "turnState",
          turns.completed_at AS "completedAt",
          (
            SELECT COUNT(*)
            FROM projection_thread_activities failure
            WHERE failure.turn_id = turns.turn_id
              AND failure.kind = 'runtime.error'
          ) AS "turnRuntimeErrors",
          (
            SELECT COUNT(*)
            FROM projection_thread_activities output
            WHERE output.turn_id = turns.turn_id
              AND (
                output.kind LIKE 'tool.%'
                OR output.kind LIKE 'task.%'
                OR output.kind LIKE 'reasoning.%'
                OR output.kind LIKE 'turn.plan.%'
                OR output.kind LIKE 'approval.%'
                OR output.kind LIKE 'user-input.%'
              )
          ) AS "turnOutputActivities",
          assistant.text AS "assistantText",
          COALESCE(json_array_length(assistant.attachments_json), 0)
            AS "assistantAttachmentCount",
          assistant.updated_at AS "assistantUpdatedAt",
          turns.pending_message_id AS "pendingMessageId",
          source.message_id AS "sourceMessageId",
          source.text AS "sourceMessageText",
          threads.latest_user_message_at AS "latestUserMessageAt",
          sessions.status AS "sessionStatus",
          sessions.updated_at AS "sessionUpdatedAt",
          sessions.last_error AS "sessionLastError",
          sessions.failure_kind AS "sessionFailureKind",
          COALESCE(
            sessions.provider_instance_id,
            json_extract(threads.model_selection_json, '$.instanceId')
          ) AS "providerInstanceId",
          threads.interaction_mode AS "interactionMode"
        FROM projection_threads AS threads
        INNER JOIN projection_turns AS turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        -- LEFT, not INNER: a turn hard-killed before any assistant text
        -- exists (during CLI spawn, a long tool call, before first token)
        -- has no assistant row at all. The INNER JOIN silently dropped
        -- exactly those threads from recovery, so the deadest turns were
        -- the ones that never resumed.
        LEFT JOIN projection_thread_messages AS assistant
          ON assistant.message_id = turns.assistant_message_id
          AND assistant.role = 'assistant'
          AND assistant.is_streaming = 0
        LEFT JOIN projection_thread_messages AS source
          ON source.message_id = turns.pending_message_id
        LEFT JOIN projection_thread_sessions AS sessions
          ON sessions.thread_id = threads.thread_id
        WHERE threads.thread_id > ${afterThreadId}
          AND threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
          AND COALESCE(threads.settled_override, '') != 'settled'
          AND threads.pending_approval_count = 0
          AND threads.pending_user_input_count = 0
          AND turns.turn_id IS NOT NULL
          AND turns.state IN ('completed', 'incomplete', 'error')
        ORDER BY threads.thread_id ASC
        LIMIT 128
      `;
      if (rows.length === 0) break;

      for (const row of rows) {
        if (row.providerInstanceId === null) continue;
        // Null for a turn that died before producing any output; recovery
        // then has no settle time to compare against, and the turn is
        // treated as resumable (a newer user message still supersedes it at
        // the recovery-verdict stage).
        const settledAt = row.completedAt ?? row.assistantUpdatedAt;
        const authenticationFailure =
          isProviderAuthenticationFailure(row.assistantText ?? "") ||
          isProviderAuthenticationFailure(row.sessionLastError ?? "");
        // Every branch below requires "no later real user turn". The cheap
        // predicates are evaluated first so the event-store lookup runs
        // only for rows that could otherwise be recovered.
        const mayPauseForAuthentication =
          row.interactionMode === "agent" &&
          authenticationFailure &&
          (row.sessionStatus === "error" ||
            row.turnState === "incomplete" ||
            row.turnState === "error");
        const mayContinueAgent =
          row.interactionMode === "agent" &&
          !authenticationFailure &&
          row.turnState === "completed" &&
          row.completedAt !== null &&
          row.sessionStatus === "ready" &&
          row.sessionUpdatedAt === row.completedAt;
        // A turn killed before it produced a single assistant token settles
        // as "completed" with the failure recorded beside it (see the
        // startup-resume comment below); it is a resume candidate too.
        const diedBeforeProducingOutput =
          row.turnState === "completed" &&
          (row.assistantText === null || row.assistantText.trim().length === 0) &&
          row.assistantAttachmentCount === 0 &&
          row.turnOutputActivities === 0 &&
          row.turnRuntimeErrors > 0;
        const mayResumeAtStartup =
          !authenticationFailure &&
          row.sessionFailureKind !== "local-control-timeout" &&
          (row.turnState === "incomplete" ||
            row.turnState === "error" ||
            diedBeforeProducingOutput);
        const bootCausality =
          mayPauseForAuthentication || mayContinueAgent || mayResumeAtStartup
            ? row.pendingMessageId !== null
              ? {
                  hasCausalSource: true,
                  hasLaterRealUserTurn: yield* laterRealUserTurnExists({
                    threadId: row.threadId,
                    turnId: row.turnId,
                    pendingMessageId: row.pendingMessageId,
                  }),
                  reactiveInteractionModeOk: true,
                  reactiveInterrupted: yield* stoppedByPerson(row.threadId, row.turnId),
                }
              : yield* Effect.gen(function* () {
                  const causalSource = yield* resolveTurnCausalSource({
                    threadId: ThreadId.make(row.threadId),
                    turnId: TurnId.make(row.turnId),
                    pendingMessageId: null,
                  });
                  if (causalSource === null) {
                    return {
                      hasCausalSource: false,
                      hasLaterRealUserTurn: yield* laterRealUserTurnExists({
                        threadId: row.threadId,
                        turnId: row.turnId,
                        pendingMessageId: null,
                      }),
                      reactiveInteractionModeOk: false,
                      reactiveInterrupted: false,
                    };
                  }
                  const causality = yield* getTurnStartCausality({
                    threadId: ThreadId.make(row.threadId),
                    messageId: causalSource.sourceMessageId,
                    turnId: TurnId.make(row.turnId),
                    lineageTurnIds: causalSource.lineageTurnIds,
                  });
                  if (causality === null) {
                    return {
                      hasCausalSource: false,
                      hasLaterRealUserTurn: 1,
                      reactiveInteractionModeOk: false,
                      reactiveInterrupted: true,
                    };
                  }
                  return {
                    hasCausalSource: true,
                    hasLaterRealUserTurn: causality.hasLaterRealUserTurn ? 1 : 0,
                    reactiveInteractionModeOk: causality.interactionMode === "agent",
                    reactiveInterrupted:
                      causality.hasLaterUserInterrupt ||
                      (yield* stoppedByPerson(row.threadId, row.turnId)),
                  };
                })
            : {
                hasCausalSource: false,
                hasLaterRealUserTurn: 1,
                reactiveInteractionModeOk: false,
                reactiveInterrupted: true,
              };
        const hasLaterRealUserTurn = bootCausality.hasLaterRealUserTurn;
        const isAuthenticationPause =
          mayPauseForAuthentication &&
          bootCausality.hasCausalSource &&
          hasLaterRealUserTurn === 0 &&
          bootCausality.reactiveInteractionModeOk &&
          !bootCausality.reactiveInterrupted;
        const isAgentContinuation =
          mayContinueAgent &&
          bootCausality.hasCausalSource &&
          hasLaterRealUserTurn === 0 &&
          bootCausality.reactiveInteractionModeOk &&
          !bootCausality.reactiveInterrupted &&
          // Cleanup continuation is decided transactionally while the live
          // projection still has the substantive predecessor available.
          // Boot recovery intentionally fails closed here: synthesizing a
          // missing continuation from housekeeping alone can resurrect an
          // Agent loop whose substantive turn ended with AGENT_STOP.
          !isBrowserTabCleanupMessageId(row.sourceMessageId ?? "") &&
          !isProjectStorageCleanupMessageId(row.sourceMessageId ?? "") &&
          !isResponseRequestNudgeMessageId(row.sourceMessageId ?? "") &&
          !isTextingNudgeMessageId(row.sourceMessageId ?? "") &&
          row.assistantText !== null &&
          !hasResponseWaitingOnPerson(row.assistantText) &&
          extractResponseApprovalPrompt(row.assistantText) === null &&
          shouldAgentContinueAfterReply(row.assistantText);
        // A turn the process died inside of — a crash, a deploy, a kill —
        // lands as "incomplete"/"error" without an auth failure. It matches
        // neither branch above (continuation requires "completed"), so
        // before this branch existed the thread simply stayed dead until the
        // user typed again, even though `--auto-resume` was requested and a
        // startup-resume handler was already registered. A deliberate user
        // interrupt settles as "interrupted" and is excluded by the query,
        // so it is never resumed here.
        // A turn killed before it produced a single assistant token settles
        // as "completed" — the shutdown path closes it out — while the
        // failure is recorded beside it as a `runtime.error` activity and a
        // session `last_error`. That combination matched no branch: the
        // continuation branch requires assistant text to continue *from*,
        // and the startup-resume branch required "incomplete"/"error". The
        // LEFT JOIN above was widened for exactly this shape (see its
        // comment) so the row survives the query, but both predicates still
        // rejected it, so the deadest turns still never resumed. Observed
        // 2026-08-15 on thread ed9e1e19: an in-place app update killed the
        // CLI 68s into a turn, the turn settled "completed" with zero
        // assistant messages, and the thread sat on an unanswered user
        // message with no obligation of any kind ever created.
        const isStartupResume =
          !authenticationFailure &&
          !isAgentContinuation &&
          hasLaterRealUserTurn === 0 &&
          !bootCausality.reactiveInterrupted &&
          row.sessionFailureKind !== "local-control-timeout" &&
          (row.turnState === "incomplete" ||
            row.turnState === "error" ||
            diedBeforeProducingOutput) &&
          // An assistant that signed off with AGENT_STOP deliberately ended
          // its loop; resuming it here contradicts the stop contract the
          // user saw (observed 2026-08-05: a restart resumed a signed-off
          // thread with no user input).
          !(row.assistantText !== null && emittedAgentStop(row.assistantText));
        if (!isAuthenticationPause && !isAgentContinuation && !isStartupResume) continue;

        if (isStartupResume || isAgentContinuation) {
          const messages = yield* projectionThreadMessageRepository.listByThreadId({
            threadId: ThreadId.make(row.threadId),
          });
          if (
            isAgentContinuation &&
            row.sourceMessageText?.startsWith(SETTINGS_UPDATE_MESSAGE_PREFIX) &&
            row.pendingMessageId !== null &&
            (yield* isSettingsOnlyTurn({
              threadId: ThreadId.make(row.threadId),
              turnId: TurnId.make(row.turnId),
              sourceMessageId: MessageId.make(row.pendingMessageId),
              sourceText: row.sourceMessageText,
              messages,
            }))
          ) {
            continue;
          }
          // Pointer-only AGENT_STOP checks miss a later fragment on the same
          // turn, and a Mac `--auto-resume` install then shows "Auto-resuming
          // thread…" on a chat that just signed off.
          if (agentLoopSignedOffSinceUserIntent(messages)) continue;
        }

        const kind = isAuthenticationPause
          ? ("authentication-resume" as const)
          : isStartupResume
            ? ("startup-resume" as const)
            : ("agent-continuation" as const);
        const threadId = ThreadId.make(row.threadId);
        const sourceTurnId = TurnId.make(row.turnId);
        const recordedAt =
          settledAt ??
          row.sessionUpdatedAt ??
          row.latestUserMessageAt ??
          "1970-01-01T00:00:00.000Z";
        // One bad row (e.g. the blocked-authentication insert violating the
        // one-active-per-thread index because a sleeping row survived the
        // restart) must not abort the scan: every thread after it in
        // thread-id order would silently get no recovery at all.
        yield* threadWorkObligationRepository
          .insert(
            {
              obligationId: threadWorkObligationId({ threadId, sourceTurnId, kind }),
              threadId,
              sourceTurnId,
              kind,
              state: isAuthenticationPause ? "blocked-authentication" : "pending",
              providerInstanceId: ProviderInstanceId.make(row.providerInstanceId),
              attempt: 0,
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: isAuthenticationPause ? "provider authentication required" : null,
              createdAt: recordedAt,
              updatedAt: recordedAt,
            },
            {
              // A startup-resume for this same turn that was CANCELLED earlier
              // ("superseded by user turn", "gave up after N attempts") is no
              // receipt of recovery: the turn ran on and was killed again.
              // Live 2026-09-02 17:08, thread 66e462cc: its resume of turn
              // 841cef5e had been cancelled at 16:46 when a follow-up arrived,
              // the relaunch killed that turn at 17:08, and the conflict
              // no-op here left the thread stopped on a queued "Resume" while
              // four sibling threads recovered. Revive it. Completed and live
              // rows still win; continuations are never revived here.
              reviveCancelled: kind === "startup-resume",
            },
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("boot recovery scan could not enqueue thread work", {
                threadId: row.threadId,
                sourceTurnId: row.turnId,
                kind,
                cause: Cause.pretty(cause),
              }),
            ),
          );
      }

      afterThreadId = rows.at(-1)!.threadId;
      if (rows.length < 128) break;
    }

    // Reconcile any pre-restart stale pending_user_input_count rows whose question
    // was superseded by a newer turn (bounded to threads currently flagged > 0).
    const flaggedThreads = yield* sql<{ readonly threadId: string }>`
      SELECT thread_id AS "threadId"
      FROM projection_threads
      WHERE pending_user_input_count > 0
        AND deleted_at IS NULL
    `.pipe(Effect.orElseSucceed(() => []));
    for (const { threadId } of flaggedThreads) {
      yield* refreshPendingUserInputSummary(ThreadId.make(threadId)).pipe(
        Effect.ignoreCause({ log: true }),
      );
    }

    yield* backfillKilledBackgroundTaskResumes;
  });

  return {
    backfillCurrentThreadWork,
  };
}
