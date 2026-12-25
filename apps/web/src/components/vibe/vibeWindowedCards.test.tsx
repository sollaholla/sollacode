// @vitest-environment happy-dom

import type { VibeItemId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useKeepCardMounted, visibleRows, WindowedCards } from "./vibeWindowedCards";

describe("visibleRows", () => {
  // Ten rows of 100 with gaps of 10: row n covers 110n to 110n + 100.
  const heights = Array.from({ length: 10 }, () => 100);
  const range = (top: number, bottom: number, overscan = 0) => {
    const { first, last } = visibleRows({ heights, gap: 10, top, bottom, overscan });
    return [first, last];
  };

  it("finds the rows at the top, in the middle and at the end", () => {
    expect(range(0, 300)).toEqual([0, 3]);
    expect(range(440, 760)).toEqual([4, 7]);
    expect(range(900, 1090)).toEqual([8, 10]);
  });

  it("leaves out rows that only touch an edge, and counts the gaps", () => {
    expect(range(100, 110)).toEqual([1, 1]);
    expect(range(99, 111)).toEqual([0, 2]);
  });

  it("adds the rows within the overscan on both sides", () => {
    expect(range(440, 760, 220)).toEqual([2, 9]);
    expect(range(0, 300, 5_000)).toEqual([0, 10]);
  });

  it("is empty while the list is off screen", () => {
    expect(range(-900, -100)).toEqual([0, 0]);
    expect(range(5_000, 5_800)).toEqual([10, 10]);
  });

  it("handles rows of different heights and an empty list", () => {
    const mixed = { heights: [50, 400, 80, 20], gap: 10, overscan: 0 };
    expect(visibleRows({ ...mixed, top: 100, bottom: 300 })).toEqual({ first: 1, last: 2 });
    expect(visibleRows({ ...mixed, top: 465, bottom: 561 })).toEqual({ first: 2, last: 4 });
    expect(visibleRows({ ...mixed, heights: [], top: 0, bottom: 300 })).toEqual({
      first: 0,
      last: 0,
    });
  });
});

describe("WindowedCards without a page layout", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const items = Array.from({ length: 100 }, (_, index) => ({
    itemId: `card-${index}` as VibeItemId,
  }));
  const mounted = () =>
    [...container.querySelectorAll<HTMLElement>("[data-item-id]")].map((row) => row.dataset.itemId);
  const render = (props: Partial<Parameters<typeof WindowedCards<(typeof items)[number]>>[0]>) =>
    act(async () =>
      root.render(
        <WindowedCards items={items} active {...props}>
          {props.children ?? ((item) => <button type="button">{item.itemId}</button>)}
        </WindowedCards>,
      ),
    );

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("starts with its first cards, and with all of them when it is not windowed", async () => {
    await render({});
    expect(mounted()).toEqual(items.slice(0, 20).map((item) => item.itemId));
    await render({ windowed: false });
    expect(mounted()).toHaveLength(100);
  });

  it("adds pinned cards in order and mounts nothing while empty or not shown", async () => {
    await render({ pinned: ["card-70" as VibeItemId, null, "card-40" as VibeItemId] });
    expect(mounted().slice(-3)).toEqual(["card-19", "card-40", "card-70"]);
    await render({ active: false, pinned: ["card-70" as VibeItemId] });
    expect(container.childElementCount).toBe(0);
    await render({ items: [] });
    expect(container.childElementCount).toBe(0);
  });

  it("keeps only a card that asks for it, with its state, while its lane is not shown", async () => {
    function Card({ itemId, keep }: { readonly itemId: VibeItemId; readonly keep: boolean }) {
      useKeepCardMounted(keep);
      return <input aria-label={itemId} />;
    }
    const show = (active: boolean, keep: boolean) =>
      render({
        active,
        children: (item) => <Card itemId={item.itemId} keep={keep && item.itemId === "card-3"} />,
      });
    await show(true, true);
    const input = container.querySelector<HTMLInputElement>('[aria-label="card-3"]')!;
    await show(false, true);
    expect(mounted()).toEqual(["card-3"]);
    await show(true, true);
    expect(mounted()).toHaveLength(20);
    expect(container.querySelector('[aria-label="card-3"]')).toBe(input);

    await show(false, false);
    expect(container.childElementCount).toBe(0);
  });
});
