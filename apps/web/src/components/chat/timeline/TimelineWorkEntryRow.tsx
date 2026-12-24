import {
  shouldRenderActivityOutputAsMarkdown,
  stripInlineMarkdownPreview,
} from "@t3tools/client-runtime/state/thread-activity";
import { collectWorkLogImages } from "@t3tools/client-runtime/state/work-log-images";
import {
  EventId,
  type EnvironmentId,
  type OrchestrationThreadActivityContent,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import {
  describeSollaToolCall,
  sollaToolChatTarget,
  type SollaToolDescription,
} from "@t3tools/shared/sollaToolCall";
import * as Option from "effect/Option";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  FileCodeIcon,
  MinusIcon,
  XIcon,
} from "lucide-react";
import { type KeyboardEvent, memo, use, useCallback, useEffect, useMemo, useState } from "react";
import { cn } from "~/lib/utils";
import { resolveWorkspaceRelativeFilePath } from "../../../filePathDisplay";
import { useNavigateToChat } from "../../../lib/chatNavigation";
import { useRightPanelOwnerRef } from "../../../rightPanelOwner";
import { useRightPanelStore } from "../../../rightPanelStore";
import {
  workEntryIndicatesToolFailure,
  workEntryIndicatesToolNeutralStatus,
  workEntryIndicatesToolSuccess,
  workLogEntryIsToolLike,
} from "../../../session-logic";
import { useThreadTitle } from "../../../state/entities";
import { useEnvironment } from "../../../state/environments";
import { loadThreadActivityContent } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { CollapsedWorkLogImages } from "../CollapsedWorkLogImages";
import { DiffStatLabel, hasNonZeroStat } from "../DiffStatLabel";
import { normalizeCompactToolLabel } from "../MessagesTimeline.logic";
import { SollaToolIconSvg } from "../SollaToolIcon";
import { TimelineRowActivityCtx, TimelineRowCtx, type TimelineWorkEntry } from "./timelineContexts";
import { ToolOutputViewer } from "./workEntry/ToolOutputViewer";
import { WorkEntryExpandedContent } from "./workEntry/WorkEntryExpandedContent";
import { WorkEntryIconSvg } from "./workEntry/WorkEntryIcon";
import {
  buildToolCallExpandedBody,
  liveOutputPreview,
  stopRowToggle,
  toolWorkEntryHeading,
  workEntryFilePreview,
  workEntryIconName,
  workEntryPreview,
  workEntryRawCommand,
  workToneIcon,
} from "./workEntry/workEntryHelpers";

export { ToolOutputViewer };

/**
 * The icon and sentence for a call to one of Solla's own MCP tools, naming the
 * chat it acted on when this client knows that chat.
 */
function useSollaToolPresentation(
  workEntry: Pick<TimelineWorkEntry, "sollaTool" | "sollaMessage">,
  threadRef: ScopedThreadRef | null | undefined,
): {
  readonly description: SollaToolDescription | null;
  readonly targetRef: ScopedThreadRef | null;
  readonly targetTitle: string | null;
} {
  const call = workEntry.sollaTool ?? null;
  const target =
    workEntry.sollaMessage?.target ?? (call === null ? null : sollaToolChatTarget(call));
  const targetEnvironmentId = target?.environmentId ?? threadRef?.environmentId ?? null;
  const targetThreadId = target?.threadId ?? null;
  const targetRef = useMemo<ScopedThreadRef | null>(
    () =>
      targetEnvironmentId !== null && targetThreadId !== null
        ? {
            environmentId: targetEnvironmentId as EnvironmentId,
            threadId: targetThreadId as ThreadId,
          }
        : null,
    [targetEnvironmentId, targetThreadId],
  );
  const resolvedTitle = useThreadTitle(targetRef);
  const targetTitle = resolvedTitle ?? workEntry.sollaMessage?.fallbackTargetTitle ?? null;
  const description = useMemo(
    () => (call === null ? null : describeSollaToolCall(call, { chatTitle: targetTitle })),
    [call, targetTitle],
  );
  return { description, targetRef, targetTitle };
}

export const SimpleWorkEntryRow = memo(function SimpleWorkEntryRow(props: {
  workEntry: TimelineWorkEntry;
  workspaceRoot: string | undefined;
}) {
  const { workEntry, workspaceRoot } = props;
  const activity = use(TimelineRowActivityCtx);
  const ctx = use(TimelineRowCtx);
  const panelThreadRef = useRightPanelOwnerRef(ctx.threadRef);
  const images = useMemo(() => collectWorkLogImages([workEntry]), [workEntry]);
  const [expanded, setExpanded] = useState(false);
  const [outputViewerOpen, setOutputViewerOpen] = useState(false);
  const [loadedContent, setLoadedContent] = useState<OrchestrationThreadActivityContent | null>(
    null,
  );
  const [loadingFullContent, setLoadingFullContent] = useState(false);
  const [fullContentAttempted, setFullContentAttempted] = useState(false);
  const loadActivityContent = useAtomCommand(loadThreadActivityContent, { reportFailure: false });
  const handleOpenFullOutput = useCallback(() => setOutputViewerOpen(true), []);
  const handleCollapse = useCallback(() => setExpanded(false), []);
  const {
    description: sollaDescription,
    targetRef: sollaTargetRef,
    targetTitle: sollaTargetTitle,
  } = useSollaToolPresentation(workEntry, ctx.threadRef);
  const sollaMessage = workEntry.sollaMessage ?? null;
  const navigateToChat = useNavigateToChat(panelThreadRef ?? null);
  const sollaTargetEnvironment = useEnvironment(sollaTargetRef?.environmentId ?? null);
  const canOpenSollaChat =
    sollaMessage !== null &&
    sollaTargetRef !== null &&
    sollaTargetEnvironment !== null &&
    (ctx.threadRef === null ||
      sollaTargetRef.environmentId !== ctx.threadRef.environmentId ||
      sollaTargetRef.threadId !== ctx.threadRef.threadId);
  const fullOutputActivityId = workEntry.fullOutputSourceActivityId ?? workEntry.id;
  const fullOutputRevision = `${fullOutputActivityId}:${workEntry.sourceActivityKind ?? ""}:${workEntry.createdAt}`;
  const isDetailOpen = expanded || outputViewerOpen;

  // Reset cached on-demand output when a task row updates in place (e.g.
  // task.progress -> task.completed) so an already-open viewer fetches the final output.
  useEffect(() => {
    setLoadedContent(null);
    setFullContentAttempted(false);
  }, [fullOutputRevision]);

  // Fetch full activity output only while this row or its viewer is open, and
  // drop it immediately on collapse/close so full outputs never sit in RAM.
  useEffect(() => {
    if (!isDetailOpen) {
      setLoadedContent(null);
      setLoadingFullContent(false);
      setFullContentAttempted(false);
      return;
    }
    if (
      workEntry.hasFullOutput !== true ||
      loadedContent !== null ||
      fullContentAttempted ||
      ctx.activeThreadEnvironmentId === null ||
      ctx.threadRef === null
    ) {
      return;
    }
    let cancelled = false;
    setLoadingFullContent(true);
    void loadActivityContent({
      environmentId: ctx.activeThreadEnvironmentId,
      input: {
        threadId: ctx.threadRef.threadId,
        activityId: EventId.make(fullOutputActivityId),
      },
    })
      .then((result) => {
        if (cancelled) return;
        if (result._tag === "Success" && Option.isSome(result.value)) {
          setLoadedContent(result.value.value);
        }
      })
      .finally(() => {
        if (cancelled) return;
        setLoadingFullContent(false);
        setFullContentAttempted(true);
      });
    return () => {
      cancelled = true;
    };
  }, [
    ctx.activeThreadEnvironmentId,
    ctx.threadRef,
    fullContentAttempted,
    fullOutputActivityId,
    fullOutputRevision,
    isDetailOpen,
    loadActivityContent,
    loadedContent,
    workEntry.hasFullOutput,
  ]);
  const isInlineReasoning =
    workEntry.sourceActivityKind === "reasoning.updated" &&
    workEntry.label.trim().toLowerCase() === "thinking";
  if (isInlineReasoning) {
    const thought = workEntry.detail?.trim();
    if (!thought) return null;
    return (
      <p className="px-1 py-0.5 whitespace-pre-wrap text-[12px] leading-5 text-muted-foreground">
        {thought}
      </p>
    );
  }
  const iconConfig = workToneIcon(workEntry.tone);
  const showWarningIndicator = workEntry.sourceActivityKind === "runtime.warning";
  // A red X reads as "this failed and your turn stopped". A runtime.warning is
  // a degradation the run continued through, and its heading is already
  // text-warning — so the icon matches it instead of contradicting it.
  const entryIconName = showWarningIndicator ? "circle-alert" : workEntryIconName(workEntry);
  // Solla's own tools say what they did ("Read Atlas") instead of the
  // transport ("MCP tool call · mcp__t3-code__workspace_consult: {…}"); the raw
  // call stays in the expanded body.
  const sollaIcon =
    sollaDescription !== null && !showWarningIndicator && entryIconName !== "minus"
      ? sollaDescription.icon
      : null;
  const heading = sollaDescription?.heading ?? toolWorkEntryHeading(workEntry);
  const filePreview =
    sollaDescription !== null ? null : workEntryFilePreview(workEntry, workspaceRoot);
  const rawPreview =
    sollaMessage !== null
      ? null
      : sollaDescription !== null
        ? (sollaDescription.detail ?? null)
        : workEntryPreview(workEntry, workspaceRoot);
  const preview =
    rawPreview &&
    normalizeCompactToolLabel(rawPreview).toLowerCase() ===
      normalizeCompactToolLabel(heading).toLowerCase()
      ? null
      : rawPreview;
  const isProseTaskPreview =
    sollaDescription === null &&
    !workEntry.command &&
    (workEntry.changedFiles?.length ?? 0) === 0 &&
    workEntry.outputFormat !== "plain" &&
    (workEntry.sourceActivityKind === "task.completed" ||
      workEntry.sourceActivityKind === "task.progress" ||
      workEntry.outputFormat === "markdown");
  const displayPreview =
    preview && isProseTaskPreview ? stripInlineMarkdownPreview(preview) || preview : preview;
  const displayText = displayPreview ? `${heading} - ${displayPreview}` : heading;
  const fileChangeDiff = workEntry.fileChangeDiff ?? null;
  const isFileChangeEntry =
    workEntry.itemType === "file_change" || workEntry.requestKind === "file-change";
  const expandedBody = buildToolCallExpandedBody(
    workEntry,
    workspaceRoot,
    loadedContent?.content ?? null,
  );
  const hasLeadingStructuredBlock =
    workEntry.tokenOptimizer !== undefined ||
    (workEntry.itemType === "mcp_tool_call" && workEntry.toolData !== undefined) ||
    workEntry.sollaTool !== undefined ||
    Boolean(workEntry.command?.trim()) ||
    Boolean(workEntryRawCommand(workEntry)?.trim()) ||
    (workEntry.changedFiles?.length ?? 0) > 0;
  const renderOutputAsMarkdown =
    !hasLeadingStructuredBlock &&
    expandedBody !== null &&
    shouldRenderActivityOutputAsMarkdown({
      outputFormat: loadedContent?.format ?? workEntry.outputFormat,
      sourceActivityKind: workEntry.sourceActivityKind,
      content: expandedBody,
    });
  const canExpand =
    sollaMessage !== null ||
    expandedBody !== null ||
    workEntry.hasFullOutput === true ||
    images.length > 0 ||
    fileChangeDiff !== null ||
    isFileChangeEntry;
  const singleEditableFilePath =
    fileChangeDiff !== null
      ? fileChangeDiff.files.length === 1 && fileChangeDiff.files[0]?.kind !== "delete"
        ? fileChangeDiff.files[0]?.path
        : undefined
      : workEntry.itemType === "file_change" && workEntry.changedFiles?.length === 1
        ? workEntry.changedFiles[0]
        : undefined;
  const singleWorkspaceFileTarget = singleEditableFilePath
    ? resolveWorkspaceRelativeFilePath(singleEditableFilePath, workspaceRoot)
    : null;
  const showFailedIndicator = workEntryIndicatesToolFailure(workEntry);
  const hasMeaningfulExtraToolOutput = Boolean(
    showFailedIndicator ||
    workEntry.hasFullOutput ||
    workEntry.fullOutput?.trim() ||
    (workEntry.detail?.trim() &&
      workEntry.detail.trim() !== singleEditableFilePath &&
      workEntry.detail.trim() !== preview),
  );
  const showDestructiveRowStyle =
    showFailedIndicator &&
    (workEntry.sourceActivityKind === "runtime.error" || !workLogEntryIsToolLike(workEntry));
  // The leading glyph sits in a small raised tile so a row reads as a card
  // header even before its body is expanded.
  const iconWrapperClass = cn(
    "flex size-6 shrink-0 items-center justify-center rounded-md bg-surface-tile border border-[var(--line)]",
    showWarningIndicator
      ? "text-warning"
      : showDestructiveRowStyle
        ? "text-destructive"
        : workEntry.tone === "tool" || showFailedIndicator
          ? "text-muted-foreground"
          : iconConfig.className,
  );
  const headingClass = showWarningIndicator
    ? "font-semibold text-warning"
    : showDestructiveRowStyle
      ? "font-semibold text-destructive"
      : "font-semibold text-foreground";
  const turnSettled = !activity.activeTurnInProgress;
  const showNeutralIndicator = !turnSettled && workEntryIndicatesToolNeutralStatus(workEntry);
  const showStoppedIndicator = workEntry.toolLifecycleStatus === "stopped";
  const stoppedIndicator = showStoppedIndicator ? (
    <span
      className="shrink-0 text-micro text-muted-foreground"
      aria-label={
        workEntry.pausedForQueuedMessage
          ? "Task paused for your queued message"
          : "Task stopped before completion"
      }
    >
      {workEntry.pausedForQueuedMessage ? "Paused" : "Stopped"}
    </span>
  ) : null;
  const showSuccessIndicator =
    !showStoppedIndicator &&
    (workEntryIndicatesToolSuccess(workEntry) ||
      (turnSettled && workEntryIndicatesToolNeutralStatus(workEntry)));
  // A command still running shows the last lines it printed under its row,
  // so a long build is not a silent "Run command" until it ends.
  // Only for the turn that is running: a command a follow-up cut off never
  // reports an end, and its last lines must not sit there looking live.
  const liveOutput =
    !expanded &&
    !turnSettled &&
    workEntry.toolLifecycleStatus === "inProgress" &&
    workEntry.turnId != null &&
    workEntry.turnId === activity.latestTurnId
      ? liveOutputPreview(workEntry.liveOutput)
      : null;
  const rowToggleProps = canExpand
    ? {
        role: "button" as const,
        "aria-expanded": expanded,
        tabIndex: 0 as const,
        "aria-label": displayText,
        "data-no-press-scale": "" as const,
        onClick: () => setExpanded((v) => !v),
        onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            setExpanded((v) => !v);
          }
        },
      }
    : {};

  return (
    <>
      <div
        className={cn(
          "flex flex-col rounded-[10px] border border-[var(--line)] bg-surface-row px-2.5 py-1.5 transition-colors",
          canExpand &&
            "cursor-pointer hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        )}
        {...rowToggleProps}
      >
        <div className="flex select-none items-center gap-1.5 transition-[opacity,translate] duration-200">
          <span
            className={iconWrapperClass}
            {...(workEntry.sourceActivityKind === "token-optimizer.applied"
              ? { title: "Optimized", "aria-label": "Optimized" }
              : {})}
          >
            {sollaIcon !== null ? (
              <SollaToolIconSvg
                icon={sollaIcon}
                className="block size-3.5 shrink-0 stroke-[1.8] opacity-80"
              />
            ) : (
              <WorkEntryIconSvg
                name={entryIconName}
                className="block size-3.5 shrink-0 stroke-[1.8] opacity-80"
              />
            )}
          </span>
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <div className="min-w-0 flex-1 overflow-hidden">
              {filePreview && preview ? (
                <div className="flex h-6 min-w-0 w-full flex-nowrap items-center gap-x-2 overflow-hidden text-[12.5px] leading-6">
                  <span className="flex shrink-0 items-center gap-2">
                    <span className={cn("shrink-0 whitespace-nowrap", headingClass)}>
                      {heading}
                    </span>
                    {stoppedIndicator}
                  </span>
                  <span
                    title={filePreview.fullDisplayPath}
                    data-work-file-preview="true"
                    className="inline-flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden rounded-md bg-surface-tile px-1.5 py-px font-mono text-caption leading-5 text-gold-700 dark:text-gold-300/85"
                  >
                    <span className="shrink-0 max-w-full truncate font-medium">
                      {filePreview.fileName}
                    </span>
                    {filePreview.extraFileCount > 0 ? (
                      <span className="shrink-0 text-micro opacity-80">
                        +{filePreview.extraFileCount} more
                      </span>
                    ) : null}
                    {filePreview.directory ? (
                      <span className="min-w-0 truncate text-[10.5px] opacity-60">
                        {filePreview.directory}
                      </span>
                    ) : null}
                  </span>
                </div>
              ) : (
                /* One visible line: a preview that can't have half the row wraps to
                  the clipped second line rather than shrinking to an empty sliver. */
                <p className="flex h-6 min-w-0 w-full flex-wrap content-start items-center gap-x-2 overflow-hidden text-[12.5px] leading-6">
                  <span className="flex min-w-0 max-w-full items-center gap-2">
                    <span className={cn("min-w-0 shrink truncate", headingClass)}>{heading}</span>
                    {stoppedIndicator}
                  </span>
                  {displayPreview &&
                    (sollaDescription !== null || isProseTaskPreview ? (
                      // What the call or subagent was about, as words rather than code.
                      <span className="min-w-0 grow basis-[calc(50%-0.25rem)] truncate text-[12px] leading-5 text-muted-foreground">
                        {displayPreview}
                      </span>
                    ) : (
                      <span className="min-w-0 grow basis-[calc(50%-0.25rem)] truncate rounded-md bg-surface-tile px-1.5 py-px font-mono text-caption leading-5 text-gold-700 dark:text-gold-300/85">
                        {displayPreview}
                      </span>
                    ))}
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1 text-muted-foreground">
              {fileChangeDiff && hasNonZeroStat(fileChangeDiff) ? (
                <DiffStatLabel
                  additions={fileChangeDiff.additions}
                  deletions={fileChangeDiff.deletions}
                  layout="inline"
                  className="mr-0.5 text-caption"
                />
              ) : fileChangeDiff?.noChanges ? (
                <span className="mr-0.5 shrink-0 font-mono text-micro text-muted-foreground">
                  0 changes
                </span>
              ) : null}
              {canOpenSollaChat && sollaTargetRef ? (
                <button
                  type="button"
                  aria-label={sollaTargetTitle ? `Go to ${sollaTargetTitle}` : "Go to chat"}
                  className="relative inline-flex min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--line)] bg-surface-tile px-1.5 text-caption font-medium text-foreground/85 transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:border-ring/60 hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onPointerDown={stopRowToggle}
                  onClick={(event) => {
                    event.stopPropagation();
                    navigateToChat(sollaTargetRef);
                  }}
                >
                  <span>Open chat</span>
                  <ArrowUpRightIcon className="size-3 shrink-0 opacity-75" aria-hidden />
                </button>
              ) : null}
              {singleWorkspaceFileTarget && panelThreadRef ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-label={`Open ${singleWorkspaceFileTarget.relativePath} in editor`}
                        className="relative flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onPointerDown={stopRowToggle}
                        onClick={(event) => {
                          event.stopPropagation();
                          useRightPanelStore
                            .getState()
                            .openFile(
                              panelThreadRef,
                              singleWorkspaceFileTarget.relativePath,
                              singleWorkspaceFileTarget.line ?? undefined,
                            );
                        }}
                      />
                    }
                  >
                    <FileCodeIcon className="size-3 shrink-0" aria-hidden />
                  </TooltipTrigger>
                  <TooltipPopup>Open in file editor</TooltipPopup>
                </Tooltip>
              ) : null}
              <span
                className="flex size-4 shrink-0 items-center justify-center"
                aria-hidden={!canExpand}
              >
                {canExpand ? (
                  <ChevronDownIcon
                    className={cn(
                      "size-3 shrink-0 opacity-70 transition-transform duration-200",
                      expanded && "rotate-180",
                    )}
                    aria-hidden
                  />
                ) : null}
              </span>
              <span className="flex size-4 shrink-0 items-center justify-center">
                {showFailedIndicator ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span
                          className="flex size-4 items-center justify-center"
                          aria-label="Tool call failed"
                        />
                      }
                    >
                      <XIcon className="block size-3 shrink-0 text-destructive" aria-hidden />
                    </TooltipTrigger>
                    <TooltipPopup>Failed</TooltipPopup>
                  </Tooltip>
                ) : showSuccessIndicator ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={<span className="flex size-4 items-center justify-center" />}
                    >
                      <span className="inline-flex size-4 items-center justify-center text-ok">
                        <CheckIcon
                          className="block size-3.5 shrink-0 stroke-current"
                          stroke="currentColor"
                          strokeWidth={2.25}
                          aria-hidden
                        />
                      </span>
                    </TooltipTrigger>
                    <TooltipPopup>Completed</TooltipPopup>
                  </Tooltip>
                ) : showNeutralIndicator ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={<span className="flex size-4 items-center justify-center" />}
                    >
                      <MinusIcon className="block size-3 shrink-0 opacity-70" aria-hidden />
                    </TooltipTrigger>
                    <TooltipPopup>Empty</TooltipPopup>
                  </Tooltip>
                ) : null}
              </span>
            </div>
          </div>
        </div>
        {liveOutput !== null ? (
          // Anchored to its last line: a wrapped line pushes the oldest one out
          // of view, never the newest.
          <div className="mt-1 ms-7 flex max-h-[6.75rem] flex-col justify-end overflow-hidden border-s border-border ps-3">
            <pre className="shrink-0 whitespace-pre-wrap break-words font-mono text-caption leading-[1.125rem] text-muted-foreground">
              {liveOutput}
            </pre>
          </div>
        ) : null}
        {!expanded && sollaMessage !== null ? (
          <div className="mt-1.5 ms-7 min-w-0 border-s-2 border-[var(--line)] ps-2.5">
            <p className="line-clamp-2 whitespace-pre-line break-words text-[12px] leading-[1.45] text-foreground/80">
              {sollaMessage.body}
            </p>
            {sollaMessage.reply ? (
              <p className="mt-1 line-clamp-1 text-[11.5px] leading-snug text-muted-foreground">
                <span className="font-medium text-foreground/70">Reply: </span>
                {sollaMessage.reply}
              </p>
            ) : null}
          </div>
        ) : null}
        {!expanded && images.length > 0 ? (
          <div className="ms-7 min-w-0">
            <CollapsedWorkLogImages
              images={images}
              environmentId={ctx.activeThreadEnvironmentId}
              threadId={ctx.threadRef?.threadId ?? null}
              onImageOpen={ctx.onOpenTimelineImage}
              onImageUnavailable={ctx.onMarkImageUnavailable}
            />
          </div>
        ) : null}
        {expanded ? (
          <WorkEntryExpandedContent
            workEntry={workEntry}
            workspaceRoot={workspaceRoot}
            panelThreadRef={panelThreadRef}
            expandedBody={expandedBody}
            loadedContent={loadedContent}
            loadingFullContent={loadingFullContent}
            renderOutputAsMarkdown={renderOutputAsMarkdown}
            canExpand={canExpand}
            isFileChangeEntry={isFileChangeEntry}
            showFailedIndicator={showFailedIndicator}
            hasMeaningfulExtraToolOutput={hasMeaningfulExtraToolOutput}
            onCollapse={handleCollapse}
            onOpenFullOutput={handleOpenFullOutput}
          />
        ) : null}
      </div>
      {/* Beside the row, not inside it: a click in the viewer must not reach
        the row's own toggle. Mounted only while open. */}
      {outputViewerOpen && (expandedBody || loadingFullContent) ? (
        <ToolOutputViewer
          heading={heading}
          preview={displayPreview}
          output={expandedBody ?? ""}
          loading={loadingFullContent && loadedContent === null}
          truncated={loadedContent?.truncated === true}
          renderAsMarkdown={renderOutputAsMarkdown}
          markdownCwd={ctx.markdownCwd}
          threadRef={ctx.threadRef}
          skills={ctx.skills}
          onClose={() => setOutputViewerOpen(false)}
        />
      ) : null}
    </>
  );
});
