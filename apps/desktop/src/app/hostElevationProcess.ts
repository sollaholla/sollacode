// @effect-diagnostics nodeBuiltinImport:off - Spawns platform OS helpers (Windows sc.exe/powershell.exe, macOS osascript/python3/screencapture).
// @effect-diagnostics globalTimers:off - Enforces wall-clock timeouts for spawned platform OS helpers.
import * as NodeChildProcess from "node:child_process";

export function runCommandWithTimeout(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly timeoutMs?: number;
    readonly stdin?: string;
    readonly windowsHide?: boolean;
  } = {},
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(command, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: options.windowsHide ?? true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill error on already exited child.
      }
      finish(124);
    }, options.timeoutMs ?? 5_000);

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.once("error", (error) => {
      stderr += error.message;
      finish(1);
    });
    child.once("exit", (code) => {
      finish(code ?? 1);
    });
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}
