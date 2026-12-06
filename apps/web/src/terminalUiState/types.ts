import type { ScopedThreadRef, TerminalLayoutGroup } from "@t3tools/contracts";

import type { ListDropPlacement, PaneDropZone } from "../terminalPaneLayout";
import {
  DEFAULT_THREAD_TERMINAL_HEIGHT,
  type ThreadMainSurface,
  type ThreadTerminalGroup,
} from "../types";

export interface ThreadTerminalUiState {
  mainSurface: ThreadMainSurface;
  /**
   * Opt-in tabbed single-pane chrome for terminal mode. Off by default so
   * the split/panel workspace stays the main surface.
   */
  terminalFullscreen: boolean;
  terminalHeight: number;
  /** Width of the group sidebar in pixels; clamped on normalization. */
  sidebarWidth: number;
  terminalIds: string[];
  activeTerminalId: string;
  terminalGroups: ThreadTerminalGroup[];
  activeTerminalGroupId: string;
}

// Keep the old storage key so existing drawer layout preferences migrate.
export const TERMINAL_UI_STATE_STORAGE_KEY = "t3code:terminal-state:v1";
export const TERMINAL_UI_STATE_STORAGE_VERSION = 7;

export interface PersistedTerminalUiStateStoreState {
  terminalUiStateByThreadKey?: Record<string, ThreadTerminalUiState>;
  terminalStateByThreadKey?: Record<string, ThreadTerminalUiState>;
  suppressedTerminalIdsByThreadKey?: Record<string, string[]>;
}

export const DEFAULT_TERMINAL_SIDEBAR_WIDTH = 144;
export const MIN_TERMINAL_SIDEBAR_WIDTH = 120;
export const MAX_TERMINAL_SIDEBAR_WIDTH = 480;

export const DEFAULT_THREAD_TERMINAL_UI_STATE: ThreadTerminalUiState = Object.freeze({
  mainSurface: "chat" as ThreadMainSurface,
  terminalFullscreen: false,
  terminalHeight: DEFAULT_THREAD_TERMINAL_HEIGHT,
  sidebarWidth: DEFAULT_TERMINAL_SIDEBAR_WIDTH,
  terminalIds: [],
  activeTerminalId: "",
  terminalGroups: [],
  activeTerminalGroupId: "",
});

export type TerminalSidebarPlacement =
  | { readonly type: "end" }
  | { readonly type: "before"; readonly terminalId: string }
  | { readonly type: "after"; readonly terminalId: string };

export type TerminalGroupListPlacement = {
  readonly type: ListDropPlacement;
  readonly groupId: string;
};

export interface TerminalUiStateStoreState {
  terminalUiStateByThreadKey: Record<string, ThreadTerminalUiState>;
  /**
   * Durable close intent. Closed ids stay hidden from stale metadata and are
   * retried after reconnect until the server inventory confirms removal.
   */
  suppressedTerminalIdsByThreadKey: Record<string, string[]>;
  /**
   * Ids this client just created that the server session list has not yet
   * confirmed. Reconcile keeps these as local extras; every other id missing
   * from the server list was closed elsewhere and is dropped. In-memory only:
   * after a reload the server list alone is authoritative.
   */
  pendingOpenTerminalIdsByThreadKey: Record<string, string[]>;
  setTerminalHeight: (threadRef: ScopedThreadRef, height: number) => void;
  splitTerminal: (threadRef: ScopedThreadRef, terminalId: string) => void;
  splitTerminalVertical: (threadRef: ScopedThreadRef, terminalId: string) => void;
  newTerminal: (threadRef: ScopedThreadRef, terminalId: string) => void;
  /** Merge every group of a thread into one split layout. */
  flattenTerminalGroups: (threadRef: ScopedThreadRef) => void;
  /** Open several terminals at once as a grid in a fresh layout. */
  launchTerminalGrid: (threadRef: ScopedThreadRef, terminalIds: ReadonlyArray<string>) => void;
  /** Dock the browser pane beside the active pane (or focus it when docked). */
  addBrowserPane: (threadRef: ScopedThreadRef, direction: "horizontal" | "vertical") => void;
  ensureTerminal: (
    threadRef: ScopedThreadRef,
    terminalId: string,
    options?: { active?: boolean },
  ) => void;
  setActiveTerminal: (threadRef: ScopedThreadRef, terminalId: string) => void;
  setMainSurface: (threadRef: ScopedThreadRef, surface: ThreadMainSurface) => void;
  setTerminalFullscreen: (threadRef: ScopedThreadRef, fullscreen: boolean) => void;
  /** Set a user-facing group name; an empty or whitespace name restores the positional default. */
  renameTerminalGroup: (threadRef: ScopedThreadRef, groupId: string, name: string) => void;
  setTerminalSidebarWidth: (threadRef: ScopedThreadRef, width: number) => void;
  /** Persist dragged fractions for the split node at `path` (child indices from the group's root). */
  setGroupSplitSizes: (
    threadRef: ScopedThreadRef,
    groupId: string,
    path: readonly number[],
    sizes: number[],
  ) => void;
  /** Drag-drop one pane onto another: center swaps, an edge splits the target pane on that side. */
  moveTerminalInGroup: (
    threadRef: ScopedThreadRef,
    groupId: string,
    terminalId: string,
    targetTerminalId: string,
    zone: PaneDropZone,
  ) => void;
  /** Sidebar list: reorder within a group or move a terminal into another group. */
  moveTerminalToGroup: (
    threadRef: ScopedThreadRef,
    terminalId: string,
    destinationGroupId: string,
    placement: TerminalSidebarPlacement,
  ) => void;
  /** Sidebar list: reorder groups relative to each other. */
  reorderTerminalGroups: (
    threadRef: ScopedThreadRef,
    groupId: string,
    placement: TerminalGroupListPlacement,
  ) => void;
  closeTerminal: (threadRef: ScopedThreadRef, terminalId: string) => void;
  /** Remove an optimistic pane when terminal.open fails, without suppressing that server id. */
  rejectPendingTerminalOpen: (threadRef: ScopedThreadRef, terminalId: string) => void;
  /** Adopt a server layout document, projected onto this client's terminal ids. */
  applyRemoteTerminalLayout: (
    threadRef: ScopedThreadRef,
    remoteGroups: ReadonlyArray<TerminalLayoutGroup>,
  ) => void;
  reconcileTerminalIds: (threadRef: ScopedThreadRef, nextIds: string[]) => void;
  clearTerminalUiState: (threadRef: ScopedThreadRef) => void;
  removeTerminalUiState: (threadRef: ScopedThreadRef) => void;
  removeOrphanedTerminalUiStates: (activeThreadKeys: Set<string>) => void;
}
