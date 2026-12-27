// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - The Claude SDK's spawn hook is a synchronous Node API.
import { lowerJobPriority } from "../process/processPriority.ts";
import { ownedCommand, windowsJobHost } from "../vibe/processHost.ts";
import { noteChatProcess } from "./chatProcessRoots.ts";
import * as NodeChildProcess from "node:child_process";

import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";

// A watcher shares the CLI's process group and reads fd 3, a pipe only this
// server holds. The read ends at EOF when the server exits for any reason,
// and the watcher then stops the whole group.
const CLAUDE_GROUP_WATCH_SCRIPT = [
  "{ trap '' TERM; read -r _ <&3; kill -TERM 0; sleep 5; kill -KILL 0; } </dev/null >/dev/null 2>&1 &",
  'exec "$@" 3<&-',
].join("\n");

const DEFAULT_CLAUDE_PROCESS_EXIT_GRACE_MS = 1_000;

export interface ClaudeProcessGroupDeps {
  readonly isWindows?: boolean;
  readonly spawn?: typeof NodeChildProcess.spawn;
  readonly signalProcessGroup?: (pid: number | undefined, signal: NodeJS.Signals) => void;
  readonly runTaskkill?: (pid: number, onError: () => void) => void;
  readonly lowerPriority?: typeof lowerJobPriority;
  readonly noteProcess?: typeof noteChatProcess;
  readonly resolveOwnedCommand?: typeof ownedCommand;
}

interface ClaudeProcessTeardown {
  readonly requestGracefulStop: () => void;
  readonly forceTerminate: () => void;
}

const teardownByProcess = new WeakMap<SpawnedProcess, ClaudeProcessTeardown>();

/**
 * Returns true when a spawned CLI child process has neither exited with a code
 * nor been terminated by a signal.
 */
export function isSpawnedProcessAlive(
  proc:
    | {
        readonly exitCode: number | null;
        readonly signalCode?: NodeJS.Signals | null | undefined;
      }
    | undefined,
): boolean {
  return (
    proc !== undefined &&
    proc.exitCode === null &&
    (proc.signalCode === undefined || proc.signalCode === null)
  );
}

function defaultRunTaskkill(pid: number, onError: () => void): void {
  try {
    const taskkill = NodeChildProcess.spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    taskkill.once("error", onError);
    taskkill.unref();
  } catch {
    onError();
  }
}

function destroyWatchPipe(child: NodeChildProcess.ChildProcess): void {
  const watchPipe = child.stdio[3];
  if (watchPipe && "destroy" in watchPipe && typeof watchPipe.destroy === "function") {
    try {
      watchPipe.destroy();
    } catch {
      // Pipe already closed.
    }
  }
}

/**
 * Builds a `spawnClaudeCodeProcess` hook with injectable OS helpers so both
 * POSIX process-group and Windows `taskkill.exe /T /F` teardown paths can be
 * exercised directly in tests.
 */
export function createClaudeProcessGroupSpawner(
  deps: ClaudeProcessGroupDeps = {},
): (options: SpawnOptions) => SpawnedProcess {
  const isWindows = deps.isWindows ?? windowsJobHost;
  const spawn = deps.spawn ?? NodeChildProcess.spawn;
  const signalGroup = deps.signalProcessGroup ?? signalProcessGroup;
  const runTaskkill = deps.runTaskkill ?? defaultRunTaskkill;
  const lowerPriority = deps.lowerPriority ?? lowerJobPriority;
  const noteProcess = deps.noteProcess ?? noteChatProcess;
  const resolveOwnedCommand = deps.resolveOwnedCommand ?? ownedCommand;

  return (options: SpawnOptions): SpawnedProcess => {
    const launch = resolveOwnedCommand(
      { command: options.command, args: options.args, shell: false },
      options.env,
    );
    if (isWindows) {
      const child = spawn(launch.command, launch.args, {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        env: options.env,
        signal: options.signal,
        windowsHide: true,
        // Nothing reads the CLI's error output, and a full pipe would block it.
        stdio: ["pipe", "pipe", "ignore"],
      });
      lowerPriority(launch, child.pid);
      noteProcess(options.env.SOLLA_THREAD_ID, child.pid);

      const rawKill = child.kill.bind(child);
      const fallbackDirectKill = () => {
        if (!isSpawnedProcessAlive(child)) return;
        try {
          rawKill("SIGKILL");
        } catch {
          // Process already exited.
        }
      };
      const forceTerminate = () => {
        if (!isSpawnedProcessAlive(child)) return;
        const pid = child.pid;
        if (pid !== undefined && Number.isSafeInteger(pid) && pid > 1) {
          runTaskkill(pid, fallbackDirectKill);
          return;
        }
        fallbackDirectKill();
      };
      // Ensure even direct `child.kill(...)` calls from the Claude SDK terminate
      // the full Windows process tree instead of leaving background tasks alive.
      child.kill = ((signal?: NodeJS.Signals | number) => {
        if (signal === 0) {
          return rawKill(0);
        }
        if (!isSpawnedProcessAlive(child)) return false;
        forceTerminate();
        return true;
      }) as typeof child.kill;

      teardownByProcess.set(child as unknown as SpawnedProcess, {
        requestGracefulStop: () => {},
        forceTerminate,
      });
      return child as unknown as SpawnedProcess;
    }

    const child = spawn(
      "/bin/sh",
      ["-c", CLAUDE_GROUP_WATCH_SCRIPT, "solla-claude", launch.command, ...launch.args],
      {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        env: options.env,
        signal: options.signal,
        stdio: ["pipe", "pipe", "ignore", "pipe"],
        detached: true,
      },
    );
    lowerPriority(launch, child.pid);
    noteProcess(options.env.SOLLA_THREAD_ID, child.pid);
    child.once("exit", () => signalGroup(child.pid, "SIGKILL"));

    const requestGracefulStop = () => {
      if (!isSpawnedProcessAlive(child)) return;
      destroyWatchPipe(child);
      signalGroup(child.pid, "SIGTERM");
    };
    const forceTerminate = () => {
      if (!isSpawnedProcessAlive(child)) return;
      destroyWatchPipe(child);
      signalGroup(child.pid, "SIGKILL");
    };
    teardownByProcess.set(child as unknown as SpawnedProcess, {
      requestGracefulStop,
      forceTerminate,
    });
    // Node's typings make stdin and stdout nullable once stdio has a fourth
    // entry; both are pipes here.
    return child as unknown as SpawnedProcess;
  };
}

/**
 * Spawns the Claude CLI in its own process group, for the SDK's
 * `spawnClaudeCodeProcess` option.
 *
 * Two leaks it closes:
 * - When the CLI exits it stops the MCP servers it started, but not their
 *   children (a plugin's `bun run start` dies, its `bun server.ts` lives on).
 *   On POSIX they stay in the CLI's group, so the group gets SIGKILL once the
 *   CLI exits; on Windows teardown runs `taskkill.exe /PID <pid> /T /F`.
 * - The CLI finishes its turn after its pipes close, so a server that crashed
 *   or was killed left it working beside the session the restarted server
 *   resumes. On POSIX the watcher stops it instead.
 */
export const spawnClaudeProcessGroup = createClaudeProcessGroupSpawner();

/** Signals the spawned Claude CLI process group to stop gracefully when supported. */
export function requestGracefulStopSpawnedClaudeProcess(proc: SpawnedProcess | undefined): void {
  if (!proc || !isSpawnedProcessAlive(proc)) return;
  const teardown = teardownByProcess.get(proc);
  if (teardown) {
    teardown.requestGracefulStop();
    return;
  }
  try {
    proc.kill("SIGTERM");
  } catch {
    // Process already exited.
  }
}

/** Forcefully terminates the spawned Claude CLI process tree on Windows and POSIX. */
export function forceTerminateSpawnedClaudeProcess(proc: SpawnedProcess | undefined): void {
  if (!proc || !isSpawnedProcessAlive(proc)) return;
  const teardown = teardownByProcess.get(proc);
  if (teardown) {
    teardown.forceTerminate();
    return;
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // Process already exited.
  }
}

/**
 * Requests graceful stop and escalates to forceful process-tree termination if
 * the spawned Claude process does not exit within `graceMs`.
 */
export function terminateSpawnedClaudeProcess(
  proc: SpawnedProcess | undefined,
  graceMs = DEFAULT_CLAUDE_PROCESS_EXIT_GRACE_MS,
): Promise<void> {
  if (!proc || !isSpawnedProcessAlive(proc)) return Promise.resolve();
  requestGracefulStopSpawnedClaudeProcess(proc);
  if (!isSpawnedProcessAlive(proc)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const emitter = proc as SpawnedProcess & {
      readonly off?: (event: "exit", listener: () => void) => void;
      readonly removeListener?: (event: "exit", listener: () => void) => void;
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (emitter.off) emitter.off("exit", onExit);
      else emitter.removeListener?.("exit", onExit);
    };
    const onExit = () => {
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      cleanup();
      forceTerminateSpawnedClaudeProcess(proc);
      resolve();
    }, graceMs);
    timer.unref();
    proc.on("exit", onExit);
    if (!isSpawnedProcessAlive(proc)) {
      onExit();
    }
  });
}

/**
 * `kill(0)` would signal this server's own group and `kill(-1)` every process
 * the user owns, so only a real spawned group id is accepted.
 */
function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}
