import type { VibeItemId } from "@t3tools/contracts";
import { act, memo } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "../../index.css";

import { NO_SCROLL_ANCHORING, WindowedCards } from "./vibeWindowedCards";

const cards = (count: number, prefix = "card") =>
  Array.from({ length: count }, (_, index) => ({ itemId: `${prefix}-${index}` as VibeItemId }));

/** Heights from 60 to 203 px that no average predicts. */
const heightOf = (itemId: string) => 60 + ((Number(itemId.split("-")[1]) * 37) % 144);

const Card = memo(function Card({ itemId }: { readonly itemId: VibeItemId }) {
  return (
    <button type="button" className="block w-full border" style={{ height: heightOf(itemId) }}>
      {itemId}
    </button>
  );
});

describe("WindowedCards in a browser", () => {
  let scroller: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await page.viewport(375, 700);
    scroller = document.createElement("div");
    scroller.style.cssText = "height: 700px; overflow-y: auto";
    scroller.className = NO_SCROLL_ANCHORING;
    document.body.append(scroller);
    root = createRoot(scroller);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    scroller.remove();
    vi.unstubAllGlobals();
  });

  const render = (
    items: ReturnType<typeof cards>,
    { header = 0, ...props }: { header?: number; active?: boolean; pinned?: VibeItemId[] } = {},
  ) =>
    act(async () =>
      root.render(
        <>
          <div style={{ height: header }} />
          <WindowedCards items={items} active {...props}>
            {(item) => <Card itemId={item.itemId} />}
          </WindowedCards>
        </>,
      ),
    );
  /** Two frames: the scroll event and its update share one, and the size observer needs another. */
  const frames = () =>
    act(async () => {
      for (let frame = 0; frame < 2; frame += 1) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    });
  const scrollTo = async (top: number) => {
    scroller.scrollTop = top;
    await frames();
  };
  const rows = () => [...scroller.querySelectorAll<HTMLElement>("[data-item-id]")];
  const topOf = (itemId: string) =>
    scroller.querySelector(`[data-item-id="${itemId}"]`)?.getBoundingClientRect().top;
  const listHeight = (items: ReturnType<typeof cards>) =>
    items.reduce((sum, { itemId }) => sum + heightOf(itemId), 0) + (items.length - 1) * 10;
  /** Cards cover the screen from top to bottom, 10 px apart. */
  const expectScreenFilled = () => {
    const boxes = rows().map((row) => row.getBoundingClientRect());
    const onScreen = boxes.filter((box) => box.bottom > 0 && box.top < 700);
    expect(onScreen.length).toBeGreaterThan(2);
    expect(onScreen[0]!.top).toBeLessThanOrEqual(10);
    expect(onScreen.at(-1)!.bottom).toBeGreaterThanOrEqual(690);
    onScreen.slice(1).forEach((box, index) => {
      expect(box.top - onScreen[index]!.bottom).toBeCloseTo(10, 1);
    });
  };

  it("mounts about as many cards for 300 as for 60, wherever it is scrolled", async () => {
    for (const items of [cards(60), cards(300)]) {
      await render(items);
      for (const share of [0, 0.25, 0.5, 0.9, 1]) {
        await scrollTo(share * (scroller.scrollHeight - 700));
        expect(rows().length).toBeLessThan(30);
        expectScreenFilled();
      }
      expect(rows().at(-1)?.dataset.itemId).toBe(items.at(-1)!.itemId);
    }
  });

  it("scrolls up into cards it never measured without moving the ones on screen", async () => {
    const items = cards(200);
    await render(items, { header: 120 });
    await scrollTo(9_000);
    let largestJump = 0;
    while (scroller.scrollTop > 0) {
      const visible = rows().find((row) => row.getBoundingClientRect().bottom > 60)!;
      const itemId = visible.dataset.itemId!;
      const before = topOf(itemId)!;
      const step = Math.min(60, scroller.scrollTop);
      await scrollTo(scroller.scrollTop - step);
      largestJump = Math.max(largestJump, Math.abs(topOf(itemId)! - before - step));
      expect(rows().length).toBeLessThan(40);
    }
    expect(largestJump).toBeLessThan(1.5);
    // Every card above is measured by now, so the list starts exactly where it should.
    expect(topOf("card-0")).toBe(120);
  });

  it("knows its true height once every card was measured, and keeps it while hidden", async () => {
    const items = cards(80);
    await render(items);
    for (let top = 0; top < listHeight(items); top += 500) await scrollTo(top);
    const list = scroller.querySelector<HTMLElement>("[data-item-id]")!.parentElement!;
    expect(list.getBoundingClientRect().height).toBeCloseTo(listHeight(items), 0);

    await scrollTo(4_000);
    const before = rows().map((row) => row.dataset.itemId);
    list.parentElement!.style.display = "none";
    await frames();
    list.parentElement!.style.display = "";
    scroller.scrollTop = 4_000;
    await frames();
    expect(scroller.scrollTop).toBe(4_000);
    expect(rows().map((row) => row.dataset.itemId)).toEqual(before);
    expectScreenFilled();
  });

  it("shows cards on the first paint of a list that opens already scrolled down", async () => {
    await render(cards(100, "first"));
    await scrollTo(6_000);
    await render(cards(100, "second"));
    // No frame has passed since the lane changed.
    expectScreenFilled();
  });

  it("holds the cards on screen still while tickets above them come, go and grow", async () => {
    const items = cards(200);
    await render(items, { header: 120 });
    await scrollTo(8_000);
    const visible = rows().find((row) => row.getBoundingClientRect().top > 60)!;
    const itemId = visible.dataset.itemId!;
    const before = topOf(itemId)!;
    const expectStill = () => expect(Math.abs(topOf(itemId)! - before)).toBeLessThan(1);

    const without = items.filter((_, index) => index !== 3 && index !== 20);
    await render(without, { header: 120 });
    expectStill();
    await render([...cards(5, "new"), ...without], { header: 120 });
    expectStill();
    await render([...cards(5, "new"), ...without], { header: 300 });
    expectStill();
    // A card above the screen, but near enough to be mounted.
    rows()[0]!.style.height = "500px";
    await frames();
    expectStill();
    expectScreenFilled();
  });

  /** Where each card on screen is, for {@link expectSameTops} to compare after a change. */
  const topsOnScreen = () =>
    new Map(
      rows()
        .map((row) => [row.dataset.itemId!, row.getBoundingClientRect()] as const)
        .filter(([, box]) => box.bottom > 0 && box.top < 700)
        .map(([itemId, box]) => [itemId, box.top]),
    );
  const expectSameTops = (before: ReadonlyMap<string, number>) => {
    expect(before.size).toBeGreaterThan(1);
    for (const [itemId, top] of before) {
      expect(Math.abs((topOf(itemId) ?? Infinity) - top), itemId).toBeLessThan(1);
    }
  };

  // Removing cards here also makes the browser scroll up by itself, by none, some or all of it.
  it.each([
    { count: 60, fromEnd: 0 },
    { count: 60, fromEnd: 40 },
    { count: 60, fromEnd: 90 },
    { count: 60, fromEnd: 300 },
    { count: 12, fromEnd: 0 },
    { count: 12, fromEnd: 40 },
  ])(
    "holds the cards still $fromEnd px from the end of $count when those above leave and return",
    async ({ count, fromEnd }) => {
      const items = cards(count);
      await render(items);
      await scrollTo(scroller.scrollHeight);
      await scrollTo(scroller.scrollHeight - 700 - fromEnd);
      const before = topsOnScreen();
      const without = items.filter((_, index) => index !== 0 && index !== 2);
      for (const next of [items.slice(1), without, items, [...cards(1, "new"), ...items]]) {
        await render(next);
        expectSameTops(before);
        await frames();
        expectSameTops(before);
      }
    },
  );

  it("closes the gap when a card at the end leaves, and settles there", async () => {
    const items = cards(60);
    await render(items);
    // Again, as the cards at the end turn out taller than expected.
    await scrollTo(scroller.scrollHeight);
    await scrollTo(scroller.scrollHeight);
    await render(items.slice(0, -1));
    await frames();
    expect(rows().at(-1)!.getBoundingClientRect().bottom).toBeCloseTo(700, 0);
    expectScreenFilled();
  });

  const renderTwo = (
    above: ReturnType<typeof cards>,
    below: ReturnType<typeof cards>,
    aboveWindowed = true,
  ) =>
    act(async () =>
      root.render(
        <>
          {[above, below].map((items, index) => (
            <div key={index === 0 ? "above" : "below"} style={{ paddingBottom: 40 }}>
              <WindowedCards items={items} active windowed={index === 1 || aboveWindowed}>
                {(item) => <Card itemId={item.itemId} />}
              </WindowedCards>
            </div>
          ))}
        </>,
      ),
    );
  // `start` is where the second list begins on the screen: just inside it, or scrolled past.
  it.each([5, 60].flatMap((count) => [6, 30, 60, -200, -5_000].map((start) => ({ count, start }))))(
    "holds a second list at $start px still while the $count cards above it change",
    async ({ count, start }) => {
      const above = cards(count, "above");
      const below = cards(100, "below");
      await renderTwo(above, below);
      for (let pass = 0; pass < 3; pass += 1) {
        const list = scroller.lastElementChild!.getBoundingClientRect();
        await scrollTo(scroller.scrollTop + list.top - start);
      }
      const listTop = scroller.lastElementChild!.getBoundingClientRect().top;
      expect(Math.abs(listTop - start)).toBeLessThan(2);
      const before = topsOnScreen();
      // At 60 px the last card above is on screen as well, so that one stays.
      for (const itemId of before.keys()) {
        if (itemId.startsWith("above")) before.delete(itemId);
      }
      const withoutLast = start < 60 ? above.slice(0, -1) : above;
      for (const next of [[...cards(1, "new"), ...above], above.slice(1), withoutLast, above]) {
        await renderTwo(next, below);
        expectSameTops(before);
        await frames();
        expectSameTops(before);
      }
    },
  );

  it.each(
    [0, 40].flatMap((fromEnd) => [
      { fromEnd, count: 5, windowed: true },
      { fromEnd, count: 60, windowed: true },
      { fromEnd, count: 5, windowed: false },
    ]),
  )(
    "holds a second list $fromEnd px from the end still while the $count cards above it change (windowed: $windowed)",
    async ({ fromEnd, count, windowed }) => {
      const above = cards(count, "above");
      const below = cards(60, "below");
      await renderTwo(above, below, windowed);
      for (let pass = 0; pass < 3; pass += 1) {
        await scrollTo(scroller.scrollHeight - 700 - fromEnd);
      }
      const before = topsOnScreen();
      for (const next of [above.slice(1), above, [...cards(1, "new"), ...above], above]) {
        await renderTwo(next, below, windowed);
        expectSameTops(before);
        await frames();
        expectSameTops(before);
      }
    },
  );

  // One by one the new cards take up the empty space above, which is a screen or more high.
  it.each([6, 12, 20].flatMap((count) => [700, 1_200, 9_000].map((step) => ({ count, step }))))(
    "reaches the first card after $count arrive above, $step px a frame, and goes on from there",
    async ({ count, step }) => {
      let items = cards(200);
      await render(items);
      await scrollTo(8_000);
      const before = topsOnScreen();
      const old = items;
      const added = cards(count, "new").toReversed();
      for (let index = count - 1; index >= 0; index -= 1) {
        items = [...added.slice(index), ...old];
        await render(items);
        await frames();
      }
      expectSameTops(before);
      while (scroller.scrollTop > 0) await scrollTo(Math.max(0, scroller.scrollTop - step));
      expect(topOf(items[0]!.itemId)).toBe(0);
      expectScreenFilled();
      for (const top of [200, 1_400, 6_000, 0]) {
        await scrollTo(top);
        expectScreenFilled();
      }
      expect(topOf(items[0]!.itemId)).toBe(0);
    },
  );

  it.each([10, 40, 57])(
    "holds the cards on screen still when all %i or so above them leave at once",
    async (count) => {
      const items = cards(200);
      await render(items);
      await scrollTo(8_000);
      const before = topsOnScreen();
      const onScreen = items.findIndex(({ itemId }) => before.has(itemId));
      expect(onScreen).toBeGreaterThan(57);
      await render(items.slice(count));
      expectSameTops(before);
      await render(items);
      expectSameTops(before);
      await render(items.slice(onScreen));
      expectSameTops(before);
      await frames();
      expectSameTops(before);
    },
  );

  // Fewer and more than are mounted below the screen.
  it.each([1, 30])(
    "puts the next card where the first on screen was when that and %i more leave as well",
    async (more) => {
      const items = cards(200);
      for (const inSecondList of [false, true]) {
        const show = (next: typeof items) =>
          inSecondList ? renderTwo(cards(5, "above"), next) : render(next);
        await show(items);
        await scrollTo(9_000);
        const before = [...topsOnScreen()];
        const next = items.findIndex(({ itemId }) => itemId === before.at(-1)![0]) + more;
        await show(items.slice(next));
        expect(Math.abs(topOf(items[next]!.itemId)! - before[0]![1])).toBeLessThan(1);
        await frames();
        expect(Math.abs(topOf(items[next]!.itemId)! - before[0]![1])).toBeLessThan(1);
        await act(async () => root.render(null));
      }
    },
  );

  it("does not follow a card on screen that moves to the end of the lane", async () => {
    const items = cards(200);
    await render(items);
    await scrollTo(8_000);
    const onScreen = rows().filter((row) => {
      const box = row.getBoundingClientRect();
      return box.bottom > 0 && box.top < 700;
    });
    const first = onScreen[0]!;
    const others = onScreen.slice(1);
    const tops = others.map((row) => row.getBoundingClientRect().top);
    const isFirst = (item: { readonly itemId: string }) => item.itemId === first.dataset.itemId;
    await render([...items.filter((item) => !isFirst(item)), ...items.filter(isFirst)]);
    others.forEach((row, index) => {
      expect(Math.abs(row.getBoundingClientRect().top - tops[index]!)).toBeLessThan(1);
    });
    expectScreenFilled();
  });

  it("stays at the top when something new appears there", async () => {
    await render(cards(100));
    await render([...cards(1, "new"), ...cards(100)], { header: 40 });
    expect(scroller.scrollTop).toBe(0);
    expect(topOf("new-0")).toBe(40);
  });

  it("follows cards that change height and a change of width", async () => {
    const items = cards(120);
    await render(items);
    await scrollTo(5_000);
    const grown = rows()[2]!;
    grown.style.height = "900px";
    await frames();
    expectScreenFilled();
    scroller.style.width = "300px";
    await frames();
    expectScreenFilled();
  });

  it("keeps the focused card and its neighbors, so Tab goes on from there", async () => {
    await render(cards(200));
    const button = () => scroller.querySelector<HTMLElement>('[data-item-id="card-4"] button')!;
    const focused = button();
    await act(async () => focused.focus());
    await scrollTo(9_000);
    expect(button()).toBe(focused);
    expect(document.activeElement).toBe(focused);
    expect(
      rows()
        .slice(0, 3)
        .map((row) => row.dataset.itemId),
    ).toEqual(["card-3", "card-4", "card-5"]);
    expectScreenFilled();
    const { userEvent } = await import("vite-plus/test/browser");
    await act(async () => userEvent.keyboard("{Tab}"));
    await frames();
    expect(document.activeElement?.textContent).toBe("card-5");
    expectScreenFilled();
  });
});
