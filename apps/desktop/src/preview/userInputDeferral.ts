/**
 * The keyboard gate between a person and browser automation.
 *
 * The person always wins: automation waits while they are typing or clicking,
 * and a keystroke that lands in a guest page after an agent moved the caret
 * there is handed back to the app. These are the pure rules; the preview
 * manager supplies the clocks and the event stream.
 */

/**
 * How long automation waits after the user's last keystroke in the app before it
 * will take focus for itself.
 *
 * The user always wins. An agent click or keystroke that lands mid-sentence
 * moves their caret out of the composer and into a web page, so their next words
 * go to the site — or the site's text arrives in their chat. Restoring focus
 * afterwards does not help, because the damage happens while focus is held.
 * Automation therefore defers instead of competing.
 */
export const USER_INPUT_DEFERRAL_MS = 5_000;

/**
 * Whether automation should wait before taking keyboard focus.
 *
 * `"wait"` while the user has typed recently, `"proceed"` once they have been
 * idle long enough. There is no give-up: an action waits its turn rather than
 * taking the caret out from under someone mid-sentence.
 */
export function resolveUserInputDeferral(input: {
  readonly lastUserInputAtMs: number;
  readonly nowMs: number;
  /** A held dictation chord owns the focus until its physical release. */
  readonly pushToTalkActive?: boolean;
}): "proceed" | "wait" {
  if (input.pushToTalkActive) return "wait";
  if (input.lastUserInputAtMs === 0) return "proceed";
  if (input.nowMs - input.lastUserInputAtMs >= USER_INPUT_DEFERRAL_MS) return "proceed";
  return "wait";
}

/**
 * Whether a raw main-window input event means the user is actively working.
 *
 * Deliberately not "any input event": the pointer merely crossing or resting
 * over the window emits a stream of `mouseMove`/`pointerMove`, and counting
 * those would mark the user permanently active and starve every agent. Only
 * events that carry typing/clicking intent reset the cooldown. Scrolling and
 * pointer movement remain usable while an agent is waiting, but neither means
 * that the user is about to type into the focused control.
 *
 * This is the other half of the keyboard gate. Clicking into the composer and
 * pausing to think used to leave automation free to take the caret, because
 * `before-input-event` never sees a mouse.
 */
export function isDeliberateUserInputEvent(type: string | undefined): boolean {
  switch (type) {
    case "mouseDown":
    case "contextMenu":
    case "touchStart":
    case "pointerDown":
    case "gestureTap":
      return true;
    default:
      return false;
  }
}

/**
 * Names the input the main renderer's preload reported, for the hold's diagnostics.
 *
 * The report is optional: a preload from before 0.1.547 sends nothing, and a
 * malformed one must not throw inside an IPC listener.
 */
export function describeRendererUserInput(rawReport: unknown): {
  readonly source: string;
  readonly repeat: boolean;
} {
  if (typeof rawReport !== "object" || rawReport === null) {
    return { source: "app-typing", repeat: false };
  }
  const report = rawReport as Record<string, unknown>;
  const eventType = typeof report.eventType === "string" ? report.eventType : "input";
  const repeat = report.repeat === true;
  const detail =
    eventType === "keydown"
      ? typeof report.key === "string"
        ? report.key
        : "key"
      : [
          typeof report.pointerType === "string" ? report.pointerType : "pointer",
          typeof report.button === "number" ? String(report.button) : null,
        ]
          .filter((part) => part !== null)
          .join("-");
  return { source: `app-typing:${eventType}${repeat ? "-repeat" : ""}:${detail}`, repeat };
}

/** Modifier keys alone say nothing about where someone means to type. */
const BARE_MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock"]);

/** Who the person last chose to type into: the app, or one guest tab. */
export type UserFocusIntent =
  | { readonly kind: "app" }
  | { readonly kind: "guest"; readonly tabId: string };

/**
 * Whether a keystroke that landed in a guest should be handed back to the app.
 *
 * The situation this exists for: an agent click moved the caret into a web
 * page, the user — who last put their focus in the composer — starts typing,
 * and their words go to the site instead. The last *deliberate* click decides
 * who owns the keyboard, so someone who clicked into the page themselves keeps
 * typing there and is never yanked back.
 *
 * Agent input is exempt only when the exact key about to be dispatched is
 * registered. A broad "automation is running" exemption allowed a physical
 * user key pressed during an agent action to leak into the page.
 */
export function shouldReclaimGuestKeyForApp(input: {
  readonly focusIntent: UserFocusIntent;
  readonly currentTabId: string;
  readonly expectedAgentInput: boolean;
  readonly inputType: string;
  readonly key: string;
  /**
   * The guest's annotation editor has focus. The user put their caret there
   * on purpose (the pick flow opens it), so no key is handed back to the app
   * even when their last click was in the app window (reported 2026-09-03:
   * typing a follow-up comment on a picked element landed in the composer).
   */
  readonly guestEditorFocused?: boolean;
}): boolean {
  if (input.expectedAgentInput) return false;
  if (input.guestEditorFocused) return false;
  if (input.inputType !== "keyDown") return false;
  if (BARE_MODIFIER_KEYS.has(input.key)) return false;
  return input.focusIntent.kind === "app" || input.focusIntent.tabId !== input.currentTabId;
}
