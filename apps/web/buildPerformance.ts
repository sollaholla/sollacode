/**
 * Build steps that make the web app quicker to load over a slow link, such as
 * a phone on a cellular network.
 *
 * Measured on a throttled 3G link (2026-11): preloading or prefetching the
 * chat view from the page made a slow-3G load worse. It competed with the
 * main bundle and the app's first requests (a 1 KB sign-in check took six
 * seconds), so the chat view is left to load when the router asks for it.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import type { Plugin } from "vite-plus";

const brotliCompress = NodeUtil.promisify(NodeZlib.brotliCompress);

const COMPRESSIBLE_EXTENSIONS = new Set([".js", ".mjs", ".css", ".svg", ".json", ".html", ".wasm"]);
const MIN_BYTES = 1024;
/** Keep a copy only when it saves at least this share of the file. */
const MIN_SAVING = 0.1;
// Quality 9 is ~26x faster than quality 11 on CI (~2s vs ~44s on large JS bundles)
// while staying within ~2 percentage points of maximum compression ratio.
const BROTLI_QUALITY = 9;
const CONCURRENCY = 8;
const DEFAULT_MAX_CACHE_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_CACHE_ENTRIES = 2000;
const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
  "..",
);
export const WEB_BUILD_MANIFEST_RELATIVE_PATH = NodePath.join(
  ".solla-cache",
  "web-build-manifest.json",
);

export interface WebBuildManifestFile {
  readonly path: string;
  readonly sha256: string;
}

export interface WebBuildManifest {
  readonly schemaVersion: 1;
  readonly files: ReadonlyArray<WebBuildManifestFile>;
}

/**
 * Records the exact relative paths and SHA-256 digests of every file produced
 * inside `distDir`. Downstream tasks (`t3#build`) read this manifest so a
 * non-cleaning task-cache restore can never leak stale hashed chunks into the
 * server bundle.
 */
export async function writeWebBuildManifest(
  distDir: string,
  manifestPath = NodePath.join(REPO_ROOT, WEB_BUILD_MANIFEST_RELATIVE_PATH),
): Promise<WebBuildManifest> {
  const entries = await NodeFSP.readdir(distDir, { recursive: true }).catch(() => [] as string[]);
  const relativeFiles: Array<string> = [];
  for (const entry of entries) {
    const normalized = String(entry).replaceAll("\\", "/");
    const fullPath = NodePath.join(distDir, normalized);
    const stat = await NodeFSP.stat(fullPath).catch(() => undefined);
    if (stat?.isFile()) {
      relativeFiles.push(normalized);
    }
  }
  relativeFiles.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

  const files = Array.from<WebBuildManifestFile>({ length: relativeFiles.length });
  let next = 0;
  const worker = async () => {
    while (next < relativeFiles.length) {
      const index = next++;
      const relativePath = relativeFiles[index]!;
      const data = await NodeFSP.readFile(NodePath.join(distDir, relativePath));
      files[index] = {
        path: relativePath,
        sha256: sha256Hex(data),
      };
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, Math.max(1, relativeFiles.length)) }, worker),
  );

  const manifest: WebBuildManifest = {
    schemaVersion: 1,
    files,
  };
  await NodeFSP.mkdir(NodePath.dirname(manifestPath), { recursive: true });
  await writeFileAtomic(manifestPath, `${JSON.stringify(manifest)}\n`);
  return manifest;
}

export interface PrecompressDirectoryOptions {
  readonly cacheDir?: string | undefined;
  readonly maxCacheBytes?: number;
  readonly maxCacheEntries?: number;
  readonly quality?: number;
}

export interface PrecompressStats {
  readonly compressedCount: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly skippedCount: number;
}

export function resolvePrecompressCacheDir(
  repoRoot = REPO_ROOT,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const toggle = env.T3CODE_PRECOMPRESS_CACHE?.trim().toLowerCase();
  if (toggle === "0" || toggle === "false" || toggle === "off") {
    return undefined;
  }
  const configured = env.T3CODE_PRECOMPRESS_CACHE_DIR?.trim();
  if (configured) {
    return NodePath.resolve(repoRoot, configured);
  }
  return NodePath.join(repoRoot, ".solla-cache", "precompress-br");
}

function sha256Hex(data: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

async function writeFileAtomic(targetPath: string, data: Uint8Array | string): Promise<void> {
  const tempPath = `${targetPath}.tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`;
  try {
    await NodeFSP.writeFile(tempPath, data);
    await NodeFSP.rename(tempPath, targetPath);
  } catch (error) {
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function prunePrecompressCache(
  cacheDir: string,
  maxCacheBytes: number,
  maxCacheEntries: number,
): Promise<void> {
  const names = await NodeFSP.readdir(cacheDir).catch(() => [] as string[]);
  const entries: Array<{ readonly path: string; readonly size: number; readonly mtimeMs: number }> =
    [];
  let totalBytes = 0;

  for (const name of names) {
    if (!name.endsWith(".br") && !name.endsWith(".skip")) continue;
    const entryPath = NodePath.join(cacheDir, name);
    const stat = await NodeFSP.stat(entryPath).catch(() => undefined);
    if (!stat?.isFile()) continue;
    entries.push({ path: entryPath, size: stat.size, mtimeMs: stat.mtimeMs });
    totalBytes += stat.size;
  }

  if (totalBytes <= maxCacheBytes && entries.length <= maxCacheEntries) {
    return;
  }

  // Evict least-recently-used entries first.
  entries.sort((left, right) => left.mtimeMs - right.mtimeMs);
  let remainingCount = entries.length;
  for (const entry of entries) {
    if (totalBytes <= maxCacheBytes && remainingCount <= maxCacheEntries) {
      break;
    }
    await NodeFSP.rm(entry.path, { force: true }).catch(() => undefined);
    totalBytes -= entry.size;
    remainingCount -= 1;
  }
}

/**
 * Compresses compressible files in `assetsDir` to `<file>.br` using Brotli,
 * reusing a content-addressed cache when `options.cacheDir` is provided.
 *
 * Files are scheduled largest-first so large immutable assets (such as the
 * 23 MB ONNX WASM binary) start immediately rather than tail-blocking the pool.
 */
export async function precompressDirectory(
  assetsDir: string,
  options: PrecompressDirectoryOptions = {},
): Promise<PrecompressStats> {
  const quality = options.quality ?? BROTLI_QUALITY;
  const cacheDir = options.cacheDir;
  const maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
  const maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;

  const rawEntries = await NodeFSP.readdir(assetsDir, { recursive: true }).catch(
    () => [] as string[],
  );
  const candidates: Array<{ readonly path: string; readonly size: number }> = [];
  for (const entry of rawEntries) {
    const filePath = NodePath.join(assetsDir, String(entry));
    if (!COMPRESSIBLE_EXTENSIONS.has(NodePath.extname(filePath))) continue;
    const stat = await NodeFSP.stat(filePath).catch(() => undefined);
    if (!stat?.isFile() || stat.size < MIN_BYTES) continue;
    candidates.push({ path: filePath, size: stat.size });
  }

  // Schedule largest files first so the slowest uncached asset never starts last.
  candidates.sort((left, right) => right.size - left.size);

  let activeCacheDir = cacheDir;
  if (activeCacheDir) {
    try {
      await NodeFSP.mkdir(activeCacheDir, { recursive: true });
    } catch {
      activeCacheDir = undefined;
    }
  }

  let next = 0;
  let compressedCount = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  let skippedCount = 0;
  let wroteToCache = false;
  const now = new Date();

  const worker = async () => {
    while (next < candidates.length) {
      const candidate = candidates[next++]!;
      const data = await NodeFSP.readFile(candidate.path);
      if (data.length < MIN_BYTES) {
        skippedCount += 1;
        continue;
      }

      const key = activeCacheDir ? `${sha256Hex(data)}-q${quality}` : undefined;
      const cachedBrPath =
        activeCacheDir && key ? NodePath.join(activeCacheDir, `${key}.br`) : undefined;
      const cachedSkipPath =
        activeCacheDir && key ? NodePath.join(activeCacheDir, `${key}.skip`) : undefined;

      if (cachedBrPath && cachedSkipPath) {
        const cachedBr = await NodeFSP.readFile(cachedBrPath).catch(() => undefined);
        if (cachedBr !== undefined) {
          await NodeFSP.writeFile(`${candidate.path}.br`, cachedBr);
          await NodeFSP.utimes(cachedBrPath, now, now).catch(() => undefined);
          cacheHits += 1;
          compressedCount += 1;
          continue;
        }
        const skipStat = await NodeFSP.stat(cachedSkipPath).catch(() => undefined);
        if (skipStat?.isFile()) {
          await NodeFSP.utimes(cachedSkipPath, now, now).catch(() => undefined);
          cacheHits += 1;
          skippedCount += 1;
          continue;
        }
      }

      cacheMisses += 1;
      const compressed = await brotliCompress(data, {
        params: {
          [NodeZlib.constants.BROTLI_PARAM_QUALITY]: quality,
          [NodeZlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length,
        },
      });
      if (compressed.length > data.length * (1 - MIN_SAVING)) {
        skippedCount += 1;
        if (cachedSkipPath) {
          await writeFileAtomic(cachedSkipPath, "").catch(() => undefined);
          wroteToCache = true;
        }
        continue;
      }

      await NodeFSP.writeFile(`${candidate.path}.br`, compressed);
      compressedCount += 1;
      if (cachedBrPath) {
        await writeFileAtomic(cachedBrPath, compressed).catch(() => undefined);
        wroteToCache = true;
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, Math.max(1, candidates.length)) }, worker),
  );

  if (activeCacheDir && wroteToCache) {
    await prunePrecompressCache(activeCacheDir, maxCacheBytes, maxCacheEntries).catch(
      () => undefined,
    );
  }

  return {
    compressedCount,
    cacheHits,
    cacheMisses,
    skippedCount,
  };
}

/**
 * Writes a Brotli copy (`<file>.br`) beside each compressible hashed asset.
 *
 * The server sends that copy to browsers that accept `br`, so a cold load
 * costs about 20% fewer bytes than its on-the-fly gzip, with no compression
 * work per request. Only `assets/` is covered: those files are content-hashed
 * and never rewritten after the build (branding only touches icons and the
 * page shell), so a copy cannot go stale.
 */
export function precompressAssets(options: PrecompressDirectoryOptions = {}): Plugin {
  let outDir = "dist";
  return {
    name: "solla:precompress-assets",
    apply: "build",
    configResolved(config) {
      outDir = NodePath.resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      const assetsDir = NodePath.join(outDir, "assets");
      const cacheDir =
        options.cacheDir !== undefined ? options.cacheDir : resolvePrecompressCacheDir();
      await precompressDirectory(assetsDir, {
        ...options,
        cacheDir,
      });
      await writeWebBuildManifest(outDir);
    },
  };
}
