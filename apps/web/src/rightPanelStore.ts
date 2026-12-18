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
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";
import { createRightPanelActions } from "./rightPanel/actions";
import { migratePersistedRightPanelState } from "./rightPanel/persistence";
import {
  EMPTY_THREAD_STATE,
  RIGHT_PANEL_STORAGE_KEY,
  RIGHT_PANEL_STORAGE_VERSION,
  type RightPanelKind,
  type RightPanelStoreState,
  type RightPanelSurface,
  type ThreadRightPanelState,
} from "./rightPanel/types";

export {
  clampRightPanelSplitRatio,
  DEFAULT_RIGHT_PANEL_SPLIT_RATIO,
  MAX_RIGHT_PANEL_SPLIT_RATIO,
  MIN_RIGHT_PANEL_SPLIT_RATIO,
  normalizeRightPanelWidth,
  resolveRightPanelThreadFocus,
  RIGHT_PANEL_KINDS,
  THREAD_TERMINAL_SURFACE_ID,
  type RightPanelKind,
  type RightPanelSplitDirection,
  type RightPanelSurface,
  type ThreadRightPanelState,
} from "./rightPanel/types";
export { pickDefaultSplitCompanionId, reorderSurfaces } from "./rightPanel/surfaces";
export { migratePersistedRightPanelState } from "./rightPanel/persistence";

export const useRightPanelStore = create<RightPanelStoreState>()(
  persist(
    (set) => ({
      byThreadKey: {},
      openedEmptyThisSession: {},
      ...createRightPanelActions(set),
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
