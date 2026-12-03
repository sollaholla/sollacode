/**
 * Every question still waiting on the person across the host, read from the
 * projection. Agent mode uses it at startup to restart countdowns; Spark's
 * "Waiting on you" lists it. Bounded: only chats the projection flags as
 * waiting are scanned, and only their newest question activity.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Question rows read per waiting chat; older questions are long settled. */
const ROWS_PER_THREAD = 40;

export interface OpenUserInputRequest {
  readonly threadId: string;
  readonly requestId: string;
  readonly createdAt: string;
  /** The `user-input.requested` payload as stored. */
  readonly payload: Record<string, unknown>;
}

const parse = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};

/** Open questions, oldest first, from chats that are not deleted. */
export const loadOpenUserInputRequests = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* sql<{ threadId: string }>`
    SELECT thread_id AS "threadId" FROM projection_threads
    WHERE pending_user_input_count > 0 AND deleted_at IS NULL`;
  const open: Array<OpenUserInputRequest> = [];
  for (const { threadId } of threads) {
    // The same settling rule as the projection's pending count
    // (ProjectionPipeline.refreshPendingUserInputSummary): a failed answer the
    // provider called stale or unroutable settles its request.
    const rows = yield* sql<{ kind: string; payload: string; createdAt: string }>`
      SELECT kind, payload_json AS payload, created_at AS "createdAt"
      FROM projection_thread_activities
      WHERE thread_id = ${threadId}
        AND kind IN (
          'user-input.requested',
          'user-input.resolved',
          'provider.user-input.respond.failed'
        )
        AND (
          kind <> 'provider.user-input.respond.failed'
          OR lower(COALESCE(json_extract(payload_json, '$.detail'), ''))
            LIKE '%stale pending user-input request%'
          OR lower(COALESCE(json_extract(payload_json, '$.detail'), ''))
            LIKE '%unknown pending user-input request%'
          OR lower(COALESCE(json_extract(payload_json, '$.detail'), ''))
            LIKE '%unknown pending user input request%'
          OR lower(COALESCE(json_extract(payload_json, '$.detail'), ''))
            LIKE '%unknown pending codex user input request%'
          OR lower(COALESCE(json_extract(payload_json, '$.detail'), ''))
            LIKE '%no active provider session is bound%'
        )
      ORDER BY created_at DESC, activity_id DESC LIMIT ${ROWS_PER_THREAD}`;
    const settled = new Set<string>();
    for (const row of rows) {
      const payload = parse(row.payload);
      if (typeof payload !== "object" || payload === null) continue;
      const requestId = (payload as { requestId?: unknown }).requestId;
      if (typeof requestId !== "string" || settled.has(requestId)) continue;
      settled.add(requestId);
      if (row.kind !== "user-input.requested") continue;
      open.push({
        threadId,
        requestId,
        createdAt: row.createdAt,
        payload: payload as Record<string, unknown>,
      });
    }
  }
  return open.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
});
