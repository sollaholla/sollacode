/**
 * ClaudeAdapterLive - Scoped live implementation for the Claude Agent provider adapter.
 *
 * Wraps `@anthropic-ai/claude-agent-sdk` query sessions behind the generic
 * provider adapter contract and emits canonical runtime events.
 *
 * @module ClaudeAdapterLive
 */
import {
  type CanUseTool,
  type ElicitationRequest,
  type ElicitationResult,
  forkSession as forkClaudeSession,
  startup,
  type Options as ClaudeQueryOptions,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKMessage,
  type SDKControlGetContextUsageResponse,
  type SDKResultMessage,
  type SettingSource,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { ACTION_APPROVAL_QUESTION_ID } from "@t3tools/shared/actionApproval";
import { AGENT_MODE_RULES } from "@t3tools/shared/agentMode";
import { autoEffortSystemPrompt, chooseAutoEffort } from "@t3tools/shared/autoEffort";
import {
  IDLE_COMPACTION_MIN_TOKENS,
  type IdleCompactionReason,
} from "@t3tools/shared/idleCompaction";
import { parseCliArgs } from "@t3tools/shared/cliArgs";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import {
  ApprovalRequestId,
  type CanonicalItemType,
  type CanonicalRequestType,
  type ClaudeSettings,
  EventId,
  type MessageId,
  type ProviderApprovalDecision,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderItemId,
  type ProviderRuntimeEvent,
  type ProviderRuntimeTurnStatus,
  type ProviderSendTurnInput,
  type ProviderSession,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ThreadTokenUsageSnapshot,
  type ProviderUserInputAnswers,
  type RuntimeContentStreamKind,
  RuntimeItemId,
  RuntimeRequestId,
  RuntimeTaskId,
  ThreadId,
  TurnId,
  type ProviderLiveSteerTarget,
  type UserInputQuestion,
} from "@t3tools/contracts";
import {
  applyClaudePromptEffortPrefix,
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  getProviderOptionDescriptors,
  resolvePromptInjectedEffort,
} from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const decodeUnknownSubtype = Schema.decodeUnknownOption(Schema.Struct({ subtype: Schema.String }));
const decodeUnknownMessageType = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.String }));

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { prepareModelCompatibleImage } from "../../modelImageCompatibility.ts";
import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import {
  CLAUDE_AUTO_EFFORT_REQUEST_LEVEL,
  CLAUDE_SET_EFFORT_TOOL,
  CLAUDE_SET_EFFORT_TOOL_DEFINITION,
  claudeEffortChangeKeptCache,
  claudeSetEffortReply,
  makeClaudeAutoEffortState,
  readClaudeSetEffortRequest,
  resolveClaudeAutoEffortLevel,
  type ClaudeAutoEffortState,
} from "../claudeAutoEffort.ts";
import { spawnClaudeProcessGroup } from "../claudeProcessGroup.ts";
import { type ContextRecoveryReason, withContextRecoveryReminder } from "../contextRecovery.ts";
import {
  claudeTurnUsage,
  EMPTY_CLAUDE_USAGE_LEDGER,
  type ClaudeUsageLedger,
} from "../claudeTurnUsage.ts";
import {
  isMissingClaudeSdkExecutable,
  resolveClaudeSdkExecutablePath,
} from "../Drivers/ClaudeExecutable.ts";
import {
  CLAUDE_CODE_NOT_INSTALLED_MESSAGE,
  mapKnownProviderFailure,
} from "../providerFailureMessage.ts";
import { makeClaudeEnvironment } from "../Drivers/ClaudeHome.ts";
import { claudeSessionProxyEnvironment } from "@t3tools/shared/claudeEnvironment";
import {
  PROJECT_CHECK_FAILED_WORKLOG_SUMMARY,
  ProjectCheckStore,
  projectCheckHooks,
} from "../projectCheckHook.ts";
import {
  ensureSollaSkillsPlugin,
  resolveBundledSkillsDir,
  sollaSkillsEnabled,
} from "../sollaSkills.ts";
import packageJson from "../../../package.json" with { type: "json" };
import { LOCAL_SERVER_POLICY, SOLLA_THREAD_ENV } from "../sollaThreadTag.ts";
import {
  SYSTEM_PROMPT_MEMORY_POLICY,
  WORKSPACE_STORAGE_POLICY,
} from "../workspaceStoragePolicy.ts";
import * as SessionAgentContext from "../sessionAgentContext.ts";
import { SOLLA_MCP_AGENT_CONTEXT } from "../sideChatContext.ts";
import { isProcessShuttingDown, watchProcessShutdown } from "../processShutdown.ts";
import {
  hasRetryableUpstreamStatus,
  providerOverloadExhaustedMessage,
  providerOverloadRetryReason,
  isRetryableUpstreamStatus,
} from "../providerOverloadRetry.ts";
import {
  getClaudeModelCapabilities,
  isClaudeAutoEffort,
  isClaudeUltracodeEffort,
  normalizeClaudeCliEffort,
  resolveClaudeApiModelId,
  resolveClaudeEffort,
} from "./ClaudeProvider.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  type ProviderAdapterError,
} from "../Errors.ts";
import { type ClaudeAdapterShape } from "../Services/ClaudeAdapter.ts";
import { type EventNdjsonLogger, makeEventNdjsonLogger } from "./EventNdjsonLogger.ts";
import { isTodoWriteTool, planStepsFromTodoInput } from "../todoPlanSteps.ts";
import {
  CLAUDE_PROXY_FIRST_BYTE_TIMEOUT_MS,
  CLAUDE_PROXY_API_TIMEOUT_MS,
  shouldReportTokenOptimizerSummary,
  startClaudeTokenOptimizerProxy,
  type ClaudeTokenOptimizerProxy,
  type ClaudeTokenOptimizerState,
} from "./ClaudeTokenOptimizerProxy.ts";
import {
  createClaudeMcpSdkProxy,
  type ClaudeMcpLocalTool,
  type ClaudeMcpSdkProxy,
} from "./ClaudeMcpSdkProxy.ts";
import {
  maxClaudeContextWindowFromModelUsage,
  selectedClaudeContextWindow,
  resolveAutoCompactionTokenThreshold,
  resolveClaudeUsableContextWindow,
  finiteNonNegativeInteger,
  claudeUsageInputTokens,
  claudePromptCacheTtlMs,
  claudeUsageOutputTokens,
  lastClaudeUsageIteration,
  claudeTotalProcessedTokens,
  normalizeClaudeActiveTokenUsage,
  normalizeClaudeContextUsageApiSnapshot,
  compactBoundaryTokenUsageSnapshot,
} from "./ClaudeTokenUsage.ts";
import {
  classifyToolItemType,
  classifyRequestType,
  readClaudeToolUseResult,
  applyClaudeTaskToolResult,
  planStepsFromClaudeTasks,
  summarizeToolRequest,
  titleForTool,
  type ClaudeTaskState,
  encodeJsonStringForDiagnostics,
  type ToolInFlight,
} from "./ClaudeToolClassification.ts";
const decodeUnknownJsonStringExit = Schema.decodeUnknownExit(Schema.UnknownFromJsonString);

const PROVIDER = ProviderDriverKind.make("claudeAgent");
type ClaudeTextStreamKind = Extract<RuntimeContentStreamKind, "assistant_text" | "reasoning_text">;
type ClaudeToolResultStreamKind = Extract<
  RuntimeContentStreamKind,
  "command_output" | "file_change_output"
>;
type ClaudeSdkEffort = NonNullable<ClaudeQueryOptions["effort"]>;

/**
 * Claude Code writes the assistant line "No response requested." after an
 * interrupted message whenever it resumes a session, which Solla does each time
 * a chat's model or effort changes. It is not a model reply, but the model
 * reads it as its own: after two of them in a row it answered a settings change
 * with the same words and stopped, and another agent apologised for having
 * "said" one. Part of every session's fixed system text, so it costs no cache.
 */
export const CLAUDE_INTERRUPTED_REPLY_NOTE = [
  "<solla_interrupted_turns>",
  'When this session is resumed after an interruption, Claude Code adds an assistant line "No response requested." after the interrupted message. Those lines are written by Claude Code, not by you, and say nothing about what the person wants.',
  'Always answer the newest message. Never reply with "No response requested." yourself. When a message asks you to apply new settings and continue, carry on with the work in hand.',
  "</solla_interrupted_turns>",
].join("\n");

/**
 * Claude's Monitor tool spawns a background watcher that keeps a Solla thread
 * marked Working until it exits, expires, or is stopped. Unbounded `tail -f`
 * and `while true` monitors frequently outlived the job they watched and sat
 * open until timeout or manual cancellation. Part of every session's fixed
 * system text, so it costs no cache.
 */
export const CLAUDE_MONITOR_LIFECYCLE_NOTE = [
  "<solla_monitors>",
  "In Solla Code, an active `Monitor` task keeps the chat marked Working until it exits, expires, or is stopped.",
  "Write `Monitor` commands so they exit as soon as the watched process or condition finishes (for example, exit when the target PID or done-marker finishes) rather than running open-ended `tail -f` or `while true` loops.",
  "Call `TaskStop` on any `Monitor` as soon as you no longer need it — when the watched job ends, before replacing a monitor with a new one, and before ending with `AGENT_STOP`.",
  "</solla_monitors>",
].join("\n");

/**
 * Grace window before an empty/omitted `background_tasks_changed` roster may
 * settle a newly started task that has not yet appeared in any roster frame,
 * protecting against stale out-of-order roster snapshots during task startup.
 */
const BACKGROUND_TASK_ROSTER_GRACE_MS = 5_000;

type PromptQueueItem =
  | {
      readonly type: "message";
      readonly turnId: TurnId;
      readonly message: SDKUserMessage;
      /**
       * Set when the caller knew which message this prompt came from, so the
       * moment the SDK pulls it off the queue can be reported as delivered.
       */
      readonly messageId?: MessageId;
      /** Exact running turn allowed to consume this queued follow-up. */
      readonly liveSteerTarget?: ProviderLiveSteerTarget;
      /** Settled only when the SDK prompt iterator accepts or rejects this input. */
      readonly acceptance?: Deferred.Deferred<void, ProviderAdapterRequestError>;
    }
  | {
      readonly type: "terminate";
    };

interface ClaudeResumeState {
  readonly threadId?: ThreadId;
  readonly resume?: string;
  readonly resumeSessionAt?: string;
  readonly turnCount?: number;
  readonly forkSession?: boolean;
  /** Auto effort only: the level of the work in hand when the cursor was written. */
  readonly effort?: string;
}

type PromptQueueMessageItem = Extract<PromptQueueItem, { readonly type: "message" }>;

/** The prompt that makes Claude Code compact the conversation. */
const CLAUDE_COMPACT_COMMAND = "/compact";

/** How long a turn waits for a compaction running between turns before going ahead. */
const IDLE_COMPACTION_WAIT = Duration.minutes(10);

/**
 * A `/compact` the adapter sent itself, because the session's prompt cache
 * lapsed on a large history. It runs either at the start of a turn, ahead of
 * the message the turn was started for, or between turns.
 *
 * Ground truth from Claude Code 2.1.322 against a mock: the command produces
 * `status: compacting`, a `status` carrying `compact_result` (and
 * `compact_error` when it failed or was interrupted), a `compact_boundary`
 * when it compacted, a synthetic assistant note when it did not
 * ("Compaction canceled.", "Error: No messages to compact"), and then a
 * `result` with `num_turns: 0`. A prompt queued behind the command runs after
 * it even when the command was interrupted, which is why the message is held
 * here until the command is over rather than queued behind it.
 */
interface ClaudeCompactionStep {
  readonly reason: IdleCompactionReason;
  /** The turn the compaction runs inside; undefined between turns. */
  readonly turnId: TurnId | undefined;
  /**
   * Builds the message the turn was started for. Built once compaction is
   * over, so it can carry the reminder that the history is now a summary.
   */
  readonly first:
    | ((
        contextRecovery: ContextRecoveryReason | undefined,
      ) => Effect.Effect<PromptQueueMessageItem, ProviderAdapterError>)
    | undefined;
  readonly firstAcceptance: Deferred.Deferred<void, ProviderAdapterRequestError> | undefined;
  /** Messages sent into the turn while it compacts, delivered after the first, in order. */
  readonly held: Array<PromptQueueMessageItem>;
  /** Resolves when the command is over: true when it compacted. */
  readonly done: Deferred.Deferred<boolean>;
  compacted: boolean;
  /** Set once the CLI has said the command is over, so the next result is its own. */
  ended: boolean;
  /** Set when the person stopped the turn while it compacted. */
  cancelled: boolean;
}

interface ClaudeTurnState {
  readonly turnId: TurnId;
  readonly startedAt: string;
  /**
   * True for turns auto-started by assistant output arriving without an
   * active turn (background agent/subagent responses between user prompts).
   * Synthetic turns are auto-closed by the next sendTurn; real turns are
   * steered instead (the queued message continues the same turn).
   */
  readonly synthetic?: boolean;
  readonly items: Array<unknown>;
  readonly assistantTextBlocks: Map<number, AssistantTextBlockState>;
  readonly assistantTextBlockOrder: Array<AssistantTextBlockState>;
  readonly capturedProposedPlanKeys: Set<string>;
  nextSyntheticAssistantBlockIndex: number;
}

interface AssistantTextBlockState {
  readonly itemId: string;
  readonly blockIndex: number;
  emittedTextDelta: boolean;
  fallbackText: string;
  streamClosed: boolean;
  completionEmitted: boolean;
}

interface PendingApproval {
  readonly requestType: CanonicalRequestType;
  readonly detail?: string;
  readonly suggestions?: ReadonlyArray<PermissionUpdate>;
  readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
}

/**
 * Permission updates applied for an "Always allow this session" decision.
 *
 * Claude Code's suggestions are reused when present but rescoped to
 * `destination: "session"` — echoing them verbatim would persist the
 * session-only choice as a permanent rule (suggestions typically target
 * `localSettings`, i.e. `.claude/settings.local.json`). When Claude Code
 * offers no suggestion — common for MCP tools — fall back to a whole-tool
 * session allow rule so the decision still sticks for the session instead of
 * silently degrading into a one-shot accept.
 */
function toSessionPermissionUpdates(
  toolName: string,
  suggestions: ReadonlyArray<PermissionUpdate> | undefined,
): Array<PermissionUpdate> {
  const sessionScoped = (suggestions ?? []).map(
    (suggestion): PermissionUpdate => ({ ...suggestion, destination: "session" }),
  );
  if (sessionScoped.length > 0) {
    return sessionScoped;
  }
  return [
    {
      type: "addRules",
      rules: [{ toolName }],
      behavior: "allow",
      destination: "session",
    },
  ];
}

interface PendingUserInput {
  readonly questions: ReadonlyArray<UserInputQuestion>;
  readonly answers: Deferred.Deferred<ProviderUserInputAnswers>;
  /** Unparks the waiting handler as cancelled. Session teardown must run it. */
  readonly cancel: Effect.Effect<void>;
}

/**
 * A running subagent whose steps this adapter may have to report itself.
 *
 * A subagent started with the Agent tool sends `task_progress` for every tool
 * call it makes. One started by a forked skill (`/code-review`) sends none:
 * the only trace of its work is its tool calls, forwarded as assistant
 * messages that carry `parent_tool_use_id`. Unreported, a review that ran for
 * forty minutes showed nothing but "Working" (seen 2026-11-09).
 */
interface ClaudeSubagentTask {
  /** The tool call that started it; its messages name this as their parent. */
  readonly toolUseId: string | undefined;
  readonly startedAtMs: number;
  /** The SDK reports this task's progress itself, so we stay out of its way. */
  reportsProgress: boolean;
  toolUses: number;
}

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

/** The task a forwarded subagent message belongs to, if we saw it start. */
function subagentTaskIdForMessage(
  tasks: ReadonlyMap<string, ClaudeSubagentTask>,
  message: { readonly parent_tool_use_id?: string | null },
): string | undefined {
  // Not in the SDK's types, but every forwarded subagent message carries the
  // id of the agent that wrote it, which is also its task id.
  const agentId = (message as { readonly agent_id?: unknown }).agent_id;
  if (typeof agentId === "string" && tasks.has(agentId)) return agentId;
  // Older CLIs: fall back to the tool call that started the subagent.
  const parent = message.parent_tool_use_id;
  if (typeof parent !== "string") return undefined;
  for (const [taskId, task] of tasks) {
    if (task.toolUseId === parent) return taskId;
  }
  return undefined;
}

interface ClaudeSessionContext {
  session: ProviderSession;
  readonly promptQueue: Queue.Queue<PromptQueueItem>;
  readonly pendingPromptAcceptances: Set<Deferred.Deferred<void, ProviderAdapterRequestError>>;
  readonly query: ClaudeQueryRuntime;
  readonly mcpProxy: ClaudeMcpSdkProxy | undefined;
  readonly tokenOptimizerProxy: ClaudeTokenOptimizerProxy | undefined;
  readonly tokenOptimizerState: ClaudeTokenOptimizerState;
  streamFiber: Fiber.Fiber<void, Error> | undefined;
  readonly startedAt: string;
  readonly basePermissionMode: PermissionMode | undefined;
  currentApiModelId: string | undefined;
  resumeSessionId: string | undefined;
  readonly pendingApprovals: Map<ApprovalRequestId, PendingApproval>;
  readonly pendingUserInputs: Map<ApprovalRequestId, PendingUserInput>;
  readonly turns: Array<{
    id: TurnId;
    items: Array<unknown>;
  }>;
  readonly inFlightTools: Map<number, ToolInFlight>;
  readonly monitorToolUseIds: Set<string>;
  readonly activeBackgroundTaskIds: Set<string>;
  readonly activeBackgroundTaskStartedAtMs: Map<string, number>;
  readonly activeBackgroundTaskDescriptions: Map<string, string>;
  readonly activeMonitorTaskIds: Set<string>;
  readonly seenInBackgroundTaskRoster: Set<string>;
  readonly subagentTasks: Map<string, ClaudeSubagentTask>;
  readonly claudeTasks: Map<string, ClaudeTaskState>;
  /** Set when the session's effort is Auto: the level is chosen per message. */
  readonly autoEffort: ClaudeAutoEffortState | undefined;
  /** Set while a `/compact` the adapter sent itself is running. */
  compactionStep: ClaudeCompactionStep | undefined;
  /** The lifetime of the prompt cache the session's last cache-writing request used. */
  promptCacheTtlMs: number | undefined;
  /** When the main conversation's last request began, which is when its cache was last refreshed. */
  lastRequestAtMs: number | undefined;
  turnState: ClaudeTurnState | undefined;
  lastKnownContextWindow: number | undefined;
  autoCompactionBaseWindow: number | undefined;
  lastKnownTokenUsage: ThreadTokenUsageSnapshot | undefined;
  lastKnownTotalProcessedTokens: number | undefined;
  /** Session usage as of the last result; undefined until a resumed session reports one. */
  usageLedger: ClaudeUsageLedger | undefined;
  lastAssistantUuid: string | undefined;
  lastThreadStartedId: string | undefined;
  lastApiError: { readonly message: string; readonly retryable: boolean } | undefined;
  lastOverloadRetry:
    | {
        readonly attempt: number;
        readonly maxRetries: number;
      }
    | undefined;
  /**
   * Set when the runtime drops earlier turns from the context window, and
   * consumed by the next outgoing prompt. Held on the session rather than
   * emitted immediately because a compaction boundary arrives between turns,
   * where there is no prompt to attach it to.
   */
  pendingContextRecovery: ContextRecoveryReason | undefined;
  stopped: boolean;
}

function rememberMonitorTool(context: ClaudeSessionContext, id: string, name: string): void {
  if (name !== "Monitor") return;
  // A task start can follow the tool result, after inFlightTools has removed it.
  // Keep a bounded identity cache across turns for that later SDK message.
  context.monitorToolUseIds.add(id);
  if (context.monitorToolUseIds.size > 256) {
    const oldest = context.monitorToolUseIds.values().next().value;
    if (oldest !== undefined) context.monitorToolUseIds.delete(oldest);
  }
}

function clearTrackedBackgroundTask(context: ClaudeSessionContext, taskId: string): void {
  context.activeBackgroundTaskIds.delete(taskId);
  context.activeBackgroundTaskStartedAtMs.delete(taskId);
  context.activeBackgroundTaskDescriptions.delete(taskId);
  context.activeMonitorTaskIds.delete(taskId);
  context.seenInBackgroundTaskRoster.delete(taskId);
  context.subagentTasks.delete(taskId);
}

function clearAllTrackedBackgroundTasks(context: ClaudeSessionContext): void {
  context.activeBackgroundTaskIds.clear();
  context.activeBackgroundTaskStartedAtMs.clear();
  context.activeBackgroundTaskDescriptions.clear();
  context.activeMonitorTaskIds.clear();
  context.seenInBackgroundTaskRoster.clear();
  context.subagentTasks.clear();
}

interface ClaudeQueryRuntime extends AsyncIterable<SDKMessage> {
  readonly interrupt: () => Promise<void>;
  readonly setModel: (model?: string) => Promise<void>;
  readonly setPermissionMode: (mode: PermissionMode) => Promise<void>;
  readonly setMaxThinkingTokens: (maxThinkingTokens: number | null) => Promise<void>;
  readonly applyFlagSettings: Query["applyFlagSettings"];
  /**
   * Optional because the fake runtimes used by the adapter tests implement
   * only the control requests they exercise. A real SDK query always has it.
   */
  readonly stopTask?: (taskId: string) => Promise<void>;
  readonly getContextUsage?: () => Promise<SDKControlGetContextUsageResponse>;
  readonly close: () => void;
}

export interface ClaudeAdapterLiveOptions {
  readonly supportsThinkingDisplay?: () => boolean;
  readonly getModelCapabilities?: (
    model: string | null | undefined,
  ) => ReturnType<typeof getClaudeModelCapabilities> | undefined;
  readonly instanceId?: ProviderInstanceId;
  readonly environment?: NodeJS.ProcessEnv;
  readonly createQuery?: (input: {
    readonly prompt: AsyncIterable<SDKUserMessage>;
    readonly options: ClaudeQueryOptions;
  }) => ClaudeQueryRuntime | Promise<ClaudeQueryRuntime>;
  readonly createMcpProxy?: typeof createClaudeMcpSdkProxy;
  readonly forkSession?: typeof forkClaudeSession;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isSyntheticClaudeThreadId(value: string): boolean {
  return value.startsWith("claude-thread-");
}

function hasDurableClaudeSessionId(message: SDKMessage): boolean {
  if (message.type !== "system") {
    return true;
  }

  return (
    message.subtype !== "hook_started" &&
    message.subtype !== "hook_progress" &&
    message.subtype !== "hook_response"
  );
}

function toMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.length > 0) {
    return cause.message;
  }
  return fallback;
}

function isMissingClaudeResumeSession(cause: unknown): boolean {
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

function getEffectiveClaudeAgentEffort(
  effort: string | null | undefined,
  model: string | null | undefined,
): ClaudeSdkEffort | null {
  const normalized = normalizeClaudeCliEffort(effort, model);
  return normalized ? (normalized as ClaudeSdkEffort) : null;
}

/**
 * A stream failure's kind, derived from its cause but reproducing none of it.
 *
 * Named categories rather than the message because the cause can contain
 * credential material and this ends up in a stored, client-visible payload.
 * Matched most-specific first: a rate limit and an auth failure both mention
 * the request being rejected, and a torn-down pipe can mention almost anything.
 */
export type ClaudeStreamFailureReason =
  | "transport-teardown"
  | "authentication"
  | "rate-limit"
  | "network"
  | "unknown";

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
function isClaudeTransportTeardownMessage(message: string): boolean {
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

function causeMessages(cause: Cause.Cause<ProviderAdapterProcessError>): ReadonlyArray<string> {
  return [
    ...normalizeClaudeStreamMessages(cause),
    ...cause.reasons.flatMap((reason) =>
      Cause.isFailReason(reason) ? [toMessage(reason.error.cause, "")] : [],
    ),
  ];
}

function isClaudeInterruptedCause(cause: Cause.Cause<ProviderAdapterProcessError>): boolean {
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

function isClaudeUserAbortDiagnostic(result: SDKResultMessage): boolean {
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

function asRuntimeItemId(value: string): RuntimeItemId {
  return RuntimeItemId.make(value);
}

function asCanonicalTurnId(value: TurnId): TurnId {
  return value;
}

function asRuntimeRequestId(value: ApprovalRequestId): RuntimeRequestId {
  return RuntimeRequestId.make(value);
}

function readClaudeResumeState(resumeCursor: unknown): ClaudeResumeState | undefined {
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

const CLAUDE_SETTING_SOURCES = [
  "user",
  "project",
  "local",
] as const satisfies ReadonlyArray<SettingSource>;

/**
 * Said with every resume prompt. After a restart Claude Code puts its own
 * "No response requested." line just before the prompt, and the standing
 * system note alone did not stop the model copying it as its whole reply
 * (2026-11-10, twice after app installs).
 */
export const CLAUDE_RESUME_PROMPT_NOTE =
  '(The "No response requested." line just before this message was added by Claude Code when the session restarted. It is not your reply and not the person\'s wish. Do not repeat it: continue the task.)';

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

function buildUserMessage(input: {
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

const buildUserMessageEffect = Effect.fn("buildUserMessageEffect")(function* (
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

function turnStatusFromResult(result: SDKResultMessage): ProviderRuntimeTurnStatus {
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

function streamKindFromDeltaType(deltaType: string): ClaudeTextStreamKind {
  return deltaType.includes("thinking") ? "reasoning_text" : "assistant_text";
}

function nativeProviderRefs(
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

function extractAssistantTextBlocks(message: SDKMessage): Array<string> {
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

function extractContentBlockText(block: unknown): string {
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

function extractExitPlanModePlan(value: unknown): string | undefined {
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

function exitPlanCaptureKey(input: {
  readonly toolUseId?: string | undefined;
  readonly planMarkdown: string;
}): string {
  return input.toolUseId && input.toolUseId.length > 0
    ? `tool:${input.toolUseId}`
    : `plan:${input.planMarkdown}`;
}

function tryParseJsonRecord(value: string): Record<string, unknown> | undefined {
  const result = decodeUnknownJsonStringExit(value);
  if (!Exit.isSuccess(result)) {
    return undefined;
  }
  const parsed = result.value;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
}

function toolInputFingerprint(input: Record<string, unknown>): string | undefined {
  return encodeJsonStringForDiagnostics(input);
}

function toolResultStreamKind(itemType: CanonicalItemType): ClaudeToolResultStreamKind | undefined {
  switch (itemType) {
    case "command_execution":
      return "command_output";
    case "file_change":
      return "file_change_output";
    default:
      return undefined;
  }
}

function toolResultBlocksFromUserMessage(message: SDKMessage): Array<{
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

interface ParsedClaudeTaskNotification {
  readonly taskId: string;
  readonly status?: string;
  readonly summary?: string;
  readonly event?: string;
  readonly result?: string;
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

function isClaudeMonitorExpiryEvent(eventText: string): boolean {
  return /^\[Monitor (?:expired|timed out)\b/iu.test(eventText.trim());
}

function parseClaudeTaskNotificationsFromUserMessage(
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

function readTaskStopTargetId(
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

function toRequestError(threadId: ThreadId, method: string, cause: unknown): ProviderAdapterError {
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

function sdkNativeMethod(message: SDKMessage): string {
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
const IGNORED_WIRE_ONLY_SYSTEM_SUBTYPES: ReadonlySet<string> = new Set([
  "vcs_state_changed",
  "dev_intent",
]);

/**
 * Message kinds this process has already logged as unrecognised. A new CLI
 * release's message is news for us once, not a row for the user every turn.
 */
const loggedUnknownSdkMessageKinds = new Set<string>();

/**
 * Note a Claude message the adapter does not model yet. It goes to the server
 * log, not the work log: a new kind of CLI message is almost always a status
 * notice, and showing each one as a warning filled threads with rows that
 * meant nothing to the user. Failures reach the user through the result and
 * error paths, which do not come through here.
 */
const logUnknownSdkMessage = (kind: string, message: unknown) =>
  Effect.suspend(() => {
    if (loggedUnknownSdkMessageKinds.has(kind)) return Effect.void;
    loggedUnknownSdkMessageKinds.add(kind);
    return Effect.logInfo("Claude sent a message kind the adapter does not model yet.").pipe(
      Effect.annotateLogs({ kind, preview: describeUnknownSdkMessage(kind, message) }),
    );
  });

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

function describeUnknownSdkMessage(kind: string, message: unknown): string {
  const preview = previewUnknownSdkContent(message);
  return preview ? `${kind} — ${preview}` : `${kind} (no displayable text content)`;
}

function sdkNativeItemId(message: SDKMessage): string | undefined {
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

export const makeClaudeAdapter = Effect.fn("makeClaudeAdapter")(function* (
  claudeSettings: ClaudeSettings,
  options?: ClaudeAdapterLiveOptions,
) {
  const boundInstanceId = options?.instanceId ?? ProviderInstanceId.make("claudeAgent");
  const modelCapabilities = (model: string | null | undefined) =>
    options?.getModelCapabilities?.(model) ?? getClaudeModelCapabilities(model);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig;
  const projectCheckStore = Option.getOrUndefined(yield* Effect.serviceOption(ProjectCheckStore));
  const crypto = yield* Crypto.Crypto;
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, options?.environment).pipe(
    Effect.provideService(Path.Path, path),
  );
  const claudeSdkExecutablePath = yield* resolveClaudeSdkExecutablePath(
    claudeSettings.binaryPath,
    claudeEnvironment,
  );
  const nativeEventLogger =
    options?.nativeEventLogger ??
    (options?.nativeEventLogPath !== undefined
      ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
          stream: "native",
        })
      : undefined);
  const managedNativeEventLogger =
    options?.nativeEventLogger === undefined ? nativeEventLogger : undefined;

  // Windows has no process groups, so there the SDK spawns the CLI itself.
  const groupClaudeProcesses = (yield* HostProcessPlatform) !== "win32";
  const createQuery =
    options?.createQuery ??
    (async (input: {
      readonly prompt: AsyncIterable<SDKUserMessage>;
      readonly options: ClaudeQueryOptions;
    }) => {
      // `query()` begins consuming streaming input as soon as the subprocess
      // is spawned. That lets the first model request race the CLI's MCP
      // registry: the API can receive an MCP schema while the local executor
      // still answers the resulting tool call with "No such tool available".
      // Warm startup completes the initialize handshake (including always-load
      // MCP servers) before releasing the first prompt to Claude.
      const warmQuery = await startup({
        options:
          !groupClaudeProcesses || input.options.spawnClaudeCodeProcess !== undefined
            ? input.options
            : { ...input.options, spawnClaudeCodeProcess: spawnClaudeProcessGroup },
      });
      return warmQuery.query(input.prompt) as ClaudeQueryRuntime;
    });
  const createMcpProxy = options?.createMcpProxy ?? createClaudeMcpSdkProxy;
  const materializeFork = options?.forkSession ?? forkClaudeSession;

  const sessions = new Map<ThreadId, ClaudeSessionContext>();
  /**
   * Models on which an Auto effort change was seen to discard the cached
   * conversation after all. Once a model is here, a level is only lowered when
   * there is no warm cache to lose. Kept for the life of the process.
   */
  const effortChangeRestartsCache = new Set<string>();
  let stoppingAll = false;
  // Held for the adapter's lifetime and released with it, so repeated builds
  // in a test run cannot accumulate signal listeners.
  const unwatchShutdown = watchProcessShutdown();
  yield* Effect.addFinalizer(() => Effect.sync(unwatchShutdown));
  const runtimeEventQueue = yield* Queue.unbounded<ProviderRuntimeEvent>();

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const randomUUIDv4 = crypto.randomUUIDv4.pipe(
    Effect.mapError(
      (cause) =>
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "crypto/randomUUIDv4",
          detail: "Failed to generate Claude runtime identifier.",
          cause,
        }),
    ),
  );
  const nextEventId = Effect.map(randomUUIDv4, (id) => EventId.make(id));
  const makeEventStamp = () => Effect.all({ eventId: nextEventId, createdAt: nowIso });

  const offerRuntimeEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
    Queue.offer(runtimeEventQueue, event).pipe(Effect.asVoid);

  const logNativeSdkMessage = Effect.fnUntraced(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (!nativeEventLogger) {
      return;
    }

    const observedAt = yield* nowIso;
    const itemId = sdkNativeItemId(message);

    yield* nativeEventLogger.write(
      {
        observedAt,
        event: {
          id:
            "uuid" in message && typeof message.uuid === "string"
              ? message.uuid
              : yield* randomUUIDv4,
          kind: "notification",
          provider: PROVIDER,
          createdAt: observedAt,
          method: sdkNativeMethod(message),
          ...(typeof message.session_id === "string"
            ? { providerThreadId: message.session_id }
            : {}),
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          ...(itemId ? { itemId: ProviderItemId.make(itemId) } : {}),
          payload: message,
        },
      },
      context.session.threadId,
    );
  });

  const snapshotThread = Effect.fn("snapshotThread")(function* (context: ClaudeSessionContext) {
    const threadId = context.session.threadId;
    if (!threadId) {
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: "readThread",
        issue: "Session thread id is not initialized yet.",
      });
    }
    return {
      threadId,
      turns: context.turns.map((turn) => ({
        id: turn.id,
        items: [...turn.items],
      })),
    };
  });

  const updateResumeCursor = Effect.fn("updateResumeCursor")(function* (
    context: ClaudeSessionContext,
  ) {
    const threadId = context.session.threadId;
    if (!threadId) return;

    const resumeCursor = {
      threadId,
      ...(context.resumeSessionId ? { resume: context.resumeSessionId } : {}),
      ...(context.lastAssistantUuid ? { resumeSessionAt: context.lastAssistantUuid } : {}),
      turnCount: context.turns.length,
      ...(context.autoEffort ? { effort: context.autoEffort.workLevel } : {}),
    };

    context.session = {
      ...context.session,
      resumeCursor,
      updatedAt: yield* nowIso,
    };
  });

  const ensureAssistantTextBlock = Effect.fn("ensureAssistantTextBlock")(function* (
    context: ClaudeSessionContext,
    blockIndex: number,
    options?: {
      readonly fallbackText?: string;
      readonly streamClosed?: boolean;
    },
  ) {
    const turnState = context.turnState;
    if (!turnState) {
      return undefined;
    }

    const existing = turnState.assistantTextBlocks.get(blockIndex);
    if (existing && !existing.completionEmitted) {
      if (existing.fallbackText.length === 0 && options?.fallbackText) {
        existing.fallbackText = options.fallbackText;
      }
      if (options?.streamClosed) {
        existing.streamClosed = true;
      }
      return { blockIndex, block: existing };
    }

    const block: AssistantTextBlockState = {
      itemId: yield* randomUUIDv4,
      blockIndex,
      emittedTextDelta: false,
      fallbackText: options?.fallbackText ?? "",
      streamClosed: options?.streamClosed ?? false,
      completionEmitted: false,
    };
    turnState.assistantTextBlocks.set(blockIndex, block);
    turnState.assistantTextBlockOrder.push(block);
    return { blockIndex, block };
  });

  const createSyntheticAssistantTextBlock = Effect.fn("createSyntheticAssistantTextBlock")(
    function* (context: ClaudeSessionContext, fallbackText: string) {
      const turnState = context.turnState;
      if (!turnState) {
        return undefined;
      }

      const blockIndex = turnState.nextSyntheticAssistantBlockIndex;
      turnState.nextSyntheticAssistantBlockIndex -= 1;
      return yield* ensureAssistantTextBlock(context, blockIndex, {
        fallbackText,
        streamClosed: true,
      });
    },
  );

  const completeAssistantTextBlock = Effect.fn("completeAssistantTextBlock")(function* (
    context: ClaudeSessionContext,
    block: AssistantTextBlockState,
    options?: {
      readonly force?: boolean;
      readonly rawMethod?: string;
      readonly rawPayload?: unknown;
    },
  ) {
    const turnState = context.turnState;
    if (!turnState || block.completionEmitted) {
      return;
    }

    if (!options?.force && !block.streamClosed) {
      return;
    }

    if (!block.emittedTextDelta && block.fallbackText.length > 0) {
      const deltaStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "content.delta",
        eventId: deltaStamp.eventId,
        provider: PROVIDER,
        createdAt: deltaStamp.createdAt,
        threadId: context.session.threadId,
        turnId: turnState.turnId,
        itemId: asRuntimeItemId(block.itemId),
        payload: {
          streamKind: "assistant_text",
          delta: block.fallbackText,
        },
        providerRefs: nativeProviderRefs(context),
        ...(options?.rawMethod || options?.rawPayload
          ? {
              raw: {
                source: "claude.sdk.message" as const,
                ...(options.rawMethod ? { method: options.rawMethod } : {}),
                payload: options?.rawPayload,
              },
            }
          : {}),
      });
    }

    block.completionEmitted = true;
    if (turnState.assistantTextBlocks.get(block.blockIndex) === block) {
      turnState.assistantTextBlocks.delete(block.blockIndex);
    }

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "item.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      itemId: asRuntimeItemId(block.itemId),
      threadId: context.session.threadId,
      turnId: turnState.turnId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
        title: "Assistant message",
        ...(block.fallbackText.length > 0 ? { detail: block.fallbackText } : {}),
      },
      providerRefs: nativeProviderRefs(context),
      ...(options?.rawMethod || options?.rawPayload
        ? {
            raw: {
              source: "claude.sdk.message" as const,
              ...(options.rawMethod ? { method: options.rawMethod } : {}),
              payload: options?.rawPayload,
            },
          }
        : {}),
    });
  });

  const backfillAssistantTextBlocksFromSnapshot = Effect.fn(
    "backfillAssistantTextBlocksFromSnapshot",
  )(function* (context: ClaudeSessionContext, message: SDKMessage) {
    const turnState = context.turnState;
    if (!turnState) {
      return;
    }

    const snapshotTextBlocks = extractAssistantTextBlocks(message);
    if (snapshotTextBlocks.length === 0) {
      return;
    }

    const orderedBlocks = turnState.assistantTextBlockOrder.map((block) => ({
      blockIndex: block.blockIndex,
      block,
    }));

    for (const [position, text] of snapshotTextBlocks.entries()) {
      const existingEntry = orderedBlocks[position];
      const entry =
        existingEntry ??
        (yield* createSyntheticAssistantTextBlock(context, text).pipe(
          Effect.map((created) => {
            if (!created) {
              return undefined;
            }
            orderedBlocks.push(created);
            return created;
          }),
        ));
      if (!entry) {
        continue;
      }

      if (entry.block.fallbackText.length === 0) {
        entry.block.fallbackText = text;
      }

      if (entry.block.streamClosed && !entry.block.completionEmitted) {
        yield* completeAssistantTextBlock(context, entry.block, {
          rawMethod: "claude/assistant",
          rawPayload: message,
        });
      }
    }
  });

  const ensureThreadId = Effect.fn("ensureThreadId")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (typeof message.session_id !== "string" || message.session_id.length === 0) {
      return;
    }
    if (!hasDurableClaudeSessionId(message)) {
      return;
    }
    const nextThreadId = message.session_id;
    context.resumeSessionId = message.session_id;
    yield* updateResumeCursor(context);

    if (context.lastThreadStartedId !== nextThreadId) {
      context.lastThreadStartedId = nextThreadId;
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "thread.started",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        payload: {
          providerThreadId: nextThreadId,
        },
        providerRefs: {},
        raw: {
          source: "claude.sdk.message",
          method: "claude/thread/started",
          payload: {
            session_id: message.session_id,
          },
        },
      });
    }
  });

  const emitRuntimeError = Effect.fn("emitRuntimeError")(function* (
    context: ClaudeSessionContext,
    message: string,
    cause?: unknown,
    failureKind?: "retryable-upstream",
  ) {
    if (cause !== undefined) {
      void cause;
    }
    const turnState = context.turnState;
    const stamp = yield* makeEventStamp();
    if (!context.stopped && failureKind !== "retryable-upstream") {
      context.session = {
        ...context.session,
        status: "error",
        lastError: message,
        updatedAt: stamp.createdAt,
      };
    }
    yield* offerRuntimeEvent({
      type: "runtime.error",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(turnState ? { turnId: asCanonicalTurnId(turnState.turnId) } : {}),
      payload: {
        message,
        class: "provider_error",
        ...(cause !== undefined ? { detail: cause } : {}),
        ...(failureKind !== undefined ? { failureKind } : {}),
      },
      providerRefs: nativeProviderRefs(context),
    });
  });

  const emitRuntimeWarning = Effect.fn("emitRuntimeWarning")(function* (
    context: ClaudeSessionContext,
    message: string,
    detail?: unknown,
  ) {
    const turnState = context.turnState;
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "runtime.warning",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(turnState ? { turnId: asCanonicalTurnId(turnState.turnId) } : {}),
      payload: {
        message,
        ...(detail !== undefined ? { detail } : {}),
      },
      providerRefs: nativeProviderRefs(context),
    });
  });

  const emitThreadTokenUsage = Effect.fn("emitThreadTokenUsage")(function* (
    context: ClaudeSessionContext,
    usage: ThreadTokenUsageSnapshot | undefined,
    options?: {
      readonly rawMethod?: string;
      readonly rawPayload?: unknown;
    },
  ) {
    if (!usage) {
      return;
    }

    context.lastKnownTokenUsage = usage;
    context.lastKnownTotalProcessedTokens =
      usage.totalProcessedTokens ?? context.lastKnownTotalProcessedTokens;

    const turnState = context.turnState;
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "thread.token-usage.updated",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(turnState ? { turnId: turnState.turnId } : {}),
      payload: {
        // The cache's expiry rides with every reading, so whoever reads the
        // newest one can tell when re-reading this history stops being cheap.
        usage:
          context.promptCacheTtlMs !== undefined && context.lastRequestAtMs !== undefined
            ? {
                ...usage,
                promptCacheExpiresAt: DateTime.formatIso(
                  DateTime.makeUnsafe(context.lastRequestAtMs + context.promptCacheTtlMs),
                ),
              }
            : usage,
      },
      providerRefs: nativeProviderRefs(context),
      ...(options?.rawMethod || options?.rawPayload
        ? {
            raw: {
              source: "claude.sdk.message" as const,
              ...(options.rawMethod ? { method: options.rawMethod } : {}),
              payload: options.rawPayload,
            },
          }
        : {}),
    });
  });

  const queryCurrentContextUsage = Effect.fn("queryCurrentContextUsage")(function* (
    context: ClaudeSessionContext,
    totalProcessedTokens?: number,
  ) {
    if (!context.query.getContextUsage) {
      return undefined;
    }

    const usage = yield* Effect.promise(async () => {
      try {
        return await context.query.getContextUsage?.();
      } catch {
        return undefined;
      }
    });
    if (!usage) {
      return undefined;
    }

    context.lastKnownContextWindow = usage.rawMaxTokens;
    context.autoCompactionBaseWindow ??= usage.maxTokens;
    return normalizeClaudeContextUsageApiSnapshot(
      usage,
      totalProcessedTokens,
      context.autoCompactionBaseWindow,
    );
  });

  const emitProposedPlanCompleted = Effect.fn("emitProposedPlanCompleted")(function* (
    context: ClaudeSessionContext,
    input: {
      readonly planMarkdown: string;
      readonly toolUseId?: string | undefined;
      readonly rawSource: "claude.sdk.message" | "claude.sdk.permission";
      readonly rawMethod: string;
      readonly rawPayload: unknown;
    },
  ) {
    const turnState = context.turnState;
    const planMarkdown = input.planMarkdown.trim();
    if (!turnState || planMarkdown.length === 0) {
      return;
    }

    const captureKey = exitPlanCaptureKey({
      toolUseId: input.toolUseId,
      planMarkdown,
    });
    if (turnState.capturedProposedPlanKeys.has(captureKey)) {
      return;
    }
    turnState.capturedProposedPlanKeys.add(captureKey);

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.proposed.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      turnId: turnState.turnId,
      payload: {
        planMarkdown,
      },
      providerRefs: nativeProviderRefs(context, {
        providerItemId: input.toolUseId,
      }),
      raw: {
        source: input.rawSource,
        method: input.rawMethod,
        payload: input.rawPayload,
      },
    });
  });

  const emitClaudeTaskPlanUpdated = Effect.fn("emitClaudeTaskPlanUpdated")(function* (
    context: ClaudeSessionContext,
    input: {
      readonly toolUseId: string;
      readonly rawMethod: string;
      readonly rawPayload: unknown;
    },
  ) {
    const plan = planStepsFromClaudeTasks(context.claudeTasks);
    if (plan.length === 0) {
      return;
    }

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.plan.updated",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      payload: {
        explanation: "Claude Tasks",
        plan,
      },
      providerRefs: nativeProviderRefs(context, {
        providerItemId: input.toolUseId,
      }),
      raw: {
        source: "claude.sdk.message",
        method: input.rawMethod,
        payload: input.rawPayload,
      },
    });
  });

  const completeTurn = Effect.fn("completeTurn")(function* (
    context: ClaudeSessionContext,
    status: ProviderRuntimeTurnStatus,
    errorMessage?: string,
    result?: SDKResultMessage,
    failureKind?: "retryable-upstream",
  ) {
    const resultContextWindow = maxClaudeContextWindowFromModelUsage(result?.modelUsage);
    if (resultContextWindow !== undefined) {
      context.lastKnownContextWindow = resultContextWindow;
    }

    const maxTokens =
      context.autoCompactionBaseWindow ?? resultContextWindow ?? context.lastKnownContextWindow;
    const accumulatedTotalProcessedTokens = claudeTotalProcessedTokens(result?.usage);
    if (accumulatedTotalProcessedTokens !== undefined) {
      context.lastKnownTotalProcessedTokens = accumulatedTotalProcessedTokens;
    }
    const turnUsage = claudeTurnUsage({
      ledger: context.usageLedger,
      result,
      model: context.currentApiModelId,
    });
    context.usageLedger = turnUsage.ledger;

    const contextUsageSnapshot = yield* queryCurrentContextUsage(
      context,
      accumulatedTotalProcessedTokens ?? context.lastKnownTotalProcessedTokens,
    );
    const resultUsageRecord =
      result?.usage && typeof result.usage === "object" && !Array.isArray(result.usage)
        ? (result.usage as Record<string, unknown>)
        : undefined;
    const hasResultUsageIteration =
      resultUsageRecord !== undefined && lastClaudeUsageIteration(resultUsageRecord) !== undefined;
    const resultHasActiveUsage =
      resultUsageRecord !== undefined &&
      (hasResultUsageIteration ||
        claudeUsageInputTokens(resultUsageRecord) + claudeUsageOutputTokens(resultUsageRecord) > 0);
    const resultTotalOnly =
      resultUsageRecord !== undefined &&
      !resultHasActiveUsage &&
      claudeTotalProcessedTokens(resultUsageRecord) !== undefined;
    const resultIterationSnapshot = resultUsageRecord
      ? normalizeClaudeActiveTokenUsage(
          resultUsageRecord,
          maxTokens,
          accumulatedTotalProcessedTokens ?? context.lastKnownTotalProcessedTokens,
        )
      : undefined;
    const lastGoodUsage = context.lastKnownTokenUsage;
    const usageSnapshot: ThreadTokenUsageSnapshot | undefined =
      contextUsageSnapshot ??
      (resultTotalOnly && lastGoodUsage
        ? {
            ...lastGoodUsage,
            ...(typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
              ? { maxTokens }
              : {}),
            ...(typeof accumulatedTotalProcessedTokens === "number" &&
            Number.isFinite(accumulatedTotalProcessedTokens) &&
            accumulatedTotalProcessedTokens > lastGoodUsage.usedTokens
              ? {
                  totalProcessedTokens: accumulatedTotalProcessedTokens,
                }
              : {}),
          }
        : resultIterationSnapshot) ??
      (lastGoodUsage
        ? {
            ...lastGoodUsage,
            ...(typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
              ? { maxTokens }
              : {}),
            ...(typeof accumulatedTotalProcessedTokens === "number" &&
            Number.isFinite(accumulatedTotalProcessedTokens) &&
            accumulatedTotalProcessedTokens > lastGoodUsage.usedTokens
              ? {
                  totalProcessedTokens: accumulatedTotalProcessedTokens,
                }
              : {}),
          }
        : undefined);

    const turnState = context.turnState;
    if (!turnState) {
      yield* emitThreadTokenUsage(context, usageSnapshot, {
        rawMethod: "claude/result",
        rawPayload: result ?? { status },
      });

      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "turn.completed",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        payload: {
          state: status,
          ...(result?.stop_reason !== undefined ? { stopReason: result.stop_reason } : {}),
          ...(result?.usage ? { usage: result.usage } : {}),
          ...(result?.modelUsage ? { modelUsage: result.modelUsage } : {}),
          ...(typeof result?.total_cost_usd === "number"
            ? { totalCostUsd: result.total_cost_usd }
            : {}),
          ...(turnUsage.usage ? { turnUsage: turnUsage.usage } : {}),
          ...(errorMessage ? { errorMessage } : {}),
          ...(failureKind !== undefined ? { failureKind } : {}),
        },
        providerRefs: {},
      });
      return;
    }

    for (const [index, tool] of context.inFlightTools.entries()) {
      const toolStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.completed",
        eventId: toolStamp.eventId,
        provider: PROVIDER,
        createdAt: toolStamp.createdAt,
        threadId: context.session.threadId,
        turnId: turnState.turnId,
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: status === "completed" ? "completed" : "failed",
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: {
            toolName: tool.toolName,
            input: tool.input,
          },
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/result",
          payload: result ?? { status },
        },
      });
      context.inFlightTools.delete(index);
    }
    // Clear any remaining stale entries (e.g. from interrupted content blocks)
    context.inFlightTools.clear();

    for (const block of turnState.assistantTextBlockOrder) {
      yield* completeAssistantTextBlock(context, block, {
        force: true,
        rawMethod: "claude/result",
        rawPayload: result ?? { status },
      });
    }

    context.turns.push({
      id: turnState.turnId,
      items: [...turnState.items],
    });

    yield* emitThreadTokenUsage(context, usageSnapshot, {
      rawMethod: "claude/result",
      rawPayload: result ?? { status },
    });

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      turnId: turnState.turnId,
      payload: {
        state: status,
        ...(result?.stop_reason !== undefined ? { stopReason: result.stop_reason } : {}),
        ...(result?.usage ? { usage: result.usage } : {}),
        ...(result?.modelUsage ? { modelUsage: result.modelUsage } : {}),
        ...(typeof result?.total_cost_usd === "number"
          ? { totalCostUsd: result.total_cost_usd }
          : {}),
        ...(turnUsage.usage ? { turnUsage: turnUsage.usage } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        ...(failureKind !== undefined ? { failureKind } : {}),
      },
      providerRefs: nativeProviderRefs(context),
    });

    const updatedAt = yield* nowIso;
    context.turnState = undefined;
    const { lastError: previousLastError, ...sessionWithoutLastError } = context.session;
    const isTerminalTurnFailure = status === "failed" && failureKind !== "retryable-upstream";
    const nextLastError = isTerminalTurnFailure ? (errorMessage ?? previousLastError) : undefined;
    context.session = {
      ...sessionWithoutLastError,
      status: isTerminalTurnFailure ? "error" : "ready",
      activeTurnId: undefined,
      updatedAt,
      ...(nextLastError ? { lastError: nextLastError } : {}),
    };
    yield* updateResumeCursor(context);
  });

  const handleStreamEvent = Effect.fn("handleStreamEvent")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "stream_event") {
      return;
    }

    const { event } = message;

    if (event.type === "message_start" && message.parent_tool_use_id == null) {
      // A request refreshes the cache it reads when it starts, whether or not
      // it writes a new entry, so this is where the lifetime counts from.
      context.lastRequestAtMs = yield* Clock.currentTimeMillis;
      context.promptCacheTtlMs =
        claudePromptCacheTtlMs(event.message.usage) ?? context.promptCacheTtlMs;
    }

    if (event.type === "message_delta") {
      if (message.parent_tool_use_id !== null && message.parent_tool_use_id !== undefined) {
        return;
      }

      const snapshot = normalizeClaudeActiveTokenUsage(
        event.usage,
        context.autoCompactionBaseWindow ?? context.lastKnownContextWindow,
        context.lastKnownTotalProcessedTokens,
      );
      yield* emitThreadTokenUsage(context, snapshot, {
        rawMethod: "claude/stream_event/message_delta",
        rawPayload: message,
      });
      return;
    }

    if (event.type === "content_block_delta") {
      if (
        (event.delta.type === "text_delta" || event.delta.type === "thinking_delta") &&
        context.turnState
      ) {
        const deltaText =
          event.delta.type === "text_delta"
            ? event.delta.text
            : typeof event.delta.thinking === "string"
              ? event.delta.thinking
              : "";
        if (deltaText.length === 0) {
          return;
        }
        const streamKind = streamKindFromDeltaType(event.delta.type);
        const assistantBlockEntry =
          event.delta.type === "text_delta"
            ? yield* ensureAssistantTextBlock(context, event.index)
            : context.turnState.assistantTextBlocks.get(event.index)
              ? {
                  blockIndex: event.index,
                  block: context.turnState.assistantTextBlocks.get(
                    event.index,
                  ) as AssistantTextBlockState,
                }
              : undefined;
        if (assistantBlockEntry?.block && event.delta.type === "text_delta") {
          assistantBlockEntry.block.emittedTextDelta = true;
        }
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "content.delta",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          turnId: context.turnState.turnId,
          ...(assistantBlockEntry?.block
            ? {
                itemId: asRuntimeItemId(assistantBlockEntry.block.itemId),
              }
            : {}),
          payload: {
            streamKind,
            delta: deltaText,
          },
          providerRefs: nativeProviderRefs(context),
          raw: {
            source: "claude.sdk.message",
            method: "claude/stream_event/content_block_delta",
            payload: message,
          },
        });
        return;
      }

      if (event.delta.type === "input_json_delta") {
        const tool = context.inFlightTools.get(event.index);
        if (!tool || typeof event.delta.partial_json !== "string") {
          return;
        }

        const partialInputJson = tool.partialInputJson + event.delta.partial_json;
        const parsedInput = tryParseJsonRecord(partialInputJson);
        const detail = parsedInput ? summarizeToolRequest(tool.toolName, parsedInput) : tool.detail;
        let nextTool: ToolInFlight = {
          ...tool,
          partialInputJson,
          ...(parsedInput ? { input: parsedInput } : {}),
          ...(detail ? { detail } : {}),
        };

        const nextFingerprint =
          parsedInput && Object.keys(parsedInput).length > 0
            ? toolInputFingerprint(parsedInput)
            : undefined;
        context.inFlightTools.set(event.index, nextTool);

        if (
          !parsedInput ||
          !nextFingerprint ||
          tool.lastEmittedInputFingerprint === nextFingerprint
        ) {
          return;
        }

        nextTool = {
          ...nextTool,
          lastEmittedInputFingerprint: nextFingerprint,
        };
        context.inFlightTools.set(event.index, nextTool);

        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "item.updated",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          itemId: asRuntimeItemId(nextTool.itemId),
          payload: {
            itemType: nextTool.itemType,
            status: "inProgress",
            title: nextTool.title,
            ...(nextTool.detail ? { detail: nextTool.detail } : {}),
            data: {
              toolName: nextTool.toolName,
              input: nextTool.input,
            },
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: nextTool.itemId,
          }),
          raw: {
            source: "claude.sdk.message",
            method: "claude/stream_event/content_block_delta/input_json_delta",
            payload: message,
          },
        });

        // Emit plan update when TodoWrite input is parsed
        if (parsedInput && isTodoWriteTool(nextTool.toolName)) {
          const planSteps = planStepsFromTodoInput(parsedInput);
          if (planSteps && planSteps.length > 0) {
            const planStamp = yield* makeEventStamp();
            yield* offerRuntimeEvent({
              type: "turn.plan.updated",
              eventId: planStamp.eventId,
              provider: PROVIDER,
              createdAt: planStamp.createdAt,
              threadId: context.session.threadId,
              ...(context.turnState
                ? {
                    turnId: asCanonicalTurnId(context.turnState.turnId),
                  }
                : {}),
              payload: {
                plan: planSteps,
              },
              providerRefs: nativeProviderRefs(context),
            });
          }
        }
      }
      return;
    }

    if (event.type === "content_block_start") {
      const { index, content_block: block } = event;
      if (block.type === "text") {
        yield* ensureAssistantTextBlock(context, index, {
          fallbackText: extractContentBlockText(block),
        });
        return;
      }
      if (
        block.type !== "tool_use" &&
        block.type !== "server_tool_use" &&
        block.type !== "mcp_tool_use"
      ) {
        return;
      }

      const toolName = block.name;
      const itemType = classifyToolItemType(toolName);
      const toolInput =
        typeof block.input === "object" && block.input !== null
          ? (block.input as Record<string, unknown>)
          : {};
      const itemId = block.id;
      rememberMonitorTool(context, itemId, toolName);
      const detail = summarizeToolRequest(toolName, toolInput);
      const inputFingerprint =
        Object.keys(toolInput).length > 0 ? toolInputFingerprint(toolInput) : undefined;

      const tool: ToolInFlight = {
        itemId,
        itemType,
        toolName,
        title: titleForTool(itemType),
        detail,
        input: toolInput,
        partialInputJson: "",
        ...(inputFingerprint ? { lastEmittedInputFingerprint: inputFingerprint } : {}),
      };
      context.inFlightTools.set(index, tool);

      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.started",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: "inProgress",
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: {
            toolName: tool.toolName,
            input: toolInput,
          },
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/stream_event/content_block_start",
          payload: message,
        },
      });
      return;
    }

    if (event.type === "content_block_stop") {
      const { index } = event;
      const assistantBlock = context.turnState?.assistantTextBlocks.get(index);
      if (assistantBlock) {
        assistantBlock.streamClosed = true;
        yield* completeAssistantTextBlock(context, assistantBlock, {
          rawMethod: "claude/stream_event/content_block_stop",
          rawPayload: message,
        });
        return;
      }
      const tool = context.inFlightTools.get(index);
      if (!tool) {
        return;
      }
    }
  });

  const handleUserMessage = Effect.fn("handleUserMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "user") {
      return;
    }

    if (context.turnState) {
      context.turnState.items.push(message.message);
    }

    for (const toolResult of toolResultBlocksFromUserMessage(message)) {
      const toolEntry = Array.from(context.inFlightTools.entries()).find(
        ([, tool]) => tool.itemId === toolResult.toolUseId,
      );
      if (!toolEntry) {
        continue;
      }

      const [index, tool] = toolEntry;
      const itemStatus = toolResult.isError ? "failed" : "completed";
      const toolUseResult = readClaudeToolUseResult(message);
      const toolData = {
        toolName: tool.toolName,
        input: tool.input,
        result: toolResult.block,
      };

      const updatedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.updated",
        eventId: updatedStamp.eventId,
        provider: PROVIDER,
        createdAt: updatedStamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: toolResult.isError ? "failed" : "inProgress",
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: toolData,
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/user",
          payload: message,
        },
      });

      const streamKind = toolResultStreamKind(tool.itemType);
      if (streamKind && toolResult.text.length > 0 && context.turnState) {
        const deltaStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "content.delta",
          eventId: deltaStamp.eventId,
          provider: PROVIDER,
          createdAt: deltaStamp.createdAt,
          threadId: context.session.threadId,
          turnId: context.turnState.turnId,
          itemId: asRuntimeItemId(tool.itemId),
          payload: {
            streamKind,
            delta: toolResult.text,
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: tool.itemId,
          }),
          raw: {
            source: "claude.sdk.message",
            method: "claude/user",
            payload: message,
          },
        });
      }

      const completedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.completed",
        eventId: completedStamp.eventId,
        provider: PROVIDER,
        createdAt: completedStamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: itemStatus,
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: toolData,
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/user",
          payload: message,
        },
      });

      if (
        !toolResult.isError &&
        applyClaudeTaskToolResult(context.claudeTasks, tool, toolUseResult)
      ) {
        yield* emitClaudeTaskPlanUpdated(context, {
          toolUseId: tool.itemId,
          rawMethod: "claude/user",
          rawPayload: message,
        });
      }

      if (!toolResult.isError && tool.toolName === "TaskStop") {
        const stoppedTaskId = readTaskStopTargetId(tool.input, toolUseResult);
        if (stoppedTaskId !== undefined && context.activeBackgroundTaskIds.has(stoppedTaskId)) {
          const title = context.activeBackgroundTaskDescriptions.get(stoppedTaskId);
          clearTrackedBackgroundTask(context, stoppedTaskId);
          const stoppedStamp = yield* makeEventStamp();
          yield* offerRuntimeEvent({
            eventId: stoppedStamp.eventId,
            provider: PROVIDER,
            createdAt: stoppedStamp.createdAt,
            threadId: context.session.threadId,
            ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
            providerRefs: nativeProviderRefs(context),
            raw: {
              source: "claude.sdk.message",
              method: "claude/user",
              payload: message,
            },
            type: "task.completed",
            payload: {
              taskId: RuntimeTaskId.make(stoppedTaskId),
              status: "stopped",
              ...(title ? { title } : {}),
            },
          });
        }
      }

      context.inFlightTools.delete(index);
    }

    for (const notification of parseClaudeTaskNotificationsFromUserMessage(message)) {
      if (!context.activeBackgroundTaskIds.has(notification.taskId)) {
        continue;
      }
      const status = notification.status?.toLowerCase();
      const terminalStatus =
        status === "completed" || status === "failed"
          ? status
          : status === "killed" || status === "stopped"
            ? "stopped"
            : notification.event !== undefined && isClaudeMonitorExpiryEvent(notification.event)
              ? "stopped"
              : undefined;
      if (terminalStatus !== undefined) {
        const title = context.activeBackgroundTaskDescriptions.get(notification.taskId);
        const summary = notification.event ?? notification.result ?? notification.summary;
        clearTrackedBackgroundTask(context, notification.taskId);
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          providerRefs: nativeProviderRefs(context),
          raw: {
            source: "claude.sdk.message",
            method: "claude/user",
            payload: message,
          },
          type: "task.completed",
          payload: {
            taskId: RuntimeTaskId.make(notification.taskId),
            status: terminalStatus,
            ...(title ? { title } : {}),
            ...(summary ? { summary } : {}),
          },
        });
        continue;
      }
      if (context.activeMonitorTaskIds.has(notification.taskId) && notification.event) {
        const description =
          context.activeBackgroundTaskDescriptions.get(notification.taskId) ??
          notification.summary ??
          "Monitor";
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          providerRefs: nativeProviderRefs(context),
          raw: {
            source: "claude.sdk.message",
            method: "claude/user",
            payload: message,
          },
          type: "task.progress",
          payload: {
            taskId: RuntimeTaskId.make(notification.taskId),
            description,
            summary: notification.event,
          },
        });
      }
    }
  });

  /**
   * Reports a subagent's tool call as task progress when the SDK will not.
   * One live row per task downstream, so this costs a row update per step.
   */
  const reportSubagentStep = Effect.fn("reportSubagentStep")(function* (
    context: ClaudeSessionContext,
    message: Extract<SDKMessage, { type: "assistant" }>,
  ) {
    const taskId = subagentTaskIdForMessage(context.subagentTasks, message);
    const task = taskId === undefined ? undefined : context.subagentTasks.get(taskId);
    if (taskId === undefined || task === undefined || task.reportsProgress) return;

    const content: ReadonlyArray<unknown> = Array.isArray(message.message?.content)
      ? message.message.content
      : [];
    let step: { readonly toolName: string; readonly description: string } | undefined;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const toolUse = block as { type?: unknown; name?: unknown; input?: unknown };
      if (toolUse.type !== "tool_use" || typeof toolUse.name !== "string") continue;
      task.toolUses += 1;
      step = {
        toolName: toolUse.name,
        description: describeClaudeSubagentStep(
          toolUse.name,
          toolUse.input && typeof toolUse.input === "object"
            ? (toolUse.input as Record<string, unknown>)
            : {},
        ),
      };
    }
    if (!step) return;

    const stamp = yield* makeEventStamp();
    const nowMs = yield* Clock.currentTimeMillis;
    yield* offerRuntimeEvent({
      type: "task.progress",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      payload: {
        taskId: RuntimeTaskId.make(taskId),
        description: step.description,
        lastToolName: step.toolName,
        // No token total: only the SDK knows it, and readers treat a missing
        // one as unknown.
        usage: {
          tool_uses: task.toolUses,
          duration_ms: Math.max(0, nowMs - task.startedAtMs),
        },
      },
      providerRefs: nativeProviderRefs(context),
      // The step, not the message: a subagent's Write carries a whole file.
      raw: {
        source: "claude.sdk.message",
        method: "claude/assistant/subagent-step",
        payload: { parent_tool_use_id: message.parent_tool_use_id, tool_name: step.toolName },
      },
    });
  });

  /**
   * Records what a main-conversation request read from the prompt cache, and
   * judges the first request after an Auto effort change by it. A change that
   * discarded the cache after all stops later ones from lowering the level
   * through a warm cache.
   */
  const observeAutoEffortPrompt = Effect.fn("observeAutoEffortPrompt")(function* (
    context: ClaudeSessionContext,
    usage: unknown,
  ) {
    const autoEffort = context.autoEffort;
    if (!autoEffort || !usage || typeof usage !== "object") return;
    const promptTokens = claudeUsageInputTokens(usage as Record<string, unknown>);
    if (promptTokens === 0) return;
    const reading = {
      promptTokens,
      cacheReadTokens:
        finiteNonNegativeInteger((usage as Record<string, unknown>).cache_read_input_tokens) ?? 0,
      atMs: yield* Clock.currentTimeMillis,
    };
    const before = autoEffort.switchedAfter;
    autoEffort.switchedAfter = undefined;
    autoEffort.lastPrompt = reading;
    if (before === undefined) return;
    const kept = claudeEffortChangeKeptCache(before, reading);
    if (kept === undefined) return;
    const model = context.currentApiModelId ?? "";
    if (kept) {
      yield* Effect.logInfo("claude.auto-effort.change-kept-cache", {
        threadId: context.session.threadId,
        model,
        promptTokens: before.promptTokens,
        cacheReadTokens: reading.cacheReadTokens,
      });
      return;
    }
    effortChangeRestartsCache.add(model);
    yield* Effect.logWarning("claude.auto-effort.change-restarted-cache", {
      threadId: context.session.threadId,
      model,
      promptTokens: before.promptTokens,
      cacheReadTokens: reading.cacheReadTokens,
    });
  });

  const handleAssistantMessage = Effect.fn("handleAssistantMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "assistant") {
      return;
    }

    // Claude emits API failures as synthetic assistant snapshots, including
    // Request timed out. They are transport diagnostics, not model output.
    if (message.error !== undefined) {
      if (message.parent_tool_use_id == null) {
        context.lastApiError = {
          message:
            message.message.content
              .flatMap((block) => (block.type === "text" ? [block.text] : []))
              .join("\n") || `Claude API error: ${message.error}`,
          retryable: message.error === "server_error" || message.error === "overloaded",
        };
      }
      return;
    }
    if (message.parent_tool_use_id == null) {
      context.lastApiError = undefined;
      context.promptCacheTtlMs =
        claudePromptCacheTtlMs(message.message?.usage) ?? context.promptCacheTtlMs;
      yield* observeAutoEffortPrompt(context, message.message?.usage);
    } else yield* reportSubagentStep(context, message);

    // Auto-start a synthetic turn for assistant messages that arrive without
    // an active turn (e.g., background agent/subagent responses between user prompts).
    if (!context.turnState) {
      const turnId = TurnId.make(yield* randomUUIDv4);
      const startedAt = yield* nowIso;
      context.turnState = {
        turnId,
        startedAt,
        synthetic: true,
        items: [],
        assistantTextBlocks: new Map(),
        assistantTextBlockOrder: [],
        capturedProposedPlanKeys: new Set(),
        nextSyntheticAssistantBlockIndex: -1,
      };
      const { lastError: _clearedLastError, ...sessionWithoutLastError } = context.session;
      context.session = {
        ...sessionWithoutLastError,
        status: "running",
        activeTurnId: turnId,
        updatedAt: startedAt,
      };
      const turnStartedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "turn.started",
        eventId: turnStartedStamp.eventId,
        provider: PROVIDER,
        createdAt: turnStartedStamp.createdAt,
        threadId: context.session.threadId,
        turnId,
        payload: {},
        providerRefs: {
          ...nativeProviderRefs(context),
          providerTurnId: turnId,
        },
        raw: {
          source: "claude.sdk.message",
          method: "claude/synthetic-turn-start",
          payload: {},
        },
      });
    }

    const content = message.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") {
          continue;
        }
        const toolUse = block as {
          type?: unknown;
          id?: unknown;
          name?: unknown;
          input?: unknown;
        };
        if (
          toolUse.type === "tool_use" &&
          typeof toolUse.id === "string" &&
          typeof toolUse.name === "string"
        ) {
          rememberMonitorTool(context, toolUse.id, toolUse.name);
        }
        if (toolUse.type !== "tool_use" || toolUse.name !== "ExitPlanMode") {
          continue;
        }
        const planMarkdown = extractExitPlanModePlan(toolUse.input);
        if (!planMarkdown) {
          continue;
        }
        yield* emitProposedPlanCompleted(context, {
          planMarkdown,
          toolUseId: typeof toolUse.id === "string" ? toolUse.id : undefined,
          rawSource: "claude.sdk.message",
          rawMethod: "claude/assistant",
          rawPayload: message,
        });
      }
    }

    if (context.turnState) {
      context.turnState.items.push(message.message);
      yield* backfillAssistantTextBlocksFromSnapshot(context, message);
    }

    context.lastAssistantUuid = message.uuid;
    yield* updateResumeCursor(context);
  });

  const handleResultMessage = Effect.fn("handleResultMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "result") {
      return;
    }

    const status = turnStatusFromResult(message);
    const providerErrorMessage =
      (message.subtype === "success" && !message.is_error) || isClaudeUserAbortDiagnostic(message)
        ? undefined
        : ((status === "failed" ? context.lastApiError?.message : undefined) ??
          (message.subtype === "success" ? message.result : message.errors[0]));
    const overloadRetriesExhausted =
      status === "failed" &&
      context.lastOverloadRetry !== undefined &&
      context.lastOverloadRetry.attempt >= context.lastOverloadRetry.maxRetries;
    const errorMessage = overloadRetriesExhausted
      ? providerOverloadExhaustedMessage(providerErrorMessage)
      : providerErrorMessage;
    const failureKind =
      status === "failed" &&
      (overloadRetriesExhausted ||
        context.lastApiError?.retryable === true ||
        (message.subtype === "success" && isRetryableUpstreamStatus(message.api_error_status)))
        ? ("retryable-upstream" as const)
        : undefined;

    if (status === "failed") {
      yield* emitRuntimeError(
        context,
        errorMessage ?? "Claude turn failed.",
        undefined,
        failureKind,
      );
    }

    yield* completeTurn(context, status, errorMessage, message, failureKind);
  });

  /**
   * Reconciles Claude's full live-task roster (`background_tasks_changed`) so a
   * missed `task_updated` or `task_notification` cannot leave a task stuck open.
   */
  const reconcileBackgroundTasksRoster = Effect.fn("reconcileBackgroundTasksRoster")(function* (
    context: ClaudeSessionContext,
    message: Extract<SDKMessage, { type: "system" }>,
    raw: {
      readonly source: "claude.sdk.message";
      readonly method: string;
      readonly messageType: string;
      readonly payload: SDKMessage;
    },
  ) {
    const rawTasks = (message as { readonly tasks?: unknown }).tasks;
    if (!Array.isArray(rawTasks)) {
      return;
    }
    const liveIds = new Set<string>();
    for (const entry of rawTasks) {
      if (!entry || typeof entry !== "object") continue;
      const taskId = (entry as { readonly task_id?: unknown }).task_id;
      if (typeof taskId === "string" && taskId.length > 0) {
        liveIds.add(taskId);
        context.seenInBackgroundTaskRoster.add(taskId);
      }
    }
    if (context.activeBackgroundTaskIds.size === 0) {
      return;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    for (const taskId of Array.from(context.activeBackgroundTaskIds)) {
      if (liveIds.has(taskId)) continue;
      const seenInRoster = context.seenInBackgroundTaskRoster.has(taskId);
      const startedAtMs = context.activeBackgroundTaskStartedAtMs.get(taskId);
      const pastStartGrace =
        startedAtMs !== undefined && nowMs - startedAtMs >= BACKGROUND_TASK_ROSTER_GRACE_MS;
      if (!seenInRoster && !pastStartGrace) continue;
      const title = context.activeBackgroundTaskDescriptions.get(taskId);
      clearTrackedBackgroundTask(context, taskId);
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        providerRefs: nativeProviderRefs(context),
        raw,
        type: "task.completed",
        payload: {
          taskId: RuntimeTaskId.make(taskId),
          status: "stopped",
          ...(title ? { title } : {}),
        },
      });
    }
  });

  const handleSystemMessage = Effect.fn("handleSystemMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "system") {
      return;
    }

    const stamp = yield* makeEventStamp();
    const base = {
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      providerRefs: nativeProviderRefs(context),
      raw: {
        source: "claude.sdk.message" as const,
        method: sdkNativeMethod(message),
        messageType: `${message.type}:${message.subtype}`,
        payload: message,
      },
    };

    if ((message.subtype as string) === "background_tasks_changed") {
      yield* reconcileBackgroundTasksRoster(context, message, base.raw);
      return;
    }

    if (IGNORED_WIRE_ONLY_SYSTEM_SUBTYPES.has(message.subtype as string)) {
      return;
    }

    switch (message.subtype) {
      case "init":
        yield* offerRuntimeEvent({
          ...base,
          type: "session.configured",
          payload: {
            config: message as Record<string, unknown>,
          },
        });
        return;
      case "status":
        yield* offerRuntimeEvent({
          ...base,
          type: "session.state.changed",
          payload: {
            state: message.status === "compacting" ? "waiting" : "running",
            reason: `status:${message.status ?? "active"}`,
            detail: message,
          },
        });
        return;
      case "compact_boundary":
        // Everything before this point is now a summary as far as the model is
        // concerned. Arm the reminder so the next prompt tells it the full
        // transcript is still queryable.
        context.pendingContextRecovery = "compaction";
        yield* emitThreadTokenUsage(
          context,
          compactBoundaryTokenUsageSnapshot(
            message as unknown as Record<string, unknown>,
            context.autoCompactionBaseWindow ?? context.lastKnownContextWindow,
            context.lastKnownTotalProcessedTokens,
          ),
          {
            rawMethod: "claude/system/compact_boundary",
            rawPayload: message,
          },
        );
        yield* offerRuntimeEvent({
          ...base,
          type: "thread.state.changed",
          payload: {
            state: "compacted",
            // Says why, when the adapter asked for this compaction itself.
            detail:
              context.compactionStep !== undefined
                ? { ...message, idleCompaction: context.compactionStep.reason }
                : message,
          },
        });
        return;
      case "hook_started":
        yield* offerRuntimeEvent({
          ...base,
          type: "hook.started",
          payload: {
            hookId: message.hook_id,
            hookName: message.hook_name,
            hookEvent: message.hook_event,
          },
        });
        return;
      case "hook_progress":
        yield* offerRuntimeEvent({
          ...base,
          type: "hook.progress",
          payload: {
            hookId: message.hook_id,
            output: message.output,
            stdout: message.stdout,
            stderr: message.stderr,
          },
        });
        return;
      case "hook_response":
        yield* offerRuntimeEvent({
          ...base,
          type: "hook.completed",
          payload: {
            hookId: message.hook_id,
            outcome: message.outcome,
            output: message.output,
            stdout: message.stdout,
            stderr: message.stderr,
            ...(typeof message.exit_code === "number" ? { exitCode: message.exit_code } : {}),
          },
        });
        return;
      case "task_started": {
        const startedAtMs = yield* Clock.currentTimeMillis;
        const resolvedTaskType =
          (message.tool_use_id && context.monitorToolUseIds.has(message.tool_use_id)) ||
          message.task_type === "local_monitor" ||
          message.task_type === "monitor_ws"
            ? "local_monitor"
            : message.task_type;
        context.activeBackgroundTaskIds.add(message.task_id);
        context.activeBackgroundTaskStartedAtMs.set(message.task_id, startedAtMs);
        if (message.description?.trim()) {
          context.activeBackgroundTaskDescriptions.set(message.task_id, message.description.trim());
        }
        if (resolvedTaskType === "local_monitor") {
          context.activeMonitorTaskIds.add(message.task_id);
        }
        if (resolvedTaskType === "local_agent") {
          context.subagentTasks.set(message.task_id, {
            toolUseId: message.tool_use_id,
            startedAtMs,
            reportsProgress: false,
            toolUses: 0,
          });
        }
        yield* offerRuntimeEvent({
          ...base,
          type: "task.started",
          payload: {
            taskId: RuntimeTaskId.make(message.task_id),
            description: message.description,
            ...(resolvedTaskType ? { taskType: resolvedTaskType } : {}),
          },
        });
        return;
      }
      // A task's usage is the subagent's own work, not this thread's context,
      // so it rides on the task row and never moves the context meter.
      case "task_progress": {
        const subagentTask = context.subagentTasks.get(message.task_id);
        if (subagentTask) subagentTask.reportsProgress = true;
        yield* offerRuntimeEvent({
          ...base,
          type: "task.progress",
          payload: {
            taskId: RuntimeTaskId.make(message.task_id),
            description: message.description,
            ...(message.summary ? { summary: message.summary } : {}),
            ...(message.usage ? { usage: message.usage } : {}),
            ...(message.last_tool_name ? { lastToolName: message.last_tool_name } : {}),
          },
        });
        return;
      }
      case "task_updated": {
        const patch = message.patch as Record<string, unknown>;
        const status = typeof patch.status === "string" ? patch.status : undefined;
        const patchError = typeof patch.error === "string" ? patch.error.trim() : "";
        const patchDescription =
          typeof patch.description === "string" ? patch.description.trim() : "";
        const terminalStatus =
          status === "completed" || status === "failed"
            ? status
            : status === "killed" || status === "stopped"
              ? "stopped"
              : typeof patch.end_time === "number" &&
                  status !== "pending" &&
                  status !== "running" &&
                  status !== "paused"
                ? patchError.length > 0
                  ? "failed"
                  : "completed"
                : undefined;
        if (terminalStatus === undefined) return;
        clearTrackedBackgroundTask(context, message.task_id);
        yield* offerRuntimeEvent({
          ...base,
          type: "task.completed",
          payload: {
            taskId: RuntimeTaskId.make(message.task_id),
            status: terminalStatus,
            ...(patchDescription.length > 0 ? { title: patchDescription } : {}),
            ...(patchError.length > 0 ? { summary: patchError } : {}),
          },
        });
        return;
      }
      case "task_notification":
        clearTrackedBackgroundTask(context, message.task_id);
        yield* offerRuntimeEvent({
          ...base,
          type: "task.completed",
          payload: {
            taskId: RuntimeTaskId.make(message.task_id),
            status: message.status,
            ...(message.summary ? { summary: message.summary, outputFormat: "markdown" } : {}),
            ...(message.usage ? { usage: message.usage } : {}),
          },
        });
        return;
      case "files_persisted":
        yield* offerRuntimeEvent({
          ...base,
          type: "files.persisted",
          payload: {
            files: Array.isArray(message.files)
              ? message.files.map((file: { filename: string; file_id: string }) => ({
                  filename: file.filename,
                  fileId: file.file_id,
                }))
              : [],
            ...(Array.isArray(message.failed)
              ? {
                  failed: message.failed.map((entry: { filename: string; error: string }) => ({
                    filename: entry.filename,
                    error: entry.error,
                  })),
                }
              : {}),
          },
        });
        return;
      case "thinking_tokens":
        return;
      case "api_retry":
        // Transport-level retry heartbeat. Surfacing each attempt as a
        // warning row spammed the work log (10 rows during a 502 storm);
        // the terminal result/error path reports the actual failure. Keep
        // the session visibly alive instead.
        if (isRetryableUpstreamStatus(message.error_status)) {
          context.lastOverloadRetry = {
            attempt: message.attempt,
            maxRetries: message.max_retries,
          };
        }
        yield* offerRuntimeEvent({
          ...base,
          type: "session.state.changed",
          payload: {
            state: "running",
            reason: isRetryableUpstreamStatus(message.error_status)
              ? providerOverloadRetryReason({
                  attempt: message.attempt,
                  maxAttempts: message.max_retries,
                  delayMs: message.retry_delay_ms,
                })
              : `api_retry:${message.attempt}/${message.max_retries}`,
            detail: message,
          },
        });
        return;
      case "session_state_changed":
        // Authoritative turn-over signal from the CLI. A trailing `idle` after
        // a failed turn (or background task failure after a usage limit) must
        // not overwrite the paused error state back to `ready` and erase
        // `lastError`.
        if (
          message.state === "idle" &&
          context.turnState === undefined &&
          context.session.status === "error"
        ) {
          return;
        }
        context.session = {
          ...context.session,
          status: message.state === "idle" ? "ready" : "running",
          updatedAt: yield* nowIso,
        };
        yield* offerRuntimeEvent({
          ...base,
          type: "session.state.changed",
          payload: {
            state:
              message.state === "running"
                ? "running"
                : message.state === "requires_action"
                  ? "waiting"
                  : "ready",
            reason: `session_state:${message.state}`,
          },
        });
        return;
      case "notification":
        // User-facing CLI notification (e.g. context-limit warnings). Only
        // high-priority ones warrant a work-log row.
        if (message.priority === "high" || message.priority === "immediate") {
          // The CLI's text points at a terminal shortcut. A Stop hook here is
          // the project check (or one of the person's own hooks) refusing the
          // finish, and Claude carries on with its output.
          yield* emitRuntimeWarning(
            context,
            message.key === "stop-hook-error" ? PROJECT_CHECK_FAILED_WORKLOG_SUMMARY : message.text,
            message,
          );
        }
        return;
      // Inner protocol/UX details with no T3 surface today — consumed
      // deliberately so they don't masquerade as unknown-subtype warnings.
      case "model_refusal_fallback":
      case "local_command_output":
      case "plugin_install":
      case "commands_changed":
      case "memory_recall":
      case "elicitation_complete":
        return;
      case "permission_denied":
        yield* offerRuntimeEvent({
          ...base,
          type: "tool.denied",
          payload: {
            toolName: message.tool_name,
            ...(message.tool_use_id ? { toolUseId: message.tool_use_id } : {}),
            ...(message.decision_reason ? { reason: message.decision_reason } : {}),
            ...(message.agent_id ? { agentId: message.agent_id } : {}),
          },
        });
        return;
      case "mirror_error":
        yield* emitRuntimeError(
          context,
          `Claude workspace mirror error: ${message.error}`,
          message,
        );
        return;
      default: {
        // Exhaustiveness guard: every subtype in the SDK's typed union is
        // handled above, so `message` narrows to never here — a new SDK
        // release adding a subtype fails this typecheck. Undeclared wire-only
        // subtypes still arrive at runtime and are only logged.
        message satisfies never;
        const subtype = Option.getOrElse(decodeUnknownSubtype(message), () => ({
          subtype: "unknown",
        })).subtype;
        yield* logUnknownSdkMessage(`Claude system message '${subtype}'`, message);
        return;
      }
    }
  });

  const handleSdkTelemetryMessage = Effect.fn("handleSdkTelemetryMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    const stamp = yield* makeEventStamp();
    const base = {
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      providerRefs: nativeProviderRefs(context),
      raw: {
        source: "claude.sdk.message" as const,
        method: sdkNativeMethod(message),
        messageType: message.type,
        payload: message,
      },
    };

    if (message.type === "tool_progress") {
      yield* offerRuntimeEvent({
        ...base,
        type: "tool.progress",
        payload: {
          toolUseId: message.tool_use_id,
          toolName: message.tool_name,
          elapsedSeconds: message.elapsed_time_seconds,
          ...(message.task_id ? { summary: `task:${message.task_id}` } : {}),
        },
      });
      return;
    }

    if (message.type === "tool_use_summary") {
      yield* offerRuntimeEvent({
        ...base,
        type: "tool.summary",
        payload: {
          summary: message.summary,
          ...(message.preceding_tool_use_ids.length > 0
            ? {
                precedingToolUseIds: message.preceding_tool_use_ids,
              }
            : {}),
        },
      });
      return;
    }

    if (message.type === "auth_status") {
      yield* offerRuntimeEvent({
        ...base,
        type: "auth.status",
        payload: {
          isAuthenticating: message.isAuthenticating,
          output: message.output,
          ...(message.error ? { error: message.error } : {}),
        },
      });
      return;
    }

    if (message.type === "rate_limit_event") {
      yield* offerRuntimeEvent({
        ...base,
        type: "account.rate-limits.updated",
        payload: {
          rateLimits: message,
        },
      });
      return;
    }
  });

  /** Fails every message waiting on a compaction that will not hand them on. */
  const rejectCompactionStepMessages = Effect.fn("rejectCompactionStepMessages")(function* (
    context: ClaudeSessionContext,
    step: ClaudeCompactionStep,
    error: ProviderAdapterRequestError,
  ) {
    const acceptances = [step.firstAcceptance, ...step.held.map((item) => item.acceptance)].filter(
      (acceptance) => acceptance !== undefined,
    );
    for (const acceptance of acceptances) {
      context.pendingPromptAcceptances.delete(acceptance);
      yield* Deferred.fail(acceptance, error);
    }
  });

  /**
   * Ends a compaction the adapter started. Inside a turn the turn goes on:
   * the message it was started for is built and handed to the SDK now, and
   * anything sent meanwhile follows it. A turn the person stopped ends here
   * instead, with its message undelivered.
   */
  const finishCompactionStep = Effect.fn("finishCompactionStep")(function* (
    context: ClaudeSessionContext,
    step: ClaudeCompactionStep,
    result: SDKResultMessage,
  ) {
    context.compactionStep = undefined;
    yield* Deferred.succeed(step.done, step.compacted);
    yield* Effect.logInfo("claude.idle-compaction.finished", {
      threadId: context.session.threadId,
      reason: step.reason,
      compacted: step.compacted,
      cancelled: step.cancelled,
    });
    if (step.turnId === undefined || step.first === undefined) return;

    const turnIsCurrent = context.turnState?.turnId === step.turnId;
    if (context.stopped || step.cancelled || !turnIsCurrent) {
      yield* rejectCompactionStepMessages(
        context,
        step,
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "session/prompt",
          detail: `Claude turn for thread '${context.session.threadId}' ended while its history was being compacted, before the message reached the SDK.`,
        }),
      );
      if (turnIsCurrent) yield* completeTurn(context, "interrupted", undefined, result);
      return;
    }

    const contextRecovery = context.pendingContextRecovery;
    context.pendingContextRecovery = undefined;
    const first = yield* Effect.exit(step.first(contextRecovery));
    if (Exit.isFailure(first)) {
      const detail = toMessage(Cause.squash(first.cause), "Failed to prepare the message.");
      yield* rejectCompactionStepMessages(
        context,
        step,
        new ProviderAdapterRequestError({ provider: PROVIDER, method: "session/prompt", detail }),
      );
      yield* emitRuntimeError(context, detail);
      yield* completeTurn(context, "failed", detail, result);
      return;
    }
    for (const item of [first.value, ...step.held]) {
      const queued = yield* Queue.offer(context.promptQueue, item);
      if (!queued && item.acceptance !== undefined) {
        context.pendingPromptAcceptances.delete(item.acceptance);
        yield* Deferred.fail(
          item.acceptance,
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "session/prompt",
            detail: `Claude session for thread '${context.session.threadId}' stopped before queued input reached the SDK.`,
          }),
        );
      }
    }
  });

  /**
   * Looks at one SDK message while a compaction the adapter started is
   * running. True when the message belonged to the compaction and is done
   * with; false to let the ordinary handling see it.
   */
  const handleCompactionStepMessage = Effect.fn("handleCompactionStepMessage")(function* (
    context: ClaudeSessionContext,
    step: ClaudeCompactionStep,
    message: SDKMessage,
  ) {
    if (message.type === "system" && message.subtype === "status") {
      if ("compact_result" in message || "compact_error" in message) step.ended = true;
      // Between turns there is no work indicator for the status to drive.
      return step.turnId === undefined;
    }
    if (message.type === "system" && message.subtype === "compact_boundary") {
      step.compacted = true;
      return false;
    }
    if (
      message.type === "assistant" &&
      message.parent_tool_use_id == null &&
      (message.message as { readonly model?: unknown }).model === "<synthetic>"
    ) {
      // The CLI's own note that the command did not compact ("Compaction
      // canceled.", "Error: No messages to compact"). Not a reply to anyone.
      step.ended = true;
      yield* Effect.logInfo("claude.idle-compaction.note", {
        threadId: context.session.threadId,
        note: message.message.content.flatMap((block) =>
          block.type === "text" ? [block.text] : [],
        ),
      });
      return true;
    }
    if (message.type !== "result") return false;
    if (!step.ended && message.num_turns !== 0) {
      // Other work's result, landing while the command is still queued. Inside
      // a turn it must not end the turn the compaction belongs to.
      return step.turnId !== undefined;
    }
    yield* finishCompactionStep(context, step, message);
    return true;
  });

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

  const handleStreamExit = Effect.fn("handleStreamExit")(function* (
    context: ClaudeSessionContext,
    exit: Exit.Exit<void, ProviderAdapterProcessError>,
  ) {
    // The latch, not just the adapter's own flag: `stoppingAll` is set by the
    // teardown path, and on a quit the stream breaks before that path runs. A
    // turn interrupted by the app closing is not the agent failing — this is
    // the whole of the red "Runtime error" that appeared on every app update.
    if (stoppingAll || context.stopped || isProcessShuttingDown()) {
      return;
    }

    if (Exit.isFailure(exit)) {
      if (isClaudeInterruptedCause(exit.cause)) {
        if (context.turnState) {
          // Distinguish the two so a restart does not read as the user having
          // hit stop, and neither reads as the agent failing.
          const tornDown = causeMessages(exit.cause).some(isClaudeTransportTeardownMessage);
          yield* completeTurn(
            context,
            "interrupted",
            tornDown
              ? "Claude runtime stopped because the session was restarted."
              : "Claude runtime interrupted.",
          );
        }
      } else {
        const failures = exit.cause.reasons.flatMap((reason) =>
          Cause.isFailReason(reason) ? [reason.error] : [],
        );
        const message = failures[0]?.detail ?? "Claude runtime stream failed.";
        // Every failure used to arrive as those same four words, with nothing
        // in the event to tell a spent credential from a dropped network from
        // a killed process — the log said `failureCount: 1` and no more.
        //
        // The cause itself deliberately stays out (see "keeps Claude stream
        // failure events structural": it can carry credential material, and
        // this payload is stored and projected to clients). A classification is
        // the part that is safe to keep — it is derived from the cause but
        // reproduces none of it.
        yield* emitRuntimeError(context, message, {
          failureCount: failures.length,
          failureTags: failures.map((failure) => failure._tag),
          failureReason: classifyClaudeStreamFailure(causeMessages(exit.cause)),
        });
        yield* completeTurn(context, "failed", message);
      }
    } else if (context.turnState) {
      // The iterable returned rather than threw, so nothing raised an error —
      // yet a turn was still live, which means the runtime went away mid-turn
      // (process exit, dropped connection, killed pipe).
      //
      // This must settle as "failed", not "interrupted". Ingestion maps every
      // non-failed completion to session status "ready", and the projection
      // then settles the turn as "completed" — so an abandoned turn used to
      // record itself as a successful one, with no error event anywhere. That
      // is indistinguishable from the model simply finishing, which is exactly
      // how a dropped connection came to look like a finished turn.
      const message = "Claude runtime stream ended before the turn finished.";
      yield* emitRuntimeError(context, message);
      yield* completeTurn(context, "failed", message);
    }

    yield* stopSessionInternal(context, {
      emitExitEvent: true,
    });
  });

  const stopSessionInternal = Effect.fn("stopSessionInternal")(function* (
    context: ClaudeSessionContext,
    options?: { readonly emitExitEvent?: boolean },
  ) {
    if (context.stopped) return;

    context.stopped = true;

    for (const [requestId, pending] of context.pendingApprovals) {
      yield* Deferred.succeed(pending.decision, "cancel");
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "request.resolved",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        requestId: asRuntimeRequestId(requestId),
        payload: {
          requestType: pending.requestType,
          decision: "cancel",
        },
        providerRefs: nativeProviderRefs(context),
      });
    }
    context.pendingApprovals.clear();

    // Same reason as the approvals above: a request nobody can answer any more
    // must not stay open, or the thread can never be settled.
    for (const pending of [...context.pendingUserInputs.values()]) {
      yield* pending.cancel;
    }

    if (context.turnState) {
      yield* completeTurn(context, "interrupted", "Session stopped.");
    }
    // A compaction the session was running will never report back now.
    if (context.compactionStep !== undefined) {
      yield* Deferred.succeed(context.compactionStep.done, false);
      context.compactionStep = undefined;
    }

    const stoppedPromptError = new ProviderAdapterRequestError({
      provider: PROVIDER,
      method: "session/prompt",
      detail: `Claude session for thread '${context.session.threadId}' stopped before queued input reached the SDK.`,
    });
    // Shut the queue before failing what is waiting on it: a send that slips
    // in between would otherwise enqueue onto a queue nobody reads, with an
    // acceptance this loop has already passed.
    yield* Queue.shutdown(context.promptQueue);
    yield* Effect.forEach(
      context.pendingPromptAcceptances,
      (acceptance) => Deferred.fail(acceptance, stoppedPromptError),
      { discard: true },
    );
    context.pendingPromptAcceptances.clear();

    const streamFiber = context.streamFiber;
    context.streamFiber = undefined;
    // Closing the SDK releases its pending iterator read. Joining the stream
    // first waits for iterator.return(), which itself waits for that read and
    // can deadlock an idle session's Stop or provider handoff.
    yield* Effect.try({
      try: () => context.query.close(),
      catch: (cause) =>
        new ProviderAdapterProcessError({
          provider: PROVIDER,
          threadId: context.session.threadId,
          detail: "Failed to close Claude runtime query.",
          cause,
        }),
    }).pipe(
      Effect.catch((error) =>
        emitRuntimeError(context, "Failed to close Claude runtime query.", {
          errorTag: error._tag,
          provider: error.provider,
          threadId: error.threadId,
          detail: error.detail,
        }),
      ),
    );

    if (streamFiber && streamFiber.pollUnsafe() === undefined) {
      yield* Fiber.interrupt(streamFiber);
    }

    const mcpProxy = context.mcpProxy;
    if (mcpProxy) {
      yield* Effect.tryPromise({
        try: () => mcpProxy.close(),
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId: context.session.threadId,
            detail: "Failed to close the Claude MCP bridge.",
            cause,
          }),
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("claude.mcp-bridge.close-failed", {
            threadId: context.session.threadId,
            cause,
          }),
        ),
      );
    }

    const updatedAt = yield* nowIso;
    for (const taskId of context.activeBackgroundTaskIds) {
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "task.completed",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        payload: {
          taskId: RuntimeTaskId.make(taskId),
          status: "stopped",
          summary: "Provider session ended before this task finished.",
        },
        providerRefs: nativeProviderRefs(context),
      });
    }
    clearAllTrackedBackgroundTasks(context);
    context.session = {
      ...context.session,
      status: "closed",
      activeTurnId: undefined,
      updatedAt,
    };

    if (options?.emitExitEvent !== false) {
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.exited",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        payload: {
          reason: "Session stopped",
          exitKind: "graceful",
        },
        providerRefs: {},
      });
    }

    const tokenOptimizerProxy = context.tokenOptimizerProxy;
    if (tokenOptimizerProxy) {
      yield* Effect.tryPromise({
        try: () => tokenOptimizerProxy.close(),
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId: context.session.threadId,
            detail: "Failed to close the Token Optimizer proxy.",
            cause,
          }),
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("claude.token-optimizer.close-failed", {
            threadId: context.session.threadId,
            cause,
          }),
        ),
      );
    }

    sessions.delete(context.session.threadId);
  });

  const requireSession = (
    threadId: ThreadId,
  ): Effect.Effect<ClaudeSessionContext, ProviderAdapterError> => {
    const context = sessions.get(threadId);
    if (!context) {
      return Effect.fail(
        new ProviderAdapterSessionNotFoundError({
          provider: PROVIDER,
          threadId,
        }),
      );
    }
    if (context.stopped || context.session.status === "closed") {
      return Effect.fail(
        new ProviderAdapterSessionClosedError({
          provider: PROVIDER,
          threadId,
        }),
      );
    }
    return Effect.succeed(context);
  };

  const startSession: ClaudeAdapterShape["startSession"] = Effect.fn("startSession")(
    function* (input) {
      if (input.provider !== undefined && input.provider !== PROVIDER) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startSession",
          issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
        });
      }

      const existingContext = sessions.get(input.threadId);
      if (existingContext) {
        yield* Effect.logWarning("claude.session.replacing", {
          threadId: input.threadId,
          existingSessionStatus: existingContext.session.status,
          reason: "startSession called with existing active session",
        });
        yield* stopSessionInternal(existingContext, {
          emitExitEvent: false,
        }).pipe(
          // Replacement cleanup is best-effort: never block the new session on
          // either typed failures or unexpected defects from tearing down the old one.
          Effect.catchCause((cause) =>
            Effect.logWarning("claude.session.replace.stop-failed", {
              threadId: input.threadId,
              cause,
            }),
          ),
        );
      }

      const startedAt = yield* nowIso;
      const resumeState = readClaudeResumeState(input.resumeCursor);
      const threadId = input.threadId;
      const existingResumeSessionId = resumeState?.resume;
      const newSessionId = existingResumeSessionId === undefined ? yield* randomUUIDv4 : undefined;
      const sessionId = existingResumeSessionId ?? newSessionId;
      const missingResumeFallbackSessionId =
        existingResumeSessionId === undefined ? undefined : yield* randomUUIDv4;
      let effectiveSessionId = sessionId;
      let effectiveResumeSessionAt = resumeState?.resumeSessionAt;

      const runtimeContext = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(runtimeContext);
      const runPromise = Effect.runPromiseWith(runtimeContext);

      const contextRef = yield* Ref.make<ClaudeSessionContext | undefined>(undefined);
      const promptQueue = yield* Queue.unbounded<PromptQueueItem>();
      const prompt = Stream.fromQueue(promptQueue).pipe(
        Stream.filter((item) => item.type === "message"),
        // Queue.offer is not the native acceptance boundary: the Claude SDK
        // can pull this iterable much later. Revalidate the exact turn here so
        // a completed predecessor's queued steer is never fed to a successor.
        Stream.filterEffect((item) => {
          const target = item.liveSteerTarget;
          if (target === undefined) return Effect.succeed(true);
          return Ref.get(contextRef).pipe(
            Effect.flatMap((context) => {
              const turnState =
                context?.turnState?.synthetic !== true ? context?.turnState : undefined;
              const accepted =
                target.providerInstanceId === boundInstanceId &&
                context !== undefined &&
                sessions.get(threadId) === context &&
                !context.stopped &&
                context.session.status === "running" &&
                turnState?.turnId === target.activeTurnId;
              if (accepted) return Effect.succeed(true);
              const staleError = new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "turn/steer",
                detail: `Live steer target '${target.activeTurnId}' was no longer the active Claude turn when the SDK requested it.`,
              });
              const acceptance = item.acceptance;
              const reject =
                acceptance === undefined
                  ? Effect.void
                  : Deferred.fail(acceptance, staleError).pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          context?.pendingPromptAcceptances.delete(acceptance);
                        }),
                      ),
                    );
              return Effect.logInfo("claude.live-steer.dropped-stale-queue-item", {
                threadId,
                messageId: item.messageId ?? null,
                expectedTurnId: target.activeTurnId,
                activeTurnId: turnState?.turnId ?? null,
              }).pipe(Effect.andThen(reject), Effect.as(false));
            }),
          );
        }),
        // The SDK pulls from this iterable, so an item leaving here is the
        // moment the prompt actually enters the agent loop — the only honest
        // basis for "read". While a turn is running the pull can lag the send
        // by many seconds, and that gap is exactly what the UI reports.
        Stream.tap((item) => {
          const messageId = item.messageId;
          return Effect.gen(function* () {
            if (messageId !== undefined) {
              const stamp = yield* makeEventStamp();
              yield* offerRuntimeEvent({
                type: "message.delivered",
                eventId: stamp.eventId,
                provider: PROVIDER,
                createdAt: stamp.createdAt,
                threadId,
                turnId: item.turnId,
                payload: { messageId },
                providerRefs: {},
              });
            }
            if (item.acceptance !== undefined) {
              yield* Deferred.succeed(item.acceptance, undefined);
              const context = yield* Ref.get(contextRef);
              context?.pendingPromptAcceptances.delete(item.acceptance);
            }
          });
        }),
        Stream.map((item) => item.message),
        Stream.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Stream.empty : Stream.failCause(cause),
        ),
        Stream.toAsyncIterable,
      );

      const pendingApprovals = new Map<ApprovalRequestId, PendingApproval>();
      const pendingUserInputs = new Map<ApprovalRequestId, PendingUserInput>();
      const inFlightTools = new Map<number, ToolInFlight>();
      const claudeTasks = new Map<string, ClaudeTaskState>();

      const tokenOptimizerState: ClaudeTokenOptimizerState = {
        enabled: input.tokenOptimizerEnabled === true,
        activeTurnId: undefined,
      };

      /**
       * Handle AskUserQuestion tool calls by emitting a `user-input.requested`
       * runtime event and waiting for the user to respond via `respondToUserInput`.
       */
      const handleAskUserQuestion = Effect.fn("handleAskUserQuestion")(function* (
        context: ClaudeSessionContext,
        toolInput: Record<string, unknown>,
        callbackOptions: {
          readonly signal: AbortSignal;
          readonly toolUseID?: string;
        },
      ) {
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);

        // Parse questions from the SDK's AskUserQuestion input.
        // `id` MUST equal the full question text — Claude SDK >= 2.1.121 looks
        // up answers by question text in `mapToolResultToToolResultBlockParam`,
        // so the key the UI uses to keep its draft answer must match the SDK's
        // expected lookup key. See https://github.com/pingdotgg/t3code/issues/2388
        const rawQuestions = Array.isArray(toolInput.questions) ? toolInput.questions : [];
        const questions: Array<UserInputQuestion> = rawQuestions.map(
          (q: Record<string, unknown>, idx: number) => ({
            id: typeof q.question === "string" && q.question.length > 0 ? q.question : `q-${idx}`,
            header: typeof q.header === "string" ? q.header : `Question ${idx + 1}`,
            question: typeof q.question === "string" ? q.question : "",
            options: Array.isArray(q.options)
              ? q.options.map((opt: Record<string, unknown>) => ({
                  label: typeof opt.label === "string" ? opt.label : "",
                  description: typeof opt.description === "string" ? opt.description : "",
                }))
              : [],
            multiSelect: typeof q.multiSelect === "boolean" ? q.multiSelect : false,
          }),
        );

        const answersDeferred = yield* Deferred.make<ProviderUserInputAnswers>();
        let aborted = false;
        const settleAsAborted = Effect.suspend(() => {
          if (!pendingUserInputs.has(requestId)) {
            return Effect.void;
          }
          aborted = true;
          pendingUserInputs.delete(requestId);
          return Deferred.succeed(answersDeferred, {} as ProviderUserInputAnswers).pipe(
            Effect.ignore,
          );
        });
        const pendingInput: PendingUserInput = {
          questions,
          answers: answersDeferred,
          cancel: settleAsAborted,
        };

        // Emit user-input.requested so the UI can present the questions.
        const requestedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "user-input.requested",
          eventId: requestedStamp.eventId,
          provider: PROVIDER,
          createdAt: requestedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: { questions },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: callbackOptions.toolUseID,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/AskUserQuestion",
            payload: {
              toolName: "AskUserQuestion",
              input: toolInput,
            },
          },
        });

        pendingUserInputs.set(requestId, pendingInput);

        // Handle abort (e.g. turn interrupted while waiting for user input).
        const onAbort = () => {
          runFork(settleAsAborted);
        };
        callbackOptions.signal.addEventListener("abort", onAbort, {
          once: true,
        });

        // Block until the user provides answers.
        const answers = yield* Deferred.await(answersDeferred);
        pendingUserInputs.delete(requestId);

        // Emit user-input.resolved so the UI knows the interaction completed.
        const resolvedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "user-input.resolved",
          eventId: resolvedStamp.eventId,
          provider: PROVIDER,
          createdAt: resolvedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: { answers },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: callbackOptions.toolUseID,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/AskUserQuestion/resolved",
            payload: { answers },
          },
        });

        if (aborted) {
          return {
            behavior: "deny",
            message: "User cancelled tool execution.",
          } satisfies PermissionResult;
        }

        // Return the answers to the SDK in the expected format:
        // { questions: [...], answers: { questionText: selectedLabel } }
        return {
          behavior: "allow",
          updatedInput: {
            questions: toolInput.questions,
            answers,
          },
        } satisfies PermissionResult;
      });

      const canUseToolEffect = Effect.fn("canUseTool")(function* (
        toolName: Parameters<CanUseTool>[0],
        toolInput: Parameters<CanUseTool>[1],
        callbackOptions: Parameters<CanUseTool>[2],
      ) {
        const context = yield* Ref.get(contextRef);
        if (!context) {
          return {
            behavior: "deny",
            message: "Claude session context is unavailable.",
          } satisfies PermissionResult;
        }

        // Handle AskUserQuestion: surface clarifying questions to the
        // user via the user-input runtime event channel, regardless of
        // runtime mode (plan mode relies on this heavily).
        if (toolName === "AskUserQuestion") {
          return yield* handleAskUserQuestion(context, toolInput, callbackOptions);
        }

        if (toolName === "ExitPlanMode") {
          const planMarkdown = extractExitPlanModePlan(toolInput);
          if (planMarkdown) {
            yield* emitProposedPlanCompleted(context, {
              planMarkdown,
              toolUseId: callbackOptions.toolUseID,
              rawSource: "claude.sdk.permission",
              rawMethod: "canUseTool/ExitPlanMode",
              rawPayload: {
                toolName,
                input: toolInput,
              },
            });
          }

          return {
            behavior: "deny",
            message:
              "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
          } satisfies PermissionResult;
        }

        const runtimeMode = input.runtimeMode ?? "full-access";
        // set_effort changes nothing outside the session's own reasoning effort.
        if (runtimeMode === "full-access" || toolName === CLAUDE_SET_EFFORT_TOOL) {
          return {
            behavior: "allow",
            updatedInput: toolInput,
          } satisfies PermissionResult;
        }

        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
        const requestType = classifyRequestType(toolName);
        const detail = summarizeToolRequest(toolName, toolInput);
        const decisionDeferred = yield* Deferred.make<ProviderApprovalDecision>();
        const pendingApproval: PendingApproval = {
          requestType,
          detail,
          decision: decisionDeferred,
          ...(callbackOptions.suggestions ? { suggestions: callbackOptions.suggestions } : {}),
        };

        const requestedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "request.opened",
          eventId: requestedStamp.eventId,
          provider: PROVIDER,
          createdAt: requestedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: {
            requestType,
            detail,
            args: {
              toolName,
              input: toolInput,
              ...(callbackOptions.toolUseID ? { toolUseId: callbackOptions.toolUseID } : {}),
            },
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: callbackOptions.toolUseID,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/request",
            payload: {
              toolName,
              input: toolInput,
            },
          },
        });

        pendingApprovals.set(requestId, pendingApproval);

        const onAbort = () => {
          if (!pendingApprovals.has(requestId)) {
            return;
          }
          pendingApprovals.delete(requestId);
          runFork(Deferred.succeed(decisionDeferred, "cancel"));
        };

        callbackOptions.signal.addEventListener("abort", onAbort, {
          once: true,
        });

        const decision = yield* Deferred.await(decisionDeferred);
        pendingApprovals.delete(requestId);

        const resolvedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "request.resolved",
          eventId: resolvedStamp.eventId,
          provider: PROVIDER,
          createdAt: resolvedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: {
            requestType,
            decision,
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: callbackOptions.toolUseID,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/decision",
            payload: {
              decision,
            },
          },
        });

        if (decision === "accept" || decision === "acceptForSession") {
          return {
            behavior: "allow",
            updatedInput: toolInput,
            ...(decision === "acceptForSession"
              ? {
                  updatedPermissions: toSessionPermissionUpdates(
                    toolName,
                    pendingApproval.suggestions,
                  ),
                }
              : {}),
          } satisfies PermissionResult;
        }

        return {
          behavior: "deny",
          message:
            decision === "cancel"
              ? "User cancelled tool execution."
              : "User declined tool execution.",
        } satisfies PermissionResult;
      });

      const canUseTool: CanUseTool = (toolName, toolInput, callbackOptions) =>
        runPromise(canUseToolEffect(toolName, toolInput, callbackOptions));

      const handleElicitationEffect = Effect.fn("handleElicitation")(function* (
        request: ElicitationRequest,
        callbackOptions: { readonly signal: AbortSignal },
      ) {
        const context = yield* Ref.get(contextRef);
        const requestedSchema = request.requestedSchema;
        const properties =
          requestedSchema && typeof requestedSchema.properties === "object"
            ? requestedSchema.properties
            : undefined;
        const approvalProperty =
          properties && !Array.isArray(properties)
            ? (properties as Record<string, unknown>)[ACTION_APPROVAL_QUESTION_ID]
            : undefined;

        // Solla currently renders only its reserved external-action approval
        // elicitation. Let Claude decline unrelated MCP forms instead of
        // pretending it collected values the client never showed.
        if (
          !context ||
          request.mode !== "form" ||
          !approvalProperty ||
          typeof approvalProperty !== "object" ||
          Array.isArray(approvalProperty)
        ) {
          return { action: "decline" } satisfies ElicitationResult;
        }

        const property = approvalProperty as Record<string, unknown>;
        const defaultAnswer =
          typeof property.default === "string" && property.default.trim().length > 0
            ? property.default.trim()
            : undefined;
        if (property.type !== "string" || !defaultAnswer) {
          return { action: "decline" } satisfies ElicitationResult;
        }

        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
        const questions: ReadonlyArray<UserInputQuestion> = [
          {
            id: ACTION_APPROVAL_QUESTION_ID,
            header: "Approval",
            question: request.message,
            options: [
              {
                label: defaultAnswer,
                description: `Select ${defaultAnswer}.`,
              },
            ],
            multiSelect: false,
          },
        ];
        const answersDeferred = yield* Deferred.make<ProviderUserInputAnswers>();
        let aborted = false;

        const requestedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "user-input.requested",
          eventId: requestedStamp.eventId,
          provider: PROVIDER,
          createdAt: requestedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: { questions },
          providerRefs: {},
          raw: {
            source: "claude.sdk.permission",
            method: "onElicitation",
            payload: request,
          },
        });

        const settleAsAborted = Effect.suspend(() => {
          if (!pendingUserInputs.has(requestId)) return Effect.void;
          aborted = true;
          pendingUserInputs.delete(requestId);
          return Deferred.succeed(answersDeferred, {} as ProviderUserInputAnswers).pipe(
            Effect.ignore,
          );
        });
        pendingUserInputs.set(requestId, {
          questions,
          answers: answersDeferred,
          cancel: settleAsAborted,
        });

        const onAbort = () => {
          runFork(settleAsAborted);
        };
        callbackOptions.signal.addEventListener("abort", onAbort, { once: true });

        const answers = yield* Deferred.await(answersDeferred);
        pendingUserInputs.delete(requestId);
        callbackOptions.signal.removeEventListener("abort", onAbort);

        const resolvedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "user-input.resolved",
          eventId: resolvedStamp.eventId,
          provider: PROVIDER,
          createdAt: resolvedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: { answers },
          providerRefs: {},
          raw: {
            source: "claude.sdk.permission",
            method: "onElicitation/resolved",
            payload: { answers },
          },
        });

        if (aborted) return { action: "cancel" } satisfies ElicitationResult;

        const answer = answers[ACTION_APPROVAL_QUESTION_ID];
        const answerText =
          typeof answer === "string"
            ? answer
            : Array.isArray(answer)
              ? answer.find((entry): entry is string => typeof entry === "string")
              : answer &&
                  typeof answer === "object" &&
                  "answers" in answer &&
                  Array.isArray(answer.answers)
                ? answer.answers.find((entry): entry is string => typeof entry === "string")
                : undefined;
        if (!answerText || answerText.trim().length === 0) {
          return { action: "decline" } satisfies ElicitationResult;
        }

        return {
          action: "accept",
          content: {
            [ACTION_APPROVAL_QUESTION_ID]: answerText.trim(),
          },
        } satisfies ElicitationResult;
      });

      const onElicitation: NonNullable<ClaudeQueryOptions["onElicitation"]> = (
        request,
        callbackOptions,
      ) => runPromise(handleElicitationEffect(request, callbackOptions));

      const claudeBinaryPath = claudeSdkExecutablePath;
      if (
        options?.createQuery === undefined &&
        (yield* isMissingClaudeSdkExecutable(claudeBinaryPath))
      ) {
        return yield* new ProviderAdapterProcessError({
          provider: PROVIDER,
          threadId,
          detail: CLAUDE_CODE_NOT_INSTALLED_MESSAGE,
        });
      }
      const extraArgs = parseCliArgs(claudeSettings.launchArgs).flags;
      const modelSelection =
        input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection : undefined;
      const caps = modelCapabilities(modelSelection?.model);
      const descriptors = getProviderOptionDescriptors({ caps });
      const apiModelId = modelSelection ? resolveClaudeApiModelId(modelSelection) : undefined;
      if (
        (options?.supportsThinkingDisplay?.() || modelSelection?.model === "claude-opus-5-5") &&
        !("thinking-display" in extraArgs)
      ) {
        // New models put progress updates in thinking blocks. Set this for all
        // sessions on a supporting CLI so mid-session model switches work too.
        extraArgs["thinking-display"] = "summarized";
      }

      const initialContextWindow = selectedClaudeContextWindow(modelSelection);
      const autoCompactionBaseWindow = resolveClaudeUsableContextWindow(initialContextWindow);
      const autoCompactWindow = resolveAutoCompactionTokenThreshold({
        maxTokens: autoCompactionBaseWindow,
        thresholdPercentage: input.autoCompactionThresholdPercentage,
      });
      const rawEffort = getModelSelectionStringOptionValue(modelSelection, "effort");
      const effort = resolveClaudeEffort(caps, rawEffort) ?? null;
      const fastModeSupported = descriptors.some(
        (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
      );
      const thinkingSupported = descriptors.some(
        (descriptor) => descriptor.type === "boolean" && descriptor.id === "thinking",
      );
      const selectedFastMode = getModelSelectionBooleanOptionValue(modelSelection, "fastMode");
      const fastMode =
        fastModeSupported && typeof selectedFastMode === "boolean" ? selectedFastMode : undefined;
      const thinking = thinkingSupported
        ? getModelSelectionBooleanOptionValue(modelSelection, "thinking")
        : undefined;
      const ultracode = isClaudeUltracodeEffort(effort);
      const autoEffort = isClaudeAutoEffort(effort)
        ? makeClaudeAutoEffortState({
            resumedLevel: resumeState?.effort,
            resumed: existingResumeSessionId !== undefined,
          })
        : undefined;
      // An Auto session starts at the level it stopped at, so that resuming
      // does not read as a level change.
      const effectiveEffort =
        autoEffort?.level ?? getEffectiveClaudeAgentEffort(effort, modelSelection?.model);
      tokenOptimizerState.pinnedEffort = autoEffort ? CLAUDE_AUTO_EFFORT_REQUEST_LEVEL : undefined;
      const autoEffortTools: ReadonlyArray<ClaudeMcpLocalTool> = autoEffort
        ? [
            {
              definition: CLAUDE_SET_EFFORT_TOOL_DEFINITION,
              call: (args) => {
                const request = readClaudeSetEffortRequest(args);
                if (!request.ok) {
                  return { isError: true, content: [{ type: "text", text: request.message }] };
                }
                autoEffort.requested = request.requested;
                return {
                  content: [
                    {
                      type: "text",
                      text: claudeSetEffortReply({
                        requested: request.requested,
                        current: autoEffort.level,
                      }),
                    },
                  ],
                };
              },
            },
          ]
        : [];
      const runtimeModeToPermission: Record<string, PermissionMode> = {
        "auto-accept-edits": "acceptEdits",
        auto: "auto",
        "full-access": "bypassPermissions",
      };
      const permissionMode = runtimeModeToPermission[input.runtimeMode];
      const settings = {
        ...(typeof thinking === "boolean" ? { alwaysThinkingEnabled: thinking } : {}),
        ...(fastMode !== undefined ? { fastMode } : {}),
        ...(ultracode ? { ultracode: true } : {}),
        ...(autoCompactWindow !== undefined ? { autoCompactEnabled: true, autoCompactWindow } : {}),
      };
      const mcpSession = McpProviderSession.readMcpProviderSession(input.threadId);
      // Session-scoped: the optimizer reports cumulative totals on every
      // upstream request, so without this the same line lands in the work log
      // after every tool call.
      let lastTokenOptimizerSummary: string | undefined;
      // This proxy is the Claude transport boundary, not merely an optimizer:
      // it owns retryable upstream failures indefinitely and only lets a final
      // response reach the SDK. Keeping the original request below the SDK is
      // what makes retries invisible: no synthetic user prompt, assistant
      // error item, failed turn, or agent-loop nudge is ever manufactured.
      const tokenOptimizerProxy = yield* Effect.tryPromise({
        try: () =>
          startClaudeTokenOptimizerProxy({
            threadId,
            attachmentsDir: serverConfig.attachmentsDir,
            upstream: claudeEnvironment.ANTHROPIC_BASE_URL,
            state: tokenOptimizerState,
            onError: (cause) =>
              runPromise(
                Effect.logWarning("claude.token-optimizer.telemetry-failed", {
                  threadId,
                  cause,
                }),
              ),
            onUpstreamFailure: (failure) =>
              runPromise(
                Effect.logWarning("claude.transport-proxy.upstream-failed", {
                  threadId,
                  ...failure,
                }),
              ),
            onRetry: (retry) =>
              runPromise(
                Effect.gen(function* () {
                  const context = yield* Ref.get(contextRef);
                  if (!context || context.stopped || !context.turnState) return;
                  const stamp = yield* makeEventStamp();
                  yield* offerRuntimeEvent({
                    type: "session.state.changed",
                    ...stamp,
                    provider: PROVIDER,
                    threadId,
                    turnId: context.turnState.turnId,
                    payload: {
                      state: "running",
                      reason: providerOverloadRetryReason({
                        attempt: retry.attempt,
                        delayMs: retry.delayMs,
                      }),
                      detail: {
                        status: retry.status,
                        attempt: retry.attempt,
                        delayMs: retry.delayMs,
                      },
                    },
                  });
                  yield* Effect.logWarning("claude.transport-proxy.retrying", {
                    threadId,
                    attempt: retry.attempt,
                    delayMs: retry.delayMs,
                    status: retry.status,
                  });
                }),
              ),
            onApplied: async (optimized) => {
              const context = await runPromise(Ref.get(contextRef));
              if (!context || context.stopped) return;
              const saved = optimized.estimatedTokensSaved;
              const pageLabel = `${optimized.pageCount} ${optimized.pageCount === 1 ? "page" : "pages"}`;
              const summary =
                saved !== undefined && saved > 0
                  ? `Optimized ${pageLabel} · saved ~${saved.toLocaleString()} tokens`
                  : `Optimized ${pageLabel}`;
              if (!shouldReportTokenOptimizerSummary(lastTokenOptimizerSummary, summary)) {
                return;
              }
              lastTokenOptimizerSummary = summary;
              // Background-only: the per-turn "Optimized …" line overwhelmed the
              // visible work log, so keep it out of runtime events entirely.
              await runPromise(
                Effect.logInfo("claude.token-optimizer.applied", {
                  threadId: context.session.threadId,
                  ...(optimized.turnId ? { turnId: optimized.turnId } : {}),
                  summary,
                  model: optimized.model,
                  compressedChars: optimized.compressedChars,
                  pageCount: optimized.pageCount,
                  estimatedTextTokens: optimized.estimatedTextTokens,
                  estimatedImageTokens: optimized.estimatedImageTokens,
                  estimatedNativeTokens: optimized.estimatedNativeTokens,
                  estimatedTokensSaved: optimized.estimatedTokensSaved,
                  attachmentCount: optimized.attachments.length,
                }),
              );
            },
          }),
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId,
            detail: "Failed to start the Claude transport proxy.",
            cause,
          }),
      }).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("claude.transport-proxy.start-failed", {
            threadId,
            cause,
          }),
        ),
      );
      const closeTokenOptimizerProxyAfterStartupFailure = Effect.promise(() =>
        tokenOptimizerProxy.close(),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("claude.transport-proxy.startup-cleanup-failed", {
            threadId,
            cause: Cause.pretty(cause),
          }),
        ),
      );
      const mcpProxy = mcpSession
        ? yield* Effect.tryPromise({
            try: () =>
              createMcpProxy({
                endpoint: mcpSession.endpoint,
                authorizationHeader: mcpSession.authorizationHeader,
                ...(autoEffortTools.length > 0 ? { localTools: autoEffortTools } : {}),
              }),
            catch: (cause) =>
              new ProviderAdapterProcessError({
                provider: PROVIDER,
                threadId,
                detail: "Failed to initialize Solla's Claude MCP bridge.",
                cause,
              }),
          }).pipe(Effect.tapError(() => closeTokenOptimizerProxyAfterStartupFailure))
        : undefined;
      const queryEnvironment = {
        ...claudeEnvironment,
        // Servers the agent starts inherit this, so the browser's server list
        // can say which chat started them.
        [SOLLA_THREAD_ENV]: input.threadId,
        // Solla owns retries below the SDK. Disabling the CLI's bounded retry
        // batch prevents its 10-attempt exhaustion result from entering chat.
        CLAUDE_CODE_MAX_RETRIES: "0",
        CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS:
          claudeEnvironment.CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS ??
          String(CLAUDE_PROXY_FIRST_BYTE_TIMEOUT_MS),
        API_TIMEOUT_MS: claudeEnvironment.API_TIMEOUT_MS ?? String(CLAUDE_PROXY_API_TIMEOUT_MS),
        // Keeps MCP tool schemas out of the request until the agent asks for
        // one. "auto" would send them all in full while they fit under a share
        // of the window, which Solla's do on 1M models. A value the person set
        // for this instance wins.
        ENABLE_TOOL_SEARCH: claudeEnvironment.ENABLE_TOOL_SEARCH ?? "true",
        ...claudeSessionProxyEnvironment(claudeEnvironment, tokenOptimizerProxy.baseUrl),
      };
      // Fixed text only: anything that changed per turn here would discard the
      // cached conversation. The agent or side-chat context is fixed for the
      // thread, and ProviderService repeats it on a message if it changes.
      const sessionAgentContext = SessionAgentContext.readSessionAgentContext(input.threadId);
      const projectCheck = projectCheckStore?.read(input.threadId);
      // Skills are progressive: only names and descriptions load until used.
      const sollaSkillsPlugin = sollaSkillsEnabled(input.threadId)
        ? yield* Effect.tryPromise(() =>
            resolveBundledSkillsDir().then((bundledDir) =>
              ensureSollaSkillsPlugin(serverConfig.stateDir, packageJson.version, bundledDir),
            ),
          ).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("claude.solla-skills.write-failed", { threadId, cause }).pipe(
                Effect.as(undefined),
              ),
            ),
          )
        : undefined;
      const systemPromptAppend = [
        CLAUDE_INTERRUPTED_REPLY_NOTE,
        CLAUDE_MONITOR_LIFECYCLE_NOTE,
        ...(mcpSession ? [SOLLA_MCP_AGENT_CONTEXT] : []),
        AGENT_MODE_RULES,
        LOCAL_SERVER_POLICY,
        WORKSPACE_STORAGE_POLICY,
        SYSTEM_PROMPT_MEMORY_POLICY,
        ...(sessionAgentContext ? [sessionAgentContext.text] : []),
        ...(autoEffort ? [autoEffortSystemPrompt(mcpProxy !== undefined)] : []),
      ].join("\n\n");
      SessionAgentContext.recordSessionAgentContextDelivered(input.threadId, sessionAgentContext);
      const queryOptions: ClaudeQueryOptions = {
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(apiModelId ? { model: apiModelId } : {}),
        pathToClaudeCodeExecutable: claudeBinaryPath,
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          ...(systemPromptAppend.length > 0 ? { append: systemPromptAppend } : {}),
        },
        settingSources: [...CLAUDE_SETTING_SOURCES],
        // `ultracode` is a Claude Code setting, not an API effort level. It is
        // normalized to `xhigh` above and paired with `settings.ultracode`.
        ...(effectiveEffort
          ? {
              effort: effectiveEffort as unknown as NonNullable<ClaudeQueryOptions["effort"]>,
            }
          : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(permissionMode === "bypassPermissions"
          ? { allowDangerouslySkipPermissions: true }
          : {}),
        ...(Object.keys(settings).length > 0 ? { settings } : {}),
        ...(existingResumeSessionId ? { resume: existingResumeSessionId } : {}),
        ...(existingResumeSessionId && resumeState?.forkSession === true
          ? { forkSession: true }
          : {}),
        ...(newSessionId ? { sessionId: newSessionId } : {}),
        includePartialMessages: true,
        canUseTool,
        onElicitation,
        env: queryEnvironment,
        ...(input.cwd ? { additionalDirectories: [input.cwd] } : {}),
        ...(Object.keys(extraArgs).length > 0 ? { extraArgs } : {}),
        ...(projectCheck ? { hooks: projectCheckHooks(projectCheck) } : {}),
        ...(sollaSkillsPlugin
          ? { plugins: [{ type: "local" as const, path: sollaSkillsPlugin }] }
          : {}),
        ...(mcpProxy
          ? {
              mcpServers: {
                "t3-code": mcpProxy.serverConfig,
              },
            }
          : {}),
      };

      yield* Effect.annotateCurrentSpan({
        "provider.kind": PROVIDER,
        "provider.thread_id": threadId,
        "provider.runtime_mode": input.runtimeMode,
        "claude.resume.source":
          existingResumeSessionId !== undefined ? "resume-session" : "generated-session",
        "claude.resume.thread_id": resumeState?.threadId ?? "",
        "claude.resume.session_id": existingResumeSessionId ?? "",
        "claude.resume.session_at": resumeState?.resumeSessionAt ?? "",
        "claude.resume.turn_count": resumeState?.turnCount ?? -1,
        "claude.query.cwd": input.cwd ?? "",
        "claude.query.model": apiModelId ?? "",
        "claude.query.effort": effectiveEffort ?? "",
        "claude.query.permission_mode": permissionMode ?? "",
        "claude.query.allow_dangerously_skip_permissions": permissionMode === "bypassPermissions",
        "claude.query.resume": existingResumeSessionId ?? "",
        "claude.query.session_id": newSessionId ?? "",
        "claude.query.include_partial_messages": true,
        "claude.query.additional_directories": input.cwd ? [input.cwd] : [],
        "claude.query.setting_sources": [...CLAUDE_SETTING_SOURCES],
        "claude.query.settings_json": encodeJsonStringForDiagnostics(settings) ?? "",
        "claude.query.extra_args_json": encodeJsonStringForDiagnostics(extraArgs) ?? "",
        "claude.query.path_to_executable": claudeBinaryPath,
      });

      const startQueryRuntime = (options: ClaudeQueryOptions) =>
        Effect.tryPromise({
          try: async () =>
            await createQuery({
              prompt,
              options,
            }),
          catch: (cause) =>
            new ProviderAdapterProcessError({
              provider: PROVIDER,
              threadId,
              detail:
                mapKnownProviderFailure(toMessage(cause, "")) ??
                "Failed to start Claude runtime session.",
              cause,
            }),
        });

      const queryRuntime = yield* startQueryRuntime(queryOptions).pipe(
        Effect.catch((cause) => {
          if (
            existingResumeSessionId === undefined ||
            missingResumeFallbackSessionId === undefined ||
            !isMissingClaudeResumeSession(cause)
          ) {
            return Effect.fail(cause);
          }

          const freshQueryOptions: ClaudeQueryOptions = {
            ...queryOptions,
            sessionId: missingResumeFallbackSessionId,
          };
          delete freshQueryOptions.resume;
          delete freshQueryOptions.forkSession;
          effectiveSessionId = missingResumeFallbackSessionId;
          effectiveResumeSessionAt = undefined;

          return Effect.gen(function* () {
            yield* Effect.logWarning("claude.resume.session-missing", {
              threadId,
              action: "start-fresh-session",
            });
            yield* Effect.annotateCurrentSpan({
              "claude.resume.recovered_missing_session": true,
              "claude.query.resume": "",
              "claude.query.session_id": missingResumeFallbackSessionId,
            });
            return yield* startQueryRuntime(freshQueryOptions);
          });
        }),
        Effect.tapError(() =>
          Effect.gen(function* () {
            if (mcpProxy) {
              yield* Effect.promise(() => mcpProxy.close()).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("claude.mcp-bridge.startup-cleanup-failed", {
                    threadId,
                    cause: Cause.pretty(cause),
                  }),
                ),
              );
            }
            yield* closeTokenOptimizerProxyAfterStartupFailure;
          }),
        ),
      );

      const session: ProviderSession = {
        threadId,
        provider: PROVIDER,
        providerInstanceId: boundInstanceId,
        status: "ready",
        runtimeMode: input.runtimeMode,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(modelSelection?.model ? { model: modelSelection.model } : {}),
        ...(threadId ? { threadId } : {}),
        resumeCursor: {
          ...(threadId ? { threadId } : {}),
          ...(effectiveSessionId ? { resume: effectiveSessionId } : {}),
          ...(effectiveResumeSessionAt ? { resumeSessionAt: effectiveResumeSessionAt } : {}),
          turnCount: resumeState?.turnCount ?? 0,
          ...(autoEffort ? { effort: autoEffort.workLevel } : {}),
        },
        createdAt: startedAt,
        updatedAt: startedAt,
      };

      const context: ClaudeSessionContext = {
        session,
        promptQueue,
        pendingPromptAcceptances: new Set(),
        query: queryRuntime,
        mcpProxy,
        tokenOptimizerProxy,
        tokenOptimizerState,
        streamFiber: undefined,
        startedAt,
        basePermissionMode: permissionMode,
        currentApiModelId: apiModelId,
        resumeSessionId: effectiveSessionId,
        pendingApprovals,
        pendingUserInputs,
        turns: [],
        inFlightTools,
        monitorToolUseIds: new Set(),
        activeBackgroundTaskIds: new Set(),
        activeBackgroundTaskStartedAtMs: new Map(),
        activeBackgroundTaskDescriptions: new Map(),
        activeMonitorTaskIds: new Set(),
        seenInBackgroundTaskRoster: new Set(),
        subagentTasks: new Map(),
        claudeTasks,
        autoEffort,
        compactionStep: undefined,
        promptCacheTtlMs: undefined,
        lastRequestAtMs: undefined,
        turnState: undefined,
        lastKnownContextWindow: initialContextWindow,
        autoCompactionBaseWindow,
        lastKnownTokenUsage: undefined,
        lastKnownTotalProcessedTokens: undefined,
        usageLedger: existingResumeSessionId === undefined ? EMPTY_CLAUDE_USAGE_LEDGER : undefined,
        lastAssistantUuid: effectiveResumeSessionAt,
        lastThreadStartedId: undefined,
        lastApiError: undefined,
        lastOverloadRetry: undefined,
        pendingContextRecovery: undefined,
        stopped: false,
      };
      yield* Ref.set(contextRef, context);
      sessions.set(threadId, context);

      const sessionStartedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.started",
        eventId: sessionStartedStamp.eventId,
        provider: PROVIDER,
        createdAt: sessionStartedStamp.createdAt,
        threadId,
        payload: input.resumeCursor !== undefined ? { resume: input.resumeCursor } : {},
        providerRefs: {},
      });

      const configuredStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.configured",
        eventId: configuredStamp.eventId,
        provider: PROVIDER,
        createdAt: configuredStamp.createdAt,
        threadId,
        payload: {
          config: {
            ...(apiModelId ? { model: apiModelId } : {}),
            ...(input.cwd ? { cwd: input.cwd } : {}),
            ...(effectiveEffort ? { effort: effectiveEffort } : {}),
            ...(permissionMode ? { permissionMode } : {}),
            ...(fastMode !== undefined ? { fastMode } : {}),
          },
        },
        providerRefs: {},
      });

      const readyStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.state.changed",
        eventId: readyStamp.eventId,
        provider: PROVIDER,
        createdAt: readyStamp.createdAt,
        threadId,
        payload: {
          state: "ready",
        },
        providerRefs: {},
      });

      let streamFiber: Fiber.Fiber<void, never>;
      streamFiber = runFork(
        Effect.exit(runSdkStream(context)).pipe(
          Effect.flatMap((exit) => {
            if (context.stopped) {
              return Effect.void;
            }
            if (context.streamFiber === streamFiber) {
              context.streamFiber = undefined;
            }
            return handleStreamExit(context, exit).pipe(
              Effect.catch((cause) =>
                Effect.logError("Failed to close Claude runtime stream.", { cause }),
              ),
            );
          }),
        ),
      );
      context.streamFiber = streamFiber;
      streamFiber.addObserver(() => {
        if (context.streamFiber === streamFiber) {
          context.streamFiber = undefined;
        }
      });

      return {
        ...session,
      };
    },
  );

  const forkSession: NonNullable<ClaudeAdapterShape["forkSession"]> = Effect.fn("forkSession")(
    function* (input) {
      if (input.providerInstanceId !== boundInstanceId) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "forkSession",
          issue: `Expected provider instance '${boundInstanceId}' but received '${input.providerInstanceId}'.`,
        });
      }

      const resumeState = readClaudeResumeState(input.sourceResumeCursor);
      if (resumeState?.resume === undefined) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "forkSession",
          issue: `Cannot fork thread '${input.sourceThreadId}' without a durable Claude session id.`,
        });
      }

      const sourceSessionId = resumeState.resume;
      const forked = yield* Effect.tryPromise({
        // Claude files a conversation under the directory it started in. A chat
        // whose directory changed since keeps its conversation filed under the
        // old one, so a miss in the current directory looks everywhere.
        try: () =>
          input.cwd
            ? materializeFork(sourceSessionId, { dir: input.cwd }).catch(() =>
                materializeFork(sourceSessionId),
              )
            : materializeFork(sourceSessionId),
        catch: (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "session/fork",
            detail: `Failed to materialize Claude fork '${input.targetThreadId}' from '${input.sourceThreadId}'.`,
            cause,
          }),
      });
      if (!isUuid(forked.sessionId)) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "forkSession",
          issue: "Claude returned an invalid session id for the materialized fork.",
        });
      }

      const createdAt = yield* nowIso;
      return {
        threadId: input.targetThreadId,
        provider: PROVIDER,
        providerInstanceId: boundInstanceId,
        status: "closed",
        runtimeMode: input.runtimeMode,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.modelSelection?.model ? { model: input.modelSelection.model } : {}),
        resumeCursor: {
          threadId: input.targetThreadId,
          resume: forked.sessionId,
          turnCount: resumeState.turnCount ?? 0,
          ...(resumeState.effort !== undefined ? { effort: resumeState.effort } : {}),
        },
        createdAt,
        updatedAt: createdAt,
      } satisfies ProviderSession;
    },
  );

  const sendTurn: ClaudeAdapterShape["sendTurn"] = Effect.fn("sendTurn")(function* (input, opts) {
    const context = yield* requireSession(input.threadId);
    // A compaction running between turns finishes first. Its result would
    // otherwise be read as this turn's, and stopping this turn would cancel
    // the compaction while the CLI still ran the message queued behind it.
    const betweenTurns = context.compactionStep;
    if (betweenTurns !== undefined && betweenTurns.turnId === undefined) {
      yield* Deferred.await(betweenTurns.done).pipe(Effect.timeoutOption(IDLE_COMPACTION_WAIT));
    }
    // A synthetic turn is the agent working on its own between prompts, so the
    // session reads as running and orchestration asks to steer into it. There
    // is no prompt to join: like any other send, this one closes it and starts
    // the person's turn. Refusing instead left a queued message retrying every
    // second for good, since a synthetic turn an interrupt cannot reach never
    // ends (thread 3eaaae86, 2026-10-11).
    const liveSteerTarget =
      input.liveSteerTarget !== undefined &&
      context.turnState?.synthetic === true &&
      context.turnState.turnId === input.liveSteerTarget.activeTurnId
        ? undefined
        : input.liveSteerTarget;
    const requireExactLiveSteerTarget = () => {
      const target = liveSteerTarget;
      if (target === undefined) return Effect.void;
      const turnState = context.turnState?.synthetic !== true ? context.turnState : undefined;
      if (
        target.providerInstanceId !== boundInstanceId ||
        sessions.get(input.threadId) !== context ||
        context.stopped ||
        context.session.status !== "running" ||
        turnState?.turnId !== target.activeTurnId
      ) {
        return Effect.fail(
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "turn/steer",
            detail: `Live steer target '${target.activeTurnId}' is no longer the active Claude turn for thread '${input.threadId}'.`,
          }),
        );
      }
      return Effect.void;
    };
    yield* requireExactLiveSteerTarget();
    context.tokenOptimizerState.enabled = input.tokenOptimizerEnabled === true;
    const modelSelection =
      input.modelSelection !== undefined && input.modelSelection.instanceId === boundInstanceId
        ? input.modelSelection
        : undefined;
    const fastModeSupported = getProviderOptionDescriptors({
      caps: modelCapabilities(modelSelection?.model),
    }).some((descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode");
    const selectedFastMode = getModelSelectionBooleanOptionValue(modelSelection, "fastMode");
    const fastMode =
      fastModeSupported && typeof selectedFastMode === "boolean" ? selectedFastMode : undefined;

    // A sendTurn while a real turn is running is a steer: the message is
    // queued into the live SDK agent loop and the work continues as the same
    // turn — no synthetic turn boundary. Stale synthetic turns (from
    // background agent responses between user prompts) are auto-closed
    // instead, so they don't block the user's next turn.
    const steeringTurnState =
      context.turnState && context.turnState.synthetic !== true ? context.turnState : null;
    if (context.turnState && steeringTurnState === null) {
      yield* completeTurn(context, "completed");
    }
    // Compact first when asked to, for a new turn only. A command of the
    // person's own is not held behind another, and a live reading that is
    // already small means something compacted the session in the meantime.
    const compactFirst =
      input.compactBeforeSend === true &&
      steeringTurnState === null &&
      context.compactionStep === undefined &&
      !(input.messageText ?? input.input ?? "").trimStart().startsWith("/") &&
      (context.lastKnownTokenUsage === undefined ||
        context.lastKnownTokenUsage.usedTokens >= IDLE_COMPACTION_MIN_TOKENS);

    if (modelSelection?.model) {
      const apiModelId = resolveClaudeApiModelId(modelSelection);
      if (context.currentApiModelId !== apiModelId) {
        yield* Effect.tryPromise({
          try: () => context.query.setModel(apiModelId),
          catch: (cause) => toRequestError(input.threadId, "turn/setModel", cause),
        });
        context.currentApiModelId = apiModelId;
      }
      context.session = {
        ...context.session,
        model: modelSelection.model,
      };
    }

    const selectedAutoCompactionBaseWindow = resolveClaudeUsableContextWindow(
      selectedClaudeContextWindow(modelSelection),
    );
    if (selectedAutoCompactionBaseWindow !== undefined) {
      context.autoCompactionBaseWindow = selectedAutoCompactionBaseWindow;
    }
    const autoCompactWindow = resolveAutoCompactionTokenThreshold({
      maxTokens:
        context.autoCompactionBaseWindow ??
        context.lastKnownTokenUsage?.maxTokens ??
        context.lastKnownContextWindow,
      thresholdPercentage: input.autoCompactionThresholdPercentage,
    });
    // Auto effort: pick this message's level. A message steered into a running
    // turn is left out, since the provider cannot change level mid-turn.
    const autoEffort = steeringTurnState === null ? context.autoEffort : undefined;
    let nextEffortLevel: ClaudeAutoEffortState["level"] | undefined;
    if (autoEffort) {
      const choice = chooseAutoEffort({
        // What the person wrote. `input` also carries agent rules, side-chat
        // context and host tool text, which once read as a long, hard request
        // on every turn and put a custom agent on Extra High for good.
        text: input.messageText ?? input.input ?? "",
        attachmentCount: input.attachments?.length,
        interactionMode: input.interactionMode,
        previous: autoEffort.workLevel,
        requested: autoEffort.requested,
      });
      if (choice.newWork) autoEffort.requested = undefined;
      const changeKeepsCache =
        context.tokenOptimizerState.perMessageEffort === true &&
        !effortChangeRestartsCache.has(context.currentApiModelId ?? "");
      const level = resolveClaudeAutoEffortLevel({
        current: autoEffort.level,
        wanted: choice.level,
        changeKeepsCache,
        lastPrompt: autoEffort.lastPrompt,
        resumed: autoEffort.resumed,
        nowMs: yield* Clock.currentTimeMillis,
      });
      // A brief aside leaves the work in hand at its own level.
      if (choice.reason !== "brief") autoEffort.workLevel = level;
      if (level !== autoEffort.level) {
        nextEffortLevel = level;
        autoEffort.switchedAfter = autoEffort.lastPrompt;
      }
      yield* Effect.logInfo("claude.auto-effort.turn", {
        threadId: input.threadId,
        level,
        previous: autoEffort.level,
        wanted: choice.level,
        reason: choice.reason,
        changeKeepsCache,
      });
      autoEffort.level = level;
    }
    const nextFlagSettings = {
      ...(fastMode !== undefined ? { fastMode } : {}),
      ...(autoCompactWindow !== undefined
        ? {
            autoCompactEnabled: true,
            autoCompactWindow,
          }
        : {}),
      ...(nextEffortLevel !== undefined ? { effortLevel: nextEffortLevel } : {}),
    };
    if (Object.keys(nextFlagSettings).length > 0) {
      yield* Effect.tryPromise({
        try: () => context.query.applyFlagSettings(nextFlagSettings),
        catch: (cause) => toRequestError(input.threadId, "turn/applyFlagSettings", cause),
      });
    }

    // Apply interaction mode by switching the SDK's permission mode.
    // "plan" maps directly to the SDK's "plan" permission mode;
    // "default" restores the session's original permission mode.
    // When interactionMode is absent we leave the current mode unchanged.
    if (input.interactionMode === "plan") {
      yield* Effect.tryPromise({
        try: () => context.query.setPermissionMode("plan"),
        catch: (cause) => toRequestError(input.threadId, "turn/setPermissionMode", cause),
      });
    } else if (input.interactionMode === "default") {
      yield* Effect.tryPromise({
        try: () => context.query.setPermissionMode(context.basePermissionMode ?? "default"),
        catch: (cause) => toRequestError(input.threadId, "turn/setPermissionMode", cause),
      });
    }

    const turnId = steeringTurnState?.turnId ?? TurnId.make(yield* randomUUIDv4);
    context.tokenOptimizerState.activeTurnId = turnId;
    if (steeringTurnState === null) {
      const turnState: ClaudeTurnState = {
        turnId,
        startedAt: yield* nowIso,
        items: [],
        assistantTextBlocks: new Map(),
        assistantTextBlockOrder: [],
        capturedProposedPlanKeys: new Set(),
        nextSyntheticAssistantBlockIndex: -1,
      };

      const updatedAt = yield* nowIso;
      context.lastOverloadRetry = undefined;
      context.lastApiError = undefined;
      context.turnState = turnState;
      const { lastError: _clearedLastError, ...sessionWithoutLastError } = context.session;
      context.session = {
        ...sessionWithoutLastError,
        status: "running",
        activeTurnId: turnId,
        updatedAt,
      };

      const turnStartedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "turn.started",
        eventId: turnStartedStamp.eventId,
        provider: PROVIDER,
        createdAt: turnStartedStamp.createdAt,
        threadId: context.session.threadId,
        turnId,
        payload: {
          ...(modelSelection?.model ? { model: modelSelection.model } : {}),
          ...(autoEffort ? { effort: autoEffort.level } : {}),
        },
        providerRefs: {},
      });
    }

    // Consumed rather than read: the reminder belongs on the first prompt after
    // the loss of context, not on every prompt thereafter.
    const buildMessage = (contextRecovery: ContextRecoveryReason | undefined) =>
      buildUserMessageEffect(input, {
        fileSystem,
        attachmentsDir: serverConfig.attachmentsDir,
        boundInstanceId,
        ...(contextRecovery !== undefined ? { contextRecovery } : {}),
      });
    // Behind a compaction the message is built when the compaction is over,
    // so that it can say the history is now a summary.
    let message: SDKUserMessage | undefined;
    if (!compactFirst) {
      const contextRecovery = context.pendingContextRecovery;
      context.pendingContextRecovery = undefined;
      message = yield* buildMessage(contextRecovery);
    }

    // Model/mode updates and attachment reads above can yield. Re-check at the
    // final queue boundary so a completed turn or successor cannot inherit a
    // steer that orchestration targeted at its predecessor.
    yield* requireExactLiveSteerTarget();
    const stoppedBeforeQueue = new ProviderAdapterRequestError({
      provider: PROVIDER,
      method: liveSteerTarget === undefined ? "session/prompt" : "turn/steer",
      detail: `Claude session for thread '${input.threadId}' stopped before queued input reached the SDK.`,
    });
    if (context.stopped) {
      return yield* stoppedBeforeQueue;
    }
    const promptAcceptance =
      liveSteerTarget !== undefined || input.messageId !== undefined
        ? yield* Deferred.make<void, ProviderAdapterRequestError>()
        : undefined;
    if (promptAcceptance !== undefined) {
      context.pendingPromptAcceptances.add(promptAcceptance);
    }
    const queueItem = (built: SDKUserMessage): PromptQueueMessageItem => ({
      type: "message",
      turnId,
      message: built,
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      ...(liveSteerTarget !== undefined ? { liveSteerTarget } : {}),
      ...(promptAcceptance !== undefined ? { acceptance: promptAcceptance } : {}),
    });
    const compacting = context.compactionStep;
    let queued: boolean;
    if (message === undefined) {
      const step: ClaudeCompactionStep = {
        reason: "onReturn",
        turnId,
        first: (contextRecovery) => buildMessage(contextRecovery).pipe(Effect.map(queueItem)),
        firstAcceptance: promptAcceptance,
        held: [],
        done: yield* Deferred.make<boolean>(),
        compacted: false,
        ended: false,
        cancelled: false,
      };
      context.compactionStep = step;
      yield* Effect.logInfo("claude.idle-compaction.started", {
        threadId: input.threadId,
        reason: step.reason,
      });
      queued = yield* Queue.offer(context.promptQueue, {
        type: "message",
        turnId,
        message: buildUserMessage({
          sdkContent: [{ type: "text", text: CLAUDE_COMPACT_COMMAND }],
        }),
      });
      if (!queued) context.compactionStep = undefined;
    } else if (compacting !== undefined && compacting.turnId !== undefined) {
      // Sent into a turn that is still compacting: it follows the message the
      // turn was started for, once the compaction is over.
      compacting.held.push(queueItem(message));
      queued = true;
    } else {
      queued = yield* Queue.offer(context.promptQueue, queueItem(message)).pipe(
        Effect.mapError((cause) => toRequestError(input.threadId, "turn/start", cause)),
        Effect.tapError(() =>
          Effect.sync(() => {
            if (promptAcceptance !== undefined) {
              context.pendingPromptAcceptances.delete(promptAcceptance);
            }
          }),
        ),
      );
    }
    // A stopped session's queue refuses the offer without failing it, and
    // nothing would ever settle this acceptance. Awaiting it anyway hung the
    // send for good, and with a steer it held the thread's steer lane: every
    // later message waited for the turn to end, for hours, across restarts.
    if (!queued) {
      if (promptAcceptance !== undefined) {
        context.pendingPromptAcceptances.delete(promptAcceptance);
      }
      return yield* stoppedBeforeQueue;
    }
    if (promptAcceptance !== undefined) {
      yield* Deferred.await(promptAcceptance).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            context.pendingPromptAcceptances.delete(promptAcceptance);
          }),
        ),
      );
    }
    // The SDK has taken the prompt into its agent loop. A steer's caller holds
    // the thread's steer order until this point and no longer, so the next
    // message does not wait on this one's delivery bookkeeping.
    yield* opts?.onNativeDispatch ?? Effect.void;

    return {
      threadId: context.session.threadId,
      turnId,
      ...(context.session.resumeCursor !== undefined
        ? { resumeCursor: context.session.resumeCursor }
        : {}),
    };
  });

  const interruptTurn: ClaudeAdapterShape["interruptTurn"] = Effect.fn("interruptTurn")(
    function* (threadId, _turnId) {
      const context = yield* requireSession(threadId);
      // Stopping a turn that is still compacting cancels the compaction, and
      // the message held behind it must not then be sent.
      if (context.compactionStep !== undefined) context.compactionStep.cancelled = true;
      yield* Effect.tryPromise({
        try: () => context.query.interrupt(),
        catch: (cause) => toRequestError(threadId, "turn/interrupt", cause),
      });
    },
  );

  /**
   * Compacts an idle session's history between turns, so that the next
   * message does not re-read all of it once the prompt cache has lapsed.
   * Resolves true when Claude Code compacted it.
   */
  const compactIdleSession: NonNullable<ClaudeAdapterShape["compactIdleSession"]> = Effect.fn(
    "compactIdleSession",
  )(function* (threadId) {
    const context = yield* requireSession(threadId);
    if (
      context.stopped ||
      context.turnState !== undefined ||
      context.compactionStep !== undefined ||
      context.pendingApprovals.size > 0 ||
      context.pendingUserInputs.size > 0 ||
      context.activeBackgroundTaskIds.size > 0
    ) {
      return false;
    }
    const step: ClaudeCompactionStep = {
      reason: "beforeCacheExpires",
      turnId: undefined,
      first: undefined,
      firstAcceptance: undefined,
      held: [],
      done: yield* Deferred.make<boolean>(),
      compacted: false,
      ended: false,
      cancelled: false,
    };
    context.compactionStep = step;
    yield* Effect.logInfo("claude.idle-compaction.started", { threadId, reason: step.reason });
    const queued = yield* Queue.offer(context.promptQueue, {
      type: "message",
      // No turn is running. The id only labels the queue item.
      turnId: TurnId.make(yield* randomUUIDv4),
      message: buildUserMessage({ sdkContent: [{ type: "text", text: CLAUDE_COMPACT_COMMAND }] }),
    });
    if (!queued) {
      context.compactionStep = undefined;
      return false;
    }
    const compacted = yield* Deferred.await(step.done).pipe(
      Effect.timeoutOption(IDLE_COMPACTION_WAIT),
    );
    if (Option.isSome(compacted)) return compacted.value;
    // Still running after the wait: cancel it. Its result clears the step.
    step.cancelled = true;
    yield* Effect.tryPromise({
      try: () => context.query.interrupt(),
      catch: (cause) => toRequestError(threadId, "turn/interrupt", cause),
    }).pipe(Effect.ignore);
    return false;
  });

  /**
   * Kill one background task or sub-agent without touching the turn.
   *
   * The CLI owns the process, so this is the only channel that can actually
   * reach it — the task panel's dismiss control only ever hid the row, which
   * left a runaway task running with nothing the user could do about it.
   */
  const stopTask: NonNullable<ClaudeAdapterShape["stopTask"]> = Effect.fn("stopTask")(
    function* (threadId, taskId) {
      const context = yield* requireSession(threadId);
      const stop = context.query.stopTask;
      if (stop === undefined) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "task/stop",
          detail: "This Claude session does not support stopping individual tasks.",
        });
      }
      yield* Effect.tryPromise({
        try: () => stop.call(context.query, taskId),
        catch: (cause) => toRequestError(threadId, "task/stop", cause),
      });
      clearTrackedBackgroundTask(context, taskId);
    },
  );

  const readThread: ClaudeAdapterShape["readThread"] = Effect.fn("readThread")(
    function* (threadId) {
      const context = yield* requireSession(threadId);
      return yield* snapshotThread(context);
    },
  );

  const rollbackThread: ClaudeAdapterShape["rollbackThread"] = Effect.fn("rollbackThread")(
    function* (threadId, numTurns) {
      const context = yield* requireSession(threadId);
      const nextLength = Math.max(0, context.turns.length - numTurns);
      context.turns.splice(nextLength);
      yield* updateResumeCursor(context);
      return yield* snapshotThread(context);
    },
  );

  const respondToRequest: ClaudeAdapterShape["respondToRequest"] = Effect.fn("respondToRequest")(
    function* (threadId, requestId, decision) {
      const context = yield* requireSession(threadId);
      const pending = context.pendingApprovals.get(requestId);
      if (!pending) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "item/requestApproval/decision",
          detail: `Unknown pending approval request: ${requestId}`,
        });
      }

      context.pendingApprovals.delete(requestId);
      yield* Deferred.succeed(pending.decision, decision);
    },
  );

  const respondToUserInput: ClaudeAdapterShape["respondToUserInput"] = Effect.fn(
    "respondToUserInput",
  )(function* (threadId, requestId, answers) {
    const context = yield* requireSession(threadId);
    const pending = context.pendingUserInputs.get(requestId);
    if (!pending) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "item/tool/respondToUserInput",
        detail: `Unknown pending user-input request: ${requestId}`,
      });
    }

    context.pendingUserInputs.delete(requestId);
    yield* Deferred.succeed(pending.answers, answers);
  });

  const stopSession: ClaudeAdapterShape["stopSession"] = Effect.fn("stopSession")(
    function* (threadId) {
      const context = yield* requireSession(threadId);
      yield* stopSessionInternal(context, {
        emitExitEvent: true,
      });
    },
  );

  const listSessions: ClaudeAdapterShape["listSessions"] = () =>
    Effect.sync(() =>
      Array.from(sessions.values(), ({ session, activeBackgroundTaskIds }) => ({
        ...session,
        activeBackgroundTaskCount: activeBackgroundTaskIds.size,
      })),
    );

  const hasSession: ClaudeAdapterShape["hasSession"] = (threadId) =>
    Effect.sync(() => {
      const context = sessions.get(threadId);
      return context !== undefined && !context.stopped;
    });

  const stopAllInternal = Effect.fn("ClaudeAdapter.stopAllInternal")(function* (
    emitExitEvent: boolean,
  ) {
    stoppingAll = true;
    yield* Effect.forEach(
      Array.from(sessions.values()),
      (context) => stopSessionInternal(context, { emitExitEvent }),
      { concurrency: "unbounded", discard: true },
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          stoppingAll = false;
        }),
      ),
    );
  });

  const stopAll: ClaudeAdapterShape["stopAll"] = () => stopAllInternal(true);

  yield* Effect.addFinalizer(() =>
    stopAllInternal(false).pipe(
      Effect.catch((cause) =>
        Effect.logError("Failed to emit Claude session shutdown event.", { cause }),
      ),
      Effect.tap(() => Queue.shutdown(runtimeEventQueue)),
      Effect.tap(() => managedNativeEventLogger?.close() ?? Effect.void),
    ),
  );

  return {
    provider: PROVIDER,
    capabilities: {
      sessionModelSwitch: "in-session",
      taskStop: true,
      messageDeliveryReceipts: true,
      nativeHostTools: true,
      sessionAgentContext: "session-start",
      agentModeRulesInSession: true,
    },
    startSession,
    forkSession,
    sendTurn,
    interruptTurn,
    compactIdleSession,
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
  } satisfies ClaudeAdapterShape;
});
