// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import ChatMarkdown from "./ChatMarkdown";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => vi.unstubAllGlobals());

it("renders a message's HTML once the on-demand HTML parser loads", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<ChatMarkdown text="Press <kbd>Enter</kbd> to send." cwd={undefined} />);
    });
    // Flush the lazy dynamic import("rehype-raw") promise inside act() so its
    // resulting setLoaded(...) state update commits without a React act warning.
    await act(async () => {
      await import("rehype-raw");
      await Promise.resolve();
    });
    expect(container.querySelector("kbd")?.textContent).toBe("Enter");
    expect(container.textContent).toContain("to send.");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
