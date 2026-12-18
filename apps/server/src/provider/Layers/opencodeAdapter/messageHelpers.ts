/**
 * Shared types, constants, pure SDK message/tool normalization, and error
 * classification helpers for the OpenCode provider adapter.
 *
 * @module opencodeAdapter/messageHelpers
 */
import type {
  AssistantMessage,
  OpencodeClient,
  Part,
  PermissionRequest,
  QuestionRequest,
} from "@opencode-ai/sdk/v2";
import {
  ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderSession,
  type RuntimeTaskId,
  type ThreadId,
  type ToolLifecycleItemType,
  type TurnId,
  type UserInputQuestion,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { ProviderAdapterProcessError, ProviderAdapterRequestError } from "../../Errors.ts";
import {
  OpenCodeRuntimeError,
  openCodeQuestionId,
  openCodeRuntimeErrorDetail,
  type OpenCodeServerConnection,
} from "../../opencodeRuntime.ts";
import { type openCodeSessionUsage } from "../../opencodeUsage.ts";
import {
  hasRetryableUpstreamStatus,
  isRetryableUpstreamStatus,
  providerOverloadRetryReason,
} from "../../providerOverloadRetry.ts";
import { type EventNdjsonLogger } from "../EventNdjsonLogger.ts";

export const PROVIDER = ProviderDriverKind.make("opencode");

/**
 * Version tag stamped into the OpenCode resume cursor. Bump if the cursor
 * shape changes so stale-shaped cursors written by older builds are ignored
 * rather than misread (mirrors GROK_RESUME_VERSION / CURSOR_RESUME_VERSION).
 */
export const OPENCODE_RESUME_VERSION = 1 as const;

export const SUBAGENT_SUMMARY_MAX_CHARS = 2_000;

/**
 * Empty completed steps in a row before the turn is failed. Each costs
 * OpenCode ~30s of waiting on a stream that never sends anything, so fifteen
 * is about seven and a half minutes of a "Working" row with nothing behind it.
 */
export const EMPTY_STEP_FAILURE_THRESHOLD = 15;

/** A summarize call is one model round trip; past this it is treated as failed. */
export const OPENCODE_COMPACTION_TIMEOUT = Duration.seconds(120);

export interface OpenCodeTurnSnapshot {
  readonly id: TurnId;
  readonly items: Array<unknown>;
}

export type OpenCodeSubscribedEvent =
  Awaited<ReturnType<OpencodeClient["event"]["subscribe"]>> extends {
    readonly stream: AsyncIterable<infer TEvent>;
  }
    ? TEvent
    : never;

export type OpenCodeToolPart = Extract<Part, { type: "tool" }>;

export type OpenCodeAssistantInfo = AssistantMessage;

export interface OpenCodeSessionContext {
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

export type EventBaseInput = {
  readonly threadId: ThreadId;
  readonly turnId?: TurnId | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly raw?: unknown;
};

/**
 * Decode a persisted resume cursor into the upstream `ses_…` id. Anything
 * that isn't a current-version cursor with a non-empty id means "no resume"
 * rather than an error. Re-adopting the session id IS the resume mechanism —
 * OpenCode scopes a conversation's history by session id.
 */
export function parseOpenCodeResume(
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

export function trimText(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function openCodeEventSessionId(event: OpenCodeSubscribedEvent): string | undefined {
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

export function openCodeEventSessionTitle(event: OpenCodeSubscribedEvent): string | undefined {
  if (event.type !== "session.updated") {
    return undefined;
  }

  return trimText(event.properties.info.title);
}

/**
 * Map a tagged OpenCodeRuntimeError produced by {@link runOpenCodeSdk} into
 * the adapter-boundary `ProviderAdapterRequestError`. SDK-method-level call
 * sites pipe through this in `Effect.mapError` so they never build the error
 * shape by hand.
 */
export const toRequestError = (cause: OpenCodeRuntimeError): ProviderAdapterRequestError =>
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
export const toProcessError = (threadId: ThreadId, cause: unknown): ProviderAdapterProcessError =>
  new ProviderAdapterProcessError({
    provider: PROVIDER,
    threadId,
    detail: OpenCodeRuntimeError.is(cause) ? cause.detail : openCodeRuntimeErrorDetail(cause),
    cause,
  });

export function toToolLifecycleItemType(toolName: string): ToolLifecycleItemType {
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

/** OpenCode's `task` tool runs a subagent in a child session. */
export function isSubagentTaskTool(toolName: string): boolean {
  return toToolLifecycleItemType(toolName) === "collab_agent_tool_call";
}

/** The child session a `task` tool call is running in, once OpenCode has spawned it. */
export function childSessionIdFromToolPart(part: OpenCodeToolPart): string | undefined {
  const state = part.state;
  const metadata =
    "metadata" in state && state.metadata && typeof state.metadata === "object"
      ? (state.metadata as { readonly sessionId?: unknown })
      : undefined;
  return typeof metadata?.sessionId === "string" ? trimText(metadata.sessionId) : undefined;
}

export function taskTitleFromToolPart(part: OpenCodeToolPart): string | undefined {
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

/**
 * A completed assistant message that carried no tokens either way and no
 * content part: the upstream request produced nothing at all (an empty
 * stream, typically after "Endpoint is unavailable" retries), yet OpenCode
 * records it as a finished step and loops again.
 */
export function isEmptyAssistantStep(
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

export function subagentSummary(value: string | undefined): string | undefined {
  const trimmed = trimText(value);
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > SUBAGENT_SUMMARY_MAX_CHARS
    ? `${trimmed.slice(0, SUBAGENT_SUMMARY_MAX_CHARS)}…`
    : trimmed;
}

export function mapPermissionToRequestType(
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

export function mapPermissionDecision(reply: "once" | "always" | "reject"): string {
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

export function resolveTurnSnapshot(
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

export function appendTurnItem(
  context: OpenCodeSessionContext,
  turnId: TurnId | undefined,
  item: unknown,
): void {
  if (!turnId) {
    return;
  }
  resolveTurnSnapshot(context, turnId).items.push(item);
}

export function normalizeQuestionRequest(
  request: QuestionRequest,
): ReadonlyArray<UserInputQuestion> {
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

export function resolveTextStreamKind(part: Part | undefined): "assistant_text" | "reasoning_text" {
  return part?.type === "reasoning" ? "reasoning_text" : "assistant_text";
}

export function textFromPart(part: Part): string | undefined {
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

export const isoFromEpochMs = (value: number) =>
  DateTime.make(value).pipe(
    Option.match({
      onNone: () => undefined,
      onSome: DateTime.formatIso,
    }),
  );

export function messageRoleForPart(
  context: OpenCodeSessionContext,
  part: Pick<Part, "messageID" | "type">,
): "assistant" | "user" | undefined {
  const known = context.messageRoleById.get(part.messageID);
  if (known) {
    return known;
  }
  return part.type === "tool" ? "assistant" : undefined;
}

export function detailFromToolPart(part: Extract<Part, { type: "tool" }>): string | undefined {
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

export function toolStateCreatedAt(part: Extract<Part, { type: "tool" }>): string | undefined {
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
export function isMessageAbortedError(error: unknown): boolean {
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
