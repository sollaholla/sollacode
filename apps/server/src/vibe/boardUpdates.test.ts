import {
  ProjectId,
  type VibeBoardPatchPart,
  type VibeBoardSnapshot,
  VibeItemId,
} from "@t3tools/contracts";
import { createVibeBoardReceiver } from "@t3tools/shared/vibeBoardPatches";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { boardUpdates, VibeBoardChangeLog, VibeBoardChangeLogs } from "./boardUpdates.ts";

const projectId = ProjectId.make("project-1");

interface Row {
  readonly id: string;
  readonly text: string;
}
interface Lists {
  readonly items: ReadonlyArray<Row>;
  readonly notes: ReadonlyArray<Row>;
  readonly reviews: ReadonlyArray<Row>;
  readonly recentReleases: ReadonlyArray<Row>;
}
const EMPTY: Lists = { items: [], notes: [], reviews: [], recentReleases: [] };

/** Only ids and size matter to the change log, so rows carry little else. */
const snapshotOf = (lists: Partial<Lists>, updatedAt = "t0") => {
  const all = { ...EMPTY, ...lists };
  return {
    board: { projectId, updatedAt },
    usesWorktrees: true,
    items: all.items.map(({ id, text }) => ({ itemId: id, description: text })),
    notes: all.notes.map(({ id, text }) => ({ noteId: id, text })),
    reviews: all.reviews.map(({ id, text }) => ({ reviewId: id, itemId: "item-1", text })),
    recentReleases: all.recentReleases.map(({ id, text }) => ({ releaseId: id, text })),
  } as unknown as VibeBoardSnapshot;
};
const rows = (count: number, size: number, prefix = "item"): ReadonlyArray<Row> =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    text: `${index}`.padEnd(size, "x"),
  }));
const bytes = (parts: ReadonlyArray<VibeBoardPatchPart>) => JSON.stringify(parts).length;

/** A repeatable stand-in for Math.random. */
const sequence = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
};

describe("VibeBoardChangeLog", () => {
  it("splits a large board so no message can fill a slow link", () => {
    const board = snapshotOf({ items: rows(235, 6_000), notes: rows(500, 2_000, "note") });
    const { parts } = new VibeBoardChangeLog().patch(board, null);
    expect(bytes(parts)).toBeGreaterThan(2_300_000);
    for (const part of parts) expect(JSON.stringify(part).length).toBeLessThan(150_000);
    expect(parts.map((part) => part.part)).toEqual(parts.map((_, index) => index));
    expect(parts.filter((part) => part.last)).toEqual([parts.at(-1)]);
  });

  it("sends one changed item at the same cost however large the board is", () => {
    const cost = (count: number) => {
      const log = new VibeBoardChangeLog();
      const items = rows(count, 5_000);
      const { revision } = log.patch(snapshotOf({ items }), null);
      const edited = items.map((row, index) => (index === 3 ? { ...row, text: "edited" } : row));
      return bytes(log.patch(snapshotOf({ items: edited }), revision).parts);
    };
    expect(cost(1_000)).toBe(cost(10));
    expect(cost(1_000)).toBeLessThan(1_000);
  });

  it("rebuilds the exact board through edits, moves, removals and missed updates", () => {
    const random = sequence(20261222);
    const log = new VibeBoardChangeLog();
    const phone = createVibeBoardReceiver();
    let lists: Lists = { ...EMPTY, items: rows(30, 20_000), notes: rows(40, 5_000, "note") };
    let created = 0;
    const mutate = (list: ReadonlyArray<Row>) => {
      const next = [...list];
      const at = Math.floor(random() * next.length);
      const roll = random();
      if (roll < 0.3 && next.length > 0) next[at] = { ...next[at]!, text: `edit ${random()}` };
      else if (roll < 0.5) next.splice(at, 1);
      else if (roll < 0.8) next.splice(at, 0, { id: `new-${created++}`, text: "new" });
      else if (next.length > 1) next.push(...next.splice(at, 1));
      return next;
    };
    for (let step = 0; step < 400; step += 1) {
      lists = {
        items: mutate(lists.items),
        notes: mutate(lists.notes),
        reviews: mutate(lists.reviews),
        recentReleases: mutate(lists.recentReleases),
      };
      const board = snapshotOf(lists, `t${step % 7}`);
      // Another client is kept up to date at every step; this one misses most.
      log.patch(board, null);
      if (random() < 0.6) continue;
      const resume = phone.request({ projectId }).patches?.resume;
      const { parts } = log.patch(board, resume?.revision ?? null);
      // Sometimes the connection drops partway; the next request starts over.
      if (parts.length > 1 && random() < 0.3) {
        expect(phone.receive(parts[0]!)).toBeNull();
        continue;
      }
      const results = parts.map(phone.receive);
      expect(results.slice(0, -1).every((result) => result === null)).toBe(true);
      expect(results.at(-1)).toEqual(board);
    }
  });

  it("sends everything again once it can no longer list what was removed", () => {
    const log = new VibeBoardChangeLog();
    const { revision } = log.patch(snapshotOf({ notes: rows(6_000, 1, "note") }), null);
    log.patch(snapshotOf({}), revision);
    expect(log.patch(snapshotOf({}), revision).parts[0]!.since).toBeNull();
  });
});

describe("boardUpdates", () => {
  const watch = (
    input: Omit<Parameters<typeof boardUpdates>[1], "projectId">,
    logs: VibeBoardChangeLogs,
    boards: ReadonlyArray<VibeBoardSnapshot>,
  ) =>
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<{ readonly snapshot: VibeBoardSnapshot }>();
      const seen = yield* Queue.unbounded<ReadonlyArray<unknown>>();
      yield* boardUpdates(Stream.fromQueue(queue), { projectId, ...input }, logs).pipe(
        Stream.chunks,
        Stream.runForEach((chunk) => Queue.offer(seen, chunk)),
        Effect.forkScoped,
      );
      const received: Array<ReadonlyArray<unknown>> = [];
      for (const snapshot of boards) {
        yield* Queue.offer(queue, { snapshot });
        received.push(yield* Queue.take(seen));
      }
      return received;
    }).pipe(Effect.scoped);

  it.effect("keeps sending whole snapshots to clients that do not ask for patches", () =>
    Effect.gen(function* () {
      const boards = [snapshotOf({ items: rows(1, 5) }), snapshotOf({ items: rows(2, 5) })];
      const received = yield* watch({}, new VibeBoardChangeLogs(), boards);
      expect(received).toEqual(boards.map((snapshot) => [{ kind: "snapshot", snapshot }]));
    }),
  );

  it.effect("continues from the revision a reconnecting client holds", () =>
    Effect.gen(function* () {
      const logs = new VibeBoardChangeLogs();
      const phone = createVibeBoardReceiver();
      const before = snapshotOf({ items: rows(3, 20) });
      const after = snapshotOf({ items: rows(4, 20) });
      const [[whole]] = (yield* watch(phone.request({ projectId }), logs, [before])) as [
        [VibeBoardPatchPart],
      ];
      expect(phone.receive(whole)).toEqual(before);

      const [[missed]] = (yield* watch(phone.request({ projectId }), logs, [after])) as [
        [VibeBoardPatchPart],
      ];
      expect(missed.items?.upserts.map(({ index }) => index)).toEqual([3]);
      expect(phone.receive(missed)).toEqual(after);

      // Nothing changed: still answered, so the client knows it is current.
      const [[same]] = (yield* watch(phone.request({ projectId }), logs, [after])) as [
        [VibeBoardPatchPart],
      ];
      expect(same).toMatchObject({ last: true, since: missed.revision });
      expect(same.items).toBeUndefined();
      expect(phone.receive(same)).toEqual(after);

      // A restarted server numbers revisions afresh and sends the board again.
      const [[restarted]] = (yield* watch(phone.request({ projectId }), new VibeBoardChangeLogs(), [
        after,
      ])) as [[VibeBoardPatchPart]];
      expect(restarted.since).toBeNull();
      expect(phone.receive(restarted)).toEqual(after);
    }),
  );

  it.effect("sends each part as its own message", () =>
    Effect.gen(function* () {
      const [first] = yield* watch({ patches: {} }, new VibeBoardChangeLogs(), [
        snapshotOf({ items: rows(100, 10_000) }),
      ]);
      expect(first).toHaveLength(1);
      expect(first![0]).toMatchObject({ part: 0, last: false });
    }),
  );

  it.effect("limits a chat to its own item", () =>
    Effect.gen(function* () {
      const board = snapshotOf({
        items: rows(50, 100),
        notes: rows(5, 10, "note"),
        reviews: rows(2, 10, "review"),
      });
      const [[only]] = (yield* watch(
        { itemId: VibeItemId.make("item-1") },
        new VibeBoardChangeLogs(),
        [board],
      )) as [[{ readonly snapshot: VibeBoardSnapshot }]];
      expect(only.snapshot.items.map((item) => item.itemId)).toEqual(["item-1"]);
      expect(only.snapshot.reviews).toHaveLength(2);
      expect(only.snapshot.notes).toEqual([]);
    }),
  );
});
