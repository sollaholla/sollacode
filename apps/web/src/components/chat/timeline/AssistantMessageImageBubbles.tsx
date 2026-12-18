import { withLoadAttempt } from "@t3tools/client-runtime/state/assets";
import { messageImageId } from "@t3tools/client-runtime/state/thread-images";
import type { EnvironmentId } from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import { ImageOffIcon } from "lucide-react";
import { use, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { displayAssetThumbnailUrl, useAssetUrlState } from "../../../assets/assetUrls";
import { cn } from "~/lib/utils";
import { useReleaseImageOnUnmount } from "~/lib/useReleaseImageOnUnmount";
import { assetEnvironment } from "../../../state/assets";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "../ExpandedImagePreview";
import { ImageThumbnailLoading } from "../ImageThumbnailLoading";
import { rememberDrawnImage, type TimelineMessage } from "./timelineContexts";
import {
  USER_MESSAGE_IMAGE_RETRY_DELAYS_MS,
  USER_MESSAGE_IMAGE_STALL_MS,
} from "./TimelineUserMessageParts";

type TimelineImageAttachment = Extract<
  NonNullable<TimelineMessage["attachments"]>[number],
  { readonly type: "image" }
>;

function ResolvedAssistantBubbleImage(props: {
  readonly attachmentId: string;
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly isSingle: boolean;
  readonly onClick: (resolvedUrl: string | undefined) => void;
  readonly onRefreshLink: () => void;
}) {
  const asset = useAssetUrlState(props.environmentId, {
    _tag: "attachment",
    attachmentId: props.attachmentId,
  });
  const resolvedUrl = asset._tag === "Success" ? asset.url : undefined;
  return (
    <AssistantBubbleImage
      name={props.name}
      previewUrl={resolvedUrl}
      isSingle={props.isSingle}
      onClick={() => props.onClick(resolvedUrl)}
      onRefreshLink={props.onRefreshLink}
    />
  );
}

/**
 * Renders assistant-displayed images inline as iOS Messages-style media bubbles:
 * a single image hugs its natural aspect ratio within responsive chat bounds
 * without letterboxing; multiple images lay out in a compact 2-column grid.
 */
export function AssistantMessageImageBubbles(props: {
  readonly images: ReadonlyArray<TimelineImageAttachment>;
  readonly environmentId?: EnvironmentId;
  readonly unavailableImageIds?: ReadonlySet<string>;
  readonly onOpenImage: (imageId: string, preview: ExpandedImagePreview) => void;
}) {
  const registry = use(RegistryContext);
  const { environmentId } = props;

  const visibleImages = props.images.filter(
    (image) =>
      !image.previewUnavailable && !props.unavailableImageIds?.has(messageImageId(image.id)),
  );
  if (visibleImages.length === 0) return null;

  const isSingle = visibleImages.length === 1;

  return (
    <div
      data-slot="assistant-image-bubbles"
      className={cn(
        isSingle
          ? "flex max-w-[min(320px,82vw)] flex-col items-start"
          : "grid max-w-[min(360px,86vw)] grid-cols-2 gap-1.5",
      )}
    >
      {visibleImages.map((image) => {
        const galleryId = messageImageId(image.id);
        const refreshLink =
          environmentId === undefined
            ? undefined
            : () =>
                registry.refresh(
                  assetEnvironment.createUrl({
                    environmentId,
                    input: { resource: { _tag: "attachment", attachmentId: image.id } },
                  }),
                );

        const openImage = (resolvedUrl?: string) => {
          const fallbackPreview =
            buildExpandedImagePreview(visibleImages, image.id) ??
            (resolvedUrl
              ? { images: [{ name: image.name, src: resolvedUrl }], index: 0 }
              : environmentId !== undefined
                ? {
                    images: [
                      {
                        name: image.name,
                        asset: {
                          environmentId,
                          resource: { _tag: "attachment" as const, attachmentId: image.id },
                          revision: image.id,
                        },
                      },
                    ],
                    index: 0,
                  }
                : null);
          if (fallbackPreview) props.onOpenImage(galleryId, fallbackPreview);
        };

        return (
          <div
            key={image.id}
            data-slot="assistant-image-bubble"
            className={cn(
              "relative overflow-hidden bg-muted/40 shadow-2xs ring-1 ring-border/50 dark:bg-muted/25 dark:ring-white/12",
              isSingle
                ? "inline-block max-w-full rounded-[18px]"
                : "aspect-[4/3] w-full rounded-[14px]",
            )}
          >
            {image.previewUrl === undefined && environmentId !== undefined && refreshLink ? (
              <ResolvedAssistantBubbleImage
                attachmentId={image.id}
                environmentId={environmentId}
                name={image.name}
                isSingle={isSingle}
                onClick={openImage}
                onRefreshLink={refreshLink}
              />
            ) : (
              <AssistantBubbleImage
                name={image.name}
                previewUrl={image.previewUrl}
                isSingle={isSingle}
                onClick={() => openImage(image.previewUrl)}
                onRefreshLink={refreshLink}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

function AssistantBubbleImage(props: {
  readonly name: string;
  readonly previewUrl: string | undefined;
  readonly isSingle: boolean;
  readonly onClick: () => void;
  readonly onRefreshLink: (() => void) | undefined;
}) {
  const { previewUrl, isSingle } = props;
  const onRefreshLinkRef = useRef(props.onRefreshLink);
  useLayoutEffect(() => {
    onRefreshLinkRef.current = props.onRefreshLink;
  }, [props.onRefreshLink]);

  const [attempt, setAttempt] = useState(0);
  const [showFullImage, setShowFullImage] = useState(false);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);

  const thumbnail = previewUrl ? displayAssetThumbnailUrl(previewUrl, "bubble") : undefined;
  const loadingThumbnail = thumbnail !== undefined && thumbnail !== previewUrl && !showFullImage;
  const baseSrc = loadingThumbnail ? thumbnail : previewUrl;
  const src = baseSrc === undefined ? null : withLoadAttempt(baseSrc, attempt);
  const loadKey = src ?? `awaiting-link:${attempt}`;
  const loaded = src !== null && loadedSrc === src;
  const failed = failedKey === loadKey;
  const retriesExhausted = attempt >= USER_MESSAGE_IMAGE_RETRY_DELAYS_MS.length;
  const imgRef = useRef<HTMLImageElement>(null);
  useReleaseImageOnUnmount(imgRef, failed && retriesExhausted ? null : src);

  const handleError = useCallback(() => {
    if (loadingThumbnail) setShowFullImage(true);
    else setFailedKey(loadKey);
  }, [loadKey, loadingThumbnail]);

  useEffect(() => {
    if (loaded || failed) return;
    const timer = globalThis.setTimeout(
      () => setFailedKey(loadKey),
      src === null
        ? USER_MESSAGE_IMAGE_STALL_MS.link
        : loadingThumbnail
          ? USER_MESSAGE_IMAGE_STALL_MS.thumbnail
          : USER_MESSAGE_IMAGE_STALL_MS.full,
    );
    return () => globalThis.clearTimeout(timer);
  }, [failed, loadKey, loaded, loadingThumbnail, src]);

  const startNextAttempt = useCallback(() => {
    onRefreshLinkRef.current?.();
    setShowFullImage(false);
    setFailedKey(null);
    setAttempt((previous) => previous + 1);
  }, []);

  useEffect(() => {
    if (!failed || retriesExhausted) return;
    const delay = USER_MESSAGE_IMAGE_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return;
    const timer = globalThis.setTimeout(startNextAttempt, delay);
    return () => globalThis.clearTimeout(timer);
  }, [attempt, failed, retriesExhausted, startNextAttempt]);

  if (failed && retriesExhausted) {
    return (
      <button
        type="button"
        className={cn(
          "flex items-center justify-center gap-1.5 px-3 py-2 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70",
          isSingle ? "h-36 w-56" : "size-full",
        )}
        aria-label={`Retry loading ${props.name}`}
        onClick={startNextAttempt}
      >
        <ImageOffIcon className="size-4 shrink-0" aria-hidden />
        <span>Retry image</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      className={cn(
        "relative block cursor-zoom-in text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70",
        isSingle ? (loaded ? "max-w-full" : "h-44 w-60 max-w-full") : "size-full",
      )}
      aria-label={`Open image: ${props.name}`}
      aria-busy={!loaded}
      disabled={!loaded}
      onClick={props.onClick}
    >
      {loaded ? null : <ImageThumbnailLoading />}
      {src !== null ? (
        <img
          ref={imgRef}
          key={src}
          src={src}
          alt={props.name}
          draggable={loaded}
          decoding="async"
          data-assistant-image-source={previewUrl}
          className={cn(
            isSingle
              ? "block h-auto max-h-[360px] w-auto max-w-full object-contain"
              : "block size-full object-cover",
            !loaded && "opacity-0",
          )}
          onLoad={(event) => {
            rememberDrawnImage(event);
            setLoadedSrc(src);
          }}
          onError={handleError}
        />
      ) : (
        <span className="sr-only">Loading {props.name}</span>
      )}
    </button>
  );
}
