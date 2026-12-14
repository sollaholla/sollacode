import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { refreshProjectionThreadBackgroundTasks } from "../persistence/BackgroundTaskProjection.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import {
  collectRestartImpact,
  describeRestartImpactEntry,
  jobBirthIso,
  RESTART_IMPACT_FILE,
  writeRestartImpactFile,
} from "./restartImpact.ts";

const NOW = Date.parse("2026-12-14T03:00:00.000Z");
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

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
              ${JSON.stringify({ taskId, detail })},NULL,${at(minutesAgo)})`;
          yield* refreshProjectionThreadBackgroundTasks(sql, threadId);
        });
      yield* thread("vibe-item:build:a");
      yield* thread("vibe-item:idle:a");
      yield* task("vibe-item:build:a", "unity", 20, "Unity\tbatch   build");
      // An item that is no longer active is never listed, even with an open task.
      yield* task("vibe-item:idle:a", "left", 5, "Old task");

      const snapshot = JSON.stringify([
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
          ${JSON.stringify([{ pid: 43, started: "1", executable: "/bin/bake", group: 43, detached: true }])})`;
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

it("writes the install-script file atomically without paths or thread ids", async () => {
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
        ],
      },
    );
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
