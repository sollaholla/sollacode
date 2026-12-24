import { useAtomRefresh } from "@effect/atom-react";
import { EventId, MessageId, type ScopedThreadRef } from "@t3tools/contracts";
import type { TurnFileReference } from "@t3tools/client-runtime/state/turn-file-references";
import {
  isWorkspaceMediaPreviewPath,
  isWorkspaceModelPreviewPath,
  isWorkspacePdfPreviewPath,
} from "@t3tools/shared/filePreview";
import {
  AlertCircleIcon,
  ImageIcon,
  ImageOffIcon,
  FilmIcon,
  AudioLinesIcon,
  BoxIcon,
  FileTextIcon,
  RefreshCwIcon,
  WifiOffIcon,
  XIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isIosWebKit } from "../../browser/isIosWebKit";
import { useReleaseImageOnUnmount } from "../../lib/useReleaseImageOnUnmount";
import { createHostPathExistenceStore, useHostPathExistence } from "../../hostPathExistence";
import { assetEnvironment } from "../../state/assets";
import { filesystemEnvironment } from "../../state/filesystem";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  displayAssetThumbnailUrl,
  markDisplayedImage,
  useAssetUrlState,
  withAssetRevision,
} from "../../assets/assetUrls";
import ChatMarkdown from "../ChatMarkdown";
import { InlinePdfObject } from "../files/InlinePdfObject";
import { Dialog, DialogContent, DialogTitle, DialogClose } from "../ui/dialog";
import type { ExpandedImageItem, ExpandedImagePreview } from "./ExpandedImagePreview";
import { ImageThumbnailLoading } from "./ImageThumbnailLoading";
import { cn } from "../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../lib/typeScale";

const LazyGlbViewerSurface = lazy(() => import("../files/glb/GlbViewerSurface"));

function isGifPath(path: string): boolean {
  return /\.gif(?:[?#].*)?$/iu.test(path);
}

function referenceResource(reference: TurnFileReference, threadRef: ScopedThreadRef) {
  if (
    (isWorkspaceMediaPreviewPath(reference.path) || isWorkspaceModelPreviewPath(reference.path)) &&
    (reference.sourceMessageId || reference.sourceActivityId)
  ) {
    return {
      _tag: "thread-file" as const,
      threadId: threadRef.threadId,
      path: reference.path,
      ...(reference.sourceActivityId
        ? { sourceActivityId: EventId.make(reference.sourceActivityId) }
        : {}),
    };
  }
  return {
    _tag: "workspace-file" as const,
    threadId: threadRef.threadId,
    path: reference.path,
    ...(reference.sourceMessageId
      ? { sourceMessageId: MessageId.make(reference.sourceMessageId) }
      : {}),
    ...(reference.sourceActivityId
      ? { sourceActivityId: EventId.make(reference.sourceActivityId) }
      : {}),
  };
}

// Results can refer to files created or removed during the same session. Share
// short-lived, batched answers across cards without persisting yesterday's files.
const referencePathStore = createHostPathExistenceStore({ storage: null, ttlMs: 30_000 });

function referenceAvailabilityKey(
  threadRef: ScopedThreadRef,
  reference: TurnFileReference,
): string {
  const revision = reference.sourceMessageId ?? reference.sourceActivityId ?? "";
  return `${threadRef.environmentId}:${threadRef.threadId}:${reference.path}:${revision}`;
}

export function ResultFileReferences(props: {
  references: ReadonlyArray<TurnFileReference>;
  threadRef: ScopedThreadRef | null;
  cwd?: string | undefined;
  standalone?: boolean;
  /**
   * Opens an image in the conversation's image viewer. `fallback` is the
   * card's own images, shown when the image is not among the conversation's.
   */
  onImageOpen?: ((imageId: string, fallback: ExpandedImagePreview) => void) | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<TurnFileReference | null>(null);
  const [unavailableKeys, setUnavailableKeys] = useState<ReadonlySet<string>>(() => new Set());
  const markUnavailable = useCallback(
    (key: string) =>
      setUnavailableKeys((previous) => (previous.has(key) ? previous : new Set(previous).add(key))),
    [],
  );
  const paths = useMemo(
    () =>
      props.references
        .map((reference) => reference.path)
        .filter((path) => /^(?:\/|[a-z]:[\\/])/iu.test(path)),
    [props.references],
  );
  const probeHostPaths = useAtomCommand(filesystemEnvironment.pathsExistNow, {
    reportFailure: false,
  });
  const { threadRef, onImageOpen } = props;
  const environmentId = threadRef?.environmentId ?? null;
  const pathKinds = useHostPathExistence(
    environmentId,
    paths,
    true,
    probeHostPaths,
    referencePathStore,
  );
  const references = props.references.filter(
    (reference) =>
      pathKinds.get(reference.path) === "file" &&
      !(threadRef !== null && unavailableKeys.has(referenceAvailabilityKey(threadRef, reference))),
  );
  const activeSelected =
    selected &&
    !(threadRef !== null && unavailableKeys.has(referenceAvailabilityKey(threadRef, selected)))
      ? selected
      : null;
  if (!references.length) return null;
  const visible = expanded ? references : references.slice(0, 6);
  // Images open in the same viewer as the ones the agent looked at, with the
  // card's other images either side.
  const openImage =
    threadRef && onImageOpen
      ? (reference: TurnFileReference) => {
          const images = references.filter((candidate) => candidate.kind === "image");
          onImageOpen(`reference:${reference.path}`, {
            images: images.map(
              (image): ExpandedImageItem => ({
                name: image.name,
                asset: {
                  environmentId: threadRef.environmentId,
                  resource: referenceResource(image, threadRef),
                  revision: "",
                },
              }),
            ),
            index: Math.max(0, images.indexOf(reference)),
          });
        }
      : null;
  return (
    <section
      className={
        props.standalone
          ? "mt-2 sm:mt-3 rounded-[10px] border border-[var(--line)] px-3 py-2.5 sm:px-4 sm:py-4"
          : "px-2 py-1.5 sm:py-2"
      }
      data-result-summary={props.standalone ? "references" : undefined}
      data-chat-search-ignore="true"
      aria-label="Referenced files"
    >
      <p className="mb-1.5 sm:mb-2 text-caption font-medium text-muted-foreground">
        Referenced files · {references.length}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {visible.map((reference) => {
          const Icon =
            reference.kind === "video"
              ? FilmIcon
              : reference.kind === "model"
                ? BoxIcon
                : AudioLinesIcon;
          if (reference.kind === "image" && threadRef) {
            return (
              <ReferenceImageTile
                key={reference.path}
                reference={reference}
                referenceKey={referenceAvailabilityKey(threadRef, reference)}
                threadRef={threadRef}
                onOpen={() => (openImage ? openImage(reference) : setSelected(reference))}
                onUnavailable={markUnavailable}
              />
            );
          }
          if (isWorkspacePdfPreviewPath(reference.path) && threadRef) {
            return (
              <button
                key={reference.path}
                type="button"
                title={reference.path}
                aria-label={`Preview ${reference.name}`}
                onClick={() => setSelected(reference)}
                className="inline-flex max-w-64 items-center gap-2 rounded-xl border border-input bg-surface-row px-2.5 py-2 text-left text-xs text-foreground transition-colors hover:border-ring/60 hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-red-500/12 text-red-500">
                  <FileTextIcon className="size-3.5" aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium leading-tight">{reference.name}</span>
                  <span className="block text-micro text-muted-foreground">PDF document</span>
                </span>
              </button>
            );
          }
          return reference.kind === "image" ||
            reference.kind === "video" ||
            reference.kind === "audio" ||
            reference.kind === "model" ? (
            <button
              key={reference.path}
              type="button"
              title={reference.path}
              aria-label={`Preview ${reference.name}`}
              onClick={() => setSelected(reference)}
              className="relative inline-flex min-h-8 sm:min-h-0 max-w-full items-center gap-1.5 rounded-lg border border-input bg-transparent px-2 py-1 text-xs text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Icon className="size-3.5 shrink-0" />
              <span className="max-w-56 truncate">{reference.name}</span>
            </button>
          ) : (
            <div
              key={reference.path}
              className="min-w-0 max-w-full text-xs [&_a.chat-markdown-file-link]:max-md:min-h-7 [&_a.chat-markdown-file-link]:max-md:px-2 [&_a.chat-markdown-file-link]:max-md:py-1"
            >
              <ChatMarkdown
                text={`[${reference.name.replace(/[\u005b\u005d]/gu, "")}](<${reference.path.replaceAll(">", "%3E")}>)`}
                cwd={props.cwd}
                threadRef={props.threadRef ?? undefined}
                {...(reference.sourceMessageId
                  ? { sourceMessageId: MessageId.make(reference.sourceMessageId) }
                  : {})}
                {...(reference.sourceActivityId
                  ? { sourceActivityId: EventId.make(reference.sourceActivityId) }
                  : {})}
              />
            </div>
          );
        })}
        {references.length > 6 && (
          <button
            type="button"
            className="inline-flex items-center rounded-md px-2 py-1 text-xs text-muted-foreground hover:text-foreground max-md:min-h-8"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? "Show fewer references" : `Show all ${references.length} references`}
          </button>
        )}
      </div>
      <Dialog
        open={activeSelected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        {activeSelected && (
          <DialogContent
            bottomStickOnMobile={false}
            showCloseButton={false}
            className="flex w-full flex-col overflow-hidden p-0 max-sm:fixed max-sm:inset-0 max-sm:h-dvh max-sm:max-h-none max-sm:max-w-none max-sm:rounded-none max-sm:border-0 sm:h-[min(85dvh,800px)] sm:max-w-4xl"
          >
            <header className="flex shrink-0 items-center gap-3 border-b border-border bg-surface-page/60 px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:px-5 sm:py-3.5">
              <span
                aria-hidden
                className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-surface-row text-muted-foreground"
              >
                <PreviewKindIcon reference={activeSelected} className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <p className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>
                  {previewKindLabel(activeSelected)}
                </p>
                <DialogTitle
                  className="truncate text-sm font-semibold leading-5 text-foreground"
                  title={activeSelected.name}
                >
                  {activeSelected.name}
                </DialogTitle>
              </div>
              <DialogClose
                aria-label="Close preview"
                className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/70 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <XIcon className="size-4" />
              </DialogClose>
            </header>
            {props.threadRef ? (
              <LocalMediaContents reference={activeSelected} threadRef={props.threadRef} />
            ) : (
              <MediaPreviewStatus
                role="alert"
                icon={<WifiOffIcon className="size-5" aria-hidden />}
                title="Environment offline"
                description="Connect to this file’s environment to preview it."
                path={activeSelected.path}
              />
            )}
          </DialogContent>
        )}
      </Dialog>
    </section>
  );
}

/** Waits before each automatic reload of a tile whose image failed to load. */
export const REFERENCE_TILE_RETRY_DELAYS_MS = [1_000, 4_000] as const;

/** The link with a load counter the host ignores, so the browser fetches it again. */
function withLoadAttempt(url: string, attempt: number): string {
  if (attempt === 0) return url;
  const hashAt = url.indexOf("#");
  const base = hashAt < 0 ? url : url.slice(0, hashAt);
  const hash = hashAt < 0 ? "" : url.slice(hashAt);
  return `${base}${base.includes("?") ? "&" : "?"}solla_attempt=${attempt}${hash}`;
}

/**
 * The same small tile as an image the agent looked at; the whole image loads when opened.
 *
 * Only a file the host reports as gone is dropped from the card. Any other
 * failure (a slow or dropped link to another computer, an expired link) is
 * retried with a fresh link, then left as a visible tile that retries when
 * clicked, so a network hiccup never makes a real image silently disappear.
 */
function ReferenceImageTile({
  reference,
  referenceKey,
  threadRef,
  onOpen,
  onUnavailable,
}: {
  reference: TurnFileReference;
  referenceKey: string;
  threadRef: ScopedThreadRef;
  onOpen: () => void;
  onUnavailable: (key: string) => void;
}) {
  const resource = useMemo(() => referenceResource(reference, threadRef), [reference, threadRef]);
  const asset = useAssetUrlState(threadRef.environmentId, resource);
  const refreshAssetUrl = useAtomRefresh(
    assetEnvironment.createUrl({
      environmentId: threadRef.environmentId,
      input: { resource },
    }),
  );
  // Which load of this tile's image is current; each retry gets a new link so
  // the browser asks again instead of reusing the failed answer.
  const [attempt, setAttempt] = useState(0);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  // Keyed to the message that named the file, like a viewed image's tile, so
  // the browser keeps the small copy instead of fetching it on every render.
  const revision = reference.sourceMessageId ?? reference.sourceActivityId ?? "";
  const isGif = isGifPath(reference.path);
  const src =
    asset._tag === "Success"
      ? withLoadAttempt(
          isGif
            ? withAssetRevision(asset.url, revision)
            : displayAssetThumbnailUrl(withAssetRevision(asset.url, revision)),
          attempt,
        )
      : null;
  const gone = asset._tag === "Failure" && asset.notFound === true;
  const failed =
    (asset._tag === "Failure" && !gone) ||
    (src !== null && failedSrc === src && attempt >= REFERENCE_TILE_RETRY_DELAYS_MS.length);
  const loaded = src !== null && loadedSrc === src;
  useEffect(() => {
    if (gone) onUnavailable(referenceKey);
  }, [gone, onUnavailable, referenceKey]);
  // A failed image is retried after a pause with a freshly issued link: that
  // recovers a stalled connection or an expired link, and turns a file deleted
  // since into a not-found answer that drops the tile.
  useEffect(() => {
    if (src === null || failedSrc !== src) return;
    const delay = REFERENCE_TILE_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      refreshAssetUrl();
      setAttempt((current) => current + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, [attempt, failedSrc, refreshAssetUrl, src]);
  const retry = useCallback(() => {
    setFailedSrc(null);
    refreshAssetUrl();
    setAttempt((current) => current + 1);
  }, [refreshAssetUrl]);
  const imgRef = useRef<HTMLImageElement>(null);
  useReleaseImageOnUnmount(imgRef, gone || failed ? null : src);
  if (gone) return null;
  if (failed) {
    return (
      <button
        type="button"
        title={`${reference.path}\nCouldn’t load this image. Click to try again.`}
        aria-label={`Retry loading ${reference.name}`}
        onClick={retry}
        className="relative flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-md border border-dashed border-[var(--line)] bg-surface-tile text-muted-foreground hover:border-ring/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ImageOffIcon className="size-4 opacity-60" aria-hidden />
      </button>
    );
  }
  return (
    <button
      type="button"
      title={reference.path}
      aria-label={`Preview ${reference.name}`}
      disabled={!loaded}
      aria-busy={!loaded}
      onClick={() => {
        if (loaded) onOpen();
      }}
      className="relative size-11 shrink-0 overflow-hidden rounded-md border border-[var(--line)] bg-surface-tile text-muted-foreground hover:border-ring/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
    >
      {loaded ? null : <ImageThumbnailLoading />}
      {src ? (
        <img
          ref={imgRef}
          key={src}
          src={src}
          alt={reference.name}
          decoding="async"
          className={
            loaded
              ? "relative block size-full object-contain"
              : "relative block size-full object-contain opacity-0"
          }
          onLoad={() => {
            setLoadedSrc(src);
            markDisplayedImage(src);
          }}
          onError={() => setFailedSrc(src)}
        />
      ) : null}
      {isGif && src ? (
        <span className="pointer-events-none absolute bottom-0.5 left-0.5 rounded bg-black/70 px-1 text-micro font-bold leading-tight text-white">
          GIF
        </span>
      ) : null}
    </button>
  );
}

function PreviewKindIcon({
  reference,
  className,
}: {
  readonly reference: TurnFileReference;
  readonly className?: string;
}) {
  if (isWorkspacePdfPreviewPath(reference.path)) return <FileTextIcon className={className} />;
  if (reference.kind === "video") return <FilmIcon className={className} />;
  if (reference.kind === "model") return <BoxIcon className={className} />;
  if (reference.kind === "image") return <ImageIcon className={className} />;
  return <AudioLinesIcon className={className} />;
}

function previewKindLabel(reference: TurnFileReference): string {
  if (isWorkspacePdfPreviewPath(reference.path)) return "PDF preview";
  return `${reference.kind} preview`;
}

function MediaPreviewStatus({
  role,
  icon,
  title,
  description,
  path,
  onRetry,
  originalUrl,
}: {
  readonly role: "alert" | "status";
  readonly icon: React.ReactNode;
  readonly title: string;
  readonly description?: string;
  readonly path?: string;
  readonly onRetry?: (() => void) | undefined;
  readonly originalUrl?: string | undefined;
}) {
  return (
    <div
      role={role}
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 bg-black/5 px-6 py-10 text-center dark:bg-black/30"
    >
      <div className="flex size-12 items-center justify-center rounded-2xl border border-border/70 bg-surface-row text-muted-foreground shadow-xs">
        {icon}
      </div>
      <div className="max-w-sm space-y-1.5">
        <p className="text-sm font-semibold text-foreground">{title}</p>
        {description ? (
          <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {path ? (
        <p
          title={path}
          className="max-w-md truncate rounded-lg border border-border/60 bg-background/60 px-3 py-1.5 font-mono text-caption text-muted-foreground"
        >
          {path}
        </p>
      ) : null}
      {onRetry || originalUrl ? (
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          {onRetry ? (
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg border border-border bg-surface-row px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <RefreshCwIcon className="size-3.5" aria-hidden />
              Try again
            </button>
          ) : null}
          {originalUrl ? (
            <a
              href={originalUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg border border-border px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ExternalLinkIcon className="size-3.5" aria-hidden />
              Open original
            </a>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function LocalMediaContents({
  reference,
  threadRef,
}: {
  reference: TurnFileReference;
  threadRef: ScopedThreadRef;
}) {
  const resource = useMemo(() => referenceResource(reference, threadRef), [reference, threadRef]);
  const asset = useAssetUrlState(threadRef.environmentId, resource);
  const refreshAssetUrl = useAtomRefresh(
    assetEnvironment.createUrl({
      environmentId: threadRef.environmentId,
      input: { resource },
    }),
  );
  if (asset._tag === "Failure") {
    return (
      <MediaPreviewStatus
        role="alert"
        icon={<AlertCircleIcon className="size-5" aria-hidden />}
        title={asset.notFound ? "File not found" : "Preview unavailable"}
        description={
          asset.notFound
            ? "This file is no longer at its original location. It may have been moved or deleted."
            : "This file could not be previewed. It may have moved or the environment may be offline."
        }
        path={reference.path}
        onRetry={refreshAssetUrl}
      />
    );
  }
  if (asset._tag !== "Success") {
    return (
      <MediaPreviewStatus
        role="status"
        icon={
          <LoaderCircleIcon
            className="size-5 animate-spin motion-reduce:animate-none"
            aria-hidden
          />
        }
        title="Loading preview…"
        path={reference.path}
      />
    );
  }
  return <MediaContents reference={reference} url={asset.url} onRetryAssetUrl={refreshAssetUrl} />;
}
function MediaContents({
  reference,
  url,
  onRetryAssetUrl,
}: {
  reference: TurnFileReference;
  url: string;
  onRetryAssetUrl?: (() => void) | undefined;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [thumbnailFallbackUrl, setThumbnailFallbackUrl] = useState<string | null>(null);
  const failed = failedUrl === url;
  const imgRef = useRef<HTMLImageElement>(null);
  const thumbnailImageSrc =
    reference.kind === "image" && isIosWebKit() ? displayAssetThumbnailUrl(url, "wide") : null;
  const modalImageSrc =
    reference.kind === "image"
      ? thumbnailImageSrc !== null && thumbnailFallbackUrl !== url
        ? thumbnailImageSrc
        : url
      : null;
  useReleaseImageOnUnmount(imgRef, failed ? null : modalImageSrc);
  const retry = () => {
    setFailedUrl(null);
    setThumbnailFallbackUrl(null);
    onRetryAssetUrl?.();
  };
  if (failed) {
    return (
      <MediaPreviewStatus
        role="alert"
        icon={<AlertCircleIcon className="size-5" aria-hidden />}
        title={`Couldn’t play this ${reference.kind}`}
        description="This browser cannot display this media inline. Try reloading it or open the original file."
        path={reference.path}
        onRetry={onRetryAssetUrl ? retry : undefined}
        originalUrl={url}
      />
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black/5 p-3 dark:bg-black/30 sm:p-5">
        {isWorkspacePdfPreviewPath(reference.path) ? (
          <InlinePdfObject
            url={url}
            ariaLabel={reference.name}
            className="size-full rounded-lg bg-white"
            loadingFallback={
              <div className="flex items-center justify-center text-muted-foreground">
                <LoaderCircleIcon className="size-5 animate-spin" />
              </div>
            }
          >
            <MediaPreviewStatus
              role="alert"
              icon={<FileTextIcon className="size-5" aria-hidden />}
              title="Inline PDF preview unavailable"
              description="This browser cannot preview this PDF inline. Open the original file to view it."
              path={reference.path}
              originalUrl={url}
            />
          </InlinePdfObject>
        ) : reference.kind === "image" ? (
          <img
            ref={imgRef}
            src={modalImageSrc ?? url}
            alt={reference.name}
            decoding="async"
            className="h-full max-h-full w-full object-contain"
            onError={() => {
              if (modalImageSrc !== null && modalImageSrc !== url && thumbnailFallbackUrl !== url) {
                setThumbnailFallbackUrl(url);
                return;
              }
              setFailedUrl(url);
            }}
          />
        ) : reference.kind === "model" ? (
          <div className="flex size-full min-h-[360px] flex-col overflow-hidden rounded-lg border border-border/60 bg-background">
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center text-muted-foreground">
                  <LoaderCircleIcon className="size-5 animate-spin motion-reduce:animate-none" />
                </div>
              }
            >
              <LazyGlbViewerSurface
                assetUrl={url}
                fileName={reference.name}
                onRetryAssetUrl={onRetryAssetUrl}
              />
            </Suspense>
          </div>
        ) : reference.kind === "video" ? (
          <video
            src={url}
            controls
            playsInline
            preload="metadata"
            className="max-h-full w-full rounded-lg"
            onError={() => setFailedUrl(url)}
          />
        ) : (
          <audio
            src={url}
            controls
            preload="metadata"
            className="w-full"
            onError={() => setFailedUrl(url)}
          />
        )}
      </div>
      <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border bg-surface-page/60 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5">
        <p
          title={reference.path}
          className="hidden min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground sm:block"
        >
          {reference.path}
        </p>
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="ml-auto inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg border border-border px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ExternalLinkIcon className="size-3.5" aria-hidden /> Open original
        </a>
      </footer>
    </div>
  );
}
