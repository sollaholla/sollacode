// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Standalone desktop build caching helpers.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const CACHE_SCHEMA_VERSION = 1;

export const DEFAULT_DESKTOP_CACHE_RELATIVE_DIR = NodePath.join(".solla-cache", "desktop-build");

/**
 * Returns the main checkout root when `repoRoot` is a linked/detached git
 * worktree, so worktree builds share the existing desktop build cache instead
 * of starting cold. Returns `undefined` for ordinary checkouts or on error.
 */
export function resolveGitCommonRepoRoot(repoRoot: string): string | undefined {
  const result = NodeChildProcess.spawnSync("git", ["rev-parse", "--git-common-dir"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0) return undefined;
  const raw = result.stdout?.trim();
  if (!raw) return undefined;
  const commonGitDir = NodePath.resolve(repoRoot, raw);
  if (NodePath.basename(commonGitDir) !== ".git") return undefined;
  const mainRepoRoot = NodePath.dirname(commonGitDir);
  if (NodePath.resolve(mainRepoRoot) === NodePath.resolve(repoRoot)) return undefined;
  return mainRepoRoot;
}

export function resolveDesktopCacheDir(input: {
  readonly repoRoot: string;
  readonly noCache?: boolean;
  readonly cacheDir?: string;
  readonly commonRepoRoot?: string;
}): string | undefined {
  if (input.noCache) {
    return undefined;
  }
  const configured = input.cacheDir?.trim();
  if (configured) {
    return NodePath.resolve(input.repoRoot, configured);
  }
  const baseRoot = input.commonRepoRoot ?? input.repoRoot;
  return NodePath.join(baseRoot, DEFAULT_DESKTOP_CACHE_RELATIVE_DIR);
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([leftKey], [rightKey]) => (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0))
      .map(([key, entryValue]) => [key, canonicalizeValue(entryValue)] as const);
    return Object.fromEntries(entries);
  }
  return value;
}

export function hashJsonValue(value: unknown): string {
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify(canonicalizeValue(value)))
    .digest("hex");
}

function updateHashWithPath(
  hash: NodeCrypto.Hash,
  absolutePath: string,
  logicalPath: string,
): void {
  const normalizedLabel = logicalPath.replaceAll("\\", "/");
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.lstatSync(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      hash.update(`missing:${normalizedLabel}\0`);
      return;
    }
    throw error;
  }

  if (stat.isSymbolicLink()) {
    const linkTarget = NodeFS.readlinkSync(absolutePath);
    hash.update(`symlink:${normalizedLabel}->${linkTarget}\0`);
    return;
  }

  if (stat.isFile()) {
    hash.update(`file:${normalizedLabel}:${String(stat.size)}\0`);
    hash.update(NodeFS.readFileSync(absolutePath));
    hash.update("\0");
    return;
  }

  if (stat.isDirectory()) {
    hash.update(`dir:${normalizedLabel}\0`);
    const entries = NodeFS.readdirSync(absolutePath).sort((left, right) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    for (const entry of entries) {
      updateHashWithPath(
        hash,
        NodePath.join(absolutePath, entry),
        normalizedLabel ? `${normalizedLabel}/${entry}` : entry,
      );
    }
  }
}

export function hashPaths(paths: ReadonlyArray<string>, baseDir: string): string {
  const hash = NodeCrypto.createHash("sha256");
  const sorted = [...paths]
    .map((entry) => {
      const absolutePath = NodePath.resolve(baseDir, entry);
      const relative = NodePath.relative(baseDir, absolutePath).replaceAll("\\", "/");
      return { absolutePath, label: relative || NodePath.basename(absolutePath) };
    })
    .sort((left, right) => (left.label < right.label ? -1 : left.label > right.label ? 1 : 0));

  for (const item of sorted) {
    updateHashWithPath(hash, item.absolutePath, item.label);
  }
  return hash.digest("hex");
}

/**
 * Copies a directory tree quickly while preserving verbatim symlinks and file modes.
 * On macOS APFS, tries copy-on-write cloning (`cp -cRp`) first and falls back cleanly
 * to Node's recursive copy across volumes or non-APFS filesystems.
 */
export function copyTreeFast(sourceDir: string, targetDir: string, hostPlatform?: string): void {
  NodeFS.rmSync(targetDir, { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.dirname(targetDir), { recursive: true });

  if (hostPlatform === "darwin") {
    const clone = NodeChildProcess.spawnSync("/bin/cp", ["-cRp", sourceDir, targetDir], {
      stdio: "ignore",
    });
    if (clone.status === 0 && NodeFS.existsSync(targetDir)) {
      return;
    }
    NodeFS.rmSync(targetDir, { recursive: true, force: true });
  }

  NodeFS.cpSync(sourceDir, targetDir, {
    recursive: true,
    verbatimSymlinks: true,
    force: true,
  });
}

/**
 * Atomically populates a cache directory via a sibling temp directory and rename.
 * Concurrent builds racing to populate the same key succeed without corruption.
 */
export async function populateCacheDirAtomic(
  cacheEntryDir: string,
  populate: (tempDir: string) => void | Promise<void>,
): Promise<void> {
  const parentDir = NodePath.dirname(cacheEntryDir);
  NodeFS.mkdirSync(parentDir, { recursive: true });
  const tempDir = `${cacheEntryDir}.tmp-${String(process.pid)}-${NodeCrypto.randomBytes(6).toString("hex")}`;
  NodeFS.mkdirSync(tempDir, { recursive: true });
  try {
    await populate(tempDir);
    try {
      NodeFS.renameSync(tempDir, cacheEntryDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOTEMPTY" || code === "EPERM" || code === "EISDIR") {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
        return;
      }
      throw error;
    }
  } catch (error) {
    NodeFS.rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

export function touchCacheEntry(entryPath: string): void {
  const now = new Date();
  try {
    NodeFS.utimesSync(entryPath, now, now);
  } catch {
    // Best-effort LRU bump.
  }
}

export function pruneCacheEntries(
  bucketDir: string,
  options: { readonly prefix?: string; readonly maxEntries: number },
): void {
  if (!NodeFS.existsSync(bucketDir)) return;
  const prefix = options.prefix ?? "";
  const candidates: Array<{ readonly path: string; readonly mtimeMs: number }> = [];
  for (const name of NodeFS.readdirSync(bucketDir)) {
    if (name.includes(".tmp-")) continue;
    if (prefix && !name.startsWith(prefix)) continue;
    const fullPath = NodePath.join(bucketDir, name);
    try {
      const stat = NodeFS.lstatSync(fullPath);
      candidates.push({ path: fullPath, mtimeMs: stat.mtimeMs });
    } catch {
      // Ignore concurrent removals.
    }
  }
  if (candidates.length <= options.maxEntries) return;
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const stale of candidates.slice(options.maxEntries)) {
    NodeFS.rmSync(stale.path, { recursive: true, force: true });
  }
}

export function computeResourceMonitorCacheKey(input: {
  readonly repoRoot: string;
  readonly platform: string;
  readonly arch: string;
  readonly rustTargets: ReadonlyArray<string>;
  readonly rustcVersion: string;
}): string {
  const sourceHash = hashPaths(
    [
      "native/resource-monitor/Cargo.toml",
      "native/resource-monitor/Cargo.lock",
      "native/resource-monitor/src",
    ],
    input.repoRoot,
  );
  const digest = hashJsonValue({
    schema: CACHE_SCHEMA_VERSION,
    kind: "resource-monitor",
    platform: input.platform,
    arch: input.arch,
    rustTargets: [...input.rustTargets],
    rustcVersion: input.rustcVersion.trim(),
    sourceHash,
  });
  return `${input.platform}-${input.arch}-${digest.slice(0, 24)}`;
}

export function computeMacSpeechTranscriberCacheKey(input: {
  readonly repoRoot: string;
  readonly arch: string;
  readonly targets: ReadonlyArray<string>;
  readonly swiftcVersion: string;
}): string {
  const sourceHash = hashPaths(
    ["apps/desktop/resources/native/MacSpeechTranscriber.swift"],
    input.repoRoot,
  );
  const digest = hashJsonValue({
    schema: CACHE_SCHEMA_VERSION,
    kind: "macos-speech-transcriber",
    arch: input.arch,
    targets: [...input.targets],
    swiftcVersion: input.swiftcVersion.trim(),
    sourceHash,
  });
  return `mac-${input.arch}-${digest.slice(0, 24)}`;
}

export function computeIconsCacheKey(input: {
  readonly platform: string;
  readonly sourcePath: string;
  readonly sizes?: ReadonlyArray<number>;
}): string {
  const sourceHash = hashPaths([input.sourcePath], NodePath.dirname(input.sourcePath));
  const digest = hashJsonValue({
    schema: CACHE_SCHEMA_VERSION,
    kind: "desktop-icons",
    platform: input.platform,
    sizes: input.sizes ? [...input.sizes] : undefined,
    sourceHash,
  });
  return `${input.platform}-${digest.slice(0, 24)}`;
}

export function computeStageDepsCacheKey(input: {
  readonly repoRoot: string;
  readonly platform: string;
  readonly arch: string;
  readonly hostPlatform: string;
  readonly hostArch: string;
  readonly electronVersion: string;
  readonly packageManager: string;
  readonly dependencies: Record<string, unknown>;
  readonly stageWorkspaceConfig: unknown;
  readonly patchFiles: ReadonlyArray<string>;
}): string {
  const filesHash = hashPaths(["pnpm-lock.yaml", ...input.patchFiles], input.repoRoot);
  const digest = hashJsonValue({
    schema: CACHE_SCHEMA_VERSION,
    kind: "stage-deps",
    platform: input.platform,
    arch: input.arch,
    hostPlatform: input.hostPlatform,
    hostArch: input.hostArch,
    electronVersion: input.electronVersion,
    packageManager: input.packageManager,
    dependencies: input.dependencies,
    stageWorkspaceConfig: input.stageWorkspaceConfig,
    filesHash,
  });
  return `${input.platform}-${input.arch}-${digest.slice(0, 24)}`;
}
