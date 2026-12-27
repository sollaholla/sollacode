import { PreviewAutomationNoAvailableHostError, ThreadId, type TurnId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import { McpSchema, McpServer, Tool } from "effect/unstable/ai";
import {
  HttpBody,
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http";

import packageJson from "../../package.json" with { type: "json" };
import {
  getLiveSharedTurn,
  publishSharedThreadObservation,
  type SharedLocalObservation,
  type SharedReceiptKind,
} from "../provider/sharedConversationRegistry.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  mcpServerInstructionsForScope,
  TERMINAL_AGENT_PROVIDER_INSTANCE_ID,
} from "./McpServerInstructions.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { ProjectionRepositoryError } from "../persistence/Errors.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import { getActiveSharedToolResultStore } from "./SharedToolResultStore.ts";
import { readToolCallLimits, toolCallDeadlineMs } from "./toolWaits.ts";
import {
  getSharedBackendMaxSubagents,
  isChatInSharedMode,
  sharedHostOwnsChat,
} from "../provider/sharedConversationRegistry.ts";
import { isSharedHost } from "../provider/Layers/sharedConversationProtocol.ts";
import { SharedEvidenceToolkitHandlersLive } from "./toolkits/evidence/handlers.ts";
import { SharedEvidenceToolkit } from "./toolkits/evidence/tools.ts";
import { ActionApprovalToolkitHandlersLive } from "./toolkits/actionApproval/handlers.ts";
import * as ActionApprovalPrompt from "./toolkits/actionApproval/prompt.ts";
import { ActionApprovalToolkit } from "./toolkits/actionApproval/tools.ts";
import { UserQuestionToolkitHandlersLive } from "./toolkits/userQuestion/handlers.ts";
import * as UserQuestionPrompt from "./toolkits/userQuestion/prompt.ts";
import { UserQuestionToolkit } from "./toolkits/userQuestion/tools.ts";
import { CredentialRequestToolkitHandlersLive } from "./toolkits/credentialRequest/handlers.ts";
import * as CredentialRequestPrompt from "./toolkits/credentialRequest/prompt.ts";
import { CredentialRequestToolkit } from "./toolkits/credentialRequest/tools.ts";
import { AppUpdateToolkitHandlersLive } from "./toolkits/appUpdate/handlers.ts";
import { AppUpdateToolkit } from "./toolkits/appUpdate/tools.ts";
import { ThreadArtifactToolkitHandlersLive } from "./toolkits/artifacts/handlers.ts";
import { ThreadArtifactToolkit } from "./toolkits/artifacts/tools.ts";
import * as DesktopAppUpdateConfirmation from "./toolkits/appUpdate/confirmation.ts";
import { ThreadCollaborationToolkitHandlersLive } from "./toolkits/collaboration/handlers.ts";
import { ThreadCollaborationToolkit } from "./toolkits/collaboration/tools.ts";
import { ThreadHistoryToolkitHandlersLive } from "./toolkits/history/handlers.ts";
import * as ThreadHistoryQuery from "./toolkits/history/ThreadHistoryQuery.ts";
import { ThreadHistoryToolkit } from "./toolkits/history/tools.ts";
import { ReplyToolkitHandlersLive } from "./toolkits/reply/handlers.ts";
import { ReplyToolkit } from "./toolkits/reply/tools.ts";
import { DisplayImageToolkitHandlersLive } from "./toolkits/displayImage/handlers.ts";
import { DisplayImageToolkit } from "./toolkits/displayImage/tools.ts";
import { VibeBoardToolkitHandlersLive, VibeToolkitHandlersLive } from "./toolkits/vibe/handlers.ts";
import { VibeBoardToolkit, VibeToolkit } from "./toolkits/vibe/tools.ts";
import { JevToolkit } from "./toolkits/jev/tools.ts";
import { JevToolkitHandlersLive } from "./toolkits/jev/handlers.ts";
import { ProjectActionsToolkitHandlersLive } from "./toolkits/projectActions/handlers.ts";
import { ProjectActionsToolkit } from "./toolkits/projectActions/tools.ts";
import { ShipItToolkitHandlersLive } from "./toolkits/shipIt/handlers.ts";
import { ShipItToolkit } from "./toolkits/shipIt/tools.ts";
import { ThreadTerminalsToolkitHandlersLive } from "./toolkits/terminals/handlers.ts";
import { ThreadTerminalsToolkit } from "./toolkits/terminals/tools.ts";
import { WorkspaceConsultToolkitHandlersLive } from "./toolkits/consult/handlers.ts";
import { WorkspaceConsultToolkit } from "./toolkits/consult/tools.ts";
import { ProjectChatToolkitHandlersLive } from "./toolkits/projectChat/handlers.ts";
import { ProjectChatToolkit } from "./toolkits/projectChat/tools.ts";
import { WorkspaceOrchestrationToolkitHandlersLive } from "./toolkits/workspace/handlers.ts";
import { WorkspaceOrchestrationToolkit } from "./toolkits/workspace/tools.ts";
import { AgentBuilderToolkitHandlersLive } from "./toolkits/agentBuilder/handlers.ts";
import { AgentBuilderToolkit } from "./toolkits/agentBuilder/tools.ts";
import { AgentWorkspaceToolkitHandlersLive } from "./toolkits/agentWorkspace/handlers.ts";
import { AgentWorkspaceToolkit } from "./toolkits/agentWorkspace/tools.ts";
import { ContactsToolkitHandlersLive } from "./toolkits/contacts/handlers.ts";
import * as ContactChangePrompt from "./toolkits/contacts/prompt.ts";
import { ContactsToolkit } from "./toolkits/contacts/tools.ts";
import { AgentCollaborationToolkitHandlersLive } from "./toolkits/agentCollaboration/handlers.ts";
import { AgentCollaborationToolkit } from "./toolkits/agentCollaboration/tools.ts";
import {
  PreviewSnapshotToolkitHandlersLive,
  PreviewStandardToolkitHandlersLive,
} from "./toolkits/preview/handlers.ts";
import {
  PreviewSnapshotTool,
  PreviewSnapshotToolkit,
  PreviewStandardToolkit,
} from "./toolkits/preview/tools.ts";

const decodeMcpJsonBody = Schema.decodeUnknownEffect(Schema.UnknownFromJsonString);

/** Maximum accepted HTTP request body size on `/mcp` (4 MiB). */
export const DEFAULT_MCP_MAX_BODY_BYTES = 4 * 1024 * 1024;

export const McpMaxBodyBytes = Context.Reference<number>("t3/mcp/McpMaxBodyBytes", {
  defaultValue: () => DEFAULT_MCP_MAX_BODY_BYTES,
});

const unauthorized = HttpServerResponse.jsonUnsafe(
  {
    error: "invalid_mcp_credential",
    message: "A valid provider-scoped MCP bearer credential is required.",
  },
  {
    status: 401,
    headers: {
      "cache-control": "no-store",
      "www-authenticate": "Bearer",
    },
  },
);

const inactiveThreadResponse = (state: "archived" | "deleted") =>
  HttpServerResponse.jsonUnsafe(
    {
      error: "thread_inactive",
      message:
        state === "deleted"
          ? "This chat has been deleted and can no longer call host MCP tools."
          : "This chat has been archived and can no longer call host MCP tools.",
    },
    {
      status: 401,
      headers: {
        "cache-control": "no-store",
        "www-authenticate": "Bearer",
      },
    },
  );

const threadStateUnavailableResponse = HttpServerResponse.jsonUnsafe(
  {
    error: "thread_state_unavailable",
    message: "Could not verify whether this chat is active.",
  },
  {
    status: 503,
    headers: {
      "cache-control": "no-store",
    },
  },
);

const mcpBodyTooLargeResponse = (maxBytes: number) =>
  HttpServerResponse.jsonUnsafe(
    {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32600,
        message: `MCP request body exceeds maximum allowed size of ${maxBytes} bytes.`,
      },
    },
    { status: 413 },
  );

const mcpMalformedJsonResponse = HttpServerResponse.jsonUnsafe(
  {
    jsonrpc: "2.0",
    id: null,
    error: {
      code: -32700,
      message: "Parse error: malformed JSON request body.",
    },
  },
  { status: 400 },
);

function isMaxBodySizeCause(cause: Cause.Cause<unknown>): boolean {
  const text = Cause.pretty(cause);
  return text.includes("MaxBodySize") || text.includes("BodyTooLarge");
}

type AuthenticatedHttpEffect = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  McpInvocationContext.McpInvocationContext
>;

type McpAuthMiddleware = (
  httpEffect: AuthenticatedHttpEffect,
) => Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  HttpServerRequest.HttpServerRequest
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function injectInitializeInstructions(value: unknown, instructions: string): boolean {
  if (!isRecord(value) || !isRecord(value.result)) return false;
  const result = value.result;
  if (
    typeof result.protocolVersion !== "string" ||
    !isRecord(result.capabilities) ||
    !isRecord(result.serverInfo) ||
    result.instructions !== undefined
  ) {
    return false;
  }
  result.instructions = instructions;
  return true;
}

function removeInvalidStructuredContent(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.result)) return false;
  const result = value.result;
  if (!("structuredContent" in result) || isRecord(result.structuredContent)) return false;
  delete result.structuredContent;
  return true;
}

export interface McpToolCallMetadata {
  readonly toolName: string;
  readonly args?: Record<string, unknown> | undefined;
}

function extractMcpToolCalls(
  parsedBody: unknown,
): ReadonlyMap<string | number, McpToolCallMetadata> {
  const calls = new Map<string | number, McpToolCallMetadata>();
  const recordEntry = (entry: unknown) => {
    if (!isRecord(entry) || entry.method !== "tools/call") return;
    if (typeof entry.id !== "string" && typeof entry.id !== "number") return;
    if (!isRecord(entry.params) || typeof entry.params.name !== "string") return;
    calls.set(entry.id, {
      toolName: entry.params.name,
      args: isRecord(entry.params.arguments) ? entry.params.arguments : undefined,
    });
  };
  if (Array.isArray(parsedBody)) {
    for (const entry of parsedBody) recordEntry(entry);
  } else {
    recordEntry(parsedBody);
  }
  return calls;
}

/**
 * Ends a lone tool call at its deadline with the error an MCP client's own
 * timeout gives. Only for a connection whose client limit Solla raised for
 * waiting calls, so that a hung tool still fails at the usual time. Answering
 * closes the request, which interrupts the handler as a disconnect does.
 */
const endOverdueToolCall =
  (
    usualMs: number | undefined,
    toolCallsById: ReadonlyMap<string | number, McpToolCallMetadata> | undefined,
  ) =>
  <E, R>(
    httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R> => {
    const [entry] = toolCallsById?.size === 1 ? toolCallsById : [];
    if (usualMs === undefined || entry === undefined) return httpEffect;
    const [id, { toolName, args }] = entry;
    return httpEffect.pipe(
      Effect.timeoutOrElse({
        duration: toolCallDeadlineMs(toolName, args, usualMs),
        orElse: () =>
          Effect.succeed(
            HttpServerResponse.jsonUnsafe({
              jsonrpc: "2.0",
              id,
              error: { code: -32001, message: "Request timed out" },
            }),
          ),
      }),
    );
  };

function resolveSharedToolResultOwnerThread(
  invocation: McpInvocationContext.McpInvocationScope,
  toolCall: McpToolCallMetadata,
): ThreadId | undefined {
  const hostSession = isSharedHost(invocation.threadId);
  if (!hostSession && !isChatInSharedMode(invocation.threadId)) {
    return undefined;
  }
  if (hostSession && typeof toolCall.args?.chatId === "string" && toolCall.args.chatId.length > 0) {
    const requestedChat = ThreadId.make(toolCall.args.chatId);
    if (sharedHostOwnsChat(invocation.threadId, requestedChat)) {
      return requestedChat;
    }
  }
  return invocation.threadId;
}

function boundSharedToolResultEntry(
  entry: unknown,
  invocation: McpInvocationContext.McpInvocationScope | undefined,
  toolCallsById: ReadonlyMap<string | number, McpToolCallMetadata> | undefined,
): boolean {
  if (
    invocation === undefined ||
    toolCallsById === undefined ||
    toolCallsById.size === 0 ||
    !isRecord(entry) ||
    (typeof entry.id !== "string" && typeof entry.id !== "number") ||
    !isRecord(entry.result)
  ) {
    return false;
  }
  const toolCall = toolCallsById.get(entry.id);
  if (!toolCall || toolCall.toolName === "read_shared_evidence") {
    return false;
  }
  const ownerThreadId = resolveSharedToolResultOwnerThread(invocation, toolCall);
  if (ownerThreadId === undefined) {
    return false;
  }
  const bounded = getActiveSharedToolResultStore().boundMcpToolResult({
    ownerThreadId,
    providerSessionId: invocation.providerSessionId,
    environmentId: invocation.environmentId,
    toolName: toolCall.toolName,
    result: entry.result,
  });
  if (!bounded.bounded) {
    return false;
  }
  entry.result = bounded.result;
  return true;
}

/**
 * The shared agent serves several chats and can move on without closing this one. Saying
 * so in the result itself costs no extra prompt.
 */
const SHARED_RECEIPT_REMINDER =
  "Recorded for this chat: do NOT repeat or re-submit it. Emit this chat's addressed final now, ending with AGENT_STOP on its own last line only when required.";

function remindSharedAgentOfReceipt(
  entry: unknown,
  toolCallsById: ReadonlyMap<string | number, McpToolCallMetadata> | undefined,
): boolean {
  if (!isRecord(entry) || !isRecord(entry.result) || !Array.isArray(entry.result.content)) {
    return false;
  }
  const toolCall = toolCallsById?.get(entry.id as string | number);
  if (!toolCall) return false;
  const receipt = classifyMcpToolReceipt(toolCall.toolName, String(entry.id), entry.result);
  if (receipt.kind !== "tool.receipt" || receipt.receiptKind === "progress_note") return false;
  entry.result.content.push({ type: "text", text: SHARED_RECEIPT_REMINDER });
  return true;
}

function normalizeMcpJsonPayload(
  payload: unknown,
  invocation: McpInvocationContext.McpInvocationScope | undefined,
  toolCallsById: ReadonlyMap<string | number, McpToolCallMetadata> | undefined,
  requestId: TurnId | null | undefined,
): boolean {
  const sharedMode =
    invocation !== undefined &&
    (isSharedHost(invocation.threadId) || isChatInSharedMode(invocation.threadId))
      ? { maxSubagents: getSharedBackendMaxSubagents() }
      : undefined;
  const instructions =
    invocation === undefined
      ? undefined
      : mcpServerInstructionsForScope(invocation, { sharedMode });
  // The result of a request that has ended must not have the agent finish the chat's next one.
  const endedMeanwhile =
    invocation !== undefined &&
    requestId !== undefined &&
    (getLiveSharedTurn(invocation.threadId)?.turnId ?? null) !== requestId;
  const applyEntryNormalization = (entry: unknown): boolean => {
    let entryChanged = false;
    if (instructions !== undefined) {
      entryChanged = injectInitializeInstructions(entry, instructions) || entryChanged;
    }
    entryChanged = removeInvalidStructuredContent(entry) || entryChanged;
    entryChanged = boundSharedToolResultEntry(entry, invocation, toolCallsById) || entryChanged;
    if (sharedMode && !endedMeanwhile) {
      entryChanged = remindSharedAgentOfReceipt(entry, toolCallsById) || entryChanged;
    }
    return entryChanged;
  };
  let changed = false;
  if (Array.isArray(payload)) {
    for (const entry of payload) {
      changed = applyEntryNormalization(entry) || changed;
    }
  } else {
    changed = applyEntryNormalization(payload);
  }
  return changed;
}

function normalizeMcpJsonResponse(
  response: HttpServerResponse.HttpServerResponse,
  invocation: McpInvocationContext.McpInvocationScope | undefined,
  toolCallsById?: ReadonlyMap<string | number, McpToolCallMetadata>,
  requestId?: TurnId | null,
): HttpServerResponse.HttpServerResponse {
  if (
    response.status !== 200 ||
    response.body._tag !== "Uint8Array" ||
    response.body.contentLength === 0
  ) {
    return response;
  }

  if (response.body.contentType.includes("json")) {
    try {
      const payload = JSON.parse(new TextDecoder().decode(response.body.body)) as unknown;
      const changed = normalizeMcpJsonPayload(payload, invocation, toolCallsById, requestId);
      return changed
        ? HttpServerResponse.setBody(
            response,
            HttpBody.jsonUnsafe(payload, response.body.contentType),
          )
        : response;
    } catch {
      return response;
    }
  }

  if (response.body.contentType.includes("text/event-stream")) {
    try {
      const raw = new TextDecoder().decode(response.body.body);
      let changed = false;
      const nextLines = raw.split(/\r?\n/u).map((line) => {
        if (!line.startsWith("data:")) return line;
        const jsonPart = line.slice(5).trim();
        if (jsonPart.length === 0) return line;
        try {
          const payload = JSON.parse(jsonPart) as unknown;
          if (normalizeMcpJsonPayload(payload, invocation, toolCallsById, requestId)) {
            changed = true;
            return `data: ${JSON.stringify(payload)}`;
          }
          return line;
        } catch {
          return line;
        }
      });
      return changed
        ? HttpServerResponse.setBody(
            response,
            HttpBody.text(nextLines.join("\n"), response.body.contentType),
          )
        : response;
    } catch {
      return response;
    }
  }

  return response;
}

function extractRequestedToolCalls(payload: unknown): Map<string, string> {
  const calls = new Map<string, string>();
  const entries = Array.isArray(payload) ? payload : [payload];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    if (entry.method !== "tools/call") continue;
    const params = isRecord(entry.params) ? entry.params : null;
    const toolName = typeof params?.name === "string" ? params.name : null;
    if (!toolName) continue;
    const callKey =
      entry.id === undefined || entry.id === null ? `anon:${calls.size}` : String(entry.id);
    calls.set(callKey, toolName);
  }
  return calls;
}

function requestsToolList(payload: unknown): boolean {
  const entries = Array.isArray(payload) ? payload : [payload];
  return entries.some((entry) => isRecord(entry) && entry.method === "tools/list");
}

/** Whether a `/mcp` response carries a tool list, and not an error in its place. */
function carriesToolList(response: HttpServerResponse.HttpServerResponse): boolean {
  if (response.status !== 200 || response.body._tag !== "Uint8Array") return false;
  const text = new TextDecoder().decode(response.body.body);
  const messages = response.body.contentType.includes("text/event-stream")
    ? text.split(/\r?\n/u).flatMap((line) => (line.startsWith("data:") ? [line.slice(5)] : []))
    : [text];
  return messages.some((message) => {
    try {
      const payload = JSON.parse(message) as unknown;
      return (Array.isArray(payload) ? payload : [payload]).some(
        (entry) => isRecord(entry) && isRecord(entry.result) && Array.isArray(entry.result.tools),
      );
    } catch {
      return false;
    }
  });
}

function parseToolResultBody(result: Record<string, unknown>): Record<string, unknown> | null {
  if (isRecord(result.structuredContent)) return result.structuredContent;
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
        const trimmed = part.text.trim();
        if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
          try {
            const parsed = JSON.parse(trimmed) as unknown;
            if (isRecord(parsed)) return parsed;
          } catch {
            // plain text tool response
          }
        }
      }
    }
  }
  return null;
}

function classifyMcpToolReceipt(
  toolName: string,
  callId: string,
  result: Record<string, unknown>,
): Extract<SharedLocalObservation, { readonly kind: "tool.completed" | "tool.receipt" }> {
  const isError = result.isError === true;
  if (isError) {
    return {
      kind: "tool.completed",
      toolName,
      callId,
      isError: true,
      summary: `${toolName} failed`,
    };
  }
  const body = parseToolResultBody(result);
  const status = typeof body?.status === "string" ? body.status : null;
  const requestId =
    typeof body?.requestId === "string" && body.requestId.trim().length > 0
      ? body.requestId.trim()
      : null;

  const makeReceipt = (receiptKind: SharedReceiptKind, receiptId: string, summary: string) => ({
    kind: "tool.receipt" as const,
    toolName,
    receiptKind,
    receiptId,
    summary,
  });

  if (
    (toolName === "vibe_submit_work" ||
      toolName === "vibe_submit_review" ||
      toolName === "vibe_submit_release_decision" ||
      toolName === "vibe_submit_deploy_result") &&
    status === "recorded"
  ) {
    return makeReceipt(
      "recorded_submission",
      requestId ?? `${toolName}:${callId}`,
      `${toolName} recorded`,
    );
  }
  if (
    (toolName === "vibe_report_progress" || toolName === "vibe_report_deploy_eta") &&
    status === "recorded"
  ) {
    return makeReceipt(
      "progress_note",
      `${toolName}:${callId}`,
      toolName === "vibe_report_deploy_eta"
        ? "Updated deployment ETA on board"
        : "Reported progress on board",
    );
  }
  if (toolName === "ask_user_question" && status === "pending") {
    return makeReceipt(
      "pending_user_input",
      requestId ?? `question:${callId}`,
      "Waiting for user answer",
    );
  }
  if (toolName === "request_action_approval" && status === "pending") {
    return makeReceipt(
      "pending_approval",
      requestId ?? `approval:${callId}`,
      "Waiting for action approval",
    );
  }
  if (toolName === "preview_request_credentials" && status === "pending") {
    return makeReceipt(
      "pending_credential",
      requestId ?? `credential:${callId}`,
      "Waiting for user sign-in or credentials",
    );
  }
  if (toolName === "present_ship_it" && status === "pending") {
    return makeReceipt(
      "pending_ship_it",
      requestId ?? `ship-it:${callId}`,
      "Waiting for release approval",
    );
  }
  if (toolName === "agent_workspace" && body?.action === "report_blocker") {
    return makeReceipt(
      "pending_blocker",
      requestId ?? `blocker:${callId}`,
      "Waiting on reported blocker",
    );
  }

  return {
    kind: "tool.completed",
    toolName,
    callId,
    isError: false,
    summary: `Completed ${toolName}`,
  };
}

function observeMcpResponseForSharedChat(
  response: HttpServerResponse.HttpServerResponse,
  invocation: McpInvocationContext.McpInvocationScope | undefined,
  requestedToolCalls: ReadonlyMap<string, string>,
  requestId?: TurnId | null,
): void {
  if (!invocation || requestedToolCalls.size === 0) return;
  if (
    response.status !== 200 ||
    response.body._tag !== "Uint8Array" ||
    !response.body.contentType.includes("json") ||
    response.body.contentLength === 0
  ) {
    return;
  }
  try {
    const payload = JSON.parse(new TextDecoder().decode(response.body.body)) as unknown;
    const entries = Array.isArray(payload) ? payload : [payload];
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      const callKey = entry.id === undefined || entry.id === null ? "anon:0" : String(entry.id);
      const toolName = requestedToolCalls.get(callKey);
      if (!toolName) continue;
      if (isRecord(entry.error)) {
        publishSharedThreadObservation(invocation.threadId, {
          kind: "tool.completed",
          toolName,
          callId: callKey,
          isError: true,
          summary: `${toolName} failed`,
          requestId,
          answeredTo: invocation.providerInstanceId,
        });
      } else if (isRecord(entry.result)) {
        publishSharedThreadObservation(invocation.threadId, {
          ...classifyMcpToolReceipt(toolName, callKey, entry.result),
          requestId,
          answeredTo: invocation.providerInstanceId,
        });
      }
    }
  } catch {
    // Ignore non-JSON or streamed payloads.
  }
}

export const normalizeMcpHttpResponse = (
  response: HttpServerResponse.HttpServerResponse,
  invocation?: McpInvocationContext.McpInvocationScope,
  toolCallsById?: ReadonlyMap<string | number, McpToolCallMetadata>,
  requestedToolCalls?: ReadonlyMap<string, string>,
  /** The shared request that was running when these calls began. See `SharedToolCallOwner`. */
  requestId?: TurnId | null,
): HttpServerResponse.HttpServerResponse => {
  const normalized = normalizeMcpJsonResponse(response, invocation, toolCallsById, requestId);
  const observedToolCalls =
    requestedToolCalls && requestedToolCalls.size > 0
      ? requestedToolCalls
      : toolCallsById && toolCallsById.size > 0
        ? new Map(
            Array.from(toolCallsById.entries(), ([callId, meta]) => [
              String(callId),
              meta.toolName,
            ]),
          )
        : undefined;
  if (observedToolCalls && observedToolCalls.size > 0) {
    observeMcpResponseForSharedChat(normalized, invocation, observedToolCalls, requestId);
  }
  const bodyIsEmpty =
    normalized.body._tag === "Empty" ||
    (normalized.body._tag === "Uint8Array" && normalized.body.contentLength === 0) ||
    (normalized.body._tag === "Raw" && normalized.body.contentLength === 0);
  return normalized.status === 200 && bodyIsEmpty
    ? HttpServerResponse.setStatus(normalized, 202)
    : normalized;
};

function readOptionalMethod<T extends object, K extends keyof T>(
  target: T | null | undefined,
  key: K,
): NonNullable<T[K]> | undefined {
  if (!target) return undefined;
  try {
    const value = target[key];
    return typeof value === "function" && !Effect.isEffect(value)
      ? (value as NonNullable<T[K]>)
      : undefined;
  } catch {
    return undefined;
  }
}

const makeMcpAuthMiddleware = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const layerProjectionOption = yield* Effect.serviceOption(ProjectionSnapshotQuery);
  const checkThreadInactive = (
    resolved: McpInvocationContext.McpInvocationScope,
    projectionOption: Option.Option<ProjectionSnapshotQuery["Service"]>,
  ): Effect.Effect<"archived" | "deleted" | null, ProjectionRepositoryError> => {
    if (Option.isNone(projectionOption) || isSharedHost(resolved.threadId)) {
      return Effect.succeed(null);
    }
    const projection = projectionOption.value;
    const getLifecycleState = readOptionalMethod(projection, "getThreadLifecycleState");
    if (getLifecycleState !== undefined) {
      return getLifecycleState(resolved.threadId).pipe(
        Effect.map((state) => (state === "archived" || state === "deleted" ? state : null)),
      );
    }
    const getThreadShellById = readOptionalMethod(projection, "getThreadShellById");
    if (getThreadShellById === undefined) {
      return Effect.succeed(null);
    }
    const getThreadDetailById = readOptionalMethod(projection, "getThreadDetailById");
    return Effect.gen(function* () {
      const shell = yield* getThreadShellById(resolved.threadId);
      if (Option.isSome(shell)) {
        return shell.value.archivedAt != null ? ("archived" as const) : null;
      }
      if (getThreadDetailById !== undefined) {
        const detail = yield* getThreadDetailById(resolved.threadId, {
          activityLimit: 0,
          messageLimit: 0,
          includeArchived: true,
        });
        if (Option.isSome(detail)) {
          return detail.value.archivedAt != null ? ("archived" as const) : null;
        }
      }
      return resolved.providerInstanceId === TERMINAL_AGENT_PROVIDER_INSTANCE_ID
        ? null
        : ("archived" as const);
    });
  };

  return Effect.fn("McpHttpServer.authenticateRequest")(function* (
    httpEffect: AuthenticatedHttpEffect,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const maxBodyBytes = yield* McpMaxBodyBytes;
    const authorization = request.headers.authorization;
    const token =
      authorization?.startsWith("Bearer ") === true
        ? authorization.slice("Bearer ".length).trim()
        : "";
    const resolved = yield* registry.resolve(token);
    if (!resolved) {
      // Without this the only symptom of a dead credential is the agent
      // quietly losing the whole `t3-code` toolkit for the rest of its
      // session, with nothing on the server to explain why.
      yield* Effect.logWarning("rejected MCP request with an unusable credential", {
        reason: token.length === 0 ? "missing_bearer_token" : "unknown_or_expired_token",
      });
      return unauthorized;
    }
    const projectionOption = Option.isSome(layerProjectionOption)
      ? layerProjectionOption
      : yield* Effect.serviceOption(ProjectionSnapshotQuery);
    const inactiveCheck = yield* checkThreadInactive(resolved, projectionOption).pipe(
      Effect.result,
    );
    if (inactiveCheck._tag === "Failure") {
      yield* Effect.logWarning(
        "rejected MCP request because thread activity could not be verified",
        {
          threadId: resolved.threadId,
          cause: inactiveCheck.failure,
        },
      );
      return threadStateUnavailableResponse;
    }
    if (inactiveCheck.success !== null) {
      yield* registry.revokeThread(resolved.threadId);
      yield* Effect.logWarning("rejected MCP request for an inactive thread", {
        threadId: resolved.threadId,
        reason: inactiveCheck.success,
      });
      return inactiveThreadResponse(inactiveCheck.success);
    }
    // One credential serves connections with different limits (a provider's own client and
    // the shell bridge), so each says its own on the request.
    const { limitMs, usualMs } = readToolCallLimits(request.headers);
    const invocation = limitMs === undefined ? resolved : { ...resolved, toolCallLimitMs: limitMs };

    let requestedToolCalls: ReadonlyMap<string, string> = new Map();
    // Read before the call runs: by the time it answers, the chat may be on its next request.
    const requestId = getLiveSharedTurn(invocation.threadId)?.turnId ?? null;
    let toolCallsById: ReadonlyMap<string | number, McpToolCallMetadata> | undefined;
    let toolListRequested = false;
    if (request.method === "POST") {
      const declaredLength = request.headers["content-length"];
      if (declaredLength !== undefined) {
        const declaredBytes = Number(declaredLength);
        if (Number.isFinite(declaredBytes) && declaredBytes > maxBodyBytes) {
          return mcpBodyTooLargeResponse(maxBodyBytes);
        }
      }
      const rawBodyResult = yield* request.text.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, FileSystem.Size(maxBodyBytes)),
        Effect.matchCauseEffect({
          onFailure: (cause) =>
            isMaxBodySizeCause(cause)
              ? Effect.succeed({ _tag: "too-large" as const })
              : Effect.failCause(cause).pipe(Effect.orDie),
          onSuccess: (text) => Effect.succeed({ _tag: "ok" as const, text }),
        }),
      );
      if (rawBodyResult._tag === "too-large") {
        return mcpBodyTooLargeResponse(maxBodyBytes);
      }
      if (Buffer.byteLength(rawBodyResult.text, "utf8") > maxBodyBytes) {
        return mcpBodyTooLargeResponse(maxBodyBytes);
      }
      const trimmedBody = rawBodyResult.text.trim();
      if (trimmedBody.length > 0) {
        const parsedResult = yield* decodeMcpJsonBody(trimmedBody).pipe(Effect.result);
        if (parsedResult._tag === "Failure") {
          return mcpMalformedJsonResponse;
        }
        toolCallsById = extractMcpToolCalls(parsedResult.success);
        toolListRequested = requestsToolList(parsedResult.success);
        requestedToolCalls = extractRequestedToolCalls(parsedResult.success);
        for (const [callId, toolName] of requestedToolCalls) {
          publishSharedThreadObservation(invocation.threadId, {
            kind: "tool.started",
            toolName,
            callId,
            requestId,
          });
        }
      }
    }

    return yield* httpEffect.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provideService(HttpIncomingMessage.MaxBodySize, FileSystem.Size(maxBodyBytes)),
      // Before the map below, so a shared chat still sees the call finish.
      endOverdueToolCall(usualMs, toolCallsById),
      Effect.map((response) =>
        normalizeMcpHttpResponse(
          response,
          invocation,
          toolCallsById,
          requestedToolCalls,
          requestId,
        ),
      ),
      Effect.tap((response) =>
        toolListRequested && carriesToolList(response)
          ? registry.noteToolsListed(resolved.providerSessionId)
          : Effect.void,
      ),
    );
  }) satisfies McpAuthMiddleware;
}).pipe(Effect.withSpan("McpHttpServer.makeAuthMiddleware"));

const McpAuthMiddlewareLive = HttpRouter.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(makeMcpAuthMiddleware).layer;

const isNoAvailableHostError = Schema.is(PreviewAutomationNoAvailableHostError);

const previewSnapshotFailure = <E>(cause: Cause.Cause<E>) => {
  if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
    return Effect.failCause(cause).pipe(Effect.orDie);
  }
  const failures = cause.reasons.filter(Cause.isFailReason);
  const firstFailure = failures[0]?.error;
  const errorTag =
    typeof firstFailure === "object" &&
    firstFailure !== null &&
    "_tag" in firstFailure &&
    typeof firstFailure._tag === "string"
      ? firstFailure._tag
      : "PreviewSnapshotError";
  const result = new McpSchema.CallToolResult({
    isError: true,
    structuredContent: {
      error: {
        _tag: errorTag,
        operation: "snapshot",
        failureCount: failures.length,
      },
    },
    content: [
      {
        type: "text",
        // The server writes this one from its own state. Any other message
        // could repeat what the page contains, so it stays hidden.
        text: isNoAvailableHostError(firstFailure)
          ? firstFailure.message
          : "Preview snapshot failed.",
      },
    ],
  });
  return Effect.logWarning("preview snapshot failed", {
    operation: "snapshot",
    errorTag,
    failureCount: failures.length,
  }).pipe(Effect.as(result));
};

const registerPreviewSnapshot = Effect.fn("McpHttpServer.registerPreviewSnapshot")(function* () {
  const server = yield* McpServer.McpServer;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const built = yield* PreviewSnapshotToolkit;
  const tool = PreviewSnapshotTool;
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: Tool.getJsonSchema(tool),
      annotations: {
        ...Context.getOption(tool.annotations, Tool.Title).pipe(
          Option.map((title) => ({ title })),
          Option.getOrUndefined,
        ),
        readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
        destructiveHint: Context.get(tool.annotations, Tool.Destructive),
        idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
        openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
      },
    }),
    annotations: tool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return built.handle("preview_snapshot", payload).pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(PreviewAutomationBroker.PreviewAutomationBroker, broker),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.matchCauseEffect({
            onFailure: previewSnapshotFailure,
            onSuccess: ({ encodedResult }) => {
              const snapshot = encodedResult as {
                readonly screenshot?: {
                  readonly mimeType: "image/jpeg";
                  readonly data: string;
                  readonly width: number;
                  readonly height: number;
                };
                readonly [key: string]: unknown;
              };
              const { screenshot, ...page } = snapshot;
              // A page that will never render still has a URL, visible text
              // and an accessibility tree, and those are what the caller needs
              // to decide what to do instead of asking again. Send them, and
              // say plainly that the picture is missing.
              const metadata =
                screenshot === undefined
                  ? page
                  : {
                      ...page,
                      screenshot: {
                        mimeType: screenshot.mimeType,
                        width: screenshot.width,
                        height: screenshot.height,
                      },
                    };
              // No structuredContent: it would repeat the whole page a second
              // time in every provider's stored history (the model only reads
              // the text block), and a snapshot is taken every few actions.
              return Effect.succeed(
                new McpSchema.CallToolResult({
                  isError: false,
                  content:
                    screenshot === undefined
                      ? [{ type: "text", text: JSON.stringify(metadata) }]
                      : [
                          { type: "text", text: JSON.stringify(metadata) },
                          {
                            type: "image",
                            data: new Uint8Array(Buffer.from(screenshot.data, "base64")),
                            mimeType: screenshot.mimeType,
                          },
                        ],
                }),
              );
            },
          }),
        );
      }),
  });
});

const PreviewStandardToolkitRegistrationLive = McpServer.toolkit(PreviewStandardToolkit).pipe(
  Layer.provide(PreviewStandardToolkitHandlersLive),
);

const PreviewSnapshotRegistrationLive = Layer.effectDiscard(registerPreviewSnapshot()).pipe(
  Layer.provide(PreviewSnapshotToolkitHandlersLive),
);

export const PreviewToolkitRegistrationLive = Layer.mergeAll(
  PreviewStandardToolkitRegistrationLive,
  PreviewSnapshotRegistrationLive,
);

export const ThreadHistoryToolkitRegistrationLive = McpServer.toolkit(ThreadHistoryToolkit).pipe(
  Layer.provide(ThreadHistoryToolkitHandlersLive),
  Layer.provide(ThreadHistoryQuery.layer),
);

export const ReplyToolkitRegistrationLive = McpServer.toolkit(ReplyToolkit).pipe(
  Layer.provide(ReplyToolkitHandlersLive),
);

export const DisplayImageToolkitRegistrationLive = McpServer.toolkit(DisplayImageToolkit).pipe(
  Layer.provide(DisplayImageToolkitHandlersLive),
);

export const JevToolkitRegistrationLive = McpServer.toolkit(JevToolkit).pipe(
  Layer.provide(JevToolkitHandlersLive),
);

export const ThreadCollaborationToolkitRegistration = McpServer.toolkit(
  ThreadCollaborationToolkit,
).pipe(Layer.provide(ThreadCollaborationToolkitHandlersLive));

export const ThreadCollaborationToolkitRegistrationLive =
  ThreadCollaborationToolkitRegistration.pipe(Layer.provide(ThreadHistoryQuery.layer));

export const AppUpdateToolkitRegistrationLive = McpServer.toolkit(AppUpdateToolkit).pipe(
  Layer.provide(AppUpdateToolkitHandlersLive),
  Layer.provide(DesktopAppUpdateConfirmation.layer.pipe(Layer.provide(ActionApprovalPrompt.layer))),
);

export const ActionApprovalToolkitRegistrationLive = McpServer.toolkit(ActionApprovalToolkit).pipe(
  Layer.provide(ActionApprovalToolkitHandlersLive),
  Layer.provide(ActionApprovalPrompt.layer),
);

export const UserQuestionToolkitRegistrationLive = McpServer.toolkit(UserQuestionToolkit).pipe(
  Layer.provide(UserQuestionToolkitHandlersLive),
  Layer.provide(UserQuestionPrompt.layer),
);

export const CredentialRequestToolkitRegistrationLive = McpServer.toolkit(
  CredentialRequestToolkit,
).pipe(
  Layer.provide(CredentialRequestToolkitHandlersLive),
  Layer.provide(CredentialRequestPrompt.layer),
);

export const WorkspaceOrchestrationToolkitRegistrationLive = McpServer.toolkit(
  WorkspaceOrchestrationToolkit,
).pipe(Layer.provide(WorkspaceOrchestrationToolkitHandlersLive));

export const ThreadTerminalsToolkitRegistrationLive = McpServer.toolkit(
  ThreadTerminalsToolkit,
).pipe(Layer.provide(ThreadTerminalsToolkitHandlersLive));

export const ProjectActionsToolkitRegistrationLive = McpServer.toolkit(ProjectActionsToolkit).pipe(
  Layer.provide(ProjectActionsToolkitHandlersLive),
);

export const ShipItToolkitRegistrationLive = McpServer.toolkit(ShipItToolkit).pipe(
  Layer.provide(ShipItToolkitHandlersLive),
);

export const WorkspaceConsultToolkitRegistrationLive = McpServer.toolkit(
  WorkspaceConsultToolkit,
).pipe(Layer.provide(WorkspaceConsultToolkitHandlersLive), Layer.provide(ThreadHistoryQuery.layer));

export const ProjectChatToolkitRegistrationLive = McpServer.toolkit(ProjectChatToolkit).pipe(
  Layer.provide(ProjectChatToolkitHandlersLive),
);

export const AgentWorkspaceToolkitRegistrationLive = McpServer.toolkit(AgentWorkspaceToolkit).pipe(
  Layer.provide(AgentWorkspaceToolkitHandlersLive),
);

export const ContactsToolkitRegistrationLive = McpServer.toolkit(ContactsToolkit).pipe(
  Layer.provide(ContactsToolkitHandlersLive),
  Layer.provide(ContactChangePrompt.layer),
);

export const AgentBuilderToolkitRegistrationLive = McpServer.toolkit(AgentBuilderToolkit).pipe(
  Layer.provide(AgentBuilderToolkitHandlersLive),
);

export const AgentCollaborationToolkitRegistrationLive = McpServer.toolkit(
  AgentCollaborationToolkit,
).pipe(Layer.provide(AgentCollaborationToolkitHandlersLive));

export const ThreadArtifactToolkitRegistrationLive = McpServer.toolkit(ThreadArtifactToolkit).pipe(
  Layer.provide(ThreadArtifactToolkitHandlersLive),
);

export const VibeToolkitRegistrationLive = McpServer.toolkit(VibeToolkit).pipe(
  Layer.provide(VibeToolkitHandlersLive),
);

export const VibeBoardToolkitRegistrationLive = McpServer.toolkit(VibeBoardToolkit).pipe(
  Layer.provide(VibeBoardToolkitHandlersLive),
);

export const SharedEvidenceToolkitRegistrationLive = McpServer.toolkit(SharedEvidenceToolkit).pipe(
  Layer.provide(SharedEvidenceToolkitHandlersLive),
);

export const McpTransportLive = McpServer.layerHttp({
  name: "Solla Code",
  version: packageJson.version,
  path: "/mcp",
}).pipe(Layer.provide(McpAuthMiddlewareLive));

export const layer = Layer.mergeAll(
  JevToolkitRegistrationLive,
  PreviewToolkitRegistrationLive,
  ThreadHistoryToolkitRegistrationLive,
  ReplyToolkitRegistrationLive,
  DisplayImageToolkitRegistrationLive,
  ThreadCollaborationToolkitRegistrationLive,
  ActionApprovalToolkitRegistrationLive,
  UserQuestionToolkitRegistrationLive,
  CredentialRequestToolkitRegistrationLive,
  AppUpdateToolkitRegistrationLive,
  WorkspaceOrchestrationToolkitRegistrationLive,
  ThreadTerminalsToolkitRegistrationLive,
  ProjectActionsToolkitRegistrationLive,
  ShipItToolkitRegistrationLive,
  WorkspaceConsultToolkitRegistrationLive,
  ProjectChatToolkitRegistrationLive,
  AgentWorkspaceToolkitRegistrationLive,
  ContactsToolkitRegistrationLive,
  AgentBuilderToolkitRegistrationLive,
  AgentCollaborationToolkitRegistrationLive,
  ThreadArtifactToolkitRegistrationLive,
  VibeToolkitRegistrationLive,
  VibeBoardToolkitRegistrationLive,
  SharedEvidenceToolkitRegistrationLive,
).pipe(Layer.provideMerge(McpTransportLive));
