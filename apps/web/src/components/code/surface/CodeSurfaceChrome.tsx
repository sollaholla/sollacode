import type {
  CodeLspStatusResult,
  EditorId,
  EnvironmentId,
  ResolvedKeybindingsConfig,
  VcsStatusResult,
} from "@t3tools/contracts";
import {
  AlertCircle,
  AlertTriangle,
  Bug,
  Check,
  ChevronRight,
  Code2,
  FolderOpen,
  GitBranch,
  History,
  LoaderCircle,
  MessageSquarePlus,
  PanelBottom,
  PanelLeft,
  RotateCcw,
  Search,
  Sparkles,
  Terminal as TerminalIcon,
  WrapText,
  X,
} from "lucide-react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";

import { OpenInPicker } from "~/components/chat/OpenInPicker";
import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon";
import type { FileSaveStatus } from "~/components/files/fileSaveCoordinator";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { handleRovingTabListKeyDown } from "~/components/ui/rovingTablist";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { SECTION_LABEL_CLASS } from "~/lib/typeScale";
import { resolvePathLinkTarget } from "~/terminal-links";

import type { CodeBlameLineInfo, CodeCursorInfo } from "../CodeEditorViewport";
import type { CodeDocumentSymbol } from "../codeSymbols";
import {
  CODE_LANGUAGES,
  type CodeLanguageId,
  type CodeLanguageSpec,
  detectCodeLanguage,
} from "../languageRegistry";
import { type CodeDiagnosticItem, basename } from "./codeSurfaceUtils";

export interface BreakpointConditionDialogState {
  readonly relativePath: string;
  readonly line: number;
  readonly value: string;
}

export function SaveStatusBadge({
  status,
  onSaveNow,
  onRetry,
}: {
  readonly status: FileSaveStatus;
  readonly onSaveNow: () => void;
  readonly onRetry: () => void;
}) {
  if (status.kind === "idle") return null;
  if (status.kind === "dirty") {
    return (
      <button
        type="button"
        onClick={onSaveNow}
        className="relative inline-flex min-h-6 items-center gap-1 rounded px-1.5 text-caption font-medium text-amber-800 transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-8 pointer-coarse:after:min-w-8 hover:bg-amber-500/12 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-amber-300"
        title="Save now (⌘S)"
      >
        <span className="size-1.5 rounded-full bg-amber-500" />
        Unsaved
      </button>
    );
  }
  if (status.kind === "saving") {
    return (
      <span className="inline-flex h-5 items-center gap-1 px-1.5 text-caption text-muted-foreground">
        <LoaderCircle className="size-3 animate-spin" />
        Saving…
      </span>
    );
  }
  if (status.kind === "saved") {
    return (
      <span className="inline-flex h-5 items-center gap-1 px-1.5 text-caption text-muted-foreground">
        <Check className="size-3 text-emerald-700 dark:text-emerald-400" />
        Saved
      </span>
    );
  }
  if (status.kind === "conflict") {
    return (
      <span className="inline-flex h-5 items-center gap-1 rounded bg-amber-500/15 px-1.5 text-caption font-medium text-amber-800 dark:text-amber-300">
        <AlertTriangle className="size-3" />
        Conflict
      </span>
    );
  }
  return (
    <span className="inline-flex min-h-6 items-center gap-1 rounded bg-destructive/15 px-1.5 text-caption text-destructive">
      <AlertTriangle className="size-3" />
      <span>Save failed</span>
      <button
        type="button"
        onClick={onRetry}
        className="inline-flex min-h-6 items-center rounded px-0.5 underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        Retry
      </button>
    </span>
  );
}

export function CodeSurfaceConflictBanner({
  activeSaveStatus,
  onReloadFromDisk,
  onOverwriteDisk,
}: {
  readonly activeSaveStatus: FileSaveStatus;
  readonly onReloadFromDisk: () => void;
  readonly onOverwriteDisk: () => void;
}) {
  if (activeSaveStatus.kind !== "conflict") return null;
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs">
      <div className="flex min-w-0 items-center gap-1.5 text-amber-800 dark:text-amber-300">
        <AlertTriangle className="size-3.5 shrink-0" />
        <span>{activeSaveStatus.message}</span>
      </div>
      <div className="flex items-center gap-1.5">
        <Button type="button" size="xs" variant="outline" onClick={onReloadFromDisk}>
          Reload from disk
        </Button>
        <Button type="button" size="xs" variant="default" onClick={onOverwriteDisk}>
          Overwrite disk
        </Button>
      </div>
    </div>
  );
}

export function CodeBreakpointConditionDialog({
  dialog,
  onClose,
  onChangeValue,
  onSubmit,
}: {
  readonly dialog: BreakpointConditionDialogState | null;
  readonly onClose: () => void;
  readonly onChangeValue: (value: string) => void;
  readonly onSubmit: (dialog: BreakpointConditionDialogState) => void;
}) {
  return (
    <Dialog
      open={dialog !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Breakpoint Condition</DialogTitle>
          <DialogDescription>
            {dialog
              ? `Break at ${basename(dialog.relativePath)}:${dialog.line} only when this expression evaluates truthy. Leave empty for an unconditional breakpoint.`
              : ""}
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!dialog) return;
            onSubmit(dialog);
          }}
        >
          <Input
            autoFocus
            value={dialog?.value ?? ""}
            onChange={(event) => onChangeValue(event.target.value)}
            aria-label="Breakpoint condition expression"
            placeholder="e.g. count > 10"
            className="font-mono text-base sm:text-xs"
          />
          <DialogFooter className="mt-4">
            <DialogClose render={<Button type="button" variant="ghost" size="sm" />}>
              Cancel
            </DialogClose>
            <Button type="submit" size="sm">
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface CodeSurfaceTabBarProps {
  readonly environmentId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly effectiveCwd: string;
  readonly resolvedTheme: "light" | "dark";
  readonly openTabs: ReadonlyArray<string>;
  readonly activeTabPath: string | null;
  readonly dirtyPaths: ReadonlySet<string>;
  readonly sidebarOpen: boolean;
  readonly bottomPanelOpen: boolean;
  readonly blameEnabled: boolean;
  readonly effectiveWordWrap: boolean;
  readonly activeSaveStatus: FileSaveStatus;
  readonly enclosingSymbol: CodeDocumentSymbol | null;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly onToggleSidebar: () => void;
  readonly onSelectTab: (path: string) => void;
  readonly onCloseTab: (path: string) => void;
  readonly onCloseOtherTabs: (path: string) => void;
  readonly onCloseAllTabs: () => void;
  readonly onOpenQuickOpen: () => void;
  readonly onOpenSymbols: () => void;
  readonly onToggleBottomPanel: () => void;
  readonly onSaveNow: () => void;
  readonly onRetrySave: () => void;
  readonly onReferenceWholeFile: () => void;
  readonly onToggleBlame: () => void;
  readonly onToggleWordWrap: () => void;
}

export function CodeSurfaceTabBar({
  environmentId,
  primaryEnvironmentId,
  effectiveCwd,
  resolvedTheme,
  openTabs,
  activeTabPath,
  dirtyPaths,
  sidebarOpen,
  bottomPanelOpen,
  blameEnabled,
  effectiveWordWrap,
  activeSaveStatus,
  enclosingSymbol,
  keybindings,
  availableEditors,
  onToggleSidebar,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseAllTabs,
  onOpenQuickOpen,
  onOpenSymbols,
  onToggleBottomPanel,
  onSaveNow,
  onRetrySave,
  onReferenceWholeFile,
  onToggleBlame,
  onToggleWordWrap,
}: CodeSurfaceTabBarProps) {
  return (
    <>
      {/* Internal multi-file editor tab bar */}
      <div className="flex h-8 shrink-0 items-center gap-0.5 border-b border-border bg-card/30 px-1.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
                onClick={onToggleSidebar}
              />
            }
          >
            <PanelLeft className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup>Toggle Sidebar (⌘B)</TooltipPopup>
        </Tooltip>

        <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-0.5 overflow-x-auto overflow-y-hidden overscroll-x-contain overscroll-y-none touch-pan-x [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {openTabs.map((tabPath) => {
            const isActive = tabPath === activeTabPath;
            const isDirty = dirtyPaths.has(tabPath);
            const label = basename(tabPath);
            return (
              <div
                key={tabPath}
                title={tabPath}
                onMouseDown={(event) => {
                  if (event.button === 1) event.preventDefault();
                }}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    onCloseTab(tabPath);
                  }
                }}
                className={cn(
                  "group flex h-6.5 max-w-44 shrink-0 items-center gap-1.5 rounded-md pr-1 pl-2 text-xs select-none",
                  isActive
                    ? "bg-background text-foreground shadow-[inset_0_-1.5px_0_var(--gold-500)]"
                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  onClick={() => onSelectTab(tabPath)}
                  className="flex h-full min-h-6 min-w-0 flex-1 items-center gap-1.5 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <PierreEntryIcon
                    pathValue={tabPath}
                    kind="file"
                    theme={resolvedTheme}
                    className="size-3.5 shrink-0"
                  />
                  <span className="truncate">{label}</span>
                </button>
                <button
                  type="button"
                  aria-label={`Close ${label}`}
                  onClick={() => onCloseTab(tabPath)}
                  className="relative flex size-6 shrink-0 items-center justify-center rounded pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-8 pointer-coarse:after:min-w-8 hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {isDirty ? (
                    <>
                      <span
                        className="size-1.5 rounded-full bg-amber-500 group-hover:hidden pointer-coarse:hidden"
                        aria-hidden
                      />
                      <X
                        className="hidden size-3 group-hover:block pointer-coarse:block"
                        aria-hidden
                      />
                    </>
                  ) : (
                    <X className="size-3 opacity-60 group-hover:opacity-100" aria-hidden />
                  )}
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="Quick open file"
                  onClick={onOpenQuickOpen}
                />
              }
            >
              <Search className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup>Quick Open File (⌘P)</TooltipPopup>
          </Tooltip>
          {openTabs.length > 1 && activeTabPath ? (
            <Menu>
              <MenuTrigger
                className="inline-flex h-6 items-center rounded px-1.5 text-micro text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label="Tab actions"
              >
                •••
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem onClick={() => onCloseOtherTabs(activeTabPath)}>
                  Close other tabs
                </MenuItem>
                <MenuItem onClick={onCloseAllTabs}>Close all tabs</MenuItem>
              </MenuPopup>
            </Menu>
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={bottomPanelOpen ? "Hide bottom panel" : "Show bottom panel"}
                  onClick={onToggleBottomPanel}
                />
              }
            >
              <PanelBottom className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup>Toggle Problems & Console (⌘J)</TooltipPopup>
          </Tooltip>
        </div>
      </div>

      {/* Active file breadcrumb & action bar */}
      {activeTabPath ? (
        <div className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-background px-2.5 text-caption">
          <div className="flex min-w-0 items-center gap-1 overflow-hidden text-muted-foreground">
            {activeTabPath.split("/").map((segment, segmentPos, parts) => {
              const prefixPath = parts.slice(0, segmentPos + 1).join("/");
              return (
                <span key={prefixPath} className="flex min-w-0 items-center gap-1">
                  {segmentPos > 0 ? <ChevronRight className="size-3 shrink-0 opacity-50" /> : null}
                  <span
                    className={cn(
                      "truncate",
                      segmentPos === parts.length - 1 && "font-medium text-foreground",
                    )}
                  >
                    {segment}
                  </span>
                </span>
              );
            })}
            {enclosingSymbol ? (
              <>
                <ChevronRight className="size-3 shrink-0 opacity-50" />
                <button
                  type="button"
                  onClick={onOpenSymbols}
                  className="inline-flex min-h-6 items-center truncate rounded px-1 font-mono text-micro text-foreground/80 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  title="Go to symbol (⇧⌘O)"
                >
                  {enclosingSymbol.name}
                </button>
              </>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <SaveStatusBadge
              status={activeSaveStatus}
              onSaveNow={onSaveNow}
              onRetry={onRetrySave}
            />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Reference file in chat"
                    onClick={onReferenceWholeFile}
                  />
                }
              >
                <MessageSquarePlus className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup>Mention file in chat (or highlight lines & press ⇧⌘L)</TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant={blameEnabled ? "secondary" : "ghost"}
                    aria-label="Toggle inline git blame"
                    aria-pressed={blameEnabled}
                    onClick={onToggleBlame}
                  />
                }
              >
                <History className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup>
                {blameEnabled ? "Hide inline Git blame" : "Show inline Git blame"}
              </TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant={effectiveWordWrap ? "secondary" : "ghost"}
                    aria-label="Toggle word wrap"
                    aria-pressed={effectiveWordWrap}
                    onClick={onToggleWordWrap}
                  />
                }
              >
                <WrapText className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup>
                {effectiveWordWrap ? "Disable word wrap" : "Enable word wrap"}
              </TooltipPopup>
            </Tooltip>
            {availableEditors.length > 0 && environmentId === primaryEnvironmentId ? (
              <OpenInPicker
                environmentId={environmentId}
                openInCwd={resolvePathLinkTarget(activeTabPath, effectiveCwd)}
                keybindings={keybindings}
                availableEditors={availableEditors}
                compact
                enableShortcut={false}
              />
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}

export interface CodeSurfaceDesktopEmptyStateProps {
  readonly isExternalRoot: boolean;
  readonly effectiveCwd: string;
  readonly resolvedTheme: "light" | "dark";
  readonly vcsStatus: VcsStatusResult | null;
  readonly onResetExternalFolder: () => void;
  readonly onOpenQuickOpen: () => void;
  readonly onOpenSearchSidebar: () => void;
  readonly onOpenExternalFolder: () => void;
  readonly onOpenFile: (path: string) => void;
}

export function CodeSurfaceDesktopEmptyState({
  isExternalRoot,
  effectiveCwd,
  resolvedTheme,
  vcsStatus,
  onResetExternalFolder,
  onOpenQuickOpen,
  onOpenSearchSidebar,
  onOpenExternalFolder,
  onOpenFile,
}: CodeSurfaceDesktopEmptyStateProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-5 p-6 text-center">
      <div className="flex size-11 items-center justify-center rounded-xl border border-border bg-card">
        <Code2 className="size-5 text-gold-600 dark:text-gold-400" />
      </div>
      <div className="max-w-sm space-y-1.5">
        <h3 className="text-sm font-medium text-foreground">Code IDE</h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Open any file from the explorer or press{" "}
          <kbd className="rounded border border-border bg-card px-1 py-0.5 font-mono text-micro">
            ⌘P
          </kbd>{" "}
          to jump straight in. Highlight code anytime to reference it directly in chat.
        </p>
      </div>
      {isExternalRoot ? (
        <div className="flex max-w-md items-center gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-xs">
          <FolderOpen className="size-3.5 shrink-0 text-amber-700 dark:text-amber-400" />
          <span className="truncate font-mono text-caption text-foreground">{effectiveCwd}</span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={onResetExternalFolder}
            title="Reset to project folder"
          >
            <RotateCcw className="mr-1 size-3" />
            Reset
          </Button>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={onOpenQuickOpen}>
          <Search className="mr-1.5 size-3.5" />
          Quick Open File (⌘P)
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onOpenSearchSidebar}>
          Search in Files
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onOpenExternalFolder}>
          <FolderOpen className="mr-1.5 size-3.5" />
          {isExternalRoot ? "Switch Folder…" : "Open Folder…"}
        </Button>
      </div>
      {(vcsStatus?.workingTree.files.length ?? 0) > 0 ? (
        <div className="w-full max-w-sm rounded-lg border border-border bg-card/50 p-2.5 text-left">
          <div className={cn(SECTION_LABEL_CLASS, "mb-1.5 text-muted-foreground")}>
            Modified in Workspace
          </div>
          <div className="flex flex-col gap-0.5">
            {vcsStatus!.workingTree.files.slice(0, 6).map((file) => (
              <button
                key={file.path}
                type="button"
                onClick={() => onOpenFile(file.path)}
                className="flex items-center gap-1.5 rounded px-1.5 py-1 text-left font-mono text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <PierreEntryIcon
                  pathValue={file.path}
                  kind="file"
                  theme={resolvedTheme}
                  className="size-3.5 shrink-0"
                />
                <span className="truncate">{file.path}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export interface CodeSurfaceBottomPanelProps {
  readonly height: number;
  readonly activeTab: "problems" | "console";
  readonly errorCount: number;
  readonly warningCount: number;
  readonly diagnosticsItems: ReadonlyArray<CodeDiagnosticItem>;
  readonly debugConsoleSlot: ReactNode;
  readonly onStartResize: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onSelectTab: (tab: "problems" | "console") => void;
  readonly onClose: () => void;
  readonly onOpenDiagnostic: (diag: CodeDiagnosticItem) => void;
  readonly onAskChatToFixDiagnostic: (diag: CodeDiagnosticItem) => void;
}

const BOTTOM_PANEL_TABS = ["problems", "console"] as const;

export function CodeSurfaceBottomPanel({
  height,
  activeTab,
  errorCount,
  warningCount,
  diagnosticsItems,
  debugConsoleSlot,
  onStartResize,
  onSelectTab,
  onClose,
  onOpenDiagnostic,
  onAskChatToFixDiagnostic,
}: CodeSurfaceBottomPanelProps) {
  return (
    <div
      className="relative flex shrink-0 flex-col border-t border-border bg-background"
      style={{ height: `${height}px` }}
      data-code-bottom-panel
    >
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize code bottom panel"
        onPointerDown={onStartResize}
        className="absolute inset-x-0 -top-1.5 z-20 h-1.5 cursor-row-resize hover:bg-primary/20"
      />
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-border px-2 text-caption">
        <div
          className="flex items-center gap-1"
          role="tablist"
          aria-label="Code bottom panel views"
        >
          <button
            type="button"
            role="tab"
            tabIndex={activeTab === "problems" ? 0 : -1}
            aria-selected={activeTab === "problems"}
            onKeyDown={(event) =>
              handleRovingTabListKeyDown({
                event,
                tabs: BOTTOM_PANEL_TABS,
                currentTab: activeTab,
                onSelect: onSelectTab,
              })
            }
            onClick={() => onSelectTab("problems")}
            className={cn(
              "inline-flex min-h-6 items-center gap-1.5 rounded px-2 py-0.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              activeTab === "problems"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <AlertCircle className="size-3" />
            <span>Problems</span>
            {errorCount + warningCount > 0 ? (
              <span className="rounded-full bg-muted px-1.5 font-mono text-micro">
                {errorCount + warningCount}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            tabIndex={activeTab === "console" ? 0 : -1}
            aria-selected={activeTab === "console"}
            onKeyDown={(event) =>
              handleRovingTabListKeyDown({
                event,
                tabs: BOTTOM_PANEL_TABS,
                currentTab: activeTab,
                onSelect: onSelectTab,
              })
            }
            onClick={() => onSelectTab("console")}
            className={cn(
              "inline-flex min-h-6 items-center gap-1.5 rounded px-2 py-0.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              activeTab === "console"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <TerminalIcon className="size-3" />
            <span>Debug Console</span>
          </button>
        </div>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label="Close bottom panel"
          onClick={onClose}
        >
          <X className="size-3.5" />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2 text-xs">
        {activeTab === "problems" ? (
          diagnosticsItems.length === 0 ? (
            <div className="py-4 text-center text-muted-foreground">
              No problems detected in open files.
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              {diagnosticsItems.map((diag) => (
                <div
                  key={`${diag.filePath}:${diag.line}:${diag.column}:${diag.source ?? ""}:${diag.message}`}
                  className="group flex items-start gap-2 rounded px-2 py-1 hover:bg-accent/60"
                >
                  <button
                    type="button"
                    onClick={() => onOpenDiagnostic(diag)}
                    className="flex min-h-6 min-w-0 flex-1 items-start gap-2 rounded py-0.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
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
                    <span className="min-w-0 flex-1">{diag.message}</span>
                    <span className="shrink-0 font-mono text-micro text-muted-foreground">
                      {basename(diag.filePath)}:{diag.line}:{diag.column}
                    </span>
                  </button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="min-h-6 shrink-0 gap-1 px-1.5 text-muted-foreground hover:text-foreground"
                    onClick={() => onAskChatToFixDiagnostic(diag)}
                  >
                    <Sparkles className="size-3 text-gold-600 dark:text-gold-400" />
                    Fix
                  </Button>
                </div>
              ))}
            </div>
          )
        ) : (
          (debugConsoleSlot ?? (
            <div className="py-4 text-center text-muted-foreground">
              Start a debug session from the Run & Debug sidebar to inspect output and evaluate
              expressions.
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export interface CodeSurfaceDesktopStatusBarProps {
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
  readonly onOpenGitSidebar: () => void;
  readonly onToggleProblemsPanel: () => void;
  readonly onOpenDebugSidebar: () => void;
  readonly onOpenGoToLine: () => void;
  readonly onSelectLanguageOverride: (path: string, langId: CodeLanguageId | null) => void;
}

export function CodeSurfaceDesktopStatusBar({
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
  onOpenGitSidebar,
  onToggleProblemsPanel,
  onOpenDebugSidebar,
  onOpenGoToLine,
  onSelectLanguageOverride,
}: CodeSurfaceDesktopStatusBarProps) {
  return (
    <div
      className="flex h-[26px] shrink-0 items-center justify-between gap-2 border-t border-border bg-card/50 px-2.5 text-caption text-muted-foreground select-none"
      data-code-status-bar
    >
      <div className="flex h-full min-w-0 items-center gap-2.5">
        <button
          type="button"
          onClick={onOpenExternalFolder}
          className={cn(
            "inline-flex h-full min-w-0 items-center gap-1 rounded px-1 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            isExternalRoot && "bg-amber-500/15 font-medium text-amber-800 dark:text-amber-300",
          )}
          title={
            isExternalRoot
              ? `External folder: ${effectiveCwd} (click to switch or reset)`
              : `Project folder: ${effectiveCwd} (click to open an external folder for this thread)`
          }
        >
          <FolderOpen className="size-3 shrink-0" />
          <span className="max-w-36 truncate">
            {isExternalRoot ? `External: ${effectiveWorkspaceName}` : effectiveWorkspaceName}
          </span>
        </button>
        {vcsRefName ? (
          <button
            type="button"
            onClick={onOpenGitSidebar}
            className="inline-flex h-full items-center gap-1 rounded px-1 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            title="Open Git & Revision History"
          >
            <GitBranch className="size-3" />
            <span className="max-w-32 truncate">{vcsRefName}</span>
          </button>
        ) : null}
        <button
          type="button"
          onClick={onToggleProblemsPanel}
          className="inline-flex h-full items-center gap-1 rounded px-1 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          title="Toggle Problems panel"
          aria-label={`Problems: ${errorCount} errors, ${warningCount} warnings`}
        >
          <AlertCircle className={cn("size-3", errorCount > 0 && "text-destructive")} />
          <span>{errorCount}</span>
          <AlertTriangle
            className={cn(
              "ml-0.5 size-3",
              warningCount > 0 && "text-amber-700 dark:text-amber-400",
            )}
          />
          <span>{warningCount}</span>
        </button>
        {breakpointCount > 0 ? (
          <button
            type="button"
            onClick={onOpenDebugSidebar}
            className="inline-flex h-full items-center gap-1 rounded px-1 text-red-700 hover:bg-accent hover:text-red-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-red-400 dark:hover:text-red-300"
            title="View Breakpoints"
            aria-label={`Breakpoints: ${breakpointCount}`}
          >
            <Bug className="size-3" />
            <span>{breakpointCount}</span>
          </button>
        ) : null}
        {activeBlameLine ? (
          <span className="hidden truncate text-micro opacity-80 xl:inline">
            {activeBlameLine.isUncommitted
              ? "Uncommitted"
              : `${activeBlameLine.authorName} · ${activeBlameLine.relativeTime}`}
          </span>
        ) : null}
      </div>

      <div className="flex h-full shrink-0 items-center gap-2.5">
        {activeTabPath ? (
          <>
            <button
              type="button"
              onClick={onOpenGoToLine}
              className="inline-flex h-full items-center rounded px-1 font-mono hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title="Go to Line (Ctrl+G)"
            >
              Ln {cursorInfo.line}, Col {cursorInfo.column}
              {cursorInfo.selectionLength > 0
                ? ` (${cursorInfo.selectionLength} sel${
                    cursorInfo.selectedLines > 1 ? `, ${cursorInfo.selectedLines}L` : ""
                  })`
                : ""}
            </button>
            <Menu>
              <MenuTrigger
                className="inline-flex h-full items-center rounded px-1 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                title="Change syntax language mode"
              >
                {activeLanguageSpec.label}
              </MenuTrigger>
              <MenuPopup align="end" side="top" className="max-h-72 overflow-y-auto">
                <MenuItem onClick={() => onSelectLanguageOverride(activeTabPath, null)}>
                  <span className="flex-1">
                    Auto-detect ({detectCodeLanguage(activeTabPath).label})
                  </span>
                  {activeLanguageOverride === undefined ? <Check className="size-3.5" /> : null}
                </MenuItem>
                {CODE_LANGUAGES.map((lang) => (
                  <MenuItem
                    key={lang.id}
                    onClick={() => onSelectLanguageOverride(activeTabPath, lang.id)}
                  >
                    <span className="flex-1">{lang.label}</span>
                    {activeLanguageOverride === lang.id ? <Check className="size-3.5" /> : null}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
            <Menu>
              <MenuTrigger
                className="inline-flex h-full items-center gap-1 rounded px-1 font-mono text-micro hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                title="Detected host language servers"
              >
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    lspEngineLabel !== "Basic" ? "bg-emerald-500" : "bg-muted-foreground/60",
                  )}
                />
                <span>{lspEngineLabel}</span>
              </MenuTrigger>
              <MenuPopup align="end" side="top" className="w-72 p-2 text-xs">
                <div className="mb-1.5 font-semibold text-foreground">
                  Host Language Intelligence
                </div>
                <div className="mb-2 text-caption text-muted-foreground">
                  Uses language servers already installed on the workspace host — zero extra app
                  bloat.
                </div>
                <div className="flex flex-col gap-1">
                  {(lspStatusData?.engines ?? []).map((eng) => (
                    <div
                      key={eng.serverName}
                      className="flex flex-col rounded border border-border/60 px-2 py-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-foreground">{eng.serverName}</span>
                        <span
                          className={cn(
                            "font-mono text-micro",
                            eng.running
                              ? "text-emerald-700 dark:text-emerald-400"
                              : eng.available
                                ? "text-sky-700 dark:text-sky-400"
                                : "text-muted-foreground",
                          )}
                        >
                          {eng.running ? "Active" : eng.available ? "Ready" : "Not installed"}
                        </span>
                      </div>
                      {!eng.available && eng.installHint ? (
                        <span className="mt-0.5 text-micro text-muted-foreground">
                          {eng.installHint}
                        </span>
                      ) : null}
                    </div>
                  ))}
                </div>
              </MenuPopup>
            </Menu>
          </>
        ) : (
          <span className="max-w-64 truncate font-mono text-micro">{effectiveCwd}</span>
        )}
      </div>
    </div>
  );
}
