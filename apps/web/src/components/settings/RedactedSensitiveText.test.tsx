// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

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
});
