/**
 * SharedBackendMuxBroker — core pool-credential to multiplexer binding registry.
 *
 * Decouples `McpHttpServer` / `SharedBackendMuxToolkit` from `ProviderService`
 * and `SharedBackendPoolManager` so the server dependency graph stays acyclic
 * and Pool A's bearer credential can NEVER inspect or complete Pool B's threads.
 *
 * @module provider/sharedBackend/SharedBackendMuxBroker
 */
import type { SharedBackendPoolId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import type { SharedThreadMultiplexerShape } from "./SharedThreadMultiplexer.ts";

export interface SharedBackendMuxBinding {
  readonly poolId: SharedBackendPoolId;
  readonly providerSessionId: string;
  readonly multiplexer: SharedThreadMultiplexerShape;
}

export interface SharedBackendMuxBrokerShape {
  /** Bind a scoped MCP `providerSessionId` credential exclusively to one pool's multiplexer. */
  readonly register: (binding: SharedBackendMuxBinding) => Effect.Effect<void>;
  /** Unbind a pool credential when the pool closes or rotates credentials. */
  readonly unregister: (providerSessionId: string) => Effect.Effect<void>;
  /** Resolve the multiplexer exclusively owned by `providerSessionId`. */
  readonly resolveByProviderSessionId: (
    providerSessionId: string,
  ) => Effect.Effect<SharedBackendMuxBinding | undefined>;
}

export class SharedBackendMuxBroker extends Context.Service<
  SharedBackendMuxBroker,
  SharedBackendMuxBrokerShape
>()("t3/provider/sharedBackend/SharedBackendMuxBroker") {}

export const makeSharedBackendMuxBroker = Effect.fn("SharedBackendMuxBroker.make")(function* () {
  const bindingsRef = yield* Ref.make(new Map<string, SharedBackendMuxBinding>());

  const register: SharedBackendMuxBrokerShape["register"] = Effect.fn(
    "SharedBackendMuxBroker.register",
  )(function* (binding) {
    yield* Ref.update(bindingsRef, (current) => {
      const next = new Map(current);
      next.set(binding.providerSessionId, binding);
      return next;
    });
  });

  const unregister: SharedBackendMuxBrokerShape["unregister"] = Effect.fn(
    "SharedBackendMuxBroker.unregister",
  )(function* (providerSessionId) {
    yield* Ref.update(bindingsRef, (current) => {
      if (!current.has(providerSessionId)) return current;
      const next = new Map(current);
      next.delete(providerSessionId);
      return next;
    });
  });

  const resolveByProviderSessionId: SharedBackendMuxBrokerShape["resolveByProviderSessionId"] =
    Effect.fn("SharedBackendMuxBroker.resolveByProviderSessionId")(function* (providerSessionId) {
      const current = yield* Ref.get(bindingsRef);
      return current.get(providerSessionId);
    });

  return SharedBackendMuxBroker.of({
    register,
    unregister,
    resolveByProviderSessionId,
  });
});

export const SharedBackendMuxBrokerLive = Layer.effect(
  SharedBackendMuxBroker,
  makeSharedBackendMuxBroker(),
);
