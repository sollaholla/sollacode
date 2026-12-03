"use client";

import {
  describeDevice,
  deviceStateLabel,
  orderDevicesForOpening,
} from "@t3tools/client-runtime/devices/device-logic";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  PreviewTabId,
  type DeviceSummary,
  type PreviewSimulatorMeta,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowLeftRightIcon,
  PlusIcon,
  PowerIcon,
  RefreshCwIcon,
  Settings2Icon,
  SmartphoneIcon,
  TabletIcon,
  WifiOffIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { BrowserSurfaceSlot } from "~/browser/BrowserSurfaceSlot";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { deviceFailureMessage, deviceKey, useDeviceList } from "~/components/devices/useDevices";
import { closePreviewSession } from "~/components/preview/closePreviewSession";
import { openPreviewSession } from "~/components/preview/openPreviewSession";
import { previewBridge } from "~/components/preview/previewBridge";
import { RemoteBrowserFrame } from "~/components/preview/RemoteBrowserFrame";
import { usePreviewSession } from "~/components/preview/usePreviewSession";
import { confirmInApp } from "~/components/ui/appConfirm";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { isDesktopOwnedConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { useThreadPreviewState } from "~/previewStateStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { deviceEnvironment } from "~/state/devices";
import { useEnvironment, usePrimaryEnvironmentId } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";

export interface SimulatorSurfaceProps {
  readonly surfaceId: string;
  readonly threadRef: ScopedThreadRef;
  readonly tabId: string | null;
  readonly simulator: PreviewSimulatorMeta | null;
  readonly visible: boolean;
}

function platformLabel(platform: PreviewSimulatorMeta["platform"]): string {
  return platform === "ios" ? "iOS" : "Android";
}

/**
 * Dedicated Simulator right-panel surface.
 *
 * Uses the hosted preview browser stream underneath (`BrowserSurfaceSlot` on
 * the owning desktop, `RemoteBrowserFrame` on web/phone clients) while giving
 * simulators their own device picker, simulator-native toolbar, and lifecycle
 * isolated from regular Browser tabs.
 */
export default function SimulatorSurface({
  surfaceId,
  threadRef,
  tabId,
  simulator,
  visible,
}: SimulatorSurfaceProps) {
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environment = useEnvironment(threadRef.environmentId);
  const isPrimary = primaryEnvironmentId === threadRef.environmentId;
  const locallyHosted =
    isElectron && environment !== null && isDesktopOwnedConnectionTarget(environment.entry.target);
  const localPreviewBridge = locallyHosted ? previewBridge : undefined;

  const previewState = useThreadPreviewState(threadRef);
  usePreviewSession(threadRef);

  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const closePreview = useAtomCommand(previewEnvironment.close, { reportFailure: false });
  const reportActivity = useAtomCommand(previewEnvironment.reportActivity, {
    reportFailure: false,
  });
  const remoteInput = useAtomCommand(previewEnvironment.remoteInput, { reportFailure: false });
  const viewDevice = useAtomCommand(deviceEnvironment.view, { reportFailure: false });
  const setDevicePower = useAtomCommand(deviceEnvironment.setPower, { reportFailure: false });

  const viewDeviceRef = useRef(viewDevice);
  viewDeviceRef.current = viewDevice;
  const openPreviewRef = useRef(openPreview);
  openPreviewRef.current = openPreview;
  const setDevicePowerRef = useRef(setDevicePower);
  setDevicePowerRef.current = setDevicePower;

  const mountedRef = useRef(false);
  const launchSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      launchSeqRef.current += 1;
    };
  }, []);

  const runtimeTabId = tabId
    ? previewRuntimeTabId(threadRef, previewState.serverEpoch, tabId)
    : null;
  const snapshot = tabId ? (previewState.sessions[tabId] ?? null) : null;
  const desktopOverlay =
    locallyHosted && tabId ? (previewState.desktopByTabId[tabId] ?? null) : null;
  const activeSimulator = snapshot?.simulator ?? simulator;
  const navStatus = snapshot?.navStatus ?? { _tag: "Idle" as const };
  const loading = desktopOverlay?.loading ?? navStatus._tag === "Loading";
  const isUnreachable = navStatus._tag === "LoadFailed";

  // Keep backing simulator session alive while the user is watching or interacting with it.
  useEffect(() => {
    if (visible && tabId) {
      void reportActivity({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, tabId, interacted: true },
      });
    }
  }, [reportActivity, tabId, threadRef.environmentId, threadRef.threadId, visible]);

  const lastActivityMsRef = useRef(0);
  const reportChromeActivity = useCallback(() => {
    if (!tabId || Date.now() - lastActivityMsRef.current < 1_000) return;
    lastActivityMsRef.current = Date.now();
    void reportActivity({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, tabId, interacted: true, pageInput: true },
    });
  }, [reportActivity, tabId, threadRef.environmentId, threadRef.threadId]);

  const [reconnecting, setReconnecting] = useState(false);
  const reconnectingRef = useRef(false);
  const [shuttingDown, setShuttingDown] = useState(false);
  const shuttingDownRef = useRef(false);

  const handleOpenSettings = useCallback(() => {
    void navigate({ to: "/settings/devices" });
  }, [navigate]);

  const handleReload = useCallback(() => {
    if (!tabId) return;
    if (localPreviewBridge && runtimeTabId) {
      void localPreviewBridge.refresh(runtimeTabId);
      return;
    }
    void remoteInput({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        tabId: PreviewTabId.make(tabId),
        action: { kind: "history", action: "reload" },
      },
    });
  }, [localPreviewBridge, remoteInput, runtimeTabId, tabId, threadRef]);

  const handleReconnect = useCallback(async () => {
    if (!activeSimulator || !isPrimary || reconnectingRef.current) return;
    const seq = ++launchSeqRef.current;
    reconnectingRef.current = true;
    setReconnecting(true);
    try {
      const outcome = await viewDeviceRef.current({
        environmentId: threadRef.environmentId,
        input: { platform: activeSimulator.platform, id: activeSimulator.deviceId },
      });
      if (!mountedRef.current || launchSeqRef.current !== seq) return;
      const failure = deviceFailureMessage(
        outcome,
        `Couldn't reconnect to ${activeSimulator.deviceName}.`,
      );
      if (failure !== null) {
        toastManager.add({
          type: "error",
          title: `Couldn't reconnect to ${activeSimulator.deviceName}`,
          description: failure,
        });
        return;
      }
      if (outcome._tag !== "Success") return;
      if (runtimeTabId && localPreviewBridge) {
        try {
          await localPreviewBridge.navigate(runtimeTabId, outcome.value.url);
        } catch (error) {
          if (!mountedRef.current || launchSeqRef.current !== seq) return;
          toastManager.add({
            type: "error",
            title: `Couldn't reconnect to ${activeSimulator.deviceName}`,
            description:
              error instanceof Error
                ? error.message
                : `Couldn't load the live stream for ${activeSimulator.deviceName}.`,
          });
        }
      } else if (tabId) {
        const remoteOutcome = await remoteInput({
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            tabId: PreviewTabId.make(tabId),
            action: { kind: "navigate", url: outcome.value.url },
          },
        });
        if (!mountedRef.current || launchSeqRef.current !== seq) return;
        if (remoteOutcome._tag === "Failure") {
          const error = squashAtomCommandFailure(remoteOutcome);
          toastManager.add({
            type: "error",
            title: `Couldn't reconnect to ${activeSimulator.deviceName}`,
            description:
              error instanceof Error
                ? error.message
                : `Couldn't load the live stream for ${activeSimulator.deviceName}.`,
          });
        }
      }
    } finally {
      reconnectingRef.current = false;
      if (mountedRef.current && launchSeqRef.current === seq) {
        setReconnecting(false);
      }
    }
  }, [
    activeSimulator,
    isPrimary,
    localPreviewBridge,
    remoteInput,
    runtimeTabId,
    tabId,
    threadRef.environmentId,
    threadRef.threadId,
  ]);

  const handleSwitchDevice = useCallback(() => {
    if (tabId) {
      void closePreviewSession({
        closePreview,
        snapshot,
        tabId,
        threadRef,
      });
    }
    useRightPanelStore.getState().resetSimulatorToPicker(threadRef, surfaceId);
  }, [closePreview, snapshot, surfaceId, tabId, threadRef]);

  const handleShutDownDevice = useCallback(async () => {
    if (!activeSimulator || !isPrimary || shuttingDownRef.current) return;
    shuttingDownRef.current = true;
    try {
      const confirmed = await confirmInApp(
        `Shut down ${activeSimulator.deviceName}? Apps running inside it will stop.`,
        { confirmLabel: "Shut down" },
      );
      if (!confirmed || !mountedRef.current) return;
      setShuttingDown(true);
      const outcome = await setDevicePowerRef.current({
        environmentId: threadRef.environmentId,
        input: { platform: activeSimulator.platform, id: activeSimulator.deviceId, on: false },
      });
      if (!mountedRef.current) return;
      setShuttingDown(false);
      const failure = deviceFailureMessage(
        outcome,
        `Couldn't shut down ${activeSimulator.deviceName}.`,
      );
      if (failure !== null) {
        toastManager.add({
          type: "error",
          title: `Couldn't shut down ${activeSimulator.deviceName}`,
          description: failure,
        });
        return;
      }
      handleSwitchDevice();
    } finally {
      shuttingDownRef.current = false;
      if (mountedRef.current) {
        setShuttingDown(false);
      }
    }
  }, [activeSimulator, handleSwitchDevice, isPrimary, threadRef.environmentId]);

  if (tabId === null) {
    return (
      <SimulatorDevicePicker
        surfaceId={surfaceId}
        threadRef={threadRef}
        isPrimary={isPrimary}
        onManage={handleOpenSettings}
        onLaunchDevice={async (device) => {
          const seq = ++launchSeqRef.current;
          const viewOutcome = await viewDeviceRef.current({
            environmentId: threadRef.environmentId,
            input: { platform: device.platform, id: device.id },
          });
          if (!mountedRef.current || launchSeqRef.current !== seq) return null;
          const viewFailure = deviceFailureMessage(viewOutcome, `Couldn't open ${device.name}.`);
          if (viewFailure !== null) return viewFailure;
          if (viewOutcome._tag !== "Success") return `Couldn't open ${device.name}.`;

          const simMeta: PreviewSimulatorMeta = {
            platform: device.platform,
            deviceId: device.id,
            deviceName: device.name,
            deviceKind: device.kind,
          };
          const sessionOutcome = await openPreviewSession({
            openPreview: openPreviewRef.current,
            threadRef,
            url: viewOutcome.value.url,
            simulator: simMeta,
          });
          if (sessionOutcome._tag === "Failure") {
            if (!mountedRef.current || launchSeqRef.current !== seq) return null;
            return `Couldn't start simulator stream for ${device.name}.`;
          }
          // The WebSocket "opened" event often arrives before the RPC response
          // settles and promotes `simulator:new` to `simulator:<tabId>`, which
          // unmounts this picker instance. Never tear down a session that is
          // already adopted (or whose picker surface is still open in the panel).
          const threadRightPanel = selectThreadRightPanelState(
            useRightPanelStore.getState().byThreadKey,
            threadRef,
          );
          const alreadyAdopted = threadRightPanel.surfaces.some(
            (surface) =>
              surface.kind === "simulator" && surface.resourceId === sessionOutcome.value.tabId,
          );
          const pickerStillOpen = threadRightPanel.surfaces.some(
            (surface) => surface.id === surfaceId,
          );
          if (!alreadyAdopted && !pickerStillOpen) {
            void closePreviewSession({
              closePreview,
              snapshot: sessionOutcome.value,
              tabId: sessionOutcome.value.tabId,
              threadRef,
            });
            return null;
          }
          if (!alreadyAdopted) {
            useRightPanelStore
              .getState()
              .openSimulator(
                threadRef,
                { tabId: sessionOutcome.value.tabId, simulator: simMeta },
                { replaceSurfaceId: surfaceId },
              );
          }
          return null;
        }}
      />
    );
  }

  const DeviceGlyph = activeSimulator?.deviceKind === "tablet" ? TabletIcon : SmartphoneIcon;

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-background"
      data-simulator-surface={tabId}
      data-thread-key={scopedThreadKey(threadRef)}
      onPointerDownCapture={reportChromeActivity}
      onKeyDownCapture={reportChromeActivity}
    >
      {/* Simulator-native toolbar (no web URL bar, DevTools, or Pick Element) */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border bg-card/40 px-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <DeviceGlyph className="size-3.5 shrink-0 text-gold-500" />
          <span className="truncate text-xs font-medium text-foreground">
            {activeSimulator?.deviceName ?? "Simulator"}
          </span>
          {activeSimulator ? (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              {platformLabel(activeSimulator.platform)}
            </span>
          ) : null}
          {loading || reconnecting ? (
            <Spinner className="size-3 shrink-0 text-muted-foreground" />
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={handleSwitchDevice}
                  aria-label="Switch simulator"
                />
              }
            >
              <ArrowLeftRightIcon className="mr-1 size-3" />
              <span className="hidden sm:inline">Switch</span>
            </TooltipTrigger>
            <TooltipPopup>Switch simulator or emulator</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  onClick={handleReload}
                  aria-label="Reload simulator stream"
                />
              }
            >
              <RefreshCwIcon className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup>Reload simulator stream</TooltipPopup>
          </Tooltip>
          {isPrimary && activeSimulator ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    disabled={shuttingDown}
                    onClick={() => void handleShutDownDevice()}
                    aria-label={`Shut down ${activeSimulator.deviceName}`}
                  />
                }
              >
                {shuttingDown ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <PowerIcon className="size-3.5" />
                )}
              </TooltipTrigger>
              <TooltipPopup>Shut down {activeSimulator.deviceName}</TooltipPopup>
            </Tooltip>
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  onClick={handleOpenSettings}
                  aria-label="Manage simulators"
                />
              }
            >
              <Settings2Icon className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup>Manage simulators</TooltipPopup>
          </Tooltip>
        </div>
      </div>

      {/* Live device stream powered by the hosted browser engine underneath */}
      <div className="relative min-h-0 flex-1 overflow-hidden bg-background">
        {runtimeTabId && snapshot ? (
          locallyHosted ? (
            <BrowserSurfaceSlot
              key={runtimeTabId}
              tabId={runtimeTabId}
              visible={visible && !isUnreachable}
              audible={visible && !isUnreachable}
              className="absolute inset-0 h-full w-full"
            />
          ) : (
            <RemoteBrowserFrame
              key={tabId}
              threadRef={threadRef}
              tabId={tabId}
              agentControl="none"
              inputBlocked={false}
              visible={visible && !isUnreachable}
              className="absolute inset-0 h-full w-full"
            />
          )
        ) : (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
            <Spinner className="size-4" />
            <span>Connecting to {activeSimulator?.deviceName ?? "simulator"}…</span>
          </div>
        )}

        {isUnreachable ? (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-4 bg-background px-6 text-center">
            <div className="flex size-11 items-center justify-center rounded-xl border border-border bg-card">
              <WifiOffIcon className="size-5 text-muted-foreground" />
            </div>
            <div className="max-w-sm space-y-1">
              <h3 className="text-sm font-medium text-foreground">Simulator stream disconnected</h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {activeSimulator
                  ? `${activeSimulator.deviceName} stopped streaming or was shut down.`
                  : "The simulator viewer stream is currently unavailable."}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {isPrimary && activeSimulator ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={reconnecting}
                  onClick={() => void handleReconnect()}
                >
                  {reconnecting ? <Spinner className="mr-1.5 size-3.5" /> : null}
                  Reconnect
                </Button>
              ) : (
                <Button type="button" size="sm" onClick={handleReload}>
                  Reload stream
                </Button>
              )}
              <Button type="button" size="sm" variant="outline" onClick={handleSwitchDevice}>
                Switch simulator
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

const COLLAPSED_COUNT = 8;

function SimulatorDevicePicker({
  surfaceId,
  threadRef,
  isPrimary,
  onManage,
  onLaunchDevice,
}: {
  readonly surfaceId: string;
  readonly threadRef: ScopedThreadRef;
  readonly isPrimary: boolean;
  readonly onManage: () => void;
  readonly onLaunchDevice: (device: DeviceSummary) => Promise<string | null>;
}) {
  const {
    result,
    error: listError,
    refreshing,
    refresh,
    patchDevice,
  } = useDeviceList(isPrimary ? threadRef.environmentId : null);
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const openingRef = useRef(false);
  const pickerMountedRef = useRef(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    pickerMountedRef.current = true;
    return () => {
      pickerMountedRef.current = false;
    };
  }, []);

  const handleSelectDevice = async (device: DeviceSummary) => {
    if (openingRef.current) return;
    openingRef.current = true;
    const key = deviceKey(device);
    setOpeningKey(key);
    setOpenError(null);
    if (device.state === "off") {
      patchDevice(key, { state: "starting" });
    }
    try {
      const failure = await onLaunchDevice(device);
      if (!pickerMountedRef.current) return;
      setOpeningKey(null);
      void refresh();
      if (failure !== null) {
        setOpenError(failure);
      }
    } finally {
      openingRef.current = false;
    }
  };

  const hasAvailablePlatform =
    result !== null && result.platforms.some((platform) => platform.available);
  const devices = result ? orderDevicesForOpening(result.devices) : [];
  const shown = showAll ? devices : devices.slice(0, COLLAPSED_COUNT);

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-background"
      data-simulator-picker={surfaceId}
      data-thread-key={scopedThreadKey(threadRef)}
    >
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border bg-card/40 px-2.5">
        <div className="flex items-center gap-2">
          <SmartphoneIcon className="size-3.5 text-gold-500" />
          <span className="text-xs font-medium text-foreground">Simulator</span>
        </div>
        <div className="flex items-center gap-1">
          {isPrimary ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              disabled={refreshing}
              onClick={() => void refresh()}
              aria-label="Refresh simulators"
            >
              <RefreshCwIcon className={refreshing ? "size-3.5 animate-spin" : "size-3.5"} />
            </Button>
          ) : null}
          <Button type="button" size="xs" variant="ghost" onClick={onManage}>
            Manage
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 overflow-y-auto px-5 py-8">
        <div className="m-auto flex w-full max-w-xl flex-col gap-5">
          {!isPrimary ? (
            <div className="flex flex-col items-center gap-3 text-balance text-center">
              <div className="flex size-11 items-center justify-center rounded-xl border border-border bg-card">
                <SmartphoneIcon className="size-5 text-muted-foreground" />
              </div>
              <h3 className="text-sm font-medium text-foreground">
                Simulators run on the primary computer
              </h3>
              <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
                Start a simulator from the primary desktop app to stream and control it live here.
              </p>
            </div>
          ) : result === null && listError !== null ? (
            <div className="flex flex-col items-center gap-3 text-center">
              <p className="text-xs text-destructive">{listError}</p>
              <Button type="button" size="sm" variant="outline" onClick={() => void refresh()}>
                Try again
              </Button>
            </div>
          ) : result === null ? (
            <div className="flex flex-col items-center gap-2.5 py-8 text-xs text-muted-foreground">
              <Spinner className="size-4" />
              <span>Loading simulators…</span>
            </div>
          ) : !hasAvailablePlatform ? (
            <div className="flex flex-col items-center gap-3 text-balance text-center">
              <div className="flex size-11 items-center justify-center rounded-xl border border-border bg-card">
                <SmartphoneIcon className="size-5 text-muted-foreground" />
              </div>
              <h3 className="text-sm font-medium text-foreground">No simulator tools detected</h3>
              <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
                Install Xcode (macOS) for iOS simulators or Android Studio for Android emulators,
                then check Settings → Simulators.
              </p>
              <Button type="button" size="sm" variant="outline" onClick={onManage}>
                Open Settings → Simulators
              </Button>
            </div>
          ) : (
            <section className="flex flex-col gap-3" aria-labelledby="simulator-picker-heading">
              <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
                <div className="flex items-center gap-2">
                  <SmartphoneIcon className="size-4 shrink-0" />
                  <h2 id="simulator-picker-heading" className="font-medium text-foreground">
                    Choose a simulator
                  </h2>
                </div>
                <Button type="button" size="xs" variant="ghost" onClick={onManage}>
                  <PlusIcon className="mr-1 size-3" />
                  Add simulator
                </Button>
              </div>

              <div className="flex flex-col divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70 bg-card/30">
                {shown.length === 0 ? (
                  <button
                    type="button"
                    onClick={onManage}
                    className="flex w-full items-center gap-3 px-3 py-3 text-left hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                      <PlusIcon className="size-4" />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-sm font-medium">
                        Add a simulator or emulator
                      </span>
                      <span className="truncate text-xs text-muted-foreground">
                        Choose any iPhone, iPad, or Android model in Settings → Simulators.
                      </span>
                    </span>
                  </button>
                ) : (
                  shown.map((device) => {
                    const key = deviceKey(device);
                    const isOpening = openingKey === key;
                    const Glyph = device.kind === "tablet" ? TabletIcon : SmartphoneIcon;
                    return (
                      <button
                        key={key}
                        type="button"
                        disabled={openingKey !== null}
                        aria-busy={isOpening}
                        onClick={() => void handleSelectDevice(device)}
                        className={
                          isOpening
                            ? "group flex w-full items-center gap-3 px-3 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            : "group flex w-full items-center gap-3 px-3 py-3 text-left hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60"
                        }
                      >
                        <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                          <Glyph className="size-4" />
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-foreground">
                              {device.name}
                            </span>
                            <span className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-[9.5px] text-muted-foreground">
                              {platformLabel(device.platform)}
                            </span>
                          </span>
                          <span className="truncate text-xs text-muted-foreground">
                            {isOpening
                              ? device.state === "on"
                                ? "Opening live stream…"
                                : "Starting… the first start can take a minute."
                              : describeDevice(device) || deviceStateLabel(device.state)}
                          </span>
                        </span>
                        <DeviceStateIndicator state={isOpening ? "starting" : device.state} />
                      </button>
                    );
                  })
                )}
              </div>

              {openError ? (
                <p className="px-1 text-xs text-destructive" role="alert">
                  {openError}
                </p>
              ) : null}

              {devices.length > COLLAPSED_COUNT ? (
                <button
                  type="button"
                  className="self-start px-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                  onClick={() => setShowAll((current) => !current)}
                >
                  {showAll ? "Show fewer" : `Show all ${devices.length} devices`}
                </button>
              ) : null}

              <p className="px-1 text-xs text-muted-foreground">
                Select a simulator to stream and control it live here — click, drag, scroll, and
                type.
              </p>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

function DeviceStateIndicator({ state }: { readonly state: DeviceSummary["state"] }) {
  if (state === "starting" || state === "stopping") {
    return <Spinner className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return (
    <span
      aria-label={deviceStateLabel(state)}
      className={
        state === "on"
          ? "size-2 shrink-0 rounded-full bg-success"
          : "size-2 shrink-0 rounded-full bg-muted-foreground/40"
      }
    />
  );
}
