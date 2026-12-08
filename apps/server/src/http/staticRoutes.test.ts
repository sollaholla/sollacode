import { describe, expect, it } from "vite-plus/test";

import {
  resolveDevRedirectUrl,
  STATIC_BUNDLE_CACHE_CONTROL,
  STATIC_FILE_CACHE_CONTROL,
  STATIC_HTML_CACHE_CONTROL,
  staticCacheControlForPath,
} from "./staticRoutes.ts";

describe("staticCacheControlForPath", () => {
  it("returns immutable bundle caching for hashed assets on both POSIX and Windows paths", () => {
    expect(staticCacheControlForPath("assets/app-abc123.js")).toBe(STATIC_BUNDLE_CACHE_CONTROL);
    expect(staticCacheControlForPath("assets\\app-abc123.js")).toBe(STATIC_BUNDLE_CACHE_CONTROL);
    expect(staticCacheControlForPath("assets\\nested\\chunk-xyz.css")).toBe(
      STATIC_BUNDLE_CACHE_CONTROL,
    );
    expect(staticCacheControlForPath("assets")).toBe(STATIC_BUNDLE_CACHE_CONTROL);
  });

  it("returns no-store caching for root and nested index.html on both POSIX and Windows paths", () => {
    expect(staticCacheControlForPath("index.html")).toBe(STATIC_HTML_CACHE_CONTROL);
    expect(staticCacheControlForPath("docs/index.html")).toBe(STATIC_HTML_CACHE_CONTROL);
    expect(staticCacheControlForPath("docs\\index.html")).toBe(STATIC_HTML_CACHE_CONTROL);
  });

  it("returns revalidating no-cache for unhashed static files", () => {
    expect(staticCacheControlForPath("favicon.ico")).toBe(STATIC_FILE_CACHE_CONTROL);
    expect(staticCacheControlForPath("manifest.webmanifest")).toBe(STATIC_FILE_CACHE_CONTROL);
    expect(staticCacheControlForPath("icons\\logo.png")).toBe(STATIC_FILE_CACHE_CONTROL);
  });
});

describe("resolveDevRedirectUrl", () => {
  it("preserves pathname, query, and hash against the dev server origin", () => {
    expect(
      resolveDevRedirectUrl(
        new URL("http://localhost:5733/"),
        new URL("http://127.0.0.1:3773/env/thread-1?tab=diff#line-12"),
      ),
    ).toBe("http://localhost:5733/env/thread-1?tab=diff#line-12");
  });
});
