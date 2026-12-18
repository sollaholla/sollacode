// @effect-diagnostics nodeBuiltinImport:off - Real subprocesses with deterministic file receipts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { layer } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect, it, vi } from "vite-plus/test";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { makeProcessRegistry } from "./processRegistry.ts";
import { durableJobs, recoverDurableJobs, reservedItems, sameJobProcess } from "./durableJobs.ts";
import { ledger } from "./durableJobStore.ts";
import { windowsJobCommand } from "./windowsJobs.ts";

// A PID file counts once its content is written, not when it appears.
const written = (file: string) =>
  NodeFS.existsSync(file) && NodeFS.readFileSync(file, "utf8").length > 0;

async function fixture() {
  const root = await NodeFSP.mkdtemp(NodePath.join(process.cwd(), ".durable-jobs-"));
  const checkout = NodePath.join(root, "checkout");
  await NodeFSP.mkdir(checkout);
  const scope = { root, checkout, project: "studio", item: "build" };
  const dir = NodePath.join(root, "durable-jobs");
  const path = NodePath.join(dir, "jobs.sqlite");
  const jobId = "test";
  const launch = {
    action: "launch" as const,
    jobId,
    argv: [
      process.execPath,
      "-e",
      `
 const fs=require("node:fs");
 const watcher=fs.watch(".",()=>{if(fs.existsSync("finish")) watcher.close()});
 fs.writeFileSync("ready",String(process.pid));
 process.stdout.write("a".repeat(128*1024));
 `,
    ],
  };
  const list = () => durableJobs(scope, { action: "list" });
  function wait(folder: string, ready: () => boolean) {
    return new Promise<void>((resolve, reject) => {
      const watcher = NodeFS.watch(folder, check);
      function check() {
        try {
          if (!ready()) return;
          watcher.close();
          resolve();
        } catch (error) {
          watcher.close();
          reject(error);
        }
      }
      check();
    });
  }
  const status = (value: string) =>
    wait(dir, () => {
      const db = ledger(path);
      try {
        return db.prepare("SELECT status FROM jobs").get()?.status === value;
      } finally {
        db.close();
      }
    });
  return {
    root,
    checkout,
    scope,
    dir,
    path,
    jobId,
    launch,
    list,
    status,
    wait,
    async cleanup() {
      if (NodeFS.existsSync(path)) {
        const snapshot = await list();
        if (snapshot.jobs.some((j) => ["running", "starting", "paused"].includes(j.status))) {
          await durableJobs(scope, { action: "cancel", jobId });
          await status("cancelled");
        }
      }
      await NodeFSP.rm(root, { recursive: true });
    },
  };
}

it("leaves default restarts untouched and isolates opt-in per project", async () => {
  const f = await fixture();
  try {
    await recoverDurableJobs(f.root);
    expect(await f.list()).toEqual({ enabled: false, requests: [], jobs: [] });
    await expect(durableJobs(f.scope, f.launch)).rejects.toThrow("off");
    expect(NodeFS.existsSync(f.dir)).toBe(false);
    await durableJobs({ ...f.scope, project: "other" }, { action: "enable" });
    await expect(durableJobs(f.scope, f.launch)).rejects.toThrow("off");
    expect((await f.list()).jobs).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

it("survives launcher exit, verifies live identity, pauses, resumes and records one bounded result", async () => {
  const f = await fixture();
  try {
    await durableJobs(f.scope, { action: "enable" });
    await NodeUtil.promisify(NodeChildProcess.execFile)(process.execPath, [
      "--input-type=module",
      "-e",
      `
    import {durableJobs} from ${JSON.stringify(new URL("./durableJobs.ts", import.meta.url).href)};
    await durableJobs(${JSON.stringify(f.scope)},${JSON.stringify(f.launch)});
   `,
    ]);
    await f.wait(f.checkout, () => written(NodePath.join(f.checkout, "ready")));
    await recoverDurableJobs(f.root);
    expect(reservedItems(f.root, f.scope.project).has(f.scope.item)).toBe(true);
    await expect(
      durableJobs({ ...f.scope, item: "another" }, { action: "cancel", jobId: f.jobId }),
    ).rejects.toThrow("cannot be controlled");
    expect((await f.list()).jobs[0]).toMatchObject({ id: f.jobId, status: "running" });
    await expect(durableJobs(f.scope, f.launch)).rejects.toThrow("ID");
    await durableJobs(f.scope, { action: "pause", jobId: f.jobId });
    await f.status("paused");
    await durableJobs(f.scope, { action: "resume", jobId: f.jobId });
    await f.status("running");
    await NodeFSP.writeFile(NodePath.join(f.checkout, "finish"), "");
    await f.status("passed");
    const result = await f.list();
    expect(result.jobs).toHaveLength(1);
    expect(reservedItems(f.root, f.scope.project).size).toBe(0);
    expect(result.jobs[0]).toMatchObject({
      id: f.jobId,
      status: "passed",
      exitCode: 0,
      output: "a".repeat(2048),
    });
    expect(await f.list()).toEqual(result);
    await expect(durableJobs(f.scope, f.launch)).rejects.toThrow("ID");
  } finally {
    await f.cleanup();
  }
});

it("cancels the group including the grandchild while paused", async () => {
  const f = await fixture();
  try {
    await durableJobs(f.scope, { action: "enable" });
    await durableJobs(f.scope, {
      ...f.launch,
      argv: [
        process.execPath,
        "-e",
        `
     require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(f.launch.argv[2])}]);
   `,
      ],
    });
    await f.wait(f.checkout, () => written(NodePath.join(f.checkout, "ready")));
    const pid = Number(await NodeFSP.readFile(NodePath.join(f.checkout, "ready"), "utf8"));
    await durableJobs(f.scope, { action: "pause", jobId: f.jobId });
    await f.status("paused");
    await durableJobs(f.scope, { action: "cancel", jobId: f.jobId });
    await f.status("cancelled");
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    await f.cleanup();
  }
});

it("never infers success when a well-formed saved identity names a dead process", async () => {
  const f = await fixture();
  try {
    await durableJobs(f.scope, { action: "enable" });
    // A real process that has exited: its PID and start time no longer exist.
    const dead = NodeChildProcess.spawnSync(process.execPath, ["-e", "0"]).pid;
    const db = ledger(f.path);
    db.prepare(
      "INSERT INTO jobs(id,project,item,command,started,token,worker,identity,status) VALUES(?,?,?,?,?,?,?,?,?)",
    ).run(
      f.jobId,
      f.scope.project,
      f.scope.item,
      "[]",
      DateTime.formatIso(DateTime.nowUnsafe()),
      "a".repeat(32),
      "b".repeat(32),
      JSON.stringify({ pid: dead, started: "1", executable: process.execPath, group: dead }),
      "running",
    );
    db.close();
    await recoverDurableJobs(f.root);
    expect((await f.list()).jobs[0]).toMatchObject({ status: "lost", exitCode: null });
  } finally {
    await f.cleanup();
  }
});

it("treats a live supervisor with a different start time as lost and stops its command", async () => {
  const f = await fixture();
  try {
    await durableJobs(f.scope, { action: "enable" });
    await durableJobs(f.scope, f.launch);
    await f.wait(f.checkout, () => written(NodePath.join(f.checkout, "ready")));
    const pid = Number(await NodeFSP.readFile(NodePath.join(f.checkout, "ready"), "utf8"));
    const db = ledger(f.path);
    const row = db.prepare("SELECT identity FROM jobs WHERE id=?").get(f.jobId);
    const identity = JSON.parse(String(row?.identity)) as { started: string };
    db.prepare("UPDATE jobs SET identity=? WHERE id=?").run(
      JSON.stringify({ ...identity, started: identity.started + "0" }),
      f.jobId,
    );
    db.close();
    await recoverDurableJobs(f.root);
    await f.status("lost");
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
  } finally {
    await f.cleanup();
  }
});

it("re-attaches when a package update replaced the runtime binary", () => {
  const saved = {
    pid: 4321,
    started: "boot:99",
    executable: "/usr/bin/node",
    group: 4321,
    session: 4321,
  };
  // Linux reports the unlinked inode of a replaced binary this way.
  expect(sameJobProcess(saved, { ...saved, executable: "/usr/bin/node (deleted)" })).toBe(true);
  expect(sameJobProcess(saved, { ...saved, started: "boot:100" })).toBe(false);
  expect(sameJobProcess(saved, { ...saved, pid: 4322 })).toBe(false);
  expect(sameJobProcess(saved, { ...saved, session: 1 })).toBe(false);
});

it("launches a builder's request only when a person approves that exact command", async () => {
  const f = await fixture();
  try {
    await expect(
      durableJobs(f.scope, { action: "request", jobId: "asked", argv: f.launch.argv }),
    ).rejects.toThrow("off");
    await durableJobs(f.scope, { action: "enable" });
    const waiting = await durableJobs(f.scope, {
      action: "request",
      jobId: "asked",
      argv: f.launch.argv,
    });
    expect(waiting.requests).toEqual([
      expect.objectContaining({ id: "asked", command: JSON.stringify(f.launch.argv) }),
    ]);
    expect(waiting.jobs).toEqual([]);
    await expect(
      durableJobs(f.scope, { action: "request", jobId: "asked", argv: f.launch.argv }),
    ).rejects.toThrow("ID");
    await expect(
      durableJobs(
        { ...f.scope, item: "another" },
        { action: "approve", jobId: "asked", command: JSON.stringify(f.launch.argv) },
      ),
    ).rejects.toThrow("no longer waiting");
    await durableJobs(f.scope, { action: "request", jobId: "unwanted", argv: f.launch.argv });
    await durableJobs(f.scope, { action: "dismiss", jobId: "unwanted" });
    // Approval is bound to the command the person saw.
    await expect(
      durableJobs(f.scope, { action: "approve", jobId: "asked", command: '["/bin/other"]' }),
    ).rejects.toThrow("changed");
    const approved = await durableJobs(f.scope, {
      action: "approve",
      jobId: "asked",
      command: JSON.stringify(f.launch.argv),
    });
    expect(approved.requests).toEqual([]);
    expect(approved.jobs[0]).toMatchObject({
      id: "asked",
      command: JSON.stringify(f.launch.argv),
    });
    await f.wait(f.checkout, () => written(NodePath.join(f.checkout, "ready")));
    await expect(
      durableJobs(f.scope, {
        action: "approve",
        jobId: "asked",
        command: JSON.stringify(f.launch.argv),
      }),
    ).rejects.toThrow("no longer waiting");
    await durableJobs(f.scope, { action: "cancel", jobId: "asked" });
    await f.status("cancelled");
  } finally {
    await f.cleanup();
  }
});

it("forgets finished jobs beyond the newest 200 per project and never an active one", async () => {
  const f = await fixture();
  try {
    await durableJobs(f.scope, { action: "enable" });
    const db = ledger(f.path);
    const insert = db.prepare(
      "INSERT INTO jobs(id,project,item,command,started,token,worker,status) VALUES(?,?,?,?,?,?,?,?)",
    );
    insert.run(
      "active",
      f.scope.project,
      f.scope.item,
      "[]",
      "2000-01-01",
      "c".repeat(32),
      "d".repeat(32),
      "running",
    );
    for (let i = 0; i < 205; i++)
      insert.run(
        `old${i}`,
        f.scope.project,
        f.scope.item,
        "[]",
        `2001-01-01T00:00:${String(i).padStart(3, "0")}`,
        `t${i}`,
        `w${i}`,
        "running",
      );
    db.prepare("UPDATE jobs SET status='failed' WHERE id LIKE 'old%'").run();
    const count = (status: string) =>
      Number(db.prepare("SELECT count(*) AS n FROM jobs WHERE status=?").get(status)?.n);
    expect(count("failed")).toBe(200);
    expect(count("running")).toBe(1);
    db.prepare("UPDATE jobs SET status='lost' WHERE id='active'").run();
    expect(count("failed") + count("lost")).toBe(200);
    expect(db.prepare("SELECT 1 FROM jobs WHERE id='active'").get()).toBeDefined();
    db.close();
  } finally {
    await f.cleanup();
  }
});

it("joins a named Windows job before executing any command without breakaway", () => {
  const env: NodeJS.ProcessEnv = { SOLLA_KEEP: "stale" };
  const cmd = windowsJobCommand({ command: "tool.exe", args: ["a b"], shell: false }, env);
  expect(env.SOLLA_KEEP).toBeUndefined();
  const script = Buffer.from(cmd.args.at(-1)!, "base64").toString("utf16le");
  expect(script).toContain("Local\\SollaVibe-");
  // Set before anything loads a module, or the host appends a CLIXML progress
  // record to the job's stderr when it exits.
  expect(script.startsWith("$ProgressPreference = 'SilentlyContinue'\n")).toBe(true);
  expect(script.indexOf("::Join(")).toBeLessThan(script.indexOf("::Start("));
  expect(script.indexOf("Request-Admission assigned")).toBeLessThan(script.indexOf("::Start("));
  // Pause holds every verified job member; nothing asks to leave the job.
  expect(script).toContain("public static void Hold(IntPtr job, bool pause)");
  expect(script).toContain("IsProcessInJob(p, job, out member)");
  expect(script).not.toMatch(/breakaway/iu);
  // Every wrapper argument is a plain token, so the Windows hop can pass them verbatim.
  expect(cmd.args.every((arg) => /^[A-Za-z0-9+/=-]+$/u.test(arg))).toBe(true);
  // Stay well below Windows' 32,767-character CreateProcessW command line limit.
  expect(cmd.command.length + cmd.args.join(" ").length + 4).toBeLessThan(32767);
});

it("keeps a running job when a process scan fails", async () => {
  const f = await fixture();
  try {
    await durableJobs(f.scope, { action: "enable" });
    await durableJobs(f.scope, f.launch);
    await f.wait(f.checkout, () => written(NodePath.join(f.checkout, "ready")));
    await recoverDurableJobs(f.root, () => Promise.reject(Error("scan failed")));
    expect((await f.list()).jobs[0]).toMatchObject({ status: "running" });
  } finally {
    await f.cleanup();
  }
});

// 46df0397 stops an item's agent processes on pause and reaps a previous
// server's sessions on restart. Drive that real registry on the real host
// while a durable job of the same item runs.
layer(NodeSqliteClient.layerMemory())("Vibe process registry", (it) => {
  it.effect("pausing and restarting the item's agent session leaves its durable job running", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const f = yield* Effect.promise(fixture);
      const thread = "vibe-item:" + f.scope.item;
      yield* sql`INSERT INTO vibe_boards(project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES(${f.scope.project},'running',2,'A',4,'now','now')`;
      yield* sql`INSERT INTO vibe_items(item_id,project_id,title,description,status,position,worker_thread_id,worktree_path,review_round_limit,created_at,updated_at)
        VALUES(${f.scope.item},${f.scope.project},'Example','','working',1,${thread},${f.checkout},4,'now','now')`;
      yield* Effect.promise(async () => {
        await durableJobs(f.scope, { action: "enable" });
        await durableJobs(f.scope, f.launch);
        await f.wait(f.checkout, () => written(NodePath.join(f.checkout, "ready")));
      });
      const first = makeProcessRegistry(sql, "first");
      yield* first.start(thread, f.checkout);
      yield* first.finishLaunch(thread);
      yield* first.stop(thread);
      yield* first.sweep;
      yield* makeProcessRegistry(sql, "second").sweep;
      const after = yield* Effect.promise(async () => {
        await recoverDurableJobs(f.root);
        return (await f.list()).jobs;
      });
      expect(after).toMatchObject([{ id: f.jobId, status: "running" }]);
      yield* Effect.promise(f.cleanup);
    }),
  );
});

it("atomically refuses racing launch attempts and records nonzero failure", async () => {
  const f = await fixture();
  try {
    await durableJobs(f.scope, { action: "enable" });
    const request = { ...f.launch, argv: [process.execPath, "-e", "process.exitCode=7"] };
    const attempts = await Promise.allSettled([
      durableJobs(f.scope, request),
      durableJobs(f.scope, request),
    ]);
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    await f.status("failed");
    expect((await f.list()).jobs[0]).toMatchObject({ status: "failed", exitCode: 7 });
  } finally {
    await f.cleanup();
  }
});

it("refuses relative executables and keeps cancellation available after disabling", async () => {
  const f = await fixture();
  try {
    await durableJobs(f.scope, { action: "enable" });
    await expect(durableJobs(f.scope, { ...f.launch, argv: ["./test"] })).rejects.toThrow(
      "absolute",
    );
    await durableJobs(f.scope, f.launch);
    await f.wait(f.checkout, () => written(NodePath.join(f.checkout, "ready")));
    await durableJobs(f.scope, { action: "disable" });
    await expect(durableJobs(f.scope, { ...f.launch, jobId: "another" })).rejects.toThrow("off");
    await durableJobs(f.scope, { action: "cancel", jobId: f.jobId });
    await f.status("cancelled");
  } finally {
    await f.cleanup();
  }
});
