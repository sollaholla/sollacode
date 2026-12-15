import {
  WS_METHODS,
  type ChatMode,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type SharedBackendRotatePoolInput,
  type SharedBackendSetConcurrencyInput,
  type SharedBackendStatusSnapshot,
  type SharedBackendStopPoolInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RpcClientError } from "effect/unstable/rpc";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import {
  EnvironmentRpcSubscriptionObserver,
  EnvironmentRpcUnavailableError,
  request,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentCommand,
  createEnvironmentQueryAtomFamily,
  followStreamInEnvironment,
} from "./runtime.ts";
import { reuseUnchanged } from "./server.ts";

export type SharedBackendSupportStatus = "unknown" | "supported" | "unsupported";

export interface SharedBackendEnvironmentState {
  /** Whether the connected environment exposes `sharedBackend.*` RPCs. */
  readonly support: SharedBackendSupportStatus;
  /** Latest live snapshot for this environment, or `null` before first emission / when unsupported. */
  readonly snapshot: SharedBackendStatusSnapshot | null;
  /**
   * True when `snapshot` came from a previous session and this client is waiting
   * for a fresh snapshot on the current connection.
   */
  readonly stale: boolean;
}

export interface SetChatModeInput {
  readonly mode: ChatMode;
}

export interface SetSharedBackendInstanceModelInput {
  readonly instanceId: ProviderInstanceId;
  readonly modelSelection: ModelSelection | null;
}

export interface SharedBackendStateOptions {
  /** Delay before retrying after a transient non-transport server failure. */
  readonly retryDelay?: Duration.Input;
}

export const INITIAL_SHARED_BACKEND_ENVIRONMENT_STATE: SharedBackendEnvironmentState =
  Object.freeze({
    support: "unknown",
    snapshot: null,
    stale: false,
  });

export const UNSUPPORTED_SHARED_BACKEND_ENVIRONMENT_STATE: SharedBackendEnvironmentState =
  Object.freeze({
    support: "unsupported",
    snapshot: null,
    stale: false,
  });

const DEFAULT_RETRY_DELAY = Duration.seconds(2);
const SHARED_BACKEND_IDLE_TTL_MS = 5 * 60_000;

const isRpcClientError = Schema.is(RpcClientError.RpcClientError);

const UNSUPPORTED_RPC_PATTERNS: ReadonlyArray<RegExp> = [
  /unknown request tag\s*:\s*sharedBackend\./i,
  /unknown (?:rpc )?(?:request tag|method|procedure)/i,
  /method not found/i,
  /not implemented/i,
];

function collectErrorMessages(error: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || error === null || error === undefined) {
    return out;
  }
  if (typeof error === "string") {
    out.push(error);
    return out;
  }
  if (error instanceof Error) {
    if (error.message) out.push(error.message);
    if ("cause" in error) collectErrorMessages(error.cause, depth + 1, out);
    return out;
  }
  if (typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (typeof record.message === "string") out.push(record.message);
    if (typeof record.defect === "string") out.push(record.defect);
    if (record.reason !== undefined) collectErrorMessages(record.reason, depth + 1, out);
    if (record.cause !== undefined) collectErrorMessages(record.cause, depth + 1, out);
  }
  return out;
}

/**
 * Returns `true` when an RPC failure or defect indicates an older server that
 * does not register `sharedBackend.*` handlers.
 */
export function isSharedBackendUnsupportedError(error: unknown): boolean {
  const messages = collectErrorMessages(error);
  return messages.some((message) =>
    UNSUPPORTED_RPC_PATTERNS.some((pattern) => pattern.test(message)),
  );
}

/**
 * Returns `true` when an Effect `Cause` represents an older server lacking
 * `sharedBackend.*` RPC support (typically Effect RPC's `Unknown request tag`
 * defect).
 */
export function isSharedBackendUnsupportedCause(cause: Cause.Cause<unknown>): boolean {
  return cause.reasons.some((reason) => {
    if (Cause.isFailReason(reason)) {
      return isSharedBackendUnsupportedError(reason.error);
    }
    if (Cause.isDieReason(reason)) {
      return isSharedBackendUnsupportedError(reason.defect);
    }
    return false;
  });
}

function isAuthorizationFailureCause(cause: Cause.Cause<unknown>): boolean {
  return cause.reasons.some(
    (reason) =>
      Cause.isFailReason(reason) &&
      typeof reason.error === "object" &&
      reason.error !== null &&
      "_tag" in reason.error &&
      reason.error._tag === "EnvironmentAuthorizationError",
  );
}

function isTransportFailureCause(cause: Cause.Cause<unknown>): boolean {
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every(
      (reason) =>
        Cause.isInterruptReason(reason) ||
        (Cause.isFailReason(reason) &&
          isRpcClientError(reason.error) &&
          !isSharedBackendUnsupportedError(reason.error)),
    )
  );
}

function sharedBackendStatesEqual(
  left: SharedBackendEnvironmentState,
  right: SharedBackendEnvironmentState,
): boolean {
  return (
    left.support === right.support && left.stale === right.stale && left.snapshot === right.snapshot
  );
}

function unsupportedEnvironmentError(
  environmentId: EnvironmentId,
  label: string,
): EnvironmentRpcUnavailableError {
  return new EnvironmentRpcUnavailableError({
    environmentId,
    message: `Update Solla Code on ${label} to manage Shared Backend settings and pools.`,
  });
}

type SharedBackendUnaryRpcTag =
  | typeof WS_METHODS.sharedBackendSetConcurrency
  | typeof WS_METHODS.sharedBackendRotatePool
  | typeof WS_METHODS.sharedBackendStopPool;

const requestSharedBackendUnary = Effect.fn("SharedBackend.requestUnary")(function* <
  TTag extends SharedBackendUnaryRpcTag,
>(tag: TTag, input: Parameters<RpcSession["client"][TTag]>[0]) {
  const supervisor = yield* EnvironmentSupervisor;
  const active = yield* SubscriptionRef.get(supervisor.session);
  if (Option.isSome(active) && typeof active.value.client[tag] !== "function") {
    return yield* unsupportedEnvironmentError(
      supervisor.target.environmentId,
      supervisor.target.label,
    );
  }
  return yield* request(tag, input).pipe(
    Effect.catchCause((cause) =>
      isSharedBackendUnsupportedCause(cause)
        ? Effect.fail(
            unsupportedEnvironmentError(supervisor.target.environmentId, supervisor.target.label),
          )
        : Effect.failCause(cause),
    ),
  );
});

/**
 * Queries the environment's current `SharedBackendStatusSnapshot`, returning
 * `null` gracefully when connected to an older server that does not expose
 * `sharedBackend.getStatus`.
 */
export const getSharedBackendStatus = Effect.fn("SharedBackend.getStatus")(function* () {
  const supervisor = yield* EnvironmentSupervisor;
  const active = yield* SubscriptionRef.get(supervisor.session);
  if (
    Option.isSome(active) &&
    typeof active.value.client[WS_METHODS.sharedBackendGetStatus] !== "function"
  ) {
    return null;
  }
  return yield* request(WS_METHODS.sharedBackendGetStatus, {}).pipe(
    Effect.map((snapshot): SharedBackendStatusSnapshot | null => snapshot),
    Effect.catchCause((cause) =>
      isSharedBackendUnsupportedCause(cause) ? Effect.succeed(null) : Effect.failCause(cause),
    ),
  );
});

/** Updates the environment's app-wide `ServerSettings.chatMode`. */
export const setChatMode = Effect.fn("SharedBackend.setChatMode")(function* (mode: ChatMode) {
  return yield* request(WS_METHODS.serverUpdateSettings, {
    patch: { chatMode: mode },
  });
});

/** Updates global or per-instance Shared Backend concurrency via `sharedBackend.setConcurrency`. */
export const setSharedBackendConcurrency = Effect.fn("SharedBackend.setConcurrency")(function* (
  input: SharedBackendSetConcurrencyInput,
) {
  return yield* requestSharedBackendUnary(WS_METHODS.sharedBackendSetConcurrency, input);
});

/**
 * Updates `ServerSettings.sharedBackend.instances[instanceId].modelSelection`
 * (or resets it to the instance default when `modelSelection` is `null`).
 */
export const setSharedBackendInstanceModel = Effect.fn("SharedBackend.setInstanceModel")(function* (
  input: SetSharedBackendInstanceModelInput,
) {
  const normalizedSelection: ModelSelection | null =
    input.modelSelection === null
      ? null
      : {
          ...input.modelSelection,
          instanceId: input.instanceId,
        };
  return yield* request(WS_METHODS.serverUpdateSettings, {
    patch: {
      sharedBackend: {
        instances: {
          [input.instanceId]: {
            modelSelection: normalizedSelection,
          },
        },
      },
    },
  });
});

/** Requests a pool rotation via `sharedBackend.rotatePool`. */
export const rotateSharedBackendPool = Effect.fn("SharedBackend.rotatePool")(function* (
  input: SharedBackendRotatePoolInput = {},
) {
  return yield* requestSharedBackendUnary(WS_METHODS.sharedBackendRotatePool, input);
});

/** Requests stopping one or all pools via `sharedBackend.stopPool`. */
export const stopSharedBackendPool = Effect.fn("SharedBackend.stopPool")(function* (
  input: SharedBackendStopPoolInput = {},
) {
  return yield* requestSharedBackendUnary(WS_METHODS.sharedBackendStopPool, input);
});

/**
 * Maintains per-environment live `SharedBackendStatusSnapshot` state across
 * reconnects and gracefully degrades on older servers lacking `sharedBackend.*`
 * RPCs without failing the stream or crashing consumers.
 */
export const makeEnvironmentSharedBackendState = Effect.fn("EnvironmentSharedBackendState.make")(
  function* (options: SharedBackendStateOptions = {}) {
    const supervisor = yield* EnvironmentSupervisor;
    const observer = yield* EnvironmentRpcSubscriptionObserver;
    const environmentId = supervisor.target.environmentId;
    const retryDelay = options.retryDelay ?? DEFAULT_RETRY_DELAY;
    const state = yield* SubscriptionRef.make<SharedBackendEnvironmentState>(
      INITIAL_SHARED_BACKEND_ENVIRONMENT_STATE,
    );

    const setState = Effect.fn("EnvironmentSharedBackendState.setState")(function* (
      updater: (current: SharedBackendEnvironmentState) => SharedBackendEnvironmentState,
    ) {
      const current = yield* SubscriptionRef.get(state);
      const next = updater(current);
      if (!sharedBackendStatesEqual(current, next)) {
        yield* SubscriptionRef.set(state, next);
      }
    });

    const applySnapshot = Effect.fn("EnvironmentSharedBackendState.applySnapshot")(function* (
      snapshot: SharedBackendStatusSnapshot,
    ) {
      yield* setState((current) => ({
        support: "supported",
        snapshot: current.snapshot === null ? snapshot : reuseUnchanged(current.snapshot, snapshot),
        stale: false,
      }));
    });

    const markStale = setState((current) =>
      current.snapshot === null || current.stale ? current : { ...current, stale: true },
    );

    const markUnsupported = setState(() => UNSUPPORTED_SHARED_BACKEND_ENVIRONMENT_STATE);

    const fallbackToGetStatus = Effect.fn("EnvironmentSharedBackendState.fallbackToGetStatus")(
      function* (session: RpcSession) {
        const getStatus = session.client[WS_METHODS.sharedBackendGetStatus];
        if (typeof getStatus !== "function") {
          yield* markUnsupported;
          return;
        }
        yield* getStatus({}).pipe(
          Effect.flatMap(applySnapshot),
          Effect.catchCause((cause) => {
            if (isSharedBackendUnsupportedCause(cause)) {
              return markUnsupported;
            }
            if (isTransportFailureCause(cause) || isAuthorizationFailureCause(cause)) {
              return markStale;
            }
            return Effect.logWarning("Shared Backend status fallback request failed.", {
              environmentId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.andThen(markStale));
          }),
        );
      },
    );

    const followSession = (session: RpcSession): Stream.Stream<void> => {
      const subscribeMethod = session.client[WS_METHODS.sharedBackendSubscribe];
      if (typeof subscribeMethod !== "function") {
        return Stream.fromEffect(fallbackToGetStatus(session));
      }

      const subscribeToSession = (): Stream.Stream<void> =>
        Stream.suspend(() =>
          Stream.unwrap(
            Effect.gen(function* () {
              const completeObservation = yield* observer.observe({
                environmentId,
                method: WS_METHODS.sharedBackendSubscribe,
                input: {},
              });
              return subscribeMethod({}).pipe(
                Stream.mapEffect(applySnapshot),
                Stream.ensuring(completeObservation),
                Stream.catchCause((cause) => {
                  if (isSharedBackendUnsupportedCause(cause)) {
                    return Stream.fromEffect(
                      Effect.logDebug(
                        "Shared Backend subscribe RPC is unsupported on this environment; falling back.",
                        { environmentId },
                      ).pipe(Effect.andThen(fallbackToGetStatus(session))),
                    );
                  }
                  if (isTransportFailureCause(cause)) {
                    return Stream.fromEffect(
                      Effect.logWarning(
                        "Shared Backend subscription lost its transport; waiting for the next session.",
                        {
                          environmentId,
                          cause: Cause.pretty(cause),
                        },
                      ).pipe(Effect.andThen(markStale)),
                    );
                  }
                  if (isAuthorizationFailureCause(cause)) {
                    return Stream.fromEffect(
                      Effect.logWarning("Shared Backend subscription is not authorized.", {
                        environmentId,
                        ...safeErrorLogAttributes(Cause.squash(cause)),
                      }).pipe(Effect.andThen(markStale)),
                    );
                  }
                  return Stream.fromEffect(
                    Effect.logWarning("Shared Backend subscription failed; retrying.", {
                      environmentId,
                      cause: Cause.pretty(cause),
                    }).pipe(Effect.andThen(markStale), Effect.andThen(Effect.sleep(retryDelay))),
                  ).pipe(Stream.concat(subscribeToSession()));
                }),
              );
            }),
          ),
        );

      return subscribeToSession();
    };

    yield* SubscriptionRef.changes(supervisor.session).pipe(
      Stream.switchMap(
        Option.match({
          onNone: () => Stream.fromEffect(markStale),
          onSome: followSession,
        }),
      ),
      Stream.runDrain,
      Effect.forkScoped,
    );

    return state;
  },
);

/**
 * Streams live `SharedBackendEnvironmentState` updates for one environment,
 * surviving reconnects and degrading cleanly on older servers.
 */
export function sharedBackendStateChanges(
  environmentId: EnvironmentId,
  options?: SharedBackendStateOptions,
) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(
      makeEnvironmentSharedBackendState(options).pipe(
        Effect.map((state) => SubscriptionRef.changes(state)),
      ),
    ),
  );
}

/**
 * Creates per-environment Shared Backend state atoms and typed commands keyed
 * cleanly by `environmentId` for Web, Desktop, and Mobile consumers.
 */
export function createSharedBackendEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options?: SharedBackendStateOptions,
) {
  const commandScheduler = createAtomCommandScheduler();
  const environmentSerialConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };

  const stateFamily = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(sharedBackendStateChanges(environmentId, options))
      .pipe(
        Atom.setIdleTTL(SHARED_BACKEND_IDLE_TTL_MS),
        Atom.withLabel(`environment-data:shared-backend:state:${environmentId}`),
      ),
  );

  const emptyStateAtom = Atom.make<SharedBackendEnvironmentState>(
    INITIAL_SHARED_BACKEND_ENVIRONMENT_STATE,
  ).pipe(Atom.withLabel("environment-data:shared-backend:state:empty"));

  const stateValueAtom = Atom.family((environmentId: EnvironmentId | null) => {
    if (environmentId === null) {
      return emptyStateAtom;
    }
    return Atom.make((get): SharedBackendEnvironmentState => {
      const latest = Option.getOrNull(AsyncResult.value(get(stateFamily(environmentId))));
      return latest ?? INITIAL_SHARED_BACKEND_ENVIRONMENT_STATE;
    }).pipe(Atom.withLabel(`environment-data:shared-backend:state-value:${environmentId}`));
  });

  const emptyStatusAtom = Atom.make<SharedBackendStatusSnapshot | null>(null).pipe(
    Atom.withLabel("environment-data:shared-backend:status:empty"),
  );

  const statusValueAtom = Atom.family((environmentId: EnvironmentId | null) => {
    if (environmentId === null) {
      return emptyStatusAtom;
    }
    return Atom.make(
      (get): SharedBackendStatusSnapshot | null => get(stateValueAtom(environmentId)).snapshot,
    ).pipe(Atom.withLabel(`environment-data:shared-backend:status-value:${environmentId}`));
  });

  return {
    /** Raw live subscription atom keyed by `environmentId`. */
    state: stateFamily,
    /** Resolved per-environment support/stale/snapshot view keyed by `environmentId`. */
    stateValueAtom,
    /** Resolved per-environment live `SharedBackendStatusSnapshot | null` keyed by `environmentId`. */
    statusValueAtom,
    /** One-shot per-environment `sharedBackend.getStatus` query with graceful `null` fallback. */
    statusQuery: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:shared-backend:status-query",
      staleTimeMs: 5_000,
      idleTtlMs: SHARED_BACKEND_IDLE_TTL_MS,
      execute: (_input: Record<string, never>) => getSharedBackendStatus(),
    }),
    setChatMode: createEnvironmentCommand(runtime, {
      label: "environment-data:shared-backend:set-chat-mode",
      scheduler: commandScheduler,
      concurrency: environmentSerialConcurrency,
      execute: (input: ChatMode | SetChatModeInput) =>
        setChatMode(typeof input === "string" ? input : input.mode),
    }),
    setSharedBackendConcurrency: createEnvironmentCommand(runtime, {
      label: "environment-data:shared-backend:set-concurrency",
      scheduler: commandScheduler,
      concurrency: environmentSerialConcurrency,
      execute: (input: SharedBackendSetConcurrencyInput) => setSharedBackendConcurrency(input),
    }),
    setSharedBackendInstanceModel: createEnvironmentCommand(runtime, {
      label: "environment-data:shared-backend:set-instance-model",
      scheduler: commandScheduler,
      concurrency: environmentSerialConcurrency,
      execute: (input: SetSharedBackendInstanceModelInput) => setSharedBackendInstanceModel(input),
    }),
    rotateSharedBackendPool: createEnvironmentCommand(runtime, {
      label: "environment-data:shared-backend:rotate-pool",
      scheduler: commandScheduler,
      concurrency: environmentSerialConcurrency,
      execute: (input: SharedBackendRotatePoolInput = {}) => rotateSharedBackendPool(input),
    }),
    stopSharedBackendPool: createEnvironmentCommand(runtime, {
      label: "environment-data:shared-backend:stop-pool",
      scheduler: commandScheduler,
      concurrency: environmentSerialConcurrency,
      execute: (input: SharedBackendStopPoolInput = {}) => stopSharedBackendPool(input),
    }),
  };
}
