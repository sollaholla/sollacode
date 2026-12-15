import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { SharedBackendService } from "../provider/Services/SharedBackendService.ts";
import { type SharedBackendWsHandlers, type WsRpcSessionContext } from "./shared.ts";

export const makeSharedBackendRpcHandlers = (ctx: WsRpcSessionContext) =>
  Effect.gen(function* () {
    const { observeRpcEffect, observeRpcStream } = ctx;
    const sharedBackend = yield* SharedBackendService;

    const handlers: SharedBackendWsHandlers = {
      [WS_METHODS.sharedBackendGetStatus]: (_input) =>
        observeRpcEffect(WS_METHODS.sharedBackendGetStatus, sharedBackend.getStatus, {
          "rpc.aggregate": "sharedBackend",
        }),
      [WS_METHODS.sharedBackendSubscribe]: (_input) =>
        observeRpcStream(
          WS_METHODS.sharedBackendSubscribe,
          Stream.unwrap(
            Effect.map(sharedBackend.subscribe, ({ latest, changes }) =>
              Stream.concat(Stream.make(latest), changes),
            ),
          ),
          { "rpc.aggregate": "sharedBackend" },
        ),
      [WS_METHODS.sharedBackendSetConcurrency]: (input) =>
        observeRpcEffect(
          WS_METHODS.sharedBackendSetConcurrency,
          sharedBackend.setConcurrency(input),
          {
            "rpc.aggregate": "sharedBackend",
          },
        ),
      [WS_METHODS.sharedBackendRotatePool]: (input) =>
        observeRpcEffect(WS_METHODS.sharedBackendRotatePool, sharedBackend.rotatePool(input), {
          "rpc.aggregate": "sharedBackend",
        }),
      [WS_METHODS.sharedBackendStopPool]: (input) =>
        observeRpcEffect(WS_METHODS.sharedBackendStopPool, sharedBackend.stopPool(input), {
          "rpc.aggregate": "sharedBackend",
        }),
    };
    return handlers;
  });
