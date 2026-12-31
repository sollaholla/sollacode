// @vitest-environment happy-dom

import { describe, expect, it } from "vite-plus/test";
import {
  captureTimelineDisclosure,
  captureTimelineReadingAnchor,
  followTimelineEnd,
  isTimelineReadingAnchorLayoutStable,
  restoreTimelineDisclosure,
  restoreTimelineReadingAnchor,
  timelineDisclosureMeasurementsMatch,
  timelineMeasurementsMatch,
} from "./timelineViewport";

function setup() {
  const scroller = document.createElement("div");
  scroller.innerHTML =
    '<div data-timeline-row-id="work-toggle:read"><button aria-expanded="false"><span>Show tools</span></button></div>';
  const button = scroller.querySelector("button")!;
  let contentTop = 1_300;
  scroller.scrollTop = 1_000;
  scroller.getBoundingClientRect = () => ({ top: 50 }) as DOMRect;
  const measureButton = () => ({ top: 50 + contentTop - scroller.scrollTop }) as DOMRect;
  button.getBoundingClientRect = measureButton;
  return {
    scroller,
    button,
    measureButton,
    setContentTop: (top: number) => {
      contentTop = top;
    },
  };
}

describe("timeline measured viewport", () => {
  it("recovers a partially visible message after the virtualizer parks and remounts its row", () => {
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "scrollHeight", { value: 4_000 });
    Object.defineProperty(scroller, "clientHeight", { value: 600 });
    scroller.getBoundingClientRect = () => DOMRect.fromRect({ y: 75 });
    scroller.scrollTop = 1_000;
    scroller.innerHTML = `
      <div data-timeline-row-id="tool" data-timeline-row-kind="work"></div>
      <div data-timeline-row-id="next" data-timeline-row-kind="message"></div>
      <div data-timeline-row-id="reading" data-timeline-row-kind="message"></div>
    `;
    const [tool, next, message] = scroller.querySelectorAll("div");
    let messageTop = 975;
    const measureAt = (top: number) =>
      DOMRect.fromRect({ y: 75 + top - scroller.scrollTop, height: 200 });
    tool!.getBoundingClientRect = () => measureAt(955);
    next!.getBoundingClientRect = () => measureAt(1_200);
    message!.getBoundingClientRect = () => measureAt(messageTop);
    const positionByKey = (key: string) => (key === "reading" ? messageTop : undefined);

    const anchor = captureTimelineReadingAnchor(scroller, positionByKey)!;
    expect(anchor.rowId).toBe("reading");
    expect(anchor.viewportTop).toBe(-25);

    // The saved message survives in the layout model but the slot was parked.
    message!.getBoundingClientRect = () => measureAt(-10_000_000);
    messageTop += 250;
    scroller.scrollTop = 3_400;
    restoreTimelineReadingAnchor(scroller, anchor, positionByKey);
    expect(scroller.scrollTop).toBe(1_250);

    const remounted = message!.cloneNode() as HTMLElement;
    message!.replaceWith(remounted);
    remounted.getBoundingClientRect = () => measureAt(messageTop + 12);
    restoreTimelineReadingAnchor(scroller, anchor, positionByKey);
    expect(scroller.scrollTop).toBe(1_262);
    expect(remounted.getBoundingClientRect().top).toBe(50);
  });

  it("waits for every mounted row to be measured before trusting the end", () => {
    const element = document.createElement("div");
    element.getBoundingClientRect = () => ({ height: 120.4 }) as DOMRect;
    let measured = 120;
    const state = {
      startBuffered: 0,
      endBuffered: 2,
      elementAtIndex: (index: number) => (index === 2 ? element : null),
      sizeAtIndex: () => measured,
    };
    expect(timelineMeasurementsMatch(state)).toBe(true);
    measured = 90;
    expect(timelineMeasurementsMatch(state)).toBe(false);
    measured = Number.NaN;
    expect(timelineMeasurementsMatch(state)).toBe(false);
  });

  it("allows the device pixel the list floors off a measured row", () => {
    const element = document.createElement("div");
    element.getBoundingClientRect = () => ({ height: 121.2 }) as DOMRect;
    const state = {
      startBuffered: 0,
      endBuffered: 0,
      elementAtIndex: () => element,
      // Zoomed out to 0.8x, 121.2px is 96.96 device pixels: stored as 96, 120px.
      sizeAtIndex: () => 120,
    };
    expect(timelineMeasurementsMatch(state, 2)).toBe(false);
    expect(timelineMeasurementsMatch(state, 0.8)).toBe(true);
  });

  it("keeps the clicked control in place when tools are inserted above it and then measured", () => {
    const { scroller, button, setContentTop } = setup();
    const anchor = captureTimelineDisclosure(scroller, button.firstChild);
    expect(anchor).not.toBeNull();
    // Capturing the nested label claims the disclosure, not an arbitrary row.
    // Use an element child as a pointer event target.
    const captured = captureTimelineDisclosure(scroller, button.querySelector("span"))!;
    setContentTop(2_300);
    restoreTimelineDisclosure(scroller, captured);
    expect(scroller.scrollTop).toBe(2_000);
    expect(button.getBoundingClientRect().top).toBe(350);
    setContentTop(1_850);
    restoreTimelineDisclosure(scroller, captured);
    expect(scroller.scrollTop).toBe(1_550);
    expect(button.getBoundingClientRect().top).toBe(350);
  });

  it("restores the same disclosure after the virtualizer remounts its row", () => {
    const { scroller, button, measureButton, setContentTop } = setup();
    const anchor = captureTimelineDisclosure(scroller, button)!;
    const replacement = scroller.firstElementChild!.cloneNode(true) as HTMLElement;
    scroller.replaceChildren(replacement);
    replacement.querySelector("button")!.getBoundingClientRect = measureButton;
    setContentTop(700);
    restoreTimelineDisclosure(scroller, anchor);
    expect(scroller.scrollTop).toBe(400);
  });

  it("ignores menus and controls outside the transcript", () => {
    const { scroller, button } = setup();
    button.setAttribute("aria-haspopup", "menu");
    expect(captureTimelineDisclosure(scroller, button)).toBeNull();
    expect(captureTimelineDisclosure(document.createElement("div"), button)).toBeNull();
    expect(captureTimelineDisclosure(scroller, null)).toBeNull();
  });

  it("leaves a rounded fractional footer alone until the transcript grows", () => {
    const scroller = document.createElement("div");
    const footer = document.createElement("div");
    footer.dataset.timelineFooter = "";
    scroller.append(footer);
    const writes: number[] = [];
    let top = 23_145;
    let end = 23_145.7;
    Object.defineProperties(scroller, {
      scrollHeight: { value: 24_000 },
      clientHeight: { value: 600 },
      scrollTop: {
        get: () => top,
        set: (value: number) => {
          writes.push(value);
          top = Math.floor(value);
        },
      },
    });
    footer.getBoundingClientRect = () => DOMRect.fromRect({ y: end - top + 599, height: 1 });
    for (let i = 0; i < 4; i++) followTimelineEnd(scroller);
    expect(writes).toEqual([]);
    end += 12;
    followTimelineEnd(scroller);
    followTimelineEnd(scroller);
    expect(writes).toEqual([23_157.7]);
  });

  it("follows the measured extent through growth, shrinkage, and underflow", () => {
    const { scroller } = setup();
    let height = 2_000;
    Object.defineProperty(scroller, "scrollHeight", { get: () => height });
    Object.defineProperty(scroller, "clientHeight", { value: 600 });
    followTimelineEnd(scroller);
    expect(scroller.scrollTop).toBe(1_400);
    height = 2_450;
    followTimelineEnd(scroller);
    expect(scroller.scrollTop).toBe(1_850);
    height = 800;
    followTimelineEnd(scroller);
    expect(scroller.scrollTop).toBe(200);
    height = 400;
    followTimelineEnd(scroller);
    expect(scroller.scrollTop).toBe(0);
  });

  it("distinguishes pure scrolling from layout shifts above the reading anchor", () => {
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "scrollHeight", { value: 4_000 });
    Object.defineProperty(scroller, "clientHeight", { value: 600 });
    scroller.getBoundingClientRect = () => DOMRect.fromRect({ y: 50 });
    scroller.scrollTop = 1_000;
    scroller.innerHTML =
      '<div data-timeline-row-id="reading" data-timeline-row-kind="message"></div>';
    const message = scroller.firstElementChild as HTMLElement;
    let messageTop = 1_080;
    message.getBoundingClientRect = () =>
      DOMRect.fromRect({ y: 50 + messageTop - scroller.scrollTop, height: 180 });
    const positionByKey = (key: string) => (key === "reading" ? messageTop : undefined);

    const anchor = captureTimelineReadingAnchor(scroller, positionByKey)!;
    expect(isTimelineReadingAnchorLayoutStable(scroller, anchor, positionByKey)).toBe(true);

    // Scrolling moves scrollTop and screen rect, but document position stays unchanged.
    scroller.scrollTop = 1_240;
    expect(isTimelineReadingAnchorLayoutStable(scroller, anchor, positionByKey)).toBe(true);

    // Content growing above shifts the anchored row's document position.
    messageTop = 1_140;
    expect(isTimelineReadingAnchorLayoutStable(scroller, anchor, positionByKey)).toBe(false);

    // When a large scrollbar jump recycles the anchored DOM row, fall back to model position.
    message.remove();
    expect(isTimelineReadingAnchorLayoutStable(scroller, anchor, positionByKey)).toBe(false);
    messageTop = 1_080;
    expect(isTimelineReadingAnchorLayoutStable(scroller, anchor, positionByKey)).toBe(true);
  });

  it("tracks disclosure expansion state and falls back to the row's collapsed trigger", () => {
    const scroller = document.createElement("div");
    scroller.scrollTop = 1_000;
    scroller.getBoundingClientRect = () => DOMRect.fromRect({ y: 50 });
    scroller.innerHTML = `
      <div data-timeline-row-id="thought-1">
        <div data-timeline-disclosure="expanded">
          <button aria-expanded="true">Hide</button>
          <p>Thought body</p>
        </div>
      </div>
    `;
    const body = scroller.querySelector("p")!;
    const button = scroller.querySelector("button")!;
    expect(captureTimelineDisclosure(scroller, body)?.wasExpanded).toBe(true);
    const buttonAnchor = captureTimelineDisclosure(scroller, button)!;
    expect(buttonAnchor.wasExpanded).toBe(true);
    expect(buttonAnchor.controlIndex).toBe(1);

    // Collapsing replaces the 2-control expanded layout with a single collapsed button.
    scroller.innerHTML = `
      <div data-timeline-row-id="thought-1">
        <button aria-expanded="false">Show</button>
      </div>
    `;
    const collapsed = scroller.querySelector("button")!;
    collapsed.getBoundingClientRect = () => DOMRect.fromRect({ y: 50 + buttonAnchor.top + 80 });
    restoreTimelineDisclosure(scroller, buttonAnchor);
    expect(scroller.scrollTop).toBe(1_080);
  });

  it("ignores unmeasured offscreen buffered rows when verifying disclosure measurements", () => {
    const scroller = document.createElement("div");
    scroller.innerHTML = '<div data-timeline-row-id="cmd-1"></div>';
    const offscreen = document.createElement("div");
    offscreen.getBoundingClientRect = () => DOMRect.fromRect({ height: 240 });
    const visible = scroller.firstElementChild as HTMLElement;
    visible.getBoundingClientRect = () => DOMRect.fromRect({ height: 48 });

    const state = {
      start: 10,
      end: 10,
      startBuffered: 0,
      endBuffered: 10,
      elementAtIndex: (index: number) => (index === 0 ? offscreen : index === 10 ? visible : null),
      sizeAtIndex: (index: number) => (index === 10 ? 48 : Number.NaN),
    };
    expect(timelineMeasurementsMatch(state)).toBe(false);
    expect(timelineDisclosureMeasurementsMatch(scroller, { rowId: "cmd-1" }, state)).toBe(true);

    visible.getBoundingClientRect = () => DOMRect.fromRect({ height: 260 });
    expect(timelineDisclosureMeasurementsMatch(scroller, { rowId: "cmd-1" }, state)).toBe(false);
  });
});
