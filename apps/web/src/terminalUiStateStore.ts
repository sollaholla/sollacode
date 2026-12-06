/**
 * Single Zustand store for terminal UI state keyed by scoped thread identity.
 *
 * Terminal UI transition helpers are intentionally private to keep the public
 * API constrained to store actions/selectors.
 */
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { createTerminalUiStateActions } from "./terminalUiState/actions";
import {
  createTerminalUiStateStorage,
  migratePersistedTerminalUiStateStoreState,
} from "./terminalUiState/sync";
import {
  TERMINAL_UI_STATE_STORAGE_KEY,
  TERMINAL_UI_STATE_STORAGE_VERSION,
  type TerminalUiStateStoreState,
} from "./terminalUiState/types";

export {
  DEFAULT_TERMINAL_SIDEBAR_WIDTH,
  MAX_TERMINAL_SIDEBAR_WIDTH,
  MIN_TERMINAL_SIDEBAR_WIDTH,
  type TerminalGroupListPlacement,
  type TerminalSidebarPlacement,
  type ThreadTerminalUiState,
} from "./terminalUiState/types";
export { selectThreadTerminalUiState } from "./terminalUiState/normalization";
export { flattenTerminalGroupList } from "./terminalUiState/transitions";
export {
  localTerminalGroupsToRemote,
  migratePersistedTerminalUiStateStoreState,
  projectRemoteTerminalGroups,
  remoteTerminalGroupsToLocal,
  terminalGroupsAsOneLayout,
  terminalGroupsSyncKey,
} from "./terminalUiState/sync";

export const useTerminalUiStateStore = create<TerminalUiStateStoreState>()(
  persist(
    (set, get) => ({
      terminalUiStateByThreadKey: {},
      suppressedTerminalIdsByThreadKey: {},
      pendingOpenTerminalIdsByThreadKey: {},
      ...createTerminalUiStateActions(set, get),
    }),
    {
      name: TERMINAL_UI_STATE_STORAGE_KEY,
      version: TERMINAL_UI_STATE_STORAGE_VERSION,
      storage: createJSONStorage(createTerminalUiStateStorage),
      migrate: migratePersistedTerminalUiStateStoreState,
      partialize: (state) => ({
        terminalUiStateByThreadKey: state.terminalUiStateByThreadKey,
        suppressedTerminalIdsByThreadKey: state.suppressedTerminalIdsByThreadKey,
      }),
    },
  ),
);
