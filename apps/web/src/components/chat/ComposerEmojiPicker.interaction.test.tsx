// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { ComposerEmojiPicker } from "./ComposerEmojiPicker";

describe("ComposerEmojiPicker keyboard navigation", () => {
  it("supports arrow-key, Home, and End roving focus across the emoji listbox grid", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const onSelect = vi.fn();

    try {
      await act(async () => {
        root.render(
          <ComposerEmojiPicker disabled={false} hasTextUnderlay={false} onSelect={onSelect} />,
        );
      });

      const openShortcuts = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Open emoji shortcuts"]',
      );
      expect(openShortcuts).not.toBeNull();
      await act(async () => {
        openShortcuts!.click();
      });

      const openFullPicker = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Open searchable emoji picker"]',
      );
      expect(openFullPicker).not.toBeNull();
      await act(async () => {
        openFullPicker!.click();
      });

      const searchInput = document.querySelector<HTMLInputElement>(
        'input[aria-label="Search emoji"]',
      );
      const listbox = document.querySelector<HTMLDivElement>(
        '[role="listbox"][aria-label="Emoji results"]',
      );
      expect(searchInput).not.toBeNull();
      expect(listbox).not.toBeNull();

      const options = () => [...listbox!.querySelectorAll<HTMLButtonElement>('[role="option"]')];
      expect(options().length).toBeGreaterThan(10);

      // ArrowDown from search input moves focus into option 0.
      await act(async () => {
        searchInput!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
        );
      });
      expect(document.activeElement).toBe(options()[0]);
      expect(options()[0]?.getAttribute("tabindex")).toBe("0");
      expect(options()[0]?.getAttribute("aria-selected")).toBe("true");
      expect(options()[1]?.getAttribute("tabindex")).toBe("-1");

      // ArrowRight moves to index 1.
      await act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
        );
      });
      expect(document.activeElement).toBe(options()[1]);
      expect(options()[1]?.getAttribute("aria-selected")).toBe("true");

      // ArrowDown moves down one 8-column row (index 1 -> index 9).
      await act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
        );
      });
      expect(document.activeElement).toBe(options()[9]);

      // ArrowUp moves back up one 8-column row (index 9 -> index 1).
      await act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }),
        );
      });
      expect(document.activeElement).toBe(options()[1]);

      // End jumps to the last option, Home jumps back to index 0.
      await act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }),
        );
      });
      expect(document.activeElement).toBe(options()[options().length - 1]);

      await act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }),
        );
      });
      expect(document.activeElement).toBe(options()[0]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});
