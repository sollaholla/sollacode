import { formatPreviousThreadTitlesTooltip } from "@t3tools/shared/threadTitleAliases";
import type { PreviewSessionSnapshot } from "@t3tools/contracts";
import { useSortable } from "@dnd-kit/sortable";
import { CSS, type Transform } from "@dnd-kit/utilities";
import {
  Cast,
  ClipboardList,
  Clock3Icon,
  Code2,
  FileDiff,
  Files,
  Globe2,
  MessagesSquare,
  Package,
  Pin,
  Smartphone,
  Tablet,
  X,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";

import { AgentCursorGlyph } from "~/components/preview/AgentCursorGlyph";
import { resolvePreviewTabAgentIndicator } from "~/components/preview/previewTabAgentIndicator";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useTouchLongPress } from "~/hooks/useTouchLongPress";
import { cn } from "~/lib/utils";
import type { DesktopPreviewOverlay } from "~/previewStateStore";
import type { RightPanelSurface } from "~/rightPanelStore";

import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { TerminalSessionIcon } from "../chat/TerminalSessionIcon";
import {
  rightPanelTabDomId,
  shouldShowFloatingPreviewIcon,
  shouldShowSideChatProviderIcon,
  type SideChatTabStatus,
  type TerminalTabStatus,
} from "./helpers";

function TabTitleEditor(props: {
  title: string;
  onCommit: (title: string) => void;
  onCancel: () => void;
}) {
  const [draftTitle, setDraftTitle] = useState(props.title);
  const inputRef = useRef<HTMLInputElement>(null);
  const finishedRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const commit = () => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    props.onCommit(draftTitle);
  };

  return (
    <input
      ref={inputRef}
      value={draftTitle}
      aria-label={`Rename ${props.title} tab`}
      className="h-7 min-w-0 flex-1 rounded-sm border border-primary/50 bg-background px-1 text-base text-foreground outline-none focus:ring-1 focus:ring-primary/40 sm:h-5 sm:text-xs"
      onChange={(event) => setDraftTitle(event.currentTarget.value)}
      onBlur={commit}
      onClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
          return;
        }
        if (event.key !== "Escape") return;
        event.preventDefault();
        finishedRef.current = true;
        props.onCancel();
      }}
    />
  );
}

function PreviewFavicon() {
  return <Globe2 className="size-3.5 shrink-0" aria-hidden />;
}

function SurfaceIcon({
  surface,
  sessions,
  floatingPreview,
  sideChatStatus,
  terminalStatus = null,
  theme,
  previewControllerByTabId,
}: {
  surface: RightPanelSurface;
  sessions: Readonly<Record<string, PreviewSessionSnapshot>>;
  floatingPreview: boolean;
  sideChatStatus: SideChatTabStatus | null;
  terminalStatus?: TerminalTabStatus | null;
  theme: "light" | "dark";
  previewControllerByTabId?:
    | Readonly<Record<string, Pick<DesktopPreviewOverlay, "controller" | "agentActive">>>
    | undefined;
}) {
  switch (surface.kind) {
    case "preview": {
      const snapshot = surface.resourceId ? sessions[surface.resourceId] : undefined;
      // Which tab is an agent actually in? The cursor only exists inside the
      // page it moves in, so with several tabs open the strip could not say.
      // Pass explicit `"none"` when a snapshot has no active controller so a
      // stale sticky desktop `agentActive` mark cannot hide the tab's favicon.
      const agentIndicator = resolvePreviewTabAgentIndicator(
        surface.resourceId ? previewControllerByTabId?.[surface.resourceId] : undefined,
        snapshot ? (snapshot.controller ?? "none") : undefined,
      );
      if (agentIndicator !== null) {
        return (
          <span
            className={cn(
              "flex size-3.5 shrink-0 items-center justify-center",
              agentIndicator === "agent"
                ? "text-[#3b82f6] [filter:drop-shadow(0_0_3px_#3b82f6)]"
                : "text-[#3b82f6]/55",
            )}
            aria-label={
              agentIndicator === "agent"
                ? "An agent is working in this tab"
                : "An agent is waiting for you in this tab"
            }
            title={
              agentIndicator === "agent"
                ? "An agent is working in this tab"
                : "An agent is waiting for you in this tab"
            }
            data-preview-tab-agent={agentIndicator}
          >
            <AgentCursorGlyph className="size-3" />
          </span>
        );
      }
      if (floatingPreview) {
        return (
          <Cast
            aria-label="Floating browser preview"
            className="size-3.5 shrink-0 text-gold-600 dark:text-gold-400"
          />
        );
      }
      return <PreviewFavicon />;
    }
    case "diff":
      return <FileDiff className="size-3.5 shrink-0" />;
    case "simulator": {
      const deviceKind =
        surface.resourceId !== null
          ? (sessions[surface.resourceId]?.simulator?.deviceKind ?? surface.simulator.deviceKind)
          : "phone";
      return deviceKind === "tablet" ? (
        <Tablet className="size-3.5 shrink-0" />
      ) : (
        <Smartphone className="size-3.5 shrink-0" />
      );
    }
    case "code":
      return <Code2 className="size-3.5 shrink-0" />;
    case "files":
      return <Files className="size-3.5 shrink-0" />;
    case "file":
    case "host-file":
      return (
        <PierreEntryIcon
          pathValue={surface.kind === "file" ? surface.relativePath : surface.path}
          kind="file"
          theme={theme}
          className="size-3.5"
        />
      );
    case "terminal":
      return (
        <TerminalSessionIcon
          className="size-3.5"
          working={terminalStatus?.working === true}
          driverKind={terminalStatus?.driverKind ?? null}
          displayName={terminalStatus?.displayName ?? null}
        />
      );
    case "plan":
      return <ClipboardList className="size-3.5 shrink-0" />;
    case "artifact":
      return surface.revision === 0 ? (
        <Clock3Icon className="size-3.5 shrink-0" />
      ) : (
        <Package className="size-3.5 shrink-0" />
      );
    case "side-chat": {
      const icon =
        shouldShowSideChatProviderIcon(sideChatStatus) && sideChatStatus?.provider ? (
          <ProviderInstanceIcon
            driverKind={sideChatStatus.provider.driverKind}
            displayName={sideChatStatus.provider.displayName}
            accentColor={sideChatStatus.provider.accentColor}
            className="size-3.5"
            iconClassName="size-3.5"
          />
        ) : (
          <MessagesSquare className="size-3.5 shrink-0" />
        );
      return (
        <span
          className="relative inline-flex size-3.5 shrink-0"
          data-side-chat-working={sideChatStatus?.isWorking ? "true" : undefined}
        >
          {icon}
          {sideChatStatus?.isWorking ? (
            <span
              aria-label="Side chat working"
              className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-gold-500 ring-1 ring-background"
              role="status"
            />
          ) : null}
        </span>
      );
    }
  }
}

/** Pins right-panel tab drag/displacement transforms strictly to the horizontal axis. */
export function pinHorizontalTabTransform(transform: Transform | null): Transform | null {
  return transform ? { ...transform, y: 0 } : null;
}

/**
 * One tab, draggable by its label on desktop. The close button is deliberately
 * not a drag handle: it is a 24px target whose only job is closing the tab.
 */
export function SortableTab(props: {
  surface: RightPanelSurface;
  reorderable: boolean;
  active: boolean;
  secondaryActive?: boolean;
  /** Opened into a strip that was already on screen, so it eases in. */
  entering: boolean;
  pending: boolean;
  title: string;
  sideChatStatus: SideChatTabStatus | null;
  sessions: Readonly<Record<string, PreviewSessionSnapshot>>;
  previewControllerByTabId?:
    | Readonly<Record<string, Pick<DesktopPreviewOverlay, "controller" | "agentActive">>>
    | undefined;
  floatingPreviewTabIds: ReadonlySet<string> | undefined;
  theme: "light" | "dark";
  /** Set while a drag is settling so the trailing click cannot activate a tab. */
  dragSuppressedRef: RefObject<boolean>;
  onActivate: (surface: RightPanelSurface) => void;
  onCloseSurface: (surface: RightPanelSurface) => void;
  onTabMouseDown: (event: ReactMouseEvent) => void;
  onTabAuxClick: (event: ReactMouseEvent, surface: RightPanelSurface) => void;
  onTabKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>, surface: RightPanelSurface) => void;
  /** Opens the tab's menu at a viewport point: a right-click, or a finger held on a phone. */
  onTabContextMenu: (point: { x: number; y: number }, surface: RightPanelSurface) => void;
  renaming: boolean;
  onRename: (surface: RightPanelSurface, title: string) => void;
  onCancelRename: () => void;
}) {
  const floatingPreview = shouldShowFloatingPreviewIcon(
    props.surface,
    props.active || props.secondaryActive === true,
    props.floatingPreviewTabIds,
  );
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
    isOver,
  } = useSortable({ id: props.surface.id, disabled: !props.reorderable });
  const longPress = useTouchLongPress((point) => props.onTabContextMenu(point, props.surface));

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(pinHorizontalTabTransform(transform)),
        transition,
      }}
      data-active-tab={props.active}
      data-secondary-active-tab={props.secondaryActive ? "true" : undefined}
      onPointerDown={(event) => {
        // A drag that ends without a trailing click would otherwise leave the
        // suppression flag armed and swallow the next real activation.
        props.dragSuppressedRef.current = false;
        longPress.onPointerDown(event);
      }}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}
      onPointerCancel={longPress.onPointerCancel}
      onClickCapture={longPress.onClickCapture}
      onMouseDown={props.onTabMouseDown}
      onAuxClick={(event) => props.onTabAuxClick(event, props.surface)}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (longPress.claimContextMenu()) return;
        props.onTabContextMenu({ x: event.clientX, y: event.clientY }, props.surface);
      }}
      className={cn(
        // No iOS callout or text selection under a held finger: the hold opens the tab's menu.
        "group flex h-7 max-md:h-8 min-w-24 max-w-44 max-md:max-w-48 shrink-0 items-center gap-1 rounded-md pr-1 pl-2 text-[13px] font-medium transition-colors select-none [-webkit-touch-callout:none]",
        props.active
          ? "bg-foreground/[0.07] text-foreground ring-1 ring-inset ring-border/70 dark:bg-white/[0.10] dark:ring-white/[0.10]"
          : props.secondaryActive
            ? "bg-foreground/[0.045] text-foreground/85 ring-1 ring-inset ring-border/50 dark:bg-white/[0.055] dark:ring-white/[0.07]"
            : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground dark:hover:bg-white/[0.06]",
        // A tab opened into a strip that is already showing eases in; the
        // strip's own first paint and a thread switch stay instant.
        props.entering &&
          "transition-[opacity,scale] duration-150 ease-out starting:scale-95 starting:opacity-0 motion-reduce:transition-none",
        isDragging && "z-20 opacity-80",
        isOver && !isDragging && "ring-1 ring-primary/40",
      )}
    >
      {props.renaming ? (
        <>
          <SurfaceIcon
            surface={props.surface}
            sessions={props.sessions}
            previewControllerByTabId={props.previewControllerByTabId}
            floatingPreview={floatingPreview}
            sideChatStatus={props.sideChatStatus}
            theme={props.theme}
          />
          <TabTitleEditor
            title={props.title}
            onCommit={(title) => props.onRename(props.surface, title)}
            onCancel={props.onCancelRename}
          />
        </>
      ) : (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                id={rightPanelTabDomId(props.surface.id)}
                ref={setActivatorNodeRef}
                className="flex min-h-6 max-md:min-h-7 min-w-0 flex-1 items-center gap-1.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  if (props.dragSuppressedRef.current) {
                    props.dragSuppressedRef.current = false;
                    return;
                  }
                  props.onActivate(props.surface);
                }}
                onKeyDown={(event) => {
                  props.onTabKeyDown(event, props.surface);
                  if (!event.defaultPrevented && props.reorderable) {
                    listeners?.onKeyDown?.(event);
                  }
                }}
                {...(props.reorderable
                  ? Object.fromEntries(
                      Object.entries(listeners ?? {}).filter(([key]) => key !== "onKeyDown"),
                    )
                  : {})}
                role="tab"
                aria-selected={props.active}
                aria-controls="right-panel-tabpanel"
                aria-describedby={props.reorderable ? attributes["aria-describedby"] : undefined}
                tabIndex={props.active ? 0 : -1}
              >
                <SurfaceIcon
                  surface={props.surface}
                  sessions={props.sessions}
                  previewControllerByTabId={props.previewControllerByTabId}
                  floatingPreview={floatingPreview}
                  sideChatStatus={props.sideChatStatus}
                  theme={props.theme}
                />
                {props.surface.kind === "side-chat" && props.sideChatStatus?.pinnedAt != null ? (
                  <Pin
                    className="size-3 shrink-0 text-amber-600 dark:text-amber-400"
                    aria-label="Pinned"
                  />
                ) : null}
                <span className="truncate">{props.title}</span>
              </button>
            }
          />
          <TooltipPopup>
            {props.title}
            {props.surface.kind === "side-chat" ? (
              // Named in the one place the thread is visible at all. A side
              // chat is absent from the sidebar, so without this the only
              // signal that it is not an ordinary thread is which panel it
              // happens to be docked in.
              <>
                <span className="block text-xs opacity-70">
                  {props.sideChatStatus?.pinnedAt != null
                    ? "Pinned side chat · kept visible across scheduled runs"
                    : "Side chat"}
                </span>
                {formatPreviousThreadTitlesTooltip(props.sideChatStatus?.previousTitles) ? (
                  <span className="block text-xs opacity-70">
                    {formatPreviousThreadTitlesTooltip(props.sideChatStatus?.previousTitles)}
                  </span>
                ) : null}
              </>
            ) : null}
            {floatingPreview ? (
              <span className="block text-xs text-gold-700 dark:text-gold-400">
                Floating browser preview
              </span>
            ) : null}
          </TooltipPopup>
        </Tooltip>
      )}
      <button
        type="button"
        // Always visible: a close control that appears only on hover cannot be
        // aimed at, and touch has no hover at all. An unsaved file keeps its
        // dot until hovered, like an editor tab.
        className="relative flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground/80 transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11"
        aria-label={`Close ${props.title}`}
        onClick={() => props.onCloseSurface(props.surface)}
      >
        {props.pending ? (
          <>
            <span
              className="size-1.5 rounded-full bg-current group-hover:hidden pointer-coarse:hidden"
              aria-hidden
            />
            <X className="hidden size-3 group-hover:block pointer-coarse:block" aria-hidden />
          </>
        ) : (
          <X className="size-3" aria-hidden />
        )}
      </button>
    </div>
  );
}
