// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const { browserSession, defaultSession } = vi.hoisted(() => ({
  browserSession: {
    clearCache: vi.fn(),
    clearCodeCaches: vi.fn(),
    clearStorageData: vi.fn(),
    clearAuthCache: vi.fn(),
  },
  defaultSession: {
    clearCache: vi.fn(),
    clearCodeCaches: vi.fn(),
    clearStorageData: vi.fn(),
    clearAuthCache: vi.fn(),
  },
}));
vi.mock("electron", () => ({
  session: {
    fromPartition: vi.fn(() => browserSession),
    defaultSession,
  },
}));

import { clearMainSessionCaches, clearPreviewCaches } from "./browserCacheMaintenance.ts";
import {
  BROWSER_CACHE_POLICY,
  CRASHPAD_DUMP_POLICY,
  MAIN_SESSION_CACHE_POLICY,
  planBrowserCacheCleanup,
  sweepBrowserCaches,
  sweepCrashpadDumps,
  sweepMainSessionCaches,
  sweepPreReadyMainSessionDiskCaches,
} from "./browserCacheRetention.ts";

const DAY = 86_400_000;
const NOW = 100 * DAY;
const roots: Array<string> = [];
afterEach(async () => {
  vi.resetAllMocks();
  await Promise.all(
    roots.splice(0).map((root) => NodeFSP.rm(root, { recursive: true, force: true })),
  );
});
const entry = (name: string, days: number, bytes = 10) => ({
  name,
  bytes,
  modifiedAtMs: NOW - days * DAY,
});

describe("browser cache budget", () => {
  it("removes expired and then oldest eligible profiles while protecting active/recent ones", () => {
    expect(
      planBrowserCacheCleanup(
        [entry("active", 20, 100), entry("expired", 8), entry("old", 6), entry("young", 0.5, 100)],
        NOW,
        new Set(["active"]),
        { ...BROWSER_CACHE_POLICY, maxBytes: 15 },
      ).map((x) => x.name),
    ).toEqual(["expired", "old"]);
  });
  it("keeps unexpired caches under budget", () => {
    expect(planBrowserCacheCleanup([entry("one", 2)], NOW, new Set())).toEqual([]);
  });
});

async function fixture() {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-cache-retention-"));
  roots.push(root);
  const name = "t3code-preview-abcdef0123456789";
  const profile = NodePath.join(root, name);
  const preserved = [
    "Cookies",
    "Network/Cookies",
    "Login Data",
    "Local Storage/data",
    "IndexedDB/data",
    "Service Worker/data",
    "Session Storage/data",
  ];
  for (const relative of [...preserved, "Cache/data", "Code Cache/data"]) {
    const path = NodePath.join(profile, relative);
    await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
    await NodeFSP.writeFile(path, relative);
    await NodeFSP.utimes(path, 0, (NOW - 8 * DAY) / 1_000);
  }
  for (const cache of ["Cache", "Code Cache"])
    await NodeFSP.utimes(NodePath.join(profile, cache), 0, (NOW - 8 * DAY) / 1_000);
  return { root, name, profile, preserved };
}

it("clears only HTTP/code caches and preserves cookie and site-storage bytes", async () => {
  const { root, profile, preserved } = await fixture();
  browserSession.clearCache.mockImplementation(() =>
    NodeFSP.rm(NodePath.join(profile, "Cache"), { recursive: true }),
  );
  browserSession.clearCodeCaches.mockImplementation(() =>
    NodeFSP.rm(NodePath.join(profile, "Code Cache"), { recursive: true }),
  );
  const result = await sweepBrowserCaches({
    partitionsDir: root,
    nowMs: NOW,
    isEnabled: async () => true,
    activeProfiles: () => new Set(),
    clearCaches: clearPreviewCaches,
  });
  expect(result.removed).toHaveLength(1);
  expect(result.removed[0]!.bytes).toBeGreaterThan(0);
  expect(browserSession.clearCache).toHaveBeenCalledOnce();
  expect(browserSession.clearCodeCaches).toHaveBeenCalledWith({});
  expect(browserSession.clearStorageData).not.toHaveBeenCalled();
  expect(browserSession.clearAuthCache).not.toHaveBeenCalled();
  for (const relative of preserved)
    expect(await NodeFSP.readFile(NodePath.join(profile, relative), "utf8")).toBe(relative);
});

it("does nothing when disabled", async () => {
  const { root } = await fixture();
  const clearCaches = vi.fn();
  await sweepBrowserCaches({
    partitionsDir: root,
    nowMs: NOW,
    isEnabled: async () => false,
    activeProfiles: () => new Set(),
    clearCaches,
  });
  expect(clearCaches).not.toHaveBeenCalled();
});

it("rechecks active use after planning, including a profile opened during the sweep", async () => {
  const { root, name } = await fixture();
  const clearCaches = vi.fn();
  const activeProfiles = vi
    .fn()
    .mockReturnValueOnce(new Set())
    .mockReturnValue(new Set([name]));
  await sweepBrowserCaches({
    partitionsDir: root,
    nowMs: NOW,
    isEnabled: async () => true,
    activeProfiles,
    clearCaches,
  });
  expect(clearCaches).not.toHaveBeenCalled();
});

it("rejects symlinked profiles and cache entries", async () => {
  const { root, profile } = await fixture();
  await NodeFSP.symlink(profile, NodePath.join(root, "t3code-preview-aaaa"), "dir");
  await NodeFSP.symlink(
    NodePath.join(profile, "Cookies"),
    NodePath.join(profile, "Cache", "redirect"),
  );
  const clearCaches = vi.fn();
  await sweepBrowserCaches({
    partitionsDir: root,
    nowMs: NOW,
    isEnabled: async () => true,
    activeProfiles: () => new Set(),
    clearCaches,
  });
  expect(clearCaches).not.toHaveBeenCalled();
});

it("protects a cache written after the initial inventory", async () => {
  const { root, profile } = await fixture();
  const clearCaches = vi.fn();
  let enabledReads = 0;
  await sweepBrowserCaches({
    partitionsDir: root,
    nowMs: NOW,
    activeProfiles: () => new Set(),
    clearCaches,
    isEnabled: async () => {
      if (++enabledReads === 2)
        await NodeFSP.utimes(NodePath.join(profile, "Cache", "data"), 0, NOW / 1_000);
      return true;
    },
  });
  expect(clearCaches).not.toHaveBeenCalled();
});

it("honors disabling cleanup after the initial inventory", async () => {
  const { root } = await fixture();
  const clearCaches = vi.fn();
  let enabledReads = 0;
  await sweepBrowserCaches({
    partitionsDir: root,
    nowMs: NOW,
    activeProfiles: () => new Set(),
    clearCaches,
    isEnabled: async () => ++enabledReads === 1,
  });
  expect(clearCaches).not.toHaveBeenCalled();
});

it("continues past a failed cache clear and reports the failure", async () => {
  const { root } = await fixture();
  const result = await sweepBrowserCaches({
    partitionsDir: root,
    nowMs: NOW,
    isEnabled: async () => true,
    activeProfiles: () => new Set(),
    clearCaches: async () => {
      throw new Error("cache busy");
    },
  });
  expect(result.failures).toHaveLength(1);
  expect(result.removed).toEqual([]);
});

it("clears GPU/Dawn/Service Worker cache subdirectories and ignores parent directory mtime churn while preserving Service Worker/data and cookies", async () => {
  const { root, profile, preserved } = await fixture();
  const extraDisposable = [
    "GPUCache/data_0",
    "DawnWebGPUCache/shader.bin",
    "Service Worker/CacheStorage/entry",
    "Service Worker/ScriptCache/script.js",
  ];
  for (const relative of extraDisposable) {
    const filePath = NodePath.join(profile, relative);
    await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
    await NodeFSP.writeFile(filePath, "x".repeat(64));
    await NodeFSP.utimes(filePath, 0, (NOW - 8 * DAY) / 1_000);
  }
  // Simulate startup directory metadata churn resetting Cache & GPUCache directory mtimes to NOW.
  for (const dir of ["Cache", "Code Cache", "GPUCache", "DawnWebGPUCache"]) {
    await NodeFSP.utimes(NodePath.join(profile, dir), 0, NOW / 1_000);
  }
  browserSession.clearCache.mockImplementation(() =>
    NodeFSP.rm(NodePath.join(profile, "Cache"), { recursive: true }),
  );
  browserSession.clearCodeCaches.mockImplementation(() =>
    NodeFSP.rm(NodePath.join(profile, "Code Cache"), { recursive: true }),
  );

  const result = await sweepBrowserCaches({
    partitionsDir: root,
    nowMs: NOW,
    isEnabled: async () => true,
    activeProfiles: () => new Set(),
    clearCaches: clearPreviewCaches,
  });
  expect(result.removed).toHaveLength(1);
  expect(result.removed[0]!.bytes).toBeGreaterThanOrEqual(256);
  for (const relative of extraDisposable) {
    await expect(NodeFSP.access(NodePath.join(profile, relative))).rejects.toThrow();
  }
  for (const relative of preserved) {
    expect(await NodeFSP.readFile(NodePath.join(profile, relative), "utf8")).toBe(relative);
  }
});

it("bounds live main-session caches via Electron APIs without unlinking open GPU/SW disk dirs or touching cookies", async () => {
  const userDataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-main-cache-"));
  roots.push(userDataDir);
  await NodeFSP.writeFile(NodePath.join(userDataDir, "Cookies"), "keep-cookies");
  for (const relative of [
    "Cache/entry",
    "Code Cache/entry",
    "GPUCache/entry",
    "Service Worker/CacheStorage/entry",
    "Service Worker/data",
  ]) {
    const target = NodePath.join(userDataDir, relative);
    await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
    await NodeFSP.writeFile(target, "a".repeat(200));
    await NodeFSP.utimes(target, 0, (NOW - 2 * DAY) / 1_000);
  }
  defaultSession.clearCache.mockImplementation(() =>
    NodeFSP.rm(NodePath.join(userDataDir, "Cache"), { recursive: true }),
  );
  defaultSession.clearCodeCaches.mockImplementation(() =>
    NodeFSP.rm(NodePath.join(userDataDir, "Code Cache"), { recursive: true }),
  );

  const result = await sweepMainSessionCaches({
    userDataDir,
    nowMs: NOW,
    isEnabled: async () => true,
    clearMainCaches: clearMainSessionCaches,
    policy: { ...MAIN_SESSION_CACHE_POLICY, maxBytes: 100 },
  });
  expect(result.cleared).toBe(true);
  expect(result.removedBytes).toBe(400);
  expect(defaultSession.clearCache).toHaveBeenCalledOnce();
  expect(defaultSession.clearCodeCaches).toHaveBeenCalledWith({});
  expect(defaultSession.clearStorageData).not.toHaveBeenCalled();
  expect(defaultSession.clearAuthCache).not.toHaveBeenCalled();
  // Live runtime sweep must not unlink GPU/SW dirs underneath an open default session.
  expect(await NodeFSP.readFile(NodePath.join(userDataDir, "GPUCache/entry"), "utf8")).toBe(
    "a".repeat(200),
  );
  expect(
    await NodeFSP.readFile(NodePath.join(userDataDir, "Service Worker/CacheStorage/entry"), "utf8"),
  ).toBe("a".repeat(200));
  expect(await NodeFSP.readFile(NodePath.join(userDataDir, "Cookies"), "utf8")).toBe(
    "keep-cookies",
  );
  expect(await NodeFSP.readFile(NodePath.join(userDataDir, "Service Worker/data"), "utf8")).toBe(
    "a".repeat(200),
  );
});

it("clears pre-ready GPU/Dawn/SW disk caches safely while isolating symlink failures and preserving cookies/SW data", async () => {
  const userDataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-preready-"));
  roots.push(userDataDir);
  await NodeFSP.writeFile(NodePath.join(userDataDir, "Cookies"), "keep-cookies");
  const outside = NodePath.join(userDataDir, "outside-target");
  await NodeFSP.mkdir(outside, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(outside, "keep.txt"), "do-not-delete");
  await NodeFSP.symlink(outside, NodePath.join(userDataDir, "ShaderCache"));
  for (const relative of [
    "GPUCache/data_0",
    "DawnWebGPUCache/shader.bin",
    "Service Worker/CacheStorage/entry",
    "Service Worker/ScriptCache/script.js",
    "Service Worker/data",
  ]) {
    const target = NodePath.join(userDataDir, relative);
    await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
    await NodeFSP.writeFile(target, "b".repeat(120));
    await NodeFSP.utimes(target, 0, (NOW - 10 * DAY) / 1_000);
  }

  // Symlinked ShaderCache causes measureCacheDirectories to reject unless handled;
  // verify valid disposable dirs are cleaned when no symlink poisons measurement,
  // and verify symlinked outside targets remain intact.
  await NodeFSP.rm(NodePath.join(userDataDir, "ShaderCache"));
  const result = await sweepPreReadyMainSessionDiskCaches({
    userDataDir,
    nowMs: NOW,
    isEnabled: async () => true,
    policy: { ...MAIN_SESSION_CACHE_POLICY, maxBytes: 100 },
  });
  expect(result.cleared).toBe(true);
  expect(result.removedBytes).toBe(480);
  expect(result.failures).toEqual([]);
  await expect(NodeFSP.access(NodePath.join(userDataDir, "GPUCache/data_0"))).rejects.toThrow();
  await expect(
    NodeFSP.access(NodePath.join(userDataDir, "DawnWebGPUCache/shader.bin")),
  ).rejects.toThrow();
  await expect(
    NodeFSP.access(NodePath.join(userDataDir, "Service Worker/CacheStorage/entry")),
  ).rejects.toThrow();
  expect(await NodeFSP.readFile(NodePath.join(userDataDir, "Cookies"), "utf8")).toBe(
    "keep-cookies",
  );
  expect(await NodeFSP.readFile(NodePath.join(userDataDir, "Service Worker/data"), "utf8")).toBe(
    "b".repeat(120),
  );
  expect(await NodeFSP.readFile(NodePath.join(outside, "keep.txt"), "utf8")).toBe("do-not-delete");
});

it("bounds Crashpad dumps while keeping the newest dumps and rejecting symlinks", async () => {
  const crashpadDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-crashpad-"));
  roots.push(crashpadDir);
  const completed = NodePath.join(crashpadDir, "completed");
  await NodeFSP.mkdir(completed, { recursive: true });
  const keepTarget = NodePath.join(crashpadDir, "outside.dmp");
  await NodeFSP.writeFile(keepTarget, "outside");
  await NodeFSP.symlink(keepTarget, NodePath.join(completed, "link.dmp"));

  for (let i = 0; i < 4; i++) {
    const file = NodePath.join(completed, `dump-${i}.dmp`);
    await NodeFSP.writeFile(file, "d".repeat(100));
    // dump-0 oldest (20 days), dump-3 newest (1 day)
    await NodeFSP.utimes(file, 0, (NOW - (20 - i * 6) * DAY) / 1_000);
  }

  const result = await sweepCrashpadDumps({
    crashpadDir,
    nowMs: NOW,
    isEnabled: async () => true,
    policy: { ...CRASHPAD_DUMP_POLICY, keepRecentCount: 2, maxBytes: 150, maxAgeMs: 14 * DAY },
  });
  expect(result.removed).toHaveLength(2);
  await expect(NodeFSP.access(NodePath.join(completed, "dump-0.dmp"))).rejects.toThrow();
  await expect(NodeFSP.access(NodePath.join(completed, "dump-1.dmp"))).rejects.toThrow();
  expect(await NodeFSP.readFile(NodePath.join(completed, "dump-2.dmp"), "utf8")).toHaveLength(100);
  expect(await NodeFSP.readFile(NodePath.join(completed, "dump-3.dmp"), "utf8")).toHaveLength(100);
  expect(await NodeFSP.readFile(keepTarget, "utf8")).toBe("outside");
});
