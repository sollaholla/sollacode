/**
 * Shared Backend host that runs a pool's warm session through a provider's own
 * adapter (Claude, Codex, Cursor, Grok, OpenCode, Deep Code, Muse Code, Kimi).
 *
 * The pool's session is an ordinary adapter session on a hidden host thread
 * (`hostThreads.ts`), so it inherits everything the dedicated path already does
 * for that provider: the instance's binary, account home and environment,
 * model/effort mapping, MCP attachment (native or through the shell client) and
 * failure text. What changes for a pool:
 * - the thread's MCP credential is the pool's `shared-backend-mux` credential,
 * - the session instructions are the pool's rules (`hostThreads.ts` profile and
 *   `SessionAgentContext`; providers without session instructions get them on
 *   the first prompt),
 * - nobody watches the thread, so approvals and questions are answered here,
 * - a sub-agent tool call interrupts the dispatch (Claude also removes the
 *   tools natively through the profile).
 *
 * The session lives until the pool closes or rotates; an instance rebuild
 * (account switch, settings change) fails the in-flight dispatch as retryable
 * so the pool restarts it on the rebuilt adapter.
 *
 * @module provider/sharedBackend/AdapterSharedBackendHost
 */
import {
  ApprovalRequestId,
  ThreadId,
  type ProviderApprovalDecision,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderUserInputAnswers,
  type TurnId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import type { ProviderInstance } from "../ProviderDriver.ts";
import * as SessionAgentContext from "../sessionAgentContext.ts";
import {
  clearSharedBackendHostProfile,
  registerSharedBackendHostEventSink,
  SHARED_BACKEND_HOST_THREAD_PREFIX,
  setSharedBackendHostProfile,
} from "./hostThreads.ts";
import { isForbiddenSubagentToolName } from "./noSubagentHook.ts";
import {
  SharedBackendHostError,
  type SharedBackendHostStartInput,
  type SharedBackendHostUsage,
  type SharedBackendSessionHost,
  type SharedBackendSessionHostFactory,
} from "./types.ts";

const DEFAULT_PROMPT_TIMEOUT = Duration.minutes(30);

/**
 * Each provider's own sub-agent tool names. The pool's rules forbid them, the
 * host interrupts a dispatch that calls one, and Claude removes them from the
 * session. Every adapter also reports sub-agent calls as
 * `collab_agent_tool_call` items, which the host treats the same way.
 */
const SUBAGENT_TOOLS_BY_DRIVER: Readonly<Record<string, ReadonlyArray<string>>> = {
  claudeAgent: ["Task", "Agent"],
  codex: ["spawn_agent", "send_input", "resume_agent", "close_agent"],
  opencode: ["task"],
  kimi: ["Task", "CreateSubagent"],
  grok: ["task", "spawn_agent"],
  cursor: ["task"],
  muse: ["task", "spawn_agent"],
  deepcode: ["task", "spawn_agent"],
};

export function sharedBackendSubagentToolsFor(
  driverKind: ProviderDriverKind,
): ReadonlyArray<string> {
  return SUBAGENT_TOOLS_BY_DRIVER[driverKind] ?? [];
}

/** Answer given to a provider question on a pool session, where no person can reply. */
export const SHARED_BACKEND_UNANSWERABLE_QUESTION =
  "Nobody can answer questions inside a Shared Backend pool. Decide from the thread's own instructions, or say what you need from the person in that thread's mux_complete_thread response.";

export interface AdapterSharedBackendHostOptions {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  /** Current instance for this id, re-read at every host start so a rebuilt instance is picked up. */
  readonly resolveInstance: Effect.Effect<ProviderInstance | undefined>;
  /** Registry change notifications; a rebuilt instance ends the running host. */
  readonly subscribeInstanceChanges?:
    | Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>
    | undefined;
  /** Writes the session-scoped shell MCP client and returns its instructions. */
  readonly createShellBridge?:
    | ((config: McpProviderSession.McpProviderSessionConfig) => Effect.Effect<string | undefined>)
    | undefined;
  readonly removeShellBridge?:
    | ((config: McpProviderSession.McpProviderSessionConfig) => Effect.Effect<void>)
    | undefined;
  readonly promptTimeout?: Duration.Input | undefined;
}

interface InFlightPrompt {
  readonly deferred: Deferred.Deferred<
    { readonly stopReason: string; readonly assistantText: string },
    SharedBackendHostError
  >;
  turnId: TurnId | undefined;
  assistantText: string;
  lastRuntimeError: string | undefined;
}

function errorText(cause: unknown): string {
  if (cause && typeof cause === "object" && "message" in cause) {
    const message = (cause as { readonly message: unknown }).message;
    if (typeof message === "string" && message.trim().length > 0) return message.trim();
  }
  return String(cause);
}

function decisionFor(input: {
  readonly runtimeMode: SharedBackendHostStartInput["runtimeMode"];
  readonly interactionMode: SharedBackendHostStartInput["interactionMode"];
  readonly event: Extract<ProviderRuntimeEvent, { type: "request.opened" }>;
  readonly forbidden: boolean;
}): ProviderApprovalDecision {
  if (input.forbidden) return "decline";
  if (input.event.payload.requestType === "file_read_approval") return "accept";
  const unattended =
    (input.runtimeMode === "full-access" || input.runtimeMode === "auto") &&
    input.interactionMode !== "plan";
  return unattended ? "acceptForSession" : "decline";
}

function answersFor(
  event: Extract<ProviderRuntimeEvent, { type: "user-input.requested" }>,
): ProviderUserInputAnswers {
  return Object.fromEntries(
    event.payload.questions.map((question) => [question.id, SHARED_BACKEND_UNANSWERABLE_QUESTION]),
  );
}

/** Usage counters accumulated across a host session's turns. */
function makeUsageAccumulator() {
  let contextTokens: number | null = null;
  let contextLimitTokens: number | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedReadTokens = 0;
  let cachedWriteTokens = 0;
  let thoughtTokens = 0;
  const snapshot = (): SharedBackendHostUsage => {
    const denominator = inputTokens + cachedReadTokens;
    return {
      contextTokens,
      contextLimitTokens,
      inputTokens,
      outputTokens,
      cachedReadTokens,
      cachedWriteTokens,
      thoughtTokens,
      cacheHitRate: denominator > 0 ? cachedReadTokens / denominator : null,
    };
  };
  return {
    snapshot,
    /** Returns true when the event changed the counters. */
    apply(event: ProviderRuntimeEvent): boolean {
      if (event.type === "thread.token-usage.updated") {
        contextTokens = event.payload.usage.usedTokens;
        if (event.payload.usage.maxTokens !== undefined) {
          contextLimitTokens = event.payload.usage.maxTokens;
        }
        return true;
      }
      if (event.type === "turn.completed" && event.payload.turnUsage !== undefined) {
        const usage = event.payload.turnUsage;
        inputTokens += usage.inputTokens;
        outputTokens += usage.outputTokens;
        cachedReadTokens += usage.cachedInputTokens;
        cachedWriteTokens += usage.cacheWriteTokens;
        thoughtTokens += usage.reasoningTokens ?? 0;
        return true;
      }
      return false;
    },
  };
}

/** The tool name an item event reports, when it names one. */
function toolNameOf(event: ProviderRuntimeEvent): string | undefined {
  if (event.type !== "item.started" && event.type !== "item.updated") return undefined;
  return event.payload.title;
}

/**
 * Builds the host factory for one provider instance. The instance itself is
 * resolved again at every start, so a pool picks up account and settings
 * changes the next time its session starts.
 */
export function makeAdapterSharedBackendHostFactory(
  options: AdapterSharedBackendHostOptions,
): SharedBackendSessionHostFactory {
  const promptTimeout = options.promptTimeout ?? DEFAULT_PROMPT_TIMEOUT;
  const subagentTools = sharedBackendSubagentToolsFor(options.driverKind);
  const forbiddenNames = new Set(subagentTools);
  const isForbiddenTool = (name: string | undefined) =>
    name !== undefined && (forbiddenNames.has(name.trim()) || isForbiddenSubagentToolName(name));
  let hostSequence = 0;

  const hostError = (message: string, retryable: boolean, code: string, cause?: unknown) =>
    new SharedBackendHostError({
      driverKind: options.driverKind,
      message,
      retryable,
      code,
      ...(cause !== undefined ? { cause } : {}),
    });

  const start: SharedBackendSessionHostFactory["start"] = Effect.fn(
    "AdapterSharedBackendHost.start",
  )(function* (input) {
    const instance = yield* options.resolveInstance;
    if (instance === undefined || !instance.enabled) {
      return yield* hostError(
        `Provider instance '${options.instanceId}' is not available for Shared Backend.`,
        false,
        "INSTANCE_UNAVAILABLE",
      );
    }
    const adapter = instance.adapter;
    const threadId = ThreadId.make(
      `${SHARED_BACKEND_HOST_THREAD_PREFIX}${input.poolId}:host-${++hostSequence}`,
    );
    const hostScope = yield* Scope.make();
    const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const usage = makeUsageAccumulator();
    const sessionAgentDelivery = adapter.capabilities.sessionAgentContext;
    const nativeHostTools = adapter.capabilities.nativeHostTools === true;
    let inFlight: InFlightPrompt | undefined;
    let closed = false;
    let rulesDelivered = sessionAgentDelivery !== undefined;
    let shellInstructions: string | undefined;
    const mcpConfig: McpProviderSession.McpProviderSessionConfig = {
      ...input.mcpCredential,
      threadId,
    };

    const settle = (
      exit: Exit.Exit<
        { readonly stopReason: string; readonly assistantText: string },
        SharedBackendHostError
      >,
    ) => {
      const current = inFlight;
      inFlight = undefined;
      if (current) Deferred.doneUnsafe(current.deferred, exit);
    };

    const markExited = (detail: string) =>
      Effect.gen(function* () {
        if (closed) return;
        closed = true;
        yield* input.onUnexpectedExit?.(detail) ?? Effect.void;
        settle(Exit.fail(hostError(detail, true, "PROCESS_EXITED")));
      });

    const handleEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (usage.apply(event)) {
          yield* input.onUsage?.(usage.snapshot()) ?? Effect.void;
        }
        const current = inFlight;
        const ownTurn =
          current !== undefined &&
          (current.turnId === undefined ||
            event.turnId === undefined ||
            event.turnId === current.turnId);

        switch (event.type) {
          case "content.delta": {
            if (ownTurn && current && event.payload.streamKind === "assistant_text") {
              current.assistantText += event.payload.delta;
            }
            return;
          }
          case "item.started":
          case "item.updated": {
            const toolName = toolNameOf(event);
            const forbidden =
              input.disableSubagents &&
              (event.payload.itemType === "collab_agent_tool_call" || isForbiddenTool(toolName));
            if (!forbidden) return;
            yield* (
              input.onForbiddenToolAttempt?.({
                toolName: toolName ?? event.payload.itemType,
                denied: true,
              }) ?? Effect.void
            );
            yield* adapter.interruptTurn(threadId, event.turnId).pipe(Effect.ignore);
            return;
          }
          case "request.opened": {
            if (event.requestId === undefined) return;
            const decision = decisionFor({
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              event,
              forbidden: input.disableSubagents && isForbiddenTool(event.payload.detail),
            });
            yield* adapter
              .respondToRequest(threadId, ApprovalRequestId.make(event.requestId), decision)
              .pipe(Effect.ignore);
            return;
          }
          case "user-input.requested": {
            if (event.requestId === undefined) return;
            yield* adapter
              .respondToUserInput(
                threadId,
                ApprovalRequestId.make(event.requestId),
                answersFor(event),
              )
              .pipe(Effect.ignore);
            return;
          }
          case "runtime.error": {
            if (current) current.lastRuntimeError = event.payload.message;
            return;
          }
          case "turn.aborted": {
            if (ownTurn && current) {
              settle(
                Exit.succeed({ stopReason: "interrupted", assistantText: current.assistantText }),
              );
            }
            return;
          }
          case "turn.completed": {
            if (!ownTurn || !current) return;
            const { state } = event.payload;
            if (state === "failed") {
              const message =
                event.payload.errorMessage ??
                current.lastRuntimeError ??
                "The provider turn failed without a message.";
              settle(
                Exit.fail(
                  hostError(
                    message,
                    event.payload.failureKind === "retryable-upstream",
                    "TURN_FAILED",
                  ),
                ),
              );
              return;
            }
            settle(
              Exit.succeed({
                stopReason:
                  state === "completed" ? (event.payload.stopReason ?? "end_turn") : state,
                assistantText: current.assistantText,
              }),
            );
            return;
          }
          case "session.exited": {
            yield* markExited(
              event.payload.reason ?? "The Shared Backend provider session exited.",
            );
            return;
          }
          default:
            return;
        }
      });

    const cleanupRegistrations = Effect.sync(() => {
      McpProviderSession.clearMcpProviderSession(threadId);
      SessionAgentContext.clearSessionAgentContext(threadId);
      clearSharedBackendHostProfile(threadId);
    });

    const close: Effect.Effect<void> = Effect.uninterruptible(
      Effect.gen(function* () {
        const wasClosed = closed;
        closed = true;
        settle(Exit.fail(hostError("Shared Backend host closed.", true, "SESSION_CLOSED")));
        if (!wasClosed) {
          yield* adapter.stopSession(threadId).pipe(Effect.ignore);
        }
        yield* Scope.close(hostScope, Exit.void);
        yield* cleanupRegistrations;
        if (shellInstructions !== undefined) {
          yield* options.removeShellBridge?.(mcpConfig) ?? Effect.void;
        }
      }),
    ).pipe(Effect.withSpan("AdapterSharedBackendHost.close"));

    const startSession = Effect.gen(function* () {
      if (!nativeHostTools) {
        shellInstructions =
          options.createShellBridge === undefined
            ? undefined
            : yield* options.createShellBridge(mcpConfig);
      }
      McpProviderSession.setMcpProviderSession({
        ...mcpConfig,
        ...(shellInstructions !== undefined ? { shellBridgeInstructions: shellInstructions } : {}),
      });
      setSharedBackendHostProfile(threadId, {
        rules: input.systemPromptAppend,
        disallowedTools: input.disableSubagents ? subagentTools : [],
      });
      if (sessionAgentDelivery !== undefined) {
        SessionAgentContext.setSessionAgentContext(threadId, {
          kind: "agent",
          text: input.systemPromptAppend,
        });
      }

      const unregister = registerSharedBackendHostEventSink(threadId, (event) =>
        Queue.offer(events, event).pipe(Effect.asVoid),
      );
      yield* Scope.addFinalizer(hostScope, Effect.sync(unregister));
      yield* Stream.fromQueue(events).pipe(
        Stream.runForEach(handleEvent),
        Effect.forkIn(hostScope),
      );

      if (options.subscribeInstanceChanges !== undefined) {
        const changes = yield* options.subscribeInstanceChanges.pipe(
          Effect.provideService(Scope.Scope, hostScope),
        );
        yield* Effect.gen(function* () {
          while (true) {
            yield* PubSub.take(changes);
            const current = yield* options.resolveInstance;
            if (current !== instance) {
              yield* markExited(
                `Provider instance '${options.instanceId}' was rebuilt; restarting the Shared Backend session.`,
              );
              return;
            }
          }
        }).pipe(Effect.forkIn(hostScope));
      }

      yield* adapter
        .startSession({
          threadId,
          provider: options.driverKind,
          providerInstanceId: options.instanceId,
          cwd: input.anchorCwd,
          modelSelection: input.modelSelection,
          resumeCursor: null,
          runtimeMode: input.runtimeMode,
        })
        .pipe(
          Effect.mapError((cause) =>
            hostError(
              `Could not start the Shared Backend session: ${errorText(cause)}`,
              false,
              "START_FAILED",
              cause,
            ),
          ),
        );
    });

    yield* startSession.pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          closed = true;
          yield* adapter.stopSession(threadId).pipe(Effect.ignore);
          yield* Scope.close(hostScope, Exit.void);
          yield* cleanupRegistrations;
          if (shellInstructions !== undefined) {
            yield* options.removeShellBridge?.(mcpConfig) ?? Effect.void;
          }
        }),
      ),
    );

    const sendPrompt: SharedBackendSessionHost["sendPrompt"] = Effect.fn(
      "AdapterSharedBackendHost.sendPrompt",
    )(function* (text) {
      if (closed) {
        return yield* hostError("Shared Backend host is closed.", true, "SESSION_CLOSED");
      }
      const deferred = yield* Deferred.make<
        { readonly stopReason: string; readonly assistantText: string },
        SharedBackendHostError
      >();
      const prompt: InFlightPrompt = {
        deferred,
        turnId: undefined,
        assistantText: "",
        lastRuntimeError: undefined,
      };
      inFlight = prompt;
      const withRules = rulesDelivered ? text : `${input.systemPromptAppend}\n\n${text}`;
      const providerInput =
        shellInstructions !== undefined ? `${withRules}\n\n${shellInstructions}` : withRules;
      const started = yield* adapter
        .sendTurn({
          threadId,
          input: providerInput,
          modelSelection: input.modelSelection,
          interactionMode: input.interactionMode,
        })
        .pipe(
          Effect.mapError((cause) => hostError(errorText(cause), true, "SEND_FAILED", cause)),
          Effect.tapError(() =>
            Effect.sync(() => {
              if (inFlight === prompt) inFlight = undefined;
            }),
          ),
        );
      rulesDelivered = true;
      if (prompt.turnId === undefined) prompt.turnId = started.turnId;

      const result = yield* Deferred.await(deferred).pipe(
        Effect.timeoutOrElse({
          duration: promptTimeout,
          orElse: () =>
            Effect.gen(function* () {
              if (inFlight === prompt) inFlight = undefined;
              yield* adapter.interruptTurn(threadId, started.turnId).pipe(Effect.ignore);
              return yield* hostError(
                "The Shared Backend dispatch timed out.",
                true,
                "PROMPT_TIMEOUT",
              );
            }),
        }),
      );
      return { ...result, usage: usage.snapshot() };
    });

    const cancelTurn: SharedBackendSessionHost["cancelTurn"] = Effect.suspend(() =>
      closed ? Effect.void : adapter.interruptTurn(threadId, inFlight?.turnId),
    ).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("shared-backend.adapter-host.cancel-failed", {
              poolId: input.poolId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

    return {
      driverKind: options.driverKind,
      sessionId: threadId,
      pid: undefined,
      sendPrompt,
      cancelTurn,
      close,
    } satisfies SharedBackendSessionHost;
  });

  return {
    driverKind: options.driverKind,
    forbiddenSubagentTools: subagentTools,
    start,
  };
}
