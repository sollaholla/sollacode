import { workLogImageId } from "@t3tools/client-runtime/state/work-log-images";
import { type OrchestrationThreadActivityContent, type ScopedThreadRef } from "@t3tools/contracts";
import { Maximize2Icon } from "lucide-react";
import { use } from "react";
import ChatMarkdown from "../../../ChatMarkdown";
import { Button } from "../../../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../../ui/tooltip";
import { MessageCopyButton } from "../../MessageCopyButton";
import {
  WorkEntryEmptyFileChangeCard,
  WorkEntryFileChangeDiff,
} from "../../WorkEntryFileChangeDiff";
import { TimelineRowCtx, type TimelineWorkEntry } from "../timelineContexts";
import {
  TokenOptimizerPages,
  ToolReadImagePreview,
  ToolSnapshotAttachmentPreview,
  ToolSnapshotImagePreview,
} from "./WorkEntryImagePreviews";
import { stopRowToggle } from "./workEntryHelpers";
import { cn } from "../../../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../../../lib/typeScale";

const EXPANDED_CONTENT_COLLAPSE_IGNORE_SELECTOR =
  "button, a, input, [role='scrollbar'], [data-slot='scroll-area-scrollbar'], [data-slot='scroll-area-thumb'], [data-markdown-table-scrollbar], .chat-markdown-table-container";

function shouldIgnoreExpandedContentCollapseClick(target: EventTarget | null): boolean {
  if (window.getSelection()?.isCollapsed === false) return true;
  return (
    target instanceof Element && target.closest(EXPANDED_CONTENT_COLLAPSE_IGNORE_SELECTOR) !== null
  );
}

export interface WorkEntryExpandedContentProps {
  readonly workEntry: TimelineWorkEntry;
  readonly workspaceRoot: string | undefined;
  readonly panelThreadRef: ScopedThreadRef | null;
  readonly expandedBody: string | null;
  readonly loadedContent: OrchestrationThreadActivityContent | null;
  readonly loadingFullContent: boolean;
  readonly renderOutputAsMarkdown: boolean;
  readonly canExpand: boolean;
  readonly isFileChangeEntry: boolean;
  readonly showFailedIndicator: boolean;
  readonly hasMeaningfulExtraToolOutput: boolean;
  readonly onCollapse: () => void;
  readonly onOpenFullOutput: () => void;
}

export function WorkEntryExpandedContent({
  workEntry,
  workspaceRoot,
  panelThreadRef,
  expandedBody,
  loadedContent,
  loadingFullContent,
  renderOutputAsMarkdown,
  canExpand,
  isFileChangeEntry,
  showFailedIndicator,
  hasMeaningfulExtraToolOutput,
  onCollapse,
  onOpenFullOutput,
}: WorkEntryExpandedContentProps) {
  const ctx = use(TimelineRowCtx);
  const fileChangeDiff = workEntry.fileChangeDiff ?? null;
  const sollaMessage = workEntry.sollaMessage ?? null;

  return (
    <>
      {workEntry.readImagePath ? (
        <ToolReadImagePreview
          path={workEntry.readImagePath}
          revision={workEntry.id}
          sourceActivityId={workEntry.readImageSourceActivityId ?? workEntry.id}
          inlineSrc={workEntry.readImageInlineSrc}
          attachmentId={workEntry.readImageAttachmentId}
          workspaceRoot={workspaceRoot}
        />
      ) : null}
      {workEntry.snapshotAttachmentId ? (
        <ToolSnapshotAttachmentPreview attachmentId={workEntry.snapshotAttachmentId} />
      ) : workEntry.snapshotImageSrc ? (
        <ToolSnapshotImagePreview
          src={workEntry.snapshotImageSrc}
          imageId={workLogImageId.stored(workEntry.id)}
        />
      ) : null}
      {fileChangeDiff ? (
        <WorkEntryFileChangeDiff
          workEntryId={workEntry.id}
          diff={fileChangeDiff}
          workspaceRoot={workspaceRoot}
          threadRef={panelThreadRef}
          diffThemeName={ctx.diffThemeName}
          resolvedTheme={ctx.resolvedTheme}
          isFailed={showFailedIndicator}
          extraOutput={showFailedIndicator ? expandedBody : null}
          onOpenFullOutput={
            expandedBody && hasMeaningfulExtraToolOutput ? onOpenFullOutput : undefined
          }
        />
      ) : isFileChangeEntry ? (
        <WorkEntryEmptyFileChangeCard
          changedFiles={workEntry.changedFiles ?? []}
          workspaceRoot={workspaceRoot}
          threadRef={panelThreadRef}
          isFailed={showFailedIndicator}
          extraOutput={
            hasMeaningfulExtraToolOutput ? (workEntry.fullOutput ?? workEntry.detail ?? null) : null
          }
          onOpenFullOutput={
            expandedBody && hasMeaningfulExtraToolOutput ? onOpenFullOutput : undefined
          }
        />
      ) : sollaMessage !== null ? (
        <div
          className="mt-1.5 ms-7 min-w-0 cursor-default border-s-2 border-border ps-3 pt-0.5"
          onClick={(event) => {
            event.stopPropagation();
            if (shouldIgnoreExpandedContentCollapseClick(event.target)) return;
            onCollapse();
          }}
          onPointerDown={stopRowToggle}
        >
          <div className="max-h-72 min-w-0 cursor-text overflow-y-auto overflow-x-hidden text-xs leading-relaxed text-foreground/90 select-text [&_.chat-markdown>*:first-child]:mt-0 [&_.chat-markdown>*:last-child]:mb-0">
            <ChatMarkdown
              text={sollaMessage.body}
              cwd={ctx.markdownCwd}
              threadRef={ctx.threadRef ?? undefined}
              skills={ctx.skills}
            />
          </div>
          {sollaMessage.reply ? (
            <div className="mt-2.5 border-t border-[var(--line)] pt-2">
              <p className={cn(SECTION_LABEL_CLASS, "mb-1 text-muted-foreground")}>Reply</p>
              <div className="max-h-56 min-w-0 cursor-text overflow-y-auto overflow-x-hidden text-xs leading-relaxed text-foreground/85 select-text [&_.chat-markdown>*:first-child]:mt-0 [&_.chat-markdown>*:last-child]:mb-0">
                <ChatMarkdown
                  text={sollaMessage.reply}
                  cwd={ctx.markdownCwd}
                  threadRef={ctx.threadRef ?? undefined}
                  skills={ctx.skills}
                />
              </div>
            </div>
          ) : null}
          <div className="mt-1 flex items-center justify-end gap-0.5 max-md:gap-5 pointer-coarse:gap-5">
            <MessageCopyButton
              text={sollaMessage.body}
              size="icon-xs"
              variant="ghost"
              label="Copy message"
            />
            {expandedBody ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      aria-label="Open raw tool output"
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
                <TooltipPopup>Open raw tool output</TooltipPopup>
              </Tooltip>
            ) : null}
          </div>
        </div>
      ) : canExpand && (expandedBody || loadingFullContent) ? (
        <div
          className="mt-1 ms-7 min-w-0 cursor-default border-s border-border ps-3 pt-0.5"
          onClick={(event) => {
            event.stopPropagation();
            if (shouldIgnoreExpandedContentCollapseClick(event.target)) return;
            onCollapse();
          }}
          onPointerDown={stopRowToggle}
        >
          {loadingFullContent && loadedContent === null ? (
            <div className="mb-1 text-caption text-muted-foreground">Loading full output…</div>
          ) : null}
          {expandedBody ? (
            renderOutputAsMarkdown ? (
              <div className="max-h-64 min-w-0 cursor-text overflow-y-auto overflow-x-hidden text-xs leading-relaxed text-foreground/90 select-text [&_.chat-markdown>*:first-child]:mt-0 [&_.chat-markdown>*:last-child]:mb-0">
                <ChatMarkdown
                  text={expandedBody}
                  cwd={ctx.markdownCwd}
                  threadRef={ctx.threadRef ?? undefined}
                  skills={ctx.skills}
                />
              </div>
            ) : (
              <pre className="max-h-64 min-w-0 cursor-text overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-words font-mono text-caption leading-relaxed text-muted-foreground select-text">
                {expandedBody}
              </pre>
            )
          ) : null}
          <div className="mt-0.5 flex items-center justify-end gap-0.5 max-md:gap-5 pointer-coarse:gap-5">
            {expandedBody ? (
              <MessageCopyButton
                text={expandedBody}
                size="icon-xs"
                variant="ghost"
                label="Copy output"
              />
            ) : null}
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
          {workEntry.tokenOptimizer?.attachments.length ? (
            <TokenOptimizerPages
              attachments={workEntry.tokenOptimizer.attachments}
              revision={workEntry.id}
            />
          ) : null}
        </div>
      ) : null}
    </>
  );
}
