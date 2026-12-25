import type { VibeItemId } from "@t3tools/contracts";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import { useIsomorphicLayoutEffect } from "../../hooks/useLatestRef";
import { cn } from "../../lib/utils";

/** For what a {@link WindowedCards} list scrolls in. Two of them correcting the same shift add up. */
export const NO_SCROLL_ANCHORING = "[overflow-anchor:none]";

/** How many cards a list mounts before the page has told it where they are. */
const FIRST_CARDS = 20;

const NOTHING_PINNED: ReadonlyArray<VibeItemId | null> = [];

/** The rows, from `first` up to but not including `last`, that reach into the area on screen. */
export function visibleRows({
  heights,
  gap,
  top,
  bottom,
  overscan,
}: {
  readonly heights: ReadonlyArray<number>;
  readonly gap: number;
  /** The edges of the screen, measured from the top of the list. */
  readonly top: number;
  readonly bottom: number;
  /** How far past each edge rows still count. */
  readonly overscan: number;
}): { readonly first: number; readonly last: number } {
  let first = 0;
  let rowTop = 0;
  while (first < heights.length && rowTop + heights[first]! <= top - overscan) {
    rowTop += heights[first]! + gap;
    first += 1;
  }
  let last = first;
  while (last < heights.length && rowTop < bottom + overscan) {
    rowTop += heights[last]! + gap;
    last += 1;
  }
  return { first, last };
}

interface ListItem {
  readonly itemId: VibeItemId;
}

interface ListLayout {
  /** The cards that `first` and `last` count. */
  readonly items: ReadonlyArray<ListItem>;
  readonly first: number;
  readonly last: number;
  /** Card heights only hold for the width they were measured at. */
  readonly width: number;
  readonly gap: number;
  readonly heights: ReadonlyMap<VibeItemId, number>;
  /** Stands in for the height of a card that was never mounted. Fixed, so a list does not drift. */
  readonly estimate: number;
  /**
   * How much the empty space above the mounted cards gives up, so that those on screen stay still
   * when the cards above turn out taller than expected, or a new one arrives there. Scrolling the
   * page from code instead would stop a flick on an iPhone. Never more than that space has.
   */
  readonly slack: number;
}

const UNMEASURED: ListLayout = {
  items: [],
  first: 0,
  last: FIRST_CARDS,
  width: 0,
  gap: 0,
  heights: new Map(),
  estimate: 0,
  slack: 0,
};

/**
 * The layout for `items`, with the same cards mounted wherever they are in the lane by now. Without
 * this, many cards leaving above the screen would unmount all those on it.
 */
function followItems(layout: ListLayout, items: ReadonlyArray<ListItem>): ListLayout {
  const { items: before, first, last } = layout;
  if (layout.width === 0 || before === items) return layout;
  if (
    before.length === items.length &&
    before.every((item, index) => item.itemId === items[index]!.itemId)
  ) {
    return layout;
  }
  // The list is out of reach, and stays above or below the screen.
  if (first >= last) {
    const end = first === 0 ? 0 : items.length;
    return { ...layout, items, first: end, last: end };
  }
  const indexes = new Map(items.map((item, index) => [item.itemId, index]));
  const shifts = before.slice(first, last).flatMap((item, offset) => {
    const index = indexes.get(item.itemId);
    return index === undefined ? [] : [index - (first + offset)];
  });
  let shift: number;
  if (shifts.length > 0) {
    // The middle one, as a single card can move anywhere.
    shift = shifts.toSorted((left, right) => left - right)[Math.floor(shifts.length / 2)]!;
  } else {
    // All of them left, so the cards that came after them take their place.
    const next = before.slice(last).find((item) => indexes.has(item.itemId));
    shift = (next ? indexes.get(next.itemId)! : items.length) - Math.floor((first + last) / 2);
  }
  return {
    ...layout,
    items,
    first: Math.min(items.length, Math.max(0, first + shift)),
    last: Math.min(items.length, Math.max(0, last + shift)),
  };
}

function mountedRows(list: HTMLElement): ReadonlyArray<HTMLElement> {
  return Array.from(list.children).filter(
    (child): child is HTMLElement => child instanceof HTMLElement && "itemId" in child.dataset,
  );
}

/** Reads the page. Returns `previous` itself while nothing changed or the list is not shown. */
function measureLayout(
  list: HTMLElement,
  items: ReadonlyArray<ListItem>,
  previous: ListLayout,
  /** What the space above gives up on the page right now. */
  given: number,
): ListLayout {
  const box = list.getBoundingClientRect();
  if (box.width === 0) return previous;
  const sameWidth = box.width === previous.width;
  const heights = new Map(sameWidth ? previous.heights : undefined);
  let remeasured = !sameWidth;
  for (const row of mountedRows(list)) {
    const itemId = row.dataset.itemId as VibeItemId;
    const { height } = row.getBoundingClientRect();
    if (height === 0 || heights.get(itemId) === height) continue;
    heights.set(itemId, height);
    remeasured = true;
  }
  if (heights.size === 0) return previous;
  const estimate =
    sameWidth && previous.estimate > 0
      ? previous.estimate
      : [...heights.values()].reduce((sum, height) => sum + height, 0) / heights.size;
  const gap = Number.parseFloat(getComputedStyle(list).rowGap) || 0;
  const top = given - box.top;
  const { first, last } = visibleRows({
    heights: items.map((item) => heights.get(item.itemId) ?? estimate),
    gap,
    top,
    bottom: top + window.innerHeight,
    overscan: window.innerHeight,
  });
  // With no space left above there is nothing to give it back from.
  const slack = first === 0 ? 0 : given;
  if (
    !remeasured &&
    first === previous.first &&
    last === previous.last &&
    gap === previous.gap &&
    estimate === previous.estimate &&
    slack === previous.slack
  ) {
    return previous;
  }
  return { items, first, last, width: box.width, gap, heights, estimate, slack };
}

function scrollParent(element: HTMLElement): HTMLElement | null {
  let parent = element.parentElement;
  while (parent) {
    if (
      parent.scrollHeight > parent.clientHeight &&
      /auto|scroll/.test(getComputedStyle(parent).overflowY)
    ) {
      return parent;
    }
    parent = parent.parentElement;
  }
  return null;
}

/** A card on screen, or the end of a list, and where it is among all that its scroller holds. */
interface Mark {
  readonly element: HTMLElement;
  readonly edge: "top" | "bottom";
  readonly offset: number;
}

interface Held {
  readonly scrollTop: number;
  readonly marks: ReadonlyArray<Mark>;
  /** The list of the first card on screen, and that card and all after it. */
  readonly list: HTMLElement | null;
  readonly itemIds: ReadonlyArray<VibeItemId>;
}

/**
 * What each scroller showed when a list in it last settled. The lists of one scroller share it, as
 * a change in one moves the cards of the next, and correcting that twice would move them again.
 */
const heldByScroller = new WeakMap<HTMLElement, Held>();

/** The cards of each list when it last settled. */
const itemsByList = new WeakMap<HTMLElement, ReadonlyArray<ListItem>>();

/** Scrolling does not change this. */
function offsetWithin(scroller: HTMLElement, element: HTMLElement, edge: Mark["edge"]): number {
  return (
    element.getBoundingClientRect()[edge] -
    scroller.getBoundingClientRect().top +
    scroller.scrollTop
  );
}

function holdScreen(scroller: HTMLElement) {
  const view = scroller.getBoundingClientRect();
  const lists = Array.from(scroller.querySelectorAll<HTMLElement>("[data-windowed-cards]")).filter(
    (list) => list.getBoundingClientRect().width > 0,
  );
  const lastAbove = lists.findLast((list) => list.getBoundingClientRect().top < view.top);
  const mark = (element: HTMLElement, edge: Mark["edge"]): Mark => ({
    element,
    edge,
    offset: offsetWithin(scroller, element, edge),
  });
  let marks: ReadonlyArray<Mark> = [];
  let list: HTMLElement | null = null;
  let itemIds: ReadonlyArray<VibeItemId> = [];
  // Otherwise whatever is above the lists is on screen too, and that should not move either.
  if (lastAbove) {
    const onScreen = lists.flatMap(mountedRows).filter((row) => {
      const { top, bottom } = row.getBoundingClientRect();
      return bottom > view.top && top < view.bottom;
    });
    marks =
      onScreen.length > 0 ? onScreen.map((row) => mark(row, "top")) : [mark(lastAbove, "bottom")];
    const [topRow] = onScreen;
    if (topRow) {
      list = topRow.parentElement;
      const ids = ((list && itemsByList.get(list)) ?? []).map((item) => item.itemId);
      const start = ids.indexOf(topRow.dataset.itemId as VibeItemId);
      itemIds = start === -1 ? [] : ids.slice(start);
    }
  }
  heldByScroller.set(scroller, { scrollTop: scroller.scrollTop, marks, list, itemIds });
}

/** When every card on screen left, the first one after them that is still there. */
function successor({ list, itemIds }: Held): HTMLElement | undefined {
  if (!list || list.getBoundingClientRect().width === 0) return undefined;
  const rows = new Map(mountedRows(list).map((row) => [row.dataset.itemId, row]));
  const itemId = itemIds.find((candidate) => rows.has(candidate));
  return itemId && rows.get(itemId);
}

/**
 * How far the cards on screen moved on it since {@link holdScreen}, other than by scrolling. Cards
 * can move apart, when one of them is dragged away or grows, so this follows the one that moved
 * least. When none of them is left, the next card takes the place of the first.
 */
function screenMovement(scroller: HTMLElement): number {
  const held = heldByScroller.get(scroller);
  // Below 0 while an iPhone bounces at the top.
  if (!held || scroller.scrollTop <= 0) return 0;
  const movements = held.marks
    .filter(({ element }) => element.isConnected && element.getBoundingClientRect().width > 0)
    .map(({ element, edge, offset }) => offsetWithin(scroller, element, edge) - offset);
  if (movements.length === 0) {
    const next = successor(held);
    if (next) movements.push(offsetWithin(scroller, next, "top") - held.marks[0]!.offset);
  }
  let moved = movements.toSorted((left, right) => Math.abs(left) - Math.abs(right))[0] ?? 0;
  if (moved < 0) {
    // When the content gets too short for where it was scrolled to, the browser scrolls up to the
    // new end by itself. The cards already moved back by that much.
    const end = Math.max(scroller.scrollTop, scroller.scrollHeight - scroller.clientHeight);
    moved = Math.min(0, moved + Math.max(0, held.scrollTop - end));
  }
  // Less than this is rounding. Half a pixel is not: it adds up over many changes.
  return Math.abs(moved) < 0.1 ? 0 : moved;
}

const KeepCardMounted = createContext<(keep: boolean) => void>(() => {});

/**
 * Keeps the calling card mounted while `keep` is true, wherever its list is scrolled and whichever
 * lane the phone shows. For state that lives only in the card, such as an unsent message.
 */
export function useKeepCardMounted(keep: boolean) {
  const setKept = useContext(KeepCardMounted);
  useEffect(() => {
    if (!keep) return;
    setKept(true);
    return () => setKept(false);
  }, [keep, setKept]);
}

function CardRow({
  itemId,
  onKeep,
  onFocus,
  children,
}: {
  readonly itemId: VibeItemId;
  readonly onKeep: (itemId: VibeItemId, keep: boolean) => void;
  readonly onFocus: ((itemId: VibeItemId) => void) | undefined;
  readonly children: ReactNode;
}) {
  const setKept = useCallback((keep: boolean) => onKeep(itemId, keep), [itemId, onKeep]);
  return (
    <KeepCardMounted value={setKept}>
      {/* Focus in the card's own menus arrives here too, although they sit elsewhere on the page. */}
      <div
        data-item-id={itemId}
        className="min-w-0 shrink-0"
        onFocus={onFocus && (() => onFocus(itemId))}
      >
        {children}
      </div>
    </KeepCardMounted>
  );
}

function Space({
  height,
  ref,
}: {
  readonly height: number;
  readonly ref?: RefObject<HTMLDivElement | null>;
}) {
  return <div ref={ref} aria-hidden className="shrink-0" style={{ height }} />;
}

/**
 * A lane's cards. Only those on or near the screen are mounted, with empty space in place of the
 * rest, so a lane costs the same with 20 cards or 300. `children` should return a memoized card.
 *
 * The cards on screen stay where they are while anything above them changes. Safari has no such
 * scroll anchoring, and Chrome's loses its place when the window moves, so the element that scrolls
 * should turn it off with {@link NO_SCROLL_ANCHORING}.
 *
 * These stay mounted wherever the list is scrolled: `pinned` cards, the card that had the focus
 * last and its neighbors, and cards that ask for it with {@link useKeepCardMounted}.
 */
export function WindowedCards<T extends { readonly itemId: VibeItemId }>({
  items,
  active,
  windowed = true,
  pinned = NOTHING_PINNED,
  className,
  children,
}: {
  readonly items: ReadonlyArray<T>;
  /** Whether the lane is shown. A phone's hidden lanes mount only cards that ask to be kept. */
  readonly active: boolean;
  /** Off mounts every card, for lanes that stay short. */
  readonly windowed?: boolean;
  readonly pinned?: ReadonlyArray<VibeItemId | null>;
  readonly className?: string;
  readonly children: (item: T, index: number) => ReactNode;
}) {
  const [settled, setLayout] = useState(UNMEASURED);
  const layout = followItems(settled, items);
  const [kept, setKept] = useState<ReadonlySet<VibeItemId>>(() => new Set());
  const [focusedId, setFocusedId] = useState<VibeItemId | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const spaceAboveRef = useRef<HTMLDivElement>(null);

  const keepCard = useCallback((itemId: VibeItemId, keep: boolean) => {
    setKept((current) => {
      if (current.has(itemId) === keep) return current;
      const next = new Set(current);
      if (keep) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  }, []);

  const focusedIndex =
    focusedId === null ? -1 : items.findIndex((item) => item.itemId === focusedId);
  const isMounted = (itemId: VibeItemId, index: number) => {
    if (kept.has(itemId)) return true;
    if (!active) return false;
    if (!windowed) return true;
    return (
      (index >= layout.first && index < layout.last) ||
      pinned.includes(itemId) ||
      (focusedIndex !== -1 && Math.abs(index - focusedIndex) <= 1)
    );
  };

  const rows: Array<ReactNode> = [];
  let skippedRows = 0;
  let skippedHeight = 0;
  let spaceAbove: { readonly at: number; readonly height: number } | null = null;
  const addSpace = (before: number) => {
    if (skippedRows === 0 || !active) return;
    const height = skippedHeight + (skippedRows - 1) * layout.gap;
    // A list with none of its cards near the screen is all above it, or below and never corrected.
    if (before <= layout.first || layout.first >= layout.last) {
      spaceAbove = { at: rows.length, height };
    }
    rows.push(<Space key={`space-${rows.length}`} height={height} />);
    skippedRows = 0;
    skippedHeight = 0;
  };
  items.forEach((item, index) => {
    if (!isMounted(item.itemId, index)) {
      skippedRows += 1;
      skippedHeight += layout.heights.get(item.itemId) ?? layout.estimate;
      return;
    }
    addSpace(index);
    rows.push(
      <CardRow
        key={item.itemId}
        itemId={item.itemId}
        onKeep={keepCard}
        onFocus={windowed ? setFocusedId : undefined}
      >
        {children(item, index)}
      </CardRow>,
    );
  });
  addSpace(items.length);
  const { at, height } = spaceAbove ?? { at: -1, height: 0 };
  const slack = at === -1 ? 0 : Math.min(layout.slack, height);
  if (at !== -1) {
    rows[at] = <Space key={`space-${at}`} ref={spaceAboveRef} height={height - slack} />;
  }

  const watching = active && rows.length > 0;

  /** Runs after every change on the page, and again after each change it makes itself. */
  const settle = useEffectEvent(() => {
    const list = listRef.current;
    if (!watching || !list) return;
    // Hidden, by the phone's settings for example. Everything is still there when it comes back.
    if (list.getBoundingClientRect().width === 0) return;
    itemsByList.set(list, items);
    const scroller = scrollParent(list);
    if (scroller) {
      const moved = screenMovement(scroller);
      const space = spaceAboveRef.current;
      const spaceBox = space?.getBoundingClientRect();
      if (
        moved !== 0 &&
        space &&
        spaceBox &&
        spaceBox.bottom <= scroller.getBoundingClientRect().top &&
        spaceBox.height > moved
      ) {
        // At once, so that the scroller's other lists find everything in place again.
        space.style.height = `${spaceBox.height - moved}px`;
        holdScreen(scroller);
        setLayout({ ...layout, slack: slack + moved });
        return;
      }
      if (moved !== 0) scroller.scrollTop += moved;
      holdScreen(scroller);
    }
    if (!windowed) return;
    // The top of the page is the top of the lane, so nothing may be missing there.
    const given = scroller && scroller.scrollTop <= 0 ? 0 : slack;
    const next = measureLayout(list, items, layout, given);
    if (next !== settled) setLayout(next);
  });

  // Before the paint, so opening a lane that is already scrolled down never shows a blank.
  useIsomorphicLayoutEffect(() => settle());

  useEffect(() => {
    if (!watching) return;
    const list = listRef.current!;
    let frame = 0;
    const schedule = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        flushSync(() => settle());
      });
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(list)) schedule();
    };
    // Scroll events do not bubble. Phones scroll the whole board, wider screens scroll each lane.
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", schedule);
    // Also reports the list being shown or hidden, and any mounted card changing its height.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(list);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
    };
  }, [watching]);

  if (rows.length === 0) return null;
  return (
    <div
      ref={listRef}
      data-windowed-cards
      className={cn("flex min-w-0 shrink-0 flex-col gap-2.5", className)}
    >
      {rows}
    </div>
  );
}
