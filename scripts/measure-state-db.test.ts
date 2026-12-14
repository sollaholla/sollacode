// @effect-diagnostics nodeBuiltinImport:off - builds scratch databases with node:sqlite.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  MeasurementError,
  formatReport,
  measureStateDatabase,
  parseArguments,
} from "./measure-state-db.ts";

const scratch: string[] = [];
const openConnections: NodeSqlite.DatabaseSync[] = [];

afterEach(() => {
  for (const connection of openConnections.splice(0)) connection.close();
  for (const directory of scratch.splice(0))
    NodeFS.rmSync(directory, { recursive: true, force: true });
});

function makeDirectory(): string {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-measure-db-"));
  scratch.push(directory);
  return directory;
}

/**
 * A state.sqlite look-alike with free pages (a deleted thread), an un-checkpointed
 * WAL (the returned connection keeps it open), two turns, one Vibe review round,
 * and the same large tool payload written twice.
 */
function buildFixture(dbPath: string): NodeSqlite.DatabaseSync {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE orchestration_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
      aggregate_kind TEXT NOT NULL, stream_id TEXT NOT NULL, event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL, payload_json TEXT NOT NULL, metadata_json TEXT NOT NULL);
    CREATE INDEX idx_events_stream ON orchestration_events(aggregate_kind, stream_id, sequence);
    CREATE TABLE projection_thread_activities (
      activity_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, turn_id TEXT, kind TEXT NOT NULL,
      payload_json TEXT NOT NULL);
    CREATE TABLE projection_turns (row_id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, turn_id TEXT);
    CREATE TABLE vibe_reviews (review_id TEXT PRIMARY KEY, item_id TEXT NOT NULL, round INTEGER NOT NULL,
      reviewer_thread_id TEXT NOT NULL, status TEXT NOT NULL, evidence_json TEXT);
  `);
  const event = db.prepare(
    "INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, event_type, occurred_at, payload_json, metadata_json) VALUES (?, 'thread', ?, ?, ?, ?, '{}')",
  );
  const activity = db.prepare(
    "INSERT INTO projection_thread_activities (activity_id, thread_id, turn_id, kind, payload_json) VALUES (?, ?, ?, ?, ?)",
  );
  const repeated = `{"output":"${"r".repeat(40_000)}"}`;
  db.exec("BEGIN");
  for (let index = 0; index < 400; index += 1) {
    const thread = index < 200 ? "thread-deleted" : "vibe-item:item-1:builder";
    event.run(
      `e-${index}`,
      thread,
      "thread.activity-appended",
      `2026-12-1${index % 3}T00:00:00Z`,
      `{"n":${index},"t":"${"x".repeat(3_000)}"}`,
    );
  }
  event.run(
    "e-review",
    "reviewer-1",
    "thread.message-sent",
    "2026-12-12T00:00:00Z",
    `{"t":"${"m".repeat(5_000)}"}`,
  );
  activity.run("a-1", "vibe-item:item-1:builder", "turn-1", "tool.completed", repeated);
  activity.run("a-2", "vibe-item:item-1:builder", "turn-2", "tool.completed", repeated);
  activity.run("a-3", "vibe-item:item-1:builder", "turn-2", "tool.started", "{}");
  db.exec(`
    INSERT INTO projection_turns (thread_id, turn_id) VALUES ('vibe-item:item-1:builder', 'turn-1'), ('vibe-item:item-1:builder', 'turn-2');
    INSERT INTO vibe_reviews VALUES ('r-1', 'item-1', 1, 'reviewer-1', 'passed', NULL);
  `);
  db.exec("COMMIT");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.exec("DELETE FROM orchestration_events WHERE stream_id = 'thread-deleted'");
  db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  // Left in the WAL on purpose: the open connection keeps it from being folded in.
  db.exec("INSERT INTO projection_turns (thread_id, turn_id) VALUES ('thread-other', 'turn-3')");
  openConnections.push(db);
  return db;
}

describe("measureStateDatabase", () => {
  it("measures a VACUUM INTO snapshot and reports tables, indexes, free pages, and the WAL", () => {
    const directory = makeDirectory();
    const dbPath = NodePath.join(directory, "state.sqlite");
    buildFixture(dbPath);
    const snapshotDir = NodePath.join(directory, "snapshots");
    const sourceBefore = NodeFS.readFileSync(dbPath);

    const report = measureStateDatabase({ dbPath, snapshotDir, duplicateFloorBytes: 16_384 });

    expect(report.source.freePageCount).toBeGreaterThan(100);
    expect(report.source.freeBytes).toBe(report.source.freePageCount * report.source.pageSize);
    expect(report.source.walBytes).toBeGreaterThan(0);
    expect(report.source.journalMode).toBe("wal");
    // The snapshot carries no free pages, so it is about the live size.
    expect(report.snapshotBytes).toBeLessThan(report.source.fileBytes);

    const events = report.objects.find((object) => object.name === "orchestration_events");
    expect(events).toMatchObject({ type: "table", rows: 201 });
    expect(events!.bytes).toBeGreaterThan(400_000);
    const index = report.objects.find((object) => object.name === "idx_events_stream");
    expect(index).toMatchObject({ type: "index", table: "orchestration_events" });
    // The WAL's newest commit is in the snapshot.
    expect(report.objects.find((object) => object.name === "projection_turns")?.rows).toBe(3);

    expect(report.rowGroups).toContainEqual(
      expect.objectContaining({
        table: "projection_thread_activities",
        key: "tool.completed",
        rows: 2,
      }),
    );
    expect(report.rowGroups).toContainEqual(
      expect.objectContaining({ groupBy: "thread", key: "vibe-item:item-1:builder", rows: 200 }),
    );
    expect(report.eventBytesByDay.map((day) => day.day)).toContain("2026-12-12");
    expect(report.growth).toContainEqual(
      expect.objectContaining({ unit: "turn", units: 3, table: "orchestration_events" }),
    );
    expect(report.growth).toContainEqual(
      expect.objectContaining({
        unit: "vibe-review-round",
        table: "projection_thread_activities (Vibe builder chats)",
      }),
    );
    const vibeReviewer = report.growth.find(
      (entry) => entry.table === "orchestration_events (Vibe reviewer chats)",
    );
    expect(vibeReviewer!.bytes).toBeGreaterThan(5_000);
    const vibeBuilder = report.growth.find(
      (entry) => entry.table === "orchestration_events (Vibe builder chats)",
    );
    expect(vibeBuilder).toMatchObject({ unit: "vibe-review-round", units: 1 });
    expect(vibeBuilder!.bytes).toBeGreaterThan(600_000);
    expect(report.duplicates).toEqual([
      expect.objectContaining({
        table: "projection_thread_activities",
        key: "tool.completed",
        duplicateRows: 1,
      }),
    ]);

    // Read-only on the source, and the snapshot is gone.
    expect(NodeFS.readFileSync(dbPath).equals(sourceBefore)).toBe(true);
    expect(NodeFS.readdirSync(snapshotDir)).toEqual([]);

    const text = formatReport(report);
    expect(text).toContain("free pages");
    expect(text).toContain("write-ahead log");
    expect(text).toContain("Largest indexes");
    expect(text).toContain("per vibe-review-round");
  });

  it("refuses to snapshot when the volume is too full, and writes nothing", () => {
    const directory = makeDirectory();
    const dbPath = NodePath.join(directory, "state.sqlite");
    buildFixture(dbPath);
    const snapshotDir = NodePath.join(directory, "snapshots");
    expect(() => measureStateDatabase({ dbPath, snapshotDir, freeDiskBytes: () => 1024 })).toThrow(
      MeasurementError,
    );
    expect(NodeFS.readdirSync(snapshotDir)).toEqual([]);
  });

  it("rejects a path that is not a file", () => {
    expect(() => measureStateDatabase({ dbPath: makeDirectory() })).toThrow(MeasurementError);
  });
});

describe("parseArguments", () => {
  it("reads the path and options and rejects bad input", () => {
    expect(
      parseArguments(["db.sqlite", "--json", "--top", "5", "--snapshot-dir", "/tmp/x"]),
    ).toEqual({
      dbPath: "db.sqlite",
      json: true,
      keepSnapshot: false,
      snapshotDir: "/tmp/x",
      top: 5,
    });
    expect(() => parseArguments([])).toThrow(MeasurementError);
    expect(() => parseArguments(["a", "b"])).toThrow(MeasurementError);
    expect(() => parseArguments(["a", "--top", "0"])).toThrow(MeasurementError);
    expect(() => parseArguments(["a", "--drop"])).toThrow(MeasurementError);
  });
});
