// @effect-diagnostics nodeBuiltinImport:off - Detached installer filesystem work.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  DEFAULT_KEEP_RELEASES,
  assertValidKeepReleases,
  type ReleaseCleanupOutcome,
} from "@t3tools/shared/releaseRetentionPolicy";

export { DEFAULT_KEEP_RELEASES };

/** Release outputs younger than this are never removed. */
export const MIN_AGE_MS = 24 * 60 * 60 * 1_000;
const RELEASE_NAME = /^Solla-Code-(\d+)\.(\d+)\.(\d+)-(arm64|x64)\.(zip|dmg|exe|AppImage)$/;
const PLATFORM_RELEASE_DIRS = ["mac", "win", "linux"] as const;
const PLATFORM_RELEASE_DIR_SET = new Set<string>(PLATFORM_RELEASE_DIRS);
const RELEASE_ROOT_DIR_NAME = "release";
// Only treat disappearance/type-race errors as transient; surface permission errors (EACCES/EPERM).
const TRANSIENT_FS_RACE_CODES = new Set(["ENOENT", "ENOTDIR"]);

export interface ReleaseFile {
  readonly name: string;
  readonly path?: string;
  readonly bytes: number;
  readonly modifiedAtMs: number;
}

export interface RemovedReleaseArtifact {
  readonly path: string;
  readonly bytes: number;
}

interface ScanTarget {
  readonly directory: string;
  readonly includeChildDirs: boolean;
}

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function pathSegmentCount(value: string): number {
  return value.replaceAll("\\", "/").split("/").filter(Boolean).length;
}

export function isTransientFsRaceError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    TRANSIENT_FS_RACE_CODES.has(error.code)
  );
}

function planReleaseCleanupWithMeta<T extends ReleaseFile>(
  files: ReadonlyArray<T>,
  installedNameOrPath: string,
  nowMs: number,
  keepReleases: number,
): { readonly candidates: Array<T>; readonly nextTighterKeepReleases: number | null } {
  assertValidKeepReleases(keepReleases);
  const matchByPath = hasPathSeparator(installedNameOrPath);
  const installedBaseName = NodePath.posix.basename(installedNameOrPath.replaceAll("\\", "/"));
  const isInstalled = (entry: ReleaseFile) =>
    matchByPath && entry.path !== undefined
      ? entry.path === installedNameOrPath
      : entry.name === installedBaseName;

  const groups = new Map<string, Array<{ readonly file: T; readonly version: number[] }>>();
  for (const file of files) {
    const match = RELEASE_NAME.exec(file.name);
    if (!match) continue;
    const group = `${match[4]}.${match[5]}`;
    const entries = groups.get(group) ?? [];
    entries.push({ file, version: [Number(match[1]), Number(match[2]), Number(match[3])] });
    groups.set(group, entries);
  }

  const candidates: Array<T> = [];
  let maxNextTighter = 0;
  for (const entries of groups.values()) {
    const sorted = entries.toSorted((a, b) => {
      const versionDiff =
        b.version[0]! - a.version[0]! ||
        b.version[1]! - a.version[1]! ||
        b.version[2]! - a.version[2]!;
      if (versionDiff !== 0) return versionDiff;
      const installedDiff = Number(isInstalled(b.file)) - Number(isInstalled(a.file));
      if (installedDiff !== 0) return installedDiff;
      const modifiedDiff = b.file.modifiedAtMs - a.file.modifiedAtMs;
      if (modifiedDiff !== 0) return modifiedDiff;
      const keyA = a.file.path ?? a.file.name;
      const keyB = b.file.path ?? b.file.name;
      const depthDiff = pathSegmentCount(keyA) - pathSegmentCount(keyB);
      if (depthDiff !== 0) return depthDiff;
      return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
    });

    const keptVersions = new Set<string>();
    for (const entry of sorted) {
      const versionKey = `${entry.version[0]}.${entry.version[1]}.${entry.version[2]}`;
      if (isInstalled(entry.file)) {
        keptVersions.add(versionKey);
        continue;
      }
      if (!keptVersions.has(versionKey) && keptVersions.size < keepReleases) {
        const distinctRank = keptVersions.size + 1;
        keptVersions.add(versionKey);
        if (distinctRank > 1 && entry.file.modifiedAtMs <= nowMs - MIN_AGE_MS) {
          maxNextTighter = Math.max(maxNextTighter, distinctRank - 1);
        }
        continue;
      }
      if (entry.file.modifiedAtMs <= nowMs - MIN_AGE_MS) {
        candidates.push(entry.file);
      }
    }
  }
  return {
    candidates,
    nextTighterKeepReleases: maxNextTighter > 0 ? maxNextTighter : null,
  };
}

/** Keep `keepReleases` distinct versions per architecture/format, plus the artifact just installed. */
export function planReleaseCleanup<T extends ReleaseFile>(
  files: ReadonlyArray<T>,
  installedNameOrPath: string,
  nowMs: number,
  keepReleases = DEFAULT_KEEP_RELEASES,
): Array<T> {
  return planReleaseCleanupWithMeta(files, installedNameOrPath, nowMs, keepReleases).candidates;
}

/**
 * Verify that `dirPath` itself is a real (non-symlink) directory and return its canonical path.
 * Allows ancestor symlinks above `dirPath` (such as macOS `/var` -> `/private/var`), while
 * rejecting symlinks at `dirPath` itself and TOCTOU symlink swaps between `lstat` and `realpath`.
 */
export async function resolveNonSymlinkDirectory(dirPath: string): Promise<string | undefined> {
  const resolved = NodePath.resolve(dirPath);
  const stat = await NodeFSP.lstat(resolved).catch((error: unknown) => {
    if (isTransientFsRaceError(error)) return undefined;
    throw error;
  });
  if (!stat?.isDirectory()) return undefined;

  const canonical = await NodeFSP.realpath(resolved).catch((error: unknown) => {
    if (isTransientFsRaceError(error)) return undefined;
    throw error;
  });
  if (!canonical) return undefined;

  const parent = NodePath.dirname(resolved);
  if (parent === resolved) return canonical;

  const canonicalParent = await NodeFSP.realpath(parent).catch((error: unknown) => {
    if (isTransientFsRaceError(error)) return undefined;
    throw error;
  });
  if (!canonicalParent) return undefined;

  const expected = NodePath.join(canonicalParent, NodePath.basename(resolved));
  return canonical === expected ? canonical : undefined;
}

async function hasVerifiedMarker(
  canonicalMarkerPath: string,
  expectedType: "file" | "directory",
): Promise<boolean> {
  const stat = await NodeFSP.lstat(canonicalMarkerPath).catch((error: unknown) => {
    if (isTransientFsRaceError(error)) return undefined;
    throw error;
  });
  if (!stat) return false;
  if (expectedType === "file" ? !stat.isFile() : !stat.isDirectory()) return false;
  const canonical = await NodeFSP.realpath(canonicalMarkerPath).catch((error: unknown) => {
    if (isTransientFsRaceError(error)) return undefined;
    throw error;
  });
  return canonical === canonicalMarkerPath;
}

async function isVerifiedSollaReleaseRoot(canonicalReleaseRoot: string): Promise<boolean> {
  if (NodePath.basename(canonicalReleaseRoot) !== RELEASE_ROOT_DIR_NAME) return false;
  const canonicalRepoRoot = NodePath.dirname(canonicalReleaseRoot);
  const markers: ReadonlyArray<readonly [string, "file" | "directory"]> = [
    [NodePath.join(canonicalRepoRoot, "apps", "desktop", "package.json"), "file"],
    [NodePath.join(canonicalReleaseRoot, "desktop-release-install.log"), "file"],
    [NodePath.join(canonicalReleaseRoot, ".native-cache"), "directory"],
  ];
  for (const [markerPath, expectedType] of markers) {
    if (await hasVerifiedMarker(markerPath, expectedType)) return true;
  }
  return false;
}

/**
 * Canonicalize and verify a Solla Code `release/` root.
 * Rejects symlinked `release/` directories, TOCTOU symlink swaps, and unverified roots.
 */
export async function resolveVerifiedReleaseRoot(releaseRoot: string): Promise<string | undefined> {
  const trimmed = releaseRoot.trim();
  if (!trimmed) return undefined;
  const resolvedRoot = NodePath.resolve(trimmed);
  if (NodePath.basename(resolvedRoot) !== RELEASE_ROOT_DIR_NAME) return undefined;

  const canonicalReleaseRoot = await resolveNonSymlinkDirectory(resolvedRoot);
  if (!canonicalReleaseRoot) return undefined;

  return (await isVerifiedSollaReleaseRoot(canonicalReleaseRoot))
    ? canonicalReleaseRoot
    : undefined;
}

/** Scan targets under a verified `release/` root: the root itself plus each platform folder. */
async function resolveVerifiedReleaseRootScanTargets(
  releaseRoot: string,
): Promise<ReadonlyArray<ScanTarget>> {
  const canonicalReleaseRoot = await resolveVerifiedReleaseRoot(releaseRoot);
  if (!canonicalReleaseRoot) return [];

  const targets: Array<ScanTarget> = [{ directory: canonicalReleaseRoot, includeChildDirs: false }];
  for (const platformDir of PLATFORM_RELEASE_DIRS) {
    const expectedPath = NodePath.join(canonicalReleaseRoot, platformDir);
    const canonical = await resolveNonSymlinkDirectory(expectedPath);
    if (canonical !== expectedPath) continue;
    targets.push({ directory: canonical, includeChildDirs: true });
  }
  return targets;
}

/** The `release/` folder an artifact directory sits in (itself, `release/<platform>/` or one below). */
export function findCandidateReleaseRoot(dirPath: string): string | undefined {
  const base = NodePath.basename(dirPath);
  if (base === RELEASE_ROOT_DIR_NAME) return dirPath;
  const parent = NodePath.dirname(dirPath);
  if (PLATFORM_RELEASE_DIR_SET.has(base) && NodePath.basename(parent) === RELEASE_ROOT_DIR_NAME) {
    return parent;
  }
  const grandparent = NodePath.dirname(parent);
  if (
    PLATFORM_RELEASE_DIR_SET.has(NodePath.basename(parent)) &&
    NodePath.basename(grandparent) === RELEASE_ROOT_DIR_NAME
  ) {
    return grandparent;
  }
  return undefined;
}

function isContainedWithin(childPath: string, rootPath: string): boolean {
  return childPath === rootPath || childPath.startsWith(`${rootPath}${NodePath.sep}`);
}

/**
 * Verify every directory segment from `rootDir` down to `leafDir` is a non-symlink directory,
 * returning the canonical leaf directory (or `undefined` if any segment is a symlink/missing).
 */
async function resolveNonSymlinkChain(
  rootDir: string,
  leafDir: string,
): Promise<string | undefined> {
  const relative = NodePath.relative(rootDir, leafDir);
  if (relative.startsWith("..") || NodePath.isAbsolute(relative)) return undefined;
  let current = await resolveNonSymlinkDirectory(rootDir);
  if (!current) return undefined;
  const segments = relative.split(NodePath.sep).filter(Boolean);
  for (const segment of segments) {
    const next = NodePath.join(current, segment);
    const canonicalNext = await resolveNonSymlinkDirectory(next);
    if (canonicalNext !== next) return undefined;
    current = canonicalNext;
  }
  return current;
}

async function collectReleaseFilesInDir(
  directory: string,
  includeChildDirs: boolean,
): Promise<Array<ReleaseFile & { readonly path: string }>> {
  const entries = await NodeFSP.readdir(directory, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (isTransientFsRaceError(error)) return undefined;
      throw error;
    },
  );
  if (!entries) return [];

  const files: Array<ReleaseFile & { readonly path: string }> = [];
  for (const entry of entries) {
    const entryPath = NodePath.join(directory, entry.name);
    if (entry.isFile() && RELEASE_NAME.test(entry.name)) {
      const info = await NodeFSP.lstat(entryPath).catch((error: unknown) => {
        if (isTransientFsRaceError(error)) return undefined;
        throw error;
      });
      if (!info?.isFile()) continue;
      files.push({
        name: entry.name,
        path: entryPath,
        bytes: info.size,
        modifiedAtMs: info.mtimeMs,
      });
    } else if (includeChildDirs && entry.isDirectory()) {
      const canonicalChild = await resolveNonSymlinkDirectory(entryPath);
      if (canonicalChild !== entryPath) continue;
      files.push(...(await collectReleaseFilesInDir(canonicalChild, false)));
    }
  }
  return files;
}

function inodeKey(dev: number, ino: number): string {
  return `${String(dev)}:${String(ino)}`;
}

export async function buildOpenFileMatcher(open: ReadonlySet<string>): Promise<{
  readonly isOpen: (filePath: string, dev: number, ino: number) => boolean;
  /** Whether any reported open path is `directoryPath` itself or lies beneath it. */
  readonly hasOpenWithin: (directoryPath: string) => boolean;
}> {
  const canonicalPaths = new Set<string>();
  const openInodes = new Set<string>();

  await Promise.all(
    [...open].map(async (entry) => {
      canonicalPaths.add(entry);
      const canonical = await NodeFSP.realpath(entry).catch(() => undefined);
      if (canonical) canonicalPaths.add(canonical);
      const stat = await NodeFSP.stat(entry).catch(() => undefined);
      if (stat) openInodes.add(inodeKey(stat.dev, stat.ino));
    }),
  );

  return {
    isOpen: (filePath: string, dev: number, ino: number) =>
      canonicalPaths.has(filePath) || openInodes.has(inodeKey(dev, ino)),
    hasOpenWithin: (directoryPath: string) => {
      for (const openPath of canonicalPaths) {
        if (isContainedWithin(openPath, directoryPath)) return true;
      }
      return false;
    },
  };
}

interface PreparedCandidate {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly blockmap?: {
    readonly path: string;
    readonly dev: number;
    readonly ino: number;
    readonly size: number;
    readonly mtimeMs: number;
  };
}

async function cleanupReleaseTargets(input: {
  readonly scanTargets: ReadonlyArray<ScanTarget>;
  readonly preserveNameOrPath: string;
  readonly nowMs: number;
  readonly keepReleases?: number;
  readonly isEnabled: () => Promise<boolean>;
  readonly openPaths: (targetPaths?: ReadonlyArray<string>) => Promise<ReadonlySet<string>>;
  readonly onRemoved?: (entry: RemovedReleaseArtifact) => void;
  readonly onOutcome?: (outcome: ReleaseCleanupOutcome) => void;
}): Promise<Array<RemovedReleaseArtifact>> {
  const keepReleases = input.keepReleases ?? DEFAULT_KEEP_RELEASES;
  assertValidKeepReleases(keepReleases);
  const removed: Array<RemovedReleaseArtifact> = [];
  const files: Array<ReleaseFile & { readonly path: string }> = [];
  for (const target of input.scanTargets) {
    files.push(...(await collectReleaseFilesInDir(target.directory, target.includeChildDirs)));
  }
  const { candidates, nextTighterKeepReleases } = planReleaseCleanupWithMeta(
    files,
    input.preserveNameOrPath,
    input.nowMs,
    keepReleases,
  );
  const canTightenRetention = nextTighterKeepReleases !== null;
  if (candidates.length === 0) {
    input.onOutcome?.({
      status: "no_eligible_artifacts",
      canTightenRetention,
      nextTighterKeepReleases,
    });
    return removed;
  }

  // Pre-stat all candidates (and eligible companion blockmaps) so one batched scoped open-file
  // query covers the entire sweep while per-unlink lstat checks preserve TOCTOU safety.
  const prepared: Array<PreparedCandidate> = [];
  const targetPaths: Array<string> = [];
  for (const candidate of candidates) {
    const preInfo = await NodeFSP.lstat(candidate.path).catch((error: unknown) => {
      if (isTransientFsRaceError(error)) return undefined;
      throw error;
    });
    if (
      !preInfo?.isFile() ||
      preInfo.size !== candidate.bytes ||
      preInfo.mtimeMs !== candidate.modifiedAtMs
    ) {
      continue;
    }
    targetPaths.push(candidate.path);
    const blockmapPath = `${candidate.path}.blockmap`;
    const preBlockmap = await NodeFSP.lstat(blockmapPath).catch((error: unknown) => {
      if (isTransientFsRaceError(error)) return undefined;
      throw error;
    });
    const eligibleBlockmap =
      preBlockmap?.isFile() && preBlockmap.mtimeMs <= input.nowMs - MIN_AGE_MS
        ? {
            path: blockmapPath,
            dev: preBlockmap.dev,
            ino: preBlockmap.ino,
            size: preBlockmap.size,
            mtimeMs: preBlockmap.mtimeMs,
          }
        : undefined;
    if (eligibleBlockmap) {
      targetPaths.push(eligibleBlockmap.path);
    }
    prepared.push({
      path: candidate.path,
      dev: preInfo.dev,
      ino: preInfo.ino,
      size: preInfo.size,
      mtimeMs: preInfo.mtimeMs,
      ...(eligibleBlockmap ? { blockmap: eligibleBlockmap } : {}),
    });
  }

  if (prepared.length === 0) {
    input.onOutcome?.({
      status: "no_eligible_artifacts",
      canTightenRetention,
      nextTighterKeepReleases,
    });
    return removed;
  }

  const open = await input.openPaths(targetPaths);
  const openMatcher = await buildOpenFileMatcher(open);

  let disabledMidSweep = false;
  for (const candidate of prepared) {
    if (!(await input.isEnabled())) {
      disabledMidSweep = true;
      break;
    }
    if (
      openMatcher.isOpen(candidate.path, candidate.dev, candidate.ino) ||
      (candidate.blockmap &&
        openMatcher.isOpen(candidate.blockmap.path, candidate.blockmap.dev, candidate.blockmap.ino))
    ) {
      continue;
    }
    const info = await NodeFSP.lstat(candidate.path).catch((error: unknown) => {
      if (isTransientFsRaceError(error)) return undefined;
      throw error;
    });
    if (
      !info?.isFile() ||
      info.dev !== candidate.dev ||
      info.ino !== candidate.ino ||
      info.size !== candidate.size ||
      info.mtimeMs !== candidate.mtimeMs
    ) {
      continue;
    }
    const unlinked = await NodeFSP.unlink(candidate.path)
      .then(() => true)
      .catch((error: unknown) => {
        if (isTransientFsRaceError(error)) return false;
        throw error;
      });
    if (!unlinked) continue;
    const removedArtifact = { path: candidate.path, bytes: info.size };
    removed.push(removedArtifact);
    input.onRemoved?.(removedArtifact);

    if (candidate.blockmap) {
      const blockmapInfo = await NodeFSP.lstat(candidate.blockmap.path).catch((error: unknown) => {
        if (isTransientFsRaceError(error)) return undefined;
        throw error;
      });
      if (
        blockmapInfo?.isFile() &&
        blockmapInfo.dev === candidate.blockmap.dev &&
        blockmapInfo.ino === candidate.blockmap.ino &&
        blockmapInfo.size === candidate.blockmap.size &&
        blockmapInfo.mtimeMs === candidate.blockmap.mtimeMs
      ) {
        const blockmapUnlinked = await NodeFSP.unlink(candidate.blockmap.path)
          .then(() => true)
          .catch((error: unknown) => {
            if (isTransientFsRaceError(error)) return false;
            throw error;
          });
        if (blockmapUnlinked) {
          const removedBlockmap = { path: candidate.blockmap.path, bytes: blockmapInfo.size };
          removed.push(removedBlockmap);
          input.onRemoved?.(removedBlockmap);
        }
      }
    }
  }
  if (disabledMidSweep) {
    input.onOutcome?.({
      status: "disabled",
      canTightenRetention: false,
      nextTighterKeepReleases: null,
    });
  } else {
    input.onOutcome?.({
      status: removed.length > 0 ? "cleaned" : "no_eligible_artifacts",
      canTightenRetention,
      nextTighterKeepReleases,
    });
  }
  return removed;
}

export async function cleanupReleaseArtifacts(input: {
  readonly artifactPath: string;
  readonly nowMs: number;
  readonly keepReleases?: number;
  readonly isEnabled: () => Promise<boolean>;
  /** A fresh process/open-file inventory. Unknown inventory must throw, never return empty. */
  readonly openPaths: (targetPaths?: ReadonlyArray<string>) => Promise<ReadonlySet<string>>;
  readonly onRemoved?: (entry: RemovedReleaseArtifact) => void;
  readonly onOutcome?: (outcome: ReleaseCleanupOutcome) => void;
}) {
  const keepReleases = input.keepReleases ?? DEFAULT_KEEP_RELEASES;
  assertValidKeepReleases(keepReleases);
  if (!RELEASE_NAME.test(NodePath.basename(input.artifactPath))) {
    input.onOutcome?.({
      status: "invalid_artifact",
      canTightenRetention: false,
      nextTighterKeepReleases: null,
    });
    return [];
  }
  if (!(await input.isEnabled())) {
    input.onOutcome?.({
      status: "disabled",
      canTightenRetention: false,
      nextTighterKeepReleases: null,
    });
    return [];
  }
  const rawArtifactDir = NodePath.resolve(NodePath.dirname(input.artifactPath));
  const candidateRoot = findCandidateReleaseRoot(rawArtifactDir);

  let canonicalArtifactDir: string | undefined;
  let scanTargets: ReadonlyArray<ScanTarget>;
  if (candidateRoot) {
    // Reject any symlink segment along release/ -> platform/ -> subdir/ before scanning.
    canonicalArtifactDir = await resolveNonSymlinkChain(candidateRoot, rawArtifactDir);
    if (!canonicalArtifactDir) {
      input.onOutcome?.({
        status: "unverified_root",
        canTightenRetention: false,
        nextTighterKeepReleases: null,
      });
      return [];
    }
    const verifiedTargets = await resolveVerifiedReleaseRootScanTargets(candidateRoot);
    if (
      verifiedTargets.length > 0 &&
      isContainedWithin(canonicalArtifactDir, verifiedTargets[0]!.directory)
    ) {
      scanTargets = verifiedTargets;
    } else {
      scanTargets = [{ directory: canonicalArtifactDir, includeChildDirs: false }];
    }
  } else {
    canonicalArtifactDir = await resolveNonSymlinkDirectory(rawArtifactDir);
    if (!canonicalArtifactDir) {
      input.onOutcome?.({
        status: "unverified_root",
        canTightenRetention: false,
        nextTighterKeepReleases: null,
      });
      return [];
    }
    scanTargets = [{ directory: canonicalArtifactDir, includeChildDirs: false }];
  }

  const installedPath = NodePath.join(canonicalArtifactDir, NodePath.basename(input.artifactPath));
  return cleanupReleaseTargets({
    scanTargets,
    preserveNameOrPath: installedPath,
    nowMs: input.nowMs,
    keepReleases,
    isEnabled: input.isEnabled,
    openPaths: input.openPaths,
    ...(input.onRemoved ? { onRemoved: input.onRemoved } : {}),
    ...(input.onOutcome ? { onOutcome: input.onOutcome } : {}),
  });
}

/**
 * Prune stale artifacts under a verified Solla Code `release/` root before building,
 * even when platform subdirectories such as `release/mac/` do not exist yet.
 */
export async function cleanupReleaseRoot(input: {
  readonly releaseRoot: string;
  readonly preserveArtifactPath?: string;
  readonly nowMs: number;
  readonly keepReleases?: number;
  readonly isEnabled: () => Promise<boolean>;
  /** A fresh process/open-file inventory. Unknown inventory must throw, never return empty. */
  readonly openPaths: (targetPaths?: ReadonlyArray<string>) => Promise<ReadonlySet<string>>;
  readonly onRemoved?: (entry: RemovedReleaseArtifact) => void;
  readonly onOutcome?: (outcome: ReleaseCleanupOutcome) => void;
}) {
  const keepReleases = input.keepReleases ?? DEFAULT_KEEP_RELEASES;
  assertValidKeepReleases(keepReleases);
  if (!(await input.isEnabled())) {
    input.onOutcome?.({
      status: "disabled",
      canTightenRetention: false,
      nextTighterKeepReleases: null,
    });
    return [];
  }
  const scanTargets = await resolveVerifiedReleaseRootScanTargets(input.releaseRoot);
  if (scanTargets.length === 0) {
    input.onOutcome?.({
      status: "unverified_root",
      canTightenRetention: false,
      nextTighterKeepReleases: null,
    });
    return [];
  }
  const rawPreserve = input.preserveArtifactPath?.trim() ?? "";
  const preserveNameOrPath =
    rawPreserve && hasPathSeparator(rawPreserve)
      ? await NodeFSP.realpath(NodePath.dirname(rawPreserve))
          .then((dir) => NodePath.join(dir, NodePath.basename(rawPreserve)))
          .catch(() => rawPreserve)
      : rawPreserve;
  return cleanupReleaseTargets({
    scanTargets,
    preserveNameOrPath,
    nowMs: input.nowMs,
    keepReleases,
    isEnabled: input.isEnabled,
    openPaths: input.openPaths,
    ...(input.onRemoved ? { onRemoved: input.onRemoved } : {}),
    ...(input.onOutcome ? { onOutcome: input.onOutcome } : {}),
  });
}
