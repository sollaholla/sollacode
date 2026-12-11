// @vitest-environment happy-dom

import { VIBE_TAG_MAX_LENGTH } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { VibeInlineTagAdder, type VibeInlineTagAdderProps } from "./VibeInlineTagAdder";

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function renderAdder(props: VibeInlineTagAdderProps) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  async function render(nextProps: VibeInlineTagAdderProps) {
    await act(async () => {
      root.render(<VibeInlineTagAdder {...nextProps} />);
    });
  }

  await render(props);

  return {
    container,
    rerender: render,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

describe("VibeInlineTagAdder", () => {
  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders a compact idle pill chip without 44px bloat or an always-visible input", async () => {
    const onAddTag = vi.fn();
    const { container, rerender, unmount } = await renderAdder({
      onAddTag,
      pillSize: "xs",
      inputAriaLabel: "Add custom tag",
    });

    try {
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Add tag"]');
      expect(trigger).not.toBeNull();
      expect(trigger?.textContent?.trim()).toBe("Add tag");
      expect(trigger?.getAttribute("aria-expanded")).toBe("false");
      expect(trigger?.classList.contains("rounded-full")).toBe(true);
      expect(trigger?.classList.contains("border-dashed")).toBe(true);
      expect(trigger?.classList.contains("text-[10px]")).toBe(true);
      expect(trigger?.classList.contains("text-base")).toBe(false);
      expect(trigger?.className).not.toMatch(/\b(min-h-11|h-11|min-w-11|size-11)\b/);
      expect(container.querySelector("input")).toBeNull();

      await rerender({
        onAddTag,
        pillSize: "sm",
        inputAriaLabel: "Add tag",
      });
      const smTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="Add tag"]');
      expect(smTrigger?.classList.contains("text-[11px]")).toBe(true);
      expect(smTrigger?.classList.contains("text-base")).toBe(false);
    } finally {
      await unmount();
    }
  });

  it("reveals and focuses a non-zooming text-base input on click, commits on Enter, and returns focus", async () => {
    const onAddTag = vi.fn();
    const { container, unmount } = await renderAdder({
      onAddTag,
      inputAriaLabel: "Add custom tag",
    });

    try {
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Add tag"]')!;
      await act(async () => {
        trigger.click();
      });

      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Add custom tag"]',
      )!;
      expect(input).not.toBeNull();
      expect(document.activeElement).toBe(input);
      expect(input.classList.contains("text-base")).toBe(true);
      expect(input.classList.contains("h-8")).toBe(true);
      expect(input.classList.contains("h-11")).toBe(false);
      expect(input.maxLength).toBe(VIBE_TAG_MAX_LENGTH);

      await act(async () => {
        setInputValue(input, "  frontend  ");
      });
      await act(async () => {
        input.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      });

      expect(onAddTag).toHaveBeenCalledTimes(1);
      expect(onAddTag).toHaveBeenCalledWith("frontend");
      expect(container.querySelector("input")).toBeNull();
      const restoredTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Add tag"]',
      );
      expect(restoredTrigger).not.toBeNull();
      expect(document.activeElement).toBe(restoredTrigger);
    } finally {
      await unmount();
    }
  });

  it("supports comma-separated rapid entry and Add button submission without double-commits", async () => {
    const onAddTag = vi.fn();
    const { container, unmount } = await renderAdder({
      onAddTag,
      inputAriaLabel: "Add custom tag",
    });

    try {
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="Add tag"]')!.click();
      });

      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Add custom tag"]',
      )!;
      const addButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "Add",
      )!;
      expect(addButton.disabled).toBe(true);
      expect(addButton.className).not.toMatch(/\b(min-h-11|h-11|size-11)\b/);

      // Comma commits and keeps the editor open and focused for the next tag.
      await act(async () => {
        setInputValue(input, "ui");
      });
      await act(async () => {
        input.dispatchEvent(
          new KeyboardEvent("keydown", { key: ",", bubbles: true, cancelable: true }),
        );
      });
      expect(onAddTag).toHaveBeenCalledTimes(1);
      expect(onAddTag).toHaveBeenCalledWith("ui");
      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);

      // Comma via input change (mobile soft keyboard / IME) also commits and stays open.
      await act(async () => {
        setInputValue(input, "ios,");
      });
      expect(onAddTag).toHaveBeenCalledTimes(2);
      expect(onAddTag).toHaveBeenLastCalledWith("ios");
      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);

      // Clicking Add commits once and collapses back to the idle chip.
      await act(async () => {
        setInputValue(input, "mobile");
      });
      expect(addButton.disabled).toBe(false);
      await act(async () => {
        addButton.click();
      });
      expect(onAddTag).toHaveBeenCalledTimes(3);
      expect(onAddTag).toHaveBeenLastCalledWith("mobile");
      expect(container.querySelector("input")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("cancels without committing on Escape or Cancel click and stops Escape from closing parent dialogs", async () => {
    const onAddTag = vi.fn();
    const parentEscapeSpy = vi.fn();
    const { container, unmount } = await renderAdder({
      onAddTag,
      inputAriaLabel: "Add custom tag",
    });
    container.addEventListener("keydown", (event) => {
      if (event.key === "Escape") parentEscapeSpy();
    });

    try {
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="Add tag"]')!.click();
      });
      let input = container.querySelector<HTMLInputElement>('input[aria-label="Add custom tag"]')!;
      await act(async () => {
        setInputValue(input, "draft-tag");
      });
      await act(async () => {
        input.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });

      expect(onAddTag).not.toHaveBeenCalled();
      expect(parentEscapeSpy).not.toHaveBeenCalled();
      expect(container.querySelector("input")).toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector<HTMLButtonElement>('button[aria-label="Add tag"]'),
      );

      // Cancel button also discards draft without committing.
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="Add tag"]')!.click();
      });
      input = container.querySelector<HTMLInputElement>('input[aria-label="Add custom tag"]')!;
      await act(async () => {
        setInputValue(input, "discard-me");
      });
      const cancelBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Cancel adding tag"]',
      )!;
      expect(cancelBtn.className).not.toMatch(/\b(min-h-11|h-11|size-11)\b/);
      await act(async () => {
        cancelBtn.click();
      });
      expect(onAddTag).not.toHaveBeenCalled();
      expect(container.querySelector("input")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("commits on blur outside the editor, stays open when moving focus inside, and resets on resetKey change", async () => {
    const onAddTag = vi.fn();
    const outsideButton = document.createElement("button");
    outsideButton.type = "button";
    document.body.append(outsideButton);

    const { container, rerender, unmount } = await renderAdder({
      onAddTag,
      inputAriaLabel: "Add custom tag",
      resetKey: "item-1",
    });

    try {
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="Add tag"]')!.click();
      });
      let input = container.querySelector<HTMLInputElement>('input[aria-label="Add custom tag"]')!;
      const cancelBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Cancel adding tag"]',
      )!;

      // Moving focus inside the editor container keeps it open.
      await act(async () => {
        setInputValue(input, "keep-open");
      });
      await act(async () => {
        cancelBtn.focus();
      });
      expect(container.querySelector('input[aria-label="Add custom tag"]')).not.toBeNull();
      expect(onAddTag).not.toHaveBeenCalled();

      // Blurring outside commits the draft and closes.
      await act(async () => {
        outsideButton.focus();
      });
      expect(onAddTag).toHaveBeenCalledTimes(1);
      expect(onAddTag).toHaveBeenCalledWith("keep-open");
      expect(container.querySelector("input")).toBeNull();

      // Changing resetKey resets an open editor back to idle without committing.
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="Add tag"]')!.click();
      });
      input = container.querySelector<HTMLInputElement>('input[aria-label="Add custom tag"]')!;
      await act(async () => {
        setInputValue(input, "unsaved");
      });
      await rerender({
        onAddTag,
        inputAriaLabel: "Add custom tag",
        resetKey: "item-2",
      });
      expect(container.querySelector("input")).toBeNull();
      expect(onAddTag).toHaveBeenCalledTimes(1);
    } finally {
      outsideButton.remove();
      await unmount();
    }
  });
});
