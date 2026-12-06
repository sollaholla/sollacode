import {
  insertTerminalBeside,
  layoutLeafIds,
  type ListDropPlacement,
  moveTerminalInLayout,
  type PaneDropZone,
  removeTerminalFromLayout,
  splitLayoutAtTerminal,
} from "../terminalPaneLayout";
import {
  BROWSER_PANE_ID,
  MAX_TERMINALS_PER_GROUP,
  type TerminalPaneLayout,
  type ThreadTerminalGroup,
} from "../types";
import {
  arraysEqual,
  assignUniqueGroupId,
  copyTerminalGroups,
  createDefaultThreadTerminalUiState,
  fallbackGroupId,
  findGroupIndexByTerminalId,
  groupLayout,
  isValidTerminalId,
  normalizeTerminalGroups,
  normalizeTerminalIds,
  normalizeThreadTerminalUiState,
} from "./normalization";
import type {
  TerminalGroupListPlacement,
  TerminalSidebarPlacement,
  ThreadTerminalUiState,
} from "./types";

function upsertTerminalIntoGroups(
  state: ThreadTerminalUiState,
  terminalId: string,
  mode: "split" | "new",
  splitDirection: "horizontal" | "vertical" = "horizontal",
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  const effectiveMode: "split" | "new" = normalized.terminalIds.length === 0 ? "new" : mode;
  if (!isValidTerminalId(terminalId)) {
    return normalized;
  }

  const isNewTerminal = !normalized.terminalIds.includes(terminalId);
  const terminalIds = isNewTerminal
    ? [...normalized.terminalIds, terminalId]
    : normalized.terminalIds;
  const terminalGroups = copyTerminalGroups(normalized.terminalGroups);

  const existingGroupIndex = findGroupIndexByTerminalId(terminalGroups, terminalId);
  if (existingGroupIndex >= 0) {
    terminalGroups[existingGroupIndex]!.terminalIds = terminalGroups[
      existingGroupIndex
    ]!.terminalIds.filter((id) => id !== terminalId);
    if (terminalGroups[existingGroupIndex]!.terminalIds.length === 0) {
      terminalGroups.splice(existingGroupIndex, 1);
    }
  }

  if (effectiveMode === "new") {
    const usedGroupIds = new Set(terminalGroups.map((group) => group.id));
    const nextGroupId = assignUniqueGroupId(fallbackGroupId(terminalId), usedGroupIds);
    terminalGroups.push({ id: nextGroupId, terminalIds: [terminalId] });
    return normalizeThreadTerminalUiState({
      ...normalized,
      terminalIds,
      activeTerminalId: terminalId,
      terminalGroups,
      activeTerminalGroupId: nextGroupId,
    });
  }

  let activeGroupIndex = terminalGroups.findIndex(
    (group) => group.id === normalized.activeTerminalGroupId,
  );
  if (activeGroupIndex < 0) {
    activeGroupIndex = findGroupIndexByTerminalId(terminalGroups, normalized.activeTerminalId);
  }
  if (activeGroupIndex < 0) {
    const usedGroupIds = new Set(terminalGroups.map((group) => group.id));
    const nextGroupId = assignUniqueGroupId(
      fallbackGroupId(normalized.activeTerminalId),
      usedGroupIds,
    );
    terminalGroups.push({ id: nextGroupId, terminalIds: [normalized.activeTerminalId] });
    activeGroupIndex = terminalGroups.length - 1;
  }

  const destinationGroup = terminalGroups[activeGroupIndex];
  if (!destinationGroup) {
    return normalized;
  }
  const destinationTerminalIdSet = new Set(destinationGroup.terminalIds);

  if (
    isNewTerminal &&
    !destinationTerminalIdSet.has(terminalId) &&
    destinationGroup.terminalIds.length >= MAX_TERMINALS_PER_GROUP
  ) {
    return normalized;
  }

  if (!destinationTerminalIdSet.has(terminalId)) {
    // Split the anchor pane only: nest the new terminal inside the active
    // pane's cell (or slot in next to it when its parent split already runs
    // in this direction). Sibling panes keep their orientation.
    const anchorTerminalId = destinationGroup.terminalIds.includes(normalized.activeTerminalId)
      ? normalized.activeTerminalId
      : (destinationGroup.terminalIds[destinationGroup.terminalIds.length - 1] ?? terminalId);
    destinationGroup.layout = splitLayoutAtTerminal(
      groupLayout(destinationGroup, destinationGroup.terminalIds),
      anchorTerminalId,
      terminalId,
      splitDirection,
    );
    const anchorIndex = destinationGroup.terminalIds.indexOf(anchorTerminalId);
    if (anchorIndex >= 0) {
      destinationGroup.terminalIds.splice(anchorIndex + 1, 0, terminalId);
    } else {
      destinationGroup.terminalIds.push(terminalId);
    }
    delete destinationGroup.splitDirection;
    delete destinationGroup.paneSizes;
  }

  return normalizeThreadTerminalUiState({
    ...normalized,
    terminalIds,
    activeTerminalId: terminalId,
    terminalGroups,
    activeTerminalGroupId: destinationGroup.id,
  });
}

export function setThreadTerminalHeight(
  state: ThreadTerminalUiState,
  height: number,
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  if (!Number.isFinite(height) || height <= 0 || normalized.terminalHeight === height) {
    return normalized;
  }
  return { ...normalized, terminalHeight: height };
}

export function splitThreadTerminal(
  state: ThreadTerminalUiState,
  terminalId: string,
  direction: "horizontal" | "vertical" = "horizontal",
): ThreadTerminalUiState {
  return upsertTerminalIntoGroups(state, terminalId, "split", direction);
}

export function newThreadTerminal(
  state: ThreadTerminalUiState,
  terminalId: string,
): ThreadTerminalUiState {
  return upsertTerminalIntoGroups(state, terminalId, "new");
}

/**
 * Collapse every group into one split tree. The drawer presents a thread as a
 * single layout, so groups persisted by older builds (or opened as right-panel
 * surfaces) are merged side by side instead of hiding behind each other.
 */
export function flattenTerminalGroupList(
  terminalGroups: ReadonlyArray<ThreadTerminalGroup>,
): ThreadTerminalGroup[] {
  if (terminalGroups.length <= 1) {
    return [...terminalGroups];
  }
  const groups = copyTerminalGroups([...terminalGroups]);
  const children: TerminalPaneLayout[] = groups.map((group) => {
    const layout = groupLayout(group, group.terminalIds);
    return layout ?? { kind: "terminal", terminalId: group.terminalIds[0] ?? "" };
  });
  const first = groups[0]!;
  const merged: ThreadTerminalGroup = {
    id: first.id,
    ...(first.name !== undefined ? { name: first.name } : {}),
    terminalIds: groups.flatMap((group) => group.terminalIds),
    layout: {
      kind: "split",
      direction: children.length <= 2 ? "horizontal" : "vertical",
      children:
        children.length <= 2
          ? children
          : Array.from(
              { length: Math.ceil(children.length / 2) },
              (_, index): TerminalPaneLayout => {
                const row = children.slice(index * 2, index * 2 + 2);
                return row.length === 1
                  ? row[0]!
                  : { kind: "split", direction: "horizontal", children: row };
              },
            ),
    },
  };
  return [merged];
}

export function flattenThreadTerminalGroups(state: ThreadTerminalUiState): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  if (normalized.terminalGroups.length <= 1) {
    return normalized;
  }
  const merged = flattenTerminalGroupList(normalized.terminalGroups)[0];
  if (merged === undefined) {
    return normalized;
  }
  return normalizeThreadTerminalUiState({
    ...normalized,
    terminalGroups: [merged],
    activeTerminalGroupId: merged.id,
  });
}

/**
 * Open several terminals at once as a two-column grid in a fresh layout. Used
 * by the launch pad, which only shows when the thread has no panes yet.
 */
export function launchThreadTerminalGrid(
  state: ThreadTerminalUiState,
  terminalIds: ReadonlyArray<string>,
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  const ids = normalizeTerminalIds([...terminalIds]).filter(
    (terminalId) => !normalized.terminalIds.includes(terminalId),
  );
  if (ids.length === 0) {
    return normalized;
  }
  const rows: TerminalPaneLayout[] = [];
  for (let index = 0; index < ids.length; index += 2) {
    const rowIds = ids.slice(index, index + 2);
    rows.push(
      rowIds.length === 1
        ? { kind: "terminal", terminalId: rowIds[0]! }
        : {
            kind: "split",
            direction: "horizontal",
            children: rowIds.map((terminalId) => ({ kind: "terminal" as const, terminalId })),
          },
    );
  }
  const layout: TerminalPaneLayout =
    rows.length === 1 ? rows[0]! : { kind: "split", direction: "vertical", children: rows };
  const usedGroupIds = new Set(normalized.terminalGroups.map((group) => group.id));
  const groupId = assignUniqueGroupId(fallbackGroupId(ids[0]!), usedGroupIds);
  return normalizeThreadTerminalUiState({
    ...normalized,
    terminalIds: [...normalized.terminalIds, ...ids],
    activeTerminalId: ids[0]!,
    terminalGroups: [
      ...copyTerminalGroups(normalized.terminalGroups),
      { id: groupId, terminalIds: [...ids], layout },
    ],
    activeTerminalGroupId: groupId,
  });
}

/** Dock the browser pane next to the active pane, or focus it when already docked. */
export function addThreadBrowserPane(
  state: ThreadTerminalUiState,
  direction: "horizontal" | "vertical",
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  if (normalized.terminalIds.includes(BROWSER_PANE_ID)) {
    return setThreadActiveTerminal(normalized, BROWSER_PANE_ID);
  }
  return upsertTerminalIntoGroups(
    normalized,
    BROWSER_PANE_ID,
    normalized.terminalIds.length === 0 ? "new" : "split",
    direction,
  );
}

export function setThreadActiveTerminal(
  state: ThreadTerminalUiState,
  terminalId: string,
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  if (!normalized.terminalIds.includes(terminalId)) {
    return normalized;
  }
  const activeTerminalGroupId =
    normalized.terminalGroups.find((group) => group.terminalIds.includes(terminalId))?.id ??
    normalized.activeTerminalGroupId;
  if (
    normalized.activeTerminalId === terminalId &&
    normalized.activeTerminalGroupId === activeTerminalGroupId
  ) {
    return normalized;
  }
  return {
    ...normalized,
    activeTerminalId: terminalId,
    activeTerminalGroupId,
  };
}

function clearLegacySplitFields(group: ThreadTerminalGroup): void {
  delete group.splitDirection;
  delete group.paneSizes;
}

function applyGroupLayout(group: ThreadTerminalGroup, layout: TerminalPaneLayout | undefined) {
  if (layout) {
    group.layout = layout;
    group.terminalIds = layoutLeafIds(layout);
  } else {
    delete group.layout;
  }
  clearLegacySplitFields(group);
}

function removeTerminalFromGroupList(
  groups: ThreadTerminalGroup[],
  terminalId: string,
): ThreadTerminalGroup[] {
  const next: ThreadTerminalGroup[] = [];
  for (const group of groups) {
    if (!group.terminalIds.includes(terminalId)) {
      next.push(group);
      continue;
    }
    const terminalIds = group.terminalIds.filter((id) => id !== terminalId);
    if (terminalIds.length === 0) {
      continue;
    }
    const layout = group.layout ? removeTerminalFromLayout(group.layout, terminalId) : undefined;
    const nextGroup: ThreadTerminalGroup = { ...group, terminalIds };
    applyGroupLayout(nextGroup, layout);
    if (!layout) {
      nextGroup.terminalIds = terminalIds;
    }
    next.push(nextGroup);
  }
  return next;
}

function listPlacementIsNoOp(
  terminalIds: readonly string[],
  terminalId: string,
  placement: TerminalSidebarPlacement,
): boolean {
  const fromIndex = terminalIds.indexOf(terminalId);
  if (fromIndex < 0) {
    return false;
  }
  if (placement.type === "end") {
    return fromIndex === terminalIds.length - 1;
  }
  const targetIndex = terminalIds.indexOf(placement.terminalId);
  if (targetIndex < 0) {
    return true;
  }
  if (placement.type === "before") {
    return fromIndex === targetIndex - 1;
  }
  return fromIndex === targetIndex + 1;
}

export function placeTerminalInGroups(
  state: ThreadTerminalUiState,
  terminalId: string,
  destinationGroupId: string,
  placement: TerminalSidebarPlacement,
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  if (!normalized.terminalIds.includes(terminalId)) {
    return normalized;
  }

  const sourceIndex = findGroupIndexByTerminalId(normalized.terminalGroups, terminalId);
  const destIndex = normalized.terminalGroups.findIndex((group) => group.id === destinationGroupId);
  if (sourceIndex < 0 || destIndex < 0) {
    return normalized;
  }

  const dest = normalized.terminalGroups[destIndex]!;
  const crossing = sourceIndex !== destIndex;
  if (crossing && dest.terminalIds.length >= MAX_TERMINALS_PER_GROUP) {
    return normalized;
  }
  if (placement.type !== "end") {
    if (placement.terminalId === terminalId) {
      return normalized;
    }
    if (!dest.terminalIds.includes(placement.terminalId)) {
      return normalized;
    }
  }
  if (!crossing && listPlacementIsNoOp(dest.terminalIds, terminalId, placement)) {
    return normalized;
  }

  let terminalGroups = copyTerminalGroups(normalized.terminalGroups);
  terminalGroups = removeTerminalFromGroupList(terminalGroups, terminalId);
  const destAfterIndex = terminalGroups.findIndex((group) => group.id === destinationGroupId);
  const destAfter = destAfterIndex >= 0 ? terminalGroups[destAfterIndex] : undefined;
  if (!destAfter) {
    return normalized;
  }

  const side: ListDropPlacement = placement.type === "end" ? "after" : placement.type;
  const anchorTerminalId =
    placement.type === "end"
      ? destAfter.terminalIds[destAfter.terminalIds.length - 1]
      : placement.terminalId;
  if (!anchorTerminalId || !destAfter.terminalIds.includes(anchorTerminalId)) {
    destAfter.terminalIds = [terminalId];
    delete destAfter.layout;
    clearLegacySplitFields(destAfter);
  } else {
    applyGroupLayout(
      destAfter,
      insertTerminalBeside(
        destAfter.layout ?? groupLayout(destAfter, destAfter.terminalIds),
        anchorTerminalId,
        terminalId,
        side,
      ),
    );
  }

  return normalizeThreadTerminalUiState({
    ...normalized,
    terminalGroups,
    activeTerminalId: terminalId,
    activeTerminalGroupId: destinationGroupId,
  });
}

export function reorderTerminalGroupsInState(
  state: ThreadTerminalUiState,
  groupId: string,
  placement: TerminalGroupListPlacement,
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  if (groupId === placement.groupId) {
    return normalized;
  }
  const fromIndex = normalized.terminalGroups.findIndex((group) => group.id === groupId);
  const targetIndex = normalized.terminalGroups.findIndex(
    (group) => group.id === placement.groupId,
  );
  if (fromIndex < 0 || targetIndex < 0) {
    return normalized;
  }
  const terminalGroups = copyTerminalGroups(normalized.terminalGroups);
  const [moved] = terminalGroups.splice(fromIndex, 1);
  if (!moved) {
    return normalized;
  }
  const adjustedTarget = fromIndex < targetIndex ? targetIndex - 1 : targetIndex;
  const insertAt = placement.type === "before" ? adjustedTarget : adjustedTarget + 1;
  if (insertAt === fromIndex) {
    return normalized;
  }
  terminalGroups.splice(insertAt, 0, moved);
  return normalizeThreadTerminalUiState({ ...normalized, terminalGroups });
}

export function moveTerminalInGroupState(
  state: ThreadTerminalUiState,
  groupId: string,
  terminalId: string,
  targetTerminalId: string,
  zone: PaneDropZone,
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  const destIndex = normalized.terminalGroups.findIndex((group) => group.id === groupId);
  const dest = normalized.terminalGroups[destIndex];
  if (!dest || !dest.terminalIds.includes(targetTerminalId)) {
    return normalized;
  }
  const sourceIndex = findGroupIndexByTerminalId(normalized.terminalGroups, terminalId);
  if (sourceIndex < 0) {
    return normalized;
  }

  let next = normalized;
  if (sourceIndex !== destIndex) {
    next = placeTerminalInGroups(normalized, terminalId, groupId, { type: "end" });
  }

  const groupIndex = next.terminalGroups.findIndex((group) => group.id === groupId);
  const group = next.terminalGroups[groupIndex];
  if (!group?.layout) {
    return next;
  }
  const layout = moveTerminalInLayout(group.layout, terminalId, targetTerminalId, zone);
  if (!layout) {
    return next;
  }
  const terminalGroups = copyTerminalGroups(next.terminalGroups);
  terminalGroups[groupIndex] = {
    ...terminalGroups[groupIndex]!,
    terminalIds: layoutLeafIds(layout),
    layout,
  };
  return normalizeThreadTerminalUiState({ ...next, terminalGroups });
}

export function closeThreadTerminal(
  state: ThreadTerminalUiState,
  terminalId: string,
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  if (!normalized.terminalIds.includes(terminalId)) {
    return normalized;
  }

  const remainingTerminalIds = normalized.terminalIds.filter((id) => id !== terminalId);
  if (remainingTerminalIds.length === 0) {
    // Closing the last terminal resets the layout but not the thread's main
    // surface choice — a terminal-mode thread stays in terminal mode.
    return {
      ...createDefaultThreadTerminalUiState(),
      mainSurface: normalized.mainSurface,
      terminalFullscreen: normalized.terminalFullscreen,
    };
  }

  const closedTerminalIndex = normalized.terminalIds.indexOf(terminalId);
  const nextActiveTerminalId =
    normalized.activeTerminalId === terminalId
      ? (remainingTerminalIds[Math.min(closedTerminalIndex, remainingTerminalIds.length - 1)] ??
        remainingTerminalIds[0] ??
        "")
      : normalized.activeTerminalId;

  const terminalGroups: ThreadTerminalGroup[] = [];
  for (const group of normalized.terminalGroups) {
    const terminalIds = group.terminalIds.filter((id) => id !== terminalId);
    if (terminalIds.length > 0) {
      terminalGroups.push({ ...group, terminalIds });
    }
  }

  const nextActiveTerminalGroupId =
    terminalGroups.find((group) => group.terminalIds.includes(nextActiveTerminalId))?.id ??
    terminalGroups[0]?.id ??
    fallbackGroupId(nextActiveTerminalId);

  return normalizeThreadTerminalUiState({
    mainSurface: normalized.mainSurface,
    terminalFullscreen: normalized.terminalFullscreen,
    terminalHeight: normalized.terminalHeight,
    sidebarWidth: normalized.sidebarWidth,
    terminalIds: remainingTerminalIds,
    activeTerminalId: nextActiveTerminalId,
    terminalGroups,
    activeTerminalGroupId: nextActiveTerminalGroupId,
  });
}

export function reconcileThreadTerminalSessionIds(
  state: ThreadTerminalUiState,
  nextIds: string[],
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  if (arraysEqual(normalized.terminalIds, nextIds)) {
    return normalized;
  }

  const nextActiveTerminalId = nextIds.includes(normalized.activeTerminalId)
    ? normalized.activeTerminalId
    : (nextIds[0] ?? "");

  const terminalGroups = normalizeTerminalGroups(normalized.terminalGroups, nextIds);
  const activeGroupIdFromTerminal =
    terminalGroups.find((group) => group.terminalIds.includes(nextActiveTerminalId))?.id ?? null;

  return normalizeThreadTerminalUiState({
    ...normalized,
    terminalIds: nextIds,
    activeTerminalId: nextActiveTerminalId,
    terminalGroups,
    activeTerminalGroupId: activeGroupIdFromTerminal ?? terminalGroups[0]?.id ?? "",
  });
}
