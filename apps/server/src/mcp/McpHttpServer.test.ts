import { PreviewManager } from "../preview/Manager.ts";
import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  ORCHESTRATOR_THREAD_ID,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/unstable/ai";
import { HttpBody, HttpClient, HttpRouter, HttpServerResponse } from "effect/unstable/http";

import { T3_BROWSER_CONTROL_POLICY } from "../browserControlPolicy.ts";
import {
  SYSTEM_PROMPT_MEMORY_POLICY,
  WORKSPACE_STORAGE_POLICY,
} from "../provider/workspaceStoragePolicy.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import {
  SOLLA_MCP_SERVER_INSTRUCTIONS,
  SOLLA_TERMINAL_MCP_SERVER_INSTRUCTIONS,
  TERMINAL_AGENT_PROVIDER_INSTANCE_ID,
} from "./McpServerInstructions.ts";
import { REVIEWER_POLICY } from "../vibe/reviewerPolicy.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import { toolCallLimitHeaders, type ToolCallLimits } from "./toolWaits.ts";
import { SharedContextState } from "../provider/sharedContextState.ts";
import {
  clearSharedHost,
  registerSharedHostChat,
  registerSharedHostContext,
  setSharedBackendMaxSubagents,
  subscribeSharedHostObservations,
  unregisterSharedHostChat,
  type SharedLocalObservation,
} from "../provider/sharedConversationRegistry.ts";
import { sharedHostPrefix } from "../provider/Layers/sharedConversationProtocol.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";

const decodeJsonText = Schema.decodeUnknownEffect(Schema.UnknownFromJsonString);

const environmentId = EnvironmentId.make("environment-mcp-test");
const threadId = ThreadId.make("thread-mcp-test");
const tabId = PreviewTabId.make("tab-mcp-test");
const alternateTabId = PreviewTabId.make("tab-mcp-alternate");
const invocation = {
  environmentId,
  threadId,
  providerSessionId: "provider-session-mcp-test",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  initializePayload: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});
const TestLayer = McpHttpServer.PreviewToolkitRegistrationLive.pipe(
  Layer.provideMerge(McpServer.McpServer.layer),
  Layer.provideMerge(
    PreviewAutomationBroker.layer.pipe(
      Layer.provide(
        Layer.succeed(
          PreviewManager,
          PreviewManager.of({
            reportActivity: () => Effect.void,
            noteAgentActivity: () => Effect.succeed({ refused: false }),
            list: () => Effect.succeed({ sessions: [], serverEpoch: "epoch", revision: 0 }),
          } as never),
        ),
      ),
      Layer.provide(NodeServices.layer),
      Layer.provide(DesktopTelemetryReceiver.layerTest()),
      // The broker resolves a side chat to its parent thread before routing.
      // No thread shells here, so every scope resolves to its own thread.
      Layer.provide(
        Layer.succeed(
          ProjectionSnapshotQuery,
          ProjectionSnapshotQuery.of({
            getThreadShellById: () => Effect.succeed(Option.none()),
          } as never),
        ),
      ),
    ),
  ),
);

it("normalizes empty successful notification responses to accepted", () => {
  const notificationResponse = McpHttpServer.normalizeMcpHttpResponse(
    HttpServerResponse.text("", { status: 200, contentType: "application/json" }),
  );
  expect(notificationResponse.status).toBe(202);

  const resultResponse = McpHttpServer.normalizeMcpHttpResponse(
    HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id: 1, result: {} }),
  );
  expect(resultResponse.status).toBe(200);
});

it("removes non-object structured tool output from MCP responses", () => {
  for (const structuredContent of [null, ["invalid"], "invalid"] as const) {
    const response = McpHttpServer.normalizeMcpHttpResponse(
      HttpServerResponse.jsonUnsafe({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "completed" }], structuredContent },
      }),
    );
    expect(response.body._tag).toBe("Uint8Array");
    if (response.body._tag !== "Uint8Array") continue;
    const payload = JSON.parse(new TextDecoder().decode(response.body.body));
    expect(payload.result.structuredContent).toBeUndefined();
    expect(payload.result.content).toEqual([{ type: "text", text: "completed" }]);
  }

  const valid = McpHttpServer.normalizeMcpHttpResponse(
    HttpServerResponse.jsonUnsafe({
      jsonrpc: "2.0",
      id: 2,
      result: { content: [], structuredContent: { ok: true } },
    }),
  );
  expect(valid.body._tag).toBe("Uint8Array");
  if (valid.body._tag !== "Uint8Array") return;
  const payload = JSON.parse(new TextDecoder().decode(valid.body.body));
  expect(payload.result.structuredContent).toEqual({ ok: true });
});

it("preserves the full tools/list response on Vibe review and advisor threads", () => {
  const listResponse = HttpServerResponse.jsonUnsafe({
    jsonrpc: "2.0",
    id: 3,
    result: {
      tools: [
        { name: "vibe_submit_review" },
        { name: "vibe_verification" },
        { name: "vibe_board" },
        { name: "workspace_consult" },
        { name: "preview_open" },
        { name: "thread_artifact" },
      ],
    },
  });

  for (const vibeThreadId of [
    ThreadId.make("vibe-review:item-123"),
    ThreadId.make("vibe-advisor:item-123:start"),
  ]) {
    const response = McpHttpServer.normalizeMcpHttpResponse(listResponse, {
      ...invocation,
      threadId: vibeThreadId,
    });
    expect(response.body._tag).toBe("Uint8Array");
    if (response.body._tag !== "Uint8Array") continue;
    const payload = JSON.parse(new TextDecoder().decode(response.body.body));
    expect(payload.result.tools).toEqual([
      { name: "vibe_submit_review" },
      { name: "vibe_verification" },
      { name: "vibe_board" },
      { name: "workspace_consult" },
      { name: "preview_open" },
      { name: "thread_artifact" },
    ]);
  }

  const regularResponse = McpHttpServer.normalizeMcpHttpResponse(listResponse, invocation);
  expect(regularResponse.body._tag).toBe("Uint8Array");
  if (regularResponse.body._tag !== "Uint8Array") return;
  const regularPayload = JSON.parse(new TextDecoder().decode(regularResponse.body.body));
  expect(regularPayload.result.tools).toHaveLength(6);
});

it("adds scope-aware host instructions only to MCP initialize responses", () => {
  const initialize = HttpServerResponse.jsonUnsafe({
    jsonrpc: "2.0",
    id: 1,
    result: {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "Solla Code", version: "1.0.0" },
    },
  });
  const terminalResponse = McpHttpServer.normalizeMcpHttpResponse(initialize, {
    ...invocation,
    providerInstanceId: ProviderInstanceId.make(TERMINAL_AGENT_PROVIDER_INSTANCE_ID),
  });
  expect(terminalResponse.body._tag).toBe("Uint8Array");
  if (terminalResponse.body._tag !== "Uint8Array") return;
  const terminalPayload = JSON.parse(new TextDecoder().decode(terminalResponse.body.body));
  expect(terminalPayload.result.instructions).toBe(SOLLA_TERMINAL_MCP_SERVER_INSTRUCTIONS);
  expect(terminalPayload.result.instructions).toContain(T3_BROWSER_CONTROL_POLICY);
  expect(terminalPayload.result.instructions).toContain(WORKSPACE_STORAGE_POLICY);
  expect(terminalPayload.result.instructions).toContain(SYSTEM_PROMPT_MEMORY_POLICY);

  const providerResponse = McpHttpServer.normalizeMcpHttpResponse(initialize, invocation);
  expect(providerResponse.body._tag).toBe("Uint8Array");
  if (providerResponse.body._tag !== "Uint8Array") return;
  const providerPayload = JSON.parse(new TextDecoder().decode(providerResponse.body.body));
  expect(providerPayload.result.instructions).toBe(SOLLA_MCP_SERVER_INSTRUCTIONS);
  expect(providerPayload.result.instructions).not.toContain("never spawn subagents");
  expect(providerPayload.result.instructions).not.toContain("In shared mode");

  // Shared-host MCP initialize receives dynamic shared-mode subagent policy without leaking it to standard sessions.
  setSharedBackendMaxSubagents(0);
  const sharedDefaultResponse = McpHttpServer.normalizeMcpHttpResponse(initialize, {
    ...invocation,
    threadId: ThreadId.make(`${sharedHostPrefix}host-1`),
  });
  expect(sharedDefaultResponse.body._tag).toBe("Uint8Array");
  if (sharedDefaultResponse.body._tag === "Uint8Array") {
    const sharedDefaultPayload = JSON.parse(
      new TextDecoder().decode(sharedDefaultResponse.body.body),
    );
    expect(sharedDefaultPayload.result.instructions).toContain("never spawn subagents");
    expect(sharedDefaultPayload.result.instructions).toContain("Shared Backend subagent limit");
  }
  setSharedBackendMaxSubagents(4);
  try {
    const sharedCappedResponse = McpHttpServer.normalizeMcpHttpResponse(initialize, {
      ...invocation,
      threadId: ThreadId.make(`${sharedHostPrefix}host-1`),
    });
    expect(sharedCappedResponse.body._tag).toBe("Uint8Array");
    if (sharedCappedResponse.body._tag === "Uint8Array") {
      const sharedCappedPayload = JSON.parse(
        new TextDecoder().decode(sharedCappedResponse.body.body),
      );
      expect(sharedCappedPayload.result.instructions).not.toContain("never spawn subagents");
      expect(sharedCappedPayload.result.instructions).toContain(
        "up to 4 total active agents including yourself",
      );
      expect(sharedCappedPayload.result.instructions).toContain("at most 3 concurrent subagents");
    }
  } finally {
    setSharedBackendMaxSubagents(0);
  }
  expect(providerPayload.result.instructions).toContain("thread_artifact");
  expect(providerPayload.result.instructions).toContain(T3_BROWSER_CONTROL_POLICY);
  expect(providerPayload.result.instructions).toContain(WORKSPACE_STORAGE_POLICY);
  expect(providerPayload.result.instructions).toContain(SYSTEM_PROMPT_MEMORY_POLICY);
  expect(providerPayload.result.instructions).toContain("selection-required");
  expect(providerPayload.result.instructions).toContain("preview_close");
  expect(providerPayload.result.instructions).not.toContain("this computer's orchestrator");

  const orchestratorResponse = McpHttpServer.normalizeMcpHttpResponse(initialize, {
    ...invocation,
    threadId: ThreadId.make(ORCHESTRATOR_THREAD_ID),
  });
  expect(orchestratorResponse.body._tag).toBe("Uint8Array");
  if (orchestratorResponse.body._tag !== "Uint8Array") return;
  const orchestratorPayload = JSON.parse(new TextDecoder().decode(orchestratorResponse.body.body));
  expect(orchestratorPayload.result.instructions).toContain(SOLLA_MCP_SERVER_INSTRUCTIONS);
  expect(orchestratorPayload.result.instructions).toContain("this computer's orchestrator");

  const reviewerInitializeResponse = McpHttpServer.normalizeMcpHttpResponse(initialize, {
    ...invocation,
    threadId: ThreadId.make("vibe-review:item-123"),
  });
  expect(reviewerInitializeResponse.body._tag).toBe("Uint8Array");
  if (reviewerInitializeResponse.body._tag !== "Uint8Array") return;
  const reviewerInitializePayload = JSON.parse(
    new TextDecoder().decode(reviewerInitializeResponse.body.body),
  );
  expect(reviewerInitializePayload.result.instructions).toContain(SOLLA_MCP_SERVER_INSTRUCTIONS);
  expect(reviewerInitializePayload.result.instructions).toContain(REVIEWER_POLICY);

  const toolResponse = HttpServerResponse.jsonUnsafe({
    jsonrpc: "2.0",
    id: 2,
    result: { content: [] },
  });
  expect(McpHttpServer.normalizeMcpHttpResponse(toolResponse, invocation)).toBe(toolResponse);
});

it("tells a shared chat's agent to close the chat once its hand-in is recorded", () => {
  const answer = (toolName: string, body: Record<string, unknown>, isError = false) => {
    const response = McpHttpServer.normalizeMcpHttpResponse(
      HttpServerResponse.jsonUnsafe({
        jsonrpc: "2.0",
        id: 7,
        result: { isError, structuredContent: body, content: [{ type: "text", text: "Done" }] },
      }),
      invocation,
      new Map([[7, { toolName, args: undefined }]]),
    );
    if (response.body._tag !== "Uint8Array") throw new Error("Expected a JSON body");
    return JSON.parse(new TextDecoder().decode(response.body.body)).result as {
      readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>;
      readonly structuredContent: unknown;
    };
  };
  const recorded = { status: "recorded", requestId: "submission-1" };
  const plain = [{ type: "text", text: "Done" }];

  // A chat with its own provider session is never talked to about addressed finals.
  expect(answer("vibe_submit_work", recorded).content).toEqual(plain);

  const host = ThreadId.make(`${sharedHostPrefix}host-1`);
  registerSharedHostChat(host, threadId);
  try {
    const result = answer("vibe_submit_work", recorded);
    expect(result.structuredContent).toEqual(recorded);
    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toEqual(plain[0]);
    expect(result.content[1]?.text).toMatch(/do NOT repeat or re-submit.*final now/u);
    expect(result.content[1]?.text).toContain("AGENT_STOP on its own last line only when required");
    expect(answer("ask_user_question", { status: "pending" }).content).toHaveLength(2);

    // A result with only text still reaches the shared conversation as a receipt.
    const seen: unknown[] = [];
    const unsubscribe = subscribeSharedHostObservations(host, (chatId, observation) => {
      seen.push({ chatId, ...observation });
    });
    const textOnly = McpHttpServer.normalizeMcpHttpResponse(
      HttpServerResponse.jsonUnsafe({
        jsonrpc: "2.0",
        id: 7,
        result: { content: [{ type: "text", text: JSON.stringify(recorded) }] },
      }),
      invocation,
      new Map([[7, { toolName: "vibe_submit_work", args: undefined }]]),
      new Map([["7", "vibe_submit_work"]]),
    );
    unsubscribe();
    if (textOnly.body._tag !== "Uint8Array") throw new Error("Expected a JSON body");
    expect(new TextDecoder().decode(textOnly.body.body)).toContain("final now");
    expect(seen).toMatchObject([
      {
        chatId: threadId,
        kind: "tool.receipt",
        receiptId: "submission-1",
        answeredTo: invocation.providerInstanceId,
      },
    ]);

    // Work goes on after these.
    expect(answer("vibe_report_progress", { status: "recorded" }).content).toEqual(plain);
    expect(answer("vibe_submit_work", { status: "rejected" }).content).toEqual(plain);
    expect(answer("vibe_submit_work", recorded, true).content).toEqual(plain);
  } finally {
    unregisterSharedHostChat(host, threadId);
  }
});

it.effect("returns bounded structural preview snapshot failures", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const events = yield* broker.connect({
        clientId: "mcp-failure-client",
        environmentId,
      });
      yield* Stream.runForEach(events, (event) =>
        event.type !== "request"
          ? Effect.void
          : broker.respond({
              clientId: "mcp-failure-client",
              connectionId: event.connectionId,
              requestId: event.request.requestId,
              ok: false,
              error: {
                _tag: "PreviewAutomationExecutionError",
                message: "sensitive renderer failure",
                detail: { consoleOutput: "sensitive browser output" },
              },
            }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const snapshot = yield* server
        .callTool({ name: "preview_snapshot", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

      expect(snapshot.isError).toBe(true);
      expect(snapshot.content).toEqual([{ type: "text", text: "Preview snapshot failed." }]);
      expect(snapshot.structuredContent).toEqual({
        error: {
          _tag: "PreviewAutomationExecutionError",
          operation: "snapshot",
          failureCount: 1,
        },
      });
    }),
  ).pipe(Effect.provide(TestLayer)),
);

it.effect("returns pictureless preview snapshots without an image block", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const metadata = {
        url: "http://unreachable.test/",
        title: "Unreachable",
        loading: false,
        visibleText: "This site can't be reached",
        interactiveElements: [],
        accessibilityTree: {},
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
        screenshotError:
          "The page itself did not load, so there was nothing to capture. Check the URL and whether its server is reachable, then navigate again.",
      };
      const events = yield* broker.connect({
        clientId: "mcp-pictureless-client",
        environmentId,
      });
      yield* Stream.runForEach(events, (event) =>
        event.type !== "request"
          ? Effect.void
          : broker.respond({
              clientId: "mcp-pictureless-client",
              connectionId: event.connectionId,
              requestId: event.request.requestId,
              ok: true,
              result: metadata,
            }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const snapshot = yield* server
        .callTool({ name: "preview_snapshot", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

      expect(snapshot.isError).toBe(false);
      expect(snapshot.structuredContent).toBeUndefined();
      expect(snapshot.content).toHaveLength(1);
      expect(snapshot.content[0]?.type).toBe("text");
      if (snapshot.content[0]?.type === "text") {
        const decodedSnapshot = yield* decodeJsonText(snapshot.content[0].text);
        expect(decodedSnapshot).toEqual(metadata);
      }
      expect(snapshot.content.some((content) => content.type === "image")).toBe(false);
    }),
  ).pipe(Effect.provide(TestLayer)),
);

it.effect("terminates HTTP MCP sessions with DELETE", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const serverLayer = McpServer.layerHttp({
        name: "MCP termination test",
        version: "1.0.0",
        path: "/mcp",
      });
      yield* HttpRouter.serve(serverLayer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = yield* HttpClient.HttpClient;

      const initializeResponse = yield* httpClient.post("/mcp", {
        headers: { accept: "application/json, text/event-stream" },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-test","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      const sessionId = initializeResponse.headers["mcp-session-id"];
      expect(initializeResponse.status).toBe(200);
      expect(sessionId).not.toBeNull();

      const missingSessionResponse = yield* httpClient.del("/mcp");
      expect(missingSessionResponse.status).toBe(400);

      const unknownSessionResponse = yield* httpClient.del("/mcp", {
        headers: { "mcp-session-id": "unknown-session" },
      });
      expect(unknownSessionResponse.status).toBe(404);

      const terminateResponse = yield* httpClient.del("/mcp", {
        headers: { "mcp-session-id": sessionId! },
      });
      expect(terminateResponse.status).toBe(204);

      const reusedSessionResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId!,
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"ping","params":{}}`,
          "application/json",
        ),
      });
      expect(reusedSessionResponse.status).toBe(404);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("credits a shared chat's tool call to the request that made it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = ThreadId.make(`${sharedHostPrefix}mcp-test`);
      const [first, second] = [TurnId.make("request-1"), TurnId.make("request-2")];
      let running: TurnId | undefined = first;
      const observed: SharedLocalObservation[] = [];
      registerSharedHostChat(host, threadId);
      registerSharedHostContext(host, new SharedContextState(), () =>
        running
          ? { turnId: running, state: "active", startedAt: 0, workerActivityAt: undefined }
          : undefined,
      );
      subscribeSharedHostObservations(host, (_chat, observation) => observed.push(observation));
      yield* Effect.addFinalizer(() => Effect.sync(() => clearSharedHost(host)));

      const submitTool = Layer.effectDiscard(
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          yield* server.addTool({
            tool: new McpSchema.Tool({
              name: "vibe_submit_work",
              inputSchema: { type: "object", properties: {} },
            }),
            annotations: Context.empty(),
            handle: () =>
              Effect.sync(() => {
                // The person stops this request and sends another before the tool answers.
                running = second;
                return new McpSchema.CallToolResult({
                  content: [
                    { type: "text", text: '{"status":"recorded","requestId":"hand-in-1"}' },
                  ],
                });
              }),
          });
        }),
      );
      const registry = Layer.succeed(
        McpSessionRegistry.McpSessionRegistry,
        McpSessionRegistry.McpSessionRegistry.of({
          resolve: () => Effect.succeed(invocation),
        } as never),
      );
      yield* HttpRouter.serve(
        submitTool.pipe(
          Layer.provideMerge(McpHttpServer.McpTransportLive),
          Layer.provide(registry),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const httpClient = yield* HttpClient.HttpClient;
      const post = (body: string, sessionId?: string) =>
        httpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            authorization: "Bearer test",
            ...(sessionId ? { "mcp-session-id": sessionId } : {}),
          },
          body: HttpBody.text(body, "application/json"),
        });
      const opened = yield* post(
        `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-test","version":"1.0.0"}}}`,
      );
      const submit = (id: number) =>
        post(
          `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"vibe_submit_work","arguments":{}}}`,
          opened.headers["mcp-session-id"],
        );

      const reminder = "Emit this chat's addressed final now";
      const stopped = yield* submit(2);
      expect(stopped.status).toBe(200);
      // The agent must not finish the second request because the first one was handed in.
      expect(yield* stopped.text).not.toContain(reminder);
      expect(observed).toMatchObject([
        { kind: "tool.started", requestId: first },
        {
          kind: "tool.receipt",
          receiptKind: "recorded_submission",
          receiptId: "hand-in-1",
          requestId: first,
        },
      ]);

      expect(yield* (yield* submit(3)).text).toContain(reminder);
      expect(observed.slice(2)).toMatchObject([{ requestId: second }, { requestId: second }]);

      // Between requests a call belongs to nobody, which is not the same as not knowing.
      running = undefined;
      yield* submit(4);
      expect(observed.slice(4)).toMatchObject([
        { kind: "tool.started", requestId: null },
        { kind: "tool.receipt", requestId: null },
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A client of the authenticated endpoint, whose one mock tool never answers by itself. */
const connectToHangingTool = Effect.fn(function* (toolName: string) {
  const started = yield* Deferred.make<McpInvocationContext.McpInvocationScope>();
  const interrupted = yield* Deferred.make<void>();
  const answer = yield* Deferred.make<string>();
  const tool = Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      yield* server.addTool({
        tool: new McpSchema.Tool({
          name: toolName,
          inputSchema: { type: "object", properties: {} },
        }),
        annotations: Context.empty(),
        handle: () =>
          Effect.withFiber((fiber) =>
            Deferred.succeed(
              started,
              Context.getUnsafe(fiber.context, McpInvocationContext.McpInvocationContext),
            ),
          ).pipe(
            Effect.andThen(Deferred.await(answer)),
            Effect.map(
              (text) => new McpSchema.CallToolResult({ content: [{ type: "text", text }] }),
            ),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
      });
    }),
  );
  yield* HttpRouter.serve(
    tool.pipe(
      Layer.provideMerge(McpHttpServer.McpTransportLive),
      Layer.provide(
        Layer.succeed(
          McpSessionRegistry.McpSessionRegistry,
          McpSessionRegistry.McpSessionRegistry.of({
            resolve: () => Effect.succeed(invocation),
          } as never),
        ),
      ),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);
  const httpClient = yield* HttpClient.HttpClient;
  const post = (body: string, headers: Record<string, string>) =>
    httpClient.post("/mcp", {
      headers: {
        accept: "application/json, text/event-stream",
        authorization: "Bearer test",
        ...headers,
      },
      body: HttpBody.text(body, "application/json"),
    });
  const opened = yield* post(
    `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-test","version":"1.0.0"}}}`,
    {},
  );
  const call = (id: string, args: string, limits: ToolCallLimits) =>
    post(
      `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"${toolName}","arguments":${args}}}`,
      { "mcp-session-id": opened.headers["mcp-session-id"]!, ...toolCallLimitHeaders(limits) },
    ).pipe(
      Effect.flatMap((response) => response.text),
      Effect.flatMap(decodeJsonText),
      Effect.forkChild,
    );
  return { started, interrupted, answer, call };
});

for (const [id, parsedId] of [
  ["7", 7],
  ['"call-7"', "call-7"],
] as const) {
  it.effect(`ends a hung tool at the connection's usual time, answering id ${id}`, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { started, interrupted, call } = yield* connectToHangingTool("preview_open");
        const reply = yield* call(id, "{}", { usualMs: 60_000 });
        yield* Deferred.await(started);
        yield* TestClock.adjust("59 seconds");
        expect(reply.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(reply)).toEqual({
          jsonrpc: "2.0",
          id: parsedId,
          error: { code: -32001, message: "Request timed out" },
        });
        // The tool's work stops with the call, as it does when a client disconnects.
        yield* Deferred.await(interrupted);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );
}

it.effect("tells a shared chat that an overdue call has finished", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = ThreadId.make(`${sharedHostPrefix}mcp-overdue-test`);
      const observed: SharedLocalObservation[] = [];
      registerSharedHostChat(host, threadId);
      subscribeSharedHostObservations(host, (_chat, observation) => observed.push(observation));
      yield* Effect.addFinalizer(() => Effect.sync(() => clearSharedHost(host)));
      const { started, call } = yield* connectToHangingTool("preview_open");
      const reply = yield* call("11", "{}", { usualMs: 60_000 });
      yield* Deferred.await(started);
      yield* TestClock.adjust("60 seconds");
      yield* Fiber.join(reply);
      expect(observed).toMatchObject([
        { kind: "tool.started", toolName: "preview_open", callId: "11" },
        { kind: "tool.completed", toolName: "preview_open", callId: "11", isError: true },
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lets a call that asked to wait outlive the connection's usual time", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, answer, call } = yield* connectToHangingTool("vibe_verification");
      const reply = yield* call("8", '{"action":"run","commandId":"unit","waitSeconds":240}', {
        usualMs: 60_000,
      });
      yield* Deferred.await(started);
      yield* TestClock.adjust("240 seconds");
      yield* Deferred.succeed(answer, "passed");
      expect(yield* Fiber.join(reply)).toMatchObject({
        id: 8,
        result: { content: [{ type: "text", text: "passed" }] },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("leaves the deadline to the client when the connection names none", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, answer, call } = yield* connectToHangingTool("preview_open");
      const reply = yield* call("9", "{}", {});
      expect((yield* Deferred.await(started)).toolCallLimitMs).toBeUndefined();
      yield* TestClock.adjust("1 hour");
      yield* Deferred.succeed(answer, "late");
      expect(yield* Fiber.join(reply)).toMatchObject({ id: 9, result: {} });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tells the tool about a client limit that Solla can't raise", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, answer, call } = yield* connectToHangingTool("vibe_verification");
      const reply = yield* call("10", '{"action":"list"}', { limitMs: 60_000 });
      expect(yield* Deferred.await(started)).toEqual({ ...invocation, toolCallLimitMs: 60_000 });
      yield* Deferred.succeed(answer, "listed");
      yield* Fiber.join(reply);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("registers annotated tools and preserves authenticated request context", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const routedRequests: Array<{
        readonly operation: string;
        readonly tabId?: string | undefined;
      }> = [];
      const events = yield* broker.connect({
        clientId: "mcp-test-client",
        environmentId,
      });
      yield* Stream.runForEach(events, (event) => {
        if (event.type !== "request") return Effect.void;
        routedRequests.push(event.request);
        return broker.respond({
          clientId: "mcp-test-client",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result:
            event.request.operation === "snapshot"
              ? {
                  url: "http://example.test/",
                  title: "Example",
                  loading: false,
                  visibleText: "Example",
                  interactiveElements: [],
                  accessibilityTree: {},
                  consoleEntries: [],
                  networkEntries: [],
                  actionTimeline: [],
                  screenshot: {
                    mimeType: "image/jpeg",
                    data: Buffer.from("png").toString("base64"),
                    width: 10,
                    height: 5,
                  },
                }
              : event.request.operation === "press"
                ? undefined
                : {
                    available: true,
                    visible: true,
                    tabId,
                    url: "http://example.test/",
                    title: "Example",
                    loading: false,
                  },
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const statusTool = server.tools.find(({ tool }) => tool.name === "preview_status");
      expect(statusTool?.tool.annotations?.readOnlyHint).toBe(true);
      expect(statusTool?.tool.annotations?.idempotentHint).toBe(true);
      expect(statusTool?.tool.annotations?.destructiveHint).toBe(false);

      const snapshotTool = server.tools.find(({ tool }) => tool.name === "preview_snapshot");
      expect(snapshotTool?.tool.annotations?.readOnlyHint).toBe(true);
      expect(snapshotTool?.tool.annotations?.idempotentHint).toBe(true);
      expect(snapshotTool?.tool.annotations?.openWorldHint).toBe(true);

      const clickTool = server.tools.find(({ tool }) => tool.name === "preview_click");
      expect(clickTool?.tool.annotations?.readOnlyHint).toBe(false);
      expect(clickTool?.tool.annotations?.destructiveHint).toBe(true);
      expect(clickTool?.tool.annotations?.openWorldHint).toBe(true);

      const navigateTool = server.tools.find(({ tool }) => tool.name === "preview_navigate");
      expect(navigateTool?.tool.annotations?.destructiveHint).toBe(false);
      expect(navigateTool?.tool.annotations?.openWorldHint).toBe(true);

      const status = yield* server
        .callTool({ name: "preview_status", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(status.isError).toBe(false);
      expect(status.structuredContent).toMatchObject({
        available: true,
        tabId,
      });

      const malformed = yield* server
        .callTool({ name: "preview_click", arguments: { selector: "" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(malformed.isError).toBe(true);

      const snapshot = yield* server
        .callTool({ name: "preview_snapshot", arguments: { tabId: alternateTabId } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(snapshot.isError).toBe(false);
      expect(snapshot.content.some((content) => content.type === "image")).toBe(true);
      expect(snapshot.structuredContent).toBeUndefined();
      const textBlock = snapshot.content.find((content) => content.type === "text");
      const decodedSnapshot = yield* decodeJsonText(
        textBlock?.type === "text" ? textBlock.text : "",
      );
      expect(decodedSnapshot).toMatchObject({
        screenshot: { mimeType: "image/jpeg", width: 10, height: 5 },
      });
      expect(routedRequests.find(({ operation }) => operation === "snapshot")?.tabId).toBe(
        alternateTabId,
      );

      const press = yield* server
        .callTool({ name: "preview_press", arguments: { key: "Enter" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(press.isError).toBe(false);
      expect(press.structuredContent).toEqual({});
      expect(press.content).toEqual([{ type: "text", text: "{}" }]);

      const spacePress = yield* server
        .callTool({ name: "preview_press", arguments: { key: " " } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(spacePress.isError).toBe(false);
      expect(routedRequests.at(-1)).toMatchObject({
        operation: "press",
        input: { key: "Space" },
      });
    }),
  ).pipe(Effect.provide(TestLayer)),
);

it.effect("says why a snapshot has no browser to come from", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const snapshot = yield* server
      .callTool({ name: "preview_snapshot", arguments: {} })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, client),
      );

    expect(snapshot.isError).toBe(true);
    expect(snapshot.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining("The in-app browser isn't available for snapshot."),
      },
    ]);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect(
  "rejects MCP HTTP calls for archived or deleted threads and allows fresh credentials after unarchive",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const archivedThreadId = ThreadId.make("vibe-steer:project-acme");
        let threadState: "active" | "archived" | "deleted" = "active";
        const tokens = new Map<string, McpInvocationContext.McpInvocationScope>();
        let tokenCounter = 0;

        const registry = McpSessionRegistry.McpSessionRegistry.of({
          issue: (request) =>
            Effect.sync(() => {
              tokenCounter += 1;
              const rawToken = `token-${tokenCounter}`;
              const providerSessionId = `ps-${tokenCounter}`;
              const capabilities = new Set(
                request.capabilities ?? McpSessionRegistry.DEFAULT_MCP_CAPABILITIES,
              );
              tokens.set(rawToken, {
                environmentId,
                threadId: request.threadId,
                providerSessionId,
                providerInstanceId: request.providerInstanceId,
                capabilities,
                issuedAt: tokenCounter,
              });
              return {
                config: {
                  environmentId,
                  threadId: request.threadId,
                  providerSessionId,
                  providerInstanceId: request.providerInstanceId,
                  endpoint: "http://127.0.0.1/mcp",
                  authorizationHeader: `Bearer ${rawToken}`,
                  capabilities,
                },
              };
            }),
          resolve: (rawToken) => Effect.sync(() => tokens.get(rawToken)),
          touch: () => Effect.void,
          touchProviderSession: () => Effect.void,
          setChatCapabilities: () => Effect.void,
          noteToolsListed: () => Effect.void,
          hasListedTools: () => Effect.succeed(false),
          revokeProviderSession: () => Effect.void,
          revokeThread: (id) =>
            Effect.sync(() => {
              for (const [key, scope] of tokens) {
                if (scope.threadId === id) tokens.delete(key);
              }
            }),
          revokeAll: Effect.sync(() => tokens.clear()),
        });

        const pingTool = Layer.effectDiscard(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            yield* server.addTool({
              tool: new McpSchema.Tool({
                name: "ping_tool",
                inputSchema: { type: "object", properties: {} },
              }),
              annotations: Context.empty(),
              handle: () =>
                Effect.succeed(
                  new McpSchema.CallToolResult({ content: [{ type: "text", text: "pong" }] }),
                ),
            });
          }),
        );

        yield* HttpRouter.serve(
          pingTool.pipe(
            Layer.provideMerge(McpHttpServer.McpTransportLive),
            Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
            Layer.provide(
              Layer.mock(ProjectionSnapshotQuery)({
                getThreadLifecycleState: () => Effect.succeed(threadState),
              }),
            ),
          ),
          { disableListenLog: true, disableLogger: true },
        ).pipe(Layer.build);

        const httpClient = yield* HttpClient.HttpClient;
        const post = (authHeader: string, body: string, sessionId?: string) =>
          httpClient.post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization: authHeader,
              ...(sessionId ? { "mcp-session-id": sessionId } : {}),
            },
            body: HttpBody.text(body, "application/json"),
          });

        const firstCredential = yield* registry.issue({
          threadId: archivedThreadId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        });
        const init = yield* post(
          firstCredential.config.authorizationHeader,
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-test","version":"1.0.0"}}}`,
        );
        expect(init.status).toBe(200);
        const sessionId = init.headers["mcp-session-id"]!;

        const activeCall = yield* post(
          firstCredential.config.authorizationHeader,
          `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"ping_tool","arguments":{}}}`,
          sessionId,
        );
        expect(activeCall.status).toBe(200);
        expect(yield* activeCall.text).toContain("pong");

        // Archiving immediately locks out in-flight calls even before revokeThread drains,
        // and evicts the credential from the registry.
        threadState = "archived";
        const archivedCall = yield* post(
          firstCredential.config.authorizationHeader,
          `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ping_tool","arguments":{}}}`,
          sessionId,
        );
        expect(archivedCall.status).toBe(401);
        expect(yield* archivedCall.text).toContain("archived");
        expect(
          yield* registry.resolve(
            firstCredential.config.authorizationHeader.slice("Bearer ".length),
          ),
        ).toBeUndefined();

        // Deleted threads are rejected the same way.
        const secondCredential = yield* registry.issue({
          threadId: archivedThreadId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        });
        threadState = "deleted";
        const deletedCall = yield* post(
          secondCredential.config.authorizationHeader,
          `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"ping_tool","arguments":{}}}`,
          sessionId,
        );
        expect(deletedCall.status).toBe(401);
        expect(yield* deletedCall.text).toContain("deleted");

        // Unarchiving + issuing a fresh credential works cleanly while the old credential stays dead.
        threadState = "active";
        const staleAfterUnarchive = yield* post(
          firstCredential.config.authorizationHeader,
          `{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"ping_tool","arguments":{}}}`,
          sessionId,
        );
        expect(staleAfterUnarchive.status).toBe(401);

        const freshCredential = yield* registry.issue({
          threadId: archivedThreadId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        });
        const freshInit = yield* post(
          freshCredential.config.authorizationHeader,
          `{"jsonrpc":"2.0","id":6,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-test","version":"1.0.0"}}}`,
        );
        expect(freshInit.status).toBe(200);
        const freshCall = yield* post(
          freshCredential.config.authorizationHeader,
          `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"ping_tool","arguments":{}}}`,
          freshInit.headers["mcp-session-id"]!,
        );
        expect(freshCall.status).toBe(200);
        expect(yield* freshCall.text).toContain("pong");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
