"use client";

import { splitTextRuns } from "@t3tools/client-runtime/preview/text-runs";
import {
  INITIAL_EVENT_CURSOR,
  takeUnseenEvents,
  type EventCursor,
} from "@t3tools/client-runtime/state/event-window";
import type {
  EnvironmentId,
  RemoteControlControllerStreamEvent,
  RemoteControlDisplay,
  RemoteControlInput,
  RemoteControlSession,
  RemoteControlVideoChunk,
} from "@t3tools/contracts";
import { type RefObject, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { useIsomorphicLayoutEffect, useLatestRef } from "~/hooks/useLatestRef";
import { useEnvironmentQuery } from "~/state/query";
import { remoteControlEnvironment } from "~/state/remoteControl";
import { useAtomCommand } from "~/state/use-atom-command";

import { useRemoteClickFeedback } from "../../preview/RemoteClickMarkers";
import {
  announceArrivingCopy,
  announceClipboardRead,
  copyArrivingText,
  readThisDeviceClipboard,
  remotePasteSteps,
} from "../../remoteView/remoteClipboard";
import { toastManager } from "../../ui/toast";
import { describeHostStatus } from "../remoteControlHostStatus";
import { createRemoteControlInputScheduler } from "../remoteControlInputScheduler";
import {
  FIRST_FRAME_SLOW_MS,
  REMOTE_CONTROL_COPY_TIMEOUT_MS,
  REMOTE_CONTROL_PASTE_MAX_CHARS,
  REMOTE_CONTROL_TEXT_MAX_CHARS,
  failureMessage,
} from "./remoteControlViewerHelpers";

export interface UseRemoteControlSessionOptions {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly open: boolean;
  readonly mediaEnabled: boolean;
  readonly hasRenderedFrame: boolean;
  readonly appendVideoChunk: (chunk: RemoteControlVideoChunk) => void;
  readonly zoomViewAdjustingRef: RefObject<boolean>;
  readonly onSessionStart: () => void;
  readonly onOpenChange: (open: boolean) => void;
}

/**
 * Coordinates the remote-control session lifecycle, broker watch stream,
 * input scheduler and acknowledgement receipts, and host clipboard actions.
 */
export function useRemoteControlSession(options: UseRemoteControlSessionOptions) {
  const {
    environmentId,
    environmentLabel,
    open,
    mediaEnabled,
    hasRenderedFrame,
    appendVideoChunk,
    zoomViewAdjustingRef,
    onSessionStart,
    onOpenChange,
  } = options;

  const generatedId = useId();
  const clientId = `controller-${generatedId}`;
  const [session, setSession] = useState<RemoteControlSession | null>(null);
  const [frameData, setFrameData] = useState<string | null>(null);
  const [displays, setDisplays] = useState<ReadonlyArray<RemoteControlDisplay>>([]);
  const [activeDisplayId, setActiveDisplayId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  // A host condition that suspends the stream without ending it — a UAC prompt
  // being the usual one. Cleared by the host reporting itself healthy again.
  const [hostNotice, setHostNotice] = useState<string | null>(null);
  // Mirrors the remote pointer grab. `remoteLocked` is what the host reports;
  // `pointerLocked` is what the browser actually granted, which can lag or be
  // refused (pointer lock needs a user gesture and can be denied outright).
  const [remoteLocked, setRemoteLocked] = useState(false);
  const remoteLockedRef = useRef(false);
  useIsomorphicLayoutEffect(() => {
    remoteLockedRef.current = remoteLocked;
  });
  // Host OS cursor shape, mirrored onto the local cursor while input is
  // captured so hovering a remote text field shows the beam, a link the hand.
  const [remoteCursorShape, setRemoteCursorShape] = useState("default");
  const [firstFrameSlow, setFirstFrameSlow] = useState(false);

  const requestStartedRef = useRef(false);
  const sessionRef = useLatestRef(session);
  const inputSequenceRef = useRef(0);
  /** Copy receipts awaited, by `${sessionId}:${sequence}`; null when none will come. */
  const copyReceiptsRef = useRef(new Map<string, (text: string | null) => void>());

  const { feedback: clickFeedback, markers: clickMarkers } = useRemoteClickFeedback(
    JSON.stringify([environmentId, session?.sessionId, session?.status, activeDisplayId]),
  );

  const requestAccess = useAtomCommand(remoteControlEnvironment.requestAccess, {
    label: "request remote control",
    reportFailure: false,
  });
  const cancel = useAtomCommand(remoteControlEnvironment.cancel, {
    label: "cancel remote control",
    reportFailure: false,
  });
  const sendInputCommand = useAtomCommand(remoteControlEnvironment.sendInput, {
    label: "send remote-control input",
    reportFailure: false,
  });
  const watch = useEnvironmentQuery(
    open && session
      ? remoteControlEnvironment.watch({
          environmentId,
          input: { sessionId: session.sessionId, mediaChannel: mediaEnabled },
        })
      : null,
  );

  const clearInputError = useCallback(() => {
    setInputError(null);
  }, []);

  useEffect(() => {
    if (!open || requestStartedRef.current) return;
    requestStartedRef.current = true;
    setError(null);
    setFrameData(null);
    onSessionStart();
    setFirstFrameSlow(false);

    void (async () => {
      const result = await requestAccess({
        environmentId,
        input: {
          clientId,
          requestedCapabilities: ["screen", "pointer", "keyboard"],
        },
      });
      if (result._tag === "Failure") {
        setError(failureMessage(result));
        return;
      }
      setSession(result.value);
    })();
  }, [clientId, environmentId, onSessionStart, open, requestAccess]);

  // Everything the host and broker have sent that this component has not yet
  // handled. `watch.data` is a window of recent events, not the latest one: an
  // instantly-approved session delivers "approved" and the retained video chunk
  // together, and reacting to only the newest of them left this on "Approve on
  // <host>" while the host streamed.
  const watchCursorRef = useRef<EventCursor>(INITIAL_EVENT_CURSOR);
  useEffect(() => {
    const unseen = takeUnseenEvents(watch.data, watchCursorRef.current);
    watchCursorRef.current = unseen.cursor;
    const applyWatchEvent = (event: RemoteControlControllerStreamEvent): void => {
      if (event.type === "input-acknowledged") {
        const key = `${event.sessionId}:${event.sequence}`;
        const copied = copyReceiptsRef.current.get(key);
        if (copied) {
          copyReceiptsRef.current.delete(key);
          // Not applied means the host copied nothing (or could not press keys).
          copied(event.applied ? (event.clipboardText ?? "") : "");
          return;
        }
        clickFeedback.settle(key, event.applied);
        return;
      }
      if (event.type === "video-chunk") {
        if (event.chunk.displays) setDisplays(event.chunk.displays);
        if (event.chunk.displayId) setActiveDisplayId(event.chunk.displayId);
        appendVideoChunk(event.chunk);
        return;
      }
      if (event.type === "pointer-lock-changed") {
        setRemoteLocked(event.locked);
        return;
      }
      if (event.type === "cursor-changed") {
        setRemoteCursorShape(event.shape);
        return;
      }
      if (event.type === "host-status") {
        // Transient by definition: the session is still approved and the stream
        // is expected back, so this is a notice rather than an error.
        setHostNotice(describeHostStatus(event.status));
        if (event.status.state === "ok") setInputError(null);
        return;
      }
      if (event.type === "frame") {
        setFrameData(`data:${event.frame.mimeType};base64,${event.frame.data}`);
        if (event.frame.displays) setDisplays(event.frame.displays);
        // Track what the host is actually sending rather than what we asked for,
        // so the picker self-corrects if a requested monitor was unavailable.
        if (event.frame.displayId) setActiveDisplayId(event.frame.displayId);
        return;
      }
      setSession(event.session);
      if (event.session.status === "declined") {
        setError(`${environmentLabel} declined the screen-sharing request.`);
      } else if (event.session.status === "failed") {
        setError(
          event.session.failureReason ?? `${environmentLabel} could not start screen sharing.`,
        );
      }
    };
    for (const event of unseen.events) applyWatchEvent(event);
  }, [appendVideoChunk, clickFeedback, environmentLabel, watch.data]);

  useEffect(() => {
    if (watch.error) setError(watch.error);
  }, [watch.error]);

  /**
   * Sends one input. A copy's text comes back on its receipt, to `onCopied`
   * (null when no receipt will come).
   */
  const dispatchInput = useCallback(
    async (input: RemoteControlInput, onCopied?: (text: string | null) => void) => {
      const currentSession = sessionRef.current;
      if (currentSession?.status !== "approved") {
        onCopied?.(null);
        return;
      }
      const sequence = inputSequenceRef.current++;
      const isCopy = input.type === "copy-selection";
      const acknowledge = (input.type === "pointer" && input.action === "down") || isCopy;
      const receiptKey = `${currentSession.sessionId}:${sequence}`;
      const clickId = acknowledge && !isCopy ? clickFeedback.submit(input, receiptKey) : null;
      if (isCopy) copyReceiptsRef.current.set(receiptKey, onCopied ?? (() => undefined));
      const outcome = await sendInputCommand({
        environmentId,
        input: {
          sessionId: currentSession.sessionId,
          sequence,
          input,
          ...(acknowledge ? { acknowledge: true } : {}),
        },
      });
      if (outcome._tag === "Failure") {
        if (clickId !== null) clickFeedback.settle(clickId, false);
        copyReceiptsRef.current.get(receiptKey)?.(null);
        copyReceiptsRef.current.delete(receiptKey);
        throw new Error(failureMessage(outcome));
      }
      // Recovery is only observable here, so a stale error must not outlive
      // the condition that caused it.
      setInputError((current) => (current === null ? current : null));
    },
    [clickFeedback, environmentId, sendInputCommand, sessionRef],
  );

  const inputScheduler = useMemo(
    () =>
      createRemoteControlInputScheduler({
        send: dispatchInput,
        onError: (cause) => {
          setInputError(
            cause instanceof Error && cause.message.trim()
              ? cause.message
              : "The remote computer could not apply that input.",
          );
        },
        scheduleFrame: (callback) => window.requestAnimationFrame(callback),
        cancelFrame: (handle) => window.cancelAnimationFrame(handle),
      }),
    [dispatchInput],
  );

  const enqueueInput = useCallback(
    (input: RemoteControlInput) => inputScheduler.enqueue(input),
    [inputScheduler],
  );

  const status = session?.status ?? "waiting-for-host-approval";
  const isWaiting = !error && status === "waiting-for-host-approval";
  const isApproved = !error && status === "approved";
  const isTerminal =
    status === "declined" || status === "cancelled" || status === "ended" || status === "failed";
  const canPointer = isApproved && session?.grantedCapabilities.includes("pointer") === true;
  const canKeyboard = isApproved && session?.grantedCapabilities.includes("keyboard") === true;
  const canControl = canPointer || canKeyboard;

  /**
   * Says so when the first frame is taking unusually long.
   *
   * The 5s video watchdog hands the session to JPEG silently, which fixes most
   * stalls without the user ever knowing. This covers the case that outlives
   * even that: approved, connected, and still nothing painted. It stays a
   * notice rather than an error — the session is not dead and frames may yet
   * arrive — so it only adds a line under the spinner.
   */
  useEffect(() => {
    if (!isApproved || hasRenderedFrame) {
      setFirstFrameSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setFirstFrameSlow(true), FIRST_FRAME_SLOW_MS);
    return () => window.clearTimeout(timer);
  }, [hasRenderedFrame, isApproved]);

  /**
   * Types this device's clipboard on the remote computer, line by line with
   * Enter between, as a touch keyboard's text would arrive. Read inside the
   * tap: Safari offers its clipboard only to a gesture.
   */
  const pasteIntoRemote = useCallback(async () => {
    const read = await readThisDeviceClipboard();
    if (read._tag !== "Text") {
      announceClipboardRead(read);
      return;
    }
    if (zoomViewAdjustingRef.current) return;
    const [text = ""] = splitTextRuns(read.text, REMOTE_CONTROL_PASTE_MAX_CHARS);
    for (const step of remotePasteSteps(text, REMOTE_CONTROL_TEXT_MAX_CHARS)) {
      if (step.kind === "text") {
        enqueueInput({ type: "text", text: step.text });
        continue;
      }
      enqueueInput({ type: "key", action: "down", code: "Enter", key: "Enter", repeat: false });
      enqueueInput({ type: "key", action: "up", code: "Enter", key: "Enter", repeat: false });
    }
    if (text.length < read.text.length) {
      toastManager.add({
        type: "info",
        title: `Pasted the first ${text.length.toLocaleString()} characters`,
        description: "Typing on the remote computer is slow, so long pastes are cut short.",
      });
    }
  }, [enqueueInput, zoomViewAdjustingRef]);

  /**
   * Copies what is selected on the remote computer onto this device. The
   * clipboard write starts inside the tap (Safari's rule); the host's answer
   * fills it, or nothing does within the wait.
   */
  const copyFromRemote = useCallback(() => {
    if (zoomViewAdjustingRef.current) return;
    const text = new Promise<string | null>((resolve) => {
      const timer = window.setTimeout(() => {
        toastManager.add({ type: "error", title: "The remote computer did not answer the copy" });
        resolve(null);
      }, REMOTE_CONTROL_COPY_TIMEOUT_MS);
      const finish = (value: string | null) => {
        window.clearTimeout(timer);
        resolve(value);
      };
      dispatchInput({ type: "copy-selection" }, finish).catch((cause: unknown) => {
        finish(null);
        toastManager.add({
          type: "error",
          title: "Could not copy from the remote computer",
          ...(cause instanceof Error ? { description: cause.message } : {}),
        });
      });
    });
    void copyArrivingText(text).then((outcome) =>
      announceArrivingCopy(outcome, "on the remote computer"),
    );
  }, [dispatchInput, zoomViewAdjustingRef]);

  // Receipts never come once the session is gone; nobody should wait on them.
  useEffect(() => {
    const receipts = copyReceiptsRef.current;
    return () => {
      for (const settle of receipts.values()) settle(null);
      receipts.clear();
    };
  }, [session?.sessionId]);

  const closeSession = async (onBeforeClose?: () => void) => {
    const current = session;
    requestStartedRef.current = false;
    setSession(null);
    setFrameData(null);
    setError(null);
    setInputError(null);
    setHostNotice(null);
    onBeforeClose?.();
    inputScheduler.clear();
    onOpenChange(false);
    if (
      current &&
      (current.status === "waiting-for-host-approval" || current.status === "approved")
    ) {
      await cancel({
        environmentId,
        input: { sessionId: current.sessionId },
      });
    }
  };

  return {
    session,
    sessionRef,
    frameData,
    displays,
    setDisplays,
    activeDisplayId,
    setActiveDisplayId,
    error,
    inputError,
    clearInputError,
    hostNotice,
    remoteLocked,
    remoteLockedRef,
    remoteCursorShape,
    firstFrameSlow,
    clickFeedback,
    clickMarkers,
    inputScheduler,
    enqueueInput,
    isWaiting,
    isApproved,
    isTerminal,
    canPointer,
    canKeyboard,
    canControl,
    pasteIntoRemote,
    copyFromRemote,
    closeSession,
  };
}
