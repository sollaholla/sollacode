import { CollapsedWorkLogImages } from "../CollapsedWorkLogImages";
import {
  extractAssistantReferencedLinks,
  type TurnFileReference,
} from "@t3tools/client-runtime/state/turn-file-references";
import { MessageLinkPreviews } from "../MessageLinkPreviews";
import { ResultFileReferences } from "../ResultFileReferences";
import { type TurnId } from "@t3tools/contracts";
import {
  memo,
  use,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { extractAgentStopSignoff } from "@t3tools/shared/agentMode";
import { stripSollaToolUpdateTags } from "@t3tools/shared/sollaToolUpdate";
import {
  workEntryIndicatesToolNeutralStatus,
  workLogEntryIsToolLike,
} from "../../../session-logic";
import { type TurnDiffSummary } from "../../../types";
import ChatMarkdown from "../../ChatMarkdown";
import { describeFoldedThought } from "@t3tools/client-runtime/state/thread-activity";
import {
  ArrowUpToLineIcon,
  BrainIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FastForwardIcon,
  LoaderCircleIcon,
  PlayIcon,
  MessageCircleIcon,
  CircleStopIcon,
  WrenchIcon,
  InfoIcon,
  AudioLinesIcon,
} from "lucide-react";
import { SHARED_MODE_HELP } from "@t3tools/client-runtime/state/queued-turn-promotion";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { Button } from "../../ui/button";
import { ProposedPlanCard, type ProposedPlanImplementTarget } from "../ProposedPlanCard";
import { ChangedFilesCard } from "../ChangedFilesTree";
import { shouldExpandChangedFileDirectories } from "../changedFilesPresentation";
import { MessageCopyButton } from "../MessageCopyButton";
import {
  type WorkCardEdge,
  resolveAssistantMessageCopyState,
  visibleAssistantMessageText,
  type MessagesTimelineRow,
} from "../MessagesTimeline.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { cn } from "~/lib/utils";
import { useUiStateStore } from "~/uiStateStore";
import { formatChatTimestampTooltip, formatShortTimestamp } from "../../../timestampFormat";

import { SlotWaitTimelineRow } from "./SlotWaitTimelineRow";
import { MessageReplyQuote } from "../MessageReplies";

import {
  formatWorkingTimerNow,
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineRow,
} from "./timelineContexts";
import { AutomaticAnswerTimelineRow } from "./AutomaticAnswerTimelineRow";
import { AssistantMessageImageBubbles } from "./AssistantMessageImageBubbles";
import { DeleteMessageButton, ReplyToMessageButton, UserTimelineRow } from "./TimelineUserRow";
import { CollapsibleUserMessageBody } from "./TimelineUserMessageParts";
import { SimpleWorkEntryRow } from "./TimelineWorkEntryRow";

export const TimelineRowContent = memo(function TimelineRowContent({ row }: { row: TimelineRow }) {
  const cardEdge: WorkCardEdge | undefined = row.cardEdge;
  const inCard = cardEdge !== undefined;
  const drawsTop = cardEdge === "start" || cardEdge === "solo";
  const drawsBottom = cardEdge === "end" || cardEdge === "solo";
  return (
    <div
      className={cn(
        // The agent's turn is one bordered card painted row by row: the
        // virtualized list keeps rows independent, so each draws the sides
        // and only the first and last draw the top and bottom edges.
        inCard
          ? "border-x border-[var(--line)] bg-[var(--card)] px-3 sm:px-4"
          : // Commentary (non-terminal assistant) rows carry no metadata row,
            // so they sit closer to the work that follows them.
            (row.kind === "message" &&
                row.message.role === "assistant" &&
                !row.showAssistantMeta) ||
              row.kind === "work" ||
              row.kind === "thought" ||
              row.kind === "automatic-answer" ||
              row.kind === "work-toggle"
            ? "pb-1.5 sm:pb-2"
            : "pb-2 sm:pb-4",
        inCard && drawsTop ? "rounded-t-[14px] rounded-tl-[5px] border-t pt-2 sm:pt-3" : null,
        inCard && drawsBottom ? "rounded-b-[14px] border-b pb-2 sm:pb-3" : null,
        // Rows of one card have to meet without a seam, and nothing a row
        // paints can cover one: the list clips every row to its own box. So
        // the seam is prevented where rows are placed. Our @legendapp/list
        // patch keeps every row on the device pixel grid and offsets it by the
        // height of the one above, floored to whole device pixels, so a row
        // never starts below the end of the previous one (rounding to CSS
        // pixels left a hairline of page colour between them). Neighbours meet
        // exactly or overlap by one device pixel; splitting the 8px between
        // rows as 7px below and 1px above keeps that pixel on padding instead
        // of the first pixel of the next row's content.
        inCard && !drawsBottom ? "pb-[7px]" : null,
        inCard && !drawsTop ? "pt-px" : null,
        row.kind === "message" && row.message.role === "assistant" ? "group/assistant" : null,
      )}
      data-timeline-row-id={row.id}
      data-timeline-row-kind={row.kind}
      data-work-card-edge={cardEdge}
      data-message-id={row.kind === "message" ? row.message.id : undefined}
      data-message-role={row.kind === "message" ? row.message.role : undefined}
    >
      {row.kind === "work" ? <WorkGroupSection groupedEntries={row.groupedEntries} /> : null}
      {row.kind === "thought" ? <ThoughtTimelineRow row={row} /> : null}
      {row.kind === "work-toggle" ? <WorkGroupToggleTimelineRow row={row} /> : null}
      {row.kind === "turn-fold" ? <TurnFoldTimelineRow row={row} /> : null}
      {row.kind === "provider-transition" ? <ProviderTransitionTimelineRow row={row} /> : null}
      {row.kind === "solla-tool-update" ? <SollaToolUpdateTimelineRow row={row} /> : null}
      {row.kind === "automatic-answer" ? <AutomaticAnswerTimelineRow row={row} /> : null}
      {row.kind === "conversation-boundary" ? <ConversationBoundaryTimelineRow row={row} /> : null}
      {row.kind === "message" && row.message.role === "user" ? <UserTimelineRow row={row} /> : null}
      {row.kind === "message" && row.message.role === "assistant" ? (
        <AssistantTimelineRow row={row} />
      ) : null}
      {row.kind === "proposed-plan" ? <ProposedPlanTimelineRow row={row} /> : null}
      {row.kind === "working" ? <WorkingTimelineRow row={row} /> : null}
    </div>
  );
});

/**
 * The model thinking out loud.
 *
 * Drawn in the timeline rather than inside the work group: a thought narrates
 * the calls around it, and inside the group it was folded behind the work
 * disclosure — stored, rendered, and never seen.
 *
 * Typeset exactly like an assistant message, through the same markdown
 * renderer in the same container. Providers whose reasoning already reads
 * right arrive as ordinary assistant text, so anything quieter here — smaller,
 * greyed, unparsed — would make the same sentence look like a different class
 * of thing depending on which provider wrote it.
 */
function ThoughtTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "thought" }> }) {
  const ctx = use(TimelineRowCtx);
  if (row.folded) return <FoldedThoughtTimelineRow row={row} />;
  return (
    <div className="relative min-w-0 px-1 py-0.5" data-timeline-thought>
      <ChatMarkdown
        text={row.text}
        cwd={ctx.markdownCwd}
        threadRef={ctx.threadRef ?? undefined}
        skills={ctx.skills}
      />
    </div>
  );
}

/**
 * A model's own working (Gemini's thinking, DeepSeek's reasoning): one quiet
 * line that previews it, opening in place to the whole thought. Raw thinking
 * runs to thousands of words a turn, which drawn in full would bury the
 * replies it leads to.
 */
function FoldedThoughtTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "thought" }> }) {
  const ctx = use(TimelineRowCtx);
  const bodyId = `thought-body-${row.id}`;
  const { excerpt, hasHiddenContent } = describeFoldedThought(row.text);
  const excerptRef = useRef<HTMLSpanElement | null>(null);
  const [isVisuallyClipped, setIsVisuallyClipped] = useState(false);

  const canExpand = row.expanded || hasHiddenContent || isVisuallyClipped;

  // Only single-line thoughts with no hidden lines need a width check: if the
  // entire line fits, omit the expand affordance; if a narrow pane clips it,
  // keep the toggle so the hidden tail stays reachable. Re-runs when
  // `canExpand` flips so the observer re-attaches to the newly mounted span.
  useLayoutEffect(() => {
    if (hasHiddenContent || row.expanded) {
      setIsVisuallyClipped(false);
      return;
    }
    const element = excerptRef.current;
    if (!element) return;
    const measure = () => {
      setIsVisuallyClipped(element.scrollWidth > element.clientWidth + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [canExpand, excerpt, hasHiddenContent, row.expanded]);
  if (!canExpand) {
    return (
      <div className="min-w-0 px-1 py-0.5" data-timeline-thought data-folded>
        <div
          className="flex w-full min-w-0 items-center gap-1.5 py-0.5 text-left text-body leading-5 text-muted-foreground"
          aria-label={`Thought: ${excerpt}`}
        >
          <BrainIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
          {excerpt.length > 0 ? (
            <span ref={excerptRef} className="min-w-0 truncate">
              {excerpt}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  const handleExpandedContainerClick = (event: MouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("a, button, input, textarea, select, summary, [role='button']")) {
      return;
    }
    const selection = typeof window !== "undefined" ? window.getSelection() : null;
    if (selection && selection.toString().trim().length > 0) {
      return;
    }
    ctx.onToggleThought(row.id);
  };

  if (row.expanded) {
    return (
      <div
        className="group/thought flex min-w-0 cursor-pointer items-start gap-2 rounded-md px-1 py-0.5 transition-colors hover:bg-accent/25"
        data-timeline-thought
        data-folded
        data-thought-expanded="true"
        data-timeline-disclosure="expanded"
        onClick={handleExpandedContainerClick}
      >
        <button
          type="button"
          className="relative flex min-h-6 min-w-6 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-sm px-0.5 py-0.5 text-muted-foreground transition-colors duration-150 hover:text-foreground pointer-coarse:min-h-7 pointer-coarse:min-w-7 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
          aria-expanded
          aria-controls={bodyId}
          aria-label="Hide thought"
          onClick={() => ctx.onToggleThought(row.id)}
        >
          <BrainIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
          <ChevronRightIcon
            className="size-3.5 shrink-0 rotate-90 opacity-60 transition-transform duration-150"
            aria-hidden
          />
        </button>
        <div
          id={bodyId}
          className="min-w-0 flex-1 border-s border-[var(--line)] ps-3 [&_.chat-markdown>*:first-child]:mt-0"
        >
          <ChatMarkdown
            text={row.text}
            cwd={ctx.markdownCwd}
            threadRef={ctx.threadRef ?? undefined}
            skills={ctx.skills}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="min-w-0 px-1 py-0.5" data-timeline-thought data-folded>
      <button
        type="button"
        className="group flex min-h-6 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md py-0.5 text-left text-body leading-5 text-muted-foreground transition-colors duration-150 hover:text-foreground pointer-coarse:min-h-7 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
        aria-expanded={false}
        aria-controls={bodyId}
        // The brain says what the row is; the name is for screen readers.
        aria-label={`Thought: ${excerpt}`}
        onClick={() => ctx.onToggleThought(row.id)}
      >
        <span className="flex shrink-0 items-center gap-1">
          <BrainIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
          <ChevronRightIcon
            className="size-3.5 shrink-0 opacity-60 transition-transform duration-150"
            aria-hidden
          />
        </span>
        {excerpt.length > 0 ? (
          <span ref={excerptRef} className="min-w-0 truncate">
            {excerpt}
          </span>
        ) : null}
      </button>
    </div>
  );
}

function ProviderTransitionTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "provider-transition" }>;
}) {
  return (
    <div
      className="flex items-center gap-3 py-2 text-muted-foreground"
      role="status"
      aria-label={row.detail ? `${row.label}. ${row.detail}` : row.label}
    >
      <span className="h-px min-w-4 flex-1 bg-border/70" aria-hidden="true" />
      <span className="min-w-0 text-center">
        <span className="block font-medium text-foreground/80 text-xs">{row.label}</span>
        {row.detail ? <span className="mt-0.5 block text-caption">{row.detail}</span> : null}
      </span>
      <span className="h-px min-w-4 flex-1 bg-border/70" aria-hidden="true" />
    </div>
  );
}

/**
 * Collapsed chip showing newly added Solla host MCP tools delivered to an
 * existing or resumed session; expands to the exact prompt sent to the agent.
 */
function SollaToolUpdateTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "solla-tool-update" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const [expanded, setExpanded] = useState(false);
  const body = stripSollaToolUpdateTags(row.prompt);
  return (
    <div className="flex flex-col items-end gap-1.5 py-0.5">
      <button
        type="button"
        className="inline-flex items-center gap-1.5 rounded-full border border-border bg-accent/70 px-2.5 py-1 text-xs font-medium text-foreground/80 transition-colors hover:bg-accent"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
      >
        <span className="max-w-[min(28rem,70vw)] truncate">{row.label}</span>
        <WrenchIcon className="size-3.5 shrink-0" aria-hidden />
      </button>
      {expanded ? (
        <div className="max-w-[80%] rounded-[14px] rounded-tr-[5px] bg-accent p-3">
          <CollapsibleUserMessageBody
            text={body}
            terminalContexts={[]}
            skills={ctx.skills}
            markdownCwd={ctx.markdownCwd}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Where one sitting ended and the next began.
 *
 * The orchestrator thread never closes, so without this the transcript reads as
 * one endless conversation when it is really dozens — and both the reader and
 * the model lose track of which exchange a line belongs to. Styled like the
 * provider transition above because it carries the same instruction: what
 * follows starts over.
 */
const CONVERSATION_BOUNDARY_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function ConversationBoundaryTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "conversation-boundary" }>;
}) {
  const startedAt = Date.parse(row.createdAt);
  const when = Number.isFinite(startedAt)
    ? CONVERSATION_BOUNDARY_FORMAT.format(new Date(startedAt))
    : null;
  return (
    <div
      className="flex items-center gap-3 py-2 text-muted-foreground"
      role="separator"
      aria-label={when ? `New conversation, ${when}` : "New conversation"}
    >
      <span className="h-px min-w-4 flex-1 bg-border/70" aria-hidden="true" />
      <span className="min-w-0 text-center">
        <span className="block font-medium text-foreground/80 text-xs">New conversation</span>
        {when ? <span className="mt-0.5 block text-caption">{when}</span> : null}
      </span>
      <span className="h-px min-w-4 flex-1 bg-border/70" aria-hidden="true" />
    </div>
  );
}

function TurnFoldTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "turn-fold" }> }) {
  const ctx = use(TimelineRowCtx);
  const Icon = row.expanded ? ChevronDownIcon : ChevronRightIcon;

  return (
    <div className="pb-1 pt-0.5 sm:pb-2 sm:pt-1">
      <button
        type="button"
        aria-expanded={row.expanded}
        data-scroll-anchor-ignore
        onClick={() => ctx.onToggleTurnFold(row.turnIds)}
        className="flex min-h-6 cursor-pointer select-none items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground tabular-nums transition-colors hover:text-foreground max-sm:min-h-7 pointer-coarse:min-h-7 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        <span>{row.label}</span>
        <Icon className="size-3.5" />
      </button>
    </div>
  );
}

function AssistantTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const assistantImages = useMemo(
    () =>
      (row.message.attachments ?? []).filter(
        (attachment): attachment is Extract<typeof attachment, { readonly type: "image" }> =>
          attachment.type === "image",
      ),
    [row.message.attachments],
  );
  const hasAssistantImages = assistantImages.length > 0;
  const visibleText = visibleAssistantMessageText(row.message.text, ctx.proposedPlanMarkdowns);
  const messageText =
    visibleText || (row.message.streaming || hasAssistantImages ? "" : "(empty response)");
  const stopSignoff = row.message.streaming
    ? { hasStop: false, text: messageText }
    : extractAgentStopSignoff(messageText);
  const referencedLinks = useMemo(
    () => (row.message.streaming ? [] : extractAssistantReferencedLinks(stopSignoff.text)),
    [row.message.streaming, stopSignoff.text],
  );

  return (
    <>
      <div className="relative min-w-0 px-1 py-0.5">
        {row.message.replyTo ? <MessageReplyQuote excerpt={row.message.replyTo.excerpt} /> : null}
        {hasAssistantImages ? (
          <div className={stopSignoff.text.length > 0 ? "mb-2" : undefined}>
            <AssistantMessageImageBubbles
              images={assistantImages}
              environmentId={ctx.activeThreadEnvironmentId}
              unavailableImageIds={ctx.unavailableImageIds}
              onOpenImage={ctx.onOpenTimelineImage}
            />
          </div>
        ) : null}
        {stopSignoff.text.length > 0 || (row.message.streaming && !hasAssistantImages) ? (
          <ChatMarkdown
            text={stopSignoff.text}
            cwd={ctx.markdownCwd}
            threadRef={ctx.threadRef ?? undefined}
            isStreaming={Boolean(row.message.streaming)}
            assetRevision={row.message.id}
            sourceMessageId={row.message.id}
            skills={ctx.skills}
            lowContextWarningAction={
              row.message.streaming
                ? undefined
                : {
                    onCompactAndContinue: ctx.onCompactAndContinue,
                    busy: ctx.isCompactAndContinueBusy,
                  }
            }
          />
        ) : null}
        {stopSignoff.hasStop ? (
          <div
            className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-red-500/35 bg-red-500/10 px-2.5 py-1 font-medium text-red-600 text-xs dark:text-red-400"
            data-agent-stop-badge="true"
            data-chat-search-ignore="true"
            role="status"
          >
            <CircleStopIcon aria-hidden="true" className="size-3.5" />
            <span>Agent stop</span>
          </div>
        ) : null}
        {referencedLinks.length > 0 ? (
          <MessageLinkPreviews links={referencedLinks} threadRef={ctx.threadRef} />
        ) : null}
        <AssistantChangedFilesSection
          references={
            row.showAssistantMeta && row.message.turnId
              ? ctx.turnFileReferences.get(row.message.turnId)
              : undefined
          }
          turnSummary={row.assistantTurnDiffSummary}
          routeThreadKey={ctx.routeThreadKey}
          resolvedTheme={ctx.resolvedTheme}
          onOpenTurnDiff={ctx.onOpenTurnDiff}
        />
        {ctx.resumableAssistantMessageId === row.message.id ? (
          <div className="mt-2 flex items-center">
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={
                ctx.isResumeIncompleteTurnBusy
                  ? "Resuming incomplete response"
                  : ctx.isResumeIncompleteTurnDisabled
                    ? "Resume unavailable while the remote machine is disconnected"
                    : "Resume incomplete response"
              }
              aria-busy={ctx.isResumeIncompleteTurnBusy}
              disabled={ctx.isResumeIncompleteTurnBusy || ctx.isResumeIncompleteTurnDisabled}
              onClick={ctx.onResumeIncompleteTurn}
              title={
                ctx.isResumeIncompleteTurnDisabled
                  ? "Reconnect the remote machine to resume this response."
                  : undefined
              }
              className="h-8 gap-1.5 rounded-lg bg-card/80 text-foreground  disabled:text-muted-foreground disabled:opacity-55"
            >
              {ctx.isResumeIncompleteTurnBusy ? (
                <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />
              ) : (
                <MessageCircleIcon aria-hidden="true" className="size-3.5" />
              )}
              {ctx.isResumeIncompleteTurnBusy ? "Resuming…" : "Resume"}
            </Button>
          </div>
        ) : null}
        {row.showAssistantMeta ? (
          <div
            className="mt-0.5 sm:mt-1.5 flex items-center gap-1 sm:gap-2 max-md:-ml-1.5 pointer-coarse:-ml-1.5 text-xs tabular-nums"
            data-chat-search-ignore="true"
          >
            <AssistantCopyButton row={row} />
            {!row.message.streaming && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <p className="text-muted-foreground text-xs tabular-nums max-md:ml-1 pointer-coarse:ml-1" />
                  }
                >
                  {formatShortTimestamp(row.message.updatedAt, ctx.timestampFormat)}
                </TooltipTrigger>
                <TooltipPopup>
                  {formatChatTimestampTooltip(row.message.updatedAt, ctx.timestampFormat)}
                </TooltipPopup>
              </Tooltip>
            )}
          </div>
        ) : null}
      </div>
    </>
  );
}

function AssistantCopyButton({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const assistantCopyState = resolveAssistantMessageCopyState({
    text: row.message.text ?? null,
    showCopyButton: row.showAssistantCopyButton,
    streaming: row.assistantCopyStreaming,
    shownPlanMarkdowns: ctx.proposedPlanMarkdowns,
  });

  if (!assistantCopyState.visible) {
    return null;
  }

  return (
    <>
      <ReplyToMessageButton text={assistantCopyState.text ?? ""} />
      <MessageCopyButton text={assistantCopyState.text ?? ""} variant="ghost" />
      <DeleteMessageButton messageId={row.message.id} />
    </>
  );
}

function ProposedPlanTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "proposed-plan" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const { isWorking } = use(TimelineRowActivityCtx);
  const planId = row.proposedPlan.id;
  const implement = ctx.onImplementProposedPlan;
  const onImplement = useMemo(
    () =>
      implement === null
        ? undefined
        : (target: ProposedPlanImplementTarget) => implement(planId, target),
    [implement, planId],
  );

  return (
    <div className="min-w-0 px-1 py-0.5">
      <ProposedPlanCard
        planId={planId}
        planMarkdown={row.proposedPlan.planMarkdown}
        environmentId={ctx.activeThreadEnvironmentId}
        threadRef={ctx.threadRef ?? undefined}
        cwd={ctx.markdownCwd}
        workspaceRoot={ctx.workspaceRoot}
        status={ctx.proposedPlanStatuses.get(planId) ?? null}
        onImplement={onImplement}
        implementDisabled={isWorking}
      />
    </div>
  );
}

function WorkingTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "working" }> }) {
  const {
    sharedModeActive,
    compactWorkingStatusLabel,
    workingStatusLabel,
    receivedBy,
    slotHold,
    canPromoteCapacityQueue,
    isPromotingCapacityQueue,
    capacityQueuePaused,
    onPromoteCapacityQueue,
  } = use(TimelineRowActivityCtx);
  if (slotHold && workingStatusLabel) {
    return <SlotWaitTimelineRow label={workingStatusLabel} wait={slotHold.wait} />;
  }
  // The local clock keeps running from the last observed start time. Connection
  // state belongs to the Wi-Fi chip; fresh host data settles this row on reconnect.
  return (
    <div className="py-0.5 pl-1">
      <div
        className="@container/work-row flex min-w-0 items-center gap-2 pt-1 text-xs text-muted-foreground tabular-nums"
        data-working-timeline-row
      >
        <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-[var(--gold-tint)] text-gold-600 dark:text-gold-400">
          <AudioLinesIcon className="working-pillars size-3.5" aria-hidden />
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-x-1.5" data-working-status-group>
          {workingStatusLabel ? (
            <>
              <span
                className="min-w-0 truncate"
                data-working-status-label
                title={`${workingStatusLabel}…`}
              >
                {compactWorkingStatusLabel ? (
                  <>
                    <span className="@max-[340px]/work-row:sr-only">{workingStatusLabel}…</span>
                    <span
                      aria-hidden="true"
                      className="@[340px]/work-row:hidden"
                      data-compact-working-status
                    >
                      {compactWorkingStatusLabel}…
                    </span>
                  </>
                ) : (
                  <>{workingStatusLabel}…</>
                )}
              </span>
              {sharedModeActive && row.createdAt && (
                <span
                  className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap"
                  data-working-status-timer
                >
                  <span aria-hidden data-working-status-separator>
                    ·
                  </span>
                  <WorkingTimer createdAt={row.createdAt} />
                </span>
              )}
            </>
          ) : (
            <>
              {receivedBy && (
                <span
                  className="min-w-0 truncate text-foreground/80"
                  data-working-received-by
                  title={`Received by ${receivedBy}`}
                >
                  Received by {receivedBy}
                </span>
              )}
              <span
                className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap"
                data-working-status-timer
              >
                {receivedBy && (
                  <span aria-hidden data-working-status-separator>
                    ·
                  </span>
                )}
                <span>
                  {row.createdAt ? (
                    <>
                      Working for <WorkingTimer createdAt={row.createdAt} />
                    </>
                  ) : (
                    "Working..."
                  )}
                </span>
              </span>
            </>
          )}
        </span>
        {canPromoteCapacityQueue && onPromoteCapacityQueue && (
          <button
            type="button"
            onClick={onPromoteCapacityQueue}
            disabled={isPromotingCapacityQueue}
            aria-label={
              capacityQueuePaused
                ? "Start this message now"
                : "Move this message to the front of the queue"
            }
            data-promote-capacity-queue-button
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border/80 bg-accent/60 px-2 py-0.5 text-caption font-medium text-foreground/90 transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            {capacityQueuePaused ? (
              <PlayIcon className="size-3" aria-hidden />
            ) : (
              <ArrowUpToLineIcon className="size-3" aria-hidden />
            )}
            <span>
              {capacityQueuePaused
                ? isPromotingCapacityQueue
                  ? "Starting…"
                  : "Start now"
                : isPromotingCapacityQueue
                  ? "Moving…"
                  : "Move to front"}
            </span>
          </button>
        )}
        {sharedModeActive && (
          <Popover>
            <PopoverTrigger
              openOnHover
              aria-description={SHARED_MODE_HELP}
              className="ml-auto inline-flex shrink-0 cursor-help items-center gap-1 whitespace-nowrap rounded-sm text-caption hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <InfoIcon className="size-3.5" aria-hidden />
              <span className="@max-[255px]/work-row:sr-only">Shared Mode</span>
            </PopoverTrigger>
            <PopoverPopup tooltipStyle side="top" align="end" className="w-64">
              {SHARED_MODE_HELP}
            </PopoverPopup>
          </Popover>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Self-ticking labels — update their own text nodes so elapsed-time display
// does not create a React commit every second while a response is streaming.
// ---------------------------------------------------------------------------

/** Live "Working for Xs" label. */
function WorkingTimer({ createdAt }: { createdAt: string }) {
  const textRef = useRef<HTMLSpanElement>(null);
  const initialText = formatWorkingTimerNow(createdAt);

  useEffect(() => {
    const updateText = () => {
      if (textRef.current) {
        textRef.current.textContent = formatWorkingTimerNow(createdAt);
      }
    };
    updateText();
    const id = setInterval(updateText, 1000);
    return () => clearInterval(id);
  }, [createdAt]);

  return (
    <span ref={textRef} className="tabular-nums">
      {initialText}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Extracted row sections — own their state / store subscriptions so changes
// re-render only the affected row, not the entire list.
// ---------------------------------------------------------------------------

/**
 * Renders one or more already-derived work log rows. Overflow expansion is
 * modeled as LegendList data. The rows say what they are, so the group has no
 * visible heading; its name is for screen readers only.
 */
const WorkGroupSection = memo(function WorkGroupSection({
  groupedEntries,
}: {
  groupedEntries: Extract<MessagesTimelineRow, { kind: "work" }>["groupedEntries"];
}) {
  const ctx = use(TimelineRowCtx);
  const { workspaceRoot } = ctx;
  const nonEmptyEntries = useMemo(
    () => groupedEntries.filter((entry) => !workEntryIndicatesToolNeutralStatus(entry)),
    [groupedEntries],
  );
  const onlyToolEntries = nonEmptyEntries.every((entry) => workLogEntryIsToolLike(entry));
  const groupLabel = !onlyToolEntries
    ? "Work log"
    : nonEmptyEntries.length === 1
      ? "1 tool call"
      : `${nonEmptyEntries.length} tool calls`;
  const showsResumableRuntimeError = nonEmptyEntries.some(
    (entry) => entry.id === ctx.resumableRuntimeErrorActivityId,
  );

  if (nonEmptyEntries.length === 0) return null;

  return (
    <section className="-mx-1 space-y-0.5 px-1 py-0.5" aria-label={groupLabel}>
      <div className="space-y-1.5">
        {nonEmptyEntries.map((workEntry) => (
          <SimpleWorkEntryRow
            key={workEntry.id}
            workEntry={workEntry}
            workspaceRoot={workspaceRoot}
          />
        ))}
      </div>
      {showsResumableRuntimeError ? (
        <div className="pt-1">
          <Button
            type="button"
            variant="outline"
            size="xs"
            aria-label={
              ctx.isResumeIncompleteTurnBusy
                ? "Resuming after runtime error"
                : ctx.isResumeIncompleteTurnDisabled
                  ? "Resume unavailable while the remote machine is disconnected"
                  : "Resume after runtime error"
            }
            aria-busy={ctx.isResumeIncompleteTurnBusy}
            disabled={ctx.isResumeIncompleteTurnBusy || ctx.isResumeIncompleteTurnDisabled}
            onClick={ctx.onResumeIncompleteTurn}
            title={
              ctx.isResumeIncompleteTurnDisabled
                ? "Reconnect the remote machine to resume this task."
                : undefined
            }
            className="h-7 gap-1.5 rounded-lg bg-card/80 text-foreground  disabled:text-muted-foreground disabled:opacity-55"
            data-runtime-error-resume="true"
          >
            {ctx.isResumeIncompleteTurnBusy ? (
              <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />
            ) : (
              <FastForwardIcon aria-hidden="true" className="size-3.5" />
            )}
            {ctx.isResumeIncompleteTurnBusy ? "Resuming…" : "Resume"}
          </Button>
        </div>
      ) : null}
    </section>
  );
});

function WorkGroupToggleTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "work-toggle" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const labelNoun = row.onlyToolEntries
    ? row.hiddenCount === 1
      ? "tool call"
      : "tool calls"
    : row.hiddenCount === 1
      ? "log entry"
      : "log entries";

  return (
    <div className="min-w-0 py-0.5">
      {/* Images the earlier calls viewed sit above them, before the newest calls. */}
      {!row.expanded && row.images.length > 0 ? (
        <CollapsedWorkLogImages
          images={row.images}
          environmentId={ctx.activeThreadEnvironmentId}
          threadId={ctx.threadRef?.threadId ?? null}
          onImageOpen={ctx.onOpenTimelineImage}
          onImageUnavailable={ctx.onMarkImageUnavailable}
        />
      ) : null}
      {/* Plain inline text, like a link: the row is a quiet way back into the log. */}
      <button
        type="button"
        className="inline-flex min-h-6 cursor-pointer items-center rounded-sm py-0.5 text-left text-xs leading-5 text-muted-foreground transition-colors duration-150 hover:text-foreground pointer-coarse:min-h-7 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
        aria-expanded={row.expanded}
        onClick={() => ctx.onToggleWorkGroup(row.groupId)}
      >
        {row.expanded
          ? `Show fewer ${row.onlyToolEntries ? "tool calls" : "log entries"}`
          : `+${row.hiddenCount} previous ${labelNoun}`}
      </button>
    </div>
  );
}

/** Subscribes directly to the UI state store for expand/collapse state,
 *  so toggling re-renders only this component — not the entire list. */
const AssistantChangedFilesSection = memo(function AssistantChangedFilesSection({
  references,
  turnSummary,
  routeThreadKey,
  resolvedTheme,
  onOpenTurnDiff,
}: {
  references?: ReadonlyArray<TurnFileReference> | undefined;
  turnSummary: TurnDiffSummary | undefined;
  routeThreadKey: string;
  resolvedTheme: "light" | "dark";
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
}) {
  const ctx = use(TimelineRowCtx);
  const referenceSection = references?.length ? (
    <ResultFileReferences
      references={references}
      threadRef={ctx.threadRef}
      cwd={ctx.markdownCwd}
      standalone
      onImageOpen={ctx.onOpenTimelineImage}
    />
  ) : null;
  if (!turnSummary || turnSummary.files.length === 0) return referenceSection;
  return (
    <>
      <AssistantChangedFilesSectionInner
        turnSummary={turnSummary}
        routeThreadKey={routeThreadKey}
        resolvedTheme={resolvedTheme}
        onOpenTurnDiff={onOpenTurnDiff}
      />
      {referenceSection}
    </>
  );
});

/** Inner component that only mounts when there are actual changed files,
 *  so the store subscription is unconditional (no hooks after early return). */
function AssistantChangedFilesSectionInner({
  turnSummary,
  routeThreadKey,
  resolvedTheme,
  onOpenTurnDiff,
}: {
  turnSummary: TurnDiffSummary;
  routeThreadKey: string;
  resolvedTheme: "light" | "dark";
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
}) {
  const activity = use(TimelineRowActivityCtx);
  const isLatestTurn = activity.latestTurnId === turnSummary.turnId;
  const persistedExpanded = useUiStateStore(
    (store) => store.threadChangedFilesExpandedById[routeThreadKey]?.[turnSummary.turnId],
  );
  const setExpanded = useUiStateStore((store) => store.setThreadChangedFilesExpanded);
  const [allDirectoriesExpanded, setAllDirectoriesExpanded] = useState(() =>
    shouldExpandChangedFileDirectories(turnSummary.files, isLatestTurn),
  );

  return (
    <ChangedFilesCard
      turnId={turnSummary.turnId}
      files={turnSummary.files}
      expanded={persistedExpanded ?? false}
      allDirectoriesExpanded={allDirectoriesExpanded}
      resolvedTheme={resolvedTheme}
      onExpandedChange={(nextExpanded) =>
        setExpanded(routeThreadKey, turnSummary.turnId, nextExpanded)
      }
      onToggleAllDirectories={() => setAllDirectoriesExpanded((current) => !current)}
      onOpenTurnDiff={onOpenTurnDiff}
    />
  );
}
