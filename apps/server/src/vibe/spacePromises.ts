// @effect-diagnostics nodeBuiltinImport:off - Finds the drive a checkout is really on.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/**
 * Disk space promised to checkouts that passed their space check and are not
 * fully written yet. Worktrees and verification runs share this list, so the
 * same free space is never promised twice. It lives in memory only: after a
 * restart no checkout is being written, and nothing is promised.
 */
export interface SpaceClaim {
  /**
   * Promises `bytes` on `drive` to this checkout, in place of what it held
   * before. Call it in the same synchronous step as the check it follows. It
   * does nothing once the claim is released.
   */
  readonly take: (drive: string, bytes: number) => void;
  /** Names the new folder being written, so that what is in it already no longer counts. */
  readonly writesTo: (path: string) => void;
  /** Gives the space back for good. Safe to call more than once. */
  readonly release: () => void;
}

interface SpacePromise {
  readonly drive: string;
  readonly bytes: number;
  path: string | null;
  written: number;
  measuredAtMs: number;
}

const promised = new Map<SpaceClaim, SpacePromise>();

/** How long a measurement of a checkout in progress is good for. */
const WRITTEN_TTL_MS = 10_000;

export function openSpaceClaim(): SpaceClaim {
  let released = false;
  const claim: SpaceClaim = {
    take: (drive, bytes) => {
      if (released) return;
      promised.set(claim, { drive, bytes, path: null, written: 0, measuredAtMs: -Infinity });
    },
    writesTo: (path) => {
      const entry = promised.get(claim);
      if (entry) entry.path = path;
    },
    release: () => {
      released = true;
      promised.delete(claim);
    },
  };
  return claim;
}

/** Forgets every promise (for tests). */
export const clearSpacePromises = () => promised.clear();

/**
 * Lists what other checkouts on `drive` still have to write, and returns a
 * function that adds it up. List before reading the drive's free space and add
 * up when deciding: a checkout that ends in between is missing from the later
 * list, and one that starts in between is missing from the earlier one.
 */
export function listSpacePromises(drive: string, except?: SpaceClaim): () => number {
  const listed = new Map<SpaceClaim, number>();
  for (const [claim, entry] of promised)
    if (claim !== except && entry.drive === drive)
      listed.set(claim, Math.max(0, entry.bytes - entry.written));
  return () => {
    let total = 0;
    for (const bytes of listed.values()) total += bytes;
    for (const [claim, entry] of promised)
      if (claim !== except && entry.drive === drive && !listed.has(claim)) total += entry.bytes;
    return total;
  };
}

/**
 * Other checkouts on `drive` that are due for measuring how much is written.
 * Handing one out starts its next ten seconds, so callers never measure twice.
 */
export function unmeasuredSpacePromises(drive: string, nowMs: number, except?: SpaceClaim) {
  const due: Array<{ readonly path: string; readonly setWritten: (bytes: number) => void }> = [];
  for (const [claim, entry] of promised) {
    if (claim === except || entry.drive !== drive || entry.path === null) continue;
    if (nowMs - entry.measuredAtMs < WRITTEN_TTL_MS) continue;
    entry.measuredAtMs = nowMs;
    due.push({
      path: entry.path,
      setWritten: (bytes) => {
        entry.written = bytes;
      },
    });
  }
  return due;
}

/**
 * `target`, or the nearest folder above it that exists. Fails when a folder on
 * the way cannot be read, instead of answering for another drive.
 */
export async function nearestExistingPath(target: string): Promise<string> {
  let path = NodePath.resolve(target);
  for (;;) {
    try {
      await NodeFSP.lstat(path);
      return path;
    } catch (error) {
      const parent = NodePath.dirname(path);
      if (
        parent === path ||
        !(error instanceof Error && "code" in error && error.code === "ENOENT")
      )
        throw error;
      path = parent;
    }
  }
}

/** The drive that `directory` is, or would be created, on. Follows links to where they lead. */
export async function driveOf(directory: string): Promise<string> {
  const { dev } = await NodeFSP.stat(await nearestExistingPath(directory), { bigint: true });
  return dev.toString();
}
