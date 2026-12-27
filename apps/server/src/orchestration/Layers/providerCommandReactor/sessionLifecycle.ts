import { isSharedCursor } from "../../../provider/Layers/sharedConversationProtocol.ts";
import {
  getProviderOrchestrationCapabilities,
  isSessionProcessOwnedBackgroundTask,
} from "../../../provider/providerCapabilities.ts";
import {
  ModelSelection,
  ProviderDriverKind,
  type ProviderInstanceId,
  ThreadId,
  type ProviderSession,
  type TurnId,
  RuntimeTaskId,
} from "@t3tools/contracts";
import { sessionNeedsProviderReset } from "@t3tools/shared/agentMode";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";

import { resolveThreadWorkspaceCwd } from "../../../checkpointing/Utils.ts";
import { ProviderAdapterRequestError, ProviderValidationError } from "../../../provider/Errors.ts";
import { outstandingBackgroundTasks } from "../../agentModeContinuation.ts";
import {
  isProviderDriverKind,
  mapProviderSessionStatusToOrchestrationStatus,
  providerErrorLabel,
  providerErrorLabelFromInstanceHint,
  isLocalProviderResumeTimeout,
} from "../ProviderCommandReactor.logic.ts";
import type {
  ProviderCommandReactorBase,
  ProviderCommandReactorLiveOptions,
} from "./reactorBase.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export function makeSessionLifecycle(
  base: ProviderCommandReactorBase,
  options?: ProviderCommandReactorLiveOptions,
) {
  const {
    orchestrationEngine,
    providerService,
    providerSessionDirectory,
    threadWorkScheduler,
    serverSettingsService,
    serverCommandId,
    serverEventId,
    threadModelSelections,
    awaitPendingFork,
    providerSessionModelSelections,
    setThreadSession,
    resolveProject,
    resolveThread,
    checkModelPolicy,
  } = base;

  /**
   * The thread's durable resume cursor when `targetInstanceId` reads the same
   * native sessions as the instance that wrote it, so moving between them
   * (a second Claude login) continues the conversation instead of handing
   * off a digest.
   */
  const resumeCursorAcrossInstances = Effect.fn("resumeCursorAcrossInstances")(
    function* (threadId: ThreadId, targetInstanceId: ProviderInstanceId) {
      const binding = Option.getOrUndefined(yield* providerSessionDirectory.getBinding(threadId));
      const sourceInstanceId = binding?.providerInstanceId;
      if (
        binding === undefined ||
        sourceInstanceId === undefined ||
        sourceInstanceId === targetInstanceId ||
        binding.resumeCursor === null ||
        binding.resumeCursor === undefined
      ) {
        return undefined;
      }
      const [source, target] = yield* Effect.all([
        providerService.getInstanceInfo(sourceInstanceId),
        providerService.getInstanceInfo(targetInstanceId),
      ]);
      return source.continuationIdentity.resumesAcrossInstances === true &&
        source.continuationIdentity.continuationKey === target.continuationIdentity.continuationKey
        ? binding.resumeCursor
        : undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /**
   * What a handoff says about the instance a thread last ran on. A removed
   * instance (a deleted Claude login) no longer resolves, yet the thread must
   * still move to the one the person picked, so the session's own record of
   * its driver stands in.
   */
  const previousInstanceInfo = (
    instanceId: ProviderInstanceId,
    sessionProviderName: string | null | undefined,
    fallbackDriver: ProviderDriverKind,
  ) =>
    providerService.getInstanceInfo(instanceId).pipe(
      Effect.map((info) => ({ driverKind: info.driverKind, displayName: info.displayName })),
      Effect.orElseSucceed(() => ({
        driverKind: isProviderDriverKind(sessionProviderName)
          ? sessionProviderName
          : fallbackDriver,
        displayName: undefined,
      })),
    );

  const appendTaskStoppedActivity = (input: {
    readonly threadId: ThreadId;
    readonly taskId: RuntimeTaskId;
    readonly createdAt: string;
    /** Why the row settled, when no runtime carried the kill out. */
    readonly detail?: string | undefined;
  }) =>
    Effect.all({
      commandId: serverCommandId("provider-task-stopped"),
      eventId: serverEventId(),
    }).pipe(
      Effect.flatMap(({ commandId, eventId }) =>
        orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId,
          threadId: input.threadId,
          activity: {
            id: eventId,
            tone: "info",
            kind: "task.completed",
            summary: "Task stopped",
            payload: {
              taskId: input.taskId,
              status: "stopped",
              summary: input.detail ?? "Stopped by the user",
            },
            turnId: null,
            createdAt: input.createdAt,
          },
          createdAt: input.createdAt,
        }),
      ),
    );

  const settleOwnedBackgroundTasks = Effect.fn("settleOwnedBackgroundTasks")(function* (
    threadId: ThreadId,
    tasks: ReturnType<typeof outstandingBackgroundTasks>,
  ) {
    if (tasks.length === 0) return;
    const after = yield* resolveThread(threadId, { includeArchived: true });
    const stillOpen = new Map(
      outstandingBackgroundTasks(after?.activities ?? []).map((task) => [task.taskId, task]),
    );
    const createdAt = yield* nowIso;
    for (const task of tasks) {
      // A task id can be reused by a resumed child. Only settle the lifecycle
      // observed before shutdown, and leave already completed rows alone.
      if (stillOpen.get(task.taskId)?.startedAt !== task.startedAt) continue;
      yield* appendTaskStoppedActivity({
        threadId,
        taskId: RuntimeTaskId.make(task.taskId),
        createdAt,
        detail: "The provider runtime that owned this task stopped.",
      });
    }
  });

  /** Ends session-process-owned child task projections only after their owning process has stopped. */
  const stopProviderSession = Effect.fn("stopProviderSession")(function* (
    input: Parameters<typeof providerService.stopSession>[0],
  ) {
    const before = yield* resolveThread(input.threadId, { includeArchived: true });
    const openTasks = outstandingBackgroundTasks(before?.activities ?? []);
    // Other providers can own remote or detached work. Their adapters must
    // report task completion themselves; closing a local handle is no proof.
    const owner =
      openTasks.length === 0
        ? undefined
        : (yield* providerService.listSessions().pipe(Effect.orElseSucceed(() => []))).find(
            (session) =>
              session.threadId === input.threadId &&
              getProviderOrchestrationCapabilities(session.provider)
                .tracksRestartedSessionIdentity &&
              session.status !== "closed" &&
              (input.expectedSession === undefined ||
                (session.providerInstanceId === input.expectedSession.providerInstanceId &&
                  session.createdAt === input.expectedSession.createdAt)),
          );
    const tasks =
      owner === undefined
        ? []
        : openTasks.filter((task) =>
            isSessionProcessOwnedBackgroundTask(owner.provider, task.taskId),
          );
    yield* providerService.stopSession(input);
    if (owner === undefined || tasks.length === 0) return;
    // A conditional stop can succeed without stopping anything when a newer
    // session took ownership. Never close that replacement's task rows.
    const remaining = yield* providerService.listSessions();
    if (
      remaining.some(
        (session) => session.threadId === input.threadId && session.status !== "closed",
      )
    ) {
      return;
    }
    yield* settleOwnedBackgroundTasks(input.threadId, tasks);
  });

  const ensureSessionForThread = Effect.fn("ensureSessionForThread")(function* (
    threadId: ThreadId,
    createdAt: string,
    options?: {
      readonly modelSelection?: ModelSelection;
      readonly assigned?: ModelSelection;
      readonly pendingTurnStart?: boolean;
      readonly recoverResumeTimeout?: boolean;
    },
  ) {
    yield* awaitPendingFork(threadId);
    const thread = yield* resolveThread(threadId);
    if (!thread) {
      return yield* Effect.die(new Error(`Thread '${threadId}' was not found in read model.`));
    }

    const { chatMode, autoCompactionThresholdPercentage, claudeTokenOptimizerEnabled } =
      yield* serverSettingsService.getSettings;
    const sharedMode = chatMode === "shared-backend";
    const desiredRuntimeMode = sharedMode ? "full-access" : thread.runtimeMode;
    const requestedModelSelection = options?.modelSelection;
    const resolveActiveSession = (threadId: ThreadId) =>
      providerService
        .listSessions()
        .pipe(Effect.map((sessions) => sessions.find((session) => session.threadId === threadId)));

    const activeSession = yield* resolveActiveSession(threadId);
    const backendChanged =
      !!activeSession && isSharedCursor(activeSession.resumeCursor) !== sharedMode;
    const resetTrippedProvider = sessionNeedsProviderReset(thread.session);
    const activeThreadSession =
      thread.session !== null &&
      thread.session.status !== "stopped" &&
      !resetTrippedProvider &&
      activeSession
        ? thread.session
        : null;
    if (
      activeThreadSession !== null &&
      activeSession !== undefined &&
      (activeThreadSession.providerInstanceId === undefined ||
        activeSession.providerInstanceId === undefined)
    ) {
      return yield* new ProviderValidationError({
        operation: "thread.turn.start",
        issue: `Thread '${threadId}' has an active provider session without a provider instance id.`,
      });
    }
    const currentInstanceId =
      activeThreadSession !== null &&
      activeSession !== undefined &&
      activeSession.providerInstanceId !== undefined
        ? activeSession.providerInstanceId
        : (thread.session?.providerInstanceId ??
          threadModelSelections.get(threadId)?.instanceId ??
          thread.modelSelection.instanceId);
    const desiredModelSelection = requestedModelSelection ?? thread.modelSelection;
    yield* checkModelPolicy(threadId, desiredModelSelection);
    const desiredInstanceId = desiredModelSelection.instanceId;
    const currentInstanceKnown = yield* providerService.getInstanceInfo(currentInstanceId).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!currentInstanceKnown) {
      // The instance this thread last ran on was removed (a deleted Claude
      // login) and nothing runs on it any more: the person's new pick
      // decides. One still holding a live session is a real fault.
      if (activeSession !== undefined || currentInstanceId === desiredInstanceId) {
        return yield* new ProviderAdapterRequestError({
          provider: providerErrorLabelFromInstanceHint({
            instanceId: String(currentInstanceId),
            modelSelectionInstanceId: String(thread.modelSelection.instanceId),
            sessionProvider: thread.session?.providerName ?? undefined,
          }),
          method: "thread.turn.start",
          detail: `Thread '${threadId}' references unknown provider instance '${currentInstanceId}'. The instance is not configured in this build.`,
        });
      }
      yield* Effect.logInfo("provider command reactor previous instance removed", {
        threadId,
        previousInstanceId: currentInstanceId,
        desiredInstanceId,
      });
    }
    const desiredInfo = yield* providerService.getInstanceInfo(desiredInstanceId).pipe(
      Effect.mapError(
        () =>
          new ProviderAdapterRequestError({
            provider: providerErrorLabelFromInstanceHint({
              instanceId: String(desiredModelSelection.instanceId),
            }),
            method: "thread.turn.start",
            detail: `Requested provider instance '${desiredInstanceId}' is not configured in this build.`,
          }),
      ),
    );
    const desiredDriverKind = desiredInfo.driverKind;
    if (!isProviderDriverKind(desiredDriverKind)) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(String(desiredDriverKind)),
        method: "thread.turn.start",
        detail: `Requested provider instance '${desiredInstanceId}' uses unknown provider driver '${desiredDriverKind}'. The driver is not installed in this build.`,
      });
    }
    const preferredProvider: ProviderDriverKind = desiredDriverKind;
    // Every restart reason has to be known HERE, not only where the restart
    // happens further down: this is the last point at which the outgoing
    // turn can still be stopped. When the two disagree the session is
    // replaced underneath a turn that is still running, and the new
    // startSession waits on a lifecycle lane the old one never releases --
    // the switch simply hangs. Reported 2026-09-02: "model switching ...
    // sometimes hangs ... especially when you're trying to get work done or
    // running against usage limits", which is exactly when a model is
    // changed on the SAME provider instance, the case the instance-only
    // guard here used to miss.
    const sessionModelSwitchMode = (yield* providerService.getCapabilities(desiredInstanceId))
      .sessionModelSwitch;
    const activeModel = activeSession?.model ?? thread.modelSelection.model;
    const restartsSessionForModel =
      requestedModelSelection !== undefined &&
      (requestedModelSelection.instanceId !== currentInstanceId ||
        (requestedModelSelection.model !== activeModel &&
          sessionModelSwitchMode === "unsupported") ||
        ((sharedMode ||
          getProviderOrchestrationCapabilities(preferredProvider)
            .restartsSessionOnModelSelectionChange) &&
          !Equal.equals(
            providerSessionModelSelections.get(threadId)?.selection,
            requestedModelSelection,
          )));
    const switchingProviderDuringActiveTurn =
      activeThreadSession !== null &&
      (restartsSessionForModel || backendChanged) &&
      activeThreadSession.activeTurnId !== null;
    if (switchingProviderDuringActiveTurn) {
      // A provider change is an explicit handoff, not a validation error. Stop
      // the source turn before rebinding the shared thread id so stale output
      // cannot continue racing the replacement provider. Claude's cooperative
      // interrupt can leave the session running; close it like user Stop.
      yield* providerService
        .interruptTurn({
          threadId,
          ...(activeThreadSession.activeTurnId !== null
            ? { turnId: activeThreadSession.activeTurnId }
            : {}),
        })
        .pipe(
          Effect.timeout("2 seconds"),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            return Effect.logWarning("provider.session-handoff.interrupt-failed", {
              threadId,
              cause: Cause.pretty(cause),
            });
          }),
        );
      yield* stopProviderSession({ threadId }).pipe(
        Effect.timeout("10 seconds"),
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          return Effect.logWarning("provider.session-handoff.stop-failed", {
            threadId,
            cause: Cause.pretty(cause),
          });
        }),
      );
    }
    const project = yield* resolveProject(thread.projectId);
    const effectiveCwd = resolveThreadWorkspaceCwd({
      thread,
      projects: project ? [project] : [],
    });

    const startProviderSession = Effect.fn("startProviderSession")(function* (input?: {
      readonly resumeCursor?: unknown;
      readonly provider?: ProviderDriverKind;
    }) {
      if (options?.pendingTurnStart === true && thread.session?.status !== "running") {
        yield* setThreadSession({
          threadId,
          session: {
            threadId,
            status: "starting",
            providerName: activeSession?.provider ?? preferredProvider,
            providerInstanceId: activeSession?.providerInstanceId ?? desiredInstanceId,
            runtimeMode: desiredRuntimeMode,
            activeTurnId: null,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        });
      }
      return yield* providerService.startSession(
        threadId,
        {
          threadId,
          ...(preferredProvider ? { provider: preferredProvider } : {}),
          providerInstanceId: desiredInstanceId,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          modelSelection: desiredModelSelection,
          ...(input?.resumeCursor !== undefined ? { resumeCursor: input.resumeCursor } : {}),
          autoCompactionThresholdPercentage,
          tokenOptimizerEnabled: claudeTokenOptimizerEnabled,
          runtimeMode: desiredRuntimeMode,
        },
        {
          // ensureSessionForThread already inspected the current session. If a
          // matching replacement appears while ProviderService waits for the
          // lifecycle lane, another restart won the race and must be adopted.
          reuseMatchingSession: !backendChanged && input?.resumeCursor !== null,
        },
      );
    });

    const startProviderSessionWithResumeFallback = Effect.fnUntraced(function* (input?: {
      readonly resumeCursor?: unknown;
    }) {
      const resumed = yield* Effect.exit(startProviderSession(input));
      if (resumed._tag === "Success") {
        return resumed.value;
      }
      if (
        options?.recoverResumeTimeout !== true ||
        !getProviderOrchestrationCapabilities(preferredProvider).recoversLocalResumeTimeout ||
        !isLocalProviderResumeTimeout(resumed.cause)
      ) {
        return yield* Effect.failCause(resumed.cause);
      }

      yield* Effect.logWarning(
        "provider native resume timed out; starting a bounded-context replacement session",
        {
          threadId,
          providerInstanceId: desiredInstanceId,
          cause: Cause.pretty(resumed.cause),
        },
      );
      return yield* startProviderSession({ resumeCursor: null });
    });

    const bindSessionToThread = (session: ProviderSession) =>
      Effect.gen(function* () {
        if (session.providerInstanceId === undefined) {
          return yield* new ProviderAdapterRequestError({
            provider: providerErrorLabel(session.provider),
            method: "thread.turn.start",
            detail: `Provider session '${session.threadId}' started without a provider instance id.`,
          });
        }
        providerSessionModelSelections.set(threadId, {
          selection: desiredModelSelection,
          assigned: options?.assigned ?? desiredModelSelection,
        });
        yield* setThreadSession({
          threadId,
          session: {
            threadId,
            status: mapProviderSessionStatusToOrchestrationStatus(session.status),
            providerName: session.provider,
            providerInstanceId: session.providerInstanceId,
            runtimeMode: desiredRuntimeMode,
            // Provider turn ids are not orchestration turn ids.
            activeTurnId: null,
            lastError: session.lastError ?? null,
            updatedAt: session.updatedAt,
          },
          createdAt,
        });
      });

    const existingSessionThreadId =
      thread.session &&
      thread.session.status !== "stopped" &&
      !resetTrippedProvider &&
      activeSession
        ? thread.id
        : null;
    if (resetTrippedProvider && activeSession) {
      // The process is still alive and has already said it will not accept
      // another turn. Reusing it is why dismissing the banner is futile —
      // the next send hits the same breaker. Kill it so startSession below
      // is a real restart.
      yield* stopProviderSession({ threadId }).pipe(Effect.ignore);
    }
    if (existingSessionThreadId) {
      const runtimeModeChanged = desiredRuntimeMode !== activeSession?.runtimeMode;
      const cwdChanged = effectiveCwd !== activeSession?.cwd;
      const sessionModelSwitch = sessionModelSwitchMode;
      const modelChanged =
        requestedModelSelection !== undefined &&
        requestedModelSelection.model !== activeSession?.model;
      const instanceChanged =
        requestedModelSelection !== undefined &&
        activeSession?.providerInstanceId !== requestedModelSelection.instanceId;
      const shouldRestartForModelChange = modelChanged && sessionModelSwitch === "unsupported";
      const previousModelSelection = providerSessionModelSelections.get(threadId)?.selection;
      const shouldRestartForModelSelectionChange =
        (sharedMode ||
          getProviderOrchestrationCapabilities(preferredProvider)
            .restartsSessionOnModelSelectionChange) &&
        requestedModelSelection !== undefined &&
        !Equal.equals(previousModelSelection, requestedModelSelection);

      if (
        !backendChanged &&
        !runtimeModeChanged &&
        !cwdChanged &&
        !instanceChanged &&
        !shouldRestartForModelChange &&
        !shouldRestartForModelSelectionChange
      ) {
        return {
          threadId: existingSessionThreadId,
          pendingContextRecovery: activeSession?.pendingContextRecovery,
        };
      }

      const resumeCursor = instanceChanged
        ? yield* resumeCursorAcrossInstances(threadId, desiredInstanceId)
        : shouldRestartForModelChange
          ? undefined
          : (activeSession?.resumeCursor ?? undefined);
      yield* Effect.logInfo("provider command reactor restarting provider session", {
        threadId,
        existingSessionThreadId,
        currentProvider: activeSession?.provider,
        currentInstanceId,
        desiredInstanceId,
        desiredProvider: desiredModelSelection.instanceId,
        currentRuntimeMode: thread.session?.runtimeMode,
        desiredRuntimeMode,
        runtimeModeChanged,
        previousCwd: activeSession?.cwd,
        desiredCwd: effectiveCwd,
        cwdChanged,
        modelChanged,
        instanceChanged,
        shouldRestartForModelChange,
        shouldRestartForModelSelectionChange,
        hasResumeCursor: resumeCursor !== undefined,
      });
      const restartedSession = yield* startProviderSessionWithResumeFallback(
        resumeCursor !== undefined ? { resumeCursor } : undefined,
      );
      if (
        getProviderOrchestrationCapabilities(activeSession?.provider)
          .tracksRestartedSessionIdentity &&
        (restartedSession.createdAt !== activeSession?.createdAt ||
          restartedSession.providerInstanceId !== activeSession?.providerInstanceId)
      ) {
        // startSession preserves the old owner when preparing its replacement
        // fails. Only the successful, different generation ends its children.
        yield* settleOwnedBackgroundTasks(
          threadId,
          outstandingBackgroundTasks(thread.activities).filter((task) =>
            task.taskId.startsWith("codex-subagent:"),
          ),
        );
      }
      yield* Effect.logInfo("provider command reactor restarted provider session", {
        threadId,
        previousSessionId: existingSessionThreadId,
        restartedSessionThreadId: restartedSession.threadId,
        provider: restartedSession.provider,
        runtimeMode: restartedSession.runtimeMode,
        cwd: restartedSession.cwd,
      });
      yield* bindSessionToThread(restartedSession);
      return {
        threadId: restartedSession.threadId,
        pendingContextRecovery: restartedSession.pendingContextRecovery,
      };
    }

    const stoppedSessionCursor = yield* resumeCursorAcrossInstances(threadId, desiredInstanceId);
    const startedSession = yield* startProviderSessionWithResumeFallback(
      stoppedSessionCursor !== undefined ? { resumeCursor: stoppedSessionCursor } : undefined,
    );
    yield* bindSessionToThread(startedSession);
    return {
      threadId: startedSession.threadId,
      pendingContextRecovery: startedSession.pendingContextRecovery,
    };
  });

  const STALE_STEER_RECONCILE_GRACE_MS = options?.staleSteerReconcileGraceMs ?? 5_000;

  /**
   * Free a thread whose projected turn the provider has already abandoned.
   *
   * A failed steer usually means the live turn is healthy and the parked
   * delivery fires at the natural turn boundary. But when the projection
   * says "running" while the provider no longer runs that turn — a lost
   * settle event, a dead adapter thread — that boundary never comes, and
   * every new message parks behind the phantom turn until the user hits
   * Stop (observed live 2026-08-30: 4m48s of queued messages behind a turn
   * Codex reported as no longer active).
   *
   * Rather than classifying per-adapter error strings, wait out a grace and
   * re-verify both sides: only when the projection still claims the exact
   * steered turn AND the live session disagrees is the same
   * `thread.session.stop` the Stop button sends dispatched. That settles the
   * phantom turn and session, spares parked user-message deliveries (the
   * turn-interrupt cancel mode keeps pending active-turn-recovery rows), and
   * the woken scheduler promotes the parked message. A turn that settled
   * naturally inside the grace fails the projection re-check, so healthy
   * sessions and their queued continuations are never touched.
   */
  const reconcileStaleSteerTarget = Effect.fn("reconcileStaleSteerTarget")(function* (input: {
    readonly threadId: ThreadId;
    readonly staleTurnId: TurnId;
  }) {
    yield* Effect.sleep(STALE_STEER_RECONCILE_GRACE_MS);
    const thread = yield* resolveThread(input.threadId);
    if (!thread) return;
    if (thread.session?.status !== "running" || thread.session.activeTurnId !== input.staleTurnId) {
      return;
    }
    const liveSession = (yield* providerService.listSessions()).find(
      (session) => session.threadId === input.threadId,
    );
    if (liveSession?.status === "running" && liveSession.activeTurnId === input.staleTurnId) {
      return;
    }
    yield* Effect.logWarning("provider.steer.stale-turn-reconciled", {
      threadId: input.threadId,
      staleTurnId: input.staleTurnId,
      liveSessionStatus: liveSession?.status ?? null,
    });
    const commandId = yield* serverCommandId("stale-steer-reconcile");
    yield* orchestrationEngine.dispatch({
      type: "thread.session.stop",
      commandId,
      threadId: input.threadId,
      createdAt: yield* nowIso,
    });
    yield* threadWorkScheduler.wake(
      thread.session.providerInstanceId ?? thread.modelSelection.instanceId,
    );
  });

  return {
    resumeCursorAcrossInstances,
    previousInstanceInfo,
    ensureSessionForThread,
    STALE_STEER_RECONCILE_GRACE_MS,
    reconcileStaleSteerTarget,
    appendTaskStoppedActivity,
    stopProviderSession,
    settleOwnedBackgroundTasks,
  };
}

export type SessionLifecycle = ReturnType<typeof makeSessionLifecycle>;
