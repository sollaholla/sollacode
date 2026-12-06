import type {
  EditorId,
  EnvironmentId,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { inferProjectTitleFromPath } from "@t3tools/client-runtime/state/projects";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { nextFileCommentId } from "~/components/files/fileCommentAnnotations";
import {
  useProjectEntriesQuery,
  useProjectFileQuery,
} from "~/components/files/projectFilesQueryState";
import { confirmInApp } from "~/components/ui/appConfirm";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useComposerHandleContext } from "~/composerHandleContext";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useTheme } from "~/hooks/useTheme";
import { isMacPlatform } from "~/lib/utils";
import { buildFileReviewComment } from "~/reviewCommentContext";
import { codeIdeRpc } from "~/state/code";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";
import { resolvePathLinkTarget } from "~/terminal-links";

import { CodeDebugConsole, CodeDebugSidebar } from "./CodeDebugPanel";
import {
  CodeEditorViewport,
  type CodeBlameLineInfo,
  type CodeCursorInfo,
  type CodeEditorApi,
  type CodeSelectionReference,
} from "./CodeEditorViewport";
import { CodeExternalFolderDialog } from "./CodeExternalFolderDialog";
import {
  CodeGitHistorySidebar,
  CodeRevisionDiffViewer,
  formatRelativeGitTime,
} from "./CodeGitHistoryPanel";
import { CodeIdeSidebar } from "./CodeIdeSidebar";
import {
  resolveCodeSurfaceLayoutMode,
  resolveEffectiveBlameEnabled,
  resolveEffectiveCodeWordWrap,
} from "./codeLayoutMode";
import {
  CodeMobileAccessoryBar,
  CodeMobileDrawerSheet,
  type CodeMobileDrawerTab,
  CodeMobileEmptyState,
  CodeMobileHeader,
  CodeMobileStatusBar,
  useMobileCodeViewportState,
} from "./CodeMobileChrome";
import { CodeQuickOpenDialog, type CodeQuickOpenMode } from "./CodeQuickOpenDialog";
import { isSameWorkspaceRoot, selectThreadCodeIdeState, useCodeIdeStore } from "./codeIdeStore";
import { extractDocumentSymbols, findEnclosingSymbol } from "./codeSymbols";
import { detectCodeLanguage, getCodeLanguageSpec } from "./languageRegistry";
import {
  type BreakpointConditionDialogState,
  CodeBreakpointConditionDialog,
  CodeSurfaceBottomPanel,
  CodeSurfaceConflictBanner,
  CodeSurfaceDesktopEmptyState,
  CodeSurfaceDesktopStatusBar,
  CodeSurfaceTabBar,
} from "./surface/CodeSurfaceChrome";
import {
  type CodeDiagnosticItem,
  type CodeSurfaceSaveControlHandle,
  EMPTY_BREAKPOINTS,
  EMPTY_RECENT_FOLDERS,
  basename,
  isBinaryPreviewPath,
} from "./surface/codeSurfaceUtils";
import { useCodeSurfaceDebugger } from "./surface/useCodeSurfaceDebugger";
import { useCodeSurfaceLsp } from "./surface/useCodeSurfaceLsp";
import { useCodeSurfaceSave } from "./surface/useCodeSurfaceSave";

export type { CodeDiagnosticItem, CodeSurfaceSaveControlHandle };

export interface CodeSurfaceProps {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectName: string;
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly onPendingChange?: ((relativePath: string, pending: boolean) => void) | undefined;
  readonly onReturnToChat?: (() => void) | undefined;
  readonly saveControlRef?: React.RefObject<CodeSurfaceSaveControlHandle | null> | undefined;
}

export default function CodeSurface({
  environmentId,
  cwd,
  projectName,
  threadRef,
  composerDraftTarget,
  keybindings,
  availableEditors,
  onPendingChange,
  onReturnToChat,
  saveControlRef,
}: CodeSurfaceProps) {
  const { resolvedTheme } = useTheme();
  const containerRef = useRef<HTMLDivElement>(null);
  const isNarrowViewport = useMediaQuery("(max-width: 639px)");
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const layoutMode = resolveCodeSurfaceLayoutMode({
    isNarrowViewport,
    containerWidth,
  });
  const isMobilePortrait = layoutMode === "mobile-portrait";
  const { keyboardInset, hasTouchKeyboardFocus } = useMobileCodeViewportState(
    isMobilePortrait,
    containerRef,
  );
  const editorApiRef = useRef<CodeEditorApi | null>(null);
  const [mobileDrawerTab, setMobileDrawerTab] = useState<CodeMobileDrawerTab | null>(null);
  const [selectionNoteMode, setSelectionNoteMode] = useState(false);

  // Close mobile-only overlay drawer if the user widens back into desktop IDE mode.
  useEffect(() => {
    if (!isMobilePortrait) {
      setMobileDrawerTab(null);
    }
  }, [isMobilePortrait]);

  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const composerRef = useComposerHandleContext();

  const returnToChatAndFocusComposer = useCallback(() => {
    if (onReturnToChat) {
      onReturnToChat();
      // Wait for Base UI Sheet close lifecycle to release focus before focusing composer.
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          composerRef?.current?.focusAtEnd();
        });
      });
      return;
    }
    composerRef?.current?.focusAtEnd();
  }, [composerRef, onReturnToChat]);
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const threadKey = scopedThreadKey(threadRef);

  const ideState = useCodeIdeStore((state) =>
    selectThreadCodeIdeState(state.byThreadKey, threadRef),
  );
  const recentExternalFolders = useCodeIdeStore(
    (state) => state.recentExternalFoldersByEnvId[environmentId] ?? EMPTY_RECENT_FOLDERS,
  );
  const customRootPath = ideState.customRootPath ?? null;
  const isExternalRoot = customRootPath !== null && !isSameWorkspaceRoot(customRootPath, cwd);
  const effectiveCwd = isExternalRoot ? customRootPath : cwd;
  const effectiveWorkspaceName = isExternalRoot
    ? inferProjectTitleFromPath(effectiveCwd)
    : projectName;
  const workspaceKey = `${environmentId}:${effectiveCwd}`;

  const pendingReveal = useCodeIdeStore(
    (state) => state.pendingRevealByThreadKey[threadKey] ?? null,
  );
  const workspaceBreakpoints = useCodeIdeStore(
    (state) => state.breakpointsByWorkspaceKey[workspaceKey] ?? EMPTY_BREAKPOINTS,
  );

  const openFileAction = useCodeIdeStore((state) => state.openFile);
  const setCustomRootPathAction = useCodeIdeStore((state) => state.setCustomRootPath);
  const clearPendingRevealAction = useCodeIdeStore((state) => state.clearPendingReveal);
  const setActiveTabAction = useCodeIdeStore((state) => state.setActiveTab);
  const closeTabAction = useCodeIdeStore((state) => state.closeTab);
  const closeOtherTabsAction = useCodeIdeStore((state) => state.closeOtherTabs);
  const closeAllTabsAction = useCodeIdeStore((state) => state.closeAllTabs);
  const retargetPathAction = useCodeIdeStore((state) => state.retargetPath);
  const removePathAction = useCodeIdeStore((state) => state.removePath);
  const setSidebarOpenAction = useCodeIdeStore((state) => state.setSidebarOpen);
  const toggleSidebarViewAction = useCodeIdeStore((state) => state.toggleSidebarView);
  const setSidebarWidthAction = useCodeIdeStore((state) => state.setSidebarWidth);
  const setBottomPanelOpenAction = useCodeIdeStore((state) => state.setBottomPanelOpen);
  const setBottomPanelTabAction = useCodeIdeStore((state) => state.setBottomPanelTab);
  const setBottomPanelHeightAction = useCodeIdeStore((state) => state.setBottomPanelHeight);
  const toggleBlameAction = useCodeIdeStore((state) => state.toggleBlame);
  const setBlameDisplayModeAction = useCodeIdeStore((state) => state.setBlameDisplayMode);
  const setLanguageOverrideAction = useCodeIdeStore((state) => state.setLanguageOverride);
  const toggleBreakpointAction = useCodeIdeStore((state) => state.toggleBreakpoint);
  const setBreakpointConditionAction = useCodeIdeStore((state) => state.setBreakpointCondition);
  const toggleBreakpointEnabledAction = useCodeIdeStore((state) => state.toggleBreakpointEnabled);
  const removeBreakpointAction = useCodeIdeStore((state) => state.removeBreakpoint);
  const retargetWorkspaceBreakpointsAction = useCodeIdeStore(
    (state) => state.retargetWorkspaceBreakpoints,
  );
  const removeWorkspaceBreakpointsAction = useCodeIdeStore(
    (state) => state.removeWorkspaceBreakpoints,
  );
  const clearWorkspaceBreakpointsAction = useCodeIdeStore(
    (state) => state.clearWorkspaceBreakpoints,
  );

  const activeTabPath = ideState.activeTabPath;
  const isBinary = activeTabPath !== null && isBinaryPreviewPath(activeTabPath);
  const entriesQuery = useProjectEntriesQuery(environmentId, effectiveCwd);
  const fileQuery = useProjectFileQuery(
    environmentId,
    effectiveCwd,
    activeTabPath,
    activeTabPath !== null && !isBinary,
  );
  const vcsStatusQuery = useEnvironmentQuery(
    vcsEnvironment.status({ environmentId, input: { cwd: effectiveCwd } }),
  );
  const vcsStatus = vcsStatusQuery.data ?? null;
  const [externalFolderDialogOpen, setExternalFolderDialogOpen] = useState(false);

  const formatChatReferencePath = useCallback(
    (relativePath: string) =>
      isExternalRoot ? resolvePathLinkTarget(relativePath, effectiveCwd) : relativePath,
    [effectiveCwd, isExternalRoot],
  );

  const workspaceFilePaths = useMemo(
    () =>
      (entriesQuery.data?.entries ?? [])
        .filter((entry) => entry.kind === "file")
        .map((entry) => entry.path),
    [entriesQuery.data?.entries],
  );
  const workspaceFilePathsRef = useRef<ReadonlyArray<string>>(workspaceFilePaths);
  useEffect(() => {
    workspaceFilePathsRef.current = workspaceFilePaths;
  }, [workspaceFilePaths]);

  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const [mobileBlameOverride, setMobileBlameOverride] = useState<boolean | null>(null);
  const effectiveWordWrap = resolveEffectiveCodeWordWrap({
    layoutMode,
    userOverride: wordWrapOverride,
  });
  const effectiveBlameEnabled = resolveEffectiveBlameEnabled({
    layoutMode,
    blameEnabled: ideState.blameEnabled,
    mobileBlameOverride,
  });
  const [quickOpenMode, setQuickOpenMode] = useState<CodeQuickOpenMode | null>(null);
  const [cursorInfo, setCursorInfo] = useState<CodeCursorInfo>({
    line: 1,
    column: 1,
    selectionLength: 0,
    selectedLines: 0,
  });
  const [conditionDialog, setConditionDialog] = useState<BreakpointConditionDialogState | null>(
    null,
  );

  // Git Author Blame, Working Diff Gutter Markers & Revision History (M3)
  const [selectedRevisionHash, setSelectedRevisionHash] = useState<string | null>(null);
  const clearSelectedRevision = useCallback(() => {
    setSelectedRevisionHash(null);
  }, []);
  useEffect(() => {
    setSelectedRevisionHash(null);
  }, [activeTabPath]);

  const blameQuery = useEnvironmentQuery(
    activeTabPath && !isBinary && effectiveBlameEnabled
      ? codeIdeRpc.gitBlame({
          environmentId,
          input: { cwd: effectiveCwd, relativePath: activeTabPath },
        })
      : null,
  );
  const diffMarkersQuery = useEnvironmentQuery(
    activeTabPath && !isBinary
      ? codeIdeRpc.gitWorkingDiffMarkers({
          environmentId,
          input: { cwd: effectiveCwd, relativePath: activeTabPath },
        })
      : null,
  );

  const blameLines = useMemo<ReadonlyMap<number, CodeBlameLineInfo> | undefined>(() => {
    const rawLines = blameQuery.data?.lines;
    if (!rawLines || rawLines.length === 0) return undefined;
    const map = new Map<number, CodeBlameLineInfo>();
    for (const entry of rawLines) {
      map.set(entry.line, {
        hash: entry.hash,
        shortHash: entry.shortHash,
        authorName: entry.authorName,
        relativeTime: entry.isUncommitted
          ? "Uncommitted"
          : formatRelativeGitTime(entry.authoredAtIso),
        summary: entry.summary,
        isUncommitted: entry.isUncommitted,
      });
    }
    return map;
  }, [blameQuery.data?.lines]);

  const gitDiffMarkers = useMemo<
    ReadonlyMap<number, "added" | "modified" | "deleted"> | undefined
  >(() => {
    const rawMarkers = diffMarkersQuery.data?.markers;
    if (!rawMarkers || rawMarkers.length === 0) return undefined;
    return new Map(rawMarkers.map((m) => [m.line, m.kind] as const));
  }, [diffMarkersQuery.data?.markers]);

  const activeLanguageSpec = useMemo(() => {
    if (!activeTabPath) return getCodeLanguageSpec("plaintext");
    const override = ideState.languageOverrides[activeTabPath];
    return override ? getCodeLanguageSpec(override) : detectCodeLanguage(activeTabPath);
  }, [activeTabPath, ideState.languageOverrides]);

  const activeContents = fileQuery.data?.contents ?? "";

  // Language Intelligence: Built-in TypeScript Service + Host LSP Bridge (M4)
  const {
    lspStatusData,
    lspEngineLabel,
    diagnosticsItems,
    editorDiagnostics,
    lspCompletionSource,
    lspHoverProvider,
    handleGoToDefinition,
    clearDiagnosticsForPrefix,
    resetLspDiagnostics,
  } = useCodeSurfaceLsp({
    environmentId,
    effectiveCwd,
    threadRef,
    activeTabPath,
    isBinary,
    hasFileData: fileQuery.data !== null,
    activeContents,
    activeLanguageSpec,
    onClearSelectedRevision: clearSelectedRevision,
    openFileAction,
  });

  // Integrated Live Debugger: Node V8 Inspector CDP + Python bdb (M5)
  const {
    debugSession,
    debugBusy,
    activeDebugLine,
    handleStartDebugSession,
    handleDebugControl,
    handleDebugEvaluate,
    handleSendDebugStateToChat,
    resetDebugState,
    stopAndResetDebugSession,
  } = useCodeSurfaceDebugger({
    environmentId,
    effectiveCwd,
    threadRef,
    activeTabPath,
    isMobilePortrait,
    workspaceBreakpoints,
    composerRef,
    formatChatReferencePath,
    returnToChatAndFocusComposer,
    onClearSelectedRevision: clearSelectedRevision,
    openFileAction,
    setBottomPanelTabAction,
  });

  // File Save Coordination, Dirty Tracking & External Conflict Detection
  const {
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
  } = useCodeSurfaceSave({
    environmentId,
    effectiveCwd,
    activeTabPath,
    isBinary,
    fileQuery,
    diffMarkersRefresh: diffMarkersQuery.refresh,
    blameRefresh: blameQuery.refresh,
    onPendingChange,
    saveControlRef,
  });

  const previousEffectiveCwdRef = useRef(effectiveCwd);
  useEffect(() => {
    const previousCwd = previousEffectiveCwdRef.current;
    if (previousCwd === effectiveCwd) return;
    previousEffectiveCwdRef.current = effectiveCwd;
    resetSaveStateForCwdChange();
    resetLspDiagnostics();
    setSelectedRevisionHash(null);
    setConditionDialog(null);
    setMobileDrawerTab(null);
    resetDebugState();
  }, [effectiveCwd, resetDebugState, resetLspDiagnostics, resetSaveStateForCwdChange]);

  const handleAskChatToFixDiagnostic = useCallback(
    (diag: CodeDiagnosticItem) => {
      const composer = composerRef?.current;
      if (!composer) return;
      const mention = serializeComposerFileLink(
        `${formatChatReferencePath(diag.filePath)}:L${diag.line}`,
      );
      composer.insertTextAtEnd(
        `Please fix this ${diag.severity} at ${mention} (${diag.source ?? "LSP"}): ${diag.message}\n`,
        { ensureLeadingBoundary: true },
      );
      returnToChatAndFocusComposer();
    },
    [composerRef, formatChatReferencePath, returnToChatAndFocusComposer],
  );

  const handleReferenceRevisionInChat = useCallback(
    (info: {
      readonly shortHash: string;
      readonly authorName: string;
      readonly subject: string;
      readonly diff: string;
    }) => {
      const composer = composerRef?.current;
      if (!composer || !activeTabPath) return;
      const snippet =
        info.diff.length > 2_000 ? `${info.diff.slice(0, 2_000)}\n...(truncated)` : info.diff;
      const text = [
        `Regarding commit \`${info.shortHash}\` on \`${formatChatReferencePath(activeTabPath)}\` by ${info.authorName}: "${info.subject}"`,
        snippet ? `\`\`\`diff\n${snippet}\n\`\`\`` : "",
      ]
        .filter(Boolean)
        .join("\n");
      composer.insertTextAtEnd(`${text}\n`, { ensureLeadingBoundary: true });
      returnToChatAndFocusComposer();
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "Revision referenced in chat",
          description: `${info.shortHash} · ${info.subject}`,
        }),
      );
    },
    [activeTabPath, composerRef, formatChatReferencePath, returnToChatAndFocusComposer],
  );

  const gitHistorySlot = (
    <CodeGitHistorySidebar
      environmentId={environmentId}
      cwd={effectiveCwd}
      activeTabPath={activeTabPath}
      selectedCommitHash={selectedRevisionHash}
      blameEnabled={effectiveBlameEnabled}
      blameDisplayMode={isMobilePortrait ? "inline" : ideState.blameDisplayMode}
      compactMobile={isMobilePortrait}
      onToggleBlame={() => {
        if (isMobilePortrait) {
          setMobileBlameOverride(!effectiveBlameEnabled);
        } else {
          toggleBlameAction(threadRef);
        }
      }}
      onSetBlameMode={(mode) => {
        if (isMobilePortrait) {
          setMobileBlameOverride(true);
          return;
        }
        setBlameDisplayModeAction(threadRef, mode);
      }}
      onSelectCommit={(commit) => {
        if (!activeTabPath) {
          toastManager.add({
            type: "info",
            title: "Open a file to inspect its revision diff",
            description: `${commit.shortHash} · ${commit.subject}`,
          });
          return;
        }
        setSelectedRevisionHash(commit.hash);
        setMobileDrawerTab(null);
      }}
    />
  );

  const debugSlot = (
    <CodeDebugSidebar
      key={effectiveCwd}
      environmentId={environmentId}
      cwd={effectiveCwd}
      activeTabPath={activeTabPath}
      breakpoints={workspaceBreakpoints}
      session={debugSession}
      busy={debugBusy}
      compactMobile={isMobilePortrait}
      onStartSession={handleStartDebugSession}
      onControl={handleDebugControl}
      onJumpToLocation={(relPath, line, column) => {
        setSelectedRevisionHash(null);
        setMobileDrawerTab(null);
        openFileAction(threadRef, relPath, {
          line,
          ...(column !== undefined ? { column } : {}),
        });
      }}
      onToggleBreakpointEnabled={(id) => toggleBreakpointEnabledAction(workspaceKey, id)}
      onRemoveBreakpoint={(id) => removeBreakpointAction(workspaceKey, id)}
      onClearBreakpoints={() => clearWorkspaceBreakpointsAction(workspaceKey)}
      onSendDebugStateToChat={handleSendDebugStateToChat}
    />
  );

  const debugConsoleSlot = (
    <CodeDebugConsole
      session={debugSession}
      compactMobile={isMobilePortrait}
      onEvaluate={handleDebugEvaluate}
    />
  );

  const totalLines = useMemo(
    () => (activeContents.length > 0 ? activeContents.split("\n").length : 1),
    [activeContents],
  );
  const documentSymbols = useMemo(
    () =>
      activeTabPath && !isBinary
        ? extractDocumentSymbols(activeContents, activeLanguageSpec.id)
        : [],
    [activeContents, activeLanguageSpec.id, activeTabPath, isBinary],
  );
  const enclosingSymbol = useMemo(
    () => findEnclosingSymbol(documentSymbols, cursorInfo.line),
    [cursorInfo.line, documentSymbols],
  );

  const activeFileBreakpoints = useMemo(
    () =>
      activeTabPath ? workspaceBreakpoints.filter((bp) => bp.relativePath === activeTabPath) : [],
    [activeTabPath, workspaceBreakpoints],
  );

  const handleSwitchWorkspaceFolder = useCallback(
    async (nextFolderPath: string | null) => {
      const targetRoot = nextFolderPath ?? cwd;
      if (isSameWorkspaceRoot(targetRoot, effectiveCwd)) return;
      if (dirtyPathsRef.current.size > 0) {
        pauseAutoSave();
        const confirmed = await confirmInApp(
          "You have unsaved edits in the current folder. Switch folders and discard unsaved edits?",
          { confirmLabel: "Switch folder" },
        );
        if (!confirmed) {
          resumeAutoSave();
          return;
        }
      }
      stopAndResetDebugSession();
      discardAndClearForFolderSwitch();
      resetLspDiagnostics();
      setSelectedRevisionHash(null);
      setConditionDialog(null);
      setMobileDrawerTab(null);
      setCustomRootPathAction(threadRef, environmentId, nextFolderPath, cwd);
    },
    [
      cwd,
      dirtyPathsRef,
      discardAndClearForFolderSwitch,
      effectiveCwd,
      environmentId,
      pauseAutoSave,
      resetLspDiagnostics,
      resumeAutoSave,
      setCustomRootPathAction,
      stopAndResetDebugSession,
      threadRef,
    ],
  );

  const handleOpenFile = useCallback(
    (relativePath: string, reveal?: { line?: number; column?: number }) => {
      setSelectedRevisionHash(null);
      setMobileDrawerTab(null);
      openFileAction(threadRef, relativePath, reveal);
    },
    [openFileAction, threadRef],
  );

  const handleReferenceInChat = useCallback(
    (selection: CodeSelectionReference) => {
      if (!activeTabPath) return;
      const comment = buildFileReviewComment({
        id: nextFileCommentId(),
        filePath: formatChatReferencePath(activeTabPath),
        startLine: selection.startLine,
        endLine: selection.endLine,
        text: selection.note ?? "",
        contents: activeContents,
      });
      addReviewComment(composerDraftTarget, comment);
      returnToChatAndFocusComposer();
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "Referenced in chat",
          description: `${basename(activeTabPath)} (${comment.rangeLabel})`,
        }),
      );
    },
    [
      activeContents,
      activeTabPath,
      addReviewComment,
      composerDraftTarget,
      formatChatReferencePath,
      returnToChatAndFocusComposer,
    ],
  );

  const handleInsertMentionInChat = useCallback(
    (selection: { readonly startLine: number; readonly endLine: number }) => {
      if (!activeTabPath) return;
      const composer = composerRef?.current;
      if (!composer) {
        toastManager.add({
          type: "error",
          title: "Unable to insert mention",
          description: "Open a chat composer and try again.",
        });
        return;
      }
      const lineSuffix =
        selection.startLine === selection.endLine
          ? `:L${selection.startLine}`
          : `:L${selection.startLine}-L${selection.endLine}`;
      const mention = serializeComposerFileLink(
        `${formatChatReferencePath(activeTabPath)}${lineSuffix}`,
      );
      composer.insertTextAtEnd(`${mention} `, { ensureLeadingBoundary: true });
      returnToChatAndFocusComposer();
    },
    [activeTabPath, composerRef, formatChatReferencePath, returnToChatAndFocusComposer],
  );

  const handleReferenceWholeFile = useCallback(() => {
    if (!activeTabPath) return;
    const composer = composerRef?.current;
    if (!composer) return;
    const mention = serializeComposerFileLink(formatChatReferencePath(activeTabPath));
    composer.insertTextAtEnd(`${mention} `, { ensureLeadingBoundary: true });
    returnToChatAndFocusComposer();
  }, [activeTabPath, composerRef, formatChatReferencePath, returnToChatAndFocusComposer]);

  const handleToggleBreakpoint = useCallback(
    (line: number) => {
      if (!activeTabPath) return;
      toggleBreakpointAction(workspaceKey, activeTabPath, line);
    },
    [activeTabPath, toggleBreakpointAction, workspaceKey],
  );

  const handleEditBreakpointCondition = useCallback(
    (line: number) => {
      if (!activeTabPath) return;
      const existing = activeFileBreakpoints.find((bp) => bp.line === line);
      setConditionDialog({
        relativePath: activeTabPath,
        line,
        value: existing?.condition ?? "",
      });
    },
    [activeFileBreakpoints, activeTabPath],
  );

  const handleAfterCreatePath = useCallback(
    (createdPath: string) => {
      clearTrackedMetadataForPrefix(createdPath);
    },
    [clearTrackedMetadataForPrefix],
  );

  const handleAfterRenamePaths = useCallback(
    (fromPath: string, toPath: string) => {
      clearTrackedMetadataForPrefix(fromPath);
      clearTrackedMetadataForPrefix(toPath);
      clearDiagnosticsForPrefix(fromPath);
      retargetPathAction(threadRef, fromPath, toPath);
      retargetWorkspaceBreakpointsAction(workspaceKey, fromPath, toPath);
    },
    [
      clearDiagnosticsForPrefix,
      clearTrackedMetadataForPrefix,
      retargetPathAction,
      retargetWorkspaceBreakpointsAction,
      threadRef,
      workspaceKey,
    ],
  );

  const handleAfterDeletePath = useCallback(
    (deletedPath: string) => {
      acceptExternalContentsIfDeleted(deletedPath);
      clearTrackedMetadataForPrefix(deletedPath);
      clearDiagnosticsForPrefix(deletedPath);
      removePathAction(threadRef, deletedPath);
      removeWorkspaceBreakpointsAction(workspaceKey, deletedPath);
    },
    [
      acceptExternalContentsIfDeleted,
      clearDiagnosticsForPrefix,
      clearTrackedMetadataForPrefix,
      removePathAction,
      removeWorkspaceBreakpointsAction,
      threadRef,
      workspaceKey,
    ],
  );

  const bottomResizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => bottomResizeCleanupRef.current?.(), []);

  const startBottomPanelResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    bottomResizeCleanupRef.current?.();
    const startY = event.clientY;
    const startHeight = ideState.bottomPanelHeight;
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";

    const onMove = (moveEvent: PointerEvent) => {
      setBottomPanelHeightAction(threadRef, startHeight + (startY - moveEvent.clientY));
    };
    const cleanup = () => {
      document.body.style.removeProperty("cursor");
      document.body.style.removeProperty("user-select");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      if (bottomResizeCleanupRef.current === cleanup) {
        bottomResizeCleanupRef.current = null;
      }
    };
    bottomResizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  };

  // Global keyboard shortcuts scoped to when focus is inside the Code IDE surface
  useEffect(() => {
    const root = containerRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const nextWidth = Math.round(entry.contentRect.width);
      if (nextWidth > 0) {
        setContainerWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      }
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const isMac = isMacPlatform(typeof navigator === "undefined" ? "" : navigator.platform);
    const handleKeyDown = (event: KeyboardEvent) => {
      const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && key === "s" && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        event.stopPropagation();
        handleSaveNow();
        return;
      }
      if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && key === "g") {
        event.preventDefault();
        event.stopPropagation();
        setQuickOpenMode("line");
        return;
      }
      if (mod && key === "p" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        setQuickOpenMode("files");
        return;
      }
      if (mod && event.shiftKey && key === "o") {
        event.preventDefault();
        event.stopPropagation();
        setQuickOpenMode("symbols");
        return;
      }
      if (mod && key === "b" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (isMobilePortrait) {
          setMobileDrawerTab((curr) => (curr === "files" ? null : "files"));
        } else {
          setSidebarOpenAction(threadRef, !ideState.sidebarOpen);
        }
        return;
      }
      if (mod && key === "j" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (isMobilePortrait) {
          setMobileDrawerTab((curr) => (curr === "problems" ? null : "problems"));
        } else {
          setBottomPanelOpenAction(threadRef, !ideState.bottomPanelOpen);
        }
      }
    };
    root.addEventListener("keydown", handleKeyDown);
    return () => root.removeEventListener("keydown", handleKeyDown);
  }, [
    handleSaveNow,
    ideState.bottomPanelOpen,
    ideState.sidebarOpen,
    isMobilePortrait,
    setBottomPanelOpenAction,
    setSidebarOpenAction,
    threadRef,
  ]);

  const errorCount = diagnosticsItems.filter((item) => item.severity === "error").length;
  const warningCount = diagnosticsItems.filter((item) => item.severity === "warning").length;
  const activeReveal =
    pendingReveal && pendingReveal.relativePath === activeTabPath ? pendingReveal : null;
  const activeBlameLine = blameLines?.get(cursorInfo.line) ?? null;

  const canEditActiveFile =
    activeTabPath !== null &&
    !isBinary &&
    fileQuery.data !== null &&
    !fileQuery.data.truncated &&
    selectedRevisionHash === null;

  // Keep one unified outer container and center editor slot so ResizeObserver,
  // scoped shortcuts, and CodeMirror's EditorView (undo stack, cursor, scroll)
  // never unmount when crossing between desktop and mobile-portrait layouts.
  return (
    <div
      ref={containerRef}
      data-code-ide-panel={`${environmentId}:${effectiveCwd}`}
      data-code-ide-layout={layoutMode}
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground"
      style={
        isMobilePortrait && keyboardInset > 0 ? { paddingBottom: `${keyboardInset}px` } : undefined
      }
    >
      {/* Quick Open / Go to Symbol / Go to Line Palette (mounted only while open) */}
      {quickOpenMode !== null ? (
        <CodeQuickOpenDialog
          mode={quickOpenMode}
          environmentId={environmentId}
          cwd={effectiveCwd}
          theme={resolvedTheme}
          compactMobile={isMobilePortrait}
          symbols={documentSymbols}
          totalLines={totalLines}
          onClose={() => setQuickOpenMode(null)}
          onSelectFile={(path) => handleOpenFile(path)}
          onJumpToLine={(line) => {
            if (activeTabPath) handleOpenFile(activeTabPath, { line });
          }}
        />
      ) : null}

      {/* Main IDE body: optional Desktop Activity Rail + Sidebar | unified Center Workspace */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!isMobilePortrait ? (
          <CodeIdeSidebar
            environmentId={environmentId}
            cwd={effectiveCwd}
            projectName={effectiveWorkspaceName}
            isExternalRoot={isExternalRoot}
            threadRef={threadRef}
            theme={resolvedTheme}
            openTabs={ideState.openTabs}
            activeTabPath={activeTabPath}
            dirtyPaths={dirtyPaths}
            sidebarOpen={ideState.sidebarOpen}
            sidebarView={ideState.sidebarView}
            sidebarWidth={ideState.sidebarWidth}
            symbols={documentSymbols}
            vcsStatus={vcsStatus}
            gitHistorySlot={gitHistorySlot}
            debugSlot={debugSlot}
            breakpointCount={workspaceBreakpoints.length}
            problemCount={errorCount + warningCount}
            onToggleSidebarView={(view) => toggleSidebarViewAction(threadRef, view)}
            onSidebarWidthChange={(width) => setSidebarWidthAction(threadRef, width)}
            onOpenFile={handleOpenFile}
            onCloseTab={(path) => closeTabAction(threadRef, path)}
            onOpenExternalFolder={() => setExternalFolderDialogOpen(true)}
            onResetExternalFolder={() => void handleSwitchWorkspaceFolder(null)}
            onBeforeRenamePath={handleBeforeRenamePath}
            onAfterCreatePath={handleAfterCreatePath}
            onAfterRenamePaths={handleAfterRenamePaths}
            onAfterDeletePath={handleAfterDeletePath}
          />
        ) : null}

        {/* Center workspace column (stable across layout transitions) */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {isMobilePortrait ? (
            <CodeMobileHeader
              activeTabPath={activeTabPath}
              openTabsCount={ideState.openTabs.length}
              hasAnyDirtyTab={dirtyPaths.size > 0}
              isExternalRoot={isExternalRoot}
              activeSaveStatus={activeSaveStatus}
              theme={resolvedTheme}
              wordWrap={effectiveWordWrap}
              blameEnabled={effectiveBlameEnabled}
              errorCount={errorCount}
              warningCount={warningCount}
              activeLanguageSpec={activeLanguageSpec}
              languageOverride={
                activeTabPath ? ideState.languageOverrides[activeTabPath] : undefined
              }
              onOpenDrawer={(tab) => setMobileDrawerTab(tab)}
              onOpenQuickOpen={() => setQuickOpenMode("files")}
              onOpenGoToLine={() => setQuickOpenMode("line")}
              onOpenGoToSymbol={() => setQuickOpenMode("symbols")}
              onOpenFind={() => editorApiRef.current?.openFind()}
              onSaveNow={handleSaveNow}
              onRetrySave={handleRetrySave}
              onReferenceInChat={handleReferenceWholeFile}
              onToggleWordWrap={() => setWordWrapOverride(!effectiveWordWrap)}
              onToggleBlame={() => setMobileBlameOverride(!effectiveBlameEnabled)}
              onSelectLanguage={(langId) => {
                if (activeTabPath) {
                  setLanguageOverrideAction(threadRef, activeTabPath, langId);
                }
              }}
              onCloseCurrentTab={() => {
                if (activeTabPath) closeTabAction(threadRef, activeTabPath);
              }}
              onCloseOtherTabs={() => {
                if (activeTabPath) closeOtherTabsAction(threadRef, activeTabPath);
              }}
              onOpenExternalFolder={() => setExternalFolderDialogOpen(true)}
              onResetExternalFolder={() => void handleSwitchWorkspaceFolder(null)}
            />
          ) : (
            <CodeSurfaceTabBar
              environmentId={environmentId}
              primaryEnvironmentId={primaryEnvironmentId}
              effectiveCwd={effectiveCwd}
              resolvedTheme={resolvedTheme}
              openTabs={ideState.openTabs}
              activeTabPath={activeTabPath}
              dirtyPaths={dirtyPaths}
              sidebarOpen={ideState.sidebarOpen}
              bottomPanelOpen={ideState.bottomPanelOpen}
              blameEnabled={ideState.blameEnabled}
              effectiveWordWrap={effectiveWordWrap}
              activeSaveStatus={activeSaveStatus}
              enclosingSymbol={enclosingSymbol}
              keybindings={keybindings}
              availableEditors={availableEditors}
              onToggleSidebar={() => setSidebarOpenAction(threadRef, !ideState.sidebarOpen)}
              onSelectTab={(tabPath) => setActiveTabAction(threadRef, tabPath)}
              onCloseTab={(tabPath) => closeTabAction(threadRef, tabPath)}
              onCloseOtherTabs={(tabPath) => closeOtherTabsAction(threadRef, tabPath)}
              onCloseAllTabs={() => closeAllTabsAction(threadRef)}
              onOpenQuickOpen={() => setQuickOpenMode("files")}
              onOpenSymbols={() => setQuickOpenMode("symbols")}
              onToggleBottomPanel={() =>
                setBottomPanelOpenAction(threadRef, !ideState.bottomPanelOpen)
              }
              onSaveNow={handleSaveNow}
              onRetrySave={handleRetrySave}
              onReferenceWholeFile={handleReferenceWholeFile}
              onToggleBlame={() => toggleBlameAction(threadRef)}
              onToggleWordWrap={() => setWordWrapOverride(!effectiveWordWrap)}
            />
          )}

          {/* Disk conflict banner */}
          <CodeSurfaceConflictBanner
            activeSaveStatus={activeSaveStatus}
            onReloadFromDisk={handleReloadFromDisk}
            onOverwriteDisk={handleOverwriteDisk}
          />

          {/* Unified editor viewport / empty state (never unmounts on desktop <-> mobile transition) */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {!activeTabPath ? (
              isMobilePortrait ? (
                <CodeMobileEmptyState
                  cwd={effectiveCwd}
                  projectName={effectiveWorkspaceName}
                  isExternalRoot={isExternalRoot}
                  theme={resolvedTheme}
                  vcsStatus={vcsStatus}
                  onOpenQuickOpen={() => setQuickOpenMode("files")}
                  onOpenExplorer={() => setMobileDrawerTab("files")}
                  onOpenSearch={() => setMobileDrawerTab("search")}
                  onOpenExternalFolder={() => setExternalFolderDialogOpen(true)}
                  onResetExternalFolder={() => void handleSwitchWorkspaceFolder(null)}
                  onOpenFile={(path) => handleOpenFile(path)}
                />
              ) : (
                <CodeSurfaceDesktopEmptyState
                  isExternalRoot={isExternalRoot}
                  effectiveCwd={effectiveCwd}
                  resolvedTheme={resolvedTheme}
                  vcsStatus={vcsStatus}
                  onResetExternalFolder={() => void handleSwitchWorkspaceFolder(null)}
                  onOpenQuickOpen={() => setQuickOpenMode("files")}
                  onOpenSearchSidebar={() => toggleSidebarViewAction(threadRef, "search")}
                  onOpenExternalFolder={() => setExternalFolderDialogOpen(true)}
                  onOpenFile={(path) => handleOpenFile(path)}
                />
              )
            ) : isBinary ? (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
                <p>
                  <span className="font-mono text-foreground">{activeTabPath}</span> is a binary or
                  media asset and cannot be edited as source code.
                </p>
              </div>
            ) : fileQuery.data === null && fileQuery.isPending ? (
              <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
                <LoaderCircle className="size-5 animate-spin" />
              </div>
            ) : fileQuery.data === null ? (
              <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs text-destructive">
                {fileQuery.error ?? "Unable to open this file."}
              </div>
            ) : selectedRevisionHash ? (
              <CodeRevisionDiffViewer
                environmentId={environmentId}
                cwd={effectiveCwd}
                relativePath={activeTabPath}
                commitHash={selectedRevisionHash}
                canRestore={!fileQuery.data.truncated}
                compactMobile={isMobilePortrait}
                onClose={() => setSelectedRevisionHash(null)}
                onRestoreRevision={(contents, shortHash) => {
                  handleContentsChange(contents);
                  setSelectedRevisionHash(null);
                  bumpEditorReloadNonce();
                  toastManager.add(
                    stackedThreadToast({
                      type: "success",
                      title: "Restored file from revision",
                      description: `${basename(activeTabPath)} restored to ${shortHash}`,
                    }),
                  );
                }}
                onReferenceRevisionInChat={handleReferenceRevisionInChat}
              />
            ) : (
              <CodeEditorViewport
                key={effectiveCwd}
                relativePath={activeTabPath}
                referencePath={formatChatReferencePath(activeTabPath)}
                contents={fileQuery.data.contents}
                reloadNonce={editorReloadNonce}
                languageId={activeLanguageSpec.id}
                theme={resolvedTheme}
                wordWrap={effectiveWordWrap}
                compactMobile={isMobilePortrait}
                editorApiRef={editorApiRef}
                onSelectionNoteModeChange={setSelectionNoteMode}
                readOnly={fileQuery.data.truncated}
                revealLine={activeReveal?.line ?? null}
                revealColumn={activeReveal?.column ?? null}
                revealRequestId={activeReveal?.requestId ?? 0}
                breakpoints={activeFileBreakpoints}
                activeDebugLine={activeDebugLine}
                gitDiffMarkers={gitDiffMarkers}
                blameLines={blameLines}
                blameEnabled={effectiveBlameEnabled}
                blameDisplayMode={isMobilePortrait ? "inline" : ideState.blameDisplayMode}
                diagnostics={editorDiagnostics}
                extraCompletionSource={lspCompletionSource}
                hoverProvider={lspHoverProvider}
                onGoToDefinition={handleGoToDefinition}
                getWorkspaceFiles={() => workspaceFilePathsRef.current}
                onChange={handleContentsChange}
                onSaveNow={handleSaveNow}
                onCursorChange={setCursorInfo}
                onToggleBreakpoint={handleToggleBreakpoint}
                onEditBreakpointCondition={handleEditBreakpointCondition}
                onReferenceInChat={handleReferenceInChat}
                onInsertMentionInChat={handleInsertMentionInChat}
                onBlameCommitClick={(hash) => setSelectedRevisionHash(hash)}
                onOpenQuickOpen={() => setQuickOpenMode("files")}
                onOpenGoToSymbol={() => setQuickOpenMode("symbols")}
                onOpenGoToLine={() => setQuickOpenMode("line")}
                onRevealHandled={(requestId) => clearPendingRevealAction(threadRef, requestId)}
              />
            )}
          </div>

          {isMobilePortrait ? (
            canEditActiveFile && !selectionNoteMode ? (
              <CodeMobileAccessoryBar
                editorApiRef={editorApiRef}
                showDismissKeyboard={keyboardInset > 0 || hasTouchKeyboardFocus}
              />
            ) : null
          ) : ideState.bottomPanelOpen ? (
            <CodeSurfaceBottomPanel
              height={ideState.bottomPanelHeight}
              activeTab={ideState.bottomPanelTab}
              errorCount={errorCount}
              warningCount={warningCount}
              diagnosticsItems={diagnosticsItems}
              debugConsoleSlot={debugConsoleSlot}
              onStartResize={startBottomPanelResize}
              onSelectTab={(tab) => setBottomPanelTabAction(threadRef, tab)}
              onClose={() => setBottomPanelOpenAction(threadRef, false)}
              onOpenDiagnostic={(diag) =>
                handleOpenFile(diag.filePath, {
                  line: diag.line,
                  column: diag.column,
                })
              }
              onAskChatToFixDiagnostic={handleAskChatToFixDiagnostic}
            />
          ) : null}
        </div>
      </div>

      {/* Status bar: compact mobile strip (hidden while touch keyboard is active) or full desktop status bar */}
      {isMobilePortrait ? (
        keyboardInset === 0 && !hasTouchKeyboardFocus ? (
          <CodeMobileStatusBar
            workspaceName={effectiveWorkspaceName}
            isExternalRoot={isExternalRoot}
            vcsBranch={vcsStatus?.refName ?? null}
            errorCount={errorCount}
            warningCount={warningCount}
            cursorInfo={cursorInfo}
            activeTabPath={activeTabPath}
            activeLanguageLabel={activeLanguageSpec.label}
            onOpenExternalFolder={() => setExternalFolderDialogOpen(true)}
            onOpenGit={() => setMobileDrawerTab("git")}
            onOpenProblems={() => setMobileDrawerTab("problems")}
            onOpenGoToLine={() => setQuickOpenMode("line")}
          />
        ) : null
      ) : (
        <CodeSurfaceDesktopStatusBar
          isExternalRoot={isExternalRoot}
          effectiveCwd={effectiveCwd}
          effectiveWorkspaceName={effectiveWorkspaceName}
          vcsRefName={vcsStatus?.refName ?? null}
          errorCount={errorCount}
          warningCount={warningCount}
          breakpointCount={workspaceBreakpoints.length}
          activeBlameLine={activeBlameLine}
          activeTabPath={activeTabPath}
          cursorInfo={cursorInfo}
          activeLanguageSpec={activeLanguageSpec}
          activeLanguageOverride={
            activeTabPath ? ideState.languageOverrides[activeTabPath] : undefined
          }
          lspEngineLabel={lspEngineLabel}
          lspStatusData={lspStatusData}
          onOpenExternalFolder={() => setExternalFolderDialogOpen(true)}
          onOpenGitSidebar={() => toggleSidebarViewAction(threadRef, "git")}
          onToggleProblemsPanel={() => {
            if (ideState.bottomPanelOpen && ideState.bottomPanelTab === "problems") {
              setBottomPanelOpenAction(threadRef, false);
            } else {
              setBottomPanelTabAction(threadRef, "problems");
            }
          }}
          onOpenDebugSidebar={() => toggleSidebarViewAction(threadRef, "debug")}
          onOpenGoToLine={() => setQuickOpenMode("line")}
          onSelectLanguageOverride={(path, langId) =>
            setLanguageOverrideAction(threadRef, path, langId)
          }
        />
      )}

      {isMobilePortrait && mobileDrawerTab !== null ? (
        <CodeMobileDrawerSheet
          openTab={mobileDrawerTab}
          keyboardInset={keyboardInset}
          environmentId={environmentId}
          cwd={effectiveCwd}
          projectName={effectiveWorkspaceName}
          isExternalRoot={isExternalRoot}
          threadRef={threadRef}
          theme={resolvedTheme}
          openTabs={ideState.openTabs}
          activeTabPath={activeTabPath}
          dirtyPaths={dirtyPaths}
          symbols={documentSymbols}
          vcsStatus={vcsStatus}
          diagnosticsItems={diagnosticsItems}
          gitHistorySlot={gitHistorySlot}
          debugSlot={debugSlot}
          debugConsoleSlot={debugConsoleSlot}
          onSelectDrawerTab={(tab) => setMobileDrawerTab(tab)}
          onClose={() => setMobileDrawerTab(null)}
          onOpenFile={handleOpenFile}
          onCloseTab={(path) => closeTabAction(threadRef, path)}
          onOpenExternalFolder={() => setExternalFolderDialogOpen(true)}
          onResetExternalFolder={() => void handleSwitchWorkspaceFolder(null)}
          onAskChatToFixDiagnostic={handleAskChatToFixDiagnostic}
          onBeforeRenamePath={handleBeforeRenamePath}
          onAfterCreatePath={handleAfterCreatePath}
          onAfterRenamePaths={handleAfterRenamePaths}
          onAfterDeletePath={handleAfterDeletePath}
        />
      ) : null}

      <CodeExternalFolderDialog
        open={externalFolderDialogOpen}
        environmentId={environmentId}
        projectCwd={cwd}
        projectName={projectName}
        activeCwd={effectiveCwd}
        isExternalRoot={isExternalRoot}
        recentFolders={recentExternalFolders}
        onOpenChange={setExternalFolderDialogOpen}
        onSelectFolder={(nextFolder) => void handleSwitchWorkspaceFolder(nextFolder)}
      />

      {/* Conditional Breakpoint Dialog */}
      <CodeBreakpointConditionDialog
        dialog={conditionDialog}
        onClose={() => setConditionDialog(null)}
        onChangeValue={(value) => setConditionDialog((curr) => (curr ? { ...curr, value } : null))}
        onSubmit={(dialog) => {
          setBreakpointConditionAction(
            workspaceKey,
            dialog.relativePath,
            dialog.line,
            dialog.value,
          );
          setConditionDialog(null);
        }}
      />
    </div>
  );
}
