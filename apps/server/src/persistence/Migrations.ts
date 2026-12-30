/**
 * MigrationsLive - Migration runner with inline loader
 *
 * Uses Migrator.make with fromRecord to define migrations inline.
 * All migrations are statically imported - no dynamic file system loading.
 *
 * Migrations run automatically when the MigrationLayer is provided,
 * ensuring the database schema is always up-to-date before the application starts.
 */

import * as Migrator from "effect/unstable/sql/Migrator";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";

import Migration0078 from "./Migrations/078_WebPush.ts";
import Migration0079 from "./Migrations/079_ProposedPlanClosedAt.ts";
import Migration0080 from "./Migrations/080_ProposedPlanBackfillEvents.ts";
import Migration0081 from "./Migrations/081_ProjectionThreadBackgroundTasks.ts";
import Migration0082 from "./Migrations/082_ProjectionThreadStorage.ts";
import Migration0083 from "./Migrations/083_ProjectionThreadStorageCleanup.ts";
import Migration0084 from "./Migrations/084_DropRedundantIndexes.ts";
import Migration0085 from "./Migrations/085_VmAgentVoice.ts";
import Migration0086 from "./Migrations/086_VmAgentMessages.ts";
import Migration0087 from "./Migrations/087_Spark.ts";
import Migration0088 from "./Migrations/088_SparkCallSessions.ts";
import Migration0089 from "./Migrations/089_SparkMessageSummaries.ts";
import Migration0090 from "./Migrations/090_MessageReplyTo.ts";
import Migration0091 from "./Migrations/091_MessageErasures.ts";
import Migration0092 from "./Migrations/092_SpawnedChatWatches.ts";
import Migration0093 from "./Migrations/093_ProjectionThreadsPreviousTitles.ts";
import Migration0094 from "./Migrations/094_DeduplicateLegacyAntigravityTurnUsage.ts";
import Migration0095 from "./Migrations/095_ThreadArtifactRequests.ts";
import Migration0096 from "./Migrations/096_ActivityFullOutputs.ts";
import Migration0098 from "./Migrations/098_RemoteMessagesContacts.ts";
import Migration0099 from "./Migrations/099_RemoteMessagesAttachments.ts";
import Migration0100 from "./Migrations/100_RepairStringifiedModelOptions.ts";
import Migration0101 from "./Migrations/101_SearchAndEventIndexes.ts";
import Migration0102 from "./Migrations/102_ProjectionTurnsAssistantMessageIndex.ts";
import Migration0103 from "./Migrations/103_FileToolActivityPathIndex.ts";
import Migration0104 from "./Migrations/104_ProjectionTurnsAutomatedFlag.ts";
import Migration0105 from "./Migrations/105_OpenUserInputAndSparkTeamIndexes.ts";
import Migration0106 from "./Migrations/106_StreamingTriggerGuardsAndQueryIndexes.ts";
import Migration0107 from "./Migrations/107_VibeBoards.ts";
import Migration0108 from "./Migrations/108_VibeRoleModels.ts";
import Migration0109 from "./Migrations/109_VibeItemMetadataAndAttachments.ts";
import Migration0110 from "./Migrations/110_VibeReleases.ts";
import Migration0111 from "./Migrations/111_VibeTagStyles.ts";
import Migration0112 from "./Migrations/112_VibeReviewCommit.ts";
import Migration0113 from "./Migrations/113_VibeAutoDequeue.ts";
import Migration0114 from "./Migrations/114_VibeReleasePipeline.ts";
import Migration0115 from "./Migrations/115_VibeChatReuse.ts";
import Migration0116 from "./Migrations/116_VibeDeployStage.ts";
import Migration0117 from "./Migrations/117_VibeDeployFailureAcknowledgment.ts";
import Migration0118 from "./Migrations/118_VibeDeployAttemptHistory.ts";
import Migration0119 from "./Migrations/119_VibeDeployRecovery.ts";
import Migration0120 from "./Migrations/120_VibeRecoveryOutcomes.ts";
import Migration0121 from "./Migrations/121_VibeRepositorySelection.ts";
import Migration0122 from "./Migrations/122_VibeWorkspaceSettings.ts";
import Migration0123 from "./Migrations/123_VibeDeployApproval.ts";
import Migration0124 from "./Migrations/124_VibeDeploySupersededIndexes.ts";
import Migration0125 from "./Migrations/125_VibeReleaseApprovalAutoDefault.ts";
import Migration0126 from "./Migrations/126_VibeReviewerEditDecisions.ts";
import Migration0127 from "./Migrations/127_VibeAllowedTags.ts";
import Migration0128 from "./Migrations/128_VibeReviewAcceptCutoff.ts";
import Migration0129 from "./Migrations/129_VibeDeployAttemptOrder.ts";
import Migration0130 from "./Migrations/130_VibeDeletedWorktrees.ts";
import Migration0131 from "./Migrations/131_VibeWorktreeRetention.ts";
import Migration0135 from "./Migrations/135_VibeProcessSessions.ts";
import Migration0136 from "./Migrations/136_VibeProcessKeepOwnerQuestion.ts";
import Migration0137 from "./Migrations/137_VibePreInstallDrain.ts";
import Migration0138 from "./Migrations/138_VibeDeploySupersededBy.ts";
import Migration0139 from "./Migrations/139_VibeHostResourceLeases.ts";
import Migration0140 from "./Migrations/140_VibeMergeWaits.ts";
import Migration0141 from "./Migrations/141_VibeBoardSteering.ts";
import Migration0142 from "./Migrations/142_VibeItemSchedules.ts";
import Migration0143 from "./Migrations/143_VibeItemRoleModels.ts";
import Migration0144 from "./Migrations/144_VibeItemOwnerAcceptedFingerprint.ts";
import Migration0145 from "./Migrations/145_VibeFastMode.ts";
import Migration0146 from "./Migrations/146_VibeDeployAbandonment.ts";
import Migration0147 from "./Migrations/147_ProjectionThreadPendingWorkWaitingFor.ts";
import Migration0148 from "./Migrations/148_VibeMergeResolution.ts";
import Migration0150 from "./Migrations/150_NativeProviderSessions.ts";
import Migration0151 from "./Migrations/151_VibeAutoIntakeRuns.ts";
import Migration0152 from "./Migrations/152_VibeDeployReconciliation.ts";
import Migration0153 from "./Migrations/153_EventStoreRetentionIndexesAndCursor.ts";
import Migration0154 from "./Migrations/154_VibeAttentionResumeStatus.ts";
import Migration0155 from "./Migrations/155_VibeWorkerTelemetryAndInterruptRollup.ts";
import Migration0156 from "./Migrations/156_VibeDeviceResources.ts";
import Migration0157 from "./Migrations/157_VibeDeployEta.ts";
import Migration0158 from "./Migrations/158_VibeResourceLeaseOrigin.ts";
import Migration0159 from "./Migrations/159_VibeResourceModesAndEstimates.ts";
import Migration0162 from "./Migrations/162_VibeDeployReservations.ts";
import Migration0163 from "./Migrations/163_ScheduledSideChatRetention.ts";
import Migration0164 from "./Migrations/164_VibeBoardSnooze.ts";
import Migration0165 from "./Migrations/165_VibeItemDecisions.ts";
import Migration0166 from "./Migrations/166_VibeProjectWorktrees.ts";
import Migration0167 from "./Migrations/167_ThreadWorkSlotWait.ts";
import Migration0168 from "./Migrations/168_VibeResumeReview.ts";
import Migration0169 from "./Migrations/169_VibeItemReset.ts";
import Migration0170 from "./Migrations/170_SharedConversationCheckpointImages.ts";
import Migration0171 from "./Migrations/171_VibeBackupWorktrees.ts";
import Migration0172 from "./Migrations/172_VibeReviewOpenQuestion.ts";
import Migration0173 from "./Migrations/173_VibeAutoDequeueResumesAt.ts";
import Migration0174 from "./Migrations/174_VibeRestartCut.ts";
import Migration0175 from "./Migrations/175_BackgroundTaskProcesses.ts";
import Migration0176 from "./Migrations/176_VibeMergeAfter.ts";
import Migration0177 from "./Migrations/177_VibeMergeGroups.ts";
import Migration0178 from "./Migrations/178_VibePriorityResourceAllocation.ts";
import Migration0179 from "./Migrations/179_VibeLineNumberedCriteria.ts";
import Migration0180 from "./Migrations/180_VibeWaits.ts";
import Migration0181 from "./Migrations/181_VibeDeployFailureRepaired.ts";
import Migration0182 from "./Migrations/182_VibeSkipReview.ts";
import Migration0183 from "./Migrations/183_VibePreemptedResume.ts";
import Migration0184 from "./Migrations/184_VibeReviewerResourceLeases.ts";
import Migration0185 from "./Migrations/185_VibeDeployPaused.ts";
import Migration0186 from "./Migrations/186_ParallelDelegationRuns.ts";
import Migration0187 from "./Migrations/187_VibeDeployCorrection.ts";
import Migration0188 from "./Migrations/188_VibeDeployCrashResume.ts";
import Migration0189 from "./Migrations/189_VibeItemReleaseModel.ts";
import Migration0190 from "./Migrations/190_VibeBuilderNudges.ts";
import Migration0161 from "./Migrations/161_VibeInspection.ts";
import Migration0160 from "./Migrations/160_SharedConversationCheckpoints.ts";
import Migration0149 from "./Migrations/149_VibeReleaseVersionSkip.ts";
import Migration0132 from "./Migrations/132_VibeReviewEvidence.ts";
import Migration0133 from "./Migrations/133_VibeDeployQueuePolicy.ts";
import Migration0134 from "./Migrations/134_VibeDuplicateReleases.ts";
import Migration0097 from "./Migrations/097_RemoteMessages.ts";

// Import all migrations statically
import Migration0001 from "./Migrations/001_OrchestrationEvents.ts";
import Migration0002 from "./Migrations/002_OrchestrationCommandReceipts.ts";
import Migration0003 from "./Migrations/003_CheckpointDiffBlobs.ts";
import Migration0004 from "./Migrations/004_ProviderSessionRuntime.ts";
import Migration0005 from "./Migrations/005_Projections.ts";
import Migration0006 from "./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts";
import Migration0007 from "./Migrations/007_ProjectionThreadMessageAttachments.ts";
import Migration0008 from "./Migrations/008_ProjectionThreadActivitySequence.ts";
import Migration0009 from "./Migrations/009_ProviderSessionRuntimeMode.ts";
import Migration0010 from "./Migrations/010_ProjectionThreadsRuntimeMode.ts";
import Migration0011 from "./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts";
import Migration0012 from "./Migrations/012_ProjectionThreadsInteractionMode.ts";
import Migration0013 from "./Migrations/013_ProjectionThreadProposedPlans.ts";
import Migration0014 from "./Migrations/014_ProjectionThreadProposedPlanImplementation.ts";
import Migration0015 from "./Migrations/015_ProjectionTurnsSourceProposedPlan.ts";
import Migration0016 from "./Migrations/016_CanonicalizeModelSelections.ts";
import Migration0017 from "./Migrations/017_ProjectionThreadsArchivedAt.ts";
import Migration0018 from "./Migrations/018_ProjectionThreadsArchivedAtIndex.ts";
import Migration0019 from "./Migrations/019_ProjectionSnapshotLookupIndexes.ts";
import Migration0020 from "./Migrations/020_AuthAccessManagement.ts";
import Migration0021 from "./Migrations/021_AuthSessionClientMetadata.ts";
import Migration0022 from "./Migrations/022_AuthSessionLastConnectedAt.ts";
import Migration0023 from "./Migrations/023_ProjectionThreadShellSummary.ts";
import Migration0024 from "./Migrations/024_BackfillProjectionThreadShellSummary.ts";
import Migration0025 from "./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts";
import Migration0026 from "./Migrations/026_CanonicalizeModelSelectionOptions.ts";
import Migration0027 from "./Migrations/027_ProviderSessionRuntimeInstanceId.ts";
import Migration0028 from "./Migrations/028_ProjectionThreadSessionInstanceId.ts";
import Migration0029 from "./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts";
import Migration0030 from "./Migrations/030_ProjectionThreadShellArchiveIndexes.ts";
import Migration0031 from "./Migrations/031_AuthAuthorizationScopes.ts";
import Migration0032 from "./Migrations/032_AuthPairingProofKeyThumbprint.ts";
import Migration0033 from "./Migrations/033_ProjectionThreadsSettled.ts";
import Migration0034 from "./Migrations/034_ProjectionThreadsSnoozed.ts";
import Migration0035 from "./Migrations/035_ProjectionThreadMessageInputOrigin.ts";
import Migration0036 from "./Migrations/036_ProjectionThreadActivityKindIndex.ts";
import Migration0037 from "./Migrations/037_ThreadHistoryQueryIndexes.ts";
import Migration0038 from "./Migrations/038_ProjectionThreadsSideChat.ts";
import Migration0039 from "./Migrations/039_RestorePromotedSideChats.ts";
import Migration0040 from "./Migrations/040_RepairProjectionLatestTurn.ts";
import Migration0041 from "./Migrations/041_ThreadWorkObligations.ts";
import Migration0042 from "./Migrations/042_HardenThreadWorkObligations.ts";
import Migration0043 from "./Migrations/043_SeedThreadWorkProjector.ts";
import Migration0044 from "./Migrations/044_ProjectionThreadSessionFailureKind.ts";
import Migration0045 from "./Migrations/045_ProjectionThreadsPendingWork.ts";
import Migration0046 from "./Migrations/046_ProjectionThreadMessageVoiceTranscript.ts";
import Migration0047 from "./Migrations/047_ClearLeftoverActionableProposedPlans.ts";
import Migration0048 from "./Migrations/048_VmAgents.ts";
import Migration0049 from "./Migrations/049_VmAgentThread.ts";
import Migration0050 from "./Migrations/050_StartupRecoveryIndexes.ts";
import Migration0051 from "./Migrations/051_VmAgentWorkspaces.ts";
import Migration0052 from "./Migrations/052_BackfillStandardVmScope.ts";
import Migration0053 from "./Migrations/053_VmAgentCollaboration.ts";
import Migration0054 from "./Migrations/054_ThreadArtifacts.ts";
import Migration0055 from "./Migrations/055_RetireUnschedulableOneTimeTasks.ts";
import Migration0056 from "./Migrations/056_VmAgentBlockers.ts";
import Migration0057 from "./Migrations/057_RetireVmComputers.ts";
import Migration0058 from "./Migrations/058_PreviewSessions.ts";
import Migration0059 from "./Migrations/059_VmAgentNotificationArchive.ts";
import Migration0060 from "./Migrations/060_ThreadAgentProvenance.ts";
import Migration0061 from "./Migrations/061_ProjectionPendingTurnQueue.ts";
import Migration0062 from "./Migrations/062_BrowserTabCleanupState.ts";
import Migration0063 from "./Migrations/063_PurgeDeletedThreadData.ts";
import Migration0064 from "./Migrations/064_RemoveBlockerNotifications.ts";
import Migration0065 from "./Migrations/065_RepairAutomationPreviewViewports.ts";
import Migration0066 from "./Migrations/066_RepairProjectionPendingUserInput.ts";
import Migration0067 from "./Migrations/067_VmAgentTaskAutoApproval.ts";
import Migration0068 from "./Migrations/068_ActivityPayloadCompactionState.ts";
import Migration0069 from "./Migrations/069_ResetActivityPayloadCompaction.ts";
import Migration0070 from "./Migrations/070_ResetCompactionForAggregatedOutput.ts";
import Migration0071 from "./Migrations/071_ProjectionActivityTurnIndex.ts";
import Migration0072 from "./Migrations/072_TurnStartMessageIndex.ts";
import Migration0073 from "./Migrations/073_VmAgentIcon.ts";
import Migration0074 from "./Migrations/074_TurnRecoveryLookupIndexes.ts";
import Migration0076 from "./Migrations/076_MessageSender.ts";
import Migration0077 from "./Migrations/077_VmAgentAvatarColor.ts";
import Migration0075 from "./Migrations/075_RepairRenewedNearbyAgentGrants.ts";

/**
 * Migration loader with all migrations defined inline.
 *
 * Key format: "{id}_{name}" where:
 * - id: numeric migration ID (determines execution order)
 * - name: descriptive name for the migration
 *
 * Uses Migrator.fromRecord which parses the key format and
 * returns migrations sorted by ID.
 */
export const migrationEntries = [
  [1, "OrchestrationEvents", Migration0001],
  [2, "OrchestrationCommandReceipts", Migration0002],
  [3, "CheckpointDiffBlobs", Migration0003],
  [4, "ProviderSessionRuntime", Migration0004],
  [5, "Projections", Migration0005],
  [6, "ProjectionThreadSessionRuntimeModeColumns", Migration0006],
  [7, "ProjectionThreadMessageAttachments", Migration0007],
  [8, "ProjectionThreadActivitySequence", Migration0008],
  [9, "ProviderSessionRuntimeMode", Migration0009],
  [10, "ProjectionThreadsRuntimeMode", Migration0010],
  [11, "OrchestrationThreadCreatedRuntimeMode", Migration0011],
  [12, "ProjectionThreadsInteractionMode", Migration0012],
  [13, "ProjectionThreadProposedPlans", Migration0013],
  [14, "ProjectionThreadProposedPlanImplementation", Migration0014],
  [15, "ProjectionTurnsSourceProposedPlan", Migration0015],
  [16, "CanonicalizeModelSelections", Migration0016],
  [17, "ProjectionThreadsArchivedAt", Migration0017],
  [18, "ProjectionThreadsArchivedAtIndex", Migration0018],
  [19, "ProjectionSnapshotLookupIndexes", Migration0019],
  [20, "AuthAccessManagement", Migration0020],
  [21, "AuthSessionClientMetadata", Migration0021],
  [22, "AuthSessionLastConnectedAt", Migration0022],
  [23, "ProjectionThreadShellSummary", Migration0023],
  [24, "BackfillProjectionThreadShellSummary", Migration0024],
  [25, "CleanupInvalidProjectionPendingApprovals", Migration0025],
  [26, "CanonicalizeModelSelectionOptions", Migration0026],
  [27, "ProviderSessionRuntimeInstanceId", Migration0027],
  [28, "ProjectionThreadSessionInstanceId", Migration0028],
  [29, "ProjectionThreadDetailOrderingIndexes", Migration0029],
  [30, "ProjectionThreadShellArchiveIndexes", Migration0030],
  [31, "AuthAuthorizationScopes", Migration0031],
  [32, "AuthPairingProofKeyThumbprint", Migration0032],
  [33, "ProjectionThreadsSettled", Migration0033],
  [34, "ProjectionThreadsSnoozed", Migration0034],
  [35, "ProjectionThreadMessageInputOrigin", Migration0035],
  [36, "ProjectionThreadActivityKindIndex", Migration0036],
  [37, "ThreadHistoryQueryIndexes", Migration0037],
  [38, "ProjectionThreadsSideChat", Migration0038],
  [39, "RestorePromotedSideChats", Migration0039],
  [40, "RepairProjectionLatestTurn", Migration0040],
  [41, "ThreadWorkObligations", Migration0041],
  [42, "HardenThreadWorkObligations", Migration0042],
  [43, "SeedThreadWorkProjector", Migration0043],
  [44, "ProjectionThreadSessionFailureKind", Migration0044],
  [45, "ProjectionThreadsPendingWork", Migration0045],
  [46, "ProjectionThreadMessageVoiceTranscript", Migration0046],
  [47, "ClearLeftoverActionableProposedPlans", Migration0047],
  [48, "VmAgents", Migration0048],
  [49, "VmAgentThread", Migration0049],
  [50, "StartupRecoveryIndexes", Migration0050],
  [51, "VmAgentWorkspaces", Migration0051],
  [52, "BackfillStandardVmScope", Migration0052],
  [53, "VmAgentCollaboration", Migration0053],
  [54, "ThreadArtifacts", Migration0054],
  [55, "RetireUnschedulableOneTimeTasks", Migration0055],
  [56, "VmAgentBlockers", Migration0056],
  [57, "RetireVmComputers", Migration0057],
  [58, "PreviewSessions", Migration0058],
  [59, "VmAgentNotificationArchive", Migration0059],
  [60, "ThreadAgentProvenance", Migration0060],
  [61, "ProjectionPendingTurnQueue", Migration0061],
  [62, "BrowserTabCleanupState", Migration0062],
  [63, "PurgeDeletedThreadData", Migration0063],
  [64, "RemoveBlockerNotifications", Migration0064],
  [65, "RepairAutomationPreviewViewports", Migration0065],
  [66, "RepairProjectionPendingUserInput", Migration0066],
  [67, "VmAgentTaskAutoApproval", Migration0067],
  [68, "ActivityPayloadCompactionState", Migration0068],
  [69, "ResetActivityPayloadCompaction", Migration0069],
  [70, "ResetCompactionForAggregatedOutput", Migration0070],
  [71, "ProjectionActivityTurnIndex", Migration0071],
  [72, "TurnStartMessageIndex", Migration0072],
  [73, "VmAgentIcon", Migration0073],
  [74, "TurnRecoveryLookupIndexes", Migration0074],
  [76, "MessageSender", Migration0076],
  [75, "RepairRenewedNearbyAgentGrants", Migration0075],
  [77, "VmAgentAvatarColor", Migration0077],
  [78, "WebPush", Migration0078],
  [79, "ProposedPlanClosedAt", Migration0079],
  [80, "ProposedPlanBackfillEvents", Migration0080],
  [81, "ProjectionThreadBackgroundTasks", Migration0081],
  [82, "ProjectionThreadStorage", Migration0082],
  [83, "ProjectionThreadStorageCleanup", Migration0083],
  [84, "DropRedundantIndexes", Migration0084],
  [85, "VmAgentVoice", Migration0085],
  [86, "VmAgentMessages", Migration0086],
  [87, "Spark", Migration0087],
  [88, "SparkCallSessions", Migration0088],
  [89, "SparkMessageSummaries", Migration0089],
  [90, "MessageReplyTo", Migration0090],
  [91, "MessageErasures", Migration0091],
  [92, "SpawnedChatWatches", Migration0092],
  [93, "ProjectionThreadsPreviousTitles", Migration0093],
  [94, "DeduplicateLegacyAntigravityTurnUsage", Migration0094],
  [95, "ThreadArtifactRequests", Migration0095],
  [96, "ActivityFullOutputs", Migration0096],
  [97, "RemoteMessages", Migration0097],
  [98, "RemoteMessagesContacts", Migration0098],
  [99, "RemoteMessagesAttachments", Migration0099],
  [100, "RepairStringifiedModelOptions", Migration0100],
  [101, "SearchAndEventIndexes", Migration0101],
  [102, "ProjectionTurnsAssistantMessageIndex", Migration0102],
  [103, "FileToolActivityPathIndex", Migration0103],
  [104, "ProjectionTurnsAutomatedFlag", Migration0104],
  [105, "OpenUserInputAndSparkTeamIndexes", Migration0105],
  [106, "StreamingTriggerGuardsAndQueryIndexes", Migration0106],
  [107, "VibeBoards", Migration0107],
  [108, "VibeRoleModels", Migration0108],
  [109, "VibeItemMetadataAndAttachments", Migration0109],
  [110, "VibeReleases", Migration0110],
  [111, "VibeTagStyles", Migration0111],
  [112, "VibeReviewCommit", Migration0112],
  [113, "VibeAutoDequeue", Migration0113],
  [114, "VibeReleasePipeline", Migration0114],
  [115, "VibeChatReuse", Migration0115],
  [116, "VibeDeployStage", Migration0116],
  [117, "VibeDeployFailureAcknowledgment", Migration0117],
  [118, "VibeDeployAttemptHistory", Migration0118],
  [119, "VibeDeployRecovery", Migration0119],
  [120, "VibeRecoveryOutcomes", Migration0120],
  [121, "VibeRepositorySelection", Migration0121],
  [122, "VibeWorkspaceSettings", Migration0122],
  [123, "VibeDeployApproval", Migration0123],
  [124, "VibeDeploySupersededIndexes", Migration0124],
  [125, "VibeReleaseApprovalAutoDefault", Migration0125],
  [126, "VibeReviewerEditDecisions", Migration0126],
  [127, "VibeAllowedTags", Migration0127],
  [128, "VibeReviewAcceptCutoff", Migration0128],
  [129, "VibeDeployAttemptOrder", Migration0129],
  [130, "VibeDeletedWorktrees", Migration0130],
  [131, "VibeWorktreeRetention", Migration0131],
  [135, "VibeProcessSessions", Migration0135],
  [132, "VibeReviewEvidence", Migration0132],
  [133, "VibeDeployQueuePolicy", Migration0133],
  [134, "VibeDuplicateReleases", Migration0134],
  [136, "VibeProcessKeepOwnerQuestion", Migration0136],
  [137, "VibePreInstallDrain", Migration0137],
  [138, "VibeDeploySupersededBy", Migration0138],
  [139, "VibeHostResourceLeases", Migration0139],
  [140, "VibeMergeWaits", Migration0140],
  [141, "VibeBoardSteering", Migration0141],
  [142, "VibeItemSchedules", Migration0142],
  [143, "VibeItemRoleModels", Migration0143],
  [144, "VibeItemOwnerAcceptedFingerprint", Migration0144],
  [145, "VibeFastMode", Migration0145],
  [146, "VibeDeployAbandonment", Migration0146],
  [147, "ProjectionThreadPendingWorkWaitingFor", Migration0147],
  [148, "VibeMergeResolution", Migration0148],
  [149, "VibeReleaseVersionSkip", Migration0149],
  [150, "NativeProviderSessions", Migration0150],
  [151, "VibeAutoIntakeRuns", Migration0151],
  [152, "VibeDeployReconciliation", Migration0152],
  [153, "EventStoreRetentionIndexesAndCursor", Migration0153],
  [154, "VibeAttentionResumeStatus", Migration0154],
  [155, "VibeWorkerTelemetryAndInterruptRollup", Migration0155],
  [156, "VibeDeviceResources", Migration0156],
  [157, "VibeDeployEta", Migration0157],
  [158, "VibeResourceLeaseOrigin", Migration0158],
  [159, "VibeResourceModesAndEstimates", Migration0159],
  [160, "SharedConversationCheckpoints", Migration0160],
  [161, "VibeInspection", Migration0161],
  [162, "VibeDeployReservations", Migration0162],
  [163, "ScheduledSideChatRetention", Migration0163],
  [164, "VibeBoardSnooze", Migration0164],
  [165, "VibeItemDecisions", Migration0165],
  [166, "VibeProjectWorktrees", Migration0166],
  [167, "ThreadWorkSlotWait", Migration0167],
  [168, "VibeResumeReview", Migration0168],
  [169, "VibeItemReset", Migration0169],
  [170, "SharedConversationCheckpointImages", Migration0170],
  [171, "VibeBackupWorktrees", Migration0171],
  [172, "VibeReviewOpenQuestion", Migration0172],
  [173, "VibeAutoDequeueResumesAt", Migration0173],
  [174, "VibeRestartCut", Migration0174],
  [175, "BackgroundTaskProcesses", Migration0175],
  [176, "VibeMergeAfter", Migration0176],
  [177, "VibeMergeGroups", Migration0177],
  [178, "VibePriorityResourceAllocation", Migration0178],
  [179, "VibeLineNumberedCriteria", Migration0179],
  [180, "VibeWaits", Migration0180],
  [181, "VibeDeployFailureRepaired", Migration0181],
  [182, "VibeSkipReview", Migration0182],
  [183, "VibePreemptedResume", Migration0183],
  [184, "VibeReviewerResourceLeases", Migration0184],
  [185, "VibeDeployPaused", Migration0185],
  [186, "ParallelDelegationRuns", Migration0186],
  [187, "VibeDeployCorrection", Migration0187],
  [188, "VibeDeployCrashResume", Migration0188],
  [189, "VibeItemReleaseModel", Migration0189],
  [190, "VibeBuilderNudges", Migration0190],
] as const;

export const makeMigrationLoader = (throughId?: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries
        .filter(([id]) => throughId === undefined || id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

/**
 * Migrator run function - no schema dumping needed
 * Uses the base Migrator.make without platform dependencies
 */
const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

/**
 * Returns `true` when at least one migration in the requested range has not
 * yet been recorded in `effect_sql_migrations`.
 */
export const hasPendingMigrations = Effect.fn("hasPendingMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const expectedIds = migrationEntries
    .filter(([id]) => toMigrationInclusive === undefined || id <= toMigrationInclusive)
    .map(([id]) => id);
  if (expectedIds.length === 0) return false;

  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name
    FROM sqlite_master
    WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return true;

  const appliedRows = yield* sql<{ readonly migration_id: number }>`
    SELECT migration_id FROM effect_sql_migrations
  `;
  const applied = new Set(appliedRows.map((row) => Number(row.migration_id)));
  return expectedIds.some((id) => !applied.has(id));
});

/**
 * Run all pending migrations.
 *
 * Creates the migrations tracking table (effect_sql_migrations) if it doesn't exist,
 * then runs any migrations with ID greater than the latest recorded migration.
 *
 * Returns array of [id, name] tuples for migrations that were run.
 *
 * @returns Effect containing array of executed migrations
 */
export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const executedMigrations = yield* run({ loader: makeMigrationLoader(toMigrationInclusive) });
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log("Migrations ran successfully").pipe(Effect.annotateLogs({ migrations }));
  return executedMigrations;
});

/**
 * Layer that runs migrations when the layer is built.
 *
 * Use this to ensure migrations run before your application starts.
 * Migrations are run automatically - no separate script is needed.
 *
 * @example
 * ```typescript
 * import { MigrationsLive } from "@acme/db/Migrations"
 * import * as SqliteClient from "@acme/db/SqliteClient"
 *
 * // Migrations run automatically when SqliteClient is provided
 * const AppLayer = MigrationsLive.pipe(
 *   Layer.provideMerge(SqliteClient.layer({ filename: "database.sqlite" }))
 * )
 * ```
 */
export const MigrationsLive = Layer.effectDiscard(runMigrations());
