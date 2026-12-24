import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, VcsStatusResult } from "@t3tools/contracts";
import {
  Bug,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FolderOpen,
  FolderTree,
  GitBranch,
  History,
  ListTree,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon";
import FileBrowserPanel from "~/components/files/FileBrowserPanel";
import { Button } from "~/components/ui/button";
import { handleRovingTabListKeyDown } from "~/components/ui/rovingTablist";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { SECTION_LABEL_CLASS } from "~/lib/typeScale";
import { useProjectContentSearch } from "~/state/queries";

import type { CodeSidebarView } from "./codeIdeStore";
import type { CodeDocumentSymbol } from "./codeSymbols";

export interface CodeIdeSidebarProps {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectName: string;
  readonly isExternalRoot?: boolean;
  readonly threadRef: ScopedThreadRef;
  readonly theme: "light" | "dark";
  readonly openTabs: ReadonlyArray<string>;
  readonly activeTabPath: string | null;
  readonly dirtyPaths: ReadonlySet<string>;
  readonly sidebarOpen: boolean;
  readonly sidebarView: CodeSidebarView;
  readonly sidebarWidth: number;
  readonly symbols: ReadonlyArray<CodeDocumentSymbol>;
  readonly vcsStatus: VcsStatusResult | null;
  readonly gitHistorySlot?: ReactNode;
  readonly debugSlot?: ReactNode;
  readonly breakpointCount?: number;
  readonly problemCount?: number;
  readonly onSelectSidebarView?: (view: CodeSidebarView) => void;
  readonly onToggleSidebarView: (view: CodeSidebarView) => void;
  readonly onSidebarWidthChange: (width: number) => void;
  readonly onOpenFile: (relativePath: string, reveal?: { line?: number; column?: number }) => void;
  readonly onCloseTab: (relativePath: string) => void;
  readonly onOpenExternalFolder?: () => void;
  readonly onResetExternalFolder?: () => void;
  readonly onBeforeRenamePath?: (relativePath: string) => Promise<boolean>;
  readonly onAfterCreatePath?: (relativePath: string) => void;
  readonly onAfterRenamePaths?: (fromRelativePath: string, toRelativePath: string) => void;
  readonly onAfterDeletePath?: (relativePath: string) => void;
}

const ACTIVITY_ITEMS: ReadonlyArray<{
  readonly id: CodeSidebarView;
  readonly label: string;
  readonly icon: typeof FolderTree;
}> = [
  { id: "explorer", label: "Explorer", icon: FolderTree },
  { id: "search", label: "Search in Files", icon: Search },
  { id: "git", label: "Git & Revision History", icon: History },
  { id: "outline", label: "Outline", icon: ListTree },
  { id: "debug", label: "Run & Debug", icon: Bug },
];

function basename(pathValue: string): string {
  const slash = pathValue.lastIndexOf("/");
  return slash >= 0 ? pathValue.slice(slash + 1) : pathValue;
}

export function WorkspaceSearchPane({
  environmentId,
  cwd,
  theme,
  compactMobile = false,
  onOpenFile,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly theme: "light" | "dark";
  readonly compactMobile?: boolean;
  readonly onOpenFile: (relativePath: string, reveal?: { line?: number; column?: number }) => void;
}) {
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [collapsedFiles, setCollapsedFiles] = useState<ReadonlySet<string>>(() => new Set());

  const search = useProjectContentSearch({
    environmentId,
    cwd,
    query,
    caseSensitive,
    wholeWord,
    useRegex,
  });

  const groupedMatches = useMemo(() => {
    const groups = new Map<string, Array<(typeof search.matches)[number]>>();
    for (const match of search.matches) {
      const list = groups.get(match.path);
      if (list) list.push(match);
      else groups.set(match.path, [match]);
    }
    return Array.from(groups.entries());
  }, [search.matches]);

  const toggleGroup = (path: string) => {
    setCollapsedFiles((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-code-search-pane>
      <div
        className={cn(
          "flex flex-col border-b border-border",
          compactMobile ? "gap-2 p-3" : "gap-1.5 p-2",
        )}
      >
        <div
          className={cn(
            "flex items-center gap-1.5 rounded-md border border-border bg-card px-2.5 focus-within:border-primary/60",
            compactMobile ? "min-h-10" : "min-h-7",
          )}
        >
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search across workspace…"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-label="Search workspace contents"
            className={cn(
              "min-w-0 flex-1 rounded bg-transparent px-0.5 text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring",
              compactMobile ? "h-10 text-base" : "h-7 text-xs",
            )}
          />
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Match case"
            aria-pressed={caseSensitive}
            onClick={() => setCaseSensitive((v) => !v)}
            className={cn(
              "inline-flex items-center justify-center rounded font-mono transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              compactMobile
                ? "min-h-8 min-w-8 px-2.5 py-1 text-xs"
                : "min-h-6 min-w-6 px-1.5 py-0.5 text-micro",
              caseSensitive
                ? "bg-[var(--gold-tint)] text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
            title="Match Case"
          >
            Aa
          </button>
          <button
            type="button"
            aria-label="Match whole word"
            aria-pressed={wholeWord}
            onClick={() => setWholeWord((v) => !v)}
            className={cn(
              "inline-flex items-center justify-center rounded font-mono transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              compactMobile
                ? "min-h-8 min-w-8 px-2.5 py-1 text-xs"
                : "min-h-6 min-w-6 px-1.5 py-0.5 text-micro",
              wholeWord
                ? "bg-[var(--gold-tint)] text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
            title="Match Whole Word"
          >
            \b
          </button>
          <button
            type="button"
            aria-label="Use regular expression"
            aria-pressed={useRegex}
            onClick={() => setUseRegex((v) => !v)}
            className={cn(
              "inline-flex items-center justify-center rounded font-mono transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              compactMobile
                ? "min-h-8 min-w-8 px-2.5 py-1 text-xs"
                : "min-h-6 min-w-6 px-1.5 py-0.5 text-micro",
              useRegex
                ? "bg-[var(--gold-tint)] text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
            title="Use Regular Expression"
          >
            .*
          </button>
          {search.hasQuery ? (
            <span className="ml-auto text-caption text-muted-foreground">
              {search.isPending
                ? "Searching…"
                : `${search.matches.length}${search.truncated ? "+" : ""} results`}
            </span>
          ) : null}
        </div>
        {search.invalidRegex ? (
          <div className="text-caption text-amber-700 dark:text-amber-400">
            Invalid regex; showing literal matches.
          </div>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {!search.hasQuery ? (
          <div className="px-3 py-6 text-center text-xs text-muted-foreground">
            Type to search text across all files in this workspace.
          </div>
        ) : search.error ? (
          <div className="px-3 py-4 text-xs text-destructive">{search.error}</div>
        ) : !search.isPending && groupedMatches.length === 0 ? (
          <div className="px-3 py-6 text-center text-xs text-muted-foreground">
            No matches found.
          </div>
        ) : (
          groupedMatches.map(([filePath, fileMatches]) => {
            const collapsed = collapsedFiles.has(filePath);
            return (
              <div key={filePath} className="mb-1">
                <button
                  type="button"
                  aria-expanded={!collapsed}
                  onClick={() => toggleGroup(filePath)}
                  className={cn(
                    "flex w-full items-center gap-1.5 px-2.5 text-left hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    compactMobile ? "min-h-10 py-2 text-sm" : "min-h-6 py-1 text-xs",
                  )}
                >
                  {collapsed ? (
                    <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <PierreEntryIcon
                    pathValue={filePath}
                    kind="file"
                    theme={theme}
                    className="size-3.5 shrink-0"
                  />
                  <span className="truncate font-medium text-foreground">{basename(filePath)}</span>
                  <span className="ml-auto shrink-0 rounded-full bg-muted px-1.5 text-micro text-muted-foreground">
                    {fileMatches.length}
                  </span>
                </button>
                {!collapsed ? (
                  <div className={compactMobile ? "pl-3" : "pl-4"}>
                    {fileMatches.map((match) => {
                      const firstColumn = (match.matchRanges[0]?.start ?? 0) + 1;
                      return (
                        <button
                          key={`${match.path}:${match.lineNumber}:${firstColumn}`}
                          type="button"
                          onClick={() =>
                            onOpenFile(match.path, {
                              line: match.lineNumber,
                              column: firstColumn,
                            })
                          }
                          className={cn(
                            "flex w-full items-baseline gap-2 rounded px-2 text-left font-mono text-muted-foreground hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            compactMobile ? "min-h-10 py-2 text-xs" : "min-h-6 py-0.5 text-caption",
                          )}
                        >
                          <span className="w-8 shrink-0 text-right text-micro">
                            {match.lineNumber}
                          </span>
                          <span className="min-w-0 flex-1 truncate">
                            {match.lineContent.trim()}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

export function OutlinePane({
  activeTabPath,
  symbols,
  compactMobile = false,
  onJumpToLine,
}: {
  readonly activeTabPath: string | null;
  readonly symbols: ReadonlyArray<CodeDocumentSymbol>;
  readonly compactMobile?: boolean;
  readonly onJumpToLine: (line: number) => void;
}) {
  const [filter, setFilter] = useState("");
  const filtered = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return symbols;
    return symbols.filter((sym) => sym.name.toLowerCase().includes(needle));
  }, [filter, symbols]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-code-outline-pane>
      <div className={cn("border-b border-border", compactMobile ? "p-3" : "p-2")}>
        <input
          type="search"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder="Filter symbols…"
          aria-label="Filter symbols"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className={cn(
            "w-full rounded-md border border-border bg-card px-2.5 text-foreground outline-none focus:border-primary/60 focus-visible:ring-2 focus-visible:ring-ring",
            compactMobile ? "h-10 text-base" : "h-7 text-xs",
          )}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {!activeTabPath ? (
          <div className="px-3 py-6 text-center text-xs text-muted-foreground">
            Open a file to browse its symbols.
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-3 py-6 text-center text-xs text-muted-foreground">
            No symbols detected in {basename(activeTabPath)}.
          </div>
        ) : (
          filtered.map((sym) => (
            <button
              key={`${sym.kind}:${sym.name}:${sym.line}`}
              type="button"
              onClick={() => onJumpToLine(sym.line)}
              className={cn(
                "flex w-full items-center gap-2 px-3 text-left hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                compactMobile ? "min-h-11 py-2 text-sm" : "min-h-6 py-1 text-xs",
              )}
            >
              <span className="w-11 shrink-0 rounded bg-muted/80 px-1 py-0.5 text-center font-mono text-micro text-muted-foreground">
                {sym.kind.slice(0, 4)}
              </span>
              <span
                className={cn(
                  "min-w-0 flex-1 truncate font-mono text-foreground",
                  compactMobile ? "text-xs" : "text-caption",
                )}
              >
                {sym.name}
              </span>
              <span className="shrink-0 font-mono text-micro text-muted-foreground">
                {sym.line}
              </span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}

export function CodeIdeSidebar({
  environmentId,
  cwd,
  projectName,
  isExternalRoot = false,
  threadRef,
  theme,
  openTabs,
  activeTabPath,
  dirtyPaths,
  sidebarOpen,
  sidebarView,
  sidebarWidth,
  symbols,
  vcsStatus,
  gitHistorySlot,
  debugSlot,
  breakpointCount = 0,
  onSelectSidebarView,
  onToggleSidebarView,
  onSidebarWidthChange,
  onOpenFile,
  onCloseTab,
  onOpenExternalFolder,
  onResetExternalFolder,
  onBeforeRenamePath,
  onAfterCreatePath,
  onAfterRenamePaths,
  onAfterDeletePath,
}: CodeIdeSidebarProps) {
  const [openEditorsExpanded, setOpenEditorsExpanded] = useState(true);
  const [changedFilesExpanded, setChangedFilesExpanded] = useState(true);
  const [revealCounter, setRevealCounter] = useState(0);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => resizeCleanupRef.current?.(), []);

  const changedFiles = vcsStatus?.workingTree.files ?? [];

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    resizeCleanupRef.current?.();
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (moveEvent: PointerEvent) => {
      onSidebarWidthChange(startWidth + (moveEvent.clientX - startX));
    };
    const cleanup = () => {
      document.body.style.removeProperty("cursor");
      document.body.style.removeProperty("user-select");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      if (resizeCleanupRef.current === cleanup) {
        resizeCleanupRef.current = null;
      }
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  };

  return (
    <div className="flex min-h-0 shrink-0" data-code-ide-sidebar>
      {/* VS Code-style slim Activity Rail */}
      <div
        className="flex w-9 shrink-0 flex-col items-center gap-1 border-r border-border bg-card/40 py-1.5"
        role="tablist"
        aria-orientation="vertical"
        aria-label="Code IDE views"
      >
        {ACTIVITY_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = sidebarOpen && sidebarView === item.id;
          const badge =
            item.id === "git" && changedFiles.length > 0
              ? changedFiles.length
              : item.id === "debug" && breakpointCount > 0
                ? breakpointCount
                : null;
          return (
            <Tooltip key={item.id}>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    role="tab"
                    tabIndex={sidebarView === item.id ? 0 : -1}
                    aria-selected={active}
                    aria-label={item.label}
                    onKeyDown={(event) =>
                      handleRovingTabListKeyDown({
                        event,
                        tabs: ACTIVITY_ITEMS.map((entry) => entry.id),
                        currentTab: sidebarView,
                        orientation: "vertical",
                        onSelect: onSelectSidebarView ?? onToggleSidebarView,
                      })
                    }
                    onClick={() => onToggleSidebarView(item.id)}
                    className={cn(
                      "relative flex size-7 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      active
                        ? "bg-[var(--gold-tint)] text-foreground"
                        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                    )}
                  >
                    {active ? (
                      <span
                        aria-hidden
                        className="absolute inset-y-1 -left-1 w-0.5 rounded-r bg-[var(--gold-500)]"
                      />
                    ) : null}
                    <Icon className="size-4" />
                    {badge !== null ? (
                      <span className="absolute -right-0.5 -bottom-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 font-mono text-micro font-semibold text-primary-foreground">
                        {badge > 99 ? "99" : badge}
                      </span>
                    ) : null}
                  </button>
                }
              />
              <TooltipPopup side="right">{item.label}</TooltipPopup>
            </Tooltip>
          );
        })}
      </div>

      {/* Collapsible & resizable sidebar pane */}
      {sidebarOpen ? (
        <div
          className="relative flex min-h-0 shrink-0 flex-col border-r border-border bg-background"
          style={{ width: `${sidebarWidth}px` }}
        >
          <div
            className={cn(
              SECTION_LABEL_CLASS,
              "flex h-8 shrink-0 items-center justify-between border-b border-border px-2.5 text-muted-foreground",
            )}
          >
            <span className="truncate">
              {ACTIVITY_ITEMS.find((item) => item.id === sidebarView)?.label}
            </span>
            <div className="flex shrink-0 items-center gap-0.5">
              {sidebarView === "explorer" && onOpenExternalFolder ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-xs"
                        variant={isExternalRoot ? "secondary" : "ghost"}
                        aria-label="Choose external folder for this thread"
                        onClick={onOpenExternalFolder}
                      />
                    }
                  >
                    <FolderOpen className="size-3.5" />
                  </TooltipTrigger>
                  <TooltipPopup>Open external folder for this thread…</TooltipPopup>
                </Tooltip>
              ) : null}
              {sidebarView === "explorer" && activeTabPath ? (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  title="Reveal active file in explorer"
                  aria-label="Reveal active file in explorer"
                  onClick={() => setRevealCounter((c) => c + 1)}
                >
                  <FileCode2 className="size-3.5" />
                </Button>
              ) : null}
            </div>
          </div>

          {sidebarView === "explorer" ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {isExternalRoot ? (
                <div
                  className="flex shrink-0 items-center gap-1.5 border-b border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-caption"
                  title={cwd}
                  data-code-external-root-banner
                >
                  <FolderOpen className="size-3.5 shrink-0 text-amber-700 dark:text-amber-400" />
                  <button
                    type="button"
                    onClick={onOpenExternalFolder}
                    className="min-w-0 flex-1 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <div className="truncate font-medium text-foreground">{projectName}</div>
                    <div className="truncate font-mono text-micro text-muted-foreground">{cwd}</div>
                  </button>
                  {onResetExternalFolder ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            aria-label="Reset to project folder"
                            onClick={onResetExternalFolder}
                          />
                        }
                      >
                        <RotateCcw className="size-3" />
                      </TooltipTrigger>
                      <TooltipPopup>Reset to project folder</TooltipPopup>
                    </Tooltip>
                  ) : null}
                </div>
              ) : null}
              {openTabs.length > 0 ? (
                <div className="shrink-0 border-b border-border">
                  <button
                    type="button"
                    aria-expanded={openEditorsExpanded}
                    onClick={() => setOpenEditorsExpanded((v) => !v)}
                    className={cn(
                      SECTION_LABEL_CLASS,
                      "flex min-h-6 w-full items-center gap-1 px-2 py-1 text-muted-foreground hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    )}
                  >
                    {openEditorsExpanded ? (
                      <ChevronDown className="size-3" />
                    ) : (
                      <ChevronRight className="size-3" />
                    )}
                    <span>Open Editors</span>
                    <span className="ml-auto font-mono text-micro">{openTabs.length}</span>
                  </button>
                  {openEditorsExpanded ? (
                    <div className="max-h-32 overflow-y-auto pb-1">
                      {openTabs.map((tabPath) => {
                        const isActive = tabPath === activeTabPath;
                        const isDirty = dirtyPaths.has(tabPath);
                        return (
                          <div
                            key={tabPath}
                            className={cn(
                              "group flex items-center gap-1.5 px-2.5 py-0.5 text-xs",
                              isActive
                                ? "bg-[var(--gold-tint)] text-foreground"
                                : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                            )}
                          >
                            <button
                              type="button"
                              onClick={() => onOpenFile(tabPath)}
                              className="flex min-h-6 min-w-0 flex-1 items-center gap-1.5 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <PierreEntryIcon
                                pathValue={tabPath}
                                kind="file"
                                theme={theme}
                                className="size-3.5 shrink-0"
                              />
                              <span className="truncate">{basename(tabPath)}</span>
                            </button>
                            <button
                              type="button"
                              aria-label={`Close ${basename(tabPath)}`}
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
                                <X
                                  className="size-3 opacity-60 group-hover:opacity-100"
                                  aria-hidden
                                />
                              )}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {changedFiles.length > 0 ? (
                <div className="shrink-0 border-b border-border">
                  <button
                    type="button"
                    aria-expanded={changedFilesExpanded}
                    onClick={() => setChangedFilesExpanded((v) => !v)}
                    className={cn(
                      SECTION_LABEL_CLASS,
                      "flex min-h-6 w-full items-center gap-1 px-2 py-1 text-muted-foreground hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    )}
                  >
                    {changedFilesExpanded ? (
                      <ChevronDown className="size-3" />
                    ) : (
                      <ChevronRight className="size-3" />
                    )}
                    <GitBranch className="size-3" />
                    <span>Changed</span>
                    <span className="ml-auto font-mono text-micro">{changedFiles.length}</span>
                  </button>
                  {changedFilesExpanded ? (
                    <div className="max-h-32 overflow-y-auto pb-1">
                      {changedFiles.slice(0, 50).map((file) => (
                        <button
                          key={file.path}
                          type="button"
                          onClick={() => onOpenFile(file.path)}
                          className={cn(
                            "flex min-h-6 w-full items-center gap-1.5 px-2.5 py-0.5 text-left text-xs hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            file.path === activeTabPath
                              ? "bg-[var(--gold-tint)] text-foreground"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                          title={file.path}
                        >
                          <PierreEntryIcon
                            pathValue={file.path}
                            kind="file"
                            theme={theme}
                            className="size-3.5 shrink-0"
                          />
                          <span className="min-w-0 flex-1 truncate">{basename(file.path)}</span>
                          <span className="shrink-0 font-mono text-micro text-amber-800 dark:text-amber-400">
                            {file.insertions > 0 && file.deletions === 0 ? "A" : "M"}
                          </span>
                        </button>
                      ))}
                    </div>
                  ) : null}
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
                  selectedPathRevealId={revealCounter}
                  onOpenFile={(path) => onOpenFile(path)}
                  {...(onBeforeRenamePath ? { onBeforeRenamePath } : {})}
                  {...(onAfterCreatePath ? { onAfterCreatePath } : {})}
                  {...(onAfterRenamePaths ? { onAfterRenamePaths } : {})}
                  {...(onAfterDeletePath ? { onAfterDeletePath } : {})}
                />
              </div>
            </div>
          ) : sidebarView === "search" ? (
            <WorkspaceSearchPane
              environmentId={environmentId}
              cwd={cwd}
              theme={theme}
              onOpenFile={onOpenFile}
            />
          ) : sidebarView === "outline" ? (
            <OutlinePane
              activeTabPath={activeTabPath}
              symbols={symbols}
              onJumpToLine={(line) => {
                if (activeTabPath) onOpenFile(activeTabPath, { line });
              }}
            />
          ) : sidebarView === "git" ? (
            (gitHistorySlot ?? (
              <div className="p-3 text-xs text-muted-foreground">
                Git author blame & revision history load here.
              </div>
            ))
          ) : (
            (debugSlot ?? (
              <div className="p-3 text-xs text-muted-foreground">
                Run & Debug controls and breakpoints load here.
              </div>
            ))
          )}

          {/* Resize drag handle */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize code sidebar"
            onPointerDown={startResize}
            className="absolute inset-y-0 -right-1.5 z-20 w-1.5 cursor-col-resize hover:bg-primary/20"
          />
        </div>
      ) : null}
    </div>
  );
}
