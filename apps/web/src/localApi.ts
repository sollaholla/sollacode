import type { ContextMenuItem, LocalApi } from "@t3tools/contracts";

import { showContextMenuFallback } from "./contextMenuFallback";
import { readBrowserClientSettings, writeBrowserClientSettings } from "./clientPersistenceStorage";
import { confirmInApp } from "./components/ui/appConfirm";

let cachedApi: LocalApi | undefined;

function parseSafeExternalUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function createBrowserLocalApi(): LocalApi {
  return {
    dialogs: {
      pickFolder: async (options) => {
        if (!window.desktopBridge) return null;
        return window.desktopBridge.pickFolder(options);
      },
      // Both former branches opened a NATIVE dialog - `window.confirm` in the
      // browser and Electron's message box over the bridge - and both stop the
      // renderer until answered. Solla shows its own dialog instead.
      confirm: async (message) => confirmInApp(message),
    },
    shell: {
      openExternal: async (url) => {
        const safeUrl = parseSafeExternalUrl(url);
        if (!safeUrl) {
          throw new Error("Unable to open link.");
        }
        if (window.desktopBridge) {
          const opened = await window.desktopBridge.openExternal(safeUrl);
          if (!opened) {
            throw new Error("Unable to open link.");
          }
          return;
        }

        const openedWindow = window.open(safeUrl, "_blank");
        if (!openedWindow) {
          throw new Error("Unable to open link.");
        }
        // Keeping the WindowProxy observable lets us distinguish a blocked
        // popup from a successful open. Sever the opener synchronously to
        // retain the reverse-tabnabbing protection previously supplied by the
        // `noopener` feature (which is allowed to return null on success).
        openedWindow.opener = null;
      },
    },
    contextMenu: {
      show: async <T extends string>(
        items: readonly ContextMenuItem<T>[],
        position?: { x: number; y: number },
      ): Promise<T | null> => {
        if (window.desktopBridge) {
          return window.desktopBridge.showContextMenu(items, position) as Promise<T | null>;
        }
        return showContextMenuFallback(items, position);
      },
    },
    persistence: {
      getClientSettings: async () => {
        if (window.desktopBridge) {
          return window.desktopBridge.getClientSettings();
        }
        return readBrowserClientSettings();
      },
      setClientSettings: async (settings) => {
        if (window.desktopBridge) {
          return window.desktopBridge.setClientSettings(settings);
        }
        writeBrowserClientSettings(settings);
      },
    },
  };
}

export function createLocalApi(): LocalApi {
  return createBrowserLocalApi();
}

export function readLocalApi(): LocalApi | undefined {
  if (typeof window === "undefined") return undefined;
  if (cachedApi) return cachedApi;

  cachedApi = createLocalApi();
  return cachedApi;
}

export function ensureLocalApi(): LocalApi {
  const api = readLocalApi();
  if (!api) {
    throw new Error("Local API not found");
  }
  return api;
}
