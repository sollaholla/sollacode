export const BACKGROUND_CHECK_MIN_GAP_MS = 60_000;
export const CURRENT_STATE_RESET_MS = 3_000;
export const RELOAD_FALLBACK_TIMEOUT_MS = 10_000;

export type AppUpdateTarget =
  | { readonly kind: "update"; readonly updateId: string | null }
  | { readonly kind: "rollback" };

export type AppUpdatePhase =
  | "idle"
  | "checking"
  | "downloading"
  | "ready"
  | "restarting"
  | "current";

export interface NativeUpdateInfo {
  readonly type: "new" | "rollback";
  readonly updateId?: string | null | undefined;
}

export interface NativeUpdatesSnapshot {
  readonly isEnabled: boolean;
  readonly isEmbeddedLaunch: boolean;
  readonly runningUpdateId: string | null;
  readonly isStartupProcedureRunning: boolean;
  readonly isChecking: boolean;
  readonly isDownloading: boolean;
  readonly isRestarting?: boolean | undefined;
  readonly isUpdateAvailable: boolean;
  readonly isUpdatePending: boolean;
  readonly availableUpdate?: NativeUpdateInfo | undefined;
  readonly downloadedUpdate?: NativeUpdateInfo | undefined;
  readonly restartCount: number;
}

export interface AppUpdateCheckResult {
  readonly isAvailable: boolean;
  readonly isRollBackToEmbedded?: boolean | undefined;
  readonly manifest?: { readonly id?: string | null | undefined } | undefined;
}

export interface AppUpdateFetchResult {
  readonly isNew: boolean;
  readonly isRollBackToEmbedded?: boolean | undefined;
  readonly manifest?: { readonly id?: string | null | undefined } | undefined;
}

export interface AppUpdatesAdapter {
  readonly isEnabled: boolean;
  readonly isEmbeddedLaunch: boolean;
  readonly runningUpdateId: string | null;
  readonly checkForUpdateAsync: () => Promise<AppUpdateCheckResult>;
  readonly fetchUpdateAsync: () => Promise<AppUpdateFetchResult>;
  readonly reloadAsync: () => Promise<void>;
}

export interface AppUpdateError {
  readonly stage: "check" | "download" | "reload";
  readonly message: string;
  readonly cause?: unknown;
}

export interface AppUpdateSnapshot {
  readonly isEnabled: boolean;
  readonly phase: AppUpdatePhase;
  readonly pendingTarget: AppUpdateTarget | null;
  readonly availableTarget: AppUpdateTarget | null;
  readonly dismissedPromptKey: string | null;
  readonly showPromptBanner: boolean;
  readonly busy: boolean;
  readonly runningBundleLabel: string | null;
}

export interface AppUpdateControllerOptions {
  readonly adapter: AppUpdatesAdapter;
  readonly initialNativeSnapshot?: NativeUpdatesSnapshot | undefined;
  readonly now?: (() => number) | undefined;
  readonly setTimeout?: ((callback: () => void, ms: number) => unknown) | undefined;
  readonly clearTimeout?: ((handle: unknown) => void) | undefined;
  readonly onError?: ((error: AppUpdateError) => void) | undefined;
}

export interface AppUpdateController {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => AppUpdateSnapshot;
  readonly syncNativeSnapshot: (snapshot: NativeUpdatesSnapshot) => void;
  readonly checkAndFetchInBackground: (options?: { readonly force?: boolean }) => Promise<void>;
  readonly checkAndApplyManualUpdate: () => Promise<void>;
  readonly applyPendingUpdate: () => Promise<void>;
  readonly dismissPrompt: () => void;
  readonly dispose: () => void;
}

export interface UpdateSettingsRowPresentation {
  readonly statusLabel: string | null;
  readonly emphasizeStatus: boolean;
  readonly icon: "refresh" | "ready" | "spinner";
  readonly accessibilityLabel: string;
  readonly action: "apply" | "check";
  readonly disabled: boolean;
}

export interface UpdatePromptBannerPresentation {
  readonly title: string;
  readonly subtitle: string;
  readonly actionLabel: string;
  readonly actionAccessibilityLabel: string;
  readonly restarting: boolean;
}

type JsUpdateActivity =
  | "idle"
  | "background-checking"
  | "background-downloading"
  | "manual-checking"
  | "manual-downloading"
  | "restarting"
  | "current";

interface RunningBundleIdentity {
  readonly isEmbeddedLaunch: boolean;
  readonly runningUpdateId: string | null;
}

/** Normalize an update UUID so case differences never cause stale mismatches. */
export function normalizeUpdateId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/** Stable identifier for a target update or rollback directive (used for dismissal and dedupe). */
export function appUpdateTargetKey(target: AppUpdateTarget): string {
  return target.kind === "rollback" ? "rollback" : `update:${target.updateId ?? "unknown"}`;
}

/** Human-readable label for the JS bundle currently executing inside the mobile binary. */
export function formatRunningBundleLabel(input: {
  readonly isEnabled: boolean;
  readonly isEmbeddedLaunch: boolean;
  readonly runningUpdateId: string | null;
}): string | null {
  if (!input.isEnabled) return null;
  if (input.isEmbeddedLaunch) return "Embedded";
  const normalizedId = normalizeUpdateId(input.runningUpdateId);
  return normalizedId ? `OTA ${normalizedId.slice(0, 7)}` : null;
}

/**
 * Automatic OTA checks run only in release/preview builds where expo-updates is
 * enabled. In expo-dev-client builds (`__DEV__ === true`), `Updates.isEnabled`
 * is still true, but `checkForUpdateAsync` always throws
 * `NotAvailableInDevClientException`.
 */
export function shouldRunAutomaticUpdateChecks(input: {
  readonly isEnabled: boolean;
  readonly isDev: boolean;
  readonly isShowcase: boolean;
}): boolean {
  return input.isEnabled && !input.isDev && !input.isShowcase;
}

/**
 * Determines whether the app should run a background check immediately after
 * mounting. Cold launches already run `ON_LOAD` via `StartupProcedure`, whereas
 * in-app `reloadAsync()` skips `StartupProcedure` (and may expose either
 * `restartCount > 0` or a pre-reset `isRestarting: true` snapshot).
 */
export function shouldCheckUpdatesOnMount(input: {
  readonly restartCount: number;
  readonly isRestarting: boolean;
  readonly isStartupProcedureRunning: boolean;
  readonly hasRecordedCheckSinceRestart: boolean;
  readonly hasPendingUpdate: boolean;
}): boolean {
  if (input.hasPendingUpdate) {
    return false;
  }
  if (input.restartCount > 0 || input.isRestarting) {
    return true;
  }
  return !input.isStartupProcedureRunning && !input.hasRecordedCheckSinceRestart;
}

function extractTargetFromNativeInfo(
  info: NativeUpdateInfo | undefined,
  running: RunningBundleIdentity,
): AppUpdateTarget | null {
  if (!info) return null;
  if (info.type === "rollback") {
    // Already on the embedded bundle — ignore stale rollback state from pre-reset initialContext.
    return running.isEmbeddedLaunch ? null : { kind: "rollback" };
  }
  const updateId = normalizeUpdateId(info.updateId);
  const runningId = normalizeUpdateId(running.runningUpdateId);
  // Ignore stale initialContext pointing at the update that just launched after reloadAsync().
  if (updateId !== null && runningId !== null && updateId === runningId) {
    return null;
  }
  return { kind: "update", updateId };
}

function extractTargetFromCheckResult(
  result: AppUpdateCheckResult,
  running: RunningBundleIdentity,
): AppUpdateTarget | null {
  if (result.isRollBackToEmbedded) {
    return running.isEmbeddedLaunch ? null : { kind: "rollback" };
  }
  if (!result.isAvailable) return null;
  const updateId = normalizeUpdateId(result.manifest?.id);
  const runningId = normalizeUpdateId(running.runningUpdateId);
  if (updateId !== null && runningId !== null && updateId === runningId) {
    return null;
  }
  return { kind: "update", updateId };
}

function extractTargetFromFetchResult(
  result: AppUpdateFetchResult,
  running: RunningBundleIdentity,
  fallbackUpdateId: string | null,
): AppUpdateTarget | null {
  if (result.isRollBackToEmbedded) {
    return running.isEmbeddedLaunch ? null : { kind: "rollback" };
  }
  if (!result.isNew) return null;
  const updateId = normalizeUpdateId(result.manifest?.id) ?? fallbackUpdateId;
  const runningId = normalizeUpdateId(running.runningUpdateId);
  if (updateId !== null && runningId !== null && updateId === runningId) {
    return null;
  }
  return { kind: "update", updateId };
}

function targetsEqual(left: AppUpdateTarget | null, right: AppUpdateTarget | null): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (left.kind !== right.kind) return false;
  return left.kind === "rollback" || (right.kind === "update" && left.updateId === right.updateId);
}

function snapshotsEqual(left: AppUpdateSnapshot, right: AppUpdateSnapshot): boolean {
  return (
    left.isEnabled === right.isEnabled &&
    left.phase === right.phase &&
    targetsEqual(left.pendingTarget, right.pendingTarget) &&
    targetsEqual(left.availableTarget, right.availableTarget) &&
    left.dismissedPromptKey === right.dismissedPromptKey &&
    left.showPromptBanner === right.showPromptBanner &&
    left.busy === right.busy &&
    left.runningBundleLabel === right.runningBundleLabel
  );
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}

/**
 * Pure, injectable OTA update state machine for mobile.
 *
 * Neutralizes three expo-updates@56.0.19 iOS native quirks in JS so no native
 * fingerprint change is required:
 * 1. Post-reload observer drop (`UpdatesModule.OnDestroy` clearing the singleton
 *    event observer): JS tracks `checkForUpdateAsync`/`fetchUpdateAsync` results
 *    directly instead of relying solely on `useUpdates()` events.
 * 2. Post-reload stale `initialContext` (`RelaunchProcedure` triggering reload
 *    before `resetStateAfterRestart()`): ignores native `isRestarting` and
 *    filters pending/available targets matching the currently running bundle.
 * 3. False `isUpdatePending` on `FetchUpdateResult.failure` (`FetchUpdateProcedure`
 *    emitting `.downloadComplete` with nil manifest): requires a defined
 *    `downloadedUpdate` alongside `isUpdatePending`.
 */
export function createAppUpdateController(
  options: AppUpdateControllerOptions,
): AppUpdateController {
  const { adapter } = options;
  const now = options.now ?? (() => Date.now());
  const scheduleTimeout =
    options.setTimeout ??
    ((callback: () => void, ms: number) => globalThis.setTimeout(callback, ms));
  const cancelTimeout =
    options.clearTimeout ??
    ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
  const onError = options.onError;

  const listeners = new Set<() => void>();
  let isEnabled = adapter.isEnabled;
  let isEmbeddedLaunch = adapter.isEmbeddedLaunch;
  let runningUpdateId = normalizeUpdateId(adapter.runningUpdateId);
  let pendingTarget: AppUpdateTarget | null = null;
  let availableTarget: AppUpdateTarget | null = null;
  let dismissedPromptKey: string | null = null;
  let lastNativePendingKey: string | null = null;
  let lastNativeAvailableKey: string | null = null;
  let nativeIsStartupProcedureRunning = false;
  let nativeIsChecking = false;
  let nativeIsDownloading = false;
  let jsActivity: JsUpdateActivity = "idle";
  let lastBackgroundCheckAt: number | null = null;
  let backgroundInFlight: Promise<"found" | "current" | "failed"> | null = null;
  let manualInFlight = false;
  let currentResetTimer: unknown = null;
  let reloadFallbackTimer: unknown = null;
  let disposed = false;

  function runningIdentity(): RunningBundleIdentity {
    return { isEmbeddedLaunch, runningUpdateId };
  }

  function clearCurrentResetTimer() {
    if (currentResetTimer !== null) {
      cancelTimeout(currentResetTimer);
      currentResetTimer = null;
    }
  }

  function clearReloadFallbackTimer() {
    if (reloadFallbackTimer !== null) {
      cancelTimeout(reloadFallbackTimer);
      reloadFallbackTimer = null;
    }
  }

  function derivePhase(): AppUpdatePhase {
    if (jsActivity === "restarting") {
      return "restarting";
    }
    if (jsActivity === "manual-checking") {
      return "checking";
    }
    if (jsActivity === "manual-downloading") {
      return "downloading";
    }
    if (pendingTarget !== null) {
      return "ready";
    }
    if (jsActivity === "background-downloading" || nativeIsDownloading) {
      return "downloading";
    }
    if (jsActivity === "background-checking" || nativeIsChecking) {
      return "checking";
    }
    if (jsActivity === "current") {
      return "current";
    }
    return "idle";
  }

  function buildSnapshot(): AppUpdateSnapshot {
    const phase = derivePhase();
    const showPromptBanner =
      isEnabled &&
      pendingTarget !== null &&
      dismissedPromptKey !== appUpdateTargetKey(pendingTarget);

    return {
      isEnabled,
      phase,
      pendingTarget,
      availableTarget,
      dismissedPromptKey,
      showPromptBanner,
      busy: phase === "checking" || phase === "downloading" || phase === "restarting",
      runningBundleLabel: formatRunningBundleLabel({
        isEnabled,
        isEmbeddedLaunch,
        runningUpdateId,
      }),
    };
  }

  function applyNativeSnapshot(native: NativeUpdatesSnapshot) {
    isEnabled = native.isEnabled;
    isEmbeddedLaunch = native.isEmbeddedLaunch;
    runningUpdateId = normalizeUpdateId(native.runningUpdateId);

    // Ignore stale pre-reset native restarting context after reloadAsync().
    const ignoreNativeActivity = native.isRestarting === true;
    nativeIsStartupProcedureRunning = ignoreNativeActivity
      ? false
      : native.isStartupProcedureRunning;
    nativeIsChecking = ignoreNativeActivity ? false : native.isChecking;
    nativeIsDownloading = ignoreNativeActivity ? false : native.isDownloading;

    const running = runningIdentity();

    // Require downloadedUpdate to be defined alongside isUpdatePending to
    // neutralize iOS FetchUpdateProcedure emitting .downloadComplete on failure.
    const nativePendingTarget =
      native.isUpdatePending && native.downloadedUpdate !== undefined
        ? extractTargetFromNativeInfo(native.downloadedUpdate, running)
        : null;
    if (nativePendingTarget !== null) {
      const nextKey = appUpdateTargetKey(nativePendingTarget);
      if (nextKey !== lastNativePendingKey) {
        lastNativePendingKey = nextKey;
        pendingTarget = nativePendingTarget;
        availableTarget = nativePendingTarget;
        clearCurrentResetTimer();
        if (jsActivity === "current") {
          jsActivity = "idle";
        }
      }
    }

    const nativeAvailableTarget =
      native.isUpdateAvailable && native.availableUpdate !== undefined
        ? extractTargetFromNativeInfo(native.availableUpdate, running)
        : null;
    if (nativeAvailableTarget !== null) {
      const nextKey = appUpdateTargetKey(nativeAvailableTarget);
      if (nextKey !== lastNativeAvailableKey) {
        lastNativeAvailableKey = nextKey;
        if (pendingTarget === null) {
          availableTarget = nativeAvailableTarget;
        }
      }
    } else if (
      lastNativeAvailableKey !== null &&
      pendingTarget === null &&
      availableTarget !== null &&
      appUpdateTargetKey(availableTarget) === lastNativeAvailableKey
    ) {
      lastNativeAvailableKey = null;
      availableTarget = null;
    }
  }

  if (options.initialNativeSnapshot) {
    applyNativeSnapshot(options.initialNativeSnapshot);
  }

  let currentSnapshot = buildSnapshot();

  function emitIfChanged() {
    if (disposed) return;
    const nextSnapshot = buildSnapshot();
    if (snapshotsEqual(currentSnapshot, nextSnapshot)) {
      return;
    }
    currentSnapshot = nextSnapshot;
    for (const listener of listeners) {
      listener();
    }
  }

  function markCurrentTransient() {
    clearCurrentResetTimer();
    jsActivity = "current";
    emitIfChanged();
    currentResetTimer = scheduleTimeout(() => {
      currentResetTimer = null;
      if (disposed) return;
      if (jsActivity === "current") {
        jsActivity = "idle";
        emitIfChanged();
      }
    }, CURRENT_STATE_RESET_MS);
  }

  async function applyPendingUpdate(): Promise<void> {
    if (disposed || !isEnabled || pendingTarget === null || jsActivity === "restarting") {
      return;
    }
    clearCurrentResetTimer();
    clearReloadFallbackTimer();
    let settled = false;
    jsActivity = "restarting";
    emitIfChanged();

    reloadFallbackTimer = scheduleTimeout(() => {
      reloadFallbackTimer = null;
      if (settled || disposed || jsActivity !== "restarting") {
        return;
      }
      settled = true;
      jsActivity = "idle";
      emitIfChanged();
      onError?.({
        stage: "reload",
        message: "The app did not restart. Tap again to retry, or reopen Solla Code.",
      });
    }, RELOAD_FALLBACK_TIMEOUT_MS);

    try {
      await adapter.reloadAsync();
    } catch (error) {
      if (settled || disposed) {
        return;
      }
      settled = true;
      clearReloadFallbackTimer();
      jsActivity = "idle";
      emitIfChanged();
      onError?.({
        stage: "reload",
        message: errorMessage(error, "Downloaded, but could not restart the app."),
        cause: error,
      });
    }
  }

  async function checkAndFetchInBackground(runOptions?: {
    readonly force?: boolean;
  }): Promise<void> {
    if (disposed || !isEnabled) return;
    if (
      jsActivity === "restarting" ||
      manualInFlight ||
      backgroundInFlight !== null ||
      nativeIsStartupProcedureRunning ||
      nativeIsChecking ||
      nativeIsDownloading
    ) {
      return;
    }
    const timestamp = now();
    if (
      !runOptions?.force &&
      lastBackgroundCheckAt !== null &&
      timestamp - lastBackgroundCheckAt < BACKGROUND_CHECK_MIN_GAP_MS
    ) {
      return;
    }
    lastBackgroundCheckAt = timestamp;

    const run = (async (): Promise<"found" | "current" | "failed"> => {
      clearCurrentResetTimer();
      jsActivity = "background-checking";
      emitIfChanged();

      try {
        const checkResult = await adapter.checkForUpdateAsync();
        if (disposed) return "failed";

        const checkedTarget = extractTargetFromCheckResult(checkResult, runningIdentity());
        if (checkedTarget === null) {
          if (pendingTarget === null) {
            availableTarget = null;
          }
          if (jsActivity === "background-checking") {
            jsActivity = "idle";
          }
          emitIfChanged();
          return "current";
        }

        availableTarget = checkedTarget;
        // Skip redundant download when this exact target is already pending on disk.
        if (
          pendingTarget !== null &&
          appUpdateTargetKey(pendingTarget) === appUpdateTargetKey(checkedTarget)
        ) {
          if (jsActivity === "background-checking") {
            jsActivity = "idle";
          }
          emitIfChanged();
          return "found";
        }

        jsActivity = "background-downloading";
        emitIfChanged();

        const fetchResult = await adapter.fetchUpdateAsync();
        if (disposed) return "failed";

        const fetchedTarget = extractTargetFromFetchResult(
          fetchResult,
          runningIdentity(),
          checkedTarget.kind === "update" ? checkedTarget.updateId : null,
        );
        if (fetchedTarget !== null) {
          pendingTarget = fetchedTarget;
          availableTarget = fetchedTarget;
          if (jsActivity === "background-downloading") {
            jsActivity = "idle";
          }
          emitIfChanged();
          return "found";
        }

        if (pendingTarget === null) {
          availableTarget = null;
        }
        if (jsActivity === "background-downloading") {
          jsActivity = "idle";
        }
        emitIfChanged();
        return "current";
      } catch {
        if (
          !disposed &&
          (jsActivity === "background-checking" || jsActivity === "background-downloading")
        ) {
          jsActivity = "idle";
          emitIfChanged();
        }
        return "failed";
      }
    })();

    backgroundInFlight = run;
    try {
      await run;
    } finally {
      if (backgroundInFlight === run) {
        backgroundInFlight = null;
      }
    }
  }

  async function checkAndApplyManualUpdate(): Promise<void> {
    if (disposed || !isEnabled || jsActivity === "restarting" || manualInFlight) {
      return;
    }
    if (pendingTarget !== null) {
      await applyPendingUpdate();
      return;
    }

    manualInFlight = true;
    try {
      if (backgroundInFlight !== null) {
        const backgroundOutcome = await backgroundInFlight;
        if (disposed) return;
        if (pendingTarget !== null) {
          await applyPendingUpdate();
          return;
        }
        if (backgroundOutcome === "current") {
          markCurrentTransient();
          return;
        }
      }

      clearCurrentResetTimer();
      jsActivity = "manual-checking";
      emitIfChanged();

      let checkResult: AppUpdateCheckResult;
      try {
        checkResult = await adapter.checkForUpdateAsync();
      } catch (error) {
        if (disposed) return;
        jsActivity = "idle";
        emitIfChanged();
        onError?.({
          stage: "check",
          message: errorMessage(error, "Could not check for updates."),
          cause: error,
        });
        return;
      }
      if (disposed) return;

      const checkedTarget = extractTargetFromCheckResult(checkResult, runningIdentity());
      if (checkedTarget === null) {
        if (pendingTarget !== null) {
          jsActivity = "idle";
          await applyPendingUpdate();
          return;
        }
        availableTarget = null;
        markCurrentTransient();
        return;
      }

      availableTarget = checkedTarget;
      if (
        pendingTarget !== null &&
        appUpdateTargetKey(pendingTarget) === appUpdateTargetKey(checkedTarget)
      ) {
        jsActivity = "idle";
        await applyPendingUpdate();
        return;
      }

      jsActivity = "manual-downloading";
      emitIfChanged();

      let fetchResult: AppUpdateFetchResult;
      try {
        fetchResult = await adapter.fetchUpdateAsync();
      } catch (error) {
        if (disposed) return;
        jsActivity = "idle";
        emitIfChanged();
        onError?.({
          stage: "download",
          message: errorMessage(error, "Could not download the update."),
          cause: error,
        });
        return;
      }
      if (disposed) return;

      const fetchedTarget = extractTargetFromFetchResult(
        fetchResult,
        runningIdentity(),
        checkedTarget.kind === "update" ? checkedTarget.updateId : null,
      );
      if (fetchedTarget === null) {
        if (pendingTarget !== null) {
          jsActivity = "idle";
          await applyPendingUpdate();
          return;
        }
        availableTarget = null;
        markCurrentTransient();
        return;
      }

      pendingTarget = fetchedTarget;
      availableTarget = fetchedTarget;
      jsActivity = "idle";
      emitIfChanged();

      await applyPendingUpdate();
    } finally {
      manualInFlight = false;
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return currentSnapshot;
    },
    syncNativeSnapshot(native) {
      if (disposed) return;
      applyNativeSnapshot(native);
      emitIfChanged();
    },
    checkAndFetchInBackground,
    checkAndApplyManualUpdate,
    applyPendingUpdate,
    dismissPrompt() {
      if (disposed || pendingTarget === null) return;
      dismissedPromptKey = appUpdateTargetKey(pendingTarget);
      emitIfChanged();
    },
    dispose() {
      disposed = true;
      clearCurrentResetTimer();
      clearReloadFallbackTimer();
      listeners.clear();
    },
  };
}

/** View model for the Settings -> App -> Version row. */
export function getUpdateSettingsRowPresentation(
  snapshot: AppUpdateSnapshot,
): UpdateSettingsRowPresentation {
  switch (snapshot.phase) {
    case "checking":
      return {
        statusLabel: "Checking…",
        emphasizeStatus: false,
        icon: "spinner",
        accessibilityLabel: "Checking for updates",
        action: "check",
        disabled: true,
      };
    case "downloading":
      return {
        statusLabel: "Downloading…",
        emphasizeStatus: false,
        icon: "spinner",
        accessibilityLabel: "Downloading update",
        action: "check",
        disabled: true,
      };
    case "restarting":
      return {
        statusLabel: "Restarting…",
        emphasizeStatus: false,
        icon: "spinner",
        accessibilityLabel: "Restarting to apply update",
        action: "apply",
        disabled: true,
      };
    case "ready": {
      const isRollback = snapshot.pendingTarget?.kind === "rollback";
      return {
        statusLabel: isRollback
          ? "Rollback ready · Tap to restart"
          : "Update ready · Tap to restart",
        emphasizeStatus: true,
        icon: "ready",
        accessibilityLabel: isRollback ? "Restart to apply rollback" : "Restart to apply update",
        action: "apply",
        disabled: false,
      };
    }
    case "current":
      return {
        statusLabel: "Up to date",
        emphasizeStatus: false,
        icon: "refresh",
        accessibilityLabel: "Check for updates",
        action: "check",
        disabled: false,
      };
    case "idle": {
      if (snapshot.availableTarget !== null) {
        const isRollback = snapshot.availableTarget.kind === "rollback";
        return {
          statusLabel: isRollback ? "Rollback available" : "Update available",
          emphasizeStatus: true,
          icon: "refresh",
          accessibilityLabel: isRollback
            ? "Download and apply rollback"
            : "Download and apply update",
          action: "check",
          disabled: false,
        };
      }
      return {
        statusLabel: snapshot.runningBundleLabel,
        emphasizeStatus: false,
        icon: "refresh",
        accessibilityLabel: "Check for updates",
        action: "check",
        disabled: false,
      };
    }
  }
}

/** View model for the floating in-session OTA update prompt banner. */
export function getUpdatePromptBannerPresentation(
  snapshot: AppUpdateSnapshot,
): UpdatePromptBannerPresentation | null {
  if (!snapshot.showPromptBanner || snapshot.pendingTarget === null) {
    return null;
  }
  const isRollback = snapshot.pendingTarget.kind === "rollback";
  if (snapshot.phase === "restarting") {
    return {
      title: "Restarting…",
      subtitle: isRollback ? "Restoring embedded version" : "Applying latest update",
      actionLabel: "Restarting",
      actionAccessibilityLabel: "Restarting to apply update",
      restarting: true,
    };
  }
  return {
    title: isRollback ? "Rollback ready" : "Update ready",
    subtitle: isRollback ? "Restart to restore embedded" : "Restart to apply update",
    actionLabel: "Restart",
    actionAccessibilityLabel: isRollback ? "Restart to apply rollback" : "Restart to apply update",
    restarting: false,
  };
}
