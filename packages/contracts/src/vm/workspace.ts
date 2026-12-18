import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
  TurnId,
} from "../baseSchemas.ts";
import { VmAgentId, VmAgentNotFoundError, VmAgentResyncRequiredEvent } from "./agent.ts";

// ---------------------------------------------------------------------------
// Durable agent workspaces
// ---------------------------------------------------------------------------

export const VmAgentTaskId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VmAgentTaskId"),
);
export type VmAgentTaskId = typeof VmAgentTaskId.Type;

export const VmAgentTaskRunId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VmAgentTaskRunId"),
);
export type VmAgentTaskRunId = typeof VmAgentTaskRunId.Type;

export const VmAgentArtifactId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VmAgentArtifactId"),
);
export type VmAgentArtifactId = typeof VmAgentArtifactId.Type;

export const VmAgentNotificationId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VmAgentNotificationId"),
);
export type VmAgentNotificationId = typeof VmAgentNotificationId.Type;

export const VmAgentBlockerId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VmAgentBlockerId"),
);
export type VmAgentBlockerId = typeof VmAgentBlockerId.Type;

export const VmAgentTaskStatus = Schema.Literals(["draft", "active", "paused", "completed"]);
export type VmAgentTaskStatus = typeof VmAgentTaskStatus.Type;

export const VmAgentTaskApprovalState = Schema.Literals(["pending", "approved", "rejected"]);
export type VmAgentTaskApprovalState = typeof VmAgentTaskApprovalState.Type;

export const VmAgentTaskCreatedBy = Schema.Literals(["user", "agent"]);
export type VmAgentTaskCreatedBy = typeof VmAgentTaskCreatedBy.Type;

export const VmAgentTaskNotificationPolicy = Schema.Literals(["always", "failure", "never"]);
export type VmAgentTaskNotificationPolicy = typeof VmAgentTaskNotificationPolicy.Type;

export const VmAgentTaskSchedule = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("once"),
    runAt: IsoDateTime,
  }),
  Schema.Struct({
    kind: Schema.Literal("interval"),
    everyMinutes: PositiveInt.check(Schema.isLessThanOrEqualTo(525_600)),
  }),
]);
export type VmAgentTaskSchedule = typeof VmAgentTaskSchedule.Type;

export const VmAgentTaskCompletionCriteria = Schema.Array(
  TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
).check(Schema.isMaxLength(50));
export type VmAgentTaskCompletionCriteria = typeof VmAgentTaskCompletionCriteria.Type;

export const VmAgentTask = Schema.Struct({
  taskId: VmAgentTaskId,
  vmAgentId: VmAgentId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(50_000)),
  completionCriteria: VmAgentTaskCompletionCriteria,
  status: VmAgentTaskStatus,
  schedule: Schema.NullOr(VmAgentTaskSchedule),
  nextRunAt: Schema.NullOr(IsoDateTime),
  createdBy: VmAgentTaskCreatedBy,
  approvalState: VmAgentTaskApprovalState,
  notificationPolicy: VmAgentTaskNotificationPolicy,
  artifactId: Schema.NullOr(VmAgentArtifactId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type VmAgentTask = typeof VmAgentTask.Type;

export const VmAgentTaskRunStatus = Schema.Literals([
  "queued",
  "booting",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type VmAgentTaskRunStatus = typeof VmAgentTaskRunStatus.Type;

export const VmAgentTaskRun = Schema.Struct({
  runId: VmAgentTaskRunId,
  taskId: VmAgentTaskId,
  vmAgentId: VmAgentId,
  status: VmAgentTaskRunStatus,
  messageId: Schema.NullOr(MessageId),
  turnId: Schema.NullOr(TurnId),
  scheduledFor: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  resultSummary: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4_000))),
  error: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4_000))),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type VmAgentTaskRun = typeof VmAgentTaskRun.Type;

const VmArtifactText = TrimmedNonEmptyString.check(Schema.isMaxLength(2_000));

export const VmAgentArtifactDefinition = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("schedule"),
    description: Schema.optional(VmArtifactText),
  }),
  Schema.Struct({
    kind: Schema.Literal("metrics"),
    metrics: Schema.Array(
      Schema.Struct({
        label: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
        value: Schema.String.check(Schema.isMaxLength(500)),
      }),
    ).check(Schema.isMaxLength(100)),
  }),
  Schema.Struct({
    kind: Schema.Literal("checklist"),
    items: Schema.Array(
      Schema.Struct({
        label: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
        checked: Schema.Boolean,
      }),
    ).check(Schema.isMaxLength(200)),
  }),
  Schema.Struct({
    kind: Schema.Literal("table"),
    columns: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(120))).check(
      Schema.isMaxLength(20),
    ),
    rows: Schema.Array(
      Schema.Array(Schema.String.check(Schema.isMaxLength(500))).check(Schema.isMaxLength(20)),
    ).check(Schema.isMaxLength(100)),
  }),
  Schema.Struct({
    kind: Schema.Literal("timeline"),
    items: Schema.Array(
      Schema.Struct({
        at: Schema.optional(IsoDateTime),
        title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
        detail: Schema.optional(Schema.String.check(Schema.isMaxLength(1_000))),
      }),
    ).check(Schema.isMaxLength(200)),
  }),
  Schema.Struct({
    kind: Schema.Literal("cards"),
    cards: Schema.Array(
      Schema.Struct({
        title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
        body: Schema.String.check(Schema.isMaxLength(2_000)),
      }),
    ).check(Schema.isMaxLength(100)),
  }),
  Schema.Struct({
    kind: Schema.Literal("html"),
    html: TrimmedNonEmptyString.check(Schema.isMaxLength(250_000)).annotate({
      description:
        "HTML for this agent's Dashboard. A complete document is used as-is; a fragment is wrapped. Classic JS in the document runs in the same opaque sandbox as a thread web artifact.",
    }),
    css: Schema.optional(Schema.String.check(Schema.isMaxLength(100_000))).annotate({
      description:
        "Optional CSS injected into the document. Inline styles and <style> in html also work.",
    }),
  }),
]);
export type VmAgentArtifactDefinition = typeof VmAgentArtifactDefinition.Type;

export const VmAgentArtifact = Schema.Struct({
  artifactId: VmAgentArtifactId,
  vmAgentId: VmAgentId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  definition: VmAgentArtifactDefinition,
  revision: PositiveInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type VmAgentArtifact = typeof VmAgentArtifact.Type;

export const VmAgentNotificationKind = Schema.Literals([
  "task-completed",
  "task-failed",
  "task-blocked",
  "agent-message",
]);
export type VmAgentNotificationKind = typeof VmAgentNotificationKind.Type;

export const VmAgentNotification = Schema.Struct({
  notificationId: VmAgentNotificationId,
  vmAgentId: VmAgentId,
  taskId: Schema.NullOr(VmAgentTaskId),
  runId: Schema.NullOr(VmAgentTaskRunId),
  kind: VmAgentNotificationKind,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  body: Schema.String.check(Schema.isMaxLength(4_000)),
  deepLink: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  readAt: Schema.NullOr(IsoDateTime),
  archivedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
});
export type VmAgentNotification = typeof VmAgentNotification.Type;

export const VmAgentNotificationPreferences = Schema.Struct({
  vmAgentId: VmAgentId,
  enabled: Schema.Boolean,
  taskCompletions: Schema.Boolean,
  taskFailures: Schema.Boolean,
  agentMessages: Schema.Boolean,
  /**
   * Auto-approve tasks this agent schedules for itself while its chat runs in
   * Agent mode. Optional for wire compatibility with older peers; undefined
   * means enabled (the default).
   */
  autoApproveTasks: Schema.optional(Schema.Boolean),
  updatedAt: IsoDateTime,
});
export type VmAgentNotificationPreferences = typeof VmAgentNotificationPreferences.Type;

/**
 * A standing "waiting on you" request the agent raised because its work is
 * blocked on something only the user can do — a login, a CAPTCHA, a
 * permission grant, a purchase decision. Unlike prose in the chat (which
 * scrolls away when the turn ends), a blocker persists until one side
 * resolves it: the user from the workspace UI, or the agent once a later run
 * finds the path clear.
 */
export const VmAgentBlocker = Schema.Struct({
  blockerId: VmAgentBlockerId,
  vmAgentId: VmAgentId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  detail: Schema.String.check(Schema.isMaxLength(4_000)),
  /** Where the user should go to unblock, when there is a single place. */
  url: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  resolvedAt: Schema.NullOr(IsoDateTime),
  resolvedBy: Schema.NullOr(Schema.Literals(["user", "agent", "dismissed"])),
});
export type VmAgentBlocker = typeof VmAgentBlocker.Type;

export const VmAgentWorkspaceSnapshot = Schema.Struct({
  type: Schema.Literal("snapshot"),
  vmAgentId: VmAgentId,
  tasks: Schema.Array(VmAgentTask),
  runs: Schema.Array(VmAgentTaskRun),
  artifact: Schema.NullOr(VmAgentArtifact),
  notifications: Schema.Array(VmAgentNotification),
  notificationPreferences: VmAgentNotificationPreferences,
  blockers: Schema.Array(VmAgentBlocker),
});
export type VmAgentWorkspaceSnapshot = typeof VmAgentWorkspaceSnapshot.Type;

export const VmAgentWorkspaceStreamItem = Schema.Union([
  VmAgentWorkspaceSnapshot,
  VmAgentResyncRequiredEvent,
]);
export type VmAgentWorkspaceStreamItem = typeof VmAgentWorkspaceStreamItem.Type;

/** Lightweight sidebar state, kept separate from full workspace message bodies. */
export const VmAgentAttentionSummary = Schema.Struct({
  vmAgentId: VmAgentId,
  unreadNotificationCount: NonNegativeInt,
  openBlockerCount: NonNegativeInt,
});
export type VmAgentAttentionSummary = typeof VmAgentAttentionSummary.Type;

export const VmAgentAttentionItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  vmAgentId: VmAgentId,
  threadId: ThreadId,
  kind: Schema.Literals(["agent-alert", "blocker"]),
  title: Schema.String,
  preview: Schema.String,
  occurredAt: IsoDateTime,
});
export type VmAgentAttentionItem = typeof VmAgentAttentionItem.Type;

export const VmAgentInboxCursor = Schema.Struct({
  occurredAt: IsoDateTime,
  kind: VmAgentAttentionItem.fields.kind,
  id: VmAgentAttentionItem.fields.id,
});
export type VmAgentInboxCursor = typeof VmAgentInboxCursor.Type;

export const VM_AGENT_INBOX_PAGE_SIZE = 100;

export const VmAgentAttentionSnapshot = Schema.Struct({
  type: Schema.Literal("snapshot"),
  agents: Schema.Array(VmAgentAttentionSummary),
  items: Schema.optionalKey(Schema.Array(VmAgentAttentionItem)),
  inboxTotal: Schema.optionalKey(NonNegativeInt),
});
export type VmAgentAttentionSnapshot = typeof VmAgentAttentionSnapshot.Type;

export const VmAgentAttentionStreamItem = Schema.Union([
  VmAgentAttentionSnapshot,
  VmAgentResyncRequiredEvent,
]);
export type VmAgentAttentionStreamItem = typeof VmAgentAttentionStreamItem.Type;

// ---------------------------------------------------------------------------
// Workspace inputs & errors
// ---------------------------------------------------------------------------

export const VmAgentTaskCreateInput = Schema.Struct({
  vmAgentId: VmAgentId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(50_000)),
  completionCriteria: VmAgentTaskCompletionCriteria,
  status: Schema.optional(VmAgentTaskStatus),
  schedule: Schema.NullOr(VmAgentTaskSchedule),
  notificationPolicy: Schema.optional(VmAgentTaskNotificationPolicy),
});
export type VmAgentTaskCreateInput = Schema.Codec.Encoded<typeof VmAgentTaskCreateInput>;

export const VmAgentTaskUpdateInput = Schema.Struct({
  vmAgentId: VmAgentId,
  taskId: VmAgentTaskId,
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  prompt: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(50_000))),
  completionCriteria: Schema.optional(VmAgentTaskCompletionCriteria),
  status: Schema.optional(VmAgentTaskStatus),
  schedule: Schema.optional(Schema.NullOr(VmAgentTaskSchedule)),
  approvalState: Schema.optional(VmAgentTaskApprovalState),
  notificationPolicy: Schema.optional(VmAgentTaskNotificationPolicy),
});
export type VmAgentTaskUpdateInput = Schema.Codec.Encoded<typeof VmAgentTaskUpdateInput>;

export const VmAgentTaskRef = Schema.Struct({
  vmAgentId: VmAgentId,
  taskId: VmAgentTaskId,
});
export type VmAgentTaskRef = Schema.Codec.Encoded<typeof VmAgentTaskRef>;

export const VmAgentTaskPromptGenerationInput = Schema.Struct({
  vmAgentId: VmAgentId,
  request: TrimmedNonEmptyString.check(Schema.isMaxLength(8_000)),
});
export type VmAgentTaskPromptGenerationInput = Schema.Codec.Encoded<
  typeof VmAgentTaskPromptGenerationInput
>;

export const VmAgentTaskPromptGenerationResult = Schema.Struct({
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(50_000)),
  schedule: Schema.NullOr(VmAgentTaskSchedule),
  completionCriteria: VmAgentTaskCompletionCriteria,
  notificationPolicy: VmAgentTaskNotificationPolicy,
});
export type VmAgentTaskPromptGenerationResult = typeof VmAgentTaskPromptGenerationResult.Type;

export const VmAgentNotificationRef = Schema.Struct({
  vmAgentId: VmAgentId,
  notificationId: VmAgentNotificationId,
});
export type VmAgentNotificationRef = Schema.Codec.Encoded<typeof VmAgentNotificationRef>;

export const VmAgentNotificationUpdateInput = Schema.Struct({
  vmAgentId: VmAgentId,
  notificationId: VmAgentNotificationId,
  read: Schema.optional(Schema.Boolean),
  archived: Schema.optional(Schema.Boolean),
});
export type VmAgentNotificationUpdateInput = Schema.Codec.Encoded<
  typeof VmAgentNotificationUpdateInput
>;

/**
 * Dismisses every alert an agent sent up to `through`, read or not, in one
 * write. `through` is the newest alert the person could see when they asked,
 * so one that lands while the request is in flight stays for them to read.
 */
export const VmAgentNotificationDismissAllInput = Schema.Struct({
  vmAgentId: VmAgentId,
  through: IsoDateTime,
});
export type VmAgentNotificationDismissAllInput = Schema.Codec.Encoded<
  typeof VmAgentNotificationDismissAllInput
>;

export const VmAgentBlockerRef = Schema.Struct({
  vmAgentId: VmAgentId,
  blockerId: VmAgentBlockerId,
});
export type VmAgentBlockerRef = Schema.Codec.Encoded<typeof VmAgentBlockerRef>;

export const VmAgentBlockerResolveInput = Schema.Struct({
  vmAgentId: VmAgentId,
  blockerId: VmAgentBlockerId,
  /**
   * Dismissal is the user waving the request away without asserting the
   * underlying thing happened: the card disappears and the agent sees
   * resolvedBy "dismissed" rather than a completed hand-off.
   */
  dismissed: Schema.optional(Schema.Boolean),
  /**
   * The user answered this request in the chat itself, so the agent is already
   * reading their reply. Suppresses the canned "the user resolved it" turn,
   * which would otherwise make one action cost two turns and restate — worse —
   * what the user just said in their own words.
   */
  answeredInChat: Schema.optional(Schema.Boolean),
});
export type VmAgentBlockerResolveInput = Schema.Codec.Encoded<typeof VmAgentBlockerResolveInput>;

export const VmAgentNotificationPreferencesInput = Schema.Struct({
  vmAgentId: VmAgentId,
  enabled: Schema.Boolean,
  taskCompletions: Schema.Boolean,
  taskFailures: Schema.Boolean,
  agentMessages: Schema.Boolean,
  /** Omitted by older clients; the server preserves the stored value. */
  autoApproveTasks: Schema.optional(Schema.Boolean),
});
export type VmAgentNotificationPreferencesInput = Schema.Codec.Encoded<
  typeof VmAgentNotificationPreferencesInput
>;

export class VmAgentTaskNotFoundError extends Schema.TaggedErrorClass<VmAgentTaskNotFoundError>()(
  "VmAgentTaskNotFoundError",
  { taskId: Schema.String },
) {
  override get message() {
    return `Unknown agent task: ${this.taskId}`;
  }
}

export class VmAgentTaskApprovalRequiredError extends Schema.TaggedErrorClass<VmAgentTaskApprovalRequiredError>()(
  "VmAgentTaskApprovalRequiredError",
  { taskId: Schema.String },
) {
  override get message() {
    return `Agent task ${this.taskId} requires user approval`;
  }
}

export class VmAgentWorkspaceOperationError extends Schema.TaggedErrorClass<VmAgentWorkspaceOperationError>()(
  "VmAgentWorkspaceOperationError",
  {
    operation: Schema.String,
    detail: Schema.String,
  },
) {
  override get message() {
    return `${this.operation} failed: ${this.detail}`;
  }
}

export const VmAgentWorkspaceError = Schema.Union([
  VmAgentNotFoundError,
  VmAgentTaskNotFoundError,
  VmAgentTaskApprovalRequiredError,
  VmAgentWorkspaceOperationError,
]);
export type VmAgentWorkspaceError = typeof VmAgentWorkspaceError.Type;
