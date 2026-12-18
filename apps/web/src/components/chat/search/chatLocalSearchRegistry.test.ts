// @vitest-environment happy-dom

import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  handleChatLocalSearchCaptureKeyDown,
  handleChatLocalSearchKeyDown,
  hasAvailableChatLocalSearchTarget,
  openActiveChatLocalSearch,
  registerChatLocalSearchTarget,
  resolveChatLocalSearchTarget,
  setChatLocalSearchPointerForTest,
} from "./chatLocalSearchRegistry";

function makePane(attrs: Record<string, string> = {}) {
  const root = document.createElement("div");
  const pane = document.createElement("div");
  pane.setAttribute("data-chat-main-pane", "true");
  for (const [k, v] of Object.entries(attrs)) {
    root.setAttribute(k, v);
  }
  const input = document.createElement("input");
  pane.append(input);
  root.append(pane);
  document.body.append(root);
  return { root, pane, input };
}

function modFEvent(target: EventTarget = window): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "f",
    code: "KeyF",
    metaKey: true,
    ctrlKey: false,
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, "target", { value: target });
  return event;
}

const cleanups: Array<() => void> = [];
let originalElementsFromPoint: PropertyDescriptor | undefined;

function mockElementsFromPoint(elements: Element[]) {
  if (originalElementsFromPoint === undefined) {
    originalElementsFromPoint = Object.getOwnPropertyDescriptor(document, "elementsFromPoint");
  }
  Object.defineProperty(document, "elementsFromPoint", {
    configurable: true,
    writable: true,
    value: vi.fn(() => elements),
  });
}

beforeEach(() => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  setChatLocalSearchPointerForTest(null);
});

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  if (originalElementsFromPoint !== undefined) {
    Object.defineProperty(document, "elementsFromPoint", originalElementsFromPoint);
    originalElementsFromPoint = undefined;
  } else {
    Reflect.deleteProperty(document, "elementsFromPoint");
  }
  document.body.innerHTML = "";
  setChatLocalSearchPointerForTest(null);
  vi.restoreAllMocks();
});

describe("chatLocalSearchRegistry", () => {
  it("targets the hovered chat pane even when focus sits in a sibling chat or file panel", () => {
    const main = makePane();
    const rightHost = document.createElement("div");
    rightHost.setAttribute("data-right-panel-host", "true");
    rightHost.setAttribute("data-preview-panel-mode", "inline");
    const side = makePane({ "data-embedded-side-chat": "true" });
    rightHost.append(side.root);
    main.root.append(rightHost);

    const openMain = vi.fn();
    const openSide = vi.fn();
    const stepSide = vi.fn();
    let sideOpen = false;

    cleanups.push(
      registerChatLocalSearchTarget({
        id: "main",
        embeddedSideChat: false,
        getPaneElement: () => main.pane,
        getRootElement: () => main.root,
        isAvailable: () => true,
        isOpen: () => false,
        openFind: openMain,
        stepMatch: vi.fn(),
      }),
      registerChatLocalSearchTarget({
        id: "side",
        embeddedSideChat: true,
        getPaneElement: () => side.pane,
        getRootElement: () => side.root,
        isAvailable: () => true,
        isOpen: () => sideOpen,
        openFind: (q) => {
          sideOpen = true;
          openSide(q);
        },
        stepMatch: stepSide,
      }),
    );

    // Focus main chat, but hover the embedded side chat.
    main.input.focus();
    setChatLocalSearchPointerForTest({ x: 800, y: 300 });
    mockElementsFromPoint([side.pane, side.root, rightHost, main.root]);

    const captureEvent = modFEvent(main.input);
    expect(handleChatLocalSearchCaptureKeyDown(captureEvent, DEFAULT_RESOLVED_KEYBINDINGS)).toBe(
      true,
    );
    expect(captureEvent.defaultPrevented).toBe(true);
    expect(openSide).toHaveBeenCalledTimes(1);
    expect(openMain).not.toHaveBeenCalled();

    // Cmd+G steps forward on the open side chat.
    const nextEvent = new KeyboardEvent("keydown", {
      key: "g",
      code: "KeyG",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    expect(handleChatLocalSearchKeyDown(nextEvent, DEFAULT_RESOLVED_KEYBINDINGS)).toBe(true);
    expect(stepSide).toHaveBeenCalledWith(1);

    // Keyboard-focus Cmd+F and Cmd+Shift+G inside the embedded side chat (even inside
    // PreviewPanelShell's `[data-preview-panel-mode="inline"]`) still target the side chat.
    setChatLocalSearchPointerForTest(null);
    side.input.focus();
    const focusedFind = modFEvent(side.input);
    expect(handleChatLocalSearchKeyDown(focusedFind, DEFAULT_RESOLVED_KEYBINDINGS)).toBe(true);
    expect(focusedFind.defaultPrevented).toBe(true);
    expect(openSide).toHaveBeenCalledTimes(2);
    expect(openMain).not.toHaveBeenCalled();

    const prevEvent = new KeyboardEvent("keydown", {
      key: "g",
      code: "KeyG",
      metaKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    expect(handleChatLocalSearchKeyDown(prevEvent, DEFAULT_RESOLVED_KEYBINDINGS)).toBe(true);
    expect(stepSide).toHaveBeenCalledWith(-1);
  });

  it("yields to FilePreviewPanel and modal dialogs when pointer or focus is inside them", () => {
    const main = makePane();
    const filePanel = document.createElement("div");
    filePanel.setAttribute("data-file-preview-panel", "true");
    const fileInput = document.createElement("input");
    filePanel.append(fileInput);
    document.body.append(filePanel);

    const openMain = vi.fn();
    cleanups.push(
      registerChatLocalSearchTarget({
        id: "main",
        embeddedSideChat: false,
        getPaneElement: () => main.pane,
        getRootElement: () => main.root,
        isAvailable: () => true,
        isOpen: () => false,
        openFind: openMain,
        stepMatch: vi.fn(),
      }),
    );

    // Mouse + focus over FilePreviewPanel -> chat search does NOT intercept Cmd+F.
    fileInput.focus();
    setChatLocalSearchPointerForTest({ x: 900, y: 200 });
    mockElementsFromPoint([fileInput, filePanel, document.body]);
    expect(
      handleChatLocalSearchCaptureKeyDown(modFEvent(fileInput), DEFAULT_RESOLVED_KEYBINDINGS),
    ).toBe(false);
    expect(handleChatLocalSearchKeyDown(modFEvent(fileInput), DEFAULT_RESOLVED_KEYBINDINGS)).toBe(
      false,
    );
    expect(openMain).not.toHaveBeenCalled();

    // Modal dialog sitting over the chat blocks hover resolution cleanly.
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.append(dialog);
    mockElementsFromPoint([dialog, main.pane, main.root]);
    expect(resolveChatLocalSearchTarget({ allowFallback: false })).toBeNull();

    // Removing the modal and moving pointer off-window falls back to focused chat.
    dialog.remove();
    main.input.focus();
    setChatLocalSearchPointerForTest(null);
    const resolved = resolveChatLocalSearchTarget({ allowFallback: true });
    expect(resolved?.target.id).toBe("main");
    expect(resolved?.reason).toBe("focus");
  });

  it("never steals Cmd+F from non-chat right panels (Diff, Preview, Terminal) or Cmd+G/Ctrl+G from focused find bars", () => {
    expect(hasAvailableChatLocalSearchTarget()).toBe(false);
    const main = makePane();
    const rightHost = document.createElement("aside");
    rightHost.setAttribute("data-right-panel-host", "true");
    rightHost.setAttribute("data-preview-panel-mode", "inline");
    const diffPanel = document.createElement("div");
    const diffButton = document.createElement("button");
    diffPanel.append(diffButton);
    rightHost.append(diffPanel);
    main.root.append(rightHost);

    const terminalDrawer = document.createElement("div");
    terminalDrawer.className = "thread-terminal-drawer";
    const termHeader = document.createElement("div");
    terminalDrawer.append(termHeader);
    main.root.append(terminalDrawer);

    const fileFindBar = document.createElement("div");
    fileFindBar.setAttribute("data-file-find-replace-bar", "true");
    const fileFindInput = document.createElement("input");
    fileFindBar.append(fileFindInput);
    document.body.append(fileFindBar);

    const openMain = vi.fn();
    const stepMain = vi.fn();
    let mainOpen = true;
    cleanups.push(
      registerChatLocalSearchTarget({
        id: "main",
        embeddedSideChat: false,
        getPaneElement: () => main.pane,
        getRootElement: () => main.root,
        isAvailable: () => true,
        isOpen: () => mainOpen,
        openFind: openMain,
        stepMatch: stepMain,
      }),
    );
    expect(hasAvailableChatLocalSearchTarget()).toBe(true);

    // 1. Hovering inside a non-chat right panel (e.g. Diff) must NOT steal Cmd+F even when
    //    focus is on `document.body` OR inside the main chat composer.
    document.body.focus();
    setChatLocalSearchPointerForTest({ x: 1000, y: 400 });
    mockElementsFromPoint([diffButton, diffPanel, rightHost, main.root, document.body]);
    expect(resolveChatLocalSearchTarget({ allowFallback: true })).toBeNull();
    expect(
      handleChatLocalSearchCaptureKeyDown(modFEvent(document.body), DEFAULT_RESOLVED_KEYBINDINGS),
    ).toBe(false);
    expect(
      handleChatLocalSearchKeyDown(modFEvent(document.body), DEFAULT_RESOLVED_KEYBINDINGS),
    ).toBe(false);
    main.input.focus();
    expect(handleChatLocalSearchKeyDown(modFEvent(main.input), DEFAULT_RESOLVED_KEYBINDINGS)).toBe(
      false,
    );
    diffButton.focus();
    expect(handleChatLocalSearchKeyDown(modFEvent(diffButton), DEFAULT_RESOLVED_KEYBINDINGS)).toBe(
      false,
    );
    expect(openMain).not.toHaveBeenCalled();

    // 2. Hovering `.thread-terminal-drawer` blocks chat find even with allowFallback: true and body focus.
    document.body.focus();
    mockElementsFromPoint([termHeader, terminalDrawer, main.root, document.body]);
    expect(resolveChatLocalSearchTarget({ allowFallback: false })).toBeNull();
    expect(resolveChatLocalSearchTarget({ allowFallback: true })).toBeNull();
    expect(
      handleChatLocalSearchKeyDown(modFEvent(document.body), DEFAULT_RESOLVED_KEYBINDINGS),
    ).toBe(false);
    expect(openMain).not.toHaveBeenCalled();

    // 3. On macOS, Ctrl+G (Emacs/input cursor cancel) must NOT trigger chat find stepping.
    main.input.focus();
    setChatLocalSearchPointerForTest({ x: 200, y: 200 });
    mockElementsFromPoint([main.pane, main.root, document.body]);
    const macCtrlG = new KeyboardEvent("keydown", {
      key: "g",
      code: "KeyG",
      ctrlKey: true,
      metaKey: false,
      bubbles: true,
      cancelable: true,
    });
    expect(handleChatLocalSearchKeyDown(macCtrlG, DEFAULT_RESOLVED_KEYBINDINGS)).toBe(false);
    expect(stepMain).not.toHaveBeenCalled();

    // 4. When focus sits inside FileFindReplaceBar, Cmd+G yields even if pointer is parked over chat.
    fileFindInput.focus();
    const cmdG = new KeyboardEvent("keydown", {
      key: "g",
      code: "KeyG",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    expect(handleChatLocalSearchKeyDown(cmdG, DEFAULT_RESOLVED_KEYBINDINGS)).toBe(false);
    expect(stepMain).not.toHaveBeenCalled();

    // 5. Explicit Command Palette / menu invocation (`openActiveChatLocalSearch`) still opens the
    //    primary chat even while the mouse pointer rests over Diff and focus is in a palette modal.
    const palette = document.createElement("div");
    palette.setAttribute("data-command-palette", "true");
    const paletteInput = document.createElement("input");
    palette.append(paletteInput);
    document.body.append(palette);
    paletteInput.focus();
    setChatLocalSearchPointerForTest({ x: 1000, y: 400 });
    mockElementsFromPoint([diffButton, diffPanel, rightHost, main.root, document.body]);
    expect(openActiveChatLocalSearch()).toBe(true);
    expect(openMain).toHaveBeenCalledTimes(1);

    // 6. Native non-chat editable elements (e.g. sidebar `<input>`) must NOT have Cmd+F or Cmd+G stolen.
    palette.remove();
    const sidebar = document.createElement("aside");
    const sidebarInput = document.createElement("input");
    sidebar.append(sidebarInput);
    document.body.append(sidebar);
    sidebarInput.focus();
    setChatLocalSearchPointerForTest({ x: 40, y: 120 });
    mockElementsFromPoint([sidebarInput, sidebar, document.body]);
    expect(resolveChatLocalSearchTarget({ allowFallback: true })).toBeNull();
    expect(
      handleChatLocalSearchKeyDown(modFEvent(sidebarInput), DEFAULT_RESOLVED_KEYBINDINGS),
    ).toBe(false);
    expect(handleChatLocalSearchKeyDown(cmdG, DEFAULT_RESOLVED_KEYBINDINGS)).toBe(false);
    expect(openMain).toHaveBeenCalledTimes(1);
    expect(stepMain).not.toHaveBeenCalled();

    // Explicit Command Palette / menu invocation still works even if focus was in a sidebar input.
    expect(openActiveChatLocalSearch()).toBe(true);
    expect(openMain).toHaveBeenCalledTimes(2);

    mainOpen = false;
  });
});
