import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { type ClientSettings, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __flushClientSettingsPersistenceForTests,
  __resetClientSettingsPersistenceForTests,
  applyClientSettingsPatch,
  getClientSettings,
  mergeEnvironmentSettings,
  resolveEnvironmentIdentificationMode,
  selectAskFewerQuestions,
  splitEnvironmentSettingsPatch,
} from "./useSettings";

afterEach(() => {
  __resetClientSettingsPersistenceForTests();
  Reflect.deleteProperty(globalThis, "window");
});

describe("resolveEnvironmentIdentificationMode", () => {
  it("keeps identification hidden until client settings hydrate", () => {
    expect(resolveEnvironmentIdentificationMode({ mode: "artwork", settingsHydrated: false })).toBe(
      "none",
    );
    expect(resolveEnvironmentIdentificationMode({ mode: "pill", settingsHydrated: true })).toBe(
      "pill",
    );
  });
});

describe("mergeEnvironmentSettings", () => {
  it("routes the question switch to the host and prefers its explicit choice over legacy local state", () => {
    const legacy = { ...DEFAULT_CLIENT_SETTINGS, askFewerQuestions: true };
    expect(selectAskFewerQuestions(mergeEnvironmentSettings(DEFAULT_SERVER_SETTINGS, legacy))).toBe(
      true,
    );
    const patch = { askFewerQuestionsEnabled: false };
    expect(splitEnvironmentSettingsPatch(patch)).toEqual({ serverPatch: patch, clientPatch: {} });
    expect(
      selectAskFewerQuestions(
        mergeEnvironmentSettings({ ...DEFAULT_SERVER_SETTINGS, ...patch }, legacy),
      ),
    ).toBe(false);
  });

  it("combines the selected environment's server settings with client preferences", () => {
    const serverSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [ProviderInstanceId.make("codex_remote")]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
        },
      },
    };
    const clientSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      favorites: [
        {
          provider: ProviderInstanceId.make("codex_remote"),
          model: "gpt-5.4",
        },
      ],
    };

    const settings = mergeEnvironmentSettings(serverSettings, clientSettings);

    expect(settings.providerInstances).toBe(serverSettings.providerInstances);
    expect(settings.favorites).toBe(clientSettings.favorites);
  });
});

describe("splitEnvironmentSettingsPatch", () => {
  it("routes compaction percentage through the selected host server", () => {
    const { serverPatch, clientPatch } = splitEnvironmentSettingsPatch({
      autoCompactionThresholdPercentage: 72,
    });

    expect(serverPatch).toEqual({ autoCompactionThresholdPercentage: 72 });
    expect(clientPatch).toEqual({});
  });
});

describe("client settings hydration and serialized persistence", () => {
  it("preserves persisted keys and early patches applied before hydration finishes", async () => {
    let resolveHydrate!: (value: ClientSettings | null) => void;
    const hydratePromise = new Promise<ClientSettings | null>((resolve) => {
      resolveHydrate = resolve;
    });
    const persistedWrites: Array<ClientSettings> = [];
    const setClientSettings = vi.fn(async (settings: ClientSettings) => {
      persistedWrites.push(settings);
    });

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        desktopBridge: {
          getClientSettings: () => hydratePromise,
          setClientSettings,
        },
      },
    });

    // Apply an early patch while disk hydration is still in flight.
    applyClientSettingsPatch({ wordWrap: false });

    // Must not overwrite disk with DEFAULT_CLIENT_SETTINGS before hydration finishes.
    expect(setClientSettings).not.toHaveBeenCalled();
    expect(getClientSettings().wordWrap).toBe(false);

    // Resolve hydration with previously persisted settings for another key.
    resolveHydrate({
      ...DEFAULT_CLIENT_SETTINGS,
      timestampFormat: "24-hour",
      glassOpacity: 55,
      wordWrap: true,
    });
    await __flushClientSettingsPersistenceForTests();

    // Both the persisted settings AND the pre-hydration patch survive.
    expect(getClientSettings().timestampFormat).toBe("24-hour");
    expect(getClientSettings().glassOpacity).toBe(55);
    expect(getClientSettings().wordWrap).toBe(false);
    expect(persistedWrites).toHaveLength(1);
    expect(persistedWrites[0]).toMatchObject({
      timestampFormat: "24-hour",
      glassOpacity: 55,
      wordWrap: false,
    });
  });

  it("serializes and coalesces rapid writes so an older write never overwrites a newer snapshot", async () => {
    let resolveFirstWrite!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => {
      resolveFirstWrite = resolve;
    });
    const writtenOpacities: Array<number> = [];
    let callIndex = 0;
    let gateEnabled = false;

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        desktopBridge: {
          getClientSettings: async () => ({ ...DEFAULT_CLIENT_SETTINGS, glassOpacity: 60 }),
          setClientSettings: async (settings: ClientSettings) => {
            if (gateEnabled) {
              callIndex += 1;
              const currentCall = callIndex;
              if (currentCall === 1) {
                await firstWriteGate;
              }
              writtenOpacities.push(settings.glassOpacity);
            }
          },
        },
      },
    });

    // Hydrate first via a pre-hydration write trigger.
    applyClientSettingsPatch({ glassOpacity: 60 });
    await __flushClientSettingsPersistenceForTests();
    gateEnabled = true;

    // Fire three rapid updates while the first IPC write is still pending.
    applyClientSettingsPatch({ glassOpacity: 70 });
    applyClientSettingsPatch({ glassOpacity: 80 });
    applyClientSettingsPatch({ glassOpacity: 95 });

    // Only the first write has been dispatched so far; 80 & 95 coalesce behind it.
    expect(callIndex).toBe(1);

    resolveFirstWrite();
    await __flushClientSettingsPersistenceForTests();

    // Writes finish strictly in order and end on the latest snapshot (95).
    expect(writtenOpacities).toEqual([70, 95]);
    expect(getClientSettings().glassOpacity).toBe(95);
  });

  it("never overwrites disk with defaults when hydration fails transiently, and merges buffered patches once read recovers", async () => {
    let shouldFailRead = true;
    const persistedWrites: Array<ClientSettings> = [];
    const setClientSettings = vi.fn(async (settings: ClientSettings) => {
      persistedWrites.push(settings);
    });
    const getClientSettingsMock = vi.fn(async () => {
      if (shouldFailRead) {
        throw new Error("EBUSY: settings file temporarily locked");
      }
      return {
        ...DEFAULT_CLIENT_SETTINGS,
        timestampFormat: "24-hour" as const,
        glassOpacity: 42,
        wordWrap: true,
      };
    });

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        desktopBridge: {
          getClientSettings: getClientSettingsMock,
          setClientSettings,
        },
      },
    });

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // First patch triggers hydration, which fails transiently -> must NOT write defaults to disk.
      applyClientSettingsPatch({ wordWrap: false });
      await __flushClientSettingsPersistenceForTests();

      expect(getClientSettingsMock).toHaveBeenCalledTimes(1);
      expect(setClientSettings).not.toHaveBeenCalled();
      expect(getClientSettings().wordWrap).toBe(false);

      // Second patch while disk is still failing -> still must NOT overwrite disk.
      applyClientSettingsPatch({ confirmThreadArchive: false });
      await __flushClientSettingsPersistenceForTests();
      expect(setClientSettings).not.toHaveBeenCalled();

      // Disk recovers; next patch retries hydration, preserves disk values, and merges buffered patches.
      shouldFailRead = false;
      applyClientSettingsPatch({ diffIgnoreWhitespace: true });
      await __flushClientSettingsPersistenceForTests();

      expect(persistedWrites).toHaveLength(1);
      expect(persistedWrites[0]).toMatchObject({
        timestampFormat: "24-hour",
        glassOpacity: 42,
        wordWrap: false,
        confirmThreadArchive: false,
        diffIgnoreWhitespace: true,
      });
    } finally {
      errorSpy.mockRestore();
    }
  });
});
