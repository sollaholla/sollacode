import {
  DEFAULT_VM_AGENT_DELEGATION_LIMITS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
  VmAgentDelegationId,
  VmAgentId,
  VmAgentTaskId,
  VmAgentTaskRunId,
  type OrchestrationThreadShell,
  type VmAgent,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentCollaborationStore } from "../../../persistence/Services/VmAgentCollaborations.ts";
import { VmAgentScheduledSideChatStore } from "../../../persistence/Services/VmAgentScheduledSideChats.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import {
  type DelegateVmAgentWorkInput,
  VmAgentCollaboration,
} from "../../../vm/VmAgentCollaboration.ts";
import { VmAgentTaskScheduler } from "../../../vm/VmAgentTaskScheduler.ts";
import { handleAgentCollaboration } from "./handlers.ts";

const sourceAgentId = VmAgentId.make("agent-collaboration-source");
const targetAgentId = VmAgentId.make("agent-collaboration-target");
const sourceThreadId = ThreadId.make("thread-collaboration-source");
const workerThreadId = ThreadId.make("thread-collaboration-worker");
const agentSideChatThreadId = ThreadId.make("thread-collaboration-agent-side-chat");
const plainThreadId = ThreadId.make("thread-collaboration-plain");
const delegationId = VmAgentDelegationId.make("delegation-collaboration-test");
const iso = "2026-08-21T20:00:00.000Z";

const sourceAgent = {
  vmAgentId: sourceAgentId,
  threadId: sourceThreadId,
  controlMode: "agent",
  icon: null,
} as VmAgent;
const delegation = {
  delegationId,
  rootVmAgentId: sourceAgentId,
  sourceVmAgentId: sourceAgentId,
  targetVmAgentId: null,
  status: "running",
  effectiveLimits: { ...DEFAULT_VM_AGENT_DELEGATION_LIMITS },
} as never;
const receipt = {
  operation: "delegate",
  delegationId,
  status: "queued",
  revision: 1,
  acceptedAt: iso,
} as const;

const invocation = (
  threadId: ThreadId,
  capabilities = new Set<McpInvocationContext.McpCapability>(["collaboration"]),
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-agent-collaboration"),
  threadId,
  providerSessionId: `provider-session:${threadId}`,
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities,
  issuedAt: 1,
});

/** Both the worker and the user's side chat hang off the source agent's chat. */
const sideChatParents = new Map<ThreadId, ThreadId>([
  [workerThreadId, sourceThreadId],
  [agentSideChatThreadId, sourceThreadId],
]);

const makeHarness = (
  options: {
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly extraAgents?: ReadonlyArray<VmAgent>;
    readonly extraThreads?: ReadonlyMap<ThreadId, OrchestrationThreadShell>;
  } = {},
) => {
  const delegated: Array<{ readonly source: VmAgentId; readonly input: DelegateVmAgentWorkInput }> =
    [];
  let wakeCount = 0;
  const allAgents = [sourceAgent, ...(options.extraAgents ?? [])];
  const agentStore = Layer.mock(VmAgentStore)({
    list: () => Effect.succeed(allAgents),
    getById: (id) =>
      Effect.succeed(Option.fromNullishOr(allAgents.find((entry) => entry.vmAgentId === id))),
    getByThreadId: (threadId) =>
      Effect.succeed(Option.fromNullishOr(allAgents.find((entry) => entry.threadId === threadId))),
  });
  const collaborationStore = Layer.mock(VmAgentCollaborationStore)({
    getById: (id) => Effect.succeed(id === delegationId ? Option.some(delegation) : Option.none()),
    getByWorkerThreadId: (threadId) =>
      Effect.succeed(threadId === workerThreadId ? Option.some(delegation) : Option.none()),
    countActiveForRoot: () =>
      Effect.succeed({ pendingApproval: 0, queued: 1, running: 1, waitingInput: 0 }),
  });
  const projection = Layer.mock(ProjectionSnapshotQuery)({
    getThreadShellById: (threadId) =>
      Effect.succeed(
        options.extraThreads?.has(threadId)
          ? Option.some(options.extraThreads.get(threadId)!)
          : Option.fromNullishOr(sideChatParents.get(threadId)).pipe(
              Option.map(
                (parent) =>
                  ({
                    id: threadId,
                    isSideChat: true,
                    sideChatParentThreadId: parent,
                  }) as OrchestrationThreadShell,
              ),
            ),
      ),
  });
  const providerRegistry = Layer.mock(ProviderRegistry)({
    getProviders: Effect.succeed(options.providers ?? []),
  });
  const collaboration = Layer.mock(VmAgentCollaboration)({
    delegate: (source, input) =>
      Effect.sync(() => {
        delegated.push({ source, input });
        return { delegation, receipt } as never;
      }),
    snapshotForAgent: () =>
      Effect.succeed({
        type: "snapshot",
        hasMoreAgents: true,
        hasMoreDelegations: true,
        agents: [
          { vmAgentId: sourceAgentId },
          { vmAgentId: targetAgentId },
          { vmAgentId: VmAgentId.make("unrelated-agent") },
        ],
        delegations: [
          {
            delegation,
            rootAgent: null,
            sourceAgent: null,
            targetAgent: null,
            latestMessage: null,
          },
        ],
      } as never),
    snapshot: () =>
      Effect.succeed({
        type: "snapshot",
        hasMoreAgents: false,
        agents: [{ vmAgentId: sourceAgentId }, { vmAgentId: targetAgentId }],
        delegations: [{ delegation }],
      } as never),
  });
  const scheduler = Layer.mock(VmAgentTaskScheduler)({
    wake: () => Effect.sync(() => void (wakeCount += 1)),
  });
  return {
    delegated,
    wakeCount: () => wakeCount,
    layer: Layer.mergeAll(
      agentStore,
      collaborationStore,
      projection,
      providerRegistry,
      collaboration,
      scheduler,
    ),
  };
};

type Services =
  | VmAgentStore
  | VmAgentCollaborationStore
  | ProjectionSnapshotQuery
  | ProviderRegistry
  | VmAgentCollaboration
  | VmAgentTaskScheduler;

const run = <A, E>(
  effect: Effect.Effect<A, E, McpInvocationContext.McpInvocationContext | Services>,
  layer: Layer.Layer<Services>,
  threadId: ThreadId,
) =>
  effect.pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(threadId)),
    Effect.provide(layer),
  );

it.effect("derives the delegation source from the credential-bound VM agent", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const result = yield* run(
      handleAgentCollaboration({
        action: "delegate",
        targetKind: "agent",
        targetVmAgentId: targetAgentId,
        title: "Review state",
        task: "Review the state machine.",
        idempotencyKey: "review-state-v1",
      }),
      harness.layer,
      sourceThreadId,
    );
    assert.strictEqual(result.receipt?.delegationId, delegationId);
    assert.strictEqual(harness.delegated[0]?.source, sourceAgentId);
    assert.deepStrictEqual(harness.delegated[0]?.input.target, {
      kind: "agent",
      vmAgentId: targetAgentId,
    });
    assert.strictEqual(harness.wakeCount(), 1);
  }),
);

it.effect("passes the person's requested worker ceiling through and reports slot use", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const result = yield* run(
      handleAgentCollaboration({
        action: "delegate",
        targetKind: "ephemeral",
        workerLabel: "animation pass",
        title: "Animate the lamp",
        task: "Animate the lamp swinging.",
        idempotencyKey: "animate-lamp-v1",
        requestedMaxActiveChildren: 6,
      }),
      harness.layer,
      sourceThreadId,
    );
    assert.strictEqual(harness.delegated[0]?.input.requestedMaxActiveChildren, 6);
    assert.deepStrictEqual(result.workerSlots, {
      limit: DEFAULT_VM_AGENT_DELEGATION_LIMITS.maxChildDelegations,
      raisableTo: 12,
      pendingApproval: 0,
      queued: 1,
      running: 1,
      waitingInput: 0,
    });
    assert.include(result.status, "Worker slots 2 of 3 in use (1 running, 1 queued");
  }),
);

it.effect("prevents an ephemeral worker from creating a grandchild", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const error = yield* Effect.flip(
      run(
        handleAgentCollaboration({
          action: "delegate",
          targetKind: "ephemeral",
          title: "Nested work",
          task: "Create another worker.",
          idempotencyKey: "nested-work-v1",
        }),
        harness.layer,
        workerThreadId,
      ),
    );
    assert.strictEqual(error._tag, "AgentCollaborationInvalidInputError");
    assert.strictEqual(harness.delegated.length, 0);
  }),
);

it.effect("limits an ephemeral worker's discovery to its own delegation family", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const result = yield* run(
      handleAgentCollaboration({ action: "list_agents" }),
      harness.layer,
      workerThreadId,
    );
    assert.deepStrictEqual(
      result.agents?.map((agent) => agent.vmAgentId),
      [sourceAgentId],
    );
  }),
);

it.effect("reports bounded agent and work lists to the calling agent", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const agents = yield* run(
      handleAgentCollaboration({ action: "list_agents" }),
      harness.layer,
      sourceThreadId,
    );
    const work = yield* run(
      handleAgentCollaboration({ action: "list_work" }),
      harness.layer,
      sourceThreadId,
    );

    assert.isTrue(agents.hasMoreAgents);
    assert.isTrue(work.hasMoreWork);
  }),
);

it.effect("acts as the owning agent from one of the agent's side chats", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    yield* run(
      handleAgentCollaboration({
        action: "delegate",
        targetKind: "agent",
        targetVmAgentId: targetAgentId,
        title: "Review state",
        task: "Review the state machine.",
        idempotencyKey: "review-state-side-chat",
      }),
      harness.layer,
      agentSideChatThreadId,
    );
    assert.strictEqual(harness.delegated[0]?.source, sourceAgentId);
  }),
);

it.effect("keeps a delegated worker a worker though it is a side chat of the agent", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    // Resolving the worker through its parent would make it the agent, free to
    // create grandchildren.
    const error = yield* Effect.flip(
      run(
        handleAgentCollaboration({
          action: "delegate",
          targetKind: "agent",
          targetVmAgentId: targetAgentId,
          title: "Nested work",
          task: "Hand this on.",
          idempotencyKey: "nested-agent-work",
        }),
        harness.layer,
        workerThreadId,
      ),
    );
    assert.strictEqual(error._tag, "AgentCollaborationInvalidInputError");
    assert.strictEqual(harness.delegated.length, 0);
  }),
);

it.effect("shows any chat the agent roster and points it at workspace_consult", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const result = yield* run(
      handleAgentCollaboration({ action: "list_agents" }),
      harness.layer,
      plainThreadId,
    );
    assert.deepStrictEqual(
      result.agents?.map((agent) => agent.vmAgentId),
      [sourceAgentId, targetAgentId],
    );
    assert.isUndefined(result.work);
    assert.include(result.status, "workspace_consult");

    for (const action of [
      "list_work",
      "delegate",
      "read_work",
      "send_message",
      "cancel",
    ] as const) {
      const error = yield* Effect.flip(
        run(
          handleAgentCollaboration({ action, delegationId, message: "hi" }),
          harness.layer,
          plainThreadId,
        ),
      );
      assert.strictEqual(error._tag, "AgentCollaborationNoActorError");
      assert.include(error.message, "workspace_consult ask");
    }
    assert.strictEqual(harness.delegated.length, 0);
  }),
);

it.effect(
  "refuses delegating to a target agent paused on a usage limit and exposes paused status in list_agents",
  () =>
    Effect.gen(function* () {
      const targetThreadId = ThreadId.make("thread-collaboration-target");
      const targetAgent = {
        vmAgentId: targetAgentId,
        name: "Ops Agent",
        threadId: targetThreadId,
        controlMode: "agent",
        icon: null,
      } as VmAgent;
      const pausedTargetThread = {
        id: targetThreadId,
        title: "Ops Agent",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
        latestTurn: {
          turnId: "turn-1",
          state: "error",
          requestedAt: iso,
          startedAt: iso,
          completedAt: iso,
          assistantMessageId: null,
        },
        pendingWork: null,
        session: {
          threadId: targetThreadId,
          status: "error",
          providerName: "Claude",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "auto",
          activeTurnId: null,
          lastError: "You've hit your usage limit",
          updatedAt: iso,
        },
      } as unknown as OrchestrationThreadShell;
      const harness = makeHarness({
        extraAgents: [targetAgent],
        extraThreads: new Map([[targetThreadId, pausedTargetThread]]),
        providers: [
          {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Claude",
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated", label: "Work" },
            checkedAt: iso,
            availability: "available",
            accountUsageReportedAt: iso,
            accountUsage: {
              rate_limits: {
                seven_day: { utilization: 100, resets_at: "2099-08-20T12:00:00.000Z" },
              },
            },
            models: [],
            slashCommands: [],
            skills: [],
          },
        ],
      });

      const listed = yield* run(
        handleAgentCollaboration({ action: "list_agents" }),
        harness.layer,
        plainThreadId,
      );
      const targetRow = listed.agents?.find((entry) => entry.vmAgentId === targetAgentId);
      assert.strictEqual(targetRow?.pausedOnUsageLimit, true);
      assert.strictEqual(targetRow?.usageLimit?.resetsAt, "2099-08-20T12:00:00.000Z");
      assert.include(listed.status, "1 paused on a usage limit");

      const refused = yield* Effect.flip(
        run(
          handleAgentCollaboration({
            action: "delegate",
            targetKind: "agent",
            targetVmAgentId: targetAgentId,
            title: "Check logs",
            task: "Inspect errors",
            idempotencyKey: "paused-target-1",
          }),
          harness.layer,
          sourceThreadId,
        ),
      );
      assert.strictEqual(refused._tag, "AgentCollaborationRefusedError");
      if (refused._tag !== "AgentCollaborationRefusedError") return;
      assert.strictEqual(refused.code, "usage_limit");
      assert.strictEqual(refused.usageLimit?.providerInstanceId, "claudeAgent");
      assert.include(refused.message, "Do not keep retrying");
      assert.strictEqual(harness.delegated.length, 0);
    }),
);

it.effect(
  "refuses ephemeral delegation on an exhausted provider and follow-up send_message on a paused worker, and exposes pause info in read_work",
  () =>
    Effect.gen(function* () {
      const resetAt = "2099-08-20T12:00:00.000Z";
      const sourceThread = {
        id: sourceThreadId,
        title: "Source Agent",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
        latestTurn: null,
        pendingWork: null,
        session: null,
      } as unknown as OrchestrationThreadShell;
      const pausedWorker = {
        id: workerThreadId,
        title: "Worker: Check logs",
        isSideChat: true,
        sideChatParentThreadId: sourceThreadId,
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
        latestTurn: {
          turnId: "turn-w1",
          state: "error",
          requestedAt: iso,
          startedAt: iso,
          completedAt: iso,
          assistantMessageId: null,
        },
        pendingWork: null,
        session: {
          threadId: workerThreadId,
          status: "error",
          providerName: "Claude",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "auto",
          activeTurnId: null,
          lastError: "You've hit your usage limit",
          updatedAt: iso,
        },
      } as unknown as OrchestrationThreadShell;
      const workerDelegation = {
        delegationId,
        rootVmAgentId: sourceAgentId,
        sourceVmAgentId: sourceAgentId,
        targetVmAgentId: null,
        workerThreadId,
        title: "Check logs",
        status: "running",
      } as never;
      const providers: ReadonlyArray<ServerProvider> = [
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated", label: "Work" },
          checkedAt: iso,
          availability: "available",
          accountUsageReportedAt: iso,
          accountUsage: {
            rate_limits: { seven_day: { utilization: 100, resets_at: resetAt } },
          },
          models: [],
          slashCommands: [],
          skills: [],
        },
      ];
      const layer = Layer.mergeAll(
        Layer.mock(VmAgentStore)({
          list: () => Effect.succeed([sourceAgent]),
          getById: (id) =>
            Effect.succeed(id === sourceAgentId ? Option.some(sourceAgent) : Option.none()),
          getByThreadId: (threadId) =>
            Effect.succeed(threadId === sourceThreadId ? Option.some(sourceAgent) : Option.none()),
        }),
        Layer.mock(VmAgentCollaborationStore)({
          getById: (id) =>
            Effect.succeed(id === delegationId ? Option.some(workerDelegation) : Option.none()),
          getByWorkerThreadId: () => Effect.succeed(Option.none()),
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: (threadId) =>
            Effect.succeed(
              threadId === sourceThreadId
                ? Option.some(sourceThread)
                : threadId === workerThreadId
                  ? Option.some(pausedWorker)
                  : Option.none(),
            ),
        }),
        Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed(providers) }),
        Layer.mock(VmAgentCollaboration)({
          getDetail: () =>
            Effect.succeed({
              delegation: workerDelegation,
              rootAgent: null,
              sourceAgent: null,
              targetAgent: null,
              messages: [],
              hasEarlierMessages: false,
            } as never),
        }),
        Layer.mock(VmAgentTaskScheduler)({ wake: () => Effect.void }),
      );

      const refusedEphemeral = yield* Effect.flip(
        run(
          handleAgentCollaboration({
            action: "delegate",
            targetKind: "ephemeral",
            title: "Run check",
            task: "Check status",
            idempotencyKey: "ephemeral-exhausted-1",
          }),
          layer,
          sourceThreadId,
        ),
      );
      assert.strictEqual(refusedEphemeral._tag, "AgentCollaborationRefusedError");
      if (refusedEphemeral._tag !== "AgentCollaborationRefusedError") return;
      assert.strictEqual(refusedEphemeral.code, "usage_limit");
      assert.include(refusedEphemeral.message, "Do not keep retrying");

      const refusedFollowup = yield* Effect.flip(
        run(
          handleAgentCollaboration({
            action: "send_message",
            delegationId,
            message: "Please retry",
          }),
          layer,
          sourceThreadId,
        ),
      );
      assert.strictEqual(refusedFollowup._tag, "AgentCollaborationRefusedError");
      if (refusedFollowup._tag !== "AgentCollaborationRefusedError") return;
      assert.strictEqual(refusedFollowup.code, "usage_limit");
      assert.include(refusedFollowup.message, "Do not keep retrying");

      const detail = yield* run(
        handleAgentCollaboration({ action: "read_work", delegationId }),
        layer,
        sourceThreadId,
      );
      if (detail.action !== "read_work") return assert.fail("expected read_work");
      assert.strictEqual(detail.pausedOnUsageLimit, true);
      assert.strictEqual(detail.usageLimit?.resetsAt, resetAt);
      assert.include(detail.status, "paused on a usage limit");
      assert.include(detail.status, "Do not keep retrying");
    }),
);

it.effect(
  "attaches schedule provenance to ephemeral delegations during scheduled runs, never to named agent delegations",
  () =>
    Effect.gen(function* () {
      const scheduleTaskId = VmAgentTaskId.make("task-ephemeral-origin");
      const scheduleRunId = VmAgentTaskRunId.make("run-ephemeral-origin");
      const harness = makeHarness();
      const scheduledStoreLayer = Layer.succeed(VmAgentScheduledSideChatStore, {
        resolveActiveScheduledRunProvenance: () =>
          Effect.succeed(
            Option.some({
              vmAgentId: sourceAgentId,
              parentThreadId: sourceThreadId,
              scheduleTaskId,
              scheduleRunId,
            }),
          ),
        record: () => Effect.void,
        getByThreadId: () => Effect.succeed(Option.none()),
        listCleanupCandidates: () => Effect.succeed([]),
      });
      const layer = Layer.merge(harness.layer, scheduledStoreLayer);

      yield* run(
        handleAgentCollaboration({
          action: "delegate",
          targetKind: "ephemeral",
          title: "Scheduled ephemeral check",
          task: "Audit logs",
          idempotencyKey: "ephemeral-sched-1",
        }),
        layer,
        sourceThreadId,
      );
      yield* run(
        handleAgentCollaboration({
          action: "delegate",
          targetKind: "agent",
          targetVmAgentId: targetAgentId,
          title: "Named agent request",
          task: "Review findings",
          idempotencyKey: "agent-sched-1",
        }),
        layer,
        sourceThreadId,
      );

      assert.strictEqual(harness.delegated.length, 2);
      assert.deepStrictEqual(harness.delegated[0]?.input.originSchedule, {
        taskId: scheduleTaskId,
        runId: scheduleRunId,
      });
      assert.strictEqual(harness.delegated[1]?.input.originSchedule, undefined);
    }),
);
