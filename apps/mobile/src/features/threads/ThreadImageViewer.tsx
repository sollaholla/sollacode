import { IconSparkles } from "@tabler/icons-react-native";
import { assetThumbnailUrl } from "@t3tools/client-runtime/state/assets";
import {
  annotatedImageName,
  appendImageFeedback,
} from "@t3tools/client-runtime/state/image-markup";
import type { ThreadImage } from "@t3tools/client-runtime/state/thread-images";
import {
  type AssetResource,
  type EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ThreadId,
} from "@t3tools/contracts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Image, type ImageURISource, Pressable, View } from "react-native";
import ImageViewing from "react-native-image-viewing";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { estimateBase64ByteSize } from "../../lib/base64";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { useAssetUrlState } from "../../state/assets";
import {
  appendComposerDraftAttachments,
  getComposerDraftSnapshot,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import { NativeChatImageMarkup } from "./NativeChatImageMarkup";
import type { ThreadImageGallery } from "./threadImageGallery";

/** A transparent pixel for an image that can't load, so the viewer stops spinning on it. */
const BLANK_IMAGE: ImageURISource = {
  uri: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
};
/** No uri yet: the viewer spins until the image's URL arrives. */
const PENDING_IMAGE: ImageURISource = {};
/** How many images either side of the shown one to fetch ahead, so a swipe lands on a loaded one. */
const FETCH_AHEAD = 1;

/**
 * What the viewer loads for an image: a screen-sized copy, which the host makes
 * from the original. A large render took many seconds over a phone's data
 * link; the original comes only when someone asks for it.
 */
export function viewerImageUri(uri: string, originalWanted: boolean): string {
  return originalWanted ? uri : assetThumbnailUrl(uri, "screen");
}

/** Where an asset image loads from, or null once it is known not to load. */
type Settled = ReadonlyMap<string, string | null>;

/** Reports where an asset image loads from, or null when it can't be loaded. */
function AssetImageProbe(props: {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
  readonly onSettled: (id: string, url: string | null) => void;
}) {
  const state = useAssetUrlState(props.environmentId, props.resource);
  const { id, onSettled } = props;
  const url = state._tag === "Success" ? state.url : null;
  const failed = state._tag === "Failure";
  useEffect(() => {
    if (failed) {
      onSettled(id, null);
      return;
    }
    if (url === null) return;
    let current = true;
    // Reading the size proves the file is still there and decodes, and warms
    // the image cache with the copy the viewer shows before the swipe arrives.
    Image.getSize(viewerImageUri(url, false)).then(
      () => {
        if (current) onSettled(id, url);
      },
      () => {
        if (current) onSettled(id, null);
      },
    );
    return () => {
      current = false;
    };
  }, [failed, id, onSettled, url]);
  return null;
}

/** The uri a gallery image shows, or null while it is still being fetched. */
function imageUri(image: ThreadImage, settled: Settled): string | null | "unavailable" {
  if (image.source.kind === "src") return image.source.src;
  const url = settled.get(image.id);
  if (url === undefined) return null;
  return url ?? image.source.fallbackSrc ?? "unavailable";
}

type ViewerProps = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Told about an image found to be gone or undecodable, so the feed stops showing it. */
  readonly onUnavailable?: ((imageId: string) => void) | undefined;
  readonly onClose: () => void;
};

function OpenThreadImageViewer(props: ViewerProps & { readonly gallery: ThreadImageGallery }) {
  const { index } = props.gallery;
  const insets = useSafeAreaInsets();
  const [shown, setShown] = useState(index);
  const [initialIndex, setInitialIndex] = useState(index);
  const [editing, setEditing] = useState<{ uri: string; name: string } | null>(null);
  const [settled, setSettled] = useState<Settled>(() => new Map());
  // Images whose first source failed and are now tried from their fallback
  // resource: a read image's file, behind the copy the host kept.
  const [onFallback, setOnFallback] = useState<ReadonlySet<string>>(() => new Set());
  const onFallbackRef = useRef(onFallback);
  // Images ahead found unable to load leave the pager before the swipe gets
  // there. One already passed keeps its place: removing it would shift the
  // page on screen, so it says it is gone instead.
  const [dropped, setDropped] = useState<ReadonlySet<string>>(() => new Set());
  const images = useMemo(
    () => props.gallery.images.filter((image) => !dropped.has(image.id)),
    [dropped, props.gallery.images],
  );
  const latest = useRef({ images, shown });
  useLayoutEffect(() => {
    latest.current = { images, shown };
  }, [images, shown]);
  // Images whose original someone asked for, shown in place of their copy.
  const [originals, setOriginals] = useState<ReadonlySet<string>>(() => new Set());
  // Originals still downloading: the copy stays on screen until one arrives.
  const [loadingOriginals, setLoadingOriginals] = useState<ReadonlySet<string>>(() => new Set());
  const showOriginal = useCallback((id: string, uri: string) => {
    setLoadingOriginals((previous) => new Set(previous).add(id));
    const settle = (loaded: boolean) => {
      setLoadingOriginals((previous) => {
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
      if (loaded) setOriginals((previous) => new Set(previous).add(id));
    };
    Image.prefetch(uri).then(settle, () => settle(false));
  }, []);
  // One source object per uri, so an image whose uri hasn't changed isn't
  // measured and drawn again whenever another one arrives.
  const sourceCache = useRef(new Map<string, ImageURISource>());

  const { onUnavailable } = props;
  const onSettled = useCallback(
    (id: string, url: string | null) => {
      if (url === null && !onFallbackRef.current.has(id)) {
        const image = latest.current.images.find((candidate) => candidate.id === id);
        if (image?.source.kind === "asset" && image.source.fallbackResource) {
          onFallbackRef.current = new Set(onFallbackRef.current).add(id);
          setOnFallback(onFallbackRef.current);
          return;
        }
      }
      setSettled((previous) =>
        previous.has(id) && previous.get(id) === url ? previous : new Map(previous).set(id, url),
      );
      if (url !== null) return;
      const at = latest.current.images.findIndex((image) => image.id === id);
      const image = latest.current.images[at];
      // The copy the tool kept stands in for a file that is gone.
      if (image?.source.kind === "asset" && image.source.fallbackSrc) return;
      onUnavailable?.(id);
      if (at > latest.current.shown) setDropped((previous) => new Set(previous).add(id));
    },
    [onUnavailable],
  );

  const sources = useMemo(
    () =>
      images.map((image) => {
        const uri = imageUri(image, settled);
        if (uri === null) return PENDING_IMAGE;
        if (uri === "unavailable") return BLANK_IMAGE;
        const shownUri = viewerImageUri(uri, originals.has(image.id));
        const cached = sourceCache.current.get(shownUri);
        if (cached) return cached;
        const source = { uri: shownUri };
        sourceCache.current.set(shownUri, source);
        return source;
      }),
    [images, originals, settled],
  );

  const keyExtractor = useCallback(
    (_source: unknown, at: number) => images[at]?.id ?? String(at),
    [images],
  );

  const Footer = useCallback(
    ({ imageIndex }: { imageIndex: number }) => {
      const image = images[imageIndex];
      if (!image) return null;
      const uri = imageUri(image, settled);
      const unavailable = uri === "unavailable";
      const canShowOriginal =
        uri !== null &&
        !unavailable &&
        !originals.has(image.id) &&
        viewerImageUri(uri, false) !== uri;
      return (
        <View
          className="items-center bg-black/50 px-6 pt-3"
          style={{ paddingBottom: insets.bottom + 12 }}
        >
          {unavailable ? (
            <Text className="pb-1 text-center text-sm text-white">
              This image is no longer available.
            </Text>
          ) : null}
          <Text numberOfLines={1} className="text-center text-xs text-white/70">
            {image.name}
            {images.length > 1 ? ` (${imageIndex + 1}/${images.length})` : ""}
          </Text>
          {uri !== null && !unavailable ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Annotate image"
              className="mt-2 size-11 items-center justify-center rounded-full border border-white/20 bg-white/15 active:bg-white/25"
              onPress={() => setEditing({ uri: viewerImageUri(uri, false), name: image.name })}
            >
              <IconSparkles size={18} color="#fff" />
            </Pressable>
          ) : null}
          {canShowOriginal ? (
            <Pressable
              accessibilityRole="button"
              className="mt-2 min-h-11 items-center justify-center rounded-full bg-white/15 px-4 active:bg-white/25"
              disabled={loadingOriginals.has(image.id)}
              onPress={() => showOriginal(image.id, uri)}
            >
              <Text className="text-xs text-white">
                {loadingOriginals.has(image.id) ? "Loading original…" : "View original"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      );
    },
    [images, insets.bottom, loadingOriginals, originals, settled, showOriginal],
  );

  const nearby = images.filter(
    (image, at) =>
      Math.abs(at - shown) <= FETCH_AHEAD &&
      image.source.kind === "asset" &&
      !settled.has(image.id),
  );

  return (
    <>
      {nearby.map((image) =>
        image.source.kind === "asset" ? (
          <AssetImageProbe
            key={onFallback.has(image.id) ? `${image.id}:fallback` : image.id}
            id={image.id}
            environmentId={props.environmentId}
            resource={
              onFallback.has(image.id) && image.source.fallbackResource
                ? image.source.fallbackResource
                : image.source.resource
            }
            onSettled={onSettled}
          />
        ) : null,
      )}
      {editing ? (
        <NativeChatImageMarkup
          uri={editing.uri}
          name={editing.name}
          onCancel={() => {
            setInitialIndex(shown);
            setEditing(null);
          }}
          onAttach={(base64, prompt) => {
            const draftKey = scopedThreadKey(props.environmentId, props.threadId);
            const draft = getComposerDraftSnapshot(draftKey);
            if (draft.attachments.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
              throw new Error("Remove an attachment from this draft before adding another.");
            }
            const dataUrl = `data:image/png;base64,${base64}`;
            appendComposerDraftAttachments(draftKey, [
              {
                id: uuidv4(),
                type: "image",
                name: annotatedImageName(editing.name, "png"),
                mimeType: "image/png",
                sizeBytes: estimateBase64ByteSize(base64),
                dataUrl,
                previewUri: dataUrl,
              },
            ]);
            if (prompt.trim())
              setComposerDraftText(draftKey, appendImageFeedback(draft.text, prompt));
            props.onClose();
          }}
        />
      ) : (
        <ImageViewing
          images={sources}
          keyExtractor={keyExtractor}
          imageIndex={Math.min(initialIndex, Math.max(0, sources.length - 1))}
          visible
          animationType="none"
          onRequestClose={props.onClose}
          onImageIndexChange={setShown}
          FooterComponent={Footer}
          swipeToCloseEnabled
          doubleTapToZoomEnabled
        />
      )}
    </>
  );
}

/**
 * The full-screen viewer for a conversation's images: swipe sideways for the
 * next or previous one. Images are fetched as they come up, a neighbour
 * ahead, so a gallery of hundreds costs only what is looked at.
 */
export function ThreadImageViewer(
  props: ViewerProps & { readonly gallery: ThreadImageGallery | null },
) {
  if (props.gallery === null) return null;
  return (
    <OpenThreadImageViewer
      environmentId={props.environmentId}
      threadId={props.threadId}
      gallery={props.gallery}
      onClose={props.onClose}
      onUnavailable={props.onUnavailable}
    />
  );
}
