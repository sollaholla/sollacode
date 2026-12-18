import { DEFAULT_TERMINAL_ID, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useFocusEffect, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, View, useColorScheme } from "react-native";
import {
  KeyboardController,
  KeyboardEvents,
  useKeyboardState,
} from "react-native-keyboard-controller";

import { EmptyState } from "../../components/EmptyState";
import { LoadingScreen } from "../../components/LoadingScreen";
import { environmentCatalog } from "../../connection/catalog";
import { useLatestRef } from "../../hooks/useLatestRef";
import { stepTerminalFontSize } from "../../lib/appearancePreferences";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectedThreadDetail } from "../../state/use-thread-detail";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useWorkspaceState } from "../../state/workspace";
import { EnvironmentConnectionNotice } from "../connection/EnvironmentConnectionNotice";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { TerminalSurface } from "./NativeTerminalSurface";
import { getPierreTerminalTheme } from "./terminalTheme";
import { ThreadTerminalHeaderChrome, ThreadTerminalSessionTabs } from "./ThreadTerminalChrome";
import {
  applyCtrlModifier,
  buildTerminalToolbarActions,
  inferHostPlatform,
  TERMINAL_ACCESSORY_HEIGHT,
  ThreadTerminalKeyboardAccessory,
  type PendingModifier,
  type TerminalToolbarAction,
} from "./ThreadTerminalKeyboardAccessory";
import { firstRouteParam, useThreadTerminalSession } from "./useThreadTerminalSession";

const SHOWCASE_ENABLED = process.env.EXPO_PUBLIC_SHOWCASE === "1";

type ThreadTerminalRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  readonly terminalId?: string;
}>;

export function ThreadTerminalRouteScreen(props: ThreadTerminalRouteScreenProps) {
  const navigation = useNavigation();
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, "environment retry");
  const appearanceScheme = useColorScheme() === "light" ? "light" : "dark";
  const { state: workspaceState } = useWorkspaceState();
  const { panes, setPrimarySidebarVisible } = useAdaptiveWorkspaceLayout();
  const params = props.route.params;
  const { selectedThread, selectedThreadProject, selectedEnvironmentConnection } =
    useThreadSelection();
  const selectedThreadDetail = useSelectedThreadDetail();
  const routeEnvironmentIdRaw = firstRouteParam(params.environmentId);
  const routeThreadIdRaw = firstRouteParam(params.threadId);
  const routeEnvironmentId = routeEnvironmentIdRaw
    ? EnvironmentId.make(routeEnvironmentIdRaw)
    : null;
  const routeThreadId = routeThreadIdRaw ? ThreadId.make(routeThreadIdRaw) : null;
  const environment = useEnvironmentPresentation(routeEnvironmentId);
  const isEnvironmentReady = environment.presentation?.connection.phase === "connected";
  const requestedTerminalId = firstRouteParam(params.terminalId);
  const terminalId = requestedTerminalId ?? DEFAULT_TERMINAL_ID;
  const {
    isReady: hasResolvedFontPreference,
    appearance,
    setTerminalFontSize,
  } = useAppearancePreferences();
  const fontSize = appearance.terminalFontSize;

  const {
    terminal,
    terminalKey,
    terminalSurfaceBuffer,
    isRunning,
    terminalMenuSessions,
    writeInput,
    clearTerminalSession,
    handleResize,
    handleSelectTerminal,
    handleOpenNewTerminal,
  } = useThreadTerminalSession({
    routeEnvironmentId,
    routeThreadId,
    requestedTerminalId,
    terminalId,
    selectedThread,
    selectedThreadProject,
    selectedThreadDetailWorktreePath: selectedThreadDetail?.worktreePath ?? null,
    isEnvironmentReady,
    hasResolvedFontPreference,
    fontSize,
  });

  const [keyboardFocusRequest, setKeyboardFocusRequest] = useState(0);
  const [isAccessoryDismissed, setIsAccessoryDismissed] = useState(false);
  const [pendingModifierState, setPendingModifierState] = useState<{
    readonly terminalId: string;
    readonly value: PendingModifier | null;
  }>({
    terminalId,
    value: null,
  });

  const hostPlatform = useMemo(
    () => inferHostPlatform(selectedEnvironmentConnection?.environmentLabel ?? null),
    [selectedEnvironmentConnection?.environmentLabel],
  );
  const terminalTheme = getPierreTerminalTheme(appearanceScheme);
  const usesNativeHeaderGlass = Platform.OS === "ios";
  const pendingModifier =
    pendingModifierState.terminalId === terminalId ? pendingModifierState.value : null;
  const headerSubtitle = selectedThreadProject?.title ?? "";
  const terminalToolbarActions = useMemo(
    () => buildTerminalToolbarActions(hostPlatform),
    [hostPlatform],
  );
  const keyboardState = useKeyboardState((state) => ({
    height: state.height,
    isVisible: state.isVisible,
  }));
  const isAccessoryVisible = keyboardState.isVisible && !isAccessoryDismissed;
  const terminalBottomInset =
    (keyboardState.isVisible ? keyboardState.height : 0) +
    (isAccessoryVisible ? TERMINAL_ACCESSORY_HEIGHT : 0);

  useEffect(() => {
    const keyboardWillShow = KeyboardEvents.addListener("keyboardWillShow", () => {
      setIsAccessoryDismissed(false);
    });
    const keyboardWillHide = KeyboardEvents.addListener("keyboardWillHide", () => {
      setIsAccessoryDismissed(true);
    });

    return () => {
      keyboardWillShow.remove();
      keyboardWillHide.remove();
    };
  }, []);

  // Mobile terminal is always fullscreen: hide the thread-list sidebar
  // while this screen is focused and restore the previous value on blur.
  // Web/desktop keep their split/panel workspace untouched.
  const sidebarVisibleRef = useLatestRef(panes.primarySidebarVisible);
  const sidebarRestoreRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      sidebarRestoreRef.current = sidebarVisibleRef.current;
      if (sidebarVisibleRef.current) {
        setPrimarySidebarVisible(false);
      }
      return () => {
        if (sidebarRestoreRef.current) {
          sidebarRestoreRef.current = false;
          setPrimarySidebarVisible(true);
        }
      };
    }, [setPrimarySidebarVisible]),
  );

  const handleInput = useCallback(
    (data: string) => {
      if (data.length === 0) {
        return;
      }

      if (pendingModifier === "ctrl") {
        setPendingModifierState({ terminalId, value: null });
        writeInput(applyCtrlModifier(data));
      } else if (pendingModifier === "meta") {
        setPendingModifierState({ terminalId, value: null });
        writeInput(`\u001b${data}`);
      } else {
        writeInput(data);
      }
    },
    [pendingModifier, terminalId, writeInput],
  );

  const handleDecreaseFontSize = useCallback(() => {
    setTerminalFontSize(stepTerminalFontSize(fontSize, -1));
  }, [fontSize, setTerminalFontSize]);

  const handleIncreaseFontSize = useCallback(() => {
    setTerminalFontSize(stepTerminalFontSize(fontSize, 1));
  }, [fontSize, setTerminalFontSize]);

  const handleClearTerminal = useCallback(() => {
    if (!selectedThread) {
      return;
    }

    setPendingModifierState({ terminalId, value: null });
    clearTerminalSession();
  }, [clearTerminalSession, selectedThread, terminalId]);

  const handleToolbarActionPress = useCallback(
    (action: TerminalToolbarAction) => {
      if (action.kind === "modifier") {
        setPendingModifierState((current) => ({
          terminalId,
          value:
            (current.terminalId === terminalId ? current.value : null) === action.modifier
              ? null
              : action.modifier,
        }));
        return;
      }

      if (action.kind === "clear") {
        handleClearTerminal();
        return;
      }

      setPendingModifierState({ terminalId, value: null });
      if (pendingModifier === "ctrl") {
        writeInput(applyCtrlModifier(action.data));
      } else if (pendingModifier === "meta") {
        writeInput(`\u001b${action.data}`);
      } else {
        writeInput(action.data);
      }
    },
    [handleClearTerminal, pendingModifier, terminalId, writeInput],
  );

  const handleDismissKeyboard = useCallback(() => {
    setIsAccessoryDismissed(true);
    void KeyboardController.dismiss();
  }, []);

  const handleShowKeyboard = useCallback(() => {
    setKeyboardFocusRequest((current) => current + 1);
  }, []);

  const handleRetryEnvironment = useCallback(() => {
    if (routeEnvironmentId !== null) {
      void retryEnvironment(routeEnvironmentId);
    }
  }, [retryEnvironment, routeEnvironmentId]);

  const handleGoBack = useCallback(() => {
    navigation.goBack();
  }, [navigation]);

  if (!selectedThread) {
    if (workspaceState.isLoadingConnections) {
      return <LoadingScreen message="Opening terminal…" />;
    }

    return (
      <View className="flex-1 bg-screen">
        <EmptyState
          title="Thread unavailable"
          detail="This terminal route needs an active thread and workspace."
        />
      </View>
    );
  }

  if (!selectedThreadProject?.workspaceRoot) {
    return (
      <View className="flex-1 bg-screen">
        <EmptyState
          title="Terminal unavailable"
          detail="This thread does not have a workspace root yet, so there is nowhere to open a shell."
        />
      </View>
    );
  }

  if (!environment.isReady && environment.presentation === null) {
    return <LoadingScreen message="Opening terminal…" />;
  }

  return (
    <>
      <ThreadTerminalHeaderChrome
        canGoBack={navigation.canGoBack()}
        fontSize={fontSize}
        hasRunningSubprocess={terminal.hasRunningSubprocess}
        headerSubtitle={headerSubtitle}
        isEnvironmentReady={isEnvironmentReady}
        onDecreaseFontSize={handleDecreaseFontSize}
        onGoBack={handleGoBack}
        onIncreaseFontSize={handleIncreaseFontSize}
        onOpenNewTerminal={handleOpenNewTerminal}
        onSelectTerminal={handleSelectTerminal}
        terminalId={terminalId}
        terminalMenuSessions={terminalMenuSessions}
        terminalStatus={terminal.status}
        usesNativeHeaderGlass={usesNativeHeaderGlass}
        working={terminal.working}
        workspaceRoot={selectedThreadProject.workspaceRoot}
      />

      <View className="flex-1" style={{ backgroundColor: terminalTheme.background }}>
        {!isEnvironmentReady ? (
          <EnvironmentConnectionNotice
            environmentLabel={
              environment.presentation?.entry.target.label ??
              selectedEnvironmentConnection?.environmentLabel ??
              "Environment"
            }
            connection={
              environment.presentation?.connection ?? {
                phase: "available",
                error: null,
                traceId: null,
              }
            }
            resourceName="terminal"
            onRetry={handleRetryEnvironment}
          />
        ) : (
          <>
            <ThreadTerminalSessionTabs
              activeTerminalId={terminalId}
              onSelectTerminal={handleSelectTerminal}
              sessions={terminalMenuSessions}
            />
            <View className="flex-1" style={{ paddingBottom: terminalBottomInset }}>
              <TerminalSurface
                autoFocus={!SHOWCASE_ENABLED}
                buffer={terminalSurfaceBuffer}
                fontSize={fontSize}
                isRunning={isRunning}
                keyboardFocusRequest={keyboardFocusRequest}
                onInput={handleInput}
                onResize={handleResize}
                style={{ flex: 1 }}
                terminalKey={terminalKey}
              />
            </View>

            <ThreadTerminalKeyboardAccessory
              isAccessoryVisible={isAccessoryVisible}
              isKeyboardVisible={keyboardState.isVisible}
              onDismissKeyboard={handleDismissKeyboard}
              onShowKeyboard={handleShowKeyboard}
              onToolbarActionPress={handleToolbarActionPress}
              pendingModifier={pendingModifier}
              terminalTheme={terminalTheme}
              terminalToolbarActions={terminalToolbarActions}
            />
          </>
        )}
      </View>
    </>
  );
}
