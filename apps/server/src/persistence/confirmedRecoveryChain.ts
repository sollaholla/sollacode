import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { Fragment } from "effect/unstable/sql/Statement";

/**
 * A follow-up delivered to earlier_turn remains consumed when the provider
 * resumes that same message. Reusing a message id alone is not proof. Require
 * the exact recovery delivery on every bound attempt through the target.
 * A null target means the latest attempt, as in the turn-start lookup.
 */
export function confirmedRecoveryChain(sql: SqlClient.SqlClient, targetTurnId: Fragment) {
  return sql`(
    SELECT COUNT(*) > 0 AND MIN(CASE
      WHEN attempt.pending_message_id = earlier_turn.pending_message_id
        AND EXISTS (
          SELECT 1 FROM projection_thread_activities AS receipt
          WHERE receipt.thread_id = attempt.thread_id
            AND receipt.turn_id = attempt.turn_id
            AND receipt.kind = 'message.delivered'
            AND json_extract(receipt.payload_json, '$.messageId') =
              'active-turn-recovery-delivery:' || attempt.thread_id || ':' || attempt.pending_message_id
        )
      THEN 1 ELSE 0 END)
    FROM projection_turns AS attempt
    WHERE attempt.thread_id = earlier_turn.thread_id
      AND attempt.turn_id IS NOT NULL
      AND attempt.pending_message_id IS NOT NULL
      AND attempt.row_id > earlier_turn.row_id
      AND attempt.row_id <= CASE WHEN ${targetTurnId} IS NULL THEN (
        SELECT latest.row_id FROM projection_turns AS latest
        WHERE latest.thread_id = earlier_turn.thread_id
          AND latest.pending_message_id = earlier_turn.pending_message_id
          AND latest.turn_id IS NOT NULL
        ORDER BY COALESCE(latest.started_at, latest.requested_at) DESC, latest.row_id DESC
        LIMIT 1
      ) ELSE (
        SELECT target.row_id FROM projection_turns AS target
        WHERE target.thread_id = earlier_turn.thread_id AND target.turn_id = ${targetTurnId}
      ) END
  )`;
}
