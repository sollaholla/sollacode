import { isIosWebKitNavigator } from "@t3tools/shared/iosWebKit";

/**
 * Detects iOS / iPadOS WebKit browsers (Safari, Home Screen PWAs, and WKWebView).
 * Used to avoid heavyweight iOS-specific media/GPU allocations such as per-avatar
 * CoreMedia/AVPlayer `<video>` decoders and full-viewport compositor blur/filter
 * surfaces that trigger WebKit Jetsam kills.
 */
export function isIosWebKit(): boolean {
  return isIosWebKitNavigator();
}

/**
 * Marks `<html>` with `.ios-webkit` so CSS can opt iOS WebKit out of heavy
 * full-viewport `backdrop-filter` and SVG `feTurbulence` filter allocations
 * without changing desktop or Android visuals.
 */
export function syncDocumentIosWebKitClass(
  root: HTMLElement | null = typeof document === "undefined" ? null : document.documentElement,
): boolean {
  const ios = isIosWebKit();
  root?.classList.toggle("ios-webkit", ios);
  return ios;
}
