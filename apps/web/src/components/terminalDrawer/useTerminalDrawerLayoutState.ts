import type { ThreadId } from "@t3tools/contracts";
import {
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { useLatestRef } from "~/hooks/useLatestRef";
import { TERMINAL_GROUP_DRAG_MIME, TERMINAL_PANE_DRAG_MIME } from "../../lib/terminalFileDrop";
import { MIN_PANE_FRACTION } from "../../terminalPaneLayout";
import type {
  TerminalGroupListPlacement,
  TerminalSidebarPlacement,
} from "../../terminalUiStateStore";
import { MAX_TERMINALS_PER_GROUP, type ThreadTerminalGroup } from "../../types";
import { clampDrawerHeight } from "../ThreadTerminalDrawer.logic";
import type { SidebarDropTarget } from "./TerminalPaneChrome";

export interface SplitSizesDraft {
  readonly groupId: string;
  readonly pathKey: string;
  readonly sizes: number[];
}

export function normalizeTerminalIds(terminalIds: ReadonlyArray<string>): string[] {
  const normalizedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of terminalIds) {
    const trimmedId = id.trim();
    if (trimmedId.length === 0 || seen.has(trimmedId)) continue;
    seen.add(trimmedId);
    normalizedIds.push(trimmedId);
  }
  return normalizedIds;
}

export function resolveTerminalGroups(
  normalizedTerminalIds: ReadonlyArray<string>,
  terminalGroups: ReadonlyArray<ThreadTerminalGroup>,
): ThreadTerminalGroup[] {
  if (normalizedTerminalIds.length === 0) {
    return [];
  }
  const validTerminalIdSet = new Set(normalizedTerminalIds);
  const assignedTerminalIds = new Set<string>();
  const usedGroupIds = new Set<string>();
  const nextGroups: ThreadTerminalGroup[] = [];

  const assignUniqueGroupId = (groupId: string): string => {
    if (!usedGroupIds.has(groupId)) {
      usedGroupIds.add(groupId);
      return groupId;
    }
    let suffix = 2;
    while (usedGroupIds.has(`${groupId}-${suffix}`)) {
      suffix += 1;
    }
    const uniqueGroupId = `${groupId}-${suffix}`;
    usedGroupIds.add(uniqueGroupId);
    return uniqueGroupId;
  };

  for (const terminalGroup of terminalGroups) {
    const nextTerminalIds: string[] = [];
    const seenGroupTerminalIds = new Set<string>();
    for (const id of terminalGroup.terminalIds) {
      const terminalId = id.trim();
      if (terminalId.length === 0) continue;
      if (seenGroupTerminalIds.has(terminalId)) continue;
      seenGroupTerminalIds.add(terminalId);
      if (!validTerminalIdSet.has(terminalId)) continue;
      if (assignedTerminalIds.has(terminalId)) continue;
      nextTerminalIds.push(terminalId);
    }
    if (nextTerminalIds.length === 0) continue;

    for (const terminalId of nextTerminalIds) {
      assignedTerminalIds.add(terminalId);
    }

    const baseGroupId =
      terminalGroup.id.trim().length > 0
        ? terminalGroup.id.trim()
        : `group-${nextTerminalIds[0] ?? normalizedTerminalIds[0] ?? ""}`;
    nextGroups.push({
      id: assignUniqueGroupId(baseGroupId),
      terminalIds: nextTerminalIds,
      ...(terminalGroup.splitDirection === "vertical"
        ? { splitDirection: "vertical" as const }
        : {}),
      ...(terminalGroup.paneSizes && terminalGroup.paneSizes.length === nextTerminalIds.length
        ? { paneSizes: [...terminalGroup.paneSizes] }
        : {}),
      ...(terminalGroup.layout ? { layout: terminalGroup.layout } : {}),
    });
  }

  for (const terminalId of normalizedTerminalIds) {
    if (assignedTerminalIds.has(terminalId)) continue;
    nextGroups.push({
      id: assignUniqueGroupId(`group-${terminalId}`),
      terminalIds: [terminalId],
    });
  }

  const terminalOrderIndex = new Map(
    normalizedTerminalIds.map((id, index) => [id, index] as const),
  );
  nextGroups.sort((left, right) => {
    const rank = (ids: readonly string[]) =>
      Math.min(...ids.map((id) => terminalOrderIndex.get(id) ?? Number.POSITIVE_INFINITY));
    return rank(left.terminalIds) - rank(right.terminalIds);
  });

  return nextGroups;
}

export function resolveActiveTerminalGroupIndex(
  resolvedTerminalGroups: ReadonlyArray<ThreadTerminalGroup>,
  activeTerminalGroupId: string,
  resolvedActiveTerminalId: string,
): number {
  const indexById = resolvedTerminalGroups.findIndex(
    (terminalGroup) => terminalGroup.id === activeTerminalGroupId,
  );
  if (indexById >= 0) return indexById;
  const indexByTerminal = resolvedTerminalGroups.findIndex((terminalGroup) =>
    terminalGroup.terminalIds.includes(resolvedActiveTerminalId),
  );
  return indexByTerminal >= 0 ? indexByTerminal : 0;
}

/**
 * Manages bottom-drawer height dragging, window resize clamping, and height
 * persistence across thread switches and visibility toggles.
 */
export function useTerminalDrawerHeight(options: {
  readonly threadId: ThreadId;
  readonly height: number;
  readonly visible: boolean;
  readonly onHeightChange: (height: number) => void;
}) {
  const { threadId, height, visible, onHeightChange } = options;
  const controlledDrawerHeight = clampDrawerHeight(height);
  const [drawerHeightState, setDrawerHeightState] = useState(() => ({
    threadId,
    height: controlledDrawerHeight,
  }));
  const drawerHeight =
    drawerHeightState.threadId === threadId ? drawerHeightState.height : controlledDrawerHeight;
  const setDrawerHeight = useCallback(
    (update: SetStateAction<number>) => {
      setDrawerHeightState((current) => {
        const currentHeight =
          current.threadId === threadId ? current.height : controlledDrawerHeight;
        const nextHeight = typeof update === "function" ? update(currentHeight) : update;
        return nextHeight === currentHeight && current.threadId === threadId
          ? current
          : { threadId, height: nextHeight };
      });
    },
    [controlledDrawerHeight, threadId],
  );
  const setDrawerHeightFromWindowResize = useEffectEvent((nextHeight: number) => {
    setDrawerHeight(nextHeight);
  });
  const [resizeEpoch, setResizeEpoch] = useState(0);
  const drawerHeightRef = useRef(drawerHeight);
  const lastSyncedHeightRef = useRef(controlledDrawerHeight);
  const onHeightChangeRef = useRef(onHeightChange);
  const resizeStateRef = useRef<{
    pointerId: number;
    startY: number;
    startHeight: number;
  } | null>(null);
  const didResizeDuringDragRef = useRef(false);

  useEffect(() => {
    onHeightChangeRef.current = onHeightChange;
  }, [onHeightChange]);

  useEffect(() => {
    drawerHeightRef.current = drawerHeight;
  }, [drawerHeight]);

  const syncHeight = useCallback((nextHeight: number) => {
    const clampedHeight = clampDrawerHeight(nextHeight);
    if (lastSyncedHeightRef.current === clampedHeight) return;
    lastSyncedHeightRef.current = clampedHeight;
    onHeightChangeRef.current(clampedHeight);
  }, []);

  useEffect(() => {
    lastSyncedHeightRef.current = controlledDrawerHeight;
  }, [controlledDrawerHeight, threadId]);

  const handleResizePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    didResizeDuringDragRef.current = false;
    resizeStateRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight: drawerHeightRef.current,
    };
  }, []);

  const handleResizePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const resizeState = resizeStateRef.current;
      if (!resizeState || resizeState.pointerId !== event.pointerId) return;
      event.preventDefault();
      const clampedHeight = clampDrawerHeight(
        resizeState.startHeight + (resizeState.startY - event.clientY),
      );
      if (clampedHeight === drawerHeightRef.current) {
        return;
      }
      didResizeDuringDragRef.current = true;
      drawerHeightRef.current = clampedHeight;
      setDrawerHeight(clampedHeight);
    },
    [setDrawerHeight],
  );

  const handleResizePointerEnd = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const resizeState = resizeStateRef.current;
      if (!resizeState || resizeState.pointerId !== event.pointerId) return;
      resizeStateRef.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      if (!didResizeDuringDragRef.current) {
        return;
      }
      syncHeight(drawerHeightRef.current);
      setResizeEpoch((value) => value + 1);
    },
    [syncHeight],
  );

  useEffect(() => {
    if (!visible) {
      return;
    }

    const onWindowResize = () => {
      const clampedHeight = clampDrawerHeight(drawerHeightRef.current);
      const changed = clampedHeight !== drawerHeightRef.current;
      if (changed) {
        setDrawerHeightFromWindowResize(clampedHeight);
        drawerHeightRef.current = clampedHeight;
      }
      if (!resizeStateRef.current) {
        syncHeight(clampedHeight);
      }
      setResizeEpoch((value) => value + 1);
    };
    window.addEventListener("resize", onWindowResize);
    return () => {
      window.removeEventListener("resize", onWindowResize);
    };
  }, [syncHeight, visible]);

  useEffect(() => {
    if (!visible) {
      return;
    }
    setResizeEpoch((value) => value + 1);
  }, [visible]);

  useEffect(() => {
    return () => {
      syncHeight(drawerHeightRef.current);
    };
  }, [syncHeight]);

  return {
    drawerHeight,
    resizeEpoch,
    handleResizePointerDown,
    handleResizePointerMove,
    handleResizePointerEnd,
  };
}

/** Tracks pointer-dragged split divider fractions until pointer release. */
export function useTerminalSplitDividerDrag(options: {
  readonly activeGroupIdResolved: string;
  readonly onSplitSizesChange:
    | ((groupId: string, path: number[], sizes: number[]) => void)
    | undefined;
}) {
  const { activeGroupIdResolved, onSplitSizesChange } = options;
  const [splitSizesDraft, setSplitSizesDraft] = useState<SplitSizesDraft | null>(null);
  const splitSizesDraftRef = useLatestRef(splitSizesDraft);
  const splitDividerDragRef = useRef<{
    pointerId: number;
    path: number[];
    pathKey: string;
    index: number;
    direction: "horizontal" | "vertical";
    startCoord: number;
    startSizes: number[];
    containerSpan: number;
  } | null>(null);

  const handleSplitDividerPointerDown =
    (path: number[], index: number, direction: "horizontal" | "vertical", sizes: number[]) =>
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const container = event.currentTarget.parentElement;
      if (!container) return;
      const bounds = container.getBoundingClientRect();
      const containerSpan = direction === "vertical" ? bounds.height : bounds.width;
      if (containerSpan <= 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      splitDividerDragRef.current = {
        pointerId: event.pointerId,
        path,
        pathKey: path.join("."),
        index,
        direction,
        startCoord: direction === "vertical" ? event.clientY : event.clientX,
        startSizes: [...sizes],
        containerSpan,
      };
    };

  const handleSplitDividerPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = splitDividerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const coord = drag.direction === "vertical" ? event.clientY : event.clientX;
    const deltaFraction = (coord - drag.startCoord) / drag.containerSpan;
    const sizes = [...drag.startSizes];
    const nearSize = sizes[drag.index] ?? 0;
    const farSize = sizes[drag.index + 1] ?? 0;
    const pairTotal = nearSize + farSize;
    if (pairTotal <= MIN_PANE_FRACTION * 2) return;
    const nextNearSize = Math.min(
      Math.max(nearSize + deltaFraction, MIN_PANE_FRACTION),
      pairTotal - MIN_PANE_FRACTION,
    );
    sizes[drag.index] = nextNearSize;
    sizes[drag.index + 1] = pairTotal - nextNearSize;
    setSplitSizesDraft({ groupId: activeGroupIdResolved, pathKey: drag.pathKey, sizes });
  };

  const handleSplitDividerPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = splitDividerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    splitDividerDragRef.current = null;
    const draft = splitSizesDraftRef.current;
    if (draft && draft.groupId === activeGroupIdResolved && draft.pathKey === drag.pathKey) {
      onSplitSizesChange?.(activeGroupIdResolved, drag.path, draft.sizes);
    }
    setSplitSizesDraft(null);
  };

  return {
    splitSizesDraft,
    handleSplitDividerPointerDown,
    handleSplitDividerPointerMove,
    handleSplitDividerPointerEnd,
  };
}

/** Tracks sidebar terminal/group drag state and commits drops to group handlers. */
export function useTerminalSidebarDrag(options: {
  readonly onMoveTerminalToGroup:
    | ((
        terminalId: string,
        destinationGroupId: string,
        placement: TerminalSidebarPlacement,
      ) => void)
    | undefined;
  readonly onReorderTerminalGroups:
    | ((groupId: string, placement: TerminalGroupListPlacement) => void)
    | undefined;
}) {
  const { onMoveTerminalToGroup, onReorderTerminalGroups } = options;
  const draggedTerminalIdRef = useRef<string | null>(null);
  const draggedGroupIdRef = useRef<string | null>(null);
  const [sidebarDropTarget, setSidebarDropTargetState] = useState<SidebarDropTarget | null>(null);
  const sidebarDropTargetRef = useRef<SidebarDropTarget | null>(null);
  const setSidebarDropTarget = (update: SetStateAction<SidebarDropTarget | null>) => {
    setSidebarDropTargetState((current) => {
      const next = typeof update === "function" ? update(current) : update;
      sidebarDropTargetRef.current = next;
      return next;
    });
  };
  const clearSidebarDrag = () => {
    draggedGroupIdRef.current = null;
    setSidebarDropTarget(null);
  };
  const clearTerminalDrag = () => {
    draggedTerminalIdRef.current = null;
    clearSidebarDrag();
  };
  const groupCanAcceptTerminal = (group: ThreadTerminalGroup, terminalId: string) =>
    group.terminalIds.includes(terminalId) || group.terminalIds.length < MAX_TERMINALS_PER_GROUP;
  const beginTerminalDrag = (event: ReactDragEvent, terminalId: string) => {
    draggedTerminalIdRef.current = terminalId;
    draggedGroupIdRef.current = null;
    event.dataTransfer.setData(TERMINAL_PANE_DRAG_MIME, terminalId);
    event.dataTransfer.effectAllowed = "move";
  };
  const beginGroupDrag = (event: ReactDragEvent, groupId: string) => {
    draggedGroupIdRef.current = groupId;
    draggedTerminalIdRef.current = null;
    event.dataTransfer.setData(TERMINAL_GROUP_DRAG_MIME, groupId);
    event.dataTransfer.effectAllowed = "move";
  };
  const commitSidebarDrop = () => {
    const target = sidebarDropTargetRef.current;
    const draggedTerminalId = draggedTerminalIdRef.current;
    const draggedGroupId = draggedGroupIdRef.current;
    draggedTerminalIdRef.current = null;
    clearSidebarDrag();
    if (!target) {
      return;
    }
    if (draggedTerminalId && onMoveTerminalToGroup) {
      if (target.kind === "terminal") {
        onMoveTerminalToGroup(draggedTerminalId, target.groupId, {
          type: target.placement,
          terminalId: target.terminalId,
        });
        return;
      }
      onMoveTerminalToGroup(draggedTerminalId, target.groupId, { type: "end" });
      return;
    }
    if (draggedGroupId && onReorderTerminalGroups && target.kind === "group") {
      if (target.placement === "into" || target.groupId === draggedGroupId) {
        return;
      }
      onReorderTerminalGroups(draggedGroupId, {
        type: target.placement,
        groupId: target.groupId,
      });
    }
  };

  return {
    draggedTerminalIdRef,
    draggedGroupIdRef,
    sidebarDropTarget,
    setSidebarDropTarget,
    clearSidebarDrag,
    clearTerminalDrag,
    groupCanAcceptTerminal,
    beginTerminalDrag,
    beginGroupDrag,
    commitSidebarDrop,
  };
}
