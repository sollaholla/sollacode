// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ProviderAccentColorPicker, ProviderCustomColorPanel } from "./ProviderAccentColorPicker";

let container: HTMLDivElement;
let root: Root;

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("ProviderCustomColorPanel", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("allows typing, backspacing, shorthand expansion, and invalid blur reset on the hex input", () => {
    const onCommit = vi.fn();
    act(() => {
      root.render(<ProviderCustomColorPanel value="#2563eb" onCommit={onCommit} />);
    });

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Custom hex accent color"]',
    );
    expect(input).not.toBeNull();
    expect(input!.value).toBe("#2563eb");

    act(() => {
      input!.focus();
      setInputValue(input!, "#2563e");
    });
    expect(input!.value).toBe("#2563e");
    expect(onCommit).not.toHaveBeenCalled();

    act(() => {
      setInputValue(input!, "#12ab34");
    });
    expect(input!.value).toBe("#12ab34");
    expect(onCommit).toHaveBeenLastCalledWith("#12ab34");

    act(() => {
      setInputValue(input!, "#f0a");
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(input!.value).toBe("#ff00aa");
    expect(onCommit).toHaveBeenLastCalledWith("#ff00aa");

    act(() => {
      setInputValue(input!, "not-a-hex");
      input!.blur();
    });
    expect(input!.value).toBe("#ff00aa");
  });

  it("supports keyboard slider control on both the saturation/brightness plane and hue bar", () => {
    const onCommit = vi.fn();
    act(() => {
      root.render(<ProviderCustomColorPanel value="#ff0000" onCommit={onCommit} />);
    });

    const plane = container.querySelector<HTMLDivElement>(
      '[role="slider"][aria-label="Accent color saturation and brightness"]',
    );
    const hue = container.querySelector<HTMLDivElement>(
      '[role="slider"][aria-label="Accent color hue"]',
    );
    expect(plane).not.toBeNull();
    expect(hue).not.toBeNull();
    expect(plane!.tabIndex).toBe(0);
    expect(hue!.tabIndex).toBe(0);

    const initialHue = Number(hue!.getAttribute("aria-valuenow"));
    act(() => {
      hue!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(Number(hue!.getAttribute("aria-valuenow"))).toBe((initialHue + 5) % 360);
    expect(onCommit).toHaveBeenCalled();

    const commitCountAfterHue = onCommit.mock.calls.length;
    act(() => {
      plane!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(Number(plane!.getAttribute("aria-valuenow"))).toBe(0);
    expect(onCommit.mock.calls.length).toBe(commitCountAfterHue + 1);
    expect(onCommit).toHaveBeenLastCalledWith("#ffffff");
  });

  it("omits the clear button when no accent color is set and keeps the hex input full-width", () => {
    const onCommit = vi.fn();
    act(() => {
      root.render(<ProviderAccentColorPicker displayName="Codex" value="" onCommit={onCommit} />);
    });
    expect(container.querySelector('button[aria-label="Clear accent color for Codex"]')).toBeNull();

    act(() => {
      root.render(
        <ProviderAccentColorPicker displayName="Codex" value="#7c3aed" onCommit={onCommit} />,
      );
    });
    expect(
      container.querySelector('button[aria-label="Clear accent color for Codex"]'),
    ).not.toBeNull();

    act(() => {
      root.render(<ProviderCustomColorPanel value="#2563eb" onCommit={onCommit} />);
    });
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Custom hex accent color"]',
    );
    expect(input?.className).toContain("w-full");
    expect(input?.className).toContain("min-w-0");
  });
});
