// @vitest-environment happy-dom
import { describe, expect, it } from "vite-plus/test";

import { INLINE_TERMINAL_CONTEXT_PLACEHOLDER } from "~/lib/terminalContext";

import { resolveComposerControlledSync } from "../composerDictationSync";
import { acceptsFollowUpWithKey, resolveFollowUpSuggestionPreview } from "./followUpSuggestion";

const suggestion = "Looks good, please ship it";

describe("resolveFollowUpSuggestionPreview", () => {
  it("shows the whole draft in an empty composer", () => {
    expect(resolveFollowUpSuggestionPreview({ value: "", suggestion })).toBe(suggestion);
  });

  it("keeps the full preview while the person types its start", () => {
    expect(resolveFollowUpSuggestionPreview({ value: "Looks g", suggestion })).toBe(suggestion);
  });

  it("hides once the typed text leaves the draft or is complete", () => {
    expect(resolveFollowUpSuggestionPreview({ value: "Looks bad", suggestion })).toBeNull();
    expect(resolveFollowUpSuggestionPreview({ value: "looks", suggestion })).toBeNull();
    expect(resolveFollowUpSuggestionPreview({ value: suggestion, suggestion })).toBe(null);
  });

  it("hides for drafts with a chip or an explicit line break", () => {
    for (const value of [
      "Looks\n",
      "@src ",
      "$skill ",
      `Looks${INLINE_TERMINAL_CONTEXT_PLACEHOLDER}`,
    ]) {
      expect(
        resolveFollowUpSuggestionPreview({
          value,
          suggestion: `${value}and more`,
        }),
      ).toBeNull();
    }
  });

  it("shows nothing without a draft", () => {
    expect(resolveFollowUpSuggestionPreview({ value: "", suggestion: null })).toBeNull();
    expect(resolveFollowUpSuggestionPreview({ value: "", suggestion: "" })).toBeNull();
  });
});

describe("acceptsFollowUpWithKey", () => {
  const plain = {
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    keyCode: 9,
  };

  it("accepts plain Tab", () => {
    expect(acceptsFollowUpWithKey(plain)).toBe(true);
  });

  it("leaves a native selection intact on Tab", () => {
    const target = document.createElement("textarea");
    target.value = "Looks good";
    target.setSelectionRange(1, 5, "backward");
    expect(acceptsFollowUpWithKey({ ...plain, target })).toBe(false);
    target.setSelectionRange(10, 10);
    expect(acceptsFollowUpWithKey({ ...plain, target })).toBe(true);
  });

  it("leaves a contenteditable selection intact on Tab", () => {
    const target = document.createElement("div");
    target.contentEditable = "true";
    const text = document.createTextNode("Looks good");
    target.append(text);
    document.body.append(target);
    const range = document.createRange();
    range.setStart(text, 1);
    range.setEnd(text, 5);
    const selection = document.getSelection()!;
    try {
      selection.addRange(range);
      expect(acceptsFollowUpWithKey({ ...plain, target })).toBe(false);
      selection.collapse(text, 10);
      expect(acceptsFollowUpWithKey({ ...plain, target })).toBe(true);
    } finally {
      selection.removeAllRanges();
      target.remove();
    }
  });

  it("leaves modified Tab and input-method keys alone", () => {
    expect(acceptsFollowUpWithKey({ ...plain, shiftKey: true })).toBe(false);
    expect(acceptsFollowUpWithKey({ ...plain, ctrlKey: true })).toBe(false);
    expect(acceptsFollowUpWithKey({ ...plain, metaKey: true })).toBe(false);
    expect(acceptsFollowUpWithKey({ ...plain, altKey: true })).toBe(false);
    expect(acceptsFollowUpWithKey({ ...plain, isComposing: true })).toBe(false);
    expect(acceptsFollowUpWithKey({ ...plain, keyCode: 229 })).toBe(false);
  });
});

describe("accepting a draft in a focused editor", () => {
  it("rewrites the editor with the whole draft and puts the caret at its end", () => {
    const decision = resolveComposerControlledSync({
      incomingValue: suggestion,
      incomingCursor: suggestion.length,
      snapshotValue: "Looks",
      snapshotCursor: 5,
      contextsChanged: false,
      skillsChanged: false,
      isFocused: true,
      isDictating: false,
      isStaleEcho: false,
    });
    expect(decision).toMatchObject({ kind: "apply", rewrite: true, setSelection: true });
  });
});
