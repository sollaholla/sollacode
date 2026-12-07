import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  COMMAND_PRIORITY_CRITICAL,
  COMMAND_PRIORITY_EDITOR,
  createEditor,
  PASTE_COMMAND,
} from "lexical";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { registerComposerInlineTokenPaste } from "./composerInlineTokenPaste";
import type { ComposerPromptEditorHandle } from "./ComposerPromptEditor";
import { renderSkillInlineMarkdownChildren } from "./chat/SkillInlineText";
import { TooltipProvider } from "./ui/tooltip";

class TestClipboardEvent extends Event {
  readonly clipboardData: DataTransfer;

  constructor(text: string) {
    super("paste", { cancelable: true });
    this.clipboardData = {
      files: [],
      getData: (type: string) => (type === "text/plain" ? text : ""),
    } as unknown as DataTransfer;
  }
}

it("renders sent feature mentions even without a host tool catalog", () => {
  const markup = renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      renderSkillInlineMarkdownChildren("Create an @action in a (@sidechat).", []),
    ),
  );
  expect(markup).toContain('data-solla-feature-mention="action"');
  expect(markup).toContain('data-solla-feature-mention="sidechat"');
});

describe("registerComposerInlineTokenPaste", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("handles a copied mention without also running the plain-text paste fallback", () => {
    vi.stubGlobal("ClipboardEvent", TestClipboardEvent);
    const editor = createEditor();
    const mention = "[improve-deploy-error-logging.md](.changeset/improve-deploy-error-logging.md)";
    const plainTextFallback = vi.fn(() => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection)) return false;
      selection.insertText(mention);
      return true;
    });

    editor.update(
      () => {
        const paragraph = $createParagraphNode();
        $getRoot().append(paragraph);
        paragraph.selectEnd();
      },
      { discrete: true },
    );
    registerComposerInlineTokenPaste(editor, {
      createMentionNode: ({ path }) => $createTextNode(`<mention:${path}>`),
      getExpandedAbsoluteOffsetForPoint: () => 0,
    });
    editor.registerCommand(PASTE_COMMAND, plainTextFallback, COMMAND_PRIORITY_EDITOR);

    const event = new TestClipboardEvent(mention);
    let handled = false;
    editor.update(
      () => {
        handled = editor.dispatchCommand(PASTE_COMMAND, event as ClipboardEvent);
      },
      { discrete: true },
    );

    expect(handled).toBe(true);
    expect(plainTextFallback).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe(
      "<mention:.changeset/improve-deploy-error-logging.md> ",
    );
  });

  it.each([
    "yarn expo install @expo/ui",
    "npm install @jane/foo.js",
    "import '@scope/pkg/sub/path'",
  ])("leaves scoped package command %s to the plain-text paste fallback", (command) => {
    vi.stubGlobal("ClipboardEvent", TestClipboardEvent);
    const editor = createEditor();
    const plainTextFallback = vi.fn((event: ClipboardEvent) => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection)) return false;
      selection.insertText(event.clipboardData?.getData("text/plain") ?? "");
      return true;
    });

    editor.update(
      () => {
        const paragraph = $createParagraphNode();
        $getRoot().append(paragraph);
        paragraph.selectEnd();
      },
      { discrete: true },
    );
    registerComposerInlineTokenPaste(editor, {
      createMentionNode: ({ path }) => $createTextNode(`<mention:${path}>`),
      getExpandedAbsoluteOffsetForPoint: () => 0,
    });
    editor.registerCommand(PASTE_COMMAND, plainTextFallback, COMMAND_PRIORITY_EDITOR);

    const event = new TestClipboardEvent(command);
    let handled = false;
    editor.update(
      () => {
        handled = editor.dispatchCommand(PASTE_COMMAND, event as ClipboardEvent);
      },
      { discrete: true },
    );

    expect(handled).toBe(true);
    expect(plainTextFallback).toHaveBeenCalledOnce();
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe(command);
  });

  it.each([
    { mention: "[sub](@scope/pkg/sub)", path: "@scope/pkg/sub", toolMention: undefined },
    { mention: "@sidechat", path: "@sidechat", toolMention: true },
  ])("pastes $mention as an inline chip", ({ mention, path, toolMention }) => {
    vi.stubGlobal("ClipboardEvent", TestClipboardEvent);
    const editor = createEditor();
    const plainTextFallback = vi.fn(() => true);

    editor.update(
      () => {
        const paragraph = $createParagraphNode();
        $getRoot().append(paragraph);
        paragraph.selectEnd();
      },
      { discrete: true },
    );
    const createMentionNode = vi.fn(({ path }: { path: string }) =>
      $createTextNode(`<mention:${path}>`),
    );
    registerComposerInlineTokenPaste(editor, {
      createMentionNode,
      getExpandedAbsoluteOffsetForPoint: () => 0,
    });
    editor.registerCommand(PASTE_COMMAND, plainTextFallback, COMMAND_PRIORITY_EDITOR);

    const event = new TestClipboardEvent(mention);
    let handled = false;
    editor.update(
      () => {
        handled = editor.dispatchCommand(PASTE_COMMAND, event as ClipboardEvent);
      },
      { discrete: true },
    );

    expect(handled).toBe(true);
    expect(plainTextFallback).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    expect(createMentionNode).toHaveBeenCalledWith({ path, source: mention, toolMention });
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe(
      `<mention:${path}> `,
    );
  });

  it("lets critical composer paste interception preempt inline-token and plain-text handlers", () => {
    vi.stubGlobal("ClipboardEvent", TestClipboardEvent);
    const editor = createEditor();
    const plainTextFallback = vi.fn(() => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection)) return false;
      selection.insertText("should-not-duplicate");
      return true;
    });
    const onComposerPaste = vi.fn((event: ClipboardEvent) => {
      event.preventDefault();
      return true;
    });

    editor.update(
      () => {
        const paragraph = $createParagraphNode();
        $getRoot().append(paragraph);
        paragraph.selectEnd();
      },
      { discrete: true },
    );
    editor.registerCommand(
      PASTE_COMMAND,
      (event) => {
        if (!(event instanceof ClipboardEvent) || event.clipboardData === null) {
          return false;
        }
        return onComposerPaste(event);
      },
      COMMAND_PRIORITY_CRITICAL,
    );
    registerComposerInlineTokenPaste(editor, {
      createMentionNode: ({ path }) => $createTextNode(`<mention:${path}>`),
      getExpandedAbsoluteOffsetForPoint: () => 0,
    });
    editor.registerCommand(PASTE_COMMAND, plainTextFallback, COMMAND_PRIORITY_EDITOR);

    const event = new TestClipboardEvent("move @sidechat with screenshot");
    let handled = false;
    editor.update(
      () => {
        handled = editor.dispatchCommand(PASTE_COMMAND, event as ClipboardEvent);
      },
      { discrete: true },
    );

    expect(handled).toBe(true);
    expect(onComposerPaste).toHaveBeenCalledOnce();
    expect(plainTextFallback).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe("");
  });
});

describe("ComposerPromptEditor placeholder", () => {
  it("renders one geometry-matched overlay without Lexical's extra placeholder wrapper", async () => {
    const { ComposerPromptEditor } = await import("./ComposerPromptEditor");
    const placeholder = "Ask anything, @tag files/folders, $use skills, or / for commands";
    const markup = renderToStaticMarkup(
      createElement(ComposerPromptEditor, {
        value: "",
        cursor: 0,
        terminalContexts: [],
        skills: [],
        disabled: false,
        placeholder,
        onRemoveTerminalContext: () => {},
        onChange: () => {},
        onPaste: () => {},
        editorRef: createRef<ComposerPromptEditorHandle | null>(),
      }),
    );

    expect(markup).toContain('data-testid="composer-editor"');
    expect(markup).toContain(
      'aria-placeholder="Ask anything, @tag files/folders, $use skills, or / for commands"',
    );
    expect(markup).toContain('data-testid="composer-placeholder"');
    expect(markup).toContain("absolute inset-x-0 top-0");
    expect(markup).not.toContain("absolute inset-0");
  });

  it("renders a Safari-owned textarea on iOS instead of a contenteditable", async () => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Version/18.6 Safari/604.1",
      platform: "iPhone",
      maxTouchPoints: 5,
    });
    const { ComposerPromptEditor } = await import("./ComposerPromptEditor");
    const markup = renderToStaticMarkup(
      createElement(ComposerPromptEditor, {
        value: "dictated text",
        cursor: 13,
        terminalContexts: [],
        skills: [],
        disabled: false,
        placeholder: "Ask anything",
        onRemoveTerminalContext: () => {},
        onChange: () => {},
        onPaste: () => {},
        editorRef: createRef<ComposerPromptEditorHandle | null>(),
      }),
    );

    expect(markup).toContain('data-native-ios-editor="true"');
    expect(markup).toContain("<textarea");
    expect(markup).toContain("touch-auto");
    expect(markup).toMatch(
      /class="max-h-50 touch-pan-y overflow-y-auto overscroll-y-contain" data-chat-composer-scroll-container="true"[^>]*><div[^>]*><textarea/,
    );
    expect(markup).not.toContain('contenteditable="true"');
    expect(markup).not.toContain('data-testid="composer-placeholder"');
  });

  it.each(["desktop", "iPhone"])(
    "gives the full suggestion its own scroll area outside the %s editor",
    async (platform) => {
      vi.stubGlobal("navigator", {
        userAgent: platform === "iPhone" ? "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15" : "",
        platform,
        maxTouchPoints: platform === "iPhone" ? 5 : 0,
      });
      const { ComposerFollowUpSuggestion, ComposerPromptEditor } =
        await import("./ComposerPromptEditor");
      const suggestion = Array.from({ length: 24 }, (_, i) => `Suggested line ${i + 1}`).join("\n");
      const props = {
        cursor: 0,
        terminalContexts: [],
        skills: [],
        disabled: false,
        placeholder: "Ask anything",
        onRemoveTerminalContext: () => {},
        onChange: () => {},
        onPaste: () => {},
        editorRef: createRef<ComposerPromptEditorHandle | null>(),
      };
      const preview = renderToStaticMarkup(
        createElement(
          "div",
          null,
          createElement(ComposerFollowUpSuggestion, { suggestion, onAccept: () => {} }),
          createElement(ComposerPromptEditor, { ...props, value: "" }),
        ),
      );
      const editorStart = preview.indexOf("data-composer-prompt-editor=");
      expect(editorStart).toBeGreaterThan(0);
      const suggestionMarkup = preview.slice(0, editorStart);
      expect(suggestionMarkup).toContain('data-testid="composer-follow-up-suggestion"');
      expect(suggestionMarkup).toMatch(
        /aria-label="Suggested reply"[^>]*data-chat-composer-scroll-container="true"/,
      );
      expect(suggestionMarkup).toContain("overflow-y-auto");
      expect(suggestionMarkup).toContain("[scrollbar-width:none]");
      expect(preview).toContain("Suggested line 24");
      expect(preview).toContain("Use this suggestion");

      const inserted = renderToStaticMarkup(
        createElement(ComposerPromptEditor, {
          ...props,
          value: suggestion,
          cursor: suggestion.length,
        }),
      );
      expect(inserted).toMatch(
        /data-chat-composer-scroll-container="true"[^>]*><div[^>]*>(?:<div[^>]*><\/div>)?<(?:textarea|div)[^>]*data-testid="composer-editor"/,
      );
      expect(inserted).not.toContain('data-testid="composer-follow-up-suggestion"');
    },
  );
});
