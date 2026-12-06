import { defaultInstanceIdForDriver } from "@t3tools/shared/providerDriver";
import {
  ApprovalRequestId,
  type AssistantDeliveryMode,
  CommandId,
  EventId,
  MessageId,
  type OrchestrationEvent,
  type OrchestrationMessage,
  type OrchestrationThreadShell,
  type OrchestrationProposedPlanId,
  CheckpointRef,
  ThreadId,
  type ThreadTokenUsageSnapshot,
  TurnId,
  type OrchestrationCheckpointSummary,
  type OrchestrationProposedPlan,
  type OrchestrationThreadActivity,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import { isToolLifecycleItemType } from "@t3tools/shared/providerRuntime";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { getProviderOrchestrationCapabilities } from "../../provider/providerCapabilities.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { TURN_USAGE_ACTIVITY_KIND } from "@t3tools/shared/turnUsage";
import {
  consumeAgentStopStreamDelta,
  INITIAL_AGENT_STOP_STREAM_STATE,
  type AgentStopStreamState,
} from "@t3tools/shared/agentMode";
import {
  browserTabCleanupIds,
  browserTabCleanupPrompt,
  decideBrowserTabCleanup,
  normalizeBrowserTabSet,
} from "@t3tools/shared/browserTabCleanup";
import { IDLE_COMPACTION_SUMMARY, idleCompactionReasonOf } from "@t3tools/shared/idleCompaction";
import { hasResponseWaitingOnPerson } from "@t3tools/shared/responseApprovalPrompt";

import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { isHistoryUnusableFailure } from "../../provider/historyUnusableFailure.ts";
import { sanitizeProviderFailureText } from "../../provider/providerFailureMessage.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { providerSessionWriteIsNews } from "../providerSessionWrites.ts";
import { isAwaitingPersonDecision } from "../agentModeContinuation.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { BrowserTabCleanupStateStoreLive } from "../../persistence/Layers/BrowserTabCleanupState.ts";
import { BrowserTabCleanupStateStore } from "../../persistence/Services/BrowserTabCleanupState.ts";
import { ActivityFullOutputRepositoryLive } from "../../persistence/Layers/ActivityFullOutputs.ts";
import { ActivityFullOutputRepository } from "../../persistence/Services/ActivityFullOutputs.ts";
import { isGitRepository } from "../../git/Utils.ts";
import { extractRuntimeEventFullOutput } from "../activityFullOutput.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionThreadIngestionContext,
} from "../Services/ProjectionSnapshotQuery.ts";
import {
  ProviderRuntimeIngestionService,
  type ProviderRuntimeIngestionShape,
} from "../Services/ProviderRuntimeIngestion.ts";
import { ThreadWorkScheduler } from "../Services/ThreadWorkScheduler.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ServerConfig } from "../../config.ts";
import { storeSnapshotImages } from "../snapshotImageAttachments.ts";
import { classifyDeferredRecoveryFailure } from "../deferredRecovery.ts";
import { PROVIDER_OVERLOAD_RETRY_REASON_PREFIX } from "../../provider/providerOverloadRetry.ts";
import {
  backgroundContextCompactionDuration,
  metricAttributes,
} from "../../observability/Metrics.ts";
import { PreviewManager } from "../../preview/Manager.ts";

const providerTurnKey = (threadId: ThreadId, turnId: TurnId) => `${threadId}:${turnId}`;
const providerTaskKey = (threadId: ThreadId, taskId: string) => `${threadId}:${taskId}`;
const providerAssistantStreamKey = (
  threadId: ThreadId,
  turnId: TurnId,
  itemId: string | undefined,
) => `${providerTurnKey(threadId, turnId)}:${itemId ?? "turn"}`;

interface AssistantSegmentState {
  baseKey: string;
  nextSegmentIndex: number;
  activeMessageId: MessageId | null;
}

const TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY = 10_000;
const TURN_MESSAGE_IDS_BY_TURN_TTL = Duration.minutes(120);
const BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_CACHE_CAPACITY = 20_000;
const BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_TTL = Duration.minutes(120);
const BUFFERED_PROPOSED_PLAN_BY_ID_CACHE_CAPACITY = 10_000;
const BUFFERED_PROPOSED_PLAN_BY_ID_TTL = Duration.minutes(120);
const TASK_DESCRIPTION_BY_TASK_CACHE_CAPACITY = 10_000;
const TASK_DESCRIPTION_BY_TASK_TTL = Duration.minutes(120);
/**
 * A single runtime event holding the ingestion worker longer than this is
 * logged: the worker is one global FIFO, so one slow event delays every
 * provider's events for every thread.
 */
const INGESTION_SLOW_EVENT_WARNING_AFTER = Duration.seconds(15);
const CONTEXT_COMPACTION_METRIC_CACHE_CAPACITY = 10_000;
const CONTEXT_COMPACTION_METRIC_TTL = Duration.hours(2);
const AGENT_STOP_STREAM_CACHE_CAPACITY = 10_000;
const AGENT_STOP_STREAM_TTL = Duration.minutes(120);
const MAX_BUFFERED_ASSISTANT_CHARS = 24_000;
const STRICT_PROVIDER_LIFECYCLE_GUARD = process.env.T3CODE_STRICT_PROVIDER_LIFECYCLE_GUARD !== "0";

type TurnStartRequestedDomainEvent = Extract<
  OrchestrationEvent,
  { type: "thread.turn-start-requested" }
>;

type RuntimeIngestionInput =
  | {
      source: "runtime";
      event: ProviderRuntimeEvent;
    }
  | {
      source: "domain";
      event: TurnStartRequestedDomainEvent;
    };

function toTurnId(value: TurnId | string | undefined): TurnId | undefined {
  return value === undefined ? undefined : TurnId.make(String(value));
}

function toApprovalRequestId(value: string | undefined): ApprovalRequestId | undefined {
  return value === undefined ? undefined : ApprovalRequestId.make(value);
}

function sameId(left: string | null | undefined, right: string | null | undefined): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return false;
  }
  return left === right;
}

function hasAssistantMessageForTurn(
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

function findMessageById(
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

type ProposedPlanLifecycleFields = Pick<
  OrchestrationProposedPlan,
  "id" | "createdAt" | "implementedAt" | "implementationThreadId" | "closedAt"
>;

function findProposedPlanById(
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

function hasCheckpointForTurn(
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

function maxCheckpointTurnCount(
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

function normalizeProposedPlanMarkdown(planMarkdown: string | undefined): string | undefined {
  const trimmed = planMarkdown?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed;
}

function hasRenderableAssistantText(text: string | undefined): boolean {
  return (text?.trim().length ?? 0) > 0;
}

function proposedPlanIdForTurn(threadId: ThreadId, turnId: TurnId): string {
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
function proposedPlanIdFromEvent(event: ProviderRuntimeEvent, threadId: ThreadId): string {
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

function assistantSegmentBaseKeyFromEvent(event: ProviderRuntimeEvent): string {
  return String(event.itemId ?? event.turnId ?? event.eventId);
}

function assistantSegmentMessageId(baseKey: string, segmentIndex: number): MessageId {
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

function normalizeRuntimeTurnState(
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

function orchestrationSessionStatusFromRuntimeState(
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

function sessionStatusAllowsActiveTurn(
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
      const originMessageId =
        typeof event.payload.messageId === "string"
          ? /^active-turn-recovery-delivery:[^:]+:(.+)$/.exec(event.payload.messageId)?.[1]
          : undefined;
      if (originMessageId === undefined) return [receipt];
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

const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const orchestrationEngine = yield* OrchestrationEngineService;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerService = yield* ProviderService;
  const providerRegistry = yield* ProviderRegistry;
  const threadWorkScheduler = yield* ThreadWorkScheduler;
  const projectionTurnRepository = yield* ProjectionTurnRepository;
  const browserTabCleanupStateStore = yield* BrowserTabCleanupStateStore;
  const activityFullOutputRepository = yield* ActivityFullOutputRepository;
  const previewManager = yield* PreviewManager;
  const serverSettingsService = yield* ServerSettingsService;
  const serverConfig = yield* ServerConfig;
  const sql = yield* SqlClient.SqlClient;
  const providerCommandId = (event: ProviderRuntimeEvent, tag: string) =>
    crypto.randomUUIDv4.pipe(
      Effect.map((uuid) => CommandId.make(`provider:${event.eventId}:${tag}:${uuid}`)),
    );

  const clearDeliveredContextRecovery = Effect.fn(
    "ProviderRuntimeIngestion.clearDeliveredContextRecovery",
  )(function* (event: Extract<ProviderRuntimeEvent, { type: "message.delivered" }>) {
    const providerInstanceId = event.providerInstanceId;
    if (providerInstanceId === undefined) {
      return;
    }

    // This receipt is the adapter's durable acknowledgement that it accepted
    // the exact recovery prompt. Clearing via one conditional UPDATE avoids a
    // read/merge/write race with ProviderService bookkeeping: a late receipt
    // cannot erase a newer recovery marker or roll back newer session fields.
    yield* sql`
      UPDATE provider_session_runtime
      SET runtime_payload_json = json_set(
        runtime_payload_json,
        '$.pendingContextRecovery',
        json('null')
      )
      WHERE thread_id = ${event.threadId}
        AND provider_instance_id = ${providerInstanceId}
        AND CASE
          WHEN json_valid(runtime_payload_json)
          THEN json_extract(runtime_payload_json, '$.pendingContextRecovery.version')
          ELSE NULL
        END = 1
        AND CASE
          WHEN json_valid(runtime_payload_json)
          THEN json_extract(runtime_payload_json, '$.pendingContextRecovery.kind')
          ELSE NULL
        END = 'native-resume-timeout'
        AND CASE
          WHEN json_valid(runtime_payload_json)
          THEN json_extract(
            runtime_payload_json,
            '$.pendingContextRecovery.providerInstanceId'
          )
          ELSE NULL
        END = ${providerInstanceId}
        AND CASE
          WHEN json_valid(runtime_payload_json)
          THEN json_extract(runtime_payload_json, '$.pendingContextRecovery.sourceMessageId')
          ELSE NULL
        END = ${event.payload.messageId}
    `;
  });

  const turnMessageIdsByTurnKey = yield* Cache.make<string, Set<MessageId>>({
    capacity: TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY,
    timeToLive: TURN_MESSAGE_IDS_BY_TURN_TTL,
    lookup: () => Effect.succeed(new Set<MessageId>()),
  });

  const bufferedAssistantTextByMessageId = yield* Cache.make<MessageId, string>({
    capacity: BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_CACHE_CAPACITY,
    timeToLive: BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_TTL,
    lookup: () => Effect.succeed(""),
  });

  const assistantSegmentStateByTurnKey = yield* Cache.make<string, AssistantSegmentState>({
    capacity: TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY,
    timeToLive: TURN_MESSAGE_IDS_BY_TURN_TTL,
    lookup: () =>
      Effect.die(
        new Error("assistant segment state should be read through getOption before initialization"),
      ),
  });

  const agentStopStreamStateByTurnKey = yield* Cache.make<string, AgentStopStreamState>({
    capacity: AGENT_STOP_STREAM_CACHE_CAPACITY,
    timeToLive: AGENT_STOP_STREAM_TTL,
    lookup: () => Effect.succeed(INITIAL_AGENT_STOP_STREAM_STATE),
  });

  // Keep this separate from the per-item parser state. Browser cleanup is
  // planned from a later turn.completed event, after the item that emitted the
  // control stop may already have been finalized and forgotten. The turn-level
  // marker closes that race without treating ordinary mentions of AGENT_STOP
  // as control flow.
  const emittedAgentStopByTurnKey = yield* Cache.make<string, boolean>({
    capacity: AGENT_STOP_STREAM_CACHE_CAPACITY,
    timeToLive: AGENT_STOP_STREAM_TTL,
    lookup: () => Effect.succeed(false),
  });

  const bufferedProposedPlanById = yield* Cache.make<string, { text: string; createdAt: string }>({
    capacity: BUFFERED_PROPOSED_PLAN_BY_ID_CACHE_CAPACITY,
    timeToLive: BUFFERED_PROPOSED_PLAN_BY_ID_TTL,
    lookup: () => Effect.succeed({ text: "", createdAt: "" }),
  });

  // Providers can omit the title on completion. Retain the task identity across
  // progress updates, and replace it when an explicit title arrives.
  const taskDescriptionByTaskKey = yield* Cache.make<string, string>({
    capacity: TASK_DESCRIPTION_BY_TASK_CACHE_CAPACITY,
    timeToLive: TASK_DESCRIPTION_BY_TASK_TTL,
    lookup: () => Effect.succeed(""),
  });

  const contextCompactionStartedAt = yield* Cache.make<string, string>({
    capacity: CONTEXT_COMPACTION_METRIC_CACHE_CAPACITY,
    timeToLive: CONTEXT_COMPACTION_METRIC_TTL,
    lookup: () => Effect.succeed(""),
  });

  const contextCompactionMetricKey = (event: ProviderRuntimeEvent) =>
    `${event.threadId}:${event.turnId ?? "session"}`;

  const listBrowserTabIds = Effect.fn("ProviderRuntimeIngestion.listBrowserTabIds")(function* (
    threadId: ThreadId,
  ) {
    const result = yield* previewManager.list({ threadId });
    return normalizeBrowserTabSet(result.sessions.map((session) => session.tabId));
  });

  const registerBrowserTabCleanupTurn = Effect.fn(
    "ProviderRuntimeIngestion.registerBrowserTabCleanupTurn",
  )(function* (threadId: ThreadId, turnId: TurnId, createdAt: string) {
    const tabIds = yield* listBrowserTabIds(threadId);
    yield* browserTabCleanupStateStore.registerTurn({
      threadId,
      turnId,
      tabIds,
      createdAt,
    });
  });

  const planBrowserTabCleanup = Effect.fn("ProviderRuntimeIngestion.planBrowserTabCleanup")(
    function* (input: {
      readonly thread: OrchestrationThreadShell;
      readonly turnId: TurnId;
      readonly updatedAt: string;
    }) {
      // Housekeeping must never supersede an unanswered human decision. A
      // cleanup reminder is implemented as a synthetic follow-up turn; starting
      // it while an action approval, provider question, or proposed plan is
      // waiting puts an unrelated exchange between the person and the decision
      // (a cleanup turn 13s after a plan once hid it from every client). The
      // next substantive turn will establish a fresh tab baseline.
      if (isAwaitingPersonDecision(input.thread)) {
        return { _tag: "None" } as const;
      }

      // Plan before the ready session is committed so an Agent continuation and
      // its housekeeping follow-up can settle atomically. The projected row is
      // still authoritative: a late raw success after Stop sees interrupted
      // state here and cannot manufacture a cleanup turn.
      const projectedTurn = yield* projectionTurnRepository.getByTurnId({
        threadId: input.thread.id,
        turnId: input.turnId,
      });
      if (
        Option.isNone(projectedTurn) ||
        (projectedTurn.value.state !== "running" &&
          !(projectedTurn.value.state === "completed" && projectedTurn.value.completedAt !== null))
      ) {
        return { _tag: "None" } as const;
      }

      // Skip browser tab cleanup when the completing turn's final reply is
      // explicitly waiting on the person (sign-in or Waiting on you):
      // ResponseApprovalReactor may not have projected its card yet, and a
      // housekeeping turn must never stomp over a human handoff.
      if (
        projectedTurn.value.assistantMessageId !== null &&
        projectionSnapshotQuery.getThreadMessageById
      ) {
        const assistantMessage = yield* projectionSnapshotQuery.getThreadMessageById(
          input.thread.id,
          projectedTurn.value.assistantMessageId,
        );
        if (
          Option.isSome(assistantMessage) &&
          !assistantMessage.value.streaming &&
          hasResponseWaitingOnPerson(assistantMessage.value.text)
        ) {
          return { _tag: "None" } as const;
        }
      }

      const currentTabIds = yield* listBrowserTabIds(input.thread.id);
      const preparation = yield* browserTabCleanupStateStore.prepareCompletion({
        threadId: input.thread.id,
        turnId: input.turnId,
        currentTabIds,
        observedAt: input.updatedAt,
      });
      if (preparation._tag !== "Ready") return { _tag: "None" } as const;

      const decision = decideBrowserTabCleanup({
        baseline: { tabIds: preparation.baseline.tabIds },
        currentTabIds,
        sourceMessageId: projectedTurn.value.pendingMessageId,
      });

      const completion = {
        threadId: input.thread.id,
        turnId: input.turnId,
        tabIds: currentTabIds,
        processedAt: input.updatedAt,
      } as const;
      if (decision._tag === "RecordCurrent") {
        return { _tag: "RecordCurrent", completion } as const;
      }

      const ids = browserTabCleanupIds({
        threadId: input.thread.id,
        completedTurnId: input.turnId,
      });
      return {
        _tag: "SendReminder",
        commandId: ids.commandId,
        completion,
        atomicFollowupTurn: {
          sourceTurnId: input.turnId,
          message: {
            messageId: ids.messageId,
            role: "user" as const,
            text: browserTabCleanupPrompt(decision.tabCount, {
              agentMode: input.thread.interactionMode === "agent",
            }),
            inputOrigin: "agent-loop" as const,
            attachments: [],
          },
        },
      } as const;
    },
  );

  const observeContextCompactionMetric = (event: ProviderRuntimeEvent) =>
    Effect.gen(function* () {
      const isStart =
        (event.type === "item.started" || event.type === "item.updated") &&
        event.payload.itemType === "context_compaction";
      const isEnd =
        (event.type === "item.completed" && event.payload.itemType === "context_compaction") ||
        (event.type === "thread.state.changed" && event.payload.state === "compacted");
      if (!isStart && !isEnd) return;

      const key = contextCompactionMetricKey(event);
      if (isStart) {
        const existing = yield* Cache.getOption(contextCompactionStartedAt, key);
        if (Option.isNone(existing)) {
          yield* Cache.set(contextCompactionStartedAt, key, event.createdAt);
        }
        return;
      }

      const startedAt = yield* Cache.getOption(contextCompactionStartedAt, key);
      yield* Cache.invalidate(contextCompactionStartedAt, key);
      if (Option.isNone(startedAt)) return;
      const durationMs = Date.parse(event.createdAt) - Date.parse(startedAt.value);
      if (!Number.isFinite(durationMs) || durationMs < 0) return;
      yield* Metric.update(
        Metric.withAttributes(
          backgroundContextCompactionDuration,
          metricAttributes({ provider: event.providerInstanceId ?? event.provider }),
        ),
        Duration.millis(durationMs),
      );
    });

  const rememberTaskDescription = (threadId: ThreadId, taskId: string, description: string) =>
    Cache.set(taskDescriptionByTaskKey, providerTaskKey(threadId, taskId), description);

  // Entries are left in place after completion so replayed or duplicate
  // terminal events stay titled; TTL, capacity, and the session-exit sweep
  // bound the cache.
  const lookupTaskDescription = (threadId: ThreadId, taskId: string) =>
    Cache.getOption(taskDescriptionByTaskKey, providerTaskKey(threadId, taskId)).pipe(
      Effect.map((description) =>
        Option.filter(description, (value) => value.length > 0).pipe(Option.getOrUndefined),
      ),
    );

  const resolveThreadIngestionContext = Effect.fn("resolveThreadIngestionContext")(function* (
    threadId: ThreadId,
    taskId?: string,
  ) {
    return yield* projectionSnapshotQuery
      .getThreadIngestionContext(threadId, taskId)
      .pipe(Effect.map(Option.getOrUndefined));
  });

  const resolveThreadShell = Effect.fn("resolveThreadShell")(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadShellById(threadId)
      .pipe(Effect.map(Option.getOrUndefined));
  });

  const rememberAssistantMessageId = (threadId: ThreadId, turnId: TurnId, messageId: MessageId) =>
    Cache.getOption(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId)).pipe(
      Effect.flatMap((existingIds) =>
        Cache.set(
          turnMessageIdsByTurnKey,
          providerTurnKey(threadId, turnId),
          Option.match(existingIds, {
            onNone: () => new Set([messageId]),
            onSome: (ids) => {
              const nextIds = new Set(ids);
              nextIds.add(messageId);
              return nextIds;
            },
          }),
        ),
      ),
    );

  const forgetAssistantMessageId = (threadId: ThreadId, turnId: TurnId, messageId: MessageId) =>
    Cache.getOption(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId)).pipe(
      Effect.flatMap((existingIds) =>
        Option.match(existingIds, {
          onNone: () => Effect.void,
          onSome: (ids) => {
            const nextIds = new Set(ids);
            nextIds.delete(messageId);
            if (nextIds.size === 0) {
              return Cache.invalidate(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId));
            }
            return Cache.set(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId), nextIds);
          },
        }),
      ),
    );

  const getAssistantMessageIdsForTurn = (threadId: ThreadId, turnId: TurnId) =>
    Cache.getOption(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId)).pipe(
      Effect.map((existingIds) =>
        Option.getOrElse(existingIds, (): Set<MessageId> => new Set<MessageId>()),
      ),
    );

  const clearAssistantMessageIdsForTurn = (threadId: ThreadId, turnId: TurnId) =>
    Cache.invalidate(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId));

  const getAssistantSegmentStateForTurn = (threadId: ThreadId, turnId: TurnId) =>
    Cache.getOption(assistantSegmentStateByTurnKey, providerTurnKey(threadId, turnId));

  const setAssistantSegmentStateForTurn = (
    threadId: ThreadId,
    turnId: TurnId,
    state: AssistantSegmentState,
  ) => Cache.set(assistantSegmentStateByTurnKey, providerTurnKey(threadId, turnId), state);

  const clearAssistantSegmentStateForTurn = (threadId: ThreadId, turnId: TurnId) =>
    Cache.invalidate(assistantSegmentStateByTurnKey, providerTurnKey(threadId, turnId));

  const getActiveAssistantMessageIdForTurn = (threadId: ThreadId, turnId: TurnId) =>
    getAssistantSegmentStateForTurn(threadId, turnId).pipe(
      Effect.map((state) =>
        Option.flatMap(state, (entry) =>
          entry.activeMessageId ? Option.some(entry.activeMessageId) : Option.none(),
        ),
      ),
    );

  const startAssistantSegmentForTurn = (input: {
    threadId: ThreadId;
    turnId: TurnId;
    baseKey: string;
  }) =>
    getAssistantSegmentStateForTurn(input.threadId, input.turnId).pipe(
      Effect.flatMap((existingState) =>
        Effect.gen(function* () {
          const nextState = Option.match(existingState, {
            onNone: () => ({
              baseKey: input.baseKey,
              nextSegmentIndex: 1,
              activeMessageId: assistantSegmentMessageId(input.baseKey, 0),
            }),
            onSome: (state) => {
              const segmentIndex = state.baseKey === input.baseKey ? state.nextSegmentIndex : 0;
              const messageId = assistantSegmentMessageId(input.baseKey, segmentIndex);
              return {
                baseKey: input.baseKey,
                nextSegmentIndex: state.baseKey === input.baseKey ? state.nextSegmentIndex + 1 : 1,
                activeMessageId: messageId,
              } satisfies AssistantSegmentState;
            },
          });
          yield* setAssistantSegmentStateForTurn(input.threadId, input.turnId, nextState);
          return nextState.activeMessageId!;
        }),
      ),
    );

  const getOrCreateAssistantMessageId = (input: {
    threadId: ThreadId;
    event: ProviderRuntimeEvent;
    turnId?: TurnId;
  }) =>
    Effect.gen(function* () {
      if (!input.turnId) {
        return assistantSegmentMessageId(assistantSegmentBaseKeyFromEvent(input.event), 0);
      }

      const activeMessageId = yield* getActiveAssistantMessageIdForTurn(
        input.threadId,
        input.turnId,
      );
      if (Option.isSome(activeMessageId)) {
        return activeMessageId.value;
      }

      return yield* startAssistantSegmentForTurn({
        threadId: input.threadId,
        turnId: input.turnId,
        baseKey: assistantSegmentBaseKeyFromEvent(input.event),
      });
    });

  const appendBufferedAssistantText = (messageId: MessageId, delta: string) =>
    Cache.getOption(bufferedAssistantTextByMessageId, messageId).pipe(
      Effect.flatMap((existingText) =>
        Effect.gen(function* () {
          const nextText = Option.match(existingText, {
            onNone: () => delta,
            onSome: (text) => `${text}${delta}`,
          });
          if (nextText.length <= MAX_BUFFERED_ASSISTANT_CHARS) {
            yield* Cache.set(bufferedAssistantTextByMessageId, messageId, nextText);
            return "";
          }

          // Safety valve: flush full buffered text as an assistant delta to cap memory.
          yield* Cache.invalidate(bufferedAssistantTextByMessageId, messageId);
          return nextText;
        }),
      ),
    );

  const takeBufferedAssistantText = (messageId: MessageId) =>
    Cache.getOption(bufferedAssistantTextByMessageId, messageId).pipe(
      Effect.flatMap((existingText) =>
        Cache.invalidate(bufferedAssistantTextByMessageId, messageId).pipe(
          Effect.as(Option.getOrElse(existingText, () => "")),
        ),
      ),
    );

  const clearBufferedAssistantText = (messageId: MessageId) =>
    Cache.invalidate(bufferedAssistantTextByMessageId, messageId);

  const appendBufferedProposedPlan = (planId: string, delta: string, createdAt: string) =>
    Cache.getOption(bufferedProposedPlanById, planId).pipe(
      Effect.flatMap((existingEntry) => {
        const existing = Option.getOrUndefined(existingEntry);
        return Cache.set(bufferedProposedPlanById, planId, {
          text: `${existing?.text ?? ""}${delta}`,
          createdAt:
            existing?.createdAt && existing.createdAt.length > 0 ? existing.createdAt : createdAt,
        });
      }),
    );

  const takeBufferedProposedPlan = (planId: string) =>
    Cache.getOption(bufferedProposedPlanById, planId).pipe(
      Effect.flatMap((existingEntry) =>
        Cache.invalidate(bufferedProposedPlanById, planId).pipe(
          Effect.as(Option.getOrUndefined(existingEntry)),
        ),
      ),
    );

  const clearBufferedProposedPlan = (planId: string) =>
    Cache.invalidate(bufferedProposedPlanById, planId);

  const clearAssistantMessageState = (messageId: MessageId) =>
    clearBufferedAssistantText(messageId);

  const flushBufferedAssistantMessage = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    messageId: MessageId;
    turnId?: TurnId;
    createdAt: string;
    commandTag: string;
  }) =>
    Effect.gen(function* () {
      const bufferedText = yield* takeBufferedAssistantText(input.messageId);
      if (!hasRenderableAssistantText(bufferedText)) {
        return false;
      }

      yield* orchestrationEngine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: yield* providerCommandId(input.event, input.commandTag),
        threadId: input.threadId,
        messageId: input.messageId,
        delta: bufferedText,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        createdAt: input.createdAt,
      });
      return true;
    });

  const flushBufferedAssistantMessagesForTurn = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    turnId: TurnId;
    createdAt: string;
    commandTag: string;
  }) =>
    Effect.gen(function* () {
      const assistantMessageIds = yield* getAssistantMessageIdsForTurn(
        input.threadId,
        input.turnId,
      );
      const flushedMessageIds = new Set<MessageId>();
      yield* Effect.forEach(
        assistantMessageIds,
        (messageId) =>
          flushBufferedAssistantMessage({
            event: input.event,
            threadId: input.threadId,
            messageId,
            turnId: input.turnId,
            createdAt: input.createdAt,
            commandTag: input.commandTag,
          }).pipe(
            Effect.tap((flushed) =>
              flushed ? Effect.sync(() => flushedMessageIds.add(messageId)) : Effect.void,
            ),
          ),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
      return flushedMessageIds;
    });

  const finalizeAssistantMessage = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    messageId: MessageId;
    turnId?: TurnId;
    createdAt: string;
    commandTag: string;
    finalDeltaCommandTag: string;
    fallbackText?: string;
    hasProjectedMessage?: boolean;
  }) =>
    Effect.gen(function* () {
      const bufferedText = yield* takeBufferedAssistantText(input.messageId);
      const text =
        bufferedText.length > 0
          ? bufferedText
          : (input.fallbackText?.trim().length ?? 0) > 0
            ? input.fallbackText!
            : "";
      const hasRenderableText = hasRenderableAssistantText(text);

      if (hasRenderableText) {
        yield* orchestrationEngine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: yield* providerCommandId(input.event, input.finalDeltaCommandTag),
          threadId: input.threadId,
          messageId: input.messageId,
          delta: text,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          createdAt: input.createdAt,
        });
      }

      if (input.hasProjectedMessage || hasRenderableText) {
        yield* orchestrationEngine.dispatch({
          type: "thread.message.assistant.complete",
          commandId: yield* providerCommandId(input.event, input.commandTag),
          threadId: input.threadId,
          messageId: input.messageId,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          createdAt: input.createdAt,
        });
      }
      yield* clearAssistantMessageState(input.messageId);
    });

  const finalizeActiveAssistantSegmentForTurn = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    turnId: TurnId;
    createdAt: string;
    commandTag: string;
    finalDeltaCommandTag: string;
    hasProjectedMessage: boolean;
    flushedMessageIds?: ReadonlySet<MessageId>;
  }) =>
    Effect.gen(function* () {
      const activeMessageId = yield* getActiveAssistantMessageIdForTurn(
        input.threadId,
        input.turnId,
      );
      if (Option.isNone(activeMessageId)) {
        return;
      }

      yield* finalizeAssistantMessage({
        event: input.event,
        threadId: input.threadId,
        messageId: activeMessageId.value,
        turnId: input.turnId,
        createdAt: input.createdAt,
        commandTag: input.commandTag,
        finalDeltaCommandTag: input.finalDeltaCommandTag,
        hasProjectedMessage:
          input.hasProjectedMessage ||
          (input.flushedMessageIds?.has(activeMessageId.value) ?? false),
      });
      yield* forgetAssistantMessageId(input.threadId, input.turnId, activeMessageId.value);

      const state = yield* getAssistantSegmentStateForTurn(input.threadId, input.turnId);
      if (Option.isSome(state)) {
        yield* setAssistantSegmentStateForTurn(input.threadId, input.turnId, {
          ...state.value,
          activeMessageId: null,
        });
      }
    });

  const upsertProposedPlan = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    threadProposedPlans: ReadonlyArray<ProposedPlanLifecycleFields>;
    planId: string;
    turnId?: TurnId;
    planMarkdown: string | undefined;
    createdAt: string;
    updatedAt: string;
  }) =>
    Effect.gen(function* () {
      const planMarkdown = normalizeProposedPlanMarkdown(input.planMarkdown);
      if (!planMarkdown) {
        return;
      }

      const existingPlan = findProposedPlanById(input.threadProposedPlans, input.planId);
      yield* orchestrationEngine.dispatch({
        type: "thread.proposed-plan.upsert",
        commandId: yield* providerCommandId(input.event, "proposed-plan-upsert"),
        threadId: input.threadId,
        proposedPlan: {
          id: input.planId,
          turnId: input.turnId ?? null,
          planMarkdown,
          implementedAt: existingPlan?.implementedAt ?? null,
          implementationThreadId: existingPlan?.implementationThreadId ?? null,
          closedAt: existingPlan?.closedAt ?? null,
          createdAt: existingPlan?.createdAt ?? input.createdAt,
          updatedAt: input.updatedAt,
        },
        createdAt: input.updatedAt,
      });
    });

  const finalizeBufferedProposedPlan = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    threadProposedPlans: ReadonlyArray<ProposedPlanLifecycleFields>;
    planId: string;
    turnId?: TurnId;
    fallbackMarkdown?: string;
    updatedAt: string;
  }) =>
    Effect.gen(function* () {
      const bufferedPlan = yield* takeBufferedProposedPlan(input.planId);
      const bufferedMarkdown = normalizeProposedPlanMarkdown(bufferedPlan?.text);
      const fallbackMarkdown = normalizeProposedPlanMarkdown(input.fallbackMarkdown);
      const planMarkdown = bufferedMarkdown ?? fallbackMarkdown;
      if (!planMarkdown) {
        return;
      }

      yield* upsertProposedPlan({
        event: input.event,
        threadId: input.threadId,
        threadProposedPlans: input.threadProposedPlans,
        planId: input.planId,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        planMarkdown,
        createdAt:
          bufferedPlan?.createdAt && bufferedPlan.createdAt.length > 0
            ? bufferedPlan.createdAt
            : input.updatedAt,
        updatedAt: input.updatedAt,
      });
      yield* clearBufferedProposedPlan(input.planId);
    });

  /**
   * Drops a finished turn's AGENT_STOP parser state. It was kept until its
   * two-hour expiry, one entry per assistant segment, and long-lived sessions
   * never reach `session.exited`: under a few busy agents that was thousands of
   * entries, each holding a finished fiber.
   */
  const forgetAgentStopStreamState = (threadId: ThreadId, turnId: TurnId) =>
    Effect.gen(function* () {
      const turnKey = providerTurnKey(threadId, turnId);
      yield* Cache.invalidate(emittedAgentStopByTurnKey, turnKey);
      const prefix = `${turnKey}:`;
      for (const key of yield* Cache.keys(agentStopStreamStateByTurnKey)) {
        if (key.startsWith(prefix)) yield* Cache.invalidate(agentStopStreamStateByTurnKey, key);
      }
    });

  const clearTurnStateForSession = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const prefix = `${threadId}:`;
      const proposedPlanPrefix = `plan:${threadId}:`;
      const turnKeys = Array.from(yield* Cache.keys(turnMessageIdsByTurnKey));
      const assistantSegmentKeys = Array.from(yield* Cache.keys(assistantSegmentStateByTurnKey));
      const proposedPlanKeys = Array.from(yield* Cache.keys(bufferedProposedPlanById));
      const taskDescriptionKeys = Array.from(yield* Cache.keys(taskDescriptionByTaskKey));
      yield* Effect.forEach(
        turnKeys,
        (key) =>
          Effect.gen(function* () {
            if (!key.startsWith(prefix)) {
              return;
            }

            const messageIds = yield* Cache.getOption(turnMessageIdsByTurnKey, key);
            if (Option.isSome(messageIds)) {
              yield* Effect.forEach(messageIds.value, clearAssistantMessageState, {
                concurrency: 1,
              }).pipe(Effect.asVoid);
            }

            yield* Cache.invalidate(turnMessageIdsByTurnKey, key);
          }),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
      yield* Effect.forEach(
        assistantSegmentKeys,
        (key) =>
          key.startsWith(prefix)
            ? Cache.invalidate(assistantSegmentStateByTurnKey, key)
            : Effect.void,
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
      yield* Effect.forEach(
        proposedPlanKeys,
        (key) =>
          key.startsWith(proposedPlanPrefix)
            ? Cache.invalidate(bufferedProposedPlanById, key)
            : Effect.void,
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
      yield* Effect.forEach(
        taskDescriptionKeys,
        (key) =>
          key.startsWith(prefix) ? Cache.invalidate(taskDescriptionByTaskKey, key) : Effect.void,
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
    });

  const getSourceProposedPlanReferenceForPendingTurnStart = Effect.fn(
    "getSourceProposedPlanReferenceForPendingTurnStart",
  )(function* (threadId: ThreadId, requestedBeforeOrAt?: string) {
    const pendingTurnStart = yield* projectionTurnRepository.getOldestPendingTurnStartByThreadId({
      threadId,
    });
    if (Option.isNone(pendingTurnStart)) {
      return null;
    }
    if (
      requestedBeforeOrAt !== undefined &&
      pendingTurnStart.value.requestedAt > requestedBeforeOrAt
    ) {
      return null;
    }

    const sourceThreadId = pendingTurnStart.value.sourceProposedPlanThreadId;
    const sourcePlanId = pendingTurnStart.value.sourceProposedPlanId;
    if (sourceThreadId === null || sourcePlanId === null) {
      return null;
    }

    return {
      sourceThreadId,
      sourcePlanId,
    } as const;
  });

  const getExpectedProviderTurnIdForThread = Effect.fn("getExpectedProviderTurnIdForThread")(
    function* (threadId: ThreadId) {
      const sessions = yield* providerService.listSessions();
      const session = sessions.find((entry) => entry.threadId === threadId);
      return session?.activeTurnId;
    },
  );

  const liveProviderRunsTurn = Effect.fn("liveProviderRunsTurn")(function* (
    threadId: ThreadId,
    turnId: TurnId,
  ) {
    const sessions = yield* providerService.listSessions();
    const session = sessions.find((entry) => entry.threadId === threadId);
    return session?.status === "running" && sameId(session.activeTurnId, turnId);
  });

  const getSourceProposedPlanReferenceForAcceptedTurnStart = Effect.fn(
    "getSourceProposedPlanReferenceForAcceptedTurnStart",
  )(function* (threadId: ThreadId, eventTurnId: TurnId | undefined) {
    if (eventTurnId === undefined) {
      return null;
    }

    const expectedTurnId = yield* getExpectedProviderTurnIdForThread(threadId);
    if (!sameId(expectedTurnId, eventTurnId)) {
      return null;
    }

    const existingTurn = yield* projectionTurnRepository.getByTurnId({
      threadId,
      turnId: eventTurnId,
    });
    if (Option.isSome(existingTurn) && existingTurn.value.pendingMessageId !== null) {
      const sourceThreadId = existingTurn.value.sourceProposedPlanThreadId;
      const sourcePlanId = existingTurn.value.sourceProposedPlanId;
      return sourceThreadId === null || sourcePlanId === null
        ? null
        : { sourceThreadId, sourcePlanId };
    }

    return yield* getSourceProposedPlanReferenceForPendingTurnStart(
      threadId,
      Option.isSome(existingTurn)
        ? (existingTurn.value.startedAt ?? existingTurn.value.requestedAt)
        : undefined,
    );
  });

  const markSourceProposedPlanImplemented = Effect.fn("markSourceProposedPlanImplemented")(
    function* (
      sourceThreadId: ThreadId,
      sourcePlanId: OrchestrationProposedPlanId,
      implementationThreadId: ThreadId,
      implementedAt: string,
    ) {
      const sourceContext = yield* resolveThreadIngestionContext(sourceThreadId);
      const sourcePlan = sourceContext?.proposedPlans.find((entry) => entry.id === sourcePlanId);
      if (!sourceContext || !sourcePlan || sourcePlan.implementedAt !== null) {
        return;
      }

      const commandUuid = yield* crypto.randomUUIDv4;
      yield* orchestrationEngine.dispatch({
        type: "thread.proposed-plan.upsert",
        commandId: CommandId.make(
          `provider:source-proposed-plan-implemented:${implementationThreadId}:${commandUuid}`,
        ),
        threadId: sourceThreadId,
        proposedPlan: {
          ...sourcePlan,
          implementedAt,
          implementationThreadId,
          updatedAt: implementedAt,
        },
        createdAt: implementedAt,
      });
    },
  );

  /**
   * Whether an error event belongs to a failure an executing obligation is
   * about to retry. Recording it would only flash a pause the system
   * immediately contradicts, so these stay silent; recovery records exactly
   * once if it gives up. Anything stale, unowned or unclassified is recorded.
   */
  const isDeferredRecoveryError = Effect.fn("isDeferredRecoveryError")(function* (input: {
    readonly event: Extract<ProviderRuntimeEvent, { type: "runtime.error" | "turn.completed" }>;
    readonly thread: OrchestrationThreadShell;
  }) {
    const { event, thread } = input;
    const session = thread.session;
    if (session === null || session === undefined) return false;
    if (event.providerInstanceId === undefined) return false;
    if (session.providerInstanceId !== event.providerInstanceId) return false;
    if (
      event.turnId !== undefined &&
      session.activeTurnId !== null &&
      event.turnId !== session.activeTurnId
    ) {
      return false;
    }
    const message =
      event.type === "runtime.error" ? event.payload.message : (event.payload.errorMessage ?? "");
    if (message.length === 0) return false;
    if (classifyDeferredRecoveryFailure({ driver: event.provider, message }) === null) {
      return false;
    }
    // Replays rebuild state; they never surface errors the live pass owned.
    if (event.historicalReplay) return true;
    const snapshot = yield* threadWorkScheduler.snapshot;
    return snapshot.activeThreads.some((active) => active === thread.id);
  });

  const processRuntimeEvent = (event: ProviderRuntimeEvent) =>
    Effect.gen(function* () {
      if (event.type === "message.delivered") {
        yield* clearDeliveredContextRecovery(event);
      }
      const thread = yield* resolveThreadShell(event.threadId);
      if (!thread) return;
      yield* observeContextCompactionMetric(event);

      let loadedThreadContext: ProjectionThreadIngestionContext | null | undefined;
      const getLoadedThreadContext = () =>
        Effect.gen(function* () {
          if (loadedThreadContext !== undefined) {
            return loadedThreadContext;
          }
          loadedThreadContext = (yield* resolveThreadIngestionContext(thread.id)) ?? null;
          return loadedThreadContext;
        });

      const now = event.createdAt;
      const eventTurnId = toTurnId(event.turnId);
      const activeTurnId = thread.session?.activeTurnId ?? null;
      const pendingTurnStart = yield* projectionTurnRepository.getOldestPendingTurnStartByThreadId({
        threadId: thread.id,
      });
      // Durable pending input owns the launch even when the native session's
      // handshake has already reported ready. User Stop removes these rows.
      const hasPendingTurnStart = Option.isSome(pendingTurnStart);

      const conflictsWithActiveTurn =
        activeTurnId !== null && eventTurnId !== undefined && !sameId(activeTurnId, eventTurnId);
      const missingTurnForActiveTurn = activeTurnId !== null && eventTurnId === undefined;

      // A turn.started that conflicts with the active turn is legitimate when
      // the server itself has a turn start pending for this thread AND the
      // provider session already tracks the event's turn as its active turn:
      // steering a running turn makes some providers (e.g. opencode) open a
      // new turn without ever completing the superseded one. A stale
      // turn.started for some other turn id still gets rejected.
      const conflictingTurnStartIsPendingTurnStart =
        event.type === "turn.started" && conflictsWithActiveTurn
          ? sameId(yield* getExpectedProviderTurnIdForThread(thread.id), eventTurnId) &&
            Option.isSome(pendingTurnStart)
          : false;

      // A provider can flush ready/start/error events after Stop. Those events
      // describe the cancelled process; only a new server-owned start may reopen it.
      const stoppedWithoutPendingStart =
        thread.session?.status === "stopped" && !hasPendingTurnStart;
      const interruptedCurrentTurn =
        thread.latestTurn?.state === "interrupted" &&
        !hasPendingTurnStart &&
        (activeTurnId === null || sameId(activeTurnId, thread.latestTurn.turnId));
      // The pending row is not the only proof of a server-owned start. Send now
      // stops the running turn (clearing every pending row) and then starts the
      // queued message, and a supervisor that settles its obligation clears the
      // row too. The new turn's start then arrived here as if it were a
      // flushed event from the stopped turn, was dropped, and the chat read
      // "interrupted" while the provider worked on (2026-11-13, Codex, after
      // "Stop and send now"; every later message hit the same wall). A start
      // for a different turn that the live provider is running right now is
      // that new turn, not the cancelled one.
      const startsLiveSuccessorTurn =
        event.type === "turn.started" &&
        (stoppedWithoutPendingStart || interruptedCurrentTurn) &&
        eventTurnId !== undefined &&
        !sameId(thread.latestTurn?.turnId ?? null, eventTurnId)
          ? yield* liveProviderRunsTurn(thread.id, eventTurnId)
          : false;
      const lifecycleWasStopped =
        (stoppedWithoutPendingStart || interruptedCurrentTurn) && !startsLiveSuccessorTurn;

      // A replaced process can flush lifecycle events after the target session
      // has been installed. Its exit must not stop the new provider (or clear
      // that provider's buffered turn state). Timestamps also reject an exit
      // already queued before a same-instance restart.
      const eventMatchesSession =
        !thread.session ||
        thread.session.providerName === null ||
        (thread.session.providerName === event.provider &&
          (event.providerInstanceId === undefined ||
            thread.session.providerInstanceId === undefined ||
            thread.session.providerInstanceId === event.providerInstanceId));
      const exitPredatesSession =
        event.type === "session.exited" &&
        thread.session !== undefined &&
        thread.session !== null &&
        event.createdAt < thread.session.updatedAt;
      const shouldApplyThreadLifecycle = (() => {
        if (!eventMatchesSession || exitPredatesSession) return false;
        if (lifecycleWasStopped && event.type !== "session.exited") return false;
        if (!STRICT_PROVIDER_LIFECYCLE_GUARD) {
          return true;
        }
        switch (event.type) {
          case "session.exited":
            return true;
          case "session.started":
          case "thread.started":
            return true;
          case "turn.started":
            return !conflictsWithActiveTurn || conflictingTurnStartIsPendingTurnStart;
          case "turn.completed":
            // A resumed CLI can emit its previous result before admitting the
            // queued prompt. No turn is running yet, so that result cannot
            // complete the new start. The durable pending row, independent of
            // native readiness, authorizes the real turn.started that follows.
            if (hasPendingTurnStart && activeTurnId === null) {
              return false;
            }
            if (conflictsWithActiveTurn || missingTurnForActiveTurn) {
              return false;
            }
            // Only the active turn may close the lifecycle state.
            if (activeTurnId !== null && eventTurnId !== undefined) {
              return sameId(activeTurnId, eventTurnId);
            }
            // If no active turn is tracked, accept completion scoped to this thread.
            return true;
          default:
            return true;
        }
      })();
      const acceptedTurnStartedSourcePlan =
        event.type === "turn.started" && shouldApplyThreadLifecycle
          ? yield* getSourceProposedPlanReferenceForAcceptedTurnStart(thread.id, eventTurnId)
          : null;
      const turnEmittedAgentStop =
        event.type === "turn.completed" && eventTurnId !== undefined
          ? Option.getOrElse(
              yield* Cache.getOption(
                emittedAgentStopByTurnKey,
                providerTurnKey(thread.id, eventTurnId),
              ),
              () => false,
            )
          : false;
      if (event.type === "turn.completed" && eventTurnId !== undefined) {
        yield* forgetAgentStopStreamState(thread.id, eventTurnId);
      }
      const browserTabCleanupPlan =
        event.type === "turn.completed" &&
        shouldApplyThreadLifecycle &&
        normalizeRuntimeTurnState(event.payload.state) === "completed" &&
        !turnEmittedAgentStop &&
        eventTurnId !== undefined
          ? yield* planBrowserTabCleanup({
              thread,
              turnId: eventTurnId,
              updatedAt: now,
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("browser-tab-cleanup.plan-failed", {
                  threadId: thread.id,
                  turnId: eventTurnId,
                  cause: Cause.pretty(cause),
                }).pipe(Effect.as({ _tag: "None" } as const)),
              ),
            )
          : ({ _tag: "None" } as const);

      const runtimeObservation = runtimeEventWorkObservation(event);
      const observationMatchesActiveTurn =
        activeTurnId === null ||
        eventTurnId === undefined ||
        sameId(activeTurnId, eventTurnId) ||
        conflictingTurnStartIsPendingTurnStart;
      if (
        runtimeObservation !== null &&
        eventMatchesSession &&
        observationMatchesActiveTurn &&
        !lifecycleWasStopped
      ) {
        yield* threadWorkScheduler.observeRuntime({
          threadId: thread.id,
          ...runtimeObservation,
        });
      }

      if (
        event.type === "session.started" ||
        event.type === "session.state.changed" ||
        event.type === "session.exited" ||
        event.type === "thread.started" ||
        event.type === "turn.started" ||
        event.type === "turn.completed"
      ) {
        const hasPersistedErrorPause =
          thread.session?.status === "error" &&
          thread.session.activeTurnId === null &&
          Boolean(thread.session.lastError?.trim());
        const status = (() => {
          switch (event.type) {
            case "session.state.changed": {
              const runtimeStatus = orchestrationSessionStatusFromRuntimeState(event.payload.state);
              // A trailing `session_state:idle` after a failed turn must not
              // erase the paused error state back to `ready`.
              if (
                runtimeStatus === "ready" &&
                event.payload.reason === "session_state:idle" &&
                hasPersistedErrorPause
              ) {
                return "error";
              }
              return runtimeStatus;
            }
            case "turn.started":
              return "running";
            case "session.exited":
              // Idle reaping stops the subprocess after 30 minutes to free RAM,
              // but a chat already paused on an error (e.g. a usage limit) stays
              // paused until the person resumes, switches models, or resets it.
              return hasPersistedErrorPause ? "error" : "stopped";
            case "turn.completed": {
              const turnState = normalizeRuntimeTurnState(event.payload.state);
              return turnState === "failed"
                ? "error"
                : turnState === "interrupted" || turnState === "cancelled"
                  ? "interrupted"
                  : "ready";
            }
            case "session.started":
            case "thread.started":
              // Native session readiness and durable pending input are separate:
              // a queued launch must not turn an already ready session back to starting.
              return activeTurnId !== null ? "running" : "ready";
          }
        })();
        const nextActiveTurnId =
          event.type === "turn.started"
            ? (eventTurnId ?? null)
            : event.type === "turn.completed" || event.type === "session.exited"
              ? null
              : event.type === "session.state.changed" &&
                  !sessionStatusAllowsActiveTurn(
                    orchestrationSessionStatusFromRuntimeState(event.payload.state),
                  )
                ? null
                : activeTurnId;
        const lastError =
          event.type === "session.state.changed" && event.payload.state === "error"
            ? (event.payload.reason ?? thread.session?.lastError ?? "Provider session error")
            : event.type === "turn.completed" &&
                normalizeRuntimeTurnState(event.payload.state) === "failed"
              ? event.payload.failureKind === "retryable-upstream"
                ? // The reactor retries this silently; the session's `failureKind`
                  // routes it there. A lastError here would pause the thread
                  // during every backoff.
                  null
                : (event.payload.errorMessage ?? thread.session?.lastError ?? "Turn failed")
              : status === "ready" || status === "interrupted"
                ? null
                : (thread.session?.lastError ?? null);
        const failureKind =
          event.type === "turn.completed" &&
          normalizeRuntimeTurnState(event.payload.state) === "failed"
            ? (event.payload.failureKind ?? thread.session?.failureKind ?? null)
            : event.type === "turn.started" ||
                event.type === "session.started" ||
                event.type === "thread.started" ||
                status === "ready" ||
                status === "interrupted"
              ? null
              : (thread.session?.failureKind ?? null);

        if (shouldApplyThreadLifecycle) {
          // A failed turn an obligation is retrying leaves no session error
          // behind: the spinner keeps spinning and the retry writes the next
          // session.
          const failedTurnIsDeferredRecovery =
            event.type === "turn.completed" &&
            normalizeRuntimeTurnState(event.payload.state) === "failed"
              ? yield* isDeferredRecoveryError({ event, thread })
              : false;
          if (event.type === "turn.started" && acceptedTurnStartedSourcePlan !== null) {
            yield* markSourceProposedPlanImplemented(
              acceptedTurnStartedSourcePlan.sourceThreadId,
              acceptedTurnStartedSourcePlan.sourcePlanId,
              thread.id,
              now,
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "provider runtime ingestion failed to mark source proposed plan",
                  {
                    eventId: event.eventId,
                    eventType: event.type,
                    cause: Cause.pretty(cause),
                  },
                ),
              ),
            );
          }

          const runtimeMode = thread.session?.runtimeMode ?? "full-access";
          // A state change that resolves to the session the thread already
          // has is a heartbeat, not news, and writing it pushes a fresh
          // session object to every client for nothing. A reminder still
          // dispatches unconditionally: it carries an atomic follow-up turn,
          // which is not part of the session at all.
          const sessionIsNews = providerSessionWriteIsNews(
            thread.session === undefined || thread.session === null
              ? undefined
              : {
                  status: thread.session.status,
                  providerName: thread.session.providerName,
                  providerInstanceId: thread.session.providerInstanceId,
                  runtimeMode: thread.session.runtimeMode,
                  activeTurnId: thread.session.activeTurnId,
                  lastError: thread.session.lastError,
                  failureKind: thread.session.failureKind,
                },
            {
              status,
              providerName: event.provider,
              providerInstanceId: event.providerInstanceId,
              runtimeMode,
              activeTurnId: nextActiveTurnId,
              lastError,
              failureKind,
            },
          );
          if (
            !failedTurnIsDeferredRecovery &&
            (sessionIsNews || browserTabCleanupPlan._tag === "SendReminder")
          ) {
            const sessionSetCommandId =
              browserTabCleanupPlan._tag === "SendReminder"
                ? browserTabCleanupPlan.commandId
                : yield* providerCommandId(event, "thread-session-set");
            yield* orchestrationEngine.dispatch({
              type: "thread.session.set",
              commandId: sessionSetCommandId,
              threadId: thread.id,
              session: {
                threadId: thread.id,
                status,
                providerName: event.provider,
                ...(event.providerInstanceId !== undefined
                  ? { providerInstanceId: event.providerInstanceId }
                  : {}),
                runtimeMode,
                activeTurnId: nextActiveTurnId,
                lastError,
                failureKind,
                updatedAt: now,
              },
              ...(thread.session
                ? {
                    expectedSession: {
                      updatedAt: thread.session.updatedAt,
                      activeTurnId: thread.session.activeTurnId,
                    },
                  }
                : {}),
              ...(browserTabCleanupPlan._tag === "SendReminder"
                ? { atomicFollowupTurn: browserTabCleanupPlan.atomicFollowupTurn }
                : {}),
              createdAt: now,
            });
          }
          if (browserTabCleanupPlan._tag !== "None") {
            yield* browserTabCleanupStateStore
              .commitCompletion(browserTabCleanupPlan.completion)
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("browser-tab-cleanup.record-failed", {
                    threadId: thread.id,
                    turnId: eventTurnId,
                    cause: Cause.pretty(cause),
                  }),
                ),
              );
          }
        }
      }

      const assistantDelta =
        event.type === "content.delta" && event.payload.streamKind === "assistant_text"
          ? event.payload.delta
          : undefined;
      const proposedPlanDelta =
        event.type === "turn.proposed.delta" ? event.payload.delta : undefined;

      let projectedAssistantDelta = assistantDelta;
      let streamedAgentStop = false;
      const assistantTurnId = toTurnId(event.turnId) ?? thread.session?.activeTurnId ?? undefined;
      if (projectedAssistantDelta !== undefined && assistantTurnId !== undefined) {
        // Assistant items within one provider turn are separate stream
        // segments (for example, a progress update followed by the final
        // answer). Never carry a partial control-token candidate from one
        // assistant item into the next. Custom agents in Default mode also
        // emit AGENT_STOP; honoring it only in Agent mode left those threads
        // looking crashed and auto-resuming.
        const streamKey = providerAssistantStreamKey(thread.id, assistantTurnId, event.itemId);
        const streamState = yield* Cache.get(agentStopStreamStateByTurnKey, streamKey);
        const consumed = consumeAgentStopStreamDelta(streamState, projectedAssistantDelta);
        yield* Cache.set(agentStopStreamStateByTurnKey, streamKey, consumed.state);
        projectedAssistantDelta = consumed.delta;
        streamedAgentStop = consumed.emittedStop;
      }

      if (projectedAssistantDelta && projectedAssistantDelta.length > 0) {
        const turnId = toTurnId(event.turnId);
        // Grok often opens a turn with a newline-only chunk. Starting an
        // assistant item from that draws an empty card. Do not invent a
        // Working/tool activity for those blanks — the existing Working row
        // already covers an in-progress turn.
        if (projectedAssistantDelta.trim().length === 0) {
          const activeMessageId =
            turnId === undefined
              ? Option.none()
              : yield* getActiveAssistantMessageIdForTurn(thread.id, turnId);
          if (Option.isNone(activeMessageId)) {
            projectedAssistantDelta = undefined;
          }
        }
      }
      if (projectedAssistantDelta && projectedAssistantDelta.length > 0) {
        const turnId = toTurnId(event.turnId);
        const assistantMessageId = yield* getOrCreateAssistantMessageId({
          threadId: thread.id,
          event,
          ...(turnId ? { turnId } : {}),
        });
        if (turnId) {
          yield* rememberAssistantMessageId(thread.id, turnId, assistantMessageId);
        }

        const assistantDeliveryMode: AssistantDeliveryMode = yield* Effect.map(
          serverSettingsService.getSettings,
          (settings) => (settings.enableAssistantStreaming ? "streaming" : "buffered"),
        );
        if (assistantDeliveryMode === "buffered") {
          const spillChunk = yield* appendBufferedAssistantText(
            assistantMessageId,
            projectedAssistantDelta,
          );
          if (spillChunk.length > 0) {
            yield* orchestrationEngine.dispatch({
              type: "thread.message.assistant.delta",
              commandId: yield* providerCommandId(event, "assistant-delta-buffer-spill"),
              threadId: thread.id,
              messageId: assistantMessageId,
              delta: spillChunk,
              ...(turnId ? { turnId } : {}),
              createdAt: now,
            });
          }
        } else {
          yield* orchestrationEngine.dispatch({
            type: "thread.message.assistant.delta",
            commandId: yield* providerCommandId(event, "assistant-delta"),
            threadId: thread.id,
            messageId: assistantMessageId,
            delta: projectedAssistantDelta,
            ...(turnId ? { turnId } : {}),
            createdAt: now,
          });
        }
      }

      if (streamedAgentStop && assistantTurnId !== undefined) {
        yield* Cache.set(
          emittedAgentStopByTurnKey,
          providerTurnKey(thread.id, assistantTurnId),
          true,
        );
        yield* providerService
          .interruptTurn({
            threadId: thread.id,
            turnId: assistantTurnId,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("agent-stop.stream-interrupt-failed", {
                threadId: thread.id,
                turnId: assistantTurnId,
                cause: Cause.pretty(cause),
              }),
            ),
          );
      }

      const pauseForUserTurnId =
        event.type === "request.opened" || event.type === "user-input.requested"
          ? toTurnId(event.turnId)
          : undefined;
      if (pauseForUserTurnId) {
        const threadContext = yield* getLoadedThreadContext();
        const assistantDeliveryMode: AssistantDeliveryMode = yield* Effect.map(
          serverSettingsService.getSettings,
          (settings) => (settings.enableAssistantStreaming ? "streaming" : "buffered"),
        );
        const flushedMessageIds =
          assistantDeliveryMode === "buffered"
            ? yield* flushBufferedAssistantMessagesForTurn({
                event,
                threadId: thread.id,
                turnId: pauseForUserTurnId,
                createdAt: now,
                commandTag:
                  event.type === "request.opened"
                    ? "assistant-delta-flush-on-request-opened"
                    : "assistant-delta-flush-on-user-input-requested",
              })
            : new Set<MessageId>();
        yield* finalizeActiveAssistantSegmentForTurn({
          event,
          threadId: thread.id,
          turnId: pauseForUserTurnId,
          createdAt: now,
          commandTag:
            event.type === "request.opened"
              ? "assistant-complete-on-request-opened"
              : "assistant-complete-on-user-input-requested",
          finalDeltaCommandTag:
            event.type === "request.opened"
              ? "assistant-delta-finalize-on-request-opened"
              : "assistant-delta-finalize-on-user-input-requested",
          hasProjectedMessage:
            threadContext !== null &&
            hasAssistantMessageForTurn(threadContext.messages, pauseForUserTurnId, {
              streamingOnly: true,
            }),
          flushedMessageIds,
        });
      }

      if (proposedPlanDelta && proposedPlanDelta.length > 0) {
        const planId = proposedPlanIdFromEvent(event, thread.id);
        yield* appendBufferedProposedPlan(planId, proposedPlanDelta, now);
      }

      const museAssistantSnapshot =
        getProviderOrchestrationCapabilities(event.provider)
          .replacesStreamedAssistantWithSnapshots &&
        (event.type === "item.updated" || event.type === "item.completed") &&
        event.payload.itemType === "assistant_message" &&
        event.itemId !== undefined &&
        typeof event.payload.detail === "string";

      if (museAssistantSnapshot && eventMatchesSession) {
        // Muse's durable view replays complete item snapshots, not the
        // ephemeral deltas that produced them. A snapshot must replace a
        // persisted partial item, including when streaming was buffered.
        const messageId = MessageId.make(`assistant:${event.itemId}`);
        const turnId = toTurnId(event.turnId);
        const threadContext = yield* getLoadedThreadContext();
        const existing = findMessageById(threadContext?.messages ?? [], messageId);
        const consumed = consumeAgentStopStreamDelta(
          INITIAL_AGENT_STOP_STREAM_STATE,
          event.payload.detail,
        );
        const completed = event.type === "item.completed";
        const buffered = yield* Cache.getOption(bufferedAssistantTextByMessageId, messageId);
        const deliveredText = (existing?.text ?? "") + Option.getOrElse(buffered, () => "");
        const oldPrefix =
          !completed &&
          deliveredText.length > consumed.delta.length &&
          deliveredText.startsWith(consumed.delta);
        // Replayed open snapshots cannot reopen completed items or truncate
        // a longer prefix already delivered before a disconnect.
        if (!(existing && !existing.streaming && !completed) && !oldPrefix) {
          yield* clearBufferedAssistantText(messageId);
          if (hasRenderableAssistantText(consumed.delta) || existing) {
            yield* orchestrationEngine.dispatch({
              type: "thread.message.assistant.delta",
              commandId: yield* providerCommandId(event, "muse-assistant-snapshot"),
              threadId: thread.id,
              messageId,
              delta: consumed.delta,
              textMode: "replace",
              ...(turnId ? { turnId } : {}),
              createdAt: now,
            });
          }
          if (turnId) {
            yield* Cache.set(
              agentStopStreamStateByTurnKey,
              providerAssistantStreamKey(thread.id, turnId, event.itemId),
              consumed.state,
            );
            if (consumed.emittedStop) {
              yield* Cache.set(emittedAgentStopByTurnKey, providerTurnKey(thread.id, turnId), true);
            }
            if (!completed) {
              yield* rememberAssistantMessageId(thread.id, turnId, messageId);
              yield* setAssistantSegmentStateForTurn(thread.id, turnId, {
                baseKey: assistantSegmentBaseKeyFromEvent(event),
                nextSegmentIndex: 1,
                activeMessageId: messageId,
              });
            }
          }
        }
        if (completed && (existing || hasRenderableAssistantText(consumed.delta))) {
          yield* clearBufferedAssistantText(messageId);
          yield* orchestrationEngine.dispatch({
            type: "thread.message.assistant.complete",
            commandId: yield* providerCommandId(event, "muse-assistant-snapshot-complete"),
            ...(event.historicalReplay ? { historicalReplay: true as const } : {}),
            threadId: thread.id,
            messageId,
            ...(turnId ? { turnId } : {}),
            createdAt: now,
          });
          if (turnId) {
            yield* forgetAssistantMessageId(thread.id, turnId, messageId);
            const active = yield* getActiveAssistantMessageIdForTurn(thread.id, turnId);
            if (Option.isSome(active) && active.value === messageId) {
              yield* clearAssistantSegmentStateForTurn(thread.id, turnId);
            }
          }
        }
      }

      const assistantCompletion =
        !museAssistantSnapshot &&
        event.type === "item.completed" &&
        event.payload.itemType === "assistant_message"
          ? {
              messageId: MessageId.make(
                `assistant:${event.itemId ?? event.turnId ?? event.eventId}`,
              ),
              fallbackText: event.payload.detail,
            }
          : undefined;
      const proposedPlanCompletion =
        event.type === "turn.proposed.completed"
          ? {
              planId: proposedPlanIdFromEvent(event, thread.id),
              turnId: toTurnId(event.turnId),
              planMarkdown: event.payload.planMarkdown,
            }
          : undefined;

      if (assistantCompletion) {
        const threadContext = yield* getLoadedThreadContext();
        const messages = threadContext?.messages ?? [];
        const turnId = toTurnId(event.turnId);
        const activeAssistantMessageId = turnId
          ? yield* getActiveAssistantMessageIdForTurn(thread.id, turnId)
          : Option.none<MessageId>();
        const hasAssistantMessagesForTurn =
          turnId !== undefined ? hasAssistantMessageForTurn(messages, turnId) : false;
        const assistantMessageId = Option.getOrElse(
          activeAssistantMessageId,
          () => assistantCompletion.messageId,
        );
        const existingAssistantMessage = findMessageById(messages, assistantMessageId);
        const shouldApplyFallbackCompletionText =
          !existingAssistantMessage || existingAssistantMessage.text.length === 0;

        const shouldSkipRedundantCompletion =
          Option.isNone(activeAssistantMessageId) &&
          turnId !== undefined &&
          hasAssistantMessagesForTurn &&
          (assistantCompletion.fallbackText?.trim().length ?? 0) === 0;

        if (!shouldSkipRedundantCompletion) {
          if (turnId && Option.isNone(activeAssistantMessageId)) {
            yield* rememberAssistantMessageId(thread.id, turnId, assistantMessageId);
          }

          yield* finalizeAssistantMessage({
            event,
            threadId: thread.id,
            messageId: assistantMessageId,
            ...(turnId ? { turnId } : {}),
            createdAt: now,
            commandTag: "assistant-complete",
            finalDeltaCommandTag: "assistant-delta-finalize",
            hasProjectedMessage: existingAssistantMessage !== undefined,
            ...(assistantCompletion.fallbackText !== undefined && shouldApplyFallbackCompletionText
              ? { fallbackText: assistantCompletion.fallbackText }
              : {}),
          });

          if (turnId) {
            yield* forgetAssistantMessageId(thread.id, turnId, assistantMessageId);
          }
        }

        if (turnId) {
          yield* clearAssistantSegmentStateForTurn(thread.id, turnId);
        }
      }

      if (proposedPlanCompletion) {
        const threadContext = yield* getLoadedThreadContext();
        yield* finalizeBufferedProposedPlan({
          event,
          threadId: thread.id,
          threadProposedPlans: threadContext?.proposedPlans ?? [],
          planId: proposedPlanCompletion.planId,
          ...(proposedPlanCompletion.turnId ? { turnId: proposedPlanCompletion.turnId } : {}),
          fallbackMarkdown: proposedPlanCompletion.planMarkdown,
          updatedAt: now,
        });
      }

      if (event.type === "turn.completed") {
        const threadContext = yield* getLoadedThreadContext();
        const messages = threadContext?.messages ?? [];
        const proposedPlans = threadContext?.proposedPlans ?? [];
        const turnId = toTurnId(event.turnId);
        if (turnId) {
          const assistantMessageIds = yield* getAssistantMessageIdsForTurn(thread.id, turnId);
          yield* Effect.forEach(
            assistantMessageIds,
            (assistantMessageId) =>
              finalizeAssistantMessage({
                event,
                threadId: thread.id,
                messageId: assistantMessageId,
                turnId,
                createdAt: now,
                commandTag: "assistant-complete-finalize",
                finalDeltaCommandTag: "assistant-delta-finalize-fallback",
                hasProjectedMessage: findMessageById(messages, assistantMessageId) !== undefined,
              }),
            { concurrency: 1 },
          ).pipe(Effect.asVoid);
          yield* clearAssistantMessageIdsForTurn(thread.id, turnId);
          yield* clearAssistantSegmentStateForTurn(thread.id, turnId);

          // Flush every plan this turn streamed but never completed - one per
          // plan id, so a turn's second plan is not folded into its first.
          const turnPlanId = proposedPlanIdForTurn(thread.id, turnId);
          const bufferedTurnPlanIds = Array.from(
            yield* Cache.keys(bufferedProposedPlanById),
          ).filter((planId) => planId === turnPlanId || planId.startsWith(`${turnPlanId}:`));
          yield* Effect.forEach(
            bufferedTurnPlanIds,
            (planId) =>
              finalizeBufferedProposedPlan({
                event,
                threadId: thread.id,
                threadProposedPlans: proposedPlans,
                planId,
                turnId,
                updatedAt: now,
              }),
            { concurrency: 1 },
          ).pipe(Effect.asVoid);
        }
      }

      if (event.type === "session.exited" && shouldApplyThreadLifecycle) {
        yield* clearTurnStateForSession(thread.id);
      }

      // A runtime error a retry owns leaves neither a session error nor a
      // work-log card behind. Computed once for the lifecycle write and the
      // activity fan-out below.
      const runtimeErrorIsDeferredRecovery =
        event.type === "runtime.error" ? yield* isDeferredRecoveryError({ event, thread }) : false;

      if (event.type === "runtime.error") {
        // Providers hand us their own wording, and it lands straight on the
        // thread banner. Strip the plumbing here so no adapter has to remember
        // to: 2026-09-18 this surfaced "Provider adapter request failed (grok)
        // for session/prompt: …" in front of an otherwise readable sentence.
        const runtimeErrorMessage = sanitizeProviderFailureText(event.payload.message);

        const shouldApplyRuntimeError =
          eventMatchesSession &&
          (!STRICT_PROVIDER_LIFECYCLE_GUARD ||
            (!lifecycleWasStopped &&
              (activeTurnId === null ||
                eventTurnId === undefined ||
                sameId(activeTurnId, eventTurnId))));

        if (shouldApplyRuntimeError && !runtimeErrorIsDeferredRecovery) {
          yield* orchestrationEngine.dispatch({
            type: "thread.session.set",
            commandId: yield* providerCommandId(event, "runtime-error-session-set"),
            threadId: thread.id,
            ...(thread.session
              ? {
                  expectedSession: {
                    updatedAt: thread.session.updatedAt,
                    activeTurnId: thread.session.activeTurnId,
                  },
                }
              : {}),
            session: {
              threadId: thread.id,
              status: "error",
              providerName: event.provider,
              ...(event.providerInstanceId !== undefined
                ? { providerInstanceId: event.providerInstanceId }
                : {}),
              runtimeMode: thread.session?.runtimeMode ?? "full-access",
              activeTurnId: eventTurnId ?? null,
              lastError: runtimeErrorMessage,
              failureKind: event.payload.failureKind ?? null,
              updatedAt: now,
            },
            createdAt: now,
          });
        }
      }

      if (event.type === "thread.metadata.updated" && event.payload.name) {
        yield* orchestrationEngine.dispatch({
          type: "thread.meta.update",
          commandId: yield* providerCommandId(event, "thread-meta-update"),
          threadId: thread.id,
          title: event.payload.name,
        });
      }

      if (event.type === "turn.diff.updated") {
        const turnId = toTurnId(event.turnId);
        const checkpointContext = turnId
          ? yield* projectionSnapshotQuery
              .getThreadCheckpointContext(thread.id)
              .pipe(Effect.map(Option.getOrUndefined))
          : undefined;
        const workspaceCwd =
          checkpointContext?.worktreePath ?? checkpointContext?.workspaceRoot ?? undefined;
        if (
          turnId &&
          checkpointContext &&
          workspaceCwd &&
          (yield* Effect.promise(() => isGitRepository(workspaceCwd)))
        ) {
          // Skip if a checkpoint already exists for this turn. A real
          // (non-placeholder) capture from CheckpointReactor should not
          // be clobbered, and dispatching a duplicate placeholder for the
          // same turnId would produce an unstable checkpointTurnCount.
          if (hasCheckpointForTurn(checkpointContext.checkpoints, turnId)) {
            // Already tracked; no-op.
          } else {
            const assistantMessageId = MessageId.make(
              `assistant:${event.itemId ?? event.turnId ?? event.eventId}`,
            );
            yield* orchestrationEngine.dispatch({
              type: "thread.turn.diff.complete",
              commandId: yield* providerCommandId(event, "thread-turn-diff-complete"),
              threadId: thread.id,
              turnId,
              completedAt: now,
              checkpointRef: CheckpointRef.make(`provider-diff:${event.eventId}`),
              status: "missing",
              files: [],
              assistantMessageId,
              checkpointTurnCount: maxCheckpointTurnCount(checkpointContext.checkpoints) + 1,
              createdAt: now,
            });
          }
        }
      }

      if (
        (event.type === "task.progress" || event.type === "task.completed") &&
        event.payload.title
      ) {
        // Explicit identity can arrive after discovery; unlike description it is not a current step.
        yield* rememberTaskDescription(thread.id, event.payload.taskId, event.payload.title);
      }
      if (event.type === "task.started" || event.type === "task.progress") {
        const description = event.payload.description?.trim();
        // task.started names the task; task.progress carries the subagent's
        // current step ("Running <tool>"). Keep the first name so the
        // completion row is titled after the task, not after its last step.
        if (
          description &&
          (event.type === "task.started" ||
            (yield* lookupTaskDescription(thread.id, event.payload.taskId)) === undefined)
        ) {
          yield* rememberTaskDescription(thread.id, event.payload.taskId, description);
        }
      }
      let taskTitle: string | undefined;
      if (event.type === "task.completed") {
        taskTitle = yield* lookupTaskDescription(thread.id, event.payload.taskId);
        if (!taskTitle) {
          const taskContext = yield* resolveThreadIngestionContext(thread.id, event.payload.taskId);
          taskTitle = taskContext?.taskTitle ?? undefined;
        }
      }

      const activities = runtimeErrorIsDeferredRecovery
        ? []
        : runtimeEventToActivities(event, taskTitle);
      yield* Effect.forEach(activities, (activity) =>
        Effect.all([
          providerCommandId(event, "thread-activity-append"),
          storeSnapshotImages({
            activity,
            threadId: thread.id,
            attachmentsDir: serverConfig.attachmentsDir,
          }),
        ]).pipe(
          Effect.flatMap(([commandId, imageStoredActivity]) =>
            Effect.gen(function* () {
              const fullOutput = extractRuntimeEventFullOutput(event, imageStoredActivity);
              let storedActivity = imageStoredActivity;
              if (fullOutput !== null) {
                const persisted = yield* activityFullOutputRepository
                  .upsert({
                    threadId: thread.id,
                    activityId: imageStoredActivity.id,
                    content: fullOutput.content,
                    format: fullOutput.format,
                    createdAt: imageStoredActivity.createdAt,
                  })
                  .pipe(
                    Effect.as(true),
                    Effect.catchCause((cause) =>
                      Cause.hasInterruptsOnly(cause)
                        ? Effect.failCause(cause)
                        : Effect.logWarning("activity full output could not be stored", {
                            threadId: thread.id,
                            activityId: imageStoredActivity.id,
                            cause: Cause.pretty(cause),
                          }).pipe(Effect.as(false)),
                    ),
                  );
                if (
                  persisted &&
                  imageStoredActivity.payload !== null &&
                  typeof imageStoredActivity.payload === "object" &&
                  !Array.isArray(imageStoredActivity.payload)
                ) {
                  storedActivity = {
                    ...imageStoredActivity,
                    payload: {
                      ...(imageStoredActivity.payload as Record<string, unknown>),
                      hasFullOutput: true,
                      outputFormat: fullOutput.format,
                    },
                  };
                }
              }
              return yield* orchestrationEngine.dispatch({
                type: "thread.activity.append",
                commandId,
                threadId: thread.id,
                activity: storedActivity,
                ...(event.historicalReplay ? { historicalReplay: true as const } : {}),
                createdAt: storedActivity.createdAt,
              });
            }),
          ),
        ),
      ).pipe(Effect.asVoid);

      if (
        event.type === "turn.started" &&
        shouldApplyThreadLifecycle &&
        eventTurnId !== undefined
      ) {
        yield* registerBrowserTabCleanupTurn(thread.id, eventTurnId, now).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("browser-tab-cleanup.turn-register-failed", {
              threadId: thread.id,
              turnId: eventTurnId,
              cause: Cause.pretty(cause),
            }),
          ),
        );
      }

      if (event.type === "account.rate-limits.updated") {
        const usageInstanceId =
          event.providerInstanceId ?? defaultInstanceIdForDriver(event.provider);
        yield* providerRegistry.recordAccountUsage({
          instanceId: usageInstanceId,
          driver: event.provider,
          accountUsage: event.payload.rateLimits,
          reportedAt: event.createdAt,
        });
      }
    });

  const processDomainEvent = (_event: TurnStartRequestedDomainEvent) => Effect.void;

  const processInput = (input: RuntimeIngestionInput) =>
    input.source === "runtime" ? processRuntimeEvent(input.event) : processDomainEvent(input.event);

  const processInputSafely = (input: RuntimeIngestionInput) =>
    processInput(input).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        return Effect.logWarning("provider runtime ingestion failed to process event", {
          source: input.source,
          eventId: input.event.eventId,
          eventType: input.event.type,
          cause: Cause.pretty(cause),
        });
      }),
      // One global FIFO: a single slow event delays every provider's events
      // for every thread, and nothing else names the culprit. Log it while it
      // is still holding the lane rather than only after it lets go.
      Effect.raceFirst(
        Effect.sleep(INGESTION_SLOW_EVENT_WARNING_AFTER).pipe(
          Effect.andThen(
            Effect.logWarning("provider runtime ingestion event is holding the worker", {
              source: input.source,
              eventId: input.event.eventId,
              eventType: input.event.type,
              threadId:
                input.source === "runtime" ? input.event.threadId : input.event.payload.threadId,
              heldForMs: Duration.toMillis(INGESTION_SLOW_EVENT_WARNING_AFTER),
            }),
          ),
          Effect.andThen(Effect.never),
        ),
      ),
    );

  const worker = yield* makeDrainableWorker(processInputSafely);

  const start: ProviderRuntimeIngestionShape["start"] = () =>
    Effect.gen(function* () {
      yield* Effect.forkScoped(
        Stream.runForEach(providerService.streamEvents, (event) =>
          worker.enqueue({ source: "runtime", event }),
        ),
      );
      yield* Effect.forkScoped(
        Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) => {
          if (event.type !== "thread.turn-start-requested") {
            return Effect.void;
          }
          return worker.enqueue({ source: "domain", event });
        }),
      );
    });

  return {
    start,
    drain: worker.drain,
  } satisfies ProviderRuntimeIngestionShape;
});

export const ProviderRuntimeIngestionLive = Layer.effect(
  ProviderRuntimeIngestionService,
  make,
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectionTurnRepositoryLive,
      BrowserTabCleanupStateStoreLive,
      ActivityFullOutputRepositoryLive,
    ),
  ),
);
