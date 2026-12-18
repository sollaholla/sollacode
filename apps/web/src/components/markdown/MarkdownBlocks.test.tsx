// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { MarkdownExternalLinkContent, MarkdownTable } from "./MarkdownBlocks";

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  readonly observed = new Set<Element>();
  readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    MockResizeObserver.instances.push(this);
  }

  observe(target: Element) {
    this.observed.add(target);
  }

  unobserve(target: Element) {
    this.observed.delete(target);
  }

  disconnect() {
    this.observed.clear();
  }

  trigger() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

function defineElementWidths(
  el: HTMLElement,
  metrics: { clientWidth: number; scrollWidth?: number },
) {
  Object.defineProperty(el, "clientWidth", {
    configurable: true,
    get: () => metrics.clientWidth,
  });
  if (metrics.scrollWidth !== undefined) {
    Object.defineProperty(el, "scrollWidth", {
      configurable: true,
      get: () => metrics.scrollWidth,
    });
  }
}

describe("MarkdownTable", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    MockResizeObserver.instances = [];
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("omits the sticky horizontal scrollbar when the table fits within its viewport", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <MarkdownTable>
            <thead>
              <tr>
                <th>ID</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>1</td>
                <td>OK</td>
              </tr>
            </tbody>
          </MarkdownTable>,
        );
      });

      const viewport = container.querySelector<HTMLElement>("[data-markdown-table-viewport]");
      expect(viewport).not.toBeNull();
      defineElementWidths(viewport!, { clientWidth: 600, scrollWidth: 600 });

      await act(async () => {
        for (const observer of MockResizeObserver.instances) observer.trigger();
      });

      expect(container.querySelector("[data-markdown-table-scrollbar]")).toBeNull();
      expect(viewport!.getAttribute("tabindex")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("shows a sticky scrollbar on content growth and drags all the way to the rightmost pixel", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <MarkdownTable>
            <thead>
              <tr>
                <th>ID</th>
                <th>Severity</th>
                <th>Category</th>
                <th>Location</th>
                <th>Summary</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>F-01</td>
                <td>High</td>
                <td>Correctness</td>
                <td>apps/web/src/components/markdown/MarkdownBlocks.tsx</td>
                <td>Full rightmost summary column must remain reachable.</td>
              </tr>
            </tbody>
          </MarkdownTable>,
        );
      });

      const viewport = container.querySelector<HTMLElement>("[data-markdown-table-viewport]")!;
      const table = container.querySelector<HTMLTableElement>("table")!;

      // Verify ResizeObserver watches BOTH viewport and table so dynamic/streamed growth is caught.
      const observer = MockResizeObserver.instances[0]!;
      expect(observer.observed.has(viewport)).toBe(true);
      expect(observer.observed.has(table)).toBe(true);

      // Simulate table growing wider than viewport (maxScrollLeft = 480).
      defineElementWidths(viewport, { clientWidth: 600, scrollWidth: 1080 });
      await act(async () => {
        observer.trigger();
      });

      const track = container.querySelector<HTMLElement>('[role="scrollbar"]');
      const thumb = container.querySelector<HTMLElement>("[data-markdown-table-scrollbar-thumb]");
      expect(track).not.toBeNull();
      expect(thumb).not.toBeNull();
      expect(viewport.getAttribute("tabindex")).toBe("0");

      defineElementWidths(track!, { clientWidth: 600 });
      vi.spyOn(track!, "getBoundingClientRect").mockReturnValue({
        left: 100,
        right: 700,
        top: 0,
        bottom: 18,
        width: 600,
        height: 18,
        x: 100,
        y: 0,
        toJSON: () => ({}),
      });

      await act(async () => {
        observer.trigger();
      });

      expect(track!.getAttribute("aria-valuemax")).toBe("480");
      expect(track!.getAttribute("aria-valuenow")).toBe("0");
      expect(viewport.style.getPropertyValue("--table-overflow-x-end")).toBe("480px");

      // Drag the thumb to the far right edge and assert viewport reaches full maxScrollLeft.
      await act(async () => {
        thumb!.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            pointerId: 1,
            clientX: 120,
          }),
        );
        track!.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            pointerId: 1,
            clientX: 700,
          }),
        );
        track!.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            pointerId: 1,
            clientX: 700,
          }),
        );
      });

      expect(viewport.scrollLeft).toBe(480);
      expect(track!.getAttribute("aria-valuenow")).toBe("480");
      expect(viewport.style.getPropertyValue("--table-overflow-x-end")).toBe("0px");
      expect(viewport.style.getPropertyValue("--table-overflow-x-start")).toBe("480px");

      // Wheel scroll over the scrollbar track scrolls horizontally back left.
      await act(async () => {
        track!.dispatchEvent(
          new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -120 }),
        );
      });
      expect(viewport.scrollLeft).toBe(360);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe("MarkdownExternalLinkContent", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the favicon attached to leading text without emitting per-character <wbr> nodes", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const longUrl =
      "https://example.com/very/long/path/segment/with/many/characters/for/wrapping/verification";

    try {
      await act(async () => {
        root.render(
          <MarkdownExternalLinkContent host="example.com" plainText={longUrl}>
            {longUrl}
          </MarkdownExternalLinkContent>,
        );
      });

      expect(container.querySelector(".chat-markdown-link-leading")?.textContent).toBe("https://");
      expect(container.querySelectorAll("wbr").length).toBe(0);
      expect(container.querySelectorAll("img").length).toBe(0);
      expect(container.querySelector(".chat-markdown-link-favicon svg")).not.toBeNull();
      expect(container.textContent).toBe(longUrl);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
