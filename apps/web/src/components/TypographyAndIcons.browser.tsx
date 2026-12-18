import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/jetbrains-mono/index.css";
import "../index.css";

import {
  CheckCircle2,
  FolderGit2,
  KanbanSquare,
  MessageSquare,
  Plus,
  Send,
  Settings,
  TerminalSquare,
} from "lucide-react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { TerminalSessionIcon } from "./chat/TerminalSessionIcon";

describe("Typography and icon system", () => {
  it("applies Inter Variable, JetBrains Mono Variable, tabular-nums, and uniform Lucide stroke weights across themes and viewports", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderShowcase = async (dark: boolean) => {
      document.documentElement.classList.toggle("dark", dark);
      await act(async () => {
        root.render(
          <div className="min-h-screen bg-background p-4 text-foreground">
            <div className="mx-auto grid max-w-6xl gap-4 md:grid-cols-[240px_1fr]">
              <aside className="rounded-lg border border-border bg-card p-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Sidebar
                  </span>
                  <button
                    type="button"
                    data-testid="compact-icon-btn"
                    className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
                  >
                    <Plus className="size-3.5" data-testid="icon-compact" />
                  </button>
                </div>
                <div className="space-y-1 text-sm">
                  <div className="flex items-center gap-2 rounded-md bg-accent/60 px-2 py-1.5 font-medium">
                    <MessageSquare className="size-4" data-testid="icon-standard" />
                    <span className="truncate">Active Chat Thread</span>
                  </div>
                  <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground">
                    <KanbanSquare className="size-4" />
                    <span>Vibe Board</span>
                    <span className="ml-auto font-mono text-xs" data-testid="mono-counter">
                      12/14
                    </span>
                  </div>
                  <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground">
                    <Settings className="size-4" />
                    <span>Settings</span>
                  </div>
                </div>
              </aside>
              <main className="min-w-0 space-y-4">
                <section className="rounded-lg border border-border bg-card p-4">
                  <div className="flex items-center justify-between gap-2">
                    <h1 className="text-base font-semibold tracking-tight">
                      Chat &amp; Code Typography
                    </h1>
                    <time className="text-xs text-muted-foreground" data-testid="time-el">
                      14:58:02
                    </time>
                  </div>
                  <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
                    Verify crisp sans-serif body legibility, numeric distinction (0O 1Il 8B), and
                    aligned inline iconography across light and dark themes.
                  </p>
                  <pre className="mt-3 overflow-x-auto rounded-md border border-border bg-muted/50 p-3 text-xs leading-5">
                    <code data-testid="code-sample">
                      {"const status = items.filter((n) => n.count === 1080); // 0O 1Il"}
                    </code>
                  </pre>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs">
                      <FolderGit2 className="size-3.5" />
                      <span>main</span>
                    </span>
                    <span className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs">
                      <TerminalSessionIcon working={false} className="size-3.5" />
                      <span>Terminal</span>
                    </span>
                    <span className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs">
                      <CheckCircle2 className="size-3.5" />
                      <span>Vibe Ready</span>
                    </span>
                    <button
                      type="button"
                      className="ml-auto inline-flex h-7 items-center gap-1.5 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground"
                    >
                      <Send className="size-3.5" />
                      <span>Send</span>
                    </button>
                  </div>
                </section>
                <section className="rounded-lg border border-border bg-card p-4">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    <TerminalSquare className="size-4" />
                    <span>Settings &amp; Vibe Summary</span>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-2 text-xs text-muted-foreground">
                    <div className="rounded border border-border p-2">
                      <div className="font-medium text-foreground">Shortcut</div>
                      <kbd className="mt-1 inline-block font-mono">⌘K</kbd>
                    </div>
                    <div className="rounded border border-border p-2">
                      <div className="font-medium text-foreground">Status</div>
                      <div className="mt-1 font-mono">99.98%</div>
                    </div>
                  </div>
                </section>
              </main>
            </div>
          </div>,
        );
      });
    };

    try {
      for (const [label, width, height] of [
        ["desktop", 1440, 900],
        ["mobile", 390, 844],
      ] as const) {
        await page.viewport(width, height);
        for (const dark of [false, true]) {
          await renderShowcase(dark);
          const bodyStyle = getComputedStyle(document.body);
          expect(bodyStyle.fontFamily).toContain("Inter Variable");

          const codeEl = container.querySelector<HTMLElement>('[data-testid="code-sample"]')!;
          const codeStyle = getComputedStyle(codeEl);
          expect(codeStyle.fontFamily).toContain("JetBrains Mono Variable");
          expect(codeStyle.fontVariantNumeric).toContain("tabular-nums");

          const timeEl = container.querySelector<HTMLElement>('[data-testid="time-el"]')!;
          expect(getComputedStyle(timeEl).fontVariantNumeric).toContain("tabular-nums");

          const standardIcon = container.querySelector<SVGElement>(
            '[data-testid="icon-standard"]',
          )!;
          const compactIcon = container.querySelector<SVGElement>('[data-testid="icon-compact"]')!;
          expect(getComputedStyle(standardIcon).strokeWidth).toBe("1.75px");
          expect(getComputedStyle(compactIcon).strokeWidth).toBe("1.85px");

          const compactBtn = container.querySelector<HTMLElement>(
            '[data-testid="compact-icon-btn"]',
          )!;
          expect(compactBtn.getBoundingClientRect().height).toBeLessThanOrEqual(32);

          if (import.meta.env.VITE_CAPTURE_TYPOGRAPHY_SHOTS === "1") {
            await page.screenshot({
              path: `../../../../.solla-cache/typography-${label}-${dark ? "dark" : "light"}.png`,
            });
          }
        }
      }
    } finally {
      document.documentElement.classList.remove("dark");
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
