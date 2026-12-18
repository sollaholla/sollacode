import {
  describeFoldedThought,
  SHORT_INLINE_THOUGHT_MAX_CHARS,
} from "@t3tools/client-runtime/state/thread-activity";
import {
  describeInterruptedTasks,
  extractTrailingInterruptedTasksNotice,
} from "@t3tools/shared/interruptedTasksNotice";
import { formatElapsed } from "@t3tools/shared/orchestrationTiming";
import { userInputQuestionExcerpt } from "@t3tools/shared/userMessagePresentation";
import { memo, useEffect, useState } from "react";
import { Markdown } from "react-native-nitro-markdown";
import { SHARED_MODE_HELP } from "@t3tools/client-runtime/state/queued-turn-promotion";
import { Alert, Pressable, type ColorValue, View } from "react-native";

import { SymbolView } from "../../../components/AppSymbol";
import { AppText as Text } from "../../../components/AppText";
import { MarkdownErrorBoundary } from "../../../components/MarkdownErrorBoundary";
import {
  hasNativeSelectableMarkdownText,
  SelectableMarkdownText,
  type SelectableMarkdownSkill,
} from "../../../native/SelectableMarkdownText";
import { parseReviewCommentMessageSegments } from "../../review/reviewCommentSelection";
import type { MarkdownStyleSet, MarkdownStyleSets } from "./threadFeedMarkdown";
import { ReviewCommentCard, type ReviewCommentColors } from "./threadFeedReviewComment";

// Entering animations must only play for rows born just now — LegendList
// remounts rows when they scroll back into view, and replaying an entrance for
// old content would be its own kind of jank.
const FRESH_ENTRY_WINDOW_MS = 3_000;

export function isFreshTimestamp(input: string): boolean {
  const timestamp = Date.parse(input);
  return Number.isFinite(timestamp) && Date.now() - timestamp < FRESH_ENTRY_WINDOW_MS;
}

/**
 * A model's own working (Gemini's thinking, DeepSeek's reasoning): one quiet
 * line previewing it, opening in place to the whole thought. Raw thinking runs
 * to thousands of words a turn, which drawn in full buries the replies.
 */
export function FoldedThoughtRow(props: {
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
      <View className="mb-1.5 px-1">
        <View
          accessibilityLabel={`Thought: ${excerpt}`}
          className="min-h-7 flex-row items-center gap-1.5"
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
      <View className="mb-1.5 px-1">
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
            <MarkdownErrorBoundary
              fallbackText={props.text}
              fallbackStyle={{
                color: thoughtStyles.nativeTextStyle.color,
                fontSize: thoughtStyles.nativeTextStyle.fontSize,
                lineHeight: thoughtStyles.nativeTextStyle.lineHeight,
              }}
            >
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
            </MarkdownErrorBoundary>
          </View>
        </Pressable>
      </View>
    );
  }
  return (
    <View className="mb-1.5 px-1">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Thought: ${excerpt}`}
        accessibilityState={{ expanded: false }}
        onPress={props.onToggle}
        hitSlop={6}
        className="min-h-7 flex-row items-center gap-2"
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

export const WorkingTimelineRow = memo(function WorkingTimelineRow(props: {
  readonly sharedModeActive: boolean;
  readonly iconColor: ColorValue;
  readonly startedAt: string;
  /** Shared turns keep elapsed time alongside the status. */
  readonly label: string | null;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (props.label !== null && !props.sharedModeActive) return;
    const intervalId = setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => clearInterval(intervalId);
  }, [props.label, props.sharedModeActive, props.startedAt]);

  const durationLabel = formatElapsed(props.startedAt, new Date(nowMs).toISOString());

  return (
    <View className="mb-2.5 flex-row items-center gap-2 px-1.5 py-0.5">
      <View className="flex-row items-center gap-1">
        <View className="h-1 w-1 rounded-full bg-neutral-400 dark:bg-neutral-500" />
        <View className="h-1 w-1 rounded-full bg-neutral-400/80 dark:bg-neutral-500/80" />
        <View className="h-1 w-1 rounded-full bg-neutral-400/60 dark:bg-neutral-500/60" />
      </View>
      <Text className="shrink font-t3-medium text-xs tabular-nums text-neutral-600 dark:text-neutral-400">
        {props.label === null
          ? `Working for ${durationLabel ?? "0s"}`
          : `${props.label}…${props.sharedModeActive && durationLabel ? ` · ${durationLabel}` : ""}`}
      </Text>
      {props.sharedModeActive && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Shared Mode"
          accessibilityHint={SHARED_MODE_HELP}
          hitSlop={8}
          onPress={() => Alert.alert("Shared Mode", SHARED_MODE_HELP)}
          className="ml-auto flex-row items-center gap-1"
        >
          <SymbolView name="info.circle" size={14} tintColor={props.iconColor} type="monochrome" />
          <Text className="text-xs text-neutral-600 dark:text-neutral-400">Shared Mode</Text>
        </Pressable>
      )}
    </View>
  );
});

export function AnsweredQuestionQuote({
  question,
  onUserBubble = false,
}: {
  readonly question: string;
  readonly onUserBubble?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const excerpt = userInputQuestionExcerpt(question);
  const textClassName = onUserBubble
    ? "text-xs text-user-bubble-foreground-muted"
    : "text-xs text-foreground-muted";
  return (
    <View
      className={
        onUserBubble ? "border-l-2 border-white/35 pl-2" : "border-l-2 border-foreground/20 pl-2"
      }
    >
      {excerpt !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityHint={expanded ? "Collapse original question" : "Expand original question"}
          onPress={() => setExpanded((open) => !open)}
        >
          <Text className={textClassName}>{expanded ? question : excerpt}</Text>
        </Pressable>
      ) : (
        <Text className={textClassName}>{question}</Text>
      )}
    </View>
  );
}

export function UserMessageContent(props: {
  readonly text: string;
  readonly markdownStyles: MarkdownStyleSet;
  readonly reviewCommentColors: ReviewCommentColors;
  readonly onUserBubble?: boolean;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill>;
  readonly onLinkPress: (href: string) => void;
}) {
  const onUserBubble = props.onUserBubble ?? false;
  const interrupted = extractTrailingInterruptedTasksNotice(props.text);
  const visibleText = interrupted.promptText;
  const segments = parseReviewCommentMessageSegments(visibleText);
  const hasReviewComment = segments.some((segment) => segment.kind === "review-comment");
  const interruptedBadge =
    interrupted.titles.length > 0 ? (
      <Text
        className={
          onUserBubble
            ? "mt-1 text-[11px] font-t3-medium text-user-bubble-foreground-muted"
            : "mt-1 text-[11px] font-t3-medium text-amber-800 dark:text-amber-400"
        }
      >
        {describeInterruptedTasks(interrupted.titles)}
      </Text>
    ) : null;
  const fallbackStyle = {
    color: props.markdownStyles.nativeTextStyle.color,
    fontSize: props.markdownStyles.nativeTextStyle.fontSize,
    lineHeight: props.markdownStyles.nativeTextStyle.lineHeight,
  };
  if (!hasReviewComment) {
    return (
      <View className="gap-1">
        <MarkdownErrorBoundary fallbackText={visibleText} fallbackStyle={fallbackStyle}>
          {hasNativeSelectableMarkdownText() ? (
            <SelectableMarkdownText
              markdown={visibleText}
              skills={props.skills}
              textStyle={props.markdownStyles.nativeTextStyle}
              disableCodeHighlighting={onUserBubble}
              preserveSoftBreaks
              onLinkPress={props.onLinkPress}
            />
          ) : (
            <Markdown
              options={{ gfm: true }}
              renderers={props.markdownStyles.renderers}
              styles={props.markdownStyles.styles}
              theme={props.markdownStyles.theme}
            >
              {visibleText}
            </Markdown>
          )}
        </MarkdownErrorBoundary>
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

        return (
          <MarkdownErrorBoundary key={segment.id} fallbackText={text} fallbackStyle={fallbackStyle}>
            {hasNativeSelectableMarkdownText() ? (
              <SelectableMarkdownText
                markdown={text}
                skills={props.skills}
                textStyle={props.markdownStyles.nativeTextStyle}
                disableCodeHighlighting={onUserBubble}
                preserveSoftBreaks
                onLinkPress={props.onLinkPress}
              />
            ) : (
              <Markdown
                options={{ gfm: true }}
                renderers={props.markdownStyles.renderers}
                styles={props.markdownStyles.styles}
                theme={props.markdownStyles.theme}
              >
                {text}
              </Markdown>
            )}
          </MarkdownErrorBoundary>
        );
      })}
      {interruptedBadge}
    </View>
  );
}
