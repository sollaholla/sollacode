// @effect-diagnostics nodeBuiltinImport:off - Probe the actual Git checkout destination.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { NonNegativeInt, type VibeStorageCleanupResult } from "@t3tools/contracts";
import {
  hasGitMetadataSegment,
  isForbiddenWorkspaceRootPath,
  isUncPath,
} from "@t3tools/shared/fileView";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { walkFolder } from "../project/ProjectFolderUsage.ts";
import { sameVolume } from "./verification/runsDirectory.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import type { VibeGitRunner } from "./vibeGit.ts";

// All boards in the server share a managed worktrees root. Keep admission,
// checkout and retirement in one lane even for aliases and nested mounts.
// Never wait for this permit while holding the board mutation lock.
const disk = Semaphore.makeUnsafe(1);
export const withWorktreeDisk = Semaphore.withPermits(disk, 1);

export const worktreeDiskDirectory = (worktreesDir: string, root: string) =>
  NodePath.join(worktreesDir, NodePath.basename(root));

const GiB = 1024 ** 3;
const formatGiB = (bytes: number) => `${(bytes / GiB).toFixed(2)} GiB`;

/**
 * When a backup worktrees directory is configured and primary free headroom drops
 * below this threshold (or below `2.5 * reserve`, or fails checkout budget), new
 * Vibe worktrees spill over onto the backup directory automatically.
 */
export const VIBE_OVERFLOW_HEADROOM_BYTES = 25 * GiB;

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

/**
 * Validates and resolves the optional `backupWorktreesDir` server setting.
 * Returns `null` when unset, relative, overlapping primary worktrees, or pointing
 * at a root/system/sensitive directory.
 */
export function resolveBackupWorktreesDir(
  raw: string | undefined | null,
  options: ResolveBackupWorktreesDirOptions = {},
): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  const platform = options.platform ?? "darwin";
  const windows = platform === "win32";
  const pathApi = windows ? NodePath.win32 : NodePath.posix;
  const homeDir = options.homeDir ?? NodeOS.homedir();
  const expanded = expandLeadingTilde(trimmed, homeDir, pathApi);
  if (isUncPath(expanded) || hasGitMetadataSegment(expanded)) return null;
  if (!pathApi.isAbsolute(expanded)) return null;
  const resolved = pathApi.resolve(expanded);
  // Reject drive/filesystem roots (e.g. "/" or "C:\").
  if (pathApi.dirname(resolved) === resolved) return null;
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
    return null;
  }
  if (
    isForbiddenWorkspaceRootPath(resolved, {
      homeDir,
      stateDir: options.stateDir,
      baseDir: options.baseDir,
    })
  ) {
    return null;
  }
  if (
    options.primaryWorktreesDir &&
    pathsOverlap(resolved, pathApi.resolve(options.primaryWorktreesDir), windows)
  ) {
    return null;
  }
  return resolved;
}

/** Returns `[primary]` or `[primary, resolvedBackup]` deduplicated. */
export function listManagedWorktreesDirs(
  primaryWorktreesDir: string,
  backupRaw: string | undefined | null,
  options: Omit<ResolveBackupWorktreesDirOptions, "primaryWorktreesDir"> = {},
): ReadonlyArray<string> {
  const backup = resolveBackupWorktreesDir(backupRaw, {
    ...options,
    primaryWorktreesDir,
  });
  return backup ? [primaryWorktreesDir, backup] : [primaryWorktreesDir];
}

/** Returns whichever managed worktrees root contains `worktreePath`, defaulting to the primary root. */
export function matchingWorktreesDir(
  worktreePath: string,
  worktreesDirs: ReadonlyArray<string>,
  windows = false,
): string {
  const normTarget = normalizePathForCompare(worktreePath, windows);
  for (const dir of worktreesDirs) {
    const normDir = normalizePathForCompare(dir, windows);
    if (normDir && (normTarget === normDir || normTarget.startsWith(`${normDir}/`))) {
      return dir;
    }
  }
  return worktreesDirs[0] ?? "";
}

async function checkMountPointPresent(
  directory: string,
  platform: NodeJS.Platform,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  if (platform === "win32") {
    const driveRoot = NodePath.win32.parse(directory).root;
    if (!driveRoot) return { ok: false, reason: "Backup worktrees drive root is invalid." };
    try {
      const stat = await NodeFSP.stat(driveRoot);
      if (!stat.isDirectory()) {
        return { ok: false, reason: `Backup worktrees drive ${driveRoot} is not mounted.` };
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: `Backup worktrees drive ${driveRoot} is not mounted.` };
    }
  }
  if (platform === "darwin" && directory.startsWith("/Volumes/")) {
    const segments = directory.split("/").filter(Boolean);
    if (segments.length < 2) {
      return { ok: false, reason: "Backup worktrees volume path is incomplete." };
    }
    const volumeRoot = `/${segments[0]}/${segments[1]}`;
    try {
      const [parentStat, volStat] = await Promise.all([
        NodeFSP.lstat("/Volumes"),
        NodeFSP.lstat(volumeRoot),
      ]);
      if (volStat.isSymbolicLink() || !volStat.isDirectory() || volStat.dev === parentStat.dev) {
        return { ok: false, reason: `Backup worktrees volume ${volumeRoot} is not mounted.` };
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: `Backup worktrees volume ${volumeRoot} is not mounted.` };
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
          return { ok: false, reason: `Backup worktrees volume ${mountRoot} is not mounted.` };
        }
      } catch {
        return { ok: false, reason: `Backup worktrees volume ${mountRoot} is not mounted.` };
      }
    }
  }
  return { ok: true };
}

export type WorktreeRootProbeResult =
  | { readonly usable: true; readonly path: string; readonly freeBytes: number | null }
  | { readonly usable: false; readonly reason: string };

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
 * Verifies that a backup worktrees directory sits on a mounted volume and
 * supports the filesystem primitives Git/package-manager worktrees need
 * (POSIX symlinks and executable permissions on macOS/Linux; writable NTFS/ReFS on Windows).
 * Rejects unmounted drives and ExFAT/FAT32 cleanly without modifying unrelated paths.
 */
export const probeWorktreeRootUsable = (
  directory: string,
  options: { readonly platform?: NodeJS.Platform; readonly skipCache?: boolean } = {},
): Effect.Effect<WorktreeRootProbeResult, never> =>
  Effect.gen(function* () {
    const hostPlatformOpt = yield* Effect.serviceOption(HostProcessPlatform);
    const fallbackPlatform: NodeJS.Platform = NodePath.sep === "\\" ? "win32" : "darwin";
    const platform = options.platform ?? Option.getOrElse(hostPlatformOpt, () => fallbackPlatform);
    const now = yield* Clock.currentTimeMillis;

    return yield* Effect.tryPromise(async (): Promise<WorktreeRootProbeResult> => {
      const mount = await checkMountPointPresent(directory, platform);
      if (!mount.ok) return { usable: false, reason: mount.reason };

      await NodeFSP.mkdir(directory, { recursive: true });
      const canonical = await NodeFSP.realpath(directory);
      const dirStat = await NodeFSP.stat(canonical);
      if (!dirStat.isDirectory()) {
        return { usable: false, reason: "Backup worktrees path is not a directory." };
      }

      const cacheKey = `${canonical}:${dirStat.dev}`;
      const cached = !options.skipCache ? capabilityCache.get(cacheKey) : undefined;
      if (cached && now - cached.checkedAt < CAPABILITY_CACHE_TTL_MS) {
        if (!cached.ok) {
          return { usable: false, reason: cached.reason ?? "Backup worktrees folder is unusable." };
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
              const reason =
                "Backup worktrees filesystem does not support symbolic links (format as APFS, ext4, or NTFS rather than ExFAT/FAT32).";
              capabilityCache.set(cacheKey, { ok: false, reason, checkedAt: now });
              return { usable: false, reason };
            }
            // Verify POSIX permission bits can actually toggle (ExFAT ignores chmod).
            await NodeFSP.chmod(targetFile, 0o600);
            const nonExecMode = (await NodeFSP.stat(targetFile)).mode;
            await NodeFSP.chmod(targetFile, 0o700);
            const execMode = (await NodeFSP.stat(targetFile)).mode;
            if ((nonExecMode & 0o100) !== 0 || (execMode & 0o100) === 0) {
              const reason =
                "Backup worktrees filesystem does not preserve POSIX executable permissions (format as APFS or ext4 rather than ExFAT/FAT32).";
              capabilityCache.set(cacheKey, { ok: false, reason, checkedAt: now });
              return { usable: false, reason };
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
              ? `Backup worktrees folder is unavailable (${underlying.message}).`
              : "Backup worktrees folder is unavailable.",
        });
      }),
      Effect.timeoutOrElse({
        duration: Duration.seconds(15),
        orElse: () =>
          Effect.succeed<WorktreeRootProbeResult>({
            usable: false,
            reason: "Backup worktrees folder probe timed out.",
          }),
      }),
    );
  });

/**
 * Returns `[primary]` plus `backupWorktreesDir` only when configured, mounted,
 * and already present on disk (never creates directories on an unmounted volume).
 */
export const listExistingManagedWorktreesDirs = (
  primaryWorktreesDir: string,
  backupRaw: string | undefined | null,
  options: Omit<ResolveBackupWorktreesDirOptions, "primaryWorktreesDir"> = {},
): Effect.Effect<ReadonlyArray<string>, never> =>
  Effect.gen(function* () {
    const hostPlatformOpt = yield* Effect.serviceOption(HostProcessPlatform);
    const fallbackPlatform: NodeJS.Platform = NodePath.sep === "\\" ? "win32" : "darwin";
    const platform = options.platform ?? Option.getOrElse(hostPlatformOpt, () => fallbackPlatform);
    const backup = resolveBackupWorktreesDir(backupRaw, {
      ...options,
      primaryWorktreesDir,
      platform,
    });
    if (!backup) return [primaryWorktreesDir];
    const mountedAndPresent = yield* Effect.tryPromise(async () => {
      const mount = await checkMountPointPresent(backup, platform);
      if (!mount.ok) return false;
      const stat = await NodeFSP.stat(backup);
      return stat.isDirectory();
    }).pipe(
      Effect.timeout(Duration.seconds(15)),
      Effect.orElseSucceed(() => false),
    );
    return mountedAndPresent ? [primaryWorktreesDir, backup] : [primaryWorktreesDir];
  });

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
      readonly pause: string;
    };

/**
 * Chooses whether a new Vibe worktree should be created in the primary worktrees
 * directory or spilled over to the configured backup worktrees directory.
 *
 * Uses primary while primary passes budget and has comfortable headroom; spills
 * to backup when primary fails budget or falls below the overflow headroom threshold;
 * falls back gracefully to primary if backup is unplugged or unsupported.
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
  readonly budget: ReturnType<typeof makeWorktreeBudget>;
  readonly readFree?: typeof destinationFreeBytes;
  readonly probe?: (directory: string) => Effect.Effect<WorktreeRootProbeResult, never, never>;
}): Effect.Effect<WorktreeDestinationChoice, never> =>
  Effect.gen(function* () {
    const readFree = input.readFree ?? destinationFreeBytes;
    const primaryBucket = worktreeDiskDirectory(input.primaryWorktreesDir, input.root);
    let measuredPrimaryFree: number | null | undefined;
    const primaryPause = yield* input.budget({
      root: input.root,
      directory: primaryBucket,
      branch: input.branch,
      reserve: input.reserve,
      ...(input.strict !== undefined ? { strict: input.strict } : {}),
      ...(input.polling !== undefined ? { polling: input.polling } : {}),
      onMeasuredFree: (freeBytes) => {
        measuredPrimaryFree = freeBytes;
      },
    });
    const primaryFree =
      measuredPrimaryFree !== undefined ? measuredPrimaryFree : yield* readFree(primaryBucket);
    const overflowThreshold = Math.max(
      input.reserve * 2.5,
      input.overflowHeadroomBytes ?? VIBE_OVERFLOW_HEADROOM_BYTES,
    );
    const shouldTryBackup =
      input.backupWorktreesDir !== null &&
      (primaryPause !== null ||
        (input.reserve > 0 && primaryFree !== null && primaryFree < overflowThreshold));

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
        backupReason = backupPause;
      } else {
        backupReason = probed.reason;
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
    let repoVolumeHint = "";
    if (input.backupWorktreesDir === null) {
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
          repoVolumeHint = ` The repository's own volume has ${formatGiB(repoVolumeFree)} free: set Settings → Backup worktrees folder (backupWorktreesDir) to ${suggestion} and Vibe will place worktrees there automatically.`;
        }
      }
    }

    return {
      ok: false as const,
      pause:
        (backupReason
          ? `${primaryPause} (Backup worktrees folder skipped: ${backupReason})`
          : primaryPause) + repoVolumeHint,
    };
  });

// A missing repo bucket inherits its parent's volume. An unreadable mount or
// dangling symlink is different: never substitute the source repository.
export const destinationFreeBytes = (directory: string) =>
  Effect.tryPromise(async () => {
    let path = NodePath.resolve(directory);
    for (;;) {
      try {
        await NodeFSP.lstat(path);
        break;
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
    const stats = await NodeFSP.statfs(path);
    const free = stats.bavail * stats.bsize;
    return Number.isFinite(free) && free >= 0 && stats.bsize > 0 ? free : null;
  }).pipe(
    Effect.timeout(Duration.seconds(15)),
    Effect.orElseSucceed(() => null),
  );

// Leave room to finish writes and avoid restarting a large build as soon as it stops.
export function builderDiskPause(free: number | null, reserve: number, running: boolean) {
  if (reserve === 0) return null;
  if (free === null)
    return running
      ? null
      : "Paused because Vibe cannot measure builder disk space. Vibe will retry automatically.";
  if (free >= (running ? reserve * 0.6 : reserve)) return null;
  return `Paused with ${formatGiB(free)} free. Vibe will retry automatically at ${formatGiB(reserve)} free. The workspace is preserved.`;
}

export function makeWorktreeBudget(
  git: Pick<VibeGitRunner, "run">,
  readFree = destinationFreeBytes,
) {
  // Cache immutable trees only. No walks of existing checkouts or dependencies.
  const sizes = new Map<string, number>();
  // An oversized tree or an unavailable object must not trigger another full
  // listing on each scheduler wake. Manual Retry always bypasses this delay.
  const failedUntil = new Map<string, number>();
  const estimate = Effect.fn("Vibe.estimateCheckout")(function* (
    root: string,
    branch: string,
    strict: boolean,
    polling: boolean,
  ) {
    const options = strict
      ? { timeoutMs: 30000, env: { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" } }
      : undefined;
    const rev = yield* git.run(
      root,
      ["rev-parse", "--verify", "--end-of-options", `${branch}^{tree}`],
      options,
    );
    const tree = rev.stdout.trim();
    if (rev.exitCode !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(tree))
      return { bytes: null, fromCache: true as const };
    const key = strict ? "strict:" + tree : tree;
    const cached = sizes.get(key);
    if (cached !== undefined) return { bytes: cached, fromCache: true as const };
    if (strict && polling && (failedUntil.get(key) ?? 0) > (yield* Clock.currentTimeMillis))
      return { bytes: null, fromCache: true as const };
    const failed = Effect.gen(function* () {
      if (strict) {
        if (failedUntil.size >= 64) failedUntil.clear();
        failedUntil.set(key, (yield* Clock.currentTimeMillis) + 60000);
      }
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
      bytes += Math.max(1, Math.ceil(length / 4096)) * 4096;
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
    onMeasuredFree?: (freeBytes: number | null) => void;
  }) {
    if (input.reserve === 0) return null;
    const resume = "Vibe will retry automatically when space is available.";
    const free = yield* readFree(input.directory);
    input.onMeasuredFree?.(free);
    if (free === null)
      return `Paused because Vibe cannot measure free space on the worktree volume. Check its mount and permissions. ${resume}`;
    const buffer = GiB / 4;
    if (!input.strict && free < input.reserve + buffer) {
      return `Paused with ${formatGiB(free)} free. Vibe needs ${formatGiB(input.reserve)} in reserve plus checkout space and a 256 MiB working buffer. ${resume}`;
    }
    const estimated = yield* estimate(
      input.root,
      input.branch,
      !!input.strict,
      !!input.polling,
    ).pipe(Effect.orElseSucceed(() => ({ bytes: null, fromCache: false as const })));
    const bytes = estimated.bytes;
    if (input.strict && bytes === null)
      return "Cannot safely estimate checkout size. Check Git objects, submodules and tree size, then Retry.";
    // Older Git versions and oversized listings get a conservative allowance.
    const required = input.reserve + buffer + (bytes ?? GiB);
    // Only re-probe free space when `estimate` ran a slow uncached tree walk.
    const latest = estimated.fromCache ? free : yield* readFree(input.directory);
    input.onMeasuredFree?.(latest);
    if (latest !== null && latest >= required) return null;
    return `Paused because ${latest === null ? "free space is unknown" : `only ${formatGiB(latest)} is free`} on the worktree volume. Free up space for ${formatGiB(required)} including the checkout, working buffer and reserve. ${resume}`;
  });
}

// Keep potentially expensive walks out of the checkout semaphore. All clients
// share two workers and a single deadline per inspection.
const walkers = Semaphore.makeUnsafe(2);
type UsageRow = NonNullable<VibeStorageCleanupResult["usage"]>[number];
export const measureWorktrees = Effect.fn("Vibe.measureWorktrees")(function* (
  directory: string,
  rows: ReadonlyArray<Omit<UsageRow, "bytes">>,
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
  ).pipe(Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.void }));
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
