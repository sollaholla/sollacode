import type {
  CodeLspStatusResult,
  EditorId,
  EnvironmentId,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts";

import type { FileSaveStatus } from "~/components/files/fileSaveCoordinator";

import type { CodeBlameLineInfo, CodeCursorInfo } from "../CodeEditorViewport";
import {
  CodeMobileHeader,
  CodeMobileStatusBar,
  type CodeMobileDrawerTab,
} from "../CodeMobileChrome";
import type { CodeDocumentSymbol } from "../codeSymbols";
import type { CodeLanguageId, CodeLanguageSpec } from "../languageRegistry";
import { CodeSurfaceDesktopStatusBar, CodeSurfaceTabBar } from "./CodeSurfaceChrome";

export interface CodeSurfaceHeaderBarProps {
  readonly isMobilePortrait: boolean;
  readonly environmentId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly effectiveCwd: string;
  readonly resolvedTheme: "light" | "dark";
  readonly openTabs: ReadonlyArray<string>;
  readonly activeTabPath: string | null;
  readonly dirtyPaths: ReadonlySet<string>;
  readonly isExternalRoot: boolean;
  readonly sidebarOpen: boolean;
  readonly bottomPanelOpen: boolean;
  readonly desktopBlameEnabled: boolean;
  readonly effectiveBlameEnabled: boolean;
  readonly effectiveWordWrap: boolean;
  readonly activeSaveStatus: FileSaveStatus;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly activeLanguageSpec: CodeLanguageSpec;
  readonly languageOverride: CodeLanguageId | undefined;
  readonly enclosingSymbol: CodeDocumentSymbol | null;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly onOpenMobileDrawer: (tab: CodeMobileDrawerTab) => void;
  readonly onOpenQuickOpen: () => void;
  readonly onOpenGoToLine: () => void;
  readonly onOpenGoToSymbol: () => void;
  readonly onOpenFind: () => void;
  readonly onToggleSidebar: () => void;
  readonly onSelectTab: (tabPath: string) => void;
  readonly onCloseTab: (tabPath: string) => void;
  readonly onCloseOtherTabs: (tabPath: string) => void;
  readonly onCloseAllTabs: () => void;
  readonly onToggleBottomPanel: () => void;
  readonly onSaveNow: () => void;
  readonly onRetrySave: () => void;
  readonly onReferenceWholeFile: () => void;
  readonly onToggleMobileBlame: () => void;
  readonly onToggleDesktopBlame: () => void;
  readonly onToggleWordWrap: () => void;
  readonly onSelectLanguage: (langId: CodeLanguageId | null) => void;
  readonly onOpenExternalFolder: () => void;
  readonly onResetExternalFolder: () => void;
}

export function CodeSurfaceHeaderBar({
  isMobilePortrait,
  environmentId,
  primaryEnvironmentId,
  effectiveCwd,
  resolvedTheme,
  openTabs,
  activeTabPath,
  dirtyPaths,
  isExternalRoot,
  sidebarOpen,
  bottomPanelOpen,
  desktopBlameEnabled,
  effectiveBlameEnabled,
  effectiveWordWrap,
  activeSaveStatus,
  errorCount,
  warningCount,
  activeLanguageSpec,
  languageOverride,
  enclosingSymbol,
  keybindings,
  availableEditors,
  onOpenMobileDrawer,
  onOpenQuickOpen,
  onOpenGoToLine,
  onOpenGoToSymbol,
  onOpenFind,
  onToggleSidebar,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseAllTabs,
  onToggleBottomPanel,
  onSaveNow,
  onRetrySave,
  onReferenceWholeFile,
  onToggleMobileBlame,
  onToggleDesktopBlame,
  onToggleWordWrap,
  onSelectLanguage,
  onOpenExternalFolder,
  onResetExternalFolder,
}: CodeSurfaceHeaderBarProps) {
  if (isMobilePortrait) {
    return (
      <CodeMobileHeader
        activeTabPath={activeTabPath}
        openTabsCount={openTabs.length}
        hasAnyDirtyTab={dirtyPaths.size > 0}
        isExternalRoot={isExternalRoot}
        activeSaveStatus={activeSaveStatus}
        theme={resolvedTheme}
        wordWrap={effectiveWordWrap}
        blameEnabled={effectiveBlameEnabled}
        errorCount={errorCount}
        warningCount={warningCount}
        activeLanguageSpec={activeLanguageSpec}
        languageOverride={languageOverride}
        onOpenDrawer={onOpenMobileDrawer}
        onOpenQuickOpen={onOpenQuickOpen}
        onOpenGoToLine={onOpenGoToLine}
        onOpenGoToSymbol={onOpenGoToSymbol}
        onOpenFind={onOpenFind}
        onSaveNow={onSaveNow}
        onRetrySave={onRetrySave}
        onReferenceInChat={onReferenceWholeFile}
        onToggleWordWrap={onToggleWordWrap}
        onToggleBlame={onToggleMobileBlame}
        onSelectLanguage={onSelectLanguage}
        onCloseCurrentTab={() => {
          if (activeTabPath) onCloseTab(activeTabPath);
        }}
        onCloseOtherTabs={() => {
          if (activeTabPath) onCloseOtherTabs(activeTabPath);
        }}
        onOpenExternalFolder={onOpenExternalFolder}
        onResetExternalFolder={onResetExternalFolder}
      />
    );
  }

  return (
    <CodeSurfaceTabBar
      environmentId={environmentId}
      primaryEnvironmentId={primaryEnvironmentId}
      effectiveCwd={effectiveCwd}
      resolvedTheme={resolvedTheme}
      openTabs={openTabs}
      activeTabPath={activeTabPath}
      dirtyPaths={dirtyPaths}
      sidebarOpen={sidebarOpen}
      bottomPanelOpen={bottomPanelOpen}
      blameEnabled={desktopBlameEnabled}
      effectiveWordWrap={effectiveWordWrap}
      activeSaveStatus={activeSaveStatus}
      enclosingSymbol={enclosingSymbol}
      keybindings={keybindings}
      availableEditors={availableEditors}
      onToggleSidebar={onToggleSidebar}
      onSelectTab={onSelectTab}
      onCloseTab={onCloseTab}
      onCloseOtherTabs={onCloseOtherTabs}
      onCloseAllTabs={onCloseAllTabs}
      onOpenQuickOpen={onOpenQuickOpen}
      onOpenSymbols={onOpenGoToSymbol}
      onToggleBottomPanel={onToggleBottomPanel}
      onSaveNow={onSaveNow}
      onRetrySave={onRetrySave}
      onReferenceWholeFile={onReferenceWholeFile}
      onToggleBlame={onToggleDesktopBlame}
      onToggleWordWrap={onToggleWordWrap}
    />
  );
}

export interface CodeSurfaceStatusBarProps {
  readonly isMobilePortrait: boolean;
  readonly keyboardInset: number;
  readonly hasTouchKeyboardFocus: boolean;
  readonly isExternalRoot: boolean;
  readonly effectiveCwd: string;
  readonly effectiveWorkspaceName: string;
  readonly vcsRefName: string | null;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly breakpointCount: number;
  readonly activeBlameLine: CodeBlameLineInfo | null;
  readonly activeTabPath: string | null;
  readonly cursorInfo: CodeCursorInfo;
  readonly activeLanguageSpec: CodeLanguageSpec;
  readonly activeLanguageOverride: CodeLanguageId | undefined;
  readonly lspEngineLabel: string;
  readonly lspStatusData: CodeLspStatusResult | null;
  readonly onOpenExternalFolder: () => void;
  readonly onOpenMobileGit: () => void;
  readonly onOpenMobileProblems: () => void;
  readonly onOpenGitSidebar: () => void;
  readonly onToggleProblemsPanel: () => void;
  readonly onOpenDebugSidebar: () => void;
  readonly onOpenGoToLine: () => void;
  readonly onSelectLanguageOverride: (path: string, langId: CodeLanguageId | null) => void;
}

export function CodeSurfaceStatusBar({
  isMobilePortrait,
  keyboardInset,
  hasTouchKeyboardFocus,
  isExternalRoot,
  effectiveCwd,
  effectiveWorkspaceName,
  vcsRefName,
  errorCount,
  warningCount,
  breakpointCount,
  activeBlameLine,
  activeTabPath,
  cursorInfo,
  activeLanguageSpec,
  activeLanguageOverride,
  lspEngineLabel,
  lspStatusData,
  onOpenExternalFolder,
  onOpenMobileGit,
  onOpenMobileProblems,
  onOpenGitSidebar,
  onToggleProblemsPanel,
  onOpenDebugSidebar,
  onOpenGoToLine,
  onSelectLanguageOverride,
}: CodeSurfaceStatusBarProps) {
  if (isMobilePortrait) {
    if (keyboardInset > 0 || hasTouchKeyboardFocus) {
      return null;
    }
    return (
      <CodeMobileStatusBar
        workspaceName={effectiveWorkspaceName}
        isExternalRoot={isExternalRoot}
        vcsBranch={vcsRefName}
        errorCount={errorCount}
        warningCount={warningCount}
        cursorInfo={cursorInfo}
        activeTabPath={activeTabPath}
        activeLanguageLabel={activeLanguageSpec.label}
        onOpenExternalFolder={onOpenExternalFolder}
        onOpenGit={onOpenMobileGit}
        onOpenProblems={onOpenMobileProblems}
        onOpenGoToLine={onOpenGoToLine}
      />
    );
  }

  return (
    <CodeSurfaceDesktopStatusBar
      isExternalRoot={isExternalRoot}
      effectiveCwd={effectiveCwd}
      effectiveWorkspaceName={effectiveWorkspaceName}
      vcsRefName={vcsRefName}
      errorCount={errorCount}
      warningCount={warningCount}
      breakpointCount={breakpointCount}
      activeBlameLine={activeBlameLine}
      activeTabPath={activeTabPath}
      cursorInfo={cursorInfo}
      activeLanguageSpec={activeLanguageSpec}
      activeLanguageOverride={activeLanguageOverride}
      lspEngineLabel={lspEngineLabel}
      lspStatusData={lspStatusData}
      onOpenExternalFolder={onOpenExternalFolder}
      onOpenGitSidebar={onOpenGitSidebar}
      onToggleProblemsPanel={onToggleProblemsPanel}
      onOpenDebugSidebar={onOpenDebugSidebar}
      onOpenGoToLine={onOpenGoToLine}
      onSelectLanguageOverride={onSelectLanguageOverride}
    />
  );
}
