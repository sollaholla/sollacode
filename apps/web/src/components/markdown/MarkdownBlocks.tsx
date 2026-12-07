import {
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  GlobeIcon,
  Maximize2Icon,
  Minimize2Icon,
} from "lucide-react";
import React, {
  Children,
  isValidElement,
  memo,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { publicFaviconUrlForHost } from "@t3tools/shared/publicFaviconHost";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
import {
  serializeTableElementToCsv,
  serializeTableElementToMarkdown,
} from "../../markdown-clipboard";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { readInitialWordWrapSetting, reportMarkdownActionFailure } from "./markdownPlugins";

const MIN_TABLE_SCROLLBAR_THUMB_PX = 36;

interface TableScrollbarDragState {
  pointerId: number;
  startClientX: number;
  startScrollLeft: number;
}

export function MarkdownTable({ children, ...props }: React.ComponentProps<"table">) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<TableScrollbarDragState | null>(null);
  const viewportId = useId();
  const [expanded, setExpanded] = useState(readInitialWordWrapSetting);
  const [hasHorizontalOverflow, setHasHorizontalOverflow] = useState(false);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const expandLabel = expanded ? "Collapse table cells" : "Expand table cells";
  const copyLabel = copied ? "Copied" : "Copy table";

  const syncScrollMetrics = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const clientWidth = viewport.clientWidth;
    const scrollWidth = viewport.scrollWidth;
    const maxScrollLeft = Math.max(0, scrollWidth - clientWidth);
    const overflowing = maxScrollLeft > 1;
    const clampedScrollLeft = overflowing
      ? Math.min(maxScrollLeft, Math.max(0, viewport.scrollLeft))
      : 0;
    const remainingRight = overflowing ? Math.max(0, maxScrollLeft - clampedScrollLeft) : 0;

    viewport.style.setProperty(
      "--table-overflow-x-start",
      clampedScrollLeft > 1 ? `${clampedScrollLeft}px` : "0px",
    );
    viewport.style.setProperty(
      "--table-overflow-x-end",
      remainingRight > 1 ? `${remainingRight}px` : "0px",
    );

    setHasHorizontalOverflow((previous) => (previous === overflowing ? previous : overflowing));

    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!overflowing || !track || !thumb) return;

    const trackWidth = track.clientWidth;
    if (trackWidth <= 0) return;

    const thumbWidth = Math.min(
      trackWidth,
      Math.max(MIN_TABLE_SCROLLBAR_THUMB_PX, Math.round((clientWidth / scrollWidth) * trackWidth)),
    );
    const maxThumbOffset = Math.max(0, trackWidth - thumbWidth);
    const scrollRatio = maxScrollLeft > 0 ? clampedScrollLeft / maxScrollLeft : 0;
    const thumbOffset = scrollRatio * maxThumbOffset;

    thumb.style.width = `${thumbWidth}px`;
    thumb.style.transform = `translate3d(${thumbOffset}px, 0, 0)`;
    track.setAttribute("aria-valuemax", String(Math.round(maxScrollLeft)));
    track.setAttribute("aria-valuenow", String(Math.round(clampedScrollLeft)));
  }, []);

  useLayoutEffect(() => {
    syncScrollMetrics();
  }, [children, expanded, hasHorizontalOverflow, syncScrollMetrics]);

  useEffect(() => {
    const viewport = viewportRef.current;
    const table = tableRef.current;
    if (!viewport || typeof ResizeObserver === "undefined") {
      syncScrollMetrics();
      return undefined;
    }

    const observer = new ResizeObserver(() => {
      syncScrollMetrics();
    });
    observer.observe(viewport);
    if (table) {
      observer.observe(table);
    }
    return () => {
      observer.disconnect();
    };
  }, [syncScrollMetrics]);

  useEffect(() => {
    const track = trackRef.current;
    if (!hasHorizontalOverflow || !track) return undefined;

    const handleWheel = (event: WheelEvent) => {
      const viewport = viewportRef.current;
      if (!viewport || event.ctrlKey) return;
      const maxScrollLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
      if (maxScrollLeft <= 1) return;
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (delta === 0) return;
      const nextScrollLeft = Math.min(maxScrollLeft, Math.max(0, viewport.scrollLeft + delta));
      if (nextScrollLeft === viewport.scrollLeft) return;
      event.preventDefault();
      viewport.scrollLeft = nextScrollLeft;
      syncScrollMetrics();
    };

    track.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      track.removeEventListener("wheel", handleWheel);
    };
  }, [hasHorizontalOverflow, syncScrollMetrics]);

  const handleTrackPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const viewport = viewportRef.current;
      const track = trackRef.current;
      const thumb = thumbRef.current;
      if (!viewport || !track || !thumb) return;

      const maxScrollLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
      const trackWidth = track.clientWidth;
      if (maxScrollLeft <= 1 || trackWidth <= 0) return;

      event.preventDefault();
      event.stopPropagation();

      const thumbWidth = Math.min(
        trackWidth,
        Math.max(
          MIN_TABLE_SCROLLBAR_THUMB_PX,
          Math.round((viewport.clientWidth / viewport.scrollWidth) * trackWidth),
        ),
      );
      const maxThumbOffset = Math.max(0, trackWidth - thumbWidth);

      if (event.target instanceof Node && !thumb.contains(event.target)) {
        const trackRect = track.getBoundingClientRect();
        const targetThumbLeft = Math.min(
          maxThumbOffset,
          Math.max(0, event.clientX - trackRect.left - thumbWidth / 2),
        );
        viewport.scrollLeft =
          maxThumbOffset > 0 ? (targetThumbLeft / maxThumbOffset) * maxScrollLeft : 0;
        syncScrollMetrics();
      }

      dragStateRef.current = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startScrollLeft: viewport.scrollLeft,
      };
      if (typeof track.setPointerCapture === "function") {
        try {
          track.setPointerCapture(event.pointerId);
        } catch {
          // Ignore capture failures for synthetic pointer events.
        }
      }
    },
    [syncScrollMetrics],
  );

  const handleTrackPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const viewport = viewportRef.current;
      const track = trackRef.current;
      if (!viewport || !track) return;

      const maxScrollLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
      const trackWidth = track.clientWidth;
      if (maxScrollLeft <= 1 || trackWidth <= 0) return;

      const thumbWidth = Math.min(
        trackWidth,
        Math.max(
          MIN_TABLE_SCROLLBAR_THUMB_PX,
          Math.round((viewport.clientWidth / viewport.scrollWidth) * trackWidth),
        ),
      );
      const maxThumbOffset = Math.max(0, trackWidth - thumbWidth);
      if (maxThumbOffset <= 0) return;

      const deltaX = event.clientX - drag.startClientX;
      const scrollPerPx = maxScrollLeft / maxThumbOffset;
      viewport.scrollLeft = Math.min(
        maxScrollLeft,
        Math.max(0, drag.startScrollLeft + deltaX * scrollPerPx),
      );
      syncScrollMetrics();
    },
    [syncScrollMetrics],
  );

  const handleTrackPointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    const track = trackRef.current;
    if (
      track &&
      typeof track.hasPointerCapture === "function" &&
      track.hasPointerCapture(event.pointerId)
    ) {
      track.releasePointerCapture(event.pointerId);
    }
  }, []);

  function toggleExpanded() {
    const table = tableRef.current;
    if (!table) return;

    if (!expanded) {
      const rows = [...table.rows];
      const columnWidths = rows.reduce<number[]>((widths, row) => {
        [...row.cells].forEach((cell, columnIndex) => {
          widths[columnIndex] = Math.max(
            widths[columnIndex] ?? 0,
            cell.getBoundingClientRect().width,
          );
        });
        return widths;
      }, []);

      [...(table.tHead?.rows[0]?.cells ?? [])].forEach((cell, columnIndex) => {
        cell.style.minWidth = `${columnWidths[columnIndex] ?? cell.getBoundingClientRect().width}px`;
      });
    } else {
      [...(table.tHead?.rows[0]?.cells ?? [])].forEach((cell) => {
        cell.style.minWidth = "";
      });
    }

    setExpanded((value) => !value);
  }

  const handleCopy = useCallback((format: "markdown" | "csv") => {
    const table = containerRef.current?.querySelector("table");
    if (!table) {
      return;
    }
    const text =
      format === "markdown"
        ? serializeTableElementToMarkdown(table)
        : serializeTableElementToCsv(table);
    void writeTextToClipboard(text, "table")
      .then((didCopy) => {
        if (!didCopy) return;
        if (copiedTimerRef.current != null) {
          clearTimeout(copiedTimerRef.current);
        }
        setCopied(true);
        copiedTimerRef.current = setTimeout(() => {
          setCopied(false);
          copiedTimerRef.current = null;
        }, 1200);
      })
      .catch((cause) => {
        reportMarkdownActionFailure({ operation: "copy-table", format }, cause);
      });
  }, []);

  useEffect(
    () => () => {
      if (copiedTimerRef.current != null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    },
    [],
  );

  return (
    <div
      ref={containerRef}
      className="chat-markdown-table-container"
      data-expanded={expanded ? "true" : "false"}
    >
      <div
        ref={viewportRef}
        id={viewportId}
        data-markdown-table-viewport=""
        role={hasHorizontalOverflow ? "region" : undefined}
        aria-label={hasHorizontalOverflow ? "Scrollable table" : undefined}
        tabIndex={hasHorizontalOverflow ? 0 : undefined}
        onScroll={syncScrollMetrics}
        className="chat-markdown-table-viewport mask-l-from-[calc(100%-min(var(--fade-size),var(--table-overflow-x-start)))] mask-r-from-[calc(100%-min(var(--fade-size),var(--table-overflow-x-end)))] [--fade-size:1.5rem]"
      >
        <table ref={tableRef} {...props}>
          {children}
        </table>
      </div>
      {hasHorizontalOverflow ? (
        <div
          className="chat-markdown-table-scrollbar-sticky select-none"
          data-markdown-table-scrollbar=""
        >
          <div
            ref={trackRef}
            role="scrollbar"
            aria-label="Scroll table horizontally"
            aria-controls={viewportId}
            aria-orientation="horizontal"
            aria-valuemin={0}
            aria-valuemax={0}
            aria-valuenow={0}
            tabIndex={-1}
            className="chat-markdown-table-scrollbar-track"
            onPointerDown={handleTrackPointerDown}
            onPointerMove={handleTrackPointerMove}
            onPointerUp={handleTrackPointerUp}
            onPointerCancel={handleTrackPointerUp}
          >
            <div className="chat-markdown-table-scrollbar-rail">
              <div
                ref={thumbRef}
                className="chat-markdown-table-scrollbar-thumb"
                data-markdown-table-scrollbar-thumb=""
              />
            </div>
          </div>
        </div>
      ) : null}
      <div className="chat-markdown-table-footer select-none">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="chat-markdown-chrome-action"
                aria-pressed={expanded}
                data-timeline-disclosure
                onClick={toggleExpanded}
                aria-label={expandLabel}
              />
            }
          >
            <span className="chat-markdown-chrome-action-pill">
              {expanded ? (
                <Minimize2Icon className="size-3" />
              ) : (
                <Maximize2Icon className="size-3" />
              )}
            </span>
          </TooltipTrigger>
          <TooltipPopup side="top">{expandLabel}</TooltipPopup>
        </Tooltip>
        <Menu>
          <Tooltip>
            <TooltipTrigger
              render={
                <MenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="chat-markdown-chrome-action"
                      aria-label={copyLabel}
                    />
                  }
                />
              }
            >
              {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
            </TooltipTrigger>
            <TooltipPopup side="top">{copyLabel}</TooltipPopup>
          </Tooltip>
          <MenuPopup align="end">
            <MenuItem onClick={() => handleCopy("markdown")}>Copy as Markdown</MenuItem>
            <MenuItem onClick={() => handleCopy("csv")}>Copy as CSV</MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
}

export function MarkdownDetails({
  children,
  open = false,
}: Pick<React.ComponentProps<"details">, "children" | "open">) {
  const [isOpen, setIsOpen] = useState(open);
  const childNodes = Children.toArray(children);
  const summaryIndex = childNodes.findIndex(
    (child) => isValidElement(child) && child.type === "summary",
  );
  const summaryNode = summaryIndex >= 0 ? childNodes[summaryIndex] : null;
  const summary =
    isValidElement<{ children?: ReactNode }>(summaryNode) && summaryNode.props.children
      ? summaryNode.props.children
      : "Details";
  const content = childNodes.filter((_, index) => index !== summaryIndex);

  return (
    <Collapsible
      defaultOpen={open}
      onOpenChange={setIsOpen}
      className="chat-markdown-details my-2 border-y border-border/60"
      data-markdown-details=""
      data-markdown-details-open={isOpen ? "true" : "false"}
    >
      <CollapsibleTrigger
        className="flex w-full items-center gap-2 py-2 text-left text-sm font-medium text-foreground data-panel-open:[&_svg]:rotate-90"
        data-markdown-details-summary=""
      >
        <ChevronRightIcon
          className="size-4 shrink-0 text-muted-foreground transition-transform"
          aria-hidden
        />
        <span>{summary}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="pb-3 ps-6 text-foreground/80" data-markdown-details-content="">
          {content}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

const MARKDOWN_LINK_FAVICON_CLASS_NAME = "block size-full shrink-0 select-none";

/** Hosts whose favicon request already failed this session — skip straight to the globe. */
const failedFaviconHosts = new Set<string>();
/**
 * Hosts whose favicon already loaded. A remounted <img> for one of these is
 * served from the memory cache, but `loading="lazy"` and async decoding both
 * defer the first paint by a frame, which reads as a flash. Known hosts skip
 * both; only a host seen for the first time is lazy.
 */
const loadedFaviconHosts = new Set<string>();

const MarkdownLinkFavicon = memo(function MarkdownLinkFavicon({ host }: { host: string }) {
  const [failedHost, setFailedHost] = useState<string | null>(null);
  const faviconUrl = publicFaviconUrlForHost(host, 32);
  const known = loadedFaviconHosts.has(host);
  return (
    <span className="chat-markdown-link-favicon" aria-hidden>
      {faviconUrl === null || failedHost === host || failedFaviconHosts.has(host) ? (
        <GlobeIcon className={MARKDOWN_LINK_FAVICON_CLASS_NAME} />
      ) : (
        <img
          src={faviconUrl}
          alt=""
          referrerPolicy="no-referrer"
          loading={known ? "eager" : "lazy"}
          decoding={known ? "sync" : "async"}
          draggable={false}
          className={cn(MARKDOWN_LINK_FAVICON_CLASS_NAME, "rounded-sm")}
          onLoad={() => {
            loadedFaviconHosts.add(host);
          }}
          onError={() => {
            failedFaviconHosts.add(host);
            setFailedHost(host);
          }}
        />
      )}
    </span>
  );
});

function leadingExternalLinkTextLength(text: string): number {
  const protocol = /^(?:https?:\/\/)/i.exec(text)?.[0];
  if (protocol) return protocol.length;
  return Math.min(text.length, 1);
}

function breakableExternalLinkText(text: string): ReactNode[] {
  return Array.from(text, (character, index) => (
    <React.Fragment key={`${index}:${character}`}>
      {character}
      <wbr />
    </React.Fragment>
  ));
}

const SANITIZED_FRAGMENT_PREFIX = "user-content-";

function decodeMarkdownFragmentId(href: string): string {
  const encodedId = href.slice(1);
  try {
    return decodeURIComponent(encodedId);
  } catch {
    return encodedId;
  }
}

function normalizeSanitizedFragmentId(id: string): string {
  let normalizedId = id;
  while (normalizedId.startsWith(SANITIZED_FRAGMENT_PREFIX)) {
    normalizedId = normalizedId.slice(SANITIZED_FRAGMENT_PREFIX.length);
  }
  return normalizedId;
}

function findMarkdownFragmentTarget(anchor: HTMLAnchorElement, href: string): HTMLElement | null {
  const decodedId = decodeMarkdownFragmentId(href);
  const normalizedId = normalizeSanitizedFragmentId(decodedId);
  const matchesFragment = (element: HTMLElement) =>
    element.id === decodedId || normalizeSanitizedFragmentId(element.id) === normalizedId;
  const markdownRoot = anchor.closest<HTMLElement>(".chat-markdown");
  if (markdownRoot) {
    const localTargets = Array.from(markdownRoot.querySelectorAll<HTMLElement>("[id]"));
    const localTarget = localTargets.find(matchesFragment);
    if (localTarget) return localTarget;
  }

  return (
    document.getElementById(decodedId) ??
    Array.from(document.querySelectorAll<HTMLElement>("[id]")).find(matchesFragment) ??
    null
  );
}

export function handleMarkdownFragmentClick(
  event: ReactMouseEvent<HTMLAnchorElement>,
  href: string,
) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }

  const target = findMarkdownFragmentTarget(event.currentTarget, href);
  if (!target) return;

  event.preventDefault();
  const nextUrl = new URL(window.location.href);
  nextUrl.hash = href.slice(1);
  window.history.pushState(window.history.state, "", nextUrl);
  target.scrollIntoView({ block: "nearest" });
}

export function MarkdownExternalLinkContent({
  host,
  plainText,
  children,
}: {
  host: string;
  plainText: string | null;
  children: ReactNode;
}) {
  if (plainText) {
    const leadingLength = leadingExternalLinkTextLength(plainText);
    return (
      <>
        <span className="chat-markdown-link-leading">
          <MarkdownLinkFavicon host={host} />
          {plainText.slice(0, leadingLength)}
        </span>
        {breakableExternalLinkText(plainText.slice(leadingLength))}
      </>
    );
  }

  const childNodes = Children.toArray(children);
  const firstChild = childNodes[0];

  if (typeof firstChild === "string" && firstChild.length > 0) {
    const leadingLength = leadingExternalLinkTextLength(firstChild);
    return (
      <>
        <span className="chat-markdown-link-leading">
          <MarkdownLinkFavicon host={host} />
          {firstChild.slice(0, leadingLength)}
        </span>
        {breakableExternalLinkText(firstChild.slice(leadingLength))}
        {childNodes.slice(1)}
      </>
    );
  }

  return (
    <>
      <span className="chat-markdown-link-leading">
        <MarkdownLinkFavicon host={host} />
        {firstChild}
      </span>
      {childNodes.slice(1)}
    </>
  );
}
