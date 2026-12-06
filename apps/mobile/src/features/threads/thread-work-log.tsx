import { type WorkLogImage } from "@t3tools/client-runtime/state/work-log-images";
import { CollapsedWorkLogImages } from "./CollapsedWorkLogImages";
import { shownWorkLogImages, visibleWorkLogActivities } from "./workLogLayout";
import { pressedThreadImage, type ThreadImageGalleryOpener } from "./threadImageGallery";
import { resolveReadImagePreview } from "@t3tools/client-runtime/state/read-image-preview";
import {
  shouldRenderActivityOutputAsMarkdown,
  stripInlineMarkdownPreview,
} from "@t3tools/client-runtime/state/thread-activity";
import {
  EventId,
  type EnvironmentId,
  type OrchestrationThreadActivityContent,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import {
  parseUnifiedDiffLines,
  splitDisplayFilePath,
  type ToolChangeDiffFile,
  type ToolChangeDiffSummary,
} from "@t3tools/shared/toolChangeDiff";
import { useAssetUrlState } from "../../state/assets";
import { WorkspaceFileImagePreview } from "../files/WorkspaceFileImagePreview";
import * as Haptics from "expo-haptics";
import { type AppSymbolName, SymbolView } from "../../components/AppSymbol";
import {
  describeSollaToolCall,
  sollaToolChatTarget,
  type SollaToolCall,
  type SollaToolIcon,
} from "@t3tools/shared/sollaToolCall";
import { useThreadTitle } from "../../state/entities";
import { loadThreadActivityContent } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEffect, useMemo, useState } from "react";
import {
  LayoutAnimation,
  Platform,
  Pressable,
  ScrollView,
  useColorScheme,
  View,
} from "react-native";

import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import type { ThreadFeedActivity } from "../../lib/threadActivity";
import Animated, { FadeIn } from "react-native-reanimated";

const WORK_LOG_LAYOUT_ANIMATION = {
  duration: 180,
  create: {
    type: LayoutAnimation.Types.easeInEaseOut,
    property: LayoutAnimation.Properties.opacity,
  },
  update: { type: LayoutAnimation.Types.easeInEaseOut },
  delete: {
    type: LayoutAnimation.Types.easeInEaseOut,
    property: LayoutAnimation.Properties.opacity,
  },
} as const;

function triggerDisclosureFeedback() {
  LayoutAnimation.configureNext(WORK_LOG_LAYOUT_ANIMATION);
  void Haptics.selectionAsync();
}

function stripShellWrapper(value: string): string {
  const trimmed = value.trim();
  const match = trimmed.match(/^\/bin\/zsh -lc ['"]?([\s\S]*?)['"]?$/);
  return (match?.[1] ?? trimmed).trim();
}

function compactActivityDetail(detail: string | null): string | null {
  if (!detail) {
    return null;
  }

  const cleaned = stripShellWrapper(detail).replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : null;
}

function workRowSymbolName(icon: ThreadFeedActivity["icon"]): AppSymbolName {
  switch (icon) {
    case "agent":
      return { ios: "sparkles", android: "auto_awesome" };
    case "alert":
      return { ios: "exclamationmark.triangle", android: "error" };
    case "check":
      return { ios: "checkmark", android: "check" };
    case "command":
      return { ios: "terminal", android: "terminal" };
    case "edit":
      return { ios: "square.and.pencil", android: "edit" };
    case "eye":
      return { ios: "eye", android: "visibility" };
    case "globe":
      return { ios: "globe", android: "public" };
    case "hammer":
      return { ios: "hammer", android: "construction" };
    case "message":
      return { ios: "bubble.left", android: "chat_bubble" };
    case "mouse":
      return { ios: "computermouse", android: "mouse" };
    case "warning":
      return { ios: "xmark", android: "close" };
    case "wrench":
      return { ios: "wrench", android: "build" };
    case "zap":
      return { ios: "bolt", android: "bolt" };
  }
}

const SOLLA_TOOL_SYMBOLS: Readonly<Record<SollaToolIcon, AppSymbolName>> = {
  approval: { ios: "checkmark.shield", android: "verified_user" },
  artifact: { ios: "shippingbox", android: "inventory_2" },
  bell: { ios: "bell", android: "notifications" },
  blocker: { ios: "exclamationmark.octagon", android: "report" },
  "blocker-resolved": { ios: "checkmark.circle", android: "check_circle" },
  bot: { ios: "cpu", android: "smart_toy" },
  browser: { ios: "globe", android: "public" },
  camera: { ios: "camera", android: "photo_camera" },
  chat: { ios: "bubble.left", android: "chat_bubble" },
  "chat-new": { ios: "plus.bubble", android: "add_comment" },
  "chat-read": { ios: "text.book.closed", android: "menu_book" },
  chats: { ios: "bubble.left.and.bubble.right", android: "forum" },
  code: { ios: "chevron.left.forwardslash.chevron.right", android: "code" },
  contact: { ios: "person.crop.rectangle", android: "contact_page" },
  decide: { ios: "scalemass", android: "balance" },
  delegate: { ios: "person.2", android: "group" },
  history: { ios: "clock.arrow.circlepath", android: "history" },
  key: { ios: "key", android: "key" },
  keyboard: { ios: "keyboard", android: "keyboard" },
  model: { ios: "cpu", android: "memory" },
  phone: { ios: "phone", android: "call" },
  pointer: { ios: "cursorarrow.click", android: "ads_click" },
  record: { ios: "video", android: "videocam" },
  reply: { ios: "arrowshape.turn.up.left", android: "reply" },
  rocket: { ios: "paperplane", android: "rocket_launch" },
  search: { ios: "magnifyingglass", android: "search" },
  send: { ios: "paperplane", android: "send" },
  "side-chat": { ios: "arrow.triangle.branch", android: "call_split" },
  stop: { ios: "stop.circle", android: "stop_circle" },
  task: { ios: "calendar.badge.clock", android: "event" },
  terminal: { ios: "terminal", android: "terminal" },
  "text-message": { ios: "message", android: "sms" },
  update: { ios: "arrow.triangle.2.circlepath", android: "sync" },
  upload: { ios: "square.and.arrow.up", android: "upload" },
  usage: { ios: "gauge", android: "speed" },
  wait: { ios: "hourglass", android: "hourglass_empty" },
  wrench: { ios: "wrench", android: "build" },
};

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

// Entering fades only for rows created moments ago: rows remount whenever the
// list scrolls them back into view, and old rows must not replay an entrance.
const FRESH_ROW_WINDOW_MS = 3_000;
function isFreshRow(createdAt: string): boolean {
  const timestamp = Date.parse(createdAt);
  return Number.isFinite(timestamp) && Date.now() - timestamp < FRESH_ROW_WINDOW_MS;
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
  readonly iconSubtleColor: import("react-native").ColorValue;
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
                        iconIsDestructive && "text-rose-600 dark:text-rose-400",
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
                        <Text className="font-mono text-3xs text-emerald-600 dark:text-emerald-400">
                          +{row.fileChangeDiff.additions}
                        </Text>
                        <Text className="font-mono text-3xs text-rose-600 dark:text-rose-400">
                          -{row.fileChangeDiff.deletions}
                        </Text>
                      </View>
                    ) : row.fileChangeDiff?.noChanges ? (
                      <Text className="pr-0.5 font-mono text-3xs text-foreground-muted opacity-65">
                        0 changes
                      </Text>
                    ) : null}
                    {props.copiedRowId === row.id ? (
                      <Text className="pr-1 font-t3-medium text-3xs text-emerald-600 dark:text-emerald-400">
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

/**
 * Mounted only while a work-log row is expanded so full off-band output is
 * fetched on demand and immediately released from RAM on collapse.
 */
function MobileExpandedWorkLogDetail(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly row: ThreadFeedActivity;
  readonly fallbackDetail: string | null;
  readonly onCopyRow: (rowId: string, value: string) => void;
}) {
  const loadActivityContent = useAtomCommand(loadThreadActivityContent, { reportFailure: false });
  const [loaded, setLoaded] = useState<OrchestrationThreadActivityContent | null>(null);
  const [loading, setLoading] = useState(props.row.hasFullOutput === true);
  const sourceActivityId = props.row.fullOutputSourceActivityId ?? props.row.id;

  useEffect(() => {
    if (props.row.hasFullOutput !== true) {
      setLoaded(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void loadActivityContent({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        activityId: EventId.make(sourceActivityId),
      },
    })
      .then((result) => {
        if (cancelled) return;
        if (result._tag === "Success" && Option.isSome(result.value)) {
          setLoaded(result.value.value);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    loadActivityContent,
    props.environmentId,
    props.row.createdAt,
    props.row.hasFullOutput,
    props.row.sourceActivityKind,
    props.threadId,
    sourceActivityId,
  ]);

  const content = loaded?.content ?? props.fallbackDetail;
  const isProse =
    content !== null &&
    shouldRenderActivityOutputAsMarkdown({
      outputFormat: loaded?.format ?? props.row.outputFormat,
      sourceActivityKind: props.row.sourceActivityKind,
      content,
    });

  return (
    <View className="ml-7 border-l border-neutral-300/60 pb-1 pl-3 pt-0.5 dark:border-white/[0.12]">
      {loading && loaded === null ? (
        <Text className="pb-1 text-3xs text-foreground-muted opacity-70">Loading full output…</Text>
      ) : null}
      {content ? (
        <ScrollView
          nestedScrollEnabled
          directionalLockEnabled
          showsVerticalScrollIndicator
          className="max-h-72"
          contentContainerStyle={{ paddingRight: 8 }}
        >
          <Text
            selectable
            className={cn(
              "leading-normal text-foreground-muted",
              isProse ? "text-xs" : "font-mono text-2xs",
            )}
          >
            {content}
          </Text>
        </ScrollView>
      ) : null}
      {loaded ? (
        <View className="mt-1 flex-row items-center justify-between">
          {loaded.truncated ? (
            <Text className="text-3xs text-foreground-muted opacity-65">Showing first 512 KB</Text>
          ) : (
            <View />
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Copy full output"
            hitSlop={6}
            onPress={() => props.onCopyRow(props.row.id, loaded.content)}
            className="rounded px-1.5 py-0.5"
          >
            <Text className="font-t3-medium text-3xs text-foreground-muted">Copy full output</Text>
          </Pressable>
        </View>
      ) : null}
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

/** A snapshot stored as an attachment: fetched only when its row is opened. */
function ToolSnapshotAttachmentPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
  readonly onOpenFullScreen: ((uri: string) => void) | undefined;
}) {
  const asset = useAssetUrlState(props.environmentId, {
    _tag: "attachment",
    attachmentId: props.attachmentId,
  });
  const [failed, setFailed] = useState(false);
  // Its picture is no longer stored, or can't be decoded: show nothing.
  if (asset._tag === "Failure" || failed) return null;
  return (
    <View className="ml-7 my-1 overflow-hidden rounded-lg" style={{ height: 220 }}>
      <WorkspaceFileImagePreview
        accessibilityLabel="Browser snapshot"
        uri={asset._tag === "Success" ? asset.url : null}
        onOpenFullScreen={props.onOpenFullScreen}
        onUnavailable={() => setFailed(true)}
      />
    </View>
  );
}

/** The page a browser snapshot captured. */
function ToolSnapshotPreview(props: {
  readonly src: string;
  readonly onOpenFullScreen: ((uri: string) => void) | undefined;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <View className="ml-7 my-1 overflow-hidden rounded-lg" style={{ height: 220 }}>
      <WorkspaceFileImagePreview
        accessibilityLabel="Browser snapshot"
        uri={props.src}
        onOpenFullScreen={props.onOpenFullScreen}
        onUnavailable={() => setFailed(true)}
      />
    </View>
  );
}

function ToolImagePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly path: string;
  readonly sourceActivityId: string;
  readonly inlineSrc: string | undefined;
  readonly attachmentId: string | undefined;
  readonly onOpenFullScreen: ((uri: string) => void) | undefined;
}) {
  // The host's stored copy is the picture the agent saw and needs no file
  // lookup; the file is the fallback once the copy has expired.
  const [storedCopyFailed, setStoredCopyFailed] = useState(false);
  const showingStoredCopy = props.attachmentId !== undefined && !storedCopyFailed;
  const asset = useAssetUrlState(
    props.environmentId,
    showingStoredCopy
      ? { _tag: "attachment", attachmentId: props.attachmentId! }
      : {
          _tag: "workspace-file",
          threadId: props.threadId,
          path: props.path,
          sourceActivityId: EventId.make(props.sourceActivityId),
        },
  );
  const assetFailed = asset._tag === "Failure";
  useEffect(() => {
    if (showingStoredCopy && assetFailed) setStoredCopyFailed(true);
  }, [assetFailed, showingStoredCopy]);
  // A file that is gone falls back to the copy the tool kept, then to nothing.
  const [failedSrcs, setFailedSrcs] = useState<ReadonlySet<string>>(() => new Set());
  const preview = resolveReadImagePreview({
    assetFailed: !showingStoredCopy && assetFailed,
    assetUrl: asset._tag === "Success" ? asset.url : null,
    storedSrc: showingStoredCopy ? null : (props.inlineSrc ?? null),
    failedSrcs,
  });
  if (preview._tag === "Unavailable") return null;
  return (
    <View className="ml-7 my-1 overflow-hidden rounded-lg" style={{ height: 220 }}>
      <WorkspaceFileImagePreview
        accessibilityLabel={props.path}
        uri={preview._tag === "Image" ? preview.src : null}
        onOpenFullScreen={props.onOpenFullScreen}
        onUnavailable={(uri) =>
          showingStoredCopy
            ? setStoredCopyFailed(true)
            : setFailedSrcs((previous) => new Set(previous).add(uri))
        }
      />
    </View>
  );
}

const INITIAL_MOBILE_DIFF_LINES = 30;
const MOBILE_DIFF_STEP_LINES = 80;
const AUTO_COLLAPSE_MOBILE_FILE_THRESHOLD = 4;
const DEFAULT_EXPANDED_MOBILE_FILE_COUNT = 3;

function MobileSingleFileDiff(props: {
  readonly file: ToolChangeDiffFile;
  readonly collapsible: boolean;
  readonly defaultCollapsed: boolean;
  readonly iconSubtleColor: import("react-native").ColorValue;
}) {
  const { file, collapsible, defaultCollapsed, iconSubtleColor } = props;
  const split = useMemo(() => splitDisplayFilePath(file.path), [file.path]);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const isCollapsed = collapsible && collapsed;
  const isNoChanges =
    file.noChanges === true ||
    (file.additions === 0 &&
      file.deletions === 0 &&
      file.kind !== "delete" &&
      file.patch.trim().length === 0);
  const lines = useMemo(
    () => (!isCollapsed && file.patch.length > 0 ? parseUnifiedDiffLines(file.patch) : []),
    [file.patch, isCollapsed],
  );
  const [windowState, setWindowState] = useState<{
    readonly patch: string;
    readonly visibleCount: number;
  }>(() => ({
    patch: file.patch,
    visibleCount: INITIAL_MOBILE_DIFF_LINES,
  }));
  const visibleCount =
    windowState.patch === file.patch ? windowState.visibleCount : INITIAL_MOBILE_DIFF_LINES;
  const shownLines = lines.slice(0, visibleCount);
  const remaining = Math.max(0, lines.length - shownLines.length);

  const headerContent = (
    <View
      className={cn(
        "flex-row items-center justify-between gap-2 px-2.5 py-1.5",
        !isCollapsed && "border-b border-neutral-300/50 dark:border-white/[0.08]",
      )}
    >
      <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
        {collapsible ? (
          <SymbolView
            name={
              isCollapsed
                ? { ios: "chevron.right", android: "keyboard_arrow_right" }
                : { ios: "chevron.down", android: "keyboard_arrow_down" }
            }
            size={10}
            tintColor={iconSubtleColor}
            type="monochrome"
          />
        ) : null}
        <Text className="min-w-0 flex-1 font-mono text-2xs text-foreground" numberOfLines={1}>
          <Text className="font-t3-medium text-foreground">{split.fileName || file.path}</Text>
          {split.directory ? (
            <Text className="text-foreground-muted opacity-60"> {split.directory}</Text>
          ) : null}
        </Text>
      </View>
      <View className="shrink-0 flex-row items-center gap-1">
        {file.additions > 0 || file.deletions > 0 ? (
          <>
            <Text className="font-mono text-3xs text-emerald-600 dark:text-emerald-400">
              +{file.additions}
            </Text>
            <Text className="font-mono text-3xs text-rose-600 dark:text-rose-400">
              -{file.deletions}
            </Text>
          </>
        ) : isNoChanges ? (
          <Text className="font-mono text-3xs text-foreground-muted opacity-70">
            No line changes
          </Text>
        ) : null}
      </View>
    </View>
  );

  return (
    <View className="overflow-hidden rounded-lg border border-neutral-300/60 bg-black/[0.03] dark:border-white/[0.12] dark:bg-white/[0.03]">
      {collapsible ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            isCollapsed
              ? `Expand ${split.fileName || file.path} diff`
              : `Collapse ${split.fileName || file.path} diff`
          }
          accessibilityState={{ expanded: !isCollapsed }}
          onPress={() => {
            triggerDisclosureFeedback();
            setCollapsed((value) => !value);
          }}
        >
          {headerContent}
        </Pressable>
      ) : (
        headerContent
      )}

      {isCollapsed ? null : isNoChanges ? (
        <View className="px-2.5 py-2">
          <Text className="text-2xs text-foreground-muted">
            No lines added or removed in this edit.
          </Text>
        </View>
      ) : lines.length === 0 ? (
        <View className="px-2.5 py-2">
          <Text className="text-2xs text-foreground-muted">
            {file.truncated
              ? `Diff preview omitted to keep chat responsive (+${file.additions} / -${file.deletions} lines).`
              : "No diff lines available for this edit."}
          </Text>
        </View>
      ) : (
        <>
          {/* Only scroll horizontally here; vertical gestures must flow to the parent
              thread feed instead of getting trapped inside a nested vertical ScrollView. */}
          <ScrollView
            horizontal
            bounces={false}
            directionalLockEnabled
            nestedScrollEnabled={Platform.OS === "android"}
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ flexGrow: 1, paddingVertical: 4 }}
          >
            <View className="grow shrink-0">
              {shownLines.map((line) => (
                <View
                  key={line.key}
                  className={cn(
                    "flex-row px-2 py-px",
                    line.kind === "add" && "bg-emerald-500/12",
                    line.kind === "del" && "bg-rose-500/12",
                    line.kind === "hunk" && "bg-black/[0.04] dark:bg-white/[0.06]",
                  )}
                >
                  {line.kind === "hunk" || line.kind === "meta" ? (
                    <Text
                      selectable
                      className="font-mono text-3xs text-foreground-muted opacity-75"
                    >
                      {line.text}
                    </Text>
                  ) : (
                    <>
                      <Text
                        className={cn(
                          "w-3.5 font-mono text-3xs",
                          line.kind === "add" && "text-emerald-600 dark:text-emerald-400",
                          line.kind === "del" && "text-rose-600 dark:text-rose-400",
                          line.kind === "context" && "text-foreground-muted opacity-40",
                        )}
                      >
                        {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                      </Text>
                      <Text
                        selectable
                        className={cn(
                          "font-mono text-3xs",
                          line.kind === "add" && "text-emerald-950 dark:text-emerald-100",
                          line.kind === "del" && "text-rose-950 dark:text-rose-100",
                          line.kind === "context" && "text-foreground-muted",
                        )}
                      >
                        {line.text}
                      </Text>
                    </>
                  )}
                </View>
              ))}
            </View>
          </ScrollView>
          {remaining > 0 || shownLines.length > INITIAL_MOBILE_DIFF_LINES || file.truncated ? (
            <View className="flex-row flex-wrap items-center justify-between gap-1.5 border-t border-neutral-300/50 px-2.5 py-1.5 dark:border-white/[0.08]">
              <Text className="text-3xs text-foreground-muted opacity-75">
                Showing {shownLines.length} of {lines.length} lines
                {file.truncated
                  ? ` (preview truncated — +${file.additions} / -${file.deletions} total)`
                  : ""}
              </Text>
              <View className="flex-row items-center gap-1.5">
                {shownLines.length > INITIAL_MOBILE_DIFF_LINES ? (
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={{ top: 12, bottom: 12, left: 6, right: 6 }}
                    onPress={() =>
                      setWindowState({
                        patch: file.patch,
                        visibleCount: INITIAL_MOBILE_DIFF_LINES,
                      })
                    }
                    className="rounded border border-neutral-300/70 px-2 py-0.5 dark:border-white/[0.16]"
                  >
                    <Text className="font-t3-medium text-3xs text-foreground-muted">
                      Show fewer
                    </Text>
                  </Pressable>
                ) : null}
                {remaining > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={{ top: 12, bottom: 12, left: 6, right: 6 }}
                    onPress={() =>
                      setWindowState((current) => {
                        const base =
                          current.patch === file.patch
                            ? current.visibleCount
                            : INITIAL_MOBILE_DIFF_LINES;
                        return {
                          patch: file.patch,
                          visibleCount: Math.min(lines.length, base + MOBILE_DIFF_STEP_LINES),
                        };
                      })
                    }
                    className="rounded border border-neutral-300/70 px-2 py-0.5 dark:border-white/[0.16]"
                  >
                    <Text className="font-t3-medium text-3xs text-foreground">
                      Show {Math.min(MOBILE_DIFF_STEP_LINES, remaining)} more
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}

function MobileWorkEntryFileChangeDiff(props: {
  readonly diff?: ToolChangeDiffSummary;
  readonly changedFiles: ReadonlyArray<string>;
  readonly isFailed: boolean;
  readonly extraDetail: string | null;
  readonly iconSubtleColor: import("react-native").ColorValue;
}) {
  const { diff, changedFiles, isFailed, extraDetail, iconSubtleColor } = props;
  const collapsibleFiles = (diff?.files.length ?? 0) >= AUTO_COLLAPSE_MOBILE_FILE_THRESHOLD;
  return (
    <View className="ml-7 mt-1 gap-1.5 pb-1">
      {isFailed && extraDetail ? (
        <View className="rounded-md border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5">
          <Text selectable className="font-mono text-3xs text-rose-700 dark:text-rose-300">
            {extraDetail}
          </Text>
        </View>
      ) : null}
      {diff ? (
        diff.files.map((file, index) => (
          <MobileSingleFileDiff
            key={file.path}
            file={file}
            collapsible={collapsibleFiles}
            defaultCollapsed={collapsibleFiles && index >= DEFAULT_EXPANDED_MOBILE_FILE_COUNT}
            iconSubtleColor={iconSubtleColor}
          />
        ))
      ) : (
        <View className="overflow-hidden rounded-lg border border-neutral-300/60 bg-black/[0.03] px-2.5 py-2 dark:border-white/[0.12] dark:bg-white/[0.03]">
          {changedFiles.map((filePath) => {
            const split = splitDisplayFilePath(filePath);
            return (
              <Text
                key={filePath}
                className="mb-1 font-mono text-2xs text-foreground"
                numberOfLines={1}
              >
                <Text className="font-t3-medium text-foreground">{split.fileName || filePath}</Text>
                {split.directory ? (
                  <Text className="text-foreground-muted opacity-60"> {split.directory}</Text>
                ) : null}
              </Text>
            );
          })}
          <Text className="text-2xs text-foreground-muted">
            {isFailed
              ? "No lines were added or removed because this edit failed."
              : "No line changes were recorded for this edit."}
          </Text>
        </View>
      )}
    </View>
  );
}
