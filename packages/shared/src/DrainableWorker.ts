/**
 * DrainableWorker - A queue-based worker that exposes a `drain()` effect.
 *
 * Wraps the common `Queue.unbounded` + `Effect.forever` pattern and adds
 * a signal that resolves when the queue is empty **and** the current item
 * has finished processing. This lets tests replace timing-sensitive
 * `Effect.sleep` calls with deterministic `drain()`.
 *
 * @module DrainableWorker
 */
import * as Cause from "effect/Cause";
import * as Scope from "effect/Scope";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import * as TxQueue from "effect/TxQueue";
import * as TxRef from "effect/TxRef";

export interface DrainableWorker<A> {
  /**
   * Enqueue a work item and track it for `drain()`.
   *
   * This wraps `Queue.offer` so drain state is updated atomically with the
   * enqueue path instead of inferring it from queue internals.
   */
  readonly enqueue: (item: A) => Effect.Effect<void>;

  /**
   * Resolves when the queue is empty and the worker is idle (not processing).
   */
  readonly drain: Effect.Effect<void>;
}

/**
 * Create a drainable worker that processes items from an unbounded queue.
 *
 * The worker is forked into the current scope and will be interrupted when
 * the scope closes. A finalizer shuts down the queue and drops queued items,
 * so `drain` resolves after the scope closes instead of waiting on them.
 *
 * An item that fails or dies is logged and skipped; the worker keeps
 * processing later items and `drain` still resolves.
 *
 * @param process - The effect to run for each queued item.
 * @returns A `DrainableWorker` with `enqueue` and `drain`.
 */
export const makeDrainableWorker = <A, E, R>(
  process: (item: A) => Effect.Effect<void, E, R>,
): Effect.Effect<DrainableWorker<A>, never, Scope.Scope | R> =>
  Effect.gen(function* () {
    const outstanding = yield* TxRef.make(0);
    const queue = yield* Effect.acquireRelease(TxQueue.unbounded<A>(), (queue) =>
      // Uncount only the dropped items: an item still running uncounts itself,
      // even when a parallel scope closes it after this finalizer.
      TxQueue.clear(queue).pipe(
        Effect.flatMap((dropped) => TxRef.update(outstanding, (n) => n - dropped.length)),
        Effect.andThen(TxQueue.shutdown(queue)),
        Effect.tx,
      ),
    );

    yield* TxQueue.take(queue).pipe(
      Effect.flatMap((a) =>
        // `suspend` turns a `process` that throws while building its effect
        // into this item's defect instead of the loop's.
        Effect.suspend(() => process(a)).pipe(
          // Only the item's own failure, defect, or interruption lands here and
          // the loop continues; interrupting the worker fiber still stops it.
          // Callers treat an item that only interrupted itself as cancelled,
          // not failed.
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logError("DrainableWorker item failed", cause),
          ),
          Effect.ensuring(TxRef.update(outstanding, (n) => n - 1)),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );

    const drain: DrainableWorker<A>["drain"] = TxRef.get(outstanding).pipe(
      Effect.flatMap((n) => (n > 0 ? Effect.txRetry : Effect.void)),
      Effect.tx,
    );

    const enqueue = (element: A): Effect.Effect<boolean, never, never> =>
      TxQueue.offer(queue, element).pipe(
        // A shut-down queue refuses the item, so it is never processed.
        Effect.tap((offered) => (offered ? TxRef.update(outstanding, (n) => n + 1) : Effect.void)),
        Effect.tx,
      );

    return { enqueue, drain } satisfies DrainableWorker<A>;
  });

export interface KeyedDrainableWorker<K, A> {
  /** Enqueue work for `key`, creating a scoped per-key worker on demand. */
  readonly enqueue: (key: K, item: A) => Effect.Effect<void>;
  /** Immediately shut down and remove the worker for `key`, if active. */
  readonly closeKey: (key: K) => Effect.Effect<void>;
  /** Resolves once every currently active per-key worker has drained. */
  readonly drain: Effect.Effect<void>;
  /** Number of active per-key workers currently retained in memory. */
  readonly activeKeyCount: Effect.Effect<number>;
}

/**
 * Per-key serial drainable worker pool that forks each key's worker into a
 * dedicated child scope and closes + evicts it once its queue goes idle (or
 * immediately on `closeKey`), preventing unbounded fiber and TxQueue retention.
 */
export const makeKeyedDrainableWorker = <K, A, E, R>(
  process: (item: A) => Effect.Effect<void, E, R>,
): Effect.Effect<KeyedDrainableWorker<K, A>, never, Scope.Scope | R> =>
  Effect.gen(function* () {
    const parentScope = yield* Effect.scope;
    const context = yield* Effect.context<R>();
    const mapLock = yield* Semaphore.make(1);
    type Entry = {
      readonly worker: DrainableWorker<A>;
      readonly scope: Scope.Closeable;
      readonly incrementPending: () => void;
    };
    const entries = new Map<K, Entry>();

    const enqueue = (key: K, item: A): Effect.Effect<void> =>
      mapLock.withPermit(
        Effect.uninterruptible(
          Effect.gen(function* () {
            let entry = entries.get(key);
            if (!entry) {
              const childScope = yield* Scope.fork(parentScope);
              let pending = 0;
              let createdEntry: Entry | undefined;
              const worker = yield* makeDrainableWorker((workItem: A) =>
                Effect.suspend(() => process(workItem)).pipe(
                  // Any scoped work forked by `process` belongs to `parentScope`,
                  // not this ephemeral per-key worker's idle-evicted child scope.
                  Scope.provide(parentScope),
                  Effect.ensuring(
                    mapLock.withPermit(
                      Effect.suspend(() => {
                        pending -= 1;
                        if (pending === 0 && entries.get(key) === createdEntry) {
                          entries.delete(key);
                          return Scope.close(childScope, Exit.void).pipe(
                            Effect.forkIn(parentScope),
                            Effect.asVoid,
                          );
                        }
                        return Effect.void;
                      }),
                    ),
                  ),
                ),
              ).pipe(Scope.provide(childScope), Effect.provide(context));
              createdEntry = {
                worker,
                scope: childScope,
                incrementPending: () => {
                  pending += 1;
                },
              };
              entry = createdEntry;
              entries.set(key, entry);
            }
            entry.incrementPending();
            yield* entry.worker.enqueue(item);
          }),
        ),
      );

    const closeKey = (key: K): Effect.Effect<void> =>
      mapLock
        .withPermit(
          Effect.sync(() => {
            const existing = entries.get(key);
            if (!existing) return undefined;
            entries.delete(key);
            return existing.scope;
          }),
        )
        .pipe(Effect.flatMap((scope) => (scope ? Scope.close(scope, Exit.void) : Effect.void)));

    const drain: Effect.Effect<void> = mapLock
      .withPermit(Effect.sync(() => [...entries.values()]))
      .pipe(
        Effect.flatMap((active) =>
          active.length === 0
            ? Effect.void
            : Effect.forEach(active, (entry) => entry.worker.drain, {
                concurrency: "unbounded",
                discard: true,
              }),
        ),
      );

    const activeKeyCount = mapLock.withPermit(Effect.sync(() => entries.size));

    return { enqueue, closeKey, drain, activeKeyCount } satisfies KeyedDrainableWorker<K, A>;
  });
