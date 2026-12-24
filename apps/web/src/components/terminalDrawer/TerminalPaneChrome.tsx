import {
  BanIcon,
  FilesIcon,
  Globe,
  Maximize2Icon,
  Minimize2Icon,
  Plus,
  SquareSplitHorizontal,
  SquareSplitVertical,
  Trash2,
  XIcon,
} from "lucide-react";
import type { DragEvent as ReactDragEvent, ReactNode } from "react";
import type { terminalCommandProviderDriver } from "@t3tools/shared/terminalProvider";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { cn } from "~/lib/utils";
import type { TerminalFileDropPreview } from "../../lib/terminalFileDrop";
import type { ListDropPlacement, PaneDropZone } from "../../terminalPaneLayout";
import { TerminalSessionIcon } from "../chat/TerminalSessionIcon";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";

export type SidebarDropTarget =
  | {
      kind: "terminal";
      groupId: string;
      terminalId: string;
      placement: ListDropPlacement;
    }
  | {
      kind: "group";
      groupId: string;
      placement: ListDropPlacement | "into";
    };

export function SidebarDropLine({ placement }: { placement: ListDropPlacement }) {
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 z-10 h-0.5 bg-primary",
        placement === "before" ? "top-0" : "bottom-0",
      )}
    />
  );
}

interface TerminalActionButtonProps {
  label: string;
  className: string;
  onClick: () => void;
  children: ReactNode;
}

/** Full-pane overlay while dragging files, images, or text onto a terminal. */
export function TerminalFileDropOverlay({ preview }: { preview: TerminalFileDropPreview }) {
  const accepted = preview.kind === "accept";
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-1 z-30 flex items-center justify-center rounded-sm border-2",
        accepted
          ? "border-primary/70 bg-primary/15 text-foreground"
          : "border-destructive/70 bg-destructive/15 text-foreground",
      )}
    >
      <div className="flex max-w-sm flex-col items-center gap-1 px-3 text-center">
        {accepted ? (
          <FilesIcon className="size-5 text-primary" />
        ) : (
          <BanIcon className="size-5 text-destructive" />
        )}
        <span className="text-sm font-medium">{preview.title}</span>
        <span className="text-xs text-muted-foreground">{preview.description}</span>
      </div>
    </div>
  );
}

/**
 * Drop preview while dragging a pane: the center highlights the whole target
 * (swap), an edge highlights the half the dragged terminal would occupy
 * after splitting the target on that side.
 */
export function TerminalPaneDropOverlay({ zone }: { zone: PaneDropZone }) {
  const zoneClassName =
    zone === "center"
      ? "inset-1"
      : zone === "left"
        ? "inset-y-1 left-1 w-1/2"
        : zone === "right"
          ? "inset-y-1 right-1 w-1/2"
          : zone === "top"
            ? "inset-x-1 top-1 h-1/2"
            : "inset-x-1 bottom-1 h-1/2";
  return (
    <div
      className={cn(
        "pointer-events-none absolute z-20 rounded-sm border-2 border-primary/60 bg-primary/15",
        zoneClassName,
      )}
    />
  );
}

export interface TerminalPaneHeaderProps {
  terminalLabel: string;
  working: boolean;
  driverKind: ReturnType<typeof terminalCommandProviderDriver>;
  draggable: boolean;
  canSplit: boolean;
  splitHorizontalLabel: string;
  splitVerticalLabel: string;
  newTerminalLabel: string;
  closeTerminalLabel: string;
  fullscreen?: boolean;
  /** The focused pane: gold header so the selection reads at a glance. */
  active?: boolean;
  /** Fullscreen only means something with several panes; disabled with one. */
  fullscreenDisabled?: boolean;
  onDragStart?: (event: ReactDragEvent<HTMLDivElement>) => void;
  onDragEnd?: () => void;
  onSplitHorizontal: () => void;
  onSplitVertical: () => void;
  onNew: () => void;
  /** Present when a browser pane can be docked; turns the plus into a menu. */
  onNewBrowser?: (() => void) | undefined;
  onClose: () => void;
  onToggleFullscreen?: () => void;
}

export const FULLSCREEN_NEEDS_PANES_LABEL = "Fullscreen needs more than one terminal";

/**
 * The plus control: a plain "new terminal" button, or a Terminal/Browser
 * menu when the layout can also dock the thread's browser.
 */
export function NewPaneButton({
  className,
  iconClassName,
  label,
  onNewTerminal,
  onNewBrowser,
}: {
  className: string;
  iconClassName: string;
  label: string;
  onNewTerminal: () => void;
  onNewBrowser?: (() => void) | undefined;
}) {
  if (!onNewBrowser) {
    return (
      <TerminalActionButton className={className} onClick={onNewTerminal} label={label}>
        <Plus className={iconClassName} />
      </TerminalActionButton>
    );
  }
  return (
    <Menu>
      <MenuTrigger
        render={<button type="button" className={className} aria-label={label} title={label} />}
      >
        <Plus className={iconClassName} />
      </MenuTrigger>
      <MenuPopup align="end" sideOffset={6} className="min-w-40">
        <MenuItem onClick={onNewTerminal}>
          <SquareSplitHorizontal className="size-3.5" />
          Terminal
        </MenuItem>
        <MenuItem onClick={onNewBrowser}>
          <Globe className="size-3.5" />
          Browser
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/** Pane title bar for the terminal main surface: shows the tab heading and doubles as the swap drag handle. */
export function TerminalPaneHeader({
  terminalLabel,
  working,
  driverKind,
  draggable,
  canSplit,
  splitHorizontalLabel,
  splitVerticalLabel,
  newTerminalLabel,
  closeTerminalLabel,
  fullscreen = false,
  active = false,
  fullscreenDisabled = false,
  onDragStart,
  onDragEnd,
  onSplitHorizontal,
  onSplitVertical,
  onNew,
  onNewBrowser,
  onClose,
  onToggleFullscreen,
}: TerminalPaneHeaderProps) {
  const actionClassName =
    "rounded-md p-0.5 text-foreground/55 transition-colors hover:bg-surface-hover hover:text-foreground";
  const disabledSplitClassName = "cursor-not-allowed opacity-45 hover:bg-transparent";
  return (
    <div
      className={cn(
        "flex h-6 shrink-0 items-center gap-1.5 border-b px-2 text-caption select-none transition-colors",
        active
          ? "border-gold-500/40 bg-gold-500/12 text-gold-200"
          : "border-[var(--line)] bg-surface-row text-foreground/75",
        draggable && "cursor-grab active:cursor-grabbing",
      )}
      draggable={draggable}
      {...(onDragStart ? { onDragStart } : {})}
      {...(onDragEnd ? { onDragEnd } : {})}
      title={
        draggable
          ? `${terminalLabel} — drop on a pane to swap, or on its edge to split it`
          : terminalLabel
      }
    >
      <TerminalSessionIcon
        className="size-3"
        working={working}
        driverKind={driverKind}
        displayName={terminalLabel}
      />
      <span className="min-w-0 truncate">{terminalLabel}</span>
      <div
        className="ml-auto flex shrink-0 items-center gap-0.5"
        onMouseDown={(event) => event.stopPropagation()}
        onDragStart={(event) => event.preventDefault()}
      >
        <TerminalActionButton
          className={cn(actionClassName, !canSplit && disabledSplitClassName)}
          onClick={onSplitHorizontal}
          label={splitHorizontalLabel}
        >
          <SquareSplitHorizontal className="size-3" />
        </TerminalActionButton>
        <TerminalActionButton
          className={cn(actionClassName, !canSplit && disabledSplitClassName)}
          onClick={onSplitVertical}
          label={splitVerticalLabel}
        >
          <SquareSplitVertical className="size-3" />
        </TerminalActionButton>
        <NewPaneButton
          className={actionClassName}
          iconClassName="size-3"
          label={newTerminalLabel}
          onNewTerminal={onNew}
          onNewBrowser={onNewBrowser}
        />
        <TerminalActionButton
          className={actionClassName}
          onClick={onClose}
          label={closeTerminalLabel}
        >
          <Trash2 className="size-3" />
        </TerminalActionButton>
        {onToggleFullscreen ? (
          <TerminalActionButton
            className={cn(actionClassName, fullscreenDisabled && disabledSplitClassName)}
            onClick={fullscreenDisabled ? () => {} : onToggleFullscreen}
            label={
              fullscreenDisabled
                ? FULLSCREEN_NEEDS_PANES_LABEL
                : fullscreen
                  ? "Exit terminal fullscreen"
                  : "Enter terminal fullscreen"
            }
          >
            {fullscreen ? (
              <Minimize2Icon className="size-3" />
            ) : (
              <Maximize2Icon className="size-3" />
            )}
          </TerminalActionButton>
        ) : null}
      </div>
    </div>
  );
}

export function TerminalActionButton({
  label,
  className,
  onClick,
  children,
}: TerminalActionButtonProps) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={<button type="button" className={className} onClick={onClick} aria-label={label} />}
      >
        {children}
      </PopoverTrigger>
      <PopoverPopup
        tooltipStyle
        side="bottom"
        sideOffset={6}
        align="center"
        className="pointer-events-none select-none"
      >
        {label}
      </PopoverPopup>
    </Popover>
  );
}

export interface TerminalAppearance {
  readonly working: boolean;
  readonly driverKind: ReturnType<typeof terminalCommandProviderDriver>;
}

export function TerminalTabStrip({
  normalizedTerminalIds,
  resolvedActiveTerminalId,
  terminalLabelById,
  terminalAppearanceById,
  newTerminalActionLabel,
  onActiveTerminalChange,
  onCloseTerminal,
  onNewTerminalAction,
  onNewBrowserAction,
  tabStripTrailing,
  canToggleFullscreen,
  fullscreen,
  onToggleFullscreen,
}: {
  readonly normalizedTerminalIds: ReadonlyArray<string>;
  readonly resolvedActiveTerminalId: string;
  readonly terminalLabelById: ReadonlyMap<string, string>;
  readonly terminalAppearanceById: ReadonlyMap<string, TerminalAppearance>;
  readonly newTerminalActionLabel: string;
  readonly onActiveTerminalChange: (terminalId: string) => void;
  readonly onCloseTerminal: (terminalId: string) => void;
  readonly onNewTerminalAction: () => void;
  readonly onNewBrowserAction?: (() => void) | undefined;
  readonly tabStripTrailing?: ReactNode;
  readonly canToggleFullscreen: boolean;
  readonly fullscreen: boolean;
  readonly onToggleFullscreen?: (() => void) | undefined;
}) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-0.5 pointer-coarse:h-11 border-b border-[var(--line)] px-1.5">
      <div className="flex min-w-0 flex-1 items-stretch overflow-x-auto">
        {normalizedTerminalIds.map((terminalId) => {
          const isActive = terminalId === resolvedActiveTerminalId;
          const label = terminalLabelById.get(terminalId) ?? "Terminal";
          const appearance = terminalAppearanceById.get(terminalId);
          return (
            <div
              key={terminalId}
              className={cn(
                // A tab is text with a gold hairline beneath the active one;
                // no boxes, so switching reads as instant.
                "group relative flex h-full max-w-48 min-w-0 shrink-0 items-center gap-1 px-2.5 text-xs font-medium transition-colors after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:transition-colors",
                isActive
                  ? "bg-gold-500/10 text-gold-700 after:bg-gold-500 dark:text-gold-200"
                  : "text-muted-foreground after:bg-transparent hover:text-foreground",
              )}
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                onClick={() => onActiveTerminalChange(terminalId)}
              >
                <TerminalSessionIcon
                  className="size-3.5"
                  working={appearance?.working === true}
                  driverKind={appearance?.driverKind ?? null}
                  displayName={label}
                />
                <span className="truncate">{label}</span>
              </button>
              {normalizedTerminalIds.length > 1 ? (
                <button
                  type="button"
                  className="rounded-md p-0.5 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                  aria-label={`Close ${label}`}
                  onClick={() => onCloseTerminal(terminalId)}
                >
                  <XIcon className="size-3" />
                </button>
              ) : null}
            </div>
          );
        })}
        <NewPaneButton
          className="mx-0.5 rounded-md px-1.5 py-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
          iconClassName="size-3.5"
          label={newTerminalActionLabel}
          onNewTerminal={onNewTerminalAction}
          onNewBrowser={onNewBrowserAction}
        />
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {tabStripTrailing}
        {onToggleFullscreen ? (
          <TerminalActionButton
            className={cn(
              "rounded-md p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground",
              !canToggleFullscreen && "cursor-not-allowed opacity-45 hover:bg-transparent",
            )}
            onClick={canToggleFullscreen ? onToggleFullscreen : () => {}}
            label={
              !canToggleFullscreen
                ? FULLSCREEN_NEEDS_PANES_LABEL
                : fullscreen
                  ? "Exit terminal fullscreen"
                  : "Enter terminal fullscreen"
            }
          >
            {fullscreen ? (
              <Minimize2Icon className="size-3.5" />
            ) : (
              <Maximize2Icon className="size-3.5" />
            )}
          </TerminalActionButton>
        ) : null}
      </div>
    </div>
  );
}

export function TerminalFloatingActions({
  resolvedActiveTerminalId,
  hasReachedSplitLimit,
  splitTerminalActionLabel,
  splitTerminalVerticalActionLabel,
  newTerminalActionLabel,
  closeTerminalActionLabel,
  onSplitTerminalAction,
  onSplitTerminalVerticalAction,
  onNewTerminalAction,
  onNewBrowserAction,
  onCloseTerminal,
  canToggleFullscreen,
  fullscreen,
  onToggleFullscreen,
}: {
  readonly resolvedActiveTerminalId: string;
  readonly hasReachedSplitLimit: boolean;
  readonly splitTerminalActionLabel: string;
  readonly splitTerminalVerticalActionLabel: string;
  readonly newTerminalActionLabel: string;
  readonly closeTerminalActionLabel: string;
  readonly onSplitTerminalAction: (terminalId: string) => void;
  readonly onSplitTerminalVerticalAction: (terminalId: string) => void;
  readonly onNewTerminalAction: () => void;
  readonly onNewBrowserAction?: (() => void) | undefined;
  readonly onCloseTerminal: (terminalId: string) => void;
  readonly canToggleFullscreen: boolean;
  readonly fullscreen: boolean;
  readonly onToggleFullscreen?: (() => void) | undefined;
}) {
  return (
    <div className="pointer-events-none absolute right-2 top-2 z-20">
      <div className="pointer-events-auto inline-flex items-center gap-0.5 rounded-full border border-[var(--line)] bg-[var(--card)] px-1 py-0.5">
        <TerminalActionButton
          className={`rounded-full p-1 text-foreground/70 transition-colors ${
            hasReachedSplitLimit
              ? "cursor-not-allowed opacity-45 hover:bg-transparent"
              : "hover:bg-surface-hover hover:text-foreground"
          }`}
          onClick={() => onSplitTerminalAction(resolvedActiveTerminalId)}
          label={splitTerminalActionLabel}
        >
          <SquareSplitHorizontal className="size-3.5" />
        </TerminalActionButton>
        <div className="h-3.5 w-px bg-[var(--line)]" />
        <TerminalActionButton
          className={`rounded-full p-1 text-foreground/70 transition-colors ${
            hasReachedSplitLimit
              ? "cursor-not-allowed opacity-45 hover:bg-transparent"
              : "hover:bg-surface-hover hover:text-foreground"
          }`}
          onClick={() => onSplitTerminalVerticalAction(resolvedActiveTerminalId)}
          label={splitTerminalVerticalActionLabel}
        >
          <SquareSplitVertical className="size-3.5" />
        </TerminalActionButton>
        <div className="h-3.5 w-px bg-[var(--line)]" />
        <NewPaneButton
          className="rounded-full p-1 text-foreground/70 transition-colors hover:bg-surface-hover hover:text-foreground"
          iconClassName="size-3.5"
          label={newTerminalActionLabel}
          onNewTerminal={onNewTerminalAction}
          onNewBrowser={onNewBrowserAction}
        />
        <div className="h-3.5 w-px bg-[var(--line)]" />
        <TerminalActionButton
          className="rounded-full p-1 text-foreground/70 transition-colors hover:bg-surface-hover hover:text-foreground"
          onClick={() => onCloseTerminal(resolvedActiveTerminalId)}
          label={closeTerminalActionLabel}
        >
          <Trash2 className="size-3.5" />
        </TerminalActionButton>
        {onToggleFullscreen ? (
          <>
            <div className="h-3.5 w-px bg-[var(--line)]" />
            <TerminalActionButton
              className={cn(
                "rounded-full p-1 text-foreground/70 transition-colors hover:bg-surface-hover hover:text-foreground",
                !canToggleFullscreen && "cursor-not-allowed opacity-45 hover:bg-transparent",
              )}
              onClick={canToggleFullscreen ? onToggleFullscreen : () => {}}
              label={
                !canToggleFullscreen
                  ? FULLSCREEN_NEEDS_PANES_LABEL
                  : fullscreen
                    ? "Exit terminal fullscreen"
                    : "Enter terminal fullscreen"
              }
            >
              {fullscreen ? (
                <Minimize2Icon className="size-3.5" />
              ) : (
                <Maximize2Icon className="size-3.5" />
              )}
            </TerminalActionButton>
          </>
        ) : null}
      </div>
    </div>
  );
}
