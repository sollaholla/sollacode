import { useCallback, useEffect, useState } from "react";
import { Alert, Pressable, type GestureResponderEvent } from "react-native";

import { cn } from "../lib/cn";
import { AppText as Text } from "./AppText";
import { formatRedactedSensitivePlaceholder } from "./redactedSensitiveText.logic";

const DEFAULT_REVEAL_CONFIRMATION =
  "Reveal this sensitive information? Make sure nobody else can see your screen.";

/**
 * Redacts private host addresses, IP addresses, and emails on screen until the
 * user explicitly confirms reveal via a native confirmation dialog.
 */
export function RedactedSensitiveText(props: {
  readonly value: string | null | undefined;
  readonly accessibilityLabel: string;
  readonly confirmationMessage?: string;
  readonly className?: string;
  readonly numberOfLines?: number;
  readonly stopPropagation?: boolean;
}) {
  const [revealed, setRevealed] = useState(false);
  const value = props.value?.trim() ?? "";

  useEffect(() => {
    setRevealed(false);
  }, [value]);

  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      if (props.stopPropagation) {
        event.stopPropagation();
      }
      if (revealed) {
        setRevealed(false);
        return;
      }
      Alert.alert(
        "Reveal sensitive information?",
        props.confirmationMessage ?? DEFAULT_REVEAL_CONFIRMATION,
        [
          { text: "Cancel", style: "cancel" },
          { text: "Reveal", onPress: () => setRevealed(true) },
        ],
      );
    },
    [props.confirmationMessage, props.stopPropagation, revealed],
  );

  if (value.length === 0) return null;

  const redacted = formatRedactedSensitivePlaceholder(value);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={
        revealed
          ? "Double tap to hide sensitive information"
          : "Double tap to reveal sensitive information"
      }
      accessibilityState={{ expanded: revealed }}
      hitSlop={8}
      onPress={handlePress}
      className="self-start active:opacity-70"
    >
      <Text
        className={cn(
          "font-mono text-xs text-foreground-muted",
          !revealed && "opacity-75",
          props.className,
        )}
        numberOfLines={props.numberOfLines ?? 1}
        selectable={revealed}
      >
        {revealed ? value : redacted}
      </Text>
    </Pressable>
  );
}
