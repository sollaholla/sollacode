/**
 * Test harness for Shared Backend pools: a real pool manager, the real
 * `shared-backend-mux` MCP HTTP endpoint, and a client that calls its tools
 * the way a provider session does.
 */
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpBody, HttpClient, HttpRouter } from "effect/unstable/http";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";
import { SharedBackendServiceLive } from "../Layers/SharedBackendService.ts";
import { SharedBackendMuxBrokerLive } from "../sharedBackend/SharedBackendMuxBroker.ts";
import {
  makeSharedBackendPoolManagerLive,
  type SharedBackendPoolManagerOptions,
} from "../sharedBackend/SharedBackendPoolManager.ts";

const decodeJsonSync = Schema.decodeUnknownSync(Schema.UnknownFromJsonString);
const encodeJsonSync = Schema.encodeSync(Schema.UnknownFromJsonString);

export interface PoolMcpEndpoint {
  readonly url: string;
  readonly authorizationHeader: string;
}

const mcpSessionIdsByAuth = new Map<string, string>();

const ensureMcpSessionId = (endpoint: PoolMcpEndpoint) =>
  Effect.gen(function* () {
    const key = `${endpoint.url}|${endpoint.authorizationHeader}`;
    const existing = mcpSessionIdsByAuth.get(key);
    if (existing) return existing;
    const httpClient = yield* HttpClient.HttpClient;
    const initRes = yield* httpClient.post(endpoint.url, {
      headers: {
        authorization: endpoint.authorizationHeader,
        accept: "application/json, text/event-stream",
      },
      body: HttpBody.text(
        encodeJsonSync({
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "mock-shared-host", version: "1.0.0" },
          },
        }),
        "application/json",
      ),
    });
    const sid = initRes.headers["mcp-session-id"];
    if (!sid) {
      return yield* Effect.die(
        new Error(`Expected mcp-session-id from initialize (status=${initRes.status})`),
      );
    }
    mcpSessionIdsByAuth.set(key, sid);
    return sid;
  });

/** Calls one pool MCP tool over HTTP and decodes its JSON text result. */
export function callPoolMcpTool<T>(
  endpoint: PoolMcpEndpoint,
  name: string,
  args: Record<string, unknown>,
): Effect.Effect<T> {
  return Effect.gen(function* () {
    const sessionId = yield* ensureMcpSessionId(endpoint);
    const httpClient = yield* HttpClient.HttpClient;
    const response = yield* httpClient.post(endpoint.url, {
      headers: {
        authorization: endpoint.authorizationHeader,
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId,
      },
      body: HttpBody.text(
        encodeJsonSync({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
        "application/json",
      ),
    });
    const responseText = yield* response.text;
    const payload = decodeJsonSync(responseText) as {
      result?: { content?: Array<{ text?: string }> };
      error?: { message?: string };
    };
    if (payload.error) {
      return yield* Effect.die(new Error(`MCP error for ${name}: ${payload.error.message}`));
    }
    const rawText = payload.result?.content?.[0]?.text ?? "{}";
    return decodeJsonSync(rawText) as T;
  }).pipe(Effect.provide(FetchHttpClient.layer), Effect.orDie);
}

/**
 * Pool manager, Shared Backend service and the mux MCP endpoint on a test HTTP
 * server. `extraLayer` supplies services the manager reads optionally, such as
 * a provider instance registry.
 */
export function makeSharedBackendPoolTestLayer<ROut = never>(input: {
  readonly poolManagerOptions?: SharedBackendPoolManagerOptions;
  readonly extraLayer?: Layer.Layer<ROut>;
  readonly environmentId?: EnvironmentId;
}) {
  const environmentId = input.environmentId ?? EnvironmentId.make("env-shared-pool-test");
  const envLayer = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.die("unused"),
    }),
  );
  const configLayer = Layer.fresh(
    ServerConfig.layerTest("/Users/me/acme", {
      prefix: "t3-shared-pool-mgr-",
    }),
  );
  const settingsLayer = ServerSettingsModule.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(configLayer),
  );
  const managerDependencies =
    input.extraLayer === undefined ? settingsLayer : Layer.merge(settingsLayer, input.extraLayer);
  const poolManagerLayer = makeSharedBackendPoolManagerLive(input.poolManagerOptions).pipe(
    Layer.provideMerge(SharedBackendMuxBrokerLive),
    Layer.provideMerge(managerDependencies),
  );
  const sharedBackendServiceLayer = SharedBackendServiceLive.pipe(
    Layer.provideMerge(poolManagerLayer),
    Layer.provideMerge(settingsLayer),
  );
  const mcpRoutes = Layer.mergeAll(
    McpHttpServer.SharedBackendMuxToolkitRegistrationLive,
    McpHttpServer.McpTransportLive,
  );
  const httpServed = HttpRouter.serve(mcpRoutes, { disableLogger: true });

  return httpServed.pipe(
    Layer.provideMerge(McpSessionRegistry.layer),
    Layer.provideMerge(sharedBackendServiceLayer),
    Layer.provideMerge(poolManagerLayer),
    Layer.provideMerge(envLayer),
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provideMerge(NodeServices.layer),
  );
}
