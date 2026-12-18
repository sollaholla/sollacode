import {
  notificationDisplayText,
  type ThreadNotification,
} from "@t3tools/client-runtime/state/thread-notifications";
import {
  CHAT_LOAD_FADE_IN_MS,
  CHAT_LOAD_INDICATOR_FADE_OUT_MS,
  CHAT_LOAD_INDICATOR_LABEL,
} from "@t3tools/shared/chatLoadOverlay";
import { responseApprovalTitle } from "@t3tools/shared/responseApprovalPrompt";
import { IconRocket } from "@tabler/icons-react-native";
import { useEffect, useState } from "react";
import { ActivityIndicator, Dimensions, Pressable, StyleSheet, Text, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated";

import { NotificationPreview } from "../../../components/NotificationPreview";
import type { PendingUserInput } from "../../../lib/threadActivity";

export function MobileShipItRocketOverlay(props: {
  readonly launchId: number | null;
  readonly onComplete: (launchId: number) => void;
}) {
  const reducedMotion = useReducedMotion();
  const translateY = useSharedValue(0);
  const opacity = useSharedValue(0);

  useEffect(() => {
    if (props.launchId === null) return;
    const launchId = props.launchId;
    const fallbackTimer = setTimeout(() => props.onComplete(launchId), reducedMotion ? 700 : 1_550);

    if (reducedMotion) {
      translateY.value = 0;
      opacity.value = 1;
      translateY.value = withTiming(-24, { duration: 480, easing: Easing.out(Easing.quad) });
      opacity.value = withTiming(0, { duration: 480 }, (finished) => {
        if (finished) {
          runOnJS(props.onComplete)(launchId);
        }
      });
    } else {
      const travelDistance = Dimensions.get("window").height + 160;
      translateY.value = 16;
      opacity.value = 1;
      translateY.value = withSequence(
        withTiming(6, { duration: 140, easing: Easing.out(Easing.quad) }),
        withTiming(
          -travelDistance,
          { duration: 1_100, easing: Easing.in(Easing.cubic) },
          (finished) => {
            if (finished) {
              runOnJS(props.onComplete)(launchId);
            }
          },
        ),
      );
      opacity.value = withSequence(
        withTiming(1, { duration: 960 }),
        withTiming(0, { duration: 280 }),
      );
    }

    return () => {
      clearTimeout(fallbackTimer);
      cancelAnimation(translateY);
      cancelAnimation(opacity);
    };
  }, [opacity, props.launchId, props.onComplete, reducedMotion, translateY]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ translateY: translateY.value }],
  }));

  if (props.launchId === null) return null;
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        alignItems: "center",
        justifyContent: "flex-end",
        paddingBottom: 96,
        zIndex: 999,
      }}
    >
      <Animated.View
        style={[
          animatedStyle,
          {
            alignItems: "center",
            justifyContent: "center",
            width: 72,
            height: 72,
            borderRadius: 36,
            backgroundColor: "rgba(251, 191, 36, 0.22)",
            shadowColor: "#f59e0b",
            shadowOpacity: 0.7,
            shadowRadius: 18,
            shadowOffset: { width: 0, height: 0 },
          },
        ]}
      >
        <IconRocket size={42} color="#f59e0b" strokeWidth={2} />
      </Animated.View>
    </View>
  );
}

export function MobileChatLoadIndicator(props: { readonly visible: boolean }) {
  const reducedMotion = useReducedMotion();
  const [mounted, setMounted] = useState(props.visible);
  const opacity = useSharedValue(0);

  useEffect(() => {
    if (props.visible) {
      if (!mounted) {
        opacity.value = 0;
        setMounted(true);
        return;
      }
      const duration = reducedMotion ? 0 : CHAT_LOAD_FADE_IN_MS;
      opacity.value = withTiming(1, { duration, easing: Easing.out(Easing.cubic) });
      return () => {
        cancelAnimation(opacity);
      };
    }

    if (!mounted) return;
    const duration = reducedMotion ? 0 : CHAT_LOAD_INDICATOR_FADE_OUT_MS;
    const unmountTimer = setTimeout(() => setMounted(false), duration + (duration > 0 ? 50 : 0));
    opacity.value = withTiming(0, { duration, easing: Easing.out(Easing.cubic) }, (finished) => {
      if (finished) {
        runOnJS(setMounted)(false);
      }
    });
    return () => {
      clearTimeout(unmountTimer);
      cancelAnimation(opacity);
    };
  }, [mounted, opacity, props.visible, reducedMotion]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }));

  if (!mounted) return null;
  return (
    <View
      pointerEvents="none"
      style={[
        StyleSheet.absoluteFill,
        { alignItems: "center", justifyContent: "center", zIndex: 20 },
      ]}
    >
      <Animated.View
        style={animatedStyle}
        className="flex-row items-center gap-2.5 rounded-full border border-border bg-card px-4 py-2"
      >
        <ActivityIndicator size="small" />
        <Text className="font-t3-medium text-xs text-foreground-secondary">
          {CHAT_LOAD_INDICATOR_LABEL}
        </Text>
      </Animated.View>
    </View>
  );
}

export function ThreadDetailTopBanner(props: {
  readonly highlight: ThreadNotification | null;
  readonly highlightedInput: PendingUserInput | null;
  readonly highlightPreview: string | undefined;
  readonly archivingNotification: string | null;
  readonly notificationTopInset: number | undefined;
  readonly onReturnToParentChat: (() => void) | undefined;
  readonly onDismissHighlight: () => void;
}) {
  if (!props.highlight && !props.onReturnToParentChat) {
    return null;
  }
  return (
    <View className="z-10 gap-2 px-3 pb-1" style={{ marginTop: props.notificationTopInset ?? 0 }}>
      {props.onReturnToParentChat ? (
        <Pressable
          accessibilityRole="button"
          className="min-h-10 self-start justify-center rounded-lg px-2 active:bg-subtle"
          onPress={props.onReturnToParentChat}
        >
          <Text className="text-sm font-t3-bold text-primary">Back to parent chat</Text>
        </Pressable>
      ) : null}
      {props.highlight ? (
        <View
          accessibilityLabel="Selected notification"
          className="flex-row items-start gap-2 rounded-xl border border-primary/40 bg-sheet px-3 py-2"
        >
          <View className="min-w-0 flex-1">
            <Text numberOfLines={1} className="font-t3-bold text-foreground">
              {notificationDisplayText(
                props.highlightedInput?.responseApproval
                  ? responseApprovalTitle(props.highlightedInput.responseApproval)
                  : props.highlight.title,
              )}
            </Text>
            {props.highlightPreview ? (
              <NotificationPreview text={props.highlightPreview} inChat />
            ) : null}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss notification"
            className="min-h-10 min-w-10 items-center justify-center rounded-full active:bg-subtle"
            disabled={props.archivingNotification === props.highlight.key}
            onPress={props.onDismissHighlight}
          >
            <Text className="text-lg text-foreground-muted">×</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
