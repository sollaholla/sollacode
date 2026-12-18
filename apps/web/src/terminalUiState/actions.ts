import type { ScopedThreadRef } from "@t3tools/contracts";
import type { StoreApi } from "zustand";

import { setLayoutSizesAtPath } from "../terminalPaneLayout";
import { isBrowserPaneId } from "../types";
import {
  arraysEqual,
  copyTerminalGroups,
  createDefaultThreadTerminalUiState,
  normalizeTerminalGroups,
  normalizeThreadTerminalUiState,
  removeRecordEntry,
  selectThreadTerminalUiState,
  terminalGroupsEqual,
  terminalThreadKey,
  updateSuppressedTerminalId,
  updateTerminalUiStateByThreadKey,
} from "./normalization";
import { remoteTerminalGroupsToLocal } from "./sync";
import {
  addThreadBrowserPane,
  closeThreadTerminal,
  flattenThreadTerminalGroups,
  launchThreadTerminalGrid,
  moveTerminalInGroupState,
  newThreadTerminal,
  placeTerminalInGroups,
  reconcileThreadTerminalSessionIds,
  reorderTerminalGroupsInState,
  setThreadActiveTerminal,
  setThreadTerminalHeight,
  splitThreadTerminal,
} from "./transitions";
import type { TerminalUiStateStoreState, ThreadTerminalUiState } from "./types";

export type TerminalUiStateActions = Omit<
  TerminalUiStateStoreState,
  | "terminalUiStateByThreadKey"
  | "suppressedTerminalIdsByThreadKey"
  | "pendingOpenTerminalIdsByThreadKey"
>;

export function createTerminalUiStateActions(
  set: StoreApi<TerminalUiStateStoreState>["setState"],
  get: StoreApi<TerminalUiStateStoreState>["getState"],
): TerminalUiStateActions {
  const updateTerminal = (
    threadRef: ScopedThreadRef,
    updater: (
      state: ThreadTerminalUiState,
      suppressedTerminalIds: readonly string[],
    ) => ThreadTerminalUiState,
    suppression?: { terminalId: string; suppressed: boolean },
  ) => {
    set((state) => {
      const threadKey = terminalThreadKey(threadRef);
      const suppressedTerminalIds = state.suppressedTerminalIdsByThreadKey[threadKey] ?? [];
      const previousUiState = selectThreadTerminalUiState(
        state.terminalUiStateByThreadKey,
        threadRef,
      );
      const nextTerminalUiStateByThreadKey = updateTerminalUiStateByThreadKey(
        state.terminalUiStateByThreadKey,
        threadRef,
        (terminalState) => updater(terminalState, suppressedTerminalIds),
      );
      const nextSuppressedTerminalIdsByThreadKey = suppression
        ? updateSuppressedTerminalId(
            state.suppressedTerminalIdsByThreadKey,
            threadRef,
            suppression.terminalId,
            suppression.suppressed,
          )
        : state.suppressedTerminalIdsByThreadKey;
      // Ids added by this update are pending until the server confirms
      // them, so reconcile keeps them instead of reading their absence
      // from the server list as a close on another machine.
      const nextUiState = selectThreadTerminalUiState(nextTerminalUiStateByThreadKey, threadRef);
      const previousIdSet = new Set(previousUiState.terminalIds);
      const currentPendingIds = state.pendingOpenTerminalIdsByThreadKey[threadKey] ?? [];
      const addedPendingIds = nextUiState.terminalIds.filter(
        (terminalId) =>
          !previousIdSet.has(terminalId) &&
          !currentPendingIds.includes(terminalId) &&
          // Browser panes never get a server session to confirm them.
          !isBrowserPaneId(terminalId),
      );
      let pendingIds =
        addedPendingIds.length > 0 ? [...currentPendingIds, ...addedPendingIds] : currentPendingIds;
      if (suppression?.suppressed && pendingIds.includes(suppression.terminalId)) {
        pendingIds = pendingIds.filter((id) => id !== suppression.terminalId);
      }
      const nextPendingOpenTerminalIdsByThreadKey =
        pendingIds === currentPendingIds
          ? state.pendingOpenTerminalIdsByThreadKey
          : pendingIds.length > 0
            ? { ...state.pendingOpenTerminalIdsByThreadKey, [threadKey]: pendingIds }
            : removeRecordEntry(state.pendingOpenTerminalIdsByThreadKey, threadKey);
      if (
        nextTerminalUiStateByThreadKey === state.terminalUiStateByThreadKey &&
        nextSuppressedTerminalIdsByThreadKey === state.suppressedTerminalIdsByThreadKey &&
        nextPendingOpenTerminalIdsByThreadKey === state.pendingOpenTerminalIdsByThreadKey
      ) {
        return state;
      }
      return {
        terminalUiStateByThreadKey: nextTerminalUiStateByThreadKey,
        suppressedTerminalIdsByThreadKey: nextSuppressedTerminalIdsByThreadKey,
        pendingOpenTerminalIdsByThreadKey: nextPendingOpenTerminalIdsByThreadKey,
      };
    });
  };

  return {
    setTerminalHeight: (threadRef, height) =>
      updateTerminal(threadRef, (state) => setThreadTerminalHeight(state, height)),
    splitTerminal: (threadRef, terminalId) =>
      updateTerminal(threadRef, (state) => splitThreadTerminal(state, terminalId), {
        terminalId,
        suppressed: false,
      }),
    splitTerminalVertical: (threadRef, terminalId) =>
      updateTerminal(threadRef, (state) => splitThreadTerminal(state, terminalId, "vertical"), {
        terminalId,
        suppressed: false,
      }),
    newTerminal: (threadRef, terminalId) =>
      updateTerminal(threadRef, (state) => newThreadTerminal(state, terminalId), {
        terminalId,
        suppressed: false,
      }),
    flattenTerminalGroups: (threadRef) =>
      updateTerminal(threadRef, (state) => flattenThreadTerminalGroups(state)),
    launchTerminalGrid: (threadRef, terminalIds) => {
      updateTerminal(threadRef, (state) => launchThreadTerminalGrid(state, terminalIds));
      // Each id may belong to a terminal closed earlier on this client;
      // lifting the suppression keeps reconcile from dropping it again.
      for (const terminalId of terminalIds) {
        updateTerminal(threadRef, (state) => state, { terminalId, suppressed: false });
      }
    },
    addBrowserPane: (threadRef, direction) =>
      updateTerminal(threadRef, (state) => addThreadBrowserPane(state, direction)),
    ensureTerminal: (threadRef, terminalId, options) =>
      updateTerminal(
        threadRef,
        (state) => {
          let nextState = state;
          if (!state.terminalIds.includes(terminalId)) {
            nextState = newThreadTerminal(nextState, terminalId);
          }
          if (options?.active === false) {
            nextState = {
              ...nextState,
              activeTerminalId: state.activeTerminalId,
              activeTerminalGroupId: state.activeTerminalGroupId,
            };
          }
          if (options?.active ?? true) {
            nextState = setThreadActiveTerminal(nextState, terminalId);
          }
          return normalizeThreadTerminalUiState(nextState);
        },
        { terminalId, suppressed: false },
      ),
    setActiveTerminal: (threadRef, terminalId) =>
      updateTerminal(threadRef, (state) => setThreadActiveTerminal(state, terminalId)),
    setMainSurface: (threadRef, surface) =>
      updateTerminal(threadRef, (state) => {
        const normalized = normalizeThreadTerminalUiState(state);
        if (normalized.mainSurface === surface) {
          return normalized;
        }
        // Fullscreen is a terminal-mode layout, so it resets on the way
        // back to chat.
        if (surface === "chat") {
          return {
            ...normalized,
            mainSurface: surface,
            terminalFullscreen: false,
          };
        }
        // Terminal mode with no panes shows the launch pad; never seed a
        // placeholder terminal here.
        return { ...normalized, mainSurface: surface };
      }),
    setTerminalFullscreen: (threadRef, fullscreen) =>
      updateTerminal(threadRef, (state) => {
        const normalized = normalizeThreadTerminalUiState(state);
        if (normalized.terminalFullscreen === fullscreen) {
          return normalized;
        }
        return { ...normalized, terminalFullscreen: fullscreen };
      }),
    renameTerminalGroup: (threadRef, groupId, name) =>
      updateTerminal(threadRef, (state) => {
        const normalized = normalizeThreadTerminalUiState(state);
        const groupIndex = normalized.terminalGroups.findIndex((group) => group.id === groupId);
        const group = normalized.terminalGroups[groupIndex];
        if (!group) {
          return normalized;
        }
        const trimmedName = name.trim();
        if ((group.name ?? "") === trimmedName) {
          return normalized;
        }
        const terminalGroups = copyTerminalGroups(normalized.terminalGroups);
        const nextGroup = { ...terminalGroups[groupIndex]! };
        if (trimmedName.length > 0) {
          nextGroup.name = trimmedName;
        } else {
          delete nextGroup.name;
        }
        terminalGroups[groupIndex] = nextGroup;
        return normalizeThreadTerminalUiState({ ...normalized, terminalGroups });
      }),
    setTerminalSidebarWidth: (threadRef, width) =>
      updateTerminal(threadRef, (state) =>
        normalizeThreadTerminalUiState({ ...state, sidebarWidth: width }),
      ),
    setGroupSplitSizes: (threadRef, groupId, path, sizes) =>
      updateTerminal(threadRef, (state) => {
        const normalized = normalizeThreadTerminalUiState(state);
        const groupIndex = normalized.terminalGroups.findIndex((group) => group.id === groupId);
        const group = normalized.terminalGroups[groupIndex];
        if (!group?.layout) {
          return normalized;
        }
        const layout = setLayoutSizesAtPath(group.layout, path, sizes);
        if (!layout) {
          return normalized;
        }
        const terminalGroups = copyTerminalGroups(normalized.terminalGroups);
        terminalGroups[groupIndex] = { ...terminalGroups[groupIndex]!, layout };
        return normalizeThreadTerminalUiState({ ...normalized, terminalGroups });
      }),
    moveTerminalInGroup: (threadRef, groupId, terminalId, targetTerminalId, zone) =>
      updateTerminal(threadRef, (state) =>
        moveTerminalInGroupState(state, groupId, terminalId, targetTerminalId, zone),
      ),
    moveTerminalToGroup: (threadRef, terminalId, destinationGroupId, placement) =>
      updateTerminal(threadRef, (state) =>
        placeTerminalInGroups(state, terminalId, destinationGroupId, placement),
      ),
    reorderTerminalGroups: (threadRef, groupId, placement) =>
      updateTerminal(threadRef, (state) => reorderTerminalGroupsInState(state, groupId, placement)),
    closeTerminal: (threadRef, terminalId) =>
      updateTerminal(threadRef, (state) => closeThreadTerminal(state, terminalId), {
        terminalId,
        suppressed: true,
      }),
    rejectPendingTerminalOpen: (threadRef, terminalId) =>
      set((state) => {
        const threadKey = terminalThreadKey(threadRef);
        const pendingIds = state.pendingOpenTerminalIdsByThreadKey[threadKey] ?? [];
        if (!pendingIds.includes(terminalId)) {
          return state;
        }
        const remainingPendingIds = pendingIds.filter(
          (pendingTerminalId) => pendingTerminalId !== terminalId,
        );
        return {
          terminalUiStateByThreadKey: updateTerminalUiStateByThreadKey(
            state.terminalUiStateByThreadKey,
            threadRef,
            (terminalState) => closeThreadTerminal(terminalState, terminalId),
          ),
          pendingOpenTerminalIdsByThreadKey:
            remainingPendingIds.length > 0
              ? {
                  ...state.pendingOpenTerminalIdsByThreadKey,
                  [threadKey]: remainingPendingIds,
                }
              : removeRecordEntry(state.pendingOpenTerminalIdsByThreadKey, threadKey),
        };
      }),
    applyRemoteTerminalLayout: (threadRef, remoteGroups) =>
      updateTerminal(threadRef, (state) => {
        const normalized = normalizeThreadTerminalUiState(state);
        if (normalized.terminalIds.length === 0) {
          return normalized;
        }
        // A remote snapshot can arrive halfway through a multi-pane launch.
        // Keep the entire edited group while any of its opens are pending.
        const pendingIds = new Set(
          get().pendingOpenTerminalIdsByThreadKey[terminalThreadKey(threadRef)] ?? [],
        );
        const remoteIds = new Set(remoteGroups.flatMap((group) => group.terminalIds));
        const pendingGroups = normalized.terminalGroups.filter(
          (group) =>
            group.terminalIds.length > 1 &&
            group.terminalIds.some((id) => pendingIds.has(id) && !remoteIds.has(id)),
        );
        const projected = normalizeTerminalGroups(
          [...pendingGroups, ...remoteTerminalGroupsToLocal(remoteGroups)],
          normalized.terminalIds,
        );
        if (terminalGroupsEqual(normalized.terminalGroups, projected)) {
          return normalized;
        }
        return normalizeThreadTerminalUiState({
          ...normalized,
          terminalGroups: projected,
        });
      }),
    reconcileTerminalIds: (threadRef, serverIds) =>
      set((state) => {
        // The server session list is authoritative: a local id it lacks
        // was closed on another machine — unless this client opened it and
        // the list hasn't caught up yet (pending). Local relative order is
        // preserved for surviving ids; genuinely new server ids append.
        const threadKey = terminalThreadKey(threadRef);
        const current = selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef);
        const suppressedIds = new Set(state.suppressedTerminalIdsByThreadKey[threadKey] ?? []);
        const pendingIds = state.pendingOpenTerminalIdsByThreadKey[threadKey] ?? [];
        const serverIdSet = new Set(serverIds);
        const stillPendingIds = pendingIds.filter(
          (terminalId) => !serverIdSet.has(terminalId) && current.terminalIds.includes(terminalId),
        );
        const stillPendingIdSet = new Set(stillPendingIds);
        const currentIdSet = new Set(current.terminalIds);
        const nextIds = [
          ...current.terminalIds.filter(
            (terminalId) =>
              // A docked browser pane is purely local layout: the server
              // session list never mentions it, so it survives as long as
              // it is still in the layout.
              isBrowserPaneId(terminalId) ||
              ((serverIdSet.has(terminalId) || stillPendingIdSet.has(terminalId)) &&
                !suppressedIds.has(terminalId)),
          ),
          ...serverIds.filter(
            (terminalId) => !currentIdSet.has(terminalId) && !suppressedIds.has(terminalId),
          ),
        ];
        const nextTerminalUiStateByThreadKey = updateTerminalUiStateByThreadKey(
          state.terminalUiStateByThreadKey,
          threadRef,
          (terminalState) => reconcileThreadTerminalSessionIds(terminalState, nextIds),
        );
        const nextPendingOpenTerminalIdsByThreadKey = arraysEqual(stillPendingIds, pendingIds)
          ? state.pendingOpenTerminalIdsByThreadKey
          : stillPendingIds.length > 0
            ? { ...state.pendingOpenTerminalIdsByThreadKey, [threadKey]: stillPendingIds }
            : removeRecordEntry(state.pendingOpenTerminalIdsByThreadKey, threadKey);
        // Absence from an authoritative snapshot acknowledges a close.
        // Until then this durable intent survives app/server restarts and
        // prevents a restored launch record from reappearing in the UI.
        const remainingSuppressedIds = [...suppressedIds].filter((terminalId) =>
          serverIdSet.has(terminalId),
        );
        const nextSuppressedTerminalIdsByThreadKey = arraysEqual(
          remainingSuppressedIds,
          state.suppressedTerminalIdsByThreadKey[threadKey] ?? [],
        )
          ? state.suppressedTerminalIdsByThreadKey
          : remainingSuppressedIds.length > 0
            ? {
                ...state.suppressedTerminalIdsByThreadKey,
                [threadKey]: remainingSuppressedIds,
              }
            : removeRecordEntry(state.suppressedTerminalIdsByThreadKey, threadKey);
        if (
          nextTerminalUiStateByThreadKey === state.terminalUiStateByThreadKey &&
          nextPendingOpenTerminalIdsByThreadKey === state.pendingOpenTerminalIdsByThreadKey &&
          nextSuppressedTerminalIdsByThreadKey === state.suppressedTerminalIdsByThreadKey
        ) {
          return state;
        }
        return {
          terminalUiStateByThreadKey: nextTerminalUiStateByThreadKey,
          pendingOpenTerminalIdsByThreadKey: nextPendingOpenTerminalIdsByThreadKey,
          suppressedTerminalIdsByThreadKey: nextSuppressedTerminalIdsByThreadKey,
        };
      }),
    clearTerminalUiState: (threadRef) =>
      set((state) => {
        const threadKey = terminalThreadKey(threadRef);
        const nextTerminalUiStateByThreadKey = updateTerminalUiStateByThreadKey(
          state.terminalUiStateByThreadKey,
          threadRef,
          () => createDefaultThreadTerminalUiState(),
        );
        const hadSuppressedTerminalIds =
          state.suppressedTerminalIdsByThreadKey[threadKey] !== undefined;
        const hadPendingOpenTerminalIds =
          state.pendingOpenTerminalIdsByThreadKey[threadKey] !== undefined;
        if (
          nextTerminalUiStateByThreadKey === state.terminalUiStateByThreadKey &&
          !hadSuppressedTerminalIds &&
          !hadPendingOpenTerminalIds
        ) {
          return state;
        }
        return {
          terminalUiStateByThreadKey: nextTerminalUiStateByThreadKey,
          suppressedTerminalIdsByThreadKey: removeRecordEntry(
            state.suppressedTerminalIdsByThreadKey,
            threadKey,
          ),
          pendingOpenTerminalIdsByThreadKey: removeRecordEntry(
            state.pendingOpenTerminalIdsByThreadKey,
            threadKey,
          ),
        };
      }),
    removeTerminalUiState: (threadRef) =>
      set((state) => {
        const threadKey = terminalThreadKey(threadRef);
        const hadTerminalUiState = state.terminalUiStateByThreadKey[threadKey] !== undefined;
        const hadSuppressedTerminalIds =
          state.suppressedTerminalIdsByThreadKey[threadKey] !== undefined;
        const hadPendingOpenTerminalIds =
          state.pendingOpenTerminalIdsByThreadKey[threadKey] !== undefined;
        if (!hadTerminalUiState && !hadSuppressedTerminalIds && !hadPendingOpenTerminalIds) {
          return state;
        }
        return {
          terminalUiStateByThreadKey: removeRecordEntry(
            state.terminalUiStateByThreadKey,
            threadKey,
          ),
          suppressedTerminalIdsByThreadKey: removeRecordEntry(
            state.suppressedTerminalIdsByThreadKey,
            threadKey,
          ),
          pendingOpenTerminalIdsByThreadKey: removeRecordEntry(
            state.pendingOpenTerminalIdsByThreadKey,
            threadKey,
          ),
        };
      }),
    removeOrphanedTerminalUiStates: (activeThreadKeys) =>
      set((state) => {
        const orphanedIds = new Set(
          [
            ...Object.keys(state.terminalUiStateByThreadKey),
            ...Object.keys(state.suppressedTerminalIdsByThreadKey),
            ...Object.keys(state.pendingOpenTerminalIdsByThreadKey),
          ].filter((key) => !activeThreadKeys.has(key)),
        );
        if (orphanedIds.size === 0) {
          return state;
        }
        const nextTerminalUiStateByThreadKey = { ...state.terminalUiStateByThreadKey };
        const nextSuppressedTerminalIdsByThreadKey = {
          ...state.suppressedTerminalIdsByThreadKey,
        };
        const nextPendingOpenTerminalIdsByThreadKey = {
          ...state.pendingOpenTerminalIdsByThreadKey,
        };
        for (const id of orphanedIds) {
          delete nextTerminalUiStateByThreadKey[id];
          delete nextSuppressedTerminalIdsByThreadKey[id];
          delete nextPendingOpenTerminalIdsByThreadKey[id];
        }
        return {
          terminalUiStateByThreadKey: nextTerminalUiStateByThreadKey,
          suppressedTerminalIdsByThreadKey: nextSuppressedTerminalIdsByThreadKey,
          pendingOpenTerminalIdsByThreadKey: nextPendingOpenTerminalIdsByThreadKey,
        };
      }),
  };
}
