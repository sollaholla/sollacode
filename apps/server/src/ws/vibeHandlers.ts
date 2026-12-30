import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  VibeInvalidRequestError,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { vibeBoardUpdateRequiresTerminalScope } from "../auth/RpcAuthorization.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { VibeBoards } from "../vibe/VibeBoards.ts";
import { switchTargetRefusal } from "../vibe/usagePauses.ts";
import { type VibeWsHandlers, type WsRpcSessionContext } from "./shared.ts";

/**
 * Each of these stream items is a whole snapshot, so a client that falls behind
 * only ever needs the newest one: a sliding buffer of one keeps a slow
 * connection from holding more than a single snapshot in memory.
 */
const latestOnly = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
  stream.pipe(Stream.buffer({ capacity: 1, strategy: "sliding" }));

/**
 * Names who attested from the person's own client: the device label (or kind
 * and OS) and a short session reference. Never an address.
 */
export const ownerSessionLabel = (session: WsRpcSessionContext["currentSession"]) => {
  const client = session.client;
  const device =
    client?.label ??
    ([client?.deviceType === "unknown" ? undefined : client?.deviceType, client?.os]
      .filter(Boolean)
      .join(" on ") ||
      "client");
  return `Owner (${device}, session ${String(session.sessionId).slice(0, 8)})`;
};

export const makeVibeRpcHandlers = (ctx: WsRpcSessionContext) =>
  Effect.gen(function* () {
    const { observeRpcEffect, observeRpcStream } = ctx;
    const boards = yield* VibeBoards;
    const providers = yield* ProviderRegistry;

    /** A change made by the person may let the loop start or move an item. */
    const thenWake = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.tap(() => boards.wake));

    const handlers: VibeWsHandlers = {
      [WS_METHODS.vibeOverviewSubscribe]: () =>
        observeRpcStream(WS_METHODS.vibeOverviewSubscribe, latestOnly(boards.overviewStream), {
          "rpc.aggregate": "vibe-overview",
        }),
      [WS_METHODS.vibeBoardSubscribe]: (input) =>
        observeRpcStream(
          WS_METHODS.vibeBoardSubscribe,
          boards.boardUpdates(
            input,
            ctx.currentSession.scopes.includes(AuthOrchestrationOperateScope),
          ),
          { "rpc.aggregate": "vibe-board" },
        ),
      [WS_METHODS.vibeBoardUpdate]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeBoardUpdate,
          Effect.suspend(() => {
            const update = thenWake(boards.updateBoard(input));
            return vibeBoardUpdateRequiresTerminalScope(input)
              ? ctx.authorizeEffect(AuthTerminalOperateScope, update)
              : update;
          }),
          { "rpc.aggregate": "vibe-board" },
        ),
      [WS_METHODS.vibeBoardSteer]: (input) =>
        observeRpcEffect(WS_METHODS.vibeBoardSteer, thenWake(boards.steerBoard(input)), {
          "rpc.aggregate": "vibe-board",
        }),
      [WS_METHODS.vibeItemCreate]: (input) =>
        observeRpcEffect(WS_METHODS.vibeItemCreate, thenWake(boards.createItem(input)), {
          "rpc.aggregate": "vibe-item",
        }),
      [WS_METHODS.vibeItemUpdate]: (input) =>
        observeRpcEffect(WS_METHODS.vibeItemUpdate, thenWake(boards.updateItem(input)), {
          "rpc.aggregate": "vibe-item",
        }),
      [WS_METHODS.vibeItemMove]: (input) =>
        observeRpcEffect(WS_METHODS.vibeItemMove, boards.moveItem(input), {
          "rpc.aggregate": "vibe-item",
        }),
      [WS_METHODS.vibeItemDelete]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemDelete,
          thenWake(
            boards.deleteItem(
              input.itemId,
              input.abandonDeploy ? { abandonDeploy: true } : undefined,
            ),
          ),
          { "rpc.aggregate": "vibe-item" },
        ),
      [WS_METHODS.vibeItemResetPreview]: (input) =>
        observeRpcEffect(WS_METHODS.vibeItemResetPreview, boards.previewItemReset(input.itemId), {
          "rpc.aggregate": "vibe-item",
        }),
      [WS_METHODS.vibeItemReset]: (input) =>
        observeRpcEffect(WS_METHODS.vibeItemReset, thenWake(boards.resetItem(input.itemId)), {
          "rpc.aggregate": "vibe-item",
        }),
      [WS_METHODS.vibeItemCancelMerge]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemCancelMerge,
          thenWake(boards.cancelMerge(input.itemId, { kind: "owner" })),
          {
            "rpc.aggregate": "vibe-item",
          },
        ),
      [WS_METHODS.vibeItemSetMergeAfter]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemSetMergeAfter,
          boards.setMergeAfter(input, { kind: "owner" }),
          { "rpc.aggregate": "vibe-item" },
        ),
      [WS_METHODS.vibeItemLiftMergeAfter]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemLiftMergeAfter,
          boards.liftMergeAfter(input.itemId, { kind: "owner" }),
          { "rpc.aggregate": "vibe-item" },
        ),
      [WS_METHODS.vibeItemSetContainedIn]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemSetContainedIn,
          boards.setContainedIn(input, { kind: "owner" }),
          { "rpc.aggregate": "vibe-item" },
        ),
      [WS_METHODS.vibeItemSetMergeGroup]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemSetMergeGroup,
          boards.setMergeGroup(input, { kind: "owner" }),
          { "rpc.aggregate": "vibe-item" },
        ),
      [WS_METHODS.vibeItemClearMergeGroup]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemClearMergeGroup,
          boards.clearMergeGroup(input.itemId, { kind: "owner" }),
          { "rpc.aggregate": "vibe-item" },
        ),
      [WS_METHODS.vibeItemMergeAnyway]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemMergeAnyway,
          boards.mergeAnyway(input, { kind: "owner" }),
          { "rpc.aggregate": "vibe-item" },
        ),
      [WS_METHODS.vibeItemContinueAnyway]: (input) =>
        observeRpcEffect(WS_METHODS.vibeItemContinueAnyway, boards.continueAnyway(input), {
          "rpc.aggregate": "vibe-item",
        }),
      [WS_METHODS.vibeReviewerEditDiff]: (input) =>
        observeRpcEffect(WS_METHODS.vibeReviewerEditDiff, boards.inspectReviewerEdit(input), {
          "rpc.aggregate": "vibe-item",
        }),
      [WS_METHODS.vibeReviewerEditDecision]: (input) =>
        observeRpcEffect(WS_METHODS.vibeReviewerEditDecision, boards.decideReviewerEdit(input), {
          "rpc.aggregate": "vibe-item",
        }),
      [WS_METHODS.vibeItemRetry]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemRetry,
          thenWake(
            boards.retryItem(
              input.itemId,
              "front",
              input.stashTargetChanges ? { stashTargetChanges: true } : undefined,
            ),
          ),
          { "rpc.aggregate": "vibe-item" },
        ),
      [WS_METHODS.vibeItemSwitchPausedModel]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemSwitchPausedModel,
          Effect.gen(function* () {
            const { modelSelection } = input;
            const provider = (yield* providers.getProviders).find(
              ({ instanceId }) => instanceId === modelSelection.instanceId,
            );
            const detail = switchTargetRefusal(provider, modelSelection);
            if (detail !== null) return yield* new VibeInvalidRequestError({ detail });
            return yield* boards.switchPausedModel(input);
          }),
          { "rpc.aggregate": "vibe-item" },
        ),
      [WS_METHODS.vibeItemRequeue]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemRequeue,
          thenWake(boards.retryItem(input.itemId, "end")),
          { "rpc.aggregate": "vibe-item" },
        ),
      [WS_METHODS.vibeItemAccept]: (input) =>
        observeRpcEffect(WS_METHODS.vibeItemAccept, thenWake(boards.acceptItem(input)), {
          "rpc.aggregate": "vibe-item",
        }),
      [WS_METHODS.vibeItemAttest]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemAttest,
          thenWake(boards.attestCriterion(input, ownerSessionLabel(ctx.currentSession))),
          { "rpc.aggregate": "vibe-item" },
        ),
      [WS_METHODS.vibeItemHoldDecision]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemHoldDecision,
          thenWake(boards.decideHold(input, ownerSessionLabel(ctx.currentSession))),
          { "rpc.aggregate": "vibe-item" },
        ),
      [WS_METHODS.vibeItemStart]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemStart,
          thenWake(
            boards.startItem(input.itemId, {
              ...(input.replaceItemId !== undefined ? { replaceItemId: input.replaceItemId } : {}),
              ...(input.addSlotFrom !== undefined ? { addSlotFrom: input.addSlotFrom } : {}),
            }),
          ),
          { "rpc.aggregate": "vibe-item" },
        ),
      [WS_METHODS.vibeItemSteer]: (input) =>
        observeRpcEffect(WS_METHODS.vibeItemSteer, thenWake(boards.steerItem(input)), {
          "rpc.aggregate": "vibe-item",
        }),
      [WS_METHODS.vibeItemImagesSubscribe]: (input) =>
        observeRpcStream(
          WS_METHODS.vibeItemImagesSubscribe,
          latestOnly(boards.itemImagesStream(input.itemId)),
          {
            "rpc.aggregate": "vibe-item",
          },
        ),
      [WS_METHODS.vibeItemImages]: (input) =>
        observeRpcEffect(WS_METHODS.vibeItemImages, boards.itemImages(input.itemId), {
          "rpc.aggregate": "vibe-item",
        }),
      // Gated by `terminal:operate` in RpcAuthorization because durable jobs
      // inspect and run host commands in the item's checkout.
      [WS_METHODS.vibeDurableJobs]: (input) =>
        observeRpcEffect(WS_METHODS.vibeDurableJobs, boards.durableJobs(input), {
          "rpc.aggregate": "vibe-item",
        }),
      [WS_METHODS.vibeItemDetail]: (input) =>
        observeRpcEffect(WS_METHODS.vibeItemDetail, boards.itemDetail(input.itemId), {
          "rpc.aggregate": "vibe-item",
        }),
      [WS_METHODS.vibeClearDone]: (input) =>
        observeRpcEffect(WS_METHODS.vibeClearDone, thenWake(boards.clearDone(input)), {
          "rpc.aggregate": "vibe-board",
        }),
      [WS_METHODS.vibeSetWorktreeRetention]: (input) =>
        observeRpcEffect(WS_METHODS.vibeSetWorktreeRetention, boards.setWorktreeRetention(input), {
          "rpc.aggregate": "vibe-item",
        }),
      [WS_METHODS.vibeCleanupStorage]: (input) =>
        observeRpcEffect(WS_METHODS.vibeCleanupStorage, boards.cleanupStorage(input), {
          "rpc.aggregate": "vibe-board",
        }),
      [WS_METHODS.vibeAutoIntake]: (input) =>
        observeRpcEffect(WS_METHODS.vibeAutoIntake, boards.autoIntake(input), {
          "rpc.aggregate": "vibe-board",
        }),
      [WS_METHODS.vibeAutoIntakeSteer]: (input) =>
        observeRpcEffect(WS_METHODS.vibeAutoIntakeSteer, boards.steerAutoIntake(input), {
          "rpc.aggregate": "vibe-board",
        }),
      [WS_METHODS.vibeAutoIntakeRetry]: (input) =>
        observeRpcEffect(WS_METHODS.vibeAutoIntakeRetry, boards.retryAutoIntake(input), {
          "rpc.aggregate": "vibe-board",
        }),
      [WS_METHODS.vibeAutoIntakeDismiss]: (input) =>
        observeRpcEffect(WS_METHODS.vibeAutoIntakeDismiss, boards.dismissAutoIntake(input), {
          "rpc.aggregate": "vibe-board",
        }),
      [WS_METHODS.vibeTagRename]: (input) =>
        observeRpcEffect(WS_METHODS.vibeTagRename, boards.renameTag(input), {
          "rpc.aggregate": "vibe-board",
        }),
      [WS_METHODS.vibeRepositorySuggestions]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeRepositorySuggestions,
          boards.repositorySuggestions(input.projectId),
          {
            "rpc.aggregate": "vibe-repository",
          },
        ),
      [WS_METHODS.vibeReleasePreview]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeReleasePreview,
          boards.releasePreview(input.projectId, input.releaseId),
          {
            "rpc.aggregate": "vibe-release",
          },
        ),
      [WS_METHODS.vibeReleaseShip]: (input) =>
        observeRpcEffect(WS_METHODS.vibeReleaseShip, thenWake(boards.shipRelease(input)), {
          "rpc.aggregate": "vibe-release",
        }),
      [WS_METHODS.vibeReleaseReject]: (input) =>
        observeRpcEffect(WS_METHODS.vibeReleaseReject, thenWake(boards.rejectReleaseItem(input)), {
          "rpc.aggregate": "vibe-release",
        }),
      [WS_METHODS.vibeReleaseAcknowledgeDeployFailure]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeReleaseAcknowledgeDeployFailure,
          boards.acknowledgeDeployFailure(input),
          { "rpc.aggregate": "vibe-release" },
        ),
      [WS_METHODS.vibeReleaseMarkDeployed]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeReleaseMarkDeployed,
          thenWake(boards.markReleaseDeployed(input)),
          { "rpc.aggregate": "vibe-release" },
        ),
      [WS_METHODS.vibeReleaseResumeDeploy]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeReleaseResumeDeploy,
          thenWake(boards.resumePausedDeploy(input)),
          { "rpc.aggregate": "vibe-release" },
        ),
      [WS_METHODS.vibeReleaseStopPausedDeploy]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeReleaseStopPausedDeploy,
          thenWake(boards.stopPausedDeploy(input)),
          { "rpc.aggregate": "vibe-release" },
        ),
      [WS_METHODS.vibeReleaseHistorySubscribe]: (input) =>
        observeRpcStream(
          WS_METHODS.vibeReleaseHistorySubscribe,
          latestOnly(boards.releaseHistoryStream(input)),
          { "rpc.aggregate": "vibe-release" },
        ),
      [WS_METHODS.vibeReleaseDeployAttempts]: (input) =>
        observeRpcEffect(WS_METHODS.vibeReleaseDeployAttempts, boards.deployAttempts(input), {
          "rpc.aggregate": "vibe-release",
        }),
      [WS_METHODS.vibeReleaseDeploy]: (input) =>
        observeRpcEffect(WS_METHODS.vibeReleaseDeploy, thenWake(boards.deployRelease(input)), {
          "rpc.aggregate": "vibe-release",
        }),
      [WS_METHODS.vibeClearInterruptHold]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeClearInterruptHold,
          thenWake(boards.clearInterruptHold(input.projectId)),
          {
            "rpc.aggregate": "vibe-board",
          },
        ),
      [WS_METHODS.vibeResourceLeaseRevoke]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeResourceLeaseRevoke,
          thenWake(boards.revokeResourceLease(input)),
          {
            "rpc.aggregate": "vibe-board",
          },
        ),
      [WS_METHODS.vibeItemClearMergeWait]: (input) =>
        observeRpcEffect(
          WS_METHODS.vibeItemClearMergeWait,
          thenWake(boards.clearMergeWait(input.itemId)),
          {
            "rpc.aggregate": "vibe-item",
          },
        ),
    };
    return handlers;
  });
