import {
  collapseTerminalSurfaces,
  normalizePersistedSurfaceCustomTitle,
  normalizeSplitState,
} from "./surfaces";
import {
  clampRightPanelSplitRatio,
  normalizeRightPanelWidth,
  THREAD_TERMINAL_SURFACE_ID,
  type RightPanelSurface,
  type ThreadRightPanelState,
} from "./types";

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
