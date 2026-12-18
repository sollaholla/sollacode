// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off - scratch database files and local startup HTTP probes are exercised directly.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/unstable/reactivity/Reactivity";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  answerRequestsWhileStarting,
  getStartupStage,
  setStartupStage,
} from "../../httpStartupResponder.ts";
import { makeWorkerSqliteClient } from "../SqliteMigrationWorker.ts";
import { makeSqlitePersistenceLive } from "./Sqlite.ts";

const scratch: string[] = [];
afterEach(() => {
  for (const directory of scratch.splice(0))
    NodeFS.rmSync(directory, { recursive: true, force: true });
});

const scratchPath = () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-setup-"));
  scratch.push(directory);
  return NodePath.join(directory, "state.sqlite");
};

const autoVacuumThroughServer = (dbPath: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ auto_vacuum: number }>`PRAGMA auto_vacuum`;
    return rows[0]?.auto_vacuum;
  }).pipe(
    Effect.provide(makeSqlitePersistenceLive(dbPath).pipe(Layer.provideMerge(NodeServices.layer))),
  );

describe("makeSqlitePersistenceLive", () => {
  it.effect("creates new databases with incremental auto-vacuum", () =>
    Effect.gen(function* () {
      expect(yield* autoVacuumThroughServer(scratchPath())).toBe(2);
    }),
  );

  it.effect("leaves an existing database's auto-vacuum and rows alone", () =>
    Effect.gen(function* () {
      const dbPath = scratchPath();
      const existing = new NodeSqlite.DatabaseSync(dbPath);
      existing.exec("CREATE TABLE kept (n INTEGER); INSERT INTO kept VALUES (1), (2), (3);");
      existing.close();

      expect(yield* autoVacuumThroughServer(dbPath)).toBe(0);
      const reopened = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      expect(reopened.prepare("SELECT count(*) AS n FROM kept").get()).toEqual({ n: 3 });
      reopened.close();
    }),
  );

  it.effect(
    "runs startup migrations in a worker thread without blocking HTTP 503 startup responses",
    () =>
      Effect.gen(function* () {
        const dbPath = scratchPath();
        const server = answerRequestsWhileStarting(NodeHttp.createServer());
        yield* Effect.promise(
          () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
        );
        const port = (server.address() as NodeNet.AddressInfo).port;
        const origin = `http://127.0.0.1:${port}`;
        const observedStages: Array<string | null> = [];

        try {
          // Run heavy CPU-bound SQLite work inside the worker SqlClient while
          // probing the main-thread startup responder concurrently.
          setStartupStage("running-migrations");
          const workerQuery = Effect.scoped(
            Effect.gen(function* () {
              const workerSql = yield* makeWorkerSqliteClient({ filename: dbPath });
              yield* workerSql.withTransaction(
                workerSql`
                  WITH RECURSIVE cnt(x) AS (
                    SELECT 1
                    UNION ALL
                    SELECT x + 1 FROM cnt WHERE x < 120000
                  )
                  SELECT sum(x) AS total FROM cnt
                `,
              );
            }).pipe(Effect.provide(Reactivity.layer)),
          );
          const fiber = yield* Effect.forkChild(workerQuery);
          const probeResponse = yield* Effect.promise(() => fetch(`${origin}/`));
          expect(probeResponse.status).toBe(503);
          observedStages.push(probeResponse.headers.get("x-solla-startup-stage"));
          yield* Fiber.join(fiber);
          setStartupStage(null);

          expect(observedStages).toEqual(["running-migrations"]);

          // Now run full startup migrations through makeSqlitePersistenceLive
          // and confirm the startup stage is cleared cleanly after completion.
          const count = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ readonly n: number }>`
              SELECT count(*) AS n FROM effect_sql_migrations
            `;
            return rows[0]?.n ?? 0;
          }).pipe(
            Effect.provide(
              makeSqlitePersistenceLive(dbPath).pipe(Layer.provideMerge(NodeServices.layer)),
            ),
          );
          expect(count).toBeGreaterThan(0);
          expect(getStartupStage()).toBeNull();
        } finally {
          setStartupStage(null);
          yield* Effect.promise(
            () => new Promise<void>((resolve) => server.close(() => resolve())),
          );
        }
      }),
  );
});
