import type { LegendListState } from "@legendapp/list/react";

import { TIMELINE_PHYSICAL_END_EPSILON_PX } from "./timelineScrollAnchoring";
import { withTimelineScrollWriter } from "./timelineScrollDiagnostics";

const DISCLOSURE_SELECTOR =
  "[aria-expanded]:not([aria-haspopup]), [data-timeline-disclosure], summary";
const TIMELINE_ROW_SELECTOR = "[data-timeline-row-id]";

interface ReadingAnchor {
  readonly rowId: string;
  readonly viewportTop: number;
  readonly scrollTopAtCapture: number;
  readonly positionAtCapture: number | undefined;
}

/** Prefer the message nearest the reading edge, including a partially visible message. */
export function captureTimelineReadingAnchor(
  scroller: HTMLElement,
  positionByKey: LegendListState["positionByKey"] | undefined,
): ReadingAnchor | null {
  const viewportTop = scroller.getBoundingClientRect().top;
  const viewportBottom = viewportTop + scroller.clientHeight;
  let nearestRow: HTMLElement | null = null;
  let nearestTop = Infinity;
  let hasMessage = false;
  for (const row of scroller.querySelectorAll<HTMLElement>(TIMELINE_ROW_SELECTOR)) {
    if (!row.dataset.timelineRowId) continue;
    const isMessage = row.dataset.timelineRowKind === "message";
    if (hasMessage && !isMessage) continue;
    const rect = row.getBoundingClientRect();
    if (rect.height <= 0 || rect.bottom <= viewportTop || rect.top >= viewportBottom) continue;
    // Virtualized slots can be recycled out of DOM order.
    if ((!hasMessage && isMessage) || rect.top < nearestTop) {
      nearestRow = row;
      nearestTop = rect.top;
      hasMessage = isMessage;
    }
  }
  const rowId = nearestRow?.dataset.timelineRowId;
  return rowId
    ? {
        rowId,
        viewportTop: nearestTop - viewportTop,
        scrollTopAtCapture: scroller.scrollTop,
        positionAtCapture: positionByKey?.(rowId),
      }
    : null;
}

/** Whether the anchored row stayed at the same document position (no layout shift above it). */
export function isTimelineReadingAnchorLayoutStable(
  scroller: HTMLElement,
  anchor: ReadingAnchor,
  positionByKey?: LegendListState["positionByKey"],
): boolean {
  const row = scroller.querySelector<HTMLElement>(
    `[data-timeline-row-id="${CSS.escape(anchor.rowId)}"]`,
  );
  const rect = row?.getBoundingClientRect();
  if (rect && rect.height > 0) {
    const measuredPosition = scroller.scrollTop + rect.top - scroller.getBoundingClientRect().top;
    return Math.abs(measuredPosition - (anchor.scrollTopAtCapture + anchor.viewportTop)) <= 1;
  }
  if (anchor.positionAtCapture !== undefined) {
    const position = positionByKey?.(anchor.rowId);
    return position !== undefined && Math.abs(position - anchor.positionAtCapture) <= 1;
  }
  return false;
}

/** Correct screen drift without replacing the saved message or its offset. */
export function restoreTimelineReadingAnchor(
  scroller: HTMLElement,
  anchor: ReadingAnchor,
  positionByKey: LegendListState["positionByKey"] | undefined,
): void {
  const row = scroller.querySelector<HTMLElement>(
    `[data-timeline-row-id="${CSS.escape(anchor.rowId)}"]`,
  );
  const rect = row?.getBoundingClientRect();
  const measuredPosition =
    rect && rect.height > 0
      ? scroller.scrollTop + rect.top - scroller.getBoundingClientRect().top
      : null;
  let target: number;
  if (
    measuredPosition !== null &&
    measuredPosition >= 0 &&
    measuredPosition < scroller.scrollHeight
  ) {
    target = measuredPosition - anchor.viewportTop;
  } else {
    // Even a large jump can recycle the saved message. Use the layout model
    // to bring it back, then use the measured offset once it mounts again.
    const position = positionByKey?.(anchor.rowId);
    if (position === undefined || anchor.positionAtCapture === undefined) return;
    target = anchor.scrollTopAtCapture + position - anchor.positionAtCapture;
  }
  const clampedTarget = Math.max(0, Math.min(target, timelineEndOffset(scroller)));
  if (Number.isFinite(clampedTarget) && Math.abs(scroller.scrollTop - clampedTarget) > 0.5) {
    withTimelineScrollWriter("readingAnchor", () => {
      scroller.scrollTop = clampedTarget;
    });
  }
}

interface DisclosureAnchor {
  readonly element: HTMLElement;
  readonly rowId: string;
  readonly controlIndex: number;
  readonly top: number;
  readonly wasExpanded: boolean;
}

/** Keeps the clicked disclosure in place through virtualized row measurements. */
export function captureTimelineDisclosure(
  scroller: HTMLElement,
  target: EventTarget | null,
): DisclosureAnchor | null {
  if (!(target instanceof Element)) return null;
  const element = target.closest<HTMLElement>(DISCLOSURE_SELECTOR);
  if (!element || !scroller.contains(element)) return null;
  const row = element.closest<HTMLElement>("[data-timeline-row-id]");
  if (!row?.dataset.timelineRowId) return null;
  const wasExpanded =
    element.getAttribute("aria-expanded") === "true" ||
    element.getAttribute("data-timeline-disclosure") === "expanded" ||
    (element.hasAttribute("data-timeline-disclosure") &&
      element.getAttribute("aria-pressed") === "true") ||
    (element.tagName === "SUMMARY" && element.closest("details")?.open === true);
  return {
    element,
    rowId: row.dataset.timelineRowId,
    controlIndex: Array.from(row.querySelectorAll(DISCLOSURE_SELECTOR)).indexOf(element),
    top: element.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
    wasExpanded,
  };
}

export function restoreTimelineDisclosure(scroller: HTMLElement, anchor: DisclosureAnchor): void {
  // A list may remount the row when inserting/removing its neighbours, or
  // replace a multi-control expanded view with a single collapsed trigger.
  // Resolve the control by row identity instead of holding a detached DOM node.
  const matchingControls = scroller.contains(anchor.element)
    ? null
    : Array.from(scroller.querySelectorAll<HTMLElement>(TIMELINE_ROW_SELECTOR))
        .find((row) => row.dataset.timelineRowId === anchor.rowId)
        ?.querySelectorAll<HTMLElement>(DISCLOSURE_SELECTOR);
  const element = scroller.contains(anchor.element)
    ? anchor.element
    : (matchingControls?.[anchor.controlIndex] ?? matchingControls?.[0]);
  if (!element) return;
  const delta =
    element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.top;
  if (Math.abs(delta) > 0.5) {
    withTimelineScrollWriter("disclosure", () => {
      scroller.scrollTop += delta;
    });
  }
}

/** The footer excludes temporary virtualizer padding and overflowing positioned rows. */
export function timelineEndOffset(scroller: HTMLElement): number {
  const physicalEnd = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const footer = scroller.querySelector<HTMLElement>("[data-timeline-footer]");
  const bounds = footer?.getBoundingClientRect();
  if (!bounds || bounds.height <= 0 || scroller.clientHeight <= 0) return physicalEnd;
  const viewportTop = scroller.getBoundingClientRect().top + scroller.clientTop;
  const footerEnd = scroller.scrollTop + bounds.bottom - viewportTop - scroller.clientHeight;
  return Math.max(0, Math.min(footerEnd, physicalEnd));
}

/** Pixels between the visible bottom and the real end of the content. */
export function timelineDistanceFromEnd(scroller: HTMLElement): number {
  return Math.max(0, scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop);
}

/**
 * A disclosure can render before the virtualizer measures its new height.
 *
 * The list keeps a row's height floored to a whole device pixel, so a measured
 * row can sit up to one device pixel under its real height. That pixel is wider
 * than a CSS pixel when zoomed out, hence the ratio in the allowance.
 */
export function timelineMeasurementsMatch(
  state: Pick<LegendListState, "startBuffered" | "endBuffered" | "elementAtIndex" | "sizeAtIndex">,
  devicePixelRatio = globalThis.devicePixelRatio || 1,
): boolean {
  const allowance = Math.max(1, 1 / devicePixelRatio + 0.5);
  for (let index = state.startBuffered; index <= state.endBuffered; index += 1) {
    const element = state.elementAtIndex(index);
    if (!element) continue;
    const measured = state.sizeAtIndex(index);
    if (
      !Number.isFinite(measured) ||
      Math.abs(element.getBoundingClientRect().height - measured) > allowance
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Whether the visible rows and the toggled disclosure row match LegendList's
 * cached measurements. Offscreen rows thousands of pixels away in the buffer
 * must not prevent a collapsed disclosure at the bottom from rejoining end.
 */
export function timelineDisclosureMeasurementsMatch(
  scroller: HTMLElement,
  anchor: Pick<DisclosureAnchor, "rowId">,
  state: Pick<LegendListState, "startBuffered" | "endBuffered" | "elementAtIndex" | "sizeAtIndex"> &
    Partial<Pick<LegendListState, "start" | "end">>,
  devicePixelRatio = globalThis.devicePixelRatio || 1,
): boolean {
  const allowance = Math.max(1, 1 / devicePixelRatio + 0.5);
  const rangeStart =
    typeof state.start === "number" && Number.isFinite(state.start) && state.start >= 0
      ? state.start
      : state.startBuffered;
  const rangeEnd =
    typeof state.end === "number" && Number.isFinite(state.end) && state.end >= rangeStart
      ? state.end
      : state.endBuffered;
  for (let index = rangeStart; index <= rangeEnd; index += 1) {
    const element = state.elementAtIndex(index);
    if (!element) continue;
    const measured = state.sizeAtIndex(index);
    if (
      !Number.isFinite(measured) ||
      Math.abs(element.getBoundingClientRect().height - measured) > allowance
    ) {
      return false;
    }
  }
  const anchorRow = scroller.querySelector<HTMLElement>(
    `[data-timeline-row-id="${CSS.escape(anchor.rowId)}"]`,
  );
  if (anchorRow) {
    for (let index = state.startBuffered; index <= state.endBuffered; index += 1) {
      const element = state.elementAtIndex(index);
      if (!element || !element.contains(anchorRow)) continue;
      const measured = state.sizeAtIndex(index);
      if (
        !Number.isFinite(measured) ||
        Math.abs(element.getBoundingClientRect().height - measured) > allowance
      ) {
        return false;
      }
      break;
    }
  }
  return true;
}

/** Aligns the measured transcript footer with the viewport's bottom edge. */
export function followTimelineEnd(scroller: HTMLElement): void {
  const end = timelineEndOffset(scroller);
  // WebKit can round the assigned scrollTop while the footer remains fractional.
  if (Math.abs(scroller.scrollTop - end) > TIMELINE_PHYSICAL_END_EPSILON_PX) {
    withTimelineScrollWriter("followEnd", () => {
      scroller.scrollTop = end;
    });
  }
}
