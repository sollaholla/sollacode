/**
 * OpenCodeAdapter - Scoped live implementation for the OpenCode provider adapter.
 *
 * Coordinates OpenCode server sessions via `@opencode-ai/sdk/v2` behind the
 * generic provider adapter contract and emits canonical runtime events.
 *
 * @module OpenCodeAdapter
 */
import { type OpenCodeSettings, TurnId } from "@t3tools/contracts";
import { describeAutomaticAnswers } from "@t3tools/shared/agentModeAnswer";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { OPENCODE_SHELL_COMMAND_LIMIT_MS } from "../../mcp/toolWaits.ts";
import { collaborationModeInstructions } from "../collaborationMode.ts";
import {
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "../Errors.ts";
import { isOpenCodeDecisionModel } from "../opencodeModels.ts";
import {
  parseOpenCodeModelSlug,
  runOpenCodeSdk,
  toOpenCodeFileParts,
  toOpenCodePermissionReply,
  toOpenCodeQuestionAnswers,
} from "../opencodeRuntime.ts";
import { type OpenCodeAdapterShape } from "../Services/OpenCodeAdapter.ts";
import {
  OPENCODE_COMPACTION_TIMEOUT,
  type OpenCodeAdapterLiveOptions,
  type OpenCodeTurnSnapshot,
  PROVIDER,
  toRequestError,
} from "./opencodeAdapter/messageHelpers.ts";
import {
  makeOpenCodeAdapterRuntime,
  stopOpenCodeContext,
  updateProviderSession,
} from "./opencodeAdapter/sessionRuntime.ts";
import { makeOpenCodeSessionStartup } from "./opencodeAdapter/sessionStartup.ts";
import { makeOpenCodeStreamEventHandlers } from "./opencodeAdapter/streamEventHandlers.ts";

export {
  appendOpenCodeAssistantTextDelta,
  isOpenCodeNotFound,
  isOpenCodeRetryableUpstreamError,
  isSameOpenCodeDirectory,
  mergeOpenCodeAssistantText,
  type OpenCodeAdapterLiveOptions,
  openCodeBillingRefusalMessage,
  openCodeGatewayUpstreamStatus,
  openCodeOverloadRetryReason,
  sessionErrorMessage,
  unwrapOpenCodeErrorBody,
} from "./opencodeAdapter/messageHelpers.ts";

export function makeOpenCodeAdapter(
  openCodeSettings: OpenCodeSettings,
  options?: OpenCodeAdapterLiveOptions,
) {
  return Effect.gen(function* () {
    const runtime = yield* makeOpenCodeAdapterRuntime(openCodeSettings, options);
    const {
      boundInstanceId,
      serverConfig,
      managedNativeEventLogger,
      runtimeEvents,
      sessions,
      randomUUIDv4,
      buildEventBase,
      emit,
      ensureSession,
    } = runtime;

    // Layer-level finalizer: when the adapter layer shuts down, stop every
    // session. Each session's `Scope.close` tears down its spawned OpenCode
    // server (via the `ChildProcessSpawner` finalizer installed in
    // `startOpenCodeServerProcess`) and interrupts the forked event/exit
    // fibers. Consumers that can't reason about Effect scopes therefore
    // cannot leak OpenCode child processes by forgetting to call `stopAll`.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const contexts = [...sessions.values()];
        sessions.clear();
        // `ignoreCause` swallows both typed failures (none here) and defects
        // from throwing scope finalizers so a sibling's death can't interrupt
        // the remaining cleanups.
        yield* Effect.forEach(
          contexts,
          (context) => Effect.ignoreCause(stopOpenCodeContext(context)),
          { concurrency: "unbounded", discard: true },
        );
        // Close the logger AFTER session teardown so any final lifecycle
        // events emitted during shutdown still get written. `close` flushes
        // the `Logger.batched` window and closes each per-thread
        // `RotatingFileSink` handle owned by the logger's internal scope.
        if (managedNativeEventLogger !== undefined) {
          yield* managedNativeEventLogger.close();
        }
      }).pipe(Effect.ensuring(Queue.shutdown(runtimeEvents))),
    );

    const streamHandlers = makeOpenCodeStreamEventHandlers(runtime);
    const { startSession } = makeOpenCodeSessionStartup(runtime, streamHandlers);

    const sendTurn: OpenCodeAdapterShape["sendTurn"] = Effect.fn("sendTurn")(function* (input) {
      const context = yield* ensureSession(input.threadId);
      const exactLiveSteerError = () => {
        const target = input.liveSteerTarget;
        if (
          target === undefined ||
          (target.providerInstanceId === boundInstanceId &&
            sessions.get(input.threadId) === context &&
            !Ref.getUnsafe(context.stopped) &&
            context.session.status === "running" &&
            context.activeTurnId === target.activeTurnId)
        ) {
          return undefined;
        }
        return new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "turn/steer",
          detail: `Live steer target '${target.activeTurnId}' is no longer the active OpenCode turn for thread '${input.threadId}'.`,
        });
      };
      const initialLiveSteerError = exactLiveSteerError();
      if (initialLiveSteerError !== undefined) {
        return yield* initialLiveSteerError;
      }
      // A sendTurn while a turn is active is a steer: OpenCode queues the
      // prompt into the busy session and the work continues as one turn, so
      // the active turn id is reused instead of opening a new turn.
      const steeringTurnId = input.liveSteerTarget?.activeTurnId ?? context.activeTurnId;
      const turnId = steeringTurnId ?? TurnId.make(`opencode-turn-${yield* randomUUIDv4}`);
      const modelSelection =
        input.modelSelection ??
        (context.session.model
          ? { instanceId: boundInstanceId, model: context.session.model }
          : undefined);
      if (modelSelection !== undefined && modelSelection.instanceId !== boundInstanceId) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "sendTurn",
          issue: `OpenCode model selection is bound to instance '${modelSelection?.instanceId}', expected '${boundInstanceId}'.`,
        });
      }
      const parsedModel = parseOpenCodeModelSlug(modelSelection?.model);
      if (modelSelection && isOpenCodeDecisionModel(modelSelection.model)) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "sendTurn",
          issue:
            "Jev returns structured decisions and cannot run a coding conversation. Select a coding model and use the jev_decide tool for Jev Free.",
        });
      }
      if (!parsedModel) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "sendTurn",
          issue: "OpenCode model selection must use the 'provider/model' format.",
        });
      }

      const text = input.input?.trim();
      const fileParts = toOpenCodeFileParts({
        attachments: input.attachments,
        resolveAttachmentPath: (attachment) =>
          resolveAttachmentPath({
            attachmentsDir: serverConfig.attachmentsDir,
            attachment,
          }),
      });
      if ((!text || text.length === 0) && fileParts.length === 0) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "sendTurn",
          issue: "OpenCode turns require text input or at least one attachment.",
        });
      }

      const agent = getModelSelectionStringOptionValue(modelSelection, "agent");
      const variant = getModelSelectionStringOptionValue(modelSelection, "variant");

      if (steeringTurnId === undefined) {
        context.activeTurnId = turnId;
        context.activeAgent = agent ?? (input.interactionMode === "plan" ? "plan" : undefined);
        context.activeVariant = variant;
        yield* updateProviderSession(
          context,
          {
            status: "running",
            activeTurnId: turnId,
            model: modelSelection?.model ?? context.session.model,
          },
          { clearLastError: true },
        );
        yield* emit({
          ...(yield* buildEventBase({ threadId: input.threadId, turnId })),
          type: "turn.started",
          payload: {
            model: modelSelection?.model ?? context.session.model,
            ...(variant ? { effort: variant } : {}),
          },
        });
      }

      yield* runOpenCodeSdk("session.promptAsync", () =>
        (() => {
          // Check in the same synchronous callback that starts the SDK request.
          // No completed turn or successor may inherit a steer targeted at its
          // predecessor, even if provider events advanced during validation.
          const finalLiveSteerError = exactLiveSteerError();
          if (finalLiveSteerError !== undefined) throw finalLiveSteerError;
          const selectedAgent = agent ?? (input.interactionMode === "plan" ? "plan" : undefined);
          return context.client.session.promptAsync({
            sessionID: context.openCodeSessionId,
            model: parsedModel,
            ...(selectedAgent ? { agent: selectedAgent } : {}),
            ...(variant ? { variant } : {}),
            // OpenCode's plan agent keeps the turn read-only but knows nothing
            // of Solla's plan handoff; this asks for the `<proposed_plan>`
            // block that becomes the plan card with Implement.
            ...(input.interactionMode === "plan"
              ? { system: collaborationModeInstructions("plan") }
              : {}),
            parts: [...(text ? [{ type: "text" as const, text }] : []), ...fileParts],
          });
        })(),
      ).pipe(
        Effect.mapError(toRequestError),
        // On failure of a fresh turn: clear active-turn state, flip the
        // session back to ready with lastError set, emit turn.aborted, then
        // let the typed error propagate. We don't need to rebuild the error
        // here — `toRequestError` already produced the right shape. A failed
        // steer leaves the still-running original turn untouched.
        Effect.tapError((requestError) =>
          steeringTurnId !== undefined
            ? Effect.void
            : Effect.gen(function* () {
                context.activeTurnId = undefined;
                context.activeAgent = undefined;
                context.activeVariant = undefined;
                yield* updateProviderSession(
                  context,
                  {
                    status: "ready",
                    model: modelSelection?.model ?? context.session.model,
                    lastError: requestError.detail,
                  },
                  { clearActiveTurnId: true },
                );
                yield* emit({
                  ...(yield* buildEventBase({
                    threadId: input.threadId,
                    turnId,
                  })),
                  type: "turn.aborted",
                  payload: {
                    reason: requestError.detail,
                  },
                });
              }),
        ),
      );

      return {
        threadId: input.threadId,
        turnId,
        // Re-surface the durable cursor on every turn so the persisted binding
        // is refreshed alongside last-seen/runtime state (mirrors Grok/Codex).
        ...(context.session.resumeCursor !== undefined
          ? { resumeCursor: context.session.resumeCursor }
          : {}),
      };
    });

    const interruptTurn: OpenCodeAdapterShape["interruptTurn"] = Effect.fn("interruptTurn")(
      function* (threadId, turnId) {
        const context = yield* ensureSession(threadId);
        const interruptedTurnId = turnId ?? context.activeTurnId;
        if (!interruptedTurnId || interruptedTurnId !== context.activeTurnId) return;
        context.interruptingTurnId = interruptedTurnId;
        yield* runOpenCodeSdk("session.abort", () =>
          context.client.session.abort({ sessionID: context.openCodeSessionId }),
        ).pipe(
          Effect.mapError(toRequestError),
          Effect.ensuring(
            Effect.sync(() => {
              if (context.interruptingTurnId === interruptedTurnId)
                context.interruptingTurnId = undefined;
            }),
          ),
        );
        if (
          context.activeTurnId === interruptedTurnId &&
          context.interruptedTurnId !== interruptedTurnId
        ) {
          context.interruptedTurnId = interruptedTurnId;
          yield* emit({
            ...(yield* buildEventBase({
              threadId,
              turnId: interruptedTurnId,
            })),
            type: "turn.aborted",
            payload: {
              reason: "Interrupted by user.",
            },
          });
        }
      },
    );

    /**
     * OpenCode's native compaction: `session.summarize` folds the session's
     * messages into a summary the next request builds on, so the session and
     * its working memory survive a context overflow. Resolves false when
     * OpenCode declines or the summarize call itself fails (the same overflow
     * rejects a summarize request that still carries the oversized message).
     */
    const compactSessionHistory: NonNullable<OpenCodeAdapterShape["compactSessionHistory"]> =
      Effect.fn("compactSessionHistory")(function* (threadId) {
        const context = yield* ensureSession(threadId);
        const parsedModel = parseOpenCodeModelSlug(context.session.model);
        const result = yield* runOpenCodeSdk("session.summarize", () =>
          context.client.session.summarize({
            sessionID: context.openCodeSessionId,
            ...(parsedModel
              ? { providerID: parsedModel.providerID, modelID: parsedModel.modelID }
              : {}),
          }),
        ).pipe(Effect.timeoutOption(OPENCODE_COMPACTION_TIMEOUT), Effect.mapError(toRequestError));
        if (Option.isNone(result)) return false;
        const data: unknown = result.value.data;
        return data === true;
      });

    const respondToRequest: OpenCodeAdapterShape["respondToRequest"] = Effect.fn(
      "respondToRequest",
    )(function* (threadId, requestId, decision) {
      const context = yield* ensureSession(threadId);
      if (!context.pendingPermissions.has(requestId)) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "permission.reply",
          detail: `Unknown pending permission request: ${requestId}`,
        });
      }

      yield* runOpenCodeSdk("permission.reply", () =>
        context.client.permission.reply({
          requestID: requestId,
          reply: toOpenCodePermissionReply(decision),
        }),
      ).pipe(Effect.mapError(toRequestError));
    });

    const respondToUserInput: OpenCodeAdapterShape["respondToUserInput"] = Effect.fn(
      "respondToUserInput",
    )(function* (threadId, requestId, answers, options) {
      const context = yield* ensureSession(threadId);
      const request = context.pendingQuestions.get(requestId);
      if (!request) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "question.reply",
          detail: `Unknown pending user-input request: ${requestId}`,
        });
      }

      yield* runOpenCodeSdk("question.reply", () =>
        context.client.question.reply({
          requestID: requestId,
          answers: toOpenCodeQuestionAnswers(
            request,
            options?.automatic ? describeAutomaticAnswers(answers) : answers,
          ),
        }),
      ).pipe(Effect.mapError(toRequestError));
    });

    const stopSession: OpenCodeAdapterShape["stopSession"] = Effect.fn("stopSession")(
      function* (threadId) {
        const context = sessions.get(threadId);
        if (!context) {
          return yield* new ProviderAdapterSessionNotFoundError({
            provider: PROVIDER,
            threadId,
          });
        }
        const stopped = yield* stopOpenCodeContext(context);
        sessions.delete(threadId);
        if (!stopped) {
          return;
        }
        yield* emit({
          ...(yield* buildEventBase({ threadId })),
          type: "session.exited",
          payload: {
            reason: "Session stopped.",
            recoverable: false,
            exitKind: "graceful",
          },
        });
      },
    );

    const listSessions: OpenCodeAdapterShape["listSessions"] = () =>
      Effect.sync(() => [...sessions.values()].map((context) => context.session));

    const hasSession: OpenCodeAdapterShape["hasSession"] = (threadId) =>
      Effect.sync(() => sessions.has(threadId));

    const readThread: OpenCodeAdapterShape["readThread"] = Effect.fn("readThread")(
      function* (threadId) {
        const context = yield* ensureSession(threadId);
        const session = yield* runOpenCodeSdk("session.get", () =>
          context.client.session.get({ sessionID: context.openCodeSessionId }),
        ).pipe(Effect.mapError(toRequestError));
        const messages = yield* runOpenCodeSdk("session.messages", () =>
          context.client.session.messages({
            sessionID: context.openCodeSessionId,
          }),
        ).pipe(Effect.mapError(toRequestError));

        const turns: Array<OpenCodeTurnSnapshot> = [];
        for (const entry of messages.data ?? []) {
          if (entry.info.id === session.data?.revert?.messageID) break;
          if (entry.info.role === "assistant") {
            turns.push({
              id: TurnId.make(entry.info.id),
              items: [entry.info, ...entry.parts],
            });
          }
        }

        return {
          threadId,
          turns,
        };
      },
    );

    const rollbackThread: OpenCodeAdapterShape["rollbackThread"] = Effect.fn("rollbackThread")(
      function* (threadId, numTurns) {
        const context = yield* ensureSession(threadId);
        const snapshot = yield* readThread(threadId);
        const targetIndex = Math.max(0, snapshot.turns.length - numTurns);
        const target = snapshot.turns[targetIndex];
        if (target) {
          yield* runOpenCodeSdk("session.revert", () =>
            context.client.session.revert({
              sessionID: context.openCodeSessionId,
              messageID: target.id,
            }),
          ).pipe(Effect.mapError(toRequestError));
          // Native revert can move the boundary to the preceding user message.
          return yield* readThread(threadId);
        }

        return snapshot;
      },
    );

    const stopAll: OpenCodeAdapterShape["stopAll"] = () =>
      Effect.gen(function* () {
        const contexts = [...sessions.values()];
        sessions.clear();
        // `stopOpenCodeContext` is typed as never-failing — SDK aborts are
        // already `Effect.ignore`'d inside it. `ignoreCause` here also
        // swallows defects from throwing finalizers so one bad close can't
        // interrupt the sibling fibers. Same pattern as the layer finalizer.
        yield* Effect.forEach(
          contexts,
          (context) => Effect.ignoreCause(stopOpenCodeContext(context)),
          { concurrency: "unbounded", discard: true },
        );
      });

    return {
      provider: PROVIDER,
      capabilities: {
        sessionModelSwitch: "in-session",
        // `session.promptAsync` resolving is OpenCode's acceptance boundary for
        // both fresh turns and steers, so ProviderService publishes the exact
        // `message.delivered` receipt on return. Without this flag no receipt
        // was ever written and every OpenCode message sat at "Queued for
        // OpenCode" for the life of the thread (reported 2026-09-17).
        messageDeliveryReceipts: true,
        shellCommandLimitMs: OPENCODE_SHELL_COMMAND_LIMIT_MS,
      },
      startSession,
      sendTurn,
      interruptTurn,
      compactSessionHistory,
      respondToRequest,
      respondToUserInput,
      stopSession,
      listSessions,
      hasSession,
      readThread,
      rollbackThread,
      stopAll,
      get streamEvents() {
        return Stream.fromQueue(runtimeEvents);
      },
    } satisfies OpenCodeAdapterShape;
  });
}
