import {
  IMAGE_CONVERT_MAX_INPUT_BYTES,
  IMAGE_CONVERT_ROUTE_PATH,
  type EnvironmentId,
} from "@t3tools/contracts";

import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary/target";
import { readPreparedConnection } from "../state/session";

const HEIC_MIME_PATTERN = /^image\/(?:x-)?hei[cf](?:-sequence)?$/i;
const HEIC_FILENAME_PATTERN = /\.(?:heic|heif)$/i;
const HEIC_CONVERT_TIMEOUT_MS = 35_000;
const HEIC_DEFAULT_MAX_DIMENSION = 1568;
const HEIC_NATIVE_JPEG_QUALITY = 0.85;

export type HeicConversionResult =
  | { readonly ok: true; readonly file: File }
  | {
      readonly ok: false;
      readonly reason: "input-too-large" | "too-large" | "unreadable" | "aborted";
    };

export interface ConvertHeicImageOptions {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly maxDimension?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

export function isHeicImageMimeType(mimeType: string): boolean {
  return HEIC_MIME_PATTERN.test(mimeType.trim());
}

export function isHeicImageFilename(name: string): boolean {
  return HEIC_FILENAME_PATTERN.test(name.trim());
}

/**
 * Recognizes HEIC/HEIF files both when the OS/browser reports an explicit
 * `image/heic` / `image/heif` MIME type and when the browser leaves `file.type`
 * blank or `application/octet-stream` (common on Linux/Windows and some drops).
 */
export function isHeicImageFile(file: Pick<File, "type" | "name">): boolean {
  const mimeType = file.type.trim().toLowerCase();
  if (isHeicImageMimeType(mimeType)) {
    return true;
  }
  return (
    (mimeType === "" || mimeType === "application/octet-stream") && isHeicImageFilename(file.name)
  );
}

/**
 * Recognizes any browser-declared image file plus `.heic`/`.heif` files whose
 * MIME type was omitted by the OS/browser.
 */
export function isSupportedImageFile(file: Pick<File, "type" | "name">): boolean {
  return file.type.trim().toLowerCase().startsWith("image/") || isHeicImageFile(file);
}

export function convertedHeicJpegName(name: string): string {
  const trimmed = name.trim();
  if (HEIC_FILENAME_PATTERN.test(trimmed)) {
    return trimmed.replace(HEIC_FILENAME_PATTERN, ".jpg");
  }
  return `${trimmed || "image"}.jpg`;
}

function isJpegBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function resolveApiUrl(httpBaseUrl: string, pathWithQuery: string): string | null {
  try {
    const base = httpBaseUrl.endsWith("/") ? httpBaseUrl : `${httpBaseUrl}/`;
    const relative = pathWithQuery.startsWith("/") ? pathWithQuery.slice(1) : pathWithQuery;
    return new URL(relative, base).toString();
  } catch {
    return null;
  }
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

async function tryNativeBrowserHeicDecode(
  file: File,
  maxDimension: number,
  signal?: AbortSignal,
): Promise<File | null> {
  if (signal?.aborted) return null;
  if (
    typeof createImageBitmap !== "function" ||
    (typeof OffscreenCanvas !== "function" && typeof document === "undefined")
  ) {
    return null;
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return null;
  }

  try {
    if (signal?.aborted || bitmap.width <= 0 || bitmap.height <= 0) {
      return null;
    }
    const longestSide = Math.max(bitmap.width, bitmap.height);
    const scale = Math.min(1, maxDimension / longestSide);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    let blob: Blob | null = null;
    if (typeof OffscreenCanvas === "function") {
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      context.drawImage(bitmap, 0, 0, width, height);
      blob = await canvas.convertToBlob({ type: "image/jpeg", quality: HEIC_NATIVE_JPEG_QUALITY });
    } else if (typeof document !== "undefined") {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      context.drawImage(bitmap, 0, 0, width, height);
      blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/jpeg", HEIC_NATIVE_JPEG_QUALITY),
      );
    }

    if (!blob || blob.size <= 0 || blob.type !== "image/jpeg") {
      return null;
    }

    return new File([blob], convertedHeicJpegName(file.name), {
      type: "image/jpeg",
      lastModified: file.lastModified,
    });
  } catch {
    return null;
  } finally {
    bitmap.close?.();
  }
}

interface ResolvedConvertRequest {
  readonly url: string;
  readonly bearerToken: string | null;
  readonly credentials: RequestCredentials;
}

async function resolveImageConvertRequest(input: {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly searchParams: Record<string, string>;
}): Promise<ResolvedConvertRequest | null> {
  const query = new URLSearchParams(input.searchParams).toString();
  const pathWithQuery = `${IMAGE_CONVERT_ROUTE_PATH}?${query}`;

  // On desktop Electron, prefer the local primary server (loopback) so Apple
  // Photos exports convert locally without uploading raw HEIC over the network.
  if (typeof window !== "undefined" && window.desktopBridge !== undefined) {
    try {
      const url = resolvePrimaryEnvironmentHttpUrl(IMAGE_CONVERT_ROUTE_PATH, input.searchParams);
      const bearerToken = await readDesktopPrimaryBearerToken();
      if (bearerToken) {
        return { url, bearerToken, credentials: "omit" };
      }
      if (!input.environmentId) {
        return { url, bearerToken: null, credentials: "include" };
      }
    } catch {
      // Fall through to prepared connection lookup.
    }
  }

  if (input.environmentId) {
    const prepared = readPreparedConnection(input.environmentId);
    if (prepared) {
      const url = resolveApiUrl(prepared.httpBaseUrl, pathWithQuery);
      if (url) {
        const bearerToken = prepared.httpAuthorization?.token ?? null;
        return {
          url,
          bearerToken,
          credentials: bearerToken ? "omit" : "include",
        };
      }
    }
  }

  if (typeof window !== "undefined") {
    try {
      const url = resolvePrimaryEnvironmentHttpUrl(IMAGE_CONVERT_ROUTE_PATH, input.searchParams);
      return { url, bearerToken: null, credentials: "include" };
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Converts a `.heic`/`.heif` file to a browser- and model-compatible JPEG `File`.
 *
 * Uses native browser decoding when supported (e.g. Safari) and falls back to
 * the authenticated server conversion endpoint (`POST /api/media/convert-image`)
 * on Chromium/Electron/Firefox so thumbnails, lightbox previews, and sends work
 * across local, remote, and relayed environments.
 */
export async function convertHeicImageFile(
  file: File,
  options?: ConvertHeicImageOptions,
): Promise<HeicConversionResult> {
  if (options?.signal?.aborted) {
    return { ok: false, reason: "aborted" };
  }
  if (file.size <= 0) {
    return { ok: false, reason: "unreadable" };
  }
  if (file.size > IMAGE_CONVERT_MAX_INPUT_BYTES) {
    return { ok: false, reason: "input-too-large" };
  }

  const maxDimension = options?.maxDimension ?? HEIC_DEFAULT_MAX_DIMENSION;
  const nativeConverted = await tryNativeBrowserHeicDecode(file, maxDimension, options?.signal);
  if (options?.signal?.aborted) {
    return { ok: false, reason: "aborted" };
  }
  if (nativeConverted !== null) {
    return { ok: true, file: nativeConverted };
  }

  const endpoint = await resolveImageConvertRequest({
    environmentId: options?.environmentId,
    searchParams: {
      name: file.name || "image.heic",
      maxDimension: String(maxDimension),
    },
  });
  if (!endpoint) {
    return { ok: false, reason: "unreadable" };
  }

  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return { ok: false, reason: "unreadable" };
  }

  let body: ArrayBuffer;
  try {
    body = await file.arrayBuffer();
  } catch (error) {
    return isAbortError(error, options?.signal)
      ? { ok: false, reason: "aborted" }
      : { ok: false, reason: "unreadable" };
  }

  const normalizedType = file.type.trim().toLowerCase();
  const contentType = isHeicImageMimeType(normalizedType)
    ? normalizedType.includes("heif")
      ? "image/heif"
      : "image/heic"
    : file.name.trim().toLowerCase().endsWith(".heif")
      ? "image/heif"
      : "image/heic";

  const headers: Record<string, string> = {
    "Content-Type": contentType,
    Accept: "image/jpeg",
  };
  if (endpoint.bearerToken) {
    headers.Authorization = `Bearer ${endpoint.bearerToken}`;
  }

  const timeoutSignal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(HEIC_CONVERT_TIMEOUT_MS)
      : undefined;
  const signal =
    options?.signal && timeoutSignal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([options.signal, timeoutSignal])
      : (options?.signal ?? timeoutSignal);

  let response: Response;
  try {
    response = await fetchImpl(endpoint.url, {
      method: "POST",
      headers,
      body,
      credentials: endpoint.credentials,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    return isAbortError(error, options?.signal)
      ? { ok: false, reason: "aborted" }
      : { ok: false, reason: "unreadable" };
  }

  if (response.status === 413) {
    const bodyText = await response.text().catch(() => "");
    return {
      ok: false,
      reason: bodyText.includes("25 MiB") ? "input-too-large" : "too-large",
    };
  }
  if (!response.ok) {
    return { ok: false, reason: "unreadable" };
  }

  try {
    const convertedBytes = new Uint8Array(await response.arrayBuffer());
    if (!isJpegBytes(convertedBytes)) {
      return { ok: false, reason: "unreadable" };
    }
    return {
      ok: true,
      file: new File([convertedBytes], convertedHeicJpegName(file.name), {
        type: "image/jpeg",
        lastModified: file.lastModified,
      }),
    };
  } catch (error) {
    return isAbortError(error, options?.signal)
      ? { ok: false, reason: "aborted" }
      : { ok: false, reason: "unreadable" };
  }
}
