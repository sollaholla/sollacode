import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, VcsStatusResult } from "@t3tools/contracts";
import { AlertCircle, FolderOpen, GitBranch, RotateCcw, Sparkles, X } from "lucide-react";
import { useId, useRef, type ReactNode } from "react";

import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon";
import FileBrowserPanel from "~/components/files/FileBrowserPanel";
import { Button } from "~/components/ui/button";
import {
  useModalEscapeDismiss,
  useModalFocusTrap,
  useModalInertBackground,
} from "~/components/ui/modalInert";
import { handleRovingTabListKeyDown } from "~/components/ui/rovingTablist";
import { cn } from "~/lib/utils";
import { SECTION_LABEL_CLASS } from "~/lib/typeScale";

import { OutlinePane, WorkspaceSearchPane } from "./CodeIdeSidebar";
import type { CodeDiagnosticItem } from "./CodeSurface";
import type { CodeDocumentSymbol } from "./codeSymbols";

export type CodeMobileDrawerTab = "files" | "search" | "outline" | "git" | "problems" | "debug";

function basename(pathValue: string): string {
  const slash = pathValue.lastIndexOf("/");
  return slash >= 0 ? pathValue.slice(slash + 1) : pathValue;
}

const MOBILE_DRAWER_TABS: ReadonlyArray<{
  readonly id: CodeMobileDrawerTab;
  readonly label: string;
}> = [
  { id: "files", label: "Files" },
  { id: "search", label: "Search" },
  { id: "outline", label: "Outline" },
  { id: "git", label: "Git" },
  { id: "problems", label: "Problems" },
  { id: "debug", label: "Debug" },
];

export function CodeMobileDrawerSheet({
  openTab,
  keyboardInset = 0,
  environmentId,
  cwd,
  projectName,
  isExternalRoot,
  threadRef,
  theme,
  openTabs,
  activeTabPath,
  dirtyPaths,
  symbols,
  vcsStatus,
  diagnosticsItems,
  gitHistorySlot,
  debugSlot,
  debugConsoleSlot,
  onSelectDrawerTab,
  onClose,
  onOpenFile,
  onCloseTab,
  onOpenExternalFolder,
  onResetExternalFolder,
  onAskChatToFixDiagnostic,
  onBeforeRenamePath,
  onAfterCreatePath,
  onAfterRenamePaths,
  onAfterDeletePath,
}: {
  readonly openTab: CodeMobileDrawerTab;
  readonly keyboardInset?: number;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectName: string;
  readonly isExternalRoot: boolean;
  readonly threadRef: ScopedThreadRef;
  readonly theme: "light" | "dark";
  readonly openTabs: ReadonlyArray<string>;
  readonly activeTabPath: string | null;
  readonly dirtyPaths: ReadonlySet<string>;
  readonly symbols: ReadonlyArray<CodeDocumentSymbol>;
  readonly vcsStatus: VcsStatusResult | null;
  readonly diagnosticsItems: ReadonlyArray<CodeDiagnosticItem>;
  readonly gitHistorySlot: ReactNode;
  readonly debugSlot: ReactNode;
  readonly debugConsoleSlot: ReactNode;
  readonly onSelectDrawerTab: (tab: CodeMobileDrawerTab) => void;
  readonly onClose: () => void;
  readonly onOpenFile: (relativePath: string, reveal?: { line?: number; column?: number }) => void;
  readonly onCloseTab: (relativePath: string) => void;
  readonly onOpenExternalFolder: () => void;
  readonly onResetExternalFolder: () => void;
  readonly onAskChatToFixDiagnostic: (diag: CodeDiagnosticItem) => void;
  readonly onBeforeRenamePath?: (relativePath: string) => Promise<boolean>;
  readonly onAfterCreatePath?: (relativePath: string) => void;
  readonly onAfterRenamePaths?: (fromRelativePath: string, toRelativePath: string) => void;
  readonly onAfterDeletePath?: (relativePath: string) => void;
}) {
  const drawerRef = useRef<HTMLDivElement>(null);
  const tabIdPrefix = useId();
  useModalInertBackground();
  useModalFocusTrap(drawerRef, true);
  useModalEscapeDismiss(drawerRef, onClose, true);

  const changedFiles = vcsStatus?.workingTree.files ?? [];

  const handleOpenAndClose = (
    relativePath: string,
    reveal?: { line?: number; column?: number },
  ) => {
    onOpenFile(relativePath, reveal);
    onClose();
  };

  return (
    <div
      ref={drawerRef}
      role="dialog"
      aria-modal="true"
      aria-label="Workspace files and tools"
      tabIndex={-1}
      className="absolute inset-x-0 top-0 z-30 flex flex-col overflow-hidden bg-background outline-none"
      style={{ bottom: keyboardInset > 0 ? `${keyboardInset}px` : "0px" }}
      data-code-mobile-drawer={openTab}
    >
      {/* Top tab strip + close */}
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border bg-card/50 px-2">
        <div className="relative min-w-0 flex-1">
          <div
            className="flex items-center gap-0.5 overflow-x-auto pr-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            role="tablist"
            aria-label="Mobile code workspace tools"
          >
            {MOBILE_DRAWER_TABS.map((tab) => {
              const active = openTab === tab.id;
              const badge =
                tab.id === "problems" && diagnosticsItems.length > 0
                  ? diagnosticsItems.length
                  : tab.id === "git" && changedFiles.length > 0
                    ? changedFiles.length
                    : null;
              return (
                <button
                  key={tab.id}
                  id={`${tabIdPrefix}-tab-${tab.id}`}
                  type="button"
                  role="tab"
                  tabIndex={active ? 0 : -1}
                  aria-selected={active}
                  aria-controls={`${tabIdPrefix}-panel`}
                  onKeyDown={(event) =>
                    handleRovingTabListKeyDown({
                      event,
                      tabs: MOBILE_DRAWER_TABS.map((entry) => entry.id),
                      currentTab: openTab,
                      onSelect: onSelectDrawerTab,
                    })
                  }
                  onClick={() => onSelectDrawerTab(tab.id)}
                  className={cn(
                    "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "bg-[var(--gold-tint)] text-foreground"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                >
                  <span>{tab.label}</span>
                  {badge !== null ? (
                    <span className="rounded-full bg-muted px-1.5 font-mono text-micro">
                      {badge > 99 ? "99+" : badge}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-5 bg-gradient-to-l from-card to-transparent"
          />
        </div>
        <div className="flex shrink-0 items-center border-l border-border/60 pl-1">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Close workspace drawer"
            onClick={onClose}
            className="size-9 shrink-0"
          >
            <X className="size-4.5" />
          </Button>
        </div>
      </div>

      {/* Drawer body */}
      <div
        id={`${tabIdPrefix}-panel`}
        role="tabpanel"
        aria-labelledby={`${tabIdPrefix}-tab-${openTab}`}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {openTab === "files" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div
              className={cn(
                "flex shrink-0 items-center justify-between gap-2 border-b px-2.5 py-2 text-xs",
                isExternalRoot ? "border-amber-500/30 bg-amber-500/10" : "border-border bg-card/30",
              )}
            >
              <button
                type="button"
                onClick={onOpenExternalFolder}
                className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <FolderOpen
                  className={cn(
                    "size-4 shrink-0",
                    isExternalRoot ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground",
                  )}
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-foreground">
                    {isExternalRoot ? `External: ${projectName}` : projectName}
                  </div>
                  <div className="truncate font-mono text-micro text-muted-foreground">{cwd}</div>
                </div>
              </button>
              <div className="flex shrink-0 items-center gap-1">
                {isExternalRoot ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    aria-label="Reset to project folder"
                    onClick={onResetExternalFolder}
                  >
                    <RotateCcw className="size-3.5" />
                  </Button>
                ) : null}
                <Button type="button" size="xs" variant="outline" onClick={onOpenExternalFolder}>
                  Switch
                </Button>
              </div>
            </div>
            {openTabs.length > 0 ? (
              <div className="shrink-0 border-b border-border bg-card/30 px-2.5 py-2">
                <div className={cn(SECTION_LABEL_CLASS, "mb-1.5 text-muted-foreground")}>
                  Open Files ({openTabs.length})
                </div>
                <div className="flex gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                  {openTabs.map((tabPath) => {
                    const isActive = tabPath === activeTabPath;
                    const isDirty = dirtyPaths.has(tabPath);
                    const name = basename(tabPath);
                    return (
                      <div
                        key={tabPath}
                        className={cn(
                          "flex h-9 shrink-0 items-center gap-1.5 rounded-lg border pr-1 pl-2.5 text-xs",
                          isActive
                            ? "border-[var(--gold-500)]/50 bg-[var(--gold-tint)] text-foreground"
                            : "border-border bg-card text-muted-foreground",
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => handleOpenAndClose(tabPath)}
                          className="flex h-full min-h-6 max-w-40 items-center gap-1.5 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <PierreEntryIcon
                            pathValue={tabPath}
                            kind="file"
                            theme={theme}
                            className="size-3.5 shrink-0"
                          />
                          <span className="truncate font-medium">{name}</span>
                          {isDirty ? (
                            <span className="size-1.5 shrink-0 rounded-full bg-amber-500" />
                          ) : null}
                        </button>
                        <button
                          type="button"
                          aria-label={`Close ${name}`}
                          onClick={() => onCloseTab(tabPath)}
                          className="inline-flex size-6 items-center justify-center rounded-md hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {changedFiles.length > 0 ? (
              <div className="max-h-36 shrink-0 overflow-y-auto border-b border-border px-2 py-1.5">
                <div
                  className={cn(
                    SECTION_LABEL_CLASS,
                    "mb-1 flex items-center gap-1.5 px-1 text-muted-foreground",
                  )}
                >
                  <GitBranch className="size-3" />
                  <span>Modified ({changedFiles.length})</span>
                </div>
                {changedFiles.slice(0, 20).map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => handleOpenAndClose(file.path)}
                    className={cn(
                      "flex min-h-9 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs active:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      file.path === activeTabPath
                        ? "bg-[var(--gold-tint)] text-foreground"
                        : "text-muted-foreground",
                    )}
                  >
                    <PierreEntryIcon
                      pathValue={file.path}
                      kind="file"
                      theme={theme}
                      className="size-3.5 shrink-0"
                    />
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {basename(file.path)}
                    </span>
                    <span className="shrink-0 font-mono text-micro text-amber-800 dark:text-amber-400">
                      {file.insertions > 0 && file.deletions === 0 ? "A" : "M"}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}

            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <FileBrowserPanel
                key={`${scopedThreadKey(threadRef)}:${cwd}`}
                environmentId={environmentId}
                cwd={cwd}
                projectName={projectName}
                threadRef={threadRef}
                isExternalRoot={isExternalRoot}
                selectedPath={activeTabPath}
                selectedPathRevealId={0}
                onOpenFile={(path) => handleOpenAndClose(path)}
                {...(onBeforeRenamePath ? { onBeforeRenamePath } : {})}
                {...(onAfterCreatePath ? { onAfterCreatePath } : {})}
                {...(onAfterRenamePaths ? { onAfterRenamePaths } : {})}
                {...(onAfterDeletePath ? { onAfterDeletePath } : {})}
              />
            </div>
          </div>
        ) : openTab === "search" ? (
          <WorkspaceSearchPane
            environmentId={environmentId}
            cwd={cwd}
            theme={theme}
            compactMobile
            onOpenFile={handleOpenAndClose}
          />
        ) : openTab === "outline" ? (
          <OutlinePane
            activeTabPath={activeTabPath}
            symbols={symbols}
            compactMobile
            onJumpToLine={(line) => {
              if (activeTabPath) handleOpenAndClose(activeTabPath, { line });
            }}
          />
        ) : openTab === "git" ? (
          gitHistorySlot
        ) : openTab === "problems" ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
            {diagnosticsItems.length === 0 ? (
              <div className="py-8 text-center text-xs text-muted-foreground">
                No problems detected in open files.
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                {diagnosticsItems.map((diag) => (
                  <div
                    key={`${diag.filePath}:${diag.line}:${diag.column}:${diag.source ?? ""}:${diag.message}`}
                    className="flex items-start gap-2 rounded-lg border border-border/70 bg-card/40 p-2.5"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        handleOpenAndClose(diag.filePath, {
                          line: diag.line,
                          column: diag.column,
                        })
                      }
                      className="flex min-h-8 min-w-0 flex-1 flex-col gap-1 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <div className="flex items-start gap-1.5 text-xs text-foreground">
                        <AlertCircle
                          className={cn(
                            "mt-0.5 size-3.5 shrink-0",
                            diag.severity === "error"
                              ? "text-destructive"
                              : diag.severity === "warning"
                                ? "text-amber-700 dark:text-amber-400"
                                : "text-blue-500",
                          )}
                        />
                        <span className="min-w-0 flex-1 leading-snug">{diag.message}</span>
                      </div>
                      <span className="pl-5 font-mono text-caption text-muted-foreground">
                        {basename(diag.filePath)}:{diag.line}:{diag.column}
                      </span>
                    </button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="h-8 shrink-0 gap-1 px-2"
                      onClick={() => {
                        onAskChatToFixDiagnostic(diag);
                        onClose();
                      }}
                    >
                      <Sparkles className="size-3.5 text-gold-600 dark:text-gold-400" />
                      Fix
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="min-h-0 flex-1 overflow-y-auto">{debugSlot}</div>
            <div className="h-44 shrink-0 overflow-y-auto border-t border-border p-2 text-xs">
              {debugConsoleSlot}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
