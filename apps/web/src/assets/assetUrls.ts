import { bytesToBase64 } from "@t3tools/shared/base64";
import { useAtomValue } from "@effect/atom-react";
import {
  assetThumbnailUrl,
  resolveAssetUrl,
  type AssetThumbnailSize,
} from "@t3tools/client-runtime/state/assets";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { useMemo } from "react";

import { assetEnvironment } from "~/state/assets";
import { usePreparedConnection } from "~/state/session";

export { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";

const DESKTOP_REMOTE_ASSET_PROXY_PATH = "/__solla/remote-asset";
const DESKTOP_REMOTE_ARTIFACT_PROXY_PATH = "/__solla/remote-artifact";
const DESKTOP_RENDERER_PROTOCOLS = new Set(["sollacode:", "t3code-dev:"]);

function encodeBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function resolveDisplayAssetUrl(
  httpBaseUrl: string,
  relativeUrl: string,
  rendererHref: string | null = typeof window === "undefined" ? null : window.location.href,
): string | null {
  const assetUrl = resolveAssetUrl(httpBaseUrl, relativeUrl);
  if (assetUrl === null || rendererHref === null) return assetUrl;

  try {
    const rendererUrl = new URL(rendererHref);
    if (!DESKTOP_RENDERER_PROTOCOLS.has(rendererUrl.protocol)) return assetUrl;

    const proxyUrl = new URL(DESKTOP_REMOTE_ASSET_PROXY_PATH, rendererUrl);
    proxyUrl.searchParams.set("url", assetUrl);
    return proxyUrl.toString();
  } catch {
    return assetUrl;
  }
}

/**
 * Give an artifact bundle a path-shaped desktop URL so its relative CSS,
 * scripts, fonts, and images stay inside the same signed revision capability.
 * The ordinary single-file proxy uses a query parameter, which cannot act as
 * a base URL for sibling files.
 */
export function resolveDisplayArtifactUrl(
  httpBaseUrl: string,
  relativeUrl: string,
  rendererHref: string | null = typeof window === "undefined" ? null : window.location.href,
): string | null {
  const assetUrl = resolveAssetUrl(httpBaseUrl, relativeUrl);
  if (assetUrl === null || rendererHref === null) return assetUrl;

  try {
    const rendererUrl = new URL(rendererHref);
    if (!DESKTOP_RENDERER_PROTOCOLS.has(rendererUrl.protocol)) return assetUrl;

    const target = new URL(assetUrl);
    if (
      (target.protocol !== "http:" && target.protocol !== "https:") ||
      target.username.length > 0 ||
      target.password.length > 0
    ) {
      return assetUrl;
    }
    // A relayed environment's links sit under the relay's path prefix.
    const assetPrefix = /^(?:\/api\/relay\/[^/]+)?\/api\/assets\//u.exec(target.pathname)?.[0];
    if (assetPrefix === undefined) return assetUrl;
    const assetSuffix = target.pathname.slice(assetPrefix.length);
    const separatorIndex = assetSuffix.indexOf("/");
    if (separatorIndex <= 0 || separatorIndex === assetSuffix.length - 1) return assetUrl;

    const token = assetSuffix.slice(0, separatorIndex);
    if (!/^[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+$/u.test(token)) return assetUrl;
    const bundleRoot = new URL(`${assetPrefix}${token}/`, target.origin).toString();
    const entryPath = assetSuffix.slice(separatorIndex + 1);
    const proxyUrl = new URL(
      `${DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/${encodeBase64Url(bundleRoot)}/${entryPath}`,
      rendererUrl,
    );
    proxyUrl.search = target.search;
    return proxyUrl.toString();
  } catch {
    return assetUrl;
  }
}

const DISPLAYED_IMAGE_MEMORY = 1_000;
const displayedImages = new Set<string>();

/**
 * Remembers an image link the page has drawn, so the enlarged viewer can show
 * that copy at once, from the browser's cache, while a larger one loads.
 */
export function markDisplayedImage(url: string): void {
  displayedImages.delete(url);
  displayedImages.add(url);
  if (displayedImages.size > DISPLAYED_IMAGE_MEMORY) {
    const oldest = displayedImages.values().next();
    if (!oldest.done) displayedImages.delete(oldest.value);
  }
}

export function wasImageDisplayed(url: string): boolean {
  return displayedImages.has(url);
}

/**
 * A display link for a smaller copy of the image (see `assetThumbnailUrl`).
 * The desktop app loads a host's images through its own proxy, which forwards
 * only the link inside it, so the size goes on that inner link.
 */
export function displayAssetThumbnailUrl(
  displayUrl: string,
  size: AssetThumbnailSize = "tile",
): string {
  try {
    const url = new URL(displayUrl);
    if (DESKTOP_RENDERER_PROTOCOLS.has(url.protocol)) {
      if (url.pathname !== DESKTOP_REMOTE_ASSET_PROXY_PATH) return displayUrl;
      const inner = url.searchParams.get("url");
      if (inner === null) return displayUrl;
      url.searchParams.set("url", assetThumbnailUrl(inner, size));
      return url.toString();
    }
  } catch {
    return displayUrl;
  }
  return assetThumbnailUrl(displayUrl, size);
}

export function withAssetRevision(url: string, revision: string): string {
  const normalizedRevision = revision.trim();
  if (normalizedRevision.length === 0) return url;
  try {
    const revised = new URL(url);
    revised.searchParams.set("solla_revision", normalizedRevision);
    return revised.toString();
  } catch {
    return url;
  }
}

export type AssetUrlState =
  | { readonly _tag: "Loading" }
  | {
      readonly _tag: "Failure";
      /** The host found nothing at the path, rather than refusing or failing to look. */
      readonly notFound?: boolean;
    }
  | {
      readonly _tag: "Success";
      readonly url: string;
      readonly expiresAt: number;
      readonly baseUrl: string;
    };

export function useAssetUrlState(
  environmentId: EnvironmentId,
  resource: AssetResource,
  display: "single" | "artifact" = "single",
): AssetUrlState {
  const preparedConnection = usePreparedConnection(environmentId);
  const result = useAtomValue(
    assetEnvironment.createUrl({
      environmentId,
      input: { resource },
    }),
  );
  if (result._tag === "Failure") {
    if (result.waiting) {
      return { _tag: "Loading" };
    }
    const cause: unknown = Cause.squash(result.cause);
    const notFound =
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      (cause._tag === "AssetWorkspaceAssetNotFoundError" ||
        cause._tag === "AssetAttachmentNotFoundError");
    return { _tag: "Failure", notFound };
  }
  if (preparedConnection._tag === "None" || result._tag !== "Success") {
    return { _tag: "Loading" };
  }
  const url =
    display === "artifact"
      ? resolveDisplayArtifactUrl(preparedConnection.value.httpBaseUrl, result.value.relativeUrl)
      : resolveDisplayAssetUrl(preparedConnection.value.httpBaseUrl, result.value.relativeUrl);
  return url === null
    ? { _tag: "Failure" }
    : {
        _tag: "Success",
        url,
        expiresAt: result.value.expiresAt,
        baseUrl: preparedConnection.value.httpBaseUrl,
      };
}

export function useAssetUrl(environmentId: EnvironmentId, resource: AssetResource): string | null {
  const result = useAssetUrlState(environmentId, resource);
  if (result._tag !== "Success") {
    return null;
  }
  return result.url;
}

export function useAssetUrlStates(
  environmentId: EnvironmentId,
  resources: ReadonlyArray<AssetResource>,
): ReadonlyArray<AssetUrlState> {
  const preparedConnection = usePreparedConnection(environmentId);
  const results = useAtomValue(
    assetEnvironment.createUrls({
      environmentId,
      resources,
    }),
  );
  return useMemo(
    () =>
      results.map((result): AssetUrlState => {
        if (result._tag === "Failure") {
          if (result.waiting) {
            return { _tag: "Loading" };
          }
          const cause: unknown = Cause.squash(result.cause);
          const notFound =
            typeof cause === "object" &&
            cause !== null &&
            "_tag" in cause &&
            (cause._tag === "AssetWorkspaceAssetNotFoundError" ||
              cause._tag === "AssetAttachmentNotFoundError");
          return { _tag: "Failure", notFound };
        }
        if (preparedConnection._tag === "None" || result._tag !== "Success") {
          return { _tag: "Loading" };
        }
        const url = resolveDisplayAssetUrl(
          preparedConnection.value.httpBaseUrl,
          result.value.relativeUrl,
        );
        return url === null
          ? { _tag: "Failure" }
          : {
              _tag: "Success",
              url,
              expiresAt: result.value.expiresAt,
              baseUrl: preparedConnection.value.httpBaseUrl,
            };
      }),
    [preparedConnection, results],
  );
}

export function useAssetUrls(
  environmentId: EnvironmentId,
  resources: ReadonlyArray<AssetResource>,
): ReadonlyArray<string | null> {
  const states = useAssetUrlStates(environmentId, resources);
  return useMemo(
    () => states.map((state) => (state._tag === "Success" ? state.url : null)),
    [states],
  );
}
