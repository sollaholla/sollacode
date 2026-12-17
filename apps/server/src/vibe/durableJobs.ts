// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Standalone supervisors share wall-clock timestamps through SQLite.
// Native tests load this file with plain `node --test` and no install, so it
// (and everything it imports) may use only `node:`, relative and type-only imports.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import type { DurableJobInput, DurableJobSnapshot } from "@t3tools/contracts";
import { checkoutIdentity } from "./processEvidence.ts";
import { jobMarker } from "./posixJobs.ts";
import { processHost, windowsJobHost, type JobProcess } from "./processHost.ts";
import * as NodeSqlite from "node:sqlite";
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

const ledgerPath = (root: string) => NodePath.join(root, "durable-jobs", "jobs.sqlite");

// The ledger lives in Solla's state directory, never behind a link.
async function openLedger(root: string, create: boolean) {
  const path = ledgerPath(root);
  const dir = NodePath.dirname(path);
  if (!create && !NodeFS.existsSync(path)) return null;
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  if (
    (await NodeFSP.realpath(dir)) !== dir ||
    (NodeFS.existsSync(path) && (await NodeFSP.realpath(path)) !== path)
  )
    reject("Invalid durable job directory.");
  const db = ledger(path);
  try {
    initialize(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

function checkCommand(jobId: string, argv: readonly string[]) {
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
  return command;
}

/**
 * A durable job's process is the same one when its secret marker, PID and
 * boot-qualified start time match. The executable path is not compared: a
 * package update may replace the runtime binary (Linux then reports
 * "<path> (deleted)") while the supervisor keeps running.
 */
export const sameJobProcess = (saved: JobProcess, live: JobProcess) =>
  saved.pid === live.pid &&
  saved.started === live.started &&
  saved.darwinId === live.darwinId &&
  saved.group === live.group &&
  saved.session === live.session;

export interface PreparedLaunch {
  readonly scope: Scope;
  readonly jobId: string;
  readonly command: string;
  readonly approving: boolean;
  readonly secret: string;
  readonly env: NodeJS.ProcessEnv;
  readonly direct: { command: string; args: string[]; shell: false };
}

/**
 * Checks a launch without touching the ledger's jobs: the command (or the
 * builder's stored request when approving), the checkout and the runtime.
 * Slow work (a runtime probe) happens here, outside any board lock.
 */
export async function prepareLaunch(
  scope: Scope,
  jobId: string,
  argv: readonly string[] | { readonly approved: string },
): Promise<PreparedLaunch> {
  const { checkout, root } = scope;
  const path = ledgerPath(root);
  let command: string;
  const approving = "approved" in argv;
  if ("approved" in argv) {
    const { approved } = argv;
    const db = await openLedger(root, false);
    if (!db) return reject("Durable jobs are off.");
    try {
      const row = db
        .prepare("SELECT command FROM requests WHERE project=? AND item=? AND id=?")
        .get(scope.project, scope.item, jobId);
      if (typeof row?.command !== "string") reject("That request is no longer waiting.");
      if (row.command !== approved) reject("That request changed. Review it again.");
      const parsed: unknown = JSON.parse(row.command);
      if (!Array.isArray(parsed) || !parsed.every((arg) => typeof arg === "string"))
        reject("That request is invalid.");
      command = checkCommand(jobId, parsed);
    } finally {
      db.close();
    }
  } else command = checkCommand(jobId, argv);
  if (!checkout) reject("This item has no active checkout.");
  const identity = await checkoutIdentity(checkout);
  const rel = NodePath.relative(checkout, NodePath.dirname(path));
  if (
    !identity ||
    (!NodePath.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + NodePath.sep))
  )
    reject("A verified checkout separate from server state is required.");
  const secret = token();
  // Only these variables reach a job. Provider API keys, agent sockets and
  // loader hooks (NODE_OPTIONS, LD_*, DYLD_*) have no role in verification.
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      /^(?:PATH|PATHEXT|HOME|USER|USERPROFILE|USERNAME|LANG|LC_\w+|TMP|TEMP|TMPDIR|SystemRoot|WINDIR|ComSpec|ProgramData|ProgramFiles(?:\(x86\))?|ProgramW6432|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/iu.test(
        key,
      )
    )
      env[key] = value;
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
  if (!standalone && process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  return {
    scope,
    jobId,
    command,
    approving,
    secret,
    env,
    direct: { command: executable, args: [script, path, jobId, checkout, identity], shell: false },
  };
}

/**
 * Atomically records the job, refusing a used ID, a disabled project or a
 * fifth active job. Approving also consumes the exact stored request.
 * Synchronous and quick, so a caller may hold a board lock around it.
 */
export function claimLaunch(launch: PreparedLaunch) {
  const { scope, jobId, command, secret } = launch;
  const path = ledgerPath(scope.root);
  if (!NodeFS.existsSync(path)) reject("Durable jobs are off.");
  const db = ledger(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (
        launch.approving &&
        !db
          .prepare("DELETE FROM requests WHERE project=? AND item=? AND id=? AND command=?")
          .run(scope.project, scope.item, jobId, command).changes
      )
        reject("That request is no longer waiting.");
      const claim = db
        .prepare(`INSERT OR IGNORE INTO jobs(id,project,item,command,started,token,worker)
        SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM enabled WHERE project=?)
        AND (SELECT count(*) FROM jobs WHERE project=? AND ${active})<4`)
        .run(
          jobId,
          scope.project,
          scope.item,
          command,
          new Date().toISOString(),
          secret,
          token(),
          scope.project,
          scope.project,
        );
      if (!claim.changes)
        reject("Durable jobs are off, the ID was used, or four jobs are already active.");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

/** Starts the supervisor for a claimed job. A failed start is recorded as lost. */
export async function startLaunch(launch: PreparedLaunch) {
  const path = ledgerPath(launch.scope.root);
  try {
    const child = await spawnOwned(launch.direct, launch.env, {
      cwd: NodePath.dirname(path),
      outsideTree: true,
    });
    child?.unref();
  } catch (error) {
    const db = ledger(path);
    try {
      db.prepare("UPDATE jobs SET status='lost' WHERE token=? AND status='starting'").run(
        launch.secret,
      );
    } finally {
      db.close();
    }
    throw error;
  }
}

// Listing reconciles at most this often per project; startup always does.
const reconcileEvery = 15000;
const reconciled = new Map<string, number>();

function snapshot(db: NodeSqlite.DatabaseSync, scope: Scope): DurableJobSnapshot {
  const { project, item } = scope;
  const jobs = db
    .prepare(
      `SELECT id,started,command,status,pending,exitCode,substr(output,-2048) AS output FROM jobs WHERE project=? AND item=? ORDER BY (${active}) DESC,started DESC LIMIT 12`,
    )
    .all(project, item);
  const requests = db
    .prepare(
      "SELECT id,requested,command FROM requests WHERE project=? AND item=? ORDER BY requested LIMIT 4",
    )
    .all(project, item);
  return {
    enabled: !!db.prepare("SELECT 1 FROM enabled WHERE project=?").get(project),
    requests: requests.map((r) => ({
      id: String(r.id),
      requested: String(r.requested),
      command: String(r.command),
    })),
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
}

export async function durableJobs(
  scope: Scope,
  request: DurableJobInput["request"],
): Promise<DurableJobSnapshot> {
  const { root, project, item } = scope;
  const action = request.action;
  if (request.action === "launch" || request.action === "approve") {
    const launch = await prepareLaunch(
      scope,
      request.jobId,
      "argv" in request ? request.argv : { approved: request.command },
    );
    claimLaunch(launch);
    await startLaunch(launch);
  }
  const db = await openLedger(root, action === "enable");
  if (!db) {
    if (action === "list" || action === "disable")
      return { enabled: false, requests: [], jobs: [] };
    return reject("Durable jobs are off.");
  }
  try {
    if (action === "enable") db.prepare("INSERT OR IGNORE INTO enabled VALUES(?)").run(project);
    if (action === "disable") db.prepare("DELETE FROM enabled WHERE project=?").run(project);
    if (action === "list") {
      const key = root + "\0" + project;
      const now = Date.now();
      if (now - (reconciled.get(key) ?? 0) >= reconcileEvery) {
        reconciled.set(key, now);
        await reconcile(db, project);
      }
    }
    if (action === "request") {
      const command = checkCommand(request.jobId, request.argv);
      const added = db
        .prepare(`INSERT INTO requests(project,item,id,command,requested)
          SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM enabled WHERE project=?)
          AND NOT EXISTS(SELECT 1 FROM jobs WHERE id=?)
          AND NOT EXISTS(SELECT 1 FROM requests WHERE project=? AND id=?)
          AND (SELECT count(*) FROM requests WHERE project=? AND item=?)<4
          AND (SELECT count(*) FROM requests WHERE project=?)<32`)
        .run(
          project,
          item,
          request.jobId,
          command,
          new Date().toISOString(),
          project,
          request.jobId,
          project,
          request.jobId,
          project,
          item,
          project,
        );
      if (!added.changes)
        reject("Durable jobs are off, the ID was used, or too many requests are waiting.");
    }
    if (
      action === "dismiss" &&
      !db
        .prepare("DELETE FROM requests WHERE project=? AND item=? AND id=?")
        .run(project, item, request.jobId).changes
    )
      reject("That request is no longer waiting.");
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
    return snapshot(db, scope);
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
    if (owner && saved && live.get(owner.token)?.some((p) => sameJobProcess(saved, p))) continue;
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
  const path = ledgerPath(root);
  if (!NodeFS.existsSync(path)) return [];
  if (NodeFS.realpathSync(path) !== path) throw Error("Invalid durable job path");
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
    const db = ledger(ledgerPath(root));
    try {
      reconciled.set(root + "\0" + String(row.project), Date.now());
      await reconcile(db, String(row.project), inspect);
    } finally {
      db.close();
    }
  }
}
