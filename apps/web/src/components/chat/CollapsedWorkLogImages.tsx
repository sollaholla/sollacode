import { useAtomRefresh } from "@effect/atom-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ImageOffIcon } from "lucide-react";
import { EventId, type AssetResource, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { withLoadAttempt } from "@t3tools/client-runtime/state/assets";
import {
  workLogImageLayout,
  type WorkLogImage,
} from "@t3tools/client-runtime/state/work-log-images";
import {
  displayAssetThumbnailUrl,
  markDisplayedImage,
  useAssetUrlState,
  withAssetRevision,
} from "../../assets/assetUrls";
import { assetEnvironment } from "../../state/assets";
import { useReleaseImageOnUnmount } from "../../lib/useReleaseImageOnUnmount";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { ImageThumbnailLoading } from "./ImageThumbnailLoading";

/** Waits before each automatic reload of a tile whose asset link or image failed to load. */
export const WORK_LOG_TILE_RETRY_DELAYS_MS = [1_000, 4_000] as const;

type ImageContext = {
  environmentId: EnvironmentId;
  threadId: ThreadId | null;
  /** Opens the image by its id among the conversation's images; `fallback` shows it alone. */
  onImageOpen: (imageId: string, fallback: ExpandedImagePreview) => void;
};

type TileContext = ImageContext & {
  /** An image that is gone or can't be decoded leaves the row instead of showing a blank tile. */
  onUnavailable: (imageId: string) => void;
};

function useReportUnavailable(
  unavailable: boolean,
  imageId: string,
  onUnavailable: (imageId: string) => void,
) {
  useEffect(() => {
    if (unavailable) onUnavailable(imageId);
  }, [imageId, onUnavailable, unavailable]);
}

/** A read file outside a thread can't be fetched: nothing to show. */
function UnreachableTile({ image, onUnavailable }: TileContext & { image: WorkLogImage }) {
  useReportUnavailable(true, image.id, onUnavailable);
  return null;
}

function ImageTile(props: TileContext & { image: WorkLogImage; gallery?: boolean }) {
  const { image } = props;
  // A read image's stored copy is the picture the agent saw, and needs no file
  // lookup on the host; the file is the fallback once the copy has expired.
  const [storedCopyFailed, setStoredCopyFailed] = useState(false);
  if (image.kind === "stored") return <StoredImageTile {...props} image={image} />;
  const storedCopyId =
    image.kind === "file" && image.attachmentId && !storedCopyFailed ? image.attachmentId : null;
  if (storedCopyId !== null) {
    return (
      <ResolvedImageTile
        key="stored-copy"
        {...props}
        resource={{ _tag: "attachment", attachmentId: storedCopyId }}
        onPrimaryFailed={props.threadId !== null ? () => setStoredCopyFailed(true) : undefined}
      />
    );
  }
  if (image.kind === "file" && !props.threadId) return <UnreachableTile {...props} />;
  const resource: AssetResource =
    image.kind === "attachment"
      ? { _tag: "attachment", attachmentId: image.attachmentId }
      : {
          _tag: "workspace-file",
          threadId: props.threadId!,
          path: image.path,
          sourceActivityId: EventId.make(image.sourceActivityId),
        };
  return <ResolvedImageTile key="resource" {...props} resource={resource} />;
}

/**
 * Only a file the host reports as gone is dropped from the row. Any other
 * failure (a slow or dropped link to another computer, a stalled RPC, or an
 * expired link) is retried with a fresh link, then left as a visible tile that
 * retries when clicked, so a network hiccup never leaves a blank box or makes
 * a real image silently disappear.
 */
function ResolvedImageTile({
  image,
  gallery = false,
  resource,
  onPrimaryFailed,
  ...ctx
}: TileContext & {
  image: WorkLogImage;
  gallery?: boolean;
  resource: AssetResource;
  /** Set while showing a read image's stored copy: a failure moves on to the file. */
  onPrimaryFailed?: (() => void) | undefined;
}) {
  const asset = useAssetUrlState(ctx.environmentId, resource);
  const refreshAssetUrl = useAtomRefresh(
    assetEnvironment.createUrl({
      environmentId: ctx.environmentId,
      input: { resource },
    }),
  );
  const [attempt, setAttempt] = useState(0);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [inlineFailed, setInlineFailed] = useState(false);

  const gone = asset._tag === "Failure" && asset.notFound === true;
  const assetTransientFailure = asset._tag === "Failure" && !gone;
  const originalUrl =
    asset._tag === "Success" ? withAssetRevision(asset.url, image.revision) : null;
  // A small copy: the whole image is fetched only when it is opened.
  const thumbnailUrl =
    originalUrl === null ? null : withLoadAttempt(displayAssetThumbnailUrl(originalUrl), attempt);
  const retriesExhausted = attempt >= WORK_LOG_TILE_RETRY_DELAYS_MS.length;
  const imageFailed = thumbnailUrl !== null && failedSrc === thumbnailUrl;
  const imageExhausted = imageFailed && retriesExhausted;
  const assetExhausted = assetTransientFailure && retriesExhausted;
  const primaryExhausted = gone || imageExhausted || assetExhausted;

  useEffect(() => {
    if (onPrimaryFailed && primaryExhausted) {
      onPrimaryFailed();
    }
  }, [onPrimaryFailed, primaryExhausted]);

  // A failed asset link or image fetch is retried after a pause with a freshly
  // issued link: that recovers a stalled connection or an expired link, and
  // turns a file deleted since into a not-found answer that drops the tile.
  const shouldAutoRetry = !gone && (assetTransientFailure || imageFailed) && !retriesExhausted;
  useEffect(() => {
    if (!shouldAutoRetry) return;
    const delay = WORK_LOG_TILE_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      refreshAssetUrl();
      setAttempt((current) => current + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, [attempt, refreshAssetUrl, shouldAutoRetry]);

  const inlineSrc =
    image.kind === "file" && onPrimaryFailed === undefined && !inlineFailed
      ? (image.inlineSrc ?? null)
      : null;
  const unavailable =
    onPrimaryFailed === undefined &&
    ((gone && inlineSrc === null) ||
      (primaryExhausted && image.kind === "file" && image.inlineSrc !== undefined && inlineFailed));
  useReportUnavailable(unavailable, image.id, ctx.onUnavailable);

  const retry = useCallback(() => {
    setFailedSrc(null);
    refreshAssetUrl();
    setAttempt((current) => current + 1);
  }, [refreshAssetUrl]);

  if (unavailable) return null;

  const useInlineFallback = primaryExhausted && onPrimaryFailed === undefined && inlineSrc !== null;
  if (!useInlineFallback && onPrimaryFailed === undefined && (assetExhausted || imageExhausted)) {
    return <RetryImageTileFrame image={image} gallery={gallery} onRetry={retry} />;
  }

  const src = useInlineFallback
    ? inlineSrc
    : thumbnailUrl !== null && failedSrc !== thumbnailUrl
      ? thumbnailUrl
      : null;
  const openSrc = useInlineFallback ? inlineSrc : originalUrl;
  const loaded = src !== null && loadedSrc === src;

  return (
    <ImageTileFrame
      image={image}
      gallery={gallery}
      src={src}
      openSrc={openSrc}
      loaded={loaded}
      onLoaded={(loadedUrl) => {
        setLoadedSrc(loadedUrl);
        markDisplayedImage(loadedUrl);
      }}
      onFailed={(failed) => {
        if (useInlineFallback) {
          setInlineFailed(true);
        } else {
          setFailedSrc(failed);
        }
      }}
      onImageOpen={ctx.onImageOpen}
    />
  );
}

/** The tool result is the only copy, so there is nothing to fetch or fall back to. */
function StoredImageTile({
  image,
  gallery = false,
  ...ctx
}: TileContext & { image: Extract<WorkLogImage, { kind: "stored" }>; gallery?: boolean }) {
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useReportUnavailable(failed, image.id, ctx.onUnavailable);
  if (failed) return null;
  return (
    <ImageTileFrame
      image={image}
      gallery={gallery}
      src={image.src}
      openSrc={image.src}
      loaded={loadedSrc === image.src}
      onLoaded={(loadedUrl) => {
        setLoadedSrc(loadedUrl);
        markDisplayedImage(loadedUrl);
      }}
      onFailed={() => setFailed(true)}
      onImageOpen={ctx.onImageOpen}
    />
  );
}

function RetryImageTileFrame({
  image,
  gallery,
  onRetry,
}: {
  image: WorkLogImage;
  gallery: boolean;
  onRetry: () => void;
}) {
  const pathOrName = image.kind === "file" ? image.path : image.name;
  return (
    <button
      type="button"
      title={`${pathOrName}\nCouldn’t load this image. Click to try again.`}
      aria-label={`Retry loading ${image.name}`}
      onClick={onRetry}
      className={`min-w-0 overflow-hidden rounded-md border border-dashed border-[var(--line)] bg-surface-tile text-muted-foreground hover:border-ring/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${gallery ? "w-full text-left" : "size-11 shrink-0"}`}
    >
      <span className={`flex items-center justify-center ${gallery ? "h-28 w-full" : "size-full"}`}>
        <ImageOffIcon className="size-4 opacity-60" aria-hidden />
      </span>
      {gallery ? (
        <span className="block truncate border-t border-[var(--line)] px-2 py-1.5 text-xs">
          {image.name}
        </span>
      ) : null}
    </button>
  );
}

function ImageTileFrame({
  image,
  gallery,
  src,
  openSrc,
  loaded,
  onLoaded,
  onFailed,
  onImageOpen,
}: {
  image: WorkLogImage;
  gallery: boolean;
  /** What the tile draws: a thumbnail, or the stored copy. */
  src: string | null;
  /** What opening it shows on its own: the whole image. */
  openSrc: string | null;
  loaded: boolean;
  onLoaded: (src: string) => void;
  onFailed: (src: string) => void;
  onImageOpen: ImageContext["onImageOpen"];
}) {
  const imgRef = useRef<HTMLImageElement>(null);
  useReleaseImageOnUnmount(imgRef, src);
  return (
    <button
      type="button"
      className={`min-w-0 overflow-hidden rounded-md border border-[var(--line)] bg-surface-tile text-muted-foreground hover:border-ring/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default ${gallery ? "w-full text-left" : "size-11 shrink-0"}`}
      title={image.kind === "file" ? image.path : image.name}
      aria-label={`Open image: ${image.name}`}
      disabled={!loaded}
      aria-busy={!loaded}
      onClick={() => {
        if (!loaded) return;
        const opened = openSrc ?? src;
        if (opened)
          onImageOpen(image.id, { images: [{ src: opened, name: image.name }], index: 0 });
      }}
    >
      <span
        className={`relative flex items-center justify-center ${gallery ? "h-28 w-full" : "size-full"}`}
      >
        {loaded ? null : <ImageThumbnailLoading />}
        {src ? (
          <img
            ref={imgRef}
            key={src}
            src={src}
            alt={image.name}
            draggable={loaded}
            data-composer-image-source={openSrc ?? undefined}
            decoding="async"
            className={
              loaded
                ? "relative block size-full object-contain"
                : "relative block size-full object-contain opacity-0"
            }
            onLoad={() => onLoaded(src)}
            onError={() => onFailed(src)}
          />
        ) : null}
      </span>
      {gallery ? (
        <span className="block truncate border-t border-[var(--line)] px-2 py-1.5 text-xs">
          {image.name}
        </span>
      ) : null}
    </button>
  );
}

function ImageGallery({ images, ...ctx }: TileContext & { images: readonly WorkLogImage[] }) {
  const [limit, setLimit] = useState(24);
  const scroller = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const hasMore = limit < images.length;
  useEffect(() => {
    if (!hasMore || !more.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) setLimit((value) => value + 24);
      },
      { root: scroller.current, rootMargin: "120px" },
    );
    observer.observe(more.current);
    return () => observer.disconnect();
  }, [hasMore, limit]);
  return (
    <div
      ref={scroller}
      className="min-h-0 overflow-y-auto overscroll-contain px-5 pb-5"
      style={{ scrollbarGutter: "stable" }}
    >
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {images.slice(0, limit).map((image) => (
          <ImageTile key={image.id} image={image} gallery {...ctx} />
        ))}
      </div>
      {hasMore ? (
        <button
          ref={more}
          type="button"
          className="mt-4 w-full rounded-md border border-border py-2 text-sm text-muted-foreground hover:bg-surface-hover"
          onClick={() => setLimit((value) => value + 24)}
        >
          Load more images
        </button>
      ) : null}
    </div>
  );
}

/**
 * Fixed geometry keeps image loads from changing the timeline's height. An
 * image that turns out to be gone or undecodable drops out of the row, and a
 * row left with none goes with it.
 */
export const CollapsedWorkLogImages = memo(function CollapsedWorkLogImages({
  images: allImages,
  onImageUnavailable,
  ...imageContext
}: ImageContext & {
  images: readonly WorkLogImage[];
  onImageUnavailable?: ((imageId: string) => void) | undefined;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(126);
  const [open, setOpen] = useState(false);
  // Images found to be gone or undecodable, which this row stops showing.
  const [unavailable, setUnavailable] = useState<ReadonlySet<string>>(() => new Set());
  const onUnavailable = useCallback(
    (imageId: string) => {
      setUnavailable((previous) =>
        previous.has(imageId) ? previous : new Set(previous).add(imageId),
      );
      onImageUnavailable?.(imageId);
    },
    [onImageUnavailable],
  );
  const ctx: TileContext = { ...imageContext, onUnavailable };
  const images = useMemo(
    () => allImages.filter((image) => !unavailable.has(image.id)),
    [allImages, unavailable],
  );
  const hasImages = images.length > 0;
  const { visible, remaining } = workLogImageLayout(images.length, width);
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const measure = () => setWidth(element.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasImages]);
  if (images.length === 0) return null;
  return (
    <div
      ref={container}
      data-work-log-images
      className="min-w-0 w-full"
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div
        className="flex h-[52px] items-center gap-1.5 overflow-hidden"
        aria-label={`${images.length} ${images.length === 1 ? "image" : "images"} viewed`}
      >
        {images.slice(0, visible).map((image) => (
          <ImageTile key={image.id} image={image} {...ctx} />
        ))}
        {remaining > 0 ? (
          <button
            type="button"
            className="h-11 w-[76px] min-w-0 shrink rounded-md border border-[var(--line)] bg-surface-tile px-1 text-caption font-medium tabular-nums text-muted-foreground hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            aria-label={`View all ${images.length} images`}
            onClick={() => setOpen(true)}
          >
            +{remaining} more
          </button>
        ) : null}
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className="flex max-h-[min(80dvh,640px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
          bottomStickOnMobile={false}
        >
          <DialogHeader className="shrink-0 p-5 pr-12">
            <DialogTitle>Images viewed</DialogTitle>
            <DialogDescription>
              {images.length} images from this work log. Select an image to open it.
            </DialogDescription>
          </DialogHeader>
          {open ? (
            <ImageGallery
              images={images}
              {...ctx}
              onImageOpen={(imageId, fallback) => {
                setOpen(false);
                ctx.onImageOpen(imageId, fallback);
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
});
