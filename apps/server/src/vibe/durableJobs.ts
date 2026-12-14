// @effect-diagnostics nodeBuiltinImport:off - Durable, separately owned verification processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import type { DurableJobInput, DurableJobSnapshot } from "@t3tools/contracts";
import { scrubServerProcessEnv } from "../process/scrubServerEnv.ts";
import { checkoutIdentity } from "./processEvidence.ts";
import { jobMarker } from "./posixJobs.ts";
import { processHost, sameProcess, windowsJobHost, type JobProcess } from "./processHost.ts";
import { ledger, initialize, controlTree, spawnOwned } from "./durableJobStore.ts";

type Scope = { root: string; project: string; item: string; checkout: string | null };
const token = () => NodeCrypto.randomBytes(16).toString("hex");
const active = "status IN ('starting','running','paused')";
export class DurableJobError extends Error {}
function reject(message: string): never {
  throw new DurableJobError(message);
}

// node:sqlite is unflagged from Node.js 22.13. Probe a foreign runtime once.
const probed = new Map<string, Promise<boolean>>();
function supportedNode(executable: string) {
  if (executable === process.execPath) return Promise.resolve(true);
  let ok = probed.get(executable);
  if (!ok) {
    ok = NodeUtil.promisify(NodeChildProcess.execFile)(
      executable,
      ["-p", "process.versions.node"],
      {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
        maxBuffer: 64,
        env: { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" },
      },
    ).then(
      ({ stdout }) => {
        const [major = 0, minor = 0] = stdout.trim().split(".").map(Number);
        return major > 22 || (major === 22 && minor >= 13);
      },
      () => false,
    );
    probed.set(executable, ok);
    // Retry a failed probe next time; only a supported runtime is remembered.
    void ok.then((good) => good || probed.delete(executable));
  }
  return ok;
}

async function launchJob(scope: Scope, path: string, jobId: string, argv: readonly string[]) {
  const { checkout, project, item } = scope;
  const command = JSON.stringify(argv);
  if (
    !/^[a-zA-Z0-9_-]{1,64}$/u.test(jobId) ||
    !argv[0] ||
    !NodePath.isAbsolute(argv[0]) ||
    argv.length > 64 ||
    command.length > 8192 ||
    argv.some((arg) => arg.includes("\0") || arg.length > 4096)
  )
    reject("Use an absolute executable path and up to 63 arguments (8 KiB total).");
  if (!checkout) reject("This item has no active checkout.");
  const identity = await checkoutIdentity(checkout);
  const rel = NodePath.relative(checkout, NodePath.dirname(path));
  if (
    !identity ||
    (!NodePath.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + NodePath.sep))
  )
    reject("A verified checkout separate from server state is required.");
  const secret = token();
  const env = scrubServerProcessEnv(process.env);
  // Provider API keys and agent sockets have no role in verification.
  for (const key of Object.keys(env)) {
    if (
      !/^(?:PATH|PATHEXT|HOME|USER|USERPROFILE|USERNAME|LANG|LC_\w+|TMP|TEMP|TMPDIR|SystemRoot|WINDIR|ComSpec|ProgramData|ProgramFiles(?:\(x86\))?|ProgramW6432|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/iu.test(
        key,
      )
    )
      delete env[key];
  }
  env.SOLLA_JOB = windowsJobHost ? secret : jobMarker({ token: secret, thread_id: jobId });
  env.SOLLA_THREAD_ID = jobId;
  const entry = import.meta.filename.endsWith(".ts")
    ? NodePath.join(import.meta.dirname, "../durableJobSupervisor.ts")
    : NodePath.join(import.meta.dirname, "durableJobSupervisor.mjs");
  // An Electron process would keep the install locked on Windows. Only
  // use the machine-wide Node runtime, never resolve it via the checkout.
  const standalone = windowsJobHost && !!process.versions.electron;
  const executable = standalone
    ? NodePath.win32.join(
        process.env.ProgramW6432 ?? process.env.ProgramFiles ?? "C:\\Program Files",
        "nodejs",
        "node.exe",
      )
    : process.execPath;
  const script = standalone ? entry.replace("\\app.asar\\", "\\app.asar.unpacked\\") : entry;
  if (
    !NodeFS.existsSync(executable) ||
    !NodeFS.existsSync(script) ||
    !(await supportedNode(executable))
  )
    reject(
      "Durable jobs require the supervisor bundle and, on Windows, a system installation of Node.js 22.13 or newer.",
    );
  const direct = {
    command: executable,
    args: [script, path, jobId, checkout, identity],
    shell: false,
  };
  if (!standalone && process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  const db = ledger(path);
  try {
    const claim = db
      .prepare(`INSERT OR IGNORE INTO jobs(id,project,item,command,started,token,worker)
      SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM enabled WHERE project=?)
      AND (SELECT count(*) FROM jobs WHERE project=? AND ${active})<4`)
      .run(
        jobId,
        project,
        item,
        command,
        new Date().toISOString(),
        secret,
        token(),
        project,
        project,
      );
    if (!claim.changes)
      reject("Durable jobs are off, the ID was used, or four jobs are already active.");
    const child = await spawnOwned(direct, env, {
      cwd: NodePath.dirname(path),
      outsideTree: true,
    });
    child?.unref();
  } catch (error) {
    if (!(error instanceof DurableJobError))
      db.prepare("UPDATE jobs SET status='lost' WHERE token=? AND status='starting'").run(secret);
    throw error;
  } finally {
    db.close();
  }
}

export async function durableJobs(
  scope: Scope,
  request: DurableJobInput["request"],
): Promise<DurableJobSnapshot> {
  const { root, project, item } = scope;
  const dir = NodePath.join(root, "durable-jobs");
  const path = NodePath.join(dir, "jobs.sqlite");
  if (!NodeFS.existsSync(path) && request.action !== "enable") {
    if (request.action === "list" || request.action === "disable")
      return { enabled: false, jobs: [] };
    reject("Durable jobs are off.");
  }
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  if (
    (await NodeFSP.realpath(dir)) !== dir ||
    (NodeFS.existsSync(path) && (await NodeFSP.realpath(path)) !== path)
  )
    reject("Invalid verification directory.");
  const db = ledger(path);
  try {
    initialize(db);
    if (request.action === "enable")
      db.prepare("INSERT OR IGNORE INTO enabled VALUES(?)").run(project);
    if (request.action === "disable")
      db.prepare("DELETE FROM enabled WHERE project=?").run(project);
    if (request.action !== "launch") await reconcile(db, project);
    if (request.action === "launch") await launchJob(scope, path, request.jobId, request.argv);
    const action = request.action;
    if (action === "cancel" || action === "pause" || action === "resume") {
      const status = action === "pause" ? "running" : "paused";
      if (
        !request.jobId ||
        !db
          .prepare(`UPDATE jobs SET
        status=CASE WHEN status='starting' THEN 'cancelled' ELSE status END,
        pending=CASE WHEN status='starting' THEN NULL ELSE ? END
        WHERE project=? AND item=? AND id=? AND ${active} AND (?='cancel' OR (status=? AND pending IS NULL))`)
          .run(action, project, item, request.jobId, action, status).changes
      )
        reject("That job cannot be controlled in its current state.");
    }
    const jobs = db
      .prepare(
        `SELECT id,started,command,status,pending,exitCode,substr(output,-2048) AS output FROM jobs WHERE project=? AND item=? ORDER BY (${active}) DESC,started DESC LIMIT 12`,
      )
      .all(project, item);
    return {
      enabled: !!db.prepare("SELECT 1 FROM enabled WHERE project=?").get(project),
      jobs: jobs.map((r) => ({
        id: String(r.id),
        started: String(r.started),
        command: String(r.command),
        status: r.status as DurableJobSnapshot["jobs"][number]["status"],
        pending: typeof r.pending === "string" ? r.pending : null,
        exitCode: typeof r.exitCode === "number" ? r.exitCode : null,
        output: r.output instanceof Uint8Array ? Buffer.from(r.output).toString("utf8") : "",
      })),
    };
  } finally {
    db.close();
  }
}

function readIdentity(value: unknown): JobProcess | null {
  if (typeof value !== "string" || value.length > 16384) return null;
  try {
    const p = JSON.parse(value) as JobProcess;
    return Number.isSafeInteger(p.pid) &&
      p.pid > 1 &&
      p.pid <= 2147483647 &&
      typeof p.started === "string" &&
      typeof p.executable === "string" &&
      Number.isSafeInteger(p.group)
      ? p
      : null;
  } catch {
    return null;
  }
}

async function reconcile(
  db: ReturnType<typeof ledger>,
  project: string,
  inspect: typeof processHost.inspect = processHost.inspect,
) {
  const rows = db
    .prepare(
      `SELECT id,token,worker,identity,started FROM jobs WHERE project=? AND ${active} LIMIT 4`,
    )
    .all(project);
  const owners = rows
    .filter((r) => r.identity)
    .map((r) => ({
      token: String(r.token),
      thread_id: String(r.id),
      identity: readIdentity(r.identity),
    }));
  let live: Map<string, JobProcess[]>;
  try {
    live = await inspect(
      owners,
      owners.flatMap((o) => (o.identity ? [o.identity.pid] : [])),
    );
  } catch {
    // A failed scan proves nothing. Keep every job for the next pass.
    return;
  }
  for (const row of rows) {
    const owner = owners.find((o) => o.token === row.token);
    const saved = owner?.identity;
    if (owner && saved && live.get(owner.token)?.some((p) => sameProcess(p, saved))) continue;
    if (!owner && Date.now() - Date.parse(String(row.started)) < 30000) continue;
    const lost = db
      .prepare(
        `UPDATE jobs SET status='lost',pending=NULL WHERE id=? AND identity IS ? AND ${active}`,
      )
      .run(row.id!, row.identity!);
    if (lost.changes && owner)
      await controlTree({ token: String(row.worker), thread_id: String(row.id) }, "cancel");
  }
}

function activeItems(root: string, project?: string) {
  const path = NodePath.join(root, "durable-jobs", "jobs.sqlite");
  if (!NodeFS.existsSync(path)) return [];
  if (NodeFS.realpathSync(path) !== path) throw Error("Invalid verification path");
  const db = ledger(path);
  try {
    return project === undefined
      ? db.prepare(`SELECT DISTINCT project FROM jobs WHERE ${active}`).all()
      : db.prepare(`SELECT item FROM jobs WHERE project=? AND ${active}`).all(project);
  } finally {
    db.close();
  }
}

export function reservedItems(root: string, project: string) {
  return new Set(activeItems(root, project).map((row) => String(row.item)));
}

// One background pass on startup. No shutdown hook or update barrier.
export async function recoverDurableJobs(root: string, inspect = processHost.inspect) {
  for (const row of activeItems(root)) {
    const db = ledger(NodePath.join(root, "durable-jobs", "jobs.sqlite"));
    try {
      await reconcile(db, String(row.project), inspect);
    } finally {
      db.close();
    }
  }
}
