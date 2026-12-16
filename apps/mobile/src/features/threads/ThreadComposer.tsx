import { useAtomValue } from "@effect/atom-react";
import {
  selectThreadSharedBackendState,
  type ThreadSharedBackendState,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type MessageId,
  type ModelSelection,
  type OrchestrationThreadShell,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ServerConfig as T3ServerConfig,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import { memo, useCallback, useMemo, useRef, useState, type RefObject } from "react";
import { Platform, useColorScheme, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";

import { AppText as Text } from "../../components/AppText";
import {
  ComposerAttachmentStrip,
  DraftImagesViewer,
} from "../../components/ComposerAttachmentStrip";
import { ComposerEditor, type ComposerEditorHandle } from "../../components/ComposerEditor";
import type { DraftComposerImageAttachment } from "../../lib/composerImages";
import type { RemoteClientConnectionState } from "../../lib/connection";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useThemeColor } from "../../lib/useThemeColor";
import { serverEnvironment } from "../../state/server";
import { sharedBackendEnvironment } from "../../state/sharedBackend";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";
import { ModelPolicyModal } from "../settings/ModelPolicyModal";
import { ComposerCommandPopover } from "./ComposerCommandPopover";
import { resolveSharedBackendQueueBanner } from "./sharedBackendComposer";
import {
  COMPOSER_LAYOUT_TRANSITION,
  composerConnectionStatus,
  ComposerConnectionStatusPill,
  ComposerSurface,
  SharedBackendQueueBanner,
  ThreadComposerCollapsedActions,
  ThreadComposerCollapsedAttachments,
  ThreadComposerExpandedToolbar,
} from "./ThreadComposerChrome";
import { useThreadComposerCommands } from "./threadComposerCommands";
import {
  resolveThreadComposerPrimaryAction,
  resolveThreadComposerSubmitAction,
} from "./threadComposerPrimaryAction";
import { useThreadComposerMenus } from "./useThreadComposerMenus";

export { ComposerSurface } from "./ThreadComposerChrome";

/**
 * Height of the collapsed composer (pill + vertical padding, excluding safe-area inset).
 * Exported so the parent can compute feed overlap / content insets.
 */
export const COMPOSER_COLLAPSED_CHROME = 60;

/**
 * Height of the expanded composer (card + toolbar + vertical padding, excluding safe-area inset).
 * Used by the parent to compute the larger feed bottom inset when the composer is focused.
 */
export const COMPOSER_EXPANDED_CHROME = 174;

export interface ThreadComposerProps {
  readonly draftMessage: string;
  readonly draftAttachments: ReadonlyArray<DraftComposerImageAttachment>;
  readonly placeholder: string;
  readonly contentMaxWidth?: number;
  readonly bottomInset?: number;
  readonly connectionState: RemoteClientConnectionState;
  readonly connectionError: string | null;
  readonly environmentLabel: string | null;
  /**
   * Message sync phase for the selected thread (drives the status pill):
   * "loading" = first fetch, nothing to show yet; "syncing" = cached messages
   * are on screen while they reconcile with the server.
   */
  readonly threadSyncPhase?: "loading" | "syncing" | null;
  readonly selectedThread: OrchestrationThreadShell;
  readonly serverConfig: T3ServerConfig | null;
  readonly sharedBackendSnapshot?: SharedBackendStatusSnapshot | null;
  readonly threadSharedBackendState?: ThreadSharedBackendState | null;
  readonly queueCount: number;
  readonly hasQueuedSendNow: boolean;
  readonly isPromotingQueuedMessages: boolean;
  readonly activeThreadBusy: boolean;
  /** When true, tapping Send with an empty composer sends the default Resume prompt. */
  readonly canResumeOnEmpty?: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectCwd: string | null;
  readonly editorRef?: RefObject<ComposerEditorHandle | null>;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onPickDraftImages: () => Promise<void>;
  readonly onNativePasteImages: (uris: ReadonlyArray<string>) => Promise<void>;
  readonly onRemoveDraftImage: (imageId: string) => void;
  readonly onStopThread: () => void;
  readonly onSendMessage: (options?: {
    readonly allowEmptyResume?: boolean;
    readonly promptOverride?: string;
  }) => Promise<MessageId | null>;
  readonly onPromoteQueuedMessages: () => void;
  readonly onUpdateModelSelection: (modelSelection: ModelSelection) => void;
  readonly onUpdateRuntimeMode: (runtimeMode: RuntimeMode) => void;
  readonly onUpdateInteractionMode: (interactionMode: ProviderInteractionMode) => void;
  readonly onReconnectEnvironment: () => void;
  readonly onExpandedChange?: (expanded: boolean) => void;
}

export const ThreadComposer = memo(function ThreadComposer(props: ThreadComposerProps) {
  const isDarkMode = useColorScheme() === "dark";
  const foregroundColor = useThemeColor("--color-foreground");
  const bodyText = useScaledTextRole("body");
  const fallbackInputRef = useRef<ComposerEditorHandle>(null);
  const inputRef = props.editorRef ?? fallbackInputRef;
  const [isFocused, setIsFocused] = useState(false);
  const wasExpandedBeforePreviewRef = useRef(false);
  const inFlightThreadIdsRef = useRef(new Set<string>());
  const { onExpandedChange } = props;

  const liveSharedBackendSnapshot = useAtomValue(
    sharedBackendEnvironment.statusValueAtom(props.environmentId),
  );
  const sharedBackendSnapshot =
    props.sharedBackendSnapshot !== undefined
      ? props.sharedBackendSnapshot
      : liveSharedBackendSnapshot;
  const threadSharedBackendState =
    props.threadSharedBackendState !== undefined
      ? props.threadSharedBackendState
      : selectThreadSharedBackendState(sharedBackendSnapshot, props.selectedThread.id);
  const sharedBackendQueueBanner = resolveSharedBackendQueueBanner(threadSharedBackendState);
  const effectiveThreadBusy = props.activeThreadBusy || sharedBackendQueueBanner !== null;

  const [previewImageUri, setPreviewImageUri] = useState<string | null>(null);
  const hasContent = props.draftMessage.trim().length > 0 || props.draftAttachments.length > 0;
  const isExpanded = isFocused;
  const canResumeOnEmpty = props.canResumeOnEmpty === true;
  const primaryAction = resolveThreadComposerPrimaryAction({
    activeThreadBusy: effectiveThreadBusy,
    connectionConnected: props.connectionState === "connected",
    hasContent,
    hasQueuedSendNow: props.hasQueuedSendNow,
    isPromotingQueued: props.isPromotingQueuedMessages,
    queueCount: props.queueCount,
    canResumeOnEmpty,
  });
  const {
    canPromoteQueued,
    canSend,
    queuedPromotionLabel,
    sendLabel,
    showQueuedPromotionAction,
    showStopAction,
  } = primaryAction;

  const onPressImage = useCallback(
    (uri: string) => {
      wasExpandedBeforePreviewRef.current = isFocused;
      setPreviewImageUri(uri);
    },
    [isFocused],
  );

  const closePreview = useCallback(() => {
    setPreviewImageUri(null);
    if (wasExpandedBeforePreviewRef.current) {
      setTimeout(() => inputRef.current?.focus(), 100);
    }
  }, [inputRef]);

  const handleFocus = useCallback(() => {
    setIsFocused(true);
    onExpandedChange?.(true);
  }, [onExpandedChange]);

  const handleBlur = useCallback(() => {
    setIsFocused(false);
    onExpandedChange?.(false);
  }, [onExpandedChange]);

  const [modelPolicyOpen, setModelPolicyOpen] = useState(false);
  const openModelPolicy = useCallback(() => setModelPolicyOpen(true), []);

  const policySettings =
    useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId)) ??
    DEFAULT_SERVER_SETTINGS;
  const needsPolicyParentThreads =
    props.selectedThread.sideChatParentThreadId !== null &&
    Object.keys(policySettings.threadModelPolicies).length > 0;

  const connectionStatus = composerConnectionStatus({
    connectionError: props.connectionError,
    connectionState: props.connectionState,
    environmentLabel: props.environmentLabel,
    threadSyncPhase: props.threadSyncPhase,
  });
  const toolbarFadeOpaque = isDarkMode ? "rgba(0,0,0,0.95)" : "rgba(255,255,255,0.95)";
  const toolbarFadeTransparent = isDarkMode ? "rgba(0,0,0,0)" : "rgba(255,255,255,0)";
  const selectedProviderStatus = useMemo(() => {
    if (!props.serverConfig) return null;
    return (
      props.serverConfig.providers.find(
        (p) => p.instanceId === props.selectedThread.modelSelection.instanceId,
      ) ?? null
    );
  }, [props.serverConfig, props.selectedThread.modelSelection.instanceId]);

  const {
    composerSelection,
    handleSelectionChange,
    composerTrigger,
    composerMenuItems,
    isPathSearchPending,
    handleCommandSelect,
    policyThreads,
  } = useThreadComposerCommands({
    environmentId: props.environmentId,
    projectCwd: props.projectCwd,
    draftMessage: props.draftMessage,
    selectedThread: props.selectedThread,
    serverConfig: props.serverConfig,
    selectedProviderStatus,
    needsPolicyParentThreads,
    onChangeDraftMessage: props.onChangeDraftMessage,
    onUpdateInteractionMode: props.onUpdateInteractionMode,
  });

  const {
    selectedModelBlocked,
    sharedBackendPolicyConflict,
    currentModelSelection: effectiveModelSelection,
    currentModelOption,
    modelPillBadge,
    configurationLabel,
    modelMenuActions,
    optionsMenuActions,
    handleModelMenuAction,
    handleOptionsMenuAction,
  } = useThreadComposerMenus({
    environmentId: props.environmentId,
    selectedThread: props.selectedThread,
    serverConfig: props.serverConfig,
    policySettings,
    policyThreads,
    sharedBackendSnapshot,
    onUpdateModelSelection: props.onUpdateModelSelection,
    onUpdateRuntimeMode: props.onUpdateRuntimeMode,
    onUpdateInteractionMode: props.onUpdateInteractionMode,
    onOpenModelPolicy: openModelPolicy,
  });

  const { hasQueuedSendNow, onPromoteQueuedMessages, onSendMessage } = props;

  const submitWithOptions = useCallback(
    async (allowEmptyResume: boolean) => {
      if (selectedModelBlocked) return;
      const submitAction = resolveThreadComposerSubmitAction({
        hasContent,
        hasQueuedSendNow,
        allowEmptyResume,
      });
      if (submitAction === "promote-queued") {
        onPromoteQueuedMessages();
        return;
      }
      if (submitAction === null) return;
      const threadKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
      if (inFlightThreadIdsRef.current.has(threadKey)) return;
      inFlightThreadIdsRef.current.add(threadKey);
      try {
        await onSendMessage(
          submitAction === "send-resume" ? { allowEmptyResume: true } : undefined,
        );
      } finally {
        inFlightThreadIdsRef.current.delete(threadKey);
      }
    },
    [
      selectedModelBlocked,
      hasContent,
      hasQueuedSendNow,
      onPromoteQueuedMessages,
      onSendMessage,
      props.environmentId,
      props.selectedThread.id,
    ],
  );
  const handleKeyboardSubmit = useCallback(() => submitWithOptions(false), [submitWithOptions]);
  const handleSendPress = useCallback(
    () => submitWithOptions(canResumeOnEmpty),
    [canResumeOnEmpty, submitWithOptions],
  );

  return (
    <Animated.View
      className="px-4"
      layout={COMPOSER_LAYOUT_TRANSITION}
      style={{
        paddingTop: isExpanded ? 8 : 6,
        paddingBottom: (props.bottomInset ?? 0) + (isExpanded ? 8 : 6),
        experimental_backgroundImage: isDarkMode
          ? "linear-gradient(to bottom, rgba(0,0,0,0) 0%, rgba(0,0,0,0.6) 55%, rgba(0,0,0,0.9) 100%)"
          : "linear-gradient(to bottom, rgba(255,255,255,0) 0%, rgba(255,255,255,0.6) 55%, rgba(255,255,255,0.9) 100%)",
      }}
    >
      {selectedModelBlocked && (
        <Text accessibilityRole="alert" className="mb-2 text-sm text-foreground">
          {sharedBackendPolicyConflict
            ? `${sharedBackendPolicyConflict.message} Choose an allowed provider or update Model restrictions.`
            : "This model is blocked. Choose an allowed model or change Model restrictions."}
        </Text>
      )}
      <ModelPolicyModal
        environmentId={props.environmentId}
        threadId={props.selectedThread.id}
        parentThreadId={props.selectedThread.sideChatParentThreadId}
        visible={modelPolicyOpen}
        onClose={() => setModelPolicyOpen(false)}
      />
      <Animated.View
        className="relative w-full self-center"
        layout={COMPOSER_LAYOUT_TRANSITION}
        style={{ maxWidth: props.contentMaxWidth }}
      >
        {composerTrigger && composerMenuItems.length > 0 ? (
          <View className="absolute inset-x-0 bottom-full z-10 mb-2">
            <ComposerCommandPopover
              environmentId={props.environmentId}
              items={composerMenuItems}
              triggerKind={composerTrigger.kind}
              isLoading={isPathSearchPending}
              onSelect={handleCommandSelect}
            />
          </View>
        ) : null}

        {connectionStatus ? (
          <ComposerConnectionStatusPill
            status={connectionStatus}
            onPress={props.onReconnectEnvironment}
          />
        ) : null}

        {sharedBackendQueueBanner ? (
          <SharedBackendQueueBanner
            banner={sharedBackendQueueBanner}
            onCancel={props.onStopThread}
          />
        ) : null}

        <ComposerSurface
          isDarkMode={isDarkMode}
          style={
            isExpanded
              ? {
                  borderRadius: 20,
                  overflow: "hidden" as const,
                  paddingHorizontal: 14,
                  paddingVertical: 12,
                }
              : {
                  borderRadius: 999,
                  overflow: "hidden" as const,
                  flexDirection: "row" as const,
                  alignItems: "center" as const,
                  paddingLeft: 18,
                  paddingRight: 5,
                  paddingVertical: 5,
                }
          }
        >
          {/* Attachment strip — inside the card, above the text input */}
          {isExpanded ? (
            <Animated.View
              className={props.draftAttachments.length > 0 ? "pb-2.5" : undefined}
              entering={FadeIn.duration(160)}
              exiting={FadeOut.duration(120)}
            >
              <ComposerAttachmentStrip
                attachments={props.draftAttachments}
                onRemove={props.onRemoveDraftImage}
                onPressImage={onPressImage}
              />
            </Animated.View>
          ) : null}

          <View className={isExpanded ? undefined : "min-w-0 flex-1"}>
            <ComposerEditor
              ref={inputRef}
              multiline
              value={props.draftMessage}
              skills={selectedProviderStatus?.skills ?? []}
              selection={composerSelection}
              onChangeText={props.onChangeDraftMessage}
              onSelectionChange={handleSelectionChange}
              onPasteImages={(uris) => void props.onNativePasteImages(uris)}
              placeholder={props.placeholder}
              onFocus={handleFocus}
              onBlur={handleBlur}
              onSubmit={handleKeyboardSubmit}
              scrollEnabled={isExpanded}
              // Android: collapsed single line centers natively (gravity) in
              // a pill-height box matching the send button; iOS keeps insets.
              singleLineCentered={!isExpanded}
              contentInsetVertical={isExpanded || Platform.OS === "android" ? 0 : 6}
              style={
                isExpanded
                  ? {
                      minHeight: 80,
                      maxHeight: 160,
                      paddingHorizontal: 4,
                      paddingVertical: 4,
                    }
                  : {
                      height: 36,
                    }
              }
              textStyle={{
                ...bodyText,
                color: foregroundColor,
              }}
            />
          </View>
          {!isExpanded && props.draftAttachments.length > 0 ? (
            <ThreadComposerCollapsedAttachments
              attachments={props.draftAttachments}
              onPressImage={onPressImage}
            />
          ) : null}
          {!isExpanded ? (
            <ThreadComposerCollapsedActions
              canPromoteQueued={canPromoteQueued}
              canSend={canSend}
              isPromotingQueuedMessages={props.isPromotingQueuedMessages}
              onPromoteQueuedMessages={props.onPromoteQueuedMessages}
              onSendPress={handleSendPress}
              onStopThread={props.onStopThread}
              queuedPromotionLabel={queuedPromotionLabel}
              selectedModelBlocked={selectedModelBlocked}
              sendLabel={sendLabel}
              showQueuedPromotionAction={showQueuedPromotionAction}
              showStopAction={showStopAction}
            />
          ) : null}
        </ComposerSurface>

        {isExpanded ? (
          <ThreadComposerExpandedToolbar
            canPromoteQueued={canPromoteQueued}
            canSend={canSend}
            configurationLabel={configurationLabel}
            currentModelLabel={currentModelOption?.label ?? effectiveModelSelection.model}
            currentModelProviderDriver={currentModelOption?.providerDriver}
            modelPillBadge={modelPillBadge}
            isPromotingQueuedMessages={props.isPromotingQueuedMessages}
            modelMenuActions={modelMenuActions}
            onModelMenuAction={handleModelMenuAction}
            onOptionsMenuAction={handleOptionsMenuAction}
            onPickDraftImages={props.onPickDraftImages}
            onPromoteQueuedMessages={props.onPromoteQueuedMessages}
            onSendPress={handleSendPress}
            onStopThread={props.onStopThread}
            optionsMenuActions={optionsMenuActions}
            queuedPromotionLabel={queuedPromotionLabel}
            selectedModelBlocked={selectedModelBlocked}
            sendLabel={sendLabel}
            showQueuedPromotionAction={showQueuedPromotionAction}
            showStopAction={showStopAction}
            toolbarFadeOpaque={toolbarFadeOpaque}
            toolbarFadeTransparent={toolbarFadeTransparent}
          />
        ) : null}

        {/* Queue count */}
        {props.queueCount > 0 ? (
          <Animated.View entering={FadeIn.duration(180)} exiting={FadeOut.duration(120)}>
            <Text className="pt-2 text-xs text-foreground-muted">
              {props.queueCount} queued message{props.queueCount === 1 ? "" : "s"} will send
              automatically.
            </Text>
          </Animated.View>
        ) : null}
      </Animated.View>

      <DraftImagesViewer
        attachments={props.draftAttachments}
        openUri={previewImageUri}
        onClose={closePreview}
      />
    </Animated.View>
  );
});
