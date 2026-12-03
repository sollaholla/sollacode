import { describe, expect, it } from "vite-plus/test";

import { makePreviewAutomationKeySequence, makePreviewDirectKeyEvents } from "./PreviewKeyboard.ts";

describe("preview keyboard packets", () => {
  it("includes the Chromium virtual key code and Enter text", () => {
    expect(makePreviewAutomationKeySequence({ key: "Enter" })).toEqual({
      keyDown: {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        modifiers: 0,
        windowsVirtualKeyCode: 13,
        location: 0,
        isKeypad: false,
        text: "\r",
        unmodifiedText: "\r",
      },
      keyUp: {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        modifiers: 0,
        windowsVirtualKeyCode: 13,
        location: 0,
        isKeypad: false,
      },
      signal: { kind: "key", key: "Enter", code: "Enter" },
    });
  });

  it("dispatches printable keys as text key-down events", () => {
    const sequence = makePreviewAutomationKeySequence({ key: "z" });
    expect(sequence.keyDown).toMatchObject({
      type: "keyDown",
      key: "z",
      code: "KeyZ",
      windowsVirtualKeyCode: 90,
      text: "z",
    });
    expect(sequence.keyUp).not.toHaveProperty("text");
  });

  it("suppresses text and uses raw key-down for shortcuts", () => {
    expect(
      makePreviewAutomationKeySequence({ key: "a", modifiers: ["Meta"] }, { isMac: true }).keyDown,
    ).toEqual({
      type: "rawKeyDown",
      key: "a",
      code: "KeyA",
      modifiers: 4,
      windowsVirtualKeyCode: 65,
      location: 0,
      isKeypad: false,
      commands: ["selectAll"],
    });
  });

  it("maps common macOS editing shortcuts without changing other platforms", () => {
    expect(
      makePreviewAutomationKeySequence({ key: "z", modifiers: ["Shift", "Meta"] }, { isMac: true })
        .keyDown.commands,
    ).toEqual(["redo"]);
    expect(
      makePreviewAutomationKeySequence({ key: "a", modifiers: ["Meta"] }).keyDown,
    ).not.toHaveProperty("commands");
  });

  it("resolves shifted printable keys to their browser values", () => {
    const sequence = makePreviewAutomationKeySequence({ key: "1", modifiers: ["Shift"] });
    expect(sequence.keyDown).toMatchObject({
      key: "!",
      code: "Digit1",
      modifiers: 8,
      windowsVirtualKeyCode: 49,
      text: "!",
    });
    expect(sequence.signal).toEqual({ kind: "key", key: "!", code: "Digit1" });
  });

  it("keeps shifted key values while suppressing text for modified chords", () => {
    const sequence = makePreviewAutomationKeySequence({
      key: "1",
      modifiers: ["Control", "Shift"],
    });
    expect(sequence.keyDown).toEqual({
      type: "rawKeyDown",
      key: "!",
      code: "Digit1",
      modifiers: 10,
      windowsVirtualKeyCode: 49,
      location: 0,
      isKeypad: false,
    });
    expect(sequence.signal).toEqual({ kind: "key", key: "!", code: "Digit1" });
  });

  it("maps Space and literal space presses to the same Space key sequence", () => {
    const expected = makePreviewAutomationKeySequence({ key: "Space" });
    expect(expected.keyDown).toEqual({
      type: "keyDown",
      key: " ",
      code: "Space",
      modifiers: 0,
      windowsVirtualKeyCode: 32,
      location: 0,
      isKeypad: false,
      text: " ",
      unmodifiedText: " ",
    });
    expect(expected.signal).toEqual({ kind: "key", key: " ", code: "Space" });
    expect(makePreviewAutomationKeySequence({ key: " " })).toEqual(expected);
    expect(makePreviewAutomationKeySequence({ key: "Spacebar" })).toEqual(expected);
    expect(makePreviewAutomationKeySequence({ key: " ", modifiers: ["Control"] })).toEqual(
      makePreviewAutomationKeySequence({ key: "Space", modifiers: ["Control"] }),
    );
  });
});

describe("keys pressed straight on the tab's page", () => {
  it("types a shifted symbol as its own character", () => {
    expect(makePreviewDirectKeyEvents({ key: "@" })).toEqual([
      { type: "keyDown", keyCode: "@", modifiers: [] },
      { type: "char", keyCode: "@", modifiers: [] },
      { type: "keyUp", keyCode: "@", modifiers: [] },
    ]);
  });

  it("keeps Shift for a letter typed with it", () => {
    expect(makePreviewDirectKeyEvents({ key: "s", modifiers: ["Shift"] })).toEqual([
      { type: "keyDown", keyCode: "S", modifiers: ["shift"] },
      { type: "char", keyCode: "S", modifiers: ["shift"] },
      { type: "keyUp", keyCode: "S", modifiers: ["shift"] },
    ]);
  });

  it("sends Enter's carriage return so a form submits", () => {
    expect(makePreviewDirectKeyEvents({ key: "Enter" })).toEqual([
      { type: "keyDown", keyCode: "Enter", modifiers: [] },
      { type: "char", keyCode: "\r", modifiers: [] },
      { type: "keyUp", keyCode: "Enter", modifiers: [] },
    ]);
  });

  it("names arrows and Space the way Electron expects", () => {
    expect(makePreviewDirectKeyEvents({ key: "ArrowLeft" })?.[0]?.keyCode).toBe("Left");
    const spaceEvents = [
      { type: "keyDown", keyCode: "Space", modifiers: [] },
      { type: "char", keyCode: " ", modifiers: [] },
      { type: "keyUp", keyCode: "Space", modifiers: [] },
    ];
    expect(makePreviewDirectKeyEvents({ key: "Space" })).toEqual(spaceEvents);
    expect(makePreviewDirectKeyEvents({ key: " " })).toEqual(spaceEvents);
    expect(makePreviewDirectKeyEvents({ key: "Spacebar" })).toEqual(spaceEvents);
  });

  it("leaves non-printing keys without a character", () => {
    expect(makePreviewDirectKeyEvents({ key: "Tab" })).toEqual([
      { type: "keyDown", keyCode: "Tab", modifiers: [] },
      { type: "keyUp", keyCode: "Tab", modifiers: [] },
    ]);
  });

  it("refuses chords, which need the CDP packet's editing commands", () => {
    expect(makePreviewDirectKeyEvents({ key: "a", modifiers: ["Meta"] })).toBeNull();
    expect(makePreviewDirectKeyEvents({ key: "c", modifiers: ["Control"] })).toBeNull();
    expect(makePreviewDirectKeyEvents({ key: "x", modifiers: ["Alt", "Shift"] })).toBeNull();
  });
});
