import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  SharedBackendPoolId,
  ThreadId,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import { makeAntigravityAcpSharedBackendHostFactory } from "./AntigravityAcpSharedBackendHost.ts";
import type { SharedBackendHostUsage } from "./types.ts";

const testMcpCredential = {
  environmentId: EnvironmentId.make("env-agy-host-test"),
  threadId: ThreadId.make("shared-backend-pool:pool-test"),
  providerSessionId: "provider-session-test",
  providerInstanceId: ProviderInstanceId.make("antigravity"),
  endpoint: "http://127.0.0.1:19999/mcp",
  authorizationHeader: "Bearer test-token",
};

const decodeJsonSync = Schema.decodeUnknownSync(Schema.UnknownFromJsonString);

/**
 * Self-contained Node.js mock `agy acp --stdio` server script for deterministic
 * child-process protocol verification (zero external network/CLI calls).
 */
const MOCK_ACP_SCRIPT = `
const readline = require("node:readline");
const fs = require("node:fs");
const path = require("node:path");

const tracePath = process.env.MOCK_ACP_TRACE_PATH;
const mode = process.env.MOCK_ACP_MODE || "normal";

function record(event) {
  if (tracePath) {
    fs.appendFileSync(tracePath, JSON.stringify(event) + "\\n");
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  record({
    direction: "in",
    method: msg.method,
    id: msg.id,
    params: msg.params,
    result: msg.result,
    cwd: process.cwd(),
    hasHookFile: fs.existsSync(path.join(process.cwd(), ".agents", "hooks.json")),
  });

  if (msg.method === "initialize") {
    if (mode === "stall-initialize") {
      // Record PID and hook cwd, then hang without replying to simulate a slow/stuck handshake.
      record({ direction: "stalled-initialize", pid: process.pid, cwd: process.cwd() });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "mock-acp-session-1",
        configOptions: [],
      },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    return;
  }
  if (msg.method === "session/prompt") {
    if (mode === "rate-limit") {
      process.stderr.write("Run: attempt 1 failed (RESOURCE_EXHAUSTED (code 429))\\n");
      process.exit(1);
      return;
    }
    if (mode === "persistent-rate-limit") {
      // Emit 429 on stderr WITHOUT exiting — simulates persistent \`agy acp\` process!
      process.stderr.write("Run: attempt 1 failed (RESOURCE_EXHAUSTED (code 429))\\n");
      return;
    }
    if (mode === "mode-permissions") {
      global.__pendingPromptId = msg.id;
      global.__modePermQueue = [
        {
          id: "mode-perm-exec",
          toolCall: { name: "run_command", kind: "execute", toolCallId: "tc-exec-1" },
        },
        {
          id: "mode-perm-write",
          toolCall: { name: "write_file", kind: "edit", toolCallId: "tc-write-1" },
        },
        {
          id: "mode-perm-mux",
          toolCall: { name: "mux_list_active_threads", kind: "other", toolCallId: "tc-mux-1" },
        },
      ];
      const next = global.__modePermQueue.shift();
      send({
        jsonrpc: "2.0",
        id: next.id,
        method: "session/request_permission",
        params: {
          toolCall: next.toolCall,
          options: [
            { optionId: "allow-once", kind: "allow_once", name: "Allow" },
            { optionId: "allow-session", kind: "allow_always", name: "Allow Always" },
            { optionId: "reject-once", kind: "reject_once", name: "Deny" },
          ],
        },
      });
      return;
    }
    if (mode === "forbidden-tool") {
      // Request permission for a forbidden subagent tool and wait for host denial
      send({
        jsonrpc: "2.0",
        id: "perm-1",
        method: "session/request_permission",
        params: {
          toolCall: { name: "invoke_subagent", toolCallId: "tc-sub-1" },
          options: [
            { optionId: "allow-once", kind: "allow_once", name: "Allow" },
            { optionId: "reject-once", kind: "reject_once", name: "Deny" },
          ],
        },
      });
      // Finish prompt right after permission decision arrives (handled below)
      global.__pendingPromptId = msg.id;
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "mock-acp-session-1",
        update: { sessionUpdate: "usage_update", used: 42000, size: 1048576 },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "mock-acp-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Multiplexed turn handled." },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: {
          inputTokens: 1000,
          outputTokens: 250,
          cachedReadTokens: 3000,
          cachedWriteTokens: 0,
          thoughtTokens: 100,
        },
      },
    });
    return;
  }
  if (typeof msg.id === "string" && msg.id.startsWith("mode-perm-") && msg.result) {
    record({ direction: "mode-permission-reply", id: msg.id, result: msg.result });
    if (Array.isArray(global.__modePermQueue) && global.__modePermQueue.length > 0) {
      const next = global.__modePermQueue.shift();
      send({
        jsonrpc: "2.0",
        id: next.id,
        method: "session/request_permission",
        params: {
          toolCall: next.toolCall,
          options: [
            { optionId: "allow-once", kind: "allow_once", name: "Allow" },
            { optionId: "allow-session", kind: "allow_always", name: "Allow Always" },
            { optionId: "reject-once", kind: "reject_once", name: "Deny" },
          ],
        },
      });
    } else if (global.__pendingPromptId !== undefined) {
      send({
        jsonrpc: "2.0",
        id: global.__pendingPromptId,
        result: { stopReason: "end_turn" },
      });
      global.__pendingPromptId = undefined;
    }
    return;
  }
  if (msg.id === "perm-1" && msg.result) {
    record({ direction: "permission-reply", result: msg.result });
    if (global.__pendingPromptId !== undefined) {
      send({
        jsonrpc: "2.0",
        id: global.__pendingPromptId,
        result: { stopReason: "end_turn" },
      });
      global.__pendingPromptId = undefined;
    }
    return;
  }
  if (msg.method === "session/close") {
    record({ direction: "closed-cleanly", sessionId: msg.params && msg.params.sessionId });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    setImmediate(() => process.exit(0));
    return;
  }
});
`;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("AntigravityAcpSharedBackendHost (mock ACP subprocess)", () => {
  it.effect(
    "installs ephemeral PreToolUse hook under stateDir (never user repo), captures usage/cache rate, sends session/close before teardown, and leaves 0 leaked PIDs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-shared-host-" });
        const userRepoDir = path.join(tmpRoot, "user-repo");
        const stateDir = path.join(tmpRoot, "state");
        const mockScriptPath = path.join(tmpRoot, "mock-acp.cjs");
        const tracePath = path.join(tmpRoot, "trace.ndjson");
        yield* fs.makeDirectory(userRepoDir, { recursive: true });
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(mockScriptPath, MOCK_ACP_SCRIPT);

        const usageRef = yield* Ref.make<SharedBackendHostUsage | null>(null);
        const factory = yield* makeAntigravityAcpSharedBackendHostFactory({
          binaryPath: process.execPath,
          binaryArgsPrefix: [mockScriptPath],
          environment: { MOCK_ACP_TRACE_PATH: tracePath, MOCK_ACP_MODE: "normal" },
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(userRepoDir, tmpRoot).pipe(
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        );

        const host = yield* factory.start({
          poolId: SharedBackendPoolId.make("pool-acp-1"),
          instanceId: ProviderInstanceId.make("antigravity"),
          anchorCwd: userRepoDir,
          allowedRoots: [userRepoDir, path.join(tmpRoot, "worktrees")],
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            options: [{ id: "effort", value: "medium" }],
          },
          runtimeMode: "full-access",
          interactionMode: "agent",
          mcpServer: {
            name: "t3-code",
            url: "http://127.0.0.1:19999/mcp",
            authorizationHeader: "Bearer test-token",
          },
          mcpCredential: testMcpCredential,
          systemPromptAppend: "IMMUTABLE SHARED PROMPT",
          disableSubagents: true,
          onUsage: (usage) => Ref.set(usageRef, usage),
        });

        expect(host.sessionId).toBe("mock-acp-session-1");
        expect(host.pid).toBeDefined();
        // User git repo must NEVER be polluted with .agents/hooks.json
        expect(yield* fs.exists(path.join(userRepoDir, ".agents"))).toBe(false);

        const promptRes = yield* host.sendPrompt("Dispatch active threads");
        expect(promptRes.stopReason).toBe("end_turn");
        expect(promptRes.assistantText).toBe("Multiplexed turn handled.");

        const latestUsage = yield* Ref.get(usageRef);
        expect(latestUsage?.contextTokens).toBe(42000);
        expect(latestUsage?.contextLimitTokens).toBe(1048576);
        expect(latestUsage?.cacheHitRate).toBeCloseTo(0.75, 5);

        const pid = host.pid!;
        yield* host.close;

        // Verify graceful session/close arrived before exit AND child PID is gone
        const traceLines = (yield* fs.readFileString(tracePath))
          .trim()
          .split("\n")
          .map((line) => decodeJsonSync(line) as Record<string, unknown>);
        expect(traceLines.some((entry) => entry.direction === "closed-cleanly")).toBe(true);
        const sessionNewEvent = traceLines.find((entry) => entry.method === "session/new");
        expect(sessionNewEvent?.hasHookFile).toBe(true);
        expect(sessionNewEvent?.cwd).not.toBe(userRepoDir);

        // Ephemeral hook workspace cleaned up after close
        const hookCwd = String(sessionNewEvent?.cwd ?? "");
        expect(yield* fs.exists(hookCwd)).toBe(false);
        expect(isPidAlive(pid)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("hard-denies forbidden sub-agent permission requests and audits attempts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-shared-deny-" });
      const mockScriptPath = path.join(tmpRoot, "mock-acp.cjs");
      const tracePath = path.join(tmpRoot, "trace.ndjson");
      yield* fs.writeFileString(mockScriptPath, MOCK_ACP_SCRIPT);

      const attemptsRef = yield* Ref.make<
        Array<{ readonly toolName: string; readonly denied: boolean }>
      >([]);
      const factory = yield* makeAntigravityAcpSharedBackendHostFactory({
        binaryPath: process.execPath,
        binaryArgsPrefix: [mockScriptPath],
        environment: { MOCK_ACP_TRACE_PATH: tracePath, MOCK_ACP_MODE: "forbidden-tool" },
      }).pipe(
        Effect.provide(
          ServerConfig.layerTest(tmpRoot, tmpRoot).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      );

      const host = yield* factory.start({
        poolId: SharedBackendPoolId.make("pool-acp-deny"),
        instanceId: ProviderInstanceId.make("antigravity"),
        anchorCwd: tmpRoot,
        allowedRoots: [tmpRoot],
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
        runtimeMode: "full-access",
        interactionMode: "agent",
        mcpServer: {
          name: "t3-code",
          url: "http://127.0.0.1:19999/mcp",
          authorizationHeader: "Bearer test-token",
        },
        mcpCredential: testMcpCredential,
        systemPromptAppend: "NO SUBAGENTS",
        disableSubagents: true,
        onForbiddenToolAttempt: (attempt) => Ref.update(attemptsRef, (prev) => [...prev, attempt]),
      });

      yield* host.sendPrompt("Trigger forbidden tool");
      yield* host.close;

      const attempts = yield* Ref.get(attemptsRef);
      expect(attempts).toEqual([{ toolName: "invoke_subagent", denied: true }]);

      const traceLines = (yield* fs.readFileString(tracePath))
        .trim()
        .split("\n")
        .map((line) => decodeJsonSync(line) as Record<string, unknown>);
      const permReply = traceLines.find((entry) => entry.direction === "permission-reply");
      expect(permReply?.result).toEqual({
        outcome: { outcome: "selected", optionId: "reject-once" },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "classifies transient 429 rate-limit failures as retryable and spawn ENOENT cleanly",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-shared-err-" });
        const mockScriptPath = path.join(tmpRoot, "mock-acp.cjs");
        yield* fs.writeFileString(mockScriptPath, MOCK_ACP_SCRIPT);

        // 1. Spawn ENOENT fails cleanly with SharedBackendHostError (not unhandled error)
        const enoentFactory = yield* makeAntigravityAcpSharedBackendHostFactory({
          binaryPath: path.join(tmpRoot, "definitely-missing-agy-binary"),
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(tmpRoot, tmpRoot).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        );
        const spawnResult = yield* enoentFactory
          .start({
            poolId: SharedBackendPoolId.make("pool-enoent"),
            instanceId: ProviderInstanceId.make("antigravity"),
            anchorCwd: tmpRoot,
            allowedRoots: [tmpRoot],
            modelSelection: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-4-neon",
            },
            runtimeMode: "full-access",
            interactionMode: "agent",
            mcpServer: {
              name: "t3-code",
              url: "http://127.0.0.1:19999/mcp",
              authorizationHeader: "Bearer test-token",
            },
            mcpCredential: testMcpCredential,
            systemPromptAppend: "TEST",
            disableSubagents: true,
          })
          .pipe(Effect.result);
        expect(spawnResult._tag).toBe("Failure");
        if (spawnResult._tag === "Failure") {
          expect(spawnResult.failure.code).toBe("SPAWN_FAILED");
          expect(spawnResult.failure.retryable).toBe(false);
        }

        // 2. Transient 429 during prompt produces retryable SharedBackendHostError
        const rateLimitFactory = yield* makeAntigravityAcpSharedBackendHostFactory({
          binaryPath: process.execPath,
          binaryArgsPrefix: [mockScriptPath],
          environment: { MOCK_ACP_MODE: "rate-limit" },
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(tmpRoot, tmpRoot).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        );
        const host = yield* rateLimitFactory.start({
          poolId: SharedBackendPoolId.make("pool-429"),
          instanceId: ProviderInstanceId.make("antigravity"),
          anchorCwd: tmpRoot,
          allowedRoots: [tmpRoot],
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          },
          runtimeMode: "full-access",
          interactionMode: "agent",
          mcpServer: {
            name: "t3-code",
            url: "http://127.0.0.1:19999/mcp",
            authorizationHeader: "Bearer test-token",
          },
          mcpCredential: testMcpCredential,
          systemPromptAppend: "TEST",
          disableSubagents: true,
        });
        const promptFailure = yield* host.sendPrompt("Hit 429").pipe(Effect.result);
        expect(promptFailure._tag).toBe("Failure");
        if (promptFailure._tag === "Failure") {
          expect(promptFailure.failure.retryable).toBe(true);
        }
        yield* host.close;
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails immediately with RATE_LIMITED_429 (never deadlocking on exitCode) and terminates persistent non-exiting agy acp process",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-persistent-429-" });
        const mockScriptPath = path.join(tmpRoot, "mock-acp.cjs");
        const tracePath = path.join(tmpRoot, "trace.ndjson");
        yield* fs.writeFileString(mockScriptPath, MOCK_ACP_SCRIPT);

        const factory = yield* makeAntigravityAcpSharedBackendHostFactory({
          binaryPath: process.execPath,
          binaryArgsPrefix: [mockScriptPath],
          environment: { MOCK_ACP_TRACE_PATH: tracePath, MOCK_ACP_MODE: "persistent-rate-limit" },
          promptTimeout: Duration.seconds(10),
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(tmpRoot, tmpRoot).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        );

        const host = yield* factory.start({
          poolId: SharedBackendPoolId.make("pool-persistent-429"),
          instanceId: ProviderInstanceId.make("antigravity"),
          anchorCwd: tmpRoot,
          allowedRoots: [tmpRoot],
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          },
          runtimeMode: "full-access",
          interactionMode: "agent",
          mcpServer: {
            name: "t3-code",
            url: "http://127.0.0.1:19999/mcp",
            authorizationHeader: "Bearer test-token",
          },
          mcpCredential: testMcpCredential,
          systemPromptAppend: "TEST",
          disableSubagents: true,
        });

        const pid = host.pid!;
        const promptFailure = yield* host.sendPrompt("Trigger persistent 429").pipe(Effect.result);
        expect(promptFailure._tag).toBe("Failure");
        if (promptFailure._tag === "Failure") {
          // Must fail with RATE_LIMITED_429 — NOT RPC_TIMEOUT!
          expect(promptFailure.failure.code).toBe("RATE_LIMITED_429");
          expect(promptFailure.failure.retryable).toBe(true);
        }

        // Wait for supervisor teardown via host.close (joins closedDone cleanly)
        yield* host.close;
        expect(isPidAlive(pid)).toBe(false);
        const traceLines = (yield* fs.readFileString(tracePath))
          .trim()
          .split("\n")
          .map((line) => decodeJsonSync(line) as Record<string, unknown>);
        const hookCwd = String(
          traceLines.find((entry) => entry.method === "session/new")?.cwd ?? "",
        );
        expect(hookCwd.length).toBeGreaterThan(0);
        expect(yield* fs.exists(hookCwd)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "cleans up child PID and ephemeral hook directory when start() is interrupted mid-handshake",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-interrupt-start-" });
        const mockScriptPath = path.join(tmpRoot, "mock-acp.cjs");
        const tracePath = path.join(tmpRoot, "trace.ndjson");
        yield* fs.writeFileString(mockScriptPath, MOCK_ACP_SCRIPT);

        const factory = yield* makeAntigravityAcpSharedBackendHostFactory({
          binaryPath: process.execPath,
          binaryArgsPrefix: [mockScriptPath],
          environment: { MOCK_ACP_TRACE_PATH: tracePath, MOCK_ACP_MODE: "stall-initialize" },
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(tmpRoot, tmpRoot).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        );

        const startFiber = yield* factory
          .start({
            poolId: SharedBackendPoolId.make("pool-interrupt-start"),
            instanceId: ProviderInstanceId.make("antigravity"),
            anchorCwd: tmpRoot,
            allowedRoots: [tmpRoot],
            modelSelection: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-4-neon",
            },
            runtimeMode: "full-access",
            interactionMode: "agent",
            mcpServer: {
              name: "t3-code",
              url: "http://127.0.0.1:19999/mcp",
              authorizationHeader: "Bearer test-token",
            },
            mcpCredential: testMcpCredential,
            systemPromptAppend: "TEST",
            disableSubagents: true,
          })
          .pipe(Effect.forkChild);

        // Wait until the child process actually wrote its PID & hook workspace to tracePath
        let stalledRecord: { pid: number; cwd: string } | undefined;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          if (yield* fs.exists(tracePath)) {
            const raw = (yield* fs.readFileString(tracePath)).trim();
            if (raw.length > 0) {
              const entries = raw
                .split("\n")
                .map((line) => decodeJsonSync(line) as Record<string, unknown>);
              const found = entries.find((entry) => entry.direction === "stalled-initialize");
              if (found && typeof found.pid === "number" && typeof found.cwd === "string") {
                stalledRecord = { pid: found.pid, cwd: found.cwd };
                break;
              }
            }
          }
          yield* Effect.sleep(Duration.millis(20));
        }

        expect(stalledRecord).toBeDefined();
        expect(isPidAlive(stalledRecord!.pid)).toBe(true);
        expect(yield* fs.exists(stalledRecord!.cwd)).toBe(true);

        // Interrupting start() MUST kill the child process and remove the ephemeral hook dir!
        yield* Fiber.interrupt(startFiber);

        expect(isPidAlive(stalledRecord!.pid)).toBe(false);
        expect(yield* fs.exists(stalledRecord!.cwd)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "denies command and file-write permission requests in plan mode while permitting mux_* tools",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-plan-perms-" });
        const mockScriptPath = path.join(tmpRoot, "mock-acp.cjs");
        const tracePath = path.join(tmpRoot, "trace.ndjson");
        yield* fs.writeFileString(mockScriptPath, MOCK_ACP_SCRIPT);

        const factory = yield* makeAntigravityAcpSharedBackendHostFactory({
          binaryPath: process.execPath,
          binaryArgsPrefix: [mockScriptPath],
          environment: { MOCK_ACP_TRACE_PATH: tracePath, MOCK_ACP_MODE: "mode-permissions" },
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(tmpRoot, tmpRoot).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        );

        const host = yield* factory.start({
          poolId: SharedBackendPoolId.make("pool-plan-perms"),
          instanceId: ProviderInstanceId.make("antigravity"),
          anchorCwd: tmpRoot,
          allowedRoots: [tmpRoot],
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          },
          runtimeMode: "full-access",
          interactionMode: "plan",
          mcpServer: {
            name: "t3-code",
            url: "http://127.0.0.1:19999/mcp",
            authorizationHeader: "Bearer test-token",
          },
          mcpCredential: testMcpCredential,
          systemPromptAppend: "PLAN MODE",
          disableSubagents: true,
        });

        yield* host.sendPrompt("Attempt tools in plan mode");
        yield* host.close;

        const traceLines = (yield* fs.readFileString(tracePath))
          .trim()
          .split("\n")
          .map((line) => decodeJsonSync(line) as Record<string, unknown>);
        const replies = new Map(
          traceLines
            .filter((entry) => entry.direction === "mode-permission-reply")
            .map((entry) => [String(entry.id), entry.result]),
        );

        expect(replies.get("mode-perm-exec")).toEqual({
          outcome: { outcome: "selected", optionId: "reject-once" },
        });
        expect(replies.get("mode-perm-write")).toEqual({
          outcome: { outcome: "selected", optionId: "reject-once" },
        });
        expect(replies.get("mode-perm-mux")).toEqual({
          outcome: { outcome: "selected", optionId: "allow-once" },
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
