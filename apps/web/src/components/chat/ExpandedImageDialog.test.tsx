// @vitest-environment happy-dom
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { act, StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { ExpandedImageDialog } from "./ExpandedImageDialog";

const preview = {
  images: [{ src: "https://example.test/reference.png", name: "reference.png" }],
  index: 0,
};

describe("ExpandedImageDialog", () => {
  it("traverses once while mobile dismissal is pending and uses the latest close callback", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const initial = window.history.state;
    const push = vi.spyOn(window.history, "pushState");
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    const listen = vi.spyOn(window, "addEventListener");
    const dismissRef = { current: null as (() => void) | null };
    const render = (onClose: () => void) =>
      act(async () =>
        root.render(
          <StrictMode>
            <ExpandedImageDialog
              preview={preview}
              fullScreenMobile
              onClose={onClose}
              dismissRef={dismissRef}
            />
          </StrictMode>,
        ),
      );
    const first = vi.fn();
    const latest = vi.fn();
    try {
      await render(first);
      const subscriptions = () =>
        listen.mock.calls.filter(([name]) => String(name) === "popstate").length;
      const mounted = subscriptions();
      host.querySelector<HTMLButtonElement>('[aria-label="Back from image preview"]')!.click();
      dismissRef.current!();
      expect(back).toHaveBeenCalledTimes(1);
      window.history.replaceState(initial, "");
      await render(latest);
      expect(push).toHaveBeenCalledTimes(1);
      expect(subscriptions()).toBe(mounted);
      expect(first).not.toHaveBeenCalled();
      window.dispatchEvent(new PopStateEvent("popstate"));
      expect(latest).toHaveBeenCalledOnce();
      await act(async () => root.render(null));
      expect(dismissRef.current).toBeNull();
      await render(first);
      await act(async () => root.render(null));
      window.dispatchEvent(new PopStateEvent("popstate"));
      expect(first).not.toHaveBeenCalled();
      expect(back).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      window.history.replaceState(initial, "");
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("closes an empty phone gallery without adding or traversing a history entry", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(document.createElement("div"));
    const push = vi.spyOn(window.history, "pushState");
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    const onClose = vi.fn();
    try {
      await act(async () =>
        root.render(
          <StrictMode>
            <ExpandedImageDialog
              preview={{ images: [], index: 0 }}
              fullScreenMobile
              onClose={onClose}
            />
          </StrictMode>,
        ),
      );
      expect(onClose).toHaveBeenCalled();
      expect(push).not.toHaveBeenCalled();
      expect(back).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("releases a mobile viewer if the browser ignores the back request", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const initial = window.history.state;
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    const onClose = vi.fn();
    try {
      await act(async () =>
        root.render(<ExpandedImageDialog preview={preview} fullScreenMobile onClose={onClose} />),
      );
      host.querySelector<HTMLButtonElement>('[aria-label="Back from image preview"]')!.click();
      expect(onClose).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500);
      });
      expect(onClose).toHaveBeenCalledOnce();
      expect(back).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      window.history.replaceState(initial, "");
      vi.restoreAllMocks();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("offers annotation in both layouts when the gallery belongs to a chat draft", () => {
    for (const fullScreenMobile of [false, true]) {
      const html = renderToStaticMarkup(
        <ExpandedImageDialog
          preview={preview}
          fullScreenMobile={fullScreenMobile}
          onClose={() => {}}
          onApplyMarkup={() => {}}
        />,
      );
      expect(html).toContain('aria-label="Annotate image"');
    }
  });
  it("uses a safe-area full-screen viewer with exactly one dismissal control", () => {
    const html = renderToStaticMarkup(
      <ExpandedImageDialog preview={preview} onClose={() => {}} fullScreenMobile />,
    );

    expect(html).toContain("data-mobile-fullscreen-image-viewer");
    expect(html).toContain("h-[100dvh]");
    expect(html).toContain("pt-safe");
    expect(html).toContain("pb-safe");
    expect(html).toContain('aria-label="Back from image preview"');
    // Reported 2026-09-18: the header carried a back arrow AND an X, both
    // wired to the same dismiss.
    expect(html).not.toContain('aria-label="Close image preview"');
    expect(html).toContain('role="dialog"');
    // The page is pinned at its initial scale, so the viewer owns pinch zoom.
    expect(html).toContain('data-zoomable-image="fit"');
    expect(html).toContain("touch-none");
    // Full-screen mobile caps the screen copy at 1024px (~4 MB vs 16 MB for 2048px)
    // to prevent iOS WebKit Jetsam across repeated lightbox opens.
    expect(html).toContain("thumbnail=1024");
    expect(html).not.toContain("thumbnail=2048");
    // Darkroom overlay forces `.dark` and white/full-opacity SVG icons in light mode.
    expect(html).toContain("dark fixed inset-0");
    expect(html).toContain("text-current opacity-100");
    // Scoped `.dark` overlays inside Light Mode depend on top-level `.dark`
    // semantic token overrides rather than `:root { @variant dark { ... } }`.
    const cssPath = [
      NodePath.resolve(process.cwd(), "apps/web/src/index.css"),
      NodePath.resolve(process.cwd(), "src/index.css"),
    ].find((candidate) => NodeFS.existsSync(candidate));
    expect(cssPath).toBeDefined();
    const indexCss = NodeFS.readFileSync(cssPath!, "utf8");
    expect(indexCss).not.toContain("@variant dark {");
    expect(indexCss).toContain(".dark {\n  color-scheme: dark;");
  });

  it("retains the bounded desktop dialog presentation and centers small images above long captions", () => {
    const html = renderToStaticMarkup(
      <ExpandedImageDialog
        preview={{
          images: [
            {
              src: "https://example.test/icon.png",
              name: "very-long-generated-attachment-identifier-name-that-is-wider-than-a-small-image.png",
            },
          ],
          index: 0,
        }}
        onClose={() => {}}
      />,
    );

    expect(html).not.toContain("data-mobile-fullscreen-image-viewer");
    expect(html).toContain("max-h-[92vh]");
    expect(html).toContain("max-w-[92vw]");
    // Outer column centers the image frame above the caption so a long filename
    // never stretches the image container wider than a small image, and the
    // zoomable surface itself centers its image.
    expect(html).toContain("flex-col items-center");
    expect(html).toContain("flex items-center justify-center overflow-hidden rounded-lg");
  });

  it("places desktop gallery arrows at the left and right edges of the image stage", () => {
    const html = renderToStaticMarkup(
      <ExpandedImageDialog
        preview={{
          images: [
            { src: "https://example.test/one.png", name: "one.png" },
            { src: "https://example.test/two.png", name: "two.png" },
          ],
          index: 0,
        }}
        onClose={() => {}}
      />,
    );

    const stageIndex = html.indexOf("data-desktop-image-stage");
    const prevIndex = html.indexOf('aria-label="Previous image"');
    const imageIndex = html.indexOf('data-zoomable-image="fit"');
    const nextIndex = html.indexOf('aria-label="Next image"');
    expect(stageIndex).toBeGreaterThan(-1);
    expect(prevIndex).toBeGreaterThan(stageIndex);
    expect(imageIndex).toBeGreaterThan(prevIndex);
    expect(nextIndex).toBeGreaterThan(imageIndex);
    expect(html).not.toContain("sm:left-6");
    expect(html).not.toContain("sm:right-6");
    expect(html).toContain("text-white/80");
    expect(html).not.toContain("text-muted-foreground/80");
  });

  it("preserves original trigger focus across markup entry/exit and handles capture-phase Escape under StrictMode", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    document.body.append(appRoot);
    const root = createRoot(appRoot);
    const outerEscapeSpy = vi.fn();
    document.addEventListener("keydown", outerEscapeSpy);

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("role") === "dialog") {
          return {
            width: 1280,
            height: 800,
            top: 0,
            left: 0,
            bottom: 800,
            right: 1280,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          };
        }
        return {
          width: 0,
          height: 0,
          top: 0,
          left: 0,
          bottom: 0,
          right: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      });

    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <section data-testid="chat-region">
            <button type="button" data-testid="thumb-trigger" onClick={() => setOpen(true)}>
              Open image
            </button>
          </section>
          {open ? (
            <ExpandedImageDialog
              preview={preview}
              onClose={() => setOpen(false)}
              onApplyMarkup={() => {}}
            />
          ) : null}
        </div>
      );
    }

    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <Harness />
          </StrictMode>,
        );
      });
      const trigger = appRoot.querySelector<HTMLButtonElement>('[data-testid="thumb-trigger"]')!;
      const chatRegion = appRoot.querySelector<HTMLElement>('[data-testid="chat-region"]')!;
      trigger.focus();

      await act(async () => trigger.click());
      expect(chatRegion.inert).toBe(true);

      // Enter markup sub-mode (`ChatImageMarkup`).
      const annotateBtn = appRoot.querySelector<HTMLButtonElement>(
        'button[aria-label="Annotate image"]',
      )!;
      expect(annotateBtn).not.toBeNull();
      // Light-mode contrast regression: darkroom overlay root forces `.dark` and
      // ghost icon buttons explicitly opt out of `text-muted-foreground` / `opacity-80`.
      const viewerDialog = appRoot.querySelector<HTMLElement>(
        '[aria-label="Expanded image preview"]',
      )!;
      expect(viewerDialog.className).toContain("dark");
      for (const btn of Array.from(viewerDialog.querySelectorAll<HTMLButtonElement>("button"))) {
        const svg = btn.querySelector("svg");
        if (svg) {
          expect(btn.className).toContain("text-white");
          expect(svg.getAttribute("class") ?? "").toContain("text-current");
          expect(svg.getAttribute("class") ?? "").toContain("opacity-100");
        }
      }

      await act(async () => annotateBtn.click());
      const markupDialog = appRoot.querySelector<HTMLElement>('[aria-label="Annotate image"]')!;
      expect(markupDialog).not.toBeNull();
      expect(markupDialog.className).toContain("dark");
      expect(appRoot.querySelector('button[aria-label="Confirm markup"]')).not.toBeNull();
      for (const btn of Array.from(
        markupDialog.querySelectorAll<HTMLButtonElement>(
          '[aria-label="Image markup tools"] button',
        ),
      )) {
        expect(btn.className).toContain("text-white");
        const svg = btn.querySelector("svg")!;
        expect(svg.getAttribute("class") ?? "").toContain("text-current");
        expect(svg.getAttribute("class") ?? "").toContain("opacity-100");
      }

      // First capture-phase Escape exits markup back to ExpandedImageDialog without bubbling.
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(appRoot.querySelector('[aria-label="Expanded image preview"]')).not.toBeNull();
      expect(outerEscapeSpy).not.toHaveBeenCalled();

      // Second capture-phase Escape closes ExpandedImageDialog and restores the original trigger.
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(appRoot.querySelector('[role="dialog"]')).toBeNull();
      expect(chatRegion.inert).toBe(false);
      expect(outerEscapeSpy).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(trigger);
    } finally {
      document.removeEventListener("keydown", outerEscapeSpy);
      rectSpy.mockRestore();
      await act(async () => root.unmount());
      appRoot.remove();
      vi.unstubAllGlobals();
    }
  });

  it("preserves img src under StrictMode, avoids duplicate preload keys on 2-image galleries, and focuses the visible close button", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    document.body.append(appRoot);
    const root = createRoot(appRoot);

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("role") === "dialog") {
          return {
            width: 1280,
            height: 800,
            top: 0,
            left: 0,
            bottom: 800,
            right: 1280,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          };
        }
        return {
          width: 0,
          height: 0,
          top: 0,
          left: 0,
          bottom: 0,
          right: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      });

    const twoImagePreview = {
      images: [
        { src: "https://example.test/one.png", name: "one.png" },
        { src: "https://example.test/two.png", name: "two.png" },
      ],
      index: 0,
    };

    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <ExpandedImageDialog preview={twoImagePreview} onClose={() => {}} />
          </StrictMode>,
        );
      });

      // Zero React duplicate-key errors for a 2-image gallery.
      expect(consoleErrorSpy).not.toHaveBeenCalled();

      // Main zoomable image retains its `src` after StrictMode double-effect cleanup.
      const mainImg = appRoot.querySelector<HTMLImageElement>("[data-zoomable-image] img")!;
      expect(mainImg).not.toBeNull();
      expect(mainImg.getAttribute("src")).toContain("https://example.test/one.png");

      // Exactly 1 hidden neighbour preload image, also retaining its `src`.
      const preloadImgs = Array.from(appRoot.querySelectorAll<HTMLImageElement>("img.hidden"));
      expect(preloadImgs).toHaveLength(1);
      expect(preloadImgs[0]?.getAttribute("src")).toContain("https://example.test/two.png");

      // Exactly 1 "Close image preview" button (backdrop is non-focusable div) and it gets initial focus.
      const closeButtons = Array.from(
        appRoot.querySelectorAll<HTMLButtonElement>('button[aria-label="Close image preview"]'),
      );
      expect(closeButtons).toHaveLength(1);
      expect(document.activeElement).toBe(closeButtons[0]);

      // True unmount clears `src` to release GPU surfaces on iOS WebKit.
      await act(async () => root.unmount());
      expect(mainImg.getAttribute("src")).toBeNull();
      expect(preloadImgs[0]?.getAttribute("src")).toBeNull();
    } finally {
      consoleErrorSpy.mockRestore();
      rectSpy.mockRestore();
      appRoot.remove();
      vi.unstubAllGlobals();
    }
  });
});
