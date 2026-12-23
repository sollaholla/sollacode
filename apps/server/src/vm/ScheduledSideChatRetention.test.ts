import {
  AGENTS_PROJECT_ID,
  ApprovalRequestId,
  CommandId,
  DEFAULT_VM_AGENT_DELEGATION_LIMITS,
  EventId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VmAgentDelegationId,
  VmAgentDelegationMessageId,
  VmAgentId,
  VmAgentTaskId,
  VmAgentTaskRunId,
  VmId,
  type OrchestrationCommand,
  type VmAgent,
  type VmAgentTask,
  type VmAgentTaskRun,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { VmAgentCollaborationStoreLive } from "../persistence/Layers/VmAgentCollaborations.ts";
import { VmAgentScheduledSideChatStoreLive } from "../persistence/Layers/VmAgentScheduledSideChats.ts";
import { VmAgentStoreLive } from "../persistence/Layers/VmAgents.ts";
import { VmAgentWorkspaceStoreLive } from "../persistence/Layers/VmAgentWorkspaces.ts";
import { VmAgentCollaborationStore } from "../persistence/Services/VmAgentCollaborations.ts";
import { VmAgentScheduledSideChatStore } from "../persistence/Services/VmAgentScheduledSideChats.ts";
import { ThreadWorkObligationRepository } from "../persistence/Services/ThreadWorkObligations.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { VmAgentWorkspaceStore } from "../persistence/Services/VmAgentWorkspaces.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  SCHEDULED_SIDE_CHAT_VISIBLE_LIMIT,
  ScheduledSideChatRetention,
  ScheduledSideChatRetentionLive,
  type ScheduledSideChatRetentionShape,
} from "./ScheduledSideChatRetention.ts";
import { VmAgentCollaboration } from "./VmAgentCollaboration.ts";
import { VmAgentTaskScheduler, VmAgentTaskSchedulerLive } from "./VmAgentTaskScheduler.ts";
import { VmAgentWorkspace } from "./VmAgentWorkspace.ts";

const MODEL = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} as const;

function makeRetentionTestLayer() {
  const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-scheduled-side-chat-retention-test-",
  }).pipe(Layer.provideMerge(NodeServices.layer));
  const persistenceLayer = SqlitePersistenceMemory.pipe(Layer.provideMerge(NodeServices.layer));
  const orchestrationLayer = Layer.mergeAll(
    OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
    ),
    OrchestrationProjectionSnapshotQueryLive,
  ).pipe(
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provideMerge(persistenceLayer),
    Layer.provideMerge(serverConfigLayer),
  );
  const vmStoresLayer = Layer.mergeAll(
    VmAgentStoreLive,
    VmAgentWorkspaceStoreLive,
    VmAgentCollaborationStoreLive,
    VmAgentScheduledSideChatStoreLive,
  ).pipe(Layer.provideMerge(persistenceLayer));
  const retentionLayer = ScheduledSideChatRetentionLive.pipe(
    Layer.provide(orchestrationLayer),
    Layer.provide(vmStoresLayer),
  );
  return Layer.mergeAll(orchestrationLayer, vmStoresLayer, retentionLayer);
}

const makeHarness = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const agents = yield* VmAgentStore;
  const workspaces = yield* VmAgentWorkspaceStore;
  const collaborations = yield* VmAgentCollaborationStore;
  const scheduledSideChats = yield* VmAgentScheduledSideChatStore;
  const retention = yield* ScheduledSideChatRetention;
  const sql = yield* SqlClient.SqlClient;

  let seq = 0;
  const nextCommandId = (prefix: string) => CommandId.make(`${prefix}-${++seq}`);
  const dispatch = (command: OrchestrationCommand) => engine.dispatch(command);

  const createProjectAndParent = Effect.fn("test.createProjectAndParent")(function* (input: {
    readonly vmAgentId: VmAgentId;
    readonly name: string;
    readonly handle: string;
    readonly threadId: ThreadId;
    readonly createdAt: string;
    readonly createProject?: boolean;
  }) {
    if (input.createProject) {
      yield* dispatch({
        type: "project.create",
        commandId: nextCommandId("project-create"),
        projectId: AGENTS_PROJECT_ID,
        title: "Agents",
        workspaceRoot: "/Users/me/agents",
        createdAt: input.createdAt,
      });
    }
    yield* dispatch({
      type: "thread.create",
      commandId: nextCommandId("parent-create"),
      threadId: input.threadId,
      projectId: AGENTS_PROJECT_ID,
      title: input.name,
      modelSelection: MODEL,
      runtimeMode: "full-access",
      interactionMode: "agent",
      branch: null,
      worktreePath: null,
      createdAt: input.createdAt,
    });
    yield* dispatch({
      type: "thread.message.assistant.complete",
      commandId: nextCommandId("parent-msg"),
      threadId: input.threadId,
      messageId: MessageId.make(`parent-history:${input.threadId}`),
      createdAt: input.createdAt,
    });
    const agent: VmAgent = {
      vmAgentId: input.vmAgentId,
      name: input.name,
      handle: input.handle,
      purpose: "Automated scheduled checks",
      vmId: VmId.make(`vm:${input.vmAgentId}`),
      threadId: input.threadId,
      status: "running",
      controlMode: "agent",
      icon: null,
      guestIp: "127.0.0.1",
      lastError: null,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    };
    yield* agents.insert(agent);
    return agent;
  });

  const createScheduledTask = (input: {
    readonly taskId: VmAgentTaskId;
    readonly vmAgentId: VmAgentId;
    readonly title: string;
    readonly createdAt: string;
  }) =>
    workspaces.createTask({
      taskId: input.taskId,
      vmAgentId: input.vmAgentId,
      title: input.title,
      prompt: `Run ${input.title}`,
      completionCriteria: ["Summarize findings"],
      status: "active",
      schedule: { kind: "interval", everyMinutes: 60 },
      nextRunAt: input.createdAt,
      createdBy: "user",
      approvalState: "approved",
      notificationPolicy: "never",
      artifactId: null,
      createdAt: input.createdAt,
    });

  const createSideChat = Effect.fn("test.createSideChat")(function* (input: {
    readonly threadId: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly title: string;
    readonly createdAt: string;
    readonly completedAt?: string | null;
    readonly turnState?: "completed" | "running" | "incomplete" | "error" | null;
    readonly sessionStatus?: "ready" | "running" | "stopped" | "error";
    readonly pinned?: boolean;
    readonly openApproval?: boolean;
    readonly openUserInput?: boolean;
    readonly userMessageAfterCompletionAt?: string;
    readonly schedule?: {
      readonly vmAgentId: VmAgentId;
      readonly scheduleTaskId: VmAgentTaskId;
      readonly scheduleRunId: VmAgentTaskRunId;
      readonly sourceKind?: "side-chat" | "delegation";
      readonly delegationStatus?: "completed" | "waiting-input";
    };
  }) {
    yield* dispatch({
      type: "thread.fork",
      commandId: nextCommandId("side-fork"),
      threadId: input.threadId,
      sourceThreadId: input.parentThreadId,
      title: input.title,
      createdByThreadId: input.parentThreadId,
      browserProfileThreadId: input.parentThreadId,
      modelSelection: MODEL,
      runtimeMode: "full-access",
      interactionMode: "agent",
      isSideChat: true,
      sideChatParentThreadId: input.parentThreadId,
      createdAt: input.createdAt,
    });

    const userMsgId = MessageId.make(`msg-user:${input.threadId}`);
    const assistantMsgId = MessageId.make(`msg-assistant:${input.threadId}`);
    const turnId = TurnId.make(`turn:${input.threadId}`);

    yield* dispatch({
      type: "thread.turn.start",
      commandId: nextCommandId("side-turn-start"),
      threadId: input.threadId,
      message: {
        messageId: userMsgId,
        role: "user",
        text: `Prompt for ${input.title}`,
        senderThreadId: input.parentThreadId,
        senderThreadTitle: "Parent",
        attachments: [],
      },
      modelSelection: MODEL,
      runtimeMode: "full-access",
      interactionMode: "agent",
      createdAt: input.createdAt,
    });

    const turnState = input.turnState === undefined ? "completed" : input.turnState;
    const completedAt = input.completedAt === undefined ? input.createdAt : input.completedAt;
    const sessionStatus = input.sessionStatus ?? (turnState === "running" ? "running" : "ready");

    if (turnState !== null) {
      yield* sql`
        UPDATE projection_turns
        SET
          turn_id = ${turnId},
          assistant_message_id = ${assistantMsgId},
          state = ${turnState},
          started_at = ${input.createdAt},
          completed_at = ${turnState === "running" ? null : completedAt}
        WHERE thread_id = ${input.threadId}
      `;
      yield* sql`
        UPDATE projection_threads
        SET latest_turn_id = ${turnId}
        WHERE thread_id = ${input.threadId}
      `;
      if (turnState === "completed") {
        yield* dispatch({
          type: "thread.message.assistant.delta",
          commandId: nextCommandId("side-delta"),
          threadId: input.threadId,
          messageId: assistantMsgId,
          turnId,
          delta: `Completed output for ${input.title}\n\nAGENT_STOP`,
          createdAt: completedAt ?? input.createdAt,
        });
        yield* dispatch({
          type: "thread.message.assistant.complete",
          commandId: nextCommandId("side-complete"),
          threadId: input.threadId,
          messageId: assistantMsgId,
          turnId,
          createdAt: completedAt ?? input.createdAt,
        });
      }
      yield* dispatch({
        type: "thread.session.set",
        commandId: nextCommandId("side-session"),
        threadId: input.threadId,
        session: {
          threadId: input.threadId,
          status: sessionStatus,
          providerName: "codex",
          providerInstanceId: MODEL.instanceId,
          runtimeMode: "full-access",
          activeTurnId: turnState === "running" ? turnId : null,
          lastError: sessionStatus === "error" ? "Provider error" : null,
          updatedAt: completedAt ?? input.createdAt,
        },
        createdAt: completedAt ?? input.createdAt,
      });
      if (turnState === "completed" && completedAt !== null) {
        yield* dispatch({
          type: "thread.turn.diff.complete",
          commandId: nextCommandId("side-diff"),
          threadId: input.threadId,
          turnId,
          checkpointTurnCount: 1,
          checkpointRef: `refs/t3/checkpoints/${input.threadId}/1` as never,
          status: "ready",
          files: [],
          assistantMessageId: assistantMsgId,
          completedAt,
          createdAt: completedAt,
        });
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              UPDATE thread_work_obligations
              SET state = 'completed', updated_at = ${completedAt}
              WHERE thread_id = ${input.threadId}
                AND state NOT IN ('completed', 'cancelled')
            `;
            yield* sql`
              UPDATE projection_threads
              SET
                pending_work_kind = NULL,
                pending_work_state = NULL,
                pending_work_since = NULL,
                pending_work_waiting_for = NULL
              WHERE thread_id = ${input.threadId}
            `;
          }),
        );
      }
    }

    if (input.openApproval) {
      yield* dispatch({
        type: "thread.activity.append",
        commandId: nextCommandId("side-approval"),
        threadId: input.threadId,
        activity: {
          id: EventId.make(`act-approval:${input.threadId}`),
          tone: "approval",
          kind: "approval.requested",
          summary: "Approval requested",
          payload: {
            requestId: ApprovalRequestId.make(`req-approval:${input.threadId}`),
            requestKind: "command",
          },
          turnId,
          createdAt: completedAt ?? input.createdAt,
        },
        createdAt: completedAt ?? input.createdAt,
      });
    }

    if (input.openUserInput) {
      yield* dispatch({
        type: "thread.activity.append",
        commandId: nextCommandId("side-user-input"),
        threadId: input.threadId,
        activity: {
          id: EventId.make(`act-input:${input.threadId}`),
          tone: "approval",
          kind: "user-input.requested",
          summary: "Input requested",
          payload: {
            requestId: ApprovalRequestId.make(`req-input:${input.threadId}`),
            questions: [],
          },
          turnId,
          createdAt: completedAt ?? input.createdAt,
        },
        createdAt: completedAt ?? input.createdAt,
      });
    }

    if (input.pinned) {
      yield* dispatch({
        type: "thread.meta.update",
        commandId: nextCommandId("side-pin"),
        threadId: input.threadId,
        pinned: true,
      });
    }

    if (input.userMessageAfterCompletionAt) {
      yield* dispatch({
        type: "thread.turn.start",
        commandId: nextCommandId("side-followup-msg"),
        threadId: input.threadId,
        message: {
          messageId: MessageId.make(`msg-after:${input.threadId}`),
          role: "user",
          text: "Wait, check one more thing.",
          attachments: [],
        },
        modelSelection: MODEL,
        runtimeMode: "full-access",
        interactionMode: "agent",
        createdAt: input.userMessageAfterCompletionAt,
      });
    }

    if (input.schedule) {
      let delegationId: VmAgentDelegationId | null = null;
      if (input.schedule.sourceKind === "delegation") {
        delegationId = VmAgentDelegationId.make(`del:${input.threadId}`);
        const delegationStatus = input.schedule.delegationStatus ?? "completed";
        const agentRow = Option.getOrThrow(yield* agents.getById(input.schedule.vmAgentId));
        const identity = {
          vmAgentId: agentRow.vmAgentId,
          name: agentRow.name,
          handle: agentRow.handle,
          purpose: agentRow.purpose,
          status: agentRow.status,
          controlMode: agentRow.controlMode,
        };
        yield* collaborations.create({
          delegation: {
            delegationId,
            rootVmAgentId: input.schedule.vmAgentId,
            sourceVmAgentId: input.schedule.vmAgentId,
            rootDelegationId: null,
            parentDelegationId: null,
            depth: 1,
            target: { kind: "ephemeral", label: input.title },
            targetVmAgentId: null,
            workerThreadId: input.threadId,
            rootAgentSnapshot: identity,
            sourceAgentSnapshot: identity,
            targetAgentSnapshot: null,
            taskId: VmAgentTaskId.make(`delegation-task:${delegationId}`),
            runId: null,
            title: input.title,
            task: input.title,
            completionCriteria: [],
            requestedCapabilities: [],
            status: delegationStatus,
            followupCount: 0,
            messageCount: 1,
            effectiveLimits: DEFAULT_VM_AGENT_DELEGATION_LIMITS,
            revision: 1,
            createdAt: input.createdAt,
            startedAt: input.createdAt,
            completedAt: delegationStatus === "completed" ? (completedAt ?? input.createdAt) : null,
            expiresAt: "2026-12-31T00:00:00.000Z",
            updatedAt: completedAt ?? input.createdAt,
            result:
              delegationStatus === "completed"
                ? {
                    summary: "Done",
                    completedBy: "ephemeral-worker",
                    completedAt: completedAt ?? input.createdAt,
                  }
                : null,
            error: null,
          },
          schedulerVmAgentId: input.schedule.vmAgentId,
          idempotencyKey: `idem:${delegationId}`,
          originSchedule: {
            taskId: input.schedule.scheduleTaskId,
            runId: input.schedule.scheduleRunId,
          },
          initialMessage: {
            messageId: VmAgentDelegationMessageId.make(`del-msg:${delegationId}:1`),
            delegationId,
            sequence: 1,
            sender: "source-agent",
            senderVmAgentId: input.schedule.vmAgentId,
            kind: "note",
            delivery: "delivered",
            text: input.title,
            createdAt: input.createdAt,
          },
        });
      }

      yield* scheduledSideChats.record({
        threadId: input.threadId,
        parentThreadId: input.parentThreadId,
        vmAgentId: input.schedule.vmAgentId,
        scheduleTaskId: input.schedule.scheduleTaskId,
        scheduleRunId: input.schedule.scheduleRunId,
        sourceKind: input.schedule.sourceKind ?? "side-chat",
        delegationId,
        createdAt: input.createdAt,
      });
    }
  });

  return {
    engine,
    snapshots,
    agents,
    workspaces,
    collaborations,
    scheduledSideChats,
    retention,
    sql,
    dispatch,
    nextCommandId,
    createProjectAndParent,
    createScheduledTask,
    createSideChat,
  };
});

describe("ScheduledSideChatRetention", () => {
  it.effect(
    "keeps the 5 most recently completed eligible side chats, archives older ones reversibly, protects all exempt cases, is retry-safe, and preserves restored chats",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const parentA = ThreadId.make("parent-agent-a");
        const parentB = ThreadId.make("parent-agent-b");
        const agentA = VmAgentId.make("agent-a");
        const agentB = VmAgentId.make("agent-b");
        const sched1 = VmAgentTaskId.make("sched-a-1");
        const sched2 = VmAgentTaskId.make("sched-a-2");
        const schedB = VmAgentTaskId.make("sched-b-1");

        yield* harness.createProjectAndParent({
          vmAgentId: agentA,
          name: "Acme Monitor",
          handle: "acme-monitor",
          threadId: parentA,
          createdAt: "2026-10-01T00:00:00.000Z",
          createProject: true,
        });
        yield* harness.createProjectAndParent({
          vmAgentId: agentB,
          name: "Acme Reporter",
          handle: "acme-reporter",
          threadId: parentB,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* harness.createScheduledTask({
          taskId: sched1,
          vmAgentId: agentA,
          title: "Hourly health check",
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* harness.createScheduledTask({
          taskId: sched2,
          vmAgentId: agentA,
          title: "Daily digest",
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* harness.createScheduledTask({
          taskId: schedB,
          vmAgentId: agentB,
          title: "Weekly report",
          createdAt: "2026-10-01T00:00:00.000Z",
        });

        const eligibleIds: ThreadId[] = [];
        for (let i = 1; i <= 9; i += 1) {
          const threadId = ThreadId.make(`sched1-completed-${i}`);
          eligibleIds.push(threadId);
          yield* harness.createSideChat({
            threadId,
            parentThreadId: parentA,
            title: `Health check run ${i}`,
            createdAt: `2026-10-01T0${i}:00:00.000Z`,
            completedAt: `2026-10-01T0${i}:05:00.000Z`,
            schedule: {
              vmAgentId: agentA,
              scheduleTaskId: sched1,
              scheduleRunId: VmAgentTaskRunId.make(`run-s1-${i}`),
              sourceKind: i % 3 === 0 ? "delegation" : "side-chat",
            },
          });
        }

        const activeId = ThreadId.make("sched1-protected-active");
        const approvalId = ThreadId.make("sched1-protected-approval");
        const userInputId = ThreadId.make("sched1-protected-input");
        const pinnedId = ThreadId.make("sched1-protected-pinned");
        const manualId = ThreadId.make("parentA-protected-manual");
        const incompleteId = ThreadId.make("sched1-protected-incomplete");
        const errorSessionId = ThreadId.make("sched1-protected-error-session");
        const waitingDelegationId = ThreadId.make("sched1-protected-waiting-delegation");
        const newerUserMsgId = ThreadId.make("sched1-protected-newer-user-msg");

        yield* harness.createSideChat({
          threadId: activeId,
          parentThreadId: parentA,
          title: "Still running check",
          createdAt: "2026-10-01T00:10:00.000Z",
          turnState: "running",
          sessionStatus: "running",
          schedule: {
            vmAgentId: agentA,
            scheduleTaskId: sched1,
            scheduleRunId: VmAgentTaskRunId.make("run-s1-active"),
          },
        });
        yield* harness.createSideChat({
          threadId: approvalId,
          parentThreadId: parentA,
          title: "Awaiting approval check",
          createdAt: "2026-10-01T00:11:00.000Z",
          completedAt: "2026-10-01T00:12:00.000Z",
          openApproval: true,
          schedule: {
            vmAgentId: agentA,
            scheduleTaskId: sched1,
            scheduleRunId: VmAgentTaskRunId.make("run-s1-approval"),
          },
        });
        yield* harness.createSideChat({
          threadId: userInputId,
          parentThreadId: parentA,
          title: "Awaiting input check",
          createdAt: "2026-10-01T00:13:00.000Z",
          completedAt: "2026-10-01T00:14:00.000Z",
          openUserInput: true,
          schedule: {
            vmAgentId: agentA,
            scheduleTaskId: sched1,
            scheduleRunId: VmAgentTaskRunId.make("run-s1-input"),
          },
        });
        yield* harness.createSideChat({
          threadId: pinnedId,
          parentThreadId: parentA,
          title: "Pinned investigation",
          createdAt: "2026-10-01T00:15:00.000Z",
          completedAt: "2026-10-01T00:16:00.000Z",
          pinned: true,
          schedule: {
            vmAgentId: agentA,
            scheduleTaskId: sched1,
            scheduleRunId: VmAgentTaskRunId.make("run-s1-pinned"),
          },
        });
        yield* harness.createSideChat({
          threadId: manualId,
          parentThreadId: parentA,
          title: "Manual user side chat",
          createdAt: "2026-10-01T00:17:00.000Z",
          completedAt: "2026-10-01T00:18:00.000Z",
        });
        yield* harness.createSideChat({
          threadId: incompleteId,
          parentThreadId: parentA,
          title: "Incomplete run side chat",
          createdAt: "2026-10-01T00:19:00.000Z",
          completedAt: "2026-10-01T00:20:00.000Z",
          turnState: "incomplete",
          schedule: {
            vmAgentId: agentA,
            scheduleTaskId: sched1,
            scheduleRunId: VmAgentTaskRunId.make("run-s1-incomplete"),
          },
        });
        yield* harness.createSideChat({
          threadId: errorSessionId,
          parentThreadId: parentA,
          title: "Errored session side chat",
          createdAt: "2026-10-01T00:21:00.000Z",
          completedAt: "2026-10-01T00:22:00.000Z",
          sessionStatus: "error",
          schedule: {
            vmAgentId: agentA,
            scheduleTaskId: sched1,
            scheduleRunId: VmAgentTaskRunId.make("run-s1-error"),
          },
        });
        yield* harness.createSideChat({
          threadId: waitingDelegationId,
          parentThreadId: parentA,
          title: "Delegation waiting input",
          createdAt: "2026-10-01T00:23:00.000Z",
          completedAt: "2026-10-01T00:24:00.000Z",
          schedule: {
            vmAgentId: agentA,
            scheduleTaskId: sched1,
            scheduleRunId: VmAgentTaskRunId.make("run-s1-del-wait"),
            sourceKind: "delegation",
            delegationStatus: "waiting-input",
          },
        });
        yield* harness.createSideChat({
          threadId: newerUserMsgId,
          parentThreadId: parentA,
          title: "Unanswered follow-up side chat",
          createdAt: "2026-10-01T00:25:00.000Z",
          completedAt: "2026-10-01T00:26:00.000Z",
          userMessageAfterCompletionAt: "2026-10-01T00:30:00.000Z",
          schedule: {
            vmAgentId: agentA,
            scheduleTaskId: sched1,
            scheduleRunId: VmAgentTaskRunId.make("run-s1-newer-msg"),
          },
        });

        const sched2Ids: ThreadId[] = [];
        for (let i = 1; i <= 7; i += 1) {
          const id = ThreadId.make(`sched2-completed-${i}`);
          sched2Ids.push(id);
          yield* harness.createSideChat({
            threadId: id,
            parentThreadId: parentA,
            title: `Daily digest ${i}`,
            createdAt: `2026-10-02T0${i}:00:00.000Z`,
            completedAt: `2026-10-02T0${i}:05:00.000Z`,
            schedule: {
              vmAgentId: agentA,
              scheduleTaskId: sched2,
              scheduleRunId: VmAgentTaskRunId.make(`run-s2-${i}`),
            },
          });
        }

        const parentBIds: ThreadId[] = [];
        for (let i = 1; i <= 7; i += 1) {
          const id = ThreadId.make(`parentB-completed-${i}`);
          parentBIds.push(id);
          yield* harness.createSideChat({
            threadId: id,
            parentThreadId: parentB,
            title: `Weekly report ${i}`,
            createdAt: `2026-10-03T0${i}:00:00.000Z`,
            completedAt: `2026-10-03T0${i}:05:00.000Z`,
            schedule: {
              vmAgentId: agentB,
              scheduleTaskId: schedB,
              scheduleRunId: VmAgentTaskRunId.make(`run-sb-${i}`),
            },
          });
        }

        const firstResult = yield* harness.retention.cleanupNow({
          parentThreadId: parentA,
          scheduleTaskId: sched1,
        });
        expect(firstResult).toEqual({
          evaluated: 9,
          kept: SCHEDULED_SIDE_CHAT_VISIBLE_LIMIT,
          archived: 4,
          skipped: 0,
          failed: 0,
        });

        const activeShell = yield* harness.snapshots.getShellSnapshot();
        const archivedShell = yield* harness.snapshots.getArchivedShellSnapshot();
        const activeIds = new Set(activeShell.threads.map((t) => t.id));
        const archivedIds = new Set(archivedShell.threads.map((t) => t.id));

        expect(activeIds.has(parentA)).toBe(true);
        const parentADetail = Option.getOrThrow(
          yield* harness.snapshots.getThreadDetailById(parentA),
        );
        expect(parentADetail.archivedAt).toBeNull();
        expect(parentADetail.messages.some((m) => m.id === `parent-history:${parentA}`)).toBe(true);

        for (const keptId of eligibleIds.slice(4)) {
          expect(activeIds.has(keptId)).toBe(true);
          expect(archivedIds.has(keptId)).toBe(false);
        }
        for (const oldId of eligibleIds.slice(0, 4)) {
          expect(activeIds.has(oldId)).toBe(false);
          expect(archivedIds.has(oldId)).toBe(true);
          const archivedEntry = archivedShell.threads.find((t) => t.id === oldId);
          expect(archivedEntry?.isSideChat).toBe(true);
          expect(archivedEntry?.sideChatParentThreadId).toBe(parentA);
          const detailSnapshot = Option.getOrThrow(
            yield* harness.snapshots.getThreadDetailSnapshot(oldId),
          );
          expect(detailSnapshot.thread.archivedAt).not.toBeNull();
          expect(
            detailSnapshot.thread.messages.some((m) => m.text.includes("Completed output for")),
          ).toBe(true);
          const detail = Option.getOrThrow(
            yield* harness.snapshots.getThreadDetailById(oldId, { includeArchived: true }),
          );
          expect(detail.archivedAt).not.toBeNull();
          expect(detail.messages.some((m) => m.text.includes("Completed output for"))).toBe(true);
          const trackingRow = Option.getOrThrow(
            yield* harness.scheduledSideChats.getByThreadId(oldId),
          );
          expect(trackingRow.autoArchivedAt).not.toBeNull();
          expect(trackingRow.restoredAt).toBeNull();
        }

        for (const protectedId of [
          activeId,
          approvalId,
          userInputId,
          pinnedId,
          manualId,
          incompleteId,
          errorSessionId,
          waitingDelegationId,
          newerUserMsgId,
        ]) {
          expect(activeIds.has(protectedId)).toBe(true);
          expect(archivedIds.has(protectedId)).toBe(false);
        }
        expect(activeShell.threads.find((t) => t.id === pinnedId)?.pinnedAt).not.toBeNull();

        for (const id of [...sched2Ids, ...parentBIds]) {
          expect(activeIds.has(id)).toBe(true);
          expect(archivedIds.has(id)).toBe(false);
        }

        const repeatResult = yield* harness.retention.cleanupNow({
          parentThreadId: parentA,
          scheduleTaskId: sched1,
        });
        expect(repeatResult).toEqual({
          evaluated: 5,
          kept: 5,
          archived: 0,
          skipped: 0,
          failed: 0,
        });

        const restoredId = eligibleIds[1]!;
        yield* harness.dispatch({
          type: "thread.unarchive",
          commandId: harness.nextCommandId("restore-side"),
          threadId: restoredId,
        });
        const afterRestoreShell = yield* harness.snapshots.getShellSnapshot();
        expect(afterRestoreShell.threads.some((t) => t.id === restoredId)).toBe(true);
        const restoredRecord = Option.getOrThrow(
          yield* harness.scheduledSideChats.getByThreadId(restoredId),
        );
        expect(restoredRecord.restoredAt).not.toBeNull();

        const tenthId = ThreadId.make("sched1-completed-10");
        yield* harness.createSideChat({
          threadId: tenthId,
          parentThreadId: parentA,
          title: "Health check run 10",
          createdAt: "2026-10-01T10:00:00.000Z",
          completedAt: "2026-10-01T10:05:00.000Z",
          schedule: {
            vmAgentId: agentA,
            scheduleTaskId: sched1,
            scheduleRunId: VmAgentTaskRunId.make("run-s1-10"),
          },
        });
        const afterTenthResult = yield* harness.retention.cleanupNow({
          parentThreadId: parentA,
          scheduleTaskId: sched1,
        });
        expect(afterTenthResult).toEqual({
          evaluated: 6,
          kept: 5,
          archived: 1,
          skipped: 0,
          failed: 0,
        });
        const finalActiveIds = new Set(
          (yield* harness.snapshots.getShellSnapshot()).threads.map((t) => t.id),
        );
        expect(finalActiveIds.has(restoredId)).toBe(true);
        expect(finalActiveIds.has(tenthId)).toBe(true);
        expect(finalActiveIds.has(eligibleIds[4]!)).toBe(false);

        yield* harness.dispatch({
          type: "thread.meta.update",
          commandId: harness.nextCommandId("unpin-side"),
          threadId: pinnedId,
          pinned: false,
        });
        const afterUnpinResult = yield* harness.retention.cleanupNow({
          parentThreadId: parentA,
          scheduleTaskId: sched1,
        });
        expect(afterUnpinResult).toEqual({
          evaluated: 6,
          kept: 5,
          archived: 1,
          skipped: 0,
          failed: 0,
        });
        const postUnpinActiveIds = new Set(
          (yield* harness.snapshots.getShellSnapshot()).threads.map((t) => t.id),
        );
        expect(postUnpinActiveIds.has(pinnedId)).toBe(false);
      }).pipe(Effect.provide(makeRetentionTestLayer())),
  );

  it.effect(
    "rechecks concurrent changes before archiving and refuses stale preconditions cleanly",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const parentA = ThreadId.make("parent-race");
        const agentA = VmAgentId.make("agent-race");
        const sched1 = VmAgentTaskId.make("sched-race");

        yield* harness.createProjectAndParent({
          vmAgentId: agentA,
          name: "Acme Race Agent",
          handle: "acme-race",
          threadId: parentA,
          createdAt: "2026-10-05T00:00:00.000Z",
          createProject: true,
        });
        yield* harness.createScheduledTask({
          taskId: sched1,
          vmAgentId: agentA,
          title: "Race check",
          createdAt: "2026-10-05T00:00:00.000Z",
        });

        const targetPin = ThreadId.make("race-pin");
        const targetMsg = ThreadId.make("race-msg");
        const targetApproval = ThreadId.make("race-approval");

        for (const [index, id] of [targetPin, targetMsg, targetApproval].entries()) {
          yield* harness.createSideChat({
            threadId: id,
            parentThreadId: parentA,
            title: `Race side chat ${index + 1}`,
            createdAt: `2026-10-05T0${index + 1}:00:00.000Z`,
            completedAt: `2026-10-05T0${index + 1}:05:00.000Z`,
            schedule: {
              vmAgentId: agentA,
              scheduleTaskId: sched1,
              scheduleRunId: VmAgentTaskRunId.make(`run-race-${index + 1}`),
            },
          });
        }

        const candidates = yield* harness.scheduledSideChats.listCleanupCandidates({
          parentThreadId: parentA,
          scheduleTaskId: sched1,
        });
        const byId = new Map(candidates.map((c) => [c.threadId, c] as const));

        yield* harness.dispatch({
          type: "thread.meta.update",
          commandId: harness.nextCommandId("concurrent-pin"),
          threadId: targetPin,
          pinned: true,
        });
        yield* harness.dispatch({
          type: "thread.turn.start",
          commandId: harness.nextCommandId("concurrent-msg"),
          threadId: targetMsg,
          message: {
            messageId: MessageId.make("msg-concurrent-new"),
            role: "user",
            text: "Do not archive me",
            attachments: [],
          },
          modelSelection: MODEL,
          runtimeMode: "full-access",
          interactionMode: "agent",
          createdAt: "2026-10-05T10:00:00.000Z",
        });
        yield* harness.dispatch({
          type: "thread.activity.append",
          commandId: harness.nextCommandId("concurrent-approval"),
          threadId: targetApproval,
          activity: {
            id: EventId.make("act-concurrent-approval"),
            tone: "approval",
            kind: "approval.requested",
            summary: "Needs approval",
            payload: {
              requestId: ApprovalRequestId.make("req-concurrent-approval"),
              requestKind: "command",
            },
            turnId: TurnId.make(`turn:${targetApproval}`),
            createdAt: "2026-10-05T10:00:00.000Z",
          },
          createdAt: "2026-10-05T10:00:00.000Z",
        });

        for (const id of [targetPin, targetMsg, targetApproval]) {
          const candidate = byId.get(id)!;
          const exit = yield* Effect.exit(
            harness.engine.dispatch({
              type: "thread.archive",
              commandId: harness.nextCommandId(`stale-archive-${id}`),
              threadId: candidate.threadId,
              scheduledSideChatCleanup: {
                expectedParentThreadId: candidate.parentThreadId,
                expectedCompletedTurnId: candidate.completedTurnId,
                expectedCompletedAt: candidate.completedAt,
                expectedUpdatedAt: candidate.updatedAt,
              },
            }),
          );
          expect(exit._tag).toBe("Failure");
        }

        const activeIds = new Set(
          (yield* harness.snapshots.getShellSnapshot()).threads.map((t) => t.id),
        );
        expect(activeIds.has(targetPin)).toBe(true);
        expect(activeIds.has(targetMsg)).toBe(true);
        expect(activeIds.has(targetApproval)).toBe(true);
      }).pipe(Effect.provide(makeRetentionTestLayer())),
  );

  it.effect(
    "resolves schedule provenance only when ownership is certain and ignores manual or interactive turns",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const parentA = ThreadId.make("parent-prov");
        const agentA = VmAgentId.make("agent-prov");
        const sched1 = VmAgentTaskId.make("sched-prov");
        const runId = VmAgentTaskRunId.make("run-prov-1");
        const runMsgId = MessageId.make(`vm-task:${runId}`);

        yield* harness.createProjectAndParent({
          vmAgentId: agentA,
          name: "Acme Provenance",
          handle: "acme-prov",
          threadId: parentA,
          createdAt: "2026-10-06T00:00:00.000Z",
          createProject: true,
        });
        yield* harness.createScheduledTask({
          taskId: sched1,
          vmAgentId: agentA,
          title: "Provenance schedule",
          createdAt: "2026-10-06T00:00:00.000Z",
        });

        const beforeRun =
          yield* harness.scheduledSideChats.resolveActiveScheduledRunProvenance(parentA);
        expect(Option.isNone(beforeRun)).toBe(true);

        yield* harness.workspaces.claimNextDue({ runId, now: "2026-10-06T01:00:00.000Z" });
        yield* harness.workspaces.setRunRunning({
          runId,
          messageId: runMsgId,
          startedAt: "2026-10-06T01:00:01.000Z",
        });
        yield* harness.dispatch({
          type: "thread.turn.start",
          commandId: harness.nextCommandId("sched-turn"),
          threadId: parentA,
          message: {
            messageId: runMsgId,
            role: "user",
            text: "[Scheduled task: Provenance schedule]",
            inputOrigin: "agent-loop",
            attachments: [],
          },
          modelSelection: MODEL,
          runtimeMode: "full-access",
          interactionMode: "agent",
          createdAt: "2026-10-06T01:00:01.000Z",
        });

        const duringRun =
          yield* harness.scheduledSideChats.resolveActiveScheduledRunProvenance(parentA);
        expect(Option.getOrNull(duringRun)).toEqual({
          vmAgentId: agentA,
          parentThreadId: parentA,
          scheduleTaskId: sched1,
          scheduleRunId: runId,
        });

        const childSideChat = ThreadId.make("prov-child-side");
        yield* harness.createSideChat({
          threadId: childSideChat,
          parentThreadId: parentA,
          title: "Scheduled child",
          createdAt: "2026-10-06T01:01:00.000Z",
          completedAt: "2026-10-06T01:02:00.000Z",
          schedule: {
            vmAgentId: agentA,
            scheduleTaskId: sched1,
            scheduleRunId: runId,
          },
        });
        const siblingProv =
          yield* harness.scheduledSideChats.resolveActiveScheduledRunProvenance(childSideChat);
        expect(Option.getOrNull(siblingProv)).toEqual({
          vmAgentId: agentA,
          parentThreadId: parentA,
          scheduleTaskId: sched1,
          scheduleRunId: runId,
        });

        yield* harness.dispatch({
          type: "thread.turn.start",
          commandId: harness.nextCommandId("manual-side-msg"),
          threadId: childSideChat,
          message: {
            messageId: MessageId.make("human-manual-msg"),
            role: "user",
            text: "Actually let me explore this manually",
            attachments: [],
          },
          modelSelection: MODEL,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: "2026-10-06T01:03:00.000Z",
        });
        const afterManualReply =
          yield* harness.scheduledSideChats.resolveActiveScheduledRunProvenance(childSideChat);
        expect(Option.isNone(afterManualReply)).toBe(true);

        const manualTurnId = TurnId.make("turn-human-interactive");
        yield* harness.dispatch({
          type: "thread.turn.start",
          commandId: harness.nextCommandId("human-parent-msg"),
          threadId: parentA,
          message: {
            messageId: MessageId.make("human-parent-prompt"),
            role: "user",
            text: "Manual interactive question",
            attachments: [],
          },
          modelSelection: MODEL,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: "2026-10-06T01:04:00.000Z",
        });
        yield* harness.sql`
          UPDATE projection_turns
          SET turn_id = ${manualTurnId}, state = 'running', started_at = '2026-10-06T01:04:00.000Z'
          WHERE thread_id = ${parentA} AND pending_message_id = 'human-parent-prompt'
        `;
        yield* harness.dispatch({
          type: "thread.session.set",
          commandId: harness.nextCommandId("human-parent-session"),
          threadId: parentA,
          session: {
            threadId: parentA,
            status: "running",
            providerName: "codex",
            providerInstanceId: MODEL.instanceId,
            runtimeMode: "full-access",
            activeTurnId: manualTurnId,
            lastError: null,
            updatedAt: "2026-10-06T01:04:00.000Z",
          },
          createdAt: "2026-10-06T01:04:00.000Z",
        });
        const duringManualParentTurn =
          yield* harness.scheduledSideChats.resolveActiveScheduledRunProvenance(parentA);
        expect(Option.isNone(duringManualParentTurn)).toBe(true);
      }).pipe(Effect.provide(makeRetentionTestLayer())),
  );

  it.effect(
    "never blocks scheduled reuse dispatch or alters parent selection when cleanup errors",
    () =>
      Effect.gen(function* () {
        const iso = "2026-10-07T00:00:00.000Z";
        const vmAgentId = VmAgentId.make("agent-nonblocking");
        const parentThreadId = ThreadId.make("thread-nonblocking-parent");
        const taskId = VmAgentTaskId.make("task-nonblocking");
        const runId = VmAgentTaskRunId.make("run-nonblocking-1");

        const task: VmAgentTask = {
          taskId,
          vmAgentId,
          title: "Recurring check",
          prompt: "Check status",
          completionCriteria: ["Done"],
          status: "active",
          schedule: { kind: "interval", everyMinutes: 30 },
          nextRunAt: iso,
          createdBy: "user",
          approvalState: "approved",
          notificationPolicy: "never",
          artifactId: null,
          createdAt: iso,
          updatedAt: iso,
        };
        const run: VmAgentTaskRun = {
          runId,
          taskId,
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
          name: "Nonblocking Agent",
          handle: "nonblocking",
          purpose: "Test non-blocking cleanup",
          vmId: VmId.make("vm-nonblocking"),
          threadId: parentThreadId,
          status: "running",
          controlMode: "agent",
          icon: null,
          guestIp: "127.0.0.1",
          lastError: null,
          createdAt: iso,
          updatedAt: iso,
        };

        const dispatched: OrchestrationCommand[] = [];
        const cleanupTargets: Array<{ parentThreadId: ThreadId; scheduleTaskId: VmAgentTaskId }> =
          [];
        let failedRunCalled = false;

        const started = yield* Deferred.make<void>();
        const cleanupAttempted = yield* Deferred.make<void>();
        let claimedOnce = false;

        const failingRetention: ScheduledSideChatRetentionShape = {
          cleanupNow: () => Effect.die(new Error("Simulated cleanup crash")),
          enqueueCleanup: (target) => {
            cleanupTargets.push({
              parentThreadId: target.parentThreadId,
              scheduleTaskId: target.scheduleTaskId,
            });
            return Deferred.succeed(cleanupAttempted, undefined).pipe(
              Effect.andThen(Effect.die(new Error("Simulated enqueue defect"))),
            );
          },
          drain: Effect.void,
        };

        const dependencies = Layer.mergeAll(
          Layer.succeed(VmAgentStore, {
            getById: () => Effect.succeed(Option.some(agent)),
          } as never),
          Layer.succeed(OrchestrationEngineService, {
            dispatch: (command: OrchestrationCommand) => {
              dispatched.push(command);
              if (command.type === "thread.turn.start") {
                return Deferred.succeed(started, undefined).pipe(Effect.as({ sequence: 1 }));
              }
              return Effect.succeed({ sequence: 1 });
            },
          } as never),
          Layer.succeed(ProjectionSnapshotQuery, {
            getThreadShellById: () =>
              Effect.succeed(
                Option.some({
                  id: parentThreadId,
                  latestTurn: null,
                  pendingWork: null,
                  modelSelection: MODEL,
                  runtimeMode: "full-access",
                  session: null,
                }),
              ),
          } as never),
          Layer.succeed(ServerSettingsService, {
            getSettings: Effect.succeed({}),
          } as never),
          Layer.succeed(VmAgentWorkspaceStore, {
            getTask: () => Effect.succeed(Option.some(task)),
            snapshot: () => Effect.succeed({ blockers: [] }),
            listRunObservations: () => Effect.succeed([]),
            claimNextDue: () => {
              if (claimedOnce) return Effect.succeed(Option.none());
              claimedOnce = true;
              return Effect.succeed(Option.some({ task, run }));
            },
            setRunRunning: () => Effect.void,
            completeRun: () => {
              failedRunCalled = true;
              return Effect.void;
            },
          } as never),
          Layer.succeed(VmAgentCollaborationStore, {
            listExpired: () => Effect.succeed([]),
            getByTaskId: () => Effect.succeed(Option.none()),
            getByRunId: () => Effect.succeed(Option.none()),
            markRunClaimed: () => Effect.void,
            complete: () => Effect.void,
          } as never),
          Layer.mock(ThreadWorkObligationRepository)({
            getByKey: () => Effect.succeed(Option.none()),
          }),
          Layer.succeed(VmAgentCollaboration, { refresh: Effect.void } as never),
          Layer.succeed(VmAgentWorkspace, { refresh: () => Effect.void } as never),
          Layer.succeed(ScheduledSideChatRetention, failingRetention),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const scheduler = yield* VmAgentTaskScheduler;
            yield* scheduler.start();
            yield* Deferred.await(started);
            yield* Deferred.await(cleanupAttempted);
          }).pipe(Effect.provide(VmAgentTaskSchedulerLive.pipe(Layer.provide(dependencies)))),
        );

        const turnStarts = dispatched.filter((c) => c.type === "thread.turn.start");
        expect(turnStarts).toHaveLength(1);
        expect(turnStarts[0]?.threadId).toBe(parentThreadId);
        expect(cleanupTargets).toEqual([{ parentThreadId, scheduleTaskId: taskId }]);
        expect(failedRunCalled).toBe(false);
      }),
  );
});
