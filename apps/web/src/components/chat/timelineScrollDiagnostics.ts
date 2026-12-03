// @effect-diagnostics globalTimers:off globalDate:off - A field recorder for native scroll timing.
/**
 * Field diagnostics for timeline scrolling on phones.
 *
 * Records every write to the timeline's scroll position (ours, the list
 * library's, anyone's), plus the touch, scroll and scrollend events around it.
 * A gesture session is uploaded to the host's trace log only when something
 * other than the finger moved the list: a scroll write during or shortly after
 * a touch, or the glide reversing with no finger down.
 *
 * Nothing from the conversation is recorded: only offsets, timings, state
 * flags and code locations.
 */
import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";

export const TIMELINE_SCROLL_DIAGNOSTICS_BUILD = "scroll-diag-2";
/** Set to "on" to record on any device, or "off" to stop recording on a phone. */
export const TIMELINE_SCROLL_DIAGNOSTICS_STORAGE_KEY = "solla:scroll-diagnostics";

/** Quiet time after the last touch or scroll before a session is judged. */
const SESSION_QUIET_MS = 2_500;
const MAX_SESSION_LINES = 800;
const MAX_UPLOAD_CHARS_PER_SPAN = 12_000;
const MAX_UPLOADS_PER_PAGE = 40;

export type TimelineScrollDiagnosticState = Readonly<
  Record<string, string | number | boolean | null>
>;

let activeWriter: string | null = null;

/** Labels the scroll writes `run` makes, so the log can name our own writers. */
export function withTimelineScrollWriter<T>(writer: string, run: () => T): T {
  const previous = activeWriter;
  activeWriter = writer;
  try {
    return run();
  } finally {
    activeWriter = previous;
  }
}

export function isTimelineScrollDiagnosticsEnabled(): boolean {
  if (typeof window === "undefined") return false;
  let preference: string | null = null;
  try {
    preference = window.localStorage.getItem(TIMELINE_SCROLL_DIAGNOSTICS_STORAGE_KEY);
  } catch {
    preference = null;
  }
  if (preference === "off") return false;
  if (preference === "on") return true;
  return window.matchMedia?.("(pointer: coarse)").matches === true;
}

let helloSent = false;
let uploads = 0;

interface Session {
  readonly id: string;
  readonly startedAt: number;
  readonly lines: string[];
  droppedLines: number;
  suspicion: string | null;
  touching: boolean;
  touchEndedAt: number | null;
  /** Finger travel this session: positive means toward older content. */
  fingerTravel: number;
  lastFingerY: number | null;
  lastTop: number;
  lastActivity: number;
}

export function installTimelineScrollDiagnostics(
  scroller: HTMLElement,
  readState: () => TimelineScrollDiagnosticState,
): () => void {
  const scrollTopDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
  if (!scrollTopDescriptor?.get || !scrollTopDescriptor.set) return () => {};
  const nativeGet = scrollTopDescriptor.get;
  const nativeSet = scrollTopDescriptor.set;
  const readTop = () => round(nativeGet.call(scroller) as number);
  const now = () => performance.now();

  let session: Session | null = null;
  let quietTimer: ReturnType<typeof setTimeout> | null = null;

  const record = (line: string) => {
    if (!session) return;
    if (session.lines.length >= MAX_SESSION_LINES) {
      session.droppedLines += 1;
      return;
    }
    session.lines.push(`${round(now() - session.startedAt)} ${line}`);
  };
  const stateLine = () => {
    let state: TimelineScrollDiagnosticState;
    try {
      state = readState();
    } catch {
      return "state=?";
    }
    return Object.entries(state)
      .map(([key, value]) => `${key}=${value}`)
      .join(" ");
  };
  const touchActivity = () => {
    if (!session) return;
    session.lastActivity = now();
    if (quietTimer !== null) clearTimeout(quietTimer);
    quietTimer = setTimeout(finishSession, SESSION_QUIET_MS);
  };
  const startSession = () => {
    session = {
      id: randomHex(8),
      startedAt: now(),
      lines: [],
      droppedLines: 0,
      suspicion: null,
      touching: false,
      touchEndedAt: null,
      fingerTravel: 0,
      lastFingerY: null,
      lastTop: readTop(),
      lastActivity: now(),
    };
    record(`session top=${session.lastTop} max=${maxTop(scroller)} ${stateLine()}`);
  };
  const markSuspicious = (reason: string) => {
    if (session && session.suspicion === null) session.suspicion = reason;
  };
  const finishSession = () => {
    quietTimer = null;
    const finished = session;
    session = null;
    if (!finished || finished.suspicion === null) return;
    void uploadSession(finished);
  };

  const onWrite = (method: string, target: number | null) => {
    if (!session) return;
    const from = readTop();
    const sinceTouchEnd =
      session.touchEndedAt === null ? "-" : String(round(now() - session.touchEndedAt));
    record(
      `WRITE ${method} by=${activeWriter ?? "untagged"} from=${from} to=${target ?? "?"} ` +
        `touching=${session.touching} sinceTouchEnd=${sinceTouchEnd} ${stateLine()} ` +
        `stack=${compactStack(new Error().stack)}`,
    );
    markSuspicious(`write:${activeWriter ?? "untagged"}`);
    touchActivity();
  };

  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get() {
      return nativeGet.call(this);
    },
    set(value: number) {
      onWrite("scrollTop", round(value));
      nativeSet.call(this, value);
    },
  });
  const ownScrollTo = scroller.scrollTo;
  const ownScrollBy = scroller.scrollBy;
  scroller.scrollTo = function scrollToWithDiagnostics(this: HTMLElement, ...args: unknown[]) {
    onWrite("scrollTo", scrollTarget(args));
    return (Element.prototype.scrollTo as (...args: unknown[]) => void).apply(this, args);
  } as typeof scroller.scrollTo;
  scroller.scrollBy = function scrollByWithDiagnostics(this: HTMLElement, ...args: unknown[]) {
    const delta = scrollTarget(args);
    onWrite("scrollBy", delta === null ? null : readTop() + delta);
    return (Element.prototype.scrollBy as (...args: unknown[]) => void).apply(this, args);
  } as typeof scroller.scrollBy;

  const onTouchStart = (event: TouchEvent) => {
    if (!session) startSession();
    const active = session!;
    active.touching = true;
    active.fingerTravel = 0;
    active.lastFingerY = event.touches[0]?.clientY ?? null;
    record(`touchstart y=${round(active.lastFingerY ?? NaN)} top=${readTop()} ${stateLine()}`);
    touchActivity();
  };
  const onTouchMove = (event: TouchEvent) => {
    if (!session) return;
    const y = event.touches[0]?.clientY ?? null;
    if (y !== null && session.lastFingerY !== null) session.fingerTravel += y - session.lastFingerY;
    session.lastFingerY = y;
    record(`touchmove y=${round(y ?? NaN)} top=${readTop()}`);
    touchActivity();
  };
  const onTouchEnd = (event: TouchEvent) => {
    if (!session || event.touches.length > 0) return;
    session.touching = false;
    session.touchEndedAt = now();
    record(`touchend top=${readTop()} ${stateLine()}`);
    touchActivity();
  };
  const onScroll = () => {
    if (!session) return;
    const top = readTop();
    const delta = top - session.lastTop;
    session.lastTop = top;
    record(
      `scroll top=${top} d=${round(delta)} max=${maxTop(scroller)} h=${contentHeights(scroller)}`,
    );
    // With no finger down the glide only slows; it never turns around. A turn
    // toward where the finger came from means something moved the list.
    const gestureDirection = Math.sign(-session.fingerTravel);
    if (
      !session.touching &&
      session.touchEndedAt !== null &&
      gestureDirection !== 0 &&
      Math.abs(delta) >= 1 &&
      Math.sign(delta) === -gestureDirection
    ) {
      if (session.suspicion === null) {
        record(`REVERSAL focus=${describe(document.activeElement, scroller)} ${stateLine()}`);
      }
      markSuspicious("reversal");
    }
    touchActivity();
  };
  // Anything else that can move the list without a scroll write: a touch that
  // began outside it (an overlay such as "Scroll to end"), focus moving (the
  // browser scrolls a focused element into view), scrollIntoView, and the
  // visible area resizing.
  const onAnyTouchStart = (event: TouchEvent) => {
    if (!session || !(event.target instanceof Node) || scroller.contains(event.target)) return;
    record(`touchstart-outside target=${describe(event.target, scroller)}`);
    touchActivity();
  };
  const onFocusIn = (event: FocusEvent) => {
    if (!session) return;
    record(`focusin target=${describe(event.target, scroller)} top=${readTop()}`);
    touchActivity();
  };
  const onViewport = () => {
    const viewport = window.visualViewport;
    if (!session || !viewport) return;
    record(`viewport h=${round(viewport.height)} y=${round(viewport.offsetTop)} top=${readTop()}`);
  };
  const nativeFocus = HTMLElement.prototype.focus;
  const nativeScrollIntoView = Element.prototype.scrollIntoView;
  HTMLElement.prototype.focus = function focusWithDiagnostics(
    this: HTMLElement,
    options?: FocusOptions,
  ) {
    if (session && scroller.contains(this)) {
      record(
        `FOCUS target=${describe(this, scroller)} preventScroll=${options?.preventScroll === true} ` +
          `stack=${compactStack(new Error().stack)}`,
      );
      markSuspicious("focus");
      touchActivity();
    }
    return nativeFocus.call(this, options);
  };
  Element.prototype.scrollIntoView = function scrollIntoViewWithDiagnostics(
    this: Element,
    ...args: Parameters<Element["scrollIntoView"]>
  ) {
    if (session && scroller.contains(this)) {
      record(
        `INTOVIEW target=${describe(this, scroller)} stack=${compactStack(new Error().stack)}`,
      );
      markSuspicious("scrollIntoView");
      touchActivity();
    }
    return nativeScrollIntoView.apply(this, args);
  };
  const onScrollEnd = () => {
    if (!session) return;
    record(`scrollend top=${readTop()} ${stateLine()}`);
    touchActivity();
  };

  const capture = { capture: true, passive: true } as const;
  scroller.addEventListener("touchstart", onTouchStart, capture);
  scroller.addEventListener("touchmove", onTouchMove, capture);
  window.addEventListener("touchend", onTouchEnd, capture);
  window.addEventListener("touchcancel", onTouchEnd, capture);
  scroller.addEventListener("scroll", onScroll, { passive: true });
  scroller.addEventListener("scrollend", onScrollEnd, { passive: true });
  window.addEventListener("touchstart", onAnyTouchStart, capture);
  document.addEventListener("focusin", onFocusIn, true);
  window.visualViewport?.addEventListener("resize", onViewport);
  window.visualViewport?.addEventListener("scroll", onViewport);

  if (!helloSent) {
    helloSent = true;
    void upload("timeline.scrollDiagnostics.hello", randomHex(8), {
      "diagnostics.scrollend": "onscrollend" in scroller,
      "diagnostics.viewport": `${window.innerWidth}x${window.innerHeight}@${window.devicePixelRatio}`,
    });
  }

  return () => {
    if (quietTimer !== null) clearTimeout(quietTimer);
    finishSession();
    delete (scroller as { scrollTop?: number }).scrollTop;
    scroller.scrollTo = ownScrollTo;
    scroller.scrollBy = ownScrollBy;
    scroller.removeEventListener("touchstart", onTouchStart, true);
    scroller.removeEventListener("touchmove", onTouchMove, true);
    window.removeEventListener("touchend", onTouchEnd, true);
    window.removeEventListener("touchcancel", onTouchEnd, true);
    scroller.removeEventListener("scroll", onScroll);
    scroller.removeEventListener("scrollend", onScrollEnd);
    window.removeEventListener("touchstart", onAnyTouchStart, true);
    document.removeEventListener("focusin", onFocusIn, true);
    window.visualViewport?.removeEventListener("resize", onViewport);
    window.visualViewport?.removeEventListener("scroll", onViewport);
    if (HTMLElement.prototype.focus.name === "focusWithDiagnostics") {
      HTMLElement.prototype.focus = nativeFocus;
    }
    if (Element.prototype.scrollIntoView.name === "scrollIntoViewWithDiagnostics") {
      Element.prototype.scrollIntoView = nativeScrollIntoView;
    }
  };
}

/** Tag, role and label of an element, never its text. */
function describe(target: EventTarget | null, scroller: HTMLElement): string {
  if (!(target instanceof Element)) return "none";
  const label = target.getAttribute("aria-label") ?? target.getAttribute("data-slot") ?? "";
  const role = target.getAttribute("role") ?? "";
  const where = scroller.contains(target) ? "in" : "out";
  return `${target.tagName.toLowerCase()}${role ? `[${role}]` : ""}${label ? `(${label.slice(0, 40)})` : ""}:${where}`;
}

/** The list's own content heights, read from inline styles so nothing forces layout. */
function contentHeights(scroller: HTMLElement): string {
  const heights: string[] = [];
  for (const child of scroller.children) {
    const height = (child as HTMLElement).style?.height;
    if (height) heights.push(height.replace("px", ""));
  }
  return heights.join(",") || "-";
}

async function uploadSession(session: Session): Promise<void> {
  if (session.droppedLines > 0) session.lines.push(`(+${session.droppedLines} lines dropped)`);
  const parts: string[] = [];
  let current = "";
  for (const line of session.lines) {
    if (current.length + line.length + 1 > MAX_UPLOAD_CHARS_PER_SPAN && current.length > 0) {
      parts.push(current);
      current = "";
    }
    current += `${line}\n`;
  }
  if (current.length > 0) parts.push(current);
  for (const [index, log] of parts.entries()) {
    await upload("timeline.scrollDiagnostics", session.id, {
      "diagnostics.reason": session.suspicion ?? "",
      "diagnostics.part": `${index + 1}/${parts.length}`,
      "diagnostics.log": log,
    });
  }
}

async function upload(
  name: string,
  sessionId: string,
  attributes: Readonly<Record<string, string | boolean>>,
): Promise<void> {
  if (uploads >= MAX_UPLOADS_PER_PAGE) return;
  uploads += 1;
  const nowNanos = `${BigInt(Date.now()) * 1_000_000n}`;
  const allAttributes: Record<string, string | boolean> = {
    "diagnostics.build": TIMELINE_SCROLL_DIAGNOSTICS_BUILD,
    "diagnostics.session": sessionId,
    "diagnostics.userAgent": navigator.userAgent,
    ...attributes,
  };
  const body = {
    resourceSpans: [
      {
        resource: {
          attributes: [{ key: "service.name", value: { stringValue: "t3-web-scroll" } }],
        },
        scopeSpans: [
          {
            scope: { name: "timeline-scroll-diagnostics" },
            spans: [
              {
                traceId: randomHex(16),
                spanId: randomHex(8),
                name,
                kind: 1,
                startTimeUnixNano: nowNanos,
                endTimeUnixNano: nowNanos,
                attributes: Object.entries(allAttributes).map(([key, value]) => ({
                  key,
                  value: typeof value === "boolean" ? { boolValue: value } : { stringValue: value },
                })),
                events: [],
                links: [],
                status: { code: 0 },
              },
            ],
          },
        ],
      },
    ],
  };
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    const desktop = typeof window !== "undefined" && window.desktopBridge !== undefined;
    if (desktop) {
      const token = await readDesktopPrimaryBearerToken();
      if (token) headers.authorization = `Bearer ${token}`;
    }
    await fetch(resolvePrimaryEnvironmentHttpUrl("/api/observability/v1/traces"), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      credentials: desktop ? "omit" : "include",
      keepalive: true,
    });
  } catch {
    // Diagnostics never get in the way.
  }
}

function round(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : value;
}

function maxTop(scroller: HTMLElement): number {
  return round(scroller.scrollHeight - scroller.clientHeight);
}

function scrollTarget(args: readonly unknown[]): number | null {
  const [first, second] = args;
  if (typeof first === "object" && first !== null && "top" in first) {
    const top = (first as { top?: unknown }).top;
    return typeof top === "number" ? round(top) : null;
  }
  return typeof second === "number" ? round(second) : null;
}

function compactStack(stack: string | undefined): string {
  if (!stack) return "-";
  return stack
    .split("\n")
    .slice(1, 7)
    .map((frame) =>
      frame
        .trim()
        .replace(/^at /, "")
        .replace(/https?:\/\/[^/]+/, ""),
    )
    .join(" < ");
}

function randomHex(bytes: number): string {
  const values = new Uint8Array(bytes);
  crypto.getRandomValues(values);
  return Array.from(values, (value) => value.toString(16).padStart(2, "0")).join("");
}
