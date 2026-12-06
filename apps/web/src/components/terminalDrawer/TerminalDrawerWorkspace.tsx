import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ResolvedKeybindingsConfig, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { getTerminalLabel } from "@t3tools/shared/terminalLabels";
import { terminalCommandProviderDriver } from "@t3tools/shared/terminalProvider";
import { type ComponentType, type ReactNode, useCallback, useMemo, useState } from "react";
import { cn } from "~/lib/utils";
import type { TerminalContextSelection } from "~/lib/terminalContext";
import { useIsMobile } from "../../hooks/useMediaQuery";
import { useKnownTerminalSessions } from "../../state/terminalSessions";
import { normalizeGroupLayout, type PaneDropZone } from "../../terminalPaneLayout";
import {
  type TerminalGroupListPlacement,
  type TerminalSidebarPlacement,
  useTerminalUiStateStore,
} from "../../terminalUiStateStore";
import { isBrowserPaneId, MAX_TERMINALS_PER_GROUP, type ThreadTerminalGroup } from "../../types";
import { TerminalLaunchPad, type TerminalLaunchProvider } from "../terminal/TerminalLaunchPad";
import { canSplitTerminalGroup, EMPTY_TERMINAL_IDS } from "../ThreadTerminalDrawer.logic";
import { TerminalGroupSidebar } from "./TerminalGroupSidebar";
import {
  TerminalFloatingActions,
  TerminalPaneHeader,
  TerminalTabStrip,
} from "./TerminalPaneChrome";
import {
  type PaneDropTargetState,
  TerminalPaneFrame,
  TerminalPaneLayoutTree,
} from "./TerminalPaneLayoutTree";
import type { TerminalLaunchLocation, TerminalViewportProps } from "./terminalViewportHelpers";
import {
  normalizeTerminalIds,
  resolveActiveTerminalGroupIndex,
  resolveTerminalGroups,
  useTerminalDrawerHeight,
  useTerminalSidebarDrag,
  useTerminalSplitDividerDrag,
} from "./useTerminalDrawerLayoutState";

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
  const {
    drawerHeight,
    resizeEpoch,
    handleResizePointerDown,
    handleResizePointerMove,
    handleResizePointerEnd,
  } = useTerminalDrawerHeight({
    threadId,
    height,
    visible,
    onHeightChange,
  });

  const normalizedTerminalIds = useMemo(() => normalizeTerminalIds(terminalIds), [terminalIds]);

  const resolvedActiveTerminalId =
    normalizedTerminalIds.length === 0
      ? ""
      : normalizedTerminalIds.includes(activeTerminalId)
        ? activeTerminalId
        : (normalizedTerminalIds[0] ?? "");

  const resolvedTerminalGroups = useMemo(
    () => resolveTerminalGroups(normalizedTerminalIds, terminalGroups),
    [normalizedTerminalIds, terminalGroups],
  );

  const resolvedActiveGroupIndex = useMemo(
    () =>
      resolveActiveTerminalGroupIndex(
        resolvedTerminalGroups,
        activeTerminalGroupId,
        resolvedActiveTerminalId,
      ),
    [activeTerminalGroupId, resolvedActiveTerminalId, resolvedTerminalGroups],
  );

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
  const {
    splitSizesDraft,
    handleSplitDividerPointerDown,
    handleSplitDividerPointerMove,
    handleSplitDividerPointerEnd,
  } = useTerminalSplitDividerDrag({
    activeGroupIdResolved,
    onSplitSizesChange,
  });
  const [paneDropTarget, setPaneDropTarget] = useState<PaneDropTargetState | null>(null);
  const {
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
  } = useTerminalSidebarDrag({
    onMoveTerminalToGroup,
    onReorderTerminalGroups,
  });
  const canDragSidebarTerminals = onMoveTerminalToGroup !== undefined;
  // Groups still exist in the data (a group is the set of panes a split shows
  // together) but the list never shows them: one flat list of terminals,
  // no headers, no group drag. Grouping was a concept nobody asked for.
  const canDragSidebarGroups = false;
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

  if (normalizedTerminalIds.length === 0) {
    return (
      <aside
        aria-label="Terminal workspace"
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
  const geometrySurface = focusOwner ?? (isPanel ? "right-panel" : "drawer");

  const renderTerminalPane = (terminalId: string): ReactNode => (
    <TerminalPaneFrame
      terminalId={terminalId}
      resolvedActiveTerminalId={resolvedActiveTerminalId}
      activeGroupIdResolved={activeGroupIdResolved}
      showPaneHeaders={showPaneHeaders}
      paneHeaderProps={paneHeaderProps}
      resolveTerminalLaunchLocation={resolveTerminalLaunchLocation}
      terminalLabelById={terminalLabelById}
      locallyOpeningTerminalIdSet={locallyOpeningTerminalIdSet}
      ViewportComponent={ViewportComponent}
      threadRef={threadRef}
      threadId={threadId}
      focusRequestId={focusRequestId}
      visible={visible}
      geometrySurface={geometrySurface}
      resizeEpoch={resizeEpoch}
      nudgeEpoch={nudgeEpoch}
      drawerHeight={drawerHeight}
      keybindings={keybindings}
      renderBrowserPane={renderBrowserPane}
      paneDropTarget={paneDropTarget}
      setPaneDropTarget={setPaneDropTarget}
      draggedTerminalIdRef={draggedTerminalIdRef}
      beginTerminalDrag={beginTerminalDrag}
      clearSidebarDrag={clearSidebarDrag}
      onActiveTerminalChange={onActiveTerminalChange}
      onCloseTerminal={onCloseTerminal}
      onAddTerminalContext={onAddTerminalContext}
      onMoveTerminal={onMoveTerminal}
    />
  );

  return (
    <aside
      aria-label="Terminal workspace"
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
              <TerminalPaneLayoutTree
                node={activeGroupLayout}
                path={[]}
                activeGroupIdResolved={activeGroupIdResolved}
                splitSizesDraft={splitSizesDraft}
                canResizeSplits={onSplitSizesChange !== undefined}
                handleSplitDividerPointerDown={handleSplitDividerPointerDown}
                handleSplitDividerPointerMove={handleSplitDividerPointerMove}
                handleSplitDividerPointerEnd={handleSplitDividerPointerEnd}
                renderTerminalPane={renderTerminalPane}
              />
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
