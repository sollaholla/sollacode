// @effect-diagnostics nodeBuiltinImport:off - Read-only host inventory for the detached installer.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const MAX_LSOF_TARGETS_PER_CALL = 128;
const TRANSIENT_STAT_CODES = new Set(["ENOENT", "ENOTDIR"]);
const LSOF_VANISHED_LINE =
  /^lsof: status error on .+: (?:No such file or directory|Not a directory)$/;

export type LsofExecutor = (args: ReadonlyArray<string>) => Promise<{
  readonly stdout: string;
  readonly stderr: string;
}>;

function parseLsofPaths(stdout: string): ReadonlySet<string> {
  return new Set(
    stdout
      .split("\n")
      .filter((line) => line.startsWith("n/"))
      .map((line) => line.slice(1)),
  );
}

function isOnlyVanishedTargetStderr(stderr: string): boolean {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return false;
  let sawVanishedLine = false;
  for (const line of lines) {
    // lsof prints a version/usage banner after status errors (starting with "lsof <version>").
    if (/^lsof\s+\d/.test(line)) {
      return sawVanishedLine;
    }
    if (!LSOF_VANISHED_LINE.test(line)) {
      return false;
    }
    sawVanishedLine = true;
  }
  return sawVanishedLine;
}

async function filterExistingTargetPaths(
  paths: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> {
  const existing: Array<string> = [];
  for (const targetPath of paths) {
    try {
      await NodeFSP.stat(targetPath);
      existing.push(targetPath);
    } catch (error: unknown) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string" &&
        TRANSIENT_STAT_CODES.has(error.code)
      ) {
        continue;
      }
      throw error;
    }
  }
  return existing;
}

const defaultExecLsof: LsofExecutor = (args) =>
  execFileAsync("lsof", args, {
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: 32 * 1024 ** 2,
    timeout: 15_000,
  });

/**
 * Testable core for `openStoragePaths`.
 * - `targetPaths === undefined`: unscoped host inventory (`lsof -nP -Fpn`).
 * - `targetPaths.length === 0`: returns empty set without spawning `lsof`.
 * - non-empty `targetPaths`: chunked scoped queries (`lsof -nP -Fpn -- ...`) that handle
 *   exit code 1 partial matches (some open, some closed) and vanished-target races while
 *   failing closed on any real lsof error.
 */
export async function openStoragePathsWithExec(
  targetPaths: ReadonlyArray<string> | undefined,
  execLsof: LsofExecutor = defaultExecLsof,
): Promise<ReadonlySet<string>> {
  if (targetPaths === undefined) {
    const { stdout } = await execLsof(["-nP", "-Fpn"]);
    if (!stdout.startsWith("p")) throw new Error("No open-file inventory available");
    return parseLsofPaths(stdout);
  }
  if (targetPaths.length === 0) {
    return new Set();
  }

  const uniqueTargets = [...new Set(targetPaths)];
  const openPaths = new Set<string>();

  for (let offset = 0; offset < uniqueTargets.length; offset += MAX_LSOF_TARGETS_PER_CALL) {
    let chunk: ReadonlyArray<string> = uniqueTargets.slice(
      offset,
      offset + MAX_LSOF_TARGETS_PER_CALL,
    );

    while (chunk.length > 0) {
      try {
        const { stdout } = await execLsof(["-nP", "-Fpn", "--", ...chunk]);
        if (!stdout.startsWith("p")) throw new Error("No open-file inventory available");
        for (const entry of parseLsofPaths(stdout)) {
          openPaths.add(entry);
        }
        break;
      } catch (error: unknown) {
        const isCleanExitOne =
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === 1 &&
          (!("signal" in error) || error.signal === null) &&
          (!("killed" in error) || error.killed !== true);
        if (!isCleanExitOne) throw error;

        const stdout = "stdout" in error && typeof error.stdout === "string" ? error.stdout : "";
        const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";

        if (stderr.trim() === "") {
          // Exit code 1 with empty stderr means at least one named target had no open FD.
          if (stdout === "") break;
          if (stdout.startsWith("p")) {
            for (const entry of parseLsofPaths(stdout)) {
              openPaths.add(entry);
            }
            break;
          }
          throw error;
        }

        // Concurrent disappearance race: only retry if stderr contains exclusively vanished-target errors.
        if (!isOnlyVanishedTargetStderr(stderr)) {
          throw error;
        }
        const remaining = await filterExistingTargetPaths(chunk);
        if (remaining.length === chunk.length) {
          throw error;
        }
        if (remaining.length === 0) {
          if (stdout === "") break;
          if (stdout.startsWith("p")) {
            for (const entry of parseLsofPaths(stdout)) {
              openPaths.add(entry);
            }
            break;
          }
          throw error;
        }
        chunk = remaining;
      }
    }
  }

  return openPaths;
}

/** Fail closed when the host cannot supply an open-file inventory. No processes are stopped. */
export async function openStoragePaths(
  targetPaths?: ReadonlyArray<string>,
): Promise<ReadonlySet<string>> {
  return openStoragePathsWithExec(targetPaths);
}
