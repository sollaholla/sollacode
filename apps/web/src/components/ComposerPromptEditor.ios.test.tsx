// @vitest-environment happy-dom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ComposerFollowUpSuggestion,
  ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditor";
import { environmentThreadShells } from "../state/threads";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const IPHONE_NAVIGATOR = {
  userAgent:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Version/18.6 Safari/604.1",
  platform: "iPhone",
  maxTouchPoints: 5,
};

describe("ComposerPromptEditor on iOS WebKit", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("navigator", IPHONE_NAVIGATOR);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("keeps Safari's live dictation value when a lagging prop echo renders", async () => {
    const onChange = vi.fn();
    const editorRef = createRef<ComposerPromptEditorHandle | null>();
    const renderEditor = async (value: string, cursor: number) => {
      await act(async () => {
        root.render(
          <ComposerPromptEditor
            value={value}
            cursor={cursor}
            terminalContexts={[]}
            skills={[]}
            disabled={false}
            placeholder="Ask anything"
            onRemoveTerminalContext={() => {}}
            onChange={onChange}
            onPaste={() => {}}
            editorRef={editorRef}
          />,
        );
      });
    };

    await renderEditor("", 0);
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea");
    expect(textarea).not.toBeNull();

    act(() => {
      textarea!.value = "call me at four";
      textarea!.setSelectionRange(15, 15);
      textarea!.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
      textarea!.value = "call me at four thirty";
      textarea!.setSelectionRange(22, 22);
      textarea!.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    });
    expect(onChange).toHaveBeenNthCalledWith(1, "call me at four", 15, 15, false, []);
    expect(onChange).toHaveBeenLastCalledWith("call me at four thirty", 22, 22, false, []);

    act(() => {
      textarea!.value = "call me at four thirty";
      textarea!.setSelectionRange(22, 22);
    });

    // The store can render an earlier word while dictation is still streaming.
    // A controlled editor writes this into the DOM and corrupts Safari's final
    // correction target; the native path must leave the DOM untouched.
    await renderEditor("call me at four", 15);
    expect(textarea!.value).toBe("call me at four thirty");

    act(() => {
      textarea!.value = "call me at 4:30";
      textarea!.setSelectionRange(15, 15);
      textarea!.dispatchEvent(
        new InputEvent("input", { bubbles: true, inputType: "insertReplacementText" }),
      );
    });
    expect(onChange).toHaveBeenLastCalledWith("call me at 4:30", 15, 15, false, []);
    expect(editorRef.current?.readSnapshot().value).toBe("call me at 4:30");
  });

  it("inserts a picked chat inline and removes the whole chip with backspace", async () => {
    const onChange = vi.fn();
    const editorRef = createRef<ComposerPromptEditorHandle | null>();
    const renderEditor = (value: string, cursor: number) =>
      act(async () => {
        root.render(
          <ComposerPromptEditor
            value={value}
            cursor={cursor}
            terminalContexts={[]}
            skills={[]}
            disabled={false}
            placeholder="Ask anything"
            onRemoveTerminalContext={() => {}}
            onChange={onChange}
            onPaste={() => {}}
            editorRef={editorRef}
          />,
        );
      });

    await renderEditor("Ask @orb about it", 8);
    const link = "[Orbit API](solla://chat/thread-1)";
    const textarea = host.querySelector("textarea")!;
    await renderEditor(`Ask ${link} about it`, 6);
    const chip = host.querySelector('[data-composer-reference-kind="chat"]');
    expect(chip?.textContent).toBe("@Orbit API");
    expect(chip?.previousSibling?.textContent).toBe("Ask ");
    expect(chip?.nextSibling?.textContent).toBe(" about it");
    expect(textarea.value).toBe("Ask @Orbit API about it");
    expect(textarea.selectionStart).toBe(15);
    expect(editorRef.current?.readSnapshot().value).toBe(`Ask ${link} about it`);

    // The first backspace takes out the space. The next enters the chip.
    await act(async () => {
      textarea.value = "Ask @Orbit APIabout it";
      textarea.setSelectionRange(14, 14);
      textarea.dispatchEvent(
        new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }),
      );
    });
    expect(editorRef.current?.readSnapshot().value).toBe(`Ask ${link}about it`);

    await act(async () => {
      textarea.value = "Ask @Orbit APabout it";
      textarea.setSelectionRange(13, 13);
      textarea.dispatchEvent(
        new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }),
      );
    });
    expect(textarea.value).toBe("Ask about it");
    expect(textarea.selectionStart).toBe(4);
    expect(host.querySelector('[data-composer-reference-kind="chat"]')).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith("Ask about it", 4, 4, false, []);
  });

  it("leaves native selection and touch gestures unrestricted", async () => {
    await act(async () => {
      root.render(
        <ComposerPromptEditor
          value="double tap this word"
          cursor={20}
          terminalContexts={[]}
          skills={[]}
          disabled={false}
          placeholder="Ask anything"
          onRemoveTerminalContext={() => {}}
          onChange={() => {}}
          onPaste={() => {}}
          editorRef={createRef<ComposerPromptEditorHandle | null>()}
        />,
      );
    });

    const textarea = host.querySelector<HTMLTextAreaElement>("textarea");
    expect(textarea).not.toBeNull();
    expect(textarea?.className).toContain("touch-auto");
    expect(textarea?.getAttribute("contenteditable")).toBeNull();
    // Safari's grey in-field prediction outlived a send-clear; it is off.
    expect(textarea?.getAttribute("writingsuggestions")).toBe("false");

    const pointerDown = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    textarea?.dispatchEvent(pointerDown);
    expect(pointerDown.defaultPrevented).toBe(false);

    textarea?.setSelectionRange(7, 10);
    textarea?.dispatchEvent(new Event("select", { bubbles: true }));
    expect(textarea?.selectionStart).toBe(7);
    expect(textarea?.selectionEnd).toBe(10);
  });

  it("does not resize or collapse a native selection when its cursor echo renders", async () => {
    const editorRef = createRef<ComposerPromptEditorHandle | null>();
    const renderEditor = async (cursor: number, suggestion?: string) => {
      await act(async () => {
        root.render(
          <>
            {suggestion && (
              <ComposerFollowUpSuggestion suggestion={suggestion} onAccept={() => {}} />
            )}
            <ComposerPromptEditor
              value="select this entire range"
              cursor={cursor}
              terminalContexts={[]}
              skills={[]}
              disabled={false}
              placeholder="Ask anything"
              onRemoveTerminalContext={() => {}}
              onChange={() => {}}
              onPaste={() => {}}
              editorRef={editorRef}
            />
          </>,
        );
      });
    };
    await renderEditor(24);
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.focus();
    textarea.setSelectionRange(7, 17, "backward");
    const setHeight = vi.spyOn(textarea.style, "height", "set");

    await renderEditor(7, "select this entire range and update it");
    expect(host.querySelector("textarea")).toBe(textarea);

    expect(textarea.selectionStart).toBe(7);
    expect(textarea.selectionEnd).toBe(17);
    expect(textarea.selectionDirection).toBe("backward");
    expect(document.activeElement).toBe(textarea);
    expect(setHeight).not.toHaveBeenCalled();
    setHeight.mockRestore();
  });

  it("lets a tap move the caret inside an accepted suggestion", async () => {
    const onChange = vi.fn();
    const editorRef = createRef<ComposerPromptEditorHandle | null>();
    const renderEditor = async (value: string, cursor: number, suggestion: string | null) => {
      await act(async () => {
        root.render(
          <>
            {suggestion && (
              <ComposerFollowUpSuggestion suggestion={suggestion} onAccept={() => {}} />
            )}
            <ComposerPromptEditor
              value={value}
              cursor={cursor}
              terminalContexts={[]}
              skills={[]}
              disabled={false}
              placeholder="Ask anything"
              onRemoveTerminalContext={() => {}}
              onChange={onChange}
              onPaste={() => {}}
              editorRef={editorRef}
            />
          </>,
        );
      });
    };
    const suggestion = "Ship it to production";
    await renderEditor("", 0, suggestion);
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.focus();

    // "Use suggestion": the draft store gets the text, the caret goes to the end.
    await renderEditor(suggestion, suggestion.length, null);
    act(() => editorRef.current?.focusAtEnd());
    expect(textarea.value).toBe(suggestion);

    const caretWrites = vi.spyOn(textarea, "setSelectionRange");
    // The tap: Safari moves the caret, then React hears about it.
    act(() => {
      HTMLTextAreaElement.prototype.setSelectionRange.call(textarea, 5, 5);
      textarea.dispatchEvent(new Event("select", { bubbles: true }));
      document.dispatchEvent(new Event("selectionchange"));
    });
    const [value, cursor] = onChange.mock.lastCall ?? [];
    await renderEditor(value ?? suggestion, cursor ?? suggestion.length, null);

    expect(onChange).toHaveBeenLastCalledWith(suggestion, 5, 5, false, []);
    expect(caretWrites).not.toHaveBeenCalled();
    expect(textarea.selectionStart).toBe(5);
  });

  it("shows a pasted chat id as that chat's mention", async () => {
    const link = "[Orbit API](solla://chat/thread-1)";
    const lookup = vi.spyOn(environmentThreadShells, "chatLinkForPastedId").mockReturnValue(link);
    const editorRef = createRef<ComposerPromptEditorHandle | null>();
    let draft = { value: "Ask ", cursor: 4 };
    const renderEditor = () =>
      act(async () => {
        root.render(
          <ComposerPromptEditor
            environmentId={"env-1" as never}
            value={draft.value}
            cursor={draft.cursor}
            terminalContexts={[]}
            skills={[]}
            disabled={false}
            placeholder="Ask anything"
            onRemoveTerminalContext={() => {}}
            onChange={(value, cursor) => {
              draft = { value, cursor };
            }}
            onPaste={() => {}}
            editorRef={editorRef}
          />,
        );
      });
    await renderEditor();
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.focus();
    textarea.setSelectionRange(4, 4);

    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(paste, {
      clipboardData: { files: [], getData: () => "thread-1" },
    });
    act(() => {
      textarea.dispatchEvent(paste);
    });
    expect(paste.defaultPrevented).toBe(true);
    expect(draft.value).toBe(`Ask ${link} `);
    // The parent hands the new draft back; the cancelled paste must now show.
    await renderEditor();
    expect(textarea.value).toBe("Ask @Orbit API ");
    lookup.mockRestore();
  });

  it("shows the empty-draft hint alongside the suggestion", async () => {
    const editorRef = createRef<ComposerPromptEditorHandle | null>();
    const renderEditor = async (value: string, suggestion: string | null) => {
      await act(async () => {
        root.render(
          <>
            {suggestion && (
              <ComposerFollowUpSuggestion suggestion={suggestion} onAccept={() => {}} />
            )}
            <ComposerPromptEditor
              value={value}
              cursor={value.length}
              terminalContexts={[]}
              skills={[]}
              disabled={false}
              placeholder="Ask anything"
              onRemoveTerminalContext={() => {}}
              onChange={() => {}}
              onPaste={() => {}}
              editorRef={editorRef}
            />
          </>,
        );
      });
    };
    const hint = () => host.querySelector('[data-testid="composer-placeholder"]');

    await renderEditor("", "Ship it");
    expect(hint()?.textContent).toBe("Ask anything");
    await renderEditor("Ship", "Ship it");
    expect(hint()).toBeNull();
    await renderEditor("Ship it now", null);
    expect(hint()).toBeNull();
    await renderEditor("", "Ship it");
    expect(hint()?.textContent).toBe("Ask anything");
    await renderEditor("", null);
    expect(hint()?.textContent).toBe("Ask anything");
  });
});
