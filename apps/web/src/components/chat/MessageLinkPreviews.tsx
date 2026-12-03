import type { ScopedThreadRef, SparkLinkPreview } from "@t3tools/contracts";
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
}

const MAX_LINK_PREVIEW_CACHE = 128;
const linkPreviewCache = new Map<string, CachedPreviewEntry>();

function resolveApiUrl(httpBaseUrl: string, pathWithQuery: string): string | null {
  try {
    const base = httpBaseUrl.endsWith("/") ? httpBaseUrl : `${httpBaseUrl}/`;
    const relative = pathWithQuery.startsWith("/") ? pathWithQuery.slice(1) : pathWithQuery;
    return new URL(relative, base).toString();
  } catch {
    return null;
  }
}

function setCache(key: string, entry: CachedPreviewEntry): void {
  linkPreviewCache.delete(key);
  linkPreviewCache.set(key, entry);
  while (linkPreviewCache.size > MAX_LINK_PREVIEW_CACHE) {
    const oldest = linkPreviewCache.keys().next().value;
    if (oldest === undefined) break;
    const evicted = linkPreviewCache.get(oldest);
    linkPreviewCache.delete(oldest);
    if (evicted?.heroImageUrl?.startsWith("blob:")) {
      URL.revokeObjectURL(evicted.heroImageUrl);
    }
  }
}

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
  const cacheKey = `${httpBaseUrl ?? "none"}|${link.url}`;
  const [entry, setEntry] = useState<CachedPreviewEntry | null>(
    () => linkPreviewCache.get(cacheKey) ?? null,
  );

  useEffect(() => {
    const cached = linkPreviewCache.get(cacheKey);
    if (cached) {
      setEntry(cached);
      return;
    }
    if (!httpBaseUrl) return;
    const previewEndpoint = resolveApiUrl(
      httpBaseUrl,
      `/api/link-preview?url=${encodeURIComponent(link.url)}`,
    );
    if (!previewEndpoint) return;

    let cancelled = false;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
    const credentials: RequestCredentials = bearerToken ? "omit" : "include";

    void (async () => {
      try {
        const res = await fetch(previewEndpoint, { headers, credentials });
        if (!res.ok) {
          const empty: CachedPreviewEntry = { preview: null, heroImageUrl: null };
          setCache(cacheKey, empty);
          if (!cancelled) setEntry(empty);
          return;
        }
        const preview = (await res.json()) as SparkLinkPreview;
        let heroImageUrl: string | null = null;
        if (preview.hasImage) {
          const imageEndpoint = resolveApiUrl(
            httpBaseUrl,
            `/api/link-preview/image?url=${encodeURIComponent(link.url)}`,
          );
          if (imageEndpoint) {
            if (bearerToken) {
              const imgRes = await fetch(imageEndpoint, {
                headers: { Authorization: `Bearer ${bearerToken}`, Accept: "image/*" },
                credentials: "omit",
              });
              if (imgRes.ok) {
                const blob = await imgRes.blob();
                heroImageUrl = URL.createObjectURL(blob);
              }
            } else {
              heroImageUrl = imageEndpoint;
            }
          }
        }
        const loaded: CachedPreviewEntry = { preview, heroImageUrl };
        setCache(cacheKey, loaded);
        if (!cancelled) setEntry(loaded);
      } catch {
        // Keep compact fallback card on transient network failures.
      }
    })();

    return () => {
      cancelled = true;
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

  const title = resolved?.preview?.title?.trim() || props.link.label?.trim() || props.link.host;
  const siteName = resolved?.preview?.siteName?.trim();
  const subtitle =
    siteName &&
    siteName.toLowerCase() !== title.toLowerCase() &&
    siteName.toLowerCase() !== props.link.host.toLowerCase()
      ? `${siteName} · ${props.link.host}`
      : props.link.host;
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
        <div className="flex items-center gap-2.5 px-3 py-2.5">
          <div className="min-w-0 flex-1">
            <p className="line-clamp-2 text-[13px] font-semibold leading-snug text-foreground">
              {title}
            </p>
            <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{subtitle}</p>
          </div>
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted/60 text-muted-foreground">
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
      className="mt-2.5 flex flex-wrap gap-2"
      data-message-link-previews="true"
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
  linkPreviewCache.clear();
}
