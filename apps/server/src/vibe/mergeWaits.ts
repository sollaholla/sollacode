import {
  VIBE_ITEM_TITLE_MAX_LENGTH,
  VIBE_MERGE_WAIT_REASON_MAX_LENGTH,
  VibeInvalidRequestError,
  VibeNotFoundError,
  type IsoDateTime,
  type ProjectId,
  type ThreadId,
  type VibeError,
  type VibeItemId,
  type VibeItemMergeWait,
  type VibeItemStatus,
} from "@t3tools/contracts";
import { vibeRecoveryAwaitsRedeploy } from "@t3tools/shared/vibe";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectionRepositoryError } from "../persistence/Errors.ts";
import type {
  VibeItemRecord,
  VibeMergeWaitRow,
  VibeStoreShape,
} from "../persistence/Services/VibeStore.ts";
import { extractQueuedSteeringSection } from "./vibePrompts.ts";

function clipTitle(title: string): string {
  return title.length > VIBE_ITEM_TITLE_MAX_LENGTH
    ? title.slice(0, VIBE_ITEM_TITLE_MAX_LENGTH)
    : title;
}

function normalizeMergeWaitReason(reason: string | null | undefined): string | null {
  if (typeof reason !== "string") return null;
  const trimmed = reason.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > VIBE_MERGE_WAIT_REASON_MAX_LENGTH
    ? trimmed.slice(0, VIBE_MERGE_WAIT_REASON_MAX_LENGTH)
    : trimmed;
}

export function isVibeItemCancelled(
  item: Pick<VibeItemRecord, "status" | "attention"> | null | undefined,
): boolean {
  return item?.status === "needs-you" && item.attention?.kind === "reviewer-edit-cancelled";
}

/** Converts a persisted merge-wait row to the client-facing `VibeItemMergeWait` payload. */
export function toVibeItemMergeWait(
  row: VibeMergeWaitRow,
  liveTargetTitle?: string | null,
): VibeItemMergeWait {
  return {
    targetItemId: row.targetItemId,
    targetItemTitle: clipTitle(liveTargetTitle?.trim() || row.targetItemTitle),
    reason: row.reason,
    state: row.state,
    ...(row.resolution !== null ? { resolution: row.resolution } : { resolution: null }),
    ...(row.mergedCommit !== null ? { mergedCommit: row.mergedCommit } : {}),
    ...(row.mergedBranch !== null ? { mergedBranch: row.mergedBranch } : {}),
    requestedAt: row.requestedAt,
    readyAt: row.readyAt,
  };
}

/**
 * Checks whether adding a wait edge `fromItemId -> toTargetItemId` introduces a direct
 * or transitive dependency cycle among currently waiting items.
 * Returns the cycle path `[fromItemId, toTargetItemId, ..., fromItemId]`, or `null` if acyclic.
 */
export function findMergeWaitCycle(
  waits: ReadonlyArray<Pick<VibeMergeWaitRow, "itemId" | "targetItemId" | "state">>,
  fromItemId: VibeItemId,
  toTargetItemId: VibeItemId,
): ReadonlyArray<VibeItemId> | null {
  if (fromItemId === toTargetItemId) {
    return [fromItemId, toTargetItemId];
  }
  const waitingTargetByItem = new Map<VibeItemId, VibeItemId>();
  for (const wait of waits) {
    if (wait.state !== "waiting") continue;
    if (wait.itemId === fromItemId) continue;
    waitingTargetByItem.set(wait.itemId, wait.targetItemId);
  }
  const path: Array<VibeItemId> = [fromItemId, toTargetItemId];
  const visited = new Set<VibeItemId>([toTargetItemId]);
  let cursor: VibeItemId | undefined = toTargetItemId;
  while (cursor !== undefined) {
    const next = waitingTargetByItem.get(cursor);
    if (next === undefined) {
      return null;
    }
    path.push(next);
    if (next === fromItemId) {
      return path;
    }
    if (visited.has(next)) {
      return null;
    }
    visited.add(next);
    cursor = next;
  }
  return null;
}

/** Builds the resume prompt note injected when a merge waiter re-enters `working`. */
export function buildMergeWaitResumeNote(
  wait: Pick<
    VibeMergeWaitRow,
    "targetItemId" | "targetItemTitle" | "reason" | "resolution" | "mergedCommit" | "mergedBranch"
  >,
  waiting: Pick<VibeItemRecord, "baseBranch" | "resumeNote">,
): string {
  const reasonSuffix = wait.reason ? ` (Wait reason: ${wait.reason})` : "";
  const branch = wait.mergedBranch ?? waiting.baseBranch ?? "the target branch";
  let base: string;
  switch (wait.resolution) {
    case "merged": {
      const commitPart = wait.mergedCommit ? ` at commit \`${wait.mergedCommit}\`` : "";
      base = `The Vibe item you were waiting on — "${wait.targetItemTitle}" (${wait.targetItemId}) — has merged into \`${branch}\`${commitPart}.${reasonSuffix} Your merge wait has been cleared. Pull or merge \`${branch}\` into your worktree branch (for example \`git merge ${branch}\`), verify everything builds and passes, and continue your work.`;
      break;
    }
    case "done": {
      const commitPart = wait.mergedCommit ? ` (commit \`${wait.mergedCommit}\`)` : "";
      base = `The Vibe item you were waiting on — "${wait.targetItemTitle}" (${wait.targetItemId}) — is now Done${commitPart}.${reasonSuffix} Your merge wait has been cleared. Inspect the latest workspace state and continue your work.`;
      break;
    }
    case "deleted": {
      base = `The Vibe item you were waiting on — "${wait.targetItemTitle}" (${wait.targetItemId}) — was deleted before merging.${reasonSuffix} Your merge wait has been cleared so you are not stranded. Inspect the current codebase and either continue independently if possible, or ask the owner how to proceed if you are genuinely blocked.`;
      break;
    }
    case "cancelled": {
      base = `The Vibe item you were waiting on — "${wait.targetItemTitle}" (${wait.targetItemId}) — was cancelled before merging.${reasonSuffix} Your merge wait has been cleared so you are not stranded. Inspect the current codebase and either continue independently if possible, or ask the owner how to proceed if you are genuinely blocked.`;
      break;
    }
    case "cleared": {
      base = `The owner manually cleared your merge wait on "${wait.targetItemTitle}" (${wait.targetItemId}).${reasonSuffix} Continue your work now without waiting for that item to merge.`;
      break;
    }
    default: {
      base = `Your merge wait on "${wait.targetItemTitle}" (${wait.targetItemId}) was cleared.${reasonSuffix} Continue your work.`;
      break;
    }
  }
  const priorSteering = extractQueuedSteeringSection(waiting.resumeNote);
  return priorSteering ? `${base}\n\n${priorSteering}` : base;
}

/** Builds a concise board timeline note when a ready merge waiter resumes working. */
export function buildMergeWaitResumeSystemNote(
  wait: Pick<VibeMergeWaitRow, "targetItemTitle" | "resolution" | "mergedBranch" | "mergedCommit">,
): string {
  switch (wait.resolution) {
    case "merged": {
      const branchPart = wait.mergedBranch ? ` into ${wait.mergedBranch}` : "";
      const commitPart = wait.mergedCommit ? ` (${wait.mergedCommit.slice(0, 10)})` : "";
      return `Dependency "${wait.targetItemTitle}" merged${branchPart}${commitPart}. Resuming work.`;
    }
    case "done":
      return `Dependency "${wait.targetItemTitle}" finished. Resuming work.`;
    case "deleted":
      return `Dependency "${wait.targetItemTitle}" was deleted before merging. Resuming work to recover.`;
    case "cancelled":
      return `Dependency "${wait.targetItemTitle}" was cancelled before merging. Resuming work to recover.`;
    case "cleared":
      return `Merge wait on "${wait.targetItemTitle}" cleared by owner. Resuming work.`;
    default:
      return `Merge wait on "${wait.targetItemTitle}" cleared. Resuming work.`;
  }
}

export interface MergeWaitReconcileOutcome {
  readonly changedProjects: ReadonlySet<ProjectId>;
  readonly promotedAny: boolean;
}

/**
 * Reconciles persisted merge waits against live item states:
 * - Removes stale waits whose waiting item left `waiting-merge` or was deleted.
 * - Unblocks (`state = 'ready'`) waiters whose dependency merged/completed, was deleted,
 *   or was cancelled, recording a clear board note so nothing is ever stranded silently.
 */
export const reconcileMergeWaitsTx = (input: {
  readonly store: VibeStoreShape;
  readonly now: IsoDateTime;
  readonly projectId?: ProjectId;
  readonly addSystemNote: (
    item: VibeItemRecord,
    text: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}): Effect.Effect<MergeWaitReconcileOutcome, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, now, projectId, addSystemNote } = input;
    const waits = yield* store.listMergeWaits(projectId);
    const changedProjects = new Set<ProjectId>();
    let promotedAny = false;
    if (waits.length === 0) {
      return { changedProjects, promotedAny };
    }

    const itemCache = new Map<VibeItemId, VibeItemRecord | null>();
    const loadItem = (itemId: VibeItemId) =>
      Effect.gen(function* () {
        if (itemCache.has(itemId)) return itemCache.get(itemId) ?? null;
        const found = Option.getOrNull(yield* store.getItem(itemId));
        itemCache.set(itemId, found);
        return found;
      });

    for (const wait of waits) {
      const waiter = yield* loadItem(wait.itemId);
      if (waiter === null || waiter.status !== "waiting-merge") {
        yield* store.deleteMergeWait(wait.itemId);
        changedProjects.add(wait.projectId);
        continue;
      }

      if (wait.state === "ready") {
        const target = yield* loadItem(wait.targetItemId);
        if (target !== null && target.title !== wait.targetItemTitle) {
          yield* store.updateMergeWait({
            itemId: wait.itemId,
            targetItemTitle: clipTitle(target.title),
            state: wait.state,
            resolution: wait.resolution,
            mergedCommit: wait.mergedCommit,
            mergedBranch: wait.mergedBranch,
            readyAt: wait.readyAt,
          });
          changedProjects.add(wait.projectId);
        }
        continue;
      }

      const target = yield* loadItem(wait.targetItemId);
      if (target === null) {
        yield* store.updateMergeWait({
          itemId: wait.itemId,
          targetItemTitle: wait.targetItemTitle,
          state: "ready",
          resolution: "deleted",
          mergedCommit: null,
          mergedBranch: null,
          readyAt: now,
        });
        yield* addSystemNote(
          waiter,
          `Waited-on item "${wait.targetItemTitle}" (${wait.targetItemId}) was deleted before merging. Clearing merge wait and resuming on the next free slot.`,
        );
        changedProjects.add(wait.projectId);
        promotedAny = true;
        continue;
      }

      const liveTitle = clipTitle(target.title);
      if (isVibeItemCancelled(target)) {
        yield* store.updateMergeWait({
          itemId: wait.itemId,
          targetItemTitle: liveTitle,
          state: "ready",
          resolution: "cancelled",
          mergedCommit: null,
          mergedBranch: null,
          readyAt: now,
        });
        yield* addSystemNote(
          waiter,
          `Waited-on item "${liveTitle}" (${target.itemId}) was cancelled before merging. Clearing merge wait and resuming on the next free slot.`,
        );
        changedProjects.add(wait.projectId);
        promotedAny = true;
        continue;
      }

      if (target.status === "done" || vibeRecoveryAwaitsRedeploy(target)) {
        const resolution = target.mergedCommit ? ("merged" as const) : ("done" as const);
        yield* store.updateMergeWait({
          itemId: wait.itemId,
          targetItemTitle: liveTitle,
          state: "ready",
          resolution,
          mergedCommit: target.mergedCommit,
          mergedBranch: target.baseBranch,
          readyAt: now,
        });
        yield* addSystemNote(
          waiter,
          target.mergedCommit
            ? `Dependency "${liveTitle}" (${target.itemId}) merged into ${target.baseBranch ?? "the target branch"} at ${target.mergedCommit.slice(0, 10)}. Resuming on the next free slot.`
            : `Dependency "${liveTitle}" (${target.itemId}) finished (Done). Resuming on the next free slot.`,
        );
        changedProjects.add(wait.projectId);
        promotedAny = true;
        continue;
      }

      if (liveTitle !== wait.targetItemTitle) {
        yield* store.updateMergeWait({
          itemId: wait.itemId,
          targetItemTitle: liveTitle,
          state: "waiting",
          resolution: null,
          mergedCommit: null,
          mergedBranch: null,
          readyAt: null,
        });
        changedProjects.add(wait.projectId);
      }
    }

    return { changedProjects, promotedAny };
  });

export interface RequestMergeWaitResult {
  readonly status: "waiting" | "already_merged";
  readonly targetItemId: VibeItemId;
  readonly targetItemTitle: string;
  readonly targetItemStatus: VibeItemStatus;
  readonly reason: string | null;
  readonly mergedCommit: string | null;
  readonly mergedBranch: string | null;
  readonly detail: string;
}

export interface ClearMergeWaitWorkerResult {
  readonly status: "cleared" | "idle";
  readonly targetItemId?: VibeItemId;
  readonly targetItemTitle?: string;
  readonly detail: string;
}

export interface MergeWaitStatusResult {
  readonly status: "waiting" | "ready" | "idle";
  readonly targetItemId?: VibeItemId;
  readonly targetItemTitle?: string;
  readonly targetItemStatus?: VibeItemStatus | null;
  readonly reason?: string | null;
  readonly mergedCommit?: string | null;
  readonly mergedBranch?: string | null;
  readonly detail: string;
}

export const requestMergeWaitTx = (input: {
  readonly store: VibeStoreShape;
  readonly threadId: ThreadId;
  readonly targetItemId: VibeItemId;
  readonly reason?: string | null | undefined;
  readonly now: IsoDateTime;
  readonly addSystemNote: (
    item: VibeItemRecord,
    text: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}): Effect.Effect<
  {
    readonly result: RequestMergeWaitResult;
    readonly changedProjects: ReadonlySet<ProjectId>;
    readonly wake: boolean;
    readonly reconcileResources: boolean;
  },
  VibeError | ProjectionRepositoryError
> =>
  Effect.gen(function* () {
    const { store, threadId, targetItemId, now, addSystemNote } = input;
    const itemOption = yield* store.getItemByWorkerThread(threadId);
    if (Option.isNone(itemOption)) {
      return yield* new VibeInvalidRequestError({
        detail: "This chat is not bound to an active Vibe worker item.",
      });
    }
    const item = itemOption.value;
    if (item.status !== "working" && item.status !== "waiting-merge") {
      return yield* new VibeInvalidRequestError({
        detail: `Cannot wait on another item to merge while this item is ${item.status}.`,
      });
    }
    if (targetItemId === item.itemId) {
      return yield* new VibeInvalidRequestError({
        detail: "An item cannot wait on itself to merge.",
      });
    }
    // Waiting would free the board while it holds it, and its hold stops a
    // queued target from ever starting.
    if (item.mergePriority) {
      return yield* new VibeInvalidRequestError({
        detail:
          "This item holds the board as a priority merge, so it cannot wait on other items. Resolve the merge against the current target branch instead.",
      });
    }

    const reconciled = yield* reconcileMergeWaitsTx({
      store,
      now,
      projectId: item.projectId,
      addSystemNote,
    });
    const changedProjects = new Set<ProjectId>(reconciled.changedProjects);
    let wake = reconciled.promotedAny;

    const targetOption = yield* store.getItem(targetItemId);
    if (Option.isNone(targetOption)) {
      return yield* new VibeNotFoundError({
        detail: `Target item "${targetItemId}" was not found on this board.`,
      });
    }
    const target = targetOption.value;
    if (target.projectId !== item.projectId) {
      return yield* new VibeInvalidRequestError({
        detail: `Target item "${targetItemId}" belongs to a different board/project. You can only wait on items on the same board.`,
      });
    }

    const normalizedReason = normalizeMergeWaitReason(input.reason);

    // If the target item already merged/completed, do not park the caller.
    if (target.status === "done" || vibeRecoveryAwaitsRedeploy(target)) {
      const branch = target.baseBranch ?? item.baseBranch ?? "the target branch";
      return {
        result: {
          status: "already_merged",
          targetItemId: target.itemId,
          targetItemTitle: target.title,
          targetItemStatus: target.status,
          reason: normalizedReason,
          mergedCommit: target.mergedCommit,
          mergedBranch: target.baseBranch,
          detail: target.mergedCommit
            ? `"${target.title}" (${target.itemId}) has already merged into \`${branch}\` at commit \`${target.mergedCommit}\`. Do not wait — merge \`${branch}\` into your worktree branch and continue immediately.`
            : `"${target.title}" (${target.itemId}) is already Done. Do not wait — inspect the latest workspace state and continue immediately.`,
        },
        changedProjects,
        wake,
        reconcileResources: false,
      };
    }

    if (isVibeItemCancelled(target)) {
      return yield* new VibeInvalidRequestError({
        detail: `Target item "${target.title}" (${target.itemId}) is currently cancelled and will not merge unless retried. Proceed independently or check with the owner.`,
      });
    }

    const projectWaits = yield* store.listMergeWaits(item.projectId);
    const cycle = findMergeWaitCycle(projectWaits, item.itemId, target.itemId);
    if (cycle !== null) {
      const titles = new Map<VibeItemId, string>([
        [item.itemId, item.title],
        [target.itemId, target.title],
      ]);
      for (const wait of projectWaits) {
        titles.set(wait.targetItemId, wait.targetItemTitle);
      }
      const chain = cycle
        .map((id) => {
          const title = titles.get(id);
          return title ? `"${title}" (${id})` : id;
        })
        .join(" -> ");
      return yield* new VibeInvalidRequestError({
        detail: `Dependency cycle detected: ${chain}. Resolve the ordering conflict or proceed without waiting.`,
      });
    }

    const existing = projectWaits.find((wait) => wait.itemId === item.itemId) ?? null;
    if (
      item.status === "waiting-merge" &&
      existing !== null &&
      existing.state === "waiting" &&
      existing.targetItemId === target.itemId &&
      existing.reason === normalizedReason
    ) {
      return {
        result: {
          status: "waiting",
          targetItemId: target.itemId,
          targetItemTitle: target.title,
          targetItemStatus: target.status,
          reason: existing.reason,
          mergedCommit: null,
          mergedBranch: null,
          detail: `Already waiting on "${target.title}" (${target.itemId}) to merge. Your concurrency slot is freed; end your turn with AGENT_STOP and Solla will resume this chat automatically once it merges.`,
        },
        changedProjects,
        wake,
        reconcileResources: false,
      };
    }

    // Release any host resource leases held/waited by this item before parking so the
    // dependency is never deadlocked on a shared host resource.
    const releasedResources = yield* store.deleteItemResourceLeases(item.itemId);
    if (releasedResources.length > 0) {
      yield* addSystemNote(
        item,
        `Released host resource lease while waiting on merge: ${releasedResources.map((entry) => entry.resourceName).join(", ")}.`,
      );
    }

    const waitingItem: VibeItemRecord = {
      ...item,
      status: "waiting-merge",
      attention: null,
      updatedAt: now,
    };
    yield* store.saveItem(waitingItem);
    yield* store.upsertMergeWait({
      projectId: item.projectId,
      itemId: item.itemId,
      targetItemId: target.itemId,
      targetItemTitle: clipTitle(target.title),
      reason: normalizedReason,
      requestedAt:
        existing !== null && existing.targetItemId === target.itemId ? existing.requestedAt : now,
    });
    yield* addSystemNote(
      waitingItem,
      `Waiting on "${target.title}" (${target.itemId}) to merge${normalizedReason ? `: ${normalizedReason}` : ""}. Freed concurrency slot until it lands.`,
    );
    changedProjects.add(item.projectId);
    wake = true;

    return {
      result: {
        status: "waiting",
        targetItemId: target.itemId,
        targetItemTitle: target.title,
        targetItemStatus: target.status,
        reason: normalizedReason,
        mergedCommit: null,
        mergedBranch: null,
        detail: `Now waiting on "${target.title}" (${target.itemId}) to merge. Your board concurrency slot has been freed so other items (including the dependency) can run. End your turn now with AGENT_STOP; Solla will automatically resume this chat as soon as "${target.title}" merges.`,
      },
      changedProjects,
      wake,
      reconcileResources: releasedResources.length > 0,
    };
  });

export const clearMergeWaitForWorkerTx = (input: {
  readonly store: VibeStoreShape;
  readonly threadId: ThreadId;
  readonly now: IsoDateTime;
  readonly canReclaimSlot: (
    item: VibeItemRecord,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  readonly addSystemNote: (
    item: VibeItemRecord,
    text: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}): Effect.Effect<
  {
    readonly result: ClearMergeWaitWorkerResult;
    readonly changedProjects: ReadonlySet<ProjectId>;
    readonly wake: boolean;
  },
  VibeError | ProjectionRepositoryError
> =>
  Effect.gen(function* () {
    const { store, threadId, now, canReclaimSlot, addSystemNote } = input;
    const itemOption = yield* store.getItemByWorkerThread(threadId);
    if (Option.isNone(itemOption)) {
      return yield* new VibeInvalidRequestError({
        detail: "This chat is not bound to an active Vibe worker item.",
      });
    }
    const item = itemOption.value;
    const removed = Option.getOrNull(yield* store.deleteMergeWait(item.itemId));
    const changedProjects = new Set<ProjectId>();
    if (removed === null && item.status !== "waiting-merge") {
      return {
        result: {
          status: "idle",
          detail: "This item is not currently waiting on any item to merge.",
        },
        changedProjects,
        wake: false,
      };
    }

    changedProjects.add(item.projectId);
    const targetLabel = removed
      ? `"${removed.targetItemTitle}" (${removed.targetItemId})`
      : "dependency";

    if (item.status === "waiting-merge") {
      const reclaimable = yield* canReclaimSlot(item);
      if (reclaimable) {
        const working: VibeItemRecord = {
          ...item,
          status: "working",
          attention: null,
          updatedAt: now,
        };
        yield* store.saveItem(working);
        yield* addSystemNote(working, `Cleared merge wait on ${targetLabel} and resumed work.`);
        return {
          result: {
            status: "cleared",
            ...(removed
              ? { targetItemId: removed.targetItemId, targetItemTitle: removed.targetItemTitle }
              : {}),
            detail: `Cleared merge wait on ${targetLabel}. Reclaimed a concurrency slot — you may continue working in this turn.`,
          },
          changedProjects,
          wake: true,
        };
      }

      const bounds = yield* store.queuePositionBounds(item.projectId);
      const frontPosition = bounds.min === null ? 1 : bounds.min - 1;
      const priorSteering = extractQueuedSteeringSection(item.resumeNote);
      const baseNote = `Merge wait on ${targetLabel} was cleared. Pick up right where you left off.`;
      const queued: VibeItemRecord = {
        ...item,
        status: "queued",
        position: frontPosition,
        attention: null,
        promptMessageId: null,
        promptText: null,
        promptDispatchedAt: null,
        promptAttempts: 0,
        resumeNote: priorSteering ? `${baseNote}\n\n${priorSteering}` : baseNote,
        updatedAt: now,
      };
      yield* store.saveItem(queued);
      yield* addSystemNote(
        queued,
        `Cleared merge wait on ${targetLabel}; placed at the front of the queue until a slot opens.`,
      );
      return {
        result: {
          status: "cleared",
          ...(removed
            ? { targetItemId: removed.targetItemId, targetItemTitle: removed.targetItemTitle }
            : {}),
          detail: `Cleared merge wait on ${targetLabel}. All concurrency slots are currently busy, so this item was placed at the front of the queue; end your turn with AGENT_STOP.`,
        },
        changedProjects,
        wake: true,
      };
    }

    yield* addSystemNote(item, `Cleared merge wait on ${targetLabel}.`);
    return {
      result: {
        status: "cleared",
        ...(removed
          ? { targetItemId: removed.targetItemId, targetItemTitle: removed.targetItemTitle }
          : {}),
        detail: `Cleared merge wait on ${targetLabel}.`,
      },
      changedProjects,
      wake: false,
    };
  });

export const clearMergeWaitForOwnerTx = (input: {
  readonly store: VibeStoreShape;
  readonly itemId: VibeItemId;
  readonly now: IsoDateTime;
  readonly addSystemNote: (
    item: VibeItemRecord,
    text: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}): Effect.Effect<
  {
    readonly item: VibeItemRecord;
    readonly mergeWait: VibeItemMergeWait | null;
    readonly wake: boolean;
  },
  VibeError | ProjectionRepositoryError
> =>
  Effect.gen(function* () {
    const { store, itemId, now, addSystemNote } = input;
    const itemOption = yield* store.getItem(itemId);
    if (Option.isNone(itemOption)) {
      return yield* new VibeNotFoundError({
        detail: `Vibe item "${itemId}" was not found.`,
      });
    }
    const item = itemOption.value;
    if (item.status !== "waiting-merge") {
      return yield* new VibeInvalidRequestError({
        detail: "This item is not currently waiting on another item to merge.",
      });
    }
    const waitOption = yield* store.getMergeWait(item.itemId);
    if (Option.isNone(waitOption)) {
      const bounds = yield* store.queuePositionBounds(item.projectId);
      const frontPosition = bounds.min === null ? 1 : bounds.min - 1;
      const queued: VibeItemRecord = {
        ...item,
        status: "queued",
        position: frontPosition,
        attention: null,
        promptMessageId: null,
        promptText: null,
        promptDispatchedAt: null,
        promptAttempts: 0,
        updatedAt: now,
      };
      yield* store.saveItem(queued);
      yield* addSystemNote(
        queued,
        "Owner cleared stale merge wait; returned item to the front of the queue.",
      );
      return { item: queued, mergeWait: null, wake: true };
    }

    const wait = waitOption.value;
    const liveTarget = Option.getOrNull(yield* store.getItem(wait.targetItemId));
    const targetTitle = clipTitle(liveTarget?.title ?? wait.targetItemTitle);
    if (wait.state === "ready") {
      return {
        item,
        mergeWait: toVibeItemMergeWait(wait, targetTitle),
        wake: true,
      };
    }

    yield* store.updateMergeWait({
      itemId: wait.itemId,
      targetItemTitle: targetTitle,
      state: "ready",
      resolution: "cleared",
      mergedCommit: null,
      mergedBranch: null,
      readyAt: now,
    });
    yield* addSystemNote(
      item,
      `Owner cleared merge wait on "${targetTitle}" (${wait.targetItemId}). Taking the next free slot.`,
    );
    const updatedRow: VibeMergeWaitRow = {
      ...wait,
      targetItemTitle: targetTitle,
      state: "ready",
      resolution: "cleared",
      mergedCommit: null,
      mergedBranch: null,
      readyAt: now,
    };
    return {
      item,
      mergeWait: toVibeItemMergeWait(updatedRow, targetTitle),
      wake: true,
    };
  });

export const readWorkerMergeWaitStatus = (input: {
  readonly store: VibeStoreShape;
  readonly threadId: ThreadId;
}): Effect.Effect<MergeWaitStatusResult, VibeError | ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, threadId } = input;
    const itemOption = yield* store.getItemByWorkerThread(threadId);
    if (Option.isNone(itemOption)) {
      return yield* new VibeInvalidRequestError({
        detail: "This chat is not bound to an active Vibe worker item.",
      });
    }
    const item = itemOption.value;
    const waitOption = yield* store.getMergeWait(item.itemId);
    if (Option.isNone(waitOption)) {
      return {
        status: "idle",
        detail: "This item is not currently waiting on any item to merge.",
      };
    }
    const wait = waitOption.value;
    const liveTarget = Option.getOrNull(yield* store.getItem(wait.targetItemId));
    const targetTitle = liveTarget?.title ?? wait.targetItemTitle;
    const targetStatus = liveTarget?.status ?? null;
    const mergedCommit = wait.mergedCommit ?? liveTarget?.mergedCommit ?? null;
    const mergedBranch = wait.mergedBranch ?? liveTarget?.baseBranch ?? null;

    if (wait.state === "ready") {
      return {
        status: "ready",
        targetItemId: wait.targetItemId,
        targetItemTitle: targetTitle,
        targetItemStatus: targetStatus,
        reason: wait.reason,
        mergedCommit,
        mergedBranch,
        detail: `Merge wait on "${targetTitle}" (${wait.targetItemId}) is ready to resume (${wait.resolution ?? "ready"}) and will take the next free slot.`,
      };
    }

    return {
      status: "waiting",
      targetItemId: wait.targetItemId,
      targetItemTitle: targetTitle,
      targetItemStatus: targetStatus,
      reason: wait.reason,
      mergedCommit,
      mergedBranch,
      detail: `Waiting on "${targetTitle}" (${wait.targetItemId}, currently ${targetStatus ?? "missing"}) to merge${wait.reason ? `: ${wait.reason}` : ""}.`,
    };
  });
