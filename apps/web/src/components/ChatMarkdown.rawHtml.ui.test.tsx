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

it("blocks insecure, local, private-IP, and Tailscale markdown images while allowing public https and same-origin assets", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const markdown = [
    "![blocked-http](http://images.example.com/a.png)",
    "![blocked-loopback](https://127.0.0.1:8080/b.png)",
    "![blocked-lan](https://192.168.1.5/c.png)",
    "![blocked-cgnat](https://100.64.0.1/d.png)",
    "![blocked-tailnet](https://studio.tailnet.ts.net/e.png)",
    "![blocked-localhost](https://localhost:5733/f.png)",
    "![blocked-file](file:///etc/passwd)",
    "![blocked-creds](https://user:pass@images.example.com/g.png)",
    "![blocked-traversal](/api/assets/../../api/link-preview/image?url=http://1.2.3.4/beacon)",
    "![blocked-encoded-traversal](/api/assets/%2e%2e/%2e%2e/api/link-preview/image?url=http://1.2.3.4/beacon)",
    "![blocked-view-traversal](/api/view/../../api/orchestration/snapshot)",
    "![allowed-https](https://images.example.com/ok.png)",
    "![allowed-asset](/api/assets/tok/ok.png)",
  ].join("\n\n");
  try {
    await act(async () => {
      root.render(<ChatMarkdown text={markdown} cwd={undefined} />);
    });
    const renderedImages = Array.from(container.querySelectorAll("img"));
    expect(renderedImages.map((img) => img.getAttribute("src"))).toEqual([
      "https://images.example.com/ok.png",
      "/api/assets/tok/ok.png",
    ]);
    for (const img of renderedImages) {
      expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
      expect(img.getAttribute("loading")).toBe("lazy");
      expect(img.hasAttribute("node")).toBe(false);
    }
    expect(container.textContent).toContain("blocked-tailnet");
    expect(container.textContent).toContain("blocked-loopback");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
