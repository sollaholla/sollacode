import { isLiquidGlassSupported, LiquidGlassView } from "@callstack/liquid-glass";
import { ActivityIndicator, Pressable, StyleSheet, useColorScheme, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { useThemeColor } from "../../lib/useThemeColor";
import { getUpdatePromptBannerPresentation } from "./appUpdateModel";
import { useAppUpdate } from "./AppUpdateProvider";

/**
 * Floating in-session notice shown once an OTA update (or rollback) has
 * finished downloading in the background and is one tap away from restarting.
 * Dismissing hides only the current target; Settings -> App -> Version still
 * offers the restart action, and a newer update re-surfaces this banner.
 */
export function AppUpdatePromptBanner(props: { readonly suppressed?: boolean }) {
  const { snapshot, applyPendingUpdate, dismissPrompt } = useAppUpdate();
  const insets = useSafeAreaInsets();
  const primaryColor = useThemeColor("--color-primary");
  const mutedIconColor = useThemeColor("--color-icon-muted");
  const glassBorder = useThemeColor("--color-header-border");
  const glassTint = useThemeColor("--color-glass-tint");
  const isDarkMode = useColorScheme() === "dark";

  if (props.suppressed) {
    return null;
  }

  const presentation = getUpdatePromptBannerPresentation(snapshot);
  if (presentation === null) {
    return null;
  }

  const content = (
    <View className="flex-row items-center gap-2.5 px-3 py-2.5">
      <View className="h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/12">
        {presentation.restarting ? (
          <ActivityIndicator color={primaryColor} size="small" />
        ) : (
          <SymbolView
            name="arrow.down.circle"
            size={17}
            tintColor={primaryColor}
            type="monochrome"
            weight="semibold"
          />
        )}
      </View>

      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-sm font-t3-bold text-foreground" numberOfLines={1}>
          {presentation.title}
        </Text>
        <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
          {presentation.subtitle}
        </Text>
      </View>

      <View className="shrink-0 flex-row items-center gap-1.5">
        <Pressable
          accessibilityLabel={presentation.actionAccessibilityLabel}
          accessibilityRole="button"
          disabled={presentation.restarting}
          hitSlop={6}
          onPress={() => void applyPendingUpdate()}
          className={cn(
            "h-8 items-center justify-center rounded-full bg-primary px-3",
            presentation.restarting && "opacity-60",
          )}
        >
          <Text className="text-xs font-t3-bold text-primary-foreground" numberOfLines={1}>
            {presentation.actionLabel}
          </Text>
        </Pressable>

        {!presentation.restarting ? (
          <Pressable
            accessibilityLabel="Dismiss update notice"
            accessibilityRole="button"
            hitSlop={8}
            onPress={dismissPrompt}
            className="size-7 items-center justify-center rounded-full bg-subtle"
          >
            <SymbolView
              name="xmark"
              size={12}
              tintColor={mutedIconColor}
              type="monochrome"
              weight="semibold"
            />
          </Pressable>
        ) : null}
      </View>
    </View>
  );

  return (
    <Animated.View
      entering={isLiquidGlassSupported ? undefined : FadeIn.duration(180)}
      exiting={FadeOut.duration(140)}
      className="absolute inset-x-3 z-[90] items-center"
      style={{ top: insets.top + 48 }}
      pointerEvents="box-none"
    >
      <View className="w-full max-w-[440px]">
        {isLiquidGlassSupported ? (
          <View
            style={{
              backgroundColor: glassTint,
              borderColor: glassBorder,
              borderCurve: "continuous",
              borderRadius: 22,
              borderWidth: StyleSheet.hairlineWidth,
              overflow: "hidden",
            }}
          >
            <LiquidGlassView
              colorScheme={isDarkMode ? "dark" : "light"}
              effect="regular"
              interactive
              style={{
                borderCurve: "continuous",
                borderRadius: 22,
                overflow: "hidden",
              }}
            >
              {content}
            </LiquidGlassView>
          </View>
        ) : (
          <View className="rounded-[22px] border border-border border-continuous bg-card shadow-lg shadow-black/10">
            {content}
          </View>
        )}
      </View>
    </Animated.View>
  );
}
