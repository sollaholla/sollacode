import type {
  EditorId,
  EnvironmentId,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspaceModelPreviewPath,
  isWorkspacePdfPreviewPath,
  isWorkspaceVideoPreviewPath,
} from "@t3tools/shared/filePreview";
import type { Editor } from "@pierre/diffs/editor";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { LoaderCircle } from "lucide-react";
import * as Schema from "effect/Schema";
import { useCallback, useEffect, useRef, useState } from "react";

import { isBrowserPreviewFile, openFileInPreview } from "~/browser/openFileInPreview";
import { useClientSettings } from "~/hooks/useSettings";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useTheme } from "~/hooks/useTheme";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "~/hooks/useLocalStorage";
import { syncFileTokenContrast } from "~/lib/diffTokenContrast";
import { cn } from "~/lib/utils";
import { isPreviewSupportedInRuntime } from "~/previewStateStore";
import { resolvePathLinkTarget } from "~/terminal-links";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import type { DraftId } from "~/composerDraftStore";
import { assetEnvironment } from "~/state/assets";
import { useEnvironmentHttpBaseUrl, usePrimaryEnvironmentId } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { useRightPanelStore } from "~/rightPanelStore";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import FileBrowserPanel from "./FileBrowserPanel";
import { FileFindReplaceBar } from "./FileFindReplaceBar";
import type { FileCommentAnnotationGroup } from "./fileCommentAnnotations";
import {
  DEFAULT_RENDER_MARKDOWN,
  isMarkdownPreviewFile,
  RENDER_MARKDOWN_STORAGE_KEY,
} from "./filePreviewMode";
import { useProjectFileQuery } from "./projectFilesQueryState";
import { WorkspaceGlbPreview } from "./WorkspaceGlbPreview";
import { FilePreviewBanners, FilePreviewToolbar } from "./preview/FilePreviewToolbar";
import {
  EditableFileSurface,
  RenderedMarkdownSurface,
  TruncatedFileSurface,
} from "./preview/FileTextSurfaces";
import { useFileFindReplace } from "./preview/useFileFindReplace";
import { type FilePostRender, useFileLineReveal } from "./preview/useFileLineReveal";
import { useFileSaveLifecycle } from "./preview/useFileSaveLifecycle";
import {
  RelocatedFileChoices,
  useMissingFileRelocation,
  WorkspaceFolderPreview,
} from "./preview/WorkspaceFolderRelocation";
import {
  openPathInDefaultApp,
  UnsupportedFilePreview,
  WorkspaceAudioPreview,
  WorkspaceImagePreview,
  WorkspacePdfPreview,
  WorkspaceVideoPreview,
} from "./preview/WorkspaceMediaPreviews";

interface FilePreviewPanelProps {
  environmentId: EnvironmentId;
  cwd: string;
  projectName: string;
  relativePath: string | null;
  threadRef: ScopedThreadRef;
  composerDraftTarget: ScopedThreadRef | DraftId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  revealLine: number | null;
  revealRequestId: number;
  onOpenFile: (relativePath: string) => void;
  onOpenInCode?: ((relativePath: string, line?: number) => void) | undefined;
  onPendingChange: (relativePath: string, pending: boolean) => void;
}

const FILE_EXPLORER_STORAGE_KEY = "t3code.fileExplorerOpen";

/**
 * Collapsed by default.
 *
 * The right panel is a split, and the explorer took a large share of it before
 * the user had asked for any file — leaving little room for the file actually
 * being viewed. An explicit stored preference still wins, so opening it once
 * keeps it open; only the unset default changed.
 */
function initialExplorerOpen(): boolean {
  try {
    return getLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, Schema.Boolean) ?? false;
  } catch (error) {
    console.error(error);
    return false;
  }
}

export default function FilePreviewPanel({
  environmentId,
  cwd,
  projectName,
  relativePath,
  threadRef,
  composerDraftTarget,
  keybindings,
  availableEditors,
  revealLine,
  revealRequestId,
  onOpenFile,
  onOpenInCode,
  onPendingChange,
}: FilePreviewPanelProps) {
  const { resolvedTheme, diffThemeName } = useTheme();
  const wordWrap = useClientSettings((settings) => settings.wordWrap);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const isImage = relativePath !== null && isWorkspaceImagePreviewPath(relativePath);
  const isVideo = relativePath !== null && isWorkspaceVideoPreviewPath(relativePath);
  const isAudio = relativePath !== null && isWorkspaceAudioPreviewPath(relativePath);
  const isPdf = relativePath !== null && isWorkspacePdfPreviewPath(relativePath);
  const isModel = relativePath !== null && isWorkspaceModelPreviewPath(relativePath);
  // Media and 3D models are fetched as asset URLs, never as text. Reading binary
  // media through the text file query would fail or pull large blobs as strings.
  const isMedia = isImage || isVideo || isAudio || isPdf || isModel;
  const file = useProjectFileQuery(environmentId, cwd, relativePath, !isMedia);
  // Media never runs the text query, so its previews say when the host had
  // nothing at the path. Keyed by path so the next file starts clean.
  const [missingMediaPath, setMissingMediaPath] = useState<string | null>(null);
  const reportMediaMissing = useCallback(() => setMissingMediaPath(relativePath), [relativePath]);
  const missing =
    relativePath !== null && (isMedia ? missingMediaPath === relativePath : file.missing);
  const relocation = useMissingFileRelocation({ environmentId, cwd, relativePath, missing });
  const retargetFile = useCallback(
    (path: string) => {
      if (relativePath) useRightPanelStore.getState().retargetFile(threadRef, relativePath, path);
    },
    [relativePath, threadRef],
  );
  // A lone match is the file that was meant: open it in this tab. Each hop
  // only lengthens the path, so a stale index can't send it round in circles.
  useEffect(() => {
    if (relocation._tag === "Unique") retargetFile(relocation.path);
  }, [relocation, retargetFile]);

  const panelRef = useRef<HTMLDivElement>(null);
  const activeEditorRef = useRef<Editor<FileCommentAnnotationGroup> | null>(null);
  const {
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
  } = useFileSaveLifecycle({
    environmentId,
    cwd,
    relativePath,
    isMedia,
    file,
    onPendingChange,
  });

  const isCompactViewport = useMediaQuery("max-md");
  // Desktop persists explorer visibility across sessions, while compact viewports
  // keep the explorer ephemeral so a desktop preference never hides an open file.
  const [desktopExplorerOpen, setDesktopExplorerOpen] = useState(initialExplorerOpen);
  const [compactExplorerOpen, setCompactExplorerOpen] = useState(false);
  const explorerOpen = isCompactViewport ? compactExplorerOpen : desktopExplorerOpen;
  const explorerCoversViewer = isCompactViewport && explorerOpen;

  useEffect(() => {
    if (relativePath !== null) {
      setCompactExplorerOpen(false);
    }
  }, [relativePath, revealRequestId]);
  // Reading markdown rendered is a preference, not a property of one file. Keeping
  // it on the panel meant a thread switch dropped it and forced source back.
  const [renderMarkdownPreferred, setRenderMarkdownPreferred] = useLocalStorage(
    RENDER_MARKDOWN_STORAGE_KEY,
    DEFAULT_RENDER_MARKDOWN,
    Schema.Boolean,
  );
  // Paired with the path on purpose: each file surface counts its reveals from
  // one, so a bare id would let a dismissed reveal on one file swallow the first
  // reveal on the next.
  const [handledReveal, setHandledReveal] = useState<{ path: string; requestId: number } | null>(
    null,
  );
  const isMarkdown = relativePath ? isMarkdownPreviewFile(relativePath) : false;
  // A reveal still wins over the preference: the line only exists in the source.
  const renderMarkdown =
    isMarkdown &&
    renderMarkdownPreferred &&
    (revealLine === null ||
      (handledReveal?.path === relativePath && handledReveal.requestId === revealRequestId));
  const canOpenInBrowser =
    relativePath !== null && isPreviewSupportedInRuntime() && isBrowserPreviewFile(relativePath);
  const absolutePath = relativePath ? resolvePathLinkTarget(relativePath, cwd) : null;

  const disableRenderedMarkdown = useCallback(() => {
    setRenderMarkdownPreferred(false);
  }, [setRenderMarkdownPreferred]);

  const {
    findOpen,
    findReplaceOpen,
    findQuery,
    findReplacement,
    findCaseSensitive,
    findFocusRequestId,
    findFocusReplace,
    canSearchFile,
    canReplaceFile,
    findResult,
    clampedFindActiveIndex,
    effectiveRevealLine,
    effectiveRevealRequestId,
    setFindReplacement,
    openFindBar,
    closeFindBar,
    handleFindQueryChange,
    handleToggleCaseSensitive,
    handleToggleReplaceOpen,
    handleFindNext,
    handleFindPrevious,
    handleReplaceOne,
    handleReplaceAll,
  } = useFileFindReplace({
    relativePath,
    isMedia,
    isMarkdown,
    renderMarkdown,
    fileData: file.data,
    revealLine,
    revealRequestId,
    activeEditorRef,
    applyEditableContents,
    onBumpEditorReloadNonce: bumpEditorReloadNonce,
    onDisableRenderedMarkdown: disableRenderedMarkdown,
  });

  // Scoped Cmd+S (save immediately instead of composer stash), Cmd+F (Find),
  // and Cmd+Option+F / Cmd+H (Find & Replace) capture inside the file panel.
  // Checks both logical key and physical `event.code` because macOS Option+F
  // produces "ƒ" while `code` stays "KeyF".
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = (event.metaKey || event.ctrlKey) && !event.shiftKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      const isS = key === "s" || event.code === "KeyS";
      const isF = key === "f" || event.code === "KeyF";
      const isH = key === "h" || event.code === "KeyH";
      if (!event.altKey && isS) {
        event.preventDefault();
        event.stopPropagation();
        handleSaveNow();
        return;
      }
      if (!event.altKey && isF) {
        if (!canSearchFile) return;
        event.preventDefault();
        event.stopPropagation();
        openFindBar(false);
        return;
      }
      if ((event.altKey && isF) || (!event.altKey && isH)) {
        if (!canSearchFile) return;
        event.preventDefault();
        event.stopPropagation();
        openFindBar(!file.data?.truncated);
      }
    };
    panel.addEventListener("keydown", onKeyDown, true);
    return () => panel.removeEventListener("keydown", onKeyDown, true);
  }, [canSearchFile, file.data?.truncated, handleSaveNow, openFindBar]);

  const onFileLineReveal = useFileLineReveal(
    relativePath,
    effectiveRevealLine,
    effectiveRevealRequestId,
  );
  const onFilePostRender = useCallback<FilePostRender>(
    (fileContainer, instance, phase) => {
      onFileLineReveal(fileContainer, instance, phase);
      syncFileTokenContrast(fileContainer, instance, phase);
    },
    [onFileLineReveal],
  );

  const toggleExplorer = () => {
    if (isCompactViewport) {
      setCompactExplorerOpen((current) => !current);
      return;
    }
    setDesktopExplorerOpen((current) => {
      const next = !current;
      try {
        setLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, next, Schema.Boolean);
      } catch (error) {
        console.error(error);
      }
      return next;
    });
  };

  const handleOpenFileFromExplorer = useCallback(
    (nextPath: string) => {
      onOpenFile(nextPath);
      if (isCompactViewport) {
        setCompactExplorerOpen(false);
      }
    },
    [isCompactViewport, onOpenFile],
  );

  const handleOpenInBrowser = useCallback(() => {
    if (!absolutePath || !environmentHttpBaseUrl) return;
    void (async () => {
      const result = await openFileInPreview({
        threadRef,
        filePath: absolutePath,
        httpBaseUrl: environmentHttpBaseUrl,
        createAssetUrl,
        openPreview,
      });
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Unable to open file in browser",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    })();
  }, [absolutePath, createAssetUrl, environmentHttpBaseUrl, openPreview, threadRef]);

  return (
    <div
      ref={panelRef}
      data-file-preview-panel="true"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {relativePath ? (
        <FilePreviewToolbar
          environmentId={environmentId}
          isPrimaryEnvironment={environmentId === primaryEnvironmentId}
          projectName={projectName}
          relativePath={relativePath}
          absolutePath={absolutePath}
          threadRef={threadRef}
          keybindings={keybindings}
          availableEditors={availableEditors}
          explorerOpen={explorerOpen}
          explorerCoversViewer={explorerCoversViewer}
          onToggleExplorer={toggleExplorer}
          saveStatus={activeSaveStatus}
          onSaveNow={handleSaveNow}
          onRetrySave={handleRetrySave}
          canSearchFile={canSearchFile}
          findOpen={findOpen}
          onToggleFind={(pressed) => {
            if (pressed) {
              openFindBar(false);
            } else {
              closeFindBar();
            }
          }}
          canOpenInCode={Boolean(onOpenInCode) && !isMedia && file.failure !== "path_not_file"}
          onOpenInCode={() => onOpenInCode?.(relativePath, revealLine ?? undefined)}
          isMarkdown={isMarkdown}
          renderMarkdown={renderMarkdown}
          onToggleRenderMarkdown={(pressed) => {
            setRenderMarkdownPreferred(pressed);
            setHandledReveal(pressed ? { path: relativePath, requestId: revealRequestId } : null);
          }}
          isMedia={isMedia}
          canOpenInBrowser={canOpenInBrowser}
          onOpenInBrowser={handleOpenInBrowser}
        />
      ) : null}
      {!explorerCoversViewer ? (
        <FilePreviewBanners
          relativePath={relativePath}
          saveStatus={activeSaveStatus}
          truncatedByteLength={file.data?.truncated ? file.data.byteLength : null}
          onReloadFromDisk={handleReloadFromDisk}
          onOverwriteDisk={handleOverwriteDisk}
        />
      ) : null}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {explorerOpen || relativePath === null ? (
          <aside
            data-file-explorer-aside
            aria-label="File explorer"
            className={cn(
              "flex min-h-0 shrink-0 bg-background",
              relativePath
                ? "w-full md:w-[min(20rem,42%)] md:min-w-56 md:border-r md:border-border/60"
                : "min-w-0 flex-1",
            )}
          >
            <FileBrowserPanel
              key={`${environmentId}:${cwd}`}
              environmentId={environmentId}
              cwd={cwd}
              projectName={projectName}
              threadRef={threadRef}
              selectedPath={relativePath}
              selectedPathRevealId={revealRequestId}
              onOpenFile={handleOpenFileFromExplorer}
              onBeforeRenamePath={handleBeforeRenamePath}
              onAfterCreatePath={handleAfterCreatePath}
              onAfterRenamePaths={handleAfterRenamePaths}
              onAfterDeletePath={handleAfterDeletePath}
            />
          </aside>
        ) : null}
        <div
          className={cn(
            "min-w-0 flex-1 flex-col overflow-hidden",
            relativePath ? (explorerOpen ? "hidden md:flex" : "flex") : "hidden",
          )}
        >
          {findOpen && canSearchFile ? (
            <FileFindReplaceBar
              query={findQuery}
              replacement={findReplacement}
              caseSensitive={findCaseSensitive}
              replaceOpen={findReplaceOpen}
              canReplace={canReplaceFile}
              activeIndex={clampedFindActiveIndex}
              matchCount={findResult.matches.length}
              truncated={findResult.truncated}
              focusRequestId={findFocusRequestId}
              focusReplace={findFocusReplace}
              onQueryChange={handleFindQueryChange}
              onReplacementChange={setFindReplacement}
              onToggleCaseSensitive={handleToggleCaseSensitive}
              onToggleReplaceOpen={handleToggleReplaceOpen}
              onNext={handleFindNext}
              onPrevious={handleFindPrevious}
              onReplaceOne={handleReplaceOne}
              onReplaceAll={handleReplaceAll}
              onClose={closeFindBar}
            />
          ) : null}
          {relativePath && missing && relocation._tag === "Several" ? (
            <RelocatedFileChoices
              relativePath={relativePath}
              paths={relocation.paths}
              onChoose={retargetFile}
            />
          ) : relativePath &&
            missing &&
            (relocation._tag === "Searching" || relocation._tag === "Unique") ? (
            <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
              <LoaderCircle className="size-5 animate-spin" />
            </div>
          ) : relativePath && isImage && absolutePath ? (
            <WorkspaceImagePreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              onMissing={reportMediaMissing}
              alt={relativePath}
            />
          ) : relativePath && isVideo && absolutePath ? (
            <WorkspaceVideoPreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              onMissing={reportMediaMissing}
              relativePath={relativePath}
            />
          ) : relativePath && isAudio && absolutePath ? (
            <WorkspaceAudioPreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              onMissing={reportMediaMissing}
              relativePath={relativePath}
            />
          ) : relativePath && isPdf && absolutePath ? (
            <WorkspacePdfPreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              onMissing={reportMediaMissing}
              relativePath={relativePath}
            />
          ) : relativePath && isModel && absolutePath ? (
            <WorkspaceGlbPreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              relativePath={relativePath}
              canOpenInDefaultApp={
                environmentId === primaryEnvironmentId &&
                typeof window !== "undefined" &&
                Boolean(window.desktopBridge?.openPath)
              }
              onOpenInDefaultApp={() => {
                void openPathInDefaultApp(absolutePath);
              }}
              onMissing={reportMediaMissing}
            />
          ) : relativePath && file.failure === "path_not_file" && file.data === null ? (
            <WorkspaceFolderPreview
              key={relativePath}
              environmentId={environmentId}
              cwd={cwd}
              relativePath={relativePath}
              onOpenFile={onOpenFile}
            />
          ) : relativePath && file.error && file.data === null ? (
            // A file the text view cannot decode is not an error to report, it
            // is a file that belongs to another application. Offer that instead
            // of ending on a message the user can do nothing with.
            <UnsupportedFilePreview
              environmentId={environmentId}
              absolutePath={absolutePath}
              relativePath={relativePath}
              reason={file.error}
            />
          ) : relativePath && file.data === null ? (
            <div
              role="status"
              aria-label={`Loading ${relativePath}`}
              className="flex min-h-0 flex-1 flex-col gap-3 p-5"
            >
              <div className="h-3.5 w-2/5 rounded bg-muted" />
              <div className="h-3 w-4/5 rounded bg-muted/80" />
              <div className="h-3 w-3/4 rounded bg-muted/80" />
              <div className="h-3 w-5/6 rounded bg-muted/80" />
              <div className="h-3 w-1/2 rounded bg-muted/60" />
            </div>
          ) : relativePath && file.data ? (
            isMarkdown && renderMarkdown ? (
              // Markdown reconciles in place across text updates, so a file
              // switch needs a new key or the previous file's disclosure and
              // wrap state carries into the next document.
              <RenderedMarkdownSurface
                key={relativePath}
                environmentId={environmentId}
                cwd={cwd}
                relativePath={relativePath}
                threadRef={threadRef}
                contents={file.data.contents}
                onContentsChange={applyEditableContents}
              />
            ) : file.data.truncated ? (
              <TruncatedFileSurface
                key={`${relativePath}:${diffThemeName}:${file.data.byteLength}`}
                cwd={cwd}
                relativePath={relativePath}
                contents={file.data.contents}
                resolvedTheme={resolvedTheme}
                diffThemeName={diffThemeName}
                wordWrap={wordWrap}
                onPostRender={onFilePostRender}
              />
            ) : (
              <EditableFileSurface
                key={`${relativePath}:${diffThemeName}:${editorReloadNonce}`}
                environmentId={environmentId}
                cwd={cwd}
                relativePath={relativePath}
                composerDraftTarget={composerDraftTarget}
                contents={file.data.contents}
                resolvedTheme={resolvedTheme}
                diffThemeName={diffThemeName}
                revealRequestId={effectiveRevealRequestId}
                wordWrap={wordWrap}
                editorRef={activeEditorRef}
                onPostRender={onFilePostRender}
                onContentsChange={applyEditableContents}
              />
            )
          ) : null}
        </div>
      </div>
    </div>
  );
}
