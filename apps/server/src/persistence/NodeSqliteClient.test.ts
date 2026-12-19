import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as SqliteClient from "./NodeSqliteClient.ts";

const layer = it.layer(SqliteClient.layerMemory());

layer("NodeSqliteClient", (it) => {
  it.effect("retries preparing a query after the missing schema becomes available", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const select = sql<{ name: string }>`SELECT name FROM created_after_prepare_failure`;
      const error = yield* select.pipe(Effect.flip);
      assert.equal(error._tag, "SqlError");
      assert.equal(error.reason.operation, "prepare");

      yield* sql`CREATE TABLE created_after_prepare_failure(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO created_after_prepare_failure VALUES ('recovered')`;
      assert.deepEqual(yield* select, [{ name: "recovered" }]);
      assert.deepEqual(yield* select.values, [["recovered"]]);
    }),
  );

  it.effect("runs prepared queries and returns positional values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`CREATE TABLE entries(id INTEGER PRIMARY KEY, name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries(name) VALUES (${"alpha"}), (${"beta"})`;

      const rows = yield* sql<{ readonly id: number; readonly name: string }>`
      SELECT id, name FROM entries ORDER BY id
    `;
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.name, "alpha");
      assert.equal(rows[1]?.name, "beta");

      const values = yield* sql`SELECT id, name FROM entries ORDER BY id`.values;
      assert.equal(values.length, 2);
      assert.equal(values[0]?.[1], "alpha");
      assert.equal(values[1]?.[1], "beta");

      const unpreparedValues = yield* sql`SELECT id, name FROM entries ORDER BY id`
        .valuesUnprepared;
      assert.deepEqual(unpreparedValues, values);
    }),
  );

  it.effect("returns a typed failure when an unprepared statement cannot be prepared", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const error = yield* Effect.flip(sql.unsafe("SELECT FROM").unprepared);

      assert.equal(error._tag, "SqlError");
      assert.equal(error.reason.operation, "prepare");
    }),
  );

  it.effect("preserves the SQLite error when a full database rolls back automatically", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE capacity_entries(value BLOB)`;
      yield* sql`PRAGMA max_page_count = 3`;

      const error = yield* sql
        .withTransaction(sql`INSERT INTO capacity_entries VALUES (zeroblob(65536))`)
        .pipe(
          Effect.flip,
          Effect.ensuring(sql`PRAGMA max_page_count = 1073741823`.pipe(Effect.orDie)),
        );
      assert.equal(error.reason.operation, "execute");
      assert.match(String(error.reason.cause), /database or disk is full/);
      assert.deepEqual(yield* sql.withTransaction(sql`SELECT value FROM capacity_entries`), []);
    }),
  );

  it.effect("rolls back a failed nested transaction without discarding outer writes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE savepoint_entries(value TEXT)`;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO savepoint_entries VALUES ('outer')`;
          yield* sql
            .withTransaction(
              sql`INSERT INTO savepoint_entries VALUES ('nested')`.pipe(
                Effect.andThen(Effect.fail("discard nested")),
              ),
            )
            .pipe(Effect.flip);
          yield* sql.withTransaction(sql`INSERT INTO savepoint_entries VALUES ('next nested')`);
        }),
      );
      assert.deepEqual(yield* sql`SELECT value FROM savepoint_entries ORDER BY rowid`, [
        { value: "outer" },
        { value: "next nested" },
      ]);
    }),
  );

  it.effect("rolls back a failed commit before returning the connection", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* sql`CREATE TABLE parents(id INTEGER PRIMARY KEY)`;
      yield* sql`CREATE TABLE children(parent INTEGER REFERENCES parents(id)
        DEFERRABLE INITIALLY DEFERRED)`;

      const error = yield* Effect.flip(sql.withTransaction(sql`INSERT INTO children VALUES (1)`));
      assert.match(String(error.reason.cause), /FOREIGN KEY constraint failed/);
      assert.deepEqual(yield* sql.withTransaction(sql`SELECT parent FROM children`), []);
    }),
  );
});

it.effect("returns a typed failure when the database cannot be opened", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      Layer.build(SqliteClient.layer({ filename: "\0" })).pipe(Effect.scoped),
    );

    assert.equal(error._tag, "SqlError");
    assert.equal(error.reason.operation, "open");
  }),
);

it.effect(
  "recovers a prepared query immediately after an exclusive database lock is released",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-prepare-" });
      const filename = path.join(directory, "state.sqlite");
      const blocker = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
        (database) => Effect.sync(() => database.close()),
      );
      yield* Effect.sync(() => {
        blocker.exec("CREATE TABLE entries(value TEXT); INSERT INTO entries VALUES ('retained')");
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* Effect.sync(() => blocker.exec("BEGIN EXCLUSIVE"));
        const select = sql`SELECT value FROM entries`;
        const error = yield* select.values.pipe(Effect.flip);
        assert.equal(error._tag, "SqlError");
        assert.equal(error.reason.operation, "prepare");
        yield* Effect.sync(() => blocker.exec("ROLLBACK"));
        assert.deepEqual(yield* select.values, [["retained"]]);
        assert.deepEqual(yield* select, [{ value: "retained" }]);
      }).pipe(Effect.provide(SqliteClient.layer({ filename })));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "acquires the write lock at transaction start (BEGIN IMMEDIATE) so concurrent WAL writers cannot cause SQLITE_BUSY_SNAPSHOT upgrades",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-wal-tx-" });
      const filename = path.join(directory, "state.sqlite");
      const peer = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(filename, { timeout: 0 })),
        (database) => Effect.sync(() => database.close()),
      );
      yield* Effect.sync(() => {
        peer.exec(
          "PRAGMA journal_mode = WAL; CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL); INSERT INTO notes VALUES (1, 'initial');",
        );
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA busy_timeout = 5000`;
        yield* sql`PRAGMA journal_mode = WAL`;

        yield* sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ readonly body: string }>`SELECT body FROM notes WHERE id = 1`;
            assert.deepEqual(rows, [{ body: "initial" }]);

            // Because withTransaction opens with BEGIN IMMEDIATE, a peer connection with
            // timeout=0 cannot slip a write in between SELECT and UPDATE and trigger
            // SQLITE_BUSY_SNAPSHOT ("database is locked") on our subsequent UPDATE.
            let peerBlocked = false;
            try {
              peer.exec("UPDATE notes SET body = 'peer' WHERE id = 1");
            } catch (error) {
              peerBlocked = /database is locked/i.test(String(error));
            }
            assert.isTrue(peerBlocked);

            yield* sql`UPDATE notes SET body = 'server' WHERE id = 1`;
          }),
        );

        assert.deepEqual(
          yield* sql<{ readonly body: string }>`SELECT body FROM notes WHERE id = 1`,
          [{ body: "server" }],
        );
      }).pipe(Effect.provide(SqliteClient.layer({ filename })));
    }).pipe(Effect.provide(NodeServices.layer)),
);
