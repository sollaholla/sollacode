import { recordPreviousThreadTitle } from "@t3tools/shared/threadTitleAliases";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

const encodeStringArrayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

interface TableInfoRow {
  readonly name: string;
}

interface ThreadTitleEventRow {
  readonly threadId: string;
  readonly eventType: string;
  readonly title: string | null;
}

/**
 * Persist previous chat title aliases on `projection_threads` so renamed chats
 * (including synced side-chat tabs) remain identifiable by their original and
 * previous aliases across devices and MCP tools.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<TableInfoRow>`PRAGMA table_info(projection_threads)`;
  const hasPreviousTitles = columns.some((column) => column.name === "previous_titles_json");
  if (!hasPreviousTitles) {
    yield* sql`
      ALTER TABLE projection_threads
      ADD COLUMN previous_titles_json TEXT NOT NULL DEFAULT '[]'
    `;
  }

  // Backfill historical renames for existing threads from the event log.
  const events = yield* sql<ThreadTitleEventRow>`
    SELECT
      e.stream_id AS "threadId",
      e.event_type AS "eventType",
      json_extract(e.payload_json, '$.title') AS "title"
    FROM orchestration_events AS e
    INNER JOIN projection_threads AS t
      ON t.thread_id = e.stream_id
    WHERE e.aggregate_kind = 'thread'
      AND e.event_type IN ('thread.created', 'thread.forked', 'thread.meta-updated')
      AND json_extract(e.payload_json, '$.title') IS NOT NULL
    ORDER BY e.sequence ASC
  `;

  const titleStateByThread = new Map<
    string,
    { currentTitle: string; previousTitles: ReadonlyArray<string> }
  >();

  for (const row of events) {
    if (typeof row.title !== "string") continue;
    const nextTitle = row.title.trim();
    if (nextTitle.length === 0) continue;
    const state = titleStateByThread.get(row.threadId);
    if (!state || row.eventType === "thread.created" || row.eventType === "thread.forked") {
      titleStateByThread.set(row.threadId, {
        currentTitle: nextTitle,
        previousTitles: [],
      });
      continue;
    }
    const previousTitles = recordPreviousThreadTitle({
      currentTitle: state.currentTitle,
      nextTitle,
      previousTitles: state.previousTitles,
    });
    titleStateByThread.set(row.threadId, {
      currentTitle: nextTitle,
      previousTitles,
    });
  }

  for (const [threadId, state] of titleStateByThread) {
    if (state.previousTitles.length === 0) continue;
    yield* sql`
      UPDATE projection_threads
      SET previous_titles_json = ${encodeStringArrayJson(state.previousTitles)}
      WHERE thread_id = ${threadId}
        AND previous_titles_json = '[]'
    `;
  }
});
