import { formatPreviewTitle } from "@t3tools/client-runtime/preview/title";
import { formatPreviousThreadTitlesTooltip } from "@t3tools/shared/threadTitleAliases";
import type {
  ContextMenuItem,
  PreviewSessionSnapshot,
  ProviderDriverKind,
} from "@t3tools/contracts";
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
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ClipboardList,
  Clock3Icon,
  Cast,
  Code2,
  Columns2,
  FileDiff,
  Files,
  Globe2,
  MessagesSquare,
  Package,
  Plus,
  Smartphone,
  Tablet,
  TerminalSquare,
  X,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { isElectron } from "~/env";
import type { RightPanelSurface } from "~/rightPanelStore";
import type { DesktopPreviewOverlay } from "~/previewStateStore";
import { AgentCursorGlyph } from "~/components/preview/AgentCursorGlyph";
import { resolvePreviewTabAgentIndicator } from "~/components/preview/previewTabAgentIndicator";
import { cn } from "~/lib/utils";
import { rightPanelSheetContentInsetClassName } from "../rightPanelLayout";
import { readLocalApi } from "~/localApi";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { ScrollArea } from "~/components/ui/scroll-area";
import { faviconUrlForOrigin } from "~/lib/favicon";
import { useTheme } from "~/hooks/useTheme";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useTouchLongPress } from "~/hooks/useTouchLongPress";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";

import { PreviewPanelShell, type PreviewPanelMode } from "./preview/PreviewPanelShell";
import { PierreEntryIcon } from "./chat/PierreEntryIcon";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
import { TerminalSessionIcon } from "./chat/TerminalSessionIcon";

export interface SideChatTabStatus {
  readonly hasConversation: boolean;
  readonly isWorking: boolean;
  readonly previousTitles?: ReadonlyArray<string>;
  readonly provider: {
    readonly driverKind: ProviderDriverKind;
    readonly displayName: string;
    readonly accentColor?: string;
  } | null;
}

export function shouldShowSideChatProviderIcon(status: SideChatTabStatus | null): boolean {
  return status?.hasConversation === true && status.provider !== null;
}

export interface TerminalTabStatus {
  readonly working: boolean;
  readonly driverKind: ProviderDriverKind | null;
  readonly displayName: string | null;
}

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

const SURFACE_DISABLED_REASONS = {
  browser: "The browser needs a connected desktop host.",
  simulator: "Simulators need a connected desktop host.",
  code: "Code IDE is only available when a project is open.",
  files: "Files are only available when a project is open.",
  diff: "Diff is only available for server threads in Git repositories.",
  sideChat: "Side Chat requires a server thread on an updated Solla Code server.",
} as const;

// Hosted preview webviews paint at z-index 30. The complete tab/header layer,
// including the panel controls, must remain above the guest so it owns pointer
// input even while an authenticated page is actively rendering underneath.
export const RIGHT_PANEL_HEADER_Z_INDEX = 40;

type TabContextMenuAction =
  | "copy-path"
  | "copy-chat-id"
  | "open-in-split"
  | "swap-split"
  | "close-split"
  | "rename"
  | "reset-name"
  | "close"
  | "close-others"
  | "close-to-right"
  | "close-all";

export interface RightPanelTabSplitMenuOptions {
  readonly canSplit: boolean;
  readonly activeSurfaceId: string | null;
  readonly secondarySurfaceId: string | null;
}

export function rightPanelTabContextMenuItems(
  surface: RightPanelSurface,
  surfaceIndex: number,
  surfaceCount: number,
  splitOptions?: RightPanelTabSplitMenuOptions,
): ContextMenuItem<TabContextMenuAction>[] {
  const items: ContextMenuItem<TabContextMenuAction>[] = [];
  if (surface.kind === "file") {
    items.push({ id: "copy-path", label: "Copy path" });
  }
  // A side chat's id is the only way to address it from another chat (the
  // collaboration tools take one), and the tab is the only place it is
  // visible at all — the title is user-editable and says nothing about it.
  if (surface.kind === "side-chat") {
    items.push({ id: "copy-chat-id", label: "Copy chat ID" });
  }
  if (splitOptions?.canSplit) {
    if (
      surfaceCount > 1 &&
      surface.id !== splitOptions.activeSurfaceId &&
      surface.id !== splitOptions.secondarySurfaceId
    ) {
      items.push({ id: "open-in-split", label: "Open in split pane" });
    }
    if (splitOptions.secondarySurfaceId !== null) {
      items.push(
        { id: "swap-split", label: "Swap split panes" },
        { id: "close-split", label: "Close split pane" },
      );
    }
  }
  if (surface.kind !== "terminal") {
    items.push({ id: "rename", label: "Rename" });
    if (surface.kind !== "side-chat" && surface.customTitle) {
      items.push({ id: "reset-name", label: "Reset name" });
    }
  }
  items.push(
    { id: "close", label: "Close" },
    {
      id: "close-others",
      label: "Close others",
      disabled: surfaceCount <= 1,
    },
    {
      id: "close-to-right",
      label: "Close to the right",
      disabled: surfaceIndex >= surfaceCount - 1,
    },
    {
      id: "close-all",
      label: "Close all",
      disabled: surfaceCount === 0,
    },
  );
  return items;
}

export function resolveHorizontalTabWheelDelta(input: {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode: number;
  readonly viewportWidth: number;
}): number {
  const rawDelta = Math.abs(input.deltaX) >= Math.abs(input.deltaY) ? input.deltaX : input.deltaY;
  if (rawDelta === 0) return 0;
  if (input.deltaMode === 1) return rawDelta * 16;
  if (input.deltaMode === 2) return rawDelta * Math.max(1, input.viewportWidth);
  return rawDelta;
}

interface HorizontalTabViewport {
  readonly clientWidth: number;
  readonly scrollWidth: number;
  scrollLeft: number;
}

interface HorizontalTabWheelEvent {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode: number;
  preventDefault: () => void;
  stopPropagation: () => void;
  stopImmediatePropagation: () => void;
}

interface HorizontalTabViewportBox {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

interface CapturedHorizontalTabWheelEvent extends HorizontalTabWheelEvent {
  composedPath: () => readonly unknown[];
  readonly clientX: number;
  readonly clientY: number;
}

/** True when the gesture's pointer sits inside the strip's own box. */
export function isPointerOverTabStrip(
  box: HorizontalTabViewportBox,
  pointer: { readonly clientX: number; readonly clientY: number },
): boolean {
  return (
    pointer.clientX >= box.left &&
    pointer.clientX <= box.right &&
    pointer.clientY >= box.top &&
    pointer.clientY <= box.bottom
  );
}

/** Routes a wheel gesture to the strip regardless of which nested control is hovered. */
export function routeHorizontalTabWheel(
  viewport: HorizontalTabViewport,
  event: HorizontalTabWheelEvent,
): boolean {
  if (viewport.scrollWidth <= viewport.clientWidth) return false;

  const delta = resolveHorizontalTabWheelDelta({
    deltaX: event.deltaX,
    deltaY: event.deltaY,
    deltaMode: event.deltaMode,
    viewportWidth: viewport.clientWidth,
  });
  if (delta === 0) return false;

  const previousScrollLeft = viewport.scrollLeft;
  const maxScrollLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
  const nextScrollLeft = Math.max(0, Math.min(maxScrollLeft, previousScrollLeft + delta));
  if (nextScrollLeft === previousScrollLeft) return false;

  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  viewport.scrollLeft = nextScrollLeft;
  return true;
}

/**
 * Claims a window-captured gesture only when it is aimed at this strip.
 *
 * Window capture runs before document-level popovers and scroll locks, which
 * otherwise get the first chance to cancel a wheel event aimed at a tab child.
 *
 * Ownership is geometric as well as path-based. The composed path is the only
 * part of this router that varies with which nested control the pointer sits
 * over, so a retargeted event — a tooltip, an overlay, an SVG glyph inside the
 * close button — used to drop the gesture and stall the strip mid-scroll. The
 * pointer's position over the strip's box cannot vary that way, so either
 * signal is enough to claim the gesture.
 */
export function routeCapturedHorizontalTabWheel(
  viewport: HorizontalTabViewport,
  event: CapturedHorizontalTabWheelEvent,
  /** Read lazily: the path check covers the common case without a layout read. */
  readBox?: (() => HorizontalTabViewportBox | null) | null,
): boolean {
  if (!event.composedPath().includes(viewport)) {
    const box = readBox?.() ?? null;
    if (box === null || !isPointerOverTabStrip(box, event)) return false;
  }
  return routeHorizontalTabWheel(viewport, event);
}

export type RightPanelNewSurfaceKind =
  | "browser"
  | "simulator"
  | "terminal"
  | "code"
  | "files"
  | "artifact"
  | "diff"
  | "side-chat";

export function rightPanelNewSurfaceKinds(
  artifactMenuAvailable: boolean,
): readonly RightPanelNewSurfaceKind[] {
  return [
    "browser",
    "simulator",
    "terminal",
    "code",
    "files",
    ...(artifactMenuAvailable ? (["artifact"] as const) : []),
    "diff",
    "side-chat",
  ];
}

function DisabledReasonTooltip(props: { reason: string; trigger: ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger render={props.trigger} />
      <TooltipPopup side="top">{props.reason}</TooltipPopup>
    </Tooltip>
  );
}

function SurfaceMenuItem(props: {
  available: boolean;
  disabledReason?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  const item = (
    <MenuItem
      className={!props.available ? "data-disabled:pointer-events-auto" : undefined}
      onClick={props.onClick}
      disabled={!props.available}
    >
      {props.children}
    </MenuItem>
  );
  if (props.available || !props.disabledReason) return item;
  return <DisabledReasonTooltip reason={props.disabledReason} trigger={item} />;
}

const SURFACE_CARD_CLASS_NAME =
  "flex min-h-28 w-full flex-col items-start rounded-lg border border-border bg-card p-4 text-left transition hover:border-border hover:bg-accent/60 dark:border-transparent dark:shadow-none dark:inset-ring-1 dark:inset-ring-white/5";

export function RightPanelEmptyState(props: {
  onAddBrowser: () => void;
  onAddSimulator?: (() => void) | undefined;
  onAddTerminal: () => void;
  onAddCode?: (() => void) | undefined;
  onAddDiff: () => void;
  onAddFiles: () => void;
  onAddSideChat: () => void;
  browserAvailable: boolean;
  simulatorAvailable?: boolean | undefined;
  codeAvailable?: boolean | undefined;
  diffAvailable: boolean;
  filesAvailable: boolean;
  sideChatAvailable: boolean;
  /** Artifact choices behind the Artifacts card, the same ones the new-surface menu offers. */
  artifactMenu?: ReactNode;
}) {
  const codeAvailable = props.codeAvailable ?? props.filesAvailable;
  const simulatorAvailable = props.simulatorAvailable ?? props.browserAvailable;
  const actions = [
    {
      label: "Browser",
      description: "Open a local app or URL.",
      icon: Globe2,
      available: props.browserAvailable,
      disabledReason: SURFACE_DISABLED_REASONS.browser,
      onClick: props.onAddBrowser,
    },
    {
      label: "Simulator",
      description: "Run and interact with iOS or Android simulators.",
      icon: Smartphone,
      available: simulatorAvailable && props.onAddSimulator !== undefined,
      disabledReason: SURFACE_DISABLED_REASONS.simulator,
      onClick: props.onAddSimulator ?? (() => undefined),
    },
    {
      label: "Terminal",
      description: "Start a shell in this workspace.",
      icon: TerminalSquare,
      available: true,
      disabledReason: null,
      onClick: props.onAddTerminal,
    },
    {
      label: "Code",
      description: "IDE with explorer, autocomplete, git blame, and debugging.",
      icon: Code2,
      available: codeAvailable && props.onAddCode !== undefined,
      disabledReason: SURFACE_DISABLED_REASONS.code,
      onClick: props.onAddCode ?? (() => undefined),
    },
    {
      label: "Files",
      description: "Browse and read workspace files.",
      icon: Files,
      available: props.filesAvailable,
      disabledReason: SURFACE_DISABLED_REASONS.files,
      onClick: props.onAddFiles,
    },
    {
      label: "Diff",
      description: "Review changes in this thread.",
      icon: FileDiff,
      available: props.diffAvailable,
      disabledReason: SURFACE_DISABLED_REASONS.diff,
      onClick: props.onAddDiff,
    },
    {
      label: "Side Chat",
      description: "Fork an isolated, disposable sub-agent.",
      icon: MessagesSquare,
      available: props.sideChatAvailable,
      disabledReason: SURFACE_DISABLED_REASONS.sideChat,
      onClick: props.onAddSideChat,
    },
  ] as const;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-6">
        <div className="w-full max-w-xl">
          <div className="mb-5 text-center">
            <h3 className="text-sm font-medium text-foreground">Open a surface</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              Choose what to show in the right panel.
            </p>
          </div>
          <div className="grid grid-cols-1 gap-2 min-[360px]:grid-cols-2">
            {actions.map((action) => {
              const Icon = action.icon;
              const content = (
                <>
                  <Icon className="mb-3 size-5" />
                  <span className="text-sm font-medium">{action.label}</span>
                  <span className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {action.description}
                  </span>
                </>
              );
              if (action.available) {
                return (
                  <button
                    key={action.label}
                    type="button"
                    onClick={action.onClick}
                    className={SURFACE_CARD_CLASS_NAME}
                  >
                    {content}
                  </button>
                );
              }
              const disabledCard = (
                <button
                  type="button"
                  className="flex min-h-28 w-full cursor-not-allowed flex-col items-start rounded-lg border border-border bg-card p-4 text-left opacity-40 dark:border-transparent dark:shadow-none dark:inset-ring-1 dark:inset-ring-white/5"
                  aria-disabled="true"
                >
                  {content}
                </button>
              );
              return (
                <DisabledReasonTooltip
                  key={action.label}
                  reason={action.disabledReason}
                  trigger={disabledCard}
                />
              );
            })}
            {props.artifactMenu != null ? (
              <Menu>
                <MenuTrigger className={SURFACE_CARD_CLASS_NAME}>
                  <Package className="mb-3 size-5" />
                  <span className="text-sm font-medium">Artifacts</span>
                  <span className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    Open or request an artifact for this thread.
                  </span>
                </MenuTrigger>
                <MenuPopup align="start" side="bottom" sideOffset={6} className="min-w-64">
                  {props.artifactMenu}
                </MenuPopup>
              </Menu>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

export function resolveRightPanelSurfaceTitle(
  surface: RightPanelSurface,
  sessions: Readonly<Record<string, PreviewSessionSnapshot>>,
  _terminalLabelsById?: ReadonlyMap<string, string>,
): string {
  // The shared terminal surface holds multiple shell tabs internally, so its
  // outer panel tab always stays "Terminal". Side-chat titles are server-synced
  // thread titles, so any legacy local customTitle never shadows them.
  if (surface.kind === "terminal") return "Terminal";
  if (surface.kind === "side-chat") return surface.title;
  if (surface.customTitle) return surface.customTitle;
  switch (surface.kind) {
    case "diff":
      return "Diff";
    case "code":
      return "Code";
    case "files":
      return "Files";
    case "file":
      return surface.relativePath.slice(surface.relativePath.lastIndexOf("/") + 1);
    case "host-file":
      return surface.path.split(/[\\/]/u).at(-1) || surface.path;
    case "plan":
      return "Plan";
    case "artifact":
      return surface.title;
    case "simulator": {
      if (surface.resourceId !== null) {
        const liveMeta = sessions[surface.resourceId]?.simulator ?? surface.simulator;
        if (liveMeta.deviceName.trim().length > 0) {
          return liveMeta.deviceName;
        }
      }
      return "Simulator";
    }
    case "preview": {
      const snapshot = surface.resourceId ? sessions[surface.resourceId] : null;
      if (!snapshot || snapshot.navStatus._tag === "Idle") return "Browser";
      if (snapshot.navStatus.title.trim().length > 0) {
        return formatPreviewTitle(snapshot.navStatus.title);
      }
      try {
        return new URL(snapshot.navStatus.url).host || "Browser";
      } catch {
        return "Browser";
      }
    }
  }
}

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
      className="h-5 min-w-0 flex-1 rounded-sm border border-primary/50 bg-background px-1 text-xs text-foreground outline-none focus:ring-1 focus:ring-primary/40"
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

function PreviewFavicon({ url }: { url: string | null }) {
  const faviconUrl = faviconUrlForOrigin(url, 32);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (!faviconUrl || failedUrl === faviconUrl) return <Globe2 className="size-3.5 shrink-0" />;
  return (
    <img
      src={faviconUrl}
      alt=""
      aria-hidden
      draggable={false}
      className="size-3.5 shrink-0 rounded-sm"
      onError={() => setFailedUrl(faviconUrl)}
    />
  );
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
            className="size-3.5 shrink-0 text-gold-500 dark:text-gold-400"
          />
        );
      }
      const url = !snapshot || snapshot.navStatus._tag === "Idle" ? null : snapshot.navStatus.url;
      return <PreviewFavicon url={url} />;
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

export function shouldShowFloatingPreviewIcon(
  surface: RightPanelSurface,
  active: boolean,
  floatingPreviewTabIds: ReadonlySet<string> | undefined,
): boolean {
  return (
    !active &&
    surface.kind === "preview" &&
    surface.resourceId !== null &&
    floatingPreviewTabIds?.has(surface.resourceId) === true
  );
}

/**
 * Stable, whitespace-free DOM id for a right-panel tab trigger. File surface
 * ids include relative paths that may contain spaces, which would otherwise
 * break `aria-owns` and `aria-labelledby` IDREF lists.
 */
export function rightPanelTabDomId(surfaceId: string): string {
  return `right-panel-tab-${encodeURIComponent(surfaceId)}`;
}

/**
 * One tab, draggable by its label on desktop. The close button is deliberately
 * not a drag handle: it is a 24px target whose only job is closing the tab.
 */
function SortableTab(props: {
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
      style={{ transform: CSS.Translate.toString(transform), transition }}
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
        "group flex h-7 max-md:h-11 pointer-coarse:h-11 min-w-25 max-w-44 max-md:max-w-52 pointer-coarse:max-w-52 shrink-0 items-center gap-1.5 max-md:gap-0 pointer-coarse:gap-0 rounded-md pr-1 max-md:pr-0 pointer-coarse:pr-0 pl-2 text-sm font-medium select-none [-webkit-touch-callout:none]",
        props.active
          ? "bg-[var(--gold-tint)] text-foreground shadow-[inset_0_-1.5px_0_var(--gold-500)]"
          : props.secondaryActive
            ? "bg-accent/65 text-foreground shadow-[inset_0_-1.5px_0_var(--muted-foreground)]"
            : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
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
                className="flex min-h-6 max-md:min-h-11 pointer-coarse:min-h-11 min-w-0 flex-1 items-center gap-1.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
                <span className="block text-xs opacity-70">Side chat</span>
                {formatPreviousThreadTitlesTooltip(props.sideChatStatus?.previousTitles) ? (
                  <span className="block text-xs opacity-70">
                    {formatPreviousThreadTitlesTooltip(props.sideChatStatus?.previousTitles)}
                  </span>
                ) : null}
              </>
            ) : null}
            {floatingPreview ? (
              <span className="block text-xs text-gold-500 dark:text-gold-400">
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
        className="relative flex size-6 max-md:size-11 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-data-[active-tab=true]:text-muted-foreground"
        aria-label={`Close ${props.title}`}
        onClick={() => props.onCloseSurface(props.surface)}
      >
        {props.pending ? (
          <>
            <span
              className="size-2 rounded-full bg-current group-hover:hidden pointer-coarse:hidden"
              aria-hidden
            />
            <X className="hidden size-3.5 group-hover:block pointer-coarse:block" aria-hidden />
          </>
        ) : (
          <X className="size-3.5" aria-hidden />
        )}
      </button>
    </div>
  );
}

/**
 * The tabs that should ease in: ones added to a strip that keeps at least one
 * tab it already had, or to an empty strip. Replacing every tab at once is a
 * thread switch, which must not animate.
 */
export function resolveEnteringTabIds(
  previousIds: ReadonlyArray<string>,
  nextIds: ReadonlyArray<string>,
): ReadonlySet<string> {
  const previous = new Set(previousIds);
  const added = nextIds.filter((id) => !previous.has(id));
  if (added.length === nextIds.length && previous.size > 0) return new Set();
  return new Set(added);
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
      );

      const action = await api.contextMenu.show(items, point);
      switch (action) {
        case "copy-path":
          if (surface.kind === "file") props.onCopyFilePath(surface.relativePath);
          break;
        case "copy-chat-id":
          if (surface.kind === "side-chat") props.onCopySideChatId(surface.resourceId);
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
    const activeTab = tabListRef.current?.querySelector<HTMLElement>("[data-active-tab='true']");
    activeTab?.scrollIntoView({ block: "nearest", inline: "nearest" });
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
          className="min-w-0 flex-1 rounded-none [-webkit-app-region:no-drag]"
          data-right-panel-tab-list
        >
          <div className="flex h-full w-max min-w-full items-center gap-1">
            <DndContext
              sensors={tabSensors}
              collisionDetection={closestCenter}
              modifiers={[restrictToHorizontalAxis, restrictToFirstScrollableAncestor]}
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
            {props.surfaces.length > 0 ? (
              <Menu>
                <MenuTrigger
                  className="relative inline-flex size-7 max-md:size-11 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label="Add panel surface"
                >
                  <Plus className="size-4" aria-hidden />
                </MenuTrigger>
                <MenuPopup align="start" side="bottom" sideOffset={6} className="min-w-44">
                  {rightPanelNewSurfaceKinds(props.artifactMenu != null).map((kind) => {
                    switch (kind) {
                      case "browser":
                        return (
                          <SurfaceMenuItem
                            key={kind}
                            available={props.browserAvailable}
                            disabledReason={SURFACE_DISABLED_REASONS.browser}
                            onClick={props.onAddBrowser}
                          >
                            <Globe2 />
                            Browser
                          </SurfaceMenuItem>
                        );
                      case "simulator":
                        return (
                          <SurfaceMenuItem
                            key={kind}
                            available={
                              (props.simulatorAvailable ?? props.browserAvailable) &&
                              props.onAddSimulator !== undefined
                            }
                            disabledReason={SURFACE_DISABLED_REASONS.simulator}
                            onClick={() => props.onAddSimulator?.()}
                          >
                            <Smartphone />
                            Simulator
                          </SurfaceMenuItem>
                        );
                      case "terminal":
                        return (
                          <SurfaceMenuItem key={kind} available onClick={props.onAddTerminal}>
                            <TerminalSquare />
                            Terminal
                          </SurfaceMenuItem>
                        );
                      case "code":
                        return (
                          <SurfaceMenuItem
                            key={kind}
                            available={
                              (props.codeAvailable ?? props.filesAvailable) &&
                              props.onAddCode !== undefined
                            }
                            disabledReason={SURFACE_DISABLED_REASONS.code}
                            onClick={() => props.onAddCode?.()}
                          >
                            <Code2 />
                            Code
                          </SurfaceMenuItem>
                        );
                      case "files":
                        return (
                          <SurfaceMenuItem
                            key={kind}
                            available={props.filesAvailable}
                            disabledReason={SURFACE_DISABLED_REASONS.files}
                            onClick={props.onAddFiles}
                          >
                            <Files />
                            Files
                          </SurfaceMenuItem>
                        );
                      case "artifact":
                        return (
                          <MenuSub key={kind}>
                            <MenuSubTrigger>
                              <Package />
                              Artifacts
                            </MenuSubTrigger>
                            <MenuSubPopup className="min-w-64">{props.artifactMenu}</MenuSubPopup>
                          </MenuSub>
                        );
                      case "diff":
                        return (
                          <SurfaceMenuItem
                            key={kind}
                            available={props.diffAvailable}
                            disabledReason={SURFACE_DISABLED_REASONS.diff}
                            onClick={props.onAddDiff}
                          >
                            <FileDiff />
                            Diff
                          </SurfaceMenuItem>
                        );
                      case "side-chat":
                        return (
                          <SurfaceMenuItem
                            key={kind}
                            available={props.sideChatAvailable}
                            disabledReason={SURFACE_DISABLED_REASONS.sideChat}
                            onClick={props.onAddSideChat}
                          >
                            <MessagesSquare />
                            Side Chat
                          </SurfaceMenuItem>
                        );
                    }
                  })}
                </MenuPopup>
              </Menu>
            ) : null}
          </div>
        </ScrollArea>
        {props.mode === "inline" && props.surfaces.length > 0 && props.onToggleSplit ? (
          props.surfaces.length >= 2 || props.secondarySurfaceId ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={
                      props.secondarySurfaceId ? "Close split right panel" : "Split right panel"
                    }
                    aria-pressed={Boolean(props.secondarySurfaceId)}
                    data-right-panel-split-toggle
                    className={cn(
                      "inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors [-webkit-app-region:no-drag]",
                      props.secondarySurfaceId
                        ? "bg-[var(--gold-tint)] text-foreground"
                        : "text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                    onClick={props.onToggleSplit}
                  >
                    <Columns2 className="size-3.5" />
                  </button>
                }
              />
              <TooltipPopup side="bottom">
                {props.secondarySurfaceId ? "Close split pane" : "Split pane"}
                {props.splitShortcutLabel ? ` (${props.splitShortcutLabel})` : ""}
              </TooltipPopup>
            </Tooltip>
          ) : props.onOpenKindInSplit ? (
            <Menu>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <MenuTrigger
                      aria-label="Open surface in split pane"
                      data-right-panel-split-toggle
                      className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground [-webkit-app-region:no-drag]"
                    >
                      <Columns2 className="size-3.5" />
                    </MenuTrigger>
                  }
                />
                <TooltipPopup side="bottom">Open in split pane</TooltipPopup>
              </Tooltip>
              <MenuPopup align="end" side="bottom" sideOffset={6} className="min-w-44">
                {rightPanelNewSurfaceKinds(false)
                  .filter(
                    (
                      kind,
                    ): kind is
                      | "browser"
                      | "simulator"
                      | "terminal"
                      | "code"
                      | "files"
                      | "diff"
                      | "side-chat" => {
                      if (kind === "artifact") return false;
                      const loneSurface = props.surfaces[0];
                      if (!loneSurface) return true;
                      // Singleton kinds already open as the lone tab cannot split with themselves.
                      if (kind === "diff" && loneSurface.kind === "diff") return false;
                      if (kind === "code" && loneSurface.kind === "code") return false;
                      if (kind === "files" && loneSurface.kind === "files") return false;
                      if (kind === "terminal" && loneSurface.kind === "terminal") return false;
                      if (
                        kind === "simulator" &&
                        loneSurface.kind === "simulator" &&
                        loneSurface.resourceId === null
                      ) {
                        return false;
                      }
                      return true;
                    },
                  )
                  .map((kind) => {
                    switch (kind) {
                      case "browser":
                        return (
                          <SurfaceMenuItem
                            key={kind}
                            available={props.browserAvailable}
                            disabledReason={SURFACE_DISABLED_REASONS.browser}
                            onClick={() => props.onOpenKindInSplit?.("browser")}
                          >
                            <Globe2 />
                            Browser
                          </SurfaceMenuItem>
                        );
                      case "simulator":
                        return (
                          <SurfaceMenuItem
                            key={kind}
                            available={props.simulatorAvailable ?? props.browserAvailable}
                            disabledReason={SURFACE_DISABLED_REASONS.simulator}
                            onClick={() => props.onOpenKindInSplit?.("simulator")}
                          >
                            <Smartphone />
                            Simulator
                          </SurfaceMenuItem>
                        );
                      case "terminal":
                        return (
                          <SurfaceMenuItem
                            key={kind}
                            available
                            onClick={() => props.onOpenKindInSplit?.("terminal")}
                          >
                            <TerminalSquare />
                            Terminal
                          </SurfaceMenuItem>
                        );
                      case "code":
                        return (
                          <SurfaceMenuItem
                            key={kind}
                            available={props.codeAvailable ?? props.filesAvailable}
                            disabledReason={SURFACE_DISABLED_REASONS.code}
                            onClick={() => props.onOpenKindInSplit?.("code")}
                          >
                            <Code2 />
                            Code
                          </SurfaceMenuItem>
                        );
                      case "files":
                        return (
                          <SurfaceMenuItem
                            key={kind}
                            available={props.filesAvailable}
                            disabledReason={SURFACE_DISABLED_REASONS.files}
                            onClick={() => props.onOpenKindInSplit?.("files")}
                          >
                            <Files />
                            Files
                          </SurfaceMenuItem>
                        );
                      case "diff":
                        return (
                          <SurfaceMenuItem
                            key={kind}
                            available={props.diffAvailable}
                            disabledReason={SURFACE_DISABLED_REASONS.diff}
                            onClick={() => props.onOpenKindInSplit?.("diff")}
                          >
                            <FileDiff />
                            Diff
                          </SurfaceMenuItem>
                        );
                      case "side-chat":
                        return (
                          <SurfaceMenuItem
                            key={kind}
                            available={props.sideChatAvailable}
                            disabledReason={SURFACE_DISABLED_REASONS.sideChat}
                            onClick={() => props.onOpenKindInSplit?.("side-chat")}
                          >
                            <MessagesSquare />
                            Side Chat
                          </SurfaceMenuItem>
                        );
                    }
                  })}
              </MenuPopup>
            </Menu>
          ) : null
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
