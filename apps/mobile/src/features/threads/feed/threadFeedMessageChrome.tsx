import { useAtomValue } from "@effect/atom-react";
import { assetThumbnailUrl } from "@t3tools/client-runtime/state/assets";
import { replyCountLabel } from "@t3tools/client-runtime/state/message-replies";
import { resolveSenderThreadRef } from "@t3tools/client-runtime/state/thread-provenance";
import type {
  EnvironmentId,
  MessageId,
  OrchestrationMessage,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import type { AutomaticMessageChip, AutomaticMessageKind } from "@t3tools/shared/automaticMessages";
import type { ParsedEditedMessage } from "@t3tools/shared/messageEdit";
import type { ParsedShipItMessage } from "@t3tools/shared/shipIt";
import { stripSollaToolUpdateTags } from "@t3tools/shared/sollaToolUpdate";
import { IconRocket } from "@tabler/icons-react-native";
import { Image as CachedImage } from "expo-image";
import { useEffect, useState } from "react";
import { Markdown } from "react-native-nitro-markdown";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  TextInput,
  type ColorValue,
  View,
} from "react-native";
import { TouchableOpacity } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SymbolView, type AppSymbolName } from "../../../components/AppSymbol";
import { AppText as Text } from "../../../components/AppText";
import { CopyTextButton } from "../../../components/CopyTextButton";
import { MarkdownErrorBoundary } from "../../../components/MarkdownErrorBoundary";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";
import type { ThreadFeedEntry } from "../../../lib/threadActivity";
import { useThemeColor } from "../../../lib/useThemeColor";
import {
  hasNativeSelectableMarkdownText,
  SelectableMarkdownText,
  type SelectableMarkdownSkill,
} from "../../../native/SelectableMarkdownText";
import { useAssetUrl, useAssetUrlState } from "../../../state/assets";
import { environmentPresentations } from "../../../state/presentation";
import {
  messageThreadImage,
  pressedThreadImage,
  type ThreadImageGalleryOpener,
} from "../threadImageGallery";
import type { MarkdownStyleSets } from "./threadFeedMarkdown";

export type FeedMessage = Extract<ThreadFeedEntry, { type: "message" }>["message"];

const MESSAGE_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

export function formatMessageTime(input: string): string {
  const timestamp = Date.parse(input);
  if (Number.isNaN(timestamp)) {
    return "";
  }
  return MESSAGE_TIME_FORMATTER.format(timestamp);
}

export function MessageAttachmentImage(props: {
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

export function MessageVoiceNote(props: {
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

/** A message's delete control; the feed confirms before anything is removed. */
export function DeleteMessageButton(props: {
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
export function ReplyMessageButton(props: {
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
export function EditMessageButton(props: {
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
export function EditedMessageChipRow(props: {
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
export function ShipItMessageChipRow(props: {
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
export function EditMessageModal(props: {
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
export function AutomaticMessageChipRow(props: {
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
export function SollaToolUpdateChipRow(props: {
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

/**
 * The name on a message another chat sent, opening that chat. One on another
 * computer this device does not reach still names it, but has nowhere to go.
 */
export function SenderThreadChip(props: {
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

/** The replies an agent posted to one of the person's messages, readable in place. */
export function MessageRepliesSheet(props: {
  readonly replies: ReadonlyArray<FeedMessage> | null;
  readonly markdownStyles: MarkdownStyleSets;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill>;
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
                <MarkdownErrorBoundary
                  fallbackText={reply.text}
                  fallbackStyle={{
                    color: styles.nativeTextStyle.color,
                    fontSize: styles.nativeTextStyle.fontSize,
                    lineHeight: styles.nativeTextStyle.lineHeight,
                  }}
                >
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
                </MarkdownErrorBoundary>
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
