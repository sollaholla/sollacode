// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  computeIconsCacheKey,
  computeMacSpeechTranscriberCacheKey,
  computeResourceMonitorCacheKey,
  computeStageDepsCacheKey,
  copyTreeFast,
  hashJsonValue,
  hashPaths,
  populateCacheDirAtomic,
  pruneCacheEntries,
  resolveDesktopCacheDir,
  resolveGitCommonRepoRoot,
} from "./desktop-build-cache.ts";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    NodeFS.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("desktop-build-cache", () => {
  it("resolves default, custom, and disabled cache directories", () => {
    expect(resolveDesktopCacheDir({ repoRoot: "/repo" })).toBe("/repo/.solla-cache/desktop-build");
    expect(resolveDesktopCacheDir({ repoRoot: "/tmp/worktree", commonRepoRoot: "/repo" })).toBe(
      "/repo/.solla-cache/desktop-build",
    );
    expect(resolveDesktopCacheDir({ repoRoot: "/repo", noCache: true })).toBeUndefined();
    expect(resolveDesktopCacheDir({ repoRoot: "/repo", cacheDir: "custom/cache" })).toBe(
      "/repo/custom/cache",
    );
    expect(resolveGitCommonRepoRoot(makeTempDir("solla-no-git-"))).toBeUndefined();
  });

  it("produces canonical hashes independent of object key order", () => {
    expect(hashJsonValue({ b: 2, a: { y: 1, x: 0 } })).toBe(
      hashJsonValue({ a: { x: 0, y: 1 }, b: 2 }),
    );
    expect(hashJsonValue({ a: 1, b: undefined })).toBe(hashJsonValue({ a: 1 }));
    expect(hashJsonValue({ a: 1 })).not.toBe(hashJsonValue({ a: 2 }));
  });

  it("invalidates resource-monitor, speech helper, icon, and stage-deps keys when inputs change", () => {
    const repo = makeTempDir("solla-cache-keys-");
    NodeFS.mkdirSync(NodePath.join(repo, "native/resource-monitor/src"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(repo, "apps/desktop/resources/native"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(repo, "patches"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(repo, "native/resource-monitor/Cargo.toml"), "v1");
    NodeFS.writeFileSync(NodePath.join(repo, "native/resource-monitor/Cargo.lock"), "lock1");
    NodeFS.writeFileSync(NodePath.join(repo, "native/resource-monitor/src/main.rs"), "fn main(){}");
    NodeFS.writeFileSync(
      NodePath.join(repo, "apps/desktop/resources/native/MacSpeechTranscriber.swift"),
      "swift-v1",
    );
    NodeFS.writeFileSync(NodePath.join(repo, "icon.png"), "png-v1");
    NodeFS.writeFileSync(NodePath.join(repo, "pnpm-lock.yaml"), "lockfile-v1");
    NodeFS.writeFileSync(NodePath.join(repo, "patches/effect.patch"), "patch-v1");

    const rmKey1 = computeResourceMonitorCacheKey({
      repoRoot: repo,
      platform: "mac",
      arch: "arm64",
      rustTargets: ["aarch64-apple-darwin"],
      rustcVersion: "rustc 1.85.0",
    });
    NodeFS.writeFileSync(
      NodePath.join(repo, "native/resource-monitor/src/main.rs"),
      'fn main(){println!("hi");}',
    );
    const rmKey2 = computeResourceMonitorCacheKey({
      repoRoot: repo,
      platform: "mac",
      arch: "arm64",
      rustTargets: ["aarch64-apple-darwin"],
      rustcVersion: "rustc 1.85.0",
    });
    expect(rmKey1).not.toBe(rmKey2);

    const speechKey1 = computeMacSpeechTranscriberCacheKey({
      repoRoot: repo,
      arch: "arm64",
      targets: ["arm64-apple-macosx26.0"],
      swiftcVersion: "swift 6.1",
    });
    NodeFS.writeFileSync(
      NodePath.join(repo, "apps/desktop/resources/native/MacSpeechTranscriber.swift"),
      "swift-v2",
    );
    const speechKey2 = computeMacSpeechTranscriberCacheKey({
      repoRoot: repo,
      arch: "arm64",
      targets: ["arm64-apple-macosx26.0"],
      swiftcVersion: "swift 6.1",
    });
    expect(speechKey1).not.toBe(speechKey2);

    const iconKey1 = computeIconsCacheKey({
      platform: "mac",
      sourcePath: NodePath.join(repo, "icon.png"),
    });
    NodeFS.writeFileSync(NodePath.join(repo, "icon.png"), "png-v2");
    const iconKey2 = computeIconsCacheKey({
      platform: "mac",
      sourcePath: NodePath.join(repo, "icon.png"),
    });
    expect(iconKey1).not.toBe(iconKey2);

    const depsBase = {
      repoRoot: repo,
      platform: "mac",
      arch: "arm64",
      hostPlatform: "darwin",
      hostArch: "arm64",
      electronVersion: "41.5.0",
      packageManager: "pnpm@11.10.0",
      dependencies: { effect: "4.0.0", "node-pty": "1.1.0" },
      stageWorkspaceConfig: { supportedArchitectures: { os: ["darwin"], cpu: ["arm64"] } },
      patchFiles: ["patches/effect.patch"],
    };
    const depsKey1 = computeStageDepsCacheKey(depsBase);
    // Lockfile change invalidates.
    NodeFS.writeFileSync(NodePath.join(repo, "pnpm-lock.yaml"), "lockfile-v2");
    const depsKey2 = computeStageDepsCacheKey(depsBase);
    expect(depsKey1).not.toBe(depsKey2);
    // Patch change invalidates.
    NodeFS.writeFileSync(NodePath.join(repo, "patches/effect.patch"), "patch-v2");
    const depsKey3 = computeStageDepsCacheKey(depsBase);
    expect(depsKey2).not.toBe(depsKey3);
    // Electron version bump invalidates.
    const depsKey4 = computeStageDepsCacheKey({ ...depsBase, electronVersion: "42.0.0" });
    expect(depsKey3).not.toBe(depsKey4);
  });

  it("copies directory trees preserving relative symlinks and populates cache atomically", async () => {
    const root = makeTempDir("solla-cache-copy-");
    const source = NodePath.join(root, "src-node_modules");
    const pkgDir = NodePath.join(source, ".pnpm/foo@1.0.0/node_modules/foo");
    NodeFS.mkdirSync(pkgDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(pkgDir, "index.js"), "module.exports = 42;\n");
    NodeFS.symlinkSync(".pnpm/foo@1.0.0/node_modules/foo", NodePath.join(source, "foo"));

    const cacheEntry = NodePath.join(root, "cache", "mac-arm64-abc");
    await populateCacheDirAtomic(cacheEntry, (tempDir) => {
      copyTreeFast(source, NodePath.join(tempDir, "node_modules"));
    });
    // Second concurrent populate to the same entry succeeds cleanly without throwing.
    await populateCacheDirAtomic(cacheEntry, (tempDir) => {
      copyTreeFast(source, NodePath.join(tempDir, "node_modules"));
    });

    const restored = NodePath.join(root, "restored", "node_modules");
    copyTreeFast(NodePath.join(cacheEntry, "node_modules"), restored);
    expect(NodeFS.lstatSync(NodePath.join(restored, "foo")).isSymbolicLink()).toBe(true);
    expect(NodeFS.readlinkSync(NodePath.join(restored, "foo"))).toBe(
      ".pnpm/foo@1.0.0/node_modules/foo",
    );
    // Mutating the restored copy does not mutate the cache.
    NodeFS.writeFileSync(NodePath.join(restored, "foo/index.js"), "module.exports = 99;\n");
    expect(
      NodeFS.readFileSync(NodePath.join(cacheEntry, "node_modules/foo/index.js"), "utf8"),
    ).toBe("module.exports = 42;\n");
  });

  it("prunes stale cache entries while keeping the newest entries and ignoring in-flight temp dirs", () => {
    const bucket = makeTempDir("solla-cache-prune-");
    const makeEntry = (name: string, mtimeSeconds: number) => {
      const dir = NodePath.join(bucket, name);
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.utimesSync(dir, mtimeSeconds, mtimeSeconds);
    };
    makeEntry("mac-arm64-old", 1000);
    makeEntry("mac-arm64-mid", 2000);
    makeEntry("mac-arm64-new", 3000);
    makeEntry("mac-arm64-inflight.tmp-123-abc", 500);
    makeEntry("win-x64-other", 500);

    pruneCacheEntries(bucket, { prefix: "mac-arm64-", maxEntries: 2 });

    expect(NodeFS.readdirSync(bucket).sort()).toEqual([
      "mac-arm64-inflight.tmp-123-abc",
      "mac-arm64-mid",
      "mac-arm64-new",
      "win-x64-other",
    ]);
  });

  it("records missing files distinctly in path hashes", () => {
    const root = makeTempDir("solla-cache-missing-");
    const hashMissing = hashPaths(["optional.txt"], root);
    NodeFS.writeFileSync(NodePath.join(root, "optional.txt"), "");
    const hashPresent = hashPaths(["optional.txt"], root);
    expect(hashMissing).not.toBe(hashPresent);
  });
});
