// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import ChatMarkdown from "./ChatMarkdown";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it("draws chat, project, and environment mentions as chips, not external links", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ChatMarkdown
          cwd={undefined}
          text="Compare [Orbit api rate limits](solla://chat/thread-1) with [Lumen dashboard](solla://project/p-2?environmentId=env-b) on [Studio Mac](solla://environment/env-studio)."
        />,
      ),
    );
    const chips = [...container.querySelectorAll<HTMLElement>("[data-reference-kind]")];
    expect(chips.map((chip) => [chip.dataset.referenceKind, chip.textContent])).toEqual([
      ["chat", "Orbit api rate limits"],
      ["project", "Lumen dashboard"],
      ["environment", "Studio Mac"],
    ]);
    // Unknown on this device: a chip with no link, and nothing for the OS to open.
    expect(container.querySelector("a[target='_blank']")).toBeNull();
    expect(chips[0]?.dataset.markdownCopy).toBe("[Orbit api rate limits](solla://chat/thread-1)");
    expect(chips[2]?.dataset.markdownCopy).toBe("[Studio Mac](solla://environment/env-studio)");
  } finally {
    await act(async () => root.unmount());
  }
});
