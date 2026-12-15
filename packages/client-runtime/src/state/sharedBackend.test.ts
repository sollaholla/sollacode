import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  SharedBackendPoolId,
  ThreadId,
  WS_METHODS,
  type ServerConfig,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RpcClientError } from "effect/unstable/rpc";
import { Atom, AtomRegistry } from "effect/unstable/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type ConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { squashAtomCommandFailure } from "./runtime.ts";
import {
  createSharedBackendEnvironmentAtoms,
  isSharedBackendUnsupportedError,
  makeEnvironmentSharedBackendState,
} from "./sharedBackend.ts";

const LOCAL_ENV = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("env-local"),
  label: "Studio Mac",
  httpBaseUrl: "https://studio-mac.example.test",
  wsBaseUrl: "wss://studio-mac.example.test",
});

const RELAY_ENV = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("env-relay"),
  label: "Acme Relay",
  viaEnvironmentId: LOCAL_ENV.environmentId,
  viaLabel: LOCAL_ENV.label,
  viaHttpBaseUrl: LOCAL_ENV.httpBaseUrl,
  viaConnectionId: null,
});

const LEGACY_ENV = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("env-legacy"),
  label: "Legacy Host",
  viaEnvironmentId: LOCAL_ENV.environmentId,
  viaLabel: LOCAL_ENV.label,
  viaHttpBaseUrl: LOCAL_ENV.httpBaseUrl,
  viaConnectionId: null,
});

const CONFIG = {
  availableEditors: [],
  issues: [],
  keybindings: {},
  keybindingsConfigPath: "/Users/me/.solla/keybindings.json",
  observability: null,
  providers: [],
  settings: DEFAULT_SERVER_SETTINGS,
} as unknown as ServerConfig;

function makeSession(client: Record<string, unknown>): RpcSession {
  return {
    client: client as unknown as WsRpcProtocolClient,
    initialConfig: Effect.succeed(CONFIG),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  };
}

function makeSnapshot(
  overrides: Partial<SharedBackendStatusSnapshot> = {},
): SharedBackendStatusSnapshot {
  return {
    chatMode: "shared-backend",
    pools: [
      {
        poolId: SharedBackendPoolId.make("pool-1"),
        instanceId: ProviderInstanceId.make("antigravity"),
        trustBoundaryKey: "acme:full-access",
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-pro",
        },
        state: "active",
        maxActiveThreads: 4,
        activeThreadIds: [ThreadId.make("thread-1")],
        queuedThreadIds: [],
        completedTurns: 3,
        contextTokens: 50_000,
        contextLimitTokens: 300_000,
        cacheHitRate: 0.75,
        anchorCwd: "/Users/me/acme",
        activeWorktreeCount: 2,
        startedAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:01:00.000Z",
        lastError: null,
      },
    ],
    threads: [],
    updatedAt: "2026-10-01T00:01:00.000Z",
    ...overrides,
  };
}

function makeSupervisorFor(target: ConnectionTarget, initialSession: Option.Option<RpcSession>) {
  return Effect.gen(function* () {
    const sessionRef = yield* SubscriptionRef.make(initialSession);
    const stateRef = yield* SubscriptionRef.make(
      Option.isSome(initialSession)
        ? {
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            phase: "connected" as const,
            generation: 1,
          }
        : AVAILABLE_CONNECTION_STATE,
    );
    const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
      Option.none(),
    );
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target,
      state: stateRef,
      session: sessionRef,
      prepared: preparedRef,
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    });
    return { supervisor, sessionRef, stateRef };
  });
}

function makeRegistryLayer(
  supervisors: ReadonlyMap<EnvironmentId, EnvironmentSupervisor.EnvironmentSupervisor["Service"]>,
) {
  const run: EnvironmentRegistry["Service"]["run"] = (id, effect) =>
    Effect.provideService(
      effect,
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisors.get(id)!,
    );
  const followStream: EnvironmentRegistry["Service"]["followStream"] = (id, stream) =>
    Stream.provideService(
      stream,
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisors.get(id)!,
    );
  return Layer.succeed(EnvironmentRegistry, {
    run,
    followStream,
  } as EnvironmentRegistry["Service"]);
}

/** Subscribes to an atom and resolves deterministically once `predicate` holds (no polling/sleeps). */
function waitForAtom<A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  predicate: (value: A) => boolean,
): Effect.Effect<A> {
  return Effect.gen(function* () {
    const initial = registry.get(atom);
    if (predicate(initial)) {
      return initial;
    }
    const ready = yield* Deferred.make<A>();
    const unsubscribe = registry.subscribe(
      atom,
      (value) => {
        if (predicate(value)) {
          Deferred.doneUnsafe(ready, Exit.succeed(value));
        }
      },
      { immediate: true },
    );
    return yield* Deferred.await(ready).pipe(Effect.ensuring(Effect.sync(unsubscribe)));
  });
}

/** Waits deterministically on `SubscriptionRef.changes` until `predicate` holds. */
function waitForRef<A>(
  ref: SubscriptionRef.SubscriptionRef<A>,
  predicate: (value: A) => boolean,
): Effect.Effect<A> {
  return SubscriptionRef.changes(ref).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

describe("sharedBackend client-runtime state and commands", () => {
  it("classifies older-server unknown RPC errors accurately", () => {
    expect(isSharedBackendUnsupportedError("Unknown request tag: sharedBackend.subscribe")).toBe(
      true,
    );
    expect(
      isSharedBackendUnsupportedError(new Error("Unknown request tag: sharedBackend.getStatus")),
    ).toBe(true);
    expect(isSharedBackendUnsupportedError({ message: "Method not found" })).toBe(true);
    expect(isSharedBackendUnsupportedError(new Error("Connection reset by peer"))).toBe(false);
  });

  it.effect(
    "streams snapshots per environment, marks stale on disconnect, and preserves identity on reconnect",
    () =>
      Effect.gen(function* () {
        const localQueue1 = yield* Queue.unbounded<SharedBackendStatusSnapshot>();
        const localQueue2 = yield* Queue.unbounded<SharedBackendStatusSnapshot>();
        const relayQueue = yield* Queue.unbounded<SharedBackendStatusSnapshot>();

        const localSub = yield* makeSupervisorFor(
          LOCAL_ENV,
          Option.some(
            makeSession({
              [WS_METHODS.sharedBackendSubscribe]: () => Stream.fromQueue(localQueue1),
            }),
          ),
        );
        const relaySub = yield* makeSupervisorFor(
          RELAY_ENV,
          Option.some(
            makeSession({
              [WS_METHODS.sharedBackendSubscribe]: () => Stream.fromQueue(relayQueue),
            }),
          ),
        );

        const runtime = Atom.runtime(
          makeRegistryLayer(
            new Map([
              [LOCAL_ENV.environmentId, localSub.supervisor],
              [RELAY_ENV.environmentId, relaySub.supervisor],
            ]),
          ),
        );
        const sharedBackend = createSharedBackendEnvironmentAtoms(runtime);
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        const localStateAtom = sharedBackend.stateValueAtom(LOCAL_ENV.environmentId);
        const relayStateAtom = sharedBackend.stateValueAtom(RELAY_ENV.environmentId);
        const unmountLocal = registry.mount(localStateAtom);
        const unmountRelay = registry.mount(relayStateAtom);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unmountLocal();
            unmountRelay();
          }),
        );

        const localFirst = makeSnapshot({ updatedAt: "2026-10-01T00:01:00.000Z" });
        const relayFirst = makeSnapshot({
          chatMode: "standard",
          pools: [],
          updatedAt: "2026-10-01T00:01:00.000Z",
        });
        yield* Queue.offer(localQueue1, localFirst);
        yield* Queue.offer(relayQueue, relayFirst);

        yield* waitForAtom(registry, localStateAtom, (value) => value.snapshot !== null);
        yield* waitForAtom(registry, relayStateAtom, (value) => value.snapshot !== null);

        const localSnapshotBeforeReconnect = registry.get(
          sharedBackend.statusValueAtom(LOCAL_ENV.environmentId),
        );
        expect(localSnapshotBeforeReconnect).toEqual(localFirst);
        expect(registry.get(sharedBackend.statusValueAtom(RELAY_ENV.environmentId))).toEqual(
          relayFirst,
        );
        expect(registry.get(localStateAtom)).toMatchObject({
          support: "supported",
          stale: false,
        });

        // Disconnecting local marks only local stale and preserves the last known snapshot.
        yield* SubscriptionRef.set(localSub.sessionRef, Option.none());
        yield* waitForAtom(registry, localStateAtom, (value) => value.stale === true);
        expect(registry.get(sharedBackend.statusValueAtom(LOCAL_ENV.environmentId))).toBe(
          localSnapshotBeforeReconnect,
        );
        expect(registry.get(relayStateAtom).stale).toBe(false);

        // Reconnecting with an identical snapshot clears stale and reuses object references.
        yield* SubscriptionRef.set(
          localSub.sessionRef,
          Option.some(
            makeSession({
              [WS_METHODS.sharedBackendSubscribe]: () => Stream.fromQueue(localQueue2),
            }),
          ),
        );
        yield* Queue.offer(localQueue2, makeSnapshot({ updatedAt: "2026-10-01T00:01:00.000Z" }));
        yield* waitForAtom(registry, localStateAtom, (value) => value.stale === false);
        expect(registry.get(sharedBackend.statusValueAtom(LOCAL_ENV.environmentId))).toBe(
          localSnapshotBeforeReconnect,
        );

        // Null environmentId returns clean empty defaults.
        expect(registry.get(sharedBackend.statusValueAtom(null))).toBeNull();
        expect(registry.get(sharedBackend.stateValueAtom(null))).toEqual({
          support: "unknown",
          snapshot: null,
          stale: false,
        });
      }),
  );

  it.effect(
    "recovers cleanly from RpcClientError transport loss when the next session connects",
    () =>
      Effect.gen(function* () {
        const nextQueue = yield* Queue.unbounded<SharedBackendStatusSnapshot>();
        const initialSnapshot = makeSnapshot({ updatedAt: "2026-10-01T00:01:00.000Z" });
        const { supervisor, sessionRef } = yield* makeSupervisorFor(
          LOCAL_ENV,
          Option.some(
            makeSession({
              [WS_METHODS.sharedBackendSubscribe]: () =>
                Stream.concat(
                  Stream.make(initialSnapshot),
                  Stream.fail(
                    new RpcClientError.RpcClientError({
                      reason: new RpcClientError.RpcClientDefect({
                        message: "socket closed",
                        cause: new Error("socket closed"),
                      }),
                    }),
                  ),
                ),
            }),
          ),
        );

        const stateRef = yield* makeEnvironmentSharedBackendState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        );

        const staleState = yield* waitForRef(
          stateRef,
          (value) => value.support === "supported" && value.stale === true,
        );
        expect(staleState.snapshot).toEqual(initialSnapshot);

        // Reconnecting replaces the session and delivers a fresh snapshot.
        const freshSnapshot = makeSnapshot({ updatedAt: "2026-10-01T00:02:00.000Z" });
        yield* SubscriptionRef.set(
          sessionRef,
          Option.some(
            makeSession({
              [WS_METHODS.sharedBackendSubscribe]: () => Stream.fromQueue(nextQueue),
            }),
          ),
        );
        yield* Queue.offer(nextQueue, freshSnapshot);
        const recovered = yield* waitForRef(
          stateRef,
          (value) => value.stale === false && value.snapshot?.updatedAt === freshSnapshot.updatedAt,
        );
        expect(recovered.snapshot).toEqual(freshSnapshot);
      }),
  );

  it.effect(
    "degrades gracefully on older servers lacking sharedBackend.* RPCs and falls back to getStatus when available",
    () =>
      Effect.gen(function* () {
        const legacyEnv = yield* makeSupervisorFor(
          LEGACY_ENV,
          Option.some(
            makeSession({
              [WS_METHODS.sharedBackendSubscribe]: () =>
                Stream.die("Unknown request tag: sharedBackend.subscribe"),
              [WS_METHODS.sharedBackendGetStatus]: () =>
                Effect.die("Unknown request tag: sharedBackend.getStatus"),
            }),
          ),
        );
        const partialEnv = yield* makeSupervisorFor(
          RELAY_ENV,
          Option.some(
            makeSession({
              [WS_METHODS.sharedBackendSubscribe]: () =>
                Stream.die("Unknown request tag: sharedBackend.subscribe"),
              [WS_METHODS.sharedBackendGetStatus]: () =>
                Effect.succeed(makeSnapshot({ chatMode: "standard", pools: [] })),
            }),
          ),
        );

        const runtime = Atom.runtime(
          makeRegistryLayer(
            new Map([
              [LEGACY_ENV.environmentId, legacyEnv.supervisor],
              [RELAY_ENV.environmentId, partialEnv.supervisor],
            ]),
          ),
        );
        const sharedBackend = createSharedBackendEnvironmentAtoms(runtime);
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        const legacyStateAtom = sharedBackend.stateValueAtom(LEGACY_ENV.environmentId);
        const partialStateAtom = sharedBackend.stateValueAtom(RELAY_ENV.environmentId);
        const legacyQueryAtom = sharedBackend.statusQuery({
          environmentId: LEGACY_ENV.environmentId,
          input: {},
        });

        const unmountLegacy = registry.mount(legacyStateAtom);
        const unmountPartial = registry.mount(partialStateAtom);
        const unmountLegacyQuery = registry.mount(legacyQueryAtom);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unmountLegacy();
            unmountPartial();
            unmountLegacyQuery();
          }),
        );

        const legacyState = yield* waitForAtom(
          registry,
          legacyStateAtom,
          (value) => value.support === "unsupported",
        );
        const partialState = yield* waitForAtom(
          registry,
          partialStateAtom,
          (value) => value.support === "supported",
        );

        expect(legacyState).toEqual({
          support: "unsupported",
          snapshot: null,
          stale: false,
        });
        expect(partialState.snapshot).toMatchObject({
          chatMode: "standard",
          pools: [],
        });

        const queryResult = yield* waitForAtom(
          registry,
          legacyQueryAtom,
          (value) => value._tag === "Success",
        );
        expect(queryResult._tag).toBe("Success");
        if (queryResult._tag === "Success") {
          expect(queryResult.value).toBeNull();
        }
      }),
  );

  it.effect(
    "executes all typed Shared Backend commands scoped by environmentId and maps legacy defects cleanly",
    () =>
      Effect.gen(function* () {
        const calls: Array<{
          readonly environmentId: EnvironmentId;
          readonly method: string;
          readonly input: unknown;
        }> = [];
        const agyId = ProviderInstanceId.make("antigravity");
        const snapshot = makeSnapshot();

        const makeModernClient = (environmentId: EnvironmentId): Record<string, unknown> => ({
          [WS_METHODS.serverUpdateSettings]: (input: unknown) =>
            Effect.sync(() => {
              calls.push({ environmentId, method: WS_METHODS.serverUpdateSettings, input });
              return DEFAULT_SERVER_SETTINGS;
            }),
          [WS_METHODS.sharedBackendSetConcurrency]: (input: unknown) =>
            Effect.sync(() => {
              calls.push({
                environmentId,
                method: WS_METHODS.sharedBackendSetConcurrency,
                input,
              });
              return snapshot;
            }),
          [WS_METHODS.sharedBackendRotatePool]: (input: unknown) =>
            Effect.sync(() => {
              calls.push({ environmentId, method: WS_METHODS.sharedBackendRotatePool, input });
              return snapshot;
            }),
          [WS_METHODS.sharedBackendStopPool]: (input: unknown) =>
            Effect.sync(() => {
              calls.push({ environmentId, method: WS_METHODS.sharedBackendStopPool, input });
              return snapshot;
            }),
        });

        const localSup = yield* makeSupervisorFor(
          LOCAL_ENV,
          Option.some(makeSession(makeModernClient(LOCAL_ENV.environmentId))),
        );
        const legacySup = yield* makeSupervisorFor(
          LEGACY_ENV,
          Option.some(
            makeSession({
              [WS_METHODS.sharedBackendSetConcurrency]: () =>
                Effect.die("Unknown request tag: sharedBackend.setConcurrency"),
              [WS_METHODS.sharedBackendRotatePool]: () =>
                Effect.die("Unknown request tag: sharedBackend.rotatePool"),
              [WS_METHODS.sharedBackendStopPool]: () =>
                Effect.die("Unknown request tag: sharedBackend.stopPool"),
            }),
          ),
        );

        const runtime = Atom.runtime(
          makeRegistryLayer(
            new Map([
              [LOCAL_ENV.environmentId, localSup.supervisor],
              [LEGACY_ENV.environmentId, legacySup.supervisor],
            ]),
          ),
        );
        const sharedBackend = createSharedBackendEnvironmentAtoms(runtime);
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        yield* Effect.promise(async () => {
          expect(
            (
              await sharedBackend.setChatMode.run(registry, {
                environmentId: LOCAL_ENV.environmentId,
                input: "shared-backend",
              })
            )._tag,
          ).toBe("Success");
          expect(
            (
              await sharedBackend.setChatMode.run(registry, {
                environmentId: LOCAL_ENV.environmentId,
                input: { mode: "standard" },
              })
            )._tag,
          ).toBe("Success");
          expect(
            (
              await sharedBackend.setSharedBackendConcurrency.run(registry, {
                environmentId: LOCAL_ENV.environmentId,
                input: { instanceId: agyId, maxActiveThreads: 6 },
              })
            )._tag,
          ).toBe("Success");
          expect(
            (
              await sharedBackend.setSharedBackendInstanceModel.run(registry, {
                environmentId: LOCAL_ENV.environmentId,
                input: {
                  instanceId: agyId,
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gemini-pro",
                    options: [{ id: "effort", value: "high" }],
                  },
                },
              })
            )._tag,
          ).toBe("Success");
          expect(
            (
              await sharedBackend.rotateSharedBackendPool.run(registry, {
                environmentId: LOCAL_ENV.environmentId,
                input: { poolId: SharedBackendPoolId.make("pool-1"), instanceId: agyId },
              })
            )._tag,
          ).toBe("Success");
          expect(
            (
              await sharedBackend.stopSharedBackendPool.run(registry, {
                environmentId: LOCAL_ENV.environmentId,
                input: { instanceId: agyId },
              })
            )._tag,
          ).toBe("Success");

          // Legacy server defects are mapped to typed EnvironmentRpcUnavailableError.
          const legacyFailures = await Promise.all([
            sharedBackend.setSharedBackendConcurrency.run(registry, {
              environmentId: LEGACY_ENV.environmentId,
              input: { maxActiveThreads: 4 },
            }),
            sharedBackend.rotateSharedBackendPool.run(registry, {
              environmentId: LEGACY_ENV.environmentId,
              input: {},
            }),
            sharedBackend.stopSharedBackendPool.run(registry, {
              environmentId: LEGACY_ENV.environmentId,
              input: {},
            }),
          ]);
          for (const result of legacyFailures) {
            expect(result._tag).toBe("Failure");
            if (result._tag === "Failure") {
              const failure = squashAtomCommandFailure(result);
              expect(failure).toBeInstanceOf(EnvironmentRpcUnavailableError);
              expect((failure as EnvironmentRpcUnavailableError).message).toContain("Legacy Host");
            }
          }
        });

        expect(calls).toEqual([
          {
            environmentId: LOCAL_ENV.environmentId,
            method: WS_METHODS.serverUpdateSettings,
            input: { patch: { chatMode: "shared-backend" } },
          },
          {
            environmentId: LOCAL_ENV.environmentId,
            method: WS_METHODS.serverUpdateSettings,
            input: { patch: { chatMode: "standard" } },
          },
          {
            environmentId: LOCAL_ENV.environmentId,
            method: WS_METHODS.sharedBackendSetConcurrency,
            input: { instanceId: agyId, maxActiveThreads: 6 },
          },
          {
            environmentId: LOCAL_ENV.environmentId,
            method: WS_METHODS.serverUpdateSettings,
            input: {
              patch: {
                sharedBackend: {
                  instances: {
                    [agyId]: {
                      modelSelection: {
                        instanceId: agyId,
                        model: "gemini-pro",
                        options: [{ id: "effort", value: "high" }],
                      },
                    },
                  },
                },
              },
            },
          },
          {
            environmentId: LOCAL_ENV.environmentId,
            method: WS_METHODS.sharedBackendRotatePool,
            input: { poolId: SharedBackendPoolId.make("pool-1"), instanceId: agyId },
          },
          {
            environmentId: LOCAL_ENV.environmentId,
            method: WS_METHODS.sharedBackendStopPool,
            input: { instanceId: agyId },
          },
        ]);
      }),
  );
});
