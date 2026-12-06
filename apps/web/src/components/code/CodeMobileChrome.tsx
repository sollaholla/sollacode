import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, VcsStatusResult } from "@t3tools/contracts";
import {
  AlertCircle,
  AlertTriangle,
  Bug,
  Check,
  ChevronDown,
  Code2,
  FolderOpen,
  FolderTree,
  GitBranch,
  Hash,
  History,
  IndentDecrease,
  IndentIncrease,
  Keyboard,
  ListTree,
  LoaderCircle,
  MessageSquarePlus,
  MoreHorizontal,
  Redo2,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Undo2,
  WrapText,
  X,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon";
import FileBrowserPanel from "~/components/files/FileBrowserPanel";
import type { FileSaveStatus } from "~/components/files/fileSaveCoordinator";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { cn } from "~/lib/utils";

import type { CodeCursorInfo, CodeEditorApi } from "./CodeEditorViewport";
import { OutlinePane, WorkspaceSearchPane } from "./CodeIdeSidebar";
import { CODE_MOBILE_ACCESSORY_KEYS, computeMobileKeyboardInset } from "./codeLayoutMode";
import type { CodeDiagnosticItem } from "./CodeSurface";
import type { CodeDocumentSymbol } from "./codeSymbols";
import {
  CODE_LANGUAGES,
  type CodeLanguageId,
  type CodeLanguageSpec,
  detectCodeLanguage,
} from "./languageRegistry";

export type CodeMobileDrawerTab = "files" | "search" | "outline" | "git" | "problems" | "debug";

function basename(pathValue: string): string {
  const slash = pathValue.lastIndexOf("/");
  return slash >= 0 ? pathValue.slice(slash + 1) : pathValue;
}

function dirname(pathValue: string): string {
  const slash = pathValue.lastIndexOf("/");
  return slash >= 0 ? pathValue.slice(0, slash) : "";
}

/**
 * Tracks the on-screen virtual keyboard inset relative to the Code container's
 * actual bounding rect (avoiding double-padding `pb-safe`) and whether focus
 * currently lives inside the Code pane (so Android Chrome with
 * `interactive-widget=resizes-content` still knows when the keyboard is active).
 */
export function useMobileCodeViewportState(
  enabled: boolean,
  containerRef: React.RefObject<HTMLDivElement | null>,
): { readonly keyboardInset: number; readonly hasTouchKeyboardFocus: boolean } {
  const [state, setState] = useState({ keyboardInset: 0, hasTouchKeyboardFocus: false });

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setState({ keyboardInset: 0, hasTouchKeyboardFocus: false });
      return;
    }
    const vv = window.visualViewport ?? null;
    const isTouch = window.matchMedia("(pointer: coarse)").matches;
    let frame: number | null = null;

    const sync = () => {
      const container = containerRef.current;
      const activeEl = document.activeElement;
      const hasFocusWithin = Boolean(
        container &&
        activeEl &&
        activeEl !== document.body &&
        container.contains(activeEl) &&
        (activeEl instanceof HTMLInputElement ||
          activeEl instanceof HTMLTextAreaElement ||
          activeEl instanceof HTMLSelectElement ||
          (activeEl instanceof HTMLElement && activeEl.isContentEditable)),
      );
      const hasTouchKeyboardFocus = isTouch && hasFocusWithin;
      let keyboardInset = 0;
      if (container && vv) {
        const rect = container.getBoundingClientRect();
        keyboardInset = computeMobileKeyboardInset({
          paneTop: rect.top,
          paneBottom: rect.bottom,
          visualViewportHeight: vv.height,
          visualViewportOffsetTop: vv.offsetTop,
          visualViewportScale: vv.scale,
          hasFocusWithin,
          isTouch,
        });
      }
      setState((prev) =>
        prev.keyboardInset === keyboardInset && prev.hasTouchKeyboardFocus === hasTouchKeyboardFocus
          ? prev
          : { keyboardInset, hasTouchKeyboardFocus },
      );
    };

    const scheduleSync = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        sync();
      });
    };

    sync();
    vv?.addEventListener("resize", scheduleSync);
    vv?.addEventListener("scroll", scheduleSync);
    window.addEventListener("resize", scheduleSync);
    document.addEventListener("focusin", scheduleSync);
    document.addEventListener("focusout", scheduleSync);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      vv?.removeEventListener("resize", scheduleSync);
      vv?.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("resize", scheduleSync);
      document.removeEventListener("focusin", scheduleSync);
      document.removeEventListener("focusout", scheduleSync);
    };
  }, [containerRef, enabled]);

  return state;
}

export function CodeMobileHeader({
  activeTabPath,
  openTabsCount,
  hasAnyDirtyTab,
  activeSaveStatus,
  theme,
  wordWrap,
  blameEnabled,
  isExternalRoot,
  errorCount,
  warningCount,
  activeLanguageSpec,
  languageOverride,
  onOpenDrawer,
  onOpenQuickOpen,
  onOpenGoToLine,
  onOpenGoToSymbol,
  onOpenFind,
  onSaveNow,
  onRetrySave,
  onReferenceInChat,
  onToggleWordWrap,
  onToggleBlame,
  onSelectLanguage,
  onCloseCurrentTab,
  onCloseOtherTabs,
  onOpenExternalFolder,
  onResetExternalFolder,
}: {
  readonly activeTabPath: string | null;
  readonly openTabsCount: number;
  readonly hasAnyDirtyTab: boolean;
  readonly activeSaveStatus: FileSaveStatus;
  readonly theme: "light" | "dark";
  readonly wordWrap: boolean;
  readonly blameEnabled: boolean;
  readonly isExternalRoot: boolean;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly activeLanguageSpec: CodeLanguageSpec;
  readonly languageOverride: CodeLanguageId | undefined;
  readonly onOpenDrawer: (tab: CodeMobileDrawerTab) => void;
  readonly onOpenQuickOpen: () => void;
  readonly onOpenGoToLine: () => void;
  readonly onOpenGoToSymbol: () => void;
  readonly onOpenFind: () => void;
  readonly onSaveNow: () => void;
  readonly onRetrySave: () => void;
  readonly onReferenceInChat: () => void;
  readonly onToggleWordWrap: () => void;
  readonly onToggleBlame: () => void;
  readonly onSelectLanguage: (languageId: CodeLanguageId | null) => void;
  readonly onCloseCurrentTab: () => void;
  readonly onCloseOtherTabs: () => void;
  readonly onOpenExternalFolder: () => void;
  readonly onResetExternalFolder: () => void;
}) {
  const activeName = activeTabPath ? basename(activeTabPath) : "Code";
  const activeDir = activeTabPath ? dirname(activeTabPath) : "";
  const totalProblems = errorCount + warningCount;

  return (
    <div
      className="flex h-11 shrink-0 items-center gap-1 border-b border-border bg-card/50 px-1.5"
      data-code-mobile-header
    >
      <Button
        type="button"
        size="icon"
        variant="ghost"
        aria-label={
          isExternalRoot ? "Open external folder files and tools" : "Open files and tools"
        }
        onClick={() => onOpenDrawer("files")}
        className="relative size-9 shrink-0"
      >
        {isExternalRoot ? (
          <FolderOpen className="size-4.5 text-amber-700 dark:text-amber-400" />
        ) : (
          <FolderTree className="size-4.5" />
        )}
        {hasAnyDirtyTab ? (
          <span
            aria-hidden
            className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-amber-500"
          />
        ) : null}
      </Button>

      <button
        type="button"
        onClick={() => (activeTabPath ? onOpenDrawer("files") : onOpenQuickOpen())}
        aria-label={activeTabPath ? `Switch file (${activeName})` : "Open file"}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1 text-left active:bg-accent/70"
      >
        {activeTabPath ? (
          <PierreEntryIcon
            pathValue={activeTabPath}
            kind="file"
            theme={theme}
            className="size-4 shrink-0"
          />
        ) : (
          <Code2 className="size-4 shrink-0 text-gold-500" />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[13px] font-semibold leading-tight text-foreground">
              {activeName}
            </span>
            {isExternalRoot ? (
              <span className="shrink-0 rounded bg-amber-500/15 px-1 py-0.5 text-[9.5px] font-semibold text-amber-700 dark:text-amber-300">
                External
              </span>
            ) : null}
            {activeSaveStatus.kind === "dirty" ? (
              <span className="size-1.5 shrink-0 rounded-full bg-amber-500" />
            ) : null}
            {openTabsCount > 1 ? (
              <span className="shrink-0 rounded-full bg-muted px-1.5 font-mono text-[10px] text-muted-foreground">
                {openTabsCount}
              </span>
            ) : null}
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
          </div>
          {activeDir ? (
            <div className="truncate font-mono text-[10.5px] leading-tight text-muted-foreground">
              {activeDir}
            </div>
          ) : null}
        </div>
      </button>

      <div className="flex shrink-0 items-center gap-0.5">
        {activeSaveStatus.kind === "dirty" ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={onSaveNow}
            className="h-8 gap-1 px-2.5 text-xs font-medium text-amber-700 dark:text-amber-300"
          >
            <Save className="size-3.5" />
            Save
          </Button>
        ) : activeSaveStatus.kind === "saving" ? (
          <span
            className="inline-flex h-8 items-center gap-1 px-2 text-xs text-muted-foreground"
            aria-label="Saving file"
          >
            <LoaderCircle className="size-3.5 animate-spin" />
          </span>
        ) : activeSaveStatus.kind === "saved" ? (
          <span
            className="inline-flex h-8 items-center gap-1 px-1.5 text-xs text-emerald-600 dark:text-emerald-400"
            aria-label="File saved"
          >
            <Check className="size-3.5" />
          </span>
        ) : activeSaveStatus.kind === "error" ? (
          <Button
            type="button"
            size="sm"
            variant="destructive"
            onClick={onRetrySave}
            className="h-8 px-2 text-xs"
          >
            Retry
          </Button>
        ) : null}

        {activeTabPath ? (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Reference file in chat"
            onClick={onReferenceInChat}
            className="size-9"
          >
            <MessageSquarePlus className="size-4.5 text-gold-500" />
          </Button>
        ) : (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Quick open file"
            onClick={onOpenQuickOpen}
            className="size-9"
          >
            <Search className="size-4.5" />
          </Button>
        )}

        <Menu>
          <MenuTrigger
            aria-label="More code actions"
            className="inline-flex size-9 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <MoreHorizontal className="size-4.5" />
          </MenuTrigger>
          <MenuPopup align="end" side="bottom" sideOffset={6} className="min-w-52">
            <MenuItem onClick={onOpenQuickOpen}>
              <Search className="size-4" />
              Quick Open File
            </MenuItem>
            <MenuItem onClick={() => onOpenDrawer("search")}>
              <Search className="size-4" />
              Search in Workspace
            </MenuItem>
            <MenuItem onClick={onOpenExternalFolder}>
              <FolderOpen className="size-4" />
              Switch Folder…
            </MenuItem>
            {isExternalRoot ? (
              <MenuItem onClick={onResetExternalFolder}>
                <RotateCcw className="size-4" />
                Reset to Project Folder
              </MenuItem>
            ) : null}
            {activeTabPath ? (
              <>
                <MenuSeparator />
                <MenuItem onClick={onOpenFind}>
                  <Search className="size-4" />
                  Find & Replace in File
                </MenuItem>
                <MenuItem onClick={onOpenGoToLine}>
                  <Hash className="size-4" />
                  Go to Line
                </MenuItem>
                <MenuItem onClick={onOpenGoToSymbol}>
                  <ListTree className="size-4" />
                  Go to Symbol
                </MenuItem>
                <MenuSeparator />
                <MenuItem onClick={onToggleWordWrap}>
                  <WrapText className="size-4" />
                  <span className="flex-1">Word Wrap</span>
                  {wordWrap ? <Check className="size-3.5" /> : null}
                </MenuItem>
                <MenuItem onClick={onToggleBlame}>
                  <History className="size-4" />
                  <span className="flex-1">Inline Git Blame</span>
                  {blameEnabled ? <Check className="size-3.5" /> : null}
                </MenuItem>
                <MenuSub>
                  <MenuSubTrigger>
                    <Code2 className="size-4" />
                    Language ({activeLanguageSpec.label})
                  </MenuSubTrigger>
                  <MenuSubPopup className="max-h-72 overflow-y-auto">
                    <MenuItem onClick={() => onSelectLanguage(null)}>
                      <span className="flex-1">
                        Auto ({detectCodeLanguage(activeTabPath).label})
                      </span>
                      {languageOverride === undefined ? <Check className="size-3.5" /> : null}
                    </MenuItem>
                    {CODE_LANGUAGES.map((lang) => (
                      <MenuItem key={lang.id} onClick={() => onSelectLanguage(lang.id)}>
                        <span className="flex-1">{lang.label}</span>
                        {languageOverride === lang.id ? <Check className="size-3.5" /> : null}
                      </MenuItem>
                    ))}
                  </MenuSubPopup>
                </MenuSub>
              </>
            ) : null}
            <MenuSeparator />
            <MenuItem onClick={() => onOpenDrawer("problems")}>
              <AlertCircle className="size-4" />
              <span className="flex-1">Problems</span>
              {totalProblems > 0 ? (
                <span className="rounded-full bg-muted px-1.5 font-mono text-[10.5px]">
                  {totalProblems}
                </span>
              ) : null}
            </MenuItem>
            <MenuItem onClick={() => onOpenDrawer("git")}>
              <History className="size-4" />
              Git History & Blame
            </MenuItem>
            <MenuItem onClick={() => onOpenDrawer("debug")}>
              <Bug className="size-4" />
              Run & Debug
            </MenuItem>
            {activeTabPath ? (
              <>
                <MenuSeparator />
                <MenuItem onClick={onCloseCurrentTab}>
                  <X className="size-4" />
                  Close File Tab
                </MenuItem>
                {openTabsCount > 1 ? (
                  <MenuItem onClick={onCloseOtherTabs}>
                    <X className="size-4" />
                    Close Other Tabs
                  </MenuItem>
                ) : null}
              </>
            ) : null}
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
}

export function CodeMobileAccessoryBar({
  editorApiRef,
  showDismissKeyboard,
}: {
  readonly editorApiRef: React.MutableRefObject<CodeEditorApi | null>;
  readonly showDismissKeyboard: boolean;
}) {
  const keepFocus = (event: React.MouseEvent | React.PointerEvent) => {
    event.preventDefault();
  };

  return (
    <div
      className="flex h-10 shrink-0 items-center gap-1 border-t border-border bg-card/85 px-1.5 backdrop-blur-sm select-none"
      data-code-mobile-accessory-bar
    >
      <div className="flex shrink-0 items-center gap-0.5 pr-1 border-r border-border/70">
        <button
          type="button"
          aria-label="Undo"
          onPointerDown={keepFocus}
          onMouseDown={keepFocus}
          onClick={() => editorApiRef.current?.undo()}
          className="inline-flex size-8 touch-manipulation items-center justify-center rounded-md text-foreground hover:bg-accent active:bg-accent"
        >
          <Undo2 className="size-4" />
        </button>
        <button
          type="button"
          aria-label="Redo"
          onPointerDown={keepFocus}
          onMouseDown={keepFocus}
          onClick={() => editorApiRef.current?.redo()}
          className="inline-flex size-8 touch-manipulation items-center justify-center rounded-md text-foreground hover:bg-accent active:bg-accent"
        >
          <Redo2 className="size-4" />
        </button>
        <button
          type="button"
          aria-label="Outdent line"
          onPointerDown={keepFocus}
          onMouseDown={keepFocus}
          onClick={() => editorApiRef.current?.indentLess()}
          className="inline-flex size-8 touch-manipulation items-center justify-center rounded-md text-foreground hover:bg-accent active:bg-accent"
        >
          <IndentDecrease className="size-4" />
        </button>
        <button
          type="button"
          aria-label="Indent line"
          onPointerDown={keepFocus}
          onMouseDown={keepFocus}
          onClick={() => editorApiRef.current?.indentMore()}
          className="inline-flex size-8 touch-manipulation items-center justify-center rounded-md text-foreground hover:bg-accent active:bg-accent"
        >
          <IndentIncrease className="size-4" />
        </button>
      </div>

      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {CODE_MOBILE_ACCESSORY_KEYS.map((key) => (
          <button
            key={key.label}
            type="button"
            aria-label={key.ariaLabel}
            onPointerDown={keepFocus}
            onMouseDown={keepFocus}
            onClick={() => editorApiRef.current?.insertText(key.insert)}
            className="inline-flex h-8 min-w-8 shrink-0 touch-manipulation items-center justify-center rounded-md border border-border/70 bg-background px-2 font-mono text-xs font-medium text-foreground active:bg-accent"
          >
            {key.label}
          </button>
        ))}
      </div>

      <div className="flex shrink-0 items-center gap-0.5 pl-1 border-l border-border/70">
        <button
          type="button"
          aria-label="Find in file"
          onPointerDown={keepFocus}
          onMouseDown={keepFocus}
          onClick={() => editorApiRef.current?.openFind()}
          className="inline-flex size-8 touch-manipulation items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent"
        >
          <Search className="size-4" />
        </button>
        {showDismissKeyboard ? (
          <button
            type="button"
            aria-label="Dismiss keyboard"
            onPointerDown={keepFocus}
            onMouseDown={keepFocus}
            onClick={() => editorApiRef.current?.blur()}
            className="inline-flex size-8 touch-manipulation items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent"
          >
            <Keyboard className="size-4" />
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function CodeMobileStatusBar({
  workspaceName,
  isExternalRoot,
  vcsBranch,
  errorCount,
  warningCount,
  cursorInfo,
  activeTabPath,
  activeLanguageLabel,
  onOpenExternalFolder,
  onOpenGit,
  onOpenProblems,
  onOpenGoToLine,
}: {
  readonly workspaceName: string;
  readonly isExternalRoot: boolean;
  readonly vcsBranch: string | null;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly cursorInfo: CodeCursorInfo;
  readonly activeTabPath: string | null;
  readonly activeLanguageLabel: string;
  readonly onOpenExternalFolder: () => void;
  readonly onOpenGit: () => void;
  readonly onOpenProblems: () => void;
  readonly onOpenGoToLine: () => void;
}) {
  return (
    <div
      className="flex h-7 shrink-0 items-center justify-between gap-2 border-t border-border bg-card/50 px-2.5 text-[11px] text-muted-foreground select-none"
      data-code-mobile-status-bar
    >
      <div className="flex min-w-0 items-center gap-2">
        {isExternalRoot ? (
          <button
            type="button"
            onClick={onOpenExternalFolder}
            className="inline-flex min-w-0 items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-700 active:bg-amber-500/25 dark:text-amber-300"
          >
            <FolderOpen className="size-3 shrink-0" />
            <span className="max-w-24 truncate">{workspaceName}</span>
          </button>
        ) : null}
        {vcsBranch ? (
          <button
            type="button"
            onClick={onOpenGit}
            className="inline-flex min-w-0 items-center gap-1 active:text-foreground"
          >
            <GitBranch className="size-3 shrink-0" />
            <span className="max-w-28 truncate">{vcsBranch}</span>
          </button>
        ) : null}
        <button
          type="button"
          onClick={onOpenProblems}
          className="inline-flex shrink-0 items-center gap-1 active:text-foreground"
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
      </div>

      {activeTabPath ? (
        <div className="flex shrink-0 items-center gap-2.5">
          <button
            type="button"
            onClick={onOpenGoToLine}
            className="font-mono active:text-foreground"
          >
            L{cursorInfo.line}:{cursorInfo.column}
          </button>
          <span className="max-w-24 truncate font-mono text-[10.5px] opacity-85">
            {activeLanguageLabel}
          </span>
        </div>
      ) : null}
    </div>
  );
}

export function CodeMobileEmptyState({
  cwd,
  projectName,
  isExternalRoot,
  theme,
  vcsStatus,
  onOpenQuickOpen,
  onOpenExplorer,
  onOpenSearch,
  onOpenExternalFolder,
  onResetExternalFolder,
  onOpenFile,
}: {
  readonly cwd: string;
  readonly projectName: string;
  readonly isExternalRoot: boolean;
  readonly theme: "light" | "dark";
  readonly vcsStatus: VcsStatusResult | null;
  readonly onOpenQuickOpen: () => void;
  readonly onOpenExplorer: () => void;
  readonly onOpenSearch: () => void;
  readonly onOpenExternalFolder: () => void;
  readonly onResetExternalFolder: () => void;
  readonly onOpenFile: (path: string) => void;
}) {
  const modifiedFiles = vcsStatus?.workingTree.files ?? [];

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4" data-code-mobile-empty>
      <div
        className={cn(
          "flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-xs",
          isExternalRoot ? "border-amber-500/35 bg-amber-500/10" : "border-border bg-card/50",
        )}
      >
        <button
          type="button"
          onClick={onOpenExternalFolder}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <FolderOpen
            className={cn(
              "size-4 shrink-0",
              isExternalRoot ? "text-amber-700 dark:text-amber-400" : "text-gold-500",
            )}
          />
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium text-foreground">
              {isExternalRoot ? `External: ${projectName}` : projectName}
            </div>
            <div className="truncate font-mono text-[10.5px] text-muted-foreground">{cwd}</div>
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

      <button
        type="button"
        onClick={onOpenQuickOpen}
        className="flex h-11 w-full items-center gap-2.5 rounded-xl border border-border bg-card px-3.5 text-left text-sm text-muted-foreground active:bg-accent"
      >
        <Search className="size-4 shrink-0" />
        <span>Find and open any file…</span>
      </button>

      <div className="grid grid-cols-2 gap-2.5">
        <button
          type="button"
          onClick={onOpenExplorer}
          className="flex flex-col items-start gap-1.5 rounded-xl border border-border bg-card/60 p-3 text-left active:bg-accent"
        >
          <FolderTree className="size-5 text-gold-500" />
          <span className="text-sm font-medium text-foreground">Browse Files</span>
          <span className="text-[11px] text-muted-foreground">Workspace tree & tabs</span>
        </button>
        <button
          type="button"
          onClick={onOpenSearch}
          className="flex flex-col items-start gap-1.5 rounded-xl border border-border bg-card/60 p-3 text-left active:bg-accent"
        >
          <Search className="size-5 text-gold-500" />
          <span className="text-sm font-medium text-foreground">Search Code</span>
          <span className="text-[11px] text-muted-foreground">Text & regex in repo</span>
        </button>
      </div>

      {modifiedFiles.length > 0 ? (
        <div className="flex flex-col overflow-hidden rounded-xl border border-border bg-card/40">
          <div className="flex items-center justify-between border-b border-border/70 px-3 py-2 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
            <span>Modified in Workspace</span>
            <span className="font-mono">{modifiedFiles.length}</span>
          </div>
          <div className="divide-y divide-border/50">
            {modifiedFiles.slice(0, 12).map((file) => {
              const name = basename(file.path);
              const dir = dirname(file.path);
              return (
                <button
                  key={file.path}
                  type="button"
                  onClick={() => onOpenFile(file.path)}
                  className="flex min-h-12 w-full items-center gap-2.5 px-3 py-2 text-left active:bg-accent"
                >
                  <PierreEntryIcon
                    pathValue={file.path}
                    kind="file"
                    theme={theme}
                    className="size-4 shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-foreground">{name}</div>
                    {dir ? (
                      <div className="truncate font-mono text-[11px] text-muted-foreground">
                        {dir}
                      </div>
                    ) : null}
                  </div>
                  <span className="shrink-0 font-mono text-[11px] text-amber-700 dark:text-amber-400">
                    {file.insertions > 0 && file.deletions === 0 ? "A" : "M"}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground">
          Open a file above to read, edit, or highlight code to send straight to chat.
        </div>
      )}
    </div>
  );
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
      className="absolute inset-x-0 top-0 z-30 flex flex-col overflow-hidden bg-background"
      style={{ bottom: keyboardInset > 0 ? `${keyboardInset}px` : "0px" }}
      data-code-mobile-drawer={openTab}
    >
      {/* Top tab strip + close */}
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border bg-card/50 px-2">
        <div
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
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
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onSelectDrawerTab(tab.id)}
                className={cn(
                  "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2.5 text-xs font-medium transition-colors",
                  active
                    ? "bg-[var(--gold-tint)] text-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
              >
                <span>{tab.label}</span>
                {badge !== null ? (
                  <span className="rounded-full bg-muted px-1.5 font-mono text-[10px]">
                    {badge > 99 ? "99+" : badge}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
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

      {/* Drawer body */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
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
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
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
                  <div className="truncate font-mono text-[10.5px] text-muted-foreground">
                    {cwd}
                  </div>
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
                <div className="mb-1.5 text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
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
                          className="flex max-w-40 items-center gap-1.5 text-left"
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
                          className="inline-flex size-6 items-center justify-center rounded-md hover:bg-foreground/10"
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
                <div className="mb-1 flex items-center gap-1.5 px-1 text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
                  <GitBranch className="size-3" />
                  <span>Modified ({changedFiles.length})</span>
                </div>
                {changedFiles.slice(0, 20).map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => handleOpenAndClose(file.path)}
                    className={cn(
                      "flex min-h-9 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs active:bg-accent",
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
                    <span className="shrink-0 font-mono text-[10.5px] text-amber-700 dark:text-amber-400">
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
                      className="flex min-w-0 flex-1 flex-col gap-1 text-left"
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
                      <span className="pl-5 font-mono text-[11px] text-muted-foreground">
                        {basename(diag.filePath)}:{diag.line}:{diag.column}
                      </span>
                    </button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="h-8 shrink-0 gap-1 px-2 text-xs"
                      onClick={() => {
                        onAskChatToFixDiagnostic(diag);
                        onClose();
                      }}
                    >
                      <Sparkles className="size-3.5 text-gold-500" />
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
