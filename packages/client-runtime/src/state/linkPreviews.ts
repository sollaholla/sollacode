import { SparkLinkPreview } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeSparkLinkPreview = Schema.decodeUnknownOption(SparkLinkPreview);

export const DEFAULT_LINK_PREVIEW_MAX_ENTRIES = 128;
export const DEFAULT_LINK_PREVIEW_MAX_BYTES = 24 * 1024 * 1024;

export interface LinkPreviewCacheOptions<T> {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly sizeOf?: (entry: T) => number;
  readonly onEvict?: (entry: T, key: string) => void;
}

export interface LinkPreviewCache<T> {
  get(key: string): T | undefined;
  set(key: string, entry: T): void;
  delete(key: string): boolean;
  clear(): void;
  readonly size: number;
  readonly bytes: number;
}

/** Joins an environment HTTP base URL with a relative link-preview API path and query. */
export function resolveLinkPreviewApiUrl(
  httpBaseUrl: string,
  pathWithQuery: string,
): string | null {
  try {
    const base = httpBaseUrl.endsWith("/") ? httpBaseUrl : `${httpBaseUrl}/`;
    const relative = pathWithQuery.startsWith("/") ? pathWithQuery.slice(1) : pathWithQuery;
    return new URL(relative, base).toString();
  } catch {
    return null;
  }
}

/** Builds a stable cache key scoped to both environment origin and target URL. */
export function linkPreviewCacheKey(httpBaseUrl: string | null, url: string): string {
  return `${httpBaseUrl ?? "none"}|${url}`;
}

/** Resolves the display title and subtitle shared by web and mobile link-preview cards. */
export function formatLinkPreviewLabels(input: {
  readonly preview: SparkLinkPreview | null | undefined;
  readonly label?: string | null | undefined;
  readonly host: string;
}): { readonly title: string; readonly subtitle: string } {
  const title = input.preview?.title?.trim() || input.label?.trim() || input.host;
  const siteName = input.preview?.siteName?.trim();
  const subtitle =
    siteName &&
    siteName.toLowerCase() !== title.toLowerCase() &&
    siteName.toLowerCase() !== input.host.toLowerCase()
      ? `${siteName} · ${input.host}`
      : input.host;
  return { title, subtitle };
}

/**
 * Bounded LRU cache supporting both entry-count and byte-budget limits.
 * Overwriting an existing key or clearing the cache invokes `onEvict` on the
 * replaced entries so callers can deterministically release resources such as
 * object URLs (`URL.revokeObjectURL`).
 */
export function createLinkPreviewCache<T>(
  options: LinkPreviewCacheOptions<T> = {},
): LinkPreviewCache<T> {
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_LINK_PREVIEW_MAX_ENTRIES);
  const maxBytes = options.maxBytes;
  const sizeOf = options.sizeOf ?? (() => 0);
  const onEvict = options.onEvict;
  const entries = new Map<string, { readonly value: T; readonly bytes: number }>();
  let totalBytes = 0;

  const evictOldest = () => {
    const oldestKey = entries.keys().next().value;
    if (oldestKey === undefined) return false;
    const evicted = entries.get(oldestKey);
    entries.delete(oldestKey);
    if (evicted !== undefined) {
      totalBytes = Math.max(0, totalBytes - evicted.bytes);
      onEvict?.(evicted.value, oldestKey);
    }
    return true;
  };

  const overBudget = () =>
    entries.size > maxEntries ||
    (maxBytes !== undefined && totalBytes > maxBytes && entries.size > 1);

  return {
    get(key) {
      const existing = entries.get(key);
      if (existing === undefined) return undefined;
      entries.delete(key);
      entries.set(key, existing);
      return existing.value;
    },
    set(key, value) {
      const previous = entries.get(key);
      if (previous !== undefined) {
        entries.delete(key);
        totalBytes = Math.max(0, totalBytes - previous.bytes);
        if (previous.value !== value) {
          onEvict?.(previous.value, key);
        }
      }
      const entryBytes = Math.max(0, sizeOf(value));
      entries.set(key, { value, bytes: entryBytes });
      totalBytes += entryBytes;

      while (overBudget()) {
        if (!evictOldest()) break;
      }
    },
    delete(key) {
      const existing = entries.get(key);
      if (existing === undefined) return false;
      entries.delete(key);
      totalBytes = Math.max(0, totalBytes - existing.bytes);
      onEvict?.(existing.value, key);
      return true;
    },
    clear() {
      const snapshot = Array.from(entries.entries());
      entries.clear();
      totalBytes = 0;
      if (onEvict) {
        for (const [key, item] of snapshot) {
          onEvict(item.value, key);
        }
      }
    },
    get size() {
      return entries.size;
    },
    get bytes() {
      return totalBytes;
    },
  };
}

export interface LinkPreviewLoader<T> {
  readonly cache: LinkPreviewCache<T>;
  /**
   * Returns a cached entry or joins/starts a deduplicated in-flight load.
   * When every caller watching a key aborts its `signal`, the underlying
   * request's `AbortController` is aborted immediately.
   */
  load(
    key: string,
    fetcher: (signal: AbortSignal) => Promise<T | null>,
    signal?: AbortSignal,
  ): Promise<T | null>;
  clear(): void;
}

interface InFlightLoad<T> {
  readonly controller: AbortController;
  readonly promise: Promise<T | null>;
  waiters: number;
}

/** Creates a cache-backed loader with ref-counted in-flight deduplication and abort propagation. */
export function createLinkPreviewLoader<T>(
  options: LinkPreviewCacheOptions<T> = {},
): LinkPreviewLoader<T> {
  const cache = createLinkPreviewCache<T>(options);
  const inFlight = new Map<string, InFlightLoad<T>>();

  return {
    cache,
    load(key, fetcher, signal) {
      const cached = cache.get(key);
      if (cached !== undefined) {
        return Promise.resolve(cached);
      }
      if (signal?.aborted) {
        return Promise.resolve(null);
      }

      let record = inFlight.get(key);
      if (record === undefined) {
        const controller = new AbortController();
        const run = (async (): Promise<T | null> => {
          try {
            const loaded = await fetcher(controller.signal);
            if (loaded === null) {
              return null;
            }
            if (controller.signal.aborted) {
              options.onEvict?.(loaded, key);
              return null;
            }
            cache.set(key, loaded);
            return loaded;
          } catch {
            return null;
          } finally {
            if (inFlight.get(key)?.controller === controller) {
              inFlight.delete(key);
            }
          }
        })();
        record = { controller, promise: run, waiters: 1 };
        inFlight.set(key, record);
      } else {
        record.waiters += 1;
      }

      const activeRecord = record;
      if (!signal) {
        return activeRecord.promise;
      }

      return new Promise<T | null>((resolve) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          activeRecord.waiters = Math.max(0, activeRecord.waiters - 1);
          if (activeRecord.waiters === 0) {
            if (inFlight.get(key) === activeRecord) {
              inFlight.delete(key);
            }
            activeRecord.controller.abort();
          }
          resolve(null);
        };

        signal.addEventListener("abort", onAbort, { once: true });
        void activeRecord.promise.then((result) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(result);
        });
      });
    },
    clear() {
      for (const record of inFlight.values()) {
        record.controller.abort();
      }
      inFlight.clear();
      cache.clear();
    },
  };
}

/** Fetches link-preview metadata JSON for a URL against a Solla environment HTTP origin. */
export async function fetchLinkPreviewMetadata(input: {
  readonly fetchImpl: typeof fetch;
  readonly httpBaseUrl: string;
  readonly url: string;
  readonly bearerToken: string | null;
  readonly credentials?: RequestCredentials;
  readonly signal?: AbortSignal;
}): Promise<
  | { readonly status: "ok"; readonly preview: SparkLinkPreview }
  | { readonly status: "empty" }
  | { readonly status: "error" }
> {
  const endpoint = resolveLinkPreviewApiUrl(
    input.httpBaseUrl,
    `/api/link-preview?url=${encodeURIComponent(input.url)}`,
  );
  if (!endpoint) return { status: "error" };

  const headers: Record<string, string> = { Accept: "application/json" };
  if (input.bearerToken) {
    headers.Authorization = `Bearer ${input.bearerToken}`;
  }
  const init: RequestInit = {
    headers,
    ...(input.credentials !== undefined ? { credentials: input.credentials } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  };

  try {
    const response = await input.fetchImpl(endpoint, init);
    if (!response.ok) {
      return { status: "empty" };
    }
    const decoded = decodeSparkLinkPreview(await response.json());
    if (Option.isNone(decoded)) {
      return { status: "empty" };
    }
    return { status: "ok", preview: decoded.value };
  } catch {
    return { status: "error" };
  }
}
