import { isLiquidGlassSupported, LiquidGlassView } from "@callstack/liquid-glass";
import type { MenuAction } from "@react-native-menu/menu";
import { memo, type ComponentProps, type ReactNode } from "react";
import { ActivityIndicator, Image, Platform, Pressable, View, type ViewStyle } from "react-native";
import Animated, {
  FadeIn,
  FadeInDown,
  FadeOut,
  FadeOutDown,
  LinearTransition,
} from "react-native-reanimated";

import { AppText as Text } from "../../components/AppText";
import {
  ComposerToolbarButton,
  ComposerToolbarRow,
  ComposerToolbarScroller,
  ComposerToolbarTrigger,
  type ComposerToolbarBadge,
} from "../../components/ComposerToolbarTrigger";
import { ControlPill, ControlPillMenu } from "../../components/ControlPill";
import { ProviderIcon } from "../../components/ProviderIcon";
import { cn } from "../../lib/cn";
import type { DraftComposerImageAttachment } from "../../lib/composerImages";
import type { RemoteClientConnectionState } from "../../lib/connection";
import type { SharedBackendQueueBannerState } from "./sharedBackendComposer";

/**
 * The pill / card container — renders as LiquidGlassView on supported
 * iOS 26+ devices (progressive blur, native morph), opaque View otherwise.
 * Exported so NewTaskDraftScreen can render the same composer chrome.
 */
// One timing for every piece of the expanded↔compact morph so the surface,
// toolbar, and siblings move together instead of popping between layouts.
// Android gets NO layout transition: the composer rides the keyboard via
// KeyboardStickyView (frame-synced to the IME), and a time-based morph
// running alongside that translate reads as jitter. Snapping the layout and
// letting the keyboard-synced slide be the only motion looks native there.
export const COMPOSER_LAYOUT_TRANSITION =
  Platform.OS === "android" ? undefined : LinearTransition.duration(220);

export function ComposerSurface(props: {
  readonly children: ReactNode;
  readonly style: ViewStyle;
  readonly isDarkMode: boolean;
}) {
  // Drop shadow lives on a wrapper: `overflow: "hidden"` on the surface itself
  // (needed to clip content to the pill shape) would clip the shadow on iOS.
  const shadowStyle: ViewStyle = {
    borderRadius: props.style.borderRadius,
    shadowColor: "#000000",
    shadowOpacity: props.isDarkMode ? 0.35 : 0.12,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 6 },
    elevation: 10,
  };

  if (isLiquidGlassSupported) {
    return (
      <Animated.View layout={COMPOSER_LAYOUT_TRANSITION} style={shadowStyle}>
        <LiquidGlassView
          effect="regular"
          interactive
          colorScheme={props.isDarkMode ? "dark" : "light"}
          style={props.style}
        >
          {props.children}
        </LiquidGlassView>
      </Animated.View>
    );
  }

  return (
    <Animated.View layout={COMPOSER_LAYOUT_TRANSITION} style={shadowStyle}>
      <View
        style={[
          props.style,
          {
            backgroundColor: props.isDarkMode ? "rgba(44,44,46,0.96)" : "rgba(255,255,255,0.96)",
            borderWidth: 1,
            borderColor: props.isDarkMode ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)",
          },
        ]}
      >
        {props.children}
      </View>
    </Animated.View>
  );
}

export type ComposerStatusPillState = {
  readonly kind: "unavailable" | "reconnecting" | "syncing";
  readonly label: string;
};

export function composerConnectionStatus(input: {
  readonly connectionError: string | null;
  readonly connectionState: RemoteClientConnectionState;
  readonly environmentLabel: string | null;
  readonly threadSyncPhase?: "loading" | "syncing" | null;
}): ComposerStatusPillState | null {
  const environmentLabel = input.environmentLabel ?? "Environment";

  switch (input.connectionState) {
    case "connecting":
    case "reconnecting":
      return {
        kind: "reconnecting",
        label:
          input.connectionError === null
            ? `Reconnecting to ${environmentLabel}...`
            : `Failed to connect. Retrying ${environmentLabel}...`,
      };
    case "offline":
      return { kind: "unavailable", label: "You are offline" };
    case "error":
      return {
        kind: "unavailable",
        label: input.connectionError
          ? `Failed to connect to ${environmentLabel}: ${input.connectionError}`
          : `Failed to connect to ${environmentLabel}`,
      };
    case "available":
      return { kind: "unavailable", label: `${environmentLabel} is not connected` };
    case "connected":
      break;
  }

  // Connected: the pill is the single loading/sync indicator. One stable
  // label per open — "Loading" when starting from scratch, "Syncing" when
  // cached messages are already visible.
  switch (input.threadSyncPhase) {
    case "loading":
      return { kind: "syncing", label: "Loading messages..." };
    case "syncing":
      return { kind: "syncing", label: "Syncing messages..." };
    default:
      return null;
  }
}

export const ComposerConnectionStatusPill = memo(function ComposerConnectionStatusPill(props: {
  readonly onPress: () => void;
  readonly status: ComposerStatusPillState;
}) {
  const isReconnecting = props.status.kind !== "unavailable";

  return (
    <Animated.View
      className="absolute inset-x-0 bottom-full items-center pb-2"
      entering={FadeInDown.duration(180)}
      exiting={FadeOutDown.duration(140)}
      pointerEvents="box-none"
    >
      <Pressable
        accessibilityRole="button"
        onPress={props.onPress}
        className="max-w-full flex-row items-center gap-2 rounded-full bg-white/90 px-3 py-2 shadow-sm active:opacity-70 dark:bg-neutral-900/90"
      >
        {isReconnecting ? (
          <ActivityIndicator size="small" color="#8e8e93" />
        ) : (
          <View className="h-2 w-2 rounded-full bg-red-500" />
        )}
        <Text
          className="max-w-[260px] text-sm font-t3-bold leading-snug text-foreground"
          numberOfLines={1}
        >
          {props.status.label}
        </Text>
      </Pressable>
    </Animated.View>
  );
});

export const SHARED_BACKEND_QUEUE_BANNER_HEIGHT = 40;

export const SharedBackendQueueBanner = memo(function SharedBackendQueueBanner(props: {
  readonly banner: SharedBackendQueueBannerState;
  readonly onCancel: () => void;
}) {
  const isWarning = props.banner.tone === "warning";

  return (
    <Animated.View
      className="mb-2 items-center"
      entering={FadeInDown.duration(160)}
      exiting={FadeOutDown.duration(120)}
    >
      <View
        accessibilityLiveRegion="polite"
        className={cn(
          "max-w-full flex-row items-center gap-2 rounded-full border py-1 pl-3 pr-1.5 shadow-sm",
          isWarning
            ? "border-amber-500/35 bg-amber-500/12 dark:bg-amber-500/18"
            : "border-border bg-card",
        )}
      >
        <View
          className={cn("h-2 w-2 shrink-0 rounded-full", isWarning ? "bg-amber-500" : "bg-primary")}
        />
        <Text
          numberOfLines={1}
          className={cn(
            "min-w-0 shrink text-xs font-t3-semibold",
            isWarning ? "text-amber-900 dark:text-amber-200" : "text-foreground",
          )}
        >
          {props.banner.label}
        </Text>
        {props.banner.showCancel ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Cancel, ${props.banner.label}`}
            hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
            onPress={props.onCancel}
            className="rounded-full border border-border bg-card px-2.5 py-1 active:opacity-70"
          >
            <Text className="text-xs font-t3-semibold text-foreground">Cancel</Text>
          </Pressable>
        ) : null}
      </View>
    </Animated.View>
  );
});

export function ThreadComposerCollapsedAttachments(props: {
  readonly attachments: ReadonlyArray<DraftComposerImageAttachment>;
  readonly onPressImage: (uri: string) => void;
}) {
  return (
    <View className="flex-row gap-1 pl-1">
      {props.attachments.slice(0, 3).map((image) => (
        <Pressable
          key={image.id}
          accessibilityRole="button"
          accessibilityLabel={`Preview attached image ${image.name ?? ""}`.trim()}
          hitSlop={7}
          onPress={() => props.onPressImage(image.previewUri)}
        >
          <Image
            source={{ uri: image.previewUri }}
            className="size-[30px] rounded-lg bg-subtle"
            resizeMode="cover"
          />
        </Pressable>
      ))}
      {props.attachments.length > 3 ? (
        <View className="size-[30px] items-center justify-center rounded-lg bg-subtle-strong">
          <Text className="text-foreground-muted text-2xs font-t3-bold">
            +{props.attachments.length - 3}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export function ThreadComposerCollapsedActions(props: {
  readonly showQueuedPromotionAction: boolean;
  readonly queuedPromotionLabel: string;
  readonly isPromotingQueuedMessages: boolean;
  readonly canPromoteQueued: boolean;
  readonly onPromoteQueuedMessages: () => void;
  readonly showStopAction: boolean;
  readonly onStopThread: () => void;
  readonly sendLabel: string;
  readonly canSend: boolean;
  readonly selectedModelBlocked: boolean;
  readonly onSendPress: () => void;
}) {
  return (
    <Animated.View
      className="flex-row items-center gap-1.5"
      entering={FadeIn.duration(180)}
      exiting={FadeOut.duration(100)}
    >
      {props.showQueuedPromotionAction ? (
        <ControlPill
          accessibilityLabel={props.queuedPromotionLabel}
          label={props.isPromotingQueuedMessages ? "Sending queued…" : "Send queued now"}
          variant="pill"
          disabled={!props.canPromoteQueued}
          onPress={props.onPromoteQueuedMessages}
        />
      ) : null}
      {props.showStopAction ? (
        <ControlPill icon="stop.fill" variant="danger" onPress={props.onStopThread} />
      ) : (
        <ControlPill
          accessibilityLabel={props.sendLabel}
          icon="arrow.up"
          variant="primary"
          disabled={!props.canSend || props.selectedModelBlocked}
          onPress={props.onSendPress}
        />
      )}
    </Animated.View>
  );
}

export function ThreadComposerExpandedToolbar(props: {
  readonly toolbarFadeOpaque: string;
  readonly toolbarFadeTransparent: string;
  readonly showQueuedPromotionAction: boolean;
  readonly queuedPromotionLabel: string;
  readonly isPromotingQueuedMessages: boolean;
  readonly canPromoteQueued: boolean;
  readonly onPromoteQueuedMessages: () => void;
  readonly showStopAction: boolean;
  readonly onStopThread: () => void;
  readonly onPickDraftImages: () => Promise<void>;
  readonly modelMenuActions: MenuAction[];
  readonly onModelMenuAction: (event: string) => void;
  readonly currentModelProviderDriver: ComponentProps<typeof ProviderIcon>["provider"];
  readonly currentModelLabel: string;
  readonly modelPillBadge?: ComposerToolbarBadge | null;
  readonly optionsMenuActions: MenuAction[];
  readonly onOptionsMenuAction: (event: string) => void;
  readonly configurationLabel: string;
  readonly sendLabel: string;
  readonly canSend: boolean;
  readonly selectedModelBlocked: boolean;
  readonly onSendPress: () => void;
}) {
  return (
    // Toolbar row — matches draft page layout (expanded only)
    <Animated.View entering={FadeIn.duration(160)} exiting={FadeOut.duration(120)}>
      <ComposerToolbarRow paddingBottom={6} paddingHorizontal={0} paddingTop={6}>
        <ComposerToolbarScroller
          fadeOpaque={props.toolbarFadeOpaque}
          fadeTransparent={props.toolbarFadeTransparent}
        >
          {props.showQueuedPromotionAction ? (
            <ComposerToolbarButton
              accessibilityLabel={props.queuedPromotionLabel}
              label={props.isPromotingQueuedMessages ? "Sending queued…" : "Send queued now"}
              disabled={!props.canPromoteQueued}
              onPress={props.onPromoteQueuedMessages}
              showChevron={false}
            />
          ) : null}
          {props.showStopAction && props.showQueuedPromotionAction ? (
            <ComposerToolbarButton
              accessibilityLabel="Stop"
              icon="stop.fill"
              variant="danger"
              onPress={props.onStopThread}
              showChevron={false}
            />
          ) : null}
          <ComposerToolbarButton
            accessibilityLabel="Add attachment"
            icon="plus"
            onPress={() => void props.onPickDraftImages()}
            showChevron={false}
          />
          <ControlPillMenu
            actions={[
              { id: "model-restrictions", title: "Model restrictions…" },
              ...props.modelMenuActions,
            ]}
            onPressAction={({ nativeEvent }) => props.onModelMenuAction(nativeEvent.event)}
          >
            <ComposerToolbarTrigger
              accessibilityLabel={
                props.modelPillBadge
                  ? `${props.currentModelLabel}, ${props.modelPillBadge.text}`
                  : "Model"
              }
              badge={props.modelPillBadge}
              iconNode={<ProviderIcon provider={props.currentModelProviderDriver} size={16} />}
              label={props.currentModelLabel}
            />
          </ControlPillMenu>
          <ControlPillMenu
            actions={props.optionsMenuActions}
            onPressAction={({ nativeEvent }) => props.onOptionsMenuAction(nativeEvent.event)}
          >
            <ComposerToolbarTrigger
              accessibilityLabel="Configuration"
              icon="slider.horizontal.3"
              label={props.configurationLabel}
            />
          </ControlPillMenu>
          {props.showStopAction && !props.showQueuedPromotionAction ? (
            <ComposerToolbarButton
              accessibilityLabel="Stop"
              icon="stop.fill"
              variant="danger"
              onPress={props.onStopThread}
              showChevron={false}
            />
          ) : null}
        </ComposerToolbarScroller>
        <ComposerToolbarButton
          accessibilityLabel={props.sendLabel}
          icon="arrow.up"
          variant="primary"
          disabled={!props.canSend || props.selectedModelBlocked}
          onPress={props.onSendPress}
          showChevron={false}
        />
      </ComposerToolbarRow>
    </Animated.View>
  );
}
