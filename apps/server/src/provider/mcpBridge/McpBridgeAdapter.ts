import {
  TurnId,
  type ProviderApprovalDecision,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderUserInputAnswers,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import type { ServerConfig } from "../../config.ts";
import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import {
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "../Errors.ts";
import type { ProviderAdapterShape, ProviderThreadSnapshot } from "../Services/ProviderAdapter.ts";
import { type McpBridgeClient } from "./McpBridgeConnection.ts";
import {
  adapterError,
  assertSessionResponse,
  mapMcpBridgeEvent,
  MCP_BRIDGE_DRIVER_KIND,
  nowIsoUnsafe,
  record,
  stringValue,
} from "./McpBridgeEventMapper.ts";
import {
  makeMcpBridgeEventPump,
  MAX_TRANSPORT_FAILURES_BEFORE_TURN_LOSS,
  type McpBridgeSessionContext,
} from "./McpBridgeEventPump.ts";
import { MCP_BRIDGE_PROTOCOL_VERSION } from "./McpBridgeProtocol.ts";

export { mapMcpBridgeEvent, MAX_TRANSPORT_FAILURES_BEFORE_TURN_LOSS, MCP_BRIDGE_DRIVER_KIND };

const isProviderAdapterRequestError = Schema.is(ProviderAdapterRequestError);

export const makeMcpBridgeAdapter = Effect.fn("makeMcpBridgeAdapter")(function* (input: {
  readonly connection: McpBridgeClient;
  readonly instanceId: ProviderInstanceId;
  readonly serverConfig: ServerConfig["Service"];
}) {
  const runtimeEvents = yield* Effect.acquireRelease(
    PubSub.unbounded<ProviderRuntimeEvent>(),
    PubSub.shutdown,
  );
  const runtimeServices = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(runtimeServices);
  const sessions = new Map<ThreadId, McpBridgeSessionContext>();
  const registeredSensitiveTokens = new Map<ThreadId, Set<string>>();

  const retireThreadSensitiveTokens = (threadId: ThreadId): void => {
    const tokens = registeredSensitiveTokens.get(threadId);
    if (!tokens) return;
    registeredSensitiveTokens.delete(threadId);
    for (const token of tokens) {
      input.connection.removeSensitiveValue?.(token);
    }
  };

  const emit = (event: ProviderRuntimeEvent): void => {
    runFork(PubSub.publish(runtimeEvents, event).pipe(Effect.asVoid));
  };

  const requireSession = (threadId: ThreadId): McpBridgeSessionContext => {
    const context = sessions.get(threadId);
    if (!context || !context.active) {
      throw new ProviderAdapterSessionNotFoundError({
        provider: MCP_BRIDGE_DRIVER_KIND,
        threadId,
      });
    }
    return context;
  };

  /**
   * The host mints a thread-scoped MCP credential (endpoint + bearer header)
   * before every startSession — the same pair every other provider consumes
   * (Codex via env+config args, Cursor/Grok via ACP mcpServers, Claude via an
   * in-process proxy). The bridge child is spawned once per provider instance,
   * long before any thread exists, so the credential can only travel
   * per-session: on session_start, and on its recovery twin so a reconnect
   * does not lose the token. The raw token is registered for stderr redaction.
   */
  const mcpServerArguments = (threadId: ThreadId) => {
    const mcpSession = McpProviderSession.readMcpProviderSession(threadId);
    if (!mcpSession) return {};
    const token = mcpSession.authorizationHeader.replace(/^Bearer\s+/i, "");
    let tokens = registeredSensitiveTokens.get(threadId);
    if (!tokens) {
      tokens = new Set<string>();
      registeredSensitiveTokens.set(threadId, tokens);
    }
    for (const previous of tokens) {
      if (previous !== token) {
        input.connection.removeSensitiveValue?.(previous);
        tokens.delete(previous);
      }
    }
    tokens.add(token);
    input.connection.addSensitiveValue?.(token);
    return {
      mcpServer: {
        url: mcpSession.endpoint,
        authorizationHeader: mcpSession.authorizationHeader,
      },
    };
  };

  const { startEventPump } = makeMcpBridgeEventPump({
    connection: input.connection,
    instanceId: input.instanceId,
    emit,
    mcpServerArguments,
  });

  const startSession: ProviderAdapterShape<
    | ProviderAdapterRequestError
    | ProviderAdapterValidationError
    | ProviderAdapterSessionNotFoundError
  >["startSession"] = Effect.fn("McpBridgeAdapter.startSession")(function* (sessionInput) {
    const existing = sessions.get(sessionInput.threadId);
    if (existing?.active) return existing.session;
    const descriptor = yield* Effect.tryPromise({
      try: () => input.connection.describe(),
      catch: (cause) => adapterError("provider_bridge.describe", cause),
    });
    const model = sessionInput.modelSelection?.model ?? descriptor.defaultModel;
    if (!descriptor.models.some((candidate) => candidate.id === model)) {
      return yield* new ProviderAdapterValidationError({
        provider: MCP_BRIDGE_DRIVER_KIND,
        operation: "session_start",
        issue: `Model '${model}' is not advertised by the external bridge.`,
      });
    }
    const workspace = sessionInput.cwd ?? input.serverConfig.cwd;
    const response = yield* Effect.tryPromise({
      try: () =>
        input.connection.call(
          "provider_bridge.session_start",
          {
            protocolVersion: MCP_BRIDGE_PROTOCOL_VERSION,
            sessionId: String(sessionInput.threadId),
            model,
            workspace,
            runtimeMode: sessionInput.runtimeMode,
            resumeCursor: sessionInput.resumeCursor,
            ...mcpServerArguments(sessionInput.threadId),
          },
          60_000,
        ),
      catch: (cause) => adapterError("provider_bridge.session_start", cause),
    });
    yield* Effect.try({
      try: () =>
        assertSessionResponse(response, sessionInput.threadId, "provider_bridge.session_start"),
      catch: (cause) =>
        new ProviderAdapterValidationError({
          provider: MCP_BRIDGE_DRIVER_KIND,
          operation: "session_start",
          issue: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    const now = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
    const session: ProviderSession = {
      provider: MCP_BRIDGE_DRIVER_KIND,
      providerInstanceId: input.instanceId,
      status: "ready",
      runtimeMode: sessionInput.runtimeMode,
      cwd: workspace,
      model,
      threadId: sessionInput.threadId,
      resumeCursor: response.resumeCursor,
      createdAt: now,
      updatedAt: now,
    };
    const context: McpBridgeSessionContext = {
      session,
      workspace,
      model,
      runtimeMode: sessionInput.runtimeMode,
      resumeCursor: response.resumeCursor ?? sessionInput.resumeCursor,
      afterSequence: 0,
      active: true,
      recovering: false,
      seenEventIds: new Set(),
      seenEventOrder: [],
      terminalTurnIds: new Set(),
      terminalTurnOrder: [],
    };
    sessions.set(sessionInput.threadId, context);
    startEventPump(sessionInput.threadId, context);
    return session;
  });

  const sendTurn: ProviderAdapterShape<
    | ProviderAdapterRequestError
    | ProviderAdapterValidationError
    | ProviderAdapterSessionNotFoundError
  >["sendTurn"] = Effect.fn("McpBridgeAdapter.sendTurn")(function* (turnInput) {
    const context = requireSession(turnInput.threadId);
    const exactLiveSteerError = () => {
      const target = turnInput.liveSteerTarget;
      if (
        target === undefined ||
        (target.providerInstanceId === input.instanceId &&
          sessions.get(turnInput.threadId) === context &&
          context.active &&
          context.session.status === "running" &&
          context.activeTurnId === target.activeTurnId)
      ) {
        return undefined;
      }
      return new ProviderAdapterRequestError({
        provider: MCP_BRIDGE_DRIVER_KIND,
        method: "provider_bridge.turn_steer",
        detail: `Live steer target '${target.activeTurnId}' is no longer the active external bridge turn for thread '${turnInput.threadId}'.`,
      });
    };
    const initialLiveSteerError = exactLiveSteerError();
    if (initialLiveSteerError !== undefined) {
      return yield* initialLiveSteerError;
    }
    const requestedModel = turnInput.modelSelection?.model;
    const modelSwitchRequiresNewThread =
      input.connection.descriptor?.capabilities.modelSwitchRequiresNewThread ?? true;
    if (requestedModel && requestedModel !== context.model && modelSwitchRequiresNewThread) {
      return yield* new ProviderAdapterValidationError({
        provider: MCP_BRIDGE_DRIVER_KIND,
        operation: "turn_start",
        issue: `This external bridge requires a new thread to switch from '${context.model}' to '${requestedModel}'.`,
      });
    }
    const attachments: string[] = [];
    for (const attachment of turnInput.attachments ?? []) {
      const path = resolveAttachmentPath({
        attachmentsDir: input.serverConfig.attachmentsDir,
        attachment,
      });
      if (!path) {
        return yield* new ProviderAdapterValidationError({
          provider: MCP_BRIDGE_DRIVER_KIND,
          operation: "turn_start",
          issue: `Attachment '${attachment.id}' does not resolve to a safe local path.`,
        });
      }
      attachments.push(path);
    }
    const activeTurnId = context.activeTurnId;
    if (context.session.status === "running" && activeTurnId !== undefined) {
      // Attachments ride the follow-up like any other message content. The
      // bridge queues a follow-up it cannot deliver immediately and hands the
      // whole batch — text and files together — to the browser at its next
      // safe boundary, so refusing them here only lost the user's images.
      if (input.connection.descriptor?.capabilities.turnSteering !== true) {
        return yield* new ProviderAdapterValidationError({
          provider: MCP_BRIDGE_DRIVER_KIND,
          operation: "turn_steer",
          issue: "This external bridge does not support mid-turn steering.",
        });
      }
      const response = yield* Effect.tryPromise({
        try: () => {
          // Re-check in the same synchronous callback that enters the bridge.
          // This closes the service-to-adapter turn-boundary race without
          // allowing a successor to inherit its predecessor's follow-up.
          const finalLiveSteerError = exactLiveSteerError();
          if (finalLiveSteerError !== undefined) throw finalLiveSteerError;
          return input.connection.call(
            "provider_bridge.turn_steer",
            {
              protocolVersion: MCP_BRIDGE_PROTOCOL_VERSION,
              sessionId: String(turnInput.threadId),
              expectedTurnId: String(activeTurnId),
              ...(turnInput.messageId ? { messageId: String(turnInput.messageId) } : {}),
              // An attachment-only follow-up carries no prose, and the bridge
              // requires a message, so name what was sent instead of dropping
              // it for being "empty".
              message:
                turnInput.input?.trim() ||
                (attachments.length > 0
                  ? "Please review the attached file(s)."
                  : "Continue with this follow-up."),
              attachments,
            },
            30_000,
          );
        },
        catch: (cause) =>
          isProviderAdapterRequestError(cause)
            ? cause
            : adapterError("provider_bridge.turn_steer", cause),
      });
      yield* Effect.try({
        try: () => {
          assertSessionResponse(response, turnInput.threadId, "provider_bridge.turn_steer");
          const returnedTurnId = stringValue(response.turnId);
          if (returnedTurnId !== String(activeTurnId) || response.accepted !== true) {
            throw new Error(
              `provider_bridge.turn_steer did not acknowledge active turn '${activeTurnId}'.`,
            );
          }
        },
        catch: (cause) =>
          new ProviderAdapterValidationError({
            provider: MCP_BRIDGE_DRIVER_KIND,
            operation: "turn_steer",
            issue: cause instanceof Error ? cause.message : String(cause),
          }),
      });
      context.resumeCursor = response.resumeCursor ?? context.resumeCursor;
      context.session = {
        ...context.session,
        resumeCursor: response.resumeCursor ?? context.session.resumeCursor,
        updatedAt: yield* DateTime.now.pipe(Effect.map(DateTime.formatIso)),
      };
      return {
        threadId: turnInput.threadId,
        turnId: activeTurnId,
        resumeCursor: response.resumeCursor,
      };
    }
    const response = yield* Effect.tryPromise({
      try: () =>
        input.connection.call(
          "provider_bridge.turn_start",
          {
            protocolVersion: MCP_BRIDGE_PROTOCOL_VERSION,
            sessionId: String(turnInput.threadId),
            ...(turnInput.messageId ? { messageId: String(turnInput.messageId) } : {}),
            message: turnInput.input ?? "Please review the attached image.",
            model: requestedModel ?? context.model,
            runtimeMode: context.runtimeMode,
            interactionMode: turnInput.interactionMode ?? "default",
            attachments,
            // Re-send the credential on every turn, not only on session_start.
            // A thread-scoped credential can be revoked and re-minted while a
            // bridge session stays alive (any restart of this session's
            // provider does it), and session_start-only delivery left the
            // bridge holding a dead token for the life of the thread: every
            // message answered with the same HTTP 401 and the host tools never
            // came back. This makes at most one turn run degraded.
            ...mcpServerArguments(turnInput.threadId),
          },
          30_000,
        ),
      catch: (cause) => adapterError("provider_bridge.turn_start", cause),
    });
    yield* Effect.try({
      try: () => assertSessionResponse(response, turnInput.threadId, "provider_bridge.turn_start"),
      catch: (cause) =>
        new ProviderAdapterValidationError({
          provider: MCP_BRIDGE_DRIVER_KIND,
          operation: "turn_start",
          issue: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    const rawTurnId = stringValue(response.turnId);
    if (!rawTurnId) {
      return yield* new ProviderAdapterValidationError({
        provider: MCP_BRIDGE_DRIVER_KIND,
        operation: "turn_start",
        issue: "External bridge returned no turnId.",
      });
    }
    const turnId = TurnId.make(rawTurnId);
    const alreadyTerminal = context.terminalTurnIds.has(rawTurnId);
    context.model = requestedModel ?? context.model;
    context.activeTurnId = alreadyTerminal ? undefined : turnId;
    context.session = {
      ...context.session,
      model: context.model,
      status: alreadyTerminal ? "ready" : "running",
      activeTurnId: alreadyTerminal ? undefined : turnId,
      resumeCursor: response.resumeCursor ?? context.session.resumeCursor,
      updatedAt: yield* DateTime.now.pipe(Effect.map(DateTime.formatIso)),
    };
    context.resumeCursor = response.resumeCursor ?? context.resumeCursor;
    return {
      threadId: turnInput.threadId,
      turnId,
      resumeCursor: response.resumeCursor,
    };
  });

  const interruptTurn = (threadId: ThreadId, turnId?: TurnId) =>
    Effect.tryPromise({
      try: async () => {
        const context = requireSession(threadId);
        const activeTurnId = turnId ?? context.activeTurnId;
        if (!activeTurnId) return;
        const response = await input.connection.call(
          "provider_bridge.turn_interrupt",
          {
            protocolVersion: MCP_BRIDGE_PROTOCOL_VERSION,
            sessionId: String(threadId),
            turnId: String(activeTurnId),
          },
          20_000,
        );
        assertSessionResponse(response, threadId, "provider_bridge.turn_interrupt");
      },
      catch: (cause) => adapterError("provider_bridge.turn_interrupt", cause),
    });

  const respondToRequest = (
    threadId: ThreadId,
    requestId: Parameters<ProviderAdapterShape<never>["respondToRequest"]>[1],
    decision: ProviderApprovalDecision,
  ) =>
    Effect.tryPromise({
      try: async () => {
        requireSession(threadId);
        const response = await input.connection.call(
          "provider_bridge.request_respond",
          {
            protocolVersion: MCP_BRIDGE_PROTOCOL_VERSION,
            sessionId: String(threadId),
            requestId: String(requestId),
            decision,
          },
          15_000,
        );
        assertSessionResponse(response, threadId, "provider_bridge.request_respond");
      },
      catch: (cause) => adapterError("provider_bridge.request_respond", cause),
    });

  const respondToUserInput = (
    threadId: ThreadId,
    requestId: Parameters<ProviderAdapterShape<never>["respondToUserInput"]>[1],
    answers: ProviderUserInputAnswers,
  ) =>
    Effect.tryPromise({
      try: async () => {
        requireSession(threadId);
        const response = await input.connection.call(
          "provider_bridge.user_input_respond",
          {
            protocolVersion: MCP_BRIDGE_PROTOCOL_VERSION,
            sessionId: String(threadId),
            requestId: String(requestId),
            response: answers,
          },
          15_000,
        );
        assertSessionResponse(response, threadId, "provider_bridge.user_input_respond");
      },
      catch: (cause) => adapterError("provider_bridge.user_input_respond", cause),
    });

  const stopSession = (threadId: ThreadId) =>
    Effect.tryPromise({
      try: async () => {
        const context = requireSession(threadId);
        // Stop the event pump before asking the bridge to tear the session down.
        // Otherwise a poll that races the remote removal can interpret the
        // expected "unknown session" response as a crash and recreate the tab.
        context.active = false;
        try {
          const response = await input.connection.call(
            "provider_bridge.session_stop",
            { protocolVersion: MCP_BRIDGE_PROTOCOL_VERSION, sessionId: String(threadId) },
            20_000,
          );
          assertSessionResponse(response, threadId, "provider_bridge.session_stop");
        } finally {
          context.activeTurnId = undefined;
          context.session = {
            ...context.session,
            status: "closed",
            activeTurnId: undefined,
            updatedAt: nowIsoUnsafe(),
          };
          sessions.delete(threadId);
          retireThreadSensitiveTokens(threadId);
        }
      },
      catch: (cause) => adapterError("provider_bridge.session_stop", cause),
    });

  const readThread = (threadId: ThreadId) =>
    Effect.tryPromise({
      try: async (): Promise<ProviderThreadSnapshot> => {
        requireSession(threadId);
        const response = await input.connection.call(
          "provider_bridge.thread_read",
          { protocolVersion: MCP_BRIDGE_PROTOCOL_VERSION, sessionId: String(threadId) },
          15_000,
        );
        assertSessionResponse(response, threadId, "provider_bridge.thread_read");
        const messages = Array.isArray(response.messages) ? response.messages : [];
        const turns = new Map<string, unknown[]>();
        messages.forEach((message, index) => {
          const entry = record(message);
          const turn = stringValue(entry.turnId) ?? `bridge-turn-${index + 1}`;
          const items = turns.get(turn) ?? [];
          items.push(entry);
          turns.set(turn, items);
        });
        return {
          threadId,
          turns: [...turns].map(([turnId, items]) => ({ id: TurnId.make(turnId), items })),
        };
      },
      catch: (cause) => adapterError("provider_bridge.thread_read", cause),
    });

  const rollbackThread = (threadId: ThreadId, _numTurns: number) =>
    Effect.fail(
      new ProviderAdapterValidationError({
        provider: MCP_BRIDGE_DRIVER_KIND,
        operation: "rollbackThread",
        issue: `External provider session '${threadId}' does not support thread rollback.`,
      }),
    );

  const stopAll = () =>
    Effect.forEach([...sessions.keys()], (threadId) => stopSession(threadId).pipe(Effect.ignore), {
      discard: true,
      concurrency: "unbounded",
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          for (const threadId of registeredSensitiveTokens.keys()) {
            retireThreadSensitiveTokens(threadId);
          }
        }),
      ),
    );

  return {
    provider: MCP_BRIDGE_DRIVER_KIND,
    capabilities: {
      get liveSteering() {
        return input.connection.descriptor?.capabilities.turnSteering === true
          ? "native"
          : "unsupported";
      },
      get sessionModelSwitch() {
        return input.connection.descriptor?.capabilities.modelSwitchRequiresNewThread === false
          ? "in-session"
          : "unsupported";
      },
      get taskStop() {
        return input.connection.descriptor?.capabilities.taskStop ?? false;
      },
      get threadRollback() {
        return false;
      },
      get threadFork() {
        return false;
      },
      get textGeneration() {
        return input.connection.descriptor?.capabilities.textGeneration ?? false;
      },
    },
    startSession,
    sendTurn,
    interruptTurn,
    stopTask: (threadId) => interruptTurn(threadId),
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions: () => Effect.succeed([...sessions.values()].map((context) => context.session)),
    hasSession: (threadId) => Effect.succeed(sessions.get(threadId)?.active === true),
    readThread,
    rollbackThread,
    stopAll,
    streamEvents: Stream.fromPubSub(runtimeEvents),
  } satisfies ProviderAdapterShape<
    | ProviderAdapterRequestError
    | ProviderAdapterValidationError
    | ProviderAdapterSessionNotFoundError
  >;
});
