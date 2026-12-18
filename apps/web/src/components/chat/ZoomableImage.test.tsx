// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { markDisplayedImage } from "~/assets/assetUrls";
import { ZoomableImage } from "./ZoomableImage";

let container: HTMLDivElement;
let root: Root;

function sized(element: Element, width: number, height: number) {
  for (const [key, value] of Object.entries({
    offsetWidth: width,
    offsetHeight: height,
    clientWidth: width,
    clientHeight: height,
  })) {
    Object.defineProperty(element, key, { configurable: true, value });
  }
}

function pointer(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup",
  pointerId: number,
  clientX: number,
  clientY: number,
  pointerType: "touch" | "mouse" = "touch",
) {
  target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, pointerId, pointerType, clientX, clientY, button: 0 }),
  );
}

/** The browser finishing a picture of this size in the viewer's image. */
async function drawn(image: HTMLImageElement, width: number, height: number) {
  Object.defineProperty(image, "naturalWidth", { configurable: true, value: width });
  Object.defineProperty(image, "naturalHeight", { configurable: true, value: height });
  await act(async () => {
    image.dispatchEvent(new Event("load"));
  });
}

async function renderImage() {
  await act(async () => root.render(<ZoomableImage src="shot.png" alt="Screenshot" />));
  const surface = container.querySelector("[data-zoomable-image]")!;
  const image = container.querySelector("img")!;
  // A landscape screenshot fitted to a phone-sized viewer.
  sized(surface, 400, 700);
  sized(image, 400, 225);
  return { surface, image };
}

describe("ZoomableImage", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // happy-dom has no pointer capture; the component only needs the call to exist.
    HTMLElement.prototype.setPointerCapture ??= () => {};
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("sizes the image from its shape, so every copy shows at one fitted size", async () => {
    const { image } = await renderImage();
    // Before anything loads the box is square, never a few pixels wide.
    expect(image.style.getPropertyValue("--image-aspect")).toBe("1");
    expect(image.style.aspectRatio).not.toBe("");
    await drawn(image, 640, 360);
    expect(image.style.getPropertyValue("--image-aspect")).toBe(String(640 / 360));
    // A bigger copy of the same picture does not change the fitted size.
    await drawn(image, 7680, 4320);
    expect(image.style.getPropertyValue("--image-aspect")).toBe(String(640 / 360));
  });

  it("claims touches so the page cannot zoom or scroll instead", async () => {
    const { surface } = await renderImage();
    expect(surface.className).toContain("touch-none");
    expect(surface.getAttribute("data-zoomable-image")).toBe("fit");
  });

  it("pinches in with two fingers and pans with one once zoomed", async () => {
    const { surface, image } = await renderImage();
    await act(async () => {
      pointer(surface, "pointerdown", 1, -50, 0);
      pointer(surface, "pointerdown", 2, 50, 0);
      pointer(surface, "pointermove", 2, 150, 0);
    });
    // The fingers spread from 100 to 200 px apart: twice the size.
    expect(image.style.transform).toContain("scale(2)");
    expect(surface.getAttribute("data-zoomable-image")).toBe("zoomed");

    await act(async () => {
      pointer(surface, "pointerup", 2, 150, 0);
      pointer(surface, "pointermove", 1, -20, 0);
    });
    // The remaining finger drags the zoomed image 30 px to the right.
    expect(image.style.transform).toBe("translate3d(80px, 0px, 0) scale(2)");
    await act(async () => pointer(surface, "pointerup", 1, -20, 0));
  });

  it("ignores a one-finger drag on an unzoomed image", async () => {
    const { surface, image } = await renderImage();
    await act(async () => {
      pointer(surface, "pointerdown", 1, 0, 0);
      pointer(surface, "pointermove", 1, 120, 40);
      pointer(surface, "pointerup", 1, 120, 40);
    });
    expect(image.style.transform).toBe("");
  });

  it("double tap zooms in and a second double tap fits it again", async () => {
    const { surface, image } = await renderImage();
    const tap = () => {
      pointer(surface, "pointerdown", 1, 40, 0);
      pointer(surface, "pointerup", 1, 40, 0);
    };
    await act(async () => {
      tap();
      tap();
    });
    expect(image.style.transform).toContain("scale(2.5)");
    await act(async () => {
      tap();
      tap();
    });
    expect(image.style.transform).toBe("");
    expect(surface.getAttribute("data-zoomable-image")).toBe("fit");
  });

  it("zooms on a single mouse click, and a double click zooms only once", async () => {
    const { surface, image } = await renderImage();
    const click = (x = 40) => {
      pointer(surface, "pointerdown", 1, x, 0, "mouse");
      pointer(surface, "pointerup", 1, x, 0, "mouse");
    };
    await act(async () => click());
    expect(image.style.transform).toContain("scale(2.5)");
    await act(async () => click(200));
    expect(image.style.transform).toBe("");

    // A habitual double click: the first click zooms, the second is swallowed.
    await act(async () => {
      click(300);
      click(300);
    });
    expect(surface.getAttribute("data-zoomable-image")).toBe("zoomed");

    // Dragging a zoomed image is a pan, not a click.
    await act(async () => {
      pointer(surface, "pointerdown", 1, 0, 0, "mouse");
      pointer(surface, "pointermove", 1, 60, 0, "mouse");
      pointer(surface, "pointerup", 1, 60, 0, "mouse");
    });
    expect(surface.getAttribute("data-zoomable-image")).toBe("zoomed");
  });

  describe("a screen copy before the original", () => {
    /** Stands in for the browser's image loading: each loads when told. */
    function fakeImages() {
      const loading: Array<FakeImage> = [];
      class FakeImage {
        readonly listeners = new Map<string, () => void>();
        src = "";
        addEventListener(type: string, listener: () => void) {
          this.listeners.set(type, listener);
          if (type === "load") loading.push(this);
        }
      }
      vi.stubGlobal("Image", FakeImage);
      return {
        load: (src: string) =>
          act(async () => {
            for (const entry of loading) if (entry.src === src) entry.listeners.get("load")?.();
          }),
        fail: (src: string) =>
          act(async () => {
            for (const entry of loading) if (entry.src === src) entry.listeners.get("error")?.();
          }),
        requested: () => loading.map((entry) => entry.src),
      };
    }

    it("shows a copy already drawn, then the screen copy, and the original only when asked", async () => {
      const images = fakeImages();
      markDisplayedImage("shot.png?thumbnail=640");
      await act(async () =>
        root.render(
          <ZoomableImage
            src="shot.png?thumbnail=2048"
            originalSrc="shot.png"
            placeholderSrcs={["shot.png?thumbnail=1024", "shot.png?thumbnail=640"]}
            alt="Screenshot"
          />,
        ),
      );
      const image = () => container.querySelector("img")!;
      expect(image().getAttribute("src")).toBe("shot.png?thumbnail=640");
      // Never stretch a cached placeholder to 100vw x 100vh: small images
      // would flash full-screen and then snap down to their real dimensions.
      expect(image().style.width).toBe("");
      expect(image().style.height).toBe("");
      expect(images.requested()).not.toContain("shot.png");
      await images.load("shot.png?thumbnail=2048");
      expect(image().getAttribute("src")).toBe("shot.png?thumbnail=2048");
      expect(images.requested()).not.toContain("shot.png");
      // Offered once the copy shows it was made smaller than the picture.
      expect(container.textContent).not.toContain("View original");
      await drawn(image(), 2048, 1536);

      const button = [...container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "View original",
      )!;
      await act(async () => button.click());
      expect(images.requested()).toContain("shot.png");
      // The copy stays until the original has arrived.
      expect(image().getAttribute("src")).toBe("shot.png?thumbnail=2048");
      await images.load("shot.png");
      expect(image().getAttribute("src")).toBe("shot.png");
      expect(container.textContent).not.toContain("View original");
    });

    it("says so when the original cannot be loaded, instead of loading forever", async () => {
      const images = fakeImages();
      await act(async () =>
        root.render(
          <ZoomableImage src="shot.png?thumbnail=2048" originalSrc="shot.png" alt="Screenshot" />,
        ),
      );
      await drawn(container.querySelector("img")!, 2048, 1152);
      const button = () => container.querySelector("button")!;
      await act(async () => button().click());
      expect(button().textContent).toBe("Loading original…");
      await images.fail("shot.png");
      expect(button().textContent).toBe("Original unavailable");
      expect(container.querySelector("img")!.getAttribute("src")).toBe("shot.png?thumbnail=2048");
    });

    it("offers no original when the copy already has every pixel of it", async () => {
      fakeImages();
      await act(async () =>
        root.render(
          <ZoomableImage src="icon.png?thumbnail=2048" originalSrc="icon.png" alt="Icon" />,
        ),
      );
      // A picture smaller than the copy's size comes back as it is.
      await drawn(container.querySelector("img")!, 640, 480);
      expect(container.textContent).not.toContain("View original");
    });

    it("supports compact 1024px mobile screen copies and releases src on unmount", async () => {
      fakeImages();
      await act(async () =>
        root.render(
          <ZoomableImage
            src="mobile.png?thumbnail=1024"
            screenCopyLongestSide={1024}
            originalSrc="mobile.png"
            alt="Mobile screenshot"
          />,
        ),
      );
      const image = container.querySelector("img")!;
      await drawn(image, 1024, 768);
      expect(container.textContent).toContain("View original");
      await act(async () => root.render(null));
      expect(image.getAttribute("src")).toBeNull();
    });

    it("shows the original straight away when the page already drew it", async () => {
      fakeImages();
      markDisplayedImage("full.png");
      await act(async () =>
        root.render(
          <ZoomableImage
            src="full.png?thumbnail=2048"
            originalSrc="full.png"
            placeholderSrcs={["full.png?thumbnail=640"]}
            alt="Full"
          />,
        ),
      );
      expect(container.querySelector("img")!.getAttribute("src")).toBe("full.png");
      expect(container.textContent).not.toContain("View original");
    });

    it("fetches the original once a zoom goes past the copy's pixels", async () => {
      const images = fakeImages();
      vi.stubGlobal("devicePixelRatio", 3);
      await act(async () =>
        root.render(
          <ZoomableImage src="sheet.png?thumbnail=2048" originalSrc="sheet.png" alt="Sheet" />,
        ),
      );
      const surface = container.querySelector("[data-zoomable-image]")!;
      const image = container.querySelector("img")!;
      sized(surface, 400, 700);
      sized(image, 400, 225);
      Object.defineProperty(image, "naturalWidth", { configurable: true, value: 2048 });
      Object.defineProperty(image, "naturalHeight", { configurable: true, value: 1152 });
      expect(images.requested()).not.toContain("sheet.png");
      const tap = () => {
        pointer(surface, "pointerdown", 1, 40, 0);
        pointer(surface, "pointerup", 1, 40, 0);
      };
      await act(async () => {
        tap();
        tap();
      });
      // 400 points at 2.5x on a 3x screen is 3000 pixels, past the copy's 2048.
      expect(images.requested()).toContain("sheet.png");
    });

    it("offers no original when the image is its own original", async () => {
      fakeImages();
      await renderImage();
      expect(container.querySelector("button")).toBeNull();
    });
  });
});
