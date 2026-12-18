import { bytesToBase64 } from "@t3tools/shared/base64";

/**
 * 192 KiB per transfer chunk: divisible by 3 so every slice encodes to an exact
 * 256 KiB unpadded base64 block (except possibly the final chunk) and can be
 * decoded straight into a pre-allocated WebView `Uint8Array` without ever
 * materializing a full-file base64 string on either side of the bridge.
 */
export const MOBILE_GLB_CHUNK_BYTES = 192 * 1024;
export const MOBILE_GLB_CACHE_MAX_FILES = 3;
export const MOBILE_GLB_CACHE_MAX_BYTES = 60 * 1024 * 1024;

export interface CachedGlbEntry {
  readonly name: string;
  readonly sizeBytes: number;
  readonly modifiedAtMs: number;
}

/**
 * Yields base64-encoded chunks directly from zero-copy `Uint8Array.subarray`
 * slices so peak JS-heap allocation stays O(chunkSize) instead of O(fileSize).
 */
export function* iterGlbBase64Chunks(
  bytes: Uint8Array,
  chunkBytes: number = MOBILE_GLB_CHUNK_BYTES,
): Generator<string> {
  const safeChunkBytes = Math.max(3, Math.floor(chunkBytes / 3) * 3);
  for (let offset = 0; offset < bytes.byteLength; offset += safeChunkBytes) {
    yield bytesToBase64(
      bytes.subarray(offset, Math.min(bytes.byteLength, offset + safeChunkBytes)),
    );
  }
}

/**
 * Selects oldest cached GLB filenames to evict so the on-device preview cache
 * stays within file-count and total-byte bounds while keeping `preserveName`.
 */
export function planGlbCacheEviction(input: {
  readonly entries: ReadonlyArray<CachedGlbEntry>;
  readonly preserveName: string;
  readonly maxFiles?: number;
  readonly maxBytes?: number;
}): ReadonlyArray<string> {
  const maxFiles = input.maxFiles ?? MOBILE_GLB_CACHE_MAX_FILES;
  const maxBytes = input.maxBytes ?? MOBILE_GLB_CACHE_MAX_BYTES;
  const ordered = [...input.entries].toSorted((a, b) => b.modifiedAtMs - a.modifiedAtMs);

  const kept: Array<CachedGlbEntry> = [];
  const evict: Array<string> = [];
  let totalBytes = 0;

  for (const entry of ordered) {
    if (entry.name === input.preserveName) {
      kept.push(entry);
      totalBytes += entry.sizeBytes;
    }
  }

  for (const entry of ordered) {
    if (entry.name === input.preserveName) continue;
    if (kept.length < maxFiles && totalBytes + entry.sizeBytes <= maxBytes) {
      kept.push(entry);
      totalBytes += entry.sizeBytes;
    } else {
      evict.push(entry.name);
    }
  }

  return evict;
}
