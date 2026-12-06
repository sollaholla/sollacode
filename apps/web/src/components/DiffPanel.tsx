import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef, TurnId } from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useIsomorphicLayoutEffect } from "~/hooks/useLatestRef";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useAtomCommand } from "~/state/use-atom-command";
import { type DraftId } from "../composerDraftStore";
import { openDiffFilePrimaryAction, resolveDiffPathForWorkspace } from "../diffFileActions";
import { useDiffPanelStore } from "../diffPanelStore";
import { useClientSettings } from "../hooks/useSettings";
import { useTheme } from "../hooks/useTheme";
import { areAllDiffFilesCollapsed, toggleAllDiffFiles } from "../lib/diffCollapse";
import { buildFileDiffRenderKey, getDiffLineStat, resolveFileDiffPath } from "../lib/diffRendering";
import { syncDiffTokenContrast } from "../lib/diffTokenContrast";
import { vcsEnvironment } from "../state/vcs";
import { DiffPanelLoadingState, DiffPanelShell, type DiffPanelMode } from "./DiffPanelShell";
import { DiffFileHeaderMetadata, DiffFileHeaderPrefix } from "./diffPanel/DiffFileHeaderControls";
import { DiffPanelHeader } from "./diffPanel/DiffPanelHeader";
import { DiscardDiffFileDialog } from "./diffPanel/DiscardDiffFileDialog";
import {
  DIFF_PANEL_UNSAFE_CSS,
  EMPTY_COLLAPSED_DIFF_FILE_KEYS,
  type CollapsedDiffFilesState,
  type DiffThemeType,
  type PendingDiscardTarget,
  type PendingScrollTarget,
} from "./diffPanel/styles";
import { resolveDiffPanelThreadRef, useDiffPanelData } from "./diffPanel/useDiffPanelData";
import { AnnotatableCodeView, type AnnotatableCodeViewHandle } from "./diffs/AnnotatableCodeView";
import { DiffFileListRail } from "./diffs/DiffFileListRail";
import { DiffFindBar } from "./diffs/DiffFindBar";
import { findDiffMatches } from "./diffs/diffFind";
import {
  clearProjectFileQueryData,
  getProjectEntriesQueryAtom,
  getProjectFileQueryAtom,
} from "./files/projectFilesQueryState";
import { stackedThreadToast, toastManager } from "./ui/toast";

interface DiffPanelProps {
  mode?: DiffPanelMode;
  threadRef?: ScopedThreadRef | null;
  composerDraftTarget: ScopedThreadRef | DraftId;
  initialGitScope: "branch" | "unstaged";
}

export { resolveDiffPanelThreadRef };
export { DiffWorkerPoolProvider } from "./DiffWorkerPoolProvider";

export default function DiffPanel({
  mode = "inline",
  threadRef: explicitThreadRef,
  composerDraftTarget,
  initialGitScope: initialGitScopeProp,
}: DiffPanelProps) {
  const { resolvedTheme, diffThemeName } = useTheme();
  const settings = useClientSettings();
  const [initialGitScope] = useState(initialGitScopeProp);
  const diffRenderMode = useDiffPanelStore((state) => state.diffRenderMode);
  const setDiffRenderMode = useDiffPanelStore((state) => state.setDiffRenderMode);
  const [wordWrap, setWordWrap] = useState(settings.wordWrap);
  const [diffIgnoreWhitespace, setDiffIgnoreWhitespace] = useState(settings.diffIgnoreWhitespace);
  const [baseRefQuery, setBaseRefQuery] = useState("");
  const [fileRailOpen, setFileRailOpen] = useState(false);
  const [activeFileKey, setActiveFileKey] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findMatchIndex, setFindMatchIndex] = useState(0);
  const [findFocusNonce, setFindFocusNonce] = useState(0);
  const [pendingDiscardTarget, setPendingDiscardTarget] = useState<PendingDiscardTarget | null>(
    null,
  );
  const [discardingFilePath, setDiscardingFilePath] = useState<string | null>(null);
  const [pendingScrollTarget, setPendingScrollTarget] = useState<PendingScrollTarget | null>(null);
  const scrollNonceRef = useRef(0);
  const lastAutoJumpedSearchKeyRef = useRef<string | null>(null);
  const lastHandledSelectedFileRevealRef = useRef<string | null>(null);
  const previousScopeKeyRef = useRef<string | null>(null);
  const hasFindableDiffRef = useRef(false);
  const discardingFilePathRef = useRef<string | null>(null);
  useIsomorphicLayoutEffect(() => {
    discardingFilePathRef.current = discardingFilePath;
  });
  const discardFileCommand = useAtomCommand(vcsEnvironment.discardFile, {
    reportFailure: false,
  });
  const [collapsedDiffFiles, setCollapsedDiffFiles] = useState<CollapsedDiffFilesState>(() => ({
    scopeKey: null,
    fileKeys: EMPTY_COLLAPSED_DIFF_FILE_KEYS,
  }));
  const codeViewRef = useRef<AnnotatableCodeViewHandle>(null);
  const diffContainerRef = useRef<HTMLDivElement>(null);

  const {
    activeThreadRef,
    activeThread,
    activeCwd,
    activeRepositoryRoot,
    openInPreferredEditor,
    isGitRepo,
    orderedTurnDiffSummaries,
    inferredCheckpointTurnCountByTurnId,
    selectedTurnId,
    selectedGitScope,
    selectedBaseRef,
    selectedFilePath,
    selectedFileRevealRequestId,
    selectedTurn,
    latestTurn,
    selectedScopeLabel,
    reviewSectionId,
    collapseScopeKey,
    reviewSectionTitle,
    branchDiffPreview,
    selectedGitSource,
    baseRefChoices,
    valueForBaseRefChoice,
    baseRefItems,
    filteredBaseRefItems,
    isSelectedPatchTruncated,
    isLoadingSelectedPatch,
    selectedPatchError,
    hasNoNetChanges,
    renderablePatch,
    renderableFiles,
    canDiscardWorkingTreeFiles,
  } = useDiffPanelData({
    explicitThreadRef,
    initialGitScope,
    diffIgnoreWhitespace,
    baseRefQuery,
    resolvedTheme,
  });

  const collapsedDiffFileKeys =
    collapsedDiffFiles.scopeKey === collapseScopeKey
      ? collapsedDiffFiles.fileKeys
      : EMPTY_COLLAPSED_DIFF_FILE_KEYS;
  const codeViewFiles = useMemo(
    () =>
      renderableFiles.map((fileDiff) => {
        const fileKey = buildFileDiffRenderKey(fileDiff);
        return {
          fileDiff,
          filePath: resolveFileDiffPath(fileDiff),
          fileKey,
          collapsed: collapsedDiffFileKeys.has(fileKey),
        };
      }),
    [collapsedDiffFileKeys, renderableFiles],
  );
  const diffFileKeys = useMemo(() => codeViewFiles.map((file) => file.fileKey), [codeViewFiles]);
  const allDiffFilesCollapsed = areAllDiffFilesCollapsed(diffFileKeys, collapsedDiffFileKeys);
  const diffLineStat = useMemo(() => getDiffLineStat(renderableFiles), [renderableFiles]);

  const findResult = useMemo(
    () =>
      findOpen
        ? findDiffMatches(codeViewFiles, findQuery, { caseSensitive: findCaseSensitive })
        : { matches: [], truncated: false },
    [codeViewFiles, findCaseSensitive, findOpen, findQuery],
  );
  const diffMatches = findResult.matches;
  const boundedFindMatchIndex =
    diffMatches.length === 0
      ? 0
      : ((findMatchIndex % diffMatches.length) + diffMatches.length) % diffMatches.length;
  const activeFindMatch = findOpen ? (diffMatches[boundedFindMatchIndex] ?? null) : null;
  const findHighlightedLine = useMemo(
    () =>
      activeFindMatch
        ? {
            id: activeFindMatch.fileKey,
            range: {
              start: activeFindMatch.lineNumber,
              end: activeFindMatch.lineNumber,
              side: activeFindMatch.side,
            },
          }
        : null,
    [activeFindMatch],
  );

  useIsomorphicLayoutEffect(() => {
    hasFindableDiffRef.current = renderablePatch?.kind === "files" && codeViewFiles.length > 0;
  });

  const scopeChangedThisRender = previousScopeKeyRef.current !== collapseScopeKey;

  useEffect(() => {
    previousScopeKeyRef.current = collapseScopeKey;
    setActiveFileKey(null);
    setFindOpen(false);
    setFindMatchIndex(0);
    setPendingScrollTarget(null);
    lastHandledSelectedFileRevealRef.current = null;
    if (discardingFilePathRef.current === null) {
      setPendingDiscardTarget(null);
    }
  }, [collapseScopeKey]);

  const expandFileIfCollapsed = useCallback(
    (fileKey: string) => {
      setCollapsedDiffFiles((current) => {
        if (current.scopeKey !== collapseScopeKey || !current.fileKeys.has(fileKey)) {
          return current;
        }
        const next = new Set(current.fileKeys);
        next.delete(fileKey);
        return { scopeKey: collapseScopeKey, fileKeys: next };
      });
    },
    [collapseScopeKey],
  );

  const jumpToDiffFile = useCallback(
    (fileKey: string) => {
      setActiveFileKey(fileKey);
      expandFileIfCollapsed(fileKey);
      scrollNonceRef.current += 1;
      setPendingScrollTarget({ kind: "item", fileKey, nonce: scrollNonceRef.current });
    },
    [expandFileIfCollapsed],
  );

  const jumpToDiffMatch = useCallback(
    (index: number) => {
      if (diffMatches.length === 0) return;
      const wrapped = ((index % diffMatches.length) + diffMatches.length) % diffMatches.length;
      setFindMatchIndex(wrapped);
      const match = diffMatches[wrapped];
      if (!match) return;
      setActiveFileKey(match.fileKey);
      expandFileIfCollapsed(match.fileKey);
      scrollNonceRef.current += 1;
      setPendingScrollTarget({
        kind: "line",
        fileKey: match.fileKey,
        lineNumber: match.lineNumber,
        side: match.side,
        nonce: scrollNonceRef.current,
      });
    },
    [diffMatches, expandFileIfCollapsed],
  );

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    lastAutoJumpedSearchKeyRef.current = null;
    requestAnimationFrame(() => {
      diffContainerRef.current?.focus({ preventScroll: true });
    });
  }, []);

  useEffect(() => {
    if (scopeChangedThisRender) {
      lastAutoJumpedSearchKeyRef.current = null;
      return;
    }
    const searchKey =
      findOpen && findQuery.trim().length > 0
        ? `${findCaseSensitive ? "1" : "0"}:${findQuery}`
        : null;
    if (searchKey === lastAutoJumpedSearchKeyRef.current) return;
    lastAutoJumpedSearchKeyRef.current = searchKey;
    setFindMatchIndex(0);
    if (!searchKey) return;
    const firstMatch = diffMatches[0];
    if (!firstMatch) return;
    setActiveFileKey(firstMatch.fileKey);
    expandFileIfCollapsed(firstMatch.fileKey);
    scrollNonceRef.current += 1;
    setPendingScrollTarget({
      kind: "line",
      fileKey: firstMatch.fileKey,
      lineNumber: firstMatch.lineNumber,
      side: firstMatch.side,
      nonce: scrollNonceRef.current,
    });
  }, [
    diffMatches,
    expandFileIfCollapsed,
    findCaseSensitive,
    findOpen,
    findQuery,
    scopeChangedThisRender,
  ]);

  useEffect(() => {
    if (!pendingScrollTarget) return;
    const targetFile = codeViewFiles.find((file) => file.fileKey === pendingScrollTarget.fileKey);
    if (!targetFile) {
      setPendingScrollTarget(null);
      return;
    }
    if (targetFile.collapsed) {
      // Wait for the React commit that propagates collapsed: false into CodeView.
      return;
    }
    if (pendingScrollTarget.kind === "item") {
      codeViewRef.current?.scrollTo({
        type: "item",
        id: pendingScrollTarget.fileKey,
        align: "start",
      });
    } else {
      codeViewRef.current?.scrollTo({
        type: "line",
        id: pendingScrollTarget.fileKey,
        lineNumber: pendingScrollTarget.lineNumber,
        side: pendingScrollTarget.side,
        align: "center",
      });
    }
    setPendingScrollTarget(null);
  }, [codeViewFiles, pendingScrollTarget]);

  useEffect(() => {
    const container = diffContainerRef.current;
    if (!container) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "f") return;
      if (!hasFindableDiffRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      setFindOpen(true);
      setFindFocusNonce((nonce) => nonce + 1);
    };
    container.addEventListener("keydown", onKeyDown, true);
    return () => container.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const confirmDiscardFile = useCallback(async () => {
    const target = pendingDiscardTarget;
    const currentCwd = branchDiffPreview.data?.cwd ?? activeCwd;
    if (
      !target ||
      !canDiscardWorkingTreeFiles ||
      !activeThread ||
      target.environmentId !== activeThread.environmentId ||
      target.cwd !== currentCwd
    ) {
      return;
    }
    setDiscardingFilePath(target.filePath);
    try {
      const result = await discardFileCommand({
        environmentId: target.environmentId,
        input: {
          cwd: target.cwd,
          relativePath: target.filePath,
          ...(target.previousPath && target.previousPath !== target.filePath
            ? { previousPath: target.previousPath }
            : {}),
        },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Unable to discard file changes",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        return;
      }
      setPendingDiscardTarget(null);
      branchDiffPreview.refresh();

      // Clear any optimistic buffer and refresh file/directory caches so an open
      // FilePreviewPanel reflects the reverted or deleted file immediately.
      const fileCacheCwd = target.workspaceCwd ?? target.cwd;
      const affectedDiffPaths = [
        target.filePath,
        ...(target.previousPath && target.previousPath !== target.filePath
          ? [target.previousPath]
          : []),
      ];
      for (const diffPath of affectedDiffPaths) {
        const workspaceRelPath =
          resolveDiffPathForWorkspace({
            filePath: diffPath,
            workspaceRoot: fileCacheCwd,
            repositoryRoot: target.repositoryRoot,
          }) ?? diffPath;
        clearProjectFileQueryData(target.environmentId, fileCacheCwd, workspaceRelPath);
        appAtomRegistry.refresh(
          getProjectFileQueryAtom(target.environmentId, fileCacheCwd, workspaceRelPath),
        );
      }
      appAtomRegistry.refresh(getProjectEntriesQueryAtom(target.environmentId, fileCacheCwd));
    } finally {
      setDiscardingFilePath(null);
    }
  }, [
    activeCwd,
    activeThread,
    branchDiffPreview,
    canDiscardWorkingTreeFiles,
    discardFileCommand,
    pendingDiscardTarget,
  ]);

  useEffect(() => {
    if (!selectedFilePath) {
      lastHandledSelectedFileRevealRef.current = null;
      return;
    }
    const revealKey = `${collapseScopeKey ?? ""}:${selectedFilePath}:${selectedFileRevealRequestId}`;
    if (lastHandledSelectedFileRevealRef.current === revealKey) return;
    const file = codeViewFiles.find((candidate) => candidate.filePath === selectedFilePath);
    if (!file) return;
    lastHandledSelectedFileRevealRef.current = revealKey;
    setActiveFileKey(file.fileKey);
    expandFileIfCollapsed(file.fileKey);
    scrollNonceRef.current += 1;
    setPendingScrollTarget({ kind: "item", fileKey: file.fileKey, nonce: scrollNonceRef.current });
  }, [
    codeViewFiles,
    collapseScopeKey,
    expandFileIfCollapsed,
    selectedFilePath,
    selectedFileRevealRequestId,
  ]);

  const openDiffFile = useCallback(
    (filePath: string) => {
      openDiffFilePrimaryAction({
        threadRef: activeThreadRef,
        filePath,
        activeCwd,
        repositoryRoot: activeRepositoryRoot,
        openInEditor: (targetPath) => {
          void (async () => {
            const result = await openInPreferredEditor(targetPath);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              console.warn("Failed to open diff file in editor.", {
                operation: "open-diff-file",
                ...(activeThreadRef
                  ? {
                      environmentId: activeThreadRef.environmentId,
                      threadId: activeThreadRef.threadId,
                    }
                  : {}),
                ...safeErrorLogAttributes(squashAtomCommandFailure(result)),
              });
            }
          })();
        },
      });
    },
    [activeCwd, activeRepositoryRoot, activeThreadRef, openInPreferredEditor],
  );
  const toggleDiffFileCollapsed = useCallback(
    (fileKey: string) => {
      setCollapsedDiffFiles((current) => {
        const next = new Set(current.scopeKey === collapseScopeKey ? current.fileKeys : []);
        if (next.has(fileKey)) {
          next.delete(fileKey);
        } else {
          next.add(fileKey);
        }
        return { scopeKey: collapseScopeKey, fileKeys: next };
      });
    },
    [collapseScopeKey],
  );

  const toggleDiffFileCollapse = useCallback(() => {
    setCollapsedDiffFiles((current) => {
      const currentKeys =
        current.scopeKey === collapseScopeKey ? current.fileKeys : EMPTY_COLLAPSED_DIFF_FILE_KEYS;

      return {
        scopeKey: collapseScopeKey,
        fileKeys: toggleAllDiffFiles(diffFileKeys, currentKeys),
      };
    });
  }, [collapseScopeKey, diffFileKeys]);

  const selectTurn = (turnId: TurnId) => {
    if (!activeThreadRef) return;
    useDiffPanelStore.getState().selectTurn(activeThreadRef, turnId);
  };
  const selectGitScope = (scope: "branch" | "unstaged") => {
    if (!activeThreadRef) return;
    useDiffPanelStore.getState().selectGitScope(activeThreadRef, scope);
  };
  const selectBranchBaseRef = (baseRef: string | null) => {
    if (!activeThreadRef) return;
    useDiffPanelStore.getState().selectBranchBaseRef(activeThreadRef, baseRef);
  };

  const headerRow = (
    <DiffPanelHeader
      selectedScopeLabel={selectedScopeLabel}
      selectedTurnId={selectedTurnId}
      selectedGitScope={selectedGitScope}
      selectedTurn={selectedTurn}
      latestTurn={latestTurn}
      orderedTurnDiffSummaries={orderedTurnDiffSummaries}
      inferredCheckpointTurnCountByTurnId={inferredCheckpointTurnCountByTurnId}
      timestampFormat={settings.timestampFormat}
      selectedGitSource={selectedGitSource}
      selectedBaseRef={selectedBaseRef}
      baseRefQuery={baseRefQuery}
      baseRefChoices={baseRefChoices}
      baseRefItems={baseRefItems}
      filteredBaseRefItems={filteredBaseRefItems}
      valueForBaseRefChoice={valueForBaseRefChoice}
      fileCount={codeViewFiles.length}
      diffLineStat={diffLineStat}
      fileRailOpen={fileRailOpen}
      findOpen={findOpen}
      allDiffFilesCollapsed={allDiffFilesCollapsed}
      diffRenderMode={diffRenderMode}
      wordWrap={wordWrap}
      diffIgnoreWhitespace={diffIgnoreWhitespace}
      onSelectGitScope={selectGitScope}
      onSelectTurn={selectTurn}
      onSelectBranchBaseRef={selectBranchBaseRef}
      onBaseRefQueryChange={setBaseRefQuery}
      onFileRailOpenChange={setFileRailOpen}
      onFindToggle={(next) => {
        if (next) {
          setFindOpen(true);
          setFindFocusNonce((nonce) => nonce + 1);
        } else {
          closeFindBar();
        }
      }}
      onToggleAllDiffFilesCollapsed={toggleDiffFileCollapse}
      onDiffRenderModeChange={setDiffRenderMode}
      onWordWrapChange={setWordWrap}
      onDiffIgnoreWhitespaceChange={setDiffIgnoreWhitespace}
    />
  );

  return (
    <DiffPanelShell mode={mode} header={headerRow} containerRef={diffContainerRef}>
      {!activeThread ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          Select a thread to inspect turn diffs.
        </div>
      ) : !isGitRepo ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          Turn diffs are unavailable because this project is not a git repository.
        </div>
      ) : selectedTurnId !== null && orderedTurnDiffSummaries.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          No completed turns yet.
        </div>
      ) : (
        <>
          <div className="diff-panel-viewport flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {isSelectedPatchTruncated && (
              <p className="shrink-0 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-[11px] text-muted-foreground">
                This diff was truncated because it exceeded the preview limit. The changes shown are
                incomplete.
              </p>
            )}
            {findOpen && renderablePatch?.kind === "files" && (
              <DiffFindBar
                query={findQuery}
                caseSensitive={findCaseSensitive}
                matches={diffMatches}
                truncated={findResult.truncated}
                activeIndex={boundedFindMatchIndex}
                focusNonce={findFocusNonce}
                onQueryChange={(nextQuery) => {
                  setFindQuery(nextQuery);
                }}
                onToggleCaseSensitive={() => {
                  setFindCaseSensitive((current) => !current);
                }}
                onPrev={() => jumpToDiffMatch(boundedFindMatchIndex - 1)}
                onNext={() => jumpToDiffMatch(boundedFindMatchIndex + 1)}
                onClose={closeFindBar}
              />
            )}
            {selectedPatchError && !renderablePatch && (
              <div className="px-3">
                <p className="mb-2 text-[11px] text-red-500/80">{selectedPatchError}</p>
              </div>
            )}
            {!renderablePatch ? (
              isLoadingSelectedPatch ? (
                <DiffPanelLoadingState
                  label={
                    selectedTurn
                      ? "Loading checkpoint diff..."
                      : selectedGitScope === "unstaged"
                        ? "Loading working tree diff..."
                        : "Loading branch diff..."
                  }
                />
              ) : (
                <div className="flex h-full items-center justify-center px-3 py-2 text-xs text-muted-foreground/70">
                  <p>
                    {hasNoNetChanges
                      ? "No net changes in this selection."
                      : "No patch available for this selection."}
                  </p>
                </div>
              )
            ) : renderablePatch.kind === "files" ? (
              <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
                {fileRailOpen && codeViewFiles.length > 0 ? (
                  <DiffFileListRail
                    key={collapseScopeKey ?? reviewSectionId}
                    files={codeViewFiles}
                    activeFileKey={activeFileKey}
                    onSelectFile={jumpToDiffFile}
                  />
                ) : null}
                <div
                  className="min-h-0 min-w-0 flex-1"
                  onClickCapture={(event) => {
                    const composedPath = event.nativeEvent.composedPath?.() ?? [];
                    const title = composedPath.find(
                      (node): node is HTMLElement =>
                        node instanceof HTMLElement && node.hasAttribute("data-title"),
                    );
                    const filePath = title?.textContent?.trim();
                    if (filePath) openDiffFile(filePath);
                  }}
                >
                  <AnnotatableCodeView
                    viewerRef={codeViewRef}
                    key={collapseScopeKey ?? reviewSectionId}
                    className="diff-render-surface h-full min-h-0 overflow-auto"
                    files={codeViewFiles}
                    highlightedLine={findHighlightedLine}
                    sectionId={reviewSectionId}
                    sectionTitle={reviewSectionTitle}
                    composerDraftTarget={composerDraftTarget}
                    renderHeaderPrefix={(fileDiff, fileKey, collapsed) => (
                      <DiffFileHeaderPrefix
                        fileDiff={fileDiff}
                        fileKey={fileKey}
                        collapsed={collapsed}
                        onToggleCollapsed={toggleDiffFileCollapsed}
                      />
                    )}
                    renderHeaderMetadata={(fileDiff) => (
                      <DiffFileHeaderMetadata
                        fileDiff={fileDiff}
                        canDiscardWorkingTreeFiles={canDiscardWorkingTreeFiles}
                        environmentId={activeThread.environmentId}
                        discardCwd={branchDiffPreview.data?.cwd ?? activeCwd}
                        activeCwd={activeCwd}
                        activeRepositoryRoot={activeRepositoryRoot}
                        discardingFilePath={discardingFilePath}
                        onOpenFile={openDiffFile}
                        onRequestDiscard={setPendingDiscardTarget}
                      />
                    )}
                    options={{
                      diffStyle: diffRenderMode === "split" ? "split" : "unified",
                      lineDiffType: "word-alt",
                      overflow: wordWrap ? "wrap" : "scroll",
                      theme: diffThemeName,
                      themeType: resolvedTheme as DiffThemeType,
                      unsafeCSS: DIFF_PANEL_UNSAFE_CSS,
                      onPostRender: syncDiffTokenContrast,
                      stickyHeaders: true,
                      itemMetrics: { diffHeaderHeight: 33 },
                      layout: { paddingTop: 0, paddingBottom: 8, gap: 8 },
                    }}
                  />
                </div>
              </div>
            ) : (
              <div className="min-h-0 flex-1 overflow-auto p-2">
                <div className="space-y-2">
                  <p className="text-[11px] text-muted-foreground/75">{renderablePatch.reason}</p>
                  <pre
                    className={cn(
                      "max-h-[72vh] rounded-md border border-border/70 bg-background/70 p-3 font-mono text-[11px] leading-relaxed text-muted-foreground/90",
                      wordWrap
                        ? "overflow-auto whitespace-pre-wrap wrap-break-word"
                        : "overflow-auto",
                    )}
                  >
                    {renderablePatch.text}
                  </pre>
                </div>
              </div>
            )}
          </div>
          <DiscardDiffFileDialog
            pendingDiscardTarget={pendingDiscardTarget}
            discardingFilePath={discardingFilePath}
            onDismiss={() => setPendingDiscardTarget(null)}
            onConfirm={() => void confirmDiscardFile()}
          />
        </>
      )}
    </DiffPanelShell>
  );
}
