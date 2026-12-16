// @effect-diagnostics nodeBuiltinImport:off - Detached installer filesystem work.
// @effect-diagnostics globalDate:off - Parses the owner stamp in a detached Node CLI.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import {
  RELEASE_LOG_KEEP_COUNT,
  RELEASE_LOG_MAX_AGE_MS,
  RELEASE_LOGS_DIR_NAME,
  RELEASE_SCRATCH_MAX_LIVE_MS,
  RELEASE_SCRATCH_OWNER_FILE,
} from "@t3tools/shared/releaseRetentionPolicy";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import {
  MIN_AGE_MS,
  buildOpenFileMatcher,
  isTransientFsRaceError,
  resolveNonSymlinkDirectory,
  resolveVerifiedReleaseRoot,
} from "./releaseRetention.ts";

/** `mkdtemp` adds six alphanumerics to `WINDOWS_RELEASE_SCRATCH_PREFIX`. */
const SCRATCH_DIR_NAME = /^\.windows-release-[A-Za-z0-9]{6}$/;
/** A scratch folder holds `pty.node`, `windows-payload.json` and `owner.json`; more is not ours. */
const SCRATCH_MAX_ENTRIES = 16;
const OWNER_FILE_MAX_BYTES = 4 * 1_024;
const LOG_DIR_FILE_NAME = /^[A-Za-z0-9._-]+\.log$/;
/**
 * Logs that deploy runs wrote straight into `release/` before `release/logs/` existed. Anchored
 * so the installer's own `desktop-release-install.log` (and its console log) never match.
 */
const LEGACY_ROOT_LOG_NAMES: ReadonlyArray<RegExp> = [
  /^vibe-[0-9a-f]{8}-[a-z0-9-]+\.log$/,
  /^windows-release-[A-Za-z0-9._-]+\.log$/,
  /^mac-release-install-[A-Za-z0-9._-]+\.log$/,
];

const decodeOwner = Schema.decodeUnknownSync(
  fromLenientJson(
    Schema.Struct({
      pid: Schema.Number,
      startedAt: Schema.String,
    }),
  ),
);

export type ReleaseHousekeepingStatus =
  | "cleaned"
  | "nothing_to_clean"
  | "disabled"
  | "unverified_root";

export interface RemovedReleaseHousekeepingEntry {
  readonly kind: "scratch" | "log";
  readonly path: string;
  readonly bytes: number;
}

export type KeptReleaseScratchReason =
  | "recent"
  | "owner_running"
  | "open"
  | "unexpected_contents"
  | "changed";

export interface KeptReleaseScratchEntry {
  readonly path: string;
  readonly reason: KeptReleaseScratchReason;
}

export interface ReleaseHousekeepingResult {
  readonly status: ReleaseHousekeepingStatus;
  readonly removed: ReadonlyArray<RemovedReleaseHousekeepingEntry>;
  /** Leftover scratch folders that were found but kept, with why. */
  readonly keptScratch: ReadonlyArray<KeptReleaseScratchEntry>;
}

interface FileSnapshot {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

interface ScratchCandidate {
  readonly directory: FileSnapshot;
  readonly children: ReadonlyArray<FileSnapshot>;
}

function snapshotOf(path: string, stat: NodeFS.Stats): FileSnapshot {
  return { path, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
}

function sameFile(stat: NodeFS.Stats | undefined, snapshot: FileSnapshot): boolean {
  return (
    stat !== undefined &&
    stat.isFile() &&
    stat.dev === snapshot.dev &&
    stat.ino === snapshot.ino &&
    stat.size === snapshot.size &&
    stat.mtimeMs === snapshot.mtimeMs
  );
}

async function lstatOrUndefined(path: string): Promise<NodeFS.Stats | undefined> {
  return NodeFSP.lstat(path).catch((error: unknown) => {
    if (isTransientFsRaceError(error)) return undefined;
    throw error;
  });
}

async function readdirOrUndefined(path: string): Promise<Array<NodeFS.Dirent> | undefined> {
  return NodeFSP.readdir(path, { withFileTypes: true }).catch((error: unknown) => {
    if (isTransientFsRaceError(error)) return undefined;
    throw error;
  });
}

/** `kill(pid, 0)` probes without signalling; EPERM means the process exists under another user. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
}

/** Reads at most `OWNER_FILE_MAX_BYTES` without following links; anything unusual is `undefined`. */
async function readOwnerPid(ownerPath: string, nowMs: number): Promise<number | undefined> {
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(ownerPath, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
    const buffer = Buffer.alloc(OWNER_FILE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > OWNER_FILE_MAX_BYTES) return undefined;
    const owner = decodeOwner(buffer.subarray(0, bytesRead).toString("utf8"));
    const startedAtMs = Date.parse(owner.startedAt);
    const runningForMs = nowMs - startedAtMs;
    // pid <= 0 would address process groups, never a single owner.
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return undefined;
    if (!Number.isFinite(runningForMs) || runningForMs < 0) return undefined;
    return runningForMs < RELEASE_SCRATCH_MAX_LIVE_MS ? owner.pid : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

type ScratchInspection =
  | { readonly kind: "candidate"; readonly candidate: ScratchCandidate }
  | { readonly kind: "kept"; readonly reason: KeptReleaseScratchReason }
  | { readonly kind: "gone" };

async function inspectScratchDirectory(input: {
  readonly path: string;
  readonly nowMs: number;
  readonly isProcessAlive: (pid: number) => boolean;
}): Promise<ScratchInspection> {
  const dirStat = await lstatOrUndefined(input.path);
  if (!dirStat) return { kind: "gone" };
  if (!dirStat.isDirectory()) return { kind: "kept", reason: "unexpected_contents" };
  const entries = await readdirOrUndefined(input.path);
  if (!entries) return { kind: "gone" };
  if (entries.length > SCRATCH_MAX_ENTRIES) return { kind: "kept", reason: "unexpected_contents" };

  const children: Array<FileSnapshot> = [];
  let newestMs = dirStat.mtimeMs;
  for (const entry of entries) {
    const childPath = NodePath.join(input.path, entry.name);
    const childStat = await lstatOrUndefined(childPath);
    if (!childStat) return { kind: "kept", reason: "changed" };
    // Only flat regular files are ours; a folder or link inside means someone else put it there.
    if (!childStat.isFile()) return { kind: "kept", reason: "unexpected_contents" };
    children.push(snapshotOf(childPath, childStat));
    newestMs = Math.max(newestMs, childStat.mtimeMs);
  }
  // A folder's own mtime does not move when a file inside is rewritten, so age by the newest.
  if (newestMs > input.nowMs - MIN_AGE_MS) return { kind: "kept", reason: "recent" };

  if (children.some((child) => NodePath.basename(child.path) === RELEASE_SCRATCH_OWNER_FILE)) {
    const ownerPid = await readOwnerPid(
      NodePath.join(input.path, RELEASE_SCRATCH_OWNER_FILE),
      input.nowMs,
    );
    // A reused pid keeps the folder, which is the safe direction; the live ceiling bounds it.
    if (ownerPid !== undefined && input.isProcessAlive(ownerPid)) {
      return { kind: "kept", reason: "owner_running" };
    }
  }
  return { kind: "candidate", candidate: { directory: snapshotOf(input.path, dirStat), children } };
}

async function collectLogs(canonicalReleaseRoot: string): Promise<Array<FileSnapshot>> {
  const logs: Array<FileSnapshot> = [];
  const addIfRegularFile = async (path: string) => {
    const stat = await lstatOrUndefined(path);
    if (stat?.isFile()) logs.push(snapshotOf(path, stat));
  };

  const rootEntries = (await readdirOrUndefined(canonicalReleaseRoot)) ?? [];
  for (const entry of rootEntries) {
    if (entry.isFile() && LEGACY_ROOT_LOG_NAMES.some((pattern) => pattern.test(entry.name))) {
      await addIfRegularFile(NodePath.join(canonicalReleaseRoot, entry.name));
    }
  }

  const expectedLogsDir = NodePath.join(canonicalReleaseRoot, RELEASE_LOGS_DIR_NAME);
  const logsDir = await resolveNonSymlinkDirectory(expectedLogsDir);
  if (logsDir === expectedLogsDir) {
    for (const entry of (await readdirOrUndefined(logsDir)) ?? []) {
      if (entry.isFile() && LOG_DIR_FILE_NAME.test(entry.name)) {
        await addIfRegularFile(NodePath.join(logsDir, entry.name));
      }
    }
  }
  return logs;
}

/** Newest `RELEASE_LOG_KEEP_COUNT` stay unless past the age ceiling; nothing under a day goes. */
export function planReleaseLogCleanup<
  T extends { readonly path: string; readonly mtimeMs: number },
>(logs: ReadonlyArray<T>, nowMs: number): Array<T> {
  const newestFirst = logs.toSorted(
    (a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
  return newestFirst.filter(
    (log, rank) =>
      log.mtimeMs <= nowMs - MIN_AGE_MS &&
      (rank >= RELEASE_LOG_KEEP_COUNT || log.mtimeMs <= nowMs - RELEASE_LOG_MAX_AGE_MS),
  );
}

async function unlinkIfUnchanged(snapshot: FileSnapshot): Promise<boolean> {
  if (!sameFile(await lstatOrUndefined(snapshot.path), snapshot)) return false;
  return NodeFSP.unlink(snapshot.path)
    .then(() => true)
    .catch((error: unknown) => {
      if (isTransientFsRaceError(error)) return false;
      throw error;
    });
}

/** Removes the folder only if it still holds exactly the files that were inspected. */
async function removeScratchIfUnchanged(candidate: ScratchCandidate): Promise<boolean> {
  const dirStat = await lstatOrUndefined(candidate.directory.path);
  if (
    !dirStat?.isDirectory() ||
    dirStat.dev !== candidate.directory.dev ||
    dirStat.ino !== candidate.directory.ino
  ) {
    return false;
  }
  const entries = await readdirOrUndefined(candidate.directory.path);
  if (!entries || entries.length !== candidate.children.length) return false;
  for (const child of candidate.children) {
    if (!sameFile(await lstatOrUndefined(child.path), child)) return false;
  }
  for (const child of candidate.children) {
    if (!(await unlinkIfUnchanged(child))) return false;
  }
  return NodeFSP.rmdir(candidate.directory.path)
    .then(() => true)
    .catch((error: unknown) => {
      // Something new arrived after the check: leave it for whoever wrote it.
      if (
        isTransientFsRaceError(error) ||
        (typeof error === "object" &&
          error !== null &&
          "code" in error &&
          (error.code === "ENOTEMPTY" || error.code === "EEXIST"))
      ) {
        return false;
      }
      throw error;
    });
}

/**
 * Sweep what release runs leave directly under a verified `release/` root: `.windows-release-*`
 * scratch folders from runs killed before their `finally`, and deploy/build logs beyond the bound.
 * Versioned artifacts are `releaseRetention.ts`'s job; operator folders are never touched.
 */
export async function cleanupReleaseHousekeeping(input: {
  readonly releaseRoot: string;
  readonly nowMs: number;
  readonly isEnabled: () => Promise<boolean>;
  /** A fresh process/open-file inventory. Unknown inventory must throw, never return empty. */
  readonly openPaths: (targetPaths?: ReadonlyArray<string>) => Promise<ReadonlySet<string>>;
  readonly isProcessAlive?: (pid: number) => boolean;
}): Promise<ReleaseHousekeepingResult> {
  const removed: Array<RemovedReleaseHousekeepingEntry> = [];
  const keptScratch: Array<KeptReleaseScratchEntry> = [];
  if (!(await input.isEnabled())) return { status: "disabled", removed, keptScratch };
  const canonicalReleaseRoot = await resolveVerifiedReleaseRoot(input.releaseRoot);
  if (!canonicalReleaseRoot) return { status: "unverified_root", removed, keptScratch };

  const scratchCandidates: Array<ScratchCandidate> = [];
  for (const entry of (await readdirOrUndefined(canonicalReleaseRoot)) ?? []) {
    if (!SCRATCH_DIR_NAME.test(entry.name)) continue;
    const path = NodePath.join(canonicalReleaseRoot, entry.name);
    const inspection = await inspectScratchDirectory({
      path,
      nowMs: input.nowMs,
      isProcessAlive: input.isProcessAlive ?? isProcessAlive,
    });
    if (inspection.kind === "candidate") scratchCandidates.push(inspection.candidate);
    else if (inspection.kind === "kept") keptScratch.push({ path, reason: inspection.reason });
  }
  const logCandidates = planReleaseLogCleanup(await collectLogs(canonicalReleaseRoot), input.nowMs);
  if (scratchCandidates.length === 0 && logCandidates.length === 0) {
    return { status: "nothing_to_clean", removed, keptScratch };
  }

  // Scoped lsof on a folder does not report files beneath it, so name every child too.
  const open = await input.openPaths([
    ...scratchCandidates.flatMap((candidate) => [
      candidate.directory.path,
      ...candidate.children.map((child) => child.path),
    ]),
    ...logCandidates.map((log) => log.path),
  ]);
  const openMatcher = await buildOpenFileMatcher(open);

  for (const candidate of scratchCandidates) {
    if (!(await input.isEnabled())) return { status: "disabled", removed, keptScratch };
    if (
      openMatcher.hasOpenWithin(candidate.directory.path) ||
      candidate.children.some((child) => openMatcher.isOpen(child.path, child.dev, child.ino))
    ) {
      keptScratch.push({ path: candidate.directory.path, reason: "open" });
      continue;
    }
    if (!(await removeScratchIfUnchanged(candidate))) {
      keptScratch.push({ path: candidate.directory.path, reason: "changed" });
      continue;
    }
    removed.push({
      kind: "scratch",
      path: candidate.directory.path,
      bytes: candidate.children.reduce((total, child) => total + child.size, 0),
    });
  }

  for (const log of logCandidates) {
    if (!(await input.isEnabled())) return { status: "disabled", removed, keptScratch };
    if (openMatcher.isOpen(log.path, log.dev, log.ino)) continue;
    if (await unlinkIfUnchanged(log)) {
      removed.push({ kind: "log", path: log.path, bytes: log.size });
    }
  }
  return {
    status: removed.length > 0 ? "cleaned" : "nothing_to_clean",
    removed,
    keptScratch,
  };
}
