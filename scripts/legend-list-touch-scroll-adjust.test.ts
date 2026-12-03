// @effect-diagnostics globalDate:off globalTimers:off - Fake timers drive the distributed hook directly
// @effect-diagnostics nodeBuiltinImport:off - Exercises the distributed package runtime as a filesystem fixture.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const webRequire = NodeModule.createRequire(new URL("../apps/web/package.json", import.meta.url));
const mobileRequire = NodeModule.createRequire(
  new URL("../apps/mobile/package.json", import.meta.url),
);
const packageDir =
  process.env.SOLLA_LEGEND_PATCH_DIR ??
  NodePath.dirname(webRequire.resolve("@legendapp/list/react"));
const allBuilds = [
  { file: "react.mjs", directory: packageDir },
  { file: "react.js", directory: packageDir },
  {
    file: "react-native.mjs",
    directory:
      process.env.SOLLA_LEGEND_PATCH_DIR ??
      NodePath.dirname(mobileRequire.resolve("@legendapp/list/react-native")),
  },
  {
    file: "react-native.js",
    directory:
      process.env.SOLLA_LEGEND_PATCH_DIR ??
      NodePath.dirname(mobileRequire.resolve("@legendapp/list/react-native")),
  },
] as const;
const cleanups: Array<() => void> = [];

// The distributed helpers that size rows and place their containers, run at a
// chosen device pixel ratio.
function loadRowPlacement(file: "react.mjs" | "react.js", devicePixelRatio = 1) {
  const source = NodeFS.readFileSync(NodePath.join(packageDir, file), "utf8");
  const placementSource = source.slice(
    source.indexOf("function getDevicePixelRatio("),
    source.indexOf("function isNullOrUndefined("),
  );
  return new Function(
    "window",
    "POSITION_OUT_OF_VIEW",
    `${placementSource}; return { roundSize, snapPosition };`,
  )({ devicePixelRatio }, -1e7) as {
    roundSize: (size: number) => number;
    snapPosition: (position: number) => number;
  };
}

// Run the distributed ScrollAdjust hook itself, with its native event targets
// and signal subscriptions. Layout is represented by the same adjustment signal
// used by LegendList's data, item-size, and header-size paths.
function mountScrollAdjust(
  file: "react.mjs" | "react.js",
  enabled = true,
  options: { readonly supportsScrollEnd?: boolean } = {},
) {
  const source = NodeFS.readFileSync(NodePath.join(packageDir, file), "utf8");
  const hookSource = source.slice(
    source.indexOf("function getScrollAdjustAxis("),
    source.indexOf("var SnapWrapper ="),
  );
  const windowTarget = new EventTarget();
  const scrollWrites = vi.fn();
  let reconcileNativeRequest = () => {};
  const writeOffset = (top: number, left: number) => {
    element.scrollTop = Math.max(0, Math.min(element.scrollHeight - element.clientHeight, top));
    element.scrollLeft = Math.max(0, Math.min(element.scrollWidth - element.clientWidth, left));
  };
  const element = Object.assign(new EventTarget(), {
    scrollTop: 1_000,
    scrollLeft: 0,
    scrollHeight: 5_000,
    clientHeight: 600,
    scrollWidth: 5_000,
    clientWidth: 600,
    ownerDocument: { defaultView: windowTarget },
    querySelector: () => null,
    scrollBy: vi.fn(({ top = 0, left = 0 }: { top?: number; left?: number }) => {
      scrollWrites();
      reconcileNativeRequest = () =>
        writeOffset(element.scrollTop + top, element.scrollLeft + left);
      reconcileNativeRequest();
    }),
    scrollTo: vi.fn(
      ({ top = element.scrollTop, left = element.scrollLeft }: { top?: number; left?: number }) => {
        scrollWrites();
        reconcileNativeRequest = () => writeOffset(top, left);
        reconcileNativeRequest();
      },
    ),
    ...(options.supportsScrollEnd ? { onscrollend: null } : {}),
  });
  const state: {
    props: {
      horizontal: boolean;
      maintainVisibleContentPosition: { deferDuringTouch?: boolean };
    };
    refScroller: { current: { getScrollableNode: () => typeof element } };
    scroll: number;
    scrollPending: number;
    cancelDeferredScrollAdjust?: () => void;
    pendingScrollResolve?: () => void;
    didFinishInitialScroll?: boolean;
    initialScroll?: { viewPosition: number };
    initialScrollSession?: { kind: string } | undefined;
    scrollingTo?: { isInitialScroll: boolean } | undefined;
    preservedEndAnchorCorrection?: unknown;
    scrollLength?: number;
    lastNativeScroll?: number;
    lastNativeScrollTime?: number;
  } = {
    props: { horizontal: false, maintainVisibleContentPosition: { deferDuringTouch: enabled } },
    refScroller: { current: { getScrollableNode: () => element } },
    scroll: 1_000,
    scrollPending: 1_000,
  };
  const ctx = { state };
  const values = new Map<string, unknown>();
  const row = { id: "reading-row" };
  const layoutState = Object.assign(state, {
    props: { ...state.props, data: [row] },
    idCache: [row.id],
    positions: [1_200],
    columns: [1],
    columnSpans: [1],
    sizes: new Map([[row.id, 200]]),
  });
  values.set("containerItemData0", row);
  values.set("totalSize", 5_000);
  values.set("otherAxisSize", 400);
  values.set("readyToRender", true);
  const peek = (_ctx: unknown, key: string) => values.get(key);
  const set = (_ctx: unknown, key: string, value: unknown) => values.set(key, value);
  const syncSource = source.slice(
    source.indexOf("function syncMountedContainer("),
    source.indexOf("// src/core/prepareColumnStartState.ts"),
  );
  const syncRow = new Function(
    "peek$",
    "set$",
    "toPhysicalHorizontalItemPosition",
    "POSITION_OUT_OF_VIEW",
    `${syncSource}; return syncMountedContainer;`,
  )(peek, set, (_state: unknown, position: number) => position, -1e6);
  // Use the real slot style as well as its logical position. Pending touch
  // compensation must update rows even without a new range calculation.
  const positionSource = source.slice(
    source.indexOf("var PositionViewState ="),
    source.indexOf("var PositionViewSticky ="),
  );
  const renderPosition = new Function(
    "typedMemo",
    "useArr$",
    "isArray",
    "POSITION_OUT_OF_VIEW",
    "baseCss",
    "React3",
    "React3__namespace",
    "snapPosition",
    `${positionSource};return PositionViewState;`,
  )(
    (component: unknown) => component,
    (keys: string[]) => keys.map((key) => values.get(key)),
    Array.isArray,
    -1e6,
    {},
    { createElement: (_tag: unknown, props: unknown) => ({ props }) },
    { createElement: (_tag: unknown, props: unknown) => ({ props }) },
    loadRowPlacement(file).snapPosition,
  );
  const bottomSource = source.slice(
    source.indexOf("function checkAtBottom("),
    source.indexOf("// src/utils/hasActiveMVCPAnchorLock.ts"),
  );
  const checkBottom = new Function(
    "getContentSize",
    "getContentInsetEnd",
    "set$",
    "peek$",
    "EDGE_POSITION_EPSILON",
    "hasActiveInitialScroll",
    `${bottomSource};return checkAtBottom;`,
  )(
    () => Number(values.get("totalSize")),
    () => 0,
    set,
    peek,
    1,
    () => true,
  );
  const containerSource = source.slice(
    source.indexOf("var ContainersInner ="),
    source.indexOf("var Containers ="),
  );
  const renderContainer = new Function(
    "typedMemo",
    "useRef",
    "useStateContext",
    "isHorizontalRTL",
    "useArr$",
    "useDOMOrder",
    "React3",
    "React3__namespace",
    `${containerSource};return ContainersInner;`,
  )(
    (component: unknown) => component,
    () => ({ current: null }),
    () => ctx,
    () => false,
    (keys: string[]) => keys.map((key) => values.get(key)),
    () => {},
    {
      useRef: () => ({ current: null }),
      createElement: (_tag: unknown, props: unknown) => ({ props }),
    },
    {
      useRef: () => ({ current: null }),
      createElement: (_tag: unknown, props: unknown) => ({ props }),
    },
  );
  let trackRenderedExtent = false;
  const reconcileLayout = () => {
    syncRow(ctx, 0, 0, { scrollAdjustPending: Number(values.get("scrollAdjustPending")) || 0 });
    if (trackRenderedExtent) {
      element.scrollHeight = renderedExtent();
      element.scrollTop = Math.min(element.scrollTop, element.scrollHeight - element.clientHeight);
    }
  };
  const renderedExtent = () =>
    renderContainer({ horizontal: false, numColumns: 1 }).props.style.height as number;
  reconcileLayout();
  const listeners = new Map<string, () => void>();
  const effects: Array<() => (() => void) | undefined> = [];
  const react = {
    useRef: <T>(current: T) => ({ current }),
    useCallback: <T>(callback: T) => callback,
    useEffect: (effect: () => (() => void) | undefined) => effects.push(effect),
  };
  const updateScroll = vi.fn((_ctx: unknown, offset: number) => {
    state.scroll = offset;
  });
  const clearInitialSource = source.slice(
    source.indexOf("function clearPreservedInitialScrollTargetTimeout("),
    source.indexOf("function finishInitialScroll("),
  );
  const clearInitialTarget = new Function(
    "setInitialScrollSession",
    `${clearInitialSource};return clearPreservedInitialScrollTarget;`,
  )((current: typeof state) => {
    current.initialScrollSession = undefined;
  });
  const hook = new Function(
    "React3",
    "React3__namespace",
    "useStateContext",
    "peek$",
    "useValueListener$",
    "updateScroll",
    "LEGEND_LIST_CONTENT_CONTAINER_CLASS",
    "set$",
    "calculateItemsInView",
    "flushSync",
    "ReactDOM",
    "clearPreservedInitialScrollTarget",
    `${hookSource}\nreturn ScrollAdjust;`,
  )(
    react,
    react,
    () => ctx,
    (_ctx: unknown, key: string) => values.get(key),
    (key: string, callback: () => void) => listeners.set(key, callback),
    updateScroll,
    "legend-list-content-container",
    set,
    reconcileLayout,
    (commit: () => void) => commit(),
    { flushSync: (commit: () => void) => commit() },
    clearInitialTarget,
  );
  hook();
  const dispose = effects.map((effect) => effect()).filter((effect) => effect !== undefined);
  cleanups.push(() => dispose.forEach((cleanup) => cleanup()));

  const adjust = (delta: number) => {
    state.scroll += delta;
    values.set("scrollAdjust", (Number(values.get("scrollAdjust")) || 0) + delta);
    listeners.get("scrollAdjust")?.();
  };
  const preservedSource = source.slice(
    source.indexOf("function getPreservedEndAnchorOffsetDiff("),
    source.indexOf("function clearFinishedBootstrapInitialScrollTargetIfMovedAway("),
  );
  const schedulePreservedEnd = new Function(
    "isOffsetInitialScrollSession",
    "resolveInitialScrollOffset",
    "getObservedBootstrapInitialScrollOffset",
    "DEFAULT_BOOTSTRAP_REVEAL_EPSILON",
    "requestAdjust",
    `${preservedSource};return schedulePreservedEndAnchorCorrection;`,
  )(
    () => false,
    () => element.scrollHeight - (state.scrollLength ?? element.clientHeight),
    () => element.scrollTop,
    1,
    (_ctx: unknown, delta: number) => adjust(delta),
  );
  return {
    element,
    scrollWrites,
    reconcileNativeRequest: () => reconcileNativeRequest(),
    retargetPreservedEnd: () => schedulePreservedEnd(ctx),
    queuePreservedEnd: (finished = true, active = false) => {
      state.didFinishInitialScroll = finished;
      state.initialScroll = { viewPosition: 1 };
      state.initialScrollSession = { kind: "bootstrap" };
      state.scrollingTo = active ? { isInitialScroll: true } : undefined;
      state.lastNativeScroll = element.scrollTop;
      state.lastNativeScrollTime = Date.now();
      state.scrollLength = element.clientHeight - 60;
      schedulePreservedEnd(ctx);
    },
    input: (type: string, fields: Record<string, unknown> = {}) =>
      element.dispatchEvent(Object.assign(new Event(type), fields)),
    rowViewportTop: () =>
      renderPosition({ id: 0, horizontal: false }).props.style.top +
      (Number(values.get("headerSize")) || 0) -
      element.scrollTop,
    cancel: () => state.cancelDeferredScrollAdjust?.(),
    resizeHeader: (delta: number) => {
      values.set("headerSize", (Number(values.get("headerSize")) || 0) + delta);
      adjust(delta);
    },
    isAtEnd: () => {
      Object.assign(state, { queuedInitialLayout: true, scrollLength: element.clientHeight });
      checkBottom(ctx);
      return values.get("isAtEnd");
    },
    renderedExtent,
    remeasureAbove: (delta: number) => {
      trackRenderedExtent = true;
      layoutState.positions[0]! += delta;
      values.set("totalSize", Number(values.get("totalSize")) + delta);
      adjust(delta);
      reconcileLayout();
    },
    state,
    updateScroll,
    touchStart: () => element.dispatchEvent(new Event("touchstart")),
    touchEnd: () => windowTarget.dispatchEvent(new Event("touchend")),
    wheel: (deltaY: number, deltaX = 0) =>
      element.dispatchEvent(Object.assign(new Event("wheel"), { deltaY, deltaX })),
    scrollEnd: () => element.dispatchEvent(new Event("scrollend")),
    scrollTo: (offset: number) => {
      element.scrollTop = state.scroll = offset;
      state.lastNativeScroll = offset;
      state.lastNativeScrollTime = Date.now();
      element.dispatchEvent(new Event("scroll"));
    },
    adjust,
    dispose: () => dispose.forEach((cleanup) => cleanup()),
    explicitScrollToEnd: () => {
      const imperativeSource = source.slice(
        source.indexOf("function createImperativeHandle("),
        source.indexOf("// src/utils/getAlwaysRenderIndices.ts"),
      );
      const schedule = vi.fn();
      const handle = new Function(
        "ctx",
        "schedule",
        `${imperativeSource}\nreturn createImperativeHandle(ctx, schedule);`,
      )(ctx, schedule);
      void handle.scrollToEnd({ animated: false });
      state.pendingScrollResolve?.();
      return schedule;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (callback: (time: number) => void) =>
    setTimeout(() => callback(performance.now()), 16),
  );
});
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each(["react.mjs", "react.js"] as const)("LegendList %s touch adjustments", (file) => {
  it.each([300, -250])(
    "keeps the reading row and native range stable while geometry changes by %i",
    (delta) => {
      const view = mountScrollAdjust(file);
      const initialTop = view.rowViewportTop();
      const initialExtent = view.renderedExtent();
      view.touchStart();
      view.remeasureAbove(delta);
      expect(view.rowViewportTop()).toBe(initialTop);
      expect(view.renderedExtent()).toBe(initialExtent);
      expect(view.scrollWrites).not.toHaveBeenCalled();
      view.touchEnd();
      view.scrollTo(700);
      expect(view.rowViewportTop()).toBe(initialTop + 300);
      view.scrollEnd();
      expect(view.rowViewportTop()).toBe(initialTop + 300);
      expect(view.renderedExtent()).toBe(initialExtent + delta);
      expect(view.element.scrollTop).toBe(700 + delta);
    },
  );

  it.each([300, -250])(
    "rebases a correction of %i at the end without an intermediate range clamp",
    (delta) => {
      const view = mountScrollAdjust(file);
      view.scrollTo(4_400);
      const initialTop = view.rowViewportTop();
      view.touchStart();
      view.remeasureAbove(delta);
      expect(view.element.scrollHeight).toBe(5_000);
      expect(view.element.scrollTop).toBe(4_400);
      expect(view.rowViewportTop()).toBe(initialTop);
      view.touchEnd();
      view.scrollEnd();
      expect(view.element.scrollTop).toBe(4_400 + delta);
      expect(view.element.scrollHeight).toBe(5_000 + delta);
      expect(view.rowViewportTop()).toBe(initialTop);
      if (delta < 0) expect(view.scrollWrites).not.toHaveBeenCalled();
    },
  );

  it("keeps the reading row stable when WebKit reconciles a settled native request", () => {
    const view = mountScrollAdjust(file);
    const top = view.rowViewportTop();
    view.touchStart();
    view.remeasureAbove(188);
    view.touchEnd();
    view.scrollEnd();
    expect(view.rowViewportTop()).toBe(top);
    expect(view.scrollWrites).toHaveBeenCalledOnce();
    // Safari 26.5 applied the same relative delta again on its asynchronous
    // native commit, without another JS write. Reapplying a destination is safe.
    view.reconcileNativeRequest();
    expect(view.rowViewportTop()).toBe(top);
    expect(view.element.scrollTop).toBe(1_188);
    expect(view.scrollWrites).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "preserves the other axis when settling (horizontal: %s)",
    (horizontal) => {
      const view = mountScrollAdjust(file);
      view.state.props.horizontal = horizontal;
      view.element.scrollTop = horizontal ? 37 : 1_000;
      view.element.scrollLeft = horizontal ? 1_000 : 37;
      view.touchStart();
      view.adjust(50);
      expect(view.scrollWrites).not.toHaveBeenCalled();
      view.touchEnd();
      view.scrollEnd();
      expect(view.element.scrollTop).toBe(horizontal ? 37 : 1_050);
      expect(view.element.scrollLeft).toBe(horizontal ? 1_050 : 37);
      expect(view.element.scrollTo).toHaveBeenCalledExactlyOnceWith({
        behavior: "auto",
        [horizontal ? "left" : "top"]: 1_050,
      });
    },
  );

  it("compensates a header resize without waiting for another scroll or row calculation", () => {
    const view = mountScrollAdjust(file);
    const top = view.rowViewportTop();
    view.touchStart();
    view.resizeHeader(80);
    expect(view.rowViewportTop()).toBe(top);
    expect(view.scrollWrites).not.toHaveBeenCalled();
    view.touchEnd();
    view.scrollEnd();
    expect(view.rowViewportTop()).toBe(top);
  });

  it.each(["cancel", "disable"] as const)(
    "removes row and extent compensation together on %s without scrolling",
    (reason) => {
      const view = mountScrollAdjust(file);
      const top = view.rowViewportTop();
      view.touchStart();
      view.remeasureAbove(100);
      expect(view.rowViewportTop()).toBe(top);
      if (reason === "cancel") view.cancel();
      else {
        view.state.props.maintainVisibleContentPosition = {};
        view.touchEnd();
        view.scrollEnd();
      }
      expect(view.rowViewportTop()).toBe(top + 100);
      expect(view.renderedExtent()).toBe(5_100);
      expect(view.scrollWrites).not.toHaveBeenCalled();
    },
  );

  it("reports the rendered end while a negative correction is still pending", () => {
    const view = mountScrollAdjust(file);
    view.scrollTo(4_300);
    view.touchStart();
    view.remeasureAbove(-100);
    expect(view.renderedExtent()).toBe(5_000);
    expect(view.isAtEnd()).toBe(false);
    view.scrollTo(4_400);
    expect(view.isAtEnd()).toBe(true);
  });

  it.each(["touchstart", "pointerdown", "wheel", "keydown"])(
    "cancels a queued finished-bootstrap correction on %s before it can reclaim the viewport",
    (type) => {
      const view = mountScrollAdjust(file);
      view.queuePreservedEnd();
      view.input(type, { deltaY: -30, key: "ArrowUp" });
      view.scrollTo(700);
      // Safari's toolbar changes viewport height after the user's first input.
      view.state.scrollLength = 500;
      expect(view.retargetPreservedEnd()).toBe(false);
      vi.advanceTimersByTime(32);
      view.touchEnd();
      vi.advanceTimersByTime(200);
      expect(view.state.initialScroll).toBeUndefined();
      expect(view.state.preservedEndAnchorCorrection).toBeUndefined();
      expect(view.element.scrollTop).toBe(700);
      expect(view.scrollWrites).not.toHaveBeenCalled();
    },
  );

  it.each([
    [false, false],
    [true, true],
  ])("preserves unfinished or active initial scrolling (%s, %s)", (finished, active) => {
    const view = mountScrollAdjust(file);
    view.queuePreservedEnd(finished, active);
    view.touchStart();
    expect(view.state.initialScroll).toBeDefined();
  });

  it("does not cancel bootstrap on an unrelated modifier key", () => {
    const view = mountScrollAdjust(file);
    view.queuePreservedEnd();
    view.input("keydown", { key: "Shift" });
    expect(view.state.initialScroll).toBeDefined();
    view.dispose();
  });

  it("retains each delta once and applies it relative to the final native position", () => {
    const view = mountScrollAdjust(file);
    view.touchStart();
    view.adjust(30);
    view.adjust(20);
    expect(view.scrollWrites).not.toHaveBeenCalled();
    expect(view.state.scroll).toBe(1_000);
    view.touchEnd();
    view.scrollTo(650);
    view.adjust(-10);
    expect(view.scrollWrites).not.toHaveBeenCalled();

    view.scrollEnd();
    expect(view.element.scrollTop).toBe(690);
    expect(view.element.scrollTo).toHaveBeenCalledExactlyOnceWith({
      behavior: "auto",
      top: 690,
    });
    expect(view.updateScroll).toHaveBeenLastCalledWith(expect.anything(), 690, true, {
      markHasScrolled: false,
    });
    vi.advanceTimersByTime(1_000);
    expect(view.scrollWrites).toHaveBeenCalledTimes(1);
  });

  it("waits for released contact and quiet momentum when scrollend is unavailable", () => {
    const view = mountScrollAdjust(file);
    view.touchStart();
    view.adjust(50);
    view.scrollEnd();
    vi.advanceTimersByTime(1_000);
    expect(view.scrollWrites).not.toHaveBeenCalled();
    view.touchEnd();
    vi.advanceTimersByTime(140);
    view.scrollTo(700);
    vi.advanceTimersByTime(140);
    view.scrollTo(600);
    vi.advanceTimersByTime(149);
    expect(view.scrollWrites).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(view.element.scrollTop).toBe(650);
    expect(view.scrollWrites).toHaveBeenCalledTimes(1);
  });

  it("waits for native scrollend across long render pauses during touch momentum", () => {
    const view = mountScrollAdjust(file, true, { supportsScrollEnd: true });
    view.touchStart();
    view.scrollTo(950);
    view.touchEnd();
    view.scrollTo(800);
    view.adjust(-300);
    // Main-thread render stalls >150ms on mobile must never flush a scrollTo mid-glide.
    vi.advanceTimersByTime(450);
    expect(view.scrollWrites).not.toHaveBeenCalled();
    view.scrollTo(700);
    vi.advanceTimersByTime(300);
    expect(view.scrollWrites).not.toHaveBeenCalled();
    view.scrollEnd();
    expect(view.scrollWrites).toHaveBeenCalledTimes(1);
    expect(view.element.scrollTop).toBe(400);
  });

  it("still settles a tap without scrolling after 150ms when scrollend is supported", () => {
    const view = mountScrollAdjust(file, true, { supportsScrollEnd: true });
    view.touchStart();
    view.adjust(80);
    view.touchEnd();
    vi.advanceTimersByTime(149);
    expect(view.scrollWrites).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(view.scrollWrites).toHaveBeenCalledTimes(1);
    expect(view.element.scrollTop).toBe(1_080);
  });

  it("clamps a negative settled target offset to zero instead of going negative", () => {
    const view = mountScrollAdjust(file, true, { supportsScrollEnd: true });
    view.element.scrollTop = 200;
    view.touchStart();
    view.scrollTo(150);
    view.adjust(-500);
    view.touchEnd();
    view.scrollEnd();
    expect(view.element.scrollTop).toBe(0);
    expect(view.state.scroll).toBe(0);
  });

  it("discards obsolete pending corrections when an explicit scroll supersedes them", () => {
    const view = mountScrollAdjust(file);
    view.touchStart();
    view.adjust(90);
    view.touchEnd();
    expect(view.explicitScrollToEnd()).toHaveBeenCalledOnce();
    view.scrollTo(4_400);
    view.scrollEnd();
    vi.advanceTimersByTime(1_000);
    expect(view.scrollWrites).not.toHaveBeenCalled();
    expect(view.element.scrollTop).toBe(4_400);
  });

  it("drops the old reading anchor when the caller resumes following the end", () => {
    const view = mountScrollAdjust(file);
    view.touchStart();
    view.adjust(60);
    view.touchEnd();
    view.state.props.maintainVisibleContentPosition = {};
    view.scrollTo(4_400);
    view.scrollEnd();
    expect(view.scrollWrites).not.toHaveBeenCalled();
  });

  it("keeps immediate corrections for callers that did not opt in", () => {
    const view = mountScrollAdjust(file, false);
    view.touchStart();
    view.adjust(50);
    expect(view.element.scrollTop).toBe(1_050);
    expect(view.scrollWrites).toHaveBeenCalledOnce();
    expect(view.element.scrollBy).toHaveBeenCalledExactlyOnceWith({
      behavior: "auto",
      left: 0,
      top: 50,
    });
    expect(view.element.scrollTo).not.toHaveBeenCalled();
  });

  it("defers when following the end enables MVCP after touchstart", () => {
    const view = mountScrollAdjust(file, false);
    view.touchStart();
    // Touchmove releases follow mode after the native touchstart listener ran.
    view.state.props.maintainVisibleContentPosition.deferDuringTouch = true;
    view.adjust(50);
    expect(view.scrollWrites).not.toHaveBeenCalled();
    view.touchEnd();
    view.scrollTo(700);
    view.scrollEnd();
    expect(view.element.scrollTop).toBe(750);
    expect(view.scrollWrites).toHaveBeenCalledOnce();
  });

  it("keeps observing contact through a disabled correction", () => {
    const view = mountScrollAdjust(file, false);
    view.touchStart();
    view.adjust(20);
    view.scrollWrites.mockClear();
    view.state.props.maintainVisibleContentPosition.deferDuringTouch = true;
    view.adjust(30);
    expect(view.scrollWrites).not.toHaveBeenCalled();
    view.touchEnd();
    view.scrollEnd();
    expect(view.element.scrollTop).toBe(1_050);
    expect(view.scrollWrites).toHaveBeenCalledOnce();
  });

  it.each(["before", "after"] as const)(
    "credits an extent clamp that happens %s the adjustment signal",
    (when) => {
      const view = mountScrollAdjust(file);
      view.element.scrollHeight = 1_600;
      view.touchStart();
      if (when === "before") {
        view.element.scrollHeight = 1_500;
        view.scrollTo(900);
      }
      view.adjust(-100);
      if (when === "after") {
        view.element.scrollHeight = 1_500;
        view.scrollTo(900);
      }
      view.touchEnd();
      view.scrollEnd();
      expect(view.element.scrollTop).toBe(900);
      expect(view.scrollWrites).not.toHaveBeenCalled();
    },
  );

  it("credits only the portion forced by the new extent", () => {
    const view = mountScrollAdjust(file);
    view.element.scrollHeight = 1_600;
    view.touchStart();
    view.adjust(-150);
    view.element.scrollHeight = 1_500;
    view.scrollTo(900);
    view.touchEnd();
    view.scrollEnd();
    expect(view.element.scrollTop).toBe(850);
    expect(view.element.scrollTo).toHaveBeenCalledExactlyOnceWith({
      behavior: "auto",
      top: 850,
    });
  });

  it("preserves upward motion below a shrinking end instead of treating it as a clamp", () => {
    const view = mountScrollAdjust(file);
    view.element.scrollHeight = 1_600;
    view.touchStart();
    view.adjust(-100);
    view.element.scrollHeight = 1_500;
    view.scrollTo(800);
    view.touchEnd();
    view.scrollEnd();
    expect(view.element.scrollTop).toBe(700);
    expect(view.scrollWrites).toHaveBeenCalledOnce();
  });

  it("does not apply pending corrections or retain input handlers after unmount", () => {
    const view = mountScrollAdjust(file);
    view.touchStart();
    view.adjust(80);
    view.touchEnd();
    view.dispose();
    view.scrollEnd();
    vi.advanceTimersByTime(1_000);
    expect(view.scrollWrites).not.toHaveBeenCalled();
    expect(view.state.cancelDeferredScrollAdjust).toBeUndefined();
  });

  it.each([300, -250])(
    "defers wheel adjustments by %i without scrollBy writes and applies relative to final offset",
    (delta) => {
      const view = mountScrollAdjust(file);
      const initialTop = view.rowViewportTop();
      const initialExtent = view.renderedExtent();
      view.wheel(40);
      view.remeasureAbove(delta);
      expect(view.rowViewportTop()).toBe(initialTop);
      expect(view.renderedExtent()).toBe(initialExtent);
      expect(view.scrollWrites).not.toHaveBeenCalled();
      view.scrollTo(1_250);
      expect(view.rowViewportTop()).toBe(initialTop - 250);
      view.scrollEnd();
      expect(view.rowViewportTop()).toBe(initialTop - 250);
      expect(view.renderedExtent()).toBe(initialExtent + delta);
      expect(view.element.scrollTop).toBe(1_250 + delta);
      expect(view.scrollWrites).toHaveBeenCalledOnce();
    },
  );

  it("rebases pending positive adjustment when continuous upward wheel reaches the top", () => {
    const view = mountScrollAdjust(file);
    view.scrollTo(40);
    const initialTop = view.rowViewportTop();
    view.wheel(-40);
    view.remeasureAbove(200);
    expect(view.scrollWrites).not.toHaveBeenCalled();
    view.scrollTo(0);
    expect(view.rowViewportTop()).toBe(initialTop + 40);
    // Reaching scrollTop 0 with pending positive content above rebases right away
    // so continued upward wheeling does not hit a premature top wall.
    view.wheel(-40);
    expect(view.element.scrollTop).toBe(200);
    expect(view.rowViewportTop()).toBe(initialTop + 40);
    expect(view.scrollWrites).toHaveBeenCalledOnce();
  });

  it("applies immediate fallback adjustment relative to live scrollTop when state.scroll lags", () => {
    const view = mountScrollAdjust(file, false);
    // Simulate downward scrolling whose rAF emitScroll has not updated state.scroll yet.
    view.element.scrollTop = 1_180;
    view.adjust(40);
    expect(view.element.scrollBy).toHaveBeenCalledExactlyOnceWith({
      behavior: "auto",
      left: 0,
      top: 40,
    });
    expect(view.element.scrollTop).toBe(1_220);
    expect(view.state.scroll).toBe(1_220);
    expect(view.state.scrollPending).toBe(1_220);
  });
});

describe.each(allBuilds)("LegendList $file downward scroll stability", (build) => {
  it("keeps downward draw-distance buffer when scroll velocity resets to 0 mid-scroll", () => {
    const source = NodeFS.readFileSync(NodePath.join(build.directory, build.file), "utf8");
    const fnSrc = source.slice(
      source.indexOf("function calculateItemsInView("),
      source.indexOf("// src/core/updateAnchoredEndSpace.ts"),
    );
    const count = 400;
    const rowSize = 100;
    const data = Array.from({ length: count }, (_, index) => ({ id: `row-${index}` }));
    const positions = Array.from({ length: count }, (_, index) => index * rowSize);
    const idCache = data.map((row) => row.id);
    const indexByKey = new Map(data.map((row, index) => [row.id, index]));
    const sizes = new Map(data.map((row) => [row.id, rowSize]));
    const values = new Map<string, unknown>([
      ["numContainers", 200],
      ["numColumns", 1],
      ["stylePaddingTop", 0],
      ["alignItemsAtEndPadding", 0],
      ["headerSize", 0],
      ["totalSize", count * rowSize],
      ["activeStickyIndex", -1],
    ]);
    const state: Record<string, unknown> = {
      columns: Array.from({ length: count }, () => 1),
      containerItemKeys: new Set<string>(),
      enableScrollForNextCalculateItemsInView: false,
      idCache,
      indexByKey,
      minIndexSizeChanged: undefined,
      positions,
      props: {
        alwaysRenderIndicesArr: [],
        alwaysRenderIndicesSet: new Set<number>(),
        data,
        getItemType: undefined,
        keyExtractor: (item: { id: string }) => item.id,
        onStickyHeaderChange: undefined,
        stickyHeaderIndicesArr: [],
        stickyHeaderIndicesSet: new Set<number>(),
      },
      queuedInitialLayout: true,
      scroll: 20_000,
      scrollForNextCalculateItemsInView: undefined,
      scrollLength: 800,
      sizes,
      sizesKnown: new Map(sizes),
      startBufferedId: undefined,
      stickyContainerPool: new Set<number>(),
      viewabilityConfigCallbackPairs: undefined,
    };
    const ctx = { state };
    const calculateItemsInView = new Function(
      "Platform",
      "batchedUpdates",
      "getEffectiveDrawDistance",
      "peek$",
      "set$",
      "getContentSize",
      "getScrollVelocity",
      "hasActiveInitialScroll",
      "resolveInitialScrollOffset",
      "getPendingScrollAdjust",
      "findCurrentStickyIndex",
      "resetLayoutCachesForDataChange",
      "prepareMVCP",
      "updateItemPositions",
      "checkMVCP",
      "getId",
      "getItemSize",
      "isNullOrUndefined",
      "POSITION_OUT_OF_VIEW",
      "findFirstVisibleIndexInCachedRange",
      "getIdsInVisibleRange",
      "trackVisibleRange",
      "maybeEmitFirstVisibleItemChanged",
      "updateViewabilityForCachedRange",
      "updateViewableItems",
      "getItemType",
      "isInMVCPActiveMode",
      "handleStickyRecycling",
      "findAvailableContainers",
      "getExpandedContainerPoolSize",
      "syncMountedContainer",
      "handleStickyActivation",
      "checkAllSizesKnown",
      "setDidLayout",
      "evaluateBootstrapInitialScroll",
      "handleInitialScrollLayoutReady",
      `${fnSrc}\nreturn calculateItemsInView;`,
    )(
      { OS: build.file.startsWith("react-native") ? "ios" : "web" },
      (fn: () => void) => fn(),
      () => 6_000,
      (_c: unknown, key: string) => values.get(key),
      (_c: unknown, key: string, value: unknown) => values.set(key, value),
      () => count * rowSize,
      () => 0,
      () => false,
      () => 0,
      () => 0,
      () => -1,
      () => {},
      () => undefined,
      () => {},
      () => {},
      (_s: unknown, index: number) => idCache[index],
      () => rowSize,
      (v: unknown) => v === null || v === undefined,
      -1e7,
      () => -1,
      () => [],
      (
        range: { startNoBuffer: number | null; endNoBuffer: number | null },
        index: number,
        top: number,
        size: number,
        scroll: number,
        scrollBottom: number,
      ) => {
        if (top + size > scroll && top < scrollBottom) {
          range.startNoBuffer ??= index;
          range.endNoBuffer = index;
        }
      },
      () => {},
      () => {},
      () => {},
      () => "default",
      () => false,
      () => {},
      () => [],
      () => 200,
      () => {},
      () => {},
      () => {},
      () => {},
      () => {},
      () => {},
    ) as (ctx: unknown, params?: { scrollVelocity?: number }) => void;

    calculateItemsInView(ctx, { scrollVelocity: 1 });
    const downRange = [state.startBuffered, state.endBuffered];
    expect(downRange).toEqual([170, 298]);

    // Clearing scrollHistory resets velocity to 0; downward buffer must not flip upward.
    calculateItemsInView(ctx, { scrollVelocity: 0 });
    expect([state.startBuffered, state.endBuffered]).toEqual(downRange);

    // Explicitly scrolling upward switches to the upward-biased buffer and holds it at speed 0.
    calculateItemsInView(ctx, { scrollVelocity: -1 });
    const upRange = [state.startBuffered, state.endBuffered];
    expect(upRange).toEqual([110, 238]);
    calculateItemsInView(ctx, { scrollVelocity: 0 });
    expect([state.startBuffered, state.endBuffered]).toEqual(upRange);
  });

  it("keeps item positions monotonic and updates totalSize when a row grows while scrolling down", () => {
    const source = NodeFS.readFileSync(NodePath.join(build.directory, build.file), "utf8");
    const fnSrc = source.slice(
      source.indexOf("function updateItemPositions("),
      source.indexOf("// src/core/viewability.ts"),
    );
    const runScenario = (count: number) => {
      const data = Array.from({ length: count }, (_, index) => ({ id: `row-${index}` }));
      const positions = Array.from({ length: count }, (_, index) => index * 100);
      const sizesKnown = new Map(data.map((row) => [row.id, 100]));
      const indexByKey = new Map(data.map((row, index) => [row.id, index]));
      const idCache = data.map((row) => row.id);
      let totalSizeUpdates = 0;
      const state: Record<string, unknown> = {
        columns: [],
        columnSpans: [],
        indexByKey,
        positions,
        idCache,
        sizesKnown,
        props: { data, overrideItemLayout: undefined, snapToIndices: undefined },
        scrollingTo: undefined,
        lastScrollDelta: 0,
        scrollLength: 800,
        scrollAdjustHandler: { getAdjust: () => 0 },
      };
      const updateItemPositions = new Function(
        "peek$",
        "IS_DEV",
        "getScrollVelocity",
        "getId",
        "getItemSize",
        "notifyPosition$",
        "updateTotalSize",
        "updateSnapToOffsets",
        "prepareColumnStartState",
        `${fnSrc}\nreturn updateItemPositions;`,
      )(
        (_c: unknown, key: string) => (key === "numColumns" ? 1 : 0),
        false,
        () => 1,
        (_s: unknown, index: number) => data[index]!.id,
        (_c: unknown, id: string) => sizesKnown.get(id) ?? 100,
        () => {},
        () => {
          totalSizeUpdates += 1;
        },
        () => {},
        () => ({ startIndex: 0, currentRowTop: 0 }),
      ) as (ctx: unknown, dataChanged: boolean, options: Record<string, unknown>) => void;
      return {
        ctx: { state, positionListeners: new Set() },
        positions,
        sizesKnown,
        state,
        getTotalSizeUpdates: () => totalSizeUpdates,
        updateItemPositions,
      };
    };

    // Normal chat size (<= 4000 rows): never breaks early, stays strictly monotonic.
    const chat = runScenario(300);
    chat.sizesKnown.set("row-50", 600);
    chat.updateItemPositions(chat.ctx, false, {
      doMVCP: true,
      forceFullUpdate: false,
      optimizeForVisibleWindow: false,
      scrollBottomBuffered: 10_000,
      scrollVelocity: 1,
      startIndex: 50,
    });
    expect(chat.getTotalSizeUpdates()).toBe(1);
    for (let index = 51; index < 300; index += 1) {
      expect(chat.positions[index]).toBe(index * 100 + 500);
    }

    // Very large list (> 4000 rows): early break records positionsStaleFromIndex so
    // a later resize past the break point repairs the gap instead of overlapping.
    const huge = runScenario(4_200);
    huge.sizesKnown.set("row-50", 600);
    huge.updateItemPositions(huge.ctx, false, {
      doMVCP: true,
      forceFullUpdate: false,
      optimizeForVisibleWindow: false,
      scrollBottomBuffered: 10_000,
      scrollVelocity: 1,
      startIndex: 50,
    });
    const staleFrom = huge.state.positionsStaleFromIndex as number;
    expect(staleFrom).toBeGreaterThan(50);
    const laterIndex = staleFrom + 5;
    huge.sizesKnown.set(`row-${laterIndex}`, 120);
    huge.updateItemPositions(huge.ctx, false, {
      doMVCP: true,
      forceFullUpdate: false,
      optimizeForVisibleWindow: false,
      scrollBottomBuffered: 20_000,
      scrollVelocity: 1,
      startIndex: laterIndex,
    });
    expect(huge.positions[laterIndex]).toBe(laterIndex * 100 + 500);
    expect(huge.positions[laterIndex + 1]).toBe((laterIndex + 1) * 100 + 520);
  });
});

describe.each(["react.mjs", "react.js"] as const)("LegendList %s container slot reuse", (file) => {
  it("resets lastSize and cancels a pending shrink rAF when itemKey changes", () => {
    const source = NodeFS.readFileSync(NodePath.join(packageDir, file), "utf8");
    const cSrc = source.slice(
      source.indexOf("var Container ="),
      source.indexOf("// src/components/ContainerSlot.tsx"),
    );
    const updates: Array<{ itemKey: string; height: number }> = [];
    let domHeight = 950;
    const domElement = {
      isConnected: true,
      getBoundingClientRect: () => ({ width: 400, height: domHeight }),
    };
    const refs: Array<{ current: unknown }> = [];
    let refCursor = 0;
    let capturedOnLayoutChange:
      | ((rect: { width: number; height: number }, fromLayoutEffect: boolean) => void)
      | null = null;
    const ctx = {
      columnWrapperStyle: undefined,
      animatedScrollY: undefined,
      viewRefs: new Map(),
      containerLayoutTriggers: new Map(),
      state: {
        props: {
          contentContainerAlignItems: undefined,
          positionComponentInternal: undefined,
          stickyPositionComponentInternal: undefined,
        },
      },
    };
    const useRefStub = (initial: unknown) => {
      const idx = refCursor++;
      if (!refs[idx]) refs[idx] = { current: initial };
      return refs[idx];
    };
    const useStateStub = (initial: unknown) => [initial, () => {}];
    const useMemoStub = (fn: () => unknown) => fn();
    const useCallbackStub = (fn: unknown) => fn;
    const useLayoutEffectStub = () => {};
    const reactStub = {
      createElement: () => null,
      useCallback: useCallbackStub,
      useLayoutEffect: useLayoutEffectStub,
      useMemo: useMemoStub,
      useRef: useRefStub,
      useState: useStateStub,
    };
    const Container = new Function(
      "typedMemo",
      "useStateContext",
      "isHorizontalRTL",
      "useArr$",
      "useRef",
      "useState",
      "useMemo",
      "getContainerPositionStyle",
      "useCallback",
      "isNullOrUndefined",
      "roundSize",
      "updateItemSizes",
      "isInMVCPActiveMode",
      "useLayoutEffect",
      "useOnLayoutSync",
      "PositionView",
      "PositionViewSticky",
      "ContextContainer",
      "Separator",
      "React3",
      "React3__namespace",
      `${cSrc}\nreturn Container;`,
    )(
      (component: unknown) => component,
      () => ctx,
      () => false,
      () => [0, 1, {}, 1, undefined, false],
      useRefStub,
      useStateStub,
      useMemoStub,
      () => ({}),
      useCallbackStub,
      (v: unknown) => v === null || v === undefined,
      (v: number) => Math.floor(v),
      (_c: unknown, payload: { itemKey: string; size: { height: number } }) => {
        updates.push({ itemKey: payload.itemKey, height: payload.size.height });
      },
      () => false,
      useLayoutEffectStub,
      ({
        onLayoutChange,
        ref,
      }: {
        onLayoutChange: typeof capturedOnLayoutChange;
        ref: { current: unknown };
      }) => {
        capturedOnLayoutChange = onLayoutChange;
        ref.current = domElement;
        return { onLayout: () => {} };
      },
      "PositionView",
      "PositionViewSticky",
      { Provider: "ContextContainer.Provider" },
      "Separator",
      reactStub,
      reactStub,
    ) as (props: Record<string, unknown>) => unknown;

    const renderSlot = (itemKey: string) => {
      refCursor = 0;
      Container({
        id: 0,
        itemKey,
        recycleItems: false,
        horizontal: false,
        getRenderedItem: () => ({ index: 0, item: {}, renderedItem: null }),
        ItemSeparatorComponent: undefined,
        stickyHeaderConfig: undefined,
      });
    };

    // 1. Slot renders a tall row (950px), then is reassigned to a short row (60px).
    //    The short row must measure synchronously rather than deferring as a shrink.
    renderSlot("row-tall");
    capturedOnLayoutChange!({ width: 400, height: 950 }, false);
    expect(updates).toEqual([{ itemKey: "row-tall", height: 950 }]);

    renderSlot("row-short");
    domHeight = 60;
    capturedOnLayoutChange!({ width: 400, height: 60 }, false);
    expect(updates).toEqual([
      { itemKey: "row-tall", height: 950 },
      { itemKey: "row-short", height: 60 },
    ]);

    // 2. row-short shrinks in place (60 -> 40, deferred to rAF), and before rAF fires
    //    the slot is reassigned to a tall row (920px). The stale rAF must NOT write 920px
    //    under row-short's key.
    capturedOnLayoutChange!({ width: 400, height: 40 }, false);
    expect(updates).toHaveLength(2);
    domHeight = 920;
    renderSlot("row-next-tall");
    vi.advanceTimersByTime(32);
    expect(updates).toEqual([
      { itemKey: "row-tall", height: 950 },
      { itemKey: "row-short", height: 60 },
    ]);
  });
});

// Rows that share a background (one assistant turn drawn as a card, row by row)
// must never paint apart. The browser snaps a box to device pixels either as
// one rectangle or as a top and a height separately, depending on how the row
// is composited, so both have to come out without a gap.
describe.each(["react.mjs", "react.js"] as const)("LegendList %s row placement", (file) => {
  const ratios = [1, 1.25, 1.5, 2, 2.2, 3, 0.9128709435462952];
  // Heights as layout produces them: any 1/64 of a device pixel.
  const heights = Array.from({ length: 400 }, (_, index) => 20 + ((index * 7919) % 20_000) / 64);

  it.each(ratios)("stacks rows without a painted gap at %fx", (ratio) => {
    const { roundSize, snapPosition } = loadRowPlacement(file, ratio);
    // Unmeasured rows above and a header put the first row anywhere.
    for (const origin of [0, 0.37, 0.5, 0.984]) {
      let position = 1_551.5;
      for (const cssHeight of heights.map((height) => height / ratio)) {
        const next = position + roundSize(cssHeight);
        const top = origin + snapPosition(position) * ratio;
        const nextTop = origin + snapPosition(next) * ratio;
        const height = cssHeight * ratio;
        const separately = Math.round(top) + Math.round(height) - Math.round(nextTop);
        const together = Math.round(top + height) - Math.round(nextTop);
        expect(separately).toBeGreaterThanOrEqual(0);
        expect(separately).toBeLessThanOrEqual(1);
        expect(together).toBeGreaterThanOrEqual(0);
        expect(together).toBeLessThanOrEqual(1);
        position = next;
      }
    }
  });

  it("keeps half a CSS pixel on a 2x display instead of rounding it up", () => {
    const { roundSize } = loadRowPlacement(file, 2);
    // Rounded to 101, the next row started half a pixel below this one: a
    // one-device-pixel line of page colour across the card.
    expect(roundSize(100.5)).toBe(100.5);
    expect(roundSize(100.74)).toBe(100.5);
    expect(loadRowPlacement(file, 1).roundSize(100.5)).toBe(100);
  });

  it("places containers on device pixels and leaves parked ones alone", () => {
    for (const ratio of ratios) {
      const { snapPosition } = loadRowPlacement(file, ratio);
      for (const position of [0, 12.3, 1_551.5, 98_765.4321]) {
        const pixel = snapPosition(position) * ratio;
        expect(pixel - Math.floor(pixel + 1e-9)).toBeLessThan(1 / 128);
        expect(Math.abs(snapPosition(position) - position)).toBeLessThanOrEqual(0.5 / ratio + 0.01);
      }
      expect(snapPosition(-1e7)).toBe(-1e7);
    }
  });
});
