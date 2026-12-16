import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  SharedBackendPoolId,
  ThreadId,
  TurnId,
  type ModelSelection,
  type ProviderRuntimeEvent,
  type ProviderSendTurnInput,
  type ProviderSession,
  type ProviderSessionStartInput,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";
import type { ProviderAdapterError } from "../Errors.ts";
import type { ProviderInstance } from "../ProviderDriver.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import * as SessionAgentContext from "../sessionAgentContext.ts";
import {
  callPoolMcpTool,
  makeSharedBackendPoolTestLayer,
} from "../testUtils/sharedBackendPoolHarness.ts";
import {
  makeAdapterSharedBackendHostFactory,
  SHARED_BACKEND_RULES_REMINDER,
  SHARED_BACKEND_UNANSWERABLE_QUESTION,
  sharedBackendSubagentToolsFor,
} from "./AdapterSharedBackendHost.ts";
import {
  deliverSharedBackendHostEvent,
  isSharedBackendHostThreadId,
  readSharedBackendHostProfile,
} from "./hostThreads.ts";
import { SharedBackendPoolManager } from "./SharedBackendPoolManager.ts";
import type { SharedBackendHostStartInput, SharedBackendHostUsage } from "./types.ts";

interface DriverCase {
  readonly driver: string;
  readonly sessionAgentContext?: "session-start" | "every-turn";
  readonly nativeHostTools: boolean;
}

/** Each built-in driver the adapter host serves, with its adapter's prompt capabilities. */
const DRIVER_CASES: ReadonlyArray<DriverCase> = [
  { driver: "claudeAgent", sessionAgentContext: "session-start", nativeHostTools: true },
  { driver: "codex", sessionAgentContext: "every-turn", nativeHostTools: true },
  { driver: "cursor", nativeHostTools: false },
  { driver: "grok", nativeHostTools: false },
  { driver: "opencode", nativeHostTools: false },
  { driver: "deepcode", nativeHostTools: false },
  { driver: "muse", nativeHostTools: false },
  { driver: "kimi", nativeHostTools: false },
];

const SHELL_INSTRUCTIONS =
  "[Shared Backend pool tools] run the pool client [/Shared Backend pool tools]";

interface TurnContext {
  readonly input: ProviderSendTurnInput;
  readonly turnId: TurnId;
  readonly emit: (event: ProviderRuntimeEvent) => Effect.Effect<void>;
}

interface FakeAdapterOptions {
  readonly driverKind: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly sessionAgentContext?: "session-start" | "every-turn" | undefined;
  readonly nativeHostTools: boolean;
  readonly onTurn: (context: TurnContext) => Effect.Effect<void>;
}

/**
 * An adapter whose turns run `onTurn` in the background. Its events go through
 * `deliverSharedBackendHostEvent`, the same diversion ProviderService applies
 * to a host thread's events.
 */
function makeFakeAdapter(options: FakeAdapterOptions) {
  const started: ProviderSessionStartInput[] = [];
  const sent: ProviderSendTurnInput[] = [];
  const stopped: ThreadId[] = [];
  const interrupted: ThreadId[] = [];
  const approvals: Array<{ requestId: string; decision: string }> = [];
  const answers: Array<Record<string, unknown>> = [];
  let turnSequence = 0;
  let eventSequence = 0;

  const event = <T extends ProviderRuntimeEvent["type"]>(
    threadId: ThreadId,
    turnId: TurnId | undefined,
    type: T,
    payload: Extract<ProviderRuntimeEvent, { type: T }>["payload"],
    extra?: Partial<ProviderRuntimeEvent>,
  ): ProviderRuntimeEvent =>
    ({
      eventId: EventId.make(`fake-${options.driverKind}-${++eventSequence}`),
      provider: options.driverKind,
      providerInstanceId: options.instanceId,
      threadId,
      ...(turnId !== undefined ? { turnId } : {}),
      createdAt: "2026-12-16T12:00:00.000Z",
      type,
      payload,
      ...extra,
    }) as ProviderRuntimeEvent;

  const emit = (value: ProviderRuntimeEvent) =>
    deliverSharedBackendHostEvent(value).pipe(Effect.asVoid);

  const adapter = {
    provider: options.driverKind,
    capabilities: {
      sessionModelSwitch: "in-session",
      ...(options.sessionAgentContext !== undefined
        ? { sessionAgentContext: options.sessionAgentContext }
        : {}),
      ...(options.nativeHostTools ? { nativeHostTools: true } : {}),
    },
    startSession: (input: ProviderSessionStartInput) =>
      Effect.sync((): ProviderSession => {
        started.push(input);
        return {
          provider: options.driverKind,
          providerInstanceId: options.instanceId,
          status: "ready",
          runtimeMode: input.runtimeMode,
          threadId: input.threadId,
          ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
          createdAt: "2026-12-16T12:00:00.000Z",
          updatedAt: "2026-12-16T12:00:00.000Z",
        };
      }),
    sendTurn: (input: ProviderSendTurnInput) =>
      Effect.gen(function* () {
        sent.push(input);
        const turnId = TurnId.make(`fake-turn-${++turnSequence}`);
        yield* options.onTurn({ input, turnId, emit }).pipe(Effect.forkDetach);
        return { threadId: input.threadId, turnId };
      }),
    interruptTurn: (threadId: ThreadId) =>
      Effect.sync(() => {
        interrupted.push(threadId);
      }),
    respondToRequest: (_threadId: ThreadId, requestId: string, decision: string) =>
      Effect.sync(() => {
        approvals.push({ requestId, decision });
      }),
    respondToUserInput: (_threadId: ThreadId, _requestId: string, value: Record<string, unknown>) =>
      Effect.sync(() => {
        answers.push(value);
      }),
    stopSession: (threadId: ThreadId) =>
      Effect.sync(() => {
        stopped.push(threadId);
      }),
    listSessions: () => Effect.succeed([]),
    hasSession: () => Effect.succeed(true),
    readThread: () => Effect.die("unused"),
    rollbackThread: () => Effect.die("unused"),
    stopAll: () => Effect.void,
    streamEvents: Stream.empty,
  } as unknown as ProviderAdapterShape<ProviderAdapterError>;

  const instance = {
    instanceId: options.instanceId,
    driverKind: options.driverKind,
    enabled: true,
    adapter,
  } as unknown as ProviderInstance;

  return { adapter, instance, started, sent, stopped, interrupted, approvals, answers, event };
}

const poolId = SharedBackendPoolId.make("pool-acme-test");

function makeStartInput(
  driverKind: ProviderDriverKind,
  instanceId: ProviderInstanceId,
  overrides: Partial<SharedBackendHostStartInput> = {},
): SharedBackendHostStartInput {
  return {
    poolId,
    instanceId,
    anchorCwd: "/Users/me/acme",
    allowedRoots: ["/Users/me/acme"],
    modelSelection: { instanceId, model: "test-model", options: [{ id: "effort", value: "high" }] },
    runtimeMode: "full-access",
    interactionMode: "default",
    mcpServer: {
      name: "t3-code",
      url: "http://127.0.0.1:19999/mcp",
      authorizationHeader: "Bearer pool-token",
    },
    mcpCredential: {
      environmentId: EnvironmentId.make("env-adapter-host-test"),
      threadId: ThreadId.make(`shared-backend-pool:${poolId}`),
      providerSessionId: "pool-provider-session",
      providerInstanceId: instanceId,
      endpoint: "http://127.0.0.1:19999/mcp",
      authorizationHeader: "Bearer pool-token",
      capabilities: new Set(["shared-backend-mux"]),
    },
    systemPromptAppend: "POOL RULES: never call sub-agents.",
    disableSubagents: true,
    ...overrides,
  };
}

describe("AdapterSharedBackendHost", () => {
  for (const testCase of DRIVER_CASES) {
    it.effect(`runs a ${testCase.driver} pool session through the provider's adapter`, () =>
      Effect.gen(function* () {
        const driverKind = ProviderDriverKind.make(testCase.driver);
        const instanceId = ProviderInstanceId.make(`${testCase.driver}-work`);
        const fake = makeFakeAdapter({
          driverKind,
          instanceId,
          sessionAgentContext: testCase.sessionAgentContext,
          nativeHostTools: testCase.nativeHostTools,
          onTurn: ({ input, turnId, emit }) =>
            Effect.gen(function* () {
              yield* emit(
                fake.event(input.threadId, turnId, "content.delta", {
                  streamKind: "assistant_text",
                  delta: "all threads done",
                }),
              );
              yield* emit(
                fake.event(input.threadId, turnId, "thread.token-usage.updated", {
                  usage: { usedTokens: 42_000, maxTokens: 200_000 },
                }),
              );
              yield* emit(
                fake.event(input.threadId, turnId, "turn.completed", {
                  state: "completed",
                  turnUsage: {
                    inputTokens: 1_000,
                    cachedInputTokens: 3_000,
                    cacheWriteTokens: 200,
                    outputTokens: 400,
                    reasoningTokens: 50,
                  },
                }),
              );
            }),
        });
        const usageReports: SharedBackendHostUsage[] = [];
        const createdBridges: string[] = [];
        const removedBridges: string[] = [];
        const factory = makeAdapterSharedBackendHostFactory({
          instanceId,
          driverKind,
          resolveInstance: Effect.succeed(fake.instance),
          createShellBridge: (config) =>
            Effect.sync(() => {
              createdBridges.push(config.threadId);
              return SHELL_INSTRUCTIONS;
            }),
          removeShellBridge: (config) =>
            Effect.sync(() => {
              removedBridges.push(config.threadId);
            }),
        });
        expect(factory.forbiddenSubagentTools).toEqual(sharedBackendSubagentToolsFor(driverKind));

        const host = yield* factory.start(
          makeStartInput(driverKind, instanceId, {
            onUsage: (usage) =>
              Effect.sync(() => {
                usageReports.push(usage);
              }),
          }),
        );

        // One provider session on a hidden host thread, anchored at the
        // project root rather than any chat's worktree.
        expect(fake.started).toHaveLength(1);
        const startInput = fake.started[0]!;
        const hostThreadId = startInput.threadId;
        expect(isSharedBackendHostThreadId(hostThreadId)).toBe(true);
        expect(startInput).toMatchObject({
          provider: driverKind,
          providerInstanceId: instanceId,
          cwd: "/Users/me/acme",
          runtimeMode: "full-access",
          resumeCursor: null,
          modelSelection: { instanceId, model: "test-model" },
        });

        // The pool's mux credential is the host thread's MCP session.
        const mcpSession = McpProviderSession.readMcpProviderSession(hostThreadId);
        expect(mcpSession?.authorizationHeader).toBe("Bearer pool-token");
        expect([...(mcpSession?.capabilities ?? [])]).toEqual(["shared-backend-mux"]);
        expect(mcpSession?.shellBridgeInstructions).toBe(
          testCase.nativeHostTools ? undefined : SHELL_INSTRUCTIONS,
        );
        expect(createdBridges).toHaveLength(testCase.nativeHostTools ? 0 : 1);
        expect(readSharedBackendHostProfile(hostThreadId)).toEqual({
          rules: "POOL RULES: never call sub-agents.",
          disallowedTools: sharedBackendSubagentToolsFor(driverKind),
        });
        expect(SessionAgentContext.readSessionAgentContext(hostThreadId)?.text).toBe(
          testCase.sessionAgentContext !== undefined
            ? "POOL RULES: never call sub-agents."
            : undefined,
        );

        const first = yield* host.sendPrompt("dispatch one");
        expect(first.stopReason).toBe("end_turn");
        expect(first.assistantText).toBe("all threads done");
        yield* host.sendPrompt("dispatch two");

        // Providers without session instructions get the rules, and providers
        // without native MCP the shell client, on the session's first dispatch;
        // later dispatches carry a one-line reminder instead.
        const firstInput = fake.sent[0]?.input ?? "";
        const secondInput = fake.sent[1]?.input ?? "";
        const rulesInDispatch = testCase.sessionAgentContext === undefined;
        expect(firstInput.startsWith("POOL RULES")).toBe(rulesInDispatch);
        expect(firstInput.includes(SHELL_INSTRUCTIONS)).toBe(!testCase.nativeHostTools);
        expect(secondInput.includes("POOL RULES")).toBe(false);
        expect(secondInput.includes(SHELL_INSTRUCTIONS)).toBe(false);
        expect(secondInput.startsWith(SHARED_BACKEND_RULES_REMINDER)).toBe(rulesInDispatch);
        expect(fake.sent[0]).toMatchObject({ threadId: hostThreadId, interactionMode: "default" });

        // Usage accumulates across turns and carries the model's window.
        expect(usageReports.at(-1)).toEqual({
          contextTokens: 42_000,
          contextLimitTokens: 200_000,
          inputTokens: 2_000,
          outputTokens: 800,
          cachedReadTokens: 6_000,
          cachedWriteTokens: 400,
          thoughtTokens: 100,
          cacheHitRate: 0.75,
        });

        yield* host.close;
        expect(fake.stopped).toEqual([hostThreadId]);
        expect(McpProviderSession.readMcpProviderSession(hostThreadId)).toBeUndefined();
        expect(readSharedBackendHostProfile(hostThreadId)).toBeUndefined();
        expect(SessionAgentContext.readSessionAgentContext(hostThreadId)).toBeUndefined();
        expect(removedBridges).toEqual(testCase.nativeHostTools ? [] : [hostThreadId]);
      }),
    );
  }

  it.effect("keeps provider failure text and only retries transient failures", () =>
    Effect.gen(function* () {
      const driverKind = ProviderDriverKind.make("claudeAgent");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const outcomes: Array<"usage-limit" | "transient" | "exit"> = [
        "usage-limit",
        "transient",
        "exit",
      ];
      const exits: string[] = [];
      const fake = makeFakeAdapter({
        driverKind,
        instanceId,
        nativeHostTools: true,
        onTurn: ({ input, turnId, emit }) => {
          const outcome = outcomes.shift();
          if (outcome === "exit") {
            return emit(
              fake.event(input.threadId, undefined, "session.exited", {
                reason: "Claude process exited.",
              }),
            );
          }
          return emit(
            fake.event(input.threadId, turnId, "turn.completed", {
              state: "failed",
              errorMessage:
                outcome === "usage-limit"
                  ? "You've hit your usage limit. Resets at 5pm."
                  : "Upstream overloaded.",
              ...(outcome === "transient" ? { failureKind: "retryable-upstream" as const } : {}),
            }),
          );
        },
      });
      const host = yield* makeAdapterSharedBackendHostFactory({
        instanceId,
        driverKind,
        resolveInstance: Effect.succeed(fake.instance),
      }).start(
        makeStartInput(driverKind, instanceId, {
          onUnexpectedExit: (detail) =>
            Effect.sync(() => {
              exits.push(detail);
            }),
        }),
      );

      const usageLimit = yield* host.sendPrompt("dispatch").pipe(Effect.flip);
      expect(usageLimit).toMatchObject({
        message: "You've hit your usage limit. Resets at 5pm.",
        retryable: false,
        code: "TURN_FAILED",
      });
      const transient = yield* host.sendPrompt("dispatch").pipe(Effect.flip);
      expect(transient).toMatchObject({ message: "Upstream overloaded.", retryable: true });
      const exited = yield* host.sendPrompt("dispatch").pipe(Effect.flip);
      expect(exited).toMatchObject({
        message: "Claude process exited.",
        retryable: true,
        code: "PROCESS_EXITED",
      });
      expect(exits).toEqual(["Claude process exited."]);
      // A host whose session exited refuses further prompts as retryable.
      const closed = yield* host.sendPrompt("dispatch").pipe(Effect.flip);
      expect(closed).toMatchObject({ retryable: true, code: "SESSION_CLOSED" });
      yield* host.close;
    }),
  );

  it.effect("answers approvals and questions itself and interrupts sub-agent calls", () =>
    Effect.gen(function* () {
      const driverKind = ProviderDriverKind.make("codex");
      const instanceId = ProviderInstanceId.make("codex");
      const forbidden: string[] = [];
      const fake = makeFakeAdapter({
        driverKind,
        instanceId,
        nativeHostTools: true,
        onTurn: ({ input, turnId, emit }) =>
          Effect.gen(function* () {
            yield* emit(
              fake.event(
                input.threadId,
                turnId,
                "request.opened",
                { requestType: "command_execution_approval", detail: "pnpm test" },
                { requestId: RuntimeRequestId.make("req-command") },
              ),
            );
            yield* emit(
              fake.event(
                input.threadId,
                turnId,
                "user-input.requested",
                {
                  questions: [
                    {
                      id: "q-branch",
                      header: "Branch",
                      question: "Which branch?",
                      options: [{ label: "main", description: "Main branch" }],
                      multiSelect: false,
                    },
                  ],
                },
                { requestId: RuntimeRequestId.make("req-question") },
              ),
            );
            yield* emit(
              fake.event(input.threadId, turnId, "item.started", {
                itemType: "collab_agent_tool_call",
                title: "spawn_agent",
              }),
            );
            yield* emit(
              fake.event(input.threadId, turnId, "turn.completed", { state: "interrupted" }),
            );
          }),
      });
      const host = yield* makeAdapterSharedBackendHostFactory({
        instanceId,
        driverKind,
        resolveInstance: Effect.succeed(fake.instance),
      }).start(
        makeStartInput(driverKind, instanceId, {
          onForbiddenToolAttempt: ({ toolName }) =>
            Effect.sync(() => {
              forbidden.push(toolName);
            }),
        }),
      );

      const result = yield* host.sendPrompt("dispatch");
      expect(result.stopReason).toBe("interrupted");
      expect(fake.approvals).toEqual([{ requestId: "req-command", decision: "acceptForSession" }]);
      expect(fake.answers).toEqual([{ "q-branch": SHARED_BACKEND_UNANSWERABLE_QUESTION }]);
      expect(forbidden).toEqual(["spawn_agent"]);
      expect(fake.interrupted).toHaveLength(1);
      yield* host.close;
    }),
  );

  it.effect("ends the session when its provider instance is rebuilt", () =>
    Effect.gen(function* () {
      const driverKind = ProviderDriverKind.make("opencode");
      const instanceId = ProviderInstanceId.make("opencode");
      const changes = yield* PubSub.unbounded<void>();
      const turnStarted = yield* Deferred.make<void>();
      const exits: string[] = [];
      const fake = makeFakeAdapter({
        driverKind,
        instanceId,
        nativeHostTools: false,
        onTurn: () => Deferred.succeed(turnStarted, undefined).pipe(Effect.asVoid),
      });
      const rebuilt = makeFakeAdapter({
        driverKind,
        instanceId,
        nativeHostTools: false,
        onTurn: () => Effect.void,
      });
      const current = yield* Ref.make(fake.instance);
      const host = yield* makeAdapterSharedBackendHostFactory({
        instanceId,
        driverKind,
        resolveInstance: Ref.get(current),
        subscribeInstanceChanges: PubSub.subscribe(changes),
      }).start(
        makeStartInput(driverKind, instanceId, {
          onUnexpectedExit: (detail) =>
            Effect.sync(() => {
              exits.push(detail);
            }),
        }),
      );

      const pending = yield* host.sendPrompt("dispatch").pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(turnStarted);
      // A settings change that keeps the same instance leaves the session alone.
      yield* PubSub.publish(changes, undefined);
      yield* Ref.set(current, rebuilt.instance);
      yield* PubSub.publish(changes, undefined);
      const failure = yield* Fiber.join(pending);
      expect(failure).toMatchObject({ retryable: true, code: "PROCESS_EXITED" });
      expect(exits).toHaveLength(1);
      yield* host.close;
    }),
  );
});

const PROJECT = ProjectId.make("project-acme");
const WORKTREES = {
  alpha: "/Users/me/.solla/worktrees/acme/wt-alpha",
  beta: "/Users/me/.solla/worktrees/acme/wt-beta",
} as const;

/**
 * A provider session that behaves like an agent obeying the pool rules: it
 * reads its MCP endpoint from the host thread's session, lists the admitted
 * threads, and completes each with an answer naming that thread's own
 * working directory. `gate` holds the work until a test releases it.
 */
function poolAgentTurn(gate: Ref.Ref<Deferred.Deferred<void> | null>, seen: Map<string, string>) {
  return (
    { input, turnId, emit }: TurnContext,
    event: ReturnType<typeof makeFakeAdapter>["event"],
  ) =>
    Effect.gen(function* () {
      const mcp = McpProviderSession.readMcpProviderSession(input.threadId);
      if (!mcp) return yield* Effect.die(new Error("host thread has no MCP session"));
      const endpoint = { url: mcp.endpoint, authorizationHeader: mcp.authorizationHeader };
      const waitFor = yield* Ref.get(gate);
      if (waitFor) yield* Deferred.await(waitFor);
      const listed = yield* callPoolMcpTool<{
        activeThreads: Array<{ threadId: string; workingDirectory: string }>;
      }>(endpoint, "mux_list_active_threads", {});
      for (const thread of listed.activeThreads) {
        seen.set(thread.threadId, thread.workingDirectory);
        // One model request per thread, reported as it happens.
        yield* emit(
          event(input.threadId, turnId, "thread.token-usage.updated", {
            usage: {
              usedTokens: 20_000,
              maxTokens: 400_000,
              lastInputTokens: 200,
              lastCachedInputTokens: 600,
              lastOutputTokens: 50,
            },
          }),
        );
        yield* callPoolMcpTool(endpoint, "mux_complete_thread", {
          threadId: thread.threadId,
          response: `Completed ${thread.threadId} in ${thread.workingDirectory}`,
        });
      }
      yield* emit(event(input.threadId, turnId, "turn.completed", { state: "completed" }));
    });
}

describe("Shared Backend pools on adapter-backed providers", () => {
  for (const testCase of DRIVER_CASES) {
    it.effect(
      `${testCase.driver}: admits, isolates per-thread worktrees, and drains on stop`,
      () => {
        const driverKind = ProviderDriverKind.make(testCase.driver);
        const instanceId = ProviderInstanceId.make(`${testCase.driver}-work`);
        const seen = new Map<string, string>();
        return Effect.gen(function* () {
          const gate = yield* Ref.make<Deferred.Deferred<void> | null>(null);
          const runTurn = poolAgentTurn(gate, seen);
          const fake: ReturnType<typeof makeFakeAdapter> = makeFakeAdapter({
            driverKind,
            instanceId,
            sessionAgentContext: testCase.sessionAgentContext,
            nativeHostTools: testCase.nativeHostTools,
            onTurn: (context) => runTurn(context, fake.event),
          });
          const modelSelection: ModelSelection = {
            instanceId,
            model: "shared-model",
            options: [{ id: "effort", value: "medium" }],
          };

          yield* Effect.gen(function* () {
            const settings = yield* ServerSettingsModule.ServerSettingsService;
            const poolManager = yield* SharedBackendPoolManager;
            yield* settings.updateSettings({
              chatMode: "shared-backend",
              sharedBackend: { maxActiveThreads: 1 },
            });
            const poolEvents: ProviderRuntimeEvent[] = [];
            const firstTwoCompleted = yield* Deferred.make<void>();
            yield* Stream.runForEach(poolManager.streamEvents, (poolEvent) =>
              Effect.gen(function* () {
                poolEvents.push(poolEvent);
                const completed = poolEvents.filter((e) => e.type === "turn.completed");
                if (completed.length >= 2) {
                  yield* Deferred.succeed(firstTwoCompleted, undefined);
                }
              }),
            ).pipe(Effect.forkScoped);
            yield* Effect.yieldNow;

            // A provider instance that is missing or in Auto mode stays dedicated.
            const route = (overrides: { instanceId?: ProviderInstanceId; auto?: boolean }) =>
              poolManager.evaluateRoute({
                threadId: ThreadId.make("thread-route"),
                instanceId: overrides.instanceId ?? instanceId,
                driverKind,
                runtimeMode: overrides.auto ? "auto" : "full-access",
                interactionMode: "default",
                modelSelection,
                projectId: PROJECT,
                projectWorkspaceRoot: "/Users/me/acme",
                worktreePath: null,
                branch: null,
                workingDirectory: "/Users/me/acme",
              });
            expect((yield* route({})).decision.eligible).toBe(true);
            expect(
              (yield* route({ instanceId: ProviderInstanceId.make("removed-login") })).decision,
            ).toMatchObject({ eligible: false, reason: "provider_unsupported" });
            expect((yield* route({ auto: true })).decision).toMatchObject({
              eligible: false,
              reason: "runtime_mode_isolated",
            });

            const submit = (threadId: string, worktree: string) =>
              poolManager.submitTurn({
                threadId: ThreadId.make(threadId),
                instanceId,
                driverKind,
                runtimeMode: "full-access",
                interactionMode: "default",
                modelSelection,
                projectId: PROJECT,
                projectWorkspaceRoot: "/Users/me/acme",
                worktreePath: worktree,
                branch: `feat/${threadId}`,
                workingDirectory: worktree,
                prompt: `Work in ${worktree}`,
              });

            // Admission: one slot, so the second chat queues behind the first.
            const firstGate = yield* Deferred.make<void>();
            yield* Ref.set(gate, firstGate);
            const alpha = yield* submit("thread-alpha", WORKTREES.alpha);
            const beta = yield* submit("thread-beta", WORKTREES.beta);
            expect(alpha.phase).toBe("active");
            expect(beta).toMatchObject({ phase: "queued", queuePosition: 1 });
            expect(beta.poolId).toBe(alpha.poolId);

            // Isolation: each chat keeps its own worktree as its session cwd
            // (checkpoints and diffs follow it); the provider session itself is
            // anchored at the project root.
            const virtual = yield* poolManager.listVirtualSessions();
            expect(virtual.find((s) => s.threadId === "thread-alpha")?.cwd).toBe(WORKTREES.alpha);
            expect(virtual.find((s) => s.threadId === "thread-beta")?.cwd).toBe(WORKTREES.beta);
            yield* Ref.set(gate, null);
            yield* Deferred.succeed(firstGate, undefined);

            expect(yield* Deferred.await(alpha.completion)).toEqual({
              status: "completed",
              response: `Completed thread-alpha in ${WORKTREES.alpha}`,
            });
            expect(yield* Deferred.await(beta.completion)).toEqual({
              status: "completed",
              response: `Completed thread-beta in ${WORKTREES.beta}`,
            });
            // Each chat is charged for its own request as it completes.
            yield* Deferred.await(firstTwoCompleted);
            for (const threadId of ["thread-alpha", "thread-beta"]) {
              const completed = poolEvents.find(
                (poolEvent) =>
                  poolEvent.threadId === threadId && poolEvent.type === "turn.completed",
              );
              expect(
                completed?.type === "turn.completed" ? completed.payload.turnUsage : undefined,
              ).toMatchObject({ inputTokens: 200, cachedInputTokens: 600, outputTokens: 50 });
            }
            expect(Object.fromEntries(seen)).toEqual({
              "thread-alpha": WORKTREES.alpha,
              "thread-beta": WORKTREES.beta,
            });
            expect(fake.started).toHaveLength(1);
            expect(fake.started[0]?.cwd).toBe("/Users/me/acme");
            expect(fake.started[0]?.modelSelection).toEqual(modelSelection);
            const hostThreadId = fake.started[0]!.threadId;

            // Drain & Stop: the active chat finishes, the queued one is
            // interrupted, then the provider session closes.
            const stopGate = yield* Deferred.make<void>();
            yield* Ref.set(gate, stopGate);
            const gamma = yield* submit("thread-gamma", WORKTREES.alpha);
            const delta = yield* submit("thread-delta", WORKTREES.beta);
            expect(delta.phase).toBe("queued");
            yield* poolManager.stopPool({ instanceId });
            expect(yield* Deferred.await(delta.completion)).toMatchObject({
              status: "interrupted",
            });
            expect(fake.stopped).toEqual([]);
            yield* Deferred.succeed(stopGate, undefined);
            expect(yield* Deferred.await(gamma.completion)).toEqual({
              status: "completed",
              response: `Completed thread-gamma in ${WORKTREES.alpha}`,
            });
            // The stopped pool closes its provider session once its last chat is done.
            yield* poolManager.awaitDrainingPools;
            expect(fake.stopped).toEqual([hostThreadId]);
            expect(McpProviderSession.readMcpProviderSession(hostThreadId)).toBeUndefined();
          }).pipe(
            Effect.scoped,
            Effect.provide(makeSharedBackendPoolTestLayer({ instances: [fake.instance] })),
          );
        });
      },
    );
  }
});
