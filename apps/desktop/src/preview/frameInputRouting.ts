/**
 * Routing agent and remote mouse input into cross-origin iframes.
 *
 * Chromium hit-tests a guest's out-of-process iframes through the embedder:
 * when the `<webview>` element (or an ancestor) has `pointer-events: none` or
 * `inert` — which is exactly how a background preview tab is parked — DevTools
 * input sent to the guest page stops at the `<iframe>` element instead of
 * reaching the page inside it. Azure portal draws every blade, toolbar
 * included, in such an iframe, so remote clicks there did nothing.
 *
 * Input dispatched on the iframe's own DevTools session is delivered straight
 * to its widget and is not affected. So before dispatching, find the
 * cross-origin frame under the point, and send the event to that frame's
 * session in that frame's coordinates.
 *
 * Electron-free so the coordinate math is unit-testable.
 */

export interface FramePoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Maps a point in the page's top-level viewport into a frame's viewport:
 * `local = (point - origin) / scale`. Scale covers a CSS-transformed iframe.
 */
export interface FrameTransform {
  readonly originX: number;
  readonly originY: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

export const IDENTITY_FRAME_TRANSFORM: FrameTransform = {
  originX: 0,
  originY: 0,
  scaleX: 1,
  scaleY: 1,
};

/** Frames nested deeper than this are dispatched at the last frame reached. */
export const MAX_FRAME_ROUTING_DEPTH = 4;

/** Where a cross-origin frame's content sits, in the coordinates of the frame that holds it. */
export interface FrameHitGeometry {
  readonly ox: number;
  readonly oy: number;
  readonly sx: number;
  readonly sy: number;
}

export function isFrameHitGeometry(value: unknown): value is FrameHitGeometry {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (["ox", "oy", "sx", "sy"] as const).every(
    (key) => typeof record[key] === "number" && Number.isFinite(record[key]),
  );
}

export function toFramePoint(transform: FrameTransform, point: FramePoint): FramePoint {
  return {
    x: (point.x - transform.originX) / transform.scaleX,
    y: (point.y - transform.originY) / transform.scaleY,
  };
}

/** `outer` takes the top-level point into a frame; `hit` places a child frame inside that one. */
export function composeFrameTransform(
  outer: FrameTransform,
  hit: FrameHitGeometry,
): FrameTransform {
  const scaleX = hit.sx > 0 ? hit.sx : 1;
  const scaleY = hit.sy > 0 ? hit.sy : 1;
  return {
    originX: outer.originX + hit.ox * outer.scaleX,
    originY: outer.originY + hit.oy * outer.scaleY,
    scaleX: outer.scaleX * scaleX,
    scaleY: outer.scaleY * scaleY,
  };
}

/**
 * Page script that finds the cross-origin frame under `point`, descending
 * through same-origin frames (their documents share the page's process, so
 * Chromium already routes input into them). Returns null when the point is
 * not over such a frame.
 *
 * `geometry` returns where that frame's content box starts and how it is
 * scaled, by value; `element` returns the `<iframe>` itself, so the caller
 * can ask DevTools which frame target it hosts.
 */
export function frameAtPointExpression(point: FramePoint, want: "geometry" | "element"): string {
  const x = Number.isFinite(point.x) ? point.x : 0;
  const y = Number.isFinite(point.y) ? point.y : 0;
  return `((x, y, want) => {
  let doc = document;
  let ox = 0, oy = 0, sx = 1, sy = 1;
  for (let depth = 0; depth < 8; depth += 1) {
    const lx = (x - ox) / sx;
    const ly = (y - oy) / sy;
    let el = doc.elementFromPoint(lx, ly);
    while (el && el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(lx, ly);
      if (!inner || inner === el) break;
      el = inner;
    }
    if (!el || (el.tagName !== "IFRAME" && el.tagName !== "FRAME")) return null;
    const rect = el.getBoundingClientRect();
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    const esx = el.offsetWidth > 0 ? rect.width / el.offsetWidth : 1;
    const esy = el.offsetHeight > 0 ? rect.height / el.offsetHeight : 1;
    const left = rect.left + (el.clientLeft + (parseFloat(style.paddingLeft) || 0)) * esx;
    const top = rect.top + (el.clientTop + (parseFloat(style.paddingTop) || 0)) * esy;
    ox += left * sx;
    oy += top * sy;
    sx *= esx;
    sy *= esy;
    let inner = null;
    try { inner = el.contentDocument; } catch (_) { inner = null; }
    if (!inner) return want === "element" ? el : { ox, oy, sx, sy };
    doc = inner;
  }
  return null;
})(${JSON.stringify(x)}, ${JSON.stringify(y)}, ${JSON.stringify(want)})`;
}

/**
 * Page script returning the cross-origin `<iframe>` that holds keyboard focus,
 * descending through same-origin frames, or null when focus is in a document
 * this session can already reach.
 */
export const FOCUSED_CROSS_ORIGIN_FRAME_EXPRESSION = `(() => {
  let doc = document;
  for (let depth = 0; depth < 8; depth += 1) {
    const el = doc.activeElement;
    if (!el || (el.tagName !== "IFRAME" && el.tagName !== "FRAME")) return null;
    let inner = null;
    try { inner = el.contentDocument; } catch (_) { inner = null; }
    if (!inner) return el;
    doc = inner;
  }
  return null;
})()`;

/** What a control session knows about its auto-attached iframes. */
export interface FrameTargetRegistry {
  /** Frame id (a frame target's id) to its flattened session id. */
  readonly frameSessions: Map<string, string>;
  /** Sessions ("" for the page itself) already auto-attaching their iframes. */
  readonly frameAutoAttachSessions: Set<string>;
}

/**
 * Keeps a control session's iframe targets current from its auto-attach
 * events. Only iframes are recorded; a detached session also stops counting
 * as auto-attaching, so a frame that is re-created is attached again.
 */
export const trackFrameTarget = (
  control: FrameTargetRegistry,
  method: string,
  params: Record<string, unknown>,
): void => {
  const sessionId = params["sessionId"];
  if (typeof sessionId !== "string") return;
  if (method === "Target.attachedToTarget") {
    const targetInfo = params["targetInfo"];
    if (typeof targetInfo !== "object" || targetInfo === null) return;
    const { type, targetId } = targetInfo as Record<string, unknown>;
    if (type === "iframe" && typeof targetId === "string") {
      control.frameSessions.set(targetId, sessionId);
    }
    return;
  }
  for (const [targetId, attached] of control.frameSessions) {
    if (attached === sessionId) control.frameSessions.delete(targetId);
  }
  control.frameAutoAttachSessions.delete(sessionId);
};
