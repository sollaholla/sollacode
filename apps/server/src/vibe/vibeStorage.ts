// @effect-diagnostics nodeBuiltinImport:off - Probe the actual Git checkout destination.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  NonNegativeInt,
  type BackupWorktreesStatus,
  type VibeStorageCleanupResult,
} from "@t3tools/contracts";
import {
  hasGitMetadataSegment,
  isForbiddenWorkspaceRootPath,
  isUncPath,
} from "@t3tools/shared/fileView";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import type { ProjectWorktreeFolders } from "../persistence/ProjectWorktreeFolders.ts";
import { walkFolder } from "../project/ProjectFolderUsage.ts";
import {
  driveOf,
  listSpacePromises,
  nearestExistingPath,
  openSpaceClaim,
  unmeasuredSpacePromises,
  type SpaceClaim,
} from "./spacePromises.ts";
import { sameVolume } from "./verification/runsDirectory.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import type { VibeGitRunner } from "./vibeGit.ts";
import { makeStampedAnswers, refStamp } from "./vibeRefStamp.ts";

// All boards in the server share a managed worktrees root. Keep admission,
// checkout and retirement in one lane even for aliases and nested mounts.
// Never wait for this permit while holding the board mutation lock.
const disk = Semaphore.makeUnsafe(1);
export const withWorktreeDisk = Semaphore.withPermits(disk, 1);

export const worktreeDiskDirectory = (worktreesDir: string, root: string) =>
  NodePath.join(worktreesDir, NodePath.basename(root));

const GiB = 1024 ** 3;
/** Room left for Git's own writes during a checkout. */
const WORKTREE_BUFFER_BYTES = GiB / 4;

/**
 * When a backup worktrees directory is configured and primary free headroom drops
 * below this threshold (or below `2.5 * reserve`, or fails checkout budget), new
 * Vibe worktrees spill over onto the backup directory automatically. Applies
 * unless the owner set a number of their own.
 */
export const VIBE_OVERFLOW_HEADROOM_BYTES = 25 * GiB;

/** How much more room to ask for after a drive filled up during a checkout. */
export const VIBE_FULL_DRIVE_EXTRA_BYTES = GiB;

/**
 * Whether a drive that filled up has clearly more room than it had then. An
 * unknown reading is no sign of that.
 */
export const hasFreedSpace = (freeThen: number | null, freeNow: number | null) =>
  freeThen !== null && freeNow !== null && freeNow >= freeThen + VIBE_FULL_DRIVE_EXTRA_BYTES;

export interface ResolveBackupWorktreesDirOptions {
  readonly homeDir?: string;
  readonly primaryWorktreesDir?: string;
  readonly stateDir?: string;
  readonly baseDir?: string;
  readonly platform?: NodeJS.Platform;
}

function normalizePathForCompare(target: string, windows: boolean): string {
  const unified = target.replaceAll("\\", "/").replace(/\/+$/u, "");
  return windows ? unified.toLowerCase() : unified;
}

function pathsOverlap(a: string, b: string, windows: boolean): boolean {
  const normA = normalizePathForCompare(a, windows);
  const normB = normalizePathForCompare(b, windows);
  if (!normA || !normB) return false;
  return normA === normB || normA.startsWith(`${normB}/`) || normB.startsWith(`${normA}/`);
}

function expandLeadingTilde(raw: string, homeDir: string, pathApi: NodePath.PlatformPath): string {
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return pathApi.join(homeDir, raw.slice(2));
  }
  return raw;
}

type ResolvedWorktreesDir =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string };

function resolveWorktreesDir(
  raw: string | undefined | null,
  options: ResolveBackupWorktreesDirOptions,
): ResolvedWorktreesDir {
  const refuse = (reason: string) => ({ ok: false as const, reason });
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return refuse("No folder is set.");
  if (/\p{Cc}/u.test(trimmed)) return refuse("The folder path contains control characters.");
  const platform = options.platform ?? "darwin";
  const windows = platform === "win32";
  const pathApi = windows ? NodePath.win32 : NodePath.posix;
  const homeDir = options.homeDir ?? NodeOS.homedir();
  const expanded = expandLeadingTilde(trimmed, homeDir, pathApi);
  if (isUncPath(expanded)) return refuse("Network shares are not supported. Use a local drive.");
  if (hasGitMetadataSegment(expanded)) return refuse("The folder cannot be inside a .git folder.");
  // `\\folder` and `D:folder` depend on the server's current drive or folder.
  if (!pathApi.isAbsolute(expanded) || (windows && !/^[a-z]:[\\/]/iu.test(expanded)))
    return refuse("Enter the full path of a folder on this computer.");
  const resolved = pathApi.resolve(expanded);
  // Reject drive/filesystem roots (e.g. "/" or "C:\").
  if (pathApi.dirname(resolved) === resolved)
    return refuse("Choose a folder on the drive, not the drive itself.");
  const system = "This is a system or protected folder. Choose another one.";
  const normalized = normalizePathForCompare(resolved, windows);
  const normalizedHome = normalizePathForCompare(pathApi.resolve(homeDir), windows);
  if (
    normalized === normalizedHome ||
    normalized === "/volumes" ||
    normalized === "/users" ||
    normalized === "/home" ||
    normalized === "/mnt" ||
    normalized === "/media" ||
    normalized === "/run/media"
  ) {
    return refuse(system);
  }
  if (
    isForbiddenWorkspaceRootPath(resolved, {
      homeDir,
      stateDir: options.stateDir,
      baseDir: options.baseDir,
    })
  ) {
    return refuse(system);
  }
  if (
    options.primaryWorktreesDir &&
    pathsOverlap(resolved, pathApi.resolve(options.primaryWorktreesDir), windows)
  ) {
    return refuse(
      "This overlaps Solla's default worktrees folder. Choose another folder, or leave this empty.",
    );
  }
  return { ok: true, path: resolved };
}

/**
 * Validates and resolves the optional `backupWorktreesDir` server setting.
 * Returns `null` when unset, relative, overlapping primary worktrees, or pointing
 * at a root/system/sensitive directory.
 */
export function resolveBackupWorktreesDir(
  raw: string | undefined | null,
  options: ResolveBackupWorktreesDirOptions = {},
): string | null {
  const resolved = resolveWorktreesDir(raw, options);
  return resolved.ok ? resolved.path : null;
}

/**
 * Validates a project's own worktree folder. Worktrees go to
 * `<folder>/<repository name>`, so choosing the repository's parent would put
 * them inside the repository itself; that is refused, as is a folder inside it.
 */
export function resolveProjectWorktreesDir(
  raw: string | undefined | null,
  options: ResolveBackupWorktreesDirOptions & { readonly repositoryRoot?: string | null } = {},
): ResolvedWorktreesDir {
  const resolved = resolveWorktreesDir(raw, options);
  if (!resolved.ok || !options.repositoryRoot) return resolved;
  const platform = options.platform ?? "darwin";
  const pathApi = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const root = pathApi.resolve(options.repositoryRoot);
  // macOS volumes usually ignore case as well.
  const ignoreCase = platform !== "linux";
  if (isWithinDirectory(resolved.path, root, ignoreCase))
    return {
      ok: false,
      reason: "The folder is inside this project's repository. Choose one outside it.",
    };
  const bucket = pathApi.join(resolved.path, pathApi.basename(root));
  if (isWithinDirectory(root, bucket, ignoreCase))
    return {
      ok: false,
      reason: `Worktrees would be created inside the repository. Choose a separate folder, such as ${pathApi.join(resolved.path, ".solla-worktrees")}.`,
    };
  return resolved;
}

/**
 * Every folder that may hold Vibe worktrees: the default one, the backup, and
 * each project's current and earlier folders. Anything that recognizes, cleans
 * up or authorizes managed worktrees must use this list; a folder missing from
 * it keeps its worktrees forever.
 */
export function allManagedWorktreesDirs(
  primaryWorktreesDir: string,
  backup: string | null,
  projects: ReadonlyArray<ProjectWorktreeFolders>,
  options: Omit<ResolveBackupWorktreesDirOptions, "primaryWorktreesDir"> = {},
): ReadonlyArray<string> {
  const windows = options.platform === "win32";
  const dirs = new Map<string, string>();
  const add = (dir: string) => {
    const key = normalizePathForCompare(dir, windows);
    if (!dirs.has(key)) dirs.set(key, dir);
  };
  add(primaryWorktreesDir);
  if (backup) add(backup);
  for (const project of projects) {
    for (const raw of [project.worktreesDir, ...project.formerWorktreesDirs]) {
      const resolved = resolveWorktreesDir(raw, { ...options, primaryWorktreesDir });
      if (resolved.ok) add(resolved.path);
    }
  }
  return [...dirs.values()];
}

/** Whether `target` is `directory` or somewhere inside it. */
export function isWithinDirectory(target: string, directory: string, windows = false): boolean {
  const normTarget = normalizePathForCompare(target, windows);
  const normDir = normalizePathForCompare(directory, windows);
  return normDir !== "" && (normTarget === normDir || normTarget.startsWith(`${normDir}/`));
}

/** Returns whichever managed worktrees root contains `worktreePath`, defaulting to the primary root. */
export function matchingWorktreesDir(
  worktreePath: string,
  worktreesDirs: ReadonlyArray<string>,
  windows = false,
): string {
  return (
    worktreesDirs.find((dir) => isWithinDirectory(worktreePath, dir, windows)) ??
    worktreesDirs[0] ??
    ""
  );
}

const BACKUP_LABEL = "Backup worktrees";

async function checkMountPointPresent(
  directory: string,
  platform: NodeJS.Platform,
  label = BACKUP_LABEL,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  if (platform === "win32") {
    const driveRoot = NodePath.win32.parse(directory).root;
    if (!driveRoot) return { ok: false, reason: `${label} drive root is invalid.` };
    try {
      const stat = await NodeFSP.stat(driveRoot);
      if (!stat.isDirectory()) {
        return { ok: false, reason: `${label} drive ${driveRoot} is not mounted.` };
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: `${label} drive ${driveRoot} is not mounted.` };
    }
  }
  if (platform === "darwin" && directory.startsWith("/Volumes/")) {
    const segments = directory.split("/").filter(Boolean);
    if (segments.length < 2) {
      return { ok: false, reason: `${label} volume path is incomplete.` };
    }
    const volumeRoot = `/${segments[0]}/${segments[1]}`;
    try {
      const [parentStat, volStat] = await Promise.all([
        NodeFSP.lstat("/Volumes"),
        NodeFSP.lstat(volumeRoot),
      ]);
      if (volStat.isSymbolicLink() || !volStat.isDirectory() || volStat.dev === parentStat.dev) {
        return { ok: false, reason: `${label} volume ${volumeRoot} is not mounted.` };
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: `${label} volume ${volumeRoot} is not mounted.` };
    }
  }
  if (platform === "linux") {
    const match = /^(\/(?:mnt|media\/[^/]+|run\/media\/[^/]+)\/[^/]+)(?:\/|$)/u.exec(directory);
    if (match?.[1]) {
      const mountRoot = match[1];
      const mountParent = NodePath.posix.dirname(mountRoot);
      try {
        const [parentStat, mountStat] = await Promise.all([
          NodeFSP.lstat(mountParent),
          NodeFSP.lstat(mountRoot),
        ]);
        if (!mountStat.isDirectory() || mountStat.dev === parentStat.dev) {
          return { ok: false, reason: `${label} volume ${mountRoot} is not mounted.` };
        }
      } catch {
        return { ok: false, reason: `${label} volume ${mountRoot} is not mounted.` };
      }
    }
  }
  return { ok: true };
}

/** What keeps a worktrees folder from being used. */
export type WorktreeRootProblem =
  | "not-mounted"
  | "missing"
  | "not-a-folder"
  | "unsupported-format"
  | "no-permission"
  | "read-only"
  | "full"
  | "timed-out"
  | "unavailable";

export type WorktreeRootProbeResult =
  | { readonly usable: true; readonly path: string; readonly freeBytes: number | null }
  | {
      readonly usable: false;
      readonly reason: string;
      readonly problem?: WorktreeRootProblem;
    };

const problemOfErrorCode = (code: unknown): WorktreeRootProblem => {
  switch (code) {
    case "EACCES":
    case "EPERM":
      return "no-permission";
    case "EROFS":
      return "read-only";
    case "ENOSPC":
    case "EDQUOT":
      return "full";
    case "EEXIST":
    case "ENOTDIR":
      return "not-a-folder";
    default:
      return "unavailable";
  }
};

/** Why the backup folder can't be used, in words that never include its path. */
export function describeBackupProblem(
  failure: Extract<WorktreeRootProbeResult, { readonly usable: false }>,
): string {
  switch (failure.problem) {
    case "not-mounted":
      return "The drive for this folder isn't connected.";
    case "missing":
      return "The folder doesn't exist.";
    case "not-a-folder":
      return "This path is a file or leads through one. Choose a folder.";
    case "unsupported-format":
      return "Worktrees can't be stored in this drive's format, such as ExFAT or FAT32. Use a drive formatted as APFS, ext4 or NTFS.";
    case "no-permission":
      return "Solla isn't allowed to write to this folder. Check its permissions.";
    case "read-only":
      return "This drive can only be read. Choose a folder Solla can write to.";
    case "full":
      return "This drive is full.";
    case "timed-out":
      return "The drive didn't answer in time. Check its connection and try again.";
    case "unavailable":
      return "This folder can't be used right now.";
    default:
      return failure.reason;
  }
}

const CAPABILITY_CACHE_TTL_MS = 60_000;
const capabilityCache = new Map<
  string,
  { readonly ok: boolean; readonly reason?: string; readonly checkedAt: number }
>();

/** Clears the cached filesystem capability probes (primarily for tests). */
export function clearWorktreeRootProbeCache(): void {
  capabilityCache.clear();
}

/**
 * Verifies that a chosen worktrees directory sits on a mounted volume and
 * supports the filesystem primitives Git/package-manager worktrees need
 * (POSIX symlinks and executable permissions on macOS/Linux; writable NTFS/ReFS on Windows).
 * Rejects unmounted drives and ExFAT/FAT32 cleanly without modifying unrelated paths.
 */
export const probeWorktreeRootUsable = (
  directory: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly skipCache?: boolean;
    /** How messages name the folder's setting. */
    readonly label?: string;
    /**
     * Refuse a missing folder instead of creating it. On an unplugged drive,
     * creating it would quietly put the worktrees on whatever volume is left.
     */
    readonly mustExist?: boolean;
  } = {},
): Effect.Effect<WorktreeRootProbeResult, never> =>
  Effect.gen(function* () {
    const label = options.label ?? BACKUP_LABEL;
    const hostPlatformOpt = yield* Effect.serviceOption(HostProcessPlatform);
    const fallbackPlatform: NodeJS.Platform = NodePath.sep === "\\" ? "win32" : "darwin";
    const platform = options.platform ?? Option.getOrElse(hostPlatformOpt, () => fallbackPlatform);
    const now = yield* Clock.currentTimeMillis;

    return yield* Effect.tryPromise(async (): Promise<WorktreeRootProbeResult> => {
      const mount = await checkMountPointPresent(directory, platform, label);
      if (!mount.ok) return { usable: false, reason: mount.reason, problem: "not-mounted" };

      if (options.mustExist) {
        const present = await NodeFSP.stat(directory).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
            throw error;
          },
        );
        if (!present)
          return {
            usable: false,
            reason: `${label} folder ${directory} is missing.`,
            problem: "missing",
          };
      } else {
        await NodeFSP.mkdir(directory, { recursive: true });
      }
      const canonical = await NodeFSP.realpath(directory);
      const dirStat = await NodeFSP.stat(canonical);
      if (!dirStat.isDirectory()) {
        return {
          usable: false,
          reason: `${label} path is not a directory.`,
          problem: "not-a-folder",
        };
      }

      const cacheKey = `${label}:${canonical}:${dirStat.dev}`;
      const cached = !options.skipCache ? capabilityCache.get(cacheKey) : undefined;
      if (cached && now - cached.checkedAt < CAPABILITY_CACHE_TTL_MS) {
        if (!cached.ok) {
          return {
            usable: false,
            reason: cached.reason ?? `${label} folder is unusable.`,
            problem: "unsupported-format",
          };
        }
      } else {
        const probeDir = NodePath.join(
          canonical,
          `.solla-worktree-probe-${NodeCrypto.randomBytes(6).toString("hex")}`,
        );
        try {
          await NodeFSP.mkdir(probeDir, { mode: 0o700 });
          const targetFile = NodePath.join(probeDir, "probe.sh");
          await NodeFSP.writeFile(targetFile, "#!/bin/sh\nexit 0\n", "utf8");
          if (platform !== "win32") {
            const linkPath = NodePath.join(probeDir, "probe-link.sh");
            try {
              await NodeFSP.symlink(targetFile, linkPath);
              const linkStat = await NodeFSP.lstat(linkPath);
              const linkTarget = await NodeFSP.readlink(linkPath);
              if (!linkStat.isSymbolicLink() || linkTarget !== targetFile) {
                throw new Error("symlink verification failed");
              }
            } catch {
              const reason = `${label} filesystem does not support symbolic links (format as APFS, ext4, or NTFS rather than ExFAT/FAT32).`;
              capabilityCache.set(cacheKey, { ok: false, reason, checkedAt: now });
              return { usable: false, reason, problem: "unsupported-format" };
            }
            // Verify POSIX permission bits can actually toggle (ExFAT ignores chmod).
            await NodeFSP.chmod(targetFile, 0o600);
            const nonExecMode = (await NodeFSP.stat(targetFile)).mode;
            await NodeFSP.chmod(targetFile, 0o700);
            const execMode = (await NodeFSP.stat(targetFile)).mode;
            if ((nonExecMode & 0o100) !== 0 || (execMode & 0o100) === 0) {
              const reason = `${label} filesystem does not preserve POSIX executable permissions (format as APFS or ext4 rather than ExFAT/FAT32).`;
              capabilityCache.set(cacheKey, { ok: false, reason, checkedAt: now });
              return { usable: false, reason, problem: "unsupported-format" };
            }
          }
          capabilityCache.set(cacheKey, { ok: true, checkedAt: now });
        } finally {
          await NodeFSP.rm(probeDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }

      const stats = await NodeFSP.statfs(canonical);
      const free = stats.bavail * stats.bsize;
      const freeBytes = Number.isFinite(free) && free >= 0 && stats.bsize > 0 ? free : null;
      return { usable: true, path: canonical, freeBytes };
    }).pipe(
      Effect.catch((error) => {
        const underlying =
          error instanceof Error && "cause" in error && error.cause instanceof Error
            ? error.cause
            : error;
        return Effect.succeed<WorktreeRootProbeResult>({
          usable: false,
          reason:
            underlying instanceof Error && underlying.message
              ? `${label} folder is unavailable (${underlying.message}).`
              : `${label} folder is unavailable.`,
          problem: problemOfErrorCode(
            underlying instanceof Error && "code" in underlying ? underlying.code : undefined,
          ),
        });
      }),
      Effect.timeoutOrElse({
        duration: Duration.seconds(15),
        orElse: () =>
          Effect.succeed<WorktreeRootProbeResult>({
            usable: false,
            reason: `${label} folder probe timed out.`,
            problem: "timed-out",
          }),
      }),
    );
  });

/** Whether a worktrees folder is on a mounted volume and exists. Never creates it. */
export const worktreesDirPresent = (directory: string, platform?: NodeJS.Platform) =>
  Effect.tryPromise(async () => {
    const mount = await checkMountPointPresent(
      directory,
      platform ?? (NodePath.sep === "\\" ? "win32" : "darwin"),
    );
    return mount.ok && (await NodeFSP.stat(directory)).isDirectory();
  }).pipe(
    Effect.timeout(Duration.seconds(15)),
    Effect.orElseSucceed(() => false),
  );

/**
 * The managed folders that can be scanned now, in the order given: the default
 * one plus those present. When two paths lead to the same folder, the first is kept.
 */
export const presentWorktreesDirs = (
  dirs: ReadonlyArray<string>,
  platform?: NodeJS.Platform,
  isPresent = worktreesDirPresent,
) =>
  Effect.gen(function* () {
    const [primary, ...others] = dirs;
    const found = yield* Effect.forEach(others, (dir) => isPresent(dir, platform), {
      concurrency: 4,
    });
    const present = others.filter((_, index) => found[index]);
    const candidates = primary === undefined ? present : [primary, ...present];
    if (candidates.length < 2) return candidates;
    const real = yield* Effect.forEach(candidates, realPathOrSelf, { concurrency: 4 });
    return candidates.filter((_, index) => real.indexOf(real[index]!) === index);
  });

const realPathOrSelf = (path: string) =>
  Effect.tryPromise(() => NodeFSP.realpath(path)).pipe(
    Effect.timeout(Duration.seconds(15)),
    Effect.orElseSucceed(() => path),
  );

/** `path` with links resolved in the part of it that exists. */
const realPathOfExistingPart = (path: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    let existing = path;
    const rest: string[] = [];
    for (;;) {
      const real = yield* Effect.tryPromise(() => NodeFSP.realpath(existing)).pipe(
        Effect.timeout(Duration.seconds(15)),
        Effect.orElseSucceed(() => null),
      );
      if (real !== null) return NodePath.join(real, ...rest);
      const parent = NodePath.dirname(existing);
      if (parent === existing) return path;
      rest.unshift(NodePath.basename(existing));
      existing = parent;
    }
  });

/**
 * Validates a new backup worktrees folder for saving and creates it when
 * needed. Answers with the folder's real path, which its worktrees will carry.
 */
export const checkBackupWorktreesDir = (
  raw: string,
  options: ResolveBackupWorktreesDirOptions = {},
): Effect.Effect<ResolvedWorktreesDir> =>
  Effect.gen(function* () {
    const resolved = resolveWorktreesDir(raw, options);
    if (!resolved.ok) return resolved;
    const primaryWorktreesDir = options.primaryWorktreesDir
      ? yield* realPathOfExistingPart(options.primaryWorktreesDir)
      : undefined;
    // A link can lead into a protected folder. Look before creating anything there.
    const real = resolveWorktreesDir(yield* realPathOfExistingPart(resolved.path), {
      ...options,
      ...(primaryWorktreesDir ? { primaryWorktreesDir } : {}),
    });
    if (!real.ok) return real;
    const probed = yield* probeWorktreeRootUsable(real.path, {
      skipCache: true,
      ...(options.platform ? { platform: options.platform } : {}),
    });
    return probed.usable
      ? { ok: true, path: probed.path }
      : { ok: false, reason: describeBackupProblem(probed) };
  });

/** The configured backup folder's state right now. Never creates the folder. */
export const readBackupWorktreesStatus = (
  raw: string,
  options: ResolveBackupWorktreesDirOptions = {},
): Effect.Effect<BackupWorktreesStatus> =>
  Effect.gen(function* () {
    if (raw.trim() === "") return { state: "notSet" };
    const resolved = resolveWorktreesDir(raw, options);
    if (!resolved.ok) return { state: "unusable", reason: resolved.reason };
    const probed = yield* probeWorktreeRootUsable(resolved.path, {
      mustExist: true,
      ...(options.platform ? { platform: options.platform } : {}),
    });
    if (probed.usable)
      return {
        state: "ready",
        freeBytes: probed.freeBytes === null ? null : NonNegativeInt.make(probed.freeBytes),
      };
    if (probed.problem === "not-mounted") return { state: "notConnected" };
    if (probed.problem === "missing") return { state: "missing" };
    return { state: "unusable", reason: describeBackupProblem(probed) };
  });

/**
 * Whether a present worktrees folder holds no Vibe checkout, of any
 * repository. An unreadable folder may hold one.
 */
export const holdsNoVibeWorktree = (worktreesDir: string): Effect.Effect<boolean> =>
  Effect.tryPromise(async () => {
    for (const repository of await NodeFSP.readdir(worktreesDir, { withFileTypes: true })) {
      if (!repository.isDirectory() && !repository.isSymbolicLink()) continue;
      const names = await NodeFSP.readdir(NodePath.join(worktreesDir, repository.name));
      if (names.some((name) => name.startsWith("vibe-"))) return false;
    }
    return true;
  }).pipe(
    Effect.timeout(Duration.seconds(15)),
    Effect.orElseSucceed(() => false),
  );

/**
 * Why a worktree cannot be created now. `space` and `folder` clear by
 * themselves, so the item waits; `config` needs the owner to change something.
 */
export interface WorktreePause {
  readonly kind: "space" | "folder" | "config";
  readonly message: string;
  readonly neededBytes: number | null;
  readonly freeBytes: number | null;
  /**
   * The part of `freeBytes` that other checkouts still have to write. Set only
   * when the worktree would fit without them.
   */
  readonly promisedBytes?: number;
}

export type WorktreeDestinationChoice =
  | {
      readonly ok: true;
      readonly worktreesDir: string;
      readonly overflowed: boolean;
      readonly freeBytes: number | null;
      readonly backupReason: string | null;
    }
  | {
      readonly ok: false;
      readonly pause: WorktreePause;
    };

/**
 * Validates a project's worktree folder and probes its drive. `create` makes a
 * missing folder, and is only for saving the setting: on an unplugged drive it
 * would quietly put the worktrees on whatever volume is left.
 */
export const checkProjectWorktreesDir = (
  raw: string,
  options: ResolveBackupWorktreesDirOptions & {
    readonly repositoryRoot: string;
    readonly create?: boolean;
    readonly probe?: (directory: string) => Effect.Effect<WorktreeRootProbeResult>;
  },
): Effect.Effect<
  | {
      readonly ok: true;
      readonly path: string;
      readonly canonicalPath: string;
      readonly freeBytes: number | null;
    }
  | { readonly ok: false; readonly reason: string }
> =>
  Effect.gen(function* () {
    const resolved = resolveProjectWorktreesDir(raw, options);
    if (!resolved.ok) return resolved;
    const probed = yield* options.probe
      ? options.probe(resolved.path)
      : probeWorktreeRootUsable(resolved.path, {
          label: "This project's worktree",
          ...(options.platform ? { platform: options.platform } : {}),
          ...(options.create ? { skipCache: true } : { mustExist: true }),
        });
    if (!probed.usable) return { ok: false, reason: probed.reason };
    // A link inside the path can lead back into the repository or a protected folder.
    const canonical = resolveProjectWorktreesDir(probed.path, options);
    if (!canonical.ok) return canonical;
    const bucket = worktreeDiskDirectory(resolved.path, options.repositoryRoot);
    const bucketIsRepository = yield* Effect.tryPromise(() =>
      NodeFSP.lstat(NodePath.join(bucket, ".git")),
    ).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (bucketIsRepository)
      return {
        ok: false,
        reason: `Worktrees would be created inside ${bucket}, which is a Git repository. Choose a separate folder.`,
      };
    return {
      ok: true,
      path: resolved.path,
      canonicalPath: canonical.path,
      freeBytes: probed.freeBytes,
    };
  });

/**
 * Checks the project's own worktree folder for a new checkout. The folder is
 * strict: when it is missing or full the item waits, and nothing is written to
 * the default or backup folder instead.
 */
export const selectProjectWorktreeDestination = (input: {
  readonly root: string;
  readonly branch: string;
  readonly folder: string;
  readonly reserve: number;
  readonly strict?: boolean;
  readonly polling?: boolean;
  /** Promised the room when the worktree fits. A check without one promises nothing. */
  readonly claim?: SpaceClaim | undefined;
  readonly budget: ReturnType<typeof makeWorktreeBudget>;
  readonly resolveOptions?: ResolveBackupWorktreesDirOptions;
  readonly probe?: (directory: string) => Effect.Effect<WorktreeRootProbeResult, never, never>;
}): Effect.Effect<WorktreeDestinationChoice, never> =>
  Effect.gen(function* () {
    // The drive can be unplugged and the repository can move after the folder
    // was saved, so check again.
    const folder = yield* checkProjectWorktreesDir(input.folder, {
      ...input.resolveOptions,
      repositoryRoot: input.root,
      ...(input.probe ? { probe: input.probe } : {}),
    });
    if (!folder.ok)
      return {
        ok: false,
        pause: {
          kind: "folder",
          message: `${folder.reason} New worktrees wait for this folder and never use another drive. Reconnect it, or change the worktree folder in this board's settings.`,
          neededBytes: null,
          freeBytes: null,
        },
      };
    let freeBytes = folder.freeBytes;
    const pause = yield* input.budget({
      root: input.root,
      directory: worktreeDiskDirectory(folder.path, input.root),
      branch: input.branch,
      reserve: input.reserve,
      strict: input.strict ?? false,
      polling: input.polling ?? false,
      claim: input.claim,
      onMeasuredFree: (free) => {
        freeBytes = free;
      },
    });
    return pause !== null
      ? { ok: false, pause }
      : {
          ok: true,
          worktreesDir: folder.path,
          overflowed: false,
          freeBytes,
          backupReason: null,
        };
  });

/**
 * Chooses whether a new Vibe worktree should be created in the primary worktrees
 * directory or spilled over to the configured backup worktrees directory.
 *
 * Uses primary while primary passes budget and has comfortable headroom; spills
 * to backup when primary fails budget or falls below the overflow headroom threshold;
 * falls back gracefully to primary if backup is unplugged or unsupported.
 * `overflowHeadroomBytes` is the owner's own threshold and replaces the built-in rule.
 */
export const selectWorktreeDestination = (input: {
  readonly root: string;
  readonly branch: string;
  readonly primaryWorktreesDir: string;
  readonly backupWorktreesDir: string | null;
  readonly reserve: number;
  readonly strict?: boolean;
  readonly polling?: boolean;
  readonly overflowHeadroomBytes?: number;
  /** Promised the room in the chosen folder. A check without one promises nothing. */
  readonly claim?: SpaceClaim | undefined;
  readonly budget: ReturnType<typeof makeWorktreeBudget>;
  readonly readFree?: typeof destinationFreeBytes;
  readonly probe?: (directory: string) => Effect.Effect<WorktreeRootProbeResult, never, never>;
}): Effect.Effect<WorktreeDestinationChoice, never> =>
  Effect.gen(function* () {
    const readFree = input.readFree ?? destinationFreeBytes;
    const primaryBucket = worktreeDiskDirectory(input.primaryWorktreesDir, input.root);
    let measuredPrimaryFree: number | null | undefined;
    let primaryPromised = 0;
    const primaryPause = yield* input.budget({
      root: input.root,
      directory: primaryBucket,
      branch: input.branch,
      reserve: input.reserve,
      ...(input.strict !== undefined ? { strict: input.strict } : {}),
      ...(input.polling !== undefined ? { polling: input.polling } : {}),
      claim: input.claim,
      onMeasuredFree: (freeBytes, promisedBytes) => {
        measuredPrimaryFree = freeBytes;
        primaryPromised = promisedBytes;
      },
    });
    const primaryFree =
      measuredPrimaryFree !== undefined ? measuredPrimaryFree : yield* readFree(primaryBucket);
    const overflowThreshold =
      input.overflowHeadroomBytes ??
      (input.reserve > 0 ? Math.max(input.reserve * 2.5, VIBE_OVERFLOW_HEADROOM_BYTES) : 0);
    const shouldTryBackup =
      input.backupWorktreesDir !== null &&
      (primaryPause !== null ||
        (primaryFree !== null && primaryFree - primaryPromised < overflowThreshold));

    let backupReason: string | null = null;
    if (shouldTryBackup && input.backupWorktreesDir !== null) {
      const probed = input.probe
        ? yield* input.probe(input.backupWorktreesDir)
        : yield* probeWorktreeRootUsable(input.backupWorktreesDir);
      if (probed.usable) {
        const backupBucket = worktreeDiskDirectory(probed.path, input.root);
        let measuredBackupFree: number | null | undefined;
        const backupPause = yield* input.budget({
          root: input.root,
          directory: backupBucket,
          branch: input.branch,
          reserve: input.reserve,
          ...(input.strict !== undefined ? { strict: input.strict } : {}),
          ...(input.polling !== undefined ? { polling: input.polling } : {}),
          claim: input.claim,
          onMeasuredFree: (freeBytes) => {
            measuredBackupFree = freeBytes;
          },
        });
        if (backupPause === null) {
          const backupFree =
            measuredBackupFree !== undefined ? measuredBackupFree : yield* readFree(backupBucket);
          return {
            ok: true as const,
            worktreesDir: probed.path,
            overflowed: true,
            freeBytes: backupFree ?? probed.freeBytes,
            backupReason: null,
          };
        }
        if (
          primaryPause !== null &&
          primaryPause.promisedBytes === undefined &&
          backupPause.promisedBytes !== undefined
        ) {
          // Only another checkout is in the way on the backup drive, so that is
          // the wait that ends by itself, and the one the owner should see.
          const primaryProblem =
            primaryPause.neededBytes === null || primaryPause.freeBytes === null
              ? "cannot be used now"
              : `is too full, with ${formatBytes(primaryPause.freeBytes)} free`;
          return {
            ok: false as const,
            pause: {
              ...backupPause,
              message: `${backupPause.message} (This is about the backup worktrees folder, because the default worktree drive ${primaryProblem}.)`,
            },
          };
        }
        backupReason = backupPause.message;
      } else {
        backupReason = describeBackupProblem(probed);
      }
    }

    if (primaryPause === null) {
      return {
        ok: true as const,
        worktreesDir: input.primaryWorktreesDir,
        overflowed: false,
        freeBytes: primaryFree,
        backupReason,
      };
    }

    // With no backup configured and the repository on a different volume that
    // still has room, the pause names the exact setting and path that fixes
    // it, so the owner (or an agent acting for them) can apply it in one step.
    // Waiting for another checkout to finish is no reason to change a setting.
    let repoVolumeHint = "";
    if (input.backupWorktreesDir === null && primaryPause.promisedBytes === undefined) {
      const hostPlatformOpt = yield* Effect.serviceOption(HostProcessPlatform);
      const platform = Option.getOrElse(
        hostPlatformOpt,
        (): NodeJS.Platform => (NodePath.sep === "\\" ? "win32" : "darwin"),
      );
      const windows = platform === "win32";
      const pathApi = windows ? NodePath.win32 : NodePath.posix;
      const parent = pathApi.dirname(input.root);
      if (
        parent !== input.root &&
        sameVolume(input.root, input.primaryWorktreesDir, windows) === false
      ) {
        const repoVolumeFree = yield* readFree(parent);
        if (repoVolumeFree !== null && repoVolumeFree > input.reserve) {
          const suggestion = pathApi.join(parent, ".solla-worktrees");
          repoVolumeHint = ` The repository's own volume has ${formatBytes(repoVolumeFree)} free: set this board's worktree folder to ${suggestion} to create this project's worktrees there.`;
        }
      }
    }

    return {
      ok: false as const,
      pause: {
        ...primaryPause,
        message:
          (backupReason
            ? `${primaryPause.message} (Backup worktrees folder skipped: ${backupReason})`
            : primaryPause.message) + repoVolumeHint,
      },
    };
  });

// A missing repo bucket inherits its parent's volume. An unreadable mount or
// dangling symlink is different: never substitute the source repository.
export const destinationFreeBytes = (directory: string) =>
  Effect.tryPromise(async () => {
    const stats = await NodeFSP.statfs(await nearestExistingPath(directory));
    const free = stats.bavail * stats.bsize;
    return Number.isFinite(free) && free >= 0 && stats.bsize > 0 ? free : null;
  }).pipe(
    Effect.timeout(Duration.seconds(15)),
    Effect.orElseSucceed(() => null),
  );

/** The drive a checkout in `directory` is written to, or `null` when it cannot be told. */
const destinationDrive = (directory: string) =>
  Effect.tryPromise(() => driveOf(directory)).pipe(
    Effect.timeout(Duration.seconds(15)),
    Effect.orElseSucceed(() => null),
  );

/** A claim on disk space that is given back when the scope ends, however it ends. */
export const scopedSpaceClaim = Effect.acquireRelease(Effect.sync(openSpaceClaim), (claim) =>
  Effect.sync(claim.release),
);

/** How long a space check waits to learn how far other checkouts are. */
const WRITTEN_WALK_TIMEOUT = Duration.seconds(5);

/**
 * Measures how much of the other checkouts promised room on `drive` is on disk
 * by now. One that takes too long keeps its last known size.
 */
export const measureWrittenPromises = Effect.fn("Vibe.measureWrittenPromises")(function* (
  drive: string,
  except?: SpaceClaim,
) {
  const due = unmeasuredSpacePromises(drive, yield* Clock.currentTimeMillis, except);
  if (due.length === 0) return;
  const measure = (yield* HostProcessPlatform) === "win32" ? "apparent" : "allocated";
  yield* Effect.forEach(
    due,
    ({ path, setWritten }) =>
      walkFolder({ root: path, skip: [], known: [], measure }).pipe(
        Semaphore.withPermits(walkers, 1),
        Effect.tap(({ bytes }) => Effect.sync(() => setWritten(bytes))),
        // Not there yet, or unreadable: nothing is known to be written.
        Effect.ignore,
      ),
    { concurrency: "unbounded", discard: true },
  ).pipe(Effect.timeoutOption(WRITTEN_WALK_TIMEOUT));
});

/** What a drive showed: its free space, and what other checkouts there still have to write. */
interface SpaceReading {
  readonly drive: string | null;
  readonly free: number | null;
  readonly promised: () => number;
}

/** The space check behind every checkout. It counts what other checkouts were promised as used. */
export const makeSpaceCheck = (readFree = destinationFreeBytes, readDrive = destinationDrive) => {
  const read = (directory: string, claim?: SpaceClaim): Effect.Effect<SpaceReading> =>
    Effect.gen(function* () {
      const drive = yield* readDrive(directory);
      if (drive === null) return { drive, free: null, promised: () => 0 };
      const promised = listSpacePromises(drive, claim);
      return { drive, free: yield* readFree(directory), promised };
    });
  /**
   * Whether `required` bytes are free beside the promises. If so, `claim` is
   * promised `checkoutBytes` of them at once.
   */
  const decide = Effect.fn("Vibe.decideSpace")(function* (input: {
    readonly directory: string;
    readonly reading: SpaceReading;
    readonly required: number;
    readonly checkoutBytes: number;
    readonly claim?: SpaceClaim | undefined;
  }) {
    const { directory, required, claim } = input;
    let { reading } = input;
    if (
      reading.drive !== null &&
      reading.free !== null &&
      reading.free >= required &&
      reading.free - reading.promised() < required
    ) {
      // Only the other checkouts are in the way, and part of them may be written by now.
      yield* measureWrittenPromises(reading.drive, claim);
      reading = yield* read(directory, claim);
    }
    // No other check may run between adding up the promises and making this one.
    const { drive, free } = reading;
    const promised = reading.promised();
    const fits = free !== null && free - promised >= required;
    if (fits && drive !== null) claim?.take(drive, input.checkoutBytes);
    return { fits, free, promised };
  });
  return { read, decide };
};

// Leave room to finish writes and avoid restarting a large build as soon as it stops.
export function builderDiskPause(free: number | null, reserve: number, running: boolean) {
  if (reserve === 0) return null;
  if (free === null)
    return running
      ? null
      : "Paused because Vibe cannot measure builder disk space. Vibe will retry automatically.";
  if (free >= (running ? reserve * 0.6 : reserve)) return null;
  return `Paused with ${formatBytes(free)} free. Vibe will retry automatically at ${formatBytes(reserve)} free. The workspace is preserved.`;
}

const CHECKOUT_SIZE_TTL_MS = 60 * 60_000;
const CHECKOUT_SIZE_MAX_FILES = 2_000_000;
/**
 * Last measured size of each repository's tracked files on disk, by real path;
 * `bytes` is null when unknown.
 */
const checkoutSizes = new Map<string, { readonly bytes: number | null; readonly at: number }>();

/** Forgets every measurement (for tests). */
export const clearCheckoutSizes = () => checkoutSizes.clear();

/** One name per repository, however a caller reaches it (links, short names, letter case). */
const checkoutSizeKey = (root: string) =>
  Effect.tryPromise(() => NodeFSP.realpath(root)).pipe(
    Effect.timeout(Duration.seconds(5)),
    Effect.orElseSucceed(() => NodePath.resolve(root)),
  );

export type CheckoutMeasurement =
  | { readonly ready: true; readonly bytes: number | null; readonly waited: boolean }
  | { readonly ready: false };

const blockBytes = (size: number) => Math.max(1, Math.ceil(size / 4096)) * 4096;

/**
 * Sizes the tracked files in the repository's own checkout as they are on
 * disk. That includes content Git object sizes miss, such as Git LFS files,
 * and leaves out ignored build caches a new checkout will not have.
 *
 * A repository is measured about once an hour. The first measurement may take
 * longer than a caller should wait: it then reports not ready, finishes in the
 * background and runs `onFirstMeasured`. Later ones refresh behind the old value.
 */
export function makeCheckoutMeasure(
  git: Pick<VibeGitRunner, "run">,
  options: {
    readonly onFirstMeasured?: Effect.Effect<void>;
    readonly inlineWait?: Duration.Input;
  } = {},
) {
  const running = new Map<string, Deferred.Deferred<void>>();
  const measure = Effect.fn("Vibe.measureCheckout")(function* (root: string) {
    const listed = yield* git.run(root, ["ls-files", "-z"], {
      timeoutMs: 120_000,
      maxOutputBytes: 128 * 1024 ** 2,
    });
    if (listed.exitCode !== 0 || listed.stdoutTruncated) return null;
    const files = listed.stdout.split("\0").filter(Boolean);
    if (files.length === 0 || files.length > CHECKOUT_SIZE_MAX_FILES) return null;
    return yield* Effect.tryPromise(async (signal) => {
      let bytes = 0;
      for (let offset = 0; offset < files.length; offset += 256) {
        if (signal.aborted) return null;
        const sizes = await Promise.all(
          files.slice(offset, offset + 256).map((file) =>
            NodeFSP.lstat(NodePath.join(root, file)).then(
              (stat) => (stat.isDirectory() ? 0 : blockBytes(stat.size)),
              () => 0,
            ),
          ),
        );
        for (const size of sizes) bytes += size;
      }
      return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
    });
  });
  return Effect.fn("Vibe.checkoutSize")(function* (
    root: string,
  ): Effect.fn.Return<CheckoutMeasurement> {
    const key = yield* checkoutSizeKey(root);
    const now = yield* Clock.currentTimeMillis;
    const cached = checkoutSizes.get(key);
    if (cached && now - cached.at < CHECKOUT_SIZE_TTL_MS)
      return { ready: true, bytes: cached.bytes, waited: false };
    if (!running.has(key)) {
      const done = Deferred.makeUnsafe<void>();
      running.set(key, done);
      yield* measure(root).pipe(
        Effect.timeout(Duration.minutes(5)),
        // Unknown falls back to Git's sizes, so a failure never blocks forever.
        Effect.catchCause(() => Effect.succeed(null)),
        Effect.flatMap((bytes) =>
          Effect.gen(function* () {
            if (checkoutSizes.size >= 256) checkoutSizes.clear();
            checkoutSizes.set(key, { bytes, at: yield* Clock.currentTimeMillis });
            running.delete(key);
            yield* Deferred.succeed(done, undefined);
            if (!cached && options.onFirstMeasured) yield* options.onFirstMeasured;
          }),
        ),
        Effect.forkDetach({ startImmediately: true }),
      );
      if (!cached)
        yield* Deferred.await(done).pipe(Effect.timeoutOption(options.inlineWait ?? "5 seconds"));
    }
    if (cached) return { ready: true, bytes: cached.bytes, waited: false };
    const first = checkoutSizes.get(key);
    return first ? { ready: true, bytes: first.bytes, waited: true } : { ready: false };
  });
}

/** How long polls wait before they repeat a Git question that failed. */
export const POLLED_GIT_RETRY_MS = 60_000;

export function makeWorktreeBudget(
  git: Pick<VibeGitRunner, "run">,
  readFree = destinationFreeBytes,
  checkoutSize = makeCheckoutMeasure(git),
  readDrive = destinationDrive,
) {
  const space = makeSpaceCheck(readFree, readDrive);
  // Cache immutable trees only. No walks of dependencies, and none of other
  // checkouts except a short one of those still being written, when only they
  // keep this one from fitting.
  const sizes = new Map<string, number>();
  // An oversized tree or an unavailable object must not trigger another full
  // listing on each scheduler wake. Manual Retry always bypasses this delay.
  const failedUntil = new Map<string, number>();
  // Polls ask Git for a branch's tree again only once its refs have moved, or
  // after the same delay when Git could not answer.
  const polledTree = makeStampedAnswers<string | null>((tree) =>
    tree === null ? POLLED_GIT_RETRY_MS : Number.POSITIVE_INFINITY,
  );
  const estimate = Effect.fn("Vibe.estimateCheckout")(function* (
    root: string,
    branch: string,
    strict: boolean,
    polling: boolean,
  ) {
    const options = strict
      ? { timeoutMs: 30000, env: { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" } }
      : undefined;
    const readTree = git
      .run(root, ["rev-parse", "--verify", "--end-of-options", `${branch}^{tree}`], options)
      .pipe(
        Effect.map((rev) => {
          const tree = rev.stdout.trim();
          return rev.exitCode === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(tree) ? tree : null;
        }),
      );
    const tree = yield* polling
      ? polledTree([strict, root, branch].join("\0"), refStamp(root, branch), readTree)
      : readTree;
    if (tree === null) return { bytes: null, fromCache: true as const };
    const key = strict ? "strict:" + tree : tree;
    const cached = sizes.get(key);
    if (cached !== undefined) return { bytes: cached, fromCache: true as const };
    if (polling && (failedUntil.get(key) ?? 0) > (yield* Clock.currentTimeMillis))
      return { bytes: null, fromCache: true as const };
    const failed = Effect.gen(function* () {
      if (failedUntil.size >= 64) failedUntil.clear();
      failedUntil.set(key, (yield* Clock.currentTimeMillis) + POLLED_GIT_RETRY_MS);
      return { bytes: null, fromCache: false as const };
    });
    const listing = yield* git
      .run(root, ["ls-tree", "-r", "--format=%(objectsize)", tree], {
        ...options,
        maxOutputBytes: 8 * 1024 ** 2,
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (
      !listing ||
      listing.exitCode !== 0 ||
      listing.stdoutTruncated ||
      (strict && listing.stdout.length > 8 * 1024 ** 2)
    )
      return yield* failed;
    let bytes = 0;
    let count = 0;
    const output = listing.stdout.trimEnd();
    for (let offset = 0; offset < output.length; ) {
      const end = output.indexOf("\n", offset);
      const size = output.slice(offset, end < 0 ? output.length : end);
      offset = end < 0 ? output.length : end + 1;
      if (strict) {
        if (++count > 500000 || !/^\d+$/u.test(size)) return yield* failed;
        if (count % 8192 === 0) yield* Effect.yieldNow;
      }
      if (size === "") continue;
      if (size === "-") {
        bytes += GiB;
        continue;
      }
      const length = Number(size);
      if (!Number.isSafeInteger(length) || length < 0) return yield* failed;
      bytes += blockBytes(length);
      if (strict && !Number.isSafeInteger(bytes)) return yield* failed;
    }
    if (sizes.size >= 64) sizes.clear();
    failedUntil.delete(key);
    sizes.set(key, bytes);
    return { bytes, fromCache: false as const };
  });

  return Effect.fn("Vibe.checkWorktreeBudget")(function* (input: {
    root: string;
    directory: string;
    branch: string;
    reserve: number;
    strict?: boolean;
    polling?: boolean;
    /** Promised the room when the checkout fits. A check without one promises nothing. */
    claim?: SpaceClaim | undefined;
    onMeasuredFree?: (freeBytes: number | null, promisedBytes: number) => void;
  }) {
    if (input.reserve === 0) return null;
    const resume = "Vibe starts it automatically when there is room.";
    const paused = (
      kind: WorktreePause["kind"],
      message: string,
      neededBytes: number | null,
      freeBytes: number | null,
    ): WorktreePause => ({
      kind,
      message,
      // An owner can set a reserve no number on the wire could hold.
      neededBytes: Number.isSafeInteger(neededBytes) ? neededBytes : null,
      freeBytes,
    });
    const first = yield* space.read(input.directory, input.claim);
    const { free } = first;
    input.onMeasuredFree?.(free, first.promised());
    if (free === null)
      return paused(
        "space",
        "Waiting because Vibe cannot measure free space on the worktree drive. Check that it is connected and readable. Vibe will retry automatically.",
        null,
        null,
      );
    const estimated = yield* estimate(
      input.root,
      input.branch,
      !!input.strict,
      !!input.polling,
    ).pipe(Effect.orElseSucceed(() => ({ bytes: null, fromCache: false as const })));
    if (input.strict && estimated.bytes === null)
      return paused(
        "config",
        "Cannot safely estimate checkout size. Check Git objects, submodules and tree size, then Retry.",
        null,
        free,
      );
    const onDisk = yield* checkoutSize(input.root);
    if (!onDisk.ready)
      return paused(
        "space",
        "Measuring how much room a new worktree needs. Vibe starts it automatically after that.",
        null,
        free,
      );
    // Git sizes miss LFS content; the files on disk can be an older or partial
    // checkout. Older Git versions and oversized listings report neither.
    const checkout =
      estimated.bytes === null && onDisk.bytes === null
        ? GiB
        : Math.max(estimated.bytes ?? 0, onDisk.bytes ?? 0);
    const required = input.reserve + WORKTREE_BUFFER_BYTES + checkout;
    const {
      fits,
      free: latest,
      promised,
    } = yield* space.decide({
      directory: input.directory,
      // Only re-probe free space when an estimate ran a slow uncached walk.
      reading:
        estimated.fromCache && !onDisk.waited
          ? first
          : yield* space.read(input.directory, input.claim),
      required,
      checkoutBytes: checkout + WORKTREE_BUFFER_BYTES,
      claim: input.claim,
    });
    input.onMeasuredFree?.(latest, promised);
    if (fits) return null;
    const heldByOthers = latest !== null && latest >= required;
    const pause = paused(
      "space",
      `Waiting for disk space. A new worktree needs ${formatBytes(required)} free, including the checkout (${formatBytes(checkout)}), a 256 MB buffer and the ${formatBytes(input.reserve)} reserve. ${latest === null ? "Free space is unknown" : `${formatBytes(latest)} is free`} on the worktree drive${heldByOthers ? `, but another checkout that is still being created needs ${formatBytes(promised)} of it` : ""}. ${resume}`,
      required,
      latest,
    );
    return heldByOthers ? { ...pause, promisedBytes: promised } : pause;
  });
}

// Keep potentially expensive walks out of the checkout semaphore; only the
// space check's own walk, which is cut off after a few seconds, may run inside
// it. All clients share two workers and a single deadline per inspection.
const walkers = Semaphore.makeUnsafe(2);
type UsageRow = NonNullable<VibeStorageCleanupResult["usage"]>[number];
export const measureWorktrees = Effect.fn("Vibe.measureWorktrees")(function* (
  directory: string,
  rows: ReadonlyArray<Omit<UsageRow, "bytes">>,
  deadline: Duration.Input = "15 seconds",
) {
  const platform = yield* HostProcessPlatform;
  const free = yield* destinationFreeBytes(directory);
  const entries = rows.slice(0, 128);
  const measured = new Map<string, number>();
  yield* Effect.forEach(
    entries,
    ({ worktreePath }) =>
      walkFolder({
        root: worktreePath,
        skip: [],
        known: [],
        measure: platform === "win32" ? "apparent" : "allocated",
      }).pipe(
        Effect.tap(({ bytes, unreadable }) =>
          Effect.sync(() => {
            if (!unreadable && Number.isSafeInteger(bytes) && bytes >= 0)
              measured.set(worktreePath, bytes);
          }),
        ),
        Effect.ignore,
        Semaphore.withPermits(walkers, 1),
      ),
    { concurrency: 2, discard: true },
  ).pipe(Effect.timeoutOrElse({ duration: deadline, orElse: () => Effect.void }));
  return {
    freeBytes: free === null ? null : NonNegativeInt.make(free),
    usageTruncated: rows.length > entries.length,
    usage: entries
      .map((entry): UsageRow => {
        const bytes = measured.get(entry.worktreePath);
        return { ...entry, bytes: bytes === undefined ? null : NonNegativeInt.make(bytes) };
      })
      .sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1)),
  };
});

const LOW_DISK_ERROR_PATTERN =
  /\b(?:enospc|no space left on device|not enough space on the disk|disk full|disk is full|out of disk space|insufficient (?:disk )?space|free disk space is below the reserve|below the (?:disk )?reserve|cannot allocate space|storage full)\b/i;

/**
 * Classifies errors or tool receipts caused by host disk pressure (ENOSPC,
 * verification reserve checks, worktree budget errors) so every Vibe stage
 * can route them through unified `low-disk` recovery instead of burning retries.
 */
export function isLowDiskErrorText(text: string | null | undefined): boolean {
  if (!text) return false;
  return LOW_DISK_ERROR_PATTERN.test(text);
}

/**
 * Whether a failed `git worktree add` ran out of room, from its full untranslated
 * output. Git reports a full drive only as "unable to write file", which is too
 * vague for `isLowDiskErrorText` to accept from any command.
 */
export const isCheckoutOutOfSpace = (output: string) =>
  isLowDiskErrorText(output) || /\bunable to write (?:file|new index file)\b/iu.test(output);

/**
 * Formats a consistent, human-readable `low-disk` pause message that tells
 * the owner which stage paused and confirms automatic recovery once headroom
 * returns.
 */
export function formatVibeLowDiskPauseMessage(
  stage: "builder" | "review" | "verification" | "merge" | "deploy",
  detail?: string | null,
): string {
  const stageLabel =
    stage === "review"
      ? "Review paused due to low disk space"
      : stage === "verification"
        ? "Verification paused due to low disk space"
        : stage === "merge"
          ? "Merge paused due to low disk space"
          : stage === "deploy"
            ? "Deploy paused due to low disk space"
            : "Paused due to low disk space";
  const cleaned = detail?.trim();
  const suffix = "Vibe will resume automatically when sufficient free space returns.";
  if (!cleaned) return `${stageLabel}. ${suffix}`;
  const endsSentence = /[.!?]$/u.test(cleaned);
  return cleaned.toLowerCase().includes("resume automatically") ||
    cleaned.toLowerCase().includes("retry automatically")
    ? `${stageLabel}: ${cleaned}`
    : `${stageLabel}: ${cleaned}${endsSentence ? "" : "."} ${suffix}`;
}

export interface SweepSafeHostCachesResult {
  readonly removedVoiceDownloads: number;
  readonly removedVerificationRuns: number;
}

const SAFE_CACHE_SWEEP_MIN_AGE_MS = 10 * 60_000;

/**
 * Safely reclaims confirmed reproducible, inactive caches under Solla's own
 * storage directories (`voice-runtime/downloads` and inactive verification run
 * directories) without touching active runs, live databases, or user data.
 */
export async function sweepSafeHostCaches(input: {
  readonly stateDir: string;
  readonly runsDirectories?: ReadonlyArray<string>;
  readonly activeRunPaths?: ReadonlySet<string>;
  readonly minAgeMs?: number;
  readonly nowMs?: number;
}): Promise<SweepSafeHostCachesResult> {
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const minAgeMs = input.minAgeMs ?? SAFE_CACHE_SWEEP_MIN_AGE_MS;
  let removedVoiceDownloads = 0;
  let removedVerificationRuns = 0;

  const voiceDownloadsDir = NodePath.join(input.stateDir, "voice-runtime", "downloads");
  try {
    const entries = await NodeFSP.readdir(voiceDownloadsDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = NodePath.join(voiceDownloadsDir, entry.name);
      try {
        const stat = await NodeFSP.lstat(fullPath);
        if (nowMs - stat.mtimeMs < minAgeMs) continue;
        await NodeFSP.rm(fullPath, { recursive: true, force: true });
        removedVoiceDownloads += 1;
      } catch {
        // Best effort per entry.
      }
    }
  } catch {
    // Directory absent or unreadable.
  }

  const activeSet = new Set<string>();
  for (const activePath of input.activeRunPaths ?? []) {
    activeSet.add(NodePath.resolve(activePath));
  }
  const runDirs = new Set<string>([
    NodePath.join(input.stateDir, "vibe-verification", "runs"),
    ...(input.runsDirectories ?? []),
  ]);
  for (const runsRoot of runDirs) {
    try {
      const entries = await NodeFSP.readdir(runsRoot, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = NodePath.resolve(runsRoot, entry.name);
        if (activeSet.has(fullPath)) continue;
        try {
          const stat = await NodeFSP.lstat(fullPath);
          if (nowMs - stat.mtimeMs < minAgeMs) continue;
          await NodeFSP.rm(fullPath, { recursive: true, force: true });
          removedVerificationRuns += 1;
        } catch {
          // Best effort per entry.
        }
      }
    } catch {
      // Directory absent or unreadable.
    }
  }

  return { removedVoiceDownloads, removedVerificationRuns };
}
