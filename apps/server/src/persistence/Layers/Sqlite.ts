import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Reactivity from "effect/unstable/reactivity/Reactivity";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

import { clearStartupStage, setStartupStage } from "../../httpStartupResponder.ts";
import { hasPendingMigrations, runMigrations } from "../Migrations.ts";
import { makeWorkerSqliteClient } from "../SqliteMigrationWorker.ts";
import { ServerConfig } from "../../config.ts";

type RuntimeSqliteLayerConfig = {
  readonly filename: string;
  readonly spanAttributes?: Record<string, unknown>;
};

type Loader = {
  layer: (config: RuntimeSqliteLayerConfig) => Layer.Layer<SqlClient.SqlClient, SqlError>;
};
const defaultSqliteClientLoaders = {
  bun: () => import("@effect/sql-sqlite-bun/SqliteClient"),
  node: () => import("../NodeSqliteClient.ts"),
} satisfies Record<string, () => Promise<Loader>>;

const makeRuntimeSqliteLayer = Effect.fn("makeRuntimeSqliteLayer")(function* (
  config: RuntimeSqliteLayerConfig,
) {
  const runtime = process.versions.bun !== undefined ? "bun" : "node";
  const loader = defaultSqliteClientLoaders[runtime];
  const clientModule = yield* Effect.promise<Loader>(loader);
  return clientModule.layer(config);
}, Layer.unwrap);

const WAL_SIZE_LIMIT_BYTES = 32 * 1024 * 1024;

const applyConnectionPragmas = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    // Another process (the CLI, a second server) may hold the write lock
    // briefly; wait for it rather than fail with SQLITE_BUSY.
    yield* sql`PRAGMA busy_timeout = 5000;`;
    // Only takes effect on a new, empty database (existing ones switch when
    // compacted): free pages can then be returned to the disk while the
    // server runs. See DatabaseReclaim.ts.
    yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
    yield* sql`PRAGMA journal_mode = WAL;`;
    yield* sql`PRAGMA foreign_keys = ON;`;
    // node:sqlite is synchronous, and FULL fsyncs the WAL on every commit on
    // the main thread. Every provider event is its own commit, so a slow or
    // busy disk stalls the whole server. In WAL mode NORMAL only fsyncs at
    // checkpoints: it cannot corrupt the database and an app crash loses
    // nothing; an OS crash or power loss can roll back the newest commits.
    // (Upstream also sets checkpoint_fullfsync, but runs checkpoints on a
    // worker; here F_FULLFSYNC would stall the main thread at each one.)
    yield* sql`PRAGMA synchronous = NORMAL;`;
    // PASSIVE checkpoints never shrink the -wal file, so without a limit it
    // keeps its largest size until the last connection closes.
    yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
  });

const pragmaSetup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* applyConnectionPragmas(sql);
  }),
);

const setup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* applyConnectionPragmas(sql);
    yield* runMigrations();
  }),
);

/**
 * Runs pending schema migrations on a worker thread before the main-thread
 * `node:sqlite` client opens the file. Because `node:sqlite` is synchronous,
 * slow migrations (such as building full-table expression indexes on a
 * multi-gigabyte `state.sqlite`) would otherwise freeze the Node event loop
 * and prevent the startup HTTP responder from answering `503`.
 */
const runFileMigrationsInWorker = Effect.fn("runFileMigrationsInWorker")(function* (
  config: RuntimeSqliteLayerConfig,
) {
  yield* Effect.scoped(
    Effect.gen(function* () {
      const workerSql = yield* makeWorkerSqliteClient(config);
      yield* applyConnectionPragmas(workerSql);
      const pending = yield* hasPendingMigrations().pipe(
        Effect.provideService(SqlClient.SqlClient, workerSql),
      );
      if (!pending) return;

      setStartupStage("running-migrations");
      yield* runMigrations().pipe(
        Effect.provideService(SqlClient.SqlClient, workerSql),
        Effect.ensuring(Effect.sync(() => clearStartupStage("running-migrations"))),
      );
    }),
  ).pipe(Effect.provide(Reactivity.layer));
});

export const makeSqlitePersistenceLive = Effect.fn("makeSqlitePersistenceLive")(function* (
  dbPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });

  const config: RuntimeSqliteLayerConfig = {
    filename: dbPath,
    spanAttributes: {
      "db.name": path.basename(dbPath),
      "service.name": "t3-server",
    },
  };

  const useWorkerMigrations = process.versions.bun === undefined && dbPath !== ":memory:";
  if (useWorkerMigrations) {
    yield* runFileMigrationsInWorker(config);
  }

  return Layer.provideMerge(
    useWorkerMigrations ? pragmaSetup : setup,
    makeRuntimeSqliteLayer(config),
  );
}, Layer.unwrap);

export const SqlitePersistenceMemory = Layer.provideMerge(
  setup,
  makeRuntimeSqliteLayer({ filename: ":memory:" }),
);

export const layerConfig = Layer.unwrap(
  Effect.map(Effect.service(ServerConfig), ({ dbPath }) => makeSqlitePersistenceLive(dbPath)),
);
