// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Independent Node entry point, no server lifetime or provider credentials.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { jobMarker } from "./vibe/posixJobs.ts";
import { processHost, windowsJobHost, validToken } from "./vibe/processHost.ts";
import { checkoutIdentity } from "./vibe/processEvidence.ts";
import { ledger, controlTree, spawnOwned } from "./vibe/durableJobStore.ts";

async function supervise(path: string, id: string, checkout: string, expected: string) {
  const db = ledger(path, 5000);
  const row = db
    .prepare("SELECT token,worker,command FROM jobs WHERE id=? AND status='starting'")
    .get(id);
  if (
    !row ||
    typeof row.token !== "string" ||
    !validToken(row.token) ||
    typeof row.worker !== "string" ||
    !validToken(row.worker)
  )
    return;
  const owner = { token: row.token, thread_id: id };
  const worker = { token: row.worker, thread_id: id };
  const self = (await processHost.inspect([owner], [process.pid]))
    .get(owner.token)
    ?.find((p) => p.pid === process.pid);
  if (!self || (await checkoutIdentity(checkout)) !== expected) throw Error("Identity mismatch");
  const command = String(row.command);
  if (command.length > 8192) throw Error("Invalid command");
  const [file, ...args] = JSON.parse(command) as string[];
  if (!file) throw Error("No executable");
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.SOLLA_JOB = windowsJobHost ? worker.token : jobMarker(worker);
  env.SOLLA_THREAD_ID = id;
  const direct = { command: file, args, shell: false };
  // Only this transition grants permission to spawn. A second helper or a
  // late startup after a lost claim cannot execute the command.
  if (
    !db
      .prepare(
        "UPDATE jobs SET identity=?,status='running' WHERE id=? AND status='starting' AND pending IS NULL",
      )
      .run(JSON.stringify(self), id).changes
  )
    return;
  const spawned = await spawnOwned(direct, env, { cwd: checkout, output: true }).catch(() => null);
  if (!spawned?.stdout || !spawned.stderr) {
    db.prepare(
      "UPDATE jobs SET status='failed',pending=NULL,output=? WHERE id=? AND status IN ('running','paused')",
    ).run(Buffer.from("The command could not be started."), id);
    db.close();
    return;
  }
  const child = spawned;
  const { stdout, stderr } = spawned;
  // Keep the newest 64 KiB: failures are usually reported last.
  const limit = 65536;
  const ring = Buffer.alloc(limit * 2);
  let size = 0;
  function append(chunk: Buffer) {
    if (chunk.length >= limit) {
      chunk.copy(ring, 0, chunk.length - limit);
      size = limit;
      return;
    }
    if (size + chunk.length > ring.length) {
      ring.copyWithin(0, size - limit + chunk.length, size);
      size = limit - chunk.length;
    }
    size += chunk.copy(ring, size);
  }
  stdout.on("data", append);
  stderr.on("data", append);
  let exited = false;
  let applying: Promise<void> | undefined;
  let cancelled = false;
  const state = db.prepare("SELECT pending,status FROM jobs WHERE id=?");
  const update = db.prepare(
    "UPDATE jobs SET pending=NULL,status=? WHERE id=? AND pending=? AND status IN ('running','paused')",
  );
  async function apply() {
    if (exited) return;
    const current = state.get(id);
    const action = current?.status === "lost" ? "cancel" : current?.pending;
    if (action !== "pause" && action !== "resume" && action !== "cancel") return;

    try {
      if (action === "cancel") cancelled = true;
      await controlTree(worker, action, child.pid);
      if (action !== "cancel") update.run(action === "pause" ? "paused" : "running", id, action);
    } catch {
      // The Windows wrapper may still be entering its job. Keep intent durable.
    }
  }
  function dispatch() {
    if (!applying)
      applying = apply().finally(() => {
        applying = undefined;
      });
  }
  const watcher = NodeFS.watch(NodePath.dirname(path), dispatch);
  const timer = setInterval(dispatch, 2000);
  dispatch();
  const code = await new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("exit", (value) => resolve(value));
  });
  exited = true;
  watcher.close();
  clearInterval(timer);
  await applying;
  // A descendant may hold the pipe open after the command exits. A failed
  // cleanup must not lose the exit status, so it is recorded either way.
  const cleaned = await controlTree(worker, "cancel").then(
    () => true,
    () => false,
  );
  await Promise.race([
    Promise.all(
      [stdout, stderr].map((stream) =>
        stream.closed ? undefined : new Promise<void>((resolve) => stream.once("close", resolve)),
      ),
    ),
    new Promise<void>((resolve) => setTimeout(resolve, 5000).unref()),
  ]);
  if (!cleaned) append(Buffer.from("\n[Solla] Could not confirm that every descendant stopped.\n"));
  const record = db.prepare(`UPDATE jobs SET status=CASE
    WHEN pending='cancel' OR ? THEN 'cancelled'
    WHEN ? IS 0 THEN 'passed' ELSE 'failed' END,
    pending=NULL,exitCode=?,output=? WHERE id=? AND status IN ('running','paused')`);
  // The server may hold the write lock briefly. Retry for up to a minute
  // before giving up, after which reconciliation reports the job as lost.
  for (let attempt = 0; ; attempt++) {
    try {
      record.run(Number(cancelled), code, code, ring.subarray(Math.max(0, size - limit), size), id);
      break;
    } catch (error) {
      if (attempt >= 60 || !/locked|busy/iu.test(String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  db.close();
  if (!cleaned) await controlTree(worker, "cancel").catch(() => undefined);
}
const [, , path, id, checkout, expected] = process.argv;
if (path && id && checkout && expected) await supervise(path, id, checkout, expected);
