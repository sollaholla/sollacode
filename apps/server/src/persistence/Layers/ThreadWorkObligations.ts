import { IsoDateTime, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX } from "@t3tools/shared/automaticMessages";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import { increment, threadWorkDuplicateConflictsTotal } from "../../observability/Metrics.ts";
import { toPersistenceSqlError } from "../Errors.ts";
import { refreshProjectionThreadPendingWork } from "../PendingWorkProjection.ts";
import { ThreadPendingWorkSignal } from "../Services/ThreadPendingWorkSignal.ts";
import { ThreadPendingWorkSignalLive } from "./ThreadPendingWorkSignal.ts";
import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
  QUEUED_MESSAGE_REMOVED_REASON,
  STOPPED_BEFORE_SEND_REASON,
  SYNTHETIC_DISPATCH_ADMITTED_REASON,
  CancelThreadWorkByThreadInput,
  MarkExecutingThreadWorkReasonInput,
  ClaimThreadWorkInput,
  HeartbeatThreadWorkClaimInput,
  ListSchedulableThreadWorkInput,
  ListSchedulableProviderIdsInput,
  ListThreadWorkByStateInput,
  PruneTerminalThreadWorkInput,
  RecoverOrphanedThreadWorkInput,
  ThreadWorkObligation,
  ThreadWorkObligationKey,
  ThreadWorkObligationSummary,
  ThreadWorkObligationRepository,
  ThreadWorkQueueSummary,
  TransitionThreadWorkInput,
  TryAdmitSyntheticDispatchInput,
  type ThreadWorkObligationRepositoryShape,
} from "../Services/ThreadWorkObligations.ts";

class ThreadWorkHandoffConflict extends Schema.TaggedErrorClass<ThreadWorkHandoffConflict>()(
  "ThreadWorkHandoffConflict",
  {},
) {}

const ReturnedId = Schema.Struct({ obligationId: Schema.String });
const ReturnedThreadRow = Schema.Struct({
  obligationId: Schema.String,
  threadId: Schema.String,
});
const YieldSleepingWorkInput = Schema.Struct({ now: Schema.String });
const ReturnedThreadRef = Schema.Struct({ obligationId: Schema.String, threadId: Schema.String });
const ReturnedProviderInstanceId = Schema.Struct({ providerInstanceId: ProviderInstanceId });
const GetByIdInput = Schema.Struct({ obligationId: Schema.String });
const SummarizeSchedulableInput = Schema.Struct({ now: IsoDateTime });

/**
 * Keep every timestamp this repository writes inside the trigger contract.
 *
 * The validation triggers from migration 042 accept only 24-character
 * millisecond ISO-8601 stamps (`????-??-??T??:??:??.???Z`). Callers hand this
 * repository timestamps that originated with providers, and an external
 * bridge stamps its events at microsecond precision (27 characters). Live
 * 2026-09-02 such a stamp aborted the transition that retires a turn's resume
 * owner, which rolled back the session-set settling the turn and left the
 * thread on "Working" after its reply had finished; the same stamp made the
 * boot-time resume inserts for that thread fail silently. Normalizing at the
 * write boundary keeps every caller, and every provider, inside the contract.
 */
const iso = (value: string): string => {
  if (value.length === 24) return value;
  return Option.match(DateTime.make(value), {
    onNone: () => value,
    onSome: (parsed) => DateTime.formatIso(parsed),
  });
};
const isoOrNull = (value: string | null | undefined): string | null =>
  value === null || value === undefined ? null : iso(value);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pendingWorkSignal = yield* ThreadPendingWorkSignal;

  const insertRow = SqlSchema.findOneOption({
    Request: ThreadWorkObligation,
    Result: ReturnedId,
    execute: (row) => sql`
      INSERT INTO thread_work_obligations (
        obligation_id,
        thread_id,
        source_turn_id,
        kind,
        state,
        provider_instance_id,
        attempt,
        next_attempt_at,
        claimed_at,
        lease_expires_at,
        blocked_reason,
        created_at,
        updated_at
      ) VALUES (
        ${row.obligationId},
        ${row.threadId},
        ${row.sourceTurnId},
        ${row.kind},
        ${row.state},
        ${row.providerInstanceId},
        ${row.attempt},
        ${isoOrNull(row.nextAttemptAt)},
        ${isoOrNull(row.claimedAt)},
        ${isoOrNull(row.leaseExpiresAt)},
        ${row.blockedReason},
        ${iso(row.createdAt)},
        ${iso(row.updatedAt)}
      )
      ON CONFLICT (thread_id, source_turn_id, kind) DO NOTHING
      RETURNING obligation_id AS "obligationId"
    `,
  });

  // Retry recovery after transient cancellation, preserving deliberate Stop,
  // deletion, settlement, and agent sign-off. Completed and live rows also
  // win the conflict, so a thread recovered once is not recovered twice.
  const insertOrReviveRowWith = (options: {
    readonly reviveUndeliveredCompleted: boolean;
    readonly reviveSleeping: boolean;
  }) =>
    SqlSchema.findOneOption({
      Request: ThreadWorkObligation,
      Result: ReturnedId,
      execute: (row) => sql`
      INSERT INTO thread_work_obligations (
        obligation_id,
        thread_id,
        source_turn_id,
        kind,
        state,
        provider_instance_id,
        attempt,
        next_attempt_at,
        claimed_at,
        lease_expires_at,
        blocked_reason,
        created_at,
        updated_at
      ) VALUES (
        ${row.obligationId},
        ${row.threadId},
        ${row.sourceTurnId},
        ${row.kind},
        ${row.state},
        ${row.providerInstanceId},
        ${row.attempt},
        ${isoOrNull(row.nextAttemptAt)},
        ${isoOrNull(row.claimedAt)},
        ${isoOrNull(row.leaseExpiresAt)},
        ${row.blockedReason},
        ${iso(row.createdAt)},
        ${iso(row.updatedAt)}
      )
      ON CONFLICT (thread_id, source_turn_id, kind) DO UPDATE SET
        state = 'pending',
        provider_instance_id = excluded.provider_instance_id,
        attempt = 0,
        next_attempt_at = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        blocked_reason = NULL,
        updated_at = excluded.updated_at
      WHERE (
          thread_work_obligations.state = 'cancelled'
          AND COALESCE(thread_work_obligations.blocked_reason, '') NOT IN (
            'thread.turn-interrupt-requested',
            'thread.deleted',
            'thread.settled',
            'agent signed off with AGENT_STOP',
            ${QUEUED_MESSAGE_REMOVED_REASON}
          )
        )
        ${options.reviveSleeping ? sql`OR thread_work_obligations.state = 'sleeping'` : sql``}
        ${
          options.reviveUndeliveredCompleted
            ? sql`OR thread_work_obligations.state = 'completed'`
            : sql``
        }
      RETURNING obligation_id AS "obligationId"
    `,
    });
  const insertOrReviveRow = insertOrReviveRowWith({
    reviveUndeliveredCompleted: false,
    reviveSleeping: false,
  });
  const insertOrReviveSleepingRow = insertOrReviveRowWith({
    reviveUndeliveredCompleted: false,
    reviveSleeping: true,
  });
  // Only for a queued message the caller has proven never reached the
  // provider: its row ended `completed` because a turn the provider started on
  // its own was mistaken for this message's turn.
  const insertOrReviveUndeliveredRow = insertOrReviveRowWith({
    reviveUndeliveredCompleted: true,
    reviveSleeping: false,
  });
  const insertOrReviveUndeliveredSleepingRow = insertOrReviveRowWith({
    reviveUndeliveredCompleted: true,
    reviveSleeping: true,
  });

  const getByIdRow = SqlSchema.findOneOption({
    Request: GetByIdInput,
    Result: ThreadWorkObligation,
    execute: ({ obligationId }) => sql`
      SELECT
        obligation_id AS "obligationId",
        thread_id AS "threadId",
        source_turn_id AS "sourceTurnId",
        kind,
        state,
        provider_instance_id AS "providerInstanceId",
        attempt,
        next_attempt_at AS "nextAttemptAt",
        claimed_at AS "claimedAt",
        lease_expires_at AS "leaseExpiresAt",
        blocked_reason AS "blockedReason",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM thread_work_obligations
      WHERE obligation_id = ${obligationId}
    `,
  });

  const getByKeyRow = SqlSchema.findOneOption({
    Request: ThreadWorkObligationKey,
    Result: ThreadWorkObligation,
    execute: ({ threadId, sourceTurnId, kind }) => sql`
      SELECT
        obligation_id AS "obligationId",
        thread_id AS "threadId",
        source_turn_id AS "sourceTurnId",
        kind,
        state,
        provider_instance_id AS "providerInstanceId",
        attempt,
        next_attempt_at AS "nextAttemptAt",
        claimed_at AS "claimedAt",
        lease_expires_at AS "leaseExpiresAt",
        blocked_reason AS "blockedReason",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM thread_work_obligations
      WHERE thread_id = ${threadId}
        AND source_turn_id = ${sourceTurnId}
        AND kind = ${kind}
    `,
  });

  const listSchedulableRows = SqlSchema.findAll({
    Request: ListSchedulableThreadWorkInput,
    Result: ThreadWorkObligation,
    execute: ({ providerInstanceId, now, limit }) => sql`
      SELECT
        obligation_id AS "obligationId",
        thread_id AS "threadId",
        source_turn_id AS "sourceTurnId",
        kind,
        state,
        provider_instance_id AS "providerInstanceId",
        attempt,
        next_attempt_at AS "nextAttemptAt",
        claimed_at AS "claimedAt",
        lease_expires_at AS "leaseExpiresAt",
        blocked_reason AS "blockedReason",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM (
        SELECT
          scheduled.*,
          ROW_NUMBER() OVER (
            PARTITION BY scheduled.scheduler_priority
            ORDER BY scheduled.created_at ASC, scheduled.obligation_id ASC
          ) AS priority_rank
        FROM (
        SELECT
          candidate.*,
          CASE candidate.kind
            WHEN 'active-turn-recovery' THEN 1
            WHEN 'authentication-resume' THEN 2
            WHEN 'provider-retry' THEN 2
            WHEN 'agent-continuation' THEN 3
            WHEN 'startup-resume' THEN 4
            ELSE 5
          END AS scheduler_priority,
          ROW_NUMBER() OVER (
            PARTITION BY candidate.thread_id
            ORDER BY
              CASE candidate.kind
                WHEN 'active-turn-recovery' THEN 1
                WHEN 'authentication-resume' THEN 2
                WHEN 'provider-retry' THEN 2
                WHEN 'agent-continuation' THEN 3
                WHEN 'startup-resume' THEN 4
                ELSE 5
              END ASC,
              candidate.created_at ASC,
              candidate.obligation_id ASC
          ) AS thread_rank
        FROM thread_work_obligations AS candidate
        WHERE candidate.provider_instance_id = ${providerInstanceId}
          AND (
            candidate.state = 'pending'
            OR (
              candidate.state = 'sleeping'
              AND candidate.next_attempt_at IS NOT NULL
              AND candidate.next_attempt_at <= ${now}
            )
            OR (
              candidate.state IN ('claimed', 'executing')
              AND candidate.lease_expires_at IS NOT NULL
              AND candidate.lease_expires_at <= ${now}
            )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM thread_work_obligations AS active
            WHERE active.thread_id = candidate.thread_id
              AND active.obligation_id <> candidate.obligation_id
              AND active.state IN (
                'claimed',
                'executing',
                'sleeping',
                'blocked-authentication',
                'waiting-approval',
                'waiting-user-input'
              )
          )
        ) AS scheduled
        WHERE thread_rank = 1
      ) AS fair
      ORDER BY
        CAST((priority_rank - 1) / 3 AS INTEGER) ASC,
        scheduler_priority ASC,
        priority_rank ASC,
        created_at ASC,
        obligation_id ASC
      LIMIT ${Math.max(0, Math.min(256, limit))}
    `,
  });

  const listRowsByState = SqlSchema.findAll({
    Request: ListThreadWorkByStateInput,
    Result: ThreadWorkObligation,
    execute: (input) => sql`
      SELECT
        obligation_id AS "obligationId",
        thread_id AS "threadId",
        source_turn_id AS "sourceTurnId",
        kind,
        state,
        provider_instance_id AS "providerInstanceId",
        attempt,
        next_attempt_at AS "nextAttemptAt",
        claimed_at AS "claimedAt",
        lease_expires_at AS "leaseExpiresAt",
        blocked_reason AS "blockedReason",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM thread_work_obligations
      WHERE provider_instance_id = ${input.providerInstanceId}
        AND state = ${input.state}
        AND (
          ${input.afterUpdatedAt} IS NULL
          OR updated_at > ${input.afterUpdatedAt}
          OR (
            updated_at = ${isoOrNull(input.afterUpdatedAt)}
            AND obligation_id > COALESCE(${input.afterObligationId}, '')
          )
        )
      ORDER BY updated_at ASC, obligation_id ASC
      LIMIT ${Math.max(0, Math.min(256, input.limit))}
    `,
  });

  const summarizeRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ThreadWorkObligationSummary,
    execute: () => sql`
      SELECT
        provider_instance_id AS "providerInstanceId",
        kind,
        state,
        COUNT(*) AS "count",
        MIN(created_at) AS "oldestCreatedAt",
        MIN(updated_at) AS "oldestUpdatedAt"
      FROM thread_work_obligations
      GROUP BY provider_instance_id, kind, state
      ORDER BY provider_instance_id ASC, kind ASC, state ASC
    `,
  });

  const summarizeSchedulableRows = SqlSchema.findAll({
    Request: SummarizeSchedulableInput,
    Result: ThreadWorkQueueSummary,
    execute: ({ now }) => sql`
      SELECT
        provider_instance_id AS "providerInstanceId",
        kind,
        COUNT(*) AS "count",
        MIN(created_at) AS "oldestCreatedAt"
      FROM thread_work_obligations
      WHERE state = 'pending'
        OR (state = 'sleeping' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ${now})
        OR (
          state IN ('claimed', 'executing')
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at <= ${now}
        )
      GROUP BY provider_instance_id, kind
      ORDER BY provider_instance_id ASC, kind ASC
    `,
  });

  const listSchedulableProviderIdRows = SqlSchema.findAll({
    Request: ListSchedulableProviderIdsInput,
    Result: ReturnedProviderInstanceId,
    execute: ({ now, afterProviderInstanceId, limit }) => sql`
      SELECT DISTINCT candidate.provider_instance_id AS "providerInstanceId"
      FROM thread_work_obligations AS candidate
      WHERE (
          candidate.state = 'pending'
          OR (
            candidate.state = 'sleeping'
            AND candidate.next_attempt_at IS NOT NULL
            AND candidate.next_attempt_at <= ${now}
          )
          OR (
            candidate.state IN ('claimed', 'executing')
            AND candidate.lease_expires_at IS NOT NULL
            AND candidate.lease_expires_at <= ${now}
          )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM thread_work_obligations AS active
          WHERE active.thread_id = candidate.thread_id
            AND active.obligation_id <> candidate.obligation_id
            AND active.state IN (
              'claimed',
              'executing',
              'sleeping',
              'blocked-authentication',
              'waiting-approval',
              'waiting-user-input'
            )
        )
        AND (
          ${afterProviderInstanceId} IS NULL
          OR candidate.provider_instance_id > ${afterProviderInstanceId}
        )
      ORDER BY candidate.provider_instance_id ASC
      LIMIT ${Math.max(0, Math.min(256, limit))}
    `,
  });

  const claimRow = SqlSchema.findOneOption({
    Request: ClaimThreadWorkInput,
    Result: ThreadWorkObligation,
    execute: ({ obligationId, now, leaseExpiresAt }) => sql`
      UPDATE thread_work_obligations AS candidate
      SET
        state = 'claimed',
        attempt = attempt + 1,
        next_attempt_at = NULL,
        claimed_at = ${isoOrNull(now)},
        lease_expires_at = ${isoOrNull(leaseExpiresAt)},
        blocked_reason = NULL,
        updated_at = ${iso(now)}
      WHERE obligation_id = ${obligationId}
        AND (
          state = 'pending'
          OR (state = 'sleeping' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ${now})
          OR (
            state IN ('claimed', 'executing')
            AND lease_expires_at IS NOT NULL
            AND lease_expires_at <= ${now}
          )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM thread_work_obligations AS active
          WHERE active.thread_id = candidate.thread_id
            AND active.obligation_id <> candidate.obligation_id
            AND active.state IN (
              'claimed',
              'executing',
              'sleeping',
              'blocked-authentication',
              'waiting-approval',
              'waiting-user-input'
            )
        )
      RETURNING
        obligation_id AS "obligationId",
        thread_id AS "threadId",
        source_turn_id AS "sourceTurnId",
        kind,
        state,
        provider_instance_id AS "providerInstanceId",
        attempt,
        next_attempt_at AS "nextAttemptAt",
        claimed_at AS "claimedAt",
        lease_expires_at AS "leaseExpiresAt",
        blocked_reason AS "blockedReason",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
    `,
  });

  const transitionRow = SqlSchema.findOneOption({
    Request: TransitionThreadWorkInput,
    Result: ReturnedThreadRef,
    execute: (input) => sql`
      UPDATE thread_work_obligations
      SET
        state = ${input.state},
        next_attempt_at = ${isoOrNull(input.nextAttemptAt)},
        claimed_at = ${isoOrNull(input.claimedAt)},
        lease_expires_at = ${isoOrNull(input.leaseExpiresAt)},
        blocked_reason = ${input.blockedReason},
        updated_at = ${iso(input.updatedAt)}
      WHERE obligation_id = ${input.obligationId}
        AND state = ${input.expectedState}
        AND attempt = ${input.expectedAttempt}
        AND (
          ${input.expectedBlockedReason === undefined ? 1 : 0} = 1
          OR blocked_reason IS ${input.expectedBlockedReason ?? null}
        )
      RETURNING obligation_id AS "obligationId", thread_id AS "threadId"
    `,
  });

  const heartbeatClaimRow = SqlSchema.findOneOption({
    Request: HeartbeatThreadWorkClaimInput,
    Result: ReturnedId,
    execute: (input) => sql`
      UPDATE thread_work_obligations
      SET lease_expires_at = ${isoOrNull(input.leaseExpiresAt)}, updated_at = ${iso(input.updatedAt)}
      WHERE obligation_id = ${input.obligationId}
        AND state IN ('claimed', 'executing')
        AND attempt = ${input.expectedAttempt}
        AND lease_expires_at > ${input.updatedAt}
        AND ${input.leaseExpiresAt} > ${input.updatedAt}
      RETURNING obligation_id AS "obligationId"
    `,
  });

  const tryAdmitSyntheticDispatchRow = SqlSchema.findOneOption({
    Request: TryAdmitSyntheticDispatchInput,
    Result: ReturnedId,
    execute: (input) => sql`
      UPDATE thread_work_obligations AS work
      SET
        blocked_reason = ${SYNTHETIC_DISPATCH_ADMITTED_REASON},
        updated_at = ${iso(input.updatedAt)}
      WHERE work.obligation_id = ${input.obligationId}
        AND work.state = 'executing'
        AND work.attempt = ${input.expectedAttempt}
        -- active-turn-recovery belongs here too. It re-dispatches a real user
        -- message whose provider turn already started, and the reactor routes
        -- that through this same admission: isResumeWork is true as soon as the
        -- source turn has a provider turn id. Leaving its kind out meant the
        -- UPDATE never matched, admission always came back false, and the
        -- recovery was retired as "a later user turn won" with no later user
        -- turn anywhere in the stream. Every user message whose turn started
        -- and then failed was silently unrecoverable: observed 2026-08-29 on
        -- thread 92806586, where a provider bridge restarted 35 minutes and
        -- 121 tool calls into a turn and nothing resumed it.
        AND work.kind IN (
          'agent-continuation',
          'startup-resume',
          'authentication-resume',
          'active-turn-recovery'
        )
        AND EXISTS (
            SELECT 1
            FROM orchestration_events AS source_event
            WHERE source_event.aggregate_kind = 'thread'
              AND source_event.stream_id = work.thread_id
              AND source_event.event_type = 'thread.turn-start-requested'
              AND json_extract(source_event.payload_json, '$.messageId') = COALESCE(
                ${input.sourceMessageId ?? null},
                (
                  SELECT source_turn.pending_message_id
                  FROM projection_turns AS source_turn
                  WHERE source_turn.thread_id = work.thread_id
                    AND source_turn.turn_id = work.source_turn_id
                    AND source_turn.pending_message_id IS NOT NULL
                  LIMIT 1
                )
              )
              AND NOT EXISTS (
                SELECT 1
                FROM orchestration_events AS later
                WHERE later.aggregate_kind = 'thread'
                  AND later.stream_id = source_event.stream_id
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
                  AND later.sequence > source_event.sequence
                  AND json_extract(later.payload_json, '$.messageId') NOT LIKE 'agent-auto-resume-message:%'
                  AND json_extract(later.payload_json, '$.messageId') NOT LIKE 'startup-auto-resume-message:%'
                  AND json_extract(later.payload_json, '$.messageId') NOT GLOB ${`${PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX}*`}
                  -- Grok follow-ups emit turn-start-requested then get
                  -- delivered into the in-flight turn. That is not newer
                  -- intent. Counting them here cancelled native dispatch after
                  -- the synthetic resume message was already persisted, so the
                  -- UI sat on "Agent auto-resuming" / "Queued for Grok" with
                  -- no provider turn (observed 2026-08-28 on 66e462cc).
                  AND NOT EXISTS (
                    SELECT 1
                    FROM orchestration_events AS absorbed
                      INDEXED BY idx_orch_events_message_delivery
                    WHERE absorbed.aggregate_kind = 'thread'
                      AND absorbed.stream_id = later.stream_id
                      AND absorbed.event_type = 'thread.activity-appended'
                      AND json_extract(absorbed.payload_json, '$.activity.kind') =
                        'message.delivered'
                      AND json_extract(absorbed.payload_json, '$.activity.payload.messageId') =
                        json_extract(later.payload_json, '$.messageId')
                      AND (
                        json_extract(absorbed.payload_json, '$.activity.turnId') =
                          work.source_turn_id
                        OR EXISTS (
                          SELECT 1
                          FROM projection_turns AS target_turn
                          INNER JOIN projection_turns AS source_turn
                            ON source_turn.row_id = (
                              SELECT candidate.row_id
                              FROM projection_turns AS candidate
                              WHERE candidate.thread_id = target_turn.thread_id
                                AND candidate.turn_id IS NOT NULL
                                AND candidate.pending_message_id =
                                  json_extract(source_event.payload_json, '$.messageId')
                                AND candidate.row_id < target_turn.row_id
                              ORDER BY candidate.row_id DESC
                              LIMIT 1
                            )
                          INNER JOIN projection_turns AS lineage_turn
                            ON lineage_turn.thread_id = target_turn.thread_id
                            AND lineage_turn.turn_id =
                              json_extract(absorbed.payload_json, '$.activity.turnId')
                            AND lineage_turn.row_id >= source_turn.row_id
                            AND lineage_turn.row_id <= target_turn.row_id
                            AND (
                              lineage_turn.row_id = source_turn.row_id
                              OR lineage_turn.pending_message_id IS NULL
                            )
                          WHERE target_turn.thread_id = later.stream_id
                            AND target_turn.turn_id = work.source_turn_id
                            AND target_turn.pending_message_id IS NULL
                            AND NOT EXISTS (
                              SELECT 1
                              FROM projection_turns AS intervening
                              WHERE intervening.thread_id = target_turn.thread_id
                                AND intervening.turn_id IS NOT NULL
                                AND intervening.pending_message_id IS NOT NULL
                                AND intervening.row_id > source_turn.row_id
                                AND intervening.row_id <= target_turn.row_id
                            )
                        )
                      )
                  )
              )
        )
      RETURNING obligation_id AS "obligationId"
    `,
  });

  const markExecutingReasonRow = SqlSchema.findOneOption({
    Request: MarkExecutingThreadWorkReasonInput,
    Result: ReturnedId,
    execute: (input) => sql`
      UPDATE thread_work_obligations
      SET blocked_reason = ${input.blockedReason}, updated_at = ${iso(input.updatedAt)}
      WHERE obligation_id = ${input.obligationId}
        AND state = 'executing'
        AND attempt = ${input.expectedAttempt}
      RETURNING obligation_id AS "obligationId"
    `,
  });

  /**
   * Stop must not lose a user message that was merely waiting its turn. A
   * queued delivery (`turn-start:<messageId>` row) is normally `pending` while
   * another turn runs, but the scheduler may already have claimed it to
   * supervise the blocking turn: the claim guard only keeps queued rows
   * unclaimed while a supervisor row exists, and a turn dispatched by the
   * event reactor has none. Cancelling that claimed row on interrupt dropped
   * the message outright — shown as sent, never delivered (observed 2026-09-02
   * on thread 3112ffe4: the first of two follow-ups typed mid-turn was
   * claimed, the user pressed Stop, and only the second one ever arrived).
   * The delivery handler marks such a claim with
   * ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON; hand those rows back to
   * `pending` before the cancel sweep so it spares them and the scheduler
   * re-dispatches them once the thread is idle. A claimed row whose own turn
   * already started carries no marker: it IS the interrupted work and still
   * cancels.
   */
  /**
   * Settles the queued messages a cancel found undelivered, sparing them from
   * the sweep that follows. The two callers want opposite things from the same
   * set of rows, so the target state is chosen here rather than in a second
   * copy of this predicate:
   *
   * - `turn-interrupt` is the server replacing a turn (handoff, settings
   *   change). Nobody asked for the thread to go quiet, so the message goes
   *   back to `pending` and sends as soon as the thread is free.
   * - `user-stop` is a person asking for silence. `pending` is re-claimed the
   *   moment Stop idles the thread, so releasing here made Stop start a fresh
   *   turn a second after killing one. The row is parked terminal instead and
   *   the message survives in the queue panel — see STOPPED_BEFORE_SEND_REASON.
   */
  const settleUndeliveredQueuedDeliveries = SqlSchema.findAll({
    Request: CancelThreadWorkByThreadInput,
    Result: ReturnedId,
    execute: (input) => sql`
      UPDATE thread_work_obligations
      SET
        state = CASE WHEN ${input.mode} = 'user-stop' THEN 'cancelled' ELSE 'pending' END,
        next_attempt_at = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        blocked_reason = CASE
          WHEN ${input.mode} = 'user-stop' THEN ${STOPPED_BEFORE_SEND_REASON}
          ELSE NULL
        END,
        updated_at = ${iso(input.updatedAt)}
      WHERE thread_id = ${input.threadId}
        AND kind = 'active-turn-recovery'
        AND state NOT IN ('completed', 'cancelled')
        -- Was this message ever actually handed to the provider? A delivery
        -- that started a turn owns a projection_turns row keyed by its
        -- message id; one that never sent has none. That is durable state, so
        -- unlike the in-memory marker it is true for EVERY undelivered queued
        -- message rather than only the one row that happened to reach the
        -- supervise branch and write it. Observed 2026-09-07: three messages a
        -- person typed were destroyed by Stop, two of them never even claimed
        -- (pending, so outside the old ('claimed','executing') filter) and
        -- one looping in the steer retry, which returns before the marker is
        -- written. None were spared; all three were lost.
        AND NOT EXISTS (
          SELECT 1 FROM projection_turns AS started
          WHERE started.thread_id = thread_work_obligations.thread_id
            AND started.pending_message_id =
              substr(thread_work_obligations.source_turn_id, length('turn-start:') + 1)
        )
        AND source_turn_id IS NOT ${input.exceptSourceTurnId ?? null}
        AND (${input.expectedSession?.updatedAt ?? null} IS NULL OR EXISTS (
          SELECT 1 FROM projection_thread_sessions AS session
          WHERE session.thread_id = ${input.threadId}
            AND session.updated_at = ${input.expectedSession?.updatedAt ?? null}
            AND session.active_turn_id IS ${input.expectedSession?.activeTurnId ?? null}
        ))
      RETURNING obligation_id AS "obligationId"
    `,
  });

  const cancelRowsByThread = SqlSchema.findAll({
    Request: CancelThreadWorkByThreadInput,
    Result: ReturnedId,
    execute: (input) => sql`
      UPDATE thread_work_obligations
      SET
        state = 'cancelled',
        next_attempt_at = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        blocked_reason = ${input.blockedReason},
        updated_at = ${iso(input.updatedAt)}
      WHERE thread_id = ${input.threadId}
        AND source_turn_id IS NOT ${input.exceptSourceTurnId ?? null}
        AND NOT (
          ${input.mode} = 'user-supersede'
          AND kind = 'active-turn-recovery'
          AND source_turn_id LIKE 'turn-start:held-user-message:%'
        )
        -- Whatever settleUndeliveredQueuedDeliveries just parked or handed back to
        -- pending in this same transaction must survive the sweep that runs
        -- straight after it, or the release is undone the instant it happens.
        -- Deliberately still cancels a queued message that DID start a turn:
        -- that row is the interrupted work itself. completed is left alone
        -- so the unacknowledged-steer rule below keeps its meaning.
        AND NOT (
          ${input.mode} IN ('user-stop', 'turn-interrupt')
          AND kind = 'active-turn-recovery'
          AND source_turn_id LIKE 'turn-start:held-user-message:%'
          AND state NOT IN ('completed', 'cancelled')
          AND NOT EXISTS (
            SELECT 1 FROM projection_turns AS started
            WHERE started.thread_id = thread_work_obligations.thread_id
              AND started.pending_message_id =
                substr(thread_work_obligations.source_turn_id, length('turn-start:') + 1)
          )
        )
        AND (${input.expectedSession?.updatedAt ?? null} IS NULL OR EXISTS (
          SELECT 1 FROM projection_thread_sessions AS session
          WHERE session.thread_id = ${input.threadId}
            AND session.updated_at = ${input.expectedSession?.updatedAt ?? null}
            AND session.active_turn_id IS ${input.expectedSession?.activeTurnId ?? null}
        ))
        AND (
          state NOT IN ('completed', 'cancelled')
          -- Steering uses a completed row to reserve delivery without taking
          -- the running turn's scheduler slot. Until acknowledged it is still
          -- in flight: Stop must prevent a failed send from rearming it.
          OR (
            ${input.mode} IN ('user-stop', 'thread-terminal')
            AND state = 'completed'
            AND kind = 'active-turn-recovery'
            AND blocked_reason = ${ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON}
          )
        )
        AND (
          ${input.mode} = 'thread-terminal'
          OR ${input.mode} = 'user-stop'
          OR NOT (state = 'pending' AND kind = 'active-turn-recovery')
        )
        AND (
          ${input.mode} <> 'user-supersede'
          OR state NOT IN ('claimed', 'executing')
          -- A claimed-but-not-yet-running synthetic resume is work a user
          -- reply must beat: the handler's own CAS to 'executing' fails on the
          -- cancelled row, so the synthetic prompt is never dispatched over
          -- the user's message. Ordinary executing supervisors stay exempt —
          -- cancelling live supervision mid-turn is the 0.1.55 wedge.
          OR (
            kind IN ('agent-continuation', 'startup-resume', 'authentication-resume')
            AND (
              state = 'claimed'
              OR (
                state = 'executing'
                AND blocked_reason IS NOT ${SYNTHETIC_DISPATCH_ADMITTED_REASON}
              )
            )
          )
        )
      RETURNING obligation_id AS "obligationId"
    `,
  });

  const recoverOrphanedClaimRows = SqlSchema.findAll({
    Request: RecoverOrphanedThreadWorkInput,
    Result: ReturnedThreadRef,
    execute: ({ updatedAt, limit }) => sql`
      UPDATE thread_work_obligations
      SET
        state = 'pending',
        next_attempt_at = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        blocked_reason = 'recovered after scheduler restart',
        updated_at = ${iso(updatedAt)}
      WHERE obligation_id IN (
        SELECT obligation_id
        FROM thread_work_obligations
        -- 'sleeping' is orphaned too: the retry fiber that would wake it died
        -- with the previous process, and a sleeping row occupies its thread's
        -- one-active-obligation slot, starving all later work on the thread.
        WHERE state IN ('claimed', 'executing', 'sleeping')
        ORDER BY updated_at ASC, obligation_id ASC
        LIMIT ${Math.max(0, Math.min(256, limit))}
      )
      RETURNING obligation_id AS "obligationId", thread_id AS "threadId"
    `,
  });

  const pruneTerminalRows = SqlSchema.findAll({
    Request: PruneTerminalThreadWorkInput,
    Result: ReturnedId,
    execute: ({ updatedBefore, limit }) => sql`
      DELETE FROM thread_work_obligations
      WHERE obligation_id IN (
        SELECT obligation_id
        FROM thread_work_obligations
        WHERE state IN ('completed', 'cancelled')
          AND updated_at < ${updatedBefore}
          AND NOT (
            state = 'completed'
            AND blocked_reason IS ${ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON}
          )
        ORDER BY updated_at ASC, obligation_id ASC
        LIMIT ${Math.max(0, Math.min(256, limit))}
      )
      RETURNING obligation_id AS "obligationId"
    `,
  });

  // An agent thread's continuation sleeps in short hops for as long as a
  // background task lives, and `sleeping` holds the thread's one active slot
  // (idx_thread_work_obligations_one_active_thread), so a message the person
  // typed meanwhile could never be claimed and only went out when they pressed
  // Stop. Demoting the sleeper back to `pending` hands the slot to the queued
  // delivery, which outranks it in the scheduling order, and the sleeper is
  // claimed again as soon as the message has gone out. Only the agent's own
  // loop yields: provider retries and authentication resumes keep their
  // backoff, because re-running those early is what hammers a failing provider.
  const yieldSleepingWorkRows = SqlSchema.findAll({
    Request: YieldSleepingWorkInput,
    Result: ReturnedThreadRow,
    execute: ({ now }) => sql`
      UPDATE thread_work_obligations
      SET
        state = 'pending',
        next_attempt_at = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        updated_at = ${iso(now)}
      WHERE state = 'sleeping'
        AND kind IN ('agent-continuation', 'startup-resume')
        AND EXISTS (
          SELECT 1
          FROM thread_work_obligations AS queued
          WHERE queued.thread_id = thread_work_obligations.thread_id
            AND queued.obligation_id <> thread_work_obligations.obligation_id
            AND queued.state = 'pending'
            AND queued.kind = 'active-turn-recovery'
            AND queued.source_turn_id LIKE 'turn-start:held-user-message:%'
        )
      RETURNING obligation_id AS "obligationId", thread_id AS "threadId"
    `,
  });

  const mapError = (operation: string) =>
    Effect.mapError(toPersistenceSqlError(`ThreadWorkObligationRepository.${operation}:query`));

  // Every mutation that can change which obligation is a thread's "next work"
  // re-derives the denormalized pending-work columns on projection_threads, so
  // shell snapshots and event-driven shell refetches always read current
  // scheduler state. Lease heartbeats and terminal-row pruning are exempt:
  // neither changes the surfaced obligation.
  //
  // The refresh is then announced, because these transitions are the only shell
  // changes with no domain event behind them — see ThreadPendingWorkSignal. The
  // signal is best-effort by design: it carries no data, so a lost one costs a
  // refetch, never correctness, and it must not fail a scheduler mutation.
  const refreshPendingWork = (threadId: string) =>
    refreshProjectionThreadPendingWork(sql, threadId).pipe(
      Effect.mapError(
        toPersistenceSqlError("ThreadWorkObligationRepository.refreshPendingWork:query"),
      ),
      Effect.tap(() => announcePendingWork(threadId)),
    );

  const announcePendingWork = (threadId: string) =>
    pendingWorkSignal.publish(ThreadId.make(threadId));

  const clearTerminalPendingTurnStart = (obligationId: string) =>
    sql`
      DELETE FROM projection_turns AS pending
      WHERE pending.turn_id IS NULL
        AND pending.state = 'pending'
        AND pending.pending_message_id IS NOT NULL
        AND pending.checkpoint_turn_count IS NULL
        AND EXISTS (
          SELECT 1
          FROM thread_work_obligations AS work
          WHERE work.obligation_id = ${obligationId}
            AND work.thread_id = pending.thread_id
            AND work.state IN ('completed', 'cancelled')
            AND NOT (
              work.state = 'completed'
              AND work.blocked_reason IS ${ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON}
            )
            AND (
              (
                work.kind = 'active-turn-recovery'
                AND work.source_turn_id = 'turn-start:' || pending.pending_message_id
              )
              OR (
                work.kind = 'startup-resume'
                AND pending.pending_message_id =
                  'startup-auto-resume-message:' || work.thread_id || ':' || work.source_turn_id
              )
              OR (
                work.kind = 'agent-continuation'
                AND pending.pending_message_id =
                  'agent-auto-resume-message:' || work.thread_id || ':' || work.source_turn_id
              )
            )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM thread_work_obligations AS live
          WHERE live.thread_id = pending.thread_id
            AND live.state NOT IN ('completed', 'cancelled')
            AND (
              (
                live.kind = 'active-turn-recovery'
                AND live.source_turn_id = 'turn-start:' || pending.pending_message_id
              )
              OR (
                live.kind = 'startup-resume'
                AND pending.pending_message_id =
                  'startup-auto-resume-message:' || live.thread_id || ':' || live.source_turn_id
              )
              OR (
                live.kind = 'agent-continuation'
                AND pending.pending_message_id =
                  'agent-auto-resume-message:' || live.thread_id || ':' || live.source_turn_id
              )
            )
        )
    `;

  return {
    insert: (obligation, options) =>
      (options?.reviveUndeliveredCompleted === true
        ? options.reviveSleeping === true
          ? insertOrReviveUndeliveredSleepingRow
          : insertOrReviveUndeliveredRow
        : options?.reviveSleeping === true
          ? insertOrReviveSleepingRow
          : options?.reviveCancelled === true
            ? insertOrReviveRow
            : insertRow)(obligation).pipe(
        mapError("insert"),
        Effect.map(Option.isSome),
        Effect.tap((inserted) =>
          inserted
            ? refreshPendingWork(obligation.threadId)
            : increment(threadWorkDuplicateConflictsTotal, {
                provider: obligation.providerInstanceId,
                kind: obligation.kind,
              }),
        ),
      ),
    getById: (obligationId) => getByIdRow({ obligationId }).pipe(mapError("getById")),
    getByKey: (key) => getByKeyRow(key).pipe(mapError("getByKey")),
    listSchedulable: (input) => listSchedulableRows(input).pipe(mapError("listSchedulable")),
    listSchedulableProviderIds: (input) =>
      listSchedulableProviderIdRows(input).pipe(
        mapError("listSchedulableProviderIds"),
        Effect.map((rows) => rows.map(({ providerInstanceId }) => providerInstanceId)),
      ),
    listByState: (input) => listRowsByState(input).pipe(mapError("listByState")),
    summarize: () => summarizeRows().pipe(mapError("summarize")),
    summarizeSchedulable: (now) =>
      summarizeSchedulableRows({ now }).pipe(mapError("summarizeSchedulable")),
    claim: (input) =>
      claimRow(input).pipe(
        mapError("claim"),
        Effect.tap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (claimed) => refreshPendingWork(claimed.threadId),
          }),
        ),
      ),
    transition: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const transitioned = yield* transitionRow(input);
            if (Option.isNone(transitioned)) return transitioned;

            // A terminal delivery owner and a visible pending placeholder may
            // not coexist. The sole exception is the short live-steer claim
            // window: provider acceptance has not yet become a durable receipt.
            if (
              (input.state === "completed" || input.state === "cancelled") &&
              !(
                input.state === "completed" &&
                input.blockedReason === ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON
              )
            ) {
              yield* clearTerminalPendingTurnStart(input.obligationId);
            }
            yield* refreshProjectionThreadPendingWork(sql, transitioned.value.threadId);
            return transitioned;
          }),
        )
        .pipe(
          mapError("transition"),
          Effect.tap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (transitioned) => announcePendingWork(transitioned.threadId),
            }),
          ),
          Effect.map(Option.isSome),
        ),
    replaceActive: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const current = yield* getByIdRow({
              obligationId: input.currentObligationId,
            });
            if (
              Option.isNone(current) ||
              current.value.threadId !== input.replacement.threadId ||
              current.value.sourceTurnId !== input.replacement.sourceTurnId ||
              current.value.providerInstanceId !== input.replacement.providerInstanceId ||
              current.value.state !== input.expectedCurrentState ||
              current.value.attempt !== input.expectedCurrentAttempt ||
              input.replacement.state === "completed" ||
              input.replacement.state === "cancelled"
            ) {
              return yield* new ThreadWorkHandoffConflict();
            }

            yield* insertRow({
              ...input.replacement,
              state: "pending",
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
            });

            const currentTransitioned = yield* transitionRow({
              obligationId: input.currentObligationId,
              expectedState: input.expectedCurrentState,
              expectedAttempt: input.expectedCurrentAttempt,
              state: input.currentTerminalState,
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: `replaced by ${input.replacement.kind}`,
              updatedAt: input.updatedAt,
            }).pipe(Effect.map(Option.isSome));
            if (!currentTransitioned) {
              return yield* new ThreadWorkHandoffConflict();
            }
            yield* clearTerminalPendingTurnStart(input.currentObligationId);

            const pendingReplacement = yield* getByKeyRow({
              threadId: input.replacement.threadId,
              sourceTurnId: input.replacement.sourceTurnId,
              kind: input.replacement.kind,
            });
            if (Option.isNone(pendingReplacement)) {
              return yield* new ThreadWorkHandoffConflict();
            }

            if (input.replacement.state !== "pending") {
              const promoted = yield* transitionRow({
                obligationId: pendingReplacement.value.obligationId,
                expectedState: "pending",
                expectedAttempt: pendingReplacement.value.attempt,
                state: input.replacement.state,
                nextAttemptAt: input.replacement.nextAttemptAt,
                claimedAt: input.replacement.claimedAt,
                leaseExpiresAt: input.replacement.leaseExpiresAt,
                blockedReason: input.replacement.blockedReason,
                updatedAt: input.updatedAt,
              }).pipe(Effect.map(Option.isSome));
              if (!promoted) {
                return yield* new ThreadWorkHandoffConflict();
              }
            }

            // The inner statements above are the raw rows, not the wrapped
            // service methods, so refresh once here; a conflict rolls the
            // whole transaction back and leaves the columns untouched.
            yield* refreshProjectionThreadPendingWork(sql, input.replacement.threadId);

            return yield* getByKeyRow({
              threadId: input.replacement.threadId,
              sourceTurnId: input.replacement.sourceTurnId,
              kind: input.replacement.kind,
            });
          }),
        )
        .pipe(
          Effect.catchTag("ThreadWorkHandoffConflict", () =>
            Effect.succeed(Option.none<ThreadWorkObligation>()),
          ),
          mapError("replaceActive"),
          // The handoff refreshes inside its transaction (see above), so the
          // announcement belongs out here, after it commits — and only when it
          // committed: a conflict rolled everything back and changed nothing.
          Effect.tap((replaced) =>
            Option.isSome(replaced) ? announcePendingWork(input.replacement.threadId) : Effect.void,
          ),
        ),
    heartbeatClaim: (input) =>
      heartbeatClaimRow(input).pipe(mapError("heartbeatClaim"), Effect.map(Option.isSome)),
    markExecutingReason: (input) =>
      markExecutingReasonRow(input).pipe(
        mapError("markExecutingReason"),
        Effect.map(Option.isSome),
      ),
    tryAdmitSyntheticDispatch: (input) =>
      tryAdmitSyntheticDispatchRow(input).pipe(
        mapError("tryAdmitSyntheticDispatch"),
        Effect.map(Option.isSome),
      ),
    yieldSleepingWorkToQueuedUserMessages: (now) =>
      yieldSleepingWorkRows({ now }).pipe(
        mapError("yieldSleepingWorkToQueuedUserMessages"),
        Effect.tap((rows) =>
          Effect.forEach(
            Array.from(new Set(rows.map(({ threadId }) => threadId))),
            (threadId) => refreshPendingWork(threadId),
            { concurrency: 1, discard: true },
          ),
        ),
        Effect.map((rows) => rows.length),
      ),
    cancelByThread: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            // A person pressing Stop is ending the agent's turn, not
            // un-typing the messages they have not sent yet. `user-stop` was
            // excluded here, so the whole release path was dead for the only
            // button that actually triggers it — the marker added for exactly
            // this in 0.1.372 protected nothing. Terminal modes (delete,
            // settle) still take everything with them.
            const settled =
              input.mode === "turn-interrupt" || input.mode === "user-stop"
                ? yield* settleUndeliveredQueuedDeliveries(input)
                : [];
            // Under `user-stop` those rows were parked terminal, so they are
            // cancelled work and belong with the sweep's: they are counted as
            // cancelled and their pending turn start is cleared, or a launch
            // already staged for the message fires anyway and Stop is undone.
            // Under `turn-interrupt` the same rows went back to `pending` and
            // are the opposite — live work that must keep its launch.
            const parked = input.mode === "user-stop" ? settled : [];
            const rows = [...(yield* cancelRowsByThread(input)), ...parked];
            if (rows.length === 0 && settled.length === 0) {
              return { cancelled: rows, changed: false };
            }
            yield* Effect.forEach(
              rows,
              ({ obligationId }) => clearTerminalPendingTurnStart(obligationId),
              { concurrency: 1, discard: true },
            );
            yield* refreshProjectionThreadPendingWork(sql, input.threadId);
            return { cancelled: rows, changed: true };
          }),
        )
        .pipe(
          mapError("cancelByThread"),
          Effect.tap(({ changed }) =>
            changed ? announcePendingWork(input.threadId) : Effect.void,
          ),
          Effect.map(({ cancelled }) => cancelled.length),
        ),
    recoverOrphanedClaims: (input) =>
      recoverOrphanedClaimRows(input).pipe(
        mapError("recoverOrphanedClaims"),
        Effect.tap((rows) =>
          Effect.forEach(new Set(rows.map(({ threadId }) => threadId)), refreshPendingWork, {
            discard: true,
          }),
        ),
        Effect.map((rows) => rows.length),
      ),
    pruneTerminal: (input) =>
      pruneTerminalRows(input).pipe(
        mapError("pruneTerminal"),
        Effect.map((rows) => rows.length),
      ),
  } satisfies ThreadWorkObligationRepositoryShape;
});

// The signal is merged in rather than required: every consumer of this
// repository is, by definition, a producer of the transitions nothing else
// reports, so the two belong together and `subscribeShell` reads the same
// instance from the merged output.
export const ThreadWorkObligationRepositoryLive = Layer.effect(
  ThreadWorkObligationRepository,
  make,
).pipe(Layer.provideMerge(ThreadPendingWorkSignalLive));
