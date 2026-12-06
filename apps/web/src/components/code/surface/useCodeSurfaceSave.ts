import type {
  EnvironmentId,
  ProjectReadFileResult,
  ProjectWriteFileResult,
} from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { FileSaveCoordinator, type FileSaveStatus } from "~/components/files/fileSaveCoordinator";
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getOptimisticProjectFileQueryData,
  setProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { useLatestRef } from "~/hooks/useLatestRef";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  CODE_SAVE_DEBOUNCE_MS,
  type CodeSurfaceSaveControlHandle,
  classifyWriteFileFailure,
  fileMtimeKey,
} from "./codeSurfaceUtils";

export interface CodeSurfaceFileQueryLike {
  readonly data: ProjectReadFileResult | null;
  readonly diskData: ProjectReadFileResult | null;
  readonly refresh: () => void;
}

export interface UseCodeSurfaceSaveOptions {
  readonly environmentId: EnvironmentId;
  readonly effectiveCwd: string;
  readonly activeTabPath: string | null;
  readonly isBinary: boolean;
  readonly fileQuery: CodeSurfaceFileQueryLike;
  readonly diffMarkersRefresh: () => void;
  readonly blameRefresh: () => void;
  readonly onPendingChange?: ((relativePath: string, pending: boolean) => void) | undefined;
  readonly saveControlRef?: React.RefObject<CodeSurfaceSaveControlHandle | null> | undefined;
}

export interface UseCodeSurfaceSaveResult {
  readonly dirtyPaths: ReadonlySet<string>;
  readonly dirtyPathsRef: React.RefObject<ReadonlySet<string>>;
  readonly activeSaveStatus: FileSaveStatus;
  readonly editorReloadNonce: number;
  readonly bumpEditorReloadNonce: () => void;
  readonly handleContentsChange: (nextContents: string) => void;
  readonly handleSaveNow: () => void;
  readonly handleReloadFromDisk: () => void;
  readonly handleOverwriteDisk: () => void;
  readonly handleRetrySave: () => void;
  readonly handleBeforeRenamePath: (targetPath: string) => Promise<boolean>;
  readonly clearTrackedMetadataForPrefix: (targetPath: string) => void;
  readonly acceptExternalContentsIfDeleted: (deletedPath: string) => void;
  readonly pauseAutoSave: () => void;
  readonly resumeAutoSave: () => void;
  readonly resetSaveStateForCwdChange: () => void;
  readonly discardAndClearForFolderSwitch: () => void;
}

export function useCodeSurfaceSave({
  environmentId,
  effectiveCwd,
  activeTabPath,
  isBinary,
  fileQuery,
  diffMarkersRefresh,
  blameRefresh,
  onPendingChange,
  saveControlRef,
}: UseCodeSurfaceSaveOptions): UseCodeSurfaceSaveResult {
  const [editorReloadNonce, setEditorReloadNonce] = useState(0);
  const [saveStatusByPath, setSaveStatusByPath] = useState<ReadonlyMap<string, FileSaveStatus>>(
    () => new Map(),
  );
  const [dirtyPaths, setDirtyPaths] = useState<ReadonlySet<string>>(() => new Set());
  const dirtyPathsRef = useLatestRef(dirtyPaths);
  const effectiveCwdRef = useLatestRef(effectiveCwd);
  const expectedMtimeMsByPathRef = useRef(new Map<string, number>());
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });

  const bumpEditorReloadNonce = useCallback(() => {
    setEditorReloadNonce((c) => c + 1);
  }, []);

  const handleSaveStatusChange = useCallback(
    (path: string, status: FileSaveStatus) => {
      const key = fileMtimeKey(environmentId, effectiveCwd, path);
      setSaveStatusByPath((current) => {
        const next = new Map(current);
        if (status.kind === "idle") next.delete(key);
        else next.set(key, status);
        return next;
      });
    },
    [effectiveCwd, environmentId],
  );

  const handlePendingChange = useCallback(
    (path: string, pending: boolean) => {
      setDirtyPaths((current) => {
        const has = current.has(path);
        if (has === pending) return current;
        const next = new Set(current);
        if (pending) next.add(path);
        else next.delete(path);
        return next;
      });
      onPendingChange?.(path, pending);
    },
    [onPendingChange],
  );

  const diffMarkersRefreshRef = useRef(diffMarkersRefresh);
  const blameRefreshRef = useRef(blameRefresh);
  useEffect(() => {
    diffMarkersRefreshRef.current = diffMarkersRefresh;
    blameRefreshRef.current = blameRefresh;
  });

  const editablePath =
    activeTabPath !== null && !isBinary && !fileQuery.data?.truncated ? activeTabPath : null;

  const saveCoordinator = useMemo(() => {
    if (editablePath === null) return null;
    const key = fileMtimeKey(environmentId, effectiveCwd, editablePath);
    return new FileSaveCoordinator<ProjectWriteFileResult, unknown>({
      debounceMs: CODE_SAVE_DEBOUNCE_MS,
      onPendingChange: (pending) => handlePendingChange(editablePath, pending),
      onStatusChange: (status) => handleSaveStatusChange(editablePath, status),
      classifyFailure: classifyWriteFileFailure,
      persist: (nextContents) => {
        const expectedMtimeMs = expectedMtimeMsByPathRef.current.get(key);
        return writeFile({
          environmentId,
          input: {
            cwd: effectiveCwd,
            relativePath: editablePath,
            contents: nextContents,
            ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
          },
        });
      },
      persistForce: (nextContents) =>
        writeFile({
          environmentId,
          input: { cwd: effectiveCwd, relativePath: editablePath, contents: nextContents },
        }),
      onConfirmed: () => undefined,
      onSuccess: (confirmedContents, value) => {
        if (value.mtimeMs !== undefined) {
          expectedMtimeMsByPathRef.current.set(key, value.mtimeMs);
        }
        confirmProjectFileQueryData(
          environmentId,
          effectiveCwd,
          editablePath,
          confirmedContents,
          value.mtimeMs,
        );
        diffMarkersRefreshRef.current();
        blameRefreshRef.current();
      },
    });
  }, [
    editablePath,
    effectiveCwd,
    environmentId,
    handlePendingChange,
    handleSaveStatusChange,
    writeFile,
  ]);

  useEffect(() => {
    const coordinatorCwd = effectiveCwd;
    return () => {
      if (effectiveCwdRef.current !== coordinatorCwd) {
        saveCoordinator?.dispose({ flush: false });
      } else {
        saveCoordinator?.dispose();
      }
    };
  }, [effectiveCwd, effectiveCwdRef, saveCoordinator]);

  useEffect(() => {
    if (!saveControlRef) return;
    saveControlRef.current = {
      pauseAutoSave: () => saveCoordinator?.pauseAutoSave(),
      resumeAutoSave: () => saveCoordinator?.resumeAutoSave(),
      discard: () => saveCoordinator?.discard(),
    };
    return () => {
      saveControlRef.current = null;
    };
  }, [saveControlRef, saveCoordinator]);

  // Refresh active file on window focus to pick up agent/terminal edits
  const refreshFileRef = useRef(fileQuery.refresh);
  useEffect(() => {
    refreshFileRef.current = fileQuery.refresh;
  });
  useEffect(() => {
    if (!activeTabPath || isBinary) return;
    const onFocus = () => refreshFileRef.current();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [activeTabPath, isBinary]);

  // Track disk mtime and detect external conflicts cleanly
  useEffect(() => {
    if (
      activeTabPath === null ||
      isBinary ||
      fileQuery.diskData === null ||
      fileQuery.diskData.relativePath !== activeTabPath ||
      fileQuery.diskData.mtimeMs === undefined
    ) {
      return;
    }
    const key = fileMtimeKey(environmentId, effectiveCwd, activeTabPath);
    const knownMtimeMs = expectedMtimeMsByPathRef.current.get(key);
    const diskMtimeMs = fileQuery.diskData.mtimeMs;
    if (knownMtimeMs === undefined) {
      expectedMtimeMsByPathRef.current.set(key, diskMtimeMs);
      return;
    }
    if (diskMtimeMs <= knownMtimeMs + 1) return;
    const optimistic = getOptimisticProjectFileQueryData(
      environmentId,
      effectiveCwd,
      activeTabPath,
    );
    const hasDivergentLocalEdits =
      (optimistic !== null && optimistic.contents !== fileQuery.diskData.contents) ||
      ((saveCoordinator?.hasPendingEdits() ?? false) &&
        (optimistic === null || optimistic.contents !== fileQuery.diskData.contents));
    if (hasDivergentLocalEdits) {
      saveCoordinator?.markExternalConflict(
        "This file changed on disk while you had unsaved edits.",
        diskMtimeMs,
      );
      return;
    }
    expectedMtimeMsByPathRef.current.set(key, diskMtimeMs);
    clearProjectFileQueryData(environmentId, effectiveCwd, activeTabPath);
    setEditorReloadNonce((c) => c + 1);
  }, [activeTabPath, effectiveCwd, environmentId, fileQuery.diskData, isBinary, saveCoordinator]);

  const clearTrackedMetadataForPrefix = useCallback(
    (targetPath: string) => {
      const exactKey = fileMtimeKey(environmentId, effectiveCwd, targetPath);
      const prefixKey = `${exactKey}/`;
      for (const candidate of expectedMtimeMsByPathRef.current.keys()) {
        if (candidate === exactKey || candidate.startsWith(prefixKey)) {
          expectedMtimeMsByPathRef.current.delete(candidate);
        }
      }
      setSaveStatusByPath((current) => {
        let changed = false;
        const next = new Map(current);
        for (const candidate of current.keys()) {
          if (candidate === exactKey || candidate.startsWith(prefixKey)) {
            next.delete(candidate);
            changed = true;
          }
        }
        return changed ? next : current;
      });
      setDirtyPaths((current) => {
        const affected: string[] = [];
        for (const path of current) {
          if (path === targetPath || path.startsWith(`${targetPath}/`)) {
            affected.push(path);
          }
        }
        if (affected.length === 0) return current;
        const next = new Set(current);
        for (const path of affected) {
          next.delete(path);
          onPendingChange?.(path, false);
        }
        return next;
      });
    },
    [effectiveCwd, environmentId, onPendingChange],
  );

  const activeFileKey =
    activeTabPath !== null ? fileMtimeKey(environmentId, effectiveCwd, activeTabPath) : null;
  const activeSaveStatus: FileSaveStatus =
    activeFileKey !== null
      ? (saveStatusByPath.get(activeFileKey) ?? { kind: "idle" })
      : { kind: "idle" };

  // Rehydrate conflict pause when returning to a tab whose conflict is unresolved.
  const activeSaveStatusRef = useRef(activeSaveStatus);
  useEffect(() => {
    activeSaveStatusRef.current = activeSaveStatus;
  });
  useEffect(() => {
    if (!saveCoordinator) return;
    const status = activeSaveStatusRef.current;
    if (status.kind === "conflict" && !saveCoordinator.isConflicted()) {
      saveCoordinator.markExternalConflict(status.message, status.diskMtimeMs);
    }
  }, [saveCoordinator]);

  const handleContentsChange = useCallback(
    (nextContents: string) => {
      if (!activeTabPath || !saveCoordinator) return;
      setProjectFileQueryData(environmentId, effectiveCwd, activeTabPath, nextContents);
      saveCoordinator.change(nextContents);
    },
    [activeTabPath, effectiveCwd, environmentId, saveCoordinator],
  );

  const handleSaveNow = useCallback(() => {
    void saveCoordinator?.flushNow();
  }, [saveCoordinator]);

  const handleReloadFromDisk = useCallback(() => {
    if (!activeTabPath) return;
    saveCoordinator?.acceptExternalContents();
    clearProjectFileQueryData(environmentId, effectiveCwd, activeTabPath);
    expectedMtimeMsByPathRef.current.delete(
      fileMtimeKey(environmentId, effectiveCwd, activeTabPath),
    );
    setEditorReloadNonce((c) => c + 1);
    fileQuery.refresh();
  }, [activeTabPath, effectiveCwd, environmentId, fileQuery, saveCoordinator]);

  const handleOverwriteDisk = useCallback(() => {
    if (!activeTabPath || !saveCoordinator) return;
    const latest =
      getOptimisticProjectFileQueryData(environmentId, effectiveCwd, activeTabPath)?.contents ??
      fileQuery.data?.contents;
    void saveCoordinator.forceOverwrite(latest);
  }, [activeTabPath, effectiveCwd, environmentId, fileQuery.data?.contents, saveCoordinator]);

  const handleRetrySave = useCallback(() => {
    if (!activeTabPath || !saveCoordinator) return;
    const latest =
      getOptimisticProjectFileQueryData(environmentId, effectiveCwd, activeTabPath)?.contents ??
      fileQuery.data?.contents;
    void saveCoordinator.retry(latest);
  }, [activeTabPath, effectiveCwd, environmentId, fileQuery.data?.contents, saveCoordinator]);

  const handleBeforeRenamePath = useCallback(
    async (targetPath: string): Promise<boolean> => {
      if (!activeTabPath || !saveCoordinator) return true;
      if (activeTabPath === targetPath || activeTabPath.startsWith(`${targetPath}/`)) {
        if (saveCoordinator.isConflicted() || activeSaveStatusRef.current.kind === "conflict") {
          return false;
        }
        if (activeSaveStatusRef.current.kind === "error") {
          const latest =
            getOptimisticProjectFileQueryData(environmentId, effectiveCwd, activeTabPath)
              ?.contents ?? fileQuery.data?.contents;
          await saveCoordinator.retry(latest);
        } else {
          await saveCoordinator.flushNow();
        }
        return (
          !saveCoordinator.hasPendingEdits() &&
          !saveCoordinator.isConflicted() &&
          saveCoordinator.getStatus().kind !== "error"
        );
      }
      return true;
    },
    [activeTabPath, effectiveCwd, environmentId, fileQuery.data?.contents, saveCoordinator],
  );

  const acceptExternalContentsIfDeleted = useCallback(
    (deletedPath: string) => {
      if (
        activeTabPath &&
        (activeTabPath === deletedPath || activeTabPath.startsWith(`${deletedPath}/`))
      ) {
        saveCoordinator?.acceptExternalContents();
      }
    },
    [activeTabPath, saveCoordinator],
  );

  const pauseAutoSave = useCallback(() => {
    saveCoordinator?.pauseAutoSave();
  }, [saveCoordinator]);

  const resumeAutoSave = useCallback(() => {
    saveCoordinator?.resumeAutoSave();
  }, [saveCoordinator]);

  const resetSaveStateForCwdChange = useCallback(() => {
    if (dirtyPathsRef.current.size > 0) {
      for (const dirtyPath of dirtyPathsRef.current) {
        onPendingChange?.(dirtyPath, false);
      }
      setDirtyPaths(new Set());
    }
    setSaveStatusByPath(new Map());
    expectedMtimeMsByPathRef.current.clear();
  }, [dirtyPathsRef, onPendingChange]);

  const discardAndClearForFolderSwitch = useCallback(() => {
    saveCoordinator?.discard();
    for (const dirtyPath of dirtyPathsRef.current) {
      clearProjectFileQueryData(environmentId, effectiveCwd, dirtyPath);
      onPendingChange?.(dirtyPath, false);
    }
    setDirtyPaths(new Set());
    setSaveStatusByPath(new Map());
    expectedMtimeMsByPathRef.current.clear();
  }, [dirtyPathsRef, effectiveCwd, environmentId, onPendingChange, saveCoordinator]);

  return {
    dirtyPaths,
    dirtyPathsRef,
    activeSaveStatus,
    editorReloadNonce,
    bumpEditorReloadNonce,
    handleContentsChange,
    handleSaveNow,
    handleReloadFromDisk,
    handleOverwriteDisk,
    handleRetrySave,
    handleBeforeRenamePath,
    clearTrackedMetadataForPrefix,
    acceptExternalContentsIfDeleted,
    pauseAutoSave,
    resumeAutoSave,
    resetSaveStateForCwdChange,
    discardAndClearForFolderSwitch,
  };
}
