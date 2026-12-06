import type { PreviewSimulatorMeta, ScopedThreadRef } from "@t3tools/contracts";

export const RIGHT_PANEL_KINDS = [
  "plan",
  "diff",
  "files",
  "file",
  "host-file",
  "code",
  "preview",
  "simulator",
  "terminal",
  "side-chat",
  "artifact",
] as const;
export type RightPanelKind = (typeof RIGHT_PANEL_KINDS)[number];

export type RightPanelSurfaceDescriptor =
  | { id: `browser:${string}`; kind: "preview"; resourceId: string }
  | { id: "browser:new"; kind: "preview"; resourceId: null }
  | {
      id: `simulator:${string}`;
      kind: "simulator";
      resourceId: string;
      simulator: PreviewSimulatorMeta;
    }
  | { id: "simulator:new"; kind: "simulator"; resourceId: null }
  | {
      id: `terminal:${string}`;
      kind: "terminal";
      resourceId: string;
      terminalIds: string[];
      activeTerminalId: string;
    }
  | { id: "diff"; kind: "diff" }
  | { id: "files"; kind: "files" }
  | { id: "code"; kind: "code" }
  | {
      id: `side-chat:${string}`;
      kind: "side-chat";
      resourceId: string;
      title: string;
      forkSequence?: number;
    }
  | {
      id: `artifact:${string}`;
      kind: "artifact";
      resourceId: string;
      revision: number;
      title: string;
    }
  | {
      id: `file:${string}`;
      kind: "file";
      relativePath: string;
      revealLine: number | null;
      revealRequestId: number;
    }
  | {
      /**
       * A file outside the project, read from its host through a signed
       * thread-file link (images, video, audio, PDF, text and Markdown).
       */
      id: `host-file:${string}`;
      kind: "host-file";
      path: string;
      /**
       * The thread whose assistant named the file. The host signs the link
       * only for that thread, and a side chat's link opens in its main chat's
       * panel, so this is not always the panel's own thread.
       */
      sourceThreadId: string;
      sourceActivityId: string | null;
    }
  | { id: "plan"; kind: "plan" };

export type RightPanelSurface = RightPanelSurfaceDescriptor & {
  /** User-owned tab title. Missing means the live resource-derived title wins. */
  customTitle?: string;
};

export type SideChatSurface = Extract<RightPanelSurface, { kind: "side-chat" }>;

export const RIGHT_PANEL_STORAGE_KEY = "t3code:right-panel-state:v2";
export const RIGHT_PANEL_STORAGE_VERSION = 13;

export type RightPanelSplitDirection = "horizontal" | "vertical";
export const DEFAULT_RIGHT_PANEL_SPLIT_RATIO = 0.5;
export const MIN_RIGHT_PANEL_SPLIT_RATIO = 0.2;
export const MAX_RIGHT_PANEL_SPLIT_RATIO = 0.8;

/**
 * One terminal surface per thread, holding every terminal as a tab.
 *
 * A surface per terminal made the right panel and the terminals view keep two
 * different lists — a terminal lived in one or the other, never both — and it
 * filled the surface bar with a tab per shell. The tab strip inside the surface
 * names them instead, exactly as the fullscreen terminals view does.
 */
export const THREAD_TERMINAL_SURFACE_ID = "terminal:thread" as const;

export function clampRightPanelSplitRatio(ratio: number | undefined): number {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) {
    return DEFAULT_RIGHT_PANEL_SPLIT_RATIO;
  }
  return Math.min(MAX_RIGHT_PANEL_SPLIT_RATIO, Math.max(MIN_RIGHT_PANEL_SPLIT_RATIO, ratio));
}

export function normalizeRightPanelWidth(width: number | undefined): number | undefined {
  if (typeof width !== "number" || !Number.isFinite(width)) {
    return undefined;
  }
  const rounded = Math.round(width);
  return rounded > 0 ? rounded : undefined;
}

export interface ThreadRightPanelState {
  isOpen: boolean;
  activeSurfaceId: string | null;
  secondarySurfaceId?: string | null;
  splitDirection?: RightPanelSplitDirection;
  splitRatio?: number;
  /** Per-thread saved inline drawer width in CSS pixels; falls back to the shell default when unset. */
  panelWidth?: number;
  /**
   * The panel fills the window and the chat column steps aside. Kept per
   * chat, so visiting a chat that isn't maximized leaves this one as it was.
   */
  maximized?: boolean;
  surfaces: RightPanelSurface[];
}

export interface RightPanelStoreState {
  byThreadKey: Record<string, ThreadRightPanelState>;
  /**
   * Threads whose panel was opened with nothing in it during this session:
   * someone opened it to pick a surface, so arriving at the chat must not
   * fold it again. Only an empty panel left open from before folds on
   * arrival. Not persisted.
   */
  openedEmptyThisSession: Readonly<Record<string, true>>;
  open: (
    ref: ScopedThreadRef,
    kind: Exclude<RightPanelKind, "file" | "host-file" | "terminal" | "side-chat" | "artifact">,
  ) => void;
  /**
   * Opens the panel without adding a surface. The agents & tasks section lives
   * in this column and outlives every tab, so it needs a way in that does not
   * fabricate a browser or terminal to hold the door.
   */
  setOpen: (ref: ScopedThreadRef, open: boolean) => void;
  openBrowser: (ref: ScopedThreadRef, tabId: string | null) => void;
  openBrowserInSplit: (
    ref: ScopedThreadRef,
    tabId: string | null,
    direction?: RightPanelSplitDirection,
  ) => void;
  openSimulator: (
    ref: ScopedThreadRef,
    target: { readonly tabId: string; readonly simulator: PreviewSimulatorMeta } | null,
    options?: { readonly replaceSurfaceId?: string },
  ) => void;
  openSimulatorInSplit: (
    ref: ScopedThreadRef,
    target: { readonly tabId: string; readonly simulator: PreviewSimulatorMeta } | null,
    direction?: RightPanelSplitDirection,
  ) => void;
  resetSimulatorToPicker: (ref: ScopedThreadRef, surfaceId: string) => void;
  openFile: (ref: ScopedThreadRef, relativePath: string, line?: number) => void;
  /** Open a file outside the project in its own native viewer tab. */
  openHostFile: (
    ref: ScopedThreadRef,
    path: string,
    source: { readonly threadId: string; readonly activityId?: string | null },
  ) => void;
  /**
   * Point an open file tab at another path, keeping its place and reveal line.
   * For a tab whose path turned out to be written from a subfolder: the tab is
   * the same request, now aimed at the file that exists.
   */
  retargetFile: (ref: ScopedThreadRef, fromRelativePath: string, toRelativePath: string) => void;
  openTerminal: (ref: ScopedThreadRef, terminalId: string) => void;
  openSideChat: (
    ref: ScopedThreadRef,
    sideChatThreadId: string,
    title: string,
    forkSequence?: number,
  ) => void;
  openArtifact: (ref: ScopedThreadRef, artifactId: string, revision: number, title: string) => void;
  updateArtifactRevision: (
    ref: ScopedThreadRef,
    artifactId: string,
    revision: number,
    title: string,
  ) => void;
  activateTerminal: (ref: ScopedThreadRef, surfaceId: string, terminalId: string) => void;
  closeTerminal: (ref: ScopedThreadRef, surfaceId: string, terminalId: string) => void;
  activateSurface: (ref: ScopedThreadRef, surfaceId: string) => void;
  openInSplit: (
    ref: ScopedThreadRef,
    surfaceId: string,
    direction?: RightPanelSplitDirection,
  ) => void;
  toggleSplit: (ref: ScopedThreadRef, direction?: RightPanelSplitDirection) => void;
  setSplitDirection: (ref: ScopedThreadRef, direction: RightPanelSplitDirection) => void;
  setSplitRatio: (ref: ScopedThreadRef, ratio: number) => void;
  setPanelWidth: (ref: ScopedThreadRef, width: number) => void;
  setMaximized: (ref: ScopedThreadRef, maximized: boolean) => void;
  swapSplitPanes: (ref: ScopedThreadRef) => void;
  closeSplit: (ref: ScopedThreadRef) => void;
  activateSurfaceInPane: (
    ref: ScopedThreadRef,
    surfaceId: string,
    pane: "primary" | "secondary",
  ) => void;
  closeSurface: (ref: ScopedThreadRef, surfaceId: string) => void;
  closeOtherSurfaces: (ref: ScopedThreadRef, surfaceId: string) => void;
  closeSurfacesToRight: (ref: ScopedThreadRef, surfaceId: string) => void;
  closeAllSurfaces: (ref: ScopedThreadRef) => void;
  renameSurface: (ref: ScopedThreadRef, surfaceId: string, title: string) => void;
  /**
   * Moves a tab so it lands where `overSurfaceId` currently sits. Tab order is
   * the `surfaces` array order, which already persists, so dragging needs no
   * companion store.
   */
  reorderSurface: (ref: ScopedThreadRef, surfaceId: string, overSurfaceId: string) => void;
  reconcileBrowserSurfaces: (ref: ScopedThreadRef, tabIds: readonly string[]) => void;
  reconcileSimulatorSurfaces: (
    ref: ScopedThreadRef,
    simulators: ReadonlyArray<{ readonly tabId: string; readonly simulator: PreviewSimulatorMeta }>,
  ) => void;
  reconcileFileSurfaces: (ref: ScopedThreadRef, workspaceAvailable: boolean) => void;
  reconcileSideChatSurfaces: (
    ref: ScopedThreadRef,
    sideChats: ReadonlyArray<{ threadId: string; title: string }>,
    liveShellSequence: number | null,
  ) => void;
  show: (ref: ScopedThreadRef) => void;
  close: (ref: ScopedThreadRef) => void;
  closeEmptyOnFocus: (ref: ScopedThreadRef) => void;
  toggleVisibility: (ref: ScopedThreadRef) => void;
  toggle: (
    ref: ScopedThreadRef,
    kind: Exclude<RightPanelKind, "file" | "host-file" | "terminal" | "side-chat" | "artifact">,
  ) => void;
  removeThread: (ref: ScopedThreadRef) => void;
}

export const EMPTY_THREAD_STATE: ThreadRightPanelState = {
  isOpen: false,
  activeSurfaceId: null,
  surfaces: [],
};

export function resolveRightPanelThreadFocus(
  previousThreadKey: string | null,
  currentThreadKey: string | null,
): {
  readonly focusedThreadKey: string | null;
  readonly shouldCloseEmptyPanel: boolean;
} {
  return {
    focusedThreadKey: currentThreadKey,
    shouldCloseEmptyPanel: currentThreadKey !== null && currentThreadKey !== previousThreadKey,
  };
}
