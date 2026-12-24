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
import { AGENT_CONTINUE_PROMPT, stripAgentStopToken } from "@t3tools/shared/agentMode";
import { isUsageLockedError } from "@t3tools/shared/threadPause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { readMcpProviderSession } from "../../mcp/McpProviderSession.ts";
import {
  isProviderHandoffTurnInput,
  providerHandoffTurnRequest,
  shortenProviderHandoffTurn,
} from "../../orchestration/ProviderHandoff.ts";
import * as Equal from "effect/Equal";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
  missingSharedReply,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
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
import {
  admissionOrder,
  countPeopleInARow,
  givesWay,
  isBackgroundTurn,
  nextTurn,
  type AdmissionLimits,
} from "../sharedAdmission.ts";
import { unrecordedSubmission, unrecordedSubmissionNote } from "../sharedClaimCheck.ts";
import { readSharedMessage } from "../sharedRequestGoal.ts";
import type { SharedWorkMemory } from "../sharedWorkMemory.ts";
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
  isSettlingReceipt,
  SharedContextState,
  type ActiveSharedRequestRecord,
  type SharedContextCheckpointEvent,
  type SharedProtocolInvalidationReason,
} from "../sharedContextState.ts";
import type { SharedConversationCheckpointStoreShape } from "../../persistence/Services/SharedConversationCheckpoints.ts";
import {
  accountReadsSpent,
  limitReset,
  saysWhichLimit,
  SHARED_USAGE_HOLD_CHECK_MS,
  type SharedUsageHold,
  usageCameBack,
  usageHoldNotice,
  usageHoldUntil,
  usageLimitFailure,
  type UsageReport,
} from "../sharedUsageHold.ts";
import { getSharedUsageLedger, type SharedUsageLedger } from "../sharedUsageLedger.ts";
import {
  addUsageReport,
  paceBackgroundWork,
  type UsagePacing,
  usagePacingNotice,
  type UsageReadings,
} from "../sharedUsagePacing.ts";
import {
  encodeSharedMessage,
  isSharedCursor,
  isSharedHost,
  requestMissingReplies,
  sharedCursor,
  sharedEventWake,
  sharedHistoryNote,
  sharedHostPrefix,
  sharedProtocolPolicyVersion,
  sharedReplyReader,
  type SharedMessageStart,
  sharedRequest,
  sharedRestoreFields,
  sharedStatusCheckMessage,
  sharedWaitMessage,
  type SharedUnansweredMessage,
} from "./sharedConversationProtocol.ts";

const TOOL_LIFECYCLE_ITEM_TYPE_SET: ReadonlySet<string> = new Set(TOOL_LIFECYCLE_ITEM_TYPES);

export const DEFAULT_SHARED_MAX_ACTIVE_REQUESTS = 6;
/** Work Solla starts by itself runs one at a time, and people's messages join it. */
export const DEFAULT_SHARED_MAX_BACKGROUND_REQUESTS = 1;
export const DEFAULT_SHARED_MAX_PARKED_REQUESTS = 18;
export const DEFAULT_SHARED_MAX_REQUESTS_PER_CONTEXT = 128;
export const DEFAULT_SHARED_MAX_CONTEXT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_SHARED_IDLE_ROTATE_REQUESTS = 18;
export const DEFAULT_SHARED_IDLE_ROTATE_BYTES = 256 * 1024;
/** Every step reads the whole conversation again, so old work in it is paid for each time. */
export const DEFAULT_SHARED_ROTATE_AFTER_TOKENS = 40_000;
/** People who keep writing can keep a conversation open all day. Background work joins it then. */
const MAX_WAIT_FOR_NEW_CONVERSATION_MS = 10 * 60_000;
/** A window without a reset time never says when it is a new one. */
const PACING_NOTICE_REPEAT_MS = 24 * 60 * 60_000;
/** About as many tokens in tool calls, for providers that don't report the size. */
const ROTATE_AFTER_TOOL_CALLS = 16;
export const DEFAULT_SHARED_PARK_WAITING_AFTER_MS = 15_000;
const MAX_CHATS_WITHOUT_HISTORY = 256;
const MAX_MISSED_STOPS = 32;
/** How long the shared agent gets to act on the result of its own tool call. */
const OWN_RESULT_GRACE_MS = 30_000;

export interface SharedConversationOptions {
  readonly policy?: Partial<SharedMonitorPolicy> | undefined;
  readonly wakeCoalesceMs?: number | undefined;
  /** Disables local event deferral for baseline before/after benchmark comparisons. */
  readonly legacyPollingOnly?: boolean | undefined;
  /** Maximum distinct active (non-parked) unfinished requests in one native conversation. */
  readonly maxActiveRequests?: number;
  /** How many of the active requests may be work Solla started by itself. */
  readonly maxBackgroundRequests?: number;
  /** Maximum parked long-waiting requests retained concurrently alongside active slots. */
  readonly maxParkedRequests?: number;
  /** Quiet duration after entering an observed wait before yielding the chat's active slot. */
  readonly parkWaitingAfterMs?: number;
  /** Rotate at the next safe boundary once either budget is spent. */
  readonly maxRequestsPerContext?: number;
  readonly maxContextBytes?: number;
  /**
   * Once a conversation has grown by this many tokens, as the provider counts them, background
   * work starts a new one. Tool calls stand in for providers that report no size. Null goes by
   * requests and bytes only, and only once nothing waits: the baseline for benchmarks.
   */
  readonly rotateAfterTokens?: number | null;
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
  /** Shared by every account's adapter, so a chat keeps its work when it changes account. */
  readonly workMemory?: SharedWorkMemory | undefined;
  /** The account's last cached status, read for when a usage limit resets. */
  readonly accountSnapshot?: Effect.Effect<ServerProvider> | undefined;
}

export type SharedConversationMonitorOptions = SharedConversationOptions;

type Adapter = ProviderAdapterShape<ProviderAdapterError>;
const now = Effect.map(DateTime.now, DateTime.formatIso);

/** The assistant message an event writes to, when the provider names it. */
const assistantMessageId = (event: ProviderRuntimeEvent) =>
  (event.type === "content.delta" && event.payload.streamKind === "assistant_text") ||
  ((event.type === "item.started" ||
    event.type === "item.updated" ||
    event.type === "item.completed") &&
    event.payload.itemType === "assistant_message")
    ? event.itemId
    : undefined;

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
  /** Chats that have talked to the current host, and chats whose talk went with a past one. */
  const hostChats = new Set<ThreadId>();
  const withoutHistory = new Set<ThreadId>();
  /** Stopped requests the host still believes in, until its next prompt says otherwise. */
  const missedStops = new Map<TurnId, ThreadId>();
  /** When each assistant message still being written began. */
  const openMessages = new Map<string, SharedMessageStart>();
  let order = 0;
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
      /** A reply begun before this was written without seeing the newest message. */
      followedUp?: SharedMessageStart;
      claimChecked?: boolean;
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
  const contextState = new SharedContextState({
    workMemory: options?.workMemory,
    ...(pendingCheckpointWrites
      ? {
          onCheckpointChange: (event) => {
            if (!checkpointQueueClosed) {
              Queue.offerUnsafe(pendingCheckpointWrites, event);
            }
          },
        }
      : {}),
  });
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
  const clock = yield* Clock.Clock;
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
  /** The newest rate-limit report that says something about the account's limits. */
  let usageReport: UsageReport | undefined;
  const usageReadings: UsageReadings = new Map();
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
  const requestedLimit = options?.maxActiveRequests ?? DEFAULT_SHARED_MAX_ACTIVE_REQUESTS;
  const activeLimit = canSteer()
    ? Number.isSafeInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(16, requestedLimit)
      : DEFAULT_SHARED_MAX_ACTIVE_REQUESTS
    : 1;
  const limits: AdmissionLimits = {
    active: activeLimit,
    background: options?.maxBackgroundRequests ?? DEFAULT_SHARED_MAX_BACKGROUND_REQUESTS,
  };
  const maxParkedRequests = Math.max(
    activeLimit,
    options?.maxParkedRequests ?? DEFAULT_SHARED_MAX_PARKED_REQUESTS,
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
  const rotateAfterTokens =
    options?.rotateAfterTokens === undefined
      ? DEFAULT_SHARED_ROTATE_AFTER_TOKENS
      : options.rotateAfterTokens;
  let toolCallsInContext = 0;
  /** The conversation's size at its first and last model call, when the provider says. */
  let contextTokens: { readonly first: number; readonly last: number } | undefined;
  const exhausted = (nextBytes: number, urgent = false) => {
    if (admitted <= 0) return false;
    if (urgent && usingDefaultContextBudget) return false;
    return admitted >= contextLimit || contextBytes + nextBytes >= byteLimit;
  };
  /** Whether the next request should start a new conversation, once nobody uses this one. */
  const shouldRotateWhenIdle = (nextBytes: number) => {
    if (exhausted(nextBytes)) return true;
    if (!usingDefaultContextBudget || admitted <= 0) return false;
    if (rotateAfterTokens !== null && contextTokens !== undefined) {
      return contextTokens.last - contextTokens.first >= rotateAfterTokens;
    }
    return (
      (rotateAfterTokens !== null && toolCallsInContext >= ROTATE_AFTER_TOOL_CALLS) ||
      admitted >= DEFAULT_SHARED_IDLE_ROTATE_REQUESTS ||
      contextBytes >= DEFAULT_SHARED_IDLE_ROTATE_BYTES
    );
  };

  interface WaitingTicket {
    readonly key: symbol;
    readonly threadId: ThreadId;
    readonly nextBytes: number;
    ready: Deferred.Deferred<void>;
    readonly background: boolean;
    urgent: boolean;
    /** Set while background work waits to save usage for people. */
    pacing: UsagePacing | null;
    readonly paced: boolean;
    /** Since when only the size of the conversation holds this background work back. */
    heldBySizeSince?: number | undefined;
    /** It has waited long enough for a new conversation. */
    takesAnySize: boolean;
    /** Why the provider will not take this turn, when waiting longer cannot help. */
    refusal?: string;
    lastReported?: ProviderCapacityWaitStatus;
  }

  const waiting: WaitingTicket[] = [];
  /** The ticket on its way into the conversation. Others wait until it is in. */
  let entering: WaitingTicket | undefined;
  let peopleInARow = 0;
  /** Chats whose current request Solla started by itself. */
  const backgroundChats = new Set<ThreadId>();
  /** Which usage window each chat was told about, until that window is over. */
  const toldPacing = new Map<ThreadId, { readonly window: string; readonly until: number }>();
  const activeSlotCount = () => Math.max(0, pending.size - parked.size);
  const activeBackgroundCount = () => {
    let count = 0;
    for (const id of backgroundChats) if (pending.has(id) && !parked.has(id)) count += 1;
    return count;
  };
  const queueInOrder = () => admissionOrder(waiting, peopleInARow);
  /**
   * Each of its many steps would read everything already in there. Parked chats can keep a
   * conversation open for hours, so only the ones at work are worth waiting for.
   */
  const waitsForNewConversation = (ticket: WaitingTicket) =>
    givesWay(ticket) &&
    rotateAfterTokens !== null &&
    (nativeTurn !== undefined || pending.size > 0) &&
    (activeSlotCount() > 0 || parked.size === 0) &&
    shouldRotateWhenIdle(0);
  const mayEnter = (ticket: WaitingTicket) => {
    if (usageHold || (!canSteer() && nativeTurn)) return false;
    if (!nativeTurn && !pending.size) return true;
    return (
      !testingUsage &&
      !exhausted(ticket.nextBytes, ticket.urgent) &&
      (ticket.takesAnySize || !waitsForNewConversation(ticket))
    );
  };
  const isNext = (ticket: WaitingTicket) =>
    entering === undefined &&
    nextTurn({
      waiting,
      peopleInARow,
      active: activeSlotCount(),
      activeBackground: activeBackgroundCount(),
      limits,
      canStart: mayEnter,
    }) === ticket;
  const notifyWaiters = () => {
    for (const ticket of waiting) Deferred.doneUnsafe(ticket.ready, Effect.void);
  };
  const resetContextBudgetAfterCompaction = () => {
    admitted = pending.size;
    contextBytes = 0;
    contextTokens = undefined;
    toolCallsInContext = 0;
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

  const stopsToRepeat = (except?: TurnId) =>
    Array.from(missedStops, ([requestId, chatId]) => ({ chatId, requestId })).filter(
      ({ requestId }) => requestId !== except,
    );
  /** The host has now heard from these chats, so what they say next follows on from it. */
  const reachedHost = (chats: Iterable<ThreadId>) => {
    for (const chatId of chats) {
      hostChats.add(chatId);
      withoutHistory.delete(chatId);
    }
  };
  const rememberMissedStop = (chatId: ThreadId, requestId: TurnId) => {
    missedStops.set(requestId, chatId);
    if (missedStops.size > MAX_MISSED_STOPS) {
      const oldest = missedStops.keys().next();
      if (!oldest.done) missedStops.delete(oldest.value);
    }
  };
  /**
   * What a wake, status check or stop has to give back to a host that was compacted: the rules,
   * and the records of the listed chats only. `accepted` runs once the provider took the prompt.
   */
  const restoreFor = (chats: ReadonlyMap<ThreadId, TurnId>) => {
    const lost = !options?.legacyFullProtocol && contextState.hasLostProtocol();
    const hasReview = Array.from(chats.keys()).some((id) => isVibeReviewThreadId(id));
    const protocol = resolveProtocolInstall(hasReview);
    const forgotten = new Map(
      options?.legacyFullProtocol
        ? []
        : Array.from(chats).filter(([id]) => contextState.owesRecord(id)),
    );
    const includedReview =
      hasReview && (lost || !contextState.getProtocolState().reviewRulesInstalled);
    return {
      fields: sharedRestoreFields({
        policyVersion: protocol.policyVersion,
        installBase: lost,
        installReview: !options?.legacyFullProtocol && includedReview,
        installReason: protocol.reason,
        maxSubagents: currentMaxSubagents(),
        activeRecords: contextState.buildRecoveryEntries(forgotten),
        stopped: stopsToRepeat(),
      }),
      accepted: () => {
        if (!options?.legacyFullProtocol) {
          contextState.markProtocolSent({
            policyVersion: protocol.policyVersion,
            includedBase: lost,
            includedReview,
          });
        }
        contextState.markRecordsSent(forgotten.keys());
        missedStops.clear();
      },
    };
  };

  /** A saved image that can still be read, straight from the attachments folder. */
  const readSavedImage = Effect.fnUntraced(
    function* (file: string) {
      if (!storage) return undefined;
      const { attachmentsDir, fileSystem, path } = storage;
      const [baseDir, real, stat] = yield* Effect.all([
        fileSystem.realPath(attachmentsDir),
        fileSystem.realPath(file),
        fileSystem.stat(file),
      ]);
      return path.dirname(real) === baseDir &&
        path.basename(real) === path.basename(file) &&
        stat.type === "File" &&
        stat.size > 0n
        ? { path: real, size: stat.size }
        : undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );

  const finish = Effect.fnUntraced(function* (
    threadId: ThreadId,
    state: RuntimeTurnState,
    errorMessage?: string,
  ) {
    const session = sessions.get(threadId);
    const turnId = session?.activeTurnId;
    if (!turnId || !session) return;
    pending.delete(threadId);
    backgroundChats.delete(threadId);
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
      contextState.recordCompletedRequest(
        threadId,
        turnId,
        state === "completed" ? "finished" : "stopped",
      );
    }
    usageLedger.recordTaskTerminal({
      instanceId,
      chatId: threadId,
      requestId: turnId,
      status:
        state === "completed" ? "completed" : state === "interrupted" ? "interrupted" : "failed",
      atMs: finishNowMs,
    });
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
    openMessages.clear();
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
    usageReport = undefined;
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
    const reset = limitReset({ driver: provider, report: usageReport, account, model, nowMs });
    const until = usageHoldUntil({ detail, reset, attempts: usageHoldAttempts, nowMs });
    if (until === null) return false;
    changeUsageHold({
      startedAt: nowMs,
      resumeAt: until.at,
      untilReset: until.known,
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
  /**
   * Closes the native conversation. Everything chats said there goes with it, so idle chats are
   * let go too: their next message then starts a session that carries their history. A chat
   * already on its way in (`sender`, or waiting for a slot) keeps its session and is told.
   */
  const retire = Effect.fnUntraced(function* (sender?: ThreadId) {
    const previous = host;
    for (const id of hostChats) {
      withoutHistory.delete(id);
      withoutHistory.add(id);
      if (
        id !== sender &&
        sessions.get(id)?.activeTurnId === undefined &&
        !waiting.some((ticket) => ticket.threadId === id)
      ) {
        sessions.delete(id);
      }
    }
    while (withoutHistory.size > MAX_CHATS_WITHOUT_HISTORY) {
      const oldest = withoutHistory.values().next();
      if (oldest.done) break;
      withoutHistory.delete(oldest.value);
    }
    hostChats.clear();
    missedStops.clear();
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
      usageLedger.saveSoon();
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
    contextTokens = undefined;
    toolCallsInContext = 0;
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
      // Written here, not by the fiber below, so a final that arrives right behind its receipt
      // is judged with the receipt in place.
      if (observation.kind === "tool.receipt" && observation.receiptKind !== "tool_failed") {
        contextState.recordToolReceipt(chatId, observation.requestId, {
          kind: observation.receiptKind,
          toolName: observation.toolName,
          receiptId: observation.receiptId,
          summary: observation.summary,
          recordedAt: observation.at ?? clock.currentTimeMillisUnsafe(),
        });
      }
      Queue.offerUnsafe(localObservations, { chatId, observation });
    });
  });
  const cancel = Effect.fnUntraced(function* (threadId: ThreadId, expected?: TurnId) {
    const requestId = sessions.get(threadId)?.activeTurnId;
    if (!requestId || (expected && expected !== requestId)) return;
    const attached = pending.has(threadId);
    yield* finish(threadId, "interrupted");
    if (!attached || !host) return;
    if (!nativeTurn || !pending.size || !canSteer()) rememberMissedStop(threadId, requestId);
    if (!nativeTurn) return;
    if (!pending.size) {
      const turn = nativeTurn;
      clearTurn();
      yield* native.interruptTurn(host.id, turn).pipe(Effect.catch(() => retire()));
    } else if (canSteer()) {
      const restore = restoreFor(new Map());
      const cancelInput = encodeSharedMessage({
        ...restore.fields,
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
      if (cancelResult._tag === "Failure") rememberMissedStop(threadId, requestId);
      else {
        restore.accepted();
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
      if (record && canRemind(record)) {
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
    const entries = monitor.drainCoalescedWakeups(time, pending);
    if (entries.length === 0) return;

    const allPureStallProbes = entries.every((entry) =>
      entry.events.every((event) => event.kind === "stall_probe"),
    );
    const listed = new Map(entries.map((entry) => [entry.chatId, entry.requestId] as const));
    const reminders = allPureStallProbes ? takeVisualReminders(listed, time) : undefined;
    const restore = restoreFor(listed);
    const inputPayload = allPureStallProbes
      ? encodeSharedMessage({
          ...restore.fields,
          type: "statusCheck",
          pending: entries.map(({ chatId, requestId }) => ({
            chatId,
            requestId,
            ...(reminders?.has(chatId) ? { visualReminder } : {}),
          })),
          message: sharedStatusCheckMessage,
        })
      : sharedEventWake(entries, restore.fields);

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
    if (result._tag === "Failure") {
      // The next progress check sends them again, or the prompt that ends a usage hold does.
      monitor.requeueWakeups(entries);
      if (!nativeTurn) yield* holdForUsageLimit(refusalDetail(result.failure));
    } else {
      restore.accepted();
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
    }
  });

  const scheduleWakeFlush = () => {
    if (wakeFlushScheduled) return;
    wakeFlushScheduled = true;
    Deferred.doneUnsafe(wakeFlushSignal, Effect.void);
  };

  /** Has the agent look before a hand-in it reported, but has no receipt for, counts as done. */
  const askToCheckClaim = (chatId: ThreadId, requestId: TurnId, tool: string, at: number) => {
    const summary = unrecordedSubmissionNote(tool);
    contextState.markUnknownOutcome(chatId, requestId, summary, at);
    monitor.requeueWakeups([
      {
        chatId,
        requestId,
        events: [{ kind: "unverified_claim", key: `claim:${tool}`, summary, at }],
      },
    ]);
    scheduleWakeFlush();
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
          // A stopped request's tool can still answer. It is not this request's news.
          if (
            "requestId" in observation &&
            !contextState.ownsToolCall(chatId, observation.requestId)
          )
            return;
          const time = yield* Clock.currentTimeMillis;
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
    // Results of chats this prompt is not about stay queued for theirs.
    const wakeups = monitor.drainCoalescedWakeups(undefined, requested);
    const localEventsByChat = new Map(
      wakeups.map((entry) => [entry.chatId, entry.events] as const),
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
          contextState.owesRecord(entry.chatId) ||
          (entry.latestSteering?.length ?? 0) > 0 ||
          (entry.decisions?.length ?? 0) > 0 ||
          entry.visualProgress !== undefined ||
          entry.receipts?.some(isSettlingReceipt) ||
          entry.earlierReceipts !== undefined ||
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
            stopped: stopsToRepeat(),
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
      if (needsRecords) contextState.markRecordsSent(requested.keys());
      missedStops.clear();
    }
    reachedHost(requested.keys());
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
    // A limit that was waited out is over. After a short try the last report still holds.
    if (usageHold?.untilReset) usageReport = undefined;
    changeUsageHold(undefined);
    usageHoldAttempts += 1;
    testingUsage = true;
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
    // Someone may have signed in with another account, whose usage is its own.
    if (event.type === "account.updated") {
      usageReadings.clear();
      toldPacing.clear();
    }
    if (event.type === "account.rate-limits.updated") {
      const raw = event.payload.rateLimits;
      if (saysWhichLimit(provider, raw)) {
        usageReport = { raw, at: yield* Clock.currentTimeMillis };
        addUsageReport(usageReadings, provider, usageReport);
        if (waiting.some((ticket) => ticket.paced)) notifyWaiters();
      }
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
      const { usedTokens } = event.payload.usage;
      contextTokens = { first: contextTokens?.first ?? usedTokens, last: usedTokens };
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
        toolCallsInContext += 1;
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
    const messageId = assistantMessageId(event);
    if (messageId !== undefined && !openMessages.has(messageId)) {
      openMessages.set(messageId, { order: ++order, at: Date.parse(event.createdAt) });
    }
    const messageBegan = messageId === undefined ? undefined : openMessages.get(messageId);
    for (const received of reader.read(event, messageBegan)) {
      let frame = received;
      const { began } = received;
      const threadId = frame.chatId;
      const turnId = pending.get(threadId);
      if (!turnId || frame.requestId !== turnId) continue;
      const frameNowMs = yield* Clock.currentTimeMillis;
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
      if (info && frame.type === "final" && frame.text) {
        const { followedUp } = info;
        const missedFollowUp =
          began !== undefined &&
          followedUp !== undefined &&
          (began.order < followedUp.order || began.at < followedUp.at);
        const record = contextState.getActiveRecord(threadId, turnId);
        const claimed =
          record && !missedFollowUp && !info.claimChecked
            ? unrecordedSubmission(record, frame.text)
            : undefined;
        if (claimed) {
          info.claimChecked = true;
          askToCheckClaim(threadId, turnId, claimed, frameNowMs);
        }
        // Shown, but the request stays open until a reply that settles it.
        if (missedFollowUp || claimed) {
          frame = { ...frame, type: "update", text: stripAgentStopToken(frame.text).trim() };
        }
      }
      if (info && frame.type === "working") {
        info.resumed = true;
        info.toolContinuations = 0;
      }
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
    if (messageId !== undefined && event.type === "item.completed") openMessages.delete(messageId);
    if (event.type !== "turn.completed" && event.type !== "turn.aborted") return;
    openMessages.clear();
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
    if (completed) providerAnswered();
    else if (!held) {
      yield* failRefused(refusal, "The shared provider turn ended before this request finished.");
    }
    // Replace a full conversation while nobody is using it. Chats then start over with their
    // history, which a message already on its way could no longer pick up.
    if (host && !usageHold && !pending.size && !waiting.length && shouldRotateWhenIdle(0)) {
      yield* retire();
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

  const accountNow = options?.accountSnapshot ?? Effect.succeed(undefined);
  /**
   * Says once per usage window, in the chat itself, why its work is paused. Kept by chat, so
   * a message that is stopped and sent again doesn't repeat it.
   */
  const announcePacing = Effect.fnUntraced(function* (ticket: WaitingTicket, nowMs: number) {
    const { pacing, threadId } = ticket;
    if (!pacing || usageHold) return;
    const told = toldPacing.get(threadId);
    if (told?.window === pacing.window.key && told.until > nowMs) return;
    for (const [chatId, { until }] of toldPacing) if (until <= nowMs) toldPacing.delete(chatId);
    toldPacing.set(threadId, {
      window: pacing.window.key,
      until: pacing.resumeAt ?? nowMs + PACING_NOTICE_REPEAT_MS,
    });
    yield* emit({
      ...threadBase(threadId, yield* now),
      type: "runtime.warning",
      payload: { message: usagePacingNotice(pacing, nowMs) },
    });
  });

  /** What a queued chat is told. Background work waits for its own place, not for any free one. */
  const waitStatus = (ticket: WaitingTicket): ProviderCapacityWaitStatus => {
    const background = activeBackgroundCount();
    const behindBackground = givesWay(ticket) && background >= limits.background;
    return {
      limit: behindBackground ? limits.background : activeLimit,
      queuePosition: queueInOrder().indexOf(ticket) + 1,
      queueTotal: waiting.length,
      activeCount: behindBackground ? background : activeSlotCount(),
      providerInstanceId: instanceId,
      ...(ticket.paced ? { savingUsage: true } : {}),
    };
  };

  // Keep a list of small wake handles. `sharedAdmission.ts` decides which one may enter.
  // Steering must bypass the line, otherwise a correction could wait on its own
  // final. Position updates publish live whenever waiters join, leave, park, or
  // are promoted to the front.
  const withTurnAdmission: NonNullable<Adapter["withTurnAdmission"]> = (input, send, wait) =>
    Effect.suspend(() => {
      const { threadId } = input;
      const session = sessions.get(threadId);
      if (!session || (canSteer() && (input.liveSteerTarget || pending.has(threadId)))) return send;
      const ticket: WaitingTicket = {
        key: Symbol(),
        threadId,
        nextBytes: Buffer.byteLength(input.input ?? ""),
        ready: Deferred.makeUnsafe<void>(),
        background: isBackgroundTurn(input),
        urgent: false,
        pacing: null,
        takesAnySize: false,
        get paced() {
          return this.pacing !== null;
        },
      };
      let announced = false;
      const release = Effect.sync(() => {
        const index = waiting.indexOf(ticket);
        if (index !== -1) waiting.splice(index, 1);
        if (entering === ticket) entering = undefined;
        notifyWaiters();
      });
      return Effect.gen(function* () {
        if (!pending.size) forgetUsageHoldForOtherModel(input.modelSelection);
        waiting.push(ticket);
        yield* announceUsageHold(threadId);
        const enqueueNowMs = yield* Clock.currentTimeMillis;
        tryParkLongWaitingRequests(enqueueNowMs, false);
        notifyWaiters();
        while (sessions.get(threadId) === session && waiting.includes(ticket)) {
          const account = givesWay(ticket) ? yield* accountNow : undefined;
          const nowMs = yield* Clock.currentTimeMillis;
          // Nothing else runs between here and `entering`, so two tickets can't both be next.
          const wasPaced = ticket.paced;
          ticket.pacing = givesWay(ticket)
            ? paceBackgroundWork({
                driver: provider,
                account,
                readings: usageReadings,
                model: input.modelSelection?.model ?? host?.selection?.model,
                nowMs,
              })
            : null;
          // The others chose before this was known, and may have stepped back for this ticket.
          if (ticket.paced !== wasPaced) notifyWaiters();
          // Starts over when another job takes the background place, which may end this wait.
          const heldBySize =
            !ticket.paced &&
            activeBackgroundCount() < limits.background &&
            waitsForNewConversation(ticket);
          ticket.heldBySizeSince = heldBySize ? (ticket.heldBySizeSince ?? nowMs) : undefined;
          const sizeWaitMs =
            ticket.heldBySizeSince === undefined
              ? Infinity
              : ticket.heldBySizeSince + MAX_WAIT_FOR_NEW_CONVERSATION_MS - nowMs;
          ticket.takesAnySize = sizeWaitMs <= 0;
          if (isNext(ticket)) {
            entering = ticket;
            break;
          }
          const ready = Deferred.makeUnsafe<void>();
          ticket.ready = ready;
          yield* announcePacing(ticket, nowMs);
          const status = waitStatus(ticket);
          const last = ticket.lastReported;
          const changed =
            !last ||
            last.queuePosition !== status.queuePosition ||
            last.queueTotal !== status.queueTotal ||
            last.activeCount !== status.activeCount ||
            last.limit !== status.limit ||
            last.savingUsage !== status.savingUsage;
          if (changed && status.queuePosition > 0) {
            announced = true;
            ticket.lastReported = status;
            yield* wait?.(status) ?? Effect.void;
          }
          // The stored usage changes without an event, so a paced ticket looks again by itself.
          const lookAgainMs = ticket.pacing
            ? Math.min((ticket.pacing.resumeAt ?? Infinity) - nowMs, SHARED_USAGE_HOLD_CHECK_MS)
            : sizeWaitMs > 0
              ? sizeWaitMs
              : Infinity;
          yield* Number.isFinite(lookAgainMs)
            ? Deferred.await(ready).pipe(Effect.timeoutOption(`${Math.max(1, lookAgainMs)} millis`))
            : Deferred.await(ready);
        }
        if (announced) {
          yield* wait?.(null) ?? Effect.void;
          announced = false;
        }
        if (ticket.refusal) return yield* failure(ticket.refusal);
        if (!waiting.includes(ticket) || sessions.get(threadId) !== session)
          return yield* new ProviderAdapterSessionClosedError({ provider, threadId });
        peopleInARow = countPeopleInARow(
          peopleInARow,
          ticket,
          waiting.filter((other) => other !== ticket),
        );
        // A job the person started early still takes the background place.
        if (ticket.background) backgroundChats.add(threadId);
        else backgroundChats.delete(threadId);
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
      const ticket = waiting.find((waiter) => waiter.threadId === threadId);
      if (!ticket) {
        return { promoted: false, reason: "not-waiting" };
      }
      // A paced turn at the front is still held, so asking for it changes something.
      const alreadyFront = queueInOrder()[0] === ticket && !ticket.paced;
      ticket.urgent = true;
      ticket.pacing = null;
      waiting.splice(waiting.indexOf(ticket), 1);
      waiting.unshift(ticket);
      if (usageHold) {
        // The person asked, so this try does not count towards giving up.
        usageHoldAttempts = 0;
        changeUsageHold({ ...usageHold, resumeAt: 0 });
      }
      notifyWaiters();
      return {
        promoted: !alreadyFront,
        ...(alreadyFront ? { reason: "already-front" as const } : {}),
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
          contextState.forgetChat(threadId);
          withoutHistory.delete(threadId);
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
    sendTurn: (received, opts) =>
      Effect.suspend(() => {
        const { threadId } = received;
        const notFound = () => new ProviderAdapterSessionNotFoundError({ provider, threadId });
        if (!sessions.has(threadId)) {
          return withoutHistory.has(threadId)
            ? Effect.fail(notFound())
            : native.sendTurn(received, opts);
        }
        return lock.withPermits(1)(
          Effect.gen(function* () {
            // Every idle chat comes back after a replaced conversation. Whole histories would
            // fill the new one at once, so finished work brings only its newest messages.
            const input =
              received.input !== undefined &&
              withoutHistory.has(threadId) &&
              contextState.priorWork(threadId)?.ending === "finished"
                ? { ...received, input: shortenProviderHandoffTurn(received.input) }
                : received;
            const session = sessions.get(threadId);
            const previous = pending.get(threadId);
            // Let go with the old conversation while this message waited for the lock.
            if (!session && !input.liveSteerTarget && withoutHistory.has(threadId))
              return yield* notFound();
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
                (rotateAfterTokens === null
                  ? exhausted(Buffer.byteLength(input.input ?? ""))
                  : shouldRotateWhenIdle(Buffer.byteLength(input.input ?? "")))) &&
              !pending.size &&
              !nativeTurn
            ) {
              yield* retire(threadId);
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
                const file = resolveAttachmentPath({
                  attachmentsDir: storage.attachmentsDir,
                  attachment,
                });
                const saved = file ? yield* readSavedImage(file) : undefined;
                if (saved?.size !== BigInt(attachment.sizeBytes)) return yield* missing();
                return { ...attachment, path: saved.path };
              }),
            );
            const nowMs = yield* Clock.currentTimeMillis;
            const cwd = session.cwd ?? root;
            if (input.compactBeforeSend) {
              contextState.invalidateProtocol("compaction");
            }
            // A chat this adapter let go brings its history back to a host that has the rules.
            if (!withoutHistory.has(threadId) && isProviderHandoffTurnInput(input.input)) {
              contextState.invalidateProtocol("provider_or_model_switch");
            }
            const prior = previous ? undefined : contextState.priorWork(threadId);
            const priorUnfinished = prior?.ending === "unfinished";
            const carriedImages = yield* Effect.filter(prior?.record.images ?? [], (image) =>
              readSavedImage(image.path).pipe(Effect.map((saved) => saved !== undefined)),
            );
            const liveTrackedCommandAtReconnect =
              priorUnfinished && checkpointStore
                ? yield* checkpointStore
                    .hasLiveTrackedCommand(threadId)
                    .pipe(Effect.orElseSucceed(() => false))
                : false;
            const chatTools = readMcpProviderSession(threadId);
            const activeBefore = contextState.getActiveRecord(threadId);
            const { own } = splitStandingText(
              input.input ?? "",
              chatTools?.shellBridgeInstructions,
            );
            const written = readSharedMessage({ ...input, input: own });
            const record = contextState.upsertRequest({
              chatId: threadId,
              requestId: turnId,
              workingDirectory: cwd,
              mode: input.interactionMode ?? "default",
              message: written.text,
              role: written.role,
              followUp: !!previous,
              carriedImages,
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
                priorUnfinished ||
                // The host still has the rest of this chat, unless it was compacted or stopped.
                (record.continues !== undefined &&
                  (contextState.owesRecord(threadId) || prior?.ending === "stopped")) ||
                (decision.installBase &&
                  decision.reason !== "fresh_session" &&
                  decision.reason !== null));
            // The message itself carries what it just added to the work it belongs to.
            const before = previous ? activeBefore : record.continues ? prior?.record : undefined;
            const activeRecord = includeActiveContext
              ? contextState.buildRecoveryEntries(new Map([[threadId, turnId]]), before)[0]
              : undefined;
            const shortened = options?.legacyFullProtocol
              ? { message: input.input, carries: [] }
              : contextState.repeatedText.shorten(input.input ?? "", chatTools);
            const maxSubagents = currentMaxSubagents();
            const stopped = stopsToRepeat(record.continues);
            const missingHistory =
              !previous &&
              withoutHistory.has(threadId) &&
              providerHandoffTurnRequest(input.input) === undefined;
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
                    stopped,
                    missingHistory,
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
                    } else {
                      contextState.dropRefusedRequest(threadId, turnId, prior);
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
              contextState.markRecordsSent([threadId]);
              missedStops.clear();
            }
            if (result) reachedHost([threadId]);
            if (!previous) admitted++;
            const requestBytes = Buffer.byteLength(request);
            contextBytes += requestBytes;
            if (result) nativeTurn = result.turnId;
            unanswered.set(threadId, [
              ...((previous && unanswered.get(threadId)) || []),
              {
                messageId: input.messageId,
                message: input.input ?? "",
                ...(missingHistory ? { historyNote: sharedHistoryNote } : {}),
              },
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
            const report = previous ? reports.get(threadId) : undefined;
            reports.set(threadId, {
              startedAt: report?.startedAt ?? startedAt,
              last: startedAt,
              hints: 0,
              ...(report?.workerActivityAt !== undefined
                ? { workerActivityAt: report.workerActivityAt }
                : {}),
              ...(previous ? { followedUp: { order: ++order, at: startedAt } } : {}),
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
