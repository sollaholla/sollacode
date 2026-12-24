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
  Undo2,
  WrapText,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";

import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon";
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
import { CODE_MOBILE_ACCESSORY_KEYS, computeMobileKeyboardInset } from "./codeLayoutMode";
import type { CodeMobileDrawerTab } from "./CodeMobileDrawerSheet";
import {
  CODE_LANGUAGES,
  type CodeLanguageId,
  type CodeLanguageSpec,
  detectCodeLanguage,
} from "./languageRegistry";

export { CodeMobileDrawerSheet, type CodeMobileDrawerTab } from "./CodeMobileDrawerSheet";
export { CodeMobileEmptyState } from "./CodeMobileEmptyState";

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
          <Code2 className="size-4 shrink-0 text-gold-600 dark:text-gold-400" />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-body font-semibold leading-tight text-foreground">
              {activeName}
            </span>
            {isExternalRoot ? (
              <span className="shrink-0 rounded bg-amber-500/15 px-1 py-0.5 text-micro font-semibold text-amber-800 dark:text-amber-300">
                External
              </span>
            ) : null}
            {activeSaveStatus.kind === "dirty" ? (
              <span className="size-1.5 shrink-0 rounded-full bg-amber-500" />
            ) : null}
            {openTabsCount > 1 ? (
              <span className="shrink-0 rounded-full bg-muted px-1.5 font-mono text-micro text-muted-foreground">
                {openTabsCount}
              </span>
            ) : null}
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
          </div>
          {activeDir ? (
            <div className="truncate font-mono text-micro leading-tight text-muted-foreground">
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
            className="h-8 gap-1 px-2.5 text-xs sm:text-xs font-medium text-amber-800 dark:text-amber-300"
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
            className="inline-flex h-8 items-center gap-1 px-1.5 text-xs text-emerald-700 dark:text-emerald-400"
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
            className="h-8 px-2 text-xs sm:text-xs"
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
            <MessageSquarePlus className="size-4.5 text-gold-600 dark:text-gold-400" />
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
            className="inline-flex size-9 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
                <span className="rounded-full bg-muted px-1.5 font-mono text-micro">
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

      <div className="relative min-w-0 flex-1">
        <div className="flex items-center gap-1 overflow-x-auto pr-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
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
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 w-5 bg-gradient-to-l from-card/95 to-transparent"
        />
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
      className="flex h-7 shrink-0 items-center justify-between gap-2 border-t border-border bg-card/50 px-2.5 text-caption text-muted-foreground select-none"
      data-code-mobile-status-bar
    >
      <div className="flex h-full min-w-0 items-center gap-1.5">
        {isExternalRoot ? (
          <button
            type="button"
            onClick={onOpenExternalFolder}
            aria-label={`External folder: ${workspaceName}`}
            className="inline-flex h-full min-h-6 min-w-0 items-center gap-1 rounded bg-amber-500/15 px-1.5 font-medium text-amber-800 active:bg-amber-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-amber-300"
          >
            <FolderOpen className="size-3 shrink-0" />
            <span className="max-w-24 truncate">{workspaceName}</span>
          </button>
        ) : null}
        {vcsBranch ? (
          <button
            type="button"
            onClick={onOpenGit}
            aria-label={`Open Git history (${vcsBranch})`}
            className="inline-flex h-full min-h-6 min-w-0 items-center gap-1 rounded px-1 active:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <GitBranch className="size-3 shrink-0" />
            <span className="max-w-28 truncate">{vcsBranch}</span>
          </button>
        ) : null}
        <button
          type="button"
          onClick={onOpenProblems}
          aria-label={`Problems: ${errorCount} errors, ${warningCount} warnings`}
          className="inline-flex h-full min-h-6 shrink-0 items-center gap-1 rounded px-1 active:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <AlertCircle className={cn("size-3", errorCount > 0 && "text-destructive")} />
          <span>{errorCount}</span>
          <AlertTriangle
            className={cn(
              "ml-0.5 size-3",
              warningCount > 0 && "text-amber-800 dark:text-amber-400",
            )}
          />
          <span>{warningCount}</span>
        </button>
      </div>

      {activeTabPath ? (
        <div className="flex h-full shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={onOpenGoToLine}
            aria-label={`Go to line ${cursorInfo.line}, column ${cursorInfo.column}`}
            className="inline-flex h-full min-h-6 items-center rounded px-1 font-mono active:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            L{cursorInfo.line}:{cursorInfo.column}
          </button>
          <span className="max-w-24 truncate font-mono text-micro">{activeLanguageLabel}</span>
        </div>
      ) : null}
    </div>
  );
}
