import type { ThreadId, TurnId } from "@t3tools/contracts";
import { Markdown } from "react-native-nitro-markdown";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../components/AppSymbol";
import { AppText as Text } from "../../../components/AppText";
import { MarkdownErrorBoundary } from "../../../components/MarkdownErrorBoundary";
import type { ThreadFeedEntry } from "../../../lib/threadActivity";
import {
  hasNativeSelectableMarkdownText,
  SelectableMarkdownText,
} from "../../../native/SelectableMarkdownText";
import { ThreadWorkGroupToggle, ThreadWorkLog } from "../thread-work-log";
import { SollaToolUpdateChipRow } from "./threadFeedMessageChrome";
import { renderFeedMessageEntry, type FeedMessageEntryProps } from "./threadFeedMessageEntries";
import { isSharedTurnActive } from "@t3tools/client-runtime/state/queued-turn-promotion";
import { WAITING_FOR_SLOT_LABEL } from "@t3tools/client-runtime/state/slot-wait";
import { FoldedThoughtRow, WorkingTimelineRow } from "./threadFeedRows";
import { SlotWaitTimelineRow } from "./SlotWaitTimelineRow";

export { useReviewCommentColors, type ReviewCommentColors } from "./threadFeedReviewComment";

export interface RenderFeedEntryProps extends FeedMessageEntryProps {
  readonly threadId: ThreadId;
  readonly copiedRowId: string | null;
  readonly expandedWorkRows: Record<string, boolean>;
  readonly activeSearchRowId?: string | null;
  readonly onCopyWorkRow: (rowId: string, value: string) => void;
  readonly onToggleWorkGroup: (groupId: string) => void;
  readonly onToggleWorkRow: (rowId: string) => void;
  /** Opens a fold's turns, or closes them when they are all open. */
  readonly onToggleTurnFold: (turnIds: readonly TurnId[]) => void;
}

function renderInnerFeedEntry(
  info: { item: ThreadFeedEntry; index: number },
  props: RenderFeedEntryProps,
) {
  const entry = info.item;
  const { markdownStyles, iconSubtleColor } = props;

  if (entry.type === "working" && entry.slotHold) {
    return (
      <SlotWaitTimelineRow
        environmentId={props.environmentId}
        iconColor={iconSubtleColor}
        label={entry.label ?? WAITING_FOR_SLOT_LABEL}
        wait={entry.slotHold.wait}
        onOpenChat={props.onOpenSenderThread}
      />
    );
  }

  if (entry.type === "working") {
    return (
      <WorkingTimelineRow
        sharedModeActive={isSharedTurnActive(entry.sharedState)}
        iconColor={iconSubtleColor}
        startedAt={entry.createdAt}
        label={entry.label ?? null}
      />
    );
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
        <MarkdownErrorBoundary
          fallbackText={entry.text}
          fallbackStyle={{
            color: thoughtStyles.nativeTextStyle.color,
            fontSize: thoughtStyles.nativeTextStyle.fontSize,
            lineHeight: thoughtStyles.nativeTextStyle.lineHeight,
          }}
        >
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
        </MarkdownErrorBoundary>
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
    return renderFeedMessageEntry(entry, props);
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

export function renderFeedEntry(
  info: { item: ThreadFeedEntry; index: number },
  props: RenderFeedEntryProps,
) {
  const rendered = renderInnerFeedEntry(info, props);
  if (props.activeSearchRowId !== null && props.activeSearchRowId === info.item.id) {
    return (
      <View className="rounded-2xl border border-amber-500/60 bg-amber-500/10">{rendered}</View>
    );
  }
  return rendered;
}
