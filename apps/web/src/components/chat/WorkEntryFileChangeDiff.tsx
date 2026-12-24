import type { ScopedThreadRef } from "@t3tools/contracts";
import { ChevronDownIcon, FileCodeIcon, Maximize2Icon } from "lucide-react";
import { lazy, memo, Suspense, useMemo, useState } from "react";

import { SHARED_DIFF_CONTRAST_UNSAFE_CSS } from "~/components/diffPanel/styles";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { formatWorkspaceRelativePath, resolveWorkspaceRelativeFilePath } from "~/filePathDisplay";
import {
  buildFileDiffRenderKey,
  getRenderablePatch,
  type DiffThemeName,
} from "~/lib/diffRendering";
import { syncDiffTokenContrast } from "~/lib/diffTokenContrast";
import {
  countUnifiedDiffBodyLines,
  parseUnifiedDiffLines,
  splitDisplayFilePath,
  type ToolChangeDiffFile,
  type ToolChangeDiffSummary,
} from "~/lib/toolChangeDiff";
import { cn } from "~/lib/utils";
import { useRightPanelOwnerRef } from "~/rightPanelOwner";
import { useRightPanelStore } from "~/rightPanelStore";
import { DiffStatLabel, hasNonZeroStat } from "./DiffStatLabel";
import { MessageCopyButton } from "./MessageCopyButton";

const FileDiff = lazy(() =>
  import("@pierre/diffs/react").then((module) => ({ default: module.FileDiff })),
);

const INLINE_WORK_DIFF_UNSAFE_CSS = `
${SHARED_DIFF_CONTRAST_UNSAFE_CSS}
[data-diff] {
  font-size: 11px;
  --diffs-font-size: 11px;
  --diffs-line-height: 17px;
}
`;

/** Compact diffs render with `@pierre/diffs`; larger diffs switch to a fast windowed view. */
const RICH_DIFF_MAX_LINES = 250;
const RICH_DIFF_MAX_CHARS = 24_000;
const RICH_DIFF_MAX_SINGLE_LINE_CHARS = 2_000;
const INITIAL_WINDOWED_DIFF_LINES = 160;
const WINDOWED_DIFF_LOAD_STEP = 250;
const AUTO_COLLAPSE_FILE_THRESHOLD = 4;
const DEFAULT_EXPANDED_MULTI_FILE_COUNT = 3;

/**
 * On mobile/touch screens, avoid nesting a vertically scrollable box inside the
 * chat timeline so finger drags scroll the chat freely; keep horizontal scroll
 * for wide lines, and apply the bounded inline scroll box on desktop fine-pointer
 * viewports only.
 */
const INLINE_DIFF_SCROLL_CLASS =
  "overflow-x-auto sm:pointer-fine:max-h-96 sm:pointer-fine:overflow-auto sm:pointer-fine:overscroll-contain";
const INLINE_DIFF_RICH_WRAPPER_CLASS =
  "overflow-x-auto sm:pointer-fine:max-h-96 sm:pointer-fine:overflow-y-auto sm:pointer-fine:overscroll-contain";
const INLINE_EXTRA_OUTPUT_CLASS =
  "cursor-text overflow-x-auto whitespace-pre-wrap break-words font-mono text-caption leading-relaxed select-text sm:pointer-fine:max-h-40 sm:pointer-fine:overflow-auto";

function hasOverlongPatchLine(patch: string): boolean {
  let lineLength = 0;
  for (let i = 0; i < patch.length; i += 1) {
    if (patch.charCodeAt(i) === 10) {
      lineLength = 0;
    } else {
      lineLength += 1;
      if (lineLength > RICH_DIFF_MAX_SINGLE_LINE_CHARS) {
        return true;
      }
    }
  }
  return false;
}

function shouldUseWindowedDiff(file: ToolChangeDiffFile): boolean {
  if (file.truncated) return true;
  if (file.patch.length > RICH_DIFF_MAX_CHARS) return true;
  if (countUnifiedDiffBodyLines(file.patch) > RICH_DIFF_MAX_LINES) return true;
  return hasOverlongPatchLine(file.patch);
}

const WorkEntryFilePathHeading = memo(function WorkEntryFilePathHeading(props: {
  readonly displayPath: string;
  readonly canOpenFile: boolean;
  readonly relativePath: string | null;
  readonly onOpenFile: () => void;
}) {
  const { displayPath, canOpenFile, relativePath, onOpenFile } = props;
  const { fileName, directory } = useMemo(() => splitDisplayFilePath(displayPath), [displayPath]);
  const content = (
    <span className="flex min-w-0 max-w-full items-baseline gap-1.5 overflow-hidden font-mono text-caption">
      <span className="shrink-0 max-w-full truncate font-semibold text-foreground/95">
        {fileName || displayPath}
      </span>
      {directory ? (
        <span className="min-w-0 truncate font-normal text-muted-foreground/75">{directory}</span>
      ) : null}
    </span>
  );

  if (canOpenFile && relativePath) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              title={displayPath}
              aria-label={`Open ${relativePath} in file editor`}
              className="flex min-w-0 max-w-full items-baseline overflow-hidden rounded text-left hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={onOpenFile}
            />
          }
        >
          {content}
        </TooltipTrigger>
        <TooltipPopup>Open {displayPath} in file editor</TooltipPopup>
      </Tooltip>
    );
  }

  return (
    <span title={displayPath} className="flex min-w-0 max-w-full items-baseline overflow-hidden">
      {content}
    </span>
  );
});

const WorkEntryWindowedDiff = memo(function WorkEntryWindowedDiff(props: {
  readonly file: ToolChangeDiffFile;
  readonly canOpenFile: boolean;
  readonly onOpenFile: () => void;
}) {
  const { file, canOpenFile, onOpenFile } = props;
  const parsedLines = useMemo(() => parseUnifiedDiffLines(file.patch), [file.patch]);
  const [windowState, setWindowState] = useState<{
    readonly patch: string;
    readonly visibleCount: number;
  }>(() => ({
    patch: file.patch,
    visibleCount: INITIAL_WINDOWED_DIFF_LINES,
  }));
  const visibleCount =
    windowState.patch === file.patch ? windowState.visibleCount : INITIAL_WINDOWED_DIFF_LINES;

  if (parsedLines.length === 0) {
    return (
      <div
        data-work-diff-empty-preview
        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-caption text-muted-foreground"
      >
        <span>
          {file.truncated
            ? `Diff preview omitted to keep the chat responsive (+${file.additions.toLocaleString()} / -${file.deletions.toLocaleString()} lines).`
            : "No diff lines available for this edit."}
        </span>
        {canOpenFile ? (
          <Button type="button" size="xs" variant="outline" onClick={onOpenFile}>
            Open file
          </Button>
        ) : null}
      </div>
    );
  }

  const clampedVisible = Math.min(visibleCount, parsedLines.length);
  const visibleLines = parsedLines.slice(0, clampedVisible);
  const remainingLines = parsedLines.length - clampedVisible;

  return (
    <div data-work-diff-windowed="true" className="min-w-0">
      <div className={INLINE_DIFF_SCROLL_CLASS}>
        <div className="min-w-max font-mono text-caption leading-[17px]">
          {visibleLines.map((line) => {
            if (line.kind === "hunk") {
              return (
                <div
                  key={line.key}
                  className="bg-muted/45 px-2.5 py-0.5 text-muted-foreground/85 select-text"
                >
                  {line.text}
                </div>
              );
            }
            if (line.kind === "meta") {
              return (
                <div
                  key={line.key}
                  className="bg-muted/20 px-2.5 py-0.5 italic text-muted-foreground/75 select-text"
                >
                  {line.text}
                </div>
              );
            }
            const isAdd = line.kind === "add";
            const isDel = line.kind === "del";
            return (
              <div
                key={line.key}
                className={cn(
                  "flex items-stretch px-1.5",
                  isAdd && "bg-emerald-500/10 text-emerald-950 dark:text-emerald-100",
                  isDel && "bg-rose-500/10 text-rose-950 dark:text-rose-100",
                  !isAdd && !isDel && "text-foreground/80",
                )}
              >
                <span
                  aria-hidden
                  className="w-9 shrink-0 select-none pr-1.5 text-right text-micro text-muted-foreground tabular-nums"
                >
                  {line.oldLine ?? ""}
                </span>
                <span
                  aria-hidden
                  className="w-9 shrink-0 select-none pr-1.5 text-right text-micro text-muted-foreground tabular-nums"
                >
                  {line.newLine ?? ""}
                </span>
                <span
                  aria-hidden
                  className={cn(
                    "w-4 shrink-0 select-none text-center font-semibold",
                    isAdd && "text-success-foreground",
                    isDel && "text-destructive",
                    !isAdd && !isDel && "text-muted-foreground",
                  )}
                >
                  {isAdd ? "+" : isDel ? "-" : " "}
                </span>
                <span className="whitespace-pre pr-3 select-text">{line.text}</span>
              </div>
            );
          })}
        </div>
      </div>
      {remainingLines > 0 || clampedVisible > INITIAL_WINDOWED_DIFF_LINES || file.truncated ? (
        <div
          data-work-diff-windowed-footer
          className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-muted/25 px-2.5 py-1.5 text-caption text-muted-foreground"
        >
          <span className="min-w-0">
            Showing {clampedVisible.toLocaleString()} of {parsedLines.length.toLocaleString()} diff
            lines
            {file.truncated
              ? ` (preview truncated — +${file.additions.toLocaleString()} / -${file.deletions.toLocaleString()} total)`
              : ""}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {clampedVisible > INITIAL_WINDOWED_DIFF_LINES ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() =>
                  setWindowState({
                    patch: file.patch,
                    visibleCount: INITIAL_WINDOWED_DIFF_LINES,
                  })
                }
              >
                Show fewer
              </Button>
            ) : null}
            {remainingLines > 0 ? (
              <>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    setWindowState((current) => {
                      const base =
                        current.patch === file.patch
                          ? current.visibleCount
                          : INITIAL_WINDOWED_DIFF_LINES;
                      return {
                        patch: file.patch,
                        visibleCount: Math.min(parsedLines.length, base + WINDOWED_DIFF_LOAD_STEP),
                      };
                    })
                  }
                >
                  Show {Math.min(WINDOWED_DIFF_LOAD_STEP, remainingLines).toLocaleString()} more
                </Button>
                {remainingLines > WINDOWED_DIFF_LOAD_STEP ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      setWindowState({
                        patch: file.patch,
                        visibleCount: parsedLines.length,
                      })
                    }
                  >
                    Show all ({parsedLines.length.toLocaleString()})
                  </Button>
                ) : null}
              </>
            ) : null}
            {file.truncated && canOpenFile ? (
              <Button type="button" size="xs" variant="ghost" onClick={onOpenFile}>
                Open file
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
});

const WorkEntrySingleFileDiff = memo(function WorkEntrySingleFileDiff(props: {
  readonly workEntryId: string;
  readonly index: number;
  readonly file: ToolChangeDiffFile;
  readonly workspaceRoot: string | undefined;
  readonly panelThreadRef: ScopedThreadRef | null;
  readonly diffThemeName: DiffThemeName;
  readonly resolvedTheme: "light" | "dark";
  readonly collapsible?: boolean;
  readonly defaultCollapsed?: boolean;
}) {
  const {
    workEntryId,
    index,
    file,
    workspaceRoot,
    panelThreadRef,
    diffThemeName,
    resolvedTheme,
    collapsible = false,
    defaultCollapsed = false,
  } = props;
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const isCollapsed = collapsible && collapsed;
  const isNoChanges =
    file.noChanges === true ||
    (file.additions === 0 &&
      file.deletions === 0 &&
      file.kind !== "delete" &&
      file.patch.trim().length === 0);
  const useWindowed = useMemo(
    () => !isNoChanges && shouldUseWindowedDiff(file),
    [file, isNoChanges],
  );
  const renderablePatch = useMemo(
    () =>
      isCollapsed || isNoChanges || useWindowed
        ? null
        : getRenderablePatch(file.patch, `work-diff:${workEntryId}:${index}`),
    [isCollapsed, file.patch, index, isNoChanges, useWindowed, workEntryId],
  );
  const displayPath = formatWorkspaceRelativePath(file.path, workspaceRoot);
  const resolvedWorkspaceTarget = useMemo(
    () =>
      file.kind === "delete" ? null : resolveWorkspaceRelativeFilePath(file.path, workspaceRoot),
    [file.kind, file.path, workspaceRoot],
  );
  const canOpenFile = panelThreadRef !== null && resolvedWorkspaceTarget !== null;

  const handleOpenFile = () => {
    if (!panelThreadRef || !resolvedWorkspaceTarget) return;
    useRightPanelStore
      .getState()
      .openFile(
        panelThreadRef,
        resolvedWorkspaceTarget.relativePath,
        resolvedWorkspaceTarget.line ?? undefined,
      );
  };

  return (
    <div className="overflow-hidden rounded-md border border-border/70 bg-background/70">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-2.5 py-1">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          {collapsible ? (
            <button
              type="button"
              aria-expanded={!isCollapsed}
              aria-label={
                isCollapsed ? `Expand ${displayPath} diff` : `Collapse ${displayPath} diff`
              }
              className="relative flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setCollapsed((value) => !value)}
            >
              <ChevronDownIcon
                className={cn(
                  "size-3 transition-transform duration-150",
                  isCollapsed && "-rotate-90",
                )}
                aria-hidden
              />
            </button>
          ) : null}
          <FileCodeIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
          <WorkEntryFilePathHeading
            displayPath={displayPath}
            canOpenFile={canOpenFile}
            relativePath={resolvedWorkspaceTarget?.relativePath ?? null}
            onOpenFile={handleOpenFile}
          />
          {file.kind === "delete" ? (
            <span className="shrink-0 rounded bg-destructive/12 px-1 py-0.5 text-micro font-medium text-destructive">
              Deleted
            </span>
          ) : null}
          {file.truncated ? (
            <span className="shrink-0 rounded bg-amber-500/12 px-1 py-0.5 text-micro font-medium text-amber-800 dark:text-amber-300">
              Preview
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {hasNonZeroStat(file) ? (
            <DiffStatLabel
              additions={file.additions}
              deletions={file.deletions}
              layout="inline"
              className="text-caption"
            />
          ) : isNoChanges ? (
            <span className="font-mono text-micro text-muted-foreground/80">No line changes</span>
          ) : null}
          {file.patch.length > 0 ? (
            <MessageCopyButton
              text={file.patch}
              size="icon-xs"
              variant="ghost"
              label="Copy patch"
            />
          ) : null}
        </div>
      </div>
      {isCollapsed ? null : isNoChanges ? (
        <div
          data-work-diff-no-changes="true"
          className="px-3 py-2 text-caption text-muted-foreground"
        >
          No lines added or removed in this edit.
        </div>
      ) : useWindowed ? (
        <WorkEntryWindowedDiff file={file} canOpenFile={canOpenFile} onOpenFile={handleOpenFile} />
      ) : (
        <div className={INLINE_DIFF_RICH_WRAPPER_CLASS}>
          {renderablePatch?.kind === "files" ? (
            renderablePatch.files.map((fileDiff) => (
              <Suspense
                key={buildFileDiffRenderKey(fileDiff)}
                fallback={<div data-testid="work-file-diff-loading" className="h-14 bg-muted/30" />}
              >
                <FileDiff
                  fileDiff={fileDiff}
                  options={{
                    collapsed: false,
                    disableFileHeader: true,
                    diffStyle: "unified",
                    lineDiffType: "word-alt",
                    overflow: "scroll",
                    theme: diffThemeName,
                    themeType: resolvedTheme,
                    unsafeCSS: INLINE_WORK_DIFF_UNSAFE_CSS,
                    onPostRender: syncDiffTokenContrast,
                  }}
                />
              </Suspense>
            ))
          ) : (
            <pre className="cursor-text p-2.5 whitespace-pre font-mono text-caption leading-relaxed text-muted-foreground select-text">
              {renderablePatch?.kind === "raw" ? renderablePatch.text : file.patch}
            </pre>
          )}
        </div>
      )}
    </div>
  );
});

export const WorkEntryFileChangeDiff = memo(function WorkEntryFileChangeDiff(props: {
  readonly workEntryId: string;
  readonly diff: ToolChangeDiffSummary;
  readonly workspaceRoot: string | undefined;
  readonly threadRef: ScopedThreadRef | null;
  readonly diffThemeName: DiffThemeName;
  readonly resolvedTheme: "light" | "dark";
  readonly isFailed?: boolean;
  readonly extraOutput?: string | null;
  readonly onOpenFullOutput?: (() => void) | undefined;
}) {
  const {
    workEntryId,
    diff,
    workspaceRoot,
    threadRef,
    diffThemeName,
    resolvedTheme,
    isFailed = false,
    extraOutput,
    onOpenFullOutput,
  } = props;
  const panelThreadRef = useRightPanelOwnerRef(threadRef);
  const showCopyFullPatch = diff.files.length > 1 && diff.patch.length > 0;
  const showFooterActions = showCopyFullPatch || Boolean(onOpenFullOutput);
  const collapsibleFiles = diff.files.length >= AUTO_COLLAPSE_FILE_THRESHOLD;

  const extraOutputBlock = extraOutput ? (
    <div
      data-work-diff-extra-output
      className={
        isFailed
          ? "rounded-md border border-destructive/35 bg-destructive/6 px-2.5 py-2"
          : "border-s border-border ps-3"
      }
    >
      <pre
        className={cn(
          INLINE_EXTRA_OUTPUT_CLASS,
          isFailed ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {extraOutput}
      </pre>
    </div>
  ) : null;

  return (
    <div
      className="mt-1.5 ms-7 space-y-2 cursor-default"
      data-work-file-change-diff
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {isFailed ? extraOutputBlock : null}
      {diff.files.map((file, index) => (
        <WorkEntrySingleFileDiff
          key={file.path}
          workEntryId={workEntryId}
          index={index}
          file={file}
          workspaceRoot={workspaceRoot}
          panelThreadRef={panelThreadRef}
          diffThemeName={diffThemeName}
          resolvedTheme={resolvedTheme}
          collapsible={collapsibleFiles}
          defaultCollapsed={collapsibleFiles && index >= DEFAULT_EXPANDED_MULTI_FILE_COUNT}
        />
      ))}
      {!isFailed ? extraOutputBlock : null}
      {showFooterActions ? (
        <div className="flex items-center justify-end gap-0.5">
          {showCopyFullPatch ? (
            <MessageCopyButton
              text={diff.patch}
              size="icon-xs"
              variant="ghost"
              label="Copy full patch"
            />
          ) : null}
          {onOpenFullOutput ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    aria-label="Open full output"
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    className="text-muted-foreground hover:text-foreground"
                    onClick={onOpenFullOutput}
                  />
                }
              >
                <Maximize2Icon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup>Open full output</TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

/**
 * Fallback expanded view for `file_change` rows whose recorded payload carries
 * touched file path(s) without a diff (e.g. older stored rows or failed edits).
 */
export const WorkEntryEmptyFileChangeCard = memo(function WorkEntryEmptyFileChangeCard(props: {
  readonly changedFiles: ReadonlyArray<string>;
  readonly workspaceRoot: string | undefined;
  readonly threadRef: ScopedThreadRef | null;
  readonly isFailed?: boolean;
  readonly extraOutput?: string | null;
  readonly onOpenFullOutput?: (() => void) | undefined;
}) {
  const {
    changedFiles,
    workspaceRoot,
    threadRef,
    isFailed = false,
    extraOutput,
    onOpenFullOutput,
  } = props;
  const panelThreadRef = useRightPanelOwnerRef(threadRef);

  return (
    <div
      className="mt-1.5 ms-7 space-y-2 cursor-default"
      data-work-file-change-empty="true"
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {isFailed && extraOutput ? (
        <div
          data-work-diff-extra-output
          className="rounded-md border border-destructive/35 bg-destructive/6 px-2.5 py-2"
        >
          <pre className={cn(INLINE_EXTRA_OUTPUT_CLASS, "text-destructive")}>{extraOutput}</pre>
        </div>
      ) : null}
      <div className="overflow-hidden rounded-md border border-border/70 bg-background/70">
        {changedFiles.length > 0 ? (
          <div className="divide-y divide-border/50 border-b border-border/60 bg-muted/30">
            {changedFiles.map((filePath) => {
              const displayPath = formatWorkspaceRelativePath(filePath, workspaceRoot);
              const target = resolveWorkspaceRelativeFilePath(filePath, workspaceRoot);
              const canOpen = panelThreadRef !== null && target !== null;
              return (
                <div key={filePath} className="flex items-center justify-between gap-2 px-2.5 py-1">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                    <FileCodeIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                    <WorkEntryFilePathHeading
                      displayPath={displayPath}
                      canOpenFile={canOpen}
                      relativePath={target?.relativePath ?? null}
                      onOpenFile={() => {
                        if (!panelThreadRef || !target) return;
                        useRightPanelStore
                          .getState()
                          .openFile(panelThreadRef, target.relativePath, target.line ?? undefined);
                      }}
                    />
                  </div>
                  <span className="shrink-0 font-mono text-micro text-muted-foreground/80">
                    No diff
                  </span>
                </div>
              );
            })}
          </div>
        ) : null}
        <div className="px-3 py-2 text-caption text-muted-foreground">
          {isFailed
            ? "No lines were added or removed because this edit failed."
            : "No line changes were recorded for this edit."}
        </div>
      </div>
      {!isFailed && extraOutput ? (
        <div data-work-diff-extra-output className="border-s border-border ps-3">
          <pre className={cn(INLINE_EXTRA_OUTPUT_CLASS, "text-muted-foreground")}>
            {extraOutput}
          </pre>
        </div>
      ) : null}
      {onOpenFullOutput ? (
        <div className="flex items-center justify-end">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  aria-label="Open full output"
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  className="text-muted-foreground hover:text-foreground"
                  onClick={onOpenFullOutput}
                />
              }
            >
              <Maximize2Icon className="size-3" />
            </TooltipTrigger>
            <TooltipPopup>Open full output</TooltipPopup>
          </Tooltip>
        </div>
      ) : null}
    </div>
  );
});
