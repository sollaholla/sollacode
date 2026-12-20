// @effect-diagnostics nodeBuiltinImport:off - file sizes are read with node:fs/promises like DatabaseCompaction's.
import * as NodeFSP from "node:fs/promises";

import type { DatabaseAutoVacuum } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type {
  CompactionConnection,
  CompactionSqlite,
  CompactionSqliteError,
  SqliteRow,
} from "./DatabaseCompactionWorker.ts";

/**
 * Returning free space to the disk while the server runs, without removing a
 * single row.
 *
 * Two things only:
 *
 *  - `PRAGMA incremental_vacuum(n)` on a database whose auto_vacuum is
 *    INCREMENTAL (a compaction switches it; see DatabaseCompaction.ts). Each
 *    call is one ordinary write transaction that moves up to n pages from the
 *    end of the file into free slots and truncates the tail, so a crash at any
 *    point rolls back to the last committed batch. Batches are sized to hold
 *    the write lock for about BATCH_TARGET_MS, with a pause between them so
 *    the server's own commits (which wait on the lock with a busy timeout on
 *    the main thread) are never held up for long.
 *  - `PRAGMA wal_checkpoint(TRUNCATE)`, which folds the write-ahead log into
 *    the database and cuts it back to zero bytes.
 *
 * Every statement runs on a connection inside a worker thread, so a slow
 * disk never blocks the event loop. A run stops at its time budget and
 * reports what is left; nothing is retried on its own.
 */

const AUTO_VACUUM_MODES: ReadonlyArray<DatabaseAutoVacuum> = ["none", "full", "incremental"];

/** Aim for write locks about this long: well inside one frame of UI latency budgets. */
const BATCH_TARGET_MS = 25;
const MIN_BATCH_PAGES = 32;
const MAX_BATCH_PAGES = 4_096;
const FIRST_BATCH_PAGES = 256;

/** How long the reclaim connection waits for the server's lock before it stops early. */
const RECLAIM_BUSY_TIMEOUT_MS = 1_000;
const CHECKPOINT_BUSY_TIMEOUT_MS = 100;

export interface ReclaimDatabaseInput {
  readonly dbPath: string;
  readonly sqlite: CompactionSqlite;
  /** No new batch starts after this long. */
  readonly budget: Duration.Input;
  /** Pause between batches, so other writers get the lock. */
  readonly pause?: Duration.Input;
  /** Stop after returning this many pages (the idle pass uses it to stay small). */
  readonly maxPages?: number;
}

export interface ReclaimDatabaseOutcome {
  readonly autoVacuum: DatabaseAutoVacuum;
  readonly pageSize: number;
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly reclaimedPages: number;
  readonly remainingFreePages: number;
  /** Every free page was returned (always true when auto_vacuum is not incremental and nothing was attempted). */
  readonly complete: boolean;
  readonly walTruncated: boolean;
}

const fileSize = (path: string) =>
  Effect.tryPromise(() => NodeFSP.stat(path)).pipe(
    Effect.map((info) => info.size),
    Effect.orElseSucceed(() => 0),
  );

const onDiskBytes = (dbPath: string) =>
  Effect.all([fileSize(dbPath), fileSize(`${dbPath}-wal`)]).pipe(
    Effect.map(([file, wal]) => file + wal),
  );

const numberField = (row: SqliteRow | undefined, field: string): number => {
  const value = row?.[field];
  return typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : 0;
};

const pragmaNumber = (connection: CompactionConnection, name: string) =>
  connection.all(`PRAGMA ${name}`).pipe(Effect.map((rows) => numberField(rows[0], name)));

const isLockContention = (error: CompactionSqliteError) => /busy|locked/i.test(error.detail);

/** The next batch size: grow while batches are quick, shrink when one ran long. */
export function nextBatchPages(current: number, elapsedMs: number): number {
  if (elapsedMs < BATCH_TARGET_MS / 2) return Math.min(MAX_BATCH_PAGES, current * 2);
  if (elapsedMs > BATCH_TARGET_MS * 2) return Math.max(MIN_BATCH_PAGES, Math.floor(current / 2));
  return current;
}

export const readAutoVacuum = (connection: CompactionConnection) =>
  pragmaNumber(connection, "auto_vacuum").pipe(
    Effect.map((mode): DatabaseAutoVacuum => AUTO_VACUUM_MODES[mode] ?? "none"),
  );

/**
 * Checkpoints and truncates the WAL and, when the database is incremental,
 * returns free pages within the budget. Lock contention with the server ends
 * the run early as incomplete; other SQLite errors fail it.
 */
export const reclaimDatabaseSpace = Effect.fn("DatabaseReclaim.reclaim")(function* (
  input: ReclaimDatabaseInput,
) {
  const beforeBytes = yield* onDiskBytes(input.dbPath);
  const connection = yield* input.sqlite.open(input.dbPath);
  return yield* Effect.gen(function* () {
    yield* connection.exec(`PRAGMA busy_timeout = ${RECLAIM_BUSY_TIMEOUT_MS}`);
    // As the server's own connection: WAL commits are durable at checkpoints,
    // and a crash still leaves the last committed batch.
    yield* connection.exec("PRAGMA synchronous = NORMAL");
    const autoVacuum = yield* readAutoVacuum(connection);
    const pageSize = Math.max(1, yield* pragmaNumber(connection, "page_size"));
    const startFree = yield* pragmaNumber(connection, "freelist_count");
    let free = startFree;
    let stoppedByLock = false;

    if (autoVacuum === "incremental" && free > 0) {
      const budgetMs = Duration.toMillis(Duration.fromInputUnsafe(input.budget));
      const pause = Duration.fromInputUnsafe(input.pause ?? Duration.millis(20));
      const maxPages = input.maxPages ?? Number.POSITIVE_INFINITY;
      const startedAt = yield* Clock.currentTimeMillis;
      let batch = FIRST_BATCH_PAGES;
      while (free > 0 && startFree - free < maxPages) {
        if ((yield* Clock.currentTimeMillis) - startedAt >= budgetMs) break;
        const pages = Math.min(batch, maxPages - (startFree - free));
        const batchStartedAt = yield* Clock.currentTimeMillis;
        const ran = yield* connection.exec(`PRAGMA incremental_vacuum(${pages})`).pipe(
          Effect.as(true),
          Effect.catchIf(isLockContention, () => Effect.succeed(false)),
        );
        if (!ran) {
          stoppedByLock = true;
          break;
        }
        batch = nextBatchPages(batch, (yield* Clock.currentTimeMillis) - batchStartedAt);
        free = yield* pragmaNumber(connection, "freelist_count");
        yield* Effect.sleep(pause);
      }
    }

    // A reader on an old snapshot (or the server's own write in progress) keeps
    // TRUNCATE from finishing; that is reported, not retried. The short wait
    // matters: while it waits on readers it holds the write lock, and the
    // server's next commit waits on the main thread behind it.
    yield* connection.exec(`PRAGMA busy_timeout = ${CHECKPOINT_BUSY_TIMEOUT_MS}`);
    const checkpoint = yield* connection.all("PRAGMA wal_checkpoint(TRUNCATE)").pipe(
      Effect.map((rows) => numberField(rows[0], "busy") === 0),
      Effect.catchIf(isLockContention, () => Effect.succeed(false)),
    );
    yield* connection.close;

    const remainingFreePages = free;
    return {
      autoVacuum,
      pageSize,
      beforeBytes,
      afterBytes: yield* onDiskBytes(input.dbPath),
      reclaimedPages: Math.max(0, startFree - free),
      remainingFreePages,
      complete: autoVacuum !== "incremental" || (remainingFreePages === 0 && !stoppedByLock),
      walTruncated: checkpoint,
    } satisfies ReclaimDatabaseOutcome;
  }).pipe(Effect.ensuring(connection.close.pipe(Effect.ignore)));
});
