/**
 * ProviderRegistryLive — aggregates per-instance snapshot streams into a
 * single materialized list.
 *
 * Historically this Layer composed four per-kind Live Layers
 * (`CodexProviderLive`, `ClaudeProviderLive`, …) that each exposed a
 * `ServerProviderShape`. Those Lives were deleted during the driver /
 * instance refactor — every driver now carries its `snapshot: ServerProviderShape`
 * bundled onto the `ProviderInstance` the registry produces.
 *
 * Each configured instance (including multi-instance setups like
 * `codex_personal` + `codex_work`) contributes one `ProviderSnapshotSource`,
 * keyed by `instanceId`. Instances whose driver is unavailable or whose
 * config failed to decode are merged from `instanceRegistry.listUnavailable`
 * as shadow snapshots so the UI can render their exact unavailable reason.
 *
 * Cache paths on disk are now keyed by `instanceId`. Because
 * `defaultInstanceIdForDriver(kind) === kind` for built-in kinds, existing
 * `<kind>.json` files remain the on-disk location for that driver's default
 * instance. Identity-less legacy cache contents are ignored and replaced by
 * the first live refresh.
 *
 * @module ProviderRegistryLive
 */
import { defaultInstanceIdForDriver } from "@t3tools/shared/providerDriver";
import {
  ProviderAccountHistoryError,
  type ProviderAccountHistoryImportEntry,
  ProviderDriverKind,
  ProviderUsageResetError,
  type ProviderInstanceId,
  type ProviderUsageResetOutcome,
  type ServerProvider,
  type ServerProviderUpdateState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as DateTime from "effect/DateTime";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";

import { ServerConfig } from "../../config.ts";
import { ProviderInstanceRegistry } from "../Services/ProviderInstanceRegistry.ts";
import {
  ProviderRegistry,
  type ProviderMaintenanceActionKind,
  type ProviderRegistryShape,
} from "../Services/ProviderRegistry.ts";
import {
  hydrateCachedProvider,
  isCachedProviderCorrelated,
  orderProviderSnapshots,
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "../providerStatusCache.ts";
import {
  forgetPastAccount,
  importPastAccounts,
  noteLiveAccountUsage,
  observeCachedProviderAccount,
  observeProviderAccount,
  type ProviderAccountHistory,
  readProviderAccountHistory,
  usageReportPredatesAccount,
  withProviderAccountHistory,
  writeProviderAccountHistory,
} from "../providerAccountHistory.ts";
import type { ProviderInstance } from "../ProviderDriver.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "../providerMaintenance.ts";
import { withProviderSignInCommand } from "../providerSignIn.ts";
import {
  type ClaudeUsageHold,
  type ClaudeUsageTrack,
  holdClaudeUsageWindows,
  trackClaudeFullRead,
} from "../claudeUsageHold.ts";
import type { ProviderSnapshotSource } from "../builtInProviderCatalog.ts";

const loadProviders = (
  providerSources: ReadonlyArray<ProviderSnapshotSource>,
): Effect.Effect<ReadonlyArray<ServerProvider>> =>
  Effect.forEach(
    providerSources,
    (providerSource) =>
      providerSource.getSnapshot.pipe(
        Effect.flatMap((snapshot) => correlateSnapshotWithSource(providerSource, snapshot)),
      ),
    {
      concurrency: "unbounded",
    },
  );

const makeManualProviderMaintenanceCapabilities = (provider: ProviderDriverKind) =>
  makeManualOnlyProviderMaintenanceCapabilities({
    provider,
    packageName: null,
  });

const hasModelCapabilities = (model: ServerProvider["models"][number]): boolean =>
  (model.capabilities?.optionDescriptors?.length ?? 0) > 0;

const shouldRetainMissingProviderModels = (provider: ServerProvider): boolean => {
  // Codex reads every page of model/list before reporting ready. Keep the
  // last discovery only through pending checks and transient probe failures.
  if (provider.driver === ProviderDriverKind.make("codex")) {
    return (
      provider.enabled && provider.status !== "ready" && provider.auth.status !== "unauthenticated"
    );
  }
  if (provider.driver !== ProviderDriverKind.make("opencode")) {
    return true;
  }

  // OpenCode's initial snapshot is deliberately non-authoritative while its
  // first probe is still running. A probe error from an installed CLI/server
  // is likewise partial: it could not establish the current inventory.
  // Conversely, disabled and missing-CLI snapshots are authoritative removals,
  // as are successful ready/warning inventories (including an empty one after
  // logout or plugin removal).
  const isPendingInitialProbe =
    provider.enabled && !provider.installed && provider.status === "warning";
  const didInstalledProviderProbeFail = provider.installed && provider.status === "error";
  return isPendingInitialProbe || didInstalledProviderProbeFail;
};

const isCodexModelScopedUsage = (accountUsage: unknown): boolean => {
  if (accountUsage === null || typeof accountUsage !== "object" || Array.isArray(accountUsage)) {
    return false;
  }
  const envelope = accountUsage as Record<string, unknown>;
  const rawSnapshot = envelope.rateLimits;
  if (rawSnapshot === null || typeof rawSnapshot !== "object" || Array.isArray(rawSnapshot)) {
    return false;
  }
  const limitId = (rawSnapshot as Record<string, unknown>).limitId;
  return typeof limitId === "string" && limitId !== "codex";
};

/** Account-wide Claude windows a live rate-limit event can update in place. */
const CLAUDE_LIVE_ACCOUNT_WINDOWS = new Set([
  "five_hour",
  "seven_day",
  "seven_day_opus",
  "seven_day_sonnet",
]);

/**
 * Folds a running turn's rate-limit event into the account's last full usage
 * reading.
 *
 * A turn's event reports only the windows that turn touched (usually just the
 * weekly one), as a 0-1 fraction. Recording it as the whole reading wiped the
 * Fable limit and the reset bank off every chat until the next read; now it
 * updates those windows inside the full reading and leaves the rest. With no
 * full reading to update, the event is the reading.
 */
export const mergeClaudeLiveUsage = (
  driver: ProviderDriverKind,
  previous: unknown,
  next: unknown,
  hold: ClaudeUsageHold = "higher",
): unknown => {
  if (driver !== ProviderDriverKind.make("claudeAgent")) return next;
  if (!Predicate.isObject(previous) || !Predicate.isObject(next)) return next;
  const info = Predicate.isObject(next.rate_limit_info) ? next.rate_limit_info : undefined;
  const unified = Predicate.isObject(info?.unifiedWindows) ? info.unifiedWindows : undefined;
  const fullLimits = Predicate.isObject(previous.rate_limits) ? previous.rate_limits : undefined;
  if (fullLimits === undefined || unified === undefined) {
    return previous.rateLimitResetCredits === undefined || "rateLimitResetCredits" in next
      ? next
      : { ...next, rateLimitResetCredits: previous.rateLimitResetCredits };
  }
  const updated: Record<string, unknown> = { ...fullLimits };
  for (const [key, raw] of Object.entries(unified)) {
    if (!CLAUDE_LIVE_ACCOUNT_WINDOWS.has(key) || !Predicate.isObject(raw)) continue;
    const utilization = typeof raw.utilization === "number" ? raw.utilization : null;
    if (utilization === null || !Number.isFinite(utilization)) continue;
    const resetsAtSeconds = typeof raw.resetsAt === "number" ? raw.resetsAt : null;
    const { status: _status, ...prior } = Predicate.isObject(fullLimits[key])
      ? fullLimits[key]
      : {};
    updated[key] = {
      ...prior,
      utilization: utilization <= 1 ? utilization * 100 : utilization,
      ...(resetsAtSeconds !== null && Number.isFinite(resetsAtSeconds)
        ? { resets_at: DateTime.formatIso(DateTime.makeUnsafe(resetsAtSeconds * 1000)) }
        : {}),
      ...(raw.status === "rejected" ? { status: "rejected" } : {}),
    };
  }
  return holdClaudeUsageWindows(previous, { ...previous, rate_limits: updated }, hold);
};

/** How long after a reset a live usage report may only lower the figure. */
export const CLAUDE_USAGE_RESET_GRACE_MS = 2 * 60_000;

/** Whether `next` is the first usage reading taken after the reset at `resetAt`. */
export const isFirstReadingAfterReset = (
  resetAt: number | undefined,
  previousReportedAt: string | undefined,
  nextReportedAt: string | undefined,
): boolean => {
  if (resetAt === undefined || nextReportedAt === undefined) return false;
  const next = Date.parse(nextReportedAt);
  if (!Number.isFinite(next) || next < resetAt) return false;
  const previous = previousReportedAt === undefined ? Number.NaN : Date.parse(previousReportedAt);
  return !Number.isFinite(previous) || previous < resetAt;
};

const mergeProviderModels = (
  provider: ServerProvider,
  previousModels: ReadonlyArray<ServerProvider["models"][number]>,
  nextModels: ReadonlyArray<ServerProvider["models"][number]>,
): ReadonlyArray<ServerProvider["models"][number]> => {
  const shouldRetainMissingModels = shouldRetainMissingProviderModels(provider);
  // Only discovered models ride out a partial probe. A custom model comes
  // from settings, which every snapshot is built from, so one the next
  // snapshot lacks was removed; carrying it kept a deleted id in the picker
  // for good, across restarts through the status cache (2026-10-14).
  const retainable = previousModels.filter((model) => !model.isCustom);

  if (shouldRetainMissingModels && nextModels.length === 0 && retainable.length > 0) {
    return retainable;
  }

  const previousBySlug = new Map(previousModels.map((model) => [model.slug, model] as const));
  const mergedModels = nextModels.map((model) => {
    const previousModel = previousBySlug.get(model.slug);
    if (!previousModel || hasModelCapabilities(model) || !hasModelCapabilities(previousModel)) {
      return model;
    }
    return {
      ...model,
      capabilities: previousModel.capabilities,
    };
  });
  const nextSlugs = new Set(nextModels.map((model) => model.slug));
  return shouldRetainMissingModels
    ? [...mergedModels, ...retainable.filter((model) => !nextSlugs.has(model.slug))]
    : mergedModels;
};

const sameSignedInAccount = (left: ServerProvider, right: ServerProvider): boolean =>
  left.auth.status === "authenticated" &&
  right.auth.status === "authenticated" &&
  left.auth.email?.trim().toLocaleLowerCase() === right.auth.email?.trim().toLocaleLowerCase() &&
  left.auth.type === right.auth.type;

/**
 * Merges a provider's next snapshot into its previous one. `claudeUsage`
 * decides how a new Claude usage reading meets the last one for the same
 * account: held per window (at the higher value by default), or taken as it is
 * (`"replace"`), for the first reading after a reset of the whole account.
 */
export const mergeProviderSnapshot = (
  previousProvider: ServerProvider | undefined,
  nextProvider: ServerProvider,
  options?: { readonly claudeUsage?: ClaudeUsageHold | "replace" },
): ServerProvider => {
  if (!previousProvider) return nextProvider;

  const previousUsageReportedAt = previousProvider.accountUsageReportedAt;
  const nextUsageReportedAt = nextProvider.accountUsageReportedAt;
  // When a provider whose auth and usage come from the same CLI probe (such as
  // Antigravity `/usage`) hits a transient probe error on startup or refresh,
  // carry forward the last confirmed authenticated identity and usage reading
  // from the hydrated cache rather than wiping them out to "Unavailable".
  // Explicit sign-out (`unauthenticated`) and account switches never match.
  const preserveAuthAcrossTransientUsageError =
    previousProvider.auth.status === "authenticated" &&
    nextProvider.enabled &&
    nextProvider.installed &&
    nextProvider.auth.status === "unknown" &&
    nextProvider.accountUsage === undefined &&
    nextProvider.accountUsageStatus?.state === "error";
  const shouldRetainPreviousUsage =
    previousProvider.accountUsage !== undefined &&
    previousUsageReportedAt !== undefined &&
    (sameSignedInAccount(previousProvider, nextProvider) ||
      preserveAuthAcrossTransientUsageError) &&
    (nextProvider.accountUsage === undefined ||
      nextUsageReportedAt === undefined ||
      Date.parse(previousUsageReportedAt) > Date.parse(nextUsageReportedAt));

  const claudeUsage = options?.claudeUsage ?? "higher";
  const claudeHold =
    !shouldRetainPreviousUsage &&
    claudeUsage !== "replace" &&
    nextProvider.driver === ProviderDriverKind.make("claudeAgent") &&
    previousProvider.accountUsage !== undefined &&
    nextProvider.accountUsage !== undefined &&
    sameSignedInAccount(previousProvider, nextProvider)
      ? claudeUsage
      : undefined;

  return {
    ...nextProvider,
    ...(preserveAuthAcrossTransientUsageError ? { auth: previousProvider.auth } : {}),
    ...(shouldRetainPreviousUsage
      ? {
          accountUsage: previousProvider.accountUsage,
          accountUsageReportedAt: previousUsageReportedAt,
        }
      : claudeHold !== undefined
        ? {
            accountUsage: holdClaudeUsageWindows(
              previousProvider.accountUsage,
              nextProvider.accountUsage,
              claudeHold,
            ),
          }
        : {}),
    models: mergeProviderModels(nextProvider, previousProvider.models, nextProvider.models),
  };
};

export const mergeProviderSnapshots = (
  previousProviders: ReadonlyArray<ServerProvider>,
  nextProviders: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> => {
  const mergedProviders = new Map(
    previousProviders.map((provider) => [snapshotInstanceKey(provider), provider] as const),
  );

  for (const provider of nextProviders) {
    mergedProviders.set(
      snapshotInstanceKey(provider),
      mergeProviderSnapshot(mergedProviders.get(snapshotInstanceKey(provider)), provider),
    );
  }

  return orderProviderSnapshots([...mergedProviders.values()]);
};

export const selectProvidersByKind = (
  providers: ReadonlyArray<ServerProvider>,
  providerKinds: ReadonlySet<ProviderDriverKind>,
): ReadonlyArray<ServerProvider> =>
  providers.filter((provider) => providerKinds.has(provider.driver));

export const haveProvidersChanged = (
  previousProviders: ReadonlyArray<ServerProvider>,
  nextProviders: ReadonlyArray<ServerProvider>,
): boolean => !Equal.equals(previousProviders, nextProviders);

const correlateSnapshotWithSource = (
  source: ProviderSnapshotSource,
  snapshot: ServerProvider,
): Effect.Effect<ServerProvider> => {
  if (snapshot.instanceId !== source.instanceId) {
    return Effect.die(
      new Error(
        `Provider snapshot instance mismatch: source '${source.instanceId}' emitted '${snapshot.instanceId}'.`,
      ),
    );
  }
  if (snapshot.driver !== source.driverKind) {
    return Effect.die(
      new Error(
        `Provider snapshot driver mismatch for instance '${source.instanceId}': source '${source.driverKind}' emitted '${snapshot.driver}'.`,
      ),
    );
  }
  return Effect.succeed(snapshot);
};

/**
 * Key a snapshot for aggregation and persistence. Snapshot sources
 * must be correlated by instance id before reaching this map; missing
 * identities are defects, not runtime routing fallbacks.
 */
const snapshotInstanceKey = (provider: ServerProvider): ProviderInstanceId => {
  return provider.instanceId;
};

// Project a live `ProviderInstance` into the aggregator's consumption
// shape. Each call re-captures the instance's `snapshot` closures, so
// after `ProviderInstanceRegistry` rebuilds an instance (e.g. because
// its settings changed), a fresh source rides the new PubSub instead
// of a closed one.
const buildSnapshotSource = (instance: ProviderInstance): ProviderSnapshotSource => {
  const withSteeringSupport = (snapshot: ServerProvider): ServerProvider => ({
    ...snapshot,
    supportsLiveSteering: instance.adapter.capabilities.liveSteering !== "unsupported",
  });
  return {
    instanceId: instance.instanceId,
    driverKind: instance.driverKind,
    getSnapshot: instance.snapshot.getSnapshot.pipe(Effect.map(withSteeringSupport)),
    refresh: instance.snapshot.refresh.pipe(Effect.map(withSteeringSupport)),
    streamChanges: instance.snapshot.streamChanges.pipe(Stream.map(withSteeringSupport)),
  };
};

/**
 * One value, so the two can only change together: a snapshot never shows an
 * account as both signed in and past.
 */
interface RegistryState {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly accountHistory: ProviderAccountHistory;
}

export const ProviderRegistryLive = Layer.effect(
  ProviderRegistry,
  Effect.gen(function* () {
    const instanceRegistry = yield* ProviderInstanceRegistry;
    const config = yield* ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    // Aggregator PubSub — consumers (WS gateway, etc.) subscribe here for
    // coalesced updates across every instance.
    const changesPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<ReadonlyArray<ServerProvider>>(),
      PubSub.shutdown,
    );

    // Boot-only: hydrate `registryStateRef` from the on-disk per-instance
    // cache so the UI has something to render during the first refresh.
    // Instances added post-boot skip this path; their first entry in
    // `registryStateRef` comes from the reactive `syncLiveSources` pass
    // below.
    const bootInstances = yield* instanceRegistry.listInstances;
    const bootSources = bootInstances.map(buildSnapshotSource);
    const fallbackProviders = yield* loadProviders(bootSources);
    const fallbackByInstance = new Map<ProviderInstanceId, ServerProvider>();
    for (let index = 0; index < fallbackProviders.length; index++) {
      const provider = fallbackProviders[index];
      const source = bootSources[index];
      if (provider === undefined || source === undefined) {
        continue;
      }
      fallbackByInstance.set(source.instanceId, provider);
    }

    const cachedProviders = yield* Effect.forEach(
      bootSources,
      (source) =>
        Effect.gen(function* () {
          // One cache file per configured instance. For the default
          // instance of a built-in kind the path equals `<kind>.json` —
          // identical to the legacy filename. We still require the cache
          // payload to carry matching instance id + driver kind; old
          // identity-less payloads are discarded and the awaited refresh
          // below repopulates the cache.
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: source.instanceId,
          }).pipe(Effect.provideService(Path.Path, path));
          const fallbackProvider = fallbackByInstance.get(source.instanceId);
          if (fallbackProvider === undefined) {
            return undefined;
          }
          return yield* readProviderStatusCache(filePath).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.flatMap((cachedProvider) => {
              if (cachedProvider === undefined) {
                return Effect.void.pipe(Effect.as(undefined as ServerProvider | undefined));
              }
              const correlation = {
                cachedProvider,
                fallbackProvider,
              } as const;
              if (!isCachedProviderCorrelated(correlation)) {
                return Effect.logWarning("provider status cache identity mismatch, ignoring", {
                  path: filePath,
                  instanceId: source.instanceId,
                  cachedInstanceId: cachedProvider.instanceId ?? null,
                  driver: source.driverKind,
                  cachedDriver: cachedProvider.driver ?? null,
                }).pipe(Effect.as(undefined as ServerProvider | undefined));
              }
              return Effect.succeed(hydrateCachedProvider(correlation));
            }),
          );
        }),
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map((providers) =>
        orderProviderSnapshots(
          providers.filter((provider): provider is ServerProvider => provider !== undefined),
        ),
      ),
    );
    const accountHistoryPath = path.join(config.stateDir, "provider-account-history.json");
    const bootAccountHistory = yield* readProviderAccountHistory(accountHistoryPath).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );
    const savedAccountHistoryRef = yield* Ref.make(bootAccountHistory);
    const caughtUpAccountHistory = cachedProviders.reduce(
      observeCachedProviderAccount,
      bootAccountHistory,
    );
    const registryStateRef = yield* Ref.make<RegistryState>({
      providers: cachedProviders.map((provider) =>
        withProviderAccountHistory(caughtUpAccountHistory, provider),
      ),
      accountHistory: caughtUpAccountHistory,
    });
    const getProviders = Ref.get(registryStateRef).pipe(Effect.map((state) => state.providers));
    // Writes one history at a time, so an older one can't land last.
    const accountHistorySaveLock = yield* Semaphore.make(1);
    // The last usage reset for each instance: used here, on a connected
    // computer, or noticed from the account's own reads. Usage may fall only
    // across one of these. The evidence for the next one sits in the same Ref,
    // so a read that is published twice cannot use it up.
    const usageTracksRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ClaudeUsageTrack>>(
      new Map(),
    );
    const maintenanceActionStatesRef = yield* Ref.make<
      ReadonlyMap<
        ProviderInstanceId,
        Partial<Record<ProviderMaintenanceActionKind, ServerProviderUpdateState>>
      >
    >(new Map());
    // Live-source registry — the dynamic counterpart to the boot-time
    // `bootSources`. Keyed by `instanceId`; the stored `ProviderInstance`
    // reference is used for identity equality so "no-op" reconciles
    // (settings unchanged) skip re-subscribing + re-probing.
    const liveSubsRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ProviderInstance>>(
      new Map(),
    );
    // Serialize `syncLiveSources` so a rapid burst of reconciles doesn't
    // interleave two passes clobbering each other's fiber bookkeeping.
    const syncSemaphore = yield* Semaphore.make(1);

    const getLiveSources: Effect.Effect<ReadonlyArray<ProviderSnapshotSource>> = Ref.get(
      liveSubsRef,
    ).pipe(Effect.map((map) => Array.from(map.values(), buildSnapshotSource)));

    const persistProvider = (provider: ServerProvider) =>
      Effect.gen(function* () {
        // Persist every instance — the file name is the instance id, so
        // multi-instance setups (e.g. `codex_personal`, `codex_work`) each
        // get their own cache. We resolve the path fresh so snapshots
        // produced by newly-added instances post-boot still land on disk
        // without the aggregator holding a stale `cachePathByInstance`
        // entry.
        const key = snapshotInstanceKey(provider);
        const filePath = yield* resolveProviderStatusCachePath({
          cacheDir: config.providerStatusCacheDir,
          instanceId: key,
        }).pipe(Effect.provideService(Path.Path, path));
        yield* writeProviderStatusCache({ filePath, provider }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.tapError(Effect.logError),
          Effect.ignore,
        );
      });

    const withMaintenanceActionStates = (
      provider: ServerProvider,
      actions:
        | Partial<Record<ProviderMaintenanceActionKind, ServerProviderUpdateState>>
        | undefined,
    ): ServerProvider => {
      const {
        updateState: _updateState,
        installState: _installState,
        uninstallState: _uninstallState,
        ...providerWithoutActionState
      } = provider;
      return {
        ...providerWithoutActionState,
        ...(actions?.update ? { updateState: actions.update } : {}),
        ...(actions?.install ? { installState: actions.install } : {}),
        ...(actions?.uninstall ? { uninstallState: actions.uninstall } : {}),
      };
    };

    /**
     * Re-attach the guard reading after a refresh. Provider snapshots are
     * rebuilt wholesale by health probes, so without this the guard's tier
     * would blink off the UI every refresh interval.
     */
    const applyAccountSwitchSupport = Effect.fn("applyAccountSwitchSupport")(function* (
      provider: ServerProvider,
    ) {
      const instance = yield* instanceRegistry
        .getInstance(provider.instanceId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (instance?.accountAuth === undefined) {
        const { supportsAccountSwitch: _supportsAccountSwitch, ...rest } = provider;
        return rest;
      }
      return { ...provider, supportsAccountSwitch: true };
    });

    const applyVolatileProviderState = Effect.fn("applyVolatileProviderState")(function* (
      provider: ServerProvider,
    ) {
      const actions = (yield* Ref.get(maintenanceActionStatesRef)).get(provider.instanceId);
      return withProviderSignInCommand(
        yield* applyAccountSwitchSupport(withMaintenanceActionStates(provider, actions)),
      );
    });

    const saveAccountHistory = accountHistorySaveLock
      .withPermits(1)(
        Effect.gen(function* () {
          const { accountHistory } = yield* Ref.get(registryStateRef);
          if (accountHistory === (yield* Ref.get(savedAccountHistoryRef))) return;
          yield* writeProviderAccountHistory(accountHistoryPath, accountHistory);
          yield* Ref.set(savedAccountHistoryRef, accountHistory);
        }),
      )
      .pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.catch((error) =>
          Effect.logWarning("provider account history could not be saved", { error }),
        ),
      );

    /**
     * Applies one change to the current providers, then persists and publishes
     * what came out of it. `change` sees the state as it is at that moment, so
     * it can't write back a provider that has moved on since it was read.
     */
    const commitProviders = Effect.fn("commitProviders")(function* (
      change: (state: RegistryState) => {
        readonly updated: ReadonlyArray<ServerProvider>;
        readonly accountHistory: ProviderAccountHistory;
      },
      options?: {
        readonly publish?: boolean;
        readonly persist?: boolean;
      },
    ) {
      const [previousProviders, providers, providersToPersist] = yield* Ref.modify(
        registryStateRef,
        (state) => {
          const { updated, accountHistory } = change(state);
          const byInstance = new Map(
            state.providers.map((provider) => [snapshotInstanceKey(provider), provider] as const),
          );
          const updatedKeys = new Set(updated.map(snapshotInstanceKey));
          for (const provider of updated) {
            byInstance.set(
              snapshotInstanceKey(provider),
              withProviderAccountHistory(accountHistory, provider),
            );
          }
          const providers = orderProviderSnapshots([...byInstance.values()]);
          const providersToPersist = providers.filter((provider) =>
            updatedKeys.has(snapshotInstanceKey(provider)),
          );
          return [
            [state.providers, providers, providersToPersist] as const,
            { providers, accountHistory },
          ];
        },
      );

      if (haveProvidersChanged(previousProviders, providers)) {
        if (options?.persist !== false) {
          yield* Effect.forEach(providersToPersist, persistProvider, {
            concurrency: "unbounded",
            discard: true,
          });
        }
        if (options?.publish !== false) {
          yield* PubSub.publish(changesPubSub, providers);
        }
      }

      return providers;
    });

    const mergeUsageAwareSnapshot = (
      previous: ServerProvider | undefined,
      provider: ServerProvider,
      usageTracks: ReadonlyMap<ProviderInstanceId, ClaudeUsageTrack>,
    ): ServerProvider => {
      const reset = usageTracks.get(snapshotInstanceKey(provider))?.reset;
      const windowsJustReset = isFirstReadingAfterReset(
        reset?.at,
        previous?.accountUsageReportedAt,
        provider.accountUsageReportedAt,
      )
        ? reset?.windows
        : undefined;
      return mergeProviderSnapshot(previous, provider, {
        claudeUsage: windowsJustReset === "all" ? "replace" : (windowsJustReset ?? "higher"),
      });
    };

    const upsertProviders = Effect.fn("upsertProviders")(function* (
      nextProviders: ReadonlyArray<ServerProvider>,
      options?: {
        readonly publish?: boolean;
        readonly persist?: boolean;
        readonly replace?: boolean;
        /** These come from the providers' own checks, which say who is signed in. */
        readonly checked?: boolean;
      },
    ) {
      const nextProvidersWithUpdateState = yield* Effect.forEach(
        nextProviders,
        applyVolatileProviderState,
        {
          concurrency: "unbounded",
        },
      );
      const usageTracks = yield* Ref.get(usageTracksRef);
      return yield* commitProviders((state) => {
        let accountHistory = state.accountHistory;
        const updated = nextProvidersWithUpdateState.map((provider) => {
          if (options?.replace === true) return provider;
          const previous = state.providers.find(
            (candidate) => candidate.instanceId === provider.instanceId,
          );
          const merged = mergeUsageAwareSnapshot(previous, provider, usageTracks);
          if (options?.checked === true) {
            accountHistory = observeProviderAccount(accountHistory, provider, merged);
          }
          return merged;
        });
        return { updated, accountHistory };
      }, options);
    });

    /**
     * Checks a Claude driver's own reading for a reset that was used outside
     * Solla Code. Driver snapshots carry full reads only; running turns report
     * through `recordAccountUsage` and never count as evidence.
     */
    const trackUsageRead = Effect.fn("trackUsageRead")(function* (provider: ServerProvider) {
      if (provider.driver !== ProviderDriverKind.make("claudeAgent")) return;
      const readAt = Date.parse(provider.accountUsageReportedAt ?? "");
      if (provider.accountUsage === undefined || !Number.isFinite(readAt)) return;
      const shown = (yield* getProviders).find(
        (candidate) => candidate.instanceId === provider.instanceId,
      );
      if (shown?.accountUsage === undefined) return;
      const sameAccount = sameSignedInAccount(shown, provider);
      // The merge drops a read older than the shown one, so it can't confirm anything.
      if (sameAccount && Date.parse(shown.accountUsageReportedAt ?? "") > readAt) return;
      yield* Ref.update(usageTracksRef, (current) => {
        const track = current.get(provider.instanceId) ?? {};
        const { low: _otherAccount, ...resetOnly } = track;
        const next = sameAccount
          ? trackClaudeFullRead(track, shown.accountUsage, provider.accountUsage, readAt)
          : resetOnly;
        return next === track ? current : new Map(current).set(provider.instanceId, next);
      });
    });

    /** Takes a driver's own snapshot. Live usage reports go through `recordAccountUsage`. */
    const syncProvider = Effect.fn("syncProvider")(function* (
      provider: ServerProvider,
      options?: {
        readonly publish?: boolean;
      },
    ) {
      yield* trackUsageRead(provider);
      const providers = yield* upsertProviders([provider], { ...options, checked: true });
      yield* saveAccountHistory;
      return providers;
    });

    const setProviderMaintenanceActionState = Effect.fn("setProviderMaintenanceActionState")(
      function* (input: {
        readonly instanceId: ProviderInstanceId;
        readonly action: ProviderMaintenanceActionKind;
        readonly state: ServerProviderUpdateState | null;
      }) {
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const previousActions = previous.get(input.instanceId);
          const nextActions = { ...previousActions };
          if (input.state === null || input.state.status === "idle") {
            delete nextActions[input.action];
          } else {
            nextActions[input.action] = input.state;
          }

          const next = new Map(previous);
          if (Object.keys(nextActions).length === 0) {
            next.delete(input.instanceId);
          } else {
            next.set(input.instanceId, nextActions);
          }
          return next;
        });

        const actions = (yield* Ref.get(maintenanceActionStatesRef)).get(input.instanceId);
        return yield* commitProviders(
          (state) => ({
            updated: state.providers
              .filter((provider) => provider.instanceId === input.instanceId)
              .map((provider) => withMaintenanceActionStates(provider, actions)),
            accountHistory: state.accountHistory,
          }),
          { persist: false },
        );
      },
    );

    const refreshOneSource = Effect.fn("refreshOneSource")(function* (
      providerSource: ProviderSnapshotSource,
    ) {
      return yield* providerSource.refresh.pipe(
        Effect.flatMap((nextProvider) =>
          correlateSnapshotWithSource(providerSource, nextProvider).pipe(
            Effect.flatMap(syncProvider),
          ),
        ),
      );
    });

    const refreshAll = Effect.fn("refreshAll")(function* () {
      const sources = yield* getLiveSources;
      return yield* Effect.forEach(sources, (source) => refreshOneSource(source), {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.andThen(getProviders));
    });

    const refresh = Effect.fn("refresh")(function* (provider?: ProviderDriverKind) {
      if (provider === undefined) {
        return yield* refreshAll();
      }
      // Kind-scoped refreshes target the default instance for that driver.
      const defaultInstanceId = defaultInstanceIdForDriver(provider);
      const sources = yield* getLiveSources;
      const providerSource = sources.find(
        (candidate) => candidate.instanceId === defaultInstanceId,
      );
      if (!providerSource) {
        return yield* getProviders;
      }
      return yield* refreshOneSource(providerSource);
    });

    // A reconnect may end before its CLI probe does. Let the registry own
    // that work so the next subscriber can receive the same status push.
    const registryScope = yield* Effect.scope;
    const connecting = new Set<ProviderInstanceId>();
    const refreshConnectingCodex = Effect.fn("refreshConnectingCodex")(function* (
      source: ProviderSnapshotSource,
    ) {
      if (connecting.has(source.instanceId)) return;
      connecting.add(source.instanceId);
      const probe = yield* refreshOneSource(source).pipe(
        Effect.ensuring(Effect.sync(() => connecting.delete(source.instanceId))),
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(registryScope),
      );
      yield* Fiber.await(probe);
    });
    const refreshStale = Effect.fn("refreshStale")(function* (maxAgeMs: number, onConnect = false) {
      const nowMs = yield* Clock.currentTimeMillis;
      const providers = yield* getProviders;
      const sources = yield* getLiveSources;
      const stale = sources.filter((source) => {
        const provider = providers.find((candidate) => candidate.instanceId === source.instanceId);
        if (provider === undefined) return true;
        if (!provider.enabled) return false;
        if (onConnect && source.driverKind === ProviderDriverKind.make("codex")) {
          return true;
        }
        const checkedAtMs = Date.parse(provider.checkedAt);
        return !Number.isFinite(checkedAtMs) || nowMs - checkedAtMs >= maxAgeMs;
      });
      const check = (source: ProviderSnapshotSource) =>
        onConnect && source.driverKind === ProviderDriverKind.make("codex")
          ? refreshConnectingCodex(source)
          : refreshOneSource(source).pipe(Effect.asVoid);
      yield* Effect.forEach(stale, check, {
        concurrency: "unbounded",
        discard: true,
      });
      return yield* getProviders;
    });

    const refreshInstance = Effect.fn("refreshInstance")(function* (
      instanceId: ProviderInstanceId,
    ) {
      const sources = yield* getLiveSources;
      const providerSource = sources.find((candidate) => candidate.instanceId === instanceId);
      if (!providerSource) {
        return yield* getProviders;
      }
      return yield* refreshOneSource(providerSource);
    });

    const consumeUsageReset = Effect.fn("consumeUsageReset")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly creditId?: string | undefined;
      readonly idempotencyKey: string;
    }): Effect.fn.Return<ProviderUsageResetOutcome, ProviderUsageResetError> {
      const instance = yield* instanceRegistry.getInstance(input.instanceId);
      if (!instance) {
        return yield* new ProviderUsageResetError({
          instanceId: input.instanceId,
          reason: "This provider instance is no longer available.",
        });
      }
      if (!instance.usageReset) {
        return yield* new ProviderUsageResetError({
          instanceId: input.instanceId,
          reason: "This provider does not expose redeemable usage resets.",
        });
      }
      const outcome = yield* instance.usageReset
        .consume({
          idempotencyKey: input.idempotencyKey,
          ...(input.creditId ? { creditId: input.creditId } : {}),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProviderUsageResetError({
                instanceId: input.instanceId,
                reason: "The provider rejected the usage reset request.",
                cause,
              }),
          ),
        );
      if (outcome === "reset") yield* noteUsageReset(input.instanceId);
      return outcome;
    });

    const noteUsageReset = Effect.fn("noteUsageReset")(function* (instanceId: ProviderInstanceId) {
      const now = yield* Clock.currentTimeMillis;
      yield* Ref.update(usageTracksRef, (current) =>
        new Map(current).set(instanceId, { reset: { at: now, windows: "all" } }),
      );
    });

    const applyUsageResetNotice = Effect.fn("applyUsageResetNotice")(function* (input: {
      readonly driver: ProviderDriverKind;
      readonly email: string | null;
    }) {
      const email = input.email?.trim().toLocaleLowerCase() || null;
      const matching = (yield* getProviders).filter(
        (provider) =>
          provider.enabled &&
          provider.driver === input.driver &&
          provider.auth.status === "authenticated" &&
          (email === null || provider.auth.email?.trim().toLocaleLowerCase() === email),
      );
      yield* Effect.forEach(
        matching,
        (provider) =>
          noteUsageReset(provider.instanceId).pipe(
            Effect.andThen(refreshInstance(provider.instanceId)),
          ),
        { concurrency: "unbounded", discard: true },
      );
      return matching.map((provider) => provider.instanceId);
    });

    const recordAccountUsage = Effect.fn("recordAccountUsage")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly driver: ProviderDriverKind;
      readonly accountUsage: unknown;
      readonly reportedAt: string;
      readonly turnStartedAt?: string | undefined;
    }) {
      // Codex emits both account-wide and model-specific rate-limit events.
      // The provider card is account-wide state; recording a model bucket here
      // overwrites that state until the next health refresh and makes usage
      // appear to reset.
      if (
        input.driver === ProviderDriverKind.make("codex") &&
        isCodexModelScopedUsage(input.accountUsage)
      ) {
        return yield* getProviders;
      }

      const usageTracks = yield* Ref.get(usageTracksRef);
      const reset = usageTracks.get(input.instanceId)?.reset;
      const reportedAtMs = Date.parse(input.reportedAt);
      // Just after a reset, a turn that started before it can still report the
      // old figure, so for a short while a live report may only lower the
      // windows that were reset.
      const hold: ClaudeUsageHold =
        reset !== undefined &&
        Number.isFinite(reportedAtMs) &&
        reportedAtMs - reset.at < CLAUDE_USAGE_RESET_GRACE_MS
          ? reset.windows === "all"
            ? "lower"
            : reset.windows
          : "higher";
      return yield* commitProviders((state) => {
        const provider = state.providers.find(
          (candidate) => candidate.instanceId === input.instanceId,
        );
        if (
          provider?.driver !== input.driver ||
          usageReportPredatesAccount(provider.accountSince, input.turnStartedAt)
        ) {
          return { updated: [], accountHistory: state.accountHistory };
        }
        const merged = mergeUsageAwareSnapshot(
          provider,
          {
            ...provider,
            accountUsage: mergeClaudeLiveUsage(
              input.driver,
              provider.accountUsage,
              input.accountUsage,
              hold,
            ),
            accountUsageReportedAt: input.reportedAt,
          },
          usageTracks,
        );
        return {
          updated: [merged],
          accountHistory: noteLiveAccountUsage(state.accountHistory, merged, input.turnStartedAt),
        };
      });
    });

    /**
     * Changes the saved past accounts. The file is written first, so a change
     * that can't be saved is refused instead of undoing itself at a restart.
     */
    const changeAccountHistory = Effect.fn("changeAccountHistory")(
      function* (change: (state: RegistryState) => ProviderAccountHistory) {
        const state = yield* Ref.get(registryStateRef);
        const planned = change(state);
        if (planned === state.accountHistory) return;
        yield* writeProviderAccountHistory(accountHistoryPath, planned).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.mapError(
            (cause) =>
              new ProviderAccountHistoryError({
                reason: "The account history could not be saved on this computer.",
                cause,
              }),
          ),
        );
        yield* Ref.set(savedAccountHistoryRef, planned);
        yield* commitProviders(
          (latest) => ({ updated: latest.providers, accountHistory: change(latest) }),
          { persist: false },
        );
      },
      accountHistorySaveLock.withPermits(1),
      Effect.uninterruptible,
    );

    const forgetAccount = (input: {
      readonly instanceId: ProviderInstanceId;
      readonly accountId: string;
    }) =>
      changeAccountHistory((state) =>
        forgetPastAccount(state.accountHistory, input.instanceId, input.accountId),
      );

    const importAccountHistory = Effect.fn("importAccountHistory")(function* (
      accounts: ReadonlyArray<ProviderAccountHistoryImportEntry>,
    ) {
      const now = yield* DateTime.now;
      yield* changeAccountHistory((state) =>
        importPastAccounts(state.accountHistory, accounts, state.providers, now),
      );
    });

    const getProviderMaintenanceCapabilitiesForInstance = Effect.fn(
      "getProviderMaintenanceCapabilitiesForInstance",
    )(function* (instanceId: ProviderInstanceId, provider: ProviderDriverKind) {
      const instance = Array.from((yield* Ref.get(liveSubsRef)).values()).find(
        (candidate) => candidate.instanceId === instanceId,
      );
      const capabilities =
        instance?.snapshot.maintenanceCapabilities ??
        makeManualProviderMaintenanceCapabilities(provider);
      // The instance resolved these when it was created. The CLI may have been
      // installed, moved or removed since, so ask the host again.
      return capabilities.refresh ? yield* capabilities.refresh : capabilities;
    });

    /**
     * Diff the aggregator's live-source set against the current
     * `ProviderInstanceRegistry` and:
     *   - subscribe to each newly-added or rebuilt instance's
     *     `streamChanges` (so periodic + enrichment refreshes land in
     *     `registryStateRef`);
     *   - read each newly-added/rebuilt instance's current snapshot after
     *     subscribing, closing the race with its independently-running
     *     background startup probe;
     *   - prune `registryStateRef` of instances that no longer exist.
     *
     * Provider refreshes are owned by each managed provider and never run
     * on this layer's construction path. Consumers see cached or pending
     * snapshots immediately, then receive live probe results through the
     * already-attached change stream.
     *
     * Per-instance subscription fibers are not tracked explicitly. When
     * a rebuilt instance's old child scope closes, its PubSub shuts
     * down and our `Stream.runForEach` fiber exits naturally.
     */
    const syncLiveSources = syncSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const instances = yield* instanceRegistry.listInstances;
        const unavailableProviders = yield* instanceRegistry.listUnavailable;
        const nextByInstance = new Map<ProviderInstanceId, ProviderInstance>(
          instances.map((instance) => [instance.instanceId, instance] as const),
        );
        const knownInstanceIds = new Set<ProviderInstanceId>(nextByInstance.keys());
        for (const provider of unavailableProviders) {
          knownInstanceIds.add(snapshotInstanceKey(provider));
        }
        const previousSubs = yield* Ref.get(liveSubsRef);

        // Carry over subscriptions for instances whose identity is
        // unchanged (reconcile treated them as no-op). Instances that
        // disappeared, or were rebuilt with a different reference,
        // fall through to the "newly-added" branch below.
        const carriedOver = new Map<ProviderInstanceId, ProviderInstance>();
        for (const [instanceId, previousInstance] of previousSubs) {
          const nextInstance = nextByInstance.get(instanceId);
          if (nextInstance !== undefined && nextInstance === previousInstance) {
            carriedOver.set(instanceId, previousInstance);
          }
        }

        // Collect new/rebuilt instances in `nextByInstance` insertion
        // order (which preserves settings-author order).
        const newlyAdded: Array<readonly [ProviderInstanceId, ProviderInstance]> = [];
        for (const [instanceId, instance] of nextByInstance) {
          if (carriedOver.has(instanceId)) {
            continue;
          }
          newlyAdded.push([instanceId, instance] as const);
        }

        // Fork long-lived subscriptions to each new/rebuilt instance's
        // change stream before reading its current snapshot. If the
        // driver's own initial probe finishes during this sync, either
        // the current read or the active subscriber observes the result.
        for (const [, instance] of newlyAdded) {
          const source = buildSnapshotSource(instance);
          yield* Stream.runForEach(source.streamChanges, (provider) =>
            correlateSnapshotWithSource(source, provider).pipe(Effect.flatMap(syncProvider)),
          ).pipe(Effect.forkScoped);
        }
        yield* Effect.yieldNow;

        // Snapshot current state without starting a probe. Managed providers
        // launch their startup refresh independently, so this closes the
        // subscription race without putting external work on the registry
        // or HTTP server construction path.
        yield* Effect.forEach(
          newlyAdded,
          ([, instance]) =>
            Effect.gen(function* () {
              const source = buildSnapshotSource(instance);
              const provider = yield* source.getSnapshot;
              yield* correlateSnapshotWithSource(source, provider).pipe(
                Effect.flatMap(syncProvider),
              );
            }).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: "unbounded", discard: true },
        );
        yield* upsertProviders(unavailableProviders, {
          persist: false,
          replace: true,
        });

        const nextSubs = new Map(carriedOver);
        for (const [instanceId, instance] of newlyAdded) {
          nextSubs.set(instanceId, instance);
        }
        yield* Ref.set(liveSubsRef, nextSubs);

        // Drop aggregator state for instances that have disappeared —
        // otherwise the UI would keep rendering ghosts.
        const [previousProviders, providers] = yield* Ref.modify(registryStateRef, (state) => {
          const providers = orderProviderSnapshots(
            state.providers.filter((provider) =>
              knownInstanceIds.has(snapshotInstanceKey(provider)),
            ),
          );
          return [[state.providers, providers] as const, { ...state, providers }];
        });
        if (haveProvidersChanged(previousProviders, providers)) {
          yield* PubSub.publish(changesPubSub, providers);
        }
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const next = new Map(previous);
          for (const instanceId of previous.keys()) {
            if (!knownInstanceIds.has(instanceId)) {
              next.delete(instanceId);
            }
          }
          return next;
        });
      }),
    );
    const syncLiveSourcesAndContinue = syncLiveSources.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logError(
          "provider registry instance sync failed; keeping subscription alive",
          {
            cause: Cause.pretty(cause),
          },
        );
      }),
    );

    // The status cache is about to be overwritten with pending snapshots, which
    // don't say who was signed in.
    yield* saveAccountHistory;
    // Seed `registryStateRef` with the boot-time fallback snapshots so
    // consumers calling `getProviders` immediately after layer build see
    // a populated list — even before the first `syncLiveSources` refresh
    // resolves. Cached snapshots (already in `registryStateRef`) merge with
    // these via `upsertProviders` so on-disk state wins where present
    // and pending fallbacks fill the gaps.
    yield* upsertProviders(fallbackProviders, { publish: false });
    // Subscribe to registry mutations BEFORE running the initial sync.
    // `subscribeChanges` acquires the dequeue synchronously in this
    // fibre; the subscription is active the instant this `yield*`
    // returns. Forking the consumer loop later cannot lose a publish
    // because no publish can reach a not-yet-subscribed dequeue.
    //
    // (Contrast with the pre-fix code that did
    // `Stream.runForEach(instanceRegistry.streamChanges, …).pipe(Effect.forkScoped)`.
    // `Stream.fromPubSub` defers `PubSub.subscribe` to stream start,
    // and `forkScoped` only schedules the fibre — so a reconcile that
    // published between "fibre scheduled" and "fibre starts running"
    // was dropped, which made any settings change that replaced an
    // instance never propagate to the aggregator's `registryStateRef`.)
    // Subscribe to registry mutations BEFORE running the initial sync.
    // `subscribeChanges` acquires the `PubSub.Subscription` synchronously
    // in this fibre; the subscription is registered with the PubSub the
    // instant this `yield*` returns, so any subsequent publish is
    // buffered in the subscription regardless of when the consumer
    // fibre below actually starts running.
    //
    // (Contrast with the pre-fix code that did
    // `Stream.runForEach(instanceRegistry.streamChanges, …).pipe(Effect.forkScoped)`.
    // `instanceRegistry.streamChanges` is `Stream.fromPubSub(changes)`,
    // which defers `PubSub.subscribe` to stream start. `forkScoped` only
    // schedules the consumer fibre — so a reconcile that published
    // between "fibre scheduled" and "fibre starts running + subscribes"
    // was dropped, which made any settings change that replaced an
    // instance never propagate to the aggregator's `registryStateRef`.)
    const instanceChanges = yield* instanceRegistry.subscribeChanges;
    // Initial sync attaches subscriptions and snapshots current state for
    // every instance present at boot. Provider probes are already running in
    // their managed background fibers and never block this layer.
    yield* syncLiveSources;
    // React to registry mutations — instance added / removed / rebuilt.
    // `Stream.fromSubscription` builds a stream over the pre-acquired
    // subscription rather than subscribing on stream start, which is
    // what closes the race.
    yield* Stream.runForEach(
      Stream.fromSubscription(instanceChanges),
      () => syncLiveSourcesAndContinue,
    ).pipe(Effect.forkScoped);

    const recoverRefreshFailure = Effect.fn("recoverRefreshFailure")(function* (
      cause: Cause.Cause<unknown>,
    ) {
      if (Cause.hasInterruptsOnly(cause)) {
        return yield* Effect.interrupt;
      }
      yield* Effect.logError("provider registry refresh failed; preserving cached providers", {
        cause: Cause.pretty(cause),
      });
      return yield* getProviders;
    });

    return {
      getProviders,
      refresh: (provider?: ProviderDriverKind) =>
        refresh(provider).pipe(Effect.catchCause(recoverRefreshFailure)),
      refreshInstance: (instanceId: ProviderInstanceId) =>
        refreshInstance(instanceId).pipe(Effect.catchCause(recoverRefreshFailure)),
      refreshStale: (maxAgeMs: number, options) =>
        refreshStale(maxAgeMs, options?.onConnect).pipe(Effect.catchCause(recoverRefreshFailure)),
      consumeUsageReset,
      applyUsageResetNotice,
      recordAccountUsage,
      forgetPastAccount: forgetAccount,
      importAccountHistory,
      getProviderMaintenanceCapabilitiesForInstance,
      setProviderMaintenanceActionState,
      get streamChanges() {
        return Stream.fromPubSub(changesPubSub);
      },
      get subscribeChanges() {
        return PubSub.subscribe(changesPubSub).pipe(Effect.map(Stream.fromSubscription));
      },
    } satisfies ProviderRegistryShape;
  }),
);
