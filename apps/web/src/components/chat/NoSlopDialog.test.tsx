// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { NO_SLOP_CONTEXT_CLUES_TARGET, parseNoSlopRequestMessage } from "@t3tools/shared/noSlop";
import { NoSlopDialog } from "./NoSlopDialog";

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

beforeAll(() => {
  if (typeof Element !== "undefined" && typeof Element.prototype.getAnimations !== "function") {
    Element.prototype.getAnimations = () => [];
  }
});

afterEach(async () => {
  if (mountedRoot) {
    await act(async () => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedContainer?.remove();
  mountedContainer = null;
});

async function renderDialog(element: React.ReactElement) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mountedRoot = root;
  mountedContainer = container;
  await act(async () => root.render(element));
}

function findButton(label: string): HTMLButtonElement {
  const button = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  return button;
}

async function setControlValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype =
    element instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
  descriptor?.set?.call(element, value);
  await act(async () => {
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("NoSlopDialog", () => {
  it("defaults target mode to context clues and submits a configured prompt", async () => {
    const onSubmit = vi.fn();
    const onOpenChange = vi.fn();

    await renderDialog(<NoSlopDialog open onOpenChange={onOpenChange} onSubmit={onSubmit} />);

    const startButton = findButton("Start audit");
    expect(startButton.disabled).toBe(true);
    expect(findButton("Use context clues").getAttribute("aria-checked")).toBe("true");

    await act(async () => findButton("UI/UX design").click());
    await act(async () => findButton("programming").click());
    expect(startButton.disabled).toBe(false);

    await act(async () => startButton.click());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const submittedPrompt = onSubmit.mock.calls[0]?.[0] as string;
    expect(submittedPrompt).toContain(`Review target: ${NO_SLOP_CONTEXT_CLUES_TARGET}`);
    expect(parseNoSlopRequestMessage(submittedPrompt)).toEqual({
      fields: "UI/UX design, programming",
      target: null,
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("requires a non-empty target when Specific target is selected and includes it in the prompt", async () => {
    const onSubmit = vi.fn();
    const onOpenChange = vi.fn();

    await renderDialog(<NoSlopDialog open onOpenChange={onOpenChange} onSubmit={onSubmit} />);

    const roleInput = document.querySelector<HTMLInputElement>("input");
    if (!roleInput) throw new Error("Missing role input");
    await setControlValue(roleInput, "security");

    await act(async () => findButton("Specific target").click());
    const startButton = findButton("Start audit");
    expect(startButton.disabled).toBe(true);

    const targetTextarea = document.querySelector<HTMLTextAreaElement>("textarea");
    if (!targetTextarea) throw new Error("Missing target textarea");
    await setControlValue(targetTextarea, "Settings pairing flow");
    expect(startButton.disabled).toBe(false);

    await act(async () => findButton("Preview prompt").click());
    const preview = document.querySelector("pre");
    expect(preview?.textContent).toContain("Review target: Settings pairing flow");

    await act(async () => startButton.click());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const submittedPrompt = onSubmit.mock.calls[0]?.[0] as string;
    expect(parseNoSlopRequestMessage(submittedPrompt)).toEqual({
      fields: "security",
      target: "Settings pairing flow",
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("blocks submission when sending is unavailable", async () => {
    const onSubmit = vi.fn();

    await renderDialog(
      <NoSlopDialog
        open
        onOpenChange={vi.fn()}
        initialRole="architecture"
        sendBlockedReason="No model is available right now."
        onSubmit={onSubmit}
      />,
    );

    const startButton = findButton("Start audit");
    expect(startButton.disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "No model is available right now.",
    );
    await act(async () => startButton.click());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("supports arrow-key radiogroup navigation and guards Enter during IME composition", async () => {
    const onSubmit = vi.fn();

    await renderDialog(
      <NoSlopDialog open onOpenChange={vi.fn()} initialRole="programming" onSubmit={onSubmit} />,
    );

    const roleInput = document.querySelector<HTMLInputElement>("input");
    if (!roleInput) throw new Error("Missing role input");
    await act(async () => {
      const composingEnter = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(composingEnter, "isComposing", { value: true });
      roleInput.dispatchEvent(composingEnter);
    });
    expect(onSubmit).not.toHaveBeenCalled();

    const radioGroup = document.querySelector<HTMLElement>('[role="radiogroup"]');
    if (!radioGroup) throw new Error("Missing radiogroup");
    await act(async () => {
      radioGroup.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
    });
    expect(findButton("Specific target").getAttribute("aria-checked")).toBe("true");
    expect(findButton("Use context clues").getAttribute("aria-checked")).toBe("false");
  });
});
