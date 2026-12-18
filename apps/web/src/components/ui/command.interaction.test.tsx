// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { Command, CommandInput, CommandItem, CommandList, CommandPanel } from "./command";

describe("CommandInput combobox ARIA state", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("exposes aria-expanded=true on the inline combobox input", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    if (typeof Element.prototype.getAnimations !== "function") {
      Element.prototype.getAnimations = () => [];
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <Command items={[{ label: "General", value: "general" }]}>
            <CommandInput aria-label="Search commands" placeholder="Search commands" />
            <CommandPanel>
              <CommandList>
                {(item: { label: string; value: string }) => (
                  <CommandItem key={item.value} value={item}>
                    {item.label}
                  </CommandItem>
                )}
              </CommandList>
            </CommandPanel>
          </Command>,
        );
      });

      const combobox = container.querySelector<HTMLInputElement>('input[role="combobox"]');
      expect(combobox).not.toBeNull();
      expect(combobox?.getAttribute("aria-expanded")).toBe("true");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
