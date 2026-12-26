import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import { MUSE_TOOL_CALL_LIMIT_MS, toolCallLimitHeaders } from "../../mcp/toolWaits.ts";
import {
  EventId,
  type ApprovalRequestId,
  type ChatAttachment,
  type ProviderApprovalDecision,
  type ProviderInteractionMode,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderUserInputAnswers,
  RuntimeItemId,
  type ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { automaticAnswerText } from "@t3tools/shared/agentModeAnswer";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { collaborationModePrompt } from "../collaborationMode.ts";
import { ProviderAdapterRequestError } from "../Errors.ts";
import { museReasoningEffort, MUSE_DRIVER_KIND } from "../museProtocol.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { makeMuseHostConnection } from "./museAdapter/hostConnection.ts";
import {
  answerValues,
  asRecord,
  DELIVERY_CURSOR_VERSION,
  GAP_FILL_PAGE_LIMIT,
  isIncompleteViewTail,
  makeMuseHostRuntime,
  MAX_GAP_FILL_PAGES,
  museApprovalChoice,
  STEER_ABSORPTION_TIMEOUT,
  stringField,
  type MuseAdapterShape,
  type MuseHostAdapterConfig,
} from "./museAdapter/hostRuntime.ts";
import { makeMuseNotifications } from "./museAdapter/notifications.ts";
import { makeMuseViewSync } from "./museAdapter/viewSync.ts";

export type { MuseAdapterShape } from "./museAdapter/hostRuntime.ts";

/**
 * Adapter for Meta Muse Code over MSP.
 *
 * One `muse serve` host backs one thread: its sandbox posture is immutable.
 * MSP is a session protocol, so a session outlives its turns and a mid-turn message
 * joins the running turn natively rather than waiting for the process to exit.
 * That is the whole reason this is a persistent connection instead of a
 * per-turn spawn.
 */
const makeMuseHostAdapter = Effect.fn("makeMuseHostAdapter")(function* (
  config: MuseHostAdapterConfig,
) {
  const runtime = yield* makeMuseHostRuntime(config);
  const {
    clock,
    fs,
    scope,
    events,
    sessions,
    threadsBySessionId,
    getConnection,
    isSessionMcpAvailable,
    now,
    commandId,
    base,
    emit,
    error,
    unsupported,
    request,
    failAllPendingSteers,
    seedUsageFromSnapshot,
  } = runtime;

  const notifications = makeMuseNotifications(runtime);
  const viewSync = makeMuseViewSync(runtime, notifications);
  const hostConnection = makeMuseHostConnection(runtime, viewSync);

  const { subscribeView, reconcileView, settleLostTerminal, monitorTurn } = viewSync;
  const { connect, disconnect, listModels, ensureCatalog, backfillSpend, readStoredPage } =
    hostConnection;

  // ── Adapter surface ─────────────────────────────────────────────────────

  const startSession: ProviderAdapterShape<ProviderAdapterRequestError>["startSession"] = Effect.fn(
    "MuseAdapter.startSession",
  )(function* (input) {
    const existing = sessions.get(input.threadId);
    if (existing) {
      if (input.cwd && input.cwd !== existing.session.cwd) {
        existing.session = { ...existing.session, cwd: input.cwd, updatedAt: now() };
      }
      return existing.session;
    }
    yield* connect();
    const cwd = input.cwd ?? config.cwd;
    const savedCursor = asRecord(input.resumeCursor);
    const resumeSessionId =
      typeof input.resumeCursor === "string"
        ? input.resumeCursor
        : (stringField(savedCursor["sessionId"]) ?? null);
    // Older anchors may point past a provisional tail that later became a
    // real final reply. Rebuild delivery once without replacing the session.
    const hasSavedViewCursor = resumeSessionId !== null;
    const savedViewCursor =
      savedCursor["deliveryCursorVersion"] === DELIVERY_CURSOR_VERSION
        ? stringField(savedCursor["viewCursor"])
        : undefined;
    const providerId = config.providerId;
    const model = input.modelSelection?.model;
    const mcpSession = McpProviderSession.readMcpProviderSession(input.threadId);
    if (mcpSession && !isSessionMcpAvailable() && !mcpSession.shellBridgeInstructions)
      return yield* error(
        "startSession",
        "Muse does not support native session MCP and no host-tool bridge was prepared.",
      );
    const sessionConfig =
      mcpSession && isSessionMcpAvailable()
        ? {
            config: {
              mcpServers: {
                "t3-code": {
                  transport: "streamableHttp",
                  url: mcpSession.endpoint,
                  headers: {
                    Authorization: mcpSession.authorizationHeader,
                    ...toolCallLimitHeaders({ limitMs: MUSE_TOOL_CALL_LIMIT_MS }),
                  },
                  mode: "required",
                },
              },
            },
          }
        : {};
    const result = resumeSessionId
      ? yield* request("session/resume", {
          commandId: commandId(),
          sessionId: resumeSessionId,
          // A snapshot, not the item log: the fold's `tokenUsage` and
          // `contextUsage` are what let a reopened thread show its numbers
          // before any new turn runs. A preference the host may downgrade,
          // which is fine -- the seed below simply finds nothing.
          history: "snapshot",
          ...sessionConfig,
        }).pipe(
          // A cursor can outlive the session it names; starting fresh is
          // better than refusing to open the thread at all. It has to start
          // the SAME session the non-resume path would, though: this dropped
          // `providerId`, so a thread continuing from a cursor the host had
          // already discarded silently came back on a different startup
          // provider than the one configured -- `echo` fell back to a real
          // `meta` session, which is the one substitution that costs money.
          Effect.catch(() =>
            request("session/start", {
              commandId: commandId(),
              workspaceRoot: cwd,
              ...sessionConfig,
              ...(model ? { modelId: model } : {}),
              ...(providerId ? { providerId } : {}),
            }),
          ),
        )
      : yield* request("session/start", {
          commandId: commandId(),
          workspaceRoot: cwd,
          ...sessionConfig,
          ...(model ? { modelId: model } : {}),
          ...(providerId ? { providerId } : {}),
        });
    const sessionId = stringField(asRecord(asRecord(result)["session"])["sessionId"]);
    if (!sessionId) {
      return yield* error("startSession", "Muse did not return a session id.");
    }
    // A resumed session stays in the folder it last ran in; `session/resume`
    // has no way to name another one.
    const workspaceRoot =
      sessionId === resumeSessionId ? (stringField(savedCursor["workspaceRoot"]) ?? cwd) : cwd;
    // Approval and sandbox posture are independent. Always set the approval
    // mode, including on resume, so a prior allowAll grant cannot survive a downgrade.
    const approvalMode =
      input.runtimeMode === "full-access" || input.runtimeMode === "auto"
        ? "allowAll"
        : "promptUnmatched";
    const approvalResult = yield* request("session/setApprovalMode", {
      commandId: commandId(),
      sessionId,
      mode: approvalMode,
    });
    const effectiveMode = stringField(asRecord(asRecord(approvalResult)["effectiveMode"])["mode"]);
    if (effectiveMode && effectiveMode !== approvalMode)
      return yield* error("startSession", "Muse did not apply the requested approval mode.");
    const timestamp = now();
    const session: ProviderSession = {
      provider: MUSE_DRIVER_KIND,
      providerInstanceId: config.instanceId,
      threadId: input.threadId,
      runtimeMode: input.runtimeMode,
      status: "ready",
      cwd,
      ...(model ? { model } : {}),
      resumeCursor: {
        sessionId,
        workspaceRoot,
        deliveryCursorVersion: DELIVERY_CURSOR_VERSION,
        viewCursor:
          hasSavedViewCursor && sessionId === resumeSessionId
            ? (savedViewCursor ?? null)
            : (stringField(asRecord(result)["viewCursor"]) ?? null),
      },
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    sessions.set(input.threadId, {
      session,
      sessionId,
      workspaceRoot,
      effort: getModelSelectionStringOptionValue(input.modelSelection, "effort"),
      activeTurnId: null,
      interrupted: new Set(),
      openItems: new Set(),
      pendingSteers: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      contextUsedTokens: undefined,
      contextWindowTokens: undefined,
      spend: 0,
      unpricedCompletions: 0,
      gapFill: null,
      viewCursor:
        hasSavedViewCursor && sessionId === resumeSessionId
          ? savedViewCursor
          : stringField(asRecord(result)["viewCursor"]),
      seenViewCursors: new Set(),
      pricedViewCursors: new Set(),
      streamedItems: new Map(),
      lastProgressAtMs: clock.currentTimeMillisUnsafe(),
      lastReconcileAtMs: clock.currentTimeMillisUnsafe(),
      retrySinceMs: null,
      viewBacklog: false,
      pendingPageCursor: undefined,
      historicalReplayPending: false,
      pageOnlyView: false,
      pageCursor: undefined,
      pendingPageTerminal: null,
    });
    threadsBySessionId.set(sessionId, input.threadId);
    emit({
      ...base(input.threadId),
      type: "session.started",
      payload: { resume: session.resumeCursor },
    });
    const context = sessions.get(input.threadId);
    seedUsageFromSnapshot(context, result);
    // Prices are needed before the first completion can be costed; loading
    // them here keeps the notification path synchronous.
    yield* ensureCatalog;
    if (context) {
      if (hasSavedViewCursor && sessionId === resumeSessionId) {
        yield* reconcileView(context, true);
        context.historicalReplayPending = context.viewBacklog;
        // Historical page starts describe the past. The owning host's resume
        // result decides whether there is a foreground turn to steer now.
        const activeTurnId = stringField(asRecord(asRecord(result)["session"])["activeTurnId"]);
        context.activeTurnId = activeTurnId ? TurnId.make(activeTurnId) : null;
        context.session = {
          ...context.session,
          status: activeTurnId ? "running" : "ready",
          activeTurnId: context.activeTurnId ?? undefined,
        };
      }
      if (!context.viewBacklog) yield* subscribeView(context);
      yield* monitorTurn(context).pipe(Effect.forkIn(scope));
    }
    if (context && resumeSessionId !== null) {
      // Forked: the pages answer on the read loop this call would otherwise
      // hold, and a long session's backfill must not delay the first turn.
      yield* backfillSpend(context, stringField(asRecord(result)["viewCursor"])).pipe(
        Effect.forkIn(scope),
      );
    }
    return context?.session ?? session;
  });

  /**
   * The turn's content parts.
   *
   * MSP takes images as first-class input parts, so an attachment is sent as
   * the image itself rather than as a filesystem path the model has to go and
   * read - which is all a one-shot CLI can offer.
   */
  const buildInput = Effect.fn("MuseAdapter.buildInput")(function* (input: {
    readonly input?: string | undefined;
    readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  }) {
    const parts: Array<Record<string, unknown>> = [];
    // Build/Plan/Agent as a leading text part: MSP has no system-prompt or
    // permission-mode channel, so this is the only place the mode can be
    // stated. It leads so the rules are in force before the request is read.
    const modeInstructions = collaborationModePrompt(input.interactionMode);
    if (modeInstructions !== undefined) {
      parts.push({ type: "text", text: modeInstructions });
    }
    const text = input.input?.trim();
    if (text && text.length > 0) {
      parts.push({ type: "text", text });
    }
    const attachmentsDir = config.attachmentsDir;
    if (attachmentsDir !== undefined) {
      for (const attachment of input.attachments ?? []) {
        const resolved = resolveAttachmentPath({ attachmentsDir, attachment });
        if (!resolved) continue;
        // A missing or unreadable attachment must not take the turn down with
        // it: the prompt is still worth sending.
        const encoded = yield* fs.readFile(resolved).pipe(
          Effect.map((bytes) => Buffer.from(bytes).toString("base64")),
          Effect.orElseSucceed(() => ""),
        );
        if (encoded.length === 0) continue;
        parts.push({
          type: "image",
          base64Data: encoded,
          mediaType: attachment.mimeType,
        });
      }
    }
    return parts;
  });

  const sendTurn: ProviderAdapterShape<ProviderAdapterRequestError>["sendTurn"] = Effect.fn(
    "MuseAdapter.sendTurn",
  )(function* (input, options) {
    const context = sessions.get(input.threadId);
    if (!context) return yield* error("sendTurn", "Session not found.");
    const parts = yield* buildInput(input);
    // Counts prompt parts only: a mode block alone is not a turn worth sending.
    if (!input.input?.trim() && (input.attachments ?? []).length === 0) {
      return yield* error("sendTurn", "A text prompt is required.");
    }
    if (parts.length === 0) return yield* error("sendTurn", "A text prompt is required.");
    const effort =
      getModelSelectionStringOptionValue(input.modelSelection, "effort") ?? context.effort;
    const reasoningEffort = museReasoningEffort(effort);
    context.effort = effort;

    // A mid-turn message joins the running turn natively. `expectedTurnId`
    // closes the race where the turn ends between the caller's read and this
    // call, so input meant for one turn can never leak into the next.
    if (input.liveSteerTarget) {
      const expectedTurnId = input.liveSteerTarget.activeTurnId;
      const steerCommandId = commandId();
      const settled = yield* Deferred.make<void, ProviderAdapterRequestError>();
      context.pendingSteers.set(steerCommandId, {
        turnId: expectedTurnId,
        messageId: input.messageId,
        settled,
      });
      yield* request("turn/steer", {
        commandId: steerCommandId,
        sessionId: context.sessionId,
        expectedTurnId,
        input: parts,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      }).pipe(
        Effect.tapError((cause) =>
          Effect.gen(function* () {
            context.pendingSteers.delete(steerCommandId);
            if (
              cause.method === "muse:commandRejected" &&
              cause.detail.includes("already_terminal") &&
              context.activeTurnId === expectedTurnId
            )
              yield* settleLostTerminal(context, expectedTurnId);
          }),
        ),
      );
      yield* options?.onNativeDispatch ?? Effect.void;
      // An accepted steer is a promise, not a receipt. The message is delivered
      // once it appears inside the turn (`userMessage` item naming this command
      // id, receipted in `settleAbsorbedSteer`); a turn that ends first dropped
      // it, and failing here is what makes the caller send it as a fresh turn.
      yield* Deferred.await(settled).pipe(
        // Bounded like every other wait on the host, and for the same reason:
        // the deferred is settled from inside the read loop, and a wait raced
        // against the clock is resumed through the scheduler rather than on
        // the reader's own stack.
        Effect.timeout(STEER_ABSORPTION_TIMEOUT),
        Effect.catchTag("TimeoutError", () =>
          Effect.fail(
            error("turn/steer", "Muse never showed the steered message inside the turn."),
          ),
        ),
        Effect.ensuring(Effect.sync(() => context.pendingSteers.delete(steerCommandId))),
      );
      return {
        threadId: input.threadId,
        turnId: expectedTurnId,
        resumeCursor: context.session.resumeCursor,
      };
    }

    // Persist the pre-admission anchor, never a later cursor whose published
    // events may still be waiting for durable client projection.
    const resumeCursor = {
      sessionId: context.sessionId,
      workspaceRoot: context.workspaceRoot,
      deliveryCursorVersion: DELIVERY_CURSOR_VERSION,
      viewCursor: (context.pageOnlyView ? context.pageCursor : context.viewCursor) ?? null,
    };
    context.session = { ...context.session, resumeCursor };
    const cwd = context.session.cwd ?? config.cwd;
    const movesFolder = cwd !== context.workspaceRoot;
    const result = yield* request("turn/start", {
      commandId: commandId(),
      sessionId: context.sessionId,
      input: parts,
      // Queue rather than replace: a second message must never silently
      // discard the turn already running.
      ifBusy: "queue",
      // Replaces the session's folder for this and later turns. Muse only takes
      // canonical paths, and answers a missing folder with its own error.
      ...(movesFolder
        ? { workspaceRoots: [yield* fs.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd))] }
        : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(input.input?.trim() ? { displayText: input.input.trim() } : {}),
    });
    const turnIdRaw = stringField(asRecord(result)["turnId"]);
    if (!turnIdRaw) return yield* error("sendTurn", "Muse did not return a turn id.");
    if (movesFolder) {
      context.workspaceRoot = cwd;
      context.session = {
        ...context.session,
        resumeCursor: { ...resumeCursor, workspaceRoot: cwd },
      };
    }
    const turnId = TurnId.make(turnIdRaw);
    context.activeTurnId = turnId;
    context.lastProgressAtMs = clock.currentTimeMillisUnsafe();
    context.lastReconcileAtMs = clock.currentTimeMillisUnsafe();
    context.retrySinceMs = null;
    context.session = {
      ...context.session,
      status: "running",
      activeTurnId: turnId,
      updatedAt: now(),
    };
    emit({
      ...base(input.threadId, turnId),
      type: "turn.started",
      payload: context.session.model ? { model: context.session.model } : {},
    });
    yield* options?.onNativeDispatch ?? Effect.void;
    if (input.messageId)
      emit({
        ...base(input.threadId, turnId),
        type: "message.delivered",
        payload: { messageId: input.messageId },
      });
    return { threadId: input.threadId, turnId, resumeCursor: context.session.resumeCursor };
  });

  const interruptTurn: ProviderAdapterShape<ProviderAdapterRequestError>["interruptTurn"] =
    Effect.fn("MuseAdapter.interruptTurn")(function* (threadId, turnId) {
      const context = sessions.get(threadId);
      if (!context) return;
      const target = turnId ?? context.activeTurnId;
      if (!target) return;
      context.interrupted.add(target);
      yield* request("turn/interrupt", {
        commandId: commandId(),
        sessionId: context.sessionId,
        turnId: target,
      }).pipe(Effect.ignore);
    });

  const respondToRequest: ProviderAdapterShape<ProviderAdapterRequestError>["respondToRequest"] =
    Effect.fn("MuseAdapter.respondToRequest")(function* (
      threadId: ThreadId,
      requestId: ApprovalRequestId,
      decision: ProviderApprovalDecision,
    ) {
      const context = sessions.get(threadId);
      if (!context) return yield* error("approval/decide", "Session not found.");
      const approvalId = String(requestId);
      const approval = context.pendingApprovals.get(approvalId);
      if (!approval) {
        return yield* error("approval/decide", "Muse is not waiting on this approval.");
      }
      const choiceId = museApprovalChoice(approval, decision);
      if (!choiceId) {
        return yield* error(
          "approval/decide",
          `Muse offered no choice matching "${decision}" for this approval.`,
        );
      }
      yield* request("approval/decide", {
        commandId: commandId(),
        sessionId: context.sessionId,
        approvalId,
        requirementId: approval.requirementId,
        choiceId,
      });
    });

  const respondToUserInput: ProviderAdapterShape<ProviderAdapterRequestError>["respondToUserInput"] =
    Effect.fn("MuseAdapter.respondToUserInput")(function* (
      threadId: ThreadId,
      requestId: ApprovalRequestId,
      answers: ProviderUserInputAnswers,
      options?: { readonly automatic?: boolean | undefined },
    ) {
      const context = sessions.get(threadId);
      if (!context) return yield* error("userInput/answer", "Session not found.");
      const userInputId = String(requestId);
      const pendingInput = context.pendingUserInputs.get(userInputId);
      if (!pendingInput) {
        return yield* error("userInput/answer", "Muse is not waiting on this user input.");
      }
      const museAnswers = pendingInput.questions.map((question) => {
        const raw = answers[question.id] ?? answers[question.header] ?? answers[question.question];
        const values = answerValues(raw);
        if (question.multiSelect) return { questionId: question.id, selectedLabels: values };
        const value = values[0];
        if (!value) return { questionId: question.id, freeText: "" };
        if (options?.automatic) {
          return { questionId: question.id, freeText: automaticAnswerText(value) };
        }
        const labels = new Set(question.options.map((option) => option.label));
        return labels.has(value)
          ? { questionId: question.id, selectedLabel: value }
          : { questionId: question.id, freeText: value };
      });
      yield* request("userInput/answer", {
        commandId: commandId(),
        sessionId: context.sessionId,
        userInputId,
        answers: museAnswers,
      });
    });

  const stopSession = Effect.fn("MuseAdapter.stopSession")(function* (threadId: ThreadId) {
    const context = sessions.get(threadId);
    if (!context) return;
    yield* interruptTurn(threadId);
    sessions.delete(threadId);
    threadsBySessionId.delete(context.sessionId);
    failAllPendingSteers(
      context,
      "The Muse session was stopped before it took the steered message.",
    );
    emit({
      ...base(threadId),
      type: "session.exited",
      payload: { reason: "Session stopped.", recoverable: true, exitKind: "graceful" },
    });
  });

  let recycled = false;
  const hasActiveTurn = (threadId: ThreadId) => {
    const context = sessions.get(threadId);
    if (!context) return false;
    return (
      context.activeTurnId !== null ||
      context.pendingSteers.size > 0 ||
      context.pendingApprovals.size > 0 ||
      context.pendingUserInputs.size > 0
    );
  };
  const closeForRecycle = Effect.fn("MuseAdapter.closeForRecycle")(function* (options?: {
    readonly keepStoppable?: boolean;
  }) {
    if (!options?.keepStoppable) {
      recycled = true;
    }
    const latestSessions = [...sessions.values()].map((context) => context.session);
    sessions.clear();
    threadsBySessionId.clear();
    yield* disconnect();
    return latestSessions;
  });

  const stopAll = Effect.fn("MuseAdapter.stopHost")(function* () {
    if (recycled) return;
    yield* Effect.forEach([...sessions.keys()], stopSession, { discard: true });
    yield* disconnect();
  });
  yield* Effect.addFinalizer(() => stopAll().pipe(Effect.ignore));

  const adapter: MuseAdapterShape = {
    provider: MUSE_DRIVER_KIND,
    capabilities: {
      sessionModelSwitch: "in-session",
      // MSP carries steering on the wire: `turn/steer` with an expected turn
      // id, so a mid-turn message joins the running turn.
      liveSteering: "native",
      taskStop: false,
      threadRollback: false,
      threadFork: false,
      textGeneration: false,
      messageDeliveryReceipts: true,
    },
    startSession,
    sendTurn,
    interruptTurn,
    stopSession,
    stopAll,
    listSessions: () => Effect.sync(() => [...sessions.values()].map((context) => context.session)),
    hasSession: (threadId: ThreadId) =>
      Effect.sync(() => getConnection() !== null && sessions.has(threadId)),
    respondToRequest,
    respondToUserInput,
    readThread: () => unsupported("native transcript read"),
    rollbackThread: () => unsupported("rollback"),
    streamEvents: Stream.fromPubSub(events),
    // `listModels` rides alongside the adapter surface rather than in it: the
    // catalog is served by the same MSP host, and only this driver reads it.
    listModels,
  };
  return { ...adapter, readStoredPage, hasActiveTurn, closeForRecycle };
});

type MuseScopedHost =
  | {
      readonly kind: "live";
      readonly adapter: MuseAdapterShape & {
        readonly hasActiveTurn: (threadId: ThreadId) => boolean;
        readonly closeForRecycle: () => Effect.Effect<ReadonlyArray<ProviderSession>>;
      };
      readonly scope: Scope.Closeable;
      session: ProviderSession;
      startInput: Parameters<MuseAdapterShape["startSession"]>[0];
      recycleAfterIdle: boolean;
    }
  | {
      readonly kind: "dormant";
      readonly session: ProviderSession;
      readonly startInput: Parameters<MuseAdapterShape["startSession"]>[0];
    };

/**
 * Muse fixes sandbox posture at process startup and exposes no session unload.
 * Keep a scoped host per thread so changing one grant never changes another,
 * and close it before resuming that thread with a different grant.
 */
export const makeMuseAdapter = Effect.fn("makeMuseAdapter")(function* (
  config: Omit<Parameters<typeof makeMuseHostAdapter>[0], "disableSandbox">,
) {
  const adapterScope = yield* Scope.Scope;
  const events = yield* Effect.acquireRelease(
    PubSub.unbounded<ProviderRuntimeEvent>(),
    PubSub.shutdown,
  );
  const catalog = yield* makeMuseHostAdapter(config);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const hosts = new Map<ThreadId, MuseScopedHost>();
  const inFlightSendTurns = new Map<ThreadId, number>();
  const hasInFlightSendTurn = (threadId: ThreadId) => (inFlightSendTurns.get(threadId) ?? 0) > 0;
  const sessionMutex = yield* Semaphore.make(1);
  const missing = (method: string) =>
    new ProviderAdapterRequestError({
      provider: MUSE_DRIVER_KIND,
      method,
      detail: "Session not found.",
    });
  const stopSession = Effect.fn("MuseAdapter.stopScopedSession")(function* (threadId: ThreadId) {
    const host = hosts.get(threadId);
    if (!host) return;
    hosts.delete(threadId);
    if (host.kind === "dormant") return;
    yield* host.adapter
      .stopSession(threadId)
      .pipe(Effect.ensuring(Scope.close(host.scope, Exit.void)));
  });
  const recycleLiveHost = Effect.fn("MuseAdapter.recycleLiveHost")(function* (
    threadId: ThreadId,
    expected: Extract<MuseScopedHost, { readonly kind: "live" }>,
  ) {
    const current = hosts.get(threadId);
    if (
      current !== expected ||
      hasInFlightSendTurn(threadId) ||
      current.adapter.hasActiveTurn(threadId)
    ) {
      return;
    }
    const latestSessions = yield* current.adapter.closeForRecycle();
    const latestSession =
      latestSessions.find((session) => session.threadId === threadId) ?? current.session;
    hosts.set(threadId, {
      kind: "dormant",
      session: latestSession,
      startInput: current.startInput,
    });
    yield* Scope.close(current.scope, Exit.void).pipe(Effect.ignore);
  });
  const recycleWarmSessions = Effect.fn("MuseAdapter.recycleWarmSessions")(function* () {
    yield* catalog.closeForRecycle({ keepStoppable: true }).pipe(Effect.ignore);
    for (const [threadId, entry] of hosts.entries()) {
      if (entry.kind !== "live") continue;
      if (hasInFlightSendTurn(threadId) || entry.adapter.hasActiveTurn(threadId)) {
        entry.recycleAfterIdle = true;
      } else {
        yield* recycleLiveHost(threadId, entry);
      }
    }
  });
  const stopAll = () =>
    Effect.forEach([...hosts.keys()], stopSession, { discard: true }).pipe(
      Effect.andThen(catalog.stopAll()),
    );
  yield* Effect.addFinalizer(() => stopAll().pipe(Effect.ignore));
  const startSessionUnlocked = Effect.fn("MuseAdapter.startSessionUnlocked")(function* (
    input: Parameters<MuseAdapterShape["startSession"]>[0],
  ) {
    const existing = hosts.get(input.threadId);
    if (existing?.kind === "live") {
      const shouldRecycle =
        existing.recycleAfterIdle &&
        !hasInFlightSendTurn(input.threadId) &&
        !existing.adapter.hasActiveTurn(input.threadId);
      if (!shouldRecycle) {
        const current = (yield* existing.adapter.listSessions()).find(
          (session) => session.threadId === input.threadId,
        );
        if (
          current?.runtimeMode === input.runtimeMode &&
          (yield* existing.adapter.hasSession(input.threadId))
        ) {
          // The host moves to a changed folder with its next turn. A recycled
          // host starts again from `startInput`, so that has to follow too.
          existing.session = yield* existing.adapter.startSession(input);
          if (input.cwd) existing.startInput = { ...existing.startInput, cwd: input.cwd };
          return existing.session;
        }
      }
    }
    // Transition live entries to dormant before respawning (and keep dormant
    // entries intact) so transient respawn failures never lose resumeCursor,
    // and read the freshest resumeCursor after closeForRecycle().
    let latestExistingSession = existing?.session;
    if (existing?.kind === "live") {
      const latestSessions = yield* existing.adapter
        .closeForRecycle()
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProviderSession>));
      latestExistingSession =
        latestSessions.find((session) => session.threadId === input.threadId) ?? existing.session;
      hosts.set(input.threadId, {
        kind: "dormant",
        session: latestExistingSession,
        startInput: existing.startInput,
      });
      yield* Scope.close(existing.scope, Exit.void).pipe(Effect.ignore);
    }
    const resumeCursor = input.resumeCursor ?? latestExistingSession?.resumeCursor;
    const hostScope = yield* Scope.make();
    const host = yield* makeMuseHostAdapter({
      ...config,
      disableSandbox: input.runtimeMode === "full-access",
      readStoredPage: catalog.readStoredPage,
    }).pipe(
      Effect.provideService(Scope.Scope, hostScope),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.onError(() => Scope.close(hostScope, Exit.void)),
    );
    const entry: Extract<MuseScopedHost, { readonly kind: "live" }> = {
      kind: "live",
      adapter: host,
      scope: hostScope,
      session: existing?.session as ProviderSession,
      startInput: input,
      recycleAfterIdle: false,
    };
    yield* host.streamEvents.pipe(
      Stream.runForEach((event) =>
        PubSub.publish(events, event).pipe(
          Effect.andThen(
            event.type === "turn.completed" && entry.recycleAfterIdle
              ? recycleLiveHost(input.threadId, entry).pipe(
                  sessionMutex.withPermit,
                  Effect.ignore,
                  Effect.forkIn(adapterScope),
                  Effect.asVoid,
                )
              : Effect.void,
          ),
        ),
      ),
      Effect.forkIn(hostScope),
    );
    const session = yield* host
      .startSession({ ...input, ...(resumeCursor ? { resumeCursor } : {}) })
      .pipe(Effect.onError(() => Scope.close(hostScope, Exit.void)));
    entry.session = session;
    hosts.set(input.threadId, entry);
    return session;
  });
  const startSession: MuseAdapterShape["startSession"] = (input) =>
    startSessionUnlocked(input).pipe(sessionMutex.withPermit);
  const ensureLiveHost = Effect.fn("MuseAdapter.ensureLiveHost")(function* (threadId: ThreadId) {
    let existing = hosts.get(threadId);
    if (!existing) return null;
    if (existing.kind === "live") {
      if (!existing.recycleAfterIdle || hasInFlightSendTurn(threadId)) {
        return existing.adapter;
      }
      if (existing.adapter.hasActiveTurn(threadId)) {
        return existing.adapter;
      }
      yield* recycleLiveHost(threadId, existing);
      existing = hosts.get(threadId);
      if (!existing) return null;
      if (existing.kind === "live") return existing.adapter;
    }
    yield* startSessionUnlocked({
      ...existing.startInput,
      resumeCursor: existing.session.resumeCursor,
    });
    const woke = hosts.get(threadId);
    return woke?.kind === "live" ? woke.adapter : null;
  });
  const replayStoredTranscript = Effect.fn("MuseAdapter.replayStoredTranscript")(function* (input: {
    readonly threadId: ThreadId;
    readonly sessionId: string;
  }) {
    // Read from the durable tail so a long conversation cannot strand its
    // newest missing reply beyond a bounded first-page sweep. Backward pages
    // are internally chronological; reverse only their batch order below.
    const pages: Array<ReadonlyArray<unknown>> = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    for (let page = 0; page < MAX_GAP_FILL_PAGES; page += 1) {
      const result = asRecord(
        yield* catalog.readStoredPage({
          sessionId: input.sessionId,
          direction: "backward",
          limit: GAP_FILL_PAGE_LIMIT,
          ...(cursor ? { cursor } : {}),
        }),
      );
      pages.push(Array.isArray(result["events"]) ? result["events"] : []);
      const next = stringField(result["nextCursor"]);
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    let count = 0;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const emitted = new Set<string>();
    for (const page of pages.toReversed()) {
      for (const raw of page) {
        const entry = asRecord(raw);
        const params = asRecord(entry["params"]);
        const item = asRecord(params["item"]);
        const cursor = stringField(params["viewCursor"]);
        const itemId = stringField(item["itemId"]);
        const turnId = stringField(item["turnId"]);
        const detail = stringField(item["text"]);
        if (
          entry["method"] !== "item/completed" ||
          params["sessionId"] !== input.sessionId ||
          item["kind"] !== "agentMessage" ||
          item["status"] !== "completed" ||
          isIncompleteViewTail("item/completed", params) ||
          !cursor ||
          !itemId ||
          !turnId ||
          !detail
        )
          continue;
        const eventId = EventId.make(
          `muse:${config.instanceId}:${input.threadId}:${cursor}:item.completed:${itemId}`,
        );
        if (emitted.has(eventId)) continue;
        emitted.add(eventId);
        const recordedAt = stringField(item["recordedAt"]);
        const recordedAtMs = recordedAt ? Date.parse(recordedAt) : Number.NaN;
        yield* PubSub.publish(events, {
          eventId,
          provider: MUSE_DRIVER_KIND,
          providerInstanceId: config.instanceId,
          threadId: input.threadId,
          turnId: TurnId.make(turnId),
          itemId: RuntimeItemId.make(itemId),
          createdAt: Number.isFinite(recordedAtMs)
            ? DateTime.formatIso(DateTime.makeUnsafe(recordedAtMs))
            : createdAt,
          historicalReplay: true,
          type: "item.completed",
          payload: { itemType: "assistant_message", detail },
        });
        count += 1;
      }
    }
    return count;
  });
  const adapter: MuseAdapterShape = {
    ...catalog,
    replayStoredTranscript,
    startSession,
    sendTurn: (input, options) =>
      Effect.acquireUseRelease(
        Effect.gen(function* () {
          const live = yield* ensureLiveHost(input.threadId);
          if (live) {
            inFlightSendTurns.set(input.threadId, (inFlightSendTurns.get(input.threadId) ?? 0) + 1);
          }
          return live;
        }).pipe(sessionMutex.withPermit),
        (host) => (host ? host.sendTurn(input, options) : Effect.fail(missing("sendTurn"))),
        (host) =>
          host
            ? Effect.gen(function* () {
                const remaining = (inFlightSendTurns.get(input.threadId) ?? 1) - 1;
                if (remaining <= 0) {
                  inFlightSendTurns.delete(input.threadId);
                } else {
                  inFlightSendTurns.set(input.threadId, remaining);
                }
                const entry = hosts.get(input.threadId);
                if (entry?.kind === "live" && entry.recycleAfterIdle) {
                  yield* recycleLiveHost(input.threadId, entry);
                }
              }).pipe(sessionMutex.withPermit, Effect.ignore)
            : Effect.void,
      ),
    interruptTurn: (threadId, turnId) => {
      const host = hosts.get(threadId);
      return host?.kind === "live" ? host.adapter.interruptTurn(threadId, turnId) : Effect.void;
    },
    respondToRequest: (threadId, requestId, decision) => {
      const host = hosts.get(threadId);
      return host?.kind === "live"
        ? host.adapter.respondToRequest(threadId, requestId, decision)
        : Effect.fail(missing("respondToRequest"));
    },
    respondToUserInput: (threadId, requestId, answers, options) => {
      const host = hosts.get(threadId);
      return host?.kind === "live"
        ? host.adapter.respondToUserInput(threadId, requestId, answers, options)
        : Effect.fail(missing("respondToUserInput"));
    },
    stopSession: (threadId) => stopSession(threadId).pipe(sessionMutex.withPermit),
    stopAll: () => stopAll().pipe(sessionMutex.withPermit),
    recycleWarmSessions: () => recycleWarmSessions().pipe(sessionMutex.withPermit, Effect.ignore),
    listSessions: () =>
      Effect.forEach([...hosts.values()], (host) =>
        host.kind === "live" ? host.adapter.listSessions() : Effect.succeed([host.session]),
      ).pipe(Effect.map((sessions) => sessions.flat())),
    hasSession: (threadId) => {
      const host = hosts.get(threadId);
      if (!host) return Effect.succeed(false);
      return host.kind === "live" ? host.adapter.hasSession(threadId) : Effect.succeed(true);
    },
    streamEvents: Stream.fromPubSub(events),
  };
  return adapter;
});
