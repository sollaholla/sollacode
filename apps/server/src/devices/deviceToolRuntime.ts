// @effect-diagnostics nodeBuiltinImport:off - simctl, adb, and the emulator are host tools.
// @effect-diagnostics globalTimers:off - Polls child processes that live outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { escapeWindowsShellArg, hasUnsafeWindowsShellControlChar } from "@t3tools/shared/shell";

import { scrubServerProcessEnv } from "../process/scrubServerEnv.ts";

/** A failure whose message is already written for the person reading it. */
export class DeviceToolError extends Error {}

export interface CommandResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  /** Set when the command could not run at all, such as ENOENT. */
  readonly spawnError: string | null;
}

export interface DeviceToolsInput {
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly logsDir?: string;
}

/**
 * Prepares a device-tool command for `execFile`, escaping Windows `.bat`/`.cmd`
 * shims for `cmd.exe` and rejecting control characters that split shell lines.
 */
export function prepareDeviceCommandSpawn(
  command: string,
  args: ReadonlyArray<string>,
  platform?: NodeJS.Platform,
):
  | {
      readonly ok: true;
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly shell: boolean;
    }
  | { readonly ok: false; readonly error: string } {
  // Windows refuses to spawn .bat/.cmd shims (such as avdmanager.bat) without a shell.
  const viaCmd = platform === "win32" && /\.(bat|cmd)$/iu.test(command);
  if (!viaCmd) {
    return { ok: true, command, args: [...args], shell: false };
  }
  if (hasUnsafeWindowsShellControlChar(command) || args.some(hasUnsafeWindowsShellControlChar)) {
    return {
      ok: false,
      error: "Device command argument contains unsupported control characters.",
    };
  }
  return {
    ok: true,
    command: escapeWindowsShellArg(command),
    args: args.map(escapeWindowsShellArg),
    shell: true,
  };
}

const PRIVATE_DEVICE_LOG_DIR_MODE = 0o700;
const PRIVATE_DEVICE_LOG_FILE_MODE = 0o600;
const DEVICE_LOG_TAIL_READ_BYTES = 32 * 1024;

/**
 * Opens a device log file inside a private owner-only directory without
 * following symlinks (`O_NOFOLLOW` on POSIX).
 */
export async function openPrivateDeviceLogFile(
  logDir: string,
  name: string,
  platform?: NodeJS.Platform,
): Promise<{ readonly path: string; readonly handle: NodeFSP.FileHandle }> {
  await NodeFSP.mkdir(logDir, { recursive: true, mode: PRIVATE_DEVICE_LOG_DIR_MODE });
  const dirStat = await NodeFSP.lstat(logDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new DeviceToolError("Device log directory is not a regular directory.");
  }
  if (platform !== "win32") {
    await NodeFSP.chmod(logDir, PRIVATE_DEVICE_LOG_DIR_MODE);
  }
  const safeName = `${name.replace(/[^\w.-]+/gu, "_")}.log`;
  const logPath = NodePath.join(logDir, safeName);
  const openFlags =
    NodeFS.constants.O_WRONLY |
    NodeFS.constants.O_CREAT |
    NodeFS.constants.O_TRUNC |
    (NodeFS.constants.O_NOFOLLOW ?? 0);
  const handle = await NodeFSP.open(logPath, openFlags, PRIVATE_DEVICE_LOG_FILE_MODE);
  return { path: logPath, handle };
}

export function runCommand(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly timeoutMs?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly input?: string;
    readonly platform?: NodeJS.Platform;
  } = {},
): Promise<CommandResult> {
  const prepared = prepareDeviceCommandSpawn(command, args, options.platform);
  if (!prepared.ok) {
    return Promise.resolve({
      ok: false,
      stdout: "",
      stderr: prepared.error,
      spawnError: "EINVAL",
    });
  }
  return new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      prepared.command,
      prepared.args,
      {
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: 16 * 1024 * 1024,
        env: scrubServerProcessEnv(options.env ?? process.env),
        windowsHide: true,
        shell: prepared.shell,
      },
      (error, stdout, stderr) => {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        resolve({
          ok: error === null,
          stdout: String(stdout),
          stderr: String(stderr),
          spawnError: typeof code === "string" ? code : null,
        });
      },
    );
    if (options.input !== undefined) {
      // A tool may exit without reading its input. Its exit code is the result;
      // the late pipe error must not end the server.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    }
  });
}

export function runBinary(
  command: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      command,
      args,
      {
        encoding: "buffer",
        timeout: 10_000,
        maxBuffer: 64 * 1024 * 1024,
        env: scrubServerProcessEnv(env),
        windowsHide: true,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

export function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  );
}

export async function readLogTail(path: string): Promise<string> {
  let handle: NodeFSP.FileHandle | null = null;
  let text = "";
  try {
    handle = await NodeFSP.open(path, "r");
    const stat = await handle.stat();
    const bytesToRead = Math.min(stat.size, DEVICE_LOG_TAIL_READ_BYTES);
    if (bytesToRead > 0) {
      const startOffset = Math.max(0, stat.size - bytesToRead);
      const buffer = Buffer.alloc(bytesToRead);
      let totalRead = 0;
      while (totalRead < bytesToRead) {
        const { bytesRead } = await handle.read(
          buffer,
          totalRead,
          bytesToRead - totalRead,
          startOffset + totalRead,
        );
        if (bytesRead === 0) break;
        totalRead += bytesRead;
      }
      text = buffer.subarray(0, totalRead).toString("utf8");
    }
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => undefined);
  }
  return text
    .replaceAll(String.fromCharCode(27), "")
    .replaceAll(/\[[0-9;]*m/gu, "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-3)
    .join(" ");
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "EPERM";
  }
}

export const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function exists(path: string): Promise<boolean> {
  return NodeFSP.access(path).then(
    () => true,
    () => false,
  );
}

export function createDeviceToolRuntime(input: DeviceToolsInput) {
  const run: typeof runCommand = (command, args, options = {}) =>
    runCommand(command, args, { ...options, platform: input.platform });

  let privateLogDirPromise: Promise<string> | null = null;
  const resolveLogDir = async (): Promise<string> => {
    if (input.logsDir) {
      return input.logsDir;
    }
    privateLogDirPromise ??= NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-devices-")).then(
      async (dir) => {
        if (input.platform !== "win32") {
          await NodeFSP.chmod(dir, PRIVATE_DEVICE_LOG_DIR_MODE);
        }
        return dir;
      },
    );
    return privateLogDirPromise;
  };

  const queues = new Map<string, Promise<unknown>>();

  /** Runs one change per device at a time, so a double click can't boot twice. */
  const serialized = <A>(key: string, task: () => Promise<A>): Promise<A> => {
    const previous = queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    queues.set(key, next);
    void next
      .finally(() => {
        if (queues.get(key) === next) queues.delete(key);
      })
      .catch(() => undefined);
    return next;
  };

  const openLogFor = async (name: string) =>
    openPrivateDeviceLogFile(await resolveLogDir(), name, input.platform);

  return {
    run,
    serialized,
    openLogFor,
  };
}

export type DeviceToolRuntime = ReturnType<typeof createDeviceToolRuntime>;
