// @effect-diagnostics nodeBuiltinImport:off - Electron's on-disk cache inventory.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const DAY = 24 * 60 * 60 * 1_000;
export const BROWSER_CACHE_POLICY = { maxBytes: 2 * 1024 ** 3, minAgeMs: DAY, maxAgeMs: 7 * DAY };
export const MAIN_SESSION_CACHE_POLICY = { maxBytes: 512 * 1024 ** 2, maxAgeMs: 7 * DAY };
export const CRASHPAD_DUMP_POLICY = {
  maxBytes: 128 * 1024 ** 2,
  keepRecentCount: 5,
  maxAgeMs: 14 * DAY,
};

// Disposable HTTP/code caches cleared through Electron's Session APIs.
const ELECTRON_CACHE_DIRECTORIES = ["Cache", "Code Cache"] as const;
// Disposable GPU/shader/Service Worker cache subdirectories safe to unlink
// when a profile is closed (never touching Cookies, Login Data, Local Storage,
// IndexedDB, Session Storage, or Service Worker/data).
const DISPOSABLE_DISK_CACHE_DIRECTORIES = [
  "GPUCache",
  "DawnWebGPUCache",
  "DawnGraphiteCache",
  "GrShaderCache",
  "ShaderCache",
  "Service Worker/CacheStorage",
  "Service Worker/ScriptCache",
] as const;
const CACHE_DIRECTORIES = [
  ...ELECTRON_CACHE_DIRECTORIES,
  ...DISPOSABLE_DISK_CACHE_DIRECTORIES,
] as const;
const CRASHPAD_DUMP_SUBDIRECTORIES = ["completed", "pending"] as const;

export interface BrowserCacheEntry {
  readonly name: string;
  readonly bytes: number;
  readonly modifiedAtMs: number;
}

/** A soft cap: recent or active profiles remain protected even when over budget. */
export function planBrowserCacheCleanup(
  entries: ReadonlyArray<BrowserCacheEntry>,
  nowMs: number,
  active: ReadonlySet<string>,
  policy = BROWSER_CACHE_POLICY,
) {
  let remainingBytes = entries.reduce((total, entry) => total + entry.bytes, 0);
  return entries
    .toSorted((a, b) => a.modifiedAtMs - b.modifiedAtMs)
    .filter((entry) => {
      if (active.has(entry.name) || entry.modifiedAtMs > nowMs - policy.minAgeMs) return false;
      if (remainingBytes <= policy.maxBytes && entry.modifiedAtMs > nowMs - policy.maxAgeMs)
        return false;
      remainingBytes -= entry.bytes;
      return true;
    });
}

async function measureCache(directory: string): Promise<{ bytes: number; modifiedAtMs: number }> {
  const info = await NodeFSP.lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return { bytes: 0, modifiedAtMs: 0 };
  // Reject the entire profile if a cache redirects outside its directory.
  if (info.isSymbolicLink()) throw new Error("Cache contains a symbolic link");
  if (info.isFile()) return { bytes: info.size, modifiedAtMs: info.mtimeMs };
  if (!info.isDirectory()) throw new Error("Unexpected cache entry");
  let bytes = 0;
  // Track newest actual cache file mtime rather than directory metadata mtime,
  // so startup profile inspection/touches cannot reset the idle clock.
  let modifiedAtMs = 0;
  const entries = await NodeFSP.opendir(directory);
  for await (const entry of entries) {
    const measured = await measureCache(NodePath.join(directory, entry.name));
    bytes += measured.bytes;
    modifiedAtMs = Math.max(modifiedAtMs, measured.modifiedAtMs);
  }
  return { bytes, modifiedAtMs };
}

async function assertNoSymlinkPath(baseDir: string, relativePath: string): Promise<boolean> {
  const parts = relativePath.split("/").filter((part) => part.length > 0);
  let current = baseDir;
  for (const part of parts) {
    current = NodePath.join(current, part);
    const info = await NodeFSP.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) return false;
    if (info.isSymbolicLink()) throw new Error("Cache path contains a symbolic link");
  }
  return true;
}

async function removeDisposableDiskCaches(
  baseDir: string,
  relativeDirs: ReadonlyArray<string> = DISPOSABLE_DISK_CACHE_DIRECTORIES,
): Promise<{
  readonly removed: Array<string>;
  readonly failures: Array<{ readonly path: string; readonly message: string }>;
}> {
  const removed: Array<string> = [];
  const failures: Array<{ readonly path: string; readonly message: string }> = [];
  for (const relative of relativeDirs) {
    const target = NodePath.join(baseDir, relative);
    try {
      const exists = await assertNoSymlinkPath(baseDir, relative);
      if (!exists) continue;
      // Validate subtree contains no symlinks before removing.
      await measureCache(target);
      await NodeFSP.rm(target, { recursive: true, force: true });
      removed.push(relative);
    } catch (error) {
      failures.push({ path: target, message: String(error) });
    }
  }
  return { removed, failures };
}

async function measureCacheDirectories(
  baseDir: string,
  directories: ReadonlyArray<string> = CACHE_DIRECTORIES,
  options?: { readonly tolerateErrors?: boolean },
): Promise<{
  bytes: number;
  modifiedAtMs: number;
  failures: Array<{ readonly path: string; readonly message: string }>;
}> {
  let bytes = 0;
  let modifiedAtMs = 0;
  const failures: Array<{ readonly path: string; readonly message: string }> = [];
  for (const cache of directories) {
    try {
      const exists = await assertNoSymlinkPath(baseDir, cache);
      if (!exists) continue;
      const measured = await measureCache(NodePath.join(baseDir, cache));
      bytes += measured.bytes;
      modifiedAtMs = Math.max(modifiedAtMs, measured.modifiedAtMs);
    } catch (error) {
      if (!options?.tolerateErrors) throw error;
      failures.push({ path: NodePath.join(baseDir, cache), message: String(error) });
    }
  }
  return { bytes, modifiedAtMs, failures };
}

async function measureProfile(partitionsDir: string, name: string): Promise<BrowserCacheEntry> {
  const profile = NodePath.join(partitionsDir, name);
  const info = await NodeFSP.lstat(profile);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Not a profile directory");
  const measured = await measureCacheDirectories(profile, CACHE_DIRECTORIES);
  return { name, bytes: measured.bytes, modifiedAtMs: measured.modifiedAtMs };
}

/** Inventory old profiles without opening them; clear HTTP/code via Electron and disposable GPU/SW caches safely on disk. */
export async function sweepBrowserCaches(input: {
  readonly partitionsDir: string;
  readonly nowMs: number;
  readonly isEnabled: () => Promise<boolean>;
  readonly activeProfiles: () => ReadonlySet<string>;
  readonly clearCaches: (profileName: string) => Promise<void>;
  readonly policy?: typeof BROWSER_CACHE_POLICY;
}) {
  const removed: Array<{ profile: string; bytes: number }> = [];
  const failures: Array<{ profile: string; message: string }> = [];
  if (!(await input.isEnabled())) return { scannedBytes: 0, removed, failures };
  const root = await NodeFSP.lstat(input.partitionsDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!root?.isDirectory()) return { scannedBytes: 0, removed, failures };
  const entries: Array<BrowserCacheEntry> = [];
  for (const dir of await NodeFSP.readdir(input.partitionsDir, { withFileTypes: true })) {
    if (
      !dir.isDirectory() ||
      !/^t3code-preview-[a-f0-9]+(?:\.superseded(?:-\d+)?)?$/.test(dir.name)
    )
      continue;
    try {
      const entry = await measureProfile(input.partitionsDir, dir.name);
      if (entry.bytes > 0) entries.push(entry);
    } catch {
      // Unreadable or redirected profiles are never cleanup candidates.
    }
  }
  const policy = input.policy ?? BROWSER_CACHE_POLICY;
  for (const entry of planBrowserCacheCleanup(
    entries,
    input.nowMs,
    input.activeProfiles(),
    policy,
  )) {
    if (!(await input.isEnabled())) break;
    try {
      const current = await measureProfile(input.partitionsDir, entry.name);
      if (
        input.activeProfiles().has(entry.name) ||
        current.modifiedAtMs > input.nowMs - policy.minAgeMs
      )
        continue;
      await input.clearCaches(entry.name);
      const diskResult = await removeDisposableDiskCaches(
        NodePath.join(input.partitionsDir, entry.name),
      );
      for (const failure of diskResult.failures) {
        failures.push({ profile: entry.name, message: `${failure.path}: ${failure.message}` });
      }
      const after = await measureProfile(input.partitionsDir, entry.name);
      removed.push({ profile: entry.name, bytes: Math.max(0, current.bytes - after.bytes) });
    } catch (error) {
      failures.push({ profile: entry.name, message: String(error) });
    }
  }
  return {
    scannedBytes: entries.reduce((total, entry) => total + entry.bytes, 0),
    removed,
    failures,
  };
}

/**
 * Bound disposable HTTP/code caches in the live Electron userData directory via
 * Electron's cache-only session APIs without unlinking open GPU/Dawn/Service
 * Worker directories underneath a running Chromium process and without touching
 * cookies or site storage.
 */
export async function sweepMainSessionCaches(input: {
  readonly userDataDir: string;
  readonly nowMs: number;
  readonly isEnabled: () => Promise<boolean>;
  readonly clearMainCaches: () => Promise<void>;
  readonly policy?: typeof MAIN_SESSION_CACHE_POLICY;
}) {
  if (!(await input.isEnabled())) {
    return { scannedBytes: 0, removedBytes: 0, cleared: false };
  }
  const root = await NodeFSP.lstat(input.userDataDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!root || root.isSymbolicLink() || !root.isDirectory()) {
    return { scannedBytes: 0, removedBytes: 0, cleared: false };
  }
  const policy = input.policy ?? MAIN_SESSION_CACHE_POLICY;
  const before = await measureCacheDirectories(input.userDataDir, ELECTRON_CACHE_DIRECTORIES);
  if (before.bytes === 0) {
    return { scannedBytes: 0, removedBytes: 0, cleared: false };
  }
  const overBudget = before.bytes > policy.maxBytes;
  const expired = before.modifiedAtMs > 0 && before.modifiedAtMs <= input.nowMs - policy.maxAgeMs;
  if (!overBudget && !expired) {
    return { scannedBytes: before.bytes, removedBytes: 0, cleared: false };
  }
  if (!(await input.isEnabled())) {
    return { scannedBytes: before.bytes, removedBytes: 0, cleared: false };
  }
  await input.clearMainCaches();
  const after = await measureCacheDirectories(input.userDataDir, ELECTRON_CACHE_DIRECTORIES);
  return {
    scannedBytes: before.bytes,
    removedBytes: Math.max(0, before.bytes - after.bytes),
    cleared: true,
  };
}

/**
 * Bound disposable GPU/Dawn/Service Worker cache subdirectories inside
 * `userDataDir` strictly before Chromium initializes its default session and
 * GPU/Service Worker processes (never during live runtime). Never touches
 * Cookies, Login Data, Local Storage, IndexedDB, Session Storage, or
 * Service Worker/data.
 */
export async function sweepPreReadyMainSessionDiskCaches(input: {
  readonly userDataDir: string;
  readonly nowMs: number;
  readonly isEnabled: () => Promise<boolean>;
  readonly policy?: typeof MAIN_SESSION_CACHE_POLICY;
}) {
  const failures: Array<{ readonly path: string; readonly message: string }> = [];
  if (!(await input.isEnabled())) {
    return { scannedBytes: 0, removedBytes: 0, cleared: false, failures };
  }
  const root = await NodeFSP.lstat(input.userDataDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!root || root.isSymbolicLink() || !root.isDirectory()) {
    return { scannedBytes: 0, removedBytes: 0, cleared: false, failures };
  }
  const policy = input.policy ?? MAIN_SESSION_CACHE_POLICY;
  const before = await measureCacheDirectories(
    input.userDataDir,
    DISPOSABLE_DISK_CACHE_DIRECTORIES,
    { tolerateErrors: true },
  );
  failures.push(...before.failures);
  if (before.bytes === 0) {
    return { scannedBytes: 0, removedBytes: 0, cleared: false, failures };
  }
  const overBudget = before.bytes > policy.maxBytes;
  const expired = before.modifiedAtMs > 0 && before.modifiedAtMs <= input.nowMs - policy.maxAgeMs;
  if (!overBudget && !expired) {
    return { scannedBytes: before.bytes, removedBytes: 0, cleared: false, failures };
  }
  if (!(await input.isEnabled())) {
    return { scannedBytes: before.bytes, removedBytes: 0, cleared: false, failures };
  }
  const diskResult = await removeDisposableDiskCaches(
    input.userDataDir,
    DISPOSABLE_DISK_CACHE_DIRECTORIES,
  );
  failures.push(...diskResult.failures);
  const after = await measureCacheDirectories(
    input.userDataDir,
    DISPOSABLE_DISK_CACHE_DIRECTORIES,
    { tolerateErrors: true },
  );
  return {
    scannedBytes: before.bytes,
    removedBytes: Math.max(0, before.bytes - after.bytes),
    cleared: diskResult.removed.length > 0,
    failures,
  };
}

/** Bound Crashpad crash dumps while preserving the newest dumps for debugging. */
export async function sweepCrashpadDumps(input: {
  readonly crashpadDir: string;
  readonly nowMs: number;
  readonly isEnabled: () => Promise<boolean>;
  readonly policy?: typeof CRASHPAD_DUMP_POLICY;
}) {
  const removed: Array<{ path: string; bytes: number }> = [];
  const failures: Array<{ path: string; message: string }> = [];
  if (!(await input.isEnabled())) return { scannedBytes: 0, removed, failures };
  const root = await NodeFSP.lstat(input.crashpadDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!root || root.isSymbolicLink() || !root.isDirectory()) {
    return { scannedBytes: 0, removed, failures };
  }

  const dumps: Array<{ path: string; bytes: number; modifiedAtMs: number }> = [];
  for (const subdir of CRASHPAD_DUMP_SUBDIRECTORIES) {
    const dirPath = NodePath.join(input.crashpadDir, subdir);
    const dirInfo = await NodeFSP.lstat(dirPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) continue;
    for (const entry of await NodeFSP.readdir(dirPath, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const filePath = NodePath.join(dirPath, entry.name);
      const stat = await NodeFSP.lstat(filePath).catch(() => undefined);
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
      dumps.push({ path: filePath, bytes: stat.size, modifiedAtMs: stat.mtimeMs });
    }
  }

  const policy = input.policy ?? CRASHPAD_DUMP_POLICY;
  const scannedBytes = dumps.reduce((total, dump) => total + dump.bytes, 0);
  // Sort newest-first so we always keep the newest `keepRecentCount` dumps.
  const newestFirst = dumps.toSorted((a, b) => b.modifiedAtMs - a.modifiedAtMs);
  const protectedPaths = new Set(
    newestFirst.slice(0, Math.max(0, policy.keepRecentCount)).map((dump) => dump.path),
  );
  let remainingBytes = scannedBytes;
  const oldestFirst = dumps.toSorted((a, b) => a.modifiedAtMs - b.modifiedAtMs);
  for (const dump of oldestFirst) {
    if (protectedPaths.has(dump.path)) continue;
    const expired = dump.modifiedAtMs <= input.nowMs - policy.maxAgeMs;
    const overBudget = remainingBytes > policy.maxBytes;
    if (!expired && !overBudget) continue;
    if (!(await input.isEnabled())) break;
    try {
      const stat = await NodeFSP.lstat(dump.path);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      await NodeFSP.unlink(dump.path);
      remainingBytes -= dump.bytes;
      removed.push({ path: dump.path, bytes: dump.bytes });
    } catch (error) {
      failures.push({ path: dump.path, message: String(error) });
    }
  }
  return { scannedBytes, removed, failures };
}
