import { Inspection } from "../../vibe/inspection.ts";
import { ownerDecisionNoteId } from "../ownerDecisionNote.ts";
import { isInUnbrokenSyntheticLineage } from "../confirmedRecoveryChain.ts";
import {
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../../attachmentStore.ts";
import { personStoppedTurn } from "../../orchestration/turnInterrupts.ts";
import { missingSharedReply } from "../../provider/Errors.ts";
import { makeProcessRegistry } from "../../vibe/processRegistry.ts";
import { processHost as defaultProcessHost } from "../../vibe/processHost.ts";
import { collectRestartImpact } from "../../vibe/restartImpact.ts";
import * as NodeCrypto from "node:crypto";
import * as PubSub from "effect/PubSub";
import {
  resolveVibeActiveComposerLockForThread,
  vibeComposerItemId,
  type VibeActiveComposerLock,
} from "@t3tools/shared/vibe";
import {
  ChatImageAttachment,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ModelSelection,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TurnId,
  VIBE_ADVISOR_THREAD_ID_PREFIX,
  VIBE_PROMPT_MESSAGE_ID_PREFIX,
  VIBE_RELEASE_THREAD_ID_PREFIX,
  VIBE_REVIEW_THREAD_ID_PREFIX,
  VIBE_WORKER_THREAD_ID_PREFIX,
  VibeActor,
  VibeAttentionKind,
  VibeAttentionResumeStatus,
  VibeAutoIntakeFailureKind,
  VibeAutoIntakeRoutedOutcome,
  VibeAutoIntakeRunId,
  VibeAutoIntakeStatus,
  VibeBoardStatus,
  VibeDeployAttempt,
  VibeDeployAttemptsInput,
  VibeDeployCorrection,
  VibeDeployDrain,
  VibeDeployMode,
  VibeDeployQueuePolicy,
  VibeDeployStopIntent,
  VibeAutoDeploySettleMinutes,
  VibeDeployedCommit,
  VibeDeployRecovery,
  VibeDeployWorkflowFile,
  VibeMergeResolution,
  VibeDisciplineGrade,
  VibeGrade,
  VibeHostResourceConfig,
  VibeHostResourceName,
  VibePersistedResourceEstimate,
  type VibeHostResourceMode,
  type VibeResourceUnit,
  VibeItemId,
  VibeItemWaitCriterion,
  VibeWaitActor,
  type VibeItemMergeWaitResolution,
  type VibeItemMergeWaitState,
  VibeMergeAfter,
  VibeMergeGroupId,
  VibeItemPriority,
  VibeItemSchedule,
  VibeItemStatus,
  VibeItemType,
  VibeNote,
  VibeQuestionRole,
  VibeNoteId,
  VibeNoteKind,
  VibeReleaseApprovalMode,
  VibeReleaseId,
  VibeReleaseHistoryInput,
  VibeReleaseMemberOutcome,
  VibeReleaseStatus,
  VibeReleaseVersionSkip,
  VibeResourceLeaseId,
  type VibeResourceLeaseOrigin,
  VibeResourceLeaseState,
  VibeReviewId,
  VibeReviewerEditPause,
  VibeReviewStatus,
  VibeReviewEvidence,
  VibeTag,
  VibeTagStylesMap,
  VibeWorkerActivityState,
  VibeWorkspaceKind,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

const encodeUnknownJsonString = Schema.encodeEffect(Schema.UnknownFromJsonString);
import { BACKGROUND_TASK_STALE_AFTER_MS } from "@t3tools/shared/backgroundTasks";
import {
  VIBE_BOARD_HOLDING_STATUSES,
  VIBE_ORDINARY_PLACE_IN_LINE,
  inferVibeHostResourcePresetId,
  isVibeReleaseDeployable,
  normalizeVibeHostResources,
  vibeHostResourceEffectiveMode,
  vibeHostResourceKey,
} from "@t3tools/shared/vibe";

import { loadOpenUserInputRequestsForThread } from "../../agentMode/openUserInputRequests.ts";
import {
  ACTIVE_TURN_WORK_SOURCE_PREFIX,
  activeTurnWorkSourceId,
} from "../../orchestration/agentModeContinuation.ts";
import { threadHasWaitingUserDelivery } from "./ThreadWorkObligations.ts";
import { toPersistenceDecodeError, toPersistenceSqlError } from "../Errors.ts";
import { readProjectWorktreeFolders } from "../ProjectWorktreeFolders.ts";
import {
  VibeAdvisorReason,
  VibeCheckoutSnapshot,
  VibeDeployExecution,
  VibeItemResetState,
  VibeReleaseAudit,
  VibeDeployFailureSource,
  VibeStoredDeployPause,
  VibeStoredDeployStatus,
  VibeDeployReservation,
  VibeWorkspaceSettings,
  type VibeStoredBoard,
  type VibeHeldMessageRow,
  type VibeMergeWaitRow,
  type VibeWaitOutcome,
  type VibeProcessSessionInfo,
  type VibeResourceLeaseRow,
  VibeStore,
  type VibeActiveDeploySummary,
  type VibeAutoIntakeRunRecord,
  type VibeImageRow,
  type VibeItemRecord,
  VibeMergeGroupCandidate,
  VibeMergeGroupRecord,
  VibeMergedWork,
  type DeletedWorktree,
  type VibeSavedWork,
  type VibeLatestDeployedRelease,
  type VibePendingInterrupt,
  type VibeReleaseRecord,
  type VibeReleaseVersionRow,
  type VibeReviewRecord,
  type VibeStoreShape,
} from "../Services/VibeStore.ts";

/** Tool results scanned per thread when collecting an item's images. */
const IMAGE_SCAN_ROWS_PER_THREAD = 2_000;
/** Largest tool-result payload parsed for image references. */
const IMAGE_PAYLOAD_MAX_CHARS = 256_000;
/** A generated file named only by an ID, such as `exec-<uuid>.png` or `ig_<hex>.png`. */
const MACHINE_FILE_NAME_PATTERN = /^(?:[a-z]+[-_])?[0-9a-f][0-9a-f-]{15,}\.\w+$/iu;

const UNACKNOWLEDGED_DEPLOY =
  "deploy_status = 'failed' AND deploy_failure_acknowledged_at IS NULL AND deploy_failure_repaired_at IS NULL";
const REPAIRED_DEPLOY =
  "deploy_status = 'failed' AND deploy_failure_acknowledged_at IS NULL AND deploy_failure_repaired_at IS NOT NULL";

// Release eligibility follows ship order. Only alerts follow the latest attempt.
const deployScopeRank = (order: "release" | "attempt") => `ROW_NUMBER() OVER (
  PARTITION BY project_id,
    NULLIF(TRIM(COALESCE(workspace_root, '')), ''),
    NULLIF(TRIM(COALESCE(base_branch, '')), '')
  ORDER BY
    ${order === "attempt" ? "deploy_attempt_order DESC," : ""}
    julianday(COALESCE(shipped_at, created_at)) DESC,
    CASE WHEN julianday(COALESCE(shipped_at, created_at)) IS NULL
      THEN COALESCE(shipped_at, created_at)
    END DESC,
    julianday(created_at) DESC,
    CASE WHEN julianday(created_at) IS NULL THEN created_at END DESC,
    release_id DESC
)`;

const NullableString = Schema.NullOr(Schema.String);

const DeployWorkflowFilesJson = Schema.fromJsonString(Schema.Array(VibeDeployWorkflowFile));

const BoardDbRow = Schema.Struct({
  gitRepoPath: NullableString,
  deployWorkspacePath: NullableString,
  scopedSettings: Schema.Number,
  projectId: ProjectId,
  status: VibeBoardStatus,
  snoozedUntil: Schema.NullOr(IsoDateTime),
  maxConcurrentAgents: NonNegativeInt,
  targetGrade: VibeGrade,
  maxReviewRounds: NonNegativeInt,
  modelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  advisorModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  reviewerModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  releaseModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  releaseApproval: VibeReleaseApprovalMode,
  targetBranch: NullableString,
  autoReleaseReview: Schema.Number,
  deployMode: VibeDeployMode,
  deployQueuePolicy: VibeDeployQueuePolicy,
  autoDeploySettleMinutes: VibeAutoDeploySettleMinutes,
  deployWorkflowFiles: DeployWorkflowFilesJson,
  deployPrompt: NullableString,
  deployModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  autoDequeue: Schema.Number,
  autoDequeueResumesAt: Schema.NullOr(IsoDateTime),
  reuseChats: Schema.Number,
  fastMode: Schema.Number,
  fastRelease: Schema.Number,
  keepWorktreeDefault: Schema.NullOr(Schema.Number),
  worktreesDir: NullableString,
  worktreeReserveBytes: Schema.NullOr(NonNegativeInt),
  useBackupWorktrees: Schema.Number,
  formerWorktreesDirs: Schema.fromJsonString(Schema.Array(Schema.String)),
  tagStyles: Schema.fromJsonString(VibeTagStylesMap),
  allowedTags: Schema.NullOr(Schema.fromJsonString(Schema.Array(VibeTag))),
  hostResources: Schema.fromJsonString(Schema.Array(VibeHostResourceConfig)),
  steeringThreadId: Schema.NullOr(ThreadId),
  steeringStartedAt: Schema.NullOr(IsoDateTime),
  steeringPromptSummary: NullableString,
  steeringActive: Schema.Number,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
type BoardDbRow = typeof BoardDbRow.Type;

const toBoard = (row: BoardDbRow): VibeStoredBoard => ({
  ...row,
  // Deploy settings scoped to a workspace carry the drain. Board columns predate it.
  preInstallDrainMinutes: 0,
  scopedSettings: row.scopedSettings !== 0,
  targetBranch: nonEmptyOrNull(row.targetBranch) as VibeStoredBoard["targetBranch"],
  autoReleaseReview: row.autoReleaseReview !== 0,
  deployPrompt: nonEmptyOrNull(row.deployPrompt),
  autoDequeue: row.autoDequeue !== 0,
  reuseChats: row.reuseChats !== 0,
  fastMode: row.fastMode !== 0,
  fastRelease: row.fastRelease !== 0,
  // Fast deploys belong to the per-directory deploy settings, like the drain.
  fastDeploy: false,
  keepWorktreeDefault: row.keepWorktreeDefault == null ? null : row.keepWorktreeDefault !== 0,
  useBackupWorktrees: row.useBackupWorktrees !== 0,
  steeringThreadId: row.steeringThreadId,
  steeringStartedAt: row.steeringStartedAt,
  steeringPromptSummary: nonEmptyOrNull(row.steeringPromptSummary),
  steeringActive: row.steeringActive !== 0,
});

const AUTO_INTAKE_RUN_COLUMNS = `
  intake_id AS "intakeId",
  project_id AS "projectId",
  prompt,
  attachments_json AS "attachments",
  keep_worktree AS "keepWorktree",
  required_resources_json AS "requiredResources",
  model_selection_json AS "modelSelection",
  thread_id AS "threadId",
  status,
  failure_kind AS "failureKind",
  failure_message AS "errorSummary",
  routed_outcome AS "routedOutcome",
  routed_item_id AS "routedItemId",
  routed_thread_id AS "routedThreadId",
  attempt_count AS "attemptCount",
  created_at AS "createdAt",
  updated_at AS "updatedAt",
  failed_at AS "failedAt",
  dismissed_at AS "dismissedAt"
`;

const AutoIntakeRunDbRow = Schema.Struct({
  intakeId: VibeAutoIntakeRunId,
  projectId: ProjectId,
  prompt: Schema.String,
  attachments: Schema.String,
  keepWorktree: Schema.NullOr(Schema.Number),
  requiredResources: Schema.String,
  modelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  threadId: Schema.NullOr(ThreadId),
  status: VibeAutoIntakeStatus,
  failureKind: Schema.NullOr(VibeAutoIntakeFailureKind),
  errorSummary: NullableString,
  routedOutcome: Schema.NullOr(VibeAutoIntakeRoutedOutcome),
  routedItemId: Schema.NullOr(VibeItemId),
  routedThreadId: Schema.NullOr(ThreadId),
  attemptCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  failedAt: Schema.NullOr(IsoDateTime),
  dismissedAt: Schema.NullOr(IsoDateTime),
});
type AutoIntakeRunDbRow = typeof AutoIntakeRunDbRow.Type;
const decodeAutoIntakeRunRow = Schema.decodeUnknownEffect(AutoIntakeRunDbRow);

const toAutoIntakeRunRecord = (row: AutoIntakeRunDbRow): VibeAutoIntakeRunRecord => ({
  intakeId: row.intakeId,
  projectId: row.projectId,
  prompt: row.prompt,
  attachments: Option.getOrElse(decodeAttachmentsJson(row.attachments), () => []),
  keepWorktree: row.keepWorktree == null ? null : row.keepWorktree !== 0,
  requiredResources: Option.getOrElse(decodeRequiredResourcesJson(row.requiredResources), () => []),
  modelSelection: row.modelSelection,
  threadId: row.threadId,
  status: row.status,
  failureKind: row.failureKind,
  errorSummary: row.errorSummary,
  routedOutcome: row.routedOutcome,
  routedItemId: row.routedItemId,
  routedThreadId: row.routedThreadId,
  attemptCount: row.attemptCount,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  failedAt: row.failedAt,
  dismissedAt: row.dismissedAt,
});

const TagsJson = Schema.fromJsonString(Schema.Array(VibeTag));
const AttachmentsJson = Schema.fromJsonString(Schema.Array(ChatImageAttachment));
const decodeAttachmentsJson = Schema.decodeUnknownOption(AttachmentsJson);
const RequiredResourcesJson = Schema.fromJsonString(Schema.Array(VibePersistedResourceEstimate));
const decodeRequiredResourcesJson = Schema.decodeUnknownOption(RequiredResourcesJson);
const ItemIdsJson = Schema.fromJsonString(Schema.Array(VibeItemId));
const StringsJson = Schema.fromJsonString(Schema.Array(Schema.String));

/**
 * A stored drain record is display data. A row that fails to decode reads as
 * absent instead of failing every release listing it belongs to.
 */
const decodeDeployDrain = Schema.decodeUnknownOption(Schema.fromJsonString(VibeDeployDrain));
const deployDrainOrNull = (json: string | null) =>
  json === null ? null : Option.getOrNull(decodeDeployDrain(json));
const encodeDeployDrain = (drain: VibeDeployDrain | null | undefined) =>
  drain ? JSON.stringify(drain) : null;

const decodeDeployPause = Schema.decodeUnknownOption(Schema.fromJsonString(VibeStoredDeployPause));
const deployPausedOrNull = (json: string | null) =>
  json === null ? null : Option.getOrNull(decodeDeployPause(json));
const encodeDeployPause = (paused: VibeStoredDeployPause | null | undefined) =>
  paused ? JSON.stringify(paused) : null;

const decodeDeployCorrection = Schema.decodeUnknownOption(
  Schema.fromJsonString(VibeDeployCorrection),
);
const deployCorrectionOrNull = (json: string | null) =>
  json === null ? null : Option.getOrNull(decodeDeployCorrection(json));
const encodeDeployCorrection = (correction: VibeDeployCorrection | null | undefined) =>
  correction ? JSON.stringify(correction) : null;

const ReleaseDbRow = Schema.Struct({
  deployDrain: NullableString,
  deployPaused: NullableString,
  workspaceRoot: NullableString,
  workspaceIdentity: NullableString,
  deployedCommit: Schema.NullOr(VibeDeployedCommit),
  deployNotBefore: Schema.NullOr(IsoDateTime),
  duplicateOf: Schema.NullOr(VibeReleaseId),
  carriedBy: NullableString,
  deploySupersededBy: NullableString,
  deployExecution: Schema.NullOr(Schema.fromJsonString(VibeDeployExecution)),
  releaseId: VibeReleaseId,
  projectId: ProjectId,
  baseBranch: NullableString,
  releaseVersion: NullableString,
  // Read leniently so a value from a newer server never fails the whole row.
  releaseVersionSkip: NullableString,
  status: VibeReleaseStatus,
  autoApproved: Schema.Number,
  itemIds: ItemIdsJson,
  itemTitles: StringsJson,
  landedCommits: StringsJson,
  memberOutcomes: Schema.fromJsonString(Schema.Array(VibeReleaseMemberOutcome)),
  createdAt: IsoDateTime,
  shippedAt: Schema.NullOr(IsoDateTime),
  deployStatus: Schema.NullOr(VibeStoredDeployStatus),
  deployThreadId: Schema.NullOr(ThreadId),
  deploySummary: NullableString,
  deployError: NullableString,
  deployStartedAt: Schema.NullOr(IsoDateTime),
  deployEstimatedCompletionAt: Schema.NullOr(IsoDateTime),
  deployEtaUpdatedAt: Schema.NullOr(IsoDateTime),
  deployCompletedAt: Schema.NullOr(IsoDateTime),
  deployFailureAcknowledgedAt: Schema.NullOr(IsoDateTime),
  deployFailureRepairedAt: Schema.NullOr(IsoDateTime),
  deployFailureRepairedCommit: NullableString,
  deployAbandonedAt: Schema.NullOr(IsoDateTime),
  deployAbandonNote: NullableString,
  deployCorrection: NullableString,
  // Read leniently so a value from a newer server never fails the whole row.
  deployFailureSource: NullableString,
  latestArchivedDeployAttemptId: Schema.NullOr(NonNegativeInt),
  deployPromptMessageId: Schema.NullOr(MessageId),
  deployPromptDispatchedAt: Schema.NullOr(IsoDateTime),
  deployPromptAttempts: NonNegativeInt,
  deployNudgedAt: Schema.NullOr(IsoDateTime),
  deployCrashResumes: NonNegativeInt,
  deployCrashResumedAt: Schema.NullOr(IsoDateTime),
  deployStopIntent: Schema.NullOr(VibeDeployStopIntent),
  deployStopRecordedAt: Schema.NullOr(IsoDateTime),
  deployReconcileToken: NullableString,
  deployReconciledAt: Schema.NullOr(IsoDateTime),
});
type ReleaseDbRow = typeof ReleaseDbRow.Type;
const isVibeReleaseVersionSkip = Schema.is(VibeReleaseVersionSkip);
const isVibeDeployFailureSource = Schema.is(VibeDeployFailureSource);

const toReleaseRecord = (row: ReleaseDbRow): VibeReleaseRecord => ({
  releaseId: row.releaseId,
  workspaceRoot: row.workspaceRoot,
  deployedCommit: row.deployedCommit,
  deployNotBefore: row.deployNotBefore,
  deployDrain: deployDrainOrNull(row.deployDrain),
  ...(row.duplicateOf ? { duplicateOf: row.duplicateOf } : {}),
  carriedBy: row.carriedBy,
  deploySupersededBy: row.deploySupersededBy,
  deployExecution: row.deployExecution,
  workspaceIdentity: row.workspaceIdentity,
  projectId: row.projectId,
  baseBranch: nonEmptyOrNull(row.baseBranch),
  releaseVersion: nonEmptyOrNull(row.releaseVersion) as VibeReleaseRecord["releaseVersion"],
  ...(isVibeReleaseVersionSkip(row.releaseVersionSkip)
    ? { releaseVersionSkip: row.releaseVersionSkip }
    : {}),
  status: row.status,
  autoApproved: row.autoApproved !== 0,
  itemIds: row.itemIds,
  itemTitles: row.itemTitles,
  landedCommits: row.landedCommits,
  memberOutcomes: row.memberOutcomes,
  createdAt: row.createdAt,
  shippedAt: row.shippedAt,
  deployStatus: row.deployStatus,
  ...(row.deployStatus === "running"
    ? (() => {
        const paused = deployPausedOrNull(row.deployPaused);
        return paused ? { deployPaused: paused } : {};
      })()
    : {}),
  deployThreadId: row.deployThreadId,
  deploySummary: nonEmptyOrNull(row.deploySummary),
  deployError: nonEmptyOrNull(row.deployError),
  deployStartedAt: row.deployStartedAt,
  ...(row.deployEstimatedCompletionAt !== null
    ? { deployEstimatedCompletionAt: row.deployEstimatedCompletionAt }
    : {}),
  ...(row.deployEtaUpdatedAt !== null ? { deployEtaUpdatedAt: row.deployEtaUpdatedAt } : {}),
  deployCompletedAt: row.deployCompletedAt,
  deployFailureAcknowledgedAt: row.deployFailureAcknowledgedAt,
  ...(row.deployFailureRepairedAt !== null
    ? { deployFailureRepairedAt: row.deployFailureRepairedAt }
    : {}),
  ...(row.deployFailureRepairedCommit !== null
    ? { deployFailureRepairedCommit: nonEmptyOrNull(row.deployFailureRepairedCommit) }
    : {}),
  ...(row.deployAbandonedAt
    ? {
        deployAbandonedAt: row.deployAbandonedAt,
        deployAbandonNote: nonEmptyOrNull(row.deployAbandonNote),
      }
    : {}),
  ...(() => {
    const correction = deployCorrectionOrNull(row.deployCorrection);
    return correction ? { deployCorrection: correction } : {};
  })(),
  ...(isVibeDeployFailureSource(row.deployFailureSource)
    ? { deployFailureSource: row.deployFailureSource }
    : {}),
  ...(row.latestArchivedDeployAttemptId === null
    ? {}
    : {
        hasPreviousDeployAttempts: true,
        latestArchivedDeployAttemptId: row.latestArchivedDeployAttemptId,
      }),
  deployPromptMessageId: row.deployPromptMessageId,
  deployPromptDispatchedAt: row.deployPromptDispatchedAt,
  deployPromptAttempts: row.deployPromptAttempts,
  deployNudgedAt: row.deployNudgedAt,
  deployCrashResumes: row.deployCrashResumes,
  deployCrashResumedAt: row.deployCrashResumedAt,
  ...(row.deployStopIntent !== null ? { deployStopIntent: row.deployStopIntent } : {}),
  ...(row.deployStopRecordedAt !== null ? { deployStopRecordedAt: row.deployStopRecordedAt } : {}),
  ...(row.deployReconcileToken !== null ? { deployReconcileToken: row.deployReconcileToken } : {}),
  ...(row.deployReconciledAt !== null ? { deployReconciledAt: row.deployReconciledAt } : {}),
});

const ItemDbRow = Schema.Struct({
  keepWorktree: Schema.Number,
  reset: Schema.NullOr(Schema.fromJsonString(VibeItemResetState)),
  repositoryRoot: NullableString,
  releaseTargetBranch: NullableString,
  itemId: VibeItemId,
  projectId: ProjectId,
  title: Schema.String,
  description: Schema.String,
  deployRecovery: Schema.NullOr(Schema.fromJsonString(VibeDeployRecovery)),
  mergeResolution: Schema.NullOr(Schema.fromJsonString(VibeMergeResolution)),
  status: VibeItemStatus,
  position: Schema.Number,
  workerThreadId: Schema.NullOr(ThreadId),
  advisorThreadId: Schema.NullOr(ThreadId),
  workspaceKind: Schema.NullOr(VibeWorkspaceKind),
  branch: NullableString,
  baseBranch: NullableString,
  worktreePath: NullableString,
  reviewRound: NonNegativeInt,
  reviewRoundLimit: NonNegativeInt,
  reviewInvalidatedThroughRound: Schema.NullOr(NonNegativeInt),
  activeReviewId: NullableString,
  promptSeq: NonNegativeInt,
  promptText: NullableString,
  promptMessageId: Schema.NullOr(MessageId),
  promptDispatchedAt: Schema.NullOr(IsoDateTime),
  promptAttempts: NonNegativeInt,
  builderNudges: NonNegativeInt,
  resumeNote: NullableString,
  submittedSummary: NullableString,
  submittedAt: Schema.NullOr(IsoDateTime),
  resumeReviewId: Schema.NullOr(VibeReviewId),
  briefChangedAt: Schema.NullOr(IsoDateTime),
  restartCutAt: Schema.NullOr(IsoDateTime),
  preemptedAt: Schema.NullOr(IsoDateTime),
  advisorPromptMessageId: Schema.NullOr(MessageId),
  advisorPromptDispatchedAt: Schema.NullOr(IsoDateTime),
  advisorPromptAttempts: NonNegativeInt,
  advisorReason: Schema.NullOr(VibeAdvisorReason),
  attentionKind: Schema.NullOr(VibeAttentionKind),
  attentionMessage: NullableString,
  attentionAt: Schema.NullOr(IsoDateTime),
  attentionResumeStatus: Schema.NullOr(VibeAttentionResumeStatus),
  reviewerEditPause: Schema.NullOr(Schema.fromJsonString(VibeReviewerEditPause)),
  mergeAfter: NullableString,
  mergeGroupId: Schema.NullOr(VibeMergeGroupId),
  mergedWork: Schema.NullOr(Schema.fromJsonString(Schema.Array(VibeMergedWork))),
  lineNumberedCriteria: Schema.Number,
  mergeStoppedBy: NullableString,
  releaseAudit: Schema.NullOr(Schema.fromJsonString(VibeReleaseAudit)),
  inspection: Schema.NullOr(Schema.fromJsonString(Inspection)),
  reviewAcknowledgment: Schema.NullOr(Schema.fromJsonString(VibeCheckoutSnapshot)),
  mergedCommit: NullableString,
  acceptedReleaseId: Schema.NullOr(VibeReleaseId),
  ownerAcceptedFingerprint: NullableString,
  releaseApprovedAt: Schema.NullOr(IsoDateTime),
  releaseThreadId: Schema.NullOr(ThreadId),
  releaseDecision: Schema.NullOr(Schema.Literals(["approved", "changes-requested"])),
  releaseSummary: NullableString,
  releaseVersion: NullableString,
  mergePriority: Schema.Number,
  releasePromptMessageId: Schema.NullOr(MessageId),
  releasePromptDispatchedAt: Schema.NullOr(IsoDateTime),
  releasePromptAttempts: NonNegativeInt,
  releaseWorkspaceFingerprint: NullableString,
  releaseNudgedAt: Schema.NullOr(IsoDateTime),
  releaseConflictFiles: StringsJson,
  itemType: Schema.NullOr(VibeItemType),
  priority: Schema.NullOr(VibeItemPriority),
  tags: TagsJson,
  attachments: AttachmentsJson,
  requiredResources: RequiredResourcesJson,
  builderModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  advisorModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  reviewerModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  releaseModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  fastMode: Schema.NullOr(Schema.Number),
  priorityResourceAllocation: Schema.Number,
  skipReview: Schema.Number,
  schedule: Schema.NullOr(Schema.fromJsonString(VibeItemSchedule)),
  schedulePaused: Schema.Number,
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastTriggeredAt: Schema.NullOr(IsoDateTime),
  scheduleRunCount: NonNegativeInt,
  workerActivityState: Schema.NullOr(VibeWorkerActivityState),
  lastWorkerActivityAt: Schema.NullOr(IsoDateTime),
  consecutiveInterruptCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
});
type ItemDbRow = typeof ItemDbRow.Type;

const NoteDbRow = Schema.Struct({
  noteId: VibeNoteId,
  itemId: VibeItemId,
  kind: VibeNoteKind,
  text: Schema.String,
  createdAt: IsoDateTime,
  repeatCount: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  firstCreatedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  lastOccurredAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  recentTimestampsJson: Schema.optionalKey(NullableString),
});

const decodeNoteRecentTimestamps = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const decodeIsoDateTime = Schema.decodeUnknownOption(IsoDateTime);

const OwnerDecisionDbRow = Schema.Struct({
  decisionId: Schema.String,
  itemId: VibeItemId,
  threadId: ThreadId,
  requestId: Schema.String,
  role: VibeQuestionRole,
  scheduleRun: Schema.Number,
  questions: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        header: Schema.String,
        question: Schema.String,
        options: Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.String })),
        multiSelect: Schema.Boolean,
      }),
    ),
  ),
  criteria: Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
  askedAt: Schema.String,
  answers: Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  ),
  answeredAt: Schema.String,
  answeredSequence: Schema.Number,
  messageId: Schema.NullOr(MessageId),
  reversed: Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
});

function toVibeNote(row: typeof NoteDbRow.Type): VibeNote {
  const repeatCount = row.repeatCount ?? null;
  if (repeatCount === null || repeatCount <= 1) {
    return {
      noteId: row.noteId,
      itemId: row.itemId,
      kind: row.kind,
      text: row.text,
      createdAt: row.createdAt,
    };
  }
  const decoded = row.recentTimestampsJson
    ? Option.getOrUndefined(decodeNoteRecentTimestamps(row.recentTimestampsJson))
    : undefined;
  const filtered: Array<IsoDateTime> = [];
  for (const entry of decoded ?? []) {
    const parsed = decodeIsoDateTime(entry);
    if (Option.isSome(parsed)) {
      filtered.push(parsed.value);
    }
  }
  const recentTimestamps = filtered.length > 0 ? filtered.slice(-10) : undefined;
  return {
    noteId: row.noteId,
    itemId: row.itemId,
    kind: row.kind,
    text: row.text,
    createdAt: row.createdAt,
    repeatCount,
    ...(row.firstCreatedAt != null ? { firstCreatedAt: row.firstCreatedAt } : {}),
    ...(row.lastOccurredAt != null ? { lastOccurredAt: row.lastOccurredAt } : {}),
    ...(recentTimestamps !== undefined ? { recentTimestamps } : {}),
  };
}

const ReviewDbRow = Schema.Struct({
  reviewId: VibeReviewId,
  itemId: VibeItemId,
  round: NonNegativeInt,
  reviewerThreadId: ThreadId,
  status: VibeReviewStatus,
  targetGrade: VibeGrade,
  fastMode: Schema.Number,
  evidence: Schema.NullOr(Schema.fromJsonString(VibeReviewEvidence)),
  grades: Schema.fromJsonString(Schema.Array(VibeDisciplineGrade)),
  summary: NullableString,
  reviewedCommit: NullableString,
  workspaceFingerprint: NullableString,
  promptMessageId: MessageId,
  promptDispatchedAt: Schema.NullOr(IsoDateTime),
  promptAttempts: NonNegativeInt,
  nudgedAt: Schema.NullOr(IsoDateTime),
  gradedAt: Schema.NullOr(IsoDateTime),
  questionLeftOpenAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
type ReviewDbRow = typeof ReviewDbRow.Type;

const nonEmptyOrNull = (value: string | null) =>
  value !== null && value.trim().length > 0 ? value : null;

// Older notices attributed every interruption to a person, even provider timeouts.
const attentionText = (row: Pick<ItemDbRow, "attentionMessage" | "attentionKind">) =>
  row.attentionKind === "stopped" &&
  row.attentionMessage === "Someone stopped the agent in its chat."
    ? "The agent was interrupted. The original notice didn’t record why."
    : nonEmptyOrNull(row.attentionMessage);

const decodeMergeAfter = Schema.decodeUnknownOption(Schema.fromJsonString(VibeMergeAfter));
const decodeActor = Schema.decodeUnknownOption(Schema.fromJsonString(VibeActor));

/** A hold this build cannot read stays a hold until someone releases it, never an early merge. */
const mergeAfterOf = (row: Pick<ItemDbRow, "mergeAfter" | "updatedAt">): VibeMergeAfter | null =>
  row.mergeAfter === null
    ? null
    : Option.getOrElse(decodeMergeAfter(row.mergeAfter), () => ({
        condition: { kind: "release" },
        mergeWhenMet: false,
        setAt: row.updatedAt,
      }));

const MergeGroupDbRow = Schema.Struct({
  ...VibeMergeGroupRecord.fields,
  setBy: NullableString,
  candidate: NullableString,
});

const decodeMergeGroupCandidate = Schema.decodeUnknownOption(
  Schema.fromJsonString(VibeMergeGroupCandidate),
);

const toMergeGroupRecord = (row: typeof MergeGroupDbRow.Type): VibeMergeGroupRecord => ({
  ...row,
  setBy: row.setBy === null ? null : Option.getOrNull(decodeActor(row.setBy)),
  // One this build cannot read is built again; members that landed with it are found in the target.
  candidate:
    row.candidate === null ? null : Option.getOrNull(decodeMergeGroupCandidate(row.candidate)),
});

const MERGE_WAIT_COLUMNS = `
  seq,
  project_id AS "projectId",
  item_id AS "itemId",
  target_item_id AS "targetItemId",
  target_item_title AS "targetItemTitle",
  reason,
  state,
  resolution,
  outcome,
  merged_commit AS "mergedCommit",
  merged_branch AS "mergedBranch",
  requested_at AS "requestedAt",
  ready_at AS "readyAt",
  kind,
  chat_thread_id AS "chatThreadId",
  chat_environment_id AS "chatEnvironmentId",
  chat_computer AS "chatComputer",
  until_at AS "untilAt",
  latest_at AS "latestAt",
  set_by_json AS "setByJson",
  criteria_json AS "criteriaJson"
`;

interface MergeWaitDbRow {
  readonly seq: number;
  readonly projectId: string;
  readonly itemId: string;
  readonly targetItemId: string;
  readonly targetItemTitle: string;
  readonly reason: string | null;
  readonly state: VibeItemMergeWaitState;
  readonly resolution: VibeItemMergeWaitResolution | null;
  readonly outcome: VibeWaitOutcome | null;
  readonly mergedCommit: string | null;
  readonly mergedBranch: string | null;
  readonly requestedAt: string;
  readonly readyAt: string | null;
  readonly kind: VibeMergeWaitRow["kind"];
  readonly chatThreadId: string | null;
  readonly chatEnvironmentId: string | null;
  readonly chatComputer: string | null;
  readonly untilAt: string | null;
  readonly latestAt: string | null;
  readonly setByJson: string | null;
  readonly criteriaJson: string | null;
}

const decodeWaitActor = Schema.decodeUnknownOption(Schema.fromJsonString(VibeWaitActor));
const decodeWaitCriteria = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(VibeItemWaitCriterion)),
);
const isoOrNull = (value: string | null) => (value ? IsoDateTime.make(value) : null);

const toMergeWaitRow = (row: MergeWaitDbRow): VibeMergeWaitRow => ({
  seq: Number(row.seq),
  projectId: ProjectId.make(row.projectId),
  itemId: VibeItemId.make(row.itemId),
  targetItemId: VibeItemId.make(row.targetItemId),
  targetItemTitle: row.targetItemTitle,
  reason: row.reason,
  state: row.state,
  resolution: row.resolution,
  outcome: row.outcome,
  mergedCommit: row.mergedCommit,
  mergedBranch: row.mergedBranch,
  requestedAt: IsoDateTime.make(row.requestedAt),
  readyAt: isoOrNull(row.readyAt),
  kind: row.kind,
  chat: row.chatThreadId
    ? {
        threadId: ThreadId.make(row.chatThreadId),
        environmentId: row.chatEnvironmentId ? EnvironmentId.make(row.chatEnvironmentId) : null,
        computer: row.chatComputer,
      }
    : null,
  until: isoOrNull(row.untilAt),
  latestAt: isoOrNull(row.latestAt),
  setBy: Option.getOrNull(decodeWaitActor(row.setByJson)),
  criteria: Option.getOrElse(decodeWaitCriteria(row.criteriaJson), () => []),
});

/**
 * A queued ticket that waits keeps its place, and nothing starts it. A wait that ended is first
 * folded into the ticket's next prompt by `reconcileMergeWaitsTx`, so its row holds the start too.
 */
const HAS_WAIT =
  "EXISTS (SELECT 1 FROM vibe_merge_waits AS w WHERE w.item_id = vibe_items.item_id)";
const WAITING_FOR_SOMETHING = `EXISTS (
  SELECT 1 FROM vibe_merge_waits AS w
  WHERE w.item_id = vibe_items.item_id AND w.state = 'waiting'
)`;

/**
 * `delivered` asks the chat itself whether the prompt that carries a message reached the agent, as
 * `hasDeliveredBuilderPrompt` does, because a restart can fall between saving a prompt and sending it.
 */
const HELD_MESSAGE_COLUMNS = `
  held.message_id AS "messageId",
  held.item_id AS "itemId",
  held.sender_thread_id AS "senderThreadId",
  held.sender_title AS "senderTitle",
  held.text,
  held.waited_for AS "waitedFor",
  held.created_at AS "createdAt",
  held.carried_by AS "carriedBy",
  held.carried_by IS NOT NULL AND (
    EXISTS (
      SELECT 1 FROM projection_turns
      WHERE thread_id = held.carried_thread_id AND turn_id IS NOT NULL
        AND pending_message_id = held.carried_by
    )
    OR EXISTS (
      SELECT 1 FROM thread_work_obligations
      WHERE thread_id = held.carried_thread_id AND kind = 'active-turn-recovery'
        AND state = 'completed' AND blocked_reason IS NULL
        AND source_turn_id = '${ACTIVE_TURN_WORK_SOURCE_PREFIX}' || held.carried_by
    )
    OR EXISTS (
      SELECT 1 FROM projection_thread_activities
      WHERE thread_id = held.carried_thread_id AND kind = 'message.delivered'
        AND json_extract(payload_json, '$.messageId') = held.carried_by
    )
  ) AS delivered
`;

interface HeldMessageDbRow {
  readonly messageId: string;
  readonly itemId: string;
  readonly senderThreadId: string;
  readonly senderTitle: string | null;
  readonly text: string;
  readonly waitedFor: string;
  readonly createdAt: string;
  readonly carriedBy: string | null;
  readonly delivered: number;
}

const toHeldMessageRow = (row: HeldMessageDbRow): VibeHeldMessageRow => ({
  messageId: MessageId.make(row.messageId),
  itemId: VibeItemId.make(row.itemId),
  senderThreadId: ThreadId.make(row.senderThreadId),
  senderTitle: row.senderTitle,
  text: row.text,
  waitedFor: row.waitedFor,
  createdAt: IsoDateTime.make(row.createdAt),
  carriedBy: row.carriedBy ? MessageId.make(row.carriedBy) : null,
  delivered: Number(row.delivered) === 1,
});

/** SQL for `isVibeMergeHeld`: a merge hold whose condition is not met yet. */
const mergeHeld = (table = "") =>
  `(${table}merge_after_json IS NOT NULL AND (CASE WHEN json_valid(${table}merge_after_json)` +
  ` THEN json_extract(${table}merge_after_json, '$.metAt') END) IS NULL)`;
const MERGE_HELD = mergeHeld();

/** SQL for `isVibeContained`: work another ticket brings along, so nothing may start it. */
const CONTAINED =
  "(merge_after_json IS NOT NULL AND json_valid(merge_after_json)" +
  " AND json_extract(merge_after_json, '$.condition.kind') = 'contained'" +
  " AND json_extract(merge_after_json, '$.brokenAt') IS NULL" +
  " AND json_extract(merge_after_json, '$.metAt') IS NULL)";

const toItemRecord = (row: ItemDbRow): VibeItemRecord => {
  const attentionMessage = attentionText(row);
  const mergeAfter = mergeAfterOf(row);
  const stoppedBy =
    row.mergeStoppedBy === null ? null : Option.getOrNull(decodeActor(row.mergeStoppedBy));
  return {
    itemId: row.itemId,
    projectId: row.projectId,
    title: row.title as VibeItemRecord["title"],
    keepWorktree: !!row.keepWorktree,
    ...(row.reset === null ? {} : { reset: row.reset }),
    description: row.description,
    ...(row.deployRecovery === null ? {} : { deployRecovery: row.deployRecovery }),
    ...(row.mergeResolution === null ? {} : { mergeResolution: row.mergeResolution }),
    status: row.status,
    position: row.position,
    workerThreadId: row.workerThreadId,
    advisorThreadId: row.advisorThreadId,
    workspaceKind: row.workspaceKind,
    repositoryRoot: row.repositoryRoot,
    releaseTargetBranch: row.releaseTargetBranch,
    branch: nonEmptyOrNull(row.branch) as VibeItemRecord["branch"],
    baseBranch: nonEmptyOrNull(row.baseBranch) as VibeItemRecord["baseBranch"],
    worktreePath: nonEmptyOrNull(row.worktreePath) as VibeItemRecord["worktreePath"],
    reviewRound: row.reviewRound,
    reviewRoundLimit: row.reviewRoundLimit,
    reviewInvalidatedThroughRound: row.reviewInvalidatedThroughRound,
    submittedSummary: row.submittedSummary,
    attention:
      row.attentionKind !== null && attentionMessage !== null && row.attentionAt !== null
        ? {
            kind: row.attentionKind,
            message: attentionMessage as NonNullable<VibeItemRecord["attention"]>["message"],
            at: row.attentionAt,
            ...(row.attentionResumeStatus !== null
              ? { resumeStatus: row.attentionResumeStatus }
              : {}),
            ...(row.reviewerEditPause !== null ? { reviewerEditPause: row.reviewerEditPause } : {}),
            ...(stoppedBy !== null ? { stoppedBy } : {}),
          }
        : null,
    ...(mergeAfter === null ? {} : { mergeAfter }),
    ...(row.mergeGroupId === null ? {} : { mergeGroupId: row.mergeGroupId }),
    ...(row.mergedWork === null ? {} : { mergedWork: row.mergedWork }),
    ...(row.lineNumberedCriteria === 0 ? {} : { lineNumberedCriteria: true }),
    mergedCommit: nonEmptyOrNull(row.mergedCommit) as VibeItemRecord["mergedCommit"],
    ...(row.acceptedReleaseId ? { acceptedReleaseId: row.acceptedReleaseId } : {}),
    ...(row.ownerAcceptedFingerprint
      ? { ownerAcceptedFingerprint: row.ownerAcceptedFingerprint }
      : {}),
    releaseApprovedAt: row.releaseApprovedAt,
    releaseThreadId: row.releaseThreadId,
    releaseDecision: row.releaseDecision,
    releaseSummary: row.releaseSummary,
    releaseVersion: nonEmptyOrNull(row.releaseVersion) as VibeItemRecord["releaseVersion"],
    mergePriority: row.mergePriority !== 0,
    itemType: row.itemType,
    priority: row.priority,
    tags: row.tags,
    attachments: row.attachments,
    ...(row.requiredResources.length > 0 ? { requiredResources: row.requiredResources } : {}),
    builderModelSelection: row.builderModelSelection,
    advisorModelSelection: row.advisorModelSelection,
    reviewerModelSelection: row.reviewerModelSelection,
    releaseModelSelection: row.releaseModelSelection,
    fastMode: row.fastMode === null ? null : row.fastMode !== 0,
    ...(row.priorityResourceAllocation !== 0 ? { priorityResourceAllocation: true } : {}),
    ...(row.skipReview !== 0 ? { skipReview: true } : {}),
    schedule: row.schedule,
    nextRunAt: row.nextRunAt,
    lastTriggeredAt: row.lastTriggeredAt,
    scheduleRunCount: row.scheduleRunCount,
    workerActivityState:
      row.status === "needs-you" && row.workerActivityState === "retrying"
        ? null
        : row.workerActivityState,
    lastWorkerActivityAt: row.lastWorkerActivityAt,
    consecutiveInterruptCount: row.consecutiveInterruptCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    activeReviewId: row.activeReviewId,
    promptSeq: row.promptSeq,
    promptText: row.promptText,
    promptMessageId: row.promptMessageId,
    promptDispatchedAt: row.promptDispatchedAt,
    promptAttempts: row.promptAttempts,
    ...(row.builderNudges > 0 ? { builderNudges: row.builderNudges } : {}),
    resumeNote: row.resumeNote,
    submittedAt: row.submittedAt,
    ...(row.resumeReviewId ? { resumeReviewId: row.resumeReviewId } : {}),
    ...(row.restartCutAt ? { restartCutAt: row.restartCutAt } : {}),
    ...(row.preemptedAt ? { preemptedAt: row.preemptedAt } : {}),
    ...(row.briefChangedAt ? { briefChangedAt: row.briefChangedAt } : {}),
    advisorPromptMessageId: row.advisorPromptMessageId,
    advisorPromptDispatchedAt: row.advisorPromptDispatchedAt,
    advisorPromptAttempts: row.advisorPromptAttempts,
    advisorReason: row.advisorReason,
    releasePromptMessageId: row.releasePromptMessageId,
    releasePromptDispatchedAt: row.releasePromptDispatchedAt,
    releasePromptAttempts: row.releasePromptAttempts,
    ...(row.inspection ? { inspection: row.inspection } : {}),
    ...(row.reviewAcknowledgment ? { reviewAcknowledgment: row.reviewAcknowledgment } : {}),
    ...(row.releaseAudit !== null ? { releaseAudit: row.releaseAudit } : {}),
    releaseWorkspaceFingerprint: row.releaseWorkspaceFingerprint,
    releaseNudgedAt: row.releaseNudgedAt,
    releaseConflictFiles: row.releaseConflictFiles,
  };
};

const toReviewRecord = ({ fastMode, ...row }: ReviewDbRow): VibeReviewRecord => ({
  ...row,
  // Standard rounds omit the key so their payloads stay unchanged.
  ...(fastMode !== 0 ? { fastMode: true } : {}),
  reviewedCommit: nonEmptyOrNull(row.reviewedCommit) as VibeReviewRecord["reviewedCommit"],
});

const mapStoreError = (operation: string) => (cause: unknown) =>
  Schema.isSchemaError(cause)
    ? toPersistenceDecodeError(`${operation}:decode`)(cause)
    : toPersistenceSqlError(`${operation}:query`)(cause);

/** `vibeItemPriorityRank` in SQL. */
const priorityRank = (table = "") =>
  `CASE ${table}priority WHEN 'blocker' THEN 0 WHEN 'high' THEN 1 WHEN 'low' THEN 3 ELSE 2 END`;

/** `hasVibePriorityAllocation` in SQL. */
const isAllocated = (table = "") =>
  `(${table}priority_resource_allocation = 1` +
  ` OR (CASE WHEN json_valid(${table}schedule_json) THEN json_extract(${table}schedule_json, '$.priority') END) IS 1)`;

/** Whether the owner set `field` on the ticket's board hold, as a deploy recovery or a merge. */
const holdFieldUnset = (field: string, table = "") =>
  `(CASE WHEN json_valid(${table}deploy_recovery_json) THEN json_extract(${table}deploy_recovery_json, '$.${field}') END) IS NULL` +
  ` AND (CASE WHEN json_valid(${table}merge_resolution_json) THEN json_extract(${table}merge_resolution_json, '$.${field}') END) IS NULL`;

/** `vibeBoardBlockerKind` in SQL: true for a ticket that holds its board and can run. */
const isBoardBlocker = (table = "") =>
  `(${table}merge_priority = 1` +
  ` AND NOT ${mergeHeld(table)}` +
  ` AND ${table}status IN (${VIBE_BOARD_HOLDING_STATUSES.map((status) => `'${status}'`).join(", ")})` +
  ` AND ${holdFieldUnset("holdVetoedAt", table)}` +
  ` AND ${holdFieldUnset("holdStoppedAt", table)}` +
  // A merge blocker has no recovery at all, so only an explicit null means "no Git target".
  ` AND (CASE WHEN json_valid(${table}deploy_recovery_json) THEN` +
  ` json_extract(${table}deploy_recovery_json, '$.capacityHold') IS 1` +
  ` OR json_type(${table}deploy_recovery_json, '$.targetBranch') IS 'null' END) IS NOT 1)`;

/**
 * `vibePlaceInLine` in SQL, lowest first. Queries that sort by it already leave out paused
 * schedules and runs that are not due.
 */
const placeInLine = (table = "") =>
  `CASE WHEN ${isBoardBlocker(table)} THEN 0` +
  ` WHEN ${isAllocated(table)} THEN 1 + CASE WHEN ${table}priority IS NULL THEN 4 ELSE ${priorityRank(table)} END` +
  ` ELSE ${VIBE_ORDINARY_PLACE_IN_LINE} + ${priorityRank(table)} END`;

/** The same, but with every ordinary ticket level, for a line that sorts those its own way. */
const goesFirstInLine = (table = "") =>
  `MIN(${placeInLine(table)}, ${VIBE_ORDINARY_PLACE_IN_LINE})`;

const ITEM_COLUMNS = `
  repository_root AS "repositoryRoot",
  release_target_branch AS "releaseTargetBranch",
  item_id AS "itemId",
  project_id AS "projectId",
  title,
  description,
  deploy_recovery_json AS "deployRecovery",
  merge_resolution_json AS "mergeResolution",
  status,
  position,
  worker_thread_id AS "workerThreadId",
  advisor_thread_id AS "advisorThreadId",
  workspace_kind AS "workspaceKind",
  branch,
  base_branch AS "baseBranch",
  worktree_path AS "worktreePath",
  keep_worktree AS "keepWorktree",
  reset_json AS "reset",
  review_round AS "reviewRound",
  review_round_limit AS "reviewRoundLimit",
  review_invalidated_through_round AS "reviewInvalidatedThroughRound",
  active_review_id AS "activeReviewId",
  prompt_seq AS "promptSeq",
  prompt_text AS "promptText",
  prompt_message_id AS "promptMessageId",
  prompt_dispatched_at AS "promptDispatchedAt",
  prompt_attempts AS "promptAttempts",
  builder_nudges AS "builderNudges",
  resume_note AS "resumeNote",
  submitted_summary AS "submittedSummary",
  submitted_at AS "submittedAt",
  resume_review_id AS "resumeReviewId",
  restart_cut_at AS "restartCutAt",
  preempted_at AS "preemptedAt",
  brief_changed_at AS "briefChangedAt",
  advisor_prompt_message_id AS "advisorPromptMessageId",
  advisor_prompt_dispatched_at AS "advisorPromptDispatchedAt",
  advisor_prompt_attempts AS "advisorPromptAttempts",
  advisor_reason AS "advisorReason",
  attention_kind AS "attentionKind",
  attention_message AS "attentionMessage",
  attention_at AS "attentionAt",
  attention_resume_status AS "attentionResumeStatus",
  reviewer_edit_pause_json AS "reviewerEditPause",
  merge_after_json AS "mergeAfter",
  merge_group_id AS "mergeGroupId",
  merged_work_json AS "mergedWork",
  line_numbered_criteria AS "lineNumberedCriteria",
  merge_stopped_by_json AS "mergeStoppedBy",
  release_audit_json AS "releaseAudit",
  inspection_json AS "inspection",
  review_acknowledgment_json AS "reviewAcknowledgment",
  merged_commit AS "mergedCommit",
  accepted_release_id AS "acceptedReleaseId",
  owner_accepted_fingerprint AS "ownerAcceptedFingerprint",
  release_approved_at AS "releaseApprovedAt",
  release_thread_id AS "releaseThreadId",
  release_decision AS "releaseDecision",
  release_summary AS "releaseSummary",
  release_version AS "releaseVersion",
  merge_priority AS "mergePriority",
  release_prompt_message_id AS "releasePromptMessageId",
  release_prompt_dispatched_at AS "releasePromptDispatchedAt",
  release_prompt_attempts AS "releasePromptAttempts",
  release_workspace_fingerprint AS "releaseWorkspaceFingerprint",
  release_nudged_at AS "releaseNudgedAt",
  release_conflict_files_json AS "releaseConflictFiles",
  item_type AS "itemType",
  priority,
  tags_json AS "tags",
  attachments_json AS "attachments",
  required_resources_json AS "requiredResources",
  builder_model_selection_json AS "builderModelSelection",
  advisor_model_selection_json AS "advisorModelSelection",
  reviewer_model_selection_json AS "reviewerModelSelection",
  release_model_selection_json AS "releaseModelSelection",
  fast_mode AS "fastMode",
  priority_resource_allocation AS "priorityResourceAllocation",
  skip_review AS "skipReview",
  schedule_json AS "schedule",
  schedule_paused AS "schedulePaused",
  next_run_at AS "nextRunAt",
  last_triggered_at AS "lastTriggeredAt",
  schedule_run_count AS "scheduleRunCount",
  worker_activity_state AS "workerActivityState",
  last_worker_activity_at AS "lastWorkerActivityAt",
  consecutive_interrupt_count AS "consecutiveInterruptCount",
  created_at AS "createdAt",
  updated_at AS "updatedAt",
  started_at AS "startedAt",
  completed_at AS "completedAt"
`;

const REVIEW_COLUMNS = `
  review_id AS "reviewId",
  item_id AS "itemId",
  round,
  reviewer_thread_id AS "reviewerThreadId",
  status,
  target_grade AS "targetGrade",
  fast_mode AS "fastMode",
  evidence_json AS evidence,
  grades_json AS "grades",
  summary,
  reviewed_commit AS "reviewedCommit",
  workspace_fingerprint AS "workspaceFingerprint",
  prompt_message_id AS "promptMessageId",
  prompt_dispatched_at AS "promptDispatchedAt",
  prompt_attempts AS "promptAttempts",
  nudged_at AS "nudgedAt",
  graded_at AS "gradedAt",
  question_left_open_at AS "questionLeftOpenAt",
  created_at AS "createdAt",
  completed_at AS "completedAt"
`;

const BOARD_COLUMNS = `
  git_repo_path AS "gitRepoPath",
  deploy_workspace_path AS "deployWorkspacePath",
  scoped_settings AS "scopedSettings",
  project_id AS "projectId",
  status,
  snoozed_until AS "snoozedUntil",
  max_concurrent_agents AS "maxConcurrentAgents",
  target_grade AS "targetGrade",
  max_review_rounds AS "maxReviewRounds",
  model_selection_json AS "modelSelection",
  advisor_model_selection_json AS "advisorModelSelection",
  reviewer_model_selection_json AS "reviewerModelSelection",
  release_model_selection_json AS "releaseModelSelection",
  release_approval AS "releaseApproval",
  target_branch AS "targetBranch",
  auto_release_review AS "autoReleaseReview",
  deploy_queue_policy AS "deployQueuePolicy", auto_deploy_settle_minutes AS "autoDeploySettleMinutes",
  deploy_mode AS "deployMode",
  deploy_workflow_files_json AS "deployWorkflowFiles",
  deploy_prompt AS "deployPrompt",
  deploy_model_selection_json AS "deployModelSelection",
  auto_dequeue AS "autoDequeue",
  auto_dequeue_resumes_at AS "autoDequeueResumesAt",
  reuse_chats AS "reuseChats",
  fast_mode AS "fastMode",
  fast_release AS "fastRelease",
  keep_worktree_default AS "keepWorktreeDefault",
  worktrees_dir AS "worktreesDir",
  worktree_reserve_bytes AS "worktreeReserveBytes",
  use_backup_worktrees AS "useBackupWorktrees",
  former_worktrees_dirs_json AS "formerWorktreesDirs",
  tag_styles_json AS "tagStyles",
  allowed_tags_json AS "allowedTags",
  host_resources_json AS "hostResources",
  steering_thread_id AS "steeringThreadId",
  steering_started_at AS "steeringStartedAt",
  steering_prompt_summary AS "steeringPromptSummary",
  steering_active AS "steeringActive",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

const RELEASE_COLUMNS = `
  duplicate_of AS "duplicateOf",
  workspace_root AS "workspaceRoot",
  deployed_commit AS "deployedCommit", deploy_not_before AS "deployNotBefore", carried_by AS "carriedBy",
  deploy_drain_json AS "deployDrain",
  deploy_paused_json AS "deployPaused",
  deploy_superseded_by AS "deploySupersededBy",
  deploy_execution_json AS "deployExecution",
  workspace_identity AS "workspaceIdentity",
  release_id AS "releaseId",
  project_id AS "projectId",
  base_branch AS "baseBranch",
  release_version AS "releaseVersion",
  release_version_skip AS "releaseVersionSkip",
  status,
  auto_approved AS "autoApproved",
  item_ids_json AS "itemIds",
  item_titles_json AS "itemTitles",
  landed_commits_json AS "landedCommits",
  member_outcomes_json AS "memberOutcomes",
  created_at AS "createdAt",
  shipped_at AS "shippedAt",
  deploy_status AS "deployStatus",
  deploy_thread_id AS "deployThreadId",
  deploy_summary AS "deploySummary",
  deploy_error AS "deployError",
  deploy_started_at AS "deployStartedAt",
  deploy_estimated_completion_at AS "deployEstimatedCompletionAt",
  deploy_eta_updated_at AS "deployEtaUpdatedAt",
  deploy_completed_at AS "deployCompletedAt",
  deploy_failure_acknowledged_at AS "deployFailureAcknowledgedAt",
  deploy_failure_repaired_at AS "deployFailureRepairedAt",
  deploy_failure_repaired_commit AS "deployFailureRepairedCommit",
  deploy_abandoned_at AS "deployAbandonedAt",
  deploy_abandon_note AS "deployAbandonNote",
  deploy_correction_json AS "deployCorrection",
  deploy_failure_source AS "deployFailureSource",
  deploy_prompt_message_id AS "deployPromptMessageId",
  deploy_prompt_dispatched_at AS "deployPromptDispatchedAt",
  deploy_prompt_attempts AS "deployPromptAttempts",
  deploy_nudged_at AS "deployNudgedAt",
  deploy_crash_resumes AS "deployCrashResumes",
  deploy_crash_resumed_at AS "deployCrashResumedAt",
  deploy_stop_intent AS "deployStopIntent",
  deploy_stop_recorded_at AS "deployStopRecordedAt",
  deploy_reconcile_token AS "deployReconcileToken",
  deploy_reconciled_at AS "deployReconciledAt",
  (SELECT attempts.attempt_id FROM vibe_deploy_attempts AS attempts
    WHERE attempts.release_id = vibe_releases.release_id
    ORDER BY attempts.attempt_id DESC LIMIT 1) AS "latestArchivedDeployAttemptId"
`;

interface ImageBlock {
  readonly attachmentId: string;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const imageBlocksIn = (result: unknown): ReadonlyArray<ImageBlock> => {
  const content = asRecord(result)?.content;
  if (!Array.isArray(content)) return [];
  const blocks: Array<ImageBlock> = [];
  for (const block of content) {
    const record = asRecord(block);
    if (record?.type === "image" && typeof record.attachmentId === "string") {
      const attachmentId = record.attachmentId.trim();
      // Attachment ids are generated by the host; anything else is not ours to serve.
      if (/^[\w.:-]{1,200}$/u.test(attachmentId)) blocks.push({ attachmentId });
    }
  }
  return blocks;
};

/** Image references a stored tool result carries, with a short title for each. */
export function extractToolResultImages(
  payloadJson: string,
): ReadonlyArray<{ readonly attachmentId: string; readonly title: string | null }> {
  if (payloadJson.length > IMAGE_PAYLOAD_MAX_CHARS) return [];
  let payload: unknown;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    return [];
  }
  const payloadRecord = asRecord(payload);
  const data = asRecord(payloadRecord?.data);
  if (!data) return [];
  const item = asRecord(data.item);
  const blocks = [...imageBlocksIn(data.result), ...imageBlocksIn(item?.result)];
  if (blocks.length === 0) return [];
  const input = asRecord(data.input);
  const args = asRecord(data.arguments);
  const rawFilePath = [
    input?.file_path,
    input?.path,
    args?.Path,
    args?.path,
    data.savedPath,
    data.saved_path,
    data.path,
    item?.savedPath,
    item?.saved_path,
    item?.path,
  ].find((value): value is string => typeof value === "string" && value.trim().length > 0);
  const fileName = rawFilePath?.trim().split(/[\\/]/u).pop()?.trim() || null;
  const fallbackToolLabel =
    [data.toolName, item?.tool]
      .find((value): value is string => typeof value === "string" && value.trim().length > 0)
      ?.trim() ?? null;
  const generatedLabel =
    item?.type === "imageGeneration" || item?.type === "image_generation_call"
      ? "Generated image"
      : null;
  const payloadTitle =
    typeof payloadRecord?.title === "string" && payloadRecord.title.trim().length > 0
      ? payloadRecord.title.trim()
      : null;
  // Codex names its files `exec-<uuid>.png`, which tells a person nothing.
  const readableFileName =
    generatedLabel && fileName && MACHINE_FILE_NAME_PATTERN.test(fileName) ? null : fileName;
  const title = readableFileName ?? fallbackToolLabel ?? generatedLabel ?? payloadTitle;
  const seen = new Set<string>();
  return blocks.flatMap((block) => {
    if (seen.has(block.attachmentId)) return [];
    seen.add(block.attachmentId);
    return [{ attachmentId: block.attachmentId, title }];
  });
}

export interface VibeStoreLayerOptions {
  readonly runtimeEpoch?: string;
  readonly processHost?: typeof defaultProcessHost;
}

const makeVibeStore = (options?: VibeStoreLayerOptions) =>
  Effect.gen(function* () {
    const interruptChanges = yield* PubSub.unbounded<ProjectId>();
    const runtimeEpoch = options?.runtimeEpoch ?? NodeCrypto.randomUUID();
    const host = options?.processHost ?? defaultProcessHost;
    const sql = yield* SqlClient.SqlClient;

    // Advice completion clears advisor_thread_id. Recover only the worker's own
    // side chats, including fresh per-round advisors when reuse is disabled.
    const isPastAdvisor = sql`t.side_chat_parent_thread_id = i.worker_thread_id AND t.is_side_chat = 1
      AND t.project_id = i.project_id AND t.worktree_path = i.worktree_path
      AND instr(t.thread_id || ':', ${VIBE_ADVISOR_THREAD_ID_PREFIX} || i.item_id || ':') = 1`;

    // Landing clears release_thread_id (and worker rotation replaces worker_thread_id).
    // Recover settled per-item release and rotated worker chats scoped to the same item checkout
    // so they never pin a shipped or deleted worktree on disk for days.
    const isPastItemLifecycleChat = sql`t.project_id = i.project_id AND t.worktree_path = i.worktree_path
      AND (
        instr(t.thread_id || ':', ${VIBE_RELEASE_THREAD_ID_PREFIX} || i.item_id || ':') = 1
        OR instr(t.thread_id || ':', ${VIBE_WORKER_THREAD_ID_PREFIX} || i.item_id || ':') = 1
      )`;

    // The chats of finished items, for telling them apart from chats a person opened.
    const withItemHelperChats = sql`WITH finished AS (
          SELECT item_id, project_id, worktree_path, worker_thread_id, advisor_thread_id, release_thread_id
          FROM vibe_items WHERE status = 'done' AND worktree_path IS NOT NULL
        ), helpers(thread_id) AS (
          SELECT worker_thread_id FROM finished UNION ALL
          SELECT advisor_thread_id FROM finished UNION ALL
          SELECT release_thread_id FROM finished UNION ALL
          SELECT t.thread_id FROM finished i JOIN projection_threads t ON ${isPastAdvisor} UNION ALL
          SELECT t.thread_id FROM finished i JOIN projection_threads t ON ${isPastItemLifecycleChat} UNION ALL
          SELECT r.reviewer_thread_id FROM vibe_reviews r JOIN finished f ON f.item_id = r.item_id
          WHERE r.status != 'running'
        )`;
    const isItemHelperChat = sql`(t.thread_id IN (SELECT thread_id FROM helpers WHERE thread_id IS NOT NULL)
                OR EXISTS (
                  SELECT 1 FROM vibe_deleted_worktrees d, json_tree(d.helper_ids) j
                  WHERE d.worktree_path = t.worktree_path AND j.atom = t.thread_id
                ))`;
    // Needs `withItemHelperChats` in front.
    const chatsHoldingWorktrees = sql`
        FROM projection_threads AS t
        LEFT JOIN projection_thread_sessions AS s ON s.thread_id = t.thread_id
        WHERE t.deleted_at IS NULL AND t.worktree_path IS NOT NULL
          AND (
            s.status IN ('starting', 'running') OR s.active_turn_id IS NOT NULL
            OR (t.archived_at IS NULL AND NOT (
              ((COALESCE(t.settled_override, '') = 'settled' AND t.settled_at IS NOT NULL) OR t.is_side_chat = 1)
              AND ${isItemHelperChat}
            ))
          )`;

    // A deleted item's checkout is up for cleanup once no item uses it. After a reset
    // the item lives on, so only its current folder and branch still protect a checkout.
    const ownerReleasedCheckout = sql`NOT EXISTS (SELECT 1 FROM vibe_items i
      WHERE (i.item_id = d.item_id AND (d.reset = 0 OR i.worktree_path = d.worktree_path))
        OR (i.repository_root = d.repository_root AND i.branch = d.branch))`;

    // Allocate in the same SQLite write as the queue transition. Repeated saves,
    // worker starts, late completions and acknowledgments must retain this order.
    const nextAttemptOrder = (projectId: ProjectId) => sql`(
    SELECT COALESCE(MAX(deploy_attempt_order), 0) + 1 FROM vibe_releases
    WHERE project_id = ${projectId}
  )`;

    const initialAttemptOrder = (release: VibeReleaseRecord) => {
      const autoDeploy =
        (release.status === "shipping" || release.status === "changes-requested") &&
        (release.deployExecution != null || release.deployStatus === "failed");
      return release.deployStatus === "queued" || autoDeploy
        ? nextAttemptOrder(release.projectId)
        : 0;
    };

    const getBoardRow = SqlSchema.findOneOption({
      Request: Schema.Struct({ projectId: ProjectId }),
      Result: BoardDbRow,
      execute: ({ projectId }) =>
        sql`SELECT ${sql.literal(BOARD_COLUMNS)} FROM vibe_boards WHERE project_id = ${projectId}`,
    });

    const listBoardRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: BoardDbRow,
      execute: () =>
        sql`SELECT ${sql.literal(BOARD_COLUMNS)} FROM vibe_boards ORDER BY created_at ASC`,
    });

    const encodeModel = (selection: ModelSelection | null) =>
      selection === null ? null : JSON.stringify(selection);

    const insertBoardIfMissing: VibeStoreShape["insertBoardIfMissing"] = (board) =>
      sql`
      INSERT OR IGNORE INTO vibe_boards (
        git_repo_path,
        project_id, status, max_concurrent_agents, target_grade, max_review_rounds,
        model_selection_json, advisor_model_selection_json, reviewer_model_selection_json,
        release_model_selection_json, release_approval, target_branch, auto_release_review,
        deploy_queue_policy, auto_deploy_settle_minutes, deploy_mode, deploy_workflow_files_json, deploy_prompt, deploy_model_selection_json,
        auto_dequeue, reuse_chats, fast_mode, fast_release, tag_styles_json, allowed_tags_json, host_resources_json,
        created_at, updated_at
      ) VALUES (
        ${board.gitRepoPath ?? null}, ${board.projectId}, ${board.status}, ${board.maxConcurrentAgents}, ${board.targetGrade},
        ${board.maxReviewRounds}, ${encodeModel(board.modelSelection)},
        ${encodeModel(board.advisorModelSelection)}, ${encodeModel(board.reviewerModelSelection)},
        ${encodeModel(board.releaseModelSelection)},
        ${board.releaseApproval}, ${board.targetBranch ?? null},
        ${board.autoReleaseReview === false ? 0 : 1},
        ${board.deployQueuePolicy ?? "every"}, ${board.autoDeploySettleMinutes ?? 0}, ${board.deployMode ?? "manual"}, ${JSON.stringify(board.deployWorkflowFiles ?? [])},
        ${board.deployPrompt ?? null}, ${encodeModel(board.deployModelSelection ?? null)},
        ${board.autoDequeue === false ? 0 : 1},
        ${board.reuseChats === false ? 0 : 1}, ${board.fastMode ? 1 : 0}, ${board.fastRelease ? 1 : 0},
        ${JSON.stringify(board.tagStyles ?? {})},
        ${board.allowedTags == null ? null : JSON.stringify(board.allowedTags)},
        ${JSON.stringify(board.hostResources ?? [])},
        ${board.createdAt}, ${board.updatedAt}
      )
    `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.insertBoardIfMissing")));

    const saveBoard: VibeStoreShape["saveBoard"] = (board) =>
      sql`
      UPDATE vibe_boards SET
        git_repo_path = ${board.gitRepoPath ?? null},
        deploy_workspace_path = ${board.deployWorkspacePath ?? null},
        scoped_settings = ${board.scopedSettings ? 1 : 0},
        status = ${board.status},
        snoozed_until = ${board.snoozedUntil ?? null},
        max_concurrent_agents = ${board.maxConcurrentAgents},
        target_grade = ${board.targetGrade},
        max_review_rounds = ${board.maxReviewRounds},
        model_selection_json = ${encodeModel(board.modelSelection)},
        advisor_model_selection_json = ${encodeModel(board.advisorModelSelection)},
        reviewer_model_selection_json = ${encodeModel(board.reviewerModelSelection)},
        release_model_selection_json = ${encodeModel(board.releaseModelSelection)},
        release_approval = ${board.releaseApproval},
        target_branch = ${board.targetBranch ?? null},
        auto_release_review = ${board.autoReleaseReview === false ? 0 : 1},
        deploy_queue_policy = ${board.deployQueuePolicy ?? "every"}, auto_deploy_settle_minutes = ${board.autoDeploySettleMinutes ?? 0},
        deploy_mode = ${board.deployMode ?? "manual"},
        deploy_workflow_files_json = ${JSON.stringify(board.deployWorkflowFiles ?? [])},
        deploy_prompt = ${board.deployPrompt ?? null},
        deploy_model_selection_json = ${encodeModel(board.deployModelSelection ?? null)},
        auto_dequeue = ${board.autoDequeue === false ? 0 : 1},
        auto_dequeue_resumes_at = ${board.autoDequeue === false ? (board.autoDequeueResumesAt ?? null) : null},
        reuse_chats = ${board.reuseChats === false ? 0 : 1},
        fast_mode = ${board.fastMode ? 1 : 0},
        fast_release = ${board.fastRelease ? 1 : 0},
        keep_worktree_default = ${board.keepWorktreeDefault == null ? null : Number(board.keepWorktreeDefault)},
        worktrees_dir = ${board.worktreesDir ?? null},
        worktree_reserve_bytes = ${board.worktreeReserveBytes ?? null},
        use_backup_worktrees = ${board.useBackupWorktrees === false ? 0 : 1},
        former_worktrees_dirs_json = ${JSON.stringify(board.formerWorktreesDirs ?? [])},
        tag_styles_json = ${JSON.stringify(board.tagStyles ?? {})},
        allowed_tags_json = ${board.allowedTags == null ? null : JSON.stringify(board.allowedTags)},
        host_resources_json = ${JSON.stringify(board.hostResources ?? [])},
        updated_at = ${board.updatedAt}
      WHERE project_id = ${board.projectId}
    `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.saveBoard")));

    const resumeDueAutoDequeue: VibeStoreShape["resumeDueAutoDequeue"] = (now) =>
      sql<{ readonly projectId: ProjectId }>`
      UPDATE vibe_boards SET
        auto_dequeue = 1,
        auto_dequeue_resumes_at = NULL,
        updated_at = ${now}
      WHERE auto_dequeue = 0 AND auto_dequeue_resumes_at <= ${now}
      RETURNING project_id AS "projectId"
    `.pipe(
        Effect.map((rows) => rows.map((row) => row.projectId)),
        Effect.mapError(mapStoreError("VibeStore.resumeDueAutoDequeue")),
      );

    const updateBoardSteering: VibeStoreShape["updateBoardSteering"] = (input) =>
      sql`
      UPDATE vibe_boards SET
        steering_thread_id = ${input.steeringThreadId},
        steering_started_at = ${input.steeringStartedAt},
        steering_prompt_summary = ${input.steeringPromptSummary},
        steering_active = ${input.steeringActive ? 1 : 0},
        updated_at = ${input.updatedAt}
      WHERE project_id = ${input.projectId}
    `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.updateBoardSteering")));

    const saveWorkspaceSettings: VibeStoreShape["saveWorkspaceSettings"] = (
      projectId,
      root,
      settings,
    ) =>
      sql`INSERT INTO vibe_workspace_settings (project_id, root, settings_json)
          VALUES (${projectId}, ${root}, ${JSON.stringify(settings)})
          ON CONFLICT(project_id, root) DO UPDATE SET settings_json = excluded.settings_json`.pipe(
        Effect.asVoid,
        Effect.mapError(mapStoreError("VibeStore.saveWorkspaceSettings")),
      );

    const getWorkspaceSettingsRow = SqlSchema.findOneOption({
      Request: Schema.Struct({ projectId: ProjectId, root: Schema.String }),
      Result: Schema.Struct({ settings: Schema.fromJsonString(VibeWorkspaceSettings) }),
      execute: ({ projectId, root }) =>
        sql`SELECT settings_json AS settings FROM vibe_workspace_settings
          WHERE project_id = ${projectId} AND root = ${root}`,
    });

    const listWorkspaceSettingsRows = SqlSchema.findAll({
      Request: Schema.Struct({ projectId: ProjectId, roots: Schema.Array(Schema.String) }),
      Result: Schema.Struct({
        root: Schema.String,
        settings: Schema.fromJsonString(VibeWorkspaceSettings),
      }),
      execute: ({ projectId, roots }) =>
        sql`SELECT root, settings_json AS settings FROM vibe_workspace_settings
          WHERE project_id = ${projectId} AND root IN ${sql.in(roots)}`,
    });

    const getItemRow = SqlSchema.findOneOption({
      Request: Schema.Struct({ itemId: VibeItemId }),
      Result: ItemDbRow,
      execute: ({ itemId }) =>
        sql`SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items WHERE item_id = ${itemId}`,
    });

    const getItemByWorkerThreadRow = SqlSchema.findOneOption({
      Request: Schema.Struct({ threadId: ThreadId }),
      Result: ItemDbRow,
      execute: ({ threadId }) =>
        sql`SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items WHERE worker_thread_id = ${threadId}`,
    });

    const getItemByReleaseThreadRow = SqlSchema.findOneOption({
      Request: Schema.Struct({ threadId: ThreadId }),
      Result: ItemDbRow,
      execute: ({ threadId }) => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items
      WHERE release_thread_id = ${threadId}
      ORDER BY
        CASE WHEN status = 'merging' AND release_decision IS NULL THEN 0 ELSE 1 END ASC,
        updated_at DESC
      LIMIT 1
    `,
    });

    const listItemRows = SqlSchema.findAll({
      Request: Schema.Struct({ projectId: ProjectId }),
      Result: ItemDbRow,
      execute: ({ projectId }) => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items
      WHERE project_id = ${projectId}
      ORDER BY position ASC, created_at ASC, item_id ASC
    `,
    });

    const listMergeAfterRows = SqlSchema.findAll({
      Request: Schema.UndefinedOr(ProjectId),
      Result: ItemDbRow,
      execute: (projectId) => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items
      WHERE merge_after_json IS NOT NULL
        ${projectId === undefined ? sql`` : sql`AND project_id = ${projectId}`}
      ORDER BY created_at, item_id
    `,
    });

    const listMergeGroupItemRows = SqlSchema.findAll({
      Request: Schema.UndefinedOr(ProjectId),
      Result: ItemDbRow,
      execute: (projectId) => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items
      WHERE merge_group_id IS NOT NULL
        ${projectId === undefined ? sql`` : sql`AND project_id = ${projectId}`}
      ORDER BY created_at, item_id
    `,
    });

    const listMergeGroupRows = SqlSchema.findAll({
      Request: Schema.UndefinedOr(ProjectId),
      Result: MergeGroupDbRow,
      execute: (projectId) => sql`
      SELECT group_id AS "groupId", project_id AS "projectId", reason,
        set_by_json AS "setBy", set_at AS "setAt", state_json AS "candidate"
      FROM vibe_merge_groups
      ${projectId === undefined ? sql`` : sql`WHERE project_id = ${projectId}`}
      ORDER BY set_at, group_id
    `,
    });

    const listProjectItemRowsByStatus = SqlSchema.findAll({
      Request: Schema.Struct({ projectId: ProjectId, statuses: Schema.Array(VibeItemStatus) }),
      Result: ItemDbRow,
      execute: ({ projectId, statuses }) => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items
      WHERE project_id = ${projectId} AND ${sql.in("status", statuses)}
      ORDER BY position, created_at, item_id
    `,
    });

    // An owner-vetoed deploy-recovery or merge hold parks its item: visible, never picked up automatically.
    const notHoldVetoed = sql.literal(holdFieldUnset("holdVetoedAt"));

    // An owner-stopped blocker stays parked in Queue (keeping its hold) until the owner starts/escalates it or releases the hold.
    const notHoldStopped = sql.literal(holdFieldUnset("holdStoppedAt"));

    const nextQueuedItemRow = SqlSchema.findOneOption({
      Request: Schema.Struct({ projectId: ProjectId, nowIso: Schema.String }),
      Result: ItemDbRow,
      execute: ({ projectId, nowIso }) => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items
      WHERE project_id = ${projectId}
        AND status = 'queued'
        AND ${notHoldVetoed}
        AND ${notHoldStopped}
        AND (
          started_at IS NOT NULL
          OR worker_thread_id IS NOT NULL
          OR (schedule_paused = 0 AND (next_run_at IS NULL OR next_run_at <= ${nowIso}))
        )
      ORDER BY merge_priority DESC, position ASC, created_at ASC, item_id ASC
      LIMIT 1
    `,
    });

    const listDueScheduledItemRows = SqlSchema.findAll({
      Request: Schema.String,
      Result: ItemDbRow,
      execute: (nowIso) => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items
      WHERE schedule_json IS NOT NULL
        AND schedule_paused = 0
        AND next_run_at IS NOT NULL
        AND next_run_at <= ${nowIso}
      ORDER BY next_run_at ASC, position ASC, item_id ASC
    `,
    });

    const listActiveItemRows = SqlSchema.findAll({
      Request: Schema.Boolean,
      Result: ItemDbRow,
      execute: (includeReservations) => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items
      WHERE status IN ('working', 'reviewing', 'merging')
        OR (${includeReservations ? 1 : 0} = 1 AND status = 'needs-you' AND COALESCE(attention_kind, '') <> 'reviewer-edit-cancelled')
      ORDER BY started_at ASC, position ASC, item_id ASC
    `,
    });

    const listDoneItemRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: ItemDbRow,
      execute: () => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items
      WHERE status IN ('done', 'ready-to-release')
      ORDER BY completed_at DESC, updated_at DESC
    `,
    });

    const listItemsWithUnfinishedResetRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: ItemDbRow,
      execute: () => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items
      WHERE json_array_length(reset_json, '$.archiving') > 0
      ORDER BY item_id
    `,
    });

    const listDoneItemsNeedingSettleRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: ItemDbRow,
      execute: () => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items AS item
      WHERE item.status IN ('done', 'ready-to-release')
        AND (
          EXISTS (
            SELECT 1 FROM projection_threads AS t
            WHERE t.deleted_at IS NULL
              AND t.is_side_chat = 0
              AND t.archived_at IS NULL
              AND (
                t.settled_override IS NULL
                OR t.settled_override != 'settled'
                OR t.settled_at IS NULL
                OR t.pending_user_input_count > 0
              )
              AND (
                t.thread_id = item.worker_thread_id
                OR t.thread_id = item.advisor_thread_id
                OR (
                  item.release_thread_id IS NOT NULL
                  AND item.release_thread_id != ('vibe-release:' || item.project_id)
                  AND t.thread_id = item.release_thread_id
                )
              )
          )
          OR EXISTS (
            SELECT 1 FROM vibe_reviews AS r
            JOIN projection_threads AS t ON t.thread_id = r.reviewer_thread_id
            WHERE r.item_id = item.item_id
              AND t.deleted_at IS NULL
              AND t.is_side_chat = 0
              AND t.archived_at IS NULL
              AND (
                t.settled_override IS NULL
                OR t.settled_override != 'settled'
                OR t.settled_at IS NULL
                OR t.pending_user_input_count > 0
              )
          )
        )
      ORDER BY item.completed_at DESC, item.updated_at DESC
    `,
    });

    const listDoneItemsWithWorktreesPage = SqlSchema.findAll({
      Request: Schema.Struct({ after: Schema.String, limit: NonNegativeInt }),
      Result: ItemDbRow,
      execute: ({ after, limit }) => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items
      WHERE status = 'done'
        AND worktree_path IS NOT NULL
        AND item_id NOT IN (SELECT item_id FROM vibe_deploy_holds)
        AND keep_worktree = 0
        AND item_id > ${after}
      ORDER BY item_id LIMIT ${limit}
    `,
    });

    const listDoneItemsWithWorktreesProjectRows = SqlSchema.findAll({
      Request: ProjectId,
      Result: ItemDbRow,
      execute: (projectId) => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items
      WHERE project_id = ${projectId}
        AND status = 'done'
        AND worktree_path IS NOT NULL
        AND item_id NOT IN (SELECT item_id FROM vibe_deploy_holds)
      ORDER BY completed_at ASC, updated_at ASC
    `,
    });

    const listDoneItemsForClearAllRows = SqlSchema.findAll({
      Request: ProjectId,
      Result: ItemDbRow,
      execute: (projectId) => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items
      WHERE project_id = ${projectId}
        AND status = 'done'
        AND item_id NOT IN (SELECT item_id FROM vibe_deploy_holds)
        AND NOT (schedule_json IS NOT NULL AND schedule_paused = 0 AND next_run_at IS NOT NULL)
      ORDER BY completed_at ASC, updated_at ASC
    `,
    });

    const listDoneItemsForClearBeforeRows = SqlSchema.findAll({
      Request: Schema.Struct({ projectId: ProjectId, completedBeforeIso: Schema.String }),
      Result: ItemDbRow,
      execute: ({ projectId, completedBeforeIso }) => sql`
      SELECT ${sql.literal(ITEM_COLUMNS)} FROM vibe_items
      WHERE project_id = ${projectId}
        AND status = 'done'
        AND COALESCE(completed_at, updated_at) < ${completedBeforeIso}
        AND item_id NOT IN (SELECT item_id FROM vibe_deploy_holds)
        AND NOT (schedule_json IS NOT NULL AND schedule_paused = 0 AND next_run_at IS NOT NULL)
      ORDER BY completed_at ASC, updated_at ASC
    `,
    });

    const getReleaseRow = SqlSchema.findOneOption({
      Request: Schema.Struct({ releaseId: VibeReleaseId }),
      Result: ReleaseDbRow,
      execute: ({ releaseId }) =>
        sql`SELECT ${sql.literal(RELEASE_COLUMNS)} FROM vibe_releases WHERE release_id = ${releaseId}`,
    });

    const getReleaseByDeployThreadRow = SqlSchema.findOneOption({
      Request: Schema.Struct({ threadId: ThreadId }),
      Result: ReleaseDbRow,
      execute: ({ threadId }) => sql`
      SELECT ${sql.literal(RELEASE_COLUMNS)} FROM vibe_releases
      WHERE deploy_thread_id = ${threadId}
      ORDER BY
        CASE deploy_status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END ASC,
        COALESCE(deploy_completed_at, deploy_started_at, created_at) DESC,
        created_at DESC,
        release_id DESC
      LIMIT 1
    `,
    });

    const LatestDeployedRow = Schema.Struct({
      releaseId: VibeReleaseId,
      workspaceRoot: Schema.NullOr(Schema.String),
      baseBranch: Schema.NullOr(Schema.String),
      releaseVersion: Schema.NullOr(Schema.String),
      createdAt: IsoDateTime,
      shippedAt: Schema.NullOr(IsoDateTime),
      deployStatus: Schema.NullOr(VibeStoredDeployStatus),
    });

    const ActiveDeploySummaryRow = Schema.Struct({
      releaseId: VibeReleaseId,
      workspaceRoot: Schema.NullOr(Schema.String),
      baseBranch: Schema.NullOr(Schema.String),
      releaseVersion: Schema.NullOr(Schema.String),
      status: VibeReleaseStatus,
      createdAt: IsoDateTime,
      shippedAt: Schema.NullOr(IsoDateTime),
      deployStatus: Schema.Literals(["queued", "running"]),
      itemCount: NonNegativeInt,
    });

    const ReleaseVersionDbRow = Schema.Struct({
      releaseId: Schema.NullOr(VibeReleaseId),
      itemId: Schema.NullOr(VibeItemId),
      workspaceRoot: Schema.NullOr(Schema.String),
      baseBranch: Schema.NullOr(Schema.String),
      releaseVersion: Schema.String,
      status: Schema.Literals(["shipping", "changes-requested", "shipped"]),
      createdAt: IsoDateTime,
      shippedAt: Schema.NullOr(IsoDateTime),
    });

    const listLatestDeployedReleaseRows = SqlSchema.findAll({
      Request: ProjectId,
      Result: LatestDeployedRow,
      execute: (projectId) => sql`
      WITH ranked AS (
        SELECT
          release_id,
          workspace_root,
          base_branch,
          release_version,
          created_at,
          shipped_at,
          deploy_status,
          ${sql.literal(deployScopeRank("release"))} AS branch_rank
        FROM vibe_releases
        WHERE project_id = ${projectId}
          AND status = 'shipped'
          AND ever_deployed = 1
      )
      SELECT
        release_id AS "releaseId",
        workspace_root AS "workspaceRoot",
        base_branch AS "baseBranch",
        release_version AS "releaseVersion",
        created_at AS "createdAt",
        shipped_at AS "shippedAt",
        deploy_status AS "deployStatus"
      FROM ranked
      WHERE branch_rank = 1
    `,
    });

    const listCarryCandidateRows = SqlSchema.findAll({
      Request: Schema.Struct({ projectId: ProjectId, baseBranch: NullableString }),
      Result: Schema.Struct({
        releaseId: VibeReleaseId,
        workspaceRoot: NullableString,
        baseBranch: NullableString,
        releaseVersion: NullableString,
        createdAt: IsoDateTime,
        shippedAt: Schema.NullOr(IsoDateTime),
        landedCommits: StringsJson,
      }),
      execute: ({ projectId, baseBranch }) => sql`
      SELECT release_id AS "releaseId", workspace_root AS "workspaceRoot", base_branch AS "baseBranch",
        substr(release_version,1,160) AS "releaseVersion", created_at AS "createdAt", shipped_at AS "shippedAt",
        landed_commits_json AS "landedCommits"
      FROM vibe_releases
      WHERE project_id = ${projectId} AND status = 'shipped' AND ever_deployed = 0
        AND (NULLIF(TRIM(base_branch),'') IS ${baseBranch} OR workspace_root IS NULL)
        AND duplicate_of IS NULL AND carried_by IS NULL AND length(landed_commits_json) BETWEEN 3 AND 8192
      ORDER BY shipped_at DESC, created_at DESC, release_id DESC LIMIT 100
    `,
    });

    const listProjectActiveDeployRows = SqlSchema.findAll({
      Request: ProjectId,
      Result: ActiveDeploySummaryRow,
      execute: (projectId) => sql`
      SELECT
        release_id AS "releaseId",
        workspace_root AS "workspaceRoot",
        base_branch AS "baseBranch",
        release_version AS "releaseVersion",
        status,
        created_at AS "createdAt",
        shipped_at AS "shippedAt",
        deploy_status AS "deployStatus",
        json_array_length(item_ids_json) AS "itemCount"
      FROM vibe_releases
      WHERE project_id = ${projectId}
        AND deploy_status IN ('queued', 'running')
    `,
    });

    const archiveDeployAttempt = SqlSchema.findOneOption({
      Request: VibeReleaseId,
      Result: Schema.Struct({ attemptId: NonNegativeInt }),
      execute: (releaseId) => sql`
      INSERT INTO vibe_deploy_attempts (
        release_id, deployed_commit, deploy_drain_json, deploy_status, deploy_thread_id, deploy_summary,
        deploy_error, deploy_started_at, deploy_completed_at, deploy_failure_acknowledged_at,
        deploy_abandoned_at, deploy_abandon_note, deploy_stop_intent, deploy_stop_recorded_at,
        deploy_correction_json
      )
      SELECT release_id, deployed_commit, deploy_drain_json, deploy_status, deploy_thread_id, deploy_summary,
        deploy_error, deploy_started_at, deploy_completed_at, deploy_failure_acknowledged_at,
        deploy_abandoned_at, deploy_abandon_note, deploy_stop_intent, deploy_stop_recorded_at,
        deploy_correction_json
      FROM vibe_releases
      WHERE release_id = ${releaseId} AND deploy_status IN ('succeeded', 'failed')
      RETURNING attempt_id AS "attemptId"
    `,
    });

    const listDeployReservations = SqlSchema.findAll({
      Request: Schema.Void,
      Result: VibeDeployReservation,
      execute: () => sql`
        SELECT release_id AS "releaseId", project_id AS "projectId",
          resource_project_name AS "projectName", release_version AS "releaseVersion",
          deploy_thread_id AS "threadId", resource_requested_at AS "requestedAt",
          deploy_started_at AS "grantedAt", json_extract(deploy_execution_json, '$.deployRequiredResources') AS resources,
          CASE WHEN deploy_status = 'running' THEN 'held' ELSE 'waiting' END AS state
        FROM vibe_releases WHERE resource_project_name IS NOT NULL
          AND deploy_status IN ('queued','running') AND deploy_execution_json IS NOT NULL ORDER BY release_id
      `,
    });
    const listActiveDeployRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: ReleaseDbRow,
      execute: () => sql`
      SELECT ${sql.literal(RELEASE_COLUMNS)} FROM vibe_releases
      WHERE deploy_status IN ('queued', 'running')
      ORDER BY created_at ASC
    `,
    });

    const listShippingReleaseRows = SqlSchema.findAll({
      Request: ProjectId,
      Result: ReleaseDbRow,
      execute: (projectId) => sql`
      SELECT ${sql.literal(RELEASE_COLUMNS)} FROM vibe_releases
      WHERE project_id = ${projectId} AND status IN ('shipping', 'changes-requested')
      ORDER BY created_at DESC, release_id DESC
    `,
    });

    const listReleaseRows = SqlSchema.findAll({
      Request: Schema.Struct({ projectId: ProjectId, limit: NonNegativeInt }),
      Result: ReleaseDbRow,
      execute: ({ projectId, limit }) => sql`
      SELECT ${sql.literal(RELEASE_COLUMNS)} FROM vibe_releases
      WHERE release_id IN (
        SELECT release_id FROM (
          SELECT release_id FROM vibe_releases WHERE project_id = ${projectId}
          ORDER BY created_at DESC, release_id DESC LIMIT ${limit}
        )
        UNION
        SELECT release_id FROM vibe_releases WHERE project_id = ${projectId}
          AND deploy_status IN ('queued', 'running')
      )
      ORDER BY created_at DESC, release_id DESC
    `,
    });

    const listReleaseVersionRows = SqlSchema.findAll({
      Request: ProjectId,
      Result: ReleaseVersionDbRow,
      execute: (projectId) => sql`
      SELECT * FROM (
        SELECT
          release_id AS "releaseId",
          NULL AS "itemId",
          workspace_root AS "workspaceRoot",
          base_branch AS "baseBranch",
          release_version AS "releaseVersion",
          status,
          created_at AS "createdAt",
          shipped_at AS "shippedAt"
        FROM vibe_releases
        WHERE project_id = ${projectId}
          AND status IN ('shipped', 'shipping', 'changes-requested')
          AND release_version IS NOT NULL
          AND TRIM(release_version) != ''
        UNION ALL
        SELECT
          NULL,
          item_id,
          repository_root,
          base_branch,
          release_version,
          'shipped',
          created_at,
          COALESCE(completed_at, updated_at)
        FROM vibe_items
        WHERE project_id = ${projectId}
          AND merged_commit IS NOT NULL
          AND release_version IS NOT NULL
          AND TRIM(release_version) != ''
      )
      ORDER BY
        julianday(COALESCE("shippedAt", "createdAt")) DESC,
        CASE WHEN julianday(COALESCE("shippedAt", "createdAt")) IS NULL
          THEN COALESCE("shippedAt", "createdAt")
        END DESC,
        julianday("createdAt") DESC,
        CASE WHEN julianday("createdAt") IS NULL THEN "createdAt" END DESC,
        COALESCE("releaseId", "itemId") DESC
    `,
    });

    const listReleaseHistoryRows = SqlSchema.findAll({
      Request: Schema.Struct({
        ...VibeReleaseHistoryInput.fields,
        failureIds: Schema.Array(VibeReleaseId),
        limit: NonNegativeInt,
      }),
      Result: ReleaseDbRow,
      execute: ({ projectId, before, failuresOnly, failureIds, limit }) => sql`
      SELECT ${sql.literal(RELEASE_COLUMNS)} FROM vibe_releases
      WHERE project_id = ${projectId}
      ${failuresOnly ? sql`AND ${sql.literal(UNACKNOWLEDGED_DEPLOY)} AND ${sql.in("release_id", failureIds)}` : sql``}
      ${before ? sql`AND (created_at, release_id) < (${before.createdAt}, ${before.releaseId})` : sql``}
      ORDER BY created_at DESC, release_id DESC
      LIMIT ${limit}
    `,
    });

    const listDeployAttemptRows = SqlSchema.findAll({
      Request: Schema.Struct({ ...VibeDeployAttemptsInput.fields, limit: NonNegativeInt }),
      Result: Schema.Struct({
        ...VibeDeployAttempt.fields,
        deployDrain: NullableString,
        deployCorrection: NullableString,
      }),
      execute: ({ projectId, releaseId, beforeAttemptId, limit }) => sql`
      SELECT attempt_id AS "attemptId", attempts.deploy_status AS "deployStatus",
        attempts.deploy_thread_id AS "deployThreadId", attempts.deploy_summary AS "deploySummary",
        attempts.deploy_error AS "deployError", attempts.deploy_started_at AS "deployStartedAt",
        attempts.deploy_completed_at AS "deployCompletedAt",
        attempts.deployed_commit AS "deployedCommit", attempts.deploy_drain_json AS "deployDrain",
        attempts.deploy_failure_acknowledged_at AS "deployFailureAcknowledgedAt",
        attempts.deploy_abandoned_at AS "deployAbandonedAt",
        attempts.deploy_abandon_note AS "deployAbandonNote",
        attempts.deploy_correction_json AS "deployCorrection"
      FROM vibe_deploy_attempts AS attempts
      JOIN vibe_releases AS release ON release.release_id = attempts.release_id
      WHERE release.project_id = ${projectId} AND attempts.release_id = ${releaseId}
      ${beforeAttemptId === undefined ? sql`` : sql`AND attempt_id < ${beforeAttemptId}`}
      ORDER BY attempt_id DESC
      LIMIT ${limit}
    `,
    });

    const listDeployAttemptsStartedAfterRows = SqlSchema.findAll({
      Request: Schema.Struct({ projectId: ProjectId, startedAt: IsoDateTime }),
      Result: Schema.Struct({
        releaseId: VibeReleaseId,
        deployThreadId: Schema.NullOr(ThreadId),
        releaseVersion: NullableString,
        workspaceRoot: NullableString,
        baseBranch: NullableString,
      }),
      execute: ({ projectId, startedAt }) => sql`
      SELECT release_id AS "releaseId", deploy_thread_id AS "deployThreadId",
        release_version AS "releaseVersion", workspace_root AS "workspaceRoot", base_branch AS "baseBranch"
      FROM vibe_releases
      WHERE project_id = ${projectId} AND deploy_started_at > ${startedAt}
      UNION
      SELECT release.release_id, attempts.deploy_thread_id,
        release.release_version, release.workspace_root, release.base_branch
      FROM vibe_deploy_attempts AS attempts
      JOIN vibe_releases AS release ON release.release_id = attempts.release_id
      WHERE release.project_id = ${projectId} AND attempts.deploy_started_at > ${startedAt}
    `,
    });

    const listHeldReleaseRows = SqlSchema.findAll({
      Request: ProjectId,
      Result: ReleaseDbRow,
      execute: (projectId) => sql`
      SELECT ${sql.literal(RELEASE_COLUMNS)} FROM vibe_releases
      WHERE project_id = ${projectId}
        AND release_id IN (
          SELECT hold.release_id FROM vibe_deploy_holds AS hold
          JOIN vibe_items AS item ON item.item_id = hold.item_id
          WHERE item.project_id = ${projectId}
            AND item.deploy_recovery_json IS NOT NULL
            AND item.status <> 'done'
        )
      ORDER BY created_at DESC, release_id
    `,
    });

    const toPendingInterrupt = (
      row: Omit<VibePendingInterrupt, "failed"> & { failed: number },
    ) => ({
      ...row,
      failed: row.failed !== 0,
    });
    const pendingInterruptColumns = sql.literal(`
    project_id AS "projectId", thread_id AS "threadId", command_id AS "commandId",
    requested_at AS "requestedAt", next_attempt_at AS "nextAttemptAt", attempts, failed
  `);

    const writeItem = (item: VibeItemRecord, mode: "insert" | "update") => {
      const values = {
        title: item.title,
        description: item.description,
        deployRecovery: item.deployRecovery ? JSON.stringify(item.deployRecovery) : null,
        mergeResolution: item.mergeResolution ? JSON.stringify(item.mergeResolution) : null,
        status: item.status,
        position: item.position,
        workerThreadId: item.workerThreadId,
        advisorThreadId: item.advisorThreadId,
        workspaceKind: item.workspaceKind,
        branch: item.branch,
        baseBranch: item.baseBranch,
        worktreePath: item.worktreePath,
        reviewRound: item.reviewRound,
        reviewRoundLimit: item.reviewRoundLimit,
        reviewInvalidatedThroughRound: item.reviewInvalidatedThroughRound ?? null,
        activeReviewId: item.activeReviewId,
        promptSeq: item.promptSeq,
        promptText: item.promptText,
        promptMessageId: item.promptMessageId,
        promptDispatchedAt: item.promptDispatchedAt,
        promptAttempts: item.promptAttempts,
        // A hand-in ends the streak.
        builderNudges: item.submittedAt === null ? (item.builderNudges ?? 0) : 0,
        resumeNote: item.resumeNote,
        submittedSummary: item.submittedSummary,
        submittedAt: item.submittedAt,
        // Both describe the current hand-in, so clearing it clears them too.
        resumeReviewId: item.submittedAt === null ? null : (item.resumeReviewId ?? null),
        briefChangedAt: item.submittedAt === null ? null : (item.briefChangedAt ?? null),
        // Only holds its place while it waits; running again ends it.
        restartCutAt:
          item.status === "needs-you" || item.status === "queued"
            ? (item.restartCutAt ?? null)
            : null,
        // Only auto-resumes while still waiting in the queue after priority preemption.
        preemptedAt: item.status === "queued" ? (item.preemptedAt ?? null) : null,
        advisorPromptMessageId: item.advisorPromptMessageId,
        advisorPromptDispatchedAt: item.advisorPromptDispatchedAt,
        advisorPromptAttempts: item.advisorPromptAttempts,
        advisorReason: item.advisorReason,
        attentionKind: item.attention?.kind ?? null,
        attentionMessage: item.attention?.message ?? null,
        attentionAt: item.attention?.at ?? null,
        attentionResumeStatus: item.attention?.resumeStatus ?? null,
        reviewerEditPause: item.attention?.reviewerEditPause
          ? JSON.stringify(item.attention.reviewerEditPause)
          : null,
        mergeStoppedBy: item.attention?.stoppedBy ? JSON.stringify(item.attention.stoppedBy) : null,
        releaseAudit: item.releaseAudit ? JSON.stringify(item.releaseAudit) : null,
        inspection: item.inspection ? JSON.stringify(item.inspection) : null,
        reviewAcknowledgment: item.reviewAcknowledgment
          ? JSON.stringify(item.reviewAcknowledgment)
          : null,
        mergedCommit: item.mergedCommit,
        acceptedReleaseId: item.releaseApprovedAt ? (item.acceptedReleaseId ?? null) : null,
        ownerAcceptedFingerprint: item.ownerAcceptedFingerprint ?? null,
        releaseApprovedAt: item.releaseApprovedAt ?? null,
        releaseThreadId: item.releaseThreadId ?? null,
        releaseDecision: item.releaseDecision ?? null,
        releaseSummary: item.releaseSummary ?? null,
        releaseVersion: item.releaseVersion ?? null,
        mergePriority: item.mergePriority ? 1 : 0,
        releasePromptMessageId: item.releasePromptMessageId ?? null,
        releasePromptDispatchedAt: item.releasePromptDispatchedAt ?? null,
        releasePromptAttempts: item.releasePromptAttempts ?? 0,
        releaseWorkspaceFingerprint: item.releaseWorkspaceFingerprint ?? null,
        releaseNudgedAt: item.releaseNudgedAt ?? null,
        releaseConflictFilesJson: JSON.stringify(item.releaseConflictFiles ?? []),
        itemType: item.itemType ?? null,
        priority: item.priority ?? null,
        tagsJson: JSON.stringify(item.tags ?? []),
        attachmentsJson: JSON.stringify(item.attachments ?? []),
        requiredResourcesJson: JSON.stringify(item.requiredResources ?? []),
        builderModelSelectionJson: encodeModel(item.builderModelSelection ?? null),
        advisorModelSelectionJson: encodeModel(item.advisorModelSelection ?? null),
        reviewerModelSelectionJson: encodeModel(item.reviewerModelSelection ?? null),
        releaseModelSelectionJson: encodeModel(item.releaseModelSelection ?? null),
        fastMode: item.fastMode == null ? null : item.fastMode ? 1 : 0,
        priorityResourceAllocation: item.priorityResourceAllocation === true ? 1 : 0,
        skipReview: item.skipReview === true ? 1 : 0,
        scheduleJson: item.schedule ? JSON.stringify(item.schedule) : null,
        schedulePaused: item.schedule != null && item.schedule.enabled === false ? 1 : 0,
        nextRunAt: item.nextRunAt ?? null,
        lastTriggeredAt: item.lastTriggeredAt ?? null,
        scheduleRunCount: item.scheduleRunCount ?? 0,
        workerActivityState:
          item.status === "needs-you" && item.workerActivityState === "retrying"
            ? null
            : (item.workerActivityState ?? null),
        lastWorkerActivityAt: item.lastWorkerActivityAt ?? null,
        consecutiveInterruptCount: item.consecutiveInterruptCount ?? 0,
        updatedAt: item.updatedAt,
        startedAt: item.startedAt,
        completedAt: item.completedAt,
      };
      return mode === "insert"
        ? sql`
          INSERT INTO vibe_items (
            keep_worktree, repository_root, release_target_branch,
            item_id, project_id, title, description, deploy_recovery_json, merge_resolution_json, status, position, worker_thread_id,
            advisor_thread_id, workspace_kind, branch, base_branch, worktree_path, review_round,
            review_round_limit, review_invalidated_through_round, active_review_id, prompt_seq, prompt_text, prompt_message_id,
            prompt_dispatched_at, prompt_attempts, builder_nudges, resume_note, submitted_summary, submitted_at, resume_review_id, brief_changed_at, restart_cut_at, preempted_at,
            advisor_prompt_message_id, advisor_prompt_dispatched_at, advisor_prompt_attempts,
            advisor_reason, attention_kind, attention_message, attention_at, attention_resume_status, reviewer_edit_pause_json, merge_stopped_by_json,
            release_audit_json, inspection_json, review_acknowledgment_json, merged_commit,
            accepted_release_id, owner_accepted_fingerprint, release_approved_at, release_thread_id, release_decision, release_summary,
            release_version, merge_priority, release_prompt_message_id, release_prompt_dispatched_at,
            release_prompt_attempts, release_workspace_fingerprint, release_nudged_at,
            release_conflict_files_json, item_type, priority, tags_json, attachments_json, required_resources_json,
            builder_model_selection_json, advisor_model_selection_json, reviewer_model_selection_json,
            release_model_selection_json,
            fast_mode, priority_resource_allocation, skip_review, schedule_json, schedule_paused, next_run_at, last_triggered_at, schedule_run_count,
            worker_activity_state, last_worker_activity_at, consecutive_interrupt_count,
            created_at, updated_at, started_at, completed_at
          ) VALUES (
            ${item.keepWorktree ? 1 : 0},             ${item.repositoryRoot ?? null}, ${item.releaseTargetBranch ?? null},
            ${item.itemId}, ${item.projectId}, ${values.title}, ${values.description}, ${values.deployRecovery},
            ${values.mergeResolution}, ${values.status}, ${values.position}, ${values.workerThreadId},
            ${values.advisorThreadId}, ${values.workspaceKind}, ${values.branch},
            ${values.baseBranch}, ${values.worktreePath}, ${values.reviewRound},
            ${values.reviewRoundLimit}, ${values.reviewInvalidatedThroughRound}, ${values.activeReviewId}, ${values.promptSeq},
            ${values.promptText}, ${values.promptMessageId}, ${values.promptDispatchedAt},
            ${values.promptAttempts}, ${values.builderNudges}, ${values.resumeNote}, ${values.submittedSummary},
            ${values.submittedAt}, ${values.resumeReviewId}, ${values.briefChangedAt}, ${values.restartCutAt}, ${values.preemptedAt}, ${values.advisorPromptMessageId},
            ${values.advisorPromptDispatchedAt}, ${values.advisorPromptAttempts},
            ${values.advisorReason}, ${values.attentionKind}, ${values.attentionMessage},
            ${values.attentionAt}, ${values.attentionResumeStatus}, ${values.reviewerEditPause}, ${values.mergeStoppedBy}, ${values.releaseAudit}, ${values.inspection}, ${values.reviewAcknowledgment},
            ${values.mergedCommit}, ${values.acceptedReleaseId}, ${values.ownerAcceptedFingerprint}, ${values.releaseApprovedAt},
            ${values.releaseThreadId}, ${values.releaseDecision}, ${values.releaseSummary},
            ${values.releaseVersion}, ${values.mergePriority}, ${values.releasePromptMessageId},
            ${values.releasePromptDispatchedAt}, ${values.releasePromptAttempts},
            ${values.releaseWorkspaceFingerprint}, ${values.releaseNudgedAt},
            ${values.releaseConflictFilesJson},
            ${values.itemType}, ${values.priority}, ${values.tagsJson}, ${values.attachmentsJson}, ${values.requiredResourcesJson},
            ${values.builderModelSelectionJson}, ${values.advisorModelSelectionJson}, ${values.reviewerModelSelectionJson},
            ${values.releaseModelSelectionJson},
            ${values.fastMode}, ${values.priorityResourceAllocation}, ${values.skipReview}, ${values.scheduleJson}, ${values.schedulePaused}, ${values.nextRunAt}, ${values.lastTriggeredAt}, ${values.scheduleRunCount},
            ${values.workerActivityState}, ${values.lastWorkerActivityAt}, ${values.consecutiveInterruptCount},
            ${item.createdAt}, ${values.updatedAt}, ${values.startedAt}, ${values.completedAt}
          )
        `
        : sql`
          UPDATE vibe_items SET
            repository_root = ${item.repositoryRoot ?? null},
            release_target_branch = ${item.releaseTargetBranch ?? null},
            title = ${values.title},
            description = ${values.description},
            deploy_recovery_json = ${values.deployRecovery},
            merge_resolution_json = ${values.mergeResolution},
            status = ${values.status},
            position = ${values.position},
            worker_thread_id = ${values.workerThreadId},
            advisor_thread_id = ${values.advisorThreadId},
            workspace_kind = ${values.workspaceKind},
            branch = ${values.branch},
            base_branch = ${values.baseBranch},
            worktree_path = ${values.worktreePath},
            review_round = ${values.reviewRound},
            review_round_limit = ${values.reviewRoundLimit},
            review_invalidated_through_round = ${values.reviewInvalidatedThroughRound},
            active_review_id = ${values.activeReviewId},
            prompt_seq = ${values.promptSeq},
            prompt_text = ${values.promptText},
            prompt_message_id = ${values.promptMessageId},
            prompt_dispatched_at = ${values.promptDispatchedAt},
            prompt_attempts = ${values.promptAttempts},
            builder_nudges = ${values.builderNudges},
            resume_note = ${values.resumeNote},
            submitted_summary = ${values.submittedSummary},
            submitted_at = ${values.submittedAt},
            resume_review_id = ${values.resumeReviewId},
            restart_cut_at = ${values.restartCutAt},
            preempted_at = ${values.preemptedAt},
            brief_changed_at = ${values.briefChangedAt},
            advisor_prompt_message_id = ${values.advisorPromptMessageId},
            advisor_prompt_dispatched_at = ${values.advisorPromptDispatchedAt},
            advisor_prompt_attempts = ${values.advisorPromptAttempts},
            advisor_reason = ${values.advisorReason},
            attention_kind = ${values.attentionKind},
            attention_message = ${values.attentionMessage},
            attention_at = ${values.attentionAt},
            attention_resume_status = ${values.attentionResumeStatus},
            reviewer_edit_pause_json = ${values.reviewerEditPause},
            merge_stopped_by_json = ${values.mergeStoppedBy},
            merge_after_json = CASE
              WHEN ${values.status} = 'done' OR NULLIF(${values.mergedCommit}, '') IS NOT NULL THEN NULL
              ELSE merge_after_json
            END,
            merge_group_id = CASE
              WHEN ${values.status} = 'done' OR NULLIF(${values.mergedCommit}, '') IS NOT NULL THEN NULL
              ELSE merge_group_id
            END,
            merged_work_json = CASE
              WHEN ${values.status} = 'done' OR NULLIF(${values.mergedCommit}, '') IS NOT NULL THEN NULL
              ELSE merged_work_json
            END,
            release_audit_json = ${values.releaseAudit},
            inspection_json = ${values.inspection},
            review_acknowledgment_json = ${values.reviewAcknowledgment},
            merged_commit = ${values.mergedCommit},
            accepted_release_id = ${values.acceptedReleaseId},
            owner_accepted_fingerprint = ${values.ownerAcceptedFingerprint},
            release_approved_at = ${values.releaseApprovedAt},
            release_thread_id = ${values.releaseThreadId},
            release_decision = ${values.releaseDecision},
            release_summary = ${values.releaseSummary},
            release_version = ${values.releaseVersion},
            merge_priority = ${values.mergePriority},
            release_prompt_message_id = ${values.releasePromptMessageId},
            release_prompt_dispatched_at = ${values.releasePromptDispatchedAt},
            release_prompt_attempts = ${values.releasePromptAttempts},
            release_workspace_fingerprint = ${values.releaseWorkspaceFingerprint},
            release_nudged_at = ${values.releaseNudgedAt},
            release_conflict_files_json = ${values.releaseConflictFilesJson},
            item_type = ${values.itemType},
            priority = ${values.priority},
            tags_json = ${values.tagsJson},
            attachments_json = ${values.attachmentsJson},
            required_resources_json = ${values.requiredResourcesJson},
            builder_model_selection_json = ${values.builderModelSelectionJson},
            advisor_model_selection_json = ${values.advisorModelSelectionJson},
            reviewer_model_selection_json = ${values.reviewerModelSelectionJson},
            release_model_selection_json = ${values.releaseModelSelectionJson},
            fast_mode = ${values.fastMode},
            priority_resource_allocation = ${values.priorityResourceAllocation},
            skip_review = ${values.skipReview},
            schedule_json = ${values.scheduleJson},
            schedule_paused = ${values.schedulePaused},
            next_run_at = ${values.nextRunAt},
            last_triggered_at = ${values.lastTriggeredAt},
            schedule_run_count = ${values.scheduleRunCount},
            worker_activity_state = ${values.workerActivityState},
            last_worker_activity_at = ${values.lastWorkerActivityAt},
            consecutive_interrupt_count = ${values.consecutiveInterruptCount},
            updated_at = ${values.updatedAt},
            started_at = ${values.startedAt},
            completed_at = ${values.completedAt}
          WHERE item_id = ${item.itemId}
        `;
    };

    const listRecentNoteRows = SqlSchema.findAll({
      Request: Schema.Struct({ projectId: ProjectId, perItem: NonNegativeInt }),
      Result: NoteDbRow,
      execute: ({ projectId, perItem }) => sql`
      SELECT
        note_id AS "noteId",
        item_id AS "itemId",
        kind,
        text,
        created_at AS "createdAt",
        repeat_count AS "repeatCount",
        first_created_at AS "firstCreatedAt",
        last_occurred_at AS "lastOccurredAt",
        recent_timestamps_json AS "recentTimestampsJson"
      FROM (
        SELECT
          note_id,
          item_id,
          kind,
          text,
          created_at,
          repeat_count,
          first_created_at,
          last_occurred_at,
          recent_timestamps_json,
          ROW_NUMBER() OVER (
            PARTITION BY item_id ORDER BY created_at DESC, rowid DESC
          ) AS recency
        FROM vibe_item_notes
        WHERE item_id IN (SELECT item_id FROM vibe_items WHERE project_id = ${projectId})
      )
      WHERE recency <= ${perItem}
      ORDER BY item_id ASC, recency DESC
    `,
    });

    const listSnapshotNoteRows = SqlSchema.findAll({
      Request: Schema.Struct({
        projectId: ProjectId,
        perActiveItem: NonNegativeInt,
        perDoneItem: NonNegativeInt,
      }),
      Result: NoteDbRow,
      execute: ({ projectId, perActiveItem, perDoneItem }) => sql`
      SELECT
        note_id AS "noteId",
        item_id AS "itemId",
        kind,
        text,
        created_at AS "createdAt",
        repeat_count AS "repeatCount",
        first_created_at AS "firstCreatedAt",
        last_occurred_at AS "lastOccurredAt",
        recent_timestamps_json AS "recentTimestampsJson"
      FROM (
        SELECT
          notes.note_id,
          notes.item_id,
          notes.kind,
          notes.text,
          notes.created_at,
          notes.repeat_count,
          notes.first_created_at,
          notes.last_occurred_at,
          notes.recent_timestamps_json,
          items.status AS item_status,
          ROW_NUMBER() OVER (
            PARTITION BY notes.item_id ORDER BY notes.created_at DESC, notes.rowid DESC
          ) AS recency
        FROM vibe_item_notes AS notes
        JOIN vibe_items AS items ON items.item_id = notes.item_id
        WHERE items.project_id = ${projectId} AND notes.detail_only=0
      )
      WHERE recency <= CASE WHEN item_status = 'done' THEN ${perDoneItem} ELSE ${perActiveItem} END
      ORDER BY item_id ASC, recency DESC
    `,
    });

    const listItemNoteRows = SqlSchema.findAll({
      Request: Schema.Struct({ itemId: VibeItemId, limit: NonNegativeInt }),
      Result: NoteDbRow,
      execute: ({ itemId, limit }) => sql`
      SELECT
        note_id AS "noteId",
        item_id AS "itemId",
        kind,
        text,
        created_at AS "createdAt",
        repeat_count AS "repeatCount",
        first_created_at AS "firstCreatedAt",
        last_occurred_at AS "lastOccurredAt",
        recent_timestamps_json AS "recentTimestampsJson"
      FROM (
        SELECT note_id, item_id, kind, text, created_at, repeat_count, first_created_at, last_occurred_at, recent_timestamps_json, rowid
        FROM vibe_item_notes
        WHERE item_id = ${itemId}
        ORDER BY created_at DESC, rowid DESC
        LIMIT ${limit}
      )
      ORDER BY created_at ASC, rowid ASC
    `,
    });

    const listOwnerDecisionRows = SqlSchema.findAll({
      Request: Schema.Struct({ itemId: VibeItemId }),
      Result: OwnerDecisionDbRow,
      execute: ({ itemId }) => sql`
        SELECT decision_id AS "decisionId", item_id AS "itemId", thread_id AS "threadId",
          request_id AS "requestId", role, schedule_run AS "scheduleRun",
          questions_json AS "questions", criteria_json AS "criteria", asked_at AS "askedAt",
          answers_json AS "answers", answered_at AS "answeredAt",
          answered_sequence AS "answeredSequence", message_id AS "messageId",
          reversed_json AS "reversed"
        FROM vibe_item_decisions
        WHERE item_id = ${itemId} AND answers_json IS NOT NULL
        ORDER BY answered_sequence, decision_id
      `,
    });

    const saveOpenOwnerCard: VibeStoreShape["saveOpenOwnerCard"] = (card) =>
      sql`
        INSERT INTO vibe_item_decisions (
          decision_id, item_id, thread_id, request_id, role, schedule_run,
          questions_json, criteria_json, asked_at
        ) VALUES (
          ${card.decisionId}, ${card.itemId}, ${card.threadId}, ${card.requestId}, ${card.role},
          ${card.scheduleRun}, ${JSON.stringify(card.questions)}, ${JSON.stringify(card.criteria)},
          ${card.askedAt}
        ) ON CONFLICT (decision_id) DO NOTHING
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.saveOpenOwnerCard")));

    const insertNote: VibeStoreShape["insertNote"] = (note, options) =>
      sql`
        INSERT OR IGNORE INTO vibe_item_notes (note_id, item_id, kind, text, created_at,detail_only)
        VALUES (${note.noteId}, ${note.itemId}, ${note.kind}, ${note.text}, ${note.createdAt},${options?.detailOnly ? 1 : 0})
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.insertNote")));

    const getReviewRow = SqlSchema.findOneOption({
      Request: Schema.Struct({ reviewId: VibeReviewId }),
      Result: ReviewDbRow,
      execute: ({ reviewId }) =>
        sql`SELECT ${sql.literal(REVIEW_COLUMNS)} FROM vibe_reviews WHERE review_id = ${reviewId}`,
    });

    const getReviewByThreadRow = SqlSchema.findOneOption({
      Request: Schema.Struct({ threadId: ThreadId }),
      Result: ReviewDbRow,
      execute: ({ threadId }) => sql`
      SELECT ${sql.literal(REVIEW_COLUMNS)} FROM vibe_reviews
      WHERE reviewer_thread_id = ${threadId}
      ORDER BY
        CASE WHEN status = 'running' THEN 0 ELSE 1 END ASC,
        round DESC,
        created_at DESC
      LIMIT 1
    `,
    });

    const latestReviewRow = SqlSchema.findOneOption({
      Request: Schema.Struct({ itemId: VibeItemId }),
      Result: ReviewDbRow,
      execute: ({ itemId }) => sql`
      SELECT ${sql.literal(REVIEW_COLUMNS)} FROM vibe_reviews
      WHERE item_id = ${itemId}
      ORDER BY round DESC, created_at DESC
      LIMIT 1
    `,
    });

    const listReviewRows = SqlSchema.findAll({
      Request: Schema.Struct({ projectId: ProjectId }),
      Result: ReviewDbRow,
      execute: ({ projectId }) => sql`
      SELECT ${sql.literal(REVIEW_COLUMNS)}
      FROM vibe_reviews
      WHERE item_id IN (SELECT item_id FROM vibe_items WHERE project_id = ${projectId})
      ORDER BY item_id ASC, round ASC
    `,
    });

    const listItemReviewRows = SqlSchema.findAll({
      Request: Schema.Struct({ itemId: VibeItemId }),
      Result: ReviewDbRow,
      execute: ({ itemId }) => sql`
      SELECT ${sql.literal(REVIEW_COLUMNS)}
      FROM vibe_reviews
      WHERE item_id = ${itemId}
      ORDER BY round ASC
    `,
    });

    const reviewQuestionsLeftOpenRows = SqlSchema.findAll({
      Request: Schema.Struct({ projectId: ProjectId }),
      Result: Schema.Struct({
        itemId: VibeItemId,
        reviewId: VibeReviewId,
        round: NonNegativeInt,
        threadId: ThreadId,
      }),
      // An item still on its own review is waiting for that chat, not past it.
      execute: ({ projectId }) => sql`
      SELECT r.item_id AS "itemId", r.review_id AS "reviewId", r.round,
        r.reviewer_thread_id AS "threadId"
      FROM vibe_reviews AS r
      JOIN vibe_items AS i ON i.item_id = r.item_id
      JOIN projection_threads AS t ON t.thread_id = r.reviewer_thread_id
      WHERE r.question_left_open_at IS NOT NULL
        AND i.project_id = ${projectId}
        AND NOT (r.status = 'running' AND i.active_review_id IS r.review_id)
        AND t.pending_user_input_count > 0
        AND t.deleted_at IS NULL
        AND t.archived_at IS NULL
      ORDER BY r.question_left_open_at ASC, r.review_id ASC
    `,
    });

    const ClosedReviewNeedingSettleRow = Schema.Struct({
      ...ReviewDbRow.fields,
      projectId: ProjectId,
      reuseChats: Schema.Number,
    });

    const listClosedReviewsNeedingSettleRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: ClosedReviewNeedingSettleRow,
      execute: () => sql`
      SELECT
        reviews.review_id AS "reviewId",
        reviews.item_id AS "itemId",
        reviews.round,
        reviews.reviewer_thread_id AS "reviewerThreadId",
        reviews.status,
        reviews.target_grade AS "targetGrade",
        reviews.fast_mode AS "fastMode",
        reviews.evidence_json AS evidence,
        reviews.grades_json AS grades,
        reviews.summary,
        reviews.reviewed_commit AS "reviewedCommit",
        reviews.workspace_fingerprint AS "workspaceFingerprint",
        reviews.prompt_message_id AS "promptMessageId",
        reviews.prompt_dispatched_at AS "promptDispatchedAt",
        reviews.prompt_attempts AS "promptAttempts",
        reviews.nudged_at AS "nudgedAt",
        reviews.graded_at AS "gradedAt",
        reviews.question_left_open_at AS "questionLeftOpenAt",
        reviews.created_at AS "createdAt",
        reviews.completed_at AS "completedAt",
        items.project_id AS "projectId",
        boards.reuse_chats AS "reuseChats"
      FROM vibe_reviews AS reviews
      JOIN vibe_items AS items ON items.item_id = reviews.item_id
      JOIN vibe_boards AS boards ON boards.project_id = items.project_id
      JOIN projection_threads AS t ON t.thread_id = reviews.reviewer_thread_id
      WHERE reviews.status != 'running'
        AND NOT (reviews.status = 'paused' AND items.active_review_id IS reviews.review_id)
        AND boards.reuse_chats = 0
        AND t.deleted_at IS NULL
        AND t.is_side_chat = 0
        AND t.archived_at IS NULL
        AND (t.settled_override IS NULL OR t.settled_override != 'settled' OR t.settled_at IS NULL)
      ORDER BY reviews.completed_at ASC, reviews.review_id ASC
    `,
    });

    const writeReview = (review: VibeReviewRecord, mode: "insert" | "update") => {
      const grades = JSON.stringify(review.grades);
      const evidence = review.evidence ? JSON.stringify(review.evidence) : null;
      return mode === "insert"
        ? sql`
          INSERT INTO vibe_reviews (
            review_id, item_id, round, reviewer_thread_id, status, target_grade, fast_mode, grades_json, evidence_json,
            summary, reviewed_commit, workspace_fingerprint, prompt_message_id, prompt_dispatched_at,
            prompt_attempts, nudged_at, graded_at, created_at, completed_at
          ) VALUES (
            ${review.reviewId}, ${review.itemId}, ${review.round}, ${review.reviewerThreadId},
            ${review.status}, ${review.targetGrade}, ${review.fastMode ? 1 : 0}, ${grades}, ${evidence},
            ${review.summary},
            ${review.reviewedCommit ?? null},
            ${review.workspaceFingerprint}, ${review.promptMessageId}, ${review.promptDispatchedAt},
            ${review.promptAttempts}, ${review.nudgedAt}, ${review.gradedAt ?? null},
            ${review.createdAt}, ${review.completedAt}
          )
        `
        : sql`
          UPDATE vibe_reviews SET
            status = ${review.status},
            evidence_json = ${evidence},
            grades_json = ${grades},
            summary = ${review.summary},
            reviewed_commit = ${review.reviewedCommit ?? null},
            workspace_fingerprint = ${review.workspaceFingerprint},
            prompt_message_id = ${review.promptMessageId},
            prompt_dispatched_at = ${review.promptDispatchedAt},
            prompt_attempts = ${review.promptAttempts},
            nudged_at = ${review.nudgedAt},
            graded_at = ${review.gradedAt ?? null},
            completed_at = ${review.completedAt}
          WHERE review_id = ${review.reviewId}
        `;
    };

    const statusCountRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({
        projectId: ProjectId,
        status: VibeItemStatus,
        workspaceKind: Schema.NullOr(VibeWorkspaceKind),
        mergedCommit: Schema.NullOr(Schema.String),
        mergeAfter: Schema.Number,
        count: NonNegativeInt,
      }),
      execute: () => sql`
      SELECT project_id AS "projectId", status,
        merge_after_json IS NOT NULL AS "mergeAfter",
        workspace_kind AS "workspaceKind",
        CASE WHEN (status = 'done' OR (status = 'needs-you' AND deploy_recovery_json IS NOT NULL))
          AND NULLIF(merged_commit, '') IS NOT NULL THEN 'landed' END AS "mergedCommit",
        COUNT(*) AS count
      FROM vibe_items
      WHERE NOT (status = 'needs-you' AND COALESCE(attention_kind, '') = 'reviewer-edit-cancelled')
      GROUP BY project_id, status, "workspaceKind", "mergedCommit", "mergeAfter"
    `,
    });

    const reviewCountRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ projectId: ProjectId, status: Schema.String, count: NonNegativeInt }),
      execute: () => sql`
      SELECT items.project_id AS "projectId", reviews.status AS status, COUNT(*) AS count
      FROM vibe_reviews AS reviews
      JOIN vibe_items AS items ON items.item_id = reviews.item_id
      GROUP BY items.project_id, reviews.status
    `,
    });

    const activeTitleRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ projectId: ProjectId, title: Schema.String }),
      execute: () => sql`
      SELECT project_id AS "projectId", title
      FROM vibe_items
      WHERE status IN ('working', 'reviewing', 'merging')
      ORDER BY started_at ASC
    `,
    });

    const attentionItemRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({
        projectId: ProjectId,
        itemId: VibeItemId,
        title: Schema.String,
        attentionKind: Schema.NullOr(VibeAttentionKind),
        attentionMessage: NullableString,
        attentionAt: Schema.NullOr(IsoDateTime),
        workerThreadId: Schema.NullOr(ThreadId),
        advisorThreadId: Schema.NullOr(ThreadId),
        activeReviewId: NullableString,
        reviewerThreadId: Schema.NullOr(ThreadId),
        releaseThreadId: Schema.NullOr(ThreadId),
      }),
      execute: () => sql`
      SELECT
        i.project_id AS "projectId",
        i.item_id AS "itemId",
        i.title,
        i.attention_kind AS "attentionKind",
        i.attention_message AS "attentionMessage",
        i.attention_at AS "attentionAt",
        i.worker_thread_id AS "workerThreadId",
        i.advisor_thread_id AS "advisorThreadId",
        i.active_review_id AS "activeReviewId",
        r.reviewer_thread_id AS "reviewerThreadId",
        i.release_thread_id AS "releaseThreadId"
      FROM vibe_items AS i
      LEFT JOIN vibe_reviews AS r
        ON r.review_id = i.active_review_id AND r.item_id = i.item_id
      WHERE i.status = 'needs-you'
        AND i.attention_kind IS NOT NULL
        AND i.attention_kind != 'reviewer-edit-cancelled'
        AND i.attention_message IS NOT NULL
        AND i.attention_at IS NOT NULL
      ORDER BY i.updated_at DESC
    `,
    });

    const activeDeployCountRows = SqlSchema.findAll({
      Request: Schema.UndefinedOr(ProjectId),
      Result: Schema.Struct({
        projectId: ProjectId,
        count: NonNegativeInt,
        releaseId: VibeReleaseId,
        deployStatus: Schema.Literals(["queued", "running"]),
        deployStartedAt: Schema.NullOr(IsoDateTime),
        deployEstimatedCompletionAt: Schema.NullOr(IsoDateTime),
        isPaused: Schema.Number,
      }),
      execute: (projectId) => sql`
      SELECT projectId, count, releaseId, deployStatus, deployStartedAt, deployEstimatedCompletionAt, isPaused
      FROM (
        SELECT project_id AS projectId, COUNT(*) OVER (PARTITION BY project_id) AS count,
          release_id AS releaseId, deploy_status AS deployStatus,
          deploy_started_at AS deployStartedAt, deploy_estimated_completion_at AS deployEstimatedCompletionAt,
          CASE WHEN deploy_paused_json IS NOT NULL THEN 1 ELSE 0 END AS isPaused,
          ROW_NUMBER() OVER (
            PARTITION BY project_id
            ORDER BY (deploy_status = 'running' AND deploy_paused_json IS NULL AND deploy_estimated_completion_at IS NOT NULL) DESC,
              (deploy_status = 'running' AND deploy_paused_json IS NULL) DESC,
              created_at DESC, release_id DESC
          ) AS rank
        FROM vibe_releases
        WHERE deploy_status IN ('queued', 'running')
          ${projectId === undefined ? sql`` : sql`AND project_id = ${projectId}`}
      ) WHERE rank = 1
    `,
    });

    const pausedDeployRows = SqlSchema.findAll({
      Request: Schema.UndefinedOr(ProjectId),
      Result: Schema.Struct({
        projectId: ProjectId,
        releaseId: VibeReleaseId,
        releaseVersion: NullableString,
        deployThreadId: Schema.NullOr(ThreadId),
        deployPaused: NullableString,
      }),
      execute: (projectId) => sql`
      SELECT
        project_id AS "projectId",
        release_id AS "releaseId",
        release_version AS "releaseVersion",
        deploy_thread_id AS "deployThreadId",
        deploy_paused_json AS "deployPaused"
      FROM vibe_releases
      WHERE deploy_status = 'running'
        AND deploy_paused_json IS NOT NULL
        ${projectId === undefined ? sql`` : sql`AND project_id = ${projectId}`}
      ORDER BY created_at DESC, release_id DESC
    `,
    });

    const deployAlertRows = SqlSchema.findAll({
      Request: Schema.Struct({
        projectId: Schema.UndefinedOr(ProjectId),
        includeRepaired: Schema.Boolean,
      }),
      Result: Schema.Struct({
        projectId: ProjectId,
        releaseId: VibeReleaseId,
        workspaceRoot: NullableString,
        baseBranch: NullableString,
        shippedAt: Schema.NullOr(IsoDateTime),
        attemptOrder: NonNegativeInt,
        unacknowledged: Schema.Number,
        repaired: Schema.Number,
        releaseVersion: NullableString,
        deployError: NullableString,
        deploySummary: NullableString,
        deployCompletedAt: Schema.NullOr(IsoDateTime),
        createdAt: IsoDateTime,
      }),
      execute: ({ projectId, includeRepaired }) => sql`
      WITH ranked AS (
        SELECT release_id, ${sql.literal(deployScopeRank("attempt"))} AS scope_rank
        FROM vibe_releases
        WHERE project_id IN (
          SELECT project_id FROM vibe_releases
          WHERE ${
            includeRepaired
              ? sql`deploy_status = 'failed' AND deploy_failure_acknowledged_at IS NULL`
              : sql`${sql.literal(UNACKNOWLEDGED_DEPLOY)}`
          }
          ${projectId === undefined ? sql`` : sql`AND project_id = ${projectId}`}
        )
        AND status != 'cancelled'
        AND (
          deploy_status IN ('queued', 'running', 'succeeded', 'failed')
          OR ever_deployed = 1
          OR (status IN ('shipping', 'changes-requested') AND deploy_execution_json IS NOT NULL)
        )
      )
      SELECT
        workspace_root AS "workspaceRoot",
        base_branch AS "baseBranch",
        shipped_at AS "shippedAt",
        deploy_attempt_order AS "attemptOrder",
        CASE WHEN ${sql.literal(UNACKNOWLEDGED_DEPLOY)} THEN 1 ELSE 0 END AS unacknowledged,
        CASE WHEN ${sql.literal(REPAIRED_DEPLOY)} THEN 1 ELSE 0 END AS repaired,
        project_id AS "projectId",
        release_id AS "releaseId",
        release_version AS "releaseVersion",
        ${
          projectId === undefined
            ? sql`deploy_error AS "deployError", deploy_summary AS "deploySummary"`
            : sql`NULL AS "deployError", NULL AS "deploySummary"`
        },
        deploy_completed_at AS "deployCompletedAt",
        created_at AS "createdAt"
      FROM vibe_releases
      WHERE release_id IN (SELECT release_id FROM ranked WHERE scope_rank = 1)
      ORDER BY COALESCE(deploy_completed_at, created_at) DESC
    `,
    });

    const promptTurnRow = SqlSchema.findOneOption({
      Request: Schema.Struct({ threadId: ThreadId, messageId: MessageId }),
      Result: Schema.Struct({
        turnId: Schema.NullOr(TurnId),
        state: Schema.String,
        requestedAt: IsoDateTime,
        blockedReason: Schema.NullOr(Schema.String),
        deliveryUpdatedAt: Schema.NullOr(IsoDateTime),
      }),
      execute: ({ threadId, messageId }) => sql`
      WITH started AS (
        SELECT turn_id, state, requested_at
        FROM projection_turns
        WHERE thread_id = ${threadId} AND pending_message_id = ${messageId}
          AND turn_id IS NOT NULL
        ORDER BY COALESCE(started_at, requested_at) DESC, row_id DESC
        LIMIT 1
      )
      SELECT turn_id AS "turnId", state, requested_at AS "requestedAt",
        NULL AS "blockedReason", NULL AS "deliveryUpdatedAt" FROM started
      UNION ALL
      -- A steer into an existing turn can have a provider receipt without
      -- its own turn row. A late receipt takes precedence over cancellation.
      SELECT NULL, CASE WHEN state = 'cancelled' AND EXISTS (
        SELECT 1 FROM projection_thread_activities AS receipt
        WHERE receipt.thread_id = ${threadId} AND receipt.kind = 'message.delivered'
          AND receipt.created_at >= work.created_at
          AND json_extract(receipt.payload_json, '$.messageId') = ${messageId}
      ) THEN 'completed' ELSE state END, created_at, blocked_reason, updated_at
      FROM thread_work_obligations AS work
      WHERE thread_id = ${threadId} AND source_turn_id = ${activeTurnWorkSourceId(MessageId.make(messageId))}
        AND kind = 'active-turn-recovery' AND NOT EXISTS (SELECT 1 FROM started)
    `,
    });

    // agentAutoResumeIds embeds the parent turn ID in the next prompt; owner
    // question answers, inline steers, and direct chat replies after a resolved
    // question also continue the item's work.
    const builderContinuationRow = SqlSchema.findOneOption({
      Request: Schema.Struct({
        threadId: ThreadId,
        turnId: TurnId,
        since: IsoDateTime,
        itemId: Schema.optionalKey(VibeItemId),
      }),
      Result: Schema.Struct({ turnId: TurnId, state: Schema.String }),
      execute: ({ threadId, turnId, since, itemId }) => sql`
      WITH RECURSIVE
      question_window AS (
        SELECT COALESCE(
          (
            SELECT MIN(created_at)
            FROM projection_thread_activities
            WHERE thread_id = ${threadId}
              AND kind = 'user-input.requested'
              AND created_at >= ${since}
          ),
          ${since}
        ) AS first_question_at
        WHERE EXISTS (
          SELECT 1
          FROM projection_thread_activities AS resolved
          WHERE resolved.thread_id = ${threadId}
            AND resolved.kind = 'user-input.resolved'
            AND resolved.created_at >= ${since}
        )
      ),
      candidates AS MATERIALIZED (
        SELECT row_id, turn_id, pending_message_id, state, requested_at
        FROM projection_turns
        WHERE thread_id = ${threadId} AND requested_at >= ${since}
          AND turn_id IS NOT NULL
          AND pending_message_id IS NOT NULL
          AND (
            pending_message_id LIKE 'agent-auto-resume-message:%'
            OR pending_message_id LIKE 'active-turn-recovery-delivery:%'
            OR pending_message_id LIKE 'startup-auto-resume-message:%'
            OR pending_message_id LIKE 'user-question-response:%'
            OR pending_message_id LIKE 'user-input-response:%'
            OR pending_message_id LIKE 'response-approval-response:%'
            OR pending_message_id LIKE 'action-approval-response:%'
            OR (${itemId === undefined ? sql`0` : sql`pending_message_id LIKE ${`vibe-steer:${itemId}:%`}`})
            OR (
              (SELECT first_question_at FROM question_window) IS NOT NULL
              AND requested_at >= (SELECT first_question_at FROM question_window)
              AND EXISTS (
                SELECT 1 FROM projection_thread_messages AS msg
                WHERE msg.thread_id = ${threadId}
                  AND msg.message_id = projection_turns.pending_message_id
                  AND msg.role = 'user'
                  AND (msg.input_origin IS NULL OR msg.input_origin != 'agent-loop')
                  AND msg.message_id NOT LIKE 'vibe:%'
              )
            )
          )
      ),
      chain(turn_id) AS (
        SELECT ${turnId}
        UNION
        SELECT child.turn_id FROM candidates child
        WHERE child.pending_message_id NOT LIKE 'agent-auto-resume-message:%'
        UNION
        SELECT child.turn_id FROM candidates child JOIN chain parent
          ON child.pending_message_id = 'agent-auto-resume-message:' || ${threadId} || ':' || parent.turn_id
      )
      SELECT turn_id AS "turnId", state FROM candidates JOIN chain USING (turn_id)
      ORDER BY requested_at DESC, row_id DESC LIMIT 1
    `,
    });

    const unsettledAdvisorThreadRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ threadId: ThreadId }),
      execute: () => sql`
      SELECT thread_id AS "threadId"
      FROM projection_threads
      WHERE thread_id LIKE 'vibe-advisor:%'
        AND is_side_chat = 0
        AND archived_at IS NULL
        AND (settled_override IS NULL OR settled_override != 'settled')
    `,
    });

    const unsettledReleaseThreadRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ threadId: ThreadId }),
      execute: () => sql`
      SELECT thread_id AS "threadId"
      FROM projection_threads
      WHERE thread_id LIKE 'vibe-release:%'
        AND archived_at IS NULL
        AND (settled_override IS NULL OR settled_override != 'settled')
    `,
    });

    const unsettledDeployThreadRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ threadId: ThreadId }),
      execute: () => sql`
      SELECT thread_id AS "threadId"
      FROM projection_threads
      WHERE thread_id LIKE 'vibe-deploy:%'
        AND archived_at IS NULL
        AND (settled_override IS NULL OR settled_override != 'settled')
    `,
    });

    const unsettledHelperThreadRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ threadId: ThreadId }),
      execute: () => sql`
      SELECT thread_id AS "threadId"
      FROM projection_threads
      WHERE thread_id LIKE 'vibe-tag:%'
        AND archived_at IS NULL
        AND (settled_override IS NULL OR settled_override != 'settled')
    `,
    });

    const latestAssistantRow = SqlSchema.findOneOption({
      Request: Schema.Struct({
        threadId: ThreadId,
        since: Schema.String,
        turnId: Schema.optionalKey(TurnId),
      }),
      Result: Schema.Struct({ text: Schema.String, createdAt: IsoDateTime }),
      execute: ({ threadId, since, turnId }) => sql`
      SELECT text, created_at AS "createdAt"
      FROM projection_thread_messages
      WHERE thread_id = ${threadId}
        AND role = 'assistant'
        AND is_streaming = 0
        AND created_at >= ${since}
        ${turnId === undefined ? sql`` : sql`AND turn_id = ${turnId}`}
      ORDER BY created_at DESC, message_id DESC
      LIMIT 1
    `,
    });

    const latestModelRow = SqlSchema.findOneOption({
      Request: Schema.Struct({ projectId: ProjectId }),
      Result: Schema.Struct({ modelSelection: Schema.fromJsonString(ModelSelection) }),
      execute: ({ projectId }) => sql`
      SELECT model_selection_json AS "modelSelection"
      FROM projection_threads
      WHERE project_id = ${projectId}
        AND deleted_at IS NULL
        AND model_selection_json IS NOT NULL
      ORDER BY created_at DESC
      LIMIT 1
    `,
    });

    const getThreadState: VibeStoreShape["getThreadState"] = Effect.fn("VibeStore.getThreadState")(
      function* (threadId) {
        const [row] = yield* sql<{
          readonly archivedAt: string | null;
          readonly deletedAt: string | null;
        }>`
        SELECT archived_at AS "archivedAt", deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE thread_id = ${threadId}
        LIMIT 1
      `;
        if (row) {
          if (row.deletedAt !== null) return "deleted" as const;
          if (row.archivedAt !== null) return "archived" as const;
          return "active" as const;
        }
        const [deletedTombstone] = yield* sql<{ readonly present: number }>`
        SELECT 1 AS "present"
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId}
          AND event_type = 'thread.deleted'
        LIMIT 1
      `;
        return deletedTombstone ? ("deleted" as const) : ("absent" as const);
      },
      (effect) => Effect.mapError(effect, mapStoreError("VibeStore.getThreadState")),
    );

    const listThreadImages: VibeStoreShape["listThreadImages"] = ({ threadIds, limit }) =>
      Effect.gen(function* () {
        const images: Array<VibeImageRow & { readonly rowOrder: number }> = [];
        for (const threadId of new Set(threadIds)) {
          // display_image posts one durable assistant attachment outside a turn.
          // Never include user uploads or use an ID belonging to another chat.
          const posted = yield* sql<{
            readonly attachments: string;
            readonly createdAt: string;
            readonly rowId: number;
          }>`
            SELECT attachments_json AS attachments, created_at AS createdAt, rowid AS rowId
            FROM projection_thread_messages
            WHERE thread_id = ${threadId} AND role = 'assistant'
              AND message_id GLOB 'agent-image:*' AND turn_id IS NULL AND is_streaming = 0
              AND length(attachments_json) BETWEEN 2 AND 4096
            ORDER BY created_at DESC, rowid DESC
            LIMIT ${IMAGE_SCAN_ROWS_PER_THREAD}
          `;
          const segment = toSafeThreadAttachmentSegment(threadId);
          for (const row of posted) {
            const attachments = Option.getOrNull(decodeAttachmentsJson(row.attachments));
            const image = attachments?.[0];
            if (
              !image ||
              attachments?.length !== 1 ||
              !segment ||
              parseThreadSegmentFromAttachmentId(image.id) !== segment
            ) {
              continue;
            }
            images.push({
              threadId,
              source: "display_image",
              attachmentId: image.id,
              title: image.name,
              createdAt: row.createdAt,
              rowOrder: row.rowId * 1_000,
            });
          }
          const rows = yield* sql<{
            readonly payloadJson: string;
            readonly createdAt: string;
            readonly rowId: number;
          }>`
          SELECT payload_json AS "payloadJson", created_at AS "createdAt", rowid AS "rowId"
          FROM (
            SELECT payload_json, created_at, rowid
            FROM projection_thread_activities
            WHERE thread_id = ${threadId} AND kind = 'tool.completed'
            ORDER BY created_at DESC, rowid DESC
            LIMIT ${IMAGE_SCAN_ROWS_PER_THREAD}
          )
          WHERE instr(payload_json, '"attachmentId"') > 0
          ORDER BY created_at DESC, rowid DESC
          LIMIT ${limit}
        `;
          for (const row of rows) {
            const extracted = extractToolResultImages(row.payloadJson);
            for (let index = extracted.length - 1; index >= 0; index -= 1) {
              const image = extracted[index]!;
              images.push({
                threadId,
                ...image,
                createdAt: row.createdAt,
                rowOrder: row.rowId * 1_000 + index,
              });
            }
          }
        }
        // A replay or a tool echo must not take another gallery slot.
        const seen = new Set<string>();
        const postedIds = new Set(
          images.filter((image) => image.source).map((image) => image.attachmentId),
        );
        return images
          .toSorted((a, b) => {
            const bMs = Date.parse(b.createdAt);
            const aMs = Date.parse(a.createdAt);
            if (!Number.isNaN(bMs) && !Number.isNaN(aMs) && bMs !== aMs) {
              return bMs - aMs;
            }
            if (a.createdAt !== b.createdAt) {
              return a.createdAt < b.createdAt ? 1 : -1;
            }
            return b.rowOrder - a.rowOrder;
          })
          .filter((image) => {
            if (!image.source && postedIds.has(image.attachmentId)) return false;
            if (seen.has(image.attachmentId)) return false;
            seen.add(image.attachmentId);
            return true;
          })
          .slice(0, limit)
          .map(({ rowOrder: _rowOrder, ...rest }) => rest);
      }).pipe(Effect.mapError(mapStoreError("VibeStore.listThreadImages")));

    const readDeployDrain = (projectId: ProjectId) =>
      sql<{
        readonly startedAt: string;
        readonly releaseId: VibeReleaseId | null;
        readonly drain: string | null;
      }>`SELECT started_at AS "startedAt", release_id AS "releaseId", drain_json AS "drain"
      FROM vibe_deploy_drains WHERE project_id = ${projectId}`.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            projectId,
            startedAt: row.startedAt,
            releaseId: row.releaseId,
            drain: deployDrainOrNull(row.drain),
          })),
        ),
      );

    const store: VibeStoreShape = {
      listRecentProjectRoots: (excludingProjectId) =>
        sql<{ workspaceRoot: string }>`
        SELECT workspace_root AS "workspaceRoot" FROM projection_projects
        WHERE deleted_at IS NULL AND project_id != ${excludingProjectId}
        ORDER BY updated_at DESC, project_id
        LIMIT 24
      `.pipe(
          Effect.map((rows) => rows.map((row) => row.workspaceRoot)),
          Effect.mapError(mapStoreError("VibeStore.listRecentProjectRoots")),
        ),
      withTransaction: (effect) =>
        sql
          .withTransaction(effect)
          .pipe(
            Effect.catchTag("SqlError", (error) =>
              Effect.fail(mapStoreError("VibeStore.withTransaction")(error)),
            ),
          ),
      getBoard: (projectId) =>
        getBoardRow({ projectId }).pipe(
          Effect.map(Option.map(toBoard)),
          Effect.mapError(mapStoreError("VibeStore.getBoard")),
        ),
      listBoards: () =>
        listBoardRows(undefined).pipe(
          Effect.map((rows) => rows.map(toBoard)),
          Effect.mapError(mapStoreError("VibeStore.listBoards")),
        ),
      insertBoardIfMissing,
      saveBoard,
      resumeDueAutoDequeue,
      updateBoardSteering,
      getWorkspaceSettings: (projectId, root) =>
        getWorkspaceSettingsRow({ projectId, root }).pipe(
          Effect.map(Option.map((row) => row.settings)),
          Effect.mapError(mapStoreError("VibeStore.getWorkspaceSettings")),
        ),
      listWorkspaceSettings: (projectId, roots) =>
        roots.length === 0
          ? Effect.succeed(new Map())
          : listWorkspaceSettingsRows({ projectId, roots }).pipe(
              Effect.map((rows) => new Map(rows.map(({ root, settings }) => [root, settings]))),
              Effect.mapError(mapStoreError("VibeStore.listWorkspaceSettings")),
            ),
      invalidateDeployExecution: (threadId, detail) =>
        sql`UPDATE vibe_releases SET deploy_execution_json = NULL, deploy_error = ${detail}
          WHERE deploy_thread_id = ${threadId} AND deploy_status = 'running'
          AND deploy_execution_json IS NOT NULL`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.invalidateDeployExecution")),
        ),
      saveWorkspaceSettings,
      saveScopedBoard: (board, settings, disarmDeployRoot) => {
        const disarmRoots =
          disarmDeployRoot === undefined
            ? []
            : /^[a-zA-Z]:\\/u.test(disarmDeployRoot)
              ? [disarmDeployRoot, disarmDeployRoot.replace(/\\/gu, "/")]
              : /^[a-zA-Z]:\//u.test(disarmDeployRoot)
                ? [disarmDeployRoot, disarmDeployRoot.replace(/\//gu, "\\")]
                : [disarmDeployRoot];
        return sql
          .withTransaction(
            Effect.forEach(
              settings,
              ([root, settings]) => saveWorkspaceSettings(board.projectId, root, settings),
              { discard: true },
            ).pipe(
              Effect.andThen(saveBoard(board)),
              Effect.andThen(
                disarmRoots.length === 0
                  ? Effect.void
                  : sql`UPDATE vibe_releases SET deploy_execution_json = NULL
                      WHERE project_id = ${board.projectId} AND workspace_root IN ${sql.in(disarmRoots)}
                      AND status IN ('shipping', 'changes-requested') AND deploy_status IS NULL`,
              ),
              Effect.asVoid,
            ),
          )
          .pipe(Effect.mapError(mapStoreError("VibeStore.saveScopedBoard")));
      },
      getItem: (itemId) =>
        getItemRow({ itemId }).pipe(
          Effect.map(Option.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.getItem")),
        ),
      getItemByWorkerThread: (threadId) =>
        getItemByWorkerThreadRow({ threadId }).pipe(
          Effect.map(Option.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.getItemByWorkerThread")),
        ),
      getItemByReleaseThread: (threadId) =>
        getItemByReleaseThreadRow({ threadId }).pipe(
          Effect.map(Option.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.getItemByReleaseThread")),
        ),
      listItems: (projectId) =>
        listItemRows({ projectId }).pipe(
          Effect.map((rows) => rows.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.listItems")),
        ),
      listShippingReleases: (projectId) =>
        listShippingReleaseRows(projectId).pipe(
          Effect.map((rows) => rows.map(toReleaseRecord)),
          Effect.mapError(mapStoreError("VibeStore.listShippingReleases")),
        ),
      nextQueuedItem: (projectId, nowIso) =>
        nextQueuedItemRow({ projectId, nowIso }).pipe(
          Effect.map(Option.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.nextQueuedItem")),
        ),
      listCapacityItems: () =>
        listActiveItemRows(true).pipe(
          Effect.map((rows) => rows.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.listCapacityItems")),
        ),
      listActiveItems: () =>
        listActiveItemRows(false).pipe(
          Effect.map((rows) => rows.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.listActiveItems")),
        ),
      countActiveItems: (projectId) =>
        sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM vibe_items
        WHERE project_id = ${projectId} AND status IN ('working', 'reviewing', 'merging')
      `.pipe(
          Effect.map((rows) => Number(rows[0]?.count ?? 0)),
          Effect.mapError(mapStoreError("VibeStore.countActiveItems")),
        ),
      // Mirrors `vibeActivationBlocker` in @t3tools/shared/vibe: every merge
      // priority in a holding status holds the board, whatever stopped it,
      // unless its own merge is held on purpose.
      activationBlocker: (projectId) =>
        sql<{
          itemId: VibeItemId;
          title: string;
          status: VibeItemStatus;
          deployRecoveryJson: string | null;
        }>`
        SELECT
          item_id AS "itemId",
          title,
          status,
          deploy_recovery_json AS "deployRecoveryJson"
        FROM vibe_items
        WHERE project_id = ${projectId} AND merge_priority = 1
          AND NOT ${sql.literal(MERGE_HELD)}
          AND ${sql.in("status", VIBE_BOARD_HOLDING_STATUSES)}
        ORDER BY CASE
          WHEN status IN ('working', 'reviewing', 'merging', 'waiting-resource')
            OR (
              status = 'needs-you'
              AND attention_kind IN (
                'reviewer-edited',
                'review-commit-blocked',
                'release-commit-blocked'
              )
            )
          THEN 0
          WHEN status = 'queued' THEN 1
          ELSE 2
        END,
          position, created_at, item_id
        LIMIT 1
      `.pipe(
          Effect.map((rows) => {
            const row = rows[0];
            if (!row) return null;
            let isCapacityHold = false;
            if (row.deployRecoveryJson !== null) {
              try {
                const parsed = JSON.parse(row.deployRecoveryJson) as {
                  capacityHold?: unknown;
                } | null;
                isCapacityHold = parsed?.capacityHold === true;
              } catch {
                isCapacityHold = false;
              }
            }
            return {
              itemId: row.itemId,
              title: row.title,
              status: row.status,
              isDeployRecovery: row.deployRecoveryJson !== null,
              isCapacityHold,
            };
          }),
          Effect.mapError(mapStoreError("VibeStore.activationBlocker")),
        ),
      listProjectItemsByStatus: (projectId, statuses) =>
        listProjectItemRowsByStatus({ projectId, statuses }).pipe(
          Effect.map((rows) => rows.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.listProjectItemsByStatus")),
        ),
      listProjectsWithWaitingItems: () =>
        sql<{ readonly projectId: string; readonly place: number }>`
        SELECT project_id AS "projectId", MIN(${sql.literal(placeInLine())}) AS "place"
        FROM vibe_items
        WHERE status IN ('queued', 'waiting-resource', 'waiting-merge')
          AND NOT ${sql.literal(WAITING_FOR_SOMETHING)}
        GROUP BY project_id
      `.pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              projectId: ProjectId.make(row.projectId),
              goesFirst: row.place < VIBE_ORDINARY_PLACE_IN_LINE,
            })),
          ),
          Effect.mapError(mapStoreError("VibeStore.listProjectsWithWaitingItems")),
        ),
      nextQueuedItemId: (projectId, nowIso, skip, options) => {
        const preemptedFilter =
          options?.onlyPreempted === true ? sql`AND preempted_at IS NOT NULL` : sql``;
        return sql<{ itemId: VibeItemId }>`
        SELECT item_id AS "itemId"
        FROM (
          SELECT item_id, 0 AS rank FROM (
            SELECT item_id FROM vibe_items
            WHERE project_id = ${projectId}
              AND status = 'queued'
              AND merge_priority = 1
              AND ${notHoldStopped}
              AND NOT ${sql.literal(MERGE_HELD)}
              AND NOT ${sql.literal(HAS_WAIT)}
              ${preemptedFilter}
              AND (
                started_at IS NOT NULL
                OR worker_thread_id IS NOT NULL
                OR (schedule_paused = 0 AND (next_run_at IS NULL OR next_run_at <= ${nowIso}))
              )
            ORDER BY
              ${sql.literal(priorityRank())},
              position,
              created_at,
              item_id
            LIMIT 1
          )
          UNION ALL
          SELECT item_id, 1 AS rank FROM (
            SELECT item_id FROM vibe_items
            WHERE project_id = ${projectId}
              AND status = 'queued'
              AND ${notHoldVetoed}
              AND ${notHoldStopped}
              AND NOT ${sql.literal(CONTAINED)}
              AND NOT ${sql.literal(HAS_WAIT)}
              ${preemptedFilter}
              AND item_id NOT IN (SELECT value FROM json_each(${JSON.stringify([...(skip ?? [])])}))
              AND (
                started_at IS NOT NULL
                OR worker_thread_id IS NOT NULL
                OR (schedule_paused = 0 AND (next_run_at IS NULL OR next_run_at <= ${nowIso}))
              )
            ORDER BY
              ${sql.literal(goesFirstInLine())},
              -- Work a restart cut short goes first, but only among ordinary tickets.
              CASE WHEN ${sql.literal(placeInLine())} < ${VIBE_ORDINARY_PLACE_IN_LINE}
                THEN 0 ELSE restart_cut_at IS NULL END,
              ${sql.literal(placeInLine())},
              position,
              created_at,
              item_id
            LIMIT 1
          )
        )
        ORDER BY rank LIMIT 1
      `.pipe(
          Effect.map((rows) => rows[0]?.itemId ?? null),
          Effect.mapError(mapStoreError("VibeStore.nextQueuedItemId")),
        );
      },
      clearProjectPreemptedResume: (projectId) =>
        sql`
        UPDATE vibe_items
        SET preempted_at = NULL
        WHERE project_id = ${projectId} AND preempted_at IS NOT NULL
      `.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.clearProjectPreemptedResume")),
        ),
      listDueScheduledItems: (nowIso) =>
        listDueScheduledItemRows(nowIso).pipe(
          Effect.map((rows) => rows.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.listDueScheduledItems")),
        ),
      scheduledCounts: (nowIso) =>
        sql<{ projectId: ProjectId; count: number }>`
        SELECT project_id AS "projectId", COUNT(*) AS count
        FROM vibe_items
        WHERE status = 'queued'
          AND started_at IS NULL
          AND worker_thread_id IS NULL
          AND (
            schedule_paused = 1
            OR (next_run_at IS NOT NULL AND next_run_at > ${nowIso})
          )
        GROUP BY project_id
      `.pipe(
          Effect.map((rows) =>
            rows.map((row) => ({ projectId: row.projectId, count: Number(row.count) })),
          ),
          Effect.mapError(mapStoreError("VibeStore.scheduledCounts")),
        ),
      hasPendingInterrupts: (projectId) =>
        sql`SELECT 1 FROM vibe_pending_interrupts WHERE project_id = ${projectId} LIMIT 1`.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(mapStoreError("VibeStore.hasPendingInterrupts")),
        ),
      listPendingInterrupts: (projectId) =>
        sql<Parameters<typeof toPendingInterrupt>[0]>`
        SELECT ${pendingInterruptColumns} FROM vibe_pending_interrupts
        ${projectId === undefined ? sql`` : sql`WHERE project_id = ${projectId}`}
      `.pipe(
          Effect.map((rows) => rows.map(toPendingInterrupt)),
          Effect.mapError(mapStoreError("VibeStore.listPendingInterrupts")),
        ),
      savePendingInterrupt: (entry) =>
        sql`
        INSERT INTO vibe_pending_interrupts (project_id, thread_id, command_id, requested_at)
        VALUES (${entry.projectId}, ${entry.threadId}, ${entry.commandId}, ${entry.requestedAt})
        ON CONFLICT(project_id, thread_id) DO NOTHING
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.savePendingInterrupt"))),
      listDueInterrupts: (now) =>
        sql<Parameters<typeof toPendingInterrupt>[0]>`
        SELECT ${pendingInterruptColumns} FROM vibe_pending_interrupts
        WHERE next_attempt_at IS NULL OR next_attempt_at <= ${now}
        ORDER BY next_attempt_at LIMIT 16
      `.pipe(
          Effect.map((rows) => rows.map(toPendingInterrupt)),
          Effect.mapError(mapStoreError("VibeStore.listDueInterrupts")),
        ),
      claimInterruptAttempt: ({ previous, commandId, now, nextAttemptAt }) =>
        sql`
        UPDATE vibe_pending_interrupts
        SET command_id = ${commandId}, requested_at = ${now},
          next_attempt_at = ${nextAttemptAt}, attempts = attempts + 1
        WHERE project_id = ${previous.projectId} AND thread_id = ${previous.threadId}
          AND command_id = ${previous.commandId}
          AND (next_attempt_at IS NULL OR next_attempt_at <= ${now})
        RETURNING command_id
      `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(mapStoreError("VibeStore.claimInterruptAttempt")),
        ),
      runtimeEpoch,
      processes: makeProcessRegistry(sql, runtimeEpoch, host),
      interruptChanges,
      interruptPreviouslyFailed: (commandId) =>
        sql`SELECT 1 FROM vibe_pending_interrupts WHERE command_id = ${commandId} AND failed = 1 AND failed_epoch = ${runtimeEpoch} LIMIT 1`.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(mapStoreError("VibeStore.interruptPreviouslyFailed")),
        ),
      recordInterruptOutcome: ({ threadId, commandId, stopped, dispatchFailed }) =>
        (stopped
          ? sql<{
              projectId: ProjectId;
            }>`DELETE FROM vibe_pending_interrupts WHERE command_id = ${commandId} AND thread_id = ${threadId} RETURNING project_id AS "projectId"`
          : dispatchFailed
            ? sql<{
                projectId: ProjectId;
              }>`UPDATE vibe_pending_interrupts SET failed = 2 WHERE command_id = ${commandId} AND thread_id = ${threadId} AND failed = 0 RETURNING project_id AS "projectId"`
            : sql<{
                projectId: ProjectId;
              }>`UPDATE vibe_pending_interrupts SET failed = 1, failed_epoch = ${runtimeEpoch} WHERE command_id = ${commandId} AND thread_id = ${threadId} AND (failed <> 1 OR failed_epoch IS NULL OR failed_epoch <> ${runtimeEpoch}) RETURNING project_id AS "projectId"`
        ).pipe(
          Effect.flatMap((rows) =>
            Effect.forEach(rows, (row) => PubSub.publish(interruptChanges, row.projectId), {
              discard: true,
            }),
          ),
          Effect.mapError(mapStoreError("VibeStore.recordInterruptOutcome")),
        ),
      hasFailedInterrupts: (projectId) =>
        sql`SELECT 1 FROM vibe_pending_interrupts WHERE project_id = ${projectId} AND failed <> 0 LIMIT 1`.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(mapStoreError("VibeStore.hasFailedInterrupts")),
        ),
      listUnconfirmedInterruptThreads: (projectId) =>
        sql<{ threadId: ThreadId }>`
        SELECT thread_id AS "threadId" FROM vibe_pending_interrupts
        WHERE project_id = ${projectId} AND failed <> 0
        ORDER BY thread_id
      `.pipe(
          Effect.map((rows) => rows.map((row) => row.threadId)),
          Effect.mapError(mapStoreError("VibeStore.listUnconfirmedInterruptThreads")),
        ),
      clearPendingInterrupts: (projectId) =>
        sql<{ projectId: ProjectId }>`
        DELETE FROM vibe_pending_interrupts
        WHERE project_id = ${projectId} AND failed <> 0
        RETURNING project_id AS "projectId"
      `.pipe(
          Effect.tap((rows) =>
            rows.length > 0 ? PubSub.publish(interruptChanges, projectId) : Effect.void,
          ),
          Effect.map((rows) => rows.length),
          Effect.mapError(mapStoreError("VibeStore.clearPendingInterrupts")),
        ),
      getDeployHold: (releaseId) =>
        sql<{
          itemId: VibeItemId;
        }>`SELECT item_id AS "itemId" FROM vibe_deploy_holds WHERE release_id = ${releaseId}`.pipe(
          Effect.map((rows) => rows[0]?.itemId ?? null),
          Effect.mapError(mapStoreError("VibeStore.getDeployHold")),
        ),
      saveDeployHold: (releaseId, itemId) =>
        sql`INSERT INTO vibe_deploy_holds (release_id, item_id) VALUES (${releaseId}, ${itemId})
        ON CONFLICT(release_id) DO UPDATE SET item_id = excluded.item_id`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.saveDeployHold")),
        ),
      deleteDeployHold: (releaseId) =>
        sql`DELETE FROM vibe_deploy_holds WHERE release_id = ${releaseId}`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.deleteDeployHold")),
        ),
      deleteDeployHoldsForItem: (itemId) =>
        sql`DELETE FROM vibe_deploy_holds WHERE item_id = ${itemId}`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.deleteDeployHoldsForItem")),
        ),
      listDeployHolds: (projectId) =>
        sql<{ releaseId: VibeReleaseId; itemId: VibeItemId }>`
        SELECT hold.release_id AS "releaseId", item.item_id AS "itemId"
        FROM vibe_deploy_holds AS hold JOIN vibe_items AS item ON hold.item_id = item.item_id
        WHERE item.project_id = ${projectId}
          AND item.deploy_recovery_json IS NOT NULL
          AND item.status <> 'done'
      `.pipe(Effect.mapError(mapStoreError("VibeStore.listDeployHolds"))),
      listHeldReleases: (projectId) =>
        listHeldReleaseRows(projectId).pipe(
          Effect.map((rows) => rows.map(toReleaseRecord)),
          Effect.mapError(mapStoreError("VibeStore.listHeldReleases")),
        ),
      listDoneItems: () =>
        listDoneItemRows(undefined).pipe(
          Effect.map((rows) => rows.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.listDoneItems")),
        ),
      listDoneItemsNeedingThreadSettle: () =>
        listDoneItemsNeedingSettleRows(undefined).pipe(
          Effect.map((rows) => rows.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.listDoneItemsNeedingThreadSettle")),
        ),
      listDoneItemsWithWorktrees: (projectOrPage) =>
        (typeof projectOrPage === "string"
          ? listDoneItemsWithWorktreesProjectRows(projectOrPage)
          : listDoneItemsWithWorktreesPage(projectOrPage)
        ).pipe(
          Effect.map((rows) => rows.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.listDoneItemsWithWorktrees")),
        ),
      // Only explicit preference changes update this column. A worker saving
      // an older snapshot must never clear a user's preservation request.
      setWorktreeRetention: (input) =>
        (input.deletedCheckoutId
          ? sql`UPDATE vibe_deleted_worktrees SET keep_worktree=${Number(input.keep)}
              WHERE project_id=${input.projectId} AND item_id=${input.itemId}
              AND checkout_id=${input.deletedCheckoutId} RETURNING item_id`
          : sql`UPDATE vibe_items SET keep_worktree=${Number(input.keep)}
              WHERE project_id=${input.projectId} AND item_id=${input.itemId}
              AND (status != 'done' OR worktree_path IS NOT NULL) RETURNING item_id`
        ).pipe(
          Effect.map((rows) => rows.length === 1),
          Effect.mapError(mapStoreError("VibeStore.setWorktreeRetention")),
        ),
      saveItemReset: (itemId, reset) =>
        sql`UPDATE vibe_items SET reset_json = ${JSON.stringify(reset)}
            WHERE item_id = ${itemId}`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.saveItemReset")),
        ),
      listItemsWithUnfinishedReset: () =>
        listItemsWithUnfinishedResetRows(undefined).pipe(
          Effect.map((rows) => rows.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.listItemsWithUnfinishedReset")),
        ),
      rememberSavedWork: (saved) =>
        sql`INSERT INTO vibe_item_saved_work (ref, item_id, repository_root, commit_id, created_at)
            VALUES (${saved.ref}, ${saved.itemId}, ${saved.repositoryRoot}, ${saved.commit},
              ${saved.createdAt})`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.rememberSavedWork")),
        ),
      listSavedWork: (scope) =>
        sql<VibeSavedWork>`SELECT s.ref, s.item_id AS "itemId",
          s.repository_root AS "repositoryRoot", s.commit_id AS "commit"
        FROM vibe_item_saved_work s LEFT JOIN vibe_items i ON i.item_id = s.item_id
        WHERE ${scope === "finished" ? sql`(i.item_id IS NULL OR i.status = 'done')` : sql`s.item_id = ${scope.itemId}`}
        ORDER BY s.created_at, s.ref`.pipe(
          Effect.mapError(mapStoreError("VibeStore.listSavedWork")),
        ),
      forgetSavedWork: (ref) =>
        sql`DELETE FROM vibe_item_saved_work WHERE ref = ${ref}`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.forgetSavedWork")),
        ),
      listCheckoutChats: ({ threadIds, worktreePath }) =>
        sql<{
          readonly threadId: ThreadId;
          readonly title: string;
          readonly worktreePath: string | null;
          readonly ownChat: number;
        }>`
        WITH RECURSIVE own(thread_id) AS (
          SELECT value FROM json_each(${JSON.stringify(threadIds)})
          UNION
          SELECT t.thread_id FROM projection_threads t
          JOIN own ON t.side_chat_parent_thread_id = own.thread_id
          WHERE t.is_side_chat = 1
        )
        SELECT t.thread_id AS "threadId", t.title, t.worktree_path AS "worktreePath",
          t.thread_id IN (SELECT thread_id FROM own) AS "ownChat"
        FROM projection_threads t
        WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
          AND (t.thread_id IN (SELECT thread_id FROM own)
            OR substr(t.worktree_path, 1, length(${worktreePath})) = ${worktreePath})
        ORDER BY t.thread_id
      `.pipe(
          Effect.map((rows) => rows.map((row) => ({ ...row, ownChat: !!row.ownChat }))),
          Effect.mapError(mapStoreError("VibeStore.listCheckoutChats")),
        ),
      rememberDeletedWorktree: (record) =>
        sql`INSERT INTO vibe_deleted_worktrees
        (item_id, project_id, repository_root, worktree_path, branch, base_branch, checkout_id, keep_worktree, reset, helper_ids)
        SELECT item_id, project_id, repository_root, worktree_path, branch, base_branch, ${record.checkoutId},
          ${record.reset ? sql`0` : sql`keep_worktree`}, ${record.reset ? 1 : 0},
          json_array(worker_thread_id, advisor_thread_id, release_thread_id,
            json((SELECT json_group_array(t.thread_id) FROM projection_threads t WHERE ${isPastAdvisor})),
            json((SELECT json_group_array(t.thread_id) FROM projection_threads t WHERE ${isPastItemLifecycleChat})),
            json((SELECT json_group_array(reviewer_thread_id) FROM vibe_reviews
             WHERE item_id = ${record.itemId} AND status != 'running')))
        FROM vibe_items i WHERE item_id = ${record.itemId}`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.rememberDeletedWorktree")),
        ),
      listDeletedWorktrees: (projectId, page) =>
        sql<
          Omit<DeletedWorktree, "keepWorktree" | "reset"> & {
            readonly rowId: number;
            readonly keepWorktree: number;
            readonly reset: number;
          }
        >`SELECT d.rowid AS "rowId", keep_worktree AS "keepWorktree", reset, item_id AS "itemId", project_id AS "projectId",
        repository_root AS "repositoryRoot", worktree_path AS "worktreePath", branch,
        base_branch AS "baseBranch", checkout_id AS "checkoutId"
        FROM vibe_deleted_worktrees d
        WHERE ${ownerReleasedCheckout}
        ${projectId === undefined ? sql`` : sql`AND project_id = ${projectId}`}
        AND d.rowid > ${page?.after ?? 0}
        ORDER BY d.rowid LIMIT ${page?.limit ?? -1}`.pipe(
          Effect.map((rows) =>
            rows.map((row) => ({ ...row, keepWorktree: !!row.keepWorktree, reset: !!row.reset })),
          ),
          Effect.mapError(mapStoreError("VibeStore.listDeletedWorktrees")),
        ),
      isCurrentDeletion: (record) =>
        sql`SELECT 1 FROM vibe_deleted_worktrees d WHERE d.item_id = ${record.itemId}
        AND d.checkout_id = ${record.checkoutId} AND d.keep_worktree = 0
        AND ${ownerReleasedCheckout}`.pipe(
          Effect.map((rows) => rows.length === 1),
          Effect.mapError(mapStoreError("VibeStore.isCurrentDeletion")),
        ),
      forgetDeletedWorktree: (record) =>
        sql`DELETE FROM vibe_deleted_worktrees WHERE item_id = ${record.itemId}
        AND checkout_id = ${record.checkoutId}`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.forgetDeletedWorktree")),
        ),
      listDoneBranchOwners: (projectId) =>
        sql<Pick<VibeItemRecord, "itemId" | "title" | "repositoryRoot" | "branch">>`
        SELECT item_id AS "itemId", title, repository_root AS "repositoryRoot", branch
        FROM vibe_items WHERE project_id = ${projectId} AND status = 'done'
        AND branch IS NOT NULL AND worktree_path IS NULL
      `.pipe(Effect.mapError(mapStoreError("VibeStore.listDoneBranchOwners"))),
      countDoneItemsWithWorktrees: (projectId) =>
        sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM vibe_items
        WHERE project_id = ${projectId}
          AND status = 'done'
          AND worktree_path IS NOT NULL
          AND item_id NOT IN (SELECT item_id FROM vibe_deploy_holds)
      `.pipe(
          Effect.map((rows) => NonNegativeInt.make(Number(rows[0]?.count ?? 0))),
          Effect.mapError(mapStoreError("VibeStore.countDoneItemsWithWorktrees")),
        ),
      listAllActiveWorktreePaths: () =>
        sql<{ readonly worktreePath: string }>`
        SELECT worktree_path AS "worktreePath"
        FROM vibe_items
        WHERE (status != 'done' OR item_id IN (SELECT item_id FROM vibe_deploy_holds))
          AND worktree_path IS NOT NULL
      `.pipe(
          Effect.map((rows) => new Set(rows.map((row) => row.worktreePath))),
          Effect.mapError(mapStoreError("VibeStore.listAllActiveWorktreePaths")),
        ),
      listProjectWorktreeFolders: () =>
        readProjectWorktreeFolders(sql).pipe(
          Effect.mapError(mapStoreError("VibeStore.listProjectWorktreeFolders")),
        ),
      rememberBackupWorktreesDir: ({ path, addedAt }) =>
        sql`INSERT INTO vibe_backup_worktree_folders (path, added_at) VALUES (${path}, ${addedAt})
          ON CONFLICT(path) DO NOTHING`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.rememberBackupWorktreesDir")),
        ),
      listBackupWorktreesDirs: () =>
        sql<{ readonly path: string }>`
          SELECT path FROM vibe_backup_worktree_folders ORDER BY added_at, path
        `.pipe(
          Effect.map((rows) => rows.map((row) => row.path)),
          Effect.mapError(mapStoreError("VibeStore.listBackupWorktreesDirs")),
        ),
      forgetBackupWorktreesDir: (path) =>
        sql`DELETE FROM vibe_backup_worktree_folders WHERE path = ${path}`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.forgetBackupWorktreesDir")),
        ),
      listParkedWorktrees: () =>
        sql<{
          readonly projectId: string;
          readonly itemId: string;
          readonly title: string;
          readonly worktreePath: string;
          readonly updatedAt: string;
          readonly finished: number;
          readonly completedAt: string | null;
          readonly deployHeld: number;
          readonly keepWorktree: number;
        }>`
        SELECT
          project_id AS "projectId",
          item_id AS "itemId",
          title,
          worktree_path AS "worktreePath",
          updated_at AS "updatedAt",
          status = 'done' AS "finished",
          completed_at AS "completedAt",
          item_id IN (SELECT item_id FROM vibe_deploy_holds) AS "deployHeld",
          keep_worktree AS "keepWorktree"
        FROM vibe_items
        WHERE worktree_path IS NOT NULL
          AND status NOT IN ('working', 'reviewing', 'merging')
        ORDER BY updated_at DESC, item_id
      `.pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              ...row,
              projectId: ProjectId.make(row.projectId),
              itemId: VibeItemId.make(row.itemId),
              finished: !!row.finished,
              deployHeld: !!row.deployHeld,
              keepWorktree: !!row.keepWorktree,
            })),
          ),
          Effect.mapError(mapStoreError("VibeStore.listParkedWorktrees")),
        ),
      listAllTrackedWorktreePaths: () =>
        sql<{ readonly worktreePath: string }>`
        SELECT worktree_path AS "worktreePath"
        FROM vibe_items
        WHERE worktree_path IS NOT NULL
      `.pipe(
          Effect.map((rows) => new Set(rows.map((row) => row.worktreePath))),
          Effect.mapError(mapStoreError("VibeStore.listAllTrackedWorktreePaths")),
        ),
      listAllProtectedItemWorktreeRefs: () =>
        sql<{
          readonly itemId: string;
          readonly branch: string | null;
          readonly worktreePath: string | null;
        }>`
        SELECT
          item_id AS "itemId",
          branch AS "branch",
          worktree_path AS "worktreePath"
        FROM vibe_items
        WHERE status != 'done'
           OR item_id IN (SELECT item_id FROM vibe_deploy_holds)
      `.pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              itemId: VibeItemId.make(row.itemId),
              branch: row.branch,
              worktreePath: row.worktreePath,
            })),
          ),
          Effect.mapError(mapStoreError("VibeStore.listAllProtectedItemWorktreeRefs")),
        ),
      listActiveThreadWorktreePaths: () =>
        sql<{ readonly worktreePath: string }>`
        ${withItemHelperChats}
        SELECT DISTINCT t.worktree_path AS "worktreePath" ${chatsHoldingWorktrees}
      `.pipe(
          Effect.map((rows) => new Set(rows.map((row) => row.worktreePath))),
          Effect.mapError(mapStoreError("VibeStore.listActiveThreadWorktreePaths")),
        ),
      listActiveScratchThreadIds: (nowMs) => {
        const freshSince = DateTime.formatIso(
          DateTime.makeUnsafe(nowMs - BACKGROUND_TASK_STALE_AFTER_MS),
        );
        return sql<{ readonly threadId: string }>`
        SELECT deploy_thread_id AS "threadId"
        FROM vibe_releases
        WHERE deploy_thread_id IS NOT NULL
          AND deploy_status IN ('queued', 'running')
        UNION
        SELECT worker_thread_id AS "threadId"
        FROM vibe_items
        WHERE status != 'done'
          AND worker_thread_id IS NOT NULL
        UNION
        SELECT advisor_thread_id AS "threadId"
        FROM vibe_items
        WHERE status != 'done'
          AND advisor_thread_id IS NOT NULL
        UNION
        SELECT release_thread_id AS "threadId"
        FROM vibe_items
        WHERE status != 'done'
          AND release_thread_id IS NOT NULL
        UNION
        SELECT r.reviewer_thread_id AS "threadId"
        FROM vibe_reviews AS r
        LEFT JOIN vibe_items AS i ON i.item_id = r.item_id
        WHERE r.reviewer_thread_id IS NOT NULL
          AND (
            r.status IN ('running', 'paused')
            OR (i.active_review_id = r.review_id AND i.status != 'done')
          )
        UNION
        SELECT s.thread_id AS "threadId"
        FROM projection_thread_sessions AS s
        JOIN projection_threads AS t ON t.thread_id = s.thread_id
        WHERE t.deleted_at IS NULL
          AND (s.status IN ('starting', 'running') OR s.active_turn_id IS NOT NULL)
        UNION
        SELECT pt.thread_id AS "threadId"
        FROM projection_turns AS pt
        JOIN projection_threads AS t ON t.thread_id = pt.thread_id
        WHERE t.deleted_at IS NULL
          AND pt.state = 'running'
        UNION
        SELECT t.thread_id AS "threadId"
        FROM projection_threads AS t
        WHERE t.deleted_at IS NULL
          AND (
            (t.archived_at IS NULL AND t.pending_work_kind IS NOT NULL)
            OR (
              t.background_task_count > 0
              AND t.background_tasks_activity_at >= ${freshSince}
              AND NOT EXISTS (
                SELECT 1 FROM projection_thread_sessions AS s
                WHERE s.thread_id = t.thread_id
                  AND s.status IN ('error', 'interrupted', 'stopped')
              )
            )
          )
        UNION
        SELECT thread_id AS "threadId"
        FROM vibe_process_sessions
        WHERE settled = 0
      `.pipe(
          Effect.map((rows) => new Set(rows.map((row) => row.threadId))),
          Effect.mapError(mapStoreError("VibeStore.listActiveScratchThreadIds")),
        );
      },
      listActiveWorktreeChats: () =>
        sql<{
          readonly worktreePath: string;
          readonly title: string;
          readonly helper: number;
          readonly running: number;
          readonly awaitsPerson: number;
        }>`
        ${withItemHelperChats}
        SELECT t.worktree_path AS "worktreePath", t.title, ${isItemHelperChat} AS "helper",
          COALESCE(s.status IN ('starting', 'running') OR s.active_turn_id IS NOT NULL, 0) AS "running",
          t.pending_approval_count + t.pending_user_input_count > 0 AS "awaitsPerson"
        ${chatsHoldingWorktrees}
        ORDER BY t.thread_id
      `.pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              ...row,
              helper: !!row.helper,
              running: !!row.running,
              awaitsPerson: !!row.awaitsPerson,
            })),
          ),
          Effect.mapError(mapStoreError("VibeStore.listActiveWorktreeChats")),
        ),
      listDoneItemsForClear: (projectId, completedBeforeIso) =>
        (completedBeforeIso === undefined
          ? listDoneItemsForClearAllRows(projectId)
          : listDoneItemsForClearBeforeRows({ projectId, completedBeforeIso })
        ).pipe(
          Effect.map((rows) => rows.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.listDoneItemsForClear")),
        ),
      listAllProjectAttachmentIds: () =>
        sql<{ readonly projectId: ProjectId; readonly attachmentsJson: string }>`
        SELECT project_id AS "projectId", attachments_json AS "attachmentsJson"
        FROM vibe_items
        WHERE attachments_json IS NOT NULL AND attachments_json != '[]'
      `.pipe(
          Effect.map((rows) => {
            const byProject = new Map<ProjectId, Set<string>>();
            for (const row of rows) {
              const parsed = Option.getOrElse(decodeAttachmentsJson(row.attachmentsJson), () => []);
              if (parsed.length === 0) continue;
              let set = byProject.get(row.projectId);
              if (!set) {
                set = new Set();
                byProject.set(row.projectId, set);
              }
              for (const entry of parsed) set.add(entry.id);
            }
            return [...byProject.entries()].map(([projectId, ids]) => ({
              projectId,
              attachmentIds: [...ids],
            }));
          }),
          Effect.mapError(mapStoreError("VibeStore.listAllProjectAttachmentIds")),
        ),
      listReferencedAttachmentIds: (excludeItemIds) =>
        Effect.gen(function* () {
          const excluded = new Set<string>(excludeItemIds ?? []);
          const referenced = new Set<string>();
          const itemRows = yield* sql<{
            readonly itemId: string;
            readonly attachmentsJson: string;
          }>`
          SELECT item_id AS "itemId", attachments_json AS "attachmentsJson"
          FROM vibe_items
          WHERE attachments_json IS NOT NULL AND attachments_json != '[]'
        `;
          for (const row of itemRows) {
            if (excluded.has(row.itemId)) continue;
            const parsed = Option.getOrElse(decodeAttachmentsJson(row.attachmentsJson), () => []);
            for (const entry of parsed) referenced.add(entry.id);
          }
          const intakeRows = yield* sql<{ readonly attachmentsJson: string }>`
          SELECT msg.attachments_json AS "attachmentsJson"
          FROM projection_thread_messages AS msg
          JOIN projection_threads AS t ON t.thread_id = msg.thread_id
          WHERE t.deleted_at IS NULL
            AND (t.thread_id LIKE 'vibe-intake:%' OR t.thread_id LIKE 'vibe-steer:%')
            AND msg.role = 'user'
            AND msg.attachments_json IS NOT NULL
            AND msg.attachments_json != '[]'
        `;
          for (const row of intakeRows) {
            const parsed = Option.getOrElse(decodeAttachmentsJson(row.attachmentsJson), () => []);
            for (const entry of parsed) referenced.add(entry.id);
          }
          return referenced;
        }).pipe(Effect.mapError(mapStoreError("VibeStore.listReferencedAttachmentIds"))),
      listThreadUserAttachmentIds: (threadId) =>
        sql<{ readonly attachmentsJson: string }>`
          SELECT attachments_json AS "attachmentsJson"
          FROM projection_thread_messages
          WHERE thread_id = ${threadId}
            AND role = 'user'
            AND attachments_json IS NOT NULL
            AND attachments_json != '[]'
        `.pipe(
          Effect.map((rows) => {
            const ids = new Set<string>();
            for (const row of rows) {
              const parsed = Option.getOrElse(decodeAttachmentsJson(row.attachmentsJson), () => []);
              for (const entry of parsed) ids.add(entry.id);
            }
            return ids;
          }),
          Effect.mapError(mapStoreError("VibeStore.listThreadUserAttachmentIds")),
        ),
      findIntakeAttachmentsByIds: (projectId, ids) =>
        Effect.gen(function* () {
          if (ids.length === 0) return [];
          const wanted = new Set(ids);
          const found = new Map<string, ChatImageAttachment>();
          const intakeCanonical = `vibe-intake:${projectId}`;
          const intakePrefix = `${intakeCanonical}:%`;
          const steerCanonical = `vibe-steer:${projectId}`;
          const steerPrefix = `${steerCanonical}:%`;
          const msgRows = yield* sql<{ readonly attachmentsJson: string }>`
          SELECT msg.attachments_json AS "attachmentsJson"
          FROM projection_thread_messages AS msg
          JOIN projection_threads AS t ON t.thread_id = msg.thread_id
          WHERE t.deleted_at IS NULL
            AND (
              t.thread_id = ${intakeCanonical}
              OR t.thread_id LIKE ${intakePrefix}
              OR t.thread_id = ${steerCanonical}
              OR t.thread_id LIKE ${steerPrefix}
            )
            AND msg.role = 'user'
            AND msg.attachments_json IS NOT NULL
            AND msg.attachments_json != '[]'
          ORDER BY msg.created_at DESC
          LIMIT 200
        `;
          for (const row of msgRows) {
            const parsed = Option.getOrElse(decodeAttachmentsJson(row.attachmentsJson), () => []);
            for (const entry of parsed) {
              if (wanted.has(entry.id) && !found.has(entry.id)) {
                found.set(entry.id, entry);
              }
            }
          }
          if (found.size < wanted.size) {
            const itemRows = yield* sql<{ readonly attachmentsJson: string }>`
            SELECT attachments_json AS "attachmentsJson"
            FROM vibe_items
            WHERE project_id = ${projectId}
              AND attachments_json IS NOT NULL
              AND attachments_json != '[]'
          `;
            for (const row of itemRows) {
              const parsed = Option.getOrElse(decodeAttachmentsJson(row.attachmentsJson), () => []);
              for (const entry of parsed) {
                if (wanted.has(entry.id) && !found.has(entry.id)) {
                  found.set(entry.id, entry);
                }
              }
            }
          }
          return ids.flatMap((id) => {
            const entry = found.get(id);
            return entry ? [entry] : [];
          });
        }).pipe(Effect.mapError(mapStoreError("VibeStore.findIntakeAttachmentsByIds"))),
      countItems: (projectId) =>
        sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM vibe_items WHERE project_id = ${projectId}
      `.pipe(
          Effect.map((rows) => Number(rows[0]?.count ?? 0)),
          Effect.mapError(mapStoreError("VibeStore.countItems")),
        ),
      queuePositionBounds: (projectId) =>
        sql<{ readonly min: number | null; readonly max: number | null }>`
        SELECT MIN(position) AS min, MAX(position) AS max
        FROM vibe_items
        WHERE project_id = ${projectId} AND status = 'queued'
      `.pipe(
          Effect.map((rows) => ({ min: rows[0]?.min ?? null, max: rows[0]?.max ?? null })),
          Effect.mapError(mapStoreError("VibeStore.queuePositionBounds")),
        ),
      insertItem: (item) =>
        writeItem(item, "insert").pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.insertItem")),
        ),
      saveItem: (item) =>
        writeItem(item, "update").pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.saveItem")),
        ),
      setMergeAfter: (itemId, mergeAfter) =>
        sql`
        UPDATE vibe_items
        SET merge_after_json = ${mergeAfter === null ? null : JSON.stringify(mergeAfter)}
        WHERE item_id = ${itemId}
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.setMergeAfter"))),
      listMergeAfterItems: (projectId) =>
        listMergeAfterRows(projectId).pipe(
          Effect.map((rows) => rows.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.listMergeAfterItems")),
        ),
      setMergeGroup: (itemId, groupId) =>
        sql`UPDATE vibe_items SET merge_group_id = ${groupId} WHERE item_id = ${itemId}`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.setMergeGroup")),
        ),
      setMergedWork: (itemId, work) =>
        sql`UPDATE vibe_items SET merged_work_json = ${work.length === 0 ? null : JSON.stringify(work)}
          WHERE item_id = ${itemId}`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.setMergedWork")),
        ),
      listMergeGroupItems: (projectId) =>
        listMergeGroupItemRows(projectId).pipe(
          Effect.map((rows) => rows.map(toItemRecord)),
          Effect.mapError(mapStoreError("VibeStore.listMergeGroupItems")),
        ),
      listMergeGroups: (projectId) =>
        listMergeGroupRows(projectId).pipe(
          Effect.map((rows) => rows.map(toMergeGroupRecord)),
          Effect.mapError(mapStoreError("VibeStore.listMergeGroups")),
        ),
      saveMergeGroup: (group) => {
        const setBy = group.setBy === null ? null : JSON.stringify(group.setBy);
        const candidate = group.candidate === null ? null : JSON.stringify(group.candidate);
        return sql`
        INSERT INTO vibe_merge_groups (group_id, project_id, reason, set_by_json, set_at, state_json)
        VALUES (${group.groupId}, ${group.projectId}, ${group.reason}, ${setBy}, ${group.setAt}, ${candidate})
        ON CONFLICT (group_id) DO UPDATE SET
          reason = excluded.reason, set_by_json = excluded.set_by_json,
          set_at = excluded.set_at, state_json = excluded.state_json
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.saveMergeGroup")));
      },
      deleteMergeGroup: (groupId) =>
        Effect.gen(function* () {
          yield* sql`UPDATE vibe_items SET merge_group_id = NULL WHERE merge_group_id = ${groupId}`;
          yield* sql`DELETE FROM vibe_merge_groups WHERE group_id = ${groupId}`;
        }).pipe(sql.withTransaction, Effect.mapError(mapStoreError("VibeStore.deleteMergeGroup"))),
      recordLiveWorkerProgress: (input) =>
        sql`
        UPDATE vibe_items
        SET worker_activity_state = 'running',
            last_worker_activity_at = CASE
              WHEN last_worker_activity_at IS NULL OR last_worker_activity_at < ${input.lastWorkerActivityAt}
                THEN ${input.lastWorkerActivityAt}
              ELSE last_worker_activity_at
            END,
            consecutive_interrupt_count = CASE WHEN ${input.heartbeatThreadId ?? null} IS NULL
              THEN 0 ELSE consecutive_interrupt_count END
        WHERE item_id = ${input.itemId}
          AND status IN ('working', 'reviewing')
          AND (${input.heartbeatThreadId ?? null} IS NULL OR
            (status = 'working' AND COALESCE(advisor_thread_id, worker_thread_id) = ${input.heartbeatThreadId ?? null}) OR
            (status = 'reviewing' AND EXISTS (
              SELECT 1 FROM vibe_reviews WHERE review_id = vibe_items.active_review_id
                AND reviewer_thread_id = ${input.heartbeatThreadId ?? null} AND status = 'running'
            )))
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.recordLiveWorkerProgress"))),
      deleteItem: (itemId) =>
        sql`DELETE FROM vibe_items WHERE item_id = ${itemId}`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.deleteItem")),
        ),
      deleteItems: (itemIds) =>
        (itemIds.length === 0
          ? Effect.void
          : Effect.forEach(
              itemIds,
              (itemId) => sql`DELETE FROM vibe_items WHERE item_id = ${itemId}`,
              {
                discard: true,
              },
            )
        ).pipe(Effect.mapError(mapStoreError("VibeStore.deleteItems"))),
      // A note written twice under one stable id (an automatic answer's record) is kept once.
      insertNote,
      saveOpenOwnerCard,
      saveOwnerDecision: (decision, note) =>
        Effect.gen(function* () {
          yield* saveOpenOwnerCard(decision);
          const saved = yield* sql<{ readonly id: string }>`
            UPDATE vibe_item_decisions
            SET answers_json = ${yield* encodeUnknownJsonString(decision.answers)},
              answered_at = ${decision.answeredAt},
              answered_sequence = ${decision.answeredSequence},
              message_id = ${decision.messageId},
              reversed_json = ${yield* encodeUnknownJsonString(decision.reversed)}
            WHERE decision_id = ${decision.decisionId} AND delivered_at IS NULL
            RETURNING decision_id AS "id"
          `;
          if (saved.length === 0) return false;
          yield* sql`DELETE FROM vibe_item_notes WHERE note_id = ${note.noteId}`;
          yield* insertNote(note);
          return true;
        }).pipe(sql.withTransaction, Effect.mapError(mapStoreError("VibeStore.saveOwnerDecision"))),
      confirmOwnerDecision: (decisionId, deliveredAt) =>
        sql`
          UPDATE vibe_item_decisions SET delivered_at = ${deliveredAt}
          WHERE decision_id = ${decisionId} AND answers_json IS NOT NULL AND delivered_at IS NULL
        `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.confirmOwnerDecision"))),
      dropOwnerAnswer: (decisionId) =>
        Effect.gen(function* () {
          yield* sql`
            UPDATE vibe_item_decisions
            SET answers_json = NULL, answered_at = NULL, answered_sequence = NULL, message_id = NULL,
              reversed_json = '{}'
            WHERE decision_id = ${decisionId} AND delivered_at IS NULL
          `;
          yield* sql`DELETE FROM vibe_item_notes WHERE note_id = ${ownerDecisionNoteId(decisionId)}`;
        }).pipe(sql.withTransaction, Effect.mapError(mapStoreError("VibeStore.dropOwnerAnswer"))),
      listOwnerDecisions: (itemId) =>
        listOwnerDecisionRows({ itemId }).pipe(
          Effect.mapError(mapStoreError("VibeStore.listOwnerDecisions")),
        ),
      reverseOwnerDecision: ({ decisionId, criteria, at }) =>
        sql`
          UPDATE vibe_item_decisions
          SET reversed_json = json_patch(
            reversed_json,
            ${JSON.stringify(Object.fromEntries(criteria.map((id) => [id, at])))}
          )
          WHERE decision_id = ${decisionId}
        `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.reverseOwnerDecision"))),
      latestEventSequence: () =>
        sql<{ readonly sequence: number }>`
          SELECT COALESCE(MAX(sequence), 0) AS "sequence" FROM orchestration_events
        `.pipe(
          Effect.map((rows) => rows[0]?.sequence ?? 0),
          Effect.mapError(mapStoreError("VibeStore.latestEventSequence")),
        ),
      listUserMessagesAfter: ({ threadId, sequence }) =>
        sql<{ readonly messageId: string; readonly text: string; readonly sequence: number }>`
          SELECT json_extract(payload_json, '$.messageId') AS "messageId",
            json_extract(payload_json, '$.text') AS "text", sequence
          FROM orchestration_events
          WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
            AND event_type = 'thread.message-sent' AND sequence > ${sequence}
            AND json_extract(payload_json, '$.role') = 'user'
            AND json_extract(payload_json, '$.senderThreadId') IS NULL
            AND COALESCE(json_extract(payload_json, '$.inputOrigin'), '') != 'agent-loop'
          ORDER BY sequence
        `.pipe(Effect.mapError(mapStoreError("VibeStore.listUserMessagesAfter"))),
      pruneNotes: (itemId, keep) =>
        sql`
        DELETE FROM vibe_item_notes
        WHERE item_id = ${itemId}
          AND note_id NOT IN (
            SELECT note_id FROM vibe_item_notes
            WHERE item_id = ${itemId}
            ORDER BY created_at DESC, rowid DESC
            LIMIT ${keep}
          )
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.pruneNotes"))),
      listRecentNotes: (projectId, perItem) =>
        listRecentNoteRows({ projectId, perItem: NonNegativeInt.make(perItem) }).pipe(
          Effect.map((rows) => rows.map(toVibeNote)),
          Effect.mapError(mapStoreError("VibeStore.listRecentNotes")),
        ),
      listSnapshotNotes: (projectId, perActiveItem, perDoneItem) =>
        listSnapshotNoteRows({
          projectId,
          perActiveItem: NonNegativeInt.make(perActiveItem),
          perDoneItem: NonNegativeInt.make(perDoneItem),
        }).pipe(
          Effect.map((rows) => rows.map(toVibeNote)),
          Effect.mapError(mapStoreError("VibeStore.listSnapshotNotes")),
        ),
      listItemNotes: (itemId, limit) =>
        listItemNoteRows({ itemId, limit: NonNegativeInt.make(limit) }).pipe(
          Effect.map((rows) => rows.map(toVibeNote)),
          Effect.mapError(mapStoreError("VibeStore.listItemNotes")),
        ),
      getReview: (reviewId) =>
        getReviewRow({ reviewId }).pipe(
          Effect.map(Option.map(toReviewRecord)),
          Effect.mapError(mapStoreError("VibeStore.getReview")),
        ),
      getReviewByThread: (threadId) =>
        getReviewByThreadRow({ threadId }).pipe(
          Effect.map(Option.map(toReviewRecord)),
          Effect.mapError(mapStoreError("VibeStore.getReviewByThread")),
        ),
      listReviews: (projectId) =>
        listReviewRows({ projectId }).pipe(
          Effect.map((rows) => rows.map(toReviewRecord)),
          Effect.mapError(mapStoreError("VibeStore.listReviews")),
        ),
      listItemReviews: (itemId) =>
        listItemReviewRows({ itemId }).pipe(
          Effect.map((rows) => rows.map(toReviewRecord)),
          Effect.mapError(mapStoreError("VibeStore.listItemReviews")),
        ),
      listClosedReviewsNeedingSettle: () =>
        listClosedReviewsNeedingSettleRows(undefined).pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              projectId: row.projectId,
              reuseChats: row.reuseChats !== 0,
              review: toReviewRecord(row),
            })),
          ),
          Effect.mapError(mapStoreError("VibeStore.listClosedReviewsNeedingSettle")),
        ),
      latestReview: (itemId) =>
        latestReviewRow({ itemId }).pipe(
          Effect.map(Option.map(toReviewRecord)),
          Effect.mapError(mapStoreError("VibeStore.latestReview")),
        ),
      insertReview: (review) =>
        writeReview(review, "insert").pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.insertReview")),
        ),
      saveReview: (review) =>
        writeReview(review, "update").pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.saveReview")),
        ),
      leaveReviewQuestionOpen: ({ reviewId, at }) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const left = yield* sql`
                UPDATE vibe_reviews SET question_left_open_at = COALESCE(question_left_open_at, ${at})
                WHERE review_id = ${reviewId} AND EXISTS (
                  SELECT 1 FROM projection_threads
                  WHERE thread_id = reviewer_thread_id AND pending_user_input_count > 0
                )
                RETURNING review_id
              `;
              if (left.length === 0) return false;
              yield* sql`
                UPDATE vibe_process_sessions SET stopping = 1, retiring = 1
                WHERE settled = 0 AND stopping = 0 AND thread_id = (
                  SELECT reviewer_thread_id FROM vibe_reviews WHERE review_id = ${reviewId}
                )
              `;
              return true;
            }),
          )
          .pipe(Effect.mapError(mapStoreError("VibeStore.leaveReviewQuestionOpen"))),
      listReviewQuestionsLeftOpen: (projectId) =>
        reviewQuestionsLeftOpenRows({ projectId }).pipe(
          Effect.mapError(mapStoreError("VibeStore.listReviewQuestionsLeftOpen")),
        ),
      lastWorkAfter: ({ threadId, after }) =>
        sql<{ readonly workedAt: string | null }>`
          SELECT MAX(created_at) AS "workedAt" FROM projection_thread_activities
          WHERE thread_id = ${threadId} AND created_at > ${after}
            AND (kind LIKE 'tool.%' OR kind LIKE 'task.%' OR kind = 'reasoning.updated')
        `.pipe(
          Effect.map(([row]) => row?.workedAt ?? null),
          Effect.mapError(mapStoreError("VibeStore.lastWorkAfter")),
        ),
      wasUserInputAnswered: ({ threadId, requestId }) =>
        sql`
          SELECT 1 FROM orchestration_events
          WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
            AND event_type = 'thread.user-input-response-requested'
            AND json_extract(payload_json, '$.requestId') = ${requestId}
          LIMIT 1
        `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(mapStoreError("VibeStore.wasUserInputAnswered")),
        ),
      statusCounts: () =>
        statusCountRows(undefined).pipe(Effect.mapError(mapStoreError("VibeStore.statusCounts"))),
      reviewCounts: () =>
        reviewCountRows(undefined).pipe(Effect.mapError(mapStoreError("VibeStore.reviewCounts"))),
      // Only the role currently assigned to an item owns it. A completed
      // advisor, review or deployment can still appear in the chat history.
      activeRoleThreads: () =>
        sql<{
          projectId: ProjectId;
          itemId: VibeItemId | null;
          threadId: ThreadId | null;
        }>`
          SELECT i.project_id AS projectId, i.item_id AS itemId,
            CASE i.status
              WHEN 'working' THEN COALESCE(i.advisor_thread_id, i.worker_thread_id)
              WHEN 'reviewing' THEN r.reviewer_thread_id
              WHEN 'merging' THEN i.release_thread_id
            END AS threadId
          FROM vibe_items i
          LEFT JOIN vibe_reviews r ON r.review_id = i.active_review_id
            AND r.item_id = i.item_id AND r.status = 'running'
          WHERE i.status IN ('working','reviewing','merging')
          UNION ALL
          SELECT project_id, NULL, deploy_thread_id FROM vibe_releases WHERE deploy_status = 'running'
          ORDER BY projectId, itemId, threadId
        `.pipe(Effect.mapError(mapStoreError("VibeStore.activeRoleThreads"))),
      activeTitles: () =>
        activeTitleRows(undefined).pipe(Effect.mapError(mapStoreError("VibeStore.activeTitles"))),
      attentionItems: () =>
        attentionItemRows(undefined).pipe(
          Effect.map((rows) =>
            rows.flatMap((row) => {
              const message = attentionText(row);
              return row.attentionKind !== null && message !== null && row.attentionAt !== null
                ? [
                    {
                      projectId: row.projectId,
                      itemId: row.itemId,
                      title: row.title,
                      attention: {
                        kind: row.attentionKind,
                        message: message as NonNullable<VibeItemRecord["attention"]>["message"],
                        at: row.attentionAt,
                      },
                      workerThreadId: row.workerThreadId,
                      advisorThreadId: row.advisorThreadId,
                      activeReviewId: row.activeReviewId,
                      reviewerThreadId: row.reviewerThreadId,
                      releaseThreadId: row.releaseThreadId,
                    },
                  ]
                : [];
            }),
          ),
          Effect.mapError(mapStoreError("VibeStore.attentionItems")),
        ),
      // Landing clears release_thread_id. The original prompt ID still links
      // each audit to its item even when the release chat was reused.
      itemChatLinks: () =>
        sql<{
          readonly projectId: ProjectId;
          readonly itemId: VibeItemId;
          readonly threadId: ThreadId;
        }>`
      WITH deploys(release_id, thread_id) AS (
        SELECT release_id, deploy_thread_id FROM vibe_releases WHERE deploy_thread_id IS NOT NULL
        UNION ALL SELECT release_id, deploy_thread_id FROM vibe_deploy_attempts WHERE deploy_thread_id IS NOT NULL
      ), audits(project_id,payload,thread_id) AS (
        SELECT t.project_id,substr(m.message_id,instr(substr(m.message_id,6),':')+6),t.thread_id
        FROM projection_thread_messages m JOIN projection_threads t ON t.thread_id=m.thread_id
        WHERE m.message_id GLOB 'vibe:release*:*:*' AND t.thread_id GLOB 'vibe-release:*' AND m.role='user'
      ), links(project_id,item_id,thread_id) AS (
        SELECT project_id,item_id,worker_thread_id FROM vibe_items WHERE worker_thread_id IS NOT NULL
        UNION ALL
        SELECT project_id,item_id,release_thread_id FROM vibe_items WHERE release_thread_id IS NOT NULL
        UNION ALL
        SELECT project_id,item_id,json_extract(deploy_recovery_json, '$.deployThreadId')
        FROM vibe_items WHERE json_valid(deploy_recovery_json)
        UNION ALL
        SELECT r.project_id,j.value,d.thread_id FROM deploys d
        JOIN vibe_releases r ON r.release_id=d.release_id
        JOIN json_each(CASE WHEN json_valid(r.item_ids_json) THEN r.item_ids_json ELSE '[]' END) j
        UNION ALL
        SELECT project_id,substr(payload,1,instr(payload,':')-1),thread_id FROM audits WHERE instr(payload,':')>1
      )
      SELECT DISTINCT l.project_id AS projectId,l.item_id AS itemId,l.thread_id AS threadId
      FROM links l JOIN projection_threads t ON t.thread_id=l.thread_id AND t.project_id=l.project_id
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
      ORDER BY projectId,itemId,threadId
      `.pipe(Effect.mapError(mapStoreError("VibeStore.itemChatLinks"))),
      activeDeployCounts: (projectId) =>
        activeDeployCountRows(projectId).pipe(
          Effect.mapError(mapStoreError("VibeStore.activeDeployCounts")),
        ),
      pausedDeploys: (projectId) =>
        pausedDeployRows(projectId).pipe(
          Effect.map((rows) =>
            rows.flatMap((row) => {
              const deployPaused = deployPausedOrNull(row.deployPaused);
              return deployPaused
                ? [
                    {
                      projectId: row.projectId,
                      releaseId: row.releaseId,
                      releaseVersion: nonEmptyOrNull(row.releaseVersion),
                      deployThreadId: row.deployThreadId,
                      deployPaused,
                    },
                  ]
                : [];
            }),
          ),
          Effect.mapError(mapStoreError("VibeStore.pausedDeploys")),
        ),
      deployAlertCandidates: (projectId, options) =>
        deployAlertRows({
          projectId,
          includeRepaired: options?.includeRepaired === true,
        }).pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              workspaceRoot: nonEmptyOrNull(row.workspaceRoot),
              baseBranch: nonEmptyOrNull(row.baseBranch),
              createdAt: row.createdAt,
              shippedAt: row.shippedAt,
              attemptOrder: row.attemptOrder,
              unacknowledged: row.unacknowledged === 1,
              repaired: row.repaired === 1,
              projectId: row.projectId,
              releaseId: row.releaseId,
              releaseVersion: nonEmptyOrNull(row.releaseVersion),
              error:
                nonEmptyOrNull(row.deployError) ??
                nonEmptyOrNull(row.deploySummary) ??
                "Deploy failed.",
              at: row.deployCompletedAt ?? row.createdAt,
            })),
          ),
          Effect.mapError(mapStoreError("VibeStore.deployAlertCandidates")),
        ),
      getActiveComposerLockForThread: (threadId: ThreadId) => {
        const itemId = vibeComposerItemId(threadId);
        if (!itemId) return Effect.succeed(null);
        return sql<{
          readonly itemId: VibeItemId;
          readonly status: VibeItemStatus;
          readonly workerThreadId: ThreadId | null;
          readonly advisorThreadId: ThreadId | null;
          readonly reviewerThreadId: ThreadId | null;
          readonly reviewStatus: VibeReviewStatus | null;
        }>`
          SELECT
            i.item_id AS "itemId",
            i.status AS "status",
            i.worker_thread_id AS "workerThreadId",
            i.advisor_thread_id AS "advisorThreadId",
            r.reviewer_thread_id AS "reviewerThreadId",
            r.status AS "reviewStatus"
          FROM vibe_items AS i
          LEFT JOIN vibe_reviews AS r
            ON r.review_id = i.active_review_id AND r.item_id = i.item_id
          WHERE i.item_id = ${itemId}
          LIMIT 1
        `.pipe(
          Effect.map(([row]): VibeActiveComposerLock | null =>
            row
              ? resolveVibeActiveComposerLockForThread({
                  threadId,
                  items: [row],
                  reviews:
                    row.reviewStatus && row.reviewerThreadId
                      ? [
                          {
                            itemId,
                            status: row.reviewStatus,
                            reviewerThreadId: row.reviewerThreadId,
                          },
                        ]
                      : [],
                })
              : null,
          ),
          Effect.mapError(mapStoreError("VibeStore.getActiveComposerLockForThread")),
        );
      },
      getThreadState,
      getPromptTurn: (input) =>
        promptTurnRow(input).pipe(Effect.mapError(mapStoreError("VibeStore.getPromptTurn"))),
      turnInterruption: (threadId, turnId, serverStartedAt) =>
        sql<{
          readonly turnStop: number;
          readonly sessionStop: number;
          readonly superseded: number;
          readonly silentForMs: number | null;
          readonly completedAt: string | null;
        }>`
          WITH ended AS (
            SELECT * FROM projection_turns
            WHERE thread_id = ${threadId} AND turn_id = ${turnId}
            LIMIT 1
          ), source AS (
            SELECT MAX(sequence) AS seq FROM orchestration_events
            INDEXED BY idx_orch_events_turn_start_message
            WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
              AND event_type = 'thread.turn-start-requested'
              AND json_extract(payload_json, '$.messageId') = (SELECT pending_message_id FROM ended)
          ), stop AS (
            -- What ended the turn: the first of these after the message that began it.
            SELECT event_type FROM orchestration_events AS event
            WHERE event.aggregate_kind = 'thread' AND event.stream_id = ${threadId}
              AND event.sequence > (SELECT seq FROM source)
              AND event.event_type IN (
                'thread.turn-interrupt-requested','thread.session-stop-requested',
                'thread.turn-start-requested'
              )
              -- The server ends a stale session itself. Only an interrupted turn blames that.
              AND (event.event_type <> 'thread.session-stop-requested'
                OR event.actor_kind = 'client'
                OR (SELECT state FROM ended) = 'interrupted')
              AND (event.event_type <> 'thread.turn-interrupt-requested'
                OR json_extract(event.payload_json, '$.turnId') IS NULL
                OR json_extract(event.payload_json, '$.turnId') = ${turnId})
              -- A follow-up the running turn took in did not replace it.
              AND NOT (
                event.event_type = 'thread.turn-start-requested'
                AND EXISTS (
                  SELECT 1 FROM projection_thread_activities AS delivered
                  WHERE delivered.thread_id = ${threadId}
                    AND delivered.turn_id = ${turnId}
                    AND delivered.kind = 'message.delivered'
                    AND json_extract(delivered.payload_json, '$.messageId') =
                      json_extract(event.payload_json, '$.messageId')
                )
              )
            ORDER BY event.sequence LIMIT 1
          )
          SELECT
            COALESCE((SELECT event_type = 'thread.turn-interrupt-requested' FROM stop), 0) AS "turnStop",
            COALESCE((SELECT event_type = 'thread.session-stop-requested' FROM stop), 0) AS "sessionStop",
            COALESCE((SELECT event_type = 'thread.turn-start-requested' FROM stop), 0) AS "superseded",
            (
              SELECT json_extract(payload_json, '$.silentForMs')
              FROM projection_thread_activities
              WHERE thread_id = ${threadId} AND turn_id = ${turnId}
                AND kind = 'provider.silence.restart'
              ORDER BY created_at DESC LIMIT 1
            ) AS "silentForMs",
            ended.completed_at AS "completedAt"
          FROM ended
        `.pipe(
          Effect.map(([row]) => {
            if (!row) return null;
            if (row.turnStop) return "turn" as const;
            if (row.sessionStop) return "session" as const;
            const ms = row.silentForMs;
            if (!row.superseded && typeof ms === "number" && Number.isSafeInteger(ms) && ms > 0)
              return ms;
            const endedAt = Date.parse(row.completedAt ?? "");
            return serverStartedAt !== undefined && endedAt <= serverStartedAt
              ? ("restart" as const)
              : null;
          }),
          Effect.mapError(mapStoreError("VibeStore.turnInterruption")),
        ),
      reviewInterruption: ({
        threadId,
        messageId,
        beforeStart,
        sharedReplyDropped,
        allowAbsorbedFollowUps,
      }) =>
        // A bound turn masks the delivery cancellation in getPromptTurn. Check both
        // records and order by event sequence, since client clocks can disagree.
        sql<{ outcome: "stop-requested" | "unknown" | "recoverable" | "unrecorded" }>`
        WITH source AS (
          SELECT MAX(sequence) AS seq
          FROM orchestration_events INDEXED BY idx_orch_events_turn_start_message
          WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
            AND event_type = 'thread.turn-start-requested'
            AND json_extract(payload_json, '$.messageId') = ${messageId}
        ), cancellation AS (
          SELECT blocked_reason FROM thread_work_obligations
          WHERE thread_id = ${threadId} AND source_turn_id = ${activeTurnWorkSourceId(messageId)}
            AND kind = 'active-turn-recovery' AND state = 'cancelled'
        )
        SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM cancellation WHERE blocked_reason IN
              ('thread.turn-interrupt-requested', 'stopped by user during turn initialization')
          ) OR EXISTS (
            SELECT 1 FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
              AND event_type IN ('thread.turn-interrupt-requested', 'thread.session-stop-requested') AND sequence > source.seq
          ) THEN 'stop-requested'
          WHEN source.seq IS NULL AND ${beforeStart ? 1 : 0} THEN 'unrecorded'
          -- A bound interruption only resumes for the supervisor's exact reason.
          -- Before binding, the caller separately checks the cancellation receipt.
          WHEN source.seq IS NULL OR (${beforeStart ? 0 : 1} AND EXISTS (
            SELECT 1 FROM cancellation WHERE ${
              allowAbsorbedFollowUps
                ? sql`blocked_reason NOT IN ('turn was interrupted', 'superseded by user turn', 'a later user turn won', 'a later user turn won before native synthetic dispatch', ${missingSharedReply})`
                : sql`blocked_reason IS NOT ${sharedReplyDropped ? missingSharedReply : "turn was interrupted"}`
            }
          )) OR EXISTS (
            SELECT 1 FROM orchestration_events AS later
            WHERE later.aggregate_kind = 'thread' AND later.stream_id = ${threadId}
              AND later.sequence > source.seq
              AND (
                later.event_type = 'thread.settled'
                OR (
                  later.event_type = 'thread.turn-start-requested'
                  AND (
                    ${allowAbsorbedFollowUps ? 0 : 1} = 1
                    OR (
                      json_extract(later.payload_json, '$.messageId') NOT LIKE 'startup-auto-resume-message:' || ${threadId} || ':%'
                      AND json_extract(later.payload_json, '$.messageId') NOT LIKE 'agent-auto-resume-message:' || ${threadId} || ':%'
                      AND json_extract(later.payload_json, '$.messageId') <> 'active-turn-recovery-delivery:' || ${threadId} || ':' || ${messageId}
                      AND NOT EXISTS (
                        SELECT 1 FROM projection_thread_activities AS removed
                        WHERE removed.thread_id = ${threadId}
                          AND removed.kind = 'queue.message-removed'
                          AND json_extract(removed.payload_json, '$.messageId') =
                            json_extract(later.payload_json, '$.messageId')
                      )
                      AND NOT EXISTS (
                        SELECT 1
                        FROM (
                          SELECT json_extract(absorbed.payload_json, '$.activity.turnId') AS turn_id
                          FROM orchestration_events AS absorbed
                            INDEXED BY idx_orch_events_message_delivery
                          WHERE absorbed.aggregate_kind = 'thread'
                            AND absorbed.stream_id = ${threadId}
                            AND absorbed.event_type = 'thread.activity-appended'
                            AND json_extract(absorbed.payload_json, '$.activity.kind') = 'message.delivered'
                            AND json_extract(absorbed.payload_json, '$.activity.payload.messageId') =
                              json_extract(later.payload_json, '$.messageId')
                          UNION ALL
                          SELECT absorbed_act.turn_id AS turn_id
                          FROM projection_thread_activities AS absorbed_act
                          WHERE absorbed_act.thread_id = ${threadId}
                            AND absorbed_act.kind = 'message.delivered'
                            AND json_extract(absorbed_act.payload_json, '$.messageId') =
                              json_extract(later.payload_json, '$.messageId')
                        ) AS delivered
                        WHERE delivered.turn_id IS NOT NULL
                          AND ${isInUnbrokenSyntheticLineage(sql, {
                            threadId: sql`${threadId}`,
                            sourceMessageId: sql`${messageId}`,
                            candidateTurnId: sql`delivered.turn_id`,
                          })}
                      )
                    )
                  )
                )
              )
          ) THEN 'unknown'
          ELSE 'recoverable'
        END AS outcome FROM source
      `.pipe(
          Effect.map((rows) => rows[0]?.outcome ?? "unknown"),
          Effect.mapError(mapStoreError("VibeStore.reviewInterruption")),
        ),
      recordDeployStopIntent: ({ threadId, releaseId, intent, recordedAt }) => {
        if (!threadId && !releaseId) return Effect.succeed(false);
        const target =
          releaseId && threadId
            ? sql`release_id = ${releaseId} AND deploy_thread_id = ${threadId}`
            : releaseId
              ? sql`release_id = ${releaseId}`
              : sql`deploy_thread_id = ${threadId!}`;
        // Precedence guard: superseded > cancelled > recoverable > unknown.
        // Never downgrade explicit cancellation or supersession to recoverable/unknown.
        const guard =
          intent === "superseded"
            ? sql`1 = 1`
            : intent === "cancelled"
              ? sql`(deploy_stop_intent IS NULL OR deploy_stop_intent <> 'superseded')`
              : intent === "recoverable"
                ? sql`(deploy_stop_intent IS NULL OR deploy_stop_intent = 'unknown')`
                : sql`deploy_stop_intent IS NULL`;
        return sql<{ releaseId: string }>`
          UPDATE vibe_releases
          SET deploy_stop_intent = ${intent},
              deploy_stop_recorded_at = COALESCE(deploy_stop_recorded_at, ${recordedAt})
          WHERE ${target}
            AND deploy_status IN ('queued', 'running')
            AND ${guard}
          RETURNING release_id AS "releaseId"
        `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(mapStoreError("VibeStore.recordDeployStopIntent")),
        );
      },
      recordRecoverableStopAllDeploys: (recordedAt) =>
        sql<{ releaseId: string }>`
          UPDATE vibe_releases
          SET deploy_stop_intent = 'recoverable',
              deploy_stop_recorded_at = COALESCE(deploy_stop_recorded_at, ${recordedAt})
          WHERE deploy_status = 'running'
            AND deploy_superseded_by IS NULL
            AND duplicate_of IS NULL
            AND (deploy_stop_intent IS NULL OR deploy_stop_intent = 'unknown')
          RETURNING release_id AS "releaseId"
        `.pipe(
          Effect.map((rows) => rows.length),
          Effect.mapError(mapStoreError("VibeStore.recordRecoverableStopAllDeploys")),
        ),
      deployInterruption: ({ releaseId, threadId, messageId }) =>
        sql<{ outcome: VibeDeployStopIntent }>`
          WITH rel AS (
            SELECT deploy_stop_intent, deploy_superseded_by, duplicate_of
            FROM vibe_releases
            WHERE release_id = ${releaseId}
            LIMIT 1
          ), source AS (
            SELECT CASE
              WHEN ${messageId} IS NULL THEN NULL
              ELSE (
                SELECT MAX(sequence)
                FROM orchestration_events INDEXED BY idx_orch_events_turn_start_message
                WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
                  AND event_type = 'thread.turn-start-requested'
                  AND json_extract(payload_json, '$.messageId') = ${messageId}
              )
            END AS seq
          ), cancellation AS (
            SELECT blocked_reason FROM thread_work_obligations
            WHERE ${messageId} IS NOT NULL
              AND thread_id = ${threadId}
              AND source_turn_id = ${messageId ? activeTurnWorkSourceId(messageId) : ""}
              AND kind = 'active-turn-recovery'
              AND state = 'cancelled'
          ), runtime AS (
            SELECT CASE
              WHEN json_valid(runtime_payload_json)
                THEN json_extract(runtime_payload_json, '$.lastRuntimeEvent')
              ELSE NULL
            END AS last_event
            FROM provider_session_runtime
            WHERE thread_id = ${threadId}
            LIMIT 1
          )
          SELECT CASE
            WHEN EXISTS (
              SELECT 1 FROM rel
              WHERE deploy_superseded_by IS NOT NULL
                OR duplicate_of IS NOT NULL
                OR deploy_stop_intent = 'superseded'
            ) THEN 'superseded'
            WHEN EXISTS (
              SELECT 1 FROM rel WHERE deploy_stop_intent = 'cancelled'
            ) OR EXISTS (
              SELECT 1 FROM cancellation WHERE blocked_reason IN
                ('thread.turn-interrupt-requested', 'stopped by user during turn initialization')
            ) OR EXISTS (
              SELECT 1 FROM orchestration_events, source
              WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
                AND event_type IN ('thread.turn-interrupt-requested', 'thread.session-stop-requested')
                AND (source.seq IS NULL OR sequence > source.seq)
            ) THEN 'cancelled'
            WHEN EXISTS (
              SELECT 1 FROM rel WHERE deploy_stop_intent = 'recoverable'
            ) AND NOT EXISTS (
              SELECT 1 FROM orchestration_events, source
              WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
                AND source.seq IS NOT NULL
                AND event_type IN ('thread.settled', 'thread.turn-start-requested')
                AND sequence > source.seq
            ) THEN 'recoverable'
            WHEN EXISTS (
              SELECT 1 FROM runtime WHERE last_event = 'provider.stopAll'
            ) AND NOT EXISTS (
              SELECT 1 FROM orchestration_events, source
              WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
                AND source.seq IS NOT NULL
                AND event_type IN ('thread.settled', 'thread.turn-start-requested')
                AND sequence > source.seq
            ) THEN 'recoverable'
            ELSE 'unknown'
          END AS outcome
        `.pipe(
          Effect.map((rows) => rows[0]?.outcome ?? "unknown"),
          Effect.mapError(mapStoreError("VibeStore.deployInterruption")),
        ),
      claimDeployReconciliation: ({
        projectId,
        releaseId,
        deployThreadId,
        deployedCommit,
        reconcileToken,
        reconciledAt,
        previousToken = null,
      }) =>
        sql<{ releaseId: string }>`
          UPDATE vibe_releases
          SET deploy_reconcile_token = ${reconcileToken},
              deploy_reconciled_at = ${reconciledAt}
          WHERE release_id = ${releaseId}
            AND project_id = ${projectId}
            AND deploy_status = 'running'
            AND deploy_thread_id = ${deployThreadId}
            AND deployed_commit IS ${deployedCommit}
            AND deploy_superseded_by IS NULL
            AND duplicate_of IS NULL
            AND (
              deploy_reconcile_token IS NULL
              OR (${previousToken} IS NOT NULL AND deploy_reconcile_token = ${previousToken})
            )
          RETURNING release_id AS "releaseId"
        `.pipe(
          Effect.map((rows) => rows.length === 1),
          Effect.mapError(mapStoreError("VibeStore.claimDeployReconciliation")),
        ),
      completeDeployAtomic: ({
        projectId,
        releaseId,
        deployThreadId,
        expectedStatus,
        nextStatus,
        summary,
        error,
        completedAt,
        acknowledgedAt = null,
        abandonedAt = null,
        abandonNote = null,
        stopIntent = null,
        stopRecordedAt = null,
        failureSource = null,
        correction = null,
      }) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const updatedRows = yield* sql<{ releaseId: string }>`
              UPDATE vibe_releases
              SET deploy_status = ${nextStatus},
                  deploy_paused_json = NULL,
                  ever_deployed = CASE WHEN ever_deployed = 1 OR ${nextStatus === "succeeded" ? 1 : 0} = 1 THEN 1 ELSE 0 END,
                  deploy_summary = ${summary},
                  deploy_error = ${error},
                  deploy_completed_at = ${completedAt},
                  deploy_estimated_completion_at = NULL,
                  deploy_eta_updated_at = NULL,
                  deploy_failure_acknowledged_at = ${acknowledgedAt},
                  deploy_failure_repaired_at = NULL,
                  deploy_failure_repaired_commit = NULL,
                  deploy_abandoned_at = ${abandonedAt},
                  deploy_abandon_note = ${abandonNote},
                  deploy_stop_intent = COALESCE(${stopIntent}, deploy_stop_intent),
                  deploy_stop_recorded_at = COALESCE(${stopRecordedAt}, deploy_stop_recorded_at),
                  deploy_failure_source = ${nextStatus === "failed" ? failureSource : null},
                  deploy_correction_json = ${encodeDeployCorrection(correction)}
              WHERE release_id = ${releaseId}
                AND project_id = ${projectId}
                AND deploy_status = ${expectedStatus}
                AND deploy_thread_id IS ${deployThreadId}
                ${
                  correction === null
                    ? sql``
                    : sql`AND deploy_completed_at IS ${correction.failedAt} AND deploy_abandoned_at IS NULL`
                }
              RETURNING release_id AS "releaseId"
            `;
              const currentRow = yield* getReleaseRow({ releaseId });
              const current = Option.isSome(currentRow) ? toReleaseRecord(currentRow.value) : null;
              if (updatedRows.length === 1) {
                return { outcome: "applied" as const, current };
              }
              if (
                current !== null &&
                current.projectId === projectId &&
                current.deployThreadId === deployThreadId &&
                current.deployStatus === nextStatus &&
                (current.deploySummary ?? null) === summary &&
                (current.deployError ?? null) === error
              ) {
                return { outcome: "idempotent-duplicate" as const, current };
              }
              return { outcome: "conflict-or-stale" as const, current };
            }),
          )
          .pipe(Effect.mapError(mapStoreError("VibeStore.completeDeployAtomic"))),
      updateDeployEtaAtomic: ({
        projectId,
        releaseId,
        deployThreadId,
        estimatedCompletionAt,
        updatedAt,
      }) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const updatedRows = yield* sql<{ releaseId: string }>`
                UPDATE vibe_releases
                SET deploy_estimated_completion_at = ${estimatedCompletionAt},
                    deploy_eta_updated_at = ${updatedAt}
                WHERE release_id = ${releaseId}
                  AND project_id = ${projectId}
                  AND deploy_status = 'running'
                  AND deploy_thread_id = ${deployThreadId}
                  AND deploy_started_at IS NOT NULL
                  AND deploy_superseded_by IS NULL
                  AND duplicate_of IS NULL
                RETURNING release_id AS "releaseId"
              `;
              const currentRow = yield* getReleaseRow({ releaseId });
              const current = Option.isSome(currentRow) ? toReleaseRecord(currentRow.value) : null;
              if (updatedRows.length === 1) {
                return { outcome: "applied" as const, current };
              }
              return { outcome: "stale-or-inactive" as const, current };
            }),
          )
          .pipe(Effect.mapError(mapStoreError("VibeStore.updateDeployEtaAtomic"))),
      hasDeliveredBuilderPrompt: (threadId, itemId) => {
        // Only the numbered item prompts carry the brief and its images. Manual
        // turns, model switches and unbound start requests do not count.
        const prefix = `${VIBE_PROMPT_MESSAGE_ID_PREFIX}${itemId}:`;
        const sourcePrefix = activeTurnWorkSourceId(MessageId.make(prefix));
        return sql`
        SELECT 1 FROM projection_turns
        WHERE thread_id = ${threadId} AND turn_id IS NOT NULL
          AND instr(pending_message_id, ${prefix}) = 1
        UNION ALL
        SELECT 1 FROM thread_work_obligations
        WHERE thread_id = ${threadId} AND kind = 'active-turn-recovery'
          AND state = 'completed' AND blocked_reason IS NULL
          AND instr(source_turn_id, ${sourcePrefix}) = 1
        UNION ALL
        SELECT 1 FROM projection_thread_activities
        WHERE thread_id = ${threadId} AND kind = 'message.delivered'
          AND instr(json_extract(payload_json, '$.messageId'), ${prefix}) = 1
        LIMIT 1
      `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(mapStoreError("VibeStore.hasDeliveredBuilderPrompt")),
        );
      },
      getBuilderContinuation: (input) =>
        builderContinuationRow(input).pipe(
          Effect.mapError(mapStoreError("VibeStore.getBuilderContinuation")),
        ),
      failedAutomaticBuilderTurn: (threadId, turnId, builderMessageId) =>
        sql`
          SELECT 1 FROM projection_turns
          WHERE thread_id = ${threadId} AND turn_id = ${turnId} AND state = 'error'
            AND (
              pending_message_id = ${builderMessageId}
              OR ${isInUnbrokenSyntheticLineage(sql, {
                threadId: sql`${threadId}`,
                sourceMessageId: sql`${builderMessageId}`,
                candidateTurnId: sql`${turnId}`,
              })}
              OR (
                pending_message_id LIKE 'startup-auto-resume-message:%'
                AND NOT EXISTS (
                  SELECT 1 FROM projection_turns AS root_turn
                  WHERE root_turn.thread_id = ${threadId}
                    AND root_turn.turn_id IS NOT NULL
                    AND root_turn.pending_message_id = ${builderMessageId}
                )
              )
            )
          LIMIT 1
        `.pipe(
          Effect.map((rows) => rows.length === 1),
          Effect.mapError(mapStoreError("VibeStore.failedAutomaticBuilderTurn")),
        ),
      failedStartupResumedBuilderTurn: (
        threadId,
        turnId,
        builderMessageId,
        allowRootTurn = false,
      ) =>
        sql`
          SELECT 1 FROM projection_turns
          WHERE thread_id = ${threadId} AND turn_id = ${turnId}
            AND state IN ('error', 'interrupted')
            AND ${isInUnbrokenSyntheticLineage(sql, {
              threadId: sql`${threadId}`,
              sourceMessageId: sql`${builderMessageId}`,
              candidateTurnId: sql`${turnId}`,
              requireStartupResumeTarget: !allowRootTurn,
            })}
          LIMIT 1
        `.pipe(
          Effect.map((rows) => rows.length === 1),
          Effect.mapError(mapStoreError("VibeStore.failedStartupResumedBuilderTurn")),
        ),
      listOpenUserInputRequests: (threadId) =>
        loadOpenUserInputRequestsForThread(threadId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError(mapStoreError("VibeStore.listOpenUserInputRequests")),
        ),
      hasHumanReplyAfter: ({ threadId, since }) =>
        sql<{ readonly found: number }>`
          SELECT 1 AS found
          FROM projection_thread_messages
          WHERE thread_id = ${threadId}
            AND role = 'user'
            AND created_at > ${since}
            AND (input_origin IS NULL OR input_origin != 'agent-loop')
            AND message_id NOT LIKE 'vibe:%'
            AND message_id NOT LIKE 'agent-auto-resume-message:%'
            AND message_id NOT LIKE 'startup-auto-resume-message:%'
            AND message_id NOT LIKE 'response-request-nudge:%'
          LIMIT 1
        `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(mapStoreError("VibeStore.hasHumanReplyAfter")),
        ),
      personStoppedTurn: ({ threadId, turnId }) =>
        sql<{ readonly found: number }>`
          SELECT 1 AS found
          FROM projection_turns AS turn
          WHERE turn.thread_id = ${threadId}
            AND turn.turn_id = ${turnId}
            AND ${personStoppedTurn(sql, "turn")}
          LIMIT 1
        `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(mapStoreError("VibeStore.personStoppedTurn")),
        ),
      hasCompletedTurnSince: ({ threadId, since }) =>
        sql<{ readonly found: number }>`
          SELECT 1 AS found
          FROM projection_turns AS turn
          WHERE turn.thread_id = ${threadId}
            AND turn.state = 'completed'
            AND turn.turn_id IS NOT NULL
            AND COALESCE(turn.completed_at, turn.requested_at) >= ${since}
            AND NOT EXISTS (
              SELECT 1 FROM projection_thread_activities AS failure
              WHERE failure.turn_id = turn.turn_id AND failure.kind = 'runtime.error'
            )
          LIMIT 1
        `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(mapStoreError("VibeStore.hasCompletedTurnSince")),
        ),
      latestAssistantMessage: (input) =>
        latestAssistantRow(input).pipe(
          Effect.mapError(mapStoreError("VibeStore.latestAssistantMessage")),
        ),
      latestProjectModelSelection: (projectId) =>
        latestModelRow({ projectId }).pipe(
          Effect.map(Option.map((row) => row.modelSelection)),
          Effect.mapError(mapStoreError("VibeStore.latestProjectModelSelection")),
        ),
      listThreadImages,
      listUnsettledAdvisorThreads: () =>
        unsettledAdvisorThreadRows(undefined).pipe(
          Effect.map((rows) => rows.map((row) => row.threadId)),
          Effect.mapError(mapStoreError("VibeStore.listUnsettledAdvisorThreads")),
        ),
      listUnsettledReleaseThreads: () =>
        unsettledReleaseThreadRows(undefined).pipe(
          Effect.map((rows) => rows.map((row) => row.threadId)),
          Effect.mapError(mapStoreError("VibeStore.listUnsettledReleaseThreads")),
        ),
      listUnsettledDeployThreads: () =>
        unsettledDeployThreadRows(undefined).pipe(
          Effect.map((rows) => rows.map((row) => row.threadId)),
          Effect.mapError(mapStoreError("VibeStore.listUnsettledDeployThreads")),
        ),
      listUnsettledHelperThreads: () =>
        unsettledHelperThreadRows(undefined).pipe(
          Effect.map((rows) => rows.map((row) => row.threadId)),
          Effect.mapError(mapStoreError("VibeStore.listUnsettledHelperThreads")),
        ),
      // The scheduler asks this every couple of seconds, so every lookup is indexed and
      // events are read only for the few Auto-route chats still unarchived.
      listArchivableIntakeThreads: ({ projectId, threadId, limit }) =>
        sql<{ readonly threadId: ThreadId; readonly projectId: ProjectId }>`
        SELECT t.thread_id AS "threadId", t.project_id AS "projectId"
        FROM projection_threads AS t
        WHERE t.thread_id >= 'vibe-intake:'
          AND t.thread_id < 'vibe-intake;'
          AND t.deleted_at IS NULL
          AND t.archived_at IS NULL
          AND t.is_side_chat = 0
          ${projectId === undefined ? sql`` : sql`AND t.project_id = ${projectId}`}
          ${threadId === undefined ? sql`` : sql`AND t.thread_id = ${threadId}`}
          AND NOT EXISTS (
            SELECT 1 FROM vibe_auto_intake_runs AS run
            WHERE run.project_id = t.project_id
              AND run.status IN ('queued', 'running')
          )
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_events AS restored
            WHERE restored.aggregate_kind = 'thread'
              AND restored.stream_id = t.thread_id
              AND restored.event_type = 'thread.unarchived'
              AND restored.actor_kind = 'client'
              AND restored.sequence > COALESCE((
                SELECT MAX(route.sequence) FROM orchestration_events AS route
                WHERE route.aggregate_kind = 'thread'
                  AND route.stream_id = t.thread_id
                  AND route.event_type = 'thread.turn-start-requested'
                  AND route.command_id LIKE 'vibe-intake-turn:%'
              ), 0)
          )
        ORDER BY t.thread_id ASC
        LIMIT ${limit}
      `.pipe(Effect.mapError(mapStoreError("VibeStore.listArchivableIntakeThreads"))),
      getLatestReleaseCheckItemId: (threadId) => {
        // Every release prompt id reads `vibe:release[-<reason>]:<itemId>:<suffix>`.
        const prefix = `${VIBE_PROMPT_MESSAGE_ID_PREFIX}release`;
        return sql<{ readonly messageId: string }>`
        SELECT message_id AS "messageId"
        FROM projection_thread_messages
        WHERE thread_id = ${threadId} AND role = 'user' AND instr(message_id, ${prefix}) = 1
        ORDER BY created_at DESC, message_id DESC
        LIMIT 1
      `.pipe(
          Effect.map(([latest]) =>
            Option.fromNullishOr(latest?.messageId.split(":")[2]).pipe(
              Option.map((itemId) => VibeItemId.make(itemId)),
            ),
          ),
          Effect.mapError(mapStoreError("VibeStore.getLatestReleaseCheckItemId")),
        );
      },
      countThreadUserTurns: (threadId) =>
        sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM projection_thread_messages
        WHERE thread_id = ${threadId} AND role = 'user'
      `.pipe(
          Effect.map((rows) => Number(rows[0]?.count ?? 0)),
          Effect.mapError(mapStoreError("VibeStore.countThreadUserTurns")),
        ),
      listArchiveEligibleVibeThreads: ({ helperSettledBeforeIso, doneSettledBeforeIso, limit }) => {
        // Exclude canonical project-scoped reusable epochs (`<prefix><projectId>` and
        // `<prefix><projectId>:e<digits>`) from idle auto-archival while keeping legacy
        // per-run/per-item/per-release threads archive-eligible. Saturated epochs are
        // archived immediately upon rotation by `resolveReusableProjectVibeThread`.
        const notCanonicalEpoch = (prefix: string) =>
          `NOT (
            t.thread_id = ('${prefix}' || t.project_id)
            OR (
              instr(t.thread_id, '${prefix}' || t.project_id || ':e') = 1
              AND length(t.thread_id) > length('${prefix}' || t.project_id || ':e')
              AND substr(t.thread_id, length('${prefix}' || t.project_id || ':e') + 1) NOT GLOB '*[^0-9]*'
            )
          )`;
        return sql<{ readonly threadId: ThreadId }>`
        SELECT t.thread_id AS "threadId"
        FROM projection_threads AS t
        WHERE t.deleted_at IS NULL
          AND t.archived_at IS NULL
          AND t.is_side_chat = 0
          AND t.settled_override = 'settled'
          AND t.settled_at IS NOT NULL
          AND (
            (
              t.thread_id LIKE 'vibe-tag:%'
              AND julianday(t.settled_at) <= julianday(${helperSettledBeforeIso})
            )
            OR (
              (
                t.thread_id LIKE 'vibe-item:%'
                OR t.thread_id LIKE 'vibe-review:%'
                OR t.thread_id LIKE 'vibe-advisor:%'
                OR (t.thread_id LIKE 'vibe-release:%' AND ${sql.literal(notCanonicalEpoch("vibe-release:"))})
                OR (t.thread_id LIKE 'vibe-deploy:%' AND ${sql.literal(notCanonicalEpoch("vibe-deploy:"))})
              )
              AND julianday(t.settled_at) <= julianday(${doneSettledBeforeIso})
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM vibe_items AS i
            WHERE i.status != 'done'
              AND (
                i.worker_thread_id = t.thread_id
                OR i.advisor_thread_id = t.thread_id
                OR i.release_thread_id = t.thread_id
              )
          )
          AND NOT EXISTS (
            SELECT 1 FROM vibe_reviews AS r
            JOIN vibe_items AS i ON i.item_id = r.item_id
            WHERE r.reviewer_thread_id = t.thread_id
              AND (r.status = 'running' OR i.status != 'done')
          )
          AND NOT EXISTS (
            SELECT 1 FROM vibe_releases AS rel
            WHERE rel.deploy_thread_id = t.thread_id
              AND (
                rel.deploy_status IN ('queued', 'running')
                OR (${sql.literal(UNACKNOWLEDGED_DEPLOY)})
              )
          )
        ORDER BY t.settled_at ASC, t.thread_id ASC
        LIMIT ${limit}
      `.pipe(
          Effect.map((rows) => rows.map((row) => row.threadId)),
          Effect.mapError(mapStoreError("VibeStore.listArchiveEligibleVibeThreads")),
        );
      },
      listItemThreads: (itemId, projectId) =>
        sql<{ readonly threadId: ThreadId }>`
        SELECT t.thread_id AS "threadId"
        FROM projection_threads AS t
        WHERE t.deleted_at IS NULL
          AND t.archived_at IS NULL
          AND t.project_id = ${projectId}
          AND (
            instr(t.thread_id || ':', ${VIBE_WORKER_THREAD_ID_PREFIX} || ${itemId} || ':') = 1
            OR instr(t.thread_id || ':', ${VIBE_REVIEW_THREAD_ID_PREFIX} || ${itemId} || ':') = 1
            OR instr(t.thread_id || ':', ${VIBE_ADVISOR_THREAD_ID_PREFIX} || ${itemId} || ':') = 1
            OR (
              ${itemId} != ${projectId}
              AND instr(t.thread_id, ${VIBE_RELEASE_THREAD_ID_PREFIX} || ${itemId} || ':') = 1
            )
          )
        ORDER BY t.is_side_chat ASC, t.thread_id ASC
      `.pipe(
          Effect.map((rows) => rows.map((row) => row.threadId)),
          Effect.mapError(mapStoreError("VibeStore.listItemThreads")),
        ),
      listOrphanedVibeItemThreads: ({ projectId, limit }) =>
        sql<{ readonly threadId: ThreadId }>`
        WITH candidates AS (
          SELECT
            t.thread_id AS thread_id,
            t.project_id AS project_id,
            t.is_side_chat AS is_side_chat,
            substr(t.thread_id, instr(t.thread_id, ':') + 1) AS rest
          FROM projection_threads AS t
          LEFT JOIN projection_thread_sessions AS s ON s.thread_id = t.thread_id
          WHERE t.deleted_at IS NULL
            AND t.archived_at IS NULL
            ${projectId === undefined ? sql`` : sql`AND t.project_id = ${projectId}`}
            AND (s.status IS NULL OR s.status NOT IN ('starting', 'running'))
            AND s.active_turn_id IS NULL
            AND (
              t.thread_id LIKE 'vibe-item:%'
              OR t.thread_id LIKE 'vibe-review:%'
              OR t.thread_id LIKE 'vibe-advisor:%'
              OR (
                t.thread_id LIKE 'vibe-release:%:%'
                AND instr(t.thread_id, 'vibe-release:' || t.project_id || ':') != 1
              )
            )
        ), extracted AS (
          SELECT
            thread_id,
            is_side_chat,
            CASE WHEN instr(rest, ':') > 0 THEN substr(rest, 1, instr(rest, ':') - 1) ELSE rest END AS owner_id
          FROM candidates
        )
        SELECT e.thread_id AS "threadId"
        FROM extracted AS e
        WHERE e.owner_id != ''
          AND NOT (
            e.thread_id LIKE 'vibe-release:%'
            AND EXISTS (SELECT 1 FROM vibe_boards b WHERE b.project_id = e.owner_id)
          )
          AND NOT EXISTS (SELECT 1 FROM vibe_items i WHERE i.item_id = e.owner_id)
          AND NOT EXISTS (
            SELECT 1 FROM vibe_items i
            WHERE i.worker_thread_id = e.thread_id
               OR i.advisor_thread_id = e.thread_id
               OR i.release_thread_id = e.thread_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM vibe_reviews r
            WHERE r.reviewer_thread_id = e.thread_id
          )
        ORDER BY e.is_side_chat ASC, e.thread_id ASC
        LIMIT ${limit}
      `.pipe(
          Effect.map((rows) => rows.map((row) => row.threadId)),
          Effect.mapError(mapStoreError("VibeStore.listOrphanedVibeItemThreads")),
        ),
      getRelease: (releaseId) =>
        getReleaseRow({ releaseId }).pipe(
          Effect.map(Option.map(toReleaseRecord)),
          Effect.mapError(mapStoreError("VibeStore.getRelease")),
        ),
      getReleaseByDeployThread: (threadId) =>
        getReleaseByDeployThreadRow({ threadId }).pipe(
          Effect.map(Option.map(toReleaseRecord)),
          Effect.mapError(mapStoreError("VibeStore.getReleaseByDeployThread")),
        ),
      listLatestDeployedReleases: (projectId) =>
        listLatestDeployedReleaseRows(projectId).pipe(
          Effect.map((rows) =>
            rows.map(
              (row): VibeLatestDeployedRelease => ({
                releaseId: row.releaseId,
                workspaceRoot: nonEmptyOrNull(row.workspaceRoot),
                baseBranch: nonEmptyOrNull(row.baseBranch),
                releaseVersion: nonEmptyOrNull(row.releaseVersion),
                status: "shipped",
                createdAt: row.createdAt,
                shippedAt: row.shippedAt,
                deployStatus: row.deployStatus === "approval-required" ? null : row.deployStatus,
                hasSucceededDeploy: true,
              }),
            ),
          ),
          Effect.mapError(mapStoreError("VibeStore.listLatestDeployedReleases")),
        ),
      listCarryCandidates: (projectId, baseBranch) =>
        listCarryCandidateRows({ projectId, baseBranch }).pipe(
          Effect.mapError(mapStoreError("VibeStore.listCarryCandidates")),
        ),
      holdQueuedDeploy: (releaseId) =>
        sql`
      UPDATE vibe_releases SET deploy_status = 'approval-required', deploy_paused_json = NULL,
        deploy_not_before = NULL,
        deploy_estimated_completion_at = NULL, deploy_eta_updated_at = NULL,
        deploy_error = 'Held: a newer deploy in this target failed. Deploy the newest release, or approve this one explicitly.'
      WHERE release_id = ${releaseId} AND deploy_status = 'queued'
    `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.holdQueuedDeploy"))),
      recordCarrier: (projectId, releaseId, label) =>
        sql`
      UPDATE vibe_releases SET carried_by = ${label}
      WHERE project_id = ${projectId} AND release_id = ${releaseId} AND ever_deployed = 0 AND carried_by IS NULL
    `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.recordCarrier"))),
      supersedeQueuedDeploy: (releaseId, label) =>
        sql<{ releaseId: string }>`
      UPDATE vibe_releases SET deploy_superseded_by = ${label.slice(0, 160)},
        deploy_stop_intent = 'superseded',
        deploy_stop_recorded_at = COALESCE(deploy_stop_recorded_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        deploy_status = NULL, deploy_paused_json = NULL, deploy_not_before = NULL, deploy_execution_json = NULL,
        deploy_drain_json = CASE WHEN deploy_thread_id IS NULL THEN NULL ELSE deploy_drain_json END,
        deploy_summary = CASE WHEN deploy_thread_id IS NULL THEN NULL ELSE deploy_summary END,
        deploy_error = CASE WHEN deploy_thread_id IS NULL THEN NULL ELSE deploy_error END,
        deploy_started_at = CASE WHEN deploy_thread_id IS NULL THEN NULL ELSE deploy_started_at END,
        deploy_estimated_completion_at = NULL, deploy_eta_updated_at = NULL,
        deploy_completed_at = CASE WHEN deploy_thread_id IS NULL THEN NULL ELSE deploy_completed_at END,
        deploy_prompt_message_id = NULL, deploy_prompt_dispatched_at = NULL,
        deploy_prompt_attempts = 0, deploy_nudged_at = NULL,
        deploy_crash_resumes = 0, deploy_crash_resumed_at = NULL
      WHERE release_id = ${releaseId} AND status = 'shipped' AND deploy_status = 'queued'
      RETURNING release_id AS "releaseId"
    `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(mapStoreError("VibeStore.supersedeQueuedDeploy")),
        ),
      listProjectActiveDeploys: (projectId) =>
        listProjectActiveDeployRows(projectId).pipe(
          Effect.map((rows) =>
            rows.map((row): VibeActiveDeploySummary => {
              const releaseVersion = nonEmptyOrNull(row.releaseVersion);
              return {
                releaseId: row.releaseId,
                workspaceRoot: nonEmptyOrNull(row.workspaceRoot),
                baseBranch: nonEmptyOrNull(row.baseBranch),
                releaseVersion,
                status: row.status,
                createdAt: row.createdAt,
                shippedAt: row.shippedAt,
                deployStatus: row.deployStatus,
                deployable: isVibeReleaseDeployable({
                  releaseVersion,
                  itemIds: { length: row.itemCount },
                }),
              };
            }),
          ),
          Effect.mapError(mapStoreError("VibeStore.listProjectActiveDeploys")),
        ),
      listDeployReservations: () =>
        listDeployReservations(undefined).pipe(
          Effect.mapError(mapStoreError("VibeStore.listDeployReservations")),
        ),
      setDeployResourceQueue: (releaseId, projectName) =>
        sql`
        UPDATE vibe_releases SET resource_project_name = ${projectName},
          resource_requested_at = CASE WHEN ${projectName} IS NULL THEN NULL
            ELSE COALESCE(resource_requested_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) END
        WHERE release_id = ${releaseId} AND deploy_status = 'queued'
          AND resource_project_name IS NOT ${projectName}
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.setDeployResourceQueue"))),
      listActiveDeploys: () =>
        listActiveDeployRows(undefined).pipe(
          Effect.map((rows) => rows.map(toReleaseRecord)),
          Effect.mapError(mapStoreError("VibeStore.listActiveDeploys")),
        ),
      listRecentAndActiveReleases: (projectId, limit) =>
        listReleaseRows({ projectId, limit: NonNegativeInt.make(limit) }).pipe(
          Effect.map((rows) => rows.map(toReleaseRecord)),
          Effect.mapError(mapStoreError("VibeStore.listRecentAndActiveReleases")),
        ),
      listReleaseVersions: (projectId) =>
        listReleaseVersionRows(projectId).pipe(
          Effect.map((rows) =>
            rows
              .map((row): VibeReleaseVersionRow | null => {
                const releaseVersion = nonEmptyOrNull(row.releaseVersion);
                if (releaseVersion === null) return null;
                return {
                  releaseId: row.releaseId,
                  itemId: row.itemId,
                  workspaceRoot: nonEmptyOrNull(row.workspaceRoot),
                  baseBranch: nonEmptyOrNull(row.baseBranch),
                  releaseVersion,
                  status: row.status,
                  createdAt: row.createdAt,
                  shippedAt: row.shippedAt,
                };
              })
              .filter((row): row is VibeReleaseVersionRow => row !== null),
          ),
          Effect.mapError(mapStoreError("VibeStore.listReleaseVersions")),
        ),
      listReleaseHistory: (input, failureIds, limit) =>
        listReleaseHistoryRows({ ...input, failureIds, limit }).pipe(
          Effect.map((rows) => rows.map(toReleaseRecord)),
          Effect.mapError(mapStoreError("VibeStore.listReleaseHistory")),
        ),
      listDeployAttempts: (input, limit) =>
        listDeployAttemptRows({ ...input, limit }).pipe(
          Effect.map((rows) =>
            rows.map(({ deployAbandonedAt, deployAbandonNote, deployCorrection, ...row }) => {
              const correction = deployCorrectionOrNull(deployCorrection);
              return {
                ...row,
                deployDrain: deployDrainOrNull(row.deployDrain),
                ...(deployAbandonedAt
                  ? { deployAbandonedAt, deployAbandonNote: deployAbandonNote ?? null }
                  : {}),
                ...(correction ? { deployCorrection: correction } : {}),
              };
            }),
          ),
          Effect.mapError(mapStoreError("VibeStore.listDeployAttempts")),
        ),
      listDeployAttemptsStartedAfter: (projectId, startedAt) =>
        listDeployAttemptsStartedAfterRows({ projectId, startedAt }).pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              ...row,
              releaseVersion: nonEmptyOrNull(row.releaseVersion),
              workspaceRoot: nonEmptyOrNull(row.workspaceRoot),
              baseBranch: nonEmptyOrNull(row.baseBranch),
            })),
          ),
          Effect.mapError(mapStoreError("VibeStore.listDeployAttemptsStartedAfter")),
        ),
      queueDeploy: (next) =>
        archiveDeployAttempt(next.releaseId).pipe(
          Effect.tap(() => store.saveRelease(next)),
          Effect.tap(() => store.pruneDeployAttempts(next.releaseId, 25)),
          Effect.map((archived) =>
            Option.isSome(archived)
              ? {
                  ...next,
                  hasPreviousDeployAttempts: true,
                  latestArchivedDeployAttemptId: archived.value.attemptId,
                }
              : next,
          ),
          sql.withTransaction,
          Effect.mapError(mapStoreError("VibeStore.queueDeploy")),
        ),
      insertRelease: (release) =>
        sql`
        INSERT INTO vibe_releases (
          deploy_not_before, deployed_commit, deploy_drain_json, deploy_paused_json, workspace_root, workspace_identity, deploy_execution_json, deploy_attempt_order,
          release_id, project_id, base_branch, release_version, release_version_skip, status, auto_approved,
          item_ids_json, item_titles_json, landed_commits_json, member_outcomes_json, created_at, shipped_at,
          deploy_status, ever_deployed, deploy_thread_id, deploy_summary, deploy_error,
          deploy_started_at, deploy_estimated_completion_at, deploy_eta_updated_at,
          deploy_completed_at, deploy_failure_acknowledged_at,
          deploy_failure_repaired_at, deploy_failure_repaired_commit,
          deploy_abandoned_at, deploy_abandon_note,
          deploy_prompt_message_id,
          deploy_prompt_dispatched_at, deploy_prompt_attempts, deploy_nudged_at,
          deploy_crash_resumes, deploy_crash_resumed_at,
          deploy_stop_intent, deploy_stop_recorded_at, deploy_reconcile_token, deploy_reconciled_at,
          deploy_correction_json, deploy_failure_source
        ) VALUES (
          ${release.deployNotBefore ?? null}, ${release.deployedCommit ?? null},
          ${encodeDeployDrain(release.deployDrain)},
          ${release.deployStatus === "running" ? encodeDeployPause(release.deployPaused) : null},
          ${release.workspaceRoot ?? null}, ${release.workspaceIdentity ?? null}, ${release.deployExecution ? JSON.stringify(release.deployExecution) : null},
          ${initialAttemptOrder(release)},
          ${release.releaseId}, ${release.projectId}, ${release.baseBranch},
          ${release.releaseVersion ?? null}, ${release.releaseVersionSkip ?? null},
          ${release.status}, ${release.autoApproved ? 1 : 0},
          ${JSON.stringify(release.itemIds)}, ${JSON.stringify(release.itemTitles)},
          ${JSON.stringify(release.landedCommits)}, ${JSON.stringify(release.memberOutcomes ?? [])},
          ${release.createdAt}, ${release.shippedAt},
          ${release.deployStatus ?? null}, ${release.deployStatus === "succeeded" ? 1 : 0},
          ${release.deployThreadId ?? null},
          ${release.deploySummary ?? null}, ${release.deployError ?? null},
          ${release.deployStartedAt ?? null},
          ${release.deployStatus === "running" ? (release.deployEstimatedCompletionAt ?? null) : null},
          ${release.deployStatus === "running" ? (release.deployEtaUpdatedAt ?? null) : null},
          ${release.deployCompletedAt ?? null},
          ${release.deployFailureAcknowledgedAt ?? null},
          ${release.deployFailureRepairedAt ?? null},
          ${release.deployFailureRepairedCommit ?? null},
          ${release.deployAbandonedAt ?? null}, ${release.deployAbandonNote ?? null},
          ${release.deployPromptMessageId ?? null}, ${release.deployPromptDispatchedAt ?? null},
          ${release.deployPromptAttempts ?? 0}, ${release.deployNudgedAt ?? null},
          ${release.deployCrashResumes ?? 0}, ${release.deployCrashResumedAt ?? null},
          ${release.deployStopIntent ?? null}, ${release.deployStopRecordedAt ?? null},
          ${release.deployReconcileToken ?? null}, ${release.deployReconciledAt ?? null},
          ${encodeDeployCorrection(release.deployCorrection)}, ${release.deployFailureSource ?? null}
        )
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.insertRelease"))),
      saveRelease: (release) =>
        sql`
        UPDATE vibe_releases SET
          workspace_root = ${release.workspaceRoot ?? null},
          deploy_not_before = ${release.deployNotBefore ?? null}, deployed_commit = ${release.deployedCommit ?? null},
          deploy_drain_json = ${encodeDeployDrain(release.deployDrain)},
          workspace_identity = ${release.workspaceIdentity ?? null},
          deploy_execution_json = CASE
            WHEN deploy_thread_id IS NOT NULL AND deploy_thread_id = ${release.deployThreadId ?? null}
              AND deploy_execution_json IS NULL THEN NULL
            ELSE ${release.deployExecution ? JSON.stringify(release.deployExecution) : null}
          END,
          base_branch = ${release.baseBranch},
          release_version = ${release.releaseVersion ?? null},
          release_version_skip = ${release.releaseVersionSkip ?? null},
          status = ${release.status},
          auto_approved = ${release.autoApproved ? 1 : 0},
          item_ids_json = ${JSON.stringify(release.itemIds)},
          item_titles_json = ${JSON.stringify(release.itemTitles)},
          landed_commits_json = ${JSON.stringify(release.landedCommits)},
          member_outcomes_json = ${JSON.stringify(release.memberOutcomes ?? [])},
          shipped_at = ${release.shippedAt},
          deploy_attempt_order = CASE
            WHEN (${release.deployStatus ?? null} = 'queued' AND deploy_status IS NOT 'queued')
              OR (${(release.status === "shipping" || release.status === "changes-requested") && release.deployExecution ? 1 : 0} = 1 AND deploy_execution_json IS NULL)
              THEN ${nextAttemptOrder(release.projectId)}
            ELSE deploy_attempt_order
          END,
          deploy_status = ${release.deployStatus ?? null},
          deploy_paused_json = CASE
            WHEN ${release.deployStatus ?? null} = 'running' THEN ${encodeDeployPause(release.deployPaused)}
            ELSE NULL
          END,
          ever_deployed = CASE WHEN ever_deployed = 1 OR ${release.deployStatus === "succeeded" ? 1 : 0} = 1 THEN 1 ELSE 0 END,
          deploy_thread_id = ${release.deployThreadId ?? null},
          deploy_summary = ${release.deploySummary ?? null},
          deploy_error = CASE
            WHEN deploy_status = 'running' AND deploy_thread_id = ${release.deployThreadId ?? null}
              AND deploy_execution_json IS NULL AND ${release.deployStatus ?? null} = 'running'
              THEN COALESCE(deploy_error, ${release.deployError ?? null})
            ELSE ${release.deployError ?? null}
          END,
          deploy_started_at = ${release.deployStartedAt ?? null},
          deploy_estimated_completion_at = CASE
            WHEN ${release.deployStatus ?? null} = 'running' THEN ${release.deployEstimatedCompletionAt ?? null}
            ELSE NULL
          END,
          deploy_eta_updated_at = CASE
            WHEN ${release.deployStatus ?? null} = 'running' THEN ${release.deployEtaUpdatedAt ?? null}
            ELSE NULL
          END,
          deploy_completed_at = ${release.deployCompletedAt ?? null},
          deploy_failure_acknowledged_at = ${release.deployFailureAcknowledgedAt ?? null},
          deploy_failure_repaired_at = ${release.deployFailureRepairedAt ?? null},
          deploy_failure_repaired_commit = ${release.deployFailureRepairedCommit ?? null},
          deploy_abandoned_at = ${release.deployAbandonedAt ?? null},
          deploy_abandon_note = ${release.deployAbandonNote ?? null},
          deploy_prompt_message_id = ${release.deployPromptMessageId ?? null},
          deploy_prompt_dispatched_at = ${release.deployPromptDispatchedAt ?? null},
          deploy_prompt_attempts = ${release.deployPromptAttempts ?? 0},
          deploy_nudged_at = ${release.deployNudgedAt ?? null},
          deploy_crash_resumes = ${release.deployCrashResumes ?? 0},
          deploy_crash_resumed_at = ${release.deployCrashResumedAt ?? null},
          deploy_stop_intent = CASE
            WHEN ${release.deployStatus ?? null} = 'queued' AND deploy_status IS NOT 'queued' THEN NULL
            WHEN ${release.deployStopIntent ?? null} IS NOT NULL THEN ${release.deployStopIntent ?? null}
            ELSE deploy_stop_intent
          END,
          deploy_stop_recorded_at = CASE
            WHEN ${release.deployStatus ?? null} = 'queued' AND deploy_status IS NOT 'queued' THEN NULL
            WHEN ${release.deployStopRecordedAt ?? null} IS NOT NULL THEN ${release.deployStopRecordedAt ?? null}
            ELSE deploy_stop_recorded_at
          END,
          deploy_reconcile_token = CASE
            WHEN ${release.deployStatus ?? null} = 'queued' AND deploy_status IS NOT 'queued' THEN NULL
            WHEN ${release.deployReconcileToken ?? null} IS NOT NULL THEN ${release.deployReconcileToken ?? null}
            ELSE deploy_reconcile_token
          END,
          deploy_reconciled_at = CASE
            WHEN ${release.deployStatus ?? null} = 'queued' AND deploy_status IS NOT 'queued' THEN NULL
            WHEN ${release.deployReconciledAt ?? null} IS NOT NULL THEN ${release.deployReconciledAt ?? null}
            ELSE deploy_reconciled_at
          END,
          deploy_correction_json = CASE
            WHEN ${release.deployStatus ?? null} = 'queued' AND deploy_status IS NOT 'queued' THEN NULL
            WHEN ${encodeDeployCorrection(release.deployCorrection)} IS NOT NULL THEN ${encodeDeployCorrection(release.deployCorrection)}
            ELSE deploy_correction_json
          END,
          deploy_failure_source = CASE
            WHEN ${release.deployStatus ?? null} = 'queued' AND deploy_status IS NOT 'queued' THEN NULL
            WHEN ${release.deployFailureSource ?? null} IS NOT NULL THEN ${release.deployFailureSource ?? null}
            ELSE deploy_failure_source
          END
        WHERE release_id = ${release.releaseId}
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.saveRelease"))),
      pruneOldReleases: (projectId, keepCount) =>
        Effect.gen(function* () {
          if (keepCount <= 0) return 0;
          const latestDeployed = yield* listLatestDeployedReleaseRows(projectId);
          const protectedIds = new Set<string>(latestDeployed.map((row) => row.releaseId));
          // Pruning an acknowledged or repaired replacement could expose an older,
          // unacknowledged failure again. Keep the latest attempt per target on boards with failures.
          for (const row of yield* deployAlertRows({ projectId, includeRepaired: true })) {
            protectedIds.add(row.releaseId);
          }
          // Keep both ends of a supersession link. Deleting either release
          // would also cascade to its archived deploy attempts.
          const rows = yield* sql<{ readonly releaseId: VibeReleaseId }>`
          SELECT release_id AS "releaseId"
          FROM vibe_releases
          WHERE project_id = ${projectId}
            AND duplicate_of IS NULL
            AND release_id NOT IN (
              SELECT duplicate_of FROM vibe_releases
              WHERE project_id = ${projectId} AND duplicate_of IS NOT NULL
            )
            AND status = 'shipped'
            AND COALESCE(deploy_status, '') NOT IN ('queued', 'running')
            AND NOT (COALESCE(deploy_status, '') = 'approval-required' AND deploy_execution_json IS NOT NULL)
            AND NOT (COALESCE(deploy_status, '') = 'failed' AND deploy_failure_acknowledged_at IS NULL)
            AND release_id NOT IN (SELECT release_id FROM vibe_deploy_holds)
            AND release_id NOT IN (
              SELECT release_id FROM vibe_releases
              WHERE project_id = ${projectId}
              ORDER BY created_at DESC, release_id DESC
              LIMIT ${keepCount}
            )
        `;
          const deletable = rows
            .map((row) => row.releaseId)
            .filter((releaseId) => !protectedIds.has(releaseId));
          for (const releaseId of deletable) {
            yield* sql`DELETE FROM vibe_releases WHERE release_id = ${releaseId}`;
          }
          return deletable.length;
        }).pipe(Effect.mapError(mapStoreError("VibeStore.pruneOldReleases"))),
      pruneDeployAttempts: (releaseId, keepCount) =>
        Effect.gen(function* () {
          if (keepCount <= 0) return 0;
          const rows = yield* sql<{ readonly attemptId: number }>`
          DELETE FROM vibe_deploy_attempts
          WHERE release_id = ${releaseId}
            AND attempt_id NOT IN (
              SELECT attempt_id FROM vibe_deploy_attempts
              WHERE release_id = ${releaseId}
              ORDER BY attempt_id DESC
              LIMIT ${keepCount}
            )
            AND attempt_id NOT IN (
              SELECT attempt_id FROM vibe_deploy_attempts
              WHERE release_id = ${releaseId} AND deploy_status = 'succeeded'
              ORDER BY attempt_id DESC
              LIMIT 1
            )
          RETURNING attempt_id AS "attemptId"
        `;
          return rows.length;
        }).pipe(Effect.mapError(mapStoreError("VibeStore.pruneDeployAttempts"))),
      openDeployDrain: (projectId, startedAt) =>
        Effect.gen(function* () {
          yield* sql`INSERT OR IGNORE INTO vibe_deploy_drains (project_id, started_at)
          VALUES (${projectId}, ${startedAt})`;
          const [row] = yield* readDeployDrain(projectId);
          if (!row) return yield* Effect.die("The pre-install drain was not saved.");
          return row;
        }).pipe(Effect.mapError(mapStoreError("VibeStore.openDeployDrain"))),
      getDeployDrain: (projectId) =>
        readDeployDrain(projectId).pipe(
          Effect.map((rows) => Option.fromNullishOr(rows[0])),
          Effect.mapError(mapStoreError("VibeStore.getDeployDrain")),
        ),
      updateDeployDrain: (projectId, releaseId, drain) =>
        sql`UPDATE vibe_deploy_drains SET release_id = ${releaseId}, drain_json = ${encodeDeployDrain(drain)}
        WHERE project_id = ${projectId}`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.updateDeployDrain")),
        ),
      restartImpact: (nowMs, liveTaskThreadIds) =>
        collectRestartImpact(sql, nowMs, liveTaskThreadIds).pipe(
          Effect.mapError(mapStoreError("VibeStore.restartImpact")),
        ),
      otherWaitingDeployDrains: (projectId, now) =>
        sql<{ readonly drain: string }>`SELECT drain_json AS drain FROM vibe_deploy_drains
        WHERE project_id <> ${projectId} AND json_valid(drain_json)
          AND json_extract(drain_json, '$.state') = 'waiting'
          AND json_extract(drain_json, '$.until') > ${now}
        ORDER BY json_extract(drain_json, '$.until') DESC LIMIT 32`.pipe(
          Effect.map((rows) => rows.flatMap((row) => deployDrainOrNull(row.drain) ?? [])),
          Effect.mapError(mapStoreError("VibeStore.otherWaitingDeployDrains")),
        ),
      clearDeployDrain: (projectId) =>
        sql`DELETE FROM vibe_deploy_drains WHERE project_id = ${projectId}`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.clearDeployDrain")),
        ),
      pruneDeployDrains: () =>
        sql`DELETE FROM vibe_deploy_drains WHERE NOT EXISTS (
          SELECT 1 FROM vibe_releases AS release
          WHERE release.project_id = vibe_deploy_drains.project_id AND release.deploy_status = 'queued'
        )`.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.pruneDeployDrains"))),
      listDeviceResources: () =>
        sql<{
          readonly resourceKey: string;
          readonly name: string;
          readonly kind: "preset" | "custom";
          readonly presetId: "cpu" | "gpu" | "memory" | null;
          readonly mode: VibeHostResourceMode;
          readonly capacity: number;
        }>`
          SELECT
            resource_key AS "resourceKey",
            name,
            kind,
            preset_id AS "presetId",
            mode,
            capacity
          FROM vibe_device_resources
          ORDER BY
            CASE kind WHEN 'preset' THEN 0 ELSE 1 END ASC,
            CASE preset_id WHEN 'cpu' THEN 0 WHEN 'gpu' THEN 1 WHEN 'memory' THEN 2 ELSE 3 END ASC,
            LOWER(name) ASC
        `.pipe(
          Effect.map((rows): ReadonlyArray<VibeHostResourceConfig> => {
            const checked = normalizeVibeHostResources(
              rows.map((row) => {
                const presetId = row.presetId ?? inferVibeHostResourcePresetId(row.name);
                const mode: VibeHostResourceMode =
                  row.mode === "percentage" ? "percentage" : "count";
                return {
                  name: row.name,
                  mode,
                  capacity: Math.max(1, Number(row.capacity) || 1),
                  ...(presetId
                    ? { kind: "preset" as const, presetId }
                    : { kind: row.kind === "preset" ? ("custom" as const) : row.kind }),
                };
              }),
            );
            return checked.ok ? checked.resources : [];
          }),
          Effect.mapError(mapStoreError("VibeStore.listDeviceResources")),
        ),

      replaceDeviceResources: (resources, updatedAt) =>
        Effect.gen(function* () {
          const checked = normalizeVibeHostResources(resources);
          const normalized = checked.ok ? checked.resources : [];
          yield* sql`DELETE FROM vibe_device_resources`;
          for (const entry of normalized) {
            const key = vibeHostResourceKey(entry.name);
            const presetId = entry.presetId ?? inferVibeHostResourcePresetId(entry.name);
            const kind = presetId ? "preset" : (entry.kind ?? "custom");
            const mode = vibeHostResourceEffectiveMode(entry);
            yield* sql`
              INSERT INTO vibe_device_resources (
                resource_key, name, kind, preset_id, mode, capacity, updated_at
              ) VALUES (
                ${key}, ${entry.name}, ${kind}, ${presetId ?? null}, ${mode}, ${entry.capacity}, ${updatedAt}
              )
            `;
          }
          // Keep legacy per-board column mirrored so older snapshots/exports stay consistent.
          const encoded = yield* encodeUnknownJsonString(normalized).pipe(Effect.orDie);
          yield* sql`UPDATE vibe_boards SET host_resources_json = ${encoded}`;
          return normalized;
        }).pipe(Effect.mapError(mapStoreError("VibeStore.replaceDeviceResources"))),

      listResourceLeases: (resourceKey) =>
        (resourceKey === undefined
          ? sql<{
              readonly seq: number;
              readonly leaseId: string;
              readonly resourceKey: string;
              readonly resourceName: string;
              readonly projectId: string;
              readonly itemId: string;
              readonly threadId: string;
              readonly state: VibeResourceLeaseState;
              readonly origin: VibeResourceLeaseOrigin;
              readonly amount: number;
              readonly unit: VibeResourceUnit;
              readonly processToken: string | null;
              readonly holderEpoch: string | null;
              readonly processObserved: number;
              readonly requestedAt: string;
              readonly grantedAt: string | null;
            }>`
            SELECT
              seq,
              lease_id AS "leaseId",
              resource_key AS "resourceKey",
              resource_name AS "resourceName",
              project_id AS "projectId",
              item_id AS "itemId",
              thread_id AS "threadId",
              state,
              origin,
              amount,
              unit,
              process_token AS "processToken",
              holder_epoch AS "holderEpoch",
              process_observed AS "processObserved",
              requested_at AS "requestedAt",
              granted_at AS "grantedAt"
            FROM vibe_resource_leases
            ORDER BY seq ASC
          `
          : sql<{
              readonly seq: number;
              readonly leaseId: string;
              readonly resourceKey: string;
              readonly resourceName: string;
              readonly projectId: string;
              readonly itemId: string;
              readonly threadId: string;
              readonly state: VibeResourceLeaseState;
              readonly origin: VibeResourceLeaseOrigin;
              readonly amount: number;
              readonly unit: VibeResourceUnit;
              readonly processToken: string | null;
              readonly holderEpoch: string | null;
              readonly processObserved: number;
              readonly requestedAt: string;
              readonly grantedAt: string | null;
            }>`
            SELECT
              seq,
              lease_id AS "leaseId",
              resource_key AS "resourceKey",
              resource_name AS "resourceName",
              project_id AS "projectId",
              item_id AS "itemId",
              thread_id AS "threadId",
              state,
              origin,
              amount,
              unit,
              process_token AS "processToken",
              holder_epoch AS "holderEpoch",
              process_observed AS "processObserved",
              requested_at AS "requestedAt",
              granted_at AS "grantedAt"
            FROM vibe_resource_leases
            WHERE resource_key = ${resourceKey}
            ORDER BY seq ASC
          `
        ).pipe(
          Effect.map(
            (rows): ReadonlyArray<VibeResourceLeaseRow> =>
              rows.map((row) => ({
                seq: Number(row.seq),
                leaseId: VibeResourceLeaseId.make(row.leaseId),
                resourceKey: row.resourceKey,
                resourceName: row.resourceName as VibeHostResourceName,
                projectId: ProjectId.make(row.projectId),
                itemId: VibeItemId.make(row.itemId),
                threadId: ThreadId.make(row.threadId),
                state: row.state,
                origin: row.origin === "reserved" ? "reserved" : "on-demand",
                amount: Math.max(1, Number(row.amount) || 1),
                unit: row.unit === "percent" ? "percent" : "count",
                processToken: row.processToken,
                holderEpoch: row.holderEpoch,
                processObserved: row.processObserved !== 0,
                requestedAt: IsoDateTime.make(row.requestedAt),
                grantedAt: row.grantedAt ? IsoDateTime.make(row.grantedAt) : null,
              })),
          ),
          Effect.mapError(mapStoreError("VibeStore.listResourceLeases")),
        ),
      listItemResourceLeases: (itemId) =>
        sql<{
          readonly seq: number;
          readonly leaseId: string;
          readonly resourceKey: string;
          readonly resourceName: string;
          readonly projectId: string;
          readonly itemId: string;
          readonly threadId: string;
          readonly state: VibeResourceLeaseState;
          readonly origin: VibeResourceLeaseOrigin;
          readonly amount: number;
          readonly unit: VibeResourceUnit;
          readonly processToken: string | null;
          readonly holderEpoch: string | null;
          readonly processObserved: number;
          readonly requestedAt: string;
          readonly grantedAt: string | null;
        }>`
        SELECT
          seq,
          lease_id AS "leaseId",
          resource_key AS "resourceKey",
          resource_name AS "resourceName",
          project_id AS "projectId",
          item_id AS "itemId",
          thread_id AS "threadId",
          state,
          origin,
          amount,
          unit,
          process_token AS "processToken",
          holder_epoch AS "holderEpoch",
          process_observed AS "processObserved",
          requested_at AS "requestedAt",
          granted_at AS "grantedAt"
        FROM vibe_resource_leases
        WHERE item_id = ${itemId}
        ORDER BY seq ASC
      `.pipe(
          Effect.map(
            (rows): ReadonlyArray<VibeResourceLeaseRow> =>
              rows.map((row) => ({
                seq: Number(row.seq),
                leaseId: VibeResourceLeaseId.make(row.leaseId),
                resourceKey: row.resourceKey,
                resourceName: row.resourceName as VibeHostResourceName,
                projectId: ProjectId.make(row.projectId),
                itemId: VibeItemId.make(row.itemId),
                threadId: ThreadId.make(row.threadId),
                state: row.state,
                origin: row.origin === "reserved" ? "reserved" : "on-demand",
                amount: Math.max(1, Number(row.amount) || 1),
                unit: row.unit === "percent" ? "percent" : "count",
                processToken: row.processToken,
                holderEpoch: row.holderEpoch,
                processObserved: row.processObserved !== 0,
                requestedAt: IsoDateTime.make(row.requestedAt),
                grantedAt: row.grantedAt ? IsoDateTime.make(row.grantedAt) : null,
              })),
          ),
          Effect.mapError(mapStoreError("VibeStore.listItemResourceLeases")),
        ),
      getResourceLease: (leaseId) =>
        sql<{
          readonly seq: number;
          readonly leaseId: string;
          readonly resourceKey: string;
          readonly resourceName: string;
          readonly projectId: string;
          readonly itemId: string;
          readonly threadId: string;
          readonly state: VibeResourceLeaseState;
          readonly origin: VibeResourceLeaseOrigin;
          readonly amount: number;
          readonly unit: VibeResourceUnit;
          readonly processToken: string | null;
          readonly holderEpoch: string | null;
          readonly processObserved: number;
          readonly requestedAt: string;
          readonly grantedAt: string | null;
        }>`
        SELECT
          seq,
          lease_id AS "leaseId",
          resource_key AS "resourceKey",
          resource_name AS "resourceName",
          project_id AS "projectId",
          item_id AS "itemId",
          thread_id AS "threadId",
          state,
          origin,
          amount,
          unit,
          process_token AS "processToken",
          holder_epoch AS "holderEpoch",
          process_observed AS "processObserved",
          requested_at AS "requestedAt",
          granted_at AS "grantedAt"
        FROM vibe_resource_leases
        WHERE lease_id = ${leaseId}
        LIMIT 1
      `.pipe(
          Effect.map((rows) => {
            const row = rows[0];
            if (!row) return Option.none<VibeResourceLeaseRow>();
            return Option.some<VibeResourceLeaseRow>({
              seq: Number(row.seq),
              leaseId: VibeResourceLeaseId.make(row.leaseId),
              resourceKey: row.resourceKey,
              resourceName: row.resourceName as VibeHostResourceName,
              projectId: ProjectId.make(row.projectId),
              itemId: VibeItemId.make(row.itemId),
              threadId: ThreadId.make(row.threadId),
              state: row.state,
              origin: row.origin === "reserved" ? "reserved" : "on-demand",
              amount: Math.max(1, Number(row.amount) || 1),
              unit: row.unit === "percent" ? "percent" : "count",
              processToken: row.processToken,
              holderEpoch: row.holderEpoch,
              processObserved: row.processObserved !== 0,
              requestedAt: IsoDateTime.make(row.requestedAt),
              grantedAt: row.grantedAt ? IsoDateTime.make(row.grantedAt) : null,
            });
          }),
          Effect.mapError(mapStoreError("VibeStore.getResourceLease")),
        ),
      insertResourceLease: (input) =>
        sql<{ readonly seq: number }>`
        INSERT INTO vibe_resource_leases (
          lease_id, resource_key, resource_name, project_id, item_id, thread_id,
          state, origin, amount, unit, process_token, holder_epoch, process_observed, requested_at, granted_at
        ) VALUES (
          ${input.leaseId}, ${input.resourceKey}, ${input.resourceName},
          ${input.projectId}, ${input.itemId}, ${input.threadId},
          ${input.state}, ${input.origin}, ${Math.max(1, Math.trunc(input.amount))}, ${input.unit},
          ${input.processToken}, ${input.holderEpoch},
          ${input.processObserved ? 1 : 0}, ${input.requestedAt}, ${input.grantedAt}
        )
        RETURNING seq
      `.pipe(
          Effect.map(
            (rows): VibeResourceLeaseRow => ({
              ...input,
              amount: Math.max(1, Math.trunc(input.amount)),
              seq: Number(rows[0]?.seq ?? 0),
            }),
          ),
          Effect.mapError(mapStoreError("VibeStore.insertResourceLease")),
        ),
      updateResourceLease: (input) =>
        sql`
        UPDATE vibe_resource_leases
        SET thread_id = COALESCE(${input.threadId ?? null}, thread_id),
            state = ${input.state},
            origin = COALESCE(${input.origin ?? null}, origin),
            amount = COALESCE(${input.amount !== undefined ? Math.max(1, Math.trunc(input.amount)) : null}, amount),
            unit = COALESCE(${input.unit ?? null}, unit),
            process_token = ${input.processToken},
            holder_epoch = ${input.holderEpoch},
            process_observed = ${input.processObserved ? 1 : 0},
            granted_at = ${input.grantedAt}
        WHERE lease_id = ${input.leaseId}
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.updateResourceLease"))),
      deleteResourceLease: (leaseId) =>
        sql`DELETE FROM vibe_resource_leases WHERE lease_id = ${leaseId}`.pipe(
          Effect.asVoid,
          Effect.mapError(mapStoreError("VibeStore.deleteResourceLease")),
        ),
      deleteItemResourceLeases: (itemId, resourceKey) =>
        (resourceKey === undefined
          ? sql<{
              readonly seq: number;
              readonly leaseId: string;
              readonly resourceKey: string;
              readonly resourceName: string;
              readonly projectId: string;
              readonly itemId: string;
              readonly threadId: string;
              readonly state: VibeResourceLeaseState;
              readonly origin: VibeResourceLeaseOrigin;
              readonly amount: number;
              readonly unit: VibeResourceUnit;
              readonly processToken: string | null;
              readonly holderEpoch: string | null;
              readonly processObserved: number;
              readonly requestedAt: string;
              readonly grantedAt: string | null;
            }>`
            DELETE FROM vibe_resource_leases
            WHERE item_id = ${itemId}
            RETURNING
              seq,
              lease_id AS "leaseId",
              resource_key AS "resourceKey",
              resource_name AS "resourceName",
              project_id AS "projectId",
              item_id AS "itemId",
              thread_id AS "threadId",
              state,
              origin,
              amount,
              unit,
              process_token AS "processToken",
              holder_epoch AS "holderEpoch",
              process_observed AS "processObserved",
              requested_at AS "requestedAt",
              granted_at AS "grantedAt"
          `
          : sql<{
              readonly seq: number;
              readonly leaseId: string;
              readonly resourceKey: string;
              readonly resourceName: string;
              readonly projectId: string;
              readonly itemId: string;
              readonly threadId: string;
              readonly state: VibeResourceLeaseState;
              readonly origin: VibeResourceLeaseOrigin;
              readonly amount: number;
              readonly unit: VibeResourceUnit;
              readonly processToken: string | null;
              readonly holderEpoch: string | null;
              readonly processObserved: number;
              readonly requestedAt: string;
              readonly grantedAt: string | null;
            }>`
            DELETE FROM vibe_resource_leases
            WHERE item_id = ${itemId} AND resource_key = ${resourceKey}
            RETURNING
              seq,
              lease_id AS "leaseId",
              resource_key AS "resourceKey",
              resource_name AS "resourceName",
              project_id AS "projectId",
              item_id AS "itemId",
              thread_id AS "threadId",
              state,
              origin,
              amount,
              unit,
              process_token AS "processToken",
              holder_epoch AS "holderEpoch",
              process_observed AS "processObserved",
              requested_at AS "requestedAt",
              granted_at AS "grantedAt"
          `
        ).pipe(
          Effect.map(
            (rows): ReadonlyArray<VibeResourceLeaseRow> =>
              rows.map((row) => ({
                seq: Number(row.seq),
                leaseId: VibeResourceLeaseId.make(row.leaseId),
                resourceKey: row.resourceKey,
                resourceName: row.resourceName as VibeHostResourceName,
                projectId: ProjectId.make(row.projectId),
                itemId: VibeItemId.make(row.itemId),
                threadId: ThreadId.make(row.threadId),
                state: row.state,
                origin: row.origin === "reserved" ? "reserved" : "on-demand",
                amount: Math.max(1, Number(row.amount) || 1),
                unit: row.unit === "percent" ? "percent" : "count",
                processToken: row.processToken,
                holderEpoch: row.holderEpoch,
                processObserved: row.processObserved !== 0,
                requestedAt: IsoDateTime.make(row.requestedAt),
                grantedAt: row.grantedAt ? IsoDateTime.make(row.grantedAt) : null,
              })),
          ),
          Effect.mapError(mapStoreError("VibeStore.deleteItemResourceLeases")),
        ),
      listGrantedResourceWaiters: (projectId) =>
        sql<{
          readonly itemId: string;
          readonly leaseId: string;
          readonly resourceKey: string;
          readonly resourceName: string;
        }>`
        SELECT
          l.item_id AS "itemId",
          l.lease_id AS "leaseId",
          l.resource_key AS "resourceKey",
          l.resource_name AS "resourceName"
        FROM vibe_resource_leases AS l
        JOIN vibe_items AS i ON i.item_id = l.item_id
        WHERE l.project_id = ${projectId}
          AND l.state = 'granted'
          AND i.status = 'waiting-resource'
        ORDER BY
          ${sql.literal(placeInLine("i."))},
          COALESCE(l.granted_at, l.requested_at) ASC,
          l.seq ASC
      `.pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              itemId: VibeItemId.make(row.itemId),
              leaseId: VibeResourceLeaseId.make(row.leaseId),
              resourceKey: row.resourceKey,
              resourceName: row.resourceName as VibeHostResourceName,
            })),
          ),
          Effect.mapError(mapStoreError("VibeStore.listGrantedResourceWaiters")),
        ),
      findActiveProcessSession: (threadId, itemId) =>
        sql<{
          readonly token: string;
          readonly epoch: string;
          readonly threadId: string;
          readonly itemId: string | null;
          readonly snapshot: string;
          readonly stopping: number;
          readonly settled: number;
          readonly notice: string | null;
          readonly launcher: string | null;
        }>`
        SELECT
          token,
          epoch,
          thread_id AS "threadId",
          item_id AS "itemId",
          substr(snapshot, 1, 65536) AS snapshot,
          stopping,
          settled,
          notice,
          launcher
        FROM vibe_process_sessions
        WHERE item_id = ${itemId}
          AND thread_id = ${threadId}
          AND settled = 0
          AND stopping = 0
        ORDER BY CASE WHEN epoch = ${runtimeEpoch} THEN 0 ELSE 1 END ASC, rowid DESC
        LIMIT 1
      `.pipe(
          Effect.map((rows) => {
            const row = rows[0];
            if (!row) return Option.none<VibeProcessSessionInfo>();
            return Option.some<VibeProcessSessionInfo>({
              token: row.token,
              epoch: row.epoch,
              threadId: ThreadId.make(row.threadId),
              itemId: row.itemId ? VibeItemId.make(row.itemId) : null,
              snapshot: row.snapshot,
              stopping: row.stopping !== 0,
              settled: row.settled !== 0,
              notice: row.notice,
              launcher: row.launcher,
            });
          }),
          Effect.mapError(mapStoreError("VibeStore.findActiveProcessSession")),
        ),
      getProcessSessionByToken: (token) =>
        sql<{
          readonly token: string;
          readonly epoch: string;
          readonly threadId: string;
          readonly itemId: string | null;
          readonly snapshot: string;
          readonly stopping: number;
          readonly settled: number;
          readonly notice: string | null;
          readonly launcher: string | null;
        }>`
        SELECT
          token,
          epoch,
          thread_id AS "threadId",
          item_id AS "itemId",
          substr(snapshot, 1, 65536) AS snapshot,
          stopping,
          settled,
          notice,
          launcher
        FROM vibe_process_sessions
        WHERE token = ${token}
        LIMIT 1
      `.pipe(
          Effect.map((rows) => {
            const row = rows[0];
            if (!row) return Option.none<VibeProcessSessionInfo>();
            return Option.some<VibeProcessSessionInfo>({
              token: row.token,
              epoch: row.epoch,
              threadId: ThreadId.make(row.threadId),
              itemId: row.itemId ? VibeItemId.make(row.itemId) : null,
              snapshot: row.snapshot,
              stopping: row.stopping !== 0,
              settled: row.settled !== 0,
              notice: row.notice,
              launcher: row.launcher,
            });
          }),
          Effect.mapError(mapStoreError("VibeStore.getProcessSessionByToken")),
        ),
      hasUninspectedPreviousEpochLeaseSessions: () =>
        sql`
        SELECT 1
        FROM vibe_resource_leases AS l
        JOIN vibe_process_sessions AS p ON p.token = l.process_token
        WHERE l.state = 'held'
          AND p.settled = 0
          AND p.epoch <> ${runtimeEpoch}
          AND p.notice IS NULL
        LIMIT 1
      `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(mapStoreError("VibeStore.hasUninspectedPreviousEpochLeaseSessions")),
        ),
      listMergeWaits: (projectId) =>
        sql<MergeWaitDbRow>`
        SELECT ${sql.literal(MERGE_WAIT_COLUMNS)} FROM vibe_merge_waits
        WHERE ${projectId ?? null} IS NULL OR project_id = ${projectId ?? null}
        ORDER BY seq ASC
      `.pipe(
          Effect.map((rows) => rows.map(toMergeWaitRow)),
          Effect.mapError(mapStoreError("VibeStore.listMergeWaits")),
        ),
      getMergeWait: (itemId) =>
        sql<MergeWaitDbRow>`
        SELECT ${sql.literal(MERGE_WAIT_COLUMNS)} FROM vibe_merge_waits WHERE item_id = ${itemId}
      `.pipe(
          Effect.map((rows) => Option.map(Option.fromUndefinedOr(rows[0]), toMergeWaitRow)),
          Effect.mapError(mapStoreError("VibeStore.getMergeWait")),
        ),
      upsertMergeWait: ({ details, ...input }) =>
        sql<MergeWaitDbRow>`
        INSERT INTO vibe_merge_waits (
          project_id, item_id, target_item_id, target_item_title, reason, state, requested_at,
          kind, chat_thread_id, chat_environment_id, chat_computer, until_at, latest_at,
          set_by_json, criteria_json
        ) VALUES (
          ${input.projectId}, ${input.itemId}, ${input.targetItemId}, ${input.targetItemTitle},
          ${input.reason}, 'waiting', ${input.requestedAt},
          ${details?.kind ?? "item"}, ${details?.chat?.threadId ?? null},
          ${details?.chat?.environmentId ?? null}, ${details?.chat?.computer ?? null},
          ${details?.until ?? null}, ${details?.latestAt ?? null},
          ${details?.setBy ? JSON.stringify(details.setBy) : null},
          ${details?.criteria.length ? JSON.stringify(details.criteria) : null}
        )
        ON CONFLICT(item_id) DO UPDATE SET
          project_id = excluded.project_id,
          target_item_id = excluded.target_item_id,
          target_item_title = excluded.target_item_title,
          reason = excluded.reason,
          state = 'waiting',
          resolution = NULL,
          outcome = NULL,
          merged_commit = NULL,
          merged_branch = NULL,
          requested_at = excluded.requested_at,
          ready_at = NULL,
          kind = excluded.kind,
          chat_thread_id = excluded.chat_thread_id,
          chat_environment_id = excluded.chat_environment_id,
          chat_computer = excluded.chat_computer,
          until_at = excluded.until_at,
          latest_at = excluded.latest_at,
          set_by_json = excluded.set_by_json,
          criteria_json = excluded.criteria_json
        RETURNING ${sql.literal(MERGE_WAIT_COLUMNS)}
      `.pipe(
          Effect.flatMap((rows) =>
            rows[0]
              ? Effect.succeed(toMergeWaitRow(rows[0]))
              : Effect.fail(
                  toPersistenceSqlError("VibeStore.upsertMergeWait")(
                    new Error("Upsert did not return a merge wait row."),
                  ),
                ),
          ),
          Effect.mapError(mapStoreError("VibeStore.upsertMergeWait")),
        ),
      updateMergeWait: (input) =>
        sql`
        UPDATE vibe_merge_waits
        SET target_item_title = ${input.targetItemTitle},
            state = ${input.state},
            resolution = ${input.resolution},
            outcome = ${input.outcome ?? null},
            merged_commit = ${input.mergedCommit},
            merged_branch = ${input.mergedBranch},
            ready_at = ${input.readyAt}
        WHERE item_id = ${input.itemId}
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.updateMergeWait"))),
      deleteMergeWait: (itemId) =>
        sql<MergeWaitDbRow>`
        DELETE FROM vibe_merge_waits WHERE item_id = ${itemId}
        RETURNING ${sql.literal(MERGE_WAIT_COLUMNS)}
      `.pipe(
          Effect.map((rows) => Option.map(Option.fromUndefinedOr(rows[0]), toMergeWaitRow)),
          Effect.mapError(mapStoreError("VibeStore.deleteMergeWait")),
        ),
      listReadyMergeWaiters: (projectId) =>
        sql<MergeWaitDbRow>`
        SELECT w.* FROM (SELECT ${sql.literal(MERGE_WAIT_COLUMNS)} FROM vibe_merge_waits) AS w
        JOIN vibe_items AS i ON i.item_id = w."itemId"
        WHERE w."projectId" = ${projectId}
          AND w.state = 'ready'
          AND i.status = 'waiting-merge'
        ORDER BY
          ${sql.literal(goesFirstInLine("i."))},
          COALESCE(w."readyAt", w."requestedAt") ASC,
          w.seq ASC
      `.pipe(
          Effect.map((rows) => rows.map(toMergeWaitRow)),
          Effect.mapError(mapStoreError("VibeStore.listReadyMergeWaiters")),
        ),

      holdMessage: (message) =>
        sql`
        INSERT INTO vibe_held_messages (
          message_id, item_id, sender_thread_id, sender_title, text, waited_for, created_at
        ) VALUES (
          ${message.messageId}, ${message.itemId}, ${message.senderThreadId}, ${message.senderTitle},
          ${message.text}, ${message.waitedFor}, ${message.createdAt}
        )
        ON CONFLICT(message_id) DO NOTHING
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.holdMessage"))),
      getHeldMessage: (messageId) =>
        sql<HeldMessageDbRow>`
        SELECT ${sql.literal(HELD_MESSAGE_COLUMNS)} FROM vibe_held_messages AS held
        WHERE held.message_id = ${messageId}
      `.pipe(
          Effect.map((rows) => Option.map(Option.fromUndefinedOr(rows[0]), toHeldMessageRow)),
          Effect.mapError(mapStoreError("VibeStore.getHeldMessage")),
        ),
      listHeldMessages: (itemId) =>
        sql<HeldMessageDbRow>`
        SELECT ${sql.literal(HELD_MESSAGE_COLUMNS)} FROM vibe_held_messages AS held
        WHERE held.item_id = ${itemId}
        ORDER BY held.seq
      `.pipe(
          Effect.map((rows) => rows.map(toHeldMessageRow)),
          Effect.mapError(mapStoreError("VibeStore.listHeldMessages")),
        ),
      carryHeldMessages: ({ messageIds, carriedBy, threadId }) =>
        sql`
        UPDATE vibe_held_messages
        SET carried_by = ${carriedBy}, carried_thread_id = ${threadId}
        WHERE message_id IN (SELECT value FROM json_each(${JSON.stringify(messageIds)}))
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.carryHeldMessages"))),
      hasUnreadMessage: (threadId) =>
        threadHasWaitingUserDelivery(sql, threadId).pipe(
          Effect.mapError(mapStoreError("VibeStore.hasUnreadMessage")),
        ),

      insertAutoIntakeRun: (run) =>
        sql`
        INSERT INTO vibe_auto_intake_runs (
          intake_id,
          project_id,
          prompt,
          attachments_json,
          keep_worktree,
          required_resources_json,
          model_selection_json,
          thread_id,
          status,
          failure_kind,
          failure_message,
          routed_outcome,
          routed_item_id,
          routed_thread_id,
          attempt_count,
          created_at,
          updated_at,
          failed_at,
          dismissed_at
        ) VALUES (
          ${run.intakeId},
          ${run.projectId},
          ${run.prompt},
          ${JSON.stringify(run.attachments)},
          ${run.keepWorktree == null ? null : run.keepWorktree ? 1 : 0},
          ${JSON.stringify(run.requiredResources ?? [])},
          ${run.modelSelection ? JSON.stringify(run.modelSelection) : null},
          ${run.threadId},
          ${run.status},
          ${run.failureKind},
          ${run.errorSummary},
          ${run.routedOutcome},
          ${run.routedItemId},
          ${run.routedThreadId},
          ${run.attemptCount},
          ${run.createdAt},
          ${run.updatedAt},
          ${run.failedAt},
          ${run.dismissedAt}
        )
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.insertAutoIntakeRun"))),

      updateAutoIntakeRun: (run) =>
        sql`
        UPDATE vibe_auto_intake_runs
        SET
          prompt = ${run.prompt},
          attachments_json = ${JSON.stringify(run.attachments)},
          keep_worktree = ${run.keepWorktree == null ? null : run.keepWorktree ? 1 : 0},
          required_resources_json = ${JSON.stringify(run.requiredResources ?? [])},
          model_selection_json = ${run.modelSelection ? JSON.stringify(run.modelSelection) : null},
          thread_id = ${run.threadId},
          status = ${run.status},
          failure_kind = ${run.failureKind},
          failure_message = ${run.errorSummary},
          routed_outcome = ${run.routedOutcome},
          routed_item_id = ${run.routedItemId},
          routed_thread_id = ${run.routedThreadId},
          attempt_count = ${run.attemptCount},
          updated_at = ${run.updatedAt},
          failed_at = ${run.failedAt},
          dismissed_at = ${run.dismissedAt}
        WHERE intake_id = ${run.intakeId}
      `.pipe(Effect.asVoid, Effect.mapError(mapStoreError("VibeStore.updateAutoIntakeRun"))),

      getAutoIntakeRun: (intakeId) =>
        SqlSchema.findOneOption({
          Request: VibeAutoIntakeRunId,
          Result: AutoIntakeRunDbRow,
          execute: (id) => sql`
            SELECT ${sql.unsafe(AUTO_INTAKE_RUN_COLUMNS)}
            FROM vibe_auto_intake_runs
            WHERE intake_id = ${id}
            LIMIT 1
          `,
        })(intakeId).pipe(
          Effect.map(Option.map(toAutoIntakeRunRecord)),
          Effect.mapError(mapStoreError("VibeStore.getAutoIntakeRun")),
        ),

      getAutoIntakeRunByThreadId: (threadId) =>
        SqlSchema.findOneOption({
          Request: ThreadId,
          Result: AutoIntakeRunDbRow,
          execute: (id) => sql`
            SELECT ${sql.unsafe(AUTO_INTAKE_RUN_COLUMNS)}
            FROM vibe_auto_intake_runs
            WHERE thread_id = ${id}
            ORDER BY
              CASE status
                WHEN 'running' THEN 0
                WHEN 'succeeded' THEN 1
                WHEN 'cancelled' THEN 1
                WHEN 'failed' THEN 1
                WHEN 'dismissed' THEN 2
                WHEN 'queued' THEN 3
                ELSE 4
              END ASC,
              updated_at DESC,
              created_at DESC,
              intake_id DESC
            LIMIT 1
          `,
        })(threadId).pipe(
          Effect.map(Option.map(toAutoIntakeRunRecord)),
          Effect.mapError(mapStoreError("VibeStore.getAutoIntakeRunByThreadId")),
        ),

      cancelRunningAutoIntakeRunsByThread: ({ threadId, cancelledAt }) =>
        sql<{ projectId: string }>`
          UPDATE vibe_auto_intake_runs
          SET
            status = 'cancelled',
            failure_kind = NULL,
            failure_message = NULL,
            failed_at = NULL,
            dismissed_at = NULL,
            updated_at = ${cancelledAt}
          WHERE thread_id = ${threadId}
            AND status = 'running'
          RETURNING project_id AS "projectId"
        `.pipe(
          Effect.map((rows) => [...new Set(rows.map((row) => ProjectId.make(row.projectId)))]),
          Effect.mapError(mapStoreError("VibeStore.cancelRunningAutoIntakeRunsByThread")),
        ),

      userStoppedLatestAutoIntakeTurn: (threadId) =>
        sql<{ stopped: number }>`
          WITH latest_start AS (
            SELECT MAX(sequence) AS seq
            FROM orchestration_events
            WHERE aggregate_kind = 'thread'
              AND stream_id = ${threadId}
              AND event_type = 'thread.turn-start-requested'
          )
          SELECT EXISTS (
            SELECT 1
            FROM orchestration_events, latest_start
            WHERE latest_start.seq IS NOT NULL
              AND aggregate_kind = 'thread'
              AND stream_id = ${threadId}
              AND event_type IN ('thread.turn-interrupt-requested', 'thread.session-stop-requested')
              AND actor_kind = 'client'
              AND sequence > latest_start.seq
          ) AS "stopped"
        `.pipe(
          Effect.map((rows) => (rows[0]?.stopped ?? 0) !== 0),
          Effect.mapError(mapStoreError("VibeStore.userStoppedLatestAutoIntakeTurn")),
        ),

      listAutoIntakeRuns: (input) =>
        Effect.gen(function* () {
          const projectId = input?.projectId;
          const includeDismissed = input?.includeDismissed ?? false;
          const statuses = input?.statuses;
          const rows =
            projectId !== undefined
              ? yield* sql`
                  SELECT ${sql.unsafe(AUTO_INTAKE_RUN_COLUMNS)}
                  FROM vibe_auto_intake_runs
                  WHERE project_id = ${projectId}
                  ORDER BY COALESCE(failed_at, updated_at) DESC, created_at DESC, intake_id DESC
                `
              : yield* sql`
                  SELECT ${sql.unsafe(AUTO_INTAKE_RUN_COLUMNS)}
                  FROM vibe_auto_intake_runs
                  ORDER BY COALESCE(failed_at, updated_at) DESC, created_at DESC, intake_id DESC
                `;
          const decoded = yield* Effect.forEach(rows, (row) =>
            decodeAutoIntakeRunRow(row).pipe(
              Effect.map(toAutoIntakeRunRecord),
              Effect.mapError(toPersistenceDecodeError("VibeStore.listAutoIntakeRuns")),
            ),
          );
          const statusSet = statuses && statuses.length > 0 ? new Set(statuses) : null;
          return decoded.filter((entry) => {
            if (!includeDismissed && (entry.status === "dismissed" || entry.dismissedAt !== null)) {
              return false;
            }
            if (statusSet !== null && !statusSet.has(entry.status)) {
              return false;
            }
            return true;
          });
        }).pipe(Effect.mapError(mapStoreError("VibeStore.listAutoIntakeRuns"))),
    };
    return store;
  });

export const makeVibeStoreLayer = (options?: VibeStoreLayerOptions) =>
  Layer.effect(VibeStore, makeVibeStore(options));

export const VibeStoreLive = makeVibeStoreLayer();
