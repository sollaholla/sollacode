import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ResolvedKeybindingsConfig, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { getTerminalLabel } from "@t3tools/shared/terminalLabels";
import { terminalCommandProviderDriver } from "@t3tools/shared/terminalProvider";
import {
  type ComponentType,
  type DragEvent as ReactDragEvent,
  Fragment,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SetStateAction,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLatestRef } from "~/hooks/useLatestRef";
import { cn } from "~/lib/utils";
import type { TerminalContextSelection } from "~/lib/terminalContext";
import { useIsMobile } from "../../hooks/useMediaQuery";
import { TERMINAL_GROUP_DRAG_MIME, TERMINAL_PANE_DRAG_MIME } from "../../lib/terminalFileDrop";
import { useKnownTerminalSessions } from "../../state/terminalSessions";
import {
  layoutLeafIds,
  MIN_PANE_FRACTION,
  normalizeGroupLayout,
  type PaneDropZone,
  paneDropZoneForPoint,
} from "../../terminalPaneLayout";
import {
  type TerminalGroupListPlacement,
  type TerminalSidebarPlacement,
  useTerminalUiStateStore,
} from "../../terminalUiStateStore";
import {
  isBrowserPaneId,
  MAX_TERMINALS_PER_GROUP,
  type TerminalPaneLayout,
  type ThreadTerminalGroup,
} from "../../types";
import { TerminalLaunchPad, type TerminalLaunchProvider } from "../terminal/TerminalLaunchPad";
import {
  canSplitTerminalGroup,
  clampDrawerHeight,
  EMPTY_TERMINAL_IDS,
} from "../ThreadTerminalDrawer.logic";
import { TerminalGroupSidebar } from "./TerminalGroupSidebar";
import {
  type SidebarDropTarget,
  TerminalFloatingActions,
  TerminalPaneDropOverlay,
  TerminalPaneHeader,
  TerminalTabStrip,
} from "./TerminalPaneChrome";
import type { TerminalLaunchLocation, TerminalViewportProps } from "./terminalViewportHelpers";

export interface ThreadTerminalDrawerProps {
  mode?: "drawer" | "panel";
  /**
   * Overrides the keyboard-shortcut owner attribute. The terminal-mode main
   * surface renders in panel mode but its layout lives in the drawer store,
   * so its shortcuts must route through the drawer actions.
   */
  focusOwner?: "drawer" | "right-panel";
  /** Show a per-pane title bar with a drag handle for swapping panes. */
  showPaneHeaders?: boolean;
  /**
   * `tabs` is opt-in fullscreen chrome: one visible pane and a top tab strip.
   * The default `split` layout keeps the nested pane workspace.
   */
  paneLayout?: "split" | "tabs";
  tabStripTrailing?: ReactNode;
  threadRef: ScopedThreadRef;
  threadId: ThreadId;
  cwd: string;
  worktreePath?: string | null;
  runtimeEnv?: Record<string, string>;
  visible?: boolean;
  /** Bumped by the container when the surface returns to view; see TerminalViewport.nudgeEpoch. */
  nudgeEpoch?: number;
  height: number;
  terminalIds: string[];
  activeTerminalId: string;
  terminalGroups: ThreadTerminalGroup[];
  activeTerminalGroupId: string;
  focusRequestId: number;
  onSplitTerminal: (terminalId: string) => void;
  onSplitTerminalVertical: (terminalId: string) => void;
  /**
   * Whether panes may be split. The right panel sets this false: it shows one
   * terminal per tab, and a split would put two terminals behind one tab where
   * only one of them could be named or closed.
   */
  allowSplit?: boolean | undefined;
  /** Add a pane to the layout; the drawer picks the split direction from the active pane's shape. */
  onNewTerminal: (direction?: "horizontal" | "vertical") => void;
  /** Launch pad: open several panes at once, typing each non-null command into its shell. */
  onLaunchTerminals?: ((commands: ReadonlyArray<string | null>) => void) | undefined;
  /** Installed provider CLIs offered by the launch pad. */
  launchProviders?: ReadonlyArray<TerminalLaunchProvider> | undefined;
  /** Dock the thread's browser as a pane; absent hides the Browser option. */
  onAddBrowserPane?: ((direction?: "horizontal" | "vertical") => void) | undefined;
  /** Renders the browser surface inside a docked pane. */
  renderBrowserPane?: (() => ReactNode) | undefined;
  splitShortcutLabel?: string | undefined;
  splitVerticalShortcutLabel?: string | undefined;
  newShortcutLabel?: string | undefined;
  closeShortcutLabel?: string | undefined;
  onActiveTerminalChange: (terminalId: string) => void;
  onCloseTerminal: (terminalId: string) => void;
  onHeightChange: (height: number) => void;
  /**
   * Drag-drop one pane onto another: a center drop swaps them, an edge drop
   * splits the target pane and places the dragged terminal on that side.
   */
  onMoveTerminal?: (
    groupId: string,
    terminalId: string,
    targetTerminalId: string,
    zone: PaneDropZone,
  ) => void;
  /** Sidebar list: drop a terminal before/after another, or onto a group. */
  onMoveTerminalToGroup?: (
    terminalId: string,
    destinationGroupId: string,
    placement: TerminalSidebarPlacement,
  ) => void;
  /** Sidebar list: drop a group before/after another group. */
  onReorderTerminalGroups?: (groupId: string, placement: TerminalGroupListPlacement) => void;
  /** Terminal-mode fullscreen toggle; absent hides the control. */
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  /** Persist dragged fractions for the split node at `path`; absent disables the dividers. */
  onSplitSizesChange?: (groupId: string, path: number[], sizes: number[]) => void;
  /** Rename a group from its sidebar header; absent disables renaming. */
  onRenameGroup?: (groupId: string, name: string) => void;
  /** Width of the group sidebar in pixels. */
  sidebarWidth?: number;
  /** Persist a dragged sidebar width; absent keeps the sidebar fixed. */
  onSidebarWidthChange?: (width: number) => void;
  onAddTerminalContext: (selection: TerminalContextSelection) => void;
  keybindings: ResolvedKeybindingsConfig;
  /** Prefer server-provided tab titles when present (e.g. active subprocess name). */
  terminalLabelsById?: ReadonlyMap<string, string>;
  /** Prefer per-session launch locations when the server already knows a terminal. */
  terminalLaunchLocationsById?: ReadonlyMap<string, TerminalLaunchLocation>;
}

export function TerminalDrawerWorkspace({
  ViewportComponent,
  mode = "drawer",
  focusOwner,
  showPaneHeaders = false,
  allowSplit = true,
  paneLayout = "split",
  tabStripTrailing,
  threadRef,
  threadId,
  cwd,
  worktreePath,
  runtimeEnv,
  visible = true,
  nudgeEpoch,
  height,
  terminalIds,
  activeTerminalId,
  terminalGroups,
  activeTerminalGroupId,
  focusRequestId,
  onSplitTerminal,
  onSplitTerminalVertical,
  onNewTerminal,
  onLaunchTerminals,
  launchProviders,
  onAddBrowserPane,
  renderBrowserPane,
  splitShortcutLabel,
  splitVerticalShortcutLabel,
  newShortcutLabel,
  closeShortcutLabel,
  onActiveTerminalChange,
  onCloseTerminal,
  onHeightChange,
  onMoveTerminal,
  onMoveTerminalToGroup,
  onReorderTerminalGroups,
  fullscreen = false,
  onToggleFullscreen,
  onSplitSizesChange,
  onRenameGroup,
  sidebarWidth,
  onSidebarWidthChange,
  onAddTerminalContext,
  keybindings,
  terminalLabelsById,
  terminalLaunchLocationsById,
}: ThreadTerminalDrawerProps & {
  readonly ViewportComponent: ComponentType<TerminalViewportProps>;
}) {
  const isPanel = mode === "panel";
  const isNarrowScreen = useIsMobile();
  const terminalThreadStateKey = scopedThreadKey(threadRef);
  const locallyOpeningTerminalIds = useTerminalUiStateStore(
    (state) =>
      state.pendingOpenTerminalIdsByThreadKey[terminalThreadStateKey] ?? EMPTY_TERMINAL_IDS,
  );
  const locallyOpeningTerminalIdSet = useMemo(
    () => new Set(locallyOpeningTerminalIds),
    [locallyOpeningTerminalIds],
  );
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

  const normalizedTerminalIds = useMemo(() => {
    const normalizedIds: string[] = [];
    const seen = new Set<string>();
    for (const id of terminalIds) {
      const trimmedId = id.trim();
      if (trimmedId.length === 0 || seen.has(trimmedId)) continue;
      seen.add(trimmedId);
      normalizedIds.push(trimmedId);
    }
    return normalizedIds;
  }, [terminalIds]);

  const resolvedActiveTerminalId =
    normalizedTerminalIds.length === 0
      ? ""
      : normalizedTerminalIds.includes(activeTerminalId)
        ? activeTerminalId
        : (normalizedTerminalIds[0] ?? "");

  const resolvedTerminalGroups = useMemo(() => {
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
  }, [normalizedTerminalIds, terminalGroups]);

  const resolvedActiveGroupIndex = useMemo(() => {
    const indexById = resolvedTerminalGroups.findIndex(
      (terminalGroup) => terminalGroup.id === activeTerminalGroupId,
    );
    if (indexById >= 0) return indexById;
    const indexByTerminal = resolvedTerminalGroups.findIndex((terminalGroup) =>
      terminalGroup.terminalIds.includes(resolvedActiveTerminalId),
    );
    return indexByTerminal >= 0 ? indexByTerminal : 0;
  }, [activeTerminalGroupId, resolvedActiveTerminalId, resolvedTerminalGroups]);

  const visibleTerminalIds =
    resolvedTerminalGroups[resolvedActiveGroupIndex]?.terminalIds ??
    (normalizedTerminalIds.length > 0 ? [resolvedActiveTerminalId] : []);
  const activeTerminalGroup = resolvedTerminalGroups[resolvedActiveGroupIndex];
  const activeGroupIdResolved = activeTerminalGroup?.id ?? "";
  const activeGroupLayout = useMemo(
    () =>
      activeTerminalGroup
        ? normalizeGroupLayout(activeTerminalGroup.layout, activeTerminalGroup.terminalIds, {
            ...(activeTerminalGroup.splitDirection !== undefined
              ? { splitDirection: activeTerminalGroup.splitDirection }
              : {}),
            ...(activeTerminalGroup.paneSizes !== undefined
              ? { paneSizes: activeTerminalGroup.paneSizes }
              : {}),
          })
        : undefined,
    [activeTerminalGroup],
  );
  const [splitSizesDraft, setSplitSizesDraft] = useState<{
    groupId: string;
    pathKey: string;
    sizes: number[];
  } | null>(null);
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
  const draggedTerminalIdRef = useRef<string | null>(null);
  const draggedGroupIdRef = useRef<string | null>(null);
  const [paneDropTarget, setPaneDropTarget] = useState<{
    terminalId: string;
    zone: PaneDropZone;
  } | null>(null);
  const [sidebarDropTarget, setSidebarDropTargetState] = useState<SidebarDropTarget | null>(null);
  const sidebarDropTargetRef = useRef<SidebarDropTarget | null>(null);
  const setSidebarDropTarget = (update: SetStateAction<SidebarDropTarget | null>) => {
    setSidebarDropTargetState((current) => {
      const next = typeof update === "function" ? update(current) : update;
      sidebarDropTargetRef.current = next;
      return next;
    });
  };
  const canDragSidebarTerminals = onMoveTerminalToGroup !== undefined;
  // Groups still exist in the data (a group is the set of panes a split shows
  // together) but the list never shows them: one flat list of terminals,
  // no headers, no group drag. Grouping was a concept nobody asked for.
  const canDragSidebarGroups = false;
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
  const isTabLayout = isNarrowScreen || paneLayout === "tabs";
  const hasTerminalSidebar = !isTabLayout && normalizedTerminalIds.length > 1;
  const isSplitView = !isTabLayout && visibleTerminalIds.length > 1;
  const showGroupHeaders = false;
  const hasReachedSplitLimit = !allowSplit || visibleTerminalIds.length >= MAX_TERMINALS_PER_GROUP;
  const terminalLabelById = useMemo(() => {
    const next = new Map<string, string>();
    for (const terminalId of normalizedTerminalIds) {
      next.set(terminalId, terminalLabelsById?.get(terminalId) ?? getTerminalLabel(terminalId));
    }
    return next;
  }, [normalizedTerminalIds, terminalLabelsById]);
  const knownSessions = useKnownTerminalSessions({
    environmentId: threadRef.environmentId,
    threadId,
  });
  const terminalAppearanceById = useMemo(() => {
    const next = new Map<
      string,
      { working: boolean; driverKind: ReturnType<typeof terminalCommandProviderDriver> }
    >();
    for (const session of knownSessions) {
      next.set(session.target.terminalId, {
        working: session.state.working,
        driverKind: terminalCommandProviderDriver(session.state.summary?.label),
      });
    }
    return next;
  }, [knownSessions]);
  const resolveTerminalLaunchLocation = useCallback(
    (terminalId: string): TerminalLaunchLocation => {
      return (
        terminalLaunchLocationsById?.get(terminalId) ?? {
          cwd,
          ...(worktreePath !== undefined ? { worktreePath } : {}),
          ...(runtimeEnv ? { runtimeEnv } : {}),
        }
      );
    },
    [cwd, runtimeEnv, terminalLaunchLocationsById, worktreePath],
  );
  const splitTerminalActionLabel = hasReachedSplitLimit
    ? `Split Terminal Horizontally (max ${MAX_TERMINALS_PER_GROUP} panes)`
    : splitShortcutLabel
      ? `Split Terminal Horizontally (${splitShortcutLabel})`
      : "Split Terminal Horizontally";
  const splitTerminalVerticalActionLabel = hasReachedSplitLimit
    ? `Split Terminal Vertically (max ${MAX_TERMINALS_PER_GROUP} panes)`
    : splitVerticalShortcutLabel
      ? `Split Terminal Vertically (${splitVerticalShortcutLabel})`
      : "Split Terminal Vertically";
  const canAddPane =
    isPanel || (activeTerminalGroup?.terminalIds.length ?? 0) < MAX_TERMINALS_PER_GROUP;
  // A lone pane already fills the workspace, so fullscreen has nothing to do.
  const canToggleFullscreen = normalizedTerminalIds.length > 1;
  const newTerminalActionLabel = !canAddPane
    ? `New Terminal (max ${MAX_TERMINALS_PER_GROUP} panes)`
    : newShortcutLabel
      ? `New Terminal (${newShortcutLabel})`
      : "New Terminal";
  const closeTerminalActionLabel = closeShortcutLabel
    ? `Close Terminal (${closeShortcutLabel})`
    : "Close Terminal";
  const canSplitTerminal = useCallback(
    (terminalId: string) => {
      const group = resolvedTerminalGroups.find((candidate) =>
        candidate.terminalIds.includes(terminalId),
      );
      return canSplitTerminalGroup({
        allowSplit,
        groupSize: group?.terminalIds.length ?? 0,
      });
    },
    [allowSplit, resolvedTerminalGroups],
  );
  const splitHorizontalLabelFor = useCallback(
    (terminalId: string) =>
      canSplitTerminal(terminalId)
        ? splitShortcutLabel
          ? `Split Terminal Horizontally (${splitShortcutLabel})`
          : "Split Terminal Horizontally"
        : `Split Terminal Horizontally (max ${MAX_TERMINALS_PER_GROUP} panes)`,
    [canSplitTerminal, splitShortcutLabel],
  );
  const splitVerticalLabelFor = useCallback(
    (terminalId: string) =>
      canSplitTerminal(terminalId)
        ? splitVerticalShortcutLabel
          ? `Split Terminal Vertically (${splitVerticalShortcutLabel})`
          : "Split Terminal Vertically"
        : `Split Terminal Vertically (max ${MAX_TERMINALS_PER_GROUP} panes)`,
    [canSplitTerminal, splitVerticalShortcutLabel],
  );
  const onSplitTerminalAction = useCallback(
    (terminalId: string) => {
      if (!canSplitTerminal(terminalId)) return;
      onSplitTerminal(terminalId);
    },
    [canSplitTerminal, onSplitTerminal],
  );
  const onSplitTerminalVerticalAction = useCallback(
    (terminalId: string) => {
      if (!canSplitTerminal(terminalId)) return;
      onSplitTerminalVertical(terminalId);
    },
    [canSplitTerminal, onSplitTerminalVertical],
  );
  // Side by side when the active pane is wide, stacked when it is tall, so a
  // fresh pane lands where there is room instead of always slicing one axis.
  const resolveNewPaneDirection = useCallback((): "horizontal" | "vertical" => {
    const pane =
      typeof document === "undefined"
        ? null
        : document.querySelector<HTMLElement>(
            `[data-terminal-pane-id="${CSS.escape(resolvedActiveTerminalId)}"]`,
          );
    if (!pane) return "horizontal";
    const rect = pane.getBoundingClientRect();
    return rect.width >= rect.height * 1.2 ? "horizontal" : "vertical";
  }, [resolvedActiveTerminalId]);
  const onNewTerminalAction = useCallback(() => {
    if (!canAddPane) return;
    onNewTerminal(resolveNewPaneDirection());
  }, [canAddPane, onNewTerminal, resolveNewPaneDirection]);
  const onNewBrowserAction = useMemo(
    () =>
      onAddBrowserPane
        ? () => {
            onAddBrowserPane(resolveNewPaneDirection());
          }
        : undefined,
    [onAddBrowserPane, resolveNewPaneDirection],
  );
  const paneHeaderProps = (terminalId: string) => ({
    terminalLabel: terminalLabelById.get(terminalId) ?? "Terminal",
    working: terminalAppearanceById.get(terminalId)?.working === true,
    driverKind: terminalAppearanceById.get(terminalId)?.driverKind ?? null,
    canSplit: canSplitTerminal(terminalId),
    splitHorizontalLabel: splitHorizontalLabelFor(terminalId),
    splitVerticalLabel: splitVerticalLabelFor(terminalId),
    newTerminalLabel: newTerminalActionLabel,
    closeTerminalLabel: `Close ${terminalLabelById.get(terminalId) ?? "terminal"}${
      terminalId === resolvedActiveTerminalId && closeShortcutLabel
        ? ` (${closeShortcutLabel})`
        : ""
    }`,
    ...(onToggleFullscreen !== undefined
      ? { fullscreen, onToggleFullscreen, fullscreenDisabled: !canToggleFullscreen }
      : {}),
    onSplitHorizontal: () => onSplitTerminalAction(terminalId),
    onSplitVertical: () => onSplitTerminalVerticalAction(terminalId),
    onNew: onNewTerminalAction,
    onNewBrowser: onNewBrowserAction,
    active: terminalId === resolvedActiveTerminalId,
    onClose: () => onCloseTerminal(terminalId),
  });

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

  if (normalizedTerminalIds.length === 0) {
    return (
      <aside
        data-terminal-owner={focusOwner ?? (isPanel ? "right-panel" : "drawer")}
        className={cn(
          "thread-terminal-drawer relative flex min-w-0 flex-col overflow-hidden bg-background",
          isPanel ? "h-full flex-1" : "shrink-0 border-t border-[var(--line)]",
        )}
        style={isPanel ? undefined : { height: `${drawerHeight}px` }}
      >
        {!isPanel ? (
          <div
            className="absolute inset-x-0 top-0 z-20 h-1.5 cursor-row-resize"
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handleResizePointerEnd}
            onPointerCancel={handleResizePointerEnd}
          />
        ) : null}
        {isTabLayout ? (
          <div className="flex h-8 shrink-0 items-center justify-end gap-0.5 border-b border-[var(--line)] px-1.5">
            {tabStripTrailing}
          </div>
        ) : null}
        {onLaunchTerminals ? (
          <TerminalLaunchPad
            providers={launchProviders ?? []}
            maxTerminals={MAX_TERMINALS_PER_GROUP}
            onLaunch={onLaunchTerminals}
            onAddBrowser={onNewBrowserAction}
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 py-6 text-center text-sm text-muted-foreground">
            <p>No terminal sessions for this thread yet.</p>
            <button
              type="button"
              className="rounded-[10px] border border-[var(--line)] bg-surface-row px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover"
              onClick={onNewTerminalAction}
            >
              {newTerminalActionLabel}
            </button>
          </div>
        )}
      </aside>
    );
  }

  const activeTerminalLaunchLocation = resolveTerminalLaunchLocation(resolvedActiveTerminalId);

  const renderTerminalPane = (terminalId: string): ReactNode => {
    const terminalLaunchLocation = resolveTerminalLaunchLocation(terminalId);
    const dropZone = paneDropTarget?.terminalId === terminalId ? paneDropTarget.zone : null;
    return (
      <div
        data-terminal-pane-id={terminalId}
        data-active={terminalId === resolvedActiveTerminalId ? "true" : undefined}
        className={`relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[8px] border transition-[border-color,box-shadow] ${
          terminalId === resolvedActiveTerminalId
            ? "border-gold-500/70 shadow-[0_0_0_1px_color-mix(in_srgb,var(--gold-500)_28%,transparent),0_0_28px_-6px_color-mix(in_srgb,var(--gold-500)_55%,transparent)]"
            : "border-[var(--line)]"
        }`}
        onMouseDown={() => {
          if (terminalId !== resolvedActiveTerminalId) {
            onActiveTerminalChange(terminalId);
          }
        }}
        {...(onMoveTerminal
          ? {
              onDragOver: (event: ReactDragEvent<HTMLDivElement>) => {
                if (!event.dataTransfer.types.includes(TERMINAL_PANE_DRAG_MIME)) {
                  return;
                }
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                if (draggedTerminalIdRef.current === terminalId) {
                  setPaneDropTarget((current) => (current === null ? current : null));
                  return;
                }
                const bounds = event.currentTarget.getBoundingClientRect();
                const zone = paneDropZoneForPoint({
                  x: event.clientX - bounds.left,
                  y: event.clientY - bounds.top,
                  width: bounds.width,
                  height: bounds.height,
                });
                setPaneDropTarget((current) =>
                  current?.terminalId === terminalId && current.zone === zone
                    ? current
                    : { terminalId, zone },
                );
              },
              onDragLeave: (event: ReactDragEvent<HTMLDivElement>) => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  return;
                }
                setPaneDropTarget((current) =>
                  current?.terminalId === terminalId ? null : current,
                );
              },
              onDrop: (event: ReactDragEvent<HTMLDivElement>) => {
                const draggedTerminalId =
                  event.dataTransfer.getData(TERMINAL_PANE_DRAG_MIME) ||
                  draggedTerminalIdRef.current;
                const zone =
                  paneDropTarget?.terminalId === terminalId ? paneDropTarget.zone : "center";
                draggedTerminalIdRef.current = null;
                setPaneDropTarget(null);
                if (!draggedTerminalId || draggedTerminalId === terminalId) {
                  return;
                }
                event.preventDefault();
                onMoveTerminal(activeGroupIdResolved, draggedTerminalId, terminalId, zone);
              },
            }
          : {})}
      >
        {showPaneHeaders ? (
          <TerminalPaneHeader
            {...paneHeaderProps(terminalId)}
            draggable={onMoveTerminal !== undefined}
            onDragStart={(event) => {
              beginTerminalDrag(event, terminalId);
            }}
            onDragEnd={() => {
              draggedTerminalIdRef.current = null;
              setPaneDropTarget(null);
              clearSidebarDrag();
            }}
          />
        ) : null}
        {isBrowserPaneId(terminalId) ? (
          <div className="min-h-0 flex-1 overflow-hidden">
            {renderBrowserPane ? (
              renderBrowserPane()
            ) : (
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                Browser is not available here.
              </div>
            )}
          </div>
        ) : (
          <div className="min-h-0 flex-1 p-1">
            <ViewportComponent
              threadRef={threadRef}
              threadId={threadId}
              terminalId={terminalId}
              terminalLabel={terminalLabelById.get(terminalId) ?? "Terminal"}
              cwd={terminalLaunchLocation.cwd}
              {...(terminalLaunchLocation.worktreePath !== undefined
                ? { worktreePath: terminalLaunchLocation.worktreePath }
                : {})}
              {...(terminalLaunchLocation.runtimeEnv
                ? { runtimeEnv: terminalLaunchLocation.runtimeEnv }
                : {})}
              onSessionExited={() => onCloseTerminal(terminalId)}
              onAddTerminalContext={onAddTerminalContext}
              focusRequestId={focusRequestId}
              autoFocus={terminalId === resolvedActiveTerminalId}
              surfaceVisible={visible}
              geometrySurface={focusOwner ?? (isPanel ? "right-panel" : "drawer")}
              locallyOpening={locallyOpeningTerminalIdSet.has(terminalId)}
              resizeEpoch={resizeEpoch}
              {...(nudgeEpoch !== undefined ? { nudgeEpoch } : {})}
              drawerHeight={drawerHeight}
              keybindings={keybindings}
            />
          </div>
        )}
        {dropZone ? <TerminalPaneDropOverlay zone={dropZone} /> : null}
      </div>
    );
  };

  const renderLayoutNode = (node: TerminalPaneLayout, path: number[]): ReactNode => {
    if (node.kind === "terminal") {
      return renderTerminalPane(node.terminalId);
    }
    const pathKey = path.join(".");
    const draftSizes =
      splitSizesDraft &&
      splitSizesDraft.groupId === activeGroupIdResolved &&
      splitSizesDraft.pathKey === pathKey &&
      splitSizesDraft.sizes.length === node.children.length
        ? splitSizesDraft.sizes
        : null;
    const sizes =
      draftSizes ??
      (node.sizes && node.sizes.length === node.children.length
        ? node.sizes
        : node.children.map(() => 1 / node.children.length));
    return (
      <div
        className={`flex h-full min-h-0 w-full min-w-0 overflow-hidden ${
          node.direction === "vertical" ? "flex-col" : "flex-row"
        }`}
      >
        {node.children.map((child, index) => {
          const childKey =
            child.kind === "terminal"
              ? child.terminalId
              : `split:${layoutLeafIds(child)[0] ?? index}`;
          return (
            <Fragment key={childKey}>
              {index > 0 ? (
                // Dragging only makes sense when the container can persist
                // the fractions; otherwise render a plain separator instead
                // of a divider that snaps back.
                <div
                  className={`z-10 shrink-0 bg-border/70 ${
                    node.direction === "vertical" ? "h-1 w-full" : "h-full w-1"
                  } ${
                    onSplitSizesChange
                      ? `transition-colors hover:bg-gold-500/70 ${
                          node.direction === "vertical" ? "cursor-row-resize" : "cursor-col-resize"
                        }`
                      : ""
                  }`}
                  {...(onSplitSizesChange
                    ? {
                        onPointerDown: handleSplitDividerPointerDown(
                          path,
                          index - 1,
                          node.direction,
                          sizes,
                        ),
                        onPointerMove: handleSplitDividerPointerMove,
                        onPointerUp: handleSplitDividerPointerEnd,
                        onPointerCancel: handleSplitDividerPointerEnd,
                      }
                    : {})}
                />
              ) : null}
              <div
                className="flex min-h-0 min-w-0"
                style={{ flexGrow: sizes[index] ?? 1, flexShrink: 1, flexBasis: 0 }}
              >
                {renderLayoutNode(child, [...path, index])}
              </div>
            </Fragment>
          );
        })}
      </div>
    );
  };

  return (
    <aside
      data-terminal-owner={focusOwner ?? (isPanel ? "right-panel" : "drawer")}
      className={cn(
        "thread-terminal-drawer relative flex min-w-0 flex-col overflow-hidden bg-background",
        isPanel ? "h-full flex-1" : "shrink-0 border-t border-[var(--line)]",
      )}
      style={isPanel ? undefined : { height: `${drawerHeight}px` }}
    >
      {!isPanel ? (
        <div
          className="absolute inset-x-0 top-0 z-20 h-1.5 cursor-row-resize"
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerEnd}
          onPointerCancel={handleResizePointerEnd}
        />
      ) : null}

      {isTabLayout ? (
        <TerminalTabStrip
          normalizedTerminalIds={normalizedTerminalIds}
          resolvedActiveTerminalId={resolvedActiveTerminalId}
          terminalLabelById={terminalLabelById}
          terminalAppearanceById={terminalAppearanceById}
          newTerminalActionLabel={newTerminalActionLabel}
          onActiveTerminalChange={onActiveTerminalChange}
          onCloseTerminal={onCloseTerminal}
          onNewTerminalAction={onNewTerminalAction}
          onNewBrowserAction={onNewBrowserAction}
          tabStripTrailing={tabStripTrailing}
          canToggleFullscreen={canToggleFullscreen}
          fullscreen={fullscreen}
          onToggleFullscreen={onToggleFullscreen}
        />
      ) : null}

      {!hasTerminalSidebar && !isTabLayout && !showPaneHeaders && (
        <TerminalFloatingActions
          resolvedActiveTerminalId={resolvedActiveTerminalId}
          hasReachedSplitLimit={hasReachedSplitLimit}
          splitTerminalActionLabel={splitTerminalActionLabel}
          splitTerminalVerticalActionLabel={splitTerminalVerticalActionLabel}
          newTerminalActionLabel={newTerminalActionLabel}
          closeTerminalActionLabel={closeTerminalActionLabel}
          onSplitTerminalAction={onSplitTerminalAction}
          onSplitTerminalVerticalAction={onSplitTerminalVerticalAction}
          onNewTerminalAction={onNewTerminalAction}
          onNewBrowserAction={onNewBrowserAction}
          onCloseTerminal={onCloseTerminal}
          canToggleFullscreen={canToggleFullscreen}
          fullscreen={fullscreen}
          onToggleFullscreen={onToggleFullscreen}
        />
      )}

      <div className="min-h-0 w-full flex-1 p-1.5">
        <div className={`flex h-full min-h-0 ${hasTerminalSidebar ? "gap-1.5" : ""}`}>
          <div className="min-w-0 flex-1">
            {isSplitView && activeGroupLayout ? (
              renderLayoutNode(activeGroupLayout, [])
            ) : isBrowserPaneId(resolvedActiveTerminalId) ? (
              renderTerminalPane(resolvedActiveTerminalId)
            ) : (
              <div
                data-terminal-pane-id={resolvedActiveTerminalId}
                className="flex h-full min-h-0 flex-col overflow-hidden rounded-[8px] border border-[var(--line)]"
              >
                {showPaneHeaders && resolvedActiveTerminalId ? (
                  <TerminalPaneHeader
                    {...paneHeaderProps(resolvedActiveTerminalId)}
                    draggable={false}
                  />
                ) : null}
                <div className="min-h-0 flex-1 p-1">
                  <ViewportComponent
                    key={resolvedActiveTerminalId}
                    threadRef={threadRef}
                    threadId={threadId}
                    terminalId={resolvedActiveTerminalId}
                    terminalLabel={terminalLabelById.get(resolvedActiveTerminalId) ?? "Terminal"}
                    cwd={activeTerminalLaunchLocation.cwd}
                    {...(activeTerminalLaunchLocation.worktreePath !== undefined
                      ? { worktreePath: activeTerminalLaunchLocation.worktreePath }
                      : {})}
                    {...(activeTerminalLaunchLocation.runtimeEnv
                      ? { runtimeEnv: activeTerminalLaunchLocation.runtimeEnv }
                      : {})}
                    onSessionExited={() => onCloseTerminal(resolvedActiveTerminalId)}
                    onAddTerminalContext={onAddTerminalContext}
                    focusRequestId={focusRequestId}
                    autoFocus
                    surfaceVisible={visible}
                    geometrySurface={focusOwner ?? (isPanel ? "right-panel" : "drawer")}
                    locallyOpening={locallyOpeningTerminalIdSet.has(resolvedActiveTerminalId)}
                    resizeEpoch={resizeEpoch}
                    {...(nudgeEpoch !== undefined ? { nudgeEpoch } : {})}
                    drawerHeight={drawerHeight}
                    keybindings={keybindings}
                  />
                </div>
              </div>
            )}
          </div>

          {hasTerminalSidebar && (
            <TerminalGroupSidebar
              sidebarWidth={sidebarWidth}
              onSidebarWidthChange={onSidebarWidthChange}
              onRenameGroup={onRenameGroup}
              resolvedTerminalGroups={resolvedTerminalGroups}
              normalizedTerminalIds={normalizedTerminalIds}
              resolvedActiveTerminalId={resolvedActiveTerminalId}
              terminalLabelById={terminalLabelById}
              terminalAppearanceById={terminalAppearanceById}
              closeShortcutLabel={closeShortcutLabel}
              canDragSidebarTerminals={canDragSidebarTerminals}
              canDragSidebarGroups={canDragSidebarGroups}
              showGroupHeaders={showGroupHeaders}
              sidebarDropTarget={sidebarDropTarget}
              setSidebarDropTarget={setSidebarDropTarget}
              draggedTerminalIdRef={draggedTerminalIdRef}
              draggedGroupIdRef={draggedGroupIdRef}
              groupCanAcceptTerminal={groupCanAcceptTerminal}
              beginTerminalDrag={beginTerminalDrag}
              beginGroupDrag={beginGroupDrag}
              clearSidebarDrag={clearSidebarDrag}
              clearTerminalDrag={clearTerminalDrag}
              commitSidebarDrop={commitSidebarDrop}
              onActiveTerminalChange={onActiveTerminalChange}
              onCloseTerminal={onCloseTerminal}
            />
          )}
        </div>
      </div>
    </aside>
  );
}
