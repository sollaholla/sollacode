/**
 * Ends AGY processes that Solla's own sign-in flow left behind.
 *
 * Switch user drives `agy` in a pseudo-terminal from a `solla-agy-*` temp
 * folder. When that terminal was abandoned mid-sign-in (a server restart, a
 * SIGHUP the CLI ignored on POSIX, or a ConPTY teardown that left `agy.exe`
 * alive on Windows), the process lived on still signed in to the old Google
 * account. It kept refreshing that account's token and wrote it back into the
 * OS credential store, so the account the person switched to was replaced
 * within the hour and after every restart.
 *
 * Only processes that are certainly ours are touched:
 * - On POSIX: an orphaned `agy` (`ppid === 1`) whose working directory is one
 *   of Solla's `solla-agy-` temp folders.
 * - On Windows: an `agy.exe` whose command line targets Solla's disposable
 *   `solla-agy-auth-*` or `solla-agy-status-*` temp folder (`--log-file ...`)
 *   and whose parent has exited (or, when sweeping ahead of a new login, any
 *   leftover `solla-agy-auth-*` process outside excluded active directories).
 *
 * An `agy` the person runs in their own terminal never uses a `solla-agy-*`
 * temp folder, so it is never touched.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";

import { spawnAndCollect } from "./providerSnapshot.ts";

const SOLLA_AGY_TEMP_FOLDER = /\/solla-agy-[A-Za-z]+-[^/]+(?:\/|$)/;
const WINDOWS_SOLLA_AGY_TEMP_FOLDER = /[\\/]solla-agy-(?:auth|status)-[A-Za-z0-9_-]+(?:[\\/]|$)/i;
const WINDOWS_SOLLA_AGY_AUTH_FOLDER = /[\\/]solla-agy-auth-[A-Za-z0-9_-]+(?:[\\/]|$)/i;
const WINDOWS_FIELD_SEP = "\u001f";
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
export function parseSollaAgyCwdPids(
  lsofOutput: string,
  excludeSubstrings: ReadonlyArray<string> = [],
): ReadonlyArray<number> {
  const pids: number[] = [];
  let current: number | null = null;
  for (const line of lsofOutput.split("\n")) {
    if (line.startsWith("p")) current = Number(line.slice(1));
    else if (line.startsWith("n") && current !== null) {
      const cwd = line.slice(1);
      if (
        SOLLA_AGY_TEMP_FOLDER.test(cwd) &&
        !excludeSubstrings.some((excluded) => excluded.length > 0 && cwd.includes(excluded))
      ) {
        pids.push(current);
      }
    }
  }
  return pids;
}

/**
 * PowerShell script that lists `agy.exe` processes together with whether their
 * parent PID is still alive and their full command line, separated by ASCII US.
 */
export function buildWindowsAgyProcessSnapshotCommand(): string {
  return `
$ErrorActionPreference = 'Stop'
$all = @(Get-CimInstance Win32_Process -ErrorAction Stop)
$alive = @{}
foreach ($p in $all) { $alive[[int]$p.ProcessId] = $true }
$sep = [char]31
foreach ($p in $all) {
  $name = [string]$p.Name
  if ($name -ine 'agy.exe' -and $name -ine 'agy') { continue }
  $id = [int]$p.ProcessId
  $pp = [int]$p.ParentProcessId
  $parentAlive = if ($alive.ContainsKey($pp)) { '1' } else { '0' }
  $cmd = [string]$p.CommandLine
  if ($null -eq $cmd) { $cmd = '' }
  $cmd = (($cmd -replace '\\t',' ') -replace '\\r',' ') -replace '\\n',' '
  Write-Output ($id.ToString() + $sep + $pp.ToString() + $sep + $parentAlive + $sep + $name + $sep + $cmd)
}
`.trim();
}

/**
 * Parses `buildWindowsAgyProcessSnapshotCommand()` output and returns PIDs of
 * leftover Solla `agy.exe` sign-in/status processes. Never matches a user's own
 * `agy.exe` because every match requires a `solla-agy-auth-*` or
 * `solla-agy-status-*` path in the command line.
 */
export function parseWindowsOrphanedSollaAgyPids(
  cimOutput: string,
  options?: {
    readonly excludeSubstrings?: ReadonlyArray<string>;
    readonly includeLiveParentAuthProcesses?: boolean;
  },
): ReadonlyArray<number> {
  const excludedLower = (options?.excludeSubstrings ?? [])
    .filter((value) => value.length > 0)
    .map((value) => value.toLowerCase());
  const pids: number[] = [];
  for (const line of cimOutput.split(/\r?\n/g)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const parts = trimmed.split(WINDOWS_FIELD_SEP);
    if (parts.length < 5) continue;
    const pid = Number(parts[0]);
    const parentAlive = parts[2] === "1";
    const name = (parts[3] ?? "").trim().toLowerCase();
    const commandLine = parts.slice(4).join(WINDOWS_FIELD_SEP);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (name !== "agy.exe" && name !== "agy") continue;
    if (!WINDOWS_SOLLA_AGY_TEMP_FOLDER.test(commandLine)) continue;
    const lowerCmd = commandLine.toLowerCase();
    if (excludedLower.some((excluded) => lowerCmd.includes(excluded))) continue;
    const isStaleLiveAuth =
      options?.includeLiveParentAuthProcesses === true &&
      WINDOWS_SOLLA_AGY_AUTH_FOLDER.test(commandLine);
    if (!parentAlive || isStaleLiveAuth) {
      pids.push(pid);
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

/**
 * Finds and ends leftover Solla sign-in/status `agy` processes on both POSIX
 * and Windows. Never fails; returns how many processes were targeted.
 */
export const reapStaleSollaAgyAuthProcesses = (options?: {
  readonly excludeSubstrings?: ReadonlyArray<string>;
  readonly includeLiveParentAuthProcesses?: boolean;
}) =>
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    if (platform === "win32") {
      const snapshot = yield* spawnAndCollect(
        "powershell.exe",
        ChildProcess.make(
          "powershell.exe",
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            buildWindowsAgyProcessSnapshotCommand(),
          ],
          { forceKillAfter: "2 seconds" },
        ),
      );
      if (snapshot.code !== 0) return 0;
      const ours = parseWindowsOrphanedSollaAgyPids(snapshot.stdout, options);
      if (ours.length === 0) return 0;
      for (const pid of ours) {
        yield* spawnAndCollect(
          "taskkill.exe",
          ChildProcess.make("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
            forceKillAfter: "2 seconds",
          }),
        ).pipe(Effect.ignore);
      }
      yield* Effect.logWarning("antigravity.orphaned-auth-processes-ended", {
        count: ours.length,
        platform,
      });
      return ours.length;
    }

    const ps = yield* spawnAndCollect("ps", ChildProcess.make("ps", ["-axo", "pid=,ppid=,comm="]));
    if (ps.code !== 0) return 0;
    const candidates = parseOrphanedAgyPids(ps.stdout);
    if (candidates.length === 0) return 0;
    const lsof = yield* spawnAndCollect(
      "lsof",
      ChildProcess.make("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", candidates.join(",")]),
    );
    const ours = parseSollaAgyCwdPids(lsof.stdout, options?.excludeSubstrings).filter((pid) =>
      candidates.includes(pid),
    );
    if (ours.length === 0) return 0;
    for (const pid of ours) signal(pid, "SIGTERM");
    yield* Effect.sleep(ORPHAN_TERMINATE_GRACE);
    for (const pid of ours) if (isAlive(pid)) signal(pid, "SIGKILL");
    yield* Effect.logWarning("antigravity.orphaned-auth-processes-ended", {
      count: ours.length,
      platform,
    });
    return ours.length;
  }).pipe(
    Effect.timeout("15 seconds"),
    Effect.catchCause(() => Effect.succeed(0)),
  );

/** Finds and ends leftover sign-in `agy` processes. Never fails; returns how many. */
export const reapOrphanedAgyAuthProcesses = reapStaleSollaAgyAuthProcesses();

/** Runs the sweep once in the background when the server starts. */
export const layer = Layer.effectDiscard(Effect.forkScoped(reapOrphanedAgyAuthProcesses));
