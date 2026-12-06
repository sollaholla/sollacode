import { useEffect, useState } from "react";

import { isElectron } from "~/env";
import { isMacPlatform } from "~/lib/utils";

let cachedFullscreenState: boolean | null = null;
let cachedBridge: Window["desktopBridge"] | undefined;
let unsubscribeBridge: (() => void) | null = null;
const fullscreenListeners = new Set<(fullscreen: boolean) => void>();

function syncBridgeIdentity(): void {
  const bridge = window.desktopBridge;
  if (bridge !== cachedBridge) {
    unsubscribeBridge?.();
    unsubscribeBridge = null;
    cachedBridge = bridge;
    cachedFullscreenState = null;
  }
}

function readInitialFullscreenState(): boolean {
  syncBridgeIdentity();
  if (cachedFullscreenState !== null) {
    return cachedFullscreenState;
  }
  const getWindowFullscreenState = cachedBridge?.getWindowFullscreenState;
  cachedFullscreenState =
    typeof getWindowFullscreenState === "function" ? getWindowFullscreenState() : false;
  return cachedFullscreenState;
}

function subscribeFullscreenState(listener: (fullscreen: boolean) => void): () => void {
  syncBridgeIdentity();
  fullscreenListeners.add(listener);
  if (unsubscribeBridge === null) {
    const onWindowFullscreenStateChange = cachedBridge?.onWindowFullscreenStateChange;
    if (typeof onWindowFullscreenStateChange === "function") {
      unsubscribeBridge = onWindowFullscreenStateChange((next) => {
        cachedFullscreenState = next;
        for (const notify of fullscreenListeners) {
          notify(next);
        }
      });
    }
  }
  return () => {
    fullscreenListeners.delete(listener);
    if (fullscreenListeners.size === 0) {
      unsubscribeBridge?.();
      unsubscribeBridge = null;
    }
  };
}

/**
 * True when native macOS traffic lights occupy the top-left corner of an
 * Electron desktop window (i.e. macOS Electron outside native fullscreen).
 * Full-bleed surfaces that sit flush against the top edge must clear
 * `MACOS_TRAFFIC_LIGHTS_LEFT_INSET` while this is true.
 */
export function useMacosDesktopTrafficLightsInset(): boolean {
  const isMacosDesktop =
    isElectron && typeof navigator !== "undefined" && isMacPlatform(navigator.platform);
  const [isWindowFullscreen, setIsWindowFullscreen] = useState(() =>
    isMacosDesktop ? readInitialFullscreenState() : false,
  );

  useEffect(() => {
    if (!isMacosDesktop) return;
    const unsubscribe = subscribeFullscreenState(setIsWindowFullscreen);
    if (cachedFullscreenState !== null) {
      setIsWindowFullscreen(cachedFullscreenState);
    }
    return unsubscribe;
  }, [isMacosDesktop]);

  return isMacosDesktop && !isWindowFullscreen;
}
