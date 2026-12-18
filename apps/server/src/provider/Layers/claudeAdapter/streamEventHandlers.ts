/**
 * SDK stream and message event handlers for the Claude Agent adapter.
 *
 * Translates incoming `@anthropic-ai/claude-agent-sdk` stream, user, assistant,
 * result, system, and telemetry frames into canonical provider runtime events.
 *
 * @module claudeAdapter/streamEventHandlers
 */
import { type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ProviderAdapterProcessError } from "../../Errors.ts";
import { decodeUnknownMessageType } from "./messageHelpers.ts";
import type { ClaudeAdapterRuntime } from "./sessionRuntime.ts";
import { makeAssistantResultHandlers } from "./streamEvents/assistantResultHandlers.ts";
import { makeStreamDeltaHandler } from "./streamEvents/streamDeltaHandler.ts";
import { makeSystemTelemetryHandlers } from "./streamEvents/systemTelemetryHandlers.ts";
import { makeUserMessageHandler } from "./streamEvents/userMessageHandler.ts";
import { type ClaudeSessionContext, PROVIDER } from "./types.ts";

export function makeClaudeStreamEventHandlers(runtime: ClaudeAdapterRuntime) {
  const {
    nowIso,
    logUnknownSdkMessage,
    logNativeSdkMessage,
    ensureThreadId,
    handleCompactionStepMessage,
  } = runtime;

  const { handleStreamEvent } = makeStreamDeltaHandler(runtime);
  const { handleUserMessage } = makeUserMessageHandler(runtime);
  const { handleAssistantMessage, handleResultMessage } = makeAssistantResultHandlers(runtime);
  const { handleSystemMessage, handleSdkTelemetryMessage } = makeSystemTelemetryHandlers(runtime);

  const handleSdkMessage = Effect.fn("handleSdkMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    context.session = { ...context.session, updatedAt: yield* nowIso };
    yield* logNativeSdkMessage(context, message);
    yield* ensureThreadId(context, message);

    const compactionStep = context.compactionStep;
    if (
      compactionStep !== undefined &&
      (yield* handleCompactionStepMessage(context, compactionStep, message))
    ) {
      return;
    }

    switch (message.type) {
      case "stream_event":
        yield* handleStreamEvent(context, message);
        return;
      case "user":
        yield* handleUserMessage(context, message);
        return;
      case "assistant":
        yield* handleAssistantMessage(context, message);
        return;
      case "result":
        yield* handleResultMessage(context, message);
        return;
      case "system":
        yield* handleSystemMessage(context, message);
        return;
      case "tool_progress":
      case "tool_use_summary":
      case "auth_status":
      case "rate_limit_event":
        yield* handleSdkTelemetryMessage(context, message);
        return;
      // Composer prompt suggestions have no T3 surface; consumed deliberately.
      case "prompt_suggestion":
        return;
      default: {
        // Exhaustiveness guard (see handleSystemMessage): new SDK top-level
        // message types fail typecheck here instead of warning at runtime.
        message satisfies never;
        const messageType = Option.getOrElse(decodeUnknownMessageType(message), () => ({
          type: "unknown",
        })).type;
        yield* logUnknownSdkMessage(`Claude SDK message '${messageType}'`, message);
        return;
      }
    }
  });

  const runSdkStream = (
    context: ClaudeSessionContext,
  ): Effect.Effect<void, ProviderAdapterProcessError> =>
    Stream.fromAsyncIterable(
      context.query,
      (cause) =>
        new ProviderAdapterProcessError({
          provider: PROVIDER,
          threadId: context.session.threadId,
          detail: "Claude runtime stream failed.",
          cause,
        }),
    ).pipe(
      Stream.takeWhile(() => !context.stopped),
      Stream.runForEach((message) =>
        handleSdkMessage(context, message).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapterProcessError({
                provider: PROVIDER,
                threadId: context.session.threadId,
                detail: "Failed to process Claude runtime event.",
                cause,
              }),
          ),
        ),
      ),
    );

  return {
    handleSdkMessage,
    runSdkStream,
  };
}

export type ClaudeStreamEventHandlers = ReturnType<typeof makeClaudeStreamEventHandlers>;
