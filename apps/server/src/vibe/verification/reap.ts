// @effect-diagnostics nodeBuiltinImport:off - Ends leftover run processes on the host.
import * as NodePath from "node:path";

import { runProcess } from "./execute.ts";
import { isWindows, systemRoot } from "./files.ts";

/**
 * Ends processes a verification command left running inside a private run
 * directory on Windows.
 *
 * `taskkill /T` only reaches descendants whose parent chain is still alive at
 * kill time: a grandchild whose parent already exited is re-parented and
 * escapes, then holds file handles open so the run directory can be neither
 * removed nor renamed aside. Windows has no process groups and Node has no Job
 * Object API, so the reaper works from ownership instead of lineage: every
 * run directory is a private path this server created with a random or
 * reserved name, nothing legitimate ever runs from inside one afterwards, and
 * a process whose command line or executable sits inside one is by definition
 * a leftover of that run.
 *
 * On POSIX the runner already kills the whole process group, so this is a
 * no-op there.
 */

const ROOTS_ENV = "SOLLA_VERIFY_REAP_ROOTS";

/**
 * PowerShell that reads candidate roots from the environment (never spliced
 * into the script, so paths cannot inject code), then force-stops every other
 * process whose command line or executable path contains one of them.
 */
export function buildReapScript(): string {
  return `
$ErrorActionPreference = 'SilentlyContinue'
$roots = @($env:${ROOTS_ENV} -split "\`n" | Where-Object { $_.Length -ge 12 })
if ($roots.Count -eq 0) { exit 0 }
$self = $PID
foreach ($p in @(Get-CimInstance Win32_Process)) {
  $id = [int]$p.ProcessId
  if ($id -eq $self -or $id -le 4) { continue }
  $hay = ([string]$p.CommandLine) + '|' + ([string]$p.ExecutablePath)
  foreach ($r in $roots) {
    if ($hay.IndexOf($r, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
      try { Stop-Process -Id $id -Force -ErrorAction Stop; Write-Output ('reaped ' + $id) } catch {}
      break
    }
  }
}
`.trim();
}

/** PIDs the reap script reported as stopped. */
export function parseReapOutput(output: string): ReadonlyArray<number> {
  const pids: Array<number> = [];
  for (const line of output.split(/\r?\n/u)) {
    const match = /^reaped (\d{1,9})$/u.exec(line.trim());
    if (match) pids.push(Number(match[1]));
  }
  return pids;
}

/**
 * A root is only usable as a match key when it is an absolute, reasonably
 * deep private path. A short or relative value could match unrelated
 * processes, so it is dropped rather than widened.
 */
export function reapableRoot(root: string): boolean {
  if (root.length < 12 || root.includes("\n")) return false;
  if (!/^[a-zA-Z]:[\\/]/u.test(root)) return false;
  // Never accept a drive root or a single top-level folder such as C:\Users.
  const parts = root.replaceAll("/", "\\").split("\\").filter(Boolean);
  return parts.length >= 3;
}

/**
 * Force-stops Windows processes still referencing the given private run
 * directories and returns their PIDs. Returns `[]` on POSIX and when no root
 * qualifies. Never throws.
 */
export async function reapProcessesReferencing(
  roots: ReadonlyArray<string>,
  options: { readonly windows?: boolean; readonly signal?: AbortSignal } = {},
): Promise<ReadonlyArray<number>> {
  const windows = options.windows ?? isWindows;
  if (!windows) return [];
  const usable = [...new Set(roots.filter(reapableRoot))];
  if (usable.length === 0) return [];
  const system = systemRoot();
  try {
    const outcome = await runProcess({
      program: NodePath.join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        buildReapScript(),
      ],
      cwd: system,
      env: {
        PATH: `${NodePath.join(system, "System32")};${system}`,
        SystemRoot: system,
        SystemDrive: system.slice(0, 2),
        [ROOTS_ENV]: usable.join("\n"),
      },
      timeoutMs: 60_000,
      maxOutputBytes: 1024 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return parseReapOutput(outcome.stdout.toString("utf8"));
  } catch {
    return [];
  }
}
