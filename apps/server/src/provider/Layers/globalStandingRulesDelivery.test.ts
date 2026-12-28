// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettingsError,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
  type ProviderSession,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/unstable/ai";
import { HttpRouter } from "effect/unstable/http";
import { describe, vi } from "vite-plus/test";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import * as ProviderSessionRuntime from "../../persistence/ProviderSessionRuntime.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import { ProviderUnsupportedError, type ProviderAdapterError } from "../Errors.ts";
import {
  GlobalStandingRules,
  SOLLA_GLOBAL_RULES_CLOSE,
  SOLLA_GLOBAL_RULES_OPEN,
} from "../globalStandingRules.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import * as ProviderAdapterRegistry from "../Services/ProviderAdapterRegistry.ts";
import * as ProviderService from "../Services/ProviderService.ts";
import { makeAntigravityAdapter } from "./AntigravityAdapter.ts";
import * as ProviderEventLoggers from "./ProviderEventLoggers.ts";
import { makeProviderServiceLive } from "./ProviderService.ts";
import { ProviderSessionDirectoryLive } from "./ProviderSessionDirectory.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");
const CURSOR_DRIVER = ProviderDriverKind.make("cursor");

const CLAUDE_ID = ProviderInstanceId.make("claudeAgent");
const CODEX_ID = ProviderInstanceId.make("codex");
const ANTIGRAVITY_ID = ProviderInstanceId.make("antigravity");
const CURSOR_ID = ProviderInstanceId.make("cursor");
const TEST_TIMESTAMP = "2026-12-28T00:00:00.000Z";

const encodeJsonString = Schema.encodeUnknownSync(Schema.UnknownFromJsonString);
const decodeAgyRpcLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.String,
      params: Schema.Struct({
        prompt: Schema.optional(
          Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.String })),
        ),
      }),
    }),
  ),
);

function makeFakeAdapter(
  provider: ProviderDriverKind,
  options?: { readonly nativeHostTools?: boolean },
) {
  const sessions = new Map<ThreadId, ProviderSession>();
  let turnCounter = 0;

  const startSession = vi.fn<ProviderAdapterShape<ProviderAdapterError>["startSession"]>((input) =>
    Effect.sync(() => {
      const session: ProviderSession = {
        provider,
        threadId: input.threadId,
        status: "ready",
        runtimeMode: input.runtimeMode,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        resumeCursor: input.resumeCursor ?? {
          sessionId: `${provider}-session-${sessions.size + 1}`,
        },
        createdAt: TEST_TIMESTAMP,
        updatedAt: TEST_TIMESTAMP,
      };
      sessions.set(input.threadId, session);
      return session;
    }),
  );

  const sendTurn = vi.fn<ProviderAdapterShape<ProviderAdapterError>["sendTurn"]>((input) =>
    Effect.sync(() => {
      turnCounter += 1;
      const session = sessions.get(input.threadId);
      return {
        threadId: input.threadId,
        turnId: TurnId.make(`${provider}-turn-${turnCounter}`),
        ...(session?.resumeCursor !== undefined ? { resumeCursor: session.resumeCursor } : {}),
      };
    }),
  );

  const stopSession = vi.fn((threadId: ThreadId) =>
    Effect.sync(() => {
      sessions.delete(threadId);
    }),
  );

  const adapter: ProviderAdapterShape<ProviderAdapterError> = {
    provider,
    capabilities: {
      sessionModelSwitch: "in-session",
      messageDeliveryReceipts: true,
      ...(options?.nativeHostTools === true ? { nativeHostTools: true } : {}),
    },
    startSession,
    sendTurn,
    interruptTurn: () => Effect.void,
    respondToRequest: () => Effect.void,
    respondToUserInput: () => Effect.void,
    stopSession,
    listSessions: () => Effect.sync(() => [...sessions.values()]),
    hasSession: (threadId) => Effect.sync(() => sessions.has(threadId)),
    readThread: (threadId) => Effect.succeed({ threadId, turns: [] }),
    rollbackThread: (threadId) => Effect.succeed({ threadId, turns: [] }),
    stopAll: () =>
      Effect.sync(() => {
        sessions.clear();
      }),
    streamEvents: Stream.empty,
  };

  return { adapter, startSession, sendTurn, stopSession };
}

function makeMultiProviderLayer(input: {
  readonly adapters: ReadonlyMap<ProviderInstanceId, ProviderAdapterShape<ProviderAdapterError>>;
  readonly settingsLayer: Layer.Layer<ServerSettings.ServerSettingsService, ServerSettingsError>;
  readonly globalRulesLayer?: Layer.Layer<GlobalStandingRules>;
}) {
  const registry: ProviderAdapterRegistry.ProviderAdapterRegistryShape = {
    getByInstance: (instanceId) => {
      const adapter = input.adapters.get(instanceId);
      return adapter
        ? Effect.succeed(adapter)
        : Effect.fail(
            new ProviderUnsupportedError({ provider: ProviderDriverKind.make(String(instanceId)) }),
          );
    },
    getInstanceInfo: (instanceId) => {
      const adapter = input.adapters.get(instanceId);
      return adapter
        ? Effect.succeed({
            instanceId,
            driverKind: adapter.provider,
            displayName: String(instanceId),
            enabled: true,
            continuationIdentity: {
              driverKind: adapter.provider,
              continuationKey: `${adapter.provider}:default`,
            },
          })
        : Effect.fail(
            new ProviderUnsupportedError({ provider: ProviderDriverKind.make(String(instanceId)) }),
          );
    },
    listProviders: () =>
      Effect.succeed([...new Set([...input.adapters.values()].map((a) => a.provider))]),
    listInstances: () => Effect.succeed([...input.adapters.keys()]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
      PubSub.subscribe(pubsub),
    ),
  };

  const runtimeRepoLayer = ProviderSessionRuntime.layer.pipe(
    Layer.provide(SqlitePersistenceMemory),
  );
  const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepoLayer));

  let providerLayer = makeProviderServiceLive().pipe(
    Layer.provide(Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistry, registry)),
    Layer.provide(directoryLayer),
    Layer.provide(input.settingsLayer),
    Layer.provideMerge(AnalyticsService.layerTest),
    Layer.provide(
      Layer.succeed(
        ProviderEventLoggers.ProviderEventLoggers,
        ProviderEventLoggers.NoOpProviderEventLoggers,
      ),
    ),
  );
  if (input.globalRulesLayer) {
    providerLayer = providerLayer.pipe(Layer.provide(input.globalRulesLayer));
  }

  return Layer.mergeAll(
    providerLayer,
    input.settingsLayer,
    directoryLayer,
    runtimeRepoLayer,
    NodeServices.layer,
  );
}

const makeTempHome = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-delivery-home-"))),
  (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
);

async function writeHomeFile(homeDir: string, rel: string, content: string) {
  const full = NodePath.join(homeDir, rel);
  await NodeFSP.mkdir(NodePath.dirname(full), { recursive: true });
  await NodeFSP.writeFile(full, content, "utf8");
  return full;
}

describe("ProviderService global standing rules delivery", () => {
  it.effect(
    "delivers configured globalStandingRules once per session, on provider switch, and on settings update across Claude, Codex, Antigravity, and Cursor",
    () =>
      Effect.gen(function* () {
        const claude = makeFakeAdapter(CLAUDE_DRIVER, { nativeHostTools: true });
        const codex = makeFakeAdapter(CODEX_DRIVER, { nativeHostTools: true });
        const antigravity = makeFakeAdapter(ANTIGRAVITY_DRIVER);
        const cursor = makeFakeAdapter(CURSOR_DRIVER);

        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          globalStandingRules: "Rule v1: always run targeted tests.",
        });
        const layer = makeMultiProviderLayer({
          adapters: new Map([
            [CLAUDE_ID, claude.adapter],
            [CODEX_ID, codex.adapter],
            [ANTIGRAVITY_ID, antigravity.adapter],
            [CURSOR_ID, cursor.adapter],
          ]),
          settingsLayer,
        });

        yield* Effect.gen(function* () {
          const provider = yield* ProviderService.ProviderService;
          const settings = yield* ServerSettings.ServerSettingsService;
          const threadId = ThreadId.make("global-rules-multi-provider");

          // 1. Start on Claude (nativeHostTools: true) -> delivered once on Turn 1.
          yield* provider.startSession(threadId, {
            provider: CLAUDE_DRIVER,
            providerInstanceId: CLAUDE_ID,
            threadId,
            cwd: "/tmp/project",
            runtimeMode: "full-access",
          });
          // Standalone slash command stays clean and does not consume initial delivery.
          yield* provider.sendTurn({ threadId, input: "/compact" });
          assert.equal(claude.sendTurn.mock.calls.at(-1)?.[0].input, "/compact");

          yield* provider.sendTurn({ threadId, input: "first claude turn" });
          const claudeTurn1 = claude.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(claudeTurn1, SOLLA_GLOBAL_RULES_OPEN);
          assert.include(claudeTurn1, "Rule v1: always run targeted tests.");
          assert.include(claudeTurn1, SOLLA_GLOBAL_RULES_CLOSE);

          // Turn 2 on Claude -> unchanged hash, not repeated.
          yield* provider.sendTurn({ threadId, input: "second claude turn" });
          assert.equal(claude.sendTurn.mock.calls.at(-1)?.[0].input, "second claude turn");

          // Update globalStandingRules mid-session -> delivered once with updated header.
          yield* settings.updateSettings({
            globalStandingRules: "Rule v2: verify before reporting done.",
          });
          yield* provider.sendTurn({ threadId, input: "third claude turn" });
          const claudeTurn3 = claude.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(claudeTurn3, SOLLA_GLOBAL_RULES_OPEN);
          assert.include(claudeTurn3, "were updated");
          assert.include(claudeTurn3, "Rule v2: verify before reporting done.");

          // Turn 4 on Claude -> settled, not repeated.
          yield* provider.sendTurn({ threadId, input: "fourth claude turn" });
          assert.equal(claude.sendTurn.mock.calls.at(-1)?.[0].input, "fourth claude turn");

          // 2. Switch to Codex (nativeHostTools: true) -> receives v2 once, then clean.
          yield* provider.startSession(threadId, {
            provider: CODEX_DRIVER,
            providerInstanceId: CODEX_ID,
            threadId,
            cwd: "/tmp/project",
            runtimeMode: "full-access",
          });
          yield* provider.sendTurn({ threadId, input: "first codex turn" });
          const codexTurn1 = codex.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(codexTurn1, SOLLA_GLOBAL_RULES_OPEN);
          assert.include(codexTurn1, "Rule v2: verify before reporting done.");

          yield* provider.sendTurn({ threadId, input: "second codex turn" });
          assert.equal(codex.sendTurn.mock.calls.at(-1)?.[0].input, "second codex turn");

          // 3. Switch to Antigravity -> receives v2 once, then clean.
          yield* provider.startSession(threadId, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: ANTIGRAVITY_ID,
            threadId,
            cwd: "/tmp/project",
            runtimeMode: "full-access",
          });
          yield* provider.sendTurn({ threadId, input: "first agy turn" });
          const agyTurn1 = antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(agyTurn1, SOLLA_GLOBAL_RULES_OPEN);
          assert.include(agyTurn1, "Rule v2: verify before reporting done.");

          yield* provider.sendTurn({ threadId, input: "second agy turn" });
          assert.notInclude(
            antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "",
            SOLLA_GLOBAL_RULES_OPEN,
          );

          // 4. Switch to Cursor (other non-native adapter path) -> receives v2 once, then clean.
          yield* provider.startSession(threadId, {
            provider: CURSOR_DRIVER,
            providerInstanceId: CURSOR_ID,
            threadId,
            cwd: "/tmp/project",
            runtimeMode: "full-access",
          });
          yield* provider.sendTurn({ threadId, input: "first cursor turn" });
          const cursorTurn1 = cursor.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(cursorTurn1, SOLLA_GLOBAL_RULES_OPEN);
          assert.include(cursorTurn1, "Rule v2: verify before reporting done.");

          yield* provider.sendTurn({ threadId, input: "second cursor turn" });
          assert.notInclude(
            cursor.sendTurn.mock.calls.at(-1)?.[0].input ?? "",
            SOLLA_GLOBAL_RULES_OPEN,
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "auto-inherits fallback for Antigravity when GEMINI.md is missing/empty and never double-injects Claude, Codex, or Antigravity with GEMINI.md",
    () =>
      Effect.gen(function* () {
        const homeDir = yield* makeTempHome;
        yield* Effect.promise(() =>
          writeHomeFile(homeDir, ".codex/AGENTS.md", "Host Codex standing rule."),
        );
        yield* Effect.promise(() =>
          writeHomeFile(homeDir, ".claude/CLAUDE.md", "Host Claude standing rule."),
        );

        const claude = makeFakeAdapter(CLAUDE_DRIVER, { nativeHostTools: true });
        const codex = makeFakeAdapter(CODEX_DRIVER, { nativeHostTools: true });
        const antigravity = makeFakeAdapter(ANTIGRAVITY_DRIVER);

        const layer = makeMultiProviderLayer({
          adapters: new Map([
            [CLAUDE_ID, claude.adapter],
            [CODEX_ID, codex.adapter],
            [ANTIGRAVITY_ID, antigravity.adapter],
          ]),
          settingsLayer: ServerSettings.ServerSettingsService.layerTest({
            globalStandingRules: "",
          }),
          globalRulesLayer: GlobalStandingRules.layer({ homeDir }),
        });

        yield* Effect.gen(function* () {
          const provider = yield* ProviderService.ProviderService;

          // Claude -> never double-injected when globalStandingRules is empty.
          const claudeThread = ThreadId.make("fallback-claude");
          yield* provider.startSession(claudeThread, {
            provider: CLAUDE_DRIVER,
            providerInstanceId: CLAUDE_ID,
            threadId: claudeThread,
            cwd: "/tmp/project",
            runtimeMode: "full-access",
          });
          yield* provider.sendTurn({ threadId: claudeThread, input: "hello claude" });
          assert.equal(claude.sendTurn.mock.calls.at(-1)?.[0].input, "hello claude");

          // Codex -> never double-injected when globalStandingRules is empty.
          const codexThread = ThreadId.make("fallback-codex");
          yield* provider.startSession(codexThread, {
            provider: CODEX_DRIVER,
            providerInstanceId: CODEX_ID,
            threadId: codexThread,
            cwd: "/tmp/project",
            runtimeMode: "full-access",
          });
          yield* provider.sendTurn({ threadId: codexThread, input: "hello codex" });
          assert.equal(codex.sendTurn.mock.calls.at(-1)?.[0].input, "hello codex");

          // Antigravity with missing GEMINI.md -> inherits Codex fallback once, then stops repeating.
          const agyThread = ThreadId.make("fallback-agy-missing");
          yield* provider.startSession(agyThread, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: ANTIGRAVITY_ID,
            threadId: agyThread,
            cwd: "/tmp/project",
            runtimeMode: "full-access",
          });
          yield* provider.sendTurn({ threadId: agyThread, input: "hello agy 1" });
          const agyTurn1 = antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(agyTurn1, SOLLA_GLOBAL_RULES_OPEN);
          assert.include(agyTurn1, "Codex (AGENTS.md)");
          assert.include(agyTurn1, "Host Codex standing rule.");

          yield* provider.sendTurn({ threadId: agyThread, input: "hello agy 2" });
          assert.equal(antigravity.sendTurn.mock.calls.at(-1)?.[0].input, "hello agy 2");

          // Now populate GEMINI.md -> new Antigravity session is NOT double-injected.
          yield* Effect.promise(() =>
            writeHomeFile(homeDir, ".gemini/GEMINI.md", "Host Gemini standing rule."),
          );
          const agyNativeThread = ThreadId.make("fallback-agy-present");
          yield* provider.startSession(agyNativeThread, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: ANTIGRAVITY_ID,
            threadId: agyNativeThread,
            cwd: "/tmp/project",
            runtimeMode: "full-access",
          });
          yield* provider.sendTurn({ threadId: agyNativeThread, input: "hello native agy" });
          assert.equal(antigravity.sendTurn.mock.calls.at(-1)?.[0].input, "hello native agy");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.live(
    "delivers global standing rules once per session and on updates through real AntigravityAdapter with native HTTP MCP host tools",
    () =>
      Effect.gen(function* () {
        const homeDir = yield* makeTempHome;
        yield* Effect.promise(() =>
          writeHomeFile(homeDir, ".codex/AGENTS.md", "Fallback Codex standing policy."),
        );

        const fakeAgyPath = NodePath.join(homeDir, "agy");
        const fakeAgyScript = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = ${encodeJsonString(homeDir)};
const log = (value) => fs.appendFileSync(path.join(dir, 'rpc.jsonl'), JSON.stringify(value) + '\\n');
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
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
}
async function onMessage(message) {
  if (!message.method) return;
  log({ method: message.method, params: message.params });
  if (message.method === 'initialize') {
    return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } });
  }
  if (message.method === 'session/new' || message.method === 'session/resume') {
    for (const server of message.params.mcpServers ?? []) await connect(server);
    return send({ id: message.id, result: { sessionId: 'agy-s-1' } });
  }
  if (message.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: 'agy-s-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
    return send({ id: message.id, result: { stopReason: 'end_turn' } });
  }
  if (message.id !== undefined) send({ id: message.id, result: {} });
}
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', (line) => { if (line.trim()) void onMessage(JSON.parse(line)); });
lines.on('close', () => process.exit(0));
`;
        yield* Effect.promise(() => NodeFSP.writeFile(fakeAgyPath, fakeAgyScript, { mode: 0o755 }));

        const mcpRegistry = Context.get(
          yield* Layer.build(
            McpSessionRegistry.layer.pipe(
              Layer.provide(
                Layer.succeed(
                  ServerEnvironment.ServerEnvironment,
                  ServerEnvironment.ServerEnvironment.of({
                    getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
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
            Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, mcpRegistry)),
          ),
          { disableListenLog: true, disableLogger: true },
        ).pipe(Layer.build);

        const agyAdapter = yield* makeAntigravityAdapter({
          instanceId: ANTIGRAVITY_ID,
          binaryPath: fakeAgyPath,
          cwd: homeDir,
          environment: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
        });
        const completed = yield* Queue.unbounded<void>();
        yield* agyAdapter.streamEvents.pipe(
          Stream.runForEach((event: ProviderRuntimeEvent) =>
            event.type === "turn.completed" ? Queue.offer(completed, undefined) : Effect.void,
          ),
          Effect.forkScoped({ startImmediately: true }),
        );

        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          globalStandingRules: "",
        });
        const layer = makeMultiProviderLayer({
          adapters: new Map([[ANTIGRAVITY_ID, agyAdapter]]),
          settingsLayer,
          globalRulesLayer: GlobalStandingRules.layer({ homeDir }),
        });

        const threadId = ThreadId.make("agy-native-mcp-standing-rules");
        const HELPER = "[Solla host tools]\nhelper-placeholder\n[/Solla host tools]";

        yield* Effect.gen(function* () {
          const provider = yield* ProviderService.ProviderService;
          const settings = yield* ServerSettings.ServerSettingsService;

          yield* provider.startSession(threadId, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: ANTIGRAVITY_ID,
            threadId,
            cwd: homeDir,
            runtimeMode: "full-access",
          });
          const issued = yield* mcpRegistry.issue({
            threadId,
            providerInstanceId: ANTIGRAVITY_ID,
          });
          McpProviderSession.setMcpProviderSession({
            ...issued.config,
            shellBridgeInstructions: HELPER,
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => McpProviderSession.clearMcpProviderSession(threadId)),
          );

          // Turn 1: fallback from ~/.codex/AGENTS.md + Solla initialization + native MCP server routing.
          yield* provider.sendTurn({ threadId, input: "Turn 1 prompt" });
          yield* Queue.take(completed);

          // Turn 2: unchanged -> neither global rules nor initialization repeated.
          yield* provider.sendTurn({ threadId, input: "Turn 2 prompt" });
          yield* Queue.take(completed);

          // Turn 3: Settings globalStandingRules updated -> new rules sent once without repeating initialization.
          yield* settings.updateSettings({
            globalStandingRules: "Settings override standing policy.",
          });
          yield* provider.sendTurn({ threadId, input: "Turn 3 prompt" });
          yield* Queue.take(completed);

          // Turn 4: settled -> clean prompt + native MCP routing only.
          yield* provider.sendTurn({ threadId, input: "Turn 4 prompt" });
          yield* Queue.take(completed);
        }).pipe(Effect.provide(layer));

        const lines = (yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(homeDir, "rpc.jsonl"), "utf8"),
        ))
          .trim()
          .split("\n")
          .map((line) => decodeAgyRpcLine(line));
        const prompts = lines.flatMap((entry) => entry.params.prompt?.map((p) => p.text) ?? []);

        expect(prompts).toHaveLength(4);
        // Native HTTP MCP routing replaced the shell bridge placeholder on all 4 turns.
        for (const prompt of prompts) {
          expect(prompt).toContain("connected as the MCP server `t3-code-");
          expect(prompt).not.toContain("helper-placeholder");
        }
        // Turn 1 received Codex fallback standing rules + Solla initialization.
        expect(prompts[0]).toContain(SOLLA_GLOBAL_RULES_OPEN);
        expect(prompts[0]).toContain("Fallback Codex standing policy.");
        expect(prompts[0]).toContain("<solla_initialization>");
        // Turn 2 did not repeat either.
        expect(prompts[1]).not.toContain(SOLLA_GLOBAL_RULES_OPEN);
        expect(prompts[1]).not.toContain("<solla_initialization>");
        // Turn 3 received updated Settings standing rules once without repeating initialization.
        expect(prompts[2]).toContain(SOLLA_GLOBAL_RULES_OPEN);
        expect(prompts[2]).toContain("Settings override standing policy.");
        expect(prompts[2]).not.toContain("<solla_initialization>");
        // Turn 4 did not repeat global standing rules.
        expect(prompts[3]).not.toContain(SOLLA_GLOBAL_RULES_OPEN);

        // Read-only guarantee: ~/.gemini/GEMINI.md was never created and ~/.codex/AGENTS.md was untouched.
        const geminiExists = yield* Effect.promise(() =>
          NodeFSP.access(NodePath.join(homeDir, ".gemini/GEMINI.md"))
            .then(() => true)
            .catch(() => false),
        );
        expect(geminiExists).toBe(false);
        const codexOnDisk = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(homeDir, ".codex/AGENTS.md"), "utf8"),
        );
        expect(codexOnDisk).toBe("Fallback Codex standing policy.");
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpServer.layerTest)),
      ),
  );
});
