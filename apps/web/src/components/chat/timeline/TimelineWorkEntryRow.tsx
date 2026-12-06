import {
  collectWorkLogImages,
  workLogImageId,
} from "@t3tools/client-runtime/state/work-log-images";
import { CollapsedWorkLogImages } from "../CollapsedWorkLogImages";
import {
  EventId,
  type EnvironmentId,
  type OrchestrationThreadActivityContent,
  type ScopedThreadRef,
  type ServerProviderSkill,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  memo,
  use,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import {
  describeSollaToolCall,
  sollaToolChatTarget,
  type SollaToolDescription,
} from "@t3tools/shared/sollaToolCall";
import { SollaToolIconSvg } from "../SollaToolIcon";
import { useThreadTitle } from "../../../state/entities";
import {
  workEntryIndicatesToolFailure,
  workEntryIndicatesToolNeutralStatus,
  workEntryIndicatesToolSuccess,
  workLogEntryIsToolLike,
} from "../../../session-logic";
import ChatMarkdown from "../../ChatMarkdown";
import {
  shouldRenderActivityOutputAsMarkdown,
  shouldShowToolOutputPreview,
  stripInlineMarkdownPreview,
} from "@t3tools/client-runtime/state/thread-activity";
import {
  ArrowUpRightIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  EyeIcon,
  FileCodeIcon,
  FileSearchIcon,
  GlobeIcon,
  HammerIcon,
  LoaderCircleIcon,
  Maximize2Icon,
  MessageCircleIcon,
  MinusIcon,
  MouseIcon,
  SquarePenIcon,
  TerminalIcon,
  WrenchIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import {
  previewComputerControlAction,
  previewComputerControlHeading,
} from "@t3tools/shared/previewComputerControl";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { MessageCopyButton } from "../MessageCopyButton";
import { normalizeCompactToolLabel } from "../MessagesTimeline.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { cn } from "~/lib/utils";
import { resolveReadImagePreview } from "@t3tools/client-runtime/state/read-image-preview";
import {
  displayAssetThumbnailUrl,
  useAssetUrlState,
  withAssetRevision,
} from "../../../assets/assetUrls";
import { useOpenInPreferredEditor } from "../../../editorPreferences";
import { readLocalApi } from "../../../localApi";
import { serverEnvironment } from "../../../state/server";
import { loadThreadActivityContent } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useEnvironment } from "../../../state/environments";
import { useRightPanelStore } from "../../../rightPanelStore";
import { useRightPanelOwnerRef } from "../../../rightPanelOwner";
import { useNavigateToChat } from "../../../lib/chatNavigation";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { revealInFileExplorerLabel } from "../../preview/fileExplorerLabel";
import { resolveLinkedFileAbsolutePath, resolveLocalFileFallback } from "../linkedFileBehavior";

import { DiffStatLabel, hasNonZeroStat } from "../DiffStatLabel";
import { WorkEntryEmptyFileChangeCard, WorkEntryFileChangeDiff } from "../WorkEntryFileChangeDiff";
import { splitDisplayFilePath } from "../../../lib/toolChangeDiff";
import {
  formatWorkspaceRelativePath,
  resolveWorkspaceRelativeFilePath,
} from "../../../filePathDisplay";

import {
  rememberDrawnImage,
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineWorkEntry,
} from "./timelineContexts";

type WorkEntryIconName =
  | "bot"
  | "check"
  | "circle-alert"
  | "eye"
  | "file-search"
  | "globe"
  | "hammer"
  | "message-circle"
  | "mouse"
  | "minus"
  | "square-pen"
  | "terminal"
  | "wrench"
  | "x"
  | "zap";

function WorkEntryIconSvg({ name, className }: { name: WorkEntryIconName; className: string }) {
  switch (name) {
    case "bot":
      return <BotIcon className={className} aria-hidden />;
    case "check":
      return <CheckIcon className={className} aria-hidden />;
    case "minus":
      return <MinusIcon className={className} aria-hidden />;
    case "circle-alert":
      return <CircleAlertIcon className={className} aria-hidden />;
    case "eye":
      return <EyeIcon className={className} aria-hidden />;
    case "file-search":
      return <FileSearchIcon className={className} aria-hidden />;
    case "globe":
      return <GlobeIcon className={className} aria-hidden />;
    case "hammer":
      return <HammerIcon className={className} aria-hidden />;
    case "message-circle":
      return <MessageCircleIcon className={className} aria-hidden />;
    case "mouse":
      return <MouseIcon className={className} aria-hidden />;
    case "square-pen":
      return <SquarePenIcon className={className} aria-hidden />;
    case "terminal":
      return <TerminalIcon className={className} aria-hidden />;
    case "wrench":
      return <WrenchIcon className={className} aria-hidden />;
    case "x":
      return <XIcon className={className} aria-hidden />;
    case "zap":
      return <ZapIcon className={className} aria-hidden />;
  }
}

function workToneIcon(tone: TimelineWorkEntry["tone"]): {
  iconName: WorkEntryIconName;
  className: string;
} {
  if (tone === "error") {
    return {
      iconName: "circle-alert",
      className: "text-foreground/92",
    };
  }
  if (tone === "thinking") {
    return {
      iconName: "bot",
      className: "text-foreground/92",
    };
  }
  if (tone === "info") {
    return {
      iconName: "check",
      className: "text-muted-foreground",
    };
  }
  return {
    iconName: "zap",
    className: "text-foreground/92",
  };
}

interface WorkEntryFilePreview {
  readonly fileName: string;
  readonly directory: string | null;
  readonly extraFileCount: number;
  readonly fullDisplayPath: string;
}

const FILE_TOOL_HEADING_PATTERN = /^(?:read|view|edit|write|create|delete)\s+file$/i;

function workEntryFilePreview(
  workEntry: Pick<
    TimelineWorkEntry,
    "detail" | "command" | "changedFiles" | "itemType" | "requestKind" | "toolTitle" | "label"
  >,
  workspaceRoot: string | undefined,
): WorkEntryFilePreview | null {
  if (workEntry.command) return null;
  if ((workEntry.changedFiles?.length ?? 0) > 0) {
    const [firstPath] = workEntry.changedFiles ?? [];
    if (!firstPath) return null;
    const displayPath = formatWorkspaceRelativePath(firstPath, workspaceRoot);
    const split = splitDisplayFilePath(displayPath);
    if (!split.fileName) return null;
    return {
      fileName: split.fileName,
      directory: split.directory,
      extraFileCount: Math.max(0, (workEntry.changedFiles?.length ?? 1) - 1),
      fullDisplayPath: displayPath,
    };
  }
  const detail = workEntry.detail?.trim();
  if (!detail || detail.includes("\n")) return null;
  const heading = normalizeCompactToolLabel(workEntry.toolTitle ?? workEntry.label);
  const looksLikeFileTool =
    workEntry.itemType === "file_change" ||
    workEntry.requestKind === "file-change" ||
    workEntry.requestKind === "file-read" ||
    FILE_TOOL_HEADING_PATTERN.test(heading);
  if (!looksLikeFileTool || (!detail.includes("/") && !detail.includes("\\"))) {
    return null;
  }
  const displayPath = formatWorkspaceRelativePath(detail, workspaceRoot);
  const split = splitDisplayFilePath(displayPath);
  if (!split.fileName) return null;
  return {
    fileName: split.fileName,
    directory: split.directory,
    extraFileCount: 0,
    fullDisplayPath: displayPath,
  };
}

function workEntryPreview(
  workEntry: Pick<TimelineWorkEntry, "detail" | "command" | "changedFiles">,
  workspaceRoot: string | undefined,
) {
  if (workEntry.command) return workEntry.command;
  if ((workEntry.changedFiles?.length ?? 0) === 0) return workEntry.detail ?? null;
  const [firstPath] = workEntry.changedFiles ?? [];
  if (!firstPath) return null;
  const displayPath = formatWorkspaceRelativePath(firstPath, workspaceRoot);
  return workEntry.changedFiles!.length === 1
    ? displayPath
    : `${displayPath} +${workEntry.changedFiles!.length - 1} more`;
}

function workEntryRawCommand(
  workEntry: Pick<TimelineWorkEntry, "command" | "rawCommand">,
): string | null {
  const rawCommand = workEntry.rawCommand?.trim();
  if (!rawCommand || !workEntry.command) {
    return null;
  }
  return rawCommand === workEntry.command.trim() ? null : rawCommand;
}

function buildToolCallExpandedBody(
  workEntry: TimelineWorkEntry,
  workspaceRoot: string | undefined,
  loadedFullContent?: string | null,
): string | null {
  const blocks: string[] = [];
  const pushUnique = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && !blocks.includes(trimmed)) {
      blocks.push(trimmed);
    }
  };
  if (workEntry.tokenOptimizer) {
    const optimized = workEntry.tokenOptimizer;
    pushUnique(
      [
        `${optimized.compressedChars.toLocaleString()} characters rendered across ${optimized.pageCount.toLocaleString()} ${optimized.pageCount === 1 ? "page" : "pages"}`,
        optimized.estimatedTextTokens !== undefined
          ? `Text baseline: ~${optimized.estimatedTextTokens.toLocaleString()} tokens`
          : null,
        optimized.estimatedImageTokens !== undefined
          ? `Image input: ~${optimized.estimatedImageTokens.toLocaleString()} tokens`
          : null,
        optimized.estimatedNativeTokens !== undefined
          ? `Optimizer framing: ~${optimized.estimatedNativeTokens.toLocaleString()} tokens`
          : null,
        optimized.estimatedTokensSaved !== undefined
          ? `Estimated saved: ~${optimized.estimatedTokensSaved.toLocaleString()} tokens`
          : null,
      ]
        .filter((line): line is string => line !== null)
        .join("\n"),
    );
  }
  if (workEntry.itemType === "mcp_tool_call" && workEntry.toolData !== undefined) {
    // When full uncapped MCP output has been loaded on demand, omit the inline
    // capped `result` copy from the MCP metadata header so it isn't duplicated.
    if (
      loadedFullContent &&
      workEntry.toolData !== null &&
      typeof workEntry.toolData === "object" &&
      !Array.isArray(workEntry.toolData) &&
      "result" in workEntry.toolData
    ) {
      const { result: _cappedResult, ...mcpMeta } = workEntry.toolData as Record<string, unknown>;
      if (Object.keys(mcpMeta).length > 0) {
        pushUnique(`MCP call\n${JSON.stringify(mcpMeta, null, 2)}`);
      }
    } else {
      pushUnique(`MCP call\n${JSON.stringify(workEntry.toolData, null, 2)}`);
    }
  } else if (workEntry.sollaTool) {
    const { tool, args } = workEntry.sollaTool;
    pushUnique(args === null ? tool : `${tool}\n${JSON.stringify(args, null, 2)}`);
  }
  const raw = workEntryRawCommand(workEntry);
  if (raw?.trim()) {
    pushUnique(raw);
  } else if (workEntry.command?.trim()) {
    pushUnique(workEntry.command);
  }
  pushUnique(loadedFullContent ?? workEntry.fullOutput ?? workEntry.detail);
  const changedFiles = workEntry.changedFiles ?? [];
  if (changedFiles.length > 0) {
    pushUnique(
      changedFiles
        .map((filePath) => formatWorkspaceRelativePath(filePath, workspaceRoot))
        .join("\n"),
    );
  }
  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

function workEntryIconName(workEntry: TimelineWorkEntry): WorkEntryIconName {
  if (workEntry.toolLifecycleStatus === "stopped") return "minus";
  if (workEntry.sourceActivityKind === "token-optimizer.applied") {
    return "zap";
  }
  if (
    workEntry.sourceActivityKind === "user-input.requested" ||
    workEntry.sourceActivityKind === "user-input.resolved" ||
    workEntry.sourceActivityKind === "user-input.auto-answered"
  ) {
    return "message-circle";
  }
  if (workEntry.requestKind === "command") return "terminal";
  if (workEntry.requestKind === "file-read") return "eye";
  if (workEntry.requestKind === "file-change") return "square-pen";

  if (workEntry.itemType === "command_execution" || workEntry.command) {
    return "terminal";
  }
  if (workEntry.itemType === "file_change" || (workEntry.changedFiles?.length ?? 0) > 0) {
    return "square-pen";
  }
  if (
    normalizeCompactToolLabel(workEntry.toolTitle ?? workEntry.label).toLowerCase() ===
    "searched files"
  ) {
    return "file-search";
  }
  if (workEntry.itemType === "web_search") return "globe";
  if (workEntry.itemType === "image_view") return "eye";
  if (
    previewComputerControlAction({
      ...(workEntry.toolTitle !== undefined ? { toolTitle: workEntry.toolTitle } : {}),
      toolData: workEntry.toolData,
    }) !== null
  ) {
    return "mouse";
  }

  switch (workEntry.itemType) {
    case "mcp_tool_call":
      return "wrench";
    case "dynamic_tool_call":
    case "collab_agent_tool_call":
      return "hammer";
  }

  return workToneIcon(workEntry.tone).iconName;
}

function capitalizePhrase(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return value;
  }
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
}

function toolWorkEntryHeading(workEntry: TimelineWorkEntry): string {
  // The built-in Preview MCP tools are the agent driving the user's browser;
  // "t3-code · preview_click" describes the transport, not the act.
  const computerControlAction = previewComputerControlAction({
    ...(workEntry.toolTitle !== undefined ? { toolTitle: workEntry.toolTitle } : {}),
    toolData: workEntry.toolData,
  });
  if (computerControlAction !== null) {
    return previewComputerControlHeading(computerControlAction);
  }
  if (!workEntry.toolTitle) {
    return capitalizePhrase(normalizeCompactToolLabel(workEntry.label));
  }
  return capitalizePhrase(normalizeCompactToolLabel(workEntry.toolTitle));
}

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

const stopRowToggle = (e: { stopPropagation: () => void }) => e.stopPropagation();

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
      className="shrink-0 text-[10px] text-muted-foreground"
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
                    className="inline-flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden rounded-md bg-surface-tile px-1.5 py-px font-mono text-[11px] leading-5 text-gold-700 dark:text-gold-300/85"
                  >
                    <span className="shrink-0 max-w-full truncate font-medium">
                      {filePreview.fileName}
                    </span>
                    {filePreview.extraFileCount > 0 ? (
                      <span className="shrink-0 text-[10px] opacity-80">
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
                      <span className="min-w-0 grow basis-[calc(50%-0.25rem)] truncate rounded-md bg-surface-tile px-1.5 py-px font-mono text-[11px] leading-5 text-gold-700 dark:text-gold-300/85">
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
                  className="mr-0.5 text-[11px]"
                />
              ) : fileChangeDiff?.noChanges ? (
                <span className="mr-0.5 shrink-0 font-mono text-[10px] text-muted-foreground">
                  0 changes
                </span>
              ) : null}
              {canOpenSollaChat && sollaTargetRef ? (
                <button
                  type="button"
                  aria-label={sollaTargetTitle ? `Go to ${sollaTargetTitle}` : "Go to chat"}
                  className="relative inline-flex min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--line)] bg-surface-tile px-1.5 text-[11px] font-medium text-foreground/85 transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:border-ring/60 hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
            <pre className="shrink-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.125rem] text-muted-foreground">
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
        {expanded && workEntry.readImagePath ? (
          <ToolReadImagePreview
            path={workEntry.readImagePath}
            revision={workEntry.id}
            sourceActivityId={workEntry.readImageSourceActivityId ?? workEntry.id}
            inlineSrc={workEntry.readImageInlineSrc}
            attachmentId={workEntry.readImageAttachmentId}
            workspaceRoot={workspaceRoot}
          />
        ) : null}
        {expanded && workEntry.snapshotAttachmentId ? (
          <ToolSnapshotAttachmentPreview attachmentId={workEntry.snapshotAttachmentId} />
        ) : expanded && workEntry.snapshotImageSrc ? (
          <ToolSnapshotImagePreview
            src={workEntry.snapshotImageSrc}
            imageId={workLogImageId.stored(workEntry.id)}
          />
        ) : null}
        {expanded && fileChangeDiff ? (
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
              expandedBody && hasMeaningfulExtraToolOutput ? handleOpenFullOutput : undefined
            }
          />
        ) : expanded && isFileChangeEntry ? (
          <WorkEntryEmptyFileChangeCard
            changedFiles={workEntry.changedFiles ?? []}
            workspaceRoot={workspaceRoot}
            threadRef={panelThreadRef}
            isFailed={showFailedIndicator}
            extraOutput={
              hasMeaningfulExtraToolOutput
                ? (workEntry.fullOutput ?? workEntry.detail ?? null)
                : null
            }
            onOpenFullOutput={
              expandedBody && hasMeaningfulExtraToolOutput ? handleOpenFullOutput : undefined
            }
          />
        ) : expanded && sollaMessage !== null ? (
          <div
            className="mt-1.5 ms-7 cursor-default border-s-2 border-border ps-3 pt-0.5"
            onClick={(event) => {
              event.stopPropagation();
              if (window.getSelection()?.isCollapsed === false) return;
              if (event.target instanceof Element && event.target.closest("button, a, input"))
                return;
              setExpanded(false);
            }}
            onPointerDown={stopRowToggle}
          >
            <div className="max-h-72 cursor-text overflow-auto text-[12.5px] leading-relaxed text-foreground/90 select-text [&_.chat-markdown>*:first-child]:mt-0 [&_.chat-markdown>*:last-child]:mb-0">
              <ChatMarkdown
                text={sollaMessage.body}
                cwd={ctx.markdownCwd}
                threadRef={ctx.threadRef ?? undefined}
                skills={ctx.skills}
              />
            </div>
            {sollaMessage.reply ? (
              <div className="mt-2.5 border-t border-[var(--line)] pt-2">
                <p className="mb-1 text-[10.5px] font-medium tracking-wide text-muted-foreground uppercase">
                  Reply
                </p>
                <div className="max-h-56 cursor-text overflow-auto text-[12px] leading-relaxed text-foreground/85 select-text [&_.chat-markdown>*:first-child]:mt-0 [&_.chat-markdown>*:last-child]:mb-0">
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
                        onClick={() => setOutputViewerOpen(true)}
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
        ) : expanded && canExpand && (expandedBody || loadingFullContent) ? (
          <div
            className="mt-1 ms-7 cursor-default border-s border-border ps-3 pt-0.5"
            onClick={(event) => {
              event.stopPropagation();
              if (window.getSelection()?.isCollapsed === false) return;
              if (event.target instanceof Element && event.target.closest("button, a, input"))
                return;
              setExpanded(false);
            }}
            onPointerDown={stopRowToggle}
          >
            {loadingFullContent && loadedContent === null ? (
              <div className="mb-1 text-[11px] text-muted-foreground">Loading full output…</div>
            ) : null}
            {expandedBody ? (
              renderOutputAsMarkdown ? (
                <div className="max-h-64 cursor-text overflow-auto text-[12px] leading-relaxed text-foreground/90 select-text [&_.chat-markdown>*:first-child]:mt-0 [&_.chat-markdown>*:last-child]:mb-0">
                  <ChatMarkdown
                    text={expandedBody}
                    cwd={ctx.markdownCwd}
                    threadRef={ctx.threadRef ?? undefined}
                    skills={ctx.skills}
                  />
                </div>
              ) : (
                <pre className="max-h-64 cursor-text overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-muted-foreground select-text">
                  {expandedBody}
                </pre>
              )
            ) : null}
            <div className="mt-0.5 flex items-center justify-end gap-0.5">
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
                      onClick={() => setOutputViewerOpen(true)}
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

const LIVE_OUTPUT_PREVIEW_LINES = 6;

/** The last few lines of a running command's output, or null when there are none. */
function liveOutputPreview(liveOutput: string | undefined): string | null {
  const text = liveOutput?.trimEnd();
  if (!text) return null;
  return text.split("\n").slice(-LIVE_OUTPUT_PREVIEW_LINES).join("\n");
}

/** A tool call's whole output in a window large enough to read it. */
export function ToolOutputViewer(props: {
  readonly heading: string;
  readonly preview: string | null;
  readonly output: string;
  readonly loading?: boolean;
  readonly truncated?: boolean;
  readonly renderAsMarkdown?: boolean;
  readonly markdownCwd?: string | undefined;
  readonly threadRef?: ScopedThreadRef | null | undefined;
  readonly skills?: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">> | undefined;
  readonly onClose: () => void;
}) {
  const showPreview = shouldShowToolOutputPreview(props.preview, props.output);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="max-w-4xl">
        <DialogHeader>
          <DialogTitle className="pe-8 text-base">{props.heading}</DialogTitle>
          {showPreview ? (
            <DialogDescription className="truncate font-mono text-xs">
              {props.preview}
            </DialogDescription>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          {props.loading ? (
            <div className="mb-2 text-xs text-muted-foreground">Loading full output…</div>
          ) : null}
          {props.output ? (
            props.renderAsMarkdown ? (
              <div className="text-[13px] leading-relaxed text-foreground/90 select-text [&_.chat-markdown>*:first-child]:mt-0 [&_.chat-markdown>*:last-child]:mb-0">
                <ChatMarkdown
                  text={props.output}
                  cwd={props.markdownCwd}
                  threadRef={props.threadRef ?? undefined}
                  {...(props.skills !== undefined ? { skills: props.skills } : {})}
                />
              </div>
            ) : (
              <pre className="whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-foreground/90 select-text">
                {props.output}
              </pre>
            )
          ) : null}
        </DialogPanel>
        <DialogFooter className={props.truncated ? "sm:justify-between" : undefined}>
          {props.truncated ? (
            <span className="text-xs text-muted-foreground">Showing first 512 KB of output</span>
          ) : null}
          <MessageCopyButton text={props.output} label="Copy output" />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function TokenOptimizerPages(props: {
  readonly attachments: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly revision: string;
}) {
  return (
    <div className="mt-2 grid max-w-2xl grid-cols-1 gap-2 sm:grid-cols-2">
      {props.attachments.map((attachment) => (
        <TokenOptimizerPage key={attachment.id} attachment={attachment} revision={props.revision} />
      ))}
    </div>
  );
}

function TokenOptimizerPage(props: {
  readonly attachment: { readonly id: string; readonly name: string };
  readonly revision: string;
}) {
  const ctx = use(TimelineRowCtx);
  const asset = useAssetUrlState(ctx.activeThreadEnvironmentId, {
    _tag: "attachment",
    attachmentId: props.attachment.id,
  });
  const previewUrl = asset._tag === "Success" ? withAssetRevision(asset.url, props.revision) : null;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const failed = asset._tag === "Failure" || (previewUrl !== null && failedUrl === previewUrl);

  useEffect(() => setFailedUrl(null), [previewUrl]);

  // A page whose picture is gone or undecodable leaves the grid.
  if (failed) return null;
  const canOpen = previewUrl !== null;
  return (
    <button
      type="button"
      className="overflow-hidden rounded-md border border-border bg-black/10 text-left disabled:cursor-default"
      aria-label={`Open optimized page: ${props.attachment.name}`}
      onClick={(event) => {
        event.stopPropagation();
        if (!canOpen || previewUrl === null) return;
        ctx.onOpenTimelineImage(workLogImageId.attachment(props.attachment.id), {
          images: [{ src: previewUrl, name: props.attachment.name }],
          index: 0,
        });
      }}
      onPointerDown={stopRowToggle}
      disabled={!canOpen}
    >
      <span className="flex h-32 w-full items-center justify-center text-muted-foreground">
        {canOpen && previewUrl !== null ? (
          <img
            src={displayAssetThumbnailUrl(previewUrl, "bubble")}
            onLoad={rememberDrawnImage}
            alt={props.attachment.name}
            className="block size-full object-contain"
            loading="lazy"
            decoding="async"
            onError={() => setFailedUrl(previewUrl)}
          />
        ) : (
          <LoaderCircleIcon className="size-4 animate-spin" aria-label="Loading optimized page" />
        )}
      </span>
      <span className="block truncate border-t border-border px-2 py-1 text-[10px] text-muted-foreground">
        {props.attachment.name}
      </span>
    </button>
  );
}

/** A snapshot stored as an attachment: fetched only when its row is opened. */
function ToolSnapshotAttachmentPreview(props: {
  readonly attachmentId: string;
  /** Read images: the file name and gallery id, and what to do once the copy has expired. */
  readonly readImage?: {
    readonly name: string;
    readonly imageId: string;
    readonly onFailed: () => void;
  };
}) {
  const ctx = use(TimelineRowCtx);
  const resource = useMemo(
    () => ({ _tag: "attachment" as const, attachmentId: props.attachmentId }),
    [props.attachmentId],
  );
  const asset = useAssetUrlState(ctx.activeThreadEnvironmentId, resource);
  const imageId = props.readImage?.imageId ?? workLogImageId.attachment(props.attachmentId);
  const onFailed = props.readImage?.onFailed;
  const { onMarkImageUnavailable } = ctx;
  const assetFailed = asset._tag === "Failure";
  useEffect(() => {
    if (!assetFailed) return;
    if (onFailed) {
      onFailed();
    } else {
      onMarkImageUnavailable(imageId);
    }
  }, [assetFailed, imageId, onFailed, onMarkImageUnavailable]);
  if (asset._tag === "Success") {
    return (
      <ToolSnapshotImagePreview
        src={asset.url}
        imageId={imageId}
        {...(props.readImage
          ? { name: props.readImage.name, onFailed: props.readImage.onFailed }
          : {})}
      />
    );
  }
  // Its picture is no longer stored: nothing to show.
  if (asset._tag === "Failure" && !onFailed) return null;
  return (
    <div
      className="mt-1 ms-7 flex h-48 max-w-xl items-center justify-center rounded-lg border border-border bg-background/55 px-4 py-3 text-center text-[11px] text-muted-foreground sm:h-64"
      onClick={stopRowToggle}
      onPointerDown={stopRowToggle}
    >
      <LoaderCircleIcon className="size-4 animate-spin" aria-label="Loading snapshot preview" />
    </div>
  );
}

/** The page a browser snapshot captured. */
function ToolSnapshotImagePreview(props: {
  readonly src: string;
  readonly imageId: string;
  readonly name?: string;
  readonly onFailed?: () => void;
}) {
  const ctx = use(TimelineRowCtx);
  const [failed, setFailed] = useState(false);
  const name = props.name ?? "Browser snapshot";
  // A stored picture that can't be decoded shows nothing.
  if (failed) return null;
  return (
    <div
      className="mt-1 ms-7 max-w-xl cursor-default overflow-hidden rounded-lg border border-border bg-background/55"
      aria-label="Browser snapshot preview"
      onClick={stopRowToggle}
      onPointerDown={stopRowToggle}
    >
      <button
        type="button"
        className="block h-48 w-full cursor-zoom-in bg-black/10 sm:h-64"
        aria-label="Open browser snapshot"
        onClick={(event) => {
          event.stopPropagation();
          ctx.onOpenTimelineImage(props.imageId, {
            images: [{ src: props.src, name }],
            index: 0,
          });
        }}
        onPointerDown={stopRowToggle}
      >
        <img
          src={displayAssetThumbnailUrl(props.src, "wide")}
          onLoad={rememberDrawnImage}
          alt={name}
          className="block size-full object-contain"
          loading="lazy"
          decoding="async"
          onError={() => {
            if (props.onFailed) {
              props.onFailed();
            } else {
              setFailed(true);
              ctx.onMarkImageUnavailable(props.imageId);
            }
          }}
        />
      </button>
    </div>
  );
}

function ToolReadImagePreview(props: {
  readonly path: string;
  readonly revision: string;
  readonly sourceActivityId: string;
  readonly inlineSrc: string | undefined;
  readonly attachmentId: string | undefined;
  readonly workspaceRoot: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  // The stored copy is the picture the agent saw and needs no file lookup on
  // the host; the file is the fallback once the copy has expired.
  const [storedCopyFailed, setStoredCopyFailed] = useState(false);
  const onStoredCopyFailed = useCallback(() => setStoredCopyFailed(true), []);
  if (props.attachmentId && !storedCopyFailed) {
    return (
      <ToolSnapshotAttachmentPreview
        attachmentId={props.attachmentId}
        readImage={{
          name: props.path.replaceAll("\\", "/").split("/").at(-1) || "Image",
          imageId: workLogImageId.file(props.sourceActivityId, props.path),
          onFailed: onStoredCopyFailed,
        }}
      />
    );
  }
  const threadRef = ctx.threadRef;
  // Bailing out with null made the row silently drop its image: no preview, no
  // spinner, no error, indistinguishable from a tool that produced nothing.
  // Say it plainly instead so an unparseable route key is visible.
  if (!threadRef) {
    return (
      <div className="mt-1 ms-7 max-w-xl rounded-lg border border-border bg-background/55 px-4 py-3 text-[11px] text-muted-foreground">
        Image preview unavailable in this view.
      </div>
    );
  }
  return (
    <ToolReadImagePreviewWithThread
      path={props.path}
      revision={props.revision}
      sourceActivityId={props.sourceActivityId}
      inlineSrc={props.inlineSrc}
      workspaceRoot={props.workspaceRoot}
      threadRef={threadRef}
    />
  );
}

function ToolReadImagePreviewWithThread(props: {
  readonly path: string;
  readonly revision: string;
  readonly sourceActivityId: string;
  readonly inlineSrc: string | undefined;
  readonly workspaceRoot: string | undefined;
  readonly threadRef: ScopedThreadRef;
}) {
  const ctx = use(TimelineRowCtx);
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(ctx.activeThreadEnvironmentId),
  );
  const openInPreferredEditor = useOpenInPreferredEditor(
    ctx.activeThreadEnvironmentId,
    serverConfig?.availableEditors ?? [],
  );
  const environment = useEnvironment(ctx.activeThreadEnvironmentId);
  const panelThreadRef = useRightPanelOwnerRef(props.threadRef);
  const resource = useMemo(
    () => ({
      _tag: "workspace-file" as const,
      threadId: props.threadRef.threadId,
      path: props.path,
      sourceActivityId: EventId.make(props.sourceActivityId),
    }),
    [props.path, props.sourceActivityId, props.threadRef.threadId],
  );
  const asset = useAssetUrlState(ctx.activeThreadEnvironmentId, resource);
  const previewUrl = asset._tag === "Success" ? withAssetRevision(asset.url, props.revision) : null;
  const [failedSrcs, setFailedSrcs] = useState<ReadonlySet<string>>(() => new Set());
  const markSrcFailed = useCallback(
    (src: string) => setFailedSrcs((previous) => new Set(previous).add(src)),
    [],
  );
  const displayPath = formatWorkspaceRelativePath(props.path, props.workspaceRoot);
  const resolvedFilePath = useMemo(
    () => resolveLinkedFileAbsolutePath(props.path, props.workspaceRoot),
    [props.path, props.workspaceRoot],
  );
  const workspaceRelativePath = useMemo(() => {
    if (!props.workspaceRoot || !resolvedFilePath) return null;
    const normalizedPath = resolvedFilePath.replaceAll("\\", "/");
    const normalizedRoot = props.workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
    const pathForCompare = normalizedPath.toLowerCase();
    const rootForCompare = normalizedRoot.toLowerCase();
    return pathForCompare.startsWith(`${rootForCompare}/`)
      ? normalizedPath.slice(normalizedRoot.length + 1)
      : null;
  }, [props.workspaceRoot, resolvedFilePath]);
  const preview = resolveReadImagePreview({
    assetFailed: asset._tag === "Failure",
    assetUrl: previewUrl,
    storedSrc: props.inlineSrc ?? null,
    failedSrcs,
  });
  const previewSrc = preview._tag === "Image" ? preview.src : null;
  const showingStoredCopy = preview._tag === "Image" && preview.stored;
  const failed = preview._tag === "Unavailable";
  const readImageId = workLogImageId.file(props.sourceActivityId, props.path);
  const { onMarkImageUnavailable } = ctx;
  useEffect(() => {
    if (failed) onMarkImageUnavailable(readImageId);
  }, [failed, onMarkImageUnavailable, readImageId]);
  const canRevealOnThisDevice =
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined &&
    environment?.entry.target._tag === "PrimaryConnectionTarget" &&
    resolvedFilePath !== null;

  useEffect(() => {
    setFailedSrcs(new Set());
  }, [previewUrl]);

  const handleOpenFile = useCallback(() => {
    if (workspaceRelativePath) {
      useRightPanelStore.getState().openFile(panelThreadRef, workspaceRelativePath, undefined);
      return;
    }
    void openInPreferredEditor(resolvedFilePath ?? props.path).then((result) => {
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Unable to open file",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    });
  }, [openInPreferredEditor, panelThreadRef, props.path, resolvedFilePath, workspaceRelativePath]);

  const handleRevealFile = useCallback(() => {
    if (!canRevealOnThisDevice || !window.desktopBridge || !resolvedFilePath) return;
    void window.desktopBridge.revealFile(resolvedFilePath).then(
      (revealed) => {
        if (revealed) return;
        // Reveal answers for THIS computer only. A workspace on a remote host,
        // in WSL, or in a worktree has the file even when this filesystem does
        // not, so the old wording was wrong and the click dead-ended. The panel
        // reads through the environment that owns the file, so try it first.
        if (
          resolveLocalFileFallback({
            hasThreadRef: props.threadRef !== undefined,
            workspaceRelativePath,
          }) === "preview" &&
          props.threadRef &&
          workspaceRelativePath
        ) {
          useRightPanelStore.getState().openFile(panelThreadRef, workspaceRelativePath);
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to locate file",
            description: "This computer has no file at that path.",
          }),
        );
      },
      (cause) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to locate file",
            description: cause instanceof Error ? cause.message : "An error occurred.",
          }),
        );
      },
    );
  }, [
    canRevealOnThisDevice,
    panelThreadRef,
    props.threadRef,
    resolvedFilePath,
    workspaceRelativePath,
  ]);

  const handleCopyPath = useCallback((path: string, label: string) => {
    void navigator.clipboard.writeText(path).then(
      () =>
        toastManager.add({
          type: "success",
          title: `${label} copied`,
          description: path,
        }),
      (cause) =>
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Unable to copy ${label.toLowerCase()}`,
            description: cause instanceof Error ? cause.message : "An error occurred.",
          }),
        ),
    );
  }, []);

  const handlePathContextMenu = useCallback(
    async (event: MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      event.stopPropagation();
      const api = readLocalApi();
      if (!api) return;
      const clicked = await api.contextMenu.show(
        [
          ...(workspaceRelativePath ? ([{ id: "preview", label: "Open preview" }] as const) : []),
          { id: "editor", label: "Open in editor" },
          ...(canRevealOnThisDevice
            ? ([
                {
                  id: "reveal",
                  label: revealInFileExplorerLabel(navigator.platform),
                },
              ] as const)
            : []),
          ...(workspaceRelativePath
            ? ([{ id: "copy-relative", label: "Copy relative path" }] as const)
            : []),
          { id: "copy-full", label: "Copy full path" },
        ],
        { x: event.clientX, y: event.clientY },
      );
      if (clicked === "preview" && workspaceRelativePath) {
        useRightPanelStore.getState().openFile(panelThreadRef, workspaceRelativePath, undefined);
      } else if (clicked === "editor") {
        void openInPreferredEditor(resolvedFilePath ?? props.path);
      } else if (clicked === "reveal") {
        handleRevealFile();
      } else if (clicked === "copy-relative" && workspaceRelativePath) {
        handleCopyPath(workspaceRelativePath, "Relative path");
      } else if (clicked === "copy-full") {
        handleCopyPath(props.path, "Full path");
      }
    },
    [
      canRevealOnThisDevice,
      handleCopyPath,
      handleRevealFile,
      openInPreferredEditor,
      props.path,
      panelThreadRef,
      props.threadRef,
      resolvedFilePath,
      workspaceRelativePath,
    ],
  );

  // Nothing readable at the path and no copy kept: show nothing rather than
  // a frame announcing an image that isn't there.
  if (failed) return null;

  return (
    <div
      className="mt-1 ms-7 max-w-xl cursor-default overflow-hidden rounded-lg border border-border bg-background/55"
      aria-label={`Image read preview: ${displayPath}`}
      onClick={stopRowToggle}
      onPointerDown={stopRowToggle}
    >
      {previewSrc !== null ? (
        <button
          type="button"
          className="block h-48 w-full cursor-zoom-in bg-black/10 sm:h-64"
          aria-label={`Open image preview: ${displayPath}`}
          onClick={(event) => {
            event.stopPropagation();
            ctx.onOpenTimelineImage(workLogImageId.file(props.sourceActivityId, props.path), {
              images: [{ src: previewSrc, name: displayPath }],
              index: 0,
            });
          }}
          onPointerDown={stopRowToggle}
        >
          <img
            src={displayAssetThumbnailUrl(previewSrc, "wide")}
            onLoad={rememberDrawnImage}
            alt={displayPath}
            className="block size-full object-contain"
            loading="lazy"
            decoding="async"
            onError={() => markSrcFailed(previewSrc)}
          />
        </button>
      ) : (
        <div className="flex h-48 items-center justify-center text-muted-foreground sm:h-64">
          <LoaderCircleIcon className="size-4 animate-spin" aria-label="Loading image preview" />
        </div>
      )}
      {showingStoredCopy ? (
        <p className="border-t border-border px-2.5 py-1 text-[10px] text-muted-foreground">
          Stored copy — this path holds no readable image now.
        </p>
      ) : null}
      <a
        href={props.path}
        className="block truncate border-t border-border px-2.5 py-1.5 font-mono text-[10px] text-muted-foreground transition-colors hover:bg-accent/20 hover:text-foreground hover:underline"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          handleOpenFile();
        }}
        onContextMenu={handlePathContextMenu}
      >
        {displayPath}
      </a>
    </div>
  );
}
