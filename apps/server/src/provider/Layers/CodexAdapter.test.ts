// @effect-diagnostics nodeBuiltinImport:off
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  ApprovalRequestId,
  CodexSettings,
  EnvironmentId,
  EventId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderItemId,
  type ProviderApprovalDecision,
  type ProviderEvent,
  type ProviderSession,
  type ProviderTurnStartResult,
  type ProviderUserInputAnswers,
  ThreadId,
  RuntimeTaskId,
  TurnId,
} from "@t3tools/contracts";
import { readImageToolOutputPath } from "@t3tools/shared/filePreview";
import { createModelSelection } from "@t3tools/shared/model";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, vi } from "@effect/vitest";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as CodexErrors from "effect-codex-app-server/errors";

import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ProviderAdapterValidationError } from "../Errors.ts";
import type { CodexAdapterShape } from "../Services/CodexAdapter.ts";
import { ProviderSessionDirectory } from "../Services/ProviderSessionDirectory.ts";
import {
  codexBackgroundImageViewEvent,
  type CodexSessionRuntimeOptions,
  type CodexSessionRuntimeSendTurnInput,
  type CodexSessionRuntimeShape,
  type CodexThreadSnapshot,
} from "./CodexSessionRuntime.ts";
import { makeCodexAdapter } from "./CodexAdapter.ts";
import {
  routeCodexBackgroundNotification,
  type CodexBackgroundTask,
} from "./CodexSubagentRouting.ts";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const decodeJsonString = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String));
const decodeCatalog = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ models: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }),
  ),
);

// Test-local service tag so the rest of the file can keep using `yield* CodexAdapter`.
class CodexAdapter extends Context.Service<CodexAdapter, CodexAdapterShape>()(
  "t3/provider/Layers/CodexAdapter.test/CodexAdapter",
) {}

const asThreadId = (value: string): ThreadId => ThreadId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const asEventId = (value: string): EventId => EventId.make(value);
const asItemId = (value: string): ProviderItemId => ProviderItemId.make(value);

class FakeCodexRuntime implements CodexSessionRuntimeShape {
  private readonly eventQueue = Effect.runSync(Queue.unbounded<ProviderEvent>());
  private readonly now = "2026-01-01T00:00:00.000Z";

  public readonly startImpl = vi.fn(
    (): Promise<ProviderSession> =>
      Promise.resolve({
        provider: ProviderDriverKind.make("codex"),
        status: "ready" as const,
        runtimeMode: this.options.runtimeMode,
        threadId: this.options.threadId,
        cwd: this.options.cwd,
        ...(this.options.model ? { model: this.options.model } : {}),
        createdAt: this.now,
        updatedAt: this.now,
      } satisfies ProviderSession),
  );

  public readonly sendTurnImpl = vi.fn(
    (_input: CodexSessionRuntimeSendTurnInput): Promise<ProviderTurnStartResult> =>
      Promise.resolve({
        threadId: this.options.threadId,
        turnId: asTurnId("turn-1"),
      }),
  );

  public readonly steerTurnImpl = vi.fn(
    (_input: {
      readonly expectedTurnId: TurnId;
      readonly input?: string;
      readonly attachments?: ReadonlyArray<{ readonly type: "image"; readonly url: string }>;
    }): Promise<ProviderTurnStartResult> =>
      Promise.resolve({
        threadId: this.options.threadId,
        turnId: _input.expectedTurnId,
      }),
  );

  public readonly interruptTurnImpl = vi.fn(
    (_turnId?: TurnId): Promise<void> => Promise.resolve(undefined),
  );

  public readonly readThreadImpl = vi.fn(
    (): Promise<CodexThreadSnapshot> =>
      Promise.resolve({
        threadId: "provider-thread-1",
        turns: [],
      }),
  );

  public readonly rollbackThreadImpl = vi.fn(
    (_numTurns: number): Promise<CodexThreadSnapshot> =>
      Promise.resolve({
        threadId: "provider-thread-1",
        turns: [],
      }),
  );

  public readonly respondToRequestImpl = vi.fn(
    (_requestId: ApprovalRequestId, _decision: ProviderApprovalDecision): Promise<void> =>
      Promise.resolve(undefined),
  );

  public readonly respondToUserInputImpl = vi.fn(
    (_requestId: ApprovalRequestId, _answers: ProviderUserInputAnswers): Promise<void> =>
      Promise.resolve(undefined),
  );

  public readonly closeImpl = vi.fn(() => Promise.resolve(undefined));

  readonly options: CodexSessionRuntimeOptions;
  private readonly startFailure: CodexErrors.CodexAppServerRequestTimeoutError | undefined;

  constructor(
    options: CodexSessionRuntimeOptions,
    startFailure?: CodexErrors.CodexAppServerRequestTimeoutError,
  ) {
    this.options = options;
    this.startFailure = startFailure;
  }

  start() {
    if (this.startFailure) return Effect.fail(this.startFailure);
    return Effect.promise(() => this.startImpl());
  }

  getSession = Effect.promise(() => this.startImpl());

  sendTurn(input: CodexSessionRuntimeSendTurnInput) {
    return Effect.promise(() => this.sendTurnImpl(input));
  }

  steerTurn(input: {
    readonly expectedTurnId: TurnId;
    readonly input?: string;
    readonly attachments?: ReadonlyArray<{ readonly type: "image"; readonly url: string }>;
  }) {
    return Effect.promise(() => this.steerTurnImpl(input));
  }

  readonly stopTaskImpl = vi.fn((_taskId: string): Promise<void> => Promise.resolve());
  stopTask(taskId: string) {
    return Effect.promise(() => this.stopTaskImpl(taskId));
  }

  interruptTurn(turnId?: TurnId) {
    return Effect.promise(() => this.interruptTurnImpl(turnId));
  }

  readThread = Effect.promise(() => this.readThreadImpl());

  rollbackThread(numTurns: number) {
    return Effect.promise(() => this.rollbackThreadImpl(numTurns));
  }

  respondToRequest(requestId: ApprovalRequestId, decision: ProviderApprovalDecision) {
    return Effect.promise(() => this.respondToRequestImpl(requestId, decision));
  }

  respondToUserInput(requestId: ApprovalRequestId, answers: ProviderUserInputAnswers) {
    return Effect.promise(() => this.respondToUserInputImpl(requestId, answers));
  }

  get events() {
    return Stream.fromQueue(this.eventQueue);
  }

  close = Effect.promise(() => this.closeImpl());

  emit(event: ProviderEvent) {
    return Queue.offer(this.eventQueue, event).pipe(Effect.asVoid);
  }
}

function makeRuntimeFactory() {
  const runtimes: Array<FakeCodexRuntime> = [];
  const factory = vi.fn((options: CodexSessionRuntimeOptions) => {
    const runtime = new FakeCodexRuntime(options);
    runtimes.push(runtime);
    return Effect.succeed(runtime);
  });

  return {
    factory,
    get lastRuntime(): FakeCodexRuntime | undefined {
      return runtimes.at(-1);
    },
  };
}

function makeScopedRuntimeFactory(options?: {
  readonly failConstruction?: boolean;
  readonly failStart?: boolean;
}) {
  const runtimes: Array<FakeCodexRuntime> = [];
  const releasedThreadIds: Array<ThreadId> = [];

  const factory = vi.fn((runtimeOptions: CodexSessionRuntimeOptions) =>
    Effect.gen(function* () {
      yield* Scope.Scope;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          releasedThreadIds.push(runtimeOptions.threadId);
        }),
      );

      if (options?.failConstruction) {
        return yield* new CodexErrors.CodexAppServerSpawnError({
          command: `${runtimeOptions.binaryPath} app-server`,
          cause: new Error("runtime construction failed"),
        });
      }

      const runtime = new FakeCodexRuntime(
        runtimeOptions,
        options?.failStart
          ? new CodexErrors.CodexAppServerRequestTimeoutError({
              method: "thread/resume",
              requestId: "startup-timeout-test",
              timeoutMillis: 90_000,
            })
          : undefined,
      );
      runtimes.push(runtime);
      return runtime;
    }),
  );

  return {
    factory,
    releasedThreadIds,
    get lastRuntime(): FakeCodexRuntime | undefined {
      return runtimes.at(-1);
    },
  };
}

const providerSessionDirectoryTestLayer = Layer.succeed(ProviderSessionDirectory, {
  upsert: () => Effect.void,
  upsertIfCurrent: () => Effect.succeed(false),
  getProvider: () =>
    Effect.die(new Error("ProviderSessionDirectory.getProvider is not used in test")),
  getBinding: () => Effect.succeed(Option.none()),
  listThreadIds: () => Effect.succeed([]),
  listBindings: () => Effect.succeed([]),
});

const validationRuntimeFactory = makeRuntimeFactory();
const validationLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({});
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: validationRuntimeFactory.factory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

validationLayer("CodexAdapterLive validation", (it) => {
  it.effect("returns validation error for non-codex provider on startSession", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const result = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("claudeAgent"),
          threadId: asThreadId("thread-1"),
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      NodeAssert.equal(result._tag, "Failure");
      NodeAssert.deepStrictEqual(
        result.failure,
        new ProviderAdapterValidationError({
          provider: ProviderDriverKind.make("codex"),
          operation: "startSession",
          issue: "Expected provider 'codex' but received 'claudeAgent'.",
        }),
      );
      NodeAssert.equal(validationRuntimeFactory.factory.mock.calls.length, 0);
    }),
  );
  it.effect("maps codex model options before starting a session", () =>
    Effect.gen(function* () {
      validationRuntimeFactory.factory.mockClear();
      const adapter = yield* CodexAdapter;

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
          { id: "serviceTier", value: "priority" },
        ]),
        autoCompactionThresholdPercentage: 80,
        runtimeMode: "full-access",
      });

      NodeAssert.deepStrictEqual(validationRuntimeFactory.factory.mock.calls[0]?.[0], {
        binaryPath: "codex",
        cwd: process.cwd(),
        launchArgs: "",
        model: "gpt-5.3-codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        serviceTier: "priority",
        autoCompactionTokenLimit: 206_720,
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });
    }),
  );
});

const sessionRuntimeFactory = makeRuntimeFactory();
// A private stand-in for the per-user review directory, so tests never touch
// the one a running Solla uses.
const reviewDirectory = NodePath.join(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codex-adapter-review-")),
  "review",
);
// A stand-in Codex home whose cached catalog the reviewer copy is built from.
const reviewCodexHome = NodePath.join(NodePath.dirname(reviewDirectory), "codex-home");
NodeFS.mkdirSync(reviewCodexHome);
const writeReviewCache = () =>
  NodeFS.writeFileSync(
    NodePath.join(reviewCodexHome, "models_cache.json"),
    JSON.stringify({
      models: [
        {
          slug: "example-model",
          tool_mode: "code_mode_only",
          multi_agent_version: "v2",
          experimental_supported_tools: ["clock"],
          model_messages: { instructions_template: "Review." },
        },
      ],
    }),
  );
writeReviewCache();
const sessionErrorLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({ homePath: reviewCodexHome });
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: sessionRuntimeFactory.factory,
        reviewWorkingDirectory: reviewDirectory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

sessionErrorLayer("CodexAdapterLive session errors", (it) => {
  it.effect("isolates resumed reviewer sessions even with a legacy full-access request", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("vibe-review:item:1");
      // TMPDIR can be inside the source tree. Use sibling directories for
      // the reviewed checkout and the private Codex process in either case.
      const checkout = NodePath.join(NodePath.dirname(reviewDirectory), "checkout");
      NodeFS.mkdirSync(checkout);
      const input = {
        cwd: checkout,
        threadId,
        runtimeMode: "full-access",
        resumeCursor: { threadId: "prior" },
      } as const;
      const missing = yield* adapter.startSession(input).pipe(Effect.flip);
      NodeAssert.match(missing.message, /scoped Solla/);
      McpProviderSession.setMcpProviderSession({
        environmentId: EnvironmentId.make("test"),
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: "test",
        endpoint: "http://127.0.0.1:1/mcp",
        authorizationHeader: "Bearer test",
      });
      yield* adapter
        .startSession(input)
        .pipe(
          Effect.ensuring(Effect.sync(() => McpProviderSession.clearMcpProviderSession(threadId))),
        );
      const options = sessionRuntimeFactory.lastRuntime?.options;
      NodeAssert.equal(options?.runtimeMode, "approval-required");
      NodeAssert.equal(options.launchArgs, "");
      NodeAssert.deepEqual(options.resumeCursor, input.resumeCursor);
      const args = options.appServerArgs ?? [];
      NodeAssert.ok(args.includes('cli_auth_credentials_store="ephemeral"'));
      for (const feature of [
        "shell_tool",
        "unified_exec",
        "apps",
        "plugins",
        "multi_agent",
        "multi_agent_v2",
        "js_repl",
        "browser_use",
        "computer_use",
      ]) {
        NodeAssert.ok(args.includes("features." + feature + "=false"));
      }
      // The session runs on the reviewer copy of the catalog, never the cache.
      const catalogArg = args.find((arg) => arg.startsWith("model_catalog_json="));
      NodeAssert.ok(catalogArg);
      const catalogPath = yield* decodeJsonString(catalogArg.slice("model_catalog_json=".length));
      NodeAssert.equal(
        NodePath.dirname(catalogPath),
        NodeFS.realpathSync.native(reviewDirectory + "-models"),
      );
      const written = yield* decodeCatalog(NodeFS.readFileSync(catalogPath, "utf8"));
      NodeAssert.equal(written.models[0]?.multi_agent_version, undefined);
      NodeAssert.deepEqual(written.models[0]?.experimental_supported_tools, []);
      NodeAssert.deepEqual(options.reviewerModels, ["example-model"]);
      const allowed = args.find((arg) => arg.startsWith("mcp_servers.t3-code.enabled_tools="));
      NodeAssert.ok(allowed && allowed.includes("vibe_submit_review"));
      NodeAssert.ok(!allowed.includes("preview") && !allowed.includes("vibe_board"));
      // Codex runs outside the reviewed checkout; Solla still reports the checkout.
      const codexCwd = options.codexCwd ?? "";
      NodeAssert.equal(codexCwd, NodeFS.realpathSync.native(reviewDirectory));
      NodeAssert.equal(options.cwd, checkout);
      NodeAssert.deepEqual(NodeFS.readdirSync(codexCwd), []);
      // A file planted in that directory stops the review instead of being read.
      const planted = NodePath.join(codexCwd, ".codex");
      NodeFS.mkdirSync(planted);
      McpProviderSession.setMcpProviderSession({
        environmentId: EnvironmentId.make("test"),
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: "test",
        endpoint: "http://127.0.0.1:1/mcp",
        authorizationHeader: "Bearer test",
      });
      const refused = yield* adapter.startSession(input).pipe(
        Effect.flip,
        Effect.ensuring(
          Effect.sync(() => {
            McpProviderSession.clearMcpProviderSession(threadId);
            NodeFS.rmSync(planted, { recursive: true, force: true });
          }),
        ),
      );
      NodeAssert.match(refused.message, /empty Codex working directory/);
      // A review directory inside the reviewed checkout is refused too.
      McpProviderSession.setMcpProviderSession({
        environmentId: EnvironmentId.make("test"),
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: "test",
        endpoint: "http://127.0.0.1:1/mcp",
        authorizationHeader: "Bearer test",
      });
      const inside = yield* adapter
        .startSession({ ...input, cwd: NodePath.dirname(reviewDirectory) })
        .pipe(
          Effect.flip,
          Effect.ensuring(Effect.sync(() => McpProviderSession.clearMcpProviderSession(threadId))),
        );
      NodeAssert.match(inside.message, /empty Codex working directory/);
      // Without Codex's cached catalog there is no safe tool surface to start with.
      NodeFS.rmSync(NodePath.join(reviewCodexHome, "models_cache.json"));
      McpProviderSession.setMcpProviderSession({
        environmentId: EnvironmentId.make("test"),
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: "test",
        endpoint: "http://127.0.0.1:1/mcp",
        authorizationHeader: "Bearer test",
      });
      const uncached = yield* adapter.startSession(input).pipe(
        Effect.flip,
        Effect.ensuring(
          Effect.sync(() => {
            McpProviderSession.clearMcpProviderSession(threadId);
            writeReviewCache();
          }),
        ),
      );
      NodeAssert.match(uncached.message, /cached model catalog/);
      NodeFS.rmSync(NodePath.dirname(reviewDirectory), { recursive: true, force: true });
    }),
  );

  it.effect("maps missing adapter sessions to ProviderAdapterSessionNotFoundError", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const result = yield* adapter
        .sendTurn({
          threadId: asThreadId("sess-missing"),
          input: "hello",
          attachments: [],
        })
        .pipe(Effect.result);

      NodeAssert.equal(result._tag, "Failure");
      NodeAssert.equal(result.failure._tag, "ProviderAdapterSessionNotFoundError");
      NodeAssert.equal(result.failure.provider, "codex");
      NodeAssert.equal(result.failure.threadId, "sess-missing");
    }),
  );

  it.effect("maps codex model options before sending a turn", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("sess-missing"),
        runtimeMode: "full-access",
      });
      const runtime = sessionRuntimeFactory.lastRuntime;
      NodeAssert.ok(runtime);
      runtime.sendTurnImpl.mockClear();

      yield* Effect.ignore(
        adapter.sendTurn({
          threadId: asThreadId("sess-missing"),
          input: "hello",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "priority" },
          ]),
          attachments: [],
        }),
      );

      NodeAssert.deepStrictEqual(runtime.sendTurnImpl.mock.calls[0]?.[0], {
        input: "hello",
        model: "gpt-5.3-codex",
        effort: "high",
        serviceTier: "priority",
      });
    }),
  );

  it.effect("emits a delivery receipt only after Codex accepts the message", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("sess-delivery-receipt");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });

      const receiptFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("message-codex-accepted"),
        input: "hello",
      });

      const receipt = yield* Fiber.join(receiptFiber);
      NodeAssert.equal(receipt._tag, "Some");
      if (Option.isSome(receipt)) {
        NodeAssert.equal(receipt.value.type, "message.delivered");
        if (receipt.value.type === "message.delivered") {
          NodeAssert.equal(receipt.value.payload.messageId, "message-codex-accepted");
          NodeAssert.equal(receipt.value.turnId, "turn-1");
        }
      }
    }),
  );

  it.effect("steers a running turn instead of starting a new one", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("sess-steer-live-turn");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });

      const runtime = sessionRuntimeFactory.lastRuntime;
      NodeAssert.ok(runtime);
      // The provider reports a live turn: the next send must inject into it.
      runtime.startImpl.mockResolvedValue({
        provider: ProviderDriverKind.make("codex"),
        status: "running",
        runtimeMode: "full-access",
        threadId,
        cwd: runtime.options.cwd,
        activeTurnId: asTurnId("turn-live"),
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      } satisfies ProviderSession);

      const receiptFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      const result = yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("message-steered"),
        input: "mid-turn message",
        liveSteerTarget: {
          providerInstanceId: ProviderInstanceId.make("codex"),
          activeTurnId: asTurnId("turn-live"),
        },
      });

      NodeAssert.equal(result.turnId, "turn-live");
      NodeAssert.equal(runtime.steerTurnImpl.mock.calls.length, 1);
      NodeAssert.deepEqual(runtime.steerTurnImpl.mock.calls[0]?.[0], {
        expectedTurnId: asTurnId("turn-live"),
        input: "mid-turn message",
      });
      NodeAssert.equal(runtime.sendTurnImpl.mock.calls.length, 0);

      // Steer acceptance emits the same delivery receipt as turn/start.
      const receipt = yield* Fiber.join(receiptFiber);
      NodeAssert.equal(receipt._tag, "Some");
      if (Option.isSome(receipt)) {
        NodeAssert.equal(receipt.value.type, "message.delivered");
        if (receipt.value.type === "message.delivered") {
          NodeAssert.equal(receipt.value.payload.messageId, "message-steered");
          NodeAssert.equal(receipt.value.turnId, "turn-live");
        }
      }
    }),
  );

  it.effect("fails an explicit live steer instead of targeting a successor turn", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("sess-stale-live-steer");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });

      const runtime = sessionRuntimeFactory.lastRuntime;
      NodeAssert.ok(runtime);
      runtime.startImpl.mockResolvedValue({
        provider: ProviderDriverKind.make("codex"),
        status: "running",
        runtimeMode: "full-access",
        threadId,
        cwd: runtime.options.cwd,
        activeTurnId: asTurnId("turn-successor"),
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      } satisfies ProviderSession);

      const exit = yield* adapter
        .sendTurn({
          threadId,
          messageId: MessageId.make("message-stale-live-steer"),
          input: "must not reach the successor",
          liveSteerTarget: {
            providerInstanceId: ProviderInstanceId.make("codex"),
            activeTurnId: asTurnId("turn-original"),
          },
        })
        .pipe(Effect.exit);

      NodeAssert.equal(Exit.isFailure(exit), true);
      NodeAssert.equal(runtime.steerTurnImpl.mock.calls.length, 0);
      NodeAssert.equal(runtime.sendTurnImpl.mock.calls.length, 0);
    }),
  );

  it.effect("passes configured launch args into the session runtime", () => {
    const runtimeFactory = makeRuntimeFactory();
    const layer = Layer.effect(
      CodexAdapter,
      Effect.gen(function* () {
        const codexConfig = decodeCodexSettings({ launchArgs: "--strict-config --enable foo" });
        return yield* makeCodexAdapter(codexConfig, {
          makeRuntime: runtimeFactory.factory,
        });
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(providerSessionDirectoryTestLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("sess-launch-args"),
        runtimeMode: "full-access",
      });

      const runtime = runtimeFactory.lastRuntime;
      NodeAssert.ok(runtime);
      NodeAssert.equal(runtime.options.launchArgs, "--strict-config --enable foo");
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses T3CODE_CODEX_LAUNCH_ARGS for the session runtime", () => {
    const runtimeFactory = makeRuntimeFactory();
    const layer = Layer.effect(
      CodexAdapter,
      Effect.gen(function* () {
        const codexConfig = decodeCodexSettings({ launchArgs: "--enable settings-feature" });
        return yield* makeCodexAdapter(codexConfig, {
          environment: { T3CODE_CODEX_LAUNCH_ARGS: " --strict-config --enable env-feature " },
          makeRuntime: runtimeFactory.factory,
        });
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(providerSessionDirectoryTestLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("sess-launch-args-env"),
        runtimeMode: "full-access",
      });

      const runtime = runtimeFactory.lastRuntime;
      NodeAssert.ok(runtime);
      NodeAssert.equal(runtime.options.launchArgs, "--strict-config --enable env-feature");
    }).pipe(Effect.provide(layer));
  });

  it.effect("maps codex model options for the adapter's bound custom instance id", () => {
    const customInstanceId = ProviderInstanceId.make("codex_personal");
    const customRuntimeFactory = makeRuntimeFactory();
    const customLayer = Layer.effect(
      CodexAdapter,
      Effect.gen(function* () {
        const codexConfig = decodeCodexSettings({});
        return yield* makeCodexAdapter(codexConfig, {
          instanceId: customInstanceId,
          makeRuntime: customRuntimeFactory.factory,
        });
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(providerSessionDirectoryTestLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("sess-custom-instance"),
        runtimeMode: "full-access",
      });
      const runtime = customRuntimeFactory.lastRuntime;
      NodeAssert.ok(runtime);
      runtime.sendTurnImpl.mockClear();

      yield* Effect.ignore(
        adapter.sendTurn({
          threadId: asThreadId("sess-custom-instance"),
          input: "hello",
          modelSelection: createModelSelection(
            ProviderInstanceId.make("codex_personal"),
            "gpt-5.3-codex",
            [
              { id: "reasoningEffort", value: "high" },
              { id: "serviceTier", value: "flex" },
            ],
          ),
          attachments: [],
        }),
      );

      NodeAssert.deepStrictEqual(runtime.sendTurnImpl.mock.calls[0]?.[0], {
        input: "hello",
        model: "gpt-5.3-codex",
        effort: "high",
        serviceTier: "flex",
      });
    }).pipe(Effect.provide(customLayer));
  });
});

const lifecycleRuntimeFactory = makeRuntimeFactory();
const lifecycleLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({});
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: lifecycleRuntimeFactory.factory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

function startLifecycleRuntime() {
  return Effect.gen(function* () {
    const adapter = yield* CodexAdapter;
    yield* adapter.startSession({
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      runtimeMode: "full-access",
    });
    const runtime = lifecycleRuntimeFactory.lastRuntime;
    NodeAssert.ok(runtime);
    return { adapter, runtime };
  });
}

lifecycleLayer("CodexAdapterLive lifecycle", (it) => {
  it.effect("emits a completed child image view as a previewable item in the parent turn", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const threadId = asThreadId("thread-1");
      const rootTurnId = asTurnId("root-turn");
      const path = "/tmp/evidence/side view.png";
      const tasks = new Map<string, CodexBackgroundTask>();
      const params = {
        threadId: "native-child",
        turnId: "native-child-turn",
        item: { id: "image-1", type: "imageView" as const, path },
      };
      const started = { ...params, startedAtMs: 1_778_000_000_000 };
      const completed = { ...params, completedAtMs: 1_778_000_000_001 };
      const route = (method: string) =>
        routeCodexBackgroundNotification({
          rootProviderThreadId: "native-root",
          rootTurnId,
          method,
          params,
          tasks,
        });

      NodeAssert.equal(route("item/started")?.summary, "Running image view");
      NodeAssert.equal(
        codexBackgroundImageViewEvent({ method: "item/started", params: started }, threadId, tasks),
        undefined,
      );
      // Child completions ordinarily carry no background-task status update.
      NodeAssert.equal(route("item/completed"), null);
      const preview = codexBackgroundImageViewEvent(
        { method: "item/completed", params: completed },
        threadId,
        tasks,
      );
      NodeAssert.ok(preview);
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      yield* runtime.emit({
        ...preview,
        id: asEventId("child-image-completed"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      const event = Option.getOrThrow(yield* Fiber.join(firstEventFiber));
      NodeAssert.equal(event.type, "item.completed");
      NodeAssert.equal(event.threadId, threadId);
      NodeAssert.equal(event.turnId, rootTurnId);
      NodeAssert.equal(event.itemId, "codex-subagent:native-child:image-1");
      NodeAssert.equal(readImageToolOutputPath(event.payload), path);
    }),
  );

  it.effect(
    "maps isolated child updates into the shared background task stream, not assistant content",
    () =>
      Effect.gen(function* () {
        const { adapter, runtime } = yield* startLifecycleRuntime();
        const eventsFiber = yield* Stream.runCollect(
          adapter.streamEvents.pipe(Stream.take(4)),
        ).pipe(Effect.forkChild);
        const base = {
          kind: "notification" as const,
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:00.000Z",
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("root-turn"),
          method: "codex/backgroundTask/updated",
        };
        yield* runtime.emit({
          ...base,
          id: asEventId("child-start"),
          payload: {
            providerThreadId: "native-child",
            title: "Codex subagent image preview",
            discovered: true,
            status: "running",
            lastToolName: "commandExecution",
            totalTokens: 1234,
          },
        });
        yield* runtime.emit({
          ...base,
          id: asEventId("child-finish"),
          payload: {
            providerThreadId: "native-child",
            title: "Codex subagent image preview",
            status: "completed",
            summary: "Child result",
            totalTokens: 1250,
          },
        });
        yield* runtime.emit({
          ...base,
          id: asEventId("child-late-name"),
          payload: {
            providerThreadId: "native-child",
            title: "Codex subagent /root/image_preview",
            status: "completed",
            metadataUpdated: true,
            totalTokens: 1250,
          },
        });
        const events = [...(yield* Fiber.join(eventsFiber))];
        NodeAssert.deepEqual(
          events.map((event) => event.type),
          ["task.started", "task.progress", "task.completed", "task.completed"],
        );
        NodeAssert.ok(events.every((event) => event.type.startsWith("task.")));
        const progress = events[1];
        NodeAssert.equal(progress?.type, "task.progress");
        if (progress?.type === "task.progress")
          NodeAssert.deepEqual(progress.payload, {
            taskId: "codex-subagent:native-child",
            title: "Codex subagent image preview",
            description: "Codex subagent image preview",
            lastToolName: "commandExecution",
            usage: { total_tokens: 1234 },
          });
        const renamed = events[3];
        NodeAssert.equal(renamed?.type, "task.completed");
        if (renamed?.type === "task.completed") {
          NodeAssert.equal(renamed.payload.title, "Codex subagent /root/image_preview");
          NodeAssert.equal(renamed.payload.metadataOnly, true);
        }
        yield* adapter.stopTask!(
          asThreadId("thread-1"),
          RuntimeTaskId.make("codex-subagent:native-child"),
        );
        NodeAssert.deepEqual(runtime.stopTaskImpl.mock.calls, [["codex-subagent:native-child"]]);
        NodeAssert.equal(runtime.interruptTurnImpl.mock.calls.length, 0);
      }),
  );

  it.effect("maps completed agent message items to canonical item.completed events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-msg-complete"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("msg_1"),
        payload: {
          completedAtMs: 1_778_000_000_000,
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "agentMessage",
            id: "msg_1",
            text: "done",
          },
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      NodeAssert.equal(firstEvent.value.type, "item.completed");
      if (firstEvent.value.type !== "item.completed") {
        return;
      }
      NodeAssert.equal(firstEvent.value.itemId, "msg_1");
      NodeAssert.equal(firstEvent.value.turnId, "turn-1");
      NodeAssert.equal(firstEvent.value.payload.itemType, "assistant_message");
    }),
  );

  it.effect("labels MCP lifecycle entries with server and tool names", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-mcp-complete"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("mcp_1"),
        payload: {
          completedAtMs: 1_778_000_000_000,
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "mcpToolCall",
            id: "mcp_1",
            server: "t3-code",
            tool: "preview_status",
            arguments: {},
            durationMs: 12,
            error: null,
            result: { content: [{ type: "text", text: "attached" }] },
            status: "completed",
          },
        },
      });
      const firstEvent = yield* Fiber.join(firstEventFiber);

      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some" || firstEvent.value.type !== "item.completed") {
        return;
      }
      NodeAssert.equal(firstEvent.value.payload.itemType, "mcp_tool_call");
      NodeAssert.equal(firstEvent.value.payload.title, "t3-code · preview_status");
      NodeAssert.deepStrictEqual(firstEvent.value.payload.data, {
        completedAtMs: 1_778_000_000_000,
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          type: "mcpToolCall",
          id: "mcp_1",
          server: "t3-code",
          tool: "preview_status",
          arguments: {},
          durationMs: 12,
          error: null,
          result: { content: [{ type: "text", text: "attached" }] },
          status: "completed",
        },
      });
    }),
  );

  it.effect("maps completed plan items to canonical proposed-plan completion events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-plan-complete"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("plan_1"),
        payload: {
          completedAtMs: 1_778_000_000_000,
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "plan",
            id: "plan_1",
            text: "## Final plan\n\n- one\n- two",
          },
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      NodeAssert.equal(firstEvent.value.type, "turn.proposed.completed");
      if (firstEvent.value.type !== "turn.proposed.completed") {
        return;
      }
      NodeAssert.equal(firstEvent.value.turnId, "turn-1");
      NodeAssert.equal(firstEvent.value.payload.planMarkdown, "## Final plan\n\n- one\n- two");
    }),
  );

  it.effect("maps plan deltas to canonical proposed-plan delta events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-plan-delta"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/plan/delta",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("plan_1"),
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "plan_1",
          delta: "## Final plan",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      NodeAssert.equal(firstEvent.value.type, "turn.proposed.delta");
      if (firstEvent.value.type !== "turn.proposed.delta") {
        return;
      }
      NodeAssert.equal(firstEvent.value.turnId, "turn-1");
      NodeAssert.equal(firstEvent.value.payload.delta, "## Final plan");
    }),
  );

  it.effect("maps session/closed lifecycle events to canonical session.exited runtime events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-session-closed"),
        kind: "session",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "session/closed",
        message: "Session stopped",
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      NodeAssert.equal(firstEvent.value.type, "session.exited");
      if (firstEvent.value.type !== "session.exited") {
        return;
      }
      NodeAssert.equal(firstEvent.value.threadId, "thread-1");
      NodeAssert.equal(firstEvent.value.payload.reason, "Session stopped");
    }),
  );

  it.effect("maps retryable Codex error notifications to runtime.warning", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-retryable-error"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "error",
        turnId: asTurnId("turn-1"),
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          error: {
            message: "Reconnecting... 2/5",
          },
          willRetry: true,
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      NodeAssert.equal(firstEvent.value.type, "runtime.warning");
      if (firstEvent.value.type !== "runtime.warning") {
        return;
      }
      NodeAssert.equal(firstEvent.value.turnId, "turn-1");
      NodeAssert.equal(firstEvent.value.payload.message, "Reconnecting... 2/5");
    }),
  );

  it.effect("maps retryable Codex gateway errors to provider-overload running state", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-overload-retry"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "error",
        turnId: asTurnId("turn-1"),
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          error: {
            message: "The provider is overloaded.",
            codexErrorInfo: {
              responseStreamConnectionFailed: {
                httpStatusCode: 502,
              },
            },
          },
          willRetry: true,
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      NodeAssert.equal(firstEvent.value.type, "session.state.changed");
      if (firstEvent.value.type === "session.state.changed") {
        NodeAssert.equal(firstEvent.value.payload.state, "running");
        NodeAssert.equal(firstEvent.value.payload.reason, "provider_overloaded:retrying");
      }
    }),
  );

  it.effect("makes an exhausted Codex HTTP 529 error actionable", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-overload-exhausted"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "error",
        turnId: asTurnId("turn-1"),
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          error: {
            message: "The provider is overloaded.",
            codexErrorInfo: {
              responseTooManyFailedAttempts: {
                httpStatusCode: 529,
              },
            },
          },
          willRetry: false,
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      NodeAssert.equal(firstEvent.value.type, "runtime.error");
      if (firstEvent.value.type === "runtime.error") {
        NodeAssert.match(firstEvent.value.payload.message, /Try this turn again shortly/);
        NodeAssert.equal(firstEvent.value.payload.failureKind, "retryable-upstream");
      }
    }),
  );

  it.effect("maps process stderr notifications to runtime.warning", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-process-stderr"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "process/stderr",
        turnId: asTurnId("turn-1"),
        message: "The filename or extension is too long. (os error 206)",
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      NodeAssert.equal(firstEvent.value.type, "runtime.warning");
      if (firstEvent.value.type !== "runtime.warning") {
        return;
      }
      NodeAssert.equal(firstEvent.value.turnId, "turn-1");
      NodeAssert.equal(
        firstEvent.value.payload.message,
        "The filename or extension is too long. (os error 206)",
      );
    }),
  );

  it.effect("maps realtime started notifications with upstream realtime session ids", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-realtime-started"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "thread/realtime/started",
        payload: {
          threadId: "thread-1",
          realtimeSessionId: "realtime-session-1",
          version: "v2",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      NodeAssert.equal(firstEvent.value.type, "thread.realtime.started");
      if (firstEvent.value.type !== "thread.realtime.started") {
        return;
      }
      NodeAssert.equal(firstEvent.value.threadId, "thread-1");
      NodeAssert.equal(firstEvent.value.payload.realtimeSessionId, "realtime-session-1");
    }),
  );

  it.effect("maps fatal websocket stderr notifications to runtime.error", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-process-stderr-websocket"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "process/stderr",
        turnId: asTurnId("turn-1"),
        message:
          "2026-03-31T18:14:06.833399Z ERROR codex_api::endpoint::responses_websocket: failed to connect to websocket: HTTP error: 503 Service Unavailable, url: wss://chatgpt.com/backend-api/codex/responses",
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      NodeAssert.equal(firstEvent.value.type, "runtime.error");
      if (firstEvent.value.type !== "runtime.error") {
        return;
      }
      NodeAssert.equal(firstEvent.value.turnId, "turn-1");
      NodeAssert.equal(firstEvent.value.payload.class, "provider_error");
      NodeAssert.equal(
        firstEvent.value.payload.message,
        "2026-03-31T18:14:06.833399Z ERROR codex_api::endpoint::responses_websocket: failed to connect to websocket: HTTP error: 503 Service Unavailable, url: wss://chatgpt.com/backend-api/codex/responses",
      );
    }),
  );

  it.effect("preserves request type when mapping serverRequest/resolved", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-request-resolved"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "serverRequest/resolved",
        requestKind: "command",
        requestId: ApprovalRequestId.make("req-1"),
        payload: {
          threadId: "thread-1",
          requestId: "req-1",
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      NodeAssert.equal(firstEvent.value.type, "request.resolved");
      if (firstEvent.value.type !== "request.resolved") {
        return;
      }
      NodeAssert.equal(firstEvent.value.payload.requestType, "command_execution_approval");
    }),
  );

  it.effect("preserves file-read request type when mapping serverRequest/resolved", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-file-read-request-resolved"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "serverRequest/resolved",
        requestKind: "file-read",
        requestId: ApprovalRequestId.make("req-file-read-1"),
        payload: {
          threadId: "thread-1",
          requestId: "req-file-read-1",
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      NodeAssert.equal(firstEvent.value.type, "request.resolved");
      if (firstEvent.value.type !== "request.resolved") {
        return;
      }
      NodeAssert.equal(firstEvent.value.payload.requestType, "file_read_approval");
    }),
  );

  it.effect("raises a non-blocking question as a question card, not its bulleted text", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      // The shape `codex app-server` 0.166 sends for request_user_input_async.
      const item = {
        type: "agentMessage",
        id: "call_1",
        text: "Which one?\n- Alpha\n- Beta",
        delivery: "async",
        phase: "final_answer",
        questions: [{ title: "Which one?", options: ["Alpha", "Beta"] }],
      };
      const base = {
        kind: "notification" as const,
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        turnId: asTurnId("turn-1"),
      };
      yield* runtime.emit({
        ...base,
        id: asEventId("evt-async-started"),
        method: "item/started",
        payload: { threadId: "thread-1", turnId: "turn-1", item },
      });
      yield* runtime.emit({
        ...base,
        id: asEventId("evt-async-completed"),
        method: "item/completed",
        payload: { threadId: "thread-1", turnId: "turn-1", item },
      });
      const firstEvent = yield* Fiber.join(firstEventFiber);

      // First out is the card: item/started left nothing that would show the bullets.
      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some" || firstEvent.value.type !== "user-input.requested") {
        return NodeAssert.fail("expected a question card");
      }
      NodeAssert.equal(firstEvent.value.requestId, "async-question:call_1");
      NodeAssert.deepEqual(firstEvent.value.payload.questions, [
        {
          id: "Which one?",
          header: "Question",
          question: "Which one?",
          options: [
            { label: "Alpha", description: "Alpha" },
            { label: "Beta", description: "Beta" },
          ],
          multiSelect: false,
        },
      ]);
    }),
  );

  it.effect("keeps a non-blocking question with no options as the message it is", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      yield* runtime.emit({
        id: asEventId("evt-async-open"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        turnId: asTurnId("turn-1"),
        method: "item/completed",
        itemId: asItemId("call_2"),
        payload: {
          completedAtMs: 1_778_000_000_000,
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "agentMessage",
            id: "call_2",
            text: "What should it be called?",
            questions: [{ title: "What should it be called?", options: null }],
          },
        },
      });
      const firstEvent = yield* Fiber.join(firstEventFiber);
      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") return;
      NodeAssert.equal(firstEvent.value.type, "item.completed");
    }),
  );

  it.effect("preserves explicit empty multi-select user-input answers", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-user-input-empty"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/tool/requestUserInput/answered",
        payload: {
          answers: {
            scope: {
              answers: [],
            },
          },
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      NodeAssert.equal(firstEvent.value.type, "user-input.resolved");
      if (firstEvent.value.type !== "user-input.resolved") {
        return;
      }
      NodeAssert.deepEqual(firstEvent.value.payload.answers, {
        scope: [],
      });
    }),
  );

  it.effect("maps windowsSandbox/setupCompleted to session state and warning on failure", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const eventsFiber = yield* Stream.runCollect(Stream.take(adapter.streamEvents, 2)).pipe(
        Effect.forkChild,
      );

      const event: ProviderEvent = {
        id: asEventId("evt-windows-sandbox-failed"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "windowsSandbox/setupCompleted",
        message: "Sandbox setup failed",
        payload: {
          mode: "unelevated",
          success: false,
          error: "unsupported environment",
        },
      };

      yield* runtime.emit(event);
      const events = Array.from(yield* Fiber.join(eventsFiber));

      NodeAssert.equal(events.length, 2);

      const firstEvent = events[0];
      const secondEvent = events[1];

      NodeAssert.equal(firstEvent?.type, "session.state.changed");
      if (firstEvent?.type === "session.state.changed") {
        NodeAssert.equal(firstEvent.payload.state, "error");
        NodeAssert.equal(firstEvent.payload.reason, "Sandbox setup failed");
      }

      NodeAssert.equal(secondEvent?.type, "runtime.warning");
      if (secondEvent?.type === "runtime.warning") {
        NodeAssert.equal(secondEvent.payload.message, "Sandbox setup failed");
      }
    }),
  );

  it.effect(
    "maps requestUserInput requests and answered notifications to canonical user-input events",
    () =>
      Effect.gen(function* () {
        const { adapter, runtime } = yield* startLifecycleRuntime();
        const eventsFiber = yield* Stream.runCollect(Stream.take(adapter.streamEvents, 2)).pipe(
          Effect.forkChild,
        );

        yield* runtime.emit({
          id: asEventId("evt-user-input-requested"),
          kind: "request",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "item/tool/requestUserInput",
          requestId: ApprovalRequestId.make("req-user-input-1"),
          payload: {
            itemId: "item-user-input-1",
            threadId: "thread-1",
            turnId: "turn-1",
            isBlocking: true,
            questions: [
              {
                id: "sandbox_mode",
                header: "Sandbox",
                question: "Which mode should be used?",
                options: [
                  {
                    label: "workspace-write",
                    description: "Allow workspace writes only",
                  },
                ],
              },
            ],
          },
        } satisfies ProviderEvent);
        yield* runtime.emit({
          id: asEventId("evt-user-input-resolved"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "item/tool/requestUserInput/answered",
          requestId: ApprovalRequestId.make("req-user-input-1"),
          payload: {
            answers: {
              sandbox_mode: {
                answers: ["workspace-write"],
              },
            },
          },
        } satisfies ProviderEvent);

        const events = Array.from(yield* Fiber.join(eventsFiber));
        NodeAssert.equal(events[0]?.type, "user-input.requested");
        if (events[0]?.type === "user-input.requested") {
          NodeAssert.equal(events[0].requestId, "req-user-input-1");
          NodeAssert.equal(events[0].payload.questions[0]?.id, "sandbox_mode");
          NodeAssert.equal(events[0].payload.questions[0]?.multiSelect, false);
        }

        NodeAssert.equal(events[1]?.type, "user-input.resolved");
        if (events[1]?.type === "user-input.resolved") {
          NodeAssert.equal(events[1].requestId, "req-user-input-1");
          NodeAssert.deepEqual(events[1].payload.answers, {
            sandbox_mode: "workspace-write",
          });
        }
      }),
  );

  it.effect(
    "preserves requestUserInput questions with free-text prompts or options lacking descriptions",
    () =>
      Effect.gen(function* () {
        const { adapter, runtime } = yield* startLifecycleRuntime();
        const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

        yield* runtime.emit({
          id: asEventId("evt-user-input-freetext"),
          kind: "request",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "item/tool/requestUserInput",
          requestId: ApprovalRequestId.make("req-user-input-2"),
          payload: {
            itemId: "item-user-input-2",
            threadId: "thread-1",
            turnId: "turn-1",
            isBlocking: true,
            questions: [
              {
                id: "release_name",
                header: "",
                question: "What should the release be named?",
                options: null,
              },
              {
                id: "channel",
                header: "Channel",
                question: "Which release channel?",
                options: [{ label: "Stable", description: "" }],
              },
            ],
          },
        } satisfies ProviderEvent);

        const firstEvent = yield* Fiber.join(firstEventFiber);
        NodeAssert.equal(firstEvent._tag, "Some");
        if (firstEvent._tag !== "Some" || firstEvent.value.type !== "user-input.requested") {
          return NodeAssert.fail("expected user-input.requested");
        }
        NodeAssert.deepEqual(firstEvent.value.payload.questions, [
          {
            id: "release_name",
            header: "Question",
            question: "What should the release be named?",
            options: [],
            multiSelect: false,
          },
          {
            id: "channel",
            header: "Channel",
            question: "Which release channel?",
            options: [{ label: "Stable", description: "Stable" }],
            multiSelect: false,
          },
        ]);
      }),
  );

  it.effect("unwraps Codex token usage payloads for context window events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-codex-thread-token-usage-updated"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "thread/tokenUsage/updated",
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          tokenUsage: {
            total: {
              inputTokens: 11_833,
              cachedInputTokens: 3456,
              outputTokens: 6,
              reasoningOutputTokens: 0,
              totalTokens: 11_839,
            },
            last: {
              inputTokens: 120,
              cachedInputTokens: 0,
              outputTokens: 6,
              reasoningOutputTokens: 0,
              totalTokens: 126,
            },
            modelContextWindow: 258_400,
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      NodeAssert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      NodeAssert.equal(firstEvent.value.type, "thread.token-usage.updated");
      if (firstEvent.value.type !== "thread.token-usage.updated") {
        return;
      }

      NodeAssert.deepEqual(firstEvent.value.payload.usage, {
        usedTokens: 126,
        totalProcessedTokens: 11_839,
        maxTokens: 258_400,
        inputTokens: 120,
        cachedInputTokens: 0,
        outputTokens: 6,
        reasoningOutputTokens: 0,
        lastUsedTokens: 126,
        lastInputTokens: 120,
        lastCachedInputTokens: 0,
        lastOutputTokens: 6,
        lastReasoningOutputTokens: 0,
        compactsAutomatically: true,
      });
    }),
  );
});

const scopedLifecycleRuntimeFactory = makeScopedRuntimeFactory();
const scopedLifecycleLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({});
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: scopedLifecycleRuntimeFactory.factory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

scopedLifecycleLayer("CodexAdapterLive scoped lifecycle", (it) => {
  it.effect("closes the externally owned session scope on stopSession", () =>
    Effect.gen(function* () {
      scopedLifecycleRuntimeFactory.releasedThreadIds.length = 0;
      const adapter = yield* CodexAdapter;

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-stop"),
        runtimeMode: "full-access",
      });

      const runtime = scopedLifecycleRuntimeFactory.lastRuntime;
      NodeAssert.ok(runtime);

      yield* adapter.stopSession(asThreadId("thread-stop"));

      NodeAssert.equal(runtime.closeImpl.mock.calls.length, 1);
      NodeAssert.deepStrictEqual(scopedLifecycleRuntimeFactory.releasedThreadIds, [
        asThreadId("thread-stop"),
      ]);
      NodeAssert.equal(yield* adapter.hasSession(asThreadId("thread-stop")), false);
    }),
  );
});

const scopedFailureRuntimeFactory = makeScopedRuntimeFactory({ failConstruction: true });
const scopedFailureLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({});
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: scopedFailureRuntimeFactory.factory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

scopedFailureLayer("CodexAdapterLive scoped startup failure", (it) => {
  it.effect("closes the externally owned session scope when startSession fails", () =>
    Effect.gen(function* () {
      scopedFailureRuntimeFactory.releasedThreadIds.length = 0;
      const adapter = yield* CodexAdapter;

      const result = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-fail"),
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      NodeAssert.equal(result._tag, "Failure");
      NodeAssert.equal(result.failure._tag, "ProviderAdapterProcessError");
      NodeAssert.deepStrictEqual(scopedFailureRuntimeFactory.releasedThreadIds, [
        asThreadId("thread-fail"),
      ]);
      NodeAssert.equal(yield* adapter.hasSession(asThreadId("thread-fail")), false);
    }),
  );
});

const scopedStartTimeoutRuntimeFactory = makeScopedRuntimeFactory({ failStart: true });
const scopedStartTimeoutLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({});
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: scopedStartTimeoutRuntimeFactory.factory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

scopedStartTimeoutLayer("CodexAdapterLive scoped startup timeout", (it) => {
  it.effect("reaps the app-server scope when thread/resume times out", () =>
    Effect.gen(function* () {
      scopedStartTimeoutRuntimeFactory.releasedThreadIds.length = 0;
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("thread-start-timeout");

      const result = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId,
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      NodeAssert.equal(result._tag, "Failure");
      NodeAssert.equal(result.failure._tag, "ProviderAdapterRequestError");
      if (result.failure._tag === "ProviderAdapterRequestError") {
        NodeAssert.equal(result.failure.failureKind, "local-control-timeout");
        NodeAssert.equal(result.failure.method, "thread/resume");
      }
      NodeAssert.equal(
        scopedStartTimeoutRuntimeFactory.lastRuntime?.closeImpl.mock.calls.length,
        1,
      );
      NodeAssert.deepStrictEqual(scopedStartTimeoutRuntimeFactory.releasedThreadIds, [threadId]);
      NodeAssert.equal(yield* adapter.hasSession(threadId), false);
    }),
  );
});

it.effect("does not publish the exit of a failed resume into its fresh replacement", () =>
  Effect.gen(function* () {
    const runtimes: FakeCodexRuntime[] = [];
    const adapter = yield* makeCodexAdapter(decodeCodexSettings({}), {
      makeRuntime: (options) => {
        const runtime = new FakeCodexRuntime(options);
        if (runtimes.length === 0) {
          runtime.start = () =>
            runtime
              .emit({
                id: asEventId("failed-resume-exit"),
                kind: "session",
                method: "session/closed",
                threadId: options.threadId,
                provider: ProviderDriverKind.make("codex"),
                createdAt: "2026-01-01T00:00:00.000Z",
              })
              .pipe(
                Effect.andThen(
                  Effect.fail(
                    new CodexErrors.CodexAppServerRequestTimeoutError({
                      method: "thread/resume",
                      requestId: "failed-resume",
                      timeoutMillis: 90_000,
                    }),
                  ),
                ),
              );
        }
        runtimes.push(runtime);
        return Effect.succeed(runtime);
      },
    });
    const observed = yield* adapter.streamEvents.pipe(
      Stream.takeUntil((event) => event.type === "session.started"),
      Stream.runCollect,
      Effect.forkChild,
    );
    const input = {
      threadId: asThreadId("failed-resume-fresh"),
      provider: ProviderDriverKind.make("codex"),
      runtimeMode: "full-access" as const,
    };
    NodeAssert.equal((yield* adapter.startSession(input).pipe(Effect.result))._tag, "Failure");
    yield* adapter.startSession(input);
    yield* runtimes[1]!.emit({
      id: asEventId("fresh-session-started"),
      kind: "session",
      method: "session/started",
      threadId: input.threadId,
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    const events = yield* Fiber.join(observed);
    NodeAssert.deepEqual(
      events.map((event) => event.type),
      ["session.started"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), process.cwd()),
        ServerSettingsService.layerTest(),
        providerSessionDirectoryTestLayer,
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.effect("flushes managed native logs when the adapter layer shuts down", () =>
  Effect.gen(function* () {
    const tempDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3-codex-adapter-native-log-"),
    );
    const basePath = NodePath.join(tempDir, "provider-native.ndjson");
    const runtimeFactory = makeRuntimeFactory();
    const scope = yield* Scope.make("sequential");
    let scopeClosed = false;

    try {
      const layer = Layer.effect(
        CodexAdapter,
        Effect.gen(function* () {
          const codexConfig = decodeCodexSettings({});
          return yield* makeCodexAdapter(codexConfig, {
            makeRuntime: runtimeFactory.factory,
            nativeEventLogPath: basePath,
          });
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      const context = yield* Layer.buildWithScope(layer, scope);
      const adapter = yield* Effect.service(CodexAdapter).pipe(Effect.provide(context));

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-logger"),
        runtimeMode: "full-access",
      });

      const runtime = runtimeFactory.lastRuntime;
      NodeAssert.ok(runtime);

      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      yield* runtime.emit({
        id: asEventId("evt-native-log"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-logger"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "process/stderr",
        message: "native flush test",
      } satisfies ProviderEvent);
      yield* Fiber.join(firstEventFiber);

      yield* Scope.close(scope, Exit.void);
      scopeClosed = true;

      const threadLogPath = NodePath.join(tempDir, "provider-native.thread-logger.log");
      NodeAssert.equal(NodeFS.existsSync(threadLogPath), true);
      const contents = NodeFS.readFileSync(threadLogPath, "utf8");
      NodeAssert.match(contents, /NTIVE: .*"message":"native flush test"/);
    } finally {
      if (!scopeClosed) {
        yield* Scope.close(scope, Exit.void);
      }
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  }),
);
