import {
  EventId,
  type OpenCodeSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderSession,
  RuntimeItemId,
  RuntimeRequestId,
  RuntimeTaskId,
  ThreadId,
  type ToolLifecycleItemType,
  TurnId,
  type UserInputQuestion,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type {
  AssistantMessage,
  OpencodeClient,
  Part,
  PermissionRequest,
  QuestionRequest,
} from "@opencode-ai/sdk/v2";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { normalizeOpenCodeToolPayload } from "@t3tools/shared/toolActivity";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import {
  hasRetryableUpstreamStatus,
  isRetryableUpstreamStatus,
  providerOverloadExhaustedMessage,
  providerOverloadRetryReason,
} from "../providerOverloadRetry.ts";
import { type EventNdjsonLogger, makeEventNdjsonLogger } from "./EventNdjsonLogger.ts";
import { collaborationModeInstructions } from "../collaborationMode.ts";
import { makeProposedPlanCapture } from "../proposedPlanBlocks.ts";
import { isTodoWriteTool, planStepsFromTodoInput } from "../todoPlanSteps.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "../Errors.ts";
import { type OpenCodeAdapterShape } from "../Services/OpenCodeAdapter.ts";
import {
  buildOpenCodePermissionRules,
  OpenCodeRuntime,
  OpenCodeRuntimeError,
  openCodeQuestionId,
  openCodeRuntimeErrorDetail,
  parseOpenCodeModelSlug,
  runOpenCodeSdk,
  toOpenCodeFileParts,
  toOpenCodePermissionReply,
  toOpenCodeQuestionAnswers,
  type OpenCodeServerConnection,
} from "../opencodeRuntime.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { openCodeSessionUsage, openCodeTokenUsage } from "../opencodeUsage.ts";
import { isOpenCodeDecisionModel } from "../opencodeModels.ts";

const PROVIDER = ProviderDriverKind.make("opencode");

/**
 * Version tag stamped into the OpenCode resume cursor. Bump if the cursor
 * shape changes so stale-shaped cursors written by older builds are ignored
 * rather than misread (mirrors GROK_RESUME_VERSION / CURSOR_RESUME_VERSION).
 */
const OPENCODE_RESUME_VERSION = 1 as const;

/**
 * Decode a persisted resume cursor into the upstream `ses_…` id. Anything
 * that isn't a current-version cursor with a non-empty id means "no resume"
 * rather than an error. Re-adopting the session id IS the resume mechanism —
 * OpenCode scopes a conversation's history by session id.
 */
function parseOpenCodeResume(
  raw: unknown,
): { readonly sessionId: string; readonly fork: boolean } | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== OPENCODE_RESUME_VERSION) {
    return undefined;
  }
  if (typeof record.sessionId !== "string" || record.sessionId.trim().length === 0) {
    return undefined;
  }
  return { sessionId: record.sessionId.trim(), fork: record.fork === true };
}

/**
 * Whether an error definitively reports a missing session. Only a confirmed
 * miss may silently start a fresh session; any other failure (the SDK client
 * is `throwOnError: true`, so `session.get` rejects on every non-2xx) must
 * propagate, or a transient blip resets a live thread to an empty one — the
 * #3604 silent context loss. Decides on structured signals only, never free
 * text: a numeric 404 or the exact `NotFoundError` name, found via a bounded walk
 * over `cause`/`body`/`error`/`data`. An explicit non-404 status seals its
 * subtree so a wrapped "NotFound" name can't reclassify a real failure.
 * Exported for unit testing.
 */
export function isOpenCodeNotFound(cause: unknown): boolean {
  const seen = new Set<unknown>();
  const queue: Array<unknown> = [cause];
  for (let steps = 0; queue.length > 0 && steps < 32; steps += 1) {
    const node = queue.shift();
    if (node === null || typeof node !== "object" || seen.has(node)) {
      continue;
    }
    seen.add(node);
    const record = node as Record<string, unknown>;

    const response = record.response;
    const statuses = [
      record.status,
      record.statusCode,
      response !== null && typeof response === "object"
        ? (response as { readonly status?: unknown }).status
        : undefined,
    ].filter((status): status is number => typeof status === "number");
    if (statuses.includes(404)) {
      return true;
    }
    if (statuses.length > 0) {
      continue;
    }

    const name = record.name;
    if (typeof name === "string" && name.toLowerCase() === "notfounderror") {
      return true;
    }

    for (const key of ["cause", "body", "error", "data"] as const) {
      if (record[key] !== undefined) {
        queue.push(record[key]);
      }
    }
  }
  return false;
}

/**
 * Whether two directory spellings name the same location. Raw string
 * equality misreads a trailing slash, `.`/`..` segment, or symlinked cwd
 * (macOS `/tmp` → `/private/tmp`) as a cwd change, needlessly forking the
 * session on every resume. Lexically equal paths short-circuit; otherwise
 * both sides go through `realPath`, each falling back to its lexical form
 * on failure (deleted directory, external-server path) — so the probe can
 * only widen matches, never split them. Takes the services as arguments so
 * adapter methods stay service-free. Exported for unit testing.
 */
export function isSameOpenCodeDirectory(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  left: string,
  right: string,
): Effect.Effect<boolean> {
  const lexicalLeft = path.resolve(left);
  const lexicalRight = path.resolve(right);
  if (lexicalLeft === lexicalRight) {
    return Effect.succeed(true);
  }
  const canonicalize = (lexical: string) =>
    fileSystem.realPath(lexical).pipe(Effect.orElseSucceed(() => lexical));
  return Effect.zipWith(
    canonicalize(lexicalLeft),
    canonicalize(lexicalRight),
    (canonicalLeft, canonicalRight) => canonicalLeft === canonicalRight,
  );
}

interface OpenCodeTurnSnapshot {
  readonly id: TurnId;
  readonly items: Array<unknown>;
}

type OpenCodeSubscribedEvent =
  Awaited<ReturnType<OpencodeClient["event"]["subscribe"]>> extends {
    readonly stream: AsyncIterable<infer TEvent>;
  }
    ? TEvent
    : never;

function trimText(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function openCodeEventSessionId(event: OpenCodeSubscribedEvent): string | undefined {
  // The SDK puts message identity and session identity in different fields.
  // Some CLI versions also supply a top-level sessionID; it is not required.
  if (event.type === "message.updated" && event.properties.info.sessionID) {
    return event.properties.info.sessionID;
  }
  if (event.type === "message.part.updated" && event.properties.part.sessionID) {
    return event.properties.part.sessionID;
  }
  const properties = "properties" in event ? event.properties : undefined;
  if (!properties || typeof properties !== "object") {
    return undefined;
  }

  const sessionID = (properties as { readonly sessionID?: unknown }).sessionID;
  const sessionIDFromProperties = typeof sessionID === "string" ? sessionID : undefined;
  if (sessionIDFromProperties) {
    return sessionIDFromProperties;
  }

  if (
    event.type === "session.created" ||
    event.type === "session.updated" ||
    event.type === "session.deleted"
  ) {
    return event.properties.info.id;
  }
  return undefined;
}

function openCodeEventSessionTitle(event: OpenCodeSubscribedEvent): string | undefined {
  if (event.type !== "session.updated") {
    return undefined;
  }

  return trimText(event.properties.info.title);
}

interface OpenCodeSessionContext {
  session: ProviderSession;
  readonly client: OpencodeClient;
  readonly server: OpenCodeServerConnection;
  readonly directory: string;
  readonly openCodeSessionId: string;
  readonly pendingPermissions: Map<string, PermissionRequest>;
  readonly pendingQuestions: Map<string, QuestionRequest>;
  readonly messageRoleById: Map<string, "user" | "assistant">;
  readonly partById: Map<string, Part>;
  readonly emittedTextByPartId: Map<string, string>;
  readonly completedAssistantPartIds: Set<string>;
  readonly turns: Array<OpenCodeTurnSnapshot>;
  /**
   * Subagent sessions OpenCode's `task` tool spawned under this session,
   * keyed by child session id. Events for these sessions would otherwise be
   * dropped as "another session's", which is exactly what hid a 13-minute
   * subagent retry loop behind a bare "Working" row on 2026-09-17.
   */
  readonly childSessionTaskIds: Map<string, RuntimeTaskId>;
  /** Display title per child session id, taken from the task tool call. */
  readonly childTaskTitleById: Map<string, string>;
  /** `todowrite` calls already turned into a plan update, by call id. */
  readonly emittedTodoPlanCallIds: Set<string>;
  /**
   * Consecutive completed assistant messages with no tokens and no content,
   * per OpenCode session id (the parent's own id or a subagent child's).
   * OpenCode keeps looping on those when its upstream answers with nothing;
   * see `trackEmptyAssistantStep`.
   */
  readonly consecutiveEmptyStepsBySession: Map<string, number>;
  readonly countedEmptyStepMessageIds: Set<string>;
  activeTurnId: TurnId | undefined;
  lastUsageMessage: { id: string; completedAt: number; signature: string } | undefined;
  sessionUsage: ReturnType<typeof openCodeSessionUsage>;
  activeAgent: string | undefined;
  activeVariant: string | undefined;
  /**
   * The turn `interruptTurn` already closed with `turn.aborted`. OpenCode
   * answers the abort with a `session.error` carrying `MessageAbortedError`;
   * that event must not close the same turn a second time.
   */
  interruptedTurnId: TurnId | undefined;
  /** The abort RPC is in flight; native idle/error events may precede its response. */
  interruptingTurnId: TurnId | undefined;
  /**
   * One-shot guard flipped by `stopOpenCodeContext` / `emitUnexpectedExit`.
   * The session lifecycle is owned by `sessionScope`; this Ref exists only
   * so concurrent callers can race the transition safely via `getAndSet`.
   */
  readonly stopped: Ref.Ref<boolean>;
  /**
   * Sole lifecycle handle for the session. Closing this scope:
   *   - aborts the `AbortController` registered as a finalizer
   *     (cancels the in-flight `event.subscribe` fetch),
   *   - interrupts the event-pump and server-exit fibers forked
   *     via `Effect.forkIn(sessionScope)`,
   *   - tears down the OpenCode server process for scope-owned servers.
   */
  readonly sessionScope: Scope.Closeable;
}

export interface OpenCodeAdapterLiveOptions {
  readonly instanceId?: ProviderInstanceId;
  readonly environment?: NodeJS.ProcessEnv;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

/**
 * Map a tagged OpenCodeRuntimeError produced by {@link runOpenCodeSdk} into
 * the adapter-boundary `ProviderAdapterRequestError`. SDK-method-level call
 * sites pipe through this in `Effect.mapError` so they never build the error
 * shape by hand.
 */
const toRequestError = (cause: OpenCodeRuntimeError): ProviderAdapterRequestError =>
  new ProviderAdapterRequestError({
    provider: PROVIDER,
    method: cause.operation,
    detail: cause.detail,
    ...(hasRetryableUpstreamStatus(cause.cause)
      ? { failureKind: "retryable-upstream" as const }
      : {}),
    cause: cause.cause,
  });

/**
 * Map a `Cause.squash`-ed failure into a `ProviderAdapterProcessError`. The
 * typed cause is usually an `OpenCodeRuntimeError` (from {@link runOpenCodeSdk}),
 * in which case we preserve its `detail`; otherwise we fall back to
 * {@link openCodeRuntimeErrorDetail} for unknown causes (defects, etc.).
 */
const toProcessError = (threadId: ThreadId, cause: unknown): ProviderAdapterProcessError =>
  new ProviderAdapterProcessError({
    provider: PROVIDER,
    threadId,
    detail: OpenCodeRuntimeError.is(cause) ? cause.detail : openCodeRuntimeErrorDetail(cause),
    cause,
  });

type EventBaseInput = {
  readonly threadId: ThreadId;
  readonly turnId?: TurnId | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly raw?: unknown;
};

function toToolLifecycleItemType(toolName: string): ToolLifecycleItemType {
  const normalized = toolName.toLowerCase();
  if (normalized.includes("bash") || normalized.includes("command")) {
    return "command_execution";
  }
  if (
    normalized.includes("edit") ||
    normalized.includes("write") ||
    normalized.includes("patch") ||
    normalized.includes("multiedit")
  ) {
    return "file_change";
  }
  if (normalized.includes("web")) {
    return "web_search";
  }
  if (normalized.includes("mcp")) {
    return "mcp_tool_call";
  }
  if (normalized.includes("image")) {
    return "image_view";
  }
  if (
    normalized.includes("task") ||
    normalized.includes("agent") ||
    normalized.includes("subtask")
  ) {
    return "collab_agent_tool_call";
  }
  return "dynamic_tool_call";
}

type OpenCodeToolPart = Extract<Part, { type: "tool" }>;

/** OpenCode's `task` tool runs a subagent in a child session. */
function isSubagentTaskTool(toolName: string): boolean {
  return toToolLifecycleItemType(toolName) === "collab_agent_tool_call";
}

/** The child session a `task` tool call is running in, once OpenCode has spawned it. */
function childSessionIdFromToolPart(part: OpenCodeToolPart): string | undefined {
  const state = part.state;
  const metadata =
    "metadata" in state && state.metadata && typeof state.metadata === "object"
      ? (state.metadata as { readonly sessionId?: unknown })
      : undefined;
  return typeof metadata?.sessionId === "string" ? trimText(metadata.sessionId) : undefined;
}

function taskTitleFromToolPart(part: OpenCodeToolPart): string | undefined {
  const state = part.state;
  const title = state.status === "running" ? trimText(state.title) : undefined;
  if (title) {
    return title;
  }
  const input =
    "input" in state && state.input && typeof state.input === "object"
      ? (state.input as { readonly description?: unknown })
      : undefined;
  return typeof input?.description === "string" ? trimText(input.description) : undefined;
}

const SUBAGENT_SUMMARY_MAX_CHARS = 2_000;

/**
 * Empty completed steps in a row before the turn is failed. Each costs
 * OpenCode ~30s of waiting on a stream that never sends anything, so fifteen
 * is about seven and a half minutes of a "Working" row with nothing behind it.
 */
const EMPTY_STEP_FAILURE_THRESHOLD = 15;

/** A summarize call is one model round trip; past this it is treated as failed. */
const OPENCODE_COMPACTION_TIMEOUT = Duration.seconds(120);

type OpenCodeAssistantInfo = AssistantMessage;

/**
 * A completed assistant message that carried no tokens either way and no
 * content part: the upstream request produced nothing at all (an empty
 * stream, typically after "Endpoint is unavailable" retries), yet OpenCode
 * records it as a finished step and loops again.
 */
function isEmptyAssistantStep(
  context: OpenCodeSessionContext,
  info: OpenCodeAssistantInfo,
): boolean {
  if (info.time?.completed === undefined || info.error !== undefined) {
    return false;
  }
  const tokens = info.tokens;
  const tokenCount =
    (tokens?.input ?? 0) +
    (tokens?.output ?? 0) +
    (tokens?.reasoning ?? 0) +
    (tokens?.cache?.read ?? 0);
  if (tokenCount > 0) {
    return false;
  }
  for (const part of context.partById.values()) {
    if (part.messageID === info.id && part.type !== "step-start" && part.type !== "step-finish") {
      return false;
    }
  }
  return true;
}

function subagentSummary(value: string | undefined): string | undefined {
  const trimmed = trimText(value);
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > SUBAGENT_SUMMARY_MAX_CHARS
    ? `${trimmed.slice(0, SUBAGENT_SUMMARY_MAX_CHARS)}…`
    : trimmed;
}

function mapPermissionToRequestType(
  permission: string,
): "command_execution_approval" | "file_read_approval" | "file_change_approval" | "unknown" {
  switch (permission) {
    case "bash":
      return "command_execution_approval";
    case "read":
      return "file_read_approval";
    case "edit":
      return "file_change_approval";
    default:
      return "unknown";
  }
}

function mapPermissionDecision(reply: "once" | "always" | "reject"): string {
  switch (reply) {
    case "once":
      return "accept";
    case "always":
      return "acceptForSession";
    case "reject":
    default:
      return "decline";
  }
}

function resolveTurnSnapshot(
  context: OpenCodeSessionContext,
  turnId: TurnId,
): OpenCodeTurnSnapshot {
  const existing = context.turns.find((turn) => turn.id === turnId);
  if (existing) {
    return existing;
  }

  const created: OpenCodeTurnSnapshot = { id: turnId, items: [] };
  context.turns.push(created);
  return created;
}

function appendTurnItem(
  context: OpenCodeSessionContext,
  turnId: TurnId | undefined,
  item: unknown,
): void {
  if (!turnId) {
    return;
  }
  resolveTurnSnapshot(context, turnId).items.push(item);
}

const ensureSessionContext = Effect.fn("ensureSessionContext")(function* (
  sessions: ReadonlyMap<ThreadId, OpenCodeSessionContext>,
  threadId: ThreadId,
) {
  const session = sessions.get(threadId);
  if (!session) {
    return yield* new ProviderAdapterSessionNotFoundError({
      provider: PROVIDER,
      threadId,
    });
  }
  if (yield* Ref.get(session.stopped)) {
    return yield* new ProviderAdapterSessionClosedError({
      provider: PROVIDER,
      threadId,
    });
  }
  return session;
});

function normalizeQuestionRequest(request: QuestionRequest): ReadonlyArray<UserInputQuestion> {
  return request.questions.map((question, index) => ({
    id: openCodeQuestionId(index, question),
    header: question.header,
    question: question.question,
    options: question.options.map((option) => ({
      label: option.label,
      description: option.description,
    })),
    ...(question.multiple ? { multiSelect: true } : {}),
  }));
}

function resolveTextStreamKind(part: Part | undefined): "assistant_text" | "reasoning_text" {
  return part?.type === "reasoning" ? "reasoning_text" : "assistant_text";
}

function textFromPart(part: Part): string | undefined {
  switch (part.type) {
    case "text":
    case "reasoning":
      return part.text;
    default:
      return undefined;
  }
}

function commonPrefixLength(left: string, right: string): number {
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) {
    index += 1;
  }
  return index;
}

function resolveLatestAssistantText(previousText: string | undefined, nextText: string): string {
  if (previousText && previousText.length > nextText.length && previousText.startsWith(nextText)) {
    return previousText;
  }
  return nextText;
}

export function mergeOpenCodeAssistantText(
  previousText: string | undefined,
  nextText: string,
): {
  readonly latestText: string;
  readonly deltaToEmit: string;
} {
  const latestText = resolveLatestAssistantText(previousText, nextText);
  return {
    latestText,
    deltaToEmit: latestText.slice(commonPrefixLength(previousText ?? "", latestText)),
  };
}

export function appendOpenCodeAssistantTextDelta(
  previousText: string,
  delta: string,
): {
  readonly nextText: string;
  readonly deltaToEmit: string;
} {
  return {
    nextText: previousText + delta,
    deltaToEmit: delta,
  };
}

const isoFromEpochMs = (value: number) =>
  DateTime.make(value).pipe(
    Option.match({
      onNone: () => undefined,
      onSome: DateTime.formatIso,
    }),
  );

function messageRoleForPart(
  context: OpenCodeSessionContext,
  part: Pick<Part, "messageID" | "type">,
): "assistant" | "user" | undefined {
  const known = context.messageRoleById.get(part.messageID);
  if (known) {
    return known;
  }
  return part.type === "tool" ? "assistant" : undefined;
}

function detailFromToolPart(part: Extract<Part, { type: "tool" }>): string | undefined {
  switch (part.state.status) {
    case "completed":
      return part.state.output;
    case "error":
      return part.state.error;
    case "running":
      return part.state.title;
    default:
      return undefined;
  }
}

function toolStateCreatedAt(part: Extract<Part, { type: "tool" }>): string | undefined {
  switch (part.state.status) {
    case "running":
      return isoFromEpochMs(part.state.time.start);
    case "completed":
    case "error":
      return isoFromEpochMs(part.state.time.end);
    default:
      return undefined;
  }
}

/** OpenCode's `session.error` payload for a session it aborted on request. */
function isMessageAbortedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "MessageAbortedError"
  );
}

/**
 * OpenCode forwards an upstream API failure with the raw response body as
 * its message, e.g. `{"type":"invalid_request_error","message":"Streaming
 * response failed: [invalid_request_error] Prompt too long: …"}`. That blob
 * drew a JSON-shaped error card (2026-09-17). Unwrap the body's own `message`
 * when there is one; anything else passes through untouched.
 */
const decodeErrorBodyJson = Schema.decodeUnknownOption(Schema.UnknownFromJsonString);

export function unwrapOpenCodeErrorBody(message: string): string {
  const trimmed = message.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return message;
  }
  const parsed = Option.getOrUndefined(decodeErrorBodyJson(trimmed));
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "message" in parsed) {
    const inner = (parsed as { message?: unknown }).message;
    if (typeof inner === "string" && inner.trim().length > 0) {
      return inner.trim();
    }
  }
  return message;
}

export function sessionErrorMessage(error: unknown): string {
  if (!error || typeof error !== "object") {
    return "OpenCode session failed.";
  }
  const data = "data" in error && error.data && typeof error.data === "object" ? error.data : null;
  const message = data && "message" in data ? data.message : null;
  return typeof message === "string" && message.trim().length > 0
    ? unwrapOpenCodeErrorBody(message)
    : "OpenCode session failed.";
}

/**
 * OpenCode's gateway wraps an upstream HTTP failure as a structured
 * `api_error` whose only status is in its own message text:
 * `Streaming response failed: [api_error] upstream provider error (HTTP 503)`.
 * That reached Solla with no statusCode and no isRetryable flag, so a 503 fell
 * through the transient budget and paused a thread after the generic retries
 * (2026-09-17 15:55). This reads the status from that provider-authored text
 * only — the error arrives on `session.error`, never from model prose — and
 * applies the same status policy as a structured field would.
 */
export function openCodeGatewayUpstreamStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const data = "data" in error && error.data && typeof error.data === "object" ? error.data : error;
  const type = "type" in data ? data.type : undefined;
  const message = "message" in data ? data.message : undefined;
  if (typeof message !== "string") return undefined;
  if (type !== undefined && type !== "api_error" && type !== "APIError") return undefined;
  const match = /\bupstream (?:provider|request) (?:error|failed)\b[^()]*\(HTTP (\d{3})\)/i.exec(
    message,
  );
  if (!match) return undefined;
  const status = Number.parseInt(match[1] ?? "", 10);
  return Number.isFinite(status) ? status : undefined;
}

/**
 * OpenCode Zen answers a request it will not bill with a gateway 402, which
 * reached the transcript as `Streaming response failed: [api_error] upstream
 * provider error (HTTP 402)` (2026-09-17, eight times in one afternoon). That
 * is not a fault a retry can clear and not a sentence a user can act on: it
 * means the Zen account has no credit for this model. Say so, name the fix,
 * and keep the wording on the terminal-refusal list (`isTerminalProviderRefusal`)
 * so the resume retires instead of burning its retry budget on the same 402.
 */
export function openCodeBillingRefusalMessage(
  error: unknown,
  model?: string | undefined,
): string | undefined {
  if (openCodeGatewayUpstreamStatus(error) !== 402) return undefined;
  const modelLabel = model && model.trim().length > 0 ? `the ${model.trim()} model` : "this model";
  return (
    `OpenCode Zen declined this request because the account has no credit left for ${modelLabel} ` +
    "(HTTP 402 Payment Required). Add credit to your OpenCode Zen account at https://opencode.ai/zen, " +
    "or switch this thread to a different model, then send the message again."
  );
}

/** Structured retryable statuses plus the gateway's message-borne HTTP status. */
export function isOpenCodeRetryableUpstreamError(error: unknown): boolean {
  return (
    hasRetryableUpstreamStatus(error) ||
    isRetryableUpstreamStatus(openCodeGatewayUpstreamStatus(error))
  );
}

export function openCodeOverloadRetryReason(input: {
  readonly attempt: number;
  readonly error: {
    readonly statusCode?: number | undefined;
  };
}): string | undefined {
  return isRetryableUpstreamStatus(input.error.statusCode) ||
    isOpenCodeRetryableUpstreamError(input.error)
    ? providerOverloadRetryReason({ attempt: input.attempt })
    : undefined;
}

function updateProviderSession(
  context: OpenCodeSessionContext,
  patch: Partial<ProviderSession>,
  options?: {
    readonly clearActiveTurnId?: boolean;
    readonly clearLastError?: boolean;
  },
): Effect.Effect<ProviderSession> {
  return Effect.gen(function* () {
    const updatedAt = yield* nowIso;
    const nextSession = {
      ...context.session,
      ...patch,
      updatedAt,
    } as ProviderSession & Record<string, unknown>;
    const mutableSession = nextSession as Record<string, unknown>;
    if (options?.clearActiveTurnId) {
      delete mutableSession.activeTurnId;
    }
    if (options?.clearLastError) {
      delete mutableSession.lastError;
    }
    context.session = nextSession;
    return nextSession;
  });
}

const stopOpenCodeContext = Effect.fn("stopOpenCodeContext")(function* (
  context: OpenCodeSessionContext,
) {
  // Race-safe one-shot: first caller flips the flag, everyone else no-ops.
  if (yield* Ref.getAndSet(context.stopped, true)) {
    return false;
  }

  // Best-effort remote abort. The scope close below tears down the local
  // handles (event-pump fiber, server-exit fiber, event-subscribe fetch),
  // but we still want to tell OpenCode that this session is done.
  yield* runOpenCodeSdk("session.abort", () =>
    context.client.session.abort({ sessionID: context.openCodeSessionId }),
  ).pipe(Effect.ignore({ log: true }));

  // Closing the session scope interrupts every fiber forked into it and
  // runs each finalizer we registered — the `AbortController.abort()` call,
  // the child-process termination, etc.
  yield* Scope.close(context.sessionScope, Exit.void);
  return true;
});

export function makeOpenCodeAdapter(
  openCodeSettings: OpenCodeSettings,
  options?: OpenCodeAdapterLiveOptions,
) {
  return Effect.gen(function* () {
    const boundInstanceId = options?.instanceId ?? ProviderInstanceId.make("opencode");
    const serverConfig = yield* ServerConfig;
    const openCodeRuntime = yield* OpenCodeRuntime;
    const crypto = yield* Crypto.Crypto;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sameDirectory = (left: string, right: string) =>
      isSameOpenCodeDirectory(fileSystem, path, left, right);
    const nativeEventLogger =
      options?.nativeEventLogger ??
      (options?.nativeEventLogPath !== undefined
        ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
            stream: "native",
          })
        : undefined);
    // Only close loggers we created. If the caller passed one in via
    // `options.nativeEventLogger`, they own its lifecycle.
    const managedNativeEventLogger =
      options?.nativeEventLogger === undefined ? nativeEventLogger : undefined;
    const runtimeEvents = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const sessions = new Map<ThreadId, OpenCodeSessionContext>();
    const randomUUIDv4 = crypto.randomUUIDv4.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "crypto/randomUUIDv4",
            detail: "Failed to generate OpenCode runtime identifier.",
            cause,
          }),
      ),
    );
    const buildEventBase = (input: EventBaseInput) =>
      Effect.all({
        eventId: randomUUIDv4.pipe(Effect.map(EventId.make)),
        createdAt: input.createdAt === undefined ? nowIso : Effect.succeed(input.createdAt),
      }).pipe(
        Effect.map(({ eventId, createdAt }) => ({
          eventId,
          provider: PROVIDER,
          threadId: input.threadId,
          createdAt,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          ...(input.itemId ? { itemId: RuntimeItemId.make(input.itemId) } : {}),
          ...(input.requestId ? { requestId: RuntimeRequestId.make(input.requestId) } : {}),
          ...(input.raw !== undefined
            ? {
                raw: {
                  source: "opencode.sdk.event" as const,
                  payload: input.raw,
                },
              }
            : {}),
        })),
      );

    const emitSessionUsage = Effect.fn("OpenCode.emitSessionUsage")(function* (
      context: OpenCodeSessionContext,
      info: unknown,
    ) {
      const usage = openCodeSessionUsage(info);
      if (!usage || usage.sessionId !== context.openCodeSessionId) return;
      const previous = context.sessionUsage;
      if (
        previous &&
        (usage.updatedAt < previous.updatedAt ||
          (usage.updatedAt === previous.updatedAt && usage.sessionCost === previous.sessionCost))
      )
        return;
      context.sessionUsage = usage;
      yield* emit({
        ...(yield* buildEventBase({ threadId: context.session.threadId })),
        type: "account.rate-limits.updated",
        payload: { rateLimits: usage },
      });
    });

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

    // Plan mode asks OpenCode for a `<proposed_plan>` block (see promptAsync
    // below); this turns it into a plan the person can implement.
    const captureProposedPlans = makeProposedPlanCapture();
    const emit = (event: ProviderRuntimeEvent) =>
      Queue.offer(runtimeEvents, event).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            Effect.forEach(
              captureProposedPlans(event),
              (planEvent) => Queue.offer(runtimeEvents, planEvent),
              { discard: true },
            ),
          ),
        ),
        Effect.asVoid,
      );
    const writeNativeEvent = (
      threadId: ThreadId,
      event: {
        readonly observedAt: string;
        readonly event: Record<string, unknown>;
      },
    ) => (nativeEventLogger ? nativeEventLogger.write(event, threadId) : Effect.void);
    const writeNativeEventBestEffort = (
      threadId: ThreadId,
      event: {
        readonly observedAt: string;
        readonly event: Record<string, unknown>;
      },
    ) => writeNativeEvent(threadId, event).pipe(Effect.catchCause(() => Effect.void));

    const emitUnexpectedExit = Effect.fn("emitUnexpectedExit")(function* (
      context: OpenCodeSessionContext,
      message: string,
    ) {
      // Atomic one-shot: two fibers can race here (the event-pump on stream
      // failure and the server-exit watcher). `getAndSet` flips the flag in
      // a single step so the loser observes `true` and returns; a plain
      // `Ref.get` would let both racers slip past and emit duplicates.
      if (yield* Ref.getAndSet(context.stopped, true)) {
        return;
      }
      const turnId = context.activeTurnId;
      sessions.delete(context.session.threadId);
      // Emit lifecycle events BEFORE tearing down the scope. Both call sites
      // run this inside a fiber forked via `Effect.forkIn(context.sessionScope)`;
      // closing that scope triggers the fiber-interrupt finalizer, so any
      // subsequent yield point would unwind and silently drop these emits.
      yield* emit({
        ...(yield* buildEventBase({
          threadId: context.session.threadId,
          turnId,
        })),
        type: "runtime.error",
        payload: {
          message,
          class: "transport_error",
        },
      }).pipe(Effect.ignore);
      yield* emit({
        ...(yield* buildEventBase({
          threadId: context.session.threadId,
          turnId,
        })),
        type: "session.exited",
        payload: {
          reason: message,
          recoverable: false,
          exitKind: "error",
        },
      }).pipe(Effect.ignore);
      // Inline the teardown that `stopOpenCodeContext` would do; we can't
      // delegate to it because our `getAndSet` above already flipped the
      // one-shot guard, so the call would no-op.
      yield* runOpenCodeSdk("session.abort", () =>
        context.client.session.abort({ sessionID: context.openCodeSessionId }),
      ).pipe(Effect.ignore({ log: true }));
      yield* Scope.close(context.sessionScope, Exit.void);
    });

    /** Emit content.delta and item.completed events for an assistant text part. */
    const emitAssistantTextDelta = Effect.fn("emitAssistantTextDelta")(function* (
      context: OpenCodeSessionContext,
      part: Part,
      turnId: TurnId | undefined,
      raw: unknown,
    ) {
      const text = textFromPart(part);
      if (text === undefined) {
        return;
      }
      const previousText = context.emittedTextByPartId.get(part.id);
      const { latestText, deltaToEmit } = mergeOpenCodeAssistantText(previousText, text);
      context.emittedTextByPartId.set(part.id, latestText);
      if (latestText !== text) {
        context.partById.set(
          part.id,
          (part.type === "text" || part.type === "reasoning"
            ? { ...part, text: latestText }
            : part) satisfies Part,
        );
      }
      if (deltaToEmit.length > 0) {
        yield* emit({
          ...(yield* buildEventBase({
            threadId: context.session.threadId,
            turnId,
            itemId: part.id,
            createdAt:
              (part.type === "text" || part.type === "reasoning") && part.time !== undefined
                ? isoFromEpochMs(part.time.start)
                : undefined,
            raw,
          })),
          type: "content.delta",
          payload: {
            streamKind: resolveTextStreamKind(part),
            delta: deltaToEmit,
          },
        });
      }

      if (
        part.type === "text" &&
        part.time?.end !== undefined &&
        !context.completedAssistantPartIds.has(part.id)
      ) {
        context.completedAssistantPartIds.add(part.id);
        yield* emit({
          ...(yield* buildEventBase({
            threadId: context.session.threadId,
            turnId,
            itemId: part.id,
            createdAt: isoFromEpochMs(part.time.end),
            raw,
          })),
          type: "item.completed",
          payload: {
            itemType: "assistant_message",
            status: "completed",
            title: "Assistant message",
            ...(latestText.length > 0 ? { detail: latestText } : {}),
          },
        });
      }
    });

    const emitOverloadRetryHeartbeat = Effect.fn("emitOverloadRetryHeartbeat")(function* (
      context: OpenCodeSessionContext,
      status: { readonly attempt: number; readonly next?: number | undefined },
      raw: unknown,
    ) {
      // OpenCode retries upstream failures itself and heartbeats one of
      // these per attempt. As a warning row each attempt stacked another
      // "Error from provider … Upstream request failed" entry in the
      // work log; as a retry heartbeat ingestion collapses them into one
      // durable marker, and the failure only becomes visible if OpenCode
      // gives up (session.error).
      const nowMs = yield* Clock.currentTimeMillis;
      const delayMs =
        typeof status.next === "number" && Number.isFinite(status.next)
          ? Math.max(0, status.next - nowMs)
          : undefined;
      yield* emit({
        ...(yield* buildEventBase({
          threadId: context.session.threadId,
          turnId: context.activeTurnId,
          raw,
        })),
        type: "session.state.changed",
        payload: {
          state: "running",
          reason: providerOverloadRetryReason({
            attempt: status.attempt,
            ...(delayMs === undefined ? {} : { delayMs }),
          }),
          detail: status,
        },
      });
    });

    /**
     * Count empty completed steps per OpenCode session and, at the threshold,
     * stop that session. For the parent that fails the turn visibly (the
     * user's rule: stay quiet through transient failures, show the fifteenth);
     * for a subagent child it aborts only the child, so the parent's `task`
     * tool returns an error the model can act on instead of blocking the turn.
     */
    const trackEmptyAssistantStep = Effect.fn("trackEmptyAssistantStep")(function* (
      context: OpenCodeSessionContext,
      sessionId: string,
      info: OpenCodeAssistantInfo,
      raw: unknown,
    ) {
      if (info.time?.completed === undefined || context.countedEmptyStepMessageIds.has(info.id)) {
        return;
      }
      if (!isEmptyAssistantStep(context, info)) {
        context.consecutiveEmptyStepsBySession.set(sessionId, 0);
        return;
      }
      context.countedEmptyStepMessageIds.add(info.id);
      const count = (context.consecutiveEmptyStepsBySession.get(sessionId) ?? 0) + 1;
      context.consecutiveEmptyStepsBySession.set(sessionId, count);
      if (count < EMPTY_STEP_FAILURE_THRESHOLD) {
        return;
      }
      context.consecutiveEmptyStepsBySession.set(sessionId, 0);
      const model = `${info.providerID}/${info.modelID}`;
      const message = `OpenCode's model (${model}) returned ${count} empty responses in a row; its upstream endpoint is not answering. Resume to try again.`;
      const abortSession = runOpenCodeSdk("session.abort", () =>
        context.client.session.abort({ sessionID: sessionId }),
      ).pipe(Effect.catchCause(() => Effect.void));

      if (sessionId !== context.openCodeSessionId) {
        const taskId = context.childSessionTaskIds.get(sessionId);
        if (taskId !== undefined) {
          yield* emit({
            ...(yield* buildEventBase({
              threadId: context.session.threadId,
              turnId: context.activeTurnId,
              raw,
            })),
            type: "task.progress",
            payload: {
              taskId,
              ...(context.childTaskTitleById.has(sessionId)
                ? { title: context.childTaskTitleById.get(sessionId)! }
                : {}),
              description: "Subagent stalled on empty responses; stopping it",
              summary: message,
            },
          });
        }
        yield* abortSession;
        return;
      }

      const turnId = context.activeTurnId;
      if (turnId === undefined) {
        yield* abortSession;
        return;
      }
      // Mark the turn as ours to abort so the MessageAbortedError OpenCode
      // answers with is not reported a second time.
      context.interruptedTurnId = turnId;
      context.activeTurnId = undefined;
      yield* updateProviderSession(
        context,
        { status: "error", lastError: message },
        { clearActiveTurnId: true },
      );
      yield* emit({
        ...(yield* buildEventBase({ threadId: context.session.threadId, turnId, raw })),
        type: "turn.completed",
        payload: { state: "failed", errorMessage: message, failureKind: "retryable-upstream" },
      });
      yield* emit({
        ...(yield* buildEventBase({ threadId: context.session.threadId, turnId, raw })),
        type: "runtime.error",
        payload: {
          message,
          class: "provider_error",
          failureKind: "retryable-upstream",
          detail: { emptySteps: count, model, sessionId },
        },
      });
      yield* abortSession;
    });

    /** First sighting of a subagent session: open its task row once. */
    const registerSubagentSession = Effect.fn("registerSubagentSession")(function* (
      context: OpenCodeSessionContext,
      childSessionId: string,
      input: {
        readonly title: string | undefined;
        readonly itemId?: string | undefined;
        readonly createdAt?: string | undefined;
        readonly raw: unknown;
      },
    ) {
      if (input.title) {
        context.childTaskTitleById.set(childSessionId, input.title);
      }
      if (context.childSessionTaskIds.has(childSessionId)) {
        return context.childSessionTaskIds.get(childSessionId)!;
      }
      const taskId = RuntimeTaskId.make(childSessionId);
      context.childSessionTaskIds.set(childSessionId, taskId);
      const title = context.childTaskTitleById.get(childSessionId);
      yield* emit({
        ...(yield* buildEventBase({
          threadId: context.session.threadId,
          turnId: context.activeTurnId,
          itemId: input.itemId,
          createdAt: input.createdAt,
          raw: input.raw,
        })),
        type: "task.started",
        payload: {
          taskId,
          taskType: "subagent",
          ...(title ? { description: title } : {}),
        },
      });
      return taskId;
    });

    /**
     * The parent's `task` tool part carries the child session id from the
     * moment it runs, and its completion is the subagent's outcome.
     */
    const trackSubagentTaskFromToolPart = Effect.fn("trackSubagentTaskFromToolPart")(function* (
      context: OpenCodeSessionContext,
      part: OpenCodeToolPart,
      raw: unknown,
    ) {
      const childSessionId = childSessionIdFromToolPart(part);
      if (!childSessionId) {
        return;
      }
      const taskId = yield* registerSubagentSession(context, childSessionId, {
        title: taskTitleFromToolPart(part),
        itemId: part.callID,
        createdAt: toolStateCreatedAt(part),
        raw,
      });
      if (part.state.status !== "completed" && part.state.status !== "error") {
        return;
      }
      context.childSessionTaskIds.delete(childSessionId);
      const title = context.childTaskTitleById.get(childSessionId);
      context.childTaskTitleById.delete(childSessionId);
      const rawDetail = trimText(detailFromToolPart(part));
      const summary = subagentSummary(rawDetail);
      // OpenCode reports our own abort of the parent as "Task cancelled" on
      // the tool part: that is a stop, not a subagent failure.
      const stopped = part.state.status === "error" && /cancel|abort/i.test(part.state.error ?? "");
      yield* emit({
        ...(yield* buildEventBase({
          threadId: context.session.threadId,
          turnId: context.activeTurnId,
          itemId: part.callID,
          createdAt: toolStateCreatedAt(part),
          raw,
        })),
        type: "task.completed",
        payload: {
          taskId,
          status: part.state.status === "completed" ? "completed" : stopped ? "stopped" : "failed",
          ...(title ? { title } : {}),
          ...(summary ? { summary } : {}),
          ...(rawDetail && rawDetail !== summary
            ? { output: rawDetail, outputFormat: "markdown" as const }
            : {}),
        },
      });
    });

    /** OpenCode's `todowrite` is Claude's TodoWrite: it feeds the Plan tab. */
    const emitTodoPlanFromToolPart = Effect.fn("emitTodoPlanFromToolPart")(function* (
      context: OpenCodeSessionContext,
      turnId: TurnId | undefined,
      part: OpenCodeToolPart,
      raw: unknown,
    ) {
      // The input is complete once the call runs; emitting again on
      // completion would only duplicate the same plan.
      if (part.state.status === "pending" || context.emittedTodoPlanCallIds.has(part.callID)) {
        return;
      }
      const plan = planStepsFromTodoInput("input" in part.state ? part.state.input : undefined);
      if (!plan) {
        return;
      }
      context.emittedTodoPlanCallIds.add(part.callID);
      yield* emit({
        ...(yield* buildEventBase({
          threadId: context.session.threadId,
          turnId,
          raw,
        })),
        type: "turn.plan.updated",
        payload: { plan },
      });
    });

    /**
     * Events from a subagent session ride the parent turn's task lifecycle:
     * each tool call updates the one live task row, and upstream retries feed
     * the same heartbeat the parent's own retries do.
     */
    const handleChildSessionEvent = Effect.fn("handleChildSessionEvent")(function* (
      context: OpenCodeSessionContext,
      childSessionId: string,
      taskId: RuntimeTaskId,
      event: OpenCodeSubscribedEvent,
    ) {
      const title = context.childTaskTitleById.get(childSessionId);
      switch (event.type) {
        case "message.updated": {
          if (event.properties.info.role === "assistant") {
            yield* trackEmptyAssistantStep(context, childSessionId, event.properties.info, event);
          }
          break;
        }

        case "message.part.updated": {
          const part = event.properties.part;
          // Kept so the empty-step check can see whether a child message had content.
          context.partById.set(part.id, part);
          if (part.type !== "tool" || part.state.status === "pending") {
            break;
          }
          const verb =
            part.state.status === "running"
              ? "Running"
              : part.state.status === "error"
                ? "Failed"
                : "Ran";
          const summary =
            part.state.status === "running"
              ? trimText(part.state.title)
              : part.state.status === "error"
                ? subagentSummary(part.state.error)
                : undefined;
          yield* emit({
            ...(yield* buildEventBase({
              threadId: context.session.threadId,
              turnId: context.activeTurnId,
              itemId: part.callID,
              createdAt: toolStateCreatedAt(part),
              raw: event,
            })),
            type: "task.progress",
            payload: {
              taskId,
              ...(title ? { title } : {}),
              description: `${verb} ${part.tool}`,
              lastToolName: part.tool,
              ...(summary ? { summary } : {}),
            },
          });
          break;
        }

        case "session.status": {
          if (event.properties.status.type === "retry") {
            yield* emitOverloadRetryHeartbeat(context, event.properties.status, event);
          }
          break;
        }

        case "session.error": {
          if (isMessageAbortedError(event.properties.error)) {
            break;
          }
          // OpenCode gave up inside the subagent. The parent's task tool part
          // reports the outcome; this keeps the reason on the live row.
          const summary = subagentSummary(sessionErrorMessage(event.properties.error));
          yield* emit({
            ...(yield* buildEventBase({
              threadId: context.session.threadId,
              turnId: context.activeTurnId,
              raw: event,
            })),
            type: "task.progress",
            payload: {
              taskId,
              ...(title ? { title } : {}),
              description: "Subagent provider error",
              ...(summary ? { summary } : {}),
            },
          });
          break;
        }

        default:
          break;
      }
    });

    const handleSubscribedEvent = Effect.fn("handleSubscribedEvent")(function* (
      context: OpenCodeSessionContext,
      event: OpenCodeSubscribedEvent,
    ) {
      const payloadSessionId = openCodeEventSessionId(event);
      if (payloadSessionId !== context.openCodeSessionId) {
        if (payloadSessionId === undefined) {
          return;
        }
        const childTaskId = context.childSessionTaskIds.get(payloadSessionId);
        if (childTaskId === undefined) {
          // A session OpenCode parents to ours is a subagent it just spawned;
          // it can announce itself before the parent's `task` part carries its id.
          if (
            event.type === "session.updated" &&
            event.properties.info.parentID === context.openCodeSessionId
          ) {
            yield* registerSubagentSession(context, payloadSessionId, {
              title: trimText(event.properties.info.title),
              raw: event,
            });
          }
          return;
        }
        yield* writeNativeEventBestEffort(context.session.threadId, {
          observedAt: yield* nowIso,
          event: {
            provider: PROVIDER,
            threadId: context.session.threadId,
            providerThreadId: context.openCodeSessionId,
            subagentSessionId: payloadSessionId,
            type: event.type,
            ...(context.activeTurnId ? { turnId: context.activeTurnId } : {}),
            payload: event,
          },
        });
        yield* handleChildSessionEvent(context, payloadSessionId, childTaskId, event);
        return;
      }

      const turnId = context.activeTurnId;
      yield* writeNativeEventBestEffort(context.session.threadId, {
        observedAt: yield* nowIso,
        event: {
          provider: PROVIDER,
          threadId: context.session.threadId,
          providerThreadId: context.openCodeSessionId,
          type: event.type,
          ...(turnId ? { turnId } : {}),
          payload: event,
        },
      });

      switch (event.type) {
        case "session.updated": {
          yield* emitSessionUsage(context, event.properties.info);
          const title = openCodeEventSessionTitle(event);
          if (title) {
            yield* emit({
              ...(yield* buildEventBase({
                threadId: context.session.threadId,
                raw: event,
              })),
              type: "thread.metadata.updated",
              payload: {
                name: title,
                metadata: {
                  sessionID: context.openCodeSessionId,
                },
              },
            });
          }
          break;
        }

        case "message.updated": {
          context.messageRoleById.set(event.properties.info.id, event.properties.info.role);
          if (event.properties.info.role === "assistant") {
            const info = event.properties.info;
            const completedAt = info.time?.completed;
            const usage = openCodeTokenUsage(info.tokens);
            if (usage && completedAt !== undefined && Number.isFinite(completedAt)) {
              const previous = context.lastUsageMessage;
              const signature = [
                usage.usedTokens,
                usage.inputTokens,
                usage.cachedInputTokens,
                usage.outputTokens,
                usage.reasoningOutputTokens,
              ].join(":");
              if (
                !previous ||
                (completedAt >= previous.completedAt &&
                  (info.id !== previous.id || signature !== previous.signature))
              ) {
                context.lastUsageMessage = { id: info.id, completedAt, signature };
                yield* emit({
                  ...(yield* buildEventBase({
                    threadId: context.session.threadId,
                    turnId,
                    raw: event,
                  })),
                  type: "thread.token-usage.updated",
                  payload: { usage },
                });
              }
            }
            for (const part of context.partById.values()) {
              if (part.messageID !== event.properties.info.id) {
                continue;
              }
              yield* emitAssistantTextDelta(context, part, turnId, event);
            }
            yield* trackEmptyAssistantStep(
              context,
              context.openCodeSessionId,
              event.properties.info,
              event,
            );
          }
          break;
        }

        case "message.removed": {
          context.messageRoleById.delete(event.properties.messageID);
          break;
        }

        case "message.part.delta": {
          const existingPart = context.partById.get(event.properties.partID);
          if (
            !existingPart ||
            (existingPart.type !== "text" && existingPart.type !== "reasoning") ||
            event.properties.field !== "text" ||
            event.properties.messageID !== existingPart.messageID ||
            context.completedAssistantPartIds.has(existingPart.id)
          ) {
            break;
          }
          const role = messageRoleForPart(context, existingPart);
          if (role === "user" || event.properties.delta.length === 0) {
            break;
          }
          // Preserve text while message metadata is in flight. Publish only
          // after message.updated identifies this as an assistant message.
          const nextPart = {
            ...existingPart,
            text: existingPart.text + event.properties.delta,
          };
          context.partById.set(existingPart.id, nextPart);
          if (role === "assistant") {
            yield* emitAssistantTextDelta(context, nextPart, turnId, event);
          }
          break;
        }

        case "message.part.updated": {
          const part = event.properties.part;
          const previousPart = context.partById.get(part.id);
          if (
            previousPart?.type === "tool" &&
            (previousPart.state.status === "completed" || previousPart.state.status === "error")
          ) {
            // Terminal tool snapshots can be replayed after a reconnect.
            // They must neither duplicate completion nor reopen the tool.
            break;
          }
          context.partById.set(part.id, part);
          const messageRole = messageRoleForPart(context, part);

          if (messageRole === "assistant") {
            yield* emitAssistantTextDelta(context, part, turnId, event);
          }

          if (part.type === "tool") {
            const itemType = toToolLifecycleItemType(part.tool);
            const title =
              part.state.status === "running" ? (part.state.title ?? part.tool) : part.tool;
            const detail = detailFromToolPart(part);
            const payload = normalizeOpenCodeToolPayload({
              itemType,
              ...(part.state.status === "error"
                ? { status: "failed" as const }
                : part.state.status === "completed"
                  ? { status: "completed" as const }
                  : { status: "inProgress" as const }),
              ...(title ? { title } : {}),
              ...(detail ? { detail } : {}),
              data: {
                toolCallId: part.callID,
                tool: part.tool,
                state: part.state,
              },
            });
            const runtimeEvent: ProviderRuntimeEvent = {
              ...(yield* buildEventBase({
                threadId: context.session.threadId,
                turnId,
                itemId: part.callID,
                createdAt: toolStateCreatedAt(part),
                raw: event,
              })),
              type:
                part.state.status === "pending"
                  ? "item.started"
                  : part.state.status === "completed" || part.state.status === "error"
                    ? "item.completed"
                    : "item.updated",
              payload,
            };
            appendTurnItem(context, turnId, part);
            yield* emit(runtimeEvent);
            if (isSubagentTaskTool(part.tool)) {
              yield* trackSubagentTaskFromToolPart(context, part, event);
            }
            if (isTodoWriteTool(part.tool)) {
              yield* emitTodoPlanFromToolPart(context, turnId, part, event);
            }
          }
          break;
        }

        case "permission.asked": {
          context.pendingPermissions.set(event.properties.id, event.properties);
          yield* emit({
            ...(yield* buildEventBase({
              threadId: context.session.threadId,
              turnId,
              requestId: event.properties.id,
              raw: event,
            })),
            type: "request.opened",
            payload: {
              requestType: mapPermissionToRequestType(event.properties.permission),
              detail:
                event.properties.patterns.length > 0
                  ? event.properties.patterns.join("\n")
                  : event.properties.permission,
              args: event.properties.metadata,
            },
          });
          break;
        }

        case "permission.replied": {
          context.pendingPermissions.delete(event.properties.requestID);
          yield* emit({
            ...(yield* buildEventBase({
              threadId: context.session.threadId,
              turnId,
              requestId: event.properties.requestID,
              raw: event,
            })),
            type: "request.resolved",
            payload: {
              requestType: "unknown",
              decision: mapPermissionDecision(event.properties.reply),
            },
          });
          break;
        }

        case "question.asked": {
          context.pendingQuestions.set(event.properties.id, event.properties);
          yield* emit({
            ...(yield* buildEventBase({
              threadId: context.session.threadId,
              turnId,
              requestId: event.properties.id,
              raw: event,
            })),
            type: "user-input.requested",
            payload: {
              questions: normalizeQuestionRequest(event.properties),
            },
          });
          break;
        }

        case "question.replied": {
          const request = context.pendingQuestions.get(event.properties.requestID);
          context.pendingQuestions.delete(event.properties.requestID);
          const answers = Object.fromEntries(
            (request?.questions ?? []).map((question, index) => [
              openCodeQuestionId(index, question),
              event.properties.answers[index]?.join(", ") ?? "",
            ]),
          );
          yield* emit({
            ...(yield* buildEventBase({
              threadId: context.session.threadId,
              turnId,
              requestId: event.properties.requestID,
              raw: event,
            })),
            type: "user-input.resolved",
            payload: { answers },
          });
          break;
        }

        case "question.rejected": {
          context.pendingQuestions.delete(event.properties.requestID);
          yield* emit({
            ...(yield* buildEventBase({
              threadId: context.session.threadId,
              turnId,
              requestId: event.properties.requestID,
              raw: event,
            })),
            type: "user-input.resolved",
            payload: { answers: {} },
          });
          break;
        }

        case "session.next.retried": {
          const reason = openCodeOverloadRetryReason(event.properties);
          if (!reason) {
            break;
          }
          yield* emit({
            ...(yield* buildEventBase({
              threadId: context.session.threadId,
              turnId,
              raw: event,
            })),
            type: "session.state.changed",
            payload: {
              state: "running",
              reason,
              detail: event.properties,
            },
          });
          break;
        }

        case "session.status": {
          if (event.properties.status.type === "busy") {
            yield* updateProviderSession(context, {
              status: "running",
              activeTurnId: turnId,
            });
          }

          if (event.properties.status.type === "retry") {
            yield* emitOverloadRetryHeartbeat(context, event.properties.status, event);
            break;
          }

          if (event.properties.status.type === "idle" && turnId) {
            const interrupted =
              context.interruptedTurnId === turnId || context.interruptingTurnId === turnId;
            if (interrupted && context.interruptedTurnId !== turnId) {
              yield* emit({
                ...(yield* buildEventBase({
                  threadId: context.session.threadId,
                  turnId,
                  raw: event,
                })),
                type: "turn.aborted",
                payload: { reason: "Interrupted by user." },
              });
            }
            context.interruptedTurnId = undefined;
            context.activeTurnId = undefined;
            yield* updateProviderSession(context, { status: "ready" }, { clearActiveTurnId: true });
            yield* emit({
              ...(yield* buildEventBase({
                threadId: context.session.threadId,
                turnId,
                raw: event,
              })),
              type: "turn.completed",
              payload: {
                state: interrupted ? "interrupted" : "completed",
              },
            });
          }
          break;
        }

        case "session.error": {
          if (isMessageAbortedError(event.properties.error)) {
            // OpenCode reports its own `session.abort` as an error named
            // MessageAbortedError with the message "Aborted". Stop, a provider
            // switch, or a streamed AGENT_STOP is what aborts these sessions,
            // so this is the interruption we asked for, not a failure:
            // surfacing it drew a "Runtime error: Aborted" card plus a failed
            // turn with a Resume button every time the user switched providers
            // mid-turn.
            //
            // It is still the end of the turn. Orchestration settles a turn
            // from `turn.completed` (or from its own Stop / switch session
            // writes) and never from `turn.aborted`, so the abort has to close
            // the turn the way Codex's `turn/completed {interrupted}` does.
            // Without it a streamed AGENT_STOP — ingestion interrupts the
            // provider so it stops generating — left the thread "Working" until
            // the user pressed Stop (2026-09-17, 4.5 minutes). Stop and switch
            // flows have already settled or replaced the session by the time
            // this arrives, and ingestion ignores the late completion there.
            const abortedTurnId = context.activeTurnId;
            const requestedByUs =
              abortedTurnId !== undefined && abortedTurnId === context.interruptedTurnId;
            context.activeTurnId = undefined;
            context.activeAgent = undefined;
            context.activeVariant = undefined;
            yield* updateProviderSession(
              context,
              { status: "ready" },
              { clearActiveTurnId: true, clearLastError: true },
            );
            if (abortedTurnId !== undefined) {
              if (!requestedByUs) {
                yield* emit({
                  ...(yield* buildEventBase({
                    threadId: context.session.threadId,
                    turnId: abortedTurnId,
                    raw: event,
                  })),
                  type: "turn.aborted",
                  payload: { reason: "Interrupted." },
                });
              }
              yield* emit({
                ...(yield* buildEventBase({
                  threadId: context.session.threadId,
                  turnId: abortedTurnId,
                  raw: event,
                })),
                type: "turn.completed",
                payload: { state: "interrupted" },
              });
            }
            context.interruptedTurnId = undefined;
            break;
          }
          const providerMessage = sessionErrorMessage(event.properties.error);
          const retryableUpstream = isOpenCodeRetryableUpstreamError(event.properties.error);
          const message = retryableUpstream
            ? providerOverloadExhaustedMessage(providerMessage)
            : (openCodeBillingRefusalMessage(event.properties.error, context.session.model) ??
              providerMessage);
          const activeTurnId = context.activeTurnId;
          context.activeTurnId = undefined;
          yield* updateProviderSession(
            context,
            {
              status: "error",
              lastError: message,
            },
            { clearActiveTurnId: true },
          );
          if (activeTurnId) {
            yield* emit({
              ...(yield* buildEventBase({
                threadId: context.session.threadId,
                turnId: activeTurnId,
                raw: event,
              })),
              type: "turn.completed",
              payload: {
                state: "failed",
                errorMessage: message,
                ...(retryableUpstream ? { failureKind: "retryable-upstream" as const } : {}),
              },
            });
          }
          yield* emit({
            ...(yield* buildEventBase({
              threadId: context.session.threadId,
              raw: event,
            })),
            type: "runtime.error",
            payload: {
              message,
              class: "provider_error",
              detail: event.properties.error,
              ...(retryableUpstream ? { failureKind: "retryable-upstream" as const } : {}),
            },
          });
          break;
        }

        default:
          break;
      }
    });

    const startEventPump = Effect.fn("startEventPump")(function* (context: OpenCodeSessionContext) {
      // One AbortController per session scope. The finalizer fires when
      // the scope closes (explicit stop, unexpected exit, or layer
      // shutdown) and cancels the in-flight `event.subscribe` fetch so
      // the async iterable unwinds cleanly.
      const eventsAbortController = new AbortController();
      yield* Scope.addFinalizer(
        context.sessionScope,
        Effect.sync(() => eventsAbortController.abort()),
      );

      // Fibers forked into `context.sessionScope` are interrupted
      // automatically when the scope closes — no bookkeeping required.
      yield* Effect.flatMap(
        runOpenCodeSdk("event.subscribe", () =>
          context.client.event.subscribe(undefined, {
            signal: eventsAbortController.signal,
          }),
        ),
        (subscription) =>
          Stream.fromAsyncIterable(
            subscription.stream,
            (cause) =>
              new OpenCodeRuntimeError({
                operation: "event.subscribe",
                detail: openCodeRuntimeErrorDetail(cause),
                cause,
              }),
          ).pipe(Stream.runForEach((event) => handleSubscribedEvent(context, event))),
      ).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.gen(function* () {
            // Expected paths: caller aborted the fetch or the session
            // has already been marked stopped. Treat as a clean exit.
            if (eventsAbortController.signal.aborted || (yield* Ref.get(context.stopped))) {
              return;
            }
            if (Exit.isFailure(exit)) {
              yield* emitUnexpectedExit(
                context,
                openCodeRuntimeErrorDetail(Cause.squash(exit.cause)),
              );
            }
          }),
        ),
        Effect.forkIn(context.sessionScope),
      );

      if (!context.server.external && context.server.exitCode !== null) {
        yield* context.server.exitCode.pipe(
          Effect.flatMap((code) =>
            Effect.gen(function* () {
              if (yield* Ref.get(context.stopped)) {
                return;
              }
              yield* emitUnexpectedExit(context, `OpenCode server exited unexpectedly (${code}).`);
            }),
          ),
          Effect.forkIn(context.sessionScope),
        );
      }
    });

    const startSession: OpenCodeAdapterShape["startSession"] = Effect.fn("startSession")(
      function* (input) {
        const binaryPath = openCodeSettings.binaryPath;
        const serverUrl = openCodeSettings.serverUrl;
        const serverPassword = openCodeSettings.serverPassword;
        const directory = input.cwd ?? serverConfig.cwd;
        const resumeState = parseOpenCodeResume(input.resumeCursor);
        const resumeSessionId = resumeState?.sessionId;
        const existing = sessions.get(input.threadId);
        if (existing) {
          yield* stopOpenCodeContext(existing);
          sessions.delete(input.threadId);
        }

        const started = yield* Effect.gen(function* () {
          const sessionScope = yield* Scope.make();
          const startedExit = yield* Effect.exit(
            Effect.gen(function* () {
              // The runtime binds the server's lifetime to the Scope.Scope
              // we provide below — closing `sessionScope` kills the child
              // process automatically. No manual `server.close()` needed.
              const server = yield* openCodeRuntime.connectToOpenCodeServer({
                binaryPath,
                serverUrl,
                ...(options?.environment ? { environment: options.environment } : {}),
                sollaThreadId: input.threadId,
              });
              const client = openCodeRuntime.createOpenCodeSdkClient({
                baseUrl: server.url,
                directory,
                ...(server.external && serverPassword ? { serverPassword } : {}),
              });
              const mcpSession = McpProviderSession.readMcpProviderSession(input.threadId);
              if (mcpSession && !server.external) {
                yield* runOpenCodeSdk("mcp.add", () =>
                  client.mcp.add({
                    name: "t3-code",
                    config: {
                      type: "remote",
                      url: mcpSession.endpoint,
                      headers: {
                        Authorization: mcpSession.authorizationHeader,
                      },
                      oauth: false,
                    },
                  }),
                );
              }
              // Resume: re-adopt the session named by the durable cursor —
              // OpenCode scopes history by session id. The probe recovers only
              // a confirmed not-found (start fresh); transport/auth/server
              // errors propagate instead of masking as a new empty session.
              const resolved = yield* Effect.gen(function* () {
                const adopted = resumeSessionId
                  ? yield* runOpenCodeSdk("session.get", () =>
                      client.session.get({ sessionID: resumeSessionId }),
                    ).pipe(
                      Effect.map((response) => response.data),
                      Effect.catchIf(
                        (cause) => isOpenCodeNotFound(cause),
                        () => Effect.void,
                      ),
                    )
                  : undefined;

                // Reuse in place only when the session still matches the
                // requested cwd; on a cwd change it is forked below instead.
                const reusable =
                  adopted &&
                  resumeState?.fork !== true &&
                  (!adopted.directory || (yield* sameDirectory(adopted.directory, directory)))
                    ? adopted
                    : undefined;

                if (reusable) {
                  // Resume skips `session.create`, so re-assert the ruleset —
                  // a runtime-mode change would otherwise leave the session on
                  // its original permissions.
                  yield* runOpenCodeSdk("session.update", () =>
                    client.session.update({
                      sessionID: reusable.id,
                      permission: buildOpenCodePermissionRules(input.runtimeMode),
                    }),
                  );
                  return { openCodeSession: reusable, created: false };
                }

                // Explicit conversation forks and sessions moved into a
                // different cwd both need a new upstream session carrying the
                // original history.
                if (adopted) {
                  yield* Effect.logInfo(
                    resumeState?.fork === true
                      ? `Forking OpenCode session '${adopted.id}' into a new independent conversation.`
                      : `OpenCode session '${adopted.id}' was created under a different working directory; forking into '${directory}' to preserve conversation history.`,
                  );
                  const forkedSession = yield* runOpenCodeSdk("session.fork", () =>
                    client.session.fork({ sessionID: adopted.id, directory }),
                  );
                  const forked = forkedSession.data;
                  if (!forked) {
                    return yield* new OpenCodeRuntimeError({
                      operation: "session.fork",
                      detail: "OpenCode session.fork returned no session payload.",
                    });
                  }
                  yield* runOpenCodeSdk("session.update", () =>
                    client.session.update({
                      sessionID: forked.id,
                      permission: buildOpenCodePermissionRules(input.runtimeMode),
                    }),
                  );
                  return { openCodeSession: forked, created: true };
                }

                if (resumeSessionId) {
                  yield* Effect.logWarning(
                    `OpenCode session '${resumeSessionId}' no longer exists; starting a fresh session.`,
                  );
                }
                const createdSession = yield* runOpenCodeSdk("session.create", () =>
                  client.session.create({
                    permission: buildOpenCodePermissionRules(input.runtimeMode),
                  }),
                );
                if (!createdSession.data) {
                  return yield* new OpenCodeRuntimeError({
                    operation: "session.create",
                    detail: "OpenCode session.create returned no session payload.",
                  });
                }
                return { openCodeSession: createdSession.data, created: true };
              });

              return {
                sessionScope,
                server,
                client,
                openCodeSession: resolved.openCodeSession,
                created: resolved.created,
              };
            }).pipe(Effect.provideService(Scope.Scope, sessionScope)),
          );
          if (Exit.isFailure(startedExit)) {
            yield* Scope.close(sessionScope, Exit.void).pipe(Effect.ignore);
            return yield* toProcessError(input.threadId, Cause.squash(startedExit.cause));
          }
          return startedExit.value;
        });

        // Guard against a concurrent startSession call that may have raced
        // and already inserted a session while we were awaiting async work.
        const raceWinner = sessions.get(input.threadId);
        if (raceWinner) {
          // Another call won the race — clean up. Only abort the remote
          // session if we created it here; a resumed one is shared upstream
          // state the winner is now using.
          if (started.created) {
            yield* runOpenCodeSdk("session.abort", () =>
              started.client.session.abort({
                sessionID: started.openCodeSession.id,
              }),
            ).pipe(Effect.ignore);
          }
          yield* Scope.close(started.sessionScope, Exit.void).pipe(Effect.ignore);
          return raceWinner.session;
        }

        const createdAt = yield* nowIso;
        const session: ProviderSession = {
          provider: PROVIDER,
          providerInstanceId: boundInstanceId,
          status: "ready",
          runtimeMode: input.runtimeMode,
          cwd: directory,
          ...(input.modelSelection ? { model: input.modelSelection.model } : {}),
          threadId: input.threadId,
          // ProviderService persists this cursor and feeds it back into
          // `startSession` after the in-memory session is lost (reaper /
          // restart), so follow-ups continue the same conversation (#3604).
          resumeCursor: {
            schemaVersion: OPENCODE_RESUME_VERSION,
            sessionId: started.openCodeSession.id,
          },
          createdAt,
          updatedAt: createdAt,
        };

        const context: OpenCodeSessionContext = {
          session,
          client: started.client,
          server: started.server,
          directory,
          openCodeSessionId: started.openCodeSession.id,
          pendingPermissions: new Map(),
          pendingQuestions: new Map(),
          partById: new Map(),
          emittedTextByPartId: new Map(),
          messageRoleById: new Map(),
          completedAssistantPartIds: new Set(),
          turns: [],
          childSessionTaskIds: new Map(),
          childTaskTitleById: new Map(),
          emittedTodoPlanCallIds: new Set(),
          consecutiveEmptyStepsBySession: new Map(),
          countedEmptyStepMessageIds: new Set(),
          activeTurnId: undefined,
          lastUsageMessage: undefined,
          sessionUsage: undefined,
          interruptedTurnId: undefined,
          interruptingTurnId: undefined,
          activeAgent: undefined,
          activeVariant: undefined,
          stopped: yield* Ref.make(false),
          sessionScope: started.sessionScope,
        };
        sessions.set(input.threadId, context);
        yield* startEventPump(context);

        yield* emit({
          ...(yield* buildEventBase({ threadId: input.threadId })),
          type: "session.started",
          payload: {
            message: "OpenCode session started",
          },
        });
        yield* emit({
          ...(yield* buildEventBase({ threadId: input.threadId })),
          type: "thread.started",
          payload: {
            providerThreadId: started.openCodeSession.id,
          },
        });
        yield* emitSessionUsage(context, started.openCodeSession);

        return session;
      },
    );

    const sendTurn: OpenCodeAdapterShape["sendTurn"] = Effect.fn("sendTurn")(function* (input) {
      const context = yield* ensureSessionContext(sessions, input.threadId);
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
        const context = yield* ensureSessionContext(sessions, threadId);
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
        const context = yield* ensureSessionContext(sessions, threadId);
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
      const context = yield* ensureSessionContext(sessions, threadId);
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
    )(function* (threadId, requestId, answers) {
      const context = yield* ensureSessionContext(sessions, threadId);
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
          answers: toOpenCodeQuestionAnswers(request, answers),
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
        const context = yield* ensureSessionContext(sessions, threadId);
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
        const context = yield* ensureSessionContext(sessions, threadId);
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
