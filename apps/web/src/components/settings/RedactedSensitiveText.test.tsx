// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as appConfirm from "../ui/appConfirm";
import { RedactedSensitiveText } from "./RedactedSensitiveText";

describe("RedactedSensitiveText", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("re-redacts and clears confirmation state whenever value changes and exposes keyboard focus styling", async () => {
    await act(async () => {
      root.render(
        <RedactedSensitiveText
          value="first@example.com"
          ariaLabel="Account email"
          revealTooltip="Reveal email"
          hideTooltip="Hide email"
          confirmationMode="inline"
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Account email"]',
    )!;
    expect(trigger).not.toBeNull();
    expect(trigger.className).toContain("focus-visible:ring-2");
    expect(trigger.className).toContain("overflow-visible");
    expect(trigger.className).toContain("max-w-full");
    expect(trigger.className).toContain("pointer-coarse:after:min-h-11");
    expect(trigger.className).toContain("pointer-coarse:after:inset-1/2");
    expect(trigger.className).toContain("pointer-coarse:after:-translate-1/2");
    expect(trigger.querySelector("span")?.className).toContain("truncate");
    expect(trigger.textContent).not.toContain("first@example.com");

    // Open inline confirmation and confirm reveal.
    await act(async () => {
      trigger.click();
    });
    const revealButton = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent === "Reveal",
    )!;
    expect(revealButton).toBeDefined();
    await act(async () => {
      revealButton.click();
    });
    expect(trigger.textContent).toBe("first@example.com");
    expect(trigger.getAttribute("aria-pressed")).toBe("true");

    // Swapping the underlying sensitive value must immediately re-redact it.
    await act(async () => {
      root.render(
        <RedactedSensitiveText
          value="second@example.com"
          ariaLabel="Account email"
          revealTooltip="Reveal email"
          hideTooltip="Hide email"
          confirmationMode="inline"
        />,
      );
    });

    const updatedTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Account email"]',
    )!;
    expect(updatedTrigger.textContent).not.toContain("second@example.com");
    expect(updatedTrigger.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector('[role="group"]')).toBeNull();
  });

  it("ignores stale async dialog confirmations when value changes before resolution", async () => {
    let resolveFirst!: (confirmed: boolean) => void;
    let resolveSecond!: (confirmed: boolean) => void;
    const confirmSpy = vi
      .spyOn(appConfirm, "confirmInApp")
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    await act(async () => {
      root.render(
        <RedactedSensitiveText
          value="first@example.com"
          ariaLabel="Account email"
          revealTooltip="Reveal email"
          hideTooltip="Hide email"
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Account email"]',
    )!;
    await act(async () => {
      trigger.click();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);

    // Swap value while the first confirmation dialog is still pending.
    await act(async () => {
      root.render(
        <RedactedSensitiveText
          value="second@example.com"
          ariaLabel="Account email"
          revealTooltip="Reveal email"
          hideTooltip="Hide email"
        />,
      );
    });

    // Late confirmation of the old prompt must NOT reveal the new secret.
    await act(async () => {
      resolveFirst(true);
      await Promise.resolve();
    });
    const afterSwapTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Account email"]',
    )!;
    expect(afterSwapTrigger.textContent).not.toContain("second@example.com");
    expect(afterSwapTrigger.getAttribute("aria-pressed")).toBe("false");

    // A fresh confirmation for the new value still reveals it cleanly.
    await act(async () => {
      afterSwapTrigger.click();
    });
    await act(async () => {
      resolveSecond(true);
      await Promise.resolve();
    });
    expect(afterSwapTrigger.textContent).toBe("second@example.com");
    expect(afterSwapTrigger.getAttribute("aria-pressed")).toBe("true");
  });
});
