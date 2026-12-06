/**
 * Pure SDK message parsing, prompt building, error classification, and
 * diagnostic helpers for the Claude Agent adapter.
 *
 * @module claudeAdapter/messageHelpers
 */
import {
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  applyClaudePromptEffortPrefix,
  getModelSelectionStringOptionValue,
  resolvePromptInjectedEffort,
} from "@t3tools/shared/model";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import {
  type ApprovalRequestId,
  type CanonicalItemType,
  type ProviderInstanceId,
  ProviderItemId,
  type ProviderRuntimeEvent,
  type ProviderRuntimeTurnStatus,
  type ProviderSendTurnInput,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  RuntimeItemId,
  RuntimeRequestId,
  ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { resolveAttachmentPath } from "../../../attachmentStore.ts";
import { prepareModelCompatibleImage } from "../../../modelImageCompatibility.ts";
import { type ContextRecoveryReason, withContextRecoveryReminder } from "../../contextRecovery.ts";
import {
  type ProviderAdapterError,
  type ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
} from "../../Errors.ts";
import { hasRetryableUpstreamStatus } from "../../providerOverloadRetry.ts";
import { getClaudeModelCapabilities, normalizeClaudeCliEffort } from "../ClaudeProvider.ts";
import { encodeJsonStringForDiagnostics } from "../ClaudeToolClassification.ts";
import {
  CLAUDE_RESUME_PROMPT_NOTE,
  type ClaudeResumeState,
  type ClaudeSdkEffort,
  type ClaudeSessionContext,
  type ClaudeStreamFailureReason,
  type ClaudeTextStreamKind,
  type ClaudeToolResultStreamKind,
  type ParsedClaudeTaskNotification,
  PROVIDER,
} from "./types.ts";

export const decodeUnknownSubtype = Schema.decodeUnknownOption(
  Schema.Struct({ subtype: Schema.String }),
);
export const decodeUnknownMessageType = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.String }),
);
const decodeUnknownJsonStringExit = Schema.decodeUnknownExit(Schema.UnknownFromJsonString);

function firstLine(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const line = value.trim().split("\n", 1)[0]?.trim();
  return line ? line : undefined;
}

/**
 * Names a subagent's tool call the way the SDK's own `task_progress` does
 * ("Running <what the command is for>", "Reading <file>"), so a task reads the
 * same whichever side reported the step.
 */
export function describeClaudeSubagentStep(
  toolName: string,
  input: Record<string, unknown>,
): string {
  const file =
    firstLine(input.file_path) ?? firstLine(input.notebook_path) ?? firstLine(input.path);
  switch (toolName) {
    case "Read":
      return file ? `Reading ${file}` : "Reading a file";
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return file ? `Editing ${file}` : "Editing a file";
    case "Write":
      return file ? `Writing ${file}` : "Writing a file";
    case "Grep":
    case "Glob": {
      const pattern = firstLine(input.pattern);
      return pattern ? `Searching for ${pattern}` : "Searching";
    }
    case "WebFetch": {
      const url = firstLine(input.url);
      return url ? `Fetching ${url}` : "Fetching a page";
    }
    case "WebSearch": {
      const query = firstLine(input.query);
      return query ? `Searching the web for ${query}` : "Searching the web";
    }
    case "Skill": {
      const skill = firstLine(input.skill);
      return skill ? `Running /${skill}` : "Running a skill";
    }
    default: {
      const purpose =
        firstLine(input.description) ?? firstLine(input.command) ?? firstLine(input.cmd);
      return `Running ${purpose ?? toolName}`;
    }
  }
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isSyntheticClaudeThreadId(value: string): boolean {
  return value.startsWith("claude-thread-");
}

export function hasDurableClaudeSessionId(message: SDKMessage): boolean {
  if (message.type !== "system") {
    return true;
  }

  return (
    message.subtype !== "hook_started" &&
    message.subtype !== "hook_progress" &&
    message.subtype !== "hook_response"
  );
}

export function toMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.length > 0) {
    return cause.message;
  }
  return fallback;
}

export function isMissingClaudeResumeSession(cause: unknown): boolean {
  const pending: Array<unknown> = [cause];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (/no conversation found with session id\b/iu.test(current)) return true;
      continue;
    }
    if (typeof current !== "object" || current === null || visited.has(current)) continue;
    visited.add(current);
    if (
      current instanceof Error &&
      /no conversation found with session id\b/iu.test(current.message)
    ) {
      return true;
    }
    const record = current as Record<string, unknown>;
    if ("cause" in record) pending.push(record.cause);
  }
  return false;
}

function normalizeClaudeStreamMessages(
  cause: Cause.Cause<ProviderAdapterProcessError>,
): ReadonlyArray<string> {
  const errors: Array<string> = [];
  for (const error of Cause.prettyErrors(cause)) {
    const message = error.message.trim();
    if (message.length > 0) {
      errors.push(message);
    }
  }
  if (errors.length > 0) {
    return errors;
  }

  const squashed = toMessage(Cause.squash(cause), "").trim();
  return squashed.length > 0 ? [squashed] : [];
}

export function getEffectiveClaudeAgentEffort(
  effort: string | null | undefined,
  model: string | null | undefined,
): ClaudeSdkEffort | null {
  const normalized = normalizeClaudeCliEffort(effort, model);
  return normalized ? (normalized as ClaudeSdkEffort) : null;
}

export function classifyClaudeStreamFailure(
  messages: ReadonlyArray<string>,
): ClaudeStreamFailureReason {
  const text = messages.join(" ").toLowerCase();
  if (messages.some(isClaudeTransportTeardownMessage)) return "transport-teardown";
  if (
    text.includes("401") ||
    text.includes("unauthorized") ||
    text.includes("authentication") ||
    text.includes("invalid api key") ||
    text.includes("credit balance") ||
    text.includes("insufficient_quota")
  ) {
    return "authentication";
  }
  if (text.includes("429") || text.includes("rate limit") || text.includes("overloaded")) {
    return "rate-limit";
  }
  if (
    text.includes("enotfound") ||
    text.includes("etimedout") ||
    text.includes("econnrefused") ||
    text.includes("eai_again") ||
    text.includes("network") ||
    text.includes("fetch failed")
  ) {
    return "network";
  }
  return "unknown";
}

function isClaudeInterruptedMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("all fibers interrupted without error") ||
    normalized.includes("request was aborted") ||
    normalized.includes("interrupted by user")
  );
}

/**
 * Whether a stream failure is the transport being torn down underneath us.
 *
 * A restart kills the Claude CLI process, and the SDK's async iterable rejects
 * with whatever the broken pipe produced. `handleStreamExit` already suppresses
 * a *deliberate* shutdown, but the flag it checks is set by the shutdown path —
 * and the socket dies first, so the error wins the race and the user gets a red
 * "Claude runtime stream failed." toast for a routine restart they asked for.
 *
 * These shapes are the process going away, not the agent failing. The turn was
 * genuinely interrupted; calling it a failure blames the agent for a restart.
 */
export function isClaudeTransportTeardownMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("epipe") ||
    normalized.includes("econnreset") ||
    normalized.includes("err_stream_premature_close") ||
    normalized.includes("premature close") ||
    normalized.includes("socket hang up") ||
    normalized.includes("channel closed") ||
    normalized.includes("closed pipe") ||
    normalized.includes("write after end") ||
    normalized.includes("process exited") ||
    normalized.includes("sigterm") ||
    normalized.includes("sigkill")
  );
}

export function causeMessages(
  cause: Cause.Cause<ProviderAdapterProcessError>,
): ReadonlyArray<string> {
  return [
    ...normalizeClaudeStreamMessages(cause),
    ...cause.reasons.flatMap((reason) =>
      Cause.isFailReason(reason) ? [toMessage(reason.error.cause, "")] : [],
    ),
  ];
}

export function isClaudeInterruptedCause(cause: Cause.Cause<ProviderAdapterProcessError>): boolean {
  return (
    Cause.hasInterruptsOnly(cause) ||
    causeMessages(cause).some(
      (message) => isClaudeInterruptedMessage(message) || isClaudeTransportTeardownMessage(message),
    )
  );
}

function resultErrorsText(result: SDKResultMessage): string {
  return "errors" in result && Array.isArray(result.errors)
    ? result.errors.join(" ").toLowerCase()
    : "";
}

export function isClaudeUserAbortDiagnostic(result: SDKResultMessage): boolean {
  const raw = result as unknown as Record<string, unknown>;
  const terminalReason = typeof raw.terminal_reason === "string" ? raw.terminal_reason : "";
  const errors = resultErrorsText(result);
  if (
    result.subtype !== "error_during_execution" ||
    !errors.includes("[ede_diagnostic]") ||
    !errors.includes("result_type=user")
  ) {
    return false;
  }
  // `stop_reason=tool_use` means the session was torn down while a tool call
  // was still in flight — only an external abort (user Stop, process teardown)
  // produces that shape, so treat it as an interruption regardless of
  // terminal_reason.
  return terminalReason === "aborted_streaming" || errors.includes("stop_reason=tool_use");
}

export function isClaudeInterruptedResult(result: SDKResultMessage): boolean {
  const errors = resultErrorsText(result);
  if (errors.includes("interrupt")) {
    return true;
  }

  if (isClaudeUserAbortDiagnostic(result)) {
    return true;
  }

  return (
    result.subtype === "error_during_execution" &&
    result.is_error === false &&
    (errors.includes("request was aborted") ||
      errors.includes("interrupted by user") ||
      errors.includes("aborted"))
  );
}

export function asRuntimeItemId(value: string): RuntimeItemId {
  return RuntimeItemId.make(value);
}

export function asCanonicalTurnId(value: TurnId): TurnId {
  return value;
}

export function asRuntimeRequestId(value: ApprovalRequestId): RuntimeRequestId {
  return RuntimeRequestId.make(value);
}

export function readClaudeResumeState(resumeCursor: unknown): ClaudeResumeState | undefined {
  if (!resumeCursor || typeof resumeCursor !== "object") {
    return undefined;
  }
  const cursor = resumeCursor as {
    threadId?: unknown;
    resume?: unknown;
    sessionId?: unknown;
    resumeSessionAt?: unknown;
    turnCount?: unknown;
    forkSession?: unknown;
    effort?: unknown;
  };

  const threadIdCandidate = typeof cursor.threadId === "string" ? cursor.threadId : undefined;
  const threadId =
    threadIdCandidate && !isSyntheticClaudeThreadId(threadIdCandidate)
      ? ThreadId.make(threadIdCandidate)
      : undefined;
  const resumeCandidate =
    typeof cursor.resume === "string"
      ? cursor.resume
      : typeof cursor.sessionId === "string"
        ? cursor.sessionId
        : undefined;
  const resume = resumeCandidate && isUuid(resumeCandidate) ? resumeCandidate : undefined;
  const resumeSessionAt =
    typeof cursor.resumeSessionAt === "string" ? cursor.resumeSessionAt : undefined;
  const turnCountValue = typeof cursor.turnCount === "number" ? cursor.turnCount : undefined;

  return {
    ...(threadId ? { threadId } : {}),
    ...(resume ? { resume } : {}),
    ...(resumeSessionAt ? { resumeSessionAt } : {}),
    ...(turnCountValue !== undefined && Number.isInteger(turnCountValue) && turnCountValue >= 0
      ? { turnCount: turnCountValue }
      : {}),
    ...(cursor.forkSession === true ? { forkSession: true } : {}),
    ...(typeof cursor.effort === "string" ? { effort: cursor.effort } : {}),
  };
}

/** The resume prompt carries the note; every other prompt is sent as written. */
export function withClaudeResumeNote(text: string): string {
  return text.startsWith(RESUME_PROMPT) ? `${text}\n\n${CLAUDE_RESUME_PROMPT_NOTE}` : text;
}

function buildPromptText(
  input: ProviderSendTurnInput,
  boundInstanceId: ProviderInstanceId,
  contextRecovery?: ContextRecoveryReason,
): string {
  const rawEffort =
    input.modelSelection?.instanceId === boundInstanceId
      ? getModelSelectionStringOptionValue(input.modelSelection, "effort")
      : null;
  const claudeModel =
    input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection.model : undefined;
  const caps = getClaudeModelCapabilities(claudeModel);

  const promptEffort = resolvePromptInjectedEffort(caps, rawEffort);
  // The reminder goes inside the effort prefix so that prefix stays the first
  // thing in the prompt, where the runtime looks for it.
  return applyClaudePromptEffortPrefix(
    withContextRecoveryReminder(withClaudeResumeNote(input.input?.trim() ?? ""), contextRecovery),
    promptEffort,
  );
}

export function buildUserMessage(input: {
  readonly sdkContent: Array<Record<string, unknown>>;
}): SDKUserMessage {
  return {
    type: "user",
    session_id: "",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: input.sdkContent as unknown as SDKUserMessage["message"]["content"],
    },
  } as SDKUserMessage;
}

function buildClaudeImageContentBlock(input: {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}): Record<string, unknown> {
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: input.mimeType,
      data: Buffer.from(input.bytes).toString("base64"),
    },
  };
}

export const buildUserMessageEffect = Effect.fn("buildUserMessageEffect")(function* (
  input: ProviderSendTurnInput,
  dependencies: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly attachmentsDir: string;
    readonly boundInstanceId: ProviderInstanceId;
    readonly contextRecovery?: ContextRecoveryReason | undefined;
  },
) {
  const text = buildPromptText(input, dependencies.boundInstanceId, dependencies.contextRecovery);
  const sdkContent: Array<Record<string, unknown>> = [];

  if (text.length > 0) {
    sdkContent.push({ type: "text", text });
  }

  for (const attachment of input.attachments ?? []) {
    if (attachment.type !== "image") {
      continue;
    }

    const attachmentPath = resolveAttachmentPath({
      attachmentsDir: dependencies.attachmentsDir,
      attachment,
    });
    if (!attachmentPath) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "turn/start",
        detail: `Invalid attachment id '${attachment.id}'.`,
      });
    }

    const bytes = yield* dependencies.fileSystem.readFile(attachmentPath).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "turn/start",
            detail: "Failed to read attachment file.",
            cause,
          }),
      ),
    );

    const prepared = yield* Effect.promise(async () => {
      try {
        const image = await prepareModelCompatibleImage({
          bytes,
          mimeType: attachment.mimeType,
          name: attachment.name,
          maxOutputBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
        });
        return { type: "ready" as const, image };
      } catch (cause) {
        return {
          type: "omitted" as const,
          detail: cause instanceof Error ? cause.message : String(cause),
        };
      }
    });

    if (prepared.type === "omitted") {
      sdkContent.push({
        type: "text",
        text: `[Attachment '${attachment.name}' was omitted because it could not be converted to a model-compatible image. ${prepared.detail}]`,
      });
      continue;
    }

    sdkContent.push(
      buildClaudeImageContentBlock({
        mimeType: prepared.image.mimeType,
        bytes: prepared.image.bytes,
      }),
    );
  }

  return buildUserMessage({ sdkContent });
});

export function turnStatusFromResult(result: SDKResultMessage): ProviderRuntimeTurnStatus {
  if (result.subtype === "success" && !result.is_error) {
    return "completed";
  }
  if (result.subtype === "success") return "failed";

  const errors = resultErrorsText(result);
  if (isClaudeInterruptedResult(result)) {
    return "interrupted";
  }
  if (errors.includes("cancel")) {
    return "cancelled";
  }
  return "failed";
}

export function streamKindFromDeltaType(deltaType: string): ClaudeTextStreamKind {
  return deltaType.includes("thinking") ? "reasoning_text" : "assistant_text";
}

export function nativeProviderRefs(
  _context: ClaudeSessionContext,
  options?: {
    readonly providerItemId?: string | undefined;
  },
): NonNullable<ProviderRuntimeEvent["providerRefs"]> {
  if (options?.providerItemId) {
    return {
      providerItemId: ProviderItemId.make(options.providerItemId),
    };
  }
  return {};
}

export function extractAssistantTextBlocks(message: SDKMessage): Array<string> {
  if (message.type !== "assistant") {
    return [];
  }

  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) {
    return [];
  }

  const fragments: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const candidate = block as { type?: unknown; text?: unknown };
    if (
      candidate.type === "text" &&
      typeof candidate.text === "string" &&
      candidate.text.length > 0
    ) {
      fragments.push(candidate.text);
    }
  }

  return fragments;
}

export function extractContentBlockText(block: unknown): string {
  if (!block || typeof block !== "object") {
    return "";
  }

  const candidate = block as { type?: unknown; text?: unknown };
  return candidate.type === "text" && typeof candidate.text === "string" ? candidate.text : "";
}

function extractTextContent(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => extractTextContent(entry)).join("");
  }

  if (!value || typeof value !== "object") {
    return "";
  }

  const record = value as {
    text?: unknown;
    content?: unknown;
  };

  if (typeof record.text === "string") {
    return record.text;
  }

  return extractTextContent(record.content);
}

export function extractExitPlanModePlan(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const record = value as {
    plan?: unknown;
  };
  return typeof record.plan === "string" && record.plan.trim().length > 0
    ? record.plan.trim()
    : undefined;
}

export function exitPlanCaptureKey(input: {
  readonly toolUseId?: string | undefined;
  readonly planMarkdown: string;
}): string {
  return input.toolUseId && input.toolUseId.length > 0
    ? `tool:${input.toolUseId}`
    : `plan:${input.planMarkdown}`;
}

export function tryParseJsonRecord(value: string): Record<string, unknown> | undefined {
  const result = decodeUnknownJsonStringExit(value);
  if (!Exit.isSuccess(result)) {
    return undefined;
  }
  const parsed = result.value;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
}

export function toolInputFingerprint(input: Record<string, unknown>): string | undefined {
  return encodeJsonStringForDiagnostics(input);
}

export function toolResultStreamKind(
  itemType: CanonicalItemType,
): ClaudeToolResultStreamKind | undefined {
  switch (itemType) {
    case "command_execution":
      return "command_output";
    case "file_change":
      return "file_change_output";
    default:
      return undefined;
  }
}

export function toolResultBlocksFromUserMessage(message: SDKMessage): Array<{
  readonly toolUseId: string;
  readonly block: Record<string, unknown>;
  readonly text: string;
  readonly isError: boolean;
}> {
  if (message.type !== "user") {
    return [];
  }

  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) {
    return [];
  }

  const blocks: Array<{
    readonly toolUseId: string;
    readonly block: Record<string, unknown>;
    readonly text: string;
    readonly isError: boolean;
  }> = [];

  for (const entry of content) {
    if (!entry || typeof entry !== "object") {
      continue;
    }

    const block = entry as Record<string, unknown>;
    if (block.type !== "tool_result") {
      continue;
    }

    const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
    if (!toolUseId) {
      continue;
    }

    blocks.push({
      toolUseId,
      block,
      text: extractTextContent(block.content),
      isError: block.is_error === true,
    });
  }

  return blocks;
}

function extractXmlTagText(block: string, tag: string): string | undefined {
  const openTag = `<${tag}>`;
  const closeTag = `</${tag}>`;
  const start = block.indexOf(openTag);
  if (start < 0) return undefined;
  const contentStart = start + openTag.length;
  const end = block.indexOf(closeTag, contentStart);
  if (end < 0) return undefined;
  const value = block.slice(contentStart, end).trim();
  return value.length > 0 ? value : undefined;
}

export function isClaudeMonitorExpiryEvent(eventText: string): boolean {
  return /^\[Monitor (?:expired|timed out)\b/iu.test(eventText.trim());
}

export function parseClaudeTaskNotificationsFromUserMessage(
  message: SDKMessage,
): ReadonlyArray<ParsedClaudeTaskNotification> {
  if (message.type !== "user") {
    return [];
  }
  const content = (message.message as { content?: unknown } | undefined)?.content;
  const texts: Array<string> = [];
  if (typeof content === "string") {
    texts.push(content);
  } else if (Array.isArray(content)) {
    for (const entry of content) {
      if (!entry || typeof entry !== "object") continue;
      const block = entry as { type?: unknown; text?: unknown };
      if (block.type === "text" && typeof block.text === "string") {
        texts.push(block.text);
      }
    }
  }
  const notifications: Array<ParsedClaudeTaskNotification> = [];
  for (const text of texts) {
    let cursor = 0;
    while (cursor < text.length) {
      const start = text.indexOf("<task-notification>", cursor);
      if (start < 0) break;
      const bodyStart = start + "<task-notification>".length;
      const end = text.indexOf("</task-notification>", bodyStart);
      if (end < 0) break;
      const body = text.slice(bodyStart, end);
      cursor = end + "</task-notification>".length;
      const taskId = extractXmlTagText(body, "task-id");
      if (!taskId) continue;
      const status = extractXmlTagText(body, "status");
      const summary = extractXmlTagText(body, "summary");
      const event = extractXmlTagText(body, "event");
      const result = extractXmlTagText(body, "result");
      notifications.push({
        taskId,
        ...(status ? { status } : {}),
        ...(summary ? { summary } : {}),
        ...(event ? { event } : {}),
        ...(result ? { result } : {}),
      });
    }
  }
  return notifications;
}

export function readTaskStopTargetId(
  input: Record<string, unknown>,
  toolUseResult: Record<string, unknown> | undefined,
): string | undefined {
  for (const candidate of [
    input.task_id,
    input.taskId,
    toolUseResult?.task_id,
    toolUseResult?.taskId,
  ]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return undefined;
}

function toSessionError(
  threadId: ThreadId,
  cause: unknown,
): ProviderAdapterSessionNotFoundError | ProviderAdapterSessionClosedError | undefined {
  const normalized = toMessage(cause, "").toLowerCase();
  if (normalized.includes("unknown session") || normalized.includes("not found")) {
    return new ProviderAdapterSessionNotFoundError({
      provider: PROVIDER,
      threadId,
      cause,
    });
  }
  if (normalized.includes("closed")) {
    return new ProviderAdapterSessionClosedError({
      provider: PROVIDER,
      threadId,
      cause,
    });
  }
  return undefined;
}

export function toRequestError(
  threadId: ThreadId,
  method: string,
  cause: unknown,
): ProviderAdapterError {
  const sessionError = toSessionError(threadId, cause);
  if (sessionError) {
    return sessionError;
  }
  return new ProviderAdapterRequestError({
    provider: PROVIDER,
    method,
    detail: `${method} failed`,
    ...(hasRetryableUpstreamStatus(cause) ? { failureKind: "retryable-upstream" as const } : {}),
    cause,
  });
}

function sdkMessageType(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as { type?: unknown };
  return typeof record.type === "string" ? record.type : undefined;
}

function sdkMessageSubtype(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as { subtype?: unknown };
  return typeof record.subtype === "string" ? record.subtype : undefined;
}

export function sdkNativeMethod(message: SDKMessage): string {
  const subtype = sdkMessageSubtype(message);
  if (subtype) {
    return `claude/${message.type}/${subtype}`;
  }

  if (message.type === "stream_event") {
    const streamType = sdkMessageType(message.event);
    if (streamType) {
      const deltaType =
        streamType === "content_block_delta"
          ? sdkMessageType((message.event as { delta?: unknown }).delta)
          : undefined;
      if (deltaType) {
        return `claude/${message.type}/${streamType}/${deltaType}`;
      }
      return `claude/${message.type}/${streamType}`;
    }
  }

  return `claude/${message.type}`;
}

// Discriminator/identity keys carry no human-readable content; everything else
// on an unmodeled SDK message is potentially worth surfacing in the work log.
/**
 * System subtypes the CLI sends but the SDK's typed union does not declare, so
 * they cannot be switch cases and would otherwise fall through to the
 * unknown-subtype warning — surfacing a red row in the work log for something
 * that went fine.
 *
 * - `vcs_state_changed`: announces a commit, push or branch switch the agent
 *   just made. The work log already shows the command that did it, so the
 *   notice adds nothing except, until now, an error row for a successful push.
 * - `dev_intent`: the CLI's project scan guessing what kind of project this
 *   is (`kind: ios_app`, `trigger: project_scan`) for its own suggestions.
 */
export const IGNORED_WIRE_ONLY_SYSTEM_SUBTYPES: ReadonlySet<string> = new Set([
  "vcs_state_changed",
  "dev_intent",
]);

export const MAX_LOGGED_UNKNOWN_SDK_MESSAGE_KINDS = 256;

const SDK_MESSAGE_NOISE_KEYS = new Set([
  "type",
  "subtype",
  "uuid",
  "parent_uuid",
  "session_id",
  "parent_tool_use_id",
  "request_id",
]);

// Pull the salient scalar content out of a message the adapter doesn't model
// yet, so the work-log row shows what actually arrived (e.g. a notification's
// text) instead of an opaque "unhandled subtype" placeholder. Nested structures
// are left to the full payload retained in the event's `detail`.
function previewUnknownSdkContent(message: unknown): string | undefined {
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const parts: string[] = [];
  for (const [key, value] of Object.entries(message as Record<string, unknown>)) {
    if (SDK_MESSAGE_NOISE_KEYS.has(key)) {
      continue;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        parts.push(`${key}: ${trimmed}`);
      }
    } else if (typeof value === "number" || typeof value === "boolean") {
      parts.push(`${key}: ${String(value)}`);
    }
  }
  if (parts.length === 0) {
    return undefined;
  }
  const joined = parts.join(" · ");
  return joined.length > 280 ? `${joined.slice(0, 279)}…` : joined;
}

export function describeUnknownSdkMessage(kind: string, message: unknown): string {
  const preview = previewUnknownSdkContent(message);
  return preview ? `${kind} — ${preview}` : `${kind} (no displayable text content)`;
}

export function sdkNativeItemId(message: SDKMessage): string | undefined {
  if (message.type === "assistant") {
    const maybeId = (message.message as { id?: unknown }).id;
    if (typeof maybeId === "string") {
      return maybeId;
    }
    return undefined;
  }

  if (message.type === "user") {
    return toolResultBlocksFromUserMessage(message)[0]?.toolUseId;
  }

  if (message.type === "stream_event") {
    const event = message.event as {
      type?: unknown;
      content_block?: { id?: unknown };
    };
    if (event.type === "content_block_start" && typeof event.content_block?.id === "string") {
      return event.content_block.id;
    }
  }

  return undefined;
}
