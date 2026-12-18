import { replyCountLabel } from "@t3tools/client-runtime/state/message-replies";
import type { EnvironmentId, MessageId, ScopedThreadRef, TurnId } from "@t3tools/contracts";
import { automaticMessageChip } from "@t3tools/shared/automaticMessages";
import {
  isIncomingMessagesOrigin,
  parseIncomingMessagesText,
} from "@t3tools/shared/incomingMessagesDisplay";
import { parseEditedMessage } from "@t3tools/shared/messageEdit";
import { unwrapProposedPlanBlocks } from "@t3tools/shared/proposedPlans";
import { extractReferencedLinks } from "@t3tools/shared/referencedLinks";
import { hasChatSender, stripSenderIntroduction } from "@t3tools/shared/senderIntroduction";
import { parseShipItMessage } from "@t3tools/shared/shipIt";
import {
  parseUserInputResponseMessage,
  visibleAttachmentMessageText,
} from "@t3tools/shared/userMessagePresentation";
import { Markdown } from "react-native-nitro-markdown";
import { Pressable, type ColorValue, View } from "react-native";
import Animated, { FadeIn, FadeInUp } from "react-native-reanimated";

import { SymbolView } from "../../../components/AppSymbol";
import { AppText as Text } from "../../../components/AppText";
import { CopyTextButton } from "../../../components/CopyTextButton";
import { MarkdownErrorBoundary } from "../../../components/MarkdownErrorBoundary";
import { cn } from "../../../lib/cn";
import type { ThreadFeedEntry } from "../../../lib/threadActivity";
import {
  hasNativeSelectableMarkdownText,
  SelectableMarkdownText,
  type SelectableMarkdownSkill,
} from "../../../native/SelectableMarkdownText";
import { MessageLinkPreviews } from "../MessageLinkPreviews";
import { messageThreadImage, type ThreadImageGalleryOpener } from "../threadImageGallery";
import type { MarkdownStyleSets } from "./threadFeedMarkdown";
import {
  AutomaticMessageChipRow,
  DeleteMessageButton,
  EditedMessageChipRow,
  EditMessageButton,
  formatMessageTime,
  MessageAttachmentImage,
  MessageVoiceNote,
  ReplyMessageButton,
  SenderThreadChip,
  ShipItMessageChipRow,
  type FeedMessage,
} from "./threadFeedMessageChrome";
import type { ReviewCommentColors } from "./threadFeedReviewComment";
import { AnsweredQuestionQuote, isFreshTimestamp, UserMessageContent } from "./threadFeedRows";

export interface FeedMessageEntryProps {
  readonly environmentId: EnvironmentId;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill>;
  readonly terminalAssistantMessageIds: ReadonlySet<string>;
  readonly unsettledTurnId: TurnId | null;
  readonly imageGallery: ThreadImageGalleryOpener;
  readonly onMarkdownLinkPress: (href: string) => void;
  readonly onOpenSenderThread: (target: ScopedThreadRef) => void;
  readonly iconSubtleColor: string | ColorValue;
  readonly userBubbleColor: string | ColorValue;
  readonly markdownStyles: MarkdownStyleSets;
  readonly reviewCommentColors: ReviewCommentColors;
  readonly reviewCommentBubbleWidth: number;
  readonly userBubbleMaxWidth: number;
  /** Agent replies posted to each of the person's messages, by the message they answer. */
  readonly repliesByMessageId: ReadonlyMap<string, ReadonlyArray<FeedMessage>>;
  readonly onOpenReplies: (messageId: string) => void;
  /** Follow-up edited messages linked to each original message id. */
  readonly editsByOriginalId: ReadonlyMap<string, ReadonlyArray<FeedMessage>>;
  readonly originalVersionForEditId: MessageId | null;
  readonly onToggleOriginalVersion: (editId: MessageId) => void;
  readonly highlightedMessageId: MessageId | null;
  readonly onScrollToMessage: (messageId: MessageId) => void;
  readonly onStartEditMessage?: (input: {
    readonly messageId: MessageId;
    readonly originalText: string;
  }) => void;
  readonly onReplyToMessage?: ((text: string) => void) | undefined;
  /** Asks to delete a message for good, after an in-app confirmation. */
  readonly onDeleteMessage: (messageId: MessageId) => void;
}

/**
 * Renders a message feed entry (settings-update divider, user message bubble
 * or chip row, or assistant response) directly as feed item JSX.
 */
export function renderFeedMessageEntry(
  entry: Extract<ThreadFeedEntry, { type: "message" }>,
  props: FeedMessageEntryProps,
) {
  const { markdownStyles, iconSubtleColor, userBubbleColor } = props;

  if (entry.settingsUpdate) {
    const { description, completed } = entry.settingsUpdate;
    return (
      <View
        className="flex-row items-center gap-3 py-2"
        accessible
        accessibilityLabel={`Settings updated: ${description}. ${completed ? "Switch complete" : "Applying settings"}`}
      >
        <View className="h-px flex-1 bg-neutral-300 dark:bg-neutral-700" />
        <View className="max-w-[80%] flex-row items-center gap-1.5">
          <Text className="shrink text-center text-xs text-neutral-600 dark:text-neutral-400">
            {description}
          </Text>
          {completed ? <SymbolView name="checkmark" size={12} tintColor={iconSubtleColor} /> : null}
        </View>
        <View className="h-px flex-1 bg-neutral-300 dark:bg-neutral-700" />
      </View>
    );
  }

  const { message } = entry;
  const isUser = message.role === "user";
  const styles = isUser && !message.senderThreadId ? markdownStyles.user : markdownStyles.assistant;
  const timestampLabel = formatMessageTime(isUser ? message.createdAt : message.updatedAt);
  const attachments = message.attachments ?? [];
  const hasReviewCommentContext = message.text.includes("<review_comment");
  const assistantTurnStillInProgress =
    message.role === "assistant" &&
    props.unsettledTurnId !== null &&
    message.turnId === props.unsettledTurnId;
  const showAssistantMeta =
    message.role === "assistant" &&
    props.terminalAssistantMessageIds.has(message.id) &&
    !assistantTurnStillInProgress &&
    !message.streaming;

  if (isUser) {
    // Incoming Messages bridge texts carry internal model instructions; show
    // only the contact name and their message while keeping the full prompt
    // intact for the model. Other chat-to-chat messages drop their opening
    // "From the X chat:" clause since the sender chip already names them.
    const incomingMessages = isIncomingMessagesOrigin(message)
      ? parseIncomingMessagesText(message.text)
      : null;
    const originalText = visibleAttachmentMessageText(
      incomingMessages !== null
        ? incomingMessages.body
        : hasChatSender(message)
          ? stripSenderIntroduction(message.text)
          : message.text,
      attachments.some((attachment) => attachment.type === "image"),
    );
    const replyCount = props.repliesByMessageId.get(message.id)?.length ?? 0;
    const edits = props.editsByOriginalId.get(message.id) ?? [];
    const latestEdit = edits.at(-1) ?? null;
    const isHighlighted = props.highlightedMessageId === message.id;
    const parsedEdit = parseEditedMessage(message);
    const parsedShipIt = parsedEdit === null ? parseShipItMessage(message) : null;
    const enterAnimated = isFreshTimestamp(message.createdAt);

    if (parsedShipIt !== null) {
      return (
        <Animated.View
          className="mb-2.5 items-end"
          {...(enterAnimated ? { entering: FadeInUp.duration(220) } : {})}
        >
          <ShipItMessageChipRow
            key={message.id}
            parsedShipIt={parsedShipIt}
            highlighted={isHighlighted}
            iconSubtleColor={iconSubtleColor}
            userBubbleMaxWidth={props.userBubbleMaxWidth}
            timestampLabel={timestampLabel}
            replyCount={replyCount}
            onOpenReplies={() => props.onOpenReplies(message.id)}
            onDelete={() => props.onDeleteMessage(message.id)}
          />
        </Animated.View>
      );
    }

    if (parsedEdit !== null) {
      return (
        <Animated.View
          className="mb-2.5 items-end"
          {...(enterAnimated ? { entering: FadeInUp.duration(220) } : {})}
        >
          <EditedMessageChipRow
            key={message.id}
            parsedEdit={parsedEdit}
            highlighted={isHighlighted}
            iconSubtleColor={iconSubtleColor}
            userBubbleMaxWidth={props.userBubbleMaxWidth}
            timestampLabel={timestampLabel}
            replyCount={replyCount}
            laterEditCount={edits.length}
            latestLaterEditId={latestEdit?.id ?? null}
            onOpenReplies={() => props.onOpenReplies(message.id)}
            onScrollToMessage={props.onScrollToMessage}
            {...(props.onStartEditMessage && parsedEdit.editedText.trim().length > 0
              ? {
                  onEdit: () =>
                    props.onStartEditMessage!({
                      messageId: message.id,
                      originalText: parsedEdit.editedText,
                    }),
                }
              : {})}
            onDelete={() => props.onDeleteMessage(message.id)}
          />
        </Animated.View>
      );
    }

    const editedText = latestEdit === null ? undefined : parseEditedMessage(latestEdit)?.editedText;
    const showOriginal = props.originalVersionForEditId === latestEdit?.id;
    const userText = showOriginal ? originalText : (editedText ?? originalText);
    const questionResponse =
      editedText === undefined || showOriginal
        ? parseUserInputResponseMessage(message.id, userText)
        : null;
    const editableText = (editedText ?? originalText).trim();
    const canEditUserMessage =
      !message.senderThreadId &&
      props.onStartEditMessage !== undefined &&
      editableText.length > 0 &&
      !(attachments.some((a) => a.type === "audio") && editableText === "[Voice note attached]");

    const messageFooter = (
      <View
        className={
          message.senderThreadId
            ? "mt-0.5 flex-row items-center gap-1"
            : "mt-0.5 flex-row flex-wrap items-center justify-end gap-1 pr-0.5"
        }
      >
        {latestEdit !== null ? (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${edits.length === 1 ? "Edited" : `Edited (${edits.length})`}. Jump to edited message.`}
              onPress={() => props.onScrollToMessage(latestEdit.id)}
              hitSlop={6}
              className="px-1 py-0.5 active:opacity-60"
            >
              <Text className="font-sans text-[11px] text-foreground-muted">
                {edits.length === 1 ? "Edited" : `Edited (${edits.length})`}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => props.onToggleOriginalVersion(latestEdit.id)}
              hitSlop={6}
              className="px-1 py-0.5 active:opacity-60"
            >
              <Text className="font-sans text-[11px] text-foreground-muted">
                {showOriginal ? "Show latest" : "Show original"}
              </Text>
            </Pressable>
          </>
        ) : null}
        {replyCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${replyCountLabel(replyCount)} to this message. Show them.`}
            onPress={() => props.onOpenReplies(message.id)}
            hitSlop={6}
            className="min-h-8 flex-row items-center gap-1 rounded-full px-2"
          >
            <SymbolView
              name="arrow.turn.left.up"
              size={12}
              tintColor={iconSubtleColor}
              type="monochrome"
            />
            <Text className="font-t3-medium text-xs text-neutral-600 dark:text-neutral-400">
              {replyCountLabel(replyCount)}
            </Text>
          </Pressable>
        ) : null}
        <Text className="font-t3-medium text-xs tabular-nums text-neutral-600 dark:text-neutral-400">
          {timestampLabel}
        </Text>
        <View className="flex-row items-center gap-2.5">
          {canEditUserMessage ? (
            <EditMessageButton
              onPress={() =>
                props.onStartEditMessage!({ messageId: message.id, originalText: editableText })
              }
              tintColor={iconSubtleColor}
            />
          ) : null}
          {Boolean(message.senderThreadId) &&
          props.onReplyToMessage !== undefined &&
          userText.trim().length > 0 ? (
            <ReplyMessageButton
              onPress={() => props.onReplyToMessage!(userText)}
              tintColor={iconSubtleColor}
            />
          ) : null}
          {userText.trim().length > 0 ? (
            <CopyTextButton
              accessibilityLabel="Copy message"
              text={userText}
              tintColor={iconSubtleColor}
              buttonSize={28}
              iconSize={13}
            />
          ) : null}
          <DeleteMessageButton
            onPress={() => props.onDeleteMessage(message.id)}
            tintColor={iconSubtleColor}
          />
        </View>
      </View>
    );
    const automaticChip = automaticMessageChip(message);
    if (automaticChip !== null) {
      return (
        <Animated.View
          className="mb-2.5 items-end"
          {...(enterAnimated ? { entering: FadeInUp.duration(220) } : {})}
        >
          <AutomaticMessageChipRow
            key={message.id}
            chip={automaticChip}
            text={userText}
            attachments={attachments}
            environmentId={props.environmentId}
            imageGallery={props.imageGallery}
            userBubbleMaxWidth={props.userBubbleMaxWidth}
            iconSubtleColor={iconSubtleColor}
            onDelete={() => props.onDeleteMessage(message.id)}
          />
        </Animated.View>
      );
    }
    const visibleAttachments = attachments.filter(
      (attachment) =>
        attachment.type === "audio" ||
        !props.imageGallery.unavailable.has(messageThreadImage(attachment).id),
    );
    const showUserText =
      userText.trim().length > 0 &&
      !(attachments.some((a) => a.type === "audio") && userText === "[Voice note attached]");
    if (!showUserText && visibleAttachments.length === 0 && !message.senderThreadId) {
      return null;
    }
    return (
      <Animated.View
        className={message.senderThreadId ? "mb-3 items-start" : "mb-3 items-end"}
        {...(enterAnimated ? { entering: FadeInUp.duration(220) } : {})}
      >
        <View
          className={cn(
            "min-w-0 gap-2 rounded-[20px] px-3.5 py-2.5",
            message.senderThreadId ? "rounded-tl-[6px]" : "rounded-tr-[6px]",
          )}
          style={{
            backgroundColor: message.senderThreadId ? "rgba(14, 165, 233, 0.07)" : userBubbleColor,
            maxWidth: props.userBubbleMaxWidth,
            ...(hasReviewCommentContext ? { width: props.reviewCommentBubbleWidth } : null),
            ...(isHighlighted ? { borderColor: "#d9a93a", borderWidth: 1.5 } : null),
          }}
        >
          {message.senderThreadId ? (
            <SenderThreadChip
              environmentId={props.environmentId}
              senderThreadId={message.senderThreadId}
              title={incomingMessages ? incomingMessages.senderName : message.senderThreadTitle}
              onOpen={props.onOpenSenderThread}
            />
          ) : null}
          {questionResponse ? (
            <View className="gap-2.5">
              {questionResponse.sections.map((section) => (
                <View key={section.offset} className="gap-0.5">
                  {section.question ? (
                    <AnsweredQuestionQuote
                      question={section.question}
                      onUserBubble={!message.senderThreadId}
                    />
                  ) : null}
                  <UserMessageContent
                    text={section.answer}
                    markdownStyles={styles}
                    reviewCommentColors={props.reviewCommentColors}
                    onUserBubble={!message.senderThreadId}
                    skills={props.skills}
                    onLinkPress={props.onMarkdownLinkPress}
                  />
                </View>
              ))}
              {questionResponse.preferFewerQuestions ? (
                <Text
                  className={
                    message.senderThreadId
                      ? "text-xs text-foreground-muted"
                      : "text-xs text-user-bubble-foreground-muted"
                  }
                >
                  Ask fewer questions
                </Text>
              ) : null}
            </View>
          ) : showUserText ? (
            <UserMessageContent
              text={userText}
              markdownStyles={styles}
              reviewCommentColors={props.reviewCommentColors}
              onUserBubble={!message.senderThreadId}
              skills={props.skills}
              onLinkPress={props.onMarkdownLinkPress}
            />
          ) : null}
          {visibleAttachments.map((attachment) => {
            if (attachment.type === "audio")
              return (
                <MessageVoiceNote
                  key={attachment.id}
                  environmentId={props.environmentId}
                  attachment={attachment}
                />
              );
            return (
              <MessageAttachmentImage
                key={attachment.id}
                environmentId={props.environmentId}
                attachment={attachment}
                className="aspect-[1.3] w-full rounded-[14px] bg-white/15"
                imageGallery={props.imageGallery}
              />
            );
          })}
          {message.senderThreadId ? (
            <Text className="mt-1 text-xs text-foreground-muted">Sent by another thread</Text>
          ) : null}
          {message.senderThreadId ? messageFooter : null}
        </View>
        {!message.senderThreadId ? messageFooter : null}
      </Animated.View>
    );
  }

  // A `<proposed_plan>` block is shown as its plan; the feed draws no plan
  // card, so the plan stays but its raw tags go.
  const assistantText = unwrapProposedPlanBlocks(message.text);
  const referencedLinks = message.streaming ? [] : extractReferencedLinks(assistantText, 4);

  const visibleAssistantAttachments = attachments.filter(
    (attachment) =>
      attachment.type === "audio" ||
      !props.imageGallery.unavailable.has(messageThreadImage(attachment).id),
  );
  // Skip empty assistant messages (no text, no available attachments) — they
  // would render as an orphaned timestamp and break adjacent activity-group merging.
  if (assistantText.trim().length === 0 && visibleAssistantAttachments.length === 0) {
    return null;
  }

  const enterAnimated = isFreshTimestamp(message.createdAt);
  return (
    <Animated.View
      className={cn(showAssistantMeta ? "mb-3 px-1" : "mb-1.5 px-1")}
      {...(enterAnimated ? { entering: FadeIn.duration(220) } : {})}
    >
      {message.replyTo ? (
        <View className="mb-1.5 flex-row items-start gap-1.5">
          <SymbolView
            name="arrow.turn.left.up"
            size={12}
            tintColor={iconSubtleColor}
            type="monochrome"
          />
          <Text numberOfLines={2} className="shrink text-xs text-foreground-muted">
            Replying to “{message.replyTo.excerpt}”
          </Text>
        </View>
      ) : null}
      {assistantText.trim().length > 0 ? (
        <MarkdownErrorBoundary
          fallbackText={assistantText}
          fallbackStyle={{
            color: styles.nativeTextStyle.color,
            fontSize: styles.nativeTextStyle.fontSize,
            lineHeight: styles.nativeTextStyle.lineHeight,
          }}
        >
          {hasNativeSelectableMarkdownText() ? (
            <SelectableMarkdownText
              markdown={assistantText}
              skills={props.skills}
              textStyle={styles.nativeTextStyle}
              onLinkPress={props.onMarkdownLinkPress}
            />
          ) : (
            <Markdown
              options={{ gfm: true }}
              renderers={styles.renderers}
              styles={styles.styles}
              theme={styles.theme}
            >
              {assistantText}
            </Markdown>
          )}
        </MarkdownErrorBoundary>
      ) : null}
      {visibleAssistantAttachments.map((attachment) => {
        if (attachment.type === "audio")
          return (
            <MessageVoiceNote
              key={attachment.id}
              environmentId={props.environmentId}
              attachment={attachment}
            />
          );
        return (
          <MessageAttachmentImage
            key={attachment.id}
            environmentId={props.environmentId}
            attachment={attachment}
            className="mt-1.5 aspect-[1.3] w-full rounded-[18px] bg-neutral-200 dark:bg-neutral-800"
            imageGallery={props.imageGallery}
          />
        );
      })}
      {referencedLinks.length > 0 ? (
        <MessageLinkPreviews
          environmentId={props.environmentId}
          links={referencedLinks}
          onOpenUrl={props.onMarkdownLinkPress}
        />
      ) : null}
      {showAssistantMeta ? (
        <View className="mt-0.5 flex-row items-center gap-2.5">
          {props.onReplyToMessage !== undefined && assistantText.trim().length > 0 ? (
            <ReplyMessageButton
              onPress={() => props.onReplyToMessage!(assistantText)}
              tintColor={iconSubtleColor}
            />
          ) : null}
          <CopyTextButton
            accessibilityLabel="Copy message"
            text={assistantText}
            tintColor={iconSubtleColor}
            buttonSize={28}
            iconSize={13}
          />
          <DeleteMessageButton
            onPress={() => props.onDeleteMessage(message.id)}
            tintColor={iconSubtleColor}
          />
          <Text className="font-t3-medium text-xs tabular-nums text-neutral-600 dark:text-neutral-400">
            {timestampLabel}
          </Text>
        </View>
      ) : null}
    </Animated.View>
  );
}
