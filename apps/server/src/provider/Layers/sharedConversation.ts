import * as NodeCrypto from "node:crypto";
import {
  ApprovalRequestId,
  EventId,
  RuntimeItemId,
  ThreadId,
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
  subscribeSharedHostObservations,
  unregisterSharedHostChat,
  type SharedLocalObservation,
} from "../sharedConversationRegistry.ts";
import { SharedRequestMonitor, type SharedMonitorPolicy } from "../sharedRequestMonitor.ts";
import {
  completionHint,
  encodeSharedMessage,
  isSharedCursor,
  isSharedHost,
  requestMissingReplies,
  sharedCursor,
  sharedEventWake,
  sharedHostPrefix,
  sharedReplyReader,
  sharedRequest,
  sharedWaitMessage,
} from "./sharedConversationProtocol.ts";

export interface SharedConversationMonitorOptions {
  readonly policy?: Partial<SharedMonitorPolicy> | undefined;
  readonly wakeCoalesceMs?: number | undefined;
  /** Disables local event deferral for baseline before/after benchmark comparisons. */
  readonly legacyPollingOnly?: boolean | undefined;
}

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
  monitorOptions?: SharedConversationMonitorOptions,
) {
  const { provider } = native;
  const sessions = new Map<ThreadId, ProviderSession>();
  const pending = new Map<ThreadId, TurnId>();
  const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
  const monitor = new SharedRequestMonitor(monitorOptions?.policy);
  const wakeCoalesceMs = Math.max(0, monitorOptions?.wakeCoalesceMs ?? 200);
  const legacyPollingOnly = monitorOptions?.legacyPollingOnly === true;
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
  const lock = yield* Semaphore.make(1);
  const canSteer = () => native.capabilities.liveSteering !== "unsupported";
  let host: { id: ThreadId; selection: ModelSelection | undefined } | undefined;
  let nativeTurn: TurnId | undefined;
  let turnCompletedChat = false;
  let idle = Deferred.makeUnsafe<void>();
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
    reports.delete(threadId);
    monitor.unregisterRequest(threadId, turnId);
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
    reader.reset();
    Deferred.doneUnsafe(idle, Effect.void);
    idle = Deferred.makeUnsafe<void>();
  };
  const retire = Effect.fnUntraced(function* () {
    const previous = host;
    host = undefined;
    unsubscribeObservations?.();
    unsubscribeObservations = undefined;
    clearTurn();
    if (previous) {
      clearSharedHost(previous.id);
      yield* native.stopSession(previous.id).pipe(Effect.ignore);
    }
  });
  const open = Effect.fnUntraced(function* (input: ProviderSessionStartInput) {
    if (host && !Equal.equals(host.selection, input.modelSelection)) {
      // The settings listener moves chats independently. Keep the other
      // active IDs valid for its guarded handoffs, but never send their IDs
      // to the replacement conversation as missing replies.
      const changedAt = yield* Clock.currentTimeMillis;
      for (const id of pending.keys()) {
        reports.set(id, { last: changedAt, hints: 0 });
        monitor.unregisterRequest(id);
      }
      pending.clear();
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
    host = { id, selection: input.modelSelection };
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
      event.type === "session.exited" ||
      (event.type === "session.state.changed" && event.payload.state === "error")
    ) {
      yield* failOutstanding("Shared provider session closed. Send again to reconnect.");
      yield* retire();
      return;
    }
    if (!nativeTurn || (event.turnId && event.turnId !== nativeTurn)) return;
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
      // Repeated progress must not hide a missing final or keep extending the silence timer.
      // A follow-up replaces this report, and a final with the same text always gets through.
      const info = reports.get(threadId);
      if (info?.repair === "batch") info.repair = "answered";
      if (info && frame.type === "working") info.resumed = true;
      if (info && frame.type === "update" && frame.text) {
        if (info.lastUpdate === frame.text) continue;
        info.lastUpdate = frame.text;
        info.progressed = true;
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
      const recovery = yield* native
        .sendTurn({
          threadId: host.id,
          modelSelection: host.selection,
          input: requestMissingReplies(
            requested,
            localEventsByChat.size > 0 ? localEventsByChat : undefined,
          ),
        })
        .pipe(Effect.result);
      if (recovery._tag === "Success") {
        nativeTurn = recovery.success.turnId;
        return;
      }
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
      unsubscribeObservations?.();
      unsubscribeObservations = undefined;
      monitor.disposeAll();
    }).pipe(
      Effect.andThen(Queue.shutdown(localObservations)),
      Effect.andThen(Queue.shutdown(events)),
    ),
  );

  // A provider without live steering cannot receive a second prompt until
  // its native call finishes. Never report delivery before that happens.
  const admission = yield* Semaphore.make(1);
  const withTurnAdmission: NonNullable<Adapter["withTurnAdmission"]> = (input, send, wait) =>
    Effect.suspend(() => {
      if (canSteer() || !sessions.has(input.threadId)) return send;
      return admission.withPermits(1)(
        Effect.gen(function* () {
          const session = sessions.get(input.threadId);
          if (nativeTurn) {
            const done = idle;
            yield* (wait?.(1) ?? Effect.void).pipe(
              Effect.andThen(Deferred.await(done)),
              Effect.ensuring(wait?.(null) ?? Effect.void),
            );
          }
          if (!session || sessions.get(input.threadId) !== session)
            return yield* new ProviderAdapterSessionClosedError({
              provider,
              threadId: input.threadId,
            });
          return yield* send;
        }),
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
            if (!host)
              yield* open({
                threadId,
                modelSelection: input.modelSelection,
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
            const request = sharedRequest(input, turnId, session.cwd ?? root, !!previous, images);
            const result = yield* native.sendTurn(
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
                      liveSteerTarget: { providerInstanceId: instanceId, activeTurnId: nativeTurn },
                    }
                  : {}),
              },
              opts,
            );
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
        pending.clear();
        reports.clear();
        host = undefined;
        clearTurn();
        return native.stopAll();
      }),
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
