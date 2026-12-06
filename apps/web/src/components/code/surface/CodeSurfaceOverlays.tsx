import type { EnvironmentId, ScopedThreadRef, VcsStatusResult } from "@t3tools/contracts";
import type { ReactNode } from "react";

import { CodeExternalFolderDialog } from "../CodeExternalFolderDialog";
import { CodeMobileDrawerSheet, type CodeMobileDrawerTab } from "../CodeMobileChrome";
import type { CodeDocumentSymbol } from "../codeSymbols";
import {
  type BreakpointConditionDialogState,
  CodeBreakpointConditionDialog,
} from "./CodeSurfaceChrome";
import type { CodeDiagnosticItem } from "./codeSurfaceUtils";

export interface CodeSurfaceOverlaysProps {
  readonly isMobilePortrait: boolean;
  readonly mobileDrawerTab: CodeMobileDrawerTab | null;
  readonly keyboardInset: number;
  readonly environmentId: EnvironmentId;
  readonly projectCwd: string;
  readonly projectName: string;
  readonly effectiveCwd: string;
  readonly effectiveWorkspaceName: string;
  readonly isExternalRoot: boolean;
  readonly recentExternalFolders: ReadonlyArray<string>;
  readonly threadRef: ScopedThreadRef;
  readonly resolvedTheme: "light" | "dark";
  readonly openTabs: ReadonlyArray<string>;
  readonly activeTabPath: string | null;
  readonly dirtyPaths: ReadonlySet<string>;
  readonly documentSymbols: ReadonlyArray<CodeDocumentSymbol>;
  readonly vcsStatus: VcsStatusResult | null;
  readonly diagnosticsItems: ReadonlyArray<CodeDiagnosticItem>;
  readonly gitHistorySlot: ReactNode;
  readonly debugSlot: ReactNode;
  readonly debugConsoleSlot: ReactNode;
  readonly externalFolderDialogOpen: boolean;
  readonly conditionDialog: BreakpointConditionDialogState | null;
  readonly onSelectDrawerTab: (tab: CodeMobileDrawerTab) => void;
  readonly onCloseMobileDrawer: () => void;
  readonly onOpenFile: (relativePath: string, reveal?: { line?: number; column?: number }) => void;
  readonly onCloseTab: (path: string) => void;
  readonly onExternalFolderDialogOpenChange: (open: boolean) => void;
  readonly onSelectFolder: (nextFolderPath: string | null) => void;
  readonly onAskChatToFixDiagnostic: (diag: CodeDiagnosticItem) => void;
  readonly onBeforeRenamePath: (fromPath: string) => Promise<boolean>;
  readonly onAfterCreatePath: (createdPath: string) => void;
  readonly onAfterRenamePaths: (fromPath: string, toPath: string) => void;
  readonly onAfterDeletePath: (deletedPath: string) => void;
  readonly onCloseConditionDialog: () => void;
  readonly onChangeConditionValue: (value: string) => void;
  readonly onSubmitConditionDialog: (dialog: BreakpointConditionDialogState) => void;
}

export function CodeSurfaceOverlays({
  isMobilePortrait,
  mobileDrawerTab,
  keyboardInset,
  environmentId,
  projectCwd,
  projectName,
  effectiveCwd,
  effectiveWorkspaceName,
  isExternalRoot,
  recentExternalFolders,
  threadRef,
  resolvedTheme,
  openTabs,
  activeTabPath,
  dirtyPaths,
  documentSymbols,
  vcsStatus,
  diagnosticsItems,
  gitHistorySlot,
  debugSlot,
  debugConsoleSlot,
  externalFolderDialogOpen,
  conditionDialog,
  onSelectDrawerTab,
  onCloseMobileDrawer,
  onOpenFile,
  onCloseTab,
  onExternalFolderDialogOpenChange,
  onSelectFolder,
  onAskChatToFixDiagnostic,
  onBeforeRenamePath,
  onAfterCreatePath,
  onAfterRenamePaths,
  onAfterDeletePath,
  onCloseConditionDialog,
  onChangeConditionValue,
  onSubmitConditionDialog,
}: CodeSurfaceOverlaysProps) {
  return (
    <>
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
          openTabs={openTabs}
          activeTabPath={activeTabPath}
          dirtyPaths={dirtyPaths}
          symbols={documentSymbols}
          vcsStatus={vcsStatus}
          diagnosticsItems={diagnosticsItems}
          gitHistorySlot={gitHistorySlot}
          debugSlot={debugSlot}
          debugConsoleSlot={debugConsoleSlot}
          onSelectDrawerTab={onSelectDrawerTab}
          onClose={onCloseMobileDrawer}
          onOpenFile={onOpenFile}
          onCloseTab={onCloseTab}
          onOpenExternalFolder={() => onExternalFolderDialogOpenChange(true)}
          onResetExternalFolder={() => onSelectFolder(null)}
          onAskChatToFixDiagnostic={onAskChatToFixDiagnostic}
          onBeforeRenamePath={onBeforeRenamePath}
          onAfterCreatePath={onAfterCreatePath}
          onAfterRenamePaths={onAfterRenamePaths}
          onAfterDeletePath={onAfterDeletePath}
        />
      ) : null}

      <CodeExternalFolderDialog
        open={externalFolderDialogOpen}
        environmentId={environmentId}
        projectCwd={projectCwd}
        projectName={projectName}
        activeCwd={effectiveCwd}
        isExternalRoot={isExternalRoot}
        recentFolders={recentExternalFolders}
        onOpenChange={onExternalFolderDialogOpenChange}
        onSelectFolder={onSelectFolder}
      />

      {/* Conditional Breakpoint Dialog */}
      <CodeBreakpointConditionDialog
        dialog={conditionDialog}
        onClose={onCloseConditionDialog}
        onChangeValue={onChangeConditionValue}
        onSubmit={onSubmitConditionDialog}
      />
    </>
  );
}
