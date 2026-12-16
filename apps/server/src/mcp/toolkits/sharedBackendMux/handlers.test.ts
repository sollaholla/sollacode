import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  SharedBackendPoolId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpBody, HttpClient, HttpRouter } from "effect/unstable/http";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import {
  SharedBackendMuxBroker,
  SharedBackendMuxBrokerLive,
} from "../../../provider/sharedBackend/SharedBackendMuxBroker.ts";
import { makeSharedThreadMultiplexer } from "../../../provider/sharedBackend/SharedThreadMultiplexer.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import { SHARED_BACKEND_MUX_MCP_INSTRUCTIONS } from "../../McpServerInstructions.ts";
import { mcpToolsForThreadScope } from "../../McpToolCatalog.ts";
import { SHARED_BACKEND_MUX_TOOL_NAMES } from "./tools.ts";

const environmentId = EnvironmentId.make("env-mux-http-test");
const instanceId = ProviderInstanceId.make("antigravity");
const projectId = ProjectId.make("project-acme");

const makeMcpTestServerLayer = (maxBodyBytes?: number) => {
  const envLayer = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.die("unused"),
    }),
  );
  const routes = Layer.mergeAll(
    McpHttpServer.SharedBackendMuxToolkitRegistrationLive,
    McpHttpServer.McpTransportLive,
  );
  const httpServed = HttpRouter.serve(routes, { disableLogger: true });

  const base = httpServed.pipe(
    Layer.provideMerge(McpSessionRegistry.layer),
    Layer.provideMerge(SharedBackendMuxBrokerLive),
    Layer.provideMerge(envLayer),
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provideMerge(NodeServices.layer),
  );
  return maxBodyBytes !== undefined
    ? base.pipe(Layer.provide(Layer.succeed(McpHttpServer.McpMaxBodyBytes, maxBodyBytes)))
    : base;
};

const decodeJsonSync = Schema.decodeUnknownSync(Schema.UnknownFromJsonString);
const encodeJsonSync = Schema.encodeSync(Schema.UnknownFromJsonString);

const postMcpJson = (
  httpClient: HttpClient.HttpClient,
  authorizationHeader: string,
  body: string,
  sessionId?: string,
) =>
  Effect.gen(function* () {
    const response = yield* httpClient.post("/mcp", {
      headers: {
        authorization: authorizationHeader,
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: HttpBody.text(body, "application/json"),
    });
    const text = yield* response.text;
    return {
      status: response.status,
      sessionId: response.headers["mcp-session-id"] ?? null,
      json: text.length > 0 ? decodeJsonSync(text) : null,
    };
  });

const openMcpSession = (httpClient: HttpClient.HttpClient, authorizationHeader: string) =>
  Effect.gen(function* () {
    const res = yield* postMcpJson(
      httpClient,
      authorizationHeader,
      encodeJsonSync({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      }),
    );
    if (!res.sessionId) {
      return yield* Effect.die(
        new Error(`Expected mcp-session-id header from initialize (status=${res.status})`),
      );
    }
    return { status: res.status, sessionId: res.sessionId, json: res.json };
  });

describe("SharedBackendMuxToolkit HTTP scoping, isolation, and hardening", () => {
  it("scopes catalog visibility strictly to shared-backend-mux credentials", () => {
    const regularTools = mcpToolsForThreadScope({
      threadId: ThreadId.make("thread-regular-1"),
      capabilities: new Set(McpSessionRegistry.DEFAULT_MCP_CAPABILITIES),
    }).map((t) => t.name);
    for (const muxName of SHARED_BACKEND_MUX_TOOL_NAMES) {
      expect(regularTools).not.toContain(muxName);
    }

    const poolTools = mcpToolsForThreadScope({
      threadId: ThreadId.make("shared-backend-pool:pool-1"),
      capabilities: new Set(McpSessionRegistry.SHARED_BACKEND_MUX_MCP_CAPABILITIES),
    }).map((t) => t.name);
    expect(new Set(poolTools)).toEqual(SHARED_BACKEND_MUX_TOOL_NAMES);
  });

  it.effect(
    "enforces strict pool credential isolation, multi-worktree metadata, and rejects cross-pool & non-mux calls over live HTTP /mcp",
    () =>
      Effect.gen(function* () {
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const broker = yield* SharedBackendMuxBroker;
        const httpClient = yield* HttpClient.HttpClient;

        const poolAId = SharedBackendPoolId.make("pool-a");
        const poolBId = SharedBackendPoolId.make("pool-b");

        const muxA = yield* makeSharedThreadMultiplexer({
          poolId: poolAId,
          instanceId,
          initialMaxActiveThreads: 4,
        });
        const muxB = yield* makeSharedThreadMultiplexer({
          poolId: poolBId,
          instanceId,
          initialMaxActiveThreads: 4,
        });

        yield* muxA.submitTurn({
          threadId: ThreadId.make("thread-a1"),
          turnId: TurnId.make("turn-a1"),
          prompt: "Inspect worktree alpha",
          previousMessages: [
            { role: "user", text: "Earlier question" },
            { role: "assistant", text: "Earlier answer" },
          ],
          workingDirectory: "/Users/me/.solla/worktrees/acme/wt-alpha",
          worktreePath: "/Users/me/.solla/worktrees/acme/wt-alpha",
          projectWorkspaceRoot: "/Users/me/acme",
          branch: "feat/alpha",
          projectId,
          surface: "chat",
          submittedAt: "2026-12-15T12:00:00.000Z",
        });
        yield* muxB.submitTurn({
          threadId: ThreadId.make("thread-b1"),
          turnId: TurnId.make("turn-b1"),
          prompt: "Secret pool B prompt",
          workingDirectory: "/Users/me/other-project",
          worktreePath: null,
          projectWorkspaceRoot: "/Users/me/other-project",
          branch: "main",
          projectId: ProjectId.make("project-other"),
          surface: "chat",
          submittedAt: "2026-12-15T12:00:00.000Z",
        });

        const poolACred = yield* registry.issue({
          threadId: ThreadId.make("shared-backend-pool:pool-a"),
          providerInstanceId: instanceId,
          capabilities: new Set(McpSessionRegistry.SHARED_BACKEND_MUX_MCP_CAPABILITIES),
        });
        const poolBCred = yield* registry.issue({
          threadId: ThreadId.make("shared-backend-pool:pool-b"),
          providerInstanceId: instanceId,
          capabilities: new Set(McpSessionRegistry.SHARED_BACKEND_MUX_MCP_CAPABILITIES),
        });
        const regularCred = yield* registry.issue({
          threadId: ThreadId.make("thread-regular-1"),
          providerInstanceId: instanceId,
          capabilities: new Set(McpSessionRegistry.DEFAULT_MCP_CAPABILITIES),
        });
        const reviewerCred = yield* registry.issue({
          threadId: ThreadId.make("vibe-review:item-1"),
          providerInstanceId: instanceId,
          capabilities: new Set([...McpSessionRegistry.DEFAULT_MCP_CAPABILITIES, "vibe"]),
        });

        yield* broker.register({
          poolId: poolAId,
          providerSessionId: poolACred.config.providerSessionId,
          multiplexer: muxA,
        });
        yield* broker.register({
          poolId: poolBId,
          providerSessionId: poolBCred.config.providerSessionId,
          multiplexer: muxB,
        });

        // 1. Pool A initialize receives shared-backend mux instructions
        const initRes = yield* openMcpSession(httpClient, poolACred.config.authorizationHeader);
        expect(initRes.status).toBe(200);
        const initPayload = initRes.json as { result?: { instructions?: string } };
        expect(initPayload.result?.instructions).toBe(SHARED_BACKEND_MUX_MCP_INSTRUCTIONS);
        const poolASessionId = initRes.sessionId;

        // 2. Pool A tools/list sees ONLY the 5 mux_* tools
        const poolListRes = yield* postMcpJson(
          httpClient,
          poolACred.config.authorizationHeader,
          encodeJsonSync({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
          poolASessionId,
        );
        const poolToolNames = (
          (poolListRes.json as { result?: { tools?: Array<{ name: string }> } }).result?.tools ?? []
        ).map((t) => t.name);
        expect(new Set(poolToolNames)).toEqual(SHARED_BACKEND_MUX_TOOL_NAMES);

        // 3. Regular chat & Vibe reviewer NEVER see mux_* tools in tools/list
        for (const cred of [regularCred, reviewerCred]) {
          const session = yield* openMcpSession(httpClient, cred.config.authorizationHeader);
          const listRes = yield* postMcpJson(
            httpClient,
            cred.config.authorizationHeader,
            encodeJsonSync({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
            session.sessionId,
          );
          const names = (
            (listRes.json as { result?: { tools?: Array<{ name: string }> } }).result?.tools ?? []
          ).map((t) => t.name);
          for (const muxName of SHARED_BACKEND_MUX_TOOL_NAMES) {
            expect(names).not.toContain(muxName);
          }

          // Calling mux_list_active_threads with a non-pool token is rejected cleanly (-32601)
          const deniedMuxCall = yield* postMcpJson(
            httpClient,
            cred.config.authorizationHeader,
            encodeJsonSync({
              jsonrpc: "2.0",
              id: 4,
              method: "tools/call",
              params: { name: "mux_list_active_threads", arguments: {} },
            }),
            session.sessionId,
          );
          expect(deniedMuxCall.status).toBe(200);
          expect((deniedMuxCall.json as { error?: { code?: number } }).error?.code).toBe(-32601);
        }

        // 4. Pool A credential is rejected when calling non-mux tools (reply_to_message, present_ship_it)
        for (const forbiddenTool of ["reply_to_message", "present_ship_it"]) {
          const deniedNonMux = yield* postMcpJson(
            httpClient,
            poolACred.config.authorizationHeader,
            encodeJsonSync({
              jsonrpc: "2.0",
              id: 5,
              method: "tools/call",
              params: { name: forbiddenTool, arguments: {} },
            }),
            poolASessionId,
          );
          expect(deniedNonMux.status).toBe(200);
          expect((deniedNonMux.json as { error?: { code?: number } }).error?.code).toBe(-32601);
        }

        // 5a. mux_get_status({ includeNewlyAdmitted: false }) does NOT consume unannounced threads
        const statusPeekRes = yield* postMcpJson(
          httpClient,
          poolACred.config.authorizationHeader,
          encodeJsonSync({
            jsonrpc: "2.0",
            id: 51,
            method: "tools/call",
            params: { name: "mux_get_status", arguments: { includeNewlyAdmitted: false } },
          }),
          poolASessionId,
        );
        const statusPeek = decodeJsonSync(
          (
            statusPeekRes.json as {
              result: { content: Array<{ text: string }> };
            }
          ).result.content[0]!.text,
        ) as { newlyAdmitted: Array<{ threadId: string }> };
        expect(statusPeek.newlyAdmitted).toHaveLength(0);

        // Next mux_get_status({}) still observes and consumes the unannounced thread
        const statusConsumeRes = yield* postMcpJson(
          httpClient,
          poolACred.config.authorizationHeader,
          encodeJsonSync({
            jsonrpc: "2.0",
            id: 52,
            method: "tools/call",
            params: { name: "mux_get_status", arguments: {} },
          }),
          poolASessionId,
        );
        const statusConsume = decodeJsonSync(
          (
            statusConsumeRes.json as {
              result: { content: Array<{ text: string }> };
            }
          ).result.content[0]!.text,
        ) as { newlyAdmitted: Array<{ threadId: string }> };
        expect(statusConsume.newlyAdmitted.map((t) => t.threadId)).toEqual(["thread-a1"]);

        // 5b. mux_list_active_threads({ includeHistory: false }) omits previousMessages
        const listNoHistoryRes = yield* postMcpJson(
          httpClient,
          poolACred.config.authorizationHeader,
          encodeJsonSync({
            jsonrpc: "2.0",
            id: 53,
            method: "tools/call",
            params: { name: "mux_list_active_threads", arguments: { includeHistory: false } },
          }),
          poolASessionId,
        );
        const listNoHistory = decodeJsonSync(
          (
            listNoHistoryRes.json as {
              result: { content: Array<{ text: string }> };
            }
          ).result.content[0]!.text,
        ) as { activeThreads: Array<{ previousMessages: Array<unknown> }> };
        expect(listNoHistory.activeThreads[0]?.previousMessages).toEqual([]);

        // 5c. Pool A reads its own thread with full multi-worktree metadata & previousMessages
        const listActiveRes = yield* postMcpJson(
          httpClient,
          poolACred.config.authorizationHeader,
          encodeJsonSync({
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: { name: "mux_list_active_threads", arguments: {} },
          }),
          poolASessionId,
        );
        const listContent = decodeJsonSync(
          (
            listActiveRes.json as {
              result: { content: Array<{ text: string }> };
            }
          ).result.content[0]!.text,
        ) as {
          poolId: string;
          activeThreads: Array<{
            threadId: string;
            workingDirectory: string;
            worktreePath: string | null;
            projectWorkspaceRoot: string | null;
            branch: string | null;
            previousMessages: Array<{ role: string; text: string }>;
          }>;
        };
        expect(listContent.poolId).toBe("pool-a");
        expect(listContent.activeThreads).toHaveLength(1);
        expect(listContent.activeThreads[0]).toMatchObject({
          threadId: "thread-a1",
          workingDirectory: "/Users/me/.solla/worktrees/acme/wt-alpha",
          worktreePath: "/Users/me/.solla/worktrees/acme/wt-alpha",
          projectWorkspaceRoot: "/Users/me/acme",
          branch: "feat/alpha",
        });
        expect(listContent.activeThreads[0]?.previousMessages).toHaveLength(2);

        // 6. Pool A CANNOT access or complete Pool B's thread!
        const crossPoolRead = yield* postMcpJson(
          httpClient,
          poolACred.config.authorizationHeader,
          encodeJsonSync({
            jsonrpc: "2.0",
            id: 7,
            method: "tools/call",
            params: { name: "mux_read_thread", arguments: { threadId: "thread-b1" } },
          }),
          poolASessionId,
        );
        const crossPoolParsed = decodeJsonSync(
          (
            crossPoolRead.json as {
              result: { content: Array<{ text: string }> };
            }
          ).result.content[0]!.text,
        ) as { ok: boolean; errorCode?: string };
        expect(crossPoolParsed.ok).toBe(false);
        expect(crossPoolParsed.errorCode).toBe("UNKNOWN_THREAD");

        // 7. Malformed JSON returns HTTP 400 + JSON-RPC -32700 parse error
        const malformedRes = yield* postMcpJson(
          httpClient,
          poolACred.config.authorizationHeader,
          "{not valid json",
        );
        expect(malformedRes.status).toBe(400);
        expect((malformedRes.json as { error?: { code?: number } }).error?.code).toBe(-32700);
      }).pipe(Effect.scoped, Effect.provide(makeMcpTestServerLayer())),
  );

  it.effect("returns HTTP 413 with clean JSON-RPC error on oversized /mcp request body", () =>
    Effect.gen(function* () {
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const httpClient = yield* HttpClient.HttpClient;

      const cred = yield* registry.issue({
        threadId: ThreadId.make("shared-backend-pool:pool-limit"),
        providerInstanceId: instanceId,
        capabilities: new Set(McpSessionRegistry.SHARED_BACKEND_MUX_MCP_CAPABILITIES),
      });

      const oversized = encodeJsonSync({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { padding: "x".repeat(1024) },
      });
      const res = yield* postMcpJson(httpClient, cred.config.authorizationHeader, oversized);
      expect(res.status).toBe(413);
      expect((res.json as { error?: { code?: number } }).error?.code).toBe(-32600);
    }).pipe(Effect.scoped, Effect.provide(makeMcpTestServerLayer(256))),
  );
});
