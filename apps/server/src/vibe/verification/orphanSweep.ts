// @effect-diagnostics nodeBuiltinImport:off - Sweeps leftover run folders on the host filesystem.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { isWindows } from "./files.ts";
import { reapProcessesReferencing } from "./reap.ts";
import { removeRunFolder } from "./removal.ts";

/**
 * Removes leftover per-run folders from a verification runs directory: runs a
 * crash or interruption abandoned, and `.discarded-*` folders an earlier
 * removal renamed aside. On Windows, processes still referencing a folder are
 * force-stopped first, because they are what made the folder unremovable.
 */

export interface RunsSweepOutcome {
  readonly removed: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<string>;
  readonly reapedPids: ReadonlyArray<number>;
}

const EMPTY_SWEEP: RunsSweepOutcome = { removed: [], failed: [], reapedPids: [] };

export async function sweepRunsDirectoryEntries(
  runsDirectory: string,
  options: {
    /** Absolute run paths still in use; never touched. */
    readonly active?: ReadonlySet<string>;
    readonly windows?: boolean;
    readonly signal?: AbortSignal;
  } = {},
): Promise<RunsSweepOutcome> {
  const windows = options.windows ?? isWindows;
  const activeKeys = new Set(
    [...(options.active ?? [])].map((path) => (windows ? path.toLowerCase() : path)),
  );
  let entries: Array<{ readonly name: string; readonly directory: boolean }> = [];
  try {
    entries = (await NodeFSP.readdir(runsDirectory, { withFileTypes: true })).map((entry) => ({
      name: entry.name,
      directory: entry.isDirectory() && !entry.isSymbolicLink(),
    }));
  } catch {
    return EMPTY_SWEEP;
  }
  const targets: Array<string> = [];
  for (const entry of entries) {
    if (!entry.directory) continue;
    const full = NodePath.join(runsDirectory, entry.name);
    if (activeKeys.has(windows ? full.toLowerCase() : full)) continue;
    targets.push(full);
  }
  if (targets.length === 0) return EMPTY_SWEEP;
  const reapedPids = await reapProcessesReferencing(targets, {
    windows,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const removed: Array<string> = [];
  const failed: Array<string> = [];
  for (const target of targets) {
    // The active set is live; a run that claimed this folder after the
    // directory listing was taken must keep it.
    const key = windows ? target.toLowerCase() : target;
    let claimed = false;
    for (const current of options.active ?? []) {
      if ((windows ? current.toLowerCase() : current) === key) {
        claimed = true;
        break;
      }
    }
    if (claimed) continue;
    if (await removeRunFolder(target)) removed.push(target);
    else failed.push(target);
  }
  return { removed, failed, reapedPids };
}
