// @effect-diagnostics nodeBuiltinImport:off - scratch databases are built and inspected directly with node:sqlite, and a child process is killed mid-reclaim.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";

import {
  type CompactionConnection,
  type CompactionSqlite,
  makeWorkerSqlite,
} from "./DatabaseCompactionWorker.ts";
import { nextBatchPages, reclaimDatabaseSpace } from "./DatabaseReclaim.ts";

const scratch: string[] = [];
const held: NodeSqlite.DatabaseSync[] = [];

afterEach(() => {
  for (const connection of held.splice(0)) connection.close();
  for (const directory of scratch.splice(0))
    NodeFS.rmSync(directory, { recursive: true, force: true });
});

function scratchPath(): string {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-db-reclaim-"));
  scratch.push(directory);
  return NodePath.join(directory, "state.sqlite");
}

/**
 * A WAL database with history tables, two thirds of whose payload rows are
 * deleted (as a deleted chat leaves behind) so most of the file is free pages.
 */
function buildFixture(
  dbPath: string,
  autoVacuum: "NONE" | "INCREMENTAL",
  rows = 3_000,
): NodeSqlite.DatabaseSync {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec(`
    PRAGMA auto_vacuum = ${autoVacuum};
    PRAGMA journal_mode = WAL;
    CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, stream_id TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE INDEX idx_events_stream ON orchestration_events(stream_id, sequence);
    CREATE TABLE projection_thread_activities (activity_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE TABLE projection_thread_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, text TEXT NOT NULL);
  `);
  const event = db.prepare(
    "INSERT INTO orchestration_events (stream_id, payload_json) VALUES (?, ?)",
  );
  const activity = db.prepare(
    "INSERT INTO projection_thread_activities (activity_id, thread_id, payload_json) VALUES (?, ?, ?)",
  );
  const message = db.prepare(
    "INSERT INTO projection_thread_messages (message_id, thread_id, text) VALUES (?, ?, ?)",
  );
  db.exec("BEGIN");
  for (let index = 0; index < rows; index += 1) {
    const thread = index % 3 === 0 ? "thread-kept" : "thread-deleted";
    event.run(thread, `{"n":${index},"t":"${"e".repeat(2_000)}"}`);
    activity.run(`a-${index}`, thread, `{"n":${index},"t":"${"a".repeat(3_000)}"}`);
    message.run(`m-${index}`, thread, `message ${index}`);
  }
  db.exec("COMMIT");
  for (const table of [
    "orchestration_events",
    "projection_thread_activities",
    "projection_thread_messages",
  ]) {
    const column = table === "orchestration_events" ? "stream_id" : "thread_id";
    db.exec(`DELETE FROM ${table} WHERE ${column} = 'thread-deleted'`);
  }
  return db;
}

/** Row count and a hash of every row, per table: what a reclaim must never change. */
function historyFingerprint(dbPath: string) {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = (
      db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    return Object.fromEntries(
      tables.map((table) => {
        const hash = NodeCrypto.createHash("sha256");
        let count = 0;
        for (const row of db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).iterate()) {
          hash.update(JSON.stringify(row));
          count += 1;
        }
        return [table, { count, hash: hash.digest("hex") }];
      }),
    );
  } finally {
    db.close();
  }
}

function pragma(dbPath: string, name: string): unknown {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    return (db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[name];
  } finally {
    db.close();
  }
}

/**
 * The worker SQLite, with a hook called after each `incremental_vacuum`
 * batch commits, so tests can act at an exact point in a run.
 */
const observedSqlite = (afterBatch: (batches: number) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const sqlite = yield* makeWorkerSqlite;
    let batches = 0;
    return {
      open: (path: string) =>
        Effect.map(
          sqlite.open(path),
          (connection): CompactionConnection => ({
            ...connection,
            exec: (sql) =>
              connection
                .exec(sql)
                .pipe(
                  Effect.tap(() =>
                    sql.startsWith("PRAGMA incremental_vacuum")
                      ? Effect.suspend(() => afterBatch(++batches))
                      : Effect.void,
                  ),
                ),
          }),
        ),
    } satisfies CompactionSqlite;
  });

const reclaim = (
  dbPath: string,
  options: { budgetMs?: number; afterBatch?: (batches: number) => Effect.Effect<void> } = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sqlite = yield* observedSqlite(options.afterBatch ?? (() => Effect.void));
      return yield* reclaimDatabaseSpace({
        dbPath,
        sqlite,
        budget: `${options.budgetMs ?? 30_000} millis`,
        pause: "1 millis",
      });
    }),
  );

describe("reclaimDatabaseSpace", () => {
  it.live("shrinks an incremental database with many free pages and keeps every history row", () =>
    Effect.gen(function* () {
      const dbPath = scratchPath();
      // Stays open like the server's own connection does.
      held.push(buildFixture(dbPath, "INCREMENTAL"));
      const before = historyFingerprint(dbPath);
      const freeBefore = pragma(dbPath, "freelist_count") as number;
      expect(freeBefore).toBeGreaterThan(1_000);
      const sizeBefore = NodeFS.statSync(dbPath).size + NodeFS.statSync(`${dbPath}-wal`).size;

      const outcome = yield* reclaim(dbPath);

      expect(outcome).toMatchObject({
        autoVacuum: "incremental",
        reclaimedPages: freeBefore,
        remainingFreePages: 0,
        complete: true,
        walTruncated: true,
      });
      expect(outcome.beforeBytes).toBe(sizeBefore);
      expect(outcome.afterBytes).toBeLessThan(sizeBefore / 2);
      expect(NodeFS.statSync(`${dbPath}-wal`).size).toBe(0);
      expect(historyFingerprint(dbPath)).toEqual(before);
      expect(pragma(dbPath, "quick_check")).toBe("ok");
    }),
  );

  it.live("only truncates the write-ahead log on a database without incremental vacuum", () =>
    Effect.gen(function* () {
      const dbPath = scratchPath();
      held.push(buildFixture(dbPath, "NONE"));
      const before = historyFingerprint(dbPath);
      const freeBefore = pragma(dbPath, "freelist_count") as number;

      const outcome = yield* reclaim(dbPath);

      expect(outcome).toMatchObject({
        autoVacuum: "none",
        reclaimedPages: 0,
        remainingFreePages: freeBefore,
        walTruncated: true,
      });
      expect(NodeFS.statSync(`${dbPath}-wal`).size).toBe(0);
      expect(historyFingerprint(dbPath)).toEqual(before);
    }),
  );

  it.live("stops at its time budget and reports what is left", () =>
    Effect.gen(function* () {
      const dbPath = scratchPath();
      held.push(buildFixture(dbPath, "INCREMENTAL"));
      const freeBefore = pragma(dbPath, "freelist_count") as number;

      const outcome = yield* reclaim(dbPath, { budgetMs: 0 });

      expect(outcome).toMatchObject({
        reclaimedPages: 0,
        remainingFreePages: freeBefore,
        complete: false,
      });
    }),
  );

  it.live("leaves a consistent database when the run is interrupted part way", () =>
    Effect.gen(function* () {
      const dbPath = scratchPath();
      held.push(buildFixture(dbPath, "INCREMENTAL", 6_000));
      const before = historyFingerprint(dbPath);
      const freeBefore = pragma(dbPath, "freelist_count") as number;

      const twoBatchesDone = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        reclaim(dbPath, {
          afterBatch: (batches) =>
            batches === 2 ? Deferred.succeed(twoBatchesDone, undefined) : Effect.void,
        }),
      );
      // Stop it after two batches have committed, with free pages left.
      yield* Deferred.await(twoBatchesDone);
      yield* Fiber.interrupt(fiber);

      expect(pragma(dbPath, "quick_check")).toBe("ok");
      expect(historyFingerprint(dbPath)).toEqual(before);
      const freeAfterInterrupt = pragma(dbPath, "freelist_count") as number;
      expect(freeAfterInterrupt).toBeLessThan(freeBefore);
      expect(freeAfterInterrupt).toBeGreaterThan(0);
      // A later run finishes the job.
      const outcome = yield* reclaim(dbPath);
      expect(outcome.remainingFreePages).toBe(0);
      expect(historyFingerprint(dbPath)).toEqual(before);
    }),
  );

  it.live("keeps every row the server writes while a reclaim runs", () =>
    Effect.gen(function* () {
      const dbPath = scratchPath();
      // The server's connection: it keeps writing between the reclaim's batches.
      const server = buildFixture(dbPath, "INCREMENTAL", 6_000);
      held.push(server);
      server.exec("PRAGMA busy_timeout = 5000");
      server.exec("CREATE TABLE live_writes (n INTEGER PRIMARY KEY, body TEXT NOT NULL)");
      const insert = server.prepare("INSERT INTO live_writes (n, body) VALUES (?, ?)");
      let written = 0;
      // A writer fiber commits while the worker's batches run, so the two
      // connections really contend for the write lock.
      const writer = yield* Effect.forkChild(
        Effect.forever(
          Effect.sync(() => {
            insert.run(written, "w".repeat(3_000));
            written += 1;
          }).pipe(Effect.andThen(Effect.sleep("1 millis"))),
        ),
      );
      const outcome = yield* reclaim(dbPath);
      yield* Fiber.interrupt(writer);

      expect(written).toBeGreaterThan(1);
      const count = server.prepare("SELECT count(*) AS n FROM live_writes").get() as { n: number };
      expect(count.n).toBe(written);
      expect(outcome.reclaimedPages).toBeGreaterThan(0);
      expect(pragma(dbPath, "quick_check")).toBe("ok");
    }),
  );

  it("survives the process being killed mid-reclaim", async () => {
    const dbPath = scratchPath();
    buildFixture(dbPath, "INCREMENTAL", 6_000).close();
    const before = historyFingerprint(dbPath);
    const freeBefore = pragma(dbPath, "freelist_count") as number;

    // The same statements the reclaim runs, one page per transaction with
    // full syncs, so the kill lands between or inside commits.
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(process.argv[1]);
         db.exec("PRAGMA busy_timeout = 1000; PRAGMA synchronous = FULL");
         for (;;) { db.exec("PRAGMA incremental_vacuum(1)"); process.stdout.write("."); }`,
        dbPath,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let batches = 0;
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        batches += chunk.length;
        if (batches >= 50) resolve();
      });
      child.on("exit", () => reject(new Error("the reclaim child exited before it was killed")));
    });
    child.removeAllListeners("exit");
    const exited = new Promise((resolve) => child.on("exit", resolve));
    child.kill("SIGKILL");
    await exited;

    const freeAfterKill = pragma(dbPath, "freelist_count") as number;
    expect(freeAfterKill).toBeLessThan(freeBefore);
    expect(freeAfterKill).toBeGreaterThan(0);
    expect(pragma(dbPath, "quick_check")).toBe("ok");
    expect(historyFingerprint(dbPath)).toEqual(before);
  });
});

describe("nextBatchPages", () => {
  it("grows quick batches, shrinks slow ones, and stays within bounds", () => {
    expect(nextBatchPages(256, 2)).toBe(512);
    expect(nextBatchPages(4_096, 1)).toBe(4_096);
    expect(nextBatchPages(256, 25)).toBe(256);
    expect(nextBatchPages(256, 200)).toBe(128);
    expect(nextBatchPages(32, 500)).toBe(32);
  });
});
