/**
 * Signed asset capability path prefix (direct or via a relayed environment).
 * Restricting WebView navigation to this prefix ensures an untrusted workspace
 * HTML preview cannot navigate to `/api/auth/*` or other host routes on the
 * same origin.
 */
const SIGNED_ASSET_PREFIX_PATTERN =
  /^((?:\/api\/relay\/[^/]+)?\/api\/assets\/[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+\/)/u;

/**
 * Resolves the strict origin allowed inside `WorkspaceFileWebPreview` and checks
 * whether a WebView navigation request stays within that signed asset capability.
 */
export function resolveWorkspaceFileOrigin(uri: string): string | null {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isAllowedWorkspaceFileNavigation(requestUrl: string, entryUri: string): boolean {
  if (requestUrl === "about:blank") return true;
  let entry: URL;
  try {
    entry = new URL(entryUri);
    if (entry.protocol !== "http:" && entry.protocol !== "https:") return false;
  } catch {
    return false;
  }
  try {
    const parsed = new URL(requestUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.origin !== entry.origin) return false;
    const signedPrefix = SIGNED_ASSET_PREFIX_PATTERN.exec(entry.pathname)?.[1];
    if (signedPrefix !== undefined) {
      return parsed.pathname.startsWith(signedPrefix);
    }
    return parsed.pathname === entry.pathname;
  } catch {
    return false;
  }
}
