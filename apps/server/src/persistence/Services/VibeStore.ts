import { Inspection } from "../../vibe/inspection.ts";
import type { VibeActiveComposerLock } from "@t3tools/shared/vibe";
import type { ParsedQuestion } from "../../vibe/questionPolicy.ts";
import type { makeProcessRegistry } from "../../vibe/processRegistry.ts";
import type * as PubSub from "effect/PubSub";
import {
  type ChatImageAttachment,
  type EnvironmentId,
  IsoDateTime,
  type CommandId,
  ModelSelection,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TurnId,
  VibeAttention,
  VibeAutoIntakeFailureKind,
  VibeAutoIntakeRoutedOutcome,
  VibeAutoIntakeRunId,
  VibeAutoIntakeStatus,
  VibeBoard,
  type VibeItemChatLink,
  VibeDeployWorkflowFile,
  VibeItem,
  VibeNote,
  type VibeDeployAttempt,
  type VibeDeployCorrection,
  type VibeDeployDrain,
  VibeDeployPause,
  VibeDeployStopIntent,
  type VibeRestartImpactEntry,
  type VibeDeployAttemptsInput,
  VibeReleaseDeployStatus,
  type VibeReleaseHistoryInput,
  VibeReleaseHistoryEntry,
  type VibeResourceLeaseId,
  type VibeResourceLeaseOrigin,
  type VibeResourceLeaseState,
  type VibeHostResourceConfig,
  type VibeHostResourceName,
  VibeResourceEstimate,
  type VibeResourceUnit,
  VibeReview,
  VibeItemId,
  type VibeItemMergeWaitResolution,
  type VibeItemWaitCriterion,
  type VibeWaitActor,
  VibeActor,
  type VibeMergeAfter,
  VibeMergeGroupId,
  type VibeQuestionRole,
  type VibeItemMergeWaitState,
  type VibeWorktreeRetentionInput,
  type VibeItemStatus,
  VibeReleaseId,
  type VibeWorkspaceKind,
  VibeReviewId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { OpenUserInputRequest } from "../../agentMode/openUserInputRequests.ts";
import type { ProjectionRepositoryError } from "../Errors.ts";
import type { ProjectWorktreeFolders } from "../ProjectWorktreeFolders.ts";

/**
 * A question card a Vibe role asked on an item, with the owner's answer. The
 * server fills it from the card itself, so a waiver is checked against what the
 * owner saw and chose, never against a role's account of it.
 */
export interface VibeOwnerDecisionRecord {
  readonly decisionId: string;
  readonly itemId: VibeItemId;
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly role: VibeQuestionRole;
  /** The recurring item's run the card was asked in. */
  readonly scheduleRun: number;
  readonly questions: ReadonlyArray<ParsedQuestion>;
  /** Digest of each criterion's wording when the card was asked, by criterion ID. */
  readonly criteria: Readonly<Record<string, string>>;
  readonly askedAt: string;
  /** By question ID, without the appended question preference. */
  readonly answers: Readonly<Record<string, string | ReadonlyArray<string>>>;
  readonly answeredAt: string;
  /** The answering event's sequence, so a later instruction can be told from an earlier one. */
  readonly answeredSequence: number;
  /** The owner's own chat message, when a reply rather than the card carried the answer. */
  readonly messageId: MessageId | null;
  /** Criterion IDs whose waiver a later owner instruction took back, and when. */
  readonly reversed: Readonly<Record<string, string>>;
}

/**
 * An item as stored: the client-facing fields plus the loop's own bookkeeping.
 *
 * `promptText` is the next or current prompt for the worker chat and
 * `promptMessageId` the id it was sent under, `null` until it is sent; the
 * scheduler watches the turn that message started, and re-sends the same text
 * under the same id if the turn never starts. `resumeNote` rides along
 * on the next prompt after the person retries a needs-you item.
 */
export const VibeAdvisorReason = Schema.Literals(["start", "stuck"]);
export type VibeAdvisorReason = typeof VibeAdvisorReason.Type;

export const VibeCheckoutSnapshot = Schema.Struct({
  head: Schema.String,
  indexTree: Schema.String,
  worktreeTree: Schema.String,
});
export type VibeCheckoutSnapshot = typeof VibeCheckoutSnapshot.Type;

export const VibeReleaseAudit = Schema.Struct({
  targetBranch: Schema.String,
  targetCommit: Schema.NullOr(Schema.String),
  acknowledgedCheckout: Schema.optionalKey(VibeCheckoutSnapshot),
});

/** What an item remembers about its resets. Never sent to clients. */
export const VibeItemResetState = Schema.Struct({
  /** Resets so far. Gives each fresh checkout its own branch and folder. */
  count: NonNegativeInt,
  /** `promptSeq` at the last reset; while they match, the new chat has had no prompt. */
  promptSeq: NonNegativeInt,
  /** Chats from before the last reset that are not archived yet. */
  archiving: Schema.Array(ThreadId),
});
export type VibeItemResetState = typeof VibeItemResetState.Type;

/** Another ticket's commit that a ticket's branch may contain; see `vibe/mergedWork.ts`. */
export const VibeMergedWork = Schema.Struct({
  itemId: VibeItemId,
  title: Schema.String,
  commit: Schema.String,
  /**
   * `offered`: its Builder was told it may merge the commit. `contained`: the branch has it.
   * `told`: the branch has it, and its card says so.
   */
  state: Schema.Literals(["offered", "contained", "told"]),
});
export type VibeMergedWork = typeof VibeMergedWork.Type;

export const VibeItemRecord = Schema.Struct({
  ...VibeItem.fields,
  /** Written only by `saveItemReset`; `saveItem` never changes it. */
  reset: Schema.optionalKey(VibeItemResetState),
  /** The merge group the item is in. Written only by `setMergeGroup`; see `saveItem`. */
  mergeGroupId: Schema.optionalKey(Schema.NullOr(VibeMergeGroupId)),
  /** Written only by `setMergedWork`; see `saveItem`. */
  mergedWork: Schema.optionalKey(Schema.Array(VibeMergedWork)),
  /**
   * The ticket keeps one criterion per brief line, numbered by position; see `reviewCriteria`.
   * Written only by migration 179; `saveItem` never changes it.
   */
  lineNumberedCriteria: Schema.optionalKey(Schema.Boolean),
  inspection: Schema.optionalKey(Inspection),
  acceptedReleaseId: Schema.optionalKey(Schema.NullOr(VibeReleaseId)),
  /**
   * Checkout fingerprint the owner shipped with Accept as Staged. The release
   * gate treats exactly this checkout (plus Vibe's own release-prep merges) as
   * approved even when it differs from the last passing review.
   */
  ownerAcceptedFingerprint: Schema.optionalKey(Schema.NullOr(Schema.String)),
  releaseTargetBranch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  activeReviewId: Schema.NullOr(Schema.String),
  reviewAcknowledgment: Schema.optionalKey(Schema.NullOr(VibeCheckoutSnapshot)),
  promptSeq: NonNegativeInt,
  promptText: Schema.NullOr(Schema.String),
  promptMessageId: Schema.NullOr(MessageId),
  promptDispatchedAt: Schema.NullOr(IsoDateTime),
  promptAttempts: NonNegativeInt,
  /**
   * How often in a row Vibe told the Builder to carry on after it stopped without handing in.
   * Saved as 0 while the work is handed in, and set to 0 when the owner sends the item on.
   */
  builderNudges: Schema.optionalKey(NonNegativeInt),
  resumeNote: Schema.NullOr(Schema.String),
  submittedAt: Schema.NullOr(IsoDateTime),
  /**
   * The cancelled review a handed-in item resumes at its next pickup, unless the work
   * or instructions changed. Dropped whenever `submittedAt` is cleared.
   */
  resumeReviewId: Schema.optionalKey(Schema.NullOr(VibeReviewId)),
  /**
   * When the brief changed after this hand-in, so a cancelled review of it is not
   * resumed. Dropped whenever `submittedAt` is cleared.
   */
  briefChangedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  /**
   * When a restart cut this item's work short and it could not resume. While it waits
   * for the person, or in the queue after Retry, it goes ahead of work that never
   * started. Dropped once it runs again.
   */
  restartCutAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  /**
   * When priority resource allocation paused this active item back into the queue.
   * Lets the scheduler resume it automatically once capacity is free, even on a
   * Manual dequeue board. Dropped once it leaves the queue or the owner stops, moves,
   * resets, or pauses the board.
   */
  preemptedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  advisorPromptMessageId: Schema.NullOr(MessageId),
  advisorPromptDispatchedAt: Schema.NullOr(IsoDateTime),
  advisorPromptAttempts: NonNegativeInt,
  advisorReason: Schema.NullOr(VibeAdvisorReason),
  releasePromptMessageId: Schema.NullOr(MessageId),
  releasePromptDispatchedAt: Schema.NullOr(IsoDateTime),
  releasePromptAttempts: NonNegativeInt,
  releaseAudit: Schema.optionalKey(Schema.NullOr(VibeReleaseAudit)),
  releaseWorkspaceFingerprint: Schema.NullOr(Schema.String),
  releaseNudgedAt: Schema.NullOr(IsoDateTime),
  releaseConflictFiles: Schema.Array(Schema.String),
});
export type VibeItemRecord = typeof VibeItemRecord.Type;

/**
 * The combined state of a merge group: the target branch with every member merged in, checked
 * out in a folder of its own. It is what the release check looks at and what lands.
 */
export const VibeMergeGroupCandidate = Schema.Struct({
  /** The member whose merge step and release chat carry the group. */
  leadItemId: VibeItemId,
  repositoryRoot: Schema.String,
  checkout: Schema.String,
  targetBranch: Schema.String,
  targetCommit: Schema.String,
  commit: Schema.String,
  /** What each member contributed, in merge order. A member that changed makes it out of date. */
  members: Schema.Array(
    Schema.Struct({
      itemId: VibeItemId,
      commit: Schema.String,
      fingerprint: Schema.String,
    }),
  ),
  /**
   * Set right before the target branch moves to `commit` and cleared by recording the outcome.
   * After a crash in between, whether the branch has `commit` says if every member landed or none.
   */
  landingAt: Schema.optionalKey(IsoDateTime),
});
export type VibeMergeGroupCandidate = typeof VibeMergeGroupCandidate.Type;

export const VibeMergeGroupRecord = Schema.Struct({
  groupId: VibeMergeGroupId,
  projectId: ProjectId,
  reason: Schema.NullOr(Schema.String),
  setBy: Schema.NullOr(VibeActor),
  setAt: IsoDateTime,
  candidate: Schema.NullOr(VibeMergeGroupCandidate),
});
export type VibeMergeGroupRecord = typeof VibeMergeGroupRecord.Type;

export interface DeletedWorktree {
  readonly keepWorktree?: boolean;
  /** Left by a reset: the item still exists and works in another checkout. */
  readonly reset?: boolean;
  readonly projectId: ProjectId;
  readonly itemId: VibeItemId;
  readonly repositoryRoot: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly checkoutId: string;
}

/** An item's worktree while no agent works in it. */
export interface ParkedWorktree {
  readonly projectId: ProjectId;
  readonly itemId: VibeItemId;
  readonly title: string;
  readonly worktreePath: string;
  readonly updatedAt: string;
  /** The item is Done. */
  readonly finished: boolean;
  readonly completedAt: string | null;
  /** A failed deploy waits for this item, whatever became of the item itself. */
  readonly deployHeld: boolean;
  readonly keepWorktree: boolean;
}

/** A hidden Git ref holding work that a reset removed from an item's checkout. */
export interface VibeSavedWork {
  readonly ref: string;
  readonly itemId: VibeItemId;
  readonly repositoryRoot: string;
  readonly commit: string;
}

/**
 * A review as stored. `workspaceFingerprint` is the item checkout's state when
 * the review started; a different one when it ends means the reviewer edited
 * files it was only meant to read.
 */
export const VibeReviewRecord = Schema.Struct({
  ...VibeReview.fields,
  workspaceFingerprint: Schema.NullOr(Schema.String),
  promptMessageId: MessageId,
  promptDispatchedAt: Schema.NullOr(IsoDateTime),
  promptAttempts: NonNegativeInt,
  nudgedAt: Schema.NullOr(IsoDateTime),
  /** When the grades were saved; null for rounds graded before this was recorded. */
  gradedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  /**
   * When the item moved on although a question this Reviewer asked after
   * grading was still open. Its chat then only finishes that conversation:
   * later rounds use another one. Written by `leaveReviewQuestionOpen` alone.
   */
  questionLeftOpenAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
});
export type VibeReviewRecord = typeof VibeReviewRecord.Type;

export const VibeWorkspaceSettings = Schema.Struct({
  deployIdentity: Schema.optionalKey(Schema.NullOr(Schema.String)),
  targetBranch: VibeBoard.fields.targetBranch,
  deployRequiredResources: VibeBoard.fields.deployRequiredResources,
  deployQueuePolicy: VibeBoard.fields.deployQueuePolicy,
  autoDeploySettleMinutes: VibeBoard.fields.autoDeploySettleMinutes,
  preInstallDrainMinutes: VibeBoard.fields.preInstallDrainMinutes,
  deployAlsoInstallsOn: VibeBoard.fields.deployAlsoInstallsOn,
  deployMode: VibeBoard.fields.deployMode,
  deployWorkflowFiles: VibeBoard.fields.deployWorkflowFiles,
  deployPrompt: VibeBoard.fields.deployPrompt,
  deployModelSelection: VibeBoard.fields.deployModelSelection,
  fastDeploy: VibeBoard.fields.fastDeploy,
});
export type VibeWorkspaceSettings = typeof VibeWorkspaceSettings.Type;
export type VibeStoredBoard = VibeBoard & {
  /** Earlier `worktreesDir` values that may still hold worktrees to clean up. Server only. */
  readonly formerWorktreesDirs?: ReadonlyArray<string>;
  readonly scopedSettings?: boolean;
  readonly steeringThreadId?: ThreadId | null;
  readonly steeringStartedAt?: IsoDateTime | null;
  readonly steeringPromptSummary?: string | null;
  readonly steeringActive?: boolean;
};

export interface VibeBoardSteeringUpdate {
  readonly projectId: ProjectId;
  readonly steeringThreadId: ThreadId | null;
  readonly steeringStartedAt: IsoDateTime | null;
  readonly steeringPromptSummary: string | null;
  readonly steeringActive: boolean;
  readonly updatedAt: IsoDateTime;
}

export const VibeDeployExecution = Schema.Struct({
  resourceProjectName: Schema.optionalKey(Schema.String),
  carriedReleases: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        releaseId: VibeReleaseId,
        label: Schema.String.check(Schema.isMaxLength(160)),
      }),
    ).check(Schema.isMaxLength(20)),
  ),
  deployRequiredResources: VibeBoard.fields.deployRequiredResources,
  deployQueuePolicy: VibeBoard.fields.deployQueuePolicy,
  autoDeploySettleMinutes: VibeBoard.fields.autoDeploySettleMinutes,
  identity: Schema.String,
  workflowFiles: Schema.Array(VibeDeployWorkflowFile),
  customPrompt: Schema.NullOr(Schema.String),
  modelSelection: ModelSelection,
  /** Snapshot of the directory's fast-deploy setting when the deploy was approved. */
  fastDeploy: Schema.optionalKey(Schema.Boolean),
  /**
   * The recovery item whose landed fix queued this deploy. If it fails too, that item goes
   * to the owner instead of starting another automatic recovery.
   */
  recoveryItemId: Schema.optionalKey(VibeItemId),
});
export const VibeDeployReservation = Schema.Struct({
  releaseId: VibeReleaseId,
  projectId: ProjectId,
  projectName: Schema.String,
  releaseVersion: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(ThreadId),
  state: Schema.Literals(["held", "waiting"]),
  requestedAt: IsoDateTime,
  grantedAt: Schema.NullOr(IsoDateTime),
  resources: Schema.fromJsonString(Schema.Array(VibeResourceEstimate)),
});
export type VibeDeployReservation = typeof VibeDeployReservation.Type;

export type VibeDeployExecution = typeof VibeDeployExecution.Type;

export const VibeStoredDeployStatus = Schema.Union([
  VibeReleaseDeployStatus,
  Schema.Literal("approval-required"),
]);

/** Persisted pause metadata on an active deploy, including scheduler bookkeeping stripped on the wire. */
export const VibeStoredDeployPause = Schema.Struct({
  ...VibeDeployPause.fields,
  turnId: Schema.optionalKey(Schema.NullOr(TurnId)),
  threadModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  boardModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  resumeRequestedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
});
export type VibeStoredDeployPause = typeof VibeStoredDeployPause.Type;

/**
 * Who marked a deploy failed: Solla itself (for example after a crashed turn), the Deploy
 * Agent, or the owner. Only a failure Solla recorded can be corrected by the Deploy Agent.
 */
export const VibeDeployFailureSource = Schema.Literals(["solla", "agent", "owner"]);
export type VibeDeployFailureSource = typeof VibeDeployFailureSource.Type;

/** A deploy attempt that started, from a release's current row or its archive. */
export interface VibeStartedDeployAttempt {
  readonly releaseId: VibeReleaseId;
  readonly deployThreadId: ThreadId | null;
  readonly releaseVersion: string | null;
  readonly workspaceRoot: string | null;
  readonly baseBranch: string | null;
}

/** A release history entry as stored, including Deploy Agent scheduler bookkeeping. */
export const VibeReleaseRecord = Schema.Struct({
  ...VibeReleaseHistoryEntry.fields,
  duplicateOf: Schema.optionalKey(Schema.NullOr(VibeReleaseId)),
  deployStatus: Schema.NullOr(VibeStoredDeployStatus),
  deployPaused: Schema.optionalKey(Schema.NullOr(VibeStoredDeployPause)),
  workspaceIdentity: Schema.optionalKey(Schema.NullOr(Schema.String)),
  deployExecution: Schema.optionalKey(Schema.NullOr(VibeDeployExecution)),
  deployPromptMessageId: Schema.NullOr(MessageId),
  deployPromptDispatchedAt: Schema.NullOr(IsoDateTime),
  deployPromptAttempts: NonNegativeInt,
  deployNudgedAt: Schema.NullOr(IsoDateTime),
  /** How often this attempt's chat was resumed after one of its turns crashed. */
  deployCrashResumes: Schema.optionalKey(NonNegativeInt),
  /** When the last of those resumes was claimed. */
  deployCrashResumedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  deployStopIntent: Schema.optionalKey(Schema.NullOr(VibeDeployStopIntent)),
  deployStopRecordedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  deployReconcileToken: Schema.optionalKey(Schema.NullOr(Schema.String)),
  deployReconciledAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  /** Merged repair commit recorded when a manual-deploy recovery cleared this failure. */
  deployFailureRepairedCommit: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Absent on failures recorded before Vibe kept their source. */
  deployFailureSource: Schema.optionalKey(Schema.NullOr(VibeDeployFailureSource)),
});
export type VibeReleaseRecord = typeof VibeReleaseRecord.Type;

/** A provider turn, or its durable delivery state while there is no turn ID. */
export interface VibePromptTurn {
  readonly blockedReason: string | null;
  readonly deliveryUpdatedAt: string | null;
  readonly turnId: TurnId | null;
  readonly state: string;
  readonly requestedAt: string;
}

export interface VibeAssistantMessage {
  readonly text: string;
  readonly createdAt: string;
}

/** Lifecycle status of a thread ID in the projection/event store. */
export type VibeThreadState = "absent" | "active" | "archived" | "deleted";

export interface VibeStatusCount {
  readonly projectId: ProjectId;
  readonly status: VibeItemStatus;
  readonly workspaceKind: VibeWorkspaceKind | null;
  readonly mergedCommit: string | null;
  /** 1 for items with a merge hold, else 0. */
  readonly mergeAfter: number;
  readonly count: number;
}

export interface VibeReviewCount {
  readonly projectId: ProjectId;
  readonly status: string;
  readonly count: number;
}

export interface VibeActiveTitle {
  readonly projectId: ProjectId;
  readonly title: string;
}

export interface VibeAttentionItemRow {
  readonly projectId: ProjectId;
  readonly itemId: VibeItemId;
  readonly title: string;
  readonly attention: VibeAttention;
  readonly workerThreadId?: ThreadId | null;
  readonly advisorThreadId?: ThreadId | null;
  readonly activeReviewId?: string | null;
  readonly reviewerThreadId?: ThreadId | null;
  readonly releaseThreadId?: ThreadId | null;
}

export interface VibeDeployAlertCandidate {
  readonly attemptOrder: number;
  readonly workspaceRoot: string | null;
  readonly baseBranch: string | null;
  readonly createdAt: IsoDateTime;
  readonly shippedAt: IsoDateTime | null;
  readonly unacknowledged: boolean;
  readonly repaired: boolean;
  readonly projectId: ProjectId;
  readonly releaseId: VibeReleaseId;
  readonly releaseVersion: string | null;
  readonly error: string;
  readonly at: IsoDateTime;
}

export interface VibeImageRow {
  readonly source?: "display_image";
  readonly threadId: ThreadId;
  readonly attachmentId: string;
  readonly title: string | null;
  readonly createdAt: string;
}

export const VIBE_PAUSE_COMMAND_PREFIX = "vibe-pause:";

export interface VibePendingInterrupt {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly commandId: CommandId;
  readonly requestedAt: string | null;
  readonly nextAttemptAt?: string | null;
  readonly attempts?: number;
  readonly failed?: boolean;
}

export interface VibeLatestDeployedRelease {
  readonly releaseId: VibeReleaseId;
  readonly workspaceRoot: string | null;
  readonly baseBranch: string | null;
  readonly releaseVersion: string | null;
  readonly status: "shipped";
  readonly createdAt: string;
  readonly shippedAt: string | null;
  readonly deployStatus: VibeReleaseHistoryEntry["deployStatus"];
  readonly hasSucceededDeploy: true;
}

export type VibeCarryCandidate = Pick<
  VibeReleaseRecord,
  "releaseId" | "workspaceRoot" | "baseBranch" | "createdAt" | "shippedAt" | "landedCommits"
> & {
  readonly releaseVersion: string | null;
};

export interface VibeActiveDeploySummary {
  readonly releaseId: VibeReleaseId;
  readonly workspaceRoot: string | null;
  readonly baseBranch: string | null;
  readonly releaseVersion: string | null;
  readonly status: VibeReleaseHistoryEntry["status"];
  readonly createdAt: string;
  readonly shippedAt: string | null;
  readonly deployStatus: "queued" | "running";
  /** False for a versionless release of items, which Vibe never deploys on its own. */
  readonly deployable: boolean;
}

/** A version in use: a release's own, or the one an item landed under. */
export interface VibeReleaseVersionRow {
  /** Null when the version is read from a landed item. */
  readonly releaseId: VibeReleaseId | null;
  /** The landed item, or null when the version is read from a release. */
  readonly itemId: VibeItemId | null;
  readonly workspaceRoot: string | null;
  readonly baseBranch: string | null;
  readonly releaseVersion: string;
  readonly status: "shipping" | "changes-requested" | "shipped";
  readonly createdAt: string;
  readonly shippedAt: string | null;
}

export interface VibeResourceLeaseRow {
  readonly seq: number;
  readonly leaseId: VibeResourceLeaseId;
  readonly resourceKey: string;
  readonly resourceName: VibeHostResourceName;
  readonly projectId: ProjectId;
  readonly itemId: VibeItemId;
  readonly threadId: ThreadId;
  readonly state: VibeResourceLeaseState;
  readonly origin: VibeResourceLeaseOrigin;
  readonly amount: number;
  readonly unit: VibeResourceUnit;
  readonly processToken: string | null;
  readonly holderEpoch: string | null;
  readonly processObserved: boolean;
  readonly requestedAt: IsoDateTime;
  readonly grantedAt: IsoDateTime | null;
}

/** What a saved wait is for, beside the `targetItem*` fields every row has. */
export interface VibeWaitDetails {
  readonly kind: "item" | "chat" | "time";
  /** The chat a `chat` wait names. `environmentId` is `null` for one on this computer. */
  readonly chat: {
    readonly threadId: ThreadId;
    readonly environmentId: EnvironmentId | null;
    readonly computer: string | null;
  } | null;
  /** When a `time` wait ends. */
  readonly until: IsoDateTime | null;
  /** When the ticket goes to Needs you if nothing ended the wait before. */
  readonly latestAt: IsoDateTime | null;
  /** `null` for a wait saved before this was recorded; a Builder set those. */
  readonly setBy: VibeWaitActor | null;
  readonly criteria: ReadonlyArray<VibeItemWaitCriterion>;
}

/** How a wait ended when `resolution` does not say. `continued`: the owner skipped its checks. */
export type VibeWaitOutcome = "message" | "time" | "ended" | "continued";

/** A row whose `kind` is `chat` or `time` has a placeholder `targetItemId`. */
export interface VibeMergeWaitRow extends VibeWaitDetails {
  readonly seq: number;
  readonly projectId: ProjectId;
  readonly itemId: VibeItemId;
  readonly targetItemId: VibeItemId;
  /** The other ticket's title, the chat's title, or a word for a time. */
  readonly targetItemTitle: string;
  readonly reason: string | null;
  readonly outcome: VibeWaitOutcome | null;
  readonly state: VibeItemMergeWaitState;
  readonly resolution: VibeItemMergeWaitResolution | null;
  readonly mergedCommit: string | null;
  readonly mergedBranch: string | null;
  readonly requestedAt: IsoDateTime;
  readonly readyAt: IsoDateTime | null;
}

/** A message another chat sent a Builder while its ticket waited. */
export interface VibeHeldMessage {
  readonly messageId: MessageId;
  readonly itemId: VibeItemId;
  readonly senderThreadId: ThreadId;
  readonly senderTitle: string | null;
  readonly text: string;
  /** What the ticket was waiting for when the message came, in words. */
  readonly waitedFor: string;
  readonly createdAt: IsoDateTime;
}

export interface VibeHeldMessageRow extends VibeHeldMessage {
  /** The Builder prompt that took it along. */
  readonly carriedBy: MessageId | null;
  /** That prompt reached the chat, so the message has too. */
  readonly delivered: boolean;
}

export interface VibeProcessSessionInfo {
  readonly token: string;
  readonly epoch: string;
  readonly threadId: ThreadId;
  readonly itemId: VibeItemId | null;
  readonly snapshot: string;
  readonly stopping: boolean;
  readonly settled: boolean;
  readonly notice: string | null;
  readonly launcher: string | null;
}

export interface VibeStoreShape {
  readonly runtimeEpoch: string;
  readonly processes?: ReturnType<typeof makeProcessRegistry>;
  readonly getActiveComposerLockForThread?: (
    threadId: ThreadId,
  ) => Effect.Effect<VibeActiveComposerLock | null, ProjectionRepositoryError>;
  readonly listRecentProjectRoots: (
    excludingProjectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<string>, ProjectionRepositoryError>;
  readonly withTransaction: <A, E = ProjectionRepositoryError, R = never>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProjectionRepositoryError, R>;
  readonly listShippingReleases: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<VibeReleaseRecord>, ProjectionRepositoryError>;
  readonly nextQueuedItem: (
    projectId: ProjectId,
    nowIso: string,
  ) => Effect.Effect<Option.Option<VibeItemRecord>, ProjectionRepositoryError>;
  readonly listCapacityItems: () => Effect.Effect<
    ReadonlyArray<VibeItemRecord>,
    ProjectionRepositoryError
  >;
  readonly getBoard: (
    projectId: ProjectId,
  ) => Effect.Effect<Option.Option<VibeStoredBoard>, ProjectionRepositoryError>;
  readonly listBoards: () => Effect.Effect<
    ReadonlyArray<VibeStoredBoard>,
    ProjectionRepositoryError
  >;
  /** Inserts the board, or leaves an existing one untouched. */
  readonly insertBoardIfMissing: (
    board: VibeBoard,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Saves the board. `autoDequeueResumesAt` is dropped unless the board is on Manual dequeue. */
  readonly saveBoard: (board: VibeStoredBoard) => Effect.Effect<void, ProjectionRepositoryError>;
  /**
   * Returns every Manual board whose `autoDequeueResumesAt` has come to Auto-dequeue, and
   * lists their projects. Board status, merge waits and holds stay as they are.
   */
  readonly resumeDueAutoDequeue: (
    now: IsoDateTime,
  ) => Effect.Effect<ReadonlyArray<ProjectId>, ProjectionRepositoryError>;
  readonly updateBoardSteering: (
    input: VibeBoardSteeringUpdate,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly saveScopedBoard: (
    board: VibeStoredBoard,
    settings: ReadonlyMap<string, VibeWorkspaceSettings>,
    disarmDeployRoot?: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly getWorkspaceSettings: (
    projectId: ProjectId,
    root: string,
  ) => Effect.Effect<Option.Option<VibeWorkspaceSettings>, ProjectionRepositoryError>;
  readonly listWorkspaceSettings: (
    projectId: ProjectId,
    roots: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, VibeWorkspaceSettings>, ProjectionRepositoryError>;
  readonly invalidateDeployExecution: (
    threadId: ThreadId,
    detail: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly saveWorkspaceSettings: (
    projectId: ProjectId,
    root: string,
    settings: VibeWorkspaceSettings,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  readonly getItem: (
    itemId: VibeItemId,
  ) => Effect.Effect<Option.Option<VibeItemRecord>, ProjectionRepositoryError>;
  readonly getItemByWorkerThread: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<VibeItemRecord>, ProjectionRepositoryError>;
  /**
   * The undecided merge that claims this Release Agent chat, or else the item saved
   * last of those that still name it. It does not say whose check the chat is running:
   * see `getLatestReleaseCheckItemId`.
   */
  readonly getItemByReleaseThread: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<VibeItemRecord>, ProjectionRepositoryError>;
  /**
   * The item named by the last release prompt sent to a chat. It is read from the chat,
   * so it holds after that item is cancelled, requeued or deleted.
   */
  readonly getLatestReleaseCheckItemId: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<VibeItemId>, ProjectionRepositoryError>;
  readonly listItems: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<VibeItemRecord>, ProjectionRepositoryError>;
  /** Items holding an agent slot (working, reviewing or merging) on any board. */
  readonly listActiveItems: () => Effect.Effect<
    ReadonlyArray<VibeItemRecord>,
    ProjectionRepositoryError
  >;
  readonly countActiveItems: (
    projectId: ProjectId,
  ) => Effect.Effect<number, ProjectionRepositoryError>;
  readonly activationBlocker: (projectId: ProjectId) => Effect.Effect<
    {
      readonly itemId: VibeItemId;
      readonly title: string;
      readonly status: VibeItemStatus;
      readonly isDeployRecovery: boolean;
      readonly isCapacityHold: boolean;
    } | null,
    ProjectionRepositoryError
  >;
  readonly listProjectItemsByStatus: (
    projectId: ProjectId,
    statuses: ReadonlyArray<VibeItemStatus>,
  ) => Effect.Effect<ReadonlyArray<VibeItemRecord>, ProjectionRepositoryError>;
  /**
   * Projects with an item that a free slot could start or resume: queued, or
   * waiting for a device resource or another item's merge. `goesFirst` when one of them goes
   * ahead of ordinary tickets (`vibeGoesFirst`).
   */
  readonly listProjectsWithWaitingItems: () => Effect.Effect<
    ReadonlyArray<{ readonly projectId: ProjectId; readonly goesFirst: boolean }>,
    ProjectionRepositoryError
  >;
  /**
   * Holds go first, then tickets with priority resource allocation, then work a restart cut
   * short, each by ticket priority and position.
   * `skip` never hides a merge-priority item: a hold keeps holding the board.
   * When `onlyPreempted` is true, only queued items paused for priority preemption match.
   */
  readonly nextQueuedItemId: (
    projectId: ProjectId,
    nowIso: string,
    skip?: ReadonlySet<VibeItemId>,
    options?: { readonly onlyPreempted?: boolean },
  ) => Effect.Effect<VibeItemId | null, ProjectionRepositoryError>;
  /** Clears automatic preemption-resume state for every queued item on a board. */
  readonly clearProjectPreemptedResume: (
    projectId: ProjectId,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Items with an enabled schedule whose `next_run_at <= nowIso`. */
  readonly listDueScheduledItems: (
    nowIso: string,
  ) => Effect.Effect<ReadonlyArray<VibeItemRecord>, ProjectionRepositoryError>;
  /** Count of fresh queued items held for a future or paused schedule per project. */
  readonly scheduledCounts: (
    nowIso: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly projectId: ProjectId; readonly count: number }>,
    ProjectionRepositoryError
  >;
  readonly hasPendingInterrupts: (
    projectId: ProjectId,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  readonly listPendingInterrupts: (
    projectId?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<VibePendingInterrupt>, ProjectionRepositoryError>;
  readonly savePendingInterrupt: (
    entry: VibePendingInterrupt,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly listDueInterrupts: (
    now: string,
  ) => Effect.Effect<ReadonlyArray<VibePendingInterrupt>, ProjectionRepositoryError>;
  readonly claimInterruptAttempt: (input: {
    readonly previous: VibePendingInterrupt;
    readonly commandId: CommandId;
    readonly now: string;
    readonly nextAttemptAt: string;
  }) => Effect.Effect<boolean, ProjectionRepositoryError>;
  readonly interruptChanges: PubSub.PubSub<ProjectId>;
  readonly interruptPreviouslyFailed: (
    commandId: CommandId,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  readonly recordInterruptOutcome: (input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly stopped: boolean;
    readonly dispatchFailed?: boolean;
  }) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly hasFailedInterrupts: (
    projectId: ProjectId,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  readonly listUnconfirmedInterruptThreads: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionRepositoryError>;
  readonly clearPendingInterrupts: (
    projectId: ProjectId,
  ) => Effect.Effect<number, ProjectionRepositoryError>;
  readonly getDeployHold: (
    releaseId: VibeReleaseId,
  ) => Effect.Effect<VibeItemId | null, ProjectionRepositoryError>;
  readonly saveDeployHold: (
    releaseId: VibeReleaseId,
    itemId: VibeItemId,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly deleteDeployHold: (
    releaseId: VibeReleaseId,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly deleteDeployHoldsForItem: (
    itemId: VibeItemId,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly listDeployHolds: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly releaseId: VibeReleaseId; readonly itemId: VibeItemId }>,
    ProjectionRepositoryError
  >;
  readonly listHeldReleases: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<VibeReleaseRecord>, ProjectionRepositoryError>;
  /** Items that reached done on any board, used to ensure their chats are settled. */
  readonly listDoneItems: () => Effect.Effect<
    ReadonlyArray<VibeItemRecord>,
    ProjectionRepositoryError
  >;
  /**
   * Done or ready-to-release items that still have at least one active,
   * non-archived, non-settled top-level thread in `projection_threads`.
   */
  readonly listDoneItemsNeedingThreadSettle: () => Effect.Effect<
    ReadonlyArray<VibeItemRecord>,
    ProjectionRepositoryError
  >;
  /** Done items that still have a `worktree_path` recorded, optionally scoped to one project. */
  readonly listDoneItemsWithWorktrees: (
    projectOrPage: ProjectId | { readonly after: string; readonly limit: number },
  ) => Effect.Effect<ReadonlyArray<VibeItemRecord>, ProjectionRepositoryError>;
  readonly setWorktreeRetention: (
    input: VibeWorktreeRetentionInput,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  /** Saves an item's reset state. Kept out of `saveItem` so a stale item cannot undo it. */
  readonly saveItemReset: (
    itemId: VibeItemId,
    reset: VibeItemResetState,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Items with chats from before a reset that still have to be archived. */
  readonly listItemsWithUnfinishedReset: () => Effect.Effect<
    ReadonlyArray<VibeItemRecord>,
    ProjectionRepositoryError
  >;
  /** Recorded before the ref is created, so an interrupted reset never leaks one. */
  readonly rememberSavedWork: (
    saved: VibeSavedWork & { readonly createdAt: string },
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Saved work of one item, or of every item that is deleted or Done. */
  readonly listSavedWork: (
    scope: { readonly itemId: VibeItemId } | "finished",
  ) => Effect.Effect<ReadonlyArray<VibeSavedWork>, ProjectionRepositoryError>;
  readonly forgetSavedWork: (ref: string) => Effect.Effect<void, ProjectionRepositoryError>;
  /**
   * The given chats with all their side chats, plus open chats working in or below
   * `worktreePath`. `ownChat` is false for a chat that is only on that path.
   */
  readonly listCheckoutChats: (input: {
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly worktreePath: string | null;
  }) => Effect.Effect<
    ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly title: string;
      readonly worktreePath: string | null;
      readonly ownChat: boolean;
    }>,
    ProjectionRepositoryError
  >;
  readonly rememberDeletedWorktree: (
    record: DeletedWorktree,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly listDeletedWorktrees: (
    projectId?: ProjectId,
    page?: { readonly after: number; readonly limit: number },
  ) => Effect.Effect<
    ReadonlyArray<DeletedWorktree & { readonly rowId: number }>,
    ProjectionRepositoryError
  >;
  readonly isCurrentDeletion: (
    record: DeletedWorktree,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  readonly forgetDeletedWorktree: (
    record: DeletedWorktree,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly listDoneBranchOwners: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<Pick<VibeItemRecord, "itemId" | "title" | "repositoryRoot" | "branch">>,
    ProjectionRepositoryError
  >;
  /** Number of Done items on the board that still have a `worktree_path` recorded. */
  readonly countDoneItemsWithWorktrees: (
    projectId: ProjectId,
  ) => Effect.Effect<typeof NonNegativeInt.Type, ProjectionRepositoryError>;
  /** All worktree paths currently held by non-done or deploy-held items across every board. */
  readonly listAllActiveWorktreePaths: () => Effect.Effect<
    ReadonlySet<string>,
    ProjectionRepositoryError
  >;
  /**
   * Every board's own worktree folder, plus the ones it used before and the
   * folders remembered as an app-wide backup.
   */
  readonly listProjectWorktreeFolders: () => Effect.Effect<
    ReadonlyArray<ProjectWorktreeFolders>,
    ProjectionRepositoryError
  >;
  /**
   * Records a folder as holding backup worktrees. Call it before a worktree is
   * created there, so changing the setting can never lose track of it.
   */
  readonly rememberBackupWorktreesDir: (input: {
    readonly path: string;
    readonly addedAt: IsoDateTime;
  }) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly listBackupWorktreesDirs: () => Effect.Effect<
    ReadonlyArray<string>,
    ProjectionRepositoryError
  >;
  /** Only for a folder that holds no worktree any more. */
  readonly forgetBackupWorktreesDir: (
    path: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Worktrees of items no agent is working on, including finished ones a deploy holds. */
  readonly listParkedWorktrees: () => Effect.Effect<
    ReadonlyArray<ParkedWorktree>,
    ProjectionRepositoryError
  >;
  /** All non-null worktree paths referenced by any Vibe item (any status, any board). */
  readonly listAllTrackedWorktreePaths: () => Effect.Effect<
    ReadonlySet<string>,
    ProjectionRepositoryError
  >;
  /**
   * Minimal ownership metadata for every non-done or deploy-held Vibe item across all boards,
   * used to protect in-flight, paused, queued, needs-you, in-review, ready-to-release, and
   * deploy-held worktrees (including ones whose `worktreePath` has not yet been persisted).
   */
  readonly listAllProtectedItemWorktreeRefs: () => Effect.Effect<
    ReadonlyArray<{
      readonly itemId: VibeItemId;
      readonly branch: string | null;
      readonly worktreePath: string | null;
    }>,
    ProjectionRepositoryError
  >;
  /** Paths held by live sessions or open threads, excluding idle finished Vibe helpers. */
  readonly listActiveThreadWorktreePaths: () => Effect.Effect<
    ReadonlySet<string>,
    ProjectionRepositoryError
  >;
  /**
   * Thread IDs with active Vibe role ownership, running sessions/turns, pending
   * server work, fresh background tasks, or unsettled detached process sessions.
   */
  readonly listActiveScratchThreadIds: (
    nowMs: number,
  ) => Effect.Effect<ReadonlySet<string>, ProjectionRepositoryError>;
  /**
   * The chats behind `listActiveThreadWorktreePaths`. `helper` marks a finished
   * item's own Builder, Reviewer, Advisor or Release chat, and `awaitsPerson` one
   * with an open question or approval.
   */
  readonly listActiveWorktreeChats: () => Effect.Effect<
    ReadonlyArray<{
      readonly worktreePath: string;
      readonly title: string;
      readonly helper: boolean;
      readonly running: boolean;
      readonly awaitsPerson: boolean;
    }>,
    ProjectionRepositoryError
  >;
  /** Done items eligible to clear on a board (never includes items holding active deploy holds). */
  readonly listDoneItemsForClear: (
    projectId: ProjectId,
    completedBeforeIso?: string,
  ) => Effect.Effect<ReadonlyArray<VibeItemRecord>, ProjectionRepositoryError>;
  /** Attachment IDs referenced by each project's live Vibe items (for Project Statistics). */
  readonly listAllProjectAttachmentIds: () => Effect.Effect<
    ReadonlyArray<{ readonly projectId: ProjectId; readonly attachmentIds: ReadonlyArray<string> }>,
    ProjectionRepositoryError
  >;
  /** Attachment IDs still referenced by remaining Vibe items or live intake/steer threads. */
  readonly listReferencedAttachmentIds: (
    excludeItemIds?: ReadonlyArray<VibeItemId>,
  ) => Effect.Effect<ReadonlySet<string>, ProjectionRepositoryError>;
  /** Attachment IDs already dispatched on user messages in a specific thread. */
  readonly listThreadUserAttachmentIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlySet<string>, ProjectionRepositoryError>;
  /** Restart-safe fallback resolving attachment metadata from persisted intake/steer messages or items. */
  readonly findIntakeAttachmentsByIds: (
    projectId: ProjectId,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<ChatImageAttachment>, ProjectionRepositoryError>;
  readonly countItems: (projectId: ProjectId) => Effect.Effect<number, ProjectionRepositoryError>;
  /** Lowest and highest queue positions of the board's queued items. */
  readonly queuePositionBounds: (
    projectId: ProjectId,
  ) => Effect.Effect<
    { readonly min: number | null; readonly max: number | null },
    ProjectionRepositoryError
  >;
  readonly insertItem: (item: VibeItemRecord) => Effect.Effect<void, ProjectionRepositoryError>;
  /**
   * Never changes the item's merge hold, merge group or merged work, so a record read earlier
   * cannot bring an ended one back; only landing the item clears them here. See `setMergeAfter`,
   * `setMergeGroup` and `setMergedWork`.
   */
  readonly saveItem: (item: VibeItemRecord) => Effect.Effect<void, ProjectionRepositoryError>;
  /** The only way to set, change or (with `null`) end an item's merge hold. */
  readonly setMergeAfter: (
    itemId: VibeItemId,
    mergeAfter: VibeMergeAfter | null,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Every item with a merge hold, oldest first, across boards unless one is named. */
  readonly listMergeAfterItems: (
    projectId?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<VibeItemRecord>, ProjectionRepositoryError>;
  /** The only way to put an item in a merge group or, with `null`, take it out of one. */
  readonly setMergeGroup: (
    itemId: VibeItemId,
    groupId: VibeMergeGroupId | null,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** The only way to change which other tickets' work an item's branch may contain. */
  readonly setMergedWork: (
    itemId: VibeItemId,
    work: ReadonlyArray<VibeMergedWork>,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Every item in a merge group, oldest first, across boards unless one is named. */
  readonly listMergeGroupItems: (
    projectId?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<VibeItemRecord>, ProjectionRepositoryError>;
  readonly listMergeGroups: (
    projectId?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<VibeMergeGroupRecord>, ProjectionRepositoryError>;
  readonly saveMergeGroup: (
    group: VibeMergeGroupRecord,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Removes the group and takes every item out of it. */
  readonly deleteMergeGroup: (
    groupId: VibeMergeGroupId,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /**
   * Atomically persists confirmed live worker progress on an active item
   * without touching `updated_at` or clobbering concurrent lane/review edits.
   */
  readonly recordLiveWorkerProgress: (input: {
    /** A status-only signal keeps its assigned worker live without resetting the interrupt budget. */
    readonly heartbeatThreadId?: ThreadId;
    readonly itemId: VibeItemId;
    readonly lastWorkerActivityAt: IsoDateTime;
  }) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly deleteItem: (itemId: VibeItemId) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly deleteItems: (
    itemIds: ReadonlyArray<VibeItemId>,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  readonly insertNote: (
    note: VibeNote,
    options?: { readonly detailOnly: boolean },
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Keeps the item's newest `keep` notes and deletes the rest. */
  readonly pruneNotes: (
    itemId: VibeItemId,
    keep: number,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /**
   * Saves an open card with no answer yet. A card already saved keeps the
   * criteria it was first saved with.
   */
  readonly saveOpenOwnerCard: (
    card: Omit<
      VibeOwnerDecisionRecord,
      "answers" | "answeredAt" | "answeredSequence" | "messageId" | "reversed"
    >,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /**
   * Saves the owner's answer with its activity note. The first answer that
   * reached the role wins: returns false, changing nothing, once one has.
   */
  readonly saveOwnerDecision: (
    decision: VibeOwnerDecisionRecord,
    note: VibeNote,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  /** Marks a saved answer as delivered, which makes it final. */
  readonly confirmOwnerDecision: (
    decisionId: string,
    deliveredAt: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Drops an answer that never reached the role, and its note; the card stays askable. */
  readonly dropOwnerAnswer: (decisionId: string) => Effect.Effect<void, ProjectionRepositoryError>;
  /** The item's answered cards, oldest answer first. */
  readonly listOwnerDecisions: (
    itemId: VibeItemId,
  ) => Effect.Effect<ReadonlyArray<VibeOwnerDecisionRecord>, ProjectionRepositoryError>;
  /** Records that a later owner instruction took back these criteria's waivers. */
  readonly reverseOwnerDecision: (input: {
    readonly decisionId: string;
    readonly criteria: ReadonlyArray<string>;
    readonly at: string;
  }) => Effect.Effect<void, ProjectionRepositoryError>;
  /** User messages stored in a chat after an event sequence, leaving out other chats' messages. */
  /** The newest event's sequence, for an owner decision that no chat message or card carried. */
  readonly latestEventSequence: () => Effect.Effect<number, ProjectionRepositoryError>;
  readonly listUserMessagesAfter: (input: {
    readonly threadId: ThreadId;
    readonly sequence: number;
  }) => Effect.Effect<
    ReadonlyArray<{ readonly messageId: string; readonly text: string; readonly sequence: number }>,
    ProjectionRepositoryError
  >;
  /** The newest `perItem` notes of every item on the board, oldest first. */
  readonly listRecentNotes: (
    projectId: ProjectId,
    perItem: number,
  ) => Effect.Effect<ReadonlyArray<VibeNote>, ProjectionRepositoryError>;
  /**
   * Snapshot notes: up to `perActiveItem` newest notes for active items and up to
   * `perDoneItem` newest notes for done items, oldest first per item.
   */
  readonly listSnapshotNotes: (
    projectId: ProjectId,
    perActiveItem: number,
    perDoneItem: number,
  ) => Effect.Effect<ReadonlyArray<VibeNote>, ProjectionRepositoryError>;
  /** Newest `limit` notes for a single item, oldest first. */
  readonly listItemNotes: (
    itemId: VibeItemId,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<VibeNote>, ProjectionRepositoryError>;

  readonly getReview: (
    reviewId: VibeReviewId,
  ) => Effect.Effect<Option.Option<VibeReviewRecord>, ProjectionRepositoryError>;
  readonly getReviewByThread: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<VibeReviewRecord>, ProjectionRepositoryError>;
  readonly listReviews: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<VibeReviewRecord>, ProjectionRepositoryError>;
  readonly listItemReviews: (
    itemId: VibeItemId,
  ) => Effect.Effect<ReadonlyArray<VibeReviewRecord>, ProjectionRepositoryError>;
  /** Closed reviews on fresh-chat boards whose reviewer thread is still unsettled. */
  readonly listClosedReviewsNeedingSettle: () => Effect.Effect<
    ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly reuseChats: boolean;
      readonly review: VibeReviewRecord;
    }>,
    ProjectionRepositoryError
  >;
  readonly latestReview: (
    itemId: VibeItemId,
  ) => Effect.Effect<Option.Option<VibeReviewRecord>, ProjectionRepositoryError>;
  readonly insertReview: (
    review: VibeReviewRecord,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly saveReview: (review: VibeReviewRecord) => Effect.Effect<void, ProjectionRepositoryError>;
  /**
   * Lets the item go on without the Reviewer's open question: marks the review
   * and retires the chat's idle session, whose checkout the verdict deletes.
   * Returns false, changing nothing, when no card is open any more.
   */
  readonly leaveReviewQuestionOpen: (input: {
    readonly reviewId: VibeReviewId;
    readonly at: IsoDateTime;
  }) => Effect.Effect<boolean, ProjectionRepositoryError>;
  /** Reviews an item moved on from whose Reviewer chat still waits on the person. */
  readonly listReviewQuestionsLeftOpen: (projectId: ProjectId) => Effect.Effect<
    ReadonlyArray<{
      readonly itemId: VibeItemId;
      readonly reviewId: VibeReviewId;
      readonly round: number;
      readonly threadId: ThreadId;
    }>,
    ProjectionRepositoryError
  >;
  /** When a tool, task or thought in the chat last reported after the given time, or null. */
  readonly lastWorkAfter: (input: {
    readonly threadId: ThreadId;
    readonly after: string;
  }) => Effect.Effect<string | null, ProjectionRepositoryError>;
  /** Whether an answer to this card was sent, delivered or not. */
  readonly wasUserInputAnswered: (input: {
    readonly threadId: ThreadId;
    readonly requestId: string;
  }) => Effect.Effect<boolean, ProjectionRepositoryError>;

  readonly statusCounts: () => Effect.Effect<
    ReadonlyArray<VibeStatusCount>,
    ProjectionRepositoryError
  >;
  readonly reviewCounts: () => Effect.Effect<
    ReadonlyArray<VibeReviewCount>,
    ProjectionRepositoryError
  >;
  readonly activeRoleThreads: () => Effect.Effect<
    ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly itemId: VibeItemId | null;
      readonly threadId: ThreadId | null;
    }>,
    ProjectionRepositoryError
  >;
  readonly activeTitles: () => Effect.Effect<
    ReadonlyArray<VibeActiveTitle>,
    ProjectionRepositoryError
  >;
  readonly attentionItems: () => Effect.Effect<
    ReadonlyArray<VibeAttentionItemRow>,
    ProjectionRepositoryError
  >;
  readonly itemChatLinks: () => Effect.Effect<
    ReadonlyArray<VibeItemChatLink & { readonly projectId: ProjectId }>,
    ProjectionRepositoryError
  >;
  readonly activeDeployCounts: (projectId?: ProjectId) => Effect.Effect<
    ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly releaseId: VibeReleaseId;
      readonly deployStatus: "running" | "queued";
      readonly deployStartedAt: IsoDateTime | null;
      readonly deployEstimatedCompletionAt: IsoDateTime | null;
      readonly isPaused: number;
      readonly count: number;
    }>,
    ProjectionRepositoryError
  >;
  readonly pausedDeploys: (projectId?: ProjectId) => Effect.Effect<
    ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly releaseId: VibeReleaseId;
      readonly releaseVersion: string | null;
      readonly deployThreadId: ThreadId | null;
      readonly deployPaused: VibeStoredDeployPause;
    }>,
    ProjectionRepositoryError
  >;
  readonly deployAlertCandidates: (
    projectId?: ProjectId,
    options?: { readonly includeRepaired?: boolean },
  ) => Effect.Effect<ReadonlyArray<VibeDeployAlertCandidate>, ProjectionRepositoryError>;

  /** Reports whether a thread ID is absent, active, archived, or deleted. */
  readonly getThreadState: (
    threadId: ThreadId,
  ) => Effect.Effect<VibeThreadState, ProjectionRepositoryError>;
  /** Prefer a bound provider turn over a later retry placeholder for the same prompt. */
  readonly getPromptTurn: (input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
  }) => Effect.Effect<Option.Option<VibePromptTurn>, ProjectionRepositoryError>;
  /**
   * What ended a turn: an explicit stop, the watchdog's measured silence in
   * milliseconds, or null when nothing says. Pass when this server started to
   * learn that a turn with no recorded cause ended before that, in a restart.
   */
  readonly turnInterruption: (
    threadId: ThreadId,
    turnId: TurnId,
    serverStartedAt?: number,
  ) => Effect.Effect<"turn" | "session" | "restart" | number | null, ProjectionRepositoryError>;
  /** Check durable stop intent relative to this prompt, even in a reused chat. */
  readonly reviewInterruption: (input: {
    /** Startup recovery checks the exact unbound cancellation separately. */
    readonly beforeStart?: boolean;
    /** Accept only the shared provider's missing-reply cancellation on this path. */
    readonly sharedReplyDropped?: boolean;
    /** Ignore synthetic resumes and later follow-ups durably delivered into the turn's unbroken synthetic-resume chain. */
    readonly allowAbsorbedFollowUps?: boolean;
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
  }) => Effect.Effect<
    "stop-requested" | "unknown" | "recoverable" | "unrecorded",
    ProjectionRepositoryError
  >;
  /**
   * Persist durable deploy stop intent BEFORE provider/process teardown.
   * Never downgrades explicit cancellation or supersession to recoverable/unknown.
   */
  readonly recordDeployStopIntent: (input: {
    readonly threadId?: ThreadId;
    readonly releaseId?: VibeReleaseId;
    readonly intent: VibeDeployStopIntent;
    readonly recordedAt: IsoDateTime;
  }) => Effect.Effect<boolean, ProjectionRepositoryError>;
  /**
   * Mark all currently running deploy attempts as recoverable BEFORE provider stopAll
   * teardown so startup recovery can distinguish host restart from explicit cancellation.
   */
  readonly recordRecoverableStopAllDeploys: (
    recordedAt: IsoDateTime,
  ) => Effect.Effect<number, ProjectionRepositoryError>;
  /**
   * Classify why an active deploy attempt stopped by combining durable release stop
   * intent, supersession flags, orchestration stop events, recovery obligations, and
   * provider stopAll markers. Fails closed to "unknown" when intent cannot be proven.
   */
  readonly deployInterruption: (input: {
    readonly releaseId: VibeReleaseId;
    readonly threadId: ThreadId;
    readonly messageId: MessageId | null;
  }) => Effect.Effect<VibeDeployStopIntent, ProjectionRepositoryError>;
  /**
   * Atomically claim reconciliation ownership for a running deploy matching exact
   * `(projectId, releaseId, deployThreadId, deployedCommit)` so simultaneous reconcilers
   * cannot double-reattach or double-launch.
   */
  readonly claimDeployReconciliation: (input: {
    readonly projectId: ProjectId;
    readonly releaseId: VibeReleaseId;
    readonly deployThreadId: ThreadId;
    readonly deployedCommit: string | null;
    readonly reconcileToken: string;
    readonly reconciledAt: IsoDateTime;
    readonly previousToken?: string | null;
  }) => Effect.Effect<boolean, ProjectionRepositoryError>;
  /**
   * Atomically finalize a deploy attempt against exact `(projectId, releaseId, deployThreadId)`
   * and expected status, distinguishing first authoritative completion from identical
   * duplicate retries and late/conflicting submissions across concurrent hosts.
   *
   * `correction` turns a `failed` attempt into `succeeded`. It applies only while the failure
   * recorded at `correction.failedAt` is still the current one and was not abandoned.
   */
  readonly completeDeployAtomic: (input: {
    readonly projectId: ProjectId;
    readonly releaseId: VibeReleaseId;
    readonly deployThreadId: ThreadId | null;
    readonly expectedStatus: "queued" | "running" | "failed";
    readonly nextStatus: "succeeded" | "failed";
    readonly summary: string | null;
    readonly error: string | null;
    readonly completedAt: IsoDateTime;
    readonly acknowledgedAt?: IsoDateTime | null;
    readonly abandonedAt?: IsoDateTime | null;
    readonly abandonNote?: string | null;
    readonly stopIntent?: VibeDeployStopIntent | null;
    readonly stopRecordedAt?: IsoDateTime | null;
    readonly failureSource?: VibeDeployFailureSource | null;
    readonly correction?: VibeDeployCorrection | null;
  }) => Effect.Effect<
    {
      readonly outcome: "applied" | "idempotent-duplicate" | "conflict-or-stale";
      readonly current: VibeReleaseRecord | null;
    },
    ProjectionRepositoryError
  >;
  /**
   * Atomically sets or revises the optional deployment ETA only while the exact
   * `(projectId, releaseId, deployThreadId)` attempt is actively running.
   */
  readonly updateDeployEtaAtomic: (input: {
    readonly projectId: ProjectId;
    readonly releaseId: VibeReleaseId;
    readonly deployThreadId: ThreadId;
    readonly estimatedCompletionAt: IsoDateTime;
    readonly updatedAt: IsoDateTime;
  }) => Effect.Effect<
    {
      readonly outcome: "applied" | "stale-or-inactive";
      readonly current: VibeReleaseRecord | null;
    },
    ProjectionRepositoryError
  >;
  /** A numbered builder prompt was accepted in this chat, including a steer. */
  readonly hasDeliveredBuilderPrompt: (
    threadId: ThreadId,
    itemId: VibeItemId,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  /**
   * Follow Agent continuations, owner-question responses, and inline steers
   * rooted at this builder turn.
   */
  readonly getBuilderContinuation: (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly since: string;
    readonly itemId?: VibeItemId;
  }) => Effect.Effect<
    Option.Option<{ readonly turnId: TurnId; readonly state: string }>,
    ProjectionRepositoryError
  >;
  /** Only the current numbered builder prompt or its unbroken synthetic-resume descendant may continue. */
  readonly failedAutomaticBuilderTurn: (
    threadId: ThreadId,
    turnId: TurnId,
    builderMessageId: MessageId,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  /** Only a failed/interrupted startup-resumed turn (or follow-up recovery turn when allowRootTurn is true) in the unbroken chain rooted at builderMessageId may auto-recover. */
  readonly failedStartupResumedBuilderTurn: (
    threadId: ThreadId,
    turnId: TurnId,
    builderMessageId: MessageId,
    allowRootTurn?: boolean,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  /** Open `user-input.requested` cards for one Vibe thread, oldest first. */
  readonly listOpenUserInputRequests: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OpenUserInputRequest>, ProjectionRepositoryError>;
  /** Whether a direct human reply (not an automated Vibe/agent-loop prompt) arrived strictly after `since`. */
  readonly hasHumanReplyAfter: (input: {
    readonly threadId: ThreadId;
    readonly since: string;
  }) => Effect.Effect<boolean, ProjectionRepositoryError>;
  /**
   * Whether a person stopped this turn, or the chat after it. Interrupts of an earlier turn and
   * session stops the server sent itself do not count.
   */
  readonly personStoppedTurn: (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
  }) => Effect.Effect<boolean, ProjectionRepositoryError>;
  /**
   * Whether any turn in the chat ended normally at or after `since`. A turn with a recorded
   * runtime error does not count: one that crashed before any output can be saved as completed.
   */
  readonly hasCompletedTurnSince: (input: {
    readonly threadId: ThreadId;
    readonly since: string;
  }) => Effect.Effect<boolean, ProjectionRepositoryError>;
  /** The newest finished assistant message in the thread at or after `since`. */
  readonly latestAssistantMessage: (input: {
    readonly turnId?: TurnId;
    readonly threadId: ThreadId;
    readonly since: string;
  }) => Effect.Effect<Option.Option<VibeAssistantMessage>, ProjectionRepositoryError>;
  /** The model of the project's newest live chat, if any chat recorded one. */
  readonly latestProjectModelSelection: (
    projectId: ProjectId,
  ) => Effect.Effect<Option.Option<ModelSelection>, ProjectionRepositoryError>;
  /** Newest stored tool results and assistant previews in the threads, newest first. */
  readonly listThreadImages: (input: {
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<VibeImageRow>, ProjectionRepositoryError>;
  /** All non-archived, non-settled Vibe advisor threads in the projection. */
  readonly listUnsettledAdvisorThreads: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionRepositoryError
  >;
  /** All non-archived, non-settled Vibe release threads in the projection. */
  readonly listUnsettledReleaseThreads: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionRepositoryError
  >;
  /** All non-archived, non-settled Vibe deploy threads in the projection. */
  readonly listUnsettledDeployThreads: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionRepositoryError
  >;
  /** All non-archived, non-settled legacy Auto-tag (`vibe-tag:`) helper threads. */
  readonly listUnsettledHelperThreads: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionRepositoryError
  >;
  /**
   * Auto-route (`vibe-intake:`) chats that may be archived now: live, top-level, and in
   * a project with no queued or running Auto-route request. A chat someone restored from
   * the archive is left out until the next route has run on it. Callers still check that
   * the chat itself is idle.
   */
  readonly listArchivableIntakeThreads: (input: {
    readonly projectId?: ProjectId;
    readonly threadId?: ThreadId;
    readonly limit: number;
  }) => Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly projectId: ProjectId }>,
    ProjectionRepositoryError
  >;
  /** Counts user prompt turns recorded on a thread (used to bound canonical Release thread length). */
  readonly countThreadUserTurns: (
    threadId: ThreadId,
  ) => Effect.Effect<number, ProjectionRepositoryError>;
  /**
   * Settled top-level Vibe threads eligible for automatic archival once their
   * grace window expires (`helperSettledBeforeIso` for Auto-tag helpers,
   * `doneSettledBeforeIso` for finished item/review/advisor/retired-release threads).
   * Auto-route chats are archived as soon as routing ends; see `listArchivableIntakeThreads`.
   */
  readonly listArchiveEligibleVibeThreads: (input: {
    readonly helperSettledBeforeIso: string;
    readonly doneSettledBeforeIso: string;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionRepositoryError>;
  /**
   * Non-archived Vibe item, review, advisor, and per-item release threads
   * scoped to `itemId` in `projectId` (parents before side chats).
   */
  readonly listItemThreads: (
    itemId: VibeItemId,
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionRepositoryError>;
  /**
   * Non-archived, non-running per-item Vibe threads (worker, review, advisor,
   * and per-item release — excluding shared project release threads) whose
   * owning item no longer exists on any board (parents before side chats).
   */
  readonly listOrphanedVibeItemThreads: (input: {
    readonly projectId?: ProjectId;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionRepositoryError>;

  readonly getRelease: (
    releaseId: VibeReleaseId,
  ) => Effect.Effect<Option.Option<VibeReleaseRecord>, ProjectionRepositoryError>;
  readonly getReleaseByDeployThread: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<VibeReleaseRecord>, ProjectionRepositoryError>;
  /**
   * Most recently shipped release per normalized `(workspaceRoot, baseBranch)` scope that is
   * currently deployed (`deployStatus === "succeeded"`) or has an archived succeeded deploy attempt.
   */
  readonly listLatestDeployedReleases: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<VibeLatestDeployedRelease>, ProjectionRepositoryError>;
  readonly listCarryCandidates: (
    projectId: ProjectId,
    baseBranch: string | null,
  ) => Effect.Effect<ReadonlyArray<VibeCarryCandidate>, ProjectionRepositoryError>;
  readonly holdQueuedDeploy: (
    releaseId: VibeReleaseId,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /**
   * Retires a still-queued deploy whose commits a newer started or successful deploy already
   * contains. Keeps an existing Deploy Agent thread link. Returns false when the row was no
   * longer queued, so a deploy that started meanwhile is never touched.
   */
  readonly supersedeQueuedDeploy: (
    releaseId: VibeReleaseId,
    label: string,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  readonly recordCarrier: (
    projectId: ProjectId,
    releaseId: VibeReleaseId,
    label: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Releases for one project whose deploy is currently queued or running (narrow projection). */
  readonly listProjectActiveDeploys: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<VibeActiveDeploySummary>, ProjectionRepositoryError>;
  /** Register a queued release or remove its wait when ineligible. */
  readonly setDeployResourceQueue: (
    releaseId: VibeReleaseId,
    projectName: string | null,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly listDeployReservations: () => Effect.Effect<
    ReadonlyArray<VibeDeployReservation>,
    ProjectionRepositoryError
  >;
  readonly listActiveDeploys: () => Effect.Effect<
    ReadonlyArray<VibeReleaseRecord>,
    ProjectionRepositoryError
  >;
  readonly listRecentAndActiveReleases: (
    projectId: ProjectId,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<VibeReleaseRecord>, ProjectionRepositoryError>;
  /**
   * Every version in use in a project, newest first: those of its shipped and shipping
   * releases, and those of its landed items. A repair or merge that holds the board can
   * land without a release, so its version is only on the item. An item that landed in a
   * release is listed beside it, usually with the same version.
   */
  readonly listReleaseVersions: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<VibeReleaseVersionRow>, ProjectionRepositoryError>;
  readonly listReleaseHistory: (
    input: VibeReleaseHistoryInput,
    failureIds: ReadonlyArray<VibeReleaseId>,
    limit: typeof NonNegativeInt.Type,
  ) => Effect.Effect<ReadonlyArray<VibeReleaseRecord>, ProjectionRepositoryError>;
  readonly listDeployAttempts: (
    input: VibeDeployAttemptsInput,
    limit: typeof NonNegativeInt.Type,
  ) => Effect.Effect<ReadonlyArray<VibeDeployAttempt>, ProjectionRepositoryError>;
  /** Every deploy attempt of the project, current or archived, that started after `startedAt`. */
  readonly listDeployAttemptsStartedAfter: (
    projectId: ProjectId,
    startedAt: IsoDateTime,
  ) => Effect.Effect<ReadonlyArray<VibeStartedDeployAttempt>, ProjectionRepositoryError>;
  /** Archive the current completed attempt and queue a new one in the same transaction. */
  readonly queueDeploy: (
    release: VibeReleaseRecord,
  ) => Effect.Effect<VibeReleaseRecord, ProjectionRepositoryError>;
  readonly insertRelease: (
    release: VibeReleaseRecord,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly saveRelease: (
    release: VibeReleaseRecord,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Prunes oldest shipped releases beyond `keepCount`, preserving active/held/failed/latest-deployed releases. */
  readonly pruneOldReleases: (
    projectId: ProjectId,
    keepCount: number,
  ) => Effect.Effect<number, ProjectionRepositoryError>;
  /**
   * Opens the project's pre-install drain at `startedAt` unless one is open,
   * and returns the open drain. An open drain keeps its original start.
   */
  readonly openDeployDrain: (
    projectId: ProjectId,
    startedAt: string,
  ) => Effect.Effect<VibeOpenDeployDrain, ProjectionRepositoryError>;
  /** The project's open pre-install drain, if a deploy is being held. */
  readonly getDeployDrain: (
    projectId: ProjectId,
  ) => Effect.Effect<Option.Option<VibeOpenDeployDrain>, ProjectionRepositoryError>;
  /** Records which release the open drain holds and what it waits on. */
  readonly updateDeployDrain: (
    projectId: ProjectId,
    releaseId: VibeReleaseId,
    drain: VibeDeployDrain,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Running Vibe work on this host that a restart would end. See `collectRestartImpact`. */
  readonly restartImpact: (
    nowMs: number,
    liveTaskThreadIds?: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<VibeRestartImpactEntry>, ProjectionRepositoryError>;
  /**
   * The waiting drains of other projects on this host whose bound is still
   * ahead, latest bound first. A restart for any deploy ends their work too.
   */
  readonly otherWaitingDeployDrains: (
    projectId: ProjectId,
    now: string,
  ) => Effect.Effect<ReadonlyArray<VibeDeployDrain>, ProjectionRepositoryError>;
  readonly clearDeployDrain: (
    projectId: ProjectId,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Closes drains whose project no longer has a queued deploy (failed, cancelled or rejected). */
  readonly pruneDeployDrains: () => Effect.Effect<void, ProjectionRepositoryError>;
  /** Prunes oldest archived deploy attempts for a release beyond `keepCount`, preserving latest succeeded. */
  readonly pruneDeployAttempts: (
    releaseId: VibeReleaseId,
    keepCount: number,
  ) => Effect.Effect<number, ProjectionRepositoryError>;

  // Device-wide resource pool (shared across all projects on this execution device)
  readonly listDeviceResources: () => Effect.Effect<
    ReadonlyArray<VibeHostResourceConfig>,
    ProjectionRepositoryError
  >;
  readonly replaceDeviceResources: (
    resources: ReadonlyArray<VibeHostResourceConfig>,
    updatedAt: IsoDateTime,
  ) => Effect.Effect<ReadonlyArray<VibeHostResourceConfig>, ProjectionRepositoryError>;

  // Host-wide FIFO resource leases
  readonly listResourceLeases: (
    resourceKey?: string,
  ) => Effect.Effect<ReadonlyArray<VibeResourceLeaseRow>, ProjectionRepositoryError>;
  readonly listItemResourceLeases: (
    itemId: VibeItemId,
  ) => Effect.Effect<ReadonlyArray<VibeResourceLeaseRow>, ProjectionRepositoryError>;
  readonly getResourceLease: (
    leaseId: VibeResourceLeaseId,
  ) => Effect.Effect<Option.Option<VibeResourceLeaseRow>, ProjectionRepositoryError>;
  readonly insertResourceLease: (input: {
    readonly leaseId: VibeResourceLeaseId;
    readonly resourceKey: string;
    readonly resourceName: VibeHostResourceName;
    readonly projectId: ProjectId;
    readonly itemId: VibeItemId;
    readonly threadId: ThreadId;
    readonly state: VibeResourceLeaseState;
    readonly origin: VibeResourceLeaseOrigin;
    readonly amount: number;
    readonly unit: VibeResourceUnit;
    readonly processToken: string | null;
    readonly holderEpoch: string | null;
    readonly processObserved: boolean;
    readonly requestedAt: IsoDateTime;
    readonly grantedAt: IsoDateTime | null;
  }) => Effect.Effect<VibeResourceLeaseRow, ProjectionRepositoryError>;
  readonly updateResourceLease: (input: {
    readonly leaseId: VibeResourceLeaseId;
    readonly threadId?: ThreadId;
    readonly state: VibeResourceLeaseState;
    readonly origin?: VibeResourceLeaseOrigin;
    readonly amount?: number;
    readonly unit?: VibeResourceUnit;
    readonly processToken: string | null;
    readonly holderEpoch: string | null;
    readonly processObserved: boolean;
    readonly grantedAt: IsoDateTime | null;
  }) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly deleteResourceLease: (
    leaseId: VibeResourceLeaseId,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly deleteItemResourceLeases: (
    itemId: VibeItemId,
    resourceKey?: string,
  ) => Effect.Effect<ReadonlyArray<VibeResourceLeaseRow>, ProjectionRepositoryError>;
  /** Granted resource waiters on this board ordered by priority to claim free concurrency slots. */
  readonly listGrantedResourceWaiters: (projectId: ProjectId) => Effect.Effect<
    ReadonlyArray<{
      readonly itemId: VibeItemId;
      readonly leaseId: VibeResourceLeaseId;
      readonly resourceKey: string;
      readonly resourceName: VibeHostResourceName;
    }>,
    ProjectionRepositoryError
  >;
  readonly findActiveProcessSession: (
    threadId: ThreadId,
    itemId: VibeItemId,
  ) => Effect.Effect<Option.Option<VibeProcessSessionInfo>, ProjectionRepositoryError>;
  readonly getProcessSessionByToken: (
    token: string,
  ) => Effect.Effect<Option.Option<VibeProcessSessionInfo>, ProjectionRepositoryError>;
  readonly hasUninspectedPreviousEpochLeaseSessions: () => Effect.Effect<
    boolean,
    ProjectionRepositoryError
  >;

  // Same-board merge-wait dependencies
  readonly listMergeWaits: (
    projectId?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<VibeMergeWaitRow>, ProjectionRepositoryError>;
  readonly getMergeWait: (
    itemId: VibeItemId,
  ) => Effect.Effect<Option.Option<VibeMergeWaitRow>, ProjectionRepositoryError>;
  readonly upsertMergeWait: (input: {
    readonly projectId: ProjectId;
    readonly itemId: VibeItemId;
    readonly targetItemId: VibeItemId;
    readonly targetItemTitle: string;
    readonly reason: string | null;
    readonly requestedAt: IsoDateTime;
    /** Omitted for a plain wait for another ticket. */
    readonly details?: VibeWaitDetails;
  }) => Effect.Effect<VibeMergeWaitRow, ProjectionRepositoryError>;
  readonly updateMergeWait: (input: {
    readonly itemId: VibeItemId;
    readonly targetItemTitle: string;
    readonly state: VibeItemMergeWaitState;
    readonly resolution: VibeItemMergeWaitResolution | null;
    readonly outcome?: VibeWaitOutcome | null;
    readonly mergedCommit: string | null;
    readonly mergedBranch: string | null;
    readonly readyAt: IsoDateTime | null;
  }) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly deleteMergeWait: (
    itemId: VibeItemId,
  ) => Effect.Effect<Option.Option<VibeMergeWaitRow>, ProjectionRepositoryError>;
  /**
   * Unblocked merge waiters on this board, in the order they claim free concurrency slots:
   * tickets with priority resource allocation by ticket priority, then the rest as they became ready.
   */
  readonly listReadyMergeWaiters: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<VibeMergeWaitRow>, ProjectionRepositoryError>;

  /** Keeps a message for the ticket's next Builder prompt. A known message ID changes nothing. */
  readonly holdMessage: (
    message: VibeHeldMessage,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly getHeldMessage: (
    messageId: MessageId,
  ) => Effect.Effect<Option.Option<VibeHeldMessageRow>, ProjectionRepositoryError>;
  /** Everything held for a ticket since it was created, oldest first. */
  readonly listHeldMessages: (
    itemId: VibeItemId,
  ) => Effect.Effect<ReadonlyArray<VibeHeldMessageRow>, ProjectionRepositoryError>;
  readonly carryHeldMessages: (input: {
    readonly messageIds: ReadonlyArray<MessageId>;
    readonly carriedBy: MessageId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<void, ProjectionRepositoryError>;
  /** Whether a message someone sent this chat is still on its way to the agent. */
  readonly hasUnreadMessage: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;

  // Durable Auto-intake runs
  readonly insertAutoIntakeRun: (
    run: VibeAutoIntakeRunRecord,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly updateAutoIntakeRun: (
    run: VibeAutoIntakeRunRecord,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly getAutoIntakeRun: (
    intakeId: VibeAutoIntakeRunId,
  ) => Effect.Effect<Option.Option<VibeAutoIntakeRunRecord>, ProjectionRepositoryError>;
  readonly getAutoIntakeRunByThreadId: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<VibeAutoIntakeRunRecord>, ProjectionRepositoryError>;
  readonly cancelRunningAutoIntakeRunsByThread: (input: {
    readonly threadId: ThreadId;
    readonly cancelledAt: IsoDateTime;
  }) => Effect.Effect<ReadonlyArray<ProjectId>, ProjectionRepositoryError>;
  /**
   * Whether someone stopped the chat's latest turn. Stops the server sends itself
   * (question cards, approvals, recovery) and stops of earlier turns do not count.
   */
  readonly userStoppedLatestAutoIntakeTurn: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  readonly listAutoIntakeRuns: (input?: {
    readonly projectId?: ProjectId;
    readonly includeDismissed?: boolean;
    readonly statuses?: ReadonlyArray<VibeAutoIntakeStatus>;
  }) => Effect.Effect<ReadonlyArray<VibeAutoIntakeRunRecord>, ProjectionRepositoryError>;
}

export interface VibeAutoIntakeRunRecord {
  readonly intakeId: VibeAutoIntakeRunId;
  readonly projectId: ProjectId;
  readonly prompt: string;
  readonly attachments: ReadonlyArray<ChatImageAttachment>;
  readonly modelSelection: ModelSelection | null;
  readonly keepWorktree: boolean | null;
  readonly requiredResources: ReadonlyArray<VibeResourceEstimate>;
  readonly threadId: ThreadId | null;
  readonly status: VibeAutoIntakeStatus;
  readonly failureKind: VibeAutoIntakeFailureKind | null;
  readonly errorSummary: string | null;
  readonly routedOutcome: VibeAutoIntakeRoutedOutcome | null;
  readonly routedItemId: VibeItemId | null;
  readonly routedThreadId: ThreadId | null;
  readonly attemptCount: number;
  readonly createdAt: IsoDateTime;
  readonly updatedAt: IsoDateTime;
  readonly failedAt: IsoDateTime | null;
  readonly dismissedAt: IsoDateTime | null;
}

/** A project's open pre-install drain. `drain` is null until the first observation is saved. */
export interface VibeOpenDeployDrain {
  readonly projectId: ProjectId;
  readonly startedAt: string;
  readonly releaseId: VibeReleaseId | null;
  readonly drain: VibeDeployDrain | null;
}

export class VibeStore extends Context.Service<VibeStore, VibeStoreShape>()(
  "t3/persistence/Services/VibeStore",
) {}
