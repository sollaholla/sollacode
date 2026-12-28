// @effect-diagnostics nodeBuiltinImport:off - Manage private per-worktree scratch directories, deleted-worktree process detection, and ephemeral cache hygiene without following symlinks.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { isForbiddenWorkspaceRootPath } from "@t3tools/shared/fileView";

/**
 * Environment variable exported to Vibe Builder, Reviewer, Release, Deploy,
 * and verification child processes pointing at a private (0700), automatically
 * retired out-of-worktree scratch root.
 */
export const SOLLA_SCRATCH_DIR_ENV = "SOLLA_SCRATCH_DIR";

const SCRATCH_OWNER_FILENAME = ".solla-scratch-owner.json";
const SCRATCH_ROOT_DIRNAME = "scratch";
const FALLBACK_TEMP_SCRATCH_DIRNAME = "solla-vibe-scratch";
const DIR_MODE_PRIVATE = 0o700;
const FILE_MODE_PRIVATE = 0o600;
const MIN_WORKTREE_BASENAME_PREFIXES = ["vibe-", "vibe-review-"] as const;

function defaultHostPlatform(): NodeJS.Platform {
  // eslint-disable-next-line t3code/no-global-process-runtime -- Fallback for standalone helpers; Effect callers pass HostProcessPlatform explicitly.
  return process.platform;
}

export type VibeScratchOwnerKind = "worktree" | "review" | "release" | "deploy" | "verification";

export interface VibeScratchOwnerMetadata {
  readonly version: 1;
  readonly kind: VibeScratchOwnerKind;
  readonly worktreePath?: string | null;
  readonly jobId?: string | null;
  readonly threadId?: string | null;
  readonly createdAt: string;
}

export interface ResolveManagedScratchRootOptions {
  readonly baseDir?: string | null;
  readonly stateDir?: string | null;
  readonly homeDir?: string | null;
  readonly osTmpDir?: string | null;
  readonly platform?: NodeJS.Platform;
}

function normalizeComparePath(target: string, windows: boolean): string {
  const unified = target.replaceAll("\\", "/").replace(/\/+$/u, "");
  return windows ? unified.toLowerCase() : unified;
}

function sanitizeSegment(raw: string, maxLen = 36): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return (cleaned || "job").slice(0, maxLen);
}

/**
 * Resolves a host directory for Solla's managed out-of-worktree scratch roots.
 * Guarantees the chosen directory sits outside `stateDir` (`userdata` / `dev`)
 * and passes `isForbiddenWorkspaceRootPath`, falling back to the host OS temp
 * directory if `baseDir/scratch` would violate path-containment rules.
 */
export function resolveManagedScratchRoot(options: ResolveManagedScratchRootOptions): string {
  const platform = options.platform ?? defaultHostPlatform();
  const windows = platform === "win32";
  const pathApi = windows ? NodePath.win32 : NodePath.posix;
  const homeDir = options.homeDir ?? NodeOS.homedir();
  const stateDir = options.stateDir ?? undefined;
  const baseDir = options.baseDir ?? undefined;
  const guardOptions = {
    ...(homeDir ? { homeDir } : {}),
    ...(stateDir ? { stateDir } : {}),
    ...(baseDir ? { baseDir } : {}),
  };

  const candidates: Array<string> = [];
  if (baseDir && baseDir.trim().length > 0) {
    candidates.push(pathApi.resolve(baseDir, SCRATCH_ROOT_DIRNAME));
  }
  const osTmp = options.osTmpDir?.trim() || NodeOS.tmpdir();
  if (osTmp) {
    candidates.push(pathApi.resolve(osTmp, FALLBACK_TEMP_SCRATCH_DIRNAME));
  }
  if (!windows) {
    candidates.push(pathApi.resolve("/tmp", FALLBACK_TEMP_SCRATCH_DIRNAME));
  }

  for (const candidate of candidates) {
    if (!isForbiddenWorkspaceRootPath(candidate, guardOptions)) {
      return candidate;
    }
  }
  return pathApi.resolve(windows ? osTmp : "/tmp", FALLBACK_TEMP_SCRATCH_DIRNAME);
}

/**
 * Deterministic per-worktree scratch path under `scratchRoot`. Hashing the
 * normalized worktree path prevents collisions across projects with identical
 * branch/item slugs and guarantees an unambiguous 1:1 owner mapping.
 */
export function deriveWorktreeScratchDir(
  scratchRoot: string,
  worktreePath: string,
  options: { readonly kind?: "worktree" | "review"; readonly platform?: NodeJS.Platform } = {},
): string {
  const windows = (options.platform ?? defaultHostPlatform()) === "win32";
  const pathApi = windows ? NodePath.win32 : NodePath.posix;
  const normalized = normalizeComparePath(pathApi.resolve(worktreePath), windows);
  const digest = NodeCrypto.createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  const slug = sanitizeSegment(pathApi.basename(worktreePath), 32);
  const prefix =
    options.kind === "review" || slug.startsWith("vibe-review-") ? "review" : "worktree";
  return pathApi.join(scratchRoot, `${prefix}-${slug}-${digest}`);
}

/**
 * Deterministic per-job scratch path for non-worktree Vibe jobs (standalone
 * Release/Deploy or isolated verification runs).
 */
export function deriveJobScratchDir(
  scratchRoot: string,
  kind: Exclude<VibeScratchOwnerKind, "worktree" | "review">,
  jobId: string,
  options: { readonly platform?: NodeJS.Platform } = {},
): string {
  const windows = (options.platform ?? defaultHostPlatform()) === "win32";
  const pathApi = windows ? NodePath.win32 : NodePath.posix;
  const digest = NodeCrypto.createHash("sha256")
    .update(`${kind}:${jobId}`)
    .digest("hex")
    .slice(0, 12);
  const slug = sanitizeSegment(jobId, 28);
  return pathApi.join(scratchRoot, `${kind}-${slug}-${digest}`);
}

/** Merges `SOLLA_SCRATCH_DIR` into a process environment when provided. */
export function withSollaScratchEnv<E extends NodeJS.ProcessEnv | undefined>(
  environment: E,
  scratchDir: string | null | undefined,
): NodeJS.ProcessEnv {
  if (!scratchDir || scratchDir.trim().length === 0) {
    return { ...environment };
  }
  return { ...environment, [SOLLA_SCRATCH_DIR_ENV]: scratchDir };
}

async function ensurePrivateDirectoryNoSymlink(dirPath: string): Promise<void> {
  const existing = await NodeFSP.lstat(dirPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing !== null) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`Refusing to use non-directory or symlink scratch path: ${dirPath}`);
    }
    if (defaultHostPlatform() !== "win32") {
      await NodeFSP.chmod(dirPath, DIR_MODE_PRIVATE).catch(() => undefined);
    }
    return;
  }
  await NodeFSP.mkdir(dirPath, { recursive: true, mode: DIR_MODE_PRIVATE });
  const created = await NodeFSP.lstat(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(`Scratch directory became a symlink or non-directory: ${dirPath}`);
  }
  if (defaultHostPlatform() !== "win32") {
    await NodeFSP.chmod(dirPath, DIR_MODE_PRIVATE).catch(() => undefined);
  }
}

/**
 * Provisions a private (`0700`) managed scratch directory and writes owner
 * metadata so orphan sweeps can identify inactive directories reliably without
 * following symlinks.
 */
export async function provisionManagedScratchDir(input: {
  readonly scratchRoot: string;
  readonly scratchDir: string;
  readonly owner: Omit<VibeScratchOwnerMetadata, "version" | "createdAt"> & {
    readonly createdAt?: string;
  };
}): Promise<string> {
  await ensurePrivateDirectoryNoSymlink(input.scratchRoot);
  const resolvedRoot = await NodeFSP.realpath(input.scratchRoot);
  const expectedParent = NodePath.dirname(input.scratchDir);
  const resolvedParent = await NodeFSP.realpath(expectedParent);
  if (
    normalizeComparePath(resolvedParent, defaultHostPlatform() === "win32") !==
    normalizeComparePath(resolvedRoot, defaultHostPlatform() === "win32")
  ) {
    throw new Error(`Scratch path escapes managed root: ${input.scratchDir}`);
  }
  await ensurePrivateDirectoryNoSymlink(input.scratchDir);
  const ownerPath = NodePath.join(input.scratchDir, SCRATCH_OWNER_FILENAME);
  const ownerStat = await NodeFSP.lstat(ownerPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (ownerStat !== null && (ownerStat.isSymbolicLink() || !ownerStat.isFile())) {
    throw new Error(
      `Refusing to overwrite symlink or non-file scratch owner metadata: ${ownerPath}`,
    );
  }
  const metadata: VibeScratchOwnerMetadata = {
    version: 1,
    kind: input.owner.kind,
    worktreePath: input.owner.worktreePath ?? null,
    jobId: input.owner.jobId ?? null,
    threadId: input.owner.threadId ?? null,
    // @effect-diagnostics-next-line globalDate:off
    createdAt: input.owner.createdAt ?? new Date().toISOString(),
  };
  await NodeFSP.writeFile(ownerPath, `${JSON.stringify(metadata, null, 2)}\n`, {
    encoding: "utf8",
    mode: FILE_MODE_PRIVATE,
  });
  return input.scratchDir;
}

export interface OpenHandleChecker {
  (dirPath: string): Promise<boolean>;
}

/**
 * Best-effort check for whether any live process holds open files inside
 * `dirPath`. Uses `lsof +D` on POSIX hosts (bounded timeout); falls back to
 * `false` when `lsof` is unavailable (e.g. Windows).
 */
export const defaultHasOpenHandlesInDir: OpenHandleChecker = (dirPath) => {
  if (defaultHostPlatform() === "win32") return Promise.resolve(false);
  const lsof = NodeFS.existsSync("/usr/sbin/lsof")
    ? "/usr/sbin/lsof"
    : NodeFS.existsSync("/usr/bin/lsof")
      ? "/usr/bin/lsof"
      : null;
  if (lsof === null) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    NodeChildProcess.execFile(
      lsof,
      ["-nP", "-Fp", "+D", dirPath],
      {
        timeout: 4_000,
        maxBuffer: 64 * 1024,
        env: { PATH: "/usr/bin:/bin:/usr/sbin" },
      },
      (error, stdout) => {
        if (stdout && stdout.trim().length > 0) {
          resolve(true);
          return;
        }
        // lsof exits 1 with empty stdout when no process has files open under dirPath.
        if (error && error.code === 1 && !error.killed) {
          resolve(false);
          return;
        }
        // Fail closed when lsof timed out or errored unexpectedly so active files are not removed.
        resolve(error !== null);
      },
    );
  });
};

export interface RetireScratchDirResult {
  readonly removed: boolean;
  readonly skippedReason?:
    | "missing"
    | "symlink"
    | "not-directory"
    | "open-handles"
    | "active"
    | "error";
  readonly error?: string;
}

/**
 * Safely retires a managed scratch directory: refuses symlinks, verifies no
 * active process holds open file handles inside it, then removes it recursively.
 */
export async function retireManagedScratchDir(
  scratchDir: string,
  options: {
    readonly hasOpenHandles?: OpenHandleChecker;
    /** Asked last, right before removal. Answering false keeps the directory. */
    readonly stillInactive?: () => Promise<boolean>;
    readonly dryRun?: boolean;
  } = {},
): Promise<RetireScratchDirResult> {
  const info = await NodeFSP.lstat(scratchDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (info === null) return { removed: false, skippedReason: "missing" };
  if (info.isSymbolicLink()) return { removed: false, skippedReason: "symlink" };
  if (!info.isDirectory()) return { removed: false, skippedReason: "not-directory" };

  const checkOpen = options.hasOpenHandles ?? defaultHasOpenHandlesInDir;
  if (await checkOpen(scratchDir)) {
    return { removed: false, skippedReason: "open-handles" };
  }
  if (options.stillInactive && !(await options.stillInactive().catch(() => false))) {
    return { removed: false, skippedReason: "active" };
  }
  if (options.dryRun) {
    return { removed: true };
  }
  try {
    await NodeFSP.rm(scratchDir, { recursive: true, force: true });
    return { removed: true };
  } catch (error) {
    return {
      removed: false,
      skippedReason: "error",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function readOwnerMetadataNoSymlink(
  entryDir: string,
): Promise<VibeScratchOwnerMetadata | null> {
  const ownerPath = NodePath.join(entryDir, SCRATCH_OWNER_FILENAME);
  const info = await NodeFSP.lstat(ownerPath).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isFile() || info.size > 64 * 1024) return null;
  try {
    const raw = await NodeFSP.readFile(ownerPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<VibeScratchOwnerMetadata>;
    if (parsed.version !== 1 || typeof parsed.kind !== "string") return null;
    return {
      version: 1,
      kind: parsed.kind as VibeScratchOwnerKind,
      worktreePath: typeof parsed.worktreePath === "string" ? parsed.worktreePath : null,
      jobId: typeof parsed.jobId === "string" ? parsed.jobId : null,
      threadId: typeof parsed.threadId === "string" ? parsed.threadId : null,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
    };
  } catch {
    return null;
  }
}

export interface SweepOrphanedScratchDirsOptions {
  readonly scratchRoot: string;
  readonly activeWorktreePaths?: ReadonlySet<string>;
  readonly activeJobIds?: ReadonlySet<string>;
  readonly activeThreadIds?: ReadonlySet<string>;
  /**
   * Set when the active sets may be missing entries, for example because the provider
   * sessions could not be read. Unlisted directories then get `unownedGraceMs` too.
   */
  readonly ownershipIncomplete?: boolean;
  /**
   * Checks an owner again right before its directory is removed. The active sets are a
   * snapshot, and a chat can start or resume while earlier directories are being swept.
   */
  readonly stillInactive?: (owner: VibeScratchOwnerMetadata) => Promise<boolean>;
  readonly dryRun?: boolean;
  readonly nowMs?: number;
  /** How long a directory whose owner is unknown must go unchanged before it counts as orphaned. */
  readonly unownedGraceMs?: number;
  readonly hasOpenHandles?: OpenHandleChecker;
  readonly platform?: NodeJS.Platform;
}

export interface SweepOrphanedScratchDirsResult {
  readonly removed: ReadonlyArray<string>;
  readonly skippedActive: ReadonlyArray<string>;
  readonly skippedUnsafe: ReadonlyArray<string>;
}

const MAX_RECENT_SCAN_DEPTH = 4;
const MAX_RECENT_SCAN_ENTRIES = 2_048;

/**
 * Whether anything inside `dir` changed after `sinceMs`. Writing to a nested file leaves the
 * folder's own timestamp alone, so this looks a few levels down, nearest entries first. It
 * never follows symlinks, and answers `whenTooLarge` for a folder too big to check fully.
 */
async function hasEntryModifiedSince(
  dir: string,
  sinceMs: number,
  whenTooLarge: boolean,
): Promise<boolean> {
  const queue = [{ path: dir, depth: 1 }];
  let scanned = 0;
  for (const current of queue) {
    const names = await NodeFSP.readdir(current.path).catch((): Array<string> => []);
    for (const name of names) {
      if (scanned >= MAX_RECENT_SCAN_ENTRIES) return whenTooLarge;
      scanned += 1;
      const path = NodePath.join(current.path, name);
      const stat = await NodeFSP.lstat(path).catch(() => null);
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.mtimeMs > sinceMs) return true;
      if (stat.isDirectory() && current.depth < MAX_RECENT_SCAN_DEPTH) {
        queue.push({ path, depth: current.depth + 1 });
      }
    }
  }
  return false;
}

/**
 * Sweeps orphaned scratch directories under `scratchRoot` whose owning
 * worktree, review checkout, thread, or verification run no longer exists and
 * has no open file handles. Never follows symlinks.
 */
export async function sweepOrphanedScratchDirs(
  options: SweepOrphanedScratchDirsOptions,
): Promise<SweepOrphanedScratchDirsResult> {
  const windows = (options.platform ?? defaultHostPlatform()) === "win32";
  const removed: Array<string> = [];
  const skippedActive: Array<string> = [];
  const skippedUnsafe: Array<string> = [];
  // @effect-diagnostics-next-line globalDate:off
  const nowMs = options.nowMs ?? Date.now();
  const unownedGraceMs = options.unownedGraceMs ?? 15 * 60 * 1_000;

  const rootStat = await NodeFSP.lstat(options.scratchRoot).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { removed, skippedActive, skippedUnsafe };
  }

  const normalizedActiveWorktrees = new Set<string>(
    [...(options.activeWorktreePaths ?? [])].map((p) => normalizeComparePath(p, windows)),
  );

  const entries = await NodeFSP.readdir(options.scratchRoot, { withFileTypes: true }).catch(
    () => [],
  );
  for (const entry of entries) {
    const entryPath = NodePath.join(options.scratchRoot, entry.name);
    const stat = await NodeFSP.lstat(entryPath).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      skippedUnsafe.push(entryPath);
      continue;
    }

    const owner = await readOwnerMetadataNoSymlink(entryPath);
    if (owner !== null) {
      if (owner.threadId && options.activeThreadIds?.has(owner.threadId)) {
        skippedActive.push(entryPath);
        continue;
      }
      if (owner.jobId && options.activeJobIds?.has(owner.jobId)) {
        skippedActive.push(entryPath);
        continue;
      }
      if (owner.worktreePath) {
        const key = normalizeComparePath(owner.worktreePath, windows);
        if (normalizedActiveWorktrees.has(key) || NodeFS.existsSync(owner.worktreePath)) {
          skippedActive.push(entryPath);
          continue;
        }
      }
    }

    // Not being listed as active proves nothing when a list this owner needs is missing.
    const ownershipUnknown =
      owner === null ||
      options.ownershipIncomplete === true ||
      (!owner.worktreePath && !owner.jobId && !owner.threadId) ||
      (Boolean(owner.threadId) && options.activeThreadIds === undefined) ||
      (Boolean(owner.jobId) && options.activeJobIds === undefined);
    if (ownershipUnknown) {
      const graceStartMs = nowMs - unownedGraceMs;
      if (
        stat.mtimeMs > graceStartMs ||
        Date.parse(owner?.createdAt ?? "") > graceStartMs ||
        // A later sweep can settle a recorded owner. Without a record it never could, so a
        // large folder would stay forever.
        (await hasEntryModifiedSince(entryPath, graceStartMs, owner !== null))
      ) {
        skippedActive.push(entryPath);
        continue;
      }
    }

    const { stillInactive } = options;
    const retired = await retireManagedScratchDir(entryPath, {
      ...(options.hasOpenHandles ? { hasOpenHandles: options.hasOpenHandles } : {}),
      ...(owner !== null && stillInactive ? { stillInactive: () => stillInactive(owner) } : {}),
      ...(options.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
    });
    if (retired.removed) {
      removed.push(entryPath);
    } else if (retired.skippedReason === "open-handles" || retired.skippedReason === "active") {
      skippedActive.push(entryPath);
    } else if (retired.skippedReason !== "missing") {
      skippedUnsafe.push(entryPath);
    }
  }

  return { removed, skippedActive, skippedUnsafe };
}

export interface ProcessSnapshotEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly command: string;
  readonly executable?: string | null;
  readonly cwd?: string | null;
}

export interface DeletedWorktreeOrphanProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly worktreePath: string;
  readonly command: string;
  readonly matchedVia: "cwd" | "argv" | "executable";
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Extracts a managed Vibe worktree directory path (`<managedRoot>/<project>/vibe-...`)
 * from a command line, executable path, or working directory string.
 */
export function extractManagedVibeWorktreePath(
  text: string,
  managedWorktreesDirs: ReadonlyArray<string>,
  windows = defaultHostPlatform() === "win32",
): string | null {
  if (!text) return null;
  const normalizedText = windows ? text.replaceAll("\\", "/") : text;
  for (const root of managedWorktreesDirs) {
    const cleanRoot = normalizeComparePath(root, false);
    if (!cleanRoot) continue;
    const flags = windows ? "iu" : "u";
    const pattern = new RegExp(
      `(${escapeRegExp(cleanRoot)}/[^/\\s"':;]+/vibe-[^/\\s"':;]+)(?=/|\\s|$|["':;])`,
      flags,
    );
    const match = pattern.exec(normalizedText);
    if (match?.[1]) {
      const base = NodePath.posix.basename(match[1]);
      if (MIN_WORKTREE_BASENAME_PREFIXES.some((prefix) => base.startsWith(prefix))) {
        return windows ? match[1].replaceAll("/", "\\") : match[1];
      }
    }
  }
  return null;
}

function collectAncestorPids(
  selfPid: number,
  processes: ReadonlyArray<ProcessSnapshotEntry>,
): Set<number> {
  const byPid = new Map<number, ProcessSnapshotEntry>(processes.map((p) => [p.pid, p]));
  const ancestors = new Set<number>([selfPid]);
  let current = byPid.get(selfPid);
  let depth = 0;
  while (current && current.ppid > 1 && depth < 64) {
    if (ancestors.has(current.ppid)) break;
    ancestors.add(current.ppid);
    current = byPid.get(current.ppid);
    depth += 1;
  }
  return ancestors;
}

/**
 * Reads live process snapshots (PID, PPID, command line, and best-effort CWD)
 * on POSIX hosts without modifying anything.
 */
export async function listHostProcessesPosix(): Promise<ReadonlyArray<ProcessSnapshotEntry>> {
  if (defaultHostPlatform() === "win32") return [];
  const psOutput = await new Promise<string>((resolve) => {
    NodeChildProcess.execFile(
      "/bin/ps",
      ["-axo", "pid=,ppid=,command="],
      { timeout: 5_000, maxBuffer: 4 * 1024 * 1024, env: { PATH: "/usr/bin:/bin" } },
      (error, stdout) => {
        resolve(error ? "" : stdout);
      },
    );
  });
  if (!psOutput) return [];

  const entries: Array<{ pid: number; ppid: number; command: string }> = [];
  for (const rawLine of psOutput.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(rawLine);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const command = match[3]!.trim();
    if (!Number.isFinite(pid) || pid <= 1 || !command) continue;
    entries.push({ pid, ppid, command });
  }

  // Best-effort CWD lookup via lsof on macOS/POSIX (single call) or /proc on Linux.
  const cwdByPid = new Map<number, string>();
  if (defaultHostPlatform() === "linux") {
    for (const entry of entries) {
      const target = await NodeFSP.readlink(`/proc/${entry.pid}/cwd`).catch(() => null);
      if (target) cwdByPid.set(entry.pid, target);
    }
  } else {
    const lsof = NodeFS.existsSync("/usr/sbin/lsof")
      ? "/usr/sbin/lsof"
      : NodeFS.existsSync("/usr/bin/lsof")
        ? "/usr/bin/lsof"
        : null;
    if (lsof !== null) {
      const lsofOut = await new Promise<string>((resolve) => {
        NodeChildProcess.execFile(
          lsof,
          ["-nP", "-a", "-d", "cwd", "-F", "pn"],
          { timeout: 5_000, maxBuffer: 4 * 1024 * 1024, env: { PATH: "/usr/bin:/bin:/usr/sbin" } },
          (_error, stdout) => {
            resolve(stdout || "");
          },
        );
      });
      let currentPid: number | null = null;
      for (const line of lsofOut.split(/\r?\n/u)) {
        if (line.startsWith("p")) {
          const parsed = Number(line.slice(1));
          currentPid = Number.isFinite(parsed) ? parsed : null;
        } else if (line.startsWith("n") && currentPid !== null) {
          cwdByPid.set(currentPid, line.slice(1));
        }
      }
    }
  }

  return entries.map((entry) => ({
    ...entry,
    executable: entry.command.split(/\s+/u)[0] ?? null,
    cwd: cwdByPid.get(entry.pid) ?? null,
  }));
}

export interface DetectDeletedWorktreeProcessesOptions {
  readonly managedWorktreesDirs: ReadonlyArray<string>;
  /** Exact managed worktree path to target (e.g. during retirement), or omitted for all deleted worktrees. */
  readonly targetWorktreePath?: string;
  readonly processes?: ReadonlyArray<ProcessSnapshotEntry>;
  readonly pathExists?: (path: string) => boolean;
  readonly selfPid?: number;
  readonly platform?: NodeJS.Platform;
}

/**
 * Finds running processes whose cwd, executable, or argv references an
 * already-deleted managed Vibe worktree directory, excluding self, ancestors,
 * live worktrees, and unrelated user processes.
 */
export async function detectDeletedWorktreeProcesses(
  options: DetectDeletedWorktreeProcessesOptions,
): Promise<ReadonlyArray<DeletedWorktreeOrphanProcess>> {
  const windows = (options.platform ?? defaultHostPlatform()) === "win32";
  if (options.managedWorktreesDirs.length === 0) return [];
  const processes = options.processes ?? (await listHostProcessesPosix());
  if (processes.length === 0) return [];
  const selfPid = options.selfPid ?? process.pid;
  const protectedPids = collectAncestorPids(selfPid, processes);
  const exists = options.pathExists ?? ((target: string) => NodeFS.existsSync(target));
  const targetKey = options.targetWorktreePath
    ? normalizeComparePath(options.targetWorktreePath, windows)
    : null;

  const matches: Array<DeletedWorktreeOrphanProcess> = [];
  for (const proc of processes) {
    if (proc.pid <= 1 || protectedPids.has(proc.pid)) continue;
    const candidates: Array<{
      readonly matchedVia: "cwd" | "executable" | "argv";
      readonly worktreePath: string | null;
    }> = [
      {
        matchedVia: "cwd",
        worktreePath: proc.cwd
          ? extractManagedVibeWorktreePath(proc.cwd, options.managedWorktreesDirs, windows)
          : null,
      },
      {
        matchedVia: "executable",
        worktreePath: proc.executable
          ? extractManagedVibeWorktreePath(proc.executable, options.managedWorktreesDirs, windows)
          : null,
      },
      {
        matchedVia: "argv",
        worktreePath: extractManagedVibeWorktreePath(
          proc.command,
          options.managedWorktreesDirs,
          windows,
        ),
      },
    ];
    const hit = candidates.find((c) => c.worktreePath !== null);
    if (!hit?.worktreePath) continue;
    const hitKey = normalizeComparePath(hit.worktreePath, windows);
    if (targetKey !== null && hitKey !== targetKey) continue;
    // Never touch processes belonging to a live worktree still present on disk.
    if (exists(hit.worktreePath)) continue;

    matches.push({
      pid: proc.pid,
      ppid: proc.ppid,
      worktreePath: hit.worktreePath,
      command: proc.command,
      matchedVia: hit.matchedVia,
    });
  }
  return matches;
}

export interface CleanupDeletedWorktreeProcessesResult {
  readonly detected: ReadonlyArray<DeletedWorktreeOrphanProcess>;
  readonly terminatedPids: ReadonlyArray<number>;
  readonly failedPids: ReadonlyArray<number>;
}

/**
 * Detects (and when `dryRun` is false, gracefully terminates via SIGTERM) stale
 * processes referencing already-deleted managed Vibe worktrees.
 */
export async function cleanupDeletedWorktreeProcesses(
  options: DetectDeletedWorktreeProcessesOptions & {
    readonly dryRun?: boolean;
    readonly signalProcess?: (pid: number, signal: NodeJS.Signals) => void;
  },
): Promise<CleanupDeletedWorktreeProcessesResult> {
  const detected = await detectDeletedWorktreeProcesses(options);
  if (options.dryRun || detected.length === 0) {
    return { detected, terminatedPids: [], failedPids: [] };
  }
  const signalProcess =
    options.signalProcess ??
    ((pid: number, signal: NodeJS.Signals) => {
      process.kill(pid, signal);
    });
  const terminatedPids: Array<number> = [];
  const failedPids: Array<number> = [];
  // Terminate children before parents so supervisors do not respawn mid-cleanup.
  const ordered = [...detected].toSorted((a, b) => b.pid - a.pid);
  for (const proc of ordered) {
    try {
      signalProcess(proc.pid, "SIGTERM");
      terminatedPids.push(proc.pid);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ESRCH") {
        terminatedPids.push(proc.pid);
      } else {
        failedPids.push(proc.pid);
      }
    }
  }
  return { detected, terminatedPids, failedPids };
}

const LEGACY_CACHE_SUBDIRS = [
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
] as const;

export interface LegacyCacheHygieneOptions {
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly dryRun?: boolean;
  readonly hasOpenHandles?: OpenHandleChecker;
  readonly legacyProcessRunning?: boolean;
}

export interface LegacyCacheHygieneResult {
  readonly removedPaths: ReadonlyArray<string>;
  readonly reclaimedBytes: number;
  readonly skippedPaths: ReadonlyArray<string>;
}

async function measureDirectoryNoSymlink(target: string): Promise<number | null> {
  const info = await NodeFSP.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info === undefined) return 0;
  if (info.isSymbolicLink()) return null;
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return null;
  let total = 0;
  const entries = await NodeFSP.readdir(target, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const childBytes = await measureDirectoryNoSymlink(NodePath.join(target, entry.name));
    if (childBytes === null) return null;
    total += childBytes;
  }
  return total;
}

/**
 * Resolves confirmed obsolete pre-rename Electron cache roots (never live
 * userData, databases, cookies, or browser profiles).
 */
export function resolveObsoletePreRenameCacheRoots(
  options: {
    readonly homeDir?: string;
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): ReadonlyArray<string> {
  const platform = options.platform ?? defaultHostPlatform();
  const homeDir = options.homeDir ?? NodeOS.homedir();
  const env = options.env ?? process.env;
  if (platform === "darwin") {
    return [NodePath.join(homeDir, "Library", "Caches", "t3code")];
  }
  if (platform === "win32") {
    const localAppData =
      env.LOCALAPPDATA?.trim() || NodePath.win32.join(homeDir, "AppData", "Local");
    return [NodePath.win32.join(localAppData, "t3code")];
  }
  const xdgCache = env.XDG_CACHE_HOME?.trim() || NodePath.join(homeDir, ".cache");
  return [NodePath.join(xdgCache, "t3code")];
}

/**
 * Safely clears confirmed inactive pre-rename Electron cache subdirectories
 * (`Cache`, `Code Cache`, `GPUCache`, etc.) without touching user profiles,
 * cookies, databases, or symlinks.
 */
export async function sweepObsoletePreRenameCaches(
  options: LegacyCacheHygieneOptions = {},
): Promise<LegacyCacheHygieneResult> {
  const removedPaths: Array<string> = [];
  const skippedPaths: Array<string> = [];
  let reclaimedBytes = 0;
  if (options.legacyProcessRunning) {
    return { removedPaths, reclaimedBytes, skippedPaths };
  }
  const checkOpen = options.hasOpenHandles ?? defaultHasOpenHandlesInDir;
  const roots = resolveObsoletePreRenameCacheRoots(options);
  for (const root of roots) {
    const rootStat = await NodeFSP.lstat(root).catch(() => null);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
    for (const subdir of LEGACY_CACHE_SUBDIRS) {
      const candidate = NodePath.join(root, subdir);
      const stat = await NodeFSP.lstat(candidate).catch(() => null);
      if (!stat) continue;
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        skippedPaths.push(candidate);
        continue;
      }
      const bytes = await measureDirectoryNoSymlink(candidate);
      if (bytes === null) {
        skippedPaths.push(candidate);
        continue;
      }
      if (await checkOpen(candidate)) {
        skippedPaths.push(candidate);
        continue;
      }
      if (!options.dryRun) {
        await NodeFSP.rm(candidate, { recursive: true, force: true }).catch(() => undefined);
      }
      removedPaths.push(candidate);
      reclaimedBytes += bytes;
    }
    // Remove the empty legacy wrapper folder itself if nothing else remains inside.
    if (!options.dryRun) {
      const remaining = await NodeFSP.readdir(root).catch(() => ["keep"]);
      if (remaining.length === 0) {
        await NodeFSP.rmdir(root).catch(() => undefined);
      }
    }
  }
  return { removedPaths, reclaimedBytes, skippedPaths };
}

export interface EphemeralRetentionPolicy {
  readonly maxBytes: number;
  readonly maxAgeMs: number;
  readonly minAgeMs: number;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
const MiB = 1024 ** 2;

export const DEFAULT_EPHEMERAL_ARTIFACT_POLICIES: Readonly<
  Record<"browser-artifacts" | "review-evidence" | "thumbnails", EphemeralRetentionPolicy>
> = {
  "browser-artifacts": { maxBytes: 512 * MiB, maxAgeMs: 7 * DAY_MS, minAgeMs: 2 * 60 * 60 * 1_000 },
  "review-evidence": { maxBytes: 512 * MiB, maxAgeMs: 14 * DAY_MS, minAgeMs: DAY_MS },
  thumbnails: { maxBytes: 512 * MiB, maxAgeMs: 14 * DAY_MS, minAgeMs: 6 * 60 * 60 * 1_000 },
};

export interface EphemeralRetentionResult {
  readonly removedPaths: ReadonlyArray<string>;
  readonly reclaimedBytes: number;
  readonly skippedUnsafe: ReadonlyArray<string>;
}

/**
 * Enforces bounded age + byte-budget retention (oldest first) on one
 * Solla-managed ephemeral artifact directory (`browser-artifacts`,
 * `review-evidence`, or `thumbnails`). Never follows symlinks and protects
 * entries newer than `minAgeMs` or holding open file handles.
 */
export async function enforceBoundedArtifactRetention(input: {
  readonly directory: string;
  readonly policy: EphemeralRetentionPolicy;
  readonly nowMs?: number;
  readonly dryRun?: boolean;
  readonly activeNames?: ReadonlySet<string>;
  readonly hasOpenHandles?: OpenHandleChecker;
}): Promise<EphemeralRetentionResult> {
  // @effect-diagnostics-next-line globalDate:off
  const nowMs = input.nowMs ?? Date.now();
  const removedPaths: Array<string> = [];
  const skippedUnsafe: Array<string> = [];
  let reclaimedBytes = 0;

  const rootStat = await NodeFSP.lstat(input.directory).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { removedPaths, reclaimedBytes, skippedUnsafe };
  }

  const checkOpen = input.hasOpenHandles ?? defaultHasOpenHandlesInDir;
  const entries = await NodeFSP.readdir(input.directory, { withFileTypes: true }).catch(() => []);
  const measured: Array<{
    readonly name: string;
    readonly path: string;
    readonly bytes: number;
    readonly mtimeMs: number;
    readonly isDirectory: boolean;
  }> = [];

  for (const entry of entries) {
    const entryPath = NodePath.join(input.directory, entry.name);
    const stat = await NodeFSP.lstat(entryPath).catch(() => null);
    if (!stat || stat.isSymbolicLink()) {
      skippedUnsafe.push(entryPath);
      continue;
    }
    const bytes = stat.isDirectory()
      ? await measureDirectoryNoSymlink(entryPath)
      : stat.isFile()
        ? stat.size
        : null;
    if (bytes === null) {
      skippedUnsafe.push(entryPath);
      continue;
    }
    measured.push({
      name: entry.name,
      path: entryPath,
      bytes,
      mtimeMs: stat.mtimeMs,
      isDirectory: stat.isDirectory(),
    });
  }

  let remainingBytes = measured.reduce((sum, entry) => sum + entry.bytes, 0);
  const oldestFirst = measured.toSorted(
    (a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name),
  );

  for (const entry of oldestFirst) {
    if (input.activeNames?.has(entry.name)) continue;
    const ageMs = nowMs - entry.mtimeMs;
    if (ageMs < input.policy.minAgeMs) continue;
    const overAge = ageMs > input.policy.maxAgeMs;
    const overBudget = remainingBytes > input.policy.maxBytes;
    if (!overAge && !overBudget) continue;
    if (entry.isDirectory && (await checkOpen(entry.path))) continue;
    if (!input.dryRun) {
      await NodeFSP.rm(entry.path, { recursive: true, force: true }).catch(() => undefined);
    }
    removedPaths.push(entry.path);
    reclaimedBytes += entry.bytes;
    remainingBytes -= entry.bytes;
  }

  return { removedPaths, reclaimedBytes, skippedUnsafe };
}

export interface PruneSollaCacheResult {
  readonly removed: boolean;
  readonly reclaimedBytes: number;
  readonly skippedReason?: "missing" | "symlink" | "open-handles" | "unsafe";
}

/**
 * Safely prunes disposable `.solla-cache` inside a Vibe worktree (e.g. on
 * review/merge handoff or reviewer worktree teardown). Rejects symlinks and
 * skips directories with live open handles.
 */
export async function pruneWorktreeSollaCache(
  worktreePath: string,
  options: {
    readonly dryRun?: boolean;
    readonly hasOpenHandles?: OpenHandleChecker;
  } = {},
): Promise<PruneSollaCacheResult> {
  const cacheDir = NodePath.join(worktreePath, ".solla-cache");
  const stat = await NodeFSP.lstat(cacheDir).catch(() => null);
  if (!stat) return { removed: false, reclaimedBytes: 0, skippedReason: "missing" };
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { removed: false, reclaimedBytes: 0, skippedReason: "symlink" };
  }
  const bytes = await measureDirectoryNoSymlink(cacheDir);
  if (bytes === null) {
    return { removed: false, reclaimedBytes: 0, skippedReason: "unsafe" };
  }
  const checkOpen = options.hasOpenHandles ?? defaultHasOpenHandlesInDir;
  if (await checkOpen(cacheDir)) {
    return { removed: false, reclaimedBytes: 0, skippedReason: "open-handles" };
  }
  if (!options.dryRun) {
    await NodeFSP.rm(cacheDir, { recursive: true, force: true }).catch(() => undefined);
  }
  return { removed: true, reclaimedBytes: bytes };
}

export interface ExternalWorktreeCacheRule {
  /** Human-readable identifier (e.g., "heist-project-cache"). */
  readonly id: string;
  /** Parent directory containing per-worktree external cache directories. */
  readonly cacheRoot: string;
  /**
   * Computes the exact single-segment subdirectory name under `cacheRoot` owned
   * by `worktreePath`, or `null` when this rule does not apply.
   */
  readonly entryNameForWorktree: (worktreePath: string) => string | null;
}

export interface ExternalWorktreeCacheRetirementResult {
  readonly removedPaths: ReadonlyArray<string>;
  readonly reclaimedBytes: number;
  readonly skippedPaths: ReadonlyArray<string>;
}

function isSinglePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\")
  );
}

/**
 * Default opt-in external per-worktree cache rules for known local engine
 * caches keyed by worktree path (never touches user data, saves, or active
 * main-checkout caches). Callers must pass explicit `rules` or opt in via
 * `resolveDefaultExternalWorktreeCacheRules`.
 */
export function resolveDefaultExternalWorktreeCacheRules(
  options: {
    readonly homeDir?: string;
    readonly platform?: NodeJS.Platform;
  } = {},
): ReadonlyArray<ExternalWorktreeCacheRule> {
  const platform = options.platform ?? defaultHostPlatform();
  const homeDir = options.homeDir ?? NodeOS.homedir();
  if (platform !== "darwin") return [];
  const heistProjectsRoot = NodePath.join(homeDir, "Library", "Caches", "Heist", "projects");
  return [
    {
      id: "heist-project-cache",
      cacheRoot: heistProjectsRoot,
      entryNameForWorktree: (worktreePath) => {
        const normalized = worktreePath.replace(/\/+$/u, "");
        if (!normalized) return null;
        return NodeCrypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
      },
    },
  ];
}

/**
 * Safely retires external per-worktree cache subdirectories matching a retired
 * Vibe worktree path. Guarantees canonical parent containment inside each
 * rule's `cacheRoot`, rejects symlinks, skips any path still referenced by
 * `activeWorktreePaths`, and skips directories with open handles.
 */
export async function retireExternalWorktreeCaches(input: {
  readonly worktreePath: string;
  readonly rules: ReadonlyArray<ExternalWorktreeCacheRule>;
  readonly activeWorktreePaths?: ReadonlySet<string>;
  readonly platform?: NodeJS.Platform;
  readonly dryRun?: boolean;
  readonly hasOpenHandles?: OpenHandleChecker;
}): Promise<ExternalWorktreeCacheRetirementResult> {
  const removedPaths: Array<string> = [];
  const skippedPaths: Array<string> = [];
  let reclaimedBytes = 0;
  const windows = (input.platform ?? defaultHostPlatform()) === "win32";
  const normalizedWorktree = normalizeComparePath(input.worktreePath, windows);
  const activeNormalized = new Set(
    [...(input.activeWorktreePaths ?? [])].map((entry) => normalizeComparePath(entry, windows)),
  );
  if (activeNormalized.has(normalizedWorktree)) {
    return { removedPaths, reclaimedBytes, skippedPaths };
  }

  const checkOpen = input.hasOpenHandles ?? defaultHasOpenHandlesInDir;
  for (const rule of input.rules) {
    const entryName = rule.entryNameForWorktree(input.worktreePath);
    if (!entryName || !isSinglePathSegment(entryName)) continue;

    // Never collide with an active worktree that hashes to the same cache dir.
    let ownedByActive = false;
    for (const activePath of input.activeWorktreePaths ?? []) {
      if (rule.entryNameForWorktree(activePath) === entryName) {
        ownedByActive = true;
        break;
      }
    }
    if (ownedByActive) continue;

    const rootStat = await NodeFSP.lstat(rule.cacheRoot).catch(() => null);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
    const canonicalRoot = await NodeFSP.realpath(rule.cacheRoot).catch(() => null);
    if (!canonicalRoot) continue;

    const candidate = NodePath.join(canonicalRoot, entryName);
    const stat = await NodeFSP.lstat(candidate).catch(() => null);
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      skippedPaths.push(candidate);
      continue;
    }
    const canonicalParent = await NodeFSP.realpath(NodePath.dirname(candidate)).catch(() => null);
    if (
      !canonicalParent ||
      normalizeComparePath(canonicalParent, windows) !==
        normalizeComparePath(canonicalRoot, windows)
    ) {
      skippedPaths.push(candidate);
      continue;
    }
    const bytes = await measureDirectoryNoSymlink(candidate);
    if (bytes === null) {
      skippedPaths.push(candidate);
      continue;
    }
    if (await checkOpen(candidate)) {
      skippedPaths.push(candidate);
      continue;
    }
    if (!input.dryRun) {
      await NodeFSP.rm(candidate, { recursive: true, force: true }).catch(() => undefined);
    }
    removedPaths.push(candidate);
    reclaimedBytes += bytes;
  }

  return { removedPaths, reclaimedBytes, skippedPaths };
}

async function measureDirectoryNoSymlinkWithNewestMtime(
  dir: string,
  depth = 0,
): Promise<{ readonly bytes: number; readonly newestMtimeMs: number } | null> {
  if (depth > 16) return null;
  const rootStat = await NodeFSP.lstat(dir).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  let bytes = 0;
  let newestMtimeMs = rootStat.mtimeMs;
  const entries = await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return null;
  for (const entry of entries) {
    const fullPath = NodePath.join(dir, entry.name);
    const stat = await NodeFSP.lstat(fullPath).catch(() => null);
    if (!stat) continue;
    if (stat.isSymbolicLink()) return null;
    if (stat.mtimeMs > newestMtimeMs) newestMtimeMs = stat.mtimeMs;
    if (stat.isDirectory()) {
      const sub = await measureDirectoryNoSymlinkWithNewestMtime(fullPath, depth + 1);
      if (sub === null) return null;
      bytes += sub.bytes;
      if (sub.newestMtimeMs > newestMtimeMs) newestMtimeMs = sub.newestMtimeMs;
    } else if (stat.isFile()) {
      bytes += stat.size;
    }
  }
  return { bytes, newestMtimeMs };
}

const DEFAULT_ORPHAN_EXTERNAL_CACHE_MIN_AGE_MS = 60 * 60 * 1_000;

/**
 * Periodically sweeps already-orphaned external per-worktree cache directories
 * under each configured rule's `cacheRoot`. Preserves any entry belonging to
 * `activeWorktreePaths` (both raw and canonical paths), skips entries touched
 * within `minAgeMs` (default 1 hour), rejects symlinks, enforces canonical
 * parent containment, and skips directories with open handles.
 */
export async function sweepOrphanedExternalWorktreeCaches(input: {
  readonly rules: ReadonlyArray<ExternalWorktreeCacheRule>;
  readonly activeWorktreePaths?: ReadonlySet<string>;
  readonly minAgeMs?: number;
  readonly nowMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly dryRun?: boolean;
  readonly hasOpenHandles?: OpenHandleChecker;
}): Promise<ExternalWorktreeCacheRetirementResult> {
  const removedPaths: Array<string> = [];
  const skippedPaths: Array<string> = [];
  let reclaimedBytes = 0;
  const windows = (input.platform ?? defaultHostPlatform()) === "win32";
  // @effect-diagnostics-next-line globalDate:off
  const nowMs = input.nowMs ?? Date.now();
  const minAgeMs = input.minAgeMs ?? DEFAULT_ORPHAN_EXTERNAL_CACHE_MIN_AGE_MS;
  const checkOpen = input.hasOpenHandles ?? defaultHasOpenHandlesInDir;

  const expandedActivePaths = new Set<string>(input.activeWorktreePaths ?? []);
  for (const activePath of input.activeWorktreePaths ?? []) {
    const resolved = await NodeFSP.realpath(activePath).catch(() => null);
    if (resolved) expandedActivePaths.add(resolved);
  }

  for (const rule of input.rules) {
    const rootStat = await NodeFSP.lstat(rule.cacheRoot).catch(() => null);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
    const canonicalRoot = await NodeFSP.realpath(rule.cacheRoot).catch(() => null);
    if (!canonicalRoot) continue;

    const activeEntries = new Set<string>();
    for (const activePath of expandedActivePaths) {
      const name = rule.entryNameForWorktree(activePath);
      if (name && isSinglePathSegment(name)) activeEntries.add(name);
    }

    const entries = await NodeFSP.readdir(canonicalRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!isSinglePathSegment(entry.name)) continue;
      const candidate = NodePath.join(canonicalRoot, entry.name);
      if (activeEntries.has(entry.name)) continue;

      const stat = await NodeFSP.lstat(candidate).catch(() => null);
      if (!stat) continue;
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        skippedPaths.push(candidate);
        continue;
      }
      const canonicalParent = await NodeFSP.realpath(NodePath.dirname(candidate)).catch(() => null);
      if (
        !canonicalParent ||
        normalizeComparePath(canonicalParent, windows) !==
          normalizeComparePath(canonicalRoot, windows)
      ) {
        skippedPaths.push(candidate);
        continue;
      }
      const measured = await measureDirectoryNoSymlinkWithNewestMtime(candidate);
      if (measured === null) {
        skippedPaths.push(candidate);
        continue;
      }
      if (nowMs - measured.newestMtimeMs < minAgeMs) {
        skippedPaths.push(candidate);
        continue;
      }
      if (await checkOpen(candidate)) {
        skippedPaths.push(candidate);
        continue;
      }
      if (!input.dryRun) {
        await NodeFSP.rm(candidate, { recursive: true, force: true }).catch(() => undefined);
      }
      removedPaths.push(candidate);
      reclaimedBytes += measured.bytes;
    }
  }

  return { removedPaths, reclaimedBytes, skippedPaths };
}
