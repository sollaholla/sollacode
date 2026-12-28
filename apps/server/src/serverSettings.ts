/**
 * ServerSettings - Server-authoritative settings service.
 *
 * Owns persistence, validation, and change notification of settings that affect
 * server-side behavior (binary paths, streaming mode, env mode, custom models,
 * Utility AI model selection).
 *
 * Follows the same pattern as `keybindings.ts`: JSON file + Cache + PubSub +
 * Semaphore + FileSystem.watch for concurrency and external edit detection.
 *
 * @module ServerSettings
 */
import * as NodeCrypto from "node:crypto";
import {
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
  XAI_API_KEY_ENV,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { writeFileStringAtomically } from "./atomicWrite.ts";
import * as ServerConfig from "./config.ts";
import { type DeepPartial, deepMerge } from "@t3tools/shared/Struct";
import { fromJsonStringPretty, fromLenientJson } from "@t3tools/shared/schemaJson";
import {
  applyServerSettingsPatch,
  isModelSelectionProviderEnabled,
} from "@t3tools/shared/serverSettings";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import {
  makeProviderApiKeyAccounts,
  type ResolvedProviderApiKey,
} from "./provider/providerApiKeyAccounts.ts";
import {
  LEGACY_ORCHESTRATOR_API_KEY_SECRET_NAME,
  ORCHESTRATOR_OPENAI_API_KEY_SECRET_NAME,
  ORCHESTRATOR_XAI_API_KEY_SECRET_NAME,
  orchestratorApiKeySecretName,
} from "./orchestrator/OrchestratorSecretNames.ts";

export {
  resolveSourceControlWriterModelSelection,
  resolveUtilityAiModelSelection,
} from "@t3tools/shared/serverSettings";

const encodeServerSettings = Schema.encodeEffect(ServerSettings);
const encodeServerSettingsJson = Schema.encodeUnknownEffect(fromJsonStringPretty(ServerSettings));
const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const normalizeServerSettings = (
  settings: ServerSettings,
): Effect.Effect<ServerSettings, ServerSettingsError> =>
  encodeServerSettings(settings).pipe(
    Effect.flatMap(decodeServerSettings),
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath: "<memory>",
          operation: "normalize",
          cause,
        }),
    ),
  );

/**
 * Rejects a patch that leaves fewer turns in total than for one provider. Only
 * patches that touch the limits are checked, so a pair edited by hand into the
 * settings file never blocks saving something else.
 */
const checkBackgroundTurnLimits = (
  next: ServerSettings,
  patch: ServerSettingsPatch,
  settingsPath: string,
): Effect.Effect<void, ServerSettingsError> => {
  const { perProvider, global } = next.backgroundTurnLimits;
  if (patch.backgroundTurnLimits === undefined || global >= perProvider) return Effect.void;
  const detail = `The total limit for automatic turns (${global}) must be at least the limit per provider (${perProvider}).`;
  return Effect.fail(
    new ServerSettingsError({ settingsPath, operation: "normalize", detail, cause: detail }),
  );
};

function providerEnvironmentSecretName(input: {
  readonly instanceId: string;
  readonly name: string;
}): string {
  return `provider-env-${Buffer.from(input.instanceId, "utf8").toString("base64url")}-${Buffer.from(input.name, "utf8").toString("base64url")}`;
}

function redactProviderEnvironmentVariable(
  variable: ProviderInstanceEnvironmentVariable,
): ProviderInstanceEnvironmentVariable {
  if (!variable.sensitive) {
    const { valueRedacted: _omit, ...rest } = variable;
    return rest;
  }
  return {
    ...variable,
    value: "",
    ...(variable.value.length > 0 || variable.valueRedacted ? { valueRedacted: true } : {}),
  };
}

function redactProviderInstanceConfig(config: unknown): unknown {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return config;
  }
  const record = config as Record<string, unknown>;
  const hasPassword =
    (typeof record.serverPassword === "string" && record.serverPassword.length > 0) ||
    record.serverPasswordRedacted === true;
  if (!hasPassword) {
    return config;
  }
  return {
    ...record,
    serverPassword: "",
    serverPasswordRedacted: true,
  };
}

function restoreRedactedProviderInstancePasswords(
  current: ServerSettings,
  next: ServerSettings,
): ServerSettings {
  let changed = false;
  const providerInstances: Record<string, ProviderInstanceConfig> = {
    ...next.providerInstances,
  };
  for (const [instanceId, instance] of Object.entries(next.providerInstances)) {
    const config = instance.config;
    if (config === null || typeof config !== "object" || Array.isArray(config)) {
      continue;
    }
    const record = config as Record<string, unknown>;
    if (!Object.hasOwn(record, "serverPasswordRedacted")) {
      continue;
    }
    changed = true;
    const { serverPasswordRedacted, ...restConfig } = record;
    const incomingPassword =
      typeof restConfig.serverPassword === "string" ? restConfig.serverPassword.trim() : "";
    if (serverPasswordRedacted === true && incomingPassword.length === 0) {
      const previousConfig = Object.hasOwn(current.providerInstances, instanceId)
        ? current.providerInstances[ProviderInstanceId.make(instanceId)]?.config
        : undefined;
      const previousPassword =
        previousConfig !== null &&
        typeof previousConfig === "object" &&
        !Array.isArray(previousConfig) &&
        typeof (previousConfig as Record<string, unknown>).serverPassword === "string"
          ? ((previousConfig as Record<string, unknown>).serverPassword as string)
          : instanceId === "opencode" &&
              typeof current.providers.opencode.serverPassword === "string"
            ? current.providers.opencode.serverPassword
            : "";
      if (previousPassword.length > 0) {
        restConfig.serverPassword = previousPassword;
      } else {
        delete restConfig.serverPassword;
      }
    }
    providerInstances[instanceId] = {
      ...instance,
      config: restConfig,
    } satisfies ProviderInstanceConfig;
  }
  return changed
    ? {
        ...next,
        providerInstances: providerInstances as ServerSettings["providerInstances"],
      }
    : next;
}

/** `showHostPaths`: whether the client may see folders only its owner may choose. */
export function redactServerSettingsForClient(
  settings: ServerSettings,
  options: { readonly showHostPaths: boolean },
): ServerSettings {
  const providerInstances = Object.fromEntries(
    Object.entries(settings.providerInstances).map(([instanceId, instance]) => {
      const redactedConfig =
        instance.config !== undefined ? redactProviderInstanceConfig(instance.config) : undefined;
      return [
        instanceId,
        {
          ...instance,
          ...(instance.environment
            ? { environment: instance.environment.map(redactProviderEnvironmentVariable) }
            : {}),
          ...(instance.config !== undefined ? { config: redactedConfig } : {}),
        },
      ];
    }),
  );
  const redactedOpencode =
    settings.providers.opencode.serverPassword.length > 0
      ? { ...settings.providers.opencode, serverPassword: "" }
      : settings.providers.opencode;
  return {
    ...settings,
    ...(options.showHostPaths ? {} : { backupWorktreesDir: "", globalStandingRules: "" }),
    providers: {
      ...settings.providers,
      opencode: redactedOpencode,
    },
    providerInstances,
  };
}

function allocateClaudeAccount(settings: ServerSettings) {
  const accountNames = new Set(
    Object.values(settings.providerInstances)
      .filter((instance) => instance.driver === "claudeAgent")
      .map((instance) => instance.displayName?.trim().toLowerCase()),
  );
  let number = 2;
  while (accountNames.has(`claude ${number}`)) number++;
  let instanceId: ProviderInstanceId;
  do {
    instanceId = ProviderInstanceId.make(`claude_account_${NodeCrypto.randomUUID()}`);
  } while (Object.hasOwn(settings.providerInstances, instanceId));
  return {
    instanceId,
    instance: {
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: `Claude ${number}`,
      config: { shadowHomePath: `~/.claude-accounts/${instanceId}` },
    } satisfies ProviderInstanceConfig,
  };
}

export class ServerSettingsService extends Context.Service<
  ServerSettingsService,
  {
    /** Start the settings runtime and attach file watching. */
    readonly start: Effect.Effect<void, ServerSettingsError>;

    /** Await settings runtime readiness. */
    readonly ready: Effect.Effect<void, ServerSettingsError>;

    /** Read the current settings. */
    readonly getSettings: Effect.Effect<ServerSettings, ServerSettingsError>;
    /** Server-only resolution; credentials never enter public settings snapshots. */
    readonly getProviderApiKey: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ResolvedProviderApiKey | null, ServerSettingsError>;

    /** Patch settings and persist. Returns the new full settings object. */
    readonly updateSettings: (
      patch: ServerSettingsPatch,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly createClaudeAccount: Effect.Effect<
      { readonly instanceId: ProviderInstanceId },
      ServerSettingsError
    >;

    /** Stream of settings change events. */
    readonly streamChanges: Stream.Stream<ServerSettings>;

    /**
     * Acquire a settings change subscription synchronously in the current
     * fiber. Use this before reading a snapshot when changes between the
     * snapshot and a lazily started stream must not be lost.
     */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
  }
>()("t3/serverSettings/ServerSettingsService") {
  /** @deprecated Import and use `layerTest` from this module. */
  static readonly layerTest = (overrides: DeepPartial<ServerSettings> = {}) => layerTest(overrides);
}

const makeTest = (overrides: DeepPartial<ServerSettings> = {}) =>
  Effect.gen(function* () {
    const { automaticGitFetchInterval, providerHealthRefreshInterval, ...overridesForMerge } =
      overrides;
    const merged = deepMerge(DEFAULT_SERVER_SETTINGS, overridesForMerge);
    const initialSettings = yield* normalizeServerSettings({
      ...merged,
      ...(automaticGitFetchInterval !== undefined
        ? { automaticGitFetchInterval: automaticGitFetchInterval as Duration.Duration }
        : {}),
      ...(providerHealthRefreshInterval !== undefined
        ? { providerHealthRefreshInterval: providerHealthRefreshInterval as Duration.Duration }
        : {}),
    });
    const currentSettingsRef = yield* Ref.make<ServerSettings>(initialSettings);
    const changes = yield* PubSub.unbounded<ServerSettings>();

    return {
      start: Effect.void,
      ready: Effect.void,
      getSettings: Ref.get(currentSettingsRef).pipe(Effect.map(resolveTextGenerationProvider)),
      getProviderApiKey: () => Effect.succeed(null),
      updateSettings: (patch) =>
        Ref.get(currentSettingsRef).pipe(
          Effect.map((currentSettings) =>
            restoreRedactedProviderInstancePasswords(
              currentSettings,
              applyServerSettingsPatch(currentSettings, patch),
            ),
          ),
          Effect.tap((next) => checkBackgroundTurnLimits(next, patch, "<memory>")),
          Effect.flatMap(normalizeServerSettings),
          Effect.tap((nextSettings) => Ref.set(currentSettingsRef, nextSettings)),
          Effect.tap((nextSettings) => PubSub.publish(changes, nextSettings)),
          Effect.map(resolveTextGenerationProvider),
        ),
      createClaudeAccount: Effect.gen(function* () {
        const current = yield* Ref.get(currentSettingsRef);
        const { instanceId, instance } = allocateClaudeAccount(current);
        const nextSettings = yield* normalizeServerSettings(
          applyServerSettingsPatch(current, {
            providerInstanceChanges: { [instanceId]: instance },
          }),
        );
        yield* Ref.set(currentSettingsRef, nextSettings);
        return { instanceId };
      }),
      streamChanges: Stream.fromPubSub(changes),
      subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    } satisfies ServerSettingsService["Service"];
  });

export const layerTest = (overrides: DeepPartial<ServerSettings> = {}) =>
  Layer.effect(ServerSettingsService, makeTest(overrides));

const ServerSettingsJson = fromLenientJson(ServerSettings);
const decodeServerSettingsJsonExit = Schema.decodeUnknownExit(ServerSettingsJson);

function resolveTextGenerationProvider(settings: ServerSettings): ServerSettings {
  return isModelSelectionProviderEnabled(settings, settings.textGenerationModelSelection)
    ? settings
    : fallbackTextGenerationProvider(settings);
}

function fallbackTextGenerationProvider(settings: ServerSettings): ServerSettings {
  const fallbackEntry = Object.entries(settings.providers).find(([, provider]) => provider.enabled);
  const fallback = fallbackEntry ? ProviderDriverKind.make(fallbackEntry[0]) : undefined;
  if (!fallback) {
    return settings;
  }

  return {
    ...settings,
    textGenerationModelSelection: {
      instanceId: ProviderInstanceId.make(fallback),
      model:
        DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[fallback] ??
        DEFAULT_MODEL_BY_PROVIDER[fallback] ??
        DEFAULT_TEXT_GENERATION_MODEL,
    } satisfies ModelSelection,
  };
}

// Values under these keys are compared as a whole — never stripped field-by-field.
const ATOMIC_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "backgroundActivity",
  "automaticGitFetchInterval",
  "providerHealthRefreshInterval",
  "sourceControlWriterModelSelection",
  "textGenerationModelSelection",
]);

function stripDefaultServerSettings(current: unknown, defaults: unknown): unknown | undefined {
  if (Array.isArray(current) || Array.isArray(defaults)) {
    return Equal.equals(current, defaults) ? undefined : current;
  }

  if (
    current !== null &&
    defaults !== null &&
    typeof current === "object" &&
    typeof defaults === "object"
  ) {
    const currentRecord = current as Record<string, unknown>;
    const defaultsRecord = defaults as Record<string, unknown>;
    const next: Record<string, unknown> = {};

    for (const key of Object.keys(currentRecord)) {
      if (ATOMIC_SETTINGS_KEYS.has(key)) {
        if (!Equal.equals(currentRecord[key], defaultsRecord[key])) {
          next[key] = currentRecord[key];
        }
      } else {
        const stripped = stripDefaultServerSettings(currentRecord[key], defaultsRecord[key]);
        if (stripped !== undefined) {
          next[key] = stripped;
        }
      }
    }

    return Object.keys(next).length > 0 ? next : undefined;
  }

  return Object.is(current, defaults) ? undefined : current;
}

const make = Effect.gen(function* () {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const providerApiKeys = yield* makeProviderApiKeyAccounts(settingsPath);
  const writeSemaphore = yield* Semaphore.make(1);
  const cacheKey = "settings" as const;
  const changesPubSub = yield* PubSub.unbounded<ServerSettings>();
  const startedRef = yield* Ref.make(false);
  const startedDeferred = yield* Deferred.make<void, ServerSettingsError>();
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));

  const emitChange = (settings: ServerSettings) =>
    PubSub.publish(changesPubSub, settings).pipe(Effect.asVoid);

  const readConfigExists = fs.exists(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "check-exists",
          cause,
        }),
    ),
  );

  const readRawConfig = fs.readFileString(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "read-file",
          cause,
        }),
    ),
  );

  const loadSettingsFromDisk = Effect.gen(function* () {
    if (!(yield* readConfigExists)) {
      return DEFAULT_SERVER_SETTINGS;
    }

    const raw = yield* readRawConfig;
    const decoded = decodeServerSettingsJsonExit(raw);
    if (decoded._tag === "Failure") {
      yield* Effect.logWarning("failed to parse settings.json, using defaults", {
        path: settingsPath,
        issues: Cause.pretty(decoded.cause),
        cause: decoded.cause,
      });
      return DEFAULT_SERVER_SETTINGS;
    }
    return decoded.value;
  });

  const settingsCache = yield* Cache.make<typeof cacheKey, ServerSettings, ServerSettingsError>({
    capacity: 1,
    lookup: () => loadSettingsFromDisk,
  });

  const getSettingsFromCache = Cache.get(settingsCache, cacheKey);

  const materializeProviderEnvironmentSecrets = (
    settings: ServerSettings,
  ): Effect.Effect<ServerSettings, ServerSettingsError> =>
    Effect.gen(function* () {
      const providerInstances: Record<string, ProviderInstanceConfig> = {
        ...settings.providerInstances,
      };
      for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
        if (!instance.environment) continue;
        const environment: ProviderInstanceEnvironmentVariable[] = [];
        for (const variable of instance.environment) {
          if (!variable.sensitive || !variable.valueRedacted) {
            environment.push(variable);
            continue;
          }
          const secret = yield* secretStore
            .get(providerEnvironmentSecretName({ instanceId, name: variable.name }))
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ServerSettingsError({
                    settingsPath,
                    operation: "read-secret",
                    providerInstanceId: instanceId,
                    environmentVariable: variable.name,
                    cause,
                  }),
              ),
            );
          environment.push({
            ...variable,
            value: Option.isSome(secret) ? textDecoder.decode(secret.value) : "",
          });
        }
        providerInstances[instanceId] = {
          ...instance,
          environment,
        } satisfies ProviderInstanceConfig;
      }
      return {
        ...settings,
        providerInstances: providerInstances as ServerSettings["providerInstances"],
      };
    });

  /** A failed read counts as absent for this answer, but is not remembered. */
  const readSecretPresence = (name: string) =>
    secretStore.get(name).pipe(
      Effect.map((secret) => ({ present: Option.isSome(secret), known: true })),
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to read orchestrator key presence", { name, cause }).pipe(
          Effect.as({ present: false, known: false }),
        ),
      ),
    );

  interface OrchestratorKeyPresence {
    readonly openAiStored: boolean;
    readonly xaiStored: boolean;
    readonly legacyStored: boolean;
  }
  /**
   * The orchestrator keys are only written through this service, so their
   * presence is read from disk once and forgotten on every write here. Every
   * settings read overlays it, and running turns read settings each second.
   */
  const keyPresenceRef = yield* Ref.make({
    generation: 0,
    remembered: Option.none<OrchestratorKeyPresence>(),
  });
  // A write bumps the generation, so a read that raced it never files its
  // older answer.
  const forgetKeyPresence = Ref.update(keyPresenceRef, ({ generation }) => ({
    generation: generation + 1,
    remembered: Option.none<OrchestratorKeyPresence>(),
  }));
  const readKeyPresence = Effect.gen(function* () {
    const { generation, remembered } = yield* Ref.get(keyPresenceRef);
    if (Option.isSome(remembered)) return remembered.value;
    const [openAi, xai, legacy] = yield* Effect.all([
      readSecretPresence(ORCHESTRATOR_OPENAI_API_KEY_SECRET_NAME),
      readSecretPresence(ORCHESTRATOR_XAI_API_KEY_SECRET_NAME),
      readSecretPresence(LEGACY_ORCHESTRATOR_API_KEY_SECRET_NAME),
    ]);
    const presence: OrchestratorKeyPresence = {
      openAiStored: openAi.present,
      xaiStored: xai.present,
      legacyStored: legacy.present,
    };
    if (openAi.known && xai.known && legacy.known) {
      yield* Ref.update(keyPresenceRef, (current) =>
        current.generation === generation
          ? { generation, remembered: Option.some(presence) }
          : current,
      );
    }
    return presence;
  });

  /**
   * Reports each backend independently. Grok can also start from `XAI_API_KEY`
   * when no stored xAI key exists; that fallback never makes OpenAI look
   * configured. The legacy slot is attributed only to the provider selected by
   * the settings file that created it.
   */
  const overlayOrchestratorKeyPresence = Effect.fn("ServerSettings.overlayOrchestratorKeyPresence")(
    function* (settings: ServerSettings) {
      const { openAiStored, xaiStored, legacyStored } = yield* readKeyPresence;
      const env = yield* HostProcessEnvironment;
      const fromEnv = env[XAI_API_KEY_ENV]?.trim();
      const xaiFromEnv = fromEnv !== undefined && fromEnv.length > 0;
      const openAiApiKeyConfigured =
        openAiStored || (legacyStored && settings.orchestrator.provider === "openai");
      const xaiApiKeyConfigured =
        xaiStored || xaiFromEnv || (legacyStored && settings.orchestrator.provider === "xai");
      const apiKeyConfigured =
        settings.orchestrator.provider === "xai" ? xaiApiKeyConfigured : openAiApiKeyConfigured;
      return {
        ...settings,
        orchestrator: {
          ...settings.orchestrator,
          apiKeyConfigured,
          openAiApiKeyConfigured,
          xaiApiKeyConfigured,
        },
      };
    },
  );

  const mapOrchestratorSecretError =
    (operation: "read-secret" | "write-secret" | "remove-secret") => (cause: unknown) =>
      new ServerSettingsError({ settingsPath, operation, cause });

  /**
   * One-time compatibility bridge for the pre-split secret. Copy first and
   * remove second, so an interrupted migration never loses the credential.
   */
  const migrateLegacyOrchestratorApiKey = Effect.fn(
    "ServerSettings.migrateLegacyOrchestratorApiKey",
  )(function* (settings: ServerSettings) {
    const legacy = yield* secretStore
      .get(LEGACY_ORCHESTRATOR_API_KEY_SECRET_NAME)
      .pipe(Effect.mapError(mapOrchestratorSecretError("read-secret")));
    if (Option.isNone(legacy)) return;

    const targetName = orchestratorApiKeySecretName(settings.orchestrator.provider);
    yield* Effect.gen(function* () {
      const target = yield* secretStore
        .get(targetName)
        .pipe(Effect.mapError(mapOrchestratorSecretError("read-secret")));
      if (Option.isNone(target)) {
        yield* secretStore
          .set(targetName, legacy.value)
          .pipe(Effect.mapError(mapOrchestratorSecretError("write-secret")));
      }
      yield* secretStore
        .remove(LEGACY_ORCHESTRATOR_API_KEY_SECRET_NAME)
        .pipe(Effect.mapError(mapOrchestratorSecretError("remove-secret")));
    }).pipe(Effect.ensuring(forgetKeyPresence));
  });

  const materializeChanges = (changes: Stream.Stream<ServerSettings>) =>
    changes.pipe(
      Stream.mapEffect((settings) =>
        materializeProviderEnvironmentSecrets(settings).pipe(
          Effect.catch((error: ServerSettingsError) =>
            Effect.logWarning("failed to materialize provider environment secrets", {
              operation: error.operation,
              providerInstanceId: error.providerInstanceId,
              environmentVariable: error.environmentVariable,
              cause: error.cause,
            }).pipe(Effect.as(settings)),
          ),
        ),
      ),
      Stream.map(resolveTextGenerationProvider),
      Stream.mapEffect(overlayOrchestratorKeyPresence),
    );

  /**
   * Moves each write-only API key into its own secret. The legacy patch field
   * targets the selected provider so older clients remain compatible.
   */
  const persistOrchestratorApiKeys = Effect.fn("ServerSettings.persistOrchestratorApiKeys")(
    function* (
      current: ServerSettings,
      next: ServerSettings,
      patch: ServerSettingsPatch,
    ): Effect.fn.Return<ServerSettings, ServerSettingsError> {
      yield* migrateLegacyOrchestratorApiKey(current);

      const legacyApiKey = patch.orchestrator?.apiKey;
      const openAiApiKey = patch.orchestrator?.openAiApiKey;
      const xaiApiKey = patch.orchestrator?.xaiApiKey;
      const writes = [
        ...(legacyApiKey === undefined
          ? []
          : [
              {
                name: orchestratorApiKeySecretName(next.orchestrator.provider),
                value: legacyApiKey,
              },
            ]),
        ...(openAiApiKey === undefined
          ? []
          : [{ name: ORCHESTRATOR_OPENAI_API_KEY_SECRET_NAME, value: openAiApiKey }]),
        ...(xaiApiKey === undefined
          ? []
          : [{ name: ORCHESTRATOR_XAI_API_KEY_SECRET_NAME, value: xaiApiKey }]),
      ];

      if (writes.length > 0) {
        yield* Effect.forEach(
          writes,
          (write) =>
            write.value.length === 0
              ? secretStore
                  .remove(write.name)
                  .pipe(Effect.mapError(mapOrchestratorSecretError("remove-secret")))
              : secretStore
                  .set(write.name, textEncoder.encode(write.value))
                  .pipe(Effect.mapError(mapOrchestratorSecretError("write-secret"))),
          { discard: true },
        ).pipe(Effect.ensuring(forgetKeyPresence));
      }

      return yield* overlayOrchestratorKeyPresence(next);
    },
  );

  const persistProviderEnvironmentSecrets = (
    current: ServerSettings,
    next: ServerSettings,
  ): Effect.Effect<ServerSettings, ServerSettingsError> =>
    Effect.gen(function* () {
      const providerInstances: Record<string, ProviderInstanceConfig> = {
        ...next.providerInstances,
      };

      const nextSecretKeys = new Set<string>();
      for (const [instanceId, instance] of Object.entries(next.providerInstances)) {
        if (!instance.environment) continue;
        const environment: ProviderInstanceEnvironmentVariable[] = [];
        for (const variable of instance.environment) {
          const secretName = providerEnvironmentSecretName({ instanceId, name: variable.name });
          if (!variable.sensitive) {
            yield* secretStore.remove(secretName).pipe(
              Effect.mapError(
                (cause) =>
                  new ServerSettingsError({
                    settingsPath,
                    operation: "remove-secret",
                    providerInstanceId: instanceId,
                    environmentVariable: variable.name,
                    cause,
                  }),
              ),
            );
            environment.push(redactProviderEnvironmentVariable(variable));
            continue;
          }

          nextSecretKeys.add(secretName);
          // Match the provider environment's last-value-wins behavior for duplicate names.
          const previous =
            variable.valueRedacted && Object.hasOwn(current.providerInstances, instanceId)
              ? current.providerInstances[
                  ProviderInstanceId.make(instanceId)
                ]?.environment?.findLast((entry) => entry.name === variable.name)
              : undefined;
          const inlineValue =
            previous?.sensitive && !previous.valueRedacted && previous.value.length > 0
              ? previous.value
              : undefined;
          const value = inlineValue ?? variable.value;
          if (!variable.valueRedacted || inlineValue !== undefined) {
            if (value.length > 0) {
              yield* secretStore.set(secretName, textEncoder.encode(value)).pipe(
                Effect.mapError(
                  (cause) =>
                    new ServerSettingsError({
                      settingsPath,
                      operation: "write-secret",
                      providerInstanceId: instanceId,
                      environmentVariable: variable.name,
                      cause,
                    }),
                ),
              );
              environment.push({ ...variable, value: "", valueRedacted: true });
            } else {
              yield* secretStore.remove(secretName).pipe(
                Effect.mapError(
                  (cause) =>
                    new ServerSettingsError({
                      settingsPath,
                      operation: "remove-secret",
                      providerInstanceId: instanceId,
                      environmentVariable: variable.name,
                      cause,
                    }),
                ),
              );
              const { valueRedacted: _omit, ...rest } = variable;
              environment.push(rest);
            }
            continue;
          }

          environment.push(redactProviderEnvironmentVariable(variable));
        }
        providerInstances[instanceId] = {
          ...instance,
          environment,
        } satisfies ProviderInstanceConfig;
      }

      for (const [instanceId, instance] of Object.entries(current.providerInstances)) {
        for (const variable of instance.environment ?? []) {
          if (!variable.sensitive) continue;
          const secretName = providerEnvironmentSecretName({ instanceId, name: variable.name });
          if (nextSecretKeys.has(secretName)) continue;
          yield* secretStore.remove(secretName).pipe(
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: "remove-stale-secret",
                  providerInstanceId: instanceId,
                  environmentVariable: variable.name,
                  cause,
                }),
            ),
          );
        }
      }

      return {
        ...next,
        providerInstances: providerInstances as ServerSettings["providerInstances"],
      };
    });

  const writeSettingsAtomically = Effect.fnUntraced(
    function* (settings: ServerSettings) {
      const sparseSettingsJson = yield* encodeServerSettingsJson(
        stripDefaultServerSettings(settings, DEFAULT_SERVER_SETTINGS) ?? {},
      );

      return yield* writeFileStringAtomically({
        filePath: settingsPath,
        contents: `${sparseSettingsJson}\n`,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
    },
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "write-file",
          cause,
        }),
    ),
  );

  const revalidateAndEmit = writeSemaphore.withPermits(1)(
    Effect.gen(function* () {
      yield* Cache.invalidate(settingsCache, cacheKey);
      const settings = yield* getSettingsFromCache;
      yield* emitChange(settings);
    }),
  );

  const startWatcher = Effect.gen(function* () {
    const settingsDir = pathService.dirname(settingsPath);
    const settingsFile = pathService.basename(settingsPath);
    const settingsPathResolved = pathService.resolve(settingsPath);

    yield* fs.makeDirectory(settingsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "prepare-directory",
            cause,
          }),
      ),
    );

    const revalidateAndEmitSafely = revalidateAndEmit.pipe(Effect.ignoreCause({ log: true }));

    // Debounce watch events so the file is fully written before we read it.
    // Editors emit multiple events per save (truncate, write, rename) and
    // `fs.watch` can fire before the content has been flushed to disk.
    const debouncedSettingsEvents = fs.watch(settingsDir).pipe(
      Stream.filter((event) => {
        return (
          event.path === settingsFile ||
          event.path === settingsPath ||
          pathService.resolve(settingsDir, event.path) === settingsPathResolved
        );
      }),
      Stream.debounce(Duration.millis(100)),
    );

    yield* Stream.runForEach(debouncedSettingsEvents, () => revalidateAndEmitSafely).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(watcherScope),
      Effect.asVoid,
    );
  });

  const start = Effect.gen(function* () {
    const shouldStart = yield* Ref.modify(startedRef, (started) => [!started, true]);
    if (!shouldStart) {
      return yield* Deferred.await(startedDeferred);
    }

    const startup = Effect.gen(function* () {
      yield* startWatcher;
      yield* Cache.invalidate(settingsCache, cacheKey);
      const settings = yield* getSettingsFromCache;
      yield* migrateLegacyOrchestratorApiKey(settings).pipe(
        Effect.catch((error: ServerSettingsError) =>
          Effect.logWarning("failed to migrate legacy orchestrator API key", {
            operation: error.operation,
            cause: error.cause,
          }),
        ),
      );
    });

    const startupExit = yield* Effect.exit(startup);
    if (startupExit._tag === "Failure") {
      yield* Deferred.failCause(startedDeferred, startupExit.cause).pipe(Effect.orDie);
      return yield* Effect.failCause(startupExit.cause);
    }

    yield* Deferred.succeed(startedDeferred, undefined).pipe(Effect.orDie);
  });

  const persistSettingsPatch = Effect.fn("ServerSettings.persistSettingsPatch")(function* (
    current: ServerSettings,
    patch: ServerSettingsPatch,
  ) {
    const removedInstanceIds = patch.providerInstanceChanges
      ? Object.entries(patch.providerInstanceChanges)
          .filter(([, value]) => value === null)
          .map(([id]) => id)
      : [];
    const basePatched = restoreRedactedProviderInstancePasswords(
      current,
      applyServerSettingsPatch(current, patch),
    );
    yield* checkBackgroundTurnLimits(basePatched, patch, settingsPath);
    const removedApiKeys = providerApiKeys.prepareInstanceRemovals(basePatched, removedInstanceIds);
    const nextPersisted = yield* persistProviderEnvironmentSecrets(
      current,
      removedApiKeys.settings,
    );
    const withOrchestratorSecret = yield* persistOrchestratorApiKeys(current, nextPersisted, patch);
    const prepared = yield* providerApiKeys.prepare(
      withOrchestratorSecret,
      patch.providerApiKeyAccountAction,
    );
    const next = yield* normalizeServerSettings(prepared.settings).pipe(
      Effect.tapError(() => prepared.rollback),
    );
    yield* writeSettingsAtomically(next).pipe(Effect.tapError(() => prepared.rollback));
    yield* Cache.set(settingsCache, cacheKey, next);
    yield* prepared.commit;
    yield* removedApiKeys.commit;
    yield* emitChange(next);
    return next;
  });

  return {
    start,
    ready: Deferred.await(startedDeferred),
    getProviderApiKey: (instanceId) =>
      writeSemaphore.withPermits(1)(
        getSettingsFromCache.pipe(
          Effect.flatMap((settings) => providerApiKeys.resolve(settings, instanceId)),
        ),
      ),
    getSettings: getSettingsFromCache.pipe(
      Effect.flatMap(materializeProviderEnvironmentSecrets),
      Effect.map(resolveTextGenerationProvider),
      Effect.flatMap(overlayOrchestratorKeyPresence),
    ),
    updateSettings: (patch) =>
      writeSemaphore.withPermits(1)(
        getSettingsFromCache.pipe(
          Effect.flatMap((current) => persistSettingsPatch(current, patch)),
          Effect.flatMap(materializeProviderEnvironmentSecrets),
          Effect.map(resolveTextGenerationProvider),
          Effect.flatMap(overlayOrchestratorKeyPresence),
        ),
      ),
    createClaudeAccount: writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* getSettingsFromCache;
        const { instanceId, instance } = allocateClaudeAccount(current);
        yield* persistSettingsPatch(current, {
          providerInstanceChanges: { [instanceId]: instance },
        });
        return { instanceId };
      }),
    ),
    get streamChanges() {
      return materializeChanges(Stream.fromPubSub(changesPubSub));
    },
    get subscribeChanges() {
      return PubSub.subscribe(changesPubSub).pipe(
        Effect.map((subscription) => materializeChanges(Stream.fromSubscription(subscription))),
      );
    },
  } satisfies ServerSettingsService["Service"];
});

export const layer = Layer.effect(ServerSettingsService, make);
