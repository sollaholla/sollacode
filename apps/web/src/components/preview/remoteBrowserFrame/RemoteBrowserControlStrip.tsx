import { ClipboardPasteIcon, CopyIcon, KeyboardIcon } from "lucide-react";
import type { ReactNode, RefObject } from "react";

import { cn } from "~/lib/utils";
import { RemoteBrowserErrorChip } from "../RemoteBrowserErrorChip";
import { RemoteTabAudioButton, type RemoteTabAudioState } from "../RemoteTabAudio";

export interface RemoteBrowserControlStripProps {
  readonly touchClient: boolean;
  readonly keyboardInputRef: RefObject<HTMLInputElement | null>;
  readonly keyboardOpen: boolean;
  readonly onKeyboardOpenChange: (open: boolean) => void;
  readonly zoomReadout: ReactNode;
  readonly frameError: string | null;
  readonly onRetryCapture: () => Promise<boolean>;
  readonly tabAudioState: RemoteTabAudioState;
  readonly onToggleTabAudio: () => void;
  readonly inputBlocked: boolean;
  readonly onCopySelection: () => void;
  readonly onPasteFromThisDevice: () => Promise<void>;
  readonly onPressKey: (key: "Enter" | "Backspace") => void;
}

/**
 * In-flow control strip below the mirrored browser picture: keeps controls
 * clear of pinch-to-zoom and preserves focus when tapping buttons.
 */
export function RemoteBrowserControlStrip(props: RemoteBrowserControlStripProps) {
  const {
    touchClient,
    keyboardInputRef,
    keyboardOpen,
    onKeyboardOpenChange,
    zoomReadout,
    frameError,
    onRetryCapture,
    tabAudioState,
    onToggleTabAudio,
    inputBlocked,
    onCopySelection,
    onPasteFromThisDevice,
    onPressKey,
  } = props;

  return (
    <div className="relative flex shrink-0 items-center gap-2 border-t border-border bg-background px-2 py-2">
      {touchClient ? (
        <input
          ref={keyboardInputRef}
          // Always mounted, never visible: it summons the on-screen keyboard
          // and receives its text, exactly as the remote desktop viewer's
          // does. Mobile browsers only raise the keyboard for a focus()
          // issued synchronously inside the tap, so it cannot mount on
          // demand. 16px keeps iOS from zooming the page when it focuses.
          className="absolute bottom-0 left-0 size-px text-[16px] opacity-0"
          aria-label="Keyboard input for the desktop tab"
          tabIndex={-1}
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          onFocus={() => onKeyboardOpenChange(true)}
          onBlur={() => onKeyboardOpenChange(false)}
        />
      ) : null}
      {zoomReadout}
      <div className="min-w-0 flex-1" />
      <RemoteBrowserErrorChip error={frameError} onRetry={onRetryCapture} />
      <RemoteTabAudioButton state={tabAudioState} onToggle={onToggleTabAudio} />
      {touchClient ? (
        <button
          aria-label={keyboardOpen ? "Hide keyboard" : "Show keyboard"}
          aria-pressed={keyboardOpen}
          className={cn(
            "flex shrink-0 items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm",
            keyboardOpen && "bg-accent",
          )}
          type="button"
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            if (keyboardOpen) {
              keyboardInputRef.current?.blur();
              return;
            }
            // Synchronously, inside the tap: a deferred focus raises nothing.
            keyboardInputRef.current?.focus();
          }}
        >
          <KeyboardIcon className="size-4" />
          Keyboard
        </button>
      ) : null}
      <button
        aria-label="Copy the text selected in the desktop tab"
        title="Copy"
        className="shrink-0 rounded-lg border border-border px-2.5 py-1.5 text-sm disabled:opacity-50"
        type="button"
        disabled={inputBlocked}
        onPointerDown={(event) => event.preventDefault()}
        onClick={onCopySelection}
      >
        <CopyIcon className="size-4" />
      </button>
      <button
        aria-label="Paste this device's clipboard into the desktop tab"
        title="Paste"
        className="shrink-0 rounded-lg border border-border px-2.5 py-1.5 text-sm disabled:opacity-50"
        type="button"
        disabled={inputBlocked}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => void onPasteFromThisDevice()}
      >
        <ClipboardPasteIcon className="size-4" />
      </button>
      <button
        aria-label="Press Enter in the desktop tab"
        className="shrink-0 rounded-lg border border-border px-3 py-1.5 text-sm disabled:opacity-50"
        type="button"
        disabled={inputBlocked}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => onPressKey("Enter")}
      >
        ⏎
      </button>
      <button
        aria-label="Press Backspace in the desktop tab"
        className="shrink-0 rounded-lg border border-border px-3 py-1.5 text-sm disabled:opacity-50"
        type="button"
        disabled={inputBlocked}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => onPressKey("Backspace")}
      >
        ⌫
      </button>
    </div>
  );
}
