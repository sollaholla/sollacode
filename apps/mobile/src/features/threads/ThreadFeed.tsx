import {
  parseUserInputResponseMessage,
  userInputQuestionExcerpt,
  visibleAttachmentMessageText,
} from "@t3tools/shared/userMessagePresentation";
import { WORK_LOG_IMAGE_ROW_HEIGHT } from "@t3tools/client-runtime/state/work-log-images";
import {
  describeFoldedThought,
  SHORT_INLINE_THOUGHT_MAX_CHARS,
} from "@t3tools/client-runtime/state/thread-activity";
import {
  isIncomingMessagesOrigin,
  parseIncomingMessagesText,
} from "@t3tools/shared/incomingMessagesDisplay";
import { hasChatSender, stripSenderIntroduction } from "@t3tools/shared/senderIntroduction";
import { useThreadUrlOpener } from "../preview/useThreadUrlOpener";
import * as Haptics from "expo-haptics";
import { KeyboardAwareLegendList } from "@legendapp/list/keyboard";
import { type LegendListRef } from "@legendapp/list/react-native";
import { useAtomValue } from "@effect/atom-react";
import { resolveChatNavigation } from "@t3tools/client-runtime/state/chat-navigation";
import { resolveSenderThreadRef } from "@t3tools/client-runtime/state/thread-provenance";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isExecutableInspectionUnavailable } from "@t3tools/client-runtime/state/shell";
import { hasExecutableFileName } from "@t3tools/shared/fileView";
import { showConfirmDialog } from "../../components/ConfirmDialogHost";
import { readThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import type {
  EnvironmentId,
  ExecutableInspection,
  MessageId,
  OrchestrationMessage,
  ScopedThreadRef,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { environmentPresentations } from "../../state/presentation";
import { shellEnvironment } from "../../state/shell";
import { RunExecutableModal } from "./RunExecutableModal";
import { CHAT_LIST_ANCHOR_OFFSET, resolveChatListAnchoredEndSpace } from "@t3tools/shared/chatList";
import {
  CHAT_LOAD_SETTLE_QUIET_MS,
  CHAT_LOAD_SETTLE_SOFT_CAP_MS,
} from "@t3tools/shared/chatLoadOverlay";
import {
  automaticMessageChip,
  type AutomaticMessageChip,
  type AutomaticMessageKind,
} from "@t3tools/shared/automaticMessages";
import { stripSollaToolUpdateTags } from "@t3tools/shared/sollaToolUpdate";
import {
  buildEditedMessageLinks,
  editedMessagesSignature,
  parseEditedMessage,
  type ParsedEditedMessage,
} from "@t3tools/shared/messageEdit";
import { parseShipItMessage, type ParsedShipItMessage } from "@t3tools/shared/shipIt";
import { parseComposerReferenceHref } from "@t3tools/shared/composerReferences";
import { IconRocket } from "@tabler/icons-react-native";
import {
  describeInterruptedTasks,
  extractTrailingInterruptedTasksNotice,
} from "@t3tools/shared/interruptedTasksNotice";
import { formatElapsed } from "@t3tools/shared/orchestrationTiming";
import { unwrapProposedPlanBlocks } from "@t3tools/shared/proposedPlans";
import { extractReferencedLinks } from "@t3tools/shared/referencedLinks";
import { MessageLinkPreviews } from "./MessageLinkPreviews";
import { SymbolView, type AppSymbolName } from "../../components/AppSymbol";
import {
  repliesByMessageId,
  repliesSignature,
  replyCountLabel,
} from "@t3tools/client-runtime/state/message-replies";
import { HeaderHeightContext } from "@react-navigation/elements";
import { CommonActions, useNavigation } from "@react-navigation/native";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Markdown,
  type CustomRenderers,
  type NodeStyleOverrides,
  type PartialMarkdownTheme,
} from "react-native-nitro-markdown";
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  ScrollView,
  StyleSheet,
  Text as NativeText,
  TextInput,
  type ColorValue,
  useColorScheme,
  useWindowDimensions,
  View,
} from "react-native";
import { TouchableOpacity } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, {
  FadeIn,
  FadeInUp,
  useSharedValue,
  withTiming,
  type LayoutAnimationsValues,
  type SharedValue,
} from "react-native-reanimated";
import { useThemeColor } from "../../lib/useThemeColor";
import { useFontFamily } from "../../lib/useFontFamily";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import {
  hasNativeSelectableMarkdownText,
  SelectableMarkdownText,
  type NativeMarkdownTextStyle,
  type SelectableMarkdownSkill,
} from "../../native/SelectableMarkdownText";

import { AppText as Text } from "../../components/AppText";
import { CopyTextButton } from "../../components/CopyTextButton";
import {
  parseReviewCommentMessageSegments,
  type ReviewInlineComment,
} from "../review/reviewCommentSelection";
import type { ReviewDiffTheme } from "../review/shikiReviewHighlighter";
import { resolveNativeReviewDiffView } from "../diffs/nativeReviewDiffSurface";
import {
  buildNativeReviewDiffData,
  createNativeReviewDiffTheme,
  NATIVE_REVIEW_DIFF_CONTENT_WIDTH,
} from "../review/nativeReviewDiffAdapter";
import { buildReviewParsedDiff } from "../review/reviewModel";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { deriveCenteredContentHorizontalPadding, type LayoutVariant } from "../../lib/layout";
import {
  resolveMarkdownFontSizes,
  resolveNativeMarkdownTypography,
  scaledTypographyLineHeight,
} from "../../lib/appearancePreferences";
import { MOBILE_TYPOGRAPHY } from "../../lib/typography";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useAppearanceCodeSurface } from "../settings/appearance/useAppearanceCodeSurface";
import { markdownFileIconSource } from "@t3tools/mobile-markdown-text/file-icons";
import { resolveMarkdownLinkPresentation } from "@t3tools/mobile-markdown-text/links";
import {
  deriveThreadFeedPresentation,
  type ThreadFeedEntry,
  type ThreadFeedLatestTurn,
} from "../../lib/threadActivity";
import type { ThreadContentPresentation } from "./threadContentPresentation";
import {
  collapsedWorkLogHeight,
  ThreadWorkGroupToggle,
  ThreadWorkLog,
  WORK_GROUP_TOGGLE_HEIGHT,
} from "./thread-work-log";
import { ThreadImageViewer } from "./ThreadImageViewer";
import {
  collectThreadFeedImages,
  messageThreadImage,
  pressedThreadImage,
  threadImageGallery,
  type ThreadImageGallery,
  type ThreadImageGalleryOpener,
} from "./threadImageGallery";
import { useMarkdownCodeHighlight } from "./markdownCodeHighlightState";
import { useAssetUrl, useAssetUrlState } from "../../state/assets";
import { assetThumbnailUrl } from "@t3tools/client-runtime/state/assets";
import { Image as CachedImage } from "expo-image";
import { resolveWorkspaceRelativeFilePath } from "../files/filePath";
import { useThreadFileOpener } from "../files/useThreadFileOpener";
import { ErrorBanner } from "../../components/ErrorBanner";
import { useLatestRef } from "../../hooks/useLatestRef";

const MESSAGE_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});
function formatMessageTime(input: string): string {
  const timestamp = Date.parse(input);
  if (Number.isNaN(timestamp)) {
    return "";
  }
  return MESSAGE_TIME_FORMATTER.format(timestamp);
}

// Rows shift when content above them grows (streaming text, work-log folds);
// animating the container position turns those jumps into slides. Applied
// conditionally — see the gated transition in ThreadFeed: while browsing
// history the animation must NOT run, or every estimate→actual size
// correction plays as a visible slide against the instant scroll-offset
// compensation from maintainVisibleContentPosition.
const FEED_ITEM_LAYOUT_DURATION_MS = 180;

// Pre-measurement heights for getFixedItemSize, mirroring renderFeedEntry's
// classNames. The fold row's min-h-11 (44px) stays taller than its single
// text-sm line at every supported base font size (26px at the 22pt maximum),
// so its height is a constant; a drifted value costs one correction on
// measure, not a persistent offset.
const TURN_FOLD_HEIGHT = 56; // min-h-11 (44) + mb-3 (12)
// The working row has no min-height clamp — its height follows the scaled
// text-xs line height (see workingRowHeight in ThreadFeed).
const WORKING_ROW_VERTICAL_EXTRAS = 24; // py-1 (8) + mb-4 (16)

// Entering animations must only play for rows born just now — LegendList
// remounts rows when they scroll back into view, and replaying an entrance for
// old content would be its own kind of jank.
const FRESH_ENTRY_WINDOW_MS = 3_000;
function isFreshTimestamp(input: string): boolean {
  const timestamp = Date.parse(input);
  return Number.isFinite(timestamp) && Date.now() - timestamp < FRESH_ENTRY_WINDOW_MS;
}

export interface ThreadFeedProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot?: string | null;
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
  readonly contentPresentation: ThreadContentPresentation;
  readonly agentLabel: string;
  readonly latestTurn: ThreadFeedLatestTurn | null;
  readonly activeWorkStartedAt: string | null;
  readonly backgroundWork: { readonly count: number; readonly startedAt: string } | null;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly freeze: SharedValue<boolean>;
  readonly anchorMessageId: MessageId | null;
  readonly contentInsetEndAdjustment: SharedValue<number>;
  readonly contentTopInset?: number;
  readonly contentBottomInset?: number;
  readonly contentMaxWidth?: number;
  readonly layoutVariant?: LayoutVariant;
  readonly usesAutomaticContentInsets?: boolean;
  readonly onHeaderMaterialVisibilityChange?: (visible: boolean) => void;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill>;
  readonly hasOlderHistory?: boolean;
  readonly olderHistoryMessageCount?: number;
  readonly olderHistoryLoading?: boolean;
  readonly onLoadOlderHistory?: () => void;
  readonly onEditMessage?:
    | ((input: {
        readonly messageId: MessageId;
        readonly originalText: string;
        readonly editedText: string;
      }) => Promise<boolean>)
    | undefined;
  readonly onReplyToMessage?: ((text: string) => void) | undefined;
  /** Whether authoritative thread data is ready to settle initial layout. */
  readonly canSettleInitialLoad?: boolean;
  /** Fires once per mount after initial list layout/measurement settles. */
  readonly onInitialSettle?: ((settledThreadKey: string) => void) | undefined;
}

function MessageAttachmentImage(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: { readonly id: string; readonly name: string };
  readonly className: string;
  readonly imageGallery: ThreadImageGalleryOpener;
}) {
  const { id: imageId, name } = messageThreadImage(props.attachment);
  const { markUnavailable, unavailable: unavailableImages } = props.imageGallery;
  const asset = useAssetUrlState(props.environmentId, {
    _tag: "attachment",
    attachmentId: props.attachment.id,
  });
  const uri = asset._tag === "Success" ? asset.url : null;
  const [failedUri, setFailedUri] = useState<string | null>(null);
  const unavailable =
    asset._tag === "Failure" ||
    (uri !== null && failedUri === uri) ||
    unavailableImages.has(imageId);

  useEffect(() => {
    if (unavailable) markUnavailable(imageId);
  }, [imageId, markUnavailable, unavailable]);

  if (unavailable) return null;

  if (uri === null) {
    return (
      <View className={`${props.className} items-center justify-center`}>
        <ActivityIndicator />
      </View>
    );
  }

  // The bubble shows a phone-width copy (a fraction of a screenshot's bytes);
  // the gallery opens the original. The copy is kept on disk under the
  // attachment's id, which stays the same while its signed link is renewed.
  const cacheKey = `${props.environmentId}:attachment:${props.attachment.id}:wide`;
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={`Open image ${name}`}
      activeOpacity={0.7}
      onPress={() => {
        props.imageGallery.open(
          props.imageGallery.galleryFor(pressedThreadImage(imageId, name, uri)),
        );
      }}
    >
      <View className={`${props.className} overflow-hidden`}>
        <CachedImage
          source={{ uri: assetThumbnailUrl(uri, "wide"), cacheKey }}
          cachePolicy="memory-disk"
          recyclingKey={cacheKey}
          contentFit="cover"
          style={{ width: "100%", height: "100%" }}
          onError={() => setFailedUri(uri)}
        />
      </View>
    </TouchableOpacity>
  );
}

function MessageVoiceNote(props: {
  environmentId: EnvironmentId;
  attachment: { id: string; durationMs: number; transcript?: string };
}) {
  const uri = useAssetUrl(props.environmentId, {
    _tag: "attachment",
    attachmentId: props.attachment.id,
  });
  const [expanded, setExpanded] = useState(false);
  return (
    <View className="gap-2 rounded-xl border border-neutral-400/30 p-3">
      <Pressable
        disabled={!uri}
        accessibilityRole="button"
        accessibilityLabel="Play voice note"
        onPress={() => {
          if (uri) void tryOpenExternalUrl(uri, "voice-note");
        }}
      >
        <Text>▶ Voice note · {Math.round(props.attachment.durationMs / 1000)}s</Text>
      </Pressable>
      {props.attachment.transcript ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Toggle voice note transcript"
            accessibilityState={{ expanded }}
            hitSlop={10}
            onPress={() => setExpanded(!expanded)}
          >
            <Text className="text-xs text-neutral-500">Transcribed {expanded ? "▴" : "▾"}</Text>
          </Pressable>
          {expanded ? <Text>{props.attachment.transcript}</Text> : null}
        </>
      ) : null}
    </View>
  );
}

const MARKDOWN_COLORS = {
  light: {
    body: "#111111",
    strong: "#000000",
    link: "#2563eb",
    blockquoteBorder: "rgba(0, 0, 0, 0.08)",
    blockquoteBackground: "rgba(0, 0, 0, 0.02)",
    codeBackground: "rgba(0, 0, 0, 0.04)",
    codeText: "#262626",
    inlineCodeText: "#5f6368",
    horizontalRule: "rgba(0, 0, 0, 0.08)",
    userBody: "#ffffff",
    userCodeBackground: "rgba(255, 255, 255, 0.22)",
    userCodeText: "#ffffff",
    userInlineCodeText: "rgba(255, 255, 255, 0.82)",
    userFenceBackground: "rgba(0, 0, 0, 0.16)",
    userFenceText: "#ffffff",
  },
  dark: {
    body: "#e5e5e5",
    strong: "#f5f5f5",
    link: "#60a5fa",
    blockquoteBorder: "rgba(255, 255, 255, 0.1)",
    blockquoteBackground: "rgba(255, 255, 255, 0.03)",
    codeBackground: "rgba(255, 255, 255, 0.06)",
    codeText: "#e5e5e5",
    inlineCodeText: "#b8bcc2",
    horizontalRule: "rgba(255, 255, 255, 0.08)",
    userBody: "#ffffff",
    userCodeBackground: "rgba(255, 255, 255, 0.18)",
    userCodeText: "#ffffff",
    userInlineCodeText: "rgba(255, 255, 255, 0.82)",
    userFenceBackground: "rgba(0, 0, 0, 0.28)",
    userFenceText: "#ffffff",
  },
} as const;

const MARKDOWN_MONO_FONT = Platform.select({
  ios: "ui-monospace",
  android: "monospace",
  default: "monospace",
});

interface MarkdownStyleSets {
  readonly user: MarkdownStyleSet;
  readonly assistant: MarkdownStyleSet;
}

interface MarkdownStyleSet {
  readonly theme: PartialMarkdownTheme;
  readonly styles: NodeStyleOverrides;
  readonly renderers: CustomRenderers;
  readonly nativeTextStyle: NativeMarkdownTextStyle;
}

interface ReviewCommentColors {
  readonly background: ColorValue;
  readonly border: ColorValue;
  readonly mutedBackground: ColorValue;
  readonly text: ColorValue;
  readonly mutedText: ColorValue;
  readonly codeBackground: ColorValue;
}

const failedMarkdownFaviconHosts = new Set<string>();
const markdownLinkStyles = StyleSheet.create({
  inlineIcon: {
    width: 14,
    height: 14,
    marginHorizontal: 3,
    transform: [{ translateY: 2 }],
  },
  favicon: {
    borderRadius: 3,
  },
});

const MarkdownExternalLink = memo(function MarkdownExternalLink(props: {
  readonly children: ReactNode;
  readonly color: string;
  readonly host: string;
  readonly href: string;
  readonly onLinkPress: (href: string) => void;
}) {
  const [failed, setFailed] = useState(() => failedMarkdownFaviconHosts.has(props.host));

  return (
    <NativeText
      className="font-sans"
      onPress={() => {
        props.onLinkPress(props.href);
      }}
      style={{
        color: props.color,
        textDecorationLine: "none",
      }}
    >
      {!failed ? (
        <Image
          source={{
            uri: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(props.host)}&sz=32`,
          }}
          style={[markdownLinkStyles.inlineIcon, markdownLinkStyles.favicon]}
          onError={() => {
            failedMarkdownFaviconHosts.add(props.host);
            setFailed(true);
          }}
        />
      ) : (
        <NativeText style={{ color: props.color }}>{" ◉ "}</NativeText>
      )}
      {props.children}
    </NativeText>
  );
});

function MarkdownCodeBlock(props: {
  readonly backgroundColor: string;
  readonly borderColor: string;
  readonly content: string;
  readonly copyTintColor: ColorValue;
  readonly headerTextColor: string;
  readonly fontSize: number;
  readonly highlightCode: boolean;
  readonly language?: string | null;
  readonly lineHeight: number;
  readonly textColor: string;
  readonly theme: ReviewDiffTheme;
}) {
  const content = props.content.replace(/\n$/, "");
  const languageLabel = props.language?.trim() || "text";
  const highlighted = useMarkdownCodeHighlight({
    code: content,
    enabled: props.highlightCode && Boolean(props.language?.trim()),
    language: props.language,
    theme: props.theme,
  });
  let tokenOffset = 0;

  return (
    <View
      className="my-3 min-w-0 max-w-full self-stretch overflow-hidden rounded-lg border"
      style={{ backgroundColor: props.backgroundColor, borderColor: props.borderColor }}
    >
      <View
        className="flex-row items-center justify-between gap-2 border-b py-1 pr-1.5 pl-3.5"
        style={{ borderBottomColor: props.borderColor }}
      >
        <NativeText
          className="flex-1 font-mono uppercase opacity-70"
          numberOfLines={1}
          style={{
            color: props.headerTextColor,
            fontSize: props.fontSize,
            ...(Platform.OS === "android" ? { includeFontPadding: false } : null),
          }}
        >
          {languageLabel}
        </NativeText>
        <CopyTextButton
          accessibilityLabel="Copy code"
          text={content}
          tintColor={props.copyTintColor}
          buttonSize={32}
          iconSize={16}
        />
      </View>
      <ScrollView
        horizontal
        bounces={false}
        nestedScrollEnabled={Platform.OS === "android"}
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="px-3.5 py-3"
      >
        <NativeText
          selectable
          className="font-mono"
          style={{
            color: props.textColor,
            fontSize: props.fontSize,
            lineHeight: props.lineHeight,
            ...(Platform.OS === "android" ? { includeFontPadding: false } : null),
          }}
        >
          {highlighted
            ? highlighted.map((line, lineIndex) => {
                const lineStartOffset = tokenOffset;
                const lineText = line.map((token) => token.content).join("");
                const renderedLine = (
                  <NativeText key={`line:${lineStartOffset}:${lineText}`}>
                    {line.map((token) => {
                      const startOffset = tokenOffset;
                      tokenOffset += token.content.length;
                      const fontStyle =
                        token.fontStyle !== null && (token.fontStyle & 1) === 1
                          ? ("italic" as const)
                          : ("normal" as const);
                      const fontWeight =
                        token.fontStyle !== null && (token.fontStyle & 2) === 2
                          ? ("700" as const)
                          : ("400" as const);

                      return (
                        <NativeText
                          key={`${startOffset}:${token.content}:${token.color ?? ""}:${
                            token.fontStyle ?? ""
                          }`}
                          style={{
                            color: token.color ?? props.textColor,
                            fontStyle,
                            fontWeight,
                          }}
                        >
                          {token.content}
                        </NativeText>
                      );
                    })}
                    {lineIndex + 1 < highlighted.length ? "\n" : ""}
                  </NativeText>
                );
                if (lineIndex + 1 < highlighted.length) {
                  tokenOffset += 1;
                }
                return renderedLine;
              })
            : content}
        </NativeText>
      </ScrollView>
    </View>
  );
}

function useReviewCommentColors(): ReviewCommentColors {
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

function useMarkdownStyles(onLinkPress: (href: string) => void): MarkdownStyleSets {
  const colorScheme = useColorScheme();
  const { appearance } = useAppearancePreferences();
  const markdownFontSizes = useMemo(
    () => resolveMarkdownFontSizes(appearance.baseFontSize),
    [appearance.baseFontSize],
  );
  const nativeMarkdownTypography = useMemo(
    () => resolveNativeMarkdownTypography(appearance.baseFontSize),
    [appearance.baseFontSize],
  );
  const themeMode = colorScheme === "dark" ? "dark" : "light";
  const colors = MARKDOWN_COLORS[themeMode];
  const iconSubtleColor = String(useThemeColor("--color-icon-subtle"));
  const inlineSkillForeground = String(useThemeColor("--color-inline-skill-foreground"));
  const userBubbleForegroundMuted = String(useThemeColor("--color-user-bubble-foreground-muted"));
  const regularFontFamily = useFontFamily("regular");
  const boldFontFamily = useFontFamily("bold");

  return useMemo(() => {
    const markdownBodyColor = colors.body;
    const markdownStrongColor = colors.strong;
    const markdownLinkColor = colors.link;
    const markdownBlockquoteBg = colors.blockquoteBackground;
    const markdownBlockquoteBorder = colors.blockquoteBorder;
    const markdownCodeBg = colors.codeBackground;
    const markdownCodeText = colors.codeText;
    const markdownInlineCodeText = colors.inlineCodeText;
    const markdownHrColor = colors.horizontalRule;
    const markdownUserBodyColor = colors.userBody;
    const markdownUserCodeBg = colors.userCodeBackground;
    const markdownUserCodeText = colors.userCodeText;
    const markdownUserInlineCodeText = colors.userInlineCodeText;
    const markdownUserFenceBg = colors.userFenceBackground;
    const markdownUserFenceText = colors.userFenceText;

    const baseTheme: PartialMarkdownTheme = {
      colors: {
        text: markdownBodyColor,
        heading: markdownStrongColor,
        link: markdownLinkColor,
        blockquote: markdownBlockquoteBorder,
        border: markdownHrColor,
        surface: "transparent",
        surfaceLight: markdownBlockquoteBg,
        accent: markdownLinkColor,
        tableBorder: markdownHrColor,
        tableHeader: markdownBlockquoteBg,
        tableHeaderText: markdownStrongColor,
        tableRowOdd: "transparent",
        tableRowEven: "transparent",
      },
      spacing: {
        xs: 4,
        s: 4,
        m: 8,
        l: 8,
        xl: 16,
      },
      fontSizes: {
        s: markdownFontSizes.s,
        m: markdownFontSizes.m,
        h1: markdownFontSizes.h1,
        h2: markdownFontSizes.h2,
        h3: markdownFontSizes.h3,
        h4: markdownFontSizes.h4,
        h5: markdownFontSizes.h5,
        h6: markdownFontSizes.h6,
      },
      fontFamilies: {
        regular: regularFontFamily,
        heading: boldFontFamily,
        mono: MARKDOWN_MONO_FONT,
      },
      headingWeight: "700",
      borderRadius: {
        s: 4,
        m: 8,
        l: 12,
      },
      showCodeLanguage: false,
    };

    const baseStyles: NodeStyleOverrides = {
      document: { flexShrink: 1 },
      paragraph: { marginTop: 0, marginBottom: 10 },
      list: { marginTop: 4, marginBottom: 8 },
      list_item: { marginTop: 0, marginBottom: 4 },
      task_list_item: { marginTop: 0, marginBottom: 4 },
      text: { lineHeight: markdownFontSizes.bodyLineHeight },
      bold: {
        fontWeight: "700",
        color: markdownStrongColor,
        fontFamily: boldFontFamily,
      },
      italic: { fontStyle: "italic" },
      link: {
        color: markdownLinkColor,
        textDecorationLine: "underline" as const,
      },
      blockquote: {
        borderLeftWidth: 2,
        borderLeftColor: markdownBlockquoteBorder,
        paddingLeft: 11,
        paddingVertical: 2,
        marginLeft: 0,
        marginVertical: 10,
      },
      heading: {
        fontFamily: boldFontFamily,
        color: markdownStrongColor,
        marginTop: 18,
        marginBottom: 8,
      },
      horizontal_rule: {
        backgroundColor: markdownHrColor,
        height: 1,
        marginVertical: 12,
      },
    };

    const createMarkdownRenderers = (
      inlineTextColor: string,
      inlineCodeTextColor: string,
      blockBackgroundColor: string,
      blockTextColor: string,
      copyTintColor: ColorValue,
      preserveSoftBreaks: boolean,
      highlightCode: boolean,
    ): CustomRenderers => ({
      link: ({ children, href = "" }) => {
        const presentation = resolveMarkdownLinkPresentation(href);
        if (presentation.kind === "file") {
          return (
            <NativeText
              className="font-t3-bold"
              onPress={() => onLinkPress(href)}
              style={{ color: inlineTextColor }}
            >
              <Image
                source={markdownFileIconSource(presentation.icon)}
                style={markdownLinkStyles.inlineIcon}
              />
              {presentation.label}
            </NativeText>
          );
        }
        if (presentation.kind === "external") {
          return (
            <MarkdownExternalLink
              href={presentation.href}
              onLinkPress={onLinkPress}
              host={presentation.host}
              color={markdownLinkColor}
            >
              {children}
            </MarkdownExternalLink>
          );
        }
        const linkHref = presentation.href;
        return (
          <NativeText
            className="underline"
            onPress={
              linkHref
                ? () => {
                    onLinkPress(linkHref);
                  }
                : undefined
            }
            style={{ color: markdownLinkColor }}
          >
            {children}
          </NativeText>
        );
      },
      list: ({ node, Renderer, ordered = false, start = 1 }) => (
        <View className="mt-0.5 mb-2">
          {node.children?.map((child, index) => {
            const childKey = `${child.type}:${child.beg ?? "unknown"}:${child.end ?? "unknown"}`;
            if (child.type === "task_list_item") {
              return (
                <Renderer key={childKey} node={child} depth={1} inListItem parentIsText={false} />
              );
            }
            return (
              <View className="mb-[3px] flex-row items-start" key={childKey}>
                <NativeText
                  className="font-sans"
                  style={{
                    width: ordered ? 22 : 12,
                    marginRight: 5,
                    color: inlineTextColor,
                    fontSize: markdownFontSizes.m,
                    lineHeight: markdownFontSizes.bodyLineHeight,
                    textAlign: ordered ? "right" : "center",
                  }}
                >
                  {ordered ? `${start + index}.` : "•"}
                </NativeText>
                <View className="min-w-0 flex-1">
                  <Renderer node={child} depth={1} inListItem parentIsText={false} />
                </View>
              </View>
            );
          })}
        </View>
      ),
      code_inline: ({ content }) => {
        const value = content ?? "";
        return (
          <NativeText
            className="font-mono"
            style={{
              color: inlineCodeTextColor,
              fontSize: markdownFontSizes.codeBlockFontSize,
              lineHeight: markdownFontSizes.bodyLineHeight,
            }}
          >
            {value}
          </NativeText>
        );
      },
      ...(preserveSoftBreaks
        ? {
            soft_break: () => <NativeText>{"\n"}</NativeText>,
          }
        : {}),
      code_block: ({ content = "", language }) => (
        <MarkdownCodeBlock
          backgroundColor={blockBackgroundColor}
          borderColor={markdownHrColor}
          content={content}
          copyTintColor={copyTintColor}
          fontSize={markdownFontSizes.codeBlockFontSize}
          headerTextColor={blockTextColor}
          highlightCode={highlightCode}
          language={language}
          lineHeight={markdownFontSizes.codeBlockLineHeight}
          textColor={blockTextColor}
          theme={themeMode}
        />
      ),
    });

    const userTheme: PartialMarkdownTheme = {
      ...baseTheme,
      colors: {
        ...baseTheme.colors,
        text: markdownUserBodyColor,
        heading: markdownUserBodyColor,
        link: markdownUserBodyColor,
        code: markdownUserCodeText,
        codeBackground: markdownUserCodeBg,
        border: markdownUserFenceBg,
      },
    };
    const userStyles: NodeStyleOverrides = {
      ...baseStyles,
      paragraph: { marginTop: 0, marginBottom: 0 },
      bold: {
        fontWeight: "700",
        color: markdownUserBodyColor,
        fontFamily: boldFontFamily,
      },
      heading: {
        ...baseStyles.heading,
        color: markdownUserBodyColor,
        marginTop: 8,
        marginBottom: 4,
      },
      link: {
        color: markdownUserBodyColor,
        textDecorationLine: "underline" as const,
      },
    };

    const assistantTheme: PartialMarkdownTheme = {
      ...baseTheme,
      colors: {
        ...baseTheme.colors,
        code: markdownCodeText,
        codeBackground: markdownCodeBg,
        border: markdownCodeBg,
      },
    };
    const assistantStyles: NodeStyleOverrides = {
      ...baseStyles,
    };

    return {
      user: {
        theme: userTheme,
        styles: userStyles,
        renderers: createMarkdownRenderers(
          markdownUserCodeText,
          markdownUserInlineCodeText,
          markdownUserFenceBg,
          markdownUserFenceText,
          userBubbleForegroundMuted,
          true,
          false,
        ),
        nativeTextStyle: {
          color: markdownUserBodyColor,
          strongColor: markdownUserBodyColor,
          mutedColor: markdownUserBodyColor,
          linkColor: markdownUserBodyColor,
          inlineCodeColor: markdownUserInlineCodeText,
          codeColor: markdownUserCodeText,
          codeBackgroundColor: markdownUserCodeBg,
          codeBlockBackgroundColor: markdownUserFenceBg,
          fileTextColor: "#ffffff",
          skillTextColor: "#f0abfc",
          quoteMarkerColor: markdownUserBodyColor,
          dividerColor: markdownUserBodyColor,
          fontSize: nativeMarkdownTypography.fontSize,
          lineHeight: nativeMarkdownTypography.lineHeight,
          headingFontSizes: nativeMarkdownTypography.headingFontSizes,
          fontFamily: regularFontFamily,
          headingFontFamily: boldFontFamily,
          boldFontFamily,
        },
      },
      assistant: {
        theme: assistantTheme,
        styles: assistantStyles,
        renderers: createMarkdownRenderers(
          markdownCodeText,
          markdownInlineCodeText,
          markdownCodeBg,
          markdownCodeText,
          iconSubtleColor,
          false,
          true,
        ),
        nativeTextStyle: {
          color: markdownBodyColor,
          strongColor: markdownStrongColor,
          mutedColor: markdownBodyColor,
          linkColor: markdownLinkColor,
          inlineCodeColor: markdownInlineCodeText,
          codeColor: markdownCodeText,
          codeBackgroundColor: markdownCodeBg,
          codeBlockBackgroundColor: markdownCodeBg,
          fileTextColor: markdownCodeText,
          skillTextColor: inlineSkillForeground,
          quoteMarkerColor: markdownBlockquoteBorder,
          dividerColor: markdownHrColor,
          fontSize: nativeMarkdownTypography.fontSize,
          lineHeight: nativeMarkdownTypography.lineHeight,
          headingFontSizes: nativeMarkdownTypography.headingFontSizes,
          fontFamily: regularFontFamily,
          headingFontFamily: boldFontFamily,
          boldFontFamily,
        },
      },
    };
  }, [
    boldFontFamily,
    colors,
    iconSubtleColor,
    inlineSkillForeground,
    markdownFontSizes,
    nativeMarkdownTypography,
    onLinkPress,
    regularFontFamily,
    themeMode,
    userBubbleForegroundMuted,
  ]);
}

/**
 * The name on a message another chat sent, opening that chat. One on another
 * computer this device does not reach still names it, but has nowhere to go.
 */
/** A message's delete control; the feed confirms before anything is removed. */
function DeleteMessageButton(props: {
  readonly onPress: () => void;
  readonly tintColor: ColorValue;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Delete message"
      hitSlop={8}
      className="size-7 items-center justify-center rounded-full active:opacity-60"
      onPress={props.onPress}
    >
      <SymbolView name="trash" size={13} tintColor={props.tintColor} type="monochrome" />
    </Pressable>
  );
}

/** Quotes a non-self message into the composer and focuses the input. */
function ReplyMessageButton(props: {
  readonly onPress: () => void;
  readonly tintColor: ColorValue;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Reply to message"
      hitSlop={8}
      className="size-7 items-center justify-center rounded-full active:opacity-60"
      onPress={props.onPress}
    >
      <SymbolView
        name="arrow.turn.left.up"
        size={13}
        tintColor={props.tintColor}
        type="monochrome"
      />
    </Pressable>
  );
}

/** Opens the follow-up edit composer for a sent user message. */
function EditMessageButton(props: {
  readonly onPress: () => void;
  readonly tintColor: ColorValue;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Edit message"
      hitSlop={8}
      className="size-7 items-center justify-center rounded-full active:opacity-60"
      onPress={props.onPress}
    >
      <SymbolView
        name="square.and.pencil"
        size={13}
        tintColor={props.tintColor}
        type="monochrome"
      />
    </Pressable>
  );
}

/**
 * Collapsed right-side chip for a follow-up edited message on mobile, matching
 * automatic message chips so the raw prompt stays hidden until tapped.
 */
function EditedMessageChipRow(props: {
  readonly parsedEdit: ParsedEditedMessage;
  readonly highlighted: boolean;
  readonly iconSubtleColor: ColorValue;
  readonly userBubbleMaxWidth: number;
  readonly timestampLabel: string;
  readonly replyCount: number;
  readonly laterEditCount: number;
  readonly latestLaterEditId: MessageId | null;
  readonly onOpenReplies: () => void;
  readonly onScrollToMessage: (messageId: MessageId) => void;
  readonly onEdit?: () => void;
  readonly onDelete: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { parsedEdit } = props;
  const originalId = parsedEdit.originalMessageId as MessageId | null;

  const originalLink =
    originalId !== null ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Jump to original message"
        onPress={() => props.onScrollToMessage(originalId)}
        hitSlop={6}
        className="px-1 py-0.5 active:opacity-60"
      >
        <Text className="font-sans text-[11px] text-neutral-500 dark:text-neutral-400">
          View original
        </Text>
      </Pressable>
    ) : null;

  const laterEditLink =
    props.latestLaterEditId !== null ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Jump to newer edited message"
        onPress={() => props.onScrollToMessage(props.latestLaterEditId!)}
        hitSlop={6}
        className="px-1 py-0.5 active:opacity-60"
      >
        <Text className="font-sans text-[11px] text-neutral-500 dark:text-neutral-400">
          {props.laterEditCount === 1 ? "Newer edit" : `Newer edits (${props.laterEditCount})`}
        </Text>
      </Pressable>
    ) : null;

  const repliesLink =
    props.replyCount > 0 ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${replyCountLabel(props.replyCount)} to this message. Show them.`}
        onPress={props.onOpenReplies}
        hitSlop={6}
        className="min-h-8 flex-row items-center gap-1 rounded-full px-2"
      >
        <SymbolView
          name="arrow.turn.left.up"
          size={12}
          tintColor={props.iconSubtleColor}
          type="monochrome"
        />
        <Text className="font-t3-medium text-xs text-neutral-600 dark:text-neutral-400">
          {replyCountLabel(props.replyCount)}
        </Text>
      </Pressable>
    ) : null;

  return (
    <View className="items-end gap-1.5" style={{ maxWidth: props.userBubbleMaxWidth }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityHint={expanded ? "Hides the edited message" : "Shows the edited message"}
        hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
        className="flex-row items-center gap-1.5 rounded-full border border-neutral-200 bg-neutral-100 px-3 py-1.5 active:opacity-70 dark:border-white/10 dark:bg-white/[0.06]"
        style={
          !expanded && props.highlighted ? { borderColor: "#d9a93a", borderWidth: 1.5 } : undefined
        }
        onPress={() => setExpanded((current) => !current)}
      >
        <Text className="font-t3-medium text-xs text-foreground-muted">Edited message</Text>
        <SymbolView
          name="arrow.turn.left.up"
          size={12}
          tintColor={props.iconSubtleColor}
          type="monochrome"
        />
      </Pressable>

      {expanded ? (
        <>
          <View
            className="rounded-[20px] rounded-tr-[6px] bg-neutral-100 px-3.5 py-2.5 dark:bg-white/[0.06]"
            style={{
              maxWidth: props.userBubbleMaxWidth,
              ...(props.highlighted ? { borderColor: "#d9a93a", borderWidth: 1.5 } : null),
            }}
          >
            <Text selectable className="font-sans text-sm leading-snug text-foreground">
              {parsedEdit.editedText}
            </Text>
          </View>

          <View className="flex-row flex-wrap items-center justify-end gap-1.5 pr-0.5">
            {originalLink}
            {laterEditLink}
            {repliesLink}
            <Text className="font-t3-medium text-xs tabular-nums text-neutral-600 dark:text-neutral-400">
              {props.timestampLabel}
            </Text>
            <View className="flex-row items-center gap-4">
              {props.onEdit ? (
                <EditMessageButton onPress={props.onEdit} tintColor={props.iconSubtleColor} />
              ) : null}
              {parsedEdit.editedText.trim().length > 0 ? (
                <CopyTextButton
                  accessibilityLabel="Copy edited message"
                  text={parsedEdit.editedText}
                  tintColor={props.iconSubtleColor}
                  buttonSize={28}
                  iconSize={13}
                />
              ) : null}
              <DeleteMessageButton onPress={props.onDelete} tintColor={props.iconSubtleColor} />
            </View>
          </View>
        </>
      ) : originalLink !== null || laterEditLink !== null || repliesLink !== null ? (
        <View className="flex-row flex-wrap items-center justify-end gap-1.5 pr-0.5">
          {originalLink}
          {laterEditLink}
          {repliesLink}
        </View>
      ) : null}
    </View>
  );
}

/** Collapsed right-side rocket chip for a CTA-launched "Ship it" message on mobile. */
function ShipItMessageChipRow(props: {
  readonly parsedShipIt: ParsedShipItMessage;
  readonly highlighted: boolean;
  readonly iconSubtleColor: ColorValue;
  readonly userBubbleMaxWidth: number;
  readonly timestampLabel: string;
  readonly replyCount: number;
  readonly onOpenReplies: () => void;
  readonly onDelete: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const repliesLink =
    props.replyCount > 0 ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${replyCountLabel(props.replyCount)} to this message. Show them.`}
        onPress={props.onOpenReplies}
        hitSlop={6}
        className="min-h-8 flex-row items-center gap-1 rounded-full px-2"
      >
        <Text className="font-t3-medium text-xs text-neutral-600 dark:text-neutral-400">
          {replyCountLabel(props.replyCount)}
        </Text>
      </Pressable>
    ) : null;
  return (
    <View className="items-end gap-1">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`${props.parsedShipIt.label}. ${expanded ? "Collapse" : "Expand"} prompt.`}
        hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
        onPress={() => setExpanded((current) => !current)}
        className="flex-row items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 active:opacity-75"
        style={
          props.highlighted && !expanded
            ? { borderWidth: 1.5, borderColor: "rgba(245, 158, 11, 0.85)" }
            : undefined
        }
      >
        <IconRocket size={13} color="#d97706" strokeWidth={2.2} />
        <Text className="font-t3-bold text-xs text-amber-800 dark:text-amber-200">
          {props.parsedShipIt.label}
        </Text>
      </Pressable>

      {expanded ? (
        <>
          <View
            className="rounded-2xl rounded-tr-sm bg-neutral-100 px-3.5 py-2.5 dark:bg-neutral-800"
            style={{ maxWidth: props.userBubbleMaxWidth }}
          >
            <Text selectable className="font-sans text-sm leading-snug text-foreground">
              {props.parsedShipIt.prompt}
            </Text>
          </View>
          <View className="flex-row flex-wrap items-center justify-end gap-1.5 pr-0.5">
            {repliesLink}
            <Text className="font-t3-medium text-xs tabular-nums text-neutral-600 dark:text-neutral-400">
              {props.timestampLabel}
            </Text>
            <View className="flex-row items-center gap-4">
              <CopyTextButton
                accessibilityLabel="Copy Ship it prompt"
                text={props.parsedShipIt.prompt}
                tintColor={props.iconSubtleColor}
                buttonSize={28}
                iconSize={13}
              />
              <DeleteMessageButton onPress={props.onDelete} tintColor={props.iconSubtleColor} />
            </View>
          </View>
        </>
      ) : (
        repliesLink
      )}
    </View>
  );
}

/** Native modal sheet for composing a follow-up edit on mobile. */
function EditMessageModal(props: {
  readonly target: { readonly messageId: MessageId; readonly originalText: string } | null;
  readonly onClose: () => void;
  readonly onSubmit: (input: {
    readonly messageId: MessageId;
    readonly originalText: string;
    readonly editedText: string;
  }) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const mutedColor = String(useThemeColor("--color-foreground-muted"));

  useEffect(() => {
    setDraft(props.target?.originalText ?? "");
    setSending(false);
  }, [props.target]);

  const trimmed = draft.trim();
  const canSend =
    props.target !== null &&
    !sending &&
    trimmed.length > 0 &&
    trimmed !== props.target.originalText.trim();

  const handleSend = async () => {
    if (!canSend || !props.target) return;
    setSending(true);
    try {
      const ok = await props.onSubmit({
        messageId: props.target.messageId,
        originalText: props.target.originalText,
        editedText: trimmed,
      });
      if (ok) props.onClose();
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal
      visible={props.target !== null}
      transparent
      animationType="fade"
      onRequestClose={() => {
        if (!sending) props.onClose();
      }}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        className="flex-1 justify-end bg-black/45"
      >
        <View className="gap-3 rounded-t-3xl bg-surface px-4 pb-8 pt-4">
          <View className="flex-row items-center justify-between">
            <Text className="font-t3-semibold text-base text-foreground">Edit message</Text>
            <Pressable
              accessibilityRole="button"
              disabled={sending}
              onPress={props.onClose}
              className="min-h-11 min-w-11 items-center justify-center px-2 active:opacity-60"
            >
              <Text className="font-t3-medium text-sm text-foreground-muted">Cancel</Text>
            </Pressable>
          </View>
          <Text className="font-sans text-xs text-foreground-muted">
            Sends a follow-up message linked to the original.
          </Text>
          <TextInput
            value={draft}
            onChangeText={setDraft}
            multiline
            autoFocus
            editable={!sending}
            placeholder="Update your message…"
            placeholderTextColor={mutedColor}
            className="max-h-48 min-h-24 rounded-2xl border border-border bg-screen px-3.5 py-2.5 font-sans text-sm text-foreground"
            textAlignVertical="top"
          />
          <Pressable
            accessibilityRole="button"
            disabled={!canSend}
            onPress={() => void handleSend()}
            className="min-h-11 items-center justify-center rounded-2xl bg-primary px-4 py-2.5 active:opacity-80"
            style={{ opacity: canSend ? 1 : 0.45 }}
          >
            <Text className="font-t3-semibold text-sm text-primary-foreground">
              {sending ? "Sending…" : "Send"}
            </Text>
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

/** The symbol each kind of message Solla wrote for the person carries on its chip. */
const AUTOMATIC_MESSAGE_SYMBOL: Record<AutomaticMessageKind, AppSymbolName> = {
  "agent-continue": "arrow.clockwise",
  resume: "arrow.clockwise",
  "artifact-request": "shippingbox",
  "artifact-revision": "shippingbox",
  "browser-tab-cleanup": "safari",
  "no-slop": "eye",
  "project-action": "play",
  "project-check": "exclamationmark.triangle",
  "project-storage-cleanup": "internaldrive",
  "scheduled-task": "bell.badge",
  "blocker-resolved": "checkmark.circle",
  "approval-answer": "checkmark.circle",
  "question-answer": "checkmark.circle",
  "sign-in-answer": "key",
  "tab-taken": "hand.raised",
  "tab-returned": "hand.raised.fill",
  "chat-ended": "checkmark.circle",
  "chat-waiting": "ellipsis.circle",
  "chat-blocked": "exclamationmark.triangle",
  "response-request-nudge": "text.bubble",
  "solla-tool-update": "wrench.and.screwdriver",
};

/**
 * A message Solla wrote on the person's side of the chat, folded to a chip so
 * it doesn't read as something they typed. A tap shows the full text.
 */
function AutomaticMessageChipRow(props: {
  readonly chip: AutomaticMessageChip;
  readonly text: string;
  readonly attachments: NonNullable<OrchestrationMessage["attachments"]>;
  readonly environmentId: EnvironmentId;
  readonly imageGallery: ThreadImageGalleryOpener;
  readonly userBubbleMaxWidth: number;
  readonly iconSubtleColor: ColorValue;
  readonly onDelete: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <View className="max-w-[85%] items-end gap-1.5">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityHint={expanded ? "Hides the full message" : "Shows the full message"}
        hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
        className="flex-row items-center gap-1.5 rounded-full border border-neutral-200 bg-neutral-100 px-3 py-1.5 active:opacity-70 dark:border-white/10 dark:bg-white/[0.06]"
        onPress={() => setExpanded((current) => !current)}
      >
        <Text className="shrink font-t3-medium text-xs text-foreground-muted" numberOfLines={1}>
          {props.chip.label}
        </Text>
        <SymbolView
          name={AUTOMATIC_MESSAGE_SYMBOL[props.chip.kind]}
          size={13}
          tintColor={props.iconSubtleColor}
          type="monochrome"
        />
      </Pressable>
      {props.attachments.some(
        (attachment) =>
          attachment.type === "audio" ||
          !props.imageGallery.unavailable.has(messageThreadImage(attachment).id),
      ) ? (
        <View className="w-full gap-1.5" style={{ maxWidth: props.userBubbleMaxWidth }}>
          {props.attachments.map((attachment) => {
            if (attachment.type === "audio") {
              return (
                <MessageVoiceNote
                  key={attachment.id}
                  environmentId={props.environmentId}
                  attachment={attachment}
                />
              );
            }
            return (
              <MessageAttachmentImage
                key={attachment.id}
                environmentId={props.environmentId}
                attachment={attachment}
                className="aspect-[1.3] w-full rounded-[14px] bg-neutral-200 dark:bg-neutral-800"
                imageGallery={props.imageGallery}
              />
            );
          })}
        </View>
      ) : null}
      {expanded ? (
        <>
          <View className="rounded-[20px] rounded-tr-[6px] bg-neutral-100 px-3.5 py-2.5 dark:bg-white/[0.06]">
            <Text selectable className="font-sans text-sm leading-snug text-foreground">
              {props.chip.kind === "solla-tool-update"
                ? stripSollaToolUpdateTags(props.text)
                : props.text}
            </Text>
          </View>
          <DeleteMessageButton onPress={props.onDelete} tintColor={props.iconSubtleColor} />
        </>
      ) : null}
    </View>
  );
}

/**
 * Collapsed right-side chip for newly added Solla host MCP tools delivered to
 * an active or resumed session. A tap shows the exact prompt sent to the agent.
 */
function SollaToolUpdateChipRow(props: {
  readonly label: string;
  readonly prompt: string;
  readonly iconSubtleColor: ColorValue;
}) {
  const [expanded, setExpanded] = useState(false);
  const body = stripSollaToolUpdateTags(props.prompt);
  return (
    <View className="mb-3 items-end">
      <View className="max-w-[85%] items-end gap-1.5">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityHint={
            expanded ? "Hides the tool update prompt" : "Shows the tool update prompt"
          }
          hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
          className="flex-row items-center gap-1.5 rounded-full border border-neutral-200 bg-neutral-100 px-3 py-1.5 active:opacity-70 dark:border-white/10 dark:bg-white/[0.06]"
          onPress={() => setExpanded((current) => !current)}
        >
          <Text className="shrink font-t3-medium text-xs text-foreground-muted" numberOfLines={1}>
            {props.label}
          </Text>
          <SymbolView
            name="wrench.and.screwdriver"
            size={13}
            tintColor={props.iconSubtleColor}
            type="monochrome"
          />
        </Pressable>
        {expanded ? (
          <View className="rounded-[20px] rounded-tr-[6px] bg-neutral-100 px-3.5 py-2.5 dark:bg-white/[0.06]">
            <Text selectable className="font-sans text-sm leading-snug text-foreground">
              {body}
            </Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}

function SenderThreadChip(props: {
  readonly environmentId: EnvironmentId;
  readonly senderThreadId: ThreadId;
  readonly title: string | undefined;
  readonly onOpen: (target: ScopedThreadRef) => void;
}) {
  const target = resolveSenderThreadRef(props.environmentId, props.senderThreadId);
  const reachable = useAtomValue(environmentPresentations.presentationsAtom).has(
    target.environmentId,
  );
  return (
    <Pressable
      accessibilityRole={reachable ? "link" : "text"}
      hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
      className="self-start rounded-full border border-sky-500/25 bg-sky-500/10 px-2.5 py-1"
      disabled={!reachable}
      onPress={() => props.onOpen(target)}
    >
      <Text className="font-t3-medium text-sm text-foreground">
        {props.title || "Another chat"}
      </Text>
    </Pressable>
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
  readonly iconSubtleColor: string | import("react-native").ColorValue;
  readonly skills: ThreadFeedProps["skills"];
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

function renderFeedEntry(
  info: { item: ThreadFeedEntry; index: number },
  props: Pick<ThreadFeedProps, "environmentId" | "threadId" | "skills"> & {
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
    readonly iconSubtleColor: string | import("react-native").ColorValue;
    readonly userBubbleColor: string | import("react-native").ColorValue;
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
  },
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

type FeedMessage = Extract<ThreadFeedEntry, { type: "message" }>["message"];

/** The replies an agent posted to one of the person's messages, readable in place. */
function MessageRepliesSheet(props: {
  readonly replies: ReadonlyArray<FeedMessage> | null;
  readonly markdownStyles: MarkdownStyleSets;
  readonly skills: ThreadFeedProps["skills"];
  readonly onLinkPress: (href: string) => void;
  readonly onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const styles = props.markdownStyles.assistant;
  const replies = props.replies ?? [];
  return (
    <Modal
      visible={props.replies !== null}
      transparent
      animationType="fade"
      onRequestClose={props.onClose}
    >
      <View className="flex-1 justify-end">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close replies"
          className="absolute inset-0 bg-black/40"
          onPress={props.onClose}
        />
        <View
          accessibilityViewIsModal
          className="max-h-[75%] rounded-t-3xl bg-sheet px-4 pt-3"
          style={{ paddingBottom: insets.bottom + 12 }}
        >
          <View className="mb-2 flex-row items-center justify-between">
            <Text className="font-t3-bold text-base text-foreground">
              {replyCountLabel(replies.length)}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={props.onClose}
              className="min-h-11 min-w-11 items-center justify-center px-2"
            >
              <Text className="font-t3-bold text-foreground">Done</Text>
            </Pressable>
          </View>
          <ScrollView className="shrink">
            {replies.map((reply) => (
              <View key={reply.id} className="mb-4">
                {hasNativeSelectableMarkdownText() ? (
                  <SelectableMarkdownText
                    markdown={reply.text}
                    skills={props.skills}
                    textStyle={styles.nativeTextStyle}
                    onLinkPress={props.onLinkPress}
                  />
                ) : (
                  <Markdown
                    options={{ gfm: true }}
                    renderers={styles.renderers}
                    styles={styles.styles}
                    theme={styles.theme}
                  >
                    {reply.text}
                  </Markdown>
                )}
                <Text className="mt-1 text-xs tabular-nums text-foreground-muted">
                  {formatMessageTime(reply.createdAt)}
                </Text>
              </View>
            ))}
          </ScrollView>
        </View>
      </View>
    </Modal>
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

function ThreadFeedPlaceholder(props: {
  readonly bottomInset: number;
  readonly detail: string;
  readonly horizontalPadding: number;
  readonly title: string;
  readonly topInset: number;
}) {
  return (
    <View
      style={{
        flex: 1,
        flexGrow: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingTop: props.topInset,
        paddingBottom: props.bottomInset,
        paddingHorizontal: props.horizontalPadding + 24,
      }}
    >
      <View className="max-w-[320px] items-center gap-2">
        <Text className="text-center font-t3-bold text-lg text-foreground">{props.title}</Text>
        <Text className="text-center text-sm leading-normal text-foreground-secondary">
          {props.detail}
        </Text>
      </View>
    </View>
  );
}

export const ThreadFeed = memo(function ThreadFeed(props: ThreadFeedProps) {
  const navigation = useNavigation();
  const copyFeedbackTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const foldSettleFrameRef = useRef<number | null>(null);
  const foldSettleSecondFrameRef = useRef<number | null>(null);
  const disclosureAnchorKeyRef = useRef<string | null>(null);
  const headerMaterialVisibleRef = useRef(false);
  const previousLatestTurnRef = useRef(props.latestTurn);
  const { width: windowWidth } = useWindowDimensions();
  const { appearance } = useAppearancePreferences();
  const [viewportWidth, setViewportWidth] = useState(() =>
    props.layoutVariant === "split" ? 0 : windowWidth,
  );
  const [viewportHeight, setViewportHeight] = useState(0);
  const [disclosureToggleSettling, setDisclosureToggleSettling] = useState(false);
  const [interactionState, setInteractionState] = useState<{
    readonly copiedRowId: string | null;
    readonly expandedWorkGroups: Record<string, boolean>;
    readonly expandedWorkRows: Record<string, boolean>;
    readonly expandedTurnIds: ReadonlySet<TurnId>;
  }>({
    copiedRowId: null,
    expandedWorkGroups: {},
    expandedWorkRows: {},
    expandedTurnIds: new Set(),
  });
  const { copiedRowId, expandedWorkGroups, expandedWorkRows, expandedTurnIds } = interactionState;
  const [openGallery, setOpenGallery] = useState<ThreadImageGallery | null>(null);
  // Images found to be gone or undecodable: rows hide them and are sized
  // without them, and the gallery leaves them out.
  const [unavailableImages, setUnavailableImages] = useState<ReadonlySet<string>>(() => new Set());
  const markImageUnavailable = useCallback(
    (imageId: string) =>
      setUnavailableImages((previous) =>
        previous.has(imageId) ? previous : new Set(previous).add(imageId),
      ),
    [],
  );
  const horizontalPadding = props.layoutVariant === "split" ? 20 : 16;
  const contentHorizontalPadding = deriveCenteredContentHorizontalPadding({
    viewportWidth,
    maxContentWidth: props.contentMaxWidth ?? null,
    minimumPadding: horizontalPadding,
  });
  const contentWidth = Math.max(0, viewportWidth - contentHorizontalPadding * 2);
  const userBubbleMaxWidth = contentWidth * 0.85;
  const reviewCommentBubbleWidth = Math.min(Math.max(280, contentWidth * 0.85), contentWidth);
  const insets = useSafeAreaInsets();
  const topContentInset = props.contentTopInset ?? insets.top + 44;
  const bottomContentInset = props.contentBottomInset ?? 18;
  const usesNativeAutomaticInsets =
    props.usesAutomaticContentInsets === true && Platform.OS === "ios";
  // With automatic insets the header inset lives in UIKit's adjustedContentInset,
  // which LegendList's JS anchoring math cannot see — it measures the anchored
  // end space from the scroll view's frame top. Fold the header height back into
  // the anchor offset or a just-sent message anchors underneath the header and
  // the oversized end space keeps maintainScrollAtEnd snapping away from earlier
  // messages. Read the context directly (useHeaderHeight throws outside a
  // header-providing screen) and fall back to the standard iOS bar height.
  const navigationHeaderHeight = useContext(HeaderHeightContext);
  const anchorTopInset = usesNativeAutomaticInsets
    ? navigationHeaderHeight || insets.top + 44
    : topContentInset;

  const iconSubtleColor = useThemeColor("--color-icon-subtle");
  const userBubbleColor = useThemeColor("--color-user-bubble");
  const openThreadUrl = useThreadUrlOpener(props.environmentId, props.threadId);
  const {
    openFile: openFileFromHost,
    failure: openFileFailure,
    dismissFailure: dismissOpenFileFailure,
  } = useThreadFileOpener(props.environmentId, props.threadId);
  const inspectExecutable = useAtomCommand(shellEnvironment.inspectExecutable, {
    reportFailure: false,
  });
  const [executable, setExecutable] = useState<Exclude<
    ExecutableInspection,
    { kind: "ordinary" }
  > | null>(null);
  const [fileInspectionFailure, setFileInspectionFailure] = useState<string | null>(null);
  const openChatTarget = useCallback(
    (target: ScopedThreadRef) => {
      const resolved = resolveChatNavigation({
        targetRef: target,
        getThread: readThreadShell,
      });
      navigation.dispatch(
        CommonActions.navigate("Thread", {
          environmentId: String(resolved.owningRef.environmentId),
          threadId: resolved.owningRef.threadId,
          sideChatId: resolved.sideChat ? resolved.sideChat.threadId : undefined,
        }),
      );
    },
    [navigation],
  );
  const onMarkdownLinkPress = useCallback(
    (href: string) => {
      const reference = parseComposerReferenceHref(href);
      if (reference) {
        if (reference.kind === "chat") {
          void Haptics.selectionAsync();
          openChatTarget({
            environmentId: (reference.environmentId ?? props.environmentId) as EnvironmentId,
            threadId: reference.id as ThreadId,
          });
        } else if (
          reference.threadId &&
          (reference.kind === "artifact" || reference.kind === "tab")
        ) {
          const environmentId = reference.environmentId ?? props.environmentId;
          void Haptics.selectionAsync();
          if (reference.kind === "artifact") {
            navigation.navigate("ThreadArtifact", {
              environmentId,
              threadId: reference.threadId,
              artifactId: reference.id,
            });
          } else {
            navigation.navigate("ThreadBrowser", {
              environmentId,
              threadId: reference.threadId,
              tabId: reference.id,
            });
          }
        }
        return;
      }

      const presentation = resolveMarkdownLinkPresentation(href);
      if (presentation.kind === "file") {
        const relativePath = resolveWorkspaceRelativeFilePath(
          props.workspaceRoot,
          presentation.path,
        );
        void Haptics.selectionAsync();
        const hostPath =
          relativePath && props.workspaceRoot
            ? `${props.workspaceRoot.replace(/[\\/]+$/u, "")}/${relativePath}`
            : presentation.path;
        void (async () => {
          setFileInspectionFailure(null);
          const result = await inspectExecutable({
            environmentId: props.environmentId,
            input: { path: hostPath },
          });
          if (result._tag === "Failure") {
            if (isAtomCommandInterrupted(result)) return;
            const olderHost = isExecutableInspectionUnavailable(squashAtomCommandFailure(result));
            if (!olderHost || hasExecutableFileName(hostPath)) {
              setFileInspectionFailure(
                olderHost
                  ? "Update the host to open this executable."
                  : "Unable to check file type on the host.",
              );
              return;
            }
          }
          if (result._tag === "Success" && result.value.kind !== "ordinary") {
            setExecutable(result.value);
          } else if (relativePath) {
            navigation.navigate("ThreadFile", {
              environmentId: String(props.environmentId),
              threadId: String(props.threadId),
              path: relativePath.split("/").filter((segment) => segment.length > 0),
              ...(presentation.line ? { line: String(presentation.line) } : {}),
            });
          } else {
            openFileFromHost(presentation.path);
          }
        })();
        return;
      }

      if (presentation.href) {
        openThreadUrl(presentation.href);
      }
    },
    [
      props.environmentId,
      props.threadId,
      props.workspaceRoot,
      navigation,
      inspectExecutable,
      openChatTarget,
      openFileFromHost,
      openThreadUrl,
    ],
  );
  const markdownStyles = useMarkdownStyles(onMarkdownLinkPress);
  const reviewCommentColors = useReviewCommentColors();
  // Rebuilt only when a reply arrives: replies are posted whole and never
  // stream, so streamed text elsewhere keeps the same map and the rows still.
  const feedMessages = props.feed.flatMap((entry) =>
    entry.type === "message" ? [entry.message] : [],
  );
  const replySignature = repliesSignature(feedMessages);
  const [repliesCache, setRepliesCache] = useState<{
    readonly signature: string;
    readonly byTarget: ReadonlyMap<string, ReadonlyArray<FeedMessage>>;
  }>(() => ({
    signature: replySignature,
    byTarget: repliesByMessageId(feedMessages),
  }));
  let repliesByTarget = repliesCache.byTarget;
  if (repliesCache.signature !== replySignature) {
    const next = { signature: replySignature, byTarget: repliesByMessageId(feedMessages) };
    setRepliesCache(next);
    repliesByTarget = next.byTarget;
  }
  const editsSig = editedMessagesSignature(feedMessages);
  const [editsCache, setEditsCache] = useState<{
    readonly signature: string;
    readonly byOriginal: ReadonlyMap<string, ReadonlyArray<FeedMessage>>;
  }>(() => ({
    signature: editsSig,
    byOriginal: buildEditedMessageLinks(feedMessages).editsByOriginalId,
  }));
  let editsByOriginalId = editsCache.byOriginal;
  if (editsCache.signature !== editsSig) {
    const next = {
      signature: editsSig,
      byOriginal: buildEditedMessageLinks(feedMessages).editsByOriginalId,
    };
    setEditsCache(next);
    editsByOriginalId = next.byOriginal;
  }
  const [originalVersionForEditId, setOriginalVersionForEditId] = useState<MessageId | null>(null);
  const onToggleOriginalVersion = useCallback((editId: MessageId) => {
    setOriginalVersionForEditId((current) => (current === editId ? null : editId));
  }, []);
  const [openRepliesFor, setOpenRepliesFor] = useState<string | null>(null);
  const [editingMessage, setEditingMessage] = useState<{
    readonly messageId: MessageId;
    readonly originalText: string;
  } | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<MessageId | null>(null);
  const highlightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (highlightTimeoutRef.current !== null) {
        clearTimeout(highlightTimeoutRef.current);
      }
    };
  }, []);
  // LegendList does not invalidate visible rows when only the renderItem closure changes.
  // Keep row-local interaction props in extraData so disclosures and copy feedback repaint.
  const listAppearanceData = useMemo(
    () => ({
      navigation,
      repliesByTarget,
      editsByOriginalId,
      originalVersionForEditId,
      highlightedMessageId,
      copiedRowId,
      expandedWorkRows,
      iconSubtleColor,
      markdownStyles,
      reviewCommentColors,
      unavailableImages,
      userBubbleColor,
      viewportWidth,
    }),
    [
      repliesByTarget,
      editsByOriginalId,
      originalVersionForEditId,
      highlightedMessageId,
      copiedRowId,
      expandedWorkRows,
      iconSubtleColor,
      markdownStyles,
      reviewCommentColors,
      unavailableImages,
      userBubbleColor,
      viewportWidth,
    ],
  );
  const reportHeaderMaterialVisibility = useCallback(
    (visible: boolean) => {
      if (headerMaterialVisibleRef.current === visible) {
        return;
      }
      headerMaterialVisibleRef.current = visible;
      props.onHeaderMaterialVisibilityChange?.(visible);
    },
    [props.onHeaderMaterialVisibilityChange],
  );
  const followingListEnd = useSharedValue(true);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      // anchorTopInset, not topContentInset: under automatic insets the list
      // rests at contentOffset.y = -headerHeight (the inset lives only in
      // UIKit's adjustedContentInset, so topContentInset is 0 here). Add the
      // header height back or the material toggles a full header too late.
      reportHeaderMaterialVisibility(event.nativeEvent.contentOffset.y + anchorTopInset > 6);
      const { contentOffset } = event.nativeEvent;
      if (
        props.hasOlderHistory === true &&
        props.olderHistoryLoading !== true &&
        contentOffset.y + anchorTopInset <= 600
      ) {
        props.onLoadOlderHistory?.();
      }
    },
    [
      reportHeaderMaterialVisibility,
      anchorTopInset,
      props.hasOlderHistory,
      props.olderHistoryLoading,
      props.onLoadOlderHistory,
    ],
  );

  // Animate live output at the end. When reading history, the row position
  // and its compensating scroll offset must change in the same frame.
  const feedItemLayoutTransition = useMemo(() => {
    return (values: LayoutAnimationsValues) => {
      "worklet";
      const duration = followingListEnd.value ? FEED_ITEM_LAYOUT_DURATION_MS : 0;
      return {
        initialValues: {
          originX: values.currentOriginX,
          originY: values.currentOriginY,
          width: values.currentWidth,
          height: values.currentHeight,
        },
        animations: {
          originX: withTiming(values.targetOriginX, { duration }),
          originY: withTiming(values.targetOriginY, { duration }),
          width: withTiming(values.targetWidth, { duration }),
          height: withTiming(values.targetHeight, { duration }),
        },
      };
    };
  }, [followingListEnd]);
  const handleViewportLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    setViewportWidth((current) => (Math.abs(current - nextWidth) > 1 ? nextWidth : current));
    setViewportHeight((current) => (Math.abs(current - nextHeight) > 1 ? nextHeight : current));
  }, []);

  useEffect(() => {
    reportHeaderMaterialVisibility(false);
  }, [props.threadId, reportHeaderMaterialVisibility]);

  const feedThreadKey = scopedThreadKey(props.environmentId, props.threadId);
  const feedThreadKeyRef = useRef(feedThreadKey);
  const lastResetFeedThreadKeyRef = useRef(feedThreadKey);
  useLayoutEffect(() => {
    feedThreadKeyRef.current = feedThreadKey;
  });
  const onInitialSettleRef = useLatestRef(props.onInitialSettle);
  const canSettleInitialLoad =
    props.contentPresentation.kind === "ready" && (props.canSettleInitialLoad ?? true);
  const contentReadyRef = useLatestRef(canSettleInitialLoad);
  const isWorkingRef = useLatestRef(
    props.activeWorkStartedAt !== null || props.backgroundWork !== null,
  );
  const initialSettledRef = useRef(false);
  const initialListLoadedRef = useRef(false);
  const initialSettleTimersRef = useRef<{
    quiet: ReturnType<typeof setTimeout> | null;
    softCap: ReturnType<typeof setTimeout> | null;
    emptyFrame: number | null;
  }>({ quiet: null, softCap: null, emptyFrame: null });

  const clearInitialSettleTimers = useCallback(() => {
    const timers = initialSettleTimersRef.current;
    if (timers.quiet !== null) {
      clearTimeout(timers.quiet);
      timers.quiet = null;
    }
    if (timers.softCap !== null) {
      clearTimeout(timers.softCap);
      timers.softCap = null;
    }
    if (timers.emptyFrame !== null) {
      cancelAnimationFrame(timers.emptyFrame);
      timers.emptyFrame = null;
    }
  }, []);

  const finishInitialSettle = useCallback(() => {
    if (initialSettledRef.current || !contentReadyRef.current) return;
    initialSettledRef.current = true;
    clearInitialSettleTimers();
    onInitialSettleRef.current?.(feedThreadKeyRef.current);
  }, [clearInitialSettleTimers]);

  const recordInitialSettleActivity = useCallback(() => {
    if (initialSettledRef.current || !contentReadyRef.current) return;
    const timers = initialSettleTimersRef.current;
    if (timers.emptyFrame !== null) {
      cancelAnimationFrame(timers.emptyFrame);
      timers.emptyFrame = null;
    }
    if (timers.quiet !== null) {
      clearTimeout(timers.quiet);
    }
    timers.quiet = setTimeout(finishInitialSettle, CHAT_LOAD_SETTLE_QUIET_MS);
    if (isWorkingRef.current && timers.softCap === null) {
      timers.softCap = setTimeout(finishInitialSettle, CHAT_LOAD_SETTLE_SOFT_CAP_MS);
    }
  }, [finishInitialSettle]);

  const handleInitialListLoad = useCallback(() => {
    initialListLoadedRef.current = true;
    recordInitialSettleActivity();
  }, [recordInitialSettleActivity]);

  const handleInitialListItemSizeChanged = useCallback(() => {
    initialListLoadedRef.current = true;
    recordInitialSettleActivity();
  }, [recordInitialSettleActivity]);

  useEffect(() => {
    if (lastResetFeedThreadKeyRef.current !== feedThreadKey) {
      lastResetFeedThreadKeyRef.current = feedThreadKey;
      initialSettledRef.current = false;
      initialListLoadedRef.current = false;
      clearInitialSettleTimers();
    }
    return () => {
      clearInitialSettleTimers();
    };
  }, [clearInitialSettleTimers, feedThreadKey]);

  const expandedWorkGroupIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [groupId, expanded] of Object.entries(expandedWorkGroups)) {
      if (expanded) {
        ids.add(groupId);
      }
    }
    return ids;
  }, [expandedWorkGroups]);
  const presentedFeed = useMemo(
    () =>
      deriveThreadFeedPresentation(
        props.feed,
        props.latestTurn,
        expandedTurnIds,
        expandedWorkGroupIds,
        props.activeWorkStartedAt,
        props.backgroundWork,
      ),
    [
      expandedTurnIds,
      expandedWorkGroupIds,
      props.activeWorkStartedAt,
      props.backgroundWork,
      props.feed,
      props.latestTurn,
    ],
  );

  const presentedFeedRef = useLatestRef(presentedFeed);

  // The empty↔filled key below remounts the list, which resets its imperative
  // content-inset override — and useKeyboardChatComposerInset (mounted above
  // the remount boundary) deduplicates by height, so it never re-reports the
  // composer inset to the fresh instance. Without this, the remounted list's
  // initial scroll-to-end computes with a zero end inset and rests one
  // composer-height short of the end. Layout effect: it must land before the
  // list's first positioning tick or the one-shot initial scroll misses it.
  const listMountKey = `${feedThreadKey}:${props.feed.length === 0 ? "empty" : "filled"}`;
  const feedAvailable = props.contentPresentation.kind !== "unavailable";
  useEffect(() => {
    const list = feedAvailable ? props.listRef.current : null;
    if (!list) return;
    const state = list.getState();
    followingListEnd.value = state.isAtEnd;
    return state.listen("isAtEnd", (atEnd) => {
      followingListEnd.value = atEnd;
    });
  }, [feedAvailable, followingListEnd, listMountKey, props.listRef]);
  useEffect(() => {
    if (!canSettleInitialLoad) {
      clearInitialSettleTimers();
      return;
    }
    if (initialSettledRef.current) {
      return;
    }
    if (presentedFeed.length === 0) {
      const timers = initialSettleTimersRef.current;
      if (timers.emptyFrame !== null) {
        cancelAnimationFrame(timers.emptyFrame);
      }
      timers.emptyFrame = requestAnimationFrame(() => {
        timers.emptyFrame = null;
        if (contentReadyRef.current && presentedFeedRef.current.length === 0) {
          finishInitialSettle();
        }
      });
      return;
    }
    if (initialListLoadedRef.current || viewportHeight > 0) {
      recordInitialSettleActivity();
    }
  }, [
    canSettleInitialLoad,
    clearInitialSettleTimers,
    feedThreadKey,
    finishInitialSettle,
    presentedFeed.length,
    recordInitialSettleActivity,
    viewportHeight,
  ]);
  useLayoutEffect(() => {
    const bottom = props.contentInsetEndAdjustment.value;
    if (bottom > 0) {
      props.listRef.current?.reportContentInset({ bottom });
    }
  }, [listMountKey, props.contentInsetEndAdjustment, props.listRef]);

  const anchoredEndSpace = useMemo(
    () =>
      resolveChatListAnchoredEndSpace(
        presentedFeed,
        props.anchorMessageId,
        (entry) => (entry.type === "message" ? entry.id : null),
        { anchorOffset: anchorTopInset + CHAT_LIST_ANCHOR_OFFSET },
      ),
    [presentedFeed, props.anchorMessageId, anchorTopInset],
  );
  const terminalAssistantMessageIds = useMemo(() => {
    const terminalIdsByTurn = new Map<TurnId, string>();
    for (const entry of props.feed) {
      if (entry.type === "message" && entry.message.role === "assistant" && entry.message.turnId) {
        terminalIdsByTurn.set(entry.message.turnId, entry.message.id);
      }
    }
    return new Set(terminalIdsByTurn.values());
  }, [props.feed]);
  const unsettledTurnId =
    props.latestTurn &&
    (props.latestTurn.completedAt === null || props.latestTurn.state === "running")
      ? props.latestTurn.turnId
      : null;

  // Pressing Stop leaves that turn expanded; a turn the person's own message
  // cut short is kept open by `deriveThreadFeedPresentation` instead.
  useEffect(() => {
    const previous = previousLatestTurnRef.current;
    previousLatestTurnRef.current = props.latestTurn;
    if (
      previous?.state === "running" &&
      props.latestTurn?.turnId === previous.turnId &&
      props.latestTurn.state === "interrupted"
    ) {
      const turnId = props.latestTurn.turnId;
      setInteractionState((current) => ({
        ...current,
        expandedTurnIds: new Set(current.expandedTurnIds).add(turnId),
      }));
    }
  }, [props.latestTurn]);

  useEffect(() => {
    return () => {
      if (copyFeedbackTimeoutRef.current) {
        clearTimeout(copyFeedbackTimeoutRef.current);
      }
      if (foldSettleFrameRef.current !== null) {
        cancelAnimationFrame(foldSettleFrameRef.current);
      }
      if (foldSettleSecondFrameRef.current !== null) {
        cancelAnimationFrame(foldSettleSecondFrameRef.current);
      }
    };
  }, []);

  const suspendEndScrollMaintenanceForDisclosure = useCallback((anchorKey: string | null) => {
    disclosureAnchorKeyRef.current = anchorKey;
    setDisclosureToggleSettling(true);
    if (foldSettleFrameRef.current !== null) {
      cancelAnimationFrame(foldSettleFrameRef.current);
    }
    if (foldSettleSecondFrameRef.current !== null) {
      cancelAnimationFrame(foldSettleSecondFrameRef.current);
    }
    foldSettleFrameRef.current = requestAnimationFrame(() => {
      foldSettleSecondFrameRef.current = requestAnimationFrame(() => {
        disclosureAnchorKeyRef.current = null;
        setDisclosureToggleSettling(false);
        foldSettleFrameRef.current = null;
        foldSettleSecondFrameRef.current = null;
      });
    });
  }, []);

  const shouldRestoreVisibleContentPosition = useCallback((entry: ThreadFeedEntry) => {
    const disclosureAnchorKey = disclosureAnchorKeyRef.current;
    return disclosureAnchorKey === null || entry.id === disclosureAnchorKey;
  }, []);

  const maintainVisibleContentPosition = useMemo(
    () => ({
      data: true,
      size: true,
      preferRestorePosition: (entry: ThreadFeedEntry) => entry.type === "message",
      shouldRestorePosition: shouldRestoreVisibleContentPosition,
    }),
    [shouldRestoreVisibleContentPosition],
  );

  const onCopyWorkRow = useCallback((rowId: string, value: string) => {
    copyTextWithHaptic(value, {
      target: "thread-work-row",
      feedback: "selection",
    });
    setInteractionState((current) => ({ ...current, copiedRowId: rowId }));
    if (copyFeedbackTimeoutRef.current) {
      clearTimeout(copyFeedbackTimeoutRef.current);
    }
    copyFeedbackTimeoutRef.current = setTimeout(() => {
      setInteractionState((current) =>
        current.copiedRowId === rowId ? { ...current, copiedRowId: null } : current,
      );
      copyFeedbackTimeoutRef.current = null;
    }, 1200);
  }, []);

  const onToggleWorkGroup = useCallback(
    (groupId: string) => {
      suspendEndScrollMaintenanceForDisclosure(`work-toggle:${groupId}`);
      setInteractionState((current) => ({
        ...current,
        expandedWorkGroups: {
          ...current.expandedWorkGroups,
          [groupId]: !(current.expandedWorkGroups[groupId] ?? false),
        },
      }));
    },
    [suspendEndScrollMaintenanceForDisclosure],
  );

  const onToggleWorkRow = useCallback(
    (rowId: string) => {
      suspendEndScrollMaintenanceForDisclosure(rowId);
      setInteractionState((current) => ({
        ...current,
        expandedWorkRows: {
          ...current.expandedWorkRows,
          [rowId]: !(current.expandedWorkRows[rowId] ?? false),
        },
      }));
    },
    [suspendEndScrollMaintenanceForDisclosure],
  );

  const onToggleTurnFold = useCallback(
    (turnIds: readonly TurnId[]) => {
      // The row is keyed by its first turn.
      suspendEndScrollMaintenanceForDisclosure(`turn-fold:${turnIds[0]}`);
      setInteractionState((current) => {
        const next = new Set(current.expandedTurnIds);
        const allOpen = turnIds.every((turnId) => next.has(turnId));
        for (const turnId of turnIds) {
          if (allOpen) next.delete(turnId);
          else next.add(turnId);
        }
        return { ...current, expandedTurnIds: next };
      });
    },
    [suspendEndScrollMaintenanceForDisclosure],
  );

  // Read when an image is opened rather than on every streamed row, so the
  // gallery costs nothing until someone taps an image.
  const feedRef = useRef(props.feed);
  useLayoutEffect(() => {
    feedRef.current = props.feed;
  }, [props.feed]);
  const imageGallery = useMemo<ThreadImageGalleryOpener>(
    () => ({
      galleryFor: (pressed) =>
        threadImageGallery(
          collectThreadFeedImages(feedRef.current, props.threadId),
          pressed,
          unavailableImages,
        ),
      open: setOpenGallery,
      unavailable: unavailableImages,
      markUnavailable: markImageUnavailable,
    }),
    [markImageUnavailable, props.threadId, unavailableImages],
  );

  // Rows whose height is known before they ever render. Without this, every
  // row above the viewport is assumed to be estimatedItemSize tall, and
  // scrolling up through unmeasured content corrects each row's height as it
  // mounts — the feed visibly jumps. Fixed sizes make the small chrome rows
  // exact; message rows stay undefined and use LegendList's per-type running
  // average once one of their type has been measured. Text-driven heights
  // follow the configurable base font size via scaledTypographyLineHeight.
  const workingRowHeight =
    WORKING_ROW_VERTICAL_EXTRAS +
    scaledTypographyLineHeight(MOBILE_TYPOGRAPHY.label, appearance.baseFontSize);
  const getFixedItemSize = useCallback(
    (entry: ThreadFeedEntry) => {
      switch (entry.type) {
        case "turn-fold":
          return TURN_FOLD_HEIGHT;
        case "work-toggle":
          return (
            WORK_GROUP_TOGGLE_HEIGHT +
            (!entry.expanded && entry.images.some((image) => !unavailableImages.has(image.id))
              ? WORK_LOG_IMAGE_ROW_HEIGHT
              : 0)
          );
        case "working":
          return workingRowHeight;
        case "activity-group":
          // Expanded rows append a variable detail block — fall back to
          // measurement for those groups.
          return entry.activities.some((activity) => expandedWorkRows[activity.id])
            ? undefined
            : collapsedWorkLogHeight(entry.activities, appearance.baseFontSize, unavailableImages);
        default:
          return undefined;
      }
    },
    [expandedWorkRows, workingRowHeight, appearance.baseFontSize, unavailableImages],
  );

  const eraseMessage = useAtomCommand(threadEnvironment.eraseMessage, { reportFailure: false });
  const onDeleteMessage = useCallback(
    (messageId: MessageId) => {
      showConfirmDialog({
        title: "Delete this message for good?",
        message:
          "Stops the chat if it is working, removes the message from Solla's history, and blanks it out of the Claude and Codex transcripts on this computer. Your next message restarts the session and invalidates the provider's prompt cache from that point onward. Solla can't recall or clear anything already sent to or cached on the provider's servers — if it held a password, change that password.",
        confirmText: "Delete",
        destructive: true,
        onConfirm: () => {
          void eraseMessage({
            environmentId: props.environmentId,
            input: { threadId: props.threadId, messageId },
          }).then((result) => {
            if (result._tag === "Success") return;
            const cause = squashAtomCommandFailure(result);
            showConfirmDialog({
              title: "Couldn't delete the message",
              message: cause instanceof Error ? cause.message : "Try again.",
              confirmText: "OK",
              onConfirm: () => undefined,
            });
          });
        },
      });
    },
    [eraseMessage, props.environmentId, props.threadId],
  );

  const onScrollToMessage = useCallback(
    (targetMessageId: MessageId) => {
      const index = presentedFeedRef.current.findIndex(
        (entry) => entry.type === "message" && entry.message.id === targetMessageId,
      );
      if (index < 0) return;
      void Haptics.selectionAsync();
      props.listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.35 });
      setHighlightedMessageId(targetMessageId);
      if (highlightTimeoutRef.current !== null) {
        clearTimeout(highlightTimeoutRef.current);
      }
      highlightTimeoutRef.current = setTimeout(() => {
        setHighlightedMessageId((current) => (current === targetMessageId ? null : current));
        highlightTimeoutRef.current = null;
      }, 1_600);
    },
    [props.listRef],
  );

  const renderItem = useCallback(
    (info: { item: ThreadFeedEntry; index: number }) =>
      renderFeedEntry(info, {
        environmentId: props.environmentId,
        threadId: props.threadId,
        copiedRowId,
        expandedWorkRows,
        terminalAssistantMessageIds,
        unsettledTurnId,
        onCopyWorkRow,
        onToggleWorkGroup,
        onToggleWorkRow,
        onToggleTurnFold,
        imageGallery,
        onMarkdownLinkPress,
        onOpenSenderThread: openChatTarget,
        iconSubtleColor,
        userBubbleColor,
        markdownStyles,
        reviewCommentColors,
        reviewCommentBubbleWidth,
        userBubbleMaxWidth,
        skills: props.skills,
        repliesByMessageId: repliesByTarget,
        onOpenReplies: setOpenRepliesFor,
        editsByOriginalId,
        originalVersionForEditId,
        onToggleOriginalVersion,
        highlightedMessageId,
        onScrollToMessage,
        ...(props.onEditMessage ? { onStartEditMessage: setEditingMessage } : {}),
        onReplyToMessage: props.onReplyToMessage,
        onDeleteMessage,
      }),
    [
      repliesByTarget,
      editsByOriginalId,
      originalVersionForEditId,
      onToggleOriginalVersion,
      highlightedMessageId,
      onScrollToMessage,
      props.onEditMessage,
      props.onReplyToMessage,
      onDeleteMessage,
      copiedRowId,
      expandedWorkRows,
      terminalAssistantMessageIds,
      unsettledTurnId,
      iconSubtleColor,
      userBubbleColor,
      markdownStyles,
      reviewCommentColors,
      reviewCommentBubbleWidth,
      userBubbleMaxWidth,
      onCopyWorkRow,
      onMarkdownLinkPress,
      imageGallery,
      onToggleTurnFold,
      onToggleWorkGroup,
      onToggleWorkRow,
      props.environmentId,
      props.threadId,
      props.skills,
    ],
  );

  if (props.contentPresentation.kind === "unavailable") {
    return (
      <ThreadFeedPlaceholder
        title={props.contentPresentation.title}
        detail={props.contentPresentation.detail}
        topInset={topContentInset}
        bottomInset={bottomContentInset}
        horizontalPadding={horizontalPadding}
      />
    );
  }

  return (
    <>
      <View className="flex-1" onLayout={handleViewportLayout}>
        {openFileFailure !== null || fileInspectionFailure !== null ? (
          <Pressable
            accessibilityRole="alert"
            accessibilityLabel="Dismiss file error notice"
            onPress={() => {
              setFileInspectionFailure(null);
              dismissOpenFileFailure();
            }}
            style={{
              position: "absolute",
              top: topContentInset + 8,
              left: horizontalPadding,
              right: horizontalPadding,
              zIndex: 10,
            }}
          >
            <ErrorBanner message={fileInspectionFailure ?? openFileFailure ?? ""} />
          </Pressable>
        ) : null}
        <View className="flex-1">
          <KeyboardAwareLegendList
            ref={props.listRef}
            // The empty↔filled key remounts the list when messages first
            // arrive. LegendList's maintainScrollAtEnd calls scrollToEnd(),
            // which is blind to UIKit's adjustedContentInset — inserting into
            // an already-attached list under a transparent header can pin
            // short content at offset 0 (one header-height too high). A fresh
            // mount positions during attach, where UIKit applies the inset.
            key={listMountKey}
            style={{ flex: 1 }}
            // RN 0.81+ drops touches inside the contentInset area
            // (facebook/react-native#54123); the anchored end space after a send
            // is pure inset, so without this the blank region can't be scrolled.
            applyWorkaroundForContentInsetHitTestBug
            contentInsetAdjustmentBehavior={usesNativeAutomaticInsets ? "automatic" : "never"}
            automaticallyAdjustsScrollIndicatorInsets={usesNativeAutomaticInsets}
            {...(usesNativeAutomaticInsets
              ? {
                  // Do NOT pass a manual `contentInset` here. Like the Home
                  // ScrollView, we rely purely on `contentInsetAdjustmentBehavior:
                  // "automatic"` so UIKit derives the top inset from the transparent
                  // header. A manual contentInset (which LegendList consumes into its
                  // own layout math) collapses the scroll view's adjustedContentInset
                  // top to 0, leaving the iOS 26/27 scroll-edge effect no region to
                  // render into — which is why the header blur was missing on threads.
                  scrollIndicatorInsets: { top: 0, left: 0, right: 0, bottom: 0 },
                }
              : { scrollIndicatorInsets: { top: topContentInset, bottom: 0 } })}
            {...(anchoredEndSpace ? { anchoredEndSpace } : {})}
            itemLayoutAnimation={feedItemLayoutTransition}
            // Patched LegendList prop (patches/@legendapp__list@3.2.0.patch):
            // lets its scroll math clamp programmatic scrolls to -headerInset
            // instead of 0, so initialScrollAtEnd/maintainScrollAtEnd on short
            // content rest below the transparent header rather than at frame top.
            contentInsetStartAdjustment={usesNativeAutomaticInsets ? anchorTopInset : 0}
            contentInsetEndAdjustment={props.contentInsetEndAdjustment}
            // UIKit's automatic behavior adds the safe-area bottom on top of the
            // raw contentInset the keyboard integration writes. The detail screen
            // under-reports the composer inset by this amount (see
            // ThreadDetailScreen); this tells LegendList's scroll math about the
            // extra so programmatic end scrolls land at the true resting offset.
            contentInsetEndStaticAdjustment={usesNativeAutomaticInsets ? insets.bottom : 0}
            // The keyboard integration's offset math (end pinning, max scroll)
            // must add the same UIKit-added extra, or its keyboard-open end
            // targets land one safe-area short of the true resting offset.
            adjustedInsetCompensation={usesNativeAutomaticInsets ? insets.bottom : 0}
            freeze={props.freeze}
            // Animated: on send, the optimistic message's dataChange fires
            // maintainScrollAtEnd before any render-cycle suppression could
            // engage — an instant snap there teleports the feed to the anchor
            // instead of scrolling to it. Keeping it enabled (animated) during
            // anchor scrolls also lets it correct a scroll that landed on a
            // stale end target once the anchor row finishes measuring.
            maintainScrollAtEnd={
              disclosureToggleSettling
                ? false
                : {
                    animated: true,
                    on: {
                      dataChange: true,
                      itemLayout: true,
                      layout: true,
                    },
                  }
            }
            maintainVisibleContentPosition={maintainVisibleContentPosition}
            maintainScrollAtEndThreshold={0}
            data={presentedFeed}
            extraData={listAppearanceData}
            renderItem={renderItem}
            keyExtractor={(entry) => entry.id}
            getItemType={(entry) =>
              entry.type === "message"
                ? `message:${entry.message.role}`
                : // A folded thought is one line; sharing a type with full
                  // thoughts would skew the size estimate for both.
                  entry.type === "thought" && entry.folded
                  ? "thought:folded"
                  : entry.type
            }
            getFixedItemSize={getFixedItemSize}
            // Measure rows well before they scroll into view so estimate→actual
            // corrections land offscreen instead of under the user's finger.
            drawDistance={500}
            keyboardShouldPersistTaps="always"
            keyboardDismissMode="none"
            keyboardLiftBehavior="whenAtEnd"
            // Seed the list's scroll math with the real viewport before its own
            // onLayout: the empty→filled remount can then tell at mount that
            // short content underflows the viewport and skip programmatic
            // positioning entirely (any offset write during screen attach races
            // UIKit's adjustedContentInset application and lands high or low).
            {...(viewportHeight > 0 && viewportWidth > 0
              ? { estimatedListSize: { height: viewportHeight, width: viewportWidth } }
              : {})}
            // RN's native scrollTo command clamps targets to a floor of
            // -contentInset.top using the RAW inset — under automatic insets the
            // header inset only exists in adjustedContentInset, so scrolls to
            // negative offsets (content top below the transparent header) get
            // clamped to 0. This prop disables that clamp; UIKit still bounces
            // user overscroll back to the adjusted rest position.
            scrollToOverflowEnabled
            estimatedItemSize={180}
            // Chat-style bottom alignment: when a thread is shorter than the
            // viewport, pad above the content so messages rest just above the
            // composer instead of under the header. No effect on threads that
            // overflow the viewport (the padding clamps to zero).
            alignItemsAtEnd
            initialScrollAtEnd
            onLoad={handleInitialListLoad}
            onItemSizeChanged={handleInitialListItemSizeChanged}
            onScroll={handleScroll}
            scrollEventThrottle={16}
            ListHeaderComponent={
              props.hasOlderHistory === true ? (
                <View
                  className="items-center pb-3"
                  style={{ paddingTop: usesNativeAutomaticInsets ? 12 : topContentInset + 12 }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Load earlier conversation history"
                    className="min-h-11 flex-row items-center gap-2 rounded-full border border-border bg-surface px-4 py-2"
                    disabled={props.olderHistoryLoading}
                    onPress={props.onLoadOlderHistory}
                  >
                    {props.olderHistoryLoading ? <ActivityIndicator size="small" /> : null}
                    <Text className="text-sm text-foreground-secondary">
                      {props.olderHistoryLoading
                        ? "Loading earlier history…"
                        : (props.olderHistoryMessageCount ?? 0) > 0
                          ? `Load ${(props.olderHistoryMessageCount ?? 0).toLocaleString()} earlier messages`
                          : "Load earlier history"}
                    </Text>
                  </Pressable>
                </View>
              ) : usesNativeAutomaticInsets ? null : (
                <View style={{ height: topContentInset }} />
              )
            }
            contentContainerStyle={{
              paddingTop: 12,
              paddingHorizontal: contentHorizontalPadding,
            }}
          />
        </View>
        {props.feed.length === 0 &&
        props.activeWorkStartedAt === null &&
        props.contentPresentation.kind === "ready" ? (
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            <ThreadFeedPlaceholder
              title="No conversation yet"
              detail="Ask the agent to inspect the repo, run a command, or continue the active thread."
              topInset={topContentInset}
              bottomInset={bottomContentInset}
              horizontalPadding={horizontalPadding}
            />
          </View>
        ) : null}
      </View>

      <MessageRepliesSheet
        replies={openRepliesFor === null ? null : (repliesByTarget.get(openRepliesFor) ?? null)}
        markdownStyles={markdownStyles}
        skills={props.skills}
        onLinkPress={onMarkdownLinkPress}
        onClose={() => setOpenRepliesFor(null)}
      />
      {executable && (
        <RunExecutableModal
          key={executable.kind === "runnable" ? executable.confirmationId : executable.fileName}
          executable={executable}
          environmentId={props.environmentId}
          onClose={() => setExecutable(null)}
        />
      )}
      {props.onEditMessage ? (
        <EditMessageModal
          target={editingMessage}
          onClose={() => setEditingMessage(null)}
          onSubmit={props.onEditMessage}
        />
      ) : null}
      <ThreadImageViewer
        environmentId={props.environmentId}
        threadId={props.threadId}
        gallery={openGallery}
        onClose={() => setOpenGallery(null)}
        onUnavailable={markImageUnavailable}
      />
    </>
  );
});
