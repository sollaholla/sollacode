import type { VibeItem, VibeItemId, VibeReleaseHistoryEntry } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { groupReleasesByItem, groupRowsByItem, keepEqualEntries } from "./vibeCardLists";

const row = (id: string, itemId: string) => ({ id, itemId: itemId as VibeItemId });

describe("groupRowsByItem", () => {
  it("keeps an item's array until one of its own rows changes", () => {
    const a1 = row("a1", "a");
    const b1 = row("b1", "b");
    const before = groupRowsByItem([a1, b1]);
    const added = groupRowsByItem([a1, b1, row("b2", "b")], before);
    expect(added.get("a" as VibeItemId)).toBe(before.get("a" as VibeItemId));
    expect(added.get("b" as VibeItemId)?.map(({ id }) => id)).toEqual(["b1", "b2"]);

    const edited = groupRowsByItem([{ ...a1 }, b1], before);
    expect(edited.get("a" as VibeItemId)).not.toBe(before.get("a" as VibeItemId));
    expect(edited.get("b" as VibeItemId)).toBe(before.get("b" as VibeItemId));

    expect(groupRowsByItem([b1], before).has("a" as VibeItemId)).toBe(false);
  });
});

describe("keepEqualEntries", () => {
  it("keeps equal values as they were, and takes changed, new and removed ones", () => {
    const before = new Map([
      ["a", { title: "Add login", pending: false }],
      ["b", { title: "Fix header", pending: false }],
      ["c", { title: "Old", pending: false }],
    ]);
    const kept = keepEqualEntries(
      new Map([
        ["a", { title: "Add login", pending: false }],
        ["b", { title: "Fix header", pending: true }],
        ["d", { title: "New", pending: false }],
      ]),
      before,
    );
    expect(kept.get("a")).toBe(before.get("a"));
    expect(kept.get("b")).toEqual({ title: "Fix header", pending: true });
    expect([...kept.keys()]).toEqual(["a", "b", "d"]);
  });
});

describe("groupReleasesByItem", () => {
  const release = (releaseId: string, ...itemIds: ReadonlyArray<string>) =>
    ({ releaseId, itemIds }) as unknown as VibeReleaseHistoryEntry;
  const item = (itemId: string, recoveryOf?: string) =>
    ({
      itemId,
      deployRecovery: recoveryOf === undefined ? null : { releaseId: recoveryOf },
    }) as unknown as VibeItem;
  const releasesOf = (groups: ReturnType<typeof groupReleasesByItem>, itemId: string) =>
    groups.get(itemId as VibeItemId)?.map(({ releaseId }) => releaseId);

  it("gives an item its own releases and the one its deploy recovery is about", () => {
    const groups = groupReleasesByItem(
      [release("r1", "a"), release("r2", "a", "b"), release("r3", "b")],
      [item("a"), item("b"), item("fix", "r2"), item("lost", "gone"), item("b", "r3")],
    );
    expect(releasesOf(groups, "a")).toEqual(["r1", "r2"]);
    expect(releasesOf(groups, "b")).toEqual(["r2", "r3"]);
    expect(releasesOf(groups, "fix")).toEqual(["r2"]);
    expect(releasesOf(groups, "lost")).toBeUndefined();
  });

  it("keeps an item's array while another item's release changes", () => {
    const first = release("r1", "a");
    const items = [item("a"), item("b")];
    const before = groupReleasesByItem([first, release("r2", "b")], items);
    const after = groupReleasesByItem([first, release("r2", "b")], items, before);
    expect(after.get("a" as VibeItemId)).toBe(before.get("a" as VibeItemId));
    expect(after.get("b" as VibeItemId)).not.toBe(before.get("b" as VibeItemId));
  });
});
