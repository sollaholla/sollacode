// Mobile thread routes unmount during back navigation. Retain the stream-backed
// state across short subscriber gaps without keeping every opened thread alive.
export const THREAD_STATE_IDLE_TTL_MS = 5 * 60_000;

// iOS WebKit WebContent processes face strict Jetsam memory limits, so visited
// background threads release their stream-backed snapshots sooner while still
// surviving short back-navigation gaps.
export const IOS_WEBKIT_THREAD_STATE_IDLE_TTL_MS = 60_000;

interface NavigatorPlatformLike {
  readonly userAgent?: string;
  readonly platform?: string;
  readonly maxTouchPoints?: number;
}

export function resolveThreadStateIdleTtlMs(
  nav: NavigatorPlatformLike | undefined = typeof navigator === "undefined" ? undefined : navigator,
): number {
  if (!nav) return THREAD_STATE_IDLE_TTL_MS;
  const userAgent = nav.userAgent ?? "";
  const isIosWebKit =
    /\b(?:iPhone|iPad|iPod)\b/u.test(userAgent) ||
    (nav.platform === "MacIntel" && (nav.maxTouchPoints ?? 0) > 1);
  return isIosWebKit ? IOS_WEBKIT_THREAD_STATE_IDLE_TTL_MS : THREAD_STATE_IDLE_TTL_MS;
}
