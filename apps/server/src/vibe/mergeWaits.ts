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
  type VibeActor,
  type VibeItemSetMergeAfterInput,
  type VibeItemStatus,
  type VibeMergeAfter,
  type VibeMergeAfterTarget,
} from "@t3tools/contracts";
import {
  formatVibeMergeAfterLabel,
  formatVibeTitles,
  isVibeContained,
  isVibeMergeAfterBroken,
  vibeContainedIn,
  vibeRecoveryAwaitsRedeploy,
} from "@t3tools/shared/vibe";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectionRepositoryError } from "../persistence/Errors.ts";
import type {
  VibeItemRecord,
  VibeMergeWaitRow,
  VibeStoreShape,
} from "../persistence/Services/VibeStore.ts";
import { extractQueuedSteeringSection } from "./vibePrompts.ts";

/**
 * How long a merge may fail to get going, on something that should clear by itself, before its
 * ticket goes to Needs you with Retry merge.
 */
export const VIBE_MERGE_STALL_MS = 30 * 60_000;

/** The reason a merge failed, in one short line for the owner. */
export const describeMergeFailure = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  const detail =
    typeof error === "object" && error !== null && "detail" in error
      ? String(error.detail)
      : error instanceof Error
        ? error.message
        : String(error);
  return detail.replace(/\s+/gu, " ").slice(0, 400);
};

export function clipTitle(title: string): string {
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

/** Whether work that waits on this item's merge can go ahead. */
export const hasLanded = (item: VibeItemRecord) =>
  item.status === "done" || vibeRecoveryAwaitsRedeploy(item);

/** What a landed item merged and where, or `null` when it finished without merging anything. */
const landedCommitOf = ({ mergedCommit, baseBranch }: VibeItemRecord) =>
  mergedCommit && baseBranch ? { commit: mergedCommit, branch: baseBranch } : null;

/** How long to wait after Git failed to check a contained ticket: 1 to 30 minutes. */
const containedCheckDelayMs = (attempts: number) =>
  Math.min(30, 2 ** Math.min(attempts - 1, 5)) * 60_000;

/** Whether Git should check a contained ticket now: the other ticket landed, and no wait is on. */
export function isContainedCheckDue(item: VibeItemRecord, nowMs: number): boolean {
  const contained = isVibeContained(item) ? vibeContainedIn(item) : null;
  if (!contained?.landed) return false;
  const { checkFailed } = contained;
  return (
    checkFailed === undefined ||
    nowMs >= Date.parse(checkFailed.at) + containedCheckDelayMs(checkFailed.attempts)
  );
}

/** A UTC time for notes and chats, which have no viewer whose time zone could be used. */
export const formatUtcMinute = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/** What holds an item's merge, in words, for its notes and for chats. */
export const describeMergeAfter = (
  item: Pick<VibeItemRecord, "status">,
  mergeAfter: VibeMergeAfter,
) =>
  formatVibeMergeAfterLabel({ status: item.status, mergeAfter }, formatUtcMinute) +
  (mergeAfter.reason ? `: ${mergeAfter.reason}` : "");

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

type MergeWaitEdge = Pick<
  VibeMergeWaitRow,
  "itemId" | "targetItemId" | "targetItemTitle" | "state"
>;

type MergeWaitNode = Pick<VibeItemRecord, "itemId" | "title">;

type MergeWaitGraph = Effect.Success<ReturnType<typeof listMergeWaitGraph>>;

/**
 * Everything on a board that waits for another item to merge: Builders and held merges. Tickets
 * that merge together wait and land as one, so each group is one node, under the ID of its first
 * ticket; `grouping` adds a group that is not saved yet.
 */
export const listMergeWaitGraph = (
  store: VibeStoreShape,
  projectId: ProjectId,
  grouping: ReadonlyArray<MergeWaitNode> = [],
) =>
  Effect.gen(function* () {
    const joining = new Set(grouping.map(({ itemId }) => itemId));
    const edges = yield* listMergeWaitEdges(store, projectId, joining);
    const groups = new Map<string, Array<MergeWaitNode>>([["", [...grouping]]]);
    for (const item of yield* store.listMergeGroupItems(projectId)) {
      if (item.mergeGroupId == null || joining.has(item.itemId)) continue;
      const group = groups.get(item.mergeGroupId);
      if (group) group.push(item);
      else groups.set(item.mergeGroupId, [item]);
    }
    const nodes = new Map<VibeItemId, MergeWaitNode>();
    for (const members of groups.values()) {
      const [first] = members;
      if (first === undefined) continue;
      const node = { itemId: first.itemId, title: formatVibeTitles(members.map((m) => m.title)) };
      for (const member of members) nodes.set(member.itemId, node);
    }
    const titles = new Map<VibeItemId, string>();
    const nodeOf = (itemId: VibeItemId) => nodes.get(itemId)?.itemId ?? itemId;
    const contracted = edges.map((edge): MergeWaitEdge => {
      const targetItemId = nodeOf(edge.targetItemId);
      titles.set(targetItemId, edge.targetItemTitle);
      return { ...edge, itemId: nodeOf(edge.itemId), targetItemId };
    });
    for (const node of nodes.values()) titles.set(node.itemId, node.title);
    return {
      edges: contracted,
      nodeOf,
      titleOf: (itemId: VibeItemId) => titles.get(itemId) ?? itemId,
    };
  });

/** Whether `item` waits for this ticket because its own branch contains that ticket's work. */
export const isWaitForMergedWork = (item: VibeItemRecord, targetItemId: VibeItemId) =>
  item.mergedWork?.some(({ itemId, state }) => itemId === targetItemId && state === "told") ===
  true;

const listMergeWaitEdges = (
  store: VibeStoreShape,
  projectId: ProjectId,
  joining: ReadonlySet<VibeItemId>,
) =>
  Effect.gen(function* () {
    const edges: Array<MergeWaitEdge> = [...(yield* store.listMergeWaits(projectId))];
    for (const item of yield* store.listMergeAfterItems(projectId)) {
      const { itemId, mergeAfter } = item;
      const contained = isVibeContained(item) ? vibeContainedIn(item) : null;
      const targets =
        mergeAfter?.condition.kind === "items"
          ? mergeAfter.condition.targets
          : contained
            ? [contained.target]
            : [];
      // A ticket that was given up can be retried, and is then waited for again.
      for (const target of targets) {
        if (target.state === "landed") continue;
        // Landing in one step ends this wait; see `holdWithinGroup`.
        if (
          joining.has(itemId) &&
          joining.has(target.itemId) &&
          isWaitForMergedWork(item, target.itemId)
        ) {
          continue;
        }
        edges.push({
          itemId,
          targetItemId: target.itemId,
          targetItemTitle: target.title,
          state: "waiting",
        });
      }
    }
    return edges;
  });

/** Refuses a wait that would come back to the item it starts from, naming the circle. */
const refuseMergeWaitCycle = (
  { edges, nodeOf, titleOf }: MergeWaitGraph,
  from: MergeWaitNode,
  target: MergeWaitNode,
  advice: string,
) => {
  const [fromNode, targetNode] = [nodeOf(from.itemId), nodeOf(target.itemId)];
  if (fromNode === targetNode && from.itemId !== target.itemId) {
    return Effect.fail(
      new VibeInvalidRequestError({
        detail: `"${from.title}" and "${target.title}" merge together, so neither can wait for the other to merge. Undo their group first.`,
      }),
    );
  }
  const cycle = findMergeWaitCycle(edges, fromNode, targetNode);
  if (cycle === null) return Effect.void;
  const titles = new Map([
    [from.itemId, from.title],
    [target.itemId, target.title],
  ]);
  const chain = cycle
    .map((id) => {
      const title = titles.get(id) ?? titleOf(id);
      return title === id ? id : `"${title}" (${id})`;
    })
    .join(" -> ");
  return Effect.fail(
    new VibeInvalidRequestError({ detail: `Dependency cycle detected: ${chain}. ${advice}` }),
  );
};

/**
 * Checks whether adding a wait edge `fromItemId -> toTargetItemId` introduces a direct
 * or transitive dependency cycle among currently waiting items. An item can wait for several.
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
  const targetsByItem = new Map<VibeItemId, Array<VibeItemId>>();
  for (const wait of waits) {
    if (wait.state !== "waiting") continue;
    const targets = targetsByItem.get(wait.itemId);
    if (targets) targets.push(wait.targetItemId);
    else targetsByItem.set(wait.itemId, [wait.targetItemId]);
  }
  // Each visited item remembers who led to it, so the path can be read back.
  const reachedFrom = new Map<VibeItemId, VibeItemId>([[toTargetItemId, fromItemId]]);
  const pending = [toTargetItemId];
  for (let current = pending.shift(); current !== undefined; current = pending.shift()) {
    for (const next of targetsByItem.get(current) ?? []) {
      if (next === fromItemId) {
        const path = [current, fromItemId];
        while (path[0] !== fromItemId) path.unshift(reachedFrom.get(path[0]!)!);
        return path;
      }
      if (reachedFrom.has(next)) continue;
      reachedFrom.set(next, current);
      pending.push(next);
    }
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

/** The hold with each target's latest state, and `metAt` once its condition is met. */
const advanceMergeAfter = (
  mergeAfter: VibeMergeAfter,
  now: IsoDateTime,
  load: (itemId: VibeItemId) => Effect.Effect<VibeItemRecord | null, ProjectionRepositoryError>,
): Effect.Effect<VibeMergeAfter, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    if (mergeAfter.metAt !== undefined || mergeAfter.brokenAt !== undefined) return mergeAfter;
    const { condition } = mergeAfter;
    if (condition.kind === "time") {
      return Date.parse(condition.at) <= Date.parse(now)
        ? { ...mergeAfter, metAt: now }
        : mergeAfter;
    }
    if (condition.kind !== "items") return mergeAfter;
    const targets = yield* Effect.forEach(condition.targets, (target) =>
      target.state === "landed"
        ? Effect.succeed(target)
        : Effect.map(load(target.itemId), (live): VibeMergeAfterTarget => {
            if (live === null) return { ...target, state: "gone" };
            return {
              itemId: target.itemId,
              title: clipTitle(live.title),
              state: hasLanded(live) ? "landed" : isVibeItemCancelled(live) ? "gone" : "waiting",
            };
          }),
    );
    if (
      targets.every(
        (target, index) =>
          target.state === condition.targets[index]!.state &&
          target.title === condition.targets[index]!.title,
      ) &&
      targets.some((target) => target.state !== "landed")
    ) {
      return mergeAfter;
    }
    return {
      ...mergeAfter,
      condition: { ...condition, targets },
      ...(targets.every((target) => target.state === "landed") ? { metAt: now } : {}),
    };
  });

/** Why a hold ended, for the middle of a sentence. */
const describeHoldEnd = ({ condition }: VibeMergeAfter) => {
  switch (condition.kind) {
    case "items": {
      const landed = condition.targets.filter((target) => target.state === "landed");
      return `${formatVibeTitles(landed.map(({ title }) => `"${title}"`))} landed`;
    }
    case "time":
      return `it was held until ${formatUtcMinute(condition.at)}`;
    default:
      return "it was released";
  }
};

interface HeldItemInput {
  readonly store: VibeStoreShape;
  readonly now: IsoDateTime;
  readonly item: VibeItemRecord & { readonly mergeAfter: VibeMergeAfter };
  readonly load: (
    itemId: VibeItemId,
  ) => Effect.Effect<VibeItemRecord | null, ProjectionRepositoryError>;
  readonly addSystemNote: (
    item: VibeItemRecord,
    text: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}

/** Why a contained ticket was not closed, as its own sentence about the ticket `title`. */
export type VibeContainedStop =
  | "deleted"
  | "given-up"
  | "not-merged"
  | "other-branch"
  | "missing"
  | "uncommitted"
  | "no-own-commits";

const describeContainedStop = (reason: VibeContainedStop, title: string) => {
  switch (reason) {
    case "deleted":
      return `"${title}", which contains this ticket's work, was deleted before it landed.`;
    case "given-up":
      return `"${title}", which contains this ticket's work, was given up before it landed.`;
    case "not-merged":
      return `"${title}", which contains this ticket's work, finished without merging anything.`;
    case "other-branch":
      return `"${title}" landed on another branch than the one this ticket merges into.`;
    case "missing":
      return `"${title}" landed, but part of this ticket's work did not come along.`;
    case "uncommitted":
      return `"${title}" landed, but this ticket's worktree has work that is not committed on its branch.`;
    case "no-own-commits":
      return `"${title}" landed, but this ticket has no commits of its own to look for.`;
  }
};

/**
 * Moves a contained ticket to Needs you, because the ticket that contains it did not bring its
 * work along. Its branch, worktree, review and release approval stay. Retry merges a ticket that
 * was in Staged, and puts one from the queue back there. Runs in the caller's transaction.
 */
export const stopContainedItem = (
  input: Pick<HeldItemInput, "store" | "now" | "item" | "addSystemNote"> & {
    readonly reason: VibeContainedStop;
  },
) =>
  Effect.gen(function* () {
    const { store, now, item, reason, addSystemNote } = input;
    const contained = vibeContainedIn(item);
    if (contained === null) return;
    const gone = reason === "deleted" || reason === "given-up" || reason === "not-merged";
    const staged = item.status === "ready-to-release";
    const message = `${describeContainedStop(reason, contained.target.title)} Nothing was closed or deleted. ${
      staged
        ? "Retry merge to merge this ticket as usual"
        : "Retry puts this ticket back in the queue"
    }, or delete it if it is no longer needed.`;
    yield* store.saveItem({
      ...item,
      status: "needs-you",
      attention: {
        kind: "merge-blocked",
        message,
        at: now,
        resumeStatus: staged ? "merging" : "queued",
      },
      updatedAt: now,
    });
    yield* store.setMergeAfter(item.itemId, {
      ...item.mergeAfter,
      condition: gone
        ? { ...contained, target: { ...contained.target, state: "gone" } }
        : contained,
      brokenAt: now,
    });
    yield* addSystemNote(item, `Needs you: ${message}`);
  });

/**
 * Brings a contained ticket up to date with the ticket that contains it. Once that one landed,
 * its commit is kept here for `VibeBoards.checkContainedItem`, which asks Git. Returns whether
 * anything changed.
 */
const reconcileContainedItem = (input: HeldItemInput) =>
  Effect.gen(function* () {
    const { store, now, item, load, addSystemNote } = input;
    const contained = vibeContainedIn(item);
    if (contained === null) return false;
    const save = (mergeAfter: VibeMergeAfter | null) =>
      Effect.andThen(
        store.saveItem({ ...item, updatedAt: now }),
        store.setMergeAfter(item.itemId, mergeAfter),
      );
    // It only waits in the queue or in Staged. Anywhere else, its own work goes on again.
    if (
      item.mergeAfter.brokenAt !== undefined ||
      (item.status !== "queued" && item.status !== "ready-to-release")
    ) {
      yield* save(null);
      yield* addSystemNote(
        item,
        `No longer contained in "${contained.target.title}": this ticket's own work goes on.`,
      );
      return true;
    }
    if (contained.landed !== undefined) return false;
    const live = yield* load(contained.target.itemId);
    const title = live === null ? contained.target.title : clipTitle(live.title);
    const renamed: HeldItemInput["item"] = {
      ...item,
      mergeAfter: {
        ...item.mergeAfter,
        condition: { ...contained, target: { ...contained.target, title } },
      },
    };
    const landed = live !== null && hasLanded(live) ? landedCommitOf(live) : undefined;
    const reason =
      live === null
        ? "deleted"
        : isVibeItemCancelled(live)
          ? "given-up"
          : landed === null
            ? "not-merged"
            : null;
    if (reason !== null) {
      yield* stopContainedItem({ store, now, item: renamed, reason, addSystemNote });
      return true;
    }
    if (landed) {
      yield* save({
        ...item.mergeAfter,
        condition: {
          ...contained,
          target: { ...contained.target, title, state: "landed" },
          landed,
        },
      });
      yield* addSystemNote(
        item,
        `"${title}" landed on ${landed.branch} at ${landed.commit.slice(0, 10)}. Checking that all of this ticket's work came along.`,
      );
      return true;
    }
    if (title === contained.target.title) return false;
    yield* save(renamed.mergeAfter);
    return true;
  });

/**
 * Brings one held item up to date. A hold that is met before the item's review has passed is
 * dropped, unless it also stands for the release approval; a met hold on a Staged item is left
 * for `VibeBoards` to merge. A hold that can no longer be met needs the owner, once the merge is
 * all that is left. Returns whether anything changed.
 */
const reconcileHeldItem = (input: HeldItemInput) =>
  Effect.gen(function* () {
    const { store, now, item, load, addSystemNote } = input;
    const save = (mergeAfter: VibeMergeAfter | null, patch: Partial<VibeItemRecord> = {}) =>
      Effect.andThen(
        store.saveItem({ ...item, ...patch, updatedAt: now }),
        store.setMergeAfter(item.itemId, mergeAfter),
      );
    if (item.deployRecovery && item.mergePriority) {
      yield* save(null);
      yield* addSystemNote(
        item,
        "Ended the merge hold: this ticket now repairs a failed deploy, and the board waits for it.",
      );
      return true;
    }
    // It waits for the owner, whose Retry merge still needs the hold to start the merge.
    if (isVibeMergeAfterBroken(item)) return false;
    if (item.mergeAfter.condition.kind === "contained" && item.mergeAfter.metAt === undefined) {
      return yield* reconcileContainedItem(input);
    }
    const staged = item.status === "ready-to-release";
    const next = yield* advanceMergeAfter(item.mergeAfter, now, load);
    if (next.metAt !== undefined) {
      if (!staged && !next.mergeWhenMet) {
        yield* save(null);
        yield* addSystemNote(
          item,
          `The merge hold ended: ${describeHoldEnd(next)}. This ticket's own work carries on.`,
        );
        return true;
      }
      if (next === item.mergeAfter) return false;
      yield* save(next);
      yield* addSystemNote(item, `The merge hold ended: ${describeHoldEnd(next)}.`);
      return true;
    }
    const goneTargets =
      next.condition.kind === "items"
        ? next.condition.targets.filter((target) => target.state === "gone")
        : [];
    if (goneTargets.length > 0 && staged) {
      const names = formatVibeTitles(goneTargets.map(({ title }) => `"${title}"`));
      const lead = next.mergedTogether
        ? `This ticket was to merge together with ${names}`
        : `This merge was held until ${names} landed`;
      const inside = goneTargets.filter(({ itemId }) =>
        item.mergedWork?.some((work) => work.itemId === itemId && work.state !== "offered"),
      );
      const advice =
        inside.length > 0
          ? `This ticket's branch took in the work of ${formatVibeTitles(inside.map(({ title }) => `"${title}"`))}, so Retry merge lands that work too. To leave it out, ask the Builder to take it out first`
          : `Retry merge to go on without ${goneTargets.length === 1 ? "it" : "them"}`;
      const message = `${lead}, but ${goneTargets.length === 1 ? "that ticket was" : "those tickets were"} deleted or given up. Nothing landed. ${advice}, set a new hold, or delete the item.`;
      if (inside.length > 0) {
        yield* store.setMergedWork(
          item.itemId,
          item.mergedWork!.map((work) =>
            inside.some(({ itemId }) => itemId === work.itemId) && work.state === "contained"
              ? { ...work, state: "told" as const }
              : work,
          ),
        );
      }
      yield* save(
        { ...next, brokenAt: now },
        { status: "needs-you", attention: { kind: "merge-blocked", message, at: now } },
      );
      yield* addSystemNote(item, `Needs you: ${message}`);
      return true;
    }
    if (next === item.mergeAfter) return false;
    yield* save(next);
    const known = new Set(
      item.mergeAfter.condition.kind === "items"
        ? item.mergeAfter.condition.targets
            .filter((target) => target.state === "gone")
            .map((target) => target.itemId)
        : [],
    );
    const lost = goneTargets.filter((target) => !known.has(target.itemId));
    if (lost.length > 0 && item.status !== "needs-you") {
      yield* addSystemNote(
        item,
        `${formatVibeTitles(lost.map(({ title }) => `"${title}"`))} was deleted or given up, and this merge is held until it lands. The work carries on; the merge will need you.`,
      );
    }
    return true;
  });

/**
 * Reconciles everything that waits for another item to merge against live item states:
 * - Removes stale waits whose waiting item left `waiting-merge` or was deleted.
 * - Unblocks (`state = 'ready'`) waiters whose dependency merged/completed, was deleted,
 *   or was cancelled, recording a clear board note so nothing is ever stranded silently.
 * - Brings each merge hold up to date with its targets and the clock (`reconcileHeldItem`).
 *
 * Run it before deleting or re-queuing a landed item too, so nobody misses that landing.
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
    const heldItems = yield* store.listMergeAfterItems(projectId);
    const changedProjects = new Set<ProjectId>();
    let promotedAny = false;
    if (waits.length === 0 && heldItems.length === 0) {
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

    for (const item of heldItems) {
      const { mergeAfter } = item;
      if (mergeAfter == null) continue;
      const held = { ...item, mergeAfter };
      if (yield* reconcileHeldItem({ store, now, item: held, load: loadItem, addSystemNote })) {
        changedProjects.add(item.projectId);
      }
    }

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

      if (hasLanded(target)) {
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
    if (hasLanded(target)) {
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

    yield* refuseMergeWaitCycle(
      yield* listMergeWaitGraph(store, item.projectId),
      item,
      target,
      "Resolve the ordering conflict or proceed without waiting.",
    );

    const existing = Option.getOrNull(yield* store.getMergeWait(item.itemId));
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

/** The other ticket a hold or a containment names, refused when this item could never wait for it. */
const requireMergeTarget = (input: {
  readonly store: VibeStoreShape;
  readonly item: VibeItemRecord;
  readonly graph: MergeWaitGraph;
  readonly itemId: VibeItemId;
  readonly verb: "merge after" | "be contained in";
}): Effect.Effect<VibeItemRecord, VibeError | ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, item, graph, itemId, verb } = input;
    const refuse = (detail: string) => Effect.fail(new VibeInvalidRequestError({ detail }));
    if (itemId === item.itemId) return yield* refuse(`A ticket cannot ${verb} itself.`);
    const target = Option.getOrNull(yield* store.getItem(itemId));
    if (target === null) {
      return yield* new VibeNotFoundError({
        detail: `Target item "${itemId}" was not found on this board.`,
      });
    }
    if (target.projectId !== item.projectId) {
      return yield* refuse(
        `"${target.title}" is on another board. A ticket can only ${verb} tickets on its own board.`,
      );
    }
    if (isVibeItemCancelled(target)) {
      return yield* refuse(
        `"${target.title}" was given up and will not land unless it is retried. Choose another ticket.`,
      );
    }
    if (!hasLanded(target)) {
      yield* refuseMergeWaitCycle(
        graph,
        item,
        target,
        "Two tickets cannot wait for each other. Lift the other hold first, or choose another ticket.",
      );
    }
    return target;
  });

/**
 * Checks the ticket that is said to contain `item` and builds the mark to save. One that already
 * landed is allowed: Git checks it right away.
 */
export const buildContainedIn = (input: {
  readonly store: VibeStoreShape;
  readonly item: VibeItemRecord;
  readonly containerId: VibeItemId;
  readonly by: VibeActor;
  readonly now: IsoDateTime;
}): Effect.Effect<
  { readonly container: VibeItemRecord; readonly mergeAfter: VibeMergeAfter },
  VibeError | ProjectionRepositoryError
> =>
  Effect.gen(function* () {
    const { store, item, containerId, by, now } = input;
    const container = yield* requireMergeTarget({
      store,
      item,
      graph: yield* listMergeWaitGraph(store, item.projectId),
      itemId: containerId,
      verb: "be contained in",
    });
    const landed = hasLanded(container) ? landedCommitOf(container) : undefined;
    if (landed === null || container.workspaceKind === "folder") {
      return yield* new VibeInvalidRequestError({
        detail: `"${container.title}" ${landed === null ? "finished without merging anything" : "works in the project folder without a Git branch"}, so it cannot bring this ticket's work along. Choose another ticket.`,
      });
    }
    return {
      container,
      mergeAfter: {
        condition: {
          kind: "contained",
          target: {
            itemId: containerId,
            title: clipTitle(container.title),
            state: landed ? "landed" : "waiting",
          },
          ...(landed ? { landed } : {}),
        },
        mergeWhenMet: false,
        setBy: by,
        setAt: now,
      },
    };
  });

/**
 * Checks a requested merge hold and builds what to save. A target that already landed counts as
 * met; a hold whose targets have all landed comes back with `metAt` set.
 */
export const buildMergeAfter = (input: {
  readonly store: VibeStoreShape;
  readonly item: VibeItemRecord;
  readonly request: Pick<VibeItemSetMergeAfterInput, "condition" | "reason" | "mergeWhenMet">;
  readonly by: VibeActor;
  readonly now: IsoDateTime;
}): Effect.Effect<VibeMergeAfter, VibeError | ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, item, request, by, now } = input;
    const refuse = (detail: string) => Effect.fail(new VibeInvalidRequestError({ detail }));
    const reason = normalizeMergeWaitReason(request.reason);
    const hold = {
      ...(reason === null ? {} : { reason }),
      mergeWhenMet: request.mergeWhenMet === true,
      setBy: by,
      setAt: now,
    };
    const { condition } = request;
    if (condition.kind === "release") return { condition, ...hold };
    if (condition.kind === "time") {
      const at = /(?:Z|[+-]\d{2}:?\d{2})$/iu.test(condition.at)
        ? DateTime.make(condition.at)
        : Option.none();
      if (Option.isNone(at)) {
        return yield* refuse(
          "Give the time as an ISO date and time with its time zone, such as 2026-12-28T09:00:00-05:00.",
        );
      }
      if (at.value.epochMilliseconds <= Date.parse(now)) {
        return yield* refuse("Choose a time in the future to hold the merge until.");
      }
      return { condition: { kind: "time", at: DateTime.formatIso(at.value) }, ...hold };
    }

    const graph = yield* listMergeWaitGraph(store, item.projectId);
    const targets: Array<VibeMergeAfterTarget> = [];
    for (const itemId of new Set(condition.itemIds)) {
      const target = yield* requireMergeTarget({ store, item, graph, itemId, verb: "merge after" });
      targets.push({
        itemId,
        title: clipTitle(target.title),
        state: hasLanded(target) ? "landed" : "waiting",
      });
    }
    return {
      condition: { kind: "items", targets },
      ...hold,
      ...(targets.every((target) => target.state === "landed") ? { metAt: now } : {}),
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
