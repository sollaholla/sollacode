import { act } from "react";
import { createRoot } from "react-dom/client";
import { page } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";
import { phoneInset, simulateBottomSafeArea } from "../../../test/browserGeometry";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "./alert-dialog";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "./dialog";

const primitives = [
  {
    name: "dialog",
    Root: Dialog,
    Popup: DialogContent,
    Title: DialogTitle,
    Description: DialogDescription,
    Footer: DialogFooter,
    Close: DialogClose,
  },
  {
    name: "alert-dialog",
    Root: AlertDialog,
    Popup: AlertDialogContent,
    Title: AlertDialogTitle,
    Description: AlertDialogDescription,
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
