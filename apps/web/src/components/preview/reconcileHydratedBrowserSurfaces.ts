import type { PreviewSimulatorMeta, ScopedThreadRef } from "@t3tools/contracts";

import { applyPreviewServerSnapshot, type ThreadPreviewState } from "~/previewStateStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";

/**
 * Reconcile persisted Browser and Simulator surfaces only after preview.list
 * has established which server process and sessions are authoritative.
 */
export function reconcileHydratedBrowserSurfaces(
  threadRef: ScopedThreadRef,
  previewState: Pick<ThreadPreviewState, "serverEpoch" | "sessions">,
): void {
  if (previewState.serverEpoch === null) return;
  const store = useRightPanelStore.getState();
  // Preserve local simulator ownership when talking to an older server that
  // omits `snapshot.simulator`, while still dropping sessions absent from the
  // authoritative server list.
  const existingPanel = selectThreadRightPanelState(store.byThreadKey, threadRef);
  const localSimulatorByTabId = new Map<string, PreviewSimulatorMeta>();
  for (const surface of existingPanel.surfaces) {
    if (surface.kind === "simulator" && surface.resourceId !== null) {
      localSimulatorByTabId.set(surface.resourceId, surface.simulator);
    }
  }
  const browserTabIds: string[] = [];
  const simulatorSessions: Array<{
    readonly tabId: string;
    readonly simulator: PreviewSimulatorMeta;
  }> = [];
  for (const session of Object.values(previewState.sessions)) {
    const simulatorMeta = session.simulator ?? localSimulatorByTabId.get(session.tabId);
    if (simulatorMeta !== undefined) {
      // Backfill recovered simulator metadata into previewStateStore so
      // ChatView, overview tabs, and preview automation agree after a reload
      // against an older server that omits `snapshot.simulator`.
      if (session.simulator === undefined) {
        applyPreviewServerSnapshot(threadRef, { ...session, simulator: simulatorMeta });
      }
      simulatorSessions.push({ tabId: session.tabId, simulator: simulatorMeta });
    } else {
      browserTabIds.push(session.tabId);
    }
  }
  store.reconcileSimulatorSurfaces(threadRef, simulatorSessions);
  store.reconcileBrowserSurfaces(threadRef, browserTabIds);
}
