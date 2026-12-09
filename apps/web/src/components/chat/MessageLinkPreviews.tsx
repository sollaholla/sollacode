import type { ScopedThreadRef, SparkLinkPreview } from "@t3tools/contracts";
import {
  createLinkPreviewLoader,
  DEFAULT_LINK_PREVIEW_MAX_BYTES,
  DEFAULT_LINK_PREVIEW_MAX_ENTRIES,
  fetchLinkPreviewMetadata,
  formatLinkPreviewLabels,
  linkPreviewCacheKey,
  resolveLinkPreviewApiUrl,
} from "@t3tools/client-runtime/state/link-previews";
import type { ReferencedLink } from "@t3tools/shared/referencedLinks";
import * as Option from "effect/Option";
import { Globe2Icon } from "lucide-react";
import { memo, useEffect, useState } from "react";

import { readLocalApi } from "../../localApi";
import { usePreparedConnection } from "../../state/session";
import { isPreviewSupportedInRuntime } from "../../previewStateStore";
import { openUrlInPreview } from "../../browser/openFileInPreview";
import { previewEnvironment } from "../../state/preview";
import { useAtomCommand } from "../../state/use-atom-command";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import {
  openExternalLinkDirectly,
  shouldOpenExternalLinkDirectly,
  showExternalLinkContextMenu,
} from "./externalLinkContextMenu";

interface CachedPreviewEntry {
  readonly preview: SparkLinkPreview | null;
  readonly heroImageUrl: string | null;
  readonly heroImageBytes: number;
}

function revokePreviewEntry(entry: CachedPreviewEntry): void {
  if (entry.heroImageUrl?.startsWith("blob:")) {
    URL.revokeObjectURL(entry.heroImageUrl);
  }
}

const webLinkPreviewLoader = createLinkPreviewLoader<CachedPreviewEntry>({
  maxEntries: DEFAULT_LINK_PREVIEW_MAX_ENTRIES,
  maxBytes: DEFAULT_LINK_PREVIEW_MAX_BYTES,
  sizeOf: (entry) => entry.heroImageBytes,
  onEvict: revokePreviewEntry,
});

function useResolvedLinkPreview(
  link: ReferencedLink,
  threadRef: ScopedThreadRef | null,
): CachedPreviewEntry | null {
  const prepared = usePreparedConnection(threadRef?.environmentId ?? null);
  const httpBaseUrl = Option.isSome(prepared) ? prepared.value.httpBaseUrl : null;
  const bearerToken =
    Option.isSome(prepared) && prepared.value.httpAuthorization !== null
      ? prepared.value.httpAuthorization.token
      : null;
  const cacheKey = linkPreviewCacheKey(httpBaseUrl, link.url);
  const [entry, setEntry] = useState<CachedPreviewEntry | null>(
    () => webLinkPreviewLoader.cache.get(cacheKey) ?? null,
  );

  useEffect(() => {
    const cached = webLinkPreviewLoader.cache.get(cacheKey);
    if (cached) {
      setEntry(cached);
      return;
    }
    setEntry(null);
    if (!httpBaseUrl) return;

    const controller = new AbortController();
    const credentials: RequestCredentials = bearerToken ? "omit" : "include";

    void webLinkPreviewLoader
      .load(
        cacheKey,
        async (signal) => {
          const meta = await fetchLinkPreviewMetadata({
            fetchImpl: globalThis.fetch,
            httpBaseUrl,
            url: link.url,
            bearerToken,
            credentials,
            signal,
          });
          if (signal.aborted || meta.status === "error") {
            return null;
          }
          if (meta.status === "empty") {
            return { preview: null, heroImageUrl: null, heroImageBytes: 0 };
          }
          const preview = meta.preview;
          let heroImageUrl: string | null = null;
          let heroImageBytes = 0;
          if (preview.hasImage) {
            const imageEndpoint = resolveLinkPreviewApiUrl(
              httpBaseUrl,
              `/api/link-preview/image?url=${encodeURIComponent(link.url)}`,
            );
            if (imageEndpoint) {
              if (bearerToken) {
                const imgRes = await fetch(imageEndpoint, {
                  headers: { Authorization: `Bearer ${bearerToken}`, Accept: "image/*" },
                  credentials: "omit",
                  signal,
                });
                if (imgRes.ok) {
                  const blob = await imgRes.blob();
                  if (signal.aborted) return null;
                  heroImageBytes = blob.size;
                  heroImageUrl = URL.createObjectURL(blob);
                }
              } else {
                heroImageUrl = imageEndpoint;
              }
            }
          }
          return { preview, heroImageUrl, heroImageBytes };
        },
        controller.signal,
      )
      .then((loaded) => {
        if (!controller.signal.aborted && loaded !== null) {
          setEntry(loaded);
        }
      });

    return () => {
      controller.abort();
    };
  }, [bearerToken, cacheKey, httpBaseUrl, link.url]);

  return entry;
}

const LinkPreviewCard = memo(function LinkPreviewCard(props: {
  readonly link: ReferencedLink;
  readonly threadRef: ScopedThreadRef | null;
}) {
  const resolved = useResolvedLinkPreview(props.link, props.threadRef);
  const [imageFailed, setImageFailed] = useState(false);
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const canOpenInPreview = Boolean(props.threadRef) && isPreviewSupportedInRuntime();

  useEffect(() => {
    setImageFailed(false);
  }, [props.link.url]);

  const { title, subtitle } = formatLinkPreviewLabels({
    preview: resolved?.preview,
    label: props.link.label,
    host: props.link.host,
  });
  const heroSrc = !imageFailed ? (resolved?.heroImageUrl ?? null) : null;

  const openExternal = async (target: string) => {
    const api = readLocalApi();
    if (api) {
      await api.shell.openExternal(target);
      return;
    }
    window.open(target, "_blank", "noopener,noreferrer");
  };

  return (
    <a
      href={props.link.url}
      target="_blank"
      rel="noopener noreferrer"
      data-link-preview-card="true"
      data-link-preview-hero={heroSrc ? "true" : "false"}
      onClick={(event) => {
        if (!shouldOpenExternalLinkDirectly(event)) return;
        event.preventDefault();
        event.stopPropagation();
        void openExternalLinkDirectly({
          href: props.link.url,
          openExternal,
          reportFailure: () => {},
          ...(canOpenInPreview && props.threadRef
            ? {
                hostPreview: {
                  isRemoteClient: false,
                  open: async (target) => {
                    await openUrlInPreview({
                      threadRef: props.threadRef!,
                      url: target,
                      openPreview,
                    });
                  },
                },
              }
            : {}),
        });
      }}
      onContextMenu={(event) => {
        if (!canOpenInPreview || !props.threadRef) return;
        const api = readLocalApi();
        if (!api) return;
        event.preventDefault();
        event.stopPropagation();
        void showExternalLinkContextMenu({
          href: props.link.url,
          position: { x: event.clientX, y: event.clientY },
          showContextMenu: (items, position) => api.contextMenu.show(items, position),
          openInPreview: async (target) => {
            await openUrlInPreview({
              threadRef: props.threadRef!,
              url: target,
              openPreview,
            });
          },
          openExternal: (target) => api.shell.openExternal(target),
          copyLink: (target) => writeTextToClipboard(target, "link"),
          reportFailure: () => {},
        });
      }}
      className="group block w-64 max-w-full overflow-hidden rounded-2xl border border-[var(--line)] bg-surface-row text-left no-underline transition-colors hover:border-ring/60 hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {heroSrc ? (
        <>
          <div className="h-32 w-full overflow-hidden bg-muted/40">
            <img
              src={heroSrc}
              alt={title}
              loading="lazy"
              decoding="async"
              className="block size-full object-cover"
              onError={() => setImageFailed(true)}
            />
          </div>
          <div className="border-t border-[var(--line)] px-3 py-2">
            <p className="line-clamp-2 text-[13px] font-semibold leading-snug text-foreground">
              {title}
            </p>
            <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{subtitle}</p>
          </div>
        </>
      ) : (
        <div className="flex items-center gap-2 sm:gap-2.5 px-2.5 py-2 sm:px-3 sm:py-2.5">
          <div className="min-w-0 flex-1">
            <p className="line-clamp-2 text-[13px] font-semibold leading-snug text-foreground">
              {title}
            </p>
            <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{subtitle}</p>
          </div>
          <span className="flex size-8 sm:size-9 shrink-0 items-center justify-center rounded-xl bg-muted/60 text-muted-foreground">
            <Globe2Icon className="size-4" aria-hidden />
          </span>
        </div>
      )}
    </a>
  );
});

/** Compact iOS Messages-style rounded link preview cards for URLs referenced in model output. */
export const MessageLinkPreviews = memo(function MessageLinkPreviews(props: {
  readonly links: ReadonlyArray<ReferencedLink>;
  readonly threadRef: ScopedThreadRef | null;
}) {
  if (props.links.length === 0) return null;
  return (
    <div
      className="mt-2 sm:mt-2.5 flex flex-wrap gap-1.5 sm:gap-2"
      data-message-link-previews="true"
      data-chat-search-ignore="true"
      aria-label="Referenced links"
    >
      {props.links.map((link) => (
        <LinkPreviewCard key={link.url} link={link} threadRef={props.threadRef} />
      ))}
    </div>
  );
});

/** Exposed for unit tests to keep preview cache isolated. */
export function clearWebLinkPreviewCache(): void {
  webLinkPreviewLoader.clear();
}
