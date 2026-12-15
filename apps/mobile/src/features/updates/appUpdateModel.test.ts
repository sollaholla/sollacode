import { describe, expect, it, vi } from "vite-plus/test";

import {
  BACKGROUND_CHECK_MIN_GAP_MS,
  CURRENT_STATE_RESET_MS,
  RELOAD_FALLBACK_TIMEOUT_MS,
  appUpdateTargetKey,
  createAppUpdateController,
  formatRunningBundleLabel,
  getUpdatePromptBannerPresentation,
  getUpdateSettingsRowPresentation,
  shouldCheckUpdatesOnMount,
  shouldRunAutomaticUpdateChecks,
  type AppUpdateCheckResult,
  type AppUpdateError,
  type AppUpdateFetchResult,
  type AppUpdatesAdapter,
  type NativeUpdatesSnapshot,
} from "./appUpdateModel";

interface FakeScheduler {
  readonly now: () => number;
  readonly advanceBy: (ms: number) => void;
  readonly setTimeout: (callback: () => void, ms: number) => number;
  readonly clearTimeout: (handle: unknown) => void;
  readonly pendingTimerCount: () => number;
}

function createFakeScheduler(initialNow = 1_000_000): FakeScheduler {
  let currentNow = initialNow;
  let nextId = 1;
  const timers = new Map<number, { runAt: number; callback: () => void }>();

  return {
    now: () => currentNow,
    setTimeout(callback, ms) {
      const id = nextId++;
      timers.set(id, { runAt: currentNow + ms, callback });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    advanceBy(ms) {
      currentNow += ms;
      while (true) {
        let nextDue: [number, { runAt: number; callback: () => void }] | null = null;
        for (const entry of timers.entries()) {
          if (entry[1].runAt <= currentNow) {
            if (nextDue === null || entry[1].runAt < nextDue[1].runAt) {
              nextDue = entry;
            }
          }
        }
        if (nextDue === null) break;
        timers.delete(nextDue[0]);
        nextDue[1].callback();
      }
    },
    pendingTimerCount: () => timers.size,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeNativeSnapshot(overrides: Partial<NativeUpdatesSnapshot> = {}): NativeUpdatesSnapshot {
  return {
    isEnabled: true,
    isEmbeddedLaunch: true,
    runningUpdateId: "00000000-0000-0000-0000-000000000001",
    isStartupProcedureRunning: false,
    isChecking: false,
    isDownloading: false,
    isRestarting: false,
    isUpdateAvailable: false,
    isUpdatePending: false,
    availableUpdate: undefined,
    downloadedUpdate: undefined,
    restartCount: 0,
    ...overrides,
  };
}

function makeAdapter(overrides: Partial<AppUpdatesAdapter> = {}) {
  const checkForUpdateAsync = vi.fn<() => Promise<AppUpdateCheckResult>>(async () => ({
    isAvailable: false,
    isRollBackToEmbedded: false,
  }));
  const fetchUpdateAsync = vi.fn<() => Promise<AppUpdateFetchResult>>(async () => ({
    isNew: false,
    isRollBackToEmbedded: false,
  }));
  const reloadAsync = vi.fn<() => Promise<void>>(async () => undefined);

  const adapter: AppUpdatesAdapter = {
    isEnabled: true,
    isEmbeddedLaunch: true,
    runningUpdateId: "00000000-0000-0000-0000-000000000001",
    checkForUpdateAsync,
    fetchUpdateAsync,
    reloadAsync,
    ...overrides,
  };

  return {
    adapter,
    checkForUpdateAsync: adapter.checkForUpdateAsync as typeof checkForUpdateAsync,
    fetchUpdateAsync: adapter.fetchUpdateAsync as typeof fetchUpdateAsync,
    reloadAsync: adapter.reloadAsync as typeof reloadAsync,
  };
}

describe("appUpdateModel", () => {
  it("formats running bundle labels and gates automatic checks correctly", () => {
    expect(
      formatRunningBundleLabel({
        isEnabled: false,
        isEmbeddedLaunch: true,
        runningUpdateId: "abcdef1234",
      }),
    ).toBeNull();
    expect(
      formatRunningBundleLabel({
        isEnabled: true,
        isEmbeddedLaunch: true,
        runningUpdateId: "abcdef1234",
      }),
    ).toBe("Embedded");
    expect(
      formatRunningBundleLabel({
        isEnabled: true,
        isEmbeddedLaunch: false,
        runningUpdateId: "ABCDEF1234",
      }),
    ).toBe("OTA abcdef1");

    expect(
      shouldRunAutomaticUpdateChecks({ isEnabled: true, isDev: false, isShowcase: false }),
    ).toBe(true);
    expect(
      shouldRunAutomaticUpdateChecks({ isEnabled: false, isDev: false, isShowcase: false }),
    ).toBe(false);
    expect(
      shouldRunAutomaticUpdateChecks({ isEnabled: true, isDev: true, isShowcase: false }),
    ).toBe(false);
    expect(
      shouldRunAutomaticUpdateChecks({ isEnabled: true, isDev: false, isShowcase: true }),
    ).toBe(false);

    expect(
      shouldCheckUpdatesOnMount({
        restartCount: 1,
        isRestarting: false,
        isStartupProcedureRunning: false,
        hasRecordedCheckSinceRestart: true,
        hasPendingUpdate: false,
      }),
    ).toBe(true);
    expect(
      shouldCheckUpdatesOnMount({
        restartCount: 0,
        isRestarting: true,
        isStartupProcedureRunning: false,
        hasRecordedCheckSinceRestart: true,
        hasPendingUpdate: false,
      }),
    ).toBe(true);
    expect(
      shouldCheckUpdatesOnMount({
        restartCount: 0,
        isRestarting: false,
        isStartupProcedureRunning: true,
        hasRecordedCheckSinceRestart: false,
        hasPendingUpdate: false,
      }),
    ).toBe(false);
    expect(
      shouldCheckUpdatesOnMount({
        restartCount: 0,
        isRestarting: false,
        isStartupProcedureRunning: false,
        hasRecordedCheckSinceRestart: true,
        hasPendingUpdate: false,
      }),
    ).toBe(false);
    expect(
      shouldCheckUpdatesOnMount({
        restartCount: 1,
        isRestarting: false,
        isStartupProcedureRunning: false,
        hasRecordedCheckSinceRestart: false,
        hasPendingUpdate: true,
      }),
    ).toBe(false);
  });

  it("surfaces an already-pending ON_LOAD update immediately and reloads without redundant network calls", async () => {
    const scheduler = createFakeScheduler();
    const { adapter, checkForUpdateAsync, fetchUpdateAsync, reloadAsync } = makeAdapter();
    const controller = createAppUpdateController({
      adapter,
      initialNativeSnapshot: makeNativeSnapshot({
        isUpdateAvailable: true,
        isUpdatePending: true,
        availableUpdate: { type: "new", updateId: "11111111-1111-1111-1111-111111111111" },
        downloadedUpdate: { type: "new", updateId: "11111111-1111-1111-1111-111111111111" },
      }),
      now: scheduler.now,
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    const initial = controller.getSnapshot();
    expect(initial.phase).toBe("ready");
    expect(initial.showPromptBanner).toBe(true);
    expect(initial.pendingTarget).toEqual({
      kind: "update",
      updateId: "11111111-1111-1111-1111-111111111111",
    });

    const row = getUpdateSettingsRowPresentation(initial);
    expect(row.action).toBe("apply");
    expect(row.icon).toBe("ready");
    expect(row.statusLabel).toBe("Update ready · Tap to restart");

    const banner = getUpdatePromptBannerPresentation(initial);
    expect(banner?.title).toBe("Update ready");
    expect(banner?.actionLabel).toBe("Restart");

    // Manual tap in Settings goes directly to reloadAsync without network calls.
    await controller.checkAndApplyManualUpdate();
    expect(checkForUpdateAsync).not.toHaveBeenCalled();
    expect(fetchUpdateAsync).not.toHaveBeenCalled();
    expect(reloadAsync).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().phase).toBe("restarting");
    expect(controller.getSnapshot().busy).toBe(true);

    controller.dispose();
  });

  it("tracks asynchronous ON_LOAD StartupProcedure progress through downloading to ready", () => {
    const scheduler = createFakeScheduler();
    const { adapter } = makeAdapter();
    const controller = createAppUpdateController({
      adapter,
      initialNativeSnapshot: makeNativeSnapshot({
        isStartupProcedureRunning: true,
        isChecking: true,
      }),
      now: scheduler.now,
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    expect(controller.getSnapshot().phase).toBe("checking");
    expect(controller.getSnapshot().showPromptBanner).toBe(false);

    controller.syncNativeSnapshot(
      makeNativeSnapshot({
        isStartupProcedureRunning: true,
        isDownloading: true,
        isUpdateAvailable: true,
        availableUpdate: { type: "new", updateId: "22222222-2222-2222-2222-222222222222" },
      }),
    );
    expect(controller.getSnapshot().phase).toBe("downloading");
    expect(controller.getSnapshot().showPromptBanner).toBe(false);

    controller.syncNativeSnapshot(
      makeNativeSnapshot({
        isStartupProcedureRunning: false,
        isDownloading: false,
        isUpdateAvailable: true,
        isUpdatePending: true,
        availableUpdate: { type: "new", updateId: "22222222-2222-2222-2222-222222222222" },
        downloadedUpdate: { type: "new", updateId: "22222222-2222-2222-2222-222222222222" },
      }),
    );
    expect(controller.getSnapshot().phase).toBe("ready");
    expect(controller.getSnapshot().showPromptBanner).toBe(true);

    controller.dispose();
  });

  it("neutralizes post-reload stale initialContext pointing at the newly launched OTA update", () => {
    const scheduler = createFakeScheduler();
    const launchedId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const { adapter } = makeAdapter({
      isEmbeddedLaunch: false,
      runningUpdateId: launchedId,
    });
    const controller = createAppUpdateController({
      adapter,
      initialNativeSnapshot: makeNativeSnapshot({
        isEmbeddedLaunch: false,
        runningUpdateId: launchedId,
        isRestarting: true,
        isUpdateAvailable: true,
        isUpdatePending: true,
        availableUpdate: { type: "new", updateId: launchedId.toUpperCase() },
        downloadedUpdate: { type: "new", updateId: launchedId.toUpperCase() },
        restartCount: 0,
      }),
      now: scheduler.now,
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    const snapshot = controller.getSnapshot();
    expect(snapshot.phase).toBe("idle");
    expect(snapshot.busy).toBe(false);
    expect(snapshot.pendingTarget).toBeNull();
    expect(snapshot.availableTarget).toBeNull();
    expect(snapshot.showPromptBanner).toBe(false);
    expect(snapshot.runningBundleLabel).toBe("OTA aaaaaaa");

    controller.dispose();
  });

  it("neutralizes stale rollback in initialContext when already running the embedded bundle", () => {
    const scheduler = createFakeScheduler();
    const { adapter } = makeAdapter({
      isEmbeddedLaunch: true,
      runningUpdateId: null,
    });
    const controller = createAppUpdateController({
      adapter,
      initialNativeSnapshot: makeNativeSnapshot({
        isEmbeddedLaunch: true,
        runningUpdateId: null,
        isRestarting: true,
        isUpdateAvailable: true,
        isUpdatePending: true,
        availableUpdate: { type: "rollback" },
        downloadedUpdate: { type: "rollback" },
      }),
      now: scheduler.now,
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    expect(controller.getSnapshot().phase).toBe("idle");
    expect(controller.getSnapshot().pendingTarget).toBeNull();
    expect(controller.getSnapshot().showPromptBanner).toBe(false);

    controller.dispose();
  });

  it("ignores bogus native isUpdatePending when downloadedUpdate is undefined (iOS FetchUpdateResult.failure bug)", () => {
    const scheduler = createFakeScheduler();
    const { adapter } = makeAdapter();
    const controller = createAppUpdateController({
      adapter,
      now: scheduler.now,
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    controller.syncNativeSnapshot(
      makeNativeSnapshot({
        isUpdatePending: true,
        downloadedUpdate: undefined,
      }),
    );

    expect(controller.getSnapshot().phase).toBe("idle");
    expect(controller.getSnapshot().pendingTarget).toBeNull();
    expect(controller.getSnapshot().showPromptBanner).toBe(false);

    controller.dispose();
  });

  it("discovers and applies subsequent updates after reloadAsync even when native events are dropped", async () => {
    const scheduler = createFakeScheduler();
    const runningId = "11111111-1111-1111-1111-111111111111";
    const nextId = "22222222-2222-2222-2222-222222222222";
    const { adapter, checkForUpdateAsync, fetchUpdateAsync, reloadAsync } = makeAdapter({
      isEmbeddedLaunch: false,
      runningUpdateId: runningId,
    });

    checkForUpdateAsync.mockResolvedValueOnce({
      isAvailable: true,
      isRollBackToEmbedded: false,
      manifest: { id: nextId },
    });
    fetchUpdateAsync.mockResolvedValueOnce({
      isNew: true,
      isRollBackToEmbedded: false,
      manifest: { id: nextId },
    });

    const controller = createAppUpdateController({
      adapter,
      initialNativeSnapshot: makeNativeSnapshot({
        isEmbeddedLaunch: false,
        runningUpdateId: runningId,
        restartCount: 1,
      }),
      now: scheduler.now,
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    // Simulate post-reload observer drop: syncNativeSnapshot is never called again.
    await controller.checkAndFetchInBackground();

    expect(checkForUpdateAsync).toHaveBeenCalledTimes(1);
    expect(fetchUpdateAsync).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().phase).toBe("ready");
    expect(controller.getSnapshot().pendingTarget).toEqual({
      kind: "update",
      updateId: nextId,
    });
    expect(controller.getSnapshot().showPromptBanner).toBe(true);

    // A stale native re-render with isUpdatePending: false must not wipe JS-tracked pendingTarget.
    controller.syncNativeSnapshot(
      makeNativeSnapshot({
        isEmbeddedLaunch: false,
        runningUpdateId: runningId,
        restartCount: 1,
        isUpdatePending: false,
      }),
    );
    expect(controller.getSnapshot().phase).toBe("ready");
    expect(controller.getSnapshot().showPromptBanner).toBe(true);

    await controller.applyPendingUpdate();
    expect(reloadAsync).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().phase).toBe("restarting");

    controller.dispose();
  });

  it("throttles background checks, skips redundant downloads for the same target, and re-surfaces banner for a newer update", async () => {
    const scheduler = createFakeScheduler();
    const { adapter, checkForUpdateAsync, fetchUpdateAsync } = makeAdapter();
    const controller = createAppUpdateController({
      adapter,
      now: scheduler.now,
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    // First background check downloads U1.
    checkForUpdateAsync.mockResolvedValueOnce({
      isAvailable: true,
      manifest: { id: "u1" },
    });
    fetchUpdateAsync.mockResolvedValueOnce({
      isNew: true,
      manifest: { id: "u1" },
    });
    await controller.checkAndFetchInBackground();
    expect(controller.getSnapshot().pendingTarget).toEqual({ kind: "update", updateId: "u1" });
    expect(controller.getSnapshot().showPromptBanner).toBe(true);

    // Dismissing hides the banner for U1, while Settings keeps phase === "ready".
    controller.dismissPrompt();
    expect(controller.getSnapshot().showPromptBanner).toBe(false);
    expect(controller.getSnapshot().phase).toBe("ready");
    expect(controller.getSnapshot().dismissedPromptKey).toBe(
      appUpdateTargetKey({ kind: "update", updateId: "u1" }),
    );

    // Within BACKGROUND_CHECK_MIN_GAP_MS, foreground check is throttled.
    scheduler.advanceBy(BACKGROUND_CHECK_MIN_GAP_MS - 1);
    await controller.checkAndFetchInBackground();
    expect(checkForUpdateAsync).toHaveBeenCalledTimes(1);

    // After the gap, if U1 is still latest, fetchUpdateAsync is skipped and dismissal stays intact.
    scheduler.advanceBy(1);
    checkForUpdateAsync.mockResolvedValueOnce({
      isAvailable: true,
      manifest: { id: "u1" },
    });
    await controller.checkAndFetchInBackground();
    expect(checkForUpdateAsync).toHaveBeenCalledTimes(2);
    expect(fetchUpdateAsync).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().showPromptBanner).toBe(false);

    // When a newer update U2 publishes, it downloads and re-surfaces the banner.
    scheduler.advanceBy(BACKGROUND_CHECK_MIN_GAP_MS);
    checkForUpdateAsync.mockResolvedValueOnce({
      isAvailable: true,
      manifest: { id: "u2" },
    });
    fetchUpdateAsync.mockResolvedValueOnce({
      isNew: true,
      manifest: { id: "u2" },
    });
    await controller.checkAndFetchInBackground();
    expect(checkForUpdateAsync).toHaveBeenCalledTimes(3);
    expect(fetchUpdateAsync).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().pendingTarget).toEqual({ kind: "update", updateId: "u2" });
    expect(controller.getSnapshot().showPromptBanner).toBe(true);

    controller.dispose();
  });

  it("handles rollback directives from background checks, native snapshots, and manual checks", async () => {
    const scheduler = createFakeScheduler();
    const { adapter, checkForUpdateAsync, fetchUpdateAsync, reloadAsync } = makeAdapter({
      isEmbeddedLaunch: false,
      runningUpdateId: "ota-1",
    });

    checkForUpdateAsync.mockResolvedValueOnce({
      isAvailable: false,
      isRollBackToEmbedded: true,
    });
    fetchUpdateAsync.mockResolvedValueOnce({
      isNew: false,
      isRollBackToEmbedded: true,
    });

    const controller = createAppUpdateController({
      adapter,
      now: scheduler.now,
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    await controller.checkAndFetchInBackground();
    const snapshot = controller.getSnapshot();
    expect(snapshot.phase).toBe("ready");
    expect(snapshot.pendingTarget).toEqual({ kind: "rollback" });
    expect(snapshot.showPromptBanner).toBe(true);

    expect(getUpdateSettingsRowPresentation(snapshot).statusLabel).toBe(
      "Rollback ready · Tap to restart",
    );
    expect(getUpdatePromptBannerPresentation(snapshot)?.title).toBe("Rollback ready");

    await controller.applyPendingUpdate();
    expect(reloadAsync).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().phase).toBe("restarting");

    controller.dispose();
  });

  it("handles manual check up-to-date transient reset and joins in-flight background checks cleanly", async () => {
    const scheduler = createFakeScheduler();
    const deferredCheck = createDeferred<AppUpdateCheckResult>();
    const { adapter, checkForUpdateAsync } = makeAdapter();
    checkForUpdateAsync.mockImplementationOnce(() => deferredCheck.promise);

    const controller = createAppUpdateController({
      adapter,
      now: scheduler.now,
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    const bgPromise = controller.checkAndFetchInBackground();
    expect(controller.getSnapshot().phase).toBe("checking");

    // User taps manual check while background check is in flight — should join, not double-call.
    const manualPromise = controller.checkAndApplyManualUpdate();
    expect(checkForUpdateAsync).toHaveBeenCalledTimes(1);

    deferredCheck.resolve({ isAvailable: false, isRollBackToEmbedded: false });
    await Promise.all([bgPromise, manualPromise]);

    expect(controller.getSnapshot().phase).toBe("current");
    expect(getUpdateSettingsRowPresentation(controller.getSnapshot()).statusLabel).toBe(
      "Up to date",
    );

    scheduler.advanceBy(CURRENT_STATE_RESET_MS - 1);
    expect(controller.getSnapshot().phase).toBe("current");

    scheduler.advanceBy(1);
    expect(controller.getSnapshot().phase).toBe("idle");
    expect(getUpdateSettingsRowPresentation(controller.getSnapshot()).statusLabel).toBe("Embedded");

    controller.dispose();
  });

  it("recovers back to ready (not stuck restarting or idle) if reloadAsync rejects or stalls", async () => {
    const scheduler = createFakeScheduler();
    const errors: AppUpdateError[] = [];
    const { adapter, reloadAsync } = makeAdapter();

    const controller = createAppUpdateController({
      adapter,
      initialNativeSnapshot: makeNativeSnapshot({
        isUpdateAvailable: true,
        isUpdatePending: true,
        downloadedUpdate: { type: "new", updateId: "u9" },
      }),
      now: scheduler.now,
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
      onError: (error) => errors.push(error),
    });

    // 1. reloadAsync rejects -> returns to "ready" so user can retry.
    reloadAsync.mockRejectedValueOnce(new Error("bridge busy"));
    await controller.applyPendingUpdate();
    expect(controller.getSnapshot().phase).toBe("ready");
    expect(controller.getSnapshot().busy).toBe(false);
    expect(controller.getSnapshot().pendingTarget).toEqual({ kind: "update", updateId: "u9" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ stage: "reload", message: "bridge busy" });

    // 2. reloadAsync resolves (as iOS RelaunchProcedure does) but JS teardown stalls.
    reloadAsync.mockResolvedValueOnce(undefined);
    await controller.applyPendingUpdate();
    expect(controller.getSnapshot().phase).toBe("restarting");

    // Duplicate tap while restarting is ignored.
    await controller.applyPendingUpdate();
    expect(reloadAsync).toHaveBeenCalledTimes(2);

    scheduler.advanceBy(RELOAD_FALLBACK_TIMEOUT_MS - 1);
    expect(controller.getSnapshot().phase).toBe("restarting");

    scheduler.advanceBy(1);
    expect(controller.getSnapshot().phase).toBe("ready");
    expect(controller.getSnapshot().busy).toBe(false);
    expect(errors).toHaveLength(2);
    expect(errors[1]?.stage).toBe("reload");

    // 3. Hung reloadAsync that rejects after the fallback already fired does not double-report.
    const hungReload = createDeferred<void>();
    reloadAsync.mockImplementationOnce(() => hungReload.promise);
    const hungPromise = controller.applyPendingUpdate();
    scheduler.advanceBy(RELOAD_FALLBACK_TIMEOUT_MS);
    expect(controller.getSnapshot().phase).toBe("ready");
    expect(errors).toHaveLength(3);

    hungReload.reject(new Error("late rejection"));
    await hungPromise;
    expect(errors).toHaveLength(3);
    expect(controller.getSnapshot().phase).toBe("ready");

    controller.dispose();
  });

  it("reports manual check/download errors while keeping background errors silent", async () => {
    const scheduler = createFakeScheduler();
    const errors: AppUpdateError[] = [];
    const { adapter, checkForUpdateAsync, fetchUpdateAsync } = makeAdapter();

    const controller = createAppUpdateController({
      adapter,
      now: scheduler.now,
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
      onError: (error) => errors.push(error),
    });

    // Background failure is silent.
    checkForUpdateAsync.mockRejectedValueOnce(new Error("offline"));
    await controller.checkAndFetchInBackground();
    expect(errors).toHaveLength(0);
    expect(controller.getSnapshot().phase).toBe("idle");

    // Manual check failure reports error.
    checkForUpdateAsync.mockRejectedValueOnce(new Error("dns failure"));
    await controller.checkAndApplyManualUpdate();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ stage: "check", message: "dns failure" });
    expect(controller.getSnapshot().phase).toBe("idle");

    // Manual download failure reports error and preserves availableTarget.
    checkForUpdateAsync.mockResolvedValueOnce({
      isAvailable: true,
      manifest: { id: "u3" },
    });
    fetchUpdateAsync.mockRejectedValueOnce(new Error("asset 503"));
    await controller.checkAndApplyManualUpdate();
    expect(errors).toHaveLength(2);
    expect(errors[1]).toMatchObject({ stage: "download", message: "asset 503" });
    expect(controller.getSnapshot().phase).toBe("idle");
    expect(controller.getSnapshot().availableTarget).toEqual({ kind: "update", updateId: "u3" });
    expect(getUpdateSettingsRowPresentation(controller.getSnapshot()).statusLabel).toBe(
      "Update available",
    );

    controller.dispose();
  });

  it("skips background checks while StartupProcedure is running and cleans up timers on dispose", async () => {
    const scheduler = createFakeScheduler();
    const { adapter, checkForUpdateAsync } = makeAdapter();
    const controller = createAppUpdateController({
      adapter,
      initialNativeSnapshot: makeNativeSnapshot({
        isStartupProcedureRunning: true,
        isChecking: true,
      }),
      now: scheduler.now,
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    await controller.checkAndFetchInBackground({ force: true });
    expect(checkForUpdateAsync).not.toHaveBeenCalled();

    // Finish startup and run a manual check that schedules the 3s current timer.
    controller.syncNativeSnapshot(
      makeNativeSnapshot({
        isStartupProcedureRunning: false,
        isChecking: false,
      }),
    );
    checkForUpdateAsync.mockResolvedValueOnce({
      isAvailable: false,
      isRollBackToEmbedded: false,
    });
    const listener = vi.fn();
    controller.subscribe(listener);
    await controller.checkAndApplyManualUpdate();
    expect(scheduler.pendingTimerCount()).toBe(1);

    controller.dispose();
    expect(scheduler.pendingTimerCount()).toBe(0);
    const callCountAtDispose = listener.mock.calls.length;
    scheduler.advanceBy(CURRENT_STATE_RESET_MS * 2);
    expect(listener).toHaveBeenCalledTimes(callCountAtDispose);
  });
});
