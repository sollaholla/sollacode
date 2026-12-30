// @vitest-environment happy-dom
import { act, type ReactNode, useCallback, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId, type AssetResource } from "@t3tools/contracts";
import { workLogThreadImage } from "@t3tools/client-runtime/state/thread-images";
import { collectWorkLogImages } from "@t3tools/client-runtime/state/work-log-images";
import * as lifecycle from "../../browser/webPageLifecycle";
import {
  CollapsedWorkLogImages,
  WorkLogImagesProvider,
  WORK_LOG_TILE_RETRY_DELAYS_MS,
} from "./CollapsedWorkLogImages";
import { ExpandedImageDialog } from "./ExpandedImageDialog";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { expandedImageItem } from "./timelineImageGallery";

const assets = vi.hoisted(() => ({
  paths: new Set<string>(),
  state: null as
    | ((
        resource: AssetResource,
      ) =>
        | { _tag: "Loading" }
        | { _tag: "Failure"; notFound?: boolean }
        | { _tag: "Success"; url: string })
    | null,
}));
vi.mock("../../assets/assetUrls", async () => ({
  displayAssetThumbnailUrl: (await import("@t3tools/client-runtime/state/assets"))
    .assetThumbnailUrl,
  markDisplayedImage: () => {},
  wasImageDisplayed: () => false,
  useAssetUrlState: (_environment: unknown, resource: AssetResource) => {
    const path = resource._tag === "workspace-file" ? resource.path : "attachment";
    assets.paths.add(path);
    if (assets.state) return assets.state(resource);
    return { _tag: "Success", url: `https://host.example/${path}` };
  },
  withAssetRevision: (url: string) => url,
}));

describe("collapsed image index", () => {
  let root: Root;
  let container: HTMLDivElement;
  let width: number;
  let resized: () => void;
  let disconnect: ReturnType<typeof vi.fn>;
  const images = collectWorkLogImages(
    Array.from({ length: 50 }, (_, index) => ({
      id: `${index}`,
      readImagePath: `image-${index}.png`,
    })),
  );
  const openImage = vi.fn();
  const toggleLog = vi.fn();
  const ctx = {
    environmentId: EnvironmentId.make("host"),
    threadId: ThreadId.make("thread"),
    onImageOpen: openImage,
  };

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // happy-dom has no pointer capture; the image only needs the call to exist.
    HTMLElement.prototype.setPointerCapture ??= () => {};
    assets.paths.clear();
    assets.state = null;
    openImage.mockClear();
    toggleLog.mockClear();
    width = 326;
    disconnect = vi.fn();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      width,
      height: 52,
      top: 0,
      left: 0,
      right: width,
      bottom: 52,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }));
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resized = callback;
        }
        observe() {}
        unobserve() {}
        disconnect = disconnect;
      },
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const drawImages = async (scope: ParentNode = document.body) => {
    await act(async () => {
      for (const image of scope.querySelectorAll("img")) {
        image.dispatchEvent(new Event("load"));
      }
    });
  };
  function Timeline({
    children,
    onImageOpen = openImage,
  }: {
    children: ReactNode;
    onImageOpen?: (imageId: string, fallback: ExpandedImagePreview) => void;
  }) {
    const [unavailable, setUnavailable] = useState<ReadonlySet<string>>(() => new Set());
    const onUnavailable = useCallback(
      (id: string) =>
        setUnavailable((previous) => (previous.has(id) ? previous : new Set(previous).add(id))),
      [],
    );
    return (
      <WorkLogImagesProvider
        {...ctx}
        onImageOpen={onImageOpen}
        unavailableImageIds={unavailable}
        onUnavailable={onUnavailable}
      >
        {children}
      </WorkLogImagesProvider>
    );
  }
  const render = async (selected = images) =>
    act(async () =>
      root.render(
        <Timeline>
          <div onClick={toggleLog} onKeyDown={toggleLog}>
            <CollapsedWorkLogImages images={selected} />
          </div>
        </Timeline>,
      ),
    );
  const click = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(
      (element) => element.getAttribute("aria-label") === label || element.textContent === label,
    );
    if (!button) throw new Error(`Missing button: ${label}`);
    await act(async () => button.click());
  };
  function observeLoadButton() {
    const disconnect = vi.fn();
    let notify: (visible: boolean) => void;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
        observe(target: Element) {
          if (target.textContent === "Load more images") {
            notify = (visible) => this.callback([{ isIntersecting: visible }]);
          }
        }
        disconnect = disconnect;
      },
    );
    return { intersect: (visible: boolean) => act(async () => notify(visible)), disconnect };
  }

  it("loads only one bounded row and reflows its count without changing row height", async () => {
    await render();
    expect(container.querySelectorAll("img")).toHaveLength(5);
    expect(assets.paths.size).toBe(5);
    expect(container.textContent).toContain("+45 more");
    const row = container.querySelector('[aria-label="50 images viewed"]');
    expect(row?.classList.contains("h-[52px]")).toBe(true);
    width = 176;
    await act(async () => resized());
    expect(container.querySelectorAll("img")).toHaveLength(2);
    expect(container.textContent).toContain("+48 more");
    expect(row?.classList.contains("h-[52px]")).toBe(true);
  });

  it("opens a thumbnail with the usual image viewer without expanding its log", async () => {
    await render();
    const button = container.querySelector<HTMLButtonElement>(
      '[aria-label="Open image: image-0.png"]',
    )!;
    expect(container.querySelectorAll('button[aria-busy="true"] svg')).toHaveLength(5);
    await drawImages(button);
    expect(container.querySelectorAll('button[aria-busy="true"] svg')).toHaveLength(4);
    await act(async () =>
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    await click("Open image: image-0.png");
    expect(toggleLog).not.toHaveBeenCalled();
    expect(openImage).toHaveBeenCalledWith("file:0:image-0.png", {
      images: [{ src: "https://host.example/image-0.png", name: "image-0.png" }],
      index: 0,
    });
  });

  it("opens overflow independently, loads in batches, and opens a gallery image", async () => {
    await render();
    await click("View all 50 images");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Images viewed");
    expect(assets.paths.size).toBe(24);
    await click("Load more images");
    expect(assets.paths.size).toBe(48);
    await drawImages();
    await click("Open image: image-30.png");
    expect(openImage).toHaveBeenCalledWith("file:30:image-30.png", {
      images: [{ src: "https://host.example/image-30.png", name: "image-30.png" }],
      index: 0,
    });
    expect(toggleLog).not.toHaveBeenCalled();
  });

  it("loads just one batch while the load button stays in view", async () => {
    const scroll = observeLoadButton();
    await render();
    await click("View all 50 images");
    const tiles = () => document.querySelectorAll('[role="dialog"] img').length;
    expect(tiles()).toBe(24);
    await scroll.intersect(true);
    expect(tiles()).toBe(48);
    // A new observer would immediately receive another positive initial entry.
    await scroll.intersect(true);
    expect(tiles()).toBe(48);
    await scroll.intersect(false);
    await scroll.intersect(true);
    expect(tiles()).toBe(50);
    expect(scroll.disconnect).toHaveBeenCalledOnce();
  });

  it("does not pull in the next gallery batch to replace missing tiles", async () => {
    await render();
    assets.state = (resource) => {
      const path = resource._tag === "workspace-file" ? resource.path : "";
      return /^image-[0-4]\.png$/u.test(path)
        ? { _tag: "Success", url: `https://host.example/${path}` }
        : { _tag: "Failure", notFound: true };
    };
    await click("View all 50 images");
    expect(assets.paths.size).toBe(24);
    expect(document.querySelectorAll('[role="dialog"] img')).toHaveLength(5);
    await click("Load more images");
    expect(assets.paths.size).toBe(48);
  });

  it("bounds replacement loads in the row behind a gallery when every file disappears", async () => {
    await render();
    assets.state = () => ({ _tag: "Failure", notFound: true });
    await click("View all 50 images");
    expect(assets.paths.size).toBe(24);
    await click("Load more images");
    expect(assets.paths.size).toBe(48);
    await click("Load more images");
    expect(assets.paths.size).toBe(50);
    expect(container.querySelector("[data-work-log-images]")).toBeNull();
    expect(document.querySelector('[role="dialog"] img')).toBeNull();
  });

  it("draws a small copy of the file, and opens the whole image", async () => {
    await render(collectWorkLogImages([{ id: "read", readImagePath: "shot.png" }]));
    expect(container.querySelector("img")?.src).toBe("https://host.example/shot.png?thumbnail=1");
    await drawImages();
    await click("Open image: shot.png");
    expect(openImage).toHaveBeenCalledWith("file:read:shot.png", {
      images: [{ src: "https://host.example/shot.png", name: "shot.png" }],
      index: 0,
    });
  });

  it("falls back to the stored copy when a file is gone, then drops an image nothing can show", async () => {
    assets.state = (resource) =>
      resource._tag === "workspace-file" && resource.path === "gone.png"
        ? { _tag: "Failure", notFound: true }
        : {
            _tag: "Success",
            url: `https://host.example/${resource._tag === "workspace-file" ? resource.path : "attachment"}`,
          };
    const selected = collectWorkLogImages([
      { id: "kept", readImagePath: "kept.png" },
      {
        id: "stored",
        readImagePath: "gone.png",
        readImageInlineSrc: "data:image/png;base64,AAAA",
      },
    ]);
    await render(selected);
    const gone = () => container.querySelector<HTMLImageElement>('img[alt="gone.png"]');
    expect(gone()?.src).toBe("data:image/png;base64,AAAA");
    await act(async () => gone()!.dispatchEvent(new Event("error")));
    // Reported 2026-10-11: blank tiles read as broken images. It leaves the row.
    expect(gone()).toBeNull();
    expect(container.querySelector('[aria-label="Open image: gone.png"]')).toBeNull();
    expect(container.querySelectorAll("img")).toHaveLength(1);
    // The last image confirmed gone takes the row with it.
    assets.state = () => ({ _tag: "Failure", notFound: true });
    await render([...selected]);
    expect(container.querySelector("[data-work-log-images]")).toBeNull();
  });

  it("retries a thumbnail that fails to load with a fresh link, then keeps a retry tile instead of dropping it", async () => {
    vi.useFakeTimers();
    await render(collectWorkLogImages([{ id: "far", readImagePath: "far.png" }]));
    const failCurrentImage = async () => {
      const image = container.querySelector<HTMLImageElement>(
        'button[aria-label="Open image: far.png"] img',
      );
      expect(image).not.toBeNull();
      await act(async () => {
        image!.dispatchEvent(new Event("error"));
      });
    };

    const sources: Array<string | null> = [];
    for (const delay of WORK_LOG_TILE_RETRY_DELAYS_MS) {
      sources.push(container.querySelector("img")?.getAttribute("src") ?? null);
      await failCurrentImage();
      // While waiting to retry, the tile stays in the row with its placeholder.
      expect(container.querySelector("[data-work-log-images]")).not.toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay);
      });
    }
    sources.push(container.querySelector("img")?.getAttribute("src") ?? null);
    expect(sources).toEqual([
      "https://host.example/far.png?thumbnail=1",
      "https://host.example/far.png?thumbnail=1&solla_attempt=1",
      "https://host.example/far.png?thumbnail=1&solla_attempt=2",
    ]);

    await failCurrentImage();
    const retryButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Retry loading far.png"]',
    );
    expect(retryButton).not.toBeNull();
    expect(container.querySelector("[data-work-log-images]")).not.toBeNull();

    await act(async () => retryButton!.click());
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "https://host.example/far.png?thumbnail=1&solla_attempt=3",
    );
    await drawImages();
    const openButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open image: far.png"]',
    )!;
    expect(openButton.disabled).toBe(false);
    expect(openButton.querySelector("svg")).toBeNull();
    await click("Open image: far.png");
    expect(openImage).toHaveBeenCalledWith("file:far:far.png", {
      images: [{ src: "https://host.example/far.png", name: "far.png" }],
      index: 0,
    });
  });

  it("keeps a tile disabled until drawn and shows a retry tile after transient link failures exhaust", async () => {
    vi.useFakeTimers();
    const selected = collectWorkLogImages([{ id: "slow", readImagePath: "slow.png" }]);
    assets.state = () => ({ _tag: "Loading" });
    await render(selected);
    const loadingButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open image: slow.png"]',
    );
    expect(loadingButton?.disabled).toBe(true);
    expect(loadingButton?.getAttribute("aria-busy")).toBe("true");
    expect(loadingButton?.querySelector("svg circle")).not.toBeNull();
    expect(
      loadingButton?.querySelector("svg path")?.classList.contains("motion-safe:animate-spin"),
    ).toBe(true);
    await act(async () => loadingButton?.click());
    expect(openImage).not.toHaveBeenCalled();

    assets.state = () => ({ _tag: "Failure", notFound: false });
    await render([...selected]);
    for (const delay of WORK_LOG_TILE_RETRY_DELAYS_MS) {
      expect(container.querySelector('button[aria-label="Retry loading slow.png"]')).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay);
      });
    }
    expect(container.querySelector('button[aria-label="Retry loading slow.png"]')).not.toBeNull();
    expect(container.querySelector("[data-work-log-images]")).not.toBeNull();
  });

  it("draws a browser snapshot straight from its stored bytes", async () => {
    const src = "data:image/jpeg;base64,/9j/";
    await render(collectWorkLogImages([{ id: "snapshot", snapshotImageSrc: src }]));
    // Nothing to fetch: the tool result is the only copy of the page.
    expect(assets.paths.size).toBe(0);
    expect(container.querySelector("img")?.src).toBe(src);
    await drawImages();
    await click("Open image: Browser snapshot");
    expect(openImage).toHaveBeenCalledWith("stored:snapshot", {
      images: [{ src, name: "Browser snapshot" }],
      index: 0,
    });
    // A copy that cannot decode is not shown at all.
    await act(async () => container.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(container.querySelector("[data-work-log-images]")).toBeNull();
  });

  it("closes the gallery with Escape from a focused thumbnail", async () => {
    await render();
    await click("View all 50 images");
    const thumbnail = document.querySelector<HTMLButtonElement>(
      '[role="dialog"] button[aria-label="Open image: image-0.png"]',
    );
    await act(async () => {
      thumbnail!.focus();
      thumbnail!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"] img')).toBeNull();
  });

  it("keeps a thousand-image log to one row without resolving its overflow", async () => {
    const many = collectWorkLogImages(
      Array.from({ length: 1000 }, (_, index) => ({
        id: `${index}`,
        readImagePath: `image-${index}.png`,
      })),
    );
    await render(many);
    expect(container.querySelectorAll("img")).toHaveLength(5);
    expect(assets.paths.size).toBe(5);
    expect(container.textContent).toContain("+995 more");
    await click("View all 1000 images");
    expect(assets.paths.size).toBe(24);
    expect(document.querySelectorAll('[role="dialog"] img')).toHaveLength(24);
  });

  function ViewerHarness(props: {
    readonly mobile: boolean;
    readonly stream?: number;
    readonly removeRow?: boolean;
  }) {
    const [preview, setPreview] = useState<ExpandedImagePreview | null>(null);
    const open = useCallback((imageId: string, fallback: ExpandedImagePreview) => {
      // As the timeline does: open on the image among all of them.
      const index = images.findIndex((image) => image.id === imageId);
      setPreview(
        index < 0
          ? fallback
          : {
              images: images.flatMap((image) => {
                const item = workLogThreadImage(image, ctx.threadId);
                return item ? [expandedImageItem(item, ctx.environmentId)] : [];
              }),
              index,
            },
      );
    }, []);
    return (
      <>
        <Timeline onImageOpen={open}>
          {!props.removeRow && (
            <CollapsedWorkLogImages
              images={props.stream === undefined ? images : images.slice(0, 41 + props.stream)}
            />
          )}
          {Array.from({ length: props.stream ?? 0 }, (_, index) => (
            <CollapsedWorkLogImages key={index} images={images.slice(0, 1)} />
          ))}
        </Timeline>
        {preview ? (
          <ExpandedImageDialog
            preview={preview}
            fullScreenMobile={props.mobile}
            onClose={() => setPreview(null)}
          />
        ) : null}
      </>
    );
  }
  const viewer = () => document.querySelector('[aria-label="Expanded image preview"]');
  const shownImage = () =>
    viewer()?.querySelector<HTMLImageElement>("[data-zoomable-image] img")?.src;
  const frame = () =>
    act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });

  it("keeps tile loads and streaming rows from repeatedly scanning dialogs", async () => {
    await act(async () => root.render(<ViewerHarness mobile stream={0} />));
    await click("View all 41 images");
    const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
    await frame();
    await frame();
    const query = vi.spyOn(document, "querySelectorAll");
    await drawImages(sheet);
    await act(async () => root.render(<ViewerHarness mobile stream={6} />));
    const status = document.createElement("span");
    container.append(status);
    status.setAttribute("aria-hidden", "true");
    status.setAttribute("data-open", "");
    await frame();
    await frame();
    expect(
      query.mock.calls.filter(([selector]) => selector.includes('[role="dialog"]')),
    ).toHaveLength(0);
    expect(sheet.querySelectorAll("img")).toHaveLength(24);
    expect(container.inert).toBe(true);
    expect(sheet.inert).toBe(false);
  });

  it("keeps the sheet and selection through streaming and removal of its timeline row", async () => {
    const scroll = observeLoadButton();
    const record = vi.spyOn(lifecycle, "recordWebPageLifecycleEvent");
    const push = vi.spyOn(window.history, "pushState");
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    await act(async () => root.render(<ViewerHarness mobile stream={0} />));
    await click("View all 41 images");
    const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(sheet.querySelectorAll("img")).toHaveLength(24);
    await scroll.intersect(true);
    expect(sheet.querySelectorAll("img")).toHaveLength(41);
    await act(async () => root.render(<ViewerHarness mobile stream={1} />));
    await act(async () => root.render(<ViewerHarness mobile stream={2} removeRow />));
    expect(sheet.isConnected).toBe(true);
    expect(sheet.querySelectorAll("img")).toHaveLength(41);
    expect(push).not.toHaveBeenCalled();
    await drawImages(sheet);
    await click("Open image: image-40.png");
    await frame();
    expect(shownImage()).toBe("https://host.example/image-40.png?thumbnail=1024");
    expect(viewer()?.closest("[inert]")).toBeNull();
    expect(push).toHaveBeenCalledOnce();
    await click("Back from image preview");
    expect(back).toHaveBeenCalledOnce();
    await act(async () => window.dispatchEvent(new PopStateEvent("popstate")));
    expect(viewer()).toBeNull();
    await act(async () => root.render(<ViewerHarness mobile stream={2} />));
    await click("View all 43 images");
    await click("Close");
    await frame();
    expect(container.inert).toBe(false);
    expect(document.querySelector('[role="dialog"] img')).toBeNull();
    expect(record.mock.calls.map(([event]) => event)).toEqual([
      "image-gallery-open",
      "image-gallery-close",
      "image-open",
      "history-back-image",
      "image-gallery-open",
      "image-gallery-close",
    ]);
  });

  it("records one close when leaving the timeline with the gallery open", async () => {
    const record = vi.spyOn(lifecycle, "recordWebPageLifecycleEvent");
    await render();
    await click("View all 50 images");
    await act(async () => root.render(null));
    expect(record.mock.calls).toEqual([["image-gallery-open"], ["image-gallery-close"]]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.inert).toBe(false);
  });
  const drag = async (
    path: readonly number[],
    options: { readonly pointerType?: string; readonly pointerId?: number } = {},
  ) => {
    const surface = viewer()!.querySelector("[data-zoomable-image]")!;
    const pointer = (type: string, clientX: number) =>
      surface.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          isPrimary: true,
          pointerId: options.pointerId ?? 1,
          pointerType: options.pointerType ?? "touch",
          clientX,
          clientY: 300,
        }),
      );
    await act(async () => {
      pointer("pointerdown", path[0]!);
      for (const x of path.slice(1)) pointer("pointermove", x);
      pointer("pointerup", path.at(-1)!);
    });
  };

  it.each([false, true])(
    "hands gallery selection to the actual image viewer (mobile=%s)",
    async (mobile) => {
      const expectedThumb = mobile ? "1024" : "2048";
      const expectedWidth = mobile ? 1024 : 2048;
      await act(async () => root.render(<ViewerHarness mobile={mobile} />));
      await click("View all 50 images");
      await drawImages();
      await click("Open image: image-10.png");
      expect(shownImage()).toBe(`https://host.example/image-10.png?thumbnail=${expectedThumb}`);
      expect(viewer()?.textContent).toContain("image-10.png (11/50)");
      // The viewer loads a screen-sized copy; the original waits to be asked for.
      expect(viewer()!.querySelector('img[src="https://host.example/image-10.png"]')).toBeNull();
      // "View original" appears only once the screen copy proves it was cut down.
      expect(viewer()?.textContent).not.toContain("View original");
      const screenCopy = viewer()!.querySelector<HTMLImageElement>(
        `img[src="https://host.example/image-10.png?thumbnail=${expectedThumb}"]`,
      )!;
      Object.defineProperty(screenCopy, "naturalWidth", {
        configurable: true,
        value: expectedWidth,
      });
      Object.defineProperty(screenCopy, "naturalHeight", { configurable: true, value: 576 });
      await act(async () => screenCopy.dispatchEvent(new Event("load")));
      expect(viewer()?.textContent).toContain("View original");
      expect(document.querySelector('[data-slot="dialog-popup"] img')).toBeNull();
      if (mobile) {
        expect(viewer()?.hasAttribute("data-mobile-fullscreen-image-viewer")).toBe(true);
        await act(async () => window.dispatchEvent(new PopStateEvent("popstate")));
      } else {
        await click("Close image preview");
      }
      expect(viewer()).toBeNull();
      expect(container.querySelector("[data-work-log-images]")).not.toBeNull();
    },
  );

  it.each([false, true])(
    "swipes a finger sideways to the next and previous image (mobile=%s)",
    async (mobile) => {
      const expectedThumb = mobile ? "1024" : "2048";
      await act(async () => root.render(<ViewerHarness mobile={mobile} />));
      await drawImages();
      await click("Open image: image-1.png");
      // Images the row never drew are fetched as they come up.
      expect(assets.paths.has("image-2.png")).toBe(true);
      await drag([200, 160, 80]);
      expect(shownImage()).toBe(`https://host.example/image-2.png?thumbnail=${expectedThumb}`);
      expect(viewer()?.textContent).toContain("(3/50)");
      await drag([80, 120, 200]);
      await drag([80, 120, 200]);
      expect(shownImage()).toBe(`https://host.example/image-0.png?thumbnail=${expectedThumb}`);
      // A drag that falls short settles back on the same image.
      await drag([200, 195, 190]);
      expect(shownImage()).toBe(`https://host.example/image-0.png?thumbnail=${expectedThumb}`);
      // A mouse drag never changes the image.
      await drag([200, 100, 20], { pointerType: "mouse" });
      expect(shownImage()).toBe(`https://host.example/image-0.png?thumbnail=${expectedThumb}`);
    },
  );

  it("drops an image the viewer finds it can't show, ahead of the swipe or on screen", async () => {
    await act(async () => root.render(<ViewerHarness mobile />));
    await drawImages();
    await click("Open image: image-1.png");
    expect(viewer()?.textContent).toContain("(2/50)");
    // The next image fails while it preloads: the swipe skips it.
    const preload = viewer()!.querySelector<HTMLImageElement>(
      'img[aria-hidden="true"][src="https://host.example/image-2.png?thumbnail=1024"]',
    );
    expect(preload).not.toBeNull();
    await act(async () => preload!.dispatchEvent(new Event("error")));
    expect(viewer()?.textContent).toContain("(2/49)");
    await drag([200, 160, 80]);
    expect(shownImage()).toBe("https://host.example/image-3.png?thumbnail=1024");
    // The shown image fails: the next one takes its place.
    const shown = viewer()!.querySelector("[data-zoomable-image] img")!;
    await act(async () => shown.dispatchEvent(new Event("error")));
    expect(shownImage()).toBe("https://host.example/image-4.png?thumbnail=1024");
    expect(viewer()?.textContent).toContain("(3/48)");
  });

  it("pans a zoomed image instead of swiping away from it", async () => {
    await act(async () => root.render(<ViewerHarness mobile />));
    await drawImages();
    await click("Open image: image-3.png");
    viewer()!.querySelector("[data-zoomable-image]")!.setAttribute("data-zoomable-image", "zoomed");
    await drag([200, 160, 80]);
    expect(shownImage()).toBe("https://host.example/image-3.png?thumbnail=1024");
  });

  it("renders nothing without images and disconnects measurement when unmounted", async () => {
    await render([]);
    expect(container.querySelector("[data-work-log-images]")).toBeNull();
    await render();
    await act(async () => root.render(null));
    expect(disconnect).toHaveBeenCalled();
  });
});
