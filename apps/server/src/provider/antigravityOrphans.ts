/**
 * Ends AGY processes that Solla's own sign-in flow left behind.
 *
 * Switch user drives `agy` in a pseudo-terminal from a `solla-agy-*` temp
 * folder. When that terminal was abandoned mid-sign-in (a server restart, or a
 * SIGHUP the CLI ignored there), the process lived on, parented to launchd. On
 * 2026-12-04 six of them had been alive for four days, each still signed in to
 * the old Google account. They kept refreshing that account's token and wrote
 * it back into the keychain, so the account the person switched to was
 * replaced within the hour and after every restart.
 *
 * Only processes that are certainly ours are touched: an `agy` with no living
 * parent whose working directory is one of Solla's `solla-agy-` temp folders.
 * An `agy` the person runs in their own terminal has a living parent shell and
 * its own working folder, so it is never touched.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";

import { spawnAndCollect } from "./providerSnapshot.ts";

const SOLLA_AGY_TEMP_FOLDER = /\/solla-agy-[A-Za-z]+-[^/]+(?:\/|$)/;
const ORPHAN_TERMINATE_GRACE = "2 seconds";

/** Orphaned `agy` pids from `ps -axo pid=,ppid=,comm=`. */
export function parseOrphanedAgyPids(psOutput: string): ReadonlyArray<number> {
  const pids: number[] = [];
  for (const line of psOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const [, pid, ppid, command] = match;
    const name = command!.split("/").at(-1);
    if (ppid === "1" && name === "agy") pids.push(Number(pid));
  }
  return pids;
}

/** Pids whose working directory is a Solla `solla-agy-*` temp folder, from `lsof -Fpn`. */
export function parseSollaAgyCwdPids(lsofOutput: string): ReadonlyArray<number> {
  const pids: number[] = [];
  let current: number | null = null;
  for (const line of lsofOutput.split("\n")) {
    if (line.startsWith("p")) current = Number(line.slice(1));
    else if (
      line.startsWith("n") &&
      current !== null &&
      SOLLA_AGY_TEMP_FOLDER.test(line.slice(1))
    ) {
      pids.push(current);
    }
  }
  return pids;
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const signal = (pid: number, name: NodeJS.Signals) => {
  try {
    process.kill(pid, name);
  } catch {
    // Already gone.
  }
};

/** Finds and ends leftover sign-in `agy` processes. Never fails; returns how many. */
export const reapOrphanedAgyAuthProcesses = Effect.gen(function* () {
  if ((yield* HostProcessPlatform) === "win32") return 0;
  const ps = yield* spawnAndCollect("ps", ChildProcess.make("ps", ["-axo", "pid=,ppid=,comm="]));
  if (ps.code !== 0) return 0;
  const candidates = parseOrphanedAgyPids(ps.stdout);
  if (candidates.length === 0) return 0;
  const lsof = yield* spawnAndCollect(
    "lsof",
    ChildProcess.make("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", candidates.join(",")]),
  );
  const ours = parseSollaAgyCwdPids(lsof.stdout).filter((pid) => candidates.includes(pid));
  if (ours.length === 0) return 0;
  for (const pid of ours) signal(pid, "SIGTERM");
  yield* Effect.sleep(ORPHAN_TERMINATE_GRACE);
  for (const pid of ours) if (isAlive(pid)) signal(pid, "SIGKILL");
  yield* Effect.logWarning("antigravity.orphaned-auth-processes-ended", { count: ours.length });
  return ours.length;
}).pipe(
  Effect.timeout("15 seconds"),
  Effect.catchCause(() => Effect.succeed(0)),
);

/** Runs the sweep once in the background when the server starts. */
export const layer = Layer.effectDiscard(Effect.forkScoped(reapOrphanedAgyAuthProcesses));
