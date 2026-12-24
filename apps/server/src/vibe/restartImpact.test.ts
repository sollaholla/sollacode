// @effect-diagnostics nodeBuiltinImport:off - Read the installer snapshot from a temporary host directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ThreadId,
  VIBE_MAX_RESTART_IMPACT_ENTRIES,
  VibeItemId,
  type VibeRestartImpactEntry,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { refreshProjectionThreadBackgroundTasks } from "../persistence/BackgroundTaskProjection.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import {
  collectRestartImpact,
  describeRestartImpactEntry,
  jobBirthIso,
  mergeRestartImpact,
  RESTART_IMPACT_FILE,
  writeRestartImpactFile,
} from "./restartImpact.ts";

const encodeJson = Schema.encodeSync(Schema.UnknownFromJsonString);
const NOW = Date.parse("2026-12-14T03:00:00.000Z");
const at = (minutesAgo: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(NOW - minutesAgo * 60_000));

it("reads Windows and Darwin job births and rejects anything else", () => {
  // 2026-12-14T02:30:00Z as a Windows FILETIME (100 ns ticks since 1601).
  const filetime = String(
    (BigInt(Date.parse("2026-12-14T02:30:00Z")) + 11_644_473_600_000n) * 10_000n,
  );
  assert.strictEqual(jobBirthIso(filetime), "2026-12-14T02:30:00.000Z");
  assert.strictEqual(jobBirthIso("1797211800.250000"), "2026-12-14T01:30:00.250Z");
  for (const value of ["", "abc", "boot-id:12345", "1.2", "99999999999999999999", "-1.0"]) {
    assert.isNull(jobBirthIso(value), value);
  }
});

it("merges the lists of several computers, real work before possibly orphaned processes", () => {
  const entry = (label: string, leftover = false): VibeRestartImpactEntry => ({
    threadId: ThreadId.make(`vibe-item:${label}:a`),
    role: "Builder",
    projectId: ProjectId.make("acme"),
    itemId: VibeItemId.make(label),
    itemTitle: "Bake lighting",
    kind: "process",
    label,
    startedAt: null,
    ...(leftover ? { leftover: true } : {}),
  });
  const labels = (entries: ReadonlyArray<VibeRestartImpactEntry>) =>
    entries.map(({ label }) => label);
  assert.deepStrictEqual(
    labels(mergeRestartImpact([entry("daemon", true), entry("a")], [entry("b")])),
    ["a", "b", "daemon"],
  );
  const many = (prefix: string, count: number, leftover = false) =>
    Array.from({ length: count }, (_, index) => entry(`${prefix}${index}`, leftover));
  const full = mergeRestartImpact(many("old", 60, true), many("real", 60));
  assert.lengthOf(full, VIBE_MAX_RESTART_IMPACT_ENTRIES);
  assert.lengthOf(
    full.filter((item) => item.leftover),
    VIBE_MAX_RESTART_IMPACT_ENTRIES - 60,
  );
  // A drain record's column holds 65,536 characters, notified chat ids included.
  const wide = mergeRestartImpact(
    many("wide", 64).map((item) => ({ ...item, itemTitle: "\u0001".repeat(160) })),
  );
  assert.isAbove(wide.length, 0);
  assert.isBelow(
    encodeJson({ entries: wide, notifiedThreadIds: wide.map((item) => item.threadId) }).length,
    65_536,
  );
  assert.strictEqual(
    describeRestartImpactEntry(entry("Unity.exe (7001)"), NOW, "Studio PC"),
    describeRestartImpactEntry(entry("Unity.exe (7001)"), NOW).replace(
      '"Bake lighting"',
      '"Bake lighting" on Studio PC',
    ),
  );
});

it.layer(NodeSqliteClient.layerMemory())("collectRestartImpact", (it) => {
  it.effect("lists running tasks and detached members of active Vibe chats only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES ('game','running',1,'A',6,${at(60)},${at(60)})`;
      const item = (id: string, status: string, worker: string, title = id) =>
        sql`INSERT INTO vibe_items (item_id,project_id,title,description,status,position,review_round_limit,worker_thread_id,created_at,updated_at)
          VALUES (${id},'game',${title},'',${status},1,6,${worker},${at(60)},${at(60)})`;
      yield* item("build", "working", "vibe-item:build:a", "Release\nbuild");
      yield* item("idle", "done", "vibe-item:idle:a");
      const thread = (id: string) =>
        sql`INSERT INTO projection_threads (thread_id,project_id,title,created_at,updated_at,runtime_mode,interaction_mode,is_side_chat)
          VALUES (${id},'game','chat',${at(60)},${at(60)},'full-access','agent',0)`;
      const task = (threadId: string, taskId: string, minutesAgo: number, detail: unknown) =>
        Effect.gen(function* () {
          yield* sql`INSERT INTO projection_thread_activities (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
            VALUES (${threadId + taskId},${threadId},'t','info','task.started','s',
              ${encodeJson({ taskId, detail })},NULL,${at(minutesAgo)})`;
          yield* refreshProjectionThreadBackgroundTasks(sql, threadId);
        });
      yield* thread("vibe-item:build:a");
      yield* thread("vibe-item:idle:a");
      yield* task("vibe-item:build:a", "unity", 20, "Unity\tbatch   build");
      // An item that is no longer active is never listed, even with an open task.
      yield* task("vibe-item:idle:a", "left", 5, "Old task");

      const snapshot = encodeJson([
        { pid: 40, started: "1797211800.250000", executable: "/usr/bin/claude", group: 40 },
        {
          pid: 41,
          started: "1797211800.500000",
          executable: "/Applications/Unity/Unity",
          group: 41,
          detached: true,
        },
        { pid: 42, started: "1", executable: "/tmp/odd/build tool; rm", group: 42, detached: true },
      ]);
      const session = (
        token: string,
        threadId: string,
        extra: { stopping?: number; item?: string | null; release?: string | null },
      ) =>
        sql`INSERT INTO vibe_process_sessions (token,epoch,thread_id,item_id,release_id,worktree,started,snapshot,stopping)
          VALUES (${token},'e',${threadId},${extra.item === undefined ? "build" : extra.item},
            ${extra.release ?? null},'/w',1,${snapshot},${extra.stopping ?? 0})`;
      yield* session("a".repeat(32), "vibe-item:build:a", {});
      yield* session("b".repeat(32), "vibe-item:build:b", { stopping: 1 });
      yield* session("c".repeat(32), "vibe-deploy:r:a", { item: null, release: "r" });

      // A chat waiting on the owner's answer keeps its CLI and its jobs
      // (migration 136), so its task and detached process stay listed.
      yield* item("paused", "working", "vibe-item:paused:a");
      yield* thread("vibe-item:paused:a");
      yield* task("vibe-item:paused:a", "bake", 10, "Light bake");
      yield* sql`INSERT INTO vibe_process_sessions (token,epoch,thread_id,item_id,worktree,started,snapshot)
        VALUES (${"d".repeat(32)},'e','vibe-item:paused:a','paused','/w',1,
          ${encodeJson([{ pid: 43, started: "1", executable: "/bin/bake", group: 43, detached: true }])})`;
      yield* sql`UPDATE vibe_items SET status='needs-you', attention_kind='owner-question'
        WHERE item_id='paused'`;
      // A stopped chat's tasks are gone even without a completion report.
      yield* item("stopped", "working", "vibe-item:stopped:a");
      yield* thread("vibe-item:stopped:a");
      yield* task("vibe-item:stopped:a", "gone", 10, "Stopped task");
      yield* sql`INSERT INTO projection_thread_sessions (thread_id,status,updated_at)
        VALUES ('vibe-item:stopped:a','stopped',${at(5)})`;
      // A provider-reported task silent for longer than the stale window.
      yield* item("quiet", "working", "vibe-item:quiet:a");
      yield* thread("vibe-item:quiet:a");

      const entries = yield* collectRestartImpact(sql, NOW, ["vibe-item:quiet:a"]);
      assert.deepStrictEqual(
        entries.map((entry) => [
          entry.kind,
          entry.role,
          entry.itemTitle,
          entry.label,
          entry.pid ?? null,
          entry.startedAt,
        ]),
        [
          ["background-task", "Builder", "Release build", "Unity batch build", null, at(20)],
          ["background-task", "Builder", "paused", "Light bake", null, at(10)],
          ["background-task", "Builder", "quiet", "Background task", null, null],
          ["process", "Builder", "Release build", "Unity (41)", 41, "2026-12-14T01:30:00.500Z"],
          ["process", "Builder", "Release build", "42", 42, null],
          ["process", "Builder", "paused", "bake (43)", 43, null],
        ],
      );
      assert.strictEqual(
        describeRestartImpactEntry(entries[0]!, NOW),
        'Builder chat of "Release build": background task Unity batch build, running 20 min',
      );
      // Tasks silent for longer than the stale window are not running work.
      assert.lengthOf(
        (yield* collectRestartImpact(sql, NOW + 31 * 60_000)).filter(
          (entry) => entry.kind === "background-task",
        ),
        0,
      );
    }),
  );
});

const detached = (pid: number, executable: string) => ({
  pid,
  started: "1",
  executable,
  group: pid,
  detached: true,
});

/** A board with sessions to classify. Each block below gets a fresh database. */
const setUp = Effect.fn("setUpLeftoverFixture")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations();
  yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
    VALUES ('game','running',1,'A',6,${at(60)},${at(60)})`;
  const item = (
    id: string,
    status: string,
    columns: { worker?: string; advisor?: string; review?: string },
  ) =>
    sql`INSERT INTO vibe_items (item_id,project_id,title,description,status,position,review_round_limit,
        worker_thread_id,advisor_thread_id,active_review_id,created_at,updated_at)
      VALUES (${id},'game',${id},'',${status},1,6,${columns.worker ?? null},${columns.advisor ?? null},
        ${columns.review ?? null},${at(60)},${at(60)})`;
  const review = (
    reviewId: string,
    itemId: string,
    round: number,
    threadId: string,
    status: string,
  ) =>
    sql`INSERT INTO vibe_reviews (review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,created_at)
      VALUES (${reviewId},${itemId},${round},${threadId},${status},'A','[]',${`prompt-${reviewId}`},${at(30)})`;
  let token = 0;
  const session = (threadId: string, itemId: string, members: ReadonlyArray<unknown>) =>
    sql`INSERT INTO vibe_process_sessions (token,epoch,thread_id,item_id,worktree,started,snapshot)
      VALUES (${String(++token).padStart(32, "0")},'e',${threadId},${itemId},'/w',1,${encodeJson(members)})`;
  return { sql, item, review, session };
});

it.layer(NodeSqliteClient.layerMemory())("collectRestartImpact leftovers", (it) => {
  it.effect("marks sessions of chats that are no longer current as leftover", () =>
    Effect.gen(function* () {
      const { sql, item, review, session } = yield* setUp();
      // Current chats, in statuses that keep the worker's session alive.
      yield* item("queued", "waiting-resource", {
        worker: "vibe-item:queued:b",
        advisor: "vibe-advisor:queued:a",
      });
      yield* item("checked", "reviewing", {
        worker: "vibe-item:checked:a",
        review: "checked-r2",
      });
      yield* review("checked-r2", "checked", 2, "vibe-review:checked:r2", "running");
      // A finished round that is still the active review.
      yield* item("graded", "reviewing", { worker: "vibe-item:graded:a", review: "graded-r1" });
      yield* review("graded-r1", "graded", 1, "vibe-review:graded:r1", "passed");

      yield* session("vibe-item:queued:b", "queued", [detached(10, "/usr/bin/MSBuild")]);
      yield* session("vibe-advisor:queued:a", "queued", [detached(11, "/usr/bin/node")]);
      yield* session("vibe-review:checked:r2", "checked", [detached(12, "/usr/bin/java")]);
      yield* session("vibe-review:graded:r1", "graded", [detached(20, "/usr/bin/gradle")]);
      // Chats the item has since replaced, with sessions not yet stopped.
      yield* session("vibe-item:queued:a", "queued", [detached(21, "/usr/bin/adb")]);
      yield* session("vibe-advisor:queued:old", "queued", [detached(22, "/usr/bin/watchman")]);
      // An item without an advisor never matches a null advisor id.
      yield* session("vibe-advisor:checked:a", "checked", [detached(23, "/usr/bin/fsmonitor")]);

      const entries = yield* collectRestartImpact(sql, NOW);
      assert.deepStrictEqual(
        entries.map((entry) => [entry.pid, entry.role, "leftover" in entry]),
        [
          [10, "Builder", false],
          [11, "Advisor", false],
          [12, "Reviewer", false],
          [20, "Reviewer", true],
          [21, "Builder", true],
          [22, "Advisor", true],
          [23, "Advisor", true],
        ],
      );
      for (const entry of entries.slice(3)) assert.strictEqual(entry.leftover, true);
      assert.strictEqual(
        describeRestartImpactEntry(entries[3]!, NOW),
        'Reviewer chat of "graded": possibly orphaned detached process gradle (20)',
      );
      assert.strictEqual(
        describeRestartImpactEntry(entries[0]!, NOW),
        'Builder chat of "queued": detached process MSBuild (10)',
      );
    }),
  );
});

it.layer(NodeSqliteClient.layerMemory())("collectRestartImpact entry cap", (it) => {
  it.effect("keeps current work in the list when leftovers alone would fill the cap", () =>
    Effect.gen(function* () {
      const { sql, item, session } = yield* setUp();
      yield* item("busy", "working", { worker: "vibe-item:busy:b" });
      // The older leftover session comes first by rowid and has enough
      // detached members to fill the whole list.
      yield* session(
        "vibe-item:busy:a",
        "busy",
        Array.from({ length: 64 }, (_, index) => detached(100 + index, "/usr/bin/gradle")),
      );
      yield* session("vibe-item:busy:b", "busy", [detached(50, "/usr/bin/Unity")]);

      const entries = yield* collectRestartImpact(sql, NOW);
      assert.lengthOf(entries, 64);
      assert.deepStrictEqual(
        [entries[0]!.pid, "leftover" in entries[0]!],
        [50, false],
        "current work is listed first",
      );
      assert.isTrue(entries.slice(1).every((entry) => entry.leftover === true));
    }),
  );
});

it("writes the install-script file atomically, flagging only leftovers, without paths or thread ids", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-restart-impact-"));
  try {
    await writeRestartImpactFile(dir, at(0), [
      {
        threadId: "vibe-item:build:a" as never,
        role: "Builder",
        projectId: "game" as never,
        itemId: "build" as never,
        itemTitle: "Release build",
        kind: "process",
        label: "Unity (41)",
        pid: 41,
        startedAt: null,
      },
      {
        threadId: "vibe-item:old:r1" as never,
        role: "Reviewer",
        projectId: "game" as never,
        itemId: "old" as never,
        itemTitle: "Old round",
        kind: "process",
        label: "gradle (20)",
        pid: 20,
        startedAt: null,
        leftover: true,
      },
    ]);
    assert.deepStrictEqual(NodeFS.readdirSync(dir), [RESTART_IMPACT_FILE]);
    assert.deepStrictEqual(
      JSON.parse(NodeFS.readFileSync(NodePath.join(dir, RESTART_IMPACT_FILE), "utf8")),
      {
        version: 1,
        checkedAt: at(0),
        entries: [
          {
            role: "Builder",
            itemTitle: "Release build",
            kind: "process",
            label: "Unity (41)",
            pid: 41,
            startedAt: null,
          },
          {
            role: "Reviewer",
            itemTitle: "Old round",
            kind: "process",
            label: "gradle (20)",
            pid: 20,
            startedAt: null,
            leftover: true,
          },
        ],
      },
    );
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
