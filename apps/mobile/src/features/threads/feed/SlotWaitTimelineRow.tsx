import { unnamedSlotHolderCount } from "@t3tools/client-runtime/state/slot-wait";
import type {
  EnvironmentId,
  OrchestrationThreadSlotWait,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { memo, useMemo } from "react";
import { type ColorValue, Pressable, View } from "react-native";

import { SymbolView } from "../../../components/AppSymbol";
import { AppText as Text } from "../../../components/AppText";
import { useThreadTitle } from "../../../state/entities";

const HOLDER_CLASS_NAME = "max-w-full shrink rounded-md border border-border px-1.5 py-0.5";

/** One chat that holds a slot. It follows that chat's title and nothing else. */
function SlotHolder(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpen: (threadRef: ScopedThreadRef) => void;
}) {
  const { environmentId, threadId } = props;
  const threadRef = useMemo(() => ({ environmentId, threadId }), [environmentId, threadId]);
  const title = useThreadTitle(threadRef);
  // A chat this client does not list, such as one archived a moment ago.
  if (title === null) {
    return (
      <View className={HOLDER_CLASS_NAME}>
        <Text className="text-xs text-foreground-muted">Another chat</Text>
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`Open ${title}`}
      hitSlop={4}
      onPress={() => props.onOpen(threadRef)}
      className={`${HOLDER_CLASS_NAME} active:opacity-60`}
    >
      <Text className="text-xs text-foreground" numberOfLines={1}>
        {title}
      </Text>
    </Pressable>
  );
}

/**
 * The chat's status row while the server's own limits hold its next turn: which
 * limit, and the chats that fill it. Nothing runs, so nothing on it moves.
 */
export const SlotWaitTimelineRow = memo(function SlotWaitTimelineRow(props: {
  readonly environmentId: EnvironmentId;
  readonly iconColor: ColorValue;
  readonly label: string;
  /** Null from a server that does not say who holds the slots. */
  readonly wait: OrchestrationThreadSlotWait | null;
  readonly onOpenChat: (threadRef: ScopedThreadRef) => void;
}) {
  const holderThreadIds = props.wait?.holderThreadIds ?? [];
  const unnamed = props.wait === null ? 0 : unnamedSlotHolderCount(props.wait);
  return (
    <View className="mb-2.5 flex-row items-start gap-2 px-1.5 py-0.5">
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <SymbolView
          name={{ ios: "hourglass", android: "hourglass_empty" }}
          size={14}
          tintColor={props.iconColor}
          type="monochrome"
        />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <Text className="font-t3-medium text-xs text-foreground-muted">{props.label}</Text>
        {holderThreadIds.length > 0 ? (
          <View className="flex-row flex-wrap items-center gap-1.5">
            <Text className="text-xs text-foreground-muted">In use by</Text>
            {holderThreadIds.map((threadId) => (
              <SlotHolder
                key={threadId}
                environmentId={props.environmentId}
                threadId={threadId}
                onOpen={props.onOpenChat}
              />
            ))}
            {unnamed > 0 ? (
              <Text className="text-xs text-foreground-muted">and {unnamed} more</Text>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
});
