/**
 * SharedBackendService — server-side service contract for Solla Code's app-wide
 * Shared Backend Chat Mode.
 *
 * Exposes live pool/queue status snapshots, reactive status subscriptions,
 * dynamic concurrency scaling, and graceful pool drain/rotation controls.
 *
 * @module provider/Services/SharedBackendService
 */
import type {
  SharedBackendError,
  SharedBackendRotatePoolInput,
  SharedBackendSetConcurrencyInput,
  SharedBackendStatusSnapshot,
  SharedBackendStopPoolInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

export interface SharedBackendServiceShape {
  /** Read the current live Shared Backend status snapshot. */
  readonly getStatus: Effect.Effect<SharedBackendStatusSnapshot, SharedBackendError>;

  /**
   * Acquire a live subscription synchronously before reading the latest
   * snapshot so status changes emitted concurrently are never dropped.
   */
  readonly subscribe: Effect.Effect<
    {
      readonly latest: SharedBackendStatusSnapshot;
      readonly changes: Stream.Stream<SharedBackendStatusSnapshot>;
    },
    SharedBackendError,
    Scope.Scope
  >;

  /**
   * Update global or per-instance `maxActiveThreads` live, persisting the
   * change in `ServerSettingsService` and publishing the updated snapshot.
   */
  readonly setConcurrency: (
    input: SharedBackendSetConcurrencyInput,
  ) => Effect.Effect<SharedBackendStatusSnapshot, SharedBackendError>;

  /**
   * Gracefully drain and rotate one pool, all pools for an instance, or all
   * active pools when neither selector is supplied.
   */
  readonly rotatePool: (
    input: SharedBackendRotatePoolInput,
  ) => Effect.Effect<SharedBackendStatusSnapshot, SharedBackendError>;

  /**
   * Gracefully drain and stop one pool, all pools for an instance, or all
   * active pools when neither selector is supplied.
   */
  readonly stopPool: (
    input: SharedBackendStopPoolInput,
  ) => Effect.Effect<SharedBackendStatusSnapshot, SharedBackendError>;
}

export class SharedBackendService extends Context.Service<
  SharedBackendService,
  SharedBackendServiceShape
>()("t3/provider/Services/SharedBackendService") {}
