import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";
import { ProviderOptionSelections } from "./model.ts";
import { RepositoryIdentity } from "./environment.ts";
import {
  ApprovalRequestId,
  CheckpointRef,
  CommandId,
  EventId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ProviderItemId,
  RuntimeTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
  TurnId,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { VmAgentDelegationId } from "./vm.ts";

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

export const PROVIDER_SEND_TURN_MAX_INPUT_CHARS = 120_000;
/**
 * Providers accept far more images per request than this (Anthropic 100,
 * OpenAI ~50); the ceiling only bounds upload volume. 8 was low enough that a
 * screenshot-heavy turn — e.g. the post-update auto-resume aggregating several
 * queued messages' images — failed sendTurn validation outright.
 */
export const PROVIDER_SEND_TURN_MAX_ATTACHMENTS = 20;
/** Maximum accepted upload bytes. One byte below 2 MiB keeps the ceiling exclusive. */
export const PROVIDER_SEND_TURN_MAX_IMAGE_BYTES = 2 * 1024 * 1024 - 1;
/** Historical persisted attachments may predate the stricter send-time ceiling. */
const PERSISTED_CHAT_ATTACHMENT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const PROVIDER_SEND_TURN_MAX_IMAGE_DATA_URL_CHARS = 14_000_000;
const CHAT_ATTACHMENT_ID_MAX_CHARS = 128;
// Correlation id is command id by design in this model.
export const CorrelationId = CommandId;
export type CorrelationId = typeof CorrelationId.Type;

const ChatAttachmentId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CHAT_ATTACHMENT_ID_MAX_CHARS),
  Schema.isPattern(/^[a-z0-9_-]+$/i),
);
export type ChatAttachmentId = typeof ChatAttachmentId.Type;

export const ChatImageAttachment = Schema.Struct({
  type: Schema.Literal("image"),
  id: ChatAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100), Schema.isPattern(/^image\//i)),
  sizeBytes: NonNegativeInt.check(
    Schema.isLessThanOrEqualTo(PERSISTED_CHAT_ATTACHMENT_MAX_IMAGE_BYTES),
  ),
});
export type ChatImageAttachment = typeof ChatImageAttachment.Type;

export const UploadChatImageAttachment = Schema.Struct({
  type: Schema.Literal("image"),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100), Schema.isPattern(/^image\//i)),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)),
  dataUrl: TrimmedNonEmptyString.check(
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_IMAGE_DATA_URL_CHARS),
  ),
});
export type UploadChatImageAttachment = typeof UploadChatImageAttachment.Type;

export const PROVIDER_SEND_TURN_MAX_AUDIO_BYTES = 4 * 1024 * 1024;

const VoiceNoteFields = {
  type: Schema.Literal("audio"),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: Schema.Literal("audio/wav"),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_AUDIO_BYTES)),
  durationMs: NonNegativeInt.check(Schema.isLessThanOrEqualTo(120_000)),
};

export const ChatAudioAttachment = Schema.Struct({
  ...VoiceNoteFields,
  id: ChatAttachmentId,
  /** Produced on the environment host from the recording, never supplied by the client. */
  transcript: Schema.optional(Schema.String.check(Schema.isMaxLength(32_000))),
});
export type ChatAudioAttachment = typeof ChatAudioAttachment.Type;

const UploadChatAudioAttachment = Schema.Struct({
  ...VoiceNoteFields,
  dataUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(6_000_000)),
});

export const ChatAttachment = Schema.Union([ChatImageAttachment, ChatAudioAttachment]);
export type ChatAttachment = typeof ChatAttachment.Type;
const UploadChatAttachment = Schema.Union([UploadChatImageAttachment, UploadChatAudioAttachment]);
export type UploadChatAttachment = typeof UploadChatAttachment.Type;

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
   * Held (queued) user messages only: where the delivery got to.
   *
   * Clients used to infer this from `provider.queue.promoted` /
   * `message.delivered` / `queue.message-removed` activities, but a thread
   * snapshot carries only the newest 200 activities, so every receipt older
   * than that window aged out — the message came back to the queue panel
   * forever AND vanished from the timeline, because the same receipts gate
   * both. Read from the durable work obligation instead, so it does not age.
   *
   * Three states, not a boolean: "removed" and "delivered" are both "no longer
   * queued" but belong in different places — a cancelled message appears
   * nowhere, a delivered one belongs in the timeline like any other.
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

export const OrchestrationProposedPlanId = TrimmedNonEmptyString;
export type OrchestrationProposedPlanId = typeof OrchestrationProposedPlanId.Type;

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

const SourceProposedPlanReference = Schema.Struct({
  threadId: ThreadId,
  planId: OrchestrationProposedPlanId,
});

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
 */
export const OrchestrationThreadPendingWork = Schema.Struct({
  kind: TrimmedNonEmptyString,
  state: TrimmedNonEmptyString,
  since: IsoDateTime,
});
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

export const ProjectCreateCommand = Schema.Struct({
  type: Schema.Literal("project.create"),
  commandId: CommandId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  createWorkspaceRootIfMissing: Schema.optional(Schema.Boolean),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  createdAt: IsoDateTime,
});

const ProjectMetaUpdateCommand = Schema.Struct({
  type: Schema.Literal("project.meta.update"),
  commandId: CommandId,
  projectId: ProjectId,
  title: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
});

const ProjectDeleteCommand = Schema.Struct({
  type: Schema.Literal("project.delete"),
  commandId: CommandId,
  projectId: ProjectId,
  force: Schema.optional(Schema.Boolean),
});

const ThreadCreateCommand = Schema.Struct({
  type: Schema.Literal("thread.create"),
  commandId: CommandId,
  threadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  createdByThreadId: Schema.optionalKey(ThreadId),
  browserProfileThreadId: Schema.optionalKey(ThreadId),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

const ThreadForkCommand = Schema.Struct({
  type: Schema.Literal("thread.fork"),
  commandId: CommandId,
  threadId: ThreadId,
  sourceThreadId: ThreadId,
  title: Schema.optional(TrimmedNonEmptyString),
  /** Causal agent conversation. Omitted for ordinary user-created forks. */
  createdByThreadId: Schema.optionalKey(ThreadId),
  /** Root browser profile to reuse. Kept explicit so nested agent work can
      inherit the ultimate profile instead of creating a fresh partition. */
  browserProfileThreadId: Schema.optionalKey(ThreadId),
  /**
   * Optional target overrides are part of the fork itself so provider session
   * cloning cannot race a follow-up metadata command. Omitted values preserve
   * the normal inherit-from-source behavior used by UI forks.
   */
  modelSelection: Schema.optionalKey(ModelSelection),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  isSideChat: Schema.optionalKey(Schema.Boolean),
  /** Optional UI owner for a side chat forked from another side chat. It may
      only name that source side chat's existing parent, preventing arbitrary
      relationship reassignment while allowing sibling sub-agent creation. */
  sideChatParentThreadId: Schema.optionalKey(ThreadId),
  createdAt: IsoDateTime,
});

const ThreadDeleteCommand = Schema.Struct({
  type: Schema.Literal("thread.delete"),
  commandId: CommandId,
  threadId: ThreadId,
  /** Retention deletes must still be archived before this cutoff when dispatched. */
  archivedBefore: Schema.optionalKey(IsoDateTime),
  /** Bulk cleanup may only delete the archive revision visible at this sequence. */
  archiveSnapshotSequence: Schema.optionalKey(NonNegativeInt),
  /** History cleanup may delete only a chat whose reviewed revision is still idle. */
  historyCleanup: Schema.optionalKey(
    Schema.Struct({ cutoff: IsoDateTime, snapshotSequence: NonNegativeInt }),
  ),
});

const ThreadArchiveCommand = Schema.Struct({
  type: Schema.Literal("thread.archive"),
  commandId: CommandId,
  threadId: ThreadId,
});

const ThreadUnarchiveCommand = Schema.Struct({
  type: Schema.Literal("thread.unarchive"),
  commandId: CommandId,
  threadId: ThreadId,
});

const ThreadSettleCommand = Schema.Struct({
  type: Schema.Literal("thread.settle"),
  commandId: CommandId,
  threadId: ThreadId,
});

const ThreadUnsettleCommand = Schema.Struct({
  type: Schema.Literal("thread.unsettle"),
  commandId: CommandId,
  threadId: ThreadId,
  // Commands only carry "user": activity un-settles are decided server-side
  // (the decider emits thread.unsettled(reason: "activity") events directly,
  // never through this command), so a client cannot forge the neutral reset.
  reason: Schema.Literal("user"),
});

const ThreadSnoozeCommand = Schema.Struct({
  type: Schema.Literal("thread.snooze"),
  commandId: CommandId,
  threadId: ThreadId,
  // The wake time. Event-based wake conditions (PR merged, review posted)
  // will arrive as an optional condition field alongside this; time-based
  // snooze is just the first kind of condition.
  snoozedUntil: IsoDateTime,
});

const ThreadUnsnoozeCommand = Schema.Struct({
  type: Schema.Literal("thread.unsnooze"),
  commandId: CommandId,
  threadId: ThreadId,
  // Commands only carry "user": activity wakes are decided server-side (the
  // decider emits thread.unsnoozed(reason: "activity") directly), and timer
  // wakes need no event at all — clients derive visibility from snoozedUntil,
  // so a passed wake time simply stops classifying as snoozed.
  reason: Schema.Literal("user"),
});

const ThreadMetaUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.meta.update"),
  commandId: CommandId,
  threadId: ThreadId,
  title: Schema.optional(TrimmedNonEmptyString),
  isSideChat: Schema.optionalKey(Schema.Boolean),
  modelSelection: Schema.optional(ModelSelection),
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  expectedBranch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});

const ThreadRuntimeModeSetCommand = Schema.Struct({
  type: Schema.Literal("thread.runtime-mode.set"),
  commandId: CommandId,
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
  createdAt: IsoDateTime,
});

const ThreadInteractionModeSetCommand = Schema.Struct({
  type: Schema.Literal("thread.interaction-mode.set"),
  commandId: CommandId,
  threadId: ThreadId,
  interactionMode: ProviderInteractionMode,
  createdAt: IsoDateTime,
});

const ThreadTurnStartBootstrapCreateThread = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

const ThreadTurnStartBootstrapPrepareWorktree = Schema.Struct({
  projectCwd: TrimmedNonEmptyString,
  baseBranch: TrimmedNonEmptyString,
  branch: Schema.optional(TrimmedNonEmptyString),
  startFromOrigin: Schema.optional(Schema.Boolean),
});

const ThreadTurnStartBootstrap = Schema.Struct({
  createThread: Schema.optional(ThreadTurnStartBootstrapCreateThread),
  prepareWorktree: Schema.optional(ThreadTurnStartBootstrapPrepareWorktree),
  runSetupScript: Schema.optional(Schema.Boolean),
});

export type ThreadTurnStartBootstrap = typeof ThreadTurnStartBootstrap.Type;

export const ThreadTurnStartCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.start"),
  commandId: CommandId,
  threadId: ThreadId,
  /** Server-owned resumes may only continue the exact intent and session observed. */
  expectedResumeSource: Schema.optional(
    Schema.Struct({
      turnId: TurnId,
      latestUserMessageId: Schema.NullOr(MessageId),
      sessionUpdatedAt: IsoDateTime,
    }),
  ),
  /**
   * Starts only while this is still the chat's running turn. A chat whose turn
   * ended, or moved on to another turn, refuses the command: a model move
   * meant for work in progress must never restart a chat that has since stopped.
   */
  expectedActiveTurnId: Schema.optional(TurnId),
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    inputOrigin: Schema.optional(OrchestrationMessageInputOrigin),
    senderThreadId: Schema.optional(ThreadId),
    senderThreadTitle: Schema.optional(Schema.String),
    delegationId: Schema.optional(VmAgentDelegationId),
    attachments: Schema.Array(ChatAttachment),
  }),
  modelSelection: Schema.optional(ModelSelection),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  bootstrap: Schema.optional(ThreadTurnStartBootstrap),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  createdAt: IsoDateTime,
});

const ClientThreadTurnStartCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.start"),
  commandId: CommandId,
  threadId: ThreadId,
  /**
   * Starts only while this is still the chat's running turn. A chat whose turn
   * ended, or moved on to another turn, refuses the command: a model move
   * meant for work in progress must never restart a chat that has since stopped.
   */
  expectedActiveTurnId: Schema.optional(TurnId),
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    inputOrigin: Schema.optional(OrchestrationMessageInputOrigin),
    attachments: Schema.Array(UploadChatAttachment),
  }),
  modelSelection: Schema.optional(ModelSelection),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  bootstrap: Schema.optional(ThreadTurnStartBootstrap),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  createdAt: IsoDateTime,
});

const ThreadQueuedMessageRemoveCommand = Schema.Struct({
  type: Schema.Literal("thread.queued-message.remove"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  createdAt: IsoDateTime,
});

/**
 * Deletes one message for good: from the chat, Solla's history, and the
 * provider transcripts on this computer. Refused while the chat is working.
 */
const ThreadMessageEraseCommand = Schema.Struct({
  type: Schema.Literal("thread.message.erase"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  createdAt: IsoDateTime,
});

/**
 * Send one queued message immediately, ahead of whatever the thread is doing.
 *
 * Deliberately one command rather than "interrupt, then send". Stop cancels
 * every undelivered queued message on the thread it ends
 * (`settleUndeliveredQueuedDeliveries` under `user-stop`), so a client that
 * issued those two commands in sequence destroyed the very message it was
 * trying to push through — and a message a previous Stop already parked has
 * no live obligation for a plain re-send to drive. Both halves have to happen
 * under one per-thread lane, which is what this command buys.
 */
const ThreadQueuedMessageSendNowCommand = Schema.Struct({
  type: Schema.Literal("thread.queued-message.send-now"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  createdAt: IsoDateTime,
});

const ThreadTurnInterruptCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.interrupt"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadQueuedTurnPromoteCommand = Schema.Struct({
  type: Schema.Literal("thread.queued-turn.promote"),
  commandId: CommandId,
  threadId: ThreadId,
  messageIds: Schema.optional(Schema.Array(MessageId)),
  createdAt: IsoDateTime,
});

/**
 * Stop one background task or sub-agent the provider started, by task id.
 *
 * Deliberately separate from `thread.turn.interrupt`: interrupting cancels the
 * whole turn, while this kills a single runaway task and leaves the turn alive.
 * Before this existed the task panel's only control hid the row, so a task the
 * user wanted dead kept running with no way to reach it.
 */
const ThreadTaskStopCommand = Schema.Struct({
  type: Schema.Literal("thread.task.stop"),
  commandId: CommandId,
  threadId: ThreadId,
  taskId: RuntimeTaskId,
  createdAt: IsoDateTime,
});

const ThreadApprovalRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.approval.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  decision: ProviderApprovalDecision,
  createdAt: IsoDateTime,
});

const ThreadUserInputRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.user-input.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  answers: ProviderUserInputAnswers,
  createdAt: IsoDateTime,
});

const ThreadCheckpointRevertCommand = Schema.Struct({
  type: Schema.Literal("thread.checkpoint.revert"),
  commandId: CommandId,
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  createdAt: IsoDateTime,
});

const ThreadSessionStopCommand = Schema.Struct({
  type: Schema.Literal("thread.session.stop"),
  commandId: CommandId,
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

/**
 * Re-derive the plan's step list from the conversation so far.
 *
 * Deliberately its own command rather than a turn: the refresh reads the thread
 * and rewrites the task list without sending anything into the chat, so it can
 * run while a turn is in flight and leaves no message behind.
 */
const ThreadPlanRefreshCommand = Schema.Struct({
  type: Schema.Literal("thread.plan.refresh"),
  commandId: CommandId,
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

/**
 * Close a proposed plan without implementing it, so the thread stops waiting
 * on it. This is how a person sets a plan aside without answering it, even in
 * a thread that can no longer take messages. Sends nothing to the agent.
 */
const ThreadProposedPlanCloseCommand = Schema.Struct({
  type: Schema.Literal("thread.proposed-plan.close"),
  commandId: CommandId,
  threadId: ThreadId,
  planId: OrchestrationProposedPlanId,
  createdAt: IsoDateTime,
});

/**
 * Undo a close. The plan waits again only while it is still the thread's
 * newest plan; an older one reopens as superseded history.
 */
const ThreadProposedPlanReopenCommand = Schema.Struct({
  type: Schema.Literal("thread.proposed-plan.reopen"),
  commandId: CommandId,
  threadId: ThreadId,
  planId: OrchestrationProposedPlanId,
  createdAt: IsoDateTime,
});

/**
 * Record spoken orchestrator conversation into the thread's message history.
 *
 * Deliberately NOT a turn: the voice model already answered aloud, so nothing
 * may reach a provider or create work obligations. The decider re-emits these
 * as plain `thread.message-sent` events with `turnId: null` — every
 * turn-sensitive consumer (turn settling, the agent continuation gate) already
 * guards on a non-null turn id, so the entries land as history and nothing else.
 */
const ThreadVoiceTranscriptRecordCommand = Schema.Struct({
  type: Schema.Literal("thread.voice-transcript.record"),
  commandId: CommandId,
  threadId: ThreadId,
  entries: Schema.Array(
    Schema.Struct({
      messageId: MessageId,
      role: Schema.Literals(["user", "assistant"]),
      text: TrimmedNonEmptyString,
    }),
  ).check(Schema.isMinLength(1)),
  createdAt: IsoDateTime,
});
export type ThreadVoiceTranscriptRecordCommand = typeof ThreadVoiceTranscriptRecordCommand.Type;

const DispatchableClientOrchestrationCommand = Schema.Union([
  ProjectCreateCommand,
  ProjectMetaUpdateCommand,
  ProjectDeleteCommand,
  ThreadCreateCommand,
  ThreadForkCommand,
  ThreadDeleteCommand,
  ThreadArchiveCommand,
  ThreadUnarchiveCommand,
  ThreadSettleCommand,
  ThreadUnsettleCommand,
  ThreadSnoozeCommand,
  ThreadUnsnoozeCommand,
  ThreadMetaUpdateCommand,
  ThreadRuntimeModeSetCommand,
  ThreadInteractionModeSetCommand,
  ThreadTurnStartCommand,
  ThreadTurnInterruptCommand,
  ThreadQueuedTurnPromoteCommand,
  ThreadQueuedMessageRemoveCommand,
  ThreadMessageEraseCommand,
  ThreadQueuedMessageSendNowCommand,
  ThreadTaskStopCommand,
  ThreadApprovalRespondCommand,
  ThreadUserInputRespondCommand,
  ThreadCheckpointRevertCommand,
  ThreadSessionStopCommand,
  ThreadPlanRefreshCommand,
  ThreadProposedPlanCloseCommand,
  ThreadProposedPlanReopenCommand,
  ThreadVoiceTranscriptRecordCommand,
]);
export type DispatchableClientOrchestrationCommand =
  typeof DispatchableClientOrchestrationCommand.Type;

export const ClientOrchestrationCommand = Schema.Union([
  ProjectCreateCommand,
  ProjectMetaUpdateCommand,
  ProjectDeleteCommand,
  ThreadCreateCommand,
  ThreadForkCommand,
  ThreadDeleteCommand,
  ThreadArchiveCommand,
  ThreadUnarchiveCommand,
  ThreadSettleCommand,
  ThreadUnsettleCommand,
  ThreadSnoozeCommand,
  ThreadUnsnoozeCommand,
  ThreadMetaUpdateCommand,
  ThreadRuntimeModeSetCommand,
  ThreadInteractionModeSetCommand,
  ClientThreadTurnStartCommand,
  ThreadTurnInterruptCommand,
  ThreadQueuedTurnPromoteCommand,
  ThreadQueuedMessageRemoveCommand,
  ThreadMessageEraseCommand,
  ThreadQueuedMessageSendNowCommand,
  ThreadTaskStopCommand,
  ThreadApprovalRespondCommand,
  ThreadUserInputRespondCommand,
  ThreadCheckpointRevertCommand,
  ThreadSessionStopCommand,
  ThreadPlanRefreshCommand,
  ThreadProposedPlanCloseCommand,
  ThreadProposedPlanReopenCommand,
  ThreadVoiceTranscriptRecordCommand,
]);
export type ClientOrchestrationCommand = typeof ClientOrchestrationCommand.Type;

const ThreadSessionSetCommand = Schema.Struct({
  type: Schema.Literal("thread.session.set"),
  commandId: CommandId,
  threadId: ThreadId,
  session: OrchestrationSession,
  /** Server control actions may only settle the projection they observed. */
  expectedSession: Schema.optional(
    Schema.Struct({
      updatedAt: IsoDateTime,
      activeTurnId: Schema.NullOr(TurnId),
    }),
  ),
  /**
   * Server-owned follow-up that must become durable in the same transaction as
   * the session settlement. This prevents a newly-ready Agent thread from
   * claiming its ordinary continuation in the gap before housekeeping work is
   * queued.
   */
  atomicFollowupTurn: Schema.optional(
    Schema.Struct({
      sourceTurnId: TurnId,
      message: ThreadTurnStartCommand.fields.message,
      modelSelection: Schema.optional(ModelSelection),
    }),
  ),
  createdAt: IsoDateTime,
});

const ThreadMessageAssistantDeltaCommand = Schema.Struct({
  type: Schema.Literal("thread.message.assistant.delta"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  delta: Schema.String,
  textMode: Schema.optional(Schema.Literal("replace")),
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadMessageAssistantCompleteCommand = Schema.Struct({
  historicalReplay: Schema.optional(Schema.Literal(true)),
  type: Schema.Literal("thread.message.assistant.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

/**
 * An agent's answer to one of the person's messages, posted as its own agent
 * message outside any turn (like a voice transcript), so nothing that reads a
 * turn's final reply mistakes it for one.
 */
const ThreadMessageReplyPostCommand = Schema.Struct({
  type: Schema.Literal("thread.message.reply.post"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  text: TrimmedNonEmptyString,
  replyTo: OrchestrationMessageReplyTo,
  createdAt: IsoDateTime,
});
export type ThreadMessageReplyPostCommand = typeof ThreadMessageReplyPostCommand.Type;

const ThreadProposedPlanUpsertCommand = Schema.Struct({
  type: Schema.Literal("thread.proposed-plan.upsert"),
  commandId: CommandId,
  threadId: ThreadId,
  proposedPlan: OrchestrationProposedPlan,
  createdAt: IsoDateTime,
});

const ThreadTurnDiffCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.diff.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: TurnId,
  completedAt: IsoDateTime,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  assistantMessageId: Schema.optional(MessageId),
  checkpointTurnCount: NonNegativeInt,
  createdAt: IsoDateTime,
});

const ThreadActivityAppendCommand = Schema.Struct({
  type: Schema.Literal("thread.activity.append"),
  commandId: CommandId,
  threadId: ThreadId,
  activity: OrchestrationThreadActivity,
  historicalReplay: Schema.optional(Schema.Literal(true)),
  createdAt: IsoDateTime,
});

const ThreadRevertCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.revert.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  createdAt: IsoDateTime,
});

const InternalOrchestrationCommand = Schema.Union([
  ThreadSessionSetCommand,
  ThreadMessageAssistantDeltaCommand,
  ThreadMessageAssistantCompleteCommand,
  ThreadMessageReplyPostCommand,
  ThreadProposedPlanUpsertCommand,
  ThreadTurnDiffCompleteCommand,
  ThreadActivityAppendCommand,
  ThreadRevertCompleteCommand,
]);
export type InternalOrchestrationCommand = typeof InternalOrchestrationCommand.Type;

export const OrchestrationCommand = Schema.Union([
  DispatchableClientOrchestrationCommand,
  InternalOrchestrationCommand,
]);
export type OrchestrationCommand = typeof OrchestrationCommand.Type;

export const OrchestrationEventType = Schema.Literals([
  "project.created",
  "project.meta-updated",
  "project.deleted",
  "thread.created",
  "thread.forked",
  "thread.deleted",
  "thread.archived",
  "thread.unarchived",
  "thread.settled",
  "thread.unsettled",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.meta-updated",
  "thread.runtime-mode-set",
  "thread.interaction-mode-set",
  "thread.message-sent",
  "thread.turn-start-requested",
  "thread.turn-interrupt-requested",
  "thread.queued-turn-promote-requested",
  "thread.queued-message-send-now-requested",
  "thread.task-stop-requested",
  "thread.approval-response-requested",
  "thread.user-input-response-requested",
  "thread.checkpoint-revert-requested",
  "thread.reverted",
  "thread.session-stop-requested",
  "thread.plan-refresh-requested",
  "thread.session-set",
  "thread.proposed-plan-upserted",
  "thread.turn-diff-completed",
  "thread.activity-appended",
]);
export type OrchestrationEventType = typeof OrchestrationEventType.Type;

export const OrchestrationAggregateKind = Schema.Literals(["project", "thread"]);
export type OrchestrationAggregateKind = typeof OrchestrationAggregateKind.Type;
export const OrchestrationActorKind = Schema.Literals(["client", "server", "provider"]);

export const ProjectCreatedPayload = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  scripts: Schema.Array(ProjectScript),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ProjectMetaUpdatedPayload = Schema.Struct({
  projectId: ProjectId,
  title: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
  updatedAt: IsoDateTime,
});

export const ProjectDeletedPayload = Schema.Struct({
  projectId: ProjectId,
  deletedAt: IsoDateTime,
});

export const ThreadCreatedPayload = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  createdByThreadId: Schema.optionalKey(ThreadId),
  browserProfileThreadId: Schema.optionalKey(ThreadId),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadForkedPayload = Schema.Struct({
  threadId: ThreadId,
  sourceThreadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  createdByThreadId: Schema.optionalKey(ThreadId),
  browserProfileThreadId: Schema.optionalKey(ThreadId),
  isSideChat: Schema.optionalKey(Schema.Boolean),
  sideChatParentThreadId: Schema.optionalKey(ThreadId),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadDeletedPayload = Schema.Struct({
  threadId: ThreadId,
  deletedAt: IsoDateTime,
});

export const ThreadArchivedPayload = Schema.Struct({
  threadId: ThreadId,
  archivedAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedWithParentThreadId: Schema.optionalKey(ThreadId),
});

export const ThreadUnarchivedPayload = Schema.Struct({
  threadId: ThreadId,
  updatedAt: IsoDateTime,
});

export const ThreadSettledPayload = Schema.Struct({
  threadId: ThreadId,
  settledAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadUnsettledPayload = Schema.Struct({
  threadId: ThreadId,
  reason: Schema.Literals(["user", "activity"]),
  updatedAt: IsoDateTime,
});

export const ThreadSnoozedPayload = Schema.Struct({
  threadId: ThreadId,
  snoozedUntil: IsoDateTime,
  snoozedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadUnsnoozedPayload = Schema.Struct({
  threadId: ThreadId,
  // user: explicit "wake now". activity: real work arrived (user message /
  // session coming alive) and the decider cleared the snooze — mirrors
  // thread.unsettled's activity resets. Timer wakes emit no event: clients
  // derive them from snoozedUntil passing.
  reason: Schema.Literals(["user", "activity"]),
  updatedAt: IsoDateTime,
});

export const ThreadMetaUpdatedPayload = Schema.Struct({
  threadId: ThreadId,
  title: Schema.optional(TrimmedNonEmptyString),
  previousTitles: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  isSideChat: Schema.optionalKey(Schema.Boolean),
  modelSelection: Schema.optional(ModelSelection),
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  updatedAt: IsoDateTime,
});

export const ThreadRuntimeModeSetPayload = Schema.Struct({
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
  updatedAt: IsoDateTime,
});

export const ThreadInteractionModeSetPayload = Schema.Struct({
  threadId: ThreadId,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  updatedAt: IsoDateTime,
});

export const ThreadMessageSentPayload = Schema.Struct({
  historicalReplay: Schema.optional(Schema.Literal(true)),
  threadId: ThreadId,
  messageId: MessageId,
  role: OrchestrationMessageRole,
  text: Schema.String,
  textMode: Schema.optional(Schema.Literal("replace")),
  inputOrigin: Schema.optional(OrchestrationMessageInputOrigin),
  senderThreadId: Schema.optional(ThreadId),
  senderThreadTitle: Schema.optional(Schema.String),
  delegationId: Schema.optional(VmAgentDelegationId),
  voiceTranscript: Schema.optional(Schema.Boolean),
  replyTo: Schema.optional(OrchestrationMessageReplyTo),
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  turnId: Schema.NullOr(TurnId),
  streaming: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadTurnStartRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  modelSelection: Schema.optional(ModelSelection),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  createdAt: IsoDateTime,
});

export const ThreadTurnInterruptRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

export const ThreadQueuedTurnPromoteRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  messageIds: Schema.optional(Schema.Array(MessageId)),
  createdAt: IsoDateTime,
});

export const ThreadQueuedMessageSendNowRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  createdAt: IsoDateTime,
});

export const ThreadTaskStopRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  taskId: RuntimeTaskId,
  createdAt: IsoDateTime,
});

export const ThreadApprovalResponseRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  decision: ProviderApprovalDecision,
  createdAt: IsoDateTime,
});

const ThreadUserInputResponseRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  answers: ProviderUserInputAnswers,
  createdAt: IsoDateTime,
});

export const ThreadCheckpointRevertRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  createdAt: IsoDateTime,
});

export const ThreadRevertedPayload = Schema.Struct({
  threadId: ThreadId,
  turnCount: NonNegativeInt,
});

export const ThreadSessionStopRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

/** Emitted when the user asks for the plan's task list to be re-derived. */
export const ThreadPlanRefreshRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

export const ThreadSessionSetPayload = Schema.Struct({
  threadId: ThreadId,
  session: OrchestrationSession,
});

export const ThreadProposedPlanUpsertedPayload = Schema.Struct({
  threadId: ThreadId,
  proposedPlan: OrchestrationProposedPlan,
});

export const ThreadTurnDiffCompletedPayload = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
});

export const ThreadActivityAppendedPayload = Schema.Struct({
  threadId: ThreadId,
  activity: OrchestrationThreadActivity,
  historicalReplay: Schema.optional(Schema.Literal(true)),
});

export const OrchestrationEventMetadata = Schema.Struct({
  providerTurnId: Schema.optional(TrimmedNonEmptyString),
  providerItemId: Schema.optional(ProviderItemId),
  adapterKey: Schema.optional(TrimmedNonEmptyString),
  requestId: Schema.optional(ApprovalRequestId),
  taskId: Schema.optional(RuntimeTaskId),
  ingestedAt: Schema.optional(IsoDateTime),
});
export type OrchestrationEventMetadata = typeof OrchestrationEventMetadata.Type;

const EventBaseFields = {
  sequence: NonNegativeInt,
  eventId: EventId,
  aggregateKind: OrchestrationAggregateKind,
  aggregateId: Schema.Union([ProjectId, ThreadId]),
  occurredAt: IsoDateTime,
  commandId: Schema.NullOr(CommandId),
  causationEventId: Schema.NullOr(EventId),
  correlationId: Schema.NullOr(CommandId),
  metadata: OrchestrationEventMetadata,
} as const;

export const OrchestrationEvent = Schema.Union([
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.created"),
    payload: ProjectCreatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.meta-updated"),
    payload: ProjectMetaUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.deleted"),
    payload: ProjectDeletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.created"),
    payload: ThreadCreatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.forked"),
    payload: ThreadForkedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.deleted"),
    payload: ThreadDeletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.archived"),
    payload: ThreadArchivedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.unarchived"),
    payload: ThreadUnarchivedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.settled"),
    payload: ThreadSettledPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.unsettled"),
    payload: ThreadUnsettledPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.snoozed"),
    payload: ThreadSnoozedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.unsnoozed"),
    payload: ThreadUnsnoozedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.meta-updated"),
    payload: ThreadMetaUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.runtime-mode-set"),
    payload: ThreadRuntimeModeSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.interaction-mode-set"),
    payload: ThreadInteractionModeSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.message-sent"),
    payload: ThreadMessageSentPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-start-requested"),
    payload: ThreadTurnStartRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-interrupt-requested"),
    payload: ThreadTurnInterruptRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.queued-turn-promote-requested"),
    payload: ThreadQueuedTurnPromoteRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.queued-message-send-now-requested"),
    payload: ThreadQueuedMessageSendNowRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.task-stop-requested"),
    payload: ThreadTaskStopRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.approval-response-requested"),
    payload: ThreadApprovalResponseRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.user-input-response-requested"),
    payload: ThreadUserInputResponseRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.checkpoint-revert-requested"),
    payload: ThreadCheckpointRevertRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.reverted"),
    payload: ThreadRevertedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.session-stop-requested"),
    payload: ThreadSessionStopRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.plan-refresh-requested"),
    payload: ThreadPlanRefreshRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.session-set"),
    payload: ThreadSessionSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.proposed-plan-upserted"),
    payload: ThreadProposedPlanUpsertedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-diff-completed"),
    payload: ThreadTurnDiffCompletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.activity-appended"),
    payload: ThreadActivityAppendedPayload,
  }),
]);
export type OrchestrationEvent = typeof OrchestrationEvent.Type;

export const OrchestrationThreadStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("synchronized"),
  }),
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: OrchestrationThreadDetailSnapshot,
  }),
  OrchestrationResyncRequiredStreamItem,
  Schema.Struct({
    kind: Schema.Literal("event"),
    event: OrchestrationEvent,
  }),
]);
export type OrchestrationThreadStreamItem = typeof OrchestrationThreadStreamItem.Type;

export const OrchestrationCommandReceiptStatus = Schema.Literals(["accepted", "rejected"]);
export type OrchestrationCommandReceiptStatus = typeof OrchestrationCommandReceiptStatus.Type;

export const TurnCountRange = Schema.Struct({
  fromTurnCount: NonNegativeInt,
  toTurnCount: NonNegativeInt,
}).check(
  Schema.makeFilter(
    (input) =>
      input.fromTurnCount <= input.toTurnCount ||
      new SchemaIssue.InvalidValue(Option.some(input.fromTurnCount), {
        message: "fromTurnCount must be less than or equal to toTurnCount",
      }),
    { identifier: "OrchestrationTurnDiffRange" },
  ),
);

export const ThreadTurnDiff = TurnCountRange.mapFields(
  Struct.assign({
    threadId: ThreadId,
    diff: Schema.String,
  }),
  { unsafePreserveChecks: true },
);

export const ProviderSessionRuntimeStatus = Schema.Literals([
  "starting",
  "running",
  "stopped",
  "error",
]);
export type ProviderSessionRuntimeStatus = typeof ProviderSessionRuntimeStatus.Type;

const ProjectionThreadTurnStatus = Schema.Literals([
  "running",
  "completed",
  "interrupted",
  "error",
]);
export type ProjectionThreadTurnStatus = typeof ProjectionThreadTurnStatus.Type;

const ProjectionCheckpointRow = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
});
export type ProjectionCheckpointRow = typeof ProjectionCheckpointRow.Type;

export const ProjectionPendingApprovalStatus = Schema.Literals(["pending", "resolved"]);
export type ProjectionPendingApprovalStatus = typeof ProjectionPendingApprovalStatus.Type;

export const ProjectionPendingApprovalDecision = Schema.NullOr(ProviderApprovalDecision);
export type ProjectionPendingApprovalDecision = typeof ProjectionPendingApprovalDecision.Type;

export const DispatchResult = Schema.Struct({
  sequence: NonNegativeInt,
});
export type DispatchResult = typeof DispatchResult.Type;

export const OrchestrationGetTurnDiffInput = TurnCountRange.mapFields(
  Struct.assign({
    threadId: ThreadId,
    ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
  }),
  { unsafePreserveChecks: true },
);
export type OrchestrationGetTurnDiffInput = typeof OrchestrationGetTurnDiffInput.Type;

export const OrchestrationGetTurnDiffResult = ThreadTurnDiff;
export type OrchestrationGetTurnDiffResult = typeof OrchestrationGetTurnDiffResult.Type;

export const OrchestrationGetFullThreadDiffInput = Schema.Struct({
  threadId: ThreadId,
  toTurnCount: NonNegativeInt,
  ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationGetFullThreadDiffInput = typeof OrchestrationGetFullThreadDiffInput.Type;

export const OrchestrationGetFullThreadDiffResult = ThreadTurnDiff;
export type OrchestrationGetFullThreadDiffResult = typeof OrchestrationGetFullThreadDiffResult.Type;

export const OrchestrationThreadSearchSource = Schema.Literals(["user", "assistant"]);
export type OrchestrationThreadSearchSource = typeof OrchestrationThreadSearchSource.Type;

// The server's SQLite client is synchronous and single-connection. Bound both
// scan input and response size so a search cannot monopolize that connection.
export const OrchestrationSearchThreadsInput = Schema.Struct({
  query: TrimmedString.check(Schema.isMinLength(2), Schema.isMaxLength(200)),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});
export type OrchestrationSearchThreadsInput = typeof OrchestrationSearchThreadsInput.Type;

export const OrchestrationThreadSearchMatch = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  source: OrchestrationThreadSearchSource,
  snippet: Schema.String.check(Schema.isMaxLength(240)),
  messageCreatedAt: Schema.NullOr(IsoDateTime),
  /** Lets a client list a match whose thread is not in its sidebar, such as an archived chat. */
  threadTitle: Schema.optionalKey(Schema.String),
  archived: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationThreadSearchMatch = typeof OrchestrationThreadSearchMatch.Type;

export const OrchestrationSearchThreadsResult = Schema.Struct({
  matches: Schema.Array(OrchestrationThreadSearchMatch),
});
export type OrchestrationSearchThreadsResult = typeof OrchestrationSearchThreadsResult.Type;

/**
 * Tokens consumed by a set of turns, summed from each turn's provider-reported
 * usage. The counts are disjoint: together they are everything the models read
 * and wrote. `reasoningTokens` is the part of `outputTokens` spent reasoning.
 */
export const OrchestrationTokenUsageTotals = Schema.Struct({
  turns: NonNegativeInt,
  inputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheWriteTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
  /** Provider-reported prices: API rates, even when a subscription covers the work. */
  costUsd: Schema.Number,
});
export type OrchestrationTokenUsageTotals = typeof OrchestrationTokenUsageTotals.Type;

/** Whether a metric came directly from provider accounting, estimation, or a mix. */
export const OrchestrationUsageSource = Schema.Literals(["direct", "mixed", "estimated", "none"]);
export type OrchestrationUsageSource = typeof OrchestrationUsageSource.Type;

/** Whether ADE injection counts were measured at dispatch time, estimated from history, or mixed. */
export const OrchestrationAdeInjectionSource = Schema.Literals([
  "measured",
  "mixed",
  "estimated",
  "none",
]);
export type OrchestrationAdeInjectionSource = typeof OrchestrationAdeInjectionSource.Type;

/** App aspect where tokens were spent. Mutually exclusive so shares sum to 100%. */
export const OrchestrationUsageCategoryKey = Schema.Literals([
  "projectChats",
  "sideChats",
  "agents",
  "orchestrator",
  "automated",
]);
export type OrchestrationUsageCategoryKey = typeof OrchestrationUsageCategoryKey.Type;

/**
 * Input tokens spent on Solla's own ADE prompt and session injections.
 * These are a subset of input tokens, not added on top of total usage.
 */
export const OrchestrationAdeInjectionTotals = Schema.Struct({
  sessionPolicies: NonNegativeInt,
  agentAndSideChatContext: NonNegativeInt,
  hostToolsHints: NonNegativeInt,
  automatedPrompts: NonNegativeInt,
  totalTokens: NonNegativeInt,
  source: OrchestrationAdeInjectionSource,
});
export type OrchestrationAdeInjectionTotals = typeof OrchestrationAdeInjectionTotals.Type;

/**
 * Direct provider-reported vs estimated token & cache breakdown.
 * Keeps reported figures cleanly separated from estimates when a provider
 * omits turn usage or cache accounting.
 */
export const OrchestrationCacheUsageBreakdown = Schema.Struct({
  directInputTokens: NonNegativeInt,
  directCachedInputTokens: NonNegativeInt,
  directCacheWriteTokens: NonNegativeInt,
  directOutputTokens: NonNegativeInt,
  estimatedInputTokens: NonNegativeInt,
  estimatedCachedInputTokens: NonNegativeInt,
  estimatedCacheWriteTokens: NonNegativeInt,
  estimatedOutputTokens: NonNegativeInt,
  reportedTurns: NonNegativeInt,
  estimatedTurns: NonNegativeInt,
  source: OrchestrationUsageSource,
});
export type OrchestrationCacheUsageBreakdown = typeof OrchestrationCacheUsageBreakdown.Type;

export const OrchestrationUsageCategoryBreakdown = Schema.Struct({
  category: OrchestrationUsageCategoryKey,
  usage: OrchestrationTokenUsageTotals,
  /** Estimated total tokens from turns that had no provider usage report. */
  estimatedTokens: NonNegativeInt,
});
export type OrchestrationUsageCategoryBreakdown = typeof OrchestrationUsageCategoryBreakdown.Type;

export const OrchestrationProviderUsageAnalytics = Schema.Struct({
  provider: ProviderDriverKind,
  totals: OrchestrationTokenUsageTotals,
  cache: OrchestrationCacheUsageBreakdown,
  adeInjection: OrchestrationAdeInjectionTotals,
  byCategory: Schema.Array(OrchestrationUsageCategoryBreakdown),
});
export type OrchestrationProviderUsageAnalytics = typeof OrchestrationProviderUsageAnalytics.Type;

export const OrchestrationUsageAnalyticsWindow = Schema.Struct({
  totals: OrchestrationTokenUsageTotals,
  cache: OrchestrationCacheUsageBreakdown,
  adeInjection: OrchestrationAdeInjectionTotals,
  byCategory: Schema.Array(OrchestrationUsageCategoryBreakdown),
  /** Per-provider breakdown of totals, cache, ADE injections, and categories. Absent on older environments. */
  byProvider: Schema.optional(Schema.Array(OrchestrationProviderUsageAnalytics)),
});
export type OrchestrationUsageAnalyticsWindow = typeof OrchestrationUsageAnalyticsWindow.Type;

export const OrchestrationUsageAnalytics = Schema.Struct({
  allTime: OrchestrationUsageAnalyticsWindow,
  last30Days: OrchestrationUsageAnalyticsWindow,
});
export type OrchestrationUsageAnalytics = typeof OrchestrationUsageAnalytics.Type;

export const OrchestrationProjectProviderUsage = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  provider: ProviderDriverKind,
  usage: OrchestrationTokenUsageTotals,
});
export type OrchestrationProjectProviderUsage = typeof OrchestrationProjectProviderUsage.Type;

export const OrchestrationProjectDailyTokens = Schema.Struct({
  /** A UTC calendar day, `YYYY-MM-DD`. */
  day: TrimmedNonEmptyString,
  tokens: NonNegativeInt,
});
export type OrchestrationProjectDailyTokens = typeof OrchestrationProjectDailyTokens.Type;

export const OrchestrationProjectThreadStatistics = Schema.Struct({
  threadId: ThreadId,
  title: TrimmedNonEmptyString,
  archived: Schema.Boolean,
  lastActivityAt: IsoDateTime,
  turns: NonNegativeInt,
  /** Conversation history kept in the environment's database. */
  historyBytes: NonNegativeInt,
  /** Attachments and artifacts kept on the environment's disk. */
  fileBytes: NonNegativeInt,
  tokens: NonNegativeInt,
});
export type OrchestrationProjectThreadStatistics = typeof OrchestrationProjectThreadStatistics.Type;

export const OrchestrationProjectStorage = Schema.Struct({
  historyBytes: NonNegativeInt,
  attachmentBytes: NonNegativeInt,
  artifactBytes: NonNegativeInt,
  /** Threads working in a git worktree of their own. Their checkouts are not measured. */
  worktrees: NonNegativeInt,
});
export type OrchestrationProjectStorage = typeof OrchestrationProjectStorage.Type;

/** What one project holds and has used, for Settings → Projects. Deleted threads are left out. */
export const OrchestrationProjectStatistics = Schema.Struct({
  projectId: ProjectId,
  activeThreads: NonNegativeInt,
  archivedThreads: NonNegativeInt,
  turns: NonNegativeInt,
  messages: NonNegativeInt,
  lastActivityAt: Schema.NullOr(IsoDateTime),
  storage: OrchestrationProjectStorage,
  tokens: Schema.Struct({
    allTime: OrchestrationTokenUsageTotals,
    last30Days: OrchestrationTokenUsageTotals,
    /** Days of the last 30 with any usage, oldest first. */
    daily: Schema.Array(OrchestrationProjectDailyTokens),
    byProvider: Schema.Array(OrchestrationProjectProviderUsage),
  }),
  /** The largest live threads, at most 50; the counts above cover every one. */
  threads: Schema.Array(OrchestrationProjectThreadStatistics),
  /** Per-project category, cache, and ADE injection analytics. Absent on older environments. */
  analytics: Schema.optional(OrchestrationUsageAnalytics),
});
export type OrchestrationProjectStatistics = typeof OrchestrationProjectStatistics.Type;

/** One agent's share of the reserved Agents project: its main chat and its side chats. */
export const OrchestrationAgentStatistics = Schema.Struct({
  /** The agent's main chat, which names it across statistics and folder sizes. */
  threadId: ThreadId,
  name: TrimmedNonEmptyString,
  activeThreads: NonNegativeInt,
  archivedThreads: NonNegativeInt,
  lastActivityAt: Schema.NullOr(IsoDateTime),
  storage: OrchestrationProjectStorage,
  tokensLast30Days: OrchestrationTokenUsageTotals,
  /** All-time token totals for this agent. Absent on older environments. */
  tokensAllTime: Schema.optional(OrchestrationTokenUsageTotals),
  /** Per-agent category, cache, provider, and ADE analytics. Absent on older environments. */
  analytics: Schema.optional(OrchestrationUsageAnalytics),
});
export type OrchestrationAgentStatistics = typeof OrchestrationAgentStatistics.Type;

/**
 * Settings → Archive cleanup. The server deletes every chat archived at or
 * before `archivedBefore` — the newest archive time the person was shown — so
 * a chat archived after they looked is left alone.
 */
/**
 * Resumes paused chats one at a time, each only once the last has produced
 * output, and stops if the provider refuses again.
 */
export const OrchestrationResumePausedThreadsInput = Schema.Struct({
  threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(200)),
  /** Moves each chat here first: the account the person just switched to. */
  modelSelection: Schema.optional(ModelSelection),
  /** A chat already resuming: the others wait for its first output. */
  afterThreadId: Schema.optional(ThreadId),
});
export type OrchestrationResumePausedThreadsInput =
  typeof OrchestrationResumePausedThreadsInput.Type;

export const OrchestrationResumePausedThreadsResult = Schema.Struct({
  queued: NonNegativeInt,
});

export const OrchestrationStopResumingThreadsResult = Schema.Struct({
  /** Whether a run was going. Chats it had not reached stay paused. */
  stopped: Schema.Boolean,
});

export const ARCHIVED_THREAD_DELETE_BATCH_SIZE = 256;
export const OrchestrationDeleteArchivedThreadsInput = Schema.Union([
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(ARCHIVED_THREAD_DELETE_BATCH_SIZE)),
  }),
  Schema.Struct({ archivedBefore: IsoDateTime }),
]);
export type OrchestrationDeleteArchivedThreadsInput =
  typeof OrchestrationDeleteArchivedThreadsInput.Type;

export const OrchestrationDeleteArchivedThreadsResult = Schema.Struct({
  deleted: NonNegativeInt,
  /** Chats the server refused, such as one unarchived or already removed meanwhile. */
  skipped: NonNegativeInt,
});
export type OrchestrationDeleteArchivedThreadsResult =
  typeof OrchestrationDeleteArchivedThreadsResult.Type;

export const OrchestrationGetProjectStatisticsInput = Schema.Struct({});
export type OrchestrationGetProjectStatisticsInput =
  typeof OrchestrationGetProjectStatisticsInput.Type;

export const OrchestrationGetProjectStatisticsResult = Schema.Struct({
  generatedAt: IsoDateTime,
  /** When this environment recorded its first turn's usage; earlier turns are not counted. */
  tokenTrackingSince: Schema.NullOr(IsoDateTime),
  projects: Schema.Array(OrchestrationProjectStatistics),
  /** Absent from environments older than per-agent statistics. */
  agents: Schema.optional(Schema.Array(OrchestrationAgentStatistics)),
  /** Environment-wide category, cache, and ADE injection analytics. Absent on older environments. */
  analytics: Schema.optional(OrchestrationUsageAnalytics),
});
export type OrchestrationGetProjectStatisticsResult =
  typeof OrchestrationGetProjectStatisticsResult.Type;

/**
 * A project folder's size on disk, for Settings → Projects. A large folder
 * takes a while to walk, so it is measured in the background and kept; only
 * the folder's own volume is counted.
 */
export const OrchestrationProjectFolderUsage = Schema.Struct({
  projectId: ProjectId,
  /** Bytes its files take on disk, or null until first measured. */
  bytes: Schema.NullOr(NonNegativeInt),
  measuredAt: Schema.NullOr(IsoDateTime),
  /** A measurement is queued or under way; `bytes` is the last one until it ends. */
  measuring: Schema.Boolean,
  /** Folders inside left out, relative to it, because macOS asks before an app reads them. */
  skippedFolders: Schema.Array(Schema.String),
  /** Folders inside that couldn't be read, so `bytes` counts less than is there. */
  unreadableFolders: NonNegativeInt,
  /** Why it couldn't be measured, such as the folder no longer existing. */
  error: Schema.NullOr(Schema.String),
});
export type OrchestrationProjectFolderUsage = typeof OrchestrationProjectFolderUsage.Type;

/** Every live project's folder, sent again whenever a measurement starts or ends. */
export const OrchestrationProjectFolders = Schema.Struct({
  folders: Schema.Array(OrchestrationProjectFolderUsage),
  /** Each agent's own folder, by its main chat. Absent from older environments. */
  agents: Schema.optional(
    Schema.Array(Schema.Struct({ threadId: ThreadId, folder: OrchestrationProjectFolderUsage })),
  ),
});
export type OrchestrationProjectFolders = typeof OrchestrationProjectFolders.Type;

export const OrchestrationMeasureProjectFoldersInput = Schema.Struct({
  /** Measure these projects' folders again now, even if they were measured recently. */
  projectIds: Schema.Array(ProjectId).check(Schema.isMaxLength(1_000)),
});
export type OrchestrationMeasureProjectFoldersInput =
  typeof OrchestrationMeasureProjectFoldersInput.Type;

export const OrchestrationRpcSchemas = {
  dispatchCommand: {
    input: ClientOrchestrationCommand,
    output: DispatchResult,
  },
  getTurnDiff: {
    input: OrchestrationGetTurnDiffInput,
    output: OrchestrationGetTurnDiffResult,
  },
  getFullThreadDiff: {
    input: OrchestrationGetFullThreadDiffInput,
    output: OrchestrationGetFullThreadDiffResult,
  },
  searchThreads: {
    input: OrchestrationSearchThreadsInput,
    output: OrchestrationSearchThreadsResult,
  },
  getProjectStatistics: {
    input: OrchestrationGetProjectStatisticsInput,
    output: OrchestrationGetProjectStatisticsResult,
  },
  getArchivedShellSnapshot: {
    input: Schema.Struct({}),
    output: OrchestrationShellSnapshot,
  },
  deleteArchivedThreads: {
    input: OrchestrationDeleteArchivedThreadsInput,
    output: OrchestrationDeleteArchivedThreadsResult,
  },
  resumePausedThreads: {
    input: OrchestrationResumePausedThreadsInput,
    output: OrchestrationResumePausedThreadsResult,
  },
  stopResumingThreads: {
    input: Schema.Struct({}),
    output: OrchestrationStopResumingThreadsResult,
  },
  subscribeThread: {
    input: OrchestrationSubscribeThreadInput,
    output: OrchestrationThreadStreamItem,
  },
  subscribeShell: {
    input: OrchestrationSubscribeShellInput,
    output: OrchestrationShellStreamItem,
  },
} as const;

export class OrchestrationGetSnapshotError extends Schema.TaggedErrorClass<OrchestrationGetSnapshotError>()(
  "OrchestrationGetSnapshotError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationDispatchCommandError extends Schema.TaggedErrorClass<OrchestrationDispatchCommandError>()(
  "OrchestrationDispatchCommandError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetTurnDiffError extends Schema.TaggedErrorClass<OrchestrationGetTurnDiffError>()(
  "OrchestrationGetTurnDiffError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetFullThreadDiffError extends Schema.TaggedErrorClass<OrchestrationGetFullThreadDiffError>()(
  "OrchestrationGetFullThreadDiffError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationSearchThreadsError extends Schema.TaggedErrorClass<OrchestrationSearchThreadsError>()(
  "OrchestrationSearchThreadsError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetProjectStatisticsError extends Schema.TaggedErrorClass<OrchestrationGetProjectStatisticsError>()(
  "OrchestrationGetProjectStatisticsError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
