import {
  AGENTS_PROJECT_ID,
  AGENT_BUILDER_THREAD_ID,
  ChatAttachment,
  ChatHistoryCleanupError,
  CommandId,
  ORCHESTRATOR_PROJECT_ID,
  ORCHESTRATOR_THREAD_ID,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ownedChatImagePath, toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import { STOPPED_BEFORE_SEND_REASON } from "./Services/ThreadWorkObligations.ts";

// The same eligibility check runs for the preview and inside the deletion
// command's transaction. Losing eligibility at any point keeps the chat.
function eligibleChats(sql: SqlClient.SqlClient, cutoff: string) {
  return sql`
    FROM projection_threads AS thread
    INNER JOIN projection_projects AS project ON project.project_id = thread.project_id
    LEFT JOIN projection_thread_sessions AS session ON session.thread_id = thread.thread_id
    WHERE thread.deleted_at IS NULL
      AND project.deleted_at IS NULL
      AND thread.project_id NOT IN (${AGENTS_PROJECT_ID}, ${ORCHESTRATOR_PROJECT_ID})
      AND thread.thread_id NOT IN (${AGENT_BUILDER_THREAD_ID}, ${ORCHESTRATOR_THREAD_ID})
      AND rtrim(replace(project.workspace_root, char(92), '/'), '/') NOT LIKE '%/maintenance/storage-cleanup'
      AND julianday(thread.updated_at) < julianday(${cutoff})
      AND (thread.archived_at IS NULL OR julianday(thread.archived_at) < julianday(${cutoff}))
      AND (thread.latest_user_message_at IS NULL OR julianday(thread.latest_user_message_at) < julianday(${cutoff}))
      AND (
        thread.is_side_chat = 0
        OR (thread.thread_id LIKE 'vibe-review:%' OR thread.thread_id LIKE 'vibe-advisor:%')
      )
      AND thread.pending_approval_count = 0
      AND thread.pending_user_input_count = 0
      AND thread.has_actionable_proposed_plan = 0
      AND thread.snoozed_until IS NULL
      AND thread.pending_work_state IS NULL
      AND (thread.background_task_count = 0 OR session.status = 'stopped')
      AND (session.thread_id IS NULL OR (
        session.status IN ('ready', 'stopped', 'interrupted', 'error')
        AND session.active_turn_id IS NULL
        AND julianday(session.updated_at) < julianday(${cutoff})
      ))
      AND NOT EXISTS (
        SELECT 1 FROM projection_turns AS turn
        WHERE turn.thread_id = thread.thread_id AND turn.state IN ('pending', 'running')
      )
      AND NOT EXISTS (
        SELECT 1 FROM thread_work_obligations AS work
        WHERE work.thread_id = thread.thread_id
          AND (work.state NOT IN ('completed', 'cancelled') OR work.blocked_reason = ${STOPPED_BEFORE_SEND_REASON})
      )
      AND NOT EXISTS (
        SELECT 1 FROM vibe_items AS vi
        WHERE vi.status != 'done'
          AND (
            vi.worker_thread_id = thread.thread_id
            OR vi.advisor_thread_id = thread.thread_id
            OR vi.release_thread_id = thread.thread_id
            OR (
              thread.is_side_chat = 1
              AND thread.side_chat_parent_thread_id IS NOT NULL
              AND vi.worker_thread_id = thread.side_chat_parent_thread_id
            )
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM vibe_reviews AS vr
        JOIN vibe_items AS vi ON vi.item_id = vr.item_id
        WHERE vr.reviewer_thread_id = thread.thread_id
          AND (vr.status = 'running' OR vi.status != 'done')
      )
      AND NOT EXISTS (
        SELECT 1 FROM vibe_releases AS rel
        WHERE rel.deploy_thread_id = thread.thread_id
          AND (
            rel.deploy_status IN ('queued', 'running')
            OR (rel.deploy_status = 'failed' AND rel.deploy_failure_acknowledged_at IS NULL)
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM projection_threads AS child
        LEFT JOIN projection_thread_sessions AS child_session ON child_session.thread_id = child.thread_id
        WHERE child.deleted_at IS NULL
          AND child.side_chat_parent_thread_id = thread.thread_id
          AND NOT (
            thread.thread_id LIKE 'vibe-item:%'
            AND (child.thread_id LIKE 'vibe-review:%' OR child.thread_id LIKE 'vibe-advisor:%')
            AND julianday(child.updated_at) < julianday(${cutoff})
            AND (child.archived_at IS NULL OR julianday(child.archived_at) < julianday(${cutoff}))
            AND (child.latest_user_message_at IS NULL OR julianday(child.latest_user_message_at) < julianday(${cutoff}))
            AND child.pending_approval_count = 0
            AND child.pending_user_input_count = 0
            AND child.has_actionable_proposed_plan = 0
            AND child.snoozed_until IS NULL
            AND child.pending_work_state IS NULL
            AND (child.background_task_count = 0 OR child_session.status = 'stopped')
            AND (child_session.thread_id IS NULL OR (
              child_session.status IN ('ready', 'stopped', 'interrupted', 'error')
              AND child_session.active_turn_id IS NULL
              AND julianday(child_session.updated_at) < julianday(${cutoff})
            ))
            AND NOT EXISTS (
              SELECT 1 FROM projection_turns AS cturn
              WHERE cturn.thread_id = child.thread_id AND cturn.state IN ('pending', 'running')
            )
            AND NOT EXISTS (
              SELECT 1 FROM thread_work_obligations AS cwork
              WHERE cwork.thread_id = child.thread_id
                AND (cwork.state NOT IN ('completed', 'cancelled') OR cwork.blocked_reason = ${STOPPED_BEFORE_SEND_REASON})
            )
            AND NOT EXISTS (
              SELECT 1 FROM thread_artifacts AS cartifact WHERE cartifact.thread_id = child.thread_id
            )
            AND COALESCE(julianday((
              SELECT cevent.occurred_at FROM orchestration_events AS cevent
              WHERE cevent.aggregate_kind = 'thread' AND cevent.stream_id = child.thread_id
              ORDER BY cevent.sequence DESC LIMIT 1
            )), 0) < julianday(${cutoff})
          )
      )
      AND thread.thread_id NOT IN (
        SELECT browser_profile_thread_id FROM projection_threads
        WHERE deleted_at IS NULL AND browser_profile_thread_id IS NOT NULL
          AND browser_profile_thread_id != thread_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM thread_artifacts AS artifact WHERE artifact.thread_id = thread.thread_id
      )
  `;
}

const latestThreadEvent = (sql: SqlClient.SqlClient) => sql`
  FROM orchestration_events AS event
  WHERE event.aggregate_kind = 'thread' AND event.stream_id = thread.thread_id
  ORDER BY event.sequence DESC LIMIT 1
`;

export interface ChatHistoryCandidate {
  readonly threadId: ThreadId;
  readonly snapshotSequence: number;
}

export const listChatHistoryCandidates = Effect.fn("listChatHistoryCandidates")(function* (
  sql: SqlClient.SqlClient,
  cutoff: string,
) {
  const candidates = yield* sql<ChatHistoryCandidate>`
    SELECT thread.thread_id AS "threadId",
      COALESCE((SELECT event.sequence ${latestThreadEvent(sql)}), 0) AS "snapshotSequence"
    ${eligibleChats(sql, cutoff)}
    AND COALESCE(julianday((SELECT event.occurred_at ${latestThreadEvent(sql)})), 0) < julianday(${cutoff})
    ORDER BY thread.is_side_chat DESC, thread.updated_at, thread.thread_id
  `;
  return candidates;
});

export const estimateChatHistoryDatabaseBytes = Effect.fn("estimateChatHistoryDatabaseBytes")(
  function* (sql: SqlClient.SqlClient, candidates: ReadonlyArray<ChatHistoryCandidate>) {
    let bytes = 0;
    for (const { threadId, snapshotSequence } of candidates) {
      // octet_length can read text/blob sizes from SQLite's record header
      // without loading the value. Count the stored (possibly gzipped) blobs.
      const [size] = yield* sql<{ bytes: number }>`
        SELECT
          COALESCE((SELECT activity_bytes + message_bytes FROM projection_thread_storage
            WHERE thread_id = ${threadId}), 0) +
          COALESCE((SELECT SUM(octet_length(payload_json) + octet_length(metadata_json))
            FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
              AND sequence <= ${snapshotSequence}), 0) +
          COALESCE((SELECT SUM(octet_length(content_blob))
            FROM activity_full_outputs WHERE thread_id = ${threadId}), 0) +
          COALESCE((SELECT SUM(octet_length(diff))
            FROM checkpoint_diff_blobs WHERE thread_id = ${threadId}), 0) AS bytes
      `;
      bytes += size?.bytes ?? 0;
      yield* Effect.yieldNow;
    }
    return bytes;
  },
);

export const canDeleteChatHistoryCandidate = Effect.fn("canDeleteChatHistoryCandidate")(function* (
  sql: SqlClient.SqlClient,
  cutoff: string,
  { threadId, snapshotSequence }: ChatHistoryCandidate,
) {
  const rows = yield* sql`
    SELECT 1
    ${eligibleChats(sql, cutoff)}
    AND thread.thread_id = ${threadId}
    AND COALESCE((SELECT event.sequence ${latestThreadEvent(sql)}), 0) = ${snapshotSequence}
    AND COALESCE(julianday((SELECT event.occurred_at ${latestThreadEvent(sql)})), 0) < julianday(${cutoff})
  `;
  return rows.length === 1;
});

const makeChatHistoryStorage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig;
  const decodeAttachments = Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.Array(ChatAttachment)),
  );

  const estimateAttachments = Effect.fn("estimateChatHistoryAttachmentBytes")(function* (
    candidates: ReadonlyArray<ChatHistoryCandidate>,
  ) {
    const relativePaths = new Set<string>();
    for (const { threadId } of candidates) {
      const segment = toSafeThreadAttachmentSegment(threadId);
      if (segment === null) continue;
      const rows = yield* sql<{ attachments: string }>`
        SELECT attachments_json AS attachments FROM projection_thread_messages
        WHERE thread_id = ${threadId} AND attachments_json IS NOT NULL AND attachments_json != '[]'
      `;
      for (const row of rows) {
        const attachments = decodeAttachments(row.attachments);
        if (Option.isNone(attachments)) continue;
        for (const attachment of attachments.value) {
          const relativePath = ownedChatImagePath(segment, attachment);
          if (relativePath !== null) relativePaths.add(relativePath);
        }
      }
      yield* Effect.yieldNow;
    }
    let bytes = 0;
    for (const relativePath of relativePaths) {
      const info = yield* fileSystem
        .stat(path.join(attachmentsDir, relativePath))
        .pipe(Effect.option);
      if (
        Option.isSome(info) &&
        info.value.type === "File" &&
        Option.getOrElse(info.value.nlink, () => 1) === 1
      ) {
        bytes += Number(info.value.size);
      }
    }
    return bytes;
  });

  return {
    candidates: (cutoff: string) => listChatHistoryCandidates(sql, cutoff),
    estimateDatabase: (candidates: ReadonlyArray<ChatHistoryCandidate>) =>
      estimateChatHistoryDatabaseBytes(sql, candidates),
    estimateAttachments,
  };
});

export class ChatHistoryStorage extends Context.Service<ChatHistoryStorage>()(
  "t3/persistence/ChatHistoryCleanup/ChatHistoryStorage",
  { make: makeChatHistoryStorage },
) {}

export const layer = Layer.effect(ChatHistoryStorage, makeChatHistoryStorage);

const PREVIEW_EXPIRY_MS = 10 * 60_000;

interface CleanupPreview {
  readonly id: string;
  readonly expiresAt: number;
  readonly cutoff: string;
  readonly candidates: ReadonlyArray<ChatHistoryCandidate>;
}

/** A confirmation belongs to one socket and can only consume its latest preview. */
export const makeChatHistoryCleanup = Effect.fn("makeChatHistoryCleanup")(function* (
  dispatch: OrchestrationEngineShape["dispatch"],
) {
  const storage = yield* ChatHistoryStorage;
  const crypto = yield* Crypto.Crypto;
  const currentPreview = yield* Ref.make<CleanupPreview | null>(null);

  const preview = Effect.fn("previewChatHistoryCleanup")(
    function* (days: number) {
      const now = yield* DateTime.now;
      const cutoff = DateTime.formatIso(DateTime.subtract(now, { hours: days * 24 }));
      const id = yield* crypto.randomUUIDv4;
      const candidates = yield* storage.candidates(cutoff);
      const estimatedDatabaseBytes = yield* storage.estimateDatabase(candidates);
      const estimatedAttachmentBytes = yield* storage.estimateAttachments(candidates);
      yield* Ref.set(currentPreview, {
        id,
        expiresAt: (yield* DateTime.now).epochMilliseconds + PREVIEW_EXPIRY_MS,
        cutoff,
        candidates,
      });
      return {
        previewId: id,
        chatCount: candidates.length,
        estimatedDatabaseBytes,
        estimatedAttachmentBytes,
      };
    },
    Effect.tapError((cause) => Effect.logError("chat history estimate failed", { cause })),
    Effect.mapError(
      () => new ChatHistoryCleanupError({ message: "Could not estimate chat history storage." }),
    ),
  );

  const remove = Effect.fn("deleteChatHistory")(function* (previewId: string) {
    const now = yield* DateTime.now;
    const plan = yield* Ref.modify(currentPreview, (current) =>
      current?.id === previewId ? [current, null] : [null, current],
    );
    if (!plan || plan.expiresAt <= now.epochMilliseconds) {
      return yield* new ChatHistoryCleanupError({
        message: "This preview has expired. Preview the cleanup again before deleting.",
      });
    }

    let deletedCount = 0;
    for (const [index, { threadId, snapshotSequence }] of plan.candidates.entries()) {
      const deleted = yield* dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`history-cleanup:${plan.id}:${index}`),
        threadId,
        historyCleanup: { cutoff: plan.cutoff, snapshotSequence },
      }).pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logDebug("chat history cleanup kept a chat", { threadId, cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
      if (deleted) deletedCount += 1;
    }
    return { deletedCount, skippedCount: plan.candidates.length - deletedCount };
  });
  return { preview, remove };
});
