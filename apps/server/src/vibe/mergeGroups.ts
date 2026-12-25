import {
  VIBE_MERGE_GROUP_MAX_ITEMS,
  VIBE_MERGE_RESOLUTION_DETAIL_MAX_LENGTH,
  VibeInvalidRequestError,
  VibeNotFoundError,
  type IsoDateTime,
  type ProjectId,
  type VibeError,
  type VibeItemId,
  type VibeItemSetMergeGroupInput,
  type VibeMergeAfter,
  type VibeMergeGroup,
} from "@t3tools/contracts";
import {
  isVibeContained,
  isVibeContainedUnreviewedBroken,
  vibeContainedIn,
  vibeRecoveryAwaitsRedeploy,
} from "@t3tools/shared/vibe";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectionRepositoryError } from "../persistence/Errors.ts";
import type {
  VibeItemRecord,
  VibeMergeGroupRecord,
  VibeStoreShape,
} from "../persistence/Services/VibeStore.ts";
import {
  clipTitle,
  findMergeWaitCycle,
  isVibeItemCancelled,
  listMergeWaitGraph,
} from "./mergeWaits.ts";

/** A merge group with its tickets, oldest first. */
export interface MergeGroupState {
  readonly group: VibeMergeGroupRecord;
  readonly members: ReadonlyArray<VibeItemRecord>;
}

type AddSystemNote = (
  item: VibeItemRecord,
  text: string,
) => Effect.Effect<void, ProjectionRepositoryError>;

export const listMergeGroupStates = (store: VibeStoreShape, projectId?: ProjectId) =>
  Effect.gen(function* () {
    const groups = yield* store.listMergeGroups(projectId);
    if (groups.length === 0) return [];
    const items = yield* store.listMergeGroupItems(projectId);
    return groups.map(
      (group): MergeGroupState => ({
        group,
        members: items.filter((item) => item.mergeGroupId === group.groupId),
      }),
    );
  });

/** The group `item` merges with, or `null`. */
export const loadMergeGroup = (
  store: VibeStoreShape,
  item: Pick<VibeItemRecord, "projectId" | "mergeGroupId">,
) =>
  item.mergeGroupId == null
    ? Effect.succeed(null)
    : Effect.map(
        listMergeGroupStates(store, item.projectId),
        (states) => states.find(({ group }) => group.groupId === item.mergeGroupId) ?? null,
      );

/** Whether a ticket passed its review and only waits for its group or the release approval. */
export const isMergeGroupMemberReady = (item: VibeItemRecord) =>
  item.status === "ready-to-release" && item.mergeAfter == null;

export const isMergeGroupReady = ({ members }: MergeGroupState) =>
  members.length > 1 && members.every(isMergeGroupMemberReady);

/** The branch is about to take the group's work, or already has it and this is not recorded yet. */
export const isMergeGroupLanding = ({ group }: Pick<MergeGroupState, "group">) =>
  group.candidate?.landingAt !== undefined;

/** Every title, quoted for a sentence: `"A"`, `"A" and "B"`, or `"A", "B" and "C"`. */
export const quotedTitles = (items: ReadonlyArray<Pick<VibeItemRecord, "title">>) => {
  const titles = items.map(({ title }) => `"${clipTitle(title)}"`);
  return titles.length < 2
    ? titles.join("")
    : `${titles.slice(0, -1).join(", ")} and ${titles.at(-1)}`;
};

/** The titles of the tickets `item` merges with, quoted for a sentence. */
export const mergeGroupOthers = (
  { members }: Pick<MergeGroupState, "members">,
  item: Pick<VibeItemRecord, "itemId">,
) => quotedTitles(members.filter(({ itemId }) => itemId !== item.itemId));

/** The commit each ticket contributed to the group's candidate. */
export const groupCommits = ({ group, members }: MergeGroupState) =>
  members.flatMap((item) => {
    const merged = group.candidate?.members.find(({ itemId }) => itemId === item.itemId);
    return merged === undefined ? [] : [{ item, commit: merged.commit }];
  });

/** Tells a Builder which commits its ticket was checked with, so it can reproduce a problem. */
export const describeGroupMates = (
  { group, members }: MergeGroupState,
  item: Pick<VibeItemRecord, "itemId">,
) => {
  const commits = new Map(
    group.candidate?.members.map(({ itemId, commit }) => [itemId, commit] as const),
  );
  const mates = members
    .filter(({ itemId }) => itemId !== item.itemId)
    .map(({ itemId, title }) => {
      const commit = commits.get(itemId);
      return `"${clipTitle(title).slice(0, 80)}"${commit === undefined ? "" : ` (commit ${commit})`}`;
    });
  return `This ticket merges together with ${mates.join(", ")}. They were checked as one combined state. Merge a commit above into your branch only if the fix needs it.`;
};

const CONFLICT_FILES_SHOWN = 50;

/** Tells a Builder how to fit its ticket to the tickets merged before it, which it conflicts with. */
export const describeGroupConflict = (input: {
  readonly files: ReadonlyArray<string>;
  readonly earlier: ReadonlyArray<{ readonly title: string; readonly commit: string }>;
}) => {
  const more = input.files.length - CONFLICT_FILES_SHOWN;
  return [
    "This ticket lands in one step with other tickets, and it conflicts with their work, not with the target branch. Theirs:",
    ...input.earlier.map(
      ({ title, commit }) => `- "${clipTitle(title).slice(0, 80)}": commit ${commit}`,
    ),
    "Conflicting files:",
    ...input.files.slice(0, CONFLICT_FILES_SHOWN).map((file) => `- ${file.slice(0, 200)}`),
    ...(more > 0 ? [`- …and ${more} more`] : []),
    "Merge the commit it conflicts with into your branch as a normal merge commit and resolve these files so that both tickets keep what they intended. Change nothing else of theirs.",
  ]
    .join("\n")
    .slice(0, VIBE_MERGE_RESOLUTION_DETAIL_MAX_LENGTH);
};

export const toVibeMergeGroup = ({ group, members }: MergeGroupState): VibeMergeGroup => ({
  groupId: group.groupId,
  members: members.map((member) => ({
    itemId: member.itemId,
    title: clipTitle(member.title),
    ready: member.status === "merging" || isMergeGroupMemberReady(member),
  })),
  ...(group.reason === null ? {} : { reason: group.reason }),
  ...(group.setBy === null ? {} : { setBy: group.setBy }),
  setAt: group.setAt,
  ...(members.some((member) => member.status === "merging") || isMergeGroupLanding({ group })
    ? { merging: true }
    : {}),
});

/** Every grouped ticket's client-facing group, by ticket. */
export const mergeGroupsByItem = (states: ReadonlyArray<MergeGroupState>) =>
  new Map(
    states.flatMap((state) => {
      const view = toVibeMergeGroup(state);
      return state.members.map(({ itemId }) => [itemId, view] as const);
    }),
  );

/** Why a ticket cannot merge together with others, whatever the others are, or `null`. */
const mergeGroupRefusal = (item: VibeItemRecord): string | null => {
  const name = `"${item.title}"`;
  if (item.status === "done" || vibeRecoveryAwaitsRedeploy(item)) {
    return `${name} is already merged or done.`;
  }
  if (isVibeItemCancelled(item)) return `${name} was given up. Retry it first.`;
  if (item.deployRecovery) {
    return `${name} repairs a failed deploy and has to merge on its own.`;
  }
  if (item.schedule != null && item.schedule.kind !== "once") {
    return `${name} runs on a repeating schedule, so it cannot wait for other tickets.`;
  }
  if (isVibeContained(item)) {
    return `${name} is contained in "${vibeContainedIn(item)?.target.title}", so it has nothing of its own to merge. Take that mark off first.`;
  }
  // Joining a group would put it in Staged as passed work.
  if (isVibeContainedUnreviewedBroken(item)) {
    return `${name} has not passed its review yet. Retry it first, which puts it back in the queue.`;
  }
  return null;
};

/**
 * Loads the tickets of a requested group, oldest first, and refuses the ones that cannot merge
 * together. The caller checks their repositories and branches.
 */
export const resolveMergeGroupMembers = (input: {
  readonly store: VibeStoreShape;
  readonly item: VibeItemRecord;
  readonly request: Pick<VibeItemSetMergeGroupInput, "itemIds">;
}): Effect.Effect<ReadonlyArray<VibeItemRecord>, VibeError | ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, item, request } = input;
    const refuse = (detail: string) => Effect.fail(new VibeInvalidRequestError({ detail }));
    const members = [item];
    for (const itemId of new Set(request.itemIds)) {
      if (itemId === item.itemId) continue;
      const member = Option.getOrNull(yield* store.getItem(itemId));
      if (member === null) {
        return yield* new VibeNotFoundError({
          detail: `Ticket "${itemId}" was not found on this board.`,
        });
      }
      if (member.projectId !== item.projectId) {
        return yield* refuse(
          `"${member.title}" is on another board. Only tickets on the same board can merge together.`,
        );
      }
      if (member.mergeGroupId != null && member.mergeGroupId !== item.mergeGroupId) {
        const others = yield* loadMergeGroup(store, member);
        return yield* refuse(
          `"${member.title}" already merges together with ${others === null ? "other tickets" : mergeGroupOthers(others, member)}. Undo that group first.`,
        );
      }
      members.push(member);
    }
    if (members.length < 2) {
      return yield* refuse("Choose at least one other ticket to merge together with.");
    }
    if (members.length > VIBE_MERGE_GROUP_MAX_ITEMS) {
      return yield* refuse(`At most ${VIBE_MERGE_GROUP_MAX_ITEMS} tickets can merge together.`);
    }
    for (const member of members) {
      const refusal = mergeGroupRefusal(member);
      if (refusal !== null) return yield* refuse(refusal);
    }
    yield* refuseMergeGroupCycle(store, members);
    return members.toSorted(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.itemId.localeCompare(b.itemId),
    );
  });

/** Refuses a group whose tickets would wait for each other, directly or through other tickets. */
const refuseMergeGroupCycle = (
  store: VibeStoreShape,
  members: ReadonlyArray<VibeItemRecord>,
): Effect.Effect<void, VibeInvalidRequestError | ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const [first] = members;
    if (first === undefined) return;
    const { edges, titleOf } = yield* listMergeWaitGraph(store, first.projectId, members);
    for (const edge of edges) {
      if (edge.itemId !== first.itemId || edge.state !== "waiting") continue;
      if (edge.targetItemId === edge.itemId) {
        return yield* new VibeInvalidRequestError({
          detail:
            "One of these tickets waits for another one of them to merge first. End that wait or lift that hold, then merge them together.",
        });
      }
      const cycle = findMergeWaitCycle(edges, edge.itemId, edge.targetItemId);
      if (cycle === null) continue;
      return yield* new VibeInvalidRequestError({
        detail: `These tickets cannot merge together, because they would wait for themselves: ${cycle
          .map((id) => `"${titleOf(id)}"`)
          .join(" -> ")}. Lift the hold or end the wait between them first.`,
      });
    }
  });

/**
 * Takes a deleted or given-up ticket out of its group. The others must not land without it by
 * themselves, so each gets a merge hold on it that can no longer be met: that takes a staged
 * ticket to Needs you at once, and one still being built when it has passed. They stay a group
 * if there are at least two. Runs inside the caller's transaction.
 */
export const loseMergeGroupMemberTx = (input: {
  readonly store: VibeStoreShape;
  readonly now: IsoDateTime;
  readonly state: MergeGroupState;
  readonly lost: VibeItemRecord;
  readonly addSystemNote: AddSystemNote;
}): Effect.Effect<void, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, now, state, lost, addSystemNote } = input;
    const rest = state.members.filter(({ itemId }) => itemId !== lost.itemId);
    yield* store.setMergeGroup(lost.itemId, null);
    const target = { itemId: lost.itemId, title: clipTitle(lost.title), state: "gone" as const };
    for (const item of rest) {
      const held = item.mergeAfter;
      const stillHeld = held != null && held.metAt === undefined ? held : null;
      const targets =
        stillHeld?.condition.kind === "items"
          ? stillHeld.condition.targets.filter(({ itemId }) => itemId !== lost.itemId)
          : [];
      const hold: VibeMergeAfter = {
        ...(stillHeld ?? (state.group.setBy === null ? {} : { setBy: state.group.setBy })),
        condition: { kind: "items", targets: [...targets, target] },
        // The approval it already has stands once someone lets it go on.
        mergeWhenMet: item.releaseApprovedAt != null || held?.mergeWhenMet === true,
        setAt: now,
        mergedTogether: true,
      };
      yield* store.setMergeAfter(item.itemId, hold);
      yield* addSystemNote(
        item,
        `"${lost.title}" was deleted or given up, and this ticket was to merge together with it.${
          item.status === "ready-to-release" ? "" : " The work carries on; the merge will need you."
        }`,
      );
    }
    if (rest.length < 2) yield* store.deleteMergeGroup(state.group.groupId);
  });

/**
 * Keeps every merge group in step with its tickets: one that was given up leaves it, and a group
 * with fewer than two tickets left is over. Returns the boards it changed.
 */
export const reconcileMergeGroupsTx = (input: {
  readonly store: VibeStoreShape;
  readonly now: IsoDateTime;
  readonly projectId?: ProjectId;
  readonly addSystemNote: AddSystemNote;
}): Effect.Effect<ReadonlySet<ProjectId>, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, now, projectId, addSystemNote } = input;
    const changedProjects = new Set<ProjectId>();
    for (const state of yield* listMergeGroupStates(store, projectId)) {
      const { group, members } = state;
      if (isMergeGroupLanding(state)) continue;
      const lost = members.find(isVibeItemCancelled);
      if (lost !== undefined) {
        changedProjects.add(group.projectId);
        yield* loseMergeGroupMemberTx({ store, now, state, lost, addSystemNote });
        continue;
      }
      if (members.length > 1) continue;
      changedProjects.add(group.projectId);
      for (const item of members) {
        yield* releaseFromMergeGroupTx({ store, now, item, by: group.setBy ?? undefined });
        yield* addSystemNote(
          item,
          "The other tickets it was to merge together with are merged already, so it merges on its own.",
        );
      }
      yield* store.deleteMergeGroup(group.groupId);
    }
    return changedProjects;
  });

/**
 * Makes a ticket an ordinary one again. A staged ticket gets a merge hold that is met already,
 * so it moves on under the board's normal approval like any held ticket whose hold ended.
 */
export const releaseFromMergeGroupTx = (input: {
  readonly store: VibeStoreShape;
  readonly now: IsoDateTime;
  readonly item: VibeItemRecord;
  readonly by?: VibeMergeAfter["setBy"];
}): Effect.Effect<void, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, now, item, by } = input;
    yield* store.setMergeGroup(item.itemId, null);
    if (item.status !== "ready-to-release" || item.mergeAfter != null) return;
    yield* store.setMergeAfter(item.itemId, {
      condition: { kind: "release" },
      mergeWhenMet: item.releaseApprovedAt != null,
      ...(by === undefined ? {} : { setBy: by }),
      setAt: now,
      metAt: now,
    });
  });

/** Whether the group's candidate still holds exactly these tickets. */
export const mergeGroupCandidateCovers = ({ group, members }: MergeGroupState) => {
  const merged = new Set<VibeItemId>(group.candidate?.members.map(({ itemId }) => itemId));
  return merged.size === members.length && members.every(({ itemId }) => merged.has(itemId));
};
