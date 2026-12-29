import {
  type BackgroundTurnLimits,
  type ServerProvider,
  VM_AGENT_DELEGATION_MAX_CHILD_DELEGATIONS_CEILING,
  type VmAgentCollaborationAgentSummary,
  VmAgentDelegationId,
  VmAgentId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentCollaborationStore } from "../../../persistence/Services/VmAgentCollaborations.ts";
import { VmAgentScheduledSideChatStore } from "../../../persistence/Services/VmAgentScheduledSideChats.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import {
  availableAlternativeProviders,
  detectThreadUsageLimit,
  findProviderUsageLimit,
  formatInspectUsageLimitWarning,
  formatMessageUsageLimitRefusal,
  formatStartUsageLimitRefusal,
  readProviderSnapshots,
  usageLimitErrorCode,
} from "../../../provider/usageLimitStatus.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { resolveOwningVmAgent } from "../../../vm/owningAgent.ts";
import { type CollaborationActor, VmAgentCollaboration } from "../../../vm/VmAgentCollaboration.ts";
import { VmAgentTaskScheduler } from "../../../vm/VmAgentTaskScheduler.ts";
import { AgentCollaborationToolkit } from "./tools.ts";
import {
  AgentCollaborationCapabilityUnavailableError,
  AgentCollaborationInvalidInputError,
  AgentCollaborationNoActorError,
  AgentCollaborationOperationFailedError,
  AgentCollaborationRefusedError,
  type AgentCollaborationInput,
} from "./types.ts";

type ResolvedActor =
  | {
      readonly kind: "agent";
      readonly actor: Extract<CollaborationActor, { readonly kind: "agent" }>;
    }
  | {
      readonly kind: "worker";
      readonly actor: Extract<CollaborationActor, { readonly kind: "worker" }>;
      readonly rootVmAgentId: VmAgentId;
    };

const operationFailure = (operation: string) => (error: unknown) =>
  new AgentCollaborationOperationFailedError({
    operation,
    detail: error instanceof Error ? error.message : String(error),
  });

const requireField = <K extends keyof AgentCollaborationInput>(
  input: AgentCollaborationInput,
  field: K,
): Effect.Effect<NonNullable<AgentCollaborationInput[K]>, AgentCollaborationInvalidInputError> => {
  const value = input[field];
  if (value === undefined || (typeof value === "string" && value.trim().length === 0)) {
    return Effect.fail(
      new AgentCollaborationInvalidInputError({ action: input.action, missing: String(field) }),
    );
  }
  return Effect.succeed(value as NonNullable<AgentCollaborationInput[K]>);
};

export const handleAgentCollaboration = Effect.fn("AgentCollaboration.handle")(function* (
  input: AgentCollaborationInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  if (!invocation.capabilities.has("collaboration")) {
    return yield* new AgentCollaborationCapabilityUnavailableError({
      threadId: invocation.threadId,
    });
  }
  const agents = yield* VmAgentStore;
  const store = yield* VmAgentCollaborationStore;
  const projection = yield* ProjectionSnapshotQuery;
  const collaboration = yield* VmAgentCollaboration;
  const scheduler = yield* VmAgentTaskScheduler;
  const scheduledSideChats = Option.getOrNull(
    yield* Effect.serviceOption(VmAgentScheduledSideChatStore),
  );

  /**
   * The delegated worker comes first: a worker thread is a side chat of an
   * agent's chat, and resolving it as that agent would let it create
   * grandchildren. Any other side chat of an agent acts as the agent. Every
   * other chat has no actor and may only read the roster.
   */
  const resolveActor = Effect.fn("AgentCollaboration.resolveActor")(function* () {
    const workerDelegation = yield* store
      .getByWorkerThreadId(invocation.threadId)
      .pipe(Effect.mapError(operationFailure("resolving the delegated worker")));
    if (Option.isSome(workerDelegation)) {
      return {
        kind: "worker",
        actor: { kind: "worker", delegationId: workerDelegation.value.delegationId },
        rootVmAgentId: workerDelegation.value.rootVmAgentId,
      } satisfies ResolvedActor;
    }
    const owningAgent = yield* resolveOwningVmAgent({
      threadId: invocation.threadId,
      getAgentByThreadId: agents.getByThreadId,
      getThreadShellById: projection.getThreadShellById,
    }).pipe(Effect.mapError(operationFailure("resolving the calling agent")));
    if (Option.isNone(owningAgent)) return null;
    return {
      kind: "agent",
      actor: { kind: "agent", vmAgentId: owningAgent.value.vmAgentId },
    } satisfies ResolvedActor;
  });
  const enrichAgentsWithUsageLimit = Effect.fn("AgentCollaboration.enrichAgentsWithUsageLimit")(
    function* (
      summaries: ReadonlyArray<VmAgentCollaborationAgentSummary>,
      providers: ReadonlyArray<ServerProvider>,
      nowMs: number,
    ) {
      const agentRows = yield* agents.list().pipe(Effect.orElseSucceed(() => []));
      const threadIdByAgent = new Map(
        agentRows.map((agent) => [agent.vmAgentId, agent.threadId] as const),
      );
      return yield* Effect.forEach(
        summaries,
        (summary) =>
          Effect.gen(function* () {
            const threadId = threadIdByAgent.get(summary.vmAgentId) ?? null;
            const thread =
              threadId === null
                ? Option.none()
                : yield* projection
                    .getThreadShellById(threadId)
                    .pipe(Effect.orElseSucceed(() => Option.none()));
            const usageLimit = Option.isSome(thread)
              ? detectThreadUsageLimit(thread.value, providers, nowMs)
              : summary.providerInstanceId !== null
                ? findProviderUsageLimit(
                    { instanceId: summary.providerInstanceId, model: summary.model },
                    providers,
                    nowMs,
                  )
                : null;
            if (usageLimit === null) return summary;
            return {
              ...summary,
              ...(usageLimit.source === "session-paused" ? { pausedOnUsageLimit: true } : {}),
              usageLimit,
            };
          }),
        { concurrency: 8 },
      );
    },
  );

  const resolved: ResolvedActor | null = yield* resolveActor();
  if (resolved === null) {
    if (input.action !== "list_agents") {
      return yield* new AgentCollaborationNoActorError({ threadId: invocation.threadId });
    }
    const roster = yield* collaboration.snapshot();
    const providers = yield* readProviderSnapshots();
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const enrichedAgents = yield* enrichAgentsWithUsageLimit(roster.agents, providers, nowMs);
    const pausedCount = enrichedAgents.filter((agent) => agent.pausedOnUsageLimit === true).length;
    return {
      action: input.action,
      status: `${enrichedAgents.length} agent${enrichedAgents.length === 1 ? "" : "s"} in this environment${
        pausedCount > 0 ? ` (${pausedCount} paused on a usage limit)` : ""
      }. To reach one, find its chat with workspace_consult list_threads (isAgent) and message it with ask.`,
      agents: enrichedAgents,
      hasMoreAgents: roster.hasMoreAgents === true,
    };
  }

  const actorSnapshot = Effect.fn("AgentCollaboration.actorSnapshot")(function* () {
    const ownerId = resolved.kind === "agent" ? resolved.actor.vmAgentId : resolved.rootVmAgentId;
    const snapshot = yield* collaboration.snapshotForAgent(ownerId);
    if (resolved.kind === "agent") return snapshot;
    const own = snapshot.delegations.find(
      ({ delegation }) => delegation.delegationId === resolved.actor.delegationId,
    );
    if (!own) {
      return { type: "snapshot" as const, agents: [], delegations: [] };
    }
    const allowedAgentIds = new Set(
      [
        own.delegation.rootVmAgentId,
        own.delegation.sourceVmAgentId,
        own.delegation.targetVmAgentId,
      ].filter((id): id is VmAgentId => id !== null),
    );
    return {
      type: "snapshot" as const,
      agents: snapshot.agents.filter((agent) => allowedAgentIds.has(agent.vmAgentId)),
      delegations: [own],
    };
  });

  switch (input.action) {
    case "list_agents": {
      const snapshot = yield* actorSnapshot();
      const providers = yield* readProviderSnapshots();
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const enrichedAgents = yield* enrichAgentsWithUsageLimit(snapshot.agents, providers, nowMs);
      const pausedCount = enrichedAgents.filter(
        (agent) => agent.pausedOnUsageLimit === true,
      ).length;
      return {
        action: input.action,
        status: `${enrichedAgents.length} collaborator${enrichedAgents.length === 1 ? "" : "s"} available in this scope${
          pausedCount > 0 ? ` (${pausedCount} paused on a usage limit)` : ""
        }.`,
        agents: enrichedAgents,
        hasMoreAgents: snapshot.hasMoreAgents === true,
      };
    }
    case "list_work": {
      const snapshot = yield* actorSnapshot();
      return {
        action: input.action,
        status: `${snapshot.delegations.length} delegated work item${snapshot.delegations.length === 1 ? "" : "s"} visible.`,
        work: snapshot.delegations,
        hasMoreWork: snapshot.hasMoreDelegations === true,
      };
    }
    case "delegate": {
      if (resolved.kind !== "agent") {
        return yield* new AgentCollaborationInvalidInputError({
          action: input.action,
          missing: "a custom agent's chat or side chat (delegated workers cannot create workers)",
        });
      }
      const targetKind = yield* requireField(input, "targetKind");
      const title = yield* requireField(input, "title");
      const task = yield* requireField(input, "task");
      const idempotencyKey = yield* requireField(input, "idempotencyKey");
      const target =
        targetKind === "agent"
          ? {
              kind: "agent" as const,
              vmAgentId: yield* requireField(input, "targetVmAgentId"),
            }
          : {
              kind: "ephemeral" as const,
              ...(input.workerLabel?.trim() ? { label: input.workerLabel.trim() } : {}),
            };
      const providers = yield* readProviderSnapshots();
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (target.kind === "agent") {
        const targetAgent = yield* agents
          .getById(target.vmAgentId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(targetAgent) && targetAgent.value.threadId !== null) {
          const targetThread = yield* projection
            .getThreadShellById(targetAgent.value.threadId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(targetThread)) {
            const usageLimit = detectThreadUsageLimit(targetThread.value, providers, nowMs);
            if (usageLimit !== null) {
              const alternatives = availableAlternativeProviders(
                providers,
                usageLimit.providerInstanceId,
                nowMs,
              );
              return yield* new AgentCollaborationRefusedError({
                reason:
                  usageLimit.source === "session-paused"
                    ? formatMessageUsageLimitRefusal({
                        targetLabel: `agent "${targetAgent.value.name}"`,
                        usageLimit,
                        alternatives,
                      })
                    : formatStartUsageLimitRefusal({
                        actionLabel: `delegate work to agent "${targetAgent.value.name}"`,
                        usageLimit,
                        alternatives,
                      }),
                code: usageLimitErrorCode(usageLimit),
                usageLimit,
              });
            }
          }
        }
      } else {
        const sourceAgent = yield* agents
          .getById(resolved.actor.vmAgentId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(sourceAgent) && sourceAgent.value.threadId !== null) {
          const sourceThread = yield* projection
            .getThreadShellById(sourceAgent.value.threadId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(sourceThread)) {
            const usageLimit = findProviderUsageLimit(
              sourceThread.value.modelSelection,
              providers,
              nowMs,
            );
            if (usageLimit !== null) {
              const alternatives = availableAlternativeProviders(
                providers,
                usageLimit.providerInstanceId,
                nowMs,
              );
              return yield* new AgentCollaborationRefusedError({
                reason: formatStartUsageLimitRefusal({
                  actionLabel: "delegate work to an ephemeral worker",
                  usageLimit,
                  alternatives,
                }),
                code: usageLimitErrorCode(usageLimit),
                usageLimit,
              });
            }
          }
        }
      }
      const scheduleProvenance =
        target.kind === "ephemeral" && scheduledSideChats !== null
          ? yield* scheduledSideChats
              .resolveActiveScheduledRunProvenance(invocation.threadId)
              .pipe(Effect.catchCause(() => Effect.succeed(Option.none())))
          : Option.none();
      const created = yield* collaboration.delegate(resolved.actor.vmAgentId, {
        target,
        title: title.trim(),
        task: task.trim(),
        completionCriteria: input.completionCriteria,
        requestedCapabilities: input.requestedCapabilities,
        requestedMaxActiveChildren: input.requestedMaxActiveChildren,
        idempotencyKey: idempotencyKey.trim(),
        ...(Option.isSome(scheduleProvenance) &&
        scheduleProvenance.value.vmAgentId === resolved.actor.vmAgentId
          ? {
              originSchedule: {
                taskId: scheduleProvenance.value.scheduleTaskId,
                runId: scheduleProvenance.value.scheduleRunId,
              },
            }
          : {}),
      });
      yield* scheduler.wake();
      const activeCounts = yield* store.countActiveForRoot(created.delegation.rootVmAgentId).pipe(
        Effect.orElseSucceed(() => ({
          pendingApproval: 0,
          queued: 0,
          running: 0,
          waitingInput: 0,
        })),
      );
      const settingsService = Option.getOrNull(yield* Effect.serviceOption(ServerSettingsService));
      const turnLimits =
        settingsService === null
          ? Option.none<BackgroundTurnLimits>()
          : yield* settingsService.getSettings.pipe(
              Effect.map((value) => Option.some(value.backgroundTurnLimits)),
              Effect.orElseSucceed(() => Option.none<BackgroundTurnLimits>()),
            );
      const childLimit = created.delegation.effectiveLimits.maxChildDelegations;
      const inUse =
        activeCounts.pendingApproval +
        activeCounts.queued +
        activeCounts.running +
        activeCounts.waitingInput;
      const bindingNote = Option.match(turnLimits, {
        onNone: () => "",
        onSome: (limits) =>
          childLimit > limits.perProvider
            ? ` This environment runs ${limits.perProvider} automatic turns per provider (${limits.global} overall) at once, so workers past that wait for a free slot.`
            : "",
      });
      return {
        action: input.action,
        status: `Delegated work accepted as ${created.delegation.status}. Worker slots ${inUse} of ${childLimit} in use (${activeCounts.running} running, ${activeCounts.queued} queued, ${activeCounts.waitingInput} waiting for input, ${activeCounts.pendingApproval} pending approval).${bindingNote}`,
        receipt: created.receipt,
        workerSlots: {
          limit: childLimit,
          raisableTo: VM_AGENT_DELEGATION_MAX_CHILD_DELEGATIONS_CEILING,
          ...activeCounts,
          ...Option.match(turnLimits, {
            onNone: () => ({}),
            onSome: (limits) => ({
              providerTurnsAtOnce: limits.perProvider,
              globalTurnsAtOnce: limits.global,
            }),
          }),
        },
      };
    }
    case "read_work": {
      const delegationId = VmAgentDelegationId.make(yield* requireField(input, "delegationId"));
      const detail = yield* collaboration.getDetail(resolved.actor, delegationId);
      const providers = yield* readProviderSnapshots();
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const targetThreadId =
        detail.delegation.workerThreadId ??
        (detail.delegation.targetVmAgentId !== null
          ? (Option.getOrNull(
              yield* agents
                .getById(detail.delegation.targetVmAgentId)
                .pipe(Effect.orElseSucceed(() => Option.none())),
            )?.threadId ?? null)
          : null);
      const targetThread =
        targetThreadId === null
          ? Option.none()
          : yield* projection
              .getThreadShellById(targetThreadId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
      const usageLimit = Option.isSome(targetThread)
        ? detectThreadUsageLimit(targetThread.value, providers, nowMs)
        : null;
      const warning = usageLimit
        ? ` Warning: ${formatInspectUsageLimitWarning({
            usageLimit,
            alternatives: availableAlternativeProviders(
              providers,
              usageLimit.providerInstanceId,
              nowMs,
            ),
          })}`
        : "";
      return {
        action: input.action,
        status: `Delegated work loaded.${warning}`,
        detail,
        ...(usageLimit?.source === "session-paused" ? { pausedOnUsageLimit: true } : {}),
        ...(usageLimit ? { usageLimit } : {}),
      };
    }
    case "send_message": {
      const delegationId = VmAgentDelegationId.make(yield* requireField(input, "delegationId"));
      const message = yield* requireField(input, "message");
      if (resolved.kind === "agent") {
        const delegation = yield* store
          .getById(delegationId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const isSourceSide =
          Option.isSome(delegation) &&
          (resolved.actor.vmAgentId === delegation.value.rootVmAgentId ||
            resolved.actor.vmAgentId === delegation.value.sourceVmAgentId);
        if (Option.isSome(delegation) && isSourceSide) {
          const targetThreadId =
            delegation.value.workerThreadId ??
            (delegation.value.targetVmAgentId !== null
              ? (Option.getOrNull(
                  yield* agents
                    .getById(delegation.value.targetVmAgentId)
                    .pipe(Effect.orElseSucceed(() => Option.none())),
                )?.threadId ?? null)
              : null);
          if (targetThreadId !== null) {
            const targetThread = yield* projection
              .getThreadShellById(targetThreadId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            if (Option.isSome(targetThread)) {
              const providers = yield* readProviderSnapshots();
              const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
              const usageLimit = detectThreadUsageLimit(targetThread.value, providers, nowMs);
              if (usageLimit !== null) {
                const alternatives = availableAlternativeProviders(
                  providers,
                  usageLimit.providerInstanceId,
                  nowMs,
                );
                return yield* new AgentCollaborationRefusedError({
                  reason: formatMessageUsageLimitRefusal({
                    targetLabel: `delegated work "${delegation.value.title}"`,
                    usageLimit,
                    alternatives,
                  }),
                  code: usageLimitErrorCode(usageLimit),
                  usageLimit,
                });
              }
            }
          }
        }
      }
      const receipt = yield* collaboration.sendMessage(resolved.actor, {
        delegationId,
        message: message.trim(),
        kind: input.kind,
        waitForReply: input.waitForReply,
      });
      yield* scheduler.wake();
      return { action: input.action, status: "Message recorded.", receipt };
    }
    case "cancel": {
      const delegationId = VmAgentDelegationId.make(yield* requireField(input, "delegationId"));
      const receipt = yield* collaboration.cancel(resolved.actor, delegationId);
      return { action: input.action, status: "Delegated work cancelled.", receipt };
    }
  }
});

const handlers = {
  agent_collaboration: handleAgentCollaboration,
} satisfies Parameters<typeof AgentCollaborationToolkit.toLayer>[0];

export const AgentCollaborationToolkitHandlersLive = AgentCollaborationToolkit.toLayer(handlers);
