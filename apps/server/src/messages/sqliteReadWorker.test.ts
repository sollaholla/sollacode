// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterAll, describe, expect, it } from "@effect/vitest";

import { querySqliteReadOnly, terminateSqliteReadWorker } from "./sqliteReadWorker.ts";

describe("sqliteReadWorker", () => {
  const tempDirs: Array<string> = [];

  afterAll(async () => {
    await terminateSqliteReadWorker();
    await Promise.all(
      tempDirs.map((dir) =>
        NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined),
      ),
    );
  });

  it("runs batched read-only queries off the main thread and preserves blobs", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-worker-"));
    tempDirs.push(dir);
    const dbPath = NodePath.join(dir, "sample.db");
    const db = new NodeSqlite.DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, style INTEGER, chat_identifier TEXT);
        CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER);
        CREATE TABLE blobs (id INTEGER PRIMARY KEY, label TEXT, payload BLOB);
        INSERT INTO chat (ROWID, guid, style, chat_identifier) VALUES (1, 'iMessage;-;+15550100', 45, '+15550100');
        INSERT INTO chat (ROWID, guid, style, chat_identifier) VALUES (2, 'iMessage;-;+15550101', 45, '+15550101');
        INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (1, 10, 700000000000000000);
        INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (1, 11, 750000000000000000);
        INSERT INTO blobs (id, label, payload) VALUES (1, 'hello', X'deadbeef');
      `);
    } finally {
      db.close();
    }

    const unixMs = (column: string) =>
      `(CASE WHEN abs(${column}) > 100000000000000 THEN ${column} / 1000000 ELSE ${column} * 1000 END + 978307200000)`;

    const [chatRows, blobRows, optionalMissingRows] = await querySqliteReadOnly(dbPath, [
      {
        sql: `SELECT c.guid AS guid, COALESCE(${unixMs("latest.maxDate")}, 0) AS lastDate
              FROM chat c
              LEFT JOIN (
                SELECT chat_id, MAX(message_date) AS maxDate
                FROM chat_message_join
                GROUP BY chat_id
              ) latest ON latest.chat_id = c.ROWID
              WHERE c.style = 45
              ORDER BY c.ROWID`,
      },
      {
        sql: "SELECT label, payload FROM blobs WHERE id = ?",
        params: [1],
      },
      {
        sql: "SELECT * FROM table_that_does_not_exist",
        ignoreError: true,
      },
    ]);

    expect(chatRows).toEqual([
      { guid: "iMessage;-;+15550100", lastDate: 750_000_000_000 + 978_307_200_000 },
      { guid: "iMessage;-;+15550101", lastDate: 0 },
    ]);
    expect(blobRows).toHaveLength(1);
    expect(blobRows?.[0]?.["label"]).toBe("hello");
    const payload = blobRows?.[0]?.["payload"];
    expect(payload).toBeInstanceOf(Uint8Array);
    expect([...(payload instanceof Uint8Array ? payload : [])]).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(optionalMissingRows).toEqual([]);
  });

  it("rejects with the SQLite error when opening a missing database or running bad SQL", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-worker-err-"));
    tempDirs.push(dir);
    await expect(
      querySqliteReadOnly(NodePath.join(dir, "missing.db"), [{ sql: "SELECT 1" }]),
    ).rejects.toThrow(/unable to open|no such file|failed/i);
  });
});
