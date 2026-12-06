import {
  type ThreadArtifact,
  ThreadArtifactId,
  ThreadArtifactKey,
  ThreadArtifactNotFoundError,
  type ThreadArtifactPendingRequest,
  type ThreadArtifactRevision,
  ThreadArtifactStorageError,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

const ArtifactLookup = Schema.Struct({
  threadId: Schema.String,
  artifactId: Schema.String,
});
const ThreadLookup = Schema.Struct({ threadId: Schema.String, includeArchived: Schema.Boolean });
const ArtifactOnlyLookup = Schema.Struct({ artifactId: Schema.String });
const ArtifactKeyLookup = Schema.Struct({ threadId: Schema.String, key: Schema.String });
const AggregateRow = Schema.Struct({ value: Schema.Number });

export const ArtifactRow = Schema.Struct({
  artifactId: ThreadArtifactId,
  threadId: Schema.String,
  key: ThreadArtifactKey,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  kind: Schema.Literals(["structured", "markdown", "image", "pdf", "web"]),
  currentRevision: Schema.Int,
  archivedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type ArtifactRowType = typeof ArtifactRow.Type;

export const ArtifactRequestRow = Schema.Struct({
  artifactId: ThreadArtifactId,
  threadId: Schema.String,
  key: ThreadArtifactKey,
  requestKind: Schema.Literals(["create", "revise"]),
  title: Schema.String,
  requestedTitle: Schema.NullOr(Schema.String),
  prompt: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type ArtifactRequestRowType = typeof ArtifactRequestRow.Type;

const RevisionRow = Schema.Struct({
  artifactId: ThreadArtifactId,
  revision: Schema.Int,
  entryPath: Schema.String,
  contentType: Schema.String,
  byteLength: Schema.Int,
  fileCount: Schema.Int,
  iconSource: Schema.Literals(["provided", "generated"]),
  createdAt: Schema.String,
});
export type RevisionRowType = typeof RevisionRow.Type;

export const mapStorage = (operation: string) => (cause: unknown) =>
  new ThreadArtifactStorageError({ operation, cause });

function inputThreadId(value: string): ThreadId {
  return value as ThreadId;
}

export const toPendingRequest = (row: ArtifactRequestRowType): ThreadArtifactPendingRequest => ({
  kind: row.requestKind,
  prompt: row.prompt,
  requestedTitle: row.requestedTitle,
  requestedAt: row.updatedAt,
});

export const toArtifact = (
  row: ArtifactRowType,
  pendingRequest: ThreadArtifactPendingRequest | null = null,
): ThreadArtifact => ({
  ...row,
  threadId: inputThreadId(row.threadId),
  pendingRequest,
});

export const toPendingCreateSummary = (row: ArtifactRequestRowType) => ({
  artifact: {
    artifactId: row.artifactId,
    threadId: inputThreadId(row.threadId),
    key: row.key,
    title: row.title,
    description: row.prompt.slice(0, 2_000),
    kind: "web" as const,
    currentRevision: 0,
    pendingRequest: toPendingRequest(row),
    archivedAt: null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  } satisfies ThreadArtifact,
  revision: null,
  entryResource: null,
  iconResource: null,
});

export const toSummary = (artifact: ThreadArtifact, revision: ThreadArtifactRevision) => ({
  artifact,
  revision,
  entryResource: {
    _tag: "artifact-revision" as const,
    threadId: artifact.threadId,
    artifactId: artifact.artifactId,
    revision: revision.revision,
    path: revision.entryPath,
  },
  iconResource: {
    _tag: "artifact-icon" as const,
    threadId: artifact.threadId,
    artifactId: artifact.artifactId,
    revision: revision.revision,
  },
});

export function makeThreadArtifactQueries(sql: SqlClient.SqlClient) {
  const threadExists = SqlSchema.findOne({
    Request: Schema.Struct({ threadId: Schema.String }),
    Result: AggregateRow,
    execute: ({ threadId }) => sql`
      SELECT COUNT(*) AS value
      FROM projection_threads
      WHERE thread_id = ${threadId} AND deleted_at IS NULL
    `,
  });

  const getArtifactRow = SqlSchema.findOneOption({
    Request: ArtifactLookup,
    Result: ArtifactRow,
    execute: ({ threadId, artifactId }) => sql`
      SELECT artifact_id AS "artifactId", thread_id AS "threadId", artifact_key AS "key",
             title, description, kind,
             current_revision AS "currentRevision", archived_at AS "archivedAt",
             created_at AS "createdAt", updated_at AS "updatedAt"
      FROM thread_artifacts
      WHERE thread_id = ${threadId} AND artifact_id = ${artifactId}
    `,
  });

  const getArtifactRowByKey = SqlSchema.findOneOption({
    Request: ArtifactKeyLookup,
    Result: ArtifactRow,
    execute: ({ threadId, key }) => sql`
      SELECT artifact_id AS "artifactId", thread_id AS "threadId", artifact_key AS "key",
             title, description, kind, current_revision AS "currentRevision",
             archived_at AS "archivedAt", created_at AS "createdAt", updated_at AS "updatedAt"
      FROM thread_artifacts
      WHERE thread_id = ${threadId} AND artifact_key = ${key}
    `,
  });

  const getRequestRow = SqlSchema.findOneOption({
    Request: ArtifactLookup,
    Result: ArtifactRequestRow,
    execute: ({ threadId, artifactId }) => sql`
      SELECT artifact_id AS "artifactId", thread_id AS "threadId", artifact_key AS "key",
             request_kind AS "requestKind", title, requested_title AS "requestedTitle",
             prompt, created_at AS "createdAt", updated_at AS "updatedAt"
      FROM thread_artifact_requests
      WHERE thread_id = ${threadId} AND artifact_id = ${artifactId}
    `,
  });

  const getRequestRowByKey = SqlSchema.findOneOption({
    Request: ArtifactKeyLookup,
    Result: ArtifactRequestRow,
    execute: ({ threadId, key }) => sql`
      SELECT artifact_id AS "artifactId", thread_id AS "threadId", artifact_key AS "key",
             request_kind AS "requestKind", title, requested_title AS "requestedTitle",
             prompt, created_at AS "createdAt", updated_at AS "updatedAt"
      FROM thread_artifact_requests
      WHERE thread_id = ${threadId} AND artifact_key = ${key}
    `,
  });

  const listRequestRows = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: Schema.String }),
    Result: ArtifactRequestRow,
    execute: ({ threadId }) => sql`
      SELECT artifact_id AS "artifactId", thread_id AS "threadId", artifact_key AS "key",
             request_kind AS "requestKind", title, requested_title AS "requestedTitle",
             prompt, created_at AS "createdAt", updated_at AS "updatedAt"
      FROM thread_artifact_requests
      WHERE thread_id = ${threadId}
      ORDER BY updated_at DESC, artifact_id ASC
    `,
  });

  const listArtifactRows = SqlSchema.findAll({
    Request: ThreadLookup,
    Result: ArtifactRow,
    execute: ({ threadId, includeArchived }) => sql`
      SELECT artifact_id AS "artifactId", thread_id AS "threadId", artifact_key AS "key",
             title, description, kind,
             current_revision AS "currentRevision", archived_at AS "archivedAt",
             created_at AS "createdAt", updated_at AS "updatedAt"
      FROM thread_artifacts
      WHERE thread_id = ${threadId}
        AND (${includeArchived ? 1 : 0} = 1 OR archived_at IS NULL)
      ORDER BY updated_at DESC, artifact_id ASC
    `,
  });

  const listRevisionRows = SqlSchema.findAll({
    Request: ArtifactOnlyLookup,
    Result: RevisionRow,
    execute: ({ artifactId }) => sql`
      SELECT artifact_id AS "artifactId", revision, entry_path AS "entryPath",
             content_type AS "contentType", byte_length AS "byteLength",
             file_count AS "fileCount", icon_source AS "iconSource", created_at AS "createdAt"
      FROM thread_artifact_revisions
      WHERE artifact_id = ${artifactId}
      ORDER BY revision DESC
    `,
  });

  const threadBytes = SqlSchema.findOne({
    Request: Schema.Struct({ threadId: Schema.String }),
    Result: AggregateRow,
    execute: ({ threadId }) => sql`
      SELECT COALESCE(SUM(r.byte_length), 0) AS value
      FROM thread_artifact_revisions r
      INNER JOIN thread_artifacts a ON a.artifact_id = r.artifact_id
      WHERE a.thread_id = ${threadId}
    `,
  });

  const requireLiveThread = Effect.fn("ThreadArtifactService.requireLiveThread")(function* (
    threadId: ThreadId,
  ) {
    const exists = yield* threadExists({ threadId }).pipe(
      Effect.mapError(mapStorage("checking the owning thread")),
    );
    if (exists.value === 0) {
      return yield* new ThreadArtifactNotFoundError({ threadId });
    }
  });

  const commitPublishedRevision = (input: {
    readonly isNewArtifact: boolean;
    readonly artifact: ThreadArtifact;
    readonly artifactRevision: ThreadArtifactRevision;
    readonly prunedRevisions: ReadonlyArray<RevisionRowType>;
  }) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          if (input.isNewArtifact) {
            yield* sql`
              INSERT INTO thread_artifacts (
                artifact_id, thread_id, artifact_key, title, description, kind, current_revision,
                archived_at, created_at, updated_at
              ) VALUES (
                ${input.artifact.artifactId}, ${input.artifact.threadId}, ${input.artifact.key},
                ${input.artifact.title}, ${input.artifact.description}, ${input.artifact.kind},
                ${input.artifact.currentRevision}, NULL, ${input.artifact.createdAt},
                ${input.artifact.updatedAt}
              )
            `;
          } else {
            yield* sql`
              UPDATE thread_artifacts
              SET title = ${input.artifact.title}, description = ${input.artifact.description},
                  current_revision = ${input.artifact.currentRevision}, archived_at = NULL,
                  updated_at = ${input.artifact.updatedAt}
              WHERE artifact_id = ${input.artifact.artifactId}
                AND thread_id = ${input.artifact.threadId}
            `;
          }
          yield* sql`
            INSERT INTO thread_artifact_revisions (
              artifact_id, revision, entry_path, content_type, byte_length,
              file_count, icon_source, created_at
            ) VALUES (
              ${input.artifactRevision.artifactId}, ${input.artifactRevision.revision},
              ${input.artifactRevision.entryPath}, ${input.artifactRevision.contentType},
              ${input.artifactRevision.byteLength}, ${input.artifactRevision.fileCount},
              ${input.artifactRevision.iconSource}, ${input.artifactRevision.createdAt}
            )
          `;
          yield* sql`
            DELETE FROM thread_artifact_requests
            WHERE artifact_id = ${input.artifact.artifactId}
              AND thread_id = ${input.artifact.threadId}
          `;
          for (const pruned of input.prunedRevisions) {
            yield* sql`
              DELETE FROM thread_artifact_revisions
              WHERE artifact_id = ${input.artifact.artifactId} AND revision = ${pruned.revision}
            `;
          }
        }),
      )
      .pipe(Effect.mapError(mapStorage("committing revision metadata")));

  const insertPendingRequestRow = (row: ArtifactRequestRowType) =>
    sql`
      INSERT INTO thread_artifact_requests (
        artifact_id, thread_id, artifact_key, request_kind, title, requested_title, prompt,
        created_at, updated_at
      ) VALUES (
        ${row.artifactId}, ${row.threadId}, ${row.key}, ${row.requestKind}, ${row.title},
        ${row.requestedTitle}, ${row.prompt}, ${row.createdAt}, ${row.updatedAt}
      )
    `.pipe(Effect.mapError(mapStorage("creating a pending artifact request")));

  const upsertRevisionRequestRow = (input: {
    readonly artifactId: ThreadArtifactId;
    readonly threadId: ThreadId;
    readonly key: ThreadArtifactKey;
    readonly title: string;
    readonly requestedTitle: string | null;
    readonly prompt: string;
    readonly now: string;
  }) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO thread_artifact_requests (
              artifact_id, thread_id, artifact_key, request_kind, title, requested_title, prompt,
              created_at, updated_at
            ) VALUES (
              ${input.artifactId}, ${input.threadId}, ${input.key},
              'revise', ${input.title}, ${input.requestedTitle}, ${input.prompt}, ${input.now}, ${input.now}
            )
            ON CONFLICT(artifact_id) DO UPDATE SET
              request_kind = 'revise',
              title = excluded.title,
              requested_title = excluded.requested_title,
              prompt = excluded.prompt,
              updated_at = excluded.updated_at
          `;
          yield* sql`
            UPDATE thread_artifacts
            SET updated_at = ${input.now}
            WHERE artifact_id = ${input.artifactId} AND thread_id = ${input.threadId}
          `;
        }),
      )
      .pipe(Effect.mapError(mapStorage("recording an artifact revision request")));

  const deletePendingRequestRow = (
    input: { readonly threadId: ThreadId; readonly artifactId: ThreadArtifactId },
    operation: string,
  ) =>
    sql`
      DELETE FROM thread_artifact_requests
      WHERE artifact_id = ${input.artifactId} AND thread_id = ${input.threadId}
    `.pipe(Effect.mapError(mapStorage(operation)));

  const updateArtifactArchivedAt = (input: {
    readonly threadId: ThreadId;
    readonly artifactId: ThreadArtifactId;
    readonly archived: boolean;
    readonly now: string;
  }) =>
    sql`
      UPDATE thread_artifacts
      SET archived_at = ${input.archived ? input.now : null}, updated_at = ${input.now}
      WHERE artifact_id = ${input.artifactId} AND thread_id = ${input.threadId}
    `.pipe(
      Effect.mapError(
        mapStorage(input.archived ? "archiving the artifact" : "restoring the artifact"),
      ),
    );

  const deletePublishedArtifactRows = (input: {
    readonly threadId: ThreadId;
    readonly artifactId: ThreadArtifactId;
  }) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM thread_artifact_revisions WHERE artifact_id = ${input.artifactId}`;
          yield* sql`
            DELETE FROM thread_artifact_requests
            WHERE artifact_id = ${input.artifactId} AND thread_id = ${input.threadId}
          `;
          yield* sql`
            DELETE FROM thread_artifacts
            WHERE artifact_id = ${input.artifactId} AND thread_id = ${input.threadId}
          `;
        }),
      )
      .pipe(Effect.mapError(mapStorage("removing artifact metadata")));

  const listDeletedThreadArtifacts = (threadId: ThreadId) =>
    sql<{
      readonly artifactId: string;
      readonly revisionCount: number;
    }>`
      SELECT
        artifact.artifact_id AS "artifactId",
        COUNT(revision.revision) AS "revisionCount"
      FROM thread_artifacts artifact
      LEFT JOIN thread_artifact_revisions revision
        ON revision.artifact_id = artifact.artifact_id
      WHERE artifact.thread_id = ${threadId}
      GROUP BY artifact.artifact_id
      ORDER BY artifact.artifact_id ASC
    `.pipe(Effect.mapError(mapStorage("listing deleted-thread artifacts")));

  const deleteThreadArtifactRows = (threadId: ThreadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            DELETE FROM thread_artifact_revisions
            WHERE artifact_id IN (
              SELECT artifact_id FROM thread_artifacts WHERE thread_id = ${threadId}
            )
          `;
          yield* sql`DELETE FROM thread_artifact_requests WHERE thread_id = ${threadId}`;
          yield* sql`DELETE FROM thread_artifacts WHERE thread_id = ${threadId}`;
        }),
      )
      .pipe(Effect.mapError(mapStorage("removing deleted-thread artifact metadata")));

  return {
    getArtifactRow,
    getArtifactRowByKey,
    getRequestRow,
    getRequestRowByKey,
    listRequestRows,
    listArtifactRows,
    listRevisionRows,
    threadBytes,
    requireLiveThread,
    commitPublishedRevision,
    insertPendingRequestRow,
    upsertRevisionRequestRow,
    deletePendingRequestRow,
    updateArtifactArchivedAt,
    deletePublishedArtifactRows,
    listDeletedThreadArtifacts,
    deleteThreadArtifactRows,
  };
}
