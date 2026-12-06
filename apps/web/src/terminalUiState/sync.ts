import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { TerminalLayoutGroup, TerminalPaneNode } from "@t3tools/contracts";

import { resolveStorage } from "../lib/storage";
import type { TerminalPaneLayout, ThreadTerminalGroup } from "../types";
import {
  normalizeTerminalGroups,
  normalizeTerminalIds,
  normalizeThreadTerminalUiState,
} from "./normalization";
import { flattenTerminalGroupList } from "./transitions";
import type { PersistedTerminalUiStateStoreState, ThreadTerminalUiState } from "./types";

export function migratePersistedTerminalUiStateStoreState(
  persistedState: unknown,
  _version: number,
): PersistedTerminalUiStateStoreState {
  if (!persistedState || typeof persistedState !== "object") {
    return { terminalUiStateByThreadKey: {} };
  }

  const candidate = persistedState as PersistedTerminalUiStateStoreState;
  const persistedUiStateByThreadKey =
    candidate.terminalUiStateByThreadKey ?? candidate.terminalStateByThreadKey ?? {};
  const terminalUiStateByThreadKey = Object.fromEntries(
    Object.entries(persistedUiStateByThreadKey).flatMap(([threadKey, threadState]) => {
      if (!parseScopedThreadKey(threadKey) || !threadState || typeof threadState !== "object") {
        return [];
      }
      return [
        [threadKey, normalizeThreadTerminalUiState(threadState as ThreadTerminalUiState)] as const,
      ];
    }),
  );
  const suppressedTerminalIdsByThreadKey = Object.fromEntries(
    Object.entries(candidate.suppressedTerminalIdsByThreadKey ?? {}).flatMap(
      ([threadKey, terminalIds]) => {
        if (!parseScopedThreadKey(threadKey) || !Array.isArray(terminalIds)) {
          return [];
        }
        const normalizedTerminalIds = normalizeTerminalIds(
          terminalIds.filter((terminalId): terminalId is string => typeof terminalId === "string"),
        );
        return normalizedTerminalIds.length > 0
          ? [[threadKey, normalizedTerminalIds] as const]
          : [];
      },
    ),
  );

  return { terminalUiStateByThreadKey, suppressedTerminalIdsByThreadKey };
}

export function createTerminalUiStateStorage() {
  return resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);
}

/**
 * Server layout sync. The server keeps one authoritative pane-layout
 * document per thread (`terminal.setLayout` / `subscribeTerminalLayouts`);
 * these helpers convert between that wire shape and the store's groups.
 * The projection is normalization against this client's terminal ids, so
 * two clients that know different id sets still converge: each renders the
 * document restricted to the ids it has, and only genuine user edits (a
 * local key differing from the projected document) are pushed back.
 */
function remotePaneNodeToLayout(node: TerminalPaneNode): TerminalPaneLayout {
  if (node.kind === "terminal") {
    return { kind: "terminal", terminalId: node.terminalId };
  }
  return {
    kind: "split",
    direction: node.direction,
    children: node.children.map(remotePaneNodeToLayout),
    ...(node.sizes ? { sizes: [...node.sizes] } : {}),
  };
}

function layoutToRemotePaneNode(layout: TerminalPaneLayout): TerminalPaneNode {
  if (layout.kind === "terminal") {
    return { kind: "terminal", terminalId: layout.terminalId };
  }
  return {
    kind: "split",
    direction: layout.direction,
    children: layout.children.map(layoutToRemotePaneNode),
    ...(layout.sizes ? { sizes: [...layout.sizes] } : {}),
  };
}

export function remoteTerminalGroupsToLocal(
  groups: ReadonlyArray<TerminalLayoutGroup>,
): ThreadTerminalGroup[] {
  return groups.map((group) => ({
    id: group.id,
    ...(group.name !== undefined && group.name.trim().length > 0 ? { name: group.name } : {}),
    terminalIds: [...group.terminalIds],
    ...(group.layout ? { layout: remotePaneNodeToLayout(group.layout) } : {}),
  }));
}

export function localTerminalGroupsToRemote(
  groups: ReadonlyArray<ThreadTerminalGroup>,
): TerminalLayoutGroup[] {
  return groups.map((group) => ({
    id: group.id,
    ...(group.name !== undefined ? { name: group.name } : {}),
    terminalIds: [...group.terminalIds],
    ...(group.layout ? { layout: layoutToRemotePaneNode(group.layout) } : {}),
  }));
}

export function projectRemoteTerminalGroups(
  groups: ReadonlyArray<TerminalLayoutGroup>,
  terminalIds: ReadonlyArray<string>,
): ThreadTerminalGroup[] {
  return normalizeTerminalGroups(remoteTerminalGroupsToLocal(groups), [...terminalIds]);
}

/**
 * The groups as the terminal surface shows them: one merged layout. Layout
 * sync compares this form, because the surface flattens every multi-group
 * document it adopts. Comparing raw groups made a client the server would not
 * take writes from push its flattened copy, get the multi-group document back,
 * flatten again and push again — rebuilding every pane twice a second.
 */
export function terminalGroupsAsOneLayout(
  groups: ReadonlyArray<ThreadTerminalGroup>,
  terminalIds: ReadonlyArray<string>,
): ThreadTerminalGroup[] {
  return normalizeTerminalGroups(flattenTerminalGroupList(groups), [...terminalIds]);
}

/** Stable identity for sync comparisons; ignores legacy split fields. */
export function terminalGroupsSyncKey(groups: ReadonlyArray<ThreadTerminalGroup>): string {
  return JSON.stringify(
    groups.map((group) => [group.id, group.name ?? "", group.terminalIds, group.layout ?? null]),
  );
}
