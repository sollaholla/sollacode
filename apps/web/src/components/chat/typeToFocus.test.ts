// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  pasteTextToFocusComposer,
  shouldRedirectPasteToComposer,
  shouldTypeToFocusComposer,
} from "./typeToFocus";

function keydownOn(target: Element, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  let seen: KeyboardEvent | null = null;
  const listener = (candidate: Event) => {
    seen = candidate as KeyboardEvent;
  };
  document.addEventListener("keydown", listener);
  target.dispatchEvent(event);
  document.removeEventListener("keydown", listener);
  if (seen === null) throw new Error("keydown did not reach the document");
  return seen;
}

function mount(html: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("shouldTypeToFocusComposer", () => {
  it("redirects a printable key typed on plain page content", () => {
    const root = mount("<p>Transcript</p>");
    const target = root.querySelector("p");
    if (target === null) throw new Error("missing paragraph");
    expect(shouldTypeToFocusComposer(keydownOn(target, { key: "a" }))).toBe(true);
  });

  it("leaves keys alone when they land in an editable or interactive element", () => {
    const root = mount('<input id="field" /><button id="action">Go</button>');
    for (const id of ["field", "action"]) {
      const target = root.querySelector(`#${id}`);
      if (target === null) throw new Error(`missing #${id}`);
      expect(shouldTypeToFocusComposer(keydownOn(target, { key: "a" }))).toBe(false);
    }
  });

  it("ignores shortcuts, named keys, and input-method composition", () => {
    const root = mount("<p>Transcript</p>");
    const target = root.querySelector("p");
    if (target === null) throw new Error("missing paragraph");
    expect(shouldTypeToFocusComposer(keydownOn(target, { key: "k", metaKey: true }))).toBe(false);
    expect(shouldTypeToFocusComposer(keydownOn(target, { key: "Enter" }))).toBe(false);
    expect(shouldTypeToFocusComposer(keydownOn(target, { key: "a", isComposing: true }))).toBe(
      false,
    );
  });

  it("never steals typing aimed at the collaborative browser", () => {
    const root = mount('<div data-preview-viewport><span id="page">page</span></div>');
    const target = root.querySelector("#page");
    if (target === null) throw new Error("missing page");
    expect(shouldTypeToFocusComposer(keydownOn(target, { key: "a" }))).toBe(false);
  });

  it("stays out of the way while a dialog is open", () => {
    const root = mount('<p id="text">Transcript</p><div data-slot="dialog-popup" data-open></div>');
    const target = root.querySelector("#text");
    if (target === null) throw new Error("missing text");
    expect(shouldTypeToFocusComposer(keydownOn(target, { key: "a" }))).toBe(false);
  });
});

describe("pasteTextToFocusComposer", () => {
  function pasteOn(target: Element, text: string): ClipboardEvent {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData });
    target.dispatchEvent(event);
    return event;
  }

  it("returns pasted text when nothing editable is focused", () => {
    const root = mount("<p>Transcript</p>");
    const target = root.querySelector("p");
    if (target === null) throw new Error("missing paragraph");
    expect(pasteTextToFocusComposer(pasteOn(target, "hello"))).toBe("hello");
  });

  it("returns nothing for an empty paste or one aimed at an input", () => {
    const root = mount("<p>Transcript</p><textarea></textarea>");
    const paragraph = root.querySelector("p");
    const textarea = root.querySelector("textarea");
    if (paragraph === null || textarea === null) throw new Error("missing fixture");
    expect(pasteTextToFocusComposer(pasteOn(paragraph, ""))).toBeNull();
    expect(pasteTextToFocusComposer(pasteOn(textarea, "hello"))).toBeNull();
  });

  it("redirects non-editable pastes with images or transfer markers to the full composer handler", () => {
    const root = mount("<p>Transcript</p><textarea></textarea>");
    const paragraph = root.querySelector("p");
    const textarea = root.querySelector("textarea");
    if (paragraph === null || textarea === null) throw new Error("missing fixture");

    const image = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "cut with image");
    clipboardData.items.add(image);
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData });
    paragraph.dispatchEvent(event);

    expect(shouldRedirectPasteToComposer(event)).toBe(true);
    expect(pasteTextToFocusComposer(event)).toBeNull();

    const textareaEvent = pasteOn(textarea, "inside editor");
    expect(shouldRedirectPasteToComposer(textareaEvent)).toBe(false);
  });
});
