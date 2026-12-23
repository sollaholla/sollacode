import { TYPE_TO_FOCUS_EDITABLE_SELECTOR } from "../components/chat/typeToFocus";
import {
  isCoarsePointerDevice,
  KEYBOARD_OPEN_THRESHOLD_PX,
} from "../components/ui/useVisualViewportInsetStyle";

const DRIFT_THRESHOLD_PX = 0.5;
const MAX_UNZOOMED_SCALE = 1.01;

/**
 * Puts the fixed-height app shell back once the phone keyboard has closed.
 *
 * iOS slides the page up to reveal a focused field and does not always slide it
 * back, most often when the field is disabled or removed while it has focus.
 * The shell clips its overflow, so the person cannot scroll back themselves.
 * Install once per window. Returns a function that uninstalls it.
 */
export function restorePageAfterKeyboard(window: Window): () => void {
  const { document, visualViewport } = window;
  if (!visualViewport) return () => {};

  let frame: number | null = null;
  // The drift already reset, so a browser that refuses is asked once and not on every event.
  let handledDrift: string | null = null;

  const isTyping = () => {
    const active = document.activeElement;
    return (
      active !== null &&
      active.matches(TYPE_TO_FOCUS_EDITABLE_SELECTOR) &&
      !active.matches(":disabled")
    );
  };

  const restore = () => {
    frame = null;
    if (!isCoarsePointerDevice() || visualViewport.scale > MAX_UNZOOMED_SCALE) return;
    const keyboardOpen = window.innerHeight - visualViewport.height > KEYBOARD_OPEN_THRESHOLD_PX;
    if (keyboardOpen || isTyping()) {
      handledDrift = null;
      return;
    }
    // Either clipped box can be the one iOS scrolled instead of the window.
    const shells = [document.body, document.getElementById("root")].filter((el) => el !== null);
    const offsets = [
      window.scrollY,
      visualViewport.offsetTop,
      ...shells.map((shell) => shell.scrollTop),
    ];
    if (offsets.every((offset) => offset <= DRIFT_THRESHOLD_PX)) {
      handledDrift = null;
      return;
    }
    const drift = offsets.join(":");
    if (drift === handledDrift) return;
    handledDrift = drift;
    for (const shell of shells) {
      if (shell.scrollTop > 0) shell.scrollTop = 0;
    }
    window.scrollTo(0, 0);
  };

  const schedule = () => {
    frame ??= window.requestAnimationFrame(restore);
  };

  visualViewport.addEventListener("resize", schedule);
  visualViewport.addEventListener("scroll", schedule);
  document.addEventListener("focusout", schedule, true);
  return () => {
    if (frame !== null) window.cancelAnimationFrame(frame);
    visualViewport.removeEventListener("resize", schedule);
    visualViewport.removeEventListener("scroll", schedule);
    document.removeEventListener("focusout", schedule, true);
  };
}
