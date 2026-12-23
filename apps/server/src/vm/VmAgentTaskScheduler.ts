import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadId,
  type VmAgentBlocker,
  type VmAgentDelegation,
  VmAgentDelegationMessageId,
  VmAgentNotificationId,
  type VmAgentTask,
  type VmAgentTaskRun,
  type VmAgentId,
  VmAgentTaskRunId,
} from "@t3tools/contracts";
import { stripAgentStopToken } from "@t3tools/shared/agentMode";
import {
  classifyThreadPause,
  isPausedFailedSession,
  isUsageLockedError,
} from "@t3tools/shared/threadPause";
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";

import { startedChatInteractionModeFrom } from "../agentMode/agentModeSettings.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { T3_BROWSER_CONTROL_POLICY } from "../browserControlPolicy.ts";
import * as OrchestrationEngine from "../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { VmAgentCollaborationStore } from "../persistence/Services/VmAgentCollaborations.ts";
import { VmAgentScheduledSideChatStore } from "../persistence/Services/VmAgentScheduledSideChats.ts";
import {
  type VmAgentTaskRunObservation,
  VmAgentWorkspaceStore,
} from "../persistence/Services/VmAgentWorkspaces.ts";
import { ScheduledSideChatRetention } from "./ScheduledSideChatRetention.ts";
import { VmAgentCollaboration } from "./VmAgentCollaboration.ts";
import { makeRunDelivery, runDeliveryPhase, runMessageId } from "./vmAgentRunDelivery.ts";
import { VmAgentWorkspace } from "./VmAgentWorkspace.ts";

const POLL_INTERVAL_MS = 1_000;
const MAX_CLAIMS_PER_DRAIN = 8;
/**
 * How long a run may sit "running" with no projected turn before it is failed.
 *
 * A turn.start can race a turn that was already running (the pre-dispatch idle
 * check reads an eventually-consistent projection), and the engine's command
 * receipt then dedupes every retry of the same commandId into a silent no-op —
 * the run stays "running" forever, no turn ever exists, and because claiming
 * skips an agent with any live run, one stuck run starves the agent's entire
 * schedule. Two minutes is far beyond projection lag, so a runless run this
 * old is unstartable, not slow.
 *
 * Time spent waiting for a provider slot, or being handed to the provider, does
 * not count: see `runDeliveryPhase`.
 */
const RUN_START_STALL_MS = 120_000;

/**
 * How many times a runless run is re-dispatched before it is failed.
 *
 * Failing it stops one stuck run starving the agent's schedule, but on its own
 * it still leaves the user looking at a message that says "Queued" and never
 * moves. The dedupe is on `commandId`, so a retry under a fresh one is not
 * swallowed and the turn can actually start — which is the outcome anybody
 * waiting on a scheduled task actually wants. Only once retrying has stopped
 * helping is the run terminalized.
 */
export const MAX_RUN_START_RETRIES = 2;

/**
 * How long a run may wait to be dispatched at all before it is given up on.
 *
 * A queued run is usually waiting for a good reason: the agent's conversation
 * is busy, so starting a turn now would collide with one already in flight.
 * But some reasons never clear on their own — the user took manual control of
 * the agent, or its thread projection is missing — and because a unique index
 * allows one live run per agent, a run waiting on one of those freezes every
 * later occurrence too. An hour is far longer than any real turn, so a run
 * still queued after it is waiting on something that is not going to change.
 *
 * The same limit covers a run whose prompt was posted but is still held for a
 * provider slot, behind another turn or for a retry of its delivery, counted
 * from the same moment.
 *
 * Giving up is not the same as dropping the work: a one-time task goes back on
 * the clock a few minutes later, and a recurring one already has its next
 * occurrence booked.
 */
export const RUN_DISPATCH_DEADLINE_MS = 3_600_000;

export const delegationWorkerThreadProvenance = (input: {
  readonly sourceThreadId: ThreadId;
  readonly inheritedBrowserProfileThreadId?: ThreadId | null | undefined;
}) => ({
  createdByThreadId: input.sourceThreadId,
  browserProfileThreadId: input.inheritedBrowserProfileThreadId ?? input.sourceThreadId,
});

export interface VmAgentTaskSchedulerShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly wake: () => Effect.Effect<void>;
  /**
   * End what a stopped agent still has under way. Used once its status says
   * stopped: that keeps new work from being claimed, this withdraws the prompt
   * of a run that is still queued and settles that run, then interrupts the
   * in-flight turn, if any. A prompt caught while it is being handed to the
   * provider can be neither yet; the next drains interrupt it once its turn is
   * known. Best-effort; never fails.
   */
  readonly interruptAgent: (vmAgentId: VmAgentId) => Effect.Effect<void>;
}

export class VmAgentTaskScheduler extends Context.Service<
  VmAgentTaskScheduler,
  VmAgentTaskSchedulerShape
>()("t3/vm/VmAgentTaskScheduler") {}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const runFailureMessageId = (runId: VmAgentTaskRunId) => MessageId.make(`vm-task-failed:${runId}`);
const runCommandId = (runId: VmAgentTaskRunId, attempt = 0) =>
  CommandId.make(attempt === 0 ? `vm-task:${runId}` : `vm-task:${runId}:retry:${attempt}`);

/** @internal Exported for tests: the blocker section is part of the contract with runs. */
export const taskPrompt = (
  task: VmAgentTask,
  delegation: VmAgentDelegation | null,
  pendingMessage?: string,
  openBlockers: ReadonlyArray<VmAgentBlocker> = [],
) => {
  const criteria =
    task.completionCriteria.length === 0
      ? "- Complete the requested work and report the concrete outcome."
      : task.completionCriteria.map((criterion) => `- ${criterion}`).join("\n");
  if (delegation !== null) {
    return [
      `[Delegated work: ${delegation.title}]`,
      "",
      "This is a separate worker chat. Complete only this delegated task; the parent agent continues its own work independently.",
      "",
      pendingMessage ?? delegation.task,
      "",
      "Completion criteria:",
      criteria,
      "",
      `Requested capabilities: ${delegation.requestedCapabilities.join(", ") || "none"}`,
      "",
      T3_BROWSER_CONTROL_POLICY,
      "",
      "This is bounded delegated work. You may not create another agent or side chat. Use agent_collaboration to report notes or questions. Consequential external actions always require explicit human approval. Stay in this environment and use the inherited model; do not escalate to a paid model.",
    ].join("\n");
  }
  // Standing requests the agent raised on earlier runs. Injected so every run
  // starts knowing what it is waiting on — retest each, work around what you
  // can, and resolve_blocker the ones that no longer block.
  const blockerSection =
    openBlockers.length === 0
      ? []
      : [
          "",
          "Open blockers you previously reported (standing requests the user can see):",
          ...openBlockers.map(
            (blocker) =>
              `- [${blocker.blockerId}] ${blocker.title}: ${blocker.detail}${blocker.url ? ` (${blocker.url})` : ""}`,
          ),
          "Retest whether each still blocks you. Use agent_workspace resolve_blocker for any that are cleared, and report_blocker for new ones.",
        ];
  return [
    `[Scheduled task: ${task.title}]`,
    "",
    task.prompt,
    "",
    "Completion criteria:",
    criteria,
    ...blockerSection,
    "",
    "This is durable scheduled work for your custom-agent workspace. Use your browser tabs (the preview tools) when needed. When finished, summarize what changed, any evidence, and anything still blocked.",
  ].join("\n");
};

/** Milliseconds between two stored timestamps, or null if either is unusable. */
const elapsedMs = (from: string | null, to: string): number | null => {
  if (from === null) return null;
  try {
    return (
      DateTime.toEpochMillis(DateTime.makeUnsafe(to)) -
      DateTime.toEpochMillis(DateTime.makeUnsafe(from))
    );
  } catch {
    return null;
  }
};

/** Why a run that waited out `RUN_DISPATCH_DEADLINE_MS` is given up on. */
const NEVER_BECAME_FREE_DETAIL =
  "The agent never became free to run this, so the occurrence was skipped. Its conversation was busy, or the agent was under manual control, for the whole hour it waited.";
const NO_PROVIDER_SLOT_DETAIL =
  "No provider slot came free within an hour of this task coming due, so this occurrence was skipped.";
const STILL_RETRYING_DETAIL =
  "Its message was still being retried an hour after this task came due, so this occurrence was skipped.";
const WAITED_OUT_DETAIL = {
  held: NO_PROVIDER_SLOT_DETAIL,
  "behind-turn": NEVER_BECAME_FREE_DETAIL,
  retrying: STILL_RETRYING_DETAIL,
} as const;

/** Why a run of a stopped agent did not happen. */
const AGENT_STOPPED_DETAIL = "The agent is stopped. Start it to resume scheduled work.";

const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 4_000);

export const make = Effect.gen(function* () {
  const agents = yield* VmAgentStore;
  const engine = yield* OrchestrationEngine.OrchestrationEngineService;
  const projections = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const serverSettings = yield* ServerSettingsService;
  const store = yield* VmAgentWorkspaceStore;
  const { readRunDeliveryRow, withdrawRunMessage, endRunPrompt } = yield* makeRunDelivery;
  const collaboration = yield* VmAgentCollaborationStore;
  const collaborationUpdates = yield* VmAgentCollaboration;
  const workspace = yield* VmAgentWorkspace;
  const scheduledSideChats = Option.getOrNull(
    yield* Effect.serviceOption(VmAgentScheduledSideChatStore),
  );
  const scheduledSideChatRetention = Option.getOrNull(
    yield* Effect.serviceOption(ScheduledSideChatRetention),
  );
  const wakeQueue = yield* Queue.sliding<void>(1);
  const started = yield* Ref.make(false);
  const activeRuns = new Map<string, Fiber.Fiber<void, never>>();
  /**
   * Start attempts already spent per run, for the stalled-dispatch retry.
   *
   * Deliberately not derived from `startedAt`: a retry goes through
   * `setRunRunning`, which rewrites `started_at` to the retry's own timestamp,
   * so elapsed time resets every attempt and a time-derived counter would
   * retry forever instead of eventually giving up.
   *
   * In memory rather than on the row because the budget only needs to bound
   * one process's retry loop. A restart relaunches the run from scratch, which
   * is a fresh chance for it to start, so a fresh budget is the right reading.
   */
  const runStartAttempts = new Map<string, number>();
  /**
   * When each unstarted run was last seen making progress: in a healthy wait,
   * being handed to the provider, or first seen by this process. The stall
   * window counts from here when it is later than `startedAt`. Otherwise a run
   * held for ten minutes would read as stalled the moment its slot came free,
   * and so would one whose delivery a restart had only just handed back.
   */
  const runProgressAt = new Map<string, string>();
  /** Runs already logged as overdue while being handed to the provider. */
  const overdueInFlight = new Set<string>();
  /**
   * Runs that had no turn yet when their agent was found stopped. One whose
   * prompt could not be taken back is interrupted as soon as its turn appears.
   * Kept per run, because work that was already running when its agent was
   * stopped is not ended by the drain.
   */
  const stopWhenStarted = new Set<string>();

  const wake: VmAgentTaskSchedulerShape["wake"] = () =>
    Queue.offer(wakeQueue, undefined).pipe(Effect.asVoid);

  const getTask = (run: VmAgentTaskRun) =>
    store.getTask(run.vmAgentId, run.taskId).pipe(
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );

  const createRunNotification = Effect.fn("VmAgentTaskScheduler.createRunNotification")(function* (
    task: VmAgentTask,
    run: VmAgentTaskRun,
    status: "completed" | "failed" | "cancelled",
    detail: string,
  ) {
    if (task.schedule !== null) return;
    const snapshot = yield* workspace
      .snapshot(task.vmAgentId)
      .pipe(Effect.orElseSucceed(() => null));
    if (!snapshot?.notificationPreferences.enabled || task.notificationPolicy === "never") return;
    const failure = status !== "completed";
    if (failure && !snapshot.notificationPreferences.taskFailures) return;
    if (!failure && task.notificationPolicy !== "always") return;
    if (!failure && !snapshot.notificationPreferences.taskCompletions) return;
    yield* workspace
      .notify({
        vmAgentId: task.vmAgentId,
        notificationId: VmAgentNotificationId.make(`task-run:${run.runId}:${status}`),
        taskId: task.taskId,
        runId: run.runId,
        kind: failure ? "task-failed" : "task-completed",
        title: failure ? `${task.title} needs attention` : `${task.title} completed`,
        body: detail,
        dedupeKey: `task-run:${run.runId}:${status}`,
      })
      .pipe(Effect.ignoreCause({ log: true }));
  });

  /** The chat a run's prompt is posted to, or null when it has none. */
  const resolveRunThreadId = Effect.fn("VmAgentTaskScheduler.resolveRunThreadId")(function* (
    vmAgentId: VmAgentId,
    delegation: Option.Option<VmAgentDelegation>,
  ) {
    if (Option.isSome(delegation) && delegation.value.workerThreadId !== null) {
      return delegation.value.workerThreadId;
    }
    return Option.getOrNull(yield* agents.getById(vmAgentId))?.threadId ?? null;
  });

  const isAgentStopped = (vmAgentId: VmAgentId) =>
    agents
      .getById(vmAgentId)
      .pipe(Effect.map((agent) => Option.isSome(agent) && agent.value.status === "stopped"));

  /**
   * Whether a run's delegated work was cancelled or expired. A failed read
   * answers no: it must not end a run that is otherwise healthy.
   */
  const delegationHasEnded = (run: VmAgentTaskRun) =>
    collaboration.getByTaskId(run.taskId).pipe(
      Effect.map((current) => Option.isSome(current) && current.value.completedAt != null),
      Effect.orElseSucceed(() => false),
    );

  const readRunDelivery = Effect.fn("VmAgentTaskScheduler.readRunDelivery")(function* (
    run: VmAgentTaskRun,
  ) {
    const delegation = yield* collaboration.getByRunId(run.runId);
    const threadId = yield* resolveRunThreadId(run.vmAgentId, delegation);
    const row =
      threadId === null
        ? null
        : yield* readRunDeliveryRow(threadId, run.messageId ?? runMessageId(run.runId));
    return { delegation, phase: runDeliveryPhase(row) };
  });

  const readUsageLimitPauseDetail = Effect.fn("VmAgentTaskScheduler.readUsageLimitPauseDetail")(
    function* (
      run: VmAgentTaskRun,
      delegation: Option.Option<VmAgentDelegation>,
      options: { readonly requirePausedSinceStart?: boolean } = {},
    ) {
      const runThreadId = yield* resolveRunThreadId(run.vmAgentId, delegation).pipe(
        Effect.catchCause(() => Effect.succeed(null)),
      );
      if (runThreadId === null) return null;
      const runThread = yield* projections
        .getThreadShellById(runThreadId)
        .pipe(Effect.catchCause(() => Effect.succeed(Option.none())));
      if (Option.isNone(runThread)) return null;
      const session = runThread.value.session;
      const switchedInstance =
        session?.providerInstanceId != null &&
        session.providerInstanceId !== runThread.value.modelSelection.instanceId;
      if (switchedInstance || !isUsageLockedError(session?.lastError)) return null;
      if (options.requirePausedSinceStart === true) {
        if (!isPausedFailedSession(runThread.value)) return null;
        if (
          run.startedAt !== null &&
          session?.updatedAt != null &&
          session.updatedAt < run.startedAt
        ) {
          return null;
        }
      }
      const lastError = session!.lastError!.trim();
      const reason =
        classifyThreadPause(lastError) === "out-of-credits"
          ? "its provider/account is out of credits"
          : "a provider usage limit";
      const providerId = session?.providerInstanceId ?? runThread.value.modelSelection.instanceId;
      return `Paused on ${reason} (${providerId}): ${lastError}. Do not keep retrying this agent or provider while it is out of usage; use an available alternative provider/model or report the usage limit to the user.`;
    },
  );

  const finishObservation = Effect.fn("VmAgentTaskScheduler.finishObservation")(function* (
    observation: VmAgentTaskRunObservation,
  ) {
    const projectionState = observation.projectionState;
    if (
      projectionState !== "completed" &&
      projectionState !== "error" &&
      projectionState !== "interrupted" &&
      projectionState !== "incomplete"
    ) {
      return false;
    }
    const delegation = yield* collaboration
      .getByRunId(observation.run.runId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const delegationMessages = Option.isSome(delegation)
      ? yield* collaboration
          .listMessages(delegation.value.delegationId)
          .pipe(Effect.orElseSucceed(() => []))
      : [];
    const hasPendingDelegationMessage = delegationMessages.some(
      (message) => message.delivery === "pending",
    );
    const delegationIsContinuing =
      Option.isSome(delegation) &&
      (delegation.value.status === "waiting-input" || hasPendingDelegationMessage);
    const status =
      projectionState === "completed"
        ? ("completed" as const)
        : projectionState === "interrupted"
          ? ("cancelled" as const)
          : ("failed" as const);
    const completedAt = yield* nowIso;
    const rawSummary = observation.assistantText
      ? stripAgentStopToken(observation.assistantText).slice(0, 4_000)
      : "";
    const summary = rawSummary.length > 0 ? rawSummary : null;
    const usageLimitFailureDetail =
      status === "failed" ? yield* readUsageLimitPauseDetail(observation.run, delegation) : null;
    const failureDetail =
      status === "completed"
        ? null
        : (
            usageLimitFailureDetail ??
            `The agent turn ended as ${projectionState}.${summary ? ` ${summary}` : ""}`
          ).slice(0, 4_000);
    // Persist any manual-task notification before terminalizing the run, so
    // recovery can retry it if the process exits between the two writes.
    const task = yield* getTask(observation.run);
    if (task) {
      yield* createRunNotification(
        task,
        observation.run,
        status,
        summary ?? failureDetail ?? "The scheduled task finished.",
      );
    }
    yield* store.completeRun({
      runId: observation.run.runId,
      status,
      turnId: observation.projectionTurnId,
      resultSummary: summary,
      error: failureDetail,
      completedAt,
    });
    if (Option.isSome(delegation) && hasPendingDelegationMessage) {
      yield* collaboration.requeuePendingFollowup({
        delegationId: delegation.value.delegationId,
        updatedAt: completedAt,
      });
      yield* collaborationUpdates.refresh;
    }
    if (Option.isSome(delegation) && !delegationIsContinuing) {
      yield* collaboration.complete({
        runId: observation.run.runId,
        status,
        summary,
        error: failureDetail,
        completedAt,
        ...(summary
          ? {
              messageId: VmAgentDelegationMessageId.make(
                `delegation-result:${delegation.value.delegationId}:${observation.run.runId}`,
              ),
            }
          : {}),
      });
      yield* collaborationUpdates.refresh;
    }
    yield* workspace.refresh(observation.run.vmAgentId);
    return true;
  });

  const canStart = Effect.fn("VmAgentTaskScheduler.canStart")(function* (run: VmAgentTaskRun) {
    const delegated = yield* collaboration.getByTaskId(run.taskId);
    if (Option.isSome(delegated)) {
      if (delegated.value.workerThreadId === null) return true;
      const worker = yield* projections.getThreadShellById(delegated.value.workerThreadId);
      return (
        Option.isNone(worker) ||
        (worker.value.latestTurn?.state !== "running" && worker.value.pendingWork == null)
      );
    }
    const agent = yield* agents.getById(run.vmAgentId);
    if (Option.isNone(agent) || agent.value.threadId === null) {
      return false;
    }
    const thread = yield* projections.getThreadShellById(agent.value.threadId);
    if (Option.isNone(thread)) return false;
    return thread.value.latestTurn?.state !== "running" && thread.value.pendingWork == null;
  });

  /**
   * Says in the chat that a scheduled run failed.
   *
   * Only for runs that already posted their prompt. Such a run leaves a user
   * message on screen whose delivery indicator reads "Queued" — and because
   * that indicator is driven by provider receipts, a run that dies before the
   * provider ever takes the prompt produces no receipt and no further output,
   * so the message claims to be queued indefinitely with nothing anywhere
   * saying otherwise. Terminalizing the run in the task list does not reach
   * the person reading the thread; this does.
   */
  const postRunFailure = Effect.fn("VmAgentTaskScheduler.postRunFailure")(function* (
    run: VmAgentTaskRun,
    threadId: ThreadId,
    detail: string,
    occurredAt: string,
  ) {
    const messageId = runFailureMessageId(run.runId);
    // Streamed then completed, which is the ordinary way an assistant message
    // is written; the pair is keyed on the run id, so a duplicate call is
    // absorbed by the projector's upsert rather than posting twice.
    yield* engine
      .dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make(`vm-task-failed:${run.runId}`),
        threadId,
        messageId,
        delta: `The scheduled task did not run. ${detail}`,
        createdAt: occurredAt,
      })
      .pipe(Effect.ignoreCause({ log: true }));
    yield* engine
      .dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make(`vm-task-failed-end:${run.runId}`),
        threadId,
        messageId,
        createdAt: occurredAt,
      })
      .pipe(Effect.ignoreCause({ log: true }));
  });

  /**
   * Reports that a run did not happen, after withdrawing its prompt. A run whose
   * prompt already reached the provider is left as it is: it did run, or is
   * about to, and the next drain follows it from there.
   */
  const failRun = Effect.fn("VmAgentTaskScheduler.failRun")(function* (
    task: VmAgentTask | null,
    run: VmAgentTaskRun,
    error: unknown,
  ) {
    const detail = errorText(error);
    const completedAt = yield* nowIso;
    // Not defaulted on failure: guessing the chat could miss a queued prompt.
    const delegation = yield* collaboration.getByRunId(run.runId);
    const threadId = yield* resolveRunThreadId(run.vmAgentId, delegation);
    const withdrawal = yield* withdrawRunMessage(
      run.runId,
      run.messageId ?? runMessageId(run.runId),
      threadId,
    );
    if (withdrawal === "delivered") {
      runProgressAt.set(run.runId, completedAt);
      yield* Effect.logInfo("vm-agent-task.scheduler.failure-not-reported-after-delivery", {
        runId: run.runId,
        vmAgentId: run.vmAgentId,
        detail,
      });
      return;
    }
    // Without a prompt in the chat there is nothing on screen to explain.
    if (threadId !== null && (run.messageId !== null || withdrawal === "withdrawn")) {
      yield* postRunFailure(run, threadId, detail, completedAt).pipe(
        Effect.ignoreCause({ log: true }),
      );
    }
    if (task) yield* createRunNotification(task, run, "failed", detail);
    yield* store
      .completeRun({
        runId: run.runId,
        status: "failed",
        turnId: null,
        resultSummary: null,
        error: detail,
        completedAt,
      })
      .pipe(Effect.ignoreCause({ log: true }));
    yield* collaboration
      .complete({
        runId: run.runId,
        status: "failed",
        summary: null,
        error: detail,
        completedAt,
      })
      .pipe(Effect.ignoreCause({ log: true }));
    if (Option.isSome(delegation)) yield* collaborationUpdates.refresh;
    yield* workspace.refresh(run.vmAgentId);
  });

  const executeRun = (run: VmAgentTaskRun, attempt = 0) =>
    Effect.gen(function* () {
      const task = yield* getTask(run);
      if (!task) {
        yield* failRun(null, run, new Error("The scheduled task no longer exists."));
        return;
      }
      const delegated = yield* collaboration
        .getByTaskId(run.taskId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const agent = yield* agents.getById(run.vmAgentId);
      if (Option.isNone(agent) || agent.value.threadId === null) {
        yield* failRun(task, run, new Error("The agent has no dedicated chat session."));
        return;
      }
      if (agent.value.status !== "running") {
        // Claimed before the agent was stopped. Due tasks of a stopped agent
        // are no longer claimed at all, so this only settles the straggler.
        yield* failRun(task, run, new Error(AGENT_STOPPED_DETAIL));
        return;
      }
      if (!(yield* canStart(run).pipe(Effect.orElseSucceed(() => false)))) return;

      const startedAt = yield* nowIso;
      const messageId = run.messageId ?? runMessageId(run.runId);
      let threadId = agent.value.threadId;
      let runtimeMode: RuntimeMode = "full-access";
      let interactionMode: ProviderInteractionMode = DEFAULT_PROVIDER_INTERACTION_MODE;
      if (Option.isSome(delegated)) {
        const source =
          delegated.value.target.kind === "agent"
            ? agent
            : yield* agents.getById(delegated.value.sourceVmAgentId);
        if (Option.isNone(source) || source.value.threadId === null) {
          yield* failRun(task, run, new Error("The source agent chat no longer exists."));
          return;
        }
        const sourceThread = yield* projections.getThreadShellById(source.value.threadId);
        if (Option.isNone(sourceThread)) {
          yield* failRun(task, run, new Error("The source agent chat is not projected."));
          return;
        }
        const workerMode = yield* startedChatInteractionModeFrom(serverSettings);
        threadId =
          delegated.value.workerThreadId === null
            ? ThreadId.make(`delegation-worker:${delegated.value.delegationId}`)
            : delegated.value.workerThreadId;
        const workerThread = yield* projections.getThreadShellById(threadId);
        if (Option.isNone(workerThread)) {
          yield* engine.dispatch({
            type: "thread.fork",
            commandId: CommandId.make(`delegation-fork:${delegated.value.delegationId}`),
            threadId,
            sourceThreadId: source.value.threadId,
            title:
              delegated.value.target.kind === "ephemeral"
                ? (delegated.value.target.label ?? `Worker: ${delegated.value.title}`)
                : `Delegated: ${delegated.value.title}`,
            ...delegationWorkerThreadProvenance({
              sourceThreadId: source.value.threadId,
              inheritedBrowserProfileThreadId: sourceThread.value.browserProfileThreadId,
            }),
            modelSelection: sourceThread.value.modelSelection,
            runtimeMode: sourceThread.value.runtimeMode,
            interactionMode: workerMode,
            isSideChat: true,
            sideChatParentThreadId: source.value.threadId,
            createdAt: startedAt,
          });
        }
        if (delegated.value.workerThreadId === null) {
          yield* collaboration.setWorkerThread({
            delegationId: delegated.value.delegationId,
            threadId,
            updatedAt: startedAt,
          });
        }
        if (
          scheduledSideChats !== null &&
          delegated.value.target.kind === "ephemeral" &&
          collaboration.getScheduleOrigin !== undefined
        ) {
          const scheduleOrigin = yield* collaboration
            .getScheduleOrigin(delegated.value.delegationId)
            .pipe(Effect.catchCause(() => Effect.succeed(Option.none())));
          if (Option.isSome(scheduleOrigin)) {
            yield* scheduledSideChats
              .record({
                threadId,
                parentThreadId: source.value.threadId,
                vmAgentId: source.value.vmAgentId,
                scheduleTaskId: scheduleOrigin.value.taskId,
                scheduleRunId: scheduleOrigin.value.runId,
                sourceKind: "delegation",
                delegationId: delegated.value.delegationId,
                createdAt: startedAt,
              })
              .pipe(Effect.ignoreCause({ log: true }));
          }
        }
        runtimeMode = sourceThread.value.runtimeMode;
        interactionMode = workerMode;
      }
      yield* store.setRunRunning({ runId: run.runId, messageId, startedAt });
      if (Option.isSome(delegated)) {
        yield* collaboration.markRunning({ runId: run.runId, startedAt, messageId });
        // The worker thread binding and running transition are one visible
        // lifecycle boundary, so publish them together rather than sending
        // two full collaboration snapshots.
        yield* collaborationUpdates.refresh;
      }
      yield* workspace.refresh(run.vmAgentId);
      const delegationMessages = Option.isSome(delegated)
        ? yield* collaboration.listMessages(delegated.value.delegationId)
        : [];
      const pendingMessages = delegationMessages.filter(
        (message) => message.delivery === "pending",
      );
      // Corrections accepted before dispatch belong in the same turn. Starting
      // with only the first one can execute an obsolete request before the
      // correction is delivered. The collaboration follow-up limit bounds this batch.
      const pendingContext =
        pendingMessages.length > 0
          ? [
              ...(Option.isSome(delegated) && delegated.value.startedAt === null
                ? [`Original request:\n${delegated.value.task}`]
                : []),
              "Follow-ups in order. Apply the latest corrections and do not repeat completed actions.",
              ...pendingMessages.map((message) => message.text),
            ].join("\n\n")
          : undefined;
      // Standing blockers ride along in the prompt so the run starts knowing
      // what it is waiting on. Best-effort — catchCause, not orElseSucceed:
      // nothing about reading decoration may stop the run itself, defects
      // included.
      const openBlockers: ReadonlyArray<VmAgentBlocker> = yield* store.snapshot(run.vmAgentId).pipe(
        Effect.map((current) => current.blockers.filter((blocker) => blocker.resolvedAt === null)),
        Effect.catchCause(() => Effect.succeed([])),
      );
      const sender = Option.isSome(delegated)
        ? yield* agents.getById(delegated.value.sourceVmAgentId)
        : Option.none();
      // Forking the worker chat takes long enough to be cancelled meanwhile.
      if (Option.isSome(delegated) && (yield* delegationHasEnded(run))) {
        // Usually settled by the cancel already. Not if that came before the run
        // was linked to its delegation, and a live run blocks the agent's next.
        yield* store.completeRun({
          runId: run.runId,
          status: "cancelled",
          turnId: null,
          resultSummary: null,
          error: "Its delegated work ended before the prompt was sent.",
          completedAt: yield* nowIso,
        });
        yield* workspace.refresh(run.vmAgentId);
        return;
      }
      yield* engine.dispatch({
        type: "thread.turn.start",
        commandId: runCommandId(run.runId, attempt),
        threadId,
        message: {
          messageId,
          role: "user",
          text: taskPrompt(task, Option.getOrNull(delegated), pendingContext, openBlockers),
          inputOrigin: "agent-loop",
          ...(Option.isSome(sender) && sender.value.threadId !== null
            ? { senderThreadId: sender.value.threadId, senderThreadTitle: sender.value.name }
            : {}),
          ...(Option.isSome(delegated) ? { delegationId: delegated.value.delegationId } : {}),
          attachments: [],
        },
        runtimeMode,
        interactionMode,
        createdAt: startedAt,
      });
      // A cancel that landed while the prompt was being posted found nothing to
      // withdraw, and nothing follows a cancelled run any more.
      if (Option.isSome(delegated) && (yield* delegationHasEnded(run))) {
        yield* withdrawRunMessage(run.runId, messageId, threadId).pipe(
          Effect.ignoreCause({ log: true }),
        );
        return;
      }
      for (const pendingMessage of pendingMessages) {
        yield* collaboration.markMessageDelivered({
          messageId: pendingMessage.messageId,
          updatedAt: startedAt,
        });
      }
      if (pendingMessages.length > 0) yield* collaborationUpdates.refresh;
      // On scheduled reuse of the agent's persistent parent thread, tidy older
      // completed side chats generated by this same schedule without blocking
      // or affecting the run we just dispatched.
      if (
        Option.isNone(delegated) &&
        task.schedule !== null &&
        scheduledSideChatRetention !== null
      ) {
        yield* scheduledSideChatRetention
          .enqueueCleanup({
            parentThreadId: agent.value.threadId,
            scheduleTaskId: task.taskId,
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }
    }).pipe(
      Effect.catch((error) =>
        getTask(run).pipe(Effect.flatMap((task) => failRun(task, run, error))),
      ),
      Effect.catchCause((cause) =>
        Effect.logError("vm-agent-task.scheduler.execution-failed", {
          runId: run.runId,
          vmAgentId: run.vmAgentId,
          cause,
        }),
      ),
    );

  const launch = (run: VmAgentTaskRun, attempt = 0) =>
    Effect.gen(function* () {
      if (activeRuns.has(run.runId)) return;
      const fiber = yield* executeRun(run, attempt).pipe(Effect.forkScoped);
      activeRuns.set(run.runId, fiber);
      yield* Fiber.await(fiber).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (activeRuns.get(run.runId) === fiber) activeRuns.delete(run.runId);
          }),
        ),
        Effect.forkScoped,
      );
    });

  const expireDelegation = Effect.fn("VmAgentTaskScheduler.expireDelegation")(function* (
    delegation: VmAgentDelegation,
  ) {
    const threadId =
      delegation.workerThreadId !== null
        ? ThreadId.make(delegation.workerThreadId)
        : delegation.targetVmAgentId !== null
          ? yield* resolveRunThreadId(delegation.targetVmAgentId, Option.none())
          : null;
    // Before the run is settled: a prompt still waiting for a slot would
    // otherwise start after its delegation had expired.
    if (delegation.runId != null) {
      yield* withdrawRunMessage(delegation.runId, runMessageId(delegation.runId), threadId);
    }
    const completedAt = yield* nowIso;
    yield* collaboration.cancel({
      delegationId: delegation.delegationId,
      status: "expired",
      detail: "Delegated work exceeded its 30 minute wall-clock limit.",
      completedAt,
    });
    yield* collaborationUpdates.refresh;
    if (threadId === null) return;
    const thread = yield* projections
      .getThreadShellById(threadId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(thread)) return;
    const activeTurnId =
      thread.value.session?.activeTurnId ??
      (thread.value.latestTurn?.state === "running" ? thread.value.latestTurn.turnId : null);
    if (activeTurnId === null) return;
    // Older releases ran named delegations in the main chat. Only interrupt
    // that chat when its active turn belongs to this exact delegated message.
    if (delegation.workerThreadId === null) {
      const ownedTurn =
        projections.getActiveTurnDelegation === undefined
          ? Option.none()
          : yield* projections
              .getActiveTurnDelegation(threadId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(ownedTurn) || ownedTurn.value.delegationId !== delegation.delegationId)
        return;
    }
    yield* engine
      .dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make(`delegation-expire:${delegation.delegationId}`),
        threadId,
        turnId: activeTurnId,
        createdAt: completedAt,
      })
      .pipe(Effect.ignoreCause({ log: true }));
  });

  /**
   * Ends cancelled and expired work whose prompt was being handed to the
   * provider at the time. Its run is already settled, so nothing else follows it.
   */
  const endLeftoverPrompts = Effect.suspend(() => collaboration.listEndedRunsWithLivePrompt()).pipe(
    Effect.flatMap(
      Effect.forEach(
        ({ runId, threadId }) =>
          endRunPrompt({ runId, messageId: runMessageId(runId), threadId }).pipe(
            Effect.ignoreCause({ log: true }),
          ),
        { discard: true },
      ),
    ),
    Effect.ignoreCause({ log: true }),
  );

  /** Ends a run of a stopped agent whose turn began after the agent was stopped. */
  const endStoppedRun = Effect.fn("VmAgentTaskScheduler.endStoppedRun")(function* (
    run: VmAgentTaskRun,
  ) {
    // Started again before the turn was known: the work is wanted after all.
    if (!(yield* isAgentStopped(run.vmAgentId))) {
      stopWhenStarted.delete(run.runId);
      return;
    }
    const threadId = yield* resolveRunThreadId(
      run.vmAgentId,
      yield* collaboration.getByRunId(run.runId),
    );
    if (threadId === null) return;
    yield* endRunPrompt({
      runId: run.runId,
      messageId: run.messageId ?? runMessageId(run.runId),
      threadId,
    });
  });

  const drain = Effect.gen(function* () {
    const expired = yield* collaboration.listExpired(yield* nowIso);
    for (const delegation of expired) yield* expireDelegation(delegation);
    yield* endLeftoverPrompts;

    const observations = yield* store.listRunObservations();
    const liveRunIds = new Set<string>(observations.map(({ run }) => run.runId));
    for (const tracked of [runStartAttempts, runProgressAt, overdueInFlight, stopWhenStarted]) {
      for (const runId of tracked.keys()) if (!liveRunIds.has(runId)) tracked.delete(runId);
    }
    for (const observation of observations) {
      if (yield* finishObservation(observation)) continue;
      // Its prompt is being posted right now. Judging the run before that lands
      // could report it as not run and have the prompt queued afterwards.
      if (activeRuns.has(observation.run.runId)) continue;
      if (observation.projectionTurnId !== null && stopWhenStarted.has(observation.run.runId)) {
        yield* endStoppedRun(observation.run).pipe(Effect.ignoreCause({ log: true }));
        continue;
      }
      // `projectionTurnId`, not `projectionState`: a dispatch can also leave a
      // projected turn sitting in `pending` with no turn id, which is just as
      // unstarted as having no projection row at all but was invisible to this
      // check. Observed in the wild — a run stuck `running` for over an hour
      // against an idle `ready` session whose previous turn had completed 20
      // minutes earlier, so this is not only the already-running race below.
      if (observation.run.status === "running" && observation.projectionTurnId === null) {
        const { run } = observation;
        const now = yield* nowIso;
        const agentStopped = yield* isAgentStopped(run.vmAgentId).pipe(
          Effect.orElseSucceed(() => false),
        );
        if (agentStopped) stopWhenStarted.add(run.runId);
        const delivery = yield* readRunDelivery(run).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("vm-agent-task.scheduler.delivery-read-failed", {
              runId: run.runId,
              vmAgentId: run.vmAgentId,
              cause,
            }).pipe(Effect.as(null)),
          ),
        );
        // Unknown is not "nothing queued". Look again on the next drain.
        if (delivery === null) continue;
        const { delegation, phase } = delivery;
        const waitingMs = elapsedMs(run.createdAt, now);
        const waitedOut = waitingMs !== null && waitingMs >= RUN_DISPATCH_DEADLINE_MS;
        if (phase === "in-flight") {
          runProgressAt.set(run.runId, now);
          // It may be running, so it cannot be reported or taken back. Say so
          // once, or a hand-over that never ends would leave no trace.
          if (waitedOut && !overdueInFlight.has(run.runId)) {
            overdueInFlight.add(run.runId);
            yield* Effect.logWarning("vm-agent-task.scheduler.delivery-overdue", {
              runId: run.runId,
              vmAgentId: run.vmAgentId,
              waitingMs,
            });
          }
          continue;
        }
        const usageLimitDetail = yield* readUsageLimitPauseDetail(run, delegation, {
          requirePausedSinceStart: true,
        });
        const progressAt = runProgressAt.get(run.runId);
        if (progressAt === undefined) runProgressAt.set(run.runId, now);
        const stalledForMs = Math.min(
          elapsedMs(run.startedAt, now) ?? 0,
          elapsedMs(progressAt ?? now, now) ?? 0,
        );
        if (phase === "delivered") {
          // The provider has the prompt but no turn was tied to this run, as
          // when it joined a turn already running. That is not "did not run":
          // settle the run once the chat is idle again.
          const settled =
            usageLimitDetail !== null ||
            (stalledForMs >= RUN_START_STALL_MS &&
              (yield* canStart(run).pipe(Effect.orElseSucceed(() => false))));
          if (settled) {
            yield* finishObservation({
              ...observation,
              projectionState: usageLimitDetail === null ? "completed" : "error",
            });
          }
          continue;
        }
        // Stopping the agent settles its run at once. This catches one whose
        // prompt could not be withdrawn then, or came back to waiting since.
        if (agentStopped) {
          const task = yield* getTask(run);
          yield* failRun(task, run, new Error(AGENT_STOPPED_DETAIL)).pipe(
            Effect.ignoreCause({ log: true }),
          );
          continue;
        }
        if (usageLimitDetail !== null) {
          const task = yield* getTask(observation.run);
          yield* failRun(task, observation.run, new Error(usageLimitDetail)).pipe(
            Effect.ignoreCause({ log: true }),
          );
          continue;
        }
        if (phase === "held" || phase === "behind-turn" || phase === "retrying") {
          // Waiting its turn is healthy, so it spends no retry, but it is still
          // bounded. From creation: a retry rewrites `startedAt`.
          runProgressAt.set(run.runId, now);
          if (waitedOut) {
            const task = yield* getTask(run);
            yield* failRun(task, run, new Error(WAITED_OUT_DETAIL[phase])).pipe(
              Effect.ignoreCause({ log: true }),
            );
          }
          continue;
        }
        if (phase === "withdrawn") {
          // A retry could not revive it. It would only leave a placeholder that
          // the chat's next turn might adopt.
          const task = yield* getTask(run);
          yield* failRun(
            task,
            run,
            new Error("Its message was removed from the queue before it was sent."),
          ).pipe(Effect.ignoreCause({ log: true }));
          continue;
        }
        if (stalledForMs >= RUN_START_STALL_MS) {
          const attempt = (runStartAttempts.get(observation.run.runId) ?? 0) + 1;
          if (attempt <= MAX_RUN_START_RETRIES) {
            runStartAttempts.set(observation.run.runId, attempt);
            // `launch` re-runs the pre-flight, so this only proceeds if the
            // thread is still idle; and the message id is carried on the run,
            // so the retry updates the message already on screen in place
            // rather than posting the prompt a second time.
            yield* launch(observation.run, attempt);
            continue;
          }
          const task = yield* getTask(observation.run);
          yield* failRun(
            task,
            observation.run,
            new Error(
              `The scheduled turn never started, and ${MAX_RUN_START_RETRIES} retries did not get it moving. Run the task again or wait for its next occurrence.`,
            ),
          ).pipe(Effect.ignoreCause({ log: true }));
          continue;
        }
      }
      if (observation.run.status === "queued" || observation.run.status === "booting") {
        // Measured from creation, not `startedAt`: nothing has started, which
        // is the whole problem, so `startedAt` is still null here.
        const waitingMs = elapsedMs(observation.run.createdAt, yield* nowIso);
        if (waitingMs !== null && waitingMs >= RUN_DISPATCH_DEADLINE_MS) {
          const task = yield* getTask(observation.run);
          yield* failRun(task, observation.run, new Error(NEVER_BECAME_FREE_DETAIL)).pipe(
            Effect.ignoreCause({ log: true }),
          );
          continue;
        }
      }
      if (
        observation.run.status === "queued" ||
        observation.run.status === "booting" ||
        (observation.run.status === "running" && observation.projectionState === null)
      ) {
        yield* launch(observation.run);
      }
    }

    for (let claimedCount = 0; claimedCount < MAX_CLAIMS_PER_DRAIN; claimedCount += 1) {
      const now = yield* nowIso;
      const claimed = yield* store.claimNextDue({
        runId: VmAgentTaskRunId.make(NodeCrypto.randomUUID()),
        now,
      });
      if (Option.isNone(claimed)) break;
      const delegation = yield* collaboration
        .getByTaskId(claimed.value.task.taskId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      yield* collaboration.markRunClaimed({
        taskId: claimed.value.task.taskId,
        runId: claimed.value.run.runId,
        updatedAt: now,
      });
      if (Option.isSome(delegation)) yield* collaborationUpdates.refresh;
      yield* workspace.refresh(claimed.value.run.vmAgentId);
      yield* launch(claimed.value.run);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("vm-agent-task.scheduler.drain-failed", { cause }),
    ),
  );

  const start: VmAgentTaskSchedulerShape["start"] = () =>
    Effect.gen(function* () {
      const shouldStart = yield* Ref.modify(started, (value) => [!value, true]);
      if (!shouldStart) return;
      yield* Effect.addFinalizer(() => Ref.set(started, false));
      yield* Effect.forkScoped(Effect.forever(Queue.take(wakeQueue).pipe(Effect.andThen(drain))));
      yield* Effect.forkScoped(
        wake().pipe(Effect.repeat(Schedule.spaced(Duration.millis(POLL_INTERVAL_MS)))),
      );
      yield* wake();
      yield* Effect.logInfo("vm-agent-task.scheduler.started", {
        pollIntervalMs: POLL_INTERVAL_MS,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Ref.set(started, false).pipe(
          Effect.andThen(Effect.logError("vm-agent-task.scheduler.start-failed", { cause })),
        ),
      ),
    );

  /**
   * Settles a stopped agent's live run unless its turn has begun, withdrawing
   * the prompt first. It is reported as failed, not cancelled: a one-time task
   * whose run never started then stays on the schedule instead of being retired.
   */
  const settleStoppedRun = Effect.fn("VmAgentTaskScheduler.settleStoppedRun")(function* (
    vmAgentId: VmAgentId,
  ) {
    // An agent has at most one live run.
    const findLiveRun = store
      .listRunObservations()
      .pipe(Effect.map((live) => live.find(({ run }) => run.vmAgentId === vmAgentId)));
    let observation = yield* findLiveRun;
    const posting = observation && activeRuns.get(observation.run.runId);
    if (posting !== undefined) {
      // Settling it before its prompt lands would leave that prompt queued.
      yield* Fiber.await(posting);
      observation = yield* findLiveRun;
    }
    if (observation === undefined || observation.projectionTurnId !== null) return;
    // It may have been started again while its prompt was being posted.
    if (!(yield* isAgentStopped(vmAgentId))) return;
    const { run } = observation;
    // Before trying, so that a prompt already being sent is still followed up.
    stopWhenStarted.add(run.runId);
    yield* failRun(yield* getTask(run), run, new Error(AGENT_STOPPED_DETAIL));
  });

  const interruptAgent: VmAgentTaskSchedulerShape["interruptAgent"] = (vmAgentId) =>
    Effect.gen(function* () {
      // First, and on its own: an interrupt only parks a queued prompt, where it
      // could still be sent, and a failure here must not skip the interrupt.
      yield* settleStoppedRun(vmAgentId).pipe(Effect.ignoreCause({ log: true }));
      const agent = yield* agents.getById(vmAgentId);
      if (Option.isNone(agent) || agent.value.threadId === null) return;
      const threadId = agent.value.threadId;
      const thread = yield* projections.getThreadShellById(threadId);
      if (Option.isNone(thread)) return;
      const activeTurnId =
        thread.value.session?.activeTurnId ??
        (thread.value.latestTurn?.state === "running" ? thread.value.latestTurn.turnId : null);
      if (activeTurnId === null) return;
      const createdAt = yield* nowIso;
      yield* engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make(`vm-agent-stop:${vmAgentId}:${activeTurnId}`),
        threadId,
        turnId: activeTurnId,
        createdAt,
      });
    }).pipe(Effect.ignoreCause({ log: true }));

  return { start, wake, interruptAgent } satisfies VmAgentTaskSchedulerShape;
});

export const VmAgentTaskSchedulerLive = Layer.effect(VmAgentTaskScheduler, make);
