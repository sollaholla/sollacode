import {
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  VmAgentBlockerId,
  VmAgentDelegationId,
  VmAgentDelegationMessageId,
  VmAgentId,
  VmAgentTaskId,
  VmAgentTaskRunId,
  VmId,
  type OrchestrationCommand,
  type VmAgent,
  type VmAgentCollaborationSnapshot,
  type VmAgentDelegation,
  type VmAgentTask,
  type VmAgentTaskRun,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { ServerSettingsService } from "../serverSettings.ts";
import { T3_BROWSER_CONTROL_POLICY } from "../browserControlPolicy.ts";
import { activeTurnWorkSourceId } from "../orchestration/agentModeContinuation.ts";
import { OrchestrationCommandInvariantError } from "../orchestration/Errors.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  QUEUED_MESSAGE_REMOVED_REASON,
  type ThreadWorkObligation,
  ThreadWorkObligationRepository,
  WAITING_FOR_PROVIDER_CAPACITY_REASON,
} from "../persistence/Services/ThreadWorkObligations.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { VmAgentCollaborationStore } from "../persistence/Services/VmAgentCollaborations.ts";
import { VmAgentWorkspaceStore } from "../persistence/Services/VmAgentWorkspaces.ts";
import { VmAgentCollaboration } from "./VmAgentCollaboration.ts";
import { VmAgentWorkspace } from "./VmAgentWorkspace.ts";
import {
  MAX_RUN_START_RETRIES,
  RUN_DISPATCH_DEADLINE_MS,
  delegationWorkerThreadProvenance,
  taskPrompt,
  VmAgentTaskScheduler,
  VmAgentTaskSchedulerLive as VmAgentTaskSchedulerLiveBase,
} from "./VmAgentTaskScheduler.ts";

it("keeps ephemeral workers on the source agent's ultimate browser profile", () => {
  const browserRoot = ThreadId.make("thread-browser-root");
  assert.deepStrictEqual(
    delegationWorkerThreadProvenance({
      sourceThreadId: threadId,
      inheritedBrowserProfileThreadId: browserRoot,
    }),
    {
      createdByThreadId: threadId,
      browserProfileThreadId: browserRoot,
    },
  );
  assert.deepStrictEqual(delegationWorkerThreadProvenance({ sourceThreadId: threadId }), {
    createdByThreadId: threadId,
    browserProfileThreadId: threadId,
  });
});

const iso = "2026-08-21T20:00:00.000Z";
const vmAgentId = VmAgentId.make("agent-scheduler");
const threadId = ThreadId.make("thread-scheduler");
const task: VmAgentTask = {
  taskId: VmAgentTaskId.make("task-scheduler"),
  vmAgentId,
  title: "Check dashboard",
  prompt: "Open the dashboard and summarize changes.",
  completionCriteria: ["Summary provided"],
  status: "active",
  schedule: { kind: "interval", everyMinutes: 60 },
  nextRunAt: iso,
  createdBy: "user",
  approvalState: "approved",
  notificationPolicy: "always",
  artifactId: null,
  createdAt: iso,
  updatedAt: iso,
};
const run: VmAgentTaskRun = {
  runId: VmAgentTaskRunId.make("run-scheduler"),
  taskId: task.taskId,
  vmAgentId,
  status: "queued",
  messageId: null,
  turnId: null,
  scheduledFor: iso,
  startedAt: null,
  completedAt: null,
  resultSummary: null,
  error: null,
  createdAt: iso,
  updatedAt: iso,
};
const agent: VmAgent = {
  vmAgentId,
  name: "Scheduler",
  handle: "scheduler",
  purpose: "Run durable tasks",
  vmId: VmId.make("vm-scheduler"),
  threadId,
  status: "running",
  controlMode: "agent",
  icon: null,
  guestIp: "127.0.0.1",
  lastError: null,
  createdAt: iso,
  updatedAt: iso,
};

it("hands ephemeral delegated workers the strongly-preferred T3 browser-control policy", () => {
  const delegation = {
    title: "Inspect inherited browser state",
    task: "Verify the signed-in browser session.",
    requestedCapabilities: ["browser"],
  } as never as VmAgentDelegation;

  const prompt = taskPrompt(task, delegation);
  assert.include(prompt, T3_BROWSER_CONTROL_POLICY);
  // The softened policy: preview is the strongly preferred default, sign-in
  // stays inside preview, and only a genuinely impossible-in-preview task may
  // fall back to other surfaces.
  assert.include(prompt, "default and strongly preferred browser-control surface");
  assert.include(prompt, "Handle Authentication, login, or browser-profile mismatches");
  assert.include(prompt, "GENUINELY impossible in the preview browser");
});

for (const targetKind of ["ephemeral", "agent"] as const) {
  it.effect(`dispatches ${targetKind} delegation in its own chat while the parent works`, () =>
    Effect.gen(function* () {
      const browserRootThreadId = ThreadId.make("thread-browser-root");
      const delegationId = VmAgentDelegationId.make("delegation-new-worker");
      const workerThreadId = ThreadId.make(`delegation-worker:${delegationId}`);
      const queuedCorrection = "Use the revised date: Thursday, not Friday.";
      const delegatedTask = {
        ...task,
        schedule: { kind: "once" as const, runAt: iso },
        notificationPolicy: "never" as const,
      };
      const delegatedRun = {
        ...run,
        runId: VmAgentTaskRunId.make("run-new-worker"),
      };
      const delegation = {
        delegationId,
        rootVmAgentId: vmAgentId,
        sourceVmAgentId: vmAgentId,
        targetVmAgentId: targetKind === "agent" ? vmAgentId : null,
        target:
          targetKind === "agent"
            ? { kind: "agent", vmAgentId }
            : { kind: "ephemeral", label: "Focused worker" },
        workerThreadId: null,
        taskId: delegatedTask.taskId,
        runId: delegatedRun.runId,
        title: "Inspect inherited browser state",
        task: "Verify the signed-in browser session.",
        completionCriteria: [],
        requestedCapabilities: ["browser"],
        status: "queued",
        startedAt: null,
      } as never;
      const commands: OrchestrationCommand[] = [];
      const started = yield* Deferred.make<void>();
      let claimed = false;

      const storeLayer = Layer.mock(VmAgentWorkspaceStore)({
        listRunObservations: () => Effect.succeed([]),
        claimNextDue: () =>
          Effect.sync(() => {
            if (claimed) return Option.none();
            claimed = true;
            return Option.some({ task: delegatedTask, run: delegatedRun });
          }),
        getTask: () => Effect.succeed(Option.some(delegatedTask)),
        setRunRunning: () => Effect.void,
        snapshot: () => Effect.succeed({ blockers: [] } as never),
      });
      const collaborationStoreLayer = Layer.mock(VmAgentCollaborationStore)({
        listExpired: () => Effect.succeed([]),
        getByTaskId: () => Effect.succeed(Option.some(delegation)),
        markRunClaimed: () => Effect.void,
        setWorkerThread: ({ threadId: assignedThreadId }) =>
          Effect.sync(() => assert.strictEqual(assignedThreadId, workerThreadId)),
        markRunning: () => Effect.void,
        listMessages: () =>
          Effect.succeed([
            {
              messageId: VmAgentDelegationMessageId.make("before-start-correction"),
              delegationId,
              sequence: 2,
              sender: "user",
              senderVmAgentId: null,
              kind: "note",
              delivery: "pending",
              text: queuedCorrection,
              createdAt: iso,
            },
          ]),
        markMessageDelivered: () => Effect.void,
      });
      const projectionLayer = Layer.mock(ProjectionSnapshotQuery)({
        getThreadShellById: (requestedThreadId) =>
          Effect.succeed(
            requestedThreadId === workerThreadId
              ? Option.none()
              : Option.some({
                  id: threadId,
                  projectId: ProjectId.make("solla-agents"),
                  title: "Scheduler",
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5",
                  },
                  runtimeMode: "full-access",
                  interactionMode: "agent",
                  browserProfileThreadId: browserRootThreadId,
                  latestTurn: { state: "running" },
                  pendingWork: { kind: "active-turn-recovery", state: "executing" },
                } as never),
          ),
      });
      const engineLayer = Layer.mock(OrchestrationEngineService)({
        dispatch: (command) =>
          Effect.sync(() => {
            commands.push(command);
            if (command.type === "thread.turn.start") {
              return Deferred.succeed(started, undefined);
            }
            return Effect.void;
          }).pipe(Effect.flatten, Effect.as({ sequence: 1 })),
      });
      const dependencies = Layer.mergeAll(
        storeLayer,
        collaborationStoreLayer,
        Layer.mock(VmAgentStore)({ getById: () => Effect.succeed(Option.some(agent)) }),
        projectionLayer,
        Layer.mock(VmAgentWorkspace)({ refresh: () => Effect.void }),
        engineLayer,
      );
      const schedulerLayer = VmAgentTaskSchedulerLive.pipe(Layer.provide(dependencies));

      yield* Effect.gen(function* () {
        const scheduler = yield* VmAgentTaskScheduler;
        yield* scheduler.start();
        yield* Deferred.await(started);
        const fork = commands.find((command) => command.type === "thread.fork");
        assert.isDefined(fork);
        if (fork?.type === "thread.fork") {
          assert.strictEqual(fork.threadId, workerThreadId);
          assert.strictEqual(fork.sourceThreadId, threadId);
          assert.strictEqual(fork.createdByThreadId, threadId);
          assert.strictEqual(fork.browserProfileThreadId, browserRootThreadId);
          assert.strictEqual(fork.isSideChat, true);
          assert.strictEqual(fork.sideChatParentThreadId, threadId);
          // "Start chats in Agent mode" is off by default: the worker starts in Default mode.
          assert.strictEqual(fork.interactionMode, "default");
        }
        const startedTurn = commands.find((command) => command.type === "thread.turn.start");
        assert.strictEqual(startedTurn?.threadId, workerThreadId);
        assert.strictEqual(startedTurn?.interactionMode, "default");
        assert.include(startedTurn?.message.text ?? "", "Verify the signed-in browser session.");
        assert.include(startedTurn?.message.text ?? "", queuedCorrection);
        assert.isFalse(
          commands.some((command) => "threadId" in command && command.threadId === threadId),
        );
      }).pipe(Effect.provide(schedulerLayer), Effect.scoped);
    }),
  );
}

const collaborationLayer = Layer.mock(VmAgentCollaborationStore)({
  getByRunId: () => Effect.succeed(Option.none()),
  getByTaskId: () => Effect.succeed(Option.none()),
  listExpired: () => Effect.succeed([]),
});
const collaborationUpdatesLayer = Layer.mock(VmAgentCollaboration)({
  refresh: Effect.void,
});
const VmAgentTaskSchedulerLive = VmAgentTaskSchedulerLiveBase.pipe(
  Layer.provide(
    Layer.mergeAll(
      collaborationUpdatesLayer,
      ServerSettingsService.layerTest(),
      Layer.mock(ThreadWorkObligationRepository)({
        getByKey: () => Effect.succeed(Option.none()),
      }),
    ),
  ),
);

it.effect("defers a queued task while the dedicated conversation is busy, then dispatches it", () =>
  Effect.gen(function* () {
    let busy = true;
    const commands: OrchestrationCommand[] = [];
    const firstBusyCheck = yield* Deferred.make<void>();
    const dispatched = yield* Deferred.make<void>();

    const storeLayer = Layer.mock(VmAgentWorkspaceStore)({
      listRunObservations: () =>
        Effect.succeed([
          { run, projectionState: null, projectionTurnId: null, assistantText: null },
        ]),
      getTask: () => Effect.succeed(Option.some(task)),
      claimNextDue: () => Effect.succeed(Option.none()),
      setRunBooting: () => Effect.void,
      setRunRunning: ({ messageId }) =>
        Effect.sync(() => assert.strictEqual(messageId, MessageId.make(`vm-task:${run.runId}`))),
      completeRun: () => Effect.void,
    });
    const agentLayer = Layer.mock(VmAgentStore)({
      getById: () => Effect.succeed(Option.some(agent)),
    });
    const projectionLayer = Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: () =>
        Effect.gen(function* () {
          if (busy) yield* Deferred.succeed(firstBusyCheck, undefined).pipe(Effect.ignore);
          return Option.some({
            id: threadId,
            projectId: ProjectId.make("solla-agents"),
            title: "Scheduler",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            latestTurn: busy
              ? {
                  turnId: "busy-turn",
                  state: "running",
                  requestedAt: iso,
                  startedAt: iso,
                  completedAt: null,
                  assistantMessageId: null,
                }
              : null,
            createdAt: iso,
            updatedAt: iso,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            session: null,
            latestUserMessageAt: iso,
            hasPendingApprovals: false,
            hasPendingUserInput: false,
            hasActionableProposedPlan: false,
          } as never);
        }),
    });
    const workspaceLayer = Layer.mock(VmAgentWorkspace)({ refresh: () => Effect.void });
    const engineLayer = Layer.mock(OrchestrationEngineService)({
      dispatch: (command) =>
        Effect.sync(() => {
          commands.push(command);
        }).pipe(
          Effect.andThen(Deferred.succeed(dispatched, undefined)),
          Effect.as({ sequence: 1 }),
        ),
    });
    const dependencies = Layer.mergeAll(
      storeLayer,
      agentLayer,
      projectionLayer,
      workspaceLayer,
      engineLayer,
      collaborationLayer,
    );
    const schedulerLayer = VmAgentTaskSchedulerLive.pipe(Layer.provide(dependencies));

    yield* Effect.gen(function* () {
      const scheduler = yield* VmAgentTaskScheduler;
      yield* scheduler.start();
      yield* Deferred.await(firstBusyCheck);
      assert.strictEqual(commands.length, 0);

      busy = false;
      yield* scheduler.wake();
      yield* Deferred.await(dispatched);
      assert.strictEqual(commands.length, 1);
      const command = commands[0];
      assert.strictEqual(command?.type, "thread.turn.start");
      if (command?.type === "thread.turn.start") {
        assert.strictEqual(command.threadId, threadId);
        assert.include(command.message.text, "Check dashboard");
        assert.include(command.message.text, "Summary provided");
      }
    }).pipe(Effect.provide(schedulerLayer), Effect.scoped);
  }),
);

it.effect("fails a running run whose turn never projected instead of retrying forever", () =>
  Effect.gen(function* () {
    const failed = yield* Deferred.make<void>();
    let completed: { status: string; error: string | null } | null = null;
    // A turn.start that raced an already-running turn: the command was
    // receipted, so retries dedupe to nothing and no turn ever projects.
    const stuckRun: VmAgentTaskRun = {
      ...run,
      runId: VmAgentTaskRunId.make("run-stuck"),
      status: "running",
      messageId: MessageId.make("vm-task:run-stuck"),
      startedAt: "1970-01-01T00:00:00.000Z",
    };

    const storeLayer = Layer.mock(VmAgentWorkspaceStore)({
      listRunObservations: () =>
        Effect.succeed([
          { run: stuckRun, projectionState: null, projectionTurnId: null, assistantText: null },
        ]),
      getTask: () => Effect.succeed(Option.some(task)),
      claimNextDue: () => Effect.succeed(Option.none()),
      completeRun: (input) =>
        Effect.sync(() => {
          completed = { status: input.status, error: input.error };
        }).pipe(Effect.andThen(Deferred.succeed(failed, undefined)), Effect.asVoid),
    });
    const agentLayer = Layer.mock(VmAgentStore)({
      getById: () => Effect.succeed(Option.some(agent)),
    });
    // The dedicated thread stays busy, so the launch fallback path can never
    // dispatch — only the stall detector can resolve this run.
    const projectionLayer = Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: () =>
        Effect.succeed(
          Option.some({
            latestTurn: { state: "running" },
            pendingWork: null,
          } as never),
        ),
    });
    const workspaceLayer = Layer.mock(VmAgentWorkspace)({
      refresh: () => Effect.void,
      snapshot: () => Effect.succeed({ notificationPreferences: { enabled: false } } as never),
    });
    const stallCollaborationLayer = Layer.mock(VmAgentCollaborationStore)({
      getByRunId: () => Effect.succeed(Option.none()),
      getByTaskId: () => Effect.succeed(Option.none()),
      listExpired: () => Effect.succeed([]),
      complete: () => Effect.void,
    });
    const engineLayer = Layer.mock(OrchestrationEngineService)({
      dispatch: () => Effect.succeed({ sequence: 1 } as never),
    });
    const dependencies = Layer.mergeAll(
      storeLayer,
      agentLayer,
      projectionLayer,
      workspaceLayer,
      engineLayer,
      stallCollaborationLayer,
    );
    const schedulerLayer = VmAgentTaskSchedulerLive.pipe(Layer.provide(dependencies));

    yield* Effect.gen(function* () {
      const scheduler = yield* VmAgentTaskScheduler;
      yield* scheduler.start();
      // Under the stall threshold nothing is failed; past it, the drain
      // terminalizes the run so the agent's schedule stops being starved.
      // Each stall window spends one retry, and this thread is busy so every
      // retry no-ops at the pre-flight; the run only fails once the budget is
      // gone. Waking once would just book the first retry.
      for (let attempt = 0; attempt <= MAX_RUN_START_RETRIES; attempt += 1) {
        yield* TestClock.adjust(Duration.minutes(3));
        yield* scheduler.wake();
      }
      yield* Deferred.await(failed);
      assert.strictEqual(completed?.status, "failed");
      assert.include(completed?.error ?? "", "never started");
    }).pipe(Effect.provide(schedulerLayer), Effect.scoped);
  }),
);

it.effect("fails a running run whose projected turn never left pending", () =>
  Effect.gen(function* () {
    const failed = yield* Deferred.make<void>();
    let completed: { status: string; error: string | null } | null = null;
    // Observed in the wild: the dispatch DID project a turn, but it sat in
    // `pending` with no turn id for over an hour. Keying the stall check on
    // `projectionState === null` missed it entirely — the run stayed `running`
    // and starved every later task for that agent.
    const pendingRun: VmAgentTaskRun = {
      ...run,
      runId: VmAgentTaskRunId.make("run-pending"),
      status: "running",
      messageId: MessageId.make("vm-task:run-pending"),
      startedAt: "1970-01-01T00:00:00.000Z",
    };

    const storeLayer = Layer.mock(VmAgentWorkspaceStore)({
      listRunObservations: () =>
        Effect.succeed([
          {
            run: pendingRun,
            projectionState: "pending",
            projectionTurnId: null,
            assistantText: null,
          },
        ]),
      getTask: () => Effect.succeed(Option.some(task)),
      claimNextDue: () => Effect.succeed(Option.none()),
      completeRun: (input) =>
        Effect.sync(() => {
          completed = { status: input.status, error: input.error };
        }).pipe(Effect.andThen(Deferred.succeed(failed, undefined)), Effect.asVoid),
    });
    const agentLayer = Layer.mock(VmAgentStore)({
      getById: () => Effect.succeed(Option.some(agent)),
    });
    // Deliberately NOT busy: the real case had an idle `ready` session whose
    // previous turn completed twenty minutes earlier, so this is not the
    // already-running race — and the launch fallback still cannot fire,
    // because it only handles a wholly absent projection.
    const projectionLayer = Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: () =>
        Effect.succeed(
          Option.some({
            latestTurn: { state: "completed" },
            pendingWork: null,
          } as never),
        ),
    });
    const workspaceLayer = Layer.mock(VmAgentWorkspace)({
      refresh: () => Effect.void,
      snapshot: () => Effect.succeed({ notificationPreferences: { enabled: false } } as never),
    });
    const pendingCollaborationLayer = Layer.mock(VmAgentCollaborationStore)({
      getByRunId: () => Effect.succeed(Option.none()),
      getByTaskId: () => Effect.succeed(Option.none()),
      listExpired: () => Effect.succeed([]),
      complete: () => Effect.void,
    });
    const engineLayer = Layer.mock(OrchestrationEngineService)({
      dispatch: () => Effect.succeed({ sequence: 1 } as never),
    });
    const dependencies = Layer.mergeAll(
      storeLayer,
      agentLayer,
      projectionLayer,
      workspaceLayer,
      engineLayer,
      pendingCollaborationLayer,
    );
    const schedulerLayer = VmAgentTaskSchedulerLive.pipe(Layer.provide(dependencies));

    yield* Effect.gen(function* () {
      const scheduler = yield* VmAgentTaskScheduler;
      yield* scheduler.start();
      // Each stall window spends one retry, and this thread is busy so every
      // retry no-ops at the pre-flight; the run only fails once the budget is
      // gone. Waking once would just book the first retry.
      for (let attempt = 0; attempt <= MAX_RUN_START_RETRIES; attempt += 1) {
        yield* TestClock.adjust(Duration.minutes(3));
        yield* scheduler.wake();
      }
      yield* Deferred.await(failed);
      assert.strictEqual(completed?.status, "failed");
      assert.include(completed?.error ?? "", "never started");
    }).pipe(Effect.provide(schedulerLayer), Effect.scoped);
  }),
);

for (const scenario of [
  {
    label: "notifies before terminalizing a manual run",
    schedule: null,
    state: "completed",
    order: ["notify", "complete"],
  },
  {
    label: "records a scheduled completion without alerting",
    schedule: task.schedule,
    state: "completed",
    order: ["complete"],
  },
  {
    label: "records a scheduled failure without alerting",
    schedule: task.schedule,
    state: "error",
    order: ["complete"],
  },
] as const) {
  it.effect(scenario.label, () =>
    Effect.gen(function* () {
      const order: string[] = [];
      const completed = yield* Deferred.make<void>();
      const runTask = { ...task, schedule: scenario.schedule };
      const runningRun: VmAgentTaskRun = {
        ...run,
        status: "running",
        messageId: MessageId.make(`vm-task:${run.runId}`),
        startedAt: iso,
      };
      const storeLayer = Layer.mock(VmAgentWorkspaceStore)({
        listRunObservations: () =>
          Effect.succeed([
            {
              run: runningRun,
              projectionState: scenario.state,
              projectionTurnId: "turn-completed",
              assistantText: "Dashboard summary ready.",
            },
          ]),
        getTask: () => Effect.succeed(Option.some(runTask)),
        claimNextDue: () => Effect.succeed(Option.none()),
        completeRun: () =>
          Effect.sync(() => order.push("complete")).pipe(
            Effect.andThen(Deferred.succeed(completed, undefined)),
            Effect.asVoid,
          ),
      });
      const workspaceLayer = Layer.mock(VmAgentWorkspace)({
        snapshot: () =>
          Effect.succeed({
            type: "snapshot" as const,
            vmAgentId,
            tasks: [runTask],
            runs: [runningRun],
            artifact: null,
            notifications: [],
            blockers: [],
            notificationPreferences: {
              vmAgentId,
              enabled: true,
              taskCompletions: true,
              taskFailures: true,
              agentMessages: true,
              updatedAt: iso,
            },
          }),
        notify: () => Effect.sync(() => order.push("notify")).pipe(Effect.as(true)),
        refresh: () => Effect.void,
      });
      const dependencies = Layer.mergeAll(
        storeLayer,
        workspaceLayer,
        Layer.mock(VmAgentStore)({}),
        Layer.mock(ProjectionSnapshotQuery)({}),
        Layer.mock(OrchestrationEngineService)({}),
        collaborationLayer,
      );
      const schedulerLayer = VmAgentTaskSchedulerLive.pipe(Layer.provide(dependencies));

      yield* Effect.gen(function* () {
        const scheduler = yield* VmAgentTaskScheduler;
        yield* scheduler.start();
        yield* Deferred.await(completed);
        assert.deepStrictEqual(order, [...scenario.order]);
      }).pipe(Effect.provide(schedulerLayer), Effect.scoped);
    }),
  );
}

it.effect("re-arms a pending delegation follow-up after the current turn settles", () =>
  Effect.gen(function* () {
    const workerThreadId = ThreadId.make("delegation-worker:followup");
    const followupDelegationId = VmAgentDelegationId.make("delegation-followup");
    const firstRun: VmAgentTaskRun = {
      ...run,
      status: "running",
      messageId: MessageId.make("delegation-first-message"),
      startedAt: iso,
    };
    const followupRun: VmAgentTaskRun = {
      ...run,
      runId: VmAgentTaskRunId.make("run-followup"),
      status: "queued",
    };
    const delegation = {
      delegationId: followupDelegationId,
      rootVmAgentId: vmAgentId,
      sourceVmAgentId: vmAgentId,
      targetVmAgentId: null,
      target: { kind: "ephemeral" },
      workerThreadId,
      taskId: task.taskId,
      runId: firstRun.runId,
      title: "Follow-up",
      task: "Initial delegated work.",
      completionCriteria: [],
      requestedCapabilities: [],
      status: "queued",
    } as never;
    const pendingMessage = {
      messageId: VmAgentDelegationMessageId.make("pending-followup-message"),
      delegationId: followupDelegationId,
      sequence: 2,
      sender: "source-agent",
      senderVmAgentId: vmAgentId,
      kind: "note",
      delivery: "pending",
      text: "Check the final edge case.",
      createdAt: iso,
    } as const;
    const correctionMessage = {
      ...pendingMessage,
      messageId: VmAgentDelegationMessageId.make("pending-correction-message"),
      sequence: 3,
      text: "Use Thursday rather than Friday for that check.",
    };
    const delivered = yield* Deferred.make<void>();
    const deliveredIds: string[] = [];
    const dispatched = yield* Deferred.make<void>();
    const order: string[] = [];
    let observed = false;
    let claimed = false;
    const followupTask = {
      ...task,
      schedule: { kind: "once" as const, runAt: iso },
      notificationPolicy: "never" as const,
    };
    const storeLayer = Layer.mock(VmAgentWorkspaceStore)({
      listRunObservations: () =>
        Effect.sync(() => {
          if (observed) return [];
          observed = true;
          return [
            {
              run: firstRun,
              projectionState: "completed" as const,
              projectionTurnId: "turn-first",
              assistantText: "Initial pass complete.",
            },
          ];
        }),
      getTask: () => Effect.succeed(Option.some(followupTask)),
      completeRun: () => Effect.sync(() => order.push("complete-current-run")),
      claimNextDue: () =>
        Effect.sync(() => {
          if (claimed || !order.includes("requeue-followup")) return Option.none();
          claimed = true;
          order.push("claim-followup");
          return Option.some({ task: followupTask, run: followupRun });
        }),
      setRunBooting: () => Effect.void,
      setRunRunning: () => Effect.void,
    });
    const collaborationStoreLayer = Layer.mock(VmAgentCollaborationStore)({
      getByRunId: () => Effect.succeed(Option.some(delegation)),
      getByTaskId: () => Effect.succeed(Option.some(delegation)),
      listMessages: () => Effect.succeed([pendingMessage, correctionMessage]),
      requeuePendingFollowup: () => Effect.sync(() => order.push("requeue-followup")),
      markRunClaimed: () => Effect.void,
      markRunning: () => Effect.void,
      markMessageDelivered: ({ messageId }) =>
        Effect.gen(function* () {
          deliveredIds.push(messageId);
          if (deliveredIds.length === 2) yield* Deferred.succeed(delivered, undefined);
        }),
      listExpired: () => Effect.succeed([]),
    });
    const sourceThread = {
      id: threadId,
      projectId: ProjectId.make("solla-agents"),
      title: "Scheduler",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "agent",
      latestTurn: null,
      pendingWork: null,
    };
    const projectionLayer = Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: (requestedThreadId) =>
        Effect.succeed(
          Option.some(
            requestedThreadId === workerThreadId
              ? { ...sourceThread, id: workerThreadId, isSideChat: true }
              : sourceThread,
          ) as never,
        ),
    });
    const workspaceLayer = Layer.mock(VmAgentWorkspace)({
      snapshot: () =>
        Effect.succeed({
          notificationPreferences: { enabled: false },
        } as never),
      refresh: () => Effect.void,
    });
    const engineLayer = Layer.mock(OrchestrationEngineService)({
      dispatch: (command) =>
        Effect.sync(() => {
          if (command.type === "thread.turn.start") {
            order.push("dispatch-followup");
            assert.strictEqual(command.threadId, workerThreadId);
            assert.strictEqual(command.message.delegationId, followupDelegationId);
            assert.include(command.message.text, pendingMessage.text);
            assert.include(command.message.text, correctionMessage.text);
            assert.isBelow(
              command.message.text.indexOf(pendingMessage.text),
              command.message.text.indexOf(correctionMessage.text),
            );
          }
          return { sequence: 1 };
        }).pipe(Effect.tap(() => Deferred.succeed(dispatched, undefined))),
    });
    const dependencies = Layer.mergeAll(
      storeLayer,
      collaborationStoreLayer,
      Layer.mock(VmAgentStore)({ getById: () => Effect.succeed(Option.some(agent)) }),
      projectionLayer,
      workspaceLayer,
      engineLayer,
    );
    const schedulerLayer = VmAgentTaskSchedulerLive.pipe(Layer.provide(dependencies));

    yield* Effect.gen(function* () {
      const scheduler = yield* VmAgentTaskScheduler;
      yield* scheduler.start();
      yield* Deferred.await(dispatched);
      yield* Deferred.await(delivered);
      assert.deepStrictEqual(deliveredIds, [pendingMessage.messageId, correctionMessage.messageId]);
      assert.deepStrictEqual(order, [
        "complete-current-run",
        "requeue-followup",
        "claim-followup",
        "dispatch-followup",
      ]);
    }).pipe(Effect.provide(schedulerLayer), Effect.scoped);
  }),
);

it.effect("withdraws the held prompt of delegated work that expires before it starts", () =>
  Effect.gen(function* () {
    const workerThreadId = ThreadId.make("delegation-worker:held");
    const runId = VmAgentTaskRunId.make("run-held-delegation");
    const drained = yield* Deferred.make<void>();
    const order: string[] = [];
    let row: Pick<ThreadWorkObligation, "state" | "blockedReason"> = {
      state: "pending",
      blockedReason: WAITING_FOR_PROVIDER_CAPACITY_REASON,
    };
    let expired = false;
    const layer = VmAgentTaskSchedulerLiveBase.pipe(
      Layer.provide(
        Layer.mergeAll(
          collaborationUpdatesLayer,
          ServerSettingsService.layerTest(),
          Layer.mock(ThreadWorkObligationRepository)({
            getByKey: () => Effect.sync(() => Option.some(row as ThreadWorkObligation)),
          }),
          Layer.mock(VmAgentCollaborationStore)({
            listExpired: () =>
              Effect.sync(() =>
                expired
                  ? []
                  : [
                      {
                        delegationId: VmAgentDelegationId.make("delegation-held"),
                        workerThreadId,
                        targetVmAgentId: null,
                        runId,
                      } as never,
                    ],
              ),
            cancel: () =>
              Effect.sync(() => {
                expired = true;
                order.push("expire");
              }),
          }),
          Layer.mock(VmAgentWorkspaceStore)({
            listRunObservations: () => Effect.succeed([]),
            claimNextDue: () => Deferred.succeed(drained, undefined).pipe(Effect.as(Option.none())),
          }),
          Layer.mock(VmAgentStore)({}),
          Layer.mock(ProjectionSnapshotQuery)({
            getThreadShellById: () =>
              Effect.succeed(Option.some({ session: null, latestTurn: null } as never)),
          }),
          Layer.mock(VmAgentWorkspace)({}),
          Layer.mock(OrchestrationEngineService)({
            dispatch: (command) =>
              Effect.sync(() => {
                order.push(command.type);
                if (command.type === "thread.queued-message.remove") {
                  assert.strictEqual(command.threadId, workerThreadId);
                  assert.strictEqual(command.messageId, `vm-task:${runId}`);
                  row = { state: "cancelled", blockedReason: QUEUED_MESSAGE_REMOVED_REASON };
                }
                return { sequence: order.length };
              }),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const scheduler = yield* VmAgentTaskScheduler;
      yield* scheduler.start();
      yield* Deferred.await(drained);
      assert.deepStrictEqual(order, ["thread.queued-message.remove", "expire"]);
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);

for (const ownership of ["worker", "legacy-owned", "legacy-unrelated"] as const) {
  it.effect(`expires ${ownership} delegated work without interrupting unrelated turns`, () =>
    Effect.gen(function* () {
      const expiredThreadId = ThreadId.make("delegation-worker:expired");
      const expiredDelegationId = VmAgentDelegationId.make("delegation-expired");
      const expiredDelegation = {
        delegationId: expiredDelegationId,
        workerThreadId: ownership === "worker" ? expiredThreadId : null,
        targetVmAgentId: ownership === "worker" ? null : VmAgentId.make("expiry-agent"),
        target: { kind: "ephemeral" },
      } as never;
      const drained = yield* Deferred.make<void>();
      const order: string[] = [];
      let listed = false;
      const collaborationStoreLayer = Layer.mock(VmAgentCollaborationStore)({
        listExpired: () =>
          Effect.sync(() => {
            if (listed) return [];
            listed = true;
            return [expiredDelegation];
          }),
        cancel: ({ delegationId, status }) =>
          Effect.sync(() => {
            assert.strictEqual(delegationId, expiredDelegationId);
            assert.strictEqual(status, "expired");
            order.push("cancel");
          }),
        getByTaskId: () => Effect.succeed(Option.none()),
        getByRunId: () => Effect.succeed(Option.none()),
      });
      const workspaceStoreLayer = Layer.mock(VmAgentWorkspaceStore)({
        listRunObservations: () => Effect.succeed([]),
        claimNextDue: () =>
          Effect.sync(() => {
            order.push("claim");
            return Option.none();
          }).pipe(Effect.tap(() => Deferred.succeed(drained, undefined))),
      });
      const projectionLayer = Layer.mock(ProjectionSnapshotQuery)({
        getActiveTurnDelegation: () =>
          Effect.succeed(
            ownership === "legacy-owned"
              ? Option.some({ delegationId: expiredDelegationId })
              : Option.none(),
          ),
        getThreadShellById: () =>
          Effect.succeed(
            Option.some({
              session: { activeTurnId: "turn-expired" },
              latestTurn: null,
            } as never),
          ),
      });
      const engineLayer = Layer.mock(OrchestrationEngineService)({
        dispatch: (command) =>
          Effect.sync(() => {
            assert.strictEqual(command.type, "thread.turn.interrupt");
            if (command.type === "thread.turn.interrupt") {
              assert.strictEqual(command.threadId, expiredThreadId);
              assert.strictEqual(command.turnId, "turn-expired");
            }
            order.push("interrupt");
            return { sequence: 1 };
          }),
      });
      const dependencies = Layer.mergeAll(
        workspaceStoreLayer,
        collaborationStoreLayer,
        Layer.mock(VmAgentStore)({
          getById: () => Effect.succeed(Option.some({ threadId: expiredThreadId } as never)),
        }),
        projectionLayer,
        Layer.mock(VmAgentWorkspace)({}),
        engineLayer,
      );
      const schedulerLayer = VmAgentTaskSchedulerLive.pipe(Layer.provide(dependencies));

      yield* Effect.gen(function* () {
        const scheduler = yield* VmAgentTaskScheduler;
        yield* scheduler.start();
        yield* Deferred.await(drained);
        assert.deepStrictEqual(
          order,
          ownership === "legacy-unrelated" ? ["cancel", "claim"] : ["cancel", "interrupt", "claim"],
        );
      }).pipe(Effect.provide(schedulerLayer), Effect.scoped);
    }),
  );
}

it.effect(
  "publishes running, message-delivery, and completion revisions to collaboration subscribers",
  () =>
    Effect.gen(function* () {
      const delegationId = VmAgentDelegationId.make("delegation-lifecycle-refresh");
      const lifecycleTask = {
        ...task,
        taskId: VmAgentTaskId.make("task-lifecycle-refresh"),
        schedule: { kind: "once" as const, runAt: iso },
        notificationPolicy: "never" as const,
      };
      let lifecycleRun = {
        ...run,
        runId: VmAgentTaskRunId.make("run-lifecycle-refresh"),
        taskId: lifecycleTask.taskId,
      };
      const identity = {
        vmAgentId,
        name: agent.name,
        handle: agent.handle,
        purpose: agent.purpose,
      };
      let delegation: VmAgentDelegation = {
        delegationId,
        rootVmAgentId: vmAgentId,
        sourceVmAgentId: vmAgentId,
        rootDelegationId: null,
        parentDelegationId: null,
        depth: 1,
        target: { kind: "agent", vmAgentId },
        targetVmAgentId: vmAgentId,
        workerThreadId: ThreadId.make(`delegation-worker:${delegationId}`),
        rootAgentSnapshot: identity,
        sourceAgentSnapshot: identity,
        targetAgentSnapshot: identity,
        taskId: lifecycleTask.taskId,
        runId: null,
        title: "Lifecycle refresh",
        task: "Verify every visible worker lifecycle transition.",
        completionCriteria: [],
        requestedCapabilities: [],
        status: "queued",
        followupCount: 1,
        messageCount: 2,
        revision: 1,
        createdAt: iso,
        startedAt: null,
        completedAt: null,
        expiresAt: "2026-08-21T20:30:00.000Z",
        updatedAt: iso,
        result: null,
        error: null,
      } as never;
      let messageDelivery: "pending" | "delivered" = "pending";
      let claimed = false;
      let completionReady = false;
      let completionObserved = false;
      const dispatched = yield* Deferred.make<void>();
      const deliveredRevision = yield* Deferred.make<void>();
      const completedRevision = yield* Deferred.make<void>();
      const observed: Array<{
        readonly revision: number;
        readonly status: string;
        readonly messageDelivery: "pending" | "delivered";
      }> = [];
      const subscribers = new Set<
        (snapshot: VmAgentCollaborationSnapshot) => Effect.Effect<void>
      >();
      const snapshot = (): VmAgentCollaborationSnapshot =>
        ({
          type: "snapshot",
          agents: [],
          delegations: [
            {
              delegation: {
                delegationId,
                revision: delegation.revision,
                status: delegation.status,
              },
              rootAgent: null,
              sourceAgent: null,
              targetAgent: null,
              latestMessage: null,
            },
          ],
        }) as never;
      const updatesLayer = Layer.mock(VmAgentCollaboration)({
        subscribe: (listener) =>
          Effect.gen(function* () {
            subscribers.add(listener);
            yield* listener(snapshot());
            return () => {
              subscribers.delete(listener);
            };
          }),
        refresh: Effect.suspend(() =>
          Effect.forEach(subscribers, (listener) => listener(snapshot()), { discard: true }),
        ),
      });
      const collaborationStoreLayer = Layer.mock(VmAgentCollaborationStore)({
        getByRunId: () => Effect.succeed(Option.some(delegation)),
        getByTaskId: () => Effect.succeed(Option.some(delegation)),
        listMessages: () =>
          Effect.succeed([
            {
              messageId: VmAgentDelegationMessageId.make("lifecycle-pending-message"),
              delegationId,
              sequence: 2,
              sender: "source-agent",
              senderVmAgentId: vmAgentId,
              kind: "note",
              delivery: messageDelivery,
              text: "Carry this follow-up into the worker turn.",
              createdAt: iso,
            },
          ]),
        listExpired: () => Effect.succeed([]),
        markRunClaimed: ({ runId, updatedAt }) =>
          Effect.sync(() => {
            delegation = {
              ...delegation,
              runId,
              revision: delegation.revision + 1,
              updatedAt,
            };
          }),
        markRunning: ({ startedAt }) =>
          Effect.sync(() => {
            delegation = {
              ...delegation,
              status: "running",
              startedAt,
              revision: delegation.revision + 1,
              updatedAt: startedAt,
            };
          }),
        markMessageDelivered: ({ updatedAt }) =>
          Effect.sync(() => {
            messageDelivery = "delivered";
            delegation = {
              ...delegation,
              revision: delegation.revision + 1,
              updatedAt,
            };
          }),
        complete: ({ completedAt }) =>
          Effect.sync(() => {
            delegation = {
              ...delegation,
              status: "completed",
              completedAt,
              revision: delegation.revision + 1,
              updatedAt: completedAt,
            };
          }),
      });
      const workspaceStoreLayer = Layer.mock(VmAgentWorkspaceStore)({
        listRunObservations: () =>
          Effect.sync(() => {
            if (!completionReady || completionObserved) return [];
            completionObserved = true;
            return [
              {
                run: lifecycleRun,
                projectionState: "completed" as const,
                projectionTurnId: "turn-lifecycle-refresh",
                assistantText: "Lifecycle complete.",
              },
            ];
          }),
        getTask: () => Effect.succeed(Option.some(lifecycleTask)),
        claimNextDue: () =>
          Effect.sync(() => {
            if (claimed) return Option.none();
            claimed = true;
            return Option.some({ task: lifecycleTask, run: lifecycleRun });
          }),
        setRunBooting: () => Effect.void,
        setRunRunning: ({ messageId, startedAt }) =>
          Effect.sync(() => {
            lifecycleRun = {
              ...lifecycleRun,
              status: "running",
              messageId,
              startedAt,
              updatedAt: startedAt,
            };
          }),
        completeRun: () => Effect.void,
        snapshot: () => Effect.succeed({ blockers: [] } as never),
      });
      const dependencies = Layer.mergeAll(
        workspaceStoreLayer,
        collaborationStoreLayer,
        updatesLayer,
        Layer.mock(VmAgentStore)({ getById: () => Effect.succeed(Option.some(agent)) }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () =>
            Effect.succeed(
              Option.some({ latestTurn: { state: "completed" }, pendingWork: null } as never),
            ),
        }),
        Layer.mock(VmAgentWorkspace)({
          refresh: () => Effect.void,
          snapshot: () => Effect.succeed({ notificationPreferences: { enabled: false } } as never),
        }),
        Layer.mock(OrchestrationEngineService)({
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type === "thread.turn.start") {
                yield* Deferred.succeed(dispatched, undefined).pipe(Effect.ignore);
              }
              return { sequence: 1 } as never;
            }),
        }),
        Layer.mock(ThreadWorkObligationRepository)({
          getByKey: () => Effect.succeed(Option.none()),
        }),
      );
      const testLayer = VmAgentTaskSchedulerLiveBase.pipe(
        Layer.provideMerge(Layer.merge(dependencies, ServerSettingsService.layerTest())),
      );

      yield* Effect.gen(function* () {
        const collaborationUpdates = yield* VmAgentCollaboration;
        const unsubscribe = yield* collaborationUpdates.subscribe((next) =>
          Effect.gen(function* () {
            const current = next.delegations[0];
            if (!current) return;
            observed.push({
              revision: current.delegation.revision,
              status: current.delegation.status,
              messageDelivery,
            });
            if (current.delegation.revision === 4) {
              yield* Deferred.succeed(deliveredRevision, undefined).pipe(Effect.ignore);
            }
            if (current.delegation.revision === 5) {
              yield* Deferred.succeed(completedRevision, undefined).pipe(Effect.ignore);
            }
          }),
        );
        const scheduler = yield* VmAgentTaskScheduler;
        yield* scheduler.start();
        yield* Deferred.await(dispatched);
        yield* Deferred.await(deliveredRevision);
        completionReady = true;
        yield* scheduler.wake();
        yield* Deferred.await(completedRevision);
        unsubscribe();

        assert.deepStrictEqual(observed, [
          { revision: 1, status: "queued", messageDelivery: "pending" },
          { revision: 2, status: "queued", messageDelivery: "pending" },
          { revision: 3, status: "running", messageDelivery: "pending" },
          { revision: 4, status: "running", messageDelivery: "delivered" },
          { revision: 5, status: "completed", messageDelivery: "delivered" },
        ]);
      }).pipe(Effect.provide(testLayer), Effect.scoped);
    }),
);

it.effect("re-dispatches a stalled run under a fresh command id so it can actually start", () =>
  Effect.gen(function* () {
    const retried = yield* Deferred.make<void>();
    const commands: OrchestrationCommand[] = [];
    // The run already posted its prompt and then stalled: the user is looking
    // at a message that says "Queued". Retrying under the original command id
    // is pointless — it was receipted, so the engine dedupes it to nothing.
    const stuckRun: VmAgentTaskRun = {
      ...run,
      runId: VmAgentTaskRunId.make("run-retry"),
      status: "running",
      messageId: MessageId.make("vm-task:run-retry"),
      startedAt: "1970-01-01T00:00:00.000Z",
    };

    const storeLayer = Layer.mock(VmAgentWorkspaceStore)({
      listRunObservations: () =>
        Effect.succeed([
          {
            run: stuckRun,
            projectionState: "pending",
            projectionTurnId: null,
            assistantText: null,
          },
        ]),
      getTask: () => Effect.succeed(Option.some(task)),
      claimNextDue: () => Effect.succeed(Option.none()),
      setRunBooting: () => Effect.void,
      setRunRunning: () => Effect.void,
      completeRun: () => Effect.void,
    });
    const agentLayer = Layer.mock(VmAgentStore)({
      getById: () => Effect.succeed(Option.some(agent)),
    });
    // The thread has gone idle, so the retry's pre-flight lets it through.
    const projectionLayer = Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: () =>
        Effect.succeed(
          Option.some({ latestTurn: { state: "completed" }, pendingWork: null } as never),
        ),
    });
    const workspaceLayer = Layer.mock(VmAgentWorkspace)({
      refresh: () => Effect.void,
      snapshot: () => Effect.succeed({ notificationPreferences: { enabled: false } } as never),
    });
    const engineLayer = Layer.mock(OrchestrationEngineService)({
      dispatch: (command: OrchestrationCommand) =>
        Effect.gen(function* () {
          commands.push(command);
          if (command.type === "thread.turn.start") yield* Deferred.succeed(retried, undefined);
          return { sequence: commands.length } as never;
        }),
    });
    const dependencies = Layer.mergeAll(
      storeLayer,
      agentLayer,
      projectionLayer,
      workspaceLayer,
      engineLayer,
      collaborationLayer,
    );
    const schedulerLayer = VmAgentTaskSchedulerLive.pipe(Layer.provide(dependencies));

    yield* Effect.gen(function* () {
      const scheduler = yield* VmAgentTaskScheduler;
      yield* scheduler.start();
      yield* TestClock.adjust(Duration.minutes(3));
      yield* scheduler.wake();
      yield* Deferred.await(retried);

      const start = commands.find((command) => command.type === "thread.turn.start");
      assert.isDefined(start);
      // Distinct from the original, or the engine's receipt swallows it.
      assert.notStrictEqual(start?.commandId, `vm-task:${stuckRun.runId}`);
      assert.include(start?.commandId ?? "", `vm-task:${stuckRun.runId}:retry:`);
      // Same message id, so the prompt already on screen is updated in place
      // rather than posted a second time.
      assert.strictEqual(
        start?.type === "thread.turn.start" ? start.message.messageId : null,
        stuckRun.messageId,
      );
    }).pipe(Effect.provide(schedulerLayer), Effect.scoped);
  }),
);

it.effect("says in the thread when a run gives up, rather than leaving it reading Queued", () =>
  Effect.gen(function* () {
    const failed = yield* Deferred.make<void>();
    const commands: OrchestrationCommand[] = [];
    const stuckRun: VmAgentTaskRun = {
      ...run,
      runId: VmAgentTaskRunId.make("run-explains"),
      status: "running",
      messageId: MessageId.make("vm-task:run-explains"),
      startedAt: "1970-01-01T00:00:00.000Z",
    };

    const storeLayer = Layer.mock(VmAgentWorkspaceStore)({
      listRunObservations: () =>
        Effect.succeed([
          {
            run: stuckRun,
            projectionState: "pending",
            projectionTurnId: null,
            assistantText: null,
          },
        ]),
      getTask: () => Effect.succeed(Option.some(task)),
      claimNextDue: () => Effect.succeed(Option.none()),
      completeRun: () => Deferred.succeed(failed, undefined).pipe(Effect.asVoid),
    });
    const agentLayer = Layer.mock(VmAgentStore)({
      getById: () => Effect.succeed(Option.some(agent)),
    });
    // Permanently busy, so every retry no-ops and the budget runs out.
    const projectionLayer = Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: () =>
        Effect.succeed(
          Option.some({ latestTurn: { state: "running" }, pendingWork: null } as never),
        ),
    });
    const workspaceLayer = Layer.mock(VmAgentWorkspace)({
      refresh: () => Effect.void,
      snapshot: () => Effect.succeed({ notificationPreferences: { enabled: false } } as never),
    });
    const engineLayer = Layer.mock(OrchestrationEngineService)({
      dispatch: (command: OrchestrationCommand) =>
        Effect.sync(() => {
          commands.push(command);
          return { sequence: commands.length } as never;
        }),
    });
    const dependencies = Layer.mergeAll(
      storeLayer,
      agentLayer,
      projectionLayer,
      workspaceLayer,
      engineLayer,
      Layer.mock(VmAgentCollaborationStore)({
        getByRunId: () => Effect.succeed(Option.none()),
        getByTaskId: () => Effect.succeed(Option.none()),
        listExpired: () => Effect.succeed([]),
        complete: () => Effect.void,
      }),
    );
    const schedulerLayer = VmAgentTaskSchedulerLive.pipe(Layer.provide(dependencies));

    yield* Effect.gen(function* () {
      const scheduler = yield* VmAgentTaskScheduler;
      yield* scheduler.start();
      for (let attempt = 0; attempt <= MAX_RUN_START_RETRIES; attempt += 1) {
        yield* TestClock.adjust(Duration.minutes(3));
        yield* scheduler.wake();
      }
      yield* Deferred.await(failed);

      // The delivery indicator is receipt-driven, so without this the prompt
      // sits on "Queued for <provider>" forever with nothing contradicting it.
      const notice = commands.find((command) => command.type === "thread.message.assistant.delta");
      assert.isDefined(notice, "expected the failure to be written into the thread");
      assert.strictEqual(
        notice?.type === "thread.message.assistant.delta" ? notice.threadId : null,
        threadId,
      );
      assert.include(
        notice?.type === "thread.message.assistant.delta" ? notice.delta : "",
        "The scheduled task did not run.",
      );
      assert.isDefined(
        commands.find((command) => command.type === "thread.message.assistant.complete"),
      );
    }).pipe(Effect.provide(schedulerLayer), Effect.scoped);
  }),
);

it.effect("gives up on a run that waited out the dispatch deadline without ever starting", () =>
  Effect.gen(function* () {
    const failed = yield* Deferred.make<void>();
    let completed: { status: string; error: string | null; turnId: string | null } | null = null;
    // Queued and never dispatched: the agent's conversation stayed busy, or it
    // was under manual control. A unique index allows one live run per agent,
    // so until this one settles every later occurrence is blocked behind it.
    const waitingRun: VmAgentTaskRun = {
      ...run,
      runId: VmAgentTaskRunId.make("run-waiting"),
      status: "queued",
      createdAt: "1970-01-01T00:00:00.000Z",
      updatedAt: "1970-01-01T00:00:00.000Z",
    };

    const storeLayer = Layer.mock(VmAgentWorkspaceStore)({
      listRunObservations: () =>
        Effect.succeed([
          { run: waitingRun, projectionState: null, projectionTurnId: null, assistantText: null },
        ]),
      getTask: () => Effect.succeed(Option.some(task)),
      claimNextDue: () => Effect.succeed(Option.none()),
      setRunBooting: () => Effect.void,
      setRunRunning: () => Effect.void,
      completeRun: (input) =>
        Effect.sync(() => {
          completed = { status: input.status, error: input.error, turnId: input.turnId };
        }).pipe(Effect.andThen(Deferred.succeed(failed, undefined)), Effect.asVoid),
    });
    const agentLayer = Layer.mock(VmAgentStore)({
      getById: () => Effect.succeed(Option.some(agent)),
    });
    const projectionLayer = Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: () =>
        Effect.succeed(
          Option.some({ latestTurn: { state: "running" }, pendingWork: null } as never),
        ),
    });
    const workspaceLayer = Layer.mock(VmAgentWorkspace)({
      refresh: () => Effect.void,
      snapshot: () => Effect.succeed({ notificationPreferences: { enabled: false } } as never),
    });
    const waitingCollaborationLayer = Layer.mock(VmAgentCollaborationStore)({
      getByRunId: () => Effect.succeed(Option.none()),
      getByTaskId: () => Effect.succeed(Option.none()),
      listExpired: () => Effect.succeed([]),
      complete: () => Effect.void,
    });
    const dependencies = Layer.mergeAll(
      storeLayer,
      agentLayer,
      projectionLayer,
      workspaceLayer,
      Layer.mock(OrchestrationEngineService)({
        dispatch: () => Effect.succeed({ sequence: 1 } as never),
      }),
      waitingCollaborationLayer,
    );
    const schedulerLayer = VmAgentTaskSchedulerLive.pipe(Layer.provide(dependencies));

    yield* Effect.gen(function* () {
      const scheduler = yield* VmAgentTaskScheduler;
      yield* scheduler.start();
      yield* TestClock.adjust(Duration.millis(RUN_DISPATCH_DEADLINE_MS));
      yield* scheduler.wake();
      yield* Deferred.await(failed);
      assert.strictEqual(completed?.status, "failed");
      // Null turn id is what tells the store the work never happened, so a
      // one-time occurrence goes back on the clock rather than being dropped.
      assert.strictEqual(completed?.turnId, null);
      assert.include(completed?.error ?? "", "never became free");
    }).pipe(Effect.provide(schedulerLayer), Effect.scoped);
  }),
);

it.effect("leaves a run that is merely waiting alone until the deadline", () =>
  Effect.gen(function* () {
    const drained = yield* Deferred.make<void>();
    let completions = 0;
    let armed = false;
    const waitingRun: VmAgentTaskRun = {
      ...run,
      runId: VmAgentTaskRunId.make("run-patient"),
      status: "queued",
      createdAt: "1970-01-01T00:00:00.000Z",
      updatedAt: "1970-01-01T00:00:00.000Z",
    };

    const storeLayer = Layer.mock(VmAgentWorkspaceStore)({
      listRunObservations: () =>
        Effect.succeed([
          { run: waitingRun, projectionState: null, projectionTurnId: null, assistantText: null },
        ]),
      getTask: () => Effect.succeed(Option.some(task)),
      // Resolved only by a drain the test armed, which it does after moving
      // the clock. The poll loop drains once a second, so waiting on any
      // earlier drain would assert against one that saw almost no elapsed
      // time — and pass however early the deadline fired.
      claimNextDue: () =>
        Effect.sync(() => Option.none()).pipe(
          Effect.tap(() => (armed ? Deferred.succeed(drained, undefined) : Effect.void)),
        ),
      setRunBooting: () => Effect.void,
      setRunRunning: () => Effect.void,
      completeRun: () => Effect.sync(() => void (completions += 1)),
    });
    const dependencies = Layer.mergeAll(
      storeLayer,
      Layer.mock(VmAgentStore)({ getById: () => Effect.succeed(Option.some(agent)) }),
      Layer.mock(ProjectionSnapshotQuery)({
        getThreadShellById: () =>
          Effect.succeed(
            Option.some({ latestTurn: { state: "running" }, pendingWork: null } as never),
          ),
      }),
      Layer.mock(VmAgentWorkspace)({
        refresh: () => Effect.void,
        // Provided so that a deadline firing early would reach completeRun and
        // be counted, rather than dying in the notification path unnoticed.
        snapshot: () => Effect.succeed({ notificationPreferences: { enabled: false } } as never),
      }),
      Layer.mock(OrchestrationEngineService)({
        dispatch: () => Effect.succeed({ sequence: 1 } as never),
      }),
      collaborationLayer,
    );
    const schedulerLayer = VmAgentTaskSchedulerLive.pipe(Layer.provide(dependencies));

    yield* Effect.gen(function* () {
      const scheduler = yield* VmAgentTaskScheduler;
      yield* scheduler.start();
      // A busy conversation is an ordinary reason to wait. Turning that into a
      // failure would replace one long wait with a column of false alarms.
      yield* TestClock.adjust(Duration.millis(RUN_DISPATCH_DEADLINE_MS - 1_000));
      armed = true;
      yield* scheduler.wake();
      yield* Deferred.await(drained);
      assert.strictEqual(completions, 0);
    }).pipe(Effect.provide(schedulerLayer), Effect.scoped);
  }),
);

it("injects open blockers into the scheduled prompt so every run starts knowing them", () => {
  const blocker = {
    blockerId: VmAgentBlockerId.make("blocker-signin"),
    vmAgentId: task.vmAgentId,
    title: "Google sign-in needs you",
    detail: "Studio shows a reCAPTCHA only a human can pass.",
    url: "https://studio.youtube.com/",
    createdAt: "2026-08-23T06:00:00.000Z",
    updatedAt: "2026-08-23T06:00:00.000Z",
    resolvedAt: null,
    resolvedBy: null,
  };
  const withBlocker = taskPrompt(task, null, undefined, [blocker]);
  assert.include(withBlocker, "Open blockers you previously reported");
  assert.include(withBlocker, "blocker-signin");
  assert.include(withBlocker, "https://studio.youtube.com/");
  assert.include(withBlocker, "resolve_blocker");
  // A clean slate stays clean — no empty section teaching the model noise.
  assert.notInclude(taskPrompt(task, null), "Open blockers");
});

it.effect(
  "fails a running run immediately without stall retries when its thread pauses on a usage limit before a turn projects",
  () =>
    Effect.gen(function* () {
      const completed = yield* Deferred.make<{
        readonly status: string;
        readonly error: string | null;
      }>();
      const runningRun: VmAgentTaskRun = {
        ...run,
        status: "running",
        messageId: MessageId.make(`vm-task:${run.runId}`),
        startedAt: iso,
      };
      const storeLayer = Layer.mock(VmAgentWorkspaceStore)({
        listRunObservations: () =>
          Effect.succeed([
            {
              run: runningRun,
              projectionState: null,
              projectionTurnId: null,
              assistantText: null,
            },
          ]),
        getTask: () => Effect.succeed(Option.some(task)),
        claimNextDue: () => Effect.succeed(Option.none()),
        completeRun: (input) =>
          Deferred.succeed(completed, { status: input.status, error: input.error }).pipe(
            Effect.asVoid,
          ),
      });
      const dependencies = Layer.mergeAll(
        storeLayer,
        Layer.mock(VmAgentStore)({ getById: () => Effect.succeed(Option.some(agent)) }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () =>
            Effect.succeed(
              Option.some({
                id: agent.threadId,
                modelSelection: { instanceId: "claudeAgent", model: "claude-opus" },
                pendingWork: null,
                session: {
                  status: "error",
                  providerInstanceId: "claudeAgent",
                  activeTurnId: null,
                  lastError: "You've hit your usage limit",
                  updatedAt: "2026-08-21T20:00:05.000Z",
                },
              } as never),
            ),
        }),
        Layer.mock(VmAgentWorkspace)({
          refresh: () => Effect.void,
          snapshot: () => Effect.succeed({ notificationPreferences: { enabled: false } } as never),
        }),
        Layer.mock(OrchestrationEngineService)({
          dispatch: () => Effect.succeed({ sequence: 1 } as never),
        }),
        collaborationLayer,
      );
      const schedulerLayer = VmAgentTaskSchedulerLive.pipe(Layer.provide(dependencies));

      yield* Effect.gen(function* () {
        const scheduler = yield* VmAgentTaskScheduler;
        yield* scheduler.start();
        const outcome = yield* Deferred.await(completed);
        assert.strictEqual(outcome.status, "failed");
        assert.include(outcome.error ?? "", "Paused on a provider usage limit (claudeAgent)");
        assert.include(outcome.error ?? "", "Do not keep retrying");
      }).pipe(Effect.provide(schedulerLayer), Effect.scoped);
    }),
);

type DeliveryRow = Pick<ThreadWorkObligation, "state" | "blockedReason">;
const HELD: DeliveryRow = { state: "pending", blockedReason: WAITING_FOR_PROVIDER_CAPACITY_REASON };
const BEHIND_TURN: DeliveryRow = {
  state: "executing",
  blockedReason: ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
};
/** What a delivery that found another turn in its chat becomes when that turn ends. */
const RETRYING: DeliveryRow = {
  state: "sleeping",
  blockedReason: "waiting for the active turn to finish before delivering the queued message",
};
const SENDING: DeliveryRow = { state: "executing", blockedReason: null };
const WITHDRAWN: DeliveryRow = { state: "cancelled", blockedReason: QUEUED_MESSAGE_REMOVED_REASON };

/**
 * A run whose prompt was posted at the start of the test clock, with the work
 * row that delivers it. `state` is what the scheduler reads, so a test moves the
 * delivery along by changing it; `log` is everything the scheduler did.
 */
const makePostedRun = () => {
  const messageId = MessageId.make("vm-task:run-posted");
  const epoch = "1970-01-01T00:00:00.000Z";
  const postedRun: VmAgentTaskRun = {
    ...run,
    runId: VmAgentTaskRunId.make("run-posted"),
    status: "running",
    messageId,
    startedAt: epoch,
    createdAt: epoch,
    updatedAt: epoch,
  };
  const state = {
    row: HELD as DeliveryRow,
    readFails: false,
    turn: null as null | {
      readonly turnId: string;
      readonly state: "running" | "completed" | "interrupted";
    },
    chatBusy: false,
    /** Set to let delivery win the race against a withdrawal. */
    refuseWithdrawal: false,
    agentStatus: "running" as VmAgent["status"],
    activeTurnId: null as string | null,
    /** Set to make the run delegated work, in the same chat. */
    delegation: null as null | { readonly completedAt: string | null },
    /** Set to have the next drain expire that delegated work. */
    expiring: false,
    /** Runs while the run is prepared, before its prompt is posted. */
    preparing: Effect.void as Effect.Effect<void>,
    /** Runs while the prompt is being posted, before it is in the queue. */
    posting: Effect.void as Effect.Effect<void>,
  };
  const delegation = () =>
    Effect.sync(() =>
      state.delegation === null
        ? Option.none()
        : Option.some({
            delegationId: VmAgentDelegationId.make("delegation-posted"),
            sourceVmAgentId: vmAgentId,
            workerThreadId: threadId,
            runId: postedRun.runId,
            target: { kind: "ephemeral", label: "Helper" },
            title: "Sort the inbox",
            task: "Sort the inbox.",
            requestedCapabilities: [],
            startedAt: epoch,
            ...state.delegation,
          } as never as VmAgentDelegation),
    );
  /** What cancelling delegated work writes: its run is no longer followed. */
  const cancelDelegation = Effect.sync(() => {
    state.delegation = { completedAt: epoch };
    live = false;
  });
  const log: string[] = [];
  const interrupts: Array<Extract<OrchestrationCommand, { type: "thread.turn.interrupt" }>> = [];
  const completions: Array<{ status: string; turnId: string | null; error: string | null }> = [];
  let live = true;
  let drained: Deferred.Deferred<void> | null = null;

  const layer = VmAgentTaskSchedulerLiveBase.pipe(
    Layer.provide(
      Layer.mergeAll(
        collaborationUpdatesLayer,
        ServerSettingsService.layerTest(),
        Layer.mock(ThreadWorkObligationRepository)({
          getByKey: (key) =>
            Effect.suspend(() => {
              assert.deepStrictEqual(key, {
                threadId,
                sourceTurnId: activeTurnWorkSourceId(messageId),
                kind: "active-turn-recovery",
              });
              return state.readFails
                ? Effect.fail(new PersistenceSqlError({ operation: "test", detail: "busy" }))
                : Effect.succeed(Option.some(state.row as ThreadWorkObligation));
            }),
        }),
        Layer.mock(VmAgentWorkspaceStore)({
          listRunObservations: () =>
            Effect.sync(() =>
              live
                ? [
                    {
                      run: postedRun,
                      projectionState: state.turn?.state ?? "pending",
                      projectionTurnId: state.turn?.turnId ?? null,
                      assistantText: null,
                    },
                  ]
                : [],
            ),
          getTask: () => Effect.succeed(Option.some(task)),
          claimNextDue: () =>
            Effect.suspend(() =>
              drained === null ? Effect.void : Deferred.succeed(drained, undefined),
            ).pipe(Effect.as(Option.none())),
          setRunRunning: () => Effect.sync(() => void log.push("restart")),
          snapshot: () => Effect.succeed({ blockers: [] } as never),
          completeRun: (input) =>
            Effect.sync(() => {
              live = false;
              log.push("complete-run");
              completions.push({ status: input.status, turnId: input.turnId, error: input.error });
            }),
        }),
        Layer.mock(VmAgentStore)({
          getById: () => Effect.sync(() => Option.some({ ...agent, status: state.agentStatus })),
        }),
        // Idle by default, so a run wrongly taken for stalled would be retried.
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () =>
            Effect.sync(() =>
              Option.some({
                latestTurn: { state: state.chatBusy ? "running" : "completed" },
                pendingWork: null,
                session: { activeTurnId: state.activeTurnId },
              } as never),
            ),
          getThreadProviderTurnForMessage: (thread, message) =>
            Effect.sync(() => {
              assert.deepStrictEqual([thread, message], [threadId, messageId]);
              return Option.fromNullOr(state.turn as never);
            }),
        }),
        Layer.mock(VmAgentWorkspace)({
          refresh: () => Effect.void,
          snapshot: () => Effect.succeed({ notificationPreferences: { enabled: false } } as never),
        }),
        Layer.mock(VmAgentCollaborationStore)({
          getByRunId: delegation,
          getByTaskId: delegation,
          markRunning: () => Effect.suspend(() => state.preparing),
          listMessages: () => Effect.succeed([]),
          listExpired: () =>
            Effect.flatMap(delegation(), (current) =>
              Effect.sync(() => (state.expiring ? Option.toArray(current) : [])),
            ),
          cancel: ({ status }) =>
            Effect.sync(() => {
              log.push(status);
              state.expiring = false;
            }).pipe(Effect.andThen(cancelDelegation)),
          listEndedRunsWithLivePrompt: () =>
            Effect.sync(() =>
              state.delegation?.completedAt != null &&
              state.row.state !== "completed" &&
              state.row.state !== "cancelled"
                ? [{ runId: postedRun.runId, threadId }]
                : [],
            ),
          complete: () => Effect.void,
        }),
        Layer.mock(OrchestrationEngineService)({
          dispatch: (command) =>
            Effect.suspend(() => {
              log.push(command.type);
              if (command.type === "thread.turn.start") {
                return state.posting.pipe(Effect.as({ sequence: log.length }));
              }
              if (command.type === "thread.turn.interrupt") {
                assert.strictEqual(command.turnId, state.activeTurnId);
                interrupts.push(command);
                if (state.turn !== null && state.turn.turnId === command.turnId) {
                  state.turn = { turnId: state.turn.turnId, state: "interrupted" };
                  state.row = { state: "cancelled", blockedReason: "interrupted" };
                }
              }
              if (command.type === "thread.queued-message.remove") {
                assert.strictEqual(command.threadId, threadId);
                assert.strictEqual(command.messageId, messageId);
                if (state.refuseWithdrawal) {
                  state.row = SENDING;
                  return Effect.fail(
                    new OrchestrationCommandInvariantError({
                      commandType: command.type,
                      detail: "This message is already being sent or has been delivered.",
                    }),
                  );
                }
                state.row = WITHDRAWN;
              }
              return Effect.succeed({ sequence: log.length });
            }),
        }),
      ),
    ),
  );

  /** Moves the clock, then waits for a drain that started after it moved. */
  const pass = (duration: Duration.Input) =>
    Effect.gen(function* () {
      const scheduler = yield* VmAgentTaskScheduler;
      yield* TestClock.adjust(duration);
      for (let drains = 0; drains < 2; drains += 1) {
        const next = yield* Deferred.make<void>();
        drained = next;
        yield* scheduler.wake();
        yield* Deferred.await(next);
      }
    });
  const start = Effect.flatMap(VmAgentTaskScheduler, (scheduler) => scheduler.start());

  const stopAgent = Effect.gen(function* () {
    state.agentStatus = "stopped";
    yield* (yield* VmAgentTaskScheduler).interruptAgent(vmAgentId);
  });

  /** The provider takes the prompt: its turn is now the one the chat is running. */
  const beginTurn = (turnId: string) => {
    state.turn = { turnId, state: "running" };
    state.activeTurnId = turnId;
  };

  return {
    layer,
    state,
    log,
    interrupts,
    completions,
    pass,
    start,
    stopAgent,
    cancelDelegation,
    beginTurn,
  };
};

const REPORTED_AS_NOT_RUN = [
  "thread.queued-message.remove",
  "thread.message.assistant.delta",
  "thread.message.assistant.complete",
  "complete-run",
];

it.effect("runs a task normally after its prompt waited for a provider slot", () =>
  Effect.gen(function* () {
    const { layer, state, log, completions, pass, start } = makePostedRun();
    yield* Effect.gen(function* () {
      yield* start;
      yield* pass("10 minutes");
      // The time it was held does not count as being stuck once it is not.
      state.row = { state: "pending", blockedReason: null };
      yield* pass("1 minute");
      assert.deepStrictEqual(log, []);
      // The slot frees while another turn has the chat, then the prompt is
      // handed over by a provider that is slow to start.
      state.row = BEHIND_TURN;
      yield* pass("5 minutes");
      // That turn ended, but its slot went to other work before the retry.
      state.row = RETRYING;
      yield* pass("5 minutes");
      assert.deepStrictEqual(log, []);
      state.row = SENDING;
      yield* pass("3 minutes");
      state.turn = { turnId: "turn-late", state: "running" };
      yield* pass("1 minute");
      assert.deepStrictEqual(log, []);

      state.turn = { turnId: "turn-late", state: "completed" };
      yield* pass("1 second");
      assert.deepStrictEqual(log, ["complete-run"]);
      assert.deepStrictEqual(completions, [
        { status: "completed", turnId: "turn-late", error: null },
      ]);
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);

for (const { wait, row, detail } of [
  { wait: "a provider slot", row: HELD, detail: "No provider slot came free" },
  { wait: "another turn in its chat", row: BEHIND_TURN, detail: "never became free" },
  { wait: "its delivery to be retried", row: RETRYING, detail: "still being retried" },
]) {
  it.effect(`withdraws a prompt that waited an hour for ${wait} before reporting it`, () =>
    Effect.gen(function* () {
      const { layer, state, log, completions, pass, start } = makePostedRun();
      state.row = row;
      yield* Effect.gen(function* () {
        yield* start;
        yield* pass(RUN_DISPATCH_DEADLINE_MS - 1_000);
        assert.deepStrictEqual(log, []);

        yield* pass("1 second");
        assert.deepStrictEqual(log, REPORTED_AS_NOT_RUN);
        assert.strictEqual(completions[0]?.status, "failed");
        // Null is what puts a one-time task back on the clock.
        assert.strictEqual(completions[0]?.turnId, null);
        assert.include(completions[0]?.error ?? "", detail);
        assert.deepStrictEqual(state.row, WITHDRAWN);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );
}

it.effect("does not report a run whose delivery began as its wait ran out", () =>
  Effect.gen(function* () {
    const { layer, state, log, completions, pass, start } = makePostedRun();
    state.refuseWithdrawal = true;
    yield* Effect.gen(function* () {
      yield* start;
      yield* pass(RUN_DISPATCH_DEADLINE_MS);
      yield* pass("5 minutes");
      assert.deepStrictEqual(log, ["thread.queued-message.remove"]);

      state.turn = { turnId: "turn-just-in-time", state: "completed" };
      yield* pass("1 second");
      assert.deepStrictEqual(completions, [
        { status: "completed", turnId: "turn-just-in-time", error: null },
      ]);
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);

it.effect("settles a delivered prompt that joined another turn once the chat is idle", () =>
  Effect.gen(function* () {
    const { layer, state, log, completions, pass, start } = makePostedRun();
    state.row = { state: "completed", blockedReason: null };
    state.chatBusy = true;
    yield* Effect.gen(function* () {
      yield* start;
      yield* pass("5 minutes");
      assert.deepStrictEqual(log, []);

      state.chatBusy = false;
      yield* pass("1 second");
      assert.deepStrictEqual(log, ["complete-run"]);
      assert.deepStrictEqual(completions, [{ status: "completed", turnId: null, error: null }]);
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);

it.effect("reports a prompt that was already withdrawn at once, without a retry", () =>
  Effect.gen(function* () {
    const { layer, state, log, pass, start } = makePostedRun();
    state.row = WITHDRAWN;
    yield* Effect.gen(function* () {
      yield* start;
      yield* pass("1 second");
      assert.deepStrictEqual(log, REPORTED_AS_NOT_RUN.slice(1));
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);

it.effect("reports nothing while it cannot tell whether the prompt is still queued", () =>
  Effect.gen(function* () {
    const { layer, state, log, pass, start } = makePostedRun();
    state.readFails = true;
    yield* Effect.gen(function* () {
      yield* start;
      yield* pass(RUN_DISPATCH_DEADLINE_MS);
      assert.deepStrictEqual(log, []);

      state.readFails = false;
      yield* pass("1 second");
      assert.deepStrictEqual(log, REPORTED_AS_NOT_RUN);
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);

it.effect("retries a prompt that is queued but not held, then withdraws and reports it", () =>
  Effect.gen(function* () {
    const { layer, state, log, completions, pass, start } = makePostedRun();
    state.row = { state: "pending", blockedReason: null };
    yield* Effect.gen(function* () {
      yield* start;
      yield* pass("1 minute");
      assert.deepStrictEqual(log, []);

      yield* pass("5 minutes");
      const retries = Array.from({ length: MAX_RUN_START_RETRIES }, () => [
        "restart",
        "thread.turn.start",
      ]).flat();
      assert.deepStrictEqual(log, [...retries, ...REPORTED_AS_NOT_RUN]);
      assert.include(completions[0]?.error ?? "", "never started");
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);

it.effect("withdraws the held prompt of a stopped agent and settles its run", () =>
  Effect.gen(function* () {
    const { layer, state, log, completions, pass, start, stopAgent } = makePostedRun();
    yield* Effect.gen(function* () {
      yield* start;
      yield* pass("1 minute");
      assert.deepStrictEqual(log, []);

      yield* stopAgent;
      assert.deepStrictEqual(log, REPORTED_AS_NOT_RUN);
      assert.deepStrictEqual(state.row, WITHDRAWN);
      assert.strictEqual(completions[0]?.status, "failed");
      // Null is what keeps a one-time task on the schedule.
      assert.strictEqual(completions[0]?.turnId, null);
      assert.include(completions[0]?.error ?? "", "The agent is stopped");
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);

it.effect(
  "withdraws a stopped agent's queued prompt before interrupting the turn ahead of it",
  () =>
    Effect.gen(function* () {
      const { layer, state, log, stopAgent } = makePostedRun();
      state.row = BEHIND_TURN;
      state.activeTurnId = "turn-ahead";
      yield* stopAgent.pipe(Effect.provide(layer));
      assert.deepStrictEqual(log, [...REPORTED_AS_NOT_RUN, "thread.turn.interrupt"]);
    }),
);

it.effect("only interrupts a stopped agent whose scheduled turn is running", () =>
  Effect.gen(function* () {
    const { layer, state, log, completions, stopAgent } = makePostedRun();
    // Even without a delivered row, a turn proves that the prompt arrived.
    state.row = HELD;
    state.turn = { turnId: "turn-own", state: "running" };
    state.activeTurnId = "turn-own";
    yield* stopAgent.pipe(Effect.provide(layer));
    assert.deepStrictEqual(log, ["thread.turn.interrupt"]);
    assert.deepStrictEqual(completions, []);
  }),
);

it.effect("does not report a stopped agent's run whose delivery had just begun", () =>
  Effect.gen(function* () {
    const { layer, state, log, completions, stopAgent } = makePostedRun();
    state.refuseWithdrawal = true;
    yield* stopAgent.pipe(Effect.provide(layer));
    assert.deepStrictEqual(log, ["thread.queued-message.remove"]);
    assert.deepStrictEqual(completions, []);
  }),
);

it.effect(
  "still interrupts when the queued prompt cannot be read, then settles the run later",
  () =>
    Effect.gen(function* () {
      const { layer, state, log, pass, start, stopAgent } = makePostedRun();
      state.readFails = true;
      state.activeTurnId = "turn-ahead";
      yield* Effect.gen(function* () {
        yield* start;
        yield* stopAgent;
        yield* pass("1 second");
        assert.deepStrictEqual(log, ["thread.turn.interrupt"]);

        state.readFails = false;
        yield* pass("1 second");
        assert.deepStrictEqual(log, ["thread.turn.interrupt", ...REPORTED_AS_NOT_RUN]);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
);

/** Starts a run again and holds it while its prompt is being posted. */
const holdWhilePosting = (posted: ReturnType<typeof makePostedRun>) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    posted.state.row = { state: "pending", blockedReason: null };
    posted.state.posting = Deferred.succeed(reached, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.andThen(
        Effect.sync(() => {
          posted.state.row = HELD;
          posted.log.push("prompt-queued");
        }),
      ),
    );
    yield* posted.start;
    yield* posted.pass("2 minutes");
    yield* Deferred.await(reached);
    return { release: Deferred.succeed(release, undefined) };
  });

it.effect("withdraws a prompt that was being posted when its agent was stopped", () =>
  Effect.gen(function* () {
    const posted = makePostedRun();
    yield* Effect.gen(function* () {
      const { release } = yield* holdWhilePosting(posted);
      const stopping = yield* posted.stopAgent.pipe(Effect.forkChild({ startImmediately: true }));
      yield* release;
      yield* Fiber.join(stopping);
      assert.deepStrictEqual(posted.log, [
        "restart",
        "thread.turn.start",
        "prompt-queued",
        ...REPORTED_AS_NOT_RUN,
      ]);
    }).pipe(Effect.provide(posted.layer), Effect.scoped);
  }),
);

it.effect("withdraws a prompt that was being posted when its delegated work was cancelled", () =>
  Effect.gen(function* () {
    const posted = makePostedRun();
    posted.state.delegation = { completedAt: null };
    yield* Effect.gen(function* () {
      const { release } = yield* holdWhilePosting(posted);
      yield* posted.cancelDelegation;
      yield* release;
      yield* posted.pass("1 second");
      assert.deepStrictEqual(posted.log, [
        "restart",
        "thread.turn.start",
        "prompt-queued",
        "thread.queued-message.remove",
      ]);
      assert.deepStrictEqual(posted.state.row, WITHDRAWN);
    }).pipe(Effect.provide(posted.layer), Effect.scoped);
  }),
);

it.effect("never posts the prompt of delegated work cancelled while it was being prepared", () =>
  Effect.gen(function* () {
    const { layer, state, log, completions, pass, start } = makePostedRun();
    state.row = { state: "pending", blockedReason: null };
    state.delegation = { completedAt: null };
    // The run is still live: this cancel came before the two were linked.
    state.preparing = Effect.sync(() => {
      state.delegation = { completedAt: iso };
    });
    yield* Effect.gen(function* () {
      yield* start;
      yield* pass("2 minutes");
      yield* pass("1 second");
      // Its first attempt was still queued, so that is taken back too.
      assert.deepStrictEqual(log, ["restart", "complete-run", "thread.queued-message.remove"]);
      assert.strictEqual(completions[0]?.status, "cancelled");
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);

/** The one interrupt that ends a run whose turn began after it was given up on. */
const assertOwnTurnInterrupted = (
  { interrupts }: Pick<ReturnType<typeof makePostedRun>, "interrupts">,
  turnId: string,
) => {
  assert.strictEqual(interrupts.length, 1);
  assert.strictEqual(interrupts[0]?.threadId, threadId);
  assert.strictEqual(interrupts[0]?.turnId, turnId);
  assert.isTrue(interrupts[0]?.keepQueuedMessages);
};

it.effect("interrupts a run whose agent was stopped while its prompt was being sent", () =>
  Effect.gen(function* () {
    const posted = makePostedRun();
    const { layer, state, log, completions, pass, start, stopAgent, beginTurn } = posted;
    state.refuseWithdrawal = true;
    yield* Effect.gen(function* () {
      yield* start;
      yield* stopAgent;
      // Nothing to interrupt yet, and no second try at taking the prompt back.
      yield* pass("10 seconds");
      assert.deepStrictEqual(log, ["thread.queued-message.remove"]);

      beginTurn("turn-late");
      yield* pass("10 seconds");
      assertOwnTurnInterrupted(posted, "turn-late");
      assert.deepStrictEqual(log, [
        "thread.queued-message.remove",
        "thread.turn.interrupt",
        "complete-run",
      ]);
      assert.strictEqual(completions[0]?.status, "cancelled");
      assert.strictEqual(completions[0]?.turnId, "turn-late");
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);

it.effect("interrupts a stopped agent's run that was being sent when the server restarted", () =>
  Effect.gen(function* () {
    const posted = makePostedRun();
    const { layer, state, log, pass, start, beginTurn } = posted;
    // This process never saw the stop, only an agent that is stopped.
    state.agentStatus = "stopped";
    state.row = SENDING;
    yield* Effect.gen(function* () {
      yield* start;
      yield* pass("1 second");
      assert.deepStrictEqual(log, []);
      beginTurn("turn-late");
      yield* pass("1 second");
      assertOwnTurnInterrupted(posted, "turn-late");
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);

it.effect("leaves a run alone when its agent is started again before its turn is known", () =>
  Effect.gen(function* () {
    const { layer, state, log, completions, pass, start, stopAgent, beginTurn } = makePostedRun();
    state.refuseWithdrawal = true;
    yield* Effect.gen(function* () {
      yield* start;
      yield* stopAgent;
      state.agentStatus = "running";
      beginTurn("turn-wanted");
      yield* pass("1 minute");
      assert.deepStrictEqual(log, ["thread.queued-message.remove"]);

      state.turn = { turnId: "turn-wanted", state: "completed" };
      yield* pass("1 second");
      assert.strictEqual(completions[0]?.status, "completed");
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);

for (const ending of ["cancelled", "expired"] as const) {
  it.effect(`interrupts delegated work that was ${ending} while its prompt was being sent`, () =>
    Effect.gen(function* () {
      const posted = makePostedRun();
      const { layer, state, log, pass, start, cancelDelegation, beginTurn } = posted;
      state.delegation = { completedAt: null };
      state.row = SENDING;
      state.refuseWithdrawal = true;
      yield* Effect.gen(function* () {
        yield* start;
        if (ending === "expired") state.expiring = true;
        else yield* cancelDelegation;
        yield* pass("10 seconds");
        const before = ending === "expired" ? ["thread.queued-message.remove", "expired"] : [];
        assert.deepStrictEqual(log, before);

        beginTurn("turn-late");
        yield* pass("10 seconds");
        assertOwnTurnInterrupted(posted, "turn-late");
        assert.deepStrictEqual(log, [...before, "thread.turn.interrupt"]);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );
}

it.effect("withdraws cancelled work whose prompt goes back to waiting instead of starting", () =>
  Effect.gen(function* () {
    const { layer, state, log, pass, start, cancelDelegation } = makePostedRun();
    state.delegation = { completedAt: null };
    state.row = SENDING;
    yield* Effect.gen(function* () {
      yield* start;
      yield* cancelDelegation;
      yield* pass("1 second");
      assert.deepStrictEqual(log, []);

      state.row = RETRYING;
      yield* pass("10 seconds");
      assert.deepStrictEqual(log, ["thread.queued-message.remove"]);
      assert.deepStrictEqual(state.row, WITHDRAWN);
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);

for (const ending of ["stopped", "cancelled"] as const) {
  it.effect(`never interrupts another turn in the chat of ${ending} work`, () =>
    Effect.gen(function* () {
      const { layer, state, interrupts, pass, start, cancelDelegation } = makePostedRun();
      state.row = SENDING;
      if (ending === "cancelled") state.delegation = { completedAt: null };
      yield* Effect.gen(function* () {
        yield* start;
        if (ending === "cancelled") yield* cancelDelegation;
        else state.agentStatus = "stopped";
        // Someone else's turn has the chat while this prompt has none of its own.
        state.activeTurnId = "turn-owner";
        yield* pass("10 seconds");
        assert.deepStrictEqual(interrupts, []);

        // Its own turn is on record, but the chat has moved on to another one.
        state.turn = { turnId: "turn-late", state: "running" };
        yield* pass("10 seconds");
        assert.deepStrictEqual(interrupts, []);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );
}
