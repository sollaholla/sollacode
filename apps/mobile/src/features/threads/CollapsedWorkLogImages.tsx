import { useAtomRefresh } from "@effect/atom-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, FlatList, Image, Modal, Pressable, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { EventId, type AssetResource, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { assetThumbnailUrl } from "@t3tools/client-runtime/state/assets";
import type { ThreadImage } from "@t3tools/client-runtime/state/thread-images";
import {
  workLogImageLayout,
  WORK_LOG_IMAGE_ROW_HEIGHT,
  type WorkLogImage,
} from "@t3tools/client-runtime/state/work-log-images";
import { assetEnvironment, useAssetUrlState } from "../../state/assets";
import { AppText as Text } from "../../components/AppText";
import { ThreadImageViewer } from "./ThreadImageViewer";
import {
  pressedThreadImage,
  type ThreadImageGallery,
  type ThreadImageGalleryOpener,
} from "./threadImageGallery";

const WORK_LOG_TILE_RETRY_DELAYS_MS = [1_000, 4_000] as const;

function withLoadAttempt(url: string, attempt: number): string {
  if (attempt === 0 || /^(?:blob|data|file):/iu.test(url)) return url;
  const hashAt = url.indexOf("#");
  const base = hashAt < 0 ? url : url.slice(0, hashAt);
  const hash = hashAt < 0 ? "" : url.slice(hashAt);
  return `${base}${base.includes("?") ? "&" : "?"}solla_attempt=${attempt}${hash}`;
}

type ImageContext = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly imageGallery: ThreadImageGalleryOpener;
};

type TileContext = Omit<ImageContext, "imageGallery"> & {
  /** Opens the tapped image, shown with the URL its thumbnail loaded. */
  readonly onOpen: (pressed: ThreadImage) => void;
  /** An image that is gone or can't be decoded leaves the feed instead of showing a blank tile. */
  readonly onUnavailable: (imageId: string) => void;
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

function ImageTile(props: TileContext & { image: WorkLogImage; gallery?: boolean }) {
  const { image } = props;
  // A read image's stored copy is the picture the agent saw, and needs no file
  // lookup on the host; the file is the fallback once the copy has expired.
  const [storedCopyFailed, setStoredCopyFailed] = useState(false);
  if (image.kind === "stored") return <StoredImageTile {...props} image={image} />;
  if (image.kind === "file" && image.attachmentId && !storedCopyFailed) {
    return (
      <AssetImageTile
        key="stored-copy"
        {...props}
        image={image}
        storedCopyId={image.attachmentId}
        onStoredCopyFailed={() => setStoredCopyFailed(true)}
      />
    );
  }
  return <AssetImageTile key="resource" {...props} image={image} />;
}

function AssetImageTile({
  image,
  gallery = false,
  storedCopyId,
  onStoredCopyFailed,
  ...ctx
}: TileContext & {
  image: Exclude<WorkLogImage, { kind: "stored" }>;
  gallery?: boolean;
  /** Set while showing a read image's stored copy: a failure moves on to the file. */
  storedCopyId?: string;
  onStoredCopyFailed?: () => void;
}) {
  const resource = useMemo<AssetResource>(
    () =>
      storedCopyId !== undefined
        ? { _tag: "attachment", attachmentId: storedCopyId }
        : image.kind === "attachment"
          ? { _tag: "attachment", attachmentId: image.attachmentId }
          : {
              _tag: "workspace-file",
              threadId: ctx.threadId,
              path: image.path,
              sourceActivityId: EventId.make(image.sourceActivityId),
            },
    [ctx.threadId, image, storedCopyId],
  );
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
  const originalUrl = asset._tag === "Success" ? asset.url : null;
  // A small copy: the whole image is fetched only when it is opened.
  const thumbnailUrl =
    originalUrl === null ? null : withLoadAttempt(assetThumbnailUrl(originalUrl), attempt);
  const retriesExhausted = attempt >= WORK_LOG_TILE_RETRY_DELAYS_MS.length;
  const imageFailed = thumbnailUrl !== null && failedSrc === thumbnailUrl;
  const imageExhausted = imageFailed && retriesExhausted;
  const assetExhausted = assetTransientFailure && retriesExhausted;
  const primaryExhausted = gone || imageExhausted || assetExhausted;

  useEffect(() => {
    if (onStoredCopyFailed && primaryExhausted) {
      onStoredCopyFailed();
    }
  }, [onStoredCopyFailed, primaryExhausted]);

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
    image.kind === "file" && onStoredCopyFailed === undefined && !inlineFailed
      ? (image.inlineSrc ?? null)
      : null;
  const unavailable =
    onStoredCopyFailed === undefined &&
    ((gone && inlineSrc === null) ||
      (primaryExhausted && image.kind === "file" && image.inlineSrc !== undefined && inlineFailed));
  useReportUnavailable(unavailable, image.id, ctx.onUnavailable);

  const retry = useCallback(() => {
    setFailedSrc(null);
    refreshAssetUrl();
    setAttempt((current) => current + 1);
  }, [refreshAssetUrl]);

  if (unavailable) return null;

  const useInlineFallback =
    primaryExhausted && onStoredCopyFailed === undefined && inlineSrc !== null;
  if (
    !useInlineFallback &&
    onStoredCopyFailed === undefined &&
    (assetExhausted || imageExhausted)
  ) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Retry loading ${image.name}`}
        onPress={retry}
        className="overflow-hidden rounded-md border border-dashed border-neutral-300 bg-neutral-100 dark:border-white/15 dark:bg-white/5"
        style={gallery ? { width: "31%", margin: 4 } : { width: 44, height: 44 }}
      >
        <View
          style={{ height: gallery ? 112 : 42, alignItems: "center", justifyContent: "center" }}
        >
          <Text className="text-xs text-foreground-muted">↻</Text>
        </View>
        {gallery ? (
          <Text numberOfLines={1} className="px-2 py-1.5 text-xs text-foreground-muted">
            {image.name}
          </Text>
        ) : null}
      </Pressable>
    );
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
      loaded={loaded}
      onLoaded={setLoadedSrc}
      onFailed={(failed) => {
        if (useInlineFallback) {
          setInlineFailed(true);
        } else {
          setFailedSrc(failed);
        }
      }}
      onPressImage={() => {
        if (loaded && openSrc) ctx.onOpen(pressedThreadImage(image.id, image.name, openSrc));
      }}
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
  const loaded = loadedSrc === image.src;
  return (
    <ImageTileFrame
      image={image}
      gallery={gallery}
      src={image.src}
      loaded={loaded}
      onLoaded={setLoadedSrc}
      onFailed={() => setFailed(true)}
      onPressImage={() => {
        if (loaded) ctx.onOpen(pressedThreadImage(image.id, image.name, image.src));
      }}
    />
  );
}

function ImageTileFrame({
  image,
  gallery,
  src,
  loaded,
  onLoaded,
  onFailed,
  onPressImage,
}: {
  image: WorkLogImage;
  gallery: boolean;
  /** What the tile draws: a thumbnail, or the stored copy. */
  src: string | null;
  loaded: boolean;
  onLoaded: (src: string) => void;
  onFailed: (src: string) => void;
  onPressImage: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open image: ${image.name}`}
      accessibilityState={{ busy: !loaded, disabled: !loaded }}
      disabled={!loaded}
      onPress={onPressImage}
      className="overflow-hidden rounded-md border border-neutral-200 bg-neutral-100 dark:border-white/10 dark:bg-white/5"
      style={gallery ? { width: "31%", margin: 4 } : { width: 44, height: 44 }}
    >
      <View style={{ height: gallery ? 112 : 42, alignItems: "center", justifyContent: "center" }}>
        {!loaded ? (
          <View
            style={{
              position: "absolute",
              inset: 0,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <ActivityIndicator size="small" />
          </View>
        ) : null}
        {src ? (
          <Image
            key={src}
            source={{ uri: src }}
            resizeMode="contain"
            style={{ width: "100%", height: "100%", opacity: loaded ? 1 : 0 }}
            onLoad={() => onLoaded(src)}
            onError={() => onFailed(src)}
          />
        ) : null}
      </View>
      {gallery ? (
        <Text numberOfLines={1} className="px-2 py-1.5 text-xs text-foreground-muted">
          {image.name}
        </Text>
      ) : null}
    </Pressable>
  );
}

export function CollapsedWorkLogImages({
  images,
  imageGallery,
  ...ctx
}: ImageContext & { images: readonly WorkLogImage[] }) {
  const [width, setWidth] = useState(126);
  const [open, setOpen] = useState(false);
  // The sheet is its own modal, so an image opened from it is viewed inside it.
  const [sheetGallery, setSheetGallery] = useState<ThreadImageGallery | null>(null);
  const { visible, remaining } = workLogImageLayout(images.length, width);
  if (images.length === 0) return null;
  return (
    <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      <View
        style={{
          height: WORK_LOG_IMAGE_ROW_HEIGHT,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          overflow: "hidden",
        }}
      >
        {images.slice(0, visible).map((image) => (
          <ImageTile
            key={image.id}
            image={image}
            {...ctx}
            onOpen={(pressed) => imageGallery.open(imageGallery.galleryFor(pressed))}
            onUnavailable={imageGallery.markUnavailable}
          />
        ))}
        {remaining > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`View all ${images.length} images`}
            onPress={() => setOpen(true)}
            className="items-center justify-center rounded-md border border-neutral-200 bg-neutral-100 dark:border-white/10 dark:bg-white/5"
            style={{ width: 76, height: 44, flexShrink: 1 }}
          >
            <Text className="text-xs text-foreground-muted">+{remaining} more</Text>
          </Pressable>
        ) : null}
      </View>
      <Modal
        visible={open}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setOpen(false)}
      >
        <SafeAreaView className="flex-1 bg-background">
          <View className="flex-row items-center justify-between px-5 pb-3 pt-4">
            <View>
              <Text className="font-t3-semibold text-lg text-foreground">Images viewed</Text>
              <Text className="text-xs text-foreground-muted">
                {images.length} images from this work log
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              onPress={() => setOpen(false)}
              className="min-h-11 justify-center px-3"
            >
              <Text className="text-sm text-foreground">Done</Text>
            </Pressable>
          </View>
          {open ? (
            <FlatList
              data={images}
              keyExtractor={(image) => image.id}
              numColumns={3}
              initialNumToRender={12}
              windowSize={5}
              contentContainerStyle={{ padding: 12 }}
              renderItem={({ item }) => (
                <ImageTile
                  image={item}
                  gallery
                  {...ctx}
                  onOpen={(pressed) => setSheetGallery(imageGallery.galleryFor(pressed))}
                  onUnavailable={imageGallery.markUnavailable}
                />
              )}
            />
          ) : null}
          <ThreadImageViewer
            environmentId={ctx.environmentId}
            threadId={ctx.threadId}
            gallery={sheetGallery}
            onClose={() => setSheetGallery(null)}
            onUnavailable={imageGallery.markUnavailable}
          />
        </SafeAreaView>
      </Modal>
    </View>
  );
}
