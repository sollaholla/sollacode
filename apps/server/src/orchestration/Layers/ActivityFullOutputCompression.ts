import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import { ActivityFullOutputRepositoryLive } from "../../persistence/Layers/ActivityFullOutputs.ts";
import {
  ACTIVITY_FULL_OUTPUT_COMPRESS_AFTER_MS,
  ActivityFullOutputRepository,
} from "../../persistence/Services/ActivityFullOutputs.ts";

/**
 * Periodic background gzip compression for old off-band activity outputs.
 *
 * Fresh outputs stay uncompressed (`utf8`) while a thread is active, then once
 * older than `olderThanMs` (default 24 h) are transparently compressed in small
 * throttled batches so SQLite I/O stays polite.
 */
export interface ActivityFullOutputCompressionOptions {
  /** Initial delay after server boot before the first pass runs. */
  readonly startDelayMs?: number;
  /** Interval between recurring sweeps. */
  readonly intervalMs?: number;
  /** Minimum age before an uncompressed output becomes eligible for gzip. */
  readonly olderThanMs?: number;
  /** Rows processed per SQLite batch. */
  readonly batchLimit?: number;
  /** Pause between batches within one sweep. */
  readonly batchPauseMs?: number;
}

const DEFAULT_START_DELAY_MS = 60_000;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_BATCH_LIMIT = 64;
const DEFAULT_BATCH_PAUSE_MS = 250;

export const runActivityFullOutputCompressionPass = Effect.fn(
  "runActivityFullOutputCompressionPass",
)(function* (
  options?: Pick<
    ActivityFullOutputCompressionOptions,
    "olderThanMs" | "batchLimit" | "batchPauseMs"
  >,
) {
  const repository = yield* ActivityFullOutputRepository;
  const olderThanMs = options?.olderThanMs ?? ACTIVITY_FULL_OUTPUT_COMPRESS_AFTER_MS;
  const batchLimit = options?.batchLimit ?? DEFAULT_BATCH_LIMIT;
  const batchPauseMs = options?.batchPauseMs ?? DEFAULT_BATCH_PAUSE_MS;

  const nowMs = yield* Clock.currentTimeMillis;
  const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
  const olderThanIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs - olderThanMs));

  let compressedRows = 0;
  let skippedRows = 0;
  let bytesSaved = 0;

  while (true) {
    const batch = yield* repository.compressOlderThan({
      olderThanIso,
      nowIso,
      limit: batchLimit,
    });
    compressedRows += batch.compressedRows;
    skippedRows += batch.skippedRows;
    bytesSaved += batch.bytesSaved;
    if (batch.scannedRows < batchLimit) {
      break;
    }
    if (batchPauseMs > 0) {
      yield* Effect.sleep(batchPauseMs);
    }
  }

  if (compressedRows > 0) {
    yield* Effect.logInfo("activity full outputs compressed", {
      compressedRows,
      skippedRows,
      bytesSaved,
    });
  }

  return { compressedRows, skippedRows, bytesSaved };
});

export const makeActivityFullOutputCompressionLive = (
  options?: ActivityFullOutputCompressionOptions,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const startDelayMs = options?.startDelayMs ?? DEFAULT_START_DELAY_MS;
      const intervalMs = options?.intervalMs ?? DEFAULT_INTERVAL_MS;
      const runPass = runActivityFullOutputCompressionPass(options).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("activity full output compression sweep failed", {
                cause: Cause.pretty(cause),
              }),
        ),
      );

      yield* Effect.sleep(startDelayMs).pipe(
        Effect.andThen(runPass),
        Effect.andThen(Effect.repeat(runPass, Schedule.spaced(Duration.millis(intervalMs)))),
        Effect.forkScoped,
      );
    }),
  ).pipe(Layer.provide(ActivityFullOutputRepositoryLive));

export const ActivityFullOutputCompressionLive = makeActivityFullOutputCompressionLive();
