// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - The standalone Node supervisor calls unref() so a launch timeout cannot keep it alive.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import type { ResolvedSpawnCommand } from "@t3tools/shared/shell";
import { openLaunchGate } from "./launchGate.ts";
import { processHost, windowsJobHost } from "./processHost.ts";
import type { JobOwner } from "./posixJobs.ts";
import { powershell, windowsJobCommand, windowsJobs } from "./windowsJobs.ts";

// Rollback journal on purpose: every commit changes the directory, which
// the supervisor and tests watch as their wake-up receipt. Server calls are
// synchronous, so keep their wait short; the supervisor retries its result.
export function ledger(path: string, busyMs = 1000) {
  const db = new NodeSqlite.DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=${Math.trunc(busyMs)}`);
  return db;
}

export function initialize(db: NodeSqlite.DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS enabled(project TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS jobs(
      id TEXT PRIMARY KEY, project TEXT NOT NULL, item TEXT NOT NULL, command TEXT NOT NULL,
      started TEXT NOT NULL, token TEXT NOT NULL UNIQUE, worker TEXT NOT NULL UNIQUE,
      identity TEXT, status TEXT NOT NULL DEFAULT 'starting', pending TEXT, exitCode INTEGER,
      output BLOB, CHECK(status != 'passed' OR (exitCode IS 0 AND output IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS by_item ON jobs(project,item,started DESC);
    CREATE INDEX IF NOT EXISTS active ON jobs(project,status);
    CREATE INDEX IF NOT EXISTS retained ON jobs(project,started DESC) WHERE length(output)>0;
    CREATE TRIGGER IF NOT EXISTS bound_output AFTER UPDATE OF output ON jobs
    WHEN length(NEW.output)>0 BEGIN
      UPDATE jobs SET output=x'' WHERE rowid IN (
        SELECT rowid FROM jobs WHERE project=NEW.project AND length(output)>0
        ORDER BY started DESC LIMIT -1 OFFSET 32
      );
    END;
    -- Finished jobs beyond the newest 200 per project are forgotten, and
    -- their IDs become usable again. Active jobs are never pruned.
    CREATE TRIGGER IF NOT EXISTS bound_jobs AFTER UPDATE OF status ON jobs
    WHEN NEW.status NOT IN ('starting','running','paused') BEGIN
      DELETE FROM jobs WHERE rowid IN (
        SELECT rowid FROM jobs WHERE project=NEW.project AND rowid != NEW.rowid
          AND status NOT IN ('starting','running','paused')
        ORDER BY started DESC LIMIT -1 OFFSET 199
      );
    END;
    -- Launches the item's builder asked for. Only a person turns one into a job.
    CREATE TABLE IF NOT EXISTS requests(
      project TEXT NOT NULL, item TEXT NOT NULL, id TEXT NOT NULL, command TEXT NOT NULL,
      requested TEXT NOT NULL, PRIMARY KEY(project,id)
    );
  `);
}

// Freeze the original session first, then re-scan for tools that created a
// separate session. Never signal a PID obtained from durable state directly.
export async function controlTree(
  owner: JobOwner,
  action: "cancel" | "pause" | "resume",
  group?: number,
) {
  if (!windowsJobHost && group && group > 1) {
    try {
      process.kill(
        -group,
        action === "cancel" ? "SIGKILL" : action === "pause" ? "SIGSTOP" : "SIGCONT",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  for (let pass = 0; pass < 8; pass++) {
    const members = (await processHost.inspect([owner])).get(owner.token) ?? [];
    if (!members.length) {
      if (action !== "cancel" && windowsJobHost) throw Error("Job unavailable");
      return;
    }
    if (action === "cancel") {
      await processHost.stop(owner, members);
    } else {
      if (windowsJobHost) {
        if ((await windowsJobs([owner.token], members[0], [], action)).trim() !== "applied")
          throw Error("Job changed");
      } else {
        await processHost.stop(owner, members, (pid) => {
          try {
            process.kill(pid, action === "pause" ? "SIGSTOP" : "SIGCONT");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        });
      }
      return;
    }
  }
  throw Error("Could not confirm tree exit");
}

// Starts the job wrapper and exits at once. The wrapper is then no longer a
// descendant of the server, so a tree kill of the server (taskkill /T on an
// app restart) leaves the job alone. Only base64 tokens reach the arguments.
const hop = Buffer.from(
  String.raw`
$ErrorActionPreference = 'Stop'
$info = New-Object Diagnostics.ProcessStartInfo
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.FileName = $env:SOLLA_HOP_FILE
$info.Arguments = $env:SOLLA_HOP_ARGS
Remove-Item Env:SOLLA_HOP_FILE, Env:SOLLA_HOP_ARGS
$p = [Diagnostics.Process]::Start($info)
[Console]::WriteLine($p.Id)
`,
  "utf16le",
).toString("base64");

/**
 * Spawns a command inside a fresh owned job: a POSIX session (detached) or a
 * named Windows job object entered before the command runs (no breakaway).
 * On Windows `outsideTree` routes through a hop so the job is not in the
 * caller's process tree. Resolves with the started process ID.
 */
export async function spawnOwned(
  direct: ResolvedSpawnCommand,
  env: NodeJS.ProcessEnv,
  options: { cwd: string; outsideTree?: boolean; output?: boolean },
) {
  if (!windowsJobHost) {
    const child = NodeChildProcess.spawn(direct.command, direct.args, {
      cwd: options.cwd,
      env,
      detached: true,
      stdio: options.output ? ["ignore", "pipe", "pipe"] : "ignore",
    });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", resolve);
    });
    return child;
  }
  // The job wrapper asks for admission before and after it joins its job.
  // Only the expected wrapper PID is admitted; the gate closes once it has
  // joined, or after a bounded wait.
  let expected: (pid: number) => void = () => {};
  const wrapper = new Promise<number>((resolve) => (expected = resolve));
  let closeGate = () => {};
  const gate = await openLaunchGate(async (phase, pid) => {
    const ok = (await wrapper) === pid && phase !== "darwin";
    if (ok && phase === "assigned") setTimeout(closeGate, 1000).unref();
    return ok;
  });
  closeGate = gate.close;
  setTimeout(gate.close, 30000).unref();
  Object.assign(env, gate.env);
  const job = windowsJobCommand(direct, env);
  try {
    if (!options.outsideTree) {
      const child = NodeChildProcess.spawn(job.command, job.args, {
        cwd: options.cwd,
        env,
        windowsHide: true,
        stdio: options.output ? ["ignore", "pipe", "pipe"] : "ignore",
      });
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("spawn", resolve);
      });
      expected(child.pid ?? 0);
      return child;
    }
    if (job.args.some((arg) => !/^[A-Za-z0-9+/=-]+$/u.test(arg)))
      throw Error("Unexpected job wrapper arguments");
    // The wrapper inherits the hop's handles, so the pipe never closes while
    // the job runs. Read the PID line and stop listening; never wait for EOF.
    const stdout = await new Promise<string>((resolve, reject) => {
      const hopChild = NodeChildProcess.spawn(
        powershell,
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", hop],
        {
          cwd: options.cwd,
          env: { ...env, SOLLA_HOP_FILE: job.command, SOLLA_HOP_ARGS: job.args.join(" ") },
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      let text = "";
      const timer = setTimeout(() => {
        hopChild.kill();
        finish(Error("Job launcher timed out"));
      }, 15000);
      function finish(error: Error | null, line?: string) {
        clearTimeout(timer);
        hopChild.stdout.destroy();
        if (error) reject(error);
        else resolve(line ?? "");
      }
      hopChild.once("error", (error) => finish(error));
      hopChild.stdout.on("data", (chunk: Buffer) => {
        text += chunk.toString("latin1");
        const end = text.indexOf("\n");
        if (end >= 0) finish(null, text.slice(0, end));
        else if (text.length > 64) finish(Error("Unexpected job launcher output"));
      });
      hopChild.once("exit", (code) => {
        if (code !== 0) finish(Error("Job launcher failed"));
      });
    });
    const pid = Number(stdout.trim());
    if (!Number.isSafeInteger(pid) || pid <= 1) throw Error("Job wrapper did not start");
    expected(pid);
    return undefined;
  } catch (error) {
    expected(0);
    gate.close();
    throw error;
  }
}
