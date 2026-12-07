import type { FileDiffMetadata } from "@pierre/diffs/types";
import { SearchIcon, XIcon } from "lucide-react";
import { useMemo, useState } from "react";

import { cn } from "~/lib/utils";
import { getSingleFileDiffLineStat } from "./diffFind";

export interface DiffFileListRailItem {
  readonly fileKey: string;
  readonly filePath: string;
  readonly fileDiff: FileDiffMetadata;
  readonly collapsed: boolean;
}

interface DiffFileListRailProps {
  readonly files: ReadonlyArray<DiffFileListRailItem>;
  readonly activeFileKey: string | null;
  readonly onSelectFile: (fileKey: string) => void;
}

function splitFilePath(filePath: string): { readonly basename: string; readonly dir: string } {
  const normalized = filePath.replaceAll("\\", "/");
  const slashIndex = normalized.lastIndexOf("/");
  if (slashIndex < 0) return { basename: normalized, dir: "" };
  return {
    basename: normalized.slice(slashIndex + 1),
    dir: normalized.slice(0, slashIndex),
  };
}

function fileChangeBadge(type: FileDiffMetadata["type"]): {
  readonly letter: string;
  readonly className: string;
  readonly label: string;
} {
  switch (type) {
    case "new":
      return {
        letter: "A",
        className: "text-success-foreground bg-success/12",
        label: "Added",
      };
    case "deleted":
      return {
        letter: "D",
        className: "text-destructive bg-destructive/12",
        label: "Deleted",
      };
    case "rename-pure":
    case "rename-changed":
      return {
        letter: "R",
        className: "text-blue-500 bg-blue-500/12",
        label: "Renamed",
      };
    default:
      return {
        letter: "M",
        className: "text-amber-700 dark:text-amber-400 bg-amber-500/12",
        label: "Modified",
      };
  }
}

export function DiffFileListRail({ files, activeFileKey, onSelectFile }: DiffFileListRailProps) {
  const [filter, setFilter] = useState("");
  const trimmedFilter = filter.trim().toLowerCase();

  const visibleFiles = useMemo(() => {
    if (trimmedFilter.length === 0) return files;
    return files.filter((file) => file.filePath.toLowerCase().includes(trimmedFilter));
  }, [files, trimmedFilter]);

  return (
    <aside
      data-diff-file-list-rail
      aria-label="Changed files"
      className="flex w-44 min-w-[132px] max-w-[38%] shrink-0 flex-col overflow-hidden border-r border-[var(--line)] bg-background/80"
    >
      <div className="flex items-center gap-1.5 border-b border-[var(--line)] px-2 py-1.5">
        <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <input
          type="text"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder={`Filter ${files.length} ${files.length === 1 ? "file" : "files"}…`}
          aria-label="Filter changed files"
          className="min-w-0 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground sm:text-xs"
        />
        {filter.length > 0 ? (
          <button
            type="button"
            aria-label="Clear file filter"
            className="relative inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setFilter("")}
          >
            <XIcon className="size-3" aria-hidden />
          </button>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        {visibleFiles.length === 0 ? (
          <p className="px-2 py-3 text-center text-[11px] text-muted-foreground">
            No matching files.
          </p>
        ) : (
          <ul className="space-y-0.5">
            {visibleFiles.map((file) => {
              const { basename, dir } = splitFilePath(file.filePath);
              const badge = fileChangeBadge(file.fileDiff.type);
              const stat = getSingleFileDiffLineStat(file.fileDiff);
              const isActive = file.fileKey === activeFileKey;
              return (
                <li key={file.fileKey}>
                  <button
                    type="button"
                    title={file.filePath}
                    aria-current={isActive ? "true" : undefined}
                    onClick={() => onSelectFile(file.fileKey)}
                    className={cn(
                      "flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors",
                      isActive
                        ? "bg-[var(--gold-tint)] text-foreground"
                        : "text-foreground/85 hover:bg-accent/60 hover:text-foreground",
                      file.collapsed && !isActive && "opacity-65",
                    )}
                  >
                    <span
                      aria-label={badge.label}
                      className={cn(
                        "inline-flex size-4 shrink-0 items-center justify-center rounded text-[10px] font-semibold",
                        badge.className,
                      )}
                    >
                      {badge.letter}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium leading-tight">
                        {basename}
                      </span>
                      {dir ? (
                        <span className="block truncate text-[10px] leading-tight text-muted-foreground">
                          {dir}
                        </span>
                      ) : null}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] tabular-nums">
                      {stat.additions > 0 ? (
                        <span className="text-success-foreground">+{stat.additions}</span>
                      ) : null}
                      {stat.additions > 0 && stat.deletions > 0 ? " " : null}
                      {stat.deletions > 0 ? (
                        <span className="text-destructive">-{stat.deletions}</span>
                      ) : null}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
