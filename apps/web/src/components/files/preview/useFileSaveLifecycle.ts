import type { EnvironmentId, ProjectWriteFileResult } from "@t3tools/contracts";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  FileSaveCoordinator,
  type FileSaveFailureClassification,
  type FileSaveStatus,
} from "../fileSaveCoordinator";
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getOptimisticProjectFileQueryData,
  type ProjectFileQueryState,
  setProjectFileQueryData,
} from "../projectFilesQueryState";

const FILE_SAVE_DEBOUNCE_MS = 500;

function classifyWriteFileFailure(
  result: Extract<AtomCommandResult<ProjectWriteFileResult, unknown>, { _tag: "Failure" }>,
): FileSaveFailureClassification {
  const cause: unknown = squashAtomCommandFailure(result);
  if (typeof cause === "object" && cause !== null && "failure" in cause) {
    const failure = (cause as { failure?: unknown }).failure;
    if (failure === "file_conflict") {
      const diskMtimeMs =
        "diskMtimeMs" in cause &&
        typeof (cause as { diskMtimeMs?: unknown }).diskMtimeMs === "number"
          ? (cause as { diskMtimeMs: number }).diskMtimeMs
          : undefined;
      return {
        kind: "conflict",
        ...(diskMtimeMs !== undefined ? { diskMtimeMs } : {}),
        message: "This file changed on disk since you opened it.",
      };
    }
  }
  return {
    kind: "error",
    message: cause instanceof Error ? cause.message : "Failed to save file.",
  };
}

function fileMtimeKey(environmentId: EnvironmentId, cwd: string, relativePath: string): string {
  return `${environmentId}:${cwd}:${relativePath}`;
}

function useFileSaveCoordinator({
  environmentId,
  cwd,
  relativePath,
  expectedMtimeMsByPathRef,
  onPendingChange,
  onStatusChange,
}: {
  environmentId: EnvironmentId;
  cwd: string;
  relativePath: string | null;
  expectedMtimeMsByPathRef: React.RefObject<Map<string, number>>;
  onPendingChange: (relativePath: string, pending: boolean) => void;
  onStatusChange: (relativePath: string, status: FileSaveStatus) => void;
}): FileSaveCoordinator<ProjectWriteFileResult, unknown> | null {
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const coordinator = useMemo(() => {
    if (relativePath === null) return null;
    const key = fileMtimeKey(environmentId, cwd, relativePath);
    return new FileSaveCoordinator<ProjectWriteFileResult, unknown>({
      debounceMs: FILE_SAVE_DEBOUNCE_MS,
      onPendingChange: (pending) => onPendingChange(relativePath, pending),
      onStatusChange: (status) => onStatusChange(relativePath, status),
      classifyFailure: classifyWriteFileFailure,
      persist: (nextContents) => {
        const expectedMtimeMs = expectedMtimeMsByPathRef.current.get(key);
        return writeFile({
          environmentId,
          input: {
            cwd,
            relativePath,
            contents: nextContents,
            ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
          },
        });
      },
      persistForce: (nextContents) =>
        writeFile({
          environmentId,
          input: {
            cwd,
            relativePath,
            contents: nextContents,
          },
        }),
      onConfirmed: () => undefined,
      onSuccess: (confirmedContents, value) => {
        if (value.mtimeMs !== undefined) {
          expectedMtimeMsByPathRef.current.set(key, value.mtimeMs);
        }
        confirmProjectFileQueryData(
          environmentId,
          cwd,
          relativePath,
          confirmedContents,
          value.mtimeMs,
        );
      },
    });
  }, [
    cwd,
    environmentId,
    expectedMtimeMsByPathRef,
    onPendingChange,
    onStatusChange,
    relativePath,
    writeFile,
  ]);

  useEffect(() => () => coordinator?.dispose(), [coordinator]);
  return coordinator;
}

export interface UseFileSaveLifecycleOptions {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string | null;
  readonly isMedia: boolean;
  readonly file: ProjectFileQueryState;
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
}

export function useFileSaveLifecycle({
  environmentId,
  cwd,
  relativePath,
  isMedia,
  file,
  onPendingChange,
}: UseFileSaveLifecycleOptions) {
  const { data: fileData, diskData: fileDiskData, refresh: refreshFile } = file;
  const expectedMtimeMsByPathRef = useRef(new Map<string, number>());
  const [saveStatusByPath, setSaveStatusByPath] = useState<ReadonlyMap<string, FileSaveStatus>>(
    () => new Map(),
  );
  const [editorReloadNonce, setEditorReloadNonce] = useState(0);

  const bumpEditorReloadNonce = useCallback(() => {
    setEditorReloadNonce((current) => current + 1);
  }, []);

  const handleSaveStatusChange = useCallback(
    (path: string, status: FileSaveStatus) => {
      const key = fileMtimeKey(environmentId, cwd, path);
      setSaveStatusByPath((current) => {
        const next = new Map(current);
        if (status.kind === "idle") {
          next.delete(key);
        } else {
          next.set(key, status);
        }
        return next;
      });
    },
    [cwd, environmentId],
  );

  const clearTrackedMetadataForPrefix = useCallback(
    (targetPath: string) => {
      const exactKey = fileMtimeKey(environmentId, cwd, targetPath);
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
    },
    [cwd, environmentId],
  );

  const editableRelativePath =
    relativePath !== null && !isMedia && !fileData?.truncated ? relativePath : null;
  const saveCoordinator = useFileSaveCoordinator({
    environmentId,
    cwd,
    relativePath: editableRelativePath,
    expectedMtimeMsByPathRef,
    onPendingChange,
    onStatusChange: handleSaveStatusChange,
  });

  const activeFileKey =
    relativePath !== null ? fileMtimeKey(environmentId, cwd, relativePath) : null;
  const activeSaveStatus: FileSaveStatus =
    activeFileKey !== null
      ? (saveStatusByPath.get(activeFileKey) ?? { kind: "idle" })
      : { kind: "idle" };

  // Rehydrate conflict pause when returning to a tab whose conflict was not yet resolved.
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

  // Refresh the active text file when the app window regains focus so external
  // edits from agents, terminals, or another editor surface immediately.
  const refreshFileRef = useRef(refreshFile);
  useEffect(() => {
    refreshFileRef.current = refreshFile;
  });
  useEffect(() => {
    if (relativePath === null || isMedia) return;
    const handleWindowFocus = () => {
      refreshFileRef.current();
    };
    window.addEventListener("focus", handleWindowFocus);
    return () => window.removeEventListener("focus", handleWindowFocus);
  }, [isMedia, relativePath]);

  // Track loaded disk mtimeMs and detect newer external disk changes.
  useEffect(() => {
    if (
      relativePath === null ||
      isMedia ||
      fileDiskData === null ||
      fileDiskData.relativePath !== relativePath ||
      fileDiskData.mtimeMs === undefined
    ) {
      return;
    }
    const key = fileMtimeKey(environmentId, cwd, relativePath);
    const knownMtimeMs = expectedMtimeMsByPathRef.current.get(key);
    const diskMtimeMs = fileDiskData.mtimeMs;
    if (knownMtimeMs === undefined) {
      expectedMtimeMsByPathRef.current.set(key, diskMtimeMs);
      return;
    }
    // Ignore matching or stale out-of-order read responses older than our last
    // confirmed write so an older query never regresses mtime or triggers a false conflict.
    if (diskMtimeMs <= knownMtimeMs + 1) {
      return;
    }

    const optimistic = getOptimisticProjectFileQueryData(environmentId, cwd, relativePath);
    const hasDivergentOptimistic =
      optimistic !== null && optimistic.contents !== fileDiskData.contents;
    const hasDivergentLocalEdits =
      hasDivergentOptimistic ||
      ((saveCoordinator?.hasPendingEdits() ?? false) &&
        (optimistic === null || optimistic.contents !== fileDiskData.contents));
    if (hasDivergentLocalEdits) {
      saveCoordinator?.markExternalConflict(
        "This file changed on disk while you had unsaved edits.",
        diskMtimeMs,
      );
      return;
    }

    // Clean buffer: silently accept the fresh disk contents, advance expected mtime,
    // and bump reload nonce so Pierre's internal document cache never serves a stale hash.
    expectedMtimeMsByPathRef.current.set(key, diskMtimeMs);
    clearProjectFileQueryData(environmentId, cwd, relativePath);
    setEditorReloadNonce((current) => current + 1);
  }, [cwd, environmentId, fileDiskData, isMedia, relativePath, saveCoordinator]);

  const applyEditableContents = useCallback(
    (nextContents: string) => {
      if (relativePath === null || !saveCoordinator) return;
      setProjectFileQueryData(environmentId, cwd, relativePath, nextContents);
      saveCoordinator.change(nextContents);
    },
    [cwd, environmentId, relativePath, saveCoordinator],
  );

  const handleSaveNow = useCallback(() => {
    void saveCoordinator?.flushNow();
  }, [saveCoordinator]);

  const handleReloadFromDisk = useCallback(() => {
    if (relativePath === null) return;
    saveCoordinator?.acceptExternalContents();
    clearProjectFileQueryData(environmentId, cwd, relativePath);
    expectedMtimeMsByPathRef.current.delete(fileMtimeKey(environmentId, cwd, relativePath));
    setEditorReloadNonce((current) => current + 1);
    refreshFile();
  }, [cwd, environmentId, refreshFile, relativePath, saveCoordinator]);

  const handleOverwriteDisk = useCallback(() => {
    if (relativePath === null || !saveCoordinator) return;
    const latestContents =
      getOptimisticProjectFileQueryData(environmentId, cwd, relativePath)?.contents ??
      fileData?.contents;
    void saveCoordinator.forceOverwrite(latestContents);
  }, [cwd, environmentId, fileData?.contents, relativePath, saveCoordinator]);

  const handleRetrySave = useCallback(() => {
    if (relativePath === null || !saveCoordinator) return;
    const latestContents =
      getOptimisticProjectFileQueryData(environmentId, cwd, relativePath)?.contents ??
      fileData?.contents;
    void saveCoordinator.retry(latestContents);
  }, [cwd, environmentId, fileData?.contents, relativePath, saveCoordinator]);

  const handleBeforeRenamePath = useCallback(
    async (targetPath: string): Promise<boolean> => {
      if (!relativePath || !saveCoordinator) return true;
      if (relativePath === targetPath || relativePath.startsWith(`${targetPath}/`)) {
        if (saveCoordinator.isConflicted() || activeSaveStatusRef.current.kind === "conflict") {
          return false;
        }
        if (activeSaveStatusRef.current.kind === "error") {
          const latestContents =
            getOptimisticProjectFileQueryData(environmentId, cwd, relativePath)?.contents ??
            fileData?.contents;
          await saveCoordinator.retry(latestContents);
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
    [cwd, environmentId, fileData?.contents, relativePath, saveCoordinator],
  );

  const handleAfterCreatePath = useCallback(
    (createdPath: string) => {
      clearTrackedMetadataForPrefix(createdPath);
    },
    [clearTrackedMetadataForPrefix],
  );

  const handleAfterRenamePaths = useCallback(
    (fromRelativePath: string, toRelativePath: string) => {
      clearTrackedMetadataForPrefix(fromRelativePath);
      clearTrackedMetadataForPrefix(toRelativePath);
    },
    [clearTrackedMetadataForPrefix],
  );

  const handleAfterDeletePath = useCallback(
    (deletedPath: string) => {
      if (
        relativePath &&
        saveCoordinator &&
        (relativePath === deletedPath || relativePath.startsWith(`${deletedPath}/`))
      ) {
        saveCoordinator.acceptExternalContents();
      }
      clearTrackedMetadataForPrefix(deletedPath);
    },
    [clearTrackedMetadataForPrefix, relativePath, saveCoordinator],
  );

  return {
    activeSaveStatus,
    editorReloadNonce,
    bumpEditorReloadNonce,
    applyEditableContents,
    handleSaveNow,
    handleReloadFromDisk,
    handleOverwriteDisk,
    handleRetrySave,
    handleBeforeRenamePath,
    handleAfterCreatePath,
    handleAfterRenamePaths,
    handleAfterDeletePath,
  };
}
