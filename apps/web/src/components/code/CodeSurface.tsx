import type {
  EditorId,
  EnvironmentId,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  useProjectEntriesQuery,
  useProjectFileQuery,
} from "~/components/files/projectFilesQueryState";
import { confirmInApp } from "~/components/ui/appConfirm";
import { toastManager } from "~/components/ui/toast";
import type { DraftId } from "~/composerDraftStore";
import { useOnScreenKeyboard } from "~/hooks/useOnScreenKeyboard";
import { useTheme } from "~/hooks/useTheme";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";

import { CodeDebugConsole, CodeDebugSidebar } from "./CodeDebugPanel";
import type { CodeCursorInfo, CodeEditorApi } from "./CodeEditorViewport";
import { CodeGitHistorySidebar } from "./CodeGitHistoryPanel";
import { CodeIdeSidebar } from "./CodeIdeSidebar";
import { resolveEffectiveBlameEnabled, resolveEffectiveCodeWordWrap } from "./codeLayoutMode";
import { CodeMobileAccessoryBar } from "./CodeMobileChrome";
import { CodeQuickOpenDialog, type CodeQuickOpenMode } from "./CodeQuickOpenDialog";
import { isSameWorkspaceRoot } from "./codeIdeStore";
import { extractDocumentSymbols, findEnclosingSymbol } from "./codeSymbols";
import { detectCodeLanguage, getCodeLanguageSpec } from "./languageRegistry";
import {
  type BreakpointConditionDialogState,
  CodeSurfaceBottomPanel,
  CodeSurfaceConflictBanner,
} from "./surface/CodeSurfaceChrome";
import { CodeSurfaceEditorStage } from "./surface/CodeSurfaceEditorStage";
import { CodeSurfaceOverlays } from "./surface/CodeSurfaceOverlays";
import { CodeSurfaceHeaderBar, CodeSurfaceStatusBar } from "./surface/CodeSurfaceResponsiveChrome";
import {
  type CodeDiagnosticItem,
  type CodeSurfaceSaveControlHandle,
  isBinaryPreviewPath,
} from "./surface/codeSurfaceUtils";
import { useCodeSurfaceChatActions } from "./surface/useCodeSurfaceChatActions";
import { useCodeSurfaceDebugger } from "./surface/useCodeSurfaceDebugger";
import { useCodeSurfaceGitContext } from "./surface/useCodeSurfaceGitContext";
import { useCodeSurfaceIdeStore } from "./surface/useCodeSurfaceIdeStore";
import {
  useCodeSurfaceKeyboardAndResize,
  useCodeSurfaceViewportLayout,
} from "./surface/useCodeSurfaceLayout";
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
  const usesOnScreenKeyboard = useOnScreenKeyboard();
  const {
    containerRef,
    layoutMode,
    isMobilePortrait,
    isNarrowViewport,
    keyboardInset,
    hasTouchKeyboardFocus,
    mobileDrawerTab,
    setMobileDrawerTab,
  } = useCodeSurfaceViewportLayout();
  const editorApiRef = useRef<CodeEditorApi | null>(null);
  const [selectionNoteMode, setSelectionNoteMode] = useState(false);

  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const {
    ideState,
    recentExternalFolders,
    isExternalRoot,
    effectiveCwd,
    effectiveWorkspaceName,
    workspaceKey,
    pendingReveal,
    workspaceBreakpoints,
    openFileAction,
    setCustomRootPathAction,
    clearPendingRevealAction,
    setActiveTabAction,
    closeTabAction,
    closeOtherTabsAction,
    closeAllTabsAction,
    retargetPathAction,
    removePathAction,
    setSidebarOpenAction,
    setSidebarViewAction,
    toggleSidebarViewAction,
    setSidebarWidthAction,
    setBottomPanelOpenAction,
    setBottomPanelTabAction,
    setBottomPanelHeightAction,
    toggleBlameAction,
    setBlameDisplayModeAction,
    setLanguageOverrideAction,
    toggleBreakpointAction,
    setBreakpointConditionAction,
    toggleBreakpointEnabledAction,
    removeBreakpointAction,
    retargetWorkspaceBreakpointsAction,
    removeWorkspaceBreakpointsAction,
    clearWorkspaceBreakpointsAction,
  } = useCodeSurfaceIdeStore(environmentId, cwd, projectName, threadRef);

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
  const {
    selectedRevisionHash,
    setSelectedRevisionHash,
    clearSelectedRevision,
    blameLines,
    gitDiffMarkers,
    refreshBlame,
    refreshDiffMarkers,
  } = useCodeSurfaceGitContext({
    environmentId,
    effectiveCwd,
    activeTabPath,
    isBinary,
    effectiveBlameEnabled,
  });

  const activeLanguageSpec = useMemo(() => {
    if (!activeTabPath) return getCodeLanguageSpec("plaintext");
    const override = ideState.languageOverrides[activeTabPath];
    return override ? getCodeLanguageSpec(override) : detectCodeLanguage(activeTabPath);
  }, [activeTabPath, ideState.languageOverrides]);

  const activeContents = fileQuery.data?.contents ?? "";

  const {
    composerRef,
    returnToChatAndFocusComposer,
    formatChatReferencePath,
    handleAskChatToFixDiagnostic,
    handleReferenceRevisionInChat,
    handleReferenceInChat,
    handleInsertMentionInChat,
    handleReferenceWholeFile,
  } = useCodeSurfaceChatActions({
    activeTabPath,
    activeContents,
    effectiveCwd,
    isExternalRoot,
    composerDraftTarget,
    onReturnToChat,
  });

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
    diffMarkersRefresh: refreshDiffMarkers,
    blameRefresh: refreshBlame,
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
  }, [
    effectiveCwd,
    resetDebugState,
    resetLspDiagnostics,
    resetSaveStateForCwdChange,
    setMobileDrawerTab,
    setSelectedRevisionHash,
  ]);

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
      setMobileDrawerTab,
      setSelectedRevisionHash,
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
    [openFileAction, setMobileDrawerTab, setSelectedRevisionHash, threadRef],
  );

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

  const { startBottomPanelResize } = useCodeSurfaceKeyboardAndResize({
    containerRef,
    threadRef,
    isMobilePortrait,
    sidebarOpen: ideState.sidebarOpen,
    bottomPanelOpen: ideState.bottomPanelOpen,
    bottomPanelHeight: ideState.bottomPanelHeight,
    handleSaveNow,
    setQuickOpenMode,
    setMobileDrawerTab,
    setSidebarOpenAction,
    setBottomPanelOpenAction,
    setBottomPanelHeightAction,
  });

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
            onSelectSidebarView={(view) => setSidebarViewAction(threadRef, view)}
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
          <CodeSurfaceHeaderBar
            isMobilePortrait={isMobilePortrait}
            environmentId={environmentId}
            primaryEnvironmentId={primaryEnvironmentId}
            effectiveCwd={effectiveCwd}
            resolvedTheme={resolvedTheme}
            openTabs={ideState.openTabs}
            activeTabPath={activeTabPath}
            dirtyPaths={dirtyPaths}
            isExternalRoot={isExternalRoot}
            sidebarOpen={ideState.sidebarOpen}
            bottomPanelOpen={ideState.bottomPanelOpen}
            desktopBlameEnabled={ideState.blameEnabled}
            effectiveBlameEnabled={effectiveBlameEnabled}
            effectiveWordWrap={effectiveWordWrap}
            activeSaveStatus={activeSaveStatus}
            errorCount={errorCount}
            warningCount={warningCount}
            activeLanguageSpec={activeLanguageSpec}
            languageOverride={activeTabPath ? ideState.languageOverrides[activeTabPath] : undefined}
            enclosingSymbol={enclosingSymbol}
            keybindings={keybindings}
            availableEditors={availableEditors}
            onOpenMobileDrawer={(tab) => setMobileDrawerTab(tab)}
            onOpenQuickOpen={() => setQuickOpenMode("files")}
            onOpenGoToLine={() => setQuickOpenMode("line")}
            onOpenGoToSymbol={() => setQuickOpenMode("symbols")}
            onOpenFind={() => editorApiRef.current?.openFind()}
            onToggleSidebar={() => setSidebarOpenAction(threadRef, !ideState.sidebarOpen)}
            onSelectTab={(tabPath) => setActiveTabAction(threadRef, tabPath)}
            onCloseTab={(tabPath) => closeTabAction(threadRef, tabPath)}
            onCloseOtherTabs={(tabPath) => closeOtherTabsAction(threadRef, tabPath)}
            onCloseAllTabs={() => closeAllTabsAction(threadRef)}
            onToggleBottomPanel={() =>
              setBottomPanelOpenAction(threadRef, !ideState.bottomPanelOpen)
            }
            onSaveNow={handleSaveNow}
            onRetrySave={handleRetrySave}
            onReferenceWholeFile={handleReferenceWholeFile}
            onToggleMobileBlame={() => setMobileBlameOverride(!effectiveBlameEnabled)}
            onToggleDesktopBlame={() => toggleBlameAction(threadRef)}
            onToggleWordWrap={() => setWordWrapOverride(!effectiveWordWrap)}
            onSelectLanguage={(langId) => {
              if (activeTabPath) {
                setLanguageOverrideAction(threadRef, activeTabPath, langId);
              }
            }}
            onOpenExternalFolder={() => setExternalFolderDialogOpen(true)}
            onResetExternalFolder={() => void handleSwitchWorkspaceFolder(null)}
          />

          {/* Disk conflict banner */}
          <CodeSurfaceConflictBanner
            activeSaveStatus={activeSaveStatus}
            onReloadFromDisk={handleReloadFromDisk}
            onOverwriteDisk={handleOverwriteDisk}
          />

          {/* Unified editor viewport / empty state (never unmounts on desktop <-> mobile transition) */}
          <CodeSurfaceEditorStage
            environmentId={environmentId}
            effectiveCwd={effectiveCwd}
            effectiveWorkspaceName={effectiveWorkspaceName}
            isExternalRoot={isExternalRoot}
            isMobilePortrait={isMobilePortrait}
            resolvedTheme={resolvedTheme}
            vcsStatus={vcsStatus}
            activeTabPath={activeTabPath}
            isBinary={isBinary}
            fileQuery={fileQuery}
            selectedRevisionHash={selectedRevisionHash}
            editorReloadNonce={editorReloadNonce}
            activeLanguageId={activeLanguageSpec.id}
            effectiveWordWrap={effectiveWordWrap}
            editorApiRef={editorApiRef}
            activeReveal={activeReveal}
            activeFileBreakpoints={activeFileBreakpoints}
            activeDebugLine={activeDebugLine}
            gitDiffMarkers={gitDiffMarkers}
            blameLines={blameLines}
            effectiveBlameEnabled={effectiveBlameEnabled}
            blameDisplayMode={isMobilePortrait ? "inline" : ideState.blameDisplayMode}
            editorDiagnostics={editorDiagnostics}
            lspCompletionSource={lspCompletionSource}
            lspHoverProvider={lspHoverProvider}
            formatChatReferencePath={formatChatReferencePath}
            getWorkspaceFiles={() => workspaceFilePathsRef.current}
            onSelectionNoteModeChange={setSelectionNoteMode}
            onGoToDefinition={handleGoToDefinition}
            onContentsChange={handleContentsChange}
            onSaveNow={handleSaveNow}
            onCursorChange={setCursorInfo}
            onToggleBreakpoint={handleToggleBreakpoint}
            onEditBreakpointCondition={handleEditBreakpointCondition}
            onReferenceInChat={handleReferenceInChat}
            onInsertMentionInChat={handleInsertMentionInChat}
            onSelectRevisionHash={setSelectedRevisionHash}
            onBumpEditorReloadNonce={bumpEditorReloadNonce}
            onReferenceRevisionInChat={handleReferenceRevisionInChat}
            onOpenQuickOpen={() => setQuickOpenMode("files")}
            onOpenGoToSymbol={() => setQuickOpenMode("symbols")}
            onOpenGoToLine={() => setQuickOpenMode("line")}
            onOpenMobileExplorer={() => setMobileDrawerTab("files")}
            onOpenMobileSearch={() => setMobileDrawerTab("search")}
            onOpenDesktopSearchSidebar={() => toggleSidebarViewAction(threadRef, "search")}
            onOpenExternalFolder={() => setExternalFolderDialogOpen(true)}
            onResetExternalFolder={() => void handleSwitchWorkspaceFolder(null)}
            onOpenFile={(path) => handleOpenFile(path)}
            onRevealHandled={(requestId) => clearPendingRevealAction(threadRef, requestId)}
          />

          {isMobilePortrait ? (
            canEditActiveFile &&
            !selectionNoteMode &&
            (isNarrowViewport || usesOnScreenKeyboard) ? (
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
      <CodeSurfaceStatusBar
        isMobilePortrait={isMobilePortrait}
        keyboardInset={keyboardInset}
        hasTouchKeyboardFocus={hasTouchKeyboardFocus}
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
        onOpenMobileGit={() => setMobileDrawerTab("git")}
        onOpenMobileProblems={() => setMobileDrawerTab("problems")}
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

      <CodeSurfaceOverlays
        isMobilePortrait={isMobilePortrait}
        mobileDrawerTab={mobileDrawerTab}
        keyboardInset={keyboardInset}
        environmentId={environmentId}
        projectCwd={cwd}
        projectName={projectName}
        effectiveCwd={effectiveCwd}
        effectiveWorkspaceName={effectiveWorkspaceName}
        isExternalRoot={isExternalRoot}
        recentExternalFolders={recentExternalFolders}
        threadRef={threadRef}
        resolvedTheme={resolvedTheme}
        openTabs={ideState.openTabs}
        activeTabPath={activeTabPath}
        dirtyPaths={dirtyPaths}
        documentSymbols={documentSymbols}
        vcsStatus={vcsStatus}
        diagnosticsItems={diagnosticsItems}
        gitHistorySlot={gitHistorySlot}
        debugSlot={debugSlot}
        debugConsoleSlot={debugConsoleSlot}
        externalFolderDialogOpen={externalFolderDialogOpen}
        conditionDialog={conditionDialog}
        onSelectDrawerTab={(tab) => setMobileDrawerTab(tab)}
        onCloseMobileDrawer={() => setMobileDrawerTab(null)}
        onOpenFile={handleOpenFile}
        onCloseTab={(path) => closeTabAction(threadRef, path)}
        onExternalFolderDialogOpenChange={setExternalFolderDialogOpen}
        onSelectFolder={(nextFolder) => void handleSwitchWorkspaceFolder(nextFolder)}
        onAskChatToFixDiagnostic={handleAskChatToFixDiagnostic}
        onBeforeRenamePath={handleBeforeRenamePath}
        onAfterCreatePath={handleAfterCreatePath}
        onAfterRenamePaths={handleAfterRenamePaths}
        onAfterDeletePath={handleAfterDeletePath}
        onCloseConditionDialog={() => setConditionDialog(null)}
        onChangeConditionValue={(value) =>
          setConditionDialog((curr) => (curr ? { ...curr, value } : null))
        }
        onSubmitConditionDialog={(dialog) => {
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
