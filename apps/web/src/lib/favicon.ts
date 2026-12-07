/**
 * Favicon helpers for the preview tab strip and markdown links.
 *
 * Delegates to `@t3tools/shared/publicFaviconHost` so private, Tailscale, LAN,
 * localhost, and IP-literal origins never leak to third-party favicon endpoints
 * and ports are stripped. Callers should render a `<Globe />` fallback whenever
 * `null` is returned or the image fails via `onError`.
 */
export {
  isPublicFaviconHostname,
  publicFaviconUrlForHost,
  publicFaviconUrlForOrigin as faviconUrlForOrigin,
} from "@t3tools/shared/publicFaviconHost";
