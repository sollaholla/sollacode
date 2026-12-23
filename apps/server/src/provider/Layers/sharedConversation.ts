import * as NodeCrypto from "node:crypto";
import {
  ApprovalRequestId,
  EventId,
  isVibeReviewThreadId,
  RuntimeItemId,
  ThreadId,
  TOOL_LIFECYCLE_ITEM_TYPES,
  TurnId,
  type ModelSelection,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderSessionStartInput,
  type RuntimeTurnState,
  type ServerProvider,
} from "@t3tools/contracts";
import { AGENT_CONTINUE_PROMPT } from "@t3tools/shared/agentMode";
import { isUsageLockedError } from "@t3tools/shared/threadPause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { readMcpProviderSession } from "../../mcp/McpProviderSession.ts";
import { isProviderHandoffTurnInput } from "../../orchestration/ProviderHandoff.ts";
import * as Equal from "effect/Equal";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
  missingSharedReply,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  type ProviderAdapterError,
} from "../Errors.ts";
import type {
  ProviderAdapterShape,
  ProviderCapacityQueuePromoteResult,
  ProviderCapacityWaitStatus,
} from "../Services/ProviderAdapter.ts";
import {
  clearSharedHost,
  registerSharedHostChat,
  registerSharedHostContext,
  subscribeSharedHostObservations,
  unregisterSharedHostChat,
  type SharedLocalObservation,
} from "../sharedConversationRegistry.ts";
import { chatsWorkedOn } from "../sharedHostActivity.ts";
import { splitStandingText } from "../sharedRepeatedText.ts";
import { SharedRequestMonitor, type SharedMonitorPolicy } from "../sharedRequestMonitor.ts";
import {
  canRemind,
  noteVisualProgress,
  visualEvidence,
  visualReminder,
  reportsUnavailable,
} from "../sharedVisualProgress.ts";
import {
  SharedContextState,
  type ActiveSharedRequestRecord,
  type SharedContextCheckpointEvent,
  type SharedProtocolInvalidationReason,
} from "../sharedContextState.ts";
import type { SharedConversationCheckpointStoreShape } from "../../persistence/Services/SharedConversationCheckpoints.ts";
import {
  accountReadsSpent,
  clearestReset,
  reportedLimitReset,
  SHARED_USAGE_HOLD_CHECK_MS,
  snapshotLimitReset,
  type SharedUsageHold,
  usageCameBack,
  usageHoldNotice,
  usageHoldUntil,
  usageLimitFailure,
  type UsageReset,
} from "../sharedUsageHold.ts";
import { getSharedUsageLedger, type SharedUsageLedger } from "../sharedUsageLedger.ts";
import {
  encodeSharedMessage,
  isSharedCursor,
  isSharedHost,
  requestMissingReplies,
  sharedCursor,
  sharedEventWake,
  sharedHostPrefix,
  sharedProtocolPolicyVersion,
  sharedReplyReader,
  sharedRequest,
  sharedStatusCheckMessage,
  sharedWaitMessage,
  type SharedUnansweredMessage,
} from "./sharedConversationProtocol.ts";

const TOOL_LIFECYCLE_ITEM_TYPE_SET: ReadonlySet<string> = new Set(TOOL_LIFECYCLE_ITEM_TYPES);

export const DEFAULT_SHARED_MAX_ACTIVE_REQUESTS = 6;
export const DEFAULT_SHARED_MAX_REQUESTS_PER_CONTEXT = 128;
export const DEFAULT_SHARED_MAX_CONTEXT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_SHARED_IDLE_ROTATE_REQUESTS = 18;
export const DEFAULT_SHARED_IDLE_ROTATE_BYTES = 256 * 1024;
export const DEFAULT_SHARED_PARK_WAITING_AFTER_MS = 15_000;
/** How long the shared agent gets to act on the result of its own tool call. */
const OWN_RESULT_GRACE_MS = 30_000;

export interface SharedConversationOptions {
  readonly policy?: Partial<SharedMonitorPolicy> | undefined;
  readonly wakeCoalesceMs?: number | undefined;
  /** Disables local event deferral for baseline before/after benchmark comparisons. */
  readonly legacyPollingOnly?: boolean | undefined;
  /** Maximum distinct active (non-parked) unfinished requests in one native conversation. */
  readonly maxActiveRequests?: number;
  /** Maximum parked long-waiting requests retained concurrently alongside active slots. */
  readonly maxParkedRequests?: number;
  /** Quiet duration after entering an observed wait before yielding the chat's active slot. */
  readonly parkWaitingAfterMs?: number;
  /** Rotate at the next safe boundary once either budget is spent. */
  readonly maxRequestsPerContext?: number;
  readonly maxContextBytes?: number;
  /** Optional policy/tool digest; changing it triggers safe rule reinstallation before work. */
  readonly policyDigest?: () => string;
  /** Live reader for `sharedBackend.maxSubagents`; changing it updates policy version and instructions. */
  readonly getMaxSubagents?: () => number;
  /** Baseline benchmark mode: always resend full protocol instructions and omit compact records. */
  readonly legacyFullProtocol?: boolean;
  /** Optional summarizer for compacting active-request intent/steering; failures fall back safely. */
  readonly summarizer?: (text: string) => string;
  /** Optional SQLite-backed checkpoint store to survive full server restarts. */
  readonly checkpointStore?: SharedConversationCheckpointStoreShape | undefined;
  /** Optional usage ledger instance; defaults to the server's shared usage ledger. */
  readonly usageLedger?: SharedUsageLedger | undefined;
  /** The account's last cached status, read for when a usage limit resets. */
  readonly accountSnapshot?: Effect.Effect<ServerProvider> | undefined;
}

export type SharedConversationMonitorOptions = SharedConversationOptions;

type Adapter = ProviderAdapterShape<ProviderAdapterError>;
const now = Effect.map(DateTime.now, DateTime.formatIso);

/** One native conversation per selected provider account. The sessions
 * exposed to orchestration are local transcript routes, never CLI chats. */
export const makeSharedConversation = Effect.fn("makeSharedConversation")(function* (
  native: Adapter,
  instanceId: ProviderInstanceId,
  root: string,
  enabled: Effect.Effect<boolean>,
  storage?: { attachmentsDir: string; fileSystem: FileSystem.FileSystem; path: Path.Path },
  options?: SharedConversationOptions,
) {
  const { provider } = native;
  const sessions = new Map<ThreadId, ProviderSession>();
  const pending = new Map<ThreadId, TurnId>();
  const parked = new Set<ThreadId>();
  const parkedSince = new Map<ThreadId, number>();
  const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
  const monitor = new SharedRequestMonitor(options?.policy);
  const wakeCoalesceMs = Math.max(0, options?.wakeCoalesceMs ?? 200);
  const legacyPollingOnly = options?.legacyPollingOnly === true;
  const localObservations = yield* Queue.unbounded<{
    readonly chatId: ThreadId;
    readonly observation: SharedLocalObservation;
  }>();
  const reports = new Map<
    ThreadId,
    {
      startedAt: number;
      workerActivityAt?: number;
      last: number;
      hints: number;
      probeAt?: number;
      statusOnly?: boolean;
      lastUpdate?: string;
      terminalReceipt?: boolean;
      continuations?: number;
      toolContinuations?: number;
      repair?: "batch" | "queued" | "deferred" | "focused" | "answered";
      progressed?: boolean;
      resumed?: boolean;
      answeredCheck?: boolean;
      state?: "working" | "waiting" | "checking";
    }
  >();
  let wake = Deferred.makeUnsafe<void>();
  let wakeFlushSignal = Deferred.makeUnsafe<void>();
  let wakeFlushScheduled = false;
  let unsubscribeObservations: (() => void) | undefined;
  const reader = sharedReplyReader();
  const checkpointStore = options?.checkpointStore;
  const pendingCheckpointWrites = checkpointStore
    ? yield* Queue.unbounded<
        | SharedContextCheckpointEvent
        | { readonly kind: "flush"; readonly done: Deferred.Deferred<void> }
      >()
    : undefined;
  let checkpointWriterAlive = false;
  let checkpointQueueClosed = false;
  if (checkpointStore && pendingCheckpointWrites) {
    checkpointWriterAlive = true;
    yield* Effect.gen(function* () {
      while (true) {
        const item = yield* Queue.take(pendingCheckpointWrites);
        if (item.kind === "flush") {
          Deferred.doneUnsafe(item.done, Effect.void);
          continue;
        }
        if (item.kind === "upsert") {
          yield* checkpointStore.upsert(instanceId, item.record).pipe(Effect.ignore);
        } else {
          yield* checkpointStore
            .deleteByChat({
              instanceId,
              chatId: item.chatId,
              expectedRequestId: item.requestId,
            })
            .pipe(Effect.ignore);
        }
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          checkpointWriterAlive = false;
        }),
      ),
      Effect.forkScoped,
    );
  }
  const flushCheckpointWrites = Effect.suspend(() => {
    if (!pendingCheckpointWrites || checkpointQueueClosed || !checkpointWriterAlive) {
      return Effect.void;
    }
    const done = Deferred.makeUnsafe<void>();
    Queue.offerUnsafe(pendingCheckpointWrites, { kind: "flush", done });
    return Deferred.await(done);
  });
  const contextState = new SharedContextState(
    pendingCheckpointWrites
      ? {
          onCheckpointChange: (event) => {
            if (!checkpointQueueClosed) {
              Queue.offerUnsafe(pendingCheckpointWrites, event);
            }
          },
        }
      : undefined,
  );
  if (checkpointStore) {
    const persistedCheckpoints = yield* checkpointStore
      .listByInstance(instanceId)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ActiveSharedRequestRecord>));
    if (persistedCheckpoints.length > 0) {
      const liveCommandChats = new Set<ThreadId>();
      for (const record of persistedCheckpoints) {
        const hasLive = yield* checkpointStore
          .hasLiveTrackedCommand(record.chatId)
          .pipe(Effect.orElseSucceed(() => false));
        if (hasLive) {
          liveCommandChats.add(record.chatId);
        }
      }
      contextState.hydrateRestartCheckpoints(persistedCheckpoints, { liveCommandChats });
    }
  }
  const usageLedger = options?.usageLedger ?? getSharedUsageLedger();
  const compactedItemIds = new Set<string>();
  /** Native tool calls still running, with the chats they are known to be for. */
  const inFlightHostTools = new Map<
    string,
    { readonly startedAt: number; readonly chats: ReadonlyArray<ThreadId> }
  >();
  let completedToolsInTurn = 0;
  const lock = yield* Semaphore.make(1);
  const canSteer = () => native.capabilities.liveSteering !== "unsupported";
  let host: { id: ThreadId; selection: ModelSelection | undefined } | undefined;
  let hostAutoCompactionThresholdPercentage: number | undefined;
  let hostTokenOptimizerEnabled: boolean | undefined;
  let hasOpenedHost = false;
  let nativeTurn: TurnId | undefined;
  let turnCompletedChat = false;
  // While this is set no native turn runs and nothing is sent to the provider.
  let usageHold: SharedUsageHold | undefined;
  let usageHoldChanged = Deferred.makeUnsafe<void>();
  let usageHoldAttempts = 0;
  /** A hold ended and the provider has not answered yet, so only one prompt may be out. */
  let testingUsage = false;
  /** From the newest rate-limit report. */
  let reportedReset: UsageReset | null = null;
  /** What each chat asked that no reply has acknowledged, for the prompt that ends a hold. */
  const unanswered = new Map<ThreadId, SharedUnansweredMessage[]>();
  const hostTurnDefaults = (turnOptions?: {
    readonly steer?: boolean;
    readonly messageText?: string | undefined;
  }) => ({
    ...(turnOptions?.steer ? {} : { interactionMode: "default" as const }),
    ...(turnOptions?.messageText !== undefined ? { messageText: turnOptions.messageText } : {}),
    ...(hostAutoCompactionThresholdPercentage !== undefined
      ? { autoCompactionThresholdPercentage: hostAutoCompactionThresholdPercentage }
      : {}),
    ...(hostTokenOptimizerEnabled !== undefined
      ? { tokenOptimizerEnabled: hostTokenOptimizerEnabled }
      : {}),
  });
  // Admission happens before native prompt assembly. The durable work obligation
  // stays queued, so it needs neither a host transcript entry nor a status probe.
  const requestedLimit =
    options?.maxActiveRequests ??
    Number(process.env["SOLLA_SHARED_MAX_ACTIVE"] ?? DEFAULT_SHARED_MAX_ACTIVE_REQUESTS);
  const activeLimit = canSteer()
    ? Number.isSafeInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(16, requestedLimit)
      : DEFAULT_SHARED_MAX_ACTIVE_REQUESTS
    : 1;
  const maxParkedRequests = Math.max(
    activeLimit * 3,
    options?.maxParkedRequests ?? activeLimit * 3,
  );
  const parkWaitingAfterMs = Math.max(
    0,
    options?.parkWaitingAfterMs ?? DEFAULT_SHARED_PARK_WAITING_AFTER_MS,
  );
  const usingDefaultContextBudget =
    options?.maxRequestsPerContext === undefined && options?.maxContextBytes === undefined;
  const contextLimit = options?.maxRequestsPerContext ?? DEFAULT_SHARED_MAX_REQUESTS_PER_CONTEXT;
  const byteLimit = options?.maxContextBytes ?? DEFAULT_SHARED_MAX_CONTEXT_BYTES;
  let admitted = 0;
  let contextBytes = 0;
  const exhausted = (nextBytes: number, urgent = false) => {
    if (admitted <= 0) return false;
    if (urgent && usingDefaultContextBudget) return false;
    return admitted >= contextLimit || contextBytes + nextBytes >= byteLimit;
  };
  const shouldRotateWhenIdle = (nextBytes: number) =>
    exhausted(nextBytes) ||
    (usingDefaultContextBudget &&
      admitted > 0 &&
      (admitted >= DEFAULT_SHARED_IDLE_ROTATE_REQUESTS ||
        contextBytes >= DEFAULT_SHARED_IDLE_ROTATE_BYTES));

  interface WaitingTicket {
    readonly key: symbol;
    readonly threadId: ThreadId;
    readonly nextBytes: number;
    ready: Deferred.Deferred<void>;
    urgent: boolean;
    /** Why the provider will not take this turn, when waiting longer cannot help. */
    refusal?: string;
    lastReported?: {
      readonly position: number;
      readonly total: number;
      readonly activeCount: number;
    };
  }

  const waiting: WaitingTicket[] = [];
  const activeSlotCount = () => Math.max(0, pending.size - parked.size);
  const notifyWaiters = () => {
    const total = waiting.length;
    const activeCount = activeSlotCount();
    for (let i = 0; i < waiting.length; i += 1) {
      const ticket = waiting[i]!;
      const position = i + 1;
      const changed =
        !ticket.lastReported ||
        ticket.lastReported.position !== position ||
        ticket.lastReported.total !== total ||
        ticket.lastReported.activeCount !== activeCount;
      if (i === 0 || changed) {
        Deferred.doneUnsafe(ticket.ready, Effect.void);
      }
    }
  };
  const resetContextBudgetAfterCompaction = () => {
    admitted = pending.size;
    contextBytes = 0;
    notifyWaiters();
  };
  const invalidateWaiters = (threadId?: ThreadId) => {
    for (let i = waiting.length - 1; i >= 0; i -= 1) {
      const ticket = waiting[i]!;
      if (threadId !== undefined && ticket.threadId !== threadId) continue;
      waiting.splice(i, 1);
      Deferred.doneUnsafe(ticket.ready, Effect.void);
    }
    notifyWaiters();
  };
  const unparkChat = (chatId: ThreadId, nowMs: number) => {
    if (!parked.delete(chatId)) return false;
    parkedSince.delete(chatId);
    const turnId = pending.get(chatId);
    if (turnId) {
      contextState.setParkedState(chatId, turnId, false, null, nowMs);
    }
    notifyWaiters();
    return true;
  };
  const tryParkLongWaitingRequests = (nowMs: number, requireWaiters = false) => {
    if (!canSteer() || usageHold) return 0;
    if (inFlightHostTools.size > 0) return 0;
    if (requireWaiters && waiting.length === 0) return 0;
    let parkedNow = 0;
    for (const [chatId, turnId] of pending) {
      if (parked.has(chatId)) continue;
      if (parked.size >= maxParkedRequests) break;
      const info = reports.get(chatId);
      if (!info) continue;
      const hasHealthyProcess = monitor.hasActiveHealthyProcess(chatId, nowMs);
      const quietMs = nowMs - info.last;
      const explicitWaitReady =
        info.state === "waiting" &&
        ((hasHealthyProcess && waiting.length > 0) || quietMs >= parkWaitingAfterMs);
      const observedLongProcessWait =
        hasHealthyProcess && (info.state === "waiting" || quietMs >= parkWaitingAfterMs);
      if (!explicitWaitReady && !observedLongProcessWait) continue;
      parked.add(chatId);
      parkedSince.set(chatId, nowMs);
      contextState.setParkedState(
        chatId,
        turnId,
        true,
        info.lastUpdate ?? "Waiting on long-running work",
        nowMs,
      );
      parkedNow += 1;
    }
    if (parkedNow > 0) {
      notifyWaiters();
    }
    return parkedNow;
  };
  const currentMaxSubagents = () => options?.getMaxSubagents?.() ?? 0;
  const currentPolicyVersion = () =>
    sharedProtocolPolicyVersion(options?.policyDigest?.() ?? "", currentMaxSubagents());
  const resolveProtocolInstall = (requiresReviewRules: boolean) => {
    const policyVersion = currentPolicyVersion();
    if (options?.legacyFullProtocol) {
      return {
        policyVersion,
        installBase: true,
        installReview: requiresReviewRules,
        reason: null as SharedProtocolInvalidationReason | null,
      };
    }
    return {
      policyVersion,
      ...contextState.needsProtocolInstall({ policyVersion, requiresReviewRules }),
    };
  };
  const failure = (detail: string) =>
    new ProviderAdapterRequestError({ provider, method: "shared.conversation", detail });
  const refusalDetail = (error: ProviderAdapterError) =>
    "detail" in error && typeof error.detail === "string" ? error.detail : error.message;
  const threadBase = (threadId: ThreadId, createdAt: string) => ({
    threadId,
    provider,
    providerInstanceId: instanceId,
    createdAt,
    eventId: EventId.make(NodeCrypto.randomUUID()),
  });
  const base = (threadId: ThreadId, turnId: TurnId, createdAt: string) => ({
    ...threadBase(threadId, createdAt),
    turnId,
  });
  const emit = (event: ProviderRuntimeEvent) => Queue.offer(events, event).pipe(Effect.asVoid);

  const finish = Effect.fnUntraced(function* (
    threadId: ThreadId,
    state: RuntimeTurnState,
    errorMessage?: string,
  ) {
    const session = sessions.get(threadId);
    const turnId = session?.activeTurnId;
    if (!turnId || !session) return;
    pending.delete(threadId);
    parked.delete(threadId);
    parkedSince.delete(threadId);
    unanswered.delete(threadId);
    notifyWaiters();
    reports.delete(threadId);
    monitor.unregisterRequest(threadId, turnId);
    const finishNowMs = yield* Clock.currentTimeMillis;
    if (state === "failed") {
      contextState.recordDisconnectedCheckpoint(
        threadId,
        turnId,
        errorMessage ?? "Shared provider turn failed; reconcile current state before retrying.",
        finishNowMs,
      );
    } else {
      contextState.recordCompletedRequest(threadId, turnId);
    }
    usageLedger.recordTaskTerminal({
      instanceId,
      chatId: threadId,
      requestId: turnId,
      status:
        state === "completed" ? "completed" : state === "interrupted" ? "interrupted" : "failed",
      atMs: finishNowMs,
    });
    usageLedger.saveToDisk();
    const ts = yield* now;
    sessions.set(threadId, { ...session, status: "ready", activeTurnId: undefined, updatedAt: ts });
    yield* emit({
      ...base(threadId, turnId, ts),
      type: "turn.completed",
      payload: { state, ...(errorMessage ? { errorMessage } : {}) },
    });
  });
  const failOutstanding = (reason: string) =>
    Effect.forEach([...pending.keys()], (id) => finish(id, "failed", reason), { discard: true });
  const clearTurn = () => {
    nativeTurn = undefined;
    turnCompletedChat = false;
    inFlightHostTools.clear();
    completedToolsInTurn = 0;
    reader.reset();
    notifyWaiters();
  };
  const changeUsageHold = (next: SharedUsageHold | undefined) => {
    usageHold = next;
    const changed = usageHoldChanged;
    usageHoldChanged = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(changed, Effect.void);
  };
  const forgetUsageHold = () => {
    usageHoldAttempts = 0;
    testingUsage = false;
    reportedReset = null;
    if (usageHold) changeUsageHold(undefined);
    notifyWaiters();
  };
  const providerAnswered = () => {
    usageHoldAttempts = 0;
    if (!testingUsage) return;
    testingUsage = false;
    notifyWaiters();
  };
  /** Says once per hold, in the chat itself, what it is waiting for. */
  const announceUsageHold = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (!usageHold || usageHold.told.has(threadId)) return;
    usageHold.told.add(threadId);
    const turnId = pending.get(threadId);
    const ts = yield* now;
    if (turnId) {
      const info = reports.get(threadId);
      if (info) info.state = "waiting";
      yield* emit({
        ...base(threadId, turnId, ts),
        type: "session.state.changed",
        payload: { state: "running", sharedState: "waiting" },
      });
    }
    yield* emit({
      ...threadBase(threadId, ts),
      ...(turnId ? { turnId } : {}),
      type: "runtime.warning",
      payload: { message: usageHold.notice },
    });
  });
  /** Holds every chat when the provider refused with a usage limit worth waiting out. */
  const holdForUsageLimit = Effect.fnUntraced(function* (detail: string | undefined) {
    if (usageHold) return true;
    if (!detail || !isUsageLockedError(detail)) return false;
    const nowMs = yield* Clock.currentTimeMillis;
    const model = host?.selection?.model;
    const account = options?.accountSnapshot ? yield* options.accountSnapshot : undefined;
    const reset = clearestReset(
      [reportedReset, account ? snapshotLimitReset(account, model, nowMs) : null],
      nowMs,
    );
    const until = usageHoldUntil({ detail, reset, attempts: usageHoldAttempts, nowMs });
    if (until === null) return false;
    changeUsageHold({
      startedAt: nowMs,
      resumeAt: until.at,
      model,
      notice: usageHoldNotice(until.at - nowMs, until.known),
      told: new Set(),
      readSpent: account !== undefined && accountReadsSpent(account, model, nowMs),
    });
    contextState.invalidateProtocol("unconfirmed_delivery");
    for (const threadId of [...pending.keys(), ...waiting.map((ticket) => ticket.threadId)]) {
      yield* announceUsageHold(threadId);
    }
    return true;
  });
  /** Ends every chat's turn, and tells the queue too when it is the account that is spent. */
  const failRefused = Effect.fnUntraced(function* (detail: string | undefined, fallback: string) {
    if (!detail || !isUsageLockedError(detail)) return yield* failOutstanding(fallback);
    const reason = usageLimitFailure(detail);
    testingUsage = false;
    usageHoldAttempts = 0;
    for (const ticket of waiting.splice(0)) {
      ticket.refusal = reason;
      Deferred.doneUnsafe(ticket.ready, Effect.void);
    }
    yield* failOutstanding(reason);
  });
  /** Another model can have its own allowance, so a chat that moves to one may try it. */
  const forgetUsageHoldForOtherModel = (selection: ModelSelection | undefined) => {
    if (usageHold && selection && selection.model !== usageHold.model) forgetUsageHold();
  };
  const retire = Effect.fnUntraced(function* () {
    const previous = host;
    host = undefined;
    unsubscribeObservations?.();
    unsubscribeObservations = undefined;
    contextState.invalidateProtocol("restart");
    clearTurn();
    if (previous) {
      usageLedger.recordHostSessionClosed({
        instanceId,
        provider,
        atMs: yield* Clock.currentTimeMillis,
      });
      usageLedger.saveToDisk();
      clearSharedHost(previous.id);
      yield* native.stopSession(previous.id).pipe(Effect.ignore);
    }
  });
  const open = Effect.fnUntraced(function* (input: ProviderSessionStartInput) {
    if (input.autoCompactionThresholdPercentage !== undefined) {
      hostAutoCompactionThresholdPercentage = input.autoCompactionThresholdPercentage;
    }
    if (input.tokenOptimizerEnabled !== undefined) {
      hostTokenOptimizerEnabled = input.tokenOptimizerEnabled;
    }
    let sessionReason: SharedProtocolInvalidationReason = hasOpenedHost
      ? "restart"
      : "fresh_session";
    if (
      host &&
      input.modelSelection !== undefined &&
      !Equal.equals(host.selection, input.modelSelection)
    ) {
      // The settings listener moves chats independently. Keep the other
      // active IDs valid for its guarded handoffs, but never send their IDs
      // to the replacement conversation as missing replies.
      const changedAt = yield* Clock.currentTimeMillis;
      for (const id of pending.keys()) {
        reports.set(id, { startedAt: changedAt, last: changedAt, hints: 0 });
        monitor.unregisterRequest(id);
      }
      invalidateWaiters();
      pending.clear();
      parked.clear();
      parkedSince.clear();
      unanswered.clear();
      forgetUsageHoldForOtherModel(input.modelSelection);
      sessionReason = "provider_or_model_switch";
      yield* retire();
    }
    if (host) return;
    const id = ThreadId.make(sharedHostPrefix + NodeCrypto.randomUUID());
    yield* native.startSession({
      threadId: id,
      provider,
      providerInstanceId: instanceId,
      runtimeMode: "full-access",
      cwd: root,
      modelSelection: input.modelSelection,
      ...(hostAutoCompactionThresholdPercentage !== undefined
        ? { autoCompactionThresholdPercentage: hostAutoCompactionThresholdPercentage }
        : {}),
      ...(hostTokenOptimizerEnabled !== undefined
        ? { tokenOptimizerEnabled: hostTokenOptimizerEnabled }
        : {}),
    });
    admitted = 0;
    contextBytes = 0;
    host = { id, selection: input.modelSelection };
    hasOpenedHost = true;
    contextState.beginHostSession(id, sessionReason);
    usageLedger.recordHostSessionOpened({
      instanceId,
      provider,
      hostSessionId: id,
      model: input.modelSelection?.model,
      atMs: yield* Clock.currentTimeMillis,
    });
    registerSharedHostContext(id, contextState, (chatId) => {
      const turnId = pending.get(chatId);
      const info = reports.get(chatId);
      if (!turnId || !info) return undefined;
      return {
        turnId,
        startedAt: info.startedAt,
        state: parked.has(chatId) ? "waiting" : (info.state ?? "active"),
        workerActivityAt: info.workerActivityAt,
      };
    });
    for (const sessionThreadId of sessions.keys()) {
      registerSharedHostChat(id, sessionThreadId);
    }
    unsubscribeObservations?.();
    unsubscribeObservations = subscribeSharedHostObservations(id, (chatId, observation) => {
      if (legacyPollingOnly) return;
      Queue.offerUnsafe(localObservations, { chatId, observation });
    });
  });
  const cancel = Effect.fnUntraced(function* (threadId: ThreadId, expected?: TurnId) {
    const requestId = sessions.get(threadId)?.activeTurnId;
    if (!requestId || (expected && expected !== requestId)) return;
    const attached = pending.has(threadId);
    yield* finish(threadId, "interrupted");
    if (!attached || !host || !nativeTurn) return;
    if (!pending.size) {
      const turn = nativeTurn;
      clearTurn();
      yield* native.interruptTurn(host.id, turn).pipe(Effect.catch(() => retire()));
    } else if (canSteer()) {
      const cancelInput = encodeSharedMessage({
        type: "cancel",
        chatId: threadId,
        requestId,
        message: "Stop only this request. Continue all others.",
      });
      const cancelResult = yield* native
        .sendTurn({
          threadId: host.id,
          modelSelection: host.selection,
          ...hostTurnDefaults({ steer: true }),
          input: cancelInput,
          liveSteerTarget: { providerInstanceId: instanceId, activeTurnId: nativeTurn },
        })
        .pipe(Effect.result);
      if (cancelResult._tag === "Success") {
        usageLedger.recordModelCall({
          instanceId,
          provider,
          nativeTurnId: cancelResult.success.turnId,
          callKind: "cancel",
          promptBytes: Buffer.byteLength(cancelInput),
          model: host.selection?.model,
          atMs: yield* Clock.currentTimeMillis,
        });
      }
    }
  });
  const detach = Effect.fnUntraced(function* (id: ThreadId) {
    yield* cancel(id);
    sessions.delete(id);
    invalidateWaiters(id);
    if (host) unregisterSharedHostChat(host.id, id);
    if (!sessions.size) yield* retire();
  });

  const report = Effect.fnUntraced(function* (
    threadId: ThreadId,
    turnId: TurnId,
    state: "working" | "waiting" | "checking",
    signal: "status" | "progress" | "duplicate" = "status",
  ) {
    const previous = reports.get(threadId);
    if (!previous) return;
    const substantive = signal === "progress";
    const creditSignal = state !== "checking" && signal !== "duplicate";
    const answeredProbe = creditSignal && previous.probeAt !== undefined;
    if (creditSignal) {
      // A reply to our silence probe is stronger than an unsolicited status loop.
      // Credit only this request when answering an explicit statusCheck probe.
      if (answeredProbe) {
        previous.answeredCheck = true;
        previous.statusOnly = true;
        delete previous.probeAt;
      }
      if (substantive) previous.statusOnly = false;
      const nowMs = yield* Clock.currentTimeMillis;
      previous.last = nowMs;
      previous.hints = 0;
      monitor.recordModelSignal(threadId, nowMs, {
        substantive,
        answeredProbe,
      });
    }
    if (previous.state === state) {
      // Refresh this turn's watchdog once per answered probe. Omit sharedState
      // so an unchanged reply does not append another visible activity.
      if (answeredProbe && !substantive) {
        yield* emit({
          ...base(threadId, turnId, yield* now),
          type: "session.state.changed",
          payload: { state: "running" },
        });
      }
      return;
    }
    previous.state = state;
    yield* emit({
      ...base(threadId, turnId, yield* now),
      type: "session.state.changed",
      payload: { state: "running", sharedState: state },
    });
  });

  // Attach advice to an existing provider wake only. No polling, extra tool
  // calls or dependency on another request's progress.
  const takeVisualReminders = (pendingTurns: ReadonlyMap<ThreadId, TurnId>, time: number) => {
    const reminders = new Set<ThreadId>();
    for (const [chatId, requestId] of pendingTurns) {
      const record = contextState.getActiveRecord(chatId, requestId);
      if (record && canRemind(record) && !reports.get(chatId)?.terminalReceipt) {
        noteVisualProgress(chatId, requestId, "reminded", time);
        reminders.add(chatId);
      }
    }
    return reminders;
  };

  const flushCoalescedWakeups = Effect.gen(function* () {
    if (!host || !canSteer() || usageHold) return;
    if (!nativeTurn && !pending.size) return;
    const time = yield* Clock.currentTimeMillis;
    const entries = monitor
      .drainCoalescedWakeups(time)
      .filter((entry) => pending.get(entry.chatId) === entry.requestId);
    if (entries.length === 0) return;

    const allPureStallProbes = entries.every((entry) =>
      entry.events.every((event) => event.kind === "stall_probe"),
    );
    const reminders = allPureStallProbes
      ? takeVisualReminders(new Map(entries.map((e) => [e.chatId, e.requestId])), time)
      : undefined;
    const inputPayload = allPureStallProbes
      ? encodeSharedMessage({
          type: "statusCheck",
          pending: entries.map(({ chatId, requestId }) => ({
            chatId,
            requestId,
            ...(reminders?.has(chatId) ? { visualReminder } : {}),
          })),
          message: sharedStatusCheckMessage,
        })
      : sharedEventWake(entries);

    for (const entry of entries) {
      unparkChat(entry.chatId, time);
    }
    const result = yield* native
      .sendTurn({
        threadId: host.id,
        modelSelection: host.selection,
        ...hostTurnDefaults({
          steer: nativeTurn !== undefined,
          messageText: AGENT_CONTINUE_PROMPT,
        }),
        ...(nativeTurn
          ? { liveSteerTarget: { providerInstanceId: instanceId, activeTurnId: nativeTurn } }
          : {}),
        input: inputPayload,
      })
      .pipe(Effect.result);
    if (result._tag === "Success") {
      if (!nativeTurn) {
        nativeTurn = result.success.turnId;
      }
      usageLedger.recordModelCall({
        instanceId,
        provider,
        nativeTurnId: result.success.turnId,
        callKind: allPureStallProbes ? "status_prompt" : "event_wake",
        promptBytes: Buffer.byteLength(inputPayload),
        model: host.selection?.model,
        atMs: time,
      });
      for (const entry of entries) {
        if (entry.events.some((event) => event.kind === "stall_probe")) {
          const info = reports.get(entry.chatId);
          if (info) info.probeAt ??= time;
        }
      }
    } else if (!nativeTurn && (yield* holdForUsageLimit(refusalDetail(result.failure)))) {
      monitor.requeueWakeups(entries);
    }
  });

  const scheduleWakeFlush = () => {
    if (wakeFlushScheduled) return;
    wakeFlushScheduled = true;
    Deferred.doneUnsafe(wakeFlushSignal, Effect.void);
  };

  // Dedicated coalescing fiber: collects bursts of process exits / durable receipts
  // across sibling requests into one prompt retaining every request ID and event.
  yield* Effect.gen(function* () {
    while (true) {
      yield* Deferred.await(wakeFlushSignal);
      wakeFlushSignal = Deferred.makeUnsafe<void>();
      if (wakeCoalesceMs > 0) {
        yield* Effect.sleep(`${wakeCoalesceMs} millis`);
      }
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          wakeFlushScheduled = false;
          yield* flushCoalescedWakeups;
        }),
      );
    }
  }).pipe(Effect.forkScoped);

  // Local observation consumer: updates attributable per-chat activity and watchdogs
  // locally without waking the shared provider on routine progress.
  yield* Effect.gen(function* () {
    while (true) {
      const { chatId, observation } = yield* Queue.take(localObservations);
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const turnId = pending.get(chatId);
          if (!turnId) return;
          const time = yield* Clock.currentTimeMillis;
          if (
            observation.kind === "tool.receipt" &&
            (observation.receiptKind === "recorded_submission" ||
              observation.receiptKind.startsWith("pending_"))
          ) {
            const info = reports.get(chatId);
            if (info) info.terminalReceipt = true;
          }
          // The running turn already has the result of a call it made itself.
          const seen =
            nativeTurn !== undefined &&
            "answeredTo" in observation &&
            observation.answeredTo === instanceId;
          const outcome = monitor.observe(
            chatId,
            observation,
            time,
            seen ? OWN_RESULT_GRACE_MS : undefined,
          );
          if (outcome.localActivity) {
            const info = reports.get(chatId);
            if (info) {
              info.state = outcome.localActivity.state;
              info.progressed = true;
            }
            const ts = yield* now;
            if (outcome.localActivity.emitVisibleActivity) {
              yield* emit({
                ...base(chatId, turnId, ts),
                type: "session.state.changed",
                payload: {
                  state: "running",
                  sharedState: outcome.localActivity.state,
                  detail: { local: true, summary: outcome.localActivity.summary },
                },
              });
            } else if (outcome.localActivity.refreshWatchdog) {
              yield* emit({
                ...base(chatId, turnId, ts),
                type: "session.state.changed",
                payload: { state: "running" },
              });
            }
          }
          if (outcome.wakeRequested) {
            unparkChat(chatId, time);
            scheduleWakeFlush();
          } else if (
            observation.kind === "process.started" ||
            observation.kind === "log.advanced"
          ) {
            tryParkLongWaitingRequests(time, true);
          }
        }),
      );
    }
  }).pipe(Effect.forkScoped);

  // A chat can be forgotten even while its siblings stream normally. Evaluate
  // liveness per request: healthy quiet builds and local progress defer idle
  // model checks, while genuinely silent or noisy-only siblings still get
  // bounded probes and independent timeouts.
  const checkProgress = Effect.gen(function* () {
    const time = yield* Clock.currentTimeMillis;
    for (const [id, info] of reports) {
      if (!pending.has(id) && time - info.last >= 120_000) {
        yield* finish(
          id,
          "failed",
          "Shared settings changed but the chat could not resume. Send again to reconnect.",
        );
      }
    }
    if (usageHold || !host || (!nativeTurn && !pending.size)) return;

    // When a single chat owns the host and a native tool call is actively in
    // flight, refresh its local liveness so long-running reads/tests/builds
    // never trigger a mid-turn statusCheck interruption or false timeout.
    if (pending.size === 1 && inFlightHostTools.size > 0) {
      const soleChatId = pending.keys().next().value;
      if (soleChatId !== undefined) {
        monitor.recordHostActivity(soleChatId, time);
      }
    }
    for (const { startedAt, chats } of inFlightHostTools.values()) {
      if (time - startedAt >= monitor.policy.quietBuildMaxMs) continue;
      for (const chatId of chats) monitor.recordHostActivity(chatId, time);
    }

    const evaluation = monitor.evaluateStalls(time);
    for (const { chatId, reason } of evaluation.timedOut) {
      if (pending.has(chatId)) {
        yield* finish(chatId, "failed", reason);
      }
    }
    for (const { chatId, requestId } of evaluation.checking) {
      if (pending.get(chatId) === requestId) {
        yield* report(chatId, requestId, "checking");
      }
    }
    if (!pending.size) {
      yield* retire();
      return;
    }
    tryParkLongWaitingRequests(time, false);
    if (canSteer() && (evaluation.wakeQueued || monitor.hasPendingWakeups(time))) {
      yield* flushCoalescedWakeups;
    }
  });
  yield* Effect.gen(function* () {
    while (true) {
      if (!reports.size) {
        yield* Deferred.await(wake);
        wake = Deferred.makeUnsafe<void>();
      }
      yield* Effect.sleep("30 seconds");
      yield* lock.withPermits(1)(checkProgress);
    }
  }).pipe(Effect.forkScoped);

  /**
   * Opens a host turn that carries on with `requested` from compact local state. Returns
   * the provider's reason when it would not take it.
   */
  const resumeRequests = Effect.fnUntraced(function* (
    requested: ReadonlyMap<ThreadId, TurnId>,
    resume: { readonly needsRecords: boolean; readonly resend?: boolean },
  ) {
    if (!host) return { detail: undefined };
    const nowMs = yield* Clock.currentTimeMillis;
    const legacy = options?.legacyFullProtocol === true;
    const wakeups = monitor.drainCoalescedWakeups();
    const localEventsByChat = new Map(
      wakeups
        .filter((entry) => requested.get(entry.chatId) === entry.requestId)
        .map((entry) => [entry.chatId, entry.events] as const),
    );
    const protocol = resolveProtocolInstall(
      Array.from(requested.keys()).some((id) => isVibeReviewThreadId(id)),
    );
    const visualReminders = takeVisualReminders(requested, nowMs);
    const records = legacy ? undefined : contextState.buildRecoveryEntries(requested);
    const needsRecords =
      resume.needsRecords ||
      protocol.reason === "compaction" ||
      protocol.reason === "restart" ||
      protocol.reason === "provider_or_model_switch" ||
      records?.some(
        (entry) =>
          (entry.latestSteering?.length ?? 0) > 0 ||
          (entry.decisions?.length ?? 0) > 0 ||
          entry.visualProgress !== undefined ||
          (entry.receipts?.length ?? 0) > 0 ||
          (entry.images?.length ?? 0) > 0 ||
          entry.reconcileBeforeRetry !== undefined,
      );
    const maxSubagents = currentMaxSubagents();
    const inPrompt = new Set<string>();
    const carriedBy = new Map<ThreadId, ReadonlyArray<string>>();
    const resent = new Map<ThreadId, ReadonlyArray<SharedUnansweredMessage>>();
    for (const [chatId, messages] of resume.resend ? unanswered : []) {
      const chatTools = readMcpProviderSession(chatId);
      const shortened = messages.map((entry) => ({
        ...entry,
        ...(legacy
          ? { carries: [] }
          : contextState.repeatedText.shorten(entry.message, chatTools, inPrompt)),
      }));
      resent.set(
        chatId,
        shortened.map(({ carries: _, ...entry }) => entry),
      );
      carriedBy.set(
        chatId,
        shortened.flatMap(({ carries }) => carries),
      );
    }
    const input = requestMissingReplies(requested, {
      visualReminders,
      maxSubagents,
      ...(resume.resend ? { unansweredByChat: resent } : {}),
      ...(legacy
        ? { localEventsByChat }
        : {
            policyVersion: protocol.policyVersion,
            installBase: protocol.installBase,
            installReview: protocol.installReview,
            installReason: protocol.reason,
            activeRecords: needsRecords ? records : undefined,
            ...(localEventsByChat.size > 0 ? { localEventsByChat } : {}),
          }),
    });
    const sent = yield* native
      .sendTurn({
        threadId: host.id,
        modelSelection: host.selection,
        ...hostTurnDefaults({ messageText: AGENT_CONTINUE_PROMPT }),
        input,
      })
      .pipe(Effect.result);
    if (sent._tag === "Failure") {
      monitor.requeueWakeups(wakeups);
      contextState.invalidateProtocol("unconfirmed_delivery");
      return { detail: refusalDetail(sent.failure) };
    }
    if (!legacy) {
      contextState.markProtocolSent({
        policyVersion: protocol.policyVersion,
        includedBase: protocol.installBase,
        includedReview: protocol.installReview,
      });
      for (const [chatId, carries] of carriedBy) contextState.repeatedText.sent(chatId, carries);
    }
    usageLedger.recordModelCall({
      instanceId,
      provider,
      nativeTurnId: sent.success.turnId,
      callKind: "retry",
      promptBytes: Buffer.byteLength(input),
      model: host.selection?.model,
      atMs: nowMs,
    });
    nativeTurn = sent.success.turnId;
    return undefined;
  });

  /** Ends a hold with one prompt for every held chat. The queue follows once it is answered. */
  const releaseUsageHold = Effect.gen(function* () {
    changeUsageHold(undefined);
    usageHoldAttempts += 1;
    testingUsage = true;
    // A limit that was waited out is over. A nearly full window still reads the same.
    if (reportedReset?.certain) reportedReset = null;
    if (host && pending.size) {
      const nowMs = yield* Clock.currentTimeMillis;
      for (const chatId of pending.keys()) {
        unparkChat(chatId, nowMs);
        monitor.restartClock(chatId, nowMs);
        const info = reports.get(chatId);
        if (info) {
          info.last = nowMs;
          delete info.probeAt;
        }
      }
      const refused = yield* resumeRequests(new Map(pending), { needsRecords: true, resend: true });
      if (refused && !(yield* holdForUsageLimit(refused.detail))) {
        yield* failRefused(refused.detail, missingSharedReply);
      }
    }
    notifyWaiters();
  });
  yield* Effect.gen(function* () {
    while (true) {
      const changed = usageHoldChanged;
      if (!usageHold) {
        yield* Deferred.await(changed);
        continue;
      }
      const waitMs = usageHold.resumeAt - (yield* Clock.currentTimeMillis);
      if (waitMs > 0) {
        yield* Deferred.await(changed).pipe(
          Effect.timeoutOption(`${Math.min(waitMs, SHARED_USAGE_HOLD_CHECK_MS)} millis`),
        );
      }
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const hold = usageHold;
          if (!hold || usageHoldChanged !== changed) return;
          const nowMs = yield* Clock.currentTimeMillis;
          if (hold.resumeAt <= nowMs) return yield* releaseUsageHold;
          if (options?.accountSnapshot) {
            const account = yield* options.accountSnapshot;
            if (usageCameBack(account, hold, nowMs)) return yield* releaseUsageHold;
            hold.readSpent ||= accountReadsSpent(account, hold.model, nowMs);
          }
          // The server restarts a chat that shows no sign of life for 15 minutes.
          for (const [threadId, turnId] of pending) {
            yield* emit({
              ...base(threadId, turnId, yield* now),
              type: "session.state.changed",
              payload: { state: "running" },
            });
          }
        }),
      );
    }
  }).pipe(Effect.forkScoped);

  const onHostEvent = Effect.fnUntraced(function* (event: ProviderRuntimeEvent) {
    if (!host || event.threadId !== host.id) return;
    if (event.type === "account.rate-limits.updated") {
      reportedReset = reportedLimitReset(
        provider,
        event.payload.rateLimits,
        host.selection?.model,
        yield* Clock.currentTimeMillis,
      );
      return;
    }
    if (
      (event.type === "thread.state.changed" && event.payload.state === "compacted") ||
      ((event.type === "item.started" || event.type === "item.completed") &&
        event.payload.itemType === "context_compaction")
    ) {
      contextState.invalidateProtocol("compaction");
      resetContextBudgetAfterCompaction();
      const compactionKey =
        event.type === "thread.state.changed"
          ? `state:${event.eventId}`
          : event.itemId
            ? `item:${event.itemId}`
            : `evt:${event.eventId}`;
      if (!compactedItemIds.has(compactionKey)) {
        compactedItemIds.add(compactionKey);
        if (compactedItemIds.size > 256) {
          const oldest = compactedItemIds.values().next().value;
          if (oldest !== undefined) compactedItemIds.delete(oldest);
        }
        usageLedger.recordCompaction({
          instanceId,
          provider,
          atMs: yield* Clock.currentTimeMillis,
        });
      }
    }
    if (event.type === "thread.token-usage.updated") {
      usageLedger.recordProviderEvent({
        instanceId,
        provider,
        event,
        activeTurnId: nativeTurn,
        atMs: yield* Clock.currentTimeMillis,
      });
    }
    if (
      event.type === "session.exited" ||
      (event.type === "session.state.changed" && event.payload.state === "error")
    ) {
      const eventNowMs = yield* Clock.currentTimeMillis;
      for (const [chatId, requestId] of pending) {
        contextState.markUnknownOutcome(
          chatId,
          requestId,
          "Shared host session exited mid-turn; reconcile current state before retrying.",
          eventNowMs,
        );
      }
      // A process that closed on a limit takes the conversation with it. Its chats are sent
      // again by the server, and those sends wait here until the limit clears.
      const refusal = event.payload.reason;
      const closed = "Shared provider session closed. Send again to reconnect.";
      if (yield* holdForUsageLimit(refusal)) yield* failOutstanding(closed);
      else yield* failRefused(refusal, closed);
      yield* retire();
      return;
    }
    if (!nativeTurn || (event.turnId && event.turnId !== nativeTurn)) return;
    if (
      event.type === "item.started" &&
      event.itemId &&
      TOOL_LIFECYCLE_ITEM_TYPE_SET.has(event.payload.itemType)
    ) {
      const startedAt = yield* Clock.currentTimeMillis;
      const directories = new Map(
        [...pending.keys()].map((chatId) => [chatId, sessions.get(chatId)?.cwd ?? root] as const),
      );
      const chats =
        pending.size === 1 ? [...pending.keys()] : chatsWorkedOn(event.payload, directories);
      inFlightHostTools.set(event.itemId, { startedAt, chats });
      providerAnswered();
      for (const chatId of chats) monitor.recordHostActivity(chatId, startedAt);
    } else if (
      event.type === "item.updated" &&
      TOOL_LIFECYCLE_ITEM_TYPE_SET.has(event.payload.itemType)
    ) {
      if (pending.size === 1) {
        const soleChatId = pending.keys().next().value;
        if (soleChatId !== undefined) {
          monitor.recordHostActivity(soleChatId, yield* Clock.currentTimeMillis);
        }
      }
    } else if (event.type === "item.completed") {
      const tracked = event.itemId ? inFlightHostTools.get(event.itemId) : undefined;
      if (event.itemId) inFlightHostTools.delete(event.itemId);
      if (tracked || TOOL_LIFECYCLE_ITEM_TYPE_SET.has(event.payload.itemType)) {
        completedToolsInTurn += 1;
        const completedAt = yield* Clock.currentTimeMillis;
        const chats = pending.size === 1 ? pending.keys() : (tracked?.chats ?? []);
        for (const chatId of chats) monitor.recordHostActivity(chatId, completedAt);
      }
    } else if (
      event.type === "content.delta" &&
      event.payload.streamKind === "reasoning_text" &&
      pending.size === 1
    ) {
      const soleChatId = pending.keys().next().value;
      if (soleChatId !== undefined) {
        monitor.recordHostActivity(soleChatId, yield* Clock.currentTimeMillis);
      }
    }
    if (event.type === "request.opened" && event.requestId) {
      yield* native
        .respondToRequest(host.id, ApprovalRequestId.make(event.requestId), "decline")
        .pipe(Effect.ignore);
      return;
    }
    if (event.type === "user-input.requested" && event.requestId) {
      // A native prompt belongs to the shared host and cannot identify its originating chat.
      // Release the provider without sending another chat the question or inventing consent.
      const answers = Object.fromEntries(
        event.payload.questions.map(({ id }) => [id, sharedWaitMessage]),
      );
      yield* native
        .respondToUserInput(host.id, ApprovalRequestId.make(event.requestId), answers)
        .pipe(Effect.ignore);
      return;
    }
    if (
      currentMaxSubagents() <= 1 &&
      ((event.type === "task.started" && event.payload.taskType === "local_agent") ||
        (event.type === "item.started" && event.payload.itemType === "collab_agent_tool_call"))
    ) {
      yield* failOutstanding("Shared mode stopped a provider request to create a subagent.");
      yield* retire();
      return;
    }
    for (const frame of reader.read(event)) {
      const threadId = frame.chatId;
      const turnId = pending.get(threadId);
      if (!turnId || frame.requestId !== turnId) continue;
      if (frame.text) {
        const replyBytes = Buffer.byteLength(frame.text);
        contextBytes += replyBytes;
        if (nativeTurn) {
          usageLedger.recordReplyBytes({
            instanceId,
            nativeTurnId: nativeTurn,
            bytes: replyBytes,
          });
        }
      }
      contextState.confirmHostSessionReply(host.id);
      contextState.repeatedText.confirm(threadId);
      unanswered.delete(threadId);
      providerAnswered();
      // Repeated progress must not hide a missing final or keep extending the silence timer.
      // A follow-up replaces this report, and a final with the same text always gets through.
      const info = reports.get(threadId);
      if (info?.repair === "batch") info.repair = "answered";
      if (info && frame.type === "working") {
        info.resumed = true;
        info.toolContinuations = 0;
      }
      const frameNowMs = yield* Clock.currentTimeMillis;
      if (frame.text && (frame.type === "update" || frame.type === "final")) {
        const record = contextState.getActiveRecord(threadId, turnId);
        if (record && visualEvidence(record, frame.text))
          noteVisualProgress(threadId, turnId, "observed", frameNowMs);
      }
      if (frame.type === "working" || (frame.type === "update" && frame.text)) {
        // Credit provider liveness even when identical text must not advance the
        // missing-final watchdog or append another transcript entry.
        if (info) info.workerActivityAt = Math.max(info.workerActivityAt ?? 0, frameNowMs);
        unparkChat(threadId, frameNowMs);
      }
      if (info && frame.type === "update" && frame.text) {
        if (info.lastUpdate === frame.text) {
          // A repeated update can still end a wait. Publish only the state
          // transition, leaving the transcript and silence deadline alone.
          yield* report(threadId, turnId, "working", "duplicate");
          continue;
        }
        info.lastUpdate = frame.text;
        info.progressed = true;
        info.toolContinuations = 0;
        contextState.applyCompactUpdate({
          chatId: threadId,
          requestId: turnId,
          pendingWork: frame.text,
          timestamp: frameNowMs,
        });
      }
      if (frame.type !== "final") {
        yield* report(
          threadId,
          turnId,
          frame.type === "waiting" ? "waiting" : "working",
          frame.type === "update" && frame.text ? "progress" : "status",
        );
        if (frame.type === "waiting") {
          tryParkLongWaitingRequests(frameNowMs, true);
        }
      }
      if (!frame.text) continue;
      if (
        frame.type === "final" &&
        info &&
        !info.terminalReceipt &&
        !reportsUnavailable(frame.text) &&
        !frame.text.includes("AGENT_STOP") &&
        (info.continuations ?? 0) < 4 &&
        (info.toolContinuations ?? 0) < 12 &&
        !monitor.hasActiveHealthyProcess(threadId, frameNowMs)
      ) {
        const record = contextState.getActiveRecord(threadId, turnId);
        if (record && canRemind(record)) {
          // Reuse the existing bounded continuation. Other finals still drain.
          info.progressed = true;
          continue;
        }
      }
      const ts = yield* now;
      const itemId = RuntimeItemId.make(NodeCrypto.randomUUID());
      yield* emit({
        ...base(threadId, turnId, ts),
        itemId,
        type: "content.delta",
        payload: { streamKind: "assistant_text", delta: frame.text },
      });
      yield* emit({
        ...base(threadId, turnId, ts),
        itemId,
        type: "item.completed",
        payload: { itemType: "assistant_message", status: "completed" },
      });
      if (frame.type === "final") {
        turnCompletedChat = true;
        yield* finish(threadId, "completed");
      }
    }
    if (event.type !== "turn.completed" && event.type !== "turn.aborted") return;
    if (event.type === "turn.completed") {
      usageLedger.recordProviderEvent({
        instanceId,
        provider,
        event,
        activeTurnId: nativeTurn,
        atMs: yield* Clock.currentTimeMillis,
      });
    }
    const hadSiblingFinal = turnCompletedChat;
    turnCompletedChat = false;
    const completed = event.type === "turn.completed" && event.payload.state === "completed";
    const interruptedTools = inFlightHostTools.size > 0;
    const hadToolWork = completedToolsInTurn > 0;
    inFlightHostTools.clear();
    completedToolsInTurn = 0;
    if (pending.size && (interruptedTools || !completed)) {
      const nowMs = yield* Clock.currentTimeMillis;
      contextState.invalidateProtocol("unconfirmed_delivery");
      const reason = interruptedTools
        ? "Host turn ended while a tool or submission was still in flight; reconcile current state before retrying."
        : "Host turn ended before confirming completion; reconcile current state before retrying.";
      for (const [chatId, turnId] of pending) {
        contextState.markUnknownOutcome(chatId, turnId, reason, nowMs);
      }
    }
    if (completed && pending.size) {
      const turnNowMs = yield* Clock.currentTimeMillis;
      // An empty reply to a batch says nothing about which request the provider
      // worked on. Give each omitted request one turn of its own before failing
      // it. A focused turn spends only that request's budget, even if it closes
      // or is cancelled before the native turn ends. Parked or healthy
      // local-process waits stay alive without consuming missing-reply retries.
      let first: [ThreadId, TurnId] | undefined;
      const stalledIds = new Set<ThreadId>();
      const activeUnparked = new Map<ThreadId, TurnId>();
      for (const [id, turnId] of pending) {
        const info = reports.get(id);
        if (!info) {
          yield* finish(id, "failed", missingSharedReply);
          continue;
        }
        if (parked.has(id) || monitor.hasActiveHealthyProcess(id, turnNowMs)) {
          continue;
        }
        activeUnparked.set(id, turnId);
        if (
          hadToolWork &&
          (info.progressed || info.resumed || info.answeredCheck || hadSiblingFinal)
        ) {
          info.continuations = 0;
          info.toolContinuations = 0;
        }
        const count = info.continuations ?? 0;
        const toolCount = info.toolContinuations ?? 0;
        if (info.repair === "queued") {
          first ??= [id, turnId];
          continue;
        }
        if (info.repair === "deferred") continue;
        const resumedAtBoundary =
          count === 1 &&
          info.resumed &&
          (info.state === "waiting" || (info.state === "working" && info.lastUpdate !== undefined));
        const stalled =
          !hadToolWork &&
          count > 0 &&
          !info.progressed &&
          !resumedAtBoundary &&
          !info.answeredCheck;
        if (count >= 4 || toolCount >= 12 || (stalled && info.repair !== "batch")) {
          yield* finish(id, "failed", missingSharedReply);
          activeUnparked.delete(id);
          continue;
        }
        if (stalled) {
          stalledIds.add(id);
          first ??= [id, turnId];
        }
        info.repair = stalled ? "queued" : "deferred";
      }
      const requested = first ? new Map([first]) : activeUnparked;
      for (const id of requested.keys()) {
        const info = reports.get(id)!;
        info.repair = requested.size > 1 ? "batch" : "focused";
        if (hadToolWork && !stalledIds.has(id)) {
          if (!hadSiblingFinal && !info.progressed && !info.resumed && !info.answeredCheck) {
            info.toolContinuations = (info.toolContinuations ?? 0) + 1;
          }
        } else if (!hadSiblingFinal || stalledIds.has(id)) {
          info.continuations = (info.continuations ?? 0) + 1;
        }
        info.progressed = false;
        info.resumed = false;
        info.answeredCheck = false;
      }
      if (requested.size === 0) {
        clearTurn();
        return;
      }
      const refused = yield* resumeRequests(requested, { needsRecords: interruptedTools });
      if (!refused) return;
      if (yield* holdForUsageLimit(refused.detail)) return clearTurn();
      clearTurn();
      return yield* failRefused(refused.detail, missingSharedReply);
    }
    const refusal = event.type === "turn.completed" ? event.payload.errorMessage : undefined;
    const held = !completed && (yield* holdForUsageLimit(refusal));
    clearTurn();
    if (completed) return providerAnswered();
    if (!held) {
      yield* failRefused(refusal, "The shared provider turn ended before this request finished.");
    }
  });
  // Native events carry account-wide context. Never project the raw host
  // output, credentials, tool arguments or native cursor onto a Solla chat.
  const nativeEvents = native.streamEvents.pipe(
    Stream.tap((event) =>
      isSharedHost(event.threadId) ? lock.withPermits(1)(onHostEvent(event)) : Effect.void,
    ),
    Stream.filter(
      (event) =>
        !isSharedHost(event.threadId) ||
        event.type === "account.updated" ||
        event.type === "account.rate-limits.updated" ||
        event.type === "auth.status",
    ),
  );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* flushCheckpointWrites;
      checkpointQueueClosed = true;
      if (host) clearSharedHost(host.id);
      unsubscribeObservations?.();
      unsubscribeObservations = undefined;
      monitor.disposeAll();
      if (pendingCheckpointWrites) {
        yield* Queue.shutdown(pendingCheckpointWrites);
      }
      yield* Queue.shutdown(localObservations);
      yield* Queue.shutdown(events);
    }),
  );

  // Keep an ordered list of small wake handles. Only its head can enter send.
  // Steering must bypass the line, otherwise a correction could wait on its own
  // final. Position updates publish live whenever waiters join, leave, park, or
  // are promoted to the front.
  const withTurnAdmission: NonNullable<Adapter["withTurnAdmission"]> = (input, send, wait) =>
    Effect.suspend(() => {
      const { threadId } = input;
      const session = sessions.get(threadId);
      if (!session || (canSteer() && (input.liveSteerTarget || pending.has(threadId)))) return send;
      const key = Symbol();
      const ticket: WaitingTicket = {
        key,
        threadId,
        nextBytes: Buffer.byteLength(input.input ?? ""),
        ready: Deferred.makeUnsafe<void>(),
        urgent: false,
      };
      const fits = () =>
        !usageHold &&
        (!testingUsage || (!nativeTurn && !pending.size)) &&
        activeSlotCount() < activeLimit &&
        (canSteer() || !nativeTurn) &&
        (!exhausted(ticket.nextBytes, ticket.urgent) || (!nativeTurn && !pending.size));
      let announced = false;
      const release = Effect.sync(() => {
        const index = waiting.indexOf(ticket);
        if (index !== -1) {
          waiting.splice(index, 1);
          notifyWaiters();
        }
      });
      return Effect.gen(function* () {
        if (!pending.size) forgetUsageHoldForOtherModel(input.modelSelection);
        waiting.push(ticket);
        yield* announceUsageHold(threadId);
        const enqueueNowMs = yield* Clock.currentTimeMillis;
        tryParkLongWaitingRequests(enqueueNowMs, false);
        notifyWaiters();
        while (sessions.get(threadId) === session) {
          const index = waiting.indexOf(ticket);
          if (index === -1) break;
          if (index === 0 && fits()) break;
          const ready = Deferred.makeUnsafe<void>();
          ticket.ready = ready;
          const position = index + 1;
          const total = waiting.length;
          const activeCount = activeSlotCount();
          const changed =
            !announced ||
            !ticket.lastReported ||
            ticket.lastReported.position !== position ||
            ticket.lastReported.total !== total ||
            ticket.lastReported.activeCount !== activeCount;
          if (changed) {
            announced = true;
            ticket.lastReported = { position, total, activeCount };
            const status: ProviderCapacityWaitStatus = {
              limit: activeLimit,
              queuePosition: position,
              queueTotal: total,
              activeCount,
              providerInstanceId: instanceId,
            };
            yield* wait?.(status) ?? Effect.void;
            const nextIndex = waiting.indexOf(ticket);
            if (nextIndex === -1 || (nextIndex === 0 && fits())) break;
          }
          yield* Deferred.await(ready);
        }
        if (announced) {
          yield* wait?.(null) ?? Effect.void;
          announced = false;
        }
        if (ticket.refusal) return yield* failure(ticket.refusal);
        if (!waiting.includes(ticket) || sessions.get(threadId) !== session)
          return yield* new ProviderAdapterSessionClosedError({ provider, threadId });
        return yield* send;
      }).pipe(
        Effect.ensuring(release),
        Effect.ensuring(
          Effect.suspend(() => (announced ? (wait?.(null) ?? Effect.void) : Effect.void)),
        ),
      );
    });

  const promoteWaitingTurn: NonNullable<Adapter["promoteWaitingTurn"]> = (threadId) =>
    Effect.sync((): ProviderCapacityQueuePromoteResult => {
      if (pending.has(threadId)) {
        return { promoted: false, reason: "already-active" };
      }
      const index = waiting.findIndex((ticket) => ticket.threadId === threadId);
      if (index === -1) {
        return { promoted: false, reason: "not-waiting" };
      }
      const ticket = waiting[index]!;
      ticket.urgent = true;
      if (usageHold) {
        // The person asked, so this try does not count towards giving up.
        usageHoldAttempts = 0;
        changeUsageHold({ ...usageHold, resumeAt: 0 });
      }
      if (index === 0) {
        notifyWaiters();
        return {
          promoted: false,
          reason: "already-front",
          queuePosition: 1,
          queueTotal: waiting.length,
        };
      }
      waiting.splice(index, 1);
      waiting.unshift(ticket);
      notifyWaiters();
      return {
        promoted: true,
        queuePosition: 1,
        queueTotal: waiting.length,
      };
    });

  const adapter: Adapter = {
    ...native,
    withTurnAdmission,
    promoteWaitingTurn,
    streamEvents: Stream.merge(nativeEvents, Stream.fromQueue(events)),
    startSession: (input) =>
      Effect.gen(function* () {
        const { threadId } = input;
        if (isSharedHost(threadId)) return yield* failure("Reserved provider session identifier.");
        if (!(yield* enabled)) {
          if (sessions.has(threadId)) yield* lock.withPermits(1)(detach(threadId));
          return yield* native.startSession(
            isSharedCursor(input.resumeCursor) ? { ...input, resumeCursor: undefined } : input,
          );
        }
        if (yield* native.hasSession(threadId)) yield* native.stopSession(threadId);
        return yield* lock.withPermits(1)(
          Effect.gen(function* () {
            yield* cancel(threadId);
            if (sessions.has(threadId)) invalidateWaiters(threadId);
            yield* open(input);
            const ts = yield* now;
            const session: ProviderSession = {
              threadId,
              provider,
              providerInstanceId: instanceId,
              status: "ready",
              cwd: input.cwd ?? root,
              model: input.modelSelection?.model,
              runtimeMode: "full-access",
              resumeCursor: sharedCursor,
              createdAt: ts,
              updatedAt: ts,
            };
            sessions.set(threadId, session);
            if (host) registerSharedHostChat(host.id, threadId);

            return session;
          }),
        );
      }),
    sendTurn: (input, opts) =>
      Effect.suspend(() => {
        const { threadId } = input;
        if (!sessions.has(threadId)) return native.sendTurn(input, opts);
        return lock.withPermits(1)(
          Effect.gen(function* () {
            const session = sessions.get(threadId);
            const previous = pending.get(threadId);
            if (
              !session ||
              (!!session.activeTurnId && !previous) ||
              (input.liveSteerTarget &&
                (input.liveSteerTarget.activeTurnId !== previous ||
                  input.liveSteerTarget.providerInstanceId !== instanceId))
            )
              return yield* new ProviderAdapterSessionClosedError({ provider, threadId });
            if (input.autoCompactionThresholdPercentage !== undefined) {
              hostAutoCompactionThresholdPercentage = input.autoCompactionThresholdPercentage;
            }
            if (input.tokenOptimizerEnabled !== undefined) {
              hostTokenOptimizerEnabled = input.tokenOptimizerEnabled;
            }
            // Never retire a busy host, including after a sibling final while
            // its native turn is still delivering tool receipts. When idle,
            // reopen if the requested model/effort selection changed so
            // session-scoped effort options (e.g. Claude fixed/auto effort)
            // propagate identically to non-shared mode.
            const selection = input.modelSelection ?? host?.selection;
            const selectionChangedWhileIdle =
              !previous &&
              host !== undefined &&
              input.modelSelection !== undefined &&
              !Equal.equals(host.selection, input.modelSelection) &&
              !pending.size &&
              !nativeTurn;
            if (
              !previous &&
              host &&
              (selectionChangedWhileIdle ||
                shouldRotateWhenIdle(Buffer.byteLength(input.input ?? ""))) &&
              !pending.size &&
              !nativeTurn
            ) {
              yield* retire();
            }
            if (!host)
              yield* open({
                threadId,
                modelSelection: selection,
                runtimeMode: "full-access",
                ...(hostAutoCompactionThresholdPercentage !== undefined
                  ? { autoCompactionThresholdPercentage: hostAutoCompactionThresholdPercentage }
                  : {}),
                ...(hostTokenOptimizerEnabled !== undefined
                  ? { tokenOptimizerEnabled: hostTokenOptimizerEnabled }
                  : {}),
              });
            if (!host) return yield* failure("Shared provider unavailable.");
            if (host.selection === undefined && input.modelSelection !== undefined) {
              host = { id: host.id, selection: input.modelSelection };
            }
            const effectiveSelection = input.modelSelection ?? host.selection;
            registerSharedHostChat(host.id, threadId);
            const turnId = previous ?? TurnId.make(NodeCrypto.randomUUID());
            // Only the saved path crosses the JSON boundary. A clipboard
            // paste has an attachment ID just like a file selected on disk.
            const images = yield* Effect.forEach(input.attachments ?? [], (attachment) =>
              Effect.gen(function* () {
                const missing = () =>
                  failure(
                    "The saved image is missing or unreadable. Attach it again before sending.",
                  );
                if (!storage || attachment.type !== "image") return yield* missing();
                const { attachmentsDir, fileSystem, path } = storage;
                const file = resolveAttachmentPath({ attachmentsDir, attachment });
                if (!file) return yield* missing();
                const [baseDir, real, stat] = yield* Effect.all([
                  fileSystem.realPath(attachmentsDir),
                  fileSystem.realPath(file),
                  fileSystem.stat(file),
                ]).pipe(Effect.mapError(missing));
                if (
                  path.dirname(real) !== baseDir ||
                  path.basename(real) !== path.basename(file) ||
                  stat.type !== "File" ||
                  stat.size <= 0n ||
                  stat.size !== BigInt(attachment.sizeBytes)
                )
                  return yield* missing();
                return { ...attachment, path: real };
              }),
            );
            const nowMs = yield* Clock.currentTimeMillis;
            const cwd = session.cwd ?? root;
            if (input.compactBeforeSend) {
              contextState.invalidateProtocol("compaction");
            }
            if (isProviderHandoffTurnInput(input.input)) {
              contextState.invalidateProtocol("provider_or_model_switch");
            }
            const hadDisconnectedCheckpoint =
              !previous && contextState.getDisconnectedCheckpoint(threadId) !== undefined;
            const liveTrackedCommandAtReconnect =
              hadDisconnectedCheckpoint && checkpointStore
                ? yield* checkpointStore
                    .hasLiveTrackedCommand(threadId)
                    .pipe(Effect.orElseSucceed(() => false))
                : false;
            const chatTools = readMcpProviderSession(threadId);
            const beforeFollowUp = previous
              ? contextState.getActiveRecord(threadId, previous)
              : undefined;
            contextState.upsertRequest({
              chatId: threadId,
              requestId: turnId,
              workingDirectory: cwd,
              mode: input.interactionMode ?? "default",
              message: splitStandingText(
                input.input ?? "",
                chatTools?.shellBridgeInstructions,
              ).own.trimEnd(),
              followUp: !!previous,
              images: images.map((image, index) => ({
                position: index + 1,
                attachmentId: image.id,
                messageId: input.imageMessageIds?.[index] ?? input.messageId,
                name: image.name,
                mimeType: image.mimeType,
                path: image.path,
              })),
              timestamp: nowMs,
              summarizer: options?.summarizer,
            });
            if (liveTrackedCommandAtReconnect) {
              contextState.markUnknownOutcome(
                threadId,
                turnId,
                "Server restarted while a live command is still running; reconcile with the live process before retrying. Never repeat external actions, grant approvals, or mark parked work complete.",
                nowMs,
              );
            }
            const requiresReviewRules = isVibeReviewThreadId(threadId);
            const decision = resolveProtocolInstall(requiresReviewRules);
            const includeActiveContext =
              !options?.legacyFullProtocol &&
              (!!previous ||
                hadDisconnectedCheckpoint ||
                (decision.installBase &&
                  decision.reason !== "fresh_session" &&
                  decision.reason !== null));
            // The message itself carries what a follow-up just added.
            const activeRecord = includeActiveContext
              ? contextState.buildRecoveryEntries(new Map([[threadId, turnId]]), beforeFollowUp)[0]
              : undefined;
            const shortened = options?.legacyFullProtocol
              ? { message: input.input, carries: [] }
              : contextState.repeatedText.shorten(input.input ?? "", chatTools);
            const maxSubagents = currentMaxSubagents();
            const activeRequestCount = pending.has(threadId) ? pending.size : pending.size + 1;
            const request = sharedRequest(
              { ...input, input: shortened.message },
              turnId,
              cwd,
              !!previous,
              images,
              options?.legacyFullProtocol
                ? {
                    policyVersion: decision.policyVersion,
                    installBase: true,
                    installReview: requiresReviewRules,
                    maxSubagents,
                  }
                : {
                    policyVersion: decision.policyVersion,
                    installBase: decision.installBase,
                    installReview: decision.installReview,
                    installReason: decision.reason,
                    maxSubagents,
                    activeRequestCount,
                    activeRecord,
                  },
            );
            const isSteeringHost = Boolean(nativeTurn && canSteer());
            // A held turn is taken in here and delivered by the prompt that ends the hold.
            const takeIn = Effect.as(opts?.onNativeDispatch ?? Effect.void, undefined);
            const send = native
              .sendTurn(
                {
                  threadId: host.id,
                  input: request,
                  // These adapters support file references natively. The others
                  // use the same paths in the envelope instead of inlining bytes.
                  ...(provider === "codex" || provider === "mcpBridge"
                    ? { attachments: input.attachments }
                    : {}),
                  messageId: input.messageId,
                  modelSelection: effectiveSelection,
                  ...hostTurnDefaults({
                    steer: isSteeringHost,
                    messageText: input.messageText ?? input.input,
                  }),
                  ...(isSteeringHost && nativeTurn
                    ? {
                        liveSteerTarget: {
                          providerInstanceId: instanceId,
                          activeTurnId: nativeTurn,
                        },
                      }
                    : {}),
                },
                opts,
              )
              .pipe(
                Effect.catch((error) =>
                  isSteeringHost
                    ? Effect.fail(error)
                    : holdForUsageLimit(refusalDetail(error)).pipe(
                        Effect.flatMap((held) => (held ? takeIn : Effect.fail(error))),
                      ),
                ),
                Effect.tapError(() =>
                  Effect.sync(() => {
                    contextState.invalidateProtocol("unconfirmed_delivery");
                    if (previous) {
                      contextState.markUnknownOutcome(
                        threadId,
                        turnId,
                        "Follow-up delivery failed before host confirmation; reconcile current state before retrying.",
                        nowMs,
                      );
                    } else if (hadDisconnectedCheckpoint) {
                      // This was an attempt to resume existing work. Keep the
                      // receipts and wait state for the next reconnect.
                      contextState.recordDisconnectedCheckpoint(
                        threadId,
                        turnId,
                        "Reconnect failed before confirmation. Reconcile pending work and receipts before retrying. Never repeat an external action, grant approval, or mark parked work complete.",
                        nowMs,
                      );
                    } else {
                      contextState.recordCompletedRequest(threadId, turnId);
                    }
                  }),
                ),
              );
            const result = yield* usageHold ? takeIn : send;
            if (result && !options?.legacyFullProtocol) {
              contextState.markProtocolSent({
                policyVersion: decision.policyVersion,
                includedBase: decision.installBase,
                includedReview: decision.installReview,
              });
              contextState.repeatedText.sent(threadId, shortened.carries);
            }
            if (!previous) admitted++;
            const requestBytes = Buffer.byteLength(request);
            contextBytes += requestBytes;
            if (result) nativeTurn = result.turnId;
            unanswered.set(threadId, [
              ...((previous && unanswered.get(threadId)) || []),
              { messageId: input.messageId, message: input.input ?? "" },
            ]);
            const ts = yield* now;
            const startedAt = yield* Clock.currentTimeMillis;
            pending.set(threadId, turnId);
            parked.delete(threadId);
            parkedSince.delete(threadId);
            notifyWaiters();
            if (result) {
              usageLedger.recordModelCall({
                instanceId,
                provider,
                nativeTurnId: result.turnId,
                callKind: previous ? "follow_up" : "request",
                promptBytes: requestBytes,
                model: host.selection?.model ?? session.model,
                task: { chatId: threadId, requestId: turnId },
                activeTasks: Array.from(pending.entries(), ([chatId, requestId]) => ({
                  chatId,
                  requestId,
                })),
                atMs: startedAt,
              });
            }
            const prior = previous ? reports.get(threadId) : undefined;
            reports.set(threadId, {
              startedAt: prior?.startedAt ?? startedAt,
              last: startedAt,
              hints: 0,
              ...(prior?.workerActivityAt !== undefined
                ? { workerActivityAt: prior.workerActivityAt }
                : {}),
            });
            monitor.registerRequest(threadId, turnId, startedAt);
            Deferred.doneUnsafe(wake, Effect.void);
            sessions.set(threadId, {
              ...session,
              status: "running",
              activeTurnId: turnId,
              updatedAt: ts,
            });
            if (!previous)
              yield* emit({
                ...base(threadId, turnId, ts),
                type: "turn.started",
                payload: { model: session.model },
              });
            if (input.messageId && !native.capabilities.messageDeliveryReceipts)
              yield* emit({
                ...base(threadId, turnId, ts),
                type: "message.delivered",
                payload: { messageId: input.messageId },
              });
            yield* announceUsageHold(threadId);
            return { threadId, turnId, resumeCursor: sharedCursor };
          }),
        );
      }),
    interruptTurn: (id, turnId) =>
      Effect.suspend(() =>
        sessions.has(id)
          ? lock.withPermits(1)(cancel(id, turnId))
          : native.interruptTurn(id, turnId),
      ),
    stopSession: (id) =>
      Effect.suspend(() =>
        sessions.has(id) ? lock.withPermits(1)(detach(id)) : native.stopSession(id),
      ),
    hasSession: (id) =>
      Effect.suspend(() => (sessions.has(id) ? Effect.succeed(true) : native.hasSession(id))),
    listSessions: () =>
      native
        .listSessions()
        .pipe(
          Effect.map((all) => [
            ...all.filter((s) => !isSharedHost(s.threadId) && !sessions.has(s.threadId)),
            ...sessions.values(),
          ]),
        ),
    stopAll: () =>
      Effect.gen(function* () {
        unsubscribeObservations?.();
        unsubscribeObservations = undefined;
        monitor.disposeAll();
        if (host) clearSharedHost(host.id);
        if (checkpointStore) {
          const stopNowMs = yield* Clock.currentTimeMillis;
          contextState.preserveAllActiveForRestart(
            "Server restarted before completion; reconcile receipts, live commands, and parked waits before retrying. Never repeat external actions, grant approvals, or mark parked work complete.",
            stopNowMs,
          );
        }
        sessions.clear();
        invalidateWaiters();
        pending.clear();
        parked.clear();
        parkedSince.clear();
        unanswered.clear();
        reports.clear();
        forgetUsageHold();
        contextState.clearAllActive();
        contextState.invalidateProtocol("restart");
        host = undefined;
        clearTurn();
        yield* flushCheckpointWrites;
        return yield* native.stopAll();
      }),
    ...(native.compactSessionHistory
      ? {
          compactSessionHistory: (id: ThreadId) =>
            Effect.suspend(() => {
              if (!sessions.has(id)) return native.compactSessionHistory!(id);
              return lock.withPermits(1)(
                Effect.gen(function* () {
                  // Compacting is a request too, and a spent account refuses it.
                  if (!host || usageHold) return false;
                  const compacted = yield* native.compactSessionHistory!(host.id);
                  if (compacted) {
                    contextState.invalidateProtocol("compaction");
                    resetContextBudgetAfterCompaction();
                    usageLedger.recordCompaction({
                      instanceId,
                      provider,
                      atMs: yield* Clock.currentTimeMillis,
                    });
                  }
                  return compacted;
                }),
              );
            }),
        }
      : {}),
    ...(native.compactIdleSession
      ? {
          compactIdleSession: (id: ThreadId) =>
            Effect.suspend(() => {
              if (!sessions.has(id)) return native.compactIdleSession!(id);
              return lock.withPermits(1)(
                Effect.gen(function* () {
                  // Compacting is a request too, and a spent account refuses it.
                  if (!host || usageHold) return false;
                  const compacted = yield* native.compactIdleSession!(host.id);
                  if (compacted) {
                    contextState.invalidateProtocol("compaction");
                    resetContextBudgetAfterCompaction();
                    usageLedger.recordCompaction({
                      instanceId,
                      provider,
                      atMs: yield* Clock.currentTimeMillis,
                    });
                  }
                  return compacted;
                }),
              );
            }),
        }
      : {}),
    readThread: (id) =>
      Effect.suspend(() =>
        sessions.has(id) ? Effect.succeed({ threadId: id, turns: [] }) : native.readThread(id),
      ),
    rollbackThread: (id, count) =>
      Effect.suspend(() =>
        sessions.has(id)
          ? Effect.fail(failure("A shared conversation cannot roll back another chat."))
          : native.rollbackThread(id, count),
      ),
  };
  return adapter;
});
