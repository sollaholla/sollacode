/**
 * Shared types, constants, pure helpers, scoped runtime state, per-thread
 * locking, prompt settlement, and session teardown for the Grok ACP adapter.
 *
 * @module grokAdapter/sessionRuntime
 */
import {
  type ApprovalRequestId,
  EventId,
  type GrokSettings,
  type ProviderApprovalDecision,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInteractionMode,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderUserInputAnswers,
  RuntimeTaskId,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import type * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";

import { ServerConfig } from "../../../config.ts";
import { ProviderAdapterRequestError, ProviderAdapterSessionNotFoundError } from "../../Errors.ts";
import { makeAcpPlanUpdatedEvent } from "../../acp/AcpCoreRuntimeEvents.ts";
import { makeAcpNativeLoggerFactory } from "../../acp/AcpNativeLogging.ts";
import type * as AcpSessionRuntime from "../../acp/AcpSessionRuntime.ts";
import { parseGrokBackgroundTaskNotification } from "../../acp/GrokBackgroundTasks.ts";
import {
  GROK_BILLING_METHOD,
  GROK_SESSION_INFO_METHOD,
  grokTokenUsageFromSessionInfo,
} from "../../acp/GrokUsage.ts";
import {
  promptResponseHasMissingXAiStopReason,
  type XAiQueueChangedNotification,
} from "../../acp/XAiAcpExtension.ts";
import { type makeProposedPlanBlockTracker } from "../../proposedPlanBlocks.ts";
import { type EventNdjsonLogger, makeEventNdjsonLogger } from "../EventNdjsonLogger.ts";

const encodeUnknownJsonStringExit = Schema.encodeUnknownExit(Schema.UnknownFromJsonString);

export const PROVIDER = ProviderDriverKind.make("grok");
export const GROK_RESUME_VERSION = 1 as const;

/**
 * Once ACP accepts a prompt, local state reconciliation must not turn that
 * delivery into a retry. Interruptions still propagate so shutdown and an
 * explicit stop retain their cancellation semantics.
 */
export function preserveAcceptedGrokTurn<A, E, R>(
  finalization: Effect.Effect<A, E, R>,
  fallback: A,
  diagnostics: { readonly threadId: ThreadId; readonly turnId: TurnId },
): Effect.Effect<A, E, R> {
  return finalization.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.logWarning("grok.sendTurn.finalization-failed-after-acceptance", {
            ...diagnostics,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(fallback)),
    ),
  );
}

export function encodeJsonStringForDiagnostics(input: unknown): string | undefined {
  const result = encodeUnknownJsonStringExit(input);
  return Exit.isSuccess(result) ? result.value : undefined;
}

export interface GrokAdapterLiveOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
  readonly instanceId?: ProviderInstanceId;
  /** Test seam for holding an inbound queue snapshot before it mutates adapter state. */
  readonly beforeQueueSnapshotCommit?: (
    notification: XAiQueueChangedNotification,
  ) => Effect.Effect<void>;
}

export interface PendingApproval {
  readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
}

export type PendingUserInputResolution =
  | { readonly _tag: "answered"; readonly answers: ProviderUserInputAnswers }
  | { readonly _tag: "cancelled" };

export interface PendingUserInput {
  readonly resolution: Deferred.Deferred<PendingUserInputResolution>;
}

export interface PendingMessageDelivery {
  readonly turnId: TurnId;
  /** Survives session teardown so a cancelled prompt cannot be falsely accepted. */
  readonly consumed: Ref.Ref<boolean>;
}

export interface GrokSessionContext {
  readonly threadId: ThreadId;
  readonly acpSessionId: string;
  session: ProviderSession;
  readonly scope: Scope.Closeable;
  readonly acp: AcpSessionRuntime.AcpSessionRuntime["Service"];
  notificationFiber: Fiber.Fiber<void, never> | undefined;
  readonly pendingApprovals: Map<ApprovalRequestId, PendingApproval>;
  readonly pendingUserInputs: Map<ApprovalRequestId, PendingUserInput>;
  turns: Array<{ id: TurnId; items: Array<unknown> }>;
  lastPlanFingerprint: string | undefined;
  activeTurnId: TurnId | undefined;
  /** Turns already interrupted; late prompt RPCs must not resurrect them. */
  interruptedTurnIds: Set<TurnId>;
  /** Number of sendTurn prompts currently in flight or being prepared.
   * >0 means a turn is actively running, so a new sendTurn is a steer that
   * continues it, and only the last remaining prompt settles the turn. */
  promptsInFlight: number;
  /** Messages admitted to Grok's native queue but not yet receipted to T3. */
  pendingMessageDeliveries: Map<string, PendingMessageDelivery>;
  /** Latest native queue versions, used by Grok's compare-and-promote operation. */
  queuedPromptVersions: Map<string, number>;
  /** Running native prompt from the latest authoritative queue snapshot. */
  queueRunningPromptId: string | undefined;
  /** Queue rows already proven absent, retained for idempotent client retries. */
  confirmedQueuedPromotionIds: Set<string>;
  /** Targeted prompt admissions that terminated before Grok accepted the row. */
  failedQueuedPromptAdmissions: Map<string, string>;
  /** Rows with an emitted interject awaiting authoritative absence proof. */
  pendingQueuedPromotionInterjections: Set<string>;
  /** Monotonic local order for authoritative native queue snapshots. */
  queueSnapshotSequence: number;
  /** Completes whenever Grok publishes a fresh native queue snapshot. */
  queueChangedSignal: Deferred.Deferred<void>;
  currentModelId: string | undefined;
  /** Last reasoning effort applied via session/set_model metadata. */
  currentEffort: string | undefined;
  interactionMode: ProviderInteractionMode | undefined;
  /** Last collaboration/system instruction block delivered to this Grok session; re-sent only when it changes. */
  lastDeliveredCollaborationInstructions: string | undefined;
  /** The turn's `<proposed_plan>` blocks, read from its assistant text. */
  proposedPlanBlocks: ReturnType<typeof makeProposedPlanBlockTracker>;
  /** One "Thinking" activity per turn — Grok can emit thousands of thought chunks. */
  reasoningAnnounced: boolean;
  sessionSetupResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"];
  stopped: boolean;
  stopCompletion: Deferred.Deferred<void> | undefined;
  /** Dedupes task.started/task.completed if Grok emits both session/update and dedicated methods. */
  seenBackgroundTaskKeys: Set<string>;
}

export function settlePendingApprovalsAsCancelled(
  pendingApprovals: ReadonlyMap<ApprovalRequestId, PendingApproval>,
): Effect.Effect<void> {
  return Effect.forEach(
    Array.from(pendingApprovals.values()),
    (pending) => Deferred.succeed(pending.decision, "cancel").pipe(Effect.ignore),
    { discard: true },
  );
}

export function settlePendingUserInputsAsCancelled(
  pendingUserInputs: ReadonlyMap<ApprovalRequestId, PendingUserInput>,
): Effect.Effect<void> {
  return Effect.forEach(
    Array.from(pendingUserInputs.values()),
    (pending) => Deferred.succeed(pending.resolution, { _tag: "cancelled" }).pipe(Effect.ignore),
    { discard: true },
  );
}

export function appendPromptResultToTurn(
  ctx: GrokSessionContext,
  turnId: TurnId,
  promptParts: ReadonlyArray<EffectAcpSchema.ContentBlock>,
  result: EffectAcpSchema.PromptResponse,
): void {
  const existingTurnRecord = ctx.turns.find((turn) => turn.id === turnId);
  ctx.turns = existingTurnRecord
    ? ctx.turns.map((turn) =>
        turn.id === turnId
          ? { ...turn, items: [...turn.items, { prompt: promptParts, result }] }
          : turn,
      )
    : [...ctx.turns, { id: turnId, items: [{ prompt: promptParts, result }] }];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const resolveNotificationTurnId = (ctx: GrokSessionContext): TurnId | undefined =>
  ctx.activeTurnId;

export const resolveCallbackTurnId = (ctx: GrokSessionContext): TurnId | undefined =>
  ctx.activeTurnId;

export const resolveSessionCallbackTurnId = (
  sessions: ReadonlyMap<ThreadId, GrokSessionContext>,
  threadId: ThreadId,
): TurnId | undefined => {
  const ctx = sessions.get(threadId);
  return ctx ? resolveCallbackTurnId(ctx) : undefined;
};

export function parseGrokResume(raw: unknown): { sessionId: string; fork: boolean } | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.schemaVersion !== GROK_RESUME_VERSION) return undefined;
  if (typeof raw.sessionId !== "string" || !raw.sessionId.trim()) return undefined;
  return { sessionId: raw.sessionId.trim(), fork: raw.fork === true };
}

export function selectPermissionOptionId(
  request: EffectAcpSchema.RequestPermissionRequest,
  decision: Exclude<ProviderApprovalDecision, "cancel">,
): string | undefined {
  const kind =
    decision === "acceptForSession"
      ? "allow_always"
      : decision === "accept"
        ? "allow_once"
        : "reject_once";
  const option = request.options.find((entry) => entry.kind === kind);
  return option?.optionId.trim() || undefined;
}

export function selectAutoApprovedPermissionOption(
  request: EffectAcpSchema.RequestPermissionRequest,
): string | undefined {
  return (
    selectPermissionOptionId(request, "acceptForSession") ??
    selectPermissionOptionId(request, "accept")
  );
}

export function completedStopReasonFromPromptResponse(
  response: EffectAcpSchema.PromptResponse | undefined,
): EffectAcpSchema.StopReason | null {
  if (response === undefined || promptResponseHasMissingXAiStopReason(response)) {
    return null;
  }
  return response.stopReason;
}

export function grokPromptSettlementBelongsToContext(input: {
  readonly liveAcpSessionId: string;
  readonly expectedAcpSessionId: string;
  readonly liveActiveTurnId: TurnId | undefined;
  readonly liveSessionActiveTurnId: TurnId | undefined;
  readonly turnId: TurnId;
}): boolean {
  return (
    input.liveAcpSessionId === input.expectedAcpSessionId &&
    (input.liveActiveTurnId === input.turnId || input.liveSessionActiveTurnId === input.turnId)
  );
}

export const makeGrokAdapterRuntime = Effect.fnUntraced(function* (
  grokSettings: GrokSettings,
  options?: GrokAdapterLiveOptions,
) {
  const boundInstanceId = options?.instanceId ?? ProviderInstanceId.make("grok");
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverConfig = yield* Effect.service(ServerConfig);
  const crypto = yield* Crypto.Crypto;
  const nativeEventLogger =
    options?.nativeEventLogger ??
    (options?.nativeEventLogPath !== undefined
      ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, { stream: "native" })
      : undefined);
  const managedNativeEventLogger =
    options?.nativeEventLogger === undefined ? nativeEventLogger : undefined;
  const makeAcpNativeLoggers = yield* makeAcpNativeLoggerFactory();

  const sessions = new Map<ThreadId, GrokSessionContext>();
  // Session teardown must outlive an interrupted Stop caller. This dedicated
  // scope stays open until the adapter finalizer has awaited stopAll.
  const sessionTeardownScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(sessionTeardownScope, Exit.void));
  const threadLocksRef = yield* SynchronizedRef.make(new Map<string, Semaphore.Semaphore>());
  const runtimeEventPubSub = yield* PubSub.unbounded<ProviderRuntimeEvent>();

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const randomUUIDv4 = crypto.randomUUIDv4.pipe(
    Effect.mapError(
      (cause) =>
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "crypto/randomUUIDv4",
          detail: "Failed to generate Grok runtime identifier.",
          cause,
        }),
    ),
  );
  const nextEventId = Effect.map(randomUUIDv4, (id) => EventId.make(id));
  const makeEventStamp = () => Effect.all({ eventId: nextEventId, createdAt: nowIso });
  const mapAcpCallbackFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new EffectAcpErrors.AcpTransportError({
            detail: "Failed to process Grok ACP callback.",
            cause,
          }),
      ),
    );

  const offerRuntimeEvent = (event: ProviderRuntimeEvent) =>
    PubSub.publish(runtimeEventPubSub, event).pipe(Effect.asVoid);

  const requestGrokExt = (
    acp: AcpSessionRuntime.AcpSessionRuntime["Service"],
    method: string,
    payload: unknown = {},
  ) =>
    acp.request(method, payload).pipe(
      Effect.option,
      Effect.map((result) => (Option.isSome(result) ? result.value : undefined)),
    );

  const emitGrokAccountUsage = (
    acp: AcpSessionRuntime.AcpSessionRuntime["Service"],
    threadId: ThreadId,
    turnId?: TurnId,
  ) =>
    Effect.gen(function* () {
      const billing = yield* requestGrokExt(acp, GROK_BILLING_METHOD);
      if (billing === undefined) return;
      yield* offerRuntimeEvent({
        type: "account.rate-limits.updated",
        ...(yield* makeEventStamp()),
        provider: PROVIDER,
        threadId,
        ...(turnId !== undefined ? { turnId } : {}),
        ...(boundInstanceId ? { providerInstanceId: boundInstanceId } : {}),
        payload: { rateLimits: billing },
      });
    }).pipe(Effect.ignore);

  const emitGrokTokenUsage = (
    acp: AcpSessionRuntime.AcpSessionRuntime["Service"],
    threadId: ThreadId,
    acpSessionId: string,
    turnId?: TurnId,
  ) =>
    Effect.gen(function* () {
      const sessionInfo = yield* requestGrokExt(acp, GROK_SESSION_INFO_METHOD, {
        sessionId: acpSessionId,
      });
      const usage = grokTokenUsageFromSessionInfo(sessionInfo);
      if (!usage) return;
      yield* offerRuntimeEvent({
        type: "thread.token-usage.updated",
        ...(yield* makeEventStamp()),
        provider: PROVIDER,
        threadId,
        ...(turnId !== undefined ? { turnId } : {}),
        ...(boundInstanceId ? { providerInstanceId: boundInstanceId } : {}),
        payload: { usage },
      });
    }).pipe(Effect.ignore);

  const emitGrokBackgroundTaskFromNotification = (
    ctx: GrokSessionContext,
    method: string,
    params: unknown,
  ) =>
    Effect.gen(function* () {
      const parsed = parseGrokBackgroundTaskNotification(params, method);
      if (!parsed) return;
      const seenKey = `${parsed.kind}:${parsed.taskId}`;
      if (ctx.seenBackgroundTaskKeys.has(seenKey)) return;
      ctx.seenBackgroundTaskKeys.add(seenKey);
      const stamp = yield* makeEventStamp();
      const turnId = resolveNotificationTurnId(ctx);
      if (parsed.kind === "started") {
        yield* offerRuntimeEvent({
          type: "task.started",
          ...stamp,
          provider: PROVIDER,
          threadId: ctx.threadId,
          ...(turnId !== undefined ? { turnId } : {}),
          ...(boundInstanceId ? { providerInstanceId: boundInstanceId } : {}),
          payload: {
            taskId: RuntimeTaskId.make(parsed.taskId),
            ...(parsed.description ? { description: parsed.description } : {}),
            taskType: parsed.taskType,
          },
          raw: {
            source: "acp.grok.extension",
            method,
            payload: params,
          },
        });
        return;
      }
      yield* offerRuntimeEvent({
        type: "task.completed",
        ...stamp,
        provider: PROVIDER,
        threadId: ctx.threadId,
        ...(turnId !== undefined ? { turnId } : {}),
        ...(boundInstanceId ? { providerInstanceId: boundInstanceId } : {}),
        payload: {
          taskId: RuntimeTaskId.make(parsed.taskId),
          status: parsed.status,
          ...(parsed.summary ? { summary: parsed.summary } : {}),
        },
        raw: {
          source: "acp.grok.extension",
          method,
          payload: params,
        },
      });
    });

  const getThreadSemaphore = (threadId: string) =>
    SynchronizedRef.modifyEffect(threadLocksRef, (current) => {
      const existing: Option.Option<Semaphore.Semaphore> = Option.fromNullishOr(
        current.get(threadId),
      );
      return Option.match(existing, {
        onNone: () =>
          Semaphore.make(1).pipe(
            Effect.map((semaphore) => {
              const next = new Map(current);
              next.set(threadId, semaphore);
              return [semaphore, next] as const;
            }),
          ),
        onSome: (semaphore) => Effect.succeed([semaphore, current] as const),
      });
    });

  const withThreadLock = <A, E, R>(threadId: string, effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(getThreadSemaphore(threadId), (semaphore) => semaphore.withPermit(effect));

  const signalQueueOrLifecycleChange = (ctx: GrokSessionContext) =>
    Effect.gen(function* () {
      const nextSignal = yield* Deferred.make<void>();
      const previousSignal = ctx.queueChangedSignal;
      ctx.queueChangedSignal = nextSignal;
      yield* Deferred.succeed(previousSignal, undefined).pipe(Effect.asVoid);
    });

  const settlePromptInFlight = (
    threadId: ThreadId,
    turnId: TurnId,
    expectedAcpSessionId: string,
    settleOptions?: {
      readonly errorMessage?: string;
      readonly completedStopReason?: EffectAcpSchema.StopReason | null;
      readonly emitTurnCompletion?: boolean;
      /** Interrupt/cancel: drop every outstanding prompt slot and settle once. */
      readonly settleAllPrompts?: boolean;
    },
  ) =>
    Effect.gen(function* () {
      const liveCtx = sessions.get(threadId);
      if (!liveCtx) {
        return;
      }
      const settlementBelongsToLiveContext = grokPromptSettlementBelongsToContext({
        liveAcpSessionId: liveCtx.acpSessionId,
        expectedAcpSessionId,
        liveActiveTurnId: liveCtx.activeTurnId,
        liveSessionActiveTurnId: liveCtx.session.activeTurnId,
        turnId,
      });
      if (!settlementBelongsToLiveContext) {
        // interruptTurn already consumed every prompt slot for this turn. A
        // late prompt result must neither emit a second terminal event nor
        // consume a slot belonging to a newer turn on the same ACP session.
        if (liveCtx.acpSessionId !== expectedAcpSessionId) {
          return;
        }
        if (liveCtx.interruptedTurnIds.has(turnId)) {
          // Still collapse a zombie "running" session left behind when the
          // active turn id was cleared before status flipped to ready —
          // otherwise Stop leaves the UI queuing forever.
          if (
            settleOptions?.settleAllPrompts &&
            (liveCtx.session.status === "running" || liveCtx.session.status === "connecting") &&
            liveCtx.activeTurnId === undefined &&
            liveCtx.session.activeTurnId === undefined
          ) {
            liveCtx.promptsInFlight = 0;
            const updatedAt = yield* nowIso;
            const { activeTurnId: _activeTurnId, ...readySession } = liveCtx.session;
            liveCtx.session = {
              ...readySession,
              status: "ready",
              updatedAt,
            };
            yield* signalQueueOrLifecycleChange(liveCtx);
            if (
              settleOptions.emitTurnCompletion !== false &&
              settleOptions.completedStopReason !== undefined
            ) {
              yield* offerRuntimeEvent({
                type: "turn.completed",
                ...(yield* makeEventStamp()),
                provider: PROVIDER,
                threadId,
                turnId,
                payload: {
                  state:
                    settleOptions.completedStopReason === "cancelled" ? "cancelled" : "completed",
                  stopReason: settleOptions.completedStopReason ?? null,
                },
              });
            }
          }
          return;
        }
        if (settleOptions?.emitTurnCompletion !== false) {
          if (settleOptions?.errorMessage !== undefined) {
            yield* offerRuntimeEvent({
              type: "turn.completed",
              ...(yield* makeEventStamp()),
              provider: PROVIDER,
              threadId,
              turnId,
              payload: {
                state: "failed",
                errorMessage: settleOptions.errorMessage,
              },
            });
          } else if (settleOptions?.completedStopReason !== undefined) {
            yield* offerRuntimeEvent({
              type: "turn.completed",
              ...(yield* makeEventStamp()),
              provider: PROVIDER,
              threadId,
              turnId,
              payload: {
                state:
                  settleOptions.completedStopReason === "cancelled" ? "cancelled" : "completed",
                stopReason: settleOptions.completedStopReason ?? null,
              },
            });
          }
        }
        return;
      }
      let settleTurnId = turnId;
      if (settleOptions?.settleAllPrompts) {
        liveCtx.promptsInFlight = 0;
        if (liveCtx.activeTurnId !== turnId && liveCtx.session.activeTurnId !== turnId) {
          const fallbackTurnId = liveCtx.activeTurnId ?? liveCtx.session.activeTurnId;
          if (!fallbackTurnId) {
            if (liveCtx.session.status === "running" || liveCtx.session.status === "connecting") {
              const updatedAt = yield* nowIso;
              const { activeTurnId: _activeTurnId, ...readySession } = liveCtx.session;
              liveCtx.activeTurnId = undefined;
              liveCtx.session = {
                ...readySession,
                status: "ready",
                updatedAt,
              };
              yield* signalQueueOrLifecycleChange(liveCtx);
            }
            return;
          }
          settleTurnId = fallbackTurnId;
        }
      } else {
        const remainingPrompts = Math.max(0, liveCtx.promptsInFlight - 1);
        if (
          remainingPrompts > 0 ||
          liveCtx.activeTurnId !== settleTurnId ||
          liveCtx.session.activeTurnId !== settleTurnId
        ) {
          liveCtx.promptsInFlight = remainingPrompts;
          return;
        }
        liveCtx.promptsInFlight = remainingPrompts;
      }
      const updatedAt = yield* nowIso;
      const canEmitTurnCompletion =
        liveCtx.session.status === "running" || liveCtx.session.status === "connecting";
      const shouldEmitFailedTurn =
        settleOptions?.errorMessage !== undefined && canEmitTurnCompletion;
      const shouldEmitCompletedTurn =
        settleOptions?.completedStopReason !== undefined && canEmitTurnCompletion;
      const { activeTurnId: _activeTurnId, ...readySession } = liveCtx.session;
      liveCtx.activeTurnId = undefined;
      liveCtx.session = {
        ...readySession,
        status: "ready",
        updatedAt,
      };
      yield* signalQueueOrLifecycleChange(liveCtx);
      if (settleOptions?.emitTurnCompletion === false) {
        return;
      }
      if (shouldEmitFailedTurn) {
        yield* offerRuntimeEvent({
          type: "turn.completed",
          ...(yield* makeEventStamp()),
          provider: PROVIDER,
          threadId,
          turnId: settleTurnId,
          payload: {
            state: "failed",
            errorMessage: settleOptions.errorMessage,
          },
        });
      } else if (shouldEmitCompletedTurn) {
        yield* offerRuntimeEvent({
          type: "turn.completed",
          ...(yield* makeEventStamp()),
          provider: PROVIDER,
          threadId,
          turnId: settleTurnId,
          payload: {
            state: settleOptions.completedStopReason === "cancelled" ? "cancelled" : "completed",
            stopReason: settleOptions.completedStopReason ?? null,
          },
        });
      }
    });

  const logNative = (threadId: ThreadId, method: string, payload: unknown) =>
    Effect.gen(function* () {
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
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to write native Grok notification log.", {
          cause,
          threadId,
          method,
        }),
      ),
    );

  const emitPlanUpdate = (
    ctx: GrokSessionContext,
    turnId: TurnId | undefined,
    stamp: { readonly eventId: EventId; readonly createdAt: string },
    payload: {
      readonly explanation?: string | null;
      readonly plan: ReadonlyArray<{
        readonly step: string;
        readonly status: "pending" | "inProgress" | "completed";
      }>;
    },
    rawPayload: unknown,
    method: string,
  ) =>
    Effect.gen(function* () {
      const fingerprint = `${turnId ?? "no-turn"}:${encodeJsonStringForDiagnostics(payload) ?? "[unserializable payload]"}`;
      if (ctx.lastPlanFingerprint === fingerprint) {
        return;
      }
      ctx.lastPlanFingerprint = fingerprint;
      yield* offerRuntimeEvent(
        makeAcpPlanUpdatedEvent({
          stamp,
          provider: PROVIDER,
          threadId: ctx.threadId,
          turnId,
          payload,
          source: "acp.jsonrpc",
          method,
          rawPayload,
        }),
      );
    });

  const requireSession = (
    threadId: ThreadId,
  ): Effect.Effect<GrokSessionContext, ProviderAdapterSessionNotFoundError> => {
    const ctx = sessions.get(threadId);
    if (!ctx || ctx.stopped) {
      return Effect.fail(new ProviderAdapterSessionNotFoundError({ provider: PROVIDER, threadId }));
    }
    return Effect.succeed(ctx);
  };

  const stopSessionInternal = (ctx: GrokSessionContext) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const teardown = yield* Effect.sync(() => {
          if (ctx.stopCompletion !== undefined) {
            return { completion: ctx.stopCompletion, shouldStart: false } as const;
          }
          const completion = Deferred.makeUnsafe<void>();
          // This update is atomic, before the first yield: concurrent callers
          // all await the same teardown instead of returning early from a
          // half-stopped context.
          ctx.stopped = true;
          ctx.stopCompletion = completion;
          return { completion, shouldStart: true } as const;
        });
        if (teardown.shouldStart) {
          // Grok can acknowledge an interject long after it was dispatched.
          // Teardown, not a short wall-clock timeout, is the failure boundary.
          yield* signalQueueOrLifecycleChange(ctx);
          yield* Effect.gen(function* () {
            yield* settlePendingApprovalsAsCancelled(ctx.pendingApprovals);
            yield* settlePendingUserInputsAsCancelled(ctx.pendingUserInputs);
            // `session/close` is the ACP-owned whole-session stop. When Grok
            // advertises it, the protocol requires all ongoing session work
            // to be cancelled, including tool shells in their own PGIDs.
            yield* ctx.acp.closeSession.pipe(Effect.timeout("2 seconds"), Effect.ignore);
            // Closing the protocol layers alone can wait behind their streams.
            // Kill the detached provider process group first so teardown is
            // bounded even when Grok or one of its children ignores SIGTERM.
            yield* ctx.acp.shutdown;
            if (ctx.notificationFiber) {
              yield* Fiber.interrupt(ctx.notificationFiber);
            }
            yield* Effect.ignore(Scope.close(ctx.scope, Exit.void));
            if (sessions.get(ctx.threadId) === ctx) {
              sessions.delete(ctx.threadId);
            }
            yield* offerRuntimeEvent({
              type: "session.exited",
              ...(yield* makeEventStamp()),
              provider: PROVIDER,
              threadId: ctx.threadId,
              payload: { exitKind: "graceful" },
            });
          }).pipe(
            Effect.ensuring(Deferred.succeed(teardown.completion, undefined)),
            Effect.interruptible,
            Effect.forkIn(sessionTeardownScope),
          );
        }
        // Publishing `stopCompletion` and starting its teardown fiber are one
        // uninterruptible handoff. Only the caller's wait is interruptible;
        // otherwise a Stop cancelled between those steps strands every later
        // Stop/restart on a Deferred no fiber can complete.
        yield* restore(Deferred.await(teardown.completion));
      }),
    );

  return {
    grokSettings,
    options,
    boundInstanceId,
    fileSystem,
    path,
    childProcessSpawner,
    serverConfig,
    crypto,
    nativeEventLogger,
    managedNativeEventLogger,
    makeAcpNativeLoggers,
    sessions,
    runtimeEventPubSub,
    nowIso,
    randomUUIDv4,
    makeEventStamp,
    mapAcpCallbackFailure,
    offerRuntimeEvent,
    emitGrokAccountUsage,
    emitGrokTokenUsage,
    emitGrokBackgroundTaskFromNotification,
    withThreadLock,
    signalQueueOrLifecycleChange,
    settlePromptInFlight,
    logNative,
    emitPlanUpdate,
    requireSession,
    stopSessionInternal,
  };
});

export type GrokAdapterRuntime = Effect.Success<ReturnType<typeof makeGrokAdapterRuntime>>;
