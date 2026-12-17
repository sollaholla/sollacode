// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Standalone kernel tests run without installed dependencies.
// Run directly with node --test on each kernel (Linux, macOS, Windows), without a build.
// Deterministic fake commands only: Node scripts that wait for a file.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeTimersPromises from "node:timers/promises";
import { durableJobs, recoverDurableJobs } from "./durableJobs.ts";
import { ledger } from "./durableJobStore.ts";

// eslint-disable-next-line t3code/no-global-process-runtime -- Native kernel test outside Effect.
const windows = process.platform === "win32";
// eslint-disable-next-line t3code/no-global-process-runtime -- Native kernel test outside Effect.
const linux = process.platform === "linux";
const job = String.raw`
const fs = require("node:fs");
if (process.argv[1] === "tree") {
  const child = require("node:child_process").spawn(process.execPath, ["-e", "fs=require('node:fs');fs.writeFileSync('grandchild',String(process.pid));setInterval(()=>{},1000)"], { stdio: "ignore" });
}
const watcher = fs.watch(".", () => { if (fs.existsSync("finish")) watcher.close(); });
fs.writeFileSync("ready", String(process.pid));
process.stdout.write("done-" + "x".repeat(70 * 1024) + "-tail");
`;

// Another session's process gives no exit event, so check it for a bounded time.
// A killed process stays a zombie until its parent reaps it; it has exited.
async function gone(pid: number, what: string) {
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    if (linux && /\) Z /u.test(await NodeFSP.readFile(`/proc/${pid}/stat`, "utf8").catch(() => "")))
      return;
    await NodeTimersPromises.setTimeout(100);
  }
  NodeAssert.fail(`${what} (process ${pid}) still runs`);
}

async function fixture(t: NodeTest.TestContext, enable = true) {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "durable-jobs-")),
  );
  const checkout = NodePath.join(root, "checkout");
  await NodeFSP.mkdir(checkout);
  const scope = { root, checkout, project: "studio", item: "build" };
  const path = NodePath.join(root, "durable-jobs", "jobs.sqlite");
  const until = (folder: string, ready: () => boolean) =>
    new Promise<void>((resolve, reject) => {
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
  const status = (jobId: string, value: string) =>
    until(NodePath.dirname(path), () => {
      const db = ledger(path);
      try {
        return db.prepare("SELECT status FROM jobs WHERE id=?").get(jobId)?.status === value;
      } finally {
        db.close();
      }
    });
  const file = (name: string) => NodePath.join(checkout, name);
  // A PID file counts once its content is written, not when it appears.
  const written = (name: string) =>
    NodeFS.existsSync(file(name)) && NodeFS.readFileSync(file(name), "utf8").length > 0;
  t.after(async () => {
    for (const j of (await durableJobs(scope, { action: "list" })).jobs) {
      if (["starting", "running", "paused"].includes(j.status)) {
        await durableJobs(scope, { action: "cancel", jobId: j.id });
        await status(j.id, "cancelled");
      }
    }
    // Every supervisor must exit once its job ends; none may outlive it.
    // Windows also refuses to delete the ledger while one still holds it.
    if (NodeFS.existsSync(path)) {
      const db = ledger(path);
      const rows = db.prepare("SELECT id,identity FROM jobs").all();
      db.close();
      for (const row of rows) {
        const pid = (JSON.parse(String(row.identity ?? "{}")) as { pid?: number }).pid;
        if (pid) await gone(pid, `supervisor of ${String(row.id)}`);
      }
    }
    // Windows can keep a just-closed file briefly busy (delete pending, scanners).
    await NodeFSP.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  if (enable) await durableJobs(scope, { action: "enable" });
  return {
    scope,
    path,
    checkout,
    file,
    written,
    status,
    until,
    ready: () => until(checkout, () => written("ready")),
  };
}

// The desktop stops the server with a group signal on POSIX and with
// `taskkill /T /F` on Windows. Do exactly that to the launching process.
function killLikeAnUpdate(pid: number) {
  if (windows)
    NodeChildProcess.execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
    });
  else process.kill(-pid, "SIGKILL");
}

NodeTest.test(
  "a job outlives the server's tree kill, re-attaches with the same ID and records one result",
  { timeout: 90000 },
  async (t) => {
    const f = await fixture(t);
    const launch = {
      action: "launch" as const,
      jobId: "suite",
      argv: [process.execPath, "-e", job],
    };
    // On Linux the "server" runs a copy of Node that is deleted after launch,
    // as a package update replaces the runtime: the kernel then reports
    // "<path> (deleted)". Re-attach must not depend on the executable path.
    // (macOS refuses to run a copied signed binary; Windows locks it.)
    const runtime = linux ? NodePath.join(f.scope.root, "node-runtime") : process.execPath;
    if (linux) await NodeFSP.copyFile(process.execPath, runtime);
    const server = NodeChildProcess.spawn(
      runtime,
      [
        "--input-type=module",
        "-e",
        `import { durableJobs } from ${JSON.stringify(new URL("./durableJobs.ts", import.meta.url).href)};
         await durableJobs(${JSON.stringify(f.scope)}, ${JSON.stringify(launch)});
         process.stdout.write("launched");
         setInterval(() => {}, 1000);`,
      ],
      { detached: !windows, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] },
    );
    await new Promise<void>((resolve, reject) => {
      server.once("exit", (code) => reject(Error("launcher exited " + code)));
      server.stdout.once("data", () => resolve());
    });
    await f.ready();
    // Listen before killing: a signalled exit leaves exitCode null.
    const gone = new Promise((resolve) => server.once("exit", resolve));
    killLikeAnUpdate(server.pid!);
    await gone;
    if (linux) await NodeFSP.rm(runtime);

    // The "restarted server" reconciles and finds the same job alive.
    await recoverDurableJobs(f.scope.root);
    const live = (await durableJobs(f.scope, { action: "list" })).jobs;
    NodeAssert.equal(live.length, 1);
    NodeAssert.equal(live[0]!.id, "suite");
    NodeAssert.equal(live[0]!.status, "running");
    await NodeAssert.rejects(durableJobs(f.scope, launch), /ID/u);

    await durableJobs(f.scope, { action: "pause", jobId: "suite" });
    await f.status("suite", "paused");
    await durableJobs(f.scope, { action: "resume", jobId: "suite" });
    await f.status("suite", "running");
    await NodeFSP.writeFile(f.file("finish"), "");
    await f.status("suite", "passed");
    const done = (await durableJobs(f.scope, { action: "list" })).jobs;
    NodeAssert.equal(done.length, 1);
    NodeAssert.equal(done[0]!.exitCode, 0);
    NodeAssert.ok(done[0]!.output.endsWith("-tail"), "keeps the newest output");
  },
);

NodeTest.test("cancel ends every descendant of the job", { timeout: 90000 }, async (t) => {
  const f = await fixture(t);
  await durableJobs(f.scope, {
    action: "launch",
    jobId: "tree",
    argv: [process.execPath, "-e", job, "tree"],
  });
  await f.ready();
  await f.until(f.checkout, () => f.written("grandchild"));
  const pids = await Promise.all(
    ["ready", "grandchild"].map(async (name) =>
      Number(await NodeFSP.readFile(f.file(name), "utf8")),
    ),
  );
  await durableJobs(f.scope, { action: "cancel", jobId: "tree" });
  await f.status("tree", "cancelled");
  NodeAssert.ok(pids.every((pid) => pid > 1));
  for (const pid of pids) await gone(pid, "job descendant");
});

NodeTest.test("with the feature off, restart recovery and launches change nothing", async (t) => {
  const f = await fixture(t, false);
  await recoverDurableJobs(f.scope.root);
  NodeAssert.deepEqual(await durableJobs(f.scope, { action: "list" }), {
    enabled: false,
    requests: [],
    jobs: [],
  });
  await NodeAssert.rejects(
    durableJobs(f.scope, { action: "launch", jobId: "suite", argv: [process.execPath, "-e", job] }),
    /off/u,
  );
  // Nothing was written: no ledger, no process, no checkout file.
  NodeAssert.equal(NodeFS.existsSync(NodePath.dirname(f.path)), false);
  NodeAssert.deepEqual(await NodeFSP.readdir(f.checkout), []);
});

NodeTest.test(
  "after a crash, a job whose saved process is gone is lost, never passed",
  async (t) => {
    const f = await fixture(t);
    // A real process that has exited: its PID and start time no longer exist.
    const dead = NodeChildProcess.spawnSync(process.execPath, ["-e", "0"]).pid;
    const db = ledger(f.path);
    try {
      db.prepare(
        "INSERT INTO jobs(id,project,item,command,started,token,worker,identity,status) VALUES(?,?,?,?,?,?,?,?,?)",
      ).run(
        "crashed",
        f.scope.project,
        f.scope.item,
        "[]",
        new Date().toISOString(),
        "a".repeat(32),
        "b".repeat(32),
        JSON.stringify({ pid: dead, started: "1", executable: process.execPath, group: dead }),
        "running",
      );
    } finally {
      db.close();
    }
    await recoverDurableJobs(f.scope.root);
    const [lost] = (await durableJobs(f.scope, { action: "list" })).jobs;
    NodeAssert.equal(lost?.status, "lost");
    NodeAssert.equal(lost?.exitCode, null);
  },
);

NodeTest.test(
  "a live supervisor whose start time does not match is lost and its command stopped",
  { timeout: 90000 },
  async (t) => {
    const f = await fixture(t);
    await durableJobs(f.scope, {
      action: "launch",
      jobId: "mismatch",
      argv: [process.execPath, "-e", job],
    });
    await f.ready();
    const pid = Number(await NodeFSP.readFile(f.file("ready"), "utf8"));
    NodeAssert.ok(pid > 1);
    const db = ledger(f.path);
    try {
      const row = db.prepare("SELECT identity FROM jobs WHERE id='mismatch'").get();
      const identity = JSON.parse(String(row?.identity)) as { started: string };
      db.prepare("UPDATE jobs SET identity=? WHERE id='mismatch'").run(
        JSON.stringify({ ...identity, started: identity.started + "0" }),
      );
    } finally {
      db.close();
    }
    await recoverDurableJobs(f.scope.root);
    await f.status("mismatch", "lost");
    await gone(pid, "the lost job's command");
  },
);
