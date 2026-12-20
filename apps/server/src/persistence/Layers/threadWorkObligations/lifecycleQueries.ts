import { PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX } from "@t3tools/shared/automaticMessages";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import { confirmedRecoveryChain } from "../../confirmedRecoveryChain.ts";
import {
  ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
  CancelThreadWorkByThreadInput,
  ClaimThreadWorkInput,
  HeartbeatThreadWorkClaimInput,
  MarkExecutingThreadWorkReasonInput,
  MarkProviderCapacityWaitInput,
  PruneTerminalThreadWorkInput,
  ReconcileProviderSwitchInput,
  RecoverOrphanedThreadWorkInput,
  STOPPED_BEFORE_SEND_REASON,
  SYNTHETIC_DISPATCH_ADMITTED_REASON,
  ThreadWorkObligation,
  TransitionThreadWorkInput,
  TryAdmitSyntheticDispatchInput,
  WAITING_FOR_PROVIDER_CAPACITY_REASON,
} from "../../Services/ThreadWorkObligations.ts";
import {
  ReturnedId,
  ReturnedThreadRef,
  ReturnedThreadRow,
  YieldSleepingWorkInput,
  iso,
  isoOrNull,
} from "./shared.ts";

export function makeThreadWorkLifecycleQueries(sql: SqlClient.SqlClient) {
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
                        -- active-turn-recovery keys source_turn_id as
                        -- turn-start:<messageId>, not the provider turn id, so
                        -- resolve the latest bound turn for the source message
                        -- (plus any unbroken reactive or recovery turns after
                        -- it) just as the earlier-turn check below does.
                        -- Without this, any follow-up steered into the running
                        -- turn falsely cancelled its recovery (2026-12-19).
                        OR (
                          work.kind = 'active-turn-recovery'
                          AND EXISTS (
                            SELECT 1
                            FROM projection_turns AS source_turn
                            WHERE source_turn.row_id = (
                              SELECT candidate.row_id
                              FROM projection_turns AS candidate
                              WHERE candidate.thread_id = later.stream_id
                                AND candidate.turn_id IS NOT NULL
                                AND candidate.pending_message_id =
                                  json_extract(source_event.payload_json, '$.messageId')
                              ORDER BY COALESCE(candidate.started_at, candidate.requested_at) DESC,
                                candidate.row_id DESC
                              LIMIT 1
                            )
                            AND (
                              json_extract(absorbed.payload_json, '$.activity.turnId') =
                                source_turn.turn_id
                              OR EXISTS (
                                SELECT 1
                                FROM projection_turns AS lineage_turn
                                WHERE lineage_turn.thread_id = source_turn.thread_id
                                  AND lineage_turn.turn_id =
                                    json_extract(absorbed.payload_json, '$.activity.turnId')
                                  AND lineage_turn.row_id > source_turn.row_id
                                  AND (
                                    lineage_turn.pending_message_id IS NULL
                                    OR lineage_turn.pending_message_id =
                                      'active-turn-recovery-delivery:' || work.thread_id || ':' ||
                                      json_extract(source_event.payload_json, '$.messageId')
                                  )
                                  AND NOT EXISTS (
                                    SELECT 1
                                    FROM projection_turns AS intervening
                                    WHERE intervening.thread_id = source_turn.thread_id
                                      AND intervening.turn_id IS NOT NULL
                                      AND intervening.pending_message_id IS NOT NULL
                                      AND intervening.pending_message_id <>
                                        'active-turn-recovery-delivery:' || work.thread_id || ':' ||
                                        json_extract(source_event.payload_json, '$.messageId')
                                      AND intervening.row_id > source_turn.row_id
                                      AND intervening.row_id <= lineage_turn.row_id
                                  )
                              )
                            )
                          )
                        )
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
                  -- Out-of-order deliveries already consumed by a distinct
                  -- earlier turn before this turn's anchor started (e.g. a
                  -- steer into an earlier turn or a promoted Move-to-front
                  -- turn) must not reject native synthetic dispatch.
                  AND NOT EXISTS (
                    SELECT 1
                    FROM projection_turns AS earlier_turn
                    WHERE earlier_turn.thread_id = later.stream_id
                      AND earlier_turn.turn_id IS NOT NULL
                      AND (
                        earlier_turn.pending_message_id IS NULL
                        OR earlier_turn.pending_message_id <>
                          json_extract(source_event.payload_json, '$.messageId')
                        OR ${confirmedRecoveryChain(sql, sql`CASE WHEN work.kind <> 'active-turn-recovery' THEN work.source_turn_id END`)}
                      )
                      AND (
                        (
                          work.kind = 'active-turn-recovery'
                          AND earlier_turn.row_id < (
                            SELECT candidate.row_id
                            FROM projection_turns AS candidate
                            WHERE candidate.thread_id = later.stream_id
                              AND candidate.turn_id IS NOT NULL
                              AND candidate.pending_message_id =
                                json_extract(source_event.payload_json, '$.messageId')
                            ORDER BY COALESCE(candidate.started_at, candidate.requested_at) DESC,
                              candidate.row_id DESC
                            LIMIT 1
                          )
                        )
                        OR (
                          work.kind <> 'active-turn-recovery'
                          AND EXISTS (
                            SELECT 1
                            FROM projection_turns AS target_turn
                            INNER JOIN projection_turns AS prior_source_turn
                              ON prior_source_turn.row_id = (
                                SELECT candidate.row_id
                                FROM projection_turns AS candidate
                                WHERE candidate.thread_id = target_turn.thread_id
                                  AND candidate.turn_id IS NOT NULL
                                  AND candidate.pending_message_id =
                                    json_extract(source_event.payload_json, '$.messageId')
                                  AND candidate.row_id <= target_turn.row_id
                                ORDER BY candidate.row_id DESC
                                LIMIT 1
                              )
                            WHERE target_turn.thread_id = later.stream_id
                              AND target_turn.turn_id = work.source_turn_id
                              AND earlier_turn.row_id < prior_source_turn.row_id
                              AND NOT EXISTS (
                                SELECT 1
                                FROM projection_turns AS intervening
                                WHERE intervening.thread_id = target_turn.thread_id
                                  AND intervening.turn_id IS NOT NULL
                                  AND intervening.pending_message_id IS NOT NULL
                                  AND intervening.row_id > prior_source_turn.row_id
                                  AND intervening.row_id <= target_turn.row_id
                              )
                          )
                        )
                      )
                      AND (
                        earlier_turn.pending_message_id =
                          json_extract(later.payload_json, '$.messageId')
                        OR EXISTS (
                          SELECT 1
                          FROM orchestration_events AS earlier_absorbed
                            INDEXED BY idx_orch_events_message_delivery
                          WHERE earlier_absorbed.aggregate_kind = 'thread'
                            AND earlier_absorbed.stream_id = later.stream_id
                            AND earlier_absorbed.event_type = 'thread.activity-appended'
                            AND json_extract(earlier_absorbed.payload_json, '$.activity.kind') =
                              'message.delivered'
                            AND json_extract(
                              earlier_absorbed.payload_json,
                              '$.activity.payload.messageId'
                            ) = json_extract(later.payload_json, '$.messageId')
                            AND json_extract(earlier_absorbed.payload_json, '$.activity.turnId') =
                              earlier_turn.turn_id
                        )
                        OR EXISTS (
                          SELECT 1
                          FROM projection_thread_activities AS earlier_absorbed_act
                          WHERE earlier_absorbed_act.turn_id = earlier_turn.turn_id
                            AND earlier_absorbed_act.kind = 'message.delivered'
                            AND earlier_absorbed_act.thread_id = later.stream_id
                            AND json_extract(earlier_absorbed_act.payload_json, '$.messageId') =
                              json_extract(later.payload_json, '$.messageId')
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

  const markProviderCapacityWaitRow = SqlSchema.findOneOption({
    Request: MarkProviderCapacityWaitInput,
    Result: ReturnedThreadRef,
    execute: (input) => sql`
      UPDATE thread_work_obligations
      SET blocked_reason = ${input.waiting ? WAITING_FOR_PROVIDER_CAPACITY_REASON : null}
      WHERE obligation_id = ${input.obligationId}
        AND state = 'pending'
        AND attempt = ${input.expectedAttempt}
        AND blocked_reason IS ${input.waiting ? null : WAITING_FOR_PROVIDER_CAPACITY_REASON}
      RETURNING obligation_id AS "obligationId", thread_id AS "threadId"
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
          OR NOT (
            state = 'pending'
            AND kind = 'active-turn-recovery'
            AND NOT (
              ${input.mode} = 'user-supersede'
              AND source_turn_id LIKE 'turn-start:response-request-nudge:%'
            )
          )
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

  const cancelStaleProviderObligations = SqlSchema.findAll({
    Request: ReconcileProviderSwitchInput,
    Result: ReturnedId,
    execute: (input) => sql`
      UPDATE thread_work_obligations
      SET
        state = 'cancelled',
        next_attempt_at = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        blocked_reason = 'provider switched before dispatch',
        updated_at = ${iso(input.updatedAt)}
      WHERE thread_id = ${input.threadId}
        AND provider_instance_id <> ${input.nextProviderInstanceId}
        AND state IN ('pending', 'sleeping', 'blocked-authentication')
        AND (
          kind = 'provider-retry'
          OR (
            kind = 'active-turn-recovery'
            AND (
              source_turn_id LIKE 'turn-start:response-request-nudge:%'
              OR source_turn_id LIKE 'turn-start:browser-tab-cleanup:%'
              OR source_turn_id LIKE ${`turn-start:${PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX}%`}
            )
          )
        )
      RETURNING obligation_id AS "obligationId"
    `,
  });

  const retargetQueuedUserDeliveries = SqlSchema.findAll({
    Request: ReconcileProviderSwitchInput,
    Result: ReturnedId,
    execute: (input) => sql`
      UPDATE thread_work_obligations
      SET
        provider_instance_id = ${input.nextProviderInstanceId},
        state = 'pending',
        next_attempt_at = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        blocked_reason = NULL,
        updated_at = ${iso(input.updatedAt)}
      WHERE thread_id = ${input.threadId}
        AND provider_instance_id <> ${input.nextProviderInstanceId}
        AND state IN ('pending', 'sleeping', 'blocked-authentication')
        AND (
          kind IN ('agent-continuation', 'startup-resume')
          OR (
            kind = 'active-turn-recovery'
            AND source_turn_id NOT LIKE 'turn-start:response-request-nudge:%'
            AND source_turn_id NOT LIKE 'turn-start:browser-tab-cleanup:%'
            AND source_turn_id NOT LIKE ${`turn-start:${PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX}%`}
          )
        )
      RETURNING obligation_id AS "obligationId"
    `,
  });

  return {
    claimRow,
    transitionRow,
    heartbeatClaimRow,
    tryAdmitSyntheticDispatchRow,
    markExecutingReasonRow,
    markProviderCapacityWaitRow,
    settleUndeliveredQueuedDeliveries,
    cancelRowsByThread,
    cancelStaleProviderObligations,
    retargetQueuedUserDeliveries,
    recoverOrphanedClaimRows,
    pruneTerminalRows,
    yieldSleepingWorkRows,
    clearTerminalPendingTurnStart,
  };
}
