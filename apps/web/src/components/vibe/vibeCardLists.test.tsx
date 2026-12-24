import type { VibeItemId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { groupRowsByItem, keepEqualEntries, SteppedCards } from "./vibeCardLists";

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

describe("SteppedCards", () => {
  it("starts a long list with only its first cards", () => {
    const items = Array.from({ length: 100 }, (_, index) => index);
    const html = renderToStaticMarkup(
      <SteppedCards items={items}>{(item) => <i key={item} />}</SteppedCards>,
    );
    expect(html.match(/<i>/g)).toHaveLength(20);
  });
});
