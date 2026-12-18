// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import ChatMarkdown from "./ChatMarkdown";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => vi.unstubAllGlobals());

it("keeps a link's favicon element when the caller rebuilds the low-context action every render", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = () =>
    act(async () =>
      root.render(
        <ChatMarkdown
          text="See [the issue](https://github.com/example/repo/issues/1) for details."
          cwd={undefined}
          lowContextWarningAction={{ onCompactAndContinue: () => {}, busy: false }}
        />,
      ),
    );
  try {
    await render();
    const first = container.querySelector(
      ".chat-markdown-link-favicon img, .chat-markdown-link-favicon svg",
    );
    expect(first).not.toBeNull();
    await render();
    await render();
    expect(
      container.querySelector(".chat-markdown-link-favicon img, .chat-markdown-link-favicon svg"),
    ).toBe(first);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("preserves table, details, code block, and favicon DOM nodes across streaming text appends", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  const baseMarkdown = [
    "See [the issue](https://github.com/example/repo/issues/1) for details.",
    "",
    "| Col A | Col B |",
    "| --- | --- |",
    "| one | two |",
    "",
    "<details open><summary>Notes</summary><p>Initial note</p></details>",
    "",
    "```txt",
    "const value = 1;",
    "```",
  ].join("\n");

  const renderMarkdown = (text: string, isStreaming: boolean) =>
    act(async () =>
      root.render(<ChatMarkdown text={text} cwd={undefined} isStreaming={isStreaming} />),
    );

  try {
    await renderMarkdown(baseMarkdown, true);
    await act(async () => {
      await import("rehype-raw");
      await Promise.resolve();
    });
    const initialTable = container.querySelector("table");
    const initialDetails = container.querySelector("[data-markdown-details]");
    const initialDetailsTrigger = container.querySelector<HTMLButtonElement>(
      "[data-markdown-details-summary]",
    );
    const initialCodeCopyButton = container.querySelector("button[aria-label='Copy code']");
    const initialFavicon = container.querySelector(
      ".chat-markdown-link-favicon img, .chat-markdown-link-favicon svg",
    );

    expect(initialTable).not.toBeNull();
    expect(initialDetails).not.toBeNull();
    expect(initialDetailsTrigger).not.toBeNull();
    expect(initialDetails?.getAttribute("data-markdown-details-open")).toBe("true");
    expect(initialCodeCopyButton).not.toBeNull();
    expect(initialFavicon).not.toBeNull();

    // User toggles the details block closed during streaming; state must survive token appends.
    await act(async () => {
      initialDetailsTrigger!.click();
    });
    expect(initialDetails?.getAttribute("data-markdown-details-open")).toBe("false");

    // Stream additional paragraphs and flip isStreaming -> false.
    await renderMarkdown(`${baseMarkdown}\n\nStreamed token chunk 1.`, true);
    await renderMarkdown(`${baseMarkdown}\n\nStreamed token chunk 1. Done.`, false);

    expect(container.querySelector("table")).toBe(initialTable);
    expect(container.querySelector("[data-markdown-details]")).toBe(initialDetails);
    expect(
      container
        .querySelector("[data-markdown-details]")
        ?.getAttribute("data-markdown-details-open"),
    ).toBe("false");
    expect(container.querySelector("button[aria-label='Copy code']")).toBe(initialCodeCopyButton);
    expect(
      container.querySelector(".chat-markdown-link-favicon img, .chat-markdown-link-favicon svg"),
    ).toBe(initialFavicon);
    expect(container.textContent).toContain("Streamed token chunk 1. Done.");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
