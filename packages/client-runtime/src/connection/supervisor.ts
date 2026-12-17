import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";

import { RelayClientTracer } from "@t3tools/shared/relayTracing";

import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import { withForegroundConnectionProbeTimeout } from "./health.ts";
import {
  type ConnectionAttemptError,
  type ConnectionTarget,
  ConnectionTransientError,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as RpcSession from "../rpc/session.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import * as ConnectionSignalMailbox from "./signalMailbox.ts";

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;
const CONNECTION_ESTABLISHMENT_TIMEOUT = "15 seconds";
/**
 * A session that stayed up this long answered two heartbeats, so it was a
 * working connection that dropped, not a host that accepts and closes; its
 * loss retries after the first, shortest delay. At 30 s, each drop of a
 * socket living 10-30 s (common for a phone on cellular) doubled the next
 * wait, up to 16 s; a session closing sooner still escalates.
 */
const BACKOFF_RESET_AFTER_MS = 10_000;

interface SupervisorIntent {
  readonly desired: boolean;
  readonly network: NetworkStatus;
}

interface PendingRetryTrace {
  readonly previousAttempt: Tracer.Span;
  readonly failureCount: number;
  readonly delayMs: number;
  readonly reason: ConnectionAttemptError["reason"];
}

interface TracedAttemptFailure {
  readonly error: ConnectionAttemptError;
  readonly attemptSpan: Option.Option<Tracer.Span>;
}

type AttemptOutcome =
  | {
      readonly _tag: "Interrupted";
      readonly established: boolean;
      readonly stable: boolean;
    }
  | {
      readonly _tag: "Failure";
      readonly established: boolean;
      readonly stable: boolean;
      readonly failure: TracedAttemptFailure;
    };

type EstablishmentEvent =
  | {
      readonly _tag: "Completed";
      readonly exit: Exit.Exit<
        {
          readonly attemptSpan: Option.Option<Tracer.Span>;
          readonly lease: ConnectionDriver.EnvironmentConnectionLease;
        },
        TracedAttemptFailure
      >;
    }
  | { readonly _tag: "Interrupted" }
  | { readonly _tag: "TimedOut" };

function exitUnlessInterrupted<A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<Exit.Exit<A, E>, never, R> {
  return Effect.matchCauseEffect(effect, {
    onFailure: (cause) =>
      Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(Exit.failCause(cause)),
    onSuccess: (value) => Effect.succeed(Exit.succeed(value)),
  });
}

export interface EnvironmentSupervisorOptions {
  readonly initiallyDesired?: boolean;
}

function retryDelayMs(failureCount: number): number {
  return RETRY_DELAYS_MS[Math.min(failureCount, RETRY_DELAYS_MS.length - 1)] ?? 16_000;
}

function annotateTarget(target: ConnectionTarget) {
  return Effect.annotateCurrentSpan({
    "environment.id": target.environmentId,
    "environment.label": target.label,
    "environment.target.kind": target._tag,
  });
}

function availableState(intent: SupervisorIntent, generation: number): SupervisorConnectionState {
  return {
    desired: false,
    network: intent.network,
    phase: "available",
    stage: null,
    attempt: 0,
    generation,
    lastFailure: null,
    retryAt: null,
  };
}

function offlineState(
  intent: SupervisorIntent,
  generation: number,
  attempt: number,
  lastFailure: ConnectionAttemptError | null,
): SupervisorConnectionState {
  return {
    desired: true,
    network: intent.network,
    phase: "offline",
    stage: null,
    attempt,
    generation,
    lastFailure,
    retryAt: null,
  };
}

function connectingState(
  intent: SupervisorIntent,
  generation: number,
  attempt: number,
  lastFailure: ConnectionAttemptError | null,
  stage: SupervisorConnectionState["stage"] = "preparing",
): SupervisorConnectionState {
  return {
    desired: true,
    network: intent.network,
    phase: "connecting",
    stage,
    attempt,
    generation,
    lastFailure,
    retryAt: null,
  };
}

function failureFromExit<A>(
  target: ConnectionTarget,
  exit: Exit.Exit<A, TracedAttemptFailure>,
  established: boolean,
  stable: boolean,
): AttemptOutcome {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) {
    return { _tag: "Interrupted", established, stable };
  }
  const typedFailure = exit.cause.reasons.find(Cause.isFailReason);
  if (typedFailure) {
    return {
      _tag: "Failure",
      established,
      stable,
      failure: typedFailure.error,
    };
  }
  return {
    _tag: "Failure",
    established,
    stable,
    failure: {
      error: new ConnectionTransientError({
        reason: "transport",
        detail: `${target.label} connection failed unexpectedly.`,
      }),
      attemptSpan: Option.none(),
    },
  };
}

export class EnvironmentSupervisor extends Context.Service<
  EnvironmentSupervisor,
  {
    readonly target: ConnectionTarget;
    readonly state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>;
    readonly session: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>;
    readonly prepared: SubscriptionRef.SubscriptionRef<Option.Option<PreparedConnection>>;
    readonly connect: Effect.Effect<void>;
    readonly disconnect: Effect.Effect<void>;
    readonly retryNow: Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/connection/supervisor/EnvironmentSupervisor") {}

export const make = Effect.fn("EnvironmentSupervisor.make")(function* (
  entry: ConnectionCatalogEntry,
  options?: EnvironmentSupervisorOptions,
): Effect.fn.Return<
  EnvironmentSupervisor["Service"],
  never,
  | Connectivity.Connectivity
  | ConnectionDriver.ConnectionDriver
  | Scope.Scope
  | ConnectionWakeups.ConnectionWakeups
> {
  const target = entry.target;
  const credentialBacked = target._tag !== "PrimaryConnectionTarget";
  const relayTracer = credentialBacked ? yield* RelayClientTracer : Option.none<Tracer.Tracer>();
  yield* annotateTarget(target);

  const connectivity = yield* Connectivity.Connectivity;
  const driver = yield* ConnectionDriver.ConnectionDriver;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const initialIntent: SupervisorIntent = {
    desired: options?.initiallyDesired ?? false,
    network: yield* connectivity.status,
  };
  const intent = yield* Ref.make(initialIntent);
  const signals = yield* ConnectionSignalMailbox.make();
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>(
    !initialIntent.desired
      ? availableState(initialIntent, 0)
      : initialIntent.network === "offline"
        ? offlineState(initialIntent, 0, 0, null)
        : connectingState(initialIntent, 0, 1, null),
  );
  const session = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none());
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none());

  const clearLease = Effect.all(
    [SubscriptionRef.set(session, Option.none()), SubscriptionRef.set(prepared, Option.none())],
    { discard: true },
  );

  const setState = Effect.fn("EnvironmentSupervisor.setState")(function* (
    next: SupervisorConnectionState,
  ) {
    yield* SubscriptionRef.set(state, next);
  });

  const signal = Effect.fn("EnvironmentSupervisor.signal")(function* (
    next: ConnectionSignalMailbox.ConnectionSupervisorSignal,
  ) {
    yield* signals.offer(next);
  });

  const applyNetworkStatus = Effect.fn("EnvironmentSupervisor.applyNetworkStatus")(function* (
    network: NetworkStatus,
  ) {
    const result = yield* Ref.modify(intent, (current) => {
      const changed = current.network !== network;
      const nextIntent = changed ? { ...current, network } : current;
      return [{ changed, previous: current.network, next: network }, nextIntent] as const;
    });
    if (result.changed) {
      yield* signal({ _tag: "IntentChanged" });
    }
    return result;
  });

  const syncNetworkStatus = connectivity.status.pipe(Effect.flatMap(applyNetworkStatus));

  const activeAttemptRef = yield* Ref.make(0);
  const forceDialOfflineRef = yield* Ref.make(false);

  const reportProgress = Effect.fn("EnvironmentSupervisor.reportProgress")(function* (
    attemptToken: number,
    attempt: number,
    generation: number,
    lastFailure: ConnectionAttemptError | null,
    progress: ConnectionDriver.ConnectionDriverProgress,
  ) {
    if ((yield* Ref.get(activeAttemptRef)) !== attemptToken) {
      return;
    }
    if ("prepared" in progress) {
      yield* SubscriptionRef.set(prepared, Option.some(progress.prepared));
    }
    yield* setState(
      connectingState(yield* Ref.get(intent), generation, attempt, lastFailure, progress.stage),
    );
  });

  const establishConnection = Effect.fnUntraced(function* (
    attemptToken: number,
    attempt: number,
    generation: number,
    lastFailure: ConnectionAttemptError | null,
  ) {
    return yield* driver.connect(entry, (progress) =>
      reportProgress(attemptToken, attempt, generation, lastFailure, progress),
    );
  });

  const establishTracedConnection = Effect.fnUntraced(function* (
    attemptToken: number,
    attempt: number,
    generation: number,
    lastFailure: ConnectionAttemptError | null,
    pendingRetry: Option.Option<PendingRetryTrace>,
  ) {
    if (Option.isNone(relayTracer)) {
      return yield* establishConnection(attemptToken, attempt, generation, lastFailure).pipe(
        Effect.map((lease) => ({
          attemptSpan: Option.none<Tracer.Span>(),
          lease,
        })),
        Effect.mapError(
          (error): TracedAttemptFailure => ({
            error,
            attemptSpan: Option.none(),
          }),
        ),
      );
    }
    const links = Option.match(pendingRetry, {
      onNone: () => [] as ReadonlyArray<Tracer.SpanLink>,
      onSome: (retry): ReadonlyArray<Tracer.SpanLink> => [
        {
          span: retry.previousAttempt,
          attributes: {
            "relay.retry.failure_count": retry.failureCount,
            "relay.retry.delay_ms": retry.delayMs,
            "relay.retry.reason": retry.reason,
          },
        },
      ],
    });
    return yield* Effect.useSpan(
      "relay.connection.attempt",
      {
        root: true,
        links,
        attributes: {
          "environment.id": target.environmentId,
          "environment.label": target.label,
          "connection.attempt": attempt,
        },
      },
      (span) =>
        establishConnection(attemptToken, attempt, generation, lastFailure).pipe(
          Effect.map((lease) => ({
            attemptSpan: Option.some(span),
            lease,
          })),
          Effect.mapError(
            (error): TracedAttemptFailure => ({
              error,
              attemptSpan: Option.some(span),
            }),
          ),
        ),
    ).pipe(Effect.provideService(Tracer.Tracer, relayTracer.value));
  });

  const waitForEstablishmentInterrupt = Effect.fnUntraced(function* () {
    for (;;) {
      const next = yield* signals.take;
      switch (next._tag) {
        case "RetryRequested":
          return;
        case "IntentChanged": {
          const latestIntent = yield* Ref.get(intent);
          if (!latestIntent.desired || latestIntent.network === "offline") return;
          break;
        }
        case "CredentialsChanged":
          if (credentialBacked) return;
          break;
        case "ApplicationActive":
          break;
      }
    }
  });

  const monitorConnectedLease = Effect.fnUntraced(function* (
    lease: ConnectionDriver.EnvironmentConnectionLease,
  ) {
    for (;;) {
      const next = yield* signals.take;
      switch (next._tag) {
        case "RetryRequested":
          return;
        case "IntentChanged": {
          const latestIntent = yield* Ref.get(intent);
          if (!latestIntent.desired || latestIntent.network === "offline") return;
          yield* SubscriptionRef.update(state, (current) =>
            current.phase === "connected" && current.network !== latestIntent.network
              ? { ...current, network: latestIntent.network }
              : current,
          );
          break;
        }
        case "CredentialsChanged":
          if (credentialBacked) return;
          break;
        case "ApplicationActive": {
          const probe = yield* withForegroundConnectionProbeTimeout(
            lease.session.probe,
            target.label,
          ).pipe(Effect.forkChild);
          for (;;) {
            const probeEvent = yield* Effect.raceFirst(
              Fiber.await(probe).pipe(
                Effect.map((exit) => ({ _tag: "ProbeCompleted" as const, exit })),
              ),
              signals.take.pipe(Effect.map((signal) => ({ _tag: "Signal" as const, signal }))),
            );
            if (probeEvent._tag === "ProbeCompleted") {
              yield* probeEvent.exit;
              break;
            }
            switch (probeEvent.signal._tag) {
              case "RetryRequested":
                yield* Fiber.interrupt(probe);
                return;
              case "IntentChanged": {
                const latestIntent = yield* Ref.get(intent);
                if (!latestIntent.desired || latestIntent.network === "offline") {
                  yield* Fiber.interrupt(probe);
                  return;
                }
                break;
              }
              case "CredentialsChanged":
                if (credentialBacked) {
                  yield* Fiber.interrupt(probe);
                  return;
                }
                break;
              case "ApplicationActive":
                break;
            }
          }
          break;
        }
      }
    }
  });

  const runAttempt = Effect.fnUntraced(function* (
    attempt: number,
    generation: number,
    lastFailure: ConnectionAttemptError | null,
    pendingRetry: Option.Option<PendingRetryTrace>,
    allowOfflineDial: boolean,
  ) {
    const attemptToken = yield* Ref.updateAndGet(activeAttemptRef, (current) => current + 1);
    yield* SubscriptionRef.set(prepared, Option.none());
    const establishment = yield* Effect.raceAllFirst([
      exitUnlessInterrupted(
        establishTracedConnection(attemptToken, attempt, generation, lastFailure, pendingRetry),
      ).pipe(
        Effect.map(
          (exit): EstablishmentEvent => ({
            _tag: "Completed",
            exit,
          }),
        ),
      ),
      waitForEstablishmentInterrupt().pipe(Effect.as<EstablishmentEvent>({ _tag: "Interrupted" })),
      Effect.sleep(CONNECTION_ESTABLISHMENT_TIMEOUT).pipe(
        Effect.as<EstablishmentEvent>({ _tag: "TimedOut" }),
      ),
    ]);

    if (establishment._tag === "Interrupted") {
      yield* Ref.update(activeAttemptRef, (current) =>
        current === attemptToken ? current + 1 : current,
      );
      return {
        _tag: "Interrupted",
        established: false,
        stable: false,
      } satisfies AttemptOutcome;
    }
    if (establishment._tag === "TimedOut") {
      yield* Ref.update(activeAttemptRef, (current) =>
        current === attemptToken ? current + 1 : current,
      );
      return {
        _tag: "Failure",
        established: false,
        stable: false,
        failure: {
          error: new ConnectionTransientError({
            reason: "timeout",
            detail: `${target.label} did not respond during connection setup.`,
          }),
          attemptSpan: Option.none(),
        },
      } satisfies AttemptOutcome;
    }
    if (Exit.isFailure(establishment.exit)) {
      yield* Ref.update(activeAttemptRef, (current) =>
        current === attemptToken ? current + 1 : current,
      );
      const isUnexpectedDefect =
        !Cause.hasInterruptsOnly(establishment.exit.cause) &&
        !establishment.exit.cause.reasons.some(Cause.isFailReason);
      const outcome = failureFromExit(target, establishment.exit, false, false);
      if (isUnexpectedDefect) {
        const defect = establishment.exit.cause.reasons.find(Cause.isDieReason)?.defect;
        yield* Effect.logError("Connection attempt failed with an unexpected defect.").pipe(
          Effect.annotateLogs({
            "environment.id": target.environmentId,
            "environment.label": target.label,
            "cause.reason_count": establishment.exit.cause.reasons.length,
            ...safeErrorLogAttributes(defect),
          }),
        );
      }
      return outcome;
    }

    const active = establishment.exit.value;
    let currentIntent = yield* Ref.get(intent);
    if (!currentIntent.desired || (currentIntent.network === "offline" && !allowOfflineDial)) {
      return {
        _tag: "Interrupted",
        established: false,
        stable: false,
      } satisfies AttemptOutcome;
    }
    // A live established session proves reachability even when a platform
    // browser hint such as `navigator.onLine` is stale false on iOS PWAs.
    if (currentIntent.network === "offline") {
      currentIntent = yield* Ref.updateAndGet(intent, (current) => ({
        ...current,
        network: "online" as const,
      }));
    }

    // Fence off any stray late progress callbacks from this establishment phase.
    yield* Ref.update(activeAttemptRef, (current) =>
      current === attemptToken ? current + 1 : current,
    );
    const connectedAt = yield* Clock.currentTimeMillis;
    yield* SubscriptionRef.set(prepared, Option.some(active.lease.prepared));
    yield* SubscriptionRef.set(session, Option.some(active.lease.session));
    yield* setState({
      desired: true,
      network: currentIntent.network,
      phase: "connected",
      stage: null,
      attempt,
      generation,
      lastFailure: null,
      retryAt: null,
    });

    const connectedExit = yield* Effect.raceFirst(
      active.lease.session.closed.pipe(
        Effect.mapError(
          (error): TracedAttemptFailure => ({
            error,
            attemptSpan: active.attemptSpan,
          }),
        ),
      ),
      monitorConnectedLease(active.lease).pipe(
        Effect.mapError(
          (error): TracedAttemptFailure => ({
            error,
            attemptSpan: active.attemptSpan,
          }),
        ),
      ),
    ).pipe(exitUnlessInterrupted);
    const connectedForMs = (yield* Clock.currentTimeMillis) - connectedAt;
    return failureFromExit(target, connectedExit, true, connectedForMs >= BACKOFF_RESET_AFTER_MS);
  }, Effect.ensuring(clearLease));

  const waitForRetrySignal = Effect.fnUntraced(function* (delayMs: number) {
    return yield* Effect.raceFirst(
      Effect.sleep(delayMs),
      Effect.gen(function* () {
        for (;;) {
          const next = yield* signals.take;
          switch (next._tag) {
            case "IntentChanged":
            case "RetryRequested":
            case "CredentialsChanged":
            case "ApplicationActive":
              return;
          }
        }
      }),
    );
  });

  const waitForSignal = signals.take;

  const run = Effect.fnUntraced(function* () {
    let failureCount = 0;
    let generation = 0;
    let latestFailure: ConnectionAttemptError | null = null;
    let pendingRetry = Option.none<PendingRetryTrace>();

    for (;;) {
      const currentIntent = yield* Ref.get(intent);
      if (!currentIntent.desired) {
        yield* Ref.set(forceDialOfflineRef, false);
        failureCount = 0;
        latestFailure = null;
        pendingRetry = Option.none();
        yield* clearLease;
        yield* setState(availableState(currentIntent, generation));
        yield* waitForSignal;
        continue;
      }
      const allowOfflineDial = yield* Ref.getAndSet(forceDialOfflineRef, false);
      if (currentIntent.network === "offline" && !allowOfflineDial) {
        failureCount = 0;
        latestFailure = null;
        pendingRetry = Option.none();
        yield* clearLease;
        yield* setState(offlineState(currentIntent, generation, 0, null));
        yield* waitForSignal;
        continue;
      }

      const attempt = failureCount + 1;
      const nextGeneration = generation + 1;
      const outcome: AttemptOutcome = yield* Effect.scoped(
        runAttempt(attempt, nextGeneration, latestFailure, pendingRetry, allowOfflineDial),
      );
      if (outcome.established) {
        generation = nextGeneration;
        if (outcome.stable) {
          failureCount = 0;
          latestFailure = null;
          pendingRetry = Option.none();
        }
      }
      if (outcome._tag === "Interrupted") {
        continue;
      }

      const attemptSpan: Option.Option<Tracer.Span> = outcome.failure.attemptSpan;
      const error: ConnectionAttemptError = outcome.failure.error;
      latestFailure = error;
      if (error._tag === "ConnectionBlockedError") {
        const blockedIntent = yield* Ref.get(intent);
        yield* setState({
          desired: blockedIntent.desired,
          network: blockedIntent.network,
          phase: "blocked",
          stage: null,
          attempt,
          generation,
          lastFailure: error,
          retryAt: null,
        });
        yield* waitForSignal;
        continue;
      }

      failureCount += 1;
      const delayMs = retryDelayMs(failureCount - 1);
      pendingRetry = Option.map(attemptSpan, (previousAttempt) => ({
        previousAttempt,
        failureCount,
        delayMs,
        reason: error.reason,
      }));
      const failedIntent = yield* Ref.get(intent);
      if (!failedIntent.desired || failedIntent.network === "offline") {
        continue;
      }
      yield* setState({
        desired: failedIntent.desired,
        network: failedIntent.network,
        phase: "backoff",
        stage: null,
        attempt,
        generation,
        lastFailure: error,
        retryAt: (yield* Clock.currentTimeMillis) + delayMs,
      });
      yield* waitForRetrySignal(delayMs);
    }
  });

  yield* connectivity.changes.pipe(Stream.runForEach(applyNetworkStatus), Effect.forkScoped);
  yield* syncNetworkStatus;
  yield* wakeups.changes.pipe(
    Stream.runForEach((reason) =>
      reason === "credentials-changed"
        ? signal({ _tag: "CredentialsChanged" })
        : syncNetworkStatus.pipe(
            Effect.flatMap(({ changed, previous, next }) =>
              (changed && (previous === "offline" || next === "offline")) || next === "offline"
                ? Effect.void
                : signal({ _tag: "ApplicationActive" }),
            ),
          ),
    ),
    Effect.forkScoped,
  );
  yield* run().pipe(Effect.forkScoped);

  const connect = connectivity.status.pipe(
    Effect.flatMap((network) =>
      Ref.update(intent, (current) => ({
        ...current,
        desired: true,
        network,
      })),
    ),
    Effect.andThen(signal({ _tag: "IntentChanged" })),
    Effect.withSpan("EnvironmentSupervisor.connect"),
  );

  const disconnect = Ref.update(intent, (current) => ({
    ...current,
    desired: false,
  })).pipe(
    Effect.andThen(signal({ _tag: "IntentChanged" })),
    Effect.withSpan("EnvironmentSupervisor.disconnect"),
  );

  const retryNow = syncNetworkStatus.pipe(
    Effect.flatMap(({ changed, previous, next }) =>
      changed && previous === "offline"
        ? Effect.void
        : Effect.gen(function* () {
            if (next === "offline") {
              yield* Ref.set(forceDialOfflineRef, true);
            }
            yield* signal({ _tag: "RetryRequested" });
          }),
    ),
    Effect.withSpan("EnvironmentSupervisor.retryNow"),
  );

  yield* Effect.addFinalizer(() => signals.shutdown.pipe(Effect.andThen(clearLease)));

  return EnvironmentSupervisor.of({
    target,
    state,
    session,
    prepared,
    connect,
    disconnect,
    retryNow,
  });
});

export const layer = (
  entry: ConnectionCatalogEntry,
  options?: EnvironmentSupervisorOptions,
): Layer.Layer<
  EnvironmentSupervisor,
  never,
  | Connectivity.Connectivity
  | ConnectionDriver.ConnectionDriver
  | ConnectionWakeups.ConnectionWakeups
> => Layer.effect(EnvironmentSupervisor, make(entry, options));
