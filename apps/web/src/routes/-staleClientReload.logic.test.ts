import { describe, expect, it } from "vite-plus/test";

import {
  extractEnvironmentDescriptorServerVersion,
  isNewerVersion,
  isReloadDisruptive,
  readDismissedWebAppUpdateVersion,
  resolveAvailableWebAppUpdate,
  shouldReloadStaleClient,
  STALE_CLIENT_RELOAD_COOLDOWN_MS,
  STALE_CLIENT_RELOAD_STORAGE_KEY,
  writeDismissedWebAppUpdateVersion,
} from "./-staleClientReload.logic";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

describe("shouldReloadStaleClient", () => {
  const base = { desktopBridgeAvailable: false, now: 1_000_000 };

  it("reloads a page older than its server, once per version pair", () => {
    const storage = memoryStorage();
    const input = { ...base, clientVersion: "0.1.915", serverVersion: "0.1.916", storage };
    expect(shouldReloadStaleClient(input)).toBe(true);
    expect(storage.values.has(STALE_CLIENT_RELOAD_STORAGE_KEY)).toBe(true);
    // The reload came back on the old build: no loop.
    expect(shouldReloadStaleClient({ ...input, now: base.now + 5_000 })).toBe(false);
    // Long after, or a newer release, it may try again.
    expect(
      shouldReloadStaleClient({ ...input, now: base.now + STALE_CLIENT_RELOAD_COOLDOWN_MS + 1 }),
    ).toBe(true);
    expect(
      shouldReloadStaleClient({ ...input, serverVersion: "0.1.917", now: base.now + 6_000 }),
    ).toBe(true);
  });

  it("leaves matching versions, the desktop app and storage-less pages alone", () => {
    const storage = memoryStorage();
    expect(
      shouldReloadStaleClient({
        ...base,
        clientVersion: "0.1.916",
        serverVersion: " 0.1.916 ",
        storage,
      }),
    ).toBe(false);
    expect(
      shouldReloadStaleClient({
        ...base,
        desktopBridgeAvailable: true,
        clientVersion: "0.1.915",
        serverVersion: "0.1.916",
        storage,
      }),
    ).toBe(false);
    expect(
      shouldReloadStaleClient({ ...base, clientVersion: "0.1.915", serverVersion: null, storage }),
    ).toBe(false);
    expect(
      shouldReloadStaleClient({
        ...base,
        clientVersion: "0.1.915",
        serverVersion: "0.1.916",
        storage: null,
      }),
    ).toBe(false);
  });

  it("never reloads toward an older or unparseable server", () => {
    const storage = memoryStorage();
    expect(
      shouldReloadStaleClient({
        ...base,
        clientVersion: "0.1.916",
        serverVersion: "0.1.915",
        storage,
      }),
    ).toBe(false);
    expect(isNewerVersion("0.1.916", "0.1.915")).toBe(true);
    expect(isNewerVersion("0.2.0", "0.1.999")).toBe(true);
    expect(isNewerVersion("0.1.916", "0.1.916")).toBe(false);
    expect(isNewerVersion("0.1.916-dev", "0.1.915")).toBe(false);
  });

  it("ignores a corrupt guard instead of throwing", () => {
    const storage = memoryStorage();
    storage.values.set(STALE_CLIENT_RELOAD_STORAGE_KEY, "{not json");
    expect(
      shouldReloadStaleClient({
        ...base,
        clientVersion: "0.1.915",
        serverVersion: "0.1.916",
        storage,
      }),
    ).toBe(false);
  });
});

describe("isReloadDisruptive", () => {
  it("waits while typing or in the background", () => {
    const textarea = { tagName: "TEXTAREA" } as Element;
    const editable = { tagName: "DIV", isContentEditable: true } as unknown as Element;
    const button = { tagName: "BUTTON" } as Element;
    expect(isReloadDisruptive({ visibilityState: "hidden", activeElement: null })).toBe(true);
    expect(isReloadDisruptive({ visibilityState: "visible", activeElement: textarea })).toBe(true);
    expect(isReloadDisruptive({ visibilityState: "visible", activeElement: editable })).toBe(true);
    expect(isReloadDisruptive({ visibilityState: "visible", activeElement: button })).toBe(false);
    expect(isReloadDisruptive({ visibilityState: "visible", activeElement: null })).toBe(false);
    expect(
      isReloadDisruptive({ visibilityState: "visible", activeElement: null, scrolling: true }),
    ).toBe(true);
    expect(
      isReloadDisruptive({ visibilityState: "visible", activeElement: null, hasOpenDialog: true }),
    ).toBe(true);
  });
});

describe("resolveAvailableWebAppUpdate", () => {
  it("selects the highest server version newer than the client", () => {
    expect(
      resolveAvailableWebAppUpdate({
        clientVersion: "0.1.957",
        serverVersions: ["0.1.957", "0.1.958", "0.1.959"],
        desktopBridgeAvailable: false,
      }),
    ).toBe("0.1.959");
  });

  it("suppresses the dismissed version while still prompting for a newer release", () => {
    expect(
      resolveAvailableWebAppUpdate({
        clientVersion: "0.1.957",
        serverVersions: ["0.1.958"],
        desktopBridgeAvailable: false,
        dismissedVersion: "0.1.958",
      }),
    ).toBeNull();
    expect(
      resolveAvailableWebAppUpdate({
        clientVersion: "0.1.957",
        serverVersions: ["0.1.959"],
        desktopBridgeAvailable: false,
        dismissedVersion: "0.1.958",
      }),
    ).toBe("0.1.959");
  });

  it("returns null on desktop or when no server version is newer", () => {
    expect(
      resolveAvailableWebAppUpdate({
        clientVersion: "0.1.958",
        serverVersions: ["0.1.959"],
        desktopBridgeAvailable: true,
      }),
    ).toBeNull();
    expect(
      resolveAvailableWebAppUpdate({
        clientVersion: "0.1.958",
        serverVersions: ["0.1.958", "0.1.957", null],
        desktopBridgeAvailable: false,
      }),
    ).toBeNull();
  });

  it("persists dismissed version and extracts serverVersion from environment descriptors", () => {
    const storage = memoryStorage();
    expect(readDismissedWebAppUpdateVersion(storage)).toBeNull();
    writeDismissedWebAppUpdateVersion(storage, "0.1.958");
    expect(readDismissedWebAppUpdateVersion(storage)).toBe("0.1.958");
    expect(extractEnvironmentDescriptorServerVersion({ serverVersion: " 0.1.958 " })).toBe(
      "0.1.958",
    );
    expect(extractEnvironmentDescriptorServerVersion(null)).toBeNull();
  });
});
