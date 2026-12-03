// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

import { NotificationPreview } from "./NotificationPreview";

it("formats Markdown while keeping the notification preview read-only", () => {
  const markup = renderToStaticMarkup(
    <NotificationPreview
      text={[
        "### Status",
        "**Ready** for review. Run `pnpm test`.",
        "See [the report](https://example.test/report).",
        "Contact test&#64;example.test.",
        "![Diagram](https://example.test/diagram.png)",
        '<iframe src="https://example.test/embed"></iframe>',
      ].join("\n\n")}
    />,
  );

  expect(markup).toContain("<h3>Status</h3>");
  expect(markup).toContain("<strong>Ready</strong>");
  expect(markup).toContain("<code>pnpm test</code>");
  expect(markup).toContain("the report</span>");
  expect(markup).toContain("[email hidden]");
  expect(markup).not.toMatch(/<a\b|<img\b|<iframe\b|example\.test/);
});

it("fades clipped text and clears the fade if the preview fits again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let resize: (() => void) | undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<NotificationPreview text="A notification." />));
    const preview = host.querySelector('[data-slot="notification-preview"]');
    expect(preview?.classList.contains("max-h-12")).toBe(true);
    expect(preview?.hasAttribute("data-clipped")).toBe(false);

    Object.defineProperties(preview!, {
      scrollHeight: { value: 64 },
      clientHeight: { value: 48, configurable: true },
    });
    await act(async () => resize?.());
    expect(preview?.getAttribute("data-clipped")).toBe("true");

    Object.defineProperty(preview!, "clientHeight", { value: 64 });
    await act(async () => resize?.());
    expect(preview?.hasAttribute("data-clipped")).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
