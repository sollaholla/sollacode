import { recoveryDeliverySourceMessageId } from "../../agentModeContinuation.ts";
import {
  ApprovalRequestId,
  PROVIDER_SHARED_TURN_KIND,
  EventId,
  MessageId,
  type OrchestrationEvent,
  type OrchestrationMessage,
  ThreadId,
  type ThreadTokenUsageSnapshot,
  TurnId,
  type OrchestrationCheckpointSummary,
  type OrchestrationProposedPlan,
  type OrchestrationThreadActivity,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import { isToolLifecycleItemType } from "@t3tools/shared/providerRuntime";
import { TURN_USAGE_ACTIVITY_KIND } from "@t3tools/shared/turnUsage";
import { IDLE_COMPACTION_SUMMARY, idleCompactionReasonOf } from "@t3tools/shared/idleCompaction";

import { isHistoryUnusableFailure } from "../../../provider/historyUnusableFailure.ts";
import { PROVIDER_OVERLOAD_RETRY_REASON_PREFIX } from "../../../provider/providerOverloadRetry.ts";

export const providerTurnKey = (threadId: ThreadId, turnId: TurnId) => `${threadId}:${turnId}`;
export const providerTaskKey = (threadId: ThreadId, taskId: string) => `${threadId}:${taskId}`;
export const providerAssistantStreamKey = (
  threadId: ThreadId,
  turnId: TurnId,
  itemId: string | undefined,
) => `${providerTurnKey(threadId, turnId)}:${itemId ?? "turn"}`;

export interface AssistantSegmentState {
  baseKey: string;
  nextSegmentIndex: number;
  activeMessageId: MessageId | null;
}

export type TurnStartRequestedDomainEvent = Extract<
  OrchestrationEvent,
  { type: "thread.turn-start-requested" }
>;

export type RuntimeIngestionInput =
  | {
      source: "runtime";
      event: ProviderRuntimeEvent;
    }
  | {
      source: "domain";
      event: TurnStartRequestedDomainEvent;
    };

export function toTurnId(value: TurnId | string | undefined): TurnId | undefined {
  return value === undefined ? undefined : TurnId.make(String(value));
}

export function toApprovalRequestId(value: string | undefined): ApprovalRequestId | undefined {
  return value === undefined ? undefined : ApprovalRequestId.make(value);
}

export function sameId(left: string | null | undefined, right: string | null | undefined): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return false;
  }
  return left === right;
}

export function hasAssistantMessageForTurn(
  messages: ReadonlyArray<OrchestrationMessage>,
  turnId: TurnId,
  options?: { readonly streamingOnly?: boolean },
): boolean {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) {
      continue;
    }
    if (message.role !== "assistant" || message.turnId !== turnId) {
      continue;
    }
    if (options?.streamingOnly === true && !message.streaming) {
      continue;
    }
    return true;
  }
  return false;
}

export function findMessageById(
  messages: ReadonlyArray<OrchestrationMessage>,
  messageId: MessageId,
): OrchestrationMessage | undefined {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.id === messageId) {
      return message;
    }
  }
  return undefined;
}

export type ProposedPlanLifecycleFields = Pick<
  OrchestrationProposedPlan,
  "id" | "createdAt" | "implementedAt" | "implementationThreadId" | "closedAt"
>;

export function findProposedPlanById(
  proposedPlans: ReadonlyArray<ProposedPlanLifecycleFields>,
  planId: string,
): ProposedPlanLifecycleFields | undefined {
  for (let index = 0; index < proposedPlans.length; index += 1) {
    const proposedPlan = proposedPlans[index];
    if (proposedPlan?.id === planId) {
      return proposedPlan;
    }
  }
  return undefined;
}

export function hasCheckpointForTurn(
  checkpoints: ReadonlyArray<OrchestrationCheckpointSummary>,
  turnId: TurnId,
): boolean {
  for (let index = 0; index < checkpoints.length; index += 1) {
    if (checkpoints[index]?.turnId === turnId) {
      return true;
    }
  }
  return false;
}

export function maxCheckpointTurnCount(
  checkpoints: ReadonlyArray<OrchestrationCheckpointSummary>,
): number {
  let maxTurnCount = 0;
  for (let index = 0; index < checkpoints.length; index += 1) {
    const checkpoint = checkpoints[index];
    if (checkpoint && checkpoint.checkpointTurnCount > maxTurnCount) {
      maxTurnCount = checkpoint.checkpointTurnCount;
    }
  }
  return maxTurnCount;
}

/**
 * A thought is a transcript row, not a label, so it is bounded rather than
 * clamped to a preview.
 *
 * 600 was sized when reasoning was a summary line folded behind the work
 * disclosure, where a preview was the whole point. Thoughts are now drawn in
 * the timeline as full markdown, typeset like assistant prose, and providers
 * stream entire reasoning blocks into them - so the old cap chopped them
 * mid-sentence and left a visible "..." in the middle of the transcript
 * (reported 2026-09-10). The cap stays only to stop a pathological provider
 * from writing an unbounded payload into the event log; it is far under the
 * 2 MB payload ceiling and above anything a model actually reasons in one step.
 */
const REASONING_DETAIL_LIMIT = 16_000;

/**
 * Activity id shared by a task's progress frames and its completion, so the
 * timeline carries one row per task that moves from "Running <step>" to its
 * outcome. `task.started` keeps its own row as the fixed anchor.
 */
const taskLifecycleActivityId = (threadId: string, taskId: string): EventId =>
  EventId.make(`task:${threadId}:${taskId}`);

function truncateDetail(value: string, limit = 180): string {
  return value.length > limit ? `${value.slice(0, limit - 3)}...` : value;
}

export function normalizeProposedPlanMarkdown(
  planMarkdown: string | undefined,
): string | undefined {
  const trimmed = planMarkdown?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed;
}

export function hasRenderableAssistantText(text: string | undefined): boolean {
  return (text?.trim().length ?? 0) > 0;
}

export function proposedPlanIdForTurn(threadId: ThreadId, turnId: TurnId): string {
  return `plan:${threadId}:turn:${turnId}`;
}

/**
 * One id per proposed plan, not per turn.
 *
 * A turn can propose more than one plan - Claude revising after a mid-turn
 * message, several Grok `<proposed_plan>` blocks, a second Codex plan item -
 * and a turn-keyed id made each one overwrite the last. The provider's own
 * identity for the plan (Codex item, Claude tool use, the adapter's block or
 * request id) keeps them apart, and streamed deltas share it with their
 * completion. Events without one keep the legacy turn key.
 */
export function proposedPlanIdFromEvent(event: ProviderRuntimeEvent, threadId: ThreadId): string {
  const turnId = toTurnId(event.turnId);
  const itemId = event.itemId ?? event.providerRefs?.providerItemId;
  if (turnId) {
    return itemId
      ? `${proposedPlanIdForTurn(threadId, turnId)}:item:${itemId}`
      : proposedPlanIdForTurn(threadId, turnId);
  }
  if (itemId) {
    return `plan:${threadId}:item:${itemId}`;
  }
  return `plan:${threadId}:event:${event.eventId}`;
}

export function assistantSegmentBaseKeyFromEvent(event: ProviderRuntimeEvent): string {
  return String(event.itemId ?? event.turnId ?? event.eventId);
}

export function assistantSegmentMessageId(baseKey: string, segmentIndex: number): MessageId {
  return MessageId.make(
    segmentIndex === 0 ? `assistant:${baseKey}` : `assistant:${baseKey}:segment:${segmentIndex}`,
  );
}

/** The compaction row's label: why it ran, when idle compaction asked for it. */
export function contextCompactionSummary(detail: unknown): string {
  const reason = idleCompactionReasonOf(detail);
  return reason === undefined ? "Context compacted" : IDLE_COMPACTION_SUMMARY[reason];
}

function buildContextWindowActivityPayload(
  event: ProviderRuntimeEvent,
): ThreadTokenUsageSnapshot | undefined {
  if (event.type !== "thread.token-usage.updated" || event.payload.usage.usedTokens <= 0) {
    return undefined;
  }
  return event.payload.usage;
}

export function normalizeRuntimeTurnState(
  value: string | undefined,
): "completed" | "failed" | "interrupted" | "cancelled" {
  switch (value) {
    case "failed":
    case "interrupted":
    case "cancelled":
    case "completed":
      return value;
    default:
      return "completed";
  }
}

export function orchestrationSessionStatusFromRuntimeState(
  state: "starting" | "running" | "waiting" | "ready" | "interrupted" | "stopped" | "error",
): "starting" | "running" | "ready" | "interrupted" | "stopped" | "error" {
  switch (state) {
    case "starting":
      return "starting";
    case "running":
    case "waiting":
      return "running";
    case "ready":
      return "ready";
    case "interrupted":
      return "interrupted";
    case "stopped":
      return "stopped";
    case "error":
      return "error";
  }
}

export function sessionStatusAllowsActiveTurn(
  status: ReturnType<typeof orchestrationSessionStatusFromRuntimeState>,
): boolean {
  return status === "starting" || status === "running";
}

export function runtimeEventWorkObservation(event: ProviderRuntimeEvent): {
  readonly activeTurnId?: TurnId;
  readonly phase:
    | "provider-running"
    | "tool-running"
    | "subagent-running"
    | "provider-retrying"
    | "context-compacting"
    | "waiting-provider-interaction";
} | null {
  const withTurn = (
    phase:
      | "provider-running"
      | "tool-running"
      | "subagent-running"
      | "provider-retrying"
      | "context-compacting"
      | "waiting-provider-interaction",
  ) =>
    event.turnId === undefined ? { phase } : { phase, activeTurnId: TurnId.make(event.turnId) };

  switch (event.type) {
    case "turn.started":
      return withTurn("provider-running");
    case "session.state.changed":
      if (
        event.payload.state === "running" &&
        event.payload.reason?.startsWith(PROVIDER_OVERLOAD_RETRY_REASON_PREFIX)
      ) {
        return withTurn("provider-retrying");
      }
      if (event.payload.state === "waiting") {
        return withTurn("waiting-provider-interaction");
      }
      return event.payload.state === "running" || event.payload.state === "starting"
        ? withTurn("provider-running")
        : null;
    case "request.opened":
    case "user-input.requested":
      return withTurn("waiting-provider-interaction");
    case "request.resolved":
    case "user-input.resolved":
      return withTurn("provider-running");
    case "task.started":
    case "task.progress":
      return withTurn("subagent-running");
    case "task.completed":
      return event.payload.metadataOnly ? null : withTurn("provider-running");
    case "hook.started":
    case "hook.progress":
    case "tool.progress":
    case "tool.summary":
      return withTurn("tool-running");
    case "hook.completed":
      return withTurn("provider-running");
    case "item.started":
    case "item.updated":
      if (event.payload.itemType === "context_compaction") {
        return withTurn("context-compacting");
      }
      if (event.payload.itemType === "collab_agent_tool_call") {
        return withTurn("subagent-running");
      }
      return isToolLifecycleItemType(event.payload.itemType) ? withTurn("tool-running") : null;
    case "item.completed":
      return event.payload.itemType === "context_compaction" ||
        isToolLifecycleItemType(event.payload.itemType)
        ? withTurn("provider-running")
        : null;
    case "thread.state.changed":
      return event.payload.state === "compacted" ? withTurn("provider-running") : null;
    default:
      return null;
  }
}

function requestKindFromCanonicalRequestType(
  requestType: string | undefined,
): "command" | "file-read" | "file-change" | undefined {
  switch (requestType) {
    case "command_execution_approval":
    case "exec_command_approval":
      return "command";
    case "file_read_approval":
      return "file-read";
    case "file_change_approval":
    case "apply_patch_approval":
      return "file-change";
    default:
      return undefined;
  }
}

export function runtimeEventToActivities(
  event: ProviderRuntimeEvent,
  taskTitle?: string,
): ReadonlyArray<OrchestrationThreadActivity> {
  const maybeSequence = (() => {
    const eventWithSequence = event as ProviderRuntimeEvent & { sessionSequence?: number };
    return eventWithSequence.sessionSequence !== undefined
      ? { sequence: eventWithSequence.sessionSequence }
      : {};
  })();
  switch (event.type) {
    case "session.state.changed": {
      if (event.turnId && event.payload.sharedState) {
        const detailRecord =
          typeof event.payload.detail === "object" &&
          event.payload.detail !== null &&
          !Array.isArray(event.payload.detail)
            ? (event.payload.detail as Record<string, unknown>)
            : null;
        const summary =
          typeof detailRecord?.summary === "string" && detailRecord.summary.trim().length > 0
            ? detailRecord.summary.trim()
            : "Shared agent status";
        return [
          {
            id: event.eventId,
            createdAt: event.createdAt,
            tone: "info",
            kind: PROVIDER_SHARED_TURN_KIND,
            summary,
            payload: {
              state: event.payload.sharedState,
              ...(detailRecord?.local === true ? { local: true } : {}),
              ...(typeof detailRecord?.summary === "string"
                ? { detail: detailRecord.summary }
                : {}),
            },
            turnId: event.turnId,
            ...maybeSequence,
          },
        ];
      }
      if (
        event.payload.state !== "running" ||
        !event.payload.reason?.startsWith(PROVIDER_OVERLOAD_RETRY_REASON_PREFIX)
      ) {
        return [];
      }
      return [
        {
          // Retry heartbeats update one durable activity for this logical turn
          // instead of appending an unbounded row per provider attempt.
          id: EventId.make(
            `provider-upstream-retry:${event.threadId}:${event.turnId ?? "session"}`,
          ),
          createdAt: event.createdAt,
          tone: "info",
          kind: "provider.overload.retrying",
          summary: "Provider slow — retrying shortly",
          payload: {
            reason: event.payload.reason,
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "request.opened": {
      if (event.payload.requestType === "tool_user_input") {
        return [];
      }
      const requestKind = requestKindFromCanonicalRequestType(event.payload.requestType);
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "approval",
          kind: "approval.requested",
          summary:
            requestKind === "command"
              ? "Command approval requested"
              : requestKind === "file-read"
                ? "File-read approval requested"
                : requestKind === "file-change"
                  ? "File-change approval requested"
                  : "Approval requested",
          payload: {
            requestId: toApprovalRequestId(event.requestId),
            ...(requestKind ? { requestKind } : {}),
            requestType: event.payload.requestType,
            ...(event.payload.detail ? { detail: event.payload.detail } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "request.resolved": {
      if (event.payload.requestType === "tool_user_input") {
        return [];
      }
      const requestKind = requestKindFromCanonicalRequestType(event.payload.requestType);
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "approval",
          kind: "approval.resolved",
          summary: "Approval resolved",
          payload: {
            requestId: toApprovalRequestId(event.requestId),
            ...(requestKind ? { requestKind } : {}),
            requestType: event.payload.requestType,
            ...(event.payload.decision ? { decision: event.payload.decision } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "runtime.error": {
      if (event.payload.failureKind === "retryable-upstream") {
        return [];
      }
      // A history the provider can no longer accept ("Prompt too long: the
      // maximum context length is …") is recovered without the user: the
      // reactor discards the session history and resumes in a fresh session
      // with a digest, appending its own `provider.history.reset` notice. The
      // raw provider text drew a "Runtime error" card on top of that notice
      // every time (Open World side chat, 2026-09-17).
      if (isHistoryUnusableFailure(event.payload.message)) {
        return [];
      }
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "error",
          kind: "runtime.error",
          summary: "Runtime error",
          payload: {
            message: truncateDetail(event.payload.message),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "tool.denied": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "error",
          kind: "tool.denied",
          summary: `Tool denied: ${event.payload.toolName}`,
          payload: {
            toolName: event.payload.toolName,
            ...(event.payload.toolUseId ? { toolUseId: event.payload.toolUseId } : {}),
            ...(event.payload.reason ? { detail: truncateDetail(event.payload.reason) } : {}),
            ...(event.payload.agentId ? { agentId: event.payload.agentId } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "runtime.warning": {
      const detail =
        event.payload.detail !== null &&
        typeof event.payload.detail === "object" &&
        !Array.isArray(event.payload.detail)
          ? (event.payload.detail as Record<string, unknown>)
          : null;
      if (detail?.kind === "token-optimizer.applied") {
        return [
          {
            id: event.eventId,
            createdAt: event.createdAt,
            tone: "info",
            kind: "token-optimizer.applied",
            summary: truncateDetail(event.payload.message, 120),
            payload: detail,
            turnId: toTurnId(event.turnId) ?? null,
            ...maybeSequence,
          },
        ];
      }
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "runtime.warning",
          // Use the adapter-supplied message as the row label so the work log
          // shows what the warning was about, not a generic "Runtime warning".
          summary: truncateDetail(event.payload.message, 120),
          payload: {
            message: truncateDetail(event.payload.message),
            ...(event.payload.detail !== undefined ? { detail: event.payload.detail } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "turn.plan.updated": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "turn.plan.updated",
          // A task checklist, not a proposed plan, whatever the event is called.
          summary: "Tasks updated",
          payload: {
            plan: event.payload.plan,
            ...(event.payload.explanation !== undefined
              ? { explanation: event.payload.explanation }
              : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "user-input.requested": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "user-input.requested",
          summary: "User input requested",
          payload: {
            ...(event.requestId ? { requestId: event.requestId } : {}),
            questions: event.payload.questions,
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "user-input.resolved": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "user-input.resolved",
          summary: "User input submitted",
          payload: {
            ...(event.requestId ? { requestId: event.requestId } : {}),
            answers: event.payload.answers,
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "task.started": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "task.started",
          summary:
            event.payload.taskType === "plan"
              ? "Plan task started"
              : event.payload.taskType
                ? `${event.payload.taskType} task started`
                : "Task started",
          payload: {
            taskId: event.payload.taskId,
            ...(event.payload.taskType ? { taskType: event.payload.taskType } : {}),
            ...(event.payload.description
              ? { detail: truncateDetail(event.payload.description) }
              : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "task.progress": {
      return [
        {
          // One live row per task, not one per progress frame. A subagent
          // (Claude's Agent tool) reports every tool call it makes as
          // task_progress; appending each as its own activity left a
          // permanent "Running <step>" row per call in the timeline — nine
          // for one short agent on 2026-09-02. The projection and client
          // both replace by id, so the row updates in place and the
          // completion below overwrites it with the outcome.
          id: taskLifecycleActivityId(event.threadId, event.payload.taskId),
          createdAt: event.createdAt,
          tone: "info",
          kind: "task.progress",
          summary:
            (event.payload.title ?? event.payload.description).trim().length > 0
              ? truncateDetail(event.payload.title ?? event.payload.description, 120)
              : "Reasoning update",
          payload: {
            taskId: event.payload.taskId,
            ...((event.payload.title ?? event.payload.description).trim().length > 0
              ? { title: truncateDetail(event.payload.title ?? event.payload.description, 120) }
              : {}),
            detail: truncateDetail(event.payload.summary ?? event.payload.description),
            ...(event.payload.summary ? { summary: truncateDetail(event.payload.summary) } : {}),
            ...(event.payload.lastToolName ? { lastToolName: event.payload.lastToolName } : {}),
            ...(event.payload.usage !== undefined ? { usage: event.payload.usage } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "task.completed": {
      const previewSource = event.payload.summary ?? event.payload.output;
      return [
        {
          id: taskLifecycleActivityId(event.threadId, event.payload.taskId),
          createdAt: event.createdAt,
          tone: event.payload.status === "failed" ? "error" : "info",
          kind: "task.completed",
          summary:
            event.payload.status === "failed"
              ? "Task failed"
              : event.payload.status === "stopped"
                ? "Task stopped"
                : "Task completed",
          payload: {
            taskId: event.payload.taskId,
            status: event.payload.status,
            ...((event.payload.title ?? taskTitle)
              ? { title: truncateDetail(event.payload.title ?? taskTitle!, 120) }
              : {}),
            ...(event.payload.metadataOnly ? { metadataOnly: true } : {}),
            // summary + detail mirror task.progress: clients label the row from
            // summary and keep detail for the preview/expanded body.
            ...(previewSource
              ? {
                  summary: truncateDetail(previewSource),
                  detail: truncateDetail(previewSource),
                }
              : {}),
            ...(event.payload.usage !== undefined ? { usage: event.payload.usage } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "message.delivered": {
      // Recorded as an activity purely so the client can mark the message read.
      // Clients skip this kind when rendering the work log — it is a delivery
      // receipt, not something the user asked to watch happen.
      const receipt = {
        id: event.eventId,
        createdAt: event.createdAt,
        tone: "info" as const,
        kind: "message.delivered" as const,
        summary: "Message delivered to the provider",
        payload: {
          messageId: event.payload.messageId,
        },
        turnId: toTurnId(event.turnId) ?? null,
        ...maybeSequence,
      };
      // Active-turn recovery delivers the user's turn under a synthetic
      // messageId that embeds the origin message. Clients key the delivery
      // indicator on the origin id, so without unwrapping it here the user's
      // message reads "Queued" forever after any recovered turn.
      const originMessageId = event.payload.messageId.startsWith("active-turn-recovery-delivery:")
        ? recoveryDeliverySourceMessageId(event.threadId, event.payload.messageId)
        : null;
      if (originMessageId === null) return [receipt];
      return [
        receipt,
        {
          ...receipt,
          id: EventId.make(`${event.eventId}:origin`),
          payload: { messageId: originMessageId },
        },
      ];
    }

    case "thread.state.changed": {
      if (event.payload.state !== "compacted") {
        return [];
      }

      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "context-compaction",
          summary: contextCompactionSummary(event.payload.detail),
          payload: {
            state: event.payload.state,
            ...(event.payload.detail !== undefined ? { detail: event.payload.detail } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "turn.completed": {
      const usage = event.payload.turnUsage;
      if (usage === undefined) return [];
      return [
        {
          // One row per turn: a repeated completion replaces it.
          id: EventId.make(`turn-usage:${event.threadId}:${event.turnId ?? event.eventId}`),
          createdAt: event.createdAt,
          tone: "info",
          kind: TURN_USAGE_ACTIVITY_KIND,
          summary: "Turn usage",
          payload: {
            provider: event.provider,
            ...(event.providerInstanceId !== undefined
              ? { providerInstanceId: event.providerInstanceId }
              : {}),
            ...usage,
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "thread.token-usage.updated": {
      const payload = buildContextWindowActivityPayload(event);
      if (!payload) {
        return [];
      }

      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "context-window.updated",
          summary: "Context window updated",
          payload,
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "account.rate-limits.updated": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "provider.usage.updated",
          summary: "Provider usage updated",
          payload: {
            provider: event.provider,
            ...(event.providerInstanceId ? { providerInstanceId: event.providerInstanceId } : {}),
            rateLimits: event.payload.rateLimits,
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "item.updated": {
      if (event.payload.itemType === "reasoning") {
        return [
          {
            // Thought chunks arrive many times a second. One durable row per
            // reasoning item is what the timeline should show — "Grok is
            // thinking" — not a flood of identical updates. ACP adapters key
            // every chunk to one item per thread, so they still collapse to a
            // single row; a bridge that publishes each of the model's comments
            // under its own item id gets one row per comment instead of every
            // thought overwriting the last (reported 2026-09-01).
            id: EventId.make(
              `reasoning:${event.threadId}:${event.turnId ?? "session"}${
                event.itemId ? `:${event.itemId}` : ""
              }`,
            ),
            createdAt: event.createdAt,
            tone: "info",
            kind: "reasoning.updated",
            summary: event.payload.title ?? "Thinking",
            payload: {
              itemType: "reasoning",
              ...(event.payload.title ? { title: event.payload.title } : {}),
              // A thought is a sentence or two the model wrote for the user;
              // the 180-character tool-detail cap cut most of them mid-clause.
              ...(event.payload.detail
                ? { detail: truncateDetail(event.payload.detail, REASONING_DETAIL_LIMIT) }
                : {}),
              // The model's own working: clients fold it to one line.
              ...(event.payload.folded === true ? { folded: true } : {}),
            },
            turnId: toTurnId(event.turnId) ?? null,
            ...maybeSequence,
          },
        ];
      }
      if (!isToolLifecycleItemType(event.payload.itemType)) {
        return [];
      }
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "tool",
          kind: "tool.updated",
          summary: event.payload.title ?? "Tool updated",
          payload: {
            itemType: event.payload.itemType,
            ...(event.payload.title ? { title: event.payload.title } : {}),
            ...(event.payload.status ? { status: event.payload.status } : {}),
            ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
            ...(event.payload.data !== undefined ? { data: event.payload.data } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "item.completed": {
      if (!isToolLifecycleItemType(event.payload.itemType)) {
        return [];
      }
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "tool",
          kind: "tool.completed",
          summary: event.payload.title ?? "Tool",
          payload: {
            itemType: event.payload.itemType,
            ...(event.payload.title ? { title: event.payload.title } : {}),
            ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
            ...(event.payload.data !== undefined ? { data: event.payload.data } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "item.started": {
      if (!isToolLifecycleItemType(event.payload.itemType)) {
        return [];
      }
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "tool",
          kind: "tool.started",
          summary: `${event.payload.title ?? "Tool"} started`,
          payload: {
            itemType: event.payload.itemType,
            ...(event.payload.title ? { title: event.payload.title } : {}),
            ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    default:
      break;
  }

  return [];
}
