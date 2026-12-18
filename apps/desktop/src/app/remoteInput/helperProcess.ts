// @effect-diagnostics nodeBuiltinImport:off - Materializing private helper scripts in a temp directory with process-exit cleanup needs node:fs, node:os, and node:path.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { MACOS_REMOTE_INPUT_SOURCE } from "./macosScript.ts";
import { WINDOWS_REMOTE_INPUT_SOURCE } from "./windowsScript.ts";

let remoteInputHelperDirectory: string | null = null;
let remoteInputHelperDirectoryPromise: Promise<string> | null = null;
let remoteInputExitCleanupRegistered = false;

function registerRemoteInputExitCleanup(): void {
  if (remoteInputExitCleanupRegistered) return;
  remoteInputExitCleanupRegistered = true;
  process.once("exit", () => {
    const dir = remoteInputHelperDirectory;
    remoteInputHelperDirectory = null;
    remoteInputHelperDirectoryPromise = null;
    if (!dir) return;
    try {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort process-exit temp directory cleanup.
    }
  });
}

export async function cleanupRemoteInputHelperDirectory(): Promise<void> {
  const dir =
    remoteInputHelperDirectory ??
    (remoteInputHelperDirectoryPromise
      ? await remoteInputHelperDirectoryPromise.catch(() => null)
      : null);
  remoteInputHelperDirectory = null;
  remoteInputHelperDirectoryPromise = null;
  if (!dir) return;
  await NodeFS.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

export function resolveWindowsPowerShellExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = env.SystemRoot ?? env.WINDIR ?? String.raw`C:\Windows`;
  return NodePath.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export function remoteInputScriptSource(platform: "darwin" | "win32"): string {
  return platform === "darwin" ? MACOS_REMOTE_INPUT_SOURCE : WINDOWS_REMOTE_INPUT_SOURCE;
}

async function ensureRemoteInputHelperDirectory(): Promise<string> {
  if (remoteInputHelperDirectory) return remoteInputHelperDirectory;
  remoteInputHelperDirectoryPromise ??= NodeFS.promises
    .mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-remote-input-"))
    .then((dir) => {
      remoteInputHelperDirectory = dir;
      registerRemoteInputExitCleanup();
      return dir;
    })
    .catch((cause) => {
      remoteInputHelperDirectoryPromise = null;
      throw cause;
    });
  return remoteInputHelperDirectoryPromise;
}

async function remoteInputScriptPath(platform: "darwin" | "win32"): Promise<string> {
  const dir = await ensureRemoteInputHelperDirectory();
  const scriptPath = NodePath.join(
    dir,
    platform === "darwin" ? "solla-remote-input.js" : "solla-remote-input.ps1",
  );
  await NodeFS.promises.writeFile(scriptPath, remoteInputScriptSource(platform), {
    encoding: "utf8",
    mode: 0o600,
  });
  return scriptPath;
}

export async function remoteInputCommand(platform: NodeJS.Platform): Promise<{
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}> {
  if (platform === "darwin") {
    return {
      command: "/usr/bin/osascript",
      args: ["-l", "JavaScript", await remoteInputScriptPath("darwin")],
    };
  }
  if (platform === "win32") {
    return {
      command: resolveWindowsPowerShellExecutable(),
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        await remoteInputScriptPath("win32"),
      ],
    };
  }
  throw new Error("Interactive remote control is currently supported on macOS and Windows hosts.");
}
