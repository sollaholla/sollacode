import type { VcsStatusResult } from "@t3tools/contracts";
import { FolderOpen, FolderTree, RotateCcw, Search } from "lucide-react";

import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { SECTION_LABEL_CLASS } from "~/lib/typeScale";

function basename(pathValue: string): string {
  const slash = pathValue.lastIndexOf("/");
  return slash >= 0 ? pathValue.slice(slash + 1) : pathValue;
}

function dirname(pathValue: string): string {
  const slash = pathValue.lastIndexOf("/");
  return slash >= 0 ? pathValue.slice(0, slash) : "";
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
              isExternalRoot
                ? "text-amber-800 dark:text-amber-400"
                : "text-gold-600 dark:text-gold-400",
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
          <FolderTree className="size-5 text-gold-600 dark:text-gold-400" />
          <span className="text-sm font-medium text-foreground">Browse Files</span>
          <span className="text-caption text-muted-foreground">Workspace tree & tabs</span>
        </button>
        <button
          type="button"
          onClick={onOpenSearch}
          className="flex flex-col items-start gap-1.5 rounded-xl border border-border bg-card/60 p-3 text-left active:bg-accent"
        >
          <Search className="size-5 text-gold-600 dark:text-gold-400" />
          <span className="text-sm font-medium text-foreground">Search Code</span>
          <span className="text-caption text-muted-foreground">Text & regex in repo</span>
        </button>
      </div>

      {modifiedFiles.length > 0 ? (
        <div className="flex flex-col overflow-hidden rounded-xl border border-border bg-card/40">
          <div
            className={cn(
              SECTION_LABEL_CLASS,
              "flex items-center justify-between border-b border-border/70 px-3 py-2 text-muted-foreground",
            )}
          >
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
                      <div className="truncate font-mono text-caption text-muted-foreground">
                        {dir}
                      </div>
                    ) : null}
                  </div>
                  <span className="shrink-0 font-mono text-caption text-amber-800 dark:text-amber-400">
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
