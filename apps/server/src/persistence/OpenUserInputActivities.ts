import { STALE_USER_INPUT_FAILURE_DETAILS } from "@t3tools/shared/userQuestionPrompt";
import type { SqlClient } from "effect/unstable/sql/SqlClient";

/** Select only the latest actionable request rows, without walking tool history. */
export function openUserInputActivityIds(sql: SqlClient, threadId: string) {
  return sql`
    SELECT activity_id
    FROM (
      SELECT activity_id, kind, ROW_NUMBER() OVER (
        PARTITION BY json_extract(payload_json, '$.requestId')
        ORDER BY created_at DESC, activity_id DESC
      ) AS row_number
      FROM projection_thread_activities
        INDEXED BY idx_projection_thread_activities_thread_kind_created_id
      WHERE thread_id = ${threadId}
        AND kind IN ('user-input.requested', 'user-input.resolved', 'provider.user-input.respond.failed')
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.requestId') = 'text'
        AND (
          kind <> 'provider.user-input.respond.failed'
          OR ${sql.or(
            STALE_USER_INPUT_FAILURE_DETAILS.map(
              (phrase) =>
                sql`lower(COALESCE(json_extract(payload_json, '$.detail'), '')) LIKE ${`%${phrase}%`}`,
            ),
          )}
        )
    )
    WHERE row_number = 1 AND kind = 'user-input.requested'
  `;
}
