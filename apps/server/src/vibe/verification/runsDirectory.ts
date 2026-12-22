// @effect-diagnostics nodeBuiltinImport:off - Probes volumes for verification run placement.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { hasGitMetadataSegment, isUncPath } from "@t3tools/shared/fileView";

import { isWindows, sha256Hex } from "./files.ts";

/**
 * Where ephemeral per-run verification checkouts live, and on which volume.
 *
 * The default runs root sits in the Solla home (usually the OS drive). A
 * repository with tens of GiB of tracked assets produces run snapshots of the
 * same size, which starves the OS drive while the repository's own volume has
 * room — so runs for such a repository are placed on the repository's volume
 * when it has more headroom than the default.
 */

/**
 * Returns the directory holding ephemeral per-run verification checkouts.
 * On Windows, place runs directly under `<baseDir>/vr` rather than
 * `<stateDir>/vibe-verification/runs` so deep native-asset build trees
 * (e.g. MSBuild FileTracker / CMake `.tlog` files) stay well below Windows'
 * legacy 260-character MAX_PATH limit.
 */
export function resolveVerificationRunsDirectory(
  stateDir: string,
  baseDir: string | undefined,
  windows: boolean = isWindows,
): string {
  const pathApi = windows ? NodePath.win32 : NodePath.posix;
  const legacy = pathApi.join(stateDir, "vibe-verification", "runs");
  if (!windows || !baseDir) return legacy;
  const compact = pathApi.join(baseDir, "vr");
  return compact.length < legacy.length ? compact : legacy;
}

/**
 * The runs directory used on a repository's own volume: a `.solla-worktrees`
 * sibling of the repository holding a server-scoped `vr-<scope>` folder, so
 * two servers (for example a packaged app and a dev server) never sweep each
 * other's runs.
 */
export function repoVolumeRunsDirectory(
  repositoryRoot: string,
  defaultRunsDirectory: string,
  windows: boolean = isWindows,
): string | null {
  const pathApi = windows ? NodePath.win32 : NodePath.posix;
  if (!pathApi.isAbsolute(repositoryRoot) || isUncPath(repositoryRoot)) return null;
  if (hasGitMetadataSegment(repositoryRoot)) return null;
  // A repository that is itself a volume root has no sibling to use; a parent
  // that is the volume root (`D:\Repo` → `D:\.solla-worktrees`) is fine.
  const parent = pathApi.dirname(repositoryRoot);
  if (parent === repositoryRoot) return null;
  return worktreesFolderRunsDirectory(
    pathApi.join(parent, ".solla-worktrees"),
    defaultRunsDirectory,
    windows,
  );
}

/** The runs directory inside a worktree folder, such as the one a project chose. */
export function worktreesFolderRunsDirectory(
  worktreesDir: string,
  defaultRunsDirectory: string,
  windows: boolean = isWindows,
): string {
  const scope = sha256Hex(
    (windows ? defaultRunsDirectory.toLowerCase() : defaultRunsDirectory).replaceAll("\\", "/"),
  ).slice(0, 6);
  return (windows ? NodePath.win32 : NodePath.posix).join(worktreesDir, `vr-${scope}`);
}

const nearestExisting = (target: string): string | null => {
  let path = NodePath.resolve(target);
  for (;;) {
    try {
      NodeFS.lstatSync(path);
      return path;
    } catch {
      const parent = NodePath.dirname(path);
      if (parent === path) return null;
      path = parent;
    }
  }
};

/** Free bytes on the volume holding `target` (or its nearest existing ancestor). */
export function volumeFreeBytes(target: string): number | null {
  const existing = nearestExisting(target);
  if (existing === null) return null;
  try {
    const stats = NodeFS.statfsSync(existing);
    const free = stats.bavail * stats.bsize;
    return Number.isFinite(free) && free >= 0 && stats.bsize > 0 ? free : null;
  } catch {
    return null;
  }
}

/** Whether two paths live on the same volume; `null` when it cannot be told. */
export function sameVolume(a: string, b: string, windows: boolean = isWindows): boolean | null {
  if (windows) {
    const drive = (value: string) => /^([a-zA-Z]):[\\/]/u.exec(value)?.[1]?.toLowerCase() ?? null;
    const driveA = drive(a);
    const driveB = drive(b);
    if (driveA === null || driveB === null) return null;
    return driveA === driveB;
  }
  const existingA = nearestExisting(a);
  const existingB = nearestExisting(b);
  if (existingA === null || existingB === null) return null;
  try {
    return NodeFS.lstatSync(existingA).dev === NodeFS.lstatSync(existingB).dev;
  } catch {
    return null;
  }
}

export interface RunsPlacementProbe {
  readonly sameVolume: (a: string, b: string) => boolean | null;
  readonly freeBytes: (target: string) => number | null;
}

const defaultProbe = (windows: boolean): RunsPlacementProbe => ({
  sameVolume: (a, b) => sameVolume(a, b, windows),
  freeBytes: volumeFreeBytes,
});

/**
 * Chooses the runs directory for one repository: the default, unless the
 * repository sits on a different volume with more free space, in which case a
 * `.solla-worktrees/vr-<scope>` sibling of the repository is used so run
 * snapshots of a large repository never starve the Solla home's volume.
 */
export function preferredRunsDirectory(
  repositoryRoot: string,
  defaultRunsDirectory: string,
  options: { readonly windows?: boolean; readonly probe?: RunsPlacementProbe } = {},
): string {
  const windows = options.windows ?? isWindows;
  const pathApi = windows ? NodePath.win32 : NodePath.posix;
  const probe = options.probe ?? defaultProbe(windows);
  const derived = repoVolumeRunsDirectory(repositoryRoot, defaultRunsDirectory, windows);
  if (derived === null) return defaultRunsDirectory;
  if (probe.sameVolume(repositoryRoot, defaultRunsDirectory) !== false) {
    return defaultRunsDirectory;
  }
  const derivedFree = probe.freeBytes(pathApi.dirname(derived));
  const defaultFree = probe.freeBytes(defaultRunsDirectory);
  if (derivedFree === null || (defaultFree !== null && derivedFree <= defaultFree)) {
    return defaultRunsDirectory;
  }
  return derived;
}
