import type {
  ProviderInstanceId,
  ProviderRuntimeEvent,
  ServerSettings,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";

import { ProviderAdapterSessionClosedError, type ProviderAdapterError } from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";

type Adapter = ProviderAdapterShape<ProviderAdapterError>;

type Wakeup = Deferred.Deferred<void, ProviderAdapterSessionClosedError>;

interface Admission {
  readonly threadId: ThreadId;
  ready?: Wakeup;
  turnId?: TurnId;
  earlyCompletions?: Set<TurnId>;
}

/**
 * One worker per provider instance. The queue contains only wakeups. The caller
 * retains its session, prompt, context and cancellation scope while suspended.
 * Native events pass through the adapter's existing single subscription.
 */
export function makeProviderTurnWorker(adapter: Adapter, instanceId: ProviderInstanceId) {
  const active = new Map<ThreadId, Admission>();
  const waiting = new Map<ThreadId, Admission & { ready: Wakeup }>();
  let limit = Infinity;
  let closed = false;

  function reserve(threadId: ThreadId): Admission {
    if (active.size < limit) {
      const entry = { threadId };
      active.set(threadId, entry);
      return entry;
    }
    const entry = {
      threadId,
      ready: Deferred.makeUnsafe<void, ProviderAdapterSessionClosedError>(),
    };
    waiting.set(threadId, entry);
    return entry;
  }

  function drain() {
    for (const [id, entry] of waiting) {
      if (closed || active.size >= limit) break;
      waiting.delete(id);
      active.set(id, entry);
      Deferred.doneUnsafe(entry.ready, Exit.void);
    }
  }

  function configure(settings: Pick<ServerSettings, "chatMode" | "sharedBackend">) {
    const { sharedBackend } = settings;
    limit =
      settings.chatMode === "standard"
        ? Infinity
        : (sharedBackend.instances[instanceId]?.maxActiveThreads ?? sharedBackend.maxActiveThreads);
    drain();
  }

  function cancelled(threadId: ThreadId) {
    return new ProviderAdapterSessionClosedError({ provider: adapter.provider, threadId });
  }

  function release(entry: Admission) {
    const id = entry.threadId;
    const pending = waiting.get(id);
    if (pending === entry) {
      waiting.delete(id);
      Deferred.doneUnsafe(pending.ready, Exit.fail(cancelled(id)));
    } else if (active.get(id) === entry) {
      active.delete(id);
      drain();
    }
  }

  // A limit change can wake a waiter just before Stop. Keep it cancellable
  // until the suspended caller has actually resumed.
  function cancelWait(id: ThreadId) {
    const entry = waiting.get(id) ?? active.get(id);
    if (!entry?.ready) return false;
    release(entry);
    return true;
  }

  function reset() {
    active.clear();
    for (const entry of waiting.values()) release(entry);
  }

  function observe(event: ProviderRuntimeEvent) {
    const entry = active.get(event.threadId);
    if (event.type === "session.exited") {
      const pending = waiting.get(event.threadId);
      if (pending) release(pending);
      if (entry) release(entry);
      return;
    }
    if (!entry || entry.ready || (event.type !== "turn.completed" && event.type !== "turn.aborted"))
      return;
    if (event.turnId === undefined || event.turnId === entry.turnId) {
      release(entry);
    } else if (entry.turnId === undefined) {
      // Some adapters finish before sendTurn resolves. Match the returned
      // id before releasing so a late predecessor cannot free this slot.
      (entry.earlyCompletions ??= new Set()).add(event.turnId);
    }
  }

  const withTurnAdmission: NonNullable<Adapter["withTurnAdmission"]> = (
    input,
    send,
    onCapacityWait,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { threadId } = input;
        if (closed) return yield* cancelled(threadId);
        const current = active.get(threadId);
        if (waiting.has(threadId) || current?.ready) return yield* cancelled(threadId);
        // Corrections enter the existing turn through its native steering path.
        if (input.liveSteerTarget !== undefined || current) return yield* restore(send);
        const entry = reserve(threadId);
        const { ready } = entry;
        const attempt = ready
          ? Effect.gen(function* () {
              if (onCapacityWait) {
                yield* onCapacityWait(limit).pipe(
                  Effect.andThen(Deferred.await(ready)),
                  Effect.ensuring(onCapacityWait(null)),
                );
              } else {
                yield* Deferred.await(ready);
              }
              if (active.get(threadId) !== entry) return yield* cancelled(threadId);
              delete entry.ready;
              return yield* send;
            })
          : send;
        return yield* restore(attempt).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (Exit.isFailure(exit)) {
                release(entry);
                return;
              }
              entry.turnId = exit.value.turn.turnId;
              if (entry.earlyCompletions?.has(entry.turnId)) release(entry);
              delete entry.earlyCompletions;
            }),
          ),
        );
      }),
    );

  const wrapped: Adapter = {
    ...adapter,
    withTurnAdmission,
    streamEvents: adapter.streamEvents.pipe(
      Stream.map((event) => {
        if (
          event.type === "turn.completed" ||
          event.type === "turn.aborted" ||
          event.type === "session.exited"
        ) {
          observe(event);
        }
        return event;
      }),
    ),
    startSession: (input) =>
      Effect.suspend(() => {
        if (closed) return Effect.fail(cancelled(input.threadId));
        // Starting a replacement must not deliver the old session's queued send
        // into it, even if the provider instance and thread id are unchanged.
        if (!adapter.capabilities.reusesExistingSession) {
          cancelWait(input.threadId);
        }
        return adapter.startSession(input);
      }),
    interruptTurn: (id, turnId) =>
      Effect.suspend(() => {
        if (turnId === undefined && cancelWait(id)) return Effect.void;
        return adapter.interruptTurn(id, turnId);
      }),
    stopSession: (id) =>
      Effect.suspend(() => {
        cancelWait(id);
        const entry = active.get(id);
        return adapter.stopSession(id).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (entry) release(entry);
            }),
          ),
        );
      }),
    stopAll: () => Effect.sync(reset).pipe(Effect.andThen(adapter.stopAll)),
  };
  return {
    adapter: wrapped,
    configure,
    close: () => {
      closed = true;
      reset();
    },
  };
}
