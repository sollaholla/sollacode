import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import type { ReactNode } from "react";

vi.mock("../ui/dialog", () => ({
  Dialog: ({ children }: { children: ReactNode }) => <div data-testid="dialog">{children}</div>,
  DialogPopup: ({ children }: { children: ReactNode }) => (
    <div data-testid="dialog-popup">{children}</div>
  ),
  DialogHeader: ({ children }: { children: ReactNode }) => (
    <div data-testid="dialog-header">{children}</div>
  ),
  DialogTitle: ({ children }: { children: ReactNode }) => (
    <h2 data-testid="dialog-title">{children}</h2>
  ),
  DialogDescription: ({ children }: { children: ReactNode }) => (
    <p data-testid="dialog-description">{children}</p>
  ),
  DialogPanel: ({ children }: { children: ReactNode }) => (
    <div data-testid="dialog-panel">{children}</div>
  ),
  DialogFooter: ({ children }: { children: ReactNode }) => (
    <div data-testid="dialog-footer">{children}</div>
  ),
}));

vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { text: string }) => <div data-testid="chat-markdown">{text}</div>,
}));

import { ToolOutputViewer } from "./MessagesTimeline";

describe("ToolOutputViewer", () => {
  it("hides duplicate or truncated preview subtitles and renders full markdown subagent output", () => {
    const fullOutput = [
      "## Review Summary",
      "",
      "1. **Check layout spacing:** Verify alignment on narrow screens.",
      "2. **Check contrast:** Ensure muted labels meet AA contrast.",
    ].join("\n");

    const html = renderToStaticMarkup(
      <ToolOutputViewer
        heading="Design Reviewer (self)"
        preview="1. Check layout spacing: Verify alignment on..."
        output={fullOutput}
        renderAsMarkdown
        onClose={() => {}}
      />,
    );

    expect(html).toContain('data-testid="dialog-title">Design Reviewer (self)');
    expect(html).not.toContain('data-testid="dialog-description"');
    expect(html).toContain('data-testid="chat-markdown"');
    expect(html).toContain("Check contrast:");
    expect(html).not.toContain("<pre");
  });

  it("keeps distinct command previews above plain monospace tool output", () => {
    const html = renderToStaticMarkup(
      <ToolOutputViewer
        heading="Ran command"
        preview="pnpm exec vp test run src/example.test.ts"
        output={"PASS src/example.test.ts\n12 passed"}
        renderAsMarkdown={false}
        truncated
        onClose={() => {}}
      />,
    );

    expect(html).toContain(
      'data-testid="dialog-description">pnpm exec vp test run src/example.test.ts',
    );
    expect(html).toContain("<pre");
    expect(html).toContain("PASS src/example.test.ts");
    expect(html).toContain("Showing first 512 KB of output");
  });
});
