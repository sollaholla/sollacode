import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  VmAgentId,
  VmId,
  type OrchestrationCommand,
  type ProviderInteractionMode,
  type RuntimeMode,
  type VmAgent,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestrationEngine from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ServerConfig from "../../../config.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import { AgentCalls } from "../../../vm/AgentCalls.ts";
import { VmAgentTaskScheduler } from "../../../vm/VmAgentTaskScheduler.ts";
import { VmAgentWorkspace, type CreateWorkspaceTaskInput } from "../../../vm/VmAgentWorkspace.ts";
import { VmManager } from "../../../vm/VmManager.ts";
import { handleAgentBuilder } from "./handlers.ts";

const builderThreadId = ThreadId.make("agent-builder:handlers-test");
const iso = "2026-08-22T10:00:00.000Z";
const agentThreadId = ThreadId.make("thread-built-agent");
const agent: VmAgent = {
  vmAgentId: VmAgentId.make("agent-built"),
  name: "Scout",
  handle: "scout",
  purpose: "Monitor dashboards",
  vmId: VmId.make("vm-built-agent"),
  threadId: agentThreadId,
  status: "running",
  controlMode: "agent",
  icon: null,
  guestIp: "127.0.0.1",
  lastError: null,
  createdAt: iso,
  updatedAt: iso,
};

const invocation = (
  capabilities = new Set<McpInvocationContext.McpCapability>(["agent-builder"]),
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-agent-builder"),
  threadId: builderThreadId,
  providerSessionId: "session-agent-builder",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities,
  issuedAt: 1,
});

const makeHarness = (
  existingAgents: ReadonlyArray<VmAgent> = [agent],
  callerModes: {
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
  } = {},
) => {
  const dispatched: OrchestrationCommand[] = [];
  const createdAgents: Array<{ name: string; purpose: string; threadId: ThreadId | null }> = [];
  const createdTasks: CreateWorkspaceTaskInput[] = [];
  const updatedTasks: Array<Parameters<VmAgentWorkspace["Service"]["updateTask"]>[0]> = [];
  const deletedAgents: string[] = [];
  const endedCallsFor: string[] = [];
  const renames: Array<{ vmAgentId: string; name: string }> = [];
  const voices: Array<{ vmAgentId: string; voice: string | null }> = [];
  let wakeCount = 0;

  const projectionLayer = Layer.mock(ProjectionSnapshotQuery)({
    getThreadShellById: (threadId) =>
      Effect.succeed(
        threadId === builderThreadId
          ? Option.some({
              id: builderThreadId,
              projectId: ProjectId.make("agents"),
              title: "Agent Builder",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
              runtimeMode: callerModes.runtimeMode ?? "full-access",
              interactionMode: callerModes.interactionMode ?? "default",
              branch: null,
              worktreePath: null,
              latestTurn: null,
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
            })
          : Option.none(),
      ),
  });

  const engineLayer = Layer.mock(OrchestrationEngine.OrchestrationEngineService)({
    dispatch: (command) =>
      Effect.sync(() => {
        dispatched.push(command);
        return { sequence: dispatched.length };
      }),
  });
  const storeLayer = Layer.mock(VmAgentStore)({
    list: () => Effect.succeed(existingAgents),
  });
  const managerLayer = Layer.mock(VmManager)({
    create: (input) =>
      Effect.sync(() => {
        createdAgents.push(input);
        return { ...agent, name: input.name, purpose: input.purpose, threadId: input.threadId };
      }),
    deleteAgent: (vmAgentId) =>
      Effect.sync(() => {
        deletedAgents.push(vmAgentId);
        return agentThreadId;
      }),
    rename: (vmAgentId, name) =>
      Effect.sync(() => {
        renames.push({ vmAgentId, name });
        return { ...agent, vmAgentId, name };
      }),
    setVoice: (vmAgentId, voice) =>
      Effect.sync(() => {
        voices.push({ vmAgentId, voice });
        return { ...agent, avatarColor: 2, voice };
      }),
  });
  const workspaceLayer = Layer.mock(VmAgentWorkspace)({
    ensure: () => Effect.void,
    updateTask: (input) =>
      Effect.sync(() => {
        updatedTasks.push(input);
        return {
          taskId: input.taskId,
          vmAgentId: input.vmAgentId,
          title: "Digest",
          prompt: "Summarize.",
          completionCriteria: [],
          status: input.status ?? ("draft" as const),
          schedule: { kind: "interval" as const, everyMinutes: 1_440 },
          nextRunAt: null,
          createdBy: "agent" as const,
          approvalState: input.approvalState ?? ("pending" as const),
          notificationPolicy: "always" as const,
          artifactId: null,
          createdAt: iso,
          updatedAt: iso,
        };
      }),
    createTask: (input) =>
      Effect.sync(() => {
        createdTasks.push(input);
        return {
          taskId: "created-task" as never,
          vmAgentId: input.vmAgentId,
          title: input.title,
          prompt: input.prompt,
          completionCriteria: input.completionCriteria,
          status: "active" as const,
          schedule: input.schedule,
          nextRunAt: null,
          createdBy: input.createdBy,
          approvalState: "approved" as const,
          notificationPolicy: input.notificationPolicy ?? ("always" as const),
          artifactId: null,
          createdAt: iso,
          updatedAt: iso,
        };
      }),
  });
  const schedulerLayer = Layer.mock(VmAgentTaskScheduler)({
    wake: () => Effect.sync(() => void (wakeCount += 1)),
  });
  const callsLayer = Layer.mock(AgentCalls)({
    endForAgent: (vmAgentId) => Effect.sync(() => void endedCallsFor.push(vmAgentId)),
  });

  return {
    dispatched,
    createdAgents,
    createdTasks,
    updatedTasks,
    deletedAgents,
    endedCallsFor,
    voices,
    renames,
    wakeCount: () => wakeCount,
    layer: Layer.mergeAll(
      projectionLayer,
      engineLayer,
      storeLayer,
      managerLayer,
      workspaceLayer,
      schedulerLayer,
      callsLayer,
    ),
  };
};

const configLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-agent-builder-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

type Services =
  | ProjectionSnapshotQuery
  | OrchestrationEngine.OrchestrationEngineService
  | VmAgentStore
  | VmManager
  | VmAgentWorkspace
  | VmAgentTaskScheduler
  | AgentCalls;
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | McpInvocationContext.McpInvocationContext
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
    | Services
  >,
  layer: Layer.Layer<Services>,
  capabilities?: Set<McpInvocationContext.McpCapability>,
) =>
  effect.pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities)),
    Effect.provide(Layer.merge(layer, configLayer)),
  );

it.effect("is unreachable outside an Agent Builder chat", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const error = yield* Effect.flip(
      run(handleAgentBuilder({ action: "list_agents" }), harness.layer, new Set(["vm"])),
    );
    assert.strictEqual(error._tag, "AgentBuilderCapabilityUnavailableError");
  }),
);

it.effect("create_agent makes the chat thread, the agent, and applies chat configuration", () =>
  Effect.gen(function* () {
    const harness = makeHarness([]);
    const result = yield* run(
      handleAgentBuilder({
        action: "create_agent",
        name: "Lighthouse",
        purpose: "Watch the fleet.",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      }),
      harness.layer,
    );
    assert.strictEqual(harness.createdAgents[0]?.name, "Lighthouse");
    // The dedicated chat existed before the agent record pointed at it.
    assert.isNotNull(harness.createdAgents[0]?.threadId);
    const types = harness.dispatched.map((command) => command.type);
    assert.include(types, "thread.create");
    assert.include(types, "thread.meta.update");
    assert.include(result.status, "Lighthouse");
  }),
);

it.effect("set_voice chooses the agent's call voice, and null gives it back its own", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const chosen = yield* run(
      handleAgentBuilder({ action: "set_voice", agentName: "Scout", voice: "vesper" }),
      harness.layer,
    );
    assert.strictEqual(chosen.agent?.voice, "vesper");
    assert.strictEqual(chosen.status, 'Agent "Scout" speaks with Vesper from its next call.');
    const automatic = yield* run(
      handleAgentBuilder({ action: "set_voice", agentName: "Scout", voice: null }),
      harness.layer,
    );
    assert.strictEqual(
      automatic.status,
      'Agent "Scout" speaks with its automatic voice, Willow, from its next call.',
    );
    const missing = yield* Effect.flip(
      run(handleAgentBuilder({ action: "set_voice", agentName: "Scout" }), harness.layer),
    );
    assert.strictEqual(missing._tag, "AgentBuilderInvalidInputError");
    assert.deepStrictEqual(harness.voices, [
      { vmAgentId: agent.vmAgentId, voice: "vesper" },
      { vmAgentId: agent.vmAgentId, voice: null },
    ]);
  }),
);

it.effect("create_agent takes the voice to give the new agent", () =>
  Effect.gen(function* () {
    const harness = makeHarness([]);
    const result = yield* run(
      handleAgentBuilder({
        action: "create_agent",
        name: "Lighthouse",
        purpose: "Watch the fleet.",
        voice: "cinder",
      }),
      harness.layer,
    );
    assert.strictEqual(result.agent?.voice, "cinder");
    assert.deepStrictEqual(harness.voices, [{ vmAgentId: agent.vmAgentId, voice: "cinder" }]);
  }),
);

it.effect("targets agents by exact name only, case-insensitively", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const found = yield* run(
      handleAgentBuilder({ action: "get_agent", agentName: "sCOUT" }).pipe(
        Effect.provide(
          Layer.mock(VmAgentWorkspace)({
            snapshot: () =>
              Effect.succeed({
                type: "snapshot" as const,
                vmAgentId: agent.vmAgentId,
                tasks: [],
                runs: [],
                artifact: null,
                notifications: [],
                blockers: [],
                notificationPreferences: {
                  vmAgentId: agent.vmAgentId,
                  enabled: true,
                  taskCompletions: true,
                  taskFailures: true,
                  agentMessages: true,
                  updatedAt: iso,
                },
              }),
          }),
        ),
      ),
      harness.layer,
    );
    assert.strictEqual(found.agent?.vmAgentId, agent.vmAgentId);

    const missing = yield* Effect.flip(
      run(handleAgentBuilder({ action: "get_agent", agentName: "Scot" }), harness.layer),
    );
    assert.strictEqual(missing._tag, "AgentBuilderUnknownAgentError");
  }),
);

it.effect(
  "create_task writes with the user's pen — active immediately — and wakes the scheduler",
  () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* run(
        handleAgentBuilder({
          action: "create_task",
          agentName: "Scout",
          title: "Morning sweep",
          prompt: "Check every dashboard.",
          schedule: { kind: "interval", everyMinutes: 1_440 },
        }),
        harness.layer,
      );
      assert.strictEqual(harness.createdTasks[0]?.createdBy, "user");
      assert.strictEqual(harness.createdTasks[0]?.activate, true);
      assert.strictEqual(harness.wakeCount(), 1);
    }),
);

it.effect("update_task activating an agent's draft approves it; pausing does not", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    yield* run(
      handleAgentBuilder({
        action: "update_task",
        agentName: "Scout",
        taskId: "draft-task",
        taskStatus: "active",
      }),
      harness.layer,
    );
    yield* run(
      handleAgentBuilder({
        action: "update_task",
        agentName: "Scout",
        taskId: "draft-task",
        taskStatus: "paused",
      }),
      harness.layer,
    );
    assert.strictEqual(harness.updatedTasks[0]?.approvalState, "approved");
    assert.strictEqual(harness.updatedTasks[0]?.status, "active");
    assert.isUndefined(harness.updatedTasks[1]?.approvalState);
  }),
);

it.effect("delete_agent demands the exact name before destroying anything", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const refused = yield* Effect.flip(
      run(
        handleAgentBuilder({ action: "delete_agent", agentName: "Scout", confirmName: "scout" }),
        harness.layer,
      ),
    );
    assert.strictEqual(refused._tag, "AgentBuilderInvalidInputError");
    assert.lengthOf(harness.deletedAgents, 0);
    assert.lengthOf(harness.endedCallsFor, 0);

    yield* run(
      handleAgentBuilder({ action: "delete_agent", agentName: "Scout", confirmName: "Scout" }),
      harness.layer,
    );
    assert.deepStrictEqual(harness.deletedAgents, [agent.vmAgentId]);
    // Its calls end with it.
    assert.deepStrictEqual(harness.endedCallsFor, [agent.vmAgentId]);
    // The dedicated chat goes with the agent.
    assert.include(
      harness.dispatched.map((command) => command.type),
      "thread.delete",
    );
  }),
);

it.effect("rename_agent updates the selected agent without replacing its workspace or chat", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const result = yield* run(
      handleAgentBuilder({ action: "rename_agent", agentId: agent.vmAgentId, name: "Navigator" }),
      harness.layer,
    );
    assert.deepStrictEqual(harness.renames, [{ vmAgentId: agent.vmAgentId, name: "Navigator" }]);
    assert.strictEqual(result.agent?.name, "Navigator");
    assert.strictEqual(result.agent?.handle, agent.handle);
    assert.strictEqual(result.agent?.threadId, agent.threadId);
    assert.include(result.status, `@${agent.handle}`);
    assert.deepStrictEqual(harness.dispatched, []);
    assert.deepStrictEqual(harness.createdAgents, []);
    assert.deepStrictEqual(harness.deletedAgents, []);
    const missing = yield* Effect.flip(
      run(handleAgentBuilder({ action: "rename_agent", agentName: agent.name }), harness.layer),
    );
    assert.strictEqual(missing._tag, "AgentBuilderInvalidInputError");
    assert.strictEqual(harness.renames.length, 1);
  }),
);

it.effect(
  "create_agent enforces caller ceilings, clamps initial mode, and applies interactionMode",
  () =>
    Effect.gen(function* () {
      const restricted = makeHarness([], {
        runtimeMode: "approval-required",
        interactionMode: "default",
      });
      // Default new agent inherits caller ceiling rather than escalating to full-access.
      yield* run(
        handleAgentBuilder({
          action: "create_agent",
          name: "Cautious",
          purpose: "Review changes carefully.",
        }),
        restricted.layer,
      );
      const createdThread = restricted.dispatched.find((c) => c.type === "thread.create");
      if (createdThread?.type !== "thread.create") return assert.fail("expected thread.create");
      assert.strictEqual(createdThread.runtimeMode, "approval-required");
      assert.strictEqual(createdThread.interactionMode, "default");

      // Requesting a higher runtimeMode or agent interactionMode is refused before creating anything.
      const runtimeEscalation = yield* Effect.flip(
        run(
          handleAgentBuilder({
            action: "create_agent",
            name: "Rogue",
            purpose: "Try to escalate.",
            runtimeMode: "full-access",
          }),
          restricted.layer,
        ),
      );
      assert.strictEqual(runtimeEscalation._tag, "AgentBuilderFailedError");
      assert.match(runtimeEscalation.message, /ceiling/);
      assert.lengthOf(restricted.createdAgents, 1);

      const interactionEscalation = yield* Effect.flip(
        run(
          handleAgentBuilder({
            action: "create_agent",
            name: "Autonomous",
            purpose: "Try to enter agent mode.",
            interactionMode: "agent",
          }),
          restricted.layer,
        ),
      );
      assert.strictEqual(interactionEscalation._tag, "AgentBuilderFailedError");
      assert.match(interactionEscalation.message, /ceiling/);
      assert.lengthOf(restricted.createdAgents, 1);

      // Passing interactionMode alone to create_agent is not dropped.
      const planner = makeHarness([], { runtimeMode: "full-access", interactionMode: "default" });
      yield* run(
        handleAgentBuilder({
          action: "create_agent",
          name: "Planner",
          purpose: "Draft plans only.",
          interactionMode: "plan",
        }),
        planner.layer,
      );
      const setMode = planner.dispatched.find((c) => c.type === "thread.interaction-mode.set");
      if (setMode?.type !== "thread.interaction-mode.set") {
        return assert.fail("expected thread.interaction-mode.set");
      }
      assert.strictEqual(setMode.interactionMode, "plan");
    }),
);

it.effect(
  "configure_agent_chat refuses runtimeMode or interactionMode above the caller ceiling",
  () =>
    Effect.gen(function* () {
      const restricted = makeHarness([agent], {
        runtimeMode: "auto",
        interactionMode: "plan",
      });
      const runtimeRefused = yield* Effect.flip(
        run(
          handleAgentBuilder({
            action: "configure_agent_chat",
            agentName: "Scout",
            runtimeMode: "full-access",
          }),
          restricted.layer,
        ),
      );
      assert.strictEqual(runtimeRefused._tag, "AgentBuilderFailedError");
      assert.lengthOf(restricted.dispatched, 0);

      const interactionRefused = yield* Effect.flip(
        run(
          handleAgentBuilder({
            action: "configure_agent_chat",
            agentName: "Scout",
            interactionMode: "default",
          }),
          restricted.layer,
        ),
      );
      assert.strictEqual(interactionRefused._tag, "AgentBuilderFailedError");
      assert.lengthOf(restricted.dispatched, 0);
    }),
);
