import { useEffect, useState } from "react";

import { isElectron } from "~/env";
import { isMacPlatform } from "~/lib/utils";

/**
 * True when native macOS traffic lights occupy the top-left corner of an
 * Electron desktop window (i.e. macOS Electron outside native fullscreen).
 * Full-bleed surfaces that sit flush against the top edge must clear
 * `MACOS_TRAFFIC_LIGHTS_LEFT_INSET` while this is true.
 */
export function useMacosDesktopTrafficLightsInset(): boolean {
  const isMacosDesktop =
    isElectron && typeof navigator !== "undefined" && isMacPlatform(navigator.platform);
  const [isWindowFullscreen, setIsWindowFullscreen] = useState(() => {
    if (!isMacosDesktop) return false;
    const getWindowFullscreenState = window.desktopBridge?.getWindowFullscreenState;
    return typeof getWindowFullscreenState === "function" ? getWindowFullscreenState() : false;
  });

  useEffect(() => {
    if (!isMacosDesktop) return;
    const bridge = window.desktopBridge;
    if (!bridge) return;
    const { getWindowFullscreenState, onWindowFullscreenStateChange } = bridge;
    if (
      typeof getWindowFullscreenState !== "function" ||
      typeof onWindowFullscreenStateChange !== "function"
    ) {
      return;
    }

    const unsubscribe = onWindowFullscreenStateChange(setIsWindowFullscreen);
    setIsWindowFullscreen(getWindowFullscreenState());
    return unsubscribe;
  }, [isMacosDesktop]);

  return isMacosDesktop && !isWindowFullscreen;
}
