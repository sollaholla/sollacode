import { act } from "react";
import { createRoot } from "react-dom/client";
import { page } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";
import {
  expectSeparateTargets,
  phoneInset,
  simulateBottomSafeArea,
} from "../../../test/browserGeometry";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./alert-dialog";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./dialog";

import {
  Sheet,
  SheetContent,
  SheetTitle,
  SheetHeader,
  SheetDescription,
  SheetFooter,
} from "./sheet";
import { Button } from "./button";

const primitives = [
  {
    name: "dialog",
    Root: Dialog,
    Popup: DialogContent,
    Title: DialogTitle,
    Description: DialogDescription,
    Header: DialogHeader,
    Footer: DialogFooter,
    Close: DialogClose,
  },
  {
    name: "alert-dialog",
    Root: AlertDialog,
    Popup: AlertDialogContent,
    Title: AlertDialogTitle,
    Description: AlertDialogDescription,
    Header: AlertDialogHeader,
    Footer: AlertDialogFooter,
    Close: AlertDialogClose,
  },
] as const;

it.each(primitives)(
  "browser geometry respects the screen edge and keyboard in $name",
  async ({ name, Root, Popup, Title, Description, Footer, Close }) => {
    await page.viewport(430, 932);
    const restore = await simulateBottomSafeArea();
    const visualViewport = window.visualViewport;
    if (!visualViewport) throw new Error("VisualViewport is required for this browser test");
    const height = vi.spyOn(visualViewport, "height", "get");
    const offsetTop = vi.spyOn(visualViewport, "offsetTop", "get");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <Root open>
            <Popup>
              <Title>Preview changes</Title>
              <Description>Review the changes before continuing.</Description>
              <div className="min-h-0 flex-1 overflow-y-auto" data-testid="tall-dialog-content">
                <div className="h-[1400px]" />
              </div>
              <Footer>
                <Close>Cancel</Close>
              </Footer>
            </Popup>
          </Root>,
        ),
      );
      const viewport = document.querySelector<HTMLElement>(`[data-slot="${name}-viewport"]`);
      const popup = document.querySelector<HTMLElement>(`[data-slot="${name}-popup"]`);
      const footer = popup?.querySelector<HTMLElement>(`[data-slot="${name}-footer"]`);
      const scroller = popup?.querySelector<HTMLElement>('[data-testid="tall-dialog-content"]');
      if (!viewport || !popup || !footer || !scroller) throw new Error("Missing dialog fixture");
      const footerBottom = () => footer.getBoundingClientRect().bottom;
      const setVisualViewport = async (top: number, heightPx: number) => {
        height.mockReturnValue(heightPx);
        offsetTop.mockReturnValue(top);
        await act(async () => {
          visualViewport.dispatchEvent(new Event("resize"));
          await new Promise(requestAnimationFrame);
        });
      };

      expect(footerBottom()).toBeCloseTo(innerHeight - phoneInset, 0);
      expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);

      // Panning alone leaves the bottom of the visible viewport at the screen edge.
      await setVisualViewport(28, innerHeight - 28);
      expect(footerBottom()).toBeCloseTo(innerHeight - phoneInset, 0);

      // A viewport that ends partway into the safe area only needs the overlapping inset.
      await setVisualViewport(28, innerHeight - 38);
      expect(getComputedStyle(popup).paddingBottom).toBe(`${phoneInset - 10}px`);
      expect(footerBottom()).toBeCloseTo(innerHeight - phoneInset, 0);

      // With the keyboard present, the footer reaches the lifted viewport edge.
      await setVisualViewport(60, 440);
      expect(viewport.getBoundingClientRect().bottom).toBeCloseTo(500, 0);
      expect(footerBottom()).toBeCloseTo(500, 0);
      expect(getComputedStyle(popup).paddingBottom).toBe("0px");

      await page.viewport(699, 932);
      expect(footerBottom()).toBeCloseTo(500 - 16 - 1, 0);
      expect(getComputedStyle(viewport).paddingBottom).toBe("16px");

      // The centered layout still needs safe clearance when it occupies the full height.
      await setVisualViewport(0, innerHeight);
      expect(getComputedStyle(viewport).paddingBottom).toBe(`${16 + phoneInset}px`);
      expect(footerBottom()).toBeCloseTo(innerHeight - 16 - phoneInset - 1, 0);

      await page.viewport(1000, 932);
      expect(getComputedStyle(viewport).paddingBottom).toBe("16px");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      height.mockRestore();
      offsetTop.mockRestore();
      vi.unstubAllGlobals();
      restore();
    }
  },
);

it.each([
  ...primitives,
  {
    name: "sheet",
    Root: Sheet,
    Popup: SheetContent,
    Title: SheetTitle,
    Header: SheetHeader,
    Description: SheetDescription,
    Footer: SheetFooter,
  },
] as const)(
  "keeps long $name text and close/action hit targets separate",
  async ({ name, Root, Popup, Title, Header, Description, Footer }) => {
    await import("../../index.css");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () =>
        root.render(
          <Root open>
            <Popup>
              <Header>
                <Title>{"Workspace".repeat(9)}</Title>
                <Description>Review the selected changes before continuing.</Description>
              </Header>
              <Footer>
                <Button>Keep editing this workspace</Button>
                <Button>Confirm and apply changes to every selected project</Button>
              </Footer>
            </Popup>
          </Root>,
        ),
      );
      const popup = document.querySelector<HTMLElement>(`[data-slot="${name}-popup"]`)!;
      for (const width of [320, 375, 639, 640, 641, 767, 768, 769, 840, 1440]) {
        await act(async () => {
          await page.viewport(width, 800);
          await new Promise(requestAnimationFrame);
          await Promise.all(popup.getAnimations().map((animation) => animation.finished));
        });
        const buttons = [...popup.querySelectorAll("button")];
        expect(buttons).toHaveLength(name === "alert-dialog" ? 2 : 3);
        expect(popup.scrollWidth).toBeLessThanOrEqual(popup.clientWidth + 1);
        const title = popup.querySelector(`[data-slot="${name}-title"]`)!;
        expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth + 1);
        for (const button of buttons) {
          expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth + 1);
          expect(button.scrollHeight).toBeLessThanOrEqual(button.clientHeight + 1);
        }
        expectSeparateTargets([title, ...buttons]);
      }
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);

// Insets in DIP measured with the Electron smoke test. Keep the same portal
// mounted across transitions so a stale position after restore fails here.
it.each([
  { platform: "win32", side: 8, caption: 31 },
  { platform: "darwin", side: 0, caption: 32 },
])(
  "keeps the sheet close target inside the $platform client through restore",
  async ({ platform, side, caption }) => {
    await import("../../index.css");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () =>
        root.render(
          <Sheet open>
            <SheetContent>
              <SheetHeader>
                <SheetTitle>{"Workspace".repeat(9)}</SheetTitle>
                <SheetDescription>Close the sheet</SheetDescription>
              </SheetHeader>
            </SheetContent>
          </Sheet>,
        ),
      );
      const popup = document.querySelector<HTMLElement>('[data-slot="sheet-popup"]')!;
      const close = popup.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
      for (const [state, width, height, zoom] of [
        ["minimum", 840, 620, 1],
        ["resized", 940, 650, 1.25],
        ["maximized", 1040, 736, 1.5],
        ["maximized", 1920, 992, 2],
        ["fullscreen", 1920, 1080, 2],
        ["restored", 940, 650, 1],
        ["minimum", 840, 620, 1],
      ] as const) {
        const top = state === "fullscreen" ? 0 : caption;
        const border = state === "fullscreen" ? 0 : side;
        await act(async () => {
          await page.viewport(
            Math.floor((width - 2 * border) / zoom),
            Math.floor((height - top - border) / zoom),
          );
          await new Promise(requestAnimationFrame);
          await Promise.all(popup.getAnimations().map((animation) => animation.finished));
        });
        expectSeparateTargets([popup.querySelector('[data-slot="sheet-title"]')!, close]);
        const rect = close.getBoundingClientRect();
        expect(rect.width).toBeGreaterThan(0);
        const x = border + (rect.left + rect.width / 2) * zoom;
        const y = top + (rect.top + rect.height / 2) * zoom;
        const native =
          platform === "win32" ? new DOMRect(width - 138, 0, 138, top) : new DOMRect(0, 0, 90, top);
        const intersects = (a: DOMRect, b: DOMRect) =>
          a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        for (const minimum of [0, 36]) {
          const w = Math.max(minimum, rect.width) * zoom;
          const h = Math.max(minimum, rect.height) * zoom;
          const target = new DOMRect(x - w / 2, y - h / 2, w, h);
          expect(target.top, state).toBeGreaterThanOrEqual(top);
          expect(target.right, state).toBeLessThanOrEqual(width - border);
          expect(intersects(target, native), state).toBe(false);
          if (platform === "win32" && state === "minimum") {
            // Negative control: the hidden title bar extended the viewport to
            // the frame edge. This same X then occupied the system close button.
            const legacy = new DOMRect(target.x + border, target.y - top, w, h);
            expect(intersects(legacy, new DOMRect(width - 46, 0, 46, 40))).toBe(true);
          }
        }
      }
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);
