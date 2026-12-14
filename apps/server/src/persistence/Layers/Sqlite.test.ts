// @effect-diagnostics nodeBuiltinImport:off - scratch database files are created and inspected directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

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
});
