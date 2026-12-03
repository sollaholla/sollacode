import type { ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/AppText";

export function SettingsSection(props: {
  readonly title: string;
  readonly children: ReactNode;
  /** Force the grouped card background; Android otherwise lists options flat. */
  readonly card?: boolean;
}) {
  return (
    <View className="gap-1.5">
      <Text className="px-2 text-xs font-t3-bold uppercase tracking-[0.6px] text-foreground-muted">
        {props.title}
      </Text>
      <View
        className={
          props.card
            ? "overflow-hidden rounded-[20px] border border-border border-continuous bg-card"
            : "overflow-hidden rounded-[20px] border border-border border-continuous bg-card android:border-transparent android:bg-transparent"
        }
      >
        {props.children}
      </View>
    </View>
  );
}
