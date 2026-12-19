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
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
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
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import {
  clearSharedHost,
  registerSharedHostChat,
  registerSharedHostContext,
  subscribeSharedHostObservations,
  unregisterSharedHostChat,
  type SharedLocalObservation,
} from "../sharedConversationRegistry.ts";
import { SharedRequestMonitor, type SharedMonitorPolicy } from "../sharedRequestMonitor.ts";
import {
  SharedContextState,
  type SharedProtocolInvalidationReason,
} from "../sharedContextState.ts";
import {
  completionHint,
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
  sharedWaitMessage,
} from "./sharedConversationProtocol.ts";

const TOOL_LIFECYCLE_ITEM_TYPE_SET: ReadonlySet<string> = new Set(TOOL_LIFECYCLE_ITEM_TYPES);

export interface SharedConversationOptions {
  readonly policy?: Partial<SharedMonitorPolicy> | undefined;
  readonly wakeCoalesceMs?: number | undefined;
  /** Disables local event deferral for baseline before/after benchmark comparisons. */
  readonly legacyPollingOnly?: boolean | undefined;
  /** Maximum distinct unfinished requests in one native conversation. */
  readonly maxActiveRequests?: number;
  /** Rotate at the next safe boundary once either budget is spent. */
  readonly maxRequestsPerContext?: number;
  readonly maxContextBytes?: number;
  /** Optional policy/tool digest; changing it triggers safe rule reinstallation before work. */
  readonly policyDigest?: () => string;
  /** Baseline benchmark mode: always resend full protocol instructions and omit compact records. */
  readonly legacyFullProtocol?: boolean;
  /** Optional summarizer for compacting active-request intent/steering; failures fall back safely. */
  readonly summarizer?: (text: string) => string;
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
      last: number;
      hints: number;
      probeAt?: number;
      statusOnly?: boolean;
      lastUpdate?: string;
      continuations?: number;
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
  const contextState = new SharedContextState();
  const inFlightHostTools = new Set<string>();
  const lock = yield* Semaphore.make(1);
  const canSteer = () => native.capabilities.liveSteering !== "unsupported";
  let host: { id: ThreadId; selection: ModelSelection | undefined } | undefined;
  let hasOpenedHost = false;
  let nativeTurn: TurnId | undefined;
  let turnCompletedChat = false;
  // Admission happens before native prompt assembly. The durable work obligation
  // stays queued, so it needs neither a host transcript entry nor a status probe.
  const requestedLimit =
    options?.maxActiveRequests ?? Number(process.env["SOLLA_SHARED_MAX_ACTIVE"] ?? 3);
  const activeLimit = canSteer()
    ? Number.isSafeInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(16, requestedLimit)
      : 3
    : 1;
  const contextLimit = options?.maxRequestsPerContext ?? 12;
  const byteLimit = options?.maxContextBytes ?? 128 * 1024;
  let admitted = 0;
  let contextBytes = 0;
  const exhausted = (nextBytes: number) =>
    admitted > 0 && (admitted >= contextLimit || contextBytes + nextBytes >= byteLimit);
  const waiting = new Map<symbol, { threadId: ThreadId; ready: Deferred.Deferred<void> }>();
  const notifyNext = () => {
    const first = waiting.values().next().value;
    if (first) Deferred.doneUnsafe(first.ready, Effect.void);
  };
  const invalidateWaiters = (threadId?: ThreadId) => {
    for (const [key, ticket] of waiting) {
      if (threadId !== undefined && ticket.threadId !== threadId) continue;
      waiting.delete(key);
      Deferred.doneUnsafe(ticket.ready, Effect.void);
    }
    notifyNext();
  };
  const currentPolicyVersion = () => sharedProtocolPolicyVersion(options?.policyDigest?.() ?? "");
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
  const base = (threadId: ThreadId, turnId: TurnId, createdAt: string) => ({
    threadId,
    turnId,
    provider,
    providerInstanceId: instanceId,
    createdAt,
    eventId: EventId.make(NodeCrypto.randomUUID()),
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
    notifyNext();
    reports.delete(threadId);
    monitor.unregisterRequest(threadId, turnId);
    contextState.recordCompletedRequest(threadId, turnId);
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
    reader.reset();
    notifyNext();
  };
  const retire = Effect.fnUntraced(function* () {
    const previous = host;
    host = undefined;
    unsubscribeObservations?.();
    unsubscribeObservations = undefined;
    contextState.invalidateProtocol("restart");
    clearTurn();
    if (previous) {
      clearSharedHost(previous.id);
      yield* native.stopSession(previous.id).pipe(Effect.ignore);
    }
  });
  const open = Effect.fnUntraced(function* (input: ProviderSessionStartInput) {
    let sessionReason: SharedProtocolInvalidationReason = hasOpenedHost
      ? "restart"
      : "fresh_session";
    if (host && !Equal.equals(host.selection, input.modelSelection)) {
      // The settings listener moves chats independently. Keep the other
      // active IDs valid for its guarded handoffs, but never send their IDs
      // to the replacement conversation as missing replies.
      const changedAt = yield* Clock.currentTimeMillis;
      for (const id of pending.keys()) {
        reports.set(id, { last: changedAt, hints: 0 });
        monitor.unregisterRequest(id);
      }
      invalidateWaiters();
      pending.clear();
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
      autoCompactionThresholdPercentage: input.autoCompactionThresholdPercentage,
      tokenOptimizerEnabled: input.tokenOptimizerEnabled,
    });
    admitted = 0;
    contextBytes = 0;
    host = { id, selection: input.modelSelection };
    hasOpenedHost = true;
    contextState.beginHostSession(id, sessionReason);
    registerSharedHostContext(id, contextState);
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
      yield* native
        .sendTurn({
          threadId: host.id,
          modelSelection: host.selection,
          input: encodeSharedMessage({
            type: "cancel",
            chatId: threadId,
            requestId,
            message: "Stop only this request. Continue all others.",
          }),
          liveSteerTarget: { providerInstanceId: instanceId, activeTurnId: nativeTurn },
        })
        .pipe(Effect.ignore);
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
    substantive = false,
  ) {
    const previous = reports.get(threadId);
    if (!previous) return;
    const answeredProbe = state !== "checking" && previous.probeAt !== undefined;
    if (state !== "checking") {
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

  const flushCoalescedWakeups = Effect.gen(function* () {
    if (!host || !nativeTurn || !canSteer()) return;
    const rawEntries = monitor.drainCoalescedWakeups();
    const entries = rawEntries.filter((entry) => pending.get(entry.chatId) === entry.requestId);
    if (entries.length === 0) return;

    const allPureStallProbes = entries.every((entry) =>
      entry.events.every((event) => event.kind === "stall_probe"),
    );
    const inputPayload = allPureStallProbes
      ? encodeSharedMessage({
          type: "statusCheck",
          pending: entries.map(({ chatId, requestId }) => ({ chatId, requestId })),
          message:
            "Report working or waiting for unfinished requests using their JSON IDs. " +
            completionHint,
        })
      : sharedEventWake(entries);

    const time = yield* Clock.currentTimeMillis;
    const accepted = yield* native
      .sendTurn({
        threadId: host.id,
        modelSelection: host.selection,
        liveSteerTarget: { providerInstanceId: instanceId, activeTurnId: nativeTurn },
        input: inputPayload,
      })
      .pipe(Effect.isSuccess);
    if (accepted) {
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
          const outcome = monitor.observe(chatId, observation, time);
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
            scheduleWakeFlush();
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
    if (!host || !nativeTurn) return;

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
    if (canSteer() && (evaluation.wakeQueued || monitor.hasPendingWakeups())) {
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

  const onHostEvent = Effect.fnUntraced(function* (event: ProviderRuntimeEvent) {
    if (!host || event.threadId !== host.id) return;
    if (
      (event.type === "thread.state.changed" && event.payload.state === "compacted") ||
      ((event.type === "item.started" || event.type === "item.completed") &&
        event.payload.itemType === "context_compaction")
    ) {
      contextState.invalidateProtocol("compaction");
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
      yield* failOutstanding("Shared provider session closed. Send again to reconnect.");
      yield* retire();
      return;
    }
    if (!nativeTurn || (event.turnId && event.turnId !== nativeTurn)) return;
    if (
      event.type === "item.started" &&
      event.itemId &&
      TOOL_LIFECYCLE_ITEM_TYPE_SET.has(event.payload.itemType)
    ) {
      inFlightHostTools.add(event.itemId);
    } else if (event.type === "item.completed" && event.itemId) {
      inFlightHostTools.delete(event.itemId);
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
      (event.type === "task.started" && event.payload.taskType === "local_agent") ||
      (event.type === "item.started" && event.payload.itemType === "collab_agent_tool_call")
    ) {
      yield* failOutstanding("Shared mode stopped a provider request to create a subagent.");
      yield* retire();
      return;
    }
    for (const frame of reader.read(event)) {
      const threadId = frame.chatId;
      const turnId = pending.get(threadId);
      if (!turnId || frame.requestId !== turnId) continue;
      if (frame.text) contextBytes += Buffer.byteLength(frame.text);
      contextState.confirmHostSessionReply(host.id);
      // Repeated progress must not hide a missing final or keep extending the silence timer.
      // A follow-up replaces this report, and a final with the same text always gets through.
      const info = reports.get(threadId);
      if (info?.repair === "batch") info.repair = "answered";
      if (info && frame.type === "working") info.resumed = true;
      if (info && frame.type === "update" && frame.text) {
        if (info.lastUpdate === frame.text) continue;
        info.lastUpdate = frame.text;
        info.progressed = true;
        contextState.applyCompactUpdate({
          chatId: threadId,
          requestId: turnId,
          pendingWork: frame.text,
          timestamp: yield* Clock.currentTimeMillis,
        });
      }
      if (frame.type !== "final")
        yield* report(
          threadId,
          turnId,
          frame.type === "waiting" ? "waiting" : "working",
          frame.type === "update" && !!frame.text,
        );
      if (!frame.text) continue;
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
    const hadSiblingFinal = turnCompletedChat;
    turnCompletedChat = false;
    const completed = event.type === "turn.completed" && event.payload.state === "completed";
    const interruptedTools = inFlightHostTools.size > 0;
    inFlightHostTools.clear();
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
      // An empty reply to a batch says nothing about which request the provider
      // worked on. Give each omitted request one turn of its own before failing
      // it. A focused turn spends only that request's budget, even if it closes
      // or is cancelled before the native turn ends.
      let first: [ThreadId, TurnId] | undefined;
      const stalledIds = new Set<ThreadId>();
      for (const [id, turnId] of pending) {
        const info = reports.get(id);
        if (!info) {
          yield* finish(id, "failed", missingSharedReply);
          continue;
        }
        const count = info.continuations ?? 0;
        if (info.repair === "queued") {
          first ??= [id, turnId];
          continue;
        }
        if (info.repair === "deferred") continue;
        const resumedAtBoundary =
          count === 1 &&
          info.resumed &&
          (info.state === "waiting" || (info.state === "working" && info.lastUpdate !== undefined));
        const stalled = count > 0 && !info.progressed && !resumedAtBoundary && !info.answeredCheck;
        if (count >= 4 || (stalled && info.repair !== "batch")) {
          yield* finish(id, "failed", missingSharedReply);
          continue;
        }
        if (stalled) {
          stalledIds.add(id);
          first ??= [id, turnId];
        }
        info.repair = stalled ? "queued" : "deferred";
      }
      const requested = first ? new Map([first]) : pending;
      for (const id of requested.keys()) {
        const info = reports.get(id)!;
        info.repair = requested.size > 1 ? "batch" : "focused";
        if (!hadSiblingFinal || stalledIds.has(id)) {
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
      const drainedWakeups = monitor.drainCoalescedWakeups();
      const localEventsByChat = new Map(
        drainedWakeups
          .filter((entry) => requested.get(entry.chatId) === entry.requestId)
          .map((entry) => [entry.chatId, entry.events] as const),
      );
      const hasReviewInRecovery = Array.from(requested.keys()).some((id) =>
        isVibeReviewThreadId(id),
      );
      const recoveryProtocol = resolveProtocolInstall(hasReviewInRecovery);
      const candidateRecords = options?.legacyFullProtocol
        ? undefined
        : contextState.buildRecoveryEntries(requested);
      const needsCompactRecords =
        !options?.legacyFullProtocol &&
        (interruptedTools ||
          recoveryProtocol.reason === "compaction" ||
          recoveryProtocol.reason === "restart" ||
          recoveryProtocol.reason === "provider_or_model_switch" ||
          (candidateRecords?.some(
            (entry) =>
              (entry.latestSteering?.length ?? 0) > 0 ||
              (entry.decisions?.length ?? 0) > 0 ||
              (entry.receipts?.length ?? 0) > 0 ||
              (entry.images?.length ?? 0) > 0 ||
              entry.reconcileBeforeRetry !== undefined,
          ) ??
            false));
      const activeRecords = needsCompactRecords ? candidateRecords : undefined;
      const recovery = yield* native
        .sendTurn({
          threadId: host.id,
          modelSelection: host.selection,
          input: requestMissingReplies(
            requested,
            options?.legacyFullProtocol
              ? localEventsByChat.size > 0
                ? { localEventsByChat }
                : undefined
              : {
                  policyVersion: recoveryProtocol.policyVersion,
                  installBase: recoveryProtocol.installBase,
                  installReview: recoveryProtocol.installReview,
                  installReason: recoveryProtocol.reason,
                  activeRecords,
                  ...(localEventsByChat.size > 0 ? { localEventsByChat } : {}),
                },
          ),
        })
        .pipe(Effect.result);
      if (recovery._tag === "Success") {
        if (!options?.legacyFullProtocol) {
          contextState.markProtocolSent({
            policyVersion: recoveryProtocol.policyVersion,
            includedBase: recoveryProtocol.installBase,
            includedReview: recoveryProtocol.installReview,
          });
        }
        nativeTurn = recovery.success.turnId;
        return;
      }
      contextState.invalidateProtocol("unconfirmed_delivery");
    }
    clearTurn();
    if (pending.size)
      yield* failOutstanding(
        completed
          ? missingSharedReply
          : "The shared provider turn ended before this request finished.",
      );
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
    Effect.sync(() => {
      if (host) clearSharedHost(host.id);
      unsubscribeObservations?.();
      unsubscribeObservations = undefined;
      monitor.disposeAll();
    }).pipe(
      Effect.andThen(Queue.shutdown(localObservations)),
      Effect.andThen(Queue.shutdown(events)),
    ),
  );

  // Keep a FIFO of small wake handles. Only its head can enter send. Steering
  // must bypass the line, otherwise a correction could wait on its own final.
  const withTurnAdmission: NonNullable<Adapter["withTurnAdmission"]> = (input, send, wait) =>
    Effect.suspend(() => {
      const { threadId } = input;
      const session = sessions.get(threadId);
      if (!session || (canSteer() && (input.liveSteerTarget || pending.has(threadId)))) return send;
      const key = Symbol();
      const ticket = { threadId, ready: Deferred.makeUnsafe<void>() };
      const nextBytes = Buffer.byteLength(input.input ?? "");
      const fits = () =>
        pending.size < activeLimit &&
        (canSteer() || !nativeTurn) &&
        (!exhausted(nextBytes) || (!nativeTurn && !pending.size));
      let announced = false;
      const release = Effect.sync(() => {
        const first = waiting.keys().next().value === key;
        waiting.delete(key);
        if (first) notifyNext();
      });
      return Effect.gen(function* () {
        waiting.set(key, ticket);
        while (
          waiting.has(key) &&
          sessions.get(threadId) === session &&
          (waiting.keys().next().value !== key || !fits())
        ) {
          const ready = ticket.ready;
          if (!announced) {
            announced = true;
            yield* wait?.(activeLimit) ?? Effect.void;
          }
          yield* Deferred.await(ready);
          ticket.ready = Deferred.makeUnsafe<void>();
        }
        if (announced) {
          yield* wait?.(null) ?? Effect.void;
          announced = false;
        }
        if (!waiting.has(key) || sessions.get(threadId) !== session)
          return yield* new ProviderAdapterSessionClosedError({ provider, threadId });
        return yield* send;
      }).pipe(
        Effect.ensuring(release),
        Effect.ensuring(
          Effect.suspend(() => (announced ? (wait?.(null) ?? Effect.void) : Effect.void)),
        ),
      );
    });

  const adapter: Adapter = {
    ...native,
    withTurnAdmission,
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
            // Never retire a busy host, including after a sibling final while
            // its native turn is still delivering tool receipts.
            const selection = input.modelSelection ?? host?.selection;
            if (
              !previous &&
              host &&
              exhausted(Buffer.byteLength(input.input ?? "")) &&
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
              });
            if (!host) return yield* failure("Shared provider unavailable.");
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
            contextState.upsertRequest({
              chatId: threadId,
              requestId: turnId,
              workingDirectory: cwd,
              mode: input.interactionMode ?? "default",
              message: input.input ?? "",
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
            const requiresReviewRules = isVibeReviewThreadId(threadId);
            const decision = resolveProtocolInstall(requiresReviewRules);
            const includeActiveContext =
              !options?.legacyFullProtocol &&
              (!!previous ||
                (decision.installBase &&
                  decision.reason !== "fresh_session" &&
                  decision.reason !== null));
            const activeRecord = includeActiveContext
              ? contextState.buildRecoveryEntries(new Map([[threadId, turnId]]))[0]
              : undefined;
            const request = sharedRequest(
              input,
              turnId,
              cwd,
              !!previous,
              images,
              options?.legacyFullProtocol
                ? undefined
                : {
                    policyVersion: decision.policyVersion,
                    installBase: decision.installBase,
                    installReview: decision.installReview,
                    installReason: decision.reason,
                    activeRecord,
                  },
            );
            const result = yield* native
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
                  modelSelection: host.selection,
                  ...(nativeTurn && canSteer()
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
                      contextState.recordCompletedRequest(threadId, turnId);
                    }
                  }),
                ),
              );
            if (!options?.legacyFullProtocol) {
              contextState.markProtocolSent({
                policyVersion: decision.policyVersion,
                includedBase: decision.installBase,
                includedReview: decision.installReview,
              });
            }
            if (!previous) admitted++;
            contextBytes += Buffer.byteLength(request);
            nativeTurn = result.turnId;
            const ts = yield* now;
            const startedAt = yield* Clock.currentTimeMillis;
            pending.set(threadId, turnId);
            reports.set(threadId, { last: startedAt, hints: 0 });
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
      Effect.suspend(() => {
        unsubscribeObservations?.();
        unsubscribeObservations = undefined;
        monitor.disposeAll();
        if (host) clearSharedHost(host.id);
        sessions.clear();
        invalidateWaiters();
        pending.clear();
        reports.clear();
        contextState.clearAllActive();
        contextState.invalidateProtocol("restart");
        host = undefined;
        clearTurn();
        return native.stopAll();
      }),
    ...(native.compactSessionHistory
      ? {
          compactSessionHistory: (id: ThreadId) =>
            Effect.suspend(() => {
              if (!sessions.has(id)) return native.compactSessionHistory!(id);
              return lock.withPermits(1)(
                Effect.gen(function* () {
                  if (!host) return false;
                  const compacted = yield* native.compactSessionHistory!(host.id);
                  if (compacted) {
                    contextState.invalidateProtocol("compaction");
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
                  if (!host) return false;
                  const compacted = yield* native.compactIdleSession!(host.id);
                  if (compacted) {
                    contextState.invalidateProtocol("compaction");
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
