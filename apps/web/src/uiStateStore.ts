import {
  DEFAULT_SIDEBAR_INBOX_GROUP_EXPANDED,
  sanitizeSidebarInboxGroupExpanded,
  sanitizeSidebarThreadViewMode,
  type SidebarInboxGroup,
  type SidebarThreadViewMode,
} from "@t3tools/client-runtime/state/sidebar-inbox-grouping";
import { Debouncer } from "@tanstack/react-pacer";
import { create } from "zustand";
import { normalizeProjectPathForComparison } from "./lib/projectPaths";

export const PERSISTED_STATE_KEY = "t3code:ui-state:v1";
const THREAD_CHANGED_FILES_EXPANSION_VERSION = 1;
const LEGACY_PERSISTED_STATE_KEYS = [
  "t3code:renderer-state:v8",
  "t3code:renderer-state:v7",
  "t3code:renderer-state:v6",
  "t3code:renderer-state:v5",
  "t3code:renderer-state:v4",
  "t3code:renderer-state:v3",
  "codething:renderer-state:v4",
  "codething:renderer-state:v3",
  "codething:renderer-state:v2",
  "codething:renderer-state:v1",
] as const;

/** Stable ids for the per-thread shelves whose open state is remembered. */
export const THREAD_PANEL_ARTIFACTS = "artifacts";
export const THREAD_PANEL_AGENTS_TASKS = "agents-tasks";

export interface PersistedUiState {
  projectExpandedById?: Record<string, boolean>;
  projectOrder?: string[];
  threadLastVisitedAtById?: Record<string, string>;
  collapsedProjectCwds?: string[];
  expandedProjectCwds?: string[];
  projectOrderCwds?: string[];
  defaultAdvertisedEndpointKey?: string | null;
  showProviderUsageBar?: boolean;
  settledShelfExpanded?: boolean;
  snoozedShelfExpanded?: boolean;
  sidebarV2ViewMode?: SidebarThreadViewMode;
  sidebarV2GroupExpanded?: Partial<Record<SidebarInboxGroup, boolean>>;
  agentsSectionExpanded?: boolean;
  /** Computers whose agents are folded under their heading in the Agents section. */
  collapsedAgentEnvironmentIds?: string[];
  threadsSectionExpanded?: boolean;
  agentHeaderCollapsed?: boolean;
  chatOverviewPanelCollapsed?: boolean;
  threadChangedFilesExpansionVersion?: typeof THREAD_CHANGED_FILES_EXPANSION_VERSION;
  threadChangedFilesExpandedById?: Record<string, Record<string, boolean>>;
  /**
   * Whether each side panel is open, per thread. Absent means collapsed:
   * these shelves sit above the composer and cost the conversation real
   * height, so a thread opens quiet and stays however the reader left it.
   */
  threadPanelExpandedById?: Record<string, Record<string, boolean>>;
}

export interface UiProjectState {
  projectExpandedById: Record<string, boolean>;
  projectOrder: string[];
}

export interface UiThreadState {
  threadLastVisitedAtById: Record<string, string>;
  threadChangedFilesExpandedById: Record<string, Record<string, boolean>>;
  threadPanelExpandedById: Record<string, Record<string, boolean>>;
}

export interface UiEndpointState {
  defaultAdvertisedEndpointKey: string | null;
}

export interface UiProviderUsageState {
  showProviderUsageBar: boolean;
}

export interface UiSidebarShelfState {
  settledShelfExpanded: boolean;
  snoozedShelfExpanded: boolean;
  sidebarV2ViewMode: SidebarThreadViewMode;
  sidebarV2GroupExpanded: Record<SidebarInboxGroup, boolean>;
}

export interface UiSidebarSectionState {
  agentsSectionExpanded: boolean;
  collapsedAgentEnvironmentIds: string[];
  threadsSectionExpanded: boolean;
}

/**
 * Whether an agent's header card is folded into the phone top bar as just its
 * avatar. One choice for every agent: it is about how much screen the reader
 * gives the header, not about any one agent.
 */
export interface UiAgentHeaderState {
  agentHeaderCollapsed: boolean;
}

/**
 * Whether the wide-desktop chat overview rail in the right gutter is folded
 * down to its restore button.
 */
export interface UiChatOverviewState {
  chatOverviewPanelCollapsed: boolean;
}

export interface UiState
  extends
    UiProjectState,
    UiThreadState,
    UiEndpointState,
    UiProviderUsageState,
    UiSidebarShelfState,
    UiSidebarSectionState,
    UiAgentHeaderState,
    UiChatOverviewState {}

const initialState: UiState = {
  projectExpandedById: {},
  projectOrder: [],
  threadLastVisitedAtById: {},
  threadChangedFilesExpandedById: {},
  threadPanelExpandedById: {},
  defaultAdvertisedEndpointKey: null,
  showProviderUsageBar: true,
  settledShelfExpanded: false,
  snoozedShelfExpanded: false,
  sidebarV2ViewMode: "simple",
  sidebarV2GroupExpanded: { ...DEFAULT_SIDEBAR_INBOX_GROUP_EXPANDED },
  agentsSectionExpanded: true,
  collapsedAgentEnvironmentIds: [],
  threadsSectionExpanded: true,
  agentHeaderCollapsed: false,
  chatOverviewPanelCollapsed: false,
};

const LEGACY_PROJECT_CWD_PREFERENCE_PREFIX = "legacy-project-cwd:";
const LEGACY_PROJECT_EXPANSION_DEFAULT_KEY = "legacy-project-expansion-default";
let legacyKeysCleanedUp = false;

export function legacyProjectCwdPreferenceKey(cwd: string): string {
  return `${LEGACY_PROJECT_CWD_PREFERENCE_PREFIX}${normalizeProjectPathForComparison(cwd)}`;
}

function sanitizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return [
    ...new Set(
      value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
    ),
  ];
}

function sanitizeBooleanRecord(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== "object") {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, boolean] => entry[0].length > 0 && typeof entry[1] === "boolean",
    ),
  );
}

function sanitizeTimestampRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] =>
        entry[0].length > 0 &&
        typeof entry[1] === "string" &&
        entry[1].length > 0 &&
        Number.isFinite(Date.parse(entry[1])),
    ),
  );
}

export function parsePersistedState(parsed: PersistedUiState): UiState {
  const projectExpandedById =
    parsed.projectExpandedById === undefined
      ? (() => {
          const migrated: Record<string, boolean> = {};
          const collapsedProjectCwds = sanitizeStringArray(parsed.collapsedProjectCwds);
          const expandedProjectCwds = sanitizeStringArray(parsed.expandedProjectCwds);
          for (const cwd of collapsedProjectCwds) {
            migrated[legacyProjectCwdPreferenceKey(cwd)] = false;
          }
          for (const cwd of expandedProjectCwds) {
            migrated[legacyProjectCwdPreferenceKey(cwd)] = true;
          }
          if (!Array.isArray(parsed.collapsedProjectCwds) && expandedProjectCwds.length > 0) {
            migrated[LEGACY_PROJECT_EXPANSION_DEFAULT_KEY] = false;
          }
          return migrated;
        })()
      : sanitizeBooleanRecord(parsed.projectExpandedById);
  const projectOrder =
    parsed.projectOrder === undefined
      ? sanitizeStringArray(parsed.projectOrderCwds).map(legacyProjectCwdPreferenceKey)
      : sanitizeStringArray(parsed.projectOrder);

  return {
    projectExpandedById,
    projectOrder,
    threadLastVisitedAtById: sanitizeTimestampRecord(parsed.threadLastVisitedAtById),
    threadPanelExpandedById: sanitizeNestedBooleanRecord(parsed.threadPanelExpandedById),
    threadChangedFilesExpandedById:
      parsed.threadChangedFilesExpansionVersion === THREAD_CHANGED_FILES_EXPANSION_VERSION
        ? sanitizePersistedThreadChangedFilesExpanded(parsed.threadChangedFilesExpandedById)
        : {},
    defaultAdvertisedEndpointKey:
      typeof parsed.defaultAdvertisedEndpointKey === "string" &&
      parsed.defaultAdvertisedEndpointKey.length > 0
        ? parsed.defaultAdvertisedEndpointKey
        : null,
    showProviderUsageBar: parsed.showProviderUsageBar !== false,
    settledShelfExpanded: parsed.settledShelfExpanded === true,
    snoozedShelfExpanded: parsed.snoozedShelfExpanded === true,
    sidebarV2ViewMode: sanitizeSidebarThreadViewMode(parsed.sidebarV2ViewMode),
    sidebarV2GroupExpanded: sanitizeSidebarInboxGroupExpanded(parsed.sidebarV2GroupExpanded),
    // Sidebar sections start open: absent means "never collapsed", not "collapsed".
    agentsSectionExpanded: parsed.agentsSectionExpanded !== false,
    collapsedAgentEnvironmentIds: sanitizeStringArray(parsed.collapsedAgentEnvironmentIds),
    threadsSectionExpanded: parsed.threadsSectionExpanded !== false,
    agentHeaderCollapsed: parsed.agentHeaderCollapsed === true,
    chatOverviewPanelCollapsed: parsed.chatOverviewPanelCollapsed === true,
  };
}

function readPersistedState(): UiState {
  if (typeof window === "undefined") {
    return initialState;
  }
  try {
    const raw = window.localStorage.getItem(PERSISTED_STATE_KEY);
    if (!raw) {
      for (const legacyKey of LEGACY_PERSISTED_STATE_KEYS) {
        const legacyRaw = window.localStorage.getItem(legacyKey);
        if (!legacyRaw) {
          continue;
        }
        return parsePersistedState(JSON.parse(legacyRaw) as PersistedUiState);
      }
      return initialState;
    }
    return parsePersistedState(JSON.parse(raw) as PersistedUiState);
  } catch {
    return initialState;
  }
}

/** Shared shape guard for `Record<threadId, Record<key, boolean>>` persistence. */
function sanitizeNestedBooleanRecord(value: unknown): Record<string, Record<string, boolean>> {
  if (!value || typeof value !== "object") return {};
  const next: Record<string, Record<string, boolean>> = {};
  for (const [threadId, entries] of Object.entries(value as Record<string, unknown>)) {
    if (!threadId || !entries || typeof entries !== "object") continue;
    const inner: Record<string, boolean> = {};
    for (const [key, expanded] of Object.entries(entries as Record<string, unknown>)) {
      if (key && typeof expanded === "boolean") inner[key] = expanded;
    }
    if (Object.keys(inner).length > 0) next[threadId] = inner;
  }
  return next;
}

function sanitizePersistedThreadChangedFilesExpanded(
  value: PersistedUiState["threadChangedFilesExpandedById"],
): Record<string, Record<string, boolean>> {
  if (!value || typeof value !== "object") {
    return {};
  }

  const nextState: Record<string, Record<string, boolean>> = {};
  for (const [threadId, turns] of Object.entries(value)) {
    if (!threadId || !turns || typeof turns !== "object") {
      continue;
    }

    const nextTurns: Record<string, boolean> = {};
    for (const [turnId, expanded] of Object.entries(turns)) {
      if (turnId && typeof expanded === "boolean") {
        nextTurns[turnId] = expanded;
      }
    }

    if (Object.keys(nextTurns).length > 0) {
      nextState[threadId] = nextTurns;
    }
  }

  return nextState;
}

export function persistState(state: UiState): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    const projectExpandedById = Object.fromEntries(
      Object.entries(state.projectExpandedById).filter(
        ([key]) => key !== LEGACY_PROJECT_EXPANSION_DEFAULT_KEY,
      ),
    );
    window.localStorage.setItem(
      PERSISTED_STATE_KEY,
      JSON.stringify({
        projectExpandedById,
        projectOrder: state.projectOrder,
        threadLastVisitedAtById: state.threadLastVisitedAtById,
        defaultAdvertisedEndpointKey: state.defaultAdvertisedEndpointKey,
        threadChangedFilesExpansionVersion: THREAD_CHANGED_FILES_EXPANSION_VERSION,
        threadChangedFilesExpandedById: state.threadChangedFilesExpandedById,
        threadPanelExpandedById: state.threadPanelExpandedById,
        showProviderUsageBar: state.showProviderUsageBar,
        settledShelfExpanded: state.settledShelfExpanded,
        snoozedShelfExpanded: state.snoozedShelfExpanded,
        sidebarV2ViewMode: state.sidebarV2ViewMode,
        sidebarV2GroupExpanded: state.sidebarV2GroupExpanded,
        agentsSectionExpanded: state.agentsSectionExpanded,
        collapsedAgentEnvironmentIds: state.collapsedAgentEnvironmentIds,
        threadsSectionExpanded: state.threadsSectionExpanded,
        agentHeaderCollapsed: state.agentHeaderCollapsed,
        chatOverviewPanelCollapsed: state.chatOverviewPanelCollapsed,
      } satisfies PersistedUiState),
    );
    if (!legacyKeysCleanedUp) {
      legacyKeysCleanedUp = true;
      for (const legacyKey of LEGACY_PERSISTED_STATE_KEYS) {
        window.localStorage.removeItem(legacyKey);
      }
    }
  } catch {
    // Ignore quota/storage errors to avoid breaking chat UX.
  }
}

const debouncedPersistState = new Debouncer(persistState, { wait: 500 });

export function markThreadVisited(state: UiState, threadId: string, visitedAt: string): UiState {
  const visitedAtMs = Date.parse(visitedAt);
  if (!Number.isFinite(visitedAtMs)) {
    return state;
  }
  const previousVisitedAt = state.threadLastVisitedAtById[threadId];
  const previousVisitedAtMs = previousVisitedAt ? Date.parse(previousVisitedAt) : NaN;
  if (
    Number.isFinite(previousVisitedAtMs) &&
    Number.isFinite(visitedAtMs) &&
    previousVisitedAtMs >= visitedAtMs
  ) {
    return state;
  }
  return {
    ...state,
    threadLastVisitedAtById: {
      ...state.threadLastVisitedAtById,
      [threadId]: visitedAt,
    },
  };
}

export function markThreadsVisited(
  state: UiState,
  entries: ReadonlyArray<{ readonly threadId: string; readonly visitedAt: string }>,
): UiState {
  if (entries.length === 0) {
    return state;
  }
  let nextMap: Record<string, string> | null = null;
  for (const { threadId, visitedAt } of entries) {
    const visitedAtMs = Date.parse(visitedAt);
    if (!Number.isFinite(visitedAtMs)) {
      continue;
    }
    const previousVisitedAt = (nextMap ?? state.threadLastVisitedAtById)[threadId];
    const previousVisitedAtMs = previousVisitedAt ? Date.parse(previousVisitedAt) : NaN;
    if (Number.isFinite(previousVisitedAtMs) && previousVisitedAtMs >= visitedAtMs) {
      continue;
    }
    nextMap ??= { ...state.threadLastVisitedAtById };
    nextMap[threadId] = visitedAt;
  }
  if (nextMap === null) {
    return state;
  }
  return {
    ...state,
    threadLastVisitedAtById: nextMap,
  };
}

export function markThreadUnread(
  state: UiState,
  threadId: string,
  latestTurnCompletedAt: string | null | undefined,
): UiState {
  if (!latestTurnCompletedAt) {
    return state;
  }
  const latestTurnCompletedAtMs = Date.parse(latestTurnCompletedAt);
  if (Number.isNaN(latestTurnCompletedAtMs)) {
    return state;
  }
  const unreadVisitedAt = new Date(latestTurnCompletedAtMs - 1).toISOString();
  if (state.threadLastVisitedAtById[threadId] === unreadVisitedAt) {
    return state;
  }
  return {
    ...state,
    threadLastVisitedAtById: {
      ...state.threadLastVisitedAtById,
      [threadId]: unreadVisitedAt,
    },
  };
}

export function setThreadChangedFilesExpanded(
  state: UiState,
  threadId: string,
  turnId: string,
  expanded: boolean,
): UiState {
  const currentThreadState = state.threadChangedFilesExpandedById[threadId] ?? {};
  if (currentThreadState[turnId] === expanded) {
    return state;
  }

  return {
    ...state,
    threadChangedFilesExpandedById: {
      ...state.threadChangedFilesExpandedById,
      [threadId]: {
        ...currentThreadState,
        [turnId]: expanded,
      },
    },
  };
}

/** Remember a thread's shelf as open or closed. Absent stays collapsed. */
export function setThreadPanelExpanded(
  state: UiState,
  threadId: string,
  panelId: string,
  expanded: boolean,
): UiState {
  const currentThreadState = state.threadPanelExpandedById[threadId] ?? {};
  if (currentThreadState[panelId] === expanded) {
    return state;
  }

  return {
    ...state,
    threadPanelExpandedById: {
      ...state.threadPanelExpandedById,
      [threadId]: {
        ...currentThreadState,
        [panelId]: expanded,
      },
    },
  };
}

export function setDefaultAdvertisedEndpointKey(state: UiState, key: string | null): UiState {
  const nextKey = key && key.length > 0 ? key : null;
  if (state.defaultAdvertisedEndpointKey === nextKey) {
    return state;
  }
  return {
    ...state,
    defaultAdvertisedEndpointKey: nextKey,
  };
}

export function resolveProjectExpanded(
  projectExpandedById: Readonly<Record<string, boolean>>,
  preferenceKeys: readonly string[],
): boolean {
  for (const key of preferenceKeys) {
    const expanded = projectExpandedById[key];
    if (expanded !== undefined) {
      return expanded;
    }
  }
  return projectExpandedById[LEGACY_PROJECT_EXPANSION_DEFAULT_KEY] ?? true;
}

export function setProjectExpanded(
  state: UiState,
  projectIds: string | readonly string[],
  expanded: boolean,
): UiState {
  const ids = typeof projectIds === "string" ? [projectIds] : projectIds;
  const nextEntries = ids.filter((projectId) => state.projectExpandedById[projectId] !== expanded);
  if (nextEntries.length === 0) {
    return state;
  }
  const projectExpandedById = { ...state.projectExpandedById };
  for (const projectId of nextEntries) {
    projectExpandedById[projectId] = expanded;
  }
  return {
    ...state,
    projectExpandedById,
  };
}

export function reorderProjects(
  state: UiState,
  currentProjectOrder: readonly string[],
  draggedProjectIds: readonly string[],
  targetProjectIds: readonly string[],
): UiState {
  if (draggedProjectIds.length === 0) {
    return state;
  }
  const draggedSet = new Set(draggedProjectIds);
  const targetSet = new Set(targetProjectIds);
  if (draggedProjectIds.every((id) => targetSet.has(id))) {
    return state;
  }

  const originalTargetIndex = currentProjectOrder.findIndex((id) => targetSet.has(id));
  if (originalTargetIndex < 0) {
    return state;
  }

  const projectOrder = [...currentProjectOrder];

  const removed: string[] = [];
  let draggedBeforeTarget = 0;
  for (let i = projectOrder.length - 1; i >= 0; i--) {
    if (draggedSet.has(projectOrder[i]!)) {
      removed.unshift(projectOrder.splice(i, 1)[0]!);
      if (i < originalTargetIndex) {
        draggedBeforeTarget++;
      }
    }
  }
  if (removed.length === 0) {
    return state;
  }

  const insertIndex = originalTargetIndex - Math.max(0, draggedBeforeTarget - 1);
  projectOrder.splice(insertIndex, 0, ...removed);
  return {
    ...state,
    projectOrder,
  };
}

export function setAgentEnvironmentCollapsed(
  state: UiState,
  environmentId: string,
  collapsed: boolean,
): UiState {
  const current = state.collapsedAgentEnvironmentIds;
  if (current.includes(environmentId) === collapsed) return state;
  return {
    ...state,
    collapsedAgentEnvironmentIds: collapsed
      ? [...current, environmentId]
      : current.filter((id) => id !== environmentId),
  };
}

interface UiStateStore extends UiState {
  markThreadVisited: (threadId: string, visitedAt: string) => void;
  markThreadsVisited: (
    entries: ReadonlyArray<{ readonly threadId: string; readonly visitedAt: string }>,
  ) => void;
  markThreadUnread: (threadId: string, latestTurnCompletedAt: string | null | undefined) => void;
  setThreadChangedFilesExpanded: (threadId: string, turnId: string, expanded: boolean) => void;
  setThreadPanelExpanded: (threadId: string, panelId: string, expanded: boolean) => void;
  setDefaultAdvertisedEndpointKey: (key: string | null) => void;
  setShowProviderUsageBar: (visible: boolean) => void;
  setSettledShelfExpanded: (expanded: boolean) => void;
  setSnoozedShelfExpanded: (expanded: boolean) => void;
  setSidebarV2ViewMode: (mode: SidebarThreadViewMode) => void;
  setSidebarV2GroupExpanded: (group: SidebarInboxGroup, expanded: boolean) => void;
  setAgentsSectionExpanded: (expanded: boolean) => void;
  setAgentEnvironmentCollapsed: (environmentId: string, collapsed: boolean) => void;
  setThreadsSectionExpanded: (expanded: boolean) => void;
  setAgentHeaderCollapsed: (collapsed: boolean) => void;
  setChatOverviewPanelCollapsed: (collapsed: boolean) => void;
  setProjectExpanded: (projectIds: string | readonly string[], expanded: boolean) => void;
  reorderProjects: (
    currentProjectOrder: readonly string[],
    draggedProjectIds: readonly string[],
    targetProjectIds: readonly string[],
  ) => void;
}

export const useUiStateStore = create<UiStateStore>((set) => ({
  ...readPersistedState(),
  markThreadVisited: (threadId, visitedAt) =>
    set((state) => markThreadVisited(state, threadId, visitedAt)),
  markThreadsVisited: (entries) => set((state) => markThreadsVisited(state, entries)),
  markThreadUnread: (threadId, latestTurnCompletedAt) =>
    set((state) => markThreadUnread(state, threadId, latestTurnCompletedAt)),
  setThreadChangedFilesExpanded: (threadId, turnId, expanded) =>
    set((state) => setThreadChangedFilesExpanded(state, threadId, turnId, expanded)),
  setThreadPanelExpanded: (threadId, panelId, expanded) =>
    set((state) => setThreadPanelExpanded(state, threadId, panelId, expanded)),
  setDefaultAdvertisedEndpointKey: (key) =>
    set((state) => setDefaultAdvertisedEndpointKey(state, key)),
  setShowProviderUsageBar: (visible) =>
    set((state) =>
      state.showProviderUsageBar === visible ? state : { ...state, showProviderUsageBar: visible },
    ),
  setSettledShelfExpanded: (expanded) =>
    set((state) =>
      state.settledShelfExpanded === expanded
        ? state
        : { ...state, settledShelfExpanded: expanded },
    ),
  setSnoozedShelfExpanded: (expanded) =>
    set((state) =>
      state.snoozedShelfExpanded === expanded
        ? state
        : { ...state, snoozedShelfExpanded: expanded },
    ),
  setSidebarV2ViewMode: (mode) =>
    set((state) =>
      state.sidebarV2ViewMode === mode ? state : { ...state, sidebarV2ViewMode: mode },
    ),
  setSidebarV2GroupExpanded: (group, expanded) =>
    set((state) =>
      state.sidebarV2GroupExpanded[group] === expanded
        ? state
        : {
            ...state,
            sidebarV2GroupExpanded: {
              ...state.sidebarV2GroupExpanded,
              [group]: expanded,
            },
          },
    ),
  setAgentsSectionExpanded: (expanded) =>
    set((state) =>
      state.agentsSectionExpanded === expanded
        ? state
        : { ...state, agentsSectionExpanded: expanded },
    ),
  setAgentEnvironmentCollapsed: (environmentId, collapsed) =>
    set((state) => setAgentEnvironmentCollapsed(state, environmentId, collapsed)),
  setThreadsSectionExpanded: (expanded) =>
    set((state) =>
      state.threadsSectionExpanded === expanded
        ? state
        : { ...state, threadsSectionExpanded: expanded },
    ),
  setAgentHeaderCollapsed: (collapsed) =>
    set((state) =>
      state.agentHeaderCollapsed === collapsed
        ? state
        : { ...state, agentHeaderCollapsed: collapsed },
    ),
  setChatOverviewPanelCollapsed: (collapsed) =>
    set((state) =>
      state.chatOverviewPanelCollapsed === collapsed
        ? state
        : { ...state, chatOverviewPanelCollapsed: collapsed },
    ),
  setProjectExpanded: (projectIds, expanded) =>
    set((state) => setProjectExpanded(state, projectIds, expanded)),
  reorderProjects: (currentProjectOrder, draggedProjectIds, targetProjectIds) =>
    set((state) =>
      reorderProjects(state, currentProjectOrder, draggedProjectIds, targetProjectIds),
    ),
}));

useUiStateStore.subscribe((state) => debouncedPersistState.maybeExecute(state));

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("beforeunload", () => {
    debouncedPersistState.flush();
  });
}
