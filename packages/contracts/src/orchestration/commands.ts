import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ApprovalRequestId,
  CheckpointRef,
  CommandId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  RuntimeTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnId,
} from "../baseSchemas.ts";
import { VmAgentDelegationId } from "../vm.ts";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  ModelSelection,
  OrchestrationCheckpointFile,
  OrchestrationCheckpointStatus,
  OrchestrationMessageInputOrigin,
  OrchestrationMessageReplyTo,
  OrchestrationProposedPlan,
  OrchestrationSession,
  OrchestrationThreadActivity,
  ProjectScript,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderUserInputAnswers,
  RuntimeMode,
} from "./model.ts";
import {
  ChatAttachment,
  OrchestrationProposedPlanId,
  SourceProposedPlanReference,
  UploadChatAttachmentSchema,
} from "./shared.ts";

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
  isSideChat: Schema.optionalKey(Schema.Boolean),
  sideChatParentThreadId: Schema.optionalKey(ThreadId),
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

export const ScheduledSideChatCleanupPrecondition = Schema.Struct({
  expectedParentThreadId: ThreadId,
  expectedCompletedTurnId: TurnId,
  expectedCompletedAt: IsoDateTime,
  expectedUpdatedAt: IsoDateTime,
});
export type ScheduledSideChatCleanupPrecondition = typeof ScheduledSideChatCleanupPrecondition.Type;

const ThreadArchiveCommand = Schema.Struct({
  type: Schema.Literal("thread.archive"),
  commandId: CommandId,
  threadId: ThreadId,
  /** Scheduled side-chat cleanup may only archive an unchanged, eligible completed side chat. */
  scheduledSideChatCleanup: Schema.optionalKey(ScheduledSideChatCleanupPrecondition),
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
  pinned: Schema.optionalKey(Schema.Boolean),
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
    attachments: Schema.Array(UploadChatAttachmentSchema),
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
  /**
   * Ends only the running turn: messages still queued in the chat stay queued
   * and send once it is idle. Without it an interrupt is a person's Stop, which
   * parks them until they are sent again.
   */
  keepQueuedMessages: Schema.optional(Schema.Boolean),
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
 * Force a thread waiting for a free provider slot to the front of its waiting
 * queue so it claims the next open slot without interrupting active turns.
 */
const ThreadCapacityQueuePromoteCommand = Schema.Struct({
  type: Schema.Literal("thread.capacity-queue.promote"),
  commandId: CommandId,
  threadId: ThreadId,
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
  /**
   * The person replaces an answer Agent mode already gave. The card is closed,
   * so the answers reach the agent as a new message instead of a tool result.
   */
  changesAutomaticAnswer: Schema.optional(Schema.Boolean),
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
  ThreadCapacityQueuePromoteCommand,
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
  ThreadCapacityQueuePromoteCommand,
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

/**
 * An inline media message posted by an agent via `display_image`, outside any
 * turn (just like `thread.message.reply.post`) so turn-completion consumers do
 * not confuse a mid-turn displayed image with the turn's final reply.
 */
const ThreadMessageAssistantMediaPostCommand = Schema.Struct({
  type: Schema.Literal("thread.message.assistant.media.post"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  text: Schema.String,
  attachments: Schema.Array(ChatAttachment).check(Schema.isMinLength(1)),
  createdAt: IsoDateTime,
});
export type ThreadMessageAssistantMediaPostCommand =
  typeof ThreadMessageAssistantMediaPostCommand.Type;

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
  ThreadMessageAssistantMediaPostCommand,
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
