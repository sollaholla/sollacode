export interface NavigatorPlatformLike {
  readonly userAgent?: string;
  readonly platform?: string;
  readonly maxTouchPoints?: number;
}

/**
 * Detects iOS / iPadOS WebKit browsers (Safari, Home Screen PWAs, and WKWebView),
 * including iPadOS desktop-mode user agents (`MacIntel` with touch points).
 */
export function isIosWebKitNavigator(
  nav: NavigatorPlatformLike | undefined = typeof navigator === "undefined" ? undefined : navigator,
): boolean {
  if (!nav) return false;
  const userAgent = nav.userAgent ?? "";
  return (
    /\b(?:iPhone|iPad|iPod)\b/u.test(userAgent) ||
    (nav.platform === "MacIntel" && (nav.maxTouchPoints ?? 0) > 1)
  );
}
