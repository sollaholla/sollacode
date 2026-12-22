import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";

export interface VibeBoardLocation {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

interface VibeNavigationState {
  readonly lastBoard: VibeBoardLocation | null;
  readonly returnPath: string | null;
  /** Whether the dashboard shows the projects in its Snoozed shelf. */
  readonly snoozedShelfExpanded: boolean;
  readonly setLastBoard: (board: VibeBoardLocation | null) => void;
  readonly setReturnPath: (path: string | null) => void;
  readonly setSnoozedShelfExpanded: (expanded: boolean) => void;
}

/**
 * Remembers the last Vibe project board the person opened (persisted across
 * reloads) and the non-Vibe route they came from so clicking Vibe in the
 * sidebar toggles cleanly on and off. Also keeps the dashboard's Snoozed shelf
 * as the person left it.
 */
export const useVibeNavigationStore = create<VibeNavigationState>()(
  persist(
    (set) => ({
      lastBoard: null,
      returnPath: null,
      snoozedShelfExpanded: false,
      setLastBoard: (lastBoard) => set({ lastBoard }),
      setReturnPath: (returnPath) => set({ returnPath }),
      setSnoozedShelfExpanded: (snoozedShelfExpanded) => set({ snoozedShelfExpanded }),
    }),
    {
      name: "t3code:vibe-navigation:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({
        lastBoard: state.lastBoard,
        snoozedShelfExpanded: state.snoozedShelfExpanded,
      }),
    },
  ),
);
