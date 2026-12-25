import type { VibeItemId } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { startTransition, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useIsomorphicLayoutEffect } from "../../hooks/useLatestRef";

const CARDS_PER_STEP = 20;

/**
 * Groups rows by item. An item whose rows did not change gets its previous array back, so its card
 * does not redraw when another item gets a note or a review.
 */
export function groupRowsByItem<T extends { readonly itemId: VibeItemId }>(
  rows: ReadonlyArray<T>,
  previous?: ReadonlyMap<VibeItemId, ReadonlyArray<T>>,
): ReadonlyMap<VibeItemId, ReadonlyArray<T>> {
  const groups = new Map<VibeItemId, Array<T>>();
  for (const row of rows) {
    const group = groups.get(row.itemId);
    if (group) group.push(row);
    else groups.set(row.itemId, [row]);
  }
  const kept = new Map<VibeItemId, ReadonlyArray<T>>();
  for (const [itemId, group] of groups) {
    const before = previous?.get(itemId);
    const unchanged =
      before?.length === group.length && group.every((row, index) => row === before[index]);
    kept.set(itemId, unchanged ? before : group);
  }
  return kept;
}

/** {@link groupRowsByItem} across renders. */
export function useRowsByItem<T extends { readonly itemId: VibeItemId }>(
  rows: ReadonlyArray<T> | undefined,
): ReadonlyMap<VibeItemId, ReadonlyArray<T>> {
  const previousRef = useRef<ReadonlyMap<VibeItemId, ReadonlyArray<T>>>(undefined);
  const groups = useMemo(() => groupRowsByItem(rows ?? [], previousRef.current), [rows]);
  useIsomorphicLayoutEffect(() => {
    previousRef.current = groups;
  });
  return groups;
}

/** Keeps the previous value of every entry that did not change, for maps of small values. */
export function keepEqualEntries<K, V>(
  next: ReadonlyMap<K, V>,
  previous?: ReadonlyMap<K, V>,
): ReadonlyMap<K, V> {
  const kept = new Map<K, V>();
  for (const [key, value] of next) {
    const before = previous?.get(key);
    kept.set(key, before !== undefined && Equal.equals(before, value) ? before : value);
  }
  return kept;
}

/** {@link keepEqualEntries} across renders. */
export function useSameEntriesWhileEqual<K, V>(next: ReadonlyMap<K, V>): ReadonlyMap<K, V> {
  const previousRef = useRef<ReadonlyMap<K, V>>(undefined);
  const entries = keepEqualEntries(next, previousRef.current);
  useIsomorphicLayoutEffect(() => {
    previousRef.current = entries;
  });
  return entries;
}

/** Hands back the previous value while the new one has the same contents. For small values only. */
export function useSameWhileEqual<T>(value: T): T {
  const previousRef = useRef(value);
  const kept = Equal.equals(previousRef.current, value) ? previousRef.current : value;
  useIsomorphicLayoutEffect(() => {
    previousRef.current = kept;
  });
  return kept;
}

/**
 * Mounts a long list a few cards at a time, in the background, so opening it never freezes the page.
 * Every card ends up mounted. `children` should return a memoized card with a key. A new `restartKey`
 * steps through the list again, for one that can grow back at once, such as a cleared search. Cards
 * on screen by then stay, along with anything typed in them.
 */
export function SteppedCards<T>({
  items,
  restartKey,
  children,
}: {
  readonly items: ReadonlyArray<T>;
  readonly restartKey?: string | undefined;
  readonly children: (item: T) => ReactNode;
}) {
  const shownRef = useRef<ReadonlyArray<T>>([]);
  const [progress, setProgress] = useState<{
    readonly restartKey: string | undefined;
    readonly mounted: number;
    readonly kept: ReadonlySet<T>;
  }>(() => ({ restartKey, mounted: CARDS_PER_STEP, kept: new Set() }));
  let current = progress;
  if (progress.restartKey !== restartKey) {
    current = { restartKey, mounted: CARDS_PER_STEP, kept: new Set(shownRef.current) };
    setProgress(current);
  }
  const { mounted, kept } = current;
  const more = mounted < items.length;
  useEffect(() => {
    if (!more) return;
    startTransition(() =>
      setProgress((before) => ({ ...before, mounted: before.mounted + CARDS_PER_STEP })),
    );
  }, [more, mounted, restartKey]);
  const shown = more ? items.filter((item, index) => index < mounted || kept.has(item)) : items;
  useIsomorphicLayoutEffect(() => {
    shownRef.current = shown;
  });
  return shown.map((item) => children(item));
}
