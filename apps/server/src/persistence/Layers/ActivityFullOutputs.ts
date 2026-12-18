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

  const MAX_ACTIVITY_OUTPUT_UNCOMPRESSED_BYTES = ACTIVITY_FULL_OUTPUT_MAX_CHARS * 4;
  const gunzipAsync = (rawBytes: Uint8Array): Effect.Effect<Uint8Array, PersistenceDecodeError> =>
    Effect.callback<Uint8Array, PersistenceDecodeError>((resume) => {
      NodeZlib.gunzip(
        rawBytes,
        { maxOutputLength: MAX_ACTIVITY_OUTPUT_UNCOMPRESSED_BYTES },
        (cause, result) => {
          if (cause !== null) {
            resume(
              Effect.fail(
                new PersistenceDecodeError({
                  operation: "ActivityFullOutputRepository.get:decompress",
                  issue: "Could not decompress the stored activity",
                  cause,
                }),
              ),
            );
            return;
          }
          resume(
            Effect.succeed(new Uint8Array(result.buffer, result.byteOffset, result.byteLength)),
          );
        },
      );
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
    const plainBytes = compressed ? yield* gunzipAsync(rawBytes) : rawBytes;
    const decodedText = Buffer.from(plainBytes).toString("utf8");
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
    yield* sql
      .withTransaction(
        Effect.forEach(
          input.activityIdPairs,
          (pair) => sql`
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
          `,
          { discard: true },
        ),
      )
      .pipe(
        Effect.mapError(toPersistenceSqlError("ActivityFullOutputRepository.copyForFork:query")),
      );
  });

  const COMPRESS_TRANSACTION_BATCH_SIZE = 32;
  const gzipAsync = (rawBytes: Uint8Array): Effect.Effect<Uint8Array, PersistenceDecodeError> =>
    Effect.callback<Uint8Array, PersistenceDecodeError>((resume) => {
      NodeZlib.gzip(rawBytes, { level: 6 }, (cause, result) => {
        if (cause !== null) {
          resume(
            Effect.fail(
              new PersistenceDecodeError({
                operation: "ActivityFullOutputRepository.compressOlderThan:gzip",
                issue: "Could not compress the stored activity",
                cause,
              }),
            ),
          );
          return;
        }
        resume(Effect.succeed(new Uint8Array(result.buffer, result.byteOffset, result.byteLength)));
      });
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

    for (let offset = 0; offset < rows.length; offset += COMPRESS_TRANSACTION_BATCH_SIZE) {
      const batch = rows.slice(offset, offset + COMPRESS_TRANSACTION_BATCH_SIZE);
      const prepared = yield* Effect.forEach(
        batch,
        (row) =>
          Effect.gen(function* () {
            if (row.encoding !== "utf8") {
              return { kind: "mark" as const, row };
            }
            const rawBytes = toUint8Array(row.contentBlob);
            const gzipped = yield* gzipAsync(rawBytes);
            if (gzipped.byteLength < rawBytes.byteLength) {
              return {
                kind: "compress" as const,
                row,
                gzipped,
                savedBytes: rawBytes.byteLength - gzipped.byteLength,
              };
            }
            return { kind: "skip" as const, row };
          }),
        { concurrency: 4 },
      );

      yield* sql
        .withTransaction(
          Effect.forEach(
            prepared,
            (item) => {
              if (item.kind === "compress") {
                return sql`
                  UPDATE activity_full_outputs
                  SET
                    encoding = 'gzip',
                    content_blob = ${item.gzipped},
                    compressed_at = ${input.nowIso}
                  WHERE thread_id = ${item.row.threadId}
                    AND activity_id = ${item.row.activityId}
                    AND encoding = 'utf8'
                    AND compressed_at IS NULL
                `;
              }
              return sql`
                UPDATE activity_full_outputs
                SET compressed_at = ${input.nowIso}
                WHERE thread_id = ${item.row.threadId}
                  AND activity_id = ${item.row.activityId}
                  AND compressed_at IS NULL
              `;
            },
            { discard: true },
          ),
        )
        .pipe(
          Effect.mapError(
            toPersistenceSqlError("ActivityFullOutputRepository.compressOlderThan:update"),
          ),
        );

      for (const item of prepared) {
        if (item.kind === "compress") {
          compressedRows += 1;
          bytesSaved += item.savedBytes;
        } else {
          skippedRows += 1;
        }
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
