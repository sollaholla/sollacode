// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off - The worker timeout must terminate a stuck codec outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import * as NodeWorkerThreads from "node:worker_threads";

import { scrubServerProcessEnv } from "@t3tools/shared/processEnv";

import { imagePixelSize } from "./assets/ImageThumbnails.ts";

const MODEL_COMPATIBLE_IMAGE_MIME_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const HEIC_IMAGE_MIME_TYPES = new Set([
  "image/heic",
  "image/heic-sequence",
  "image/heif",
  "image/heif-sequence",
  "image/x-heic",
  "image/x-heic-sequence",
  "image/x-heif",
  "image/x-heif-sequence",
]);

const HEIC_ISO_BMFF_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "mif1",
  "msf1",
  "heif",
]);

const HEIC_JPEG_QUALITY_ATTEMPTS = [0.82, 0.62, 0.45] as const;
const SIPS_DIMENSION_FALLBACKS = [1568, 1176, 882, 640, 480] as const;
const HEIC_CONVERSION_TIMEOUT_MS = 30_000;
const MIN_DOWNSCALE_DIMENSION = 32;
const DOWNSCALE_STEP = 0.75;
const require = NodeModule.createRequire(import.meta.url);
const heicConvertModulePath = require.resolve("heic-convert");
const jpegJsModulePath = require.resolve("jpeg-js");

const HEIC_CONVERT_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const convertHeic = require(workerData.modulePath);
const jpeg = require(workerData.jpegModulePath);

function downscale(src, sw, sh, maxDimension) {
  const longest = Math.max(sw, sh);
  if (longest <= maxDimension) {
    return { data: src, width: sw, height: sh };
  }
  const scale = maxDimension / longest;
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
          r += src[i];
          g += src[i + 1];
          b += src[i + 2];
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * dw + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
    }
  }
  return { data: out, width: dw, height: dh };
}

void (async () => {
  const maxDimension =
    typeof workerData.maxDimension === "number" && workerData.maxDimension > 0
      ? Math.floor(workerData.maxDimension)
      : null;

  let lastOutputBytes = 0;
  let initialBytes = null;

  for (const quality of workerData.qualities) {
    const converted = await convertHeic({
      buffer: workerData.bytes,
      format: "JPEG",
      quality,
    });
    const bytes = Buffer.from(converted);
    if (initialBytes === null && bytes.byteLength > 0) {
      initialBytes = bytes;
    }
    lastOutputBytes = bytes.byteLength;
    if (maxDimension === null && bytes.byteLength > 0 && bytes.byteLength <= workerData.maxOutputBytes) {
      parentPort.postMessage({ type: "converted", bytes });
      return;
    }
    if (maxDimension !== null && initialBytes !== null) {
      // One high-quality decode is enough when resizing; avoid re-running libheif.
      break;
    }
  }

  if (initialBytes === null) {
    parentPort.postMessage({ type: "failed", message: "HEIC decoder produced empty output." });
    return;
  }

  const decoded = jpeg.decode(initialBytes, {
    useTArray: true,
    formatAsRGBA: true,
    tolerantDecoding: true,
    maxResolutionInMP: 100,
    maxMemoryUsageInMB: 512,
  });

  const longest = Math.max(decoded.width, decoded.height);
  if (
    maxDimension !== null &&
    longest <= maxDimension &&
    initialBytes.byteLength <= workerData.maxOutputBytes
  ) {
    parentPort.postMessage({ type: "converted", bytes: initialBytes });
    return;
  }

  let dimension = maxDimension !== null ? Math.min(longest, maxDimension) : longest;
  while (dimension >= workerData.minDimension) {
    const resized = downscale(decoded.data, decoded.width, decoded.height, dimension);
    for (const quality of workerData.qualities) {
      const encoded = Buffer.from(jpeg.encode(resized, Math.round(quality * 100)).data);
      lastOutputBytes = encoded.byteLength;
      if (encoded.byteLength > 0 && encoded.byteLength <= workerData.maxOutputBytes) {
        parentPort.postMessage({ type: "converted", bytes: encoded });
        return;
      }
    }
    const next = Math.floor(dimension * workerData.downscaleStep);
    if (next >= dimension) break;
    dimension = next;
  }

  parentPort.postMessage({ type: "oversized", lastOutputBytes });
})().catch((cause) => {
  parentPort.postMessage({
    type: "failed",
    message: cause instanceof Error ? cause.message : String(cause),
  });
});
`;

export interface ModelCompatibleImage {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly name: string;
  readonly converted: boolean;
}

export class UnsupportedModelImageTypeError extends Error {
  public readonly mimeType: string;

  constructor(mimeType: string) {
    super(`Unsupported image attachment type '${mimeType}'.`);
    this.name = "UnsupportedModelImageTypeError";
    this.mimeType = mimeType;
  }
}

export class ModelImageConversionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ModelImageConversionError";
  }
}

export function isModelCompatibleImageMimeType(mimeType: string): boolean {
  return MODEL_COMPATIBLE_IMAGE_MIME_TYPES.has(mimeType.trim().toLowerCase());
}

export function isHeicImageMimeType(mimeType: string): boolean {
  return HEIC_IMAGE_MIME_TYPES.has(mimeType.trim().toLowerCase());
}

export function isHeicFilename(name: string): boolean {
  return /\.(?:heic|heif)$/i.test(name.trim());
}

/**
 * Checks ISO BMFF `ftyp` major and compatible brands for HEIC/HEIF containers.
 */
export function isHeicImageBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  const ascii = (start: number, length: number) =>
    String.fromCharCode(...bytes.subarray(start, start + length));
  if (ascii(4, 4) !== "ftyp") return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rawBoxSize = view.getUint32(0);
  const boxEnd =
    rawBoxSize === 0
      ? bytes.byteLength
      : rawBoxSize >= 12
        ? Math.min(bytes.byteLength, rawBoxSize)
        : 12;
  const majorBrand = ascii(8, 4).toLowerCase();
  if (HEIC_ISO_BMFF_BRANDS.has(majorBrand)) return true;
  for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
    if (HEIC_ISO_BMFF_BRANDS.has(ascii(offset, 4).toLowerCase())) {
      return true;
    }
  }
  return false;
}

export function convertedJpegName(name: string): string {
  const trimmed = name.trim();
  if (/\.(?:heic|heif)$/i.test(trimmed)) {
    return trimmed.replace(/\.(?:heic|heif)$/i, ".jpg");
  }
  return `${trimmed || "image"}.jpg`;
}

function isJpeg(bytes: Uint8Array): boolean {
  return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function runSips(args: ReadonlyArray<string>): Promise<boolean> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "/usr/bin/sips",
      args,
      {
        env: scrubServerProcessEnv(process.env),
        timeout: HEIC_CONVERSION_TIMEOUT_MS,
      },
      (error) => {
        resolve(error === null);
      },
    );
  });
}

let sipsAvailablePromise: Promise<boolean> | null = null;

function isSipsAvailable(): Promise<boolean> {
  if (sipsAvailablePromise === null) {
    sipsAvailablePromise = NodeFSP.access("/usr/bin/sips", NodeFS.constants.X_OK)
      .then(() => true)
      .catch(() => false);
  }
  return sipsAvailablePromise;
}

/**
 * Fast macOS Apple ImageIO conversion path via `/usr/bin/sips`.
 * Handles modern iPhone HEIC exports (10-bit HEVC, Display P3, 48MP, HDR gain maps)
 * much faster and more broadly than pure-JS libheif. Returns null on non-macOS or if
 * `sips` cannot decode the file so the caller can fall back to the worker codec.
 */
async function convertHeicWithSips(input: {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly maxOutputBytes: number;
  readonly maxDimension?: number | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): Promise<Uint8Array | null> {
  if (input.platform !== undefined && input.platform !== "darwin") return null;
  if (!isHeicImageBytes(input.bytes)) return null;
  if (!(await isSipsAvailable())) return null;
  const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-heic-"));
  try {
    const ext = input.mimeType.includes("heif") ? ".heif" : ".heic";
    const sourcePath = NodePath.join(tempDir, `input${ext}`);
    const outPath = NodePath.join(tempDir, "output.jpg");
    await NodeFSP.writeFile(sourcePath, input.bytes);

    const sourceSize = imagePixelSize(input.bytes);
    const sourceLongest = sourceSize ? Math.max(sourceSize.width, sourceSize.height) : null;

    const dimensionTargets: Array<number | null> = [];
    if (input.maxDimension !== undefined && input.maxDimension > 0) {
      const clampedMax = Math.floor(input.maxDimension);
      // Avoid upscaling small images with `sips -Z`.
      const fitPx =
        sourceLongest !== null && sourceLongest > 0
          ? Math.min(clampedMax, sourceLongest)
          : clampedMax;
      dimensionTargets.push(fitPx);
      for (const fallback of SIPS_DIMENSION_FALLBACKS) {
        if (fallback < fitPx) dimensionTargets.push(fallback);
      }
    } else {
      dimensionTargets.push(null);
      for (const fallback of SIPS_DIMENSION_FALLBACKS) {
        if (sourceLongest === null || fallback < sourceLongest) {
          dimensionTargets.push(fallback);
        }
      }
    }

    for (const targetDimension of dimensionTargets) {
      for (const quality of HEIC_JPEG_QUALITY_ATTEMPTS) {
        const args = [
          "-s",
          "format",
          "jpeg",
          "-s",
          "formatOptions",
          String(Math.round(quality * 100)),
        ];
        if (targetDimension !== null) {
          args.push("-Z", String(targetDimension));
        }
        args.push(sourcePath, "--out", outPath);

        const ok = await runSips(args);
        if (!ok) {
          return null;
        }
        const outBytes = new Uint8Array(await NodeFSP.readFile(outPath));
        if (!isJpeg(outBytes)) {
          return null;
        }
        if (outBytes.byteLength > 0 && outBytes.byteLength <= input.maxOutputBytes) {
          return outBytes;
        }
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    await NodeFSP.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

type HeicWorkerResult =
  | { readonly type: "converted"; readonly bytes: Uint8Array }
  | { readonly type: "oversized"; readonly lastOutputBytes: number }
  | { readonly type: "failed"; readonly message: string };

function convertHeicInWorker(input: {
  readonly bytes: Uint8Array;
  readonly maxOutputBytes: number;
  readonly maxDimension?: number | undefined;
}): Promise<HeicWorkerResult> {
  return new Promise((resolve, reject) => {
    const worker = new NodeWorkerThreads.Worker(HEIC_CONVERT_WORKER_SOURCE, {
      eval: true,
      workerData: {
        modulePath: heicConvertModulePath,
        jpegModulePath: jpegJsModulePath,
        bytes: input.bytes,
        qualities: HEIC_JPEG_QUALITY_ATTEMPTS,
        maxOutputBytes: input.maxOutputBytes,
        maxDimension: input.maxDimension ?? null,
        minDimension: MIN_DOWNSCALE_DIMENSION,
        downscaleStep: DOWNSCALE_STEP,
      },
    });
    let settled = false;
    const timeout = NodeTimers.setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      reject(new Error(`HEIC conversion exceeded ${HEIC_CONVERSION_TIMEOUT_MS}ms.`));
    }, HEIC_CONVERSION_TIMEOUT_MS);

    const finish = (result: HeicWorkerResult) => {
      if (settled) return;
      settled = true;
      NodeTimers.clearTimeout(timeout);
      void worker.terminate();
      resolve(result);
    };

    worker.once("message", (message: HeicWorkerResult) => finish(message));
    worker.once("error", (cause) => {
      if (settled) return;
      settled = true;
      NodeTimers.clearTimeout(timeout);
      void worker.terminate();
      reject(cause);
    });
    worker.once("exit", (code) => {
      if (settled || code === 0) return;
      settled = true;
      NodeTimers.clearTimeout(timeout);
      reject(new Error(`HEIC conversion worker exited with code ${code}.`));
    });
  });
}

export async function prepareModelCompatibleImage(input: {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly name: string;
  readonly maxOutputBytes: number;
  readonly maxDimension?: number | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): Promise<ModelCompatibleImage> {
  const mimeType = input.mimeType.trim().toLowerCase();
  if (isModelCompatibleImageMimeType(mimeType)) {
    return {
      bytes: input.bytes,
      mimeType,
      name: input.name,
      converted: false,
    };
  }

  const isHeic =
    isHeicImageMimeType(mimeType) ||
    ((mimeType === "" || mimeType === "application/octet-stream") &&
      (isHeicFilename(input.name) || isHeicImageBytes(input.bytes)));

  if (!isHeic) {
    throw new UnsupportedModelImageTypeError(mimeType);
  }

  if (input.bytes.byteLength === 0) {
    throw new ModelImageConversionError(`Failed to convert empty HEIC attachment '${input.name}'.`);
  }

  // Enforce ISO BMFF HEIC/HEIF container magic bytes before invoking native
  // macOS ImageIO (`sips`) or libheif so non-HEIC files (e.g. PDF/TIFF/PSD)
  // claiming `image/heic` are rejected consistently across platforms.
  if (!isHeicImageBytes(input.bytes)) {
    throw new ModelImageConversionError(
      `HEIC attachment '${input.name}' does not have a valid HEIC/HEIF header.`,
    );
  }

  try {
    const sipsBytes = await convertHeicWithSips({
      bytes: input.bytes,
      mimeType:
        mimeType || (input.name.toLowerCase().endsWith(".heif") ? "image/heif" : "image/heic"),
      maxOutputBytes: input.maxOutputBytes,
      maxDimension: input.maxDimension,
      platform: input.platform,
    });
    if (sipsBytes !== null) {
      return {
        bytes: sipsBytes,
        mimeType: "image/jpeg",
        name: convertedJpegName(input.name),
        converted: true,
      };
    }

    const result = await convertHeicInWorker(input);
    if (result.type === "failed") {
      throw new Error(result.message);
    }
    if (result.type === "oversized") {
      throw new ModelImageConversionError(
        `Converted HEIC attachment '${input.name}' exceeds ${input.maxOutputBytes} bytes (last output: ${result.lastOutputBytes} bytes).`,
      );
    }
    const bytes = new Uint8Array(result.bytes);
    if (!isJpeg(bytes)) {
      throw new ModelImageConversionError(
        `Converted HEIC attachment '${input.name}' did not produce a valid JPEG.`,
      );
    }
    return {
      bytes,
      mimeType: "image/jpeg",
      name: convertedJpegName(input.name),
      converted: true,
    };
  } catch (cause) {
    if (cause instanceof ModelImageConversionError) {
      throw cause;
    }
    throw new ModelImageConversionError(`Failed to convert HEIC attachment '${input.name}'.`, {
      cause,
    });
  }
}
