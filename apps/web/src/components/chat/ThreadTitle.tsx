import { memo, useCallback, useRef, useState } from "react";

import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

/**
 * Whether the title is actually clipped by its box. Only then is there
 * anything to expand; a short title that fits has no reason to open a popup.
 */
export function isThreadTitleTruncated(
  element: { readonly scrollWidth: number; readonly clientWidth: number } | null,
): boolean {
  return element !== null && element.scrollWidth > element.clientWidth;
}

/** Base UI's Tooltip open delay, so the title opens like every other tooltip. */
const TOOLTIP_OPEN_DELAY_MS = 600;
/** Gap between the header's bottom edge and the popup. */
const POPUP_HEADER_GAP_PX = 4;

/**
 * The box the full-title popup hangs from: the title's own left edge and
 * width, but the vertical extent of the whole header. Anchored to the title
 * alone, "below" lands inside the row of taller header buttons (Terminal,
 * project actions) and covers them; dropping from the header's bottom edge
 * keeps every header control uncovered and clickable.
 */
export function threadTitlePopupAnchorRect(
  title: { readonly left: number; readonly width: number },
  header: { readonly top: number; readonly bottom: number },
): DOMRect {
  return new DOMRect(title.left, header.top, title.width, header.bottom - header.top);
}

/**
 * The thread name in the header, truncated to one line. Tapping it (or
 * hovering with a mouse) shows the full name in a popover: the header is a
 * fixed-height row, so expanding in place would push the whole window down,
 * and a hover-only tooltip is unreachable on a phone. The popup opens below
 * the enclosing `[data-chat-header]`, never over its controls.
 */
export const ThreadTitle = memo(function ThreadTitle(props: { readonly title: string }) {
  const { title } = props;
  const titleTextRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const handleOpenChange = useCallback((next: boolean) => {
    if (next && !isThreadTitleTruncated(titleTextRef.current)) return;
    setOpen(next);
  }, []);
  // The rects are re-read on every reposition, so a header whose height
  // changes (safe-area insets, wrapping) still keeps the popup clear of it.
  // Outside a chat header (tests, isolated previews) the title is the anchor.
  const popupAnchor = useCallback(() => {
    const titleText = titleTextRef.current;
    const header = titleText?.closest("[data-chat-header]");
    if (!titleText || !header) return titleText;
    return {
      contextElement: titleText,
      getBoundingClientRect: () =>
        threadTitlePopupAnchorRect(
          titleText.getBoundingClientRect(),
          header.getBoundingClientRect(),
        ),
    };
  }, []);

  return (
    <h1
      aria-label={title}
      className="min-w-20 flex-1 text-sm font-medium text-foreground"
      data-thread-title
    >
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger
          openOnHover
          delay={TOOLTIP_OPEN_DELAY_MS}
          className="relative block min-h-6 w-full min-w-0 cursor-pointer overflow-visible rounded-sm text-left max-sm:min-h-8 max-sm:leading-8 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-10 pointer-coarse:after:min-w-10 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span ref={titleTextRef} className="block min-w-0 truncate">
            {title}
          </span>
        </PopoverTrigger>
        <PopoverPopup
          tooltipStyle
          anchor={popupAnchor}
          side="bottom"
          align="start"
          sideOffset={POPUP_HEADER_GAP_PX}
          // Solid surface like `TooltipPopup`: the glass tint behind
          // `tooltipStyle` lets header text bleed through in every theme.
          className="max-w-[min(36rem,calc(100vw-1.5rem))] border bg-popover backdrop-blur-none not-dark:bg-clip-padding"
        >
          <span className="select-text whitespace-normal break-words text-sm">{title}</span>
        </PopoverPopup>
      </Popover>
    </h1>
  );
});
