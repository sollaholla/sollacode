import type { IsoDateTime, VibeActor, VibeItemId, VibeMergeAfter } from "@t3tools/contracts";
import {
  formatVibeTitles,
  isVibeContained,
  isVibeMergeAfterBroken,
  isVibeMergeHeld,
  vibeContainedIn,
} from "@t3tools/shared/vibe";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectionRepositoryError } from "../persistence/Errors.ts";
import type {
  VibeItemRecord,
  VibeMergedWork,
  VibeStoreShape,
} from "../persistence/Services/VibeStore.ts";
import {
  clipTitle,
  findMergeWaitCycle,
  hasLanded,
  isVibeItemCancelled,
  isWaitForMergedWork,
  listMergeWaitGraph,
} from "./mergeWaits.ts";
import { branchHasCommit, VibeGitError, type VibeGitRunner } from "./vibeGit.ts";

/**
 * A ticket fixed to fit another one of its group contains that ticket's commits, so on its own it
 * would land the other's work too. This keeps track of such work (`VibeItemRecord.mergedWork`)
 * and makes the ticket wait for the other one wherever the two no longer land together.
 */

/** Shown on the card of a ticket that waits because of work it took in. */
const MERGED_WORK_REASON = "its branch already contains that work";

/** `item.mergedWork` with the commits its Builder is now told it may merge in, and what is in them. */
export const withMergedWork = (
  item: VibeItemRecord,
  told: ReadonlyArray<{ readonly item: VibeItemRecord; readonly commit: string }>,
): ReadonlyArray<VibeMergedWork> => {
  const work = [...(item.mergedWork ?? [])];
  const add = (entry: Pick<VibeMergedWork, "itemId" | "title" | "commit">) => {
    if (entry.itemId === item.itemId || work.some(({ commit }) => commit === entry.commit)) return;
    const { itemId, title, commit } = entry;
    work.push({ itemId, title, commit, state: "offered" });
  };
  for (const { item: other, commit } of told) {
    add({ itemId: other.itemId, title: clipTitle(other.title), commit });
    for (const entry of other.mergedWork ?? []) add(entry);
  }
  return work;
};

/**
 * Checks what `item`'s branch really contains. Work that is in the target branch by now is dropped.
 * `mates` are the tickets it leaves: commits it shares with one of them count too, also when nobody
 * told its Builder to merge them. Fails when Git cannot answer, so nothing lands on a guess.
 */
export const inspectMergedWork = Effect.fn("mergedWork.inspect")(function* (
  git: VibeGitRunner,
  input: {
    readonly repositoryRoot: string;
    readonly targetBranch: string | null;
    readonly item: VibeItemRecord;
    readonly mates: ReadonlyArray<VibeItemRecord>;
  },
): Effect.fn.Return<ReadonlyArray<VibeMergedWork>, VibeGitError> {
  const { repositoryRoot, targetBranch, item, mates } = input;
  const recorded = item.mergedWork ?? [];
  if (item.branch === null || (recorded.length === 0 && mates.length === 0)) return recorded;
  const own = item.branch;
  const has = Effect.fnUntraced(function* (branch: string, commit: string) {
    const answer = yield* branchHasCommit(git, repositoryRoot, branch, commit);
    if (answer !== null) return answer;
    return yield* new VibeGitError({
      operation: "Checking what the branch contains",
      detail: `Git could not compare ${branch} with ${commit.slice(0, 10)}.`,
    });
  });
  const landed = (commit: string) =>
    targetBranch === null ? Effect.succeed(false) : has(targetBranch, commit);

  const work: Array<VibeMergedWork> = [];
  for (const entry of recorded) {
    if (yield* landed(entry.commit)) continue;
    const inside = yield* has(own, entry.commit);
    work.push({
      ...entry,
      state: !inside ? "offered" : entry.state === "offered" ? "contained" : entry.state,
    });
  }

  /** Whether the branch was built on `commit`, instead of merging it in from elsewhere. */
  const builtOn = (branch: string, commit: string) =>
    git
      .run(repositoryRoot, [
        "rev-list",
        "--first-parent",
        `refs/heads/${branch}`,
        `^${commit}^@`,
        "--",
      ])
      .pipe(Effect.map(({ exitCode, stdout }) => exitCode === 0 && stdout.includes(commit)));
  for (const mate of mates) {
    if (
      mate.branch === null ||
      mate.itemId === item.itemId ||
      work.some(({ itemId, state }) => itemId === mate.itemId && state !== "offered")
    ) {
      continue;
    }
    const { exitCode, stdout } = yield* git.run(repositoryRoot, [
      "merge-base",
      `refs/heads/${own}`,
      `refs/heads/${mate.branch}`,
    ]);
    const shared = stdout.trim();
    if (exitCode !== 0 || shared === "") continue;
    if (yield* landed(shared)) continue;
    // Both only start from the same place.
    if (mate.baseBranch !== null && (yield* has(mate.baseBranch, shared))) continue;
    if (!(yield* builtOn(mate.branch, shared))) continue;
    // Built on by both, nobody can say whose it is: the later ticket waits for the older one.
    if ((yield* builtOn(own, shared)) && !isLater(item, mate)) continue;
    work.push({
      itemId: mate.itemId,
      title: clipTitle(mate.title),
      commit: shared,
      state: "contained",
    });
  }
  return work;
});

const isLater = (item: VibeItemRecord, other: VibeItemRecord) =>
  item.createdAt === other.createdAt
    ? item.itemId > other.itemId
    : item.createdAt > other.createdAt;

/** Whether a mark says that `other`'s work lands with one of `together`, directly or in turn. */
const isContainedInOneOf = Effect.fnUntraced(function* (
  store: VibeStoreShape,
  other: VibeItemRecord,
  together: ReadonlySet<VibeItemId>,
) {
  const seen = new Set<VibeItemId>();
  let current: VibeItemRecord | null = other;
  while (current !== null && isVibeContained(current) && !seen.has(current.itemId)) {
    seen.add(current.itemId);
    const container: VibeItemId = vibeContainedIn(current)!.target.itemId;
    if (together.has(container)) return true;
    current = Option.getOrNull(yield* store.getItem(container));
  }
  return false;
});

/**
 * Saves what `inspectMergedWork` found and, when the branch contains work of a ticket that does not
 * land together with this one, holds the merge until that ticket has landed. Work of a ticket that is
 * marked as contained in this one is meant to be there, so it holds nothing. If that can never
 * happen, a passed ticket ends in Needs you instead: `reconcileHeldItem` asks about a deleted one,
 * and two tickets that contain each other's work are asked about here. Runs inside the caller's
 * transaction, and returns whether it held or stopped the ticket.
 */
export const holdForMergedWorkTx = (input: {
  readonly store: VibeStoreShape;
  readonly now: IsoDateTime;
  readonly item: VibeItemRecord;
  readonly work: ReadonlyArray<VibeMergedWork>;
  /** The tickets that land in the same step. */
  readonly together: ReadonlySet<VibeItemId>;
  readonly by?: VibeActor;
  /** Takes a merging ticket back to Staged. */
  readonly park: (
    item: VibeItemRecord,
    now: IsoDateTime,
  ) => Effect.Effect<VibeItemRecord, ProjectionRepositoryError>;
  readonly addSystemNote: (
    item: VibeItemRecord,
    text: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}): Effect.Effect<boolean, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, now, item, work, together, by, park, addSystemNote } = input;
    if ((item.mergedWork?.length ?? 0) > 0 || work.length > 0) {
      yield* store.setMergedWork(item.itemId, work);
    }
    if (hasLanded(item) || isVibeMergeAfterBroken(item)) return false;
    const held = item.mergeAfter && isVibeMergeHeld(item) ? item.mergeAfter : null;
    // It is checked again when this hold has ended, right before it would merge.
    if (held !== null && held.condition.kind !== "items") return false;

    const landing = new Set([item.itemId, ...together]);
    const others = new Map<VibeItemId, { readonly title: string; readonly gone: boolean }>();
    for (const { itemId, title, state } of work) {
      if (state === "offered" || together.has(itemId) || others.has(itemId)) continue;
      const other = Option.getOrNull(yield* store.getItem(itemId));
      if (other !== null && hasLanded(other)) continue;
      // Bringing this work along is what its mark asks for, and it closes once this one lands.
      if (other !== null && (yield* isContainedInOneOf(store, other, landing))) continue;
      others.set(itemId, {
        title: clipTitle(other?.title ?? title),
        gone: other === null || isVibeItemCancelled(other),
      });
    }
    if (others.size === 0) return false;
    const names = formatVibeTitles([...others.values()].map(({ title }) => `"${title}"`));
    const markTold = store.setMergedWork(
      item.itemId,
      work.map((entry) =>
        entry.state === "contained" && others.has(entry.itemId)
          ? { ...entry, state: "told" as const }
          : entry,
      ),
    );

    const targets = held?.condition.kind === "items" ? held.condition.targets : [];
    const added = [...others].filter(([id]) => !targets.some(({ itemId }) => itemId === id));
    const graph = yield* listMergeWaitGraph(store, item.projectId);
    const circular = added.some(
      ([itemId, { gone }]) =>
        !gone &&
        findMergeWaitCycle(graph.edges, graph.nodeOf(item.itemId), graph.nodeOf(itemId)) !== null,
    );
    const passed = item.status === "merging" || item.status === "ready-to-release";
    // Nothing merges before it has passed, and then this is checked again.
    if (circular && !passed) return false;

    const current = item.status === "merging" ? yield* park(item, now) : item;
    const hold: VibeMergeAfter = {
      ...(held ?? (by === undefined ? {} : { setBy: by })),
      reason: held?.reason ?? MERGED_WORK_REASON,
      condition: {
        kind: "items",
        targets: [
          ...targets,
          ...added.map(([itemId, { title, gone }]) => ({
            itemId,
            title,
            state: gone ? ("gone" as const) : ("waiting" as const),
          })),
        ],
      },
      // The approval it already has stands once the wait is over.
      mergeWhenMet: item.mergeAfter?.mergeWhenMet === true || current.releaseApprovedAt != null,
      setAt: held !== null && added.length === 0 ? held.setAt : now,
    };
    if (circular) {
      const message = `This ticket and ${names} contain each other's work, so neither can merge before the other. Nothing landed. Mark them as Merge together again, or Retry merge to land this ticket now with that work in it.`;
      yield* store.saveItem({
        ...current,
        status: "needs-you",
        attention: { kind: "merge-blocked", message, at: now },
        updatedAt: now,
      });
      yield* store.setMergeAfter(item.itemId, { ...hold, brokenAt: now });
      yield* markTold;
      yield* addSystemNote(item, `Needs you: ${message}`);
      return true;
    }
    if (added.length > 0 || held?.reason === undefined) {
      yield* store.setMergeAfter(item.itemId, hold);
    }
    const untold = work.some(({ state, itemId }) => state === "contained" && others.has(itemId));
    if (added.length > 0 || untold) {
      yield* markTold;
      yield* addSystemNote(
        item,
        [...others.values()].every(({ gone }) => gone)
          ? `Its branch contains the work of ${names}, which was deleted or given up.`
          : `Its branch contains the work of ${names}, so its merge waits until that has landed.`,
      );
    }
    return added.length > 0;
  });

/**
 * `item.mergedWork` after someone ended `hold`: they were told that the branch contains that work,
 * so it no longer keeps the ticket from merging.
 */
export const acceptMergedWork = (
  item: VibeItemRecord,
  hold: VibeMergeAfter,
): ReadonlyArray<VibeMergedWork> => {
  const { condition } = hold;
  return (item.mergedWork ?? []).filter(
    ({ itemId, state }) =>
      state !== "told" ||
      condition.kind !== "items" ||
      !condition.targets.some((target) => target.itemId === itemId),
  );
};

/**
 * The hold of a ticket that joins a group with `together`, without the waits that came only from
 * work it took in from them: they land in one step now. `null` when nothing else holds it.
 */
export const holdWithinGroup = (
  item: VibeItemRecord,
  together: ReadonlySet<VibeItemId>,
): VibeMergeAfter | null => {
  const hold = item.mergeAfter ?? null;
  if (hold?.condition.kind !== "items") return hold;
  const targets = hold.condition.targets.filter(
    ({ itemId }) => !(together.has(itemId) && isWaitForMergedWork(item, itemId)),
  );
  if (targets.length === hold.condition.targets.length) return hold;
  return targets.length === 0 ? null : { ...hold, condition: { kind: "items", targets } };
};
