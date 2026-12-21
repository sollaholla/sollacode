import type { PreviewSessionSnapshot } from "@t3tools/contracts";
import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
} from "@dnd-kit/sortable";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { isElectron } from "~/env";
import type { RightPanelSurface } from "~/rightPanelStore";
import type { DesktopPreviewOverlay } from "~/previewStateStore";
import { cn } from "~/lib/utils";
import { rightPanelSheetContentInsetClassName } from "../rightPanelLayout";
import { readLocalApi } from "~/localApi";
import { ScrollArea } from "~/components/ui/scroll-area";
import { useTheme } from "~/hooks/useTheme";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";

import { PreviewPanelShell, type PreviewPanelMode } from "./preview/PreviewPanelShell";
import {
  RIGHT_PANEL_HEADER_Z_INDEX,
  resolveEnteringTabIds,
  resolveRightPanelSurfaceTitle,
  rightPanelTabContextMenuItems,
  rightPanelTabDomId,
  type SideChatTabStatus,
  type TerminalTabStatus,
} from "./rightPanelTabs/helpers";
import { SortableTab } from "./rightPanelTabs/SortableTab";
import {
  AddSurfaceMenu,
  RightPanelEmptyState,
  SplitSurfaceControl,
} from "./rightPanelTabs/SurfaceMenus";
import { routeCapturedHorizontalTabWheel } from "./rightPanelTabs/wheelRouting";

export {
  RIGHT_PANEL_HEADER_Z_INDEX,
  resolveEnteringTabIds,
  resolveRightPanelSurfaceTitle,
  rightPanelNewSurfaceKinds,
  rightPanelTabContextMenuItems,
  rightPanelTabDomId,
  shouldShowFloatingPreviewIcon,
  shouldShowSideChatProviderIcon,
  type RightPanelNewSurfaceKind,
  type RightPanelTabSplitMenuOptions,
  type SideChatTabStatus,
  type TerminalTabStatus,
} from "./rightPanelTabs/helpers";
export { RightPanelEmptyState } from "./rightPanelTabs/SurfaceMenus";
export {
  isPointerOverTabStrip,
  resolveHorizontalTabWheelDelta,
  routeCapturedHorizontalTabWheel,
  routeHorizontalTabWheel,
} from "./rightPanelTabs/wheelRouting";

interface RightPanelTabsProps {
  /** Retain the inline panel only while its closing animation finishes. */
  open?: boolean;
  mode: PreviewPanelMode;
  maximized?: boolean;
  /** Per-thread saved inline drawer width in CSS pixels. */
  panelWidth?: number | undefined;
  onPanelWidthChange?: ((width: number) => void) | undefined;
  layoutControls?: ReactNode;
  surfaces: readonly RightPanelSurface[];
  activeSurfaceId: string | null;
  secondarySurfaceId?: string | null;
  pendingSurfaceIds: ReadonlySet<string>;
  previewSessions: Readonly<Record<string, PreviewSessionSnapshot>>;
  /** Per preview tab, who is driving it — badges the tab an agent is working in. */
  previewControllerByTabId?:
    | Readonly<Record<string, Pick<DesktopPreviewOverlay, "controller" | "agentActive">>>
    | undefined;
  floatingPreviewTabIds: ReadonlySet<string> | undefined;
  terminalLabelsById: ReadonlyMap<string, string>;
  terminalStatusById?: ReadonlyMap<string, TerminalTabStatus>;
  sideChatStatusByThreadId: ReadonlyMap<string, SideChatTabStatus>;
  onActivate: (surface: RightPanelSurface) => void;
  onOpenInSplit?: (surface: RightPanelSurface) => void;
  onOpenKindInSplit?: (
    kind: "browser" | "simulator" | "code" | "diff" | "files" | "terminal" | "side-chat",
  ) => void;
  onToggleSplit?: () => void;
  onSwapSplit?: () => void;
  onCloseSplit?: () => void;
  splitShortcutLabel?: string | null;
  onCloseSurface: (surface: RightPanelSurface) => void;
  onCloseOtherSurfaces: (surface: RightPanelSurface) => void;
  onCloseSurfacesToRight: (surface: RightPanelSurface) => void;
  onCloseAllSurfaces: () => void;
  onRenameSurface: (surface: RightPanelSurface, title: string) => void;
  /** Moves `surface` to the slot currently held by `overSurfaceId`. */
  onReorderSurface: (surface: RightPanelSurface, overSurfaceId: string) => void;
  onCopyFilePath: (relativePath: string) => void;
  onCopySideChatId: (threadId: string) => void;
  onTogglePinSideChat?: (surface: Extract<RightPanelSurface, { kind: "side-chat" }>) => void;
  onAddBrowser: () => void;
  onAddSimulator?: () => void;
  onAddTerminal: () => void;
  onAddCode?: () => void;
  onAddDiff: () => void;
  onAddFiles: () => void;
  onAddSideChat: () => void;
  browserAvailable: boolean;
  simulatorAvailable?: boolean;
  codeAvailable?: boolean;
  diffAvailable: boolean;
  filesAvailable: boolean;
  sideChatAvailable: boolean;
  /**
   * Sheet mode only: dismiss the full-window sheet. Rendered as an always
   * visible close button at the start of the tab strip, because the sheet has
   * no visible backdrop to click and the guest webview paints over the body —
   * without this the panel can read as an unescapable takeover.
   */
  /** Artifact choices shown in the new-surface menu. */
  artifactMenu?: ReactNode;
  children: ReactNode;
}

export function RightPanelTabs(props: RightPanelTabsProps) {
  const open = props.open !== false;
  const [present, setPresent] = useState(open);
  const onExitComplete = useCallback(() => setPresent(false), []);
  useLayoutEffect(() => {
    if (open) setPresent(true);
  }, [open]);
  if (!open && !present) return null;
  return <RightPanelTabsContent {...props} onExitComplete={onExitComplete} />;
}

function RightPanelTabsContent(props: RightPanelTabsProps & { onExitComplete: () => void }) {
  const ownsDesktopTitleBar = isElectron && props.mode === "inline";
  // Swiping the strip on a phone or tablet must only scroll it. MouseSensor
  // also leaves touch alone on desktops that have both touch and mouse input.
  const canReorderTabs = useMediaQuery({ min: "md", pointer: "fine" });
  const { resolvedTheme } = useTheme();
  const tabListRef = useRef<HTMLDivElement>(null);
  const [renamingSurfaceId, setRenamingSurfaceId] = useState<string | null>(null);
  const surfaceIdsKey = props.surfaces.map((surface) => surface.id).join("\n");
  const [tabEntry, setTabEntry] = useState(() => ({
    key: surfaceIdsKey,
    entering: new Set<string>() as ReadonlySet<string>,
  }));
  if (tabEntry.key !== surfaceIdsKey) {
    setTabEntry({
      key: surfaceIdsKey,
      entering: resolveEnteringTabIds(
        tabEntry.key === "" ? [] : tabEntry.key.split("\n"),
        props.surfaces.map((surface) => surface.id),
      ),
    });
  }
  const enteringTabIds = tabEntry.entering;

  const handleTabContextMenu = useCallback(
    async (point: { x: number; y: number }, surface: RightPanelSurface) => {
      const api = readLocalApi();
      if (!api) return;

      const surfaceIndex = props.surfaces.findIndex((entry) => entry.id === surface.id);
      if (surfaceIndex < 0) return;

      const sideChatStatus =
        surface.kind === "side-chat"
          ? (props.sideChatStatusByThreadId.get(surface.resourceId) ?? null)
          : null;
      const items = rightPanelTabContextMenuItems(
        surface,
        surfaceIndex,
        props.surfaces.length,
        props.mode === "inline" && props.onOpenInSplit
          ? {
              canSplit: true,
              activeSurfaceId: props.activeSurfaceId,
              secondarySurfaceId: props.secondarySurfaceId ?? null,
            }
          : undefined,
        surface.kind === "side-chat" ? { pinned: sideChatStatus?.pinnedAt != null } : undefined,
      );

      const action = await api.contextMenu.show(items, point);
      switch (action) {
        case "copy-path":
          if (surface.kind === "file") props.onCopyFilePath(surface.relativePath);
          break;
        case "copy-chat-id":
          if (surface.kind === "side-chat") props.onCopySideChatId(surface.resourceId);
          break;
        case "toggle-pin":
          if (surface.kind === "side-chat") props.onTogglePinSideChat?.(surface);
          break;
        case "open-in-split":
          props.onOpenInSplit?.(surface);
          break;
        case "swap-split":
          props.onSwapSplit?.();
          break;
        case "close-split":
          props.onCloseSplit?.();
          break;
        case "rename":
          if (surface.kind !== "terminal") {
            setRenamingSurfaceId(surface.id);
          }
          break;
        case "reset-name":
          props.onRenameSurface(surface, "");
          setRenamingSurfaceId((current) => (current === surface.id ? null : current));
          break;
        case "close":
          props.onCloseSurface(surface);
          break;
        case "close-others":
          props.onCloseOtherSurfaces(surface);
          break;
        case "close-to-right":
          props.onCloseSurfacesToRight(surface);
          break;
        case "close-all":
          props.onCloseAllSurfaces();
          break;
        case null:
          break;
      }
    },
    [props],
  );
  const handleTabMouseDown = useCallback((event: ReactMouseEvent) => {
    if (event.button !== 1) return;
    event.preventDefault();
  }, []);
  const dragSuppressedRef = useRef(false);
  const tabSensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const handleTabDragStart = useCallback(() => {
    dragSuppressedRef.current = true;
  }, []);
  const handleTabDragCancel = useCallback(() => {
    dragSuppressedRef.current = false;
  }, []);
  const handleTabDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (!canReorderTabs) return;
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      const surface = props.surfaces.find((entry) => entry.id === active.id);
      if (!surface) return;
      props.onReorderSurface(surface, String(over.id));
    },
    [props, canReorderTabs],
  );
  const handleTabAuxClick = useCallback(
    (event: ReactMouseEvent, surface: RightPanelSurface) => {
      if (event.button !== 1) return;
      event.preventDefault();
      event.stopPropagation();
      props.onCloseSurface(surface);
    },
    [props],
  );
  const handleTabKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, surface: RightPanelSurface) => {
      if (props.surfaces.length <= 1) return;
      const currentIndex = props.surfaces.findIndex((entry) => entry.id === surface.id);
      if (currentIndex < 0) return;
      let targetIndex: number | null = null;
      if (event.key === "ArrowRight") {
        targetIndex = (currentIndex + 1) % props.surfaces.length;
      } else if (event.key === "ArrowLeft") {
        targetIndex = (currentIndex - 1 + props.surfaces.length) % props.surfaces.length;
      } else if (event.key === "Home") {
        targetIndex = 0;
      } else if (event.key === "End") {
        targetIndex = props.surfaces.length - 1;
      }
      if (targetIndex === null) return;
      const nextSurface = props.surfaces[targetIndex];
      if (!nextSurface) return;
      event.preventDefault();
      props.onActivate(nextSurface);
      const nextTab = document.getElementById(rightPanelTabDomId(nextSurface.id));
      if (nextTab instanceof HTMLElement) {
        nextTab.focus();
      }
    },
    [props],
  );
  const handleRenameSurface = useCallback(
    (surface: RightPanelSurface, title: string) => {
      props.onRenameSurface(surface, title);
      setRenamingSurfaceId(null);
    },
    [props],
  );
  useEffect(() => {
    const viewport = tabListRef.current?.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    );
    if (!viewport) return;

    const handleWheel = (event: WheelEvent) => {
      routeCapturedHorizontalTabWheel(viewport, event, () => viewport.getBoundingClientRect());
    };

    // Own the gesture at the first DOM boundary. Document-level popovers and
    // scroll locks run before a viewport listener and can otherwise cancel the
    // event while the pointer is over a nested tab control. The router releases
    // it untouched whenever the strip cannot move farther in that direction.
    window.addEventListener("wheel", handleWheel, { capture: true, passive: false });
    return () => window.removeEventListener("wheel", handleWheel, { capture: true });
  }, []);

  useEffect(() => {
    const viewport = tabListRef.current?.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    );
    const activeTab = tabListRef.current?.querySelector<HTMLElement>("[data-active-tab='true']");
    activeTab?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (!viewport || !activeTab || viewport.scrollLeft <= 0) return;
    // Avoid stranding only the trailing close button (`×`) of a clipped tab at
    // the far left edge: if the scroll offset cuts into the final ~44px of a
    // preceding tab without hiding the active tab, advance cleanly past it.
    const tabs = [...viewport.querySelectorAll<HTMLElement>("[data-active-tab]")];
    const scrollLeft = viewport.scrollLeft;
    const clippedTab = tabs.find(
      (tab) => tab.offsetLeft < scrollLeft && tab.offsetLeft + tab.offsetWidth > scrollLeft,
    );
    if (clippedTab && clippedTab !== activeTab) {
      const visibleTail = clippedTab.offsetLeft + clippedTab.offsetWidth - scrollLeft;
      if (visibleTail < 44) {
        const nextOffset = clippedTab.offsetLeft + clippedTab.offsetWidth + 4;
        if (nextOffset <= activeTab.offsetLeft) {
          viewport.scrollLeft = nextOffset;
        }
      }
    }
  }, [props.activeSurfaceId]);

  const ownedTabIds = props.surfaces
    .filter((surface) => surface.id !== renamingSurfaceId)
    .map((surface) => rightPanelTabDomId(surface.id));

  return (
    <PreviewPanelShell
      mode={props.mode}
      {...(props.open !== undefined
        ? { open: props.open, onExitComplete: props.onExitComplete }
        : {})}
      {...(props.maximized !== undefined ? { maximized: props.maximized } : {})}
      persistedWidth={props.panelWidth}
      onWidthCommit={props.onPanelWidthChange}
    >
      <div
        className={cn(
          "workspace-topbar pointer-events-auto relative isolate gap-1 bg-background pl-2",
          // Docked beside the chat, the strip shares the chat header's height
          // so the two read as one bar. A sheet has no neighbour to match and
          // adds breathing room above the tab strip.
          props.mode !== "inline" &&
            "h-auto min-h-12 py-1 [--workspace-topbar-height:--spacing(12)]",
          ownsDesktopTitleBar && "drag-region",
          // Inline, the maximize and panel toggles sit absolutely at the right
          // edge. Reserve exactly their width plus their own 4px gap, so the
          // split button lines up with them instead of floating 40px away.
          props.mode === "inline"
            ? "pr-[calc(var(--workspace-controls-right)+2*var(--workspace-titlebar-control-size)+0.5rem)]"
            : "pr-3",
          ownsDesktopTitleBar &&
            "wco:pr-[calc(var(--workspace-native-controls-inset)+2*var(--workspace-titlebar-control-size)+0.5rem)]",
          props.mode === "inline" && props.maximized && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        )}
        style={{ zIndex: RIGHT_PANEL_HEADER_Z_INDEX }}
        data-right-panel-tabbar
      >
        <ScrollArea
          ref={tabListRef}
          hideScrollbars
          scrollFade
          // Electron drag regions never dispatch pointer or wheel input. The
          // whole strip must stay interactive, including tab padding, gaps,
          // close controls, and the empty space after the final tab.
          className="min-w-0 flex-1 rounded-none [-webkit-app-region:no-drag] [&_[data-slot=scroll-area-viewport]]:[--fade-size:2.5rem] [&_[data-slot=scroll-area-viewport]]:overflow-y-hidden! [&_[data-slot=scroll-area-viewport]]:overscroll-y-none! [&_[data-slot=scroll-area-viewport]]:touch-pan-x!"
          data-right-panel-tab-list
        >
          <div className="flex h-full w-max min-w-full items-center gap-1">
            <DndContext
              sensors={tabSensors}
              collisionDetection={closestCenter}
              autoScroll={{ threshold: { x: 0.2, y: 0 }, layoutShiftCompensation: false }}
              modifiers={[restrictToFirstScrollableAncestor, restrictToHorizontalAxis]}
              onDragStart={handleTabDragStart}
              onDragEnd={handleTabDragEnd}
              onDragCancel={handleTabDragCancel}
            >
              <div className="relative flex h-full items-center gap-1">
                {ownedTabIds.length > 0 ? (
                  // Own only the `role="tab"` buttons via `aria-owns`: dnd-kit's
                  // live region stays outside the tablist, and each tab's close
                  // button remains a sibling control rather than an invalid child
                  // of `tablist` or a nested control inside `tab`.
                  <div
                    role="tablist"
                    aria-label="Open workspace tabs"
                    aria-owns={ownedTabIds.join(" ")}
                    className="pointer-events-none absolute inset-0"
                  />
                ) : null}
                <SortableContext
                  items={props.surfaces.map((surface) => surface.id)}
                  strategy={horizontalListSortingStrategy}
                >
                  {props.surfaces.map((surface) => (
                    <SortableTab
                      key={surface.id}
                      surface={surface}
                      reorderable={canReorderTabs}
                      active={surface.id === props.activeSurfaceId}
                      secondaryActive={
                        props.mode === "inline" &&
                        props.secondarySurfaceId != null &&
                        surface.id === props.secondarySurfaceId
                      }
                      entering={enteringTabIds.has(surface.id)}
                      pending={props.pendingSurfaceIds.has(surface.id)}
                      title={resolveRightPanelSurfaceTitle(
                        surface,
                        props.previewSessions,
                        props.terminalLabelsById,
                      )}
                      sideChatStatus={
                        surface.kind === "side-chat"
                          ? (props.sideChatStatusByThreadId.get(surface.resourceId) ?? null)
                          : null
                      }
                      sessions={props.previewSessions}
                      previewControllerByTabId={props.previewControllerByTabId}
                      floatingPreviewTabIds={props.floatingPreviewTabIds}
                      theme={resolvedTheme}
                      dragSuppressedRef={dragSuppressedRef}
                      onActivate={props.onActivate}
                      onCloseSurface={props.onCloseSurface}
                      onTabMouseDown={handleTabMouseDown}
                      onTabAuxClick={handleTabAuxClick}
                      onTabKeyDown={handleTabKeyDown}
                      onTabContextMenu={handleTabContextMenu}
                      renaming={surface.id === renamingSurfaceId}
                      onRename={handleRenameSurface}
                      onCancelRename={() => setRenamingSurfaceId(null)}
                    />
                  ))}
                </SortableContext>
              </div>
            </DndContext>
          </div>
        </ScrollArea>
        {props.surfaces.length > 0 ? (
          <AddSurfaceMenu
            onAddBrowser={props.onAddBrowser}
            onAddSimulator={props.onAddSimulator}
            onAddTerminal={props.onAddTerminal}
            onAddCode={props.onAddCode}
            onAddDiff={props.onAddDiff}
            onAddFiles={props.onAddFiles}
            onAddSideChat={props.onAddSideChat}
            browserAvailable={props.browserAvailable}
            simulatorAvailable={props.simulatorAvailable}
            codeAvailable={props.codeAvailable}
            diffAvailable={props.diffAvailable}
            filesAvailable={props.filesAvailable}
            sideChatAvailable={props.sideChatAvailable}
            artifactMenu={props.artifactMenu}
          />
        ) : null}
        {props.mode === "inline" && props.surfaces.length > 0 && props.onToggleSplit ? (
          <SplitSurfaceControl
            surfaces={props.surfaces}
            secondarySurfaceId={props.secondarySurfaceId}
            splitShortcutLabel={props.splitShortcutLabel}
            onToggleSplit={props.onToggleSplit}
            onOpenKindInSplit={props.onOpenKindInSplit}
            browserAvailable={props.browserAvailable}
            simulatorAvailable={props.simulatorAvailable}
            codeAvailable={props.codeAvailable}
            diffAvailable={props.diffAvailable}
            filesAvailable={props.filesAvailable}
            sideChatAvailable={props.sideChatAvailable}
          />
        ) : null}
        {props.layoutControls}
      </div>
      <div
        id={props.activeSurfaceId !== null ? "right-panel-tabpanel" : undefined}
        role={props.activeSurfaceId !== null ? "tabpanel" : undefined}
        aria-labelledby={
          props.activeSurfaceId !== null && props.activeSurfaceId !== renamingSurfaceId
            ? rightPanelTabDomId(props.activeSurfaceId)
            : undefined
        }
        className={cn(
          "flex min-h-0 flex-1 flex-col",
          props.mode === "sheet" &&
            rightPanelSheetContentInsetClassName(
              props.surfaces.find((surface) => surface.id === props.activeSurfaceId)?.kind ?? null,
            ),
        )}
      >
        {props.activeSurfaceId === null ? (
          <RightPanelEmptyState
            onAddBrowser={props.onAddBrowser}
            onAddSimulator={props.onAddSimulator}
            onAddTerminal={props.onAddTerminal}
            onAddCode={props.onAddCode}
            onAddDiff={props.onAddDiff}
            onAddFiles={props.onAddFiles}
            onAddSideChat={props.onAddSideChat}
            browserAvailable={props.browserAvailable}
            simulatorAvailable={props.simulatorAvailable}
            codeAvailable={props.codeAvailable}
            diffAvailable={props.diffAvailable}
            filesAvailable={props.filesAvailable}
            sideChatAvailable={props.sideChatAvailable}
            artifactMenu={props.artifactMenu}
          />
        ) : (
          props.children
        )}
      </div>
    </PreviewPanelShell>
  );
}
