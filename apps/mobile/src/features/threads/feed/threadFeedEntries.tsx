import { replyCountLabel } from "@t3tools/client-runtime/state/message-replies";
import {
  describeFoldedThought,
  SHORT_INLINE_THOUGHT_MAX_CHARS,
} from "@t3tools/client-runtime/state/thread-activity";
import type {
  EnvironmentId,
  MessageId,
  ScopedThreadRef,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { automaticMessageChip } from "@t3tools/shared/automaticMessages";
import {
  isIncomingMessagesOrigin,
  parseIncomingMessagesText,
} from "@t3tools/shared/incomingMessagesDisplay";
import {
  describeInterruptedTasks,
  extractTrailingInterruptedTasksNotice,
} from "@t3tools/shared/interruptedTasksNotice";
import { parseEditedMessage } from "@t3tools/shared/messageEdit";
import { formatElapsed } from "@t3tools/shared/orchestrationTiming";
import { unwrapProposedPlanBlocks } from "@t3tools/shared/proposedPlans";
import { extractReferencedLinks } from "@t3tools/shared/referencedLinks";
import { hasChatSender, stripSenderIntroduction } from "@t3tools/shared/senderIntroduction";
import { parseShipItMessage } from "@t3tools/shared/shipIt";
import {
  parseUserInputResponseMessage,
  userInputQuestionExcerpt,
  visibleAttachmentMessageText,
} from "@t3tools/shared/userMessagePresentation";
import { memo, useEffect, useMemo, useState } from "react";
import { Markdown } from "react-native-nitro-markdown";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text as NativeText,
  type ColorValue,
  useColorScheme,
  View,
} from "react-native";
import Animated, { FadeIn, FadeInUp } from "react-native-reanimated";
import { SymbolView } from "../../../components/AppSymbol";
import { AppText as Text } from "../../../components/AppText";
import { CopyTextButton } from "../../../components/CopyTextButton";
import { cn } from "../../../lib/cn";
import type { ThreadFeedEntry } from "../../../lib/threadActivity";
import {
  hasNativeSelectableMarkdownText,
  SelectableMarkdownText,
  type SelectableMarkdownSkill,
} from "../../../native/SelectableMarkdownText";
import { resolveNativeReviewDiffView } from "../../diffs/nativeReviewDiffSurface";
import {
  buildNativeReviewDiffData,
  createNativeReviewDiffTheme,
  NATIVE_REVIEW_DIFF_CONTENT_WIDTH,
} from "../../review/nativeReviewDiffAdapter";
import {
  parseReviewCommentMessageSegments,
  type ReviewInlineComment,
} from "../../review/reviewCommentSelection";
import { buildReviewParsedDiff } from "../../review/reviewModel";
import { useAppearanceCodeSurface } from "../../settings/appearance/useAppearanceCodeSurface";
import { MessageLinkPreviews } from "../MessageLinkPreviews";
import { ThreadWorkGroupToggle, ThreadWorkLog } from "../thread-work-log";
import { messageThreadImage, type ThreadImageGalleryOpener } from "../threadImageGallery";
import type { MarkdownStyleSet, MarkdownStyleSets } from "./threadFeedMarkdown";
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
  SollaToolUpdateChipRow,
  type FeedMessage,
} from "./threadFeedMessageChrome";

// Entering animations must only play for rows born just now — LegendList
// remounts rows when they scroll back into view, and replaying an entrance for
// old content would be its own kind of jank.
const FRESH_ENTRY_WINDOW_MS = 3_000;
function isFreshTimestamp(input: string): boolean {
  const timestamp = Date.parse(input);
  return Number.isFinite(timestamp) && Date.now() - timestamp < FRESH_ENTRY_WINDOW_MS;
}

export interface ReviewCommentColors {
  readonly background: ColorValue;
  readonly border: ColorValue;
  readonly mutedBackground: ColorValue;
  readonly text: ColorValue;
  readonly mutedText: ColorValue;
  readonly codeBackground: ColorValue;
}

export function useReviewCommentColors(): ReviewCommentColors {
  const colorScheme = useColorScheme();
  const isDark = colorScheme === "dark";
  const background = isDark ? "#151515" : "#ffffff";
  const border = isDark ? "#2a2a2a" : "#d7d7d7";
  const mutedBackground = isDark ? "#242424" : "#f2f2f2";
  const text = isDark ? "#f3f3f3" : "#111111";
  const mutedText = isDark ? "#8f8f8f" : "#666666";
  const codeBackground = isDark ? "#0f0f0f" : "#ffffff";

  return useMemo(
    () => ({
      background,
      border,
      mutedBackground,
      text,
      mutedText,
      codeBackground,
    }),
    [background, border, codeBackground, mutedBackground, mutedText, text],
  );
}

/**
 * A model's own working (Gemini's thinking, DeepSeek's reasoning): one quiet
 * line previewing it, opening in place to the whole thought. Raw thinking runs
 * to thousands of words a turn, which drawn in full buries the replies.
 */
function FoldedThoughtRow(props: {
  readonly text: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly markdownStyles: MarkdownStyleSets;
  readonly iconSubtleColor: string | ColorValue;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill>;
  readonly onMarkdownLinkPress: (href: string) => void;
}) {
  const thoughtStyles = props.markdownStyles.assistant;
  const { excerpt, hasHiddenContent } = describeFoldedThought(props.text);
  const canExpand =
    props.expanded || hasHiddenContent || excerpt.length > SHORT_INLINE_THOUGHT_MAX_CHARS;
  if (!canExpand) {
    return (
      <View className="mb-2 px-1">
        <View
          accessibilityLabel={`Thought: ${excerpt}`}
          className="min-h-9 flex-row items-center gap-1.5"
        >
          <SymbolView name="brain" size={14} tintColor={props.iconSubtleColor} type="monochrome" />
          {excerpt.length > 0 ? (
            <Text className="min-w-0 flex-1 font-sans text-sm text-foreground-muted">
              {excerpt}
            </Text>
          ) : null}
        </View>
      </View>
    );
  }
  if (props.expanded) {
    return (
      <View className="mb-2 px-1">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Hide thought"
          accessibilityState={{ expanded: true }}
          hitSlop={{ top: 10, bottom: 10, left: 4, right: 4 }}
          onPress={props.onToggle}
          className="flex-row items-start gap-2 py-0.5 active:opacity-75"
        >
          <View className="mt-0.5 flex-row items-center gap-1">
            <SymbolView
              name="brain"
              size={14}
              tintColor={props.iconSubtleColor}
              type="monochrome"
            />
            <SymbolView
              name="chevron.down"
              size={12}
              tintColor={props.iconSubtleColor}
              type="monochrome"
            />
          </View>
          <View className="min-w-0 flex-1 border-l border-neutral-200 pl-3 dark:border-white/[0.1]">
            {hasNativeSelectableMarkdownText() ? (
              <SelectableMarkdownText
                markdown={props.text}
                skills={props.skills}
                textStyle={thoughtStyles.nativeTextStyle}
                onLinkPress={props.onMarkdownLinkPress}
              />
            ) : (
              <Markdown
                options={{ gfm: true }}
                renderers={thoughtStyles.renderers}
                styles={thoughtStyles.styles}
                theme={thoughtStyles.theme}
              >
                {props.text}
              </Markdown>
            )}
          </View>
        </Pressable>
      </View>
    );
  }
  return (
    <View className="mb-2 px-1">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Thought: ${excerpt}`}
        accessibilityState={{ expanded: false }}
        onPress={props.onToggle}
        hitSlop={4}
        className="min-h-9 flex-row items-center gap-2"
      >
        <View className="flex-row items-center gap-1">
          <SymbolView name="brain" size={14} tintColor={props.iconSubtleColor} type="monochrome" />
          <SymbolView
            name="chevron.right"
            size={12}
            tintColor={props.iconSubtleColor}
            type="monochrome"
          />
        </View>
        {excerpt.length > 0 ? (
          <Text
            className="min-w-0 flex-1 font-sans text-sm text-foreground-muted"
            numberOfLines={1}
          >
            {excerpt}
          </Text>
        ) : null}
      </Pressable>
    </View>
  );
}

const WorkingTimelineRow = memo(function WorkingTimelineRow(props: {
  readonly startedAt: string;
  /** Replaces the elapsed label, as on web. */
  readonly label: string | null;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    // A label has no elapsed time to keep current.
    if (props.label !== null) return;
    const intervalId = setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => clearInterval(intervalId);
  }, [props.label, props.startedAt]);

  const durationLabel = formatElapsed(props.startedAt, new Date(nowMs).toISOString()) ?? "0s";

  return (
    <View className="mb-4 flex-row items-center gap-2 px-1.5 py-1">
      <View className="flex-row items-center gap-1">
        <View className="h-1 w-1 rounded-full bg-neutral-400 dark:bg-neutral-500" />
        <View className="h-1 w-1 rounded-full bg-neutral-400/80 dark:bg-neutral-500/80" />
        <View className="h-1 w-1 rounded-full bg-neutral-400/60 dark:bg-neutral-500/60" />
      </View>
      <Text className="font-t3-medium text-xs tabular-nums text-neutral-600 dark:text-neutral-400">
        {props.label === null ? `Working for ${durationLabel}` : `${props.label}…`}
      </Text>
    </View>
  );
});

function AnsweredQuestionQuote({ question }: { readonly question: string }) {
  const [expanded, setExpanded] = useState(false);
  const excerpt = userInputQuestionExcerpt(question);
  return (
    <View className="border-l-2 border-foreground/20 pl-2">
      {excerpt !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityHint={expanded ? "Collapse original question" : "Expand original question"}
          onPress={() => setExpanded((open) => !open)}
        >
          <Text className="text-xs text-foreground-muted">{expanded ? question : excerpt}</Text>
        </Pressable>
      ) : (
        <Text className="text-xs text-foreground-muted">{question}</Text>
      )}
    </View>
  );
}

function UserMessageContent(props: {
  readonly text: string;
  readonly markdownStyles: MarkdownStyleSet;
  readonly reviewCommentColors: ReviewCommentColors;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill>;
  readonly onLinkPress: (href: string) => void;
}) {
  const interrupted = extractTrailingInterruptedTasksNotice(props.text);
  const visibleText = interrupted.promptText;
  const segments = parseReviewCommentMessageSegments(visibleText);
  const hasReviewComment = segments.some((segment) => segment.kind === "review-comment");
  const interruptedBadge =
    interrupted.titles.length > 0 ? (
      <Text className="mt-1 text-[11px] font-t3-medium text-amber-700 dark:text-amber-400">
        {describeInterruptedTasks(interrupted.titles)}
      </Text>
    ) : null;
  if (!hasReviewComment) {
    if (hasNativeSelectableMarkdownText()) {
      return (
        <View className="gap-1">
          <SelectableMarkdownText
            markdown={visibleText}
            skills={props.skills}
            textStyle={props.markdownStyles.nativeTextStyle}
            preserveSoftBreaks
            onLinkPress={props.onLinkPress}
          />
          {interruptedBadge}
        </View>
      );
    }
    return (
      <View className="gap-1">
        <Markdown
          options={{ gfm: true }}
          renderers={props.markdownStyles.renderers}
          styles={props.markdownStyles.styles}
          theme={props.markdownStyles.theme}
        >
          {visibleText}
        </Markdown>
        {interruptedBadge}
      </View>
    );
  }

  return (
    <View className="w-full gap-2">
      {segments.map((segment) => {
        if (segment.kind === "review-comment") {
          return (
            <ReviewCommentCard
              key={segment.comment.id}
              comment={segment.comment}
              colors={props.reviewCommentColors}
            />
          );
        }

        const text = segment.text.trim();
        if (text.length === 0) {
          return null;
        }

        return hasNativeSelectableMarkdownText() ? (
          <SelectableMarkdownText
            key={segment.id}
            markdown={text}
            skills={props.skills}
            textStyle={props.markdownStyles.nativeTextStyle}
            preserveSoftBreaks
            onLinkPress={props.onLinkPress}
          />
        ) : (
          <Markdown
            key={segment.id}
            options={{ gfm: true }}
            renderers={props.markdownStyles.renderers}
            styles={props.markdownStyles.styles}
            theme={props.markdownStyles.theme}
          >
            {text}
          </Markdown>
        );
      })}
      {interruptedBadge}
    </View>
  );
}

const ReviewCommentCard = memo(function ReviewCommentCard(props: {
  readonly comment: ReviewInlineComment;
  readonly colors: ReviewCommentColors;
}) {
  const { codeSurface, nativeReviewDiffStyle } = useAppearanceCodeSurface();
  const colorScheme = useColorScheme();
  const appearanceScheme = colorScheme === "light" ? "light" : "dark";
  const NativeReviewDiffView = resolveNativeReviewDiffView();
  const patch = useMemo(() => buildReviewCommentPatch(props.comment), [props.comment]);
  const parsedDiff = useMemo(
    () => buildReviewParsedDiff(patch, `thread-review-comment:${props.comment.id}`),
    [patch, props.comment.id],
  );
  const nativeReviewDiffData = useMemo(() => buildNativeReviewDiffData(parsedDiff), [parsedDiff]);
  const compactNativeRows = useMemo(
    () => nativeReviewDiffData.rows.filter((row) => row.kind !== "file"),
    [nativeReviewDiffData.rows],
  );
  const nativeReviewDiffTheme = useMemo(
    () => createNativeReviewDiffTheme(appearanceScheme),
    [appearanceScheme],
  );
  const nativeRowsJson = useMemo(() => JSON.stringify(compactNativeRows), [compactNativeRows]);
  const nativeThemeJson = useMemo(
    () => JSON.stringify(nativeReviewDiffTheme),
    [nativeReviewDiffTheme],
  );
  const nativeStyleJson = useMemo(
    () => JSON.stringify(nativeReviewDiffStyle),
    [nativeReviewDiffStyle],
  );
  const nativeDiffHeight = useMemo(
    () =>
      Math.min(
        360,
        Math.max(
          112,
          compactNativeRows.length * nativeReviewDiffStyle.rowHeight +
            nativeReviewDiffStyle.fileHeaderVerticalMargin,
        ),
      ),
    [compactNativeRows.length, nativeReviewDiffStyle],
  );
  const shouldRenderNativeDiff = NativeReviewDiffView != null && compactNativeRows.length > 0;

  return (
    <View
      className="w-full overflow-hidden rounded-[16px] border border-continuous"
      style={{
        backgroundColor: props.colors.background,
        borderColor: props.colors.border,
      }}
    >
      <View
        className="flex-row items-center gap-2 border-b px-3 py-2"
        style={{ borderColor: props.colors.border }}
      >
        <View
          className="size-6 items-center justify-center rounded-[7px] border-continuous"
          style={{ backgroundColor: props.colors.mutedBackground }}
        >
          <SymbolView
            name="doc.text"
            size={13}
            tintColor={props.colors.mutedText}
            type="monochrome"
          />
        </View>
        <View className="min-w-0 flex-1">
          <Text
            className="font-mono text-xs"
            numberOfLines={1}
            style={{ color: props.colors.text }}
          >
            {compactFileName(props.comment.filePath)}
          </Text>
        </View>
      </View>
      {shouldRenderNativeDiff ? (
        <View
          className="border-t"
          collapsable={false}
          style={{
            backgroundColor: nativeReviewDiffTheme.background,
            borderColor: props.colors.border,
            height: nativeDiffHeight,
          }}
        >
          <NativeReviewDiffView
            collapsable={false}
            style={StyleSheet.absoluteFill}
            appearanceScheme={appearanceScheme}
            contentWidth={NATIVE_REVIEW_DIFF_CONTENT_WIDTH}
            rowHeight={nativeReviewDiffStyle.rowHeight}
            rowsJson={nativeRowsJson}
            styleJson={nativeStyleJson}
            themeJson={nativeThemeJson}
          />
        </View>
      ) : props.comment.diff.trim().length > 0 ? (
        <ScrollView
          horizontal
          nestedScrollEnabled
          directionalLockEnabled
          showsHorizontalScrollIndicator={false}
          bounces={false}
          className="border-t"
          style={{ backgroundColor: props.colors.codeBackground, borderColor: props.colors.border }}
          contentContainerStyle={{ padding: 10 }}
        >
          <NativeText
            selectable
            className="font-mono"
            style={{
              color: props.colors.text,
              fontSize: codeSurface.fontSize,
              lineHeight: codeSurface.rowHeight,
            }}
          >
            {props.comment.diff.trim()}
          </NativeText>
        </ScrollView>
      ) : null}
      {props.comment.text.length > 0 ? (
        <View className="border-t px-3 py-3" style={{ borderColor: props.colors.border }}>
          <Text selectable className="text-base leading-snug" style={{ color: props.colors.text }}>
            {props.comment.text}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

function buildReviewCommentPatch(comment: ReviewInlineComment): string {
  if ((comment.fenceLanguage ?? "diff") !== "diff") {
    return "";
  }
  const diff = comment.diff.trim();
  if (!diff) {
    return "";
  }

  if (diff.startsWith("diff --git ")) {
    return diff;
  }

  const normalizedPath = comment.filePath.replaceAll("\\", "/");
  return [
    `diff --git a/${normalizedPath} b/${normalizedPath}`,
    `--- a/${normalizedPath}`,
    `+++ b/${normalizedPath}`,
    diff,
  ].join("\n");
}

function compactFileName(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/");
  const lastSlashIndex = normalized.lastIndexOf("/");
  return lastSlashIndex >= 0 ? normalized.slice(lastSlashIndex + 1) : normalized;
}

export interface RenderFeedEntryProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill>;
  readonly copiedRowId: string | null;
  readonly expandedWorkRows: Record<string, boolean>;
  readonly terminalAssistantMessageIds: ReadonlySet<string>;
  readonly unsettledTurnId: TurnId | null;
  readonly onCopyWorkRow: (rowId: string, value: string) => void;
  readonly onToggleWorkGroup: (groupId: string) => void;
  readonly onToggleWorkRow: (rowId: string) => void;
  /** Opens a fold's turns, or closes them when they are all open. */
  readonly onToggleTurnFold: (turnIds: readonly TurnId[]) => void;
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

export function renderFeedEntry(
  info: { item: ThreadFeedEntry; index: number },
  props: RenderFeedEntryProps,
) {
  const entry = info.item;
  const { markdownStyles, iconSubtleColor, userBubbleColor } = props;

  if (entry.type === "working") {
    return <WorkingTimelineRow startedAt={entry.createdAt} label={entry.label ?? null} />;
  }

  if (entry.type === "solla-tool-update") {
    return (
      <SollaToolUpdateChipRow
        label={entry.label}
        prompt={entry.prompt}
        iconSubtleColor={iconSubtleColor}
      />
    );
  }

  if (entry.type === "thought" && entry.folded) {
    return (
      <FoldedThoughtRow
        text={entry.text}
        expanded={props.expandedWorkRows[entry.id] ?? false}
        onToggle={() => props.onToggleWorkRow(entry.id)}
        markdownStyles={markdownStyles}
        iconSubtleColor={iconSubtleColor}
        skills={props.skills}
        onMarkdownLinkPress={props.onMarkdownLinkPress}
      />
    );
  }

  if (entry.type === "thought") {
    // The model thinking out loud. Drawn in the feed rather than inside the
    // activity group: a thought narrates the calls around it, and inside the
    // group it sat behind the work disclosure — stored, rendered, never seen.
    //
    // Typeset as assistant text, through the same markdown path. Providers
    // whose reasoning already reads right arrive as ordinary assistant
    // messages, so anything quieter would make the same sentence look like a
    // different class of thing depending on which provider wrote it.
    const thoughtStyles = markdownStyles.assistant;
    return (
      <View className="mb-2 px-1">
        {hasNativeSelectableMarkdownText() ? (
          <SelectableMarkdownText
            markdown={entry.text}
            skills={props.skills}
            textStyle={thoughtStyles.nativeTextStyle}
            onLinkPress={props.onMarkdownLinkPress}
          />
        ) : (
          <Markdown
            options={{ gfm: true }}
            renderers={thoughtStyles.renderers}
            styles={thoughtStyles.styles}
            theme={thoughtStyles.theme}
          >
            {entry.text}
          </Markdown>
        )}
      </View>
    );
  }

  if (entry.type === "turn-fold") {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: entry.expanded }}
        onPress={() => props.onToggleTurnFold(entry.turnIds)}
        hitSlop={4}
        className="mb-3 min-h-11 flex-row items-center gap-2 px-2"
      >
        <Text className="font-t3-medium text-sm tabular-nums text-foreground-muted">
          {entry.label}
        </Text>
        <SymbolView
          name={entry.expanded ? "chevron.down" : "chevron.right"}
          size={15}
          tintColor={iconSubtleColor}
          type="monochrome"
        />
      </Pressable>
    );
  }

  if (entry.type === "work-toggle") {
    return (
      <ThreadWorkGroupToggle
        images={entry.images}
        environmentId={props.environmentId}
        threadId={props.threadId}
        imageGallery={props.imageGallery}
        expanded={entry.expanded}
        hiddenCount={entry.hiddenCount}
        onlyToolActivities={entry.onlyToolActivities}
        onToggle={() => props.onToggleWorkGroup(entry.groupId)}
      />
    );
  }

  if (entry.type === "message") {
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
            {completed ? (
              <SymbolView name="checkmark" size={12} tintColor={iconSubtleColor} />
            ) : null}
          </View>
          <View className="h-px flex-1 bg-neutral-300 dark:bg-neutral-700" />
        </View>
      );
    }
    const { message } = entry;
    const isUser = message.role === "user";
    const styles =
      isUser && !message.senderThreadId ? markdownStyles.user : markdownStyles.assistant;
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
            className="mb-4 items-end"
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
            className="mb-4 items-end"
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

      const editedText =
        latestEdit === null ? undefined : parseEditedMessage(latestEdit)?.editedText;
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
              ? "mt-1 flex-row items-center gap-1"
              : "mt-1 flex-row flex-wrap items-center justify-end gap-1 pr-0.5"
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
                <Text className="font-sans text-[11px] text-neutral-500 dark:text-neutral-400">
                  {edits.length === 1 ? "Edited" : `Edited (${edits.length})`}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => props.onToggleOriginalVersion(latestEdit.id)}
                hitSlop={6}
                className="px-1 py-0.5 active:opacity-60"
              >
                <Text className="font-sans text-[11px] text-neutral-500 dark:text-neutral-400">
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
          <View className="flex-row items-center gap-4">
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
            className="mb-4 items-end"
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
          className={message.senderThreadId ? "mb-5 items-start" : "mb-5 items-end"}
          {...(enterAnimated ? { entering: FadeInUp.duration(220) } : {})}
        >
          <View
            className={cn(
              "min-w-0 gap-2 rounded-[20px] px-3.5 py-2.5",
              message.senderThreadId ? "rounded-tl-[6px]" : "rounded-tr-[6px]",
            )}
            style={{
              backgroundColor: message.senderThreadId
                ? "rgba(14, 165, 233, 0.07)"
                : userBubbleColor,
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
                      <AnsweredQuestionQuote question={section.question} />
                    ) : null}
                    <UserMessageContent
                      text={section.answer}
                      markdownStyles={styles}
                      reviewCommentColors={props.reviewCommentColors}
                      skills={props.skills}
                      onLinkPress={props.onMarkdownLinkPress}
                    />
                  </View>
                ))}
                {questionResponse.preferFewerQuestions ? (
                  <Text className="text-xs text-foreground-muted">Ask fewer questions</Text>
                ) : null}
              </View>
            ) : showUserText ? (
              <UserMessageContent
                text={userText}
                markdownStyles={styles}
                reviewCommentColors={props.reviewCommentColors}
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
        className={cn(showAssistantMeta ? "mb-5 px-1" : "mb-2 px-1")}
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
          hasNativeSelectableMarkdownText() ? (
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
          )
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
          <View className="mt-1 flex-row items-center gap-4">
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

  return (
    <ThreadWorkLog
      environmentId={props.environmentId}
      threadId={props.threadId}
      activities={entry.activities}
      copiedRowId={props.copiedRowId}
      expandedRows={props.expandedWorkRows}
      iconSubtleColor={iconSubtleColor}
      onCopyRow={props.onCopyWorkRow}
      onToggleRow={props.onToggleWorkRow}
      onOpenChat={props.onOpenSenderThread}
      imageGallery={props.imageGallery}
    />
  );
}
