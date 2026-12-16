// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { detachNodeCompileCacheFromChildren } from "@t3tools/shared/processEnv";

import { nodeCompileCacheRoot, pruneNodeCompileCache } from "./nodeCompileCacheRetention.ts";

let baseDir: string;
let cacheRoot: string;

beforeEach(async () => {
  baseDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-node-compile-cache-"));
  cacheRoot = nodeCompileCacheRoot(baseDir);
  await NodeFSP.mkdir(cacheRoot, { recursive: true });
});

afterEach(async () => {
  await NodeFSP.rm(baseDir, { recursive: true, force: true });
});

async function writeEntries(dir: string, count: number, bytesEach: number): Promise<void> {
  await NodeFSP.mkdir(dir, { recursive: true });
  for (let index = 0; index < count; index += 1) {
    await NodeFSP.writeFile(NodePath.join(dir, `entry-${index}`), Buffer.alloc(bytesEach));
  }
}

describe("pruneNodeCompileCache", () => {
  it("removes other runtimes' folders and leftover tombstones, keeping an in-bounds active folder", async () => {
    const activeDir = NodePath.join(cacheRoot, "v24.15.0-arm64-e27d4a24-501");
    await writeEntries(activeDir, 3, 1_000);
    await writeEntries(NodePath.join(cacheRoot, "v26.13.0-arm64-310b2ce3-501"), 5, 100);
    await writeEntries(NodePath.join(cacheRoot, "v24.15.0-arm64-cf738c9d-501"), 2, 100);
    await writeEntries(NodePath.join(cacheRoot, ".pruning-v22.19.0-arm64-1-0"), 2, 100);

    const result = await pruneNodeCompileCache({
      cacheRoot,
      activeDir,
      maxBytes: 10_000,
      platform: "darwin",
    });

    expect(result).toEqual({
      removedEntries: 3,
      skippedEntries: 0,
      activeBytes: 3_000,
      wipedActive: false,
    });
    expect(await NodeFSP.readdir(cacheRoot)).toEqual(["v24.15.0-arm64-e27d4a24-501"]);
    expect((await NodeFSP.readdir(activeDir)).length).toBe(3);
  });

  it("wipes an over-limit active folder and recreates it empty for this process's exit flush", async () => {
    const activeDir = NodePath.join(cacheRoot, "v24.15.0-arm64-e27d4a24-501");
    await writeEntries(activeDir, 20, 1_000);

    const result = await pruneNodeCompileCache({
      cacheRoot,
      activeDir,
      maxBytes: 5_000,
      platform: "darwin",
    });

    expect(result?.wipedActive).toBe(true);
    // Measurement stops just past the limit instead of walking every entry.
    expect(result?.activeBytes).toBe(6_000);
    expect(await NodeFSP.readdir(cacheRoot)).toEqual(["v24.15.0-arm64-e27d4a24-501"]);
    expect(await NodeFSP.readdir(activeDir)).toEqual([]);
  });

  it("does nothing when the cache is disabled or lives outside the Solla cache folder", async () => {
    const stale = NodePath.join(cacheRoot, "v26.13.0-arm64-310b2ce3-501");
    await writeEntries(stale, 2, 100);
    const elsewhere = NodePath.join(baseDir, "elsewhere", "v24.15.0-arm64-e27d4a24-501");

    expect(
      await pruneNodeCompileCache({
        cacheRoot,
        activeDir: undefined,
        maxBytes: 1,
        platform: "darwin",
      }),
    ).toBeNull();
    expect(
      await pruneNodeCompileCache({
        cacheRoot,
        activeDir: elsewhere,
        maxBytes: 1,
        platform: "darwin",
      }),
    ).toBeNull();
    expect((await NodeFSP.readdir(stale)).length).toBe(2);
  });

  it("removes a link inside the cache folder without touching its target", async () => {
    const activeDir = NodePath.join(cacheRoot, "v24.15.0-arm64-e27d4a24-501");
    await writeEntries(activeDir, 1, 10);
    const outside = NodePath.join(baseDir, "userdata");
    await writeEntries(outside, 2, 10);
    await NodeFSP.symlink(outside, NodePath.join(cacheRoot, "v22.20.0-arm64-0-501"), "junction");

    const result = await pruneNodeCompileCache({
      cacheRoot,
      activeDir,
      maxBytes: 10_000,
      platform: "darwin",
    });

    expect(result?.removedEntries).toBe(1);
    expect(await NodeFSP.readdir(cacheRoot)).toEqual(["v24.15.0-arm64-e27d4a24-501"]);
    expect((await NodeFSP.readdir(outside)).length).toBe(2);
  });

  it("empties a large stale folder across several batches, including nested folders", async () => {
    const activeDir = NodePath.join(cacheRoot, "v24.15.0-arm64-e27d4a24-501");
    const stale = NodePath.join(cacheRoot, "v26.13.0-arm64-310b2ce3-501");
    await writeEntries(stale, 1_100, 1);
    await writeEntries(NodePath.join(stale, "nested", "deeper"), 3, 1);

    const result = await pruneNodeCompileCache({
      cacheRoot,
      activeDir,
      maxBytes: 10_000,
      platform: "darwin",
    });

    expect(result?.removedEntries).toBe(1);
    expect(await NodeFSP.readdir(cacheRoot)).toEqual([]);
  });

  it("matches the active folder case-insensitively on Windows", async () => {
    const onDisk = NodePath.join(cacheRoot, "v24.15.0-x64-e27d4a24");
    await writeEntries(onDisk, 1, 10);

    const result = await pruneNodeCompileCache({
      cacheRoot,
      activeDir: NodePath.join(cacheRoot, "V24.15.0-X64-E27D4A24"),
      maxBytes: 10_000,
      platform: "win32",
    });

    expect(result?.removedEntries).toBe(0);
    expect(await NodeFSP.readdir(cacheRoot)).toEqual(["v24.15.0-x64-e27d4a24"]);
  });

  it("treats a missing cache folder as empty", async () => {
    await NodeFSP.rm(cacheRoot, { recursive: true });
    const result = await pruneNodeCompileCache({
      cacheRoot,
      activeDir: NodePath.join(cacheRoot, "v24.15.0-arm64-e27d4a24-501"),
      maxBytes: 1,
      platform: "darwin",
    });
    expect(result).toEqual({
      removedEntries: 0,
      skippedEntries: 0,
      activeBytes: 0,
      wipedActive: false,
    });
  });
});

describe("detachNodeCompileCacheFromChildren", () => {
  it("removes only NODE_COMPILE_CACHE", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", NODE_COMPILE_CACHE: "/tmp/cache" };
    detachNodeCompileCacheFromChildren(env);
    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  it("keeps the server's own compile cache while its children start without it", () => {
    // The same sequence the server entry runs: Node enables the cache from the
    // env at boot, the entry detaches it, and later spawns inherit process.env.
    const processEnvUrl = NodeURL.pathToFileURL(
      NodePath.join(import.meta.dirname, "../../../packages/shared/src/processEnv.ts"),
    ).href;
    const script = [
      `import module from "node:module";`,
      `import { spawnSync } from "node:child_process";`,
      `import { detachNodeCompileCacheFromChildren } from ${JSON.stringify(processEnvUrl)};`,
      `detachNodeCompileCacheFromChildren(process.env);`,
      `const child = spawnSync(process.execPath, ["-p", "process.env.NODE_COMPILE_CACHE ?? 'unset'"], { encoding: "utf8" });`,
      `console.log(JSON.stringify({ active: module.getCompileCacheDir() ?? null, child: child.stdout.trim() }));`,
    ].join("\n");
    const run = NodeChildProcess.spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8", env: { ...process.env, NODE_COMPILE_CACHE: cacheRoot } },
    );

    expect(run.status, run.stderr).toBe(0);
    const output = JSON.parse(run.stdout.trim()) as { active: string | null; child: string };
    expect(output.child).toBe("unset");
    expect(output.active).not.toBeNull();
    // The folder the retention sweep keeps is the one Node reports here.
    expect(NodePath.dirname(output.active ?? "")).toBe(cacheRoot);
  });
});
