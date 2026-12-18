import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Pressable, type GestureResponderEvent } from "react-native";

import { cn } from "../lib/cn";
import { AppText as Text } from "./AppText";
import {
  createRevealGenerationGuard,
  formatRedactedSensitivePlaceholder,
} from "./redactedSensitiveText.logic";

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
  const revealGuardRef = useRef<ReturnType<typeof createRevealGenerationGuard> | null>(null);
  if (revealGuardRef.current === null) {
    revealGuardRef.current = createRevealGenerationGuard();
  }
  const value = props.value?.trim() ?? "";

  // Re-redact and invalidate any in-flight native confirmation whenever the
  // underlying value changes so tapping Reveal on a stale dialog never uncensors
  // a different account or host.
  useEffect(() => {
    revealGuardRef.current?.invalidate();
    setRevealed(false);
  }, [value]);

  useEffect(
    () => () => {
      revealGuardRef.current?.invalidate();
    },
    [],
  );

  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      if (props.stopPropagation) {
        event.stopPropagation();
      }
      if (revealed) {
        revealGuardRef.current?.invalidate();
        setRevealed(false);
        return;
      }
      const guard = revealGuardRef.current;
      if (!guard) return;
      const generation = guard.begin();
      Alert.alert(
        "Reveal sensitive information?",
        props.confirmationMessage ?? DEFAULT_REVEAL_CONFIRMATION,
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Reveal",
            onPress: () => {
              if (guard.isCurrent(generation)) {
                setRevealed(true);
              }
            },
          },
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
      hitSlop={{ top: 14, bottom: 14, left: 8, right: 8 }}
      onPress={handlePress}
      className="self-start active:opacity-70"
    >
      <Text
        className={cn("font-mono text-xs text-foreground-muted", props.className)}
        numberOfLines={props.numberOfLines ?? 1}
        selectable={revealed}
      >
        {revealed ? value : redacted}
      </Text>
    </Pressable>
  );
}
