// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Cross-platform child process-tree teardown.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

const DEFAULT_PROCESS_TREE_SIGKILL_GRACE_MS = 2_000;

function isWindowsHost(): boolean {
  // eslint-disable-next-line t3code/no-global-process-runtime -- Synchronous Node subprocess helpers run outside Effect.
  return NodeOS.platform() === "win32";
}

/**
 * Spawn options that place POSIX children into their own process group so
 * process-group signals reach descendants, while hiding console windows on
 * Windows.
 */
export function processTreeSpawnOptions(): {
  readonly detached: boolean;
  readonly windowsHide: boolean;
} {
  return {
    detached: !isWindowsHost(),
    windowsHide: true,
  };
}

function signalProcessGroupOrChild(
  proc: NodeChildProcess.ChildProcess,
  signal: NodeJS.Signals,
): void {
  const pid = proc.pid;
  if (pid !== undefined && pid > 1) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Child may not be a process-group leader or may already have exited; fall back to direct pid.
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // Process already exited.
  }
}

/**
 * Terminates a spawned subprocess and its descendants cross-platform:
 * - On Windows, runs `taskkill.exe /PID <pid> /T /F` (falling back to `SIGKILL`).
 * - On POSIX, sends `SIGTERM` to the child's process group (`-pid`, falling back
 *   to direct `proc.kill`) and escalates to `SIGKILL` after `graceMs`.
 */
export function terminateChildProcessTree(
  proc: NodeChildProcess.ChildProcess | null,
  graceMs = DEFAULT_PROCESS_TREE_SIGKILL_GRACE_MS,
): void {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;

  if (isWindowsHost()) {
    const pid = proc.pid;
    if (pid !== undefined && pid > 1) {
      try {
        const taskkill = NodeChildProcess.spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        taskkill.once("error", () => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // Process already exited.
          }
        });
        taskkill.unref();
        return;
      } catch {
        // Fall through to direct SIGKILL.
      }
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      // Process already exited.
    }
    return;
  }

  signalProcessGroupOrChild(proc, "SIGTERM");
  const killTimer = setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) {
      signalProcessGroupOrChild(proc, "SIGKILL");
    }
  }, graceMs);
  killTimer.unref();
  proc.once("exit", () => clearTimeout(killTimer));
}
