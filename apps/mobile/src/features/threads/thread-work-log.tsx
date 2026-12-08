import { stripInlineMarkdownPreview } from "@t3tools/client-runtime/state/thread-activity";
import { type WorkLogImage } from "@t3tools/client-runtime/state/work-log-images";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  describeSollaToolCall,
  sollaToolChatTarget,
  type SollaToolCall,
} from "@t3tools/shared/sollaToolCall";
import * as Haptics from "expo-haptics";
import { useMemo } from "react";
import { Pressable, ScrollView, type ColorValue, useColorScheme, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import type { ThreadFeedActivity } from "../../lib/threadActivity";
import { useThreadTitle } from "../../state/entities";
import { CollapsedWorkLogImages } from "./CollapsedWorkLogImages";
import { pressedThreadImage, type ThreadImageGalleryOpener } from "./threadImageGallery";
import {
  MobileExpandedWorkLogDetail,
  ToolImagePreview,
  ToolSnapshotAttachmentPreview,
  ToolSnapshotPreview,
} from "./WorkLogExpandedPreviews";
import { MobileWorkEntryFileChangeDiff } from "./WorkLogFileChangeDiff";
import { shownWorkLogImages, visibleWorkLogActivities } from "./workLogLayout";
import {
  compactActivityDetail,
  isFreshRow,
  SOLLA_TOOL_SYMBOLS,
  triggerDisclosureFeedback,
  workRowSymbolName,
} from "./workLogPresentation";

/**
 * A Solla call's sentence with the chat it acted on named, subscribing to that
 * chat's title only (not to everything that happens in it).
 */
function SollaToolHeading(props: {
  readonly call: SollaToolCall;
  readonly targetOverride?: { readonly threadId: string; readonly environmentId?: string } | null;
  readonly fallbackTargetTitle?: string;
  readonly environmentId: EnvironmentId;
  readonly fallback: string;
}) {
  const target = props.targetOverride ?? sollaToolChatTarget(props.call);
  const environmentId = (target?.environmentId ?? props.environmentId) as EnvironmentId;
  const threadId = target?.threadId ?? null;
  const ref = useMemo(
    () => (threadId === null ? null : { environmentId, threadId: threadId as ThreadId }),
    [environmentId, threadId],
  );
  const chatTitle = useThreadTitle(ref) ?? props.fallbackTargetTitle ?? null;
  if (chatTitle === null) return <>{props.fallback}</>;
  return <>{describeSollaToolCall(props.call, { chatTitle }).heading}</>;
}

export {
  collapsedWorkLogHeight,
  shownWorkLogImages,
  visibleWorkLogActivities,
  WORK_GROUP_TOGGLE_HEIGHT,
} from "./workLogLayout";

export function ThreadWorkLog(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly activities: ReadonlyArray<ThreadFeedActivity>;
  readonly copiedRowId: string | null;
  readonly expandedRows: Readonly<Record<string, boolean>>;
  readonly iconSubtleColor: ColorValue;
  readonly onCopyRow: (rowId: string, value: string) => void;
  readonly onToggleRow: (rowId: string) => void;
  readonly onOpenChat?: (target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) => void;
  readonly imageGallery: ThreadImageGalleryOpener;
}) {
  const colorScheme = useColorScheme();
  const pressedBackground = colorScheme === "dark" ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.035)";
  // An image opened from a row's own preview pages through the conversation's images.
  const openImage = (image: WorkLogImage | undefined) =>
    image
      ? (uri: string) =>
          props.imageGallery.open(
            props.imageGallery.galleryFor(pressedThreadImage(image.id, image.name, uri)),
          )
      : undefined;
  const rows = visibleWorkLogActivities(props.activities).map((activity) => {
    const compact = compactActivityDetail(activity.detail);
    const isProseTask =
      activity.outputFormat !== "plain" &&
      (activity.sourceActivityKind === "task.completed" ||
        activity.sourceActivityKind === "task.progress" ||
        activity.outputFormat === "markdown");
    return {
      ...activity,
      detail: compact && isProseTask ? stripInlineMarkdownPreview(compact) || compact : compact,
    };
  });

  if (rows.length === 0) {
    return null;
  }

  const onlyToolRows = rows.every((row) => row.toolLike);

  return (
    <View className="-mx-1 mb-1 px-1 py-0">
      {!onlyToolRows ? (
        <Text className="px-0.5 pb-0.5 font-t3-medium text-2xs text-foreground-muted opacity-60">
          work log
        </Text>
      ) : null}

      <View className="gap-px">
        {rows.map((row) => {
          const expanded = props.expandedRows[row.id] ?? false;
          const images = shownWorkLogImages(row, props.imageGallery.unavailable);
          const sollaMessage = row.sollaMessage ?? null;
          const sollaTarget =
            sollaMessage?.target ?? (row.sollaTool ? sollaToolChatTarget(row.sollaTool) : null);
          const sollaTargetRef =
            sollaMessage !== null && sollaTarget !== null
              ? {
                  environmentId: (sollaTarget.environmentId ??
                    props.environmentId) as EnvironmentId,
                  threadId: sollaTarget.threadId as ThreadId,
                }
              : null;
          const canOpenSollaChat =
            props.onOpenChat !== undefined &&
            sollaTargetRef !== null &&
            (sollaTargetRef.environmentId !== props.environmentId ||
              sollaTargetRef.threadId !== props.threadId);
          const canExpand = row.canExpand || images.length > 0 || sollaMessage !== null;
          const fullDetail = expanded ? row.getFullDetail() : null;
          const displayText = row.detail ? `${row.summary} ${row.detail}` : row.summary;
          const iconIsDestructive = row.icon === "alert" || row.icon === "warning";

          return (
            <Animated.View
              key={row.id}
              {...(isFreshRow(row.createdAt) ? { entering: FadeIn.duration(200) } : {})}
            >
              <View className="min-h-8 flex-row items-center gap-1.5 rounded-md px-0.5 py-0">
                <Pressable
                  accessibilityRole={canExpand ? "button" : undefined}
                  accessibilityLabel={displayText}
                  accessibilityHint={
                    canExpand
                      ? "Double tap to show full details. Long press to copy."
                      : "Long press to copy."
                  }
                  accessibilityState={canExpand ? { expanded } : undefined}
                  hitSlop={4}
                  onPress={() => {
                    if (canExpand) {
                      triggerDisclosureFeedback();
                      props.onToggleRow(row.id);
                    }
                  }}
                  onLongPress={() => props.onCopyRow(row.id, row.getCopyText())}
                  style={({ pressed }) => ({
                    backgroundColor: pressed ? pressedBackground : "transparent",
                  })}
                  className="min-h-8 min-w-0 flex-1 flex-row items-center gap-1.5 rounded-md"
                >
                  <View className="h-[18px] w-5 shrink-0 items-center justify-center">
                    <SymbolView
                      name={
                        row.sollaIcon !== undefined
                          ? SOLLA_TOOL_SYMBOLS[row.sollaIcon]
                          : workRowSymbolName(row.icon)
                      }
                      size={13}
                      weight="medium"
                      tintColor={iconIsDestructive ? "#e11d48" : props.iconSubtleColor}
                      type="monochrome"
                    />
                  </View>

                  <Text className="min-w-0 flex-1 text-xs text-foreground" numberOfLines={1}>
                    <Text
                      className={cn(
                        "font-t3-medium text-foreground",
                        iconIsDestructive && "text-rose-700 dark:text-rose-400",
                      )}
                    >
                      {row.sollaTool !== undefined ? (
                        <SollaToolHeading
                          call={row.sollaTool}
                          targetOverride={sollaMessage?.target ?? null}
                          {...(sollaMessage?.fallbackTargetTitle !== undefined
                            ? { fallbackTargetTitle: sollaMessage.fallbackTargetTitle }
                            : {})}
                          environmentId={props.environmentId}
                          fallback={row.summary}
                        />
                      ) : (
                        row.summary
                      )}
                    </Text>
                    {row.filePreview ? (
                      <>
                        <Text className="font-mono text-2xs text-foreground opacity-90">
                          {" "}
                          {row.filePreview.fileName}
                        </Text>
                        {row.filePreview.extraFileCount > 0 ? (
                          <Text className="font-mono text-3xs text-foreground-muted opacity-70">
                            {" "}
                            +{row.filePreview.extraFileCount} more
                          </Text>
                        ) : null}
                        {row.filePreview.directory ? (
                          <Text className="font-mono text-3xs text-foreground-muted opacity-50">
                            {" "}
                            {row.filePreview.directory}
                          </Text>
                        ) : null}
                      </>
                    ) : row.detail ? (
                      <Text className="text-foreground-muted opacity-60"> {row.detail}</Text>
                    ) : null}
                  </Text>

                  <View className="shrink-0 flex-row items-center gap-1">
                    {row.fileChangeDiff &&
                    (row.fileChangeDiff.additions > 0 || row.fileChangeDiff.deletions > 0) ? (
                      <View className="flex-row items-center gap-1 pr-0.5">
                        <Text className="font-mono text-3xs text-emerald-700 dark:text-emerald-400">
                          +{row.fileChangeDiff.additions}
                        </Text>
                        <Text className="font-mono text-3xs text-rose-700 dark:text-rose-400">
                          -{row.fileChangeDiff.deletions}
                        </Text>
                      </View>
                    ) : row.fileChangeDiff?.noChanges ? (
                      <Text className="pr-0.5 font-mono text-3xs text-foreground-muted opacity-65">
                        0 changes
                      </Text>
                    ) : null}
                    {props.copiedRowId === row.id ? (
                      <Text className="pr-1 font-t3-medium text-3xs text-emerald-700 dark:text-emerald-400">
                        Copied
                      </Text>
                    ) : null}
                    <View className="h-4 w-4 items-center justify-center">
                      {canExpand ? (
                        <SymbolView
                          name={
                            expanded
                              ? { ios: "chevron.up", android: "keyboard_arrow_up" }
                              : { ios: "chevron.down", android: "keyboard_arrow_down" }
                          }
                          size={11}
                          tintColor={props.iconSubtleColor}
                          type="monochrome"
                        />
                      ) : null}
                    </View>
                    <View className="h-4 w-4 items-center justify-center">
                      {row.status ? (
                        <SymbolView
                          name={
                            row.status === "failure"
                              ? { ios: "xmark", android: "close" }
                              : row.status === "success"
                                ? { ios: "checkmark", android: "check" }
                                : { ios: "minus", android: "remove" }
                          }
                          size={11}
                          tintColor={row.status === "failure" ? "#e11d48" : props.iconSubtleColor}
                          type="monochrome"
                        />
                      ) : null}
                    </View>
                  </View>
                </Pressable>
                {canOpenSollaChat && sollaTargetRef ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Open chat"
                    hitSlop={6}
                    onPress={() => {
                      triggerDisclosureFeedback();
                      props.onOpenChat?.(sollaTargetRef);
                    }}
                    className="shrink-0 flex-row items-center gap-0.5 rounded-md border border-border bg-subtle px-1.5 py-0.5 active:opacity-75"
                  >
                    <Text className="font-t3-medium text-3xs text-foreground">Open</Text>
                    <SymbolView
                      name={{ ios: "arrow.up.right", android: "open_in_new" }}
                      size={10}
                      weight="medium"
                      tintColor={props.iconSubtleColor}
                      type="monochrome"
                    />
                  </Pressable>
                ) : null}
              </View>

              {!expanded && sollaMessage !== null ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={sollaMessage.body}
                  onPress={() => {
                    triggerDisclosureFeedback();
                    props.onToggleRow(row.id);
                  }}
                  onLongPress={() => props.onCopyRow(row.id, sollaMessage.body)}
                  className="ml-7 mb-1 border-l-2 border-neutral-300/70 pl-2.5 dark:border-white/[0.15]"
                >
                  <Text numberOfLines={2} className="text-xs leading-snug text-foreground-muted">
                    {sollaMessage.body}
                  </Text>
                  {sollaMessage.reply ? (
                    <Text
                      numberOfLines={1}
                      className="mt-0.5 text-2xs text-foreground-muted opacity-75"
                    >
                      Reply: {sollaMessage.reply}
                    </Text>
                  ) : null}
                </Pressable>
              ) : null}

              {!expanded && images.length > 0 ? (
                <View className="ml-7">
                  <CollapsedWorkLogImages
                    images={images}
                    environmentId={props.environmentId}
                    threadId={props.threadId}
                    imageGallery={props.imageGallery}
                  />
                </View>
              ) : null}
              {expanded && row.readImagePath ? (
                <ToolImagePreview
                  environmentId={props.environmentId}
                  threadId={props.threadId}
                  path={row.readImagePath}
                  sourceActivityId={row.readImageSourceActivityId ?? row.id}
                  inlineSrc={row.readImageInlineSrc}
                  attachmentId={row.readImageAttachmentId}
                  onOpenFullScreen={openImage(images.find((image) => image.kind === "file"))}
                />
              ) : null}
              {expanded && row.snapshotAttachmentId ? (
                <ToolSnapshotAttachmentPreview
                  environmentId={props.environmentId}
                  attachmentId={row.snapshotAttachmentId}
                  onOpenFullScreen={openImage(images.find((image) => image.kind === "attachment"))}
                />
              ) : expanded && row.snapshotImageSrc ? (
                <ToolSnapshotPreview
                  src={row.snapshotImageSrc}
                  onOpenFullScreen={openImage(images.find((image) => image.kind === "stored"))}
                />
              ) : null}

              {expanded && sollaMessage !== null ? (
                <View className="ml-7 mb-1 border-l-2 border-neutral-300/70 pb-1 pl-3 pt-0.5 dark:border-white/[0.16]">
                  <ScrollView
                    nestedScrollEnabled
                    directionalLockEnabled
                    showsVerticalScrollIndicator
                    className="max-h-72"
                    contentContainerStyle={{ paddingRight: 8 }}
                  >
                    <Text selectable className="text-xs leading-relaxed text-foreground">
                      {sollaMessage.body}
                    </Text>
                    {sollaMessage.reply ? (
                      <View className="mt-2 border-t border-neutral-300/40 pt-1.5 dark:border-white/[0.1]">
                        <Text className="mb-0.5 font-t3-medium text-3xs uppercase tracking-wide text-foreground-muted opacity-70">
                          Reply
                        </Text>
                        <Text selectable className="text-xs leading-relaxed text-foreground-muted">
                          {sollaMessage.reply}
                        </Text>
                      </View>
                    ) : null}
                  </ScrollView>
                  <View className="mt-1.5 flex-row items-center justify-end gap-2">
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Copy message"
                      hitSlop={6}
                      onPress={() => props.onCopyRow(row.id, sollaMessage.body)}
                      className="rounded px-1.5 py-0.5 active:opacity-70"
                    >
                      <Text className="font-t3-medium text-3xs text-foreground-muted">Copy</Text>
                    </Pressable>
                  </View>
                </View>
              ) : expanded && (row.fileChangeDiff || row.isFileChange) ? (
                <MobileWorkEntryFileChangeDiff
                  diff={row.fileChangeDiff}
                  changedFiles={row.fileChangePaths ?? []}
                  isFailed={row.status === "failure"}
                  extraDetail={row.status === "failure" ? fullDetail : null}
                  iconSubtleColor={props.iconSubtleColor}
                />
              ) : expanded && (fullDetail || row.hasFullOutput) ? (
                <MobileExpandedWorkLogDetail
                  environmentId={props.environmentId}
                  threadId={props.threadId}
                  row={row}
                  fallbackDetail={fullDetail}
                  onCopyRow={props.onCopyRow}
                />
              ) : null}
            </Animated.View>
          );
        })}
      </View>
    </View>
  );
}

export function ThreadWorkGroupToggle(props: {
  readonly images: readonly WorkLogImage[];
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly imageGallery: ThreadImageGalleryOpener;
  readonly expanded: boolean;
  readonly hiddenCount: number;
  readonly onlyToolActivities: boolean;
  readonly onToggle: () => void;
}) {
  const colorScheme = useColorScheme();
  const pressedBackground = colorScheme === "dark" ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.035)";
  const noun = props.onlyToolActivities
    ? props.hiddenCount === 1
      ? "tool call"
      : "tool calls"
    : props.hiddenCount === 1
      ? "log entry"
      : "log entries";
  const collapsedLabel = `Show ${props.hiddenCount} previous ${noun}`;
  const images = props.images.filter((image) => !props.imageGallery.unavailable.has(image.id));
  const expandedLabel = props.onlyToolActivities
    ? "Show fewer tool calls"
    : "Show fewer log entries";

  return (
    <View className="-mx-1 mb-1 px-1 py-0">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: props.expanded }}
        accessibilityLabel={props.expanded ? expandedLabel : collapsedLabel}
        hitSlop={4}
        onPress={() => {
          void Haptics.selectionAsync();
          props.onToggle();
        }}
        style={({ pressed }) => ({
          backgroundColor: pressed ? pressedBackground : "transparent",
        })}
        className="min-h-8 flex-row items-center rounded-md px-0.5 py-0"
      >
        <Text className="text-xs text-foreground-muted">
          {props.expanded ? expandedLabel : `+${props.hiddenCount} previous ${noun}`}
        </Text>
      </Pressable>
      {!props.expanded && images.length > 0 ? (
        <CollapsedWorkLogImages
          images={images}
          environmentId={props.environmentId}
          threadId={props.threadId}
          imageGallery={props.imageGallery}
        />
      ) : null}
    </View>
  );
}
