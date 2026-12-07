// @vitest-environment happy-dom
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { KEY_ENTER_COMMAND, type LexicalEditor } from "lexical";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ComposerCommandKeyPlugin } from "./ComposerLexicalPlugins";

describe("ComposerCommandKeyPlugin", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
  });

  afterEach(() => {
    container.remove();
    vi.unstubAllGlobals();
  });

  it("registers Lexical commands once per editor instance while always calling the latest callback", async () => {
    let capturedEditor: LexicalEditor | null = null;
    function EditorCapture() {
      const [editor] = useLexicalComposerContext();
      useEffect(() => {
        capturedEditor = editor;
      }, [editor]);
      return null;
    }

    const firstHandler = vi.fn(() => true);
    const secondHandler = vi.fn(() => true);
    let registerSpy: ReturnType<typeof vi.spyOn> | null = null;
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <LexicalComposer
            initialConfig={{
              namespace: "composer-command-key-test",
              onError: (error) => {
                throw error;
              },
            }}
          >
            <EditorCapture />
            <ComposerCommandKeyPlugin onCommandKeyDown={firstHandler} />
          </LexicalComposer>,
        );
      });

      expect(capturedEditor).not.toBeNull();
      registerSpy = vi.spyOn(capturedEditor!, "registerCommand");

      // Re-rendering with a new callback reference must NOT re-register commands.
      await act(async () => {
        root.render(
          <LexicalComposer
            initialConfig={{
              namespace: "composer-command-key-test",
              onError: (error) => {
                throw error;
              },
            }}
          >
            <EditorCapture />
            <ComposerCommandKeyPlugin onCommandKeyDown={secondHandler} />
          </LexicalComposer>,
        );
      });

      expect(registerSpy).not.toHaveBeenCalled();

      const event = new KeyboardEvent("keydown", { key: "Enter", cancelable: true });
      let handled = false;
      await act(async () => {
        handled = capturedEditor!.dispatchCommand(KEY_ENTER_COMMAND, event);
      });

      expect(handled).toBe(true);
      expect(firstHandler).not.toHaveBeenCalled();
      expect(secondHandler).toHaveBeenCalledTimes(1);
      expect(secondHandler).toHaveBeenCalledWith("Enter", event);
    } finally {
      registerSpy?.mockRestore();
      await act(async () => root.unmount());
    }
  });
});
