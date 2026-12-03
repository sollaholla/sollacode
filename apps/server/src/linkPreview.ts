// @effect-diagnostics nodeBuiltinImport:off
/**
 * SSRF-safe, cached Open Graph / webpage link preview metadata & hero image
 * fetcher used by Spark and Solla Code clients so referenced URLs render like
 * iOS Messages link bubbles (hero image + title + domain, collapsing cleanly
 * when no hero image is present).
 */
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";

import { normalizeWebUrl } from "@t3tools/shared/referencedLinks";
import * as Effect from "effect/Effect";

import { detectSparkImageMimeType } from "./spark/sparkImages.ts";

export interface LinkPreviewMetadata {
  readonly url: string;
  readonly host: string;
  readonly title: string | null;
  readonly description: string | null;
  readonly siteName: string | null;
  readonly imageUrl: string | null;
}

export interface LinkPreviewImage {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export interface LinkPreviewWirePayload {
  readonly url: string;
  readonly host: string;
  readonly title: string | null;
  readonly description: string | null;
  readonly siteName: string | null;
  readonly hasImage: boolean;
}

const PREVIEW_TIMEOUT_MS = 5_000;
const IMAGE_TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 3;
const MAX_HTML_BYTES = 160 * 1024;
const MAX_HERO_IMAGE_BYTES = 8 * 1024 * 1024;
const PREVIEW_CACHE_MAX = 256;
const PREVIEW_SUCCESS_TTL_MS = 30 * 60 * 1000;
const PREVIEW_FAILURE_TTL_MS = 5 * 60 * 1000;
const IMAGE_CACHE_MAX_ENTRIES = 48;
const IMAGE_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const USER_AGENT = "SollaCodeLinkPreview/1.0 (+https://github.com/solla-code)";

const DISALLOWED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan"];
const DISALLOWED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
]);

interface CachedPreview {
  readonly value: LinkPreviewMetadata;
  readonly expiresAt: number;
}

interface CachedHeroImage {
  readonly value: LinkPreviewImage | null;
  readonly bytesLength: number;
  readonly expiresAt: number;
}

const previewCache = new Map<string, CachedPreview>();
const imageCache = new Map<string, CachedHeroImage>();
let imageCacheBytes = 0;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast + reserved
  return false;
}

export function isPrivateOrDisallowedIp(address: string): boolean {
  const ip = address.trim().toLowerCase();
  const version = NodeNet.isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) {
    if (ip === "::" || ip === "::1") return true;
    const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(ip);
    if (mappedV4?.[1]) return isPrivateIpv4(mappedV4[1]);
    // fc00::/7 (unique local), fe80::/10 (link local), ff00::/8 (multicast)
    if (
      ip.startsWith("fc") ||
      ip.startsWith("fd") ||
      ip.startsWith("fe8") ||
      ip.startsWith("fe9") ||
      ip.startsWith("fea") ||
      ip.startsWith("feb") ||
      ip.startsWith("ff")
    ) {
      return true;
    }
    return false;
  }
  return true;
}

export function isPublicPreviewHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/u, "");
  if (lower.length === 0) return false;
  if (DISALLOWED_HOSTS.has(lower)) return false;
  if (DISALLOWED_HOST_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return false;
  const unwrapped = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  if (NodeNet.isIP(unwrapped) !== 0) {
    return !isPrivateOrDisallowedIp(unwrapped);
  }
  // Single-label hostnames (e.g. intranet machines) are never public websites.
  return unwrapped.includes(".");
}

async function resolveAndVerifyPublicUrl(
  rawUrl: string,
  lookup: (hostname: string) => Promise<ReadonlyArray<{ readonly address: string }>>,
): Promise<URL | null> {
  const normalized = normalizeWebUrl(rawUrl);
  if (!normalized) return null;
  let parsed: URL;
  try {
    parsed = new URL(normalized.url);
  } catch {
    return null;
  }
  if (!isPublicPreviewHostname(parsed.hostname)) return null;
  const unwrapped =
    parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;
  if (NodeNet.isIP(unwrapped) !== 0) {
    return isPrivateOrDisallowedIp(unwrapped) ? null : parsed;
  }
  try {
    const records = await lookup(parsed.hostname);
    if (records.length === 0) return null;
    if (records.some((record) => isPrivateOrDisallowedIp(record.address))) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]{1,6});/gu, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#(\d{1,7});/gu, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/giu, (entity, name: string) => {
      switch (name.toLowerCase()) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
        case "#39":
          return "'";
        case "nbsp":
          return " ";
        default:
          return entity;
      }
    });
}

function cleanMetadataText(value: string | null | undefined, maxLength: number): string | null {
  if (!value) return null;
  const collapsed = decodeHtmlEntities(value).replace(/\s+/gu, " ").trim();
  if (collapsed.length === 0) return null;
  return collapsed.length <= maxLength ? collapsed : `${collapsed.slice(0, maxLength - 1)}…`;
}

function parseTagAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([a-zA-Z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gu;
  for (const match of tag.matchAll(pattern)) {
    const key = match[1]?.toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    if (key) attrs[key] = val;
  }
  return attrs;
}

function resolveCandidateUrl(raw: string | undefined, baseUrl: string): string | null {
  if (!raw) return null;
  const trimmed = decodeHtmlEntities(raw).trim();
  if (trimmed.length === 0) return null;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    if (!isPublicPreviewHostname(resolved.hostname)) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

/** Extract Open Graph / Twitter / HTML title, description, siteName and hero image from HTML. */
export function parseHtmlLinkPreview(html: string, pageUrl: string): LinkPreviewMetadata {
  const host = new URL(pageUrl).hostname.toLowerCase().replace(/^www\./u, "");
  // Most metadata sits inside <head>; bounding search avoids scanning huge bodies.
  const headEnd = html.search(/<\/head>/iu);
  const head = headEnd >= 0 ? html.slice(0, headEnd + 7) : html.slice(0, 64 * 1024);

  const metaByKey = new Map<string, string>();
  for (const match of head.matchAll(/<meta\b[^>]*>/giu)) {
    const attrs = parseTagAttributes(match[0]);
    const key = (attrs.property ?? attrs.name ?? "").trim().toLowerCase();
    const content = attrs.content?.trim();
    if (!key || !content) continue;
    if (!metaByKey.has(key)) {
      metaByKey.set(key, content);
    }
  }

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(head);
  const title = cleanMetadataText(
    metaByKey.get("og:title") ?? metaByKey.get("twitter:title") ?? titleMatch?.[1],
    200,
  );
  const description = cleanMetadataText(
    metaByKey.get("og:description") ??
      metaByKey.get("twitter:description") ??
      metaByKey.get("description"),
    300,
  );
  const siteName = cleanMetadataText(metaByKey.get("og:site_name"), 100);
  const imageUrl =
    resolveCandidateUrl(metaByKey.get("og:image:secure_url"), pageUrl) ??
    resolveCandidateUrl(metaByKey.get("og:image"), pageUrl) ??
    resolveCandidateUrl(metaByKey.get("twitter:image:src"), pageUrl) ??
    resolveCandidateUrl(metaByKey.get("twitter:image"), pageUrl);

  return {
    url: pageUrl,
    host,
    title,
    description,
    siteName,
    imageUrl,
  };
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) return null;
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    return buffer.byteLength <= maxBytes ? buffer : null;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        // For HTML head parsing, returning the prefix we already read is plenty;
        // for images, exceeding maxBytes fails cleanly.
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readHtmlPrefix(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    return new TextDecoder("utf-8", { fatal: false }).decode(buffer.subarray(0, maxBytes));
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      const slice = value.byteLength <= remaining ? value : value.subarray(0, remaining);
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(out);
}

interface FetchLinkOptions {
  readonly fetchImpl?: typeof fetch;
  readonly lookup?: (hostname: string) => Promise<ReadonlyArray<{ readonly address: string }>>;
  readonly now?: () => number;
}

const defaultLookup = (hostname: string) => NodeDnsPromises.lookup(hostname, { all: true });

async function fetchFollowingSafeRedirects(
  rawUrl: string,
  accept: string,
  timeoutMs: number,
  options: FetchLinkOptions,
): Promise<{ readonly response: Response; readonly finalUrl: string } | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const lookup = options.lookup ?? defaultLookup;
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const verified = await resolveAndVerifyPublicUrl(currentUrl, lookup);
    if (!verified) return null;
    const response = await fetchImpl(verified.href, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: accept,
        "User-Agent": USER_AGENT,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) return null;
      try {
        currentUrl = new URL(location, verified.href).href;
      } catch {
        return null;
      }
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    return { response, finalUrl: verified.href };
  }
  return null;
}

function setCachedPreview(key: string, entry: CachedPreview): void {
  previewCache.delete(key);
  previewCache.set(key, entry);
  while (previewCache.size > PREVIEW_CACHE_MAX) {
    const oldest = previewCache.keys().next().value;
    if (oldest === undefined) break;
    previewCache.delete(oldest);
  }
}

function setCachedHeroImage(key: string, entry: CachedHeroImage): void {
  const existing = imageCache.get(key);
  if (existing) {
    imageCacheBytes -= existing.bytesLength;
    imageCache.delete(key);
  }
  imageCache.set(key, entry);
  imageCacheBytes += entry.bytesLength;
  while (imageCache.size > IMAGE_CACHE_MAX_ENTRIES || imageCacheBytes > IMAGE_CACHE_MAX_BYTES) {
    const oldestKey = imageCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = imageCache.get(oldestKey);
    imageCache.delete(oldestKey);
    if (oldest) imageCacheBytes -= oldest.bytesLength;
  }
}

function fallbackPreview(rawUrl: string): LinkPreviewMetadata {
  const normalized = normalizeWebUrl(rawUrl);
  return {
    url: normalized?.url ?? rawUrl,
    host: normalized?.host ?? "",
    title: null,
    description: null,
    siteName: null,
    imageUrl: null,
  };
}

export function toLinkPreviewWirePayload(meta: LinkPreviewMetadata): LinkPreviewWirePayload {
  return {
    url: meta.url,
    host: meta.host,
    title: meta.title,
    description: meta.description,
    siteName: meta.siteName,
    hasImage: meta.imageUrl !== null,
  };
}

export async function fetchLinkPreviewMetadata(
  rawUrl: string,
  options: FetchLinkOptions = {},
): Promise<LinkPreviewMetadata> {
  const normalized = normalizeWebUrl(rawUrl);
  if (!normalized) return fallbackPreview(rawUrl);
  const now = options.now ?? Date.now;
  const cached = previewCache.get(normalized.url);
  if (cached && cached.expiresAt > now()) {
    return cached.value;
  }
  const fallback: LinkPreviewMetadata = {
    url: normalized.url,
    host: normalized.host,
    title: null,
    description: null,
    siteName: null,
    imageUrl: null,
  };
  try {
    const fetched = await fetchFollowingSafeRedirects(
      normalized.url,
      "text/html,application/xhtml+xml,image/*;q=0.5,*/*;q=0.1",
      PREVIEW_TIMEOUT_MS,
      options,
    );
    if (!fetched) {
      setCachedPreview(normalized.url, {
        value: fallback,
        expiresAt: now() + PREVIEW_FAILURE_TTL_MS,
      });
      return fallback;
    }
    const contentType = (fetched.response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.startsWith("image/") && !contentType.includes("svg")) {
      await fetched.response.body?.cancel().catch(() => {});
      const pathname = new URL(fetched.finalUrl).pathname;
      const filename = pathname.split("/").findLast((segment) => segment.length > 0) ?? null;
      const value: LinkPreviewMetadata = {
        url: normalized.url,
        host: normalized.host,
        title: filename ? decodeURIComponent(filename) : normalized.host,
        description: null,
        siteName: normalized.host,
        imageUrl: fetched.finalUrl,
      };
      setCachedPreview(normalized.url, { value, expiresAt: now() + PREVIEW_SUCCESS_TTL_MS });
      return value;
    }
    if (!contentType.includes("html") && !contentType.includes("xhtml")) {
      await fetched.response.body?.cancel().catch(() => {});
      setCachedPreview(normalized.url, {
        value: fallback,
        expiresAt: now() + PREVIEW_FAILURE_TTL_MS,
      });
      return fallback;
    }
    const html = await readHtmlPrefix(fetched.response, MAX_HTML_BYTES);
    const parsed = parseHtmlLinkPreview(html, fetched.finalUrl);
    const value: LinkPreviewMetadata = {
      ...parsed,
      url: normalized.url,
    };
    setCachedPreview(normalized.url, { value, expiresAt: now() + PREVIEW_SUCCESS_TTL_MS });
    return value;
  } catch {
    setCachedPreview(normalized.url, {
      value: fallback,
      expiresAt: now() + PREVIEW_FAILURE_TTL_MS,
    });
    return fallback;
  }
}

export async function fetchLinkPreviewHeroImage(
  rawUrl: string,
  options: FetchLinkOptions = {},
): Promise<LinkPreviewImage | null> {
  const normalized = normalizeWebUrl(rawUrl);
  if (!normalized) return null;
  const now = options.now ?? Date.now;
  const cached = imageCache.get(normalized.url);
  if (cached && cached.expiresAt > now()) {
    return cached.value;
  }
  const meta = await fetchLinkPreviewMetadata(normalized.url, options);
  if (!meta.imageUrl) {
    setCachedHeroImage(normalized.url, {
      value: null,
      bytesLength: 0,
      expiresAt: now() + PREVIEW_FAILURE_TTL_MS,
    });
    return null;
  }
  try {
    const fetched = await fetchFollowingSafeRedirects(
      meta.imageUrl,
      "image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8",
      IMAGE_TIMEOUT_MS,
      options,
    );
    if (!fetched) {
      setCachedHeroImage(normalized.url, {
        value: null,
        bytesLength: 0,
        expiresAt: now() + PREVIEW_FAILURE_TTL_MS,
      });
      return null;
    }
    const bytes = await readBoundedBytes(fetched.response, MAX_HERO_IMAGE_BYTES);
    if (!bytes || bytes.byteLength === 0) {
      setCachedHeroImage(normalized.url, {
        value: null,
        bytesLength: 0,
        expiresAt: now() + PREVIEW_FAILURE_TTL_MS,
      });
      return null;
    }
    const contentType = detectSparkImageMimeType(bytes);
    if (!contentType || contentType === "image/vnd.microsoft.icon") {
      setCachedHeroImage(normalized.url, {
        value: null,
        bytesLength: 0,
        expiresAt: now() + PREVIEW_FAILURE_TTL_MS,
      });
      return null;
    }
    const value: LinkPreviewImage = { bytes, contentType };
    setCachedHeroImage(normalized.url, {
      value,
      bytesLength: bytes.byteLength,
      expiresAt: now() + PREVIEW_SUCCESS_TTL_MS,
    });
    return value;
  } catch {
    setCachedHeroImage(normalized.url, {
      value: null,
      bytesLength: 0,
      expiresAt: now() + PREVIEW_FAILURE_TTL_MS,
    });
    return null;
  }
}

export const getLinkPreview = (url: string) =>
  Effect.promise(() => fetchLinkPreviewMetadata(url)).pipe(Effect.map(toLinkPreviewWirePayload));

export const getLinkPreviewImage = (url: string) =>
  Effect.promise(() => fetchLinkPreviewHeroImage(url));

/** Exposed for unit tests to isolate cache state. */
export function clearLinkPreviewCaches(): void {
  previewCache.clear();
  imageCache.clear();
  imageCacheBytes = 0;
}
