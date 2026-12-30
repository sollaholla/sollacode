import * as Schema from "effect/Schema";
import * as Rpc from "effect/unstable/rpc/Rpc";

import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  VibeAutoIntakeDismissInput,
  VibeAutoIntakeInput,
  VibeAutoIntakeResult,
  VibeAutoIntakeSteerInput,
  VibeAutoIntakeRetryInput,
  VibeAutoIntakeRetryResult,
  VibeBoardRef,
  VibeBoardSnapshot,
  VibeBoardSteerInput,
  VibeBoardSteerResult,
  VibeBoardStreamItem,
  VibeBoardSubscribeInput,
  VibeBoardUpdateInput,
  VibeCleanupStorageInput,
  VibeWorktreeRetentionInput,
  VibeClearDoneInput,
  VibeClearDoneResult,
  VibeDeployAttemptsInput,
  VibeDeployAttemptsPage,
  VibeError,
  VibeItem,
  VibeItemAcceptInput,
  VibeItemAttestInput,
  VibeItemAttestResult,
  DurableJobInput,
  DurableJobSnapshot,
  VibeItemDetailResult,
  VibeReviewerEditDecisionInput,
  VibeReviewerEditDiff,
  VibeReviewerEditRef,
  VibeItemCreateInput,
  VibeItemImagesInput,
  VibeItemImagesResult,
  VibeItemMoveInput,
  VibeItemDeleteInput,
  VibeItemResetPreview,
  VibeItemResetResult,
  VibeItemRef,
  VibeItemRetryInput,
  VibeItemSwitchPausedModelInput,
  VibeItemContinueAnywayInput,
  VibeItemMergeAnywayInput,
  VibeItemSetContainedInInput,
  VibeItemSetMergeAfterInput,
  VibeItemSetMergeGroupInput,
  VibeItemStartInput,
  VibeItemHoldDecisionInput,
  VibeItemHoldDecisionResult,
  VibeItemSteerInput,
  VibeItemSteerResult,
  VibeItemUpdateInput,
  VibeOverviewStreamItem,
  VibeReleaseAcknowledgeDeployFailureInput,
  VibeReleaseDeployInput,
  VibeReleaseHistoryEntry,
  VibeReleaseMarkDeployedInput,
  VibeResumePausedDeployInput,
  VibeStopPausedDeployInput,
  VibeReleasePreviewInput,
  VibeReleaseHistoryInput,
  VibeReleaseHistoryPage,
  VibeReleasePreviewResult,
  VibeReleaseRejectInput,
  VibeReleaseShipInput,
  VibeReleaseShipResult,
  VibeResourceLeaseRevokeInput,
  VibeStorageCleanupResult,
  VibeTagRenameInput,
} from "../vibe.ts";
import { WS_METHODS } from "./methods.ts";

const VibeRpcError = Schema.Union([VibeError, EnvironmentAuthorizationError]);

/** Every project's board summary: a full snapshot first, then one per change. */
export const WsVibeOverviewSubscribeRpc = Rpc.make(WS_METHODS.vibeOverviewSubscribe, {
  payload: Schema.Struct({}),
  success: VibeOverviewStreamItem,
  error: VibeRpcError,
  stream: true,
});

/** One project's board: a full snapshot first, then one per change. */
export const WsVibeBoardSubscribeRpc = Rpc.make(WS_METHODS.vibeBoardSubscribe, {
  payload: VibeBoardSubscribeInput,
  success: VibeBoardStreamItem,
  error: VibeRpcError,
  stream: true,
});

export const WsVibeBoardUpdateRpc = Rpc.make(WS_METHODS.vibeBoardUpdate, {
  payload: VibeBoardUpdateInput,
  success: VibeBoardSnapshot,
  error: VibeRpcError,
});

/** Launches a project-scoped board-level steering chat with `vibe_board` management capability. */
export const WsVibeBoardSteerRpc = Rpc.make(WS_METHODS.vibeBoardSteer, {
  payload: VibeBoardSteerInput,
  success: VibeBoardSteerResult,
  error: VibeRpcError,
});

export const WsVibeItemCreateRpc = Rpc.make(WS_METHODS.vibeItemCreate, {
  payload: VibeItemCreateInput,
  success: VibeItem,
  error: VibeRpcError,
});

export const WsVibeItemUpdateRpc = Rpc.make(WS_METHODS.vibeItemUpdate, {
  payload: VibeItemUpdateInput,
  success: VibeItem,
  error: VibeRpcError,
});

export const WsVibeItemMoveRpc = Rpc.make(WS_METHODS.vibeItemMove, {
  payload: VibeItemMoveInput,
  success: VibeItem,
  error: VibeRpcError,
});

export const WsVibeItemDeleteRpc = Rpc.make(WS_METHODS.vibeItemDelete, {
  payload: VibeItemDeleteInput,
  error: VibeRpcError,
});

/** Reads what `vibe.item.reset` would remove. Changes nothing. */
export const WsVibeItemResetPreviewRpc = Rpc.make(WS_METHODS.vibeItemResetPreview, {
  payload: VibeItemRef,
  success: VibeItemResetPreview,
  error: VibeRpcError,
});

/**
 * Removes a queued item's worktree and branch and gives the item a new chat, so it
 * starts over from the current target branch. Unmerged commits and uncommitted files
 * are deleted for good with no hidden Git backup.
 */
export const WsVibeItemResetRpc = Rpc.make(WS_METHODS.vibeItemReset, {
  payload: VibeItemRef,
  success: VibeItemResetResult,
  error: VibeRpcError,
});

/**
 * Stops a merging item's merge before it lands and returns it to Needs you,
 * where Retry merge resumes the same owner-approved merge. Nothing on the
 * target branch changes; a merge that already landed still finishes.
 */
export const WsVibeItemCancelMergeRpc = Rpc.make(WS_METHODS.vibeItemCancelMerge, {
  payload: VibeItemRef,
  success: VibeItem,
  error: VibeRpcError,
});

/**
 * Holds a ticket's merge until other tickets land, until a time, or until it is
 * released. Its build and review carry on; a running release check stops.
 */
export const WsVibeItemSetMergeAfterRpc = Rpc.make(WS_METHODS.vibeItemSetMergeAfter, {
  payload: VibeItemSetMergeAfterInput,
  success: VibeItem,
  error: VibeRpcError,
});

/** Ends a merge hold now, as if its condition had been met. */
export const WsVibeItemLiftMergeAfterRpc = Rpc.make(WS_METHODS.vibeItemLiftMergeAfter, {
  payload: VibeItemRef,
  success: VibeItem,
  error: VibeRpcError,
});

/**
 * Marks a ticket's work as contained in another ticket, or takes the mark off. A marked ticket
 * waits, and closes by itself once the other one lands with all its commits.
 */
export const WsVibeItemSetContainedInRpc = Rpc.make(WS_METHODS.vibeItemSetContainedIn, {
  payload: VibeItemSetContainedInInput,
  success: VibeItem,
  error: VibeRpcError,
});

/**
 * Makes tickets merge together: checked as one combined state, landing in one step or not at
 * all. Replaces the group the ticket is already in.
 */
export const WsVibeItemSetMergeGroupRpc = Rpc.make(WS_METHODS.vibeItemSetMergeGroup, {
  payload: VibeItemSetMergeGroupInput,
  success: VibeItem,
  error: VibeRpcError,
});

/** Undoes a ticket's merge group, so each of its tickets merges on its own again. */
export const WsVibeItemClearMergeGroupRpc = Rpc.make(WS_METHODS.vibeItemClearMergeGroup, {
  payload: VibeItemRef,
  success: VibeItem,
  error: VibeRpcError,
});

/** Ends a merge hold, approves the release and starts the normal merge, all in one step. */
export const WsVibeItemMergeAnywayRpc = Rpc.make(WS_METHODS.vibeItemMergeAnyway, {
  payload: VibeItemMergeAnywayInput,
  success: VibeItem,
  error: VibeRpcError,
});

/** Ends a ticket's wait and records the checks it blocked as waived by the owner. */
export const WsVibeItemContinueAnywayRpc = Rpc.make(WS_METHODS.vibeItemContinueAnyway, {
  payload: VibeItemContinueAnywayInput,
  success: VibeItem,
  error: VibeRpcError,
});

export const WsVibeReviewerEditDiffRpc = Rpc.make(WS_METHODS.vibeReviewerEditDiff, {
  payload: VibeReviewerEditRef,
  success: VibeReviewerEditDiff,
  error: VibeRpcError,
});

export const WsVibeReviewerEditDecisionRpc = Rpc.make(WS_METHODS.vibeReviewerEditDecision, {
  payload: VibeReviewerEditDecisionInput,
  success: VibeItem,
  error: VibeRpcError,
});

/**
 * Puts a needs-you item at the front of the queue, to pick up where it stopped
 * in its own chat and worktree. A passed item whose merge was blocked retries
 * the merge instead.
 */
export const WsVibeItemRetryRpc = Rpc.make(WS_METHODS.vibeItemRetry, {
  payload: VibeItemRetryInput,
  success: VibeItem,
  error: VibeRpcError,
});

/** Puts a ticket whose chat ran out of usage on another account or model, and resumes it. */
export const WsVibeItemSwitchPausedModelRpc = Rpc.make(WS_METHODS.vibeItemSwitchPausedModel, {
  payload: VibeItemSwitchPausedModelInput,
  success: VibeItem,
  error: VibeRpcError,
});

/** Puts a needs-you item at the end of the queue; it picks up in its own chat and worktree. */
export const WsVibeItemRequeueRpc = Rpc.make(WS_METHODS.vibeItemRequeue, {
  payload: VibeItemRef,
  success: VibeItem,
  error: VibeRpcError,
});

/** Accepts the item's current work as-is regardless of target grade, moving it to Done or Release. */
export const WsVibeItemAcceptRpc = Rpc.make(WS_METHODS.vibeItemAccept, {
  payload: VibeItemAcceptInput,
  success: VibeItem,
  error: VibeRpcError,
});

/**
 * The owner attests one `[owner]` acceptance criterion with a note on what they
 * ran and saw. Once every owner criterion is attested for the reviewed commit,
 * the item continues from its passed review.
 */
export const WsVibeItemAttestRpc = Rpc.make(WS_METHODS.vibeItemAttest, {
  payload: VibeItemAttestInput,
  success: VibeItemAttestResult,
  error: VibeRpcError,
});

/** Manually starts a queued item immediately (optionally swapping out an active item). */
export const WsVibeItemStartRpc = Rpc.make(WS_METHODS.vibeItemStart, {
  payload: VibeItemStartInput,
  success: VibeItem,
  error: VibeRpcError,
});

/** Owner decision on a deploy-recovery board hold: escalate, cancel, veto or reinstate. */
export const WsVibeItemHoldDecisionRpc = Rpc.make(WS_METHODS.vibeItemHoldDecision, {
  payload: VibeItemHoldDecisionInput,
  success: VibeItemHoldDecisionResult,
  error: VibeRpcError,
});

/** Sends a steering instruction directly to an item's worker thread, or saves it for when a queued item starts. */
export const WsVibeItemSteerRpc = Rpc.make(WS_METHODS.vibeItemSteer, {
  payload: VibeItemSteerInput,
  success: VibeItemSteerResult,
  error: VibeRpcError,
});

/** The newest images the item's worker and reviewer chats produced, newest first. */
export const WsVibeItemImagesRpc = Rpc.make(WS_METHODS.vibeItemImages, {
  payload: VibeItemImagesInput,
  success: VibeItemImagesResult,
  error: VibeRpcError,
});

export const WsVibeItemImagesSubscribeRpc = Rpc.make(WS_METHODS.vibeItemImagesSubscribe, {
  payload: VibeItemImagesInput,
  success: VibeItemImagesResult,
  error: VibeRpcError,
  stream: true,
});

export const WsVibeDurableJobsRpc = Rpc.make(WS_METHODS.vibeDurableJobs, {
  payload: DurableJobInput,
  success: DurableJobSnapshot,
  error: VibeRpcError,
});

/** Full detail (notes and review findings) for one Vibe item. */
export const WsVibeItemDetailRpc = Rpc.make(WS_METHODS.vibeItemDetail, {
  payload: VibeItemRef,
  success: VibeItemDetailResult,
  error: VibeRpcError,
});

/** Deletes finished Done items from a board to free board capacity and storage. */
export const WsVibeClearDoneRpc = Rpc.make(WS_METHODS.vibeClearDone, {
  payload: VibeClearDoneInput,
  success: VibeClearDoneResult,
  error: VibeRpcError,
});

export const WsVibeSetWorktreeRetentionRpc = Rpc.make(WS_METHODS.vibeSetWorktreeRetention, {
  payload: VibeWorktreeRetentionInput,
  success: Schema.Void,
  error: VibeRpcError,
});

/** Cleans up kept and orphaned Vibe worktrees/branches for a project safely. */
export const WsVibeCleanupStorageRpc = Rpc.make(WS_METHODS.vibeCleanupStorage, {
  payload: VibeCleanupStorageInput,
  success: VibeStorageCleanupResult,
  error: VibeRpcError,
});

/** Launches an autonomous intake chat to triage a freeform request + media into the Vibe board. */
export const WsVibeAutoIntakeRpc = Rpc.make(WS_METHODS.vibeAutoIntake, {
  payload: VibeAutoIntakeInput,
  success: VibeAutoIntakeResult,
  error: VibeRpcError,
});

export const WsVibeAutoIntakeSteerRpc = Rpc.make(WS_METHODS.vibeAutoIntakeSteer, {
  payload: VibeAutoIntakeSteerInput,
  success: Schema.Void,
  error: VibeRpcError,
});

/** Retries or reconciles a failed Auto intake run without creating duplicate items. */
export const WsVibeAutoIntakeRetryRpc = Rpc.make(WS_METHODS.vibeAutoIntakeRetry, {
  payload: VibeAutoIntakeRetryInput,
  success: VibeAutoIntakeRetryResult,
  error: VibeRpcError,
});

/** Dismisses a failed Auto intake run so its stale error stays cleared across reloads. */
export const WsVibeAutoIntakeDismissRpc = Rpc.make(WS_METHODS.vibeAutoIntakeDismiss, {
  payload: VibeAutoIntakeDismissInput,
  success: Schema.Void,
  error: VibeRpcError,
});

/** Renames a custom tag across all items on a board and optionally updates its color. */
export const WsVibeTagRenameRpc = Rpc.make(WS_METHODS.vibeTagRename, {
  payload: VibeTagRenameInput,
  success: VibeBoardSnapshot,
  error: VibeRpcError,
});

export const WsVibeRepositorySuggestionsRpc = Rpc.make(WS_METHODS.vibeRepositorySuggestions, {
  payload: VibeBoardRef,
  success: Schema.Array(Schema.String),
  error: VibeRpcError,
});

/** Inspects staged and shipping worktree changes, repository selection, and recent releases. */
export const WsVibeReleasePreviewRpc = Rpc.make(WS_METHODS.vibeReleasePreview, {
  payload: VibeReleasePreviewInput,
  success: VibeReleasePreviewResult,
  error: VibeRpcError,
});

/** Approves and ships staged worktree items into the base branch with automatic conflict resolution. */
export const WsVibeReleaseShipRpc = Rpc.make(WS_METHODS.vibeReleaseShip, {
  payload: VibeReleaseShipInput,
  success: VibeReleaseShipResult,
  error: VibeRpcError,
});

/** Sends a staged release item back to the Builder with revision feedback. */
export const WsVibeReleaseRejectRpc = Rpc.make(WS_METHODS.vibeReleaseReject, {
  payload: VibeReleaseRejectInput,
  success: VibeItem,
  error: VibeRpcError,
});

export const WsVibeReleaseHistorySubscribeRpc = Rpc.make(WS_METHODS.vibeReleaseHistorySubscribe, {
  payload: VibeReleaseHistoryInput,
  success: VibeReleaseHistoryPage,
  error: VibeRpcError,
  stream: true,
});

export const WsVibeReleaseDeployAttemptsRpc = Rpc.make(WS_METHODS.vibeReleaseDeployAttempts, {
  payload: VibeDeployAttemptsInput,
  success: VibeDeployAttemptsPage,
  error: VibeRpcError,
});

/** Starts a workspace deployment or triggers or retries deployment for a shipped release. */
export const WsVibeReleaseDeployRpc = Rpc.make(WS_METHODS.vibeReleaseDeploy, {
  payload: VibeReleaseDeployInput,
  success: VibeReleaseHistoryEntry,
  error: VibeRpcError,
});

/** Confirms that unconfirmed interrupted chats have been checked and releases the interrupt hold. */
export const WsVibeClearInterruptHoldRpc = Rpc.make(WS_METHODS.vibeClearInterruptHold, {
  payload: VibeBoardRef,
  success: Schema.Void,
  error: VibeRpcError,
});

export const WsVibeReleaseAcknowledgeDeployFailureRpc = Rpc.make(
  WS_METHODS.vibeReleaseAcknowledgeDeployFailure,
  {
    payload: VibeReleaseAcknowledgeDeployFailureInput,
    success: VibeReleaseHistoryEntry,
    error: VibeRpcError,
  },
);

/** Records a deploy that was marked failed as deployed. Nothing is deployed. */
export const WsVibeReleaseMarkDeployedRpc = Rpc.make(WS_METHODS.vibeReleaseMarkDeployed, {
  payload: VibeReleaseMarkDeployedInput,
  success: VibeReleaseHistoryEntry,
  error: VibeRpcError,
});

/** Explicitly requests resuming a paused Deploy Agent in its existing chat. */
export const WsVibeReleaseResumeDeployRpc = Rpc.make(WS_METHODS.vibeReleaseResumeDeploy, {
  payload: VibeResumePausedDeployInput,
  success: VibeReleaseHistoryEntry,
  error: VibeRpcError,
});

/** Deliberately abandons or marks failed a paused Deploy Agent run. */
export const WsVibeReleaseStopPausedDeployRpc = Rpc.make(WS_METHODS.vibeReleaseStopPausedDeploy, {
  payload: VibeStopPausedDeployInput,
  success: VibeReleaseHistoryEntry,
  error: VibeRpcError,
});

/** Revokes a held or waiting host resource lease and promotes the next FIFO waiter. */
export const WsVibeResourceLeaseRevokeRpc = Rpc.make(WS_METHODS.vibeResourceLeaseRevoke, {
  payload: VibeResourceLeaseRevokeInput,
  success: VibeBoardSnapshot,
  error: VibeRpcError,
});

/** Clears an item's merge wait so it resumes work on the next free slot ahead of queued items. */
export const WsVibeItemClearMergeWaitRpc = Rpc.make(WS_METHODS.vibeItemClearMergeWait, {
  payload: VibeItemRef,
  success: VibeItem,
  error: VibeRpcError,
});
