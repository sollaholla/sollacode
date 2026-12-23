/**
 * CodexAdapterLive - Scoped live implementation for the Codex provider adapter.
 *
 * Wraps the typed Codex session runtime behind the `CodexAdapter` service
 * contract and maps runtime failures into the shared `ProviderAdapterError`
 * algebra.
 *
 * @module CodexAdapterLive
 */
import {
  type CodexSettings,
  EventId,
  MessageId,
  type ProviderSendTurnInput,
} from "@t3tools/contracts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

import { isSharedHost } from "./sharedConversationProtocol.ts";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { getCodexServiceTierOptionValue } from "../../codexModelOptions.ts";
import { ProviderAdapterRequestError, ProviderAdapterValidationError } from "../Errors.ts";
import { type CodexAdapterShape } from "../Services/CodexAdapter.ts";
import * as SessionAgentContext from "../sessionAgentContext.ts";
import {
  type CodexAdapterLiveOptions,
  makeCodexAdapterRuntime,
  mapCodexRuntimeError,
  PROVIDER,
} from "./codexAdapter/sessionRuntime.ts";
import { makeCodexSessionStartup } from "./codexAdapter/sessionStartup.ts";

export type { CodexAdapterLiveOptions } from "./codexAdapter/sessionRuntime.ts";

/**
 * Build a Codex provider adapter bound to a specific `CodexSettings` payload.
 *
 * The adapter is a captured closure over `codexConfig` — the `binaryPath` and
 * `homePath` are read from that payload, not from `ServerSettingsService`.
 * This is what makes multi-instance routing possible: each `ProviderInstance`
 * in the registry owns its own closure with its own config, so two Codex
 * instances with different `homePath`s cannot step on each other.
 */
export const makeCodexAdapter = Effect.fn("makeCodexAdapter")(function* (
  codexConfig: CodexSettings,
  options?: CodexAdapterLiveOptions,
) {
  const runtime = yield* makeCodexAdapterRuntime(codexConfig, options);
  const {
    boundInstanceId,
    fileSystem,
    serverConfig,
    managedNativeEventLogger,
    runtimeEventQueue,
    sessions,
    requireSession,
    stopSessionInternal,
  } = runtime;

  const { startSession } = makeCodexSessionStartup(runtime);

  const resolveAttachment = Effect.fn("resolveAttachment")(function* (
    input: ProviderSendTurnInput,
    attachment: NonNullable<ProviderSendTurnInput["attachments"]>[number],
  ) {
    const attachmentPath = resolveAttachmentPath({
      attachmentsDir: serverConfig.attachmentsDir,
      attachment,
    });
    if (!attachmentPath) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "turn/start",
        detail: `Invalid attachment id '${attachment.id}'.`,
      });
    }
    if (isSharedHost(input.threadId)) return { type: "localImage" as const, path: attachmentPath };
    const bytes = yield* fileSystem.readFile(attachmentPath).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "turn/start",
            detail: `Failed to read attachment file: ${cause.message}.`,
            cause,
          }),
      ),
    );
    return {
      type: "image" as const,
      url: `data:${attachment.mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
    };
  });

  const sendTurn: CodexAdapterShape["sendTurn"] = Effect.fn("sendTurn")(function* (input) {
    const codexAttachments = yield* Effect.forEach(
      input.attachments ?? [],
      (attachment) => resolveAttachment(input, attachment),
      { concurrency: 1 },
    );

    const session = yield* requireSession(input.threadId);

    // A send while a turn is running is a steer: inject the message into the
    // live turn via `turn/steer` so the agent sees it immediately, instead of
    // parking it until the turn ends. The app server's expectedTurnId
    // precondition makes this race-safe — if the turn finished in the meantime
    // the steer fails and the caller's queued-delivery fallback handles it.
    const liveSession = yield* session.runtime.getSession;
    const liveSteerTarget = input.liveSteerTarget;
    if (
      liveSteerTarget !== undefined &&
      (liveSteerTarget.providerInstanceId !== boundInstanceId ||
        liveSession.status !== "running" ||
        liveSession.activeTurnId !== liveSteerTarget.activeTurnId)
    ) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "turn/steer",
        detail: `Live steer target '${liveSteerTarget.activeTurnId}' is no longer the active Codex turn for thread '${input.threadId}'.`,
      });
    }
    if (liveSession.status === "running" && liveSession.activeTurnId) {
      const steered = yield* session.runtime
        .steerTurn({
          // Do not substitute a successor observed after orchestration chose
          // its target. Codex enforces this id atomically in turn/steer.
          expectedTurnId: liveSteerTarget?.activeTurnId ?? liveSession.activeTurnId,
          ...(input.input !== undefined ? { input: input.input } : {}),
          ...(codexAttachments.length > 0 ? { attachments: codexAttachments } : {}),
        })
        .pipe(
          Effect.mapError((cause) => mapCodexRuntimeError(input.threadId, "turn/steer", cause)),
        );

      // Steer acceptance is the provider's positive acknowledgement that the
      // live agent loop received this exact message — the same contract as the
      // turn/start receipt below.
      if (input.messageId !== undefined) {
        const messageId = MessageId.make(input.messageId);
        yield* Queue.offer(runtimeEventQueue, {
          type: "message.delivered",
          eventId: EventId.make(`codex-steered:${messageId}:${steered.turnId}`),
          provider: PROVIDER,
          providerInstanceId: boundInstanceId,
          createdAt: DateTime.formatIso(yield* DateTime.now),
          threadId: input.threadId,
          turnId: steered.turnId,
          payload: { messageId },
          providerRefs: {
            providerTurnId: steered.turnId,
          },
        });
      }
      return steered;
    }

    const reasoningEffort =
      input.modelSelection?.instanceId === boundInstanceId
        ? getModelSelectionStringOptionValue(input.modelSelection, "reasoningEffort")
        : undefined;
    const serviceTier =
      input.modelSelection?.instanceId === boundInstanceId
        ? getCodexServiceTierOptionValue(input.modelSelection)
        : undefined;
    const agentContext = SessionAgentContext.readSessionAgentContext(input.threadId);
    const result = yield* session.runtime
      .sendTurn({
        ...(input.input !== undefined ? { input: input.input } : {}),
        ...(input.modelSelection?.instanceId === boundInstanceId
          ? { model: input.modelSelection.model }
          : {}),
        ...(reasoningEffort
          ? {
              effort: reasoningEffort as EffectCodexSchema.V2TurnStartParams__ReasoningEffort,
            }
          : {}),
        ...(serviceTier ? { serviceTier } : {}),
        ...(input.interactionMode !== undefined ? { interactionMode: input.interactionMode } : {}),
        ...(agentContext ? { agentContext: agentContext.text } : {}),
        ...(codexAttachments.length > 0 ? { attachments: codexAttachments } : {}),
      })
      .pipe(Effect.mapError((cause) => mapCodexRuntimeError(input.threadId, "turn/start", cause)));

    // A successful turn/start response is Codex app-server's positive
    // acknowledgement that it accepted this exact prompt. Emit the same hidden
    // delivery receipt Claude produces when its async prompt iterator pulls a
    // queued message. Crucially this happens after sendTurn succeeds, so a
    // rejected or disconnected request can never show the second check early.
    if (input.messageId !== undefined) {
      const messageId = MessageId.make(input.messageId);
      yield* Queue.offer(runtimeEventQueue, {
        type: "message.delivered",
        eventId: EventId.make(`codex-delivered:${messageId}:${result.turnId}`),
        provider: PROVIDER,
        providerInstanceId: boundInstanceId,
        createdAt: DateTime.formatIso(yield* DateTime.now),
        threadId: input.threadId,
        turnId: result.turnId,
        payload: { messageId },
        providerRefs: {
          providerTurnId: result.turnId,
        },
      });
    }

    return result;
  });

  const interruptTurn: CodexAdapterShape["interruptTurn"] = (threadId, turnId) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.interruptTurn(turnId)),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "turn/interrupt", cause),
      ),
    );

  const stopTask: NonNullable<CodexAdapterShape["stopTask"]> = (threadId, taskId) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => {
        if (!session.runtime.stopTask)
          return Effect.fail(
            new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "task/stop",
              detail: "This Codex runtime cannot stop individual background tasks.",
            }),
          );
        return session.runtime
          .stopTask(taskId)
          .pipe(Effect.mapError((cause) => mapCodexRuntimeError(threadId, "task/stop", cause)));
      }),
    );

  const readThread: CodexAdapterShape["readThread"] = (threadId) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.readThread),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/read", cause),
      ),
      Effect.map((snapshot) => ({
        threadId,
        turns: snapshot.turns,
      })),
    );

  const rollbackThread: CodexAdapterShape["rollbackThread"] = (threadId, numTurns) => {
    if (!Number.isInteger(numTurns) || numTurns < 1) {
      return Effect.fail(
        new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "rollbackThread",
          issue: "numTurns must be an integer >= 1.",
        }),
      );
    }

    return requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.rollbackThread(numTurns)),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/rollback", cause),
      ),
      Effect.map((snapshot) => ({
        threadId,
        turns: snapshot.turns,
      })),
    );
  };

  const respondToRequest: CodexAdapterShape["respondToRequest"] = (threadId, requestId, decision) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.respondToRequest(requestId, decision)),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "item/requestApproval/decision", cause),
      ),
    );

  const respondToUserInput: CodexAdapterShape["respondToUserInput"] = (
    threadId,
    requestId,
    answers,
    options,
  ) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.respondToUserInput(requestId, answers, options)),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "item/tool/requestUserInput", cause),
      ),
    );

  const stopSession: CodexAdapterShape["stopSession"] = (threadId) =>
    Effect.gen(function* () {
      const session = sessions.get(threadId);
      if (!session) {
        return;
      }
      yield* stopSessionInternal(session);
    });

  const listSessions: CodexAdapterShape["listSessions"] = () =>
    Effect.forEach(
      Array.from(sessions.values()).filter((session) => !session.stopped),
      (session) => session.runtime.getSession,
      { concurrency: 1 },
    );

  const hasSession: CodexAdapterShape["hasSession"] = (threadId) =>
    Effect.succeed(Boolean(sessions.get(threadId) && !sessions.get(threadId)?.stopped));

  const stopAll: CodexAdapterShape["stopAll"] = () =>
    Effect.forEach(Array.from(sessions.values()), stopSessionInternal, {
      concurrency: 1,
      discard: true,
    }).pipe(Effect.asVoid);

  yield* Effect.acquireRelease(Effect.void, () =>
    stopAll().pipe(
      Effect.andThen(Queue.shutdown(runtimeEventQueue)),
      Effect.andThen(managedNativeEventLogger?.close() ?? Effect.void),
      Effect.ignore,
    ),
  );

  return {
    provider: PROVIDER,
    capabilities: {
      sessionModelSwitch: "in-session",
      messageDeliveryReceipts: true,
      taskStop: true,
      nativeHostTools: true,
      sessionAgentContext: "every-turn",
      agentModeRulesInSession: true,
    },
    startSession,
    sendTurn,
    interruptTurn,
    stopTask,
    readThread,
    rollbackThread,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    stopAll,
    get streamEvents() {
      return Stream.fromQueue(runtimeEventQueue);
    },
  } satisfies CodexAdapterShape;
});

// NOTE: the old `CodexAdapterLive` / `makeCodexAdapterLive` singleton Layer
// exports have been removed as part of the per-instance-driver refactor.
// `makeCodexAdapter(codexConfig, options?)` is now invoked directly by
// `CodexDriver.create()` for each configured instance; downstream consumers
// (server bootstrap, integration harness, this module's tests) will be
// migrated to the registry in a follow-up pass.
