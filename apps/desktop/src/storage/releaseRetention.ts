// @effect-diagnostics nodeBuiltinImport:off - Detached installer filesystem work.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const MIN_AGE_MS = 24 * 60 * 60 * 1_000;
const KEEP_RELEASES = 5;
const RELEASE_NAME = /^Solla-Code-(\d+)\.(\d+)\.(\d+)-(arm64|x64)\.(zip|dmg|exe|AppImage)$/;
const PLATFORM_RELEASE_DIRS = ["mac", "win", "linux"] as const;
const PLATFORM_RELEASE_DIR_SET = new Set<string>(PLATFORM_RELEASE_DIRS);
const RELEASE_ROOT_DIR_NAME = "release";
const TRANSIENT_FS_ERROR_CODES = new Set(["ENOENT", "EACCES", "EPERM", "ENOTDIR"]);

export interface ReleaseFile {
  readonly name: string;
  readonly path?: string;
  readonly bytes: number;
  readonly modifiedAtMs: number;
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

function isTransientFsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    TRANSIENT_FS_ERROR_CODES.has(error.code)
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

function resolveAnchoredReleaseRoot(artifactDir: string): string | undefined {
  const base = NodePath.basename(artifactDir);
  if (base === RELEASE_ROOT_DIR_NAME) {
    return artifactDir;
  }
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
  const releaseRoot = resolveAnchoredReleaseRoot(artifactDir);
  if (!releaseRoot) {
    // Unanchored paths (e.g. ~/Downloads/mac) stay strictly confined to artifactDir.
    return [{ directory: artifactDir, includeChildDirs: false }];
  }

  const targets: Array<ScanTarget> = [];
  const seen = new Set<string>();
  const addTarget = (directory: string, includeChildDirs: boolean) => {
    if (seen.has(directory)) return;
    seen.add(directory);
    targets.push({ directory, includeChildDirs });
  };

  addTarget(await NodeFSP.realpath(releaseRoot), false);
  for (const platformDir of PLATFORM_RELEASE_DIRS) {
    const candidate = NodePath.join(releaseRoot, platformDir);
    const stat = await NodeFSP.lstat(candidate).catch((error: unknown) => {
      if (isTransientFsError(error)) return undefined;
      throw error;
    });
    if (!stat?.isDirectory()) continue;
    const canonical = await NodeFSP.realpath(candidate).catch((error: unknown) => {
      if (isTransientFsError(error)) return undefined;
      throw error;
    });
    if (canonical) addTarget(canonical, true);
  }
  return targets;
}

async function collectReleaseFilesInDir(
  directory: string,
  includeChildDirs: boolean,
): Promise<Array<ReleaseFile & { readonly path: string }>> {
  const entries = await NodeFSP.readdir(directory, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (isTransientFsError(error)) return undefined;
      throw error;
    },
  );
  if (!entries) return [];

  const files: Array<ReleaseFile & { readonly path: string }> = [];
  for (const entry of entries) {
    const entryPath = NodePath.join(directory, entry.name);
    if (entry.isFile() && RELEASE_NAME.test(entry.name)) {
      const info = await NodeFSP.lstat(entryPath).catch((error: unknown) => {
        if (isTransientFsError(error)) return undefined;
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
      files.push(...(await collectReleaseFilesInDir(entryPath, false)));
    }
  }
  return files;
}

export async function cleanupReleaseArtifacts(input: {
  readonly artifactPath: string;
  readonly nowMs: number;
  readonly isEnabled: () => Promise<boolean>;
  /** A fresh process/open-file inventory. Unknown inventory must throw, never return empty. */
  readonly openPaths: () => Promise<ReadonlySet<string>>;
}) {
  const removed: Array<{ path: string; bytes: number }> = [];
  if (!RELEASE_NAME.test(NodePath.basename(input.artifactPath)) || !(await input.isEnabled()))
    return removed;
  const artifactDir = await NodeFSP.realpath(NodePath.dirname(input.artifactPath));
  const installedPath = NodePath.join(artifactDir, NodePath.basename(input.artifactPath));
  const scanTargets = await resolveReleaseScanTargets(artifactDir);
  const files: Array<ReleaseFile & { readonly path: string }> = [];
  for (const target of scanTargets) {
    files.push(...(await collectReleaseFilesInDir(target.directory, target.includeChildDirs)));
  }
  const candidates = planReleaseCleanup(files, installedPath, input.nowMs);
  if (candidates.length === 0) return removed;

  // Query the host open-file inventory once per cleanup pass rather than once per candidate.
  const open = await input.openPaths();
  const candidateNames = new Set(
    candidates.flatMap((candidate) => [candidate.name, `${candidate.name}.blockmap`]),
  );
  const matchingOpenPaths = [...open].filter((entry) =>
    candidateNames.has(NodePath.basename(entry)),
  );
  const canonicalOpenPaths = new Set(
    await Promise.all(matchingOpenPaths.map((entry) => NodeFSP.realpath(entry).catch(() => entry))),
  );

  for (const candidate of candidates) {
    if (!(await input.isEnabled())) break;
    const path = candidate.path;
    if (canonicalOpenPaths.has(path) || canonicalOpenPaths.has(`${path}.blockmap`)) continue;
    const info = await NodeFSP.lstat(path).catch((error: unknown) => {
      if (isTransientFsError(error)) return undefined;
      throw error;
    });
    if (!info?.isFile() || info.size !== candidate.bytes || info.mtimeMs !== candidate.modifiedAtMs)
      continue;
    const unlinked = await NodeFSP.unlink(path)
      .then(() => true)
      .catch((error: unknown) => {
        if (isTransientFsError(error)) return false;
        throw error;
      });
    if (!unlinked) continue;
    removed.push({ path, bytes: info.size });
    const blockmap = await NodeFSP.lstat(`${path}.blockmap`).catch((error: unknown) => {
      if (isTransientFsError(error)) return undefined;
      throw error;
    });
    if (blockmap?.isFile() && blockmap.mtimeMs <= input.nowMs - MIN_AGE_MS) {
      const blockmapUnlinked = await NodeFSP.unlink(`${path}.blockmap`)
        .then(() => true)
        .catch((error: unknown) => {
          if (isTransientFsError(error)) return false;
          throw error;
        });
      if (blockmapUnlinked) {
        removed.push({ path: `${path}.blockmap`, bytes: blockmap.size });
      }
    }
  }
  return removed;
}
