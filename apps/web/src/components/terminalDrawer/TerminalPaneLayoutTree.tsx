import type { ResolvedKeybindingsConfig, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import {
  type ComponentType,
  type Dispatch,
  type DragEvent as ReactDragEvent,
  Fragment,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import type { TerminalContextSelection } from "~/lib/terminalContext";
import { TERMINAL_PANE_DRAG_MIME } from "../../lib/terminalFileDrop";
import { layoutLeafIds, type PaneDropZone, paneDropZoneForPoint } from "../../terminalPaneLayout";
import { isBrowserPaneId, type TerminalPaneLayout } from "../../types";
import {
  TerminalPaneDropOverlay,
  TerminalPaneHeader,
  type TerminalPaneHeaderProps,
} from "./TerminalPaneChrome";
import type { TerminalLaunchLocation, TerminalViewportProps } from "./terminalViewportHelpers";
import type { SplitSizesDraft } from "./useTerminalDrawerLayoutState";

export type PaneDropTargetState = {
  readonly terminalId: string;
  readonly zone: PaneDropZone;
};

export interface TerminalPaneFrameProps {
  readonly terminalId: string;
  readonly resolvedActiveTerminalId: string;
  readonly activeGroupIdResolved: string;
  readonly showPaneHeaders: boolean;
  readonly paneHeaderProps: (
    terminalId: string,
  ) => Omit<TerminalPaneHeaderProps, "draggable" | "onDragStart" | "onDragEnd">;
  readonly resolveTerminalLaunchLocation: (terminalId: string) => TerminalLaunchLocation;
  readonly terminalLabelById: ReadonlyMap<string, string>;
  readonly locallyOpeningTerminalIdSet: ReadonlySet<string>;
  readonly ViewportComponent: ComponentType<TerminalViewportProps>;
  readonly threadRef: ScopedThreadRef;
  readonly threadId: ThreadId;
  readonly focusRequestId: number;
  readonly visible: boolean;
  readonly geometrySurface: "drawer" | "right-panel";
  readonly resizeEpoch: number;
  readonly nudgeEpoch: number | undefined;
  readonly drawerHeight: number;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly renderBrowserPane: (() => ReactNode) | undefined;
  readonly paneDropTarget: PaneDropTargetState | null;
  readonly setPaneDropTarget: Dispatch<SetStateAction<PaneDropTargetState | null>>;
  readonly draggedTerminalIdRef: RefObject<string | null>;
  readonly beginTerminalDrag: (event: ReactDragEvent, terminalId: string) => void;
  readonly clearSidebarDrag: () => void;
  readonly onActiveTerminalChange: (terminalId: string) => void;
  readonly onCloseTerminal: (terminalId: string) => void;
  readonly onAddTerminalContext: (selection: TerminalContextSelection) => void;
  readonly onMoveTerminal:
    | ((groupId: string, terminalId: string, targetTerminalId: string, zone: PaneDropZone) => void)
    | undefined;
}

export function TerminalPaneFrame({
  terminalId,
  resolvedActiveTerminalId,
  activeGroupIdResolved,
  showPaneHeaders,
  paneHeaderProps,
  resolveTerminalLaunchLocation,
  terminalLabelById,
  locallyOpeningTerminalIdSet,
  ViewportComponent,
  threadRef,
  threadId,
  focusRequestId,
  visible,
  geometrySurface,
  resizeEpoch,
  nudgeEpoch,
  drawerHeight,
  keybindings,
  renderBrowserPane,
  paneDropTarget,
  setPaneDropTarget,
  draggedTerminalIdRef,
  beginTerminalDrag,
  clearSidebarDrag,
  onActiveTerminalChange,
  onCloseTerminal,
  onAddTerminalContext,
  onMoveTerminal,
}: TerminalPaneFrameProps) {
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
              setPaneDropTarget((current) => (current?.terminalId === terminalId ? null : current));
            },
            onDrop: (event: ReactDragEvent<HTMLDivElement>) => {
              const draggedTerminalId =
                event.dataTransfer.getData(TERMINAL_PANE_DRAG_MIME) || draggedTerminalIdRef.current;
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
            geometrySurface={geometrySurface}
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
}

export interface TerminalPaneLayoutTreeProps {
  readonly node: TerminalPaneLayout;
  readonly path: number[];
  readonly activeGroupIdResolved: string;
  readonly splitSizesDraft: SplitSizesDraft | null;
  readonly canResizeSplits: boolean;
  readonly handleSplitDividerPointerDown: (
    path: number[],
    index: number,
    direction: "horizontal" | "vertical",
    sizes: number[],
  ) => (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly handleSplitDividerPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly handleSplitDividerPointerEnd: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly renderTerminalPane: (terminalId: string) => ReactNode;
}

export function TerminalPaneLayoutTree({
  node,
  path,
  activeGroupIdResolved,
  splitSizesDraft,
  canResizeSplits,
  handleSplitDividerPointerDown,
  handleSplitDividerPointerMove,
  handleSplitDividerPointerEnd,
  renderTerminalPane,
}: TerminalPaneLayoutTreeProps): ReactNode {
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
                  canResizeSplits
                    ? `transition-colors hover:bg-gold-500/70 ${
                        node.direction === "vertical" ? "cursor-row-resize" : "cursor-col-resize"
                      }`
                    : ""
                }`}
                {...(canResizeSplits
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
              <TerminalPaneLayoutTree
                node={child}
                path={[...path, index]}
                activeGroupIdResolved={activeGroupIdResolved}
                splitSizesDraft={splitSizesDraft}
                canResizeSplits={canResizeSplits}
                handleSplitDividerPointerDown={handleSplitDividerPointerDown}
                handleSplitDividerPointerMove={handleSplitDividerPointerMove}
                handleSplitDividerPointerEnd={handleSplitDividerPointerEnd}
                renderTerminalPane={renderTerminalPane}
              />
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}
