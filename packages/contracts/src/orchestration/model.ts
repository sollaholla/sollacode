import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  CheckpointRef,
  CommandId,
  EventId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnId,
} from "../baseSchemas.ts";
import { RepositoryIdentity } from "../environment.ts";
import { ProviderOptionSelections } from "../model.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
import { VmAgentDelegationId } from "../vm.ts";
import {
  ChatAttachment,
  OrchestrationProposedPlanId,
  SourceProposedPlanReference,
} from "./shared.ts";

export {
  CHAT_ATTACHMENT_NAME_MAX_CHARS,
  ChatAttachment,
  ChatAudioAttachment,
  ChatImageAttachment,
  OrchestrationProposedPlanId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_AUDIO_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  UploadChatImageAttachment,
} from "./shared.ts";
export type { ChatAttachmentId, UploadChatAttachment } from "./shared.ts";

export const ORCHESTRATION_WS_METHODS = {
  dispatchCommand: "orchestration.dispatchCommand",
  getTurnDiff: "orchestration.getTurnDiff",
  getFullThreadDiff: "orchestration.getFullThreadDiff",
  searchThreads: "orchestration.searchThreads",
  getProjectStatistics: "orchestration.getProjectStatistics",
  subscribeProjectFolders: "orchestration.subscribeProjectFolders",
  measureProjectFolders: "orchestration.measureProjectFolders",
  getArchivedShellSnapshot: "orchestration.getArchivedShellSnapshot",
  deleteArchivedThreads: "orchestration.deleteArchivedThreads",
  resumePausedThreads: "orchestration.resumePausedThreads",
  stopResumingThreads: "orchestration.stopResumingThreads",
  subscribeShell: "orchestration.subscribeShell",
  subscribeThread: "orchestration.subscribeThread",
} as const;

export const ProviderApprovalPolicy = Schema.Literals([
  "untrusted",
  "on-failure",
  "on-request",
  "never",
]);
export type ProviderApprovalPolicy = typeof ProviderApprovalPolicy.Type;
export const ProviderSandboxMode = Schema.Literals([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type ProviderSandboxMode = typeof ProviderSandboxMode.Type;

/**
 * `ModelSelection` — selection of a model on a configured provider instance.
 *
 * The routing key is `instanceId` (a user-defined slug identifying one
 * configured provider instance). Drivers, credentials, working-directory
 * bindings, and any other per-instance state are recovered from the
 * runtime registry via the instance id.
 *
 * Wire legacy: persisted selections produced before the driver/instance
 * split carried a `provider: <driver-id>` field instead. The schema absorbs
 * that shape via a pre-decoding transform — `{provider, model}` is promoted
 * to `{instanceId: defaultInstanceIdForDriver(provider), model}`. No
 * post-decode compatibility code lives in the runtime; the transform is the
 * only compat surface.
 */
const ModelSelectionWire = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
});

// Source shape for persisted legacy payloads. Fields are typed as
// `Schema.Unknown` so malformed drafts still make it into the transform and
// fail validation through the target schema (with proper error messages)
// rather than at the source-struct layer where the error is less actionable.
const ModelSelectionSource = Schema.Struct({
  provider: Schema.optional(Schema.Unknown),
  instanceId: Schema.optional(Schema.Unknown),
  model: Schema.Unknown,
  options: Schema.optional(Schema.Unknown),
});

export const ModelSelection = ModelSelectionSource.pipe(
  Schema.decodeTo(
    ModelSelectionWire,
    SchemaTransformation.transformOrFail({
      decode: (raw) => {
        // Resolve the routing key: prefer an explicit `instanceId`; fall
        // back to promoting the legacy `provider` slug (the canonical
        // `defaultInstanceIdForDriver` mapping) so persisted rollout-era
        // payloads decode without data loss. The target schema brands the
        // string as `ProviderInstanceId`.
        const instanceIdSource =
          raw.instanceId !== undefined
            ? raw.instanceId
            : typeof raw.provider === "string"
              ? raw.provider
              : undefined;
        const base: Record<string, unknown> = {
          instanceId: instanceIdSource,
          model: raw.model,
        };
        if (raw.options !== undefined) base.options = raw.options;
        return Effect.succeed(base as typeof ModelSelectionWire.Encoded);
      },
      encode: (value) => {
        const base: Record<string, unknown> = {
          model: value.model,
          instanceId: value.instanceId,
        };
        if (value.options !== undefined) base.options = value.options;
        return Effect.succeed(base as typeof ModelSelectionSource.Encoded);
      },
    }),
  ),
);
export type ModelSelection = typeof ModelSelection.Type;

export const RuntimeMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type RuntimeMode = typeof RuntimeMode.Type;
export const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";
// "agent" behaves like "default" for the provider — it is the client that keeps
// the turn loop going — so adapters that only branch on "plan" need no change.
export const ProviderInteractionMode = Schema.Literals(["default", "plan", "agent"]);
export type ProviderInteractionMode = typeof ProviderInteractionMode.Type;
export const DEFAULT_PROVIDER_INTERACTION_MODE: ProviderInteractionMode = "default";
export const ProviderRequestKind = Schema.Literals(["command", "file-read", "file-change"]);
export type ProviderRequestKind = typeof ProviderRequestKind.Type;
export const AssistantDeliveryMode = Schema.Literals(["buffered", "streaming"]);
export type AssistantDeliveryMode = typeof AssistantDeliveryMode.Type;
export const ProviderApprovalDecision = Schema.Literals([
  "accept",
  "acceptForSession",
  "decline",
  "cancel",
]);
export type ProviderApprovalDecision = typeof ProviderApprovalDecision.Type;
export const ProviderUserInputAnswers = Schema.Record(Schema.String, Schema.Unknown);
export type ProviderUserInputAnswers = typeof ProviderUserInputAnswers.Type;

// Correlation id is command id by design in this model.
export const CorrelationId = CommandId;
export type CorrelationId = typeof CorrelationId.Type;

export const ProjectScriptIcon = Schema.Literals([
  "play",
  "test",
  "lint",
  "configure",
  "build",
  "debug",
]);
export type ProjectScriptIcon = typeof ProjectScriptIcon.Type;

export const ProjectScript = Schema.Struct({
  /** Agent actions belong to one dedicated thread within the shared Agents project. */
  ownerThreadId: Schema.optional(ThreadId),
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  icon: ProjectScriptIcon,
  runOnWorktreeCreate: Schema.Boolean,
  /**
   * The project's check: the agent runs it when it is about to finish a turn
   * that edited files, and keeps working while it fails. One per project.
   */
  checkBeforeDone: Schema.optional(Schema.Boolean),
  /**
   * URL to open in the in-app browser preview when this script runs (or
   * when the user explicitly requests a preview). Optional; only honored on
   * the desktop build.
   */
  previewUrl: Schema.optional(TrimmedNonEmptyString),
  /**
   * When true, automatically open the preview panel pointed at `previewUrl`
   * the moment this script starts. Ignored without `previewUrl` or on web.
   */
  autoOpenPreview: Schema.optional(Schema.Boolean),
});
export type ProjectScript = typeof ProjectScript.Type;

/** Activity kind recorded when an agent saves a project action, which notifies the person. */
export const PROJECT_ACTION_SAVED_ACTIVITY_KIND = "project-action.saved";

/** Activity kind recorded when an agent presents a glowing "Ship it" deploy CTA above the chat. */
export const SHIP_IT_CTA_ACTIVITY_KIND = "cta.ship-it";

/**
 * Activity kind recorded when another chat moves this chat's model or effort
 * (`workspace_orchestration` `set_thread_model`). Its payload carries
 * `previousModelSelection`, `modelSelection`, `byThreadId` and an optional
 * `reason`; clients adopt `modelSelection` in the composer so the person's next
 * message does not send the old model back.
 */
export const THREAD_MODEL_SWITCHED_ACTIVITY_KIND = "thread.model-switched";

export const OrchestrationProject = Schema.Struct({
  id: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  scripts: Schema.Array(ProjectScript),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestrationProject = typeof OrchestrationProject.Type;

export const OrchestrationMessageRole = Schema.Literals(["user", "assistant", "system"]);
export type OrchestrationMessageRole = typeof OrchestrationMessageRole.Type;
// Marks messages the app composed on the user's behalf, so the transcript can
// distinguish them from something the user actually typed.
export const OrchestrationMessageInputOrigin = Schema.Literals(["transcription", "agent-loop"]);
export type OrchestrationMessageInputOrigin = typeof OrchestrationMessageInputOrigin.Type;

/**
 * The person's message an agent message answers, with a short excerpt of it
 * so the reply can say what it answers even when that message is not loaded.
 */
export const OrchestrationMessageReplyTo = Schema.Struct({
  messageId: MessageId,
  excerpt: Schema.String,
});
export type OrchestrationMessageReplyTo = typeof OrchestrationMessageReplyTo.Type;

/** Longest excerpt of the answered message a reply keeps. */
export const MESSAGE_REPLY_EXCERPT_MAX_CHARS = 160;

export const OrchestrationMessage = Schema.Struct({
  id: MessageId,
  role: OrchestrationMessageRole,
  text: Schema.String,
  inputOrigin: Schema.optional(OrchestrationMessageInputOrigin),
  senderThreadId: Schema.optional(ThreadId),
  senderThreadTitle: Schema.optional(Schema.String),
  /** Server-owned correlation for bounded VM-agent delegated work. */
  delegationId: Schema.optional(VmAgentDelegationId),
  // True for orchestrator voice-conversation rows recorded outside any turn.
  // A new optional field rather than a new `inputOrigin` literal: literal-union
  // growth breaks old clients' decode of the whole thread, an optional key is
  // silently dropped by them.
  voiceTranscript: Schema.optional(Schema.Boolean),
  /** Agent messages posted with reply_to_message: the person's message they answer. */
  replyTo: Schema.optional(OrchestrationMessageReplyTo),
  /**
   * Held (queued) user messages: where the delivery got to. Scheduled task
   * prompts carry it too, but only ever as "removed".
   *
   * Clients used to infer this from `provider.queue.promoted` /
   * `message.delivered` / `queue.message-removed` activities, but a thread
   * snapshot carries only the newest 200 activities, so every receipt older
   * than that window aged out — the message came back to the queue panel
   * forever AND vanished from the timeline, because the same receipts gate
   * both. Read from the durable work obligation instead, so it does not age.
   *
   * Three states, not a boolean: "removed" and "delivered" are both "no longer
   * queued" but belong in different places — a cancelled held message appears
   * nowhere, a delivered one belongs in the timeline like any other. A
   * withdrawn scheduled prompt stays in the timeline, beside the note saying
   * its task did not run.
   *
   * Once the obligation is pruned (7-day retention), snapshots and history
   * pages read the message's receipt activities instead. Absent when the
   * server could not resolve it (live event fanout, a pruned obligation with
   * no receipt, older servers) — treat `undefined` as "fall back to the
   * activity receipts".
   */
  queueState: Schema.optional(Schema.Literals(["queued", "delivered", "removed"])),
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  turnId: Schema.NullOr(TurnId),
  streaming: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationMessage = typeof OrchestrationMessage.Type;

export const OrchestrationProposedPlan = Schema.Struct({
  id: OrchestrationProposedPlanId,
  turnId: Schema.NullOr(TurnId),
  planMarkdown: TrimmedNonEmptyString,
  implementedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  implementationThreadId: Schema.NullOr(ThreadId).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * When the person implemented a different plan while this one was waiting.
   * (Answering a waiting plan with a Build or Agent message implements it.)
   * A closed plan is history, never the plan a thread is waiting on.
   * `implementedAt` wins when both are set.
   */
  closedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationProposedPlan = typeof OrchestrationProposedPlan.Type;

export const OrchestrationSessionStatus = Schema.Literals([
  "idle",
  "starting",
  "running",
  "ready",
  "interrupted",
  "stopped",
  "error",
]);
export type OrchestrationSessionStatus = typeof OrchestrationSessionStatus.Type;

export const OrchestrationSessionFailureKind = Schema.Literals([
  "retryable-upstream",
  "local-control-timeout",
]);
export type OrchestrationSessionFailureKind = typeof OrchestrationSessionFailureKind.Type;

export const OrchestrationSession = Schema.Struct({
  /** Live shared host observation, never restored from a disconnected checkpoint. */
  liveSharedTurn: Schema.optional(
    Schema.Struct({
      turnId: TurnId,
      state: Schema.Literals(["active", "working", "waiting", "checking"]),
      startedAt: IsoDateTime,
    }),
  ),
  threadId: ThreadId,
  status: OrchestrationSessionStatus,
  providerName: Schema.NullOr(TrimmedNonEmptyString),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  activeTurnId: Schema.NullOr(TurnId),
  lastError: Schema.NullOr(TrimmedNonEmptyString),
  failureKind: Schema.optionalKey(Schema.NullOr(OrchestrationSessionFailureKind)),
  updatedAt: IsoDateTime,
});
export type OrchestrationSession = typeof OrchestrationSession.Type;

export const OrchestrationCheckpointFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  kind: TrimmedNonEmptyString,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type OrchestrationCheckpointFile = typeof OrchestrationCheckpointFile.Type;

export const OrchestrationCheckpointStatus = Schema.Literals(["ready", "missing", "error"]);
export type OrchestrationCheckpointStatus = typeof OrchestrationCheckpointStatus.Type;

export const OrchestrationCheckpointSummary = Schema.Struct({
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
});
export type OrchestrationCheckpointSummary = typeof OrchestrationCheckpointSummary.Type;

export const OrchestrationThreadActivityTone = Schema.Literals([
  "info",
  "tool",
  "approval",
  "error",
]);
export type OrchestrationThreadActivityTone = typeof OrchestrationThreadActivityTone.Type;

export const OrchestrationThreadActivity = Schema.Struct({
  id: EventId,
  tone: OrchestrationThreadActivityTone,
  kind: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  payload: Schema.Unknown,
  turnId: Schema.NullOr(TurnId),
  sequence: Schema.optional(NonNegativeInt),
  createdAt: IsoDateTime,
});
export type OrchestrationThreadActivity = typeof OrchestrationThreadActivity.Type;

const OrchestrationLatestTurnState = Schema.Literals([
  "running",
  "interrupted",
  "incomplete",
  "completed",
  "error",
]);
export type OrchestrationLatestTurnState = typeof OrchestrationLatestTurnState.Type;

export const OrchestrationLatestTurn = Schema.Struct({
  turnId: TurnId,
  state: OrchestrationLatestTurnState,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  assistantMessageId: Schema.NullOr(MessageId),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
});
export type OrchestrationLatestTurn = typeof OrchestrationLatestTurn.Type;

/** Most chats {@link OrchestrationThreadSlotWait} names; `holderCount` covers the rest. */
export const SLOT_WAIT_MAX_HOLDERS = 12;

/**
 * The concurrency limit that holds a chat's pending work, and the chats whose
 * turns fill it. Ids only: clients already hold the titles, and a rename then
 * needs no resend.
 *
 * `scope` is "provider" (the turns one provider runs at once, named by
 * `providerInstanceId`) or "global" (the turns of all providers together).
 * Open string for the same reason as `kind`. `holderCount` may be above `limit`:
 * lowering the limit, or answering a question that freed a slot, never stops a
 * running turn.
 */
export const OrchestrationThreadSlotWait = Schema.Struct({
  scope: TrimmedNonEmptyString,
  limit: NonNegativeInt,
  holderCount: NonNegativeInt,
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
  /** Longest-running first, at most {@link SLOT_WAIT_MAX_HOLDERS}. */
  holderThreadIds: Schema.Array(ThreadId),
});
export type OrchestrationThreadSlotWait = typeof OrchestrationThreadSlotWait.Type;

/**
 * The thread's most relevant queued server-side work obligation, exposed so
 * clients can render "auto-resuming" affordances from durable server state
 * instead of predicting the scheduler's decisions.
 *
 * `kind` and `state` are deliberately open strings: a newer server introducing
 * a work kind must not break older clients' snapshot decoding. Known kinds are
 * "agent-continuation", "startup-resume", "authentication-resume",
 * "provider-retry", and "active-turn-recovery"; known states are "pending",
 * "claimed", "executing", "sleeping", "blocked-authentication",
 * "waiting-approval", and "waiting-user-input" (terminal obligations are never
 * exposed). `since` is when the obligation was created. When several
 * obligations are active, still-waiting states win over claimed/executing so
 * the surfaced entry is the one that explains what happens next.
 *
 * `waitingFor` names what a still-`pending` obligation is waiting on, when the
 * server knows and it is not simply about to start. Open string for the same
 * reason as `kind`; the known value is
 * {@link PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY}. Absent from older servers.
 *
 * `slotWait` says which limit that is and who fills it. Only sent with that
 * `waitingFor`, and absent when the server does not know.
 */
export const OrchestrationThreadPendingWork = Schema.Struct({
  kind: TrimmedNonEmptyString,
  state: TrimmedNonEmptyString,
  since: IsoDateTime,
  waitingFor: Schema.optional(TrimmedNonEmptyString),
  slotWait: Schema.optional(OrchestrationThreadSlotWait),
});

/**
 * `pendingWork.waitingFor` while the scheduler holds the work because the
 * provider already runs as many automatic turns as it admits at once.
 */
export const PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY = "provider-capacity";

export const PROVIDER_SHARED_TURN_KIND = "provider.shared.turn";
export const ProviderSharedTurnState = Schema.Literals([
  "working",
  "waiting",
  "checking",
  "active",
  "standard",
  "switching",
  "restoring",
  "background",
  "input",
  "restricted",
  "unavailable",
  "failed",
]);
export type ProviderSharedTurnState = typeof ProviderSharedTurnState.Type;

/** A native session can be ready while its message waits for an account slot. */
export const PROVIDER_CAPACITY_ACTIVITY_KIND = "provider.capacity.changed";
export const ProviderCapacityActivity = Schema.Struct({
  messageId: MessageId,
  limit: Schema.NullOr(Schema.Int),
  queuePosition: Schema.optional(Schema.NullOr(Schema.Int)),
  queueTotal: Schema.optional(Schema.NullOr(Schema.Int)),
  activeCount: Schema.optional(Schema.NullOr(Schema.Int)),
  providerInstanceId: Schema.optional(Schema.NullOr(ProviderInstanceId)),
  /** Background work waits so that people keep the usage that is left. */
  savingUsage: Schema.optional(Schema.Boolean),
});
export type ProviderCapacityActivity = typeof ProviderCapacityActivity.Type;

export type OrchestrationThreadPendingWork = typeof OrchestrationThreadPendingWork.Type;

/**
 * Background work a provider is still running for the thread: sub-agents,
 * workflows, monitors, and backgrounded commands, which outlive the turn that
 * started them.
 *
 * Projected from the thread's `task.*` activities: tasks still open and heard
 * from within the staleness window of the newest task report. Clients apply
 * the same window to `lastActivityAt` against their own clock, so work whose
 * runtime died silently stops counting without needing another event.
 */
export const OrchestrationThreadBackgroundTasks = Schema.Struct({
  count: NonNegativeInt,
  /** When the earliest of them started. */
  startedAt: IsoDateTime,
  /** The newest report from any of them. */
  lastActivityAt: IsoDateTime,
});
export type OrchestrationThreadBackgroundTasks = typeof OrchestrationThreadBackgroundTasks.Type;

export const OrchestrationThread = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  /** Previous titles before renames, newest first (original title last). Absent when never renamed or from older servers. */
  previousTitles: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Thread that caused this conversation to be created. Present for
      agent-created conversations, including orchestrator-created work. */
  createdByThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  /** Thread whose collaborative-browser profile supplies cookies, storage,
      and HTTP cache. Tabs and conversation state remain owned by this thread. */
  browserProfileThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  /** Disposable fork shown as a side-chat surface. Missing on snapshots from
      older servers and therefore treated as a normal thread. */
  isSideChat: Schema.optionalKey(Schema.Boolean),
  /** Source thread whose right panel owns this side chat. */
  sideChatParentThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  latestTurn: Schema.NullOr(OrchestrationLatestTurn),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** When the user pinned this chat to keep it visible (e.g. exempt from scheduled side-chat auto-archiving). Optional so older servers still decode. */
  pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  settledOverride: Schema.NullOr(Schema.Literals(["settled", "active"])).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  settledAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  // Snooze is an overlay on the active lifecycle, not a fourth destination:
  // a snoozed thread stays "active" in the model and is only suppressed from
  // the inbox until snoozedUntil passes (or the thread raises its hand).
  // Optional so payloads from pre-snooze servers still decode.
  snoozedUntil: Schema.optional(Schema.NullOr(IsoDateTime)),
  snoozedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  // Optional so payloads from servers predating pending-work exposure still
  // decode; `undefined` tells clients to fall back to local prediction.
  pendingWork: Schema.optional(Schema.NullOr(OrchestrationThreadPendingWork)),
  deletedAt: Schema.NullOr(IsoDateTime),
  messages: Schema.Array(OrchestrationMessage),
  proposedPlans: Schema.Array(OrchestrationProposedPlan).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /**
   * The plan this thread's work implements: the newest turn that carried one
   * (Implement, or Implement in a new thread). Unlike `latestTurn`, it outlives
   * the turn that started the work, so an implementation thread keeps its plan
   * in view. Absent when the thread never implemented a plan, and from servers
   * that predate it.
   */
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  activities: Schema.Array(OrchestrationThreadActivity),
  checkpoints: Schema.Array(OrchestrationCheckpointSummary),
  session: Schema.NullOr(OrchestrationSession),
});
export type OrchestrationThread = typeof OrchestrationThread.Type;

export const OrchestrationReadModel = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  projects: Schema.Array(OrchestrationProject),
  threads: Schema.Array(OrchestrationThread),
  updatedAt: IsoDateTime,
});
export type OrchestrationReadModel = typeof OrchestrationReadModel.Type;

export const OrchestrationProjectShell = Schema.Struct({
  id: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  scripts: Schema.Array(ProjectScript),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationProjectShell = typeof OrchestrationProjectShell.Type;

export const OrchestrationThreadShell = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  /** Previous titles before renames, newest first (original title last). Absent when never renamed or from older servers. */
  previousTitles: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  createdByThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  browserProfileThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  isSideChat: Schema.optionalKey(Schema.Boolean),
  sideChatParentThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  latestTurn: Schema.NullOr(OrchestrationLatestTurn),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** When the user pinned this chat to keep it visible (e.g. exempt from scheduled side-chat auto-archiving). Optional so older servers still decode. */
  pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  settledOverride: Schema.NullOr(Schema.Literals(["settled", "active"])).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  settledAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  snoozedUntil: Schema.optional(Schema.NullOr(IsoDateTime)),
  snoozedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  // Optional so payloads from servers predating pending-work exposure still
  // decode; `undefined` tells clients to fall back to local prediction.
  pendingWork: Schema.optional(Schema.NullOr(OrchestrationThreadPendingWork)),
  // Optional so payloads from servers predating it still decode.
  backgroundTasks: Schema.optional(Schema.NullOr(OrchestrationThreadBackgroundTasks)),
  session: Schema.NullOr(OrchestrationSession),
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
  /** Single-line summary of the thread's most recent tool call, if any. */
  latestToolSummary: Schema.optional(Schema.NullOr(Schema.String)),
  hasPendingApprovals: Schema.Boolean,
  hasPendingUserInput: Schema.Boolean,
  hasActionableProposedPlan: Schema.Boolean,
});
export type OrchestrationThreadShell = typeof OrchestrationThreadShell.Type;

export const OrchestrationShellSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  projects: Schema.Array(OrchestrationProjectShell),
  threads: Schema.Array(OrchestrationThreadShell),
  updatedAt: IsoDateTime,
});
export type OrchestrationShellSnapshot = typeof OrchestrationShellSnapshot.Type;

export const OrchestrationShellStreamEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("project-upserted"),
    sequence: NonNegativeInt,
    project: OrchestrationProjectShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("project-removed"),
    sequence: NonNegativeInt,
    projectId: ProjectId,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread-upserted"),
    sequence: NonNegativeInt,
    thread: OrchestrationThreadShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread-removed"),
    sequence: NonNegativeInt,
    threadId: ThreadId,
  }),
]);
export type OrchestrationShellStreamEvent = typeof OrchestrationShellStreamEvent.Type;

export const OrchestrationResyncRequiredStreamItem = Schema.Struct({
  kind: Schema.Literal("resync-required"),
});
export type OrchestrationResyncRequiredStreamItem =
  typeof OrchestrationResyncRequiredStreamItem.Type;

/**
 * A correction for `pendingWork` — the one shell field the event log cannot
 * report.
 *
 * Every other shell field changes only as a consequence of a domain event, so
 * refetching the thread's shell whenever one lands keeps clients exact. Work
 * obligations are scheduler state: they transition without appending anything,
 * and a *terminal* transition is the one that matters, because it is what turns
 * "auto-resuming" back into "ready". Observed 2026-08-11: a startup resume was
 * still queued when its thread's last event landed, so every connected client
 * latched "Auto-resuming"; the obligation was cancelled four minutes later with
 * no event behind it, and the rows kept counting up for the next four hours.
 *
 * Carries no `sequence`: it is not a log position and must not advance the
 * client's cursor. Clients apply it to the named thread if they hold it and
 * ignore it otherwise.
 */
export const OrchestrationThreadPendingWorkStreamItem = Schema.Struct({
  kind: Schema.Literal("thread-pending-work"),
  threadId: ThreadId,
  pendingWork: Schema.NullOr(OrchestrationThreadPendingWork),
});
export type OrchestrationThreadPendingWorkStreamItem =
  typeof OrchestrationThreadPendingWorkStreamItem.Type;

export const OrchestrationShellStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("synchronized"),
  }),
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: OrchestrationShellSnapshot,
  }),
  OrchestrationResyncRequiredStreamItem,
  OrchestrationThreadPendingWorkStreamItem,
  OrchestrationShellStreamEvent,
]);
export type OrchestrationShellStreamItem = typeof OrchestrationShellStreamItem.Type;

export const OrchestrationSubscribeShellInput = Schema.Struct({
  /**
   * When provided, the server skips the initial full shell snapshot and instead
   * replays shell events after this sequence before streaming live events.
   * Clients that already hold a cached (or HTTP-loaded) shell snapshot pass its
   * sequence here so the subscription resumes without re-sending the entire
   * projects/threads list (overlapping events are deduped by sequence on the
   * client).
   */
  afterSequence: Schema.optionalKey(NonNegativeInt),
  /**
   * Requests an explicit marker after the subscription has emitted its initial
   * snapshot or catch-up replay and before it begins emitting live events.
   */
  requestCompletionMarker: Schema.optionalKey(Schema.Boolean),
  /**
   * Opts into `thread-pending-work` items. A client that predates that variant
   * decodes the stream against a union without it, so the server only sends it
   * to clients that ask — the flag is the client saying it can decode one.
   */
  requestPendingWorkUpdates: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationSubscribeShellInput = typeof OrchestrationSubscribeShellInput.Type;

export const OrchestrationSubscribeThreadInput = Schema.Struct({
  threadId: ThreadId,
  /**
   * When provided, the server skips the initial snapshot frame and instead
   * replays events after this sequence before streaming live events. Clients
   * that load the snapshot over HTTP pass the snapshot's sequence here so the
   * live subscription resumes without a gap (overlapping events are deduped by
   * sequence on the client).
   */
  afterSequence: Schema.optionalKey(NonNegativeInt),
  /**
   * Requests an explicit marker after the subscription has emitted its initial
   * snapshot or catch-up replay and before it begins emitting live events.
   */
  requestCompletionMarker: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationSubscribeThreadInput = typeof OrchestrationSubscribeThreadInput.Type;

export const OrchestrationThreadMessageHistoryCursor = Schema.Struct({
  createdAt: IsoDateTime,
  messageId: MessageId,
});
export type OrchestrationThreadMessageHistoryCursor =
  typeof OrchestrationThreadMessageHistoryCursor.Type;

export const OrchestrationThreadActivityHistoryCursor = Schema.Struct({
  createdAt: IsoDateTime,
  activityId: EventId,
});
export type OrchestrationThreadActivityHistoryCursor =
  typeof OrchestrationThreadActivityHistoryCursor.Type;

/**
 * The bounded transcript window carried by a thread snapshot or history page.
 * Null cursors mean the corresponding collection is complete.
 */
export const OrchestrationThreadHistoryWindow = Schema.Struct({
  totalMessages: NonNegativeInt,
  totalActivities: NonNegativeInt,
  messageCursor: Schema.NullOr(OrchestrationThreadMessageHistoryCursor),
  activityCursor: Schema.NullOr(OrchestrationThreadActivityHistoryCursor),
});
export type OrchestrationThreadHistoryWindow = typeof OrchestrationThreadHistoryWindow.Type;

export const OrchestrationThreadDetailSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  thread: OrchestrationThread,
  /** Optional so cached snapshots written by older clients still decode. */
  history: Schema.optionalKey(OrchestrationThreadHistoryWindow),
});
export type OrchestrationThreadDetailSnapshot = typeof OrchestrationThreadDetailSnapshot.Type;

export const OrchestrationThreadHistoryPageInput = Schema.Struct({
  beforeMessageCreatedAt: Schema.optionalKey(IsoDateTime),
  beforeMessageId: Schema.optionalKey(MessageId),
  beforeActivityCreatedAt: Schema.optionalKey(IsoDateTime),
  beforeActivityId: Schema.optionalKey(EventId),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
});
export type OrchestrationThreadHistoryPageInput = typeof OrchestrationThreadHistoryPageInput.Type;

export const OrchestrationThreadHistoryPage = Schema.Struct({
  messages: Schema.Array(OrchestrationMessage),
  activities: Schema.Array(OrchestrationThreadActivity),
  history: OrchestrationThreadHistoryWindow,
});
export type OrchestrationThreadHistoryPage = typeof OrchestrationThreadHistoryPage.Type;

export const OrchestrationThreadActivityContentFormat = Schema.Literals(["markdown", "plain"]);
export type OrchestrationThreadActivityContentFormat =
  typeof OrchestrationThreadActivityContentFormat.Type;

export const OrchestrationThreadActivityContent = Schema.Struct({
  activityId: EventId,
  content: Schema.String,
  format: OrchestrationThreadActivityContentFormat,
  truncated: Schema.Boolean,
  byteLength: NonNegativeInt,
  compressed: Schema.Boolean,
});
export type OrchestrationThreadActivityContent = typeof OrchestrationThreadActivityContent.Type;
