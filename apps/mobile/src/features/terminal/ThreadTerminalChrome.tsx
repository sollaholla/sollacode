import type { MenuAction } from "@react-native-menu/menu";
import { useCallback, useMemo } from "react";
import { Platform, Pressable, ScrollView, Text, View } from "react-native";

import { AndroidHeaderIconButton, AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { ControlPillMenu } from "../../components/ControlPill";
import {
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  TERMINAL_FONT_SIZE_STEP,
} from "../../lib/appearancePreferences";
import { NativeHeaderToolbar, NativeStackScreenOptions } from "../../native/StackHeader";
import { basename, getTerminalStatusLabel, type TerminalMenuSession } from "./terminalMenu";

export function ThreadTerminalHeaderChrome(props: {
  readonly headerSubtitle: string;
  readonly usesNativeHeaderGlass: boolean;
  readonly isEnvironmentReady: boolean;
  readonly canGoBack: boolean;
  readonly onGoBack: () => void;
  readonly fontSize: number;
  readonly workspaceRoot: string;
  readonly terminalId: string;
  readonly terminalStatus: TerminalMenuSession["status"];
  readonly hasRunningSubprocess: boolean;
  readonly working: boolean;
  readonly terminalMenuSessions: ReadonlyArray<TerminalMenuSession>;
  readonly onDecreaseFontSize: () => void;
  readonly onIncreaseFontSize: () => void;
  readonly onSelectTerminal: (nextTerminalId: string) => void;
  readonly onOpenNewTerminal: () => void;
}) {
  const {
    fontSize,
    onDecreaseFontSize,
    onIncreaseFontSize,
    onOpenNewTerminal,
    onSelectTerminal,
    terminalId,
    terminalMenuSessions,
    workspaceRoot,
  } = props;

  // Android mirror of the iOS NativeHeaderToolbar terminal menu below: text
  // size, session switching, and "Open new terminal", rendered through the
  // token-styled anchored menu (the native header items are iOS-only).
  const androidTerminalMenuActions = useMemo<MenuAction[]>(
    () => [
      {
        id: "text-size",
        title: "Text size",
        subactions: [
          {
            id: "font-decrease",
            title: `A- ${Math.max(MIN_TERMINAL_FONT_SIZE, fontSize - TERMINAL_FONT_SIZE_STEP).toFixed(1)} pt`,
            attributes: fontSize <= MIN_TERMINAL_FONT_SIZE ? { disabled: true } : undefined,
          },
          {
            id: "font-increase",
            title: `A+ ${Math.min(MAX_TERMINAL_FONT_SIZE, fontSize + TERMINAL_FONT_SIZE_STEP).toFixed(1)} pt`,
            attributes: fontSize >= MAX_TERMINAL_FONT_SIZE ? { disabled: true } : undefined,
          },
        ],
      },
      ...terminalMenuSessions.map(
        (session): MenuAction => ({
          id: `terminal-session:${session.terminalId}`,
          title: session.displayLabel,
          subtitle: [
            getTerminalStatusLabel({
              status: session.status,
              working: session.working,
            }),
            basename(session.cwd),
          ]
            .filter(Boolean)
            .join(" · "),
          state: session.terminalId === terminalId ? ("on" as const) : undefined,
        }),
      ),
      {
        id: "terminal-new",
        title: "Open new terminal",
        image: "plus",
        subtitle: `Start another shell in ${basename(workspaceRoot) ?? "this workspace"}`,
      },
    ],
    [fontSize, terminalId, terminalMenuSessions, workspaceRoot],
  );

  const handleAndroidTerminalMenuAction = useCallback(
    (event: { nativeEvent: { event: string } }) => {
      const id = event.nativeEvent.event;
      if (id === "font-decrease") {
        onDecreaseFontSize();
        return;
      }
      if (id === "font-increase") {
        onIncreaseFontSize();
        return;
      }
      if (id === "terminal-new") {
        onOpenNewTerminal();
        return;
      }
      if (id.startsWith("terminal-session:")) {
        onSelectTerminal(id.slice("terminal-session:".length));
      }
    },
    [onDecreaseFontSize, onIncreaseFontSize, onOpenNewTerminal, onSelectTerminal],
  );

  return (
    <>
      <NativeStackScreenOptions
        options={{
          // Static header config lives in Stack.tsx (SOLID_HEADER_OPTIONS — the pty
          // scrolls internally, nothing for glass to sample). Default title/subtitle
          // styling, like every other page.
          // Android draws its own in-flow header (AndroidScreenHeader below);
          // the native stack header stays iOS-only.
          headerShown: Platform.OS !== "android",
          title: "Terminal",
          unstable_headerSubtitle:
            props.usesNativeHeaderGlass && props.headerSubtitle.length > 0
              ? props.headerSubtitle
              : undefined,
        }}
      />

      {Platform.OS === "android" ? (
        <AndroidScreenHeader
          title="Terminal"
          subtitle={props.headerSubtitle}
          onBack={props.canGoBack ? props.onGoBack : undefined}
          trailing={
            <>
              {props.isEnvironmentReady ? (
                <ControlPillMenu
                  actions={androidTerminalMenuActions}
                  isAnchoredToRight
                  title={getTerminalStatusLabel({
                    status: props.terminalStatus,
                    hasRunningSubprocess: props.hasRunningSubprocess,
                    working: props.working,
                  })}
                  onPressAction={handleAndroidTerminalMenuAction}
                >
                  <AndroidHeaderIconButton accessibilityLabel="Terminal options" icon="terminal" />
                </ControlPillMenu>
              ) : null}
            </>
          }
        />
      ) : null}

      {props.isEnvironmentReady ? (
        <NativeHeaderToolbar placement="right">
          <NativeHeaderToolbar.Menu icon="terminal" title="Terminal options" separateBackground>
            <NativeHeaderToolbar.Label>
              {getTerminalStatusLabel({
                status: props.terminalStatus,
                hasRunningSubprocess: props.hasRunningSubprocess,
                working: props.working,
              })}
            </NativeHeaderToolbar.Label>
            <NativeHeaderToolbar.Menu icon="textformat.size" inline title="Text size">
              <NativeHeaderToolbar.Label>Text size</NativeHeaderToolbar.Label>
              <NativeHeaderToolbar.MenuAction
                disabled={fontSize <= MIN_TERMINAL_FONT_SIZE}
                discoverabilityLabel="Decrease terminal text size"
                onPress={onDecreaseFontSize}
              >
                <NativeHeaderToolbar.Label>{`A- ${Math.max(MIN_TERMINAL_FONT_SIZE, fontSize - TERMINAL_FONT_SIZE_STEP).toFixed(1)} pt`}</NativeHeaderToolbar.Label>
              </NativeHeaderToolbar.MenuAction>
              <NativeHeaderToolbar.MenuAction
                disabled={fontSize >= MAX_TERMINAL_FONT_SIZE}
                discoverabilityLabel="Increase terminal text size"
                onPress={onIncreaseFontSize}
              >
                <NativeHeaderToolbar.Label>{`A+ ${Math.min(MAX_TERMINAL_FONT_SIZE, fontSize + TERMINAL_FONT_SIZE_STEP).toFixed(1)} pt`}</NativeHeaderToolbar.Label>
              </NativeHeaderToolbar.MenuAction>
            </NativeHeaderToolbar.Menu>
            {terminalMenuSessions.map((session) => (
              <NativeHeaderToolbar.MenuAction
                key={session.terminalId}
                icon={session.terminalId === terminalId ? "checkmark" : "terminal"}
                onPress={() => onSelectTerminal(session.terminalId)}
                subtitle={[
                  getTerminalStatusLabel({
                    status: session.status,
                    working: session.working,
                  }),
                  basename(session.cwd),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              >
                <NativeHeaderToolbar.Label>{session.displayLabel}</NativeHeaderToolbar.Label>
              </NativeHeaderToolbar.MenuAction>
            ))}
            <NativeHeaderToolbar.MenuAction
              icon="plus"
              onPress={onOpenNewTerminal}
              subtitle={`Start another shell in ${basename(workspaceRoot) ?? "this workspace"}`}
            >
              <NativeHeaderToolbar.Label>Open new terminal</NativeHeaderToolbar.Label>
            </NativeHeaderToolbar.MenuAction>
          </NativeHeaderToolbar.Menu>
        </NativeHeaderToolbar>
      ) : null}
    </>
  );
}

export function ThreadTerminalSessionTabs(props: {
  readonly sessions: ReadonlyArray<TerminalMenuSession>;
  readonly activeTerminalId: string;
  readonly onSelectTerminal: (nextTerminalId: string) => void;
}) {
  if (props.sessions.length <= 1) {
    return null;
  }

  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false}>
      <View className="flex-row items-center gap-1.5 px-2 py-1.5">
        {props.sessions.map((session) => {
          const isActive = session.terminalId === props.activeTerminalId;
          return (
            <Pressable
              key={session.terminalId}
              accessibilityRole="tab"
              accessibilityState={{ selected: isActive }}
              hitSlop={{ top: 10, bottom: 10, left: 4, right: 4 }}
              onPress={() => props.onSelectTerminal(session.terminalId)}
              className={`flex-row items-center rounded-full border px-3 py-1 ${
                isActive ? "border-foreground bg-foreground/10" : "border-border"
              }`}
            >
              <Text className={`text-xs ${isActive ? "text-foreground" : "text-foreground-muted"}`}>
                {session.displayLabel}
              </Text>
              {session.working ? (
                <View
                  accessibilityLabel="Working"
                  className="ml-1.5 size-1.5 rounded-full bg-sky-500"
                />
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </ScrollView>
  );
}
