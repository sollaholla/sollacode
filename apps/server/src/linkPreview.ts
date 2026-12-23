// @effect-diagnostics nodeBuiltinImport:off
/**
 * SSRF-safe, cached Open Graph / webpage link preview metadata & hero image
 * fetcher used by Solla Code clients so referenced URLs render like
 * iOS Messages link bubbles (hero image + title + domain, collapsing cleanly
 * when no hero image is present).
 */
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import { hasPrivateHostnameSuffix } from "@t3tools/shared/publicImageUrl";
import { normalizeWebUrl } from "@t3tools/shared/referencedLinks";
import * as Effect from "effect/Effect";

import { detectWorkspaceRasterMimeType } from "./assets/AssetAccess.ts";

function startsWithAscii(bytes: Uint8Array, ascii: string, offset = 0): boolean {
  if (bytes.byteLength < offset + ascii.length) return false;
  for (let i = 0; i < ascii.length; i += 1) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

const HEIC_BRANDS = ["heic", "heix", "hevc", "hevx", "mif1", "msf1"] as const;

/** A preview picture's type by its leading bytes; null for anything else, SVG and HTML included. */
export function detectHeroImageMimeType(bytes: Uint8Array): string | null {
  const raster = detectWorkspaceRasterMimeType(bytes);
  if (raster !== null) return raster;
  if (
    startsWithAscii(bytes, "ftyp", 4) &&
    HEIC_BRANDS.some((brand) => startsWithAscii(bytes, brand, 8))
  ) {
    return "image/heic";
  }
  if (startsWithAscii(bytes, "BM")) return "image/bmp";
  if (startsWithAscii(bytes, "II*\0") || startsWithAscii(bytes, "MM\0*")) return "image/tiff";
  return null;
}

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

function parseIpv6Hextets(raw: string): Uint16Array | null {
  const ip = raw.trim().toLowerCase().split("%")[0] ?? "";
  if (NodeNet.isIP(ip) !== 6) return null;

  // Expand optional embedded IPv4 dotted-quad suffix (e.g. `::ffff:127.0.0.1`).
  let normalized = ip;
  const lastColon = normalized.lastIndexOf(":");
  const tail = lastColon >= 0 ? normalized.slice(lastColon + 1) : "";
  if (tail.includes(".")) {
    const octets = tail.split(".").map((part) => Number(part));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;

  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const out = new Uint16Array(8);
  for (let i = 0; i < 8; i += 1) {
    const parsed = Number.parseInt(groups[i]!, 16);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffff) return null;
    out[i] = parsed;
  }
  return out;
}

function ipv4FromHextets(hi: number, lo: number): string {
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

export function isPrivateOrDisallowedIp(address: string): boolean {
  const ip = address.trim().toLowerCase().split("%")[0] ?? "";
  const version = NodeNet.isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) {
    const h = parseIpv6Hextets(ip);
    if (!h) return true;
    const isAllZeroPrefix6 =
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
    // ::/128 (unspecified) and ::1/128 (loopback)
    if (isAllZeroPrefix6 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
    // ::/96 (deprecated IPv4-compatible IPv6)
    if (isAllZeroPrefix6) return true;
    // ::ffff:0:0/96 (IPv4-mapped IPv6, both dotted-quad and hex-pair forms)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
      return isPrivateIpv4(ipv4FromHextets(h[6]!, h[7]!));
    }
    // ::ffff:0:0:0/96 (IPv4-translated)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
      return isPrivateIpv4(ipv4FromHextets(h[6]!, h[7]!));
    }
    // 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64)
    if (h[0] === 0x0064 && h[1] === 0xff9b) {
      if (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
        return isPrivateIpv4(ipv4FromHextets(h[6]!, h[7]!));
      }
      if (h[2] === 0x0001) return true;
    }
    // 100::/64 (discard-only)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
    // 2001:db8::/32 (documentation)
    if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
    // 2002::/16 (6to4 embeds IPv4 in h[1], h[2])
    if (h[0] === 0x2002) {
      return isPrivateIpv4(ipv4FromHextets(h[1]!, h[2]!));
    }
    // fc00::/7 (unique local), fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast)
    if ((h[0]! & 0xfe00) === 0xfc00) return true;
    if ((h[0]! & 0xffc0) === 0xfe80) return true;
    if ((h[0]! & 0xffc0) === 0xfec0) return true;
    if ((h[0]! & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

export function isPublicPreviewHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.+$/u, "");
  if (lower.length === 0) return false;
  if (DISALLOWED_HOSTS.has(lower)) return false;
  if (hasPrivateHostnameSuffix(lower)) return false;
  const unwrapped = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  if (NodeNet.isIP(unwrapped) !== 0) {
    return !isPrivateOrDisallowedIp(unwrapped);
  }
  // Single-label hostnames (e.g. intranet machines) are never public websites.
  return unwrapped.includes(".");
}

interface VerifiedPublicTarget {
  readonly url: URL;
  readonly address: string;
  readonly family: 4 | 6;
}

async function resolveAndVerifyPublicUrl(
  rawUrl: string,
  lookup: (hostname: string) => Promise<ReadonlyArray<{ readonly address: string }>>,
): Promise<VerifiedPublicTarget | null> {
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
  const literalVersion = NodeNet.isIP(unwrapped);
  if (literalVersion !== 0) {
    if (isPrivateOrDisallowedIp(unwrapped)) return null;
    return { url: parsed, address: unwrapped, family: literalVersion === 6 ? 6 : 4 };
  }
  try {
    const records = await lookup(parsed.hostname);
    if (records.length === 0) return null;
    if (records.some((record) => isPrivateOrDisallowedIp(record.address))) return null;
    const first = records[0]!;
    const family = NodeNet.isIP(first.address) === 6 ? 6 : 4;
    return { url: parsed, address: first.address, family };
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
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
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

const MAX_CONCURRENT_LINK_FETCHES = 8;
const MAX_PENDING_LINK_FETCH_WAITERS = 64;
const LINK_FETCH_PERMIT_WAIT_TIMEOUT_MS = 5_000;
let activeLinkFetches = 0;
const pendingLinkFetchWaiters: Array<() => void> = [];

async function withLinkFetchPermit<T>(task: () => Promise<T>): Promise<T> {
  if (activeLinkFetches >= MAX_CONCURRENT_LINK_FETCHES) {
    if (pendingLinkFetchWaiters.length >= MAX_PENDING_LINK_FETCH_WAITERS) {
      throw new Error("Link preview fetch queue full");
    }
    await new Promise<void>((resolve, reject) => {
      const waitSignal = AbortSignal.timeout(LINK_FETCH_PERMIT_WAIT_TIMEOUT_MS);
      const wake = () => {
        waitSignal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const index = pendingLinkFetchWaiters.indexOf(wake);
        if (index >= 0) pendingLinkFetchWaiters.splice(index, 1);
        reject(new Error("Link preview fetch queue wait timed out"));
      };
      waitSignal.addEventListener("abort", onAbort, { once: true });
      pendingLinkFetchWaiters.push(wake);
    });
  } else {
    activeLinkFetches += 1;
  }
  try {
    return await task();
  } finally {
    const next = pendingLinkFetchWaiters.shift();
    if (next) {
      // Transfer this permit atomically to the next queued waiter so concurrent
      // callers arriving before its microtask runs cannot overshoot the cap.
      next();
    } else {
      activeLinkFetches -= 1;
    }
  }
}

const inFlightMetadata = new Map<string, Promise<LinkPreviewMetadata>>();
const inFlightHeroImages = new Map<string, Promise<LinkPreviewImage | null>>();

/**
 * Performs an HTTP(S) GET pinned to the exact pre-verified IP address so DNS
 * cannot rebind between `resolveAndVerifyPublicUrl` and TCP connect.
 * Enforces a hard wall-clock total request deadline (covering headers + body)
 * and applies pull-based stream backpressure.
 */
export function fetchWithPinnedIp(
  target: VerifiedPublicTarget,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const isHttps = target.url.protocol === "https:";
    const transport = isHttps ? NodeHttps : NodeHttp;
    let settled = false;
    let streamClosed = false;
    let req: NodeHttp.ClientRequest | null = null;
    let activeRes: NodeHttp.IncomingMessage | null = null;
    let activeController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const deadlineSignal = AbortSignal.timeout(timeoutMs);
    const onDeadline = () => {
      failRequest(new Error("Link preview request timed out"));
    };
    const clearDeadline = () => {
      deadlineSignal.removeEventListener("abort", onDeadline);
    };
    deadlineSignal.addEventListener("abort", onDeadline, { once: true });

    const failRequest = (err: Error) => {
      clearDeadline();
      if (!settled) {
        settled = true;
        reject(err);
      }
      if (!streamClosed && activeController) {
        streamClosed = true;
        try {
          activeController.error(err);
        } catch {
          // Stream already closed or cancelled.
        }
      }
      if (activeRes && !activeRes.destroyed) {
        activeRes.destroy(err);
      }
      if (req && !req.destroyed) {
        req.destroy(err);
      }
    };

    try {
      req = transport.request(
        target.url,
        {
          method: "GET",
          headers,
          timeout: timeoutMs,
          lookup: ((
            _hostname: string,
            options: unknown,
            callback: (
              err: NodeJS.ErrnoException | null,
              address: string | ReadonlyArray<{ address: string; family: number }>,
              family?: number,
            ) => void,
          ) => {
            const allRequested =
              typeof options === "object" &&
              options !== null &&
              "all" in options &&
              Boolean((options as { all?: boolean }).all);
            if (allRequested) {
              callback(null, [{ address: target.address, family: target.family }]);
            } else {
              callback(null, target.address, target.family);
            }
          }) as NodeHttp.RequestOptions["lookup"],
          // RFC 6066 forbids IP literals (IPv4 or IPv6) in TLS SNI servername.
          ...(isHttps && NodeNet.isIP(target.url.hostname.replace(/^\[|\]$/g, "")) === 0
            ? { servername: target.url.hostname }
            : {}),
        },
        (res) => {
          if (settled) {
            res.destroy();
            return;
          }
          activeRes = res;
          try {
            const status = res.statusCode ?? 502;
            if (!Number.isInteger(status) || status < 200 || status > 599) {
              failRequest(new Error(`Link preview received invalid HTTP status ${String(status)}`));
              return;
            }
            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(res.headers)) {
              if (Array.isArray(value)) {
                for (const entry of value) responseHeaders.append(key, entry);
              } else if (typeof value === "string") {
                responseHeaders.set(key, value);
              }
            }
            let body: ReadableStream<Uint8Array> | null = null;
            if (status === 204 || status === 205 || status === 304) {
              clearDeadline();
              streamClosed = true;
              res.destroy();
              if (req && !req.destroyed) req.destroy();
            } else {
              body = new ReadableStream<Uint8Array>({
                start(controller) {
                  activeController = controller;
                  res.pause();
                  res.on("data", (chunk: Buffer) => {
                    if (streamClosed) return;
                    try {
                      controller.enqueue(
                        new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
                      );
                    } catch {
                      streamClosed = true;
                      clearDeadline();
                      res.destroy();
                      return;
                    }
                    if ((controller.desiredSize ?? 0) <= 0) {
                      res.pause();
                    }
                  });
                  res.on("end", () => {
                    clearDeadline();
                    if (streamClosed) return;
                    streamClosed = true;
                    try {
                      controller.close();
                    } catch {
                      // Stream already closed or cancelled.
                    }
                  });
                  res.on("error", (err) => {
                    clearDeadline();
                    if (streamClosed) return;
                    streamClosed = true;
                    try {
                      controller.error(err);
                    } catch {
                      // Stream already closed or cancelled.
                    }
                  });
                  res.on("close", () => {
                    clearDeadline();
                    if (!streamClosed) {
                      streamClosed = true;
                      try {
                        if (res.complete) {
                          controller.close();
                        } else {
                          controller.error(new Error("Link preview response closed prematurely"));
                        }
                      } catch {
                        // Stream already closed or cancelled.
                      }
                    }
                  });
                },
                pull() {
                  if (!streamClosed && !res.destroyed) {
                    res.resume();
                  }
                },
                cancel() {
                  streamClosed = true;
                  clearDeadline();
                  if (!res.destroyed) res.destroy();
                  if (req && !req.destroyed) req.destroy();
                },
              });
            }
            const response = new Response(body, { status, headers: responseHeaders });
            settled = true;
            resolve(response);
          } catch (err) {
            failRequest(err instanceof Error ? err : new Error(String(err)));
          }
        },
      );
      req.on("timeout", () => {
        failRequest(new Error("Link preview request timed out"));
      });
      req.on("error", (err) => {
        failRequest(err instanceof Error ? err : new Error(String(err)));
      });
      req.end();
    } catch (err) {
      failRequest(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

async function fetchFollowingSafeRedirects(
  rawUrl: string,
  accept: string,
  timeoutMs: number,
  options: FetchLinkOptions,
): Promise<{ readonly response: Response; readonly finalUrl: string } | null> {
  const lookup = options.lookup ?? defaultLookup;
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const verified = await resolveAndVerifyPublicUrl(currentUrl, lookup);
    if (!verified) return null;
    const headers = {
      Accept: accept,
      "User-Agent": USER_AGENT,
    };
    const response = options.fetchImpl
      ? await options.fetchImpl(verified.url.href, {
          method: "GET",
          redirect: "manual",
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        })
      : await fetchWithPinnedIp(verified, headers, timeoutMs);
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) return null;
      try {
        currentUrl = new URL(location, verified.url.href).href;
      } catch {
        return null;
      }
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    return { response, finalUrl: verified.url.href };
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

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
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
  const existingInFlight = inFlightMetadata.get(normalized.url);
  if (existingInFlight) {
    return existingInFlight;
  }
  const fallback: LinkPreviewMetadata = {
    url: normalized.url,
    host: normalized.host,
    title: null,
    description: null,
    siteName: null,
    imageUrl: null,
  };
  const promise = (async (): Promise<LinkPreviewMetadata> => {
    try {
      return await withLinkFetchPermit(async (): Promise<LinkPreviewMetadata> => {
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
            await fetched.response.body?.cancel().catch(() => undefined);
            const pathname = new URL(fetched.finalUrl).pathname;
            const filename = pathname.split("/").findLast((segment) => segment.length > 0) ?? null;
            const value: LinkPreviewMetadata = {
              url: normalized.url,
              host: normalized.host,
              title: filename ? safeDecodeUriComponent(filename) : normalized.host,
              description: null,
              siteName: normalized.host,
              imageUrl: fetched.finalUrl,
            };
            setCachedPreview(normalized.url, {
              value,
              expiresAt: now() + PREVIEW_SUCCESS_TTL_MS,
            });
            return value;
          }
          if (!contentType.includes("html") && !contentType.includes("xhtml")) {
            await fetched.response.body?.cancel().catch(() => undefined);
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
      });
    } catch {
      // Local permit saturation / wait timeout: return fallback without
      // poisoning the failure cache so a subsequent retry can succeed.
      return fallback;
    }
  })().finally(() => {
    if (inFlightMetadata.get(normalized.url) === promise) {
      inFlightMetadata.delete(normalized.url);
    }
  });
  inFlightMetadata.set(normalized.url, promise);
  return promise;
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
  const existingInFlight = inFlightHeroImages.get(normalized.url);
  if (existingInFlight) {
    return existingInFlight;
  }
  const promise = (async (): Promise<LinkPreviewImage | null> => {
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
      return await withLinkFetchPermit(async () => {
        try {
          const fetched = await fetchFollowingSafeRedirects(
            meta.imageUrl!,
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
          const contentType = detectHeroImageMimeType(bytes);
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
      });
    } catch {
      // Local permit saturation / wait timeout: return null without poisoning the failure cache.
      return null;
    }
  })().finally(() => {
    if (inFlightHeroImages.get(normalized.url) === promise) {
      inFlightHeroImages.delete(normalized.url);
    }
  });
  inFlightHeroImages.set(normalized.url, promise);
  return promise;
}

export const getLinkPreview = (url: string) =>
  Effect.tryPromise(() => fetchLinkPreviewMetadata(url)).pipe(
    Effect.orElseSucceed(() => fallbackPreview(url)),
    Effect.map(toLinkPreviewWirePayload),
  );

export const getLinkPreviewImage = (url: string) =>
  Effect.tryPromise(() => fetchLinkPreviewHeroImage(url)).pipe(Effect.orElseSucceed(() => null));

/** Exposed for unit tests to isolate cache state. */
export function clearLinkPreviewCaches(): void {
  previewCache.clear();
  imageCache.clear();
  imageCacheBytes = 0;
}
