import type { SqlClient } from "effect/unstable/sql/SqlClient";

/** Select only the latest actionable request rows using the persisted partial index. */
export function openUserInputActivityIds(sql: SqlClient, threadId: string) {
  return sql`
    SELECT activity_id
    FROM (
      SELECT activity_id, kind, ROW_NUMBER() OVER (
        PARTITION BY user_input_request_id
        ORDER BY created_at DESC, activity_id DESC
      ) AS row_number
      FROM projection_thread_activities
        INDEXED BY idx_projection_thread_activities_user_input_req
      WHERE thread_id = ${threadId}
        AND user_input_request_id IS NOT NULL
    )
    WHERE row_number = 1 AND kind = 'user-input.requested'
  `;
}
