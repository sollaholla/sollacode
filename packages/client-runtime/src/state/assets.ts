import {
  AssetAttachmentNotFoundError,
  AssetResource,
  EnvironmentId,
  WS_METHODS,
  type AssetCreateUrlInput,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/unstable/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import { createEnvironmentQueryAtomFamily } from "./runtime.ts";

const ASSET_URL_REFRESH_INTERVAL_MS = 30 * 60_000;
const ASSET_URL_STALE_TIME_MS = 5 * 60_000;
const ASSET_URL_IDLE_TTL_MS = 60 * 60_000;
/** A signed link outlives the socket that fetched it; well inside its one-hour expiry. */
const ASSET_URL_KEEP_ACROSS_RECONNECT_MS = 20 * 60_000;
/**
 * Bounds how long `assets.createUrl` may wait on a stalled or congested remote
 * socket before settling as a transient failure that image tiles can retry.
 */
export const ASSET_CREATE_URL_TIMEOUT_MS = 20_000;

export class AssetUrlTimeoutError extends Schema.TaggedErrorClass<AssetUrlTimeoutError>()(
  "AssetUrlTimeoutError",
  {
    resource: AssetResource,
    timeoutMs: Schema.Number,
  },
) {
  override get message(): string {
    return `Timed out requesting an asset link after ${this.timeoutMs} ms.`;
  }
}

/** An artifact page's link, kept while the page is open. */
export interface HeldArtifactUrl {
  readonly url: string;
  readonly expiresAt: number;
  /** The revision and connection it belongs to; a change means a different page. */
  readonly scope: string;
}

const ARTIFACT_URL_RENEW_BEFORE_EXPIRY_MS = 5 * 60_000;

/**
 * Which link an open artifact page should use. Links are re-signed on a timer
 * and every one is a new URL, so handing each to the frame reloads the page and
 * throws away a playing video. The first link stays until it nearly expires.
 */
export function holdArtifactUrl(
  held: HeldArtifactUrl | null,
  next: HeldArtifactUrl,
  nowMs: number,
): HeldArtifactUrl {
  return held !== null &&
    held.scope === next.scope &&
    nowMs < held.expiresAt - ARTIFACT_URL_RENEW_BEFORE_EXPIRY_MS
    ? held
    : next;
}

export class InvalidAssetCollectionKeyError extends Schema.TaggedErrorClass<InvalidAssetCollectionKeyError>()(
  "InvalidAssetCollectionKeyError",
  {
    key: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Invalid asset collection atom key: ${JSON.stringify(this.key)}.`;
  }
}

const decodeAssetCollectionKey = Schema.decodeUnknownSync(
  Schema.Tuple([EnvironmentId, Schema.Array(AssetResource)]),
);

export function parseAssetCollectionKey(
  key: string,
): readonly [EnvironmentId, ReadonlyArray<AssetResource>] {
  try {
    return decodeAssetCollectionKey(JSON.parse(key));
  } catch (cause) {
    throw new InvalidAssetCollectionKeyError({ key, cause });
  }
}

/**
 * Longest sides a client may ask an image link for. `tile` is a 320-pixel
 * thumbnail; `bubble` fills a chat bubble's image grid; `wide` a full-width
 * picture on a phone; `screen` the enlarged viewer, which fetches the original
 * only when someone zooms past it or asks for it. Each is a fraction of a
 * large screenshot's bytes.
 */
export const ASSET_THUMBNAIL_SIZES = {
  tile: "1",
  bubble: "640",
  wide: "1024",
  screen: "2048",
} as const;
export type AssetThumbnailSize = keyof typeof ASSET_THUMBNAIL_SIZES;

/**
 * The same image as a smaller JPEG: the server sends the original when it
 * can't make one, or when it is no bigger. Only server links are resized; a
 * local `blob:`, `data:` or `file:` preview is returned as it is. Plain string work,
 * since React Native's `URL` has no writable search params.
 */
export function assetThumbnailUrl(url: string, size: AssetThumbnailSize = "tile"): string {
  if (/^(?:blob|data|file):/iu.test(url)) return url;
  const hashAt = url.indexOf("#");
  const base = hashAt < 0 ? url : url.slice(0, hashAt);
  const hash = hashAt < 0 ? "" : url.slice(hashAt);
  if (/[?&]thumbnail=/u.test(base)) return url;
  const value = ASSET_THUMBNAIL_SIZES[size];
  return `${base}${base.includes("?") ? "&" : "?"}thumbnail=${value}${hash}`;
}

/**
 * The link with a load counter the host ignores, so the browser fetches it
 * again instead of reusing a stalled or failed request for the same URL.
 */
export function withLoadAttempt(url: string, attempt: number): string {
  if (attempt === 0 || /^(?:blob|data|file):/iu.test(url)) return url;
  const hashAt = url.indexOf("#");
  const base = hashAt < 0 ? url : url.slice(0, hashAt);
  const hash = hashAt < 0 ? "" : url.slice(hashAt);
  return `${base}${base.includes("?") ? "&" : "?"}solla_attempt=${attempt}${hash}`;
}

export function resolveAssetUrl(httpBaseUrl: string, relativeUrl: string): string | null {
  try {
    // Asset links are host-relative ("/api/assets/…"). An environment reached
    // through another host's relay lives under a path prefix, which a plain
    // URL resolve would drop.
    const base = new URL(httpBaseUrl);
    const prefix = base.pathname.replace(/\/+$/u, "");
    if (prefix.length > 0 && relativeUrl.startsWith("/") && !relativeUrl.startsWith("//")) {
      return new URL(`${prefix}${relativeUrl}`, base.origin).toString();
    }
    return new URL(relativeUrl, httpBaseUrl).toString();
  } catch {
    return null;
  }
}

const MISSING_ATTACHMENT_MEMORY_LIMIT = 4_096;

/**
 * Attachments the host has said it no longer has. A deleted file never comes back
 * under its id, so an open client asking again every half hour only fills the host's
 * logs. It takes two answers, because a forked chat's copy can land just after the
 * first request for it.
 */
export function createMissingAttachmentMemory(limit = MISSING_ATTACHMENT_MEMORY_LIMIT) {
  const notFoundCounts = new Map<string, number>();
  return {
    isMissing: (attachmentId: string) => (notFoundCounts.get(attachmentId) ?? 0) >= 2,
    recordNotFound: (attachmentId: string) => {
      if (!notFoundCounts.has(attachmentId) && notFoundCounts.size >= limit) {
        const oldest = notFoundCounts.keys().next();
        if (!oldest.done) notFoundCounts.delete(oldest.value);
      }
      notFoundCounts.set(attachmentId, (notFoundCounts.get(attachmentId) ?? 0) + 1);
    },
    recordFound: (attachmentId: string) => {
      notFoundCounts.delete(attachmentId);
    },
  };
}

export function createAssetEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const missingAttachments = createMissingAttachmentMemory();
  const createUrl = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:assets:create-url",
    staleTimeMs: ASSET_URL_STALE_TIME_MS,
    idleTtlMs: ASSET_URL_IDLE_TTL_MS,
    refreshIntervalMs: ASSET_URL_REFRESH_INTERVAL_MS,
    keepAcrossReconnectMs: ASSET_URL_KEEP_ACROSS_RECONNECT_MS,
    execute: (input: AssetCreateUrlInput) => {
      const { resource } = input;
      const createUrlRequest = request(WS_METHODS.assetsCreateUrl, input).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(ASSET_CREATE_URL_TIMEOUT_MS),
          orElse: () =>
            Effect.fail(
              new AssetUrlTimeoutError({
                resource,
                timeoutMs: ASSET_CREATE_URL_TIMEOUT_MS,
              }),
            ),
        }),
      );
      const attachmentId = resource._tag === "attachment" ? resource.attachmentId : null;
      if (attachmentId === null) return createUrlRequest;
      if (missingAttachments.isMissing(attachmentId)) {
        return Effect.fail(new AssetAttachmentNotFoundError({ resource }));
      }
      return createUrlRequest.pipe(
        Effect.tap(() => Effect.sync(() => missingAttachments.recordFound(attachmentId))),
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (error._tag === "AssetAttachmentNotFoundError") {
              missingAttachments.recordNotFound(attachmentId);
            }
          }),
        ),
      );
    },
  });
  const createUrlsFamily = Atom.family((key: string) => {
    const [environmentId, resources] = parseAssetCollectionKey(key);
    return Atom.make((get) =>
      resources.map((resource) =>
        get(
          createUrl({
            environmentId,
            input: { resource },
          }),
        ),
      ),
    ).pipe(
      Atom.setIdleTTL(ASSET_URL_IDLE_TTL_MS),
      Atom.withLabel(`environment-data:assets:create-urls:${key}`),
    );
  });

  return {
    createUrl,
    createUrls: (target: {
      readonly environmentId: EnvironmentId;
      readonly resources: ReadonlyArray<AssetResource>;
    }) => createUrlsFamily(JSON.stringify([target.environmentId, target.resources])),
  };
}
