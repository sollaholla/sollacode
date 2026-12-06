"use client";

import {
  ClipboardPasteIcon,
  CopyIcon,
  Gamepad2Icon,
  KeyboardIcon,
  MaximizeIcon,
  MinimizeIcon,
  ShieldCheckIcon,
  SquareStackIcon,
} from "lucide-react";

import { DialogFooter } from "../../ui/dialog";
import { Spinner } from "../../ui/spinner";
import {
  describeRemoteControlFooter,
  describeRemoteControlStatusPill,
} from "./remoteControlViewerHelpers";

export function RemoteControlErrorState(props: { readonly error: string }) {
  return (
    <div className="max-w-lg space-y-3 rounded-xl border border-destructive/30 bg-destructive/5 p-5 text-center">
      <p className="font-medium text-destructive">{props.error}</p>
      <p className="text-sm text-muted-foreground">
        The remote computer must be online with the latest Solla Code open. On macOS, the host may
        also need to enable System Settings → Privacy &amp; Security → Screen Recording.
      </p>
    </div>
  );
}

export function RemoteControlWaitingState(props: { readonly environmentLabel: string }) {
  return (
    <div className="max-w-md space-y-4 text-center">
      <Spinner className="mx-auto size-8" />
      <div>
        <p className="font-medium">Approve on {props.environmentLabel}</p>
        <p className="mt-1 text-sm text-muted-foreground">
          Solla Code will show a clear consent prompt on that computer. Nothing is shared until
          someone approves it there.
        </p>
      </div>
    </div>
  );
}

export function RemoteControlTerminalState() {
  return (
    <div className="space-y-3 text-center">
      <ShieldCheckIcon className="mx-auto size-8 text-muted-foreground" />
      <p className="font-medium">Screen sharing ended</p>
    </div>
  );
}

export function RemoteControlLoadingOverlay(props: {
  readonly environmentLabel: string;
  readonly firstFrameSlow: boolean;
}) {
  return (
    <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/80 text-center">
      <Spinner className="size-8 text-white" />
      <p className="text-sm text-white/80">Starting the live desktop stream…</p>
      {props.firstFrameSlow ? (
        <p className="max-w-sm text-xs text-white/60">
          This is taking longer than usual. If {props.environmentLabel} is a Mac, it may need System
          Settings → Privacy &amp; Security → Screen Recording enabled for Solla Code.
        </p>
      ) : null}
    </div>
  );
}

export function RemoteControlSurfaceNotices(props: {
  readonly hostNotice: string | null;
  readonly inputError: string | null;
}) {
  if (props.hostNotice) {
    return (
      <div className="absolute inset-x-3 top-3 z-30 flex items-start gap-3 rounded-lg border border-amber-500/35 bg-background/95 px-3 py-2 text-sm text-amber-700 shadow-lg dark:text-amber-400">
        <Spinner className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0 flex-1 break-words">{props.hostNotice}</span>
      </div>
    );
  }
  if (props.inputError) {
    return (
      <div className="absolute inset-x-3 top-3 z-30 rounded-lg border border-destructive/35 bg-background/95 px-3 py-2 text-sm text-destructive shadow-lg">
        {props.inputError}
      </div>
    );
  }
  return null;
}

export function RemoteControlStatusPill(props: {
  readonly canControl: boolean;
  readonly fpsActive: boolean;
  readonly fpsArmed: boolean;
  readonly pointerLocked: boolean;
  readonly remoteLocked: boolean;
  readonly canPointer: boolean;
  readonly inputCaptured: boolean;
  readonly touchClient: boolean;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1 text-xs text-white">
      <span
        className={`size-1.5 shrink-0 rounded-full ${
          props.inputCaptured ? "bg-primary" : "bg-emerald-400"
        }`}
      />
      <span className="truncate">{describeRemoteControlStatusPill(props)}</span>
    </div>
  );
}

export function RemoteControlControlActions(props: {
  readonly touchClient: boolean;
  readonly canControl: boolean;
  readonly canPointer: boolean;
  readonly canKeyboard: boolean;
  readonly fpsArmed: boolean;
  readonly virtualKeyboardOpen: boolean;
  readonly onToggleFps: () => void;
  readonly onToggleVirtualKeyboard: () => void;
  readonly onCopyFromRemote: () => void;
  readonly onPasteIntoRemote: () => void;
  readonly onShowWindows: () => void;
}) {
  const {
    touchClient,
    canControl,
    canPointer,
    canKeyboard,
    fpsArmed,
    virtualKeyboardOpen,
    onToggleFps,
    onToggleVirtualKeyboard,
    onCopyFromRemote,
    onPasteIntoRemote,
    onShowWindows,
  } = props;

  return (
    <>
      {touchClient && canControl && canPointer && canKeyboard ? (
        <button
          type="button"
          aria-label={fpsArmed ? "Disable FPS controller" : "Enable FPS controller"}
          aria-pressed={fpsArmed}
          className={`flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-white ${
            fpsArmed ? "bg-primary/85 hover:bg-primary" : "bg-black/70 hover:bg-black/85"
          }`}
          onClick={(event) => {
            event.stopPropagation();
            onToggleFps();
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <Gamepad2Icon className="size-3.5" />
          <span className="sr-only sm:not-sr-only">FPS</span>
        </button>
      ) : null}
      {touchClient && canKeyboard ? (
        <button
          type="button"
          aria-label={virtualKeyboardOpen ? "Hide keyboard" : "Show keyboard"}
          aria-pressed={virtualKeyboardOpen}
          className="flex cursor-pointer items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1 text-xs text-white hover:bg-black/85"
          onClick={(event) => {
            event.stopPropagation();
            onToggleVirtualKeyboard();
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <KeyboardIcon className="size-3.5" />
          <span className="sr-only sm:not-sr-only">Keyboard</span>
        </button>
      ) : null}
      {canKeyboard ? (
        <button
          type="button"
          aria-label="Copy what is selected on the remote computer to this device"
          title="Copy"
          className="flex cursor-pointer items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1 text-xs text-white hover:bg-black/85"
          onClick={(event) => {
            event.stopPropagation();
            onCopyFromRemote();
          }}
          onPointerDown={(event) => {
            event.stopPropagation();
            // Keeps an open on-screen keyboard open.
            event.preventDefault();
          }}
        >
          <CopyIcon className="size-3.5" />
          <span className="sr-only sm:not-sr-only">Copy</span>
        </button>
      ) : null}
      {canKeyboard ? (
        <button
          type="button"
          aria-label="Paste this device's clipboard on the remote computer"
          title="Paste"
          className="flex cursor-pointer items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1 text-xs text-white hover:bg-black/85"
          onClick={(event) => {
            event.stopPropagation();
            onPasteIntoRemote();
          }}
          onPointerDown={(event) => {
            event.stopPropagation();
            // Keeps an open on-screen keyboard open.
            event.preventDefault();
          }}
        >
          <ClipboardPasteIcon className="size-3.5" />
          <span className="sr-only sm:not-sr-only">Paste</span>
        </button>
      ) : null}
      {canControl ? (
        <button
          type="button"
          aria-label="Show windows"
          title="Show windows"
          className="flex cursor-pointer items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1 text-xs text-white hover:bg-black/85"
          onClick={(event) => {
            event.stopPropagation();
            // The host picks the gesture for its own OS.
            onShowWindows();
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <SquareStackIcon className="size-3.5" />
          <span className="sr-only sm:not-sr-only">Windows</span>
        </button>
      ) : null}
    </>
  );
}

export function RemoteControlFullScreenButton(props: {
  readonly isFullScreen: boolean;
  readonly onToggleFullScreen: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={props.isFullScreen ? "Exit full screen" : "Enter full screen"}
      // Bottom right, opposite the status pill: the top edge belongs
      // to the host/input notices, which span the full width.
      className="flex cursor-pointer items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1 text-xs text-white hover:bg-black/85"
      onClick={(event) => {
        // The surface below forwards clicks to the remote desktop;
        // pressing this must not also click over there.
        event.stopPropagation();
        props.onToggleFullScreen();
      }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {props.isFullScreen ? (
        <MinimizeIcon className="size-3.5" />
      ) : (
        <MaximizeIcon className="size-3.5" />
      )}
      <span className="sr-only sm:not-sr-only">
        {props.isFullScreen ? "Exit full screen" : "Full screen"}
      </span>
    </button>
  );
}

export function RemoteControlDialogFooter(props: {
  readonly pseudoFullScreen: boolean;
  readonly canControl: boolean;
  readonly inputCaptured: boolean;
}) {
  return (
    <DialogFooter
      className={
        props.pseudoFullScreen ? "hidden" : "py-2 text-xs text-muted-foreground max-sm:hidden"
      }
      variant="bare"
    >
      {describeRemoteControlFooter({
        canControl: props.canControl,
        inputCaptured: props.inputCaptured,
      })}
    </DialogFooter>
  );
}
