#!/usr/bin/env node

// @effect-diagnostics nodeBuiltinImport:off globalDate:off
// This release helper is a Node entry point that has to outlive the Electron
// environment it was launched from while it schedules the guarded installer.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  LOW_DISK_KEEP_RELEASES_TIERS,
  assertValidKeepReleases,
  assertValidKeepReleasesTiers,
  isReleaseCleanupStatus,
  type ReleaseCleanupStatus,
} from "@t3tools/shared/releaseRetentionPolicy";
import { compareParsedStrictSemver, parseStrictSemver } from "@t3tools/shared/semver";

export { LOW_DISK_KEEP_RELEASES_TIERS };

import { assertPublicPin } from "./check-public-safety.ts";
import {
  installWindowsReleaseOverSshIfAvailable,
  runWindowsThenMacRelease,
} from "./windows-ssh-release.ts";

interface ProcessRow {
  readonly pid: number;
  readonly parentPid: number;
  readonly command: string;
}

export interface DesktopReleaseContext {
  readonly appPath: string;
  readonly artifactPath: string;
  readonly backendPid: number;
  readonly desktopPid: number;
  readonly healthUrl: string;
  readonly installerPath: string;
  readonly logPath: string;
}

const PRODUCT_NAME = "Solla Code";
const DEFAULT_MAC_APP_PATH = `/Applications/${PRODUCT_NAME}.app`;
const DEFAULT_DESKTOP_HEALTH_URL = "http://127.0.0.1:3773/";
const BYTES_PER_GIB = 1024 * 1024 * 1024;
export const DEFAULT_MIN_RELEASE_DISK_HEADROOM_BYTES = 5 * BYTES_PER_GIB;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const FULL_COMMIT_SHA_PATTERN = /^[0-9a-f]{40,64}$/;
const INSTALLER_RELATIVE_PATH = "apps/desktop/resources/app-update/install-solla-code-update.sh";
const PINNED_INSTALLER_FILENAME = ".pinned-install-solla-code-update.sh";
const OPTIONAL_WORKTREE_ENV_FILES = [".env", ".env.local"] as const;
const RELEASE_MANIFEST_PATHS = {
  server: "apps/server/package.json",
  desktop: "apps/desktop/package.json",
  web: "apps/web/package.json",
  contracts: "packages/contracts/package.json",
} as const;

function formatGiB(bytes: number): string {
  return `${(bytes / BYTES_PER_GIB).toFixed(2)} GiB`;
}

export function resolveMinDiskHeadroomBytes(configuredBytes: string | undefined): number {
  const value = configuredBytes?.trim();
  if (!value) return DEFAULT_MIN_RELEASE_DISK_HEADROOM_BYTES;
  if (!/^\d+$/.test(value)) {
    throw new Error(`The configured minimum release disk headroom is invalid: ${value}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`The configured minimum release disk headroom is invalid: ${value}`);
  }
  return parsed;
}

export function resolveRequireCleanCheckout(configuredValue: string | undefined): boolean {
  const value = configuredValue?.trim().toLowerCase();
  if (!value || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new Error(`The configured clean-checkout requirement is invalid: ${configuredValue ?? ""}`);
}

export function resolveForbidVersionDowngrade(configuredValue: string | undefined): boolean {
  const value = configuredValue?.trim().toLowerCase();
  if (!value || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new Error(`The configured version-downgrade guard is invalid: ${configuredValue ?? ""}`);
}

export function resolvePinnedDeployCommit(
  configuredCommit: string | undefined,
): string | undefined {
  const value = configuredCommit?.trim();
  if (!value) return undefined;
  if (!COMMIT_SHA_PATTERN.test(value)) {
    throw new Error(
      `The configured pinned deploy commit (T3CODE_DEPLOY_COMMIT) is invalid: ${value} (expected a 7-64 character hexadecimal commit SHA, not a branch or moving ref).`,
    );
  }
  return value.toLowerCase();
}

export function resolveRequiredAncestorCommits(
  configuredCommits: string | undefined,
): ReadonlyArray<string> {
  const raw = configuredCommits?.trim();
  if (!raw) return [];
  const seen = new Set<string>();
  const commits: Array<string> = [];
  for (const token of raw.split(/[\s,]+/)) {
    const value = token.trim();
    if (!value) continue;
    if (!COMMIT_SHA_PATTERN.test(value)) {
      throw new Error(
        `The configured required ancestor commit (T3CODE_REQUIRED_ANCESTOR_COMMITS) is invalid: ${value} (expected a 7-64 character hexadecimal commit SHA).`,
      );
    }
    const normalized = value.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    commits.push(normalized);
  }
  return commits;
}

export function resolvePinnedWorktreeParentDir(
  configuredParent: string | undefined,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone release entry point has no Effect runtime.
  platform: string = process.platform,
  tmpdir: string = NodeOS.tmpdir(),
): string {
  const value = configuredParent?.trim();
  if (value) return NodePath.resolve(value);
  // Keep detached worktree paths short on macOS so Windows NSIS packaging stays
  // well below MAX_PATH (260 chars) while remaining on the main APFS volume.
  return platform === "darwin" ? "/tmp" : tmpdir;
}

/**
 * Resolves the nearest existing ancestor directory for a path that may be
 * auto-created later (such as `T3CODE_DEPLOY_WORKTREE_PARENT`), so read-only
 * `statfs` headroom checks inspect the destination volume without mutating disk.
 */
export function resolveExistingAncestorDir(targetPath: string): string {
  const resolvedTarget = NodePath.resolve(targetPath);
  let current = resolvedTarget;
  while (true) {
    if (NodeFS.existsSync(current)) {
      if (!NodeFS.statSync(current).isDirectory()) {
        throw new Error(
          `Pinned worktree parent ${resolvedTarget} cannot be created because ${current} is not a directory.`,
        );
      }
      return current;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }
}

/**
 * Resolves `T3CODE_DESKTOP_CACHE_DIR` against `repoRoot` when building inside an
 * ephemeral detached worktree so workspace-relative cache paths survive teardown.
 */
export function resolvePinnedDesktopCacheDir(input: {
  readonly repoRoot: string;
  readonly configuredCacheDir: string | undefined;
}): string {
  const configured = input.configuredCacheDir?.trim();
  if (configured) {
    return NodePath.resolve(input.repoRoot, configured);
  }
  return NodePath.join(input.repoRoot, ".solla-cache", "desktop-build");
}

export interface GitRunResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function defaultRunGitSync(repoRoot: string, args: ReadonlyArray<string>): GitRunResult {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export function resolveCommitObjectId(input: {
  readonly repoRoot: string;
  readonly commit: string;
  readonly runGit?: (repoRoot: string, args: ReadonlyArray<string>) => GitRunResult;
}): string {
  const normalized = resolvePinnedDeployCommit(input.commit);
  if (!normalized) {
    throw new Error("A pinned deploy commit SHA is required.");
  }
  const runGit = input.runGit ?? defaultRunGitSync;
  const result = runGit(input.repoRoot, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${normalized}^{commit}`,
  ]);
  const resolved = result.stdout.trim().toLowerCase();
  if (
    result.status !== 0 ||
    !FULL_COMMIT_SHA_PATTERN.test(resolved) ||
    !resolved.startsWith(normalized)
  ) {
    const detail = result.stderr.trim();
    throw new Error(
      `Could not resolve pinned deploy commit ${normalized} in ${input.repoRoot}${detail ? `: ${detail}` : "."}`,
    );
  }
  return resolved;
}

export function assertCommitContainsAncestors(input: {
  readonly repoRoot: string;
  readonly targetCommit: string;
  readonly requiredAncestors: ReadonlyArray<string>;
  readonly runGit?: (repoRoot: string, args: ReadonlyArray<string>) => GitRunResult;
}): void {
  if (input.requiredAncestors.length === 0) return;
  const runGit = input.runGit ?? defaultRunGitSync;
  for (const ancestor of input.requiredAncestors) {
    const resolvedAncestor = resolveCommitObjectId({
      repoRoot: input.repoRoot,
      commit: ancestor,
      runGit,
    });
    const check = runGit(input.repoRoot, [
      "merge-base",
      "--is-ancestor",
      resolvedAncestor,
      input.targetCommit,
    ]);
    if (check.status !== 0) {
      throw new Error(
        `Deploy commit ${input.targetCommit} does not contain required landed commit ${resolvedAncestor}.`,
      );
    }
  }
}

export function assertCommitHasInstaller(input: {
  readonly repoRoot: string;
  readonly commit: string;
  readonly runGit?: (repoRoot: string, args: ReadonlyArray<string>) => GitRunResult;
}): void {
  const runGit = input.runGit ?? defaultRunGitSync;
  const result = runGit(input.repoRoot, [
    "cat-file",
    "-e",
    `${input.commit}:${INSTALLER_RELATIVE_PATH}`,
  ]);
  if (result.status !== 0) {
    throw new Error(
      `The guarded Solla Code installer is missing at ${INSTALLER_RELATIVE_PATH} in pinned commit ${input.commit}.`,
    );
  }
}

export function readReleaseManifestVersionsFromCommit(input: {
  readonly repoRoot: string;
  readonly commit: string;
  readonly runGit?: (repoRoot: string, args: ReadonlyArray<string>) => GitRunResult;
}): {
  readonly serverVersion: string;
  readonly desktopVersion: string;
  readonly webVersion: string;
  readonly contractsVersion: string;
} {
  const runGit = input.runGit ?? defaultRunGitSync;
  const readCommitManifestVersion = (relativePath: string): string => {
    const result = runGit(input.repoRoot, ["show", `${input.commit}:${relativePath}`]);
    if (result.status !== 0) {
      const detail = result.stderr.trim();
      throw new Error(
        `Could not read ${relativePath} from pinned commit ${input.commit}${detail ? `: ${detail}` : "."}`,
      );
    }
    return readPackageVersionFromContent(result.stdout, `${input.commit}:${relativePath}`);
  };
  return {
    serverVersion: readCommitManifestVersion(RELEASE_MANIFEST_PATHS.server),
    desktopVersion: readCommitManifestVersion(RELEASE_MANIFEST_PATHS.desktop),
    webVersion: readCommitManifestVersion(RELEASE_MANIFEST_PATHS.web),
    contractsVersion: readCommitManifestVersion(RELEASE_MANIFEST_PATHS.contracts),
  };
}

export function stagePinnedInstallerScript(input: {
  readonly buildRoot: string;
  readonly repoRoot: string;
}): string {
  const sourcePath = NodePath.join(input.buildRoot, INSTALLER_RELATIVE_PATH);
  if (!NodeFS.existsSync(sourcePath)) {
    throw new Error(`The guarded Solla Code installer is missing at ${sourcePath}.`);
  }
  const releaseDir = NodePath.join(input.repoRoot, "release");
  NodeFS.mkdirSync(releaseDir, { recursive: true });
  const destinationPath = NodePath.join(releaseDir, PINNED_INSTALLER_FILENAME);
  // Write to a sibling temp file and rename atomically so an already-running
  // detached installer process never sees a truncated script.
  const tempPath = `${destinationPath}.${String(process.pid)}.tmp`;
  try {
    NodeFS.writeFileSync(tempPath, NodeFS.readFileSync(sourcePath));
    NodeFS.chmodSync(tempPath, 0o755);
    NodeFS.renameSync(tempPath, destinationPath);
  } catch (error) {
    NodeFS.rmSync(tempPath, { force: true });
    throw error;
  }
  return destinationPath;
}

export interface PreparedPinnedWorktree {
  readonly worktreeDir: string;
  readonly containerDir: string;
  readonly cleanup: () => void;
}

export async function preparePinnedReleaseWorktree(input: {
  readonly repoRoot: string;
  readonly commit: string;
  readonly worktreeParentDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly requireCleanCheckout: boolean;
  readonly installDependencies?: (options: {
    readonly worktreeDir: string;
    readonly repoRoot: string;
    readonly env: NodeJS.ProcessEnv;
  }) => Promise<void>;
  readonly logStdout?: (message: string) => void;
}): Promise<PreparedPinnedWorktree> {
  const logStdout = input.logStdout ?? ((message: string) => process.stdout.write(message));
  NodeFS.mkdirSync(input.worktreeParentDir, { recursive: true });
  const containerDir = NodeFS.mkdtempSync(NodePath.join(input.worktreeParentDir, "solla-rel-"));
  const worktreeDir = NodePath.join(containerDir, "w");
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      defaultRunGitSync(input.repoRoot, ["worktree", "remove", "--force", worktreeDir]);
    } catch {
      // Fall back to direct directory removal + prune below.
    }
    try {
      NodeFS.rmSync(containerDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of temporary container directory.
    }
    try {
      defaultRunGitSync(input.repoRoot, ["worktree", "prune"]);
    } catch {
      // Ignore prune failures during teardown.
    }
  };

  try {
    const addResult = defaultRunGitSync(input.repoRoot, [
      "worktree",
      "add",
      "--detach",
      worktreeDir,
      input.commit,
    ]);
    if (addResult.status !== 0) {
      throw new Error(
        `Failed to create detached release worktree for commit ${input.commit} at ${worktreeDir}: ${addResult.stderr.trim() || `git exited with code ${String(addResult.status)}`}`,
      );
    }

    const headResult = defaultRunGitSync(worktreeDir, ["rev-parse", "HEAD"]);
    const actualHead = headResult.stdout.trim().toLowerCase();
    if (headResult.status !== 0 || actualHead !== input.commit.toLowerCase()) {
      throw new Error(
        `Detached release worktree HEAD mismatch: expected ${input.commit}, got ${actualHead || "unknown"}.`,
      );
    }

    for (const relativeEnvFile of OPTIONAL_WORKTREE_ENV_FILES) {
      const sourceEnv = NodePath.join(input.repoRoot, relativeEnvFile);
      const targetEnv = NodePath.join(worktreeDir, relativeEnvFile);
      if (!NodeFS.existsSync(sourceEnv) || NodeFS.existsSync(targetEnv)) continue;
      // Only link ignored env files so the detached worktree stays strictly clean.
      const ignoreCheck = defaultRunGitSync(worktreeDir, ["check-ignore", "-q", relativeEnvFile]);
      if (ignoreCheck.status === 0) {
        NodeFS.symlinkSync(sourceEnv, targetEnv);
      }
    }

    if (input.requireCleanCheckout) {
      assertCleanReleaseCheckout({ repoRoot: worktreeDir });
    }

    logStdout(
      `Prepared clean detached release worktree at ${worktreeDir} for pinned commit ${input.commit.slice(0, 12)} (workspace checkout untouched).\n`,
    );

    const installDependencies =
      input.installDependencies ??
      (async ({
        worktreeDir: targetWorktreeDir,
        repoRoot: primaryRepoRoot,
        env,
      }: {
        readonly worktreeDir: string;
        readonly repoRoot: string;
        readonly env: NodeJS.ProcessEnv;
      }) => {
        const localVpBin = NodePath.join(primaryRepoRoot, "node_modules", "vite-plus", "bin", "vp");
        const useLocalVp = NodeFS.existsSync(localVpBin);
        logStdout(
          `Installing frozen workspace dependencies in pinned release worktree ${targetWorktreeDir}...\n`,
        );
        await runCommand(
          useLocalVp ? process.execPath : "vp",
          useLocalVp
            ? [localVpBin, "install", "--frozen-lockfile", "--prefer-offline"]
            : ["install", "--frozen-lockfile", "--prefer-offline"],
          { cwd: targetWorktreeDir, env, stdio: "inherit" },
        );
      });

    await installDependencies({
      worktreeDir,
      repoRoot: input.repoRoot,
      env: input.env,
    });

    if (input.requireCleanCheckout) {
      assertCleanReleaseCheckout({ repoRoot: worktreeDir });
    }

    return { worktreeDir, containerDir, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function assertCleanReleaseCheckout(input: {
  readonly repoRoot: string;
  readonly readPorcelainStatus?: (repoRoot: string) => string;
}): void {
  const readPorcelainStatus =
    input.readPorcelainStatus ??
    ((repoRoot: string) =>
      NodeChildProcess.execFileSync("git", ["status", "--porcelain"], {
        cwd: repoRoot,
        encoding: "utf8",
      }));
  const output = readPorcelainStatus(input.repoRoot);
  const dirtyLines = output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  if (dirtyLines.length > 0) {
    const preview = dirtyLines.slice(0, 10).join("\n");
    const suffix = dirtyLines.length > 10 ? `\n...and ${String(dirtyLines.length - 10)} more` : "";
    throw new Error(
      `Refusing to build a release from a dirty working tree at ${input.repoRoot} (${String(dirtyLines.length)} uncommitted change(s)):\n${preview}${suffix}`,
    );
  }
}

export function assertMatchingPackageVersions(input: {
  readonly serverVersion: string;
  readonly desktopVersion: string;
  readonly webVersion: string;
  readonly contractsVersion: string;
}): void {
  const manifests: ReadonlyArray<readonly [string, string]> = [
    ["apps/server/package.json", input.serverVersion.trim()],
    ["apps/desktop/package.json", input.desktopVersion.trim()],
    ["apps/web/package.json", input.webVersion.trim()],
    ["packages/contracts/package.json", input.contractsVersion.trim()],
  ];
  const emptyManifest = manifests.find(([, version]) => version.length === 0);
  if (emptyManifest) {
    throw new Error(`Release package version is empty in ${emptyManifest[0]}.`);
  }
  const [, expected] = manifests[0]!;
  if (manifests.some(([, version]) => version !== expected)) {
    const summary = manifests.map(([file, version]) => `${file} is ${version}`).join(", ");
    throw new Error(`Release package version mismatch: ${summary}.`);
  }
}

/**
 * Guards the local macOS app bundle (`/Applications/Solla Code.app` or
 * `T3CODE_DESKTOP_APP_PATH`) against silent semver downgrades when
 * `T3CODE_FORBID_VERSION_DOWNGRADE=1` is enabled. Same-version reinstalls are
 * allowed. Remote Windows SSH peers are not checked by this guard.
 */
export function assertNotDowngradingInstalledApp(input: {
  readonly appPath: string;
  readonly checkoutVersion: string;
  readonly readInstalledVersion?: (appPath: string) => string | undefined;
}): void {
  const checkoutVersion = input.checkoutVersion.trim();
  const parsedCheckout = parseStrictSemver(checkoutVersion);
  if (!parsedCheckout) {
    throw new Error(
      `Invalid checkout version in package.json (${JSON.stringify(checkoutVersion)}) while T3CODE_FORBID_VERSION_DOWNGRADE=1 is enabled.`,
    );
  }

  const infoPlistPath = NodePath.join(input.appPath, "Contents", "Info.plist");
  const readInstalledVersion =
    input.readInstalledVersion ??
    ((appPath: string) => {
      try {
        const raw = NodeChildProcess.execFileSync(
          "/usr/libexec/PlistBuddy",
          [
            "-c",
            "Print :CFBundleShortVersionString",
            NodePath.join(appPath, "Contents", "Info.plist"),
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        ).trim();
        return raw.length > 0 ? raw : undefined;
      } catch {
        return undefined;
      }
    });

  const installedVersion = readInstalledVersion(input.appPath)?.trim();
  if (!installedVersion) {
    throw new Error(
      `Could not determine installed Solla Code version from ${infoPlistPath} while T3CODE_FORBID_VERSION_DOWNGRADE=1 is enabled.`,
    );
  }
  const parsedInstalled = parseStrictSemver(installedVersion);
  if (!parsedInstalled) {
    throw new Error(
      `Invalid installed Solla Code version in ${infoPlistPath} (${JSON.stringify(installedVersion)}) while T3CODE_FORBID_VERSION_DOWNGRADE=1 is enabled.`,
    );
  }
  if (compareParsedStrictSemver(parsedCheckout, parsedInstalled) < 0) {
    throw new Error(
      `Refusing to downgrade installed Solla Code at ${input.appPath} from ${installedVersion} to ${checkoutVersion} (T3CODE_FORBID_VERSION_DOWNGRADE=1).`,
    );
  }
}

export function assertExpectedReleaseVersion(input: {
  readonly actualVersion: string;
  readonly expectedVersion: string | undefined;
}): void {
  const rawExpected = input.expectedVersion?.trim();
  if (!rawExpected) return;
  const expected = rawExpected.replace(/^v/i, "");
  if (!expected) {
    throw new Error(
      `Invalid expected release version (T3CODE_EXPECTED_RELEASE_VERSION): ${rawExpected}`,
    );
  }
  const actual = input.actualVersion.trim().replace(/^v/i, "");
  if (actual !== expected) {
    throw new Error(
      `Release version mismatch: checkout version is ${actual}, expected ${expected} (T3CODE_EXPECTED_RELEASE_VERSION).`,
    );
  }
}

export function resolveStorageSettingsPath(
  configuredHome: string | undefined,
  homeDir = NodeOS.homedir(),
): string {
  const baseDir = configuredHome?.trim() || NodePath.join(homeDir, ".solla-code");
  return NodePath.join(baseDir, "userdata", "settings.json");
}

export type ReclaimSpaceStatus =
  | ReleaseCleanupStatus
  | "missing_release_root"
  | "missing_maintenance_script"
  | "unknown";

export interface ReclaimSpaceResult {
  readonly reclaimedBytes: number;
  readonly removedCount?: number;
  readonly status?: ReclaimSpaceStatus;
  readonly canTightenRetention?: boolean;
  readonly nextTighterKeepReleases?: number | null;
}

export class ReleaseReclaimError extends Error {
  readonly reclaimedBytes: number;
  readonly removedCount: number;
  override readonly cause: unknown;

  constructor(input: {
    readonly cause: unknown;
    readonly reclaimedBytes: number;
    readonly removedCount: number;
  }) {
    const baseMessage = input.cause instanceof Error ? input.cause.message : String(input.cause);
    super(baseMessage, { cause: input.cause });
    this.name = "ReleaseReclaimError";
    this.reclaimedBytes = input.reclaimedBytes;
    this.removedCount = input.removedCount;
    this.cause = input.cause;
  }
}

export class InsufficientDiskHeadroomError extends Error {
  readonly path: string;
  readonly label?: string;
  readonly availableBytes: number;
  readonly minBytes: number;
  readonly recoverySummary?: string;

  constructor(input: {
    readonly path: string;
    readonly label?: string;
    readonly availableBytes: number;
    readonly minBytes: number;
    readonly recoverySummary?: string;
  }) {
    const location = input.label ? `${input.label} (${input.path})` : input.path;
    const recoverySuffix = input.recoverySummary ? ` ${input.recoverySummary}` : "";
    super(
      `Insufficient free disk space at ${location}: ${formatGiB(input.availableBytes)} available, at least ${formatGiB(input.minBytes)} required for desktop staging and packaging.${recoverySuffix} Free disk space before retrying (or override with T3CODE_MIN_RELEASE_DISK_BYTES).`,
    );
    this.name = "InsufficientDiskHeadroomError";
    this.path = input.path;
    if (input.label !== undefined) {
      this.label = input.label;
    }
    this.availableBytes = input.availableBytes;
    this.minBytes = input.minBytes;
    if (input.recoverySummary !== undefined) {
      this.recoverySummary = input.recoverySummary;
    }
  }
}

export interface DiskHeadroomTarget {
  readonly label: string;
  readonly path: string;
}

export async function assertSufficientDiskHeadroom(input: {
  readonly path: string;
  readonly label?: string;
  readonly minBytes: number;
  readonly readAvailableBytes?: (targetPath: string) => Promise<number>;
}): Promise<{ readonly availableBytes: number; readonly minBytes: number }> {
  if (!Number.isFinite(input.minBytes) || input.minBytes < 0) {
    throw new Error(
      `Invalid minimum release disk headroom (${String(input.minBytes)}): must be a non-negative finite number.`,
    );
  }
  const readAvailableBytes =
    input.readAvailableBytes ??
    (async (targetPath: string) => {
      const stats = await NodeFS.promises.statfs(targetPath);
      return stats.bavail * stats.bsize;
    });
  const availableBytes = await readAvailableBytes(input.path);
  if (!Number.isFinite(availableBytes) || availableBytes < 0) {
    throw new Error(
      `Unable to determine available disk space at ${input.path}: received invalid reading ${String(availableBytes)}.`,
    );
  }
  if (input.minBytes > 0 && availableBytes < input.minBytes) {
    throw new InsufficientDiskHeadroomError({
      path: input.path,
      ...(input.label ? { label: input.label } : {}),
      availableBytes,
      minBytes: input.minBytes,
    });
  }
  return { availableBytes, minBytes: input.minBytes };
}

const TERMINAL_ZERO_RECLAIM_STATUSES: ReadonlySet<ReclaimSpaceStatus> = new Set([
  "disabled",
  "unverified_root",
  "invalid_artifact",
  "missing_release_root",
  "missing_maintenance_script",
]);

function normalizeReclaimSpaceResult(value: ReclaimSpaceResult): {
  readonly reclaimedBytes: number;
  readonly status?: ReclaimSpaceStatus;
  readonly canTightenRetention?: boolean;
  readonly nextTighterKeepReleases?: number | null;
} {
  const nextTighter =
    value.nextTighterKeepReleases === null
      ? null
      : typeof value.nextTighterKeepReleases === "number" &&
          Number.isSafeInteger(value.nextTighterKeepReleases) &&
          value.nextTighterKeepReleases >= 1
        ? value.nextTighterKeepReleases
        : undefined;
  return {
    reclaimedBytes:
      Number.isFinite(value.reclaimedBytes) && value.reclaimedBytes > 0 ? value.reclaimedBytes : 0,
    ...(value.status !== undefined ? { status: value.status } : {}),
    ...(value.canTightenRetention !== undefined
      ? { canTightenRetention: value.canTightenRetention }
      : {}),
    ...(nextTighter !== undefined ? { nextTighterKeepReleases: nextTighter } : {}),
  };
}

function formatRetentionRecoverySummary(input: {
  readonly configuredTiers?: ReadonlyArray<number>;
  readonly attemptedTiers: ReadonlyArray<number | undefined>;
  readonly reclaimedBytes: number;
  readonly status?: ReclaimSpaceStatus;
  readonly hadError: boolean;
}): string {
  const parts: Array<string> = [];
  if (input.configuredTiers && input.configuredTiers.length > 0) {
    parts.push(`tiers [${input.configuredTiers.map(String).join(", ")}]`);
    const numericAttempted = input.attemptedTiers.filter(
      (tier): tier is number => tier !== undefined,
    );
    if (numericAttempted.length > 0) {
      parts.push(`attempted [${numericAttempted.map(String).join(", ")}]`);
    }
  }
  parts.push(`reclaimed ${formatGiB(input.reclaimedBytes)}`);
  if (input.hadError) {
    parts.push("cleanup error");
  } else if (input.status !== undefined) {
    parts.push(`status: ${input.status}`);
  }
  return `Automatic release retention (${parts.join("; ")}) did not free enough space.`;
}

export async function assertSufficientReleaseDiskHeadroom(input: {
  readonly targets: ReadonlyArray<DiskHeadroomTarget>;
  readonly minBytes: number;
  readonly readAvailableBytes?: (targetPath: string) => Promise<number>;
  readonly reclaimSpace?: (keepReleases?: number) => Promise<ReclaimSpaceResult>;
  readonly reclaimKeepReleasesTiers?: ReadonlyArray<number>;
  readonly onReclaimError?: (error: unknown) => void;
}): Promise<{ readonly reclaimedBytes: number }> {
  if (input.reclaimKeepReleasesTiers !== undefined) {
    assertValidKeepReleasesTiers(input.reclaimKeepReleasesTiers);
  }
  const checkAll = async () => {
    const seenPaths = new Set<string>();
    for (const target of input.targets) {
      const resolved = NodePath.resolve(target.path);
      if (seenPaths.has(resolved)) continue;
      seenPaths.add(resolved);
      await assertSufficientDiskHeadroom({
        path: resolved,
        label: target.label,
        minBytes: input.minBytes,
        ...(input.readAvailableBytes ? { readAvailableBytes: input.readAvailableBytes } : {}),
      });
    }
  };

  try {
    await checkAll();
    return { reclaimedBytes: 0 };
  } catch (initialError) {
    // Only trigger destructive retention cleanup for genuine low-disk errors, never for statfs/NaN errors.
    if (
      !(initialError instanceof InsufficientDiskHeadroomError) ||
      !input.reclaimSpace ||
      !Number.isFinite(input.minBytes) ||
      input.minBytes <= 0
    ) {
      throw initialError;
    }
    const tiers: ReadonlyArray<number | undefined> =
      input.reclaimKeepReleasesTiers !== undefined ? input.reclaimKeepReleasesTiers : [undefined];
    if (tiers.length === 0) {
      throw initialError;
    }
    let totalReclaimedBytes = 0;
    let lastError: InsufficientDiskHeadroomError = initialError;
    let summaryStatus: ReclaimSpaceStatus | undefined;
    let hadReclaimError = false;
    let nextTighterFloor: number | null | undefined;
    const attemptedTiers: Array<number | undefined> = [];

    for (let index = 0; index < tiers.length; index += 1) {
      const keepReleases = tiers[index];
      // Skip guaranteed-empty intermediate tiers when an earlier pass reported the highest
      // keepReleases threshold that still has age-eligible artifacts.
      if (
        keepReleases !== undefined &&
        nextTighterFloor !== undefined &&
        (nextTighterFloor === null || keepReleases > nextTighterFloor)
      ) {
        continue;
      }

      attemptedTiers.push(keepReleases);
      let reclaimFailed = false;
      let tierReclaimedBytes = 0;
      let tierStatus: ReclaimSpaceStatus | undefined;
      let tierCanTighten: boolean | undefined;
      let tierNextTighter: number | null | undefined;

      try {
        const normalized = normalizeReclaimSpaceResult(await input.reclaimSpace(keepReleases));
        tierReclaimedBytes = normalized.reclaimedBytes;
        totalReclaimedBytes += tierReclaimedBytes;
        tierStatus = normalized.status;
        summaryStatus = tierStatus;
        tierCanTighten = normalized.canTightenRetention;
        tierNextTighter = normalized.nextTighterKeepReleases;
      } catch (reclaimError) {
        reclaimFailed = true;
        hadReclaimError = true;
        summaryStatus = undefined;
        if (
          reclaimError instanceof ReleaseReclaimError &&
          Number.isFinite(reclaimError.reclaimedBytes) &&
          reclaimError.reclaimedBytes > 0
        ) {
          tierReclaimedBytes = reclaimError.reclaimedBytes;
          totalReclaimedBytes += tierReclaimedBytes;
        }
        // Surface cleanup diagnostics, then unconditionally re-probe headroom in case partial
        // deletions already freed enough space before the error/timeout occurred.
        const onReclaimError =
          input.onReclaimError ??
          ((error: unknown) => {
            process.stderr.write(
              `Pre-build release cleanup failed before completing: ${error instanceof Error ? error.message : String(error)}\n`,
            );
          });
        onReclaimError(reclaimError);
      }

      if (tierNextTighter !== undefined) {
        nextTighterFloor = tierNextTighter;
      }

      if (
        !reclaimFailed &&
        tierReclaimedBytes === 0 &&
        tierStatus !== undefined &&
        (tierStatus === "no_eligible_artifacts" || TERMINAL_ZERO_RECLAIM_STATUSES.has(tierStatus))
      ) {
        if (
          TERMINAL_ZERO_RECLAIM_STATUSES.has(tierStatus) ||
          tierCanTighten === false ||
          tierNextTighter === null
        ) {
          break;
        }
        if (index + 1 < tiers.length) {
          // 0 bytes were confirmed deleted on this tier; skip redundant statfs sweep and escalate.
          continue;
        }
        break;
      }

      try {
        await checkAll();
        return { reclaimedBytes: totalReclaimedBytes };
      } catch (nextError) {
        if (!(nextError instanceof InsufficientDiskHeadroomError)) {
          throw nextError;
        }
        lastError = nextError;
        if (
          reclaimFailed ||
          tierStatus === "unknown" ||
          (tierStatus !== undefined && TERMINAL_ZERO_RECLAIM_STATUSES.has(tierStatus)) ||
          tierCanTighten === false ||
          tierNextTighter === null
        ) {
          break;
        }
      }
    }

    throw new InsufficientDiskHeadroomError({
      path: lastError.path,
      ...(lastError.label !== undefined ? { label: lastError.label } : {}),
      availableBytes: lastError.availableBytes,
      minBytes: lastError.minBytes,
      recoverySummary: formatRetentionRecoverySummary({
        ...(input.reclaimKeepReleasesTiers !== undefined
          ? { configuredTiers: input.reclaimKeepReleasesTiers }
          : {}),
        attemptedTiers,
        reclaimedBytes: totalReclaimedBytes,
        ...(summaryStatus !== undefined ? { status: summaryStatus } : {}),
        hadError: hadReclaimError,
      }),
    });
  }
}

export function parseStorageMaintenanceOutput(stdout: string): {
  readonly removedCount: number;
  readonly reclaimedBytes: number;
  readonly status?: ReleaseCleanupStatus;
  readonly canTightenRetention?: boolean;
  readonly nextTighterKeepReleases?: number | null;
} {
  const lines = stdout
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("{"));
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[index]!);
    } catch {
      continue;
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("event" in parsed) ||
      parsed.event !== "release storage cleanup" ||
      !("removed" in parsed) ||
      !Array.isArray(parsed.removed)
    ) {
      continue;
    }
    let reclaimedBytes = 0;
    for (const item of parsed.removed) {
      if (
        typeof item === "object" &&
        item !== null &&
        "bytes" in item &&
        typeof item.bytes === "number" &&
        Number.isFinite(item.bytes) &&
        item.bytes > 0
      ) {
        reclaimedBytes += item.bytes;
      }
    }
    const status =
      "status" in parsed && isReleaseCleanupStatus(parsed.status) ? parsed.status : undefined;
    const canTightenRetention =
      "canTightenRetention" in parsed && typeof parsed.canTightenRetention === "boolean"
        ? parsed.canTightenRetention
        : undefined;
    const rawNextTighter =
      "nextTighterKeepReleases" in parsed ? parsed.nextTighterKeepReleases : undefined;
    const nextTighterKeepReleases =
      rawNextTighter === null
        ? null
        : typeof rawNextTighter === "number" &&
            Number.isSafeInteger(rawNextTighter) &&
            rawNextTighter >= 1
          ? rawNextTighter
          : undefined;
    return {
      removedCount: parsed.removed.length,
      reclaimedBytes,
      ...(status !== undefined ? { status } : {}),
      ...(canTightenRetention !== undefined ? { canTightenRetention } : {}),
      ...(nextTighterKeepReleases !== undefined ? { nextTighterKeepReleases } : {}),
    };
  }
  return { removedCount: 0, reclaimedBytes: 0 };
}

function formatZeroReclaimDetail(
  keepReleases: number | undefined,
  status: ReclaimSpaceStatus,
): string {
  return keepReleases !== undefined
    ? `(keep ${String(keepReleases)}, status: ${status})`
    : `(status: ${status})`;
}

export async function reclaimReleaseArtifacts(input: {
  readonly repoRoot: string;
  readonly artifactPath: string;
  readonly settingsPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly keepReleases?: number;
  readonly execMaintenance?: (
    maintenanceScriptPath: string,
    args: ReadonlyArray<string>,
  ) => Promise<{ readonly stdout: string; readonly stderr: string; readonly error?: unknown }>;
  readonly logStdout?: (message: string) => void;
  readonly logStderr?: (message: string) => void;
}): Promise<ReclaimSpaceResult> {
  if (input.keepReleases !== undefined) {
    assertValidKeepReleases(input.keepReleases);
  }
  const logStdout = input.logStdout ?? ((message: string) => process.stdout.write(message));
  const logStderr = input.logStderr ?? ((message: string) => process.stderr.write(message));
  const releaseRoot = NodePath.join(input.repoRoot, "release");
  const maintenanceScriptPath = NodePath.join(
    input.repoRoot,
    "apps",
    "desktop",
    "src",
    "storage-maintenance.ts",
  );
  if (!NodeFS.existsSync(releaseRoot)) {
    logStdout(
      `Pre-build release retention reclaimed 0 bytes ${formatZeroReclaimDetail(input.keepReleases, "missing_release_root")}.\n`,
    );
    return {
      removedCount: 0,
      reclaimedBytes: 0,
      status: "missing_release_root",
      canTightenRetention: false,
      nextTighterKeepReleases: null,
    };
  }
  if (!NodeFS.existsSync(maintenanceScriptPath)) {
    logStderr(
      `Pre-build release retention skipped: missing maintenance script at ${maintenanceScriptPath}.\n`,
    );
    return {
      removedCount: 0,
      reclaimedBytes: 0,
      status: "missing_maintenance_script",
      canTightenRetention: false,
      nextTighterKeepReleases: null,
    };
  }
  const args = [
    "--release-root",
    releaseRoot,
    "--artifact",
    input.artifactPath,
    "--settings",
    input.settingsPath,
    ...(input.keepReleases !== undefined ? ["--keep-releases", String(input.keepReleases)] : []),
  ];
  const execMaintenance =
    input.execMaintenance ??
    ((scriptPath: string, scriptArgs: ReadonlyArray<string>) =>
      new Promise<{ readonly stdout: string; readonly stderr: string; readonly error?: unknown }>(
        (resolve) => {
          NodeChildProcess.execFile(
            process.execPath,
            [scriptPath, ...scriptArgs],
            { cwd: input.repoRoot, env: input.env, encoding: "utf8", timeout: 120_000 },
            (error, stdout, stderr) => {
              resolve({ stdout, stderr, ...(error ? { error } : {}) });
            },
          );
        },
      ));
  const { stdout, stderr, error } = await execMaintenance(maintenanceScriptPath, args);
  const trimmedStderr = stderr.trim();
  if (trimmedStderr.length > 0) {
    logStderr(`${trimmedStderr}\n`);
  }
  const parsed = parseStorageMaintenanceOutput(stdout);
  const keepSuffix =
    input.keepReleases !== undefined ? ` (keep ${String(input.keepReleases)})` : "";
  const resolvedStatus: ReclaimSpaceStatus =
    parsed.status ?? (parsed.reclaimedBytes > 0 ? "cleaned" : "unknown");
  if (parsed.reclaimedBytes > 0) {
    logStdout(
      `Reclaimed ${formatGiB(parsed.reclaimedBytes)} from ${String(parsed.removedCount)} stale release artifact(s) before building${keepSuffix}.\n`,
    );
  } else if (!error) {
    logStdout(
      `Pre-build release retention reclaimed 0 bytes ${formatZeroReclaimDetail(input.keepReleases, resolvedStatus)}.\n`,
    );
  }
  if (error) {
    if (parsed.reclaimedBytes > 0) {
      throw new ReleaseReclaimError({
        cause: error,
        reclaimedBytes: parsed.reclaimedBytes,
        removedCount: parsed.removedCount,
      });
    }
    throw error;
  }
  return {
    removedCount: parsed.removedCount,
    reclaimedBytes: parsed.reclaimedBytes,
    status: resolvedStatus,
    ...(parsed.canTightenRetention !== undefined
      ? { canTightenRetention: parsed.canTightenRetention }
      : {}),
    ...(parsed.nextTighterKeepReleases !== undefined
      ? { nextTighterKeepReleases: parsed.nextTighterKeepReleases }
      : {}),
  };
}

function commandRunsExecutable(command: string, executablePath: string): boolean {
  return command === executablePath || command.startsWith(`${executablePath} `);
}

export function resolveDesktopAppPath(configuredPath: string | undefined): string {
  const value = configuredPath?.trim() || DEFAULT_MAC_APP_PATH;
  if (!NodePath.isAbsolute(value)) {
    throw new Error(`The configured Solla Code application path is not absolute: ${value}`);
  }
  return value;
}

export function resolveDesktopHealthUrl(configuredUrl: string | undefined): string {
  const value = configuredUrl?.trim() || DEFAULT_DESKTOP_HEALTH_URL;
  if (!URL.canParse(value)) {
    throw new Error(`The configured Solla Code health URL is invalid: ${value}`);
  }
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`The configured Solla Code health URL must use HTTP or HTTPS: ${value}`);
  }
  return url.toString();
}

export function resolveConfiguredDesktopPid(configuredPid: string | undefined): number | undefined {
  const value = configuredPid?.trim();
  if (!value) return undefined;
  const pid = Number(value);
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw new Error(`The configured Solla Code desktop PID is invalid: ${value}`);
  }
  return pid;
}

export type LocalMacReleaseFormat = "app" | "zip";

export function resolveLocalMacReleaseFormat(
  configuredFormat: string | undefined,
): LocalMacReleaseFormat {
  const value = configuredFormat?.trim().toLowerCase();
  if (!value || value === "app" || value === "dir") return "app";
  if (value === "zip") return "zip";
  throw new Error(
    `The configured local macOS release format is invalid: ${configuredFormat ?? ""} (expected "app" or "zip").`,
  );
}

export function resolveMacBuildArch(architecture: string): "arm64" | "x64" {
  if (architecture === "arm64" || architecture === "x64") return architecture;
  throw new Error(`Local macOS release installs do not support architecture "${architecture}".`);
}

export function resolveReleaseArtifactPath(input: {
  readonly repoRoot: string;
  readonly version: string;
  readonly architecture: "arm64" | "x64";
  readonly format?: LocalMacReleaseFormat;
}): string {
  // Each platform builds into its own folder, so a Mac and a Windows build can
  // run at once without electron-builder's files colliding, and release
  // retention keeps the newest few of each.
  const extension = input.format === "app" ? "app" : "zip";
  return NodePath.join(
    input.repoRoot,
    "release",
    "mac",
    `Solla-Code-${input.version}-${input.architecture}.${extension}`,
  );
}

export function buildMacArtifactArgs(input: {
  readonly artifactBuildScript: string;
  readonly architecture: "arm64" | "x64";
  readonly format: LocalMacReleaseFormat;
  readonly outputDirectory: string;
  readonly skipBuild: boolean;
}): ReadonlyArray<string> {
  return [
    input.artifactBuildScript,
    "--platform",
    "mac",
    "--target",
    input.format === "app" ? "dir" : "zip",
    "--arch",
    input.architecture,
    "--output-dir",
    input.outputDirectory,
    // The Windows package already built the shared server, web, and
    // desktop output from this exact working tree. Reuse it for the Mac
    // package instead of compiling the same platform-neutral inputs twice.
    ...(input.skipBuild ? ["--skip-build"] : []),
  ];
}

const LOCAL_MAC_APP_PATTERN = /^Solla-Code-[^/\\]+-(arm64|x64)\.app$/;

/**
 * Removes older local direct-install `.app` bundles for `architecture` in
 * `outputDirectory` before creating the next one so local installs never
 * accumulate multi-hundred-megabyte app directories.
 */
export function pruneStaleLocalMacAppBundles(input: {
  readonly outputDirectory: string;
  readonly architecture: "arm64" | "x64";
  readonly preservePath?: string;
}): ReadonlyArray<string> {
  if (!NodeFS.existsSync(input.outputDirectory)) return [];
  const preserveResolved =
    input.preservePath !== undefined ? NodePath.resolve(input.preservePath) : undefined;
  const removed: Array<string> = [];
  for (const entry of NodeFS.readdirSync(input.outputDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const match = LOCAL_MAC_APP_PATTERN.exec(entry.name);
    if (!match || match[1] !== input.architecture) continue;
    const entryPath = NodePath.resolve(input.outputDirectory, entry.name);
    if (preserveResolved !== undefined && entryPath === preserveResolved) continue;
    NodeFS.rmSync(entryPath, { recursive: true, force: true });
    removed.push(entryPath);
  }
  return removed;
}

export function parseProcessTable(output: string): ReadonlyArray<ProcessRow> {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    const command = match[3]?.trim() ?? "";
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(parentPid) || command.length === 0) {
      continue;
    }
    rows.push({ pid, parentPid, command });
  }
  return rows;
}

export function resolveDesktopBackendPid(input: {
  readonly processes: ReadonlyArray<ProcessRow>;
  readonly desktopPid: number;
  readonly appPath: string;
}): number {
  const expectedExecutable = NodePath.join(input.appPath, "Contents", "MacOS", PRODUCT_NAME);
  const matches = input.processes.filter(
    (process) =>
      process.parentPid === input.desktopPid &&
      commandRunsExecutable(process.command, expectedExecutable) &&
      process.command.includes("apps/server/dist/bin.mjs"),
  );
  if (matches.length !== 1) {
    throw new Error(
      `Expected one Solla Code desktop backend owned by PID ${String(input.desktopPid)}, found ${String(matches.length)}.`,
    );
  }
  return matches[0]!.pid;
}

export function resolveDesktopRuntimePids(input: {
  readonly processes: ReadonlyArray<ProcessRow>;
  readonly appPath: string;
  readonly configuredDesktopPid?: number;
}): { readonly desktopPid: number; readonly backendPid: number } {
  if (input.configuredDesktopPid !== undefined) {
    return {
      desktopPid: input.configuredDesktopPid,
      backendPid: resolveDesktopBackendPid({
        processes: input.processes,
        desktopPid: input.configuredDesktopPid,
        appPath: input.appPath,
      }),
    };
  }

  const expectedExecutable = NodePath.join(input.appPath, "Contents", "MacOS", PRODUCT_NAME);
  const processesByPid = new Map(input.processes.map((process) => [process.pid, process]));
  const matches = input.processes.flatMap((backend) => {
    if (
      !commandRunsExecutable(backend.command, expectedExecutable) ||
      !backend.command.includes("apps/server/dist/bin.mjs")
    ) {
      return [];
    }
    const desktop = processesByPid.get(backend.parentPid);
    if (!desktop || !commandRunsExecutable(desktop.command, expectedExecutable)) return [];
    return [{ desktopPid: desktop.pid, backendPid: backend.pid }];
  });
  if (matches.length !== 1) {
    throw new Error(
      `Expected one running ${input.appPath} desktop/backend pair, found ${String(matches.length)}.`,
    );
  }
  return matches[0]!;
}

export function buildInstallerArgs(context: DesktopReleaseContext): ReadonlyArray<string> {
  return [
    context.installerPath,
    "--mode",
    "install",
    "--artifact",
    context.artifactPath,
    "--target",
    context.appPath,
    "--wait-pid",
    String(context.desktopPid),
    "--wait-backend-pid",
    String(context.backendPid),
    "--health-url",
    context.healthUrl,
    "--log-path",
    context.logPath,
  ];
}

function runCommand(
  command: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnOptions,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, options);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          `${command} exited ${code === null ? `from signal ${signal ?? "unknown"}` : `with code ${String(code)}`}.`,
        ),
      );
    });
  });
}

function spawnDetached(command: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) {
  return new Promise<void>((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      detached: true,
      env,
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function readPackageVersionFromContent(content: string, sourceLabel: string): string {
  const parsed: unknown = JSON.parse(content);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("version" in parsed) ||
    typeof parsed.version !== "string"
  ) {
    throw new Error(`Could not read the release version from ${sourceLabel}.`);
  }
  const version = parsed.version.trim();
  if (version.length === 0) {
    throw new Error(`Could not read the release version from ${sourceLabel}.`);
  }
  return version;
}

function readPackageVersion(packagePath: string): string {
  return readPackageVersionFromContent(NodeFS.readFileSync(packagePath, "utf8"), packagePath);
}

const RESTART_IMPACT_MAX_BYTES = 256 * 1024;
/** The server rewrites the list every 5 minutes; an older one is from a server that stopped. */
const RESTART_IMPACT_MAX_AGE_MS = 10 * 60_000;

const restartImpactText = (value: unknown, max: number) => {
  const text = (typeof value === "string" ? value : "").replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/** Only the server's boolean `true` on a process row marks it possibly orphaned. */
const isLeftoverRestartImpactEntry = (entry: Record<string, unknown>) =>
  entry.kind === "process" && entry.leftover === true;

/**
 * Formats the restart-impact file the running server keeps in its state
 * directory: the Vibe background tasks and detached worker processes this
 * restart ends. Leftover processes, whose chat has moved on, are listed as
 * possibly orphaned but not counted as running jobs. Display only.
 * Unreadable input reads as unavailable.
 */
export function formatRestartImpactReport(raw: string | null, nowMs = Date.now()): string {
  if (raw === null) return "Vibe restart impact: unavailable (no list from the running server).";
  if (raw.length > RESTART_IMPACT_MAX_BYTES)
    return "Vibe restart impact: unavailable (file too large).";
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return "Vibe restart impact: unavailable (unreadable list).";
  }
  const record = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
  if (!Array.isArray(record.entries)) return "Vibe restart impact: unavailable (unreadable list).";
  const checked = restartImpactText(record.checkedAt, 40);
  const checkedMs = Date.parse(checked);
  if (!Number.isFinite(checkedMs) || nowMs - checkedMs > RESTART_IMPACT_MAX_AGE_MS)
    return `Vibe restart impact: unavailable (the list from ${checked || "an unknown time"} is out of date).`;
  const entries = record.entries.filter(
    (entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null,
  );
  if (entries.length === 0)
    return `Vibe restart impact (checked ${checked}): no Vibe background tasks or detached worker processes running.`;
  const leftovers = entries.filter(isLeftoverRestartImpactEntry).length;
  const running = entries.length - leftovers;
  const orphaned = `${String(leftovers)} possibly orphaned detached process(es)`;
  const headline =
    leftovers === 0
      ? `this restart ends ${String(running)} running Vibe job(s)`
      : running === 0
        ? `no running Vibe jobs, only ${orphaned}`
        : `this restart ends ${String(running)} running Vibe job(s), plus ${orphaned}`;
  return [
    `Vibe restart impact (checked ${checked}): ${headline}:`,
    ...entries.slice(0, 64).map((entry) => {
      const since = restartImpactText(entry.startedAt, 40);
      return `- ${restartImpactText(entry.role, 16)} chat of "${restartImpactText(entry.itemTitle, 160)}": ${
        entry.kind !== "process"
          ? "background task"
          : isLeftoverRestartImpactEntry(entry)
            ? "possibly orphaned detached process"
            : "detached process"
      } ${restartImpactText(entry.label, 120)}${since ? `, since ${since}` : ""}`;
    }),
  ].join("\n");
}

/** Reads the restart-impact file without ever failing the release. */
export function readRestartImpactReport(stateDir: string): string {
  const path = NodePath.join(stateDir, "vibe-restart-impact.json");
  try {
    const size = NodeFS.statSync(path).size;
    if (size > RESTART_IMPACT_MAX_BYTES)
      return "Vibe restart impact: unavailable (file too large).";
    return formatRestartImpactReport(NodeFS.readFileSync(path, "utf8"));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? formatRestartImpactReport(null)
      : "Vibe restart impact: unavailable (unreadable list).";
  }
}

export async function buildAndInstallDesktopRelease(publicDistribution = false): Promise<void> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone release entry point has no Effect runtime.
  if (process.platform !== "darwin") {
    throw new Error("Build & Relaunch Release currently supports Solla Code Desktop on macOS.");
  }

  const repoRoot = process.cwd();
  const pinnedCommitInput = resolvePinnedDeployCommit(process.env.T3CODE_DEPLOY_COMMIT);
  const requiredAncestors = resolveRequiredAncestorCommits(
    process.env.T3CODE_REQUIRED_ANCESTOR_COMMITS,
  );
  const pinnedCommit = pinnedCommitInput
    ? resolveCommitObjectId({ repoRoot, commit: pinnedCommitInput })
    : undefined;
  if (publicDistribution) {
    if (!pinnedCommit) throw new Error("Public distribution requires an exact pinned commit.");
    assertPublicPin(pinnedCommit);
  }
  if (requiredAncestors.length > 0) {
    assertCommitContainsAncestors({
      repoRoot,
      targetCommit: pinnedCommit ?? "HEAD",
      requiredAncestors,
    });
  }

  const requireCleanCheckout = resolveRequireCleanCheckout(
    process.env.T3CODE_REQUIRE_CLEAN_RELEASE_CHECKOUT,
  );
  const workspaceInstallerPath = NodePath.join(repoRoot, INSTALLER_RELATIVE_PATH);
  if (pinnedCommit) {
    assertCommitHasInstaller({ repoRoot, commit: pinnedCommit });
  } else if (!NodeFS.existsSync(workspaceInstallerPath)) {
    throw new Error(`The guarded Solla Code installer is missing at ${workspaceInstallerPath}.`);
  }

  const appPath = resolveDesktopAppPath(process.env.T3CODE_DESKTOP_APP_PATH);
  const appExecutable = NodePath.join(appPath, "Contents", "MacOS", PRODUCT_NAME);
  if (!NodeFS.existsSync(appExecutable)) {
    throw new Error(`The installed Solla Code application is missing at ${appPath}.`);
  }
  const configuredDesktopPid = resolveConfiguredDesktopPid(process.env.T3CODE_DESKTOP_ROOT_PID);
  const healthUrl = resolveDesktopHealthUrl(process.env.T3CODE_DESKTOP_UPDATE_HEALTH_URL);
  const minDiskHeadroomBytes = resolveMinDiskHeadroomBytes(
    process.env.T3CODE_MIN_RELEASE_DISK_BYTES,
  );
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone release entry point has no Effect runtime.
  const architecture = resolveMacBuildArch(process.arch);
  const manifestVersions = pinnedCommit
    ? readReleaseManifestVersionsFromCommit({ repoRoot, commit: pinnedCommit })
    : {
        serverVersion: readPackageVersion(NodePath.join(repoRoot, RELEASE_MANIFEST_PATHS.server)),
        desktopVersion: readPackageVersion(NodePath.join(repoRoot, RELEASE_MANIFEST_PATHS.desktop)),
        webVersion: readPackageVersion(NodePath.join(repoRoot, RELEASE_MANIFEST_PATHS.web)),
        contractsVersion: readPackageVersion(
          NodePath.join(repoRoot, RELEASE_MANIFEST_PATHS.contracts),
        ),
      };
  const version = manifestVersions.serverVersion;
  assertMatchingPackageVersions(manifestVersions);
  if (!pinnedCommit && requireCleanCheckout) {
    assertCleanReleaseCheckout({ repoRoot });
  }
  assertExpectedReleaseVersion({
    actualVersion: version,
    expectedVersion: process.env.T3CODE_EXPECTED_RELEASE_VERSION,
  });
  if (resolveForbidVersionDowngrade(process.env.T3CODE_FORBID_VERSION_DOWNGRADE)) {
    assertNotDowngradingInstalledApp({ appPath, checkoutVersion: version });
  }
  const releaseFormat = resolveLocalMacReleaseFormat(process.env.T3CODE_LOCAL_RELEASE_FORMAT);
  const artifactPath = resolveReleaseArtifactPath({
    repoRoot,
    version,
    architecture,
    format: releaseFormat,
  });
  const logPath = NodePath.join(repoRoot, "release", "desktop-release-install.log");

  const baseBuildEnvironment = { ...process.env };
  delete baseBuildEnvironment.ELECTRON_RUN_AS_NODE;

  const readDesktopRuntime = () => {
    const processTable = NodeChildProcess.execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], {
      encoding: "utf8",
    });
    return resolveDesktopRuntimePids({
      processes: parseProcessTable(processTable),
      appPath,
      ...(configuredDesktopPid !== undefined ? { configuredDesktopPid } : {}),
    });
  };
  // Complete all read-only runtime validations before triggering any destructive disk cleanup.
  const initialRuntime = readDesktopRuntime();

  const pinnedWorktreeParentDir = pinnedCommit
    ? resolvePinnedWorktreeParentDir(process.env.T3CODE_DEPLOY_WORKTREE_PARENT)
    : undefined;
  const pinnedWorktreeDiskProbeDir = pinnedWorktreeParentDir
    ? resolveExistingAncestorDir(pinnedWorktreeParentDir)
    : undefined;
  const settingsPath = resolveStorageSettingsPath(process.env.T3CODE_HOME);
  const diskHeadroomTargets: ReadonlyArray<DiskHeadroomTarget> = [
    { label: "repository", path: repoRoot },
    { label: "staging tmpdir", path: NodeOS.tmpdir() },
    ...(pinnedWorktreeDiskProbeDir
      ? [{ label: "pinned worktree parent", path: pinnedWorktreeDiskProbeDir }]
      : []),
    { label: "install target", path: NodePath.dirname(appPath) },
  ];
  const reclaimReleaseSpace = (keepReleases?: number) =>
    reclaimReleaseArtifacts({
      repoRoot,
      artifactPath,
      settingsPath,
      env: {
        ...baseBuildEnvironment,
        PATH: [NodePath.join(repoRoot, "node_modules", ".bin"), process.env.PATH]
          .filter((entry): entry is string => Boolean(entry))
          .join(NodePath.delimiter),
      },
      ...(keepReleases !== undefined ? { keepReleases } : {}),
    });
  await assertSufficientReleaseDiskHeadroom({
    targets: diskHeadroomTargets,
    minBytes: minDiskHeadroomBytes,
    reclaimSpace: reclaimReleaseSpace,
    reclaimKeepReleasesTiers: LOW_DISK_KEEP_RELEASES_TIERS,
  });

  const preparedWorktree =
    pinnedCommit && pinnedWorktreeParentDir
      ? await preparePinnedReleaseWorktree({
          repoRoot,
          commit: pinnedCommit,
          worktreeParentDir: pinnedWorktreeParentDir,
          env: {
            ...baseBuildEnvironment,
            PATH: [NodePath.join(repoRoot, "node_modules", ".bin"), process.env.PATH]
              .filter((entry): entry is string => Boolean(entry))
              .join(NodePath.delimiter),
          },
          requireCleanCheckout,
        })
      : undefined;

  try {
    const buildRoot = preparedWorktree?.worktreeDir ?? repoRoot;
    const installerPath = preparedWorktree
      ? stagePinnedInstallerScript({ buildRoot, repoRoot })
      : workspaceInstallerPath;
    const buildEnvironment: NodeJS.ProcessEnv = {
      ...baseBuildEnvironment,
      PATH: [
        NodePath.join(buildRoot, "node_modules", ".bin"),
        NodePath.join(repoRoot, "node_modules", ".bin"),
        process.env.PATH,
      ]
        .filter((entry): entry is string => Boolean(entry))
        .join(NodePath.delimiter),
      ...(preparedWorktree
        ? {
            T3CODE_DESKTOP_CACHE_DIR: resolvePinnedDesktopCacheDir({
              repoRoot,
              configuredCacheDir: baseBuildEnvironment.T3CODE_DESKTOP_CACHE_DIR,
            }),
          }
        : {}),
    };

    const artifactBuildScript = NodePath.join(buildRoot, "scripts", "build-desktop-artifact.ts");
    await runWindowsThenMacRelease({
      windows: () =>
        installWindowsReleaseOverSshIfAvailable({
          artifactBuildScript,
          buildEnvironment,
          repoRoot: buildRoot,
          workspaceRoot: repoRoot,
          version,
        }),
      onWindowsFailure: (error) => {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(
          `Windows release failed; continuing with a full macOS build before reporting the failure.\n${message}\n`,
        );
      },
      mac: async (windowsBuilt) => {
        await assertSufficientReleaseDiskHeadroom({
          targets: diskHeadroomTargets,
          minBytes: minDiskHeadroomBytes,
          reclaimSpace: reclaimReleaseSpace,
          reclaimKeepReleasesTiers: LOW_DISK_KEEP_RELEASES_TIERS,
        });
        const macOutputDir = NodePath.dirname(artifactPath);
        if (releaseFormat === "app") {
          pruneStaleLocalMacAppBundles({
            outputDirectory: macOutputDir,
            architecture,
          });
        }
        const macBuildStartMs = performance.now();
        const pinnedSuffix = pinnedCommit ? ` from pinned commit ${pinnedCommit.slice(0, 12)}` : "";
        process.stdout.write(
          `Building Solla Code ${version} for macOS ${architecture} (${releaseFormat})${pinnedSuffix} in release mode (installed app PID ${String(initialRuntime.desktopPid)})...\n`,
        );
        await runCommand(
          process.execPath,
          buildMacArtifactArgs({
            artifactBuildScript,
            architecture,
            format: releaseFormat,
            outputDirectory: macOutputDir,
            skipBuild: windowsBuilt,
          }),
          { cwd: buildRoot, env: buildEnvironment, stdio: "inherit" },
        );
        if (!NodeFS.existsSync(artifactPath)) {
          throw new Error(`The release build completed without producing ${artifactPath}.`);
        }
        const macBuildSeconds = ((performance.now() - macBuildStartMs) / 1000).toFixed(2);

        // Tear down the temporary detached worktree before preflight and
        // spawnDetached so cleanup frees peak disk space ahead of app staging
        // and never races the detached installer's 3-second shutdown timer.
        // The outer finally block keeps the idempotent cleanup() for error paths.
        preparedWorktree?.cleanup();

        const preflightStartMs = performance.now();
        process.stdout.write("Verifying the release bundle before installation...\n");
        await runCommand(
          "/bin/zsh",
          [installerPath, "--mode", "preflight", "--artifact", artifactPath, "--target", appPath],
          { cwd: repoRoot, env: buildEnvironment, stdio: "inherit" },
        );
        const preflightSeconds = ((performance.now() - preflightStartMs) / 1000).toFixed(2);
        process.stdout.write(
          `macOS local release timings: package=${macBuildSeconds}s, preflight=${preflightSeconds}s.\n`,
        );

        const { backendPid, desktopPid } = readDesktopRuntime();
        const context: DesktopReleaseContext = {
          appPath,
          artifactPath,
          backendPid,
          desktopPid,
          healthUrl,
          installerPath,
          logPath,
        };

        // The deploy summary lists the Vibe work on this Mac that the restart ends.
        process.stdout.write(`${readRestartImpactReport(NodePath.dirname(settingsPath))}\n`);
        await spawnDetached("/bin/zsh", buildInstallerArgs(context), buildEnvironment);
        process.stdout.write(
          `Release install scheduled. Solla Code will close, install ${NodePath.basename(artifactPath)}, and relaunch with --auto-resume.`,
        );
        process.stdout.write(`\nInstaller log: ${logPath}\n`);
      },
    });
  } finally {
    preparedWorktree?.cleanup();
  }
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isMain) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(
      "Usage: node scripts/build-install-desktop-release.ts [--public-distribution]\nPublic distribution requires T3CODE_DEPLOY_COMMIT and checks outgoing history before installation.\n",
    );
  } else if (args.length && (args.length !== 1 || args[0] !== "--public-distribution")) {
    process.stderr.write("Unknown release options. Use --help for usage.\n");
    process.exitCode = 2;
  } else
    void buildAndInstallDesktopRelease(args.length === 1).catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
