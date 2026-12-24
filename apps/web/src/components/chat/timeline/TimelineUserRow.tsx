import {
  parseUserInputResponseMessage,
  visibleAttachmentMessageText,
} from "@t3tools/shared/userMessagePresentation";
import { messageImageId } from "@t3tools/client-runtime/state/thread-images";
import { VoiceNoteChip } from "../VoiceNoteChip";
import {
  SENDER_BUBBLE_CLASS_NAME,
  SenderThreadAvatar,
  isMessagesBridgeText,
  senderHueStyle,
} from "../SenderThreadAvatar";
import { isVibeBuilderPickup, parseVibeChatInactiveDetail } from "@t3tools/shared/vibe";
import { type MessageId } from "@t3tools/contracts";
import {
  describeInterruptedTasks,
  extractTrailingInterruptedTasksNotice,
} from "../../../lib/interruptedTasksNotice";
import { use, useState } from "react";
import { parseSettingsUpdatePrompt } from "@t3tools/shared/settingsPrompt";
import { stripSollaToolUpdateTags } from "@t3tools/shared/sollaToolUpdate";
import { automaticMessageChip } from "@t3tools/shared/automaticMessages";
import { parseEditedMessage } from "@t3tools/shared/messageEdit";
import { parseShipItMessage } from "@t3tools/shared/shipIt";
import {
  isIncomingMessagesOrigin,
  parseIncomingMessagesText,
} from "@t3tools/shared/incomingMessagesDisplay";
import { hasChatSender, stripSenderIntroduction } from "@t3tools/shared/senderIntroduction";
import ChatMarkdown from "../../ChatMarkdown";
import {
  CheckIcon,
  CircleAlertIcon,
  LoaderCircleIcon,
  OctagonXIcon,
  ReplyIcon,
  Trash2Icon,
  SlidersHorizontalIcon,
  Undo2Icon,
} from "lucide-react";
import { Button } from "../../ui/button";
import { MessageCopyButton } from "../MessageCopyButton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import type { ProviderMessageCapacityWait } from "@t3tools/client-runtime/state/queued-turn-promotion";
import {
  type MessageDeliveryState,
  messageDeliveryLabel,
  messageDeliveryState,
  shouldShowDeliveryIndicator,
  threadReportsDelivery,
} from "../../../messageDelivery";
import { deriveDisplayedUserMessageState } from "~/lib/terminalContext";
import { extractTrailingElementContexts } from "~/lib/elementContext";
import {
  extractTrailingPreviewAnnotation,
  type ParsedPreviewAnnotation,
} from "~/lib/previewAnnotation";
import { cn } from "~/lib/utils";
import { formatChatTimestampTooltip, formatShortTimestamp } from "../../../timestampFormat";

import { MessageRepliesButton } from "../MessageReplies";
import {
  EditedMessageChipRow,
  EditedMessageOriginalLink,
  EditUserMessageButton,
  InlineUserMessageEditor,
  OriginalMessageEditedLink,
} from "../EditedMessageComponents";
import { ShipItMessageChipRow } from "../ShipItMessageChipRow";

import {
  AUTOMATIC_MESSAGE_CHIP_ICON,
  NO_EDITS,
  NO_REPLIES,
  TimelineHighlightedMessageCtx,
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineRow,
} from "./timelineContexts";
import { VibeChatInactiveIndicator } from "./VibeChatInactiveIndicator";
import {
  AnsweredQuestionQuote,
  CollapsibleUserMessageBody,
  UserMessageElementContextChip,
  UserMessageImageGrid,
  UserMessagePreviewAnnotationCard,
} from "./TimelineUserMessageParts";

export function UserTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const highlightedMessageId = use(TimelineHighlightedMessageCtx);
  const isHighlighted = highlightedMessageId === row.message.id;
  const [syntheticPromptExpanded, setSyntheticPromptExpanded] = useState(false);
  const [editExpanded, setEditExpanded] = useState(false);
  const [shipItExpanded, setShipItExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [originalVersionForEditId, setOriginalVersionForEditId] = useState<MessageId | null>(null);
  const userImages = (row.message.attachments ?? []).filter(
    (attachment) => attachment.type === "image",
  );
  const voiceNotes = (row.message.attachments ?? []).filter(
    (attachment) => attachment.type === "audio",
  );
  const [interruptedExpanded, setInterruptedExpanded] = useState(false);
  // Stripped first. `deriveDisplayedUserMessageState` needs `<element_context>`
  // to be the trailing block, and this one is appended after it at send time.
  // A message from another chat reads without its "From the X chat:" opening:
  // the sender chip already says who wrote it.
  const incomingMessages = isIncomingMessagesOrigin(row.message)
    ? parseIncomingMessagesText(row.message.text)
    : null;
  const interrupted = extractTrailingInterruptedTasksNotice(
    incomingMessages !== null
      ? incomingMessages.body
      : hasChatSender(row.message)
        ? stripSenderIntroduction(row.message.text)
        : row.message.text,
  );
  const displayedUserMessage = deriveDisplayedUserMessageState(interrupted.promptText);
  const terminalContexts = displayedUserMessage.contexts;
  const previewAnnotations: ParsedPreviewAnnotation[] = [];
  let visibleText = displayedUserMessage.visibleText;
  while (true) {
    const extracted = extractTrailingPreviewAnnotation(visibleText);
    if (!extracted.annotation) break;
    previewAnnotations.unshift(extracted.annotation);
    visibleText = extracted.promptText;
  }
  const elementContextState = extractTrailingElementContexts(visibleText);
  const elementContexts = [
    ...displayedUserMessage.elementContexts,
    ...elementContextState.contexts,
  ];
  const previewImages = userImages.filter((image) => image.name.startsWith("preview-annotation-"));
  const regularImages = userImages.filter((image) => !image.name.startsWith("preview-annotation-"));
  const canRevertAgentWork = typeof row.revertTurnCount === "number";
  const isDelivered = ctx.deliveredMessageIds.has(row.message.id);
  const deliveryState = messageDeliveryState({
    // Still only the client's own echo — the server has not stored it yet, so it
    // cannot claim to have been sent. On a dropped link this can persist.
    isOptimistic: ctx.pendingMessageIds.has(row.message.id),
    isDelivered,
  });
  const unsent =
    row.message.voiceTranscript !== true && ctx.unsentMessage?.messageId === row.message.id
      ? ctx.unsentMessage
      : null;
  const showDeliveryIndicator =
    unsent === null &&
    // Voice-transcript rows are history of a conversation that already
    // happened aloud — they are never dispatched to a provider, so a delivery
    // indicator would show "Queued" forever.
    row.message.voiceTranscript !== true &&
    // Taken back for good. The note beside it says the task did not run.
    !ctx.withdrawnPromptIds.has(row.message.id) &&
    shouldShowDeliveryIndicator({
      isOptimistic: ctx.pendingMessageIds.has(row.message.id),
      isDelivered,
      isNewestUserMessage: ctx.newestUserMessageId === row.message.id,
      providerReportsDelivery: ctx.deliveryReceiptsExpected,
      threadReportsDelivery: threadReportsDelivery(ctx.deliveredMessageIds),
    });

  const settingsUpdate = row.message.senderThreadId
    ? null
    : parseSettingsUpdatePrompt(row.message.text);
  if (settingsUpdate !== null) {
    return (
      <div
        className="flex items-center gap-3 py-1"
        role="separator"
        aria-label={`Settings updated: ${settingsUpdate.description}${row.settingsUpdateCompleted ? ". Switch complete" : ". Applying settings"}`}
      >
        <div className="h-px flex-1 bg-border/70" />
        <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background/60 px-2.5 py-0.5 text-caption font-medium text-muted-foreground">
          <SlidersHorizontalIcon className="size-3" aria-hidden />
          {settingsUpdate.description}
          {row.settingsUpdateCompleted ? (
            <CheckIcon
              className="size-3 text-emerald-600 dark:text-emerald-400"
              aria-label="Switch complete"
            />
          ) : null}
        </span>
        <div className="h-px flex-1 bg-border/70" />
      </div>
    );
  }

  const automaticChip = automaticMessageChip(row.message);

  if (automaticChip !== null) {
    const ChipIcon = AUTOMATIC_MESSAGE_CHIP_ICON[automaticChip.kind];
    const visibleRegularImages = regularImages.filter(
      (image) =>
        !image.previewUnavailable && !ctx.unavailableImageIds.has(messageImageId(image.id)),
    );
    const hasChipAttachments =
      voiceNotes.length > 0 ||
      visibleRegularImages.length > 0 ||
      previewAnnotations.length > 0 ||
      elementContexts.length > 0;
    return (
      <div className="flex flex-col items-end gap-1.5">
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-full border border-border bg-accent/70 px-2.5 py-1 text-xs font-medium text-foreground/80 transition-colors hover:bg-accent"
          aria-expanded={syntheticPromptExpanded}
          onClick={() => setSyntheticPromptExpanded((expanded) => !expanded)}
        >
          <span className="max-w-[min(28rem,70vw)] truncate">{automaticChip.label}</span>
          <ChipIcon className="size-3.5 shrink-0" aria-hidden />
        </button>
        {hasChipAttachments ? (
          <div className="flex max-w-[80%] flex-col items-end gap-2">
            {voiceNotes.length > 0 ? (
              <div className="flex flex-col gap-2">
                {voiceNotes.map((note) => (
                  <VoiceNoteChip
                    key={note.id}
                    src={note.previewUrl}
                    durationMs={note.durationMs}
                    transcript={note.transcript}
                    pending={ctx.pendingMessageIds.has(row.message.id)}
                  />
                ))}
              </div>
            ) : null}
            <UserMessageImageGrid
              images={regularImages}
              environmentId={ctx.activeThreadEnvironmentId}
              unavailableImageIds={ctx.unavailableImageIds}
              onOpenImage={ctx.onOpenTimelineImage}
            />
            {previewAnnotations.map((annotation, index) => (
              <UserMessagePreviewAnnotationCard
                key={annotation.id}
                annotation={annotation}
                image={previewImages[index] ?? null}
              />
            ))}
            {elementContexts.length > 0 ? (
              <div className="flex flex-wrap justify-end gap-1.5">
                {elementContexts.map((context) => (
                  <UserMessageElementContextChip
                    key={`${context.header}:${context.body}`}
                    context={context}
                  />
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        {interrupted.titles.length > 0 ? (
          <div className="flex flex-col items-end gap-1">
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-micro font-medium text-amber-800 transition-colors hover:bg-amber-500/20 dark:text-amber-400"
              aria-expanded={interruptedExpanded}
              data-scroll-anchor-ignore
              onClick={() => setInterruptedExpanded((expanded) => !expanded)}
            >
              <OctagonXIcon className="size-3 shrink-0" aria-hidden />
              <span>{describeInterruptedTasks(interrupted.titles)}</span>
            </button>
            {interruptedExpanded ? (
              <div className="rounded-md border border-border bg-background/60 px-2 py-1.5 text-caption text-muted-foreground">
                <p className="mb-1">
                  Sending this message cancelled these. The agent was told to restart any that are
                  still needed.
                </p>
                <ul className="list-inside list-disc space-y-0.5">
                  {interrupted.titles.map((title, index) => (
                    <li key={`${index}:${title}`}>{title}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
        {showDeliveryIndicator ? (
          <MessageDeliveryIndicator
            state={deliveryState}
            providerName={ctx.deliveryProviderName}
            waitingForCapacity={ctx.deliveryWaitingForCapacity}
            capacityWait={ctx.deliveryCapacityWait}
          />
        ) : null}
        {unsent ? (
          <UnsentMessageIndicator messageId={row.message.id} detail={unsent.detail} />
        ) : null}
        {syntheticPromptExpanded ? (
          <>
            <div className="max-w-[80%] rounded-[14px] rounded-tr-[5px] bg-accent p-3">
              <CollapsibleUserMessageBody
                text={
                  automaticChip.kind === "solla-tool-update"
                    ? stripSollaToolUpdateTags(elementContextState.promptText)
                    : elementContextState.promptText
                }
                terminalContexts={terminalContexts}
                skills={ctx.skills}
                markdownCwd={ctx.markdownCwd}
              />
            </div>
            <DeleteMessageButton messageId={row.message.id} />
          </>
        ) : null}
      </div>
    );
  }

  const replies = ctx.repliesByMessageId.get(row.message.id) ?? NO_REPLIES;
  const edits = ctx.editsByOriginalId.get(row.message.id) ?? NO_EDITS;
  const latestEdit = edits.at(-1) ?? null;
  const parsedEdit = parseEditedMessage(row.message);
  const parsedShipIt =
    parsedEdit === null
      ? parseShipItMessage({ id: row.message.id, text: interrupted.promptText })
      : null;

  if (parsedShipIt !== null) {
    const isFreshLaunch = Date.now() - Date.parse(row.message.createdAt) < 4_000;
    const repliesControl =
      replies.length > 0 ? (
        <MessageRepliesButton count={replies.length}>
          {replies.map((reply) => (
            <div key={reply.id} className="min-w-0" data-message-reply-id={reply.id}>
              <ChatMarkdown
                text={reply.text}
                cwd={ctx.markdownCwd}
                threadRef={ctx.threadRef ?? undefined}
                isStreaming={false}
                assetRevision={reply.id}
                sourceMessageId={reply.id}
                skills={ctx.skills}
              />
              <p className="mt-1 text-muted-foreground text-xs tabular-nums">
                {formatShortTimestamp(reply.createdAt, ctx.timestampFormat)}
              </p>
            </div>
          ))}
        </MessageRepliesButton>
      ) : null;
    const collapsedMeta =
      repliesControl !== null ? (
        <div className="flex flex-wrap items-center justify-end gap-2 pe-1">{repliesControl}</div>
      ) : null;
    const expandedFooter = (
      <div className="flex w-full max-w-[85%] sm:max-w-[80%] flex-wrap items-center justify-end gap-1 sm:gap-1.5 pe-1 text-xs tabular-nums">
        {repliesControl}
        {repliesControl !== null ? (
          <span aria-hidden className="text-muted-foreground/50">
            ·
          </span>
        ) : null}
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          <Tooltip>
            <TooltipTrigger render={<p className="text-muted-foreground text-xs tabular-nums" />}>
              {formatShortTimestamp(row.message.createdAt, ctx.timestampFormat)}
            </TooltipTrigger>
            <TooltipPopup>
              {formatChatTimestampTooltip(row.message.createdAt, ctx.timestampFormat)}
            </TooltipPopup>
          </Tooltip>
          <div className="flex items-center gap-0.5">
            <MessageCopyButton text={parsedShipIt.prompt} variant="ghost" />
            <DeleteMessageButton messageId={row.message.id} />
          </div>
        </div>
      </div>
    );
    const deliveryNotice = (
      <>
        {showDeliveryIndicator ? (
          <MessageDeliveryIndicator
            state={deliveryState}
            providerName={ctx.deliveryProviderName}
            waitingForCapacity={ctx.deliveryWaitingForCapacity}
            capacityWait={ctx.deliveryCapacityWait}
          />
        ) : null}
        {unsent ? (
          <UnsentMessageIndicator messageId={row.message.id} detail={unsent.detail} />
        ) : null}
      </>
    );
    return (
      <ShipItMessageChipRow
        messageId={row.message.id}
        label={parsedShipIt.label}
        isHighlighted={isHighlighted}
        expanded={shipItExpanded}
        animateRocket={isFreshLaunch}
        onToggleExpanded={() => setShipItExpanded((expanded) => !expanded)}
        renderBody={
          <CollapsibleUserMessageBody
            text={parsedShipIt.prompt}
            terminalContexts={[]}
            skills={ctx.skills}
            markdownCwd={ctx.markdownCwd}
          />
        }
        collapsedMeta={collapsedMeta}
        expandedFooter={expandedFooter}
        deliveryNotice={deliveryNotice}
      />
    );
  }

  if (parsedEdit !== null) {
    const originalId = parsedEdit.originalMessageId as MessageId | null;
    if (editing && ctx.onEditUserMessage !== undefined) {
      return (
        <div className="group flex flex-col items-end gap-1">
          <InlineUserMessageEditor
            initialText={parsedEdit.editedText}
            onCancel={() => setEditing(false)}
            onSubmit={(editedText) =>
              ctx.onEditUserMessage!({
                messageId: row.message.id,
                originalText: parsedEdit.editedText,
                editedText,
              })
            }
          />
        </div>
      );
    }
    const originalLink =
      originalId !== null ? (
        <EditedMessageOriginalLink
          originalId={originalId}
          originalExcerpt={parsedEdit.originalExcerpt}
          onScrollToMessage={ctx.onScrollToMessage}
        />
      ) : null;
    const newerEditLink =
      latestEdit !== null ? (
        <OriginalMessageEditedLink
          editCount={edits.length}
          latestEditId={latestEdit.id}
          label={edits.length === 1 ? "Newer edit" : `Newer edits (${edits.length})`}
          onScrollToMessage={ctx.onScrollToMessage}
        />
      ) : null;
    const repliesControl =
      replies.length > 0 ? (
        <MessageRepliesButton count={replies.length}>
          {replies.map((reply) => (
            <div key={reply.id} className="min-w-0" data-message-reply-id={reply.id}>
              <ChatMarkdown
                text={reply.text}
                cwd={ctx.markdownCwd}
                threadRef={ctx.threadRef ?? undefined}
                isStreaming={false}
                assetRevision={reply.id}
                sourceMessageId={reply.id}
                skills={ctx.skills}
              />
              <p className="mt-1 text-muted-foreground text-xs tabular-nums">
                {formatShortTimestamp(reply.createdAt, ctx.timestampFormat)}
              </p>
            </div>
          ))}
        </MessageRepliesButton>
      ) : null;
    const collapsedMeta =
      originalLink !== null || newerEditLink !== null || repliesControl !== null ? (
        <div className="flex flex-wrap items-center justify-end gap-2 pe-1">
          {originalLink}
          {newerEditLink}
          {repliesControl}
        </div>
      ) : null;
    const expandedFooter = (
      <div className="flex w-full max-w-[85%] sm:max-w-[80%] flex-wrap items-center justify-end gap-1 sm:gap-1.5 pe-1 text-xs tabular-nums">
        {originalLink}
        {newerEditLink}
        {repliesControl}
        {originalLink !== null || newerEditLink !== null || repliesControl !== null ? (
          <span aria-hidden className="text-muted-foreground/50">
            ·
          </span>
        ) : null}
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          <Tooltip>
            <TooltipTrigger render={<p className="text-muted-foreground text-xs tabular-nums" />}>
              {formatShortTimestamp(row.message.createdAt, ctx.timestampFormat)}
            </TooltipTrigger>
            <TooltipPopup>
              {formatChatTimestampTooltip(row.message.createdAt, ctx.timestampFormat)}
            </TooltipPopup>
          </Tooltip>
          <div className="flex items-center gap-0.5">
            {ctx.onEditUserMessage !== undefined && parsedEdit.editedText.trim().length > 0 ? (
              <EditUserMessageButton onClick={() => setEditing(true)} />
            ) : null}
            {parsedEdit.editedText.trim().length > 0 ? (
              <MessageCopyButton text={parsedEdit.editedText} variant="ghost" />
            ) : null}
            <DeleteMessageButton messageId={row.message.id} />
          </div>
        </div>
      </div>
    );
    const deliveryNotice = (
      <>
        {showDeliveryIndicator ? (
          <MessageDeliveryIndicator
            state={deliveryState}
            providerName={ctx.deliveryProviderName}
            waitingForCapacity={ctx.deliveryWaitingForCapacity}
            capacityWait={ctx.deliveryCapacityWait}
          />
        ) : null}
        {unsent ? (
          <UnsentMessageIndicator messageId={row.message.id} detail={unsent.detail} />
        ) : null}
      </>
    );
    return (
      <EditedMessageChipRow
        messageId={row.message.id}
        isHighlighted={isHighlighted}
        expanded={editExpanded}
        onToggleExpanded={() => setEditExpanded((expanded) => !expanded)}
        renderEditedBody={
          <CollapsibleUserMessageBody
            text={parsedEdit.editedText}
            terminalContexts={[]}
            skills={ctx.skills}
            markdownCwd={ctx.markdownCwd}
          />
        }
        collapsedMeta={collapsedMeta}
        expandedFooter={expandedFooter}
        deliveryNotice={deliveryNotice}
      />
    );
  }

  const originalText =
    voiceNotes.length > 0 && elementContextState.promptText === "[Voice note attached]"
      ? ""
      : visibleAttachmentMessageText(elementContextState.promptText, userImages.length > 0);
  const editedText = latestEdit === null ? undefined : parseEditedMessage(latestEdit)?.editedText;
  const showOriginal = originalVersionForEditId === latestEdit?.id;
  const effectiveUserText = showOriginal ? originalText : (editedText ?? originalText);
  const editableText = (editedText ?? originalText).trim();
  const copyText = visibleAttachmentMessageText(
    !showOriginal && editedText !== undefined ? editedText : displayedUserMessage.copyText,
    userImages.length > 0,
  );
  const questionResponse =
    editedText === undefined || showOriginal
      ? parseUserInputResponseMessage(row.message.id, effectiveUserText)
      : null;
  const canEditUserMessage =
    !row.message.senderThreadId &&
    ctx.onEditUserMessage !== undefined &&
    editableText.length > 0 &&
    row.message.voiceTranscript !== true;

  const messageFooter = (
    <div
      data-chat-search-ignore="true"
      className={
        row.message.senderThreadId
          ? "mt-1.5 sm:mt-2 flex w-full flex-wrap items-center justify-start gap-x-2 gap-y-1 text-xs tabular-nums"
          : "flex w-full max-w-[85%] sm:max-w-[80%] flex-wrap items-center justify-end gap-1 sm:gap-1.5 pe-1 text-xs tabular-nums"
      }
    >
      {latestEdit !== null ? (
        <>
          <OriginalMessageEditedLink
            editCount={edits.length}
            latestEditId={latestEdit.id}
            onScrollToMessage={ctx.onScrollToMessage}
          />
          <button
            type="button"
            className="cursor-pointer text-caption text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            onClick={() => setOriginalVersionForEditId(showOriginal ? null : latestEdit.id)}
          >
            {showOriginal ? "Show latest" : "Show original"}
          </button>
          <span aria-hidden className="text-muted-foreground/50">
            ·
          </span>
        </>
      ) : null}
      {replies.length > 0 ? (
        <MessageRepliesButton count={replies.length}>
          {replies.map((reply) => (
            <div key={reply.id} className="min-w-0" data-message-reply-id={reply.id}>
              <ChatMarkdown
                text={reply.text}
                cwd={ctx.markdownCwd}
                threadRef={ctx.threadRef ?? undefined}
                isStreaming={false}
                assetRevision={reply.id}
                sourceMessageId={reply.id}
                skills={ctx.skills}
              />
              <p className="mt-1 text-muted-foreground text-xs tabular-nums">
                {formatShortTimestamp(reply.createdAt, ctx.timestampFormat)}
              </p>
            </div>
          ))}
        </MessageRepliesButton>
      ) : null}
      <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
        <Tooltip>
          <TooltipTrigger render={<p className="text-muted-foreground text-xs tabular-nums" />}>
            {formatShortTimestamp(row.message.createdAt, ctx.timestampFormat)}
          </TooltipTrigger>
          <TooltipPopup>
            {formatChatTimestampTooltip(row.message.createdAt, ctx.timestampFormat)}
          </TooltipPopup>
        </Tooltip>
        <div className="flex items-center gap-0.5">
          {canRevertAgentWork && <RevertUserMessageButton messageId={row.message.id} />}
          {canEditUserMessage ? <EditUserMessageButton onClick={() => setEditing(true)} /> : null}
          {Boolean(row.message.senderThreadId) && displayedUserMessage.copyText ? (
            <ReplyToMessageButton text={displayedUserMessage.copyText} />
          ) : null}
          {copyText && <MessageCopyButton text={copyText} variant="ghost" />}
          <DeleteMessageButton messageId={row.message.id} />
        </div>
      </div>
      {showDeliveryIndicator ? (
        <MessageDeliveryIndicator
          state={deliveryState}
          providerName={ctx.deliveryProviderName}
          waitingForCapacity={ctx.deliveryWaitingForCapacity}
          capacityWait={ctx.deliveryCapacityWait}
        />
      ) : null}
      {unsent ? (
        <UnsentMessageIndicator
          messageId={row.message.id}
          detail={unsent.detail}
          className={row.message.senderThreadId ? "ml-auto" : undefined}
        />
      ) : null}
    </div>
  );

  const senderThreadId = row.message.senderThreadId;
  const visibleRegularImages = regularImages.filter(
    (image) => !image.previewUnavailable && !ctx.unavailableImageIds.has(messageImageId(image.id)),
  );
  const hasVisibleBubbleContent =
    voiceNotes.length > 0 ||
    visibleRegularImages.length > 0 ||
    previewAnnotations.length > 0 ||
    elementContexts.length > 0 ||
    terminalContexts.length > 0 ||
    effectiveUserText.trim().length > 0 ||
    interrupted.titles.length > 0 ||
    (row.message.inputOrigin === "transcription" && voiceNotes.length === 0) ||
    Boolean(senderThreadId);
  if (!hasVisibleBubbleContent && regularImages.length > 0) {
    return null;
  }
  if (editing && canEditUserMessage && ctx.onEditUserMessage !== undefined) {
    return (
      <div className="group flex flex-col items-end gap-1">
        <InlineUserMessageEditor
          initialText={editableText}
          onCancel={() => setEditing(false)}
          onSubmit={(editedText) =>
            ctx.onEditUserMessage!({
              messageId: row.message.id,
              originalText: editableText,
              editedText,
            })
          }
        />
      </div>
    );
  }
  return (
    <div
      className={
        senderThreadId
          ? "group flex items-start gap-2 sm:gap-2.5"
          : "group flex flex-col items-end gap-0.5 sm:gap-1"
      }
      style={senderThreadId ? senderHueStyle(senderThreadId) : undefined}
    >
      {senderThreadId ? (
        <SenderThreadAvatar
          routeRef={ctx.threadRef}
          environmentId={ctx.activeThreadEnvironmentId}
          senderThreadId={senderThreadId}
          title={row.message.senderThreadTitle}
          viaMessages={isMessagesBridgeText({
            senderThreadId,
            senderThreadTitle: row.message.senderThreadTitle,
            threadId: ctx.threadRef?.threadId ?? null,
          })}
        />
      ) : null}
      <div
        data-chat-search-row-surface="true"
        className={cn(
          senderThreadId
            ? `${SENDER_BUBBLE_CLASS_NAME} max-w-[min(90%,calc(100%-2.625rem))]`
            : "relative max-w-[85%] sm:max-w-[80%] rounded-[14px] rounded-tr-[5px] border border-[var(--gold-line)] bg-[var(--gold-tint)] px-3 py-2 sm:px-3.5 sm:py-3 transition-shadow",
          isHighlighted && "ring-2 ring-ring/70 ring-offset-1 ring-offset-background",
        )}
      >
        {voiceNotes.length > 0 && (
          <div className="mb-2 flex flex-col gap-2">
            {voiceNotes.map((note) => (
              <VoiceNoteChip
                key={note.id}
                src={note.previewUrl}
                durationMs={note.durationMs}
                transcript={note.transcript}
                pending={ctx.pendingMessageIds.has(row.message.id)}
              />
            ))}
          </div>
        )}
        <UserMessageImageGrid
          images={regularImages}
          environmentId={ctx.activeThreadEnvironmentId}
          className="mb-2"
          unavailableImageIds={ctx.unavailableImageIds}
          onOpenImage={ctx.onOpenTimelineImage}
        />
        {previewAnnotations.map((annotation, index) => (
          <UserMessagePreviewAnnotationCard
            key={annotation.id}
            annotation={annotation}
            image={previewImages[index] ?? null}
          />
        ))}
        {elementContexts.length > 0 ? (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {elementContexts.map((context) => (
              <UserMessageElementContextChip
                key={`${context.header}:${context.body}`}
                context={context}
              />
            ))}
          </div>
        ) : null}
        {incomingMessages !== null ? (
          <div className="mb-1 text-xs font-semibold text-foreground/85">
            {incomingMessages.senderName}
          </div>
        ) : null}
        {questionResponse ? (
          <div className="space-y-2.5">
            {questionResponse.sections.map((section) => (
              <div key={section.offset} className="space-y-0.5">
                {section.question ? <AnsweredQuestionQuote question={section.question} /> : null}
                <CollapsibleUserMessageBody
                  text={section.answer}
                  terminalContexts={[]}
                  skills={ctx.skills}
                  markdownCwd={ctx.markdownCwd}
                />
              </div>
            ))}
            {questionResponse.preferFewerQuestions ? (
              <p className="text-xs text-muted-foreground">Ask fewer questions</p>
            ) : null}
          </div>
        ) : (
          <CollapsibleUserMessageBody
            text={effectiveUserText}
            terminalContexts={terminalContexts}
            skills={ctx.skills}
            markdownCwd={ctx.markdownCwd}
          />
        )}
        {interrupted.titles.length > 0 ? (
          <div className="mt-2 flex flex-col items-start gap-1">
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-micro font-medium text-amber-800 transition-colors hover:bg-amber-500/20 dark:text-amber-400"
              aria-expanded={interruptedExpanded}
              data-scroll-anchor-ignore
              onClick={() => setInterruptedExpanded((expanded) => !expanded)}
            >
              <OctagonXIcon className="size-3 shrink-0" aria-hidden />
              <span>{describeInterruptedTasks(interrupted.titles)}</span>
            </button>
            {interruptedExpanded ? (
              <div className="rounded-md border border-border bg-background/60 px-2 py-1.5 text-caption text-muted-foreground">
                <p className="mb-1">
                  Sending this message cancelled these. The agent was told to restart any that are
                  still needed.
                </p>
                <ul className="list-inside list-disc space-y-0.5">
                  {interrupted.titles.map((title, index) => (
                    // Index is part of the key on purpose: two tasks can carry
                    // the same title, and this list is parsed from immutable
                    // message text, so it never reorders or grows.
                    // eslint-disable-next-line react/no-array-index-key
                    <li key={`${index}:${title}`} className="truncate">
                      {title}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
        {row.message.inputOrigin === "transcription" && voiceNotes.length === 0 ? (
          <div className="mt-2 flex justify-start">
            <span className="rounded-full border border-border bg-background/55 px-2 py-0.5 text-micro font-medium text-muted-foreground">
              Transcribed
            </span>
          </div>
        ) : null}
        {senderThreadId ? messageFooter : null}
      </div>
      {!senderThreadId ? messageFooter : null}
    </div>
  );
}

/**
 * WhatsApp-style delivery state for a user message.
 *
 * One check means the orchestrator stored it; two mean the provider actually
 * pulled it into its agent loop. The gap between them is the steering window —
 * a message sent mid-turn waits in the prompt queue, and until now there was no
 * way to tell a steer that had landed from one the CLI had not reached.
 *
 * Unlike the timestamp and copy button beside it, this is not gated on hover:
 * an indicator you have to go looking for cannot answer "did that land?".
 */
function MessageDeliveryIndicator({
  state,
  providerName,
  waitingForCapacity,
  capacityWait,
}: {
  state: Exclude<MessageDeliveryState, "pending"> | "pending";
  providerName: string;
  waitingForCapacity: boolean;
  capacityWait?: ProviderMessageCapacityWait | null;
}) {
  const { slotHold } = use(TimelineRowActivityCtx);
  const label = messageDeliveryLabel(
    state,
    providerName,
    waitingForCapacity,
    capacityWait,
    slotHold,
  );
  const tooltipLabel =
    state === "sent" &&
    waitingForCapacity &&
    !capacityWait?.savingUsage &&
    capacityWait?.activeCount != null &&
    capacityWait.limit > 0
      ? `${label} · ${capacityWait.activeCount}/${capacityWait.limit} active slots`
      : label;
  const showInlineStatus = state !== "read";

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              "flex shrink-0 items-center gap-1 text-caption font-medium text-muted-foreground",
              // Delivered reads in the accent: it is the one state worth
              // noticing at a glance.
              state === "read" && "text-gold-700 dark:text-gold-400",
            )}
            aria-label={label}
            role="status"
          />
        }
      >
        {state === "pending" ? (
          <LoaderCircleIcon className="size-3 animate-spin" aria-hidden />
        ) : state === "read" ? (
          // Overlapped pair, second check tucked left — the WhatsApp shape.
          <span className="flex items-center">
            <CheckIcon className="size-3.5" aria-hidden />
            <CheckIcon className="-ms-2 size-3.5" aria-hidden />
          </span>
        ) : (
          <CheckIcon className="size-3" aria-hidden />
        )}
        {showInlineStatus ? <span>{label}</span> : null}
      </TooltipTrigger>
      <TooltipPopup>{tooltipLabel}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * Replaces the delivery indicator when a message's turn failed for good, so
 * the row stops promising it is queued. Send again delivers the same message
 * with the thread's current model.
 */
function UnsentMessageIndicator({
  messageId,
  detail,
  className,
}: {
  messageId: MessageId;
  detail: string;
  className?: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  // Sending again would be refused the same way until the board changes.
  const vibeRefusal = parseVibeChatInactiveDetail(detail);
  if (vibeRefusal) {
    return (
      <VibeChatInactiveIndicator
        remedy={vibeRefusal.remedy}
        message={vibeRefusal.message}
        threadRef={ctx.threadRef}
        className={className}
      />
    );
  }
  // The board owns this delivery and checks for late receipts before retrying.
  if (isVibeBuilderPickup(messageId)) {
    return (
      <span role="status" className={cn("text-caption text-muted-foreground", className)}>
        Not sent. Retry the item in Vibe.
      </span>
    );
  }
  const sending = ctx.sendingAgainMessageIds.has(messageId);

  return (
    <span className={cn("flex shrink-0 items-center gap-1.5", className)}>
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              className="flex items-center gap-1 text-caption font-medium text-muted-foreground"
              aria-label={`Not sent: ${detail}`}
              role="status"
            />
          }
        >
          <CircleAlertIcon className="size-3" aria-hidden />
          <span>Not sent</span>
        </TooltipTrigger>
        <TooltipPopup className="max-w-80">{detail}</TooltipPopup>
      </Tooltip>
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={sending}
        aria-busy={sending || undefined}
        onClick={() => ctx.onSendAgain(messageId)}
      >
        {sending ? (
          <LoaderCircleIcon
            className="size-3 animate-spin motion-reduce:animate-none"
            aria-hidden
          />
        ) : null}
        {sending ? "Sending…" : "Send again"}
      </Button>
    </span>
  );
}

function RevertUserMessageButton({ messageId }: { messageId: MessageId }) {
  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={activity.isRevertingCheckpoint || activity.isWorking}
            onClick={() => ctx.onRevertUserMessage(messageId)}
            aria-label="Revert to this message"
            className="max-md:size-7 max-md:px-0 pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-7"
          />
        }
      >
        <Undo2Icon className="size-3" />
      </TooltipTrigger>
      <TooltipPopup side="top">Revert to this message</TooltipPopup>
    </Tooltip>
  );
}

/** Quotes a non-self message into the composer and focuses the input box. */
export function ReplyToMessageButton({ text }: { text: string }) {
  const ctx = use(TimelineRowCtx);
  const onReply = ctx.onReplyToMessage;
  if (onReply === undefined || text.trim().length === 0) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => onReply(text)}
            aria-label="Reply to message"
            className="max-md:size-7 max-md:px-0 pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-7"
          />
        }
      >
        <ReplyIcon className="size-3" />
      </TooltipTrigger>
      <TooltipPopup side="top">Reply</TooltipPopup>
    </Tooltip>
  );
}

/** Deletes a message for good, after a confirmation the chat view shows. */
export function DeleteMessageButton({ messageId }: { messageId: MessageId }) {
  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);
  const onDelete = ctx.onDeleteMessage;
  if (onDelete === undefined) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={activity.isWorking}
            onClick={() => onDelete(messageId)}
            aria-label="Delete message"
            className="max-md:size-7 max-md:px-0 pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-7"
          />
        }
      >
        <Trash2Icon className="size-3" />
      </TooltipTrigger>
      <TooltipPopup side="top">
        {activity.isWorking ? "Stop the chat to delete a message" : "Delete message"}
      </TooltipPopup>
    </Tooltip>
  );
}
