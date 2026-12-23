import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

/** How long a new subscriber waits for a fresh read before it is shown the last finished one. */
export const FRESH_READ_GRACE = Duration.millis(400);
/** Keys whose last result is remembered. The least recently read is dropped first. */
const MAX_REMEMBERED_READS = 16;

interface Entry<A, E> {
  running: Deferred.Deferred<A, E> | null;
  /** Requested while `running` was already under way, so it must start after it. */
  next: Deferred.Deferred<A, E> | null;
  latest: Option.Option<A>;
}

export interface SharedReads<K, A, E> {
  readonly read: (key: K) => Effect.Effect<A, E>;
  readonly initial: (key: K) => Stream.Stream<A, E>;
}

/**
 * Lets everyone watching the same thing share one expensive read.
 *
 * `read` never answers with a read that began before it was asked for, so a
 * change that lands mid-read is always picked up. Reads belong to `scope`, not
 * to whoever asked first: a client that drops its connection does not throw the
 * work away, and finds the result waiting when it comes back.
 */
export const makeSharedReads = <K, A, E>(
  load: (key: K) => Effect.Effect<A, E>,
  scope: Scope.Scope,
): SharedReads<K, A, E> => {
  const entries = new Map<K, Entry<A, E>>();

  const entryFor = (key: K): Entry<A, E> => {
    const entry = entries.get(key) ?? { running: null, next: null, latest: Option.none() };
    entries.delete(key);
    entries.set(key, entry);
    if (entries.size > MAX_REMEMBERED_READS) {
      for (const [oldKey, old] of entries) {
        if (old.running !== null || old === entry) continue;
        entries.delete(oldKey);
        break;
      }
    }
    return entry;
  };

  const drain = (key: K, entry: Entry<A, E>): Effect.Effect<void> =>
    Effect.suspend(() => {
      const current = entry.running;
      if (current === null) return Effect.void;
      return load(key).pipe(
        Effect.onExit((exit) => {
          if (Exit.isSuccess(exit)) entry.latest = Option.some(exit.value);
          entry.running = entry.next;
          entry.next = null;
          return Deferred.done(current, exit);
        }),
        Effect.exit,
        Effect.andThen(drain(key, entry)),
      );
    });

  const read: SharedReads<K, A, E>["read"] = (key) =>
    Effect.suspend(() => {
      const entry = entryFor(key);
      if (entry.running !== null) {
        entry.next ??= Deferred.makeUnsafe<A, E>();
        return Deferred.await(entry.next);
      }
      const started = Deferred.makeUnsafe<A, E>();
      entry.running = started;
      return drain(key, entry).pipe(
        // The server is stopping: let go of whoever still waits for a follow-up.
        Effect.onInterrupt(() =>
          entry.running === null ? Effect.void : Effect.asVoid(Deferred.interrupt(entry.running)),
        ),
        Effect.forkIn(scope),
        Effect.andThen(Deferred.await(started)),
      );
    });

  /**
   * The current value for a new subscriber. A slow read is preceded by the last
   * finished one, so a busy computer shows the previous state instead of nothing.
   */
  const initial: SharedReads<K, A, E>["initial"] = (key) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const underWay = entries.get(key)?.running ?? null;
        const fresh = yield* Effect.forkScoped(read(key));
        const quick = yield* Fiber.join(fresh).pipe(Effect.timeoutOption(FRESH_READ_GRACE));
        if (Option.isSome(quick)) return Stream.make(quick.value);
        const latest = entries.get(key)?.latest ?? Option.none();
        const rest = Stream.fromEffect(Fiber.join(fresh));
        if (Option.isSome(latest)) return Stream.concat(Stream.make(latest.value), rest);
        if (underWay === null) return rest;
        // Nothing has finished yet, but a read that began earlier ends sooner.
        const earlier = Deferred.await(underWay).pipe(
          Effect.map((value) => Stream.make(value)),
          Effect.orElseSucceed(() => Stream.empty),
        );
        return Stream.concat(Stream.unwrap(earlier), rest);
      }),
    );

  return { read, initial };
};

/**
 * Keeps a slowly computed number per key current without anyone waiting for it.
 * Only one refresh per key runs at a time. A request made meanwhile replaces
 * the one waiting, and `onChange` runs when the number differs from the last.
 */
export const makeBackgroundCounts = <K>(
  onChange: (key: K) => Effect.Effect<unknown>,
  scope: Scope.Scope,
) => {
  const counts = new Map<K, number>();
  /** Keys being refreshed, with the refresh to run after the current one. */
  const refreshing = new Map<K, Effect.Effect<number> | null>();

  const refresh = (key: K, count: Effect.Effect<number>): Effect.Effect<void> =>
    count.pipe(
      Effect.flatMap((value) => {
        const changed = value !== (counts.get(key) ?? 0);
        counts.set(key, value);
        return changed ? Effect.asVoid(onChange(key)) : Effect.void;
      }),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit)) refreshing.delete(key);
        }),
      ),
      Effect.andThen(
        Effect.suspend(() => {
          const next = refreshing.get(key) ?? null;
          if (next === null) {
            refreshing.delete(key);
            return Effect.void;
          }
          refreshing.set(key, null);
          return refresh(key, next);
        }),
      ),
    );

  /** The last known count (zero before the first), with a refresh on its way. */
  return (key: K, count: Effect.Effect<number>): Effect.Effect<number> =>
    Effect.suspend(() => {
      const known = counts.get(key) ?? 0;
      if (refreshing.has(key)) {
        refreshing.set(key, count);
        return Effect.succeed(known);
      }
      refreshing.set(key, null);
      return refresh(key, count).pipe(Effect.forkIn(scope), Effect.as(known));
    });
};
