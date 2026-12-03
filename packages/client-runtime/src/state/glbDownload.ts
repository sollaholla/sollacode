// @effect-diagnostics globalTimers:off - client-side retry backoff timers for HTTP asset streaming
/**
 * Resilient, retryable, resumable GLB binary downloader for local and remote
 * Solla environments.
 *
 * Streams bytes with live progress, resumes interrupted remote transfers via
 * HTTP `Range` + `If-Range` when supported, enforces soft & hard byte budgets
 * before allocating large buffers, and keeps a small bounded LRU cache so tab
 * switches do not re-download remote models.
 */

export const GLB_AUTO_LOAD_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB
export const GLB_HARD_MAX_BYTES = 512 * 1024 * 1024; // 512 MiB
export const GLB_DEFAULT_MAX_ATTEMPTS = 3;

const GLB_CACHE_MAX_ENTRIES = 3;
const GLB_CACHE_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB

export type GlbDownloadErrorCode =
  | "aborted"
  | "not_found"
  | "unauthorized"
  | "needs_confirmation"
  | "too_large"
  | "network"
  | "http";

export class GlbDownloadError extends Error {
  readonly code: GlbDownloadErrorCode;
  readonly retryable: boolean;
  readonly status?: number | undefined;
  readonly totalBytes?: number | undefined;

  constructor(input: {
    readonly code: GlbDownloadErrorCode;
    readonly message: string;
    readonly retryable: boolean;
    readonly status?: number | undefined;
    readonly totalBytes?: number | undefined;
  }) {
    super(input.message);
    this.name = "GlbDownloadError";
    this.code = input.code;
    this.retryable = input.retryable;
    this.status = input.status;
    this.totalBytes = input.totalBytes;
  }
}

export interface GlbDownloadProgress {
  readonly loadedBytes: number;
  readonly totalBytes: number | null;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly resumed: boolean;
}

export interface GlbDownloadResult {
  readonly bytes: Uint8Array;
  readonly byteLength: number;
  readonly etag: string | null;
  readonly fromCache: boolean;
}

export interface DownloadGlbOptions {
  readonly url: string;
  readonly signal?: AbortSignal | undefined;
  /** Skip the soft-limit confirmation gate when the user explicitly confirmed loading a large model. */
  readonly allowLarge?: boolean | undefined;
  readonly autoLoadMaxBytes?: number | undefined;
  readonly hardMaxBytes?: number | undefined;
  readonly maxAttempts?: number | undefined;
  readonly retryBaseDelayMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly skipCache?: boolean | undefined;
  readonly onProgress?: ((progress: GlbDownloadProgress) => void) | undefined;
}

interface CacheEntry {
  readonly bytes: Uint8Array;
  readonly etag: string | null;
}

const glbMemoryCache = new Map<string, CacheEntry>();
let glbMemoryCacheBytes = 0;

function readCachedGlb(url: string): CacheEntry | null {
  const entry = glbMemoryCache.get(url);
  if (!entry) return null;
  // Refresh LRU order.
  glbMemoryCache.delete(url);
  glbMemoryCache.set(url, entry);
  return entry;
}

function writeCachedGlb(url: string, entry: CacheEntry): void {
  if (entry.bytes.byteLength > GLB_CACHE_MAX_BYTES) return;
  const existing = glbMemoryCache.get(url);
  if (existing) {
    glbMemoryCacheBytes -= existing.bytes.byteLength;
    glbMemoryCache.delete(url);
  }
  glbMemoryCache.set(url, entry);
  glbMemoryCacheBytes += entry.bytes.byteLength;

  while (glbMemoryCache.size > GLB_CACHE_MAX_ENTRIES || glbMemoryCacheBytes > GLB_CACHE_MAX_BYTES) {
    const oldestKey = glbMemoryCache.keys().next();
    if (oldestKey.done) break;
    const removed = glbMemoryCache.get(oldestKey.value);
    if (removed) glbMemoryCacheBytes -= removed.bytes.byteLength;
    glbMemoryCache.delete(oldestKey.value);
  }
}

export function clearGlbDownloadCache(): void {
  glbMemoryCache.clear();
  glbMemoryCacheBytes = 0;
}

export function formatGlbByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function parseContentLength(header: string | null): number | null {
  if (!header) return null;
  const value = Number(header.trim());
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const match = /\/(\d+)$/u.exec(header.trim());
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        new GlbDownloadError({
          code: "aborted",
          message: "Download cancelled.",
          retryable: false,
        }),
      );
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new GlbDownloadError({
          code: "aborted",
          message: "Download cancelled.",
          retryable: false,
        }),
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function checkByteBudget(
  totalBytes: number,
  autoLoadMaxBytes: number,
  hardMaxBytes: number,
  allowLarge: boolean,
): void {
  if (totalBytes > hardMaxBytes) {
    throw new GlbDownloadError({
      code: "too_large",
      message: `This GLB (${formatGlbByteSize(totalBytes)}) exceeds the ${formatGlbByteSize(hardMaxBytes)} in-app viewer limit.`,
      retryable: false,
      totalBytes,
    });
  }
  if (!allowLarge && totalBytes > autoLoadMaxBytes) {
    throw new GlbDownloadError({
      code: "needs_confirmation",
      message: `This GLB is ${formatGlbByteSize(totalBytes)}. Confirm to download and render it in the viewer.`,
      retryable: false,
      totalBytes,
    });
  }
}

function classifyHttpStatus(status: number): GlbDownloadError {
  if (status === 404 || status === 410) {
    return new GlbDownloadError({
      code: "not_found",
      message: "This GLB file could not be found on the host.",
      retryable: false,
      status,
    });
  }
  if (status === 401 || status === 403) {
    return new GlbDownloadError({
      code: "unauthorized",
      message: "Access to this GLB link expired or was refused. Retry to refresh the link.",
      retryable: true,
      status,
    });
  }
  if (status === 413) {
    return new GlbDownloadError({
      code: "too_large",
      message: "The host refused this GLB because it exceeds transfer size limits.",
      retryable: false,
      status,
    });
  }
  const retryable = status === 408 || status === 429 || status >= 500;
  return new GlbDownloadError({
    code: "http",
    message: `Could not download GLB (HTTP ${status}).`,
    retryable,
    status,
  });
}

function concatChunks(chunks: ReadonlyArray<Uint8Array>, totalLength: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]?.byteLength === totalLength) {
    return chunks[0];
  }
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export async function downloadGlbAsset(options: DownloadGlbOptions): Promise<GlbDownloadResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const allowLarge = options.allowLarge === true;
  const autoLoadMaxBytes = options.autoLoadMaxBytes ?? GLB_AUTO_LOAD_MAX_BYTES;
  const hardMaxBytes = options.hardMaxBytes ?? GLB_HARD_MAX_BYTES;
  const maxAttempts = Math.max(1, options.maxAttempts ?? GLB_DEFAULT_MAX_ATTEMPTS);
  const retryBaseDelayMs = options.retryBaseDelayMs ?? 450;

  if (options.signal?.aborted) {
    throw new GlbDownloadError({
      code: "aborted",
      message: "Download cancelled.",
      retryable: false,
    });
  }

  if (!options.skipCache) {
    const cached = readCachedGlb(options.url);
    if (cached) {
      options.onProgress?.({
        loadedBytes: cached.bytes.byteLength,
        totalBytes: cached.bytes.byteLength,
        attempt: 1,
        maxAttempts,
        resumed: false,
      });
      return {
        bytes: cached.bytes,
        byteLength: cached.bytes.byteLength,
        etag: cached.etag,
        fromCache: true,
      };
    }
  }

  let chunks: Uint8Array[] = [];
  let loadedBytes = 0;
  let expectedTotalBytes: number | null = null;
  let activeEtag: string | null = null;
  let acceptsRanges = false;
  let lastError: GlbDownloadError | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.signal?.aborted) {
      throw new GlbDownloadError({
        code: "aborted",
        message: "Download cancelled.",
        retryable: false,
      });
    }

    if (attempt > 1) {
      const backoffMs = retryBaseDelayMs * Math.pow(2, attempt - 2);
      await sleepAbortable(backoffMs, options.signal);
    }

    const canResumeRange = loadedBytes > 0 && acceptsRanges;
    const headers: Record<string, string> = {
      Accept: "model/gltf-binary, application/octet-stream;q=0.9, */*;q=0.1",
    };
    if (canResumeRange) {
      headers.Range = `bytes=${loadedBytes}-`;
      if (activeEtag) {
        headers["If-Range"] = activeEtag;
      }
    }

    let response: Response;
    try {
      response = await fetchFn(options.url, {
        method: "GET",
        headers,
        signal: options.signal ?? null,
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw new GlbDownloadError({
          code: "aborted",
          message: "Download cancelled.",
          retryable: false,
        });
      }
      lastError = new GlbDownloadError({
        code: "network",
        message:
          error instanceof Error && error.message
            ? `Network error while downloading GLB: ${error.message}`
            : "Network error while downloading GLB.",
        retryable: true,
      });
      if (attempt === maxAttempts) throw lastError;
      continue;
    }

    // If a resumed range became unsatisfiable (e.g., file shrank on disk), reset and restart cleanly.
    if (response.status === 416 && canResumeRange) {
      chunks = [];
      loadedBytes = 0;
      expectedTotalBytes = null;
      activeEtag = null;
      acceptsRanges = false;
      continue;
    }

    if (!response.ok) {
      const httpError = classifyHttpStatus(response.status);
      if (!httpError.retryable || attempt === maxAttempts) {
        throw httpError;
      }
      lastError = httpError;
      continue;
    }

    const responseEtag = response.headers.get("etag");
    const responseAcceptRanges =
      response.headers.get("accept-ranges")?.toLowerCase().includes("bytes") ?? false;
    acceptsRanges = acceptsRanges || responseAcceptRanges;

    let resumed = false;
    if (response.status === 206 && canResumeRange) {
      // File changed mid-transfer if strong/weak ETag no longer matches.
      if (activeEtag && responseEtag && activeEtag !== responseEtag) {
        chunks = [];
        loadedBytes = 0;
        expectedTotalBytes = null;
        activeEtag = null;
        continue;
      }
      resumed = true;
      const rangeTotal = parseContentRangeTotal(response.headers.get("content-range"));
      if (rangeTotal !== null) expectedTotalBytes = rangeTotal;
    } else {
      // Full 200 response: discard any partial buffer from an earlier interrupted attempt.
      chunks = [];
      loadedBytes = 0;
      expectedTotalBytes = parseContentLength(response.headers.get("content-length"));
      activeEtag = responseEtag;
    }

    if (expectedTotalBytes !== null) {
      try {
        checkByteBudget(expectedTotalBytes, autoLoadMaxBytes, hardMaxBytes, allowLarge);
      } catch (budgetError) {
        // Cancel the response stream promptly so we don't keep pulling bytes over remote.
        await response.body?.cancel().catch(() => undefined);
        throw budgetError;
      }
    }

    options.onProgress?.({
      loadedBytes,
      totalBytes: expectedTotalBytes,
      attempt,
      maxAttempts,
      resumed,
    });

    try {
      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            loadedBytes += value.byteLength;
            checkByteBudget(loadedBytes, autoLoadMaxBytes, hardMaxBytes, allowLarge);
            chunks.push(value);
            options.onProgress?.({
              loadedBytes,
              totalBytes: expectedTotalBytes,
              attempt,
              maxAttempts,
              resumed,
            });
          }
        } finally {
          reader.releaseLock();
        }
      } else {
        const buffer = await response.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        loadedBytes += bytes.byteLength;
        checkByteBudget(loadedBytes, autoLoadMaxBytes, hardMaxBytes, allowLarge);
        chunks.push(bytes);
        options.onProgress?.({
          loadedBytes,
          totalBytes: expectedTotalBytes ?? loadedBytes,
          attempt,
          maxAttempts,
          resumed,
        });
      }

      // Guard against silent truncated streams where `Content-Length` wasn't fully delivered.
      if (expectedTotalBytes !== null && loadedBytes < expectedTotalBytes) {
        throw new GlbDownloadError({
          code: "network",
          message: `Download interrupted after ${formatGlbByteSize(loadedBytes)} of ${formatGlbByteSize(expectedTotalBytes)}.`,
          retryable: true,
        });
      }

      const finalBytes = concatChunks(chunks, loadedBytes);
      writeCachedGlb(options.url, { bytes: finalBytes, etag: activeEtag });
      return {
        bytes: finalBytes,
        byteLength: finalBytes.byteLength,
        etag: activeEtag,
        fromCache: false,
      };
    } catch (streamError) {
      if (streamError instanceof GlbDownloadError) {
        if (!streamError.retryable || attempt === maxAttempts) {
          throw streamError;
        }
        lastError = streamError;
        continue;
      }
      if (options.signal?.aborted) {
        throw new GlbDownloadError({
          code: "aborted",
          message: "Download cancelled.",
          retryable: false,
        });
      }
      lastError = new GlbDownloadError({
        code: "network",
        message:
          streamError instanceof Error && streamError.message
            ? `Connection dropped while streaming GLB: ${streamError.message}`
            : "Connection dropped while streaming GLB.",
        retryable: true,
      });
      if (attempt === maxAttempts) throw lastError;
    }
  }

  throw (
    lastError ??
    new GlbDownloadError({
      code: "network",
      message: "Could not download GLB after multiple attempts.",
      retryable: true,
    })
  );
}
