/**
 * Selection state for bulk-edit lists (web dialog and phone sheet): a set of ticked
 * ids plus the anchor a shift-click range extends from. Pure, so both clients and
 * the tests share one behaviour.
 */
export interface BulkSelection {
  readonly selected: ReadonlySet<string>;
  /** The last row ticked or unticked by hand; shift-click ranges start here. */
  readonly anchor: string | null;
}

export type BulkSelectionState = "none" | "some" | "all";

export function bulkSelection(selected: Iterable<string> = []): BulkSelection {
  return { selected: new Set(selected), anchor: null };
}

export function toggleBulkRow(
  selection: BulkSelection,
  id: string,
  checked: boolean,
): BulkSelection {
  const selected = new Set(selection.selected);
  if (checked) selected.add(id);
  else selected.delete(id);
  return { selected, anchor: id };
}

/**
 * Ticks or unticks every row between the anchor and `id` in the order the rows are
 * shown, the way file managers and mail clients do. Without an anchor still in
 * view, it behaves like a single toggle.
 */
export function toggleBulkRange(
  selection: BulkSelection,
  orderedVisibleIds: ReadonlyArray<string>,
  id: string,
  checked: boolean,
): BulkSelection {
  const to = orderedVisibleIds.indexOf(id);
  const from = selection.anchor === null ? -1 : orderedVisibleIds.indexOf(selection.anchor);
  if (to === -1 || from === -1) return toggleBulkRow(selection, id, checked);
  const selected = new Set(selection.selected);
  const [start, end] = from <= to ? [from, to] : [to, from];
  for (let index = start; index <= end; index += 1) {
    const rowId = orderedVisibleIds[index]!;
    if (checked) selected.add(rowId);
    else selected.delete(rowId);
  }
  return { selected, anchor: id };
}

/** Ticks or unticks a group of rows (all visible rows, a project, a status) at once. */
export function setBulkRows(
  selection: BulkSelection,
  ids: ReadonlyArray<string>,
  checked: boolean,
): BulkSelection {
  const selected = new Set(selection.selected);
  for (const id of ids) {
    if (checked) selected.add(id);
    else selected.delete(id);
  }
  return { selected, anchor: selection.anchor };
}

/** Whether none, some or all of `ids` are ticked: drives tri-state header checkboxes. */
export function bulkSelectionState(
  selection: BulkSelection,
  ids: ReadonlyArray<string>,
): BulkSelectionState {
  let ticked = 0;
  for (const id of ids) if (selection.selected.has(id)) ticked += 1;
  if (ticked === 0) return "none";
  return ticked === ids.length ? "all" : "some";
}

/** Keeps only ids that still exist, so rows that vanished are never applied. */
export function pruneBulkSelection(
  selection: BulkSelection,
  existingIds: ReadonlyArray<string>,
): BulkSelection {
  const existing = new Set(existingIds);
  let changed = false;
  const selected = new Set<string>();
  for (const id of selection.selected) {
    if (existing.has(id)) selected.add(id);
    else changed = true;
  }
  const anchor =
    selection.anchor !== null && existing.has(selection.anchor) ? selection.anchor : null;
  if (!changed && anchor === selection.anchor) return selection;
  return { selected, anchor };
}

/**
 * Case- and accent-insensitive match of every whitespace-separated word in `query`
 * against any of `fields`, so "deploy web" finds "Web deploy fixes".
 */
export function matchesBulkQuery(
  query: string,
  fields: ReadonlyArray<string | null | undefined>,
): boolean {
  const words = foldForSearch(query).split(/\s+/u).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = foldForSearch(fields.filter(Boolean).join(" "));
  return words.every((word) => haystack.includes(word));
}

function foldForSearch(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
}
