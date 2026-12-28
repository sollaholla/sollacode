import {
  EventId,
  RuntimeItemId,
  TurnId,
  type ApprovalRequestId,
  type CanonicalRequestType,
  type ProviderApprovalDecision,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderRuntimeEventBase,
  type ProviderSession,
  type RuntimeMode,
  type ThreadId,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import { ProviderAdapterRequestError } from "../../Errors.ts";
import { makeProposedPlanCapture } from "../../proposedPlanBlocks.ts";
import {
  ANTIGRAVITY_AUTH_RETRY_MAX_ATTEMPTS,
  antigravityAuthRetryDelayMs,
  parseAntigravityAcpSessionMetadata,
  type AntigravityAcpConfigOption,
  type AntigravityAcpToolCallUpdate,
  type AntigravityAcpUsage,
} from "../../antigravityAcp.ts";
import type {
  AntigravityBackgroundTaskKind,
  AntigravityBackgroundTaskType,
} from "../../antigravityBackgroundTasks.ts";
import {
  ANTIGRAVITY_DRIVER_KIND,
  ANTIGRAVITY_THINKING_MAX_CHARS,
  antigravityContextWindowTokens,
} from "../../antigravityRuntime.ts";
import type { UserInputReply } from "../../Services/ProviderAdapter.ts";
import { resolveAntigravityHome } from "../../antigravityAccountAuth.ts";
import type { AntigravityTranscriptCursor } from "../../antigravityLiveOutput.ts";
import { routeHostTools, type NativeHostTools } from "./hostTools.ts";

export interface AntigravityAdapterConfig {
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
}

/**
 * The access mode and folder one `agy acp --stdio` process was started with.
 *
 * `LiveProcess.config` is what the running agent really has; `SessionContext.session`
 * is what the chat asks for. They differ only while a turn that began before the
 * change is still running, so anything about that turn reads the process's copy.
 */
export interface ProcessLaunchConfig {
  readonly runtimeMode: RuntimeMode;
  readonly cwd: string;
}

export function sameLaunchConfig(a: ProcessLaunchConfig, b: ProcessLaunchConfig): boolean {
  return a.runtimeMode === b.runtimeMode && a.cwd === b.cwd;
}

/** The launch options the chat asks for now, for the next process to start with. */
export function requestedLaunchConfig(
  context: SessionContext,
  defaultCwd: string,
): ProcessLaunchConfig {
  return {
    runtimeMode: context.session.runtimeMode,
    cwd: context.session.cwd ?? defaultCwd,
  };
}

export interface TrackedToolCall {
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

export interface TrackedBackgroundTask {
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

export interface PendingSubagentSpawn {
  readonly toolCallId: string;
  readonly title: string;
  readonly startedAtMillis: number;
}

export interface PendingApproval {
  readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
  readonly requestType: CanonicalRequestType;
}

export interface PendingUserInput {
  /** Null when the question was cancelled. */
  readonly reply: Deferred.Deferred<UserInputReply | null>;
}

export interface PendingAssistantApiError {
  /** Stripped CLI warning text (without leading `⚠`), accumulated until the warning line closes. */
  detail: string;
  readonly retryable: boolean;
  /**
   * True once the warning line is complete (fixed-string notice or after `\r?\n`).
   * While false, subsequent chunks continue appending to `detail` rather than
   * counting as recovery prose that clears a retryable error.
   */
  lineClosed: boolean;
}

export interface ActiveTurn {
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
   * Pending `agy` CLI API/network error notice held back from the transcript.
   * Settling with it fails the turn (with `retryable-upstream` when retryable);
   * non-whitespace text after a closed retryable notice means the CLI carried on
   * and the notice is dropped.
   */
  assistantApiError: PendingAssistantApiError | null;
  textReceived: boolean;
  /** True only when assistant text arrived after the most recent thought/tool step. */
  textSinceLastTool: boolean;
  /** Number of non-backgrounded tool calls opened in this turn. */
  toolCallsSeen: number;
  /** Latched once `transcript_full.jsonl` records a final `PLANNER_RESPONSE` with no tool calls for this turn. */
  plannerEndObserved: boolean;
  /** Latched once a synthetic reactive turn observes its first triggering `SYSTEM_MESSAGE` in the transcript. */
  sawReactiveTriggerSystemMessage: boolean;
  /** True when a background task or subagent completed during this turn after its last observed planner step. */
  completedBackgroundTaskDuringTurn: boolean;
  /** True when that completion arrived via a parent transcript `SYSTEM_MESSAGE`. */
  sawWakeupSystemMessageDuringTurn: boolean;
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

export interface LiveProcess {
  readonly threadId: ThreadId;
  readonly config: ProcessLaunchConfig;
  /** Solla's own MCP server as handed to this process. Unset when it only has the shell client. */
  hostTools: NativeHostTools | undefined;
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
  readonly pendingSubagentCompletions: Map<
    string,
    {
      readonly summary: string | undefined;
      readonly fullOutput: string | undefined;
      readonly stepIndex: number | null;
    }
  >;
  readonly pollLock: Semaphore.Semaphore;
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
  /** Set when host credentials changed; closes the warm process as soon as no turn or background task is active. */
  recycleAfterIdle: boolean;
  closing: boolean;
  closed: boolean;
}

export interface SessionContext {
  session: ProviderSession;
  scratchDir?: string;
  readonly admissionLock: Semaphore.Semaphore;
  readonly pendingApprovals: Map<ApprovalRequestId, PendingApproval>;
  readonly pendingUserInputs: Map<ApprovalRequestId, PendingUserInput>;
  readonly claimedTaskLogs: Set<string>;
  /** Subagent titles remembered across ACP process respawns within the same session. */
  readonly knownSubagentTitles: Map<string, string>;
  /** Processes still running ACP startup/configuration so `stopSession` or `interruptTurn` can abort them immediately. */
  readonly startingProcesses: Set<LiveProcess>;
  process?: LiveProcess | undefined;
  /** Done once the last process closed for outdated launch options is gone; the next launch waits for it. */
  outdatedProcessGone?: Deferred.Deferred<void> | undefined;
  active?: ActiveTurn | undefined;
  /** Cumulative tokens processed across completed prompts in this conversation. */
  settledTokens: number;
  /** Latest live context-window reading reported by `usage_update`. */
  lastContextWindow: { readonly used: number; readonly max?: number } | null;
  effort?: string | undefined;
  /** Consecutive transient 401 auth retries used since the last successful turn; resets to 0 on success. */
  consecutiveAuthFailureCount: number;
}

export type ReactiveTurnSettleReason =
  | "usage"
  | "text"
  | "tool"
  | "thought"
  | "planner_end"
  | "wakeup";

export interface OpenReactiveTurnOptions {
  readonly source?: "acp" | "wakeup_transcript" | "wakeup_pending_transcript";
}

export type TurnOutcome =
  | { readonly kind: "interrupted" }
  | { readonly kind: "failed"; readonly failure: ProviderAdapterRequestError }
  | {
      readonly kind: "completed";
      readonly usage: AntigravityAcpUsage | null;
    };

export interface SessionConfigInput {
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly mode: "plan" | "auto" | "accept-edits" | "default";
}

/** How often task logs, parent transcript events, and subagent transcripts are checked. */
export const LIVE_OUTPUT_POLL = Duration.seconds(1);
/** How long an idle persistent process gets to exit cleanly after stdin closes. */
export const GRACEFUL_CLOSE_TIMEOUT = Duration.seconds(1);
/** How long `interruptTurn` waits for `session/cancel` to unwind in-process before killing the child. */
export const CANCEL_GRACE_TIMEOUT = Duration.millis(1_200);
/** Bounded wait for `session/close` during `stopSession`. */
export const SESSION_CLOSE_TIMEOUT = Duration.millis(500);
/** Republish streamed thinking once it has grown this much. */
export const STREAM_THINKING_PROGRESS_CHARS = 1_000;
/** Settle delay after `usage_update` on a reactive wakeup turn once assistant text arrived since the last tool/thought. */
export const REACTIVE_SETTLE_AFTER_USAGE = Duration.millis(800);
/**
 * Fallback settle delay on a reactive wakeup turn if no `usage_update` or
 * transcript `PLANNER_RESPONSE` arrives after text. Long enough that brief
 * pre-tool commentary followed by large tool-call argument generation is not
 * cut in half.
 */
export const REACTIVE_SETTLE_AFTER_TEXT = Duration.seconds(5);
/** Settle delay on a reactive wakeup turn after `transcript_full.jsonl` records a final `PLANNER_RESPONSE` with no tool calls. */
export const REACTIVE_SETTLE_AFTER_PLANNER_END = Duration.millis(600);
/**
 * Safety-net settle delay on a reactive wakeup turn opened when a background
 * task or subagent completes and AGY begins thinking silently before emitting
 * its first ACP thought, tool call, or text chunk.
 */
export const REACTIVE_SETTLE_AFTER_WAKEUP = Duration.seconds(90);
/**
 * Safety-net settle delay on a reactive wakeup turn that ran tools or thoughts
 * without assistant text or a transcript turn-end record. Kept long enough that
 * extended server-side thinking between tool calls never shatters one
 * continuous reactive turn into repeated short "Worked for ..." folds.
 */
export const REACTIVE_SETTLE_TOOLS_ONLY = Duration.minutes(3);

export const encodeString = Schema.encodeSync(Schema.fromJsonString(Schema.String));
export const isAdapterRequestError = Schema.is(ProviderAdapterRequestError);
export const TASK_LOG_NAME_PATTERN = /^task-(\d+)\.log$/;

export function conversationId(cursor: unknown): string | undefined {
  return Predicate.isObject(cursor) &&
    typeof cursor.conversationId === "string" &&
    cursor.conversationId.trim()
    ? cursor.conversationId
    : undefined;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function countRunningBackgroundTasks(proc: LiveProcess | undefined): number {
  if (!proc || proc.closed) return 0;
  let count = 0;
  for (const task of proc.backgroundTasks.values()) {
    if (task.status === "running") count += 1;
  }
  return count;
}

export function hasPendingInteractions(context: SessionContext): boolean {
  return context.pendingApprovals.size > 0 || context.pendingUserInputs.size > 0;
}

export function hasLiveActiveTurn(context: SessionContext, proc: LiveProcess): boolean {
  return (
    (proc.activeTurn !== undefined && !proc.activeTurn.settled && !proc.activeTurn.interrupted) ||
    (context.active !== undefined && !context.active.settled && !context.active.interrupted)
  );
}

export function hasObservedCurrentTurnPlannerEnd(proc: LiveProcess, turn: ActiveTurn): boolean {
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
}

export function hasOpenForegroundToolCalls(proc: LiveProcess, turnId: TurnId): boolean {
  for (const entry of proc.inFlightToolCalls.values()) {
    if (entry.turnId === turnId && !entry.terminal && !entry.backgrounded) {
      return true;
    }
  }
  return false;
}

export function applySessionMetadata(proc: LiveProcess, rawResult: unknown): void {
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
}

export const makeAntigravityAdapterContext = Effect.fn("AntigravityAdapter.makeContext")(function* (
  config: AntigravityAdapterConfig,
) {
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
  const agyHome = resolveAntigravityHome(config.environment, platform);
  const scope = yield* Effect.scope;
  const events = yield* Effect.acquireRelease(
    PubSub.unbounded<ProviderRuntimeEvent>(),
    PubSub.shutdown,
  );
  const sessions = new Map<ThreadId, SessionContext>();
  const isContextLive = (context: SessionContext): boolean =>
    sessions.get(context.session.threadId) === context;
  let sequence = 0;
  const nextSequence = (): number => ++sequence;
  const now = () => DateTime.formatIso(DateTime.nowUnsafe());
  const base = (threadId: ThreadId, turnId?: TurnId): ProviderRuntimeEventBase => ({
    eventId: EventId.make(`antigravity:${config.instanceId}:${now()}:${nextSequence()}`),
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
          (pending) => Deferred.succeed(pending.reply, null).pipe(Effect.ignore),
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

  const maybeStopIdlePoller = (proc: LiveProcess): Effect.Effect<void> =>
    !proc.activeTurn && countRunningBackgroundTasks(proc) === 0
      ? stopSessionPoller(proc)
      : Effect.void;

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

  /** Sends a prompt, with its host-tools text rewritten for how `target` reaches Solla's tools. */
  const enqueuePrompt = Effect.fn("AntigravityAdapter.enqueuePrompt")(function* (
    target: LiveProcess,
    promptBlocks: ReadonlyArray<Record<string, unknown>>,
  ) {
    if (!target.sessionId) {
      return yield* error("session/prompt", "Antigravity ACP session has no sessionId.");
    }
    // Kept out of the stored prompt: a retry may go to a process that connected differently.
    const prompt = yield* routeHostTools(target, promptBlocks);
    const rpcId = ++target.nextRpcId;
    const deferred = yield* Deferred.make<unknown, ProviderAdapterRequestError>();
    target.pendingRpc.set(rpcId, { method: "session/prompt", deferred });
    const offered = yield* sendJsonLine(target, {
      jsonrpc: "2.0",
      id: rpcId,
      method: "session/prompt",
      params: {
        sessionId: target.sessionId,
        prompt,
      },
    });
    if (!offered) {
      target.pendingRpc.delete(rpcId);
      return yield* error("session/prompt", "Antigravity ACP input stream closed unexpectedly.");
    }
    return deferred;
  });

  const makeActiveTurn = (input: {
    readonly model: string | undefined;
    readonly synthetic: boolean;
    readonly promptsInFlight: number;
    readonly proc?: LiveProcess | undefined;
    readonly wakeupPendingTranscript?: boolean | undefined;
  }): Effect.Effect<ActiveTurn> =>
    Effect.gen(function* () {
      const turnId = TurnId.make(`agy-${config.instanceId}-${now()}-${nextSequence()}`);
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
        assistantApiError: null,
        textReceived: false,
        textSinceLastTool: false,
        toolCallsSeen: 0,
        plannerEndObserved: false,
        sawReactiveTriggerSystemMessage:
          input.synthetic &&
          !input.wakeupPendingTranscript &&
          proc !== undefined &&
          proc.lastTranscriptSystemMessageStep > baselineSystemMessageStep,
        completedBackgroundTaskDuringTurn: false,
        sawWakeupSystemMessageDuringTurn: false,
        baselineToolActivityStep,
        baselineSystemMessageStep,
        baselinePlannerEndStep,
        sawServerActivity: false,
        interrupted: false,
        settled: false,
        lastPermissionError: null,
      };
    });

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

  return {
    config,
    authRetryDelayMs,
    liveOutputPollDuration,
    reactiveSettleAfterPlannerEndDuration,
    maxAuthRetryAttempts,
    spawner,
    platform,
    fileSystem,
    path,
    agyHome,
    scope,
    events,
    sessions,
    isContextLive,
    now,
    nextSequence,
    base,
    emit,
    error,
    unsupported,
    cancelPendingApprovals,
    failPendingRpcs,
    cancelReactiveSettle,
    stopSessionPoller,
    maybeStopIdlePoller,
    sendJsonLine,
    sendRpcRequest,
    enqueuePrompt,
    makeActiveTurn,
    flushStreamThinking,
    emitContextUsageSnapshot,
  };
});

export type AntigravityAdapterContext = Effect.Success<
  ReturnType<typeof makeAntigravityAdapterContext>
>;
