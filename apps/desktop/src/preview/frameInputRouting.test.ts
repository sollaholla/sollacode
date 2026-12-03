import * as NodeVM from "node:vm";

import { describe, expect, it } from "vite-plus/test";

import {
  composeFrameTransform,
  FOCUSED_CROSS_ORIGIN_FRAME_EXPRESSION,
  frameAtPointExpression,
  IDENTITY_FRAME_TRANSFORM,
  isFrameHitGeometry,
  toFramePoint,
  trackFrameTarget,
} from "./frameInputRouting.ts";

interface FakeElement {
  readonly tagName: string;
  readonly rect: { left: number; top: number; width: number; height: number };
  readonly offsetWidth: number;
  readonly offsetHeight: number;
  readonly clientLeft: number;
  readonly clientTop: number;
  readonly padding: { left: number; top: number };
  /** null for a cross-origin frame, whose document throws or reads null. */
  readonly inner?: FakeDocument | null;
}

interface FakeDocument {
  readonly at: (x: number, y: number) => FakeElement | null;
  readonly activeElement: FakeElement | null;
}

/** A tiny DOM: enough of `document` for the routing expressions. */
function runInPage(document: FakeDocument, expression: string): unknown {
  const wrap = (doc: FakeDocument): unknown => ({
    get activeElement() {
      return doc.activeElement ? wrapElement(doc.activeElement) : null;
    },
    elementFromPoint: (x: number, y: number) => {
      const found = doc.at(x, y);
      return found ? wrapElement(found) : null;
    },
  });
  const elements = new Map<FakeElement, unknown>();
  const wrapElement = (element: FakeElement): unknown => {
    const existing = elements.get(element);
    if (existing) return existing;
    const wrapped = {
      source: element,
      tagName: element.tagName,
      shadowRoot: null,
      offsetWidth: element.offsetWidth,
      offsetHeight: element.offsetHeight,
      clientLeft: element.clientLeft,
      clientTop: element.clientTop,
      getBoundingClientRect: () => element.rect,
      ownerDocument: {
        defaultView: {
          getComputedStyle: () => ({
            paddingLeft: `${element.padding.left}px`,
            paddingTop: `${element.padding.top}px`,
          }),
        },
      },
      get contentDocument() {
        if (element.inner === null) throw new Error("Blocked a frame from accessing");
        return element.inner ? wrap(element.inner) : undefined;
      },
    };
    elements.set(element, wrapped);
    return wrapped;
  };
  return NodeVM.runInNewContext(expression, { document: wrap(document) });
}

const frame = (overrides: Partial<FakeElement> = {}): FakeElement => ({
  tagName: "IFRAME",
  rect: { left: 100, top: 50, width: 600, height: 300 },
  offsetWidth: 600,
  offsetHeight: 300,
  clientLeft: 1,
  clientTop: 1,
  padding: { left: 0, top: 0 },
  inner: null,
  ...overrides,
});

const button: FakeElement = {
  tagName: "BUTTON",
  rect: { left: 0, top: 0, width: 10, height: 10 },
  offsetWidth: 10,
  offsetHeight: 10,
  clientLeft: 0,
  clientTop: 0,
  padding: { left: 0, top: 0 },
};

describe("frame input routing", () => {
  it("maps a top-level point into a frame and back through nesting", () => {
    const outer = composeFrameTransform(IDENTITY_FRAME_TRANSFORM, {
      ox: 100,
      oy: 50,
      sx: 1,
      sy: 1,
    });
    expect(toFramePoint(outer, { x: 120, y: 80 })).toEqual({ x: 20, y: 30 });
    // A frame inside it, scaled to half size, starting at (10, 10) of the outer frame.
    const inner = composeFrameTransform(outer, { ox: 10, oy: 10, sx: 0.5, sy: 0.5 });
    expect(toFramePoint(inner, { x: 120, y: 80 })).toEqual({ x: 20, y: 40 });
    // A zero scale cannot divide the point away.
    expect(
      toFramePoint(composeFrameTransform(outer, { ox: 0, oy: 0, sx: 0, sy: 0 }), { x: 120, y: 80 }),
    ).toEqual({ x: 20, y: 30 });
  });

  it("finds the cross-origin frame under a point, inside its border and padding", () => {
    const target = frame({ padding: { left: 4, top: 2 } });
    const page: FakeDocument = { at: () => target, activeElement: null };
    const geometry = runInPage(page, frameAtPointExpression({ x: 120, y: 80 }, "geometry"));
    expect(geometry).toEqual({ ox: 105, oy: 53, sx: 1, sy: 1 });
    expect(isFrameHitGeometry(geometry)).toBe(true);
    const element = runInPage(page, frameAtPointExpression({ x: 120, y: 80 }, "element"));
    expect((element as { source: FakeElement }).source).toBe(target);
  });

  it("descends through same-origin frames and reports a scaled frame", () => {
    const crossOrigin = frame({
      rect: { left: 20, top: 10, width: 300, height: 150 },
      offsetWidth: 300,
      offsetHeight: 150,
      clientLeft: 0,
      clientTop: 0,
    });
    const sameOriginDocument: FakeDocument = {
      at: (x, y) => (x >= 20 && y >= 10 ? crossOrigin : button),
      activeElement: null,
    };
    const scaled = frame({
      rect: { left: 100, top: 50, width: 400, height: 200 },
      offsetWidth: 800,
      offsetHeight: 400,
      clientLeft: 0,
      clientTop: 0,
      inner: sameOriginDocument,
    });
    const page: FakeDocument = { at: () => scaled, activeElement: null };
    // (200, 100) sits at (200, 100) inside the half-size same-origin frame.
    expect(runInPage(page, frameAtPointExpression({ x: 200, y: 100 }, "geometry"))).toEqual({
      ox: 110,
      oy: 55,
      sx: 0.5,
      sy: 0.5,
    });
  });

  it("leaves points over the page or a same-origin frame's content alone", () => {
    expect(
      runInPage(
        { at: () => button, activeElement: null },
        frameAtPointExpression({ x: 5, y: 5 }, "geometry"),
      ),
    ).toBeNull();
    const sameOrigin = frame({ inner: { at: () => button, activeElement: null } });
    expect(
      runInPage(
        { at: () => sameOrigin, activeElement: null },
        frameAtPointExpression({ x: 120, y: 80 }, "geometry"),
      ),
    ).toBeNull();
    expect(
      runInPage(
        { at: () => null, activeElement: null },
        frameAtPointExpression({ x: Number.NaN, y: 1 }, "geometry"),
      ),
    ).toBeNull();
  });

  it("finds the cross-origin frame that holds keyboard focus", () => {
    const crossOrigin = frame();
    const sameOrigin = frame({ inner: { at: () => null, activeElement: crossOrigin } });
    const found = runInPage(
      { at: () => null, activeElement: sameOrigin },
      FOCUSED_CROSS_ORIGIN_FRAME_EXPRESSION,
    );
    expect((found as { source: FakeElement }).source).toBe(crossOrigin);
    expect(
      runInPage({ at: () => null, activeElement: button }, FOCUSED_CROSS_ORIGIN_FRAME_EXPRESSION),
    ).toBeNull();
  });

  it("tracks iframe targets as they attach and detach", () => {
    const registry = {
      frameSessions: new Map<string, string>(),
      frameAutoAttachSessions: new Set<string>(),
    };
    trackFrameTarget(registry, "Target.attachedToTarget", {
      sessionId: "S1",
      targetInfo: { type: "iframe", targetId: "F1" },
    });
    trackFrameTarget(registry, "Target.attachedToTarget", {
      sessionId: "W1",
      targetInfo: { type: "worker", targetId: "W" },
    });
    expect([...registry.frameSessions]).toEqual([["F1", "S1"]]);
    registry.frameAutoAttachSessions.add("S1");
    trackFrameTarget(registry, "Target.detachedFromTarget", { sessionId: "S1" });
    expect(registry.frameSessions.size).toBe(0);
    expect(registry.frameAutoAttachSessions.has("S1")).toBe(false);
    trackFrameTarget(registry, "Target.attachedToTarget", { targetInfo: {} });
    expect(registry.frameSessions.size).toBe(0);
  });
});
