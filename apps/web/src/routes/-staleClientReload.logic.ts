/**
 * A phone or browser left open across a release keeps running the old build.
 * Its next lazy import can ask for a chunk the server no longer has, and an
 * installed iOS web app that was backgrounded while the server updated will
 * stay on the old shell unless we re-check the server's version on resume.
 *
 * Instead of forcing a surprise reload, we detect newer builds from both the
 * live connection and fresh HTTP descriptor checks on resume, then prompt the
 * user to update (with a cache-busting shell reload) or defer.
 */

export const STALE_CLIENT_RELOAD_STORAGE_KEY = "solla:stale-client-reload:v1";
export const DISMISSED_WEB_APP_UPDATE_STORAGE_KEY = "solla:dismissed-web-app-update:v1";
/** One reload per old-to-new version pair in this window, so a page whose
    reload still comes back on the old build cannot loop. */
export const STALE_CLIENT_RELOAD_COOLDOWN_MS = 10 * 60 * 1_000;

interface ReloadStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
}

function normalizedVersion(version: string | null | undefined): string | null {
  const trimmed = version?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Whether `server` is a later release than `client`, comparing the dotted
 * numbers of each. Anything that is not plain dotted numbers counts as not
 * newer: a reload cannot help a page served from somewhere else.
 */
export function isNewerVersion(server: string, client: string): boolean {
  const parse = (version: string) =>
    /^\d+(?:\.\d+)*$/u.test(version) ? version.split(".").map(Number) : null;
  const serverParts = parse(server);
  const clientParts = parse(client);
  if (serverParts === null || clientParts === null) return false;
  const length = Math.max(serverParts.length, clientParts.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (serverParts[index] ?? 0) - (clientParts[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

/**
 * Picks the highest available server version strictly newer than `clientVersion`
 * that has not been dismissed for this session. Returns `null` inside the
 * desktop app (which manages its own updates).
 */
export function resolveAvailableWebAppUpdate(input: {
  readonly clientVersion: string | null | undefined;
  readonly serverVersions: ReadonlyArray<string | null | undefined>;
  readonly desktopBridgeAvailable: boolean;
  readonly dismissedVersion?: string | null | undefined;
}): string | null {
  if (input.desktopBridgeAvailable) return null;
  const client = normalizedVersion(input.clientVersion);
  if (!client) return null;

  let newest: string | null = null;
  for (const candidate of input.serverVersions) {
    const normalized = normalizedVersion(candidate);
    if (!normalized || !isNewerVersion(normalized, client)) continue;
    if (newest === null || isNewerVersion(normalized, newest)) {
      newest = normalized;
    }
  }
  if (newest === null) return null;
  const dismissed = normalizedVersion(input.dismissedVersion);
  if (dismissed !== null && !isNewerVersion(newest, dismissed)) {
    return null;
  }
  return newest;
}

export function readDismissedWebAppUpdateVersion(
  storage: Pick<ReloadStorage, "getItem"> | null,
): string | null {
  if (storage === null) return null;
  try {
    return normalizedVersion(storage.getItem(DISMISSED_WEB_APP_UPDATE_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function writeDismissedWebAppUpdateVersion(
  storage: Pick<ReloadStorage, "setItem"> | null,
  version: string,
): void {
  if (storage === null) return;
  const normalized = normalizedVersion(version);
  if (!normalized) return;
  try {
    storage.setItem(DISMISSED_WEB_APP_UPDATE_STORAGE_KEY, normalized);
  } catch {
    // Private browsing or quota errors must never block dismissing the prompt.
  }
}

/**
 * Extracts `serverVersion` from `/.well-known/t3/environment` JSON.
 */
export function extractEnvironmentDescriptorServerVersion(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const version = (payload as { readonly serverVersion?: unknown }).serverVersion;
  return typeof version === "string" ? normalizedVersion(version) : null;
}

/**
 * Whether this page should reload to pick up the server's build. Only for the
 * server that served the page (the desktop app ships its own build and is
 * never stale this way), only when the server is newer (an older server means
 * the page came from elsewhere, and reloading would not change it), and at
 * most once per version pair within the cooldown.
 */
export function shouldReloadStaleClient(input: {
  readonly clientVersion: string | null | undefined;
  readonly serverVersion: string | null | undefined;
  readonly desktopBridgeAvailable: boolean;
  readonly storage: ReloadStorage | null;
  readonly now: number;
}): boolean {
  if (input.desktopBridgeAvailable) return false;
  const client = normalizedVersion(input.clientVersion);
  const server = normalizedVersion(input.serverVersion);
  if (!client || !server || !isNewerVersion(server, client)) return false;
  // Without storage there is no loop guard, and a loop is worse than the
  // error screen, which recovers on its own.
  if (input.storage === null) return false;
  try {
    const raw = input.storage.getItem(STALE_CLIENT_RELOAD_STORAGE_KEY);
    if (raw !== null) {
      const parsed = JSON.parse(raw) as { pair?: unknown; at?: unknown };
      if (
        parsed.pair === `${client}->${server}` &&
        typeof parsed.at === "number" &&
        Math.abs(input.now - parsed.at) < STALE_CLIENT_RELOAD_COOLDOWN_MS
      ) {
        return false;
      }
    }
    input.storage.setItem(
      STALE_CLIENT_RELOAD_STORAGE_KEY,
      JSON.stringify({ pair: `${client}->${server}`, at: input.now }),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether reloading now would interrupt the person: they are typing in a
 * field, actively scrolling, viewing a dialog, or the page is in the
 * background (it reloads when they come back).
 */
export function isReloadDisruptive(input: {
  readonly visibilityState: DocumentVisibilityState;
  readonly activeElement: Element | null;
  readonly scrolling?: boolean;
  readonly hasOpenDialog?: boolean;
}): boolean {
  if (input.visibilityState !== "visible") return true;
  if (input.scrolling === true || input.hasOpenDialog === true) return true;
  const element = input.activeElement as (Element & { isContentEditable?: boolean }) | null;
  if (element === null) return false;
  const tag = element.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || element.isContentEditable === true;
}
