import { ActivityIndicator, Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/AppText";
import { ErrorBanner } from "../../../components/ErrorBanner";

export function ThreadFeedPlaceholder(props: {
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

export function ThreadFeedFileErrorBanner(props: {
  readonly message: string;
  readonly topInset: number;
  readonly horizontalPadding: number;
  readonly onDismiss: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="alert"
      accessibilityLabel="Dismiss file error notice"
      onPress={props.onDismiss}
      style={{
        position: "absolute",
        top: props.topInset + 8,
        left: props.horizontalPadding,
        right: props.horizontalPadding,
        zIndex: 10,
      }}
    >
      <ErrorBanner message={props.message} />
    </Pressable>
  );
}

export function ThreadFeedOlderHistoryHeader(props: {
  readonly hasOlderHistory?: boolean;
  readonly olderHistoryMessageCount?: number;
  readonly olderHistoryLoading?: boolean;
  readonly onLoadOlderHistory?: () => void;
  readonly usesNativeAutomaticInsets: boolean;
  readonly topContentInset: number;
}) {
  if (props.hasOlderHistory === true) {
    return (
      <View
        className="items-center pb-3"
        style={{
          paddingTop: props.usesNativeAutomaticInsets ? 12 : props.topContentInset + 12,
        }}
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
    );
  }

  if (props.usesNativeAutomaticInsets) {
    return null;
  }

  return <View style={{ height: props.topContentInset }} />;
}
