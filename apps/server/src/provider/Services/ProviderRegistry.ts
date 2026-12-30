/**
 * ProviderRegistry - Provider snapshot service.
 *
 * Owns provider install/auth/version/model snapshots and exposes the latest
 * provider state to transport layers.
 *
 * @module ProviderRegistry
 */
import type {
  ProviderAccountHistoryError,
  ProviderAccountHistoryImportEntry,
  ProviderInstanceId,
  ProviderDriverKind,
  ProviderUsageResetError,
  ProviderUsageResetOutcome,
  ServerProvider,
  ServerProviderUpdateState,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type { ProviderMaintenanceCapabilities } from "../providerMaintenance.ts";

export type ProviderMaintenanceActionKind = "update" | "install" | "uninstall";

export interface ProviderRegistryShape {
  /**
   * Read the latest provider snapshots for every configured instance.
   * Multiple snapshots may share the same `provider` kind (multiple
   * instances of the same driver) and disambiguate via `instanceId`.
   */
  readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;

  /**
   * Refresh all providers, or the default instance of the specified
   * kind when supplied.
   *
   * Retained for back-compat with legacy call sites (WS refresh RPC,
   * orchestration metrics). New code should prefer `refreshInstance`.
   *
   * @deprecated prefer `refreshInstance` for new call sites.
   */
  readonly refresh: (provider?: ProviderDriverKind) => Effect.Effect<ReadonlyArray<ServerProvider>>;

  /**
   * Refresh the specific configured instance. Returns the updated snapshot
   * list. When the instance id is unknown the call resolves with the
   * currently cached list (no error) — matching the legacy `refresh` shim
   * behaviour so transport layers don't have to special-case unknowns.
   */
  readonly refreshInstance: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

  /**
   * Refresh only the enabled instances whose last check is at least
   * `maxAgeMs` old. A connecting client asks for this instead of `refresh`,
   * so a client that reconnects in a loop cannot re-probe every provider
   * CLI each time. On connect, also rediscover enabled Codex catalogs.
   */
  readonly refreshStale: (
    maxAgeMs: number,
    options?: { readonly onConnect: boolean },
  ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

  readonly consumeUsageReset: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly creditId?: string | undefined;
    readonly idempotencyKey: string;
  }) => Effect.Effect<ProviderUsageResetOutcome, ProviderUsageResetError>;

  /**
   * Another computer used a usage reset for an account. Re-reads usage for
   * this server's signed-in instances of `driver` on that account (every one
   * when `email` is null) and lets their usage fall. Returns the instances.
   */
  readonly applyUsageResetNotice: (input: {
    readonly driver: ProviderDriverKind;
    readonly email: string | null;
  }) => Effect.Effect<ReadonlyArray<ProviderInstanceId>>;

  /**
   * Record an account-usage snapshot emitted by a live provider session.
   * Keeping this in the registry makes the latest quota state available to
   * every connected client instead of tying it to one thread's activity page.
   */
  readonly recordAccountUsage: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly accountUsage: unknown;
    readonly reportedAt: string;
    /** When the reporting turn began; says which account the usage is for. */
    readonly turnStartedAt?: string | undefined;
  }) => Effect.Effect<ReadonlyArray<ServerProvider>>;

  /**
   * Drop one past account from an instance's list. Forgets saved history only;
   * an account that is no longer listed is not an error.
   */
  readonly forgetPastAccount: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly accountId: string;
  }) => Effect.Effect<void, ProviderAccountHistoryError>;

  /** Add the past accounts a browser saved before this host kept them. */
  readonly importAccountHistory: (
    accounts: ReadonlyArray<ProviderAccountHistoryImportEntry>,
  ) => Effect.Effect<void, ProviderAccountHistoryError>;

  /**
   * Resolve the maintenance capabilities owned by one live provider instance.
   * Falls back to manual-only capabilities when the instance is not live.
   */
  readonly getProviderMaintenanceCapabilitiesForInstance: (
    instanceId: ProviderInstanceId,
    provider: ProviderDriverKind,
  ) => Effect.Effect<ProviderMaintenanceCapabilities>;

  /**
   * Apply volatile maintenance-action state to one configured instance.
   * This state is never persisted to disk. Update actions project onto
   * `ServerProvider.updateState` and install actions onto
   * `ServerProvider.installState`; further actions can extend this action
   * map without adding driver-scoped APIs.
   */
  readonly setProviderMaintenanceActionState: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly action: ProviderMaintenanceActionKind;
    readonly state: ServerProviderUpdateState | null;
  }) => Effect.Effect<ReadonlyArray<ServerProvider>>;

  /**
   * Stream of provider snapshot updates — one emission per aggregated
   * change. The array contains the full current state.
   */
  readonly streamChanges: Stream.Stream<ReadonlyArray<ServerProvider>>;

  /**
   * Acquire the provider-change subscription before reading a snapshot.
   * Consumers that build a snapshot-then-live stream must use this form so a
   * refresh published during the handoff is buffered instead of being lost.
   */
  readonly subscribeChanges: Effect.Effect<
    Stream.Stream<ReadonlyArray<ServerProvider>>,
    never,
    Scope.Scope
  >;
}

export class ProviderRegistry extends Context.Service<ProviderRegistry, ProviderRegistryShape>()(
  "t3/provider/Services/ProviderRegistry",
) {}
