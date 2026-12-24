import type { CodeGitCommitEntry, EnvironmentId } from "@t3tools/contracts";
import {
  Copy,
  GitCommitHorizontal,
  History,
  LoaderCircle,
  MessageSquarePlus,
  RotateCcw,
  X,
} from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { codeIdeRpc } from "~/state/code";
import { useEnvironmentQuery } from "~/state/query";

import type { CodeBlameDisplayMode } from "./codeIdeStore";

export function formatRelativeGitTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const deltaSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (deltaSec < 60) return "just now";
  const mins = Math.floor(deltaSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  const years = Math.floor(days / 365);
  return `${years}y ago`;
}

export interface CodeGitHistorySidebarProps {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly activeTabPath: string | null;
  readonly selectedCommitHash: string | null;
  readonly blameEnabled: boolean;
  readonly blameDisplayMode: CodeBlameDisplayMode;
  readonly compactMobile?: boolean;
  readonly onToggleBlame: () => void;
  readonly onSetBlameMode: (mode: CodeBlameDisplayMode) => void;
  readonly onSelectCommit: (commit: CodeGitCommitEntry) => void;
}

export function CodeGitHistorySidebar({
  environmentId,
  cwd,
  activeTabPath,
  selectedCommitHash,
  blameEnabled,
  blameDisplayMode,
  compactMobile = false,
  onToggleBlame,
  onSetBlameMode,
  onSelectCommit,
}: CodeGitHistorySidebarProps) {
  const [scope, setScope] = useState<"file" | "repo">("file");
  const effectivePath = scope === "file" && activeTabPath ? activeTabPath : undefined;

  const historyQuery = useEnvironmentQuery(
    codeIdeRpc.gitFileHistory({
      environmentId,
      input: {
        cwd,
        ...(effectivePath ? { relativePath: effectivePath } : {}),
        limit: 50,
      },
    }),
  );

  const commits = historyQuery.data?.commits ?? [];

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-code-git-history-sidebar>
      {/* Blame mode & Scope controls */}
      <div className="flex shrink-0 flex-col gap-2 border-b border-border p-2.5">
        <div className="flex items-center justify-between gap-1 text-caption">
          <span className="font-medium text-muted-foreground">Git Blame</span>
          <div className="flex items-center gap-0.5 rounded-md border border-border p-0.5">
            <button
              type="button"
              aria-pressed={blameEnabled && (compactMobile || blameDisplayMode === "inline")}
              onClick={() => onSetBlameMode("inline")}
              className={cn(
                "inline-flex min-h-6 min-w-6 items-center justify-center rounded px-1.5 py-0.5 text-[10.5px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                blameEnabled && (compactMobile || blameDisplayMode === "inline")
                  ? "bg-[var(--gold-tint)] text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Inline
            </button>
            {!compactMobile ? (
              <button
                type="button"
                aria-pressed={blameEnabled && blameDisplayMode === "gutter"}
                onClick={() => onSetBlameMode("gutter")}
                className={cn(
                  "inline-flex min-h-6 min-w-6 items-center justify-center rounded px-1.5 py-0.5 text-[10.5px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  blameEnabled && blameDisplayMode === "gutter"
                    ? "bg-[var(--gold-tint)] text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Gutter
              </button>
            ) : null}
            <button
              type="button"
              aria-pressed={!blameEnabled}
              onClick={() => {
                if (blameEnabled) onToggleBlame();
              }}
              className={cn(
                "inline-flex min-h-6 min-w-6 items-center justify-center rounded px-1.5 py-0.5 text-[10.5px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                !blameEnabled
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Off
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1 text-caption">
          <button
            type="button"
            disabled={!activeTabPath}
            aria-pressed={scope === "file" && Boolean(activeTabPath)}
            onClick={() => setScope("file")}
            className={cn(
              "inline-flex min-h-6 flex-1 items-center justify-center rounded px-2 py-1 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40",
              scope === "file" && activeTabPath
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent/50",
            )}
          >
            Active File
          </button>
          <button
            type="button"
            aria-pressed={scope === "repo" || !activeTabPath}
            onClick={() => setScope("repo")}
            className={cn(
              "inline-flex min-h-6 flex-1 items-center justify-center rounded px-2 py-1 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              scope === "repo" || !activeTabPath
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent/50",
            )}
          >
            Repository
          </button>
        </div>
      </div>

      {/* Commit timeline */}
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {historyQuery.isPending && commits.length === 0 ? (
          <div className="flex items-center justify-center py-8 text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" />
          </div>
        ) : historyQuery.data?.isRepo === false ? (
          <div className="px-3 py-6 text-center text-xs text-muted-foreground">
            This workspace is not a Git repository.
          </div>
        ) : commits.length === 0 ? (
          <div className="px-3 py-6 text-center text-xs text-muted-foreground">
            No revision history found yet.
          </div>
        ) : (
          commits.map((commit) => {
            const selected = commit.hash === selectedCommitHash;
            return (
              <button
                key={commit.hash}
                type="button"
                aria-pressed={selected}
                onClick={() => onSelectCommit(commit)}
                className={cn(
                  "flex w-full flex-col gap-1 border-b border-border/40 px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected ? "bg-[var(--gold-tint)]" : "hover:bg-accent/50",
                )}
              >
                <div className="flex items-start gap-1.5">
                  <GitCommitHorizontal className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                  <span className="line-clamp-2 text-xs font-medium leading-snug text-foreground">
                    {commit.subject || "(no message)"}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 pl-5 text-[10.5px] text-muted-foreground">
                  <span className="truncate font-medium text-foreground/80">
                    {commit.authorName}
                  </span>
                  <span>·</span>
                  <span className="shrink-0">{formatRelativeGitTime(commit.authoredAtIso)}</span>
                  <span className="ml-auto shrink-0 font-mono text-micro">{commit.shortHash}</span>
                </div>
                {commit.additions > 0 || commit.deletions > 0 ? (
                  <div className="flex items-center gap-1.5 pl-5 font-mono text-micro">
                    {commit.additions > 0 ? (
                      <span className="text-emerald-700 dark:text-emerald-400">
                        +{commit.additions}
                      </span>
                    ) : null}
                    {commit.deletions > 0 ? (
                      <span className="text-red-700 dark:text-red-400">-{commit.deletions}</span>
                    ) : null}
                  </div>
                ) : null}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

export function CodeRevisionDiffViewer({
  environmentId,
  cwd,
  relativePath,
  commitHash,
  canRestore = true,
  compactMobile = false,
  onClose,
  onRestoreRevision,
  onReferenceRevisionInChat,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly commitHash: string;
  readonly canRestore?: boolean;
  readonly compactMobile?: boolean;
  readonly onClose: () => void;
  readonly onRestoreRevision: (contents: string, shortHash: string) => void;
  readonly onReferenceRevisionInChat: (info: {
    readonly shortHash: string;
    readonly authorName: string;
    readonly subject: string;
    readonly diff: string;
  }) => void;
}) {
  const [compareWorkingTree, setCompareWorkingTree] = useState(false);
  const [viewMode, setViewMode] = useState<"diff" | "file">("diff");

  const revisionQuery = useEnvironmentQuery(
    codeIdeRpc.gitRevisionDiff({
      environmentId,
      input: {
        cwd,
        relativePath,
        commitHash,
        compareWithWorkingTree: compareWorkingTree,
      },
    }),
  );

  const data = revisionQuery.data;

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      data-code-revision-viewer
    >
      <div
        className={cn(
          "flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/50 text-xs",
          compactMobile ? "px-2.5 py-2" : "px-3 py-2",
        )}
      >
        <div
          className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden"
          title={
            data
              ? `${data.shortHash} — ${data.subject} (by ${data.authorName} · ${formatRelativeGitTime(data.authoredAtIso)})`
              : commitHash
          }
        >
          <History className="size-3.5 shrink-0 text-gold-600 dark:text-gold-400" />
          <span className="shrink-0 font-mono font-semibold text-foreground">
            {data?.shortHash ?? commitHash.slice(0, 8)}
          </span>
          {data ? (
            <>
              <span className="min-w-0 truncate font-medium text-foreground">{data.subject}</span>
              {!compactMobile ? (
                <span className="hidden shrink-0 truncate text-muted-foreground 2xl:inline">
                  by {data.authorName} · {formatRelativeGitTime(data.authoredAtIso)}
                </span>
              ) : null}
            </>
          ) : null}
        </div>
        <div
          className={cn(
            "flex items-center gap-1",
            compactMobile ? "w-full flex-wrap justify-between" : "shrink-0",
          )}
        >
          <div className="flex items-center gap-0.5 rounded-md border border-border p-0.5 text-caption">
            <button
              type="button"
              aria-pressed={viewMode === "diff" && !compareWorkingTree}
              onClick={() => {
                setViewMode("diff");
                setCompareWorkingTree(false);
              }}
              className={cn(
                "inline-flex min-h-6 items-center justify-center rounded px-2 py-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-1.5",
                viewMode === "diff" && !compareWorkingTree
                  ? "bg-[var(--gold-tint)] text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {compactMobile ? "Patch" : "Commit Patch"}
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "diff" && compareWorkingTree}
              onClick={() => {
                setViewMode("diff");
                setCompareWorkingTree(true);
              }}
              className={cn(
                "inline-flex min-h-6 items-center justify-center rounded px-2 py-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-1.5",
                viewMode === "diff" && compareWorkingTree
                  ? "bg-[var(--gold-tint)] text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {compactMobile ? "vs Local" : "vs Working Tree"}
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "file"}
              onClick={() => setViewMode("file")}
              className={cn(
                "inline-flex min-h-6 items-center justify-center rounded px-2 py-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-1.5",
                viewMode === "file"
                  ? "bg-[var(--gold-tint)] text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {compactMobile ? "File" : "File at Commit"}
            </button>
          </div>

          <div className="flex items-center gap-1">
            {data ? (
              <>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  title="Copy commit SHA"
                  aria-label="Copy commit SHA"
                  onClick={() => {
                    void writeTextToClipboard(data.commitHash).then(() => {
                      toastManager.add({
                        type: "success",
                        title: "Copied commit hash",
                        description: data.shortHash,
                      });
                    });
                  }}
                >
                  <Copy className="size-3" />
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    onReferenceRevisionInChat({
                      shortHash: data.shortHash,
                      authorName: data.authorName,
                      subject: data.subject,
                      diff: data.unifiedDiff,
                    })
                  }
                >
                  <MessageSquarePlus className="mr-1 size-3.5 text-gold-600 dark:text-gold-400" />
                  Chat
                </Button>
                {data.fileAtRevision !== null && canRestore ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => onRestoreRevision(data.fileAtRevision!, data.shortHash)}
                  >
                    <RotateCcw className="mr-1 size-3" />
                    Restore
                  </Button>
                ) : null}
              </>
            ) : null}

            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="Back to live editor"
              onClick={onClose}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[12px] leading-relaxed">
        {revisionQuery.isPending && !data ? (
          <div className="flex h-full items-center justify-center text-muted-foreground">
            <LoaderCircle className="size-5 animate-spin" />
          </div>
        ) : revisionQuery.error ? (
          <div className="text-xs text-destructive">{revisionQuery.error}</div>
        ) : viewMode === "file" ? (
          data?.fileAtRevision !== null && data?.fileAtRevision !== undefined ? (
            <pre className="whitespace-pre text-foreground">{data.fileAtRevision}</pre>
          ) : (
            <div className="text-xs text-muted-foreground">
              File contents are not available for this revision.
            </div>
          )
        ) : !data?.unifiedDiff ? (
          <div className="text-xs text-muted-foreground">
            No diff changes for {relativePath} in this comparison.
          </div>
        ) : (
          <div className="flex flex-col">
            {data.unifiedDiff.split("\n").map((line, lineOffset) => {
              const lineNo = lineOffset + 1;
              const isAdd = line.startsWith("+") && !line.startsWith("+++");
              const isDel = line.startsWith("-") && !line.startsWith("---");
              const isHunk = line.startsWith("@@");
              const isHeader =
                line.startsWith("diff --git") ||
                line.startsWith("index ") ||
                line.startsWith("---") ||
                line.startsWith("+++");
              return (
                <div
                  key={`diff-line-${lineNo}`}
                  className={cn(
                    "whitespace-pre px-2",
                    isAdd && "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                    isDel && "bg-red-500/15 text-red-700 dark:text-red-300",
                    isHunk && "mt-1 bg-sky-500/12 text-sky-700 dark:text-sky-300",
                    isHeader && "text-muted-foreground",
                  )}
                >
                  {line || " "}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
