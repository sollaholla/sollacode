import type { VibeItem, VibeItemId, VibeReleaseHistoryEntry } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { useMemo, useRef } from "react";

import { useIsomorphicLayoutEffect } from "../../hooks/useLatestRef";

/** Hands back an item's previous array while it still holds the same rows. */
function keepSameRows<T>(
  groups: ReadonlyMap<VibeItemId, ReadonlyArray<T>>,
  previous: ReadonlyMap<VibeItemId, ReadonlyArray<T>> | undefined,
): ReadonlyMap<VibeItemId, ReadonlyArray<T>> {
  const kept = new Map<VibeItemId, ReadonlyArray<T>>();
  for (const [itemId, group] of groups) {
    const before = previous?.get(itemId);
    const unchanged =
      before?.length === group.length && group.every((row, index) => row === before[index]);
    kept.set(itemId, unchanged ? before : group);
  }
  return kept;
}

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
  return keepSameRows(groups, previous);
}

/**
 * The releases each item's card draws on: those that ship it, and the one its deploy recovery is
 * about, which may not list it. Unchanged groups keep their array, as in {@link groupRowsByItem}.
 */
export function groupReleasesByItem(
  releases: ReadonlyArray<VibeReleaseHistoryEntry>,
  items: ReadonlyArray<Pick<VibeItem, "itemId" | "deployRecovery">>,
  previous?: ReadonlyMap<VibeItemId, ReadonlyArray<VibeReleaseHistoryEntry>>,
): ReadonlyMap<VibeItemId, ReadonlyArray<VibeReleaseHistoryEntry>> {
  const groups = new Map<VibeItemId, Array<VibeReleaseHistoryEntry>>();
  const add = (itemId: VibeItemId, release: VibeReleaseHistoryEntry) => {
    const group = groups.get(itemId);
    if (!group) groups.set(itemId, [release]);
    else if (!group.includes(release)) group.push(release);
  };
  for (const release of releases) {
    for (const itemId of release.itemIds) add(itemId, release);
  }
  for (const { itemId, deployRecovery } of items) {
    if (!deployRecovery) continue;
    const target = releases.find(({ releaseId }) => releaseId === deployRecovery.releaseId);
    if (target) add(itemId, target);
  }
  return keepSameRows(groups, previous);
}

/** {@link groupReleasesByItem} across renders. */
export function useReleasesByItem(
  releases: ReadonlyArray<VibeReleaseHistoryEntry>,
  items: ReadonlyArray<VibeItem>,
): ReadonlyMap<VibeItemId, ReadonlyArray<VibeReleaseHistoryEntry>> {
  const previousRef =
    useRef<ReadonlyMap<VibeItemId, ReadonlyArray<VibeReleaseHistoryEntry>>>(undefined);
  const groups = useMemo(
    () => groupReleasesByItem(releases, items, previousRef.current),
    [items, releases],
  );
  useIsomorphicLayoutEffect(() => {
    previousRef.current = groups;
  });
  return groups;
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
