import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient } from "effect/unstable/http";

import { ServerEnvironment } from "../../../../environment/ServerEnvironment.ts";
import { RelayedEnvironments } from "../../../../relay/RelayedEnvironments.ts";

/** For tests: this computer alone, with nothing connected to it and no network. */
export const noConnectedComputers = Layer.mergeAll(
  Layer.mock(RelayedEnvironments)({
    sources: Effect.succeed([]),
    get: () => Effect.succeed(Option.none()),
  }),
  Layer.mock(ServerEnvironment)({
    getEnvironmentId: Effect.succeed(EnvironmentId.make("env-local")),
  }),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("A test tried to reach the network.")),
  ),
);
