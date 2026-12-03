// @effect-diagnostics nodeBuiltinImport:off
import * as NodeZlib from "node:zlib";

import {
  NonNegativeInt,
  type OrchestrationThreadActivityContent,
  type OrchestrationThreadActivityContentFormat,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { PersistenceDecodeError, toPersistenceSqlError } from "../Errors.ts";
import {
  ACTIVITY_FULL_OUTPUT_MAX_CHARS,
  ActivityFullOutputRepository,
  type ActivityFullOutputRepositoryShape,
  type CompressActivityFullOutputsInput,
  type CompressActivityFullOutputsResult,
  type GetActivityFullOutputInput,
  type UpsertActivityFullOutputInput,
} from "../Services/ActivityFullOutputs.ts";

const encodeActivityIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

interface ActivityFullOutputRow {
  readonly threadId: string;
  readonly activityId: string;
  readonly contentFormat: string;
  readonly encoding: string;
  readonly contentBlob: Uint8Array;
  readonly uncompressedBytes: number;
  readonly truncated: number;
}

interface UncompressedOutputCandidateRow {
  readonly threadId: string;
  readonly activityId: string;
  readonly encoding: string;
  readonly contentBlob: Uint8Array;
}

function capFullOutputText(value: string): { readonly text: string; readonly truncated: boolean } {
  if (value.length <= ACTIVITY_FULL_OUTPUT_MAX_CHARS) {
    return { text: value, truncated: false };
  }
  let end = ACTIVITY_FULL_OUTPUT_MAX_CHARS;
  // Never split a UTF-16 surrogate pair.
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return { text: value.slice(0, end), truncated: true };
}

function normalizeFormat(value: string): OrchestrationThreadActivityContentFormat {
  return value === "markdown" ? "markdown" : "plain";
}

function toUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (typeof value === "string") {
    return new Uint8Array(Buffer.from(value, "utf8"));
  }
  return new Uint8Array();
}

const makeActivityFullOutputRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const upsert: ActivityFullOutputRepositoryShape["upsert"] = Effect.fn(
    "ActivityFullOutputRepository.upsert",
  )(function* (input: UpsertActivityFullOutputInput) {
    const capped = capFullOutputText(input.content);
    const encoded = new Uint8Array(Buffer.from(capped.text, "utf8"));
    const updatedAt = input.updatedAt ?? input.createdAt;
    yield* sql`
      INSERT INTO activity_full_outputs (
        thread_id,
        activity_id,
        content_format,
        encoding,
        content_blob,
        uncompressed_bytes,
        truncated,
        created_at,
        updated_at,
        compressed_at
      )
      VALUES (
        ${input.threadId},
        ${input.activityId},
        ${input.format},
        'utf8',
        ${encoded},
        ${encoded.byteLength},
        ${capped.truncated ? 1 : 0},
        ${input.createdAt},
        ${updatedAt},
        NULL
      )
      ON CONFLICT (thread_id, activity_id)
      DO UPDATE SET
        content_format = excluded.content_format,
        encoding = 'utf8',
        content_blob = excluded.content_blob,
        uncompressed_bytes = excluded.uncompressed_bytes,
        truncated = excluded.truncated,
        updated_at = excluded.updated_at,
        compressed_at = NULL
    `.pipe(Effect.mapError(toPersistenceSqlError("ActivityFullOutputRepository.upsert:query")));
    return { truncated: capped.truncated, byteLength: encoded.byteLength };
  });

  const get: ActivityFullOutputRepositoryShape["get"] = Effect.fn(
    "ActivityFullOutputRepository.get",
  )(function* (input: GetActivityFullOutputInput) {
    const rows = yield* sql<ActivityFullOutputRow>`
      SELECT
        thread_id AS "threadId",
        activity_id AS "activityId",
        content_format AS "contentFormat",
        encoding,
        content_blob AS "contentBlob",
        uncompressed_bytes AS "uncompressedBytes",
        truncated
      FROM activity_full_outputs
      WHERE thread_id = ${input.threadId}
        AND activity_id = ${input.activityId}
      LIMIT 1
    `.pipe(Effect.mapError(toPersistenceSqlError("ActivityFullOutputRepository.get:query")));
    const row = rows[0];
    if (row === undefined) {
      return Option.none<OrchestrationThreadActivityContent>();
    }
    const rawBytes = toUint8Array(row.contentBlob);
    const compressed = row.encoding === "gzip";
    const decodedText = yield* Effect.try({
      try: () => {
        const plainBytes = compressed ? NodeZlib.gunzipSync(rawBytes) : rawBytes;
        return Buffer.from(plainBytes).toString("utf8");
      },
      catch: (cause) =>
        new PersistenceDecodeError({
          operation: "ActivityFullOutputRepository.get:decompress",
          issue: "Could not decompress the stored activity",
          cause,
        }),
    });
    const byteLength = NonNegativeInt.make(
      Number.isSafeInteger(row.uncompressedBytes) && row.uncompressedBytes >= 0
        ? row.uncompressedBytes
        : Buffer.byteLength(decodedText, "utf8"),
    );
    return Option.some<OrchestrationThreadActivityContent>({
      activityId: input.activityId,
      content: decodedText,
      format: normalizeFormat(row.contentFormat),
      truncated: row.truncated !== 0,
      byteLength,
      compressed,
    });
  });

  const deleteByThreadId: ActivityFullOutputRepositoryShape["deleteByThreadId"] = Effect.fn(
    "ActivityFullOutputRepository.deleteByThreadId",
  )(function* (input) {
    yield* sql`
      DELETE FROM activity_full_outputs
      WHERE thread_id = ${input.threadId}
    `.pipe(
      Effect.mapError(toPersistenceSqlError("ActivityFullOutputRepository.deleteByThreadId:query")),
    );
  });

  const retainActivityIds: ActivityFullOutputRepositoryShape["retainActivityIds"] = Effect.fn(
    "ActivityFullOutputRepository.retainActivityIds",
  )(function* (input) {
    if (input.activityIds.length === 0) {
      yield* deleteByThreadId({ threadId: input.threadId });
      return;
    }
    const retainedJson = encodeActivityIds(input.activityIds);
    yield* sql`
      DELETE FROM activity_full_outputs
      WHERE thread_id = ${input.threadId}
        AND activity_id NOT IN (SELECT value FROM json_each(${retainedJson}))
    `.pipe(
      Effect.mapError(
        toPersistenceSqlError("ActivityFullOutputRepository.retainActivityIds:query"),
      ),
    );
  });

  const copyForFork: ActivityFullOutputRepositoryShape["copyForFork"] = Effect.fn(
    "ActivityFullOutputRepository.copyForFork",
  )(function* (input) {
    if (input.activityIdPairs.length === 0) {
      return;
    }
    for (const pair of input.activityIdPairs) {
      yield* sql`
        INSERT OR REPLACE INTO activity_full_outputs (
          thread_id,
          activity_id,
          content_format,
          encoding,
          content_blob,
          uncompressed_bytes,
          truncated,
          created_at,
          updated_at,
          compressed_at
        )
        SELECT
          ${input.targetThreadId},
          ${pair.targetActivityId},
          content_format,
          encoding,
          content_blob,
          uncompressed_bytes,
          truncated,
          created_at,
          updated_at,
          compressed_at
        FROM activity_full_outputs
        WHERE thread_id = ${input.sourceThreadId}
          AND activity_id = ${pair.sourceActivityId}
      `.pipe(
        Effect.mapError(toPersistenceSqlError("ActivityFullOutputRepository.copyForFork:query")),
      );
    }
  });

  const compressOlderThan: ActivityFullOutputRepositoryShape["compressOlderThan"] = Effect.fn(
    "ActivityFullOutputRepository.compressOlderThan",
  )(function* (
    input: CompressActivityFullOutputsInput,
  ): Effect.fn.Return<
    CompressActivityFullOutputsResult,
    import("../Errors.ts").ProjectionRepositoryError
  > {
    const limit = Math.max(1, Math.min(500, Math.floor(input.limit)));
    const rows = yield* sql<UncompressedOutputCandidateRow>`
      SELECT
        thread_id AS "threadId",
        activity_id AS "activityId",
        encoding,
        content_blob AS "contentBlob"
      FROM activity_full_outputs
      WHERE compressed_at IS NULL
        AND updated_at <= ${input.olderThanIso}
      ORDER BY updated_at ASC
      LIMIT ${limit}
    `.pipe(
      Effect.mapError(
        toPersistenceSqlError("ActivityFullOutputRepository.compressOlderThan:select"),
      ),
    );

    if (rows.length === 0) {
      return { scannedRows: 0, compressedRows: 0, skippedRows: 0, bytesSaved: 0 };
    }

    let compressedRows = 0;
    let skippedRows = 0;
    let bytesSaved = 0;

    for (const row of rows) {
      const rawBytes = toUint8Array(row.contentBlob);
      if (row.encoding !== "utf8") {
        yield* sql`
          UPDATE activity_full_outputs
          SET compressed_at = ${input.nowIso}
          WHERE thread_id = ${row.threadId}
            AND activity_id = ${row.activityId}
            AND compressed_at IS NULL
        `.pipe(
          Effect.mapError(
            toPersistenceSqlError("ActivityFullOutputRepository.compressOlderThan:mark"),
          ),
        );
        skippedRows += 1;
        continue;
      }

      const gzipped = yield* Effect.try({
        try: () => new Uint8Array(NodeZlib.gzipSync(rawBytes, { level: 6 })),
        catch: (cause) =>
          new PersistenceDecodeError({
            operation: "ActivityFullOutputRepository.compressOlderThan:gzip",
            issue: "Could not compress the stored activity",
            cause,
          }),
      });

      if (gzipped.byteLength < rawBytes.byteLength) {
        yield* sql`
          UPDATE activity_full_outputs
          SET
            encoding = 'gzip',
            content_blob = ${gzipped},
            compressed_at = ${input.nowIso}
          WHERE thread_id = ${row.threadId}
            AND activity_id = ${row.activityId}
            AND encoding = 'utf8'
            AND compressed_at IS NULL
        `.pipe(
          Effect.mapError(
            toPersistenceSqlError("ActivityFullOutputRepository.compressOlderThan:update"),
          ),
        );
        compressedRows += 1;
        bytesSaved += rawBytes.byteLength - gzipped.byteLength;
      } else {
        // Tiny or incompressible payload: stamp compressed_at so future sweeps skip it.
        yield* sql`
          UPDATE activity_full_outputs
          SET compressed_at = ${input.nowIso}
          WHERE thread_id = ${row.threadId}
            AND activity_id = ${row.activityId}
            AND compressed_at IS NULL
        `.pipe(
          Effect.mapError(
            toPersistenceSqlError("ActivityFullOutputRepository.compressOlderThan:skip"),
          ),
        );
        skippedRows += 1;
      }
    }

    return {
      scannedRows: rows.length,
      compressedRows,
      skippedRows,
      bytesSaved,
    };
  });

  return ActivityFullOutputRepository.of({
    upsert,
    get,
    deleteByThreadId,
    retainActivityIds,
    copyForFork,
    compressOlderThan,
  });
});

export const ActivityFullOutputRepositoryLive = Layer.effect(
  ActivityFullOutputRepository,
  makeActivityFullOutputRepository,
);
