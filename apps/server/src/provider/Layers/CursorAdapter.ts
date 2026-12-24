/**
 * CursorAdapterLive — Cursor CLI (`agent acp`) via ACP.
 *
 * @module CursorAdapterLive
 */

import {
  type ApprovalRequestId,
  type CursorSettings,
  EventId,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderSessionStartInput,
  ProviderInstanceId,
  type ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/schema";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import { CURSOR_TOOL_CALL_LIMIT_MS, toolCallLimitHeaders } from "../../mcp/toolWaits.ts";
import { appendBoundedAcpTurnItem, mapAcpToAdapterError } from "../acp/AcpAdapterSupport.ts";
import { makeAcpPlanUpdatedEvent } from "../acp/AcpCoreRuntimeEvents.ts";
import { makeAcpNativeLoggerFactory } from "../acp/AcpNativeLogging.ts";
import { makeCursorAcpRuntime } from "../acp/CursorAcpSupport.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "../Errors.ts";
import { type CursorAdapterShape } from "../Services/CursorAdapter.ts";
import { resolveCursorAcpBaseModelId } from "./CursorProvider.ts";
import {
  applyRequestedSessionConfiguration,
  CURSOR_RESUME_VERSION,
  type CursorAdapterLiveOptions,
  cursorPromptFinalizerOwnsActiveTurn,
  type CursorSessionContext,
  encodeJsonStringForDiagnostics,
  parseCursorResume,
  type PendingApproval,
  type PendingUserInput,
  PROVIDER,
  settlePendingApprovalsAsCancelled,
  settlePendingUserInputsAsEmptyAnswers,
} from "./cursorAdapter/sessionConfig.ts";
import {
  type CursorSessionEventDeps,
  forkCursorNotificationStream,
  registerCursorAcpHandlers,
} from "./cursorAdapter/sessionEvents.ts";
import { makeEventNdjsonLogger } from "./EventNdjsonLogger.ts";

export { cursorPromptFinalizerOwnsActiveTurn, type CursorAdapterLiveOptions };

export const makeCursorAdapter = Effect.fn("makeCursorAdapter")(function* (
  cursorSettings: CursorSettings,
  options?: CursorAdapterLiveOptions,
) {
  const boundInstanceId = options?.instanceId ?? ProviderInstanceId.make("cursor");
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverConfig = yield* Effect.service(ServerConfig);
  const crypto = yield* Crypto.Crypto;
  const nativeEventLogger =
    options?.nativeEventLogger ??
    (options?.nativeEventLogPath !== undefined
      ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
          stream: "native",
        })
      : undefined);
  const managedNativeEventLogger =
    options?.nativeEventLogger === undefined ? nativeEventLogger : undefined;
  const makeAcpNativeLoggers = yield* makeAcpNativeLoggerFactory();

  const sessions = new Map<ThreadId, CursorSessionContext>();
  const threadLocksRef = yield* SynchronizedRef.make(
    new Map<string, { readonly semaphore: Semaphore.Semaphore; waiters: number }>(),
  );
  const runtimeEventPubSub = yield* PubSub.unbounded<ProviderRuntimeEvent>();

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const randomUUIDv4 = crypto.randomUUIDv4.pipe(
    Effect.mapError(
      (cause) =>
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "crypto/randomUUIDv4",
          detail: "Failed to generate Cursor runtime identifier.",
          cause,
        }),
    ),
  );
  const nextEventId = Effect.map(randomUUIDv4, (id) => EventId.make(id));
  const makeEventStamp = () => Effect.all({ eventId: nextEventId, createdAt: nowIso });

  const offerRuntimeEvent = (event: ProviderRuntimeEvent) =>
    PubSub.publish(runtimeEventPubSub, event).pipe(Effect.asVoid);

  const acquireThreadLockEntry = (threadId: string) =>
    SynchronizedRef.modifyEffect(threadLocksRef, (current) => {
      const existing = current.get(threadId);
      if (existing) {
        existing.waiters += 1;
        return Effect.succeed([existing, current] as const);
      }
      return Semaphore.make(1).pipe(
        Effect.map((semaphore) => {
          const entry = { semaphore, waiters: 1 };
          const next = new Map(current);
          next.set(threadId, entry);
          return [entry, next] as const;
        }),
      );
    });

  const releaseThreadLockEntry = (
    threadId: string,
    entry: { readonly semaphore: Semaphore.Semaphore; waiters: number },
  ) =>
    SynchronizedRef.update(threadLocksRef, (current) => {
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters > 0 || current.get(threadId) !== entry) {
        return current;
      }
      const next = new Map(current);
      next.delete(threadId);
      return next;
    });

  const withThreadLock = <A, E, R>(threadId: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      acquireThreadLockEntry(threadId),
      (entry) => entry.semaphore.withPermit(effect),
      (entry) => releaseThreadLockEntry(threadId, entry),
    );

  const logNative = Effect.fnUntraced(function* (
    threadId: ThreadId,
    method: string,
    payload: unknown,
    _source: "acp.jsonrpc" | "acp.cursor.extension",
  ) {
    if (!nativeEventLogger) return;
    const observedAt = yield* nowIso;
    yield* nativeEventLogger.write(
      {
        observedAt,
        event: {
          id: yield* randomUUIDv4,
          kind: "notification",
          provider: PROVIDER,
          createdAt: observedAt,
          method,
          threadId,
          payload,
        },
      },
      threadId,
    );
  });

  const emitPlanUpdate = Effect.fn("emitPlanUpdate")(function* (
    ctx: CursorSessionContext,
    payload: {
      readonly explanation?: string | null;
      readonly plan: ReadonlyArray<{
        readonly step: string;
        readonly status: "pending" | "inProgress" | "completed";
      }>;
    },
    rawPayload: unknown,
    source: "acp.jsonrpc" | "acp.cursor.extension",
    method: string,
  ) {
    const fingerprint = `${ctx.activeTurnId ?? "no-turn"}:${encodeJsonStringForDiagnostics(payload) ?? "[unserializable payload]"}`;
    if (ctx.lastPlanFingerprint === fingerprint) {
      return;
    }
    ctx.lastPlanFingerprint = fingerprint;
    yield* offerRuntimeEvent(
      makeAcpPlanUpdatedEvent({
        stamp: yield* makeEventStamp(),
        provider: PROVIDER,
        threadId: ctx.threadId,
        turnId: ctx.activeTurnId,
        payload,
        source,
        method,
        rawPayload,
      }),
    );
  });

  const sessionEventDeps: CursorSessionEventDeps = {
    randomUUIDv4,
    makeEventStamp,
    offerRuntimeEvent,
    logNative,
    emitPlanUpdate,
  };

  const requireSession = (
    threadId: ThreadId,
  ): Effect.Effect<CursorSessionContext, ProviderAdapterSessionNotFoundError> => {
    const ctx = sessions.get(threadId);
    if (!ctx || ctx.stopped) {
      return Effect.fail(new ProviderAdapterSessionNotFoundError({ provider: PROVIDER, threadId }));
    }
    return Effect.succeed(ctx);
  };

  const stopSessionInternal = Effect.fn("stopSessionInternal")(function* (
    ctx: CursorSessionContext,
  ) {
    if (ctx.stopped) return;
    ctx.stopped = true;
    yield* settlePendingApprovalsAsCancelled(ctx.pendingApprovals);
    yield* settlePendingUserInputsAsEmptyAnswers(ctx.pendingUserInputs);
    if (ctx.notificationFiber) {
      yield* Fiber.interrupt(ctx.notificationFiber);
    }
    yield* Effect.ignore(Scope.close(ctx.scope, Exit.void));
    sessions.delete(ctx.threadId);
    yield* offerRuntimeEvent({
      type: "session.exited",
      ...(yield* makeEventStamp()),
      provider: PROVIDER,
      threadId: ctx.threadId,
      payload: { exitKind: "graceful" },
    });
  });

  const startSessionBody = Effect.fn("CursorAdapter.startSession")(function* (
    input: ProviderSessionStartInput,
  ) {
    if (input.provider !== undefined && input.provider !== PROVIDER) {
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: "startSession",
        issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
      });
    }
    if (!input.cwd?.trim()) {
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: "startSession",
        issue: "cwd is required and must be non-empty.",
      });
    }

    const cwd = path.resolve(input.cwd.trim());
    const cursorModelSelection =
      input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection : undefined;
    const existing = sessions.get(input.threadId);
    if (existing && !existing.stopped) {
      yield* stopSessionInternal(existing);
    }

    const pendingApprovals = new Map<ApprovalRequestId, PendingApproval>();
    const pendingUserInputs = new Map<ApprovalRequestId, PendingUserInput>();
    const sessionScope = yield* Scope.make("sequential");
    let sessionScopeTransferred = false;
    yield* Effect.addFinalizer(() =>
      sessionScopeTransferred ? Effect.void : Scope.close(sessionScope, Exit.void),
    );
    let ctx: CursorSessionContext | undefined;

    const resumeState = parseCursorResume(input.resumeCursor);
    const resumeSessionId = resumeState?.sessionId;
    const acpNativeLoggers = makeAcpNativeLoggers({
      nativeEventLogger,
      provider: PROVIDER,
      threadId: input.threadId,
    });

    // Resolve the CursorSettings used to spawn the ACP child. Production
    // leaves `options.resolveSettings` undefined so we use the value
    // captured at adapter construction — per-instance isolation is
    // enforced by the hydration layer rebuilding this adapter whenever
    // its config changes. Tests set `resolveSettings` to pull the latest
    // snapshot from `ServerSettingsService` so that mid-suite
    // `updateSettings({ providers: { cursor: { binaryPath } } })` calls
    // actually take effect when the next session spawns.
    const effectiveCursorSettings = options?.resolveSettings
      ? yield* options.resolveSettings
      : cursorSettings;

    const mcpSession = McpProviderSession.readMcpProviderSession(input.threadId);
    const acp = yield* makeCursorAcpRuntime({
      cursorSettings: effectiveCursorSettings,
      sollaThreadId: input.threadId,
      ...(input.scratchDir ? { sollaScratchDir: input.scratchDir } : {}),
      ...(options?.environment ? { environment: options.environment } : {}),
      childProcessSpawner,
      cwd,
      ...(resumeSessionId && resumeState.fork
        ? { forkSessionId: resumeSessionId }
        : resumeSessionId
          ? { resumeSessionId }
          : {}),
      clientInfo: { name: "t3-code", version: "0.0.0" },
      ...(mcpSession
        ? {
            mcpServers: [
              {
                type: "http" as const,
                name: "t3-code",
                url: mcpSession.endpoint,
                headers: [
                  {
                    name: "Authorization",
                    value: mcpSession.authorizationHeader,
                  },
                  ...Object.entries(
                    toolCallLimitHeaders({ limitMs: CURSOR_TOOL_CALL_LIMIT_MS }),
                  ).map(([name, value]) => ({ name, value })),
                ],
              },
            ],
          }
        : {}),
      ...acpNativeLoggers,
    }).pipe(
      Effect.provideService(Crypto.Crypto, crypto),
      Effect.provideService(Scope.Scope, sessionScope),
      Effect.mapError(
        (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId: input.threadId,
            detail: cause.message,
            cause,
          }),
      ),
    );
    const started = yield* registerCursorAcpHandlers({
      deps: sessionEventDeps,
      acp,
      threadId: input.threadId,
      runtimeMode: input.runtimeMode,
      pendingApprovals,
      pendingUserInputs,
      getContext: () => ctx,
    }).pipe(
      Effect.andThen(acp.start()),
      Effect.mapError((error) =>
        mapAcpToAdapterError(PROVIDER, input.threadId, "session/start", error),
      ),
    );

    yield* applyRequestedSessionConfiguration({
      runtime: acp,
      runtimeMode: input.runtimeMode,
      interactionMode: undefined,
      modelSelection: cursorModelSelection,
      mapError: ({ cause, method }) =>
        mapAcpToAdapterError(PROVIDER, input.threadId, method, cause),
    });

    const now = yield* nowIso;
    const session: ProviderSession = {
      provider: PROVIDER,
      providerInstanceId: boundInstanceId,
      status: "ready",
      runtimeMode: input.runtimeMode,
      cwd,
      model: cursorModelSelection?.model,
      threadId: input.threadId,
      resumeCursor: {
        schemaVersion: CURSOR_RESUME_VERSION,
        sessionId: started.sessionId,
      },
      createdAt: now,
      updatedAt: now,
    };

    const sessionCtx: CursorSessionContext = {
      threadId: input.threadId,
      session,
      scope: sessionScope,
      acp,
      notificationFiber: undefined,
      pendingApprovals,
      pendingUserInputs,
      turns: [],
      lastPlanFingerprint: undefined,
      activeTurnId: undefined,
      promptsInFlight: 0,
      stopped: false,
      reasoningAnnounced: false,
    };
    ctx = sessionCtx;

    sessionCtx.notificationFiber = yield* forkCursorNotificationStream({
      deps: sessionEventDeps,
      ctx: sessionCtx,
      sessionScope,
    });
    sessions.set(input.threadId, sessionCtx);
    sessionScopeTransferred = true;

    yield* offerRuntimeEvent({
      type: "session.started",
      ...(yield* makeEventStamp()),
      provider: PROVIDER,
      threadId: input.threadId,
      payload: { resume: started.initializeResult },
    });
    yield* offerRuntimeEvent({
      type: "session.state.changed",
      ...(yield* makeEventStamp()),
      provider: PROVIDER,
      threadId: input.threadId,
      payload: { state: "ready", reason: "Cursor ACP session ready" },
    });
    yield* offerRuntimeEvent({
      type: "thread.started",
      ...(yield* makeEventStamp()),
      provider: PROVIDER,
      threadId: input.threadId,
      payload: { providerThreadId: started.sessionId },
    });

    return session;
  });

  const startSession: CursorAdapterShape["startSession"] = (input) =>
    withThreadLock(input.threadId, startSessionBody(input).pipe(Effect.scoped));

  const executeCursorTurn = Effect.fnUntraced(function* (
    ctx: CursorSessionContext,
    input: Parameters<CursorAdapterShape["sendTurn"]>[0],
    turnOptions: Parameters<CursorAdapterShape["sendTurn"]>[1],
    steeringTurnId: TurnId | undefined,
    turnId: TurnId,
    requireExactLiveSteerTarget: () => Effect.Effect<void, ProviderAdapterRequestError>,
  ) {
    const turnModelSelection =
      input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection : undefined;
    const model = turnModelSelection?.model ?? ctx.session.model;
    const resolvedModel = resolveCursorAcpBaseModelId(model);
    yield* applyRequestedSessionConfiguration({
      runtime: ctx.acp,
      runtimeMode: ctx.session.runtimeMode,
      interactionMode: input.interactionMode,
      modelSelection:
        model === undefined
          ? undefined
          : {
              model,
              options: turnModelSelection?.options,
            },
      mapError: ({ cause, method }) =>
        mapAcpToAdapterError(PROVIDER, input.threadId, method, cause),
    });
    const promptParts: Array<EffectAcpSchema.ContentBlock> = [];
    if (input.input?.trim()) {
      promptParts.push({ type: "text", text: input.input.trim() });
    }
    if (input.attachments && input.attachments.length > 0) {
      for (const attachment of input.attachments) {
        const attachmentPath = resolveAttachmentPath({
          attachmentsDir: serverConfig.attachmentsDir,
          attachment,
        });
        if (!attachmentPath) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "session/prompt",
            detail: `Invalid attachment id '${attachment.id}'.`,
          });
        }
        const bytes = yield* fileSystem.readFile(attachmentPath).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "session/prompt",
                detail: cause.message,
                cause,
              }),
          ),
        );
        promptParts.push({
          type: "image",
          data: Buffer.from(bytes).toString("base64"),
          mimeType: attachment.mimeType,
        });
      }
    }

    if (promptParts.length === 0) {
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: "sendTurn",
        issue: "Turn requires non-empty text or attachments.",
      });
    }

    // Configuration and attachment reads above can yield. Re-check
    // before mutating turn state so a successor cannot be overwritten
    // by a steer aimed at its predecessor.
    yield* requireExactLiveSteerTarget();
    ctx.activeTurnId = turnId;
    if (steeringTurnId === undefined) {
      ctx.lastPlanFingerprint = undefined;
      ctx.reasoningAnnounced = false;
    }
    ctx.session = {
      ...ctx.session,
      status: "running",
      activeTurnId: turnId,
      updatedAt: yield* nowIso,
    };

    if (steeringTurnId === undefined) {
      yield* offerRuntimeEvent({
        type: "turn.started",
        ...(yield* makeEventStamp()),
        provider: PROVIDER,
        threadId: input.threadId,
        turnId,
        payload: { model: resolvedModel },
      });
    }

    // turn.started publication is cooperative. The native prompt is the
    // acceptance boundary, so enforce the exact target once more at the
    // last possible point before crossing it.
    yield* requireExactLiveSteerTarget();

    // The prompt RPC resolves only when the turn ends; callers that need
    // the admission boundary get it from the
    // ACP runtime's request-enqueued hook instead.
    const result = yield* ctx.acp
      .prompt(
        {
          prompt: promptParts,
        },
        turnOptions?.onNativeDispatch === undefined
          ? undefined
          : { onNativeDispatch: turnOptions.onNativeDispatch },
      )
      .pipe(
        Effect.mapError((error) =>
          mapAcpToAdapterError(PROVIDER, input.threadId, "session/prompt", error),
        ),
      );

    appendBoundedAcpTurnItem(ctx.turns, turnId, promptParts, result);
    ctx.session = {
      ...ctx.session,
      activeTurnId: turnId,
      updatedAt: yield* nowIso,
      model: resolvedModel,
    };

    // Only the last remaining prompt settles the turn — a steer-
    // superseded prompt resolving (usually cancelled) while another is
    // in flight or pending must leave the merged turn running.
    if (ctx.promptsInFlight === 1) {
      yield* offerRuntimeEvent({
        type: "turn.completed",
        ...(yield* makeEventStamp()),
        provider: PROVIDER,
        threadId: input.threadId,
        turnId,
        payload: {
          state: result.stopReason === "cancelled" ? "cancelled" : "completed",
          stopReason: result.stopReason ?? null,
        },
      });
    }

    return {
      threadId: input.threadId,
      turnId,
      resumeCursor: ctx.session.resumeCursor,
    };
  });

  const finalizeCursorTurn = Effect.fnUntraced(function* (
    ctx: CursorSessionContext,
    turnId: TurnId,
  ) {
    const remainingPrompts = Math.max(0, ctx.promptsInFlight - 1);
    ctx.promptsInFlight = remainingPrompts;
    if (
      cursorPromptFinalizerOwnsActiveTurn({
        remainingPrompts,
        liveActiveTurnId: ctx.activeTurnId,
        liveSessionActiveTurnId: ctx.session.activeTurnId,
        promptTurnId: turnId,
      })
    ) {
      const { activeTurnId: _activeTurnId, ...readySession } = ctx.session;
      ctx.activeTurnId = undefined;
      ctx.session = {
        ...readySession,
        status: "ready",
        updatedAt: yield* nowIso,
      };
    }
  });

  const sendTurn: CursorAdapterShape["sendTurn"] = Effect.fn("CursorAdapter.sendTurn")(
    function* (input, turnOptions) {
      const ctx = yield* requireSession(input.threadId);
      const requireExactLiveSteerTarget = () => {
        const target = input.liveSteerTarget;
        if (target === undefined) return Effect.void;
        if (
          target.providerInstanceId !== boundInstanceId ||
          sessions.get(input.threadId) !== ctx ||
          ctx.stopped ||
          ctx.session.status !== "running" ||
          ctx.activeTurnId !== target.activeTurnId ||
          ctx.session.activeTurnId !== target.activeTurnId
        ) {
          return Effect.fail(
            new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "turn/steer",
              detail: `Live steer target '${target.activeTurnId}' is no longer the active Cursor turn for thread '${input.threadId}'.`,
            }),
          );
        }
        return Effect.void;
      };

      // An explicit steer must never manufacture a new turn if its target
      // has already completed or been replaced.
      yield* requireExactLiveSteerTarget();
      // A sendTurn while a prompt is in flight is a steer: the agent folds
      // the new prompt into the ongoing work, so the active turn id is
      // reused instead of opening a new turn.
      const steeringTurnId =
        input.liveSteerTarget?.activeTurnId ??
        (ctx.promptsInFlight > 0 ? ctx.activeTurnId : undefined);
      const turnId = steeringTurnId ?? TurnId.make(yield* randomUUIDv4);
      // Count this prompt immediately so a superseded in-flight prompt
      // resolving from here on does not settle the turn; the matching
      // decrement is the `ensuring` below.
      ctx.promptsInFlight += 1;

      return yield* executeCursorTurn(
        ctx,
        input,
        turnOptions,
        steeringTurnId,
        turnId,
        requireExactLiveSteerTarget,
      ).pipe(Effect.ensuring(finalizeCursorTurn(ctx, turnId)));
    },
  );

  const interruptTurn: CursorAdapterShape["interruptTurn"] = Effect.fn(
    "CursorAdapter.interruptTurn",
  )(function* (threadId) {
    const ctx = yield* requireSession(threadId);
    yield* settlePendingApprovalsAsCancelled(ctx.pendingApprovals);
    yield* settlePendingUserInputsAsEmptyAnswers(ctx.pendingUserInputs);
    yield* Effect.ignore(
      ctx.acp.cancel.pipe(
        Effect.mapError((error) =>
          mapAcpToAdapterError(PROVIDER, threadId, "session/cancel", error),
        ),
      ),
    );
  });

  const respondToRequest: CursorAdapterShape["respondToRequest"] = Effect.fn(
    "CursorAdapter.respondToRequest",
  )(function* (threadId, requestId, decision) {
    const ctx = yield* requireSession(threadId);
    const pending = ctx.pendingApprovals.get(requestId);
    if (!pending) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "session/request_permission",
        detail: `Unknown pending approval request: ${requestId}`,
      });
    }
    yield* Deferred.succeed(pending.decision, decision);
  });

  const respondToUserInput: CursorAdapterShape["respondToUserInput"] = Effect.fn(
    "CursorAdapter.respondToUserInput",
  )(function* (threadId, requestId, answers) {
    const ctx = yield* requireSession(threadId);
    const pending = ctx.pendingUserInputs.get(requestId);
    if (!pending) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "cursor/ask_question",
        detail: `Unknown pending user-input request: ${requestId}`,
      });
    }
    yield* Deferred.succeed(pending.answers, answers);
  });

  const readThread: CursorAdapterShape["readThread"] = Effect.fn("CursorAdapter.readThread")(
    function* (threadId) {
      const ctx = yield* requireSession(threadId);
      return { threadId, turns: ctx.turns };
    },
  );

  const rollbackThread: CursorAdapterShape["rollbackThread"] = Effect.fn(
    "CursorAdapter.rollbackThread",
  )(function* (threadId, numTurns) {
    yield* requireSession(threadId);
    if (!Number.isInteger(numTurns) || numTurns < 1) {
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: "rollbackThread",
        issue: "numTurns must be an integer >= 1.",
      });
    }
    return yield* new ProviderAdapterRequestError({
      provider: PROVIDER,
      method: "thread/rollback",
      detail: "Cursor ACP sessions do not support provider-side rollback.",
    });
  });

  const stopSessionBody = Effect.fn("CursorAdapter.stopSession")(function* (threadId: ThreadId) {
    const ctx = yield* requireSession(threadId);
    yield* stopSessionInternal(ctx);
  });

  const stopSession: CursorAdapterShape["stopSession"] = (threadId) =>
    withThreadLock(threadId, stopSessionBody(threadId));

  const listSessions: CursorAdapterShape["listSessions"] = () =>
    Effect.sync(() => Array.from(sessions.values(), (c) => ({ ...c.session })));

  const hasSession: CursorAdapterShape["hasSession"] = (threadId) =>
    Effect.sync(() => {
      const c = sessions.get(threadId);
      return c !== undefined && !c.stopped;
    });

  const clearIdleThreadLocks = SynchronizedRef.update(threadLocksRef, (current) => {
    let changed = false;
    const next = new Map(current);
    for (const [threadId, entry] of current) {
      if (entry.waiters <= 0) {
        next.delete(threadId);
        changed = true;
      }
    }
    return changed ? next : current;
  });

  const stopAll: CursorAdapterShape["stopAll"] = () =>
    Effect.forEach(sessions.values(), stopSessionInternal, { discard: true }).pipe(
      Effect.ensuring(clearIdleThreadLocks),
    );

  yield* Effect.addFinalizer(() =>
    Effect.forEach(sessions.values(), stopSessionInternal, { discard: true }).pipe(
      Effect.catch((cause) =>
        Effect.logError("Failed to emit Cursor session shutdown event.", { cause }),
      ),
      Effect.tap(() => clearIdleThreadLocks),
      Effect.tap(() => PubSub.shutdown(runtimeEventPubSub)),
      Effect.tap(() => managedNativeEventLogger?.close() ?? Effect.void),
    ),
  );

  const streamEvents = Stream.fromPubSub(runtimeEventPubSub);

  return {
    provider: PROVIDER,
    capabilities: { sessionModelSwitch: "in-session", threadRollback: false },
    startSession,
    sendTurn,
    interruptTurn,
    readThread,
    rollbackThread,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    stopAll,
    streamEvents,
  } satisfies CursorAdapterShape;
});
