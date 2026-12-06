import { RemoteControlMediaDisplays } from "@t3tools/contracts";
import type { RemoteControlInput } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import type { PointerEvent as ReactPointerEvent, SyntheticEvent } from "react";

import { objectContainContentRect } from "../remoteControlInput";

/**
 * How long an approved session may show nothing before the spinner admits that
 * this is longer than it should be. Comfortably past the 5s video watchdog, so
 * a session that merely fell back to JPEG never trips it.
 */
export const FIRST_FRAME_SLOW_MS = 12_000;
/** Longest `text` input the remote-control contract accepts. */
export const REMOTE_CONTROL_TEXT_MAX_CHARS = 256;
/** Longest paste typed on a remote computer, which types it a key at a time. */
export const REMOTE_CONTROL_PASTE_MAX_CHARS = 2_000;
/** The host waits up to a second for its clipboard; this allows for the trip both ways. */
export const REMOTE_CONTROL_COPY_TIMEOUT_MS = 8_000;

export const isMediaDisplays = Schema.is(RemoteControlMediaDisplays);

export interface RemoteFrameSize {
  readonly width: number;
  readonly height: number;
}

export type RemotePointerSample = Pick<
  ReactPointerEvent<HTMLDivElement>,
  "button" | "clientX" | "clientY" | "movementX" | "movementY" | "currentTarget" | "preventDefault"
>;

export function failureMessage(result: Parameters<typeof squashAtomCommandFailure>[0]): string {
  const cause = squashAtomCommandFailure(result);
  return cause instanceof Error && cause.message.trim()
    ? cause.message
    : "Remote control could not be started.";
}

export function createPointerSample(event: ReactPointerEvent<HTMLDivElement>): RemotePointerSample {
  return {
    button: event.button,
    clientX: event.clientX,
    clientY: event.clientY,
    movementX: event.movementX,
    movementY: event.movementY,
    currentTarget: event.currentTarget,
    preventDefault: () => {},
  };
}

/**
 * The media elements fill the pane (so the stream scales up to the window,
 * fullscreen included) and object-contain letterboxes INSIDE the element —
 * so pointer math must use the picture's rectangle, not the element's.
 */
export function measureRemoteSurfaceRect(elements: {
  readonly canvas: HTMLCanvasElement | null;
  readonly video: HTMLVideoElement | null;
  readonly image: HTMLImageElement | null;
}): ReturnType<typeof objectContainContentRect> | null {
  const { canvas, video, image } = elements;
  if (canvas) {
    return objectContainContentRect(canvas.getBoundingClientRect(), {
      width: canvas.width,
      height: canvas.height,
    });
  }
  if (video) {
    return objectContainContentRect(video.getBoundingClientRect(), {
      width: video.videoWidth,
      height: video.videoHeight,
    });
  }
  if (image) {
    return objectContainContentRect(image.getBoundingClientRect(), {
      width: image.naturalWidth,
      height: image.naturalHeight,
    });
  }
  return null;
}

/**
 * Translates mobile virtual-keyboard edits on the hidden input element into
 * remote-control text or key events.
 */
export function forwardVirtualKeyboardBeforeInput(
  event: Pick<SyntheticEvent<HTMLInputElement>, "preventDefault" | "nativeEvent">,
  enqueueInput: (input: RemoteControlInput) => void,
): void {
  const native = event.nativeEvent as InputEvent;
  if (
    native.inputType === "insertText" ||
    native.inputType === "insertFromPaste" ||
    native.inputType === "insertCompositionText"
  ) {
    event.preventDefault();
    const text = native.data;
    if (text) enqueueInput({ type: "text", text: text.slice(0, REMOTE_CONTROL_TEXT_MAX_CHARS) });
    return;
  }
  if (native.inputType === "insertLineBreak") {
    event.preventDefault();
    enqueueInput({
      type: "key",
      action: "down",
      code: "Enter",
      key: "Enter",
      repeat: false,
    });
    enqueueInput({
      type: "key",
      action: "up",
      code: "Enter",
      key: "Enter",
      repeat: false,
    });
    return;
  }
  if (native.inputType === "deleteContentBackward") {
    event.preventDefault();
    enqueueInput({
      type: "key",
      action: "down",
      code: "Backspace",
      key: "Backspace",
      repeat: false,
    });
    enqueueInput({
      type: "key",
      action: "up",
      code: "Backspace",
      key: "Backspace",
      repeat: false,
    });
  }
}

export function describeRemoteControlDialogDescription(input: {
  readonly isWaiting: boolean;
  readonly isApproved: boolean;
  readonly canControl: boolean;
}): string {
  if (input.isWaiting) return "Waiting for approval on the remote computer…";
  if (input.isApproved) {
    return input.canControl
      ? "Interactive control over your trusted Solla Code connection"
      : "Live view over your trusted Solla Code connection";
  }
  return "Remote viewing session";
}

export function describeRemoteControlStatusPill(input: {
  readonly canControl: boolean;
  readonly fpsActive: boolean;
  readonly fpsArmed: boolean;
  readonly pointerLocked: boolean;
  readonly remoteLocked: boolean;
  readonly canPointer: boolean;
  readonly inputCaptured: boolean;
  readonly touchClient: boolean;
}): string {
  if (!input.canControl) return "Live · view only";
  if (input.fpsActive) return "FPS controller · left thumb moves, right thumb looks";
  if (input.fpsArmed) {
    // Armed but idle. Without this the FPS button lights up
    // and nothing else happens, which reads as a dead
    // control rather than as waiting for the remote app.
    return "FPS ready · starts when the remote game captures the mouse";
  }
  if (input.pointerLocked) return "Live · mouse captured — Esc releases";
  if (input.remoteLocked && input.canPointer && input.inputCaptured) {
    return input.touchClient
      ? "Live · touch game controls active"
      : "Live · click to capture your mouse";
  }
  return input.inputCaptured ? "Live · input focused" : "Live · click to focus";
}

export function describeRemoteControlFooter(input: {
  readonly canControl: boolean;
  readonly inputCaptured: boolean;
}): string {
  if (!input.canControl) {
    return "The host granted view-only access for this session.";
  }
  return input.inputCaptured
    ? "Input is focused on the remote computer. Click outside the screen or close the window to release it. Command and Control map automatically."
    : "Click the remote screen to focus mouse and keyboard control.";
}
