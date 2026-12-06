import type { CompletionSource } from "@codemirror/autocomplete";
import type { Diagnostic } from "@codemirror/lint";
import type { EnvironmentId, VcsStatusResult } from "@t3tools/contracts";
import { LoaderCircle } from "lucide-react";
import type { MutableRefObject } from "react";

import type { ProjectFileQueryState } from "~/components/files/projectFilesQueryState";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";

import {
  CodeEditorViewport,
  type CodeBlameLineInfo,
  type CodeCursorInfo,
  type CodeEditorApi,
  type CodeSelectionReference,
} from "../CodeEditorViewport";
import { CodeRevisionDiffViewer } from "../CodeGitHistoryPanel";
import { CodeMobileEmptyState } from "../CodeMobileChrome";
import type { CodeBlameDisplayMode, CodeBreakpoint, CodeRevealTarget } from "../codeIdeStore";
import type { CodeLanguageId } from "../languageRegistry";
import { CodeSurfaceDesktopEmptyState } from "./CodeSurfaceChrome";
import { basename } from "./codeSurfaceUtils";

export interface CodeSurfaceEditorStageProps {
  readonly environmentId: EnvironmentId;
  readonly effectiveCwd: string;
  readonly effectiveWorkspaceName: string;
  readonly isExternalRoot: boolean;
  readonly isMobilePortrait: boolean;
  readonly resolvedTheme: "light" | "dark";
  readonly vcsStatus: VcsStatusResult | null;
  readonly activeTabPath: string | null;
  readonly isBinary: boolean;
  readonly fileQuery: ProjectFileQueryState;
  readonly selectedRevisionHash: string | null;
  readonly editorReloadNonce: number;
  readonly activeLanguageId: CodeLanguageId;
  readonly effectiveWordWrap: boolean;
  readonly editorApiRef: MutableRefObject<CodeEditorApi | null>;
  readonly activeReveal: CodeRevealTarget | null;
  readonly activeFileBreakpoints: ReadonlyArray<CodeBreakpoint>;
  readonly activeDebugLine: number | null;
  readonly gitDiffMarkers: ReadonlyMap<number, "added" | "modified" | "deleted"> | undefined;
  readonly blameLines: ReadonlyMap<number, CodeBlameLineInfo> | undefined;
  readonly effectiveBlameEnabled: boolean;
  readonly blameDisplayMode: CodeBlameDisplayMode;
  readonly editorDiagnostics: ReadonlyArray<Diagnostic>;
  readonly lspCompletionSource: CompletionSource | null;
  readonly lspHoverProvider: ((line: number, column: number) => Promise<string | null>) | null;
  readonly formatChatReferencePath: (relativePath: string) => string;
  readonly getWorkspaceFiles: () => ReadonlyArray<string>;
  readonly onSelectionNoteModeChange: (active: boolean) => void;
  readonly onGoToDefinition: (line: number, column: number) => void;
  readonly onContentsChange: (nextContents: string) => void;
  readonly onSaveNow: () => void;
  readonly onCursorChange: (cursor: CodeCursorInfo) => void;
  readonly onToggleBreakpoint: (line: number) => void;
  readonly onEditBreakpointCondition: (line: number) => void;
  readonly onReferenceInChat: (selection: CodeSelectionReference) => void;
  readonly onInsertMentionInChat: (selection: {
    readonly startLine: number;
    readonly endLine: number;
  }) => void;
  readonly onSelectRevisionHash: (hash: string | null) => void;
  readonly onBumpEditorReloadNonce: () => void;
  readonly onReferenceRevisionInChat: (info: {
    readonly shortHash: string;
    readonly authorName: string;
    readonly subject: string;
    readonly diff: string;
  }) => void;
  readonly onOpenQuickOpen: () => void;
  readonly onOpenGoToSymbol: () => void;
  readonly onOpenGoToLine: () => void;
  readonly onOpenMobileExplorer: () => void;
  readonly onOpenMobileSearch: () => void;
  readonly onOpenDesktopSearchSidebar: () => void;
  readonly onOpenExternalFolder: () => void;
  readonly onResetExternalFolder: () => void;
  readonly onOpenFile: (relativePath: string) => void;
  readonly onRevealHandled: (requestId: number) => void;
}

export function CodeSurfaceEditorStage({
  environmentId,
  effectiveCwd,
  effectiveWorkspaceName,
  isExternalRoot,
  isMobilePortrait,
  resolvedTheme,
  vcsStatus,
  activeTabPath,
  isBinary,
  fileQuery,
  selectedRevisionHash,
  editorReloadNonce,
  activeLanguageId,
  effectiveWordWrap,
  editorApiRef,
  activeReveal,
  activeFileBreakpoints,
  activeDebugLine,
  gitDiffMarkers,
  blameLines,
  effectiveBlameEnabled,
  blameDisplayMode,
  editorDiagnostics,
  lspCompletionSource,
  lspHoverProvider,
  formatChatReferencePath,
  getWorkspaceFiles,
  onSelectionNoteModeChange,
  onGoToDefinition,
  onContentsChange,
  onSaveNow,
  onCursorChange,
  onToggleBreakpoint,
  onEditBreakpointCondition,
  onReferenceInChat,
  onInsertMentionInChat,
  onSelectRevisionHash,
  onBumpEditorReloadNonce,
  onReferenceRevisionInChat,
  onOpenQuickOpen,
  onOpenGoToSymbol,
  onOpenGoToLine,
  onOpenMobileExplorer,
  onOpenMobileSearch,
  onOpenDesktopSearchSidebar,
  onOpenExternalFolder,
  onResetExternalFolder,
  onOpenFile,
  onRevealHandled,
}: CodeSurfaceEditorStageProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {!activeTabPath ? (
        isMobilePortrait ? (
          <CodeMobileEmptyState
            cwd={effectiveCwd}
            projectName={effectiveWorkspaceName}
            isExternalRoot={isExternalRoot}
            theme={resolvedTheme}
            vcsStatus={vcsStatus}
            onOpenQuickOpen={onOpenQuickOpen}
            onOpenExplorer={onOpenMobileExplorer}
            onOpenSearch={onOpenMobileSearch}
            onOpenExternalFolder={onOpenExternalFolder}
            onResetExternalFolder={onResetExternalFolder}
            onOpenFile={onOpenFile}
          />
        ) : (
          <CodeSurfaceDesktopEmptyState
            isExternalRoot={isExternalRoot}
            effectiveCwd={effectiveCwd}
            resolvedTheme={resolvedTheme}
            vcsStatus={vcsStatus}
            onResetExternalFolder={onResetExternalFolder}
            onOpenQuickOpen={onOpenQuickOpen}
            onOpenSearchSidebar={onOpenDesktopSearchSidebar}
            onOpenExternalFolder={onOpenExternalFolder}
            onOpenFile={onOpenFile}
          />
        )
      ) : isBinary ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
          <p>
            <span className="font-mono text-foreground">{activeTabPath}</span> is a binary or media
            asset and cannot be edited as source code.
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
          onClose={() => onSelectRevisionHash(null)}
          onRestoreRevision={(contents, shortHash) => {
            onContentsChange(contents);
            onSelectRevisionHash(null);
            onBumpEditorReloadNonce();
            toastManager.add(
              stackedThreadToast({
                type: "success",
                title: "Restored file from revision",
                description: `${basename(activeTabPath)} restored to ${shortHash}`,
              }),
            );
          }}
          onReferenceRevisionInChat={onReferenceRevisionInChat}
        />
      ) : (
        <CodeEditorViewport
          key={effectiveCwd}
          relativePath={activeTabPath}
          referencePath={formatChatReferencePath(activeTabPath)}
          contents={fileQuery.data.contents}
          reloadNonce={editorReloadNonce}
          languageId={activeLanguageId}
          theme={resolvedTheme}
          wordWrap={effectiveWordWrap}
          compactMobile={isMobilePortrait}
          editorApiRef={editorApiRef}
          onSelectionNoteModeChange={onSelectionNoteModeChange}
          readOnly={fileQuery.data.truncated}
          revealLine={activeReveal?.line ?? null}
          revealColumn={activeReveal?.column ?? null}
          revealRequestId={activeReveal?.requestId ?? 0}
          breakpoints={activeFileBreakpoints}
          activeDebugLine={activeDebugLine}
          gitDiffMarkers={gitDiffMarkers}
          blameLines={blameLines}
          blameEnabled={effectiveBlameEnabled}
          blameDisplayMode={blameDisplayMode}
          diagnostics={editorDiagnostics}
          extraCompletionSource={lspCompletionSource}
          hoverProvider={lspHoverProvider}
          onGoToDefinition={onGoToDefinition}
          getWorkspaceFiles={getWorkspaceFiles}
          onChange={onContentsChange}
          onSaveNow={onSaveNow}
          onCursorChange={onCursorChange}
          onToggleBreakpoint={onToggleBreakpoint}
          onEditBreakpointCondition={onEditBreakpointCondition}
          onReferenceInChat={onReferenceInChat}
          onInsertMentionInChat={onInsertMentionInChat}
          onBlameCommitClick={(hash) => onSelectRevisionHash(hash)}
          onOpenQuickOpen={onOpenQuickOpen}
          onOpenGoToSymbol={onOpenGoToSymbol}
          onOpenGoToLine={onOpenGoToLine}
          onRevealHandled={onRevealHandled}
        />
      )}
    </div>
  );
}
