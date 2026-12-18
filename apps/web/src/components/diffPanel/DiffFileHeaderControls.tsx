import type { FileDiffMetadata } from "@pierre/diffs/types";
import type { EnvironmentId } from "@t3tools/contracts";
import { ChevronDownIcon, ChevronRightIcon, FileCodeIcon, Undo2Icon } from "lucide-react";

import { getDiffCollapseIconClassName, resolveFileDiffPath } from "~/lib/diffRendering";
import { cn } from "~/lib/utils";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { PendingDiscardTarget } from "./styles";

export function DiffFileHeaderPrefix(props: {
  readonly fileDiff: FileDiffMetadata;
  readonly fileKey: string;
  readonly collapsed: boolean;
  readonly onToggleCollapsed: (fileKey: string) => void;
}) {
  const filePath = resolveFileDiffPath(props.fileDiff);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className={cn(
              "relative inline-flex size-6 max-md:size-11 pointer-coarse:size-11 shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-0 transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              getDiffCollapseIconClassName(props.fileDiff),
            )}
            aria-label={props.collapsed ? `Expand ${filePath}` : `Collapse ${filePath}`}
            aria-expanded={!props.collapsed}
            onClick={(event) => {
              event.stopPropagation();
              props.onToggleCollapsed(props.fileKey);
            }}
          />
        }
      >
        {props.collapsed ? (
          <ChevronRightIcon className="size-4" />
        ) : (
          <ChevronDownIcon className="size-4" />
        )}
      </TooltipTrigger>
      <TooltipPopup side="top">{props.collapsed ? "Expand diff" : "Collapse diff"}</TooltipPopup>
    </Tooltip>
  );
}

export function DiffFileHeaderMetadata(props: {
  readonly fileDiff: FileDiffMetadata;
  readonly canDiscardWorkingTreeFiles: boolean;
  readonly environmentId: EnvironmentId | undefined;
  readonly discardCwd: string | undefined;
  readonly activeCwd: string | undefined;
  readonly activeRepositoryRoot: string | undefined;
  readonly discardingFilePath: string | null;
  readonly onOpenFile: (filePath: string) => void;
  readonly onRequestDiscard: (target: PendingDiscardTarget) => void;
}) {
  const filePath = resolveFileDiffPath(props.fileDiff);
  const previousPath = props.fileDiff.prevName?.trim();
  return (
    <div
      className="ml-1 inline-flex items-center gap-1 max-md:gap-2 pointer-coarse:gap-2"
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {props.fileDiff.type !== "deleted" ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={`Open ${filePath}`}
                className="relative inline-flex size-6 max-md:size-11 pointer-coarse:size-11 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={(event) => {
                  event.stopPropagation();
                  props.onOpenFile(filePath);
                }}
              />
            }
          >
            <FileCodeIcon className="size-3.5" aria-hidden />
          </TooltipTrigger>
          <TooltipPopup side="top">Open file</TooltipPopup>
        </Tooltip>
      ) : null}
      {props.canDiscardWorkingTreeFiles && props.environmentId && props.discardCwd ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={`Discard changes to ${filePath}`}
                disabled={props.discardingFilePath === filePath}
                className="relative inline-flex size-6 max-md:size-11 pointer-coarse:size-11 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-destructive/15 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                onClick={(event) => {
                  event.stopPropagation();
                  props.onRequestDiscard({
                    environmentId: props.environmentId!,
                    cwd: props.discardCwd!,
                    workspaceCwd: props.activeCwd,
                    repositoryRoot: props.activeRepositoryRoot,
                    filePath,
                    fileType: props.fileDiff.type,
                    ...(previousPath && previousPath !== filePath ? { previousPath } : {}),
                  });
                }}
              />
            }
          >
            <Undo2Icon className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="top">Discard file changes</TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
}
