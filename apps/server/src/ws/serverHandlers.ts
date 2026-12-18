import * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";
import {
  type OrchestrationCommand,
  OrchestrationDispatchCommandError,
  type RpcClientId,
} from "@t3tools/contracts";

import type * as ProviderAccountSwitch from "../provider/providerAccountSwitch.ts";
import { makeActivityPushAndAuthServerHandlers } from "./server/activityPushAndAuthHandlers.ts";
import { makeConfigAndProviderServerHandlers } from "./server/configAndProviderHandlers.ts";
import { makeDeviceAndStreamServerHandlers } from "./server/deviceAndStreamHandlers.ts";
import { makeMaintenanceServerHandlers } from "./server/maintenanceHandlers.ts";
import { type ServerWsHandlers, type WsRpcSessionContext } from "./shared.ts";

export const makeServerRpcHandlers = (
  ctx: WsRpcSessionContext,
  deps: {
    readonly dispatchNormalizedCommand: (
      command: OrchestrationCommand,
    ) => Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError>;
    readonly providerAccountSwitch: ProviderAccountSwitch.ProviderAccountSwitch["Service"];
    readonly rpcClientIds: Ref.Ref<Set<RpcClientId>>;
  },
) =>
  Effect.gen(function* () {
    const configAndProviderHandlers = yield* makeConfigAndProviderServerHandlers(ctx, deps);
    const maintenanceHandlers = yield* makeMaintenanceServerHandlers(ctx, deps);
    const activityPushAndAuthHandlers = yield* makeActivityPushAndAuthServerHandlers(ctx, deps);
    const deviceAndStreamHandlers = yield* makeDeviceAndStreamServerHandlers(ctx);

    const handlers: ServerWsHandlers = {
      ...configAndProviderHandlers,
      ...maintenanceHandlers,
      ...activityPushAndAuthHandlers,
      ...deviceAndStreamHandlers,
    };
    return handlers;
  });
