// @effect-diagnostics nodeBuiltinImport:off - Detached installer filesystem work.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const MIN_AGE_MS = 24 * 60 * 60 * 1_000;
const KEEP_RELEASES = 5;
const RELEASE_NAME = /^Solla-Code-(\d+)\.(\d+)\.(\d+)-(arm64|x64)\.(zip|dmg|exe|AppImage)$/;
const PLATFORM_RELEASE_DIRS = ["mac", "win", "linux"] as const;
const PLATFORM_RELEASE_DIR_SET = new Set<string>(PLATFORM_RELEASE_DIRS);

export interface ReleaseFile {
  readonly name: string;
  readonly path?: string;
  readonly bytes: number;
  readonly modifiedAtMs: number;
}

/** Keep five releases per architecture/format, plus the artifact just installed. */
export function planReleaseCleanup<T extends ReleaseFile>(
  files: ReadonlyArray<T>,
  installedNameOrPath: string,
  nowMs: number,
): Array<T> {
  const matchByPath = installedNameOrPath.includes(NodePath.sep);
  const isInstalled = (entry: ReleaseFile) =>
    matchByPath && entry.path !== undefined
      ? entry.path === installedNameOrPath
      : entry.name === installedNameOrPath;

  const groups = new Map<string, Array<{ readonly file: T; readonly version: number[] }>>();
  for (const file of files) {
    const match = RELEASE_NAME.exec(file.name);
    if (!match) continue;
    const group = `${match[4]}.${match[5]}`;
    const entries = groups.get(group) ?? [];
    entries.push({ file, version: [Number(match[1]), Number(match[2]), Number(match[3])] });
    groups.set(group, entries);
  }
  return [...groups.values()].flatMap((entries) =>
    entries
      .toSorted(
        (a, b) =>
          b.version[0]! - a.version[0]! ||
          b.version[1]! - a.version[1]! ||
          b.version[2]! - a.version[2]! ||
          Number(isInstalled(b.file)) - Number(isInstalled(a.file)) ||
          b.file.modifiedAtMs - a.file.modifiedAtMs,
      )
      .slice(KEEP_RELEASES)
      .filter(({ file }) => !isInstalled(file) && file.modifiedAtMs <= nowMs - MIN_AGE_MS)
      .map(({ file }) => file),
  );
}

async function resolveReleaseScanRoots(artifactDir: string): Promise<ReadonlyArray<string>> {
  const base = NodePath.basename(artifactDir);
  const parent = NodePath.dirname(artifactDir);
  const parentBase = NodePath.basename(parent);
  const releaseRoot = PLATFORM_RELEASE_DIR_SET.has(base)
    ? parent
    : PLATFORM_RELEASE_DIR_SET.has(parentBase)
      ? NodePath.dirname(parent)
      : undefined;

  if (!releaseRoot) return [artifactDir];

  const roots = new Set<string>();
  for (const platformDir of PLATFORM_RELEASE_DIRS) {
    const candidate = NodePath.join(releaseRoot, platformDir);
    const stat = await NodeFSP.lstat(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat?.isDirectory()) continue;
    roots.add(await NodeFSP.realpath(candidate));
  }
  if (roots.size === 0) roots.add(artifactDir);
  return [...roots];
}

async function collectReleaseFilesInDir(
  directory: string,
  includeChildDirs: boolean,
): Promise<Array<ReleaseFile & { readonly path: string }>> {
  const files: Array<ReleaseFile & { readonly path: string }> = [];
  for (const entry of await NodeFSP.readdir(directory, { withFileTypes: true })) {
    const entryPath = NodePath.join(directory, entry.name);
    if (entry.isFile() && RELEASE_NAME.test(entry.name)) {
      const info = await NodeFSP.lstat(entryPath);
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
  const scanRoots = await resolveReleaseScanRoots(artifactDir);
  const files: Array<ReleaseFile & { readonly path: string }> = [];
  for (const root of scanRoots) {
    files.push(...(await collectReleaseFilesInDir(root, true)));
  }
  for (const candidate of planReleaseCleanup(files, installedPath, input.nowMs)) {
    if (!(await input.isEnabled())) break;
    const open = await input.openPaths();
    const path = candidate.path;
    const matchingOpenPaths = [...open].filter(
      (entry) =>
        NodePath.basename(entry) === candidate.name ||
        NodePath.basename(entry) === `${candidate.name}.blockmap`,
    );
    const canonicalOpenPaths = await Promise.all(
      matchingOpenPaths.map((entry) => NodeFSP.realpath(entry).catch(() => entry)),
    );
    if (canonicalOpenPaths.includes(path) || canonicalOpenPaths.includes(`${path}.blockmap`))
      continue;
    const info = await NodeFSP.lstat(path);
    if (!info.isFile() || info.size !== candidate.bytes || info.mtimeMs !== candidate.modifiedAtMs)
      continue;
    await NodeFSP.unlink(path);
    removed.push({ path, bytes: info.size });
    const blockmap = await NodeFSP.lstat(`${path}.blockmap`).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (blockmap?.isFile() && blockmap.mtimeMs <= input.nowMs - MIN_AGE_MS) {
      await NodeFSP.unlink(`${path}.blockmap`);
      removed.push({ path: `${path}.blockmap`, bytes: blockmap.size });
    }
  }
  return removed;
}
