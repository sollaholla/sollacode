import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";

interface KeyedSemaphoreEntry {
  readonly semaphore: Semaphore.Semaphore;
  waiters: number;
}

export interface KeyedSemaphore<Key> {
  readonly withPermit: <A, E, R>(
    key: Key,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly size: Effect.Effect<number>;
}

/**
 * Ref-counted per-key mutex that evicts idle entries as soon as the last waiter
 * releases its permit so long-lived servers do not accumulate unbounded locks.
 */
export const makeKeyedSemaphore = <Key>(): Effect.Effect<KeyedSemaphore<Key>> =>
  Effect.gen(function* () {
    const locksRef = yield* SynchronizedRef.make(new Map<Key, KeyedSemaphoreEntry>());

    const acquire = (key: Key) =>
      SynchronizedRef.modifyEffect(locksRef, (current) => {
        const existing = current.get(key);
        if (existing !== undefined) {
          existing.waiters += 1;
          return Effect.succeed([existing, current] as const);
        }
        return Semaphore.make(1).pipe(
          Effect.map((semaphore) => {
            const entry: KeyedSemaphoreEntry = { semaphore, waiters: 1 };
            const next = new Map(current);
            next.set(key, entry);
            return [entry, next] as const;
          }),
        );
      });

    const release = (key: Key, entry: KeyedSemaphoreEntry) =>
      SynchronizedRef.update(locksRef, (current) => {
        entry.waiters -= 1;
        if (entry.waiters > 0 || current.get(key) !== entry) {
          return current;
        }
        const next = new Map(current);
        next.delete(key);
        return next;
      });

    const withPermit: KeyedSemaphore<Key>["withPermit"] = (key, effect) =>
      Effect.acquireUseRelease(
        acquire(key),
        (entry) => entry.semaphore.withPermit(effect),
        (entry) => release(key, entry),
      );

    const size = SynchronizedRef.get(locksRef).pipe(Effect.map((map) => map.size));

    return { withPermit, size };
  });
