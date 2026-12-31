import { resolveReadImagePreview } from "@t3tools/client-runtime/state/read-image-preview";
import { memo, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeftIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  LoaderCircleIcon,
  MinusIcon,
  PlusIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";

import {
  displayAssetThumbnailUrl,
  useAssetUrlState,
  withAssetRevision,
} from "../../assets/assetUrls";
import { recordWebPageLifecycleEvent } from "../../browser/webPageLifecycle";
import { useLatestRef } from "../../hooks/useLatestRef";
import { useReleaseImageOnUnmount } from "../../lib/useReleaseImageOnUnmount";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  useModalEscapeDismiss,
  useModalFocusTrap,
  useModalInertBackground,
} from "../ui/modalInert";
import { ChatImageMarkup, type ImageMarkupProps } from "./ChatImageMarkup";
import {
  expandedImageItemKey,
  type ExpandedImageAsset,
  type ExpandedImageItem,
  type ExpandedImagePreview,
} from "./ExpandedImagePreview";
import { SwipeableImageArea } from "./SwipeableImageArea";
import { ZoomableImage, type ZoomableImageHandle } from "./ZoomableImage";

const KEYBOARD_PAN_STEP_PX = 60;

interface ExpandedImageDialogProps {
  preview: ExpandedImagePreview;
  onClose: () => void;
  fullScreenMobile?: boolean;
  onApplyMarkup?: ImageMarkupProps["onApply"];
  /** Optional ref populated with the dialog's clean dismiss handler (including mobile history pop). */
  dismissRef?: RefObject<(() => void) | null>;
}

const MOBILE_IMAGE_VIEWER_HISTORY_KEY = "__t3MobileImageViewer";

function currentMobileImageViewerHistoryEntry(): unknown {
  const state: unknown = window.history.state;
  if (typeof state !== "object" || state === null) return null;
  return Reflect.get(state, MOBILE_IMAGE_VIEWER_HISTORY_KEY);
}

interface ImageViewProps {
  readonly className: string;
  readonly surfaceClassName: string;
  readonly controlsRef?: RefObject<ZoomableImageHandle | null>;
  readonly onZoomChange?: (zoomPercent: number) => void;
  readonly wheelZoom?: boolean;
}

/**
 * What the viewer loads for an image: a screen-sized copy rather than the
 * original, which on a phone's data link took many seconds for a large
 * render. On compact mobile viewports, cap the screen copy at `wide` (1024px,
 * ~4 MB uncompressed vs ~16 MB for 2048px) so repeated lightbox opens don't
 * exhaust iOS WebKit's GPU image budget. The original still loads seamlessly
 * when someone pinches past the copy or taps "View original".
 */
export function viewerImageSources(src: string, options?: { readonly compactScreen?: boolean }) {
  const compact = options?.compactScreen === true;
  return {
    src: displayAssetThumbnailUrl(src, compact ? "wide" : "screen"),
    screenCopyLongestSide: compact ? 1024 : 2048,
    originalSrc: src,
    placeholderSrcs: (compact
      ? [displayAssetThumbnailUrl(src, "bubble"), displayAssetThumbnailUrl(src, "tile")]
      : [
          displayAssetThumbnailUrl(src, "wide"),
          displayAssetThumbnailUrl(src, "bubble"),
          displayAssetThumbnailUrl(src, "tile"),
        ]
    ).filter((candidate) => candidate !== src),
  };
}

/** Tells the viewer, once, that an image can't be shown, so it leaves the gallery. */
type ReportUnavailable = (itemKey: string) => void;

function useReportUnavailable(
  unavailable: boolean,
  itemKey: string,
  onUnavailable: ReportUnavailable,
) {
  useEffect(() => {
    if (unavailable) onUnavailable(itemKey);
  }, [itemKey, onUnavailable, unavailable]);
}

/**
 * Where an asset image loads from: its resource, else its fallback resource,
 * else the copy a tool kept, else nowhere.
 */
function useAssetImageSource(asset: ExpandedImageAsset) {
  const [onFallback, setOnFallback] = useState(false);
  const fallbackLeft = !onFallback && asset.fallbackResource !== undefined;
  const resource = onFallback && asset.fallbackResource ? asset.fallbackResource : asset.resource;
  const state = useAssetUrlState(asset.environmentId, resource);
  const [failedSrcs, setFailedSrcs] = useState<ReadonlySet<string>>(() => new Set());
  const assetUrl = state._tag === "Success" ? withAssetRevision(state.url, asset.revision) : null;
  const failed = state._tag === "Failure" || (assetUrl !== null && failedSrcs.has(assetUrl));
  const moveOn = fallbackLeft && failed;
  useEffect(() => {
    if (moveOn) setOnFallback(true);
  }, [moveOn]);
  const preview = moveOn
    ? ({ _tag: "Loading" } as const)
    : resolveReadImagePreview({
        assetFailed: state._tag === "Failure",
        assetUrl,
        storedSrc: fallbackLeft ? null : (asset.fallbackSrc ?? null),
        failedSrcs,
      });
  const fail = useCallback(
    (src: string) => setFailedSrcs((previous) => new Set(previous).add(src)),
    [],
  );
  return { preview, fail };
}

function AssetImageMarkup({
  asset,
  compactScreen = false,
  ...props
}: Omit<ImageMarkupProps, "src"> & {
  asset: ExpandedImageAsset;
  compactScreen?: boolean;
}) {
  const { preview, fail } = useAssetImageSource(asset);
  const src = preview._tag === "Image" ? preview.src : null;
  return (
    <ChatImageMarkup
      {...props}
      src={src ? viewerImageSources(src, { compactScreen }).src : null}
      loadFailed={preview._tag === "Unavailable"}
      onImageError={() => {
        if (src) fail(src);
      }}
    />
  );
}

interface ItemProps {
  readonly item: ExpandedImageItem;
  readonly itemKey: string;
  readonly compactScreen?: boolean;
  readonly onUnavailable: ReportUnavailable;
}

/** The shown image: a ready URL, or an asset fetched now that it has come up. */
function ExpandedImageContent({
  item,
  itemKey,
  compactScreen = false,
  onUnavailable,
  ...view
}: ImageViewProps & ItemProps) {
  if ("src" in item) {
    return (
      <ZoomableImage
        {...viewerImageSources(item.src, { compactScreen })}
        alt={item.name}
        className={view.className}
        surfaceClassName={view.surfaceClassName}
        controlsRef={view.controlsRef}
        onZoomChange={view.onZoomChange}
        wheelZoom={view.wheelZoom}
        onError={() => onUnavailable(itemKey)}
      />
    );
  }
  return (
    <ExpandedAssetImage
      asset={item.asset}
      name={item.name}
      itemKey={itemKey}
      compactScreen={compactScreen}
      onUnavailable={onUnavailable}
      {...view}
    />
  );
}

function ExpandedAssetImage({
  asset,
  name,
  itemKey,
  compactScreen = false,
  onUnavailable,
  className,
  surfaceClassName,
  controlsRef,
  onZoomChange,
  wheelZoom,
}: ImageViewProps & Omit<ItemProps, "item"> & { asset: ExpandedImageAsset; name: string }) {
  const { preview, fail } = useAssetImageSource(asset);
  useReportUnavailable(preview._tag === "Unavailable", itemKey, onUnavailable);
  if (preview._tag === "Image") {
    const src = preview.src;
    return (
      <ZoomableImage
        key={src}
        {...viewerImageSources(src, { compactScreen })}
        alt={name}
        className={className}
        surfaceClassName={surfaceClassName}
        controlsRef={controlsRef}
        onZoomChange={onZoomChange}
        wheelZoom={wheelZoom}
        onError={() => fail(src)}
      />
    );
  }
  return (
    <div className={cn(surfaceClassName, "flex min-h-48 min-w-64 items-center justify-center")}>
      {preview._tag === "Loading" ? (
        <LoaderCircleIcon
          className="size-6 animate-spin text-muted-foreground"
          aria-label="Loading image"
        />
      ) : null}
    </div>
  );
}

function HiddenPreloadImg(props: { readonly src: string; readonly onError: () => void }) {
  const imgRef = useRef<HTMLImageElement>(null);
  useReleaseImageOnUnmount(imgRef, props.src);
  return (
    <img
      ref={imgRef}
      src={props.src}
      alt=""
      aria-hidden
      decoding="async"
      className="hidden"
      onError={props.onError}
    />
  );
}

/**
 * Starts fetching a neighbouring image's screen copy (never its original), so
 * swiping to it shows it at once, and
 * finds out ahead of the swipe when it can't be shown.
 */
function PreloadImage({ item, itemKey, compactScreen = false, onUnavailable }: ItemProps) {
  if ("src" in item) {
    return (
      <HiddenPreloadImg
        src={viewerImageSources(item.src, { compactScreen }).src}
        onError={() => onUnavailable(itemKey)}
      />
    );
  }
  return (
    <PreloadAssetImage
      asset={item.asset}
      itemKey={itemKey}
      compactScreen={compactScreen}
      onUnavailable={onUnavailable}
    />
  );
}

function PreloadAssetImage({
  asset,
  itemKey,
  compactScreen = false,
  onUnavailable,
}: Omit<ItemProps, "item"> & { asset: ExpandedImageAsset }) {
  const { preview, fail } = useAssetImageSource(asset);
  useReportUnavailable(preview._tag === "Unavailable", itemKey, onUnavailable);
  if (preview._tag !== "Image") return null;
  const src = preview.src;
  return (
    <HiddenPreloadImg
      src={viewerImageSources(src, { compactScreen }).src}
      onError={() => fail(src)}
    />
  );
}

export const ExpandedImageDialog = memo(function ExpandedImageDialog(
  props: ExpandedImageDialogProps,
) {
  // A sheet may already own aria-hidden on the entire app. Keep the viewer
  // and its markup editor outside that subtree for this opening, even if the
  // sheet finishes closing while the image is open.
  const [portal] = useState(() =>
    props.fullScreenMobile &&
    typeof document !== "undefined" &&
    document.getElementById("root")?.matches('[inert], [aria-hidden="true"], [data-base-ui-inert]')
      ? document.body
      : null,
  );
  const viewer = <ImageViewer {...props} />;
  return portal ? createPortal(viewer, portal) : viewer;
});

function ImageViewer({
  preview,
  onClose,
  fullScreenMobile = false,
  onApplyMarkup,
  dismissRef,
}: ExpandedImageDialogProps) {
  const [editing, setEditing] = useState(false);
  const zoomPercentRef = useRef(100);
  const zoomControlsRef = useRef<ZoomableImageHandle | null>(null);
  const zoomOutButtonRef = useRef<HTMLButtonElement | null>(null);
  const zoomResetButtonRef = useRef<HTMLButtonElement | null>(null);
  const zoomInButtonRef = useRef<HTMLButtonElement | null>(null);

  /**
   * Writes zoom readout and boundary disabled states directly to the toolbar
   * DOM nodes so continuous 60-120Hz pinch/wheel gestures never re-render
   * ExpandedImageDialog or churn window listeners.
   */
  const syncZoomReadout = useCallback((percent: number) => {
    zoomPercentRef.current = percent;
    const zoomed = percent > 100;
    if (zoomOutButtonRef.current) {
      zoomOutButtonRef.current.disabled = !zoomed;
    }
    if (zoomResetButtonRef.current) {
      zoomResetButtonRef.current.disabled = !zoomed;
      zoomResetButtonRef.current.textContent = `${percent}%`;
      zoomResetButtonRef.current.setAttribute(
        "aria-label",
        zoomed ? `Reset zoom (${percent}%)` : "Zoom level 100%",
      );
      zoomResetButtonRef.current.title = zoomed ? "Reset zoom (0)" : "100%";
    }
    if (zoomInButtonRef.current) {
      zoomInButtonRef.current.disabled = percent >= 600;
    }
  }, []);
  // Which side the shown image came in from, so it slides in from there.
  const [enterFrom, setEnterFrom] = useState<-1 | 1 | null>(null);
  const [mobileHistoryEntryId] = useState(
    () => `image-preview-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const onCloseRef = useLatestRef(onClose);
  const pendingBack = useRef<number | null>(null);
  // Images found to be gone or undecodable leave the gallery rather than
  // showing an empty frame: the shown one, or a neighbour while preloading.
  const [unavailableKeys, setUnavailableKeys] = useState<ReadonlySet<string>>(() => new Set());
  const markUnavailable = useCallback(
    (itemKey: string) =>
      setUnavailableKeys((previous) =>
        previous.has(itemKey) ? previous : new Set(previous).add(itemKey),
      ),
    [],
  );
  const entries = useMemo(
    () => preview.images.map((item, at) => ({ item, key: `${at}:${expandedImageItemKey(item)}` })),
    [preview.images],
  );
  const visible = useMemo(
    () => entries.filter((entry) => !unavailableKeys.has(entry.key)),
    [entries, unavailableKeys],
  );
  // The shown image, and its place in case it leaves: the next one takes it.
  const [position, setPosition] = useState(() => ({
    key: entries[preview.index]?.key ?? "",
    at: preview.index,
  }));
  const count = visible.length;
  const found = visible.findIndex((entry) => entry.key === position.key);
  const index = found >= 0 ? found : Math.max(0, Math.min(position.at, count - 1));

  const navigateImage = useCallback(
    (direction: -1 | 1) => {
      if (count === 0) return;
      const next = (index + direction + count) % count;
      setPosition({ key: visible[next]?.key ?? "", at: next });
      setEnterFrom(direction);
    },
    [count, index, visible],
  );

  const hasMobileHistory = fullScreenMobile && preview.images.length > 0;
  useEffect(() => {
    if (!hasMobileHistory) return;
    recordWebPageLifecycleEvent("image-open");

    if (currentMobileImageViewerHistoryEntry() !== mobileHistoryEntryId) {
      const state: unknown = window.history.state;
      const previousState = typeof state === "object" && state !== null ? state : {};
      try {
        window.history.pushState(
          { ...previousState, [MOBILE_IMAGE_VIEWER_HISTORY_KEY]: mobileHistoryEntryId },
          "",
          window.location.href,
        );
      } catch {
        // History changes can be throttled. The in-app back button still works.
        return;
      }
    }

    const clearPending = () => {
      if (pendingBack.current !== null) window.clearTimeout(pendingBack.current);
      pendingBack.current = null;
    };
    const handlePopState = () => {
      clearPending();
      onCloseRef.current();
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      clearPending();
      window.removeEventListener("popstate", handlePopState);
    };
  }, [hasMobileHistory, mobileHistoryEntryId, onCloseRef]);

  const dismiss = useCallback(() => {
    if (pendingBack.current !== null) return;
    if (fullScreenMobile && currentMobileImageViewerHistoryEntry() === mobileHistoryEntryId) {
      recordWebPageLifecycleEvent("history-back-image");
      // A second tap before popstate must not navigate out of the chat. If
      // WebKit ignores the traversal, still release the modal locally.
      pendingBack.current = window.setTimeout(() => onCloseRef.current(), 1_500);
      try {
        window.history.back();
        return;
      } catch {
        window.clearTimeout(pendingBack.current);
        pendingBack.current = null;
      }
    }
    onCloseRef.current();
  }, [fullScreenMobile, mobileHistoryEntryId, onCloseRef]);

  useEffect(() => {
    if (!dismissRef) return;
    dismissRef.current = dismiss;
    return () => {
      if (dismissRef.current === dismiss) {
        dismissRef.current = null;
      }
    };
  }, [dismiss, dismissRef]);

  const currentItemKey = visible[index]?.key ?? "";
  useEffect(() => {
    syncZoomReadout(100);
  }, [currentItemKey, syncZoomReadout]);

  useEffect(() => {
    syncZoomReadout(zoomPercentRef.current);
  }, [fullScreenMobile, syncZoomReadout]);

  useEffect(() => {
    if (editing) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        event.stopPropagation();
        zoomControlsRef.current?.zoomIn();
        return;
      }
      if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        event.stopPropagation();
        zoomControlsRef.current?.zoomOut();
        return;
      }
      if (event.key === "0") {
        event.preventDefault();
        event.stopPropagation();
        zoomControlsRef.current?.resetZoom();
        return;
      }
      if (zoomPercentRef.current > 100) {
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          event.stopPropagation();
          zoomControlsRef.current?.panBy(KEYBOARD_PAN_STEP_PX, 0);
          return;
        }
        if (event.key === "ArrowRight") {
          event.preventDefault();
          event.stopPropagation();
          zoomControlsRef.current?.panBy(-KEYBOARD_PAN_STEP_PX, 0);
          return;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          event.stopPropagation();
          zoomControlsRef.current?.panBy(0, KEYBOARD_PAN_STEP_PX);
          return;
        }
        if (event.key === "ArrowDown") {
          event.preventDefault();
          event.stopPropagation();
          zoomControlsRef.current?.panBy(0, -KEYBOARD_PAN_STEP_PX);
          return;
        }
      }
      if (count <= 1) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        navigateImage(-1);
        return;
      }
      if (event.key !== "ArrowRight") return;
      event.preventDefault();
      event.stopPropagation();
      navigateImage(1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [count, editing, navigateImage]);

  const dialogRef = useRef<HTMLDivElement>(null);
  const [initialInvokingControl] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  useModalInertBackground();
  useModalFocusTrap(dialogRef, !editing);
  useModalEscapeDismiss(dialogRef, dismiss, !editing);
  useEffect(() => {
    return () => {
      // Skip focus bounce during React StrictMode's simulated unmount while
      // the lightbox dialog remains connected in the DOM.
      if (dialogRef.current?.isConnected) {
        return;
      }
      if (
        initialInvokingControl &&
        initialInvokingControl.isConnected &&
        !initialInvokingControl.inert &&
        initialInvokingControl.closest("[inert]") === null &&
        document.activeElement !== initialInvokingControl
      ) {
        initialInvokingControl.focus();
      }
    };
  }, [initialInvokingControl]);

  // Nothing left that can be shown.
  useEffect(() => {
    if (count === 0) dismiss();
  }, [count, dismiss]);

  const shown = visible[index];
  if (!shown) return null;
  const { item, key: itemKey } = shown;
  if (editing && onApplyMarkup) {
    const markupProps = {
      name: item.name,
      onCancel: () => setEditing(false),
      onApply: onApplyMarkup,
      onDone: dismiss,
    };
    return "src" in item ? (
      <ChatImageMarkup
        {...markupProps}
        src={viewerImageSources(item.src, { compactScreen: fullScreenMobile }).src}
      />
    ) : (
      <AssetImageMarkup {...markupProps} asset={item.asset} compactScreen={fullScreenMobile} />
    );
  }
  const markupButton = onApplyMarkup ? (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label="Annotate image"
      title="Annotate image"
      className="pointer-events-auto z-20 size-9 shrink-0 rounded-full border border-white/20 bg-black/75 text-white hover:bg-neutral-800 hover:text-white [:hover,[data-pressed]]:bg-neutral-800"
      onClick={() => setEditing(true)}
    >
      <SparklesIcon className="size-4 text-current opacity-100" />
    </Button>
  ) : null;
  // On full-screen mobile, preload only the next neighbour rather than both
  // directions simultaneously so iOS WebKit doesn't decode three screen-sized
  // backing bitmaps in parallel on dialog open. For a 2-image gallery, next
  // and previous are the same item, so include it only once.
  const neighbours =
    count > 1
      ? fullScreenMobile || count === 2
        ? [visible[(index + 1) % count]]
        : [visible[(index + 1) % count], visible[(index - 1 + count) % count]]
      : [];
  const preloads = (
    <>
      {neighbours.map((neighbour) =>
        neighbour && neighbour.key !== itemKey ? (
          <PreloadImage
            key={neighbour.key}
            item={neighbour.item}
            itemKey={neighbour.key}
            compactScreen={fullScreenMobile}
            onUnavailable={markUnavailable}
          />
        ) : null,
      )}
    </>
  );

  const zoomToolbar = (
    <div
      role="group"
      aria-label="Zoom controls"
      className="pointer-events-auto inline-flex items-center gap-0.5 rounded-full border border-white/15 bg-black/65 px-1.5 py-0.5 text-white shadow-sm backdrop-blur-xs"
    >
      <Button
        ref={zoomOutButtonRef}
        type="button"
        variant="ghost"
        size="icon-xs"
        disabled
        aria-label="Zoom out"
        title="Zoom out (-)"
        className="size-7 rounded-full text-white hover:bg-white/15 hover:text-white [:hover,[data-pressed]]:bg-white/15 disabled:opacity-40"
        onClick={() => zoomControlsRef.current?.zoomOut()}
      >
        <MinusIcon className="size-3.5 text-current opacity-100" />
      </Button>
      <Button
        ref={zoomResetButtonRef}
        type="button"
        variant="ghost"
        size="xs"
        disabled
        aria-label="Zoom level 100%"
        title="100%"
        className="h-7 min-w-11 rounded-full px-1.5 font-mono tabular-nums text-white hover:bg-white/15 hover:text-white [:hover,[data-pressed]]:bg-white/15 disabled:opacity-80"
        onClick={() => zoomControlsRef.current?.resetZoom()}
      >
        100%
      </Button>
      <Button
        ref={zoomInButtonRef}
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="Zoom in"
        title="Zoom in (+)"
        className="size-7 rounded-full text-white hover:bg-white/15 hover:text-white [:hover,[data-pressed]]:bg-white/15 disabled:opacity-40"
        onClick={() => zoomControlsRef.current?.zoomIn()}
      >
        <PlusIcon className="size-3.5 text-current opacity-100" />
      </Button>
    </div>
  );

  if (fullScreenMobile) {
    return (
      <div
        ref={dialogRef}
        className="dark fixed inset-0 z-[9000] flex h-[100dvh] w-screen flex-col overflow-hidden bg-black text-white pt-safe pb-safe pl-safe pr-safe [-webkit-app-region:no-drag]"
        data-mobile-fullscreen-image-viewer
        role="dialog"
        aria-modal="true"
        aria-label="Expanded image preview"
      >
        {/* One dismissal control only. The back arrow doubles as the phone's
            own back gesture, which this viewer already registers, so the extra
            X beside it just asked the same question twice. */}
        <header className="relative z-20 flex shrink-0 items-center justify-between px-2 py-2">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-11 text-white hover:bg-white/15 hover:text-white [:hover,[data-pressed]]:bg-white/15"
            onClick={dismiss}
            aria-label="Back from image preview"
          >
            <ArrowLeftIcon className="size-5 text-current opacity-100" />
          </Button>
          {zoomToolbar}
        </header>

        <div className="relative flex min-h-0 flex-1 items-center justify-center px-2">
          {count > 1 && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="absolute left-2 top-1/2 z-20 size-11 -translate-y-1/2 text-white hover:bg-white/15 hover:text-white [:hover,[data-pressed]]:bg-white/15"
              aria-label="Previous image"
              onClick={() => navigateImage(-1)}
            >
              <ChevronLeftIcon className="size-5 text-current opacity-100" />
            </Button>
          )}
          <SwipeableImageArea
            enabled={count > 1}
            onSwipe={navigateImage}
            slideKey={itemKey}
            enterFrom={enterFrom}
            className="absolute inset-0"
            contentClassName="absolute inset-0"
          >
            {/* Keyed per image, so moving to another image starts it unzoomed. */}
            <ExpandedImageContent
              key={itemKey}
              item={item}
              itemKey={itemKey}
              compactScreen
              onUnavailable={markUnavailable}
              controlsRef={zoomControlsRef}
              onZoomChange={syncZoomReadout}
              wheelZoom
              // Fitted to the area from the picture's shape: a small image
              // scales up and a huge one down, both to the same fit.
              className="h-auto w-[min(100cqw,calc(100cqh*var(--image-aspect)))] object-contain"
              surfaceClassName="absolute inset-0 flex items-center justify-center overflow-hidden px-2 [container-type:size]"
            />
          </SwipeableImageArea>
          {preloads}
          {count > 1 && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="absolute right-2 top-1/2 z-20 size-11 -translate-y-1/2 text-white hover:bg-white/15 hover:text-white [:hover,[data-pressed]]:bg-white/15"
              aria-label="Next image"
              onClick={() => navigateImage(1)}
            >
              <ChevronRightIcon className="size-5 text-current opacity-100" />
            </Button>
          )}
        </div>

        <div className="mx-auto shrink-0">{markupButton}</div>
        <p className="shrink-0 truncate px-4 py-3 text-center text-xs text-white/80">
          {item.name}
          {count > 1 ? ` (${index + 1}/${count})` : ""}
        </p>
      </div>
    );
  }

  return (
    <div
      ref={dialogRef}
      className="dark fixed inset-0 z-[60] flex items-center justify-center bg-black/75 px-4 py-6 [-webkit-app-region:no-drag]"
      role="dialog"
      aria-modal="true"
      aria-label="Expanded image preview"
    >
      <div
        aria-hidden="true"
        data-lightbox-backdrop=""
        className="absolute inset-0 z-0 cursor-zoom-out"
        onClick={dismiss}
      />
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="absolute right-3 top-3 z-20 bg-black/40 text-white hover:bg-black/60 hover:text-white [:hover,[data-pressed]]:bg-black/60 sm:right-5 sm:top-5 wco:top-[calc(var(--workspace-topbar-height,2.5rem)+0.5rem)]"
        onClick={dismiss}
        aria-label="Close image preview"
      >
        <XIcon className="size-5 text-current opacity-100" />
      </Button>
      <div className="pointer-events-none relative isolate z-10 flex max-h-[92vh] max-w-[92vw] flex-col items-center">
        <div
          data-desktop-image-stage
          className="flex max-w-full items-center justify-center gap-2 sm:gap-3"
        >
          {count > 1 && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="pointer-events-auto relative z-20 shrink-0 rounded-full bg-black/45 text-white ring-1 ring-white/12 hover:bg-black/70 hover:text-white [:hover,[data-pressed]]:bg-black/70"
              aria-label="Previous image"
              onClick={() => navigateImage(-1)}
            >
              <ChevronLeftIcon className="size-5 text-current opacity-100" />
            </Button>
          )}
          <SwipeableImageArea
            enabled={count > 1}
            onSwipe={navigateImage}
            slideKey={itemKey}
            enterFrom={enterFrom}
            className="pointer-events-auto flex min-w-0 justify-center"
            contentClassName="flex max-w-full justify-center"
          >
            <ExpandedImageContent
              key={itemKey}
              item={item}
              itemKey={itemKey}
              onUnavailable={markUnavailable}
              controlsRef={zoomControlsRef}
              onZoomChange={syncZoomReadout}
              wheelZoom
              // One fitted size from the picture's shape, so a small copy
              // shows at the same size as the original that replaces it.
              className={cn(
                "block h-auto max-h-[82vh] object-contain",
                count > 1
                  ? "w-[min(calc(92vw-6.5rem),calc(82vh*var(--image-aspect)))]"
                  : "w-[min(92vw,calc(82vh*var(--image-aspect)))]",
              )}
              surfaceClassName="flex items-center justify-center overflow-hidden rounded-lg border border-border/70 bg-background shadow-2xl"
            />
          </SwipeableImageArea>
          {count > 1 && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="pointer-events-auto relative z-20 shrink-0 rounded-full bg-black/45 text-white ring-1 ring-white/12 hover:bg-black/70 hover:text-white [:hover,[data-pressed]]:bg-black/70"
              aria-label="Next image"
              onClick={() => navigateImage(1)}
            >
              <ChevronRightIcon className="size-5 text-current opacity-100" />
            </Button>
          )}
        </div>
        {preloads}
        <div className="mt-2 flex max-w-[92vw] flex-wrap items-center justify-center gap-2">
          {markupButton}
          {zoomToolbar}
          <p className="pointer-events-auto max-w-[70vw] truncate text-center text-xs text-white/80">
            {item.name}
            {count > 1 ? ` (${index + 1}/${count})` : ""}
          </p>
        </div>
      </div>
    </div>
  );
}
