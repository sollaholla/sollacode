import { describe, expect, it, vi } from "vite-plus/test";

import {
  createLinkPreviewCache,
  createLinkPreviewLoader,
  fetchLinkPreviewMetadata,
  formatLinkPreviewLabels,
  linkPreviewCacheKey,
  resolveLinkPreviewApiUrl,
} from "./linkPreviews.ts";

describe("linkPreviews helpers", () => {
  it("resolves API URLs regardless of trailing/leading slashes", () => {
    expect(resolveLinkPreviewApiUrl("https://studio.example", "/api/link-preview?url=a")).toBe(
      "https://studio.example/api/link-preview?url=a",
    );
    expect(
      resolveLinkPreviewApiUrl("https://studio.example/api/relay/mac/", "/api/link-preview?url=a"),
    ).toBe("https://studio.example/api/relay/mac/api/link-preview?url=a");
    expect(resolveLinkPreviewApiUrl("not a url", "/api/link-preview")).toBeNull();
  });

  it("formats titles and deduplicated subtitles", () => {
    expect(
      formatLinkPreviewLabels({
        preview: {
          url: "https://example.com/a",
          host: "example.com",
          title: "Release Notes",
          description: null,
          siteName: "Acme",
          hasImage: false,
        },
        host: "example.com",
      }),
    ).toEqual({ title: "Release Notes", subtitle: "Acme · example.com" });

    expect(
      formatLinkPreviewLabels({
        preview: {
          url: "https://example.com/a",
          host: "example.com",
          title: "Acme",
          description: null,
          siteName: "acme",
          hasImage: false,
        },
        host: "example.com",
      }),
    ).toEqual({ title: "Acme", subtitle: "example.com" });
  });

  it("scopes cache keys by origin and URL", () => {
    expect(linkPreviewCacheKey("http://127.0.0.1:3773", "https://example.com")).toBe(
      "http://127.0.0.1:3773|https://example.com",
    );
    expect(linkPreviewCacheKey(null, "https://example.com")).toBe("none|https://example.com");
  });

  it("validates link preview JSON against SparkLinkPreview schema and rejects malformed payloads", async () => {
    const badFetch = vi.fn(
      async () => new Response(JSON.stringify({ unexpected: 123 }), { status: 200 }),
    );
    expect(
      await fetchLinkPreviewMetadata({
        fetchImpl: badFetch,
        httpBaseUrl: "http://127.0.0.1:3773",
        url: "https://example.com/bad",
        bearerToken: null,
      }),
    ).toEqual({ status: "empty" });

    const goodFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            url: "https://example.com/ok",
            host: "example.com",
            title: "Docs",
            description: null,
            siteName: "Acme",
            hasImage: false,
          }),
          { status: 200 },
        ),
    );
    const ok = await fetchLinkPreviewMetadata({
      fetchImpl: goodFetch,
      httpBaseUrl: "http://127.0.0.1:3773",
      url: "https://example.com/ok",
      bearerToken: null,
    });
    expect(ok).toEqual({
      status: "ok",
      preview: {
        url: "https://example.com/ok",
        host: "example.com",
        title: "Docs",
        description: null,
        siteName: "Acme",
        hasImage: false,
      },
    });
  });
});

describe("createLinkPreviewCache", () => {
  it("invokes onEvict when overwriting an existing key or clearing the cache", () => {
    const evicted: Array<{ key: string; url: string }> = [];
    const cache = createLinkPreviewCache<{ readonly url: string; readonly bytes: number }>({
      maxEntries: 8,
      maxBytes: 1024,
      sizeOf: (entry) => entry.bytes,
      onEvict: (entry, key) => evicted.push({ key, url: entry.url }),
    });

    cache.set("k1", { url: "blob:first", bytes: 200 });
    cache.set("k1", { url: "blob:second", bytes: 300 });
    expect(evicted).toEqual([{ key: "k1", url: "blob:first" }]);
    expect(cache.size).toBe(1);
    expect(cache.bytes).toBe(300);

    cache.clear();
    expect(evicted).toEqual([
      { key: "k1", url: "blob:first" },
      { key: "k1", url: "blob:second" },
    ]);
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
  });

  it("enforces both entry-count and byte-budget LRU eviction", () => {
    const evicted: string[] = [];
    const cache = createLinkPreviewCache<{ readonly id: string; readonly bytes: number }>({
      maxEntries: 10,
      maxBytes: 100,
      sizeOf: (entry) => entry.bytes,
      onEvict: (entry) => evicted.push(entry.id),
    });

    cache.set("a", { id: "a", bytes: 60 });
    cache.set("b", { id: "b", bytes: 40 });
    // Promote "a" to MRU so "b" is evicted next when budget overflows.
    expect(cache.get("a")?.id).toBe("a");
    cache.set("c", { id: "c", bytes: 40 });
    expect(evicted).toEqual(["b"]);
    expect(cache.bytes).toBe(100);
    expect(cache.size).toBe(2);
  });
});

describe("createLinkPreviewLoader", () => {
  it("deduplicates concurrent loads and aborts the fetch only when all callers abort", async () => {
    let observedSignal: AbortSignal | undefined;
    let resolveFetch: ((value: { readonly id: string } | null) => void) | undefined;
    const fetcher = vi.fn(
      (signal: AbortSignal) =>
        new Promise<{ readonly id: string } | null>((resolve) => {
          observedSignal = signal;
          resolveFetch = resolve;
        }),
    );

    const loader = createLinkPreviewLoader<{ readonly id: string }>();
    const firstController = new AbortController();
    const secondController = new AbortController();

    const p1 = loader.load("k", fetcher, firstController.signal);
    const p2 = loader.load("k", fetcher, secondController.signal);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Aborting one caller keeps the shared fetch alive for the second caller.
    firstController.abort();
    expect(await p1).toBeNull();
    expect(observedSignal?.aborted).toBe(false);

    resolveFetch?.({ id: "loaded" });
    expect(await p2).toEqual({ id: "loaded" });
    expect(loader.cache.get("k")).toEqual({ id: "loaded" });
  });

  it("aborts the underlying fetch immediately when the sole caller aborts", async () => {
    let observedSignal: AbortSignal | undefined;
    const loader = createLinkPreviewLoader<{ readonly id: string }>();
    const caller = new AbortController();

    const pending = loader.load(
      "sole",
      (signal) =>
        new Promise((resolve) => {
          observedSignal = signal;
          signal.addEventListener("abort", () => resolve(null), { once: true });
        }),
      caller.signal,
    );

    caller.abort();
    expect(await pending).toBeNull();
    expect(observedSignal?.aborted).toBe(true);
    expect(loader.cache.get("sole")).toBeUndefined();
  });

  it("evicts resources produced after an in-flight abort so blob URLs cannot leak", async () => {
    const evicted: string[] = [];
    let finishFetch: (() => void) | undefined;
    const loader = createLinkPreviewLoader<{ readonly blobUrl: string }>({
      onEvict: (entry) => evicted.push(entry.blobUrl),
    });
    const caller = new AbortController();

    const pending = loader.load(
      "late",
      () =>
        new Promise((resolve) => {
          finishFetch = () => resolve({ blobUrl: "blob:orphaned" });
        }),
      caller.signal,
    );

    caller.abort();
    expect(await pending).toBeNull();
    finishFetch?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(evicted).toEqual(["blob:orphaned"]);
  });
});
