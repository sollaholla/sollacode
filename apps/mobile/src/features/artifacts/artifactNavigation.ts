/**
 * Resolves the HTTP(S) origin allowed inside an artifact WebView, returning
 * `null` for malformed or non-HTTP(S) URLs so callers never throw during render.
 */
export function resolveArtifactOrigin(uri: string): string | null {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Keeps an artifact WebView on the signed asset subtree selected by the host.
 * The asset response also carries a CSP sandbox; this is the native navigation
 * boundary for links and script-driven top-level navigations.
 */
export function isAllowedArtifactNavigation(candidateUrl: string, entryUrl: string): boolean {
  if (candidateUrl === "about:blank") return true;

  try {
    const candidate = new URL(candidateUrl);
    const entry = new URL(entryUrl);
    if (
      (candidate.protocol !== "http:" && candidate.protocol !== "https:") ||
      (entry.protocol !== "http:" && entry.protocol !== "https:")
    ) {
      return false;
    }
    if (candidate.origin !== entry.origin) return false;

    const entryDirectory = entry.pathname.endsWith("/")
      ? entry.pathname
      : entry.pathname.slice(0, entry.pathname.lastIndexOf("/") + 1);
    return candidate.pathname === entry.pathname || candidate.pathname.startsWith(entryDirectory);
  } catch {
    return false;
  }
}
