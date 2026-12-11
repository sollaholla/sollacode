// @effect-diagnostics nodeBuiltinImport:off - Detached installer filesystem work.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const MIN_AGE_MS = 24 * 60 * 60 * 1_000;
const KEEP_RELEASES = 5;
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

function isTransientFsRaceError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    TRANSIENT_FS_RACE_CODES.has(error.code)
  );
}

/** Keep five distinct versions per architecture/format, plus the artifact just installed. */
export function planReleaseCleanup<T extends ReleaseFile>(
  files: ReadonlyArray<T>,
  installedNameOrPath: string,
  nowMs: number,
): Array<T> {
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
  return [...groups.values()].flatMap((entries) => {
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
    const candidates: Array<T> = [];
    for (const entry of sorted) {
      const versionKey = `${entry.version[0]}.${entry.version[1]}.${entry.version[2]}`;
      if (isInstalled(entry.file)) {
        keptVersions.add(versionKey);
        continue;
      }
      if (!keptVersions.has(versionKey) && keptVersions.size < KEEP_RELEASES) {
        keptVersions.add(versionKey);
        continue;
      }
      if (entry.file.modifiedAtMs <= nowMs - MIN_AGE_MS) {
        candidates.push(entry.file);
      }
    }
    return candidates;
  });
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
 * Canonicalize and verify a `release/` root before returning scan targets.
 * Rejects symlinked `release/` directories, TOCTOU symlink swaps, and unverified roots.
 */
async function resolveVerifiedReleaseRootScanTargets(
  releaseRoot: string,
): Promise<ReadonlyArray<ScanTarget>> {
  const trimmed = releaseRoot.trim();
  if (!trimmed) return [];
  const resolvedRoot = NodePath.resolve(trimmed);
  if (NodePath.basename(resolvedRoot) !== RELEASE_ROOT_DIR_NAME) return [];

  const rootStat = await NodeFSP.lstat(resolvedRoot).catch((error: unknown) => {
    if (isTransientFsRaceError(error)) return undefined;
    throw error;
  });
  if (!rootStat?.isDirectory()) return [];

  const canonicalParent = await NodeFSP.realpath(NodePath.dirname(resolvedRoot)).catch(
    (error: unknown) => {
      if (isTransientFsRaceError(error)) return undefined;
      throw error;
    },
  );
  if (!canonicalParent) return [];

  const canonicalReleaseRoot = await NodeFSP.realpath(resolvedRoot).catch((error: unknown) => {
    if (isTransientFsRaceError(error)) return undefined;
    throw error;
  });
  if (canonicalReleaseRoot !== NodePath.join(canonicalParent, RELEASE_ROOT_DIR_NAME)) {
    return [];
  }

  if (!(await isVerifiedSollaReleaseRoot(canonicalReleaseRoot))) {
    return [];
  }

  const targets: Array<ScanTarget> = [{ directory: canonicalReleaseRoot, includeChildDirs: false }];
  for (const platformDir of PLATFORM_RELEASE_DIRS) {
    const expectedPath = NodePath.join(canonicalReleaseRoot, platformDir);
    const stat = await NodeFSP.lstat(expectedPath).catch((error: unknown) => {
      if (isTransientFsRaceError(error)) return undefined;
      throw error;
    });
    if (!stat?.isDirectory()) continue;
    const canonical = await NodeFSP.realpath(expectedPath).catch((error: unknown) => {
      if (isTransientFsRaceError(error)) return undefined;
      throw error;
    });
    // Guard against symlink swaps between lstat and realpath.
    if (canonical !== expectedPath) continue;
    targets.push({ directory: canonical, includeChildDirs: true });
  }
  return targets;
}

function findCandidateReleaseRoot(artifactDir: string): string | undefined {
  const base = NodePath.basename(artifactDir);
  if (base === RELEASE_ROOT_DIR_NAME) return artifactDir;
  const parent = NodePath.dirname(artifactDir);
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

async function resolveReleaseScanTargets(artifactDir: string): Promise<ReadonlyArray<ScanTarget>> {
  const candidateRoot = findCandidateReleaseRoot(artifactDir);
  if (candidateRoot) {
    const verifiedTargets = await resolveVerifiedReleaseRootScanTargets(candidateRoot);
    if (verifiedTargets.length > 0) return verifiedTargets;
  }
  // Unanchored paths (e.g. ~/Downloads/mac or ~/Downloads/release/mac without repo markers)
  // stay strictly confined to artifactDir.
  return [{ directory: artifactDir, includeChildDirs: false }];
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
      const canonicalChild = await NodeFSP.realpath(entryPath).catch((error: unknown) => {
        if (isTransientFsRaceError(error)) return undefined;
        throw error;
      });
      if (canonicalChild !== entryPath) continue;
      files.push(...(await collectReleaseFilesInDir(canonicalChild, false)));
    }
  }
  return files;
}

async function cleanupReleaseTargets(input: {
  readonly scanTargets: ReadonlyArray<ScanTarget>;
  readonly preserveNameOrPath: string;
  readonly nowMs: number;
  readonly isEnabled: () => Promise<boolean>;
  readonly openPaths: (targetPaths?: ReadonlyArray<string>) => Promise<ReadonlySet<string>>;
  readonly onRemoved?: (entry: RemovedReleaseArtifact) => void;
}): Promise<Array<RemovedReleaseArtifact>> {
  const removed: Array<RemovedReleaseArtifact> = [];
  const files: Array<ReleaseFile & { readonly path: string }> = [];
  for (const target of input.scanTargets) {
    files.push(...(await collectReleaseFilesInDir(target.directory, target.includeChildDirs)));
  }
  const candidates = planReleaseCleanup(files, input.preserveNameOrPath, input.nowMs);
  for (const candidate of candidates) {
    if (!(await input.isEnabled())) break;
    const path = candidate.path;
    const preInfo = await NodeFSP.lstat(path).catch((error: unknown) => {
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
    const blockmapPath = `${path}.blockmap`;
    const preBlockmap = await NodeFSP.lstat(blockmapPath).catch((error: unknown) => {
      if (isTransientFsRaceError(error)) return undefined;
      throw error;
    });
    const targetPaths = preBlockmap?.isFile() ? [path, blockmapPath] : [path];
    // Query a fresh scoped open-file inventory before every unlink to avoid TOCTOU races.
    const open = await input.openPaths(targetPaths);
    const matchingOpenPaths = [...open].filter(
      (entry) =>
        NodePath.basename(entry) === candidate.name ||
        NodePath.basename(entry) === `${candidate.name}.blockmap`,
    );
    const canonicalOpenPaths = await Promise.all(
      matchingOpenPaths.map((entry) => NodeFSP.realpath(entry).catch(() => entry)),
    );
    if (canonicalOpenPaths.includes(path) || canonicalOpenPaths.includes(blockmapPath)) continue;
    const info = await NodeFSP.lstat(path).catch((error: unknown) => {
      if (isTransientFsRaceError(error)) return undefined;
      throw error;
    });
    if (!info?.isFile() || info.size !== candidate.bytes || info.mtimeMs !== candidate.modifiedAtMs)
      continue;
    const unlinked = await NodeFSP.unlink(path)
      .then(() => true)
      .catch((error: unknown) => {
        if (isTransientFsRaceError(error)) return false;
        throw error;
      });
    if (!unlinked) continue;
    const removedArtifact = { path, bytes: info.size };
    removed.push(removedArtifact);
    input.onRemoved?.(removedArtifact);
    const blockmap = await NodeFSP.lstat(blockmapPath).catch((error: unknown) => {
      if (isTransientFsRaceError(error)) return undefined;
      throw error;
    });
    if (blockmap?.isFile() && blockmap.mtimeMs <= input.nowMs - MIN_AGE_MS) {
      const blockmapUnlinked = await NodeFSP.unlink(blockmapPath)
        .then(() => true)
        .catch((error: unknown) => {
          if (isTransientFsRaceError(error)) return false;
          throw error;
        });
      if (blockmapUnlinked) {
        const removedBlockmap = { path: blockmapPath, bytes: blockmap.size };
        removed.push(removedBlockmap);
        input.onRemoved?.(removedBlockmap);
      }
    }
  }
  return removed;
}

export async function cleanupReleaseArtifacts(input: {
  readonly artifactPath: string;
  readonly nowMs: number;
  readonly isEnabled: () => Promise<boolean>;
  /** A fresh process/open-file inventory. Unknown inventory must throw, never return empty. */
  readonly openPaths: (targetPaths?: ReadonlyArray<string>) => Promise<ReadonlySet<string>>;
  readonly onRemoved?: (entry: RemovedReleaseArtifact) => void;
}) {
  if (!RELEASE_NAME.test(NodePath.basename(input.artifactPath)) || !(await input.isEnabled())) {
    return [];
  }
  const artifactDir = await NodeFSP.realpath(NodePath.dirname(input.artifactPath));
  const installedPath = NodePath.join(artifactDir, NodePath.basename(input.artifactPath));
  const scanTargets = await resolveReleaseScanTargets(artifactDir);
  return cleanupReleaseTargets({
    scanTargets,
    preserveNameOrPath: installedPath,
    nowMs: input.nowMs,
    isEnabled: input.isEnabled,
    openPaths: input.openPaths,
    ...(input.onRemoved ? { onRemoved: input.onRemoved } : {}),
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
  readonly isEnabled: () => Promise<boolean>;
  /** A fresh process/open-file inventory. Unknown inventory must throw, never return empty. */
  readonly openPaths: (targetPaths?: ReadonlyArray<string>) => Promise<ReadonlySet<string>>;
  readonly onRemoved?: (entry: RemovedReleaseArtifact) => void;
}) {
  if (!(await input.isEnabled())) return [];
  const scanTargets = await resolveVerifiedReleaseRootScanTargets(input.releaseRoot);
  if (scanTargets.length === 0) return [];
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
    isEnabled: input.isEnabled,
    openPaths: input.openPaths,
    ...(input.onRemoved ? { onRemoved: input.onRemoved } : {}),
  });
}
