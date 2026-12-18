import { readClipboardFiles } from "../../composerTransferClipboard";

/**
 * Type-to-focus and paste-to-focus for the chat composer.
 *
 * A printable key or a paste that lands outside every editable, interactive,
 * floating, or browser surface is redirected into the composer, so a person
 * can start typing or pasting text/attachments without clicking into it first.
 */

/** Elements that take typed text themselves. */
export const TYPE_TO_FOCUS_EDITABLE_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
].join(",");
const TYPE_TO_FOCUS_INTERACTIVE_SELECTOR = [
  "button",
  "a[href]",
  "summary",
  '[role="button"]',
  '[role="checkbox"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="tab"]',
].join(",");
// Popups match only while open or closing: some stay mounted when closed,
// such as the chat header actions menu.
const TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR = [
  '[data-slot="alert-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="command-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="sheet-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="sidebar"][data-mobile="true"]:is([data-open],[data-ending-style])',
  '[data-slot="menu-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="select-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="popover-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="combobox-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="autocomplete-popup"]:is([data-open],[data-ending-style])',
].join(",");
/**
 * Typing that belongs to the collaborative browser must never be stolen.
 * Electron re-dispatches guest keyboard events on the embedder with the
 * <webview> element as the target, so the type-to-focus redirect saw a
 * printable key, inserted it into the composer, and preventDefault()ed the
 * guest delivery — making it impossible to type into any page input (the
 * composer swallowed every character). The activeElement check covers the
 * same steal when the re-dispatched event carries an empty composed path.
 */
const TYPE_TO_FOCUS_BROWSER_SURFACE_SELECTOR = "webview,[data-preview-viewport]";

function eventPathContainsSelector(event: Event, selector: string): boolean {
  const path = event.composedPath();
  if (path.length === 0 && event.target) {
    path.push(event.target);
  }
  return path.some((target) => target instanceof Element && target.closest(selector));
}

/**
 * Whether input that landed outside any editable or interactive element
 * should be redirected into the composer. Shared by type-to-focus and
 * paste-to-focus so both honour the same surfaces.
 */
export function shouldRedirectInputToComposer(event: Event): boolean {
  if (event.defaultPrevented) return false;
  if (eventPathContainsSelector(event, TYPE_TO_FOCUS_EDITABLE_SELECTOR)) return false;
  if (eventPathContainsSelector(event, TYPE_TO_FOCUS_INTERACTIVE_SELECTOR)) return false;
  if (eventPathContainsSelector(event, TYPE_TO_FOCUS_BROWSER_SURFACE_SELECTOR)) return false;
  const activeElement = document.activeElement;
  if (
    activeElement instanceof Element &&
    (activeElement.tagName.toUpperCase() === "WEBVIEW" ||
      activeElement.closest(TYPE_TO_FOCUS_BROWSER_SURFACE_SELECTOR) !== null)
  ) {
    return false;
  }
  if (document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR)) return false;
  return true;
}

export function shouldTypeToFocusComposer(event: KeyboardEvent): boolean {
  if (event.isComposing) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.key.length !== 1) return false;
  if (!shouldRedirectInputToComposer(event)) return false;

  return true;
}

/**
 * True when a paste event outside every editable, interactive, floating, or
 * browser surface should be redirected to the composer's full paste handler
 * (which restores staged Cut transfers, clipboard files/items, and plain text).
 */
export function shouldRedirectPasteToComposer(event: ClipboardEvent): boolean {
  if (!event.clipboardData) return false;
  return shouldRedirectInputToComposer(event);
}

/**
 * Plain text pasted with nothing editable focused, such as after the resting
 * composer blurred. Files (including macOS/Windows file-kind items) are left
 * to the composer's full paste handler.
 */
export function pasteTextToFocusComposer(event: ClipboardEvent): string | null {
  if (!event.clipboardData || readClipboardFiles(event.clipboardData).length > 0) return null;
  if (!shouldRedirectInputToComposer(event)) return null;
  const text = event.clipboardData.getData("text/plain");
  return text.length > 0 ? text : null;
}
