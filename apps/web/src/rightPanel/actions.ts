import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { StoreApi } from "zustand";

import {
  reconcileBrowserSurfacesForThread,
  reconcileFileSurfacesForThread,
  reconcileSideChatSurfacesForThread,
  reconcileSimulatorSurfacesForThread,
} from "./reconcile";
import {
  artifactSurface,
  browserSurface,
  fileSurface,
  normalizeRevealLine,
  openPanelState,
  pickDefaultSplitCompanionId,
  reorderSurfaces,
  sideChatSurface,
  simulatorSurface,
  singletonSurface,
  terminalSurface,
  updateThread,
  upsertSurface,
  withCustomSurfaceTitle,
} from "./surfaces";
import {
  clampRightPanelSplitRatio,
  normalizeRightPanelWidth,
  THREAD_TERMINAL_SURFACE_ID,
  type RightPanelStoreState,
  type RightPanelSurface,
} from "./types";

export type RightPanelActions = Omit<
  RightPanelStoreState,
  "byThreadKey" | "openedEmptyThisSession"
>;

export function createRightPanelActions(
  set: StoreApi<RightPanelStoreState>["setState"],
): RightPanelActions {
  return {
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
              ...(migratedSecondary !== undefined ? { secondarySurfaceId: migratedSecondary } : {}),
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
            activeSurfaceId: keepInSecondary ? current.activeSurfaceId : THREAD_TERMINAL_SURFACE_ID,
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
          const companion = pickDefaultSplitCompanionId(current.surfaces, current.activeSurfaceId);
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
          return surfaces === current.surfaces ? current : { ...current, surfaces: [...surfaces] };
        }),
      })),
    reconcileBrowserSurfaces: (ref, tabIds) =>
      set((state) => ({
        byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) =>
          reconcileBrowserSurfacesForThread(current, tabIds),
        ),
      })),
    reconcileSimulatorSurfaces: (ref, simulators) =>
      set((state) => ({
        byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) =>
          reconcileSimulatorSurfacesForThread(current, simulators),
        ),
      })),
    reconcileFileSurfaces: (ref, workspaceAvailable) =>
      set((state) => ({
        byThreadKey: updateThread(state.byThreadKey, scopedThreadKey(ref), (current) =>
          reconcileFileSurfacesForThread(current, workspaceAvailable),
        ),
      })),
    reconcileSideChatSurfaces: (ref, sideChats, liveShellSequence) =>
      set((state) => {
        const threadKey = scopedThreadKey(ref);
        const byThreadKey = updateThread(state.byThreadKey, threadKey, (current) =>
          reconcileSideChatSurfacesForThread(current, sideChats, liveShellSequence),
        );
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
          const active = current.surfaces.find((surface) => surface.id === current.activeSurfaceId);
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
  };
}
