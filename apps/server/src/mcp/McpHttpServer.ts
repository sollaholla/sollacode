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

import { isVibeReviewThreadId } from "@t3tools/contracts";
import packageJson from "../../package.json" with { type: "json" };
import { reviewerTools } from "../vibe/reviewerPolicy.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { mcpServerInstructionsForScope } from "./McpServerInstructions.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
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
import { SharedBackendMuxToolkitHandlersLive } from "./toolkits/sharedBackendMux/handlers.ts";
import {
  SHARED_BACKEND_MUX_TOOL_NAMES,
  SharedBackendMuxToolkit,
} from "./toolkits/sharedBackendMux/tools.ts";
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

function filterToolListByPredicate(value: unknown, predicate: (name: string) => boolean): boolean {
  if (!isRecord(value) || !isRecord(value.result) || !Array.isArray(value.result.tools)) {
    return false;
  }
  const filtered = value.result.tools.filter(
    (entry) => isRecord(entry) && typeof entry.name === "string" && predicate(entry.name),
  );
  if (filtered.length === value.result.tools.length) return false;
  value.result.tools = filtered;
  return true;
}

function findDisallowedToolCallFrame(
  payload: unknown,
  isPoolCredential: boolean,
): { readonly id: string | number | null; readonly toolName: string } | undefined {
  const frames = Array.isArray(payload) ? payload : [payload];
  for (const frame of frames) {
    if (!isRecord(frame) || frame.method !== "tools/call") continue;
    const params = isRecord(frame.params) ? frame.params : undefined;
    const toolName = typeof params?.name === "string" ? params.name : undefined;
    if (!toolName) continue;
    const isMuxTool = SHARED_BACKEND_MUX_TOOL_NAMES.has(toolName);
    if ((isPoolCredential && !isMuxTool) || (!isPoolCredential && isMuxTool)) {
      const id = typeof frame.id === "string" || typeof frame.id === "number" ? frame.id : null;
      return { id, toolName };
    }
  }
  return undefined;
}

function normalizeMcpJsonResponse(
  response: HttpServerResponse.HttpServerResponse,
  invocation: McpInvocationContext.McpInvocationScope | undefined,
): HttpServerResponse.HttpServerResponse {
  if (
    response.status !== 200 ||
    response.body._tag !== "Uint8Array" ||
    !response.body.contentType.includes("json") ||
    response.body.contentLength === 0
  ) {
    return response;
  }

  try {
    const payload = JSON.parse(new TextDecoder().decode(response.body.body)) as unknown;
    const instructions =
      invocation === undefined ? undefined : mcpServerInstructionsForScope(invocation);
    const isPoolCredential =
      invocation !== undefined && invocation.capabilities.has("shared-backend-mux");
    const isReviewer =
      !isPoolCredential && invocation !== undefined && isVibeReviewThreadId(invocation.threadId);
    const applyEntryNormalization = (entry: unknown): boolean => {
      let entryChanged = false;
      if (instructions !== undefined) {
        entryChanged = injectInitializeInstructions(entry, instructions) || entryChanged;
      }
      if (isPoolCredential) {
        entryChanged =
          filterToolListByPredicate(entry, (name) => SHARED_BACKEND_MUX_TOOL_NAMES.has(name)) ||
          entryChanged;
      } else if (isReviewer) {
        entryChanged =
          filterToolListByPredicate(
            entry,
            (name) => !SHARED_BACKEND_MUX_TOOL_NAMES.has(name) && reviewerTools.includes(name),
          ) || entryChanged;
      } else if (invocation !== undefined) {
        entryChanged =
          filterToolListByPredicate(entry, (name) => !SHARED_BACKEND_MUX_TOOL_NAMES.has(name)) ||
          entryChanged;
      }
      entryChanged = removeInvalidStructuredContent(entry) || entryChanged;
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

export const normalizeMcpHttpResponse = (
  response: HttpServerResponse.HttpServerResponse,
  invocation?: McpInvocationContext.McpInvocationScope,
): HttpServerResponse.HttpServerResponse => {
  const normalized = normalizeMcpJsonResponse(response, invocation);
  const bodyIsEmpty =
    normalized.body._tag === "Empty" ||
    (normalized.body._tag === "Uint8Array" && normalized.body.contentLength === 0) ||
    (normalized.body._tag === "Raw" && normalized.body.contentLength === 0);
  return normalized.status === 200 && bodyIsEmpty
    ? HttpServerResponse.setStatus(normalized, 202)
    : normalized;
};

const makeMcpAuthMiddleware = McpSessionRegistry.McpSessionRegistry.pipe(
  Effect.map(
    (registry): McpAuthMiddleware =>
      Effect.fn("McpHttpServer.authenticateRequest")(function* (httpEffect) {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const maxBodyBytes = yield* McpMaxBodyBytes;
        const authorization = request.headers.authorization;
        const token =
          authorization?.startsWith("Bearer ") === true
            ? authorization.slice("Bearer ".length).trim()
            : "";
        const invocation = yield* registry.resolve(token);
        if (!invocation) {
          // Without this the only symptom of a dead credential is the agent
          // quietly losing the whole `t3-code` toolkit for the rest of its
          // session, with nothing on the server to explain why.
          yield* Effect.logWarning("rejected MCP request with an unusable credential", {
            reason: token.length === 0 ? "missing_bearer_token" : "unknown_or_expired_token",
          });
          return unauthorized;
        }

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
            const parsedPayload = parsedResult.success;
            const isPoolCredential = invocation.capabilities.has("shared-backend-mux");
            const disallowed = findDisallowedToolCallFrame(parsedPayload, isPoolCredential);
            if (disallowed !== undefined) {
              yield* Effect.logWarning(
                "rejected MCP tool call outside credential capability boundary",
                {
                  toolName: disallowed.toolName,
                  isPoolCredential,
                  threadId: invocation.threadId,
                  providerSessionId: invocation.providerSessionId,
                },
              );
              return HttpServerResponse.jsonUnsafe({
                jsonrpc: "2.0",
                id: disallowed.id,
                error: {
                  code: -32601,
                  message: isPoolCredential
                    ? `Tool '${disallowed.toolName}' is not permitted for a shared-backend pool credential.`
                    : `Tool '${disallowed.toolName}' requires a shared-backend pool credential.`,
                },
              });
            }
          }
        }

        return yield* httpEffect.pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(HttpIncomingMessage.MaxBodySize, FileSystem.Size(maxBodyBytes)),
          Effect.map((response) => normalizeMcpHttpResponse(response, invocation)),
        );
      }),
  ),
  Effect.withSpan("McpHttpServer.makeAuthMiddleware"),
);

const McpAuthMiddlewareLive = HttpRouter.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(makeMcpAuthMiddleware).layer;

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
    content: [{ type: "text", text: "Preview snapshot failed." }],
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
  Layer.provide(DesktopAppUpdateConfirmation.layer),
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

export const SharedBackendMuxToolkitRegistrationLive = McpServer.toolkit(
  SharedBackendMuxToolkit,
).pipe(Layer.provide(SharedBackendMuxToolkitHandlersLive));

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
  SharedBackendMuxToolkitRegistrationLive,
).pipe(Layer.provideMerge(McpTransportLive));
