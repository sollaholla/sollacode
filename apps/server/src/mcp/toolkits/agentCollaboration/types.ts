import {
  ThreadId,
  UsageLimitErrorCode,
  UsageLimitPauseInfo,
  VmAgentCollaborationAgentSummary,
  VmAgentCollaborationError,
  VmAgentCollaborationReceipt,
  VmAgentDelegationDetail,
  VmAgentDelegationId,
  VmAgentDelegationMessageKind,
  VmAgentDelegationSummary,
  VmAgentId,
  VmAgentTaskCompletionCriteria,
  VmAgentCollaborationCapability,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * Flat multi-action input keeps MCP tools/list compatible with clients that do
 * not accept a union at the JSON-schema root. Per-action requirements are
 * enforced by the credential-bound handler.
 */
export const AgentCollaborationInput = Schema.Struct({
  action: Schema.Literals([
    "list_agents",
    "delegate",
    "list_work",
    "read_work",
    "send_message",
    "cancel",
  ]),
  delegationId: Schema.optional(VmAgentDelegationId),
  targetKind: Schema.optional(Schema.Literals(["agent", "ephemeral"])),
  targetVmAgentId: Schema.optional(VmAgentId),
  workerLabel: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  title: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  task: Schema.optional(Schema.String.check(Schema.isMaxLength(50_000))),
  completionCriteria: Schema.optional(VmAgentTaskCompletionCriteria),
  requestedCapabilities: Schema.optional(
    Schema.Array(VmAgentCollaborationCapability).check(Schema.isMaxLength(32)),
  ),
  /**
   * delegate: lifts the simultaneous-children ceiling for this call, only when
   * the person expressly asked for that many workers at once. Clamped between
   * the default (3) and the hard ceiling (12); restate it on every
   * over-default delegate call.
   */
  requestedMaxActiveChildren: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
  ),
  idempotencyKey: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  message: Schema.optional(Schema.String.check(Schema.isMaxLength(20_000))),
  kind: Schema.optional(VmAgentDelegationMessageKind),
  waitForReply: Schema.optional(Schema.Boolean),
});
export type AgentCollaborationInput = typeof AgentCollaborationInput.Type;

export const AgentCollaborationResult = Schema.Struct({
  action: Schema.String,
  status: Schema.String,
  agents: Schema.optional(Schema.Array(VmAgentCollaborationAgentSummary)),
  /** True when the bounded list_agents result omits additional host agents. */
  hasMoreAgents: Schema.optional(Schema.Boolean),
  work: Schema.optional(Schema.Array(VmAgentDelegationSummary)),
  /** True when the bounded list_work result omits older delegated work. */
  hasMoreWork: Schema.optional(Schema.Boolean),
  detail: Schema.optional(VmAgentDelegationDetail),
  receipt: Schema.optional(VmAgentCollaborationReceipt),
  /** Present after delegate: this family's worker slots and what binds them. */
  workerSlots: Schema.optional(
    Schema.Struct({
      /** Active-children ceiling this call ran under (default 3, raisable to 12). */
      limit: Schema.Int,
      /** The most a delegate call may ask for when the person requests more. */
      raisableTo: Schema.Int,
      pendingApproval: Schema.Int,
      queued: Schema.Int,
      running: Schema.Int,
      waitingInput: Schema.Int,
      /** Automatic turns this environment runs at once per provider; extra workers queue. */
      providerTurnsAtOnce: Schema.optional(Schema.Int),
      /** Automatic turns this environment runs at once across all providers. */
      globalTurnsAtOnce: Schema.optional(Schema.Int),
    }),
  ),
  /** Present and true when the delegated worker/target chat is paused on a usage limit. */
  pausedOnUsageLimit: Schema.optional(Schema.Boolean),
  /** Present when the delegated worker/target chat or its provider is out of usage. */
  usageLimit: Schema.optional(UsageLimitPauseInfo),
});
export type AgentCollaborationResult = typeof AgentCollaborationResult.Type;

export class AgentCollaborationCapabilityUnavailableError extends Schema.TaggedErrorClass<AgentCollaborationCapabilityUnavailableError>()(
  "AgentCollaborationCapabilityUnavailableError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "agent_collaboration needs the collaboration capability, which this credential does not carry.";
  }
}

export class AgentCollaborationNoActorError extends Schema.TaggedErrorClass<AgentCollaborationNoActorError>()(
  "AgentCollaborationNoActorError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "Only a custom agent's chat, its side chats and its delegated workers can delegate or track work; any chat can list_agents. To reach an agent from this chat, message the agent's chat with workspace_consult ask.";
  }
}

export class AgentCollaborationInvalidInputError extends Schema.TaggedErrorClass<AgentCollaborationInvalidInputError>()(
  "AgentCollaborationInvalidInputError",
  { action: Schema.String, missing: Schema.String },
) {
  override get message(): string {
    return `agent_collaboration action "${this.action}" requires "${this.missing}".`;
  }
}

export class AgentCollaborationOperationFailedError extends Schema.TaggedErrorClass<AgentCollaborationOperationFailedError>()(
  "AgentCollaborationOperationFailedError",
  { operation: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `agent_collaboration failed while ${this.operation}: ${this.detail}`;
  }
}

export class AgentCollaborationRefusedError extends Schema.TaggedErrorClass<AgentCollaborationRefusedError>()(
  "AgentCollaborationRefusedError",
  {
    reason: Schema.String,
    code: Schema.optional(UsageLimitErrorCode),
    usageLimit: Schema.optional(UsageLimitPauseInfo),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export const AgentCollaborationError = Schema.Union([
  AgentCollaborationCapabilityUnavailableError,
  AgentCollaborationNoActorError,
  AgentCollaborationInvalidInputError,
  AgentCollaborationOperationFailedError,
  AgentCollaborationRefusedError,
  VmAgentCollaborationError,
]);
export type AgentCollaborationError = typeof AgentCollaborationError.Type;
