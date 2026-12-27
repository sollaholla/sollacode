// @effect-diagnostics nodeBuiltinImport:off
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import * as NodeEvents from "node:events";
import type * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type {
  Options as ClaudeQueryOptions,
  PermissionMode,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ApprovalRequestId,
  ClaudeSettings,
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ProviderItemId,
  ProviderRuntimeEvent,
  type RuntimeMode,
  RuntimeTaskId,
  ThreadId,
  TurnId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import {
  ACTION_APPROVAL_CHOICE,
  ACTION_APPROVAL_QUESTION_ID,
} from "@t3tools/shared/actionApproval";
import { automaticAnswerText } from "@t3tools/shared/agentModeAnswer";
import { AGENT_CONTINUE_PROMPT, AGENT_MODE_RULES } from "@t3tools/shared/agentMode";

import { createClaudeProcessGroupSpawner } from "../claudeProcessGroup.ts";
import { LOCAL_SERVER_POLICY } from "../sollaThreadTag.ts";
import {
  SYSTEM_PROMPT_MEMORY_POLICY,
  WORKSPACE_STORAGE_POLICY,
} from "../workspaceStoragePolicy.ts";
import { createModelSelection } from "@t3tools/shared/model";
import { mergeClaudeDiscoveredModels } from "./ClaudeProvider.ts";
import { assert, describe, it } from "@effect/vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { attachmentRelativePath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import { HEIC_FIXTURE_BASE64 } from "../../modelImageCompatibility.test-fixture.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ProviderAdapterProcessError, ProviderAdapterValidationError } from "../Errors.ts";
import type { ClaudeAdapterShape } from "../Services/ClaudeAdapter.ts";
import {
  CLAUDE_INTERRUPTED_REPLY_NOTE,
  CLAUDE_MONITOR_LIFECYCLE_NOTE,
  CLAUDE_RESUME_PROMPT_NOTE,
  classifyClaudeStreamFailure,
  describeClaudeSubagentStep,
  withClaudeResumeNote,
} from "./ClaudeAdapter.ts";
import {
  CLAUDE_PROXY_FIRST_BYTE_TIMEOUT_MS,
  CLAUDE_PROXY_API_TIMEOUT_MS,
} from "./ClaudeTokenOptimizerProxy.ts";
import { ProjectCheckStore, ProjectCheckStoreLive } from "../projectCheckHook.ts";
import * as SessionAgentContext from "../sessionAgentContext.ts";
import { SOLLA_MCP_AGENT_CONTEXT } from "../sideChatContext.ts";
import { markProcessShuttingDown, resetProcessShutdownForTesting } from "../processShutdown.ts";
import {
  isClaudeInterruptedResult,
  makeClaudeAdapter,
  type ClaudeAdapterLiveOptions,
} from "./ClaudeAdapter.ts";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

// Test-local service tag so the rest of the file can keep using `yield* ClaudeAdapter`.
class ClaudeAdapter extends Context.Service<ClaudeAdapter, ClaudeAdapterShape>()(
  "t3/provider/Layers/ClaudeAdapter.test/ClaudeAdapter",
) {}

describe("Claude result interruption classification", () => {
  it("recognizes the SDK diagnostic emitted by a user Stop as interruption", () => {
    assert.equal(
      isClaudeInterruptedResult({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"],
        terminal_reason: "aborted_streaming",
      } as unknown as SDKMessage & Parameters<typeof isClaudeInterruptedResult>[0]),
      true,
    );
  });

  it("recognizes an abort that landed mid-tool-call as interruption", () => {
    assert.equal(
      isClaudeInterruptedResult({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"],
      } as unknown as SDKMessage & Parameters<typeof isClaudeInterruptedResult>[0]),
      true,
    );
  });

  it("does not suppress an unrelated provider execution failure", () => {
    assert.equal(
      isClaudeInterruptedResult({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["Model process crashed"],
        terminal_reason: "provider_error",
      } as unknown as SDKMessage & Parameters<typeof isClaudeInterruptedResult>[0]),
      false,
    );
  });
});

class FakeClaudeQuery implements AsyncIterable<SDKMessage> {
  private readonly queue: Array<SDKMessage> = [];
  private readonly waiters: Array<{
    readonly resolve: (value: IteratorResult<SDKMessage>) => void;
    readonly reject: (reason: unknown) => void;
  }> = [];
  private done = false;
  private failure: unknown | undefined;

  public readonly interruptCalls: Array<void> = [];
  public readonly setModelCalls: Array<string | undefined> = [];
  public readonly setPermissionModeCalls: Array<string> = [];
  public readonly setMaxThinkingTokensCalls: Array<number | null> = [];
  public readonly applyFlagSettingsCalls: Array<Record<string, unknown>> = [];
  public readonly stopTaskCalls: Array<string> = [];
  public closeCalls = 0;

  emit(message: SDKMessage): void {
    if (this.done) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value: message });
      return;
    }
    this.queue.push(message);
  }

  fail(cause: unknown): void {
    if (this.done) {
      return;
    }
    this.done = true;
    this.failure = cause;
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(cause);
    }
  }

  finish(): void {
    if (this.done) {
      return;
    }
    this.done = true;
    this.failure = undefined;
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ done: true, value: undefined });
    }
  }

  readonly interrupt = async (): Promise<void> => {
    this.interruptCalls.push(undefined);
  };

  readonly stopTask = async (taskId: string): Promise<void> => {
    this.stopTaskCalls.push(taskId);
  };

  readonly setModel = async (model?: string): Promise<void> => {
    this.setModelCalls.push(model);
  };

  /** Holds setPermissionMode open, as a CLI busy with an interrupt can. */
  public permissionModeGate: Promise<void> | undefined;
  public permissionModeEntered: (() => void) | undefined;

  readonly setPermissionMode = async (mode: PermissionMode): Promise<void> => {
    this.setPermissionModeCalls.push(mode);
    this.permissionModeEntered?.();
    await this.permissionModeGate;
  };

  readonly setMaxThinkingTokens = async (maxThinkingTokens: number | null): Promise<void> => {
    this.setMaxThinkingTokensCalls.push(maxThinkingTokens);
  };

  readonly applyFlagSettings = async (settings: Record<string, unknown>): Promise<void> => {
    this.applyFlagSettingsCalls.push(settings);
  };

  readonly close = (): void => {
    this.closeCalls += 1;
    this.finish();
  };

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: () => {
        if (this.queue.length > 0) {
          const value = this.queue.shift();
          if (value) {
            return Promise.resolve({
              done: false,
              value,
            });
          }
        }
        if (this.failure !== undefined) {
          const failure = this.failure;
          this.failure = undefined;
          return Promise.reject(failure);
        }
        if (this.done) {
          return Promise.resolve({
            done: true,
            value: undefined,
          });
        }
        return new Promise((resolve, reject) => {
          this.waiters.push({
            resolve,
            reject,
          });
        });
      },
    };
  }
}

function makeHarness(config?: {
  readonly supportsThinkingDisplay?: ClaudeAdapterLiveOptions["supportsThinkingDisplay"];
  readonly getModelCapabilities?: ClaudeAdapterLiveOptions["getModelCapabilities"];
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: ClaudeAdapterLiveOptions["nativeEventLogger"];
  readonly cwd?: string;
  readonly baseDir?: string;
  readonly claudeConfig?: Partial<ClaudeSettings>;
  readonly instanceId?: ProviderInstanceId;
  readonly forkSession?: ClaudeAdapterLiveOptions["forkSession"];
  readonly createMcpProxy?: ClaudeAdapterLiveOptions["createMcpProxy"];
  readonly createQuery?: ClaudeAdapterLiveOptions["createQuery"];
  readonly spawnClaudeCodeProcess?: ClaudeAdapterLiveOptions["spawnClaudeCodeProcess"];
  readonly environment?: ClaudeAdapterLiveOptions["environment"];
}) {
  const query = new FakeClaudeQuery();
  let createInput:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
        readonly options: ClaudeQueryOptions;
      }
    | undefined;

  const adapterOptions: ClaudeAdapterLiveOptions = {
    ...(config?.supportsThinkingDisplay
      ? { supportsThinkingDisplay: config.supportsThinkingDisplay }
      : {}),
    ...(config?.getModelCapabilities ? { getModelCapabilities: config.getModelCapabilities } : {}),
    ...(config?.instanceId ? { instanceId: config.instanceId } : {}),
    createQuery: (input) => {
      createInput = input;
      return config?.createQuery?.(input) ?? query;
    },
    ...(config?.spawnClaudeCodeProcess
      ? { spawnClaudeCodeProcess: config.spawnClaudeCodeProcess }
      : {}),
    ...(config?.forkSession ? { forkSession: config.forkSession } : {}),
    ...(config?.createMcpProxy ? { createMcpProxy: config.createMcpProxy } : {}),
    environment: config?.environment ?? {},
    ...(config?.nativeEventLogger
      ? {
          nativeEventLogger: config.nativeEventLogger,
        }
      : {}),
    ...(config?.nativeEventLogPath
      ? {
          nativeEventLogPath: config.nativeEventLogPath,
        }
      : {}),
  };

  return {
    layer: Layer.effect(
      ClaudeAdapter,
      Effect.gen(function* () {
        const claudeConfig = decodeClaudeSettings(config?.claudeConfig ?? {});
        return yield* makeClaudeAdapter(claudeConfig, adapterOptions);
      }),
    ).pipe(
      Layer.provideMerge(
        ServerConfig.layerTest(
          config?.cwd ?? "/tmp/claude-adapter-test",
          config?.baseDir ?? "/tmp",
        ),
      ),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(NodeServices.layer),
    ),
    query,
    getLastCreateQueryInput: () => createInput,
  };
}

function makeDeterministicRandomService(seed = 0x1234_5678): {
  nextIntUnsafe: () => number;
  nextDoubleUnsafe: () => number;
} {
  let state = seed >>> 0;
  const nextIntUnsafe = (): number => {
    state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0;
    return state;
  };

  return {
    nextIntUnsafe,
    nextDoubleUnsafe: () => nextIntUnsafe() / 0x1_0000_0000,
  };
}

async function readFirstPromptText(
  input:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
      }
    | undefined,
): Promise<string | undefined> {
  const iterator = input?.prompt[Symbol.asyncIterator]();
  if (!iterator) {
    return undefined;
  }
  const next = await iterator.next();
  if (next.done) {
    return undefined;
  }
  return promptMessageText(next.value);
}

function promptMessageText(message: SDKUserMessage): string | undefined {
  if (typeof message.message.content === "string") {
    return message.message.content;
  }
  const content = message.message.content[0];
  if (!content || content.type !== "text") {
    return undefined;
  }
  return content.text;
}

async function readFirstPromptMessage(
  input:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
      }
    | undefined,
): Promise<SDKUserMessage | undefined> {
  const iterator = input?.prompt[Symbol.asyncIterator]();
  if (!iterator) {
    return undefined;
  }
  const next = await iterator.next();
  if (next.done) {
    return undefined;
  }
  return next.value;
}

const THREAD_ID = ThreadId.make("thread-claude-1");
const RESUME_THREAD_ID = ThreadId.make("thread-claude-resume");

describe("ClaudeAdapterLive", () => {
  it.effect("returns validation error for non-claude provider on startSession", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const result = yield* adapter
        .startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("codex"),
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      if (result._tag !== "Failure") {
        return;
      }
      assert.deepEqual(
        result.failure,
        new ProviderAdapterValidationError({
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "startSession",
          issue: "Expected provider 'claudeAgent' but received 'codex'.",
        }),
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("retains Claude session startup causes without exposing their messages", () => {
    const cause = new Error("credential material that must remain in the cause chain");
    const layer = Layer.effect(
      ClaudeAdapter,
      Effect.gen(function* () {
        const claudeConfig = decodeClaudeSettings({});
        return yield* makeClaudeAdapter(claudeConfig, {
          createQuery: () => {
            throw cause;
          },
        });
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest("/tmp/claude-adapter-test", "/tmp")),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const error = yield* adapter
        .startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        })
        .pipe(Effect.flip);

      assert.instanceOf(error, ProviderAdapterProcessError);
      assert.equal(error.detail, "Failed to start Claude runtime session.");
      assert.strictEqual(error.cause, cause);
      assert.notMatch(error.message, /credential material/u);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(layer),
    );
  });

  it.effect("starts a fresh Claude session when a persisted resume id no longer exists", () => {
    const staleSessionId = "753dc54b-e06f-464c-8dfc-d003e8bf3707";
    const query = new FakeClaudeQuery();
    const queryOptions: Array<ClaudeQueryOptions> = [];
    const harness = makeHarness({
      createQuery: (input) => {
        queryOptions.push(input.options);
        if (queryOptions.length === 1) {
          throw new Error(
            `Claude Code returned an error result: No conversation found with session ID: ${staleSessionId}`,
          );
        }
        return query;
      },
    });

    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: staleSessionId,
          resumeSessionAt: "assistant-before-runtime-loss",
          turnCount: 8,
        },
        runtimeMode: "full-access",
      });

      assert.equal(queryOptions.length, 2);
      assert.equal(queryOptions[0]?.resume, staleSessionId);
      assert.equal(queryOptions[0]?.sessionId, undefined);
      assert.equal(queryOptions[1]?.resume, undefined);
      assert.equal(queryOptions[1]?.forkSession, undefined);
      assert.match(
        queryOptions[1]?.sessionId ?? "",
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
      );
      assert.notEqual(queryOptions[1]?.sessionId, staleSessionId);
      assert.deepEqual(session.resumeCursor, {
        threadId: RESUME_THREAD_ID,
        resume: queryOptions[1]?.sessionId,
        turnCount: 8,
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "runs reviewer sessions with requested runtimeMode and appends the reviewer policy",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: ThreadId.make("vibe-review:item:2"),
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        const options = harness.getLastCreateQueryInput()?.options;
        assert.ok(options);
        assert.equal(options.permissionMode, "bypassPermissions");
        assert.equal(options.allowDangerouslySkipPermissions, true);
        assert.deepEqual(options.settingSources, ["user", "project", "local"]);
        assert.equal(options.hooks, undefined);
        const prompt =
          typeof options.systemPrompt === "object" &&
          options.systemPrompt !== null &&
          !Array.isArray(options.systemPrompt)
            ? options.systemPrompt.append
            : "";
        assert.include(prompt ?? "", "disposable review worktree");
        assert.include(prompt ?? "", "Never control the desktop");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("shares the listener only for new Claude sessions started while enabled", () => {
    const harness = makeHarness({ createQuery: () => new FakeClaudeQuery() });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const settings = yield* ServerSettingsService;
      const start = Effect.fn("startClaudeSession")(function* (id: string) {
        const threadId = ThreadId.make(id);
        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        const env = harness.getLastCreateQueryInput()?.options.env;
        assert.equal(env?.SOLLA_THREAD_ID, threadId);
        return new URL(env?.ANTHROPIC_BASE_URL ?? "");
      });
      const before = yield* start("before");
      yield* settings.updateSettings({ chatMode: "shared-backend" });
      const first = yield* start("first");
      const second = yield* start("second");
      assert.notEqual(before.origin, first.origin);
      assert.equal(first.origin, second.origin);
      assert.notEqual(first.pathname, second.pathname);
      yield* settings.updateSettings({ chatMode: "standard" });
      const after = yield* start("after");
      assert.notEqual(after.origin, first.origin);
      assert.notEqual(after.origin, before.origin);
      yield* adapter.stopSession(ThreadId.make("first"));
      assert.isTrue(yield* adapter.hasSession(ThreadId.make("second")));
      yield* adapter.stopAll();
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("derives bypass permission mode from full-access runtime policy", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(createInput?.options.settingSources, ["user", "project", "local"]);
      assert.equal(createInput?.options.permissionMode, "bypassPermissions");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, true);
      assert.equal(createInput?.options.env?.CLAUDE_CODE_MAX_RETRIES, "0");
      // Servers the agent starts inherit the chat's tag.
      assert.equal(createInput?.options.env?.SOLLA_THREAD_ID, THREAD_ID);
      assert.equal(
        createInput?.options.env?.CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS,
        String(CLAUDE_PROXY_FIRST_BYTE_TIMEOUT_MS),
      );
      assert.equal(createInput?.options.env?.API_TIMEOUT_MS, String(CLAUDE_PROXY_API_TIMEOUT_MS));
      assert.match(
        createInput?.options.env?.ANTHROPIC_BASE_URL ?? "",
        /^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{32}$/u,
      );
      assert.equal(
        createInput?.options.env?.T3CODE_CLAUDE_PROXY_BASE_URL,
        createInput?.options.env?.ANTHROPIC_BASE_URL,
      );
      assert.equal(createInput?.options.env?.T3CODE_CLAUDE_PROXY_UPSTREAM, "");
      // Without this the CLI caps Opus 5.5 at 200k and loads every MCP tool schema.
      assert.equal(createInput?.options.env?._CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL, "1");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("derives auto permission mode from auto runtime policy without skip flag", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "auto",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.permissionMode, "auto");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("loads Claude filesystem settings sources for SDK sessions", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(createInput?.options.settingSources, ["user", "project", "local"]);
      assert.equal(createInput?.options.permissionMode, undefined);
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps MCP tool schemas behind tool search unless the instance says otherwise", () => {
    const startedWith = (environment: NodeJS.ProcessEnv) => {
      const harness = makeHarness({ environment });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        return harness.getLastCreateQueryInput()?.options.env?.ENABLE_TOOL_SEARCH;
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    };
    return Effect.gen(function* () {
      assert.equal(yield* startedWith({ PATH: "/usr/bin" }), "true");
      assert.equal(yield* startedWith({ PATH: "/usr/bin", ENABLE_TOOL_SEARCH: "false" }), "false");
    });
  });

  it.effect("holds Claude to the project's check through Stop hooks", () => {
    const threadId = ThreadId.make("thread-claude-project-check");
    const harness = makeHarness();
    return Effect.gen(function* () {
      const store = yield* ProjectCheckStore;
      store.set(threadId, { name: "Test", command: "true", cwd: "/tmp", env: {} });
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const hooks = harness.getLastCreateQueryInput()?.options.hooks;
      assert.equal(hooks?.Stop?.length, 1);
      assert.equal(hooks?.PostToolUse?.[0]?.matcher, "Edit|MultiEdit|Write|NotebookEdit");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer.pipe(Layer.provideMerge(ProjectCheckStoreLive))),
    );
  });

  it.effect("puts a custom agent's standing context in the system prompt", () => {
    const threadId = ThreadId.make("thread-claude-agent-context");
    const harness = makeHarness();
    const context = {
      kind: "agent",
      text: "<solla_vm_agent_context>Scout</solla_vm_agent_context>",
    } as const;
    return Effect.gen(function* () {
      SessionAgentContext.setSessionAgentContext(threadId, context);
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const systemPrompt = harness.getLastCreateQueryInput()?.options.systemPrompt;
      assert.include(
        typeof systemPrompt === "object" && systemPrompt !== null && "append" in systemPrompt
          ? String(systemPrompt.append)
          : "",
        context.text,
      );
      assert.deepEqual(SessionAgentContext.readDeliveredSessionAgentContext(threadId), context);
      assert.equal(adapter.capabilities.sessionAgentContext, "session-start");
    }).pipe(
      Effect.ensuring(Effect.sync(() => SessionAgentContext.clearSessionAgentContext(threadId))),
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("exposes Solla's runtime-injected collaboration tools to Claude", () => {
    const threadId = ThreadId.make("thread-claude-solla-mcp");
    const providerInstanceId = ProviderInstanceId.make("claudeAgent");
    const mcpServer = new McpServer({
      name: "Solla Code test",
      version: "0.0.0-test",
    });
    let mcpProxyInput:
      | {
          readonly endpoint: string;
          readonly authorizationHeader: string;
        }
      | undefined;
    const harness = makeHarness({
      createMcpProxy: async (input) => {
        mcpProxyInput = input;
        return {
          serverConfig: {
            type: "sdk",
            name: "Solla Code",
            instance: mcpServer,
          },
          close: async () => undefined,
        };
      },
    });

    return Effect.gen(function* () {
      yield* Effect.sync(() =>
        McpProviderSession.setMcpProviderSession({
          environmentId: EnvironmentId.make("environment-solla-mcp"),
          threadId,
          providerSessionId: "provider-session-solla-mcp",
          providerInstanceId,
          endpoint: "http://127.0.0.1:3773/mcp",
          authorizationHeader: "Bearer test-solla-mcp-token",
        }),
      );

      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(mcpProxyInput, {
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer test-solla-mcp-token",
      });
      const mcpServerConfig = createInput?.options.mcpServers?.["t3-code"];
      assert.equal(mcpServerConfig?.type, "sdk");
      if (mcpServerConfig?.type === "sdk") {
        assert.equal(mcpServerConfig.name, "Solla Code");
        assert.strictEqual(mcpServerConfig.instance, mcpServer);
      }
      assert.deepEqual(createInput?.options.systemPrompt, {
        type: "preset",
        preset: "claude_code",
        append: [
          CLAUDE_INTERRUPTED_REPLY_NOTE,
          CLAUDE_MONITOR_LIFECYCLE_NOTE,
          SOLLA_MCP_AGENT_CONTEXT,
          AGENT_MODE_RULES,
          LOCAL_SERVER_POLICY,
          WORKSPACE_STORAGE_POLICY,
          SYSTEM_PROMPT_MEMORY_POLICY,
        ].join("\n\n"),
      });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          McpProviderSession.clearMcpProviderSession(threadId);
        }),
      ),
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "tells every Claude session that a resumed session's no-reply lines are not its own",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        const systemPrompt = harness.getLastCreateQueryInput()?.options.systemPrompt;
        assert.deepEqual(systemPrompt, {
          type: "preset",
          preset: "claude_code",
          append: [
            CLAUDE_INTERRUPTED_REPLY_NOTE,
            CLAUDE_MONITOR_LIFECYCLE_NOTE,
            AGENT_MODE_RULES,
            LOCAL_SERVER_POLICY,
            WORKSPACE_STORAGE_POLICY,
            SYSTEM_PROMPT_MEMORY_POLICY,
          ].join("\n\n"),
        });
        assert.include(
          CLAUDE_INTERRUPTED_REPLY_NOTE,
          'Never reply with "No response requested." yourself',
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("uses bypass permissions for full-access claude sessions", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.permissionMode, "bypassPermissions");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards claude effort levels into query options", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "effort", value: "max" }],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, "max");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("runs Claude SDK sessions with the configured CLAUDE_CONFIG_DIR", () => {
    const harness = makeHarness({ claudeConfig: { homePath: "~/.claude-work" } });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(
        createInput?.options.env?.CLAUDE_CONFIG_DIR,
        NodePath.join(NodeOS.homedir(), ".claude-work"),
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("maps the Claude Opus 4.7 default effort to the SDK-supported max value", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-7",
        },
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, "max");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("maps xhigh effort for Claude Opus 4.7 to the SDK-supported max value", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-7",
          [{ id: "effort", value: "xhigh" }],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, "max");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("preserves xhigh effort for Claude Fable 5", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
          [{ id: "effort", value: "xhigh" }],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, "xhigh");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("applies the chosen effort verbatim for a custom Claude model id", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(ProviderInstanceId.make("claudeAgent"), "fable-5.1", [
          { id: "effort", value: "xhigh" },
        ]),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, "xhigh");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("routes opted-in Claude sessions through the loopback Token Optimizer", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
        ),
        tokenOptimizerEnabled: true,
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.match(
        createInput?.options.env?.ANTHROPIC_BASE_URL ?? "",
        /^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{32}$/u,
      );
      yield* adapter.stopSession(THREAD_ID);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "enables progress before a later model switch and preserves explicit launch flags",
    () => {
      const harness = makeHarness({
        supportsThinkingDisplay: () => true,
        claudeConfig: { launchArgs: "--thinking-display omitted" },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-sonnet-5",
          ),
          runtimeMode: "full-access",
        });
        assert.equal(
          harness.getLastCreateQueryInput()?.options.extraArgs?.["thinking-display"],
          "omitted",
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("enables progress on modern CLI sessions before switching to Opus", () => {
    const harness = makeHarness({ supportsThinkingDisplay: () => true });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-5",
        ),
        runtimeMode: "full-access",
      });
      assert.equal(
        harness.getLastCreateQueryInput()?.options.extraArgs?.["thinking-display"],
        "summarized",
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const effort of [undefined, "xhigh"] as const) {
    it.effect(`uses discovered model options at ${effort ?? "provider default"} effort`, () => {
      const [model] = mergeClaudeDiscoveredModels(
        [],
        [
          {
            value: "claude-opus-6[1m]",
            supportsEffort: true,
            supportedEffortLevels: ["low", "xhigh"],
            supportsFastMode: true,
          },
        ],
      );
      const harness = makeHarness({
        getModelCapabilities: (slug) =>
          slug === model?.slug ? (model?.capabilities ?? undefined) : undefined,
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-opus-6[1m]",
            [...(effort ? [{ id: "effort", value: effort }] : []), { id: "fastMode", value: true }],
          ),
          autoCompactionThresholdPercentage: 80,
          runtimeMode: "full-access",
        });
        const opts = harness.getLastCreateQueryInput()?.options;
        assert.equal(opts?.model, "claude-opus-6[1m]");
        assert.equal(opts?.effort, effort);
        assert.deepEqual(opts?.settings, {
          fastMode: true,
          autoCompactEnabled: true,
          autoCompactWindow: 640_000,
        });
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });
  }

  for (const effort of [undefined, "xhigh", "max"] as const) {
    it.effect(`configures Opus 5.5 at ${effort ?? "default"} effort with a fixed 1M window`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-opus-5-5",
            [
              ...(effort ? [{ id: "effort", value: effort }] : []),
              { id: "fastMode", value: true },
              { id: "thinking", value: false },
              { id: "contextWindow", value: "200k" },
            ],
          ),
          autoCompactionThresholdPercentage: 80,
          runtimeMode: "full-access",
        });
        const opts = harness.getLastCreateQueryInput()?.options;
        assert.equal(opts?.model, "claude-opus-5-5");
        assert.equal(opts?.effort, effort ?? "medium");
        assert.deepEqual(opts?.settings, {
          fastMode: true,
          autoCompactEnabled: true,
          autoCompactWindow: 640_000,
        });
        assert.equal(opts?.includePartialMessages, true);
        assert.equal(opts?.extraArgs?.["thinking-display"], "summarized");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });
  }

  it.effect("preserves xhigh effort for Claude Opus 5", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-5",
          [{ id: "effort", value: "xhigh" }],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, "xhigh");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("falls back to default effort when unsupported max is requested for Sonnet 4.6", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "max" }],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, "high");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ignores adaptive effort for Haiku 4.5", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-haiku-4-5",
          [{ id: "effort", value: "high" }],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards Claude thinking toggle into SDK settings for Haiku 4.5", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-haiku-4-5",
          [{ id: "thinking", value: false }],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(createInput?.options.settings, {
        alwaysThinkingEnabled: false,
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("configures the SDK auto-compaction window from the usable context budget", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "contextWindow", value: "1m" }],
        ),
        autoCompactionThresholdPercentage: 80,
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(createInput?.options.settings, {
        autoCompactEnabled: true,
        autoCompactWindow: 640_000,
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ignores Claude thinking toggle for non-Haiku models", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "thinking", value: false }],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.settings, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards claude fast mode into SDK settings", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "fastMode", value: true }],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(createInput?.options.settings, {
        fastMode: true,
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards an explicit disabled fast mode into SDK settings", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "fastMode", value: false }],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(createInput?.options.settings, {
        fastMode: false,
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("clears fast mode on the live SDK session before the next turn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "fastMode", value: true }],
        ),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "continue at normal speed",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "fastMode", value: false }],
        ),
        attachments: [],
      });

      assert.deepEqual(harness.query.applyFlagSettingsCalls, [{ fastMode: false }]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ignores claude fast mode for non-opus models", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "fastMode", value: true }],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.settings, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("treats ultrathink as a prompt keyword instead of a session effort", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "ultrathink" }],
        ),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "Investigate the edge cases",
        attachments: [],
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "ultrathink" }],
        ),
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, "high");
      const promptText = yield* Effect.promise(() => readFirstPromptText(createInput));
      assert.equal(promptText, "Ultrathink:\nInvestigate the edge cases");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("embeds image attachments in Claude user messages", () => {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "claude-attachments-"));
    const harness = makeHarness({
      cwd: "/tmp/project-claude-attachments",
      baseDir,
    });
    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() =>
          NodeFS.rmSync(baseDir, {
            recursive: true,
            force: true,
          }),
        ),
      );

      const adapter = yield* ClaudeAdapter;
      const { attachmentsDir } = yield* ServerConfig;

      const attachment = {
        type: "image" as const,
        id: "thread-claude-attachment-12345678-1234-1234-1234-123456789abc",
        name: "diagram.png",
        mimeType: "image/png",
        sizeBytes: 4,
      };
      const attachmentPath = NodePath.join(attachmentsDir, attachmentRelativePath(attachment));
      NodeFS.mkdirSync(NodePath.dirname(attachmentPath), { recursive: true });
      NodeFS.writeFileSync(attachmentPath, Uint8Array.from([1, 2, 3, 4]));

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "What's in this image?",
        attachments: [attachment],
      });

      const createInput = harness.getLastCreateQueryInput();
      const promptMessage = yield* Effect.promise(() => readFirstPromptMessage(createInput));
      assert.isDefined(promptMessage);
      assert.deepEqual(promptMessage?.message.content, [
        {
          type: "text",
          text: "What's in this image?",
        },
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: "AQIDBA==",
          },
        },
      ]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("converts persisted HEIC attachments before sending them to Claude", () => {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "claude-heic-attachments-"));
    const harness = makeHarness({
      cwd: "/tmp/project-claude-heic-attachments",
      baseDir,
    });
    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() =>
          NodeFS.rmSync(baseDir, {
            recursive: true,
            force: true,
          }),
        ),
      );

      const adapter = yield* ClaudeAdapter;
      const { attachmentsDir } = yield* ServerConfig;
      const heicBytes = Buffer.from(HEIC_FIXTURE_BASE64, "base64");
      const attachment = {
        type: "image" as const,
        id: "thread-claude-heic-12345678-1234-1234-1234-123456789abc",
        name: "FullSizeRender.heic",
        mimeType: "image/heic",
        sizeBytes: heicBytes.byteLength,
      };
      const attachmentPath = NodePath.join(attachmentsDir, attachmentRelativePath(attachment));
      NodeFS.mkdirSync(NodePath.dirname(attachmentPath), { recursive: true });
      NodeFS.writeFileSync(attachmentPath, heicBytes);

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "What's in this image?",
        attachments: [attachment],
      });

      const promptMessage = yield* Effect.promise(() =>
        readFirstPromptMessage(harness.getLastCreateQueryInput()),
      );
      assert.isDefined(promptMessage);
      const content = promptMessage?.message.content;
      assert.isArray(content);
      const imageBlock = content?.[1] as
        | {
            readonly type?: string;
            readonly source?: { readonly media_type?: string; readonly data?: string };
          }
        | undefined;
      assert.equal(imageBlock?.type, "image");
      assert.equal(imageBlock?.source?.media_type, "image/jpeg");
      assert.match(imageBlock?.source?.data ?? "", /^\/9j\//u);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("omits unsupported persisted attachments without failing the Claude turn", () => {
    const baseDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "claude-unsupported-attachments-"),
    );
    const harness = makeHarness({
      cwd: "/tmp/project-claude-unsupported-attachments",
      baseDir,
    });
    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() =>
          NodeFS.rmSync(baseDir, {
            recursive: true,
            force: true,
          }),
        ),
      );

      const adapter = yield* ClaudeAdapter;
      const { attachmentsDir } = yield* ServerConfig;
      const attachment = {
        type: "image" as const,
        id: "thread-claude-tiff-12345678-1234-1234-1234-123456789abc",
        name: "legacy-scan.tiff",
        mimeType: "image/tiff",
        sizeBytes: 4,
      };
      const attachmentPath = NodePath.join(attachmentsDir, attachmentRelativePath(attachment));
      NodeFS.mkdirSync(NodePath.dirname(attachmentPath), { recursive: true });
      NodeFS.writeFileSync(attachmentPath, Uint8Array.from([1, 2, 3, 4]));

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "Continue despite the legacy attachment.",
        attachments: [attachment],
      });

      const promptMessage = yield* Effect.promise(() =>
        readFirstPromptMessage(harness.getLastCreateQueryInput()),
      );
      assert.isDefined(promptMessage);
      const content = promptMessage?.message.content;
      assert.isArray(content);
      assert.deepEqual(content, [
        {
          type: "text",
          text: "Continue despite the legacy attachment.",
        },
        {
          type: "text",
          text: "[Attachment 'legacy-scan.tiff' was omitted because it could not be converted to a model-compatible image. Unsupported image attachment type 'image/tiff'.]",
        },
      ]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("maps Claude stream/runtime messages to canonical provider runtime events", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 10).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-5",
        },
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-0",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "Hi",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-3",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-1",
            name: "Bash",
            input: {
              command: "ls",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-4",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-1",
        uuid: "assistant-1",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-1",
          content: [{ type: "text", text: "Hi" }],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-1",
        uuid: "result-1",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "item.started",
          "item.completed",
          "turn.completed",
        ],
      );

      const turnStarted = runtimeEvents[3];
      assert.equal(turnStarted?.type, "turn.started");
      if (turnStarted?.type === "turn.started") {
        assert.equal(String(turnStarted.turnId), String(turn.turnId));
      }

      const deltaEvent = runtimeEvents.find((event) => event.type === "content.delta");
      assert.equal(deltaEvent?.type, "content.delta");
      if (deltaEvent?.type === "content.delta") {
        assert.equal(deltaEvent.payload.delta, "Hi");
        assert.equal(String(deltaEvent.turnId), String(turn.turnId));
      }

      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "command_execution");
      }

      const assistantCompletedIndex = runtimeEvents.findIndex(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "assistant_message",
      );
      const toolStartedIndex = runtimeEvents.findIndex((event) => event.type === "item.started");
      assert.equal(
        assistantCompletedIndex >= 0 &&
          toolStartedIndex >= 0 &&
          assistantCompletedIndex < toolStartedIndex,
        true,
      );

      const turnCompleted = runtimeEvents[runtimeEvents.length - 1];
      assert.equal(turnCompleted?.type, "turn.completed");
      if (turnCompleted?.type === "turn.completed") {
        assert.equal(String(turnCompleted.turnId), String(turn.turnId));
        assert.equal(turnCompleted.payload.state, "completed");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("steers a running turn instead of opening a new one on mid-turn sendTurn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.takeUntil(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runCollect, Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const promptIterator = harness.getLastCreateQueryInput()?.prompt[Symbol.asyncIterator]();
      assert.isDefined(promptIterator);
      if (promptIterator === undefined) return;

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "run 5 commands",
        attachments: [],
      });
      yield* Effect.promise(() => promptIterator.next());

      // Steer: a second sendTurn while the turn is still running continues
      // the same turn — the message is queued into the live agent loop.
      const steeredTurnFiber = yield* adapter
        .sendTurn({
          threadId: session.threadId,
          input: "actually run 15",
          attachments: [],
          liveSteerTarget: {
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            activeTurnId: turn.turnId,
          },
        })
        .pipe(Effect.forkChild);
      const consumedSteer = yield* Effect.promise(() => promptIterator.next());
      assert.equal(consumedSteer.done, false);
      if (!consumedSteer.done) {
        assert.equal(promptMessageText(consumedSteer.value), "actually run 15");
      }
      const steeredTurn = yield* Fiber.join(steeredTurnFiber);
      assert.equal(String(steeredTurn.turnId), String(turn.turnId));

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-steer",
        uuid: "assistant-steer-1",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-steer-1",
          content: [{ type: "text", text: "Adjusting to 15." }],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-steer",
        uuid: "result-steer-1",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const turnStartedEvents = runtimeEvents.filter((event) => event.type === "turn.started");
      const turnCompletedEvents = runtimeEvents.filter((event) => event.type === "turn.completed");

      // One turn boundary for the whole run: the steer produced no
      // turn.completed/turn.started pair.
      assert.equal(turnStartedEvents.length, 1);
      assert.equal(String(turnStartedEvents[0]?.turnId), String(turn.turnId));
      assert.equal(turnCompletedEvents.length, 1);
      assert.equal(String(turnCompletedEvents[0]?.turnId), String(turn.turnId));
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("fails an explicit live steer when its exact Claude turn is stale", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "run the long task",
        attachments: [],
      });
      const exit = yield* adapter
        .sendTurn({
          threadId: session.threadId,
          input: "must not reach a different turn",
          attachments: [],
          liveSteerTarget: {
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            activeTurnId: TurnId.make("turn-no-longer-active"),
          },
        })
        .pipe(Effect.exit);

      assert.equal(exit._tag, "Failure");
      const sessions = yield* adapter.listSessions();
      assert.equal(sessions[0]?.status, "running");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("delivers a steer aimed at a synthetic turn as the person's own turn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const promptIterator = harness.getLastCreateQueryInput()?.prompt[Symbol.asyncIterator]();
      assert.isDefined(promptIterator);
      if (promptIterator === undefined) return;

      // Background work reports in between prompts, so the adapter opens a
      // synthetic turn and the session reads as running.
      const syntheticStartedFiber = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "turn.started"),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-synthetic-steer",
        uuid: "assistant-background-1",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-background-1",
          content: [{ type: "text", text: "The background check finished." }],
        },
      } as unknown as SDKMessage);
      const [syntheticStarted] = yield* Fiber.join(syntheticStartedFiber);
      const syntheticTurnId = syntheticStarted?.turnId;
      assert.isDefined(syntheticTurnId);
      if (syntheticTurnId === undefined) return;
      const [running] = yield* adapter.listSessions();
      assert.equal(running?.status, "running");
      assert.equal(String(running?.activeTurnId), String(syntheticTurnId));

      // Orchestration sees that turn as the running one and steers the queued
      // message at it. It used to be refused every time, so the message never left.
      const sendFiber = yield* adapter
        .sendTurn({
          threadId: session.threadId,
          input: "queued while it worked",
          attachments: [],
          liveSteerTarget: {
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            activeTurnId: syntheticTurnId,
          },
        })
        .pipe(Effect.forkChild);
      const consumed = yield* Effect.promise(() => promptIterator.next());
      assert.equal(consumed.done, false);
      if (!consumed.done) {
        assert.equal(promptMessageText(consumed.value), "queued while it worked");
      }
      const sent = yield* Fiber.join(sendFiber);
      assert.notEqual(String(sent.turnId), String(syntheticTurnId));
      const [after] = yield* adapter.listSessions();
      assert.equal(String(after?.activeTurnId), String(sent.turnId));
      yield* adapter.stopSession(session.threadId);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("drops a queued live steer when a successor owns the turn before SDK pull", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const promptIterator = harness.getLastCreateQueryInput()?.prompt[Symbol.asyncIterator]();
      assert.isDefined(promptIterator);
      if (promptIterator === undefined) return;

      const predecessor = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "predecessor prompt",
        attachments: [],
      });
      const consumedPredecessor = yield* Effect.promise(() => promptIterator.next());
      assert.equal(consumedPredecessor.done, false);
      if (!consumedPredecessor.done) {
        assert.equal(promptMessageText(consumedPredecessor.value), "predecessor prompt");
      }

      const staleSteerFiber = yield* adapter
        .sendTurn({
          threadId: session.threadId,
          input: "stale queued steer",
          attachments: [],
          liveSteerTarget: {
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            activeTurnId: predecessor.turnId,
          },
        })
        .pipe(Effect.exit, Effect.forkChild);

      const predecessorCompleted = yield* adapter.streamEvents.pipe(
        Stream.filter(
          (event) => event.type === "turn.completed" && event.turnId === predecessor.turnId,
        ),
        Stream.runHead,
        Effect.forkChild,
      );
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-queue-race",
        uuid: "result-queue-race-predecessor",
      } as unknown as SDKMessage);
      yield* Fiber.join(predecessorCompleted);

      const successor = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "successor prompt",
        attachments: [],
      });
      assert.notEqual(String(successor.turnId), String(predecessor.turnId));
      const nextNativePrompt = yield* Effect.promise(() => promptIterator.next());
      assert.equal(nextNativePrompt.done, false);
      if (!nextNativePrompt.done) {
        assert.equal(promptMessageText(nextNativePrompt.value), "successor prompt");
      }
      const staleSteerExit = yield* Fiber.join(staleSteerFiber);
      assert.equal(staleSteerExit._tag, "Failure");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("fails a queued live steer when Claude stops before SDK pull", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }),
      ).pipe(Effect.forkChild);
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const promptIterator = harness.getLastCreateQueryInput()?.prompt[Symbol.asyncIterator]();
      assert.isDefined(promptIterator);
      if (promptIterator === undefined) return;

      const predecessor = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "predecessor prompt",
        attachments: [],
      });
      const consumedPredecessor = yield* Effect.promise(() => promptIterator.next());
      assert.equal(consumedPredecessor.done, false);

      const steerMessageId = MessageId.make("claude-stop-before-live-steer-pull");
      const queuedSteerFiber = yield* adapter
        .sendTurn({
          threadId: session.threadId,
          messageId: steerMessageId,
          input: "must not be reported delivered",
          attachments: [],
          liveSteerTarget: {
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            activeTurnId: predecessor.turnId,
          },
        })
        .pipe(Effect.exit, Effect.forkChild);
      // All work before the acceptance wait is synchronous or queue-backed;
      // yielding lets the child reach its pending SDK-pull Deferred.
      for (let attempt = 0; attempt < 8; attempt += 1) {
        yield* Effect.yieldNow;
      }
      assert.isUndefined(queuedSteerFiber.pollUnsafe());

      yield* adapter.stopSession(session.threadId);
      const queuedSteerExit = yield* Fiber.join(queuedSteerFiber);
      assert.equal(queuedSteerExit._tag, "Failure");
      for (let attempt = 0; attempt < 8; attempt += 1) {
        yield* Effect.yieldNow;
      }
      assert.isFalse(
        runtimeEvents.some(
          (event) =>
            event.type === "message.delivered" && event.payload.messageId === steerMessageId,
        ),
      );
      yield* Fiber.interrupt(runtimeEventsFiber);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("fails a send whose session stops mid-dispatch instead of waiting forever", () => {
    // A stopped session's prompt queue refuses offers without failing them.
    // A send that was inside a control request when Stop landed went on to
    // queue anyway and waited for an SDK pull that could never come; as a
    // steer it held the thread's steer lane for hours (thread b084bc7f).
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      let releasePermissionMode = () => {};
      harness.query.permissionModeGate = new Promise<void>((resolve) => {
        releasePermissionMode = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        harness.query.permissionModeEntered = resolve;
      });

      const sendFiber = yield* adapter
        .sendTurn({
          threadId: session.threadId,
          messageId: MessageId.make("claude-send-across-stop"),
          input: "sent while Stop lands",
          attachments: [],
          interactionMode: "default",
        })
        .pipe(Effect.exit, Effect.forkChild);
      yield* Effect.promise(() => entered);
      yield* adapter.stopSession(session.threadId);
      releasePermissionMode();

      const exit = yield* Fiber.join(sendFiber);
      assert.equal(exit._tag, "Failure");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("reports a steer's native dispatch once the SDK takes it", () => {
    // The steer lane holds a thread's later messages until the steer ahead of
    // them is dispatched. Claude never said so, which held them through the
    // steer's whole delivery bookkeeping instead.
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const promptIterator = harness.getLastCreateQueryInput()?.prompt[Symbol.asyncIterator]();
      assert.isDefined(promptIterator);
      if (promptIterator === undefined) return;

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "run the long task",
        attachments: [],
      });
      yield* Effect.promise(() => promptIterator.next());

      const dispatched = yield* Deferred.make<void>();
      const steerFiber = yield* adapter
        .sendTurn(
          {
            threadId: session.threadId,
            messageId: MessageId.make("claude-steer-native-dispatch"),
            input: "and then this",
            attachments: [],
            liveSteerTarget: {
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              activeTurnId: turn.turnId,
            },
          },
          { onNativeDispatch: Deferred.succeed(dispatched, undefined).pipe(Effect.asVoid) },
        )
        .pipe(Effect.forkChild);
      for (let attempt = 0; attempt < 8; attempt += 1) {
        yield* Effect.yieldNow;
      }
      // Queued for the SDK but not yet taken.
      assert.isFalse(yield* Deferred.isDone(dispatched));

      const consumed = yield* Effect.promise(() => promptIterator.next());
      assert.equal(consumed.done, false);
      yield* Fiber.join(steerFiber);
      assert.isTrue(yield* Deferred.isDone(dispatched));
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("resolves a receipt-bearing prompt only after the Claude SDK pulls it", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const promptIterator = harness.getLastCreateQueryInput()?.prompt[Symbol.asyncIterator]();
      assert.isDefined(promptIterator);
      if (promptIterator === undefined) return;

      const messageId = MessageId.make("claude-synthetic-receipt-acceptance");
      const receiptFiber = yield* adapter.streamEvents.pipe(
        Stream.filter(
          (event) => event.type === "message.delivered" && event.payload.messageId === messageId,
        ),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      const sendFiber = yield* adapter
        .sendTurn({
          threadId: session.threadId,
          messageId,
          input: "receipt-bearing synthetic prompt",
          attachments: [],
        })
        .pipe(Effect.forkChild);
      for (let attempt = 0; attempt < 8; attempt += 1) {
        yield* Effect.yieldNow;
      }
      assert.isUndefined(sendFiber.pollUnsafe());

      const consumed = yield* Effect.promise(() => promptIterator.next());
      assert.equal(consumed.done, false);
      if (!consumed.done) {
        assert.equal(promptMessageText(consumed.value), "receipt-bearing synthetic prompt");
      }
      const receipts = yield* Fiber.join(receiptFiber);
      const sent = yield* Fiber.join(sendFiber);
      assert.equal(receipts.length, 1);
      assert.equal(sent.threadId, session.threadId);
      assert.equal(receipts[0]?.turnId, sent.turnId);
      yield* adapter.stopSession(session.threadId);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("fails a receipt-bearing prompt when Claude stops before SDK pull", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }),
      ).pipe(Effect.forkChild);
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const messageId = MessageId.make("claude-synthetic-stop-before-pull");
      const sendFiber = yield* adapter
        .sendTurn({
          threadId: session.threadId,
          messageId,
          input: "must not survive session teardown",
          attachments: [],
        })
        .pipe(Effect.exit, Effect.forkChild);
      for (let attempt = 0; attempt < 8; attempt += 1) {
        yield* Effect.yieldNow;
      }
      assert.isUndefined(sendFiber.pollUnsafe());

      yield* adapter.stopSession(session.threadId);
      assert.equal((yield* Fiber.join(sendFiber))._tag, "Failure");
      for (let attempt = 0; attempt < 8; attempt += 1) {
        yield* Effect.yieldNow;
      }
      assert.isFalse(
        runtimeEvents.some(
          (event) => event.type === "message.delivered" && event.payload.messageId === messageId,
        ),
      );
      yield* Fiber.interrupt(runtimeEventsFiber);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("maps Claude reasoning deltas, streamed tool inputs, and tool results", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 11).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-thinking",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "thinking_delta",
            thinking: "Let",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-tool-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-grep-1",
            name: "Grep",
            input: {},
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-tool-input-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 1,
          delta: {
            type: "input_json_delta",
            partial_json: '{"pattern":"foo","path":"src"}',
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-tool-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "user",
        session_id: "sdk-session-tool-streams",
        uuid: "user-tool-result",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-grep-1",
              content: "src/example.ts:1:foo",
            },
          ],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-tool-streams",
        uuid: "result-tool-streams",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.started",
          "item.updated",
          "item.updated",
          "item.completed",
          "turn.completed",
        ],
      );

      const reasoningDelta = runtimeEvents.find(
        (event) => event.type === "content.delta" && event.payload.streamKind === "reasoning_text",
      );
      assert.equal(reasoningDelta?.type, "content.delta");
      if (reasoningDelta?.type === "content.delta") {
        assert.equal(reasoningDelta.payload.delta, "Let");
        assert.equal(String(reasoningDelta.turnId), String(turn.turnId));
      }

      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "dynamic_tool_call");
      }

      const toolInputUpdated = runtimeEvents.find(
        (event) =>
          event.type === "item.updated" &&
          (event.payload.data as { input?: { pattern?: string; path?: string } } | undefined)?.input
            ?.pattern === "foo",
      );
      assert.equal(toolInputUpdated?.type, "item.updated");
      if (toolInputUpdated?.type === "item.updated") {
        assert.deepEqual(toolInputUpdated.payload.data, {
          toolName: "Grep",
          input: {
            pattern: "foo",
            path: "src",
          },
        });
      }

      const toolResultUpdated = runtimeEvents.find(
        (event) =>
          event.type === "item.updated" &&
          (event.payload.data as { result?: { tool_use_id?: string } } | undefined)?.result
            ?.tool_use_id === "tool-grep-1",
      );
      assert.equal(toolResultUpdated?.type, "item.updated");
      if (toolResultUpdated?.type === "item.updated") {
        assert.equal(
          (
            toolResultUpdated.payload.data as {
              result?: { content?: string };
            }
          ).result?.content,
          "src/example.ts:1:foo",
        );
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("falls back to a default plan step label for blank TodoWrite content", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 10).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-todo-plan",
        uuid: "stream-todo-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-todo-1",
            name: "TodoWrite",
            input: {},
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-todo-plan",
        uuid: "stream-todo-input",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 1,
          delta: {
            type: "input_json_delta",
            partial_json:
              '{"todos":[{"content":"   ","status":"in_progress"},{"content":"Ship it","status":"completed"}]}',
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-todo-plan",
        uuid: "stream-todo-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-todo-plan",
        uuid: "result-todo-plan",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const planUpdated = runtimeEvents.find((event) => event.type === "turn.plan.updated");
      assert.equal(planUpdated?.type, "turn.plan.updated");
      if (planUpdated?.type === "turn.plan.updated") {
        assert.equal(String(planUpdated.turnId), String(turn.turnId));
        assert.deepEqual(planUpdated.payload.plan, [
          { step: "Task", status: "inProgress" },
          { step: "Ship it", status: "completed" },
        ]);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("classifies Claude Task tool invocations as collaboration agent work", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "delegate this",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-task",
        uuid: "stream-task-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "tool-task-1",
            name: "Task",
            input: {
              description: "Review the database layer",
              prompt: "Audit the SQL changes",
              subagent_type: "code-reviewer",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-task",
        uuid: "assistant-task-1",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-task-1",
          content: [{ type: "text", text: "Delegated" }],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-task",
        uuid: "result-task-1",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "collab_agent_tool_call");
        assert.equal(toolStarted.payload.title, "Subagent task");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("treats user-aborted Claude results as interrupted without a runtime error", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 6).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: false,
        errors: ["Error: Request was aborted."],
        stop_reason: "tool_use",
        session_id: "sdk-session-abort",
        uuid: "result-abort",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "turn.completed",
        ],
      );

      const turnCompleted = runtimeEvents[runtimeEvents.length - 1];
      assert.equal(turnCompleted?.type, "turn.completed");
      if (turnCompleted?.type === "turn.completed") {
        assert.equal(String(turnCompleted.turnId), String(turn.turnId));
        assert.equal(turnCompleted.payload.state, "interrupted");
        assert.equal(turnCompleted.payload.errorMessage, "Error: Request was aborted.");
        assert.equal(turnCompleted.payload.stopReason, "tool_use");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("closes the session when the Claude stream aborts after a turn starts", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];

      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.fail(new Error("All fibers interrupted without error"));

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEventsFiber.interruptUnsafe();
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "turn.completed",
          "session.exited",
        ],
      );

      const turnCompleted = runtimeEvents[4];
      assert.equal(turnCompleted?.type, "turn.completed");
      if (turnCompleted?.type === "turn.completed") {
        assert.equal(String(turnCompleted.turnId), String(turn.turnId));
        assert.equal(turnCompleted.payload.state, "interrupted");
        assert.equal(turnCompleted.payload.errorMessage, "Claude runtime interrupted.");
      }

      const sessionExited = runtimeEvents[5];
      assert.equal(sessionExited?.type, "session.exited");

      assert.equal(yield* adapter.hasSession(THREAD_ID), false);
      const sessions = yield* adapter.listSessions();
      assert.equal(sessions.length, 0);
      assert.equal(harness.query.closeCalls, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("blames no one when the stream dies because the app is quitting", () => {
    // Every app update produced a red "Runtime error": the installer quits the
    // app mid-turn, the pipe breaks, and the turn it interrupted recorded the
    // agent as having failed. The adapter's own teardown flag cannot catch this
    // — the socket dies before the teardown path runs.
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });

      markProcessShuttingDown();
      harness.query.fail(new Error("write EPIPE"));

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEventsFiber.interruptUnsafe();

      assert.equal(
        runtimeEvents.some((event) => event.type === "runtime.error"),
        false,
      );
      // Nothing is recorded at all: the turn was interrupted by the shutdown,
      // and startup settles turns left running as incomplete.
      assert.equal(
        runtimeEvents.some((event) => event.type === "turn.completed"),
        false,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
      Effect.ensuring(Effect.sync(resetProcessShutdownForTesting)),
    );
  });

  it.effect("keeps Claude stream failure events structural", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.fail(new Error("credential material that must stay in the cause chain"));

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEventsFiber.interruptUnsafe();

      const runtimeError = runtimeEvents.find((event) => event.type === "runtime.error");
      assert.equal(runtimeError?.type, "runtime.error");
      if (runtimeError?.type === "runtime.error") {
        assert.equal(runtimeError.payload.message, "Claude runtime stream failed.");
        // A classification is derived from the cause and safe to keep; the
        // cause text itself is not, which is what the message assertion above
        // and the leak check below are guarding.
        assert.deepEqual(runtimeError.payload.detail, {
          failureCount: 1,
          failureTags: ["ProviderAdapterProcessError"],
          failureReason: "unknown",
        });
        // The message equality above and this exact-shape detail together are
        // the leak check: any field carrying the cause would break one of them.
        assert.equal(runtimeError.payload.message.includes("credential material"), false);
      }

      const completed = runtimeEvents.find((event) => event.type === "turn.completed");
      assert.equal(completed?.type, "turn.completed");
      if (completed?.type === "turn.completed") {
        assert.equal(completed.payload.state, "failed");
        assert.equal(completed.payload.errorMessage, "Claude runtime stream failed.");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("treats a restart tearing down the transport as an interruption", () => {
    // A restart kills the CLI, the pipe breaks, and the SDK iterable rejects
    // before the shutdown flag is set. That surfaced to the user as a red
    // "Claude runtime stream failed." toast for a restart they asked for.
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.fail(new Error("write EPIPE"));

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEventsFiber.interruptUnsafe();

      // No error is reported at all: nothing failed, the process went away.
      assert.equal(
        runtimeEvents.find((event) => event.type === "runtime.error"),
        undefined,
      );

      const completed = runtimeEvents.find((event) => event.type === "turn.completed");
      assert.equal(completed?.type, "turn.completed");
      if (completed?.type === "turn.completed") {
        assert.equal(completed.payload.state, "interrupted");
        // Says which kind of interruption, so it does not read as the user
        // having hit stop either.
        assert.equal(
          completed.payload.errorMessage,
          "Claude runtime stopped because the session was restarted.",
        );
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("still reports a genuine stream failure as an error", () => {
    // The guard must not swallow real failures: only transport-teardown shapes
    // are reclassified.
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.fail(new Error("model returned an invalid response"));

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEventsFiber.interruptUnsafe();

      const runtimeError = runtimeEvents.find((event) => event.type === "runtime.error");
      assert.equal(runtimeError?.type, "runtime.error");
      const completed = runtimeEvents.find((event) => event.type === "turn.completed");
      if (completed?.type === "turn.completed") {
        assert.equal(completed.payload.state, "failed");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("reports a diagnostic when the stream ends mid-turn without failing", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      // A clean end-of-iteration while a turn is live: the runtime went away
      // without raising. Previously this settled as "interrupted" and wrote
      // nothing at all — and because ingestion maps every non-failed
      // completion to session status "ready", the projection then recorded the
      // abandoned turn as "completed".
      harness.query.finish();

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEventsFiber.interruptUnsafe();

      const expected = "Claude runtime stream ended before the turn finished.";

      const runtimeError = runtimeEvents.find((event) => event.type === "runtime.error");
      assert.equal(runtimeError?.type, "runtime.error");
      if (runtimeError?.type === "runtime.error") {
        assert.equal(runtimeError.payload.message, expected);
      }

      const completed = runtimeEvents.find((event) => event.type === "turn.completed");
      assert.equal(completed?.type, "turn.completed");
      if (completed?.type === "turn.completed") {
        // "failed" is load-bearing: any other state projects to "completed".
        assert.equal(completed.payload.state, "failed");
        assert.equal(completed.payload.errorMessage, expected);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("closes the previous session before replacing an existing thread session", () => {
    const queries: FakeClaudeQuery[] = [];
    const layer = Layer.effect(
      ClaudeAdapter,
      Effect.gen(function* () {
        const claudeConfig = decodeClaudeSettings({});
        return yield* makeClaudeAdapter(claudeConfig, {
          createQuery: () => {
            const query = new FakeClaudeQuery();
            queries.push(query);
            return query;
          },
        });
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest("/tmp/claude-adapter-test", "/tmp")),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 6).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const firstSession = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const secondSession = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
        resumeCursor: firstSession.resumeCursor,
      });

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const activeSessions = yield* adapter.listSessions();

      assert.equal(queries.length, 2);
      assert.equal(queries[0]?.closeCalls, 1);
      assert.equal(queries[1]?.closeCalls, 0);
      assert.equal(yield* adapter.hasSession(THREAD_ID), true);
      assert.equal(activeSessions.length, 1);
      assert.deepEqual(activeSessions[0]?.resumeCursor, secondSession.resumeCursor);
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "session.started",
          "session.configured",
          "session.state.changed",
        ],
      );
      assert.equal(
        runtimeEvents.some((event) => event.type === "session.exited"),
        false,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(layer),
    );
  });

  it.effect("closes the SDK before joining an idle iterator shutdown", () => {
    const query = new FakeClaudeQuery();
    const reading = Promise.withResolvers<void>();
    const returning = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<IteratorResult<SDKMessage>>();
    let closeCallsWhenReturning = -1;
    const close = query.close;
    (query as { close: () => void }).close = () => {
      close();
      closed.resolve({ done: true, value: undefined });
    };
    query[Symbol.asyncIterator] = () => ({
      next: () => {
        reading.resolve();
        return closed.promise;
      },
      return: () => {
        closeCallsWhenReturning = query.closeCalls;
        returning.resolve();
        return closed.promise;
      },
    });
    const harness = makeHarness({ createQuery: () => query });

    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Effect.promise(() => reading.promise);
      const stopping = yield* adapter.stopSession(THREAD_ID).pipe(Effect.forkChild);
      yield* Effect.promise(() => returning.promise);
      // Release the old implementation's deadlock so the regression fails on
      // the shutdown ordering, without relying on a test timeout.
      if (query.closeCalls === 0) query.close();
      yield* Fiber.join(stopping);
      assert.equal(closeCallsWhenReturning, 1);
      assert.equal(query.closeCalls, 1);
      assert.equal((yield* adapter.listSessions()).length, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("stopSession does not throw into the SDK prompt consumer", () => {
    // The SDK consumes user messages via `for await (... of prompt)`.
    // Stopping a session must end that loop cleanly — not throw an error.
    //
    // FakeClaudeQuery.close() masks this by resolving pending iterators
    // before the shutdown propagates. Override it to match real SDK behavior
    // where close() does not resolve the prompt consumer.
    const query = new FakeClaudeQuery();
    (query as { close: () => void }).close = () => {
      query.closeCalls += 1;
    };

    let promptConsumerError: unknown = undefined;

    const layer = Layer.effect(
      ClaudeAdapter,
      Effect.gen(function* () {
        const claudeConfig = decodeClaudeSettings({});
        return yield* makeClaudeAdapter(claudeConfig, {
          createQuery: (input) => {
            // Simulate the SDK consuming the prompt iterable
            (async () => {
              try {
                for await (const _message of input.prompt) {
                  /* SDK processes user messages */
                }
              } catch (error) {
                promptConsumerError = error;
              }
            })();
            return query;
          },
        });
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest("/tmp/claude-adapter-test", "/tmp")),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.runForEach(
        adapter.streamEvents,
        () => Effect.void,
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.stopSession(THREAD_ID);

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* TestClock.adjust("50 millis");
      yield* Effect.yieldNow;

      runtimeEventsFiber.interruptUnsafe();

      assert.equal(
        promptConsumerError,
        undefined,
        `Prompt consumer should not receive a thrown error on session stop, ` +
          `but got: "${promptConsumerError instanceof Error ? promptConsumerError.message : String(promptConsumerError)}"`,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(layer),
    );
  });

  it.effect("suppresses stream failures caused by stopping all Claude sessions", () => {
    const queries: Array<FakeClaudeQuery> = [];
    const layer = Layer.effect(
      ClaudeAdapter,
      Effect.gen(function* () {
        const claudeConfig = decodeClaudeSettings({});
        return yield* makeClaudeAdapter(claudeConfig, {
          createQuery: () => {
            const query = new FakeClaudeQuery();
            queries.push(query);
            return query;
          },
        });
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest("/tmp/claude-adapter-test", "/tmp")),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }),
      ).pipe(Effect.forkChild);
      const secondThreadId = ThreadId.make("thread-claude-shutdown-2");

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.startSession({
        threadId: secondThreadId,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "first", attachments: [] });
      yield* adapter.sendTurn({ threadId: secondThreadId, input: "second", attachments: [] });

      const firstQuery = queries[0];
      const secondQuery = queries[1];
      assert.isDefined(firstQuery);
      assert.isDefined(secondQuery);
      (firstQuery as { close: () => void }).close = () => {
        firstQuery.closeCalls += 1;
        secondQuery.fail(new Error("stream closed while the app is quitting"));
        firstQuery.finish();
      };

      yield* adapter.stopAll();
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEventsFiber.interruptUnsafe();

      assert.equal(
        runtimeEvents.some((event) => event.type === "runtime.error"),
        false,
      );
      assert.deepEqual(
        runtimeEvents
          .filter((event) => event.type === "turn.completed")
          .map((event) => event.payload.state),
        ["interrupted", "interrupted"],
      );
      assert.equal((yield* adapter.listSessions()).length, 0);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(layer),
    );
  });

  it.effect("settles terminal task patches without waiting for a notification", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const completed = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "task.completed"),
        Stream.take(4),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      for (const status of [
        "pending",
        "running",
        "paused",
        "completed",
        "failed",
        "killed",
      ] as const) {
        harness.query.emit({
          type: "system",
          subtype: "task_updated",
          task_id: `task-${status}`,
          patch: {
            status,
            description: `Task ${status}`,
            ...(status === "failed" ? { error: "Command exited with code 1" } : {}),
          },
          session_id: "task-patches",
          uuid: "00000000-0000-4000-8000-000000000001",
        });
      }
      harness.query.emit({
        type: "system",
        subtype: "task_notification",
        task_id: "task-completed",
        status: "completed",
        summary: "Final command output",
        output_file: "/tmp/task-output",
        session_id: "task-patches",
        uuid: "00000000-0000-4000-8000-000000000002",
      });
      const events = Array.from(yield* Fiber.join(completed));
      assert.deepEqual(
        events.map((event) => event.payload.status),
        ["completed", "failed", "stopped", "completed"],
      );
      assert.deepEqual(
        events.map((event) => event.turnId),
        [undefined, undefined, undefined, undefined],
      );
      assert.equal(events[0]?.payload.title, "Task completed");
      assert.equal(events[1]?.payload.summary, "Command exited with code 1");
      assert.equal(events[3]?.payload.summary, "Final command output");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("identifies Monitor tasks after their tool call and parent turn have finished", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const started = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "task.started"),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Watch the log", attachments: [] });
      harness.query.emit({
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "monitor-tool",
            name: "Monitor",
            input: { command: "tail -f /tmp/build.log" },
          },
        },
        session_id: "monitor-session",
        uuid: "monitor-start",
        parent_tool_use_id: null,
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "monitor-tool",
              content: "Monitor started (task watch-1)",
            },
          ],
        },
        parent_tool_use_id: null,
        session_id: "monitor-session",
        uuid: "monitor-result",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "The watch is running",
        session_id: "monitor-session",
        uuid: "parent-finished",
      } as unknown as SDKMessage);
      for (const [id, toolUseId, taskType] of [
        ["watch-1", "monitor-tool", "local_bash"],
        ["build-1", "bash-tool", "local_bash"],
        ["agent-1", "agent-tool", "local_agent"],
      ]) {
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: id,
          tool_use_id: toolUseId,
          task_type: taskType,
          description: id,
          session_id: "monitor-session",
          uuid: id,
        } as SDKMessage);
      }
      const events = Array.from(yield* Fiber.join(started));
      assert.deepEqual(
        events.map((event) => event.payload.taskType),
        ["local_monitor", "local_bash", "local_agent"],
      );
      assert.equal((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount, 3);
      const completed = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "task.completed"),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkChild,
      );
      for (const taskId of ["watch-1", "build-1", "agent-1"]) {
        harness.query.emit({
          type: "system",
          subtype: "task_updated",
          task_id: taskId,
          patch: { status: "completed" },
          session_id: "monitor-session",
          uuid: `end-${taskId}`,
        } as SDKMessage);
      }
      yield* Fiber.join(completed);
      assert.equal((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount, 0);
      const resumed = yield* adapter.streamEvents.pipe(
        Stream.filter(
          (event) => event.type === "session.state.changed" && event.payload.state === "running",
        ),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      harness.query.emit({
        type: "system",
        subtype: "session_state_changed",
        state: "running",
        session_id: "monitor-session",
        uuid: "native-wakeup",
      } as unknown as SDKMessage);
      yield* Fiber.join(resumed);
      assert.equal((yield* adapter.listSessions())[0]?.status, "running");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "reconciles missing Monitor tasks from background_tasks_changed while guarding fresh starts",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const started = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "task.started"),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        for (const taskId of ["watch-seen", "watch-fresh"]) {
          harness.query.emit({
            type: "system",
            subtype: "task_started",
            task_id: taskId,
            task_type: "local_monitor",
            description: `Watch ${taskId}`,
            session_id: "roster-session",
            uuid: `start-${taskId}`,
          } as SDKMessage);
        }
        yield* Fiber.join(started);
        assert.equal((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount, 2);

        const settled = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "task.completed"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        // Stale roster frame sees `watch-seen` live while `watch-fresh` has not
        // yet appeared in any roster snapshot within the start grace window.
        harness.query.emit({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [
            { task_id: "watch-seen", task_type: "local_bash", description: "Watch watch-seen" },
          ],
          session_id: "roster-session",
          uuid: "roster-1",
        } as unknown as SDKMessage);
        // Empty roster drops `watch-seen` immediately without closing `watch-fresh`.
        harness.query.emit({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [],
          session_id: "roster-session",
          uuid: "roster-2",
        } as unknown as SDKMessage);

        const [event] = Array.from(yield* Fiber.join(settled));
        assert.equal(event?.payload.taskId, "watch-seen");
        assert.equal(event?.payload.status, "stopped");
        assert.equal(event?.payload.title, "Watch watch-seen");
        assert.equal((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount, 1);

        // Once the grace window elapses, a roster omitting `watch-fresh` settles it too.
        yield* TestClock.adjust("6 seconds");
        const settledFresh = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "task.completed"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        harness.query.emit({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [],
          session_id: "roster-session",
          uuid: "roster-3",
        } as unknown as SDKMessage);
        const [freshEvent] = Array.from(yield* Fiber.join(settledFresh));
        assert.equal(freshEvent?.payload.taskId, "watch-fresh");
        assert.equal(freshEvent?.payload.status, "stopped");
        assert.equal((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount, 0);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "settles tasks on stopped status, end_time patches, TaskStop results, expiry notices, and stopTask",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        const patchEvents = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "task.completed"),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild,
        );
        for (const [taskId, patch] of [
          ["patch-stopped", { status: "stopped", description: "Stopped watch" }],
          ["patch-end-ok", { end_time: 123456, description: "Ended watch" }],
          ["patch-end-err", { end_time: 123457, error: "Pipe closed" }],
        ] as const) {
          harness.query.emit({
            type: "system",
            subtype: "task_updated",
            task_id: taskId,
            patch,
            session_id: "monitor-patches",
            uuid: `uuid-${taskId}`,
          } as unknown as SDKMessage);
        }
        const resolvedPatches = Array.from(yield* Fiber.join(patchEvents));
        assert.deepEqual(
          resolvedPatches.map((event) => [event.payload.taskId, event.payload.status]),
          [
            ["patch-stopped", "stopped"],
            ["patch-end-ok", "completed"],
            ["patch-end-err", "failed"],
          ],
        );

        const started = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "task.started"),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild,
        );
        for (const [taskId, desc] of [
          ["watch-expire", "Watch build log"],
          ["watch-stop", "Watch deploy log"],
          ["watch-rpc", "Watch test log"],
        ] as const) {
          harness.query.emit({
            type: "system",
            subtype: "task_started",
            task_id: taskId,
            task_type: "local_monitor",
            description: desc,
            session_id: "monitor-patches",
            uuid: `start-${taskId}`,
          } as unknown as SDKMessage);
        }
        yield* Fiber.join(started);

        const progressAndDone = yield* adapter.streamEvents.pipe(
          Stream.filter(
            (event) => event.type === "task.progress" || event.type === "task.completed",
          ),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild,
        );
        // Monitor event refreshes progress without closing the watch.
        harness.query.emit({
          type: "user",
          message: {
            role: "user",
            content:
              '<task-notification>\n<task-id>watch-expire</task-id>\n<summary>Monitor event: "Watch build log"</summary>\n<event>step 2/4 finished</event>\n</task-notification>',
          },
          parent_tool_use_id: null,
          session_id: "monitor-patches",
          uuid: "monitor-event-1",
        } as unknown as SDKMessage);
        // Monitor expiry notice settles the watch even if task_updated was dropped.
        harness.query.emit({
          type: "user",
          message: {
            role: "user",
            content:
              '<task-notification>\n<task-id>watch-expire</task-id>\n<summary>Monitor event: "Watch build log"</summary>\n<event>[Monitor expired after 30m with 1 event delivered. Re-arm it if you still need the watch.]</event>\n</task-notification>',
          },
          parent_tool_use_id: null,
          session_id: "monitor-patches",
          uuid: "monitor-expire-1",
        } as unknown as SDKMessage);
        // Successful TaskStop settles the monitor even if task_updated was dropped.
        harness.query.emit({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "task-stop-call",
              name: "TaskStop",
              input: { task_id: "watch-stop" },
            },
          },
          session_id: "monitor-patches",
          uuid: "task-stop-start",
          parent_tool_use_id: null,
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "task-stop-call",
                content: "Task watch-stop stopped",
              },
            ],
          },
          parent_tool_use_id: null,
          session_id: "monitor-patches",
          uuid: "task-stop-result",
        } as unknown as SDKMessage);

        const lifecycle = Array.from(yield* Fiber.join(progressAndDone));
        const progressEvent = lifecycle[0];
        const expiredEvent = lifecycle[1];
        const stoppedEvent = lifecycle[2];
        assert.equal(progressEvent?.type, "task.progress");
        if (progressEvent?.type === "task.progress") {
          assert.equal(progressEvent.payload.taskId, "watch-expire");
          assert.equal(progressEvent.payload.summary, "step 2/4 finished");
        }
        assert.equal(expiredEvent?.type, "task.completed");
        if (expiredEvent?.type === "task.completed") {
          assert.equal(expiredEvent.payload.taskId, "watch-expire");
          assert.equal(expiredEvent.payload.status, "stopped");
        }
        assert.equal(stoppedEvent?.type, "task.completed");
        if (stoppedEvent?.type === "task.completed") {
          assert.equal(stoppedEvent.payload.taskId, "watch-stop");
          assert.equal(stoppedEvent.payload.status, "stopped");
        }

        // Direct stopTask RPC clears local active count immediately.
        assert.equal((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount, 1);
        yield* adapter.stopTask!(THREAD_ID, RuntimeTaskId.make("watch-rpc"));
        assert.deepEqual(harness.query.stopTaskCalls, ["watch-rpc"]);
        assert.equal((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount, 0);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("settles only outstanding background tasks when their session closes", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const started = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "task.started"),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      for (const taskId of ["done", "pending"]) {
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: taskId,
          task_type: "local_bash",
          description: taskId,
          session_id: "tasks-session",
          uuid: taskId,
        } as SDKMessage);
      }
      yield* Fiber.join(started);
      const finished = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "task.completed"),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      harness.query.emit({
        type: "system",
        subtype: "task_notification",
        task_id: "done",
        status: "completed",
        summary: "Done",
        session_id: "tasks-session",
        uuid: "done-result",
      } as unknown as SDKMessage);
      yield* Fiber.join(finished);
      assert.equal((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount, 1);
      const stopped = yield* adapter.streamEvents.pipe(
        Stream.filter(
          (event) => event.type === "task.completed" || event.type === "session.exited",
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.stopSession(THREAD_ID);
      const events = Array.from(yield* Fiber.join(stopped));
      assert.equal(events[0]?.type, "task.completed");
      if (events[0]?.type === "task.completed") {
        assert.equal(events[0].payload.taskId, "pending");
        assert.equal(events[0].payload.status, "stopped");
      }
      assert.equal(events[1]?.type, "session.exited");
      assert.deepEqual(yield* adapter.listSessions(), []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards Claude task progress summaries for subagent updates", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.takeUntil(
        adapter.streamEvents,
        (event) => event.type === "task.progress",
      ).pipe(Stream.runCollect, Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: "task-subagent-1",
        description: "Running background teammate",
        summary: "Code reviewer checked the migration edge cases.",
        usage: {
          total_tokens: 123,
          tool_uses: 4,
          duration_ms: 987,
        },
        session_id: "sdk-session-task-summary",
        uuid: "task-progress-1",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const progressEvent = runtimeEvents.find((event) => event.type === "task.progress");
      assert.equal(progressEvent?.type, "task.progress");
      if (progressEvent?.type === "task.progress") {
        assert.equal(
          progressEvent.payload.summary,
          "Code reviewer checked the migration edge cases.",
        );
        assert.equal(progressEvent.payload.description, "Running background teammate");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  // Message shapes below are what Claude Code 2.1.321 streamed for a skill
  // with `context: fork`: a task start, then nothing but forwarded tool calls.
  it.effect("reports a forked skill's tool calls as task progress when the SDK sends none", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      let progressCount = 0;
      const runtimeEventsFiber = yield* Stream.takeUntil(
        adapter.streamEvents,
        (event) => event.type === "task.progress" && ++progressCount === 2,
      ).pipe(Stream.runCollect, Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      harness.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "task-fork-1",
        tool_use_id: "toolu_skill",
        description: "/code-review",
        subagent_type: "general-purpose",
        task_type: "local_agent",
        skip_transcript: true,
        ambient: true,
        session_id: "sdk-session-fork",
        uuid: "task-started-fork",
      } as unknown as SDKMessage);
      const subagentMessage = (uuid: string, name: string, input: Record<string, unknown>) =>
        ({
          type: "assistant",
          parent_tool_use_id: "toolu_skill",
          agent_id: "task-fork-1",
          subagent_type: "general-purpose",
          task_description: "Review the current diff",
          message: {
            id: `msg-${uuid}`,
            role: "assistant",
            content: [{ type: "tool_use", id: `toolu-${uuid}`, name, input }],
          },
          session_id: "sdk-session-fork",
          uuid,
        }) as unknown as SDKMessage;
      harness.query.emit(
        subagentMessage("fork-step-1", "Bash", {
          command: "pnpm exec tsc --noEmit",
          description: "Check typecheck output",
        }),
      );
      harness.query.emit(
        subagentMessage("fork-step-2", "Read", { file_path: "/Users/me/project/src/viewport.ts" }),
      );

      const progress = Array.from(yield* Fiber.join(runtimeEventsFiber)).flatMap((event) =>
        event.type === "task.progress" ? [event.payload] : [],
      );
      assert.deepEqual(
        progress.map((payload) => [payload.taskId, payload.description, payload.lastToolName]),
        [
          ["task-fork-1", "Running Check typecheck output", "Bash"],
          ["task-fork-1", "Reading /Users/me/project/src/viewport.ts", "Read"],
        ],
      );
      assert.deepEqual(
        progress.map((payload) => (payload.usage as { tool_uses: number }).tool_uses),
        [1, 2],
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("leaves progress to the SDK for a subagent that reports its own", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEventsFiber = yield* Stream.takeUntil(
        adapter.streamEvents,
        (event) => event.type === "task.completed",
      ).pipe(Stream.runCollect, Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      harness.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "task-agent-1",
        tool_use_id: "toolu_agent",
        description: "Audit the migration",
        task_type: "local_agent",
        session_id: "sdk-session-agent",
        uuid: "task-started-agent",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: "task-agent-1",
        tool_use_id: "toolu_agent",
        description: "Running List migrations",
        usage: { total_tokens: 28, tool_uses: 1, duration_ms: 9 },
        last_tool_name: "Bash",
        session_id: "sdk-session-agent",
        uuid: "task-progress-agent",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "assistant",
        parent_tool_use_id: "toolu_agent",
        agent_id: "task-agent-1",
        message: {
          id: "msg-agent-step",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu-agent-step",
              name: "Read",
              input: { file_path: "/Users/me/project/migrations/081.sql" },
            },
          ],
        },
        session_id: "sdk-session-agent",
        uuid: "agent-step",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_notification",
        task_id: "task-agent-1",
        tool_use_id: "toolu_agent",
        status: "completed",
        summary: "Audit finished",
        session_id: "sdk-session-agent",
        uuid: "task-done-agent",
      } as unknown as SDKMessage);

      const progress = Array.from(yield* Fiber.join(runtimeEventsFiber)).flatMap((event) =>
        event.type === "task.progress" ? [event.payload.description] : [],
      );
      assert.deepEqual(progress, ["Running List migrations"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it("names a subagent step the way the SDK's own progress does", () => {
    assert.equal(
      describeClaudeSubagentStep("Bash", { command: "ls -la\npwd", description: "List the tree" }),
      "Running List the tree",
    );
    assert.equal(describeClaudeSubagentStep("Bash", { command: "ls -la\npwd" }), "Running ls -la");
    assert.equal(
      describeClaudeSubagentStep("Edit", { file_path: "/Users/me/project/a.ts" }),
      "Editing /Users/me/project/a.ts",
    );
    assert.equal(describeClaudeSubagentStep("Grep", { pattern: "TODO" }), "Searching for TODO");
    assert.equal(describeClaudeSubagentStep("Skill", { skill: "simplify" }), "Running /simplify");
    assert.equal(describeClaudeSubagentStep("mcp__docs__search", {}), "Running mcp__docs__search");
  });

  it.effect("consumes undeclared and UX-internal system subtypes without warning rows", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => runtimeEvents.push(event)),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      // Undeclared wire-only roster snapshot + every typed UX-internal
      // subtype and top-level type consumed silently: none may surface as
      // unknown-subtype warnings.
      for (const message of [
        {
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "t1", task_type: "local_agent", description: "Say hi" }],
          session_id: "session",
          uuid: "roster",
        },
        {
          // A commit, push or branch switch the agent just made. The work log
          // already shows the command that did it, so this notice only ever
          // added a red row to a push that went fine.
          type: "system",
          subtype: "vcs_state_changed",
          kind: "push",
          branch: "main",
          cwd: "/repo",
          session_id: "session",
          uuid: "vcs",
        },
        {
          // The CLI's project scan guessing the kind of project. Rendered as
          // an orange warning in every turn of an app project until now.
          type: "system",
          subtype: "dev_intent",
          kind: "ios_app",
          trigger: "project_scan",
          session_id: "session",
          uuid: "intent",
        },
        {
          // A subtype no release of the adapter knows yet: logged, not shown.
          type: "system",
          subtype: "future_status_notice",
          detail: "something informational",
          session_id: "session",
          uuid: "future-system",
        },
        { type: "future_top_level_notice", session_id: "session", uuid: "future-type" },
        {
          type: "system",
          subtype: "task_updated",
          task_id: "t1",
          patch: { status: "running" },
          session_id: "session",
          uuid: "tu",
        },
        { type: "system", subtype: "commands_changed", session_id: "session", uuid: "cc" },
        { type: "system", subtype: "model_refusal_fallback", session_id: "session", uuid: "mrf" },
        { type: "system", subtype: "local_command_output", session_id: "session", uuid: "lco" },
        { type: "system", subtype: "plugin_install", session_id: "session", uuid: "pi" },
        { type: "system", subtype: "memory_recall", session_id: "session", uuid: "mr" },
        { type: "system", subtype: "elicitation_complete", session_id: "session", uuid: "ec" },
        { type: "prompt_suggestion", suggestion: "try this", session_id: "session", uuid: "ps" },
        {
          type: "system",
          subtype: "notification",
          key: "context",
          text: "low priority note",
          priority: "low",
          session_id: "session",
          uuid: "notif",
        },
      ]) {
        harness.query.emit(message as unknown as SDKMessage);
      }
      // High-priority notifications DO surface as a warning row.
      harness.query.emit({
        type: "system",
        subtype: "notification",
        key: "limit",
        text: "context window nearly full",
        priority: "high",
        session_id: "session",
        uuid: "notif-high",
      } as unknown as SDKMessage);
      // session_state_changed maps to the matching session states.
      for (const [state, uuid] of [
        ["running", "ssc-run"],
        ["requires_action", "ssc-req"],
        ["idle", "ssc-idle"],
      ]) {
        harness.query.emit({
          type: "system",
          subtype: "session_state_changed",
          state,
          session_id: "session",
          uuid,
        } as unknown as SDKMessage);
      }
      // api_retry maps to a session heartbeat, not a warning row.
      harness.query.emit({
        type: "system",
        subtype: "api_retry",
        attempt: 3,
        max_retries: 10,
        retry_delay_ms: 1000,
        error_status: 502,
        error: { type: "api_error" },
        session_id: "session",
        uuid: "retry",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const warnings = runtimeEvents.filter((event) => event.type === "runtime.warning");
      // Exactly one warning: the high-priority notification. Nothing else.
      assert.deepEqual(
        warnings.map((event) => event.payload.message),
        ["context window nearly full"],
      );
      const sessionStates = runtimeEvents
        .filter((event) => event.type === "session.state.changed")
        .map((event) =>
          event.type === "session.state.changed"
            ? `${event.payload.state}:${event.payload.reason ?? ""}`
            : "",
        )
        .filter(
          (entry) => entry.startsWith("running:session_state") || entry.includes("session_state"),
        );
      assert.deepEqual(sessionStates, [
        "running:session_state:running",
        "waiting:session_state:requires_action",
        "ready:session_state:idle",
      ]);
      // The fixture's 502 is one of the statuses the CLI retries on its own, so
      // the heartbeat carries the provider-retry reason rather than the generic
      // one. That is what lets the UI say "retrying shortly" instead of sitting
      // silent through a 502 storm and then surfacing an error message.
      const heartbeat = runtimeEvents.find(
        (event) =>
          event.type === "session.state.changed" &&
          typeof event.payload.reason === "string" &&
          event.payload.reason.startsWith("provider_overloaded:retrying"),
      );
      assert.equal(heartbeat?.type, "session.state.changed");
      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "does not downgrade a failed usage-limit session back to ready on trailing session_state_changed:idle",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const runtimeEvents: Array<ProviderRuntimeEvent> = [];
        const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => runtimeEvents.push(event)),
        ).pipe(Effect.forkChild);

        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "Continue",
        });

        harness.query.emit({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: ["You've hit your weekly limit · resets Dec 5 at 1am · out of usage credits"],
          session_id: "session",
          uuid: "usage-limit-result",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "session_state_changed",
          state: "idle",
          session_id: "session",
          uuid: "trailing-idle",
        } as unknown as SDKMessage);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        const trailingIdle = runtimeEvents.find(
          (event) =>
            event.type === "session.state.changed" && event.payload.reason === "session_state:idle",
        );
        assert.isUndefined(trailingIdle);
        const sessions = yield* adapter.listSessions();
        assert.equal(sessions[0]?.status, "error");
        assert.include(sessions[0]?.lastError ?? "", "weekly limit");
        runtimeEventsFiber.interruptUnsafe();
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("surfaces Claude's native HTTP 529 retry as provider-overload running state", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => runtimeEvents.push(event)),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      harness.query.emit({
        type: "system",
        subtype: "api_retry",
        attempt: 2,
        max_retries: 7,
        retry_delay_ms: 1_750,
        error_status: 529,
        error: { type: "api_error" },
        session_id: "session",
        uuid: "retry-overload",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const overloadState = runtimeEvents.find(
        (event) =>
          event.type === "session.state.changed" &&
          event.payload.reason?.startsWith("provider_overloaded:retrying"),
      );
      assert.equal(overloadState?.type, "session.state.changed");
      if (overloadState?.type === "session.state.changed") {
        assert.equal(overloadState.payload.state, "running");
        assert.equal(
          overloadState.payload.reason,
          "provider_overloaded:retrying;attempt=2;max=7;delay_ms=1750",
        );
        assert.deepEqual(overloadState.payload.detail, {
          type: "system",
          subtype: "api_retry",
          attempt: 2,
          max_retries: 7,
          retry_delay_ms: 1_750,
          error_status: 529,
          error: { type: "api_error" },
          session_id: "session",
          uuid: "retry-overload",
        });
      }
      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const scenario of ["timeout", "authentication", "model-prose", "recovered"] as const) {
    it.effect(`handles Claude synthetic API results: ${scenario}`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        const finished = yield* Deferred.make<ProviderRuntimeEvent>();
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => events.push(event)).pipe(
            Effect.andThen(
              event.type === "turn.completed" ? Deferred.succeed(finished, event) : Effect.void,
            ),
          ),
        ).pipe(Effect.forkChild);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "continue", attachments: [] });
        const isFailure = scenario === "timeout" || scenario === "authentication";
        harness.query.emit({
          type: "assistant",
          ...(scenario === "model-prose"
            ? {}
            : {
                error: scenario === "authentication" ? "authentication_failed" : "server_error",
              }),
          message: { content: [{ type: "text", text: "Request timed out" }] },
          parent_tool_use_id: null,
          session_id: "session",
          uuid: "timeout-message",
        } as unknown as SDKMessage);
        if (scenario === "recovered")
          harness.query.emit({
            type: "assistant",
            message: { content: [{ type: "text", text: "Recovered reply" }] },
            parent_tool_use_id: null,
            session_id: "session",
            uuid: "recovered-message",
          } as unknown as SDKMessage);
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: isFailure,
          result: isFailure ? "Request timed out" : "done",
          session_id: "session",
          uuid: "terminal-result",
        } as unknown as SDKMessage);
        const terminal = yield* Deferred.await(finished);
        assert.equal(terminal.type, "turn.completed");
        if (terminal.type === "turn.completed") {
          assert.equal(terminal.payload.state, isFailure ? "failed" : "completed");
          assert.equal(
            terminal.payload.failureKind,
            scenario === "timeout" ? "retryable-upstream" : undefined,
          );
        }
        const textDeltas = events.filter((event) => event.type === "content.delta");
        assert.equal(
          textDeltas.some((event) => event.payload.delta.includes("Request timed out")),
          scenario === "model-prose",
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });
  }

  it.effect("classifies exhausted structured upstream retries for durable recovery", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => runtimeEvents.push(event)),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "retry this turn",
        attachments: [],
      });

      harness.query.emit({
        type: "system",
        subtype: "api_retry",
        attempt: 10,
        max_retries: 10,
        retry_delay_ms: 15_000,
        error_status: 502,
        error: { type: "api_error" },
        session_id: "session",
        uuid: "retry-exhausted",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["pxpipe upstream unreachable"],
        session_id: "session",
        uuid: "retry-exhausted-result",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const runtimeError = runtimeEvents.find((event) => event.type === "runtime.error");
      assert.equal(runtimeError?.type, "runtime.error");
      if (runtimeError?.type === "runtime.error") {
        assert.equal(runtimeError.payload.failureKind, "retryable-upstream");
      }
      const completed = runtimeEvents.find(
        (event) => event.type === "turn.completed" && event.payload.state === "failed",
      );
      assert.equal(completed?.type, "turn.completed");
      if (completed?.type === "turn.completed") {
        assert.equal(completed.payload.failureKind, "retryable-upstream");
      }
      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps Claude subagent token usage out of the thread context meter", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.takeUntil(
        adapter.streamEvents,
        (event) => event.type === "task.completed",
      ).pipe(Stream.runCollect, Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: "task-usage-1",
        description: "Thinking through the patch",
        usage: {
          total_tokens: 4_051_107,
          tool_uses: 1623,
          duration_ms: 1_391_337,
        },
        session_id: "sdk-session-task-usage",
        uuid: "task-usage-progress-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_notification",
        task_id: "task-usage-1",
        status: "completed",
        output_file: "/tmp/task-usage-1.output",
        summary: "Patch reviewed.",
        usage: {
          total_tokens: 4_052_000,
          tool_uses: 1624,
          duration_ms: 1_391_500,
        },
        session_id: "sdk-session-task-usage",
        uuid: "task-usage-notification-1",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.isFalse(runtimeEvents.some((event) => event.type === "thread.token-usage.updated"));
      const progressEvent = runtimeEvents.find((event) => event.type === "task.progress");
      assert.equal(progressEvent?.type, "task.progress");
      if (progressEvent?.type === "task.progress") {
        assert.deepEqual(progressEvent.payload.usage, {
          total_tokens: 4_051_107,
          tool_uses: 1623,
          duration_ms: 1_391_337,
        });
      }
      const completedEvent = runtimeEvents.at(-1);
      assert.equal(completedEvent?.type, "task.completed");
      if (completedEvent?.type === "task.completed") {
        assert.deepEqual(completedEvent.payload.usage, {
          total_tokens: 4_052_000,
          tool_uses: 1624,
          duration_ms: 1_391_500,
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("emits Claude context window on result completion usage snapshots", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1234,
        duration_api_ms: 1200,
        num_turns: 1,
        result: "done",
        stop_reason: "end_turn",
        session_id: "sdk-session-result-usage",
        usage: {
          input_tokens: 4,
          cache_creation_input_tokens: 2715,
          cache_read_input_tokens: 21144,
          output_tokens: 679,
        },
        modelUsage: {
          "claude-opus-4-6": {
            contextWindow: 200000,
            maxOutputTokens: 64000,
          },
        },
      } as unknown as SDKMessage);
      harness.query.finish();

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const usageEvent = runtimeEvents.find((event) => event.type === "thread.token-usage.updated");
      assert.equal(usageEvent?.type, "thread.token-usage.updated");
      if (usageEvent?.type === "thread.token-usage.updated") {
        assert.deepEqual(usageEvent.payload, {
          usage: {
            usedTokens: 24542,
            lastUsedTokens: 24542,
            inputTokens: 23863,
            outputTokens: 679,
            maxTokens: 200000,
          },
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("clamps oversized Claude usage to the reported context window", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1234,
        duration_api_ms: 1200,
        num_turns: 1,
        result: "done",
        stop_reason: "end_turn",
        session_id: "sdk-session-result-usage-clamped",
        usage: {
          total_tokens: 535000,
        },
        modelUsage: {
          "claude-opus-4-6": {
            contextWindow: 200000,
            maxOutputTokens: 64000,
          },
        },
      } as unknown as SDKMessage);
      harness.query.finish();

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const usageEvent = runtimeEvents.find((event) => event.type === "thread.token-usage.updated");
      assert.equal(usageEvent?.type, "thread.token-usage.updated");
      if (usageEvent?.type === "thread.token-usage.updated") {
        assert.deepEqual(usageEvent.payload, {
          usage: {
            usedTokens: 200000,
            lastUsedTokens: 200000,
            totalProcessedTokens: 535000,
            maxTokens: 200000,
          },
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ends a turn that ran a subagent on the main thread's own context reading", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.takeUntil(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runCollect, Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "message_delta",
          delta: { stop_reason: null, stop_sequence: null },
          usage: { input_tokens: 40_000, output_tokens: 2_000 },
        },
        session_id: "sdk-session-subagent-turn",
        uuid: "main-delta",
      } as unknown as SDKMessage);
      // The subagent's own API calls and its running total are not this
      // thread's context.
      harness.query.emit({
        type: "stream_event",
        parent_tool_use_id: "toolu_subagent",
        event: {
          type: "message_delta",
          delta: { stop_reason: null, stop_sequence: null },
          usage: { input_tokens: 150_000, output_tokens: 9_000 },
        },
        session_id: "sdk-session-subagent-turn",
        uuid: "subagent-delta",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: "task-subagent-turn",
        tool_use_id: "toolu_subagent",
        description: "Reviewing the migration",
        usage: { total_tokens: 190_000, tool_uses: 12, duration_ms: 30_000 },
        session_id: "sdk-session-subagent-turn",
        uuid: "subagent-progress",
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1234,
        duration_api_ms: 1200,
        num_turns: 1,
        result: "done",
        stop_reason: "end_turn",
        session_id: "sdk-session-subagent-turn",
        usage: {
          total_tokens: 535_000,
        },
        modelUsage: {
          "claude-opus-4-6": {
            contextWindow: 200_000,
            maxOutputTokens: 64_000,
          },
        },
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const usageEvents = runtimeEvents.filter(
        (event) => event.type === "thread.token-usage.updated",
      );
      assert.isTrue(
        usageEvents.every(
          (event) =>
            event.type === "thread.token-usage.updated" &&
            event.payload.usage.usedTokens === 42_000,
        ),
      );
      const finalUsageEvent = usageEvents.at(-1);
      assert.equal(finalUsageEvent?.type, "thread.token-usage.updated");
      if (finalUsageEvent?.type === "thread.token-usage.updated") {
        assert.deepEqual(finalUsageEvent.payload, {
          usage: {
            usedTokens: 42_000,
            lastUsedTokens: 42_000,
            inputTokens: 40_000,
            outputTokens: 2_000,
            totalProcessedTokens: 535_000,
            maxTokens: 200_000,
          },
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "emits completion only after turn result when assistant frames arrive before deltas",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello",
          attachments: [],
        });

        harness.query.emit({
          type: "assistant",
          session_id: "sdk-session-early-assistant",
          uuid: "assistant-early",
          parent_tool_use_id: null,
          message: {
            id: "assistant-message-early",
            content: [
              { type: "tool_use", id: "tool-early", name: "Read", input: { path: "a.ts" } },
            ],
          },
        } as unknown as SDKMessage);

        harness.query.emit({
          type: "stream_event",
          session_id: "sdk-session-early-assistant",
          uuid: "stream-early",
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "text_delta",
              text: "Late text",
            },
          },
        } as unknown as SDKMessage);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-early-assistant",
          uuid: "result-early",
        } as unknown as SDKMessage);

        const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
        assert.deepEqual(
          runtimeEvents.map((event) => event.type),
          [
            "session.started",
            "session.configured",
            "session.state.changed",
            "turn.started",
            "thread.started",
            "content.delta",
            "item.completed",
            "turn.completed",
          ],
        );

        const deltaIndex = runtimeEvents.findIndex((event) => event.type === "content.delta");
        const completedIndex = runtimeEvents.findIndex((event) => event.type === "item.completed");
        assert.equal(deltaIndex >= 0 && completedIndex >= 0 && deltaIndex < completedIndex, true);

        const deltaEvent = runtimeEvents[deltaIndex];
        assert.equal(deltaEvent?.type, "content.delta");
        if (deltaEvent?.type === "content.delta") {
          assert.equal(deltaEvent.payload.delta, "Late text");
          assert.equal(String(deltaEvent.turnId), String(turn.turnId));
        }
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("creates a fresh assistant message when Claude reuses a text block index", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 9).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-start-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-delta-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "First",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-stop-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-start-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-delta-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "Second",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-stop-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-reused-text-index",
        uuid: "result-reused-text-index",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "content.delta",
          "item.completed",
        ],
      );

      const assistantDeltas = runtimeEvents.filter(
        (event) => event.type === "content.delta" && event.payload.streamKind === "assistant_text",
      );
      assert.equal(assistantDeltas.length, 2);
      if (assistantDeltas.length !== 2) {
        return;
      }
      const [firstAssistantDelta, secondAssistantDelta] = assistantDeltas;
      assert.equal(firstAssistantDelta?.type, "content.delta");
      assert.equal(secondAssistantDelta?.type, "content.delta");
      if (
        firstAssistantDelta?.type !== "content.delta" ||
        secondAssistantDelta?.type !== "content.delta"
      ) {
        return;
      }
      assert.equal(firstAssistantDelta.payload.delta, "First");
      assert.equal(secondAssistantDelta.payload.delta, "Second");
      assert.notEqual(firstAssistantDelta.itemId, secondAssistantDelta.itemId);

      const assistantCompletions = runtimeEvents.filter(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "assistant_message",
      );
      assert.equal(assistantCompletions.length, 2);
      assert.equal(String(assistantCompletions[0]?.itemId), String(firstAssistantDelta.itemId));
      assert.equal(String(assistantCompletions[1]?.itemId), String(secondAssistantDelta.itemId));
      assert.notEqual(
        String(assistantCompletions[0]?.itemId),
        String(assistantCompletions[1]?.itemId),
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("falls back to assistant payload text when stream deltas are absent", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-fallback-text",
        uuid: "assistant-fallback",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-fallback",
          content: [{ type: "text", text: "Fallback hello" }],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-fallback-text",
        uuid: "result-fallback",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "turn.completed",
        ],
      );

      const deltaEvent = runtimeEvents.find((event) => event.type === "content.delta");
      assert.equal(deltaEvent?.type, "content.delta");
      if (deltaEvent?.type === "content.delta") {
        assert.equal(deltaEvent.payload.delta, "Fallback hello");
        assert.equal(String(deltaEvent.turnId), String(turn.turnId));
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("segments Claude assistant text blocks around tool calls", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 13).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-1-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-1-delta",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "First message.",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-1-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-tool-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-interleaved-1",
            name: "Grep",
            input: {
              pattern: "assistant",
              path: "src",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-tool-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "user",
        session_id: "sdk-session-interleaved",
        uuid: "user-tool-result-interleaved",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-interleaved-1",
              content: "src/example.ts:1:assistant",
            },
          ],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-2-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 2,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-2-delta",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 2,
          delta: {
            type: "text_delta",
            text: "Second message.",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-2-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 2,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-interleaved",
        uuid: "result-interleaved",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "item.started",
          "item.updated",
          "item.completed",
          "content.delta",
          "item.completed",
          "turn.completed",
        ],
      );

      const assistantTextDeltas = runtimeEvents.filter(
        (event) => event.type === "content.delta" && event.payload.streamKind === "assistant_text",
      );
      assert.equal(assistantTextDeltas.length, 2);
      if (assistantTextDeltas.length !== 2) {
        return;
      }
      const [firstAssistantDelta, secondAssistantDelta] = assistantTextDeltas;
      if (!firstAssistantDelta || !secondAssistantDelta) {
        return;
      }
      assert.notEqual(String(firstAssistantDelta.itemId), String(secondAssistantDelta.itemId));

      const firstAssistantCompletedIndex = runtimeEvents.findIndex(
        (event) =>
          event.type === "item.completed" &&
          event.payload.itemType === "assistant_message" &&
          String(event.itemId) === String(firstAssistantDelta.itemId),
      );
      const toolStartedIndex = runtimeEvents.findIndex((event) => event.type === "item.started");
      const secondAssistantDeltaIndex = runtimeEvents.findIndex(
        (event) =>
          event.type === "content.delta" &&
          event.payload.streamKind === "assistant_text" &&
          String(event.itemId) === String(secondAssistantDelta.itemId),
      );

      assert.equal(
        firstAssistantCompletedIndex >= 0 &&
          toolStartedIndex >= 0 &&
          secondAssistantDeltaIndex >= 0 &&
          firstAssistantCompletedIndex < toolStartedIndex &&
          toolStartedIndex < secondAssistantDeltaIndex,
        true,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not fabricate provider thread ids before first SDK session_id", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 5).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      assert.equal(session.threadId, THREAD_ID);

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });
      assert.equal(turn.threadId, THREAD_ID);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-thread-real",
        uuid: "stream-thread-real",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: "msg-thread-real",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-thread-real",
        uuid: "result-thread-real",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
        ],
      );

      const sessionStarted = runtimeEvents[0];
      assert.equal(sessionStarted?.type, "session.started");
      if (sessionStarted?.type === "session.started") {
        assert.equal(sessionStarted.threadId, THREAD_ID);
      }

      const threadStarted = runtimeEvents[4];
      assert.equal(threadStarted?.type, "thread.started");
      if (threadStarted?.type === "thread.started") {
        assert.equal(threadStarted.threadId, THREAD_ID);
        assert.deepEqual(threadStarted.payload, {
          providerThreadId: "sdk-thread-real",
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("bridges approval request/response lifecycle through canUseTool", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "approve this",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-approval-1",
        uuid: "stream-approval-thread",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: "msg-approval-thread",
          },
        },
      } as unknown as SDKMessage);

      const threadStarted = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(threadStarted._tag, "Some");
      if (threadStarted._tag !== "Some" || threadStarted.value.type !== "thread.started") {
        return;
      }

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const permissionPromise = canUseTool(
        "Bash",
        { command: "pwd" },
        {
          signal: new AbortController().signal,
          suggestions: [
            {
              type: "setMode",
              mode: "default",
              destination: "session",
            },
          ],
          toolUseID: "tool-use-1",
        },
      );

      const requested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requested._tag, "Some");
      if (requested._tag !== "Some") {
        return;
      }
      assert.equal(requested.value.type, "request.opened");
      if (requested.value.type !== "request.opened") {
        return;
      }
      assert.deepEqual(requested.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-use-1"),
      });
      const runtimeRequestId = requested.value.requestId;
      assert.equal(typeof runtimeRequestId, "string");
      if (runtimeRequestId === undefined) {
        return;
      }

      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.make(runtimeRequestId),
        "accept",
      );

      const resolved = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(resolved._tag, "Some");
      if (resolved._tag !== "Some") {
        return;
      }
      assert.equal(resolved.value.type, "request.resolved");
      if (resolved.value.type !== "request.resolved") {
        return;
      }
      assert.equal(resolved.value.requestId, requested.value.requestId);
      assert.equal(resolved.value.payload.decision, "accept");
      assert.deepEqual(resolved.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-use-1"),
      });

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "allow");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("acceptForSession returns session-scoped permission updates", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "approve this for the session",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const respondToNextRequest = Effect.gen(function* () {
        const requested = yield* Stream.runHead(adapter.streamEvents);
        assert.equal(requested._tag, "Some");
        if (requested._tag !== "Some" || requested.value.type !== "request.opened") {
          return;
        }
        const runtimeRequestId = requested.value.requestId;
        assert.equal(typeof runtimeRequestId, "string");
        if (runtimeRequestId === undefined) {
          return;
        }
        yield* adapter.respondToRequest(
          session.threadId,
          ApprovalRequestId.make(runtimeRequestId),
          "acceptForSession",
        );
        yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
      });

      // MCP tools frequently arrive with no usable suggestion (Claude Code
      // sends an empty array); the decision must still stick for the session.
      const mcpPermissionPromise = canUseTool(
        "mcp__linear__create_issue",
        { title: "hello" },
        {
          signal: new AbortController().signal,
          suggestions: [],
          toolUseID: "tool-use-mcp-1",
        },
      );
      yield* respondToNextRequest;
      const mcpPermission = (yield* Effect.promise(() => mcpPermissionPromise)) as PermissionResult;
      assert.equal(mcpPermission.behavior, "allow");
      if (mcpPermission.behavior !== "allow") {
        return;
      }
      assert.deepEqual(mcpPermission.updatedPermissions, [
        {
          type: "addRules",
          rules: [{ toolName: "mcp__linear__create_issue" }],
          behavior: "allow",
          destination: "session",
        },
      ]);

      // Received suggestions are reused but rescoped to the session —
      // echoing "localSettings" would persist a session-only choice to disk.
      const bashPermissionPromise = canUseTool(
        "Bash",
        { command: "git status" },
        {
          signal: new AbortController().signal,
          suggestions: [
            {
              type: "addRules",
              rules: [{ toolName: "Bash", ruleContent: "git status" }],
              behavior: "allow",
              destination: "localSettings",
            },
          ],
          toolUseID: "tool-use-bash-1",
        },
      );
      yield* respondToNextRequest;
      const bashPermission = (yield* Effect.promise(
        () => bashPermissionPromise,
      )) as PermissionResult;
      assert.equal(bashPermission.behavior, "allow");
      if (bashPermission.behavior !== "allow") {
        return;
      }
      assert.deepEqual(bashPermission.updatedPermissions, [
        {
          type: "addRules",
          rules: [{ toolName: "Bash", ruleContent: "git status" }],
          behavior: "allow",
          destination: "session",
        },
      ]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("classifies Agent tools and read-only Claude tools correctly for approvals", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const agentPermissionPromise = canUseTool(
        "Agent",
        {},
        {
          signal: new AbortController().signal,
          toolUseID: "tool-agent-1",
        },
      );

      const agentRequested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(agentRequested._tag, "Some");
      if (agentRequested._tag !== "Some" || agentRequested.value.type !== "request.opened") {
        return;
      }
      assert.equal(agentRequested.value.payload.requestType, "dynamic_tool_call");

      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.make(String(agentRequested.value.requestId)),
        "accept",
      );
      yield* Stream.runHead(adapter.streamEvents);
      yield* Effect.promise(() => agentPermissionPromise);

      const grepPermissionPromise = canUseTool(
        "Grep",
        { pattern: "foo", path: "src" },
        {
          signal: new AbortController().signal,
          toolUseID: "tool-grep-approval-1",
        },
      );

      const grepRequested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(grepRequested._tag, "Some");
      if (grepRequested._tag !== "Some" || grepRequested.value.type !== "request.opened") {
        return;
      }
      assert.equal(grepRequested.value.payload.requestType, "file_read_approval");

      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.make(String(grepRequested.value.requestId)),
        "accept",
      );
      yield* Stream.runHead(adapter.streamEvents);
      yield* Effect.promise(() => grepPermissionPromise);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("passes Claude resume ids without pinning a stale assistant checkpoint", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        resumeCursor: {
          threadId: "resume-thread-1",
          resume: "550e8400-e29b-41d4-a716-446655440000",
          resumeSessionAt: "assistant-99",
          turnCount: 3,
        },
        runtimeMode: "full-access",
      });

      assert.equal(session.threadId, RESUME_THREAD_ID);
      assert.deepEqual(session.resumeCursor, {
        threadId: RESUME_THREAD_ID,
        resume: "550e8400-e29b-41d4-a716-446655440000",
        resumeSessionAt: "assistant-99",
        turnCount: 3,
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.resume, "550e8400-e29b-41d4-a716-446655440000");
      assert.equal(createInput?.options.sessionId, undefined);
      assert.equal(createInput?.options.resumeSessionAt, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("requests a native Claude fork for fork-marked resume state", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const durableSessionId = "550e8400-e29b-41d4-a716-446655440000";

      yield* adapter.startSession({
        threadId: ThreadId.make("thread-claude-fork"),
        provider: ProviderDriverKind.make("claudeAgent"),
        resumeCursor: {
          threadId: "thread-source",
          resume: durableSessionId,
          forkSession: true,
        },
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.resume, durableSessionId);
      assert.equal(createInput?.options.forkSession, true);
      assert.equal(createInput?.options.sessionId, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("materializes a Claude fork immediately without starting an agent loop", () => {
    const sourceSessionId = "550e8400-e29b-41d4-a716-446655440000";
    const forkedSessionId = "7368d0c7-40a3-4d8a-bcc1-ac80c49f2719";
    const forkCalls: Array<readonly [string, { readonly dir?: string } | undefined]> = [];
    const forkSession: NonNullable<ClaudeAdapterLiveOptions["forkSession"]> = async (
      sessionId,
      options,
    ) => {
      forkCalls.push([sessionId, options]);
      return { sessionId: forkedSessionId };
    };
    const harness = makeHarness({ forkSession });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const targetThreadId = ThreadId.make("thread-claude-materialized-fork");
      const session = yield* adapter.forkSession!({
        sourceThreadId: ThreadId.make("thread-claude-source"),
        targetThreadId,
        sourceResumeCursor: {
          threadId: "thread-claude-source",
          resume: sourceSessionId,
          turnCount: 4,
        },
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        runtimeMode: "full-access",
        cwd: "/tmp/claude-fork-project",
      });

      assert.deepEqual(forkCalls, [[sourceSessionId, { dir: "/tmp/claude-fork-project" }]]);
      assert.equal(harness.getLastCreateQueryInput(), undefined);
      assert.equal(session.threadId, targetThreadId);
      assert.equal(session.status, "closed");
      assert.deepEqual(session.resumeCursor, {
        threadId: targetThreadId,
        resume: forkedSessionId,
        turnCount: 4,
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("finds a conversation filed under the chat's earlier directory", () => {
    const sourceSessionId = "550e8400-e29b-41d4-a716-446655440000";
    const forkedSessionId = "7368d0c7-40a3-4d8a-bcc1-ac80c49f2719";
    const forkCalls: Array<{ readonly dir?: string } | undefined> = [];
    const forkSession: NonNullable<ClaudeAdapterLiveOptions["forkSession"]> = async (
      _sessionId,
      options,
    ) => {
      forkCalls.push(options);
      if (options?.dir !== undefined) {
        throw new Error(`Session ${sourceSessionId} not found in project directory`);
      }
      return { sessionId: forkedSessionId };
    };
    const harness = makeHarness({ forkSession });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.forkSession!({
        sourceThreadId: ThreadId.make("thread-claude-source"),
        targetThreadId: ThreadId.make("thread-claude-moved-fork"),
        sourceResumeCursor: { threadId: "thread-claude-source", resume: sourceSessionId },
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        runtimeMode: "full-access",
        cwd: "/tmp/claude-agent-renamed",
      });
      assert.deepEqual(forkCalls, [{ dir: "/tmp/claude-agent-renamed" }, undefined]);
      assert.equal((session.resumeCursor as { resume?: string }).resume, forkedSessionId);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("preserves durable resume ids across Claude resume hooks", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const durableSessionId = "550e8400-e29b-41d4-a716-446655440000";
      const transientHookSessionId = "7368d0c7-40a3-4d8a-bcc1-ac80c49f2719";

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: durableSessionId,
          resumeSessionAt: "assistant-99",
          turnCount: 3,
        },
        runtimeMode: "full-access",
      });

      harness.query.emit({
        type: "system",
        subtype: "hook_started",
        hook_id: "resume-hook-1",
        hook_name: "SessionStart:resume",
        hook_event: "SessionStart",
        session_id: transientHookSessionId,
        uuid: "resume-hook-started",
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "system",
        subtype: "hook_response",
        hook_id: "resume-hook-1",
        hook_name: "SessionStart:resume",
        hook_event: "SessionStart",
        output: "",
        stdout: "",
        stderr: "",
        outcome: "success",
        session_id: transientHookSessionId,
        uuid: "resume-hook-response",
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "system",
        subtype: "init",
        apiKeySource: "none",
        claude_code_version: "test",
        cwd: "/tmp/claude-adapter-test",
        tools: [],
        mcp_servers: [],
        model: "claude-sonnet-4-5",
        permissionMode: "bypassPermissions",
        slash_commands: [],
        output_style: "default",
        skills: [],
        plugins: [],
        session_id: durableSessionId,
        uuid: "resume-init",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const threadStartedEvents = runtimeEvents.filter((event) => event.type === "thread.started");
      assert.equal(threadStartedEvents.length, 1);
      const threadStarted = threadStartedEvents[0];
      assert.equal(threadStarted?.type, "thread.started");
      if (threadStarted?.type === "thread.started") {
        assert.deepEqual(threadStarted.payload, {
          providerThreadId: durableSessionId,
        });
      }

      const activeSessions = yield* adapter.listSessions();
      const resumeCursor = activeSessions[0]?.resumeCursor as
        | {
            readonly resume?: string;
          }
        | undefined;
      assert.equal(resumeCursor?.resume, durableSessionId);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("uses an app-generated Claude session id for fresh sessions", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      const sessionResumeCursor = session.resumeCursor as {
        threadId?: string;
        resume?: string;
        turnCount?: number;
      };
      assert.equal(sessionResumeCursor.threadId, THREAD_ID);
      assert.equal(typeof sessionResumeCursor.resume, "string");
      assert.equal(sessionResumeCursor.turnCount, 0);
      assert.match(
        sessionResumeCursor.resume ?? "",
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
      assert.equal(createInput?.options.resume, undefined);
      assert.equal(createInput?.options.sessionId, sessionResumeCursor.resume);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "supports rollbackThread by trimming in-memory turns and preserving earlier turns",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        const firstTurn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "first",
          attachments: [],
        });

        const firstCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-rollback",
          uuid: "result-first",
        } as unknown as SDKMessage);

        const firstCompleted = yield* Fiber.join(firstCompletedFiber);
        assert.equal(firstCompleted._tag, "Some");
        if (firstCompleted._tag === "Some" && firstCompleted.value.type === "turn.completed") {
          assert.equal(String(firstCompleted.value.turnId), String(firstTurn.turnId));
        }

        const secondTurn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "second",
          attachments: [],
        });

        const secondCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-rollback",
          uuid: "result-second",
        } as unknown as SDKMessage);

        const secondCompleted = yield* Fiber.join(secondCompletedFiber);
        assert.equal(secondCompleted._tag, "Some");
        if (secondCompleted._tag === "Some" && secondCompleted.value.type === "turn.completed") {
          assert.equal(String(secondCompleted.value.turnId), String(secondTurn.turnId));
        }

        const threadBeforeRollback = yield* adapter.readThread(session.threadId);
        assert.equal(threadBeforeRollback.turns.length, 2);

        const rolledBack = yield* adapter.rollbackThread(session.threadId, 1);
        assert.equal(rolledBack.turns.length, 1);
        assert.equal(rolledBack.turns[0]?.id, firstTurn.turnId);

        const threadAfterRollback = yield* adapter.readThread(session.threadId);
        assert.equal(threadAfterRollback.turns.length, 1);
        assert.equal(threadAfterRollback.turns[0]?.id, firstTurn.turnId);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("updates model on sendTurn when model override is provided", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["claude-opus-4-6[1m]"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("applies the displayed auto-compaction threshold before the next turn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "contextWindow", value: "1m" }],
        ),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "contextWindow", value: "1m" }],
        ),
        autoCompactionThresholdPercentage: 75,
        attachments: [],
      });

      assert.deepEqual(harness.query.applyFlagSettingsCalls, [
        {
          autoCompactEnabled: true,
          autoCompactWindow: 600_000,
        },
      ]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("updates model on sendTurn for the adapter's bound custom instance id", () => {
    const customInstanceId = ProviderInstanceId.make("claude_openrouter");
    const harness = makeHarness({ instanceId: customInstanceId });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        modelSelection: {
          instanceId: customInstanceId,
          model: "openai/gpt-5.5",
        },
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["openai/gpt-5.5"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "does not re-set the Claude model when the session already uses the same effective API model",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const modelSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        };

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          modelSelection,
          runtimeMode: "full-access",
        });

        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello",
          modelSelection,
          attachments: [],
        });
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello again",
          modelSelection,
          attachments: [],
        });

        assert.deepEqual(harness.query.setModelCalls, []);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("re-sets the Claude model when the effective API model changes", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "contextWindow", value: "1m" }],
        ),
        attachments: [],
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello again",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "contextWindow", value: "200k" }],
        ),
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["claude-opus-4-6[1m]", "claude-opus-4-6"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("sets plan permission mode on sendTurn when interactionMode is plan", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "plan this for me",
        interactionMode: "plan",
        attachments: [],
      });

      assert.deepEqual(harness.query.setPermissionModeCalls, ["plan"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect.each<{ runtimeMode: RuntimeMode; expectedBase: PermissionMode }>([
    { runtimeMode: "full-access", expectedBase: "bypassPermissions" },
    { runtimeMode: "approval-required", expectedBase: "default" },
    { runtimeMode: "auto-accept-edits", expectedBase: "acceptEdits" },
  ])(
    "restores $expectedBase permission mode after plan turn ($runtimeMode)",
    ({ runtimeMode, expectedBase }) => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode,
        });

        // First turn in plan mode
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "plan this",
          interactionMode: "plan",
          attachments: [],
        });

        // Complete the turn so we can send another
        const turnCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: `sdk-session-${runtimeMode}`,
          uuid: `result-${runtimeMode}`,
        } as unknown as SDKMessage);

        yield* Fiber.join(turnCompletedFiber);

        // Second turn back to default
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "now do it",
          interactionMode: "default",
          attachments: [],
        });

        assert.deepEqual(harness.query.setPermissionModeCalls, ["plan", expectedBase]);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("does not call setPermissionMode when interactionMode is absent", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      assert.deepEqual(harness.query.setPermissionModeCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("captures ExitPlanMode as a proposed plan and denies auto-exit", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "plan this",
        interactionMode: "plan",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const permissionPromise = canUseTool(
        "ExitPlanMode",
        {
          plan: "# Ship it\n\n- one\n- two",
          allowedPrompts: [{ tool: "Bash", prompt: "run tests" }],
        },
        {
          signal: new AbortController().signal,
          toolUseID: "tool-exit-1",
        },
      );

      const proposedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(proposedEvent._tag, "Some");
      if (proposedEvent._tag !== "Some") {
        return;
      }
      assert.equal(proposedEvent.value.type, "turn.proposed.completed");
      if (proposedEvent.value.type !== "turn.proposed.completed") {
        return;
      }
      assert.equal(proposedEvent.value.payload.planMarkdown, "# Ship it\n\n- one\n- two");
      assert.deepEqual(proposedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-exit-1"),
      });

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "deny");
      const deniedResult = permissionResult as PermissionResult & {
        message?: string;
      };
      assert.equal(deniedResult.message?.includes("captured your proposed plan"), true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("extracts proposed plans from assistant ExitPlanMode snapshots", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "plan this",
        interactionMode: "plan",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      const proposedEventFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.proposed.completed",
      ).pipe(Stream.runHead, Effect.forkChild);

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-exit-plan",
        uuid: "assistant-exit-plan",
        parent_tool_use_id: null,
        message: {
          model: "claude-opus-4-6",
          id: "msg-exit-plan",
          type: "message",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tool-exit-2",
              name: "ExitPlanMode",
              input: {
                plan: "# Final plan\n\n- capture it",
              },
            },
          ],
          stop_reason: null,
          stop_sequence: null,
          usage: {},
        },
      } as unknown as SDKMessage);

      const proposedEvent = yield* Fiber.join(proposedEventFiber);
      assert.equal(proposedEvent._tag, "Some");
      if (proposedEvent._tag !== "Some") {
        return;
      }
      assert.equal(proposedEvent.value.type, "turn.proposed.completed");
      if (proposedEvent.value.type !== "turn.proposed.completed") {
        return;
      }
      assert.equal(proposedEvent.value.payload.planMarkdown, "# Final plan\n\n- capture it");
      assert.deepEqual(proposedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-exit-2"),
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("handles AskUserQuestion via user-input.requested/resolved lifecycle", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      // Start session in approval-required mode so canUseTool fires.
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      // Drain the session startup events (started, configured, state.changed).
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "question turn",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-user-input-1",
        uuid: "stream-user-input-thread",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: "msg-user-input-thread",
          },
        },
      } as unknown as SDKMessage);

      const threadStarted = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(threadStarted._tag, "Some");
      if (threadStarted._tag !== "Some" || threadStarted.value.type !== "thread.started") {
        return;
      }

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      // Simulate Claude calling AskUserQuestion with structured questions.
      const askInput = {
        questions: [
          {
            question: "Which framework?",
            header: "Framework",
            options: [
              { label: "React", description: "React.js" },
              { label: "Vue", description: "Vue.js" },
            ],
            multiSelect: false,
          },
        ],
      };

      const permissionPromise = canUseTool("AskUserQuestion", askInput, {
        signal: new AbortController().signal,
        toolUseID: "tool-ask-1",
      });

      // The adapter should emit a user-input.requested event.
      const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requestedEvent._tag, "Some");
      if (requestedEvent._tag !== "Some") {
        return;
      }
      assert.equal(requestedEvent.value.type, "user-input.requested");
      if (requestedEvent.value.type !== "user-input.requested") {
        return;
      }
      const requestId = requestedEvent.value.requestId;
      assert.equal(typeof requestId, "string");
      assert.equal(requestedEvent.value.payload.questions.length, 1);
      assert.equal(requestedEvent.value.payload.questions[0]?.question, "Which framework?");
      // Regression for #2388: `id` must equal the full question text so the
      // UI's draft-answer key matches what the SDK looks up downstream.
      assert.equal(requestedEvent.value.payload.questions[0]?.id, "Which framework?");
      assert.deepEqual(requestedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-ask-1"),
      });

      // Respond with the user's answers.
      yield* adapter.respondToUserInput(session.threadId, ApprovalRequestId.make(requestId!), {
        "Which framework?": "React",
      });

      // The adapter should emit a user-input.resolved event.
      const resolvedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(resolvedEvent._tag, "Some");
      if (resolvedEvent._tag !== "Some") {
        return;
      }
      assert.equal(resolvedEvent.value.type, "user-input.resolved");
      if (resolvedEvent.value.type !== "user-input.resolved") {
        return;
      }
      assert.deepEqual(resolvedEvent.value.payload.answers, {
        "Which framework?": "React",
      });
      assert.deepEqual(resolvedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-ask-1"),
      });

      // The canUseTool promise should resolve with the answers in SDK format.
      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "allow");
      const updatedInput = (permissionResult as { updatedInput: Record<string, unknown> })
        .updatedInput;
      assert.deepEqual(updatedInput.answers, { "Which framework?": "React" });
      // Original questions should be passed through.
      assert.deepEqual(updatedInput.questions, askInput.questions);

      // Compatibility check for #2388: the answers shape we hand to the SDK
      // must produce a non-empty rendered tool_result on BOTH SDK iteration
      // patterns we have seen, so we don't regress the issue and we don't
      // break users still on the older Claude CLI.
      const sdkAnswers = updatedInput.answers as Record<string, unknown>;
      const sdkQuestions = updatedInput.questions as ReadonlyArray<{
        readonly question: string;
      }>;

      // Claude CLI 2.1.119 — key-agnostic Object.entries iteration. Any key
      // works here, but it must at least round-trip into a non-empty string.
      const v119Rendered = Object.entries(sdkAnswers)
        .map(([key, value]) => `"${key}"="${String(value)}"`)
        .join(", ");
      assert.equal(v119Rendered, '"Which framework?"="React"');

      // Claude CLI 2.1.121 — lookup by full question text. This is the path
      // that regressed in #2388 when the answers were keyed by `header`.
      const v121Rendered = sdkQuestions
        .map(({ question }) => {
          const answer = sdkAnswers[question];
          return answer === undefined ? null : `"${question}"="${String(answer)}"`;
        })
        .filter((entry): entry is string => entry !== null)
        .join(", ");
      assert.notEqual(v121Rendered, "", "Expected non-empty SDK 2.1.121 tool_result (#2388)");
      assert.equal(v121Rendered, '"Which framework?"="React"');
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("routes AskUserQuestion through user-input flow even in full-access mode", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      // In full-access mode, regular tools are auto-approved.
      // AskUserQuestion should still go through the user-input flow.
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const askInput = {
        questions: [
          {
            question: "Deploy to which env?",
            header: "Env",
            options: [
              { label: "Staging", description: "Staging environment" },
              { label: "Production", description: "Production environment" },
            ],
            multiSelect: false,
          },
        ],
      };

      const permissionPromise = canUseTool("AskUserQuestion", askInput, {
        signal: new AbortController().signal,
        toolUseID: "tool-ask-2",
      });

      // Should still get user-input.requested even in full-access mode.
      const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requestedEvent._tag, "Some");
      if (requestedEvent._tag !== "Some" || requestedEvent.value.type !== "user-input.requested") {
        assert.fail("Expected user-input.requested event");
        return;
      }
      const requestId = requestedEvent.value.requestId;

      yield* adapter.respondToUserInput(session.threadId, ApprovalRequestId.make(requestId!), {
        "Deploy to which env?": "Staging",
      });

      // Drain the resolved event.
      yield* Stream.runHead(adapter.streamEvents);

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "allow");
      const updatedInput = (permissionResult as { updatedInput: Record<string, unknown> })
        .updatedInput;
      assert.deepEqual(updatedInput.answers, { "Deploy to which env?": "Staging" });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "routes action approval elicitation through user-input and preserves corrections",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

        const onElicitation = harness.getLastCreateQueryInput()?.options.onElicitation;
        assert.equal(typeof onElicitation, "function");
        if (!onElicitation) return;

        const message = [
          "Approve sending this email?",
          "",
          "To: customer@example.com",
          "Subject: Project update",
          "",
          "The release is ready.",
        ].join("\n");
        const elicitationPromise = onElicitation(
          {
            serverName: "t3-code",
            mode: "form",
            message,
            requestedSchema: {
              type: "object",
              properties: {
                [ACTION_APPROVAL_QUESTION_ID]: {
                  type: "string",
                  default: ACTION_APPROVAL_CHOICE,
                },
              },
              required: [ACTION_APPROVAL_QUESTION_ID],
            },
          },
          { signal: new AbortController().signal },
        );

        const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
        assert.equal(requestedEvent._tag, "Some");
        if (
          requestedEvent._tag !== "Some" ||
          requestedEvent.value.type !== "user-input.requested"
        ) {
          assert.fail("Expected user-input.requested event");
          return;
        }
        assert.equal(requestedEvent.value.payload.questions[0]?.id, ACTION_APPROVAL_QUESTION_ID);
        assert.equal(requestedEvent.value.payload.questions[0]?.question, message);
        assert.equal(
          requestedEvent.value.payload.questions[0]?.options[0]?.label,
          ACTION_APPROVAL_CHOICE,
        );
        const requestId = requestedEvent.value.requestId;
        if (!requestId) {
          assert.fail("Expected action approval request id");
          return;
        }

        yield* adapter.respondToUserInput(session.threadId, ApprovalRequestId.make(requestId), {
          [ACTION_APPROVAL_QUESTION_ID]: "Change the subject to Launch update.",
        });

        const resolvedEvent = yield* Stream.runHead(adapter.streamEvents);
        assert.equal(resolvedEvent._tag, "Some");
        if (resolvedEvent._tag === "Some" && resolvedEvent.value.type === "user-input.resolved") {
          assert.deepEqual(resolvedEvent.value.payload.answers, {
            [ACTION_APPROVAL_QUESTION_ID]: "Change the subject to Launch update.",
          });
        }

        assert.deepEqual(yield* Effect.promise(() => elicitationPromise), {
          action: "accept",
          content: {
            [ACTION_APPROVAL_QUESTION_ID]: "Change the subject to Launch update.",
          },
        });
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("tells Claude which answers Agent mode gave, in its question tool only", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
      const options = harness.getLastCreateQueryInput()?.options;
      const signal = new AbortController().signal;
      const label = "React (Recommended)";

      const answer = Effect.fnUntraced(function* (
        answers: Record<string, unknown>,
        automatic: boolean,
      ) {
        const requested = yield* Stream.runHead(adapter.streamEvents);
        if (requested._tag !== "Some" || requested.value.type !== "user-input.requested") {
          return assert.fail("Expected user-input.requested event");
        }
        yield* adapter.respondToUserInput(
          session.threadId,
          ApprovalRequestId.make(requested.value.requestId!),
          answers,
          { automatic },
        );
        const resolved = yield* Stream.runHead(adapter.streamEvents);
        if (resolved._tag !== "Some" || resolved.value.type !== "user-input.resolved") {
          return assert.fail("Expected user-input.resolved event");
        }
        // The transcript keeps what was chosen, whoever chose it.
        assert.deepEqual(resolved.value.payload.answers, answers);
      });

      const ask = Effect.fnUntraced(function* (automatic: boolean) {
        const result = options!.canUseTool!(
          "AskUserQuestion",
          {
            questions: [
              {
                question: "Which framework?",
                header: "Framework",
                options: [
                  { label, description: "React.js" },
                  { label: "Vue", description: "Vue.js" },
                ],
                multiSelect: false,
              },
            ],
          },
          { signal, toolUseID: `tool-ask-${automatic}` },
        );
        yield* answer({ "Which framework?": label }, automatic);
        const permission = yield* Effect.promise(() => result);
        if (permission?.behavior !== "allow") {
          return assert.fail("Expected the question tool to be allowed");
        }
        const given = permission.updatedInput?.answers as Record<string, unknown> | undefined;
        return given?.["Which framework?"];
      });
      assert.equal(yield* ask(false), label);
      const told = yield* ask(true);
      assert.equal(told, automaticAnswerText(label));
      assert.match(String(told), /This is not the person's decision/u);

      // An approval form is matched word for word, so its answer stays exact.
      const elicited = options!.onElicitation!(
        {
          serverName: "t3-code",
          mode: "form",
          message: "Approve sending this email?",
          requestedSchema: {
            type: "object",
            properties: {
              [ACTION_APPROVAL_QUESTION_ID]: { type: "string", default: ACTION_APPROVAL_CHOICE },
            },
            required: [ACTION_APPROVAL_QUESTION_ID],
          },
        },
        { signal },
      );
      yield* answer({ [ACTION_APPROVAL_QUESTION_ID]: ACTION_APPROVAL_CHOICE }, true);
      assert.deepEqual(yield* Effect.promise(() => elicited), {
        action: "accept",
        content: { [ACTION_APPROVAL_QUESTION_ID]: ACTION_APPROVAL_CHOICE },
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("denies AskUserQuestion when the waiting turn is aborted", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const controller = new AbortController();
      const permissionPromise = canUseTool(
        "AskUserQuestion",
        {
          questions: [
            {
              question: "Continue?",
              header: "Continue",
              options: [{ label: "Yes", description: "Proceed" }],
              multiSelect: false,
            },
          ],
        },
        {
          signal: controller.signal,
          toolUseID: "tool-ask-abort",
        },
      );

      const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requestedEvent._tag, "Some");
      if (requestedEvent._tag !== "Some" || requestedEvent.value.type !== "user-input.requested") {
        assert.fail("Expected user-input.requested event");
        return;
      }
      assert.equal(requestedEvent.value.threadId, session.threadId);

      controller.abort();

      const resolvedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(resolvedEvent._tag, "Some");
      if (resolvedEvent._tag !== "Some" || resolvedEvent.value.type !== "user-input.resolved") {
        assert.fail("Expected user-input.resolved event");
        return;
      }
      assert.deepEqual(resolvedEvent.value.payload.answers, {});

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.deepEqual(permissionResult, {
        behavior: "deny",
        message: "User cancelled tool execution.",
      } satisfies PermissionResult);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("stopping a session settles pending user-input waits", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      const canUseTool = harness.getLastCreateQueryInput()?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const permissionPromise = canUseTool(
        "AskUserQuestion",
        {
          questions: [
            {
              question: "Continue?",
              header: "Continue",
              options: [{ label: "Yes", description: "Proceed" }],
              multiSelect: false,
            },
          ],
        },
        { signal: new AbortController().signal, toolUseID: "tool-ask-stop" },
      );

      const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
      if (requestedEvent._tag !== "Some" || requestedEvent.value.type !== "user-input.requested") {
        assert.fail("Expected user-input.requested event");
        return;
      }

      // The session dies while the question is still on screen.
      yield* adapter.stopSession(THREAD_ID);

      const resolvedEvent = yield* Stream.runHead(adapter.streamEvents);
      if (resolvedEvent._tag !== "Some" || resolvedEvent.value.type !== "user-input.resolved") {
        assert.fail("Expected user-input.resolved event");
        return;
      }
      assert.deepEqual(resolvedEvent.value.payload.answers, {});

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.deepEqual(permissionResult, {
        behavior: "deny",
        message: "User cancelled tool execution.",
      } satisfies PermissionResult);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("writes provider-native observability records when enabled", () => {
    const nativeEvents: Array<{
      event?: {
        provider?: string;
        method?: string;
        threadId?: string;
        turnId?: string;
      };
    }> = [];
    const nativeThreadIds: Array<string | null> = [];
    const harness = makeHarness({
      nativeEventLogger: {
        filePath: "memory://claude-native-events",
        write: (event, threadId) => {
          nativeEvents.push(event as (typeof nativeEvents)[number]);
          nativeThreadIds.push(threadId ?? null);
          return Effect.void;
        },
        close: () => Effect.void,
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      const turnCompletedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runHead, Effect.forkChild);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-native-log",
        uuid: "stream-native-log",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "hi",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-native-log",
        uuid: "result-native-log",
      } as unknown as SDKMessage);

      const turnCompleted = yield* Fiber.join(turnCompletedFiber);
      assert.equal(turnCompleted._tag, "Some");

      assert.equal(nativeEvents.length > 0, true);
      assert.equal(
        nativeEvents.some((record) => record.event?.provider === "claudeAgent"),
        true,
      );
      assert.equal(
        nativeEvents.some(
          (record) =>
            String(
              (record.event as { readonly providerThreadId?: string } | undefined)
                ?.providerThreadId,
            ) === "sdk-session-native-log",
        ),
        true,
      );
      assert.equal(
        nativeEvents.some((record) => String(record.event?.turnId) === String(turn.turnId)),
        true,
      );
      assert.equal(
        nativeEvents.some(
          (record) => record.event?.method === "claude/stream_event/content_block_delta/text_delta",
        ),
        true,
      );
      assert.equal(
        nativeThreadIds.every((threadId) => threadId === String(THREAD_ID)),
        true,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });
});

describe("classifying a Claude stream failure", () => {
  it("names a broken pipe as the transport going away", () => {
    assert.equal(classifyClaudeStreamFailure(["write EPIPE"]), "transport-teardown");
    assert.equal(classifyClaudeStreamFailure(["Error: socket hang up"]), "transport-teardown");
  });

  it("tells a spent account apart from a rate limit", () => {
    assert.equal(classifyClaudeStreamFailure(["401 unauthorized"]), "authentication");
    assert.equal(classifyClaudeStreamFailure(["your credit balance is too low"]), "authentication");
    assert.equal(classifyClaudeStreamFailure(["429 rate limit exceeded"]), "rate-limit");
  });

  it("names a name-resolution failure as network", () => {
    assert.equal(
      classifyClaudeStreamFailure(["getaddrinfo ENOTFOUND api.anthropic.com"]),
      "network",
    );
  });

  it("prefers the teardown reading when a torn-down pipe mentions something else", () => {
    // A killed process can surface almost any text on its way out; the reason
    // it went away outranks whatever it was doing at the time.
    assert.equal(classifyClaudeStreamFailure(["SIGTERM while handling 429"]), "transport-teardown");
  });

  it("says nothing it cannot tell", () => {
    assert.equal(classifyClaudeStreamFailure(["something went wrong"]), "unknown");
    assert.equal(classifyClaudeStreamFailure([]), "unknown");
  });
});

describe("Claude Auto effort", () => {
  const instanceId = ProviderInstanceId.make("claudeAgent");
  const autoSelection = createModelSelection(instanceId, "claude-fable-5-2", [
    { id: "effort", value: "auto" },
  ]);
  const start = (adapter: ClaudeAdapterShape, threadId: ThreadId, resumeCursor?: unknown) =>
    adapter.startSession({
      threadId,
      provider: ProviderDriverKind.make("claudeAgent"),
      modelSelection: autoSelection,
      runtimeMode: "full-access",
      ...(resumeCursor !== undefined ? { resumeCursor } : {}),
    });
  const effortCalls = (query: {
    readonly applyFlagSettingsCalls: Array<Record<string, unknown>>;
  }) =>
    query.applyFlagSettingsCalls.flatMap((call) =>
      typeof call.effortLevel === "string" ? [call.effortLevel] : [],
    );

  /**
   * Sends one message and ends its turn, with the request the provider billed
   * for it. Returns the effort the turn was reported to have started at.
   */
  const runTurn = Effect.fn("runTurn")(function* (
    harness: ReturnType<typeof makeHarness>,
    adapter: ClaudeAdapterShape,
    threadId: ThreadId,
    text: string,
    usage: { readonly prompt: number; readonly cacheRead: number },
  ) {
    const turnEventsFiber = yield* Stream.takeUntil(
      adapter.streamEvents,
      (event) => event.type === "turn.completed",
    ).pipe(Stream.runCollect, Effect.forkChild);
    yield* adapter.sendTurn({ threadId, input: text, attachments: [] });
    const id = String(harness.query.applyFlagSettingsCalls.length) + text.slice(0, 8);
    harness.query.emit({
      type: "assistant",
      session_id: "sdk-session-auto",
      uuid: `assistant-${id}`,
      parent_tool_use_id: null,
      message: {
        id: `message-${id}`,
        content: [{ type: "text", text: "Done." }],
        usage: {
          input_tokens: usage.prompt - usage.cacheRead,
          cache_read_input_tokens: usage.cacheRead,
          cache_creation_input_tokens: 0,
          output_tokens: 3,
        },
      },
    } as unknown as SDKMessage);
    harness.query.emit({
      type: "result",
      subtype: "success",
      is_error: false,
      errors: [],
      session_id: "sdk-session-auto",
      uuid: `result-${id}`,
    } as unknown as SDKMessage);
    const events = Array.from(yield* Fiber.join(turnEventsFiber));
    const started = events.find((event) => event.type === "turn.started");
    return started?.type === "turn.started" ? started.payload.effort : undefined;
  });

  /** An upstream that takes any request, so the session's relay can be driven by hand. */
  const startUpstream = Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ readonly url: string; readonly server: NodeHttp.Server }>((resolve) => {
          const server = NodeHttp.createServer((req, res) => {
            req.resume();
            req.on("end", () => {
              res.setHeader("content-type", "application/json");
              res.end("{}");
            });
          });
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            const port = address !== null && typeof address === "object" ? address.port : 0;
            resolve({ url: `http://127.0.0.1:${port}`, server });
          });
        }),
    ),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
  );

  /** What Claude Code sends once a level change rides in the conversation. */
  const sendConversationRequest = (relayUrl: string | undefined) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          const req = NodeHttp.request(
            new URL(`${relayUrl}/v1/messages`),
            { method: "POST", headers: { "content-type": "application/json" } },
            (res) => {
              res.resume();
              res.once("end", () => resolve());
            },
          );
          req.once("error", reject);
          req.end(
            JSON.stringify({
              messages: [
                { role: "user", content: "hello" },
                { role: "system", content: [], output_config: { effort: "medium" } },
              ],
              output_config: { effort: "medium" },
            }),
          );
        }),
    );

  it.effect("starts at medium, tells the agent, and picks a level for each message", () => {
    const threadId = ThreadId.make("thread-claude-auto-effort");
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* start(adapter, threadId);

      const options = harness.getLastCreateQueryInput()?.options;
      assert.equal(options?.effort, "medium");
      const systemPrompt = options?.systemPrompt;
      const append =
        typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
      assert.include(append, "set to Auto");
      // No Solla MCP session here, so there is no tool to point the agent at.
      assert.notInclude(append, "set_effort");
      assert.deepEqual(session.resumeCursor, {
        threadId,
        resume: (session.resumeCursor as { resume: string }).resume,
        turnCount: 0,
        effort: "medium",
      });

      // Nothing is cached before the first request, so the first level is free.
      const big = { prompt: 200_000, cacheRead: 195_000 };
      assert.equal(yield* runTurn(harness, adapter, threadId, "Status?", big), "low");
      // Thinking harder about hard work is worth a cache rewrite.
      assert.equal(
        yield* runTurn(harness, adapter, threadId, "Debug why the build hangs.", big),
        "high",
      );
      // Thinking less about one message is not: this CLI was never seen to
      // carry effort inside the conversation, so the level holds.
      assert.equal(yield* runTurn(harness, adapter, threadId, "thanks", big), "high");
      assert.deepEqual(effortCalls(harness.query), ["low", "high"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("judges what the person wrote, not the context Solla wraps around it", () => {
    const threadId = ThreadId.make("thread-claude-auto-effort-wrapped");
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* start(adapter, threadId);
      const eventsFiber = yield* Stream.takeUntil(
        adapter.streamEvents,
        (event) => event.type === "turn.started",
      ).pipe(Stream.runCollect, Effect.forkChild);
      // A custom agent's turn: its rules ride along with every message, and
      // happen to say "take your time" and run to thousands of characters.
      yield* adapter.sendTurn({
        threadId,
        input: `Status?\n\n<agent_rules>Take your time and think very hard. ${"Rule. ".repeat(600)}</agent_rules>`,
        messageText: "Status?",
        attachments: [],
      });
      const started = Array.from(yield* Fiber.join(eventsFiber)).at(-1);
      assert.equal(started?.type === "turn.started" ? started.payload.effort : undefined, "low");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("resumes at the level the work was at", () => {
    const threadId = ThreadId.make("thread-claude-auto-effort-resume");
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* start(adapter, threadId, {
        threadId,
        resume: "0d4b6e1c-6f2a-4c58-9d3e-7a1b2c3d4e5f",
        turnCount: 4,
        effort: "xhigh",
      });
      assert.equal(harness.getLastCreateQueryInput()?.options.effort, "xhigh");

      // The conversation may still be cached by the process before this one,
      // so the first message after a resume does not lower the level.
      const usage = { prompt: 200_000, cacheRead: 195_000 };
      assert.equal(yield* runTurn(harness, adapter, threadId, "Status?", usage), "xhigh");
      assert.deepEqual(effortCalls(harness.query), []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("lets the agent hold a level for the work in hand", () => {
    const threadId = ThreadId.make("thread-claude-auto-effort-tool");
    let localTools: Parameters<
      NonNullable<ClaudeAdapterLiveOptions["createMcpProxy"]>
    >[0]["localTools"];
    return Effect.gen(function* () {
      const upstream = yield* startUpstream;
      const harness = makeHarness({
        environment: { ANTHROPIC_BASE_URL: upstream.url },
        createMcpProxy: async (input) => {
          localTools = input.localTools;
          return {
            serverConfig: {
              type: "sdk",
              name: "Solla Code",
              instance: new McpServer({ name: "Solla Code test", version: "0.0.0-test" }),
            },
            close: async () => undefined,
          };
        },
      });
      yield* Effect.gen(function* () {
        McpProviderSession.setMcpProviderSession({
          environmentId: EnvironmentId.make("environment-auto-effort"),
          threadId,
          providerSessionId: "provider-session-auto-effort",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:3773/mcp",
          authorizationHeader: "Bearer test-auto-effort-token",
        });
        const adapter = yield* ClaudeAdapter;
        yield* start(adapter, threadId);

        const options = harness.getLastCreateQueryInput()?.options;
        const systemPrompt = options?.systemPrompt;
        const append =
          typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
        assert.include(append, SOLLA_MCP_AGENT_CONTEXT);
        assert.include(append, "set_effort");
        const setEffort = localTools?.[0];
        assert.equal(setEffort?.definition.name, "set_effort");

        const usage = { prompt: 300_000, cacheRead: 295_000 };
        assert.equal(
          yield* runTurn(harness, adapter, threadId, "Rename the helper.", usage),
          "medium",
        );
        // The CLI is now seen to carry effort inside the conversation, where a
        // change costs nothing.
        yield* sendConversationRequest(options?.env?.ANTHROPIC_BASE_URL);

        const reply = yield* Effect.promise(async () => setEffort?.call({ level: "xhigh" }));
        const replyText = reply?.content[0];
        assert.include(
          replyText?.type === "text" ? replyText.text : "",
          "takes effect with the next message",
        );
        assert.equal(
          yield* runTurn(harness, adapter, threadId, AGENT_CONTINUE_PROMPT, usage),
          "xhigh",
        );
        // An aside is answered cheaply, and the work goes on where it was.
        assert.equal(yield* runTurn(harness, adapter, threadId, "Status?", usage), "low");
        assert.equal(yield* runTurn(harness, adapter, threadId, "go ahead", usage), "xhigh");
        // New work from the person ends the agent's request.
        assert.equal(
          yield* runTurn(harness, adapter, threadId, "Now rename the other helper.", usage),
          "medium",
        );
        assert.equal(
          yield* runTurn(harness, adapter, threadId, AGENT_CONTINUE_PROMPT, usage),
          "medium",
        );
        assert.deepEqual(effortCalls(harness.query), ["xhigh", "low", "xhigh", "medium"]);

        const rejected = yield* Effect.promise(async () => setEffort?.call({ level: "max" }));
        assert.equal(rejected?.isError, true);
      }).pipe(
        Effect.ensuring(Effect.sync(() => McpProviderSession.clearMcpProviderSession(threadId))),
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    }).pipe(Effect.scoped);
  });

  it.effect("stops lowering once a change is seen to discard the cache", () => {
    const threadId = ThreadId.make("thread-claude-auto-effort-latch");
    return Effect.gen(function* () {
      const upstream = yield* startUpstream;
      const harness = makeHarness({ environment: { ANTHROPIC_BASE_URL: upstream.url } });
      yield* Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* start(adapter, threadId);
        const env = harness.getLastCreateQueryInput()?.options.env;

        const warm = { prompt: 300_000, cacheRead: 295_000 };
        assert.equal(
          yield* runTurn(harness, adapter, threadId, "Debug why the build hangs.", warm),
          "high",
        );
        yield* sendConversationRequest(env?.ANTHROPIC_BASE_URL);
        // The change goes through, but the request after it read back only the
        // system prompt and tools: the conversation was rewritten.
        assert.equal(
          yield* runTurn(harness, adapter, threadId, "Status?", {
            prompt: 304_000,
            cacheRead: 45_000,
          }),
          "low",
        );
        assert.equal(yield* runTurn(harness, adapter, threadId, "go ahead", warm), "high");
        assert.equal(yield* runTurn(harness, adapter, threadId, "Status?", warm), "high");
        assert.deepEqual(effortCalls(harness.query), ["high", "low", "high"]);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    }).pipe(Effect.scoped);
  });
});

describe("Claude idle compaction", () => {
  const startWithPrompts = Effect.fn("startWithPrompts")(function* (
    harness: ReturnType<typeof makeHarness>,
    adapter: ClaudeAdapterShape,
    threadId: ThreadId,
  ) {
    yield* adapter.startSession({
      threadId,
      provider: ProviderDriverKind.make("claudeAgent"),
      runtimeMode: "full-access",
    });
    const prompts = harness.getLastCreateQueryInput()?.prompt[Symbol.asyncIterator]();
    if (prompts === undefined) return yield* Effect.die("the session has no prompt stream");
    const nextPrompt = Effect.promise(async () => {
      const next = await prompts.next();
      return next.done ? undefined : promptMessageText(next.value);
    });
    return nextPrompt;
  });
  const collectUntilTurnCompleted = (adapter: ClaudeAdapterShape) =>
    Stream.takeUntil(adapter.streamEvents, (event) => event.type === "turn.completed").pipe(
      Stream.runCollect,
      Effect.forkChild,
    );
  const sdk = (message: Record<string, unknown>) =>
    ({ session_id: "sdk-session-compaction", ...message }) as unknown as SDKMessage;

  /** What Claude Code 2.1.322 emits for a `/compact` that compacted. */
  const emitCompacted = (query: { emit: (message: SDKMessage) => void }) => {
    query.emit(sdk({ type: "system", subtype: "status", uuid: "status-1", status: "compacting" }));
    query.emit(
      sdk({
        type: "system",
        subtype: "status",
        uuid: "status-2",
        status: null,
        compact_result: "success",
      }),
    );
    query.emit(
      sdk({
        type: "system",
        subtype: "compact_boundary",
        uuid: "boundary-1",
        compact_metadata: { trigger: "manual", pre_tokens: 512_000, post_tokens: 31_000 },
      }),
    );
    query.emit(
      sdk({
        type: "user",
        uuid: "summary-1",
        parent_tool_use_id: null,
        isSynthetic: true,
        message: { role: "user", content: "This session is being continued from a summary." },
      }),
    );
    query.emit(
      sdk({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        num_turns: 0,
        result: "",
        uuid: "compact-result",
      }),
    );
  };
  /** What it emits when the command is interrupted. */
  const emitCancelled = (query: { emit: (message: SDKMessage) => void }) => {
    query.emit(sdk({ type: "system", subtype: "status", uuid: "status-1", status: "compacting" }));
    query.emit(
      sdk({
        type: "system",
        subtype: "status",
        uuid: "status-2",
        status: null,
        compact_result: "failed",
        compact_error: "canceled",
      }),
    );
    query.emit(
      sdk({
        type: "assistant",
        uuid: "note-1",
        parent_tool_use_id: null,
        message: {
          id: "note-message-1",
          model: "<synthetic>",
          content: [{ type: "text", text: "Compaction canceled." }],
        },
      }),
    );
    query.emit(
      sdk({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        num_turns: 0,
        result: "",
        uuid: "cancel-result",
      }),
    );
  };
  const emitReply = (query: { emit: (message: SDKMessage) => void }, text: string) => {
    query.emit(
      sdk({
        type: "assistant",
        uuid: `assistant-${text}`,
        parent_tool_use_id: null,
        message: { id: `message-${text}`, content: [{ type: "text", text }] },
      }),
    );
    query.emit(
      sdk({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        num_turns: 1,
        result: text,
        uuid: `result-${text}`,
      }),
    );
  };

  it.effect("compacts first, then sends the message as part of the same turn", () => {
    const threadId = ThreadId.make("thread-claude-compact-first");
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const nextPrompt = yield* startWithPrompts(harness, adapter, threadId);
      const eventsFiber = yield* collectUntilTurnCompleted(adapter);

      const messageId = MessageId.make("message-after-idle");
      const sendFiber = yield* adapter
        .sendTurn({
          threadId,
          messageId,
          input: "What changed since yesterday?",
          attachments: [],
          compactBeforeSend: true,
        })
        .pipe(Effect.forkChild);
      assert.equal(yield* nextPrompt, "/compact");

      emitCompacted(harness.query);
      const sent = yield* nextPrompt;
      assert.include(sent, "What changed since yesterday?");
      // Built after the compaction, so it knows the history is now a summary.
      assert.include(sent, "This thread was compacted");
      const turn = yield* Fiber.join(sendFiber);

      emitReply(harness.query, "Two commits.");
      const events = Array.from(yield* Fiber.join(eventsFiber));
      const types = events.map((event) => event.type);
      // One turn for the compaction and the reply together.
      assert.equal(types.filter((type) => type === "turn.started").length, 1);
      assert.equal(types.filter((type) => type === "turn.completed").length, 1);
      const completed = events.find((event) => event.type === "turn.completed");
      assert.equal(String(completed?.turnId), String(turn.turnId));
      const compacted = events.find((event) => event.type === "thread.state.changed");
      assert.equal(
        compacted?.type === "thread.state.changed"
          ? (compacted.payload.detail as { idleCompaction?: string }).idleCompaction
          : undefined,
        "onReturn",
      );
      // Delivered only once the SDK really took it, after the compaction.
      const delivered = types.indexOf("message.delivered");
      assert.isAbove(delivered, types.indexOf("thread.state.changed"));
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ends a turn stopped while compacting without sending its message", () => {
    const threadId = ThreadId.make("thread-claude-compact-stopped");
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const nextPrompt = yield* startWithPrompts(harness, adapter, threadId);
      const eventsFiber = yield* collectUntilTurnCompleted(adapter);

      const sendFiber = yield* adapter
        .sendTurn({
          threadId,
          messageId: MessageId.make("message-stopped"),
          input: "Carry on with the migration.",
          attachments: [],
          compactBeforeSend: true,
        })
        .pipe(Effect.exit, Effect.forkChild);
      assert.equal(yield* nextPrompt, "/compact");

      yield* adapter.interruptTurn(threadId);
      // Claude Code would run a prompt queued behind the cancelled command, so
      // the message must never have been handed to it.
      emitCancelled(harness.query);
      const sent = yield* Fiber.join(sendFiber);
      assert.equal(sent._tag, "Failure");

      const events = Array.from(yield* Fiber.join(eventsFiber));
      const completed = events.find((event) => event.type === "turn.completed");
      assert.equal(
        completed?.type === "turn.completed" ? completed.payload.state : undefined,
        "interrupted",
      );
      assert.notInclude(
        events.map((event) => event.type),
        "message.delivered",
      );
      // The CLI's own note is not a reply.
      assert.notInclude(
        events.map((event) => event.type),
        "content.delta",
      );

      // The session is usable again.
      const followUp = yield* adapter
        .sendTurn({ threadId, input: "Start over.", attachments: [] })
        .pipe(Effect.forkChild);
      assert.equal(yield* nextPrompt, "Start over.");
      yield* Fiber.join(followUp);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("delivers a message sent while compacting after the one the turn was for", () => {
    const threadId = ThreadId.make("thread-claude-compact-steer");
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const nextPrompt = yield* startWithPrompts(harness, adapter, threadId);
      const eventsFiber = yield* Stream.takeUntil(
        adapter.streamEvents,
        (event) => event.type === "turn.started",
      ).pipe(Stream.runCollect, Effect.forkChild);

      const firstFiber = yield* adapter
        .sendTurn({
          threadId,
          messageId: MessageId.make("message-first"),
          input: "Review the diff.",
          attachments: [],
          compactBeforeSend: true,
        })
        .pipe(Effect.forkChild);
      assert.equal(yield* nextPrompt, "/compact");
      const started = Array.from(yield* Fiber.join(eventsFiber)).at(-1);
      assert.isDefined(started?.turnId);
      if (started?.turnId === undefined) return;

      const secondFiber = yield* adapter
        .sendTurn({
          threadId,
          messageId: MessageId.make("message-second"),
          input: "Only the server folder.",
          attachments: [],
          liveSteerTarget: {
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            activeTurnId: TurnId.make(String(started.turnId)),
          },
        })
        .pipe(Effect.forkChild);
      // Give the second send every chance to jump the queue.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      emitCompacted(harness.query);
      assert.include(yield* nextPrompt, "Review the diff.");
      assert.include(yield* nextPrompt, "Only the server folder.");
      yield* Fiber.join(firstFiber);
      yield* Fiber.join(secondFiber);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not put a compaction ahead of a command of the person's own", () => {
    const threadId = ThreadId.make("thread-claude-compact-command");
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const nextPrompt = yield* startWithPrompts(harness, adapter, threadId);
      yield* adapter.sendTurn({
        threadId,
        input: "/compact keep the API notes",
        attachments: [],
        compactBeforeSend: true,
      });
      assert.equal(yield* nextPrompt, "/compact keep the API notes");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("compacts an idle session between turns without a turn of its own", () => {
    const threadId = ThreadId.make("thread-claude-compact-idle");
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const nextPrompt = yield* startWithPrompts(harness, adapter, threadId);
      const eventsFiber = yield* collectUntilTurnCompleted(adapter);
      const compactIdleSession = adapter.compactIdleSession;
      assert.isDefined(compactIdleSession);
      if (compactIdleSession === undefined) return;

      const compactFiber = yield* compactIdleSession(threadId).pipe(Effect.forkChild);
      assert.equal(yield* nextPrompt, "/compact");
      // A message arriving meanwhile waits for the compaction to end.
      const sendFiber = yield* adapter
        .sendTurn({ threadId, input: "Good morning.", attachments: [] })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      emitCompacted(harness.query);
      assert.equal(yield* Fiber.join(compactFiber), true);

      assert.include(yield* nextPrompt, "Good morning.");
      yield* Fiber.join(sendFiber);
      emitReply(harness.query, "Morning.");

      const events = Array.from(yield* Fiber.join(eventsFiber));
      const types = events.map((event) => event.type);
      // The compaction's own result ended no turn: the only turn is the message's.
      assert.equal(types.filter((type) => type === "turn.started").length, 1);
      assert.equal(types.filter((type) => type === "turn.completed").length, 1);
      assert.isBelow(types.indexOf("thread.state.changed"), types.indexOf("turn.started"));
      const compacted = events.find((event) => event.type === "thread.state.changed");
      assert.equal(
        compacted?.type === "thread.state.changed"
          ? (compacted.payload.detail as { idleCompaction?: string }).idleCompaction
          : undefined,
        "beforeCacheExpires",
      );
      // No work indicator between turns.
      assert.isUndefined(
        events.find(
          (event) =>
            event.type === "session.state.changed" &&
            event.payload.reason?.startsWith("status:") === true,
        ),
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("leaves a session that is working alone", () => {
    const threadId = ThreadId.make("thread-claude-compact-busy");
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const nextPrompt = yield* startWithPrompts(harness, adapter, threadId);
      yield* adapter.sendTurn({ threadId, input: "Run the tests.", attachments: [] });
      assert.equal(yield* nextPrompt, "Run the tests.");
      assert.equal(yield* adapter.compactIdleSession?.(threadId) ?? Effect.succeed(true), false);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("reports when the prompt cache lapses with each context reading", () => {
    const threadId = ThreadId.make("thread-claude-cache-ttl");
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const nextPrompt = yield* startWithPrompts(harness, adapter, threadId);
      const eventsFiber = yield* collectUntilTurnCompleted(adapter);
      yield* adapter.sendTurn({ threadId, input: "Hello.", attachments: [] });
      assert.equal(yield* nextPrompt, "Hello.");

      harness.query.emit(
        sdk({
          type: "stream_event",
          uuid: "stream-start",
          parent_tool_use_id: null,
          event: {
            type: "message_start",
            message: {
              id: "message-ttl",
              usage: {
                input_tokens: 10,
                cache_creation_input_tokens: 4_000,
                cache_creation: { ephemeral_1h_input_tokens: 4_000, ephemeral_5m_input_tokens: 0 },
              },
            },
          },
        }),
      );
      harness.query.emit(
        sdk({
          type: "stream_event",
          uuid: "stream-delta",
          parent_tool_use_id: null,
          event: {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { input_tokens: 10, cache_read_input_tokens: 250_000, output_tokens: 20 },
          },
        }),
      );
      emitReply(harness.query, "Hi.");

      const events = Array.from(yield* Fiber.join(eventsFiber));
      const usage = events.find((event) => event.type === "thread.token-usage.updated");
      // An hour from when the request began (the test clock stands at zero).
      assert.equal(
        usage?.type === "thread.token-usage.updated"
          ? usage.payload.usage.promptCacheExpiresAt
          : undefined,
        "1970-01-01T01:00:00.000Z",
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "stopSession attempts bounded best-effort stopTask for open background tasks before closing the query",
    () => {
      const order: Array<string> = [];
      const customQuery = new FakeClaudeQuery();
      let failTaskId: string | null = "bg-fail";
      let hangTaskId: string | null = null;
      (customQuery as { stopTask: (taskId: string) => Promise<void> }).stopTask = async (
        taskId: string,
      ) => {
        order.push(`stopTask:${taskId}`);
        customQuery.stopTaskCalls.push(taskId);
        if (taskId === failTaskId) {
          throw new Error("task already gone");
        }
        if (taskId === hangTaskId) {
          await new Promise<void>(() => {});
        }
      };
      const origClose = customQuery.close.bind(customQuery);
      (customQuery as { close: () => void }).close = () => {
        order.push("close");
        origClose();
      };

      const harness = makeHarness({
        createQuery: () => customQuery,
      });

      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const started = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "task.started"),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        for (const taskId of ["bg-fail", "bg-ok"]) {
          customQuery.emit({
            type: "system",
            subtype: "task_started",
            task_id: taskId,
            task_type: "local_bash",
            description: taskId,
            session_id: "bg-stop-session",
            uuid: taskId,
          } as SDKMessage);
        }
        yield* Fiber.join(started);

        yield* adapter.stopSession(THREAD_ID);
        assert.deepEqual(order.slice(0, 2).toSorted(), ["stopTask:bg-fail", "stopTask:bg-ok"]);
        assert.equal(order[2], "close");
        assert.deepEqual(yield* adapter.listSessions(), []);

        // A hung stopTask must not deadlock stopSession past the bounded cancellation timeout.
        order.length = 0;
        failTaskId = null;
        hangTaskId = "bg-hang";
        const hangQuery = new FakeClaudeQuery();
        (hangQuery as { stopTask: (taskId: string) => Promise<void> }).stopTask = async (
          taskId: string,
        ) => {
          order.push(`stopTask:${taskId}`);
          if (taskId === hangTaskId) {
            await new Promise<void>(() => {});
          }
        };
        const origHangClose = hangQuery.close.bind(hangQuery);
        (hangQuery as { close: () => void }).close = () => {
          order.push("close");
          origHangClose();
        };

        const hangHarness = makeHarness({ createQuery: () => hangQuery });
        yield* Effect.gen(function* () {
          const hangAdapter = yield* ClaudeAdapter;
          const hangStarted = yield* hangAdapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "task.started"),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* hangAdapter.startSession({
            threadId: THREAD_ID,
            provider: ProviderDriverKind.make("claudeAgent"),
            runtimeMode: "full-access",
          });
          hangQuery.emit({
            type: "system",
            subtype: "task_started",
            task_id: "bg-hang",
            task_type: "local_monitor",
            description: "hung watcher",
            session_id: "bg-hang-session",
            uuid: "bg-hang",
          } as unknown as SDKMessage);
          yield* Fiber.join(hangStarted);

          const stopping = yield* hangAdapter.stopSession(THREAD_ID).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("1500 millis");
          yield* Fiber.join(stopping);

          assert.deepEqual(order, ["stopTask:bg-hang", "close"]);
          assert.deepEqual(yield* hangAdapter.listSessions(), []);
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(hangHarness.layer),
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "stopSession forcefully terminates a lingering spawned Claude process tree on Windows after query.close grace",
    () => {
      class StubWindowsChild extends NodeEvents.EventEmitter {
        public exitCode: number | null = null;
        public signalCode: NodeJS.Signals | null = null;
        public killed = false;
        public readonly pid = 9191;
        public readonly stdin = {} as never;
        public readonly stdout = {} as never;
        public readonly stdio = [this.stdin, this.stdout, null];
        kill(): boolean {
          this.killed = true;
          return true;
        }
      }

      const taskkillPids: Array<number> = [];
      const child = new StubWindowsChild();
      const windowsSpawner = createClaudeProcessGroupSpawner({
        isWindows: true,
        spawn: (() => child) as unknown as typeof NodeChildProcess.spawn,
        runTaskkill: (pid) => {
          taskkillPids.push(pid);
        },
        lowerPriority: () => {},
        noteProcess: () => {},
        resolveOwnedCommand: (command) => command,
      });

      const fakeQuery = new FakeClaudeQuery();
      const harness = makeHarness({
        spawnClaudeCodeProcess: windowsSpawner,
        createQuery: (input) => {
          input.options.spawnClaudeCodeProcess?.({
            command: "C:\\Tools\\claude.exe",
            args: [],
            env: { SOLLA_THREAD_ID: THREAD_ID },
            signal: new AbortController().signal,
          });
          return fakeQuery;
        },
      });

      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        const stopping = yield* adapter.stopSession(THREAD_ID).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        assert.equal(fakeQuery.closeCalls, 1);
        assert.deepEqual(taskkillPids, []);

        yield* TestClock.adjust("1000 millis");
        yield* Fiber.join(stopping);

        assert.deepEqual(taskkillPids, [9191]);
        assert.deepEqual(yield* adapter.listSessions(), []);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "stopSession returns immediately without waiting for exit grace when the spawned child already exited via signal during query.close",
    () => {
      class StubPosixChild extends NodeEvents.EventEmitter {
        public exitCode: number | null = null;
        public signalCode: NodeJS.Signals | null = null;
        public killed = false;
        public readonly pid = 9292;
        public readonly stdin = {} as never;
        public readonly stdout = {} as never;
        public readonly stdio = [this.stdin, this.stdout, null, { destroy: () => {} }];
        kill(): boolean {
          this.killed = true;
          return true;
        }
        markSignaled(signal: NodeJS.Signals): void {
          this.exitCode = null;
          this.signalCode = signal;
          this.emit("exit", null, signal);
        }
      }

      const signals: Array<[number | undefined, NodeJS.Signals]> = [];
      const child = new StubPosixChild();
      const posixSpawner = createClaudeProcessGroupSpawner({
        isWindows: false,
        spawn: (() => child) as unknown as typeof NodeChildProcess.spawn,
        signalProcessGroup: (pid, signal) => {
          signals.push([pid, signal]);
        },
        lowerPriority: () => {},
        noteProcess: () => {},
        resolveOwnedCommand: (command) => command,
      });

      const fakeQuery = new FakeClaudeQuery();
      const origClose = fakeQuery.close.bind(fakeQuery);
      (fakeQuery as { close: () => void }).close = () => {
        origClose();
        child.markSignaled("SIGTERM");
        // Clear the single exit-triggered group cleanup signal so we assert
        // stopSession itself does not re-signal or stall waiting for exit.
        signals.length = 0;
      };

      const harness = makeHarness({
        spawnClaudeCodeProcess: posixSpawner,
        createQuery: (input) => {
          input.options.spawnClaudeCodeProcess?.({
            command: "claude",
            args: [],
            env: { SOLLA_THREAD_ID: THREAD_ID },
            signal: new AbortController().signal,
          });
          return fakeQuery;
        },
      });

      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        // Must complete immediately without advancing TestClock by 1,000ms.
        yield* adapter.stopSession(THREAD_ID);
        assert.deepEqual(signals, []);
        assert.deepEqual(yield* adapter.listSessions(), []);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );
});

describe("withClaudeResumeNote", () => {
  it("tells a resumed session that Claude Code's line is not its reply", () => {
    const resumed = withClaudeResumeNote(`${RESUME_PROMPT}\n\n[Solla host tools]`);
    assert.isTrue(resumed.startsWith(RESUME_PROMPT));
    assert.isTrue(resumed.endsWith(CLAUDE_RESUME_PROMPT_NOTE));
    assert.equal(withClaudeResumeNote("Fix the build"), "Fix the build");
  });
});
