import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthAdministrativeScopes,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentAuthorizationError,
  ProviderInstanceId,
  type SharedBackendError,
  type SharedBackendStatusSnapshot,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { SharedBackendServiceLive } from "../provider/Layers/SharedBackendService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { enforceRpcGroupScopes, makeWsRpcSessionContext } from "./shared.ts";
import { makeSharedBackendRpcHandlers } from "./sharedBackendHandlers.ts";

function makeSession(
  scopes: ReadonlyArray<EnvironmentAuth.AuthenticatedSession["scopes"][number]>,
): EnvironmentAuth.AuthenticatedSession {
  return {
    sessionId: AuthSessionId.make("sess-shared-backend-test"),
    subject: "studio-mac",
    method: "bearer-access-token",
    scopes: [...scopes],
  };
}

function asSnapshotEffect(
  value: unknown,
): Effect.Effect<SharedBackendStatusSnapshot, SharedBackendError | EnvironmentAuthorizationError> {
  return value as Effect.Effect<
    SharedBackendStatusSnapshot,
    SharedBackendError | EnvironmentAuthorizationError
  >;
}

describe("sharedBackend WS RPC handlers", () => {
  it.effect(
    "serves getStatus, subscribe, setConcurrency, rotatePool, and stopPool and notifies subscribers",
    () =>
      Effect.gen(function* () {
        const ctx = yield* makeWsRpcSessionContext(makeSession([...AuthAdministrativeScopes]));
        const rawHandlers = yield* makeSharedBackendRpcHandlers(ctx);
        const handlers = enforceRpcGroupScopes(ctx, rawHandlers);
        const serverSettings = yield* ServerSettings.ServerSettingsService;
        const agyId = ProviderInstanceId.make("antigravity");

        const initial = yield* asSnapshotEffect(
          handlers[WS_METHODS.sharedBackendGetStatus]({}, {} as never),
        );
        expect(initial.chatMode).toBe("standard");
        expect(initial.pools).toEqual([]);
        expect(initial.threads).toEqual([]);

        const stream = handlers[WS_METHODS.sharedBackendSubscribe](
          {},
          {} as never,
        ) as unknown as Stream.Stream<SharedBackendStatusSnapshot>;

        const firstReceived = yield* Deferred.make<void>();
        const updatesFiber = yield* stream.pipe(
          Stream.tap(() => Deferred.succeed(firstReceived, undefined)),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkScoped,
        );

        // Wait deterministically until the initial snapshot is delivered so the
        // live subscription is guaranteed to be attached before mutations run.
        yield* Deferred.await(firstReceived);

        yield* asSnapshotEffect(
          handlers[WS_METHODS.sharedBackendSetConcurrency]({ maxActiveThreads: 6 }, {} as never),
        );
        yield* asSnapshotEffect(
          handlers[WS_METHODS.sharedBackendSetConcurrency](
            { instanceId: agyId, maxActiveThreads: 10 },
            {} as never,
          ),
        );

        const persisted = yield* serverSettings.getSettings;
        expect(persisted.sharedBackend.maxActiveThreads).toBe(6);
        expect(persisted.sharedBackend.instances[agyId]?.maxActiveThreads).toBe(10);

        const updates = yield* Fiber.join(updatesFiber);
        expect(updates).toHaveLength(3);

        const rotated = yield* asSnapshotEffect(
          handlers[WS_METHODS.sharedBackendRotatePool]({ instanceId: agyId }, {} as never),
        );
        expect(rotated.pools).toEqual([]);

        const stopped = yield* asSnapshotEffect(
          handlers[WS_METHODS.sharedBackendStopPool]({ instanceId: agyId }, {} as never),
        );
        expect(stopped.pools).toEqual([]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          SharedBackendServiceLive.pipe(
            Layer.provideMerge(ServerSettings.layerTest()),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect("enforces read vs operate scopes on sharedBackend RPCs", () =>
    Effect.gen(function* () {
      const readOnlyCtx = yield* makeWsRpcSessionContext(makeSession([AuthOrchestrationReadScope]));
      const rawHandlers = yield* makeSharedBackendRpcHandlers(readOnlyCtx);
      const handlers = enforceRpcGroupScopes(readOnlyCtx, rawHandlers);

      const status = yield* asSnapshotEffect(
        handlers[WS_METHODS.sharedBackendGetStatus]({}, {} as never),
      );
      expect(status.chatMode).toBe("standard");

      const mutateExit = yield* Effect.exit(
        asSnapshotEffect(
          handlers[WS_METHODS.sharedBackendSetConcurrency]({ maxActiveThreads: 8 }, {} as never),
        ),
      );
      expect(mutateExit._tag).toBe("Failure");
      if (mutateExit._tag === "Failure") {
        const reason = mutateExit.cause.reasons[0];
        const err = reason?._tag === "Fail" ? reason.error : null;
        expect(err).toBeInstanceOf(EnvironmentAuthorizationError);
        expect((err as EnvironmentAuthorizationError).requiredScope).toBe(
          AuthOrchestrationOperateScope,
        );
      }

      const rotateExit = yield* Effect.exit(
        asSnapshotEffect(handlers[WS_METHODS.sharedBackendRotatePool]({}, {} as never)),
      );
      expect(rotateExit._tag).toBe("Failure");

      const stopExit = yield* Effect.exit(
        asSnapshotEffect(handlers[WS_METHODS.sharedBackendStopPool]({}, {} as never)),
      );
      expect(stopExit._tag).toBe("Failure");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        SharedBackendServiceLive.pipe(
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});
