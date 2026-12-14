import type { SqlClient } from "effect/unstable/sql/SqlClient";

/**
 * Select only the latest actionable request rows using the persisted partial index.
 * Excludes stale requests from an earlier turn once a newer turn has started on the
 * same thread (for example after an app restart auto-resumed into a fresh turn).
 */
export function openUserInputActivityIds(sql: SqlClient, threadId: string) {
  return sql`
    SELECT activity_id
    FROM (
      SELECT activity_id, kind, turn_id, created_at, ROW_NUMBER() OVER (
        PARTITION BY user_input_request_id
        ORDER BY created_at DESC, activity_id DESC
      ) AS row_number
      FROM projection_thread_activities
        INDEXED BY idx_projection_thread_activities_user_input_req
      WHERE thread_id = ${threadId}
        AND user_input_request_id IS NOT NULL
    ) AS latest
    WHERE latest.row_number = 1
      AND latest.kind = 'user-input.requested'
      AND NOT EXISTS (
        SELECT 1
        FROM projection_turns AS newer_turn
        WHERE newer_turn.thread_id = ${threadId}
          AND newer_turn.requested_at > latest.created_at
          AND (latest.turn_id IS NULL OR newer_turn.turn_id <> latest.turn_id)
      )
  `;
}
