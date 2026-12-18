import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { ASSET_ROUTE_PREFIX, type ResolvedAsset } from "../assets/AssetAccess.ts";
import * as ImageThumbnails from "../assets/ImageThumbnails.ts";

export const MUTABLE_ASSET_CACHE_CONTROL = "private, no-store, max-age=0";
// As long as a link stays the same (see `issuedAt` in AssetAccess). It was five
// minutes, after which a phone fetched every picture in view again.
export const REVISIONED_ASSET_CACHE_CONTROL = "private, max-age=3600, immutable";

export function assetCacheControlForUrl(url: URL): string {
  return url.searchParams.get("solla_revision")?.trim()
    ? REVISIONED_ASSET_CACHE_CONTROL
    : MUTABLE_ASSET_CACHE_CONTROL;
}

const SVG_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
const SANDBOXED_ASSET_PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=(), serial=(), bluetooth=(), clipboard-read=(), pointer-lock=()";

function sandboxedHtmlAssetContentSecurityPolicy(url: URL, publicOrigin?: string): string {
  const suffix = url.pathname.slice(`${ASSET_ROUTE_PREFIX}/`.length);
  const separatorIndex = suffix.indexOf("/");
  const token = separatorIndex >= 0 ? suffix.slice(0, separatorIndex) : "";
  const origin = publicOrigin ?? url.origin;
  // A sandbox without allow-same-origin has an opaque origin, so `self` is not
  // a reliable source for sibling scripts and styles. Authorize only this
  // signed capability prefix instead; relative files still load, while
  // arbitrary same-origin app/API resources remain unreachable.
  const capabilitySource = /^[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+$/u.test(token)
    ? `${origin}${ASSET_ROUTE_PREFIX}/${token}/`
    : "'none'";
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "connect-src 'none'",
    `font-src ${capabilitySource} data:`,
    "form-action 'none'",
    "frame-src 'none'",
    `img-src ${capabilitySource} data: blob:`,
    "manifest-src 'none'",
    // Video and audio play from the bundle's own files, and from clips a
    // page builds in memory (blob:) or inlines (data:).
    `media-src ${capabilitySource} data: blob:`,
    "object-src 'none'",
    `script-src ${capabilitySource} 'unsafe-inline'`,
    `style-src ${capabilitySource} 'unsafe-inline'`,
    "worker-src 'none'",
    "sandbox allow-scripts",
  ].join("; ");
}

export function artifactResponseHeaders(url: URL, publicOrigin?: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "private, max-age=3600, immutable",
    "Content-Security-Policy": sandboxedHtmlAssetContentSecurityPolicy(url, publicOrigin),
    "Permissions-Policy": SANDBOXED_ASSET_PERMISSIONS_POLICY,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
}

/**
 * An HTML or XHTML workspace file served from `/api/assets/` would otherwise
 * execute arbitrary JavaScript same-origin with Solla Code (allowing session
 * cookie theft and `/ws` RCE). Always isolate HTML assets in an opaque-origin
 * CSP sandbox.
 */
function isHtmlAsset(path: string | undefined, contentType: string | undefined): boolean {
  if (path !== undefined) {
    const lower = path.toLowerCase();
    if (lower.endsWith(".html") || lower.endsWith(".htm") || lower.endsWith(".xhtml")) {
      return true;
    }
  }
  if (contentType !== undefined) {
    const lower = contentType.toLowerCase();
    if (lower.includes("text/html") || lower.includes("application/xhtml+xml")) {
      return true;
    }
  }
  return false;
}

/**
 * An SVG is a document, not merely an image: it can carry inline script and
 * fetch external references. Serving a user-supplied one from the app's own
 * origin therefore hands an attacker same-origin execution — a stored-XSS
 * vector through anything that can be attached to a thread.
 *
 * Both delivery paths have to be covered. Assets read from disk are recognised
 * by extension; assets already in memory only carry a content type.
 */
function isSvgAsset(path: string | undefined, contentType: string | undefined): boolean {
  if (path !== undefined && path.toLowerCase().endsWith(".svg")) return true;
  return contentType !== undefined && contentType.toLowerCase().includes("image/svg+xml");
}

/**
 * A tile asking for a small copy of an image file, which it would otherwise
 * download whole: on a phone's data link that took over a minute per row of
 * 44-point thumbnails. Artifacts are pages, never resized.
 */
export function wantsAssetThumbnail(
  url: URL,
  asset: ResolvedAsset,
): asset is Extract<ResolvedAsset, { readonly kind: "file" }> {
  return asset.kind === "file" && asset.artifact !== true && assetThumbnailSize(url) !== null;
}

/**
 * The longest side a link's `thumbnail` asks for: `1` is the 320-pixel tile,
 * and a chat picture may ask for one of the larger sizes by number. Any other
 * value gets the original, as a server without this list sends it anyway.
 */
export function assetThumbnailSize(url: URL): ImageThumbnails.ThumbnailSize | null {
  const value = url.searchParams.get("thumbnail");
  if (value === "1") return ImageThumbnails.THUMBNAIL_MAX_PX;
  return ImageThumbnails.THUMBNAIL_SIZES.find((size) => String(size) === value) ?? null;
}

/**
 * The tag the platform puts on a file it serves: weak, from the file's size and
 * modification time. Kept in step with `Etag.layerWeak` so a caller's
 * `If-None-Match` can be answered without opening the file.
 */
export function assetFileEtag(info: {
  readonly size: FileSystem.Size;
  readonly mtime: Option.Option<Date>;
}): string {
  const modified = Option.match(info.mtime, {
    onNone: () => "0",
    onSome: (mtime) => mtime.getTime().toString(16),
  });
  return `W/"${info.size.toString(16)}-${modified}"`;
}

/** A thumbnail is a different picture from its file, so it carries its own tag. */
export function assetThumbnailEtag(
  fileEtag: string,
  size: ImageThumbnails.ThumbnailSize = ImageThumbnails.THUMBNAIL_MAX_PX,
): string {
  return `${fileEtag.slice(0, -1)}-t${size}"`;
}

/** The tag the caller already holds, if `If-None-Match` names one of these. */
export function heldAssetEtag(
  ifNoneMatch: string | undefined,
  etags: ReadonlyArray<string>,
): string | null {
  if (!ifNoneMatch) return null;
  const strip = (tag: string) => tag.trim().replace(/^W\//u, "");
  const held = new Set(ifNoneMatch.split(",").map(strip));
  return etags.find((tag) => held.has("*") || held.has(strip(tag))) ?? null;
}

const DEFAULT_SANDBOX_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox";

const PASSIVE_MEDIA_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".bmp",
  ".ico",
  ".mp4",
  ".m4v",
  ".mov",
  ".webm",
  ".mp3",
  ".m4a",
  ".wav",
  ".ogg",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".pdf",
]);

function isPassiveMediaAsset(path: string | undefined, contentType: string | undefined): boolean {
  const normalizedType = contentType?.split(";")[0]?.trim().toLowerCase();
  if (normalizedType !== undefined) {
    if (
      normalizedType === "image/svg+xml" ||
      normalizedType.includes("html") ||
      normalizedType.includes("xml")
    ) {
      return false;
    }
    if (
      normalizedType.startsWith("image/") ||
      normalizedType.startsWith("audio/") ||
      normalizedType.startsWith("video/") ||
      normalizedType.startsWith("font/") ||
      normalizedType === "application/pdf"
    ) {
      return true;
    }
    return false;
  }
  if (path === undefined) return false;
  const dotIndex = path.lastIndexOf(".");
  if (dotIndex < 0) return false;
  return PASSIVE_MEDIA_EXTENSIONS.has(path.slice(dotIndex).toLowerCase());
}

/**
 * Headers for one workspace asset.
 *
 * Cache-Control stays derived from the URL rather than the file path:
 * unversioned workspace paths must remain no-store, and only a revision-keyed
 * URL may be treated as immutable.
 */
export function assetResponseHeaders(input: {
  readonly url: URL;
  readonly publicOrigin?: string;
  readonly path?: string;
  readonly contentType?: string;
  readonly revisioned?: boolean;
}): Record<string, string> {
  return {
    // Unversioned workspace paths remain no-store. Remote/client previews
    // attach the message/activity revision, producing an immutable cache key
    // that changes when a newer result references the same filename. A project
    // favicon's link already names its content: no-store downloaded it twice
    // on every app open (100+ KB each for a large icon on a phone link).
    "Cache-Control": input.revisioned
      ? REVISIONED_ASSET_CACHE_CONTROL
      : assetCacheControlForUrl(input.url),
    "X-Content-Type-Options": "nosniff",
    ...(isSvgAsset(input.path, input.contentType)
      ? { "Content-Security-Policy": SVG_CONTENT_SECURITY_POLICY }
      : isHtmlAsset(input.path, input.contentType)
        ? {
            "Content-Security-Policy": sandboxedHtmlAssetContentSecurityPolicy(
              input.url,
              input.publicOrigin,
            ),
            "Permissions-Policy": SANDBOXED_ASSET_PERMISSIONS_POLICY,
            "Referrer-Policy": "no-referrer",
          }
        : isPassiveMediaAsset(input.path, input.contentType)
          ? {}
          : {
              "Content-Security-Policy": DEFAULT_SANDBOX_CONTENT_SECURITY_POLICY,
            }),
  };
}
