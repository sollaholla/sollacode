import type {
  VibeBoardPatchPart,
  VibeBoardSnapshot,
  VibeBoardStreamItem,
  VibeBoardSubscribeInput,
} from "@t3tools/contracts";

interface ListPatch<T> {
  readonly upserts: ReadonlyArray<{ readonly index: number; readonly value: T }>;
  readonly removed: ReadonlyArray<string>;
}

function applyListPatches<T>(
  current: ReadonlyArray<T>,
  patches: ReadonlyArray<ListPatch<T> | undefined>,
  keyOf: (value: T) => string,
): ReadonlyArray<T> {
  const dropped = new Set<string>();
  const upserts: Array<ListPatch<T>["upserts"][number]> = [];
  for (const patch of patches) {
    if (patch === undefined) continue;
    for (const key of patch.removed) dropped.add(key);
    for (const upsert of patch.upserts) {
      dropped.add(keyOf(upsert.value));
      upserts.push(upsert);
    }
  }
  if (dropped.size === 0) return current;
  const kept = current.filter((value) => !dropped.has(keyOf(value)));
  const next: Array<T> = [];
  let keptIndex = 0;
  for (const { index, value } of upserts) {
    while (next.length < index && keptIndex < kept.length) next.push(kept[keptIndex++]!);
    next.push(value);
  }
  for (; keptIndex < kept.length; keptIndex += 1) next.push(kept[keptIndex]!);
  return next;
}

/**
 * Rebuilds one Vibe board from the updates a computer sends. It outlives a
 * dropped connection, so `request` can ask for only what was missed. Older
 * computers ignore that and send whole snapshots, which replace the copy.
 */
export function createVibeBoardReceiver() {
  let held: {
    readonly epoch: string;
    readonly revision: number;
    readonly snapshot: VibeBoardSnapshot;
  } | null = null;
  let pending: Array<VibeBoardPatchPart> = [];

  const applyPending = (): VibeBoardSnapshot | null => {
    const parts = pending;
    pending = [];
    const { epoch, revision, since } = parts[0]!;
    if (since !== null && (held?.epoch !== epoch || held.revision < since)) return null;
    // Left over from a subscription that has since been replaced.
    if (held?.epoch === epoch && held.revision > revision) return null;
    const base = since === null ? null : held!.snapshot;
    const board = parts.find((part) => part.board !== undefined)?.board ?? base;
    if (board === null) return null;
    const snapshot: VibeBoardSnapshot = {
      ...board,
      items: applyListPatches(
        base?.items ?? [],
        parts.map((part) => part.items),
        (item) => item.itemId,
      ),
      notes: applyListPatches(
        base?.notes ?? [],
        parts.map((part) => part.notes),
        (note) => note.noteId,
      ),
      reviews: applyListPatches(
        base?.reviews ?? [],
        parts.map((part) => part.reviews),
        (review) => review.reviewId,
      ),
      recentReleases: applyListPatches(
        base?.recentReleases ?? [],
        parts.map((part) => part.recentReleases),
        (release) => release.releaseId,
      ),
    };
    held = { epoch, revision, snapshot };
    return snapshot;
  };

  return {
    /** The subscription input that continues from the copy held now. */
    request: (
      input: Pick<VibeBoardSubscribeInput, "projectId" | "itemId">,
    ): VibeBoardSubscribeInput => {
      pending = [];
      return {
        ...input,
        patches: held === null ? {} : { resume: { epoch: held.epoch, revision: held.revision } },
      };
    },
    /** The updated board, or `null` while an update is still arriving. */
    receive: (item: VibeBoardStreamItem): VibeBoardSnapshot | null => {
      if (item.kind === "snapshot") {
        held = null;
        pending = [];
        return item.snapshot;
      }
      if (item.part === 0) pending = [];
      const first = pending[0];
      const continues =
        item.part === pending.length &&
        (first === undefined ||
          (first.epoch === item.epoch &&
            first.revision === item.revision &&
            first.since === item.since));
      if (!continues) return null;
      pending.push(item);
      return item.last ? applyPending() : null;
    },
  };
}
