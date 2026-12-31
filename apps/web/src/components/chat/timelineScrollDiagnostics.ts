// @effect-diagnostics globalTimers:off globalDate:off - A field recorder for native scroll timing.
/**
 * Field diagnostics for timeline scrolling on phones.
 *
 * Samples writes to the timeline's scroll position (ours, the list
 * library's, anyone's), plus the touch, scroll and scrollend events around it.
 * A gesture session is uploaded to the host's trace log only when something
 * other than the finger moved the list: a scroll write during or shortly after
 * a touch, or the glide reversing with no finger down.
 *
 * Nothing from the conversation is recorded: only offsets, timings, state
 * flags and known writer names.
 */
import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";

export const TIMELINE_SCROLL_DIAGNOSTICS_BUILD = "scroll-diag-3";
/** Set to "on" to record on any device, or "off" to stop recording on a phone. */
export const TIMELINE_SCROLL_DIAGNOSTICS_STORAGE_KEY = "solla:scroll-diagnostics";

/** Quiet time after the last touch or scroll before a session is judged. */
const SESSION_QUIET_MS = 2_500;
const MAX_SESSION_MS = 8_000;
const MAX_SESSION_LINES = 128;
const MAX_UPLOAD_CHARS_PER_SPAN = 12_000;
const MAX_UPLOADS_PER_PAGE = 12;
const MAX_SESSIONS_PER_PAGE = 80;

const STATE_FIELDS = [
  "touch",
  "pointer",
  "native",
  "momentum",
  "fallback",
  "dir",
  "olderPending",
  "follow",
  "suppressed",
  "olderIntent",
  "anchor",
  "disclosure",
  "userScrolling",
  "settled",
  "verdict",
  "rows",
  "working",
  "olderLoading",
  "programmatic",
] as const;
const STATE_VALUES = new Set([
  "inactive",
  "scrolling",
  "settled",
  "older",
  "newer",
  "none",
  "waiting",
  "ready",
]);
export type TimelineScrollDiagnosticState = Readonly<
  Partial<Record<(typeof STATE_FIELDS)[number], string | number | boolean | null>>
>;

type TimelineWriter =
  | "readingAnchor"
  | "disclosure"
  | "followEnd"
  | "savedOffset"
  | "chatScrollToEnd";
let activeWriter: TimelineWriter | null = null;

/** Labels the scroll writes `run` makes, so the log can name our own writers. */
export function withTimelineScrollWriter<T>(writer: TimelineWriter, run: () => T): T {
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
let sessions = 0;
const installed = new WeakMap<HTMLElement, () => void>();

// scrollIntoView has no event. Share one hook across overlapping timelines
// so disposing them out of order cannot resurrect a removed recorder.
const intoViewListeners = new Set<(target: Element) => void>();
let restoreIntoView: (() => void) | undefined;

function observeIntoView(listener: (target: Element) => void): () => void {
  if (!intoViewListeners.size) {
    const original = Element.prototype.scrollIntoView;
    function observed(this: Element, ...args: Parameters<Element["scrollIntoView"]>) {
      for (const notify of intoViewListeners) notify(this);
      return original.apply(this, args);
    }
    Element.prototype.scrollIntoView = observed;
    restoreIntoView = () => {
      if (Element.prototype.scrollIntoView === observed)
        Element.prototype.scrollIntoView = original;
    };
  }
  intoViewListeners.add(listener);
  return () => {
    intoViewListeners.delete(listener);
    if (!intoViewListeners.size) {
      restoreIntoView?.();
      restoreIntoView = undefined;
    }
  };
}

interface Session {
  readonly id: string;
  readonly startedAt: number;
  log: string;
  lines: number;
  suspicion: string | null;
  touching: boolean;
  touchEndedAt: number | null;
  /** Finger travel this session: positive means toward older content. */
  fingerTravel: number;
  lastFingerY: number | null;
  lastTop: number;
  expiresAt: number;
}

export function installTimelineScrollDiagnostics(
  scroller: HTMLElement,
  readState: () => TimelineScrollDiagnosticState,
): () => void {
  installed.get(scroller)?.();
  if (
    sessions >= MAX_SESSIONS_PER_PAGE ||
    uploads >= MAX_UPLOADS_PER_PAGE ||
    Object.hasOwn(scroller, "scrollTop") ||
    !Object.isExtensible(scroller)
  )
    return () => {};
  const scrollTopDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
  if (!scrollTopDescriptor?.get || !scrollTopDescriptor.set) return () => {};
  const nativeGet = scrollTopDescriptor.get;
  const nativeSet = scrollTopDescriptor.set;
  const readTop = () => round(nativeGet.call(scroller) as number);
  const now = () => performance.now();

  let session: Session | null = null;
  let quietTimer: ReturnType<typeof setTimeout> | null = null;

  const finishSession = () => {
    if (quietTimer !== null) clearTimeout(quietTimer);
    quietTimer = null;
    const finished = session;
    session = null;
    if (!finished?.suspicion || uploads >= MAX_UPLOADS_PER_PAGE) return;
    void upload("timeline.scrollDiagnostics", finished.id, {
      "diagnostics.reason": finished.suspicion,
      "diagnostics.part": "1/1",
      "diagnostics.log": finished.log,
    });
  };
  const activeSession = () => {
    if (
      session &&
      (uploads >= MAX_UPLOADS_PER_PAGE ||
        now() >= session.expiresAt ||
        session.lines >= MAX_SESSION_LINES ||
        session.log.length >= MAX_UPLOAD_CHARS_PER_SPAN)
    ) {
      finishSession();
    }
    return session;
  };
  const record = (active: Session, line: string) => {
    active.lines++;
    const entry = `${round(now() - active.startedAt)} ${line}\n`;
    active.log += entry.slice(0, MAX_UPLOAD_CHARS_PER_SPAN - active.log.length);
  };
  const stateLine = () => {
    try {
      const state = readState();
      const fields = [];
      for (const key of STATE_FIELDS) {
        const value = state[key];
        if (
          value === null ||
          typeof value === "boolean" ||
          typeof value === "number" ||
          (typeof value === "string" && STATE_VALUES.has(value))
        )
          fields.push(`${key}=${value}`);
      }
      return fields.join(" ");
    } catch {
      return "state=?";
    }
  };
  const checkDeadline = () => {
    const active = activeSession();
    if (active) quietTimer = setTimeout(checkDeadline, Math.ceil(active.expiresAt - now()));
  };
  const touchActivity = (active: Session) => {
    active.expiresAt = Math.min(now() + SESSION_QUIET_MS, active.startedAt + MAX_SESSION_MS);
  };
  const startSession = () => {
    if (sessions >= MAX_SESSIONS_PER_PAGE || uploads >= MAX_UPLOADS_PER_PAGE) return null;
    sessions++;
    const startedAt = now();
    session = {
      id: randomHex(8),
      startedAt,
      lines: 0,
      log: "",
      suspicion: null,
      touching: false,
      touchEndedAt: null,
      fingerTravel: 0,
      lastFingerY: null,
      lastTop: readTop(),
      expiresAt: startedAt + SESSION_QUIET_MS,
    };
    quietTimer = setTimeout(checkDeadline, SESSION_QUIET_MS);
    record(session, `session top=${session.lastTop} max=${maxTop(scroller)} ${stateLine()}`);
    return session;
  };
  const onWrite = (method: string, value: number | readonly unknown[]) => {
    const active = activeSession();
    if (!active) return;
    const from = readTop();
    const offset =
      typeof value === "number" ? round(value) : Array.isArray(value) ? scrollTarget(value) : null;
    const target = method === "scrollBy" && offset !== null ? from + offset : offset;
    const sinceTouchEnd =
      active.touchEndedAt === null ? "-" : String(round(now() - active.touchEndedAt));
    record(
      active,
      `WRITE ${method} by=${activeWriter ?? "untagged"} from=${from} to=${target ?? "?"} ` +
        `touching=${active.touching} sinceTouchEnd=${sinceTouchEnd} ${stateLine()}`,
    );
    active.suspicion ??= `write:${activeWriter ?? "untagged"}`;
  };

  const setTop = function (this: HTMLElement, value: number) {
    onWrite("scrollTop", value);
    nativeSet.call(this, value);
  };
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: nativeGet,
    set: setTop,
  });
  const wrapMethod = (method: "scrollTo" | "scrollBy") => {
    const original = scroller[method];
    if (Object.hasOwn(scroller, method) || typeof original !== "function") return () => {};
    const wrapper = function (this: HTMLElement, ...args: unknown[]) {
      onWrite(method, args);
      return Reflect.apply(original, this, args);
    };
    scroller[method] = wrapper;
    return () => {
      if (scroller[method] === wrapper) Reflect.deleteProperty(scroller, method);
    };
  };
  const restoreScrollTo = wrapMethod("scrollTo");
  const restoreScrollBy = wrapMethod("scrollBy");

  const onTouchStart = (event: TouchEvent) => {
    const active = activeSession() ?? startSession();
    if (!active) return;
    active.touching = true;
    active.fingerTravel = 0;
    active.touchEndedAt = null;
    active.lastFingerY = event.touches[0]?.clientY ?? null;
    record(
      active,
      `touchstart y=${round(active.lastFingerY ?? NaN)} top=${readTop()} ${stateLine()}`,
    );
    touchActivity(active);
  };
  const onTouchMove = (event: TouchEvent) => {
    const active = activeSession();
    if (!active) return;
    const y = event.touches[0]?.clientY ?? null;
    if (y !== null && active.lastFingerY !== null) active.fingerTravel += y - active.lastFingerY;
    active.lastFingerY = y;
    record(active, `touchmove y=${round(y ?? NaN)} top=${readTop()}`);
    touchActivity(active);
  };
  const onTouchEnd = (event: TouchEvent) => {
    const active = activeSession();
    if (!active || event.touches.length > 0) return;
    active.touching = false;
    active.touchEndedAt = now();
    record(active, `touchend top=${readTop()} ${stateLine()}`);
    touchActivity(active);
  };
  const onScroll = () => {
    const active = activeSession();
    if (!active) return;
    const top = readTop();
    const delta = top - active.lastTop;
    active.lastTop = top;
    record(active, `scroll top=${top} d=${round(delta)} max=${maxTop(scroller)}`);
    const gestureDirection = Math.sign(-active.fingerTravel);
    if (
      !active.touching &&
      active.touchEndedAt !== null &&
      gestureDirection !== 0 &&
      Math.abs(delta) >= 1 &&
      Math.sign(delta) === -gestureDirection &&
      !active.suspicion
    ) {
      active.suspicion = "reversal";
      if (activeSession())
        record(
          active,
          `REVERSAL focus=${describe(document.activeElement, scroller)} ${stateLine()}`,
        );
    }
    touchActivity(active);
  };
  const onAnyTouchStart = (event: TouchEvent) => {
    const active = activeSession();
    if (!active || !(event.target instanceof Node) || scroller.contains(event.target)) return;
    record(active, `touchstart-outside target=${describe(event.target, scroller)}`);
  };
  const onFocusIn = (event: FocusEvent) => {
    const active = activeSession();
    if (!active) return;
    if (event.target instanceof Node && scroller.contains(event.target))
      active.suspicion ??= "focus";
    record(active, `FOCUS target=${describe(event.target, scroller)} top=${readTop()}`);
  };
  const onViewport = () => {
    const active = activeSession();
    const viewport = window.visualViewport;
    if (!active || !viewport) return;
    record(
      active,
      `viewport h=${round(viewport.height)} y=${round(viewport.offsetTop)} top=${readTop()}`,
    );
  };
  const stopIntoView = observeIntoView((target) => {
    const active = activeSession();
    if (!active || !scroller.contains(target)) return;
    record(active, `INTOVIEW target=${describe(target, scroller)}`);
    active.suspicion ??= "scrollIntoView";
  });
  const onScrollEnd = () => {
    const active = activeSession();
    if (!active) return;
    record(active, `scrollend top=${readTop()} ${stateLine()}`);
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

  const dispose = () => {
    if (installed.get(scroller) !== dispose) return;
    installed.delete(scroller);
    finishSession();
    stopIntoView();
    if (Object.getOwnPropertyDescriptor(scroller, "scrollTop")?.set === setTop)
      Reflect.deleteProperty(scroller, "scrollTop");
    restoreScrollTo();
    restoreScrollBy();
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
  };
  installed.set(scroller, dispose);
  return dispose;
}

function describe(target: EventTarget | null, scroller: HTMLElement): string {
  if (!(target instanceof Element)) return "none";
  const tag = target.matches("button,input,textarea,a,img,div") ? target.localName : "other";
  return `${tag}:${scroller.contains(target) ? "in" : "out"}`;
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
      referrerPolicy: "no-referrer",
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
  if (typeof first === "object" && first !== null) {
    // Never invoke a scroll option getter twice.
    try {
      const top: unknown = Object.getOwnPropertyDescriptor(first, "top")?.value;
      return typeof top === "number" ? round(top) : null;
    } catch {
      return null;
    }
  }
  return typeof second === "number" ? round(second) : null;
}

function randomHex(bytes: number): string {
  const values = new Uint8Array(bytes);
  crypto.getRandomValues(values);
  return Array.from(values, (value) => value.toString(16).padStart(2, "0")).join("");
}
