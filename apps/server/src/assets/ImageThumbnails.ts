// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { scrubServerProcessEnv } from "@t3tools/shared/processEnv";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";

/** Longest side of a thumbnail: sharp on a phone's 44-point tiles and the 112-point gallery. */
export const THUMBNAIL_MAX_PX = 320;
/**
 * Every longest side a client may ask for. 320 is the tile size; 640 fills a
 * chat bubble's image grid, 1024 a full-width picture on a phone, and 2048 the
 * enlarged viewer on a phone or desktop screen, each at a fraction of a
 * screenshot's bytes (a 1920x1080 PNG of 342 KB is 109 KB at 1024). A fixed
 * list keeps the cache to four copies per image at most.
 */
export const THUMBNAIL_SIZES = [THUMBNAIL_MAX_PX, 640, 1024, 2048] as const;
export type ThumbnailSize = (typeof THUMBNAIL_SIZES)[number];
/** Smaller images are sent as they are; `sips` would only enlarge them. */
export const THUMBNAIL_MIN_SOURCE_BYTES = 96 * 1024;
/** Larger images are sent as-is without loading huge buffers into the resize worker or `sips`. */
export const THUMBNAIL_MAX_SOURCE_BYTES = 50 * 1024 * 1024;
/** Longest side of a favicon copy: sharp at 16 points on a 3x screen. */
export const FAVICON_MAX_PX = 64;
/** Favicons at or under this size are sent as they are. */
export const FAVICON_MIN_SOURCE_BYTES = 16 * 1024;
const THUMBNAIL_JPEG_QUALITY = 70;
/** Past this the decoded pixels alone would take over 160 MB; the original is sent. */
const THUMBNAIL_MAX_SOURCE_PIXELS = 40_000_000;
/** Formats `sips` reads. GIF, SVG and ICO stay as they are so animations and icons survive. */
const THUMBNAIL_SOURCE_EXTENSIONS = new Set([
  ".avif",
  ".heic",
  ".heif",
  ".jpeg",
  ".jpg",
  ".png",
  ".webp",
]);
const THUMBNAIL_TIMEOUT = Duration.seconds(10);
const THUMBNAIL_CONCURRENCY = 2;
/** Thumbnails are rebuilt on demand, so old ones only take space. */
const THUMBNAIL_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const THUMBNAIL_MAX_BYTES = 512 * 1024 * 1024;
const TEMP_THUMBNAIL_MAX_AGE_MS = 10 * 60 * 1000;
const TEMP_THUMBNAIL_SUFFIX = ".tmp.jpg";
const TEMP_FAVICON_SUFFIX = ".tmp.png";
const THUMBNAIL_SOURCE_SUFFIX = ".src";
const THUMBNAIL_PRUNE_INTERVAL = Duration.hours(6);

export interface ThumbnailCacheEntry {
  readonly file: string;
  readonly size: number;
  readonly modifiedMs: number;
}

export interface PruneThumbnailCacheResult {
  readonly removedOrphans: number;
  readonly removedExpiredOrOverBudget: number;
  readonly reclaimedBytes: number;
}

function isTempThumbnailFile(file: string): boolean {
  return file.endsWith(TEMP_THUMBNAIL_SUFFIX) || file.endsWith(TEMP_FAVICON_SUFFIX);
}

export function planThumbnailCachePrune(
  entries: ReadonlyArray<ThumbnailCacheEntry>,
  options: {
    readonly nowMs: number;
    readonly maxAgeMs?: number;
    readonly tempMaxAgeMs?: number;
    readonly maxBytes?: number;
  },
): ReadonlyArray<string> {
  const maxAgeMs = options.maxAgeMs ?? THUMBNAIL_MAX_AGE_MS;
  const tempMaxAgeMs = options.tempMaxAgeMs ?? TEMP_THUMBNAIL_MAX_AGE_MS;
  const maxBytes = options.maxBytes ?? THUMBNAIL_MAX_BYTES;
  const toRemove: Array<string> = [];
  const retained: Array<ThumbnailCacheEntry> = [];
  for (const entry of entries) {
    const ageMs = options.nowMs - entry.modifiedMs;
    const expiredTemp = isTempThumbnailFile(entry.file) && ageMs > tempMaxAgeMs;
    if (expiredTemp || ageMs > maxAgeMs) {
      toRemove.push(entry.file);
    } else {
      retained.push(entry);
    }
  }
  let totalBytes = retained.reduce((sum, entry) => sum + entry.size, 0);
  if (totalBytes > maxBytes) {
    const oldestFirst = retained.toSorted(
      (a, b) => a.modifiedMs - b.modifiedMs || a.file.localeCompare(b.file),
    );
    for (const entry of oldestFirst) {
      if (totalBytes <= maxBytes) break;
      toRemove.push(entry.file);
      totalBytes -= entry.size;
    }
  }
  return toRemove;
}

/**
 * Sweeps a thumbnail cache directory for:
 * 1. Orphaned thumbnails whose recorded `.src` attachment file no longer exists on disk,
 * 2. Dangling `.src` sidecars and stale temporary resize outputs,
 * 3. Expired (>30d) and over-budget (>512 MiB oldest-first) thumbnails.
 * Never follows symlinks.
 */
export async function pruneThumbnailCacheDir(input: {
  readonly directory: string;
  readonly nowMs?: number;
  readonly maxAgeMs?: number;
  readonly tempMaxAgeMs?: number;
  readonly maxBytes?: number;
}): Promise<PruneThumbnailCacheResult> {
  // @effect-diagnostics-next-line globalDate:off
  const nowMs = input.nowMs ?? Date.now();
  let removedOrphans = 0;
  let removedExpiredOrOverBudget = 0;
  let reclaimedBytes = 0;

  const dirStat = await NodeFSP.lstat(input.directory).catch(() => null);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { removedOrphans, removedExpiredOrOverBudget, reclaimedBytes };
  }

  const names = await NodeFSP.readdir(input.directory).catch(() => []);
  const nameSet = new Set(names);
  const removedFiles = new Set<string>();
  const remainingEntries: Array<ThumbnailCacheEntry> = [];

  // Pass 1: sweep orphaned thumbnails via `.src` sidecars and dangling `.src` files.
  for (const name of names) {
    if (!name.endsWith(THUMBNAIL_SOURCE_SUFFIX)) continue;
    const sidecarPath = NodePath.join(input.directory, name);
    const sidecarStat = await NodeFSP.lstat(sidecarPath).catch(() => null);
    if (!sidecarStat || sidecarStat.isSymbolicLink() || !sidecarStat.isFile()) continue;

    const targetName = name.slice(0, -THUMBNAIL_SOURCE_SUFFIX.length);
    const targetPath = NodePath.join(input.directory, targetName);
    if (!nameSet.has(targetName)) {
      await NodeFSP.unlink(sidecarPath).catch(() => undefined);
      reclaimedBytes += sidecarStat.size;
      continue;
    }

    const sourcePath = (await NodeFSP.readFile(sidecarPath, "utf8").catch(() => "")).trim();
    if (!sourcePath) continue;
    const sourceExists = await NodeFSP.stat(sourcePath).then(
      (st) => st.isFile(),
      () => false,
    );
    if (!sourceExists) {
      const targetStat = await NodeFSP.lstat(targetPath).catch(() => null);
      if (targetStat && !targetStat.isSymbolicLink() && targetStat.isFile()) {
        await NodeFSP.unlink(targetPath).catch(() => undefined);
        reclaimedBytes += targetStat.size;
        removedFiles.add(targetPath);
        removedOrphans += 1;
      }
      await NodeFSP.unlink(sidecarPath).catch(() => undefined);
      reclaimedBytes += sidecarStat.size;
    }
  }

  // Pass 2: collect remaining cache entries for stale temp / age / byte-budget eviction.
  for (const name of names) {
    if (name.endsWith(THUMBNAIL_SOURCE_SUFFIX)) continue;
    const file = NodePath.join(input.directory, name);
    if (removedFiles.has(file)) continue;
    const info = await NodeFSP.lstat(file).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isFile()) continue;
    remainingEntries.push({
      file,
      size: info.size,
      modifiedMs: info.mtimeMs,
    });
  }

  const doomed = planThumbnailCachePrune(remainingEntries, {
    nowMs,
    ...(input.maxAgeMs !== undefined ? { maxAgeMs: input.maxAgeMs } : {}),
    ...(input.tempMaxAgeMs !== undefined ? { tempMaxAgeMs: input.tempMaxAgeMs } : {}),
    ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
  });
  const entrySizes = new Map(remainingEntries.map((entry) => [entry.file, entry.size]));
  for (const file of doomed) {
    const info = await NodeFSP.lstat(file).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isFile()) continue;
    await NodeFSP.unlink(file).catch(() => undefined);
    reclaimedBytes += entrySizes.get(file) ?? info.size;
    removedExpiredOrOverBudget += 1;
    const sidecarPath = `${file}${THUMBNAIL_SOURCE_SUFFIX}`;
    const sidecarInfo = await NodeFSP.lstat(sidecarPath).catch(() => null);
    if (sidecarInfo && !sidecarInfo.isSymbolicLink() && sidecarInfo.isFile()) {
      await NodeFSP.unlink(sidecarPath).catch(() => undefined);
      reclaimedBytes += sidecarInfo.size;
    }
  }

  return { removedOrphans, removedExpiredOrOverBudget, reclaimedBytes };
}

export class ImageThumbnails extends Context.Service<
  ImageThumbnails,
  {
    /**
     * A JPEG of the image at `path` no longer than `maxPx` (320 unless given)
     * on its longest side, cached by the file's size and modification time,
     * or null when the original should be sent instead: a small or
     * unsupported file, a failed resize, or a copy no smaller than the file.
     */
    readonly thumbnail: (path: string, maxPx?: ThumbnailSize) => Effect.Effect<Uint8Array | null>;
    /**
     * A 64-pixel PNG of a large project favicon (transparency kept), or null
     * to send the original: a small file, a non-raster icon, or a host
     * without `sips`. Favicons draw at 16 points; a 180-pixel app icon used
     * as one cost over 100 KB on every phone load.
     */
    readonly favicon: (path: string) => Effect.Effect<Uint8Array | null>;
  }
>()("t3/assets/ImageThumbnails") {}

/** How much of a file is read to find its pixel size; a JPEG's frame header follows its EXIF. */
const PIXEL_SIZE_HEAD_BYTES = 256 * 1024;

/**
 * Width and height from a PNG, JPEG, GIF, WebP, AVIF, or HEIC/HEIF file's first
 * bytes, or null for anything else. Used so a copy is never larger than its picture.
 */
export function imagePixelSize(
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (at: number, length: number) =>
    String.fromCharCode(...bytes.subarray(at, at + length));
  if (bytes.length >= 24 && bytes[0] === 0x89 && ascii(1, 3) === "PNG") {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (bytes.length >= 10 && ascii(0, 4) === "GIF8") {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  if (bytes.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const chunk = ascii(12, 4);
    if (chunk === "VP8 ") {
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    }
    if (chunk === "VP8L") {
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return { width, height };
    }
    return null;
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let at = 2;
    while (at + 1 < bytes.length) {
      if (bytes[at] !== 0xff) break;
      // Skip repeated 0xff fill bytes before the marker byte.
      while (at < bytes.length && bytes[at] === 0xff) at += 1;
      if (at >= bytes.length) break;
      const marker = bytes[at]!;
      at += 1;
      // Standalone markers carry no 2-byte length field: TEM (0x01), RST0..7 (0xd0..0xd7), SOI (0xd8), EOI (0xd9).
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        if (marker === 0xd9) break;
        continue;
      }
      // SOS (0xda) starts compressed scan data; no SOF header follows.
      if (marker === 0xda) break;
      if (at + 2 > bytes.length) break;
      const length = view.getUint16(at);
      if (length < 2 || at + length > bytes.length) break;
      // Start-of-frame markers, leaving out DHT (c4), JPG (c8) and DAC (cc).
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        if (length < 7 || at + 7 > bytes.length) break;
        return { width: view.getUint16(at + 5), height: view.getUint16(at + 3) };
      }
      at += length;
    }
  }
  if (bytes.length >= 12 && ascii(4, 4) === "ftyp") {
    let best: { readonly width: number; readonly height: number } | null = null;
    let bestArea = 0;
    const scanBoxes = (start: number, limit: number, depth: number) => {
      if (depth > 6) return;
      let at = start;
      while (at + 8 <= limit) {
        const rawSize = view.getUint32(at);
        const type = ascii(at + 4, 4);
        let headerSize = 8;
        let size = rawSize;
        if (rawSize === 1) {
          if (at + 16 > limit) break;
          const hi = view.getUint32(at + 8);
          const lo = view.getUint32(at + 12);
          if (hi > 0x1fffff) break;
          size = hi * 0x100000000 + lo;
          headerSize = 16;
        } else if (rawSize === 0) {
          size = limit - at;
        }
        if (size < headerSize) break;
        const contentStart = at + headerSize;
        const boxEnd = Math.min(limit, at + size);
        if (type === "ispe" && contentStart + 12 <= boxEnd) {
          const width = view.getUint32(contentStart + 4);
          const height = view.getUint32(contentStart + 8);
          const area = width * height;
          if (width > 0 && height > 0 && area > bestArea) {
            bestArea = area;
            best = { width, height };
          }
        } else if (type === "meta" && contentStart + 4 <= boxEnd) {
          scanBoxes(contentStart + 4, boxEnd, depth + 1);
        } else if (type === "iprp" || type === "ipco") {
          scanBoxes(contentStart, boxEnd, depth + 1);
        }
        if (boxEnd <= at) break;
        at = boxEnd;
      }
    };
    scanBoxes(0, bytes.length, 0);
    return best;
  }
  return null;
}

export function isThumbnailSourcePath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  return dot >= 0 && THUMBNAIL_SOURCE_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

/**
 * Resizes a PNG or JPEG without any system tool, for hosts with no `sips`.
 *
 * It runs in a worker thread: decoding a full-screen PNG in JavaScript takes a
 * few hundred milliseconds, and on the server's own thread that would stall
 * every chat for as long. The two codecs are ones the server already ships for
 * HEIC attachments. The file is read by what its first bytes say it is, since
 * agents often save a JPEG under a `.png` name.
 */
const RESIZE_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");

// The EXIF orientation of a JPEG, 1 (upright) when it has none.
function jpegOrientation(bytes) {
  let at = 2;
  while (at < bytes.length) {
    while (at < bytes.length && bytes[at] !== 0xff) at += 1;
    while (at < bytes.length && bytes[at] === 0xff) at += 1;
    if (at >= bytes.length) break;
    const marker = bytes[at];
    at += 1;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      if (marker === 0xd9) break;
      continue;
    }
    if (marker === 0xda) break;
    if (at + 2 > bytes.length) break;
    const size = bytes.readUInt16BE(at);
    if (size < 2 || at + size > bytes.length) break;
    const segmentEnd = at + size;
    if (
      marker === 0xe1 &&
      size >= 16 &&
      bytes.toString("latin1", at + 2, at + 6) === "Exif" &&
      bytes[at + 6] === 0 &&
      bytes[at + 7] === 0
    ) {
      const tiff = at + 8;
      if (tiff + 8 > segmentEnd) return 1;
      const endian = bytes.toString("latin1", tiff, tiff + 2);
      if (endian !== "II" && endian !== "MM") return 1;
      const little = endian === "II";
      const u16 = (o) => (little ? bytes.readUInt16LE(o) : bytes.readUInt16BE(o));
      const u32 = (o) => (little ? bytes.readUInt32LE(o) : bytes.readUInt32BE(o));
      const ifd = tiff + u32(tiff + 4);
      if (ifd < tiff || ifd + 2 > segmentEnd) return 1;
      const count = u16(ifd);
      for (let i = 0; i < count; i += 1) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > segmentEnd) break;
        if (u16(entry) === 0x0112) return u16(entry + 8);
      }
      return 1;
    }
    at = segmentEnd;
  }
  return 1;
}

// Averages every source pixel into its target pixel, over white where the
// source is transparent (JPEG has no alpha).
function downscale(src, sw, sh, max) {
  const scale = Math.min(1, max / Math.max(sw, sh));
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));
  const out = Buffer.alloc(dw * dh * 4, 255);
  for (let y = 0; y < dh; y += 1) {
    const y0 = Math.floor((y * sh) / dh);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * sh) / dh));
    for (let x = 0; x < dw; x += 1) {
      const x0 = Math.floor((x * sw) / dw);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * sw) / dw));
      let r = 0, g = 0, b = 0;
      for (let yy = y0; yy < y1; yy += 1) {
        let i = (yy * sw + x0) * 4;
        for (let xx = x0; xx < x1; xx += 1, i += 4) {
          const a = src[i + 3];
          if (a === 255) { r += src[i]; g += src[i + 1]; b += src[i + 2]; }
          else {
            const rest = 255 - a;
            r += (src[i] * a + 255 * rest) / 255;
            g += (src[i + 1] * a + 255 * rest) / 255;
            b += (src[i + 2] * a + 255 * rest) / 255;
          }
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * dw + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n;
    }
  }
  return { data: out, width: dw, height: dh };
}

// Turns the small image upright, so a phone photo is not shown on its side.
function upright(image, orientation) {
  if (orientation < 2 || orientation > 8) return image;
  const { data, width: w, height: h } = image;
  const swap = orientation >= 5;
  const ow = swap ? h : w;
  const oh = swap ? w : h;
  const out = Buffer.alloc(ow * oh * 4, 255);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let tx = x, ty = y;
      if (orientation === 2) tx = w - 1 - x;
      else if (orientation === 3) { tx = w - 1 - x; ty = h - 1 - y; }
      else if (orientation === 4) ty = h - 1 - y;
      else if (orientation === 5) { tx = y; ty = x; }
      else if (orientation === 6) { tx = h - 1 - y; ty = x; }
      else if (orientation === 7) { tx = h - 1 - y; ty = w - 1 - x; }
      else if (orientation === 8) { tx = y; ty = w - 1 - x; }
      data.copy(out, (ty * ow + tx) * 4, (y * w + x) * 4, (y * w + x) * 4 + 3);
    }
  }
  return { data: out, width: ow, height: oh };
}

try {
  const jpeg = require(workerData.jpegModulePath);
  const bytes = fs.readFileSync(workerData.source);
  let image;
  let orientation = 1;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    if (bytes.length < 24 || bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > workerData.maxPixels) {
      throw new Error("too large or invalid PNG to resize");
    }
    image = require(workerData.pngModulePath).PNG.sync.read(bytes);
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    orientation = jpegOrientation(bytes);
    image = jpeg.decode(bytes, {
      useTArray: true,
      formatAsRGBA: true,
      tolerantDecoding: true,
      maxResolutionInMP: workerData.maxPixels / 1e6,
      maxMemoryUsageInMB: 256,
    });
  } else {
    throw new Error("neither a PNG nor a JPEG");
  }
  const small = upright(downscale(image.data, image.width, image.height, workerData.maxPx), orientation);
  const encoded = jpeg.encode(small, workerData.quality).data;
  parentPort.postMessage({ ok: true, bytes: new Uint8Array(encoded) });
} catch (cause) {
  parentPort.postMessage({ ok: false, message: cause instanceof Error ? cause.message : String(cause) });
}
`;

type ResizeWorkerMessage =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly message: string };

const requireFromHere = NodeModule.createRequire(import.meta.url);

/** A JPEG thumbnail of a PNG or JPEG file, or null when it can't be made. */
const resizeInWorker = (source: string, maxPx: number): Effect.Effect<Uint8Array | null> =>
  Effect.callback<Uint8Array | null>((resume) => {
    const worker = new NodeWorkerThreads.Worker(RESIZE_WORKER_SOURCE, {
      eval: true,
      workerData: {
        source,
        maxPx,
        maxPixels: THUMBNAIL_MAX_SOURCE_PIXELS,
        quality: THUMBNAIL_JPEG_QUALITY,
        pngModulePath: requireFromHere.resolve("pngjs"),
        jpegModulePath: requireFromHere.resolve("jpeg-js"),
      },
    });
    let settled = false;
    const settle = (bytes: Uint8Array | null) => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      resume(Effect.succeed(bytes));
    };
    worker.once("message", (message: ResizeWorkerMessage) =>
      settle(message.ok ? message.bytes : null),
    );
    worker.once("error", () => settle(null));
    worker.once("exit", () => settle(null));
    return Effect.sync(() => {
      settled = true;
      void worker.terminate();
    });
  });

export const layer = Layer.effect(
  ImageThumbnails,
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const directory = path.join(config.stateDir, "thumbnails");
    const permits = yield* Semaphore.make(THUMBNAIL_CONCURRENCY);

    const prune = Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      yield* Effect.tryPromise(() => pruneThumbnailCacheDir({ directory, nowMs }));
    }).pipe(Effect.ignore);
    yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(Effect.ignore);
    yield* Effect.forkScoped(prune.pipe(Effect.repeat(Schedule.spaced(THUMBNAIL_PRUNE_INTERVAL))));

    const recordThumbnailSource = (target: string, source: string) =>
      fileSystem.writeFileString(`${target}${THUMBNAIL_SOURCE_SUFFIX}`, source).pipe(Effect.ignore);

    // `sips` ships with macOS and reads every format above. Other hosts resize
    // PNG and JPEG themselves; before 0.1.837 they sent the original, so one row
    // of tiles for a Windows chat was seven megabytes of renders.
    const resizeWithWorker = (
      source: string,
      target: string,
      maxPx: number,
      sourceBytes: number,
      downscalesPixels: boolean,
    ) =>
      permits.withPermits(1)(
        Effect.gen(function* () {
          const bytes = yield* resizeInWorker(source, maxPx).pipe(
            Effect.timeoutOption(THUMBNAIL_TIMEOUT),
            Effect.map(Option.getOrNull),
          );
          if (bytes === null) return null;
          const keepOriginal = bytes.length >= sourceBytes && !downscalesPixels;
          const temp = path.join(directory, `${NodeCrypto.randomUUID()}.tmp.jpg`);
          let renamed = false;
          return yield* Effect.gen(function* () {
            yield* fileSystem.writeFile(temp, keepOriginal ? new Uint8Array(0) : bytes);
            yield* fileSystem.rename(temp, target);
            renamed = true;
            yield* recordThumbnailSource(target, source);
            return keepOriginal
              ? null
              : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          }).pipe(
            Effect.ensuring(
              Effect.suspend(() =>
                renamed ? Effect.void : fileSystem.remove(temp).pipe(Effect.ignore),
              ),
            ),
          );
        }),
      );

    // `sips -Z` enlarges a picture smaller than the size asked for; this keeps
    // a copy at the picture's own size instead. EXIF rotation can swap the
    // sides, which the longest side doesn't care about.
    const readSourcePixelSize = (source: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fileSystem.open(source, { flag: "r" });
          const head = yield* file.readAlloc(PIXEL_SIZE_HEAD_BYTES);
          if (Option.isNone(head)) return null;
          return imagePixelSize(head.value);
        }),
      ).pipe(Effect.orElseSucceed(() => null));

    const resizeWithSips = (
      source: string,
      target: string,
      maxPx: number,
      side: number | null,
      sourceBytes: number,
      downscalesPixels: boolean,
    ) =>
      permits.withPermits(1)(
        Effect.gen(function* () {
          const fitPx = side !== null && side > 0 ? Math.min(maxPx, side) : maxPx;
          const temp = path.join(directory, `${NodeCrypto.randomUUID()}.tmp.jpg`);
          let renamed = false;
          return yield* Effect.gen(function* () {
            const exitCode = yield* spawner
              .exitCode(
                ChildProcess.make(
                  "/usr/bin/sips",
                  [
                    "-s",
                    "format",
                    "jpeg",
                    "-s",
                    "formatOptions",
                    String(THUMBNAIL_JPEG_QUALITY),
                    "-Z",
                    String(fitPx),
                    source,
                    "--out",
                    temp,
                  ],
                  { env: scrubServerProcessEnv(process.env), extendEnv: false },
                ),
              )
              .pipe(Effect.timeout(THUMBNAIL_TIMEOUT));
            if (Number(exitCode) !== 0) {
              return null;
            }
            const resized = yield* fileSystem.readFile(temp);
            // Decide before renaming `temp -> target` so concurrent cache readers
            // never observe a non-atomic in-place truncation.
            const keepOriginal = resized.length >= sourceBytes && !downscalesPixels;
            if (keepOriginal) {
              yield* fileSystem.writeFile(temp, new Uint8Array(0));
              yield* fileSystem.rename(temp, target);
              renamed = true;
              yield* recordThumbnailSource(target, source);
              return null;
            }
            yield* fileSystem.rename(temp, target);
            renamed = true;
            yield* recordThumbnailSource(target, source);
            return resized;
          }).pipe(
            Effect.ensuring(
              Effect.suspend(() =>
                renamed ? Effect.void : fileSystem.remove(temp).pipe(Effect.ignore),
              ),
            ),
          );
        }),
      );

    const thumbnail = (
      source: string,
      maxPx: ThumbnailSize = THUMBNAIL_MAX_PX,
    ): Effect.Effect<Uint8Array | null> =>
      Effect.gen(function* () {
        if (!isThumbnailSourcePath(source)) return null;
        const info = yield* fileSystem.stat(source);
        const bytes = Number(info.size);
        if (info.type !== "File" || bytes > THUMBNAIL_MAX_SOURCE_BYTES) {
          return null;
        }
        // Small compressed images (e.g. a 70 KB 1200x600 JPEG/PNG/AVIF/HEIC)
        // still decode into multi-megabyte GPU bitmaps on iOS WebKit when
        // rendered into 44px tiles. Only bypass resizing when the file is both
        // small on disk and already fits within `maxPx`.
        const sourceSize = yield* readSourcePixelSize(source);
        if (
          sourceSize !== null &&
          sourceSize.width * sourceSize.height > THUMBNAIL_MAX_SOURCE_PIXELS
        ) {
          return null;
        }
        const side = sourceSize === null ? null : Math.max(sourceSize.width, sourceSize.height);
        const unknownIsoBmff =
          platform === "darwin" &&
          sourceSize === null &&
          /\.(?:avif|heic|heif)$/iu.test(source) &&
          maxPx <= 640;
        const downscalesPixels = (side !== null && side > maxPx) || unknownIsoBmff;
        if (bytes <= THUMBNAIL_MIN_SOURCE_BYTES && !downscalesPixels) {
          return null;
        }
        const modifiedMs = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
        // Not a template with `\0${…}`: the bundler inlines the constant, and
        // `\0` followed by its digits is an octal escape that fails to load.
        const key = NodeCrypto.createHash("sha256")
          .update(["v2", source, bytes, modifiedMs, maxPx].join("\0"))
          .digest("hex");
        const target = path.join(directory, `${key}.jpg`);
        const cached = yield* fileSystem.readFile(target).pipe(Effect.option);
        // An empty copy records that resizing did not make the file smaller.
        if (Option.isSome(cached)) return cached.value.length === 0 ? null : cached.value;
        return platform === "darwin"
          ? yield* resizeWithSips(source, target, maxPx, side, bytes, downscalesPixels)
          : yield* resizeWithWorker(source, target, maxPx, bytes, downscalesPixels);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("image thumbnail unavailable; sending the original", {
            path: source,
            cause,
          }).pipe(Effect.as(null)),
        ),
      );

    const favicon = (source: string): Effect.Effect<Uint8Array | null> =>
      Effect.gen(function* () {
        if (platform !== "darwin" || !isThumbnailSourcePath(source)) return null;
        const info = yield* fileSystem.stat(source);
        const bytes = Number(info.size);
        if (
          info.type !== "File" ||
          bytes <= FAVICON_MIN_SOURCE_BYTES ||
          bytes > THUMBNAIL_MAX_SOURCE_BYTES
        ) {
          return null;
        }
        const modifiedMs = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
        const key = NodeCrypto.createHash("sha256")
          .update([source, bytes, modifiedMs, "favicon", FAVICON_MAX_PX].join("\0"))
          .digest("hex");
        const target = path.join(directory, `${key}.png`);
        const cached = yield* fileSystem.readFile(target).pipe(Effect.option);
        if (Option.isSome(cached)) return cached.value;
        return yield* permits.withPermits(1)(
          Effect.gen(function* () {
            const temp = path.join(directory, `${NodeCrypto.randomUUID()}.tmp.png`);
            let renamed = false;
            return yield* Effect.gen(function* () {
              const exitCode = yield* spawner
                .exitCode(
                  ChildProcess.make(
                    "/usr/bin/sips",
                    ["-s", "format", "png", "-Z", String(FAVICON_MAX_PX), source, "--out", temp],
                    { env: scrubServerProcessEnv(process.env), extendEnv: false },
                  ),
                )
                .pipe(Effect.timeout(THUMBNAIL_TIMEOUT));
              if (Number(exitCode) !== 0) {
                return null;
              }
              const resized = yield* fileSystem.readFile(temp);
              // A tiny source can come out larger as PNG; keep the original then.
              if (resized.length >= bytes) {
                return null;
              }
              yield* fileSystem.rename(temp, target);
              renamed = true;
              yield* recordThumbnailSource(target, source);
              return resized;
            }).pipe(
              Effect.ensuring(
                Effect.suspend(() =>
                  renamed ? Effect.void : fileSystem.remove(temp).pipe(Effect.ignore),
                ),
              ),
            );
          }),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("favicon copy unavailable; sending the original", {
            path: source,
            cause,
          }).pipe(Effect.as(null)),
        ),
      );

    return ImageThumbnails.of({ thumbnail, favicon });
  }),
);
