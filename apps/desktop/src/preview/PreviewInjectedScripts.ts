/**
 * Page-side JavaScript the preview manager evaluates inside guest pages.
 *
 * Each export is source text, not a function, because it runs in the guest's
 * world through CDP. Keep them self-contained: they cannot close over anything
 * in this file.
 */

/**
 * Page-side source for confirming inserted text actually reached the guest.
 *
 * Read back as `(element, inserted) => boolean`, evaluated inside the page so
 * the field's contents never leave the guest — only the verdict comes back.
 *
 * Two normalisations, both load-bearing for rich-text editors:
 *
 * - `innerText`, not `textContent`, for anything that is not an `<input>` or
 *   `<textarea>`. Native keyboard text turns a newline into DOM structure — a
 *   `<br>` or a block split — so `textContent` reports `line oneline two` for
 *   text typed as `line one\nline two` and the match fails on text that did
 *   land. `innerText` renders that structure back as newlines.
 * - `\u00a0` to a space, because contenteditable stores typed spaces as
 *   non-breaking ones, and CRLF to LF.
 * - Runs of whitespace collapse to one space. A rich editor renders one
 *   requested blank line as its own block structure — Gmail's body turns
 *   `a\n\nb` into `<div>a</div><div><br></div><div>b</div>`, whose innerText
 *   is `a\n\n\nb` — so an exact newline count fails text that landed whole
 *   (2026-09-13: "textDidNotReachGuest" while the snapshot
 *   showed the entire email in place). The question here is whether the
 *   words arrived, not how the editor chose to space them.
 */
export const PREVIEW_TYPED_TEXT_LANDED_JS = `((element, inserted) => {
  const normalize = (text) =>
    text.replace(/\\r\\n?/g, "\\n").replace(/\\u00a0/g, " ").replace(/\\s+/g, " ").trim();
  // tagName as well: a field inside an iframe belongs to that frame's realm,
  // so this page's HTMLInputElement never matches it.
  const raw =
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element.tagName === "INPUT" ||
    element.tagName === "TEXTAREA"
      ? element.value
      : (element.innerText ?? element.textContent);
  return typeof raw === "string" && normalize(raw).includes(normalize(inserted));
})`;

/**
 * Controlled editors may cancel native beforeinput, return false from execCommand,
 * and commit their own edit afterwards. Observe that commit without replaying input.
 */
export const PREVIEW_INSERT_TEXT_JS = `(async (element, text, clear, textControl) => {
  if (text.length === 0 && !clear) return true;
  // The field's own document: a field inside an iframe edits that frame's selection.
  const doc = element.ownerDocument ?? document;
  if (!textControl) {
    // DOM selection changes are delivered in a later renderer task. Controlled
    // editors must import that range before their beforeinput handler edits it.
    await new Promise((resolve) => {
      let deadline;
      const settled = () => {
        doc.removeEventListener("selectionchange", settled);
        clearTimeout(deadline);
        resolve();
      };
      doc.addEventListener("selectionchange", settled);
      // An unchanged selection produces no event.
      deadline = setTimeout(settled, 100);
    });
  }
  return new Promise((resolve, reject) => {
    let finished = false;
    let deadline;
    const landed = () => text.length > 0
      ? ${PREVIEW_TYPED_TEXT_LANDED_JS}(element, text)
      : (textControl ? element.value : element.textContent) === "";
    const finish = (result) => {
      if (finished) return;
      finished = true;
      observer.disconnect();
      clearTimeout(deadline);
      resolve(result);
    };
    const check = () => { if (landed()) finish(true); };
    const observer = new MutationObserver(check);
    observer.observe(element, { subtree: true, childList: true, characterData: true, attributes: true });
    deadline = setTimeout(() => finish(landed()), 1500);
    try {
      let handledEdit = false;
      if (text.length > 0 && !textControl) {
        // Controlled editors handle paste through their model. execCommand may
        // emit only input (not beforeinput), so its DOM breaks can be discarded.
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", text);
        const paste = new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true });
        element.dispatchEvent(paste);
        handledEdit = paste.defaultPrevented;
      } else if (clear && !textControl) {
        const deletion = new InputEvent("beforeinput", {
          inputType: "deleteContentBackward", bubbles: true, cancelable: true,
        });
        element.dispatchEvent(deletion);
        handledEdit = deletion.defaultPrevented;
      }
      // A cancelled edit belongs to the editor, even while its commit is queued.
      // Never replay it through a second insertion path.
      if (!handledEdit) {
        if (text.length > 0) doc.execCommand("insertText", false, text);
        else doc.execCommand("delete", false);
      }
      queueMicrotask(check);
    } catch (error) {
      observer.disconnect();
      clearTimeout(deadline);
      reject(error);
    }
  });
})`;

/**
 * Finds the element preview_type or a credential fill edits:
 * `(target, query) => { element } | { notFound } | { crossOriginFrame }`, where
 * `target` is `{ kind: "locator", parts }`, `{ kind: "point", x, y }`, or
 * `{ kind: "focused" }`, and `query(part, root)` resolves one locator part.
 *
 * Fields inside same-origin iframes are reached, because sites embed payment
 * and PIN forms that way (a RealPage rent PIN, 2026-09-24):
 *
 * - Each `>> internal:control=enter-frame >>` step (Playwright's frameLocator
 *   form, split into `parts`) enters the frame matched before it.
 * - A single-part locator the page itself lacks is looked for in its
 *   same-origin frames, since snapshots list frame contents only as text.
 * - A point descends through the frame under it; focus follows the focused frame.
 *
 * A cross-origin frame's document is unreadable, so reaching one is reported
 * instead of editing the `<iframe>` element itself.
 */
export const PREVIEW_EDIT_TARGET_JS = `((target, query) => {
  const MAX_FRAMES = 16;
  const frameDocument = (element) =>
    element && (element.tagName === "IFRAME" || element.tagName === "FRAME")
      ? element.contentDocument
      : undefined;
  if (target.kind === "locator") {
    const inFrames = (part) => {
      const pending = [document];
      let visited = 0;
      while (pending.length > 0) {
        for (const frame of pending.shift().querySelectorAll("iframe,frame")) {
          const inner = frame.contentDocument;
          if (!inner) continue;
          if (++visited > MAX_FRAMES) return null;
          const match = query(part, inner);
          if (match) return match;
          pending.push(inner);
        }
      }
      return null;
    };
    let root = document;
    let element = null;
    for (let index = 0; index < target.parts.length; index += 1) {
      element = query(target.parts[index], root);
      if (!element && target.parts.length === 1) element = inFrames(target.parts[0]);
      if (!element) return { notFound: true };
      if (index === target.parts.length - 1) break;
      const inner = frameDocument(element);
      if (inner === undefined) return { notFound: true };
      if (inner === null) return { crossOriginFrame: true };
      root = inner;
    }
    return { element };
  }
  let element =
    target.kind === "point" ? document.elementFromPoint(target.x, target.y) : document.activeElement;
  let x = target.x;
  let y = target.y;
  for (let depth = 0; depth < MAX_FRAMES; depth += 1) {
    const inner = frameDocument(element);
    if (inner === undefined) break;
    if (inner === null) return { crossOriginFrame: true };
    if (target.kind === "point") {
      // The frame's viewport starts inside its border and padding.
      const box = element.getBoundingClientRect();
      const style = element.ownerDocument.defaultView.getComputedStyle(element);
      x -= box.left + element.clientLeft + parseFloat(style.paddingLeft);
      y -= box.top + element.clientTop + parseFloat(style.paddingTop);
      element = inner.elementFromPoint(x, y);
    } else {
      element = inner.activeElement;
    }
  }
  return element ? { element } : { notFound: true };
})`;
