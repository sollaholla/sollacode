// @effect-diagnostics nodeBuiltinImport:off - Tests the synchronous Node child_process spawn hook.
import * as NodeEvents from "node:events";
import * as NodeOS from "node:os";
import type * as NodeChildProcess from "node:child_process";
import type * as NodeStream from "node:stream";

import { describe, expect, it, vi } from "vite-plus/test";

import type { SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";

import {
  createClaudeProcessGroupSpawner,
  forceTerminateSpawnedClaudeProcess,
  isSpawnedProcessAlive,
  requestGracefulStopSpawnedClaudeProcess,
  spawnClaudeProcessGroup,
  terminateSpawnedClaudeProcess,
} from "./claudeProcessGroup.ts";

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A SIGKILLed orphan lingers as a zombie until launchd/init reaps it.
const waitUntilGone = async (pid: number) => {
  await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 2_000, interval: 10 });
  return true;
};

const exitOf = (child: SpawnedProcess) =>
  new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
    child.once("exit", (code, signal) => resolve([code, signal])),
  );

const firstLine = async (stream: NodeStream.Readable) => {
  let text = "";
  for await (const chunk of stream) {
    text += String(chunk);
    if (text.includes("\n")) break;
  }
  return Number.parseInt(text, 10);
};

class FakeChildProcess extends NodeEvents.EventEmitter {
  public exitCode: number | null = null;
  public signalCode: NodeJS.Signals | null = null;
  public killed = false;
  public readonly pid: number;
  public readonly stdin = {} as NodeStream.Writable;
  public readonly stdout = {} as NodeStream.Readable;
  public readonly stdio: Array<unknown>;
  public readonly rawKillCalls: Array<NodeJS.Signals | number | undefined> = [];
  public watchPipeDestroyed = false;

  constructor(pid: number, withWatchPipe = false) {
    super();
    this.pid = pid;
    this.stdio = withWatchPipe
      ? [
          this.stdin,
          this.stdout,
          null,
          {
            destroy: () => {
              this.watchPipeDestroyed = true;
            },
          },
        ]
      : [this.stdin, this.stdout, null];
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.rawKillCalls.push(signal);
    if (signal !== 0) {
      this.killed = true;
    }
    return true;
  }

  markExited(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

// eslint-disable-next-line t3code/no-global-process-runtime -- This case spawns real POSIX process groups on the test host.
describe.skipIf(NodeOS.platform() === "win32")("spawnClaudeProcessGroup", () => {
  it("stops what the CLI leaves running once it exits", async () => {
    const child = spawnClaudeProcessGroup({
      command: "/bin/sh",
      args: ["-c", "sleep 60 & echo $!; exit 0"],
      env: { ...process.env },
      signal: new AbortController().signal,
    });
    const exited = exitOf(child);
    const leftover = await firstLine(child.stdout);
    await exited;

    expect(await waitUntilGone(leftover)).toBe(true);
  });

  it("stops the CLI when the server end of the watch pipe closes", async () => {
    const child = spawnClaudeProcessGroup({
      command: "/bin/sh",
      args: ["-c", "echo ready; sleep 60 & wait"],
      env: { ...process.env },
      signal: new AbortController().signal,
    });
    const exited = exitOf(child);
    await firstLine(child.stdout);

    // What a crashed server leaves behind: fd 3 closes and nobody calls kill.
    const watchPipe = (child as unknown as { stdio: Array<NodeStream.Writable | null> }).stdio[3];
    watchPipe?.destroy();

    const [code, signal] = await exited;
    expect(code === null ? signal : "exited").toBe("SIGTERM");
  });
});

describe("createClaudeProcessGroupSpawner teardown hooks", () => {
  it("terminates the Windows process tree via taskkill when the CLI does not exit promptly, with SIGKILL fallback", async () => {
    const fakeChild = new FakeChildProcess(4242);
    const spawnSpy = vi.fn(() => fakeChild as unknown as NodeChildProcess.ChildProcess);
    const taskkillCalls: Array<{ readonly pid: number; readonly onError: () => void }> = [];
    const spawner = createClaudeProcessGroupSpawner({
      isWindows: true,
      spawn: spawnSpy as unknown as typeof NodeChildProcess.spawn,
      runTaskkill: (pid, onError) => {
        taskkillCalls.push({ pid, onError });
      },
      lowerPriority: () => {},
      noteProcess: () => {},
      resolveOwnedCommand: (command) => command,
    });

    const spawned = spawner({
      command: "C:\\Tools\\claude.exe",
      args: ["--output-format", "stream-json"],
      cwd: "C:\\Work\\repo",
      env: { SOLLA_THREAD_ID: "vibe-steer:project-acme" },
      signal: new AbortController().signal,
    });

    expect(spawnSpy).toHaveBeenCalledWith(
      "C:\\Tools\\claude.exe",
      ["--output-format", "stream-json"],
      expect.objectContaining({
        cwd: "C:\\Work\\repo",
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      }),
    );

    // If the CLI does not exit within the grace window, force-terminate invokes taskkill /T /F.
    await terminateSpawnedClaudeProcess(spawned, 10);
    expect(taskkillCalls).toHaveLength(1);
    expect(taskkillCalls[0]?.pid).toBe(4242);
    expect(fakeChild.rawKillCalls).toEqual([]);

    // If taskkill fails to launch, fallback calls raw child.kill("SIGKILL").
    taskkillCalls[0]?.onError();
    expect(fakeChild.rawKillCalls).toEqual(["SIGKILL"]);

    // Direct SDK `child.kill("SIGKILL")` also routes through tree termination on Windows.
    spawned.kill("SIGKILL");
    expect(taskkillCalls).toHaveLength(2);
    expect(taskkillCalls[1]?.pid).toBe(4242);

    // Once exited, forceTerminate and kill are safe no-ops and never touch a reused PID.
    fakeChild.markExited(0);
    forceTerminateSpawnedClaudeProcess(spawned);
    expect(spawned.kill("SIGKILL")).toBe(false);
    expect(taskkillCalls).toHaveLength(2);
  });

  it("skips Windows taskkill when the CLI exits cleanly within the grace window", async () => {
    const fakeChild = new FakeChildProcess(5151);
    const taskkillSpy = vi.fn();
    const spawner = createClaudeProcessGroupSpawner({
      isWindows: true,
      spawn: (() => fakeChild) as unknown as typeof NodeChildProcess.spawn,
      runTaskkill: taskkillSpy,
      lowerPriority: () => {},
      noteProcess: () => {},
      resolveOwnedCommand: (command) => command,
    });

    const spawned = spawner({
      command: "claude.exe",
      args: [],
      env: { SOLLA_THREAD_ID: "thread-clean-exit" },
      signal: new AbortController().signal,
    });

    const pending = terminateSpawnedClaudeProcess(spawned, 200);
    fakeChild.markExited(0);
    await pending;
    expect(taskkillSpy).not.toHaveBeenCalled();
  });

  it("signals the POSIX process group with SIGTERM then SIGKILL when the CLI does not exit promptly", async () => {
    const fakeChild = new FakeChildProcess(6262, true);
    const signals: Array<[number | undefined, NodeJS.Signals]> = [];
    const spawner = createClaudeProcessGroupSpawner({
      isWindows: false,
      spawn: (() => fakeChild) as unknown as typeof NodeChildProcess.spawn,
      signalProcessGroup: (pid, signal) => {
        signals.push([pid, signal]);
      },
      lowerPriority: () => {},
      noteProcess: () => {},
      resolveOwnedCommand: (command) => command,
    });

    const spawned = spawner({
      command: "claude",
      args: [],
      env: { SOLLA_THREAD_ID: "thread-posix-teardown" },
      signal: new AbortController().signal,
    });

    await terminateSpawnedClaudeProcess(spawned, 10);
    expect(fakeChild.watchPipeDestroyed).toBe(true);
    expect(signals).toEqual([
      [6262, "SIGTERM"],
      [6262, "SIGKILL"],
    ]);
  });

  it("treats a process terminated by signal (exitCode null, signalCode set) as already exited without stalling or re-signaling", async () => {
    const posixChild = new FakeChildProcess(7373, true);
    const signals: Array<[number | undefined, NodeJS.Signals]> = [];
    const posixSpawner = createClaudeProcessGroupSpawner({
      isWindows: false,
      spawn: (() => posixChild) as unknown as typeof NodeChildProcess.spawn,
      signalProcessGroup: (pid, signal) => {
        signals.push([pid, signal]);
      },
      lowerPriority: () => {},
      noteProcess: () => {},
      resolveOwnedCommand: (command) => command,
    });

    const spawnedPosix = posixSpawner({
      command: "claude",
      args: [],
      env: { SOLLA_THREAD_ID: "thread-signal-exit" },
      signal: new AbortController().signal,
    });

    expect(isSpawnedProcessAlive(spawnedPosix)).toBe(true);
    posixChild.markExited(null, "SIGTERM");
    expect(isSpawnedProcessAlive(spawnedPosix)).toBe(false);
    // The exit hook fires one SIGKILL to clean up any group stragglers; reset
    // before exercising explicit teardown helpers on the signal-exited handle.
    signals.length = 0;

    requestGracefulStopSpawnedClaudeProcess(spawnedPosix);
    forceTerminateSpawnedClaudeProcess(spawnedPosix);
    await terminateSpawnedClaudeProcess(spawnedPosix, 5_000);
    expect(posixChild.watchPipeDestroyed).toBe(false);
    expect(signals).toEqual([]);

    // Unregistered fallback SpawnedProcess handles also respect signalCode.
    const unregistered = new FakeChildProcess(8484);
    unregistered.markExited(null, "SIGTERM");
    const unregisteredHandle = unregistered as unknown as SpawnedProcess;
    expect(isSpawnedProcessAlive(unregisteredHandle)).toBe(false);
    requestGracefulStopSpawnedClaudeProcess(unregisteredHandle);
    forceTerminateSpawnedClaudeProcess(unregisteredHandle);
    await terminateSpawnedClaudeProcess(unregisteredHandle, 5_000);
    expect(unregistered.rawKillCalls).toEqual([]);
  });
});
