import { formatPreviewTitle } from "@t3tools/client-runtime/preview/title";
import type {
  ContextMenuItem,
  PreviewSessionSnapshot,
  ProviderDriverKind,
} from "@t3tools/contracts";

import type { RightPanelSurface } from "~/rightPanelStore";

export interface SideChatTabStatus {
  readonly hasConversation: boolean;
  readonly isWorking: boolean;
  readonly pinnedAt?: string | null | undefined;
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

export const SURFACE_DISABLED_REASONS = {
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

export type TabContextMenuAction =
  | "copy-path"
  | "copy-chat-id"
  | "toggle-pin"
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
  sideChatOptions?: { readonly pinned?: boolean | undefined },
): ContextMenuItem<TabContextMenuAction>[] {
  const items: ContextMenuItem<TabContextMenuAction>[] = [];
  if (surface.kind === "file") {
    items.push({ id: "copy-path", label: "Copy path" });
  }
  // A side chat's id is the only way to address it from another chat (the
  // collaboration tools take one), and the tab is the only place it is
  // visible at all — the title is user-editable and says nothing about it.
  if (surface.kind === "side-chat") {
    items.push({
      id: "toggle-pin",
      label: sideChatOptions?.pinned === true ? "Unpin side chat" : "Pin side chat",
    });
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
