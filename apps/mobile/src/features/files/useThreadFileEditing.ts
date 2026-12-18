import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectReadFileResult } from "@t3tools/contracts";
import { useNavigation, usePreventRemove } from "@react-navigation/native";
import { useCallback, useEffect, useState } from "react";
import { Alert } from "react-native";

import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { isWriteFileConflictFailure } from "./editableSourceHelpers";

/**
 * Manages inline source-file editing sessions, optimistic post-save snapshots,
 * mtime conflict resolution, and unsaved-change navigation guards.
 */
export function useThreadFileEditing(input: {
  readonly cwd: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly relativePath: string | null;
  readonly fileData: ProjectReadFileResult | null;
  readonly isBinaryPreviewFile: boolean;
  readonly onRefreshFile: () => void;
  readonly onEnterSourceMode: (path: string) => void;
}) {
  const {
    cwd,
    environmentId,
    fileData,
    isBinaryPreviewFile,
    onEnterSourceMode,
    onRefreshFile,
    relativePath,
  } = input;
  const navigation = useNavigation();
  const writeFileCommand = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });

  const [editSession, setEditSession] = useState<{
    readonly path: string;
    readonly draft: string;
    readonly baseContents: string;
    readonly expectedMtimeMs?: number | undefined;
  } | null>(null);
  // Defer confirmed discard navigation until editSession=null commits so
  // usePreventRemove has disabled interception before the action dispatches.
  const [pendingPostDiscardNavigation, setPendingPostDiscardNavigation] = useState<
    (() => void) | null
  >(null);
  // Hold the freshly saved snapshot until the async readFile refresh catches up
  // so SourceFileSurface never flashes stale pre-save text or re-edits stale mtime.
  const [savedOverride, setSavedOverride] = useState<{
    readonly path: string;
    readonly contents: string;
    readonly mtimeMs?: number | undefined;
  } | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  useEffect(() => {
    if (!savedOverride || !fileData || savedOverride.path !== relativePath) {
      return;
    }
    const diskCaughtUp =
      (fileData.mtimeMs !== undefined &&
        savedOverride.mtimeMs !== undefined &&
        fileData.mtimeMs >= savedOverride.mtimeMs) ||
      fileData.contents === savedOverride.contents;
    if (diskCaughtUp) {
      setSavedOverride(null);
    }
  }, [fileData, relativePath, savedOverride]);

  const activeSavedOverride =
    savedOverride !== null && relativePath !== null && savedOverride.path === relativePath
      ? savedOverride
      : null;
  const effectiveFileContents = activeSavedOverride?.contents ?? fileData?.contents ?? null;
  const effectiveMtimeMs = activeSavedOverride?.mtimeMs ?? fileData?.mtimeMs;

  const activeEditSession =
    editSession !== null && relativePath !== null && editSession.path === relativePath
      ? editSession
      : null;
  const isEditing = activeEditSession !== null;
  const isEditDirty =
    activeEditSession !== null && activeEditSession.draft !== activeEditSession.baseContents;
  const canEditFile =
    relativePath !== null &&
    !isBinaryPreviewFile &&
    effectiveFileContents !== null &&
    fileData !== null &&
    !fileData.truncated;

  useEffect(() => {
    if (pendingPostDiscardNavigation === null || isEditDirty) {
      return;
    }
    const run = pendingPostDiscardNavigation;
    setPendingPostDiscardNavigation(null);
    run();
  }, [isEditDirty, pendingPostDiscardNavigation]);

  const confirmDiscardIfDirty = useCallback(
    (onProceed: () => void) => {
      if (!isEditDirty) {
        setEditSession(null);
        setEditError(null);
        onProceed();
        return;
      }
      Alert.alert("Discard unsaved changes?", "Your edits to this file have not been saved yet.", [
        { text: "Keep Editing", style: "cancel" },
        {
          text: "Discard",
          style: "destructive",
          onPress: () => {
            setEditSession(null);
            setEditError(null);
            setPendingPostDiscardNavigation(() => onProceed);
          },
        },
      ]);
    },
    [isEditDirty],
  );

  usePreventRemove(isEditDirty && !savingEdit, ({ data }) => {
    Alert.alert("Discard unsaved changes?", "Your edits to this file have not been saved yet.", [
      { text: "Keep Editing", style: "cancel" },
      {
        text: "Discard",
        style: "destructive",
        onPress: () => {
          setEditSession(null);
          setEditError(null);
          setPendingPostDiscardNavigation(() => () => navigation.dispatch(data.action));
        },
      },
    ]);
  });

  const handleStartEdit = useCallback(() => {
    if (!relativePath || effectiveFileContents === null || !fileData || fileData.truncated) return;
    setEditError(null);
    onEnterSourceMode(relativePath);
    setEditSession({
      path: relativePath,
      draft: effectiveFileContents,
      baseContents: effectiveFileContents,
      ...(effectiveMtimeMs !== undefined ? { expectedMtimeMs: effectiveMtimeMs } : {}),
    });
  }, [effectiveFileContents, effectiveMtimeMs, fileData, onEnterSourceMode, relativePath]);

  const handleCancelEdit = useCallback(() => {
    if (!activeEditSession) return;
    confirmDiscardIfDirty(() => undefined);
  }, [activeEditSession, confirmDiscardIfDirty]);

  const commitWriteFile = useCallback(
    async (contentsToWrite: string, forceOverwrite: boolean) => {
      if (!environmentId || !cwd || !relativePath || !activeEditSession) return;
      setSavingEdit(true);
      setEditError(null);
      const result = await writeFileCommand({
        environmentId,
        input: {
          cwd,
          relativePath,
          contents: contentsToWrite,
          ...(!forceOverwrite && activeEditSession.expectedMtimeMs !== undefined
            ? { expectedMtimeMs: activeEditSession.expectedMtimeMs }
            : {}),
        },
      });
      setSavingEdit(false);
      if (result._tag === "Success") {
        setSavedOverride({
          path: relativePath,
          contents: contentsToWrite,
          ...(result.value.mtimeMs !== undefined ? { mtimeMs: result.value.mtimeMs } : {}),
        });
        setEditSession(null);
        setEditError(null);
        onRefreshFile();
        return;
      }
      const cause: unknown = squashAtomCommandFailure(result);
      if (!forceOverwrite && isWriteFileConflictFailure(cause)) {
        Alert.alert(
          "File changed on disk",
          "This file was modified outside this editor since you opened it.",
          [
            {
              text: "Reload from disk",
              onPress: () => {
                setSavedOverride(null);
                setEditSession(null);
                setEditError(null);
                onRefreshFile();
              },
            },
            {
              text: "Overwrite disk",
              style: "destructive",
              onPress: () => {
                void commitWriteFile(contentsToWrite, true);
              },
            },
            { text: "Cancel", style: "cancel" },
          ],
        );
        return;
      }
      setEditError(cause instanceof Error ? cause.message : "Failed to save file.");
    },
    [activeEditSession, cwd, environmentId, onRefreshFile, relativePath, writeFileCommand],
  );

  const handleSaveEdit = useCallback(() => {
    if (!activeEditSession || savingEdit) return;
    void commitWriteFile(activeEditSession.draft, false);
  }, [activeEditSession, commitWriteFile, savingEdit]);

  const updateDraftText = useCallback(
    (nextText: string) => {
      setEditSession((curr) =>
        curr && curr.path === relativePath ? { ...curr, draft: nextText } : curr,
      );
    },
    [relativePath],
  );

  const clearSavedOverride = useCallback(() => {
    setSavedOverride(null);
  }, []);

  return {
    activeEditSession,
    canEditFile,
    clearSavedOverride,
    confirmDiscardIfDirty,
    editError,
    effectiveFileContents,
    handleCancelEdit,
    handleSaveEdit,
    handleStartEdit,
    isEditDirty,
    isEditing,
    savingEdit,
    updateDraftText,
  };
}
