import { XIcon } from "lucide-react";
import {
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
  useRef,
  useState,
} from "react";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { cn } from "~/lib/utils";
import { SECTION_LABEL_CLASS } from "~/lib/typeScale";
import { TERMINAL_GROUP_DRAG_MIME, TERMINAL_PANE_DRAG_MIME } from "../../lib/terminalFileDrop";
import { listDropPlacementForPoint } from "../../terminalPaneLayout";
import {
  DEFAULT_TERMINAL_SIDEBAR_WIDTH,
  MAX_TERMINAL_SIDEBAR_WIDTH,
  MIN_TERMINAL_SIDEBAR_WIDTH,
} from "../../terminalUiStateStore";
import type { ThreadTerminalGroup } from "../../types";
import { TerminalSessionIcon } from "../chat/TerminalSessionIcon";
import { dataTransferHasType } from "../ThreadTerminalDrawer.logic";
import {
  SidebarDropLine,
  type SidebarDropTarget,
  type TerminalAppearance,
} from "./TerminalPaneChrome";

export interface TerminalGroupSidebarProps {
  readonly sidebarWidth?: number | undefined;
  readonly onSidebarWidthChange?: ((width: number) => void) | undefined;
  readonly onRenameGroup?: ((groupId: string, name: string) => void) | undefined;
  readonly resolvedTerminalGroups: ReadonlyArray<ThreadTerminalGroup>;
  readonly normalizedTerminalIds: ReadonlyArray<string>;
  readonly resolvedActiveTerminalId: string;
  readonly terminalLabelById: ReadonlyMap<string, string>;
  readonly terminalAppearanceById: ReadonlyMap<string, TerminalAppearance>;
  readonly closeShortcutLabel?: string | undefined;
  readonly canDragSidebarTerminals: boolean;
  readonly canDragSidebarGroups: boolean;
  readonly showGroupHeaders: boolean;
  readonly sidebarDropTarget: SidebarDropTarget | null;
  readonly setSidebarDropTarget: (update: SetStateAction<SidebarDropTarget | null>) => void;
  readonly draggedTerminalIdRef: RefObject<string | null>;
  readonly draggedGroupIdRef: RefObject<string | null>;
  readonly groupCanAcceptTerminal: (group: ThreadTerminalGroup, terminalId: string) => boolean;
  readonly beginTerminalDrag: (event: ReactDragEvent, terminalId: string) => void;
  readonly beginGroupDrag: (event: ReactDragEvent, groupId: string) => void;
  readonly clearSidebarDrag: () => void;
  readonly clearTerminalDrag: () => void;
  readonly commitSidebarDrop: () => void;
  readonly onActiveTerminalChange: (terminalId: string) => void;
  readonly onCloseTerminal: (terminalId: string) => void;
}

export function TerminalGroupSidebar({
  sidebarWidth,
  onSidebarWidthChange,
  onRenameGroup,
  resolvedTerminalGroups,
  normalizedTerminalIds,
  resolvedActiveTerminalId,
  terminalLabelById,
  terminalAppearanceById,
  closeShortcutLabel,
  canDragSidebarTerminals,
  canDragSidebarGroups,
  showGroupHeaders,
  sidebarDropTarget,
  setSidebarDropTarget,
  draggedTerminalIdRef,
  draggedGroupIdRef,
  groupCanAcceptTerminal,
  beginTerminalDrag,
  beginGroupDrag,
  clearSidebarDrag,
  clearTerminalDrag,
  commitSidebarDrop,
  onActiveTerminalChange,
  onCloseTerminal,
}: TerminalGroupSidebarProps) {
  const [groupRenameDraft, setGroupRenameDraft] = useState<{
    groupId: string;
    name: string;
  } | null>(null);
  const [sidebarWidthDraft, setSidebarWidthDraft] = useState<number | null>(null);
  const sidebarResizeRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
  } | null>(null);

  const clampSidebarWidth = (width: number) =>
    Math.min(MAX_TERMINAL_SIDEBAR_WIDTH, Math.max(MIN_TERMINAL_SIDEBAR_WIDTH, width));
  const effectiveSidebarWidth = clampSidebarWidth(
    sidebarWidthDraft ?? sidebarWidth ?? DEFAULT_TERMINAL_SIDEBAR_WIDTH,
  );

  const handleSidebarResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!onSidebarWidthChange) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    sidebarResizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: effectiveSidebarWidth,
    };
  };
  const handleSidebarResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = sidebarResizeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    // The sidebar sits on the right edge, so dragging its left edge leftward
    // widens it.
    setSidebarWidthDraft(clampSidebarWidth(drag.startWidth + (drag.startX - event.clientX)));
  };
  const handleSidebarResizePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = sidebarResizeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    sidebarResizeRef.current = null;
    setSidebarWidthDraft(null);
    onSidebarWidthChange?.(clampSidebarWidth(drag.startWidth + (drag.startX - event.clientX)));
  };
  const commitGroupRename = () => {
    if (groupRenameDraft === null) return;
    onRenameGroup?.(groupRenameDraft.groupId, groupRenameDraft.name);
    setGroupRenameDraft(null);
  };

  return (
    <aside
      aria-label="Terminal groups"
      className="relative flex shrink-0 flex-col border-r border-[var(--line)]"
      style={{ width: `${effectiveSidebarWidth}px` }}
    >
      {onSidebarWidthChange ? (
        <div
          className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize"
          onPointerDown={handleSidebarResizePointerDown}
          onPointerMove={handleSidebarResizePointerMove}
          onPointerUp={handleSidebarResizePointerEnd}
          onPointerCancel={handleSidebarResizePointerEnd}
        />
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-1 py-1">
        {resolvedTerminalGroups.map((terminalGroup, groupIndex) => {
          const isGroupActive = terminalGroup.terminalIds.includes(resolvedActiveTerminalId);
          const groupActiveTerminalId = isGroupActive
            ? resolvedActiveTerminalId
            : (terminalGroup.terminalIds[0] ?? resolvedActiveTerminalId);
          const groupDrop =
            sidebarDropTarget?.kind === "group" && sidebarDropTarget.groupId === terminalGroup.id
              ? sidebarDropTarget
              : null;

          return (
            <div
              key={terminalGroup.id}
              className={cn(
                "relative pb-0.5",
                groupDrop?.placement === "into" && "rounded bg-primary/10",
              )}
              onDragOver={
                canDragSidebarTerminals || canDragSidebarGroups
                  ? (event) => {
                      const draggingTerminal = dataTransferHasType(
                        event.dataTransfer.types,
                        TERMINAL_PANE_DRAG_MIME,
                      );
                      const draggingGroup = dataTransferHasType(
                        event.dataTransfer.types,
                        TERMINAL_GROUP_DRAG_MIME,
                      );
                      if (draggingGroup && canDragSidebarGroups) {
                        if (draggedGroupIdRef.current === terminalGroup.id) {
                          return;
                        }
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "move";
                        const bounds = event.currentTarget.getBoundingClientRect();
                        const placement = listDropPlacementForPoint(
                          event.clientY - bounds.top,
                          bounds.height,
                        );
                        setSidebarDropTarget((current) =>
                          current?.kind === "group" &&
                          current.groupId === terminalGroup.id &&
                          current.placement === placement
                            ? current
                            : { kind: "group", groupId: terminalGroup.id, placement },
                        );
                        return;
                      }
                      if (!draggingTerminal || !canDragSidebarTerminals) {
                        return;
                      }
                      const incomingTerminalId = draggedTerminalIdRef.current;
                      if (
                        !incomingTerminalId ||
                        !groupCanAcceptTerminal(terminalGroup, incomingTerminalId)
                      ) {
                        return;
                      }
                      if (event.currentTarget !== event.target) {
                        return;
                      }
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                      setSidebarDropTarget((current) =>
                        current?.kind === "group" &&
                        current.groupId === terminalGroup.id &&
                        current.placement === "into"
                          ? current
                          : {
                              kind: "group",
                              groupId: terminalGroup.id,
                              placement: "into",
                            },
                      );
                    }
                  : undefined
              }
              onDrop={
                canDragSidebarTerminals || canDragSidebarGroups
                  ? (event) => {
                      event.preventDefault();
                      commitSidebarDrop();
                    }
                  : undefined
              }
              onDragLeave={
                canDragSidebarTerminals || canDragSidebarGroups
                  ? (event) => {
                      if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
                        return;
                      }
                      setSidebarDropTarget((current) =>
                        current?.kind === "group" && current.groupId === terminalGroup.id
                          ? null
                          : current,
                      );
                    }
                  : undefined
              }
            >
              {groupDrop && groupDrop.placement !== "into" ? (
                <SidebarDropLine placement={groupDrop.placement} />
              ) : null}
              {showGroupHeaders &&
                (groupRenameDraft?.groupId === terminalGroup.id ? (
                  <input
                    autoFocus
                    value={groupRenameDraft.name}
                    aria-label="Group name"
                    className="w-full rounded-md border border-[var(--gold-line)] bg-background px-1.5 py-0.5 text-base uppercase tracking-[0.08em] text-foreground outline-none sm:text-caption"
                    onChange={(event) =>
                      setGroupRenameDraft({
                        groupId: terminalGroup.id,
                        name: event.target.value,
                      })
                    }
                    onKeyDown={(event) => {
                      event.stopPropagation();
                      if (event.key === "Enter") commitGroupRename();
                      else if (event.key === "Escape") setGroupRenameDraft(null);
                    }}
                    onBlur={commitGroupRename}
                  />
                ) : (
                  <button
                    type="button"
                    className={cn(
                      SECTION_LABEL_CLASS,
                      "relative flex w-full items-center rounded-md px-1.5 py-1 transition-colors",
                      isGroupActive
                        ? "text-gold-600 dark:text-gold-400"
                        : "text-muted-foreground/80 hover:bg-surface-hover hover:text-foreground",
                      canDragSidebarGroups && "cursor-grab active:cursor-grabbing",
                    )}
                    draggable={canDragSidebarGroups}
                    onDragStart={
                      canDragSidebarGroups
                        ? (event) => {
                            beginGroupDrag(event, terminalGroup.id);
                          }
                        : undefined
                    }
                    onDragEnd={clearSidebarDrag}
                    onClick={() => onActiveTerminalChange(groupActiveTerminalId)}
                    onDragOver={
                      canDragSidebarTerminals
                        ? (event) => {
                            if (
                              !dataTransferHasType(
                                event.dataTransfer.types,
                                TERMINAL_PANE_DRAG_MIME,
                              )
                            ) {
                              return;
                            }
                            const incomingTerminalId = draggedTerminalIdRef.current;
                            if (
                              !incomingTerminalId ||
                              !groupCanAcceptTerminal(terminalGroup, incomingTerminalId)
                            ) {
                              return;
                            }
                            event.preventDefault();
                            event.stopPropagation();
                            event.dataTransfer.dropEffect = "move";
                            setSidebarDropTarget((current) =>
                              current?.kind === "group" &&
                              current.groupId === terminalGroup.id &&
                              current.placement === "into"
                                ? current
                                : {
                                    kind: "group",
                                    groupId: terminalGroup.id,
                                    placement: "into",
                                  },
                            );
                          }
                        : undefined
                    }
                    {...(onRenameGroup
                      ? {
                          onDoubleClick: () =>
                            setGroupRenameDraft({
                              groupId: terminalGroup.id,
                              name: terminalGroup.name ?? "",
                            }),
                          title: canDragSidebarGroups
                            ? "Drag to reorder groups. Double-click to rename."
                            : "Double-click to rename",
                        }
                      : canDragSidebarGroups
                        ? { title: "Drag to reorder groups" }
                        : {})}
                  >
                    <span className="truncate">
                      {terminalGroup.name ?? `Group ${groupIndex + 1}`}
                    </span>
                  </button>
                ))}

              <div
                className={showGroupHeaders ? "ml-1.5 border-l border-[var(--line)] pl-1.5" : ""}
              >
                {terminalGroup.terminalIds.map((terminalId) => {
                  const isActive = terminalId === resolvedActiveTerminalId;
                  const closeTerminalLabel = `Close ${
                    terminalLabelById.get(terminalId) ?? "terminal"
                  }${isActive && closeShortcutLabel ? ` (${closeShortcutLabel})` : ""}`;
                  const rowDrop =
                    sidebarDropTarget?.kind === "terminal" &&
                    sidebarDropTarget.terminalId === terminalId
                      ? sidebarDropTarget
                      : null;
                  return (
                    <div
                      key={terminalId}
                      className={cn(
                        "group relative flex h-6 items-center gap-1.5 rounded-md border px-1.5 text-xs transition-colors",
                        isActive
                          ? "border-gold-500/60 bg-gold-500/15 font-medium text-gold-800 shadow-[inset_2px_0_0_0_var(--gold-500)] dark:text-gold-100"
                          : "border-transparent text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                        canDragSidebarTerminals && "cursor-grab active:cursor-grabbing",
                      )}
                      draggable={canDragSidebarTerminals}
                      onDragStart={
                        canDragSidebarTerminals
                          ? (event) => {
                              beginTerminalDrag(event, terminalId);
                            }
                          : undefined
                      }
                      onDragEnd={clearTerminalDrag}
                      onDragOver={
                        canDragSidebarTerminals
                          ? (event) => {
                              if (
                                !dataTransferHasType(
                                  event.dataTransfer.types,
                                  TERMINAL_PANE_DRAG_MIME,
                                )
                              ) {
                                return;
                              }
                              const incomingTerminalId = draggedTerminalIdRef.current;
                              if (
                                !incomingTerminalId ||
                                incomingTerminalId === terminalId ||
                                !groupCanAcceptTerminal(terminalGroup, incomingTerminalId)
                              ) {
                                return;
                              }
                              event.preventDefault();
                              event.stopPropagation();
                              event.dataTransfer.dropEffect = "move";
                              const bounds = event.currentTarget.getBoundingClientRect();
                              const placement = listDropPlacementForPoint(
                                event.clientY - bounds.top,
                                bounds.height,
                              );
                              setSidebarDropTarget((current) =>
                                current?.kind === "terminal" &&
                                current.terminalId === terminalId &&
                                current.placement === placement
                                  ? current
                                  : {
                                      kind: "terminal",
                                      groupId: terminalGroup.id,
                                      terminalId,
                                      placement,
                                    },
                              );
                            }
                          : undefined
                      }
                      onDrop={
                        canDragSidebarTerminals
                          ? (event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              commitSidebarDrop();
                            }
                          : undefined
                      }
                    >
                      {rowDrop ? <SidebarDropLine placement={rowDrop.placement} /> : null}
                      {showGroupHeaders && (
                        <span className="text-micro text-muted-foreground/80">└</span>
                      )}
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-center gap-1 text-left"
                        onClick={() => onActiveTerminalChange(terminalId)}
                      >
                        <TerminalSessionIcon
                          className="size-3"
                          working={terminalAppearanceById.get(terminalId)?.working === true}
                          driverKind={terminalAppearanceById.get(terminalId)?.driverKind ?? null}
                          displayName={terminalLabelById.get(terminalId) ?? "Terminal"}
                        />
                        <span className="truncate">
                          {terminalLabelById.get(terminalId) ?? "Terminal"}
                        </span>
                      </button>
                      {normalizedTerminalIds.length > 1 && (
                        <Popover>
                          <PopoverTrigger
                            openOnHover
                            render={
                              <button
                                type="button"
                                draggable={false}
                                className="relative inline-flex size-6 items-center justify-center rounded-md text-xs font-medium leading-none text-muted-foreground transition pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                onClick={() => onCloseTerminal(terminalId)}
                                onMouseDown={(event) => event.stopPropagation()}
                                aria-label={closeTerminalLabel}
                              />
                            }
                          >
                            <XIcon className="size-3" />
                          </PopoverTrigger>
                          <PopoverPopup
                            tooltipStyle
                            side="bottom"
                            sideOffset={6}
                            align="center"
                            className="pointer-events-none select-none"
                          >
                            {closeTerminalLabel}
                          </PopoverPopup>
                        </Popover>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}
