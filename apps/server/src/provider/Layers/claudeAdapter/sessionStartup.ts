/**
 * Session startup, interactive permission/elicitation callbacks, prompt stream
 * wiring, and fork materialization for the Claude Agent adapter.
 *
 * @module claudeAdapter/sessionStartup
 */
import { type ApprovalRequestId, type ProviderSession } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";

import { EMPTY_CLAUDE_USAGE_LEDGER } from "../../claudeTurnUsage.ts";
import { ProviderAdapterRequestError, ProviderAdapterValidationError } from "../../Errors.ts";
import { type ClaudeAdapterShape } from "../../Services/ClaudeAdapter.ts";
import { type ClaudeTokenOptimizerState } from "../ClaudeTokenOptimizerProxy.ts";
import { type ClaudeTaskState, type ToolInFlight } from "../ClaudeToolClassification.ts";
import { isUuid, readClaudeResumeState } from "./messageHelpers.ts";
import type { ClaudeAdapterRuntime } from "./sessionRuntime.ts";
import { makeClaudeInteractiveCallbacks } from "./sessionStartup/interactiveCallbacks.ts";
import { launchClaudeQueryRuntime, makeClaudePromptStream } from "./sessionStartup/queryLaunch.ts";
import type { ClaudeStreamEventHandlers } from "./streamEventHandlers.ts";
import {
  type ClaudeSessionContext,
  type PendingApproval,
  type PendingUserInput,
  PROVIDER,
} from "./types.ts";

export function makeClaudeSessionStartup(
  runtime: ClaudeAdapterRuntime,
  streamHandlers: ClaudeStreamEventHandlers,
) {
  const {
    boundInstanceId,
    materializeFork,
    sessions,
    nowIso,
    randomUUIDv4,
    makeEventStamp,
    offerRuntimeEvent,
    handleStreamExit,
    stopSessionInternal,
  } = runtime;
  const { runSdkStream } = streamHandlers;

  const startSession: ClaudeAdapterShape["startSession"] = Effect.fn("startSession")(
    function* (input) {
      if (input.provider !== undefined && input.provider !== PROVIDER) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startSession",
          issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
        });
      }

      const existingContext = sessions.get(input.threadId);
      if (existingContext) {
        yield* Effect.logWarning("claude.session.replacing", {
          threadId: input.threadId,
          existingSessionStatus: existingContext.session.status,
          reason: "startSession called with existing active session",
        });
        yield* stopSessionInternal(existingContext, {
          emitExitEvent: false,
        }).pipe(
          // Replacement cleanup is best-effort: never block the new session on
          // either typed failures or unexpected defects from tearing down the old one.
          Effect.catchCause((cause) =>
            Effect.logWarning("claude.session.replace.stop-failed", {
              threadId: input.threadId,
              cause,
            }),
          ),
        );
      }

      const startedAt = yield* nowIso;
      const resumeState = readClaudeResumeState(input.resumeCursor);
      const threadId = input.threadId;
      const existingResumeSessionId = resumeState?.resume;
      const newSessionId = existingResumeSessionId === undefined ? yield* randomUUIDv4 : undefined;
      const missingResumeFallbackSessionId =
        existingResumeSessionId === undefined ? undefined : yield* randomUUIDv4;

      const runtimeContext = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(runtimeContext);
      const runPromise = Effect.runPromiseWith(runtimeContext);

      const contextRef = yield* Ref.make<ClaudeSessionContext | undefined>(undefined);
      const { promptQueue, prompt } = yield* makeClaudePromptStream({
        runtime,
        threadId,
        contextRef,
      });

      const pendingApprovals = new Map<ApprovalRequestId, PendingApproval>();
      const pendingUserInputs = new Map<ApprovalRequestId, PendingUserInput>();
      const inFlightTools = new Map<number, ToolInFlight>();
      const claudeTasks = new Map<string, ClaudeTaskState>();

      const tokenOptimizerState: ClaudeTokenOptimizerState = {
        enabled: input.tokenOptimizerEnabled === true,
        activeTurnId: undefined,
      };

      const { canUseTool, onElicitation } = makeClaudeInteractiveCallbacks({
        runtime,
        runtimeMode: input.runtimeMode,
        contextRef,
        pendingApprovals,
        pendingUserInputs,
        runFork,
        runPromise,
      });

      const {
        queryRuntime,
        spawnedProcess,
        mcpProxy,
        tokenOptimizerProxy,
        modelSelection,
        apiModelId,
        effectiveEffort,
        fastMode,
        permissionMode,
        initialContextWindow,
        autoCompactionBaseWindow,
        autoEffort,
        effectiveSessionId,
        effectiveResumeSessionAt,
      } = yield* launchClaudeQueryRuntime({
        runtime,
        input,
        threadId,
        resumeState,
        existingResumeSessionId,
        newSessionId,
        missingResumeFallbackSessionId,
        prompt,
        canUseTool,
        onElicitation,
        contextRef,
        tokenOptimizerState,
        runPromise,
      });

      const session: ProviderSession = {
        threadId,
        provider: PROVIDER,
        providerInstanceId: boundInstanceId,
        status: "ready",
        runtimeMode: input.runtimeMode,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(modelSelection?.model ? { model: modelSelection.model } : {}),
        ...(threadId ? { threadId } : {}),
        resumeCursor: {
          ...(threadId ? { threadId } : {}),
          ...(effectiveSessionId ? { resume: effectiveSessionId } : {}),
          ...(effectiveResumeSessionAt ? { resumeSessionAt: effectiveResumeSessionAt } : {}),
          turnCount: resumeState?.turnCount ?? 0,
          ...(autoEffort ? { effort: autoEffort.workLevel } : {}),
        },
        createdAt: startedAt,
        updatedAt: startedAt,
      };

      const context: ClaudeSessionContext = {
        session,
        promptQueue,
        pendingPromptAcceptances: new Set(),
        query: queryRuntime,
        spawnedProcess,
        mcpProxy,
        tokenOptimizerProxy,
        tokenOptimizerState,
        streamFiber: undefined,
        startedAt,
        basePermissionMode: permissionMode,
        currentApiModelId: apiModelId,
        resumeSessionId: effectiveSessionId,
        pendingApprovals,
        pendingUserInputs,
        turns: [],
        inFlightTools,
        monitorToolUseIds: new Set(),
        activeBackgroundTaskIds: new Set(),
        activeBackgroundTaskStartedAtMs: new Map(),
        activeBackgroundTaskDescriptions: new Map(),
        activeMonitorTaskIds: new Set(),
        seenInBackgroundTaskRoster: new Set(),
        subagentTasks: new Map(),
        claudeTasks,
        autoEffort,
        compactionStep: undefined,
        promptCacheTtlMs: undefined,
        lastRequestAtMs: undefined,
        turnState: undefined,
        lastKnownContextWindow: initialContextWindow,
        autoCompactionBaseWindow,
        lastKnownTokenUsage: undefined,
        lastKnownTotalProcessedTokens: undefined,
        usageLedger: existingResumeSessionId === undefined ? EMPTY_CLAUDE_USAGE_LEDGER : undefined,
        lastAssistantUuid: effectiveResumeSessionAt,
        lastThreadStartedId: undefined,
        lastApiError: undefined,
        lastOverloadRetry: undefined,
        pendingContextRecovery: undefined,
        stopped: false,
      };
      yield* Ref.set(contextRef, context);
      sessions.set(threadId, context);

      const sessionStartedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.started",
        eventId: sessionStartedStamp.eventId,
        provider: PROVIDER,
        createdAt: sessionStartedStamp.createdAt,
        threadId,
        payload: input.resumeCursor !== undefined ? { resume: input.resumeCursor } : {},
        providerRefs: {},
      });

      const configuredStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.configured",
        eventId: configuredStamp.eventId,
        provider: PROVIDER,
        createdAt: configuredStamp.createdAt,
        threadId,
        payload: {
          config: {
            ...(apiModelId ? { model: apiModelId } : {}),
            ...(input.cwd ? { cwd: input.cwd } : {}),
            ...(effectiveEffort ? { effort: effectiveEffort } : {}),
            ...(permissionMode ? { permissionMode } : {}),
            ...(fastMode !== undefined ? { fastMode } : {}),
          },
        },
        providerRefs: {},
      });

      const readyStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.state.changed",
        eventId: readyStamp.eventId,
        provider: PROVIDER,
        createdAt: readyStamp.createdAt,
        threadId,
        payload: {
          state: "ready",
        },
        providerRefs: {},
      });

      let streamFiber: Fiber.Fiber<void, never>;
      streamFiber = runFork(
        Effect.exit(runSdkStream(context)).pipe(
          Effect.flatMap((exit) => {
            if (context.stopped) {
              return Effect.void;
            }
            if (context.streamFiber === streamFiber) {
              context.streamFiber = undefined;
            }
            return handleStreamExit(context, exit).pipe(
              Effect.catch((cause) =>
                Effect.logError("Failed to close Claude runtime stream.", { cause }),
              ),
            );
          }),
        ),
      );
      context.streamFiber = streamFiber;
      streamFiber.addObserver(() => {
        if (context.streamFiber === streamFiber) {
          context.streamFiber = undefined;
        }
      });

      return {
        ...session,
      };
    },
  );

  const forkSession: NonNullable<ClaudeAdapterShape["forkSession"]> = Effect.fn("forkSession")(
    function* (input) {
      if (input.providerInstanceId !== boundInstanceId) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "forkSession",
          issue: `Expected provider instance '${boundInstanceId}' but received '${input.providerInstanceId}'.`,
        });
      }

      const resumeState = readClaudeResumeState(input.sourceResumeCursor);
      if (resumeState?.resume === undefined) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "forkSession",
          issue: `Cannot fork thread '${input.sourceThreadId}' without a durable Claude session id.`,
        });
      }

      const sourceSessionId = resumeState.resume;
      const forked = yield* Effect.tryPromise({
        // Claude files a conversation under the directory it started in. A chat
        // whose directory changed since keeps its conversation filed under the
        // old one, so a miss in the current directory looks everywhere.
        try: () =>
          input.cwd
            ? materializeFork(sourceSessionId, { dir: input.cwd }).catch(() =>
                materializeFork(sourceSessionId),
              )
            : materializeFork(sourceSessionId),
        catch: (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "session/fork",
            detail: `Failed to materialize Claude fork '${input.targetThreadId}' from '${input.sourceThreadId}'.`,
            cause,
          }),
      });
      if (!isUuid(forked.sessionId)) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "forkSession",
          issue: "Claude returned an invalid session id for the materialized fork.",
        });
      }

      const createdAt = yield* nowIso;
      return {
        threadId: input.targetThreadId,
        provider: PROVIDER,
        providerInstanceId: boundInstanceId,
        status: "closed",
        runtimeMode: input.runtimeMode,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.modelSelection?.model ? { model: input.modelSelection.model } : {}),
        resumeCursor: {
          threadId: input.targetThreadId,
          resume: forked.sessionId,
          turnCount: resumeState.turnCount ?? 0,
          ...(resumeState.effort !== undefined ? { effort: resumeState.effort } : {}),
        },
        createdAt,
        updatedAt: createdAt,
      } satisfies ProviderSession;
    },
  );

  return {
    startSession,
    forkSession,
  };
}

export type ClaudeSessionStartup = ReturnType<typeof makeClaudeSessionStartup>;
