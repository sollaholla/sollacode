"use client";

import type { RemoteClickFeedback } from "@t3tools/client-runtime/preview/click-feedback";
import type {
  RemoteControlInput,
  RemoteControlPointerButton,
  RemoteControlSession,
} from "@t3tools/contracts";
import {
  type RefObject,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useIsomorphicLayoutEffect } from "~/hooks/useLatestRef";
import type { FpsMovementCode } from "../remoteControlFpsController";
import {
  controllerPlatform,
  normalizeRemoteControlKeyCode,
  normalizedRemotePoint,
  type objectContainContentRect,
  remotePointerButton,
  requestPointerLockIfSupported,
  shouldForwardEscapeOnPointerUnlock,
  shouldForwardRemoteSurfaceInput,
} from "../remoteControlInput";
import type { createRemoteControlInputScheduler } from "../remoteControlInputScheduler";
import { clampPointerDelta } from "../remoteControlPointerMotion";
import { createTouchActionMenu, TOUCH_TAP_GRACE_MS, type TouchMenuState } from "../touchActionMenu";
import type { RemotePointerSample } from "./remoteControlViewerHelpers";

export interface UseRemoteControlInputOptions {
  readonly surfaceElementRef: RefObject<HTMLDivElement | null>;
  readonly sessionRef: RefObject<RemoteControlSession | null>;
  readonly remoteLocked: boolean;
  readonly remoteLockedRef: RefObject<boolean>;
  readonly canPointer: boolean;
  readonly canKeyboard: boolean;
  readonly canControl: boolean;
  readonly zoomViewAdjustingRef: RefObject<boolean>;
  readonly clickFeedback: RemoteClickFeedback;
  readonly inputScheduler: ReturnType<typeof createRemoteControlInputScheduler>;
  readonly enqueueInput: (input: RemoteControlInput) => void;
  readonly remoteSurfaceRect: () => ReturnType<typeof objectContainContentRect> | null;
  readonly clearInputError: () => void;
}

/**
 * Manages remote surface input capture, pointer lock mirroring, touch radial
 * actions, pointer/wheel/keyboard forwarding, and held-input release.
 */
export function useRemoteControlInput(options: UseRemoteControlInputOptions) {
  const {
    surfaceElementRef,
    sessionRef,
    remoteLocked,
    remoteLockedRef,
    canPointer,
    canKeyboard,
    canControl,
    zoomViewAdjustingRef,
    clickFeedback,
    inputScheduler,
    enqueueInput,
    remoteSurfaceRect,
    clearInputError,
  } = options;

  const [inputCaptured, setInputCaptured] = useState(false);
  const inputCapturedRef = useRef(false);
  const [pointerLocked, setPointerLocked] = useState(false);
  const pointerLockedRef = useRef(false);
  const programmaticPointerUnlockRef = useRef(false);
  const pressedKeysRef = useRef(new Map<string, string>());
  const [touchMenu, setTouchMenu] = useState<TouchMenuState | null>(null);
  const touchCallbacksRef = useRef<Parameters<typeof createTouchActionMenu>[0] | null>(null);
  const [touchActions] = useState(() =>
    createTouchActionMenu({
      menu: (state) => {
        if (state) clickFeedback.cancelPress();
        setTouchMenu(state);
      },
      pointer: (...args) => touchCallbacksRef.current?.pointer(...args),
      scroll: (...args) => touchCallbacksRef.current?.scroll(...args),
      tapGraceMs: TOUCH_TAP_GRACE_MS,
    }),
  );
  const pressedPointerButtonRef = useRef<RemoteControlPointerButton | null>(null);
  const lastPointerPointRef = useRef({ x: 0.5, y: 0.5 });
  const platform = useMemo(() => controllerPlatform(navigator.userAgent), []);

  const releasePressedInputs = useCallback(() => {
    touchActions.cancel();
    for (const [code, key] of pressedKeysRef.current) {
      enqueueInput({ type: "key", action: "up", code, key, repeat: false });
    }
    pressedKeysRef.current.clear();
    const pressedPointerButton = pressedPointerButtonRef.current;
    if (pressedPointerButton) {
      enqueueInput({
        type: "pointer",
        action: "up",
        ...lastPointerPointRef.current,
        button: pressedPointerButton,
      });
    }
    pressedPointerButtonRef.current = null;
  }, [enqueueInput, touchActions]);

  const releaseInputCapture = useCallback(() => {
    inputCapturedRef.current = false;
    setInputCaptured(false);
    releasePressedInputs();
  }, [releasePressedInputs]);

  const captureInput = useCallback(() => {
    inputCapturedRef.current = true;
    setInputCaptured(true);
    clearInputError();
  }, [clearInputError]);

  const resetInputForClose = useCallback(() => {
    inputCapturedRef.current = false;
    setInputCaptured(false);
    pressedKeysRef.current.clear();
  }, []);

  /**
   * Mirror the remote pointer grab into browser pointer lock.
   *
   * Without this the local cursor keeps wandering across the viewer — and off
   * it — while the remote cursor is pinned inside a game, so the two disagree
   * about where the mouse is and the local pointer eventually leaves the
   * window entirely. Pointer lock also unlocks `movementX/Y`, which is the
   * only way to get the relative deltas mouse-look needs.
   *
   * Escape exits pointer lock natively and the browser consumes that key event.
   * `pointerlockchange` is therefore also the only reliable place to forward
   * the same Escape edge to the host. Programmatic exits are marked separately
   * so closing the dialog or leaving control mode never invents a key press.
   */
  useEffect(() => {
    const handlePointerLockChange = () => {
      const wasLocked = pointerLockedRef.current;
      const locked = document.pointerLockElement === surfaceElementRef.current;
      const programmatic = programmaticPointerUnlockRef.current;
      programmaticPointerUnlockRef.current = false;
      pointerLockedRef.current = locked;
      setPointerLocked(locked);
      // A mode edge invalidates any unsent motion sampled in the previous mode.
      inputScheduler.discardPointerMotion();
      if (
        shouldForwardEscapeOnPointerUnlock({
          wasLocked,
          isLocked: locked,
          programmatic,
          inputCaptured: inputCapturedRef.current,
          keyboardGranted:
            sessionRef.current?.status === "approved" &&
            sessionRef.current.grantedCapabilities.includes("keyboard"),
          documentVisible: document.visibilityState === "visible",
          documentFocused: document.hasFocus(),
        })
      ) {
        enqueueInput({ type: "key", action: "down", code: "Escape", key: "Escape", repeat: false });
        enqueueInput({ type: "key", action: "up", code: "Escape", key: "Escape", repeat: false });
      }
    };
    document.addEventListener("pointerlockchange", handlePointerLockChange);
    return () => {
      document.removeEventListener("pointerlockchange", handlePointerLockChange);
      pointerLockedRef.current = false;
      inputScheduler.discardPointerMotion();
    };
  }, [enqueueInput, inputScheduler, sessionRef, surfaceElementRef]);

  useEffect(() => {
    if (!inputCaptured) return;
    const handleWindowBlur = () => releaseInputCapture();
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") releaseInputCapture();
    };
    window.addEventListener("blur", handleWindowBlur);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("blur", handleWindowBlur);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [inputCaptured, releaseInputCapture]);

  useEffect(
    () => () => {
      inputCapturedRef.current = false;
      inputScheduler.clear();
      touchActions.cancel();
      pressedKeysRef.current.clear();
      pressedPointerButtonRef.current = null;
    },
    [inputScheduler, touchActions],
  );

  useEffect(() => {
    if (!canPointer) releasePressedInputs();
  }, [canPointer, releasePressedInputs]);

  /**
   * Ask the browser to actually lock the mouse to the surface. Chromium only
   * grants pointer lock with transient user activation, so a request fired
   * from an effect (the host reporting "locked" mid-session) can be refused
   * even with the permission granted. This is therefore called from BOTH
   * places: the state effect below (works when the state change follows a
   * recent click) and directly inside pointer-down handlers, where activation
   * is guaranteed — the first click on the surface after a game grabs the
   * remote cursor is what reliably engages the local lock.
   */
  const engagePointerLock = useCallback(() => {
    const surface = surfaceElementRef.current;
    if (!surface || document.pointerLockElement === surface) return;
    requestPointerLockIfSupported(surface);
  }, [surfaceElementRef]);

  useEffect(() => {
    const surface = surfaceElementRef.current;
    if (!surface) return;
    if (remoteLocked && inputCaptured && canPointer) {
      engagePointerLock();
      return;
    }
    if (document.pointerLockElement === surface) {
      programmaticPointerUnlockRef.current = true;
      document.exitPointerLock();
    }
  }, [canPointer, engagePointerLock, inputCaptured, remoteLocked, surfaceElementRef]);

  useEffect(() => {
    if (!canControl && inputCaptured) releaseInputCapture();
  }, [canControl, inputCaptured, releaseInputCapture]);

  const sendPointer = (
    event: RemotePointerSample,
    action: "move" | "down" | "up",
    button = remotePointerButton(event.button),
  ) => {
    if (
      !shouldForwardRemoteSurfaceInput({
        viewAdjusting: zoomViewAdjustingRef.current,
        capabilityGranted: canPointer,
        inputCaptured: inputCapturedRef.current,
        kind: `pointer-${action}`,
        hasActivePointerPress: pressedPointerButtonRef.current !== null,
      })
    ) {
      return;
    }
    event.preventDefault();

    // Locked: the remote app is in mouse-look, so it reads deltas and the
    // cursor position is meaningless to it. The scheduler samples these at
    // display-frame cadence and keeps only one replaceable successor; there is
    // deliberately no residual motion to replay later.
    //
    // The HOST's lock state decides the mode, not just the local browser
    // lock: the moment a remote game captures the cursor, absolute warps
    // would spin its aim, and movementX/Y are available on ordinary moves
    // too. Local pointer lock (which can lag behind by one click) only adds
    // cursor confinement on top.
    if (pointerLockedRef.current || remoteLockedRef.current) {
      const point = lastPointerPointRef.current ?? { x: 0.5, y: 0.5 };
      if (action === "move") {
        const dx = clampPointerDelta(event.movementX);
        const dy = clampPointerDelta(event.movementY);
        if (dx !== 0 || dy !== 0) {
          enqueueInput({ type: "pointer", action, ...point, button, dx, dy });
        }
        return;
      }
      // A click must not carry motion, or pressing fire would nudge the aim.
      enqueueInput({ type: "pointer", action, ...point, button, dx: 0, dy: 0 });
      return;
    }

    const point = normalizedRemotePoint({
      clientX: event.clientX,
      clientY: event.clientY,
      rect: remoteSurfaceRect() ?? event.currentTarget.getBoundingClientRect(),
    });
    lastPointerPointRef.current = point;
    enqueueInput({
      type: "pointer",
      action,
      ...point,
      button,
    });
  };

  const sendWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (
      !shouldForwardRemoteSurfaceInput({
        viewAdjusting: zoomViewAdjustingRef.current,
        capabilityGranted: canPointer,
        inputCaptured: inputCapturedRef.current,
        kind: "wheel",
      })
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const point = normalizedRemotePoint({
      clientX: event.clientX,
      clientY: event.clientY,
      rect: remoteSurfaceRect() ?? event.currentTarget.getBoundingClientRect(),
    });
    enqueueInput({
      type: "wheel",
      ...point,
      deltaX: Math.max(-2_000, Math.min(2_000, event.deltaX)),
      deltaY: Math.max(-2_000, Math.min(2_000, event.deltaY)),
    });
  };

  useIsomorphicLayoutEffect(() => {
    touchCallbacksRef.current = {
      menu: setTouchMenu,
      pointer: (action, point, button) => {
        if (action === "up") {
          if (pressedPointerButtonRef.current === button) {
            enqueueInput({ type: "pointer", action: "up", ...lastPointerPointRef.current, button });
            pressedPointerButtonRef.current = null;
          }
          return;
        }
        const target = surfaceElementRef.current;
        if (!target) return;
        if (action === "down") {
          if (!canPointer || !inputCapturedRef.current || zoomViewAdjustingRef.current) return;
          pressedPointerButtonRef.current = button;
        }
        sendPointer(
          {
            button: button === "right" ? 2 : 0,
            clientX: point.x,
            clientY: point.y,
            movementX: 0,
            movementY: 0,
            currentTarget: target,
            preventDefault: () => {},
          },
          action,
          button,
        );
      },
      scroll: (anchor, delta) => {
        if (
          !shouldForwardRemoteSurfaceInput({
            viewAdjusting: zoomViewAdjustingRef.current,
            capabilityGranted: canPointer,
            inputCaptured: inputCapturedRef.current,
            kind: "wheel",
          })
        )
          return;
        const rect = remoteSurfaceRect();
        if (!rect) return;
        const point = normalizedRemotePoint({ clientX: anchor.x, clientY: anchor.y, rect });
        enqueueInput({
          type: "wheel",
          ...point,
          deltaX: Math.max(-2000, Math.min(2000, delta.x)),
          deltaY: Math.max(-2000, Math.min(2000, delta.y)),
        });
      },
    };
  });

  const sendFpsKey = useCallback(
    (code: string, key: string, action: "down" | "up") => {
      // Same gate as the physical keyboard path. The pad can be on screen with
      // capture lost — the host's lock state raises it, not this window's
      // focus — and without this it would keep feeding a surface the rest of
      // the component considers unfocused.
      if (
        !shouldForwardRemoteSurfaceInput({
          viewAdjusting: zoomViewAdjustingRef.current,
          capabilityGranted: canKeyboard,
          inputCaptured: inputCapturedRef.current,
          kind: "key",
        })
      ) {
        // A release still has to land, or the key stays down on the host
        // forever. Only new presses are suppressed.
        if (action === "down" || !pressedKeysRef.current.has(code)) return;
      }
      // Same one-edge-per-key bookkeeping the physical keyboard path uses, so
      // a thumb held on Sprint cannot stack duplicate downs, and a release
      // with nothing held is dropped rather than inventing an up edge.
      if (action === "down") {
        if (pressedKeysRef.current.has(code)) return;
        pressedKeysRef.current.set(code, key);
      } else if (!pressedKeysRef.current.delete(code)) {
        return;
      }
      enqueueInput({ type: "key", action, code, key, repeat: false });
    },
    [canKeyboard, enqueueInput, zoomViewAdjustingRef],
  );

  const sendFpsMovementKey = useCallback(
    (code: FpsMovementCode, action: "down" | "up") => {
      sendFpsKey(code, code.slice(3).toLowerCase(), action);
    },
    [sendFpsKey],
  );

  const sendKey = useCallback(
    (event: KeyboardEvent, action: "down" | "up") => {
      if (
        !event.code ||
        !shouldForwardRemoteSurfaceInput({
          viewAdjusting: zoomViewAdjustingRef.current,
          capabilityGranted: canKeyboard,
          inputCaptured: inputCapturedRef.current,
          kind: "key",
        })
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const code = normalizeRemoteControlKeyCode(event.code, platform);
      const pressedKey = pressedKeysRef.current.get(code);
      // One down edge holds the remote key until its up edge. Forwarding every
      // browser auto-repeat adds no state and creates a latency queue.
      if (action === "down") {
        if (event.repeat || pressedKey !== undefined) return;
        pressedKeysRef.current.set(code, event.key);
      } else {
        if (pressedKey === undefined) return;
        pressedKeysRef.current.delete(code);
      }
      enqueueInput({
        type: "key",
        action,
        code,
        key: (pressedKey ?? event.key).slice(0, 64),
        repeat: false,
      });
    },
    [canKeyboard, enqueueInput, platform, zoomViewAdjustingRef],
  );

  useEffect(() => {
    if (!inputCaptured || !canKeyboard) return;
    const handleKeyDown = (event: KeyboardEvent) => sendKey(event, "down");
    const handleKeyUp = (event: KeyboardEvent) => sendKey(event, "up");
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
    };
  }, [canKeyboard, inputCaptured, sendKey]);

  return {
    inputCaptured,
    inputCapturedRef,
    pointerLocked,
    pointerLockedRef,
    pressedPointerButtonRef,
    lastPointerPointRef,
    touchMenu,
    touchActions,
    releasePressedInputs,
    releaseInputCapture,
    captureInput,
    resetInputForClose,
    engagePointerLock,
    sendPointer,
    sendWheel,
    sendFpsKey,
    sendFpsMovementKey,
  };
}
