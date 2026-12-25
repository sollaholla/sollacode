import { act } from "react";
import { expect } from "vite-plus/test";

export const inBrowser = typeof window !== "undefined" && "__vitest_browser_runner__" in window;
export const phoneInset = 34;

export interface Point {
  readonly x: number;
  readonly y: number;
}

type TouchType = "touchStart" | "touchMove" | "touchEnd";

/**
 * Real pointer input through DevTools, in this frame's coordinates. Unlike `element.click()` it goes
 * through hit testing on press and again on release. Browser runs only.
 */
export async function createPointer() {
  const { cdp } = await import("vite-plus/test/browser");
  const session = cdp() as unknown as {
    send: (method: string, params: unknown) => Promise<unknown>;
  };
  // Opens the connection now. While it is still opening, a tap's release could overtake its press.
  await session.send("Page.getLayoutMetrics", {});
  // DevTools takes top-level coordinates, and the runner scales this frame to fit.
  function toTopLevel({ x, y }: Point): Point {
    const frame = window.frameElement!.getBoundingClientRect();
    const scale = frame.width / innerWidth;
    return { x: frame.left + x * scale, y: frame.top + y * scale };
  }
  function sendTouch(type: TouchType, points: ReadonlyArray<Point>) {
    return session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: points.map(toTopLevel),
    });
  }
  function touch(type: TouchType, points: ReadonlyArray<Point>) {
    return act(async () => {
      await sendTouch(type, points);
    });
  }
  function mouse(
    type: "mouseMoved" | "mousePressed" | "mouseReleased",
    point: Point,
    held = type === "mousePressed",
  ) {
    return act(async () => {
      await session.send("Input.dispatchMouseEvent", {
        type,
        ...toTopLevel(point),
        buttons: held ? 1 : 0,
        ...(type === "mouseMoved" && !held ? {} : { button: "left", clickCount: 1 }),
      });
    });
  }
  return {
    touch,
    /**
     * Sends the press and release together. Waiting for a reply in between would let a slow machine
     * stretch the tap past the long-press limit, which opens the menu instead.
     */
    tap(point: Point) {
      return act(async () => {
        await Promise.all([sendTouch("touchStart", [point]), sendTouch("touchEnd", [])]);
      });
    },
    /** Drags with the button held, slowly enough for the page to follow, then lets go. */
    async drag(from: Point, to: Point) {
      const steps = 8;
      await mouse("mouseMoved", from);
      await mouse("mousePressed", from);
      for (let step = 1; step <= steps; step += 1) {
        const at = (start: number, end: number) => start + ((end - start) * step) / steps;
        await mouse("mouseMoved", { x: at(from.x, to.x), y: at(from.y, to.y) }, true);
        await settle(20);
      }
      await mouse("mouseReleased", to);
      await mouse("mouseMoved", { x: 1, y: 1 });
    },
    /** Clicks, holding the button down for `holdMs`, then moves the pointer out of the way. */
    async click(point: Point, holdMs = 0) {
      await mouse("mouseMoved", point);
      await mouse("mousePressed", point);
      if (holdMs > 0) await settle(holdMs);
      await mouse("mouseReleased", point);
      await mouse("mouseMoved", { x: 1, y: 1 });
    },
    /** Presses at `from` and keeps holding. The caller moves on from there and lets go. */
    async startDrag(from: Point) {
      await mouse("mouseMoved", from);
      await mouse("mousePressed", from);
      return {
        moveTo: (point: Point) => mouse("mouseMoved", point, true),
        dropAt: (point: Point) => mouse("mouseReleased", point),
      };
    },
  };
}

export function centerOf(element: Element): Point {
  const box = element.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

/** Lets real time pass, for holds and CSS transitions, while React flushes its updates. */
export function settle(ms: number) {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

/** Override the environment value in compiled CSS while leaving the layout rules intact. */
export async function simulateBottomSafeArea() {
  await import("../src/index.css");
  const restore: Array<() => void> = [];
  function visit(rules: CSSRuleList) {
    for (const rule of rules) {
      const { style, cssRules } = rule as CSSRule & {
        style?: CSSStyleDeclaration;
        cssRules?: CSSRuleList;
      };
      if (style) {
        for (const property of Array.from(style)) {
          const original = style.getPropertyValue(property);
          const simulated = original.replace(
            /env\(safe-area-inset-bottom(?:,\s*0px)?\)/g,
            `${phoneInset}px`,
          );
          if (simulated === original) continue;
          const priority = style.getPropertyPriority(property);
          style.setProperty(property, simulated, priority);
          restore.push(() => style.setProperty(property, original, priority));
        }
      }
      if (cssRules) visit(cssRules);
    }
  }
  for (const sheet of document.styleSheets) {
    if (!sheet.href || new URL(sheet.href).origin === location.origin) visit(sheet.cssRules);
  }
  expect(restore.length).toBeGreaterThan(0);
  return () => restore.forEach((reset) => reset());
}

export function expectSafeScrollport(scrollport: HTMLElement, target: HTMLElement) {
  const edge = innerHeight - phoneInset;
  // Place a middle card across the clip edge so both probes test the same card's geometry.
  scrollport.scrollTop += target.getBoundingClientRect().top - (edge - 16);
  expect(scrollport.scrollTop).toBeGreaterThan(0);
  expect(scrollport.scrollTop).toBeLessThan(scrollport.scrollHeight - scrollport.clientHeight);
  expect(scrollport.getBoundingClientRect().bottom).toBeCloseTo(edge, 0);

  const bounds = target.getBoundingClientRect();
  expect(bounds.top).toBeLessThan(edge - 4);
  expect(bounds.bottom).toBeGreaterThan(edge + 8);
  const x = bounds.left + bounds.width / 2;
  expect(target.contains(document.elementFromPoint(x, edge - 4))).toBe(true);
  expect(scrollport.contains(document.elementFromPoint(x, edge + 8))).toBe(false);
}

/** Inspect siblings separately. A scrollWidth check misses text painted over another flex item. */
export function expectSeparateTargets(
  elements: readonly Element[],
  reserved: readonly DOMRect[] = [],
) {
  const bounds = elements.flatMap((element) => {
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return [];
    const button = element.matches("button");
    // Include Button's coarse-pointer pseudo-element even in a fine-pointer test browser.
    const dx = button ? Math.max(0, (36 - rect.width) / 2) : 0;
    const dy = button ? Math.max(0, (36 - rect.height) / 2) : 0;
    const hit = new DOMRect(
      rect.left - dx,
      rect.top - dy,
      rect.width + 2 * dx,
      rect.height + 2 * dy,
    );
    const label =
      element.getAttribute("aria-label") ?? element.textContent?.slice(0, 32) ?? element.tagName;
    if (button) {
      expect(
        element.contains(
          document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2),
        ),
        label,
      ).toBe(true);
    }
    return [{ hit, label }];
  });
  const occupied = reserved.map((hit) => ({ hit, label: "reserved area" }));
  for (const { hit, label } of bounds) {
    expect(hit.left, label).toBeGreaterThanOrEqual(0);
    expect(hit.right, label).toBeLessThanOrEqual(innerWidth);
    for (const other of occupied) {
      const x = Math.min(hit.right, other.hit.right) - Math.max(hit.left, other.hit.left);
      const y = Math.min(hit.bottom, other.hit.bottom) - Math.max(hit.top, other.hit.top);
      expect(Math.min(x, y), label + " overlaps " + other.label).toBeLessThanOrEqual(0);
    }
    occupied.push({ hit, label });
  }
}
