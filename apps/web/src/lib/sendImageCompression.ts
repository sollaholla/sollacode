import type { EnvironmentId } from "@t3tools/contracts";
import { bytesToBase64 } from "@t3tools/shared/base64";
import { convertHeicImageFile, isHeicImageFile, type HeicConversionResult } from "./heicImage";

/**
 * Final image preparation for user-sent chat attachments.
 *
 * Every web/desktop image path converges here immediately before the
 * `thread.turn.start` command is built. The original File is never changed.
 */

export const SEND_IMAGE_PAYLOAD_LIMIT_BYTES = 2 * 1024 * 1024;
export const SEND_IMAGE_MAX_BYTES = SEND_IMAGE_PAYLOAD_LIMIT_BYTES - 1;
/**
 * What a sent image aims for. Anything near the 2 MiB ceiling took many
 * seconds to upload from a phone on a weak data link; at the model's long
 * edge a screenshot's text stays legible well under this.
 */
export const SEND_IMAGE_TARGET_BYTES = 600 * 1024;

/**
 * Longest edge we will hand a model, in pixels.
 *
 * Anthropic resizes anything longer than this before the model ever sees it,
 * so pixels above the line carry no information and only cost bytes and
 * latency — while a long edge far above it is rejected outright. Enforcing it
 * here means the request is already within spec before it leaves the app,
 * rather than being refused several hops later where the only visible symptom
 * is that the image "was too large".
 */
export const MODEL_MAX_IMAGE_EDGE = 1568;

const MAX_INITIAL_DIMENSION = MODEL_MAX_IMAGE_EDGE;
const MIN_DIMENSION = 32;
const DIMENSION_SCALE = 0.75;
/** Lossy qualities tried for the target, high to low, before any downscale. */
const TARGET_QUALITY_STEPS = [0.85, 0.8, 0.75, 0.7, 0.65, 0.6] as const;
const QUALITY_STEPS = [0.9, 0.8, 0.7, 0.6, 0.5, 0.4] as const;

const ALPHA_CAPABLE_SOURCE_TYPES = new Set(["image/avif", "image/gif", "image/png", "image/webp"]);
/** An animated GIF loses its motion when redrawn, so one within limits is sent as it is. */
const PASS_THROUGH_TYPES = new Set(["image/gif"]);

export interface PreparedSendImage {
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly dataUrl: string;
  readonly recompressed: boolean;
}

export type PrepareSendImageResult =
  | { readonly ok: true; readonly image: PreparedSendImage }
  | { readonly ok: false; readonly reason: "input-too-large" | "too-large" | "unreadable" };

export interface PrepareImageForSendOptions {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly convertHeic?: ((file: File) => Promise<HeicConversionResult>) | undefined;
}

export class SendImagePreparationError extends Error {
  override readonly name = "SendImagePreparationError";
}

interface Canvas2D {
  readonly canvas: OffscreenCanvas | HTMLCanvasElement;
  readonly context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
}

async function blobToDataUrl(blob: Blob, mimeTypeOverride?: string): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const mimeType = mimeTypeOverride || blob.type || "application/octet-stream";
  return `data:${mimeType};base64,${bytesToBase64(bytes)}`;
}

function canRecompress(): boolean {
  return (
    typeof createImageBitmap === "function" &&
    (typeof OffscreenCanvas === "function" || typeof document !== "undefined")
  );
}

function createCanvas(width: number, height: number): Canvas2D | null {
  if (typeof OffscreenCanvas === "function") {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    return context ? { canvas, context } : null;
  }
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  return context ? { canvas, context } : null;
}

async function encodeCanvas(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  mimeType: string,
  quality: number,
): Promise<Blob | null> {
  if (typeof HTMLCanvasElement !== "undefined" && canvas instanceof HTMLCanvasElement) {
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, mimeType, quality),
    );
    return blob?.type === mimeType ? blob : null;
  }
  const blob = await (canvas as OffscreenCanvas).convertToBlob({ type: mimeType, quality });
  return blob.type === mimeType ? blob : null;
}

function outputName(name: string, mimeType: string): string {
  const extension = mimeType === "image/webp" ? "webp" : mimeType === "image/png" ? "png" : "jpg";
  const base = name.replace(/\.[^.]+$/, "") || "image";
  return `${base}.${extension}`;
}

/**
 * Whether any pixel is see-through. An iPhone screenshot is a PNG with no
 * transparency at all and compresses far better as JPEG. When the pixels
 * can't be read, the answer is yes, so transparency is never flattened.
 */
function hasTransparency(target: Canvas2D, width: number, height: number): boolean {
  let data: Uint8ClampedArray;
  try {
    data = target.context.getImageData(0, 0, width, height).data;
  } catch {
    return true;
  }
  for (let at = 3; at < data.length; at += 4) {
    if (data[at]! < 255) return true;
  }
  return false;
}

function nextDimension(current: number): number {
  if (current <= MIN_DIMENSION) return 0;
  return Math.max(MIN_DIMENSION, Math.floor(current * DIMENSION_SCALE));
}

/**
 * Returns the original bytes unchanged when already within the target size
 * and the model's long edge. Anything else is decoded with EXIF orientation
 * applied and re-encoded to land near `SEND_IMAGE_TARGET_BYTES`: lower quality
 * first, then one step smaller. When that can't be met, the smallest of those
 * encodings under the exclusive 2 MiB ceiling is sent, and failing that the
 * image keeps shrinking until it fits the ceiling.
 *
 * An opaque image (an iPhone screenshot's PNG, say) becomes JPEG. One with
 * real transparency becomes lossy WebP, or PNG where WebP can't be encoded, so
 * transparent pixels are never silently flattened.
 */
export async function prepareImageForSend(
  file: File,
  maxBytes: number = SEND_IMAGE_MAX_BYTES,
  options?: PrepareImageForSendOptions,
): Promise<PrepareSendImageResult> {
  if (file.size <= 0) return { ok: false, reason: "unreadable" };
  const isHeic = isHeicImageFile(file);
  const withinByteBudget = file.size <= maxBytes;
  const passThrough = PASS_THROUGH_TYPES.has(file.type.toLowerCase());
  const withinTarget = file.size <= Math.min(maxBytes, SEND_IMAGE_TARGET_BYTES) || passThrough;

  const sendOriginal = async (): Promise<PrepareSendImageResult> => {
    try {
      return {
        ok: true,
        image: {
          name: file.name || "image",
          mimeType: file.type,
          sizeBytes: file.size,
          dataUrl: await blobToDataUrl(file),
          recompressed: false,
        },
      };
    } catch {
      return { ok: false, reason: "unreadable" };
    }
  };

  const convertHeicAndPrepare = async (): Promise<PrepareSendImageResult> => {
    const convert =
      options?.convertHeic ??
      ((source: File) =>
        convertHeicImageFile(source, {
          environmentId: options?.environmentId,
          maxDimension: MODEL_MAX_IMAGE_EDGE,
        }));
    const converted = await convert(file);
    if (!converted.ok) {
      return {
        ok: false,
        reason:
          converted.reason === "input-too-large"
            ? "input-too-large"
            : converted.reason === "too-large"
              ? "too-large"
              : "unreadable",
      };
    }
    const next = await prepareImageForSend(converted.file, maxBytes, options);
    if (!next.ok) return next;
    return {
      ok: true,
      image: {
        ...next.image,
        recompressed: true,
      },
    };
  };

  // Without a canvas nothing can be measured or resized, so HEIC converts via
  // the server fallback and other formats rely on the byte budget alone.
  if (!canRecompress()) {
    if (isHeic) {
      return await convertHeicAndPrepare();
    }
    return withinByteBudget ? await sendOriginal() : { ok: false, reason: "too-large" };
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    if (isHeic) {
      return await convertHeicAndPrepare();
    }
    // Undecodable but small enough to send: forward it rather than refusing
    // over a measurement we could not take.
    return withinByteBudget ? await sendOriginal() : { ok: false, reason: "unreadable" };
  }

  // Byte size alone used to decide this, so a screenshot with an enormous
  // pixel count that happened to compress under the ceiling was forwarded at
  // full resolution and refused downstream. Both limits have to hold.
  // HEIC/HEIF always re-encodes to JPEG so models never receive raw HEIC.
  if (
    !isHeic &&
    withinByteBudget &&
    withinTarget &&
    Math.max(bitmap.width, bitmap.height) <= MODEL_MAX_IMAGE_EDGE
  ) {
    bitmap.close?.();
    return await sendOriginal();
  }

  const prepared = (encoded: Blob, mimeType: string) =>
    blobToDataUrl(encoded, mimeType).then(
      (dataUrl): PrepareSendImageResult => ({
        ok: true,
        image: {
          name: outputName(file.name || "image", mimeType),
          mimeType,
          sizeBytes: encoded.size,
          dataUrl,
          recompressed: true,
        },
      }),
    );

  try {
    const longestSide = Math.max(1, bitmap.width, bitmap.height);
    const draw = (dimension: number, opaque: boolean) => {
      const scale = Math.min(1, dimension / longestSide);
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const target = createCanvas(width, height);
      if (!target) return null;
      if (opaque) {
        target.context.fillStyle = "#ffffff";
        target.context.fillRect(0, 0, width, height);
      }
      target.context.drawImage(bitmap, 0, 0, width, height);
      return { target, width, height };
    };
    const encode = async (canvas: Canvas2D["canvas"], mimeType: string, quality: number) => {
      try {
        return await encodeCanvas(canvas, mimeType, quality);
      } catch {
        return null;
      }
    };

    const firstDimension = Math.min(MAX_INITIAL_DIMENSION, longestSide);
    const alphaCapable = ALPHA_CAPABLE_SOURCE_TYPES.has(file.type.toLowerCase());
    let transparent = false;
    if (alphaCapable) {
      const probe = draw(firstDimension, false);
      if (!probe) return { ok: false, reason: "unreadable" };
      transparent = hasTransparency(probe.target, probe.width, probe.height);
    }
    const preferredTypes = transparent
      ? (["image/webp", "image/png"] as const)
      : (["image/jpeg"] as const);

    // Aim for the target: lower the quality before the size, keeping the
    // smallest result in case nothing reaches it.
    let smallest: { readonly blob: Blob; readonly mimeType: string } | null = null;
    // The full size, then one step smaller; below that screenshot text blurs,
    // so the hard ceiling takes over.
    for (const dimension of [firstDimension, Math.floor(firstDimension * DIMENSION_SCALE)]) {
      const drawn = draw(dimension, !transparent);
      if (!drawn) return { ok: false, reason: "unreadable" };
      for (const mimeType of preferredTypes) {
        // PNG ignores quality and isn't aimed at a target; the ceiling loop takes it.
        if (mimeType === "image/png") break;
        let encodedAny = false;
        for (const quality of TARGET_QUALITY_STEPS) {
          const encoded = await encode(drawn.target.canvas, mimeType, quality);
          if (!encoded) break;
          encodedAny = true;
          if (encoded.size <= 0) continue;
          if (encoded.size <= Math.min(maxBytes, SEND_IMAGE_TARGET_BYTES)) {
            return await prepared(encoded, mimeType);
          }
          if (
            encoded.size <= maxBytes &&
            (smallest === null || encoded.size < smallest.blob.size)
          ) {
            smallest = { blob: encoded, mimeType };
          }
        }
        if (encodedAny) break;
      }
    }
    if (smallest !== null) return await prepared(smallest.blob, smallest.mimeType);

    // Nothing near the target: shrink until the hard ceiling holds.
    let dimension = firstDimension;
    while (dimension > 0) {
      const drawn = draw(dimension, !transparent);
      if (!drawn) return { ok: false, reason: "unreadable" };
      for (const mimeType of preferredTypes) {
        for (const quality of QUALITY_STEPS) {
          const encoded = await encode(drawn.target.canvas, mimeType, quality);
          if (!encoded) break;
          if (encoded.size > 0 && encoded.size <= maxBytes) {
            return await prepared(encoded, mimeType);
          }
          // PNG ignores quality; retrying the same dimensions is pointless.
          if (mimeType === "image/png") break;
        }
      }
      dimension = nextDimension(dimension);
    }
    return { ok: false, reason: "too-large" };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    bitmap.close();
  }
}

export async function prepareImageAttachmentsForSend(
  images: ReadonlyArray<{ readonly name: string; readonly file: File }>,
  options?: PrepareImageForSendOptions,
): Promise<PreparedSendImage[]> {
  const prepared: PreparedSendImage[] = [];
  for (const image of images) {
    const result = await prepareImageForSend(image.file, SEND_IMAGE_MAX_BYTES, options);
    if (!result.ok) {
      const detail =
        result.reason === "input-too-large"
          ? "exceeds the 25 MiB limit"
          : result.reason === "too-large"
            ? "could not be compressed below 2 MiB"
            : "could not be read or decoded";
      throw new SendImagePreparationError(`Image '${image.name}' ${detail}. It was not sent.`);
    }
    prepared.push(result.image);
  }
  return prepared;
}
