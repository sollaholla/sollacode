import { Pressable, View } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";

import { SymbolView } from "../../components/AppSymbol";
import {
  ComposerToolbarButton,
  ComposerToolbarRow,
  ComposerToolbarScroller,
} from "../../components/ComposerToolbarTrigger";
import { GlassSurface } from "../../components/GlassSurface";
import type { TerminalTheme } from "./terminalTheme";

export const TERMINAL_ACCESSORY_HEIGHT = 52;

export type PendingModifier = "ctrl" | "meta";
export type HostPlatform = "mac" | "linux" | "windows" | "unknown";

export type TerminalToolbarAction =
  | { readonly kind: "send"; readonly key: string; readonly label: string; readonly data: string }
  | { readonly kind: "clear"; readonly key: string; readonly label: string }
  | {
      readonly kind: "modifier";
      readonly key: string;
      readonly label: string;
      readonly modifier: PendingModifier;
    };

export function inferHostPlatform(environmentLabel: string | null): HostPlatform {
  const value = environmentLabel?.toLowerCase() ?? "";
  if (
    value.includes("mac") ||
    value.includes("macbook") ||
    value.includes("mac mini") ||
    value.includes("imac") ||
    value.includes("darwin")
  ) {
    return "mac";
  }
  if (value.includes("windows") || value.includes("win")) {
    return "windows";
  }
  if (value.includes("linux") || value.includes("ubuntu") || value.includes("debian")) {
    return "linux";
  }

  return "unknown";
}

export function applyCtrlModifier(input: string): string {
  const firstCharacter = input[0];
  if (!firstCharacter) {
    return input;
  }

  const lowerCharacter = firstCharacter.toLowerCase();
  if (lowerCharacter >= "a" && lowerCharacter <= "z") {
    return String.fromCharCode(lowerCharacter.charCodeAt(0) - 96);
  }

  if (firstCharacter === "@") return "\u0000";
  if (firstCharacter === "[") return "\u001b";
  if (firstCharacter === "\\") return "\u001c";
  if (firstCharacter === "]") return "\u001d";
  if (firstCharacter === "^") return "\u001e";
  if (firstCharacter === "_") return "\u001f";
  if (firstCharacter === "?") return "\u007f";

  return input;
}

export function buildTerminalToolbarActions(
  hostPlatform: HostPlatform,
): ReadonlyArray<TerminalToolbarAction> {
  const modifierActions: ReadonlyArray<TerminalToolbarAction> =
    hostPlatform === "mac"
      ? [
          { kind: "modifier", key: "cmd", label: "cmd", modifier: "meta" },
          { kind: "modifier", key: "ctrl", label: "ctrl", modifier: "ctrl" },
        ]
      : [
          { kind: "modifier", key: "ctrl", label: "ctrl", modifier: "ctrl" },
          { kind: "modifier", key: "alt", label: "alt", modifier: "meta" },
        ];

  return [
    { kind: "send", key: "esc", label: "esc", data: "\u001b" },
    ...modifierActions,
    { kind: "send", key: "tab", label: "tab", data: "\t" },
    { kind: "clear", key: "clear", label: "clear" },
    { kind: "send", key: "up", label: "↑", data: "\u001b[A" },
    { kind: "send", key: "down", label: "↓", data: "\u001b[B" },
    { kind: "send", key: "left", label: "←", data: "\u001b[D" },
    { kind: "send", key: "right", label: "→", data: "\u001b[C" },
    { kind: "send", key: "tilde", label: "~", data: "~" },
    { kind: "send", key: "pipe", label: "|", data: "|" },
    { kind: "send", key: "slash", label: "/", data: "/" },
    { kind: "send", key: "dash", label: "-", data: "-" },
  ];
}

export function ThreadTerminalKeyboardAccessory(props: {
  readonly isAccessoryVisible: boolean;
  readonly isKeyboardVisible: boolean;
  readonly pendingModifier: PendingModifier | null;
  readonly terminalTheme: TerminalTheme;
  readonly terminalToolbarActions: ReadonlyArray<TerminalToolbarAction>;
  readonly onToolbarActionPress: (action: TerminalToolbarAction) => void;
  readonly onDismissKeyboard: () => void;
  readonly onShowKeyboard: () => void;
}) {
  if (props.isAccessoryVisible) {
    return (
      <KeyboardStickyView
        style={{ position: "absolute", bottom: 0, left: 0, right: 0 }}
        offset={{ closed: 0, opened: 0 }}
      >
        <View
          className="border-t"
          style={{
            backgroundColor: props.terminalTheme.background,
            borderTopColor: props.terminalTheme.border,
            minHeight: TERMINAL_ACCESSORY_HEIGHT,
          }}
        >
          <ComposerToolbarRow paddingBottom={4} paddingHorizontal={8} paddingTop={4}>
            <ComposerToolbarScroller
              contentPaddingRight={2}
              fadeOpaque={props.terminalTheme.background}
              fadeTransparent={`${props.terminalTheme.background}00`}
            >
              {props.terminalToolbarActions.map((action) => {
                const active =
                  action.kind === "modifier" && props.pendingModifier === action.modifier;

                return (
                  <ComposerToolbarButton
                    key={action.key}
                    active={active}
                    label={action.label}
                    maxWidth={120}
                    minWidth={action.label.length > 1 ? 56 : 44}
                    onPress={() => props.onToolbarActionPress(action)}
                    showChevron={false}
                    textTransform={
                      action.kind === "modifier" || action.kind === "clear" ? "uppercase" : "none"
                    }
                  />
                );
              })}
            </ComposerToolbarScroller>
            <ComposerToolbarButton
              accessibilityLabel="Dismiss keyboard"
              icon={{ ios: "keyboard.chevron.compact.down", android: "keyboard_hide" }}
              onPress={props.onDismissKeyboard}
              showChevron={false}
            />
          </ComposerToolbarRow>
        </View>
      </KeyboardStickyView>
    );
  }

  if (!props.isKeyboardVisible) {
    return (
      <Pressable
        accessibilityLabel="Show keyboard"
        accessibilityRole="button"
        onPress={props.onShowKeyboard}
        style={({ pressed }) => ({
          bottom: 16,
          borderRadius: 28,
          opacity: pressed ? 0.72 : 1,
          position: "absolute",
          right: 16,
        })}
      >
        <GlassSurface
          chrome="none"
          glassEffectStyle="regular"
          tintColor="transparent"
          style={{
            alignItems: "center",
            borderRadius: 24,
            height: 48,
            justifyContent: "center",
            width: 48,
          }}
          pointerEvents="none"
        >
          <SymbolView
            name={{ ios: "keyboard", android: "keyboard" }}
            size={20}
            tintColor={props.terminalTheme.foreground}
            type="monochrome"
          />
        </GlassSurface>
      </Pressable>
    );
  }

  return null;
}
