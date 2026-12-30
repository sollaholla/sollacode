/**
 * Environment-scoped settings hooks.
 *
 * Abstracts the split between server-authoritative settings (persisted in
 * `settings.json` on the server, fetched via `server.getConfig`) and
 * client-only settings (persisted in localStorage).
 *
 * Live server settings always require an environment id. Primary-environment
 * access is intentionally named as such so environment-sensitive consumers
 * cannot silently read the wrong server's settings.
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { RegistryContext, useAtom, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/unstable/reactivity";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import {
  type ClientSettingsPatch,
  type ClientSettings,
  DEFAULT_CLIENT_SETTINGS,
  type EnvironmentIdentificationMode,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { toastManager } from "../components/ui/toast";
import { APP_STAGE_LABEL } from "~/branding";
import { resolveSidebarV2Enabled } from "~/branding.logic";
import { ensureLocalApi } from "~/localApi";
import * as Struct from "effect/Struct";
import {
  primaryServerConfigAtom,
  primaryServerSettingsAtom,
  serverEnvironment,
} from "~/state/server";
import { usePrimaryEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";

const CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE = "[CLIENT_SETTINGS]";

type UnifiedSettingsPatch = ServerSettingsPatch & ClientSettingsPatch;

const clientSettingsListeners = new Set<() => void>();
const clientSettingsHydrationListeners = new Set<() => void>();
let clientSettingsSnapshot = DEFAULT_CLIENT_SETTINGS;
let clientSettingsHydrated = false;
let clientSettingsHydrationPromise: Promise<void> | null = null;
let clientSettingsHydrationGeneration = 0;
let pendingPreHydrationClientPatch: ClientSettingsPatch = {};
let hasPendingPreHydrationClientPatch = false;
let clientSettingsWriteInFlight: Promise<void> | null = null;
let queuedClientSettingsWrite: ClientSettings | null = null;

function emitClientSettingsChange() {
  for (const listener of clientSettingsListeners) {
    listener();
  }
}

function emitClientSettingsHydrationChange() {
  for (const listener of clientSettingsHydrationListeners) {
    listener();
  }
}

function getClientSettingsSnapshot(): ClientSettings {
  return clientSettingsSnapshot;
}

function replaceClientSettingsSnapshot(settings: ClientSettings): void {
  clientSettingsSnapshot = settings;
  emitClientSettingsChange();
}

function setClientSettingsHydrated(nextHydrated: boolean): void {
  if (clientSettingsHydrated === nextHydrated) {
    return;
  }
  clientSettingsHydrated = nextHydrated;
  emitClientSettingsHydrationChange();
}

function subscribeClientSettings(listener: () => void): () => void {
  clientSettingsListeners.add(listener);
  void hydrateClientSettings();
  return () => {
    clientSettingsListeners.delete(listener);
  };
}

function getClientSettingsHydratedSnapshot(): boolean {
  return clientSettingsHydrated;
}

function subscribeClientSettingsHydration(listener: () => void): () => void {
  clientSettingsHydrationListeners.add(listener);
  void hydrateClientSettings();
  return () => {
    clientSettingsHydrationListeners.delete(listener);
  };
}

function enqueueClientSettingsPersist(settings: ClientSettings): void {
  queuedClientSettingsWrite = settings;
  if (clientSettingsWriteInFlight !== null) {
    return;
  }
  const writeGeneration = clientSettingsHydrationGeneration;
  let drain: Promise<void> | null = null;
  drain = (async () => {
    try {
      while (queuedClientSettingsWrite !== null) {
        if (writeGeneration !== clientSettingsHydrationGeneration) {
          break;
        }
        const nextToPersist = queuedClientSettingsWrite;
        queuedClientSettingsWrite = null;
        try {
          await ensureLocalApi().persistence.setClientSettings(nextToPersist);
        } catch (error) {
          console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} persist failed`, {
            operation: "persist",
            ...safeErrorLogAttributes(error),
          });
        }
      }
    } finally {
      if (clientSettingsWriteInFlight === drain) {
        clientSettingsWriteInFlight = null;
      }
      if (
        queuedClientSettingsWrite !== null &&
        writeGeneration === clientSettingsHydrationGeneration
      ) {
        enqueueClientSettingsPersist(queuedClientSettingsWrite);
      }
    }
  })();
  clientSettingsWriteInFlight = drain;
}

async function hydrateClientSettings(): Promise<void> {
  if (clientSettingsHydrated) {
    return;
  }
  if (clientSettingsHydrationPromise) {
    return clientSettingsHydrationPromise;
  }

  const hydrationGeneration = clientSettingsHydrationGeneration;
  const nextHydration = (async () => {
    let persistedSettings: Partial<ClientSettings> | null | undefined = null;
    let hydrationFailed = false;
    try {
      persistedSettings = await ensureLocalApi().persistence.getClientSettings();
    } catch (error) {
      hydrationFailed = true;
      console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} hydrate failed`, {
        operation: "hydrate",
        ...safeErrorLogAttributes(error),
      });
    }
    if (hydrationGeneration !== clientSettingsHydrationGeneration) {
      return;
    }
    if (hydrationFailed) {
      // Never mark hydrated or flush defaults to disk after a transient read
      // failure; keep any early patches buffered and retry hydration on the
      // next patch or mount so saved settings cannot be wiped.
      return;
    }

    const base = persistedSettings
      ? { ...DEFAULT_CLIENT_SETTINGS, ...persistedSettings }
      : DEFAULT_CLIENT_SETTINGS;
    if (hasPendingPreHydrationClientPatch) {
      const pendingPatch = pendingPreHydrationClientPatch;
      pendingPreHydrationClientPatch = {};
      hasPendingPreHydrationClientPatch = false;
      const merged = { ...base, ...pendingPatch };
      replaceClientSettingsSnapshot(merged);
      setClientSettingsHydrated(true);
      enqueueClientSettingsPersist(merged);
      return;
    }

    if (persistedSettings) {
      replaceClientSettingsSnapshot(base);
    }
    setClientSettingsHydrated(true);
  })();

  const hydrationPromise = nextHydration.finally(() => {
    if (clientSettingsHydrationPromise === hydrationPromise) {
      clientSettingsHydrationPromise = null;
    }
  });
  clientSettingsHydrationPromise = hydrationPromise;

  return clientSettingsHydrationPromise;
}

export function applyClientSettingsPatch(patch: ClientSettingsPatch): void {
  if (Object.keys(patch).length === 0) {
    return;
  }
  const optimistic = { ...getClientSettingsSnapshot(), ...patch };
  replaceClientSettingsSnapshot(optimistic);
  if (!clientSettingsHydrated) {
    // Hold persistence until hydration resolves so an early toggle never
    // overwrites persisted settings on disk with DEFAULT_CLIENT_SETTINGS.
    pendingPreHydrationClientPatch = { ...pendingPreHydrationClientPatch, ...patch };
    hasPendingPreHydrationClientPatch = true;
    void hydrateClientSettings();
    return;
  }
  enqueueClientSettingsPersist(optimistic);
}

// ── Key sets for routing patches ─────────────────────────────────────

const SERVER_SETTINGS_KEYS = new Set<string>(Struct.keys(ServerSettingsPatch.fields));

export function splitEnvironmentSettingsPatch(patch: UnifiedSettingsPatch): {
  serverPatch: ServerSettingsPatch;
  clientPatch: ClientSettingsPatch;
} {
  const serverPatch: Record<string, unknown> = {};
  const clientPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (SERVER_SETTINGS_KEYS.has(key)) {
      serverPatch[key] = value;
    } else {
      clientPatch[key] = value;
    }
  }
  return {
    serverPatch: serverPatch as ServerSettingsPatch,
    clientPatch: clientPatch as ClientSettingsPatch,
  };
}

// ── Hooks ────────────────────────────────────────────────────────────

/**
 * Non-hook accessor for the current merged client settings snapshot.
 * Used by non-React code paths (e.g. runtime services) that need the latest
 * settings without subscribing.
 */
export function getClientSettings(): ClientSettings {
  return getClientSettingsSnapshot();
}

export function useClientSettingsHydrated(): boolean {
  return useSyncExternalStore(
    subscribeClientSettingsHydration,
    getClientSettingsHydratedSnapshot,
    () => false,
  );
}

export function mergeEnvironmentSettings(
  serverSettings: ServerSettings,
  clientSettings: ClientSettings,
): UnifiedSettings {
  return { ...serverSettings, ...clientSettings };
}

function useMergedSettingsAtom<T>(
  serverSettingsAtom: Atom.Atom<ServerSettings | null>,
  selector: ((settings: UnifiedSettings) => T) | undefined,
): T {
  const registry = useContext(RegistryContext);
  const cacheRef = useRef<{
    readonly server: ServerSettings;
    readonly client: ClientSettings;
    readonly merged: UnifiedSettings;
    readonly selector: ((settings: UnifiedSettings) => T) | undefined;
    readonly selected: T;
  } | null>(null);

  const subscribe = useCallback(
    (listener: () => void) => {
      const unsubClient = subscribeClientSettings(listener);
      const unsubServer = registry.subscribe(serverSettingsAtom, listener);
      return () => {
        unsubClient();
        unsubServer();
      };
    },
    [registry, serverSettingsAtom],
  );

  const getSnapshot = useCallback((): T => {
    const server = registry.get(serverSettingsAtom) ?? DEFAULT_SERVER_SETTINGS;
    const client = getClientSettingsSnapshot();
    const cached = cacheRef.current;
    const sameInputs =
      cached !== null && Object.is(cached.server, server) && Object.is(cached.client, client);

    if (sameInputs && Object.is(cached.selector, selector)) {
      return cached.selected;
    }

    const merged = sameInputs ? cached.merged : mergeEnvironmentSettings(server, client);
    const nextSelected = selector ? selector(merged) : (merged as T);
    if (cached !== null && Object.is(cached.selected, nextSelected)) {
      cacheRef.current = {
        server,
        client,
        merged,
        selector,
        selected: cached.selected,
      };
      return cached.selected;
    }

    cacheRef.current = {
      server,
      client,
      merged,
      selector,
      selected: nextSelected,
    };
    return nextSelected;
  }, [registry, selector, serverSettingsAtom]);

  const getServerSnapshot = useCallback((): T => {
    const merged = mergeEnvironmentSettings(DEFAULT_SERVER_SETTINGS, DEFAULT_CLIENT_SETTINGS);
    return selector ? selector(merged) : (merged as T);
  }, [selector]);

  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export function useClientSettings<T = ClientSettings>(
  selector?: (settings: ClientSettings) => T,
): T {
  const cacheRef = useRef<{
    readonly source: ClientSettings;
    readonly selector: ((settings: ClientSettings) => T) | undefined;
    readonly selected: T;
  } | null>(null);

  const getSnapshot = useCallback((): T => {
    const source = getClientSettingsSnapshot();
    const cached = cacheRef.current;
    if (
      cached !== null &&
      Object.is(cached.source, source) &&
      Object.is(cached.selector, selector)
    ) {
      return cached.selected;
    }
    const nextSelected = selector ? selector(source) : (source as T);
    if (cached !== null && Object.is(cached.selected, nextSelected)) {
      cacheRef.current = { source, selector, selected: cached.selected };
      return cached.selected;
    }
    cacheRef.current = { source, selector, selected: nextSelected };
    return nextSelected;
  }, [selector]);

  const getServerSnapshot = useCallback((): T => {
    return selector ? selector(DEFAULT_CLIENT_SETTINGS) : (DEFAULT_CLIENT_SETTINGS as T);
  }, [selector]);

  return useSyncExternalStore(subscribeClientSettings, getSnapshot, getServerSnapshot);
}

export function resolveEnvironmentIdentificationMode(input: {
  mode: EnvironmentIdentificationMode;
  settingsHydrated: boolean;
}): EnvironmentIdentificationMode {
  // Avoid briefly rendering the default artwork before a persisted pill/none choice loads.
  return input.settingsHydrated ? input.mode : "none";
}

export function useEnvironmentIdentificationMode(): EnvironmentIdentificationMode {
  const settingsHydrated = useClientSettingsHydrated();
  const mode = useClientSettings((settings) => settings.environmentIdentificationMode);
  return resolveEnvironmentIdentificationMode({ mode, settingsHydrated });
}

/**
 * Resolved sidebar v2 state: an explicit choice in Settings → Beta if the user
 * has made one, otherwise the default for this build stage (on for nightly and
 * dev, off for production). Every consumer must read through this rather than
 * `settings.sidebarV2Enabled`, which is only meaningful alongside
 * `sidebarV2ConfiguredByUser`.
 *
 * Held at v1 until client settings hydrate. The pre-hydration snapshot is just
 * the schema defaults, so resolving against it would mount one sidebar and then
 * swap it out once persisted settings land — remounting the whole tree.
 */
export function useSidebarV2Enabled(): boolean {
  const settingsHydrated = useClientSettingsHydrated();
  const enabled = useClientSettings((settings) => settings.sidebarV2Enabled);
  const configuredByUser = useClientSettings((settings) => settings.sidebarV2ConfiguredByUser);
  return useMemo(
    () =>
      resolveSidebarV2Enabled({
        enabled,
        configuredByUser,
        settingsHydrated,
        stageLabel: APP_STAGE_LABEL,
      }),
    [enabled, configuredByUser, settingsHydrated],
  );
}

export const selectAskFewerQuestions = (settings: UnifiedSettings) =>
  settings.askFewerQuestionsEnabled ?? settings.askFewerQuestions;

// The switch, keyboard submission and option auto-advance can run before the
// settings stream catches up. Each write owns its rollback, even across rapid taps.
const pendingQuestionChoice = Atom.family((_id: EnvironmentId) =>
  Atom.make<{ readonly enabled: boolean; readonly accepted: boolean } | null>(null),
);

export function useAskFewerQuestions(environmentId: EnvironmentId) {
  const saved = useEnvironmentSettings(environmentId, selectAskFewerQuestions);
  const [pending, setPending] = useAtom(pendingQuestionChoice(environmentId));
  const update = useUpdateEnvironmentSettings(environmentId);
  useEffect(() => {
    if (pending?.accepted && pending.enabled === saved) {
      setPending((current) => (current === pending ? null : current));
    }
  }, [pending, saved, setPending]);

  const change = async (enabled: boolean) => {
    const choice = { enabled, accepted: false };
    setPending(choice);
    const accepted = await update({ askFewerQuestionsEnabled: enabled });
    setPending((current) =>
      current !== choice ? current : accepted ? { enabled, accepted } : null,
    );
  };
  return { enabled: pending?.enabled ?? saved, change };
}

/** Resolve at submission time, even if an auto-advance callback captured an older render. */
export function useReadAskFewerQuestions(environmentId: EnvironmentId) {
  const registry = useContext(RegistryContext);
  return useCallback(
    () =>
      registry.get(pendingQuestionChoice(environmentId))?.enabled ??
      registry.get(serverEnvironment.settingsValueAtom(environmentId))?.askFewerQuestionsEnabled ??
      getClientSettings().askFewerQuestions,
    [environmentId, registry],
  );
}

/** Read current settings for one environment, merged with client-local preferences. */
export function useEnvironmentSettings<T = UnifiedSettings>(
  environmentId: EnvironmentId,
  selector?: (settings: UnifiedSettings) => T,
): T {
  return useMergedSettingsAtom(serverEnvironment.settingsValueAtom(environmentId), selector);
}

/** Primary-only settings access for the settings UI and other explicitly global surfaces. */
export function usePrimarySettings<T = UnifiedSettings>(
  selector?: (settings: UnifiedSettings) => T,
): T {
  return useMergedSettingsAtom(primaryServerSettingsAtom, selector);
}

/** Whether primary server settings have hydrated from the server config snapshot. */
export function usePrimaryServerSettingsHydrated(): boolean {
  return useAtomValue(primaryServerConfigAtom) !== null;
}

/** Apply client settings in a combined edit only after the host accepts its part. */
function useUpdateSettingsTarget(environmentId: EnvironmentId | null) {
  const persistServerSettings = useAtomCommand(
    serverEnvironment.updateSettings,
    "server settings update",
  );
  return useCallback(
    async (
      patch: UnifiedSettingsPatch,
      options?: { readonly reportFailure?: boolean },
    ): Promise<boolean> => {
      const { serverPatch, clientPatch } = splitEnvironmentSettingsPatch(patch);
      if (Object.keys(serverPatch).length > 0) {
        const result = environmentId
          ? await persistServerSettings({ environmentId, input: { patch: serverPatch } })
          : null;
        if (result?._tag !== "Success") {
          const failureTitle =
            serverPatch.providerInstanceChanges !== undefined
              ? "Could not save provider instance changes"
              : // Restoring every default sends this too, and may fail over another setting.
                serverPatch.backgroundTurnLimits !== undefined &&
                  Object.keys(serverPatch).length === 1
                ? "Could not save the Shared Backend automatic turn limit"
                : null;
          if (
            failureTitle !== null &&
            options?.reportFailure !== false &&
            !(result && isAtomCommandInterrupted(result))
          ) {
            const error = result ? squashAtomCommandFailure(result) : null;
            toastManager.add({
              type: "error",
              title: failureTitle,
              description:
                error instanceof Error ? error.message : "Check the host connection and try again.",
            });
          }
          return false;
        }
      }
      if (Object.keys(clientPatch).length > 0) {
        applyClientSettingsPatch(clientPatch);
      }
      return true;
    },
    [environmentId, persistServerSettings],
  );
}

export function useUpdateEnvironmentSettings(environmentId: EnvironmentId) {
  return useUpdateSettingsTarget(environmentId);
}

export function useUpdatePrimarySettings() {
  return useUpdateSettingsTarget(usePrimaryEnvironment()?.environmentId ?? null);
}

export function useUpdateClientSettings() {
  return useCallback((patch: ClientSettingsPatch) => {
    applyClientSettingsPatch(patch);
  }, []);
}

export function __resetClientSettingsPersistenceForTests(): void {
  clientSettingsHydrationGeneration += 1;
  clientSettingsSnapshot = DEFAULT_CLIENT_SETTINGS;
  clientSettingsHydrated = false;
  clientSettingsHydrationPromise = null;
  pendingPreHydrationClientPatch = {};
  hasPendingPreHydrationClientPatch = false;
  clientSettingsWriteInFlight = null;
  queuedClientSettingsWrite = null;
  clientSettingsListeners.clear();
  clientSettingsHydrationListeners.clear();
}

export async function __flushClientSettingsPersistenceForTests(): Promise<void> {
  if (clientSettingsHydrationPromise) {
    await clientSettingsHydrationPromise;
  }
  for (;;) {
    const pending = clientSettingsWriteInFlight;
    if (pending === null) {
      break;
    }
    await pending;
  }
}
