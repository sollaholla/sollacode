import { type VibeBoardSubscribeInput, WS_METHODS } from "@t3tools/contracts";
import { createVibeBoardReceiver } from "@t3tools/shared/vibeBoardPatches";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Atom } from "effect/unstable/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribeDynamic } from "../rpc/client.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";
import { resubscribeVmStreamOnApplicationActive } from "./vmAgents.ts";

const VIBE_STREAM_IDLE_TTL_MS = 60_000;

export function createVibeEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const mutationScheduler = createAtomCommandScheduler();
  return {
    overview: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:vibe:overview",
      tag: WS_METHODS.vibeOverviewSubscribe,
      idleTtlMs: VIBE_STREAM_IDLE_TTL_MS,
      transform: (stream) =>
        resubscribeVmStreamOnApplicationActive(stream).pipe(Stream.map((item) => item.overview)),
    }),
    board: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:vibe:board",
      idleTtlMs: VIBE_STREAM_IDLE_TTL_MS,
      subscribe: (input: Pick<VibeBoardSubscribeInput, "projectId" | "itemId">) => {
        // Kept outside the stream so a reconnect, a refresh or a return to the
        // app downloads only what changed since.
        const receiver = createVibeBoardReceiver();
        return resubscribeVmStreamOnApplicationActive(
          subscribeDynamic(WS_METHODS.vibeBoardSubscribe, () =>
            Effect.sync(() => receiver.request(input)),
          ),
        ).pipe(
          Stream.map(receiver.receive),
          Stream.filter((snapshot) => snapshot !== null),
        );
      },
    }),
    itemImages: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:vibe:item-images",
      tag: WS_METHODS.vibeItemImagesSubscribe,
      idleTtlMs: 0,
      transform: (stream) => resubscribeVmStreamOnApplicationActive(stream),
    }),
    itemDetail: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:vibe:item-detail",
      tag: WS_METHODS.vibeItemDetail,
      staleTimeMs: 5_000,
      idleTtlMs: VIBE_STREAM_IDLE_TTL_MS,
    }),
    repositorySuggestions: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:vibe:repository-suggestions",
      tag: WS_METHODS.vibeRepositorySuggestions,
      staleTimeMs: 60_000,
      idleTtlMs: VIBE_STREAM_IDLE_TTL_MS,
    }),
    releasePreview: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:vibe:release-preview",
      tag: WS_METHODS.vibeReleasePreview,
      staleTimeMs: 0,
      idleTtlMs: VIBE_STREAM_IDLE_TTL_MS,
    }),
    durableJobs: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:durableJobs",
      tag: WS_METHODS.vibeDurableJobs,
      scheduler: mutationScheduler,
    }),
    updateBoard: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:board-update",
      tag: WS_METHODS.vibeBoardUpdate,
      scheduler: mutationScheduler,
    }),
    steerBoard: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:board-steer",
      tag: WS_METHODS.vibeBoardSteer,
      scheduler: mutationScheduler,
    }),
    createItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-create",
      tag: WS_METHODS.vibeItemCreate,
      scheduler: mutationScheduler,
    }),
    updateItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-update",
      tag: WS_METHODS.vibeItemUpdate,
      scheduler: mutationScheduler,
    }),
    moveItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-move",
      tag: WS_METHODS.vibeItemMove,
      scheduler: mutationScheduler,
    }),
    deleteItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-delete",
      tag: WS_METHODS.vibeItemDelete,
      scheduler: mutationScheduler,
    }),
    previewItemReset: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-reset-preview",
      tag: WS_METHODS.vibeItemResetPreview,
    }),
    resetItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-reset",
      tag: WS_METHODS.vibeItemReset,
      scheduler: mutationScheduler,
    }),
    cancelMerge: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-cancel-merge",
      tag: WS_METHODS.vibeItemCancelMerge,
      scheduler: mutationScheduler,
    }),
    setMergeAfter: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-set-merge-after",
      tag: WS_METHODS.vibeItemSetMergeAfter,
      scheduler: mutationScheduler,
    }),
    liftMergeAfter: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-lift-merge-after",
      tag: WS_METHODS.vibeItemLiftMergeAfter,
      scheduler: mutationScheduler,
    }),
    setContainedIn: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-set-contained-in",
      tag: WS_METHODS.vibeItemSetContainedIn,
      scheduler: mutationScheduler,
    }),
    setMergeGroup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-set-merge-group",
      tag: WS_METHODS.vibeItemSetMergeGroup,
      scheduler: mutationScheduler,
    }),
    clearMergeGroup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-clear-merge-group",
      tag: WS_METHODS.vibeItemClearMergeGroup,
      scheduler: mutationScheduler,
    }),
    mergeAnyway: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-merge-anyway",
      tag: WS_METHODS.vibeItemMergeAnyway,
      scheduler: mutationScheduler,
    }),
    continueAnyway: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-continue-anyway",
      tag: WS_METHODS.vibeItemContinueAnyway,
      scheduler: mutationScheduler,
    }),
    clearDone: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:board-clear-done",
      tag: WS_METHODS.vibeClearDone,
      scheduler: mutationScheduler,
    }),
    setWorktreeRetention: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:set-worktree-retention",
      tag: WS_METHODS.vibeSetWorktreeRetention,
      scheduler: mutationScheduler,
    }),
    cleanupStorage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:storage-cleanup",
      tag: WS_METHODS.vibeCleanupStorage,
      scheduler: mutationScheduler,
    }),
    inspectReviewerEdit: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:reviewer-edit-diff",
      tag: WS_METHODS.vibeReviewerEditDiff,
    }),
    decideReviewerEdit: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:reviewer-edit-decision",
      tag: WS_METHODS.vibeReviewerEditDecision,
      scheduler: mutationScheduler,
    }),
    retryItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-retry",
      tag: WS_METHODS.vibeItemRetry,
      scheduler: mutationScheduler,
    }),
    switchPausedModel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-switch-paused-model",
      tag: WS_METHODS.vibeItemSwitchPausedModel,
      scheduler: mutationScheduler,
    }),
    requeueItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-requeue",
      tag: WS_METHODS.vibeItemRequeue,
      scheduler: mutationScheduler,
    }),
    acceptItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-accept",
      tag: WS_METHODS.vibeItemAccept,
      scheduler: mutationScheduler,
    }),
    attestCriterion: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-attest",
      tag: WS_METHODS.vibeItemAttest,
      scheduler: mutationScheduler,
    }),
    decideHold: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-hold-decision",
      tag: WS_METHODS.vibeItemHoldDecision,
      scheduler: mutationScheduler,
    }),
    startItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-start",
      tag: WS_METHODS.vibeItemStart,
      scheduler: mutationScheduler,
    }),
    steerItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-steer",
      tag: WS_METHODS.vibeItemSteer,
      scheduler: mutationScheduler,
    }),
    autoIntake: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:auto-intake",
      tag: WS_METHODS.vibeAutoIntake,
      scheduler: mutationScheduler,
    }),
    steerAutoIntake: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:auto-intake-steer",
      tag: WS_METHODS.vibeAutoIntakeSteer,
      scheduler: mutationScheduler,
    }),
    retryAutoIntake: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:auto-intake-retry",
      tag: WS_METHODS.vibeAutoIntakeRetry,
      scheduler: mutationScheduler,
    }),
    dismissAutoIntake: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:auto-intake-dismiss",
      tag: WS_METHODS.vibeAutoIntakeDismiss,
      scheduler: mutationScheduler,
    }),
    renameTag: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:tag-rename",
      tag: WS_METHODS.vibeTagRename,
      scheduler: mutationScheduler,
    }),
    shipRelease: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:release-ship",
      tag: WS_METHODS.vibeReleaseShip,
      scheduler: mutationScheduler,
    }),
    rejectReleaseItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:release-reject",
      tag: WS_METHODS.vibeReleaseReject,
      scheduler: mutationScheduler,
    }),
    releaseHistory: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:vibe:release-history",
      tag: WS_METHODS.vibeReleaseHistorySubscribe,
      idleTtlMs: 0,
      transform: resubscribeVmStreamOnApplicationActive,
    }),
    deployAttempts: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:vibe:deploy-attempts",
      tag: WS_METHODS.vibeReleaseDeployAttempts,
      staleTimeMs: 0,
      idleTtlMs: VIBE_STREAM_IDLE_TTL_MS,
    }),
    acknowledgeDeployFailure: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:release-acknowledge-deploy-failure",
      tag: WS_METHODS.vibeReleaseAcknowledgeDeployFailure,
      scheduler: mutationScheduler,
    }),
    markReleaseDeployed: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:release-mark-deployed",
      tag: WS_METHODS.vibeReleaseMarkDeployed,
      scheduler: mutationScheduler,
    }),
    resumePausedDeploy: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:release-resume-deploy",
      tag: WS_METHODS.vibeReleaseResumeDeploy,
      scheduler: mutationScheduler,
    }),
    stopPausedDeploy: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:release-stop-paused-deploy",
      tag: WS_METHODS.vibeReleaseStopPausedDeploy,
      scheduler: mutationScheduler,
    }),
    deployRelease: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:release-deploy",
      tag: WS_METHODS.vibeReleaseDeploy,
      scheduler: mutationScheduler,
    }),
    clearInterruptHold: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:interrupts-clear",
      tag: WS_METHODS.vibeClearInterruptHold,
      scheduler: mutationScheduler,
    }),
    revokeResourceLease: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:resource-lease-revoke",
      tag: WS_METHODS.vibeResourceLeaseRevoke,
      scheduler: mutationScheduler,
    }),
    clearMergeWait: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-clear-merge-wait",
      tag: WS_METHODS.vibeItemClearMergeWait,
      scheduler: mutationScheduler,
    }),
  };
}
