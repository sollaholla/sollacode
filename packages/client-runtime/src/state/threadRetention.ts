import { isIosWebKitNavigator, type NavigatorPlatformLike } from "@t3tools/shared/iosWebKit";

// On a phone, thread routes unmount during back navigation. Retain the stream-backed
// state across short subscriber gaps without keeping every opened thread alive.
export const THREAD_STATE_IDLE_TTL_MS = 5 * 60_000;

// iOS WebKit WebContent processes face strict Jetsam memory limits, so visited
// background threads release their stream-backed snapshots sooner while still
// surviving short back-navigation gaps.
export const IOS_WEBKIT_THREAD_STATE_IDLE_TTL_MS = 60_000;

export function resolveThreadStateIdleTtlMs(
  nav: NavigatorPlatformLike | undefined = typeof navigator === "undefined" ? undefined : navigator,
): number {
  return isIosWebKitNavigator(nav) ? IOS_WEBKIT_THREAD_STATE_IDLE_TTL_MS : THREAD_STATE_IDLE_TTL_MS;
}
