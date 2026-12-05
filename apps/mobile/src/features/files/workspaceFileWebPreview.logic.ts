/**
 * Resolves the strict origin allowed inside `WorkspaceFileWebPreview` and checks
 * whether a WebView navigation request stays within that signed asset host.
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
  const entryOrigin = resolveWorkspaceFileOrigin(entryUri);
  if (entryOrigin === null) return false;
  try {
    const parsed = new URL(requestUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.origin === entryOrigin;
  } catch {
    return false;
  }
}
