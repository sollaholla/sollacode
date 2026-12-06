import {
  ApprovalRequestId,
  EventId,
  RuntimeItemId,
  RuntimeRequestId,
  RuntimeTaskId,
  TurnId,
  type CanonicalRequestType,
  type ProviderApprovalDecision,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderRuntimeEventBase,
  type ProviderSession,
  type ProviderUserInputAnswers,
  type ThreadId,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import { parseAntigravityTranscriptThought } from "@t3tools/shared/antigravityTools";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { collaborationModePrompt } from "../collaborationMode.ts";
import { makeProposedPlanCapture } from "../proposedPlanBlocks.ts";
import { ProviderAdapterRequestError } from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import {
  ANTIGRAVITY_AUTH_CONTINUATION_PROMPT,
  ANTIGRAVITY_AUTH_RETRY_MAX_ATTEMPTS,
  ANTIGRAVITY_EFFORT_LEVELS,
  acpUsageTotalTokens,
  antigravityAcpModeForTurn,
  antigravityAcpTurnUsage,
  antigravityAuthExhaustedMessage,
  antigravityAuthRetryDelayMs,
  buildAntigravityAcpArgs,
  buildAntigravityElicitationContent,
  ANTIGRAVITY_NETWORK_ERROR_MESSAGE,
  classifyAntigravityAssistantChunk,
  findAcpConfigOption,
  isAntigravityUnauthenticatedErrorText,
  normalizeAntigravityAcpToolCall,
  parseAntigravityAcpConfigOptions,
  parseAntigravityAcpLine,
  parseAntigravityAcpPromptUsage,
  parseAntigravityAcpSessionMetadata,
  parseAntigravityAcpToolCallUpdate,
  parseAntigravityElicitationRequest,
  parseAntigravityPermissionRequest,
  selectAntigravityPermissionOptionId,
  splitAntigravityAcpModel,
  sumAntigravityAcpUsage,
  type AntigravityAcpConfigOption,
  type AntigravityAcpToolCallUpdate,
  type AntigravityAcpUsage,
} from "../antigravityAcp.ts";
import { providerOverloadRetryReason } from "../providerOverloadRetry.ts";
import {
  antigravityLivenessHeartbeatTask,
  antigravityNativeTaskId,
  antigravitySubagentTaskId,
  antigravityTaskTypeForKind,
  antigravityToolTaskId,
  cleanAntigravityResultContent,
  describeAntigravityBackgroundTool,
  extractSubagentConversationId,
  isAntigravitySubagentConversationId,
  matchDescendantCommandProcessGroup,
  parseAntigravityParentTranscriptEvent,
  parseAntigravitySubagentTranscriptLine,
  summarizeAntigravityBackgroundTaskOutcome,
  summarizeAntigravitySubagentResult,
  type AntigravityBackgroundTaskKind,
  type AntigravityBackgroundTaskType,
} from "../antigravityBackgroundTasks.ts";
import {
  ANTIGRAVITY_DRIVER_KIND,
  ANTIGRAVITY_THINKING_MAX_CHARS,
  antigravityContextWindowTokens,
  antigravityThinkingEvent,
} from "../antigravityRuntime.ts";
import {
  antigravityLiveOutputIntervalMillis,
  antigravityTaskLogPath,
  antigravityTranscriptEnd,
  antigravityTranscriptPath,
  readAntigravityTaskLogTail,
  readAntigravityTranscriptLines,
  type AntigravityTranscriptCursor,
} from "../antigravityLiveOutput.ts";
import { withSollaThreadTag } from "../sollaThreadTag.ts";

/** Process-level launch options fixed when spawning `agy acp --stdio`. */
interface ProcessLaunchConfig {
  readonly skipPermissions: boolean;
  readonly cwd: string;
}

function sameLaunchConfig(a: ProcessLaunchConfig, b: ProcessLaunchConfig): boolean {
  return a.skipPermissions === b.skipPermissions && a.cwd === b.cwd;
}

interface TrackedToolCall {
  readonly toolCallId: string;
  readonly itemId: RuntimeItemId;
  readonly turnId: TurnId;
  readonly startedAtMillis: number;
  readonly backgroundKind: AntigravityBackgroundTaskKind | null;
  readonly backgroundDescription: string;
  readonly commandLine?: string;
  merged: AntigravityAcpToolCallUpdate;
  stepIndex: number | null;
  runningCommandRow?: Extract<ProviderRuntimeEvent, { readonly type: "item.updated" }>;
  logSize: bigint | null;
  tail: string;
  publishedAtMillis: number;
  backgrounded: boolean;
  terminal: boolean;
}

interface TrackedBackgroundTask {
  readonly taskId: string;
  readonly kind: AntigravityBackgroundTaskKind;
  readonly taskType: AntigravityBackgroundTaskType;
  title: string;
  status: "running" | "completed" | "failed" | "stopped";
  readonly startedAtMillis: number;
  toolCallId?: string;
  nativeTaskId?: string;
  stepIndex: number | null;
  commandLine?: string;
  subagentConversationId?: string;
  subagentTranscriptCursor?: AntigravityTranscriptCursor;
  subagentAwaitingWakeup?: boolean;
  subagentRepliedToCaller?: boolean;
  /** Latest full reply observed in the subagent's own transcript; cleared upon completion. */
  pendingSubagentReplyOutput?: string;
  toolUses: number;
  totalTokens: number;
  lastToolName?: string;
  summary?: string;
  logSize: bigint | null;
  tail: string;
  publishedAtMillis: number;
}

interface PendingSubagentSpawn {
  readonly toolCallId: string;
  readonly title: string;
  readonly startedAtMillis: number;
}

interface PendingApproval {
  readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
  readonly requestType: CanonicalRequestType;
}

interface ActiveTurn {
  readonly id: TurnId;
  model: string | undefined;
  /** True when opened automatically for a post-turn background wakeup. */
  synthetic: boolean;
  promptsInFlight: number;
  readonly allPromptsDone: Deferred.Deferred<void>;
  readonly interruptedDeferred: Deferred.Deferred<void>;
  readonly publishedToolSignatures: Map<string, string>;
  activeAssistantItemId: RuntimeItemId | undefined;
  assistantSegmentIndex: number;
  /** Short tentative buffer while checking for a native CLI warning in assistant text. */
  assistantWarningBuffer: string;
  /** True while suppressing a confirmed `UNAUTHENTICATED (code 401)` assistant error segment from the timeline. */
  suppressingAuthErrorSegment: boolean;
  /** Captured transient 401 auth failure on the current attempt, if any. */
  transientAuthFailure: string | null;
  /** True while backing off and respawning `agy acp` to recover from a transient 401 auth failure. */
  authRecoveryInFlight: boolean;
  /** Most recent prompt blocks sent on this turn, used if a zero-progress retry needs to replay. */
  latestPromptBlocks: ReadonlyArray<Record<string, unknown>> | undefined;
  streamThinkingSeen: boolean;
  streamThinkingSegmentIndex: number;
  streamThinkingText: string;
  streamThinkingPublished: string;
  readonly startedAtMillis: number;
  accumulatedUsage: AntigravityAcpUsage | null;
  lastPromptUsage: AntigravityAcpUsage | null;
  transcriptUsage: AntigravityAcpUsage | null;
  lastTranscriptStepUsage: AntigravityAcpUsage | null;
  lastStopReason: string | undefined;
  lastError: ProviderAdapterRequestError | undefined;
  assistantUsageError: string | null;
  /**
   * agy's "network issue" notice, held back from the transcript. Settling with
   * it fails the turn as a retryable upstream failure; text after it means the
   * CLI carried on, and the notice is dropped.
   */
  assistantNetworkError: string | null;
  textReceived: boolean;
  /** True only when assistant text arrived after the most recent thought/tool step. */
  textSinceLastTool: boolean;
  /** Number of non-backgrounded tool calls opened in this turn. */
  toolCallsSeen: number;
  /** Latched once `transcript_full.jsonl` records a final `PLANNER_RESPONSE` with no tool calls for this turn. */
  plannerEndObserved: boolean;
  /** Latched once a synthetic reactive turn observes its first triggering `SYSTEM_MESSAGE` in the transcript. */
  sawReactiveTriggerSystemMessage: boolean;
  /** Monotonic transcript step indices captured from the last settled turn boundary. */
  baselineToolActivityStep: number;
  baselineSystemMessageStep: number;
  baselinePlannerEndStep: number;
  sawServerActivity: boolean;
  interrupted: boolean;
  settled: boolean;
  /** Last headless permission-check denial observed in this turn without a subsequent reply. */
  lastPermissionError: string | null;
}

interface LiveProcess {
  readonly config: ProcessLaunchConfig;
  readonly scope: Scope.Closeable;
  readonly pid: number | undefined;
  readonly stdinQueue: Queue.Queue<string, Cause.Done>;
  readonly waitForExit: Effect.Effect<void>;
  readonly closedDone: Deferred.Deferred<void>;
  readonly pendingRpc: Map<
    number,
    {
      readonly method: string;
      readonly deferred: Deferred.Deferred<unknown, ProviderAdapterRequestError>;
    }
  >;
  readonly inFlightToolCalls: Map<string, TrackedToolCall>;
  readonly backgroundTasks: Map<string, TrackedBackgroundTask>;
  readonly taskIdByToolCallId: Map<string, string>;
  readonly taskIdByNativeTaskId: Map<string, string>;
  readonly pendingSubagentSpawns: Array<PendingSubagentSpawn>;
  readonly pendingSubagentRevivals: Map<
    string,
    {
      readonly conversationId: string;
      readonly cursor: AntigravityTranscriptCursor;
    }
  >;
  readonly thoughtSteps: Set<number>;
  readonly usageRecordedTranscriptSteps: Set<number>;
  readonly transcript: {
    conversation: string | undefined;
    cursor: AntigravityTranscriptCursor;
    seeded: boolean;
  };
  nextRpcId: number;
  sessionId: string | undefined;
  configOptions: ReadonlyArray<AntigravityAcpConfigOption>;
  availableModelIds: ReadonlySet<string>;
  currentModelId: string | undefined;
  availableModeIds: ReadonlySet<string>;
  currentModeId: string | undefined;
  supervisorFiber: Fiber.Fiber<void> | undefined;
  closeFiber: Fiber.Fiber<void> | undefined;
  pollerFiber: Fiber.Fiber<void> | undefined;
  /** When a running background task last vouched for this process; see `antigravityLivenessHeartbeatTask`. */
  livenessHeartbeatAtMillis: number;
  reactiveSettleFiber: Fiber.Fiber<void> | undefined;
  /** Monotonic epoch incremented on every reactive settle schedule or cancel to reject stale timer wakeups. */
  reactiveSettleEpoch: number;
  /** Monotonic transcript step watermarks used to distinguish current reactive steps from prior settled turns. */
  lastTranscriptToolActivityStep: number;
  lastTranscriptSystemMessageStep: number;
  lastTranscriptPlannerEndStep: number;
  settledTranscriptToolActivityStep: number;
  settledTranscriptSystemMessageStep: number;
  settledTranscriptPlannerEndStep: number;
  activeTurn: ActiveTurn | undefined;
  /** Turn that initiated this process spawn, used to cancel in-flight handshakes if that turn is interrupted. */
  ownerTurn: ActiveTurn | undefined;
  stderr: string;
  closing: boolean;
  closed: boolean;
}

/** How often task logs, parent transcript events, and subagent transcripts are checked. */
const LIVE_OUTPUT_POLL = Duration.seconds(1);
/** How long an idle persistent process gets to exit cleanly after stdin closes. */
const GRACEFUL_CLOSE_TIMEOUT = Duration.seconds(1);
/** How long `interruptTurn` waits for `session/cancel` to unwind in-process before killing the child. */
const CANCEL_GRACE_TIMEOUT = Duration.millis(1_200);
/** Bounded wait for `session/close` during `stopSession`. */
const SESSION_CLOSE_TIMEOUT = Duration.millis(500);
/** Republish streamed thinking once it has grown this much. */
const STREAM_THINKING_PROGRESS_CHARS = 1_000;
/** Settle delay after `usage_update` on a reactive wakeup turn once assistant text arrived since the last tool/thought. */
const REACTIVE_SETTLE_AFTER_USAGE = Duration.millis(800);
/**
 * Fallback settle delay on a reactive wakeup turn if no `usage_update` or
 * transcript `PLANNER_RESPONSE` arrives after text. Long enough that brief
 * pre-tool commentary followed by large tool-call argument generation is not
 * cut in half.
 */
const REACTIVE_SETTLE_AFTER_TEXT = Duration.seconds(5);
/** Settle delay on a reactive wakeup turn after `transcript_full.jsonl` records a final `PLANNER_RESPONSE` with no tool calls. */
const REACTIVE_SETTLE_AFTER_PLANNER_END = Duration.millis(600);
/**
 * Safety-net settle delay on a reactive wakeup turn opened when a background
 * task or subagent completes and AGY begins thinking silently before emitting
 * its first ACP thought, tool call, or text chunk.
 */
const REACTIVE_SETTLE_AFTER_WAKEUP = Duration.seconds(90);
/**
 * Safety-net settle delay on a reactive wakeup turn that ran tools or thoughts
 * without assistant text or a transcript turn-end record. Kept long enough that
 * extended server-side thinking between tool calls never shatters one
 * continuous reactive turn into repeated short "Worked for ..." folds.
 */
const REACTIVE_SETTLE_TOOLS_ONLY = Duration.minutes(3);

const encodeString = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const isAdapterRequestError = Schema.is(ProviderAdapterRequestError);
const TASK_LOG_NAME_PATTERN = /^task-(\d+)\.log$/;

interface PendingUserInput {
  readonly answers: Deferred.Deferred<ProviderUserInputAnswers | null>;
}

interface SessionContext {
  session: ProviderSession;
  readonly admissionLock: Semaphore.Semaphore;
  readonly pendingApprovals: Map<ApprovalRequestId, PendingApproval>;
  readonly pendingUserInputs: Map<ApprovalRequestId, PendingUserInput>;
  readonly claimedTaskLogs: Set<string>;
  /** Subagent titles remembered across ACP process respawns within the same session. */
  readonly knownSubagentTitles: Map<string, string>;
  /** Processes still running ACP startup/configuration so `stopSession` or `interruptTurn` can abort them immediately. */
  readonly startingProcesses: Set<LiveProcess>;
  process?: LiveProcess | undefined;
  active?: ActiveTurn | undefined;
  /** Cumulative tokens processed across completed prompts in this conversation. */
  settledTokens: number;
  /** Latest live context-window reading reported by `usage_update`. */
  lastContextWindow: { readonly used: number; readonly max?: number } | null;
  effort?: string | undefined;
  /** Consecutive transient 401 auth retries used since the last successful turn; resets to 0 on success. */
  consecutiveAuthFailureCount: number;
}

function conversationId(cursor: unknown): string | undefined {
  return Predicate.isObject(cursor) &&
    typeof cursor.conversationId === "string" &&
    cursor.conversationId.trim()
    ? cursor.conversationId
    : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function countRunningBackgroundTasks(proc: LiveProcess | undefined): number {
  if (!proc || proc.closed) return 0;
  let count = 0;
  for (const task of proc.backgroundTasks.values()) {
    if (task.status === "running") count += 1;
  }
  return count;
}

/**
 * Keeps one persistent `agy acp --stdio` process per session across turns,
 * switching model, effort, and mode in-session, steering active turns via
 * concurrent `session/prompt`, cancelling turns in-process via `session/cancel`,
 * tracking background commands/timers/workflows/subagents via `task.*` events,
 * and surfacing reactive post-turn background wakeups as synthetic turns.
 */
export const makeAntigravityAdapter = Effect.fn("makeAntigravityAdapter")(function* (config: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  /** Where the server persisted this turn's image attachments. */
  readonly attachmentsDir?: string;
  /** Override exponential backoff delay (ms) for transient 401 auth retries (primarily for tests). */
  readonly authRetryDelayMs?: (attempt: number) => number;
  /** Override max consecutive transient 401 auth retries before failing (resets on success). */
  readonly maxAuthRetryAttempts?: number;
  /** Override live-output transcript poll interval in ms (primarily for deterministic tests). */
  readonly liveOutputPollIntervalMs?: number;
  /** Override planner-end reactive settle delay in ms (primarily for deterministic tests). */
  readonly reactiveSettleAfterPlannerEndMs?: number;
  /** Optional hook invoked after each live-output poll pass completes (primarily for tests). */
  readonly onPollComplete?: () => void;
}) {
  const authRetryDelayMs = config.authRetryDelayMs ?? antigravityAuthRetryDelayMs;
  const liveOutputPollDuration =
    config.liveOutputPollIntervalMs !== undefined
      ? Duration.millis(Math.max(1, Math.trunc(config.liveOutputPollIntervalMs)))
      : LIVE_OUTPUT_POLL;
  const reactiveSettleAfterPlannerEndDuration =
    config.reactiveSettleAfterPlannerEndMs !== undefined
      ? Duration.millis(Math.max(1, Math.trunc(config.reactiveSettleAfterPlannerEndMs)))
      : REACTIVE_SETTLE_AFTER_PLANNER_END;
  const rawMaxAuthRetryAttempts =
    config.maxAuthRetryAttempts ?? ANTIGRAVITY_AUTH_RETRY_MAX_ATTEMPTS;
  const maxAuthRetryAttempts = Number.isFinite(rawMaxAuthRetryAttempts)
    ? Math.max(0, Math.trunc(rawMaxAuthRetryAttempts))
    : ANTIGRAVITY_AUTH_RETRY_MAX_ATTEMPTS;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcessPlatform;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const agyHome = config.environment.HOME ?? config.environment.USERPROFILE;
  const scope = yield* Effect.scope;
  const events = yield* Effect.acquireRelease(
    PubSub.unbounded<ProviderRuntimeEvent>(),
    PubSub.shutdown,
  );
  const sessions = new Map<ThreadId, SessionContext>();
  const isContextLive = (context: SessionContext): boolean =>
    sessions.get(context.session.threadId) === context;
  let sequence = 0;
  const now = () => DateTime.formatIso(DateTime.nowUnsafe());
  const base = (threadId: ThreadId, turnId?: TurnId): ProviderRuntimeEventBase => ({
    eventId: EventId.make(`antigravity:${config.instanceId}:${now()}:${++sequence}`),
    provider: ANTIGRAVITY_DRIVER_KIND,
    providerInstanceId: config.instanceId,
    threadId,
    createdAt: now(),
    ...(turnId ? { turnId } : {}),
  });
  // Plan mode asks AGY for a `<proposed_plan>` block (see sendTurn); this
  // turns it into a plan the person can implement.
  const captureProposedPlans = makeProposedPlanCapture();
  const emit = (event: ProviderRuntimeEvent): void => {
    PubSub.publishUnsafe(events, event);
    for (const planEvent of captureProposedPlans(event)) PubSub.publishUnsafe(events, planEvent);
  };
  const error = (method: string, detail: string) =>
    new ProviderAdapterRequestError({
      provider: ANTIGRAVITY_DRIVER_KIND,
      method,
      detail,
    });
  const unsupported = (method: string) =>
    Effect.fail(error(method, `Antigravity ACP mode does not support ${method}.`));

  const hasPendingInteractions = (context: SessionContext): boolean =>
    context.pendingApprovals.size > 0 || context.pendingUserInputs.size > 0;

  const cancelPendingApprovals = (context: SessionContext): Effect.Effect<void> =>
    Effect.all(
      [
        Effect.forEach(
          [...context.pendingApprovals.values()],
          (pending) => Deferred.succeed(pending.decision, "cancel").pipe(Effect.ignore),
          { discard: true },
        ),
        Effect.forEach(
          [...context.pendingUserInputs.values()],
          (pending) => Deferred.succeed(pending.answers, null).pipe(Effect.ignore),
          { discard: true },
        ),
      ],
      { discard: true },
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          context.pendingApprovals.clear();
          context.pendingUserInputs.clear();
        }),
      ),
    );

  const failPendingRpcs = (proc: LiveProcess, failure: ProviderAdapterRequestError): void => {
    for (const entry of proc.pendingRpc.values()) {
      Deferred.doneUnsafe(entry.deferred, Exit.fail(failure));
    }
    proc.pendingRpc.clear();
  };

  const cancelReactiveSettle = (proc: LiveProcess): Effect.Effect<void> =>
    Effect.gen(function* () {
      proc.reactiveSettleEpoch += 1;
      const fiber = proc.reactiveSettleFiber;
      proc.reactiveSettleFiber = undefined;
      if (fiber) {
        yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
      }
    });

  const stopSessionPoller = (proc: LiveProcess): Effect.Effect<void> =>
    Effect.gen(function* () {
      const fiber = proc.pollerFiber;
      proc.pollerFiber = undefined;
      if (fiber) {
        yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
      }
    });

  const hasLiveActiveTurn = (context: SessionContext, proc: LiveProcess): boolean =>
    (proc.activeTurn !== undefined && !proc.activeTurn.settled && !proc.activeTurn.interrupted) ||
    (context.active !== undefined && !context.active.settled && !context.active.interrupted);

  const maybeStopIdlePoller = (proc: LiveProcess): Effect.Effect<void> =>
    !proc.activeTurn && countRunningBackgroundTasks(proc) === 0
      ? stopSessionPoller(proc)
      : Effect.void;

  const emitAssistantDelta = (context: SessionContext, turn: ActiveTurn, text: string): void => {
    if (text.length === 0) return;
    // If Gemini is speaking while a command/workflow tool is still open,
    // AGY has backgrounded that tool.
    const proc = context.process;
    if (proc) {
      promoteInFlightBackgroundableTools(context, proc);
    }
    flushStreamThinking(context, turn, { force: true, advanceSegment: true });
    turn.textReceived = true;
    turn.textSinceLastTool = true;
    turn.lastPermissionError = null;
    if (!turn.activeAssistantItemId) {
      turn.activeAssistantItemId = RuntimeItemId.make(
        `${turn.id}:assistant:${turn.assistantSegmentIndex++}`,
      );
    }
    emit({
      ...base(context.session.threadId, turn.id),
      itemId: turn.activeAssistantItemId,
      type: "content.delta",
      payload: {
        streamKind: "assistant_text",
        delta: text,
      },
    });
  };

  const flushPendingAssistantWarning = (context: SessionContext, turn: ActiveTurn): void => {
    if (turn.assistantWarningBuffer.length === 0) return;
    const buffered = turn.assistantWarningBuffer;
    turn.assistantWarningBuffer = "";
    if (!turn.suppressingAuthErrorSegment) {
      emitAssistantDelta(context, turn, buffered);
    }
  };

  const closeActiveAssistantSegment = (context: SessionContext, turn: ActiveTurn): void => {
    flushPendingAssistantWarning(context, turn);
    turn.suppressingAuthErrorSegment = false;
    const itemId = turn.activeAssistantItemId;
    if (!itemId) return;
    turn.activeAssistantItemId = undefined;
    emit({
      ...base(context.session.threadId, turn.id),
      itemId,
      type: "item.completed",
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });
  };

  const flushStreamThinking = (
    context: SessionContext,
    turn: ActiveTurn,
    options?: { readonly force?: boolean; readonly advanceSegment?: boolean },
  ): void => {
    const trimmed = turn.streamThinkingText.trim();
    if (trimmed.length === 0) {
      if (options?.advanceSegment) {
        turn.streamThinkingText = "";
        turn.streamThinkingPublished = "";
      }
      return;
    }
    const grown =
      trimmed.length - turn.streamThinkingPublished.length >= STREAM_THINKING_PROGRESS_CHARS;
    if ((options?.force || grown) && trimmed !== turn.streamThinkingPublished) {
      turn.streamThinkingPublished = trimmed;
      emit({
        ...base(context.session.threadId, turn.id),
        itemId: RuntimeItemId.make(`${turn.id}:thought:${turn.streamThinkingSegmentIndex}`),
        type: "item.updated",
        payload: {
          itemType: "reasoning",
          status: "inProgress",
          detail: trimmed.slice(0, ANTIGRAVITY_THINKING_MAX_CHARS),
          folded: true,
        },
      });
    }
    if (options?.advanceSegment) {
      turn.streamThinkingSegmentIndex += 1;
      turn.streamThinkingText = "";
      turn.streamThinkingPublished = "";
    }
  };

  const emitContextUsageSnapshot = (
    context: SessionContext,
    turn: ActiveTurn,
    input: {
      readonly usedTokens: number;
      readonly maxTokens?: number;
      readonly breakdown?: AntigravityAcpUsage | null;
    },
  ): void => {
    if (input.usedTokens <= 0) return;
    const maxTokens =
      input.maxTokens !== undefined && input.maxTokens > 0
        ? input.maxTokens
        : antigravityContextWindowTokens(turn.model);
    const totalProcessedTokens = context.settledTokens;
    const breakdown = input.breakdown;
    const snapshot: ThreadTokenUsageSnapshot = {
      usedTokens: input.usedTokens,
      ...(totalProcessedTokens > input.usedTokens ? { totalProcessedTokens } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(breakdown
        ? {
            inputTokens: breakdown.inputTokens,
            cachedInputTokens: breakdown.cacheReadTokens,
            outputTokens: breakdown.outputTokens,
            reasoningOutputTokens: breakdown.thinkingTokens,
            lastInputTokens: breakdown.inputTokens,
            lastCachedInputTokens: breakdown.cacheReadTokens,
            lastOutputTokens: breakdown.outputTokens,
            lastReasoningOutputTokens: breakdown.thinkingTokens,
          }
        : {}),
      lastUsedTokens: input.usedTokens,
    };
    emit({
      ...base(context.session.threadId, turn.id),
      type: "thread.token-usage.updated",
      payload: { usage: snapshot },
    });
  };

  const announceBackgroundTaskStarted = (
    context: SessionContext,
    proc: LiveProcess,
    task: TrackedBackgroundTask,
    turnId?: TurnId,
  ): void => {
    emit({
      ...base(context.session.threadId, turnId ?? proc.activeTurn?.id),
      type: "task.started",
      payload: {
        taskId: RuntimeTaskId.make(task.taskId),
        description: task.title,
        taskType: task.taskType,
      },
    });
  };

  const emitBackgroundTaskProgress = (
    context: SessionContext,
    proc: LiveProcess,
    task: TrackedBackgroundTask,
    nowMillis: number,
    options?: {
      readonly output?: string | undefined;
      readonly outputFormat?: "markdown" | "plain" | undefined;
    },
  ): void => {
    if (task.status !== "running") return;
    emit({
      ...base(context.session.threadId, proc.activeTurn?.id),
      type: "task.progress",
      payload: {
        taskId: RuntimeTaskId.make(task.taskId),
        title: task.title,
        description: task.title,
        ...(task.summary ? { summary: task.summary } : {}),
        ...(options?.output?.trim() ? { output: options.output.trim() } : {}),
        ...(options?.outputFormat ? { outputFormat: options.outputFormat } : {}),
        ...(task.lastToolName ? { lastToolName: task.lastToolName } : {}),
        ...(task.kind === "subagent"
          ? {
              usage: {
                tool_uses: task.toolUses,
                ...(task.totalTokens > 0 ? { total_tokens: task.totalTokens } : {}),
                duration_ms: Math.max(0, nowMillis - task.startedAtMillis),
              },
            }
          : {}),
      },
    });
  };

  const completeBackgroundTask = (
    context: SessionContext,
    proc: LiveProcess,
    task: TrackedBackgroundTask,
    outcome: {
      readonly status: "completed" | "failed" | "stopped";
      readonly summary?: string | undefined;
      readonly output?: string | undefined;
      readonly outputFormat?: "markdown" | "plain" | undefined;
    },
  ): void => {
    if (task.status !== "running") return;
    task.status = outcome.status;
    const pendingReply = task.pendingSubagentReplyOutput;
    delete task.pendingSubagentReplyOutput;
    if (outcome.summary?.trim()) {
      task.summary = outcome.summary.trim();
    }
    const trimmedOutput = (outcome.output ?? pendingReply)?.trim();
    const outputFormat = outcome.outputFormat ?? (task.kind === "subagent" ? "markdown" : "plain");
    const nowMillis = DateTime.toEpochMillis(DateTime.nowUnsafe());
    emit({
      ...base(context.session.threadId, proc.activeTurn?.id),
      type: "task.completed",
      payload: {
        taskId: RuntimeTaskId.make(task.taskId),
        status: outcome.status,
        title: task.title,
        ...(task.summary ? { summary: task.summary } : {}),
        ...(trimmedOutput ? { output: trimmedOutput, outputFormat } : {}),
        ...(task.kind === "subagent" && (task.toolUses > 0 || task.totalTokens > 0)
          ? {
              usage: {
                tool_uses: task.toolUses,
                ...(task.totalTokens > 0 ? { total_tokens: task.totalTokens } : {}),
                duration_ms: Math.max(0, nowMillis - task.startedAtMillis),
              },
            }
          : {}),
      },
    });
  };

  const stopAllRunningBackgroundTasks = (
    context: SessionContext,
    proc: LiveProcess,
    summary: string,
  ): void => {
    for (const task of proc.backgroundTasks.values()) {
      if (task.status === "running") {
        completeBackgroundTask(context, proc, task, { status: "stopped", summary });
      }
    }
  };

  const promoteToolCallToBackgroundTask = (
    context: SessionContext,
    proc: LiveProcess,
    tracked: TrackedToolCall,
    options?: {
      readonly nativeTaskId?: string | undefined;
      readonly stepIndex?: number | null | undefined;
      readonly description?: string | undefined;
    },
  ): TrackedBackgroundTask | undefined => {
    if (tracked.terminal) return undefined;
    const existingTaskId = proc.taskIdByToolCallId.get(tracked.toolCallId);
    if (existingTaskId) {
      const existing = proc.backgroundTasks.get(existingTaskId);
      if (existing) {
        if (options?.nativeTaskId && !existing.nativeTaskId) {
          existing.nativeTaskId = options.nativeTaskId;
          proc.taskIdByNativeTaskId.set(options.nativeTaskId, existing.taskId);
        }
        if (options?.stepIndex != null && existing.stepIndex === null) {
          existing.stepIndex = options.stepIndex;
          tracked.stepIndex = options.stepIndex;
        }
        return existing;
      }
    }
    const kind = tracked.backgroundKind;
    if (!kind || kind === "subagent") return undefined;

    tracked.backgrounded = true;
    const stepIndex = options?.stepIndex ?? tracked.stepIndex;
    if (stepIndex !== null) {
      tracked.stepIndex = stepIndex;
    }
    const taskId = antigravityToolTaskId(tracked.toolCallId);
    const task: TrackedBackgroundTask = {
      taskId,
      kind,
      taskType: antigravityTaskTypeForKind(kind),
      title: tracked.backgroundDescription || options?.description || "Background task",
      status: "running",
      startedAtMillis: tracked.startedAtMillis,
      toolCallId: tracked.toolCallId,
      ...(options?.nativeTaskId ? { nativeTaskId: options.nativeTaskId } : {}),
      stepIndex,
      ...(tracked.commandLine ? { commandLine: tracked.commandLine } : {}),
      toolUses: 0,
      totalTokens: 0,
      logSize: tracked.logSize,
      tail: tracked.tail,
      publishedAtMillis: tracked.publishedAtMillis,
    };
    proc.backgroundTasks.set(taskId, task);
    proc.taskIdByToolCallId.set(tracked.toolCallId, taskId);
    if (options?.nativeTaskId) {
      proc.taskIdByNativeTaskId.set(options.nativeTaskId, taskId);
    }
    announceBackgroundTaskStarted(context, proc, task, tracked.turnId);
    return task;
  };

  const promoteInFlightBackgroundableTools = (
    context: SessionContext,
    proc: LiveProcess,
    excludeToolCallId?: string,
  ): void => {
    for (const tracked of proc.inFlightToolCalls.values()) {
      if (tracked.toolCallId === excludeToolCallId) continue;
      if (tracked.terminal || tracked.backgrounded) continue;
      if (
        tracked.backgroundKind === "command" ||
        tracked.backgroundKind === "schedule" ||
        tracked.backgroundKind === "workflow"
      ) {
        promoteToolCallToBackgroundTask(context, proc, tracked);
      }
    }
  };

  const startOrReviveSubagentTask = (
    context: SessionContext,
    proc: LiveProcess,
    input: {
      readonly conversationId: string;
      readonly title?: string | undefined;
      readonly startedAtMillis?: number | undefined;
      readonly initialCursor?: AntigravityTranscriptCursor | undefined;
    },
  ): TrackedBackgroundTask => {
    if (input.title) {
      context.knownSubagentTitles.set(input.conversationId, input.title);
    }
    const taskId = antigravitySubagentTaskId(input.conversationId);
    const existing = proc.backgroundTasks.get(taskId);
    if (existing) {
      if (existing.status !== "running") {
        existing.status = "running";
        existing.subagentAwaitingWakeup = true;
        existing.subagentRepliedToCaller = false;
        if (input.title) existing.title = input.title;
        announceBackgroundTaskStarted(context, proc, existing);
      }
      return existing;
    }
    const task: TrackedBackgroundTask = {
      taskId,
      kind: "subagent",
      taskType: "local_agent",
      title: input.title ?? context.knownSubagentTitles.get(input.conversationId) ?? "Sub-agent",
      status: "running",
      startedAtMillis: input.startedAtMillis ?? DateTime.toEpochMillis(DateTime.nowUnsafe()),
      stepIndex: null,
      subagentConversationId: input.conversationId,
      subagentTranscriptCursor: input.initialCursor ?? { offset: 0n, skippingLine: false },
      subagentRepliedToCaller: false,
      toolUses: 0,
      totalTokens: 0,
      logSize: null,
      tail: "",
      publishedAtMillis: 0,
    };
    proc.backgroundTasks.set(taskId, task);
    announceBackgroundTaskStarted(context, proc, task);
    return task;
  };

  const drainSubagentTranscript = (
    context: SessionContext,
    proc: LiveProcess,
    task: TrackedBackgroundTask,
    nowMillis: number,
    options?: {
      readonly emitUpdates?: boolean;
      readonly allowComplete?: boolean;
      readonly settlingTurn?: boolean;
    },
  ): Effect.Effect<{ readonly completedNaturally: boolean }> =>
    Effect.gen(function* () {
      if (!agyHome || task.kind !== "subagent" || !task.subagentConversationId) {
        return { completedNaturally: false };
      }
      const subPath = antigravityTranscriptPath(path, {
        home: agyHome,
        conversationId: task.subagentConversationId,
      });
      if (subPath === null) return { completedNaturally: false };
      const parentConversation = proc.sessionId ?? conversationId(context.session.resumeCursor);
      const cursor = task.subagentTranscriptCursor ?? { offset: 0n, skippingLine: false };
      const read = yield* readAntigravityTranscriptLines(subPath, cursor);
      task.subagentTranscriptCursor = read.cursor;
      let changed = false;
      let subagentCompleted = false;
      for (const line of read.lines) {
        const delta = parseAntigravitySubagentTranscriptLine(line);
        if (!delta) continue;
        if (delta.woken) {
          const isRevivalWakeup =
            delta.stepIndex !== 0 &&
            (!parentConversation ||
              !delta.wokenBySender ||
              delta.wokenBySender === parentConversation);
          if (task.subagentAwaitingWakeup) {
            if (isRevivalWakeup) {
              task.subagentAwaitingWakeup = false;
              task.subagentRepliedToCaller = false;
              delete task.pendingSubagentReplyOutput;
              subagentCompleted = false;
            }
          } else {
            task.subagentRepliedToCaller = false;
            delete task.pendingSubagentReplyOutput;
            subagentCompleted = false;
          }
        }
        if (delta.toolUsesDelta > 0) {
          task.toolUses += delta.toolUsesDelta;
          changed = true;
          subagentCompleted = false;
          if (!task.subagentAwaitingWakeup) {
            const repliedToParent = delta.sendMessageRecipients.some(
              (recipient) => !parentConversation || !recipient || recipient === parentConversation,
            );
            task.subagentRepliedToCaller = !delta.hasBackgroundableToolCall && repliedToParent;
          }
        }
        if (delta.tokensDelta > 0) {
          task.totalTokens += delta.tokensDelta;
          changed = true;
        }
        if (
          delta.lastToolName &&
          !task.subagentAwaitingWakeup &&
          delta.lastToolName !== task.lastToolName
        ) {
          task.lastToolName = delta.lastToolName;
          changed = true;
        }
        if (delta.summary && !task.subagentAwaitingWakeup && delta.summary !== task.summary) {
          task.summary = delta.summary;
          changed = true;
        }
        if (delta.replyOutput && !task.subagentAwaitingWakeup) {
          task.pendingSubagentReplyOutput = delta.replyOutput;
        }
        if (delta.plannerEnded && !task.subagentAwaitingWakeup && task.subagentRepliedToCaller) {
          subagentCompleted = true;
        }
      }
      if (options?.emitUpdates === false || proc.closed) {
        return { completedNaturally: false };
      }
      if (options?.allowComplete !== false && subagentCompleted && task.status === "running") {
        const replyOutput = task.pendingSubagentReplyOutput;
        const summary =
          task.summary && task.summary !== "Running send_message"
            ? task.summary
            : ((replyOutput ? summarizeAntigravitySubagentResult(replyOutput) : undefined) ??
              task.summary);
        completeBackgroundTask(context, proc, task, {
          status: "completed",
          summary,
          output: replyOutput,
          outputFormat: "markdown",
        });
        if (!options?.settlingTurn && !hasLiveActiveTurn(context, proc) && !proc.closed) {
          const wakeupTurn = yield* openReactiveTurn(context, proc, {
            source: "wakeup_pending_transcript",
          });
          yield* scheduleReactiveTurnSettle(context, proc, wakeupTurn, "wakeup");
        }
        return { completedNaturally: true };
      } else if (changed && !task.subagentAwaitingWakeup && task.status === "running") {
        emitBackgroundTaskProgress(context, proc, task, nowMillis);
      }
      return { completedNaturally: false };
    }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

  const hasObservedCurrentTurnPlannerEnd = (proc: LiveProcess, turn: ActiveTurn): boolean => {
    const plannerStep = proc.lastTranscriptPlannerEndStep;
    if (
      plannerStep <= turn.baselinePlannerEndStep ||
      plannerStep <= turn.baselineToolActivityStep ||
      plannerStep <= turn.baselineSystemMessageStep ||
      plannerStep <= proc.lastTranscriptSystemMessageStep
    ) {
      return false;
    }
    return turn.toolCallsSeen > 0
      ? proc.lastTranscriptToolActivityStep > turn.baselineToolActivityStep &&
          plannerStep > proc.lastTranscriptToolActivityStep
      : proc.lastTranscriptSystemMessageStep > turn.baselineSystemMessageStep;
  };

  const pollSessionState = (
    context: SessionContext,
    proc: LiveProcess,
    options?: {
      readonly fromReactiveSettle?: boolean;
      readonly settlingTurn?: boolean;
    },
  ): Effect.Effect<{
    readonly sawPlannerToolCalls: boolean;
    readonly completedBackgroundTaskDuringSettle: boolean;
    readonly sawWakeupSystemMessageDuringSettle: boolean;
  }> =>
    Effect.gen(function* () {
      const emptyOutcome = {
        sawPlannerToolCalls: false,
        completedBackgroundTaskDuringSettle: false,
        sawWakeupSystemMessageDuringSettle: false,
      } as const;
      if (proc.closed) return emptyOutcome;
      const conversation = proc.sessionId ?? conversationId(context.session.resumeCursor);
      const nowMillis = yield* Clock.currentTimeMillis;
      let batchSawPlannerToolCalls = false;
      let batchLatchedPlannerEnd = false;
      let batchOpenedWakeupTurn = false;
      let batchCompletedTaskDuringSettle = false;
      let batchSawWakeupSystemMessageDuringSettle = false;

      // 1. Read parent transcript incrementally for fallback thoughts AND
      // background task / subagent lifecycle records.
      if (agyHome && conversation) {
        const transcriptPath = antigravityTranscriptPath(path, {
          home: agyHome,
          conversationId: conversation,
        });
        if (proc.transcript.conversation !== conversation) {
          proc.transcript.conversation = conversation;
          proc.transcript.cursor =
            transcriptPath === null
              ? { offset: 0n, skippingLine: false }
              : yield* antigravityTranscriptEnd(transcriptPath);
          proc.transcript.seeded = true;
          proc.usageRecordedTranscriptSteps.clear();
        }
        if (transcriptPath !== null) {
          const isInitialTranscriptScan = !proc.transcript.seeded;
          const read = yield* readAntigravityTranscriptLines(
            transcriptPath,
            proc.transcript.cursor,
          );
          proc.transcript.cursor = read.cursor;
          let activeTurn = proc.activeTurn;
          const nextSyntheticTranscriptStep = () =>
            Math.max(
              proc.lastTranscriptPlannerEndStep,
              proc.lastTranscriptToolActivityStep,
              proc.lastTranscriptSystemMessageStep,
            ) + 1;
          const recordToolActivityStep = (step: number | null) => {
            const next = step ?? nextSyntheticTranscriptStep();
            if (next > proc.lastTranscriptToolActivityStep) {
              proc.lastTranscriptToolActivityStep = next;
            }
          };
          const recordSystemMessageStep = (step: number | null) => {
            if (!proc.activeTurn) {
              proc.settledTranscriptToolActivityStep = Math.max(
                proc.settledTranscriptToolActivityStep,
                proc.lastTranscriptToolActivityStep,
              );
              proc.settledTranscriptPlannerEndStep = Math.max(
                proc.settledTranscriptPlannerEndStep,
                proc.lastTranscriptPlannerEndStep,
              );
            }
            const next = step ?? nextSyntheticTranscriptStep();
            if (next > proc.lastTranscriptSystemMessageStep) {
              proc.lastTranscriptSystemMessageStep = next;
            }
            if (activeTurn?.synthetic) {
              if (
                !activeTurn.sawReactiveTriggerSystemMessage &&
                next > activeTurn.baselineSystemMessageStep
              ) {
                activeTurn.sawReactiveTriggerSystemMessage = true;
                activeTurn.transcriptUsage = null;
                activeTurn.lastTranscriptStepUsage = null;
              }
              activeTurn.plannerEndObserved = false;
              batchLatchedPlannerEnd = false;
            }
          };

          for (const line of read.lines) {
            if (proc.closed) return emptyOutcome;

            // Fallback thoughts when ACP did not stream `agent_thought_chunk`.
            if (
              activeTurn &&
              !activeTurn.interrupted &&
              !activeTurn.settled &&
              !activeTurn.streamThinkingSeen
            ) {
              const thought = parseAntigravityTranscriptThought(line);
              if (thought !== null && !proc.thoughtSteps.has(thought.stepIndex)) {
                proc.thoughtSteps.add(thought.stepIndex);
                emit(
                  antigravityThinkingEvent(
                    {
                      ...base(context.session.threadId, activeTurn.id),
                      ...(thought.createdAt !== null ? { createdAt: thought.createdAt } : {}),
                    },
                    {
                      stepIndex: thought.stepIndex,
                      text: thought.text.slice(0, ANTIGRAVITY_THINKING_MAX_CHARS),
                    },
                  ),
                );
              }
            }

            // Background task, subagent, and planner-step events from the parent transcript.
            const bgEvent = parseAntigravityParentTranscriptEvent(line);
            if (!bgEvent) continue;

            if (bgEvent.kind === "task_backgrounded") {
              recordToolActivityStep(bgEvent.stepIndex);
              if (proc.taskIdByNativeTaskId.has(bgEvent.nativeTaskId)) continue;
              // Match an in-flight tool call that hasn't been bound to a native task id yet.
              let matchedTool: TrackedToolCall | undefined;
              for (const candidate of proc.inFlightToolCalls.values()) {
                if (candidate.terminal) continue;
                const existingTaskId = proc.taskIdByToolCallId.get(candidate.toolCallId);
                const existingTask = existingTaskId
                  ? proc.backgroundTasks.get(existingTaskId)
                  : undefined;
                if (existingTask?.nativeTaskId) continue;
                if (
                  bgEvent.description &&
                  candidate.commandLine &&
                  bgEvent.description.includes(candidate.commandLine)
                ) {
                  matchedTool = candidate;
                  break;
                }
                if (
                  !matchedTool &&
                  (candidate.backgroundKind === "command" ||
                    candidate.backgroundKind === "schedule" ||
                    candidate.backgroundKind === "workflow")
                ) {
                  matchedTool = candidate;
                }
              }
              if (matchedTool) {
                promoteToolCallToBackgroundTask(context, proc, matchedTool, {
                  nativeTaskId: bgEvent.nativeTaskId,
                  stepIndex: bgEvent.stepIndex,
                  description: bgEvent.description,
                });
              } else {
                const taskId = antigravityNativeTaskId(bgEvent.nativeTaskId);
                const isTimer = Boolean(
                  bgEvent.description && /^Timer:|^Cron:/i.test(bgEvent.description),
                );
                const kind: AntigravityBackgroundTaskKind = isTimer ? "schedule" : "command";
                const task: TrackedBackgroundTask = {
                  taskId,
                  kind,
                  taskType: antigravityTaskTypeForKind(kind),
                  title: bgEvent.description ?? "Background task",
                  status: "running",
                  startedAtMillis: nowMillis,
                  nativeTaskId: bgEvent.nativeTaskId,
                  stepIndex: bgEvent.stepIndex,
                  toolUses: 0,
                  totalTokens: 0,
                  logSize: null,
                  tail: "",
                  publishedAtMillis: 0,
                };
                proc.backgroundTasks.set(taskId, task);
                proc.taskIdByNativeTaskId.set(bgEvent.nativeTaskId, taskId);
                announceBackgroundTaskStarted(context, proc, task);
              }
              continue;
            }

            if (bgEvent.kind === "task_progress") {
              recordSystemMessageStep(bgEvent.stepIndex);
              const taskId = proc.taskIdByNativeTaskId.get(bgEvent.nativeTaskId);
              const task = taskId ? proc.backgroundTasks.get(taskId) : undefined;
              if (task && task.status === "running" && (bgEvent.summary || bgEvent.fullOutput)) {
                if (bgEvent.summary) {
                  task.summary = bgEvent.summary;
                }
                emitBackgroundTaskProgress(context, proc, task, nowMillis, {
                  output: bgEvent.fullOutput,
                  outputFormat: "plain",
                });
              }
              continue;
            }

            if (bgEvent.kind === "task_finished") {
              recordSystemMessageStep(bgEvent.stepIndex);
              const taskId = proc.taskIdByNativeTaskId.get(bgEvent.nativeTaskId);
              const task = taskId ? proc.backgroundTasks.get(taskId) : undefined;
              let completedNaturally = false;
              if (task && task.status === "running") {
                completeBackgroundTask(context, proc, task, {
                  status: bgEvent.failed ? "failed" : "completed",
                  summary: bgEvent.summary,
                  output: bgEvent.fullOutput,
                  outputFormat: "plain",
                });
                completedNaturally = true;
              }
              activeTurn = proc.activeTurn;
              if (completedNaturally && !proc.closed) {
                if (options?.settlingTurn) {
                  batchCompletedTaskDuringSettle = true;
                  batchSawWakeupSystemMessageDuringSettle = true;
                } else if (!isInitialTranscriptScan && !hasLiveActiveTurn(context, proc)) {
                  activeTurn = yield* openReactiveTurn(context, proc, {
                    source: "wakeup_transcript",
                  });
                  batchOpenedWakeupTurn = true;
                }
              }
              continue;
            }

            if (bgEvent.kind === "subagent_created") {
              recordToolActivityStep(bgEvent.stepIndex);
              if (proc.backgroundTasks.has(antigravitySubagentTaskId(bgEvent.conversationId))) {
                continue;
              }
              const pending = proc.pendingSubagentSpawns.shift();
              startOrReviveSubagentTask(context, proc, {
                conversationId: bgEvent.conversationId,
                title: pending?.title,
                startedAtMillis: pending?.startedAtMillis ?? nowMillis,
              });
              continue;
            }

            if (bgEvent.kind === "subagent_message") {
              recordSystemMessageStep(bgEvent.stepIndex);
              const taskId = antigravitySubagentTaskId(bgEvent.conversationId);
              const task = proc.backgroundTasks.get(taskId);
              let completedNaturally = false;
              if (task && task.status === "running") {
                yield* drainSubagentTranscript(context, proc, task, nowMillis, {
                  emitUpdates: false,
                  allowComplete: false,
                });
                // Re-check live state after async transcript I/O in case `stopTask`,
                // `interruptTurn`, or `manage_subagents` stopped the task during the yield.
                if (!proc.closed && task.status === "running") {
                  completeBackgroundTask(context, proc, task, {
                    status: "completed",
                    summary: bgEvent.summary,
                    output: bgEvent.fullOutput,
                    outputFormat: "markdown",
                  });
                  completedNaturally = true;
                }
              }
              activeTurn = proc.activeTurn;
              if (completedNaturally && !proc.closed) {
                if (options?.settlingTurn) {
                  batchCompletedTaskDuringSettle = true;
                  batchSawWakeupSystemMessageDuringSettle = true;
                } else if (!isInitialTranscriptScan && !hasLiveActiveTurn(context, proc)) {
                  activeTurn = yield* openReactiveTurn(context, proc, {
                    source: "wakeup_transcript",
                  });
                  batchOpenedWakeupTurn = true;
                }
              }
              continue;
            }

            if (bgEvent.kind === "system_message") {
              recordSystemMessageStep(bgEvent.stepIndex);
              continue;
            }

            if (bgEvent.kind === "tool_result") {
              recordToolActivityStep(bgEvent.stepIndex);
              continue;
            }

            if (bgEvent.kind === "planner_response") {
              if (options?.settlingTurn) {
                // The settling turn already ran a planner step after any earlier
                // completion in this batch, so it has already accounted for it.
                batchCompletedTaskDuringSettle = false;
                batchSawWakeupSystemMessageDuringSettle = false;
              }
              if (bgEvent.usage !== null) {
                const alreadyRecordedStep =
                  bgEvent.stepIndex !== null &&
                  proc.usageRecordedTranscriptSteps.has(bgEvent.stepIndex);
                if (!alreadyRecordedStep) {
                  const stepCreatedAtMillis =
                    bgEvent.createdAt !== null ? Date.parse(bgEvent.createdAt) : Number.NaN;
                  const baselineStep = activeTurn
                    ? Math.max(
                        activeTurn.baselineToolActivityStep,
                        activeTurn.baselinePlannerEndStep,
                        activeTurn.baselineSystemMessageStep,
                      )
                    : -1;
                  const belongsToActiveTurn =
                    activeTurn !== undefined &&
                    !activeTurn.settled &&
                    (!activeTurn.synthetic ||
                      activeTurn.sawReactiveTriggerSystemMessage ||
                      activeTurn.toolCallsSeen > 0) &&
                    (bgEvent.stepIndex === null || bgEvent.stepIndex > baselineStep) &&
                    (!isInitialTranscriptScan ||
                      (Number.isFinite(stepCreatedAtMillis) &&
                        stepCreatedAtMillis >= activeTurn.startedAtMillis - 5_000));
                  if (bgEvent.stepIndex !== null) {
                    proc.usageRecordedTranscriptSteps.add(bgEvent.stepIndex);
                  }
                  if (belongsToActiveTurn && activeTurn) {
                    activeTurn.transcriptUsage = sumAntigravityAcpUsage(
                      activeTurn.transcriptUsage,
                      bgEvent.usage,
                    );
                    activeTurn.lastTranscriptStepUsage = bgEvent.usage;
                  }
                }
              }
              if (bgEvent.hasToolCalls) {
                recordToolActivityStep(bgEvent.stepIndex);
                if (
                  activeTurn &&
                  activeTurn.synthetic &&
                  activeTurn.promptsInFlight === 0 &&
                  !activeTurn.settled &&
                  !activeTurn.interrupted
                ) {
                  activeTurn.plannerEndObserved = false;
                  batchLatchedPlannerEnd = false;
                  batchSawPlannerToolCalls = true;
                }
              } else {
                const plannerStep = bgEvent.stepIndex ?? nextSyntheticTranscriptStep();
                if (plannerStep > proc.lastTranscriptPlannerEndStep) {
                  proc.lastTranscriptPlannerEndStep = plannerStep;
                }
                if (
                  activeTurn &&
                  activeTurn.synthetic &&
                  activeTurn.promptsInFlight === 0 &&
                  !activeTurn.settled &&
                  !activeTurn.interrupted &&
                  hasObservedCurrentTurnPlannerEnd(proc, activeTurn)
                ) {
                  activeTurn.plannerEndObserved = true;
                  batchLatchedPlannerEnd = true;
                  batchSawPlannerToolCalls = false;
                }
              }
            }
          }

          if (
            activeTurn &&
            !proc.closed &&
            proc.activeTurn === activeTurn &&
            activeTurn.synthetic &&
            activeTurn.promptsInFlight === 0 &&
            !activeTurn.settled &&
            !activeTurn.interrupted &&
            !activeTurn.plannerEndObserved &&
            !batchSawPlannerToolCalls &&
            hasObservedCurrentTurnPlannerEnd(proc, activeTurn)
          ) {
            activeTurn.plannerEndObserved = true;
            batchLatchedPlannerEnd = true;
          }

          if (
            !options?.fromReactiveSettle &&
            activeTurn &&
            !proc.closed &&
            proc.activeTurn === activeTurn &&
            activeTurn.synthetic &&
            activeTurn.promptsInFlight === 0 &&
            !activeTurn.settled &&
            !activeTurn.interrupted
          ) {
            if (batchLatchedPlannerEnd) {
              if (
                !hasPendingInteractions(context) &&
                !hasOpenForegroundToolCalls(proc, activeTurn.id)
              ) {
                yield* scheduleReactiveTurnSettle(context, proc, activeTurn, "planner_end");
              }
            } else if (batchSawPlannerToolCalls) {
              yield* scheduleReactiveTurnSettle(context, proc, activeTurn, "thought");
            } else if (batchOpenedWakeupTurn) {
              yield* scheduleReactiveTurnSettle(context, proc, activeTurn, "wakeup");
            }
          }
        }
      }

      // 2. Tail live task logs for running commands (both foreground work-log rows
      // and background task progress summaries).
      if (agyHome && conversation) {
        const activeCommands = [...proc.inFlightToolCalls.values()].filter(
          (entry) => !entry.terminal && entry.runningCommandRow !== undefined,
        );
        if (activeCommands.length === 1) {
          const onlyCommand = activeCommands[0];
          if (onlyCommand && onlyCommand.stepIndex === null) {
            const samplePath = antigravityTaskLogPath(path, {
              home: agyHome,
              conversationId: conversation,
              stepIndex: 0,
            });
            if (samplePath !== null) {
              const tasksDir = path.dirname(samplePath);
              const entries = yield* fileSystem
                .readDirectory(tasksDir)
                .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
              let matchedStep: number | null = null;
              let matchedName: string | null = null;
              for (const entry of entries) {
                if (context.claimedTaskLogs.has(entry)) continue;
                const match = TASK_LOG_NAME_PATTERN.exec(entry);
                if (!match) continue;
                const step = Number(match[1]);
                if (Number.isSafeInteger(step) && (matchedStep === null || step > matchedStep)) {
                  matchedStep = step;
                  matchedName = entry;
                }
              }
              if (matchedStep !== null && matchedName !== null) {
                context.claimedTaskLogs.add(matchedName);
                onlyCommand.stepIndex = matchedStep;
                const linkedTaskId = proc.taskIdByToolCallId.get(onlyCommand.toolCallId);
                const linkedTask = linkedTaskId
                  ? proc.backgroundTasks.get(linkedTaskId)
                  : undefined;
                if (linkedTask && linkedTask.stepIndex === null) {
                  linkedTask.stepIndex = matchedStep;
                }
              }
            }
          }
        }

        for (const command of activeCommands) {
          if (command.stepIndex === null || !command.runningCommandRow) continue;
          const interval = antigravityLiveOutputIntervalMillis(nowMillis - command.startedAtMillis);
          if (nowMillis - command.publishedAtMillis < interval) continue;
          const logPath = antigravityTaskLogPath(path, {
            home: agyHome,
            conversationId: conversation,
            stepIndex: command.stepIndex,
          });
          if (logPath === null) continue;
          const read = yield* readAntigravityTaskLogTail(logPath, command.logSize);
          if (read === null) continue;
          command.logSize = read.size;
          if (read.tail.length === 0 || read.tail === command.tail) continue;
          if (proc.closed || command.terminal) continue;
          command.tail = read.tail;
          command.publishedAtMillis = nowMillis;
          const latestLine = read.tail.slice(read.tail.lastIndexOf("\n") + 1).trim() || read.tail;
          const data = Predicate.isObject(command.runningCommandRow.payload.data)
            ? command.runningCommandRow.payload.data
            : {};
          emit({
            ...command.runningCommandRow,
            payload: {
              ...command.runningCommandRow.payload,
              detail: latestLine,
              data: { ...data, output: read.tail, live: true },
            },
          });
          const linkedTaskId = proc.taskIdByToolCallId.get(command.toolCallId);
          const linkedTask = linkedTaskId ? proc.backgroundTasks.get(linkedTaskId) : undefined;
          if (linkedTask && linkedTask.status === "running") {
            linkedTask.summary = latestLine;
            linkedTask.logSize = read.size;
            linkedTask.tail = read.tail;
            linkedTask.publishedAtMillis = nowMillis;
            emitBackgroundTaskProgress(context, proc, linkedTask, nowMillis);
          }
        }
      }

      // 3. Poll running subagents' own transcripts for live tool uses, tokens, and status.
      if (agyHome) {
        for (const task of proc.backgroundTasks.values()) {
          if (
            task.status !== "running" ||
            task.kind !== "subagent" ||
            !task.subagentConversationId
          ) {
            continue;
          }
          const drainOutcome = yield* drainSubagentTranscript(context, proc, task, nowMillis, {
            emitUpdates: true,
            allowComplete: true,
            ...(options?.settlingTurn ? { settlingTurn: true } : {}),
          });
          if (options?.settlingTurn && drainOutcome.completedNaturally) {
            batchCompletedTaskDuringSettle = true;
          }
        }
      }

      return {
        sawPlannerToolCalls: batchSawPlannerToolCalls,
        completedBackgroundTaskDuringSettle: batchCompletedTaskDuringSettle,
        sawWakeupSystemMessageDuringSettle: batchSawWakeupSystemMessageDuringSettle,
      };
    }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

  /**
   * Tells the turn watchdog AGY is alive while its turn waits on a background
   * command that prints nothing. Transient: `tool.progress` is never stored.
   * Only while the `agy` process is up and the turn is still open.
   */
  const emitBackgroundLivenessHeartbeat = (
    context: SessionContext,
    proc: LiveProcess,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const turn = proc.activeTurn;
      if (proc.closed || proc.closing || !turn || turn.settled || turn.interrupted) return;
      const nowMillis = yield* Clock.currentTimeMillis;
      const task = antigravityLivenessHeartbeatTask(proc.backgroundTasks.values(), {
        nowMillis,
        lastHeartbeatAtMillis: proc.livenessHeartbeatAtMillis,
      });
      if (task === null) return;
      proc.livenessHeartbeatAtMillis = nowMillis;
      emit({
        ...base(context.session.threadId, turn.id),
        type: "tool.progress",
        payload: {
          toolUseId: task.toolCallId ?? task.taskId,
          toolName: task.taskType,
          elapsedSeconds: Math.floor((nowMillis - task.startedAtMillis) / 1000),
        },
      });
    });

  const ensureSessionPoller = (context: SessionContext, proc: LiveProcess): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (proc.closed || proc.pollerFiber !== undefined) return;
      proc.pollerFiber = yield* Effect.gen(function* () {
        while (
          !proc.closed &&
          (proc.activeTurn !== undefined || countRunningBackgroundTasks(proc) > 0)
        ) {
          yield* pollSessionState(context, proc);
          config.onPollComplete?.();
          if (proc.closed || (!proc.activeTurn && countRunningBackgroundTasks(proc) === 0)) {
            break;
          }
          yield* emitBackgroundLivenessHeartbeat(context, proc);
          yield* Effect.sleep(liveOutputPollDuration);
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            proc.pollerFiber = undefined;
          }),
        ),
        Effect.forkIn(proc.scope),
      );
    });

  const settleTurn = Effect.fn("AntigravityAdapter.settleTurn")(function* (
    context: SessionContext,
    turn: ActiveTurn,
    outcome:
      | { readonly kind: "interrupted" }
      | { readonly kind: "failed"; readonly failure: ProviderAdapterRequestError }
      | {
          readonly kind: "completed";
          readonly usage: AntigravityAcpUsage | null;
        },
  ) {
    if (turn.settled) return;
    if (turn.assistantUsageError !== null && !turn.interrupted) {
      outcome = { kind: "failed", failure: error("run", turn.assistantUsageError.trim()) };
    } else if (turn.assistantNetworkError !== null && outcome.kind === "completed") {
      // Retried silently on the transient-upstream backoff, which resumes the
      // started turn with a recovery nudge rather than resending the request.
      outcome = {
        kind: "failed",
        failure: new ProviderAdapterRequestError({
          provider: ANTIGRAVITY_DRIVER_KIND,
          method: "run",
          detail: `Antigravity: ${turn.assistantNetworkError}`,
          failureKind: "retryable-upstream",
        }),
      };
    }
    turn.settled = true;
    Deferred.doneUnsafe(turn.allPromptsDone, Exit.void);
    Deferred.doneUnsafe(turn.interruptedDeferred, Exit.void);
    if (outcome.kind === "completed" && turn.transientAuthFailure === null) {
      context.consecutiveAuthFailureCount = 0;
    }
    const proc = context.process;
    if (proc) {
      yield* cancelReactiveSettle(proc);
      const settledUpToStep = Math.max(
        proc.settledTranscriptToolActivityStep,
        proc.settledTranscriptPlannerEndStep,
        proc.lastTranscriptToolActivityStep,
        proc.lastTranscriptPlannerEndStep,
      );
      proc.settledTranscriptToolActivityStep = proc.lastTranscriptToolActivityStep;
      proc.settledTranscriptPlannerEndStep = proc.lastTranscriptPlannerEndStep;
      proc.settledTranscriptSystemMessageStep = Math.max(
        proc.settledTranscriptSystemMessageStep,
        Math.min(proc.lastTranscriptSystemMessageStep, settledUpToStep),
      );
    }
    if (context.active === turn) {
      context.active = undefined;
    }
    if (proc?.activeTurn === turn) {
      proc.activeTurn = undefined;
    }
    context.session = {
      ...context.session,
      status: "ready",
      activeTurnId: undefined,
      updatedAt: now(),
    };

    if (outcome.kind === "interrupted") {
      closeActiveAssistantSegment(context, turn);
      const interruptedUsage = turn.accumulatedUsage ?? turn.transcriptUsage;
      const interruptedTurnUsage = interruptedUsage
        ? antigravityAcpTurnUsage(interruptedUsage, turn.model)
        : null;
      emit({
        ...base(context.session.threadId, turn.id),
        type: "turn.completed",
        payload: {
          state: "interrupted",
          ...(interruptedUsage ? { usage: interruptedUsage } : {}),
          ...(interruptedTurnUsage ? { turnUsage: interruptedTurnUsage } : {}),
        },
      });
      if (proc) yield* maybeStopIdlePoller(proc);
      return;
    }

    if (outcome.kind === "failed") {
      closeActiveAssistantSegment(context, turn);
      const failureKind =
        outcome.failure.failureKind === "retryable-upstream"
          ? outcome.failure.failureKind
          : undefined;
      emit({
        ...base(context.session.threadId, turn.id),
        type: "runtime.error",
        payload: { message: outcome.failure.detail, ...(failureKind ? { failureKind } : {}) },
      });
      emit({
        ...base(context.session.threadId, turn.id),
        type: "turn.completed",
        payload: {
          state: "failed",
          errorMessage: outcome.failure.detail,
          ...(failureKind ? { failureKind } : {}),
        },
      });
      if (proc) yield* maybeStopIdlePoller(proc);
      return;
    }

    // Any command/timer/workflow still open when the turn signs off is running
    // in the background; announce it before `turn.completed` so the panel and
    // Agent-mode continuation gate see it immediately.
    if (proc && !proc.closed) {
      promoteInFlightBackgroundableTools(context, proc);
    }

    flushStreamThinking(context, turn, { force: true, advanceSegment: true });
    closeActiveAssistantSegment(context, turn);
    const effectiveUsage = outcome.usage ?? turn.transcriptUsage;
    const contextBreakdown = turn.lastPromptUsage ?? turn.lastTranscriptStepUsage ?? effectiveUsage;
    const turnUsage = effectiveUsage ? antigravityAcpTurnUsage(effectiveUsage, turn.model) : null;
    if (outcome.usage === null && effectiveUsage !== null) {
      context.settledTokens += acpUsageTotalTokens(effectiveUsage);
    }
    if (effectiveUsage && contextBreakdown) {
      const usedTokens = context.lastContextWindow?.used ?? acpUsageTotalTokens(contextBreakdown);
      emitContextUsageSnapshot(context, turn, {
        usedTokens,
        ...(context.lastContextWindow?.max !== undefined
          ? { maxTokens: context.lastContextWindow.max }
          : {}),
        breakdown: contextBreakdown,
      });
    }
    emit({
      ...base(context.session.threadId, turn.id),
      type: "turn.completed",
      payload: {
        state: "completed",
        ...(effectiveUsage ? { usage: effectiveUsage } : {}),
        ...(turnUsage ? { turnUsage } : {}),
      },
    });
    if (proc) {
      if (countRunningBackgroundTasks(proc) > 0) {
        yield* ensureSessionPoller(context, proc);
      } else {
        yield* maybeStopIdlePoller(proc);
      }
    }
  });

  const makeActiveTurn = (input: {
    readonly model: string | undefined;
    readonly synthetic: boolean;
    readonly promptsInFlight: number;
    readonly proc?: LiveProcess | undefined;
    readonly wakeupPendingTranscript?: boolean | undefined;
  }): Effect.Effect<ActiveTurn> =>
    Effect.gen(function* () {
      const turnId = TurnId.make(`agy-${config.instanceId}-${now()}-${++sequence}`);
      const allPromptsDone = yield* Deferred.make<void>();
      const interruptedDeferred = yield* Deferred.make<void>();
      const proc = input.proc;
      const baselineToolActivityStep = input.wakeupPendingTranscript
        ? Math.max(
            proc?.settledTranscriptToolActivityStep ?? -1,
            proc?.lastTranscriptToolActivityStep ?? -1,
          )
        : (proc?.settledTranscriptToolActivityStep ?? -1);
      const baselineSystemMessageStep = input.wakeupPendingTranscript
        ? Math.max(
            proc?.settledTranscriptSystemMessageStep ?? -1,
            proc?.lastTranscriptSystemMessageStep ?? -1,
          )
        : (proc?.settledTranscriptSystemMessageStep ?? -1);
      const baselinePlannerEndStep = input.wakeupPendingTranscript
        ? Math.max(
            proc?.settledTranscriptPlannerEndStep ?? -1,
            proc?.lastTranscriptPlannerEndStep ?? -1,
          )
        : (proc?.settledTranscriptPlannerEndStep ?? -1);
      return {
        id: turnId,
        model: input.model,
        synthetic: input.synthetic,
        promptsInFlight: input.promptsInFlight,
        allPromptsDone,
        interruptedDeferred,
        publishedToolSignatures: new Map(),
        activeAssistantItemId: undefined,
        assistantSegmentIndex: 0,
        assistantWarningBuffer: "",
        suppressingAuthErrorSegment: false,
        transientAuthFailure: null,
        authRecoveryInFlight: false,
        latestPromptBlocks: undefined,
        streamThinkingSeen: false,
        streamThinkingSegmentIndex: 0,
        streamThinkingText: "",
        streamThinkingPublished: "",
        startedAtMillis: DateTime.toEpochMillis(DateTime.nowUnsafe()),
        accumulatedUsage: null,
        lastPromptUsage: null,
        transcriptUsage: null,
        lastTranscriptStepUsage: null,
        lastStopReason: undefined,
        lastError: undefined,
        assistantUsageError: null,
        assistantNetworkError: null,
        textReceived: false,
        textSinceLastTool: false,
        toolCallsSeen: 0,
        plannerEndObserved: false,
        sawReactiveTriggerSystemMessage:
          input.synthetic &&
          !input.wakeupPendingTranscript &&
          proc !== undefined &&
          proc.lastTranscriptSystemMessageStep > baselineSystemMessageStep,
        baselineToolActivityStep,
        baselineSystemMessageStep,
        baselinePlannerEndStep,
        sawServerActivity: false,
        interrupted: false,
        settled: false,
        lastPermissionError: null,
      };
    });

  const hasOpenForegroundToolCalls = (proc: LiveProcess, turnId: TurnId): boolean => {
    for (const entry of proc.inFlightToolCalls.values()) {
      if (entry.turnId === turnId && !entry.terminal && !entry.backgrounded) {
        return true;
      }
    }
    return false;
  };

  const scheduleReactiveTurnSettle = (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
    reason: "usage" | "text" | "tool" | "thought" | "planner_end" | "wakeup",
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      // Never downgrade or extend a reactive turn that has already produced
      // ACP activity with a delayed `"wakeup"` timer.
      if (
        reason === "wakeup" &&
        (turn.sawServerActivity || turn.textSinceLastTool || turn.toolCallsSeen > 0)
      ) {
        return;
      }
      yield* cancelReactiveSettle(proc);
      if (proc.closed || proc.activeTurn !== turn) return;
      if (!turn.synthetic || turn.promptsInFlight > 0 || turn.settled || turn.interrupted) return;
      if (hasPendingInteractions(context) || hasOpenForegroundToolCalls(proc, turn.id)) return;
      const myEpoch = proc.reactiveSettleEpoch;
      const delay =
        reason === "planner_end" || turn.plannerEndObserved || turn.transientAuthFailure !== null
          ? reactiveSettleAfterPlannerEndDuration
          : reason === "usage" && (turn.textSinceLastTool || turn.assistantWarningBuffer.length > 0)
            ? REACTIVE_SETTLE_AFTER_USAGE
            : reason === "text" &&
                (turn.textSinceLastTool || turn.assistantWarningBuffer.length > 0)
              ? REACTIVE_SETTLE_AFTER_TEXT
              : reason === "wakeup"
                ? REACTIVE_SETTLE_AFTER_WAKEUP
                : REACTIVE_SETTLE_TOOLS_ONLY;
      const canStillSettle = () =>
        !proc.closed &&
        proc.activeTurn === turn &&
        turn.synthetic &&
        turn.promptsInFlight === 0 &&
        !turn.settled &&
        !turn.interrupted &&
        !hasPendingInteractions(context) &&
        !hasOpenForegroundToolCalls(proc, turn.id) &&
        proc.reactiveSettleEpoch === myEpoch;
      proc.reactiveSettleFiber = yield* Effect.sleep(delay).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (!canStillSettle()) return;
            const pollOutcome = yield* pollSessionState(context, proc, {
              fromReactiveSettle: true,
              settlingTurn: true,
            });
            if (!canStillSettle()) return;
            if (pollOutcome.sawPlannerToolCalls) {
              if (proc.reactiveSettleEpoch === myEpoch) {
                proc.reactiveSettleFiber = undefined;
              }
              yield* scheduleReactiveTurnSettle(context, proc, turn, "thought");
              return;
            }
            // Detach before `settleTurn` so `settleTurn`'s `cancelReactiveSettle(proc)`
            // does not self-interrupt the settling fiber before `turn.completed` emits.
            if (proc.reactiveSettleEpoch === myEpoch) {
              proc.reactiveSettleFiber = undefined;
            }
            if (turn.assistantUsageError === null && turn.transientAuthFailure !== null) {
              yield* recoverReactiveTurnAfterTransientAuthError(context, proc, turn).pipe(
                Effect.forkIn(scope),
              );
              return;
            }
            yield* settleTurn(context, turn, { kind: "completed", usage: turn.accumulatedUsage });
            if (
              turn.assistantUsageError === null &&
              pollOutcome.completedBackgroundTaskDuringSettle &&
              !proc.closed &&
              !hasLiveActiveTurn(context, proc)
            ) {
              const nextWakeup = yield* openReactiveTurn(context, proc, {
                source: pollOutcome.sawWakeupSystemMessageDuringSettle
                  ? "wakeup_transcript"
                  : "wakeup_pending_transcript",
              });
              yield* scheduleReactiveTurnSettle(context, proc, nextWakeup, "wakeup");
            }
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (proc.reactiveSettleEpoch === myEpoch) {
              proc.reactiveSettleFiber = undefined;
            }
          }),
        ),
        Effect.forkIn(proc.scope),
      );
    });

  const openReactiveTurn = (
    context: SessionContext,
    proc: LiveProcess,
    options?: {
      readonly source?: "acp" | "wakeup_transcript" | "wakeup_pending_transcript";
    },
  ): Effect.Effect<ActiveTurn> =>
    Effect.gen(function* () {
      const existing = proc.activeTurn ?? context.active;
      if (existing && !existing.settled && !existing.interrupted) return existing;
      const turn = yield* makeActiveTurn({
        model: context.session.model,
        synthetic: true,
        promptsInFlight: 0,
        proc,
        wakeupPendingTranscript: options?.source === "wakeup_pending_transcript",
      });
      context.active = turn;
      proc.activeTurn = turn;
      context.session = {
        ...context.session,
        status: "running",
        activeTurnId: turn.id,
        updatedAt: now(),
      };
      emit({
        ...base(context.session.threadId, turn.id),
        type: "turn.started",
        payload: turn.model ? { model: turn.model } : {},
      });
      yield* ensureSessionPoller(context, proc);
      return turn;
    });

  const sendJsonLine = (proc: LiveProcess, payload: unknown): Effect.Effect<boolean> =>
    Queue.offer(proc.stdinQueue, `${JSON.stringify(payload)}\n`);

  const sendRpcRequest = Effect.fn("AntigravityAdapter.sendRpcRequest")(function* (
    proc: LiveProcess,
    method: string,
    params: unknown,
  ) {
    if (proc.closed) {
      return yield* error(method, "Antigravity ACP process is not running.");
    }
    const id = ++proc.nextRpcId;
    const deferred = yield* Deferred.make<unknown, ProviderAdapterRequestError>();
    proc.pendingRpc.set(id, { method, deferred });
    const offered = yield* sendJsonLine(proc, {
      jsonrpc: "2.0",
      id,
      method,
      params,
    });
    if (!offered) {
      proc.pendingRpc.delete(id);
      return yield* error(method, "Antigravity ACP input stream closed unexpectedly.");
    }
    return yield* Deferred.await(deferred).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          proc.pendingRpc.delete(id);
        }),
      ),
    );
  });

  const closeProcess = Effect.fn("AntigravityAdapter.closeProcess")(function* (
    context: SessionContext,
    proc: LiveProcess,
    options: { readonly graceful: boolean },
  ) {
    if (context.process === proc) {
      context.process = undefined;
    }
    context.startingProcesses.delete(proc);
    proc.closed = true;
    stopAllRunningBackgroundTasks(
      context,
      proc,
      "Provider session ended before this task finished.",
    );
    if (!proc.closeFiber) {
      if (proc.closing) {
        yield* Deferred.await(proc.closedDone);
        return;
      }
      proc.closing = true;
      // Detach teardown from the caller fiber (and from a closing adapter
      // scope) so a caller timeout (such as the command reactor's 2-second
      // interrupt timeout) or shutdown finalizer cannot abort child cleanup
      // halfway through SIGTERM -> SIGKILL.
      proc.closeFiber = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          failPendingRpcs(proc, error("run", "Antigravity ACP session closed."));
          if (options.graceful) {
            yield* Queue.end(proc.stdinQueue).pipe(Effect.ignore);
            yield* proc.waitForExit.pipe(
              Effect.timeoutOption(GRACEFUL_CLOSE_TIMEOUT),
              Effect.asVoid,
            );
          } else {
            yield* Queue.shutdown(proc.stdinQueue).pipe(Effect.ignore);
          }
          const supervisor = proc.supervisorFiber;
          if (supervisor) {
            yield* Fiber.interrupt(supervisor);
          }
          yield* Scope.close(proc.scope, Exit.void);
        }).pipe(Effect.ensuring(Deferred.succeed(proc.closedDone, undefined).pipe(Effect.asVoid))),
      ).pipe(Effect.forkDetach);
    }
    yield* Fiber.await(proc.closeFiber);
  });

  const applySessionMetadata = (proc: LiveProcess, rawResult: unknown): void => {
    const metadata = parseAntigravityAcpSessionMetadata(rawResult);
    if (metadata.sessionId !== undefined) {
      proc.sessionId = metadata.sessionId;
    }
    if (metadata.configOptions.length > 0) {
      proc.configOptions = metadata.configOptions;
    }
    if (metadata.availableModelIds.size > 0) {
      proc.availableModelIds = metadata.availableModelIds;
    }
    if (metadata.currentModelId !== undefined) {
      proc.currentModelId = metadata.currentModelId;
    }
    if (metadata.availableModeIds.size > 0) {
      proc.availableModeIds = metadata.availableModeIds;
    }
    if (metadata.currentModeId !== undefined) {
      proc.currentModeId = metadata.currentModeId;
    }
  };

  const handlePermissionRequest = Effect.fn("AntigravityAdapter.handlePermissionRequest")(
    function* (
      context: SessionContext,
      proc: LiveProcess,
      rpcId: string | number,
      rawParams: unknown,
    ) {
      const parsed = parseAntigravityPermissionRequest(rawParams);
      const replyWithDecision = (decision: ProviderApprovalDecision) => {
        const optionId = selectAntigravityPermissionOptionId(parsed.options, decision);
        return sendJsonLine(proc, {
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" },
          },
        }).pipe(Effect.asVoid);
      };

      if (context.session.runtimeMode === "full-access") {
        yield* replyWithDecision("acceptForSession");
        return;
      }

      const activeTurn = proc.activeTurn ?? (yield* openReactiveTurn(context, proc));
      if (activeTurn.synthetic) {
        yield* cancelReactiveSettle(proc);
      }

      const requestId = ApprovalRequestId.make(
        `antigravity:${config.instanceId}:${now()}:${++sequence}`,
      );
      const runtimeRequestId = RuntimeRequestId.make(requestId);
      const decision = yield* Deferred.make<ProviderApprovalDecision>();
      context.pendingApprovals.set(requestId, { decision, requestType: parsed.requestType });

      emit({
        ...base(context.session.threadId, activeTurn.id),
        requestId: runtimeRequestId,
        type: "request.opened",
        payload: {
          requestType: parsed.requestType,
          detail: parsed.detail,
          args: parsed.toolCall,
        },
      });

      const resolved = yield* Deferred.await(decision);
      context.pendingApprovals.delete(requestId);
      emit({
        ...base(context.session.threadId, activeTurn.id),
        requestId: runtimeRequestId,
        type: "request.resolved",
        payload: {
          requestType: parsed.requestType,
          decision: resolved,
        },
      });
      yield* replyWithDecision(resolved);
      if (
        !proc.closed &&
        proc.activeTurn === activeTurn &&
        activeTurn.synthetic &&
        activeTurn.promptsInFlight === 0 &&
        !activeTurn.settled &&
        !activeTurn.interrupted &&
        !hasPendingInteractions(context)
      ) {
        if (hasObservedCurrentTurnPlannerEnd(proc, activeTurn)) {
          activeTurn.plannerEndObserved = true;
        }
        yield* scheduleReactiveTurnSettle(
          context,
          proc,
          activeTurn,
          activeTurn.plannerEndObserved
            ? "planner_end"
            : activeTurn.textSinceLastTool
              ? "text"
              : "tool",
        );
      }
    },
  );

  const handleElicitationRequest = Effect.fn("AntigravityAdapter.handleElicitationRequest")(
    function* (
      context: SessionContext,
      proc: LiveProcess,
      rpcId: string | number,
      rawParams: unknown,
    ) {
      const parsed = parseAntigravityElicitationRequest(rawParams);
      if (!parsed) {
        yield* sendJsonLine(proc, {
          jsonrpc: "2.0",
          id: rpcId,
          result: { action: "decline" },
        }).pipe(Effect.asVoid);
        return;
      }

      const activeTurn = proc.activeTurn ?? (yield* openReactiveTurn(context, proc));
      if (activeTurn.synthetic) {
        yield* cancelReactiveSettle(proc);
      }

      const requestId = ApprovalRequestId.make(
        `antigravity:${config.instanceId}:${now()}:${++sequence}`,
      );
      const runtimeRequestId = RuntimeRequestId.make(requestId);
      const answers = yield* Deferred.make<ProviderUserInputAnswers | null>();
      context.pendingUserInputs.set(requestId, { answers });

      emit({
        ...base(context.session.threadId, activeTurn.id),
        requestId: runtimeRequestId,
        type: "user-input.requested",
        payload: {
          questions: parsed.fields.map((field) => field.question),
        },
      });

      const resolved = yield* Deferred.await(answers);
      context.pendingUserInputs.delete(requestId);

      if (resolved === null) {
        yield* sendJsonLine(proc, {
          jsonrpc: "2.0",
          id: rpcId,
          result: { action: "cancel" },
        }).pipe(Effect.asVoid);
        return;
      }

      emit({
        ...base(context.session.threadId, activeTurn.id),
        requestId: runtimeRequestId,
        type: "user-input.resolved",
        payload: {
          answers: resolved,
        },
      });

      const content = buildAntigravityElicitationContent(parsed, resolved);
      yield* sendJsonLine(proc, {
        jsonrpc: "2.0",
        id: rpcId,
        result: content ? { action: "accept", content } : { action: "decline" },
      }).pipe(Effect.asVoid);

      if (
        !proc.closed &&
        proc.activeTurn === activeTurn &&
        activeTurn.synthetic &&
        activeTurn.promptsInFlight === 0 &&
        !activeTurn.settled &&
        !activeTurn.interrupted &&
        !hasPendingInteractions(context)
      ) {
        if (hasObservedCurrentTurnPlannerEnd(proc, activeTurn)) {
          activeTurn.plannerEndObserved = true;
        }
        yield* scheduleReactiveTurnSettle(
          context,
          proc,
          activeTurn,
          activeTurn.plannerEndObserved
            ? "planner_end"
            : activeTurn.textSinceLastTool
              ? "text"
              : "tool",
        );
      }
    },
  );

  const handleSessionUpdate = Effect.fn("AntigravityAdapter.handleSessionUpdate")(function* (
    context: SessionContext,
    proc: LiveProcess,
    params: unknown,
  ) {
    const paramsRecord = asRecord(params);
    const update = asRecord(paramsRecord?.update);
    if (!update) return;
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : undefined;
    if (!kind) return;

    if (kind === "config_option_update") {
      const next = parseAntigravityAcpConfigOptions(update.configOptions);
      if (next.length > 0) proc.configOptions = next;
      return;
    }
    if (kind === "current_mode_update") {
      if (typeof update.currentModeId === "string" && update.currentModeId.trim()) {
        proc.currentModeId = update.currentModeId.trim();
      }
      return;
    }

    if (kind === "usage_update") {
      const used =
        typeof update.used === "number" && Number.isFinite(update.used)
          ? Math.round(update.used)
          : 0;
      const size =
        typeof update.size === "number" && Number.isFinite(update.size)
          ? Math.round(update.size)
          : 0;
      const turn = proc.activeTurn;
      if (!turn || turn.interrupted || turn.settled) return;
      turn.sawServerActivity = true;
      if (used > 0) {
        context.lastContextWindow = { used, ...(size > 0 ? { max: size } : {}) };
        emitContextUsageSnapshot(context, turn, {
          usedTokens: used,
          ...(size > 0 ? { maxTokens: size } : {}),
        });
      }
      if (turn.synthetic && turn.promptsInFlight === 0) {
        yield* scheduleReactiveTurnSettle(context, proc, turn, "usage");
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const content = asRecord(update.content);
      const text = content?.type === "text" && typeof content.text === "string" ? content.text : "";
      if (text.length === 0) return;
      const turn = proc.activeTurn ?? (yield* openReactiveTurn(context, proc));
      if (turn.interrupted || turn.settled) return;
      flushPendingAssistantWarning(context, turn);
      turn.suppressingAuthErrorSegment = false;
      turn.sawServerActivity = true;
      turn.textSinceLastTool = false;
      turn.plannerEndObserved = false;
      turn.streamThinkingSeen = true;
      turn.streamThinkingText += text;
      flushStreamThinking(context, turn);
      if (turn.synthetic && turn.promptsInFlight === 0) {
        yield* scheduleReactiveTurnSettle(context, proc, turn, "thought");
      }
      return;
    }

    if (kind === "agent_message_chunk") {
      const content = asRecord(update.content);
      const text = content?.type === "text" && typeof content.text === "string" ? content.text : "";
      if (text.length === 0) return;
      const turn = proc.activeTurn ?? (yield* openReactiveTurn(context, proc));
      if (turn.interrupted || turn.settled) return;
      turn.sawServerActivity = true;

      if (turn.assistantUsageError !== null) {
        turn.assistantUsageError = (turn.assistantUsageError + text).slice(0, 512);
        return;
      }
      if (turn.assistantNetworkError !== null) {
        if (text.trim().length === 0) return;
        turn.assistantNetworkError = null;
      }
      if (turn.suppressingAuthErrorSegment) {
        turn.transientAuthFailure = `${turn.transientAuthFailure ?? ""}${text}`;
        if (turn.synthetic && turn.promptsInFlight === 0) {
          yield* scheduleReactiveTurnSettle(context, proc, turn, "planner_end");
        }
        return;
      }

      const candidate = turn.assistantWarningBuffer + text;
      const classification = classifyAntigravityAssistantChunk(candidate);
      if (classification === "prefix") {
        turn.assistantWarningBuffer = candidate;
        if (turn.synthetic && turn.promptsInFlight === 0) {
          yield* scheduleReactiveTurnSettle(context, proc, turn, "text");
        }
        return;
      }
      if (classification === "usage-error") {
        turn.assistantWarningBuffer = "";
        turn.assistantUsageError = candidate
          .trimStart()
          .replace(/^⚠️?\s*/u, "")
          .slice(0, 512);
        if (turn.synthetic && turn.promptsInFlight === 0) {
          yield* scheduleReactiveTurnSettle(context, proc, turn, "planner_end");
        }
        return;
      }
      // A reactive wakeup turn has no recovery obligation to retry it, so
      // there the notice stays visible as before.
      if (classification === "network-error" && !turn.synthetic) {
        turn.assistantWarningBuffer = "";
        turn.assistantNetworkError = ANTIGRAVITY_NETWORK_ERROR_MESSAGE;
        return;
      }
      if (classification === "auth-error") {
        turn.assistantWarningBuffer = "";
        if (turn.activeAssistantItemId !== undefined) {
          closeActiveAssistantSegment(context, turn);
        }
        turn.suppressingAuthErrorSegment = true;
        turn.transientAuthFailure = candidate.trimStart();
        if (turn.synthetic && turn.promptsInFlight === 0) {
          yield* scheduleReactiveTurnSettle(context, proc, turn, "planner_end");
        }
        return;
      }
      turn.assistantWarningBuffer = "";
      emitAssistantDelta(context, turn, candidate);

      if (turn.synthetic && turn.promptsInFlight === 0) {
        yield* scheduleReactiveTurnSettle(context, proc, turn, "text");
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const parsed = parseAntigravityAcpToolCallUpdate(update);
      if (!parsed) return;

      const existingTracked = proc.inFlightToolCalls.get(parsed.toolCallId);
      const isTerminal = parsed.status === "completed" || parsed.status === "failed";

      // A backgrounded or prior-turn tool finishing (either while idle or while
      // a newer turn is already active): emit its completion row and
      // `task.completed` on its launching turn without disturbing an active
      // turn's settle state, and when idle open a reactive wakeup turn if the
      // task completed naturally.
      if (
        existingTracked &&
        (!proc.activeTurn ||
          existingTracked.backgrounded ||
          existingTracked.turnId !== proc.activeTurn.id)
      ) {
        const previous = existingTracked.merged;
        const mergedName = parsed.name ?? previous.name;
        const mergedArgs = parsed.args !== undefined ? parsed.args : previous.args;
        const mergedStatus = parsed.status ?? previous.status;
        const mergedKind = parsed.kind ?? previous.kind;
        const mergedTitle = parsed.title ?? previous.title;
        const mergedRawOutput =
          parsed.rawOutput !== undefined ? parsed.rawOutput : previous.rawOutput;
        const mergedOutputText =
          parsed.outputText !== undefined ? parsed.outputText : previous.outputText;
        const mergedErrorMessage =
          parsed.errorMessage !== undefined ? parsed.errorMessage : previous.errorMessage;
        const mergedDiffBlocks =
          parsed.diffBlocks !== undefined ? parsed.diffBlocks : previous.diffBlocks;
        const mergedStepIndex =
          parsed.stepIndex !== undefined ? parsed.stepIndex : previous.stepIndex;
        const merged: AntigravityAcpToolCallUpdate = {
          toolCallId: parsed.toolCallId,
          ...(mergedName !== undefined ? { name: mergedName } : {}),
          ...(mergedArgs !== undefined ? { args: mergedArgs } : {}),
          ...(mergedStatus !== undefined ? { status: mergedStatus } : {}),
          ...(mergedKind !== undefined ? { kind: mergedKind } : {}),
          ...(mergedTitle !== undefined ? { title: mergedTitle } : {}),
          ...(mergedRawOutput !== undefined ? { rawOutput: mergedRawOutput } : {}),
          ...(mergedOutputText !== undefined ? { outputText: mergedOutputText } : {}),
          ...(mergedErrorMessage !== undefined ? { errorMessage: mergedErrorMessage } : {}),
          ...(mergedDiffBlocks !== undefined ? { diffBlocks: mergedDiffBlocks } : {}),
          ...(mergedStepIndex !== undefined ? { stepIndex: mergedStepIndex } : {}),
        };
        existingTracked.merged = merged;
        const normalized = normalizeAntigravityAcpToolCall({
          itemId: existingTracked.itemId,
          merged,
        });
        if (isTerminal) {
          existingTracked.terminal = true;
          proc.inFlightToolCalls.delete(parsed.toolCallId);
          proc.pendingSubagentRevivals.delete(parsed.toolCallId);
          emit({
            ...base(context.session.threadId, existingTracked.turnId),
            itemId: existingTracked.itemId,
            type: "item.completed",
            payload: {
              itemType: normalized.itemType,
              status: normalized.status,
              title: normalized.title,
              ...(normalized.detail ? { detail: normalized.detail } : {}),
              data: normalized.data,
            },
          });
          const taskId = proc.taskIdByToolCallId.get(parsed.toolCallId);
          const task = taskId ? proc.backgroundTasks.get(taskId) : undefined;
          let completedNaturally = false;
          if (task && task.status === "running") {
            const taskStatus = normalized.status === "failed" ? "failed" : "completed";
            const rawExitCode = normalized.data.exitCode;
            const exitCode = typeof rawExitCode === "number" ? rawExitCode : undefined;
            completeBackgroundTask(context, proc, task, {
              status: taskStatus,
              summary: summarizeAntigravityBackgroundTaskOutcome({
                status: taskStatus,
                detail: normalized.detail,
                exitCode,
              }),
              output: cleanAntigravityResultContent(merged.outputText ?? normalized.detail),
              outputFormat: task.kind === "subagent" ? "markdown" : "plain",
            });
            completedNaturally = true;
          }
          if (completedNaturally && !hasLiveActiveTurn(context, proc) && !proc.closed) {
            const wakeupTurn = yield* openReactiveTurn(context, proc, {
              source: "wakeup_pending_transcript",
            });
            yield* scheduleReactiveTurnSettle(context, proc, wakeupTurn, "wakeup");
          } else {
            yield* maybeStopIdlePoller(proc);
          }
        }
        return;
      }

      // A new tool call arriving when idle means AGY woke up reactively.
      const turn = proc.activeTurn ?? (yield* openReactiveTurn(context, proc));
      if (turn.interrupted || turn.settled) return;
      flushPendingAssistantWarning(context, turn);
      turn.suppressingAuthErrorSegment = false;
      turn.sawServerActivity = true;
      turn.textSinceLastTool = false;
      if (!existingTracked) {
        turn.toolCallsSeen += 1;
        turn.plannerEndObserved = false;
      } else if (!isTerminal) {
        turn.plannerEndObserved = false;
      }

      // Starting another tool while an earlier command/workflow is still running
      // proves that earlier tool was backgrounded.
      if (!existingTracked) {
        promoteInFlightBackgroundableTools(context, proc, parsed.toolCallId);
      }

      flushStreamThinking(context, turn, { force: true, advanceSegment: true });
      closeActiveAssistantSegment(context, turn);

      const previous = existingTracked?.merged;
      const mergedName = parsed.name ?? previous?.name;
      const mergedArgs = parsed.args !== undefined ? parsed.args : previous?.args;
      const mergedStatus = parsed.status ?? previous?.status;
      const mergedKind = parsed.kind ?? previous?.kind;
      const mergedTitle = parsed.title ?? previous?.title;
      const mergedRawOutput =
        parsed.rawOutput !== undefined ? parsed.rawOutput : previous?.rawOutput;
      const mergedOutputText =
        parsed.outputText !== undefined ? parsed.outputText : previous?.outputText;
      const mergedErrorMessage =
        parsed.errorMessage !== undefined ? parsed.errorMessage : previous?.errorMessage;
      const mergedDiffBlocks =
        parsed.diffBlocks !== undefined ? parsed.diffBlocks : previous?.diffBlocks;
      const mergedStepIndex =
        parsed.stepIndex !== undefined ? parsed.stepIndex : previous?.stepIndex;
      const merged: AntigravityAcpToolCallUpdate = {
        toolCallId: parsed.toolCallId,
        ...(mergedName !== undefined ? { name: mergedName } : {}),
        ...(mergedArgs !== undefined ? { args: mergedArgs } : {}),
        ...(mergedStatus !== undefined ? { status: mergedStatus } : {}),
        ...(mergedKind !== undefined ? { kind: mergedKind } : {}),
        ...(mergedTitle !== undefined ? { title: mergedTitle } : {}),
        ...(mergedRawOutput !== undefined ? { rawOutput: mergedRawOutput } : {}),
        ...(mergedOutputText !== undefined ? { outputText: mergedOutputText } : {}),
        ...(mergedErrorMessage !== undefined ? { errorMessage: mergedErrorMessage } : {}),
        ...(mergedDiffBlocks !== undefined ? { diffBlocks: mergedDiffBlocks } : {}),
        ...(mergedStepIndex !== undefined ? { stepIndex: mergedStepIndex } : {}),
      };

      const itemId =
        existingTracked?.itemId ?? RuntimeItemId.make(`${turn.id}:tool:${parsed.toolCallId}`);
      const descriptor = describeAntigravityBackgroundTool({
        name: merged.name,
        args: merged.args,
        fallbackTitle: merged.title,
      });

      const tracked: TrackedToolCall = existingTracked ?? {
        toolCallId: parsed.toolCallId,
        itemId,
        turnId: turn.id,
        startedAtMillis: DateTime.toEpochMillis(DateTime.nowUnsafe()),
        backgroundKind: descriptor.kind,
        backgroundDescription: descriptor.description,
        ...(descriptor.commandLine ? { commandLine: descriptor.commandLine } : {}),
        merged,
        stepIndex: merged.stepIndex ?? null,
        logSize: null,
        tail: "",
        publishedAtMillis: 0,
        backgrounded: false,
        terminal: false,
      };
      tracked.merged = merged;
      if (merged.stepIndex !== undefined && tracked.stepIndex === null) {
        tracked.stepIndex = merged.stepIndex;
      }

      if (!existingTracked) {
        proc.inFlightToolCalls.set(parsed.toolCallId, tracked);
        if (merged.name === "invoke_subagent") {
          proc.pendingSubagentSpawns.push({
            toolCallId: parsed.toolCallId,
            title: descriptor.description,
            startedAtMillis: tracked.startedAtMillis,
          });
        }
      }

      const errorText = (merged.errorMessage ?? merged.outputText ?? "").trim();
      if (merged.status === "failed" && /permission check failed/i.test(errorText)) {
        turn.lastPermissionError = errorText;
      } else if (merged.status === "completed" && !merged.errorMessage) {
        if (/permission check failed/i.test(errorText)) {
          turn.lastPermissionError = errorText;
        } else {
          turn.lastPermissionError = null;
        }
      }

      const normalized = normalizeAntigravityAcpToolCall({ itemId, merged });
      const signature = `${isTerminal ? "done" : "run"}:${normalized.itemType}:${normalized.status}:${normalized.title}:${normalized.detail ?? ""}:${merged.diffBlocks?.length ?? 0}`;
      if (turn.publishedToolSignatures.get(parsed.toolCallId) !== signature) {
        turn.publishedToolSignatures.set(parsed.toolCallId, signature);
        const event: ProviderRuntimeEvent = {
          ...base(context.session.threadId, turn.id),
          itemId,
          type: isTerminal ? "item.completed" : "item.updated",
          payload: {
            itemType: normalized.itemType,
            status: normalized.status,
            title: normalized.title,
            ...(normalized.detail ? { detail: normalized.detail } : {}),
            data: normalized.data,
          },
        };
        if (event.type === "item.updated" && event.payload.itemType === "command_execution") {
          const row = {
            ...event,
            eventId:
              tracked.runningCommandRow?.eventId ??
              EventId.make(`antigravity:${config.instanceId}:${event.itemId}:running`),
            createdAt: tracked.runningCommandRow?.createdAt ?? event.createdAt,
          };
          tracked.runningCommandRow = row;
          emit(row);
        } else {
          emit(event);
        }
      }

      if (!isTerminal && descriptor.immediate) {
        promoteToolCallToBackgroundTask(context, proc, tracked);
      }

      // Capture the subagent's pre-message transcript EOF on `send_message`
      // start when this ACP process hasn't seen that subagent yet (e.g. after a
      // 401 respawn or server restart), so reviving it skips prior rounds while
      // still catching the new round's activity.
      if (!isTerminal && merged.name === "send_message") {
        const sendArgs = asRecord(merged.args);
        const recipient =
          typeof sendArgs?.Recipient === "string" ? sendArgs.Recipient.trim() : undefined;
        const parentConversation =
          proc.sessionId ??
          proc.transcript.conversation ??
          conversationId(context.session.resumeCursor);
        if (
          recipient &&
          recipient.toLowerCase() !== parentConversation?.toLowerCase() &&
          isAntigravitySubagentConversationId(recipient) &&
          !proc.backgroundTasks.has(antigravitySubagentTaskId(recipient)) &&
          !proc.pendingSubagentRevivals.has(parsed.toolCallId) &&
          agyHome
        ) {
          const subPath = antigravityTranscriptPath(path, {
            home: agyHome,
            conversationId: recipient,
          });
          if (subPath !== null) {
            const info = yield* fileSystem.stat(subPath).pipe(Effect.orElseSucceed(() => null));
            if (proc.closed || turn.interrupted || turn.settled) return;
            if (info !== null && info.type === "File") {
              proc.pendingSubagentRevivals.set(parsed.toolCallId, {
                conversationId: recipient,
                cursor: { offset: info.size, skippingLine: false },
              });
            }
          }
        }
      }

      if (isTerminal) {
        const pendingRevival = proc.pendingSubagentRevivals.get(parsed.toolCallId);
        proc.pendingSubagentRevivals.delete(parsed.toolCallId);
        tracked.terminal = true;
        proc.inFlightToolCalls.delete(parsed.toolCallId);

        // Complete a backgrounded command/schedule/workflow if tracked.
        const linkedTaskId = proc.taskIdByToolCallId.get(parsed.toolCallId);
        const linkedTask = linkedTaskId ? proc.backgroundTasks.get(linkedTaskId) : undefined;
        if (linkedTask && linkedTask.status === "running") {
          const taskStatus = normalized.status === "failed" ? "failed" : "completed";
          const rawExitCode = normalized.data.exitCode;
          const exitCode = typeof rawExitCode === "number" ? rawExitCode : undefined;
          completeBackgroundTask(context, proc, linkedTask, {
            status: taskStatus,
            summary: summarizeAntigravityBackgroundTaskOutcome({
              status: taskStatus,
              detail: normalized.detail,
              exitCode,
            }),
            output: cleanAntigravityResultContent(merged.outputText ?? normalized.detail),
            outputFormat: linkedTask.kind === "subagent" ? "markdown" : "plain",
          });
        }

        // Handle subagent spawn output directly if `invoke_subagent` carried conversationId on wire.
        if (merged.name === "invoke_subagent") {
          const subConvId = extractSubagentConversationId(merged.outputText);
          if (subConvId) {
            const spawnIdx = proc.pendingSubagentSpawns.findIndex(
              (entry) => entry.toolCallId === parsed.toolCallId,
            );
            const spawnInfo =
              spawnIdx >= 0 ? proc.pendingSubagentSpawns.splice(spawnIdx, 1)[0] : undefined;
            startOrReviveSubagentTask(context, proc, {
              conversationId: subConvId,
              title: spawnInfo?.title ?? descriptor.description,
              startedAtMillis: spawnInfo?.startedAtMillis ?? tracked.startedAtMillis,
            });
          } else if (merged.status === "failed") {
            const spawnIdx = proc.pendingSubagentSpawns.findIndex(
              (entry) => entry.toolCallId === parsed.toolCallId,
            );
            if (spawnIdx >= 0) proc.pendingSubagentSpawns.splice(spawnIdx, 1);
          }
        }

        // Handle explicit `manage_subagents` kills and `send_message` revivals.
        const argsRecord = asRecord(merged.args);
        if (merged.name === "manage_subagents" && merged.status === "completed") {
          const action = typeof argsRecord?.Action === "string" ? argsRecord.Action : undefined;
          if (action === "kill_all") {
            const killNowMillis = yield* Clock.currentTimeMillis;
            for (const task of proc.backgroundTasks.values()) {
              if (task.kind === "subagent" && task.status === "running") {
                yield* drainSubagentTranscript(context, proc, task, killNowMillis, {
                  emitUpdates: false,
                  allowComplete: false,
                });
                completeBackgroundTask(context, proc, task, {
                  status: "stopped",
                  summary: "Sub-agent stopped.",
                });
              }
            }
          } else if (action === "kill" && Array.isArray(argsRecord?.ConversationIds)) {
            const killNowMillis = yield* Clock.currentTimeMillis;
            for (const rawId of argsRecord.ConversationIds) {
              if (typeof rawId !== "string") continue;
              const task = proc.backgroundTasks.get(antigravitySubagentTaskId(rawId));
              if (task && task.status === "running") {
                yield* drainSubagentTranscript(context, proc, task, killNowMillis, {
                  emitUpdates: false,
                  allowComplete: false,
                });
                completeBackgroundTask(context, proc, task, {
                  status: "stopped",
                  summary: "Sub-agent stopped.",
                });
              }
            }
          }
        } else if (merged.name === "manage_task" && merged.status === "completed") {
          const action = typeof argsRecord?.Action === "string" ? argsRecord.Action : undefined;
          const rawTaskId = typeof argsRecord?.TaskId === "string" ? argsRecord.TaskId : undefined;
          if (action === "kill" && rawTaskId) {
            const mappedId = proc.taskIdByNativeTaskId.get(rawTaskId);
            const task = mappedId ? proc.backgroundTasks.get(mappedId) : undefined;
            if (task && task.status === "running") {
              completeBackgroundTask(context, proc, task, {
                status: "stopped",
                summary: "Background task stopped.",
              });
            }
          }
        } else if (merged.name === "send_message" && normalized.status === "completed") {
          const recipient =
            typeof argsRecord?.Recipient === "string" ? argsRecord.Recipient.trim() : undefined;
          if (recipient) {
            const existing = proc.backgroundTasks.get(antigravitySubagentTaskId(recipient));
            if (existing) {
              if (existing.status !== "running") {
                startOrReviveSubagentTask(context, proc, {
                  conversationId: recipient,
                  title: existing.title,
                });
              }
            } else {
              const parentConversation =
                proc.sessionId ??
                proc.transcript.conversation ??
                conversationId(context.session.resumeCursor);
              if (
                recipient.toLowerCase() !== parentConversation?.toLowerCase() &&
                isAntigravitySubagentConversationId(recipient)
              ) {
                let verifiedCursor: AntigravityTranscriptCursor | null =
                  pendingRevival && pendingRevival.conversationId === recipient
                    ? pendingRevival.cursor
                    : null;
                if (verifiedCursor === null && agyHome) {
                  const subPath = antigravityTranscriptPath(path, {
                    home: agyHome,
                    conversationId: recipient,
                  });
                  if (subPath !== null) {
                    const info = yield* fileSystem
                      .stat(subPath)
                      .pipe(Effect.orElseSucceed(() => null));
                    if (proc.closed || turn.interrupted || turn.settled) return;
                    if (info !== null && info.type === "File") {
                      verifiedCursor = { offset: info.size, skippingLine: false };
                    }
                  }
                }
                if (verifiedCursor !== null) {
                  const currentExisting = proc.backgroundTasks.get(
                    antigravitySubagentTaskId(recipient),
                  );
                  if (!currentExisting || currentExisting.status !== "running") {
                    startOrReviveSubagentTask(context, proc, {
                      conversationId: recipient,
                      title: currentExisting?.title,
                      startedAtMillis: tracked.startedAtMillis,
                      initialCursor: verifiedCursor,
                    });
                  }
                }
              }
            }
          }
        }
      }

      if (countRunningBackgroundTasks(proc) > 0) {
        yield* ensureSessionPoller(context, proc);
      }

      if (turn.synthetic && turn.promptsInFlight === 0) {
        if (isTerminal || tracked.backgrounded) {
          if (hasObservedCurrentTurnPlannerEnd(proc, turn)) {
            turn.plannerEndObserved = true;
          }
          yield* scheduleReactiveTurnSettle(
            context,
            proc,
            turn,
            turn.plannerEndObserved ? "planner_end" : "tool",
          );
        } else {
          yield* cancelReactiveSettle(proc);
        }
      }
    }
  });

  const spawnProcess = Effect.fn("AntigravityAdapter.spawnProcess")(function* (
    context: SessionContext,
    launchConfig: ProcessLaunchConfig,
    options?: {
      readonly ownerTurn?: ActiveTurn | undefined;
      readonly shouldCommit?: (() => boolean) | undefined;
      readonly deferAttach?: boolean | undefined;
    },
  ) {
    const canCommit = () =>
      isContextLive(context) && (options?.shouldCommit ? options.shouldCommit() : true);
    if (!canCommit()) {
      return yield* error("run", "Antigravity session stopped during startup.");
    }
    const args = buildAntigravityAcpArgs({
      skipPermissions: launchConfig.skipPermissions,
      redirectLogToStderr: platform !== "win32",
    });
    // Servers AGY starts inherit the chat's tag.
    const turnEnvironment = withSollaThreadTag(config.environment, context.session.threadId);
    const procScope = yield* Scope.make();
    const stdinQueue = yield* Queue.unbounded<string, Cause.Done>();
    const closedDone = yield* Deferred.make<void>();

    const handle = yield* Effect.gen(function* () {
      const command = yield* resolveSpawnCommand(config.binaryPath, args, {
        env: turnEnvironment,
      });
      return yield* spawner
        .spawn(
          ChildProcess.make(command.command, command.args, {
            shell: command.shell,
            cwd: launchConfig.cwd,
            env: turnEnvironment,
            extendEnv: false,
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
            // Keep force-kill strictly below ProviderCommandReactor's 2-second
            // interruptTurn timeout when escalating an unresponsive child.
            forceKillAfter: "1 second",
          }),
        )
        .pipe(Effect.provideService(Scope.Scope, procScope));
    }).pipe(
      Effect.tapError(() =>
        Effect.all([Queue.shutdown(stdinQueue), Scope.close(procScope, Exit.void)], {
          discard: true,
        }),
      ),
      Effect.mapError((cause) =>
        isAdapterRequestError(cause) ? cause : error("run", String(cause)),
      ),
    );

    const pidNumber = Number(handle.pid);
    const proc: LiveProcess = {
      config: launchConfig,
      scope: procScope,
      pid: Number.isSafeInteger(pidNumber) && pidNumber > 0 ? pidNumber : undefined,
      stdinQueue,
      waitForExit: handle.exitCode.pipe(Effect.ignore),
      closedDone,
      pendingRpc: new Map(),
      inFlightToolCalls: new Map(),
      backgroundTasks: new Map(),
      taskIdByToolCallId: new Map(),
      taskIdByNativeTaskId: new Map(),
      pendingSubagentSpawns: [],
      pendingSubagentRevivals: new Map(),
      thoughtSteps: new Set(),
      usageRecordedTranscriptSteps: new Set(),
      transcript: {
        conversation: undefined,
        cursor: { offset: 0n, skippingLine: false },
        seeded: false,
      },
      nextRpcId: 0,
      sessionId: undefined,
      configOptions: [],
      availableModelIds: new Set(),
      currentModelId: undefined,
      availableModeIds: new Set(),
      currentModeId: undefined,
      supervisorFiber: undefined,
      closeFiber: undefined,
      pollerFiber: undefined,
      livenessHeartbeatAtMillis: 0,
      reactiveSettleFiber: undefined,
      reactiveSettleEpoch: 0,
      lastTranscriptToolActivityStep: -1,
      lastTranscriptSystemMessageStep: -1,
      lastTranscriptPlannerEndStep: -1,
      settledTranscriptToolActivityStep: -1,
      settledTranscriptSystemMessageStep: -1,
      settledTranscriptPlannerEndStep: -1,
      activeTurn: undefined,
      ownerTurn: options?.ownerTurn,
      stderr: "",
      closing: false,
      closed: false,
    };

    if (!canCommit()) {
      yield* closeProcess(context, proc, { graceful: false });
      return yield* error("run", "Antigravity session stopped during startup.");
    }
    context.startingProcesses.add(proc);

    yield* Stream.fromQueue(stdinQueue).pipe(
      Stream.encodeText,
      Stream.run(handle.stdin),
      Effect.ignore,
      Effect.forkIn(procScope),
    );

    const handleLine = Effect.fn("AntigravityAdapter.handleLine")(function* (line: string) {
      const message = parseAntigravityAcpLine(line);
      if (!message) return;
      if (message.kind === "malformed") {
        return yield* error("run", "Antigravity emitted malformed ACP JSON.");
      }
      if (message.kind === "response") {
        const numericId = typeof message.id === "number" ? message.id : Number(message.id);
        const pending = proc.pendingRpc.get(numericId);
        if (!pending) return;
        proc.pendingRpc.delete(numericId);
        if (message.error) {
          Deferred.doneUnsafe(
            pending.deferred,
            Exit.fail(error(pending.method, message.error.message)),
          );
        } else {
          Deferred.doneUnsafe(pending.deferred, Exit.succeed(message.result));
        }
        return;
      }
      if (message.kind === "request") {
        if (message.method === "session/request_permission") {
          yield* handlePermissionRequest(context, proc, message.id, message.params).pipe(
            Effect.ignore,
            Effect.forkIn(proc.scope),
          );
          return;
        }
        if (message.method === "elicitation/create") {
          yield* handleElicitationRequest(context, proc, message.id, message.params).pipe(
            Effect.ignore,
            Effect.forkIn(proc.scope),
          );
          return;
        }
        yield* sendJsonLine(proc, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: `Unsupported client method: ${message.method}` },
        }).pipe(Effect.asVoid);
        return;
      }
      if (message.method === "session/update") {
        yield* handleSessionUpdate(context, proc, message.params);
      }
    });

    const supervisor = Effect.gen(function* () {
      let failure: ProviderAdapterRequestError | undefined;
      const consumeStdout = handle.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach(handleLine),
      );
      const consumeStderr = handle.stderr.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((chunk) =>
          /Run: attempt \d+ failed \(RESOURCE_EXHAUSTED \(code 429\)/.test(chunk)
            ? Effect.fail(
                error(
                  "run",
                  "Antigravity was rejected by Google with RESOURCE_EXHAUSTED (429). Check the account quota or switch accounts before retrying.",
                ),
              )
            : /Run: attempt \d+ failed \(UNAUTHENTICATED \(code 401\)/.test(chunk)
              ? Effect.suspend(() => {
                  const trimmed = chunk.trim();
                  proc.stderr = (proc.stderr + trimmed + "\n").slice(-16_384);
                  return Effect.fail(error("run", trimmed));
                })
              : Effect.sync(() => {
                  // Native logs may contain account details. Keep only direct CLI errors.
                  if (!chunk.startsWith("ERROR: logging before google.Init:")) {
                    proc.stderr = (proc.stderr + chunk + "\n").slice(-16_384);
                  }
                }),
        ),
      );

      yield* Effect.all([consumeStdout, consumeStderr], { concurrency: "unbounded" }).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            if (Cause.hasInterruptsOnly(cause)) return;
            const underlying = Cause.squash(cause);
            failure = isAdapterRequestError(underlying)
              ? underlying
              : error("run", proc.stderr.trim() || String(cause));
          }),
        ),
      );

      if (failure !== undefined) {
        const turn = proc.activeTurn;
        proc.activeTurn = undefined;
        context.startingProcesses.delete(proc);
        proc.closed = true;
        if (context.process === proc) {
          context.process = undefined;
        }
        const isAuthFailure = isAntigravityUnauthenticatedErrorText(failure.detail);
        if (
          turn &&
          isAuthFailure &&
          !turn.settled &&
          !turn.interrupted &&
          !turn.authRecoveryInFlight
        ) {
          // Record the 401 BEFORE failing pending RPCs or awaiting Scope.close so
          // waking prompt watchers and steer cleanup immediately see the 401.
          turn.transientAuthFailure = turn.transientAuthFailure ?? failure.detail;
        }
        failPendingRpcs(proc, failure);
        stopAllRunningBackgroundTasks(
          context,
          proc,
          "Provider session ended before this task finished.",
        );
        yield* cancelPendingApprovals(context);
        if (!proc.closing) {
          proc.closing = true;
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* Queue.shutdown(proc.stdinQueue).pipe(Effect.ignore);
              yield* Scope.close(proc.scope, Exit.void);
            }).pipe(
              Effect.ensuring(Deferred.succeed(proc.closedDone, undefined).pipe(Effect.asVoid)),
            ),
          );
        }
        if (
          turn &&
          !turn.settled &&
          !turn.interrupted &&
          !turn.authRecoveryInFlight &&
          (context.process === undefined || context.process === proc)
        ) {
          if (isAuthFailure) {
            if (turn.promptsInFlight === 0) {
              yield* recoverReactiveTurnAfterTransientAuthError(context, proc, turn).pipe(
                Effect.forkIn(scope),
              );
            }
          } else {
            yield* settleTurn(context, turn, { kind: "failed", failure });
          }
        }
      } else if (!proc.closing) {
        const exitResult = yield* handle.exitCode.pipe(Effect.result);
        const code = exitResult._tag === "Success" ? exitResult.success : "unknown";
        const exitFailure = error(
          "run",
          proc.stderr.trim() || `Antigravity exited ${code} without a successful terminal result.`,
        );
        context.startingProcesses.delete(proc);
        proc.closed = true;
        if (context.process === proc) {
          context.process = undefined;
        }
        failPendingRpcs(proc, exitFailure);
        stopAllRunningBackgroundTasks(
          context,
          proc,
          "Provider session ended before this task finished.",
        );
        yield* cancelPendingApprovals(context);
        const turn = proc.activeTurn;
        if (
          turn &&
          turn.synthetic &&
          !turn.settled &&
          !turn.interrupted &&
          !turn.authRecoveryInFlight
        ) {
          proc.activeTurn = undefined;
          if (
            turn.transientAuthFailure !== null ||
            isAntigravityUnauthenticatedErrorText(exitFailure.detail)
          ) {
            turn.transientAuthFailure = turn.transientAuthFailure ?? exitFailure.detail;
            yield* recoverReactiveTurnAfterTransientAuthError(context, proc, turn).pipe(
              Effect.forkIn(scope),
            );
          } else {
            yield* settleTurn(context, turn, { kind: "failed", failure: exitFailure });
          }
        }
      }
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          context.startingProcesses.delete(proc);
          proc.closed = true;
          if (context.process === proc) {
            context.process = undefined;
          }
          if (!proc.closing) {
            proc.closing = true;
            yield* Effect.gen(function* () {
              failPendingRpcs(
                proc,
                error(
                  "run",
                  proc.stderr.trim() || "Antigravity stopped without a successful terminal result.",
                ),
              );
              stopAllRunningBackgroundTasks(
                context,
                proc,
                "Provider session ended before this task finished.",
              );
              yield* cancelPendingApprovals(context);
              yield* Queue.shutdown(proc.stdinQueue).pipe(Effect.ignore);
              yield* Scope.close(proc.scope, Exit.void);
            }).pipe(
              Effect.ensuring(Deferred.succeed(proc.closedDone, undefined).pipe(Effect.asVoid)),
            );
          }
        }),
      ),
    );

    proc.supervisorFiber = yield* supervisor.pipe(Effect.forkIn(scope));

    // Handshake: initialize -> session/resume (when cursor exists) else session/new.
    const handshake = Effect.gen(function* () {
      yield* sendRpcRequest(proc, "initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          elicitation: {
            form: {},
          },
        },
        clientInfo: { name: "solla-code", version: "0.0.0" },
      });
      const existingConversation = conversationId(context.session.resumeCursor);
      const sessionResult =
        existingConversation !== undefined
          ? yield* sendRpcRequest(proc, "session/resume", {
              sessionId: existingConversation,
              cwd: launchConfig.cwd,
              mcpServers: [],
            })
          : yield* sendRpcRequest(proc, "session/new", {
              cwd: launchConfig.cwd,
              mcpServers: [],
            });
      applySessionMetadata(proc, sessionResult);
      const resolvedSessionId = proc.sessionId ?? existingConversation;
      if (!resolvedSessionId) {
        return yield* error("session/new", "Antigravity ACP did not return a sessionId.");
      }
      if (!canCommit()) {
        return yield* error("run", "Antigravity session stopped during startup.");
      }

      proc.sessionId = resolvedSessionId;

      // Position the transcript cursor at EOF on session attach so earlier
      // turns of a resumed conversation are never re-emitted.
      proc.transcript.conversation = resolvedSessionId;
      proc.transcript.seeded = true;
      if (agyHome) {
        const transcriptPath = antigravityTranscriptPath(path, {
          home: agyHome,
          conversationId: resolvedSessionId,
        });
        proc.transcript.cursor =
          transcriptPath === null
            ? { offset: 0n, skippingLine: false }
            : yield* antigravityTranscriptEnd(transcriptPath).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
              );
      }

      if (!canCommit()) {
        return yield* error("run", "Antigravity session stopped during startup.");
      }

      context.session = {
        ...context.session,
        resumeCursor: { conversationId: resolvedSessionId },
      };

      emit({
        ...base(context.session.threadId),
        type: "session.started",
        payload: {
          resume: { conversationId: resolvedSessionId },
          message: "Antigravity session started.",
        },
      });
    });

    const handshakeResult = yield* handshake.pipe(Effect.result);
    if (handshakeResult._tag === "Failure") {
      yield* closeProcess(context, proc, { graceful: false });
      return yield* handshakeResult.failure;
    }

    if (!canCommit()) {
      yield* closeProcess(context, proc, { graceful: false });
      return yield* error("run", "Antigravity session stopped during startup.");
    }

    if (!options?.deferAttach) {
      if (context.process && context.process !== proc && !context.process.closed) {
        yield* closeProcess(context, context.process, { graceful: false });
      }
      if (!canCommit()) {
        yield* closeProcess(context, proc, { graceful: false });
        return yield* error("run", "Antigravity session stopped during startup.");
      }
      context.startingProcesses.delete(proc);
      context.process = proc;
    }
    return proc;
  });

  const applySessionConfiguration = Effect.fn("AntigravityAdapter.applySessionConfiguration")(
    function* (
      proc: LiveProcess,
      input: {
        readonly model: string | undefined;
        readonly effort: string | undefined;
        readonly mode: "plan" | "auto" | "accept-edits" | "default";
      },
    ) {
      const sessionId = proc.sessionId;
      if (!sessionId) return;

      const setOption = (configId: string, value: string) =>
        sendRpcRequest(proc, "session/set_config_option", {
          sessionId,
          configId,
          value,
        }).pipe(
          Effect.tap((response) =>
            Effect.sync(() => {
              const next = parseAntigravityAcpConfigOptions(asRecord(response)?.configOptions);
              if (next.length > 0) proc.configOptions = next;
            }),
          ),
        );

      if (input.model !== undefined) {
        const { family } = splitAntigravityAcpModel(input.model);
        const modelOption = findAcpConfigOption(proc.configOptions, "model");
        if (modelOption) {
          const targetOption = modelOption.values.includes(input.model)
            ? input.model
            : modelOption.values.includes(family)
              ? family
              : undefined;
          if (targetOption !== undefined) {
            if (modelOption.currentValue !== targetOption) {
              yield* setOption("model", targetOption);
            }
          } else if (proc.currentModelId !== input.model) {
            yield* sendRpcRequest(proc, "session/set_model", {
              sessionId,
              modelId: input.model,
            });
            proc.currentModelId = input.model;
          }
        } else if (proc.currentModelId !== input.model) {
          yield* sendRpcRequest(proc, "session/set_model", {
            sessionId,
            modelId: input.model,
          });
          proc.currentModelId = input.model;
        }
      }

      if (input.effort !== undefined) {
        const thoughtOption = findAcpConfigOption(proc.configOptions, "thought_level");
        if (
          thoughtOption &&
          thoughtOption.values.includes(input.effort) &&
          thoughtOption.currentValue !== input.effort
        ) {
          yield* setOption("thought_level", input.effort);
        }
      }

      const modeOption = findAcpConfigOption(proc.configOptions, "mode");
      if (modeOption && modeOption.values.includes(input.mode)) {
        if (modeOption.currentValue !== input.mode) {
          yield* setOption("mode", input.mode);
          proc.currentModeId = input.mode;
        }
      } else if (proc.availableModeIds.has(input.mode) && proc.currentModeId !== input.mode) {
        yield* sendRpcRequest(proc, "session/set_mode", {
          sessionId,
          modeId: input.mode,
        });
        proc.currentModeId = input.mode;
      }
    },
  );

  const spawnConfiguredProcess = Effect.fn("AntigravityAdapter.spawnConfiguredProcess")(function* (
    context: SessionContext,
    launchConfig: ProcessLaunchConfig,
    sessionConfig: {
      readonly model: string | undefined;
      readonly effort: string | undefined;
      readonly mode: "plan" | "auto" | "accept-edits" | "default";
    },
    options?: {
      readonly ownerTurn?: ActiveTurn | undefined;
      readonly shouldCommit?: (() => boolean) | undefined;
    },
  ) {
    const canCommit = () =>
      isContextLive(context) && (options?.shouldCommit ? options.shouldCommit() : true);
    const fresh = yield* spawnProcess(context, launchConfig, {
      ownerTurn: options?.ownerTurn,
      shouldCommit: options?.shouldCommit,
      deferAttach: true,
    });
    const configured = yield* applySessionConfiguration(fresh, sessionConfig).pipe(Effect.result);
    if (configured._tag === "Failure") {
      yield* closeProcess(context, fresh, { graceful: false });
      return yield* configured.failure;
    }
    if (!canCommit()) {
      yield* closeProcess(context, fresh, { graceful: false });
      return yield* error("run", "Antigravity session stopped during startup.");
    }
    if (context.process && context.process !== fresh && !context.process.closed) {
      yield* closeProcess(context, context.process, { graceful: false });
    }
    if (!canCommit()) {
      yield* closeProcess(context, fresh, { graceful: false });
      return yield* error("run", "Antigravity session stopped during startup.");
    }
    context.startingProcesses.delete(fresh);
    context.process = fresh;
    return fresh;
  });

  const startSession: ProviderAdapterShape<ProviderAdapterRequestError>["startSession"] = Effect.fn(
    "AntigravityAdapter.startSession",
  )(function* (input) {
    const existing = sessions.get(input.threadId);
    if (existing) return existing.session;
    if (input.resumeCursor != null && !conversationId(input.resumeCursor)) {
      return yield* error("startSession", "The Antigravity conversation cursor is invalid.");
    }
    const timestamp = now();
    const session: ProviderSession = {
      provider: ANTIGRAVITY_DRIVER_KIND,
      providerInstanceId: config.instanceId,
      threadId: input.threadId,
      runtimeMode: input.runtimeMode,
      status: "ready",
      cwd: input.cwd ?? config.cwd,
      ...(input.modelSelection ? { model: input.modelSelection.model } : {}),
      ...(input.resumeCursor ? { resumeCursor: input.resumeCursor } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    sessions.set(input.threadId, {
      session,
      admissionLock: Semaphore.makeUnsafe(1),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      claimedTaskLogs: new Set(),
      knownSubagentTitles: new Map(),
      startingProcesses: new Set(),
      settledTokens: 0,
      lastContextWindow: null,
      effort: getModelSelectionStringOptionValue(input.modelSelection, "effort"),
      consecutiveAuthFailureCount: 0,
    });
    return session;
  });

  const interruptActiveTurn = Effect.fn("AntigravityAdapter.interruptActiveTurn")(function* (
    context: SessionContext,
    turnId?: TurnId,
  ) {
    const active = context.active;
    if (!active || (turnId && turnId !== active.id)) return;
    if (active.interrupted) {
      Deferred.doneUnsafe(active.interruptedDeferred, Exit.void);
      yield* settleTurn(context, active, { kind: "interrupted" });
      return;
    }
    active.interrupted = true;
    Deferred.doneUnsafe(active.interruptedDeferred, Exit.void);
    for (const starting of Array.from(context.startingProcesses)) {
      if (starting.ownerTurn === active) {
        yield* closeProcess(context, starting, { graceful: false }).pipe(
          Effect.ignore,
          Effect.forkDetach,
        );
      }
    }
    const proc = context.process;
    let cancelledInProcess = false;

    yield* Effect.ensuring(
      Effect.gen(function* () {
        yield* cancelPendingApprovals(context);
        if (proc && !proc.closed && proc.sessionId !== undefined) {
          yield* cancelReactiveSettle(proc);
          stopAllRunningBackgroundTasks(context, proc, "Stopped when the turn was interrupted.");
          // Cancel in-process via ACP `session/cancel` so the warm `agy acp`
          // process stays alive for subsequent turns with zero server restart.
          yield* sendJsonLine(proc, {
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId: proc.sessionId },
          }).pipe(Effect.ignore);
          if (active.promptsInFlight === 0) {
            // Synthetic reactive turn has no open `session/prompt` RPC to wait on.
            cancelledInProcess = true;
            if (proc.activeTurn === active) {
              proc.activeTurn = undefined;
            }
          } else {
            const drained = yield* Deferred.await(active.allPromptsDone).pipe(
              Effect.timeoutOption(CANCEL_GRACE_TIMEOUT),
            );
            if (Option.isSome(drained) && !proc.closed) {
              cancelledInProcess = true;
              if (proc.activeTurn === active) {
                proc.activeTurn = undefined;
              }
            } else {
              if (proc.activeTurn === active) {
                proc.activeTurn = undefined;
              }
              yield* closeProcess(context, proc, { graceful: false });
            }
          }
        }
      }),
      Effect.gen(function* () {
        // If the caller's interrupt timeout aborted before `session/cancel`
        // completed, detach and kill the wedged child in the background so
        // the next turn starts cleanly on a resumed process.
        if (!cancelledInProcess && proc && !proc.closed) {
          if (proc.activeTurn === active) {
            proc.activeTurn = undefined;
          }
          if (context.process === proc) {
            context.process = undefined;
          }
          yield* closeProcess(context, proc, { graceful: false }).pipe(
            Effect.ignore,
            Effect.forkDetach,
          );
        }
        yield* settleTurn(context, active, { kind: "interrupted" });
      }),
    );
  });

  const interruptTurn: ProviderAdapterShape<ProviderAdapterRequestError>["interruptTurn"] =
    Effect.fn("AntigravityAdapter.interruptTurn")(function* (threadId, turnId) {
      const context = sessions.get(threadId);
      if (!context) return;
      yield* interruptActiveTurn(context, turnId);
    });

  const stopTask: NonNullable<ProviderAdapterShape<ProviderAdapterRequestError>["stopTask"]> =
    Effect.fn("AntigravityAdapter.stopTask")(function* (threadId, taskId) {
      const context = sessions.get(threadId);
      const proc = context?.process;
      if (!context || !proc || proc.closed || proc.sessionId === undefined) return;
      const task = proc.backgroundTasks.get(String(taskId));
      if (!task || task.status !== "running") return;

      // Targeted stop for background shell commands on POSIX: terminate only that
      // command's process group so every other task, subagent, and the warm ACP
      // session remain untouched.
      if (
        task.kind === "command" &&
        task.commandLine &&
        platform !== "win32" &&
        proc.pid !== undefined
      ) {
        const psOutput = yield* spawner
          .string(
            ChildProcess.make("ps", ["-axww", "-o", "pid=,ppid=,pgid=,command="], {
              stdout: "pipe",
              stderr: "ignore",
            }),
          )
          .pipe(
            Effect.timeout("500 millis"),
            Effect.orElseSucceed(() => ""),
          );
        const pgid = matchDescendantCommandProcessGroup({
          rootPid: proc.pid,
          protectedPid: globalThis.process.pid,
          commandLine: task.commandLine,
          psOutput,
        });
        if (pgid !== null) {
          // Mark stopped BEFORE signaling the process group so immediate child
          // exit notifications on ACP stdout cannot race as a natural failure
          // and open a wakeup turn.
          completeBackgroundTask(context, proc, task, {
            status: "stopped",
            summary: "Stopped by the user",
          });
          yield* Effect.try(() => globalThis.process.kill(-pgid, "SIGTERM")).pipe(Effect.ignore);
          yield* Effect.sleep(Duration.millis(150));
          yield* Effect.try(() => globalThis.process.kill(-pgid, "SIGKILL")).pipe(Effect.ignore);
          yield* maybeStopIdlePoller(proc);
          return;
        }
      }

      // Subagents, timers/schedules, workflows, Windows commands, or commands
      // without an unambiguous child process group are cancelled in-process via
      // ACP `session/cancel` while keeping the `agy acp` session warm.
      // Mark tasks stopped BEFORE sending `session/cancel` so an immediate
      // cancellation update cannot race as a natural completion.
      stopAllRunningBackgroundTasks(context, proc, "Stopped by the user");
      yield* sendJsonLine(proc, {
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: proc.sessionId },
      }).pipe(Effect.ignore);
      if (proc.activeTurn?.synthetic && proc.activeTurn.promptsInFlight === 0) {
        yield* settleTurn(context, proc.activeTurn, { kind: "interrupted" });
      } else {
        yield* maybeStopIdlePoller(proc);
      }
    });

  const buildPromptBlocks = Effect.fn("AntigravityAdapter.buildPromptBlocks")(function* (input: {
    readonly rawInput: string | undefined;
    readonly attachments: NonNullable<
      Parameters<ProviderAdapterShape<ProviderAdapterRequestError>["sendTurn"]>[0]["attachments"]
    >;
    readonly interactionMode: "default" | "plan" | "agent" | undefined;
    readonly cwd: string;
  }) {
    const requestedAttachments = input.attachments;
    const resolvedImages: Array<{ readonly path: string; readonly mimeType: string }> = [];
    const resolvedOtherPaths: Array<string> = [];
    for (const attachment of requestedAttachments) {
      if (config.attachmentsDir === undefined) continue;
      const resolved = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      if (!resolved) continue;
      if (attachment.type === "image") {
        resolvedImages.push({ path: resolved, mimeType: attachment.mimeType });
      } else {
        resolvedOtherPaths.push(resolved);
      }
    }
    const resolvedCount = resolvedImages.length + resolvedOtherPaths.length;
    if (requestedAttachments.length > 0 && resolvedCount === 0) {
      return yield* error(
        "sendTurn",
        "Antigravity could not resolve the attached file paths on disk.",
      );
    }
    const trimmedInput = input.rawInput?.trim() ?? "";
    if (trimmedInput.length === 0 && resolvedCount === 0) {
      return yield* error("sendTurn", "A text prompt or attachment is required.");
    }

    const imageBlocks: Array<{
      readonly type: "image";
      readonly data: string;
      readonly mimeType: string;
    }> = [];
    for (const attachment of resolvedImages) {
      const bytes = yield* fileSystem
        .readFile(attachment.path)
        .pipe(
          Effect.mapError((cause) =>
            error(
              "sendTurn",
              `Antigravity could not read attachment '${attachment.path}': ${cause.message}`,
            ),
          ),
        );
      imageBlocks.push({
        type: "image",
        data: Buffer.from(bytes).toString("base64"),
        mimeType: attachment.mimeType,
      });
    }

    // ACP mode enforces Plan/Build permissions, while Solla's own Agent-mode
    // (`AGENT_STOP`) and Plan-mode (`<proposed_plan>`) contracts ride in the prompt.
    const modeInstructions =
      input.interactionMode === "agent" || input.interactionMode === "plan"
        ? `${collaborationModePrompt(input.interactionMode)}\n\n`
        : "";
    const otherAttachmentNote =
      resolvedOtherPaths.length === 0
        ? ""
        : [
            "The user attached files on disk:",
            ...resolvedOtherPaths.map((resolved) => `- ${resolved}`),
          ].join("\n");
    const baseText =
      trimmedInput.length > 0
        ? (input.rawInput ?? trimmedInput)
        : resolvedImages.length === 1
          ? "Please inspect the attached image."
          : resolvedImages.length > 1
            ? `Please inspect the ${resolvedImages.length} attached images.`
            : otherAttachmentNote;
    const textBody =
      otherAttachmentNote.length > 0 && baseText !== otherAttachmentNote
        ? `${baseText}\n\n${otherAttachmentNote}`
        : baseText;
    const promptText = `${modeInstructions}The Solla project working directory is ${encodeString(input.cwd)}. Use that directory explicitly for command tools; AGY's default scratch directory is not this project.\n\n${textBody}`;

    return [{ type: "text" as const, text: promptText }, ...imageBlocks];
  });

  const enqueuePrompt = Effect.fn("AntigravityAdapter.enqueuePrompt")(function* (
    target: LiveProcess,
    promptBlocks: ReadonlyArray<Record<string, unknown>>,
  ) {
    if (!target.sessionId) {
      return yield* error("session/prompt", "Antigravity ACP session has no sessionId.");
    }
    const rpcId = ++target.nextRpcId;
    const deferred = yield* Deferred.make<unknown, ProviderAdapterRequestError>();
    target.pendingRpc.set(rpcId, { method: "session/prompt", deferred });
    const offered = yield* sendJsonLine(target, {
      jsonrpc: "2.0",
      id: rpcId,
      method: "session/prompt",
      params: {
        sessionId: target.sessionId,
        prompt: promptBlocks,
      },
    });
    if (!offered) {
      target.pendingRpc.delete(rpcId);
      return yield* error("session/prompt", "Antigravity ACP input stream closed unexpectedly.");
    }
    return deferred;
  });

  const awaitAuthRetryBackoff = Effect.fn("AntigravityAdapter.awaitAuthRetryBackoff")(function* (
    context: SessionContext,
    active: ActiveTurn,
    detail: string,
  ) {
    if (
      active.interrupted ||
      active.settled ||
      context.active !== active ||
      !isContextLive(context)
    ) {
      return { ok: false as const, kind: "interrupted" as const };
    }
    if (maxAuthRetryAttempts <= 0 || context.consecutiveAuthFailureCount >= maxAuthRetryAttempts) {
      return {
        ok: false as const,
        kind: "exhausted" as const,
        failure: error("run", antigravityAuthExhaustedMessage(maxAuthRetryAttempts)),
      };
    }
    context.consecutiveAuthFailureCount += 1;
    const attempt = context.consecutiveAuthFailureCount;
    const delayMs = Math.max(0, Math.trunc(authRetryDelayMs(attempt)));
    emit({
      ...base(context.session.threadId, active.id),
      type: "session.state.changed",
      payload: {
        state: "running",
        reason: providerOverloadRetryReason({
          attempt,
          maxAttempts: maxAuthRetryAttempts,
          delayMs,
        }),
        detail: {
          status: 401,
          attempt,
          maxAttempts: maxAuthRetryAttempts,
          delayMs,
          detail,
        },
      },
    });
    if (delayMs > 0) {
      yield* Effect.raceFirst(
        Effect.sleep(Duration.millis(delayMs)),
        Deferred.await(active.interruptedDeferred),
      );
    }
    if (
      active.interrupted ||
      active.settled ||
      context.active !== active ||
      !isContextLive(context)
    ) {
      return { ok: false as const, kind: "interrupted" as const };
    }
    return { ok: true as const, attempt, delayMs };
  });

  const settleTurnIfDrained = Effect.fn("AntigravityAdapter.settleTurnIfDrained")(function* (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
  ) {
    if (turn.promptsInFlight > 0) return;
    if (turn.authRecoveryInFlight) return;
    if (
      turn.assistantUsageError === null &&
      turn.transientAuthFailure !== null &&
      !turn.interrupted &&
      !turn.settled
    ) {
      if (proc.activeTurn === turn) {
        proc.activeTurn = undefined;
      }
      yield* recoverReactiveTurnAfterTransientAuthError(context, proc, turn).pipe(
        Effect.forkIn(scope),
      );
      return;
    }
    Deferred.doneUnsafe(turn.allPromptsDone, Exit.void);
    if (turn.interrupted || turn.settled) return;

    // One last transcript pass before `turn.completed` so thoughts and newly
    // spawned background tasks / subagents land in order before turn completion.
    const pollOutcome = yield* pollSessionState(context, proc, { settlingTurn: true });
    if (turn.interrupted || turn.settled) return;

    if (proc.activeTurn === turn) {
      proc.activeTurn = undefined;
    }

    if (turn.lastStopReason === "cancelled") {
      yield* settleTurn(context, turn, { kind: "interrupted" });
      return;
    }

    if (turn.lastError !== undefined) {
      yield* settleTurn(context, turn, { kind: "failed", failure: turn.lastError });
      return;
    }

    if (!turn.textReceived && turn.lastPermissionError !== null) {
      yield* settleTurn(context, turn, {
        kind: "failed",
        failure: error(
          "run",
          `Antigravity stopped because a command was blocked by permissions (${turn.lastPermissionError}). Switch this thread to Full Access to allow unsandboxed commands.`,
        ),
      });
      return;
    }

    yield* settleTurn(context, turn, { kind: "completed", usage: turn.accumulatedUsage });
    if (
      turn.assistantUsageError === null &&
      pollOutcome.completedBackgroundTaskDuringSettle &&
      !proc.closed &&
      !hasLiveActiveTurn(context, proc)
    ) {
      const wakeupTurn = yield* openReactiveTurn(context, proc, {
        source: pollOutcome.sawWakeupSystemMessageDuringSettle
          ? "wakeup_transcript"
          : "wakeup_pending_transcript",
      });
      yield* scheduleReactiveTurnSettle(context, proc, wakeupTurn, "wakeup");
    }
  });

  const finishPromptInTurn = Effect.fn("AntigravityAdapter.finishPromptInTurn")(function* (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
    outcome:
      | { readonly ok: true; readonly result: unknown }
      | { readonly ok: false; readonly failure: ProviderAdapterRequestError },
  ) {
    if (outcome.ok) {
      const resultRecord = asRecord(outcome.result);
      const stopReason =
        typeof resultRecord?.stopReason === "string" ? resultRecord.stopReason : undefined;
      if (stopReason !== undefined) {
        turn.lastStopReason = stopReason;
      }
      const promptUsage = parseAntigravityAcpPromptUsage(resultRecord?.usage);
      if (promptUsage) {
        turn.accumulatedUsage = sumAntigravityAcpUsage(turn.accumulatedUsage, promptUsage);
        turn.lastPromptUsage = promptUsage;
        context.settledTokens += acpUsageTotalTokens(promptUsage);
      }
    } else {
      turn.lastError = outcome.failure;
    }

    turn.promptsInFlight = Math.max(0, turn.promptsInFlight - 1);
    if (turn.promptsInFlight > 0) {
      // Another steered `session/prompt` is still running on this turn.
      // `agy acp` resolves the earlier prompt immediately when steered; do not
      // settle until the last prompt in flight completes.
      return;
    }

    yield* settleTurnIfDrained(context, proc, turn);
  });

  const watchPromptInTurn = Effect.fn("AntigravityAdapter.watchPromptInTurn")(function* (input: {
    readonly context: SessionContext;
    readonly initialProc: LiveProcess;
    readonly initialDeferred: Deferred.Deferred<unknown, ProviderAdapterRequestError>;
    readonly active: ActiveTurn;
    readonly launchConfig: ProcessLaunchConfig;
    readonly model: string | undefined;
    readonly effort: string | undefined;
    readonly mode: "plan" | "auto" | "accept-edits" | "default";
    readonly initialPromptBlocks: ReadonlyArray<Record<string, unknown>>;
    readonly canRespawnOnEarlyExit: boolean;
  }) {
    const { context, active, launchConfig, model, effort, mode, initialPromptBlocks } = input;
    let currentProc = input.initialProc;
    let currentDeferred = input.initialDeferred;
    let canRespawnOnEarlyExit = input.canRespawnOnEarlyExit;

    const canCommitTurn = () =>
      isContextLive(context) && !active.interrupted && !active.settled && context.active === active;

    const respawnAfterTransientAuthFailure = Effect.fn(
      "AntigravityAdapter.respawnAfterTransientAuthFailure",
    )(function* (initialDetail: string) {
      let authDetail = initialDetail.trim();
      while (true) {
        if (currentProc.activeTurn === active) {
          currentProc.activeTurn = undefined;
        }
        // Always await prior process teardown (`closedDone`) before spawning a
        // replacement with `session/resume` so the old child cannot overlap.
        yield* closeProcess(context, currentProc, { graceful: false });
        const backoff = yield* awaitAuthRetryBackoff(context, active, authDetail);
        if (!backoff.ok) {
          return backoff;
        }
        const respawned = yield* spawnConfiguredProcess(
          context,
          launchConfig,
          {
            model: active.model ?? model,
            effort: context.effort ?? effort,
            mode,
          },
          { ownerTurn: active, shouldCommit: canCommitTurn },
        ).pipe(Effect.result);
        if (respawned._tag === "Failure") {
          if (isAntigravityUnauthenticatedErrorText(respawned.failure.detail) && canCommitTurn()) {
            authDetail = respawned.failure.detail;
            continue;
          }
          if (!canCommitTurn()) {
            return { ok: false as const, kind: "interrupted" as const };
          }
          return { ok: false as const, kind: "failed" as const, failure: respawned.failure };
        }
        const freshProc = respawned.success;
        if (!canCommitTurn()) {
          if (
            (context.process === freshProc &&
              (context.active === undefined || context.active === active)) ||
            !isContextLive(context)
          ) {
            yield* closeProcess(context, freshProc, { graceful: false });
          }
          return { ok: false as const, kind: "interrupted" as const };
        }
        currentProc = freshProc;
        active.baselineToolActivityStep = currentProc.settledTranscriptToolActivityStep;
        active.baselineSystemMessageStep = currentProc.settledTranscriptSystemMessageStep;
        active.baselinePlannerEndStep = currentProc.settledTranscriptPlannerEndStep;
        currentProc.activeTurn = active;
        yield* ensureSessionPoller(context, currentProc);
        if (!canCommitTurn()) {
          if (currentProc.activeTurn === active) {
            currentProc.activeTurn = undefined;
          }
          if (
            (context.process === currentProc &&
              (context.active === undefined || context.active === active)) ||
            !isContextLive(context)
          ) {
            yield* closeProcess(context, currentProc, { graceful: false });
          }
          return { ok: false as const, kind: "interrupted" as const };
        }
        const retryPromptBlocks =
          active.toolCallsSeen > 0 || active.textReceived
            ? [{ type: "text" as const, text: ANTIGRAVITY_AUTH_CONTINUATION_PROMPT }]
            : (active.latestPromptBlocks ?? initialPromptBlocks);
        const retried = yield* enqueuePrompt(currentProc, retryPromptBlocks).pipe(Effect.result);
        if (retried._tag === "Failure") {
          const retryAuthDetail =
            active.transientAuthFailure ??
            (isAntigravityUnauthenticatedErrorText(retried.failure.detail)
              ? retried.failure.detail
              : isAntigravityUnauthenticatedErrorText(currentProc.stderr)
                ? currentProc.stderr.trim()
                : null);
          if (retryAuthDetail !== null && canCommitTurn()) {
            authDetail = retryAuthDetail;
            continue;
          }
          if (!canCommitTurn()) {
            if (currentProc.activeTurn === active) {
              currentProc.activeTurn = undefined;
            }
            if (
              (context.process === currentProc &&
                (context.active === undefined || context.active === active)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, currentProc, { graceful: false });
            }
            return { ok: false as const, kind: "interrupted" as const };
          }
          return { ok: false as const, kind: "failed" as const, failure: retried.failure };
        }
        active.promptsInFlight = 1;
        return { ok: true as const, proc: currentProc, deferred: retried.success };
      }
    });

    const recoverAuthFailure = Effect.fn("AntigravityAdapter.recoverAuthFailure")(function* (
      authDetail: string,
    ) {
      active.authRecoveryInFlight = true;
      active.transientAuthFailure = null;
      active.assistantWarningBuffer = "";
      active.suppressingAuthErrorSegment = false;
      const recovered = yield* respawnAfterTransientAuthFailure(authDetail).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            active.authRecoveryInFlight = false;
          }),
        ),
      );
      if (recovered.ok) {
        currentProc = recovered.proc;
        currentDeferred = recovered.deferred;
        active.promptsInFlight = 1;
        canRespawnOnEarlyExit = false;
        return true;
      }
      if (recovered.kind === "interrupted") {
        active.promptsInFlight = 0;
        yield* settleTurn(context, active, { kind: "interrupted" });
        return false;
      }
      active.promptsInFlight = 0;
      yield* settleTurn(context, active, { kind: "failed", failure: recovered.failure });
      return false;
    });

    while (true) {
      const result = yield* Deferred.await(currentDeferred).pipe(Effect.result);

      if (
        active.authRecoveryInFlight ||
        (context.process !== undefined && currentProc !== context.process)
      ) {
        // Another prompt watcher on this turn already owns transient 401 recovery
        // (or already attached a replacement process whose `promptsInFlight` was
        // reset to 1). Exit quietly without mutating the recovered turn's count.
        return;
      }

      const authDetail =
        active.transientAuthFailure ??
        (result._tag === "Failure" && isAntigravityUnauthenticatedErrorText(result.failure.detail)
          ? result.failure.detail
          : null);

      if (authDetail !== null && canCommitTurn()) {
        if (result._tag === "Success") {
          const resultRecord = asRecord(result.success);
          const promptUsage = parseAntigravityAcpPromptUsage(resultRecord?.usage);
          if (promptUsage) {
            active.accumulatedUsage = sumAntigravityAcpUsage(active.accumulatedUsage, promptUsage);
            active.lastPromptUsage = promptUsage;
            context.settledTokens += acpUsageTotalTokens(promptUsage);
          }
        }
        if (yield* recoverAuthFailure(authDetail)) {
          continue;
        }
        return;
      }

      if (
        result._tag === "Failure" &&
        canRespawnOnEarlyExit &&
        currentProc.closed &&
        !active.sawServerActivity &&
        canCommitTurn() &&
        active.promptsInFlight === 1
      ) {
        canRespawnOnEarlyExit = false;
        const respawned = yield* spawnConfiguredProcess(
          context,
          launchConfig,
          {
            model: active.model ?? model,
            effort: context.effort ?? effort,
            mode,
          },
          { ownerTurn: active, shouldCommit: canCommitTurn },
        ).pipe(Effect.result);
        if (respawned._tag === "Success") {
          if (!canCommitTurn()) {
            if (
              (context.process === respawned.success &&
                (context.active === undefined || context.active === active)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, respawned.success, { graceful: false });
            }
            active.promptsInFlight = 0;
            yield* settleTurn(context, active, { kind: "interrupted" });
            return;
          }
          if (currentProc.activeTurn === active) {
            currentProc.activeTurn = undefined;
          }
          currentProc = respawned.success;
          currentProc.activeTurn = active;
          yield* ensureSessionPoller(context, currentProc);
          if (!canCommitTurn()) {
            if (currentProc.activeTurn === active) {
              currentProc.activeTurn = undefined;
            }
            if (
              (context.process === currentProc &&
                (context.active === undefined || context.active === active)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, currentProc, { graceful: false });
            }
            active.promptsInFlight = 0;
            yield* settleTurn(context, active, { kind: "interrupted" });
            return;
          }
          const retried = yield* enqueuePrompt(
            currentProc,
            active.latestPromptBlocks ?? initialPromptBlocks,
          ).pipe(Effect.result);
          if (retried._tag === "Success") {
            currentDeferred = retried.success;
            continue;
          }
          const earlyRetryAuthDetail =
            active.transientAuthFailure ??
            (isAntigravityUnauthenticatedErrorText(retried.failure.detail)
              ? retried.failure.detail
              : isAntigravityUnauthenticatedErrorText(currentProc.stderr)
                ? currentProc.stderr.trim()
                : null);
          if (earlyRetryAuthDetail !== null && canCommitTurn()) {
            if (yield* recoverAuthFailure(earlyRetryAuthDetail)) {
              continue;
            }
            return;
          }
          yield* finishPromptInTurn(context, currentProc, active, {
            ok: false,
            failure: retried.failure,
          });
          return;
        }
        if (isAntigravityUnauthenticatedErrorText(respawned.failure.detail) && canCommitTurn()) {
          if (yield* recoverAuthFailure(respawned.failure.detail)) {
            continue;
          }
          return;
        }
        if (!canCommitTurn()) {
          active.promptsInFlight = 0;
          yield* settleTurn(context, active, { kind: "interrupted" });
          return;
        }
        yield* finishPromptInTurn(context, currentProc, active, {
          ok: false,
          failure: respawned.failure,
        });
        return;
      }

      yield* finishPromptInTurn(
        context,
        currentProc,
        active,
        result._tag === "Success"
          ? { ok: true, result: result.success }
          : { ok: false, failure: result.failure },
      );
      return;
    }
  });

  const recoverReactiveTurnAfterTransientAuthError = (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const canCommitTurn = () =>
        isContextLive(context) && !turn.interrupted && !turn.settled && context.active === turn;
      if (!canCommitTurn() || turn.authRecoveryInFlight) return;
      const authDetail = (turn.transientAuthFailure ?? "UNAUTHENTICATED (code 401)").trim();
      turn.authRecoveryInFlight = true;
      turn.transientAuthFailure = null;
      turn.assistantWarningBuffer = "";
      turn.suppressingAuthErrorSegment = false;

      const launchConfig: ProcessLaunchConfig = {
        skipPermissions: context.session.runtimeMode === "full-access",
        cwd: context.session.cwd ?? config.cwd,
      };
      const mode = antigravityAcpModeForTurn({
        interactionMode: undefined,
        runtimeMode: context.session.runtimeMode,
      });
      const continuationPromptBlocks = [
        { type: "text" as const, text: ANTIGRAVITY_AUTH_CONTINUATION_PROMPT },
      ];

      const recovered = yield* Effect.gen(function* () {
        yield* cancelReactiveSettle(proc);
        let currentProc = proc;
        let currentDetail = authDetail;
        while (true) {
          if (currentProc.activeTurn === turn) {
            currentProc.activeTurn = undefined;
          }
          yield* closeProcess(context, currentProc, { graceful: false });
          const backoff = yield* awaitAuthRetryBackoff(context, turn, currentDetail);
          if (!backoff.ok) {
            return backoff;
          }
          const respawned = yield* spawnConfiguredProcess(
            context,
            launchConfig,
            {
              model: turn.model ?? context.session.model,
              effort: context.effort,
              mode,
            },
            { ownerTurn: turn, shouldCommit: canCommitTurn },
          ).pipe(Effect.result);
          if (respawned._tag === "Failure") {
            if (
              isAntigravityUnauthenticatedErrorText(respawned.failure.detail) &&
              canCommitTurn()
            ) {
              currentDetail = respawned.failure.detail;
              continue;
            }
            if (!canCommitTurn()) {
              return { ok: false as const, kind: "interrupted" as const };
            }
            return { ok: false as const, kind: "failed" as const, failure: respawned.failure };
          }
          const freshProc = respawned.success;
          if (!canCommitTurn()) {
            if (
              (context.process === freshProc &&
                (context.active === undefined || context.active === turn)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, freshProc, { graceful: false });
            }
            return { ok: false as const, kind: "interrupted" as const };
          }
          currentProc = freshProc;
          turn.baselineToolActivityStep = currentProc.settledTranscriptToolActivityStep;
          turn.baselineSystemMessageStep = currentProc.settledTranscriptSystemMessageStep;
          turn.baselinePlannerEndStep = currentProc.settledTranscriptPlannerEndStep;
          currentProc.activeTurn = turn;
          yield* ensureSessionPoller(context, currentProc);
          if (!canCommitTurn()) {
            if (currentProc.activeTurn === turn) {
              currentProc.activeTurn = undefined;
            }
            if (
              (context.process === currentProc &&
                (context.active === undefined || context.active === turn)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, currentProc, { graceful: false });
            }
            return { ok: false as const, kind: "interrupted" as const };
          }
          const retried = yield* enqueuePrompt(currentProc, continuationPromptBlocks).pipe(
            Effect.result,
          );
          if (retried._tag === "Failure") {
            const retryAuthDetail =
              turn.transientAuthFailure ??
              (isAntigravityUnauthenticatedErrorText(retried.failure.detail)
                ? retried.failure.detail
                : isAntigravityUnauthenticatedErrorText(currentProc.stderr)
                  ? currentProc.stderr.trim()
                  : null);
            if (retryAuthDetail !== null && canCommitTurn()) {
              currentDetail = retryAuthDetail;
              continue;
            }
            if (!canCommitTurn()) {
              if (currentProc.activeTurn === turn) {
                currentProc.activeTurn = undefined;
              }
              if (
                (context.process === currentProc &&
                  (context.active === undefined || context.active === turn)) ||
                !isContextLive(context)
              ) {
                yield* closeProcess(context, currentProc, { graceful: false });
              }
              return { ok: false as const, kind: "interrupted" as const };
            }
            return { ok: false as const, kind: "failed" as const, failure: retried.failure };
          }
          turn.synthetic = false;
          turn.promptsInFlight = 1;
          turn.latestPromptBlocks = continuationPromptBlocks;
          return { ok: true as const, proc: currentProc, deferred: retried.success };
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            turn.authRecoveryInFlight = false;
          }),
        ),
      );

      if (!recovered.ok) {
        if (recovered.kind === "interrupted") {
          yield* settleTurn(context, turn, { kind: "interrupted" });
        } else {
          yield* settleTurn(context, turn, { kind: "failed", failure: recovered.failure });
        }
        return;
      }

      yield* watchPromptInTurn({
        context,
        initialProc: recovered.proc,
        initialDeferred: recovered.deferred,
        active: turn,
        launchConfig,
        model: turn.model ?? context.session.model,
        effort: context.effort,
        mode,
        initialPromptBlocks: continuationPromptBlocks,
        canRespawnOnEarlyExit: false,
      });
    });

  const sendTurn: ProviderAdapterShape<ProviderAdapterRequestError>["sendTurn"] = Effect.fn(
    "AntigravityAdapter.sendTurn",
  )(function* (input, options) {
    const context = sessions.get(input.threadId);
    if (!context) return yield* error("sendTurn", "Session not found.");

    return yield* context.admissionLock.withPermit(
      Effect.uninterruptibleMask(() =>
        Effect.gen(function* () {
          const liveContext = sessions.get(input.threadId);
          if (!liveContext || liveContext !== context) {
            return yield* error("sendTurn", "Session not found.");
          }

          const liveSteerTarget = input.liveSteerTarget;
          if (liveSteerTarget !== undefined) {
            const active = context.active;
            const proc = context.process;
            if (
              liveSteerTarget.providerInstanceId !== config.instanceId ||
              !active ||
              active.settled ||
              active.interrupted ||
              active.authRecoveryInFlight ||
              active.transientAuthFailure !== null ||
              active.id !== liveSteerTarget.activeTurnId ||
              context.session.status !== "running" ||
              !proc ||
              proc.closed ||
              proc.sessionId === undefined
            ) {
              return yield* error(
                "turn/steer",
                `Live steer target '${liveSteerTarget.activeTurnId}' is no longer the active Antigravity turn for thread '${input.threadId}'.`,
              );
            }
          }

          const model = input.modelSelection?.model ?? context.session.model;
          const selectedEffort =
            getModelSelectionStringOptionValue(input.modelSelection, "effort") ??
            (input.modelSelection ? undefined : context.effort);
          const effort =
            selectedEffort ?? (model ? splitAntigravityAcpModel(model).effort : undefined);
          if (effort !== undefined && !ANTIGRAVITY_EFFORT_LEVELS.has(effort)) {
            return yield* error(
              "sendTurn",
              "Antigravity effort must be low, medium, high, or xhigh.",
            );
          }

          const cwd = context.session.cwd ?? config.cwd;
          const promptBlocks = yield* buildPromptBlocks({
            rawInput: input.input,
            attachments: input.attachments ?? [],
            interactionMode: input.interactionMode,
            cwd,
          });
          if (!isContextLive(context)) {
            return yield* error("sendTurn", "Session not found.");
          }

          const desiredMode = antigravityAcpModeForTurn({
            interactionMode: input.interactionMode,
            runtimeMode: context.session.runtimeMode,
          });

          // If a quiescent synthetic reactive turn is only waiting on its settle
          // debounce and the user sent a fresh non-steer turn, settle it cleanly first.
          if (
            liveSteerTarget === undefined &&
            context.active &&
            context.active.synthetic &&
            !context.active.authRecoveryInFlight &&
            context.active.transientAuthFailure === null &&
            context.active.promptsInFlight === 0 &&
            (context.active.textSinceLastTool || context.active.plannerEndObserved) &&
            !hasPendingInteractions(context) &&
            context.process &&
            !hasOpenForegroundToolCalls(context.process, context.active.id)
          ) {
            yield* settleTurn(context, context.active, {
              kind: "completed",
              usage: context.active.accumulatedUsage,
            });
          }

          // Steer path: join the active turn on the same warm `agy acp` process.
          const steeringTurn =
            liveSteerTarget !== undefined
              ? context.active
              : context.active &&
                  !context.active.settled &&
                  !context.active.interrupted &&
                  (context.active.promptsInFlight > 0 ||
                    context.active.synthetic ||
                    context.active.authRecoveryInFlight ||
                    context.active.transientAuthFailure !== null)
                ? context.active
                : undefined;

          if (steeringTurn) {
            if (steeringTurn.authRecoveryInFlight || steeringTurn.transientAuthFailure !== null) {
              return yield* error(
                "turn/steer",
                "Antigravity is retrying after a transient authentication error.",
              );
            }
            const proc = context.process;
            if (!proc || proc.closed || proc.sessionId === undefined) {
              return yield* error("turn/steer", "Antigravity ACP process is no longer running.");
            }
            yield* cancelReactiveSettle(proc);
            const wasSynthetic = steeringTurn.synthetic;
            // Reserve a prompt slot immediately so the superseded prompt resolving
            // from `agy acp` cannot settle the turn before our steer completes.
            steeringTurn.synthetic = false;
            steeringTurn.promptsInFlight += 1;

            const releaseReservedSteerSlot = (failure?: ProviderAdapterRequestError) =>
              Effect.gen(function* () {
                if (
                  steeringTurn.authRecoveryInFlight ||
                  (context.process !== undefined && context.process !== proc)
                ) {
                  // A 401 recovery fiber already took ownership of this turn (or
                  // replaced `proc` with a fresh process). Do not corrupt its
                  // `promptsInFlight`, `transientAuthFailure`, or `lastError`.
                  return;
                }
                steeringTurn.promptsInFlight = Math.max(0, steeringTurn.promptsInFlight - 1);
                const stderrText = proc.stderr.trim();
                const effectiveFailure =
                  failure ??
                  (proc.closed && !steeringTurn.interrupted && !steeringTurn.settled
                    ? error(
                        "run",
                        stderrText ||
                          "Antigravity ACP process exited before the steer prompt could be sent.",
                      )
                    : undefined);
                if (
                  effectiveFailure &&
                  isAntigravityUnauthenticatedErrorText(effectiveFailure.detail)
                ) {
                  steeringTurn.transientAuthFailure =
                    steeringTurn.transientAuthFailure ?? effectiveFailure.detail;
                } else if (
                  stderrText.length > 0 &&
                  isAntigravityUnauthenticatedErrorText(stderrText)
                ) {
                  steeringTurn.transientAuthFailure =
                    steeringTurn.transientAuthFailure ?? stderrText;
                }
                if (
                  steeringTurn.promptsInFlight === 0 &&
                  wasSynthetic &&
                  steeringTurn.transientAuthFailure === null &&
                  !steeringTurn.interrupted &&
                  !steeringTurn.settled
                ) {
                  if (proc.closed && effectiveFailure) {
                    steeringTurn.lastError = steeringTurn.lastError ?? effectiveFailure;
                  } else if (!proc.closed) {
                    // Rejecting the steer config on a live reactive turn must not
                    // prematurely settle the reactive turn as completed, and must
                    // re-arm its reactive settle timer so it never wedges running.
                    steeringTurn.synthetic = true;
                    if (
                      proc.activeTurn === steeringTurn &&
                      !hasPendingInteractions(context) &&
                      !hasOpenForegroundToolCalls(proc, steeringTurn.id)
                    ) {
                      if (hasObservedCurrentTurnPlannerEnd(proc, steeringTurn)) {
                        steeringTurn.plannerEndObserved = true;
                      }
                      yield* scheduleReactiveTurnSettle(
                        context,
                        proc,
                        steeringTurn,
                        steeringTurn.plannerEndObserved
                          ? "planner_end"
                          : steeringTurn.textSinceLastTool ||
                              steeringTurn.assistantWarningBuffer.length > 0
                            ? "text"
                            : steeringTurn.sawServerActivity || steeringTurn.toolCallsSeen > 0
                              ? "tool"
                              : "wakeup",
                      );
                    }
                    return;
                  }
                } else if (
                  steeringTurn.promptsInFlight === 0 &&
                  proc.closed &&
                  effectiveFailure &&
                  steeringTurn.transientAuthFailure === null &&
                  !steeringTurn.interrupted &&
                  !steeringTurn.settled
                ) {
                  steeringTurn.lastError = steeringTurn.lastError ?? effectiveFailure;
                }
                yield* settleTurnIfDrained(context, proc, steeringTurn);
              });

            const configResult = yield* applySessionConfiguration(proc, {
              model,
              effort,
              mode: desiredMode,
            }).pipe(Effect.result);
            if (configResult._tag === "Failure") {
              yield* releaseReservedSteerSlot(configResult.failure);
              return yield* configResult.failure;
            }

            if (
              steeringTurn.interrupted ||
              steeringTurn.settled ||
              steeringTurn.authRecoveryInFlight ||
              steeringTurn.transientAuthFailure !== null ||
              proc.closed
            ) {
              yield* releaseReservedSteerSlot();
              return yield* error(
                "turn/steer",
                "Antigravity turn ended before the steer prompt could be sent.",
              );
            }

            const steerPromptResult = yield* enqueuePrompt(proc, promptBlocks).pipe(Effect.result);
            if (steerPromptResult._tag === "Failure") {
              yield* releaseReservedSteerSlot(steerPromptResult.failure);
              return yield* error("turn/steer", steerPromptResult.failure.detail);
            }

            steeringTurn.latestPromptBlocks = promptBlocks;
            if (model !== undefined) {
              steeringTurn.model = model;
              context.session = { ...context.session, model, updatedAt: now() };
            }
            context.effort = effort;

            yield* options?.onNativeDispatch ?? Effect.void;
            if (input.messageId) {
              emit({
                ...base(input.threadId, steeringTurn.id),
                type: "message.delivered",
                payload: { messageId: input.messageId },
              });
            }

            yield* watchPromptInTurn({
              context,
              initialProc: proc,
              initialDeferred: steerPromptResult.success,
              active: steeringTurn,
              launchConfig: proc.config,
              model,
              effort,
              mode: desiredMode,
              initialPromptBlocks: promptBlocks,
              canRespawnOnEarlyExit: false,
            }).pipe(Effect.forkIn(scope));

            return {
              threadId: input.threadId,
              turnId: steeringTurn.id,
              resumeCursor: context.session.resumeCursor,
            };
          }

          // Fresh turn path.
          const launchConfig: ProcessLaunchConfig = {
            skipPermissions: context.session.runtimeMode === "full-access",
            cwd,
          };

          const active = yield* makeActiveTurn({
            model,
            synthetic: false,
            promptsInFlight: 1,
            proc: context.process,
          });
          active.latestPromptBlocks = promptBlocks;
          context.active = active;
          context.effort = effort;
          context.session = {
            ...context.session,
            status: "running",
            ...(model !== undefined ? { model } : {}),
            activeTurnId: active.id,
            updatedAt: now(),
          };

          const canCommitFreshTurn = () =>
            isContextLive(context) &&
            !active.interrupted &&
            !active.settled &&
            context.active === active;

          const ensureWarmProcess = Effect.fn("AntigravityAdapter.ensureWarmProcess")(function* () {
            while (true) {
              if (!canCommitFreshTurn()) {
                return yield* error(
                  "sendTurn",
                  "Antigravity turn was interrupted before dispatch.",
                );
              }
              let proc = context.process;
              let reused = false;
              if (proc && (proc.closed || !sameLaunchConfig(proc.config, launchConfig))) {
                yield* closeProcess(context, proc, { graceful: true });
                proc = undefined;
              }
              if (proc && !proc.closed && proc.sessionId !== undefined) {
                reused = true;
                proc.stderr = "";
                const applied = yield* applySessionConfiguration(proc, {
                  model,
                  effort,
                  mode: desiredMode,
                }).pipe(Effect.result);
                if (applied._tag === "Success" && !proc.closed) {
                  return { proc, reused };
                }
                // Idle process died right as we tried to reuse it; respawn once with session/resume.
                yield* closeProcess(context, proc, { graceful: false });
              }
              if (!canCommitFreshTurn()) {
                return yield* error(
                  "sendTurn",
                  "Antigravity turn was interrupted before dispatch.",
                );
              }
              const freshResult = yield* spawnConfiguredProcess(
                context,
                launchConfig,
                {
                  model,
                  effort,
                  mode: desiredMode,
                },
                { ownerTurn: active, shouldCommit: canCommitFreshTurn },
              ).pipe(Effect.result);
              if (freshResult._tag === "Success") {
                return { proc: freshResult.success, reused: false };
              }
              if (
                isAntigravityUnauthenticatedErrorText(freshResult.failure.detail) &&
                canCommitFreshTurn()
              ) {
                active.authRecoveryInFlight = true;
                const backoff = yield* awaitAuthRetryBackoff(
                  context,
                  active,
                  freshResult.failure.detail,
                ).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      active.authRecoveryInFlight = false;
                    }),
                  ),
                );
                if (backoff.ok) {
                  continue;
                }
                if (backoff.kind === "interrupted") {
                  return yield* error(
                    "sendTurn",
                    "Antigravity turn was interrupted before dispatch.",
                  );
                }
                return yield* backoff.failure;
              }
              return yield* freshResult.failure;
            }
          });

          const ensured = yield* ensureWarmProcess().pipe(Effect.result);
          if (ensured._tag === "Failure") {
            active.promptsInFlight = 0;
            if (active.interrupted || !isContextLive(context)) {
              yield* settleTurn(context, active, { kind: "interrupted" });
            } else {
              yield* settleTurn(context, active, { kind: "failed", failure: ensured.failure });
            }
            return yield* ensured.failure;
          }

          let { proc, reused } = ensured.success;
          if (!canCommitFreshTurn()) {
            if (!reused || !isContextLive(context)) {
              yield* closeProcess(context, proc, { graceful: false });
            }
            active.promptsInFlight = 0;
            yield* settleTurn(context, active, { kind: "interrupted" });
            return yield* error("sendTurn", "Antigravity turn was interrupted before dispatch.");
          }

          emit({
            ...base(input.threadId, active.id),
            type: "turn.started",
            payload: model ? { model } : {},
          });

          active.baselineToolActivityStep = proc.settledTranscriptToolActivityStep;
          active.baselineSystemMessageStep = proc.settledTranscriptSystemMessageStep;
          active.baselinePlannerEndStep = proc.settledTranscriptPlannerEndStep;
          proc.activeTurn = active;

          let promptDeferredResult = yield* enqueuePrompt(proc, promptBlocks).pipe(Effect.result);
          if (promptDeferredResult._tag === "Failure" && reused && canCommitFreshTurn()) {
            yield* closeProcess(context, proc, { graceful: false });
            const respawned = yield* ensureWarmProcess().pipe(Effect.result);
            if (respawned._tag === "Failure") {
              active.promptsInFlight = 0;
              if (active.interrupted || !isContextLive(context)) {
                yield* settleTurn(context, active, { kind: "interrupted" });
              } else {
                yield* settleTurn(context, active, { kind: "failed", failure: respawned.failure });
              }
              return yield* respawned.failure;
            }
            proc = respawned.success.proc;
            if (!canCommitFreshTurn()) {
              yield* closeProcess(context, proc, { graceful: false });
              active.promptsInFlight = 0;
              yield* settleTurn(context, active, { kind: "interrupted" });
              return yield* error("sendTurn", "Antigravity turn was interrupted before dispatch.");
            }
            reused = false;
            active.baselineToolActivityStep = proc.settledTranscriptToolActivityStep;
            active.baselineSystemMessageStep = proc.settledTranscriptSystemMessageStep;
            active.baselinePlannerEndStep = proc.settledTranscriptPlannerEndStep;
            proc.activeTurn = active;
            promptDeferredResult = yield* enqueuePrompt(proc, promptBlocks).pipe(Effect.result);
          }

          if (promptDeferredResult._tag === "Failure") {
            active.promptsInFlight = 0;
            if (active.interrupted || !isContextLive(context)) {
              yield* settleTurn(context, active, { kind: "interrupted" });
            } else {
              yield* settleTurn(context, active, {
                kind: "failed",
                failure: promptDeferredResult.failure,
              });
            }
            return yield* promptDeferredResult.failure;
          }

          const initialDeferred = promptDeferredResult.success;
          yield* options?.onNativeDispatch ?? Effect.void;
          if (input.messageId) {
            emit({
              ...base(input.threadId, active.id),
              type: "message.delivered",
              payload: { messageId: input.messageId },
            });
          }

          yield* ensureSessionPoller(context, proc);

          yield* watchPromptInTurn({
            context,
            initialProc: proc,
            initialDeferred,
            active,
            launchConfig,
            model,
            effort,
            mode: desiredMode,
            initialPromptBlocks: promptBlocks,
            canRespawnOnEarlyExit: reused,
          }).pipe(Effect.forkIn(scope));

          return {
            threadId: input.threadId,
            turnId: active.id,
            resumeCursor: context.session.resumeCursor,
          };
        }),
      ),
    );
  });

  const respondToRequest: ProviderAdapterShape<ProviderAdapterRequestError>["respondToRequest"] =
    Effect.fn("AntigravityAdapter.respondToRequest")(function* (threadId, requestId, decision) {
      const context = sessions.get(threadId);
      if (!context) return yield* error("respondToRequest", "Session not found.");
      const pending = context.pendingApprovals.get(requestId);
      if (!pending) return;
      yield* Deferred.succeed(pending.decision, decision).pipe(Effect.asVoid);
    });

  const respondToUserInput: ProviderAdapterShape<ProviderAdapterRequestError>["respondToUserInput"] =
    Effect.fn("AntigravityAdapter.respondToUserInput")(function* (threadId, requestId, answers) {
      const context = sessions.get(threadId);
      if (!context) return yield* error("respondToUserInput", "Session not found.");
      const pending = context.pendingUserInputs.get(requestId);
      if (!pending) {
        return yield* error(
          "respondToUserInput",
          `Unknown pending user-input request: ${requestId}`,
        );
      }
      yield* Deferred.succeed(pending.answers, answers).pipe(Effect.asVoid);
    });

  const stopSession = Effect.fn("AntigravityAdapter.stopSession")(function* (threadId: ThreadId) {
    const context = sessions.get(threadId);
    if (!context) return;
    // Remove before teardown so in-flight spawns or retries immediately see
    // `!isContextLive(context)` and cannot attach to a recreated session.
    sessions.delete(threadId);
    yield* interruptActiveTurn(context);
    yield* cancelPendingApprovals(context);
    for (const starting of Array.from(context.startingProcesses)) {
      yield* closeProcess(context, starting, { graceful: false });
    }
    const proc = context.process;
    if (proc && !proc.closed) {
      if (proc.sessionId !== undefined) {
        yield* sendRpcRequest(proc, "session/close", { sessionId: proc.sessionId }).pipe(
          Effect.timeoutOption(SESSION_CLOSE_TIMEOUT),
          Effect.ignore,
        );
      }
      yield* closeProcess(context, proc, { graceful: true });
    }
    for (const starting of Array.from(context.startingProcesses)) {
      yield* closeProcess(context, starting, { graceful: false });
    }
    emit({
      ...base(threadId),
      type: "session.exited",
      payload: { reason: "Session stopped.", recoverable: true, exitKind: "graceful" },
    });
  });

  const stopAll = () => Effect.forEach([...sessions.keys()], stopSession, { discard: true });
  yield* Effect.addFinalizer(() => stopAll().pipe(Effect.ignore));

  return {
    provider: ANTIGRAVITY_DRIVER_KIND,
    capabilities: {
      sessionModelSwitch: "in-session",
      // `agy acp --stdio` supports concurrent `session/prompt` mid-turn and
      // in-process `session/cancel` without killing or restarting the server.
      liveSteering: "native",
      taskStop: true,
      threadRollback: false,
      threadFork: false,
      textGeneration: true,
      messageDeliveryReceipts: true,
    },
    startSession,
    sendTurn,
    interruptTurn,
    stopTask,
    stopSession,
    stopAll,
    listSessions: () =>
      Effect.sync(() =>
        [...sessions.values()].map((context) => ({
          ...context.session,
          activeBackgroundTaskCount: countRunningBackgroundTasks(context.process),
        })),
      ),
    hasSession: (threadId) => Effect.sync(() => sessions.has(threadId)),
    respondToRequest,
    respondToUserInput,
    readThread: () => unsupported("native transcript read"),
    rollbackThread: () => unsupported("rollback"),
    streamEvents: Stream.fromPubSub(events),
  } satisfies ProviderAdapterShape<ProviderAdapterRequestError>;
});
