// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  precompressDirectory,
  resolvePrecompressCacheDir,
  writeWebBuildManifest,
} from "../buildPerformance";

const createdDirs: Array<string> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

describe("precompressAssets cache", () => {
  it("resolves default, custom, and disabled cache directories", () => {
    expect(resolvePrecompressCacheDir("/repo", {})).toBe("/repo/.solla-cache/precompress-br");
    expect(resolvePrecompressCacheDir("/repo", { T3CODE_PRECOMPRESS_CACHE: "0" })).toBeUndefined();
    expect(
      resolvePrecompressCacheDir("/repo", { T3CODE_PRECOMPRESS_CACHE: "false" }),
    ).toBeUndefined();
    expect(
      resolvePrecompressCacheDir("/repo", { T3CODE_PRECOMPRESS_CACHE_DIR: "custom-cache/br" }),
    ).toBe("/repo/custom-cache/br");
  });

  it("caches compressed output and invalidates cleanly when file contents change", async () => {
    const root = await makeTempDir("solla-precompress-");
    const assetsDir = NodePath.join(root, "assets");
    const cacheDir = NodePath.join(root, "cache");
    await NodeFSP.mkdir(assetsDir, { recursive: true });

    const assetPath = NodePath.join(assetsDir, "bundle.js");
    const v1 = `export const payload = ${JSON.stringify("hello-world-".repeat(400))};\n`;
    await NodeFSP.writeFile(assetPath, v1, "utf8");

    const first = await precompressDirectory(assetsDir, { cacheDir, quality: 5 });
    expect(first).toEqual({
      compressedCount: 1,
      cacheHits: 0,
      cacheMisses: 1,
      skippedCount: 0,
    });
    const br1 = await NodeFSP.readFile(`${assetPath}.br`);
    expect(NodeZlib.brotliDecompressSync(br1).toString("utf8")).toBe(v1);

    // Repeat with unchanged file hits cache and produces identical Brotli bytes.
    await NodeFSP.rm(`${assetPath}.br`);
    const second = await precompressDirectory(assetsDir, { cacheDir, quality: 5 });
    expect(second).toEqual({
      compressedCount: 1,
      cacheHits: 1,
      cacheMisses: 0,
      skippedCount: 0,
    });
    const br2 = await NodeFSP.readFile(`${assetPath}.br`);
    expect(br2.equals(br1)).toBe(true);

    // Editing file contents invalidates cache cleanly and writes updated Brotli payload.
    const v2 = `export const payload = ${JSON.stringify("updated-content-".repeat(400))};\n`;
    await NodeFSP.writeFile(assetPath, v2, "utf8");
    const third = await precompressDirectory(assetsDir, { cacheDir, quality: 5 });
    expect(third).toEqual({
      compressedCount: 1,
      cacheHits: 0,
      cacheMisses: 1,
      skippedCount: 0,
    });
    const br3 = await NodeFSP.readFile(`${assetPath}.br`);
    expect(NodeZlib.brotliDecompressSync(br3).toString("utf8")).toBe(v2);
  });

  it("caches incompressible skip markers and enforces bounded cache eviction", async () => {
    const root = await makeTempDir("solla-precompress-skip-");
    const assetsDir = NodePath.join(root, "assets");
    const cacheDir = NodePath.join(root, "cache");
    await NodeFSP.mkdir(assetsDir, { recursive: true });

    // Random bytes cannot compress by 10%.
    const randomBytes = NodeCrypto.randomBytes(4096);
    const randomPath = NodePath.join(assetsDir, "random.wasm");
    await NodeFSP.writeFile(randomPath, randomBytes);

    const first = await precompressDirectory(assetsDir, { cacheDir, quality: 4 });
    expect(first).toEqual({
      compressedCount: 0,
      cacheHits: 0,
      cacheMisses: 1,
      skippedCount: 1,
    });
    await expect(NodeFSP.stat(`${randomPath}.br`)).rejects.toThrow();

    const second = await precompressDirectory(assetsDir, { cacheDir, quality: 4 });
    expect(second).toEqual({
      compressedCount: 0,
      cacheHits: 1,
      cacheMisses: 0,
      skippedCount: 1,
    });

    // Write three compressible files with a 2-entry cache limit and verify pruning runs.
    for (let index = 0; index < 3; index += 1) {
      await NodeFSP.writeFile(
        NodePath.join(assetsDir, `chunk-${index}.js`),
        `export const chunk${index} = "${`item-${index}-`.repeat(300)}";\n`,
        "utf8",
      );
    }
    await precompressDirectory(assetsDir, { cacheDir, quality: 4, maxCacheEntries: 2 });
    const remainingEntries = (await NodeFSP.readdir(cacheDir)).filter(
      (name) => name.endsWith(".br") || name.endsWith(".skip"),
    );
    expect(remainingEntries.length).toBeLessThanOrEqual(2);
  });

  it("writes a deterministic web build manifest that changes when any dist file changes", async () => {
    const root = await makeTempDir("solla-web-manifest-");
    const distDir = NodePath.join(root, "dist");
    const manifestPath = NodePath.join(root, "manifest.json");
    await NodeFSP.mkdir(NodePath.join(distDir, "assets"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(distDir, "index.html"), "<html>v1</html>", "utf8");
    await NodeFSP.writeFile(NodePath.join(distDir, "assets", "app.js"), "console.log(1);", "utf8");

    const m1 = await writeWebBuildManifest(distDir, manifestPath);
    expect(m1.schemaVersion).toBe(1);
    expect(m1.files.map((entry) => entry.path)).toEqual(["assets/app.js", "index.html"]);

    await NodeFSP.writeFile(NodePath.join(distDir, "index.html"), "<html>v2</html>", "utf8");
    const m2 = await writeWebBuildManifest(distDir, manifestPath);
    expect(m2.files.find((entry) => entry.path === "index.html")?.sha256).not.toBe(
      m1.files.find((entry) => entry.path === "index.html")?.sha256,
    );
  });
});
