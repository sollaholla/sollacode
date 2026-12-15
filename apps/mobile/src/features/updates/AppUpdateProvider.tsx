import * as Updates from "expo-updates";
import {
  createContext,
  use,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PropsWithChildren,
} from "react";
import { Alert, AppState, type AppStateStatus } from "react-native";

import {
  createAppUpdateController,
  shouldCheckUpdatesOnMount,
  shouldRunAutomaticUpdateChecks,
  type AppUpdateController,
  type AppUpdateError,
  type AppUpdateSnapshot,
  type AppUpdatesAdapter,
  type NativeUpdateInfo,
  type NativeUpdatesSnapshot,
} from "./appUpdateModel";

export interface AppUpdateContextValue {
  readonly snapshot: AppUpdateSnapshot;
  readonly checkAndApplyManualUpdate: () => Promise<void>;
  readonly applyPendingUpdate: () => Promise<void>;
  readonly dismissPrompt: () => void;
}

const DEFAULT_SNAPSHOT: AppUpdateSnapshot = {
  isEnabled: false,
  phase: "idle",
  pendingTarget: null,
  availableTarget: null,
  dismissedPromptKey: null,
  showPromptBanner: false,
  busy: false,
  runningBundleLabel: null,
};

const AppUpdateContext = createContext<AppUpdateContextValue>({
  snapshot: DEFAULT_SNAPSHOT,
  checkAndApplyManualUpdate: async () => undefined,
  applyPendingUpdate: async () => undefined,
  dismissPrompt: () => undefined,
});

function toNativeUpdateInfo(info: Updates.UpdateInfo | undefined): NativeUpdateInfo | undefined {
  if (!info) return undefined;
  return info.type === Updates.UpdateInfoType.ROLLBACK
    ? { type: "rollback" }
    : { type: "new", updateId: info.updateId };
}

function toNativeUpdatesSnapshot(updates: Updates.UseUpdatesReturnType): NativeUpdatesSnapshot {
  return {
    isEnabled: Updates.isEnabled,
    isEmbeddedLaunch: updates.currentlyRunning.isEmbeddedLaunch,
    runningUpdateId: updates.currentlyRunning.updateId ?? Updates.updateId ?? null,
    isStartupProcedureRunning: updates.isStartupProcedureRunning,
    isChecking: updates.isChecking,
    isDownloading: updates.isDownloading,
    isRestarting: updates.isRestarting,
    isUpdateAvailable: updates.isUpdateAvailable,
    isUpdatePending: updates.isUpdatePending,
    availableUpdate: toNativeUpdateInfo(updates.availableUpdate),
    downloadedUpdate: toNativeUpdateInfo(updates.downloadedUpdate),
    restartCount: updates.restartCount,
  };
}

function createExpoUpdatesAdapter(updates: Updates.UseUpdatesReturnType): AppUpdatesAdapter {
  return {
    isEnabled: Updates.isEnabled,
    isEmbeddedLaunch: updates.currentlyRunning.isEmbeddedLaunch,
    runningUpdateId: updates.currentlyRunning.updateId ?? Updates.updateId ?? null,
    checkForUpdateAsync: () => Updates.checkForUpdateAsync(),
    fetchUpdateAsync: () => Updates.fetchUpdateAsync(),
    reloadAsync: () => Updates.reloadAsync(),
  };
}

function reportUpdateError(error: AppUpdateError): void {
  console.warn(`[app-update] ${error.stage} failed`, error.cause ?? error.message);
  Alert.alert("Update failed", error.message);
}

/**
 * Coordinates OTA update discovery and application across the entire mobile app:
 * - Mirrors native `Updates.useUpdates()` into a resilient JS controller that
 *   survives post-reload observer drops and stale `initialContext` races.
 * - Triggers throttled background checks after in-app OTA reloads and on
 *   foreground resume (outside dev-client and showcase modes).
 * - Exposes shared state and actions to both the floating prompt banner and
 *   Settings -> App -> Version.
 */
export function AppUpdateProvider(props: PropsWithChildren) {
  const updates = Updates.useUpdates();
  const nativeSnapshot = useMemo(() => toNativeUpdatesSnapshot(updates), [updates]);
  const activeTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  const [controller] = useState<AppUpdateController>(() =>
    createAppUpdateController({
      adapter: createExpoUpdatesAdapter(updates),
      initialNativeSnapshot: nativeSnapshot,
      onError: reportUpdateError,
      setTimeout: (callback, ms) => {
        const handle = setTimeout(() => {
          activeTimersRef.current.delete(handle);
          callback();
        }, ms);
        activeTimersRef.current.add(handle);
        return handle;
      },
      clearTimeout: (handle) => {
        const timer = handle as ReturnType<typeof setTimeout>;
        activeTimersRef.current.delete(timer);
        clearTimeout(timer);
      },
    }),
  );

  // Sync native updates state into the controller whenever useUpdates() emits.
  useEffect(() => {
    controller.syncNativeSnapshot(nativeSnapshot);
  }, [controller, nativeSnapshot]);

  // Clear any pending timers on unmount without permanently disposing across
  // dev fast-refresh or StrictMode double-invocations.
  useEffect(
    () => () => {
      for (const timer of activeTimersRef.current) {
        clearTimeout(timer);
      }
      activeTimersRef.current.clear();
    },
    [],
  );

  const autoChecksEnabled = shouldRunAutomaticUpdateChecks({
    isEnabled: Updates.isEnabled,
    isDev: __DEV__,
    isShowcase: process.env.EXPO_PUBLIC_SHOWCASE === "1",
  });

  // `ON_LOAD` only runs on cold launch, never after `Updates.reloadAsync()`.
  // After an in-app reload (or if cold startup did not record a check), run a
  // background check on mount so subsequent OTAs remain automatically discoverable.
  const ranInitialCheckRef = useRef(false);
  useEffect(() => {
    if (!autoChecksEnabled || ranInitialCheckRef.current) {
      return;
    }
    const shouldCheckOnMount = shouldCheckUpdatesOnMount({
      restartCount: updates.restartCount,
      isRestarting: updates.isRestarting,
      isStartupProcedureRunning: updates.isStartupProcedureRunning,
      hasRecordedCheckSinceRestart: updates.lastCheckForUpdateTimeSinceRestart !== undefined,
      hasPendingUpdate: controller.getSnapshot().pendingTarget !== null,
    });
    if (!shouldCheckOnMount) {
      return;
    }
    ranInitialCheckRef.current = true;
    void controller.checkAndFetchInBackground();
  }, [
    autoChecksEnabled,
    controller,
    updates.isRestarting,
    updates.isStartupProcedureRunning,
    updates.lastCheckForUpdateTimeSinceRestart,
    updates.restartCount,
  ]);

  // Check for newer OTAs whenever the app returns to the foreground (throttled
  // inside the controller to at most once per minute).
  const previousAppStateRef = useRef<AppStateStatus>(AppState.currentState);
  useEffect(() => {
    if (!autoChecksEnabled) {
      return;
    }
    const subscription = AppState.addEventListener("change", (nextState) => {
      const previous = previousAppStateRef.current;
      previousAppStateRef.current = nextState;
      if (previous !== "active" && nextState === "active") {
        void controller.checkAndFetchInBackground();
      }
    });
    return () => subscription.remove();
  }, [autoChecksEnabled, controller]);

  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  const value = useMemo<AppUpdateContextValue>(
    () => ({
      snapshot,
      checkAndApplyManualUpdate: () => controller.checkAndApplyManualUpdate(),
      applyPendingUpdate: () => controller.applyPendingUpdate(),
      dismissPrompt: () => controller.dismissPrompt(),
    }),
    [controller, snapshot],
  );

  return <AppUpdateContext.Provider value={value}>{props.children}</AppUpdateContext.Provider>;
}

export function useAppUpdate(): AppUpdateContextValue {
  return use(AppUpdateContext);
}
