// @effect-diagnostics nodeBuiltinImport:off - Read-only host inventory for the detached installer.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

function parseLsofPaths(stdout: string): ReadonlySet<string> {
  return new Set(
    stdout
      .split("\n")
      .filter((line) => line.startsWith("n/"))
      .map((line) => line.slice(1)),
  );
}

/** Fail closed when the host cannot supply an open-file inventory. No processes are stopped. */
export async function openStoragePaths(
  targetPaths?: ReadonlyArray<string>,
): Promise<ReadonlySet<string>> {
  const scoped = targetPaths !== undefined && targetPaths.length > 0;
  const args = scoped ? ["-nP", "-Fpn", "--", ...targetPaths] : ["-nP", "-Fpn"];
  try {
    const { stdout } = await execFileAsync("lsof", args, {
      maxBuffer: 32 * 1024 ** 2,
      timeout: 15_000,
    });
    if (!stdout.startsWith("p")) throw new Error("No open-file inventory available");
    return parseLsofPaths(stdout);
  } catch (error: unknown) {
    // Scoped `lsof -- <files>` exits with code 1 and empty output when none of the target files are open.
    if (
      scoped &&
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === 1 &&
      (!("signal" in error) || error.signal === null) &&
      (!("stdout" in error) || error.stdout === "") &&
      (!("stderr" in error) || (typeof error.stderr === "string" && error.stderr.trim() === ""))
    ) {
      return new Set();
    }
    throw error;
  }
}
