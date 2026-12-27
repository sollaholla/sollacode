/**
 * Shared types, constants, and session-state helpers for the Claude Agent adapter.
 *
 * @module claudeAdapter/types
 */
import {
  type forkSession as forkClaudeSession,
  type Options as ClaudeQueryOptions,
  type PermissionMode,
  type PermissionUpdate,
  type Query,
  type SDKControlGetContextUsageResponse,
  type SDKMessage,
  type SDKUserMessage,
  type SettingSource,
  type SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import { type IdleCompactionReason } from "@t3tools/shared/idleCompaction";
import {
  type ApprovalRequestId,
  type CanonicalRequestType,
  type MessageId,
  type ProviderApprovalDecision,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderLiveSteerTarget,
  type ProviderSession,
  type RuntimeContentStreamKind,
  type ThreadId,
  type ThreadTokenUsageSnapshot,
  type TurnId,
  type UserInputQuestion,
} from "@t3tools/contracts";
import type * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import type * as Queue from "effect/Queue";

import { type ClaudeAutoEffortState } from "../../claudeAutoEffort.ts";
import { type ClaudeUsageLedger } from "../../claudeTurnUsage.ts";
import { type ContextRecoveryReason } from "../../contextRecovery.ts";
import { type ProviderAdapterError, type ProviderAdapterRequestError } from "../../Errors.ts";
import { type createClaudeMcpSdkProxy, type ClaudeMcpSdkProxy } from "../ClaudeMcpSdkProxy.ts";
import { type getClaudeModelCapabilities } from "../ClaudeProvider.ts";
import {
  type ClaudeTokenOptimizerProxy,
  type ClaudeTokenOptimizerState,
} from "../ClaudeTokenOptimizerProxy.ts";
import type { UserInputReply } from "../../Services/ProviderAdapter.ts";
import { type ClaudeTaskState, type ToolInFlight } from "../ClaudeToolClassification.ts";
import { type EventNdjsonLogger } from "../EventNdjsonLogger.ts";

export const PROVIDER = ProviderDriverKind.make("claudeAgent");
export type ClaudeTextStreamKind = Extract<
  RuntimeContentStreamKind,
  "assistant_text" | "reasoning_text"
>;
export type ClaudeToolResultStreamKind = Extract<
  RuntimeContentStreamKind,
  "command_output" | "file_change_output"
>;
export type ClaudeSdkEffort = NonNullable<ClaudeQueryOptions["effort"]>;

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
 * Said with every resume prompt. After a restart Claude Code puts its own
 * "No response requested." line just before the prompt, and the standing
 * system note alone did not stop the model copying it as its whole reply
 * (2026-11-10, twice after app installs).
 */
export const CLAUDE_RESUME_PROMPT_NOTE =
  '(The "No response requested." line just before this message was added by Claude Code when the session restarted. It is not your reply and not the person\'s wish. Do not repeat it: continue the task.)';

export const CLAUDE_SETTING_SOURCES = [
  "user",
  "project",
  "local",
] as const satisfies ReadonlyArray<SettingSource>;

/**
 * Grace window before an empty/omitted `background_tasks_changed` roster may
 * settle a newly started task that has not yet appeared in any roster frame,
 * protecting against stale out-of-order roster snapshots during task startup.
 */
export const BACKGROUND_TASK_ROSTER_GRACE_MS = 5_000;

/** The prompt that makes Claude Code compact the conversation. */
export const CLAUDE_COMPACT_COMMAND = "/compact";

/** How long a turn waits for a compaction running between turns before going ahead. */
export const IDLE_COMPACTION_WAIT = Duration.minutes(10);

export type PromptQueueItem =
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

export interface ClaudeResumeState {
  readonly threadId?: ThreadId;
  readonly resume?: string;
  readonly resumeSessionAt?: string;
  readonly turnCount?: number;
  readonly forkSession?: boolean;
  /** Auto effort only: the level of the work in hand when the cursor was written. */
  readonly effort?: string;
}

export type PromptQueueMessageItem = Extract<PromptQueueItem, { readonly type: "message" }>;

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
export interface ClaudeCompactionStep {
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

export interface ClaudeTurnState {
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

export interface AssistantTextBlockState {
  readonly itemId: string;
  readonly blockIndex: number;
  emittedTextDelta: boolean;
  fallbackText: string;
  streamClosed: boolean;
  completionEmitted: boolean;
}

export interface PendingApproval {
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
export function toSessionPermissionUpdates(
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

export interface PendingUserInput {
  readonly questions: ReadonlyArray<UserInputQuestion>;
  readonly reply: Deferred.Deferred<UserInputReply>;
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
export interface ClaudeSubagentTask {
  /** The tool call that started it; its messages name this as their parent. */
  readonly toolUseId: string | undefined;
  readonly startedAtMs: number;
  /** The SDK reports this task's progress itself, so we stay out of its way. */
  reportsProgress: boolean;
  toolUses: number;
}

/** The task a forwarded subagent message belongs to, if we saw it start. */
export function subagentTaskIdForMessage(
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

export interface ClaudeSessionContext {
  session: ProviderSession;
  readonly promptQueue: Queue.Queue<PromptQueueItem>;
  readonly pendingPromptAcceptances: Set<Deferred.Deferred<void, ProviderAdapterRequestError>>;
  readonly query: ClaudeQueryRuntime;
  readonly spawnedProcess: SpawnedProcess | undefined;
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

export function rememberMonitorTool(context: ClaudeSessionContext, id: string, name: string): void {
  if (name !== "Monitor") return;
  // A task start can follow the tool result, after inFlightTools has removed it.
  // Keep a bounded identity cache across turns for that later SDK message.
  context.monitorToolUseIds.add(id);
  if (context.monitorToolUseIds.size > 256) {
    const oldest = context.monitorToolUseIds.values().next().value;
    if (oldest !== undefined) context.monitorToolUseIds.delete(oldest);
  }
}

export function clearTrackedBackgroundTask(context: ClaudeSessionContext, taskId: string): void {
  context.activeBackgroundTaskIds.delete(taskId);
  context.activeBackgroundTaskStartedAtMs.delete(taskId);
  context.activeBackgroundTaskDescriptions.delete(taskId);
  context.activeMonitorTaskIds.delete(taskId);
  context.seenInBackgroundTaskRoster.delete(taskId);
  context.subagentTasks.delete(taskId);
}

export function clearAllTrackedBackgroundTasks(context: ClaudeSessionContext): void {
  context.activeBackgroundTaskIds.clear();
  context.activeBackgroundTaskStartedAtMs.clear();
  context.activeBackgroundTaskDescriptions.clear();
  context.activeMonitorTaskIds.clear();
  context.seenInBackgroundTaskRoster.clear();
  context.subagentTasks.clear();
}

export interface ClaudeQueryRuntime extends AsyncIterable<SDKMessage> {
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
  readonly spawnClaudeCodeProcess?: NonNullable<ClaudeQueryOptions["spawnClaudeCodeProcess"]>;
  readonly createMcpProxy?: typeof createClaudeMcpSdkProxy;
  readonly forkSession?: typeof forkClaudeSession;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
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

export interface ParsedClaudeTaskNotification {
  readonly taskId: string;
  readonly status?: string;
  readonly summary?: string;
  readonly event?: string;
  readonly result?: string;
}
