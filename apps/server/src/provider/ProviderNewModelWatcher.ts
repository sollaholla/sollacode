// @effect-diagnostics nodeBuiltinImport:off - Persists known provider model baselines under server stateDir.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  IsoDateTime,
  ProviderNewModelEntry,
  ProviderNewModelsAlert,
  TrimmedNonEmptyString,
  type ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { ProviderRegistry } from "./Services/ProviderRegistry.ts";

const KNOWN_MODELS_STATE_FILENAME = "provider-known-models.json";
const MAX_KNOWN_SLUGS_PER_PROVIDER = 500;
const MAX_RECENT_ALERTS = 30;

const PersistedProviderBaselineSchema = Schema.Struct({
  knownSlugs: Schema.Array(Schema.String),
  seeded: Schema.Boolean,
});

const PersistedWatcherStateSchema = Schema.Struct({
  version: Schema.Literal(1),
  providers: Schema.Record(Schema.String, PersistedProviderBaselineSchema),
  recentAlerts: Schema.Array(ProviderNewModelsAlert),
});
type PersistedWatcherState = typeof PersistedWatcherStateSchema.Type;

const decodePersistedState = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedWatcherStateSchema),
);
const encodePersistedState = Schema.encodeSync(Schema.fromJsonString(PersistedWatcherStateSchema));

const EMPTY_PERSISTED_STATE: PersistedWatcherState = {
  version: 1,
  providers: {},
  recentAlerts: [],
};

const DEFAULT_PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  codex: "Codex",
  claudeAgent: "Claude",
  gemini: "Gemini",
  opencode: "OpenCode",
  cursor: "Cursor",
  pi: "Pi",
};

export interface ProviderNewModelWatcherOptions {
  readonly disableBackgroundLoop?: boolean;
}

export interface ProviderNewModelWatcherShape {
  /**
   * Streams recent unacknowledged alerts first, followed by live new-model
   * alerts as provider catalogs refresh.
   */
  readonly subscribeAlerts: Effect.Effect<Stream.Stream<ProviderNewModelsAlert>>;
  /**
   * Evaluates one provider snapshot list against the persisted baseline,
   * updates disk state when new models are discovered, and publishes alerts.
   */
  readonly checkProviders: (
    providers: ReadonlyArray<ServerProvider>,
  ) => Effect.Effect<ReadonlyArray<ProviderNewModelsAlert>>;
  /** Returns recent persisted alerts for inspection or testing. */
  readonly getRecentAlerts: Effect.Effect<ReadonlyArray<ProviderNewModelsAlert>>;
}

export class ProviderNewModelWatcher extends Context.Service<
  ProviderNewModelWatcher,
  ProviderNewModelWatcherShape
>()("t3/provider/ProviderNewModelWatcher") {}

export function resolveProviderDisplayName(provider: ServerProvider): string {
  const explicit = provider.displayName?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const known = DEFAULT_PROVIDER_DISPLAY_NAMES[provider.driver];
  if (known) {
    return known;
  }
  const fallback = provider.driver.trim();
  return fallback.length > 0 ? fallback.charAt(0).toUpperCase() + fallback.slice(1) : "Provider";
}

interface DiscoveredProviderCatalog {
  readonly driver: ProviderDriverKind;
  readonly providerName: string;
  readonly models: ReadonlyArray<ProviderNewModelEntry>;
}

/**
 * Extracts valid discovered (non-custom) model catalogs grouped by provider
 * driver. Ignores disabled, unavailable, non-ready, or empty snapshots so
 * transient probe errors never corrupt baselines or trigger false alerts.
 */
export function extractDiscoveredProviderCatalogs(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<DiscoveredProviderCatalog> {
  const byDriver = new Map<
    ProviderDriverKind,
    { providerName: string; models: Map<string, ProviderNewModelEntry> }
  >();

  for (const provider of providers) {
    if (!provider.enabled) continue;
    if (provider.availability === "unavailable") continue;
    if (provider.status !== "ready") continue;

    const nonCustomModels: Array<ProviderNewModelEntry> = [];
    for (const model of provider.models) {
      if (model.isCustom) continue;
      const slug = model.slug.trim();
      if (slug.length === 0) continue;
      const rawName = model.name.trim();
      const name = rawName.length > 0 ? rawName : slug;
      nonCustomModels.push({
        slug: TrimmedNonEmptyString.make(slug),
        name: TrimmedNonEmptyString.make(name),
      });
    }
    if (nonCustomModels.length === 0) continue;

    let entry = byDriver.get(provider.driver);
    if (!entry) {
      entry = {
        providerName: resolveProviderDisplayName(provider),
        models: new Map(),
      };
      byDriver.set(provider.driver, entry);
    }
    for (const model of nonCustomModels) {
      if (!entry.models.has(model.slug)) {
        entry.models.set(model.slug, model);
      }
    }
  }

  return Array.from(byDriver.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([driver, entry]) => ({
      driver,
      providerName: entry.providerName,
      models: Array.from(entry.models.values()).sort((a, b) => a.slug.localeCompare(b.slug)),
    }));
}

/**
 * Pure diff/transition helper for testing and deterministic baseline updates.
 * Seeds silently on the first valid non-empty observation per provider driver,
 * monotonically unions known slugs so flapping never re-alerts, and emits one
 * alert per provider whenever genuinely new non-custom models appear.
 */
export function reconcileKnownProviderModels(
  previous: PersistedWatcherState,
  providers: ReadonlyArray<ServerProvider>,
  detectedAt: IsoDateTime,
): {
  readonly nextState: PersistedWatcherState;
  readonly dirty: boolean;
  readonly alerts: ReadonlyArray<ProviderNewModelsAlert>;
} {
  const catalogs = extractDiscoveredProviderCatalogs(providers);
  if (catalogs.length === 0) {
    return { nextState: previous, dirty: false, alerts: [] };
  }

  let dirty = false;
  const nextProviders: Record<string, typeof PersistedProviderBaselineSchema.Type> = {
    ...previous.providers,
  };
  const emittedAlerts: Array<ProviderNewModelsAlert> = [];

  for (const catalog of catalogs) {
    const existing = nextProviders[catalog.driver];
    if (!existing || !existing.seeded) {
      const seededSlugs = catalog.models
        .map((model) => model.slug)
        .slice(-MAX_KNOWN_SLUGS_PER_PROVIDER);
      nextProviders[catalog.driver] = {
        knownSlugs: seededSlugs,
        seeded: true,
      };
      dirty = true;
      continue;
    }

    const knownSet = new Set(existing.knownSlugs);
    const newlyAppeared = catalog.models.filter((model) => !knownSet.has(model.slug));
    if (newlyAppeared.length === 0) {
      continue;
    }

    const updatedSlugs = [...existing.knownSlugs];
    for (const model of newlyAppeared) {
      updatedSlugs.push(model.slug);
    }
    const boundedSlugs =
      updatedSlugs.length > MAX_KNOWN_SLUGS_PER_PROVIDER
        ? updatedSlugs.slice(updatedSlugs.length - MAX_KNOWN_SLUGS_PER_PROVIDER)
        : updatedSlugs;

    nextProviders[catalog.driver] = {
      knownSlugs: boundedSlugs,
      seeded: true,
    };
    dirty = true;

    const alertId = TrimmedNonEmptyString.make(
      `${catalog.driver}:${newlyAppeared.map((model) => model.slug).join(",")}`,
    );
    emittedAlerts.push({
      id: alertId,
      providerDriver: catalog.driver,
      providerName: TrimmedNonEmptyString.make(catalog.providerName),
      models: newlyAppeared,
      detectedAt,
    });
  }

  if (!dirty) {
    return { nextState: previous, dirty: false, alerts: [] };
  }

  let nextRecentAlerts = previous.recentAlerts;
  if (emittedAlerts.length > 0) {
    const newIds = new Set(emittedAlerts.map((alert) => alert.id));
    const retained = previous.recentAlerts.filter((alert) => !newIds.has(alert.id));
    const combined = [...retained, ...emittedAlerts];
    nextRecentAlerts =
      combined.length > MAX_RECENT_ALERTS
        ? combined.slice(combined.length - MAX_RECENT_ALERTS)
        : combined;
  }

  return {
    nextState: {
      version: 1,
      providers: nextProviders,
      recentAlerts: nextRecentAlerts,
    },
    dirty: true,
    alerts: emittedAlerts,
  };
}

const loadPersistedState = (stateFilePath: string): Effect.Effect<PersistedWatcherState> =>
  Effect.tryPromise(async () => {
    const raw = await NodeFSP.readFile(stateFilePath, "utf8");
    const decoded = decodePersistedState(raw);
    return Option.isSome(decoded) ? decoded.value : EMPTY_PERSISTED_STATE;
  }).pipe(Effect.orElseSucceed(() => EMPTY_PERSISTED_STATE));

const savePersistedState = (
  stateFilePath: string,
  state: PersistedWatcherState,
): Effect.Effect<void> =>
  Effect.tryPromise(async () => {
    const dir = NodePath.dirname(stateFilePath);
    await NodeFSP.mkdir(dir, { recursive: true });
    const tempPath = `${stateFilePath}.tmp.${process.pid}`;
    await NodeFSP.writeFile(tempPath, encodePersistedState(state), "utf8");
    await NodeFSP.rename(tempPath, stateFilePath);
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Failed to persist provider known-models state", {
        path: stateFilePath,
        error: String(error),
      }),
    ),
  );

export const makeProviderNewModelWatcher = (options?: ProviderNewModelWatcherOptions) =>
  Effect.gen(function* () {
    const serverConfig = yield* Effect.serviceOption(ServerConfig);
    const providerRegistry = yield* Effect.serviceOption(ProviderRegistry);
    const stateFilePath = Option.isSome(serverConfig)
      ? NodePath.join(serverConfig.value.stateDir, KNOWN_MODELS_STATE_FILENAME)
      : null;

    const initialState = stateFilePath
      ? yield* loadPersistedState(stateFilePath)
      : EMPTY_PERSISTED_STATE;
    const stateRef = yield* Ref.make<PersistedWatcherState>(initialState);
    const lock = yield* Semaphore.make(1);
    const alertPubSub = yield* PubSub.unbounded<ProviderNewModelsAlert>();

    const checkProviders = (
      providers: ReadonlyArray<ServerProvider>,
    ): Effect.Effect<ReadonlyArray<ProviderNewModelsAlert>> =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const detectedAt = IsoDateTime.make(DateTime.formatIso(now));
          const current = yield* Ref.get(stateRef);
          const { nextState, dirty, alerts } = reconcileKnownProviderModels(
            current,
            providers,
            detectedAt,
          );
          if (dirty) {
            yield* Ref.set(stateRef, nextState);
            if (stateFilePath) {
              yield* savePersistedState(stateFilePath, nextState);
            }
          }
          for (const alert of alerts) {
            yield* PubSub.publish(alertPubSub, alert);
          }
          return alerts;
        }),
      );

    if (!options?.disableBackgroundLoop && Option.isSome(providerRegistry)) {
      const registry = providerRegistry.value;
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          const initialProviders = yield* registry.getProviders.pipe(
            Effect.orElseSucceed(() => [] as ReadonlyArray<ServerProvider>),
          );
          if (initialProviders.length > 0) {
            yield* checkProviders(initialProviders);
          }
          yield* registry.streamChanges.pipe(
            Stream.runForEach((providers) =>
              checkProviders(providers).pipe(Effect.asVoid, Effect.ignoreCause({ log: true })),
            ),
          );
        }).pipe(Effect.ignoreCause({ log: true })),
      );
    }

    const subscribeAlerts: Effect.Effect<Stream.Stream<ProviderNewModelsAlert>> = Effect.succeed(
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(alertPubSub);
          const snapshot = yield* Ref.get(stateRef);
          const replayedIds = new Set(snapshot.recentAlerts.map((alert) => alert.id));
          const live = Stream.fromSubscription(subscription).pipe(
            Stream.filter((alert) => !replayedIds.has(alert.id)),
          );
          return Stream.concat(Stream.fromIterable(snapshot.recentAlerts), live);
        }),
      ),
    );

    const getRecentAlerts: Effect.Effect<ReadonlyArray<ProviderNewModelsAlert>> = Ref.get(
      stateRef,
    ).pipe(Effect.map((state) => state.recentAlerts));

    return {
      subscribeAlerts,
      checkProviders,
      getRecentAlerts,
    } satisfies ProviderNewModelWatcherShape;
  });

export const ProviderNewModelWatcherLive = Layer.effect(
  ProviderNewModelWatcher,
  makeProviderNewModelWatcher(),
);
