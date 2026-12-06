/**
 * Detects iOS / iPadOS WebKit browsers (Safari, Home Screen PWAs, and WKWebView).
 * Used to avoid heavyweight iOS-specific media/GPU allocations such as per-avatar
 * CoreMedia/AVPlayer `<video>` decoders that trigger WebKit Jetsam kills.
 */
export function isIosWebKit(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /\b(?:iPhone|iPad|iPod)\b/u.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}
