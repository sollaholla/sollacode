import type {
  EditorId,
  EnvironmentId,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Code2,
  Eye,
  FileCode2,
  FolderTree,
  Globe2,
  LoaderCircle,
  Search,
} from "lucide-react";
import { useEffect, useMemo, useRef } from "react";

import { OpenInPicker } from "~/components/chat/OpenInPicker";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Toggle } from "~/components/ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";

import { fileBreadcrumbs } from "../filePath";
import type { FileSaveStatus } from "../fileSaveCoordinator";
import { MediaLinkActions } from "./WorkspaceMediaPreviews";

function SaveStatusPill({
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
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={onSaveNow}
              data-file-save-status="dirty"
              className="inline-flex h-6 max-md:min-h-11 pointer-coarse:min-h-11 shrink-0 items-center gap-1 rounded-md px-1.5 text-caption font-medium text-amber-800 transition-colors hover:bg-amber-500/12 dark:text-amber-300"
            >
              <span className="size-1.5 rounded-full bg-amber-500" />
              Unsaved
            </button>
          }
        />
        <TooltipPopup>Save now (⌘S)</TooltipPopup>
      </Tooltip>
    );
  }
  if (status.kind === "saving") {
    return (
      <span
        data-file-save-status="saving"
        className="inline-flex h-6 shrink-0 items-center gap-1 px-1.5 text-caption text-muted-foreground"
      >
        <LoaderCircle className="size-3 animate-spin" />
        Saving…
      </span>
    );
  }
  if (status.kind === "saved") {
    return (
      <span
        data-file-save-status="saved"
        className="inline-flex h-6 shrink-0 items-center gap-1 px-1.5 text-caption text-muted-foreground"
      >
        <Check className="size-3 text-emerald-600 dark:text-emerald-400" />
        Saved
      </span>
    );
  }
  if (status.kind === "conflict") {
    return (
      <span
        data-file-save-status="conflict"
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-amber-500/15 px-1.5 text-caption font-medium text-amber-800 dark:text-amber-300"
      >
        <AlertTriangle className="size-3" />
        Conflict
      </span>
    );
  }
  return (
    <div
      data-file-save-status="error"
      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-destructive/12 px-1.5 text-caption text-destructive"
      title={status.message}
    >
      <AlertTriangle className="size-3" />
      <span>Save failed</span>
      <button
        type="button"
        onClick={onRetry}
        className="ml-0.5 inline-flex items-center rounded px-1 max-md:min-h-11 max-md:px-2 pointer-coarse:min-h-11 pointer-coarse:px-2 font-medium underline underline-offset-2 hover:bg-destructive/15"
      >
        Retry
      </button>
    </div>
  );
}

export interface FilePreviewToolbarProps {
  readonly environmentId: EnvironmentId;
  readonly isPrimaryEnvironment: boolean;
  readonly projectName: string;
  readonly relativePath: string;
  readonly absolutePath: string | null;
  readonly threadRef: ScopedThreadRef;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly explorerOpen: boolean;
  readonly explorerCoversViewer?: boolean;
  readonly onToggleExplorer: () => void;
  readonly saveStatus: FileSaveStatus;
  readonly onSaveNow: () => void;
  readonly onRetrySave: () => void;
  readonly canSearchFile: boolean;
  readonly findOpen: boolean;
  readonly onToggleFind: (pressed: boolean) => void;
  readonly canOpenInCode: boolean;
  readonly onOpenInCode: () => void;
  readonly isMarkdown: boolean;
  readonly renderMarkdown: boolean;
  readonly onToggleRenderMarkdown: (pressed: boolean) => void;
  readonly isMedia: boolean;
  readonly canOpenInBrowser: boolean;
  readonly onOpenInBrowser: () => void;
}

export function FilePreviewToolbar({
  environmentId,
  isPrimaryEnvironment,
  projectName,
  relativePath,
  absolutePath,
  threadRef,
  keybindings,
  availableEditors,
  explorerOpen,
  explorerCoversViewer = false,
  onToggleExplorer,
  saveStatus,
  onSaveNow,
  onRetrySave,
  canSearchFile,
  findOpen,
  onToggleFind,
  canOpenInCode,
  onOpenInCode,
  isMarkdown,
  renderMarkdown,
  onToggleRenderMarkdown,
  isMedia,
  canOpenInBrowser,
  onOpenInBrowser,
}: FilePreviewToolbarProps) {
  const breadcrumbRef = useRef<HTMLDivElement>(null);
  const breadcrumbs = useMemo(
    () => fileBreadcrumbs(projectName, relativePath),
    [projectName, relativePath],
  );

  useEffect(() => {
    const currentCrumb = breadcrumbRef.current?.querySelector<HTMLElement>(
      "[data-current-file-crumb='true']",
    );
    currentCrumb?.scrollIntoView({ block: "nearest", inline: "end" });
  }, [relativePath]);

  const showViewerActions = !explorerCoversViewer;

  return (
    <div
      className="surface-subheader @container/file-toolbar gap-2 max-md:gap-1.5 pointer-coarse:gap-1.5 px-3"
      data-surface-subheader
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <Toggle
              className="shrink-0 max-md:size-11 pointer-coarse:size-11"
              pressed={explorerOpen}
              onPressedChange={onToggleExplorer}
              aria-label={explorerOpen ? "Hide file explorer" : "Show file explorer"}
              variant="ghost"
              size="sm"
            >
              <FolderTree className="size-3.5" />
            </Toggle>
          }
        />
        <TooltipPopup>{explorerOpen ? "Hide file explorer" : "Show file explorer"}</TooltipPopup>
      </Tooltip>
      <ScrollArea
        ref={breadcrumbRef}
        hideScrollbars
        scrollFade={breadcrumbs.length > 2}
        className="min-w-0 flex-1 rounded-none"
        data-file-breadcrumbs
      >
        <div
          className={cn(
            "flex h-full min-w-0 items-center text-xs",
            breadcrumbs.length > 2 ? "w-max min-w-full" : "w-full",
          )}
        >
          {breadcrumbs.length > 2 ? (
            <div
              className="flex shrink-0 items-center text-muted-foreground @sm/file-toolbar:hidden"
              title={breadcrumbs
                .slice(0, -2)
                .map((crumb) => crumb.label)
                .join(" / ")}
            >
              <span>…</span>
              <ChevronRight className="mx-1 size-3.5 shrink-0 text-muted-foreground" />
            </div>
          ) : null}
          {breadcrumbs.map((crumb, index) => {
            const collapseOnNarrow = breadcrumbs.length > 2 && index < breadcrumbs.length - 2;
            const firstVisibleOnNarrow = breadcrumbs.length > 2 && index === breadcrumbs.length - 2;
            const allowShrink = breadcrumbs.length <= 2 && crumb.kind !== "file";
            return (
              <div
                key={crumb.path || "project"}
                className={cn(
                  "min-w-0 items-center",
                  allowShrink ? "shrink" : "shrink-0",
                  collapseOnNarrow ? "hidden @sm/file-toolbar:flex" : "flex",
                )}
                data-current-file-crumb={crumb.kind === "file"}
              >
                {index > 0 ? (
                  <ChevronRight
                    className={cn(
                      "mx-1 size-3.5 shrink-0 text-muted-foreground",
                      firstVisibleOnNarrow && "hidden @sm/file-toolbar:inline-block",
                    )}
                  />
                ) : null}
                <span
                  className={cn(
                    allowShrink ? "truncate" : "max-w-40 truncate",
                    crumb.kind === "file" ? "font-medium text-foreground" : "text-muted-foreground",
                  )}
                  title={crumb.path || projectName}
                >
                  {crumb.label}
                </span>
              </div>
            );
          })}
        </div>
      </ScrollArea>
      {showViewerActions ? (
        <>
          <SaveStatusPill status={saveStatus} onSaveNow={onSaveNow} onRetry={onRetrySave} />
          {canSearchFile ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Toggle
                    className="shrink-0 max-md:size-11 pointer-coarse:size-11"
                    pressed={findOpen}
                    onPressedChange={onToggleFind}
                    aria-label={findOpen ? "Close find in file" : "Find in file"}
                    variant="ghost"
                    size="sm"
                  >
                    <Search className="size-3.5" />
                  </Toggle>
                }
              />
              <TooltipPopup>Find in file (⌘F)</TooltipPopup>
            </Tooltip>
          ) : null}
          {canOpenInCode ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="max-md:size-11 pointer-coarse:size-11"
                    aria-label="Open file in Code IDE"
                    onClick={onOpenInCode}
                  />
                }
              >
                <Code2 className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup>Open in Code IDE</TooltipPopup>
            </Tooltip>
          ) : null}
          {absolutePath && isPrimaryEnvironment ? (
            <OpenInPicker
              environmentId={environmentId}
              keybindings={keybindings}
              availableEditors={availableEditors}
              openInCwd={absolutePath}
              compact
              enableShortcut={false}
            />
          ) : null}
          {isMarkdown ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Toggle
                    className="shrink-0 max-md:size-11 pointer-coarse:size-11"
                    pressed={renderMarkdown}
                    onPressedChange={onToggleRenderMarkdown}
                    aria-label={renderMarkdown ? "Show markdown source" : "Show rendered markdown"}
                    variant="ghost"
                    size="sm"
                  >
                    {renderMarkdown ? (
                      <FileCode2 className="size-3.5" />
                    ) : (
                      <Eye className="size-3.5" />
                    )}
                  </Toggle>
                }
              />
              <TooltipPopup>
                {renderMarkdown ? "Show markdown source" : "Show rendered markdown"}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {isMedia && absolutePath ? (
            <MediaLinkActions
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
            />
          ) : null}
          {canOpenInBrowser ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Toggle
                    className="shrink-0 max-md:size-11 pointer-coarse:size-11"
                    pressed={false}
                    onPressedChange={onOpenInBrowser}
                    aria-label="Open file in preview browser"
                    variant="ghost"
                    size="sm"
                  >
                    <Globe2 className="size-3.5" />
                  </Toggle>
                }
              />
              <TooltipPopup>Open file in preview browser</TooltipPopup>
            </Tooltip>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export interface FilePreviewBannersProps {
  readonly relativePath: string | null;
  readonly saveStatus: FileSaveStatus;
  readonly truncatedByteLength: number | null;
  readonly onReloadFromDisk: () => void;
  readonly onOverwriteDisk: () => void;
}

export function FilePreviewBanners({
  relativePath,
  saveStatus,
  truncatedByteLength,
  onReloadFromDisk,
  onOverwriteDisk,
}: FilePreviewBannersProps) {
  return (
    <>
      {relativePath && saveStatus.kind === "conflict" ? (
        <div
          data-file-conflict-banner
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200"
          role="alert"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span className="truncate">{saveStatus.message}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="max-md:min-h-11 pointer-coarse:min-h-11"
              onClick={onReloadFromDisk}
            >
              Reload from disk
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="xs"
              className="max-md:min-h-11 pointer-coarse:min-h-11"
              onClick={onOverwriteDisk}
            >
              Overwrite disk
            </Button>
          </div>
        </div>
      ) : null}
      {relativePath && truncatedByteLength !== null ? (
        <div className="shrink-0 border-b border-amber-500/20 bg-amber-500/8 px-3 py-1.5 text-caption text-amber-800 dark:text-amber-300">
          Preview limited to the first 1 MB of a {truncatedByteLength.toLocaleString()} byte file.
        </div>
      ) : null}
    </>
  );
}
