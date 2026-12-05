/**
 * Thread-scoped right-panel surface state.
 *
 * This is intentionally a shallow workspace model: it owns an ordered set of
 * surface descriptors and the active surface, while each feature continues to
 * own its durable resource state. Browser surfaces point at preview tab ids,
 * terminal surfaces point at terminal session ids, file surfaces point at
 * workspace paths, and diff/plan/files remain singleton surfaces.
 */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { PreviewSimulatorMeta, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";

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

type RightPanelSurfaceDescriptor =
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

const RIGHT_PANEL_STORAGE_KEY = "t3code:right-panel-state:v2";
const RIGHT_PANEL_STORAGE_VERSION = 13;

export type RightPanelSplitDirection = "horizontal" | "vertical";
export const DEFAULT_RIGHT_PANEL_SPLIT_RATIO = 0.5;
export const MIN_RIGHT_PANEL_SPLIT_RATIO = 0.2;
export const MAX_RIGHT_PANEL_SPLIT_RATIO = 0.8;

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

interface RightPanelStoreState {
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

const EMPTY_THREAD_STATE: ThreadRightPanelState = {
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

const singletonSurface = (
  kind: Exclude<
    RightPanelKind,
    "file" | "host-file" | "preview" | "simulator" | "terminal" | "side-chat" | "artifact"
  >,
): RightPanelSurface => {
  switch (kind) {
    case "diff":
      return { id: "diff", kind };
    case "files":
      return { id: "files", kind };
    case "code":
      return { id: "code", kind };
    case "plan":
      return { id: "plan", kind };
  }
};

const browserSurface = (tabId: string | null): RightPanelSurface =>
  tabId
    ? { id: `browser:${tabId}`, kind: "preview", resourceId: tabId }
    : { id: "browser:new", kind: "preview", resourceId: null };

const simulatorSurface = (
  target: { readonly tabId: string; readonly simulator: PreviewSimulatorMeta } | null,
): RightPanelSurface =>
  target
    ? {
        id: `simulator:${target.tabId}`,
        kind: "simulator",
        resourceId: target.tabId,
        simulator: target.simulator,
      }
    : { id: "simulator:new", kind: "simulator", resourceId: null };

const fileSurface = (
  relativePath: string,
  revealLine: number | null,
  revealRequestId: number,
): RightPanelSurface => ({
  id: `file:${relativePath}`,
  kind: "file",
  relativePath,
  revealLine,
  revealRequestId,
});

/**
 * One terminal surface per thread, holding every terminal as a tab.
 *
 * A surface per terminal made the right panel and the terminals view keep two
 * different lists — a terminal lived in one or the other, never both — and it
 * filled the surface bar with a tab per shell. The tab strip inside the surface
 * names them instead, exactly as the fullscreen terminals view does.
 */
export const THREAD_TERMINAL_SURFACE_ID = "terminal:thread" as const;

const terminalSurface = (terminalId: string): RightPanelSurface => ({
  id: THREAD_TERMINAL_SURFACE_ID,
  kind: "terminal",
  resourceId: terminalId,
  terminalIds: [terminalId],
  activeTerminalId: terminalId,
});

/**
 * Fold persisted per-terminal surfaces into the single shared one, keeping the
 * first one's position in the tab order so the panel does not visibly reshuffle
 * on the upgrade. Every terminal they listed survives as a tab.
 */
const collapseTerminalSurfaces = (surfaces: readonly RightPanelSurface[]): RightPanelSurface[] => {
  const terminals = surfaces.filter((surface) => surface.kind === "terminal");
  if (terminals.length <= 1) return [...surfaces];
  const merged = terminals.reduce<RightPanelSurface | null>((accumulator, surface) => {
    if (surface.kind !== "terminal") return accumulator;
    if (accumulator === null || accumulator.kind !== "terminal") return surface;
    return {
      ...accumulator,
      terminalIds: [...new Set([...accumulator.terminalIds, ...surface.terminalIds])],
    };
  }, null);
  let placed = false;
  return surfaces.flatMap((surface) => {
    if (surface.kind !== "terminal") return [surface];
    if (placed || merged === null) return [];
    placed = true;
    return [merged];
  });
};

type SideChatSurface = Extract<RightPanelSurface, { kind: "side-chat" }>;

const sideChatSurface = (
  threadId: string,
  title: string,
  forkSequence?: number,
): SideChatSurface => ({
  id: `side-chat:${threadId}`,
  kind: "side-chat",
  resourceId: threadId,
  title,
  ...(forkSequence === undefined ? {} : { forkSequence }),
});

const artifactSurface = (
  artifactId: string,
  revision: number,
  title: string,
): Extract<RightPanelSurface, { kind: "artifact" }> => ({
  id: `artifact:${artifactId}`,
  kind: "artifact",
  resourceId: artifactId,
  revision,
  title,
});

/**
 * Moves `surfaceId` to the index `overSurfaceId` occupies, shifting the tabs
 * in between. Returns the original array when either id is unknown or the move
 * is a no-op so callers can skip a store write.
 */
export function reorderSurfaces(
  surfaces: readonly RightPanelSurface[],
  surfaceId: string,
  overSurfaceId: string,
): readonly RightPanelSurface[] {
  const from = surfaces.findIndex((surface) => surface.id === surfaceId);
  const to = surfaces.findIndex((surface) => surface.id === overSurfaceId);
  if (from < 0 || to < 0 || from === to) return surfaces;
  const next = [...surfaces];
  const [moved] = next.splice(from, 1);
  if (!moved) return surfaces;
  next.splice(to, 0, moved);
  return next;
}

const upsertSurface = (
  current: ThreadRightPanelState,
  surface: RightPanelSurface,
  activate = true,
): ThreadRightPanelState => {
  const surfaces = current.surfaces.some((entry) => entry.id === surface.id)
    ? current.surfaces
    : [...current.surfaces, surface];
  if (!activate) {
    return { ...current, isOpen: true, surfaces };
  }
  if (current.secondarySurfaceId === surface.id && current.activeSurfaceId !== null) {
    return { ...current, isOpen: true, surfaces };
  }
  return {
    ...current,
    isOpen: true,
    surfaces,
    activeSurfaceId: surface.id,
  };
};

/**
 * Picks the most useful companion tab when splitting the right panel:
 * Browser pairs first with Diff/File/Files/Terminal; Code/Diff pairs first with
 * Browser so UI devs get live preview beside code in one keystroke.
 */
export function pickDefaultSplitCompanionId(
  surfaces: readonly RightPanelSurface[],
  activeSurfaceId: string | null,
): string | null {
  const others = surfaces.filter((surface) => surface.id !== activeSurfaceId);
  if (others.length === 0) return null;
  const active = surfaces.find((surface) => surface.id === activeSurfaceId) ?? null;
  const preferredKinds: ReadonlyArray<RightPanelKind> =
    active?.kind === "preview" || active?.kind === "simulator"
      ? [
          "code",
          "diff",
          "file",
          "files",
          "terminal",
          "preview",
          "simulator",
          "plan",
          "artifact",
          "side-chat",
        ]
      : active?.kind === "code" ||
          active?.kind === "diff" ||
          active?.kind === "file" ||
          active?.kind === "files"
        ? [
            "preview",
            "simulator",
            "terminal",
            "diff",
            "code",
            "file",
            "files",
            "plan",
            "artifact",
            "side-chat",
          ]
        : ["preview", "simulator", "code", "diff", "file", "files", "terminal"];
  for (const kind of preferredKinds) {
    const match = others.find((surface) => surface.kind === kind);
    if (match) return match.id;
  }
  return others[0]?.id ?? null;
}

function normalizeSplitState(state: ThreadRightPanelState): ThreadRightPanelState {
  const activeExists =
    state.activeSurfaceId !== null &&
    state.surfaces.some((surface) => surface.id === state.activeSurfaceId);
  const secondaryId =
    typeof state.secondarySurfaceId === "string" &&
    state.surfaces.some((surface) => surface.id === state.secondarySurfaceId)
      ? state.secondarySurfaceId
      : null;

  if (!activeExists && secondaryId !== null) {
    const {
      secondarySurfaceId: _removedSecondary,
      splitDirection: _removedDir,
      splitRatio: _removedRatio,
      ...rest
    } = state;
    return { ...rest, activeSurfaceId: secondaryId };
  }

  if (secondaryId === null || secondaryId === state.activeSurfaceId) {
    if (
      state.secondarySurfaceId === undefined &&
      state.splitDirection === undefined &&
      state.splitRatio === undefined
    ) {
      return state;
    }
    const {
      secondarySurfaceId: _removedSecondary,
      splitDirection: _removedDir,
      splitRatio: _removedRatio,
      ...rest
    } = state;
    return rest;
  }

  const direction: RightPanelSplitDirection =
    state.splitDirection === "vertical" ? "vertical" : "horizontal";
  const ratio = clampRightPanelSplitRatio(state.splitRatio);
  if (
    state.secondarySurfaceId === secondaryId &&
    state.splitDirection === direction &&
    state.splitRatio === ratio
  ) {
    return state;
  }
  return {
    ...state,
    secondarySurfaceId: secondaryId,
    splitDirection: direction,
    splitRatio: ratio,
  };
}

/**
 * Applies one change to a thread's panel. A panel whose last tab just went
 * away folds closed, whoever closed it and whatever kind of tab it was: an
 * empty column beside the chat serves nothing. A panel opened empty on
 * purpose (to pick a surface) stays open, since nothing closed.
 */
const updateThread = (
  byThreadKey: Record<string, ThreadRightPanelState>,
  threadKey: string,
  updater: (current: ThreadRightPanelState) => ThreadRightPanelState,
): Record<string, ThreadRightPanelState> => {
  const current = byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
  const updated = normalizeSplitState(updater(current));
  const next =
    updated.isOpen && current.surfaces.length > 0 && updated.surfaces.length === 0
      ? { ...updated, isOpen: false }
      : updated;
  if (
    !next.isOpen &&
    next.activeSurfaceId === null &&
    next.surfaces.length === 0 &&
    next.panelWidth === undefined
  ) {
    if (!(threadKey in byThreadKey)) return byThreadKey;
    const { [threadKey]: _removed, ...rest } = byThreadKey;
    return rest;
  }
  if (next === current) return byThreadKey;
  return { ...byThreadKey, [threadKey]: next };
};

/**
 * A visibility change made on purpose (a button, a shortcut). Opening a panel
 * with nothing in it is remembered for the session, so arriving at the chat
 * does not fold it straight back (see `closeEmptyOnFocus`).
 */
function openPanelState(
  state: Pick<RightPanelStoreState, "byThreadKey" | "openedEmptyThisSession">,
  threadKey: string,
  updater: (current: ThreadRightPanelState) => ThreadRightPanelState,
): Pick<RightPanelStoreState, "byThreadKey" | "openedEmptyThisSession"> {
  const before = state.byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
  const byThreadKey = updateThread(state.byThreadKey, threadKey, updater);
  const after = byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
  const openedEmpty = !before.isOpen && after.isOpen && after.surfaces.length === 0;
  return {
    byThreadKey,
    openedEmptyThisSession:
      openedEmpty && !state.openedEmptyThisSession[threadKey]
        ? { ...state.openedEmptyThisSession, [threadKey]: true }
        : state.openedEmptyThisSession,
  };
}

function normalizeRevealLine(line: number | undefined): number | null {
  if (line === undefined || !Number.isFinite(line)) return null;
  return Math.max(1, Math.trunc(line));
}

function withCustomSurfaceTitle(surface: RightPanelSurface, title: string): RightPanelSurface {
  // The shared Terminal surface hosts multiple shells inside its own tab strip,
  // so its right-panel tab stays force-named "Terminal".
  if (surface.kind === "terminal") {
    if (surface.customTitle === undefined) return surface;
    const { customTitle: _customTitle, ...defaultTitledSurface } = surface;
    return defaultTitledSurface as RightPanelSurface;
  }
  const trimmed = title.trim();
  // Side-chat titles are server-synced thread titles; never shadow them with a
  // device-local customTitle.
  if (surface.kind === "side-chat") {
    const nextTitle = trimmed.length > 0 ? trimmed : surface.title;
    if (surface.customTitle === undefined && nextTitle === surface.title) return surface;
    const { customTitle: _customTitle, ...syncedSurface } = surface;
    return { ...syncedSurface, title: nextTitle };
  }
  if (trimmed.length > 0) {
    return surface.customTitle === trimmed ? surface : { ...surface, customTitle: trimmed };
  }
  if (surface.customTitle === undefined) return surface;
  const { customTitle: _customTitle, ...defaultTitledSurface } = surface;
  return defaultTitledSurface as RightPanelSurface;
}

function normalizePersistedSurfaceCustomTitle(surface: RightPanelSurface): RightPanelSurface {
  if (surface.kind === "side-chat") {
    if (surface.customTitle === undefined) return surface;
    const { customTitle: _customTitle, ...syncedSurface } = surface;
    return syncedSurface;
  }
  return withCustomSurfaceTitle(
    surface,
    typeof surface.customTitle === "string" ? surface.customTitle : "",
  );
}

export function migratePersistedRightPanelState(persistedState: unknown): {
  byThreadKey: Record<string, ThreadRightPanelState>;
} {
  if (!persistedState || typeof persistedState !== "object") {
    return { byThreadKey: {} };
  }
  const byThreadKey =
    "byThreadKey" in persistedState &&
    persistedState.byThreadKey &&
    typeof persistedState.byThreadKey === "object"
      ? Object.fromEntries(
          Object.entries(persistedState.byThreadKey as Record<string, ThreadRightPanelState>).map(
            ([threadKey, threadState]) => {
              const validThreadState =
                threadState && typeof threadState === "object" ? threadState : null;
              const parsedSurfaces = Array.isArray(validThreadState?.surfaces)
                ? validThreadState.surfaces
                    .flatMap<RightPanelSurface>((surface) => {
                      if (surface.kind === "file") {
                        const revealLine =
                          typeof surface.revealLine === "number" &&
                          Number.isFinite(surface.revealLine)
                            ? Math.max(1, Math.trunc(surface.revealLine))
                            : null;
                        const revealRequestId =
                          typeof surface.revealRequestId === "number" &&
                          Number.isSafeInteger(surface.revealRequestId) &&
                          surface.revealRequestId >= 0
                            ? surface.revealRequestId
                            : 0;
                        return [{ ...surface, revealLine, revealRequestId }];
                      }
                      if (surface.kind === "host-file") {
                        if (
                          typeof surface.path !== "string" ||
                          surface.path.length === 0 ||
                          surface.id !== `host-file:${surface.path}` ||
                          typeof surface.sourceThreadId !== "string" ||
                          surface.sourceThreadId.length === 0
                        ) {
                          return [];
                        }
                        return [
                          {
                            ...surface,
                            sourceActivityId:
                              typeof surface.sourceActivityId === "string"
                                ? surface.sourceActivityId
                                : null,
                          },
                        ];
                      }
                      if (surface.kind === "side-chat") {
                        if (
                          !("resourceId" in surface) ||
                          typeof surface.resourceId !== "string" ||
                          surface.id !== `side-chat:${surface.resourceId}` ||
                          !("title" in surface) ||
                          typeof surface.title !== "string"
                        ) {
                          return [];
                        }
                        return [surface];
                      }
                      if (surface.kind === "artifact") {
                        if (
                          !("resourceId" in surface) ||
                          typeof surface.resourceId !== "string" ||
                          surface.resourceId.length === 0 ||
                          surface.id !== `artifact:${surface.resourceId}` ||
                          !("revision" in surface) ||
                          typeof surface.revision !== "number" ||
                          !Number.isSafeInteger(surface.revision) ||
                          surface.revision < 0 ||
                          !("title" in surface) ||
                          typeof surface.title !== "string" ||
                          surface.title.trim().length === 0
                        ) {
                          return [];
                        }
                        return [{ ...surface, title: surface.title.trim() }];
                      }
                      if (surface.kind === "simulator") {
                        if (surface.id === "simulator:new" && surface.resourceId === null) {
                          return [surface];
                        }
                        if (
                          typeof surface.resourceId !== "string" ||
                          surface.resourceId.length === 0 ||
                          surface.id !== `simulator:${surface.resourceId}` ||
                          !("simulator" in surface) ||
                          !surface.simulator ||
                          typeof surface.simulator !== "object" ||
                          (surface.simulator.platform !== "ios" &&
                            surface.simulator.platform !== "android") ||
                          typeof surface.simulator.deviceId !== "string" ||
                          surface.simulator.deviceId.trim().length === 0 ||
                          typeof surface.simulator.deviceName !== "string" ||
                          (surface.simulator.deviceKind !== "phone" &&
                            surface.simulator.deviceKind !== "tablet")
                        ) {
                          return [];
                        }
                        return [surface];
                      }
                      if (surface.kind !== "terminal") return [surface];
                      if (
                        !("resourceId" in surface) ||
                        typeof surface.resourceId !== "string" ||
                        // Releases before the shared terminal surface wrote one
                        // surface per terminal, keyed by its id.
                        (surface.id !== THREAD_TERMINAL_SURFACE_ID &&
                          surface.id !== `terminal:${surface.resourceId}`)
                      ) {
                        return [];
                      }
                      const terminalIds =
                        "terminalIds" in surface && Array.isArray(surface.terminalIds)
                          ? [
                              ...new Set(
                                surface.terminalIds.filter(
                                  (terminalId): terminalId is string =>
                                    typeof terminalId === "string",
                                ),
                              ),
                            ]
                          : [surface.resourceId];
                      const activeTerminalId =
                        "activeTerminalId" in surface &&
                        typeof surface.activeTerminalId === "string" &&
                        terminalIds.includes(surface.activeTerminalId)
                          ? surface.activeTerminalId
                          : (terminalIds[0] ?? surface.resourceId);
                      return [
                        {
                          ...surface,
                          id: THREAD_TERMINAL_SURFACE_ID,
                          terminalIds: terminalIds.length > 0 ? terminalIds : [surface.resourceId],
                          activeTerminalId,
                        },
                      ];
                    })
                    .map(normalizePersistedSurfaceCustomTitle)
                : [];
              const surfaces = collapseTerminalSurfaces(parsedSurfaces);
              // A terminal that was the active tab keeps the selection across
              // the id change; matching on the stored id alone would silently
              // deselect it, because every terminal surface is now one id.
              const persistedActiveSurfaceId =
                typeof validThreadState?.activeSurfaceId === "string" &&
                validThreadState.activeSurfaceId.startsWith("terminal:")
                  ? THREAD_TERMINAL_SURFACE_ID
                  : (validThreadState?.activeSurfaceId ?? null);
              const activeSurfaceId = surfaces.some(
                (surface) => surface.id === persistedActiveSurfaceId,
              )
                ? persistedActiveSurfaceId
                : null;
              const isNarrowMobileViewport =
                typeof window !== "undefined" &&
                typeof window.matchMedia === "function" &&
                window.matchMedia("(max-width: 767px)").matches;
              const isOpen = isNarrowMobileViewport
                ? false
                : typeof validThreadState?.isOpen === "boolean"
                  ? validThreadState.isOpen
                  : activeSurfaceId !== null;
              const persistedSecondarySurfaceId =
                typeof validThreadState?.secondarySurfaceId === "string" &&
                validThreadState.secondarySurfaceId.startsWith("terminal:")
                  ? THREAD_TERMINAL_SURFACE_ID
                  : (validThreadState?.secondarySurfaceId ?? null);
              const persistedPanelWidth = normalizeRightPanelWidth(validThreadState?.panelWidth);
              const baseState: ThreadRightPanelState = {
                isOpen,
                surfaces,
                activeSurfaceId,
                ...(persistedPanelWidth !== undefined ? { panelWidth: persistedPanelWidth } : {}),
                ...(validThreadState?.maximized === true && isOpen ? { maximized: true } : {}),
                ...(persistedSecondarySurfaceId
                  ? {
                      secondarySurfaceId: persistedSecondarySurfaceId,
                      splitDirection:
                        validThreadState?.splitDirection === "vertical"
                          ? ("vertical" as const)
                          : ("horizontal" as const),
                      splitRatio: clampRightPanelSplitRatio(validThreadState?.splitRatio),
                    }
                  : {}),
              };
              return [threadKey, normalizeSplitState(baseState)];
            },
          ),
        )
      : {};
  return { byThreadKey };
}

export const useRightPanelStore = create<RightPanelStoreState>()(
  persist(
    (set) => ({
      byThreadKey: {},
      openedEmptyThisSession: {},
      open: (ref, kind) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            if (kind === "preview") {
              const existing = current.surfaces.find((surface) => surface.kind === "preview");
              return upsertSurface(current, existing ?? browserSurface(null));
            }
            if (kind === "simulator") {
              const existing = current.surfaces.find((surface) => surface.kind === "simulator");
              return upsertSurface(current, existing ?? simulatorSurface(null));
            }
            return upsertSurface(current, singletonSurface(kind));
          }),
        })),
      setOpen: (ref, open) =>
        set((state) =>
          openPanelState(state, scopedThreadKey(ref), (current) =>
            current.isOpen === open ? current : { ...current, isOpen: open },
          ),
        ),
      openBrowser: (ref, tabId) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const surface = browserSurface(tabId);
            const withoutPlaceholder = tabId
              ? current.surfaces.filter((entry) => entry.id !== "browser:new")
              : current.surfaces;
            const migratedSecondary =
              tabId && current.secondarySurfaceId === "browser:new"
                ? surface.id
                : current.secondarySurfaceId;
            return upsertSurface(
              {
                ...current,
                surfaces: withoutPlaceholder,
                ...(migratedSecondary !== undefined
                  ? { secondarySurfaceId: migratedSecondary }
                  : {}),
              },
              surface,
            );
          }),
        })),
      openBrowserInSplit: (ref, tabId, direction) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const surface = browserSurface(tabId);
            const withoutPlaceholder = tabId
              ? current.surfaces.filter((entry) => entry.id !== "browser:new")
              : current.surfaces;
            const surfaces = withoutPlaceholder.some((entry) => entry.id === surface.id)
              ? withoutPlaceholder
              : [...withoutPlaceholder, surface];
            if (current.activeSurfaceId === null || current.activeSurfaceId === surface.id) {
              return { ...current, isOpen: true, surfaces, activeSurfaceId: surface.id };
            }
            return {
              ...current,
              isOpen: true,
              surfaces,
              secondarySurfaceId: surface.id,
              splitDirection: direction ?? current.splitDirection ?? "horizontal",
              splitRatio: clampRightPanelSplitRatio(current.splitRatio),
            };
          }),
        })),
      openSimulator: (ref, target, options) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const surface = simulatorSurface(target);
            const replaceId = options?.replaceSurfaceId ?? (target ? "simulator:new" : undefined);
            const alreadyExists = current.surfaces.some((entry) => entry.id === surface.id);
            let surfaces: RightPanelSurface[];
            if (replaceId && replaceId !== surface.id) {
              const replaceIndex = current.surfaces.findIndex((entry) => entry.id === replaceId);
              if (replaceIndex >= 0 && !alreadyExists) {
                surfaces = current.surfaces.map((entry, idx) =>
                  idx === replaceIndex ? surface : entry,
                );
              } else {
                const filtered = current.surfaces.filter((entry) => entry.id !== replaceId);
                surfaces = filtered.some((entry) => entry.id === surface.id)
                  ? filtered
                  : [...filtered, surface];
              }
            } else {
              surfaces = alreadyExists ? current.surfaces : [...current.surfaces, surface];
            }
            const migratedSecondary =
              replaceId && current.secondarySurfaceId === replaceId
                ? surface.id
                : current.secondarySurfaceId;
            const migratedActive =
              replaceId && current.activeSurfaceId === replaceId
                ? surface.id
                : current.activeSurfaceId;
            if (migratedSecondary === surface.id && migratedActive !== null) {
              return {
                ...current,
                isOpen: true,
                surfaces,
                activeSurfaceId: migratedActive,
                secondarySurfaceId: migratedSecondary,
              };
            }
            return {
              ...current,
              isOpen: true,
              surfaces,
              activeSurfaceId: surface.id,
              ...(migratedSecondary !== undefined ? { secondarySurfaceId: migratedSecondary } : {}),
            };
          }),
        })),
      openSimulatorInSplit: (ref, target, direction) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const surface = simulatorSurface(target);
            const withoutPlaceholder = target
              ? current.surfaces.filter((entry) => entry.id !== "simulator:new")
              : current.surfaces;
            const surfaces = withoutPlaceholder.some((entry) => entry.id === surface.id)
              ? withoutPlaceholder
              : [...withoutPlaceholder, surface];
            if (current.activeSurfaceId === null || current.activeSurfaceId === surface.id) {
              return { ...current, isOpen: true, surfaces, activeSurfaceId: surface.id };
            }
            return {
              ...current,
              isOpen: true,
              surfaces,
              secondarySurfaceId: surface.id,
              splitDirection: direction ?? current.splitDirection ?? "horizontal",
              splitRatio: clampRightPanelSplitRatio(current.splitRatio),
            };
          }),
        })),
      resetSimulatorToPicker: (ref, surfaceId) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const index = current.surfaces.findIndex(
              (entry) => entry.id === surfaceId && entry.kind === "simulator",
            );
            if (index < 0) return current;
            const picker = simulatorSurface(null);
            const alreadyHasPicker = current.surfaces.some((entry) => entry.id === picker.id);
            const surfaces = alreadyHasPicker
              ? current.surfaces.filter((entry) => entry.id !== surfaceId)
              : current.surfaces.map((entry, idx) => (idx === index ? picker : entry));
            const activeSurfaceId =
              current.activeSurfaceId === surfaceId ? picker.id : current.activeSurfaceId;
            const secondarySurfaceId =
              current.secondarySurfaceId === surfaceId ? picker.id : current.secondarySurfaceId;
            return {
              ...current,
              isOpen: true,
              surfaces,
              activeSurfaceId,
              ...(secondarySurfaceId !== undefined ? { secondarySurfaceId } : {}),
            };
          }),
        })),
      openFile: (ref, relativePath, line) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const withoutStandaloneExplorer = current.surfaces.filter(
              (surface) => surface.kind !== "files",
            );
            const surfaceId = `file:${relativePath}` as const;
            const existing = withoutStandaloneExplorer.find(
              (surface): surface is Extract<RightPanelSurface, { kind: "file" }> =>
                surface.id === surfaceId && surface.kind === "file",
            );
            const nextSurface = fileSurface(
              relativePath,
              normalizeRevealLine(line),
              (existing?.revealRequestId ?? 0) + 1,
            );
            const surface = existing?.customTitle
              ? { ...nextSurface, customTitle: existing.customTitle }
              : nextSurface;
            const replaceSecondaryExplorer =
              current.secondarySurfaceId === "files" &&
              current.activeSurfaceId !== null &&
              current.activeSurfaceId !== surface.id;
            const keepInSecondary =
              (current.secondarySurfaceId === surface.id || replaceSecondaryExplorer) &&
              current.activeSurfaceId !== null;
            return {
              ...current,
              isOpen: true,
              activeSurfaceId: keepInSecondary ? current.activeSurfaceId : surface.id,
              ...(replaceSecondaryExplorer ? { secondarySurfaceId: surface.id } : {}),
              surfaces: existing
                ? withoutStandaloneExplorer.map((entry) =>
                    entry.id === surface.id ? surface : entry,
                  )
                : [...withoutStandaloneExplorer, surface],
            };
          }),
        })),
      openHostFile: (ref, path, source) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const surfaceId = `host-file:${path}` as const;
            const existing = current.surfaces.find((surface) => surface.id === surfaceId);
            const surface: RightPanelSurface = {
              id: surfaceId,
              kind: "host-file",
              path,
              sourceThreadId: source.threadId,
              sourceActivityId: source.activityId ?? null,
              ...(existing?.customTitle ? { customTitle: existing.customTitle } : {}),
            };
            const keepInSecondary =
              current.secondarySurfaceId === surfaceId && current.activeSurfaceId !== null;
            return {
              ...current,
              isOpen: true,
              activeSurfaceId: keepInSecondary ? current.activeSurfaceId : surfaceId,
              surfaces: existing
                ? current.surfaces.map((entry) => (entry.id === surfaceId ? surface : entry))
                : [...current.surfaces, surface],
            };
          }),
        })),
      retargetFile: (ref, fromRelativePath, toRelativePath) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const fromId = `file:${fromRelativePath}` as const;
            const toId = `file:${toRelativePath}` as const;
            const from = current.surfaces.find(
              (surface): surface is Extract<RightPanelSurface, { kind: "file" }> =>
                surface.id === fromId && surface.kind === "file",
            );
            if (!from || fromId === toId) return current;
            const wasActive = current.activeSurfaceId === fromId;
            const wasSecondary = current.secondarySurfaceId === fromId;
            // The target already has a tab: drop the dead one and show that.
            if (current.surfaces.some((surface) => surface.id === toId)) {
              return {
                ...current,
                surfaces: current.surfaces.filter((surface) => surface.id !== fromId),
                activeSurfaceId: wasActive ? toId : current.activeSurfaceId,
                ...(wasSecondary ? { secondarySurfaceId: toId } : {}),
              };
            }
            const next = fileSurface(toRelativePath, from.revealLine, from.revealRequestId);
            const surface = from.customTitle ? { ...next, customTitle: from.customTitle } : next;
            return {
              ...current,
              surfaces: current.surfaces.map((entry) => (entry.id === fromId ? surface : entry)),
              activeSurfaceId: wasActive ? toId : current.activeSurfaceId,
              ...(wasSecondary ? { secondarySurfaceId: toId } : {}),
            };
          }),
        })),
      // Opening a terminal focuses its tab on the one shared surface rather than
      // adding another surface. `upsertSurface` alone would no-op once the
      // surface exists, leaving the newly opened terminal unselected.
      openTerminal: (ref, terminalId) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const existing = current.surfaces.find(
              (entry) => entry.id === THREAD_TERMINAL_SURFACE_ID,
            );
            if (!existing || existing.kind !== "terminal") {
              return upsertSurface(current, terminalSurface(terminalId));
            }
            const keepInSecondary =
              current.secondarySurfaceId === THREAD_TERMINAL_SURFACE_ID &&
              current.activeSurfaceId !== null;
            return {
              ...current,
              isOpen: true,
              activeSurfaceId: keepInSecondary
                ? current.activeSurfaceId
                : THREAD_TERMINAL_SURFACE_ID,
              surfaces: current.surfaces.map((entry) =>
                entry.id === THREAD_TERMINAL_SURFACE_ID && entry.kind === "terminal"
                  ? {
                      ...entry,
                      resourceId: terminalId,
                      terminalIds: entry.terminalIds.includes(terminalId)
                        ? entry.terminalIds
                        : [...entry.terminalIds, terminalId],
                      activeTerminalId: terminalId,
                    }
                  : entry,
              ),
            };
          }),
        })),
      openSideChat: (ref, sideChatThreadId, title, forkSequence) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) =>
            upsertSurface(current, sideChatSurface(sideChatThreadId, title, forkSequence)),
          ),
        })),
      openArtifact: (ref, artifactId, revision, title) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const surface = artifactSurface(artifactId, revision, title);
            const existing = current.surfaces.find((entry) => entry.id === surface.id);
            if (!existing || existing.kind !== "artifact") return upsertSurface(current, surface);
            const keepInSecondary =
              current.secondarySurfaceId === existing.id && current.activeSurfaceId !== null;
            return {
              ...current,
              isOpen: true,
              activeSurfaceId: keepInSecondary ? current.activeSurfaceId : existing.id,
              surfaces: current.surfaces.map((entry) =>
                entry.id === existing.id
                  ? {
                      ...existing,
                      title,
                      revision: Math.max(existing.revision, revision),
                    }
                  : entry,
              ),
            };
          }),
        })),
      updateArtifactRevision: (ref, artifactId, revision, title) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const targetId = `artifact:${artifactId}`;
            const keepInSecondary =
              current.secondarySurfaceId === targetId && current.activeSurfaceId !== null;
            return {
              ...current,
              isOpen: true,
              activeSurfaceId: keepInSecondary ? current.activeSurfaceId : targetId,
              surfaces: current.surfaces.some(
                (entry) => entry.kind === "artifact" && entry.resourceId === artifactId,
              )
                ? current.surfaces.map((entry) =>
                    entry.kind === "artifact" && entry.resourceId === artifactId
                      ? { ...entry, revision, title }
                      : entry,
                  )
                : [...current.surfaces, artifactSurface(artifactId, revision, title)],
            };
          }),
        })),
      activateTerminal: (ref, surfaceId, terminalId) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => ({
            ...current,
            activeSurfaceId:
              current.secondarySurfaceId === surfaceId && current.activeSurfaceId !== null
                ? current.activeSurfaceId
                : surfaceId,
            surfaces: current.surfaces.map((surface) =>
              // Membership is not required: the tab list comes from the
              // thread's live terminals, so a terminal opened in the terminals
              // view is selectable here before this surface has recorded it.
              surface.id === surfaceId && surface.kind === "terminal"
                ? {
                    ...surface,
                    activeTerminalId: terminalId,
                    terminalIds: surface.terminalIds.includes(terminalId)
                      ? surface.terminalIds
                      : [...surface.terminalIds, terminalId],
                  }
                : surface,
            ),
          })),
        })),
      closeTerminal: (ref, surfaceId, terminalId) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const surface = current.surfaces.find(
              (entry) => entry.id === surfaceId && entry.kind === "terminal",
            );
            if (!surface || surface.kind !== "terminal") return current;
            const terminalIds = surface.terminalIds.filter((id) => id !== terminalId);
            if (terminalIds.length === 0) {
              const index = current.surfaces.findIndex((entry) => entry.id === surfaceId);
              const surfaces = current.surfaces.filter((entry) => entry.id !== surfaceId);
              if (
                current.activeSurfaceId === surfaceId &&
                current.secondarySurfaceId &&
                surfaces.some((entry) => entry.id === current.secondarySurfaceId)
              ) {
                return {
                  ...current,
                  isOpen: current.isOpen,
                  surfaces,
                  activeSurfaceId: current.secondarySurfaceId,
                  secondarySurfaceId: null,
                };
              }
              const fallback = surfaces[Math.min(index, surfaces.length - 1)] ?? null;
              return {
                ...current,
                isOpen: current.isOpen,
                surfaces,
                activeSurfaceId:
                  current.activeSurfaceId === surfaceId
                    ? (fallback?.id ?? null)
                    : current.activeSurfaceId,
              };
            }
            return {
              ...current,
              surfaces: current.surfaces.map((entry) =>
                entry.id === surfaceId && entry.kind === "terminal"
                  ? {
                      ...entry,
                      terminalIds,
                      activeTerminalId:
                        entry.activeTerminalId === terminalId
                          ? (terminalIds.at(-1) ?? terminalIds[0]!)
                          : entry.activeTerminalId,
                    }
                  : entry,
              ),
            };
          }),
        })),
      activateSurface: (ref, surfaceId) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            if (!current.surfaces.some((surface) => surface.id === surfaceId)) return current;
            // Clicking the tab already docked in the secondary pane swaps the
            // two panes instead of collapsing the split.
            if (current.secondarySurfaceId === surfaceId && current.activeSurfaceId !== null) {
              return {
                ...current,
                isOpen: true,
                activeSurfaceId: surfaceId,
                secondarySurfaceId: current.activeSurfaceId,
              };
            }
            return { ...current, isOpen: true, activeSurfaceId: surfaceId };
          }),
        })),
      openInSplit: (ref, surfaceId, direction) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            if (!current.surfaces.some((surface) => surface.id === surfaceId)) return current;
            if (current.activeSurfaceId === null) {
              return { ...current, isOpen: true, activeSurfaceId: surfaceId };
            }
            if (current.activeSurfaceId === surfaceId) {
              const companion = pickDefaultSplitCompanionId(current.surfaces, surfaceId);
              if (!companion) return { ...current, isOpen: true };
              return {
                ...current,
                isOpen: true,
                secondarySurfaceId: companion,
                splitDirection: direction ?? current.splitDirection ?? "horizontal",
                splitRatio: clampRightPanelSplitRatio(current.splitRatio),
              };
            }
            return {
              ...current,
              isOpen: true,
              secondarySurfaceId: surfaceId,
              splitDirection: direction ?? current.splitDirection ?? "horizontal",
              splitRatio: clampRightPanelSplitRatio(current.splitRatio),
            };
          }),
        })),
      toggleSplit: (ref, direction) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            if (current.secondarySurfaceId) {
              if (direction && direction !== (current.splitDirection ?? "horizontal")) {
                return { ...current, isOpen: true, splitDirection: direction };
              }
              return { ...current, secondarySurfaceId: null };
            }
            const companion = pickDefaultSplitCompanionId(
              current.surfaces,
              current.activeSurfaceId,
            );
            if (!companion) return current;
            return {
              ...current,
              isOpen: true,
              secondarySurfaceId: companion,
              splitDirection: direction ?? current.splitDirection ?? "horizontal",
              splitRatio: clampRightPanelSplitRatio(current.splitRatio),
            };
          }),
        })),
      setSplitDirection: (ref, direction) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) =>
            current.secondarySurfaceId ? { ...current, splitDirection: direction } : current,
          ),
        })),
      setSplitRatio: (ref, ratio) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) =>
            current.secondarySurfaceId
              ? { ...current, splitRatio: clampRightPanelSplitRatio(ratio) }
              : current,
          ),
        })),
      setMaximized: (ref, maximized) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            if ((current.maximized === true) === maximized) return current;
            if (maximized) return { ...current, maximized: true };
            const { maximized: _cleared, ...rest } = current;
            return rest;
          }),
        })),
      setPanelWidth: (ref, width) =>
        set((state) => {
          const normalized = normalizeRightPanelWidth(width);
          if (normalized === undefined) return state;
          return {
            byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) =>
              current.panelWidth === normalized ? current : { ...current, panelWidth: normalized },
            ),
          };
        }),
      swapSplitPanes: (ref) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            if (!current.activeSurfaceId || !current.secondarySurfaceId) return current;
            return {
              ...current,
              activeSurfaceId: current.secondarySurfaceId,
              secondarySurfaceId: current.activeSurfaceId,
            };
          }),
        })),
      closeSplit: (ref) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) =>
            current.secondarySurfaceId ? { ...current, secondarySurfaceId: null } : current,
          ),
        })),
      activateSurfaceInPane: (ref, surfaceId, pane) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            if (!current.surfaces.some((surface) => surface.id === surfaceId)) return current;
            if (pane === "primary") {
              if (current.secondarySurfaceId === surfaceId && current.activeSurfaceId !== null) {
                return {
                  ...current,
                  isOpen: true,
                  activeSurfaceId: surfaceId,
                  secondarySurfaceId: current.activeSurfaceId,
                };
              }
              return { ...current, isOpen: true, activeSurfaceId: surfaceId };
            }
            if (current.activeSurfaceId === surfaceId) {
              if (current.secondarySurfaceId) {
                return {
                  ...current,
                  isOpen: true,
                  activeSurfaceId: current.secondarySurfaceId,
                  secondarySurfaceId: surfaceId,
                };
              }
              return current;
            }
            return {
              ...current,
              isOpen: true,
              secondarySurfaceId: surfaceId,
              splitDirection: current.splitDirection ?? "horizontal",
              splitRatio: clampRightPanelSplitRatio(current.splitRatio),
            };
          }),
        })),
      closeSurface: (ref, surfaceId) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const index = current.surfaces.findIndex((surface) => surface.id === surfaceId);
            if (index < 0) return current;
            const surfaces = current.surfaces.filter((surface) => surface.id !== surfaceId);
            if (current.activeSurfaceId !== surfaceId) {
              return { ...current, isOpen: current.isOpen, surfaces };
            }
            // When closing the primary half of a split, promote the still-visible
            // secondary surface instead of jumping to a hidden neighbor.
            if (
              current.secondarySurfaceId &&
              surfaces.some((surface) => surface.id === current.secondarySurfaceId)
            ) {
              return {
                ...current,
                isOpen: current.isOpen,
                surfaces,
                activeSurfaceId: current.secondarySurfaceId,
                secondarySurfaceId: null,
              };
            }
            const fallback = surfaces[Math.min(index, surfaces.length - 1)] ?? null;
            return {
              ...current,
              isOpen: current.isOpen,
              surfaces,
              activeSurfaceId: fallback?.id ?? null,
            };
          }),
        })),
      closeOtherSurfaces: (ref, surfaceId) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const surface = current.surfaces.find((entry) => entry.id === surfaceId);
            if (!surface || current.surfaces.length === 1) return current;
            return {
              ...current,
              isOpen: true,
              surfaces: [surface],
              activeSurfaceId: surface.id,
            };
          }),
        })),
      closeSurfacesToRight: (ref, surfaceId) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const index = current.surfaces.findIndex((surface) => surface.id === surfaceId);
            if (index < 0 || index === current.surfaces.length - 1) return current;
            const surfaces = current.surfaces.slice(0, index + 1);
            const activeStillExists = surfaces.some(
              (surface) => surface.id === current.activeSurfaceId,
            );
            return {
              ...current,
              surfaces,
              activeSurfaceId: activeStillExists ? current.activeSurfaceId : surfaceId,
            };
          }),
        })),
      closeAllSurfaces: (ref) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) =>
            // The panel folds closed with its last tab (see updateThread).
            current.surfaces.length === 0
              ? current
              : { ...current, surfaces: [], activeSurfaceId: null },
          ),
        })),
      renameSurface: (ref, surfaceId, title) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const surfaceIndex = current.surfaces.findIndex((surface) => surface.id === surfaceId);
            if (surfaceIndex < 0) return current;
            const surface = current.surfaces[surfaceIndex];
            if (!surface) return current;
            const renamedSurface = withCustomSurfaceTitle(surface, title);
            if (renamedSurface === surface) return current;
            const surfaces = [...current.surfaces];
            surfaces[surfaceIndex] = renamedSurface;
            return { ...current, surfaces };
          }),
        })),
      reorderSurface: (ref, surfaceId, overSurfaceId) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const surfaces = reorderSurfaces(current.surfaces, surfaceId, overSurfaceId);
            return surfaces === current.surfaces
              ? current
              : { ...current, surfaces: [...surfaces] };
          }),
        })),
      reconcileBrowserSurfaces: (ref, tabIds) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            // Never duplicate a session already owned by a Simulator surface,
            // even when talking to an older server without `snapshot.simulator`.
            const simulatorOwnedTabIds = new Set(
              current.surfaces
                .filter(
                  (
                    surface,
                  ): surface is Extract<
                    RightPanelSurface,
                    { kind: "simulator"; resourceId: string }
                  > => surface.kind === "simulator" && surface.resourceId !== null,
                )
                .map((surface) => surface.resourceId),
            );
            const browserOnlyTabIds = tabIds.filter((tabId) => !simulatorOwnedTabIds.has(tabId));
            const validIds = new Set(browserOnlyTabIds.map((tabId) => `browser:${tabId}`));
            const existingLiveIds = new Set(
              current.surfaces
                .filter(
                  (surface): surface is Extract<RightPanelSurface, { kind: "preview" }> =>
                    surface.kind === "preview" &&
                    surface.id !== "browser:new" &&
                    validIds.has(surface.id),
                )
                .map((surface) => surface.id),
            );
            const added = browserOnlyTabIds
              .filter((tabId) => !existingLiveIds.has(`browser:${tabId}`))
              .map((tabId) => browserSurface(tabId));
            let nextAddedIndex = 0;
            let replacedBlankBrowser: RightPanelSurface | undefined;
            const surfaces: RightPanelSurface[] = [];
            for (const surface of current.surfaces) {
              if (surface.kind !== "preview") {
                surfaces.push(surface);
                continue;
              }
              if (surface.id === "browser:new") {
                if (browserOnlyTabIds.length === 0) {
                  // Keep a deliberately opened blank Browser surface until the
                  // server supplies its real tab. An empty list must not cancel
                  // that pending open and return to the surface chooser.
                  surfaces.push(surface);
                } else if (nextAddedIndex < added.length) {
                  replacedBlankBrowser = added[nextAddedIndex]!;
                  surfaces.push(replacedBlankBrowser);
                  nextAddedIndex += 1;
                }
                continue;
              }
              if (validIds.has(surface.id)) {
                surfaces.push(surface);
              }
            }
            for (let i = nextAddedIndex; i < added.length; i += 1) {
              surfaces.push(added[i]!);
            }
            const fallbackBrowser =
              replacedBlankBrowser ?? surfaces.find((surface) => surface.kind === "preview");
            const migratedActiveId =
              current.activeSurfaceId === "browser:new" && fallbackBrowser
                ? fallbackBrowser.id
                : current.activeSurfaceId;
            const rawMigratedSecondaryId =
              current.secondarySurfaceId === "browser:new" && fallbackBrowser
                ? fallbackBrowser.id
                : current.secondarySurfaceId;
            const secondaryStillExists =
              typeof rawMigratedSecondaryId === "string" &&
              rawMigratedSecondaryId !== migratedActiveId &&
              surfaces.some((surface) => surface.id === rawMigratedSecondaryId);
            const activeStillExists =
              migratedActiveId !== null &&
              surfaces.some((surface) => surface.id === migratedActiveId);
            const nextActiveSurfaceId =
              !activeStillExists && secondaryStillExists
                ? rawMigratedSecondaryId
                : activeStillExists
                  ? migratedActiveId
                  : (fallbackBrowser?.id ?? surfaces[0]?.id ?? null);
            const nextSecondarySurfaceId =
              !activeStillExists && secondaryStillExists
                ? null
                : secondaryStillExists
                  ? rawMigratedSecondaryId
                  : current.secondarySurfaceId !== undefined
                    ? null
                    : undefined;
            if (
              surfaces.length === current.surfaces.length &&
              surfaces.every((surface, index) => surface === current.surfaces[index]) &&
              nextActiveSurfaceId === current.activeSurfaceId &&
              nextSecondarySurfaceId === current.secondarySurfaceId
            ) {
              return current;
            }
            return {
              ...current,
              surfaces,
              activeSurfaceId: nextActiveSurfaceId,
              ...(nextSecondarySurfaceId !== undefined
                ? { secondarySurfaceId: nextSecondarySurfaceId }
                : {}),
            };
          }),
        })),
      reconcileSimulatorSurfaces: (ref, simulators) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const byId = new Map(
              simulators.map((entry) => [`simulator:${entry.tabId}`, entry] as const),
            );
            const existingLiveIds = new Set(
              current.surfaces
                .filter(
                  (
                    surface,
                  ): surface is Extract<
                    RightPanelSurface,
                    { kind: "simulator"; resourceId: string }
                  > =>
                    surface.kind === "simulator" &&
                    surface.resourceId !== null &&
                    byId.has(surface.id),
                )
                .map((surface) => surface.id),
            );
            const added = simulators
              .filter((entry) => !existingLiveIds.has(`simulator:${entry.tabId}`))
              .map((entry) => simulatorSurface(entry));
            let nextAddedIndex = 0;
            let replacedBlankPicker: RightPanelSurface | undefined;
            const surfaces: RightPanelSurface[] = [];
            for (const surface of current.surfaces) {
              if (surface.kind !== "simulator") {
                surfaces.push(surface);
                continue;
              }
              if (surface.resourceId === null) {
                if (nextAddedIndex < added.length) {
                  replacedBlankPicker = added[nextAddedIndex]!;
                  surfaces.push(replacedBlankPicker);
                  nextAddedIndex += 1;
                } else {
                  // Preserve an explicitly opened Simulator picker (from "+ ->
                  // Simulator", "Split -> Simulator", "Switch", or "Shut down")
                  // even while other simulator tabs are already running.
                  surfaces.push(surface);
                }
                continue;
              }
              const live = byId.get(surface.id);
              if (!live) continue;
              const sameMeta =
                surface.simulator.platform === live.simulator.platform &&
                surface.simulator.deviceId === live.simulator.deviceId &&
                surface.simulator.deviceName === live.simulator.deviceName &&
                surface.simulator.deviceKind === live.simulator.deviceKind;
              surfaces.push(sameMeta ? surface : { ...surface, simulator: live.simulator });
            }
            for (let i = nextAddedIndex; i < added.length; i += 1) {
              surfaces.push(added[i]!);
            }
            const fallbackSimulator =
              replacedBlankPicker ?? surfaces.find((surface) => surface.kind === "simulator");
            const migratedActiveId =
              current.activeSurfaceId === "simulator:new" && replacedBlankPicker
                ? replacedBlankPicker.id
                : current.activeSurfaceId;
            const rawMigratedSecondaryId =
              current.secondarySurfaceId === "simulator:new" && replacedBlankPicker
                ? replacedBlankPicker.id
                : current.secondarySurfaceId;
            const secondaryStillExists =
              typeof rawMigratedSecondaryId === "string" &&
              rawMigratedSecondaryId !== migratedActiveId &&
              surfaces.some((surface) => surface.id === rawMigratedSecondaryId);
            const activeStillExists =
              migratedActiveId !== null &&
              surfaces.some((surface) => surface.id === migratedActiveId);
            const nextActiveSurfaceId =
              !activeStillExists && secondaryStillExists
                ? rawMigratedSecondaryId
                : activeStillExists
                  ? migratedActiveId
                  : (fallbackSimulator?.id ?? surfaces[0]?.id ?? null);
            const nextSecondarySurfaceId =
              !activeStillExists && secondaryStillExists
                ? null
                : secondaryStillExists
                  ? rawMigratedSecondaryId
                  : current.secondarySurfaceId !== undefined
                    ? null
                    : undefined;
            if (
              surfaces.length === current.surfaces.length &&
              surfaces.every((surface, index) => surface === current.surfaces[index]) &&
              nextActiveSurfaceId === current.activeSurfaceId &&
              nextSecondarySurfaceId === current.secondarySurfaceId
            ) {
              return current;
            }
            return {
              ...current,
              surfaces,
              activeSurfaceId: nextActiveSurfaceId,
              ...(nextSecondarySurfaceId !== undefined
                ? { secondarySurfaceId: nextSecondarySurfaceId }
                : {}),
            };
          }),
        })),
      reconcileFileSurfaces: (ref, workspaceAvailable) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            if (workspaceAvailable) return current;
            const surfaces = current.surfaces.filter(
              (surface) =>
                surface.kind !== "files" && surface.kind !== "file" && surface.kind !== "code",
            );
            if (surfaces.length === current.surfaces.length) return current;
            const activeStillExists = surfaces.some(
              (surface) => surface.id === current.activeSurfaceId,
            );
            const secondaryStillExists =
              typeof current.secondarySurfaceId === "string" &&
              surfaces.some((surface) => surface.id === current.secondarySurfaceId);
            if (!activeStillExists && secondaryStillExists) {
              return {
                ...current,
                isOpen: current.isOpen,
                surfaces,
                activeSurfaceId: current.secondarySurfaceId ?? null,
                secondarySurfaceId: null,
              };
            }
            return {
              ...current,
              isOpen: current.isOpen,
              surfaces,
              activeSurfaceId: activeStillExists
                ? current.activeSurfaceId
                : (surfaces.at(-1)?.id ?? null),
            };
          }),
        })),
      reconcileSideChatSurfaces: (ref, sideChats, liveShellSequence) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const expectedById = new Map<SideChatSurface["id"], SideChatSurface>(
            sideChats.map((sideChat) => [
              `side-chat:${sideChat.threadId}` as const,
              sideChatSurface(sideChat.threadId, sideChat.title),
            ]),
          );
          const byThreadKey = updateThread(state.byThreadKey, threadKey, (current) => {
            // Absence is meaningful only after the live list has reached the
            // committed fork receipt. Keep the receipt with the tab across reloads.
            const surfaces: RightPanelSurface[] = [];
            for (const surface of current.surfaces) {
              if (surface.kind !== "side-chat") {
                surfaces.push(surface);
                continue;
              }
              const expected = expectedById.get(surface.id);
              if (!expected) {
                if (
                  liveShellSequence === null ||
                  (surface.forkSequence !== undefined && liveShellSequence < surface.forkSequence)
                ) {
                  surfaces.push(surface);
                }
                continue;
              }
              surfaces.push(
                liveShellSequence === null ||
                  (expected.title === surface.title &&
                    surface.customTitle === undefined &&
                    surface.forkSequence === undefined)
                  ? surface
                  : expected,
              );
            }
            const knownIds = new Set(surfaces.map((surface) => surface.id));
            for (const [surfaceId, surface] of expectedById) {
              if (!knownIds.has(surfaceId)) surfaces.push(surface);
            }
            const activeStillExists = surfaces.some(
              (surface) => surface.id === current.activeSurfaceId,
            );
            const secondaryStillExists =
              typeof current.secondarySurfaceId === "string" &&
              surfaces.some((surface) => surface.id === current.secondarySurfaceId);
            if (
              surfaces.length === current.surfaces.length &&
              activeStillExists &&
              surfaces.every((surface, index) => surface === current.surfaces[index])
            ) {
              return current;
            }
            if (!activeStillExists && secondaryStillExists) {
              return {
                ...current,
                surfaces,
                activeSurfaceId: current.secondarySurfaceId ?? null,
                secondarySurfaceId: null,
              };
            }
            return {
              ...current,
              surfaces,
              activeSurfaceId: activeStillExists
                ? current.activeSurfaceId
                : (surfaces.at(-1)?.id ?? null),
            };
          });
          return byThreadKey === state.byThreadKey ? state : { byThreadKey };
        }),
      show: (ref) =>
        set((state) =>
          openPanelState(state, scopedThreadKey(ref), (current) =>
            current.isOpen ? current : { ...current, isOpen: true },
          ),
        ),
      close: (ref) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            if (!current.isOpen && current.maximized !== true) return current;
            // A closed panel is never maximized: reopening it shows the chat too.
            const { maximized: _cleared, ...rest } = current;
            return { ...rest, isOpen: false };
          }),
        })),
      closeEmptyOnFocus: (ref) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          if (state.openedEmptyThisSession[threadKey]) return state;
          return {
            byThreadKey: updateThread(state.byThreadKey, threadKey, (current) =>
              current.isOpen && current.surfaces.length === 0
                ? { ...current, isOpen: false }
                : current,
            ),
          };
        }),
      toggleVisibility: (ref) =>
        set((state) =>
          openPanelState(state, scopedThreadKey(ref), (current) => ({
            ...current,
            isOpen: !current.isOpen,
          })),
        ),
      toggle: (ref, kind) =>
        set((state) => ({
          byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const active = current.surfaces.find(
              (surface) => surface.id === current.activeSurfaceId,
            );
            const secondary = current.secondarySurfaceId
              ? current.surfaces.find((surface) => surface.id === current.secondarySurfaceId)
              : undefined;
            if (current.isOpen && secondary?.kind === kind) {
              return { ...current, secondarySurfaceId: null };
            }
            if (current.isOpen && active?.kind === kind) {
              return { ...current, isOpen: false };
            }
            if (kind === "preview") {
              const existing = current.surfaces.find((surface) => surface.kind === "preview");
              return upsertSurface(current, existing ?? browserSurface(null));
            }
            if (kind === "simulator") {
              const existing = current.surfaces.find((surface) => surface.kind === "simulator");
              return upsertSurface(current, existing ?? simulatorSurface(null));
            }
            return upsertSurface(current, singletonSurface(kind));
          }),
        })),
      removeThread: (ref) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          if (!(threadKey in state.byThreadKey)) return state;
          const { [threadKey]: _removed, ...rest } = state.byThreadKey;
          return { byThreadKey: rest };
        }),
    }),
    {
      name: RIGHT_PANEL_STORAGE_KEY,
      version: RIGHT_PANEL_STORAGE_VERSION,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({ byThreadKey: state.byThreadKey }),
      migrate: migratePersistedRightPanelState,
    },
  ),
);

export function selectThreadRightPanelState(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): ThreadRightPanelState {
  if (!ref) return EMPTY_THREAD_STATE;
  return byThreadKey[scopedThreadKey(ref)] ?? EMPTY_THREAD_STATE;
}

export function selectActiveRightPanel(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): RightPanelKind | null {
  const state = selectThreadRightPanelState(byThreadKey, ref);
  if (!state.isOpen) return null;
  return state.surfaces.find((surface) => surface.id === state.activeSurfaceId)?.kind ?? null;
}

export function selectActiveRightPanelSurface(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): RightPanelSurface | null {
  const state = selectThreadRightPanelState(byThreadKey, ref);
  if (!state.isOpen) return null;
  return state.surfaces.find((surface) => surface.id === state.activeSurfaceId) ?? null;
}

export function selectSecondaryRightPanelSurface(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): RightPanelSurface | null {
  const state = selectThreadRightPanelState(byThreadKey, ref);
  if (!state.isOpen || !state.secondarySurfaceId) return null;
  if (state.secondarySurfaceId === state.activeSurfaceId) return null;
  return state.surfaces.find((surface) => surface.id === state.secondarySurfaceId) ?? null;
}

export function selectVisibleRightPanelSurfaces(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): ReadonlyArray<RightPanelSurface> {
  const primary = selectActiveRightPanelSurface(byThreadKey, ref);
  if (!primary) return [];
  const secondary = selectSecondaryRightPanelSurface(byThreadKey, ref);
  return secondary ? [primary, secondary] : [primary];
}
