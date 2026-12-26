import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/unstable/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { McpInvocationContext, requireMcpCapability } from "./McpInvocationContext.ts";
import { mcpServerInstructionsForScope } from "./McpServerInstructions.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";

const environmentId = EnvironmentId.make("environment-1");
const makeFakeHttpServer = (hostname: string, port = 43123) =>
  HttpServer.HttpServer.of({
    address: { _tag: "TcpAddress", hostname, port },
    serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
  });
const fakeHttpServer = makeFakeHttpServer("127.0.0.1");
const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(environmentId),
  getDescriptor: Effect.die("unused"),
});

const makeRegistry = (now: () => number, httpServer = fakeHttpServer) =>
  McpSessionRegistry.__testing
    .make({
      now,
      livenessWindowMs: 100,
    })
    .pipe(
      Effect.provideService(HttpServer.HttpServer, httpServer),
      Effect.provideService(ServerEnvironment.ServerEnvironment, fakeEnvironment),
      Effect.provide(NodeServices.layer),
    );

it.effect("stores only a token hash, resolves the bearer token, and revokes by thread", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const threadId = ThreadId.make("thread-1");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    expect(issued.config.endpoint).toBe("http://127.0.0.1:43123/mcp");
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    expect(token.length).toBeGreaterThan(20);

    const resolved = yield* registry.resolve(token);
    expect(resolved?.threadId).toBe(threadId);
    expect(resolved?.capabilities).toEqual(
      new Set(["artifacts", "collaboration", "history", "preview", "terminals"]),
    );

    yield* registry.revokeThread(threadId);
    expect(yield* registry.resolve(token)).toBeUndefined();

    timestamp += 2_000;
  }),
);

it.effect("builds MCP endpoints from the bound server host", () =>
  Effect.gen(function* () {
    const cases = [
      ["100.64.0.40", "http://100.64.0.40:43123/mcp"],
      ["0.0.0.0", "http://127.0.0.1:43123/mcp"],
      ["localhost", "http://localhost:43123/mcp"],
      ["127.0.0.1", "http://127.0.0.1:43123/mcp"],
    ] as const;

    for (const [hostname, expectedEndpoint] of cases) {
      const registry = yield* makeRegistry(() => 1_000, makeFakeHttpServer(hostname));
      const issued = yield* registry.issue({
        threadId: ThreadId.make(`thread-${hostname}`),
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      expect(issued.config.endpoint).toBe(expectedEndpoint);
    }
  }),
);

it.effect("expires credentials once their session stops showing signs of life", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const issued = yield* registry.issue({
      threadId: ThreadId.make("thread-2"),
      providerInstanceId: ProviderInstanceId.make("claude"),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    timestamp += 101;
    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

it.effect("keeps a credential alive across turns that never touch an MCP tool", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const threadId = ThreadId.make("thread-3");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("claude"),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");

    // Well past the liveness window in total, but each turn reports in before
    // it lapses — this is the long-session case that used to lose the toolkit.
    for (let turn = 0; turn < 10; turn += 1) {
      timestamp += 99;
      yield* registry.touch(threadId);
    }

    expect((yield* registry.resolve(token))?.threadId).toBe(threadId);
  }),
);

it.effect("does not keep credentials of other threads alive", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const issued = yield* registry.issue({
      threadId: ThreadId.make("thread-4"),
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");

    timestamp += 99;
    yield* registry.touch(ThreadId.make("thread-unrelated"));
    timestamp += 2;

    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

it.effect("keeps concurrent credentials for one thread isolated by provider session", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const threadId = ThreadId.make("thread-concurrent");
    const chat = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const terminal = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("solla-terminal-agent"),
      capabilities: new Set(["collaboration", "history", "preview", "terminals"]),
    });
    const chatToken = chat.config.authorizationHeader.replace(/^Bearer\s+/, "");
    const terminalToken = terminal.config.authorizationHeader.replace(/^Bearer\s+/, "");

    expect((yield* registry.resolve(terminalToken))?.capabilities).toEqual(
      new Set(["collaboration", "history", "preview", "terminals"]),
    );
    yield* registry.revokeProviderSession(chat.config.providerSessionId);
    expect(yield* registry.resolve(chatToken)).toBeUndefined();
    expect((yield* registry.resolve(terminalToken))?.threadId).toBe(threadId);
  }),
);

it.effect("refreshes one provider session without extending its sibling", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const threadId = ThreadId.make("thread-provider-touch");
    const first = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const second = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("solla-terminal-agent"),
    });
    const firstToken = first.config.authorizationHeader.replace(/^Bearer\s+/, "");
    const secondToken = second.config.authorizationHeader.replace(/^Bearer\s+/, "");

    timestamp += 99;
    yield* registry.touchProviderSession(second.config.providerSessionId);
    timestamp += 2;

    expect(yield* registry.resolve(firstToken)).toBeUndefined();
    expect((yield* registry.resolve(secondToken))?.providerSessionId).toBe(
      second.config.providerSessionId,
    );
  }),
);

it.effect("preserves granted standard MCP capabilities on Vibe reviewer and advisor threads", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1000);
    for (const id of ["vibe-review:item", "vibe-review:item:2:fresh"]) {
      const issued = yield* registry.issue({
        threadId: ThreadId.make(id),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set([...McpSessionRegistry.DEFAULT_MCP_CAPABILITIES, "vibe"]),
      });
      const scope = yield* registry.resolve(
        issued.config.authorizationHeader.slice("Bearer ".length),
      );
      if (!scope) return yield* Effect.die("expected reviewer credential");
      expect(scope.capabilities).toEqual(
        new Set(["artifacts", "collaboration", "history", "preview", "terminals", "vibe"]),
      );
      const previewScope = yield* requireMcpCapability("preview").pipe(
        Effect.provideService(McpInvocationContext, scope),
      );
      expect(previewScope.threadId).toBe(ThreadId.make(id));
      const guidance = mcpServerInstructionsForScope(scope);
      expect(guidance).toContain("vibe_board");
      expect(guidance).toContain("disposable review worktree");
      expect(guidance).toContain("Never control the desktop");
    }

    const advisorIssued = yield* registry.issue({
      threadId: ThreadId.make("vibe-advisor:item:start"),
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const advisorScope = yield* registry.resolve(
      advisorIssued.config.authorizationHeader.slice("Bearer ".length),
    );
    expect(advisorScope?.capabilities).toEqual(
      new Set(["artifacts", "collaboration", "history", "preview", "terminals"]),
    );
  }),
);

it.effect("moves a running process to the chat's current rights, and no other credential", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const providerInstanceId = ProviderInstanceId.make("antigravity");
    const issue = (threadId: ThreadId, followsChat: boolean) =>
      registry
        .issue({
          threadId,
          providerInstanceId,
          capabilities: new Set(["history", "app-update"]),
          followsChat,
        })
        .pipe(
          Effect.map(({ config }) =>
            registry
              .resolve(config.authorizationHeader.replace(/^Bearer\s+/, ""))
              .pipe(Effect.map((scope) => [...(scope?.capabilities ?? [])])),
          ),
        );
    const threadId = ThreadId.make("thread-rights");
    const process = yield* issue(threadId, true);
    const terminal = yield* issue(threadId, false);
    const otherChat = yield* issue(ThreadId.make("thread-rights-other"), true);

    yield* registry.setChatCapabilities(threadId, new Set(["history", "contacts"]));
    expect(yield* process).toEqual(["history", "contacts"]);
    expect(yield* terminal).toEqual(["history", "app-update"]);
    expect(yield* otherChat).toEqual(["history", "app-update"]);
  }),
);

it.effect("remembers which credential was given its tool list, until it ends", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const threadId = ThreadId.make("thread-tools-listed");
    const issue = registry
      .issue({ threadId, providerInstanceId: ProviderInstanceId.make("antigravity") })
      .pipe(Effect.map(({ config }) => config.providerSessionId));
    const connected = yield* issue;
    const other = yield* issue;

    yield* registry.noteToolsListed(connected);
    yield* registry.touch(threadId);
    expect(yield* registry.hasListedTools(connected)).toBe(true);
    expect(yield* registry.hasListedTools(other)).toBe(false);

    yield* registry.revokeProviderSession(connected);
    yield* registry.noteToolsListed(connected);
    expect(yield* registry.hasListedTools(connected)).toBe(false);
  }),
);
