// @effect-diagnostics nodeBuiltinImport:off
/**
 * Long-poll event pump, cursor/sequence validation, deduplication, and
 * transport-failure recovery for MCP bridge provider sessions.
 *
 * @module mcpBridge/McpBridgeEventPump
 */
import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";

import {
  EventId,
  TurnId,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderSessionStartInput,
  type ThreadId,
} from "@t3tools/contracts";

import { publishSharedHostObservation } from "../sharedConversationRegistry.ts";
import {
  isMcpBridgeTransportCause,
  McpBridgeRequestTimeoutError,
  type McpBridgeClient,
} from "./McpBridgeConnection.ts";
import {
  assertSessionResponse,
  mapMcpBridgeEvent,
  MCP_BRIDGE_DRIVER_KIND,
  nowIsoUnsafe,
} from "./McpBridgeEventMapper.ts";
import { decodeMcpBridgeEventsPage, MCP_BRIDGE_PROTOCOL_VERSION } from "./McpBridgeProtocol.ts";

const MAX_DEDUP_EVENT_IDS = 4_096;
const MAX_TERMINAL_TURN_IDS = 1_024;
/**
 * Consecutive transport failures tolerated before an in-flight turn is
 * declared lost. A dropped stdio pipe says nothing about the conversation the
 * bridge is driving: it keeps its session, keeps answering, and replays from
 * the event cursor once the host reconnects. Failing the turn on the first
 * drop threw away answers that had already been produced, and — because the
 * turn id was then remembered as terminal — silently discarded the real
 * terminal event when it did arrive. Waiting instead matches the rule that a
 * recoverable wait is never reported as a failure until retries are spent.
 */
export const MAX_TRANSPORT_FAILURES_BEFORE_TURN_LOSS = 5;

export interface McpBridgeSessionContext {
  session: ProviderSession;
  readonly workspace: string;
  model: string;
  readonly runtimeMode: ProviderSessionStartInput["runtimeMode"];
  resumeCursor: unknown;
  afterSequence: number;
  active: boolean;
  recovering: boolean;
  activeTurnId?: TurnId | undefined;
  readonly seenEventIds: Set<string>;
  readonly seenEventOrder: string[];
  readonly terminalTurnIds: Set<string>;
  /** Last event-pump failure message published; identical repeats stay in logs only. */
  lastReportedFailure?: string;
  readonly terminalTurnOrder: string[];
  pump?: Promise<void> | undefined;
}

export function makeMcpBridgeEventPump(input: {
  readonly connection: McpBridgeClient;
  readonly instanceId: ProviderInstanceId;
  readonly emit: (event: ProviderRuntimeEvent) => void;
  readonly mcpServerArguments: (threadId: ThreadId) => Record<string, unknown>;
}) {
  const { connection, instanceId, emit, mcpServerArguments } = input;

  const bridgeSessionArguments = (context: McpBridgeSessionContext) => ({
    protocolVersion: MCP_BRIDGE_PROTOCOL_VERSION,
    sessionId: String(context.session.threadId),
    model: context.model,
    workspace: context.workspace,
    runtimeMode: context.runtimeMode,
    resumeCursor: context.resumeCursor,
    ...mcpServerArguments(context.session.threadId),
  });

  const recoverSession = async (context: McpBridgeSessionContext): Promise<void> => {
    if (context.recovering || !context.active) return;
    context.recovering = true;
    try {
      const response = await connection.call(
        "provider_bridge.session_start",
        bridgeSessionArguments(context),
        60_000,
      );
      assertSessionResponse(
        response,
        context.session.threadId,
        "provider_bridge.session_start recovery",
      );
      context.resumeCursor = response.resumeCursor ?? context.resumeCursor;
      context.afterSequence = 0;
      publishSharedHostObservation(context.session.threadId, {
        kind: "session.reconnected",
        reason: "External provider bridge reconnected",
      });
    } finally {
      context.recovering = false;
    }
  };

  const rememberEvent = (context: McpBridgeSessionContext, eventId: string): boolean => {
    if (context.seenEventIds.has(eventId)) return false;
    context.seenEventIds.add(eventId);
    context.seenEventOrder.push(eventId);
    if (context.seenEventOrder.length > MAX_DEDUP_EVENT_IDS) {
      const removed = context.seenEventOrder.shift();
      if (removed) context.seenEventIds.delete(removed);
    }
    return true;
  };

  const rememberTerminalTurn = (context: McpBridgeSessionContext, turnId: TurnId): void => {
    const value = String(turnId);
    if (context.terminalTurnIds.has(value)) return;
    context.terminalTurnIds.add(value);
    context.terminalTurnOrder.push(value);
    if (context.terminalTurnOrder.length > MAX_TERMINAL_TURN_IDS) {
      const removed = context.terminalTurnOrder.shift();
      if (removed) context.terminalTurnIds.delete(removed);
    }
  };

  const failActiveTurn = (context: McpBridgeSessionContext, cause: unknown): void => {
    const turnId = context.activeTurnId;
    if (!turnId || context.terminalTurnIds.has(String(turnId))) return;
    rememberTerminalTurn(context, turnId);
    context.activeTurnId = undefined;
    const createdAt = nowIsoUnsafe();
    context.session = {
      ...context.session,
      status: "ready",
      activeTurnId: undefined,
      updatedAt: createdAt,
    };
    emit({
      eventId: EventId.make(NodeCrypto.randomUUID()),
      provider: MCP_BRIDGE_DRIVER_KIND,
      providerInstanceId: instanceId,
      threadId: context.session.threadId,
      turnId,
      createdAt,
      type: "turn.completed",
      payload: {
        state: "failed",
        errorMessage: `External provider bridge failed or disconnected during the active turn: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      },
    });
  };

  const startEventPump = (threadId: ThreadId, context: McpBridgeSessionContext): void => {
    if (context.pump) return;
    const descriptorLimits = connection.descriptor?.limits;
    const pollTimeoutMs = Math.max(
      0,
      Math.min(25_000, descriptorLimits?.eventsNextTimeoutMs ?? 25_000),
    );
    const maxEvents = Math.max(1, Math.min(200, descriptorLimits?.maxEventsPerPoll ?? 100));
    context.pump = (async () => {
      let failures = 0;
      while (context.active) {
        try {
          const page = decodeMcpBridgeEventsPage(
            await connection.call(
              "provider_bridge.events_next",
              {
                protocolVersion: MCP_BRIDGE_PROTOCOL_VERSION,
                sessionId: String(threadId),
                afterSequence: context.afterSequence,
                maxEvents,
                timeoutMs: pollTimeoutMs,
              },
              Math.max(5_000, pollTimeoutMs + 5_000),
            ),
          );
          failures = 0;
          if (page.sessionId !== String(threadId)) {
            throw new Error(`events_next returned session '${page.sessionId}' for '${threadId}'.`);
          }
          const firstSequence = page.events[0]?.sequence;
          const lastSequence = page.events.at(-1)?.sequence;
          if (
            !page.gap &&
            firstSequence !== undefined &&
            firstSequence !== context.afterSequence + 1
          ) {
            throw new Error(
              `events_next returned sequence ${firstSequence} after ${context.afterSequence}; expected ${context.afterSequence + 1}.`,
            );
          }
          if (lastSequence !== undefined && page.nextSequence < lastSequence) {
            throw new Error(
              `events_next nextSequence ${page.nextSequence} precedes event ${lastSequence}.`,
            );
          }
          if (page.nextSequence < context.afterSequence) {
            throw new Error(
              `events_next regressed from ${context.afterSequence} to ${page.nextSequence}.`,
            );
          }
          if (
            !page.gap &&
            page.events.length === 0 &&
            page.nextSequence !== context.afterSequence
          ) {
            throw new Error(
              `events_next advanced an empty page from ${context.afterSequence} to ${page.nextSequence}.`,
            );
          }
          if (page.gap) {
            const snapshot = await connection.call(
              "provider_bridge.thread_read",
              { protocolVersion: MCP_BRIDGE_PROTOCOL_VERSION, sessionId: String(threadId) },
              15_000,
            );
            assertSessionResponse(snapshot, threadId, "provider_bridge.thread_read recovery");
            context.afterSequence = page.nextSequence;
            publishSharedHostObservation(threadId, {
              kind: "session.reconnected",
              reason: "External provider event stream resynchronized",
            });
            emit({
              eventId: EventId.make(NodeCrypto.randomUUID()),
              provider: MCP_BRIDGE_DRIVER_KIND,
              providerInstanceId: instanceId,
              threadId,
              createdAt: nowIsoUnsafe(),
              type: "runtime.warning",
              payload: {
                message:
                  "External provider event cursor expired; transcript state was resynchronized.",
                detail: { oldestSequence: page.oldestSequence, nextSequence: page.nextSequence },
              },
            });
            continue;
          }
          for (const event of page.events) {
            if (event.sessionId !== String(threadId)) {
              throw new Error(`External event '${event.eventId}' crossed session boundaries.`);
            }
            if (!rememberEvent(context, event.eventId)) continue;
            const isTerminal =
              event.type === "turn.completed" ||
              event.type === "turn.interrupted" ||
              event.type === "turn.failed";
            if (event.turnId && context.terminalTurnIds.has(event.turnId)) continue;
            if (event.turnId && !isTerminal) context.activeTurnId = TurnId.make(event.turnId);
            if (isTerminal) {
              const terminalTurnId = event.turnId
                ? TurnId.make(event.turnId)
                : context.activeTurnId;
              if (terminalTurnId) rememberTerminalTurn(context, terminalTurnId);
              context.activeTurnId = undefined;
              context.session = {
                ...context.session,
                status: "ready",
                activeTurnId: undefined,
                updatedAt: event.timestamp,
              };
            }
            emit(mapMcpBridgeEvent(event, instanceId, threadId));
          }
          context.afterSequence = page.nextSequence;
        } catch (cause) {
          if (!context.active) break;
          failures += 1;
          // Only a broken pipe is retryable. A contract violation (out-of-order
          // sequences, a crossed session boundary) is a real defect in what the
          // bridge sent, and retrying it forever would hide it.
          const transport = isMcpBridgeTransportCause(cause);
          const requestTimeout = cause instanceof McpBridgeRequestTimeoutError;
          const retryable = transport || requestTimeout;
          const givingUp = !retryable || failures > MAX_TRANSPORT_FAILURES_BEFORE_TURN_LOSS;
          // Reconnecting is internal. The turn is still running and the pipe is
          // expected to come back, so there is nothing here for the user to act
          // on — and anything published lands in the work log with an error
          // tone, which is how "the turn is still running" came to be rendered
          // as a red failure while the turn was, in fact, still running.
          // Nothing is emitted until the retries are actually exhausted.
          // The same cause repeating on every poll is one fact, not a feed:
          // a protocol defect in one event re-fails identically until the
          // event ages out, and painting it every backoff filled a thread
          // with 32 red rows in two minutes (2026-09-02). Report each distinct
          // cause once; the retry loop itself stays exactly as bounded.
          const causeMessage = cause instanceof Error ? cause.message : String(cause);
          const alreadyReported = givingUp && context.lastReportedFailure === causeMessage;
          if (givingUp && !alreadyReported) {
            context.lastReportedFailure = causeMessage;
            failActiveTurn(context, cause);
            emit({
              eventId: EventId.make(NodeCrypto.randomUUID()),
              provider: MCP_BRIDGE_DRIVER_KIND,
              providerInstanceId: instanceId,
              threadId,
              createdAt: nowIsoUnsafe(),
              type: failures >= 3 ? "runtime.error" : "runtime.warning",
              payload: {
                message: `External provider event stream interrupted: ${
                  cause instanceof Error ? cause.message : String(cause)
                }`,
                ...(failures >= 3 ? { class: "transport_error" as const } : {}),
              },
            } as ProviderRuntimeEvent);
          }
          await NodeTimersPromises.setTimeout(Math.min(4_000, 250 * 2 ** failures));
          if (!context.active) break;
          if (transport) {
            try {
              await recoverSession(context);
            } catch {
              // The next bounded iteration reports and retries. This loop never
              // launches or signals any process outside this instance transport.
            }
          }
        }
      }
    })().finally(() => {
      context.pump = undefined;
    });
  };

  return { startEventPump };
}
