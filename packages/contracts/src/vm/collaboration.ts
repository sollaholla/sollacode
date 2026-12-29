import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
import { UsageLimitPauseInfo } from "../usageLimit.ts";
import {
  VmAgentHandle,
  VmAgentId,
  VmAgentName,
  VmAgentNotFoundError,
  VmAgentResyncRequiredEvent,
  VmAgentStatus,
  VmControlMode,
} from "./agent.ts";
import { VmAgentTaskCompletionCriteria, VmAgentTaskId, VmAgentTaskRunId } from "./workspace.ts";

// ---------------------------------------------------------------------------
// Bounded agent-to-agent collaboration
// ---------------------------------------------------------------------------

export const VM_AGENT_DELEGATION_MAX_CHILD_DELEGATIONS = 3;
/**
 * The most simultaneous children a delegate call may ask for when the person
 * expressly requested more workers. Ordinary work keeps the default above.
 */
export const VM_AGENT_DELEGATION_MAX_CHILD_DELEGATIONS_CEILING = 12;
export const VM_AGENT_DELEGATION_MAX_DEPTH = 1;
export const VM_AGENT_DELEGATION_MAX_FOLLOWUPS = 5;
export const VM_AGENT_DELEGATION_MAX_MESSAGES = 200;
export const VM_AGENT_DELEGATION_MAX_WALL_CLOCK_MINUTES = 30;
export const VM_AGENT_DELEGATION_DETAIL_PAGE_SIZE = 40;
/** Snapshot queries read one extra row so truncation is observable instead of silently lossy. */
export const VM_AGENT_COLLABORATION_LIST_LIMIT = 500;

export const VmAgentDelegationId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VmAgentDelegationId"),
);
export type VmAgentDelegationId = typeof VmAgentDelegationId.Type;

export const VmAgentDelegationMessageId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VmAgentDelegationMessageId"),
);
export type VmAgentDelegationMessageId = typeof VmAgentDelegationMessageId.Type;

export const VmAgentDelegationStatus = Schema.Literals([
  "pending-approval",
  "queued",
  "running",
  "waiting-input",
  "completed",
  "failed",
  "cancelled",
  "expired",
]);
export type VmAgentDelegationStatus = typeof VmAgentDelegationStatus.Type;

export const VmAgentCollaborationAvailability = Schema.Literals([
  "available",
  "busy",
  "offline",
  "failed",
  "user-control",
]);
export type VmAgentCollaborationAvailability = typeof VmAgentCollaborationAvailability.Type;

/** Extensible capability id. Unknown future ids remain visible to old clients. */
export const VmAgentCollaborationCapability = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type VmAgentCollaborationCapability = typeof VmAgentCollaborationCapability.Type;

export const VmAgentCollaborationAgentSummary = Schema.Struct({
  vmAgentId: VmAgentId,
  name: VmAgentName,
  handle: VmAgentHandle,
  purpose: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
  status: VmAgentStatus,
  controlMode: VmControlMode,
  availability: VmAgentCollaborationAvailability,
  capabilities: Schema.Array(VmAgentCollaborationCapability),
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
  model: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  activeDelegations: NonNegativeInt,
  canReceiveDelegation: Schema.Boolean,
  /** Present and true when this agent's chat is currently paused on a usage limit. */
  pausedOnUsageLimit: Schema.optional(Schema.Boolean),
  /** Present when this agent's chat or configured provider/account is out of usage. */
  usageLimit: Schema.optional(UsageLimitPauseInfo),
});
export type VmAgentCollaborationAgentSummary = typeof VmAgentCollaborationAgentSummary.Type;

export const VmAgentDelegationLimits = Schema.Struct({
  maxDepth: PositiveInt,
  maxChildDelegations: PositiveInt,
  maxFollowups: PositiveInt,
  maxMessages: PositiveInt,
  maxWallClockMinutes: PositiveInt,
});
export type VmAgentDelegationLimits = typeof VmAgentDelegationLimits.Type;

export const DEFAULT_VM_AGENT_DELEGATION_LIMITS: VmAgentDelegationLimits = {
  maxDepth: VM_AGENT_DELEGATION_MAX_DEPTH,
  maxChildDelegations: VM_AGENT_DELEGATION_MAX_CHILD_DELEGATIONS,
  maxFollowups: VM_AGENT_DELEGATION_MAX_FOLLOWUPS,
  maxMessages: VM_AGENT_DELEGATION_MAX_MESSAGES,
  maxWallClockMinutes: VM_AGENT_DELEGATION_MAX_WALL_CLOCK_MINUTES,
};

export const VmAgentDelegationTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("agent"),
    vmAgentId: VmAgentId,
  }),
  Schema.Struct({
    kind: Schema.Literal("ephemeral"),
    label: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  }),
]);
export type VmAgentDelegationTarget = typeof VmAgentDelegationTarget.Type;

export const VmAgentDelegationResult = Schema.Struct({
  summary: Schema.String.check(Schema.isMaxLength(20_000)),
  completedBy: Schema.Literals(["target-agent", "ephemeral-worker"]),
  completedAt: IsoDateTime,
});
export type VmAgentDelegationResult = typeof VmAgentDelegationResult.Type;

export const VmAgentIdentitySnapshot = Schema.Struct({
  vmAgentId: VmAgentId,
  name: VmAgentName,
  handle: VmAgentHandle,
  purpose: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
});
export type VmAgentIdentitySnapshot = typeof VmAgentIdentitySnapshot.Type;

export const VmAgentDelegation = Schema.Struct({
  delegationId: VmAgentDelegationId,
  rootVmAgentId: VmAgentId,
  sourceVmAgentId: VmAgentId,
  rootDelegationId: Schema.NullOr(VmAgentDelegationId),
  parentDelegationId: Schema.NullOr(VmAgentDelegationId),
  depth: PositiveInt,
  target: VmAgentDelegationTarget,
  targetVmAgentId: Schema.NullOr(VmAgentId),
  workerThreadId: Schema.NullOr(ThreadId),
  rootAgentSnapshot: VmAgentIdentitySnapshot,
  sourceAgentSnapshot: VmAgentIdentitySnapshot,
  targetAgentSnapshot: Schema.NullOr(VmAgentIdentitySnapshot),
  taskId: VmAgentTaskId,
  runId: Schema.NullOr(VmAgentTaskRunId),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  task: TrimmedNonEmptyString.check(Schema.isMaxLength(50_000)),
  completionCriteria: VmAgentTaskCompletionCriteria,
  requestedCapabilities: Schema.Array(VmAgentCollaborationCapability).check(Schema.isMaxLength(32)),
  status: VmAgentDelegationStatus,
  followupCount: NonNegativeInt,
  messageCount: NonNegativeInt,
  effectiveLimits: VmAgentDelegationLimits,
  revision: PositiveInt,
  createdAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  expiresAt: IsoDateTime,
  updatedAt: IsoDateTime,
  result: Schema.NullOr(VmAgentDelegationResult),
  error: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4_000))),
});
export type VmAgentDelegation = typeof VmAgentDelegation.Type;

export const VmAgentDelegationMessageSender = Schema.Literals([
  "source-agent",
  "target-agent",
  "user",
  "system",
]);
export type VmAgentDelegationMessageSender = typeof VmAgentDelegationMessageSender.Type;

export const VmAgentDelegationMessageKind = Schema.Literals(["note", "question", "answer"]);
export type VmAgentDelegationMessageKind = typeof VmAgentDelegationMessageKind.Type;

export const VmAgentDelegationMessageDelivery = Schema.Literals(["pending", "delivered"]);
export type VmAgentDelegationMessageDelivery = typeof VmAgentDelegationMessageDelivery.Type;

export const VmAgentDelegationMessage = Schema.Struct({
  messageId: VmAgentDelegationMessageId,
  delegationId: VmAgentDelegationId,
  sequence: PositiveInt,
  sender: VmAgentDelegationMessageSender,
  senderVmAgentId: Schema.NullOr(VmAgentId),
  kind: VmAgentDelegationMessageKind,
  delivery: VmAgentDelegationMessageDelivery,
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
  createdAt: IsoDateTime,
});
export type VmAgentDelegationMessage = typeof VmAgentDelegationMessage.Type;

export const VM_AGENT_DELEGATION_TASK_PREVIEW_MAX_LENGTH = 320;
export const VM_AGENT_DELEGATION_OUTPUT_PREVIEW_MAX_LENGTH = 500;
export const VM_AGENT_DELEGATION_MESSAGE_PREVIEW_MAX_LENGTH = 280;

/** Identity fields retained in list rows without repeating an agent's purpose and runtime state. */
export const VmAgentCollaborationIdentitySummary = Schema.Struct({
  vmAgentId: VmAgentId,
  name: VmAgentName,
  handle: VmAgentHandle,
});
export type VmAgentCollaborationIdentitySummary = typeof VmAgentCollaborationIdentitySummary.Type;

export const VmAgentDelegationTaskPreview = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(VM_AGENT_DELEGATION_TASK_PREVIEW_MAX_LENGTH)),
  truncated: Schema.Boolean,
});
export type VmAgentDelegationTaskPreview = typeof VmAgentDelegationTaskPreview.Type;

export const VmAgentDelegationOutputPreview = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(VM_AGENT_DELEGATION_OUTPUT_PREVIEW_MAX_LENGTH)),
  truncated: Schema.Boolean,
});
export type VmAgentDelegationOutputPreview = typeof VmAgentDelegationOutputPreview.Type;

export const VmAgentDelegationResultPreview = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(VM_AGENT_DELEGATION_OUTPUT_PREVIEW_MAX_LENGTH)),
  truncated: Schema.Boolean,
  completedBy: Schema.Literals(["target-agent", "ephemeral-worker"]),
  completedAt: IsoDateTime,
});
export type VmAgentDelegationResultPreview = typeof VmAgentDelegationResultPreview.Type;

export const VmAgentDelegationMessagePreview = Schema.Struct({
  messageId: VmAgentDelegationMessageId,
  delegationId: VmAgentDelegationId,
  sequence: PositiveInt,
  sender: VmAgentDelegationMessageSender,
  senderVmAgentId: Schema.NullOr(VmAgentId),
  kind: VmAgentDelegationMessageKind,
  delivery: VmAgentDelegationMessageDelivery,
  text: Schema.String.check(Schema.isMaxLength(VM_AGENT_DELEGATION_MESSAGE_PREVIEW_MAX_LENGTH)),
  truncated: Schema.Boolean,
  createdAt: IsoDateTime,
});
export type VmAgentDelegationMessagePreview = typeof VmAgentDelegationMessagePreview.Type;

/**
 * Bounded delegation metadata used by snapshots and list_work. Full request,
 * result, error, completion settings, and messages are available through detail.
 */
export const VmAgentDelegationListItem = Schema.Struct({
  delegationId: VmAgentDelegationId,
  rootVmAgentId: VmAgentId,
  sourceVmAgentId: VmAgentId,
  rootDelegationId: Schema.NullOr(VmAgentDelegationId),
  parentDelegationId: Schema.NullOr(VmAgentDelegationId),
  depth: PositiveInt,
  target: VmAgentDelegationTarget,
  targetVmAgentId: Schema.NullOr(VmAgentId),
  rootAgentSnapshot: VmAgentCollaborationIdentitySummary,
  sourceAgentSnapshot: VmAgentCollaborationIdentitySummary,
  targetAgentSnapshot: Schema.NullOr(VmAgentCollaborationIdentitySummary),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  taskPreview: VmAgentDelegationTaskPreview,
  status: VmAgentDelegationStatus,
  followupCount: NonNegativeInt,
  messageCount: NonNegativeInt,
  revision: PositiveInt,
  createdAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  expiresAt: IsoDateTime,
  updatedAt: IsoDateTime,
  resultPreview: Schema.NullOr(VmAgentDelegationResultPreview),
  errorPreview: Schema.NullOr(VmAgentDelegationOutputPreview),
});
export type VmAgentDelegationListItem = typeof VmAgentDelegationListItem.Type;

export const VmAgentDelegationSummary = Schema.Struct({
  delegation: VmAgentDelegationListItem,
  rootAgent: Schema.NullOr(VmAgentCollaborationIdentitySummary),
  sourceAgent: Schema.NullOr(VmAgentCollaborationIdentitySummary),
  targetAgent: Schema.NullOr(VmAgentCollaborationIdentitySummary),
  latestMessage: Schema.NullOr(VmAgentDelegationMessagePreview),
});
export type VmAgentDelegationSummary = typeof VmAgentDelegationSummary.Type;

/** Wire shape used by collaboration snapshots before compact list rows were introduced. */
export const VmAgentLegacyDelegationSummary = Schema.Struct({
  delegation: VmAgentDelegation,
  rootAgent: Schema.NullOr(VmAgentCollaborationAgentSummary),
  sourceAgent: Schema.NullOr(VmAgentCollaborationAgentSummary),
  targetAgent: Schema.NullOr(VmAgentCollaborationAgentSummary),
  latestMessage: Schema.NullOr(VmAgentDelegationMessage),
});
export type VmAgentLegacyDelegationSummary = typeof VmAgentLegacyDelegationSummary.Type;

export const VmAgentDelegationDetail = Schema.Struct({
  delegation: VmAgentDelegation,
  rootAgent: Schema.NullOr(VmAgentCollaborationAgentSummary),
  sourceAgent: Schema.NullOr(VmAgentCollaborationAgentSummary),
  targetAgent: Schema.NullOr(VmAgentCollaborationAgentSummary),
  messages: Schema.Array(VmAgentDelegationMessage),
  /** Absent when connected to a server predating paged collaboration details. */
  hasEarlierMessages: Schema.optional(Schema.Boolean),
});
export type VmAgentDelegationDetail = typeof VmAgentDelegationDetail.Type;

export const VmAgentCollaborationSnapshot = Schema.Struct({
  type: Schema.Literal("snapshot"),
  /** Present on bounded snapshots; absence identifies a legacy server for compatibility polling. */
  compact: Schema.optional(Schema.Literal(true)),
  /** True when older delegation rows were omitted to keep the live snapshot within its byte cap. */
  hasMoreDelegations: Schema.optional(Schema.Boolean),
  /** True only in pathological registries where even the bounded agent rows exceed the byte cap. */
  hasMoreAgents: Schema.optional(Schema.Boolean),
  agents: Schema.Array(VmAgentCollaborationAgentSummary),
  delegations: Schema.Array(VmAgentDelegationSummary),
});
export type VmAgentCollaborationSnapshot = typeof VmAgentCollaborationSnapshot.Type;

export const VmAgentLegacyCollaborationSnapshot = Schema.Struct({
  type: Schema.Literal("snapshot"),
  hasMoreDelegations: Schema.optional(Schema.Boolean),
  hasMoreAgents: Schema.optional(Schema.Boolean),
  agents: Schema.Array(VmAgentCollaborationAgentSummary),
  delegations: Schema.Array(VmAgentLegacyDelegationSummary),
});
export type VmAgentLegacyCollaborationSnapshot = typeof VmAgentLegacyCollaborationSnapshot.Type;

export const VmAgentCollaborationStreamItem = Schema.Union([
  VmAgentCollaborationSnapshot,
  VmAgentResyncRequiredEvent,
]);
export type VmAgentCollaborationStreamItem = typeof VmAgentCollaborationStreamItem.Type;

/** Accepts both generations on the wire; client-runtime normalizes legacy snapshots immediately. */
export const VmAgentCollaborationWireStreamItem = Schema.Union([
  VmAgentCollaborationSnapshot,
  VmAgentLegacyCollaborationSnapshot,
  VmAgentResyncRequiredEvent,
]);
export type VmAgentCollaborationWireStreamItem = typeof VmAgentCollaborationWireStreamItem.Type;

export const VmAgentCollaborationSubscribeInput = Schema.Struct({
  /** Opts into bounded snapshot rows. Absent preserves the legacy response for older clients. */
  compact: Schema.optional(Schema.Literal(true)),
});
export type VmAgentCollaborationSubscribeInput = Schema.Codec.Encoded<
  typeof VmAgentCollaborationSubscribeInput
>;

export const VmAgentDelegationCreateInput = Schema.Struct({
  target: VmAgentDelegationTarget,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  task: TrimmedNonEmptyString.check(Schema.isMaxLength(50_000)),
  completionCriteria: Schema.optional(VmAgentTaskCompletionCriteria),
  requestedCapabilities: Schema.optional(
    Schema.Array(VmAgentCollaborationCapability).check(Schema.isMaxLength(32)),
  ),
  /** Stable caller key makes retried delegate calls return the same work item. */
  idempotencyKey: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
});
export type VmAgentDelegationCreateInput = Schema.Codec.Encoded<
  typeof VmAgentDelegationCreateInput
>;

export const VmAgentDelegationRef = Schema.Struct({
  delegationId: VmAgentDelegationId,
  /** Exclusive upper sequence bound used to load the next older message page. */
  beforeSequence: Schema.optional(PositiveInt),
  /** Opts into bounded message pages. Absent returns the legacy full history. */
  paged: Schema.optional(Schema.Literal(true)),
});
export type VmAgentDelegationRef = Schema.Codec.Encoded<typeof VmAgentDelegationRef>;

export const VmAgentDelegationSendMessageInput = Schema.Struct({
  delegationId: VmAgentDelegationId,
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
  kind: Schema.optional(VmAgentDelegationMessageKind),
  waitForReply: Schema.optional(Schema.Boolean),
});
export type VmAgentDelegationSendMessageInput = Schema.Codec.Encoded<
  typeof VmAgentDelegationSendMessageInput
>;

export const VmAgentCollaborationReceipt = Schema.Struct({
  operation: Schema.Literals(["delegate", "send-message", "cancel"]),
  delegationId: VmAgentDelegationId,
  status: VmAgentDelegationStatus,
  revision: PositiveInt,
  acceptedAt: IsoDateTime,
});
export type VmAgentCollaborationReceipt = typeof VmAgentCollaborationReceipt.Type;

export class VmAgentDelegationNotFoundError extends Schema.TaggedErrorClass<VmAgentDelegationNotFoundError>()(
  "VmAgentDelegationNotFoundError",
  { delegationId: Schema.String },
) {
  override get message() {
    return `Unknown delegated work item: ${this.delegationId}`;
  }
}

export class VmAgentDelegationScopeError extends Schema.TaggedErrorClass<VmAgentDelegationScopeError>()(
  "VmAgentDelegationScopeError",
  { delegationId: Schema.String, vmAgentId: Schema.String },
) {
  override get message() {
    return `Agent ${this.vmAgentId} is not part of delegated work ${this.delegationId}`;
  }
}

/** How a root agent's active delegations split by status when a limit is checked. */
export const VmAgentDelegationActiveCounts = Schema.Struct({
  pendingApproval: NonNegativeInt,
  queued: NonNegativeInt,
  running: NonNegativeInt,
  waitingInput: NonNegativeInt,
});
export type VmAgentDelegationActiveCounts = typeof VmAgentDelegationActiveCounts.Type;

export class VmAgentDelegationLimitError extends Schema.TaggedErrorClass<VmAgentDelegationLimitError>()(
  "VmAgentDelegationLimitError",
  {
    limit: Schema.Literals(["active-children", "followups", "messages", "depth", "wall-clock"]),
    maximum: NonNegativeInt,
    /** Present on 'active-children': what fills the slots right now. */
    activeCounts: Schema.optional(VmAgentDelegationActiveCounts),
    /** Present on 'active-children': the most a delegate call may ask for. */
    raisableTo: Schema.optional(NonNegativeInt),
  },
) {
  override get message() {
    const counts = this.activeCounts
      ? ` Slots in use: ${this.activeCounts.running} running, ${this.activeCounts.queued} queued, ${this.activeCounts.waitingInput} waiting for input, ${this.activeCounts.pendingApproval} pending approval.`
      : "";
    const raise =
      this.raisableTo !== undefined && this.raisableTo > this.maximum
        ? ` When the person expressly asks for more simultaneous workers, repeat delegate with requestedMaxActiveChildren (up to ${this.raisableTo}).`
        : "";
    return `Agent collaboration limit '${this.limit}' was reached (${this.maximum}).${counts}${raise}`;
  }
}

export class VmAgentDelegationInvalidStateError extends Schema.TaggedErrorClass<VmAgentDelegationInvalidStateError>()(
  "VmAgentDelegationInvalidStateError",
  { delegationId: Schema.String, status: Schema.String, operation: Schema.String },
) {
  override get message() {
    return `Cannot ${this.operation} delegated work ${this.delegationId} while it is ${this.status}`;
  }
}

export class VmAgentCollaborationOperationError extends Schema.TaggedErrorClass<VmAgentCollaborationOperationError>()(
  "VmAgentCollaborationOperationError",
  { operation: Schema.String, detail: Schema.String },
) {
  override get message() {
    return `${this.operation} failed: ${this.detail}`;
  }
}

export const VmAgentCollaborationError = Schema.Union([
  VmAgentNotFoundError,
  VmAgentDelegationNotFoundError,
  VmAgentDelegationScopeError,
  VmAgentDelegationLimitError,
  VmAgentDelegationInvalidStateError,
  VmAgentCollaborationOperationError,
]);
export type VmAgentCollaborationError = typeof VmAgentCollaborationError.Type;
