import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { isProviderAuthenticationFailure } from "@t3tools/shared/agentMode";

import { toPersistenceSqlError } from "../../../persistence/Errors.ts";
import {
  ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
  ACTIVE_TURN_STEER_DELIVERY_UNKNOWN_REASON,
} from "../../../persistence/Services/ThreadWorkObligations.ts";
import { interruptAppliesToTurns, personStoppedTurn } from "../../turnInterrupts.ts";
import { makeBootRecoveryBackfill } from "./bootRecoveryBackfill.ts";
import { type ProjectionPipelineContext } from "./pipelineContext.ts";

export function makeBootRecovery(ctx: ProjectionPipelineContext) {
  const { sql, refreshPendingWorkSummary } = ctx;
  const { backfillCurrentThreadWork } = makeBootRecoveryBackfill(ctx);

  /**
   * Settle work the previous process was in the middle of when it died.
   *
   * This runs inside `bootstrap`, which the engine awaits once before it
   * starts its command worker — so no provider session or turn can be live
   * here, and anything still marked in-flight is by definition orphaned.
   *
   * A graceful quit projects `thread.session-set(stopped)`, which settles the
   * running turn to "incomplete" on the way down. A hard kill (crash, deploy,
   * SIGKILL) projects nothing, so the turn stays "running" forever: the UI
   * counts "Working for ..." indefinitely, and — because the recovery scan
   * below only considers turns in ('completed','incomplete','error') — no
   * resume obligation is ever enqueued. Observed 2026-08-05: a turn sat
   * "running" for 95 minutes after a restart and only settled when the user
   * sent a new message.
   *
   * Assistant messages are reconciled too: a stream interrupted mid-flight
   * stays `is_streaming = 1`, and the recovery scan inner-joins on
   * `is_streaming = 0`, so an orphaned stream would hide its turn from
   * recovery just as effectively.
   */
  const reconcileOrphanedInFlightWork = Effect.gen(function* () {
    const fallbackNow = DateTime.formatIso(yield* DateTime.now);
    const settledAt = yield* sql<{
      readonly now: string;
    }>`SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS "now"`.pipe(
      Effect.map((rows) => rows[0]?.now ?? fallbackNow),
    );

    yield* sql`
      UPDATE projection_thread_messages
      SET is_streaming = 0
      WHERE is_streaming = 1
    `;
    yield* sql`
      UPDATE projection_turns
      SET state = 'incomplete',
          completed_at = COALESCE(completed_at, ${settledAt})
      WHERE state = 'running'
    `;
    yield* sql`
      UPDATE projection_thread_sessions
      SET status = 'stopped',
          active_turn_id = NULL,
          updated_at = ${settledAt}
      WHERE status IN ('running', 'starting')
    `;

    // A session left in `error` belongs to the process that just died. The
    // continuation gate treats `error` as terminal so a genuinely failing
    // provider is never hammered — but after a restart there is no live CLI
    // left to fail: resuming spawns a fresh one, exactly as it does for a
    // `stopped` session. Leaving the row `error` meant any turn our own
    // shutdown killed ("Claude runtime stream failed") could never
    // auto-resume. Observed 2026-08-15 across four in-place updates: the
    // continuation was enqueued as the turn settled and then cancelled about
    // a second after boot with "source turn is no longer continuable",
    // stranding the thread until the user typed.
    //
    // Authentication failures keep their `error` status. Those are not stale
    // — they need the user to log in — and the recovery scan below routes
    // them to a blocked-authentication obligation instead of a resume.
    const staleErroredSessions = yield* sql<{
      readonly threadId: string;
      readonly lastError: string | null;
      readonly failureKind: string | null;
      readonly updatedAt: string;
    }>`
      SELECT
        thread_id AS "threadId",
        last_error AS "lastError",
        failure_kind AS "failureKind",
        updated_at AS "updatedAt"
      FROM projection_thread_sessions
      WHERE status = 'error'
    `;
    for (const session of staleErroredSessions) {
      if (isProviderAuthenticationFailure(session.lastError ?? "")) continue;
      if (session.failureKind === "local-control-timeout") {
        // A fresh provider process already failed to start. Leaving its
        // claimed/executing owner alive lets the expired lease replay that
        // same terminal attempt on the next boot, even though the session
        // marker correctly prevents a new owner from being minted.
        yield* sql`
          UPDATE thread_work_obligations
          SET state = 'cancelled',
              next_attempt_at = NULL,
              claimed_at = NULL,
              lease_expires_at = NULL,
              blocked_reason = ${session.lastError ?? "provider startup timed out"},
              updated_at = ${settledAt}
          WHERE thread_id = ${session.threadId}
            AND state IN ('executing', 'sleeping')
            AND attempt > 0
            AND created_at <= ${session.updatedAt}
        `;
        yield* refreshPendingWorkSummary(ThreadId.make(session.threadId));
        continue;
      }
      // `last_error` is deliberately preserved: it still explains what went
      // wrong, and the recovery scan reads it to classify the thread.
      yield* sql`
        UPDATE projection_thread_sessions
        SET status = 'stopped',
            active_turn_id = NULL,
            updated_at = ${settledAt}
        WHERE thread_id = ${session.threadId}
      `;
    }

    // Inactive threads cannot own runnable work. Older builds could leave a
    // nonterminal owner behind when delete/archive/settle raced shutdown;
    // cancel it before queue reconstruction so it cannot preserve or replay
    // a stale visible placeholder on this boot.
    const retiredInactiveOwners = yield* sql<{ readonly threadId: string }>`
      UPDATE thread_work_obligations AS work
      SET state = 'cancelled',
          next_attempt_at = NULL,
          claimed_at = NULL,
          lease_expires_at = NULL,
          blocked_reason = 'thread is inactive after restart',
          updated_at = ${settledAt}
      WHERE work.state NOT IN ('completed', 'cancelled')
        AND EXISTS (
          SELECT 1
          FROM projection_threads AS thread
          WHERE thread.thread_id = work.thread_id
            AND (
              thread.deleted_at IS NOT NULL
              OR thread.archived_at IS NOT NULL
              OR COALESCE(thread.settled_override, '') = 'settled'
            )
        )
      RETURNING thread_id AS "threadId"
    `;

    // A mid-turn message is projected as a pending turn before the provider
    // reactor knows whether it can steer the live turn. On acceptance the
    // provider emits `message.delivered` for the exact immutable message id;
    // Claude intentionally omits a host turn id, so the receipt itself is the
    // cross-provider durable truth.
    //
    // Repair both sides before the generic pending-work backfill runs:
    //   1. a durable exact receipt proves delivery, so retire only that
    //      message's placeholder and never replay it;
    //   2. a pre-claimed row carrying an unconfirmed/unknown marker but no
    //      receipt never crossed the provider's durable acceptance boundary.
    //      Re-arm it so the parked path can deliver it after restart;
    //   3. 0.1.236 briefly misclassified a later startup-resume prompt as
    //      real user intent and cancelled the recovered message. Re-arm that
    //      exact false cancellation only when no genuinely later user turn
    //      exists. Real supersession remains terminal.
    const completedDeliveredSteerOwners = yield* sql<{ readonly threadId: string }>`
      UPDATE thread_work_obligations AS work
      SET state = 'completed',
          next_attempt_at = NULL,
          claimed_at = NULL,
          lease_expires_at = NULL,
          blocked_reason = NULL,
          updated_at = ${settledAt}
      WHERE work.kind = 'active-turn-recovery'
        AND work.state != 'cancelled'
        AND (
          work.state != 'completed'
          OR work.blocked_reason IN (
            ${ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON},
            ${ACTIVE_TURN_STEER_DELIVERY_UNKNOWN_REASON}
          )
        )
        AND EXISTS (
          SELECT 1
          FROM orchestration_events AS delivered
          WHERE delivered.aggregate_kind = 'thread'
            AND delivered.stream_id = work.thread_id
            AND delivered.event_type = 'thread.activity-appended'
            AND json_extract(delivered.payload_json, '$.activity.kind') = 'message.delivered'
            AND json_extract(delivered.payload_json, '$.activity.payload.messageId') =
              substr(work.source_turn_id, length('turn-start:') + 1)
            AND delivered.sequence >= COALESCE(
              (
                SELECT start.sequence
                FROM orchestration_events AS start
                WHERE start.aggregate_kind = 'thread'
                  AND start.stream_id = work.thread_id
                  AND start.event_type = 'thread.turn-start-requested'
                  AND json_extract(start.payload_json, '$.messageId') =
                    substr(work.source_turn_id, length('turn-start:') + 1)
                ORDER BY start.sequence DESC
                LIMIT 1
              ),
              0
            )
        )
      RETURNING thread_id AS "threadId"
    `;
    const recoveredUnconfirmedSteerOwners = yield* sql<{ readonly threadId: string }>`
      UPDATE thread_work_obligations AS work
      SET state = 'pending',
          next_attempt_at = NULL,
          claimed_at = NULL,
          lease_expires_at = NULL,
          blocked_reason = NULL,
          updated_at = ${settledAt}
      WHERE work.kind = 'active-turn-recovery'
        AND (
          (
            work.state = 'completed'
            AND work.blocked_reason IN (
              ${ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON},
              ${ACTIVE_TURN_STEER_DELIVERY_UNKNOWN_REASON}
            )
          )
          OR (
            work.state = 'cancelled'
            AND work.blocked_reason = 'turn-start was superseded'
            AND NOT EXISTS (
              SELECT 1
              FROM orchestration_events AS later
              INNER JOIN projection_thread_messages AS later_message
                ON later_message.message_id = json_extract(later.payload_json, '$.messageId')
                AND later_message.thread_id = work.thread_id
                AND later_message.role = 'user'
                AND COALESCE(later_message.input_origin, '') != 'agent-loop'
                AND later_message.message_id NOT LIKE 'startup-auto-resume-message:%'
              WHERE later.aggregate_kind = 'thread'
                AND later.stream_id = work.thread_id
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
                AND later.sequence > COALESCE(
                  (
                    SELECT start.sequence
                    FROM orchestration_events AS start
                    WHERE start.aggregate_kind = 'thread'
                      AND start.stream_id = work.thread_id
                      AND start.event_type = 'thread.turn-start-requested'
                      AND json_extract(start.payload_json, '$.messageId') =
                        substr(work.source_turn_id, length('turn-start:') + 1)
                    ORDER BY start.sequence DESC
                    LIMIT 1
                  ),
                  0
                )
            )
          )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM orchestration_events AS delivered
          WHERE delivered.aggregate_kind = 'thread'
            AND delivered.stream_id = work.thread_id
            AND delivered.event_type = 'thread.activity-appended'
            AND json_extract(delivered.payload_json, '$.activity.kind') = 'message.delivered'
            AND json_extract(delivered.payload_json, '$.activity.payload.messageId') =
              substr(work.source_turn_id, length('turn-start:') + 1)
            AND delivered.sequence >= COALESCE(
              (
                SELECT start.sequence
                FROM orchestration_events AS start
                WHERE start.aggregate_kind = 'thread'
                  AND start.stream_id = work.thread_id
                  AND start.event_type = 'thread.turn-start-requested'
                  AND json_extract(start.payload_json, '$.messageId') =
                    substr(work.source_turn_id, length('turn-start:') + 1)
                ORDER BY start.sequence DESC
                LIMIT 1
              ),
              0
            )
        )
      RETURNING thread_id AS "threadId"
    `;
    // Heal placeholders left by older builds whose owner already reached a
    // durable terminal verdict. Map every owner kind to its exact synthetic
    // or user message and never disturb a sibling queued message.
    const retiredTerminalOwnerPlaceholders = yield* sql<{ readonly threadId: string }>`
      DELETE FROM projection_turns AS pending
      WHERE pending.turn_id IS NULL
        AND pending.state = 'pending'
        AND pending.pending_message_id IS NOT NULL
        AND pending.checkpoint_turn_count IS NULL
        AND EXISTS (
          SELECT 1
          FROM thread_work_obligations AS work
          WHERE work.thread_id = pending.thread_id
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
      RETURNING thread_id AS "threadId"
    `;

    // Older single-slot projection builds could drop B's visible row when C
    // was queued even though B's durable owner survived. Reconstruct only
    // nonterminal user-delivery owners from their latest exact start event;
    // receipt-backed and already-adopted messages are never replayed.
    const reconstructedPendingStarts = yield* sql<{ readonly threadId: string }>`
      INSERT INTO projection_turns (
        thread_id,
        turn_id,
        pending_message_id,
        source_proposed_plan_thread_id,
        source_proposed_plan_id,
        assistant_message_id,
        state,
        requested_at,
        started_at,
        completed_at,
        checkpoint_turn_count,
        checkpoint_ref,
        checkpoint_status,
        checkpoint_files_json
      )
      SELECT
        work.thread_id,
        NULL,
        substr(work.source_turn_id, length('turn-start:') + 1),
        json_extract(start.payload_json, '$.sourceProposedPlan.threadId'),
        json_extract(start.payload_json, '$.sourceProposedPlan.planId'),
        NULL,
        'pending',
        COALESCE(json_extract(start.payload_json, '$.createdAt'), start.occurred_at),
        NULL,
        NULL,
        NULL,
        NULL,
        NULL,
        '[]'
      FROM thread_work_obligations AS work
      INNER JOIN orchestration_events AS start
        ON start.sequence = (
          SELECT MAX(candidate.sequence)
          FROM orchestration_events AS candidate
          WHERE candidate.aggregate_kind = 'thread'
            AND candidate.stream_id = work.thread_id
            AND candidate.event_type = 'thread.turn-start-requested'
            AND json_extract(candidate.payload_json, '$.messageId') =
              substr(work.source_turn_id, length('turn-start:') + 1)
        )
      INNER JOIN projection_threads AS thread
        ON thread.thread_id = work.thread_id
      INNER JOIN projection_thread_messages AS message
        ON message.thread_id = work.thread_id
        AND message.message_id = substr(work.source_turn_id, length('turn-start:') + 1)
        AND message.role = 'user'
      WHERE work.kind = 'active-turn-recovery'
        AND work.state NOT IN ('completed', 'cancelled')
        AND thread.deleted_at IS NULL
        AND thread.archived_at IS NULL
        AND COALESCE(thread.settled_override, '') != 'settled'
        AND NOT EXISTS (
          SELECT 1
          FROM projection_turns AS existing
          WHERE existing.thread_id = work.thread_id
            AND existing.pending_message_id =
              substr(work.source_turn_id, length('turn-start:') + 1)
        )
      RETURNING thread_id AS "threadId"
    `;
    yield* Effect.forEach(
      new Set(
        [
          ...completedDeliveredSteerOwners,
          ...recoveredUnconfirmedSteerOwners,
          ...retiredTerminalOwnerPlaceholders,
          ...reconstructedPendingStarts,
          ...retiredInactiveOwners,
        ].map((row) => row.threadId),
      ),
      (threadId) => refreshPendingWorkSummary(ThreadId.make(threadId)),
      { concurrency: 1, discard: true },
    );

    // A synthetic resume turn can reach a durable terminal projection while
    // the supervisor that launched it is being torn down. If the process
    // exits in that window, projector events are already caught up at the
    // next boot, so the exact startup/continuation owner would otherwise be
    // recovered and run again. Treat the completed turn plus finalized
    // assistant output as the missing supervisor receipt. Matching the
    // synthetic message id to the owner's exact source turn prevents a
    // different completed turn from retiring live work.
    const retiredResumeOwners = yield* sql<{ readonly threadId: string }>`
      UPDATE thread_work_obligations
      SET state = 'completed',
          next_attempt_at = NULL,
          claimed_at = NULL,
          lease_expires_at = NULL,
          blocked_reason = NULL,
          updated_at = ${settledAt}
      WHERE kind IN ('startup-resume', 'agent-continuation')
        AND state NOT IN ('completed', 'cancelled')
        AND EXISTS (
          SELECT 1
          FROM projection_turns AS resumed
          WHERE resumed.thread_id = thread_work_obligations.thread_id
            AND resumed.state = 'completed'
            AND resumed.pending_message_id =
              CASE thread_work_obligations.kind
                WHEN 'startup-resume'
                  THEN 'startup-auto-resume-message:'
                ELSE 'agent-auto-resume-message:'
              END
              || thread_work_obligations.thread_id
              || ':'
              || thread_work_obligations.source_turn_id
            AND (
              EXISTS (
                SELECT 1
                FROM projection_thread_messages AS output
                WHERE output.thread_id = resumed.thread_id
                  AND output.turn_id = resumed.turn_id
                  AND output.role = 'assistant'
                  AND output.is_streaming = 0
                  AND (
                    length(
                      trim(
                        output.text,
                        ' ' || char(9) || char(10) || char(11) || char(12) || char(13)
                      )
                    ) > 0
                    OR COALESCE(json_array_length(output.attachments_json), 0) > 0
                  )
              )
              OR EXISTS (
                SELECT 1
                FROM projection_thread_activities AS output_activity
                WHERE output_activity.thread_id = resumed.thread_id
                  AND output_activity.turn_id = resumed.turn_id
                  AND (
                    output_activity.kind LIKE 'tool.%'
                    OR output_activity.kind LIKE 'task.%'
                    OR output_activity.kind LIKE 'reasoning.%'
                    OR output_activity.kind LIKE 'turn.plan.%'
                    OR output_activity.kind LIKE 'approval.%'
                    OR output_activity.kind LIKE 'user-input.%'
                  )
              )
            )
        )
      RETURNING thread_id AS "threadId"
    `;
    // By this point every valid queued row has one exact nonterminal owner.
    // Retire legacy rows whose owner was completed/cancelled (including the
    // resume owners settled immediately above), pruned, or never existed.
    // New writes create the row and owner in one projector transaction, so a
    // missing owner is ambiguous historical state and must not be replayed.
    const retiredOrphanPendingStarts = yield* sql<{ readonly threadId: string }>`
      DELETE FROM projection_turns AS pending
      WHERE pending.turn_id IS NULL
        AND pending.state = 'pending'
        AND pending.pending_message_id IS NOT NULL
        AND pending.checkpoint_turn_count IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM thread_work_obligations AS work
          WHERE work.thread_id = pending.thread_id
            AND work.state NOT IN ('completed', 'cancelled')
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
      RETURNING thread_id AS "threadId"
    `;
    yield* Effect.forEach(
      new Set([...retiredResumeOwners, ...retiredOrphanPendingStarts].map((row) => row.threadId)),
      (threadId) => refreshPendingWorkSummary(ThreadId.make(threadId)),
      { concurrency: 1, discard: true },
    );

    // Cancelled and completed obligations are durable terminal verdicts.
    // Transient work remains sleeping or carries an expiring claim, and the
    // scheduler recovers those states explicitly. Reviving terminal rows at
    // boot made AGENT_STOP, Stop, supersession, and successful completion all
    // capable of silently dispatching the same resume prompt again.

    // A quit takes the provider down first, and most providers then report the
    // turn as interrupted, which reads as a Stop and is never resumed. For a
    // Vibe builder, advisor or reviewer the item says otherwise: the scheduler
    // moves an item on within seconds of its chat stopping, so one that still
    // owns the chat was cut short by the quit. Give its turn the state a crash
    // leaves. A recorded Stop, and a turn the silence watchdog ended, keep
    // theirs. An ordinary chat has no such owner and is left alone.
    const cutShortVibeTurns = yield* sql<{ readonly threadId: string }>`
      UPDATE projection_turns AS turn
      SET state = 'incomplete'
      WHERE turn.state = 'interrupted'
        AND turn.turn_id IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM projection_threads AS thread
          WHERE thread.thread_id = turn.thread_id
            AND thread.latest_turn_id = turn.turn_id
            AND thread.deleted_at IS NULL
            AND thread.archived_at IS NULL
            AND COALESCE(thread.settled_override, '') != 'settled'
        )
        AND turn.thread_id IN (
          SELECT owner.thread_id FROM (
            SELECT
              COALESCE(item.advisor_thread_id, item.worker_thread_id) AS thread_id,
              CASE WHEN item.advisor_thread_id IS NULL
                THEN item.prompt_dispatched_at
                ELSE item.advisor_prompt_dispatched_at
              END AS prompted_at,
              item.submitted_at AS finished_at
            FROM vibe_items AS item
            WHERE item.status = 'working'
            UNION ALL
            SELECT review.reviewer_thread_id, review.prompt_dispatched_at, review.graded_at
            FROM vibe_items AS item
            INNER JOIN vibe_reviews AS review
              ON review.review_id = item.active_review_id
              AND review.item_id = item.item_id
              AND review.status = 'running'
            WHERE item.status = 'reviewing'
          ) AS owner
          -- An older turn belongs to work that was already retried, and a role
          -- that handed in or graded has nothing left to resume.
          WHERE turn.completed_at >= owner.prompted_at
            AND (owner.finished_at IS NULL OR owner.finished_at < owner.prompted_at)
        )
        AND NOT ${personStoppedTurn(sql, "turn")}
        AND NOT EXISTS (
          SELECT 1
          FROM projection_thread_activities AS silence
          WHERE silence.thread_id = turn.thread_id
            AND silence.turn_id = turn.turn_id
            AND silence.kind = 'provider.silence.restart'
        )
      RETURNING thread_id AS "threadId"
    `;
    for (const { threadId } of cutShortVibeTurns) {
      yield* sql`
        UPDATE projection_thread_sessions
        SET status = 'stopped', active_turn_id = NULL, updated_at = ${settledAt}
        WHERE thread_id = ${threadId} AND status = 'interrupted'
      `;
    }

    // The recovery scan already ran inside `bootstrap`, before these rows
    // settled, so it could not see them. Re-run it now that they have.
    // Obligation inserts are ON CONFLICT DO NOTHING, so this is idempotent.
    yield* backfillCurrentThreadWork;
    // Older handoffs could accept the replacement message, lose its turn to
    // an outgoing session exit, then cancel its owner. A receipt proves
    // delivery, not whether that unseen turn finished. Preserve that boundary:
    // surface a durable Resume error instead of silently replaying the message.
    const lostHandoffs = yield* sql<{
      readonly threadId: string;
      readonly providerName: string;
      readonly providerInstanceId: string;
    }>`
      SELECT DISTINCT work.thread_id AS "threadId", runtime.provider_name AS "providerName", runtime.provider_instance_id AS "providerInstanceId"
      FROM thread_work_obligations AS work
      CROSS JOIN projection_threads AS thread ON thread.thread_id = work.thread_id
      CROSS JOIN provider_session_runtime AS runtime ON runtime.thread_id = work.thread_id
      CROSS JOIN projection_thread_activities AS receipt
        ON receipt.thread_id = work.thread_id AND receipt.kind = 'message.delivered'
        AND json_extract(receipt.payload_json, '$.messageId') =
          substr(work.source_turn_id, length('turn-start:') + 1)
      CROSS JOIN orchestration_events AS start INDEXED BY idx_orch_events_turn_start_message
        ON start.aggregate_kind = 'thread' AND start.stream_id = work.thread_id
        AND start.event_type = 'thread.turn-start-requested'
        AND json_extract(start.payload_json, '$.messageId') =
          substr(work.source_turn_id, length('turn-start:') + 1)
      WHERE work.kind = 'active-turn-recovery' AND work.state = 'cancelled'
        AND work.blocked_reason = 'provider session stopped'
        AND thread.deleted_at IS NULL AND thread.archived_at IS NULL
        AND COALESCE(thread.settled_override, '') != 'settled'
        AND runtime.provider_instance_id = json_extract(thread.model_selection_json, '$.instanceId')
        AND runtime.provider_instance_id = work.provider_instance_id
        AND receipt.turn_id IS NOT NULL AND receipt.created_at >= start.occurred_at
        AND (runtime.status = 'running' OR
          (runtime.status = 'stopped' AND json_extract(runtime.runtime_payload_json, '$.lastRuntimeEvent') = 'provider.stopAll'))
        AND NOT EXISTS (SELECT 1 FROM projection_turns AS turn
          WHERE turn.thread_id = work.thread_id AND turn.turn_id = receipt.turn_id)
        AND NOT EXISTS (SELECT 1 FROM thread_work_obligations AS active
          WHERE active.thread_id = work.thread_id AND active.state NOT IN ('completed', 'cancelled'))
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_events AS later
          WHERE later.aggregate_kind = 'thread' AND later.stream_id = work.thread_id
            AND later.sequence > start.sequence
            AND later.event_type IN ('thread.session-stop-requested', 'thread.turn-interrupt-requested', 'thread.turn-start-requested')
            AND (later.event_type <> 'thread.turn-interrupt-requested'
              OR ${interruptAppliesToTurns(sql, "later", sql`receipt.turn_id`)})
        )
    `;
    for (const lost of lostHandoffs) {
      yield* sql`
        UPDATE projection_thread_sessions
        SET status = 'error', active_turn_id = NULL,
          provider_name = ${lost.providerName}, provider_instance_id = ${lost.providerInstanceId},
          last_error = 'The provider received your message, but its turn state was lost during a provider switch. Your message has been preserved. Use Resume to continue.',
          failure_kind = NULL, updated_at = ${settledAt}
        WHERE thread_id = ${lost.threadId}
      `;
    }
  }).pipe(
    Effect.catchTag("SqlError", (sqlError) =>
      Effect.fail(
        toPersistenceSqlError("ProjectionPipeline.reconcileOrphanedInFlightWork:query")(sqlError),
      ),
    ),
  );

  return {
    backfillCurrentThreadWork,
    reconcileOrphanedInFlightWork,
  };
}
