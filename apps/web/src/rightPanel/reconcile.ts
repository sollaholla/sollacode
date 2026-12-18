import type { PreviewSimulatorMeta } from "@t3tools/contracts";

import { browserSurface, sideChatSurface, simulatorSurface } from "./surfaces";
import type { RightPanelSurface, SideChatSurface, ThreadRightPanelState } from "./types";

export function reconcileBrowserSurfacesForThread(
  current: ThreadRightPanelState,
  tabIds: readonly string[],
): ThreadRightPanelState {
  // Never duplicate a session already owned by a Simulator surface,
  // even when talking to an older server without `snapshot.simulator`.
  const simulatorOwnedTabIds = new Set(
    current.surfaces
      .filter(
        (
          surface,
        ): surface is Extract<RightPanelSurface, { kind: "simulator"; resourceId: string }> =>
          surface.kind === "simulator" && surface.resourceId !== null,
      )
      .map((surface) => surface.resourceId),
  );
  const browserOnlyTabIds = tabIds.filter((tabId) => !simulatorOwnedTabIds.has(tabId));
  const validIds = new Set(browserOnlyTabIds.map((tabId) => `browser:${tabId}`));
  const existingLiveIds = new Set(
    current.surfaces
      .filter(
        (surface): surface is Extract<RightPanelSurface, { kind: "preview" }> =>
          surface.kind === "preview" && surface.id !== "browser:new" && validIds.has(surface.id),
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
    migratedActiveId !== null && surfaces.some((surface) => surface.id === migratedActiveId);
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
    ...(nextSecondarySurfaceId !== undefined ? { secondarySurfaceId: nextSecondarySurfaceId } : {}),
  };
}

export function reconcileSimulatorSurfacesForThread(
  current: ThreadRightPanelState,
  simulators: ReadonlyArray<{ readonly tabId: string; readonly simulator: PreviewSimulatorMeta }>,
): ThreadRightPanelState {
  const byId = new Map(simulators.map((entry) => [`simulator:${entry.tabId}`, entry] as const));
  const existingLiveIds = new Set(
    current.surfaces
      .filter(
        (
          surface,
        ): surface is Extract<RightPanelSurface, { kind: "simulator"; resourceId: string }> =>
          surface.kind === "simulator" && surface.resourceId !== null && byId.has(surface.id),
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
    migratedActiveId !== null && surfaces.some((surface) => surface.id === migratedActiveId);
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
    ...(nextSecondarySurfaceId !== undefined ? { secondarySurfaceId: nextSecondarySurfaceId } : {}),
  };
}

export function reconcileFileSurfacesForThread(
  current: ThreadRightPanelState,
  workspaceAvailable: boolean,
): ThreadRightPanelState {
  if (workspaceAvailable) return current;
  const surfaces = current.surfaces.filter(
    (surface) => surface.kind !== "files" && surface.kind !== "file" && surface.kind !== "code",
  );
  if (surfaces.length === current.surfaces.length) return current;
  const activeStillExists = surfaces.some((surface) => surface.id === current.activeSurfaceId);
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
    activeSurfaceId: activeStillExists ? current.activeSurfaceId : (surfaces.at(-1)?.id ?? null),
  };
}

export function reconcileSideChatSurfacesForThread(
  current: ThreadRightPanelState,
  sideChats: ReadonlyArray<{ threadId: string; title: string }>,
  liveShellSequence: number | null,
): ThreadRightPanelState {
  const expectedById = new Map<SideChatSurface["id"], SideChatSurface>(
    sideChats.map((sideChat) => [
      `side-chat:${sideChat.threadId}` as const,
      sideChatSurface(sideChat.threadId, sideChat.title),
    ]),
  );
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
  const activeStillExists = surfaces.some((surface) => surface.id === current.activeSurfaceId);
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
    activeSurfaceId: activeStillExists ? current.activeSurfaceId : (surfaces.at(-1)?.id ?? null),
  };
}
