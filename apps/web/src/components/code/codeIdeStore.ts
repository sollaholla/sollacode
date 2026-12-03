import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
} from "@t3tools/shared/path";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "~/lib/storage";

import type { CodeLanguageId } from "./languageRegistry";

export type CodeSidebarView = "explorer" | "search" | "git" | "outline" | "debug";
export type CodeBottomPanelTab = "problems" | "console";
export type CodeBlameDisplayMode = "inline" | "gutter";

export interface CodeBreakpoint {
  readonly id: string;
  readonly relativePath: string;
  readonly line: number;
  readonly enabled: boolean;
  readonly condition?: string | undefined;
  readonly logMessage?: string | undefined;
}

export interface CodeRevealTarget {
  readonly relativePath: string;
  readonly line: number;
  readonly column?: number | undefined;
  readonly requestId: number;
}

export interface ThreadCodeIdeState {
  readonly openTabs: ReadonlyArray<string>;
  readonly activeTabPath: string | null;
  /** Optional per-thread external folder root overriding the project workspace root. */
  readonly customRootPath: string | null;
  readonly sidebarOpen: boolean;
  readonly sidebarView: CodeSidebarView;
  readonly sidebarWidth: number;
  readonly bottomPanelOpen: boolean;
  readonly bottomPanelTab: CodeBottomPanelTab;
  readonly bottomPanelHeight: number;
  readonly blameEnabled: boolean;
  readonly blameDisplayMode: CodeBlameDisplayMode;
  readonly languageOverrides: Readonly<Record<string, CodeLanguageId>>;
}

export const DEFAULT_THREAD_CODE_IDE_STATE: ThreadCodeIdeState = {
  openTabs: [],
  activeTabPath: null,
  customRootPath: null,
  sidebarOpen: true,
  sidebarView: "explorer",
  sidebarWidth: 236,
  bottomPanelOpen: false,
  bottomPanelTab: "problems",
  bottomPanelHeight: 196,
  blameEnabled: true,
  blameDisplayMode: "inline",
  languageOverrides: {},
};

const CODE_IDE_STORAGE_KEY = "t3code:code-ide-state:v1";
const MIN_SIDEBAR_WIDTH = 160;
const MAX_SIDEBAR_WIDTH = 440;
const MIN_BOTTOM_PANEL_HEIGHT = 110;
const MAX_BOTTOM_PANEL_HEIGHT = 440;
const MAX_RECENT_EXTERNAL_FOLDERS = 8;

export function normalizeExternalFolderPath(rawPath: string | null | undefined): string | null {
  if (!rawPath) return null;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return null;
  // Reject bare UNC prefix "\\" with no server/share.
  if (/^\\+$/.test(trimmed)) return null;
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed}/`;
  const normalized = normalizeProjectPathForDispatch(trimmed);
  return normalized.length > 0 ? normalized : null;
}

export function isSameWorkspaceRoot(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const normA = normalizeExternalFolderPath(a);
  const normB = normalizeExternalFolderPath(b);
  if (normA === null || normB === null) return normA === normB;
  return normalizeProjectPathForComparison(normA) === normalizeProjectPathForComparison(normB);
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.round(Math.max(min, Math.min(max, value)));
}

function breakpointId(relativePath: string, line: number): string {
  return `${relativePath}:${line}`;
}

interface CodeIdeStoreState {
  byThreadKey: Record<string, ThreadCodeIdeState>;
  breakpointsByWorkspaceKey: Record<string, ReadonlyArray<CodeBreakpoint>>;
  recentExternalFoldersByEnvId: Record<string, ReadonlyArray<string>>;
  /** Transient reveal requests (line/col jump); not persisted. */
  pendingRevealByThreadKey: Record<string, CodeRevealTarget>;
  openFile: (
    ref: ScopedThreadRef,
    relativePath: string,
    reveal?: { readonly line?: number; readonly column?: number },
  ) => void;
  setCustomRootPath: (
    ref: ScopedThreadRef,
    environmentId: EnvironmentId,
    folderPath: string | null,
    projectCwd?: string | null,
  ) => void;
  clearPendingReveal: (ref: ScopedThreadRef, requestId: number) => void;
  setActiveTab: (ref: ScopedThreadRef, relativePath: string) => void;
  closeTab: (ref: ScopedThreadRef, relativePath: string) => void;
  closeOtherTabs: (ref: ScopedThreadRef, keepRelativePath: string) => void;
  closeAllTabs: (ref: ScopedThreadRef) => void;
  retargetPath: (ref: ScopedThreadRef, fromRelativePath: string, toRelativePath: string) => void;
  removePath: (ref: ScopedThreadRef, deletedRelativePath: string) => void;
  setSidebarOpen: (ref: ScopedThreadRef, open: boolean) => void;
  setSidebarView: (ref: ScopedThreadRef, view: CodeSidebarView) => void;
  toggleSidebarView: (ref: ScopedThreadRef, view: CodeSidebarView) => void;
  setSidebarWidth: (ref: ScopedThreadRef, width: number) => void;
  setBottomPanelOpen: (ref: ScopedThreadRef, open: boolean) => void;
  setBottomPanelTab: (ref: ScopedThreadRef, tab: CodeBottomPanelTab) => void;
  setBottomPanelHeight: (ref: ScopedThreadRef, height: number) => void;
  toggleBlame: (ref: ScopedThreadRef) => void;
  setBlameDisplayMode: (ref: ScopedThreadRef, mode: CodeBlameDisplayMode) => void;
  setLanguageOverride: (
    ref: ScopedThreadRef,
    relativePath: string,
    languageId: CodeLanguageId | null,
  ) => void;
  toggleBreakpoint: (workspaceKey: string, relativePath: string, line: number) => void;
  setBreakpointCondition: (
    workspaceKey: string,
    relativePath: string,
    line: number,
    condition: string,
  ) => void;
  toggleBreakpointEnabled: (workspaceKey: string, id: string) => void;
  removeBreakpoint: (workspaceKey: string, id: string) => void;
  retargetWorkspaceBreakpoints: (
    workspaceKey: string,
    fromRelativePath: string,
    toRelativePath: string,
  ) => void;
  removeWorkspaceBreakpoints: (workspaceKey: string, deletedRelativePath: string) => void;
  clearWorkspaceBreakpoints: (workspaceKey: string) => void;
}

function hydrateThreadIde(stored: Partial<ThreadCodeIdeState> | undefined): ThreadCodeIdeState {
  if (!stored) return DEFAULT_THREAD_CODE_IDE_STATE;
  if (stored.customRootPath !== undefined) {
    return stored as ThreadCodeIdeState;
  }
  return {
    ...DEFAULT_THREAD_CODE_IDE_STATE,
    ...stored,
    customRootPath: null,
  };
}

function updateThreadIde(
  byThreadKey: Record<string, ThreadCodeIdeState>,
  threadKey: string,
  updater: (current: ThreadCodeIdeState) => ThreadCodeIdeState,
): Record<string, ThreadCodeIdeState> {
  const current = hydrateThreadIde(byThreadKey[threadKey]);
  const next = updater(current);
  if (next === current) return byThreadKey;
  return { ...byThreadKey, [threadKey]: next };
}

function rewritePathPrefix(path: string, fromPrefix: string, toPrefix: string): string {
  if (path === fromPrefix) return toPrefix;
  if (path.startsWith(`${fromPrefix}/`)) {
    return `${toPrefix}/${path.slice(fromPrefix.length + 1)}`;
  }
  return path;
}

function matchesPathOrDescendant(path: string, target: string): boolean {
  return path === target || path.startsWith(`${target}/`);
}

let revealSeq = 1;

export const useCodeIdeStore = create<CodeIdeStoreState>()(
  persist(
    (set) => ({
      byThreadKey: {},
      breakpointsByWorkspaceKey: {},
      recentExternalFoldersByEnvId: {},
      pendingRevealByThreadKey: {},
      openFile: (ref, relativePath, reveal) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const byThreadKey = updateThreadIde(state.byThreadKey, threadKey, (current) => {
            const openTabs = current.openTabs.includes(relativePath)
              ? current.openTabs
              : [...current.openTabs, relativePath];
            return {
              ...current,
              openTabs,
              activeTabPath: relativePath,
            };
          });
          if (reveal?.line !== undefined && Number.isFinite(reveal.line)) {
            const line = Math.max(1, Math.trunc(reveal.line));
            const column =
              reveal.column !== undefined && Number.isFinite(reveal.column)
                ? Math.max(1, Math.trunc(reveal.column))
                : undefined;
            revealSeq += 1;
            return {
              byThreadKey,
              pendingRevealByThreadKey: {
                ...state.pendingRevealByThreadKey,
                [threadKey]: {
                  relativePath,
                  line,
                  ...(column !== undefined ? { column } : {}),
                  requestId: revealSeq,
                },
              },
            };
          }
          return { byThreadKey };
        }),
      setCustomRootPath: (ref, environmentId, folderPath, projectCwd) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const normalized = normalizeExternalFolderPath(folderPath);
          const nextCustomRoot =
            normalized !== null && projectCwd && isSameWorkspaceRoot(normalized, projectCwd)
              ? null
              : normalized;
          const current = hydrateThreadIde(state.byThreadKey[threadKey]);
          const changed = !isSameWorkspaceRoot(current.customRootPath, nextCustomRoot);

          const byThreadKey = changed
            ? {
                ...state.byThreadKey,
                [threadKey]: {
                  ...current,
                  customRootPath: nextCustomRoot,
                  // Open tabs and language overrides are relative to the active root; reset when changing roots.
                  openTabs: [],
                  activeTabPath: null,
                  languageOverrides: {},
                },
              }
            : state.byThreadKey;

          const existingRecent = state.recentExternalFoldersByEnvId[environmentId] ?? [];
          const nextRecent =
            nextCustomRoot !== null
              ? [
                  nextCustomRoot,
                  ...existingRecent.filter((entry) => !isSameWorkspaceRoot(entry, nextCustomRoot)),
                ].slice(0, MAX_RECENT_EXTERNAL_FOLDERS)
              : existingRecent;
          const recentExternalFoldersByEnvId =
            nextCustomRoot !== null
              ? {
                  ...state.recentExternalFoldersByEnvId,
                  [environmentId]: nextRecent,
                }
              : state.recentExternalFoldersByEnvId;

          if (changed && state.pendingRevealByThreadKey[threadKey]) {
            const { [threadKey]: _removed, ...restPending } = state.pendingRevealByThreadKey;
            return {
              byThreadKey,
              recentExternalFoldersByEnvId,
              pendingRevealByThreadKey: restPending,
            };
          }

          return { byThreadKey, recentExternalFoldersByEnvId };
        }),
      clearPendingReveal: (ref, requestId) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const current = state.pendingRevealByThreadKey[threadKey];
          if (!current || current.requestId !== requestId) return state;
          const { [threadKey]: _removed, ...rest } = state.pendingRevealByThreadKey;
          return { pendingRevealByThreadKey: rest };
        }),
      setActiveTab: (ref, relativePath) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) => {
            if (
              !current.openTabs.includes(relativePath) ||
              current.activeTabPath === relativePath
            ) {
              return current;
            }
            return { ...current, activeTabPath: relativePath };
          }),
        })),
      closeTab: (ref, relativePath) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const index = current.openTabs.indexOf(relativePath);
            if (index < 0) return current;
            const openTabs = current.openTabs.filter((tab) => tab !== relativePath);
            const activeTabPath =
              current.activeTabPath === relativePath
                ? (openTabs[Math.min(index, openTabs.length - 1)] ?? null)
                : current.activeTabPath;
            return { ...current, openTabs, activeTabPath };
          }),
        })),
      closeOtherTabs: (ref, keepRelativePath) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) => {
            if (!current.openTabs.includes(keepRelativePath)) return current;
            return {
              ...current,
              openTabs: [keepRelativePath],
              activeTabPath: keepRelativePath,
            };
          }),
        })),
      closeAllTabs: (ref) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) =>
            current.openTabs.length === 0
              ? current
              : { ...current, openTabs: [], activeTabPath: null },
          ),
        })),
      retargetPath: (ref, fromRelativePath, toRelativePath) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const nextTabs: string[] = [];
            for (const tab of current.openTabs) {
              const rewritten = rewritePathPrefix(tab, fromRelativePath, toRelativePath);
              if (!nextTabs.includes(rewritten)) {
                nextTabs.push(rewritten);
              }
            }
            const activeTabPath = current.activeTabPath
              ? rewritePathPrefix(current.activeTabPath, fromRelativePath, toRelativePath)
              : null;
            const languageOverrides: Record<string, CodeLanguageId> = {};
            for (const [key, value] of Object.entries(current.languageOverrides)) {
              languageOverrides[rewritePathPrefix(key, fromRelativePath, toRelativePath)] = value;
            }
            return {
              ...current,
              openTabs: nextTabs,
              activeTabPath,
              languageOverrides,
            };
          }),
        })),
      removePath: (ref, deletedRelativePath) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const openTabs = current.openTabs.filter(
              (tab) => !matchesPathOrDescendant(tab, deletedRelativePath),
            );
            const activeRemoved =
              current.activeTabPath !== null &&
              matchesPathOrDescendant(current.activeTabPath, deletedRelativePath);
            const activeTabPath = activeRemoved ? (openTabs.at(-1) ?? null) : current.activeTabPath;
            const languageOverrides: Record<string, CodeLanguageId> = {};
            for (const [key, value] of Object.entries(current.languageOverrides)) {
              if (!matchesPathOrDescendant(key, deletedRelativePath)) {
                languageOverrides[key] = value;
              }
            }
            return { ...current, openTabs, activeTabPath, languageOverrides };
          }),
        })),
      setSidebarOpen: (ref, open) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) =>
            current.sidebarOpen === open ? current : { ...current, sidebarOpen: open },
          ),
        })),
      setSidebarView: (ref, view) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) => ({
            ...current,
            sidebarOpen: true,
            sidebarView: view,
          })),
        })),
      toggleSidebarView: (ref, view) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) =>
            current.sidebarOpen && current.sidebarView === view
              ? { ...current, sidebarOpen: false }
              : { ...current, sidebarOpen: true, sidebarView: view },
          ),
        })),
      setSidebarWidth: (ref, width) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) => ({
            ...current,
            sidebarWidth: clamp(width, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH),
          })),
        })),
      setBottomPanelOpen: (ref, open) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) =>
            current.bottomPanelOpen === open ? current : { ...current, bottomPanelOpen: open },
          ),
        })),
      setBottomPanelTab: (ref, tab) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) => ({
            ...current,
            bottomPanelOpen: true,
            bottomPanelTab: tab,
          })),
        })),
      setBottomPanelHeight: (ref, height) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) => ({
            ...current,
            bottomPanelHeight: clamp(height, MIN_BOTTOM_PANEL_HEIGHT, MAX_BOTTOM_PANEL_HEIGHT),
          })),
        })),
      toggleBlame: (ref) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) => ({
            ...current,
            blameEnabled: !current.blameEnabled,
          })),
        })),
      setBlameDisplayMode: (ref, mode) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) => ({
            ...current,
            blameEnabled: true,
            blameDisplayMode: mode,
          })),
        })),
      setLanguageOverride: (ref, relativePath, languageId) =>
        set((state) => ({
          byThreadKey: updateThreadIde(state.byThreadKey, scopedThreadKey(ref), (current) => {
            const nextOverrides = { ...current.languageOverrides };
            if (languageId === null) {
              delete nextOverrides[relativePath];
            } else {
              nextOverrides[relativePath] = languageId;
            }
            return { ...current, languageOverrides: nextOverrides };
          }),
        })),
      toggleBreakpoint: (workspaceKey, relativePath, line) =>
        set((state) => {
          const normalizedLine = Math.max(1, Math.trunc(line));
          const id = breakpointId(relativePath, normalizedLine);
          const existing = state.breakpointsByWorkspaceKey[workspaceKey] ?? [];
          const hasExisting = existing.some((bp) => bp.id === id);
          const next = hasExisting
            ? existing.filter((bp) => bp.id !== id)
            : [...existing, { id, relativePath, line: normalizedLine, enabled: true }].toSorted(
                (a, b) =>
                  a.relativePath === b.relativePath
                    ? a.line - b.line
                    : a.relativePath.localeCompare(b.relativePath),
              );
          return {
            breakpointsByWorkspaceKey: {
              ...state.breakpointsByWorkspaceKey,
              [workspaceKey]: next,
            },
          };
        }),
      setBreakpointCondition: (workspaceKey, relativePath, line, condition) =>
        set((state) => {
          const normalizedLine = Math.max(1, Math.trunc(line));
          const id = breakpointId(relativePath, normalizedLine);
          const trimmed = condition.trim();
          const existing = state.breakpointsByWorkspaceKey[workspaceKey] ?? [];
          const hasExisting = existing.some((bp) => bp.id === id);
          const next = hasExisting
            ? existing.map((bp) =>
                bp.id === id ? { ...bp, condition: trimmed.length > 0 ? trimmed : undefined } : bp,
              )
            : [
                ...existing,
                {
                  id,
                  relativePath,
                  line: normalizedLine,
                  enabled: true,
                  ...(trimmed.length > 0 ? { condition: trimmed } : {}),
                },
              ];
          return {
            breakpointsByWorkspaceKey: {
              ...state.breakpointsByWorkspaceKey,
              [workspaceKey]: next,
            },
          };
        }),
      toggleBreakpointEnabled: (workspaceKey, id) =>
        set((state) => {
          const existing = state.breakpointsByWorkspaceKey[workspaceKey] ?? [];
          return {
            breakpointsByWorkspaceKey: {
              ...state.breakpointsByWorkspaceKey,
              [workspaceKey]: existing.map((bp) =>
                bp.id === id ? { ...bp, enabled: !bp.enabled } : bp,
              ),
            },
          };
        }),
      removeBreakpoint: (workspaceKey, id) =>
        set((state) => {
          const existing = state.breakpointsByWorkspaceKey[workspaceKey] ?? [];
          return {
            breakpointsByWorkspaceKey: {
              ...state.breakpointsByWorkspaceKey,
              [workspaceKey]: existing.filter((bp) => bp.id !== id),
            },
          };
        }),
      retargetWorkspaceBreakpoints: (workspaceKey, fromRelativePath, toRelativePath) =>
        set((state) => {
          const existing = state.breakpointsByWorkspaceKey[workspaceKey];
          if (!existing || existing.length === 0) return state;
          const seen = new Set<string>();
          const next: CodeBreakpoint[] = [];
          for (const bp of existing) {
            const relativePath = rewritePathPrefix(
              bp.relativePath,
              fromRelativePath,
              toRelativePath,
            );
            const id = breakpointId(relativePath, bp.line);
            if (seen.has(id)) continue;
            seen.add(id);
            next.push({ ...bp, id, relativePath });
          }
          return {
            breakpointsByWorkspaceKey: {
              ...state.breakpointsByWorkspaceKey,
              [workspaceKey]: next,
            },
          };
        }),
      removeWorkspaceBreakpoints: (workspaceKey, deletedRelativePath) =>
        set((state) => {
          const existing = state.breakpointsByWorkspaceKey[workspaceKey];
          if (!existing || existing.length === 0) return state;
          const next = existing.filter(
            (bp) => !matchesPathOrDescendant(bp.relativePath, deletedRelativePath),
          );
          if (next.length === existing.length) return state;
          return {
            breakpointsByWorkspaceKey: {
              ...state.breakpointsByWorkspaceKey,
              [workspaceKey]: next,
            },
          };
        }),
      clearWorkspaceBreakpoints: (workspaceKey) =>
        set((state) => ({
          breakpointsByWorkspaceKey: {
            ...state.breakpointsByWorkspaceKey,
            [workspaceKey]: [],
          },
        })),
    }),
    {
      name: CODE_IDE_STORAGE_KEY,
      version: 2,
      migrate: (persistedState: unknown) => {
        if (typeof persistedState !== "object" || persistedState === null) {
          return persistedState;
        }
        const raw = persistedState as {
          byThreadKey?: Record<string, Partial<ThreadCodeIdeState>>;
          breakpointsByWorkspaceKey?: Record<string, ReadonlyArray<CodeBreakpoint>>;
          recentExternalFoldersByEnvId?: Record<string, ReadonlyArray<string>>;
        };
        const migratedThreads: Record<string, ThreadCodeIdeState> = {};
        if (raw.byThreadKey && typeof raw.byThreadKey === "object") {
          for (const [key, entry] of Object.entries(raw.byThreadKey)) {
            migratedThreads[key] = hydrateThreadIde(entry);
          }
        }
        return {
          ...raw,
          byThreadKey: migratedThreads,
          recentExternalFoldersByEnvId: raw.recentExternalFoldersByEnvId ?? {},
        };
      },
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({
        byThreadKey: state.byThreadKey,
        breakpointsByWorkspaceKey: state.breakpointsByWorkspaceKey,
        recentExternalFoldersByEnvId: state.recentExternalFoldersByEnvId,
      }),
    },
  ),
);

export function selectThreadCodeIdeState(
  byThreadKey: Record<string, ThreadCodeIdeState>,
  ref: ScopedThreadRef | null | undefined,
): ThreadCodeIdeState {
  if (!ref) return DEFAULT_THREAD_CODE_IDE_STATE;
  return byThreadKey[scopedThreadKey(ref)] ?? DEFAULT_THREAD_CODE_IDE_STATE;
}
