// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ProviderRuntimeEvent,
  type RuntimeMode,
} from "@t3tools/contracts";
import { ANTIGRAVITY_MCP_TOOL } from "@t3tools/shared/antigravityTools";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/unstable/ai";
import { HttpRouter } from "effect/unstable/http";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../../../mcp/McpHttpServer.ts";
import * as McpProviderSession from "../../../mcp/McpProviderSession.ts";
import * as McpSessionRegistry from "../../../mcp/McpSessionRegistry.ts";
import { makeAntigravityAdapter } from "../AntigravityAdapter.ts";

const instanceId = ProviderInstanceId.make("agy-host-tools-test");
const HELPER = `[Solla host tools]
'/Users/me/app' '/Users/me/state/mcp-tools/thread-1.cjs' list
For other tools, describe the tool first.
[/Solla host tools]`;

const decodeJson = Schema.decodeUnknownSync(Schema.UnknownFromJsonString);
const encodeJson = Schema.encodeUnknownSync(Schema.UnknownFromJsonString);
const decodeRpc = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.String,
      params: Schema.Struct({
        mcpServers: Schema.optional(
          Schema.Array(
            Schema.Struct({
              type: Schema.String,
              name: Schema.String,
              url: Schema.String,
              headers: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
            }),
          ),
        ),
        prompt: Schema.optional(
          Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.String })),
        ),
      }),
    }),
  ),
);

interface FakeAgy {
  /** What `initialize` reports. Leave out for a version that has no such field. */
  readonly http?: boolean;
  /** Connect to the given server, as agy 1.6.4 does before it answers `session/new`. */
  readonly connect?: boolean;
  /** Repeat the credential in every kind of output, which agy does not do today. */
  readonly leak?: boolean;
  /** Requests to send during a turn. `$SERVER` in them becomes the name this process was given. */
  readonly permissions?: ReadonlyArray<unknown>;
}

const fakeAgySource = (dir: string, config: FakeAgy) => `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = ${JSON.stringify(dir)};
const config = ${JSON.stringify(config)};
const log = (file, value) => fs.appendFileSync(path.join(dir, file), JSON.stringify(value) + '\\n');
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const update = (value) => send({ method: 'session/update', params: { sessionId: 's-1', update: value } });
log('args.jsonl', process.argv.slice(2));
let credential = '';
let serverName = '';
const waiting = new Map();
async function connect(server) {
  const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]));
  const post = (body, extra = {}) => fetch(server.url, {
    method: 'POST',
    headers: { ...headers, ...extra, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', ...body }),
  });
  const opened = await post({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-agy', version: '1' } } });
  await opened.text();
  const session = { 'mcp-session-id': opened.headers.get('mcp-session-id') };
  await (await post({ method: 'notifications/initialized' }, session)).text();
  await (await post({ id: 2, method: 'tools/list', params: {} }, session)).text();
  const schemas = path.join(dir, '.gemini', 'antigravity-cli', 'mcp', server.name);
  fs.mkdirSync(schemas, { recursive: true });
  fs.writeFileSync(path.join(schemas, 'ping_tool.json'), '{}');
}
async function onMessage(message) {
  if (!message.method) return waiting.get(message.id)?.(message.result);
  log('rpc.jsonl', { method: message.method, params: message.params });
  if (message.method === 'initialize') {
    return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {
      loadSession: true,
      ...(config.http === undefined ? {} : { mcpCapabilities: { http: config.http } }),
    } } });
  }
  if (message.method === 'session/new' || message.method === 'session/resume') {
    for (const server of message.params.mcpServers) {
      serverName = server.name;
      credential = server.headers.find(({ name }) => name === 'Authorization').value;
      if (config.connect) await connect(server);
    }
    return send({ id: message.id, result: { sessionId: 's-1' } });
  }
  if (message.method === 'session/prompt') {
    const permissions = JSON.parse(JSON.stringify(config.permissions ?? []).replaceAll('$SERVER', serverName));
    for (const [index, toolCall] of permissions.entries()) {
      const answer = await new Promise((resolve) => {
        waiting.set('permission-' + index, resolve);
        send({ id: 'permission-' + index, method: 'session/request_permission', params: { sessionId: 's-1', ...toolCall } });
      });
      log('answers.jsonl', answer);
    }
    if (config.leak) {
      process.stderr.write('request failed with ' + credential + '\\n');
      update({ sessionUpdate: 'tool_call', toolCallId: 'leak', name: 'run_command', args: { CommandLine: 'echo ' + credential }, status: 'completed', kind: 'execute', rawOutput: credential });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'saw ' + credential } });
      return send({ id: message.id, error: { code: -32000, message: 'rejected ' + credential } });
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
    return send({ id: message.id, result: { stopReason: 'end_turn' } });
  }
  if (message.id !== undefined) send({ id: message.id, result: {} });
}
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', (line) => { if (line.trim()) void onMessage(JSON.parse(line)); });
lines.on('close', () => process.exit(0));
`;

/** A chat with Solla's real endpoint and credentials behind it, and a fake `agy` in front. */
const openChat = Effect.fn(function* (name: string, runtimeMode: RuntimeMode, agy: FakeAgy) {
  const threadId = ThreadId.make(name);
  const dir = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-agy-tools-"))),
    (created) => Effect.promise(() => NodeFSP.rm(created, { recursive: true, force: true })),
  );
  const binaryPath = NodePath.join(dir, "agy");
  yield* Effect.promise(() =>
    NodeFSP.writeFile(binaryPath, fakeAgySource(dir, agy), { mode: 0o755 }),
  );

  const registry = Context.get(
    yield* Layer.build(
      McpSessionRegistry.layer.pipe(
        Layer.provide(
          Layer.succeed(
            ServerEnvironment.ServerEnvironment,
            ServerEnvironment.ServerEnvironment.of({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
              getDescriptor: Effect.die("unused"),
            }),
          ),
        ),
      ),
    ),
    McpSessionRegistry.McpSessionRegistry,
  );
  const pingTool = Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      yield* server.addTool({
        tool: new McpSchema.Tool({
          name: "ping_tool",
          inputSchema: { type: "object", properties: {} },
        }),
        annotations: Context.empty(),
        handle: () => Effect.die("unused"),
      });
    }),
  );
  yield* HttpRouter.serve(
    pingTool.pipe(
      Layer.provideMerge(McpHttpServer.McpTransportLive),
      Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);

  /** What ProviderService does before each `startSession`. */
  const prepareMcpSession = Effect.gen(function* () {
    const previous = McpProviderSession.readMcpProviderSession(threadId);
    if (previous) yield* registry.revokeProviderSession(previous.providerSessionId);
    const { config } = yield* registry.issue({ threadId, providerInstanceId: instanceId });
    McpProviderSession.setMcpProviderSession({ ...config, shellBridgeInstructions: HELPER });
  });
  yield* prepareMcpSession;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => McpProviderSession.clearMcpProviderSession(threadId)),
  );

  const adapter = yield* makeAntigravityAdapter({
    instanceId,
    binaryPath,
    cwd: dir,
    environment: { ...process.env, HOME: dir, USERPROFILE: dir },
  });
  const events: ProviderRuntimeEvent[] = [];
  const completed = yield* Queue.unbounded<void>();
  yield* adapter.streamEvents.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        events.push(event);
        // The person says no to everything that reaches them.
        if (event.type === "request.opened" && event.requestId !== undefined) {
          yield* adapter.respondToRequest(threadId, event.requestId as never, "decline");
        }
        if (event.type === "turn.completed") yield* Queue.offer(completed, undefined);
      }),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );
  const start = (resumeCursor?: unknown) =>
    adapter.startSession({ threadId, runtimeMode, ...(resumeCursor ? { resumeCursor } : {}) });
  yield* start();

  const readLines = (file: string) =>
    Effect.promise(() => NodeFSP.readFile(NodePath.join(dir, file), "utf8")).pipe(
      Effect.map((text) => text.trim().split("\n")),
    );
  return {
    adapter,
    dir,
    events,
    prepareMcpSession,
    readLines,
    registry,
    start,
    threadId,
    send: (input = `Hello\n\n${HELPER}`) =>
      adapter.sendTurn({ threadId, input }).pipe(Effect.andThen(Queue.take(completed))),
    /** The `session/new` and `session/resume` requests, and the text of each prompt. */
    sent: readLines("rpc.jsonl").pipe(
      Effect.map((lines) => {
        const calls = lines.map((line) => decodeRpc(line));
        return {
          sessions: calls.filter(({ params }) => params.mcpServers !== undefined),
          prompts: calls.flatMap(({ params }) => params.prompt?.map(({ text }) => text) ?? []),
        };
      }),
    ),
  };
});

const serverNameOf = (session: ReturnType<typeof decodeRpc> | undefined): string =>
  session?.params.mcpServers?.[0]?.name ?? "";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeHttpServer.layerTest);

const authorizationOf = (session: ReturnType<typeof decodeRpc> | undefined): string =>
  session?.params.mcpServers?.[0]?.headers.find(({ name }) => name === "Authorization")?.value ??
  "";

it.live("hands new and resumed sessions Solla's server, each with its own live credential", () =>
  Effect.gen(function* () {
    const chat = yield* openChat("connected", "auto", { http: true, connect: true });
    const live = (authorization: string) =>
      chat.registry.resolve(authorization.replace("Bearer ", ""));
    const savedSchemas = Effect.promise(() =>
      NodeFSP.readdir(NodePath.join(chat.dir, ".gemini/antigravity-cli/mcp")),
    );

    yield* chat.send();
    const first = (yield* chat.sent).sessions[0];
    expect(first).toEqual({
      method: "session/new",
      params: {
        mcpServers: [
          {
            type: "http",
            name: expect.stringMatching(/^t3-code-[0-9a-f]{12}$/u),
            url: McpProviderSession.readMcpProviderSession(chat.threadId)?.endpoint,
            headers: [
              { name: "Authorization", value: expect.stringMatching(/^Bearer [\w-]{40,}$/u) },
              { name: "x-solla-tool-call-limit-ms", value: "60000" },
            ],
          },
        ],
      },
    });
    expect((yield* live(authorizationOf(first)))?.threadId).toBe(chat.threadId);

    // Replacing the chat's credential, as an access change does, leaves the running process alone.
    yield* chat.prepareMcpSession;
    yield* chat.start();
    yield* chat.send();
    expect((yield* chat.sent).sessions).toHaveLength(1);
    expect(yield* live(authorizationOf(first))).toBeDefined();
    expect(yield* chat.readLines("args.jsonl")).toHaveLength(1);
    expect(yield* savedSchemas).toEqual([serverNameOf(first)]);

    yield* chat.adapter.stopSession(chat.threadId);
    expect(yield* live(authorizationOf(first))).toBeUndefined();
    expect(yield* savedSchemas).toEqual([]);

    yield* chat.start({ conversationId: "s-1" });
    yield* chat.send();
    const { sessions, prompts } = yield* chat.sent;
    expect(sessions.map(({ method }) => method)).toEqual(["session/new", "session/resume"]);
    expect(authorizationOf(sessions[1])).not.toBe(authorizationOf(first));
    expect((yield* live(authorizationOf(sessions[1])))?.threadId).toBe(chat.threadId);
    // A configuration written while the first process ran can't claim the next one's name.
    expect(serverNameOf(sessions[1])).not.toBe(serverNameOf(first));

    expect(prompts).toHaveLength(3);
    for (const [index, prompt] of prompts.entries()) {
      expect(prompt).toContain(`ServerName \`${serverNameOf(sessions[index < 2 ? 0 : 1])}\``);
      expect(prompt).not.toContain("mcp-tools");
      expect(prompt).not.toContain("BypassSandbox");
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

for (const [name, agy] of [
  ["reports no HTTP support", {}],
  ["says it has no HTTP support", { http: false }],
  ["did not connect", { http: true, connect: false }],
] as const) {
  it.live(`uses the shell client when agy ${name}`, () =>
    Effect.gen(function* () {
      const sandboxed = yield* openChat(`auto ${name}`, "auto", agy);
      yield* sandboxed.send();
      yield* sandboxed.send("/usage");
      const { sessions, prompts } = yield* sandboxed.sent;
      expect(sessions[0]?.params.mcpServers).toHaveLength(name === "did not connect" ? 1 : 0);
      expect(prompts[0]).toContain("mcp-tools/thread-1.cjs' list");
      expect(prompts[0]).toContain("`BypassSandbox: true`");
      expect(prompts[0]).toContain('"Not logged in", "Access is denied"');
      expect(prompts[0]?.endsWith("[/Solla host tools]")).toBe(true);
      expect(prompts[1]).not.toContain("BypassSandbox");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(`leaves out BypassSandbox at Full access when agy ${name}`, () =>
    Effect.gen(function* () {
      const full = yield* openChat(`full ${name}`, "full-access", agy);
      yield* full.send();
      const { prompts } = yield* full.sent;
      expect(prompts[0]?.endsWith(`Hello\n\n${HELPER}`)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
}

/**
 * A `session/request_permission` as agy 1.6.4 sends it. Recorded in its default mode with a fake
 * model on this machine, so no real model has produced one; names are made up.
 */
const permission = (name: string, args: Record<string, unknown>, title: string) => ({
  toolCall: {
    sessionUpdate: "tool_call",
    toolCallId: "call-1",
    name,
    args,
    status: "pending",
    kind: "execute",
    title,
    rawInput: args,
  },
  options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ],
});

it.live("at auto, allows only the server handed to this process", () =>
  Effect.gen(function* () {
    const call = (ServerName: string) =>
      permission(
        ANTIGRAVITY_MCP_TOOL,
        { Arguments: { word: "hi" }, ServerName, ToolName: "ping_tool" },
        "MCP Tool ping_tool",
      );
    const command = `'/Users/me/state/mcp-tools/thread-1.cjs' call ping_tool --server $SERVER`;
    const chat = yield* openChat("permissions", "auto", {
      http: true,
      connect: true,
      permissions: [
        call("$SERVER"),
        call("t3-code"),
        call("t3-code-0123456789ab"),
        call("$SERVER_1a2b3c4d"),
        call(" $SERVER"),
        permission("run_command", { CommandLine: command }, "MCP Tool $SERVER"),
      ],
    });
    yield* chat.send();

    const server = serverNameOf((yield* chat.sent).sessions[0]);
    const answers = (yield* chat.readLines("answers.jsonl")).map((line) => decodeJson(line));
    const answer = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });
    expect(answers).toEqual([answer("allow"), ...Array(5).fill(answer("deny"))]);
    expect(
      chat.events.flatMap((event) =>
        event.type === "request.opened" ? [event.payload.detail] : [],
      ),
    ).toEqual([
      "t3-code · ping_tool",
      "t3-code-0123456789ab · ping_tool",
      `${server}_1a2b3c4d · ping_tool`,
      `${server} · ping_tool`,
      command.replace("$SERVER", server),
    ]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("asks the person about Solla's server name while the process is not connected to it", () =>
  Effect.gen(function* () {
    const chat = yield* openChat("unconnected", "auto", {
      http: true,
      connect: false,
      permissions: [
        permission(
          ANTIGRAVITY_MCP_TOOL,
          { ServerName: "$SERVER", ToolName: "ping_tool" },
          "MCP Tool",
        ),
      ],
    });
    yield* chat.send();
    expect(chat.events.filter((event) => event.type === "request.opened")).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("keeps the credential out of arguments, chat rows and errors, even if agy prints it", () =>
  Effect.gen(function* () {
    const chat = yield* openChat("leak", "auto", { http: true, connect: true, leak: true });
    yield* chat.send();
    const token = authorizationOf((yield* chat.sent).sessions[0]).replace("Bearer ", "");
    expect(token.length).toBeGreaterThan(40);

    const shown = encodeJson(chat.events);
    expect(shown).toContain("saw Bearer [redacted]");
    expect(shown).toContain("rejected Bearer [redacted]");
    expect(shown).not.toContain(token);
    expect((yield* chat.readLines("args.jsonl")).join()).not.toContain(token);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
