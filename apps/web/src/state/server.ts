import {
  DEFAULT_SERVER_SETTINGS,
  type CodexResetFeedStatus,
  type CodexResetTweetAlert,
  type EditorId,
  type EnvironmentId,
  type ProviderNewModelsAlert,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerLifecycleWelcomePayload,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import { createEnvironmentServerConfigsAtom } from "@t3tools/client-runtime/state/shell";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentSession } from "./session";

export const serverEnvironment = createServerEnvironmentAtoms(connectionAtomRuntime, {
  initialConfigValueAtom: environmentSession.initialConfigValueAtom,
});
export const environmentServerConfigsAtom = createEnvironmentServerConfigsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export interface SidebarEnvironmentServerMeta {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly environment: {
    readonly capabilities: ServerConfig["environment"]["capabilities"];
  };
}

function capabilitiesEqual(
  left: ServerConfig["environment"]["capabilities"],
  right: ServerConfig["environment"]["capabilities"],
): boolean {
  return (
    left === right ||
    (left.threadSettlement === right.threadSettlement &&
      left.threadSnooze === right.threadSnooze &&
      left.threadSideChats === right.threadSideChats)
  );
}

function sidebarMetaMapsEqual(
  left: ReadonlyMap<EnvironmentId, SidebarEnvironmentServerMeta>,
  right: ReadonlyMap<EnvironmentId, SidebarEnvironmentServerMeta>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [environmentId, entry] of left.entries()) {
    const other = right.get(environmentId);
    if (
      !other ||
      other.providers !== entry.providers ||
      !capabilitiesEqual(other.environment.capabilities, entry.environment.capabilities)
    ) {
      return false;
    }
  }
  return true;
}

let previousSidebarServerMeta: ReadonlyMap<EnvironmentId, SidebarEnvironmentServerMeta> = new Map();

export const environmentSidebarServerMetaAtom = Atom.make((get) => {
  const configs = get(environmentServerConfigsAtom);
  const next = new Map<EnvironmentId, SidebarEnvironmentServerMeta>();
  for (const [environmentId, config] of configs.entries()) {
    const prev = previousSidebarServerMeta.get(environmentId);
    if (
      prev &&
      prev.providers === config.providers &&
      capabilitiesEqual(prev.environment.capabilities, config.environment.capabilities)
    ) {
      next.set(environmentId, prev);
    } else {
      next.set(environmentId, {
        providers: config.providers,
        environment: { capabilities: config.environment.capabilities },
      });
    }
  }
  if (sidebarMetaMapsEqual(previousSidebarServerMeta, next)) {
    return previousSidebarServerMeta;
  }
  previousSidebarServerMeta = next;
  return previousSidebarServerMeta;
}).pipe(Atom.withLabel("web-environment-sidebar-server-meta"));

interface PrimaryServerState {
  readonly config: ServerConfig | null;
  readonly latestEvent: ServerConfigStreamEvent | null;
  readonly providerNewModelAlerts: ReadonlyArray<ProviderNewModelsAlert>;
  readonly codexResetTweetAlerts: ReadonlyArray<CodexResetTweetAlert>;
  readonly welcome: ServerLifecycleWelcomePayload | null;
}

const EMPTY_AVAILABLE_EDITORS: ReadonlyArray<EditorId> = [];
const EMPTY_SERVER_PROVIDERS: ReadonlyArray<ServerProvider> = [];
const EMPTY_PROVIDER_NEW_MODEL_ALERTS: ReadonlyArray<ProviderNewModelsAlert> = [];
const EMPTY_CODEX_RESET_TWEET_ALERTS: ReadonlyArray<CodexResetTweetAlert> = [];
const EMPTY_PRIMARY_SERVER_STATE: PrimaryServerState = {
  config: null,
  latestEvent: null,
  providerNewModelAlerts: EMPTY_PROVIDER_NEW_MODEL_ALERTS,
  codexResetTweetAlerts: EMPTY_CODEX_RESET_TWEET_ALERTS,
  welcome: null,
};

export const primaryServerStateAtom = Atom.make((get): PrimaryServerState => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null) {
    return EMPTY_PRIMARY_SERVER_STATE;
  }

  const target = { environmentId, input: {} };
  const configProjection = Option.getOrNull(
    AsyncResult.value(get(serverEnvironment.configProjection(target))),
  );
  const welcome = Option.getOrNull(AsyncResult.value(get(serverEnvironment.welcome(target))));

  return {
    config: get(serverEnvironment.configValueAtom(environmentId)),
    latestEvent: configProjection?.latestEvent ?? null,
    providerNewModelAlerts:
      configProjection?.providerNewModelAlerts ?? EMPTY_PROVIDER_NEW_MODEL_ALERTS,
    codexResetTweetAlerts:
      configProjection?.codexResetTweetAlerts ?? EMPTY_CODEX_RESET_TWEET_ALERTS,
    welcome,
  };
}).pipe(Atom.withLabel("web-primary-server-state"));

export const primaryServerConfigAtom = Atom.make(
  (get): ServerConfig | null => get(primaryServerStateAtom).config,
).pipe(Atom.withLabel("web-primary-server-config"));

export const primaryServerConfigEventAtom = Atom.make(
  (get): ServerConfigStreamEvent | null => get(primaryServerStateAtom).latestEvent,
).pipe(Atom.withLabel("web-primary-server-config-event"));

export const primaryProviderNewModelAlertsAtom = Atom.make(
  (get): ReadonlyArray<ProviderNewModelsAlert> =>
    get(primaryServerStateAtom).providerNewModelAlerts,
).pipe(Atom.withLabel("web-primary-provider-new-model-alerts"));

export const primaryCodexResetTweetAlertsAtom = Atom.make(
  (get): ReadonlyArray<CodexResetTweetAlert> => get(primaryServerStateAtom).codexResetTweetAlerts,
).pipe(Atom.withLabel("web-primary-codex-reset-tweet-alerts"));

export const primaryCodexResetFeedStatusAtom = Atom.make(
  (get): CodexResetFeedStatus | null => get(primaryServerConfigAtom)?.codexResetFeedStatus ?? null,
).pipe(Atom.withLabel("web-primary-codex-reset-feed-status"));

export const primaryServerWelcomeAtom = Atom.make(
  (get): ServerLifecycleWelcomePayload | null => get(primaryServerStateAtom).welcome,
).pipe(Atom.withLabel("web-primary-server-welcome"));

export const primaryServerSettingsAtom = Atom.make(
  (get): ServerSettings => get(primaryServerConfigAtom)?.settings ?? DEFAULT_SERVER_SETTINGS,
).pipe(Atom.withLabel("web-primary-server-settings"));

export const primaryServerProvidersAtom = Atom.make(
  (get): ReadonlyArray<ServerProvider> =>
    get(primaryServerConfigAtom)?.providers ?? EMPTY_SERVER_PROVIDERS,
).pipe(Atom.withLabel("web-primary-server-providers"));

export const primaryServerKeybindingsAtom = Atom.make(
  (get): ServerConfig["keybindings"] =>
    get(primaryServerConfigAtom)?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
).pipe(Atom.withLabel("web-primary-server-keybindings"));

export const primaryServerAvailableEditorsAtom = Atom.make(
  (get): ReadonlyArray<EditorId> =>
    get(primaryServerConfigAtom)?.availableEditors ?? EMPTY_AVAILABLE_EDITORS,
).pipe(Atom.withLabel("web-primary-server-available-editors"));

export const primaryServerKeybindingsConfigPathAtom = Atom.make(
  (get): string | null => get(primaryServerConfigAtom)?.keybindingsConfigPath ?? null,
).pipe(Atom.withLabel("web-primary-server-keybindings-config-path"));

export const primaryServerObservabilityAtom = Atom.make(
  (get): ServerConfig["observability"] | null =>
    get(primaryServerConfigAtom)?.observability ?? null,
).pipe(Atom.withLabel("web-primary-server-observability"));
