// @effect-diagnostics nodeBuiltinImport:off - Ends leftover run processes on the host.
import * as NodeOS from "node:os";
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
 * removed nor renamed aside. Windows has no process groups, and Solla's named
 * session Job Objects (`vibe/windowsJobs.ts`) wrap provider chats through an
 * admission handshake the hardened runner deliberately does not share, so the
 * reaper works from ownership instead of lineage: every run directory is a
 * private path this server created with a random or reserved name, nothing
 * legitimate ever runs from inside one afterwards, and a process whose command
 * line, executable, or working directory sits inside one is by definition a
 * leftover of that run. The working-directory probe matters because a command
 * spawned with a relative path from inside the sandbox (`node lab/run.js`)
 * carries no run path on its command line.
 *
 * On POSIX the runner already kills the whole process group, so this is a
 * no-op there.
 */

const ROOTS_ENV = "SOLLA_VERIFY_REAP_ROOTS";

/**
 * PowerShell that reads candidate roots from the environment (never spliced
 * into the script, so paths cannot inject code), then force-stops every other
 * process whose command line, executable path, or current working directory
 * lies inside one of them. The working directory comes from the process's own
 * RTL_USER_PROCESS_PARAMETERS (the 64-bit PEB), best effort: an unreadable or
 * 32-bit process simply falls back to the command-line match.
 */
export function buildReapScript(): string {
  return `
$ErrorActionPreference = 'SilentlyContinue'
$roots = @($env:${ROOTS_ENV} -split "\`n" | Where-Object { $_.Length -ge 12 })
if ($roots.Count -eq 0) { exit 0 }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SollaReapCwd {
  [StructLayout(LayoutKind.Sequential)]
  struct PBI { public IntPtr r0; public IntPtr Peb; public IntPtr r1; public IntPtr r2; public IntPtr Pid; public IntPtr r3; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int c, ref PBI i, int l, out int r);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint a, bool i, int p);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr a, byte[] b, IntPtr s, out IntPtr r);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  static long ReadPtr(IntPtr h, long addr) {
    var b = new byte[8]; IntPtr got;
    if (!ReadProcessMemory(h, (IntPtr)addr, b, (IntPtr)8, out got) || (long)got != 8) return 0;
    return BitConverter.ToInt64(b, 0);
  }
  public static string Cwd(int pid) {
    IntPtr h = OpenProcess(0x0410u, false, pid);
    if (h == IntPtr.Zero) return null;
    try {
      var pbi = new PBI(); int ret;
      if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(typeof(PBI)), out ret) != 0) return null;
      if (pbi.Peb == IntPtr.Zero) return null;
      long par = ReadPtr(h, (long)pbi.Peb + 0x20);
      if (par == 0) return null;
      var cur = new byte[16]; IntPtr got;
      if (!ReadProcessMemory(h, (IntPtr)(par + 0x38), cur, (IntPtr)16, out got) || (long)got != 16) return null;
      int len = BitConverter.ToUInt16(cur, 0);
      long str = BitConverter.ToInt64(cur, 8);
      if (len <= 0 || len > 8192 || str == 0) return null;
      var raw = new byte[len];
      if (!ReadProcessMemory(h, (IntPtr)str, raw, (IntPtr)len, out got) || (long)got != len) return null;
      return System.Text.Encoding.Unicode.GetString(raw);
    } catch { return null; } finally { CloseHandle(h); }
  }
}
'@
$self = $PID
foreach ($p in @(Get-CimInstance Win32_Process)) {
  $id = [int]$p.ProcessId
  if ($id -eq $self -or $id -le 4) { continue }
  $hay = ([string]$p.CommandLine) + '|' + ([string]$p.ExecutablePath)
  $cwd = $null
  $cwdRead = $false
  foreach ($r in $roots) {
    $hit = $hay.IndexOf($r, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
    if (-not $hit) {
      if (-not $cwdRead) { $cwd = [SollaReapCwd]::Cwd($id); $cwdRead = $true }
      $hit = $null -ne $cwd -and $cwd.IndexOf($r, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
    }
    if ($hit) {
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
        // Encoded, as windowsJobs.ts does: -Command re-parses quotes from the
        // command line and corrupts the embedded C# and `-split "`n"`.
        "-EncodedCommand",
        Buffer.from(buildReapScript(), "utf16le").toString("base64"),
      ],
      cwd: system,
      env: {
        PATH: `${NodePath.join(system, "System32")};${system}`,
        SystemRoot: system,
        SystemDrive: system.slice(0, 2),
        // Add-Type compiles through %TEMP%; give it the server's writable one.
        TEMP: NodeOS.tmpdir(),
        TMP: NodeOS.tmpdir(),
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
