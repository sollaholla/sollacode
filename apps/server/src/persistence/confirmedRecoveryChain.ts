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

/**
 * Checks whether `candidateTurnId` is the root turn for `sourceMessageId` or an
 * unbroken same-thread synthetic-resume descendant (startup-auto-resume,
 * agent-auto-resume, active-turn-recovery-delivery, or reactive NULL-message
 * continuation) with no intervening distinct non-synthetic user turn.
 */
export function isInUnbrokenSyntheticLineage(
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: Fragment;
    readonly sourceMessageId: Fragment;
    readonly candidateTurnId: Fragment;
    readonly requireSyntheticDescendant?: boolean;
    readonly requireStartupResumeTarget?: boolean;
  },
) {
  const {
    threadId,
    sourceMessageId,
    candidateTurnId,
    requireSyntheticDescendant = false,
    requireStartupResumeTarget = false,
  } = input;
  return sql`EXISTS (
    WITH RECURSIVE
      root_turn(row_id, turn_id) AS (
        SELECT candidate.row_id, candidate.turn_id
        FROM projection_turns AS candidate
        WHERE candidate.thread_id = ${threadId}
          AND candidate.turn_id IS NOT NULL
          AND candidate.pending_message_id = ${sourceMessageId}
        ORDER BY COALESCE(candidate.started_at, candidate.requested_at) DESC, candidate.row_id DESC
        LIMIT 1
      ),
      chain(row_id, turn_id, is_synthetic, is_startup_resume) AS (
        SELECT root_turn.row_id, root_turn.turn_id, 0, 0
        FROM root_turn
        UNION
        SELECT
          child.row_id,
          child.turn_id,
          1,
          CASE
            WHEN child.pending_message_id = 'startup-auto-resume-message:' || ${threadId} || ':' || parent.turn_id
              THEN 1
            ELSE 0
          END
        FROM projection_turns AS child
        INNER JOIN chain AS parent
          ON child.thread_id = ${threadId}
          AND child.turn_id IS NOT NULL
          AND child.row_id > parent.row_id
          AND (
            child.pending_message_id IS NULL
            OR child.pending_message_id = 'startup-auto-resume-message:' || ${threadId} || ':' || parent.turn_id
            OR child.pending_message_id = 'agent-auto-resume-message:' || ${threadId} || ':' || parent.turn_id
            OR child.pending_message_id = 'active-turn-recovery-delivery:' || ${threadId} || ':' || ${sourceMessageId}
            OR (
              child.pending_message_id = ${sourceMessageId}
              AND EXISTS (
                SELECT 1 FROM projection_thread_activities AS receipt
                WHERE receipt.thread_id = child.thread_id
                  AND receipt.turn_id = child.turn_id
                  AND receipt.kind = 'message.delivered'
                  AND json_extract(receipt.payload_json, '$.messageId') =
                    'active-turn-recovery-delivery:' || child.thread_id || ':' || ${sourceMessageId}
              )
            )
          )
        WHERE NOT EXISTS (
          SELECT 1
          FROM projection_turns AS intervening
          WHERE intervening.thread_id = ${threadId}
            AND intervening.turn_id IS NOT NULL
            AND intervening.pending_message_id IS NOT NULL
            AND intervening.row_id > parent.row_id
            AND intervening.row_id < child.row_id
            AND intervening.pending_message_id NOT LIKE 'startup-auto-resume-message:' || ${threadId} || ':%'
            AND intervening.pending_message_id NOT LIKE 'agent-auto-resume-message:' || ${threadId} || ':%'
            AND intervening.pending_message_id <> 'active-turn-recovery-delivery:' || ${threadId} || ':' || ${sourceMessageId}
            AND NOT (
              intervening.pending_message_id = ${sourceMessageId}
              AND EXISTS (
                SELECT 1 FROM projection_thread_activities AS receipt
                WHERE receipt.thread_id = intervening.thread_id
                  AND receipt.turn_id = intervening.turn_id
                  AND receipt.kind = 'message.delivered'
                  AND json_extract(receipt.payload_json, '$.messageId') =
                    'active-turn-recovery-delivery:' || intervening.thread_id || ':' || ${sourceMessageId}
              )
            )
        )
      )
    SELECT 1
    FROM chain
    WHERE chain.turn_id = ${candidateTurnId}
      AND (${requireSyntheticDescendant ? sql`chain.is_synthetic = 1` : sql`1 = 1`})
      AND (${requireStartupResumeTarget ? sql`chain.is_startup_resume = 1` : sql`1 = 1`})
  )`;
}
