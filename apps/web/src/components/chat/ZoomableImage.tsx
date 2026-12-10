import {
  type CSSProperties,
  type PointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

import { wasImageDisplayed } from "~/assets/assetUrls";
import { useReleaseImageOnUnmount } from "~/lib/useReleaseImageOnUnmount";
import { cn } from "~/lib/utils";
import {
  IMAGE_ZOOM_RESET,
  clampImageZoom,
  isImageZoomed,
  pinchImageZoom,
  toggleImageZoomAt,
  zoomImageAt,
  type ImagePinchStart,
  type ImageZoom,
  type ImageZoomBounds,
  type ImageZoomPoint,
} from "./imageZoom";

/** Two taps this close in time and space are a double tap. */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP_PX = 30;
/** A press that moves further than this is a drag, not a tap. */
const TAP_SLOP_PX = 10;
/** Trackpad pinches arrive as ctrl+wheel; this turns their delta into a scale factor. */
const WHEEL_ZOOM_SENSITIVITY = 0.01;
const SNAP_TRANSITION = "transform 180ms ease-out";
const KEYBOARD_ZOOM_STEP = 1.5;
const WHEEL_PLAIN_ZOOM_SENSITIVITY = 0.0025;
/**
 * A screen copy whose longest side reaches this was made smaller than its
 * picture, so zooming past it has detail to fetch. Matches the `screen` size.
 */
const SCREEN_COPY_LONGEST_SIDE = 2048;

export interface ZoomableImageHandle {
  readonly zoomIn: () => void;
  readonly zoomOut: () => void;
  readonly resetZoom: () => void;
  readonly panBy: (dx: number, dy: number) => void;
}

/**
 * A copy the page has already drawn, so the browser holds it and it can be
 * shown before anything arrives. Asked without loading anything: probing with
 * an image element would download every copy that isn't held.
 */
function firstDrawnSrc(candidates: ReadonlyArray<string> | undefined): string | null {
  return candidates?.find(wasImageDisplayed) ?? null;
}

/**
 * Which picture to draw: a copy already in the browser first, then the screen
 * copy, then the original once asked for, each kept until the next has loaded.
 */
function useProgressiveSrc(props: {
  readonly src: string;
  readonly originalSrc: string;
  readonly placeholderSrcs: ReadonlyArray<string> | undefined;
  readonly originalWanted: boolean;
  readonly onError: (() => void) | undefined;
}) {
  const { src, originalSrc, originalWanted, onError } = props;
  // The original itself, when the page already drew it, beats any copy.
  const [shown, setShown] = useState(
    () => firstDrawnSrc([originalSrc, ...(props.placeholderSrcs ?? [])]) ?? src,
  );
  const onErrorRef = useRef(onError);
  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);
  const showingPlaceholder = shown !== src && shown !== originalSrc;
  useEffect(() => {
    if (!showingPlaceholder) return;
    const loader = new Image();
    let current = true;
    loader.addEventListener("load", () => {
      if (current) setShown((previous) => (previous === originalSrc ? previous : src));
    });
    loader.addEventListener("error", () => {
      if (current) onErrorRef.current?.();
    });
    loader.src = src;
    return () => {
      current = false;
      loader.src = "";
    };
  }, [originalSrc, showingPlaceholder, src]);
  const [originalFailed, setOriginalFailed] = useState(false);
  useEffect(() => {
    if (!originalWanted || originalSrc === src) return;
    const loader = new Image();
    let current = true;
    // The copy stays on screen until the original has arrived; if it never
    // does, the copy is what there is, and the button says so.
    loader.addEventListener("load", () => {
      if (current) setShown(originalSrc);
    });
    loader.addEventListener("error", () => {
      if (current) setOriginalFailed(true);
    });
    loader.src = originalSrc;
    return () => {
      current = false;
      loader.src = "";
    };
  }, [originalSrc, originalWanted, src]);
  return { shown, originalFailed };
}

type Gesture =
  | { readonly kind: "pan"; readonly zoom: ImageZoom; readonly origin: ImageZoomPoint }
  | { readonly kind: "pinch"; readonly start: ImagePinchStart };

const distance = (a: ImageZoomPoint, b: ImageZoomPoint) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: ImageZoomPoint, b: ImageZoomPoint) => ({
  x: (a.x + b.x) / 2,
  y: (a.y + b.y) / 2,
});

/**
 * An image the viewer can pinch, drag, and double-tap to zoom; on a desktop
 * a click zooms in and out, and a trackpad pinch (ctrl+wheel) zooms too. The page itself
 * is pinned at its initial scale, so the surface claims every touch
 * (`touch-action: none`). Zoom lives in a ref and is written straight to the
 * image's transform, so a gesture never re-renders anything. Remount it (a
 * `key`) to start a new image unzoomed.
 */
export function ZoomableImage(props: {
  /** What the viewer shows: a screen-sized copy, or the image itself. */
  readonly src: string;
  /**
   * Longest side of the screen-sized copy passed in `src`, used to detect
   * whether the image was downscaled and should offer / auto-fetch `originalSrc`.
   * Defaults to 2048px (`screen` thumbnail); mobile viewers pass 1024px (`wide`).
   */
  readonly screenCopyLongestSide?: number;
  /**
   * The full image, fetched only when someone zooms past what `src` covers or
   * asks for it. Omitted when `src` is the full image.
   */
  readonly originalSrc?: string;
  /** Smaller copies the page may already hold, shown at once while `src` loads. */
  readonly placeholderSrcs?: ReadonlyArray<string>;
  readonly alt: string;
  /** Classes for the image, which keeps its fitted size while zoomed. */
  readonly className?: string;
  /** Classes for the surface that receives gestures and clips the zoomed image. */
  readonly surfaceClassName?: string;
  /** Imperative zoom/pan controls for keyboard shortcuts and toolbar buttons. */
  readonly controlsRef?: RefObject<ZoomableImageHandle | null> | undefined;
  /** Called when the integer zoom percentage changes (100..600). */
  readonly onZoomChange?: ((zoomPercent: number) => void) | undefined;
  /** When true, plain mouse wheel also zooms smoothly at the cursor (for modal lightboxes). */
  readonly wheelZoom?: boolean | undefined;
  readonly onError?: () => void;
}) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const zoomRef = useRef<ImageZoom>(IMAGE_ZOOM_RESET);
  const lastReportedPercentRef = useRef(100);
  const onZoomChangeRef = useRef(props.onZoomChange);
  onZoomChangeRef.current = props.onZoomChange;
  const wheelZoomRef = useRef(props.wheelZoom === true);
  wheelZoomRef.current = props.wheelZoom === true;
  const pointersRef = useRef(new Map<number, ImageZoomPoint>());
  const gestureRef = useRef<Gesture | null>(null);
  const pressRef = useRef<{ readonly at: number; readonly origin: ImageZoomPoint } | null>(null);
  const lastTapRef = useRef<{ readonly at: number; readonly point: ImageZoomPoint } | null>(null);
  const [zoomed, setZoomed] = useState(false);
  const originalSrc = props.originalSrc ?? props.src;
  const screenCopyLongestSide = props.screenCopyLongestSide ?? SCREEN_COPY_LONGEST_SIDE;
  const [originalWanted, setOriginalWanted] = useState(false);
  const { shown, originalFailed } = useProgressiveSrc({
    src: props.src,
    originalSrc,
    placeholderSrcs: props.placeholderSrcs,
    originalWanted,
    onError: props.onError,
  });
  const hasOriginal = originalSrc !== props.src;
  const showingOriginal = shown === originalSrc;
  /**
   * Whether the screen copy on screen was made smaller than its picture. A
   * picture smaller than the copy's size is sent as it is, so its copy already
   * is the original and there is nothing more to view. Unknown until it loads.
   */
  const [copyReduced, setCopyReduced] = useState<boolean | null>(null);
  /**
   * The picture's shape, from whichever copy loads first. A placeholder, the
   * screen copy and the original share it, so the image is sized from the
   * shape, never its pixel count: it used to draw a small copy at its own
   * few pixels, then jump to the original's full size. `--image-aspect` lets
   * the caller's classes fit it to their box; 1 until anything has loaded.
   */
  const [aspect, setAspect] = useState<number | null>(null);
  const offerOriginal =
    hasOriginal && !showingOriginal && shown === props.src && copyReduced === true;

  const bounds = useCallback((): ImageZoomBounds => {
    const surface = surfaceRef.current;
    const image = imageRef.current;
    return {
      imageWidth: image?.offsetWidth ?? 0,
      imageHeight: image?.offsetHeight ?? 0,
      viewportWidth: surface?.clientWidth ?? 0,
      viewportHeight: surface?.clientHeight ?? 0,
    };
  }, []);

  const hasOriginalRef = useRef(hasOriginal);
  const screenCopyLongestSideRef = useRef(screenCopyLongestSide);
  useEffect(() => {
    hasOriginalRef.current = hasOriginal;
    screenCopyLongestSideRef.current = screenCopyLongestSide;
  }, [hasOriginal, screenCopyLongestSide]);

  // Release the decoded backing bitmap immediately on true unmount (never while
  // connected during `<StrictMode>` simulated cleanups) so consecutive lightbox
  // opens on iOS WebKit do not accumulate multi-megabyte GPU surfaces.
  useReleaseImageOnUnmount(imageRef, shown);

  const apply = useCallback((next: ImageZoom, animate = false) => {
    zoomRef.current = next;
    const image = imageRef.current;
    if (image) {
      image.style.transition = animate ? SNAP_TRANSITION : "";
      image.style.transform = isImageZoomed(next)
        ? `translate3d(${next.x}px, ${next.y}px, 0) scale(${next.scale})`
        : "";
      // Zoomed past the screen copy's own pixels: fetch the original, if the
      // copy was made smaller than it.
      const drawnPx =
        next.scale *
        image.offsetWidth *
        (typeof window === "undefined" ? 1 : window.devicePixelRatio);
      const copyWasReduced =
        Math.max(image.naturalWidth, image.naturalHeight) >= screenCopyLongestSideRef.current;
      if (
        hasOriginalRef.current &&
        image.naturalWidth > 0 &&
        copyWasReduced &&
        drawnPx > image.naturalWidth * 1.05
      ) {
        setOriginalWanted(true);
      }
    }
    setZoomed(isImageZoomed(next));
    const percent = Math.round(next.scale * 100);
    if (percent !== lastReportedPercentRef.current) {
      lastReportedPercentRef.current = percent;
      onZoomChangeRef.current?.(percent);
    }
  }, []);

  useImperativeHandle(
    props.controlsRef,
    () => ({
      zoomIn: () => {
        const current = zoomRef.current;
        apply(
          zoomImageAt(current, { x: 0, y: 0 }, current.scale * KEYBOARD_ZOOM_STEP, bounds()),
          true,
        );
      },
      zoomOut: () => {
        const current = zoomRef.current;
        const targetScale = current.scale / KEYBOARD_ZOOM_STEP;
        apply(
          targetScale <= 1.08
            ? IMAGE_ZOOM_RESET
            : zoomImageAt(current, { x: 0, y: 0 }, targetScale, bounds()),
          true,
        );
      },
      resetZoom: () => {
        apply(IMAGE_ZOOM_RESET, true);
      },
      panBy: (dx: number, dy: number) => {
        const current = zoomRef.current;
        if (!isImageZoomed(current)) return;
        apply(
          clampImageZoom({ scale: current.scale, x: current.x + dx, y: current.y + dy }, bounds()),
          true,
        );
      },
    }),
    [apply, bounds],
  );

  /** A client point, measured from the surface's centre like the zoom itself. */
  const pointFrom = useCallback((clientX: number, clientY: number): ImageZoomPoint => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: clientX - (rect.left + rect.width / 2), y: clientY - (rect.top + rect.height / 2) };
  }, []);

  /** Restarts from the fingers still down, so lifting one of two keeps panning smoothly. */
  const restartGesture = useCallback(() => {
    const [first, second] = pointersRef.current.values();
    if (first && second) {
      gestureRef.current = {
        kind: "pinch",
        start: {
          zoom: zoomRef.current,
          midpoint: midpoint(first, second),
          distance: distance(first, second),
        },
      };
    } else if (first) {
      gestureRef.current = { kind: "pan", zoom: zoomRef.current, origin: first };
    } else {
      gestureRef.current = null;
    }
  }, []);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = pointFrom(event.clientX, event.clientY);
    pointersRef.current.set(event.pointerId, point);
    pressRef.current =
      pointersRef.current.size === 1 ? { at: event.timeStamp, origin: point } : null;
    restartGesture();
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const pointers = pointersRef.current;
    if (!pointers.has(event.pointerId)) return;
    const point = pointFrom(event.clientX, event.clientY);
    pointers.set(event.pointerId, point);
    const press = pressRef.current;
    if (press && distance(point, press.origin) > TAP_SLOP_PX) pressRef.current = null;

    const gesture = gestureRef.current;
    if (gesture?.kind === "pinch") {
      const [first, second] = pointers.values();
      if (!first || !second) return;
      apply(
        pinchImageZoom(gesture.start, midpoint(first, second), distance(first, second), bounds()),
      );
      return;
    }
    // One finger only pans an image that is already zoomed.
    if (gesture?.kind === "pan" && isImageZoomed(gesture.zoom)) {
      apply(
        clampImageZoom(
          {
            scale: gesture.zoom.scale,
            x: gesture.zoom.x + point.x - gesture.origin.x,
            y: gesture.zoom.y + point.y - gesture.origin.y,
          },
          bounds(),
        ),
      );
    }
  };

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const pointers = pointersRef.current;
    const point = pointers.get(event.pointerId);
    if (!point || !pointers.delete(event.pointerId)) return;
    const press = pressRef.current;
    // A mouse click may be held as long as it likes; it is a click while it
    // stays put. A touch tap has to be quick to tell it from a hold.
    const isMouse = event.pointerType === "mouse";
    const tapped =
      event.type === "pointerup" &&
      pointers.size === 0 &&
      press !== null &&
      (isMouse || event.timeStamp - press.at < DOUBLE_TAP_MS);
    pressRef.current = null;
    restartGesture();
    if (!tapped) return;

    const lastTap = lastTapRef.current;
    const secondTap =
      lastTap !== null &&
      event.timeStamp - lastTap.at < DOUBLE_TAP_MS &&
      distance(point, lastTap.point) < DOUBLE_TAP_SLOP_PX;
    if (isMouse) {
      // The zoom-in cursor promises a click zooms. The second click of a
      // double click is swallowed, so a habitual double click zooms once.
      lastTapRef.current = secondTap ? null : { at: event.timeStamp, point };
      if (!secondTap) apply(toggleImageZoomAt(zoomRef.current, point, bounds()), true);
      return;
    }
    if (secondTap) {
      lastTapRef.current = null;
      apply(toggleImageZoomAt(zoomRef.current, point, bounds()), true);
      return;
    }
    lastTapRef.current = { at: event.timeStamp, point };
  };

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    // Registered natively: React's wheel listener is passive and cannot stop
    // the page from scrolling or the browser from zooming.
    const onWheel = (event: WheelEvent) => {
      const zoom = zoomRef.current;
      if (event.ctrlKey) {
        event.preventDefault();
        const factor = Math.exp(-event.deltaY * WHEEL_ZOOM_SENSITIVITY);
        apply(
          zoomImageAt(zoom, pointFrom(event.clientX, event.clientY), zoom.scale * factor, bounds()),
        );
        return;
      }
      if (wheelZoomRef.current && event.deltaY !== 0 && !event.shiftKey) {
        event.preventDefault();
        const factor = Math.exp(-event.deltaY * WHEEL_PLAIN_ZOOM_SENSITIVITY);
        const nextScale = zoom.scale * factor;
        apply(
          nextScale <= 1.02
            ? IMAGE_ZOOM_RESET
            : zoomImageAt(zoom, pointFrom(event.clientX, event.clientY), nextScale, bounds()),
        );
        return;
      }
      if (!isImageZoomed(zoom)) return;
      event.preventDefault();
      apply(
        clampImageZoom(
          { scale: zoom.scale, x: zoom.x - event.deltaX, y: zoom.y - event.deltaY },
          bounds(),
        ),
      );
    };
    // iOS Safari still zooms the page on a pinch despite the pinned viewport
    // unless its own gesture events are cancelled.
    const cancel = (event: Event) => event.preventDefault();
    const onResize = () => apply(clampImageZoom(zoomRef.current, bounds()));
    surface.addEventListener("wheel", onWheel, { passive: false });
    surface.addEventListener("gesturestart", cancel);
    surface.addEventListener("gesturechange", cancel);
    window.addEventListener("resize", onResize);
    return () => {
      surface.removeEventListener("wheel", onWheel);
      surface.removeEventListener("gesturestart", cancel);
      surface.removeEventListener("gesturechange", cancel);
      window.removeEventListener("resize", onResize);
    };
  }, [apply, bounds, pointFrom]);

  return (
    <div
      ref={surfaceRef}
      data-zoomable-image={zoomed ? "zoomed" : "fit"}
      className={cn(
        "relative touch-none select-none",
        zoomed ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in",
        props.surfaceClassName,
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
    >
      <img
        ref={imageRef}
        src={shown}
        alt={props.alt}
        draggable={false}
        className={cn("select-none [-webkit-touch-callout:none]", props.className)}
        style={
          {
            aspectRatio: aspect ?? 1,
            "--image-aspect": aspect ?? 1,
          } as CSSProperties
        }
        onLoad={(event) => {
          const loaded = event.currentTarget;
          if (aspect === null && loaded.naturalWidth > 0 && loaded.naturalHeight > 0) {
            setAspect(loaded.naturalWidth / loaded.naturalHeight);
          }
          if (shown !== props.src) return;
          const image = event.currentTarget;
          setCopyReduced(
            Math.max(image.naturalWidth, image.naturalHeight) >= screenCopyLongestSide,
          );
        }}
        onError={() => {
          // Only the screen copy failing means the image can't be shown.
          if (shown === props.src) props.onError?.();
        }}
      />
      {offerOriginal ? (
        <button
          type="button"
          className="absolute bottom-2 right-2 z-10 rounded-full bg-black/60 px-3 py-1 text-xs text-white/90 hover:bg-black/75 disabled:opacity-70"
          disabled={originalWanted}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            setOriginalWanted(true);
          }}
        >
          {originalFailed
            ? "Original unavailable"
            : originalWanted
              ? "Loading original…"
              : "View original"}
        </button>
      ) : null}
    </div>
  );
}
