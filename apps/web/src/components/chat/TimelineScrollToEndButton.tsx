import { ChevronDownIcon } from "lucide-react";
import { useRef, type PointerEvent } from "react";

/** A press that slides further than this is a scroll that started on the pill. */
export const SCROLL_TO_END_TAP_SLOP_PX = 4;

/**
 * The "Scroll to end" pill floats over the bottom of the chat, right where a
 * thumb scrolls, so a scroll must never land on it as a press. Field logs from
 * an iPhone showed exactly that: a gentle drag starting on the pill moved less
 * than Safari's tap slop, became a click, and jumped the chat to the end.
 *
 * - While the timeline is moving (it sets `data-timeline-scrolling` on its
 *   root, a preceding sibling), the pill lets touches through to the chat, so
 *   a touch stops or continues the glide as it would anywhere else.
 * - A press that slid more than a few pixels is ignored.
 */
export function TimelineScrollToEndButton(props: { readonly onScrollToEnd: () => void }) {
  const pressStartRef = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const slidRef = useRef(false);
  const slidFromStart = (event: { readonly clientX: number; readonly clientY: number }) => {
    const start = pressStartRef.current;
    return (
      start !== null &&
      (Math.abs(event.clientX - start.x) > SCROLL_TO_END_TAP_SLOP_PX ||
        Math.abs(event.clientY - start.y) > SCROLL_TO_END_TAP_SLOP_PX)
    );
  };
  const endPress = () => {
    pressStartRef.current = null;
    slidRef.current = false;
  };
  return (
    <div className="pointer-events-none absolute bottom-1 left-1/2 z-30 flex -translate-x-1/2 justify-center py-1.5">
      <button
        type="button"
        aria-label="Scroll to end"
        title="Scroll to end"
        onPointerDown={(event: PointerEvent<HTMLButtonElement>) => {
          pressStartRef.current = { x: event.clientX, y: event.clientY };
          slidRef.current = false;
        }}
        onPointerMove={(event) => {
          if (slidFromStart(event)) slidRef.current = true;
        }}
        onPointerCancel={endPress}
        onClick={(event) => {
          // Keyboard activation has no press to check (detail is 0).
          const slid = event.detail > 0 && (slidRef.current || slidFromStart(event));
          endPress();
          if (!slid) props.onScrollToEnd();
        }}
        className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-muted-foreground text-xs transition-colors hover:border-border hover:text-foreground hover:cursor-pointer [[data-timeline-scrolling=true]~*_&]:pointer-events-none"
      >
        <ChevronDownIcon className="size-3.5" />
        Scroll to end
      </button>
    </div>
  );
}
