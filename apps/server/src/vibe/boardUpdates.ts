// @effect-diagnostics nodeBuiltinImport:off
import type {
  VibeBoardPatchPart,
  VibeBoardSnapshot,
  VibeBoardStreamItem,
  VibeBoardSubscribeInput,
  VibeItemId,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import * as NodeCrypto from "node:crypto";

/**
 * JSON size at which a patch part is closed. Compressed it is roughly 40 KB,
 * a few seconds even on a poor cellular link, so heartbeats get through between
 * parts. An entry larger than this travels alone.
 */
const PART_TARGET_BYTES = 128 * 1024;
/** Deletions remembered for resuming clients. Older ones force a full reload. */
const MAX_REMEMBERED_REMOVALS = 5_000;
/** Boards with a live change log. The least recently opened is dropped first. */
const MAX_BOARD_LOGS = 16;

const LISTS = ["items", "notes", "reviews", "recentReleases"] as const;
type ListName = (typeof LISTS)[number];

interface ListLog {
  /** In list order, so a reorder can be told from an edit. */
  entries: Map<string, { readonly digest: string; readonly revision: number }>;
  readonly removed: Map<string, number>;
}

type Resume = NonNullable<NonNullable<VibeBoardSubscribeInput["patches"]>["resume"]>;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const digestOf = (json: string) =>
  NodeCrypto.createHash("sha1").update(json).digest("base64").slice(0, 16);

const keyOf = (name: ListName, snapshot: VibeBoardSnapshot, index: number): string => {
  switch (name) {
    case "items":
      return snapshot.items[index]!.itemId;
    case "notes":
      return snapshot.notes[index]!.noteId;
    case "reviews":
      return snapshot.reviews[index]!.reviewId;
    case "recentReleases":
      return snapshot.recentReleases[index]!.releaseId;
  }
};

/**
 * Numbers every change to one board, so any client can be told exactly what
 * changed since the revision it holds. It keeps digests, not contents: a patch
 * is always cut from the snapshot it is made for.
 */
export class VibeBoardChangeLog {
  readonly epoch: string = NodeCrypto.randomUUID();
  private revision = 0;
  /** The oldest revision whose later removals are all still remembered. */
  private oldestResumable = 0;
  private board = { digest: "", revision: 0 };
  private readonly lists: Record<ListName, ListLog> = {
    items: { entries: new Map(), removed: new Map() },
    notes: { entries: new Map(), removed: new Map() },
    reviews: { entries: new Map(), removed: new Map() },
    recentReleases: { entries: new Map(), removed: new Map() },
  };

  /**
   * Records `snapshot` as the board's current state and returns what a client
   * holding `since` needs to match it. `null`, or a revision this log cannot
   * vouch for, yields the whole board.
   */
  patch(
    snapshot: VibeBoardSnapshot,
    since: number | null,
  ): { readonly revision: number; readonly parts: ReadonlyArray<VibeBoardPatchPart> } {
    const next = this.revision + 1;
    let changed = false;
    const { items, notes, reviews, recentReleases, ...board } = snapshot;
    const values = { items, notes, reviews, recentReleases };
    const sizes: Record<ListName, Array<number>> = {
      items: [],
      notes: [],
      reviews: [],
      recentReleases: [],
    };

    const boardDigest = digestOf(JSON.stringify(board));
    if (boardDigest !== this.board.digest) {
      this.board = { digest: boardDigest, revision: next };
      changed = true;
    }

    for (const name of LISTS) {
      const log = this.lists[name];
      const previousIndex = new Map([...log.entries.keys()].map((key, index) => [key, index]));
      const entries: ListLog["entries"] = new Map();
      let reordered = false;
      let lastKeptIndex = -1;
      for (const [index, value] of values[name].entries()) {
        const key = keyOf(name, snapshot, index);
        const json = JSON.stringify(value);
        sizes[name].push(json.length);
        const digest = digestOf(json);
        const before = log.entries.get(key);
        if (before?.digest === digest) {
          const oldIndex = previousIndex.get(key)!;
          if (oldIndex < lastKeptIndex) reordered = true;
          lastKeptIndex = oldIndex;
          entries.set(key, before);
          continue;
        }
        changed = true;
        log.removed.delete(key);
        entries.set(key, { digest, revision: next });
      }
      // Clients place changed entries by index among the ones they keep, which
      // only works while the kept ones hold their order. Resend the list if not.
      if (reordered) {
        changed = true;
        for (const [key, entry] of entries) entries.set(key, { ...entry, revision: next });
      }
      for (const key of log.entries.keys()) {
        if (entries.has(key)) continue;
        changed = true;
        log.removed.set(key, next);
      }
      while (log.removed.size > MAX_REMEMBERED_REMOVALS) {
        const [key, revision] = log.removed.entries().next().value!;
        log.removed.delete(key);
        this.oldestResumable = Math.max(this.oldestResumable, revision);
      }
      log.entries = entries;
    }
    if (changed) this.revision = next;

    const base =
      since !== null && since >= this.oldestResumable && since <= this.revision && since > 0
        ? since
        : null;
    const parts: Array<Mutable<VibeBoardPatchPart>> = [];
    let partBytes = 0;
    const openPart = (bytes: number) => {
      const current = parts.at(-1);
      if (current !== undefined && (partBytes === 0 || partBytes + bytes <= PART_TARGET_BYTES)) {
        partBytes += bytes;
        return current;
      }
      partBytes = bytes;
      const part: Mutable<VibeBoardPatchPart> = {
        kind: "patch",
        epoch: this.epoch,
        revision: this.revision,
        since: base,
        part: parts.length,
        last: false,
      };
      parts.push(part);
      return part;
    };

    const first = openPart(0);
    if (base === null || this.board.revision > base) first.board = board;
    const fill = <T>(
      name: ListName,
      list: ReadonlyArray<T>,
      put: (
        part: Mutable<VibeBoardPatchPart>,
        patch: { upserts: Array<{ index: number; value: T }>; removed: Array<string> },
      ) => void,
    ) => {
      const log = this.lists[name];
      const removed =
        base === null
          ? []
          : [...log.removed].filter(([, revision]) => revision > base).map(([key]) => key);
      let part: Mutable<VibeBoardPatchPart> | null = null;
      let upserts: Array<{ index: number; value: T }> = [];
      const use = (target: Mutable<VibeBoardPatchPart>, removals: Array<string>) => {
        if (target === part) return;
        part = target;
        upserts = [];
        put(target, { upserts, removed: removals });
      };
      if (removed.length > 0) use(openPart(removed.length * 40), removed);
      let index = 0;
      for (const { revision } of log.entries.values()) {
        if (base === null || revision > base) {
          use(openPart(sizes[name][index]!), []);
          upserts.push({ index, value: list[index]! });
        }
        index += 1;
      }
    };
    fill("items", items, (part, patch) => (part.items = patch));
    fill("notes", notes, (part, patch) => (part.notes = patch));
    fill("reviews", reviews, (part, patch) => (part.reviews = patch));
    fill("recentReleases", recentReleases, (part, patch) => (part.recentReleases = patch));
    parts.at(-1)!.last = true;
    return { revision: this.revision, parts };
  }
}

/** One log per board view, shared by every client watching it. */
export class VibeBoardChangeLogs {
  private readonly logs = new Map<string, VibeBoardChangeLog>();

  get(key: string): VibeBoardChangeLog {
    const log = this.logs.get(key) ?? new VibeBoardChangeLog();
    this.logs.delete(key);
    this.logs.set(key, log);
    if (this.logs.size > MAX_BOARD_LOGS) this.logs.delete(this.logs.keys().next().value!);
    return log;
  }
}

/** The board as a chat following one item sees it. */
export const boardForItem = (
  snapshot: VibeBoardSnapshot,
  itemId: VibeItemId,
): VibeBoardSnapshot => ({
  ...snapshot,
  items: snapshot.items.filter((item) => item.itemId === itemId),
  notes: [],
  reviews: snapshot.reviews.filter((review) => review.itemId === itemId),
  recentReleases: [],
});

/**
 * Turns whole-board snapshots into the updates one client asked for. A client
 * that falls behind only needs the newest snapshot, so older ones waiting are
 * dropped first and the patch is cut from what the client last received.
 */
export const boardUpdates = <E, R>(
  snapshots: Stream.Stream<{ readonly snapshot: VibeBoardSnapshot }, E, R>,
  input: VibeBoardSubscribeInput,
  logs: VibeBoardChangeLogs,
): Stream.Stream<VibeBoardStreamItem, E, R> => {
  const { itemId, patches } = input;
  const latest = snapshots.pipe(
    Stream.map(({ snapshot }) =>
      itemId === undefined ? snapshot : boardForItem(snapshot, itemId),
    ),
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
  );
  if (patches === undefined) {
    return latest.pipe(Stream.map((snapshot) => ({ kind: "snapshot" as const, snapshot })));
  }
  const log = logs.get(itemId === undefined ? input.projectId : `${input.projectId}:${itemId}`);
  const resume: Resume | undefined = patches.resume;
  return latest.pipe(
    Stream.mapAccum(
      () => ({ since: resume?.epoch === log.epoch ? resume.revision : null, answered: false }),
      (state, snapshot) => {
        const { revision, parts } = log.patch(snapshot, state.since);
        // The first answer goes out even when nothing changed: it tells a
        // resuming client that its copy is current.
        const unchanged = state.answered && revision === state.since;
        return [{ since: revision, answered: true }, unchanged ? [] : parts] as const;
      },
    ),
    // One part per message; otherwise they would be sent as a single batch.
    Stream.rechunk(1),
  );
};
