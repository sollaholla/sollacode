import type { PreviewSimulatorMeta } from "@t3tools/contracts";

import {
  clampRightPanelSplitRatio,
  EMPTY_THREAD_STATE,
  THREAD_TERMINAL_SURFACE_ID,
  type RightPanelKind,
  type RightPanelSplitDirection,
  type RightPanelStoreState,
  type RightPanelSurface,
  type SideChatSurface,
  type ThreadRightPanelState,
} from "./types";

export const singletonSurface = (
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

export const browserSurface = (tabId: string | null): RightPanelSurface =>
  tabId
    ? { id: `browser:${tabId}`, kind: "preview", resourceId: tabId }
    : { id: "browser:new", kind: "preview", resourceId: null };

export const simulatorSurface = (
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

export const fileSurface = (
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

export const terminalSurface = (terminalId: string): RightPanelSurface => ({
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
export const collapseTerminalSurfaces = (
  surfaces: readonly RightPanelSurface[],
): RightPanelSurface[] => {
  const terminals = surfaces.filter(
    (surface): surface is Extract<RightPanelSurface, { kind: "terminal" }> =>
      surface.kind === "terminal",
  );
  if (terminals.length <= 1) return [...surfaces];
  const first = terminals[0]!;
  const mergedTerminalIds = new Set<string>(first.terminalIds);
  for (let index = 1; index < terminals.length; index += 1) {
    for (const terminalId of terminals[index]!.terminalIds) {
      mergedTerminalIds.add(terminalId);
    }
  }
  const merged: RightPanelSurface = {
    ...first,
    terminalIds: [...mergedTerminalIds],
  };
  let placed = false;
  return surfaces.flatMap<RightPanelSurface>((surface) => {
    if (surface.kind !== "terminal") return [surface];
    if (placed) return [];
    placed = true;
    return [merged];
  });
};

export const sideChatSurface = (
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

export const artifactSurface = (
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

export const upsertSurface = (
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

export function normalizeSplitState(state: ThreadRightPanelState): ThreadRightPanelState {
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
export const updateThread = (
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
export function openPanelState(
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

export function normalizeRevealLine(line: number | undefined): number | null {
  if (line === undefined || !Number.isFinite(line)) return null;
  return Math.max(1, Math.trunc(line));
}

export function withCustomSurfaceTitle(
  surface: RightPanelSurface,
  title: string,
): RightPanelSurface {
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

export function normalizePersistedSurfaceCustomTitle(
  surface: RightPanelSurface,
): RightPanelSurface {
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
