import { isAgentBuilderThreadId, isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { AGENT_BUILDER_THREAD_ID, CommandId, ThreadId } from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine.ts";
import { ServerSettingsService } from "./serverSettings.ts";

export const ARCHIVED_THREAD_RETENTION_HOURS = 48;
/** Grace window before a thread under `solla-agents` without a vm_agents row counts as orphaned. */
const ORPHAN_AGENT_GRACE_MS = 5 * 60_000;

type ArchiveDeletionBoundary =
  | { readonly archivedBefore: string }
  | { readonly archiveSnapshotSequence: number };

/**
 * Deletes one archived chat through an ordinary `thread.delete`, so all clients
 * and cleanup reactors see the same events. False when the server refuses it,
 * such as a chat unarchived or already removed since it was listed.
 */
const deleteArchivedThread = Effect.fn("deleteArchivedThread")(function* (
  threadId: string,
  boundary: ArchiveDeletionBoundary,
) {
  const engine = yield* OrchestrationEngineService;
  const crypto = yield* Crypto.Crypto;
  const commandId = CommandId.make(yield* crypto.randomUUIDv4);
  return yield* engine
    .dispatch({
      type: "thread.delete",
      commandId,
      threadId: ThreadId.make(threadId),
      ...boundary,
    })
    .pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("archived thread deletion skipped", { threadId, error }).pipe(
          Effect.as(false),
        ),
      ),
    );
});

/**
 * Deletes the listed archive revisions, continuing past chats that have changed
 * since the client took its snapshot.
 */
export const deleteArchivedThreads = Effect.fn("deleteArchivedThreads")(function* (
  threadIds: ReadonlyArray<string>,
  boundary: ArchiveDeletionBoundary,
) {
  let deleted = 0;
  let skipped = 0;
  for (const threadId of new Set(threadIds)) {
    if (yield* deleteArchivedThread(threadId, boundary)) deleted += 1;
    else skipped += 1;
  }
  return { deleted, skipped };
});

/** Retention: chats archived longer than the window go, while the setting stays on. */
export const purgeExpiredArchivedThreads = Effect.fn("purgeExpiredArchivedThreads")(function* (
  now: DateTime.Utc,
) {
  const settings = yield* ServerSettingsService;
  if (!(yield* settings.getSettings).archivedThreadAutoDelete) return 0;
  const sql = yield* SqlClient.SqlClient;
  const cutoff = DateTime.formatIso(
    DateTime.subtract(now, { hours: ARCHIVED_THREAD_RETENTION_HOURS }),
  );
  let cursor = "";
  let deleted = 0;
  while (true) {
    const rows = yield* sql<{ threadId: string }>`
      SELECT thread_id AS "threadId" FROM projection_threads
      WHERE deleted_at IS NULL AND archived_at IS NOT NULL
        AND archived_at <= ${cutoff} AND thread_id > ${cursor}
      ORDER BY thread_id LIMIT 100
    `;
    if (rows.length === 0) return deleted;
    for (const row of rows) {
      if (!(yield* settings.getSettings).archivedThreadAutoDelete) return deleted;
      if (yield* deleteArchivedThread(row.threadId, { archivedBefore: cutoff })) deleted += 1;
      cursor = row.threadId;
    }
  }
});

interface ActiveThreadRow {
  readonly threadId: string;
  readonly projectId: string;
  readonly archivedAt: string | null;
  readonly isSideChat: number;
  readonly sideChatParentThreadId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * Finds unarchived threads that are permanently unreachable from the sidebar:
 * orphaned side chats (missing/deleted/archived/cyclic parent), legacy
 * per-prompt Agent Builder threads, and deleted custom-agent threads still
 * sitting under `solla-agents`.
 */
export function selectOrphanedHiddenThreadIds(input: {
  readonly threads: ReadonlyArray<ActiveThreadRow>;
  readonly liveAgentThreadIds: ReadonlySet<string> | null;
  readonly nowEpochMs: number;
}): ReadonlyArray<string> {
  const byId = new Map(input.threads.map((thread) => [thread.threadId, thread] as const));
  const orphaned: Array<string> = [];

  for (const thread of input.threads) {
    if (thread.archivedAt !== null) continue;
    if (isOrchestratorThreadId(thread.threadId) || thread.threadId === AGENT_BUILDER_THREAD_ID) {
      continue;
    }
    if (isAgentBuilderThreadId(thread.threadId)) {
      orphaned.push(thread.threadId);
      continue;
    }

    const visited = new Set<string>([thread.threadId]);
    let root: ActiveThreadRow = thread;
    let orphanedSideChat = false;
    while (root.isSideChat === 1) {
      const parentId = root.sideChatParentThreadId;
      if (parentId === null || visited.has(parentId)) {
        orphanedSideChat = true;
        break;
      }
      const parent = byId.get(parentId);
      if (!parent || parent.archivedAt !== null || isAgentBuilderThreadId(parent.threadId)) {
        orphanedSideChat = true;
        break;
      }
      visited.add(parentId);
      root = parent;
    }
    if (orphanedSideChat) {
      orphaned.push(thread.threadId);
      continue;
    }

    if (
      isAgentsProjectId(root.projectId) &&
      input.liveAgentThreadIds !== null &&
      !input.liveAgentThreadIds.has(root.threadId)
    ) {
      const updatedMs = Date.parse(thread.updatedAt);
      const createdMs = Date.parse(thread.createdAt);
      if (
        Number.isFinite(updatedMs) &&
        Number.isFinite(createdMs) &&
        input.nowEpochMs - updatedMs >= ORPHAN_AGENT_GRACE_MS &&
        input.nowEpochMs - createdMs >= ORPHAN_AGENT_GRACE_MS
      ) {
        orphaned.push(thread.threadId);
      }
    }
  }
  return orphaned;
}

const stopAndDeleteOrphanedThread = Effect.fn("stopAndDeleteOrphanedThread")(function* (
  threadId: string,
  occurredAt: string,
) {
  const engine = yield* OrchestrationEngineService;
  const crypto = yield* Crypto.Crypto;
  const typedThreadId = ThreadId.make(threadId);
  const stopCommandId = CommandId.make(yield* crypto.randomUUIDv4);
  yield* engine
    .dispatch({
      type: "thread.session.stop",
      commandId: stopCommandId,
      threadId: typedThreadId,
      createdAt: occurredAt,
    })
    .pipe(Effect.ignore);
  const deleteCommandId = CommandId.make(yield* crypto.randomUUIDv4);
  return yield* engine
    .dispatch({
      type: "thread.delete",
      commandId: deleteCommandId,
      threadId: typedThreadId,
    })
    .pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("orphaned hidden thread deletion skipped", { threadId, error }).pipe(
          Effect.as(false),
        ),
      ),
    );
});

/** Stops and deletes orphaned hidden chats that are no longer reachable from the sidebar. */
export const purgeOrphanedHiddenThreads = Effect.fn("purgeOrphanedHiddenThreads")(function* (
  now: DateTime.Utc,
) {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* sql<ActiveThreadRow>`
    SELECT thread_id AS "threadId",
           project_id AS "projectId",
           archived_at AS "archivedAt",
           is_side_chat AS "isSideChat",
           side_chat_parent_thread_id AS "sideChatParentThreadId",
           created_at AS "createdAt",
           updated_at AS "updatedAt"
    FROM projection_threads
    WHERE deleted_at IS NULL
  `;
  const hasVmAgentsTable = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vm_agents'
  `;
  let liveAgentThreadIds: ReadonlySet<string> | null = null;
  if (hasVmAgentsTable.length > 0) {
    const agentRows = yield* sql<{ readonly threadId: string | null }>`
      SELECT thread_id AS "threadId" FROM vm_agents WHERE thread_id IS NOT NULL
    `;
    liveAgentThreadIds = new Set(
      agentRows
        .map((row) => row.threadId)
        .filter((threadId): threadId is string => threadId !== null),
    );
  }

  const orphanedIds = selectOrphanedHiddenThreadIds({
    threads,
    liveAgentThreadIds,
    nowEpochMs: DateTime.toEpochMillis(now),
  });
  const occurredAt = DateTime.formatIso(now);
  let deleted = 0;
  for (const threadId of orphanedIds) {
    if (yield* stopAndDeleteOrphanedThread(threadId, occurredAt)) deleted += 1;
  }
  return deleted;
});

export const startArchivedThreadRetention = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  yield* settings.ready;
  yield* DateTime.now.pipe(
    Effect.flatMap((now) =>
      Effect.gen(function* () {
        yield* purgeOrphanedHiddenThreads(now);
        yield* purgeExpiredArchivedThreads(now);
      }),
    ),
    Effect.catch((error) => Effect.logWarning("archived thread retention failed", { error })),
    Effect.repeat(Schedule.spaced(Duration.minutes(1))),
  );
});
