import {
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScopedProjectRef,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "../types";
import {
  type ComposerDraftStoreGet,
  type ComposerDraftStoreSet,
  type ComposerDraftStoreState,
  DraftId,
  type DraftSessionState,
  type DraftThreadEnvMode,
  type DraftThreadState,
  type ProjectDraftSession,
  composerTargetKey,
  getComposerDraftState,
  logicalProjectDraftKey,
  projectDraftKey,
  resolveComposerDraftKey,
  revokeDraftThreadPreviewUrls,
} from "./composerDraftTypes";

function isComposerThreadKeyInUse(mappings: Record<string, string>, threadKey: string): boolean {
  return Object.values(mappings).includes(threadKey);
}

function toProjectDraftSession(
  draftId: DraftId,
  draftSession: DraftSessionState,
): ProjectDraftSession {
  return {
    draftId,
    ...draftSession,
  };
}

function createDraftThreadState(
  projectRef: ScopedProjectRef,
  threadId: ThreadId,
  logicalProjectKey: string,
  existingThread: DraftThreadState | undefined,
  options?: {
    threadId?: ThreadId;
    branch?: string | null;
    worktreePath?: string | null;
    createdAt?: string;
    envMode?: DraftThreadEnvMode;
    startFromOrigin?: boolean;
    runtimeMode?: RuntimeMode;
    interactionMode?: ProviderInteractionMode;
  },
): DraftThreadState {
  // A project change (including switching environments within a logical
  // project) invalidates machine-specific context: the branch may not exist
  // there and the worktree path certainly doesn't. The user's *intent* —
  // env mode and start-from-origin — is machine-independent and carries.
  const projectChanged =
    existingThread !== undefined &&
    (existingThread.environmentId !== projectRef.environmentId ||
      existingThread.projectId !== projectRef.projectId);
  const nextWorktreePath =
    options?.worktreePath === undefined
      ? projectChanged
        ? null
        : (existingThread?.worktreePath ?? null)
      : (options.worktreePath ?? null);
  const nextBranch =
    options?.branch === undefined
      ? projectChanged
        ? null
        : (existingThread?.branch ?? null)
      : (options.branch ?? null);
  const nextStartFromOrigin =
    options?.startFromOrigin === undefined
      ? (existingThread?.startFromOrigin ?? false)
      : options.startFromOrigin;
  return {
    threadId,
    environmentId: projectRef.environmentId,
    projectId: projectRef.projectId,
    logicalProjectKey,
    createdAt: options?.createdAt ?? existingThread?.createdAt ?? new Date().toISOString(),
    runtimeMode: options?.runtimeMode ?? existingThread?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
    interactionMode:
      options?.interactionMode ?? existingThread?.interactionMode ?? DEFAULT_INTERACTION_MODE,
    branch: nextBranch,
    worktreePath: nextWorktreePath,
    envMode:
      options?.envMode ?? (nextWorktreePath ? "worktree" : (existingThread?.envMode ?? "local")),
    startFromOrigin: nextStartFromOrigin,
    promotedTo: null,
  };
}

function scopedThreadRefsEqual(
  left: ScopedThreadRef | null | undefined,
  right: ScopedThreadRef | null | undefined,
): boolean {
  if (!left || !right) {
    return left === right;
  }
  return left.environmentId === right.environmentId && left.threadId === right.threadId;
}

function isDraftThreadPromoting(draftThread: DraftThreadState | null | undefined): boolean {
  return draftThread?.promotedTo !== null && draftThread?.promotedTo !== undefined;
}

function draftThreadsEqual(left: DraftThreadState | undefined, right: DraftThreadState): boolean {
  return (
    !!left &&
    left.threadId === right.threadId &&
    left.environmentId === right.environmentId &&
    left.projectId === right.projectId &&
    left.logicalProjectKey === right.logicalProjectKey &&
    left.createdAt === right.createdAt &&
    left.runtimeMode === right.runtimeMode &&
    left.interactionMode === right.interactionMode &&
    left.branch === right.branch &&
    left.worktreePath === right.worktreePath &&
    left.envMode === right.envMode &&
    left.startFromOrigin === right.startFromOrigin &&
    scopedThreadRefsEqual(left.promotedTo, right.promotedTo)
  );
}

function removeDraftThreadReferences(
  state: Pick<
    ComposerDraftStoreState,
    | "draftThreadsByThreadKey"
    | "draftsByThreadKey"
    | "logicalProjectDraftThreadKeyByLogicalProjectKey"
  >,
  threadKey: string,
  composerDestination?: ScopedThreadRef,
): Pick<
  ComposerDraftStoreState,
  | "draftThreadsByThreadKey"
  | "draftsByThreadKey"
  | "logicalProjectDraftThreadKeyByLogicalProjectKey"
> {
  const nextLogicalMappings = Object.fromEntries(
    Object.entries(state.logicalProjectDraftThreadKeyByLogicalProjectKey).filter(
      ([, draftThreadKey]) => draftThreadKey !== threadKey,
    ),
  ) as Record<string, string>;
  const { [threadKey]: _removedDraftThread, ...restDraftThreadsByThreadKey } =
    state.draftThreadsByThreadKey;
  const { [threadKey]: removedComposerDraft, ...restDraftsByThreadKey } = state.draftsByThreadKey;
  if (composerDestination && removedComposerDraft) {
    restDraftsByThreadKey[composerTargetKey(composerDestination)] = removedComposerDraft;
  } else {
    revokeDraftThreadPreviewUrls(removedComposerDraft);
  }
  return {
    draftsByThreadKey: restDraftsByThreadKey,
    draftThreadsByThreadKey: restDraftThreadsByThreadKey,
    logicalProjectDraftThreadKeyByLogicalProjectKey: nextLogicalMappings,
  };
}

export type ComposerDraftSessionActions = Pick<
  ComposerDraftStoreState,
  | "getComposerDraft"
  | "getDraftThreadByLogicalProjectKey"
  | "getDraftSessionByLogicalProjectKey"
  | "getDraftThreadByProjectRef"
  | "getDraftSessionByProjectRef"
  | "getDraftSession"
  | "getDraftSessionByRef"
  | "getDraftThreadByRef"
  | "getDraftThread"
  | "listDraftThreadKeys"
  | "hasDraftThreadsInEnvironment"
  | "setLogicalProjectDraftThreadId"
  | "setProjectDraftThreadId"
  | "setDraftThreadContext"
  | "clearProjectDraftThreadId"
  | "clearProjectDraftThreadById"
  | "markDraftThreadPromoting"
  | "finalizePromotedDraftThread"
  | "clearDraftThread"
>;

export function createComposerDraftSessionActions(
  set: ComposerDraftStoreSet,
  get: ComposerDraftStoreGet,
): ComposerDraftSessionActions {
  return {
    getComposerDraft: (target) => getComposerDraftState(get(), target),
    getDraftThreadByLogicalProjectKey: (logicalProjectKey) => {
      return get().getDraftSessionByLogicalProjectKey(logicalProjectKey);
    },
    getDraftSessionByLogicalProjectKey: (logicalProjectKey) => {
      const normalizedLogicalProjectKey = logicalProjectDraftKey(logicalProjectKey);
      if (normalizedLogicalProjectKey.length === 0) {
        return null;
      }
      const draftId =
        get().logicalProjectDraftThreadKeyByLogicalProjectKey[normalizedLogicalProjectKey];
      if (!draftId) {
        return null;
      }
      const draftThread = get().draftThreadsByThreadKey[draftId];
      if (!draftThread || isDraftThreadPromoting(draftThread)) {
        return null;
      }
      return toProjectDraftSession(DraftId.make(draftId), draftThread);
    },
    getDraftThreadByProjectRef: (projectRef) => {
      return get().getDraftSessionByProjectRef(projectRef);
    },
    getDraftSessionByProjectRef: (projectRef) => {
      for (const [draftId, draftThread] of Object.entries(get().draftThreadsByThreadKey)) {
        if (isDraftThreadPromoting(draftThread)) {
          continue;
        }
        if (
          draftThread.projectId === projectRef.projectId &&
          draftThread.environmentId === projectRef.environmentId
        ) {
          return toProjectDraftSession(DraftId.make(draftId), draftThread);
        }
      }
      return null;
    },
    getDraftSession: (draftId) => get().draftThreadsByThreadKey[draftId] ?? null,
    getDraftSessionByRef: (threadRef) => {
      for (const draftSession of Object.values(get().draftThreadsByThreadKey)) {
        if (
          draftSession.environmentId === threadRef.environmentId &&
          draftSession.threadId === threadRef.threadId
        ) {
          return draftSession;
        }
      }
      return null;
    },
    getDraftThread: (threadRef) => {
      if (typeof threadRef === "string") {
        return get().getDraftSession(DraftId.make(threadRef));
      }
      return get().getDraftSessionByRef(threadRef);
    },
    getDraftThreadByRef: (threadRef) => {
      return get().getDraftSessionByRef(threadRef);
    },
    listDraftThreadKeys: () =>
      Object.values(get().draftThreadsByThreadKey).map((draftThread) =>
        scopedThreadKey(scopeThreadRef(draftThread.environmentId, draftThread.threadId)),
      ),
    hasDraftThreadsInEnvironment: (environmentId) =>
      Object.values(get().draftThreadsByThreadKey).some(
        (draftThread) => draftThread.environmentId === environmentId,
      ),
    setLogicalProjectDraftThreadId: (logicalProjectKey, projectRef, draftId, options) => {
      const normalizedLogicalProjectKey = logicalProjectDraftKey(logicalProjectKey);
      if (normalizedLogicalProjectKey.length === 0 || draftId.length === 0) {
        return;
      }
      set((state) => {
        const existingThread = state.draftThreadsByThreadKey[draftId];
        const previousThreadKeyForLogicalProject =
          state.logicalProjectDraftThreadKeyByLogicalProjectKey[normalizedLogicalProjectKey];
        const nextDraftThread = createDraftThreadState(
          projectRef,
          options?.threadId ?? existingThread?.threadId ?? ThreadId.make(draftId),
          normalizedLogicalProjectKey,
          existingThread,
          options,
        );
        const hasSameLogicalMapping = previousThreadKeyForLogicalProject === draftId;
        if (hasSameLogicalMapping && draftThreadsEqual(existingThread, nextDraftThread)) {
          return state;
        }
        const nextLogicalProjectDraftThreadKeyByLogicalProjectKey: Record<string, string> = {
          ...state.logicalProjectDraftThreadKeyByLogicalProjectKey,
          [normalizedLogicalProjectKey]: draftId,
        };
        const nextDraftThreadsByThreadKey: Record<string, DraftThreadState> = {
          ...state.draftThreadsByThreadKey,
          [draftId]: nextDraftThread,
        };
        let nextDraftsByThreadKey = state.draftsByThreadKey;
        const previousDraftThread =
          previousThreadKeyForLogicalProject === undefined
            ? undefined
            : nextDraftThreadsByThreadKey[previousThreadKeyForLogicalProject];
        if (
          previousThreadKeyForLogicalProject &&
          previousThreadKeyForLogicalProject !== draftId &&
          !isComposerThreadKeyInUse(
            nextLogicalProjectDraftThreadKeyByLogicalProjectKey,
            previousThreadKeyForLogicalProject,
          ) &&
          !isDraftThreadPromoting(previousDraftThread)
        ) {
          delete nextDraftThreadsByThreadKey[previousThreadKeyForLogicalProject];
          if (state.draftsByThreadKey[previousThreadKeyForLogicalProject] !== undefined) {
            nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            delete nextDraftsByThreadKey[previousThreadKeyForLogicalProject];
          }
        }
        return {
          draftsByThreadKey: nextDraftsByThreadKey,
          draftThreadsByThreadKey: nextDraftThreadsByThreadKey,
          logicalProjectDraftThreadKeyByLogicalProjectKey:
            nextLogicalProjectDraftThreadKeyByLogicalProjectKey,
        };
      });
    },
    setProjectDraftThreadId: (projectRef, draftId, options) => {
      get().setLogicalProjectDraftThreadId(
        projectDraftKey(projectRef),
        projectRef,
        draftId,
        options,
      );
    },
    setDraftThreadContext: (threadRef, options) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      set((state) => {
        const existing = state.draftThreadsByThreadKey[threadKey];
        if (!existing) {
          return state;
        }
        const nextProjectRef = options.projectRef ?? {
          environmentId: existing.environmentId,
          projectId: existing.projectId,
        };
        if (nextProjectRef.projectId.length === 0 || nextProjectRef.environmentId.length === 0) {
          return state;
        }
        // Mirrors createDraftThreadState: a project/environment change
        // drops machine-specific context (branch, worktree path) but
        // keeps the user's env mode and start-from-origin intent.
        const projectChanged =
          nextProjectRef.environmentId !== existing.environmentId ||
          nextProjectRef.projectId !== existing.projectId;
        const nextWorktreePath =
          options.worktreePath === undefined
            ? projectChanged
              ? null
              : existing.worktreePath
            : (options.worktreePath ?? null);
        const nextBranch =
          options.branch === undefined
            ? projectChanged
              ? null
              : existing.branch
            : (options.branch ?? null);
        const nextStartFromOrigin =
          options.startFromOrigin === undefined
            ? existing.startFromOrigin
            : options.startFromOrigin;
        const nextDraftThread: DraftThreadState = {
          threadId: existing.threadId,
          environmentId: nextProjectRef.environmentId,
          projectId: nextProjectRef.projectId,
          logicalProjectKey: existing.logicalProjectKey,
          createdAt:
            options.createdAt === undefined
              ? existing.createdAt
              : options.createdAt || existing.createdAt,
          runtimeMode: options.runtimeMode ?? existing.runtimeMode,
          interactionMode: options.interactionMode ?? existing.interactionMode,
          branch: nextBranch,
          worktreePath: nextWorktreePath,
          envMode:
            options.envMode ?? (nextWorktreePath ? "worktree" : (existing.envMode ?? "local")),
          startFromOrigin: nextStartFromOrigin,
          promotedTo: existing.promotedTo ?? null,
        };
        const isUnchanged =
          nextDraftThread.environmentId === existing.environmentId &&
          nextDraftThread.projectId === existing.projectId &&
          nextDraftThread.logicalProjectKey === existing.logicalProjectKey &&
          nextDraftThread.createdAt === existing.createdAt &&
          nextDraftThread.runtimeMode === existing.runtimeMode &&
          nextDraftThread.interactionMode === existing.interactionMode &&
          nextDraftThread.branch === existing.branch &&
          nextDraftThread.worktreePath === existing.worktreePath &&
          nextDraftThread.envMode === existing.envMode &&
          nextDraftThread.startFromOrigin === existing.startFromOrigin &&
          scopedThreadRefsEqual(nextDraftThread.promotedTo, existing.promotedTo);
        if (isUnchanged) {
          return state;
        }
        return {
          draftThreadsByThreadKey: {
            ...state.draftThreadsByThreadKey,
            [threadKey]: nextDraftThread,
          },
        };
      });
    },
    clearProjectDraftThreadId: (projectRef) => {
      set((state) => {
        const matchingThreadEntry = Object.entries(state.draftThreadsByThreadKey).find(
          ([, draftThread]) =>
            draftThread.projectId === projectRef.projectId &&
            draftThread.environmentId === projectRef.environmentId,
        );
        if (!matchingThreadEntry) {
          return state;
        }
        return removeDraftThreadReferences(state, matchingThreadEntry[0]);
      });
    },
    clearProjectDraftThreadById: (projectRef, threadRef) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      set((state) => {
        const draftThread = state.draftThreadsByThreadKey[threadKey];
        if (
          !draftThread ||
          draftThread.projectId !== projectRef.projectId ||
          draftThread.environmentId !== projectRef.environmentId
        ) {
          return state;
        }
        return removeDraftThreadReferences(state, threadKey);
      });
    },
    markDraftThreadPromoting: (threadRef, promotedTo) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef);
      if (!threadKey) {
        return;
      }
      set((state) => {
        const existing = state.draftThreadsByThreadKey[threadKey];
        if (!existing) {
          return state;
        }
        const nextPromotedTo =
          promotedTo ?? scopeThreadRef(existing.environmentId, existing.threadId);
        if (scopedThreadRefsEqual(existing.promotedTo, nextPromotedTo)) {
          return state;
        }
        return {
          draftThreadsByThreadKey: {
            ...state.draftThreadsByThreadKey,
            [threadKey]: {
              ...existing,
              promotedTo: nextPromotedTo,
            },
          },
        };
      });
    },
    finalizePromotedDraftThread: (threadRef) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      set((state) => {
        const existing = state.draftThreadsByThreadKey[threadKey];
        if (!existing || !isDraftThreadPromoting(existing)) {
          return state;
        }
        return removeDraftThreadReferences(state, threadKey, existing.promotedTo ?? undefined);
      });
    },
    clearDraftThread: (threadRef) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      set((state) => {
        const hasDraftThread = state.draftThreadsByThreadKey[threadKey] !== undefined;
        const hasLogicalProjectMapping = Object.values(
          state.logicalProjectDraftThreadKeyByLogicalProjectKey,
        ).includes(threadKey);
        const hasComposerDraft = state.draftsByThreadKey[threadKey] !== undefined;
        if (!hasDraftThread && !hasLogicalProjectMapping && !hasComposerDraft) {
          return state;
        }
        return removeDraftThreadReferences(state, threadKey);
      });
    },
  };
}
