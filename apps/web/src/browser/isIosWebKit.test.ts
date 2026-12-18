// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { isIosWebKit, syncDocumentIosWebKitClass } from "./isIosWebKit";

const originalUserAgent = navigator.userAgent;
const originalPlatform = navigator.platform;
const originalMaxTouchPoints = navigator.maxTouchPoints;

function setNavigator(values: { userAgent: string; platform: string; maxTouchPoints: number }) {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(values.userAgent);
  vi.spyOn(navigator, "platform", "get").mockReturnValue(values.platform);
  vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(values.maxTouchPoints);
}

describe("isIosWebKit", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.classList.remove("ios-webkit");
  });

  it("adds ios-webkit class on iPhone Safari and iPadOS desktop-UA WebKit", () => {
    setNavigator({
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      platform: "iPhone",
      maxTouchPoints: 5,
    });
    expect(isIosWebKit()).toBe(true);
    expect(syncDocumentIosWebKitClass(document.documentElement)).toBe(true);
    expect(document.documentElement.classList.contains("ios-webkit")).toBe(true);

    setNavigator({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
      platform: "MacIntel",
      maxTouchPoints: 5,
    });
    expect(syncDocumentIosWebKitClass(document.documentElement)).toBe(true);
    expect(document.documentElement.classList.contains("ios-webkit")).toBe(true);
  });

  it("removes ios-webkit class on non-iOS desktop browsers", () => {
    document.documentElement.classList.add("ios-webkit");
    setNavigator({
      userAgent: originalUserAgent,
      platform: originalPlatform || "MacIntel",
      maxTouchPoints: Math.min(originalMaxTouchPoints, 0),
    });
    expect(isIosWebKit()).toBe(false);
    expect(syncDocumentIosWebKitClass(document.documentElement)).toBe(false);
    expect(document.documentElement.classList.contains("ios-webkit")).toBe(false);
  });
});
