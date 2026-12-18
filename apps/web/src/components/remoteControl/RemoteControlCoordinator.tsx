"use client";

import type { VideoStreamPublisher } from "@t3tools/client-runtime/media/video-stream-publisher";
import {
  INITIAL_EVENT_CURSOR,
  takeUnseenEvents,
  type EventCursor,
} from "@t3tools/client-runtime/state/event-window";
import type {
  EnvironmentId,
  RemoteControlDisplay,
  RemoteControlHost,
  RemoteControlHostStatus,
  RemoteControlHostStatusReason,
  RemoteControlHostStreamEvent,
  RemoteControlInput,
} from "@t3tools/contracts";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { useLatestRef } from "~/hooks/useLatestRef";
import {
  isRemoteControlDeviceRemembered,
  rememberRemoteControlDevice,
} from "~/remoteControlTrustedDevices";
import { usePrimaryEnvironment } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { remoteControlEnvironment } from "~/state/remoteControl";
import { useAtomCommand } from "~/state/use-atom-command";

import { acknowledgeRemoteClick } from "./acknowledgeRemoteClick";
import { pollRemoteControlPointer } from "./pollRemoteControlPointer";
import { classifyInputFailure, isSameHostStatus } from "./remoteControlHostStatus";
import { createRemoteControlInputScheduler } from "./remoteControlInputScheduler";
import {
  RemoteControlHostOverlays,
  type ActiveShare,
  type PendingApproval,
} from "./RemoteControlHostOverlays";
import { commandError, useRemoteControlHostCapture } from "./useRemoteControlHostCapture";

function hostPlatform(): RemoteControlHost["platform"] {
  const platform = navigator.userAgent.toLowerCase();
  if (platform.includes("mac")) return "macos";
  if (platform.includes("win")) return "windows";
  if (platform.includes("linux")) return "linux";
  return "unknown";
}

/** Copies the host's selection for a viewer; nothing copied when this desktop cannot. */
async function copyForViewer(
  bridge: NonNullable<typeof window.desktopBridge>,
): Promise<{ readonly copied: boolean; readonly text: string }> {
  try {
    return (await bridge.copyRemoteControlSelection?.()) ?? { copied: false, text: "" };
  } catch {
    return { copied: false, text: "" };
  }
}

export function RemoteControlCoordinator() {
  const environment = usePrimaryEnvironment();
  const bridge = window.desktopBridge;

  if (!bridge || !environment || environment.connection.phase !== "connected") return null;

  return (
    <RemoteControlHostCoordinator
      key={environment.environmentId}
      environmentId={environment.environmentId}
    />
  );
}

function RemoteControlHostCoordinator(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const bridge = window.desktopBridge!;
  /**
   * Latest cursor-capture state, refreshed on a timer rather than per frame.
   *
   * Every publish call stamps this so the controller learns about a game
   * grabbing the pointer without a channel of its own. Polling at 10Hz keeps
   * the helper round-trip off the frame path entirely — at 60fps a synchronous
   * query per frame would gate encoding on IPC latency, and lock transitions
   * are a human-scale event that does not need frame-accurate timing.
   */
  const pointerLockedRef = useRef(false);
  /** Latest host cursor shape from the same 10Hz poll; stamped per publish. */
  const cursorShapeRef = useRef<string | undefined>(undefined);
  const generatedId = useId();
  const clientId = `desktop-${generatedId}`;
  const host = useMemo<RemoteControlHost>(
    () => ({
      clientId,
      environmentId,
      platform: hostPlatform(),
      capabilities: ["screen", "pointer", "keyboard"],
    }),
    [clientId, environmentId],
  );
  const hostEvents = useEnvironmentQuery(
    remoteControlEnvironment.hostEvents({
      environmentId,
      input: host,
    }),
  );
  const respond = useAtomCommand(remoteControlEnvironment.respondToRequest, {
    label: "remote control approval",
    reportFailure: false,
  });
  const endByHost = useAtomCommand(remoteControlEnvironment.endByHost, {
    label: "stop remote control",
    reportFailure: false,
  });
  const reportHostStatus = useAtomCommand(remoteControlEnvironment.reportHostStatus, {
    label: "remote control host status",
    reportFailure: false,
  });
  const acknowledgeInput = useAtomCommand(remoteControlEnvironment.acknowledgeInput, {
    reportFailure: false,
  });
  const reportPointer = useAtomCommand(remoteControlEnvironment.reportPointer, {
    reportFailure: false,
  });
  const [legacyDemand, setLegacyDemand] = useState<{ sessionId: string; count: number } | null>(
    null,
  );
  const mediaPublisherRef = useRef<VideoStreamPublisher | null>(null);
  const [pending, setPending] = useState<PendingApproval | null>(null);
  const [active, setActive] = useState<ActiveShare | null>(null);
  const [isResponding, setIsResponding] = useState(false);
  const [rememberDevice, setRememberDevice] = useState(false);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [imageFallback, setImageFallback] = useState(false);
  const autoApprovalRequestIdRef = useRef<string | null>(null);
  const legacyWatchers =
    legacyDemand?.sessionId === active?.session.sessionId ? legacyDemand?.count : null;
  const activeRef = useLatestRef(active);
  const selectedDisplayIdRef = useRef<string | undefined>(undefined);
  const activeDisplayIdRef = useRef<string | undefined>(undefined);
  const displaysRef = useRef<ReadonlyArray<RemoteControlDisplay>>([]);
  // Set by the encoder effect so an incoming selection can restart capture
  // without this component re-rendering the whole session.
  const displaySelectionListenerRef = useRef<(() => void) | null>(null);
  // Same pattern for broker-requested encoder restarts: a controller that
  // subscribes mid-stream cannot decode a WebM container from the middle, so
  // the broker asks for a fresh init segment when a watcher attaches.
  const videoRestartListenerRef = useRef<(() => void) | null>(null);
  // Last status actually sent, so a condition that repeats on every dropped
  // event — which is what a UAC prompt does — is reported once.
  const lastHostStatusRef = useRef<RemoteControlHostStatus | null>(null);
  /**
   * The two conditions are tracked separately and reduced to one status,
   * rather than each path reporting its own.
   *
   * A UAC prompt causes both at the same time — input is refused and the
   * capture surface is lost — so last-writer-wins would have the notice
   * flapping between two descriptions of the same prompt. The input block is
   * the more specific and more actionable of the two, so it wins.
   */
  const inputBlockRef = useRef<RemoteControlHostStatusReason | null>(null);
  const secureDesktopPromptRef = useRef<boolean | undefined>(undefined);
  /**
   * Windows only: true while `SollaElevationService` is actively routing input
   * onto `WinSta0\Winlogon`. Flipping this switches capture seamlessly between
   * hardware display capture and elevated Winlogon frames.
   */
  const secureDesktopActiveRef = useRef(false);
  const captureInterruptedRef = useRef(false);
  /**
   * Input failing is not capture failing. Reporting them as one condition told
   * the viewer "the remote screen stopped being capturable" while frames were
   * arriving perfectly, which sent everyone looking at screen-recording
   * permission for what was a broken input helper.
   */
  const inputInterruptedRef = useRef(false);

  /**
   * Tells the controller that the host is temporarily unable to comply, or
   * that it can again. Never fails the session: this is the channel that keeps
   * a stream alive through a condition it used to die on.
   */
  const syncHostStatus = useCallback(() => {
    const current = activeRef.current;
    if (!current) return;
    const reason =
      inputBlockRef.current ??
      (captureInterruptedRef.current
        ? "capture-interrupted"
        : inputInterruptedRef.current
          ? "input-interrupted"
          : null);
    const status: RemoteControlHostStatus = reason
      ? {
          state: "interrupted",
          reason,
          ...(reason === "secure-desktop" && secureDesktopPromptRef.current !== undefined
            ? { secureDesktopPrompt: secureDesktopPromptRef.current }
            : {}),
        }
      : { state: "ok" };
    if (isSameHostStatus(lastHostStatusRef.current, status)) return;
    lastHostStatusRef.current = status;
    void reportHostStatus({
      environmentId,
      input: {
        clientId,
        connectionId: current.connectionId,
        sessionId: current.session.sessionId,
        status,
      },
    });
  }, [activeRef, clientId, environmentId, reportHostStatus]);

  const failActiveSession = useCallback(
    (session: ActiveShare, message: string) => {
      setCaptureError(message);
      setActive((current) =>
        current?.session.sessionId === session.session.sessionId ? null : current,
      );
      void endByHost({
        environmentId,
        input: {
          clientId,
          connectionId: session.connectionId,
          sessionId: session.session.sessionId,
          failureReason: message,
        },
      });
    },
    [clientId, endByHost, environmentId],
  );

  const updateSecureDesktopActive = useCallback((nextActive: boolean) => {
    if (secureDesktopActiveRef.current === nextActive) return;
    secureDesktopActiveRef.current = nextActive;
    mediaPublisherRef.current?.restartSource();
    videoRestartListenerRef.current?.();
  }, []);

  const dispatchHostInput = useCallback(
    async (input: RemoteControlInput) => {
      const current = activeRef.current;
      if (!current) return;
      try {
        const result = await bridge.sendRemoteControlInput({
          input,
          ...(activeDisplayIdRef.current !== undefined
            ? { displayId: activeDisplayIdRef.current }
            : {}),
        });
        // The host refusing input is a condition, not a failure: a UAC prompt,
        // the lock screen, or an elevated window owns the desktop temporarily.
        inputBlockRef.current = result.blocked ?? null;
        secureDesktopPromptRef.current = result.secureDesktopPrompt;
        updateSecureDesktopActive(result.secureDesktopActive === true);
        inputInterruptedRef.current = false;
        syncHostStatus();
        return result;
      } catch (cause: unknown) {
        const failure = classifyInputFailure(cause);
        if (failure.kind === "transient") {
          inputInterruptedRef.current = true;
          syncHostStatus();
        } else {
          setCaptureError(failure.message);
          setActive((value) =>
            value?.session.sessionId === current.session.sessionId ? null : value,
          );
          void bridge.resetRemoteControlInput();
          void endByHost({
            environmentId,
            input: {
              clientId,
              connectionId: current.connectionId,
              sessionId: current.session.sessionId,
              failureReason: failure.message,
            },
          });
        }
        // Rejecting tells the scheduler to discard any motion that became
        // stale while the native helper was unavailable.
        throw cause;
      }
    },
    [
      activeRef,
      bridge,
      clientId,
      endByHost,
      environmentId,
      syncHostStatus,
      updateSecureDesktopActive,
    ],
  );

  const hostInputScheduler = useMemo(
    () =>
      createRemoteControlInputScheduler({
        send: async (input) => {
          await dispatchHostInput(input);
        },
      }),
    [dispatchHostInput],
  );

  useEffect(() => {
    // Session transitions invalidate pending motion from the previous desktop.
    hostInputScheduler.clear();
    if (!active) {
      pointerLockedRef.current = false;
      // A new session must not inherit the previous one's reported condition,
      // or its first genuine outage would be de-duplicated away.
      lastHostStatusRef.current = null;
      inputBlockRef.current = null;
      secureDesktopPromptRef.current = undefined;
      secureDesktopActiveRef.current = false;
      captureInterruptedRef.current = false;
      return;
    }
    let cancelled = false;
    const poll = async () => {
      try {
        const result = await bridge.readRemoteControlPointerLock();
        if (cancelled) return;
        if (
          pointerLockedRef.current !== result.locked ||
          cursorShapeRef.current !== result.cursor
        ) {
          void reportPointer({
            environmentId,
            input: {
              clientId,
              connectionId: active.connectionId,
              sessionId: active.session.sessionId,
              pointerLocked: result.locked,
              ...(result.cursor ? { cursorShape: result.cursor } : {}),
            },
          });
        }
        pointerLockedRef.current = result.locked;
        cursorShapeRef.current = result.cursor;
        // This poll is the only thing still reaching the host while its input
        // is blocked, so it owns the recovery edge: nobody typing during a UAC
        // prompt would otherwise leave the viewer stuck on the warning.
        inputBlockRef.current = result.blocked ?? null;
        secureDesktopPromptRef.current = result.secureDesktopPrompt;
        updateSecureDesktopActive(result.secureDesktopActive === true);
        inputInterruptedRef.current = false;
        syncHostStatus();
      } catch {
        // An unavailable signal must not disturb the stream; absent lock state
        // just leaves the controller in absolute-pointer mode.
      }
    };
    const stopPolling = pollRemoteControlPointer(poll);
    return () => {
      cancelled = true;
      stopPolling();
      pointerLockedRef.current = false;
    };
  }, [
    active,
    bridge,
    clientId,
    environmentId,
    hostInputScheduler,
    reportPointer,
    syncHostStatus,
    updateSecureDesktopActive,
  ]);

  useEffect(() => () => hostInputScheduler.clear(), [hostInputScheduler]);

  // Every host event not yet handled, in order. `hostEvents.data` is a window
  // of recent events, because an atom shows only the newest event of a batch:
  // a key's `up` arriving with its `down` would leave the key stuck, and an
  // access request arriving with another event would never show its prompt.
  const hostCursorRef = useRef<EventCursor>(INITIAL_EVENT_CURSOR);
  useEffect(() => {
    const unseen = takeUnseenEvents(hostEvents.data, hostCursorRef.current);
    hostCursorRef.current = unseen.cursor;
    const applyHostEvent = (event: RemoteControlHostStreamEvent): void => {
      if (event.type === "video-demand") {
        setLegacyDemand({ sessionId: event.sessionId, count: event.legacyWatchers });
        return;
      }
      if (event.type === "input") {
        const current = activeRef.current;
        if (!current || current.session.sessionId !== event.sessionId) return;
        // Display selection retargets our own capture loop; it is never handed to
        // the OS input controller, which has no notion of it.
        if (event.input.type === "select-display") {
          selectedDisplayIdRef.current = event.input.displayId;
          displaySelectionListenerRef.current?.();
          mediaPublisherRef.current?.restartSource();
          return;
        }
        // The controller cannot decode our video; drop to JPEG for this session.
        if (event.input.type === "request-image-fallback") {
          setImageFallback(true);
          return;
        }
        // Expanded here rather than on the controller, because the right gesture
        // depends on the OS this host is running. Task View instead of Alt+Tab on
        // Windows: Alt+Tab only stays open while Alt is held, so a single tap
        // from a phone would flip to the last window instead of offering a
        // choice. Both of these open an overlay the user can then tap.
        if (event.input.type === "show-window-switcher") {
          const platform = hostPlatform();
          const modifier = platform === "macos" ? "ControlLeft" : "MetaLeft";
          const modifierKey = platform === "macos" ? "Control" : "Meta";
          const trigger = platform === "macos" ? "ArrowUp" : "Tab";
          for (const step of [
            { code: modifier, key: modifierKey, action: "down" as const },
            { code: trigger, key: trigger, action: "down" as const },
            { code: trigger, key: trigger, action: "up" as const },
            { code: modifier, key: modifierKey, action: "up" as const },
          ]) {
            hostInputScheduler.enqueue({
              type: "key",
              action: step.action,
              code: step.code,
              key: step.key,
              repeat: false,
            });
          }
          return;
        }
        // A viewer's Copy: the desktop presses this OS's copy shortcut and
        // reads back what it copied, which rides home on the receipt.
        if (event.input.type === "copy-selection") {
          void copyForViewer(bridge).then((copy) => {
            if (!event.acknowledge) return;
            return acknowledgeInput({
              environmentId,
              input: {
                clientId,
                connectionId: event.connectionId,
                sessionId: event.sessionId,
                sequence: event.sequence,
                applied: copy.copied,
                clipboardText: copy.text,
              },
            });
          });
          return;
        }
        if (event.acknowledge && event.input.type === "pointer" && event.input.action === "down") {
          hostInputScheduler.discardPointerMotion();
          void acknowledgeRemoteClick(
            () => dispatchHostInput(event.input),
            (applied) =>
              acknowledgeInput({
                environmentId,
                input: {
                  clientId,
                  connectionId: event.connectionId,
                  sessionId: event.sessionId,
                  sequence: event.sequence,
                  applied,
                },
              }),
          );
        } else {
          hostInputScheduler.enqueue(event.input);
        }
        return;
      }
      if (event.type === "video-restart-requested") {
        const current = activeRef.current;
        if (!current || current.session.sessionId !== event.sessionId) return;
        videoRestartListenerRef.current?.();
        return;
      }
      if (event.type === "access-requested") {
        const request = {
          connectionId: event.connectionId,
          requestId: event.requestId,
          session: event.session,
        };
        if (
          isRemoteControlDeviceRemembered(
            environmentId,
            event.session.requester.deviceId,
            event.session.requestedCapabilities,
          )
        ) {
          if (autoApprovalRequestIdRef.current === event.requestId) return;
          autoApprovalRequestIdRef.current = event.requestId;
          setPending(null);
          setIsResponding(true);
          void (async () => {
            try {
              const outcome = await respond({
                environmentId,
                input: {
                  clientId,
                  connectionId: event.connectionId,
                  requestId: event.requestId,
                  decision: "approve",
                  grantedCapabilities: event.session.requestedCapabilities,
                },
              });
              if (outcome._tag === "Failure") throw commandError(outcome);
              await bridge.activateRemoteControlHost().catch(() => undefined);
              setCaptureError(null);
              setActive({
                connectionId: event.connectionId,
                session: outcome.value,
              });
            } catch {
              // Trust only removes the consent prompt. Any stale connection or
              // capability mismatch falls back to the normal explicit prompt.
              setRememberDevice(false);
              setPending(request);
            } finally {
              setIsResponding(false);
            }
          })();
          return;
        }
        setRememberDevice(false);
        setPending(request);
        return;
      }
      if (event.type === "session-ended") {
        setPending((current) =>
          current?.session.sessionId === event.session.sessionId ? null : current,
        );
        setActive((current) =>
          current?.session.sessionId === event.session.sessionId ? null : current,
        );
      }
    };
    for (const event of unseen.events) applyHostEvent(event);
  }, [
    acknowledgeInput,
    activeRef,
    bridge,
    clientId,
    dispatchHostInput,
    environmentId,
    hostEvents.data,
    hostInputScheduler,
    respond,
  ]);

  useRemoteControlHostCapture({
    active,
    activeRef,
    bridge,
    clientId,
    environmentId,
    imageFallback,
    legacyWatchers,
    pointerLockedRef,
    cursorShapeRef,
    selectedDisplayIdRef,
    activeDisplayIdRef,
    displaysRef,
    secureDesktopActiveRef,
    captureInterruptedRef,
    mediaPublisherRef,
    displaySelectionListenerRef,
    videoRestartListenerRef,
    syncHostStatus,
    onSessionFailure: failActiveSession,
  });

  const answerRequest = async (
    decision: "approve" | "decline",
    access: "view" | "control" = "view",
  ) => {
    if (!pending) return;
    setIsResponding(true);
    try {
      const outcome = await respond({
        environmentId,
        input: {
          clientId,
          connectionId: pending.connectionId,
          requestId: pending.requestId,
          decision,
          ...(decision === "approve"
            ? {
                grantedCapabilities:
                  access === "control"
                    ? pending.session.requestedCapabilities
                    : (["screen"] as const),
              }
            : {}),
        },
      });
      if (outcome._tag === "Failure") throw commandError(outcome);
      if (decision === "approve") {
        await bridge.activateRemoteControlHost().catch(() => undefined);
        setCaptureError(null);
        if (rememberDevice) {
          rememberRemoteControlDevice(
            environmentId,
            pending.session.requester.deviceId,
            outcome.value.grantedCapabilities,
          );
        }
        setActive({
          connectionId: pending.connectionId,
          session: outcome.value,
        });
      }
      setRememberDevice(false);
      setPending(null);
    } catch (cause) {
      setCaptureError(
        cause instanceof Error
          ? cause.message
          : "The remote-control request could not be answered.",
      );
    } finally {
      setIsResponding(false);
    }
  };

  const stopSharing = async () => {
    if (!active) return;
    const ending = active;
    setActive(null);
    await bridge.resetRemoteControlInput().catch(() => undefined);
    const outcome = await endByHost({
      environmentId,
      input: {
        clientId,
        connectionId: ending.connectionId,
        sessionId: ending.session.sessionId,
      },
    });
    if (outcome._tag === "Failure") setCaptureError(commandError(outcome).message);
  };

  return (
    <RemoteControlHostOverlays
      active={active}
      pending={pending}
      isResponding={isResponding}
      rememberDevice={rememberDevice}
      captureError={captureError}
      onStopSharing={() => void stopSharing()}
      onRememberDeviceChange={setRememberDevice}
      onAnswerRequest={(decision, access) => void answerRequest(decision, access)}
      onDismissCaptureError={() => setCaptureError(null)}
    />
  );
}
