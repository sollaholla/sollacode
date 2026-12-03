import type { EnvironmentId, SparkLinkPreview } from "@t3tools/contracts";
import type { ReferencedLink } from "@t3tools/shared/referencedLinks";
import { Image } from "expo-image";
import * as Option from "effect/Option";
import { memo, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { useThemeColor } from "../../lib/useThemeColor";
import { usePreparedConnection } from "../../state/session";

interface MobileLinkPreviewState {
  readonly preview: SparkLinkPreview | null;
  readonly heroImageUrl: string | null;
  readonly headers: Record<string, string> | undefined;
}

const previewCache = new Map<string, MobileLinkPreviewState>();

function buildApiUrl(httpBaseUrl: string, pathWithQuery: string): string | null {
  try {
    const base = httpBaseUrl.endsWith("/") ? httpBaseUrl : `${httpBaseUrl}/`;
    const rel = pathWithQuery.startsWith("/") ? pathWithQuery.slice(1) : pathWithQuery;
    return new URL(rel, base).toString();
  } catch {
    return null;
  }
}

const MobileLinkPreviewCard = memo(function MobileLinkPreviewCard(props: {
  readonly environmentId: EnvironmentId;
  readonly link: ReferencedLink;
  readonly onOpenUrl: (url: string) => void;
}) {
  const prepared = usePreparedConnection(props.environmentId);
  const httpBaseUrl = Option.isSome(prepared) ? prepared.value.httpBaseUrl : null;
  const bearerToken =
    Option.isSome(prepared) && prepared.value.httpAuthorization !== null
      ? prepared.value.httpAuthorization.token
      : null;
  const cacheKey = `${httpBaseUrl ?? "none"}|${props.link.url}`;
  const [resolved, setResolved] = useState<MobileLinkPreviewState | null>(
    () => previewCache.get(cacheKey) ?? null,
  );
  const [imageFailed, setImageFailed] = useState(false);
  const mutedIcon = useThemeColor("--color-icon-muted");

  useEffect(() => {
    const cached = previewCache.get(cacheKey);
    if (cached) {
      setResolved(cached);
      return;
    }
    if (!httpBaseUrl) return;
    const endpoint = buildApiUrl(
      httpBaseUrl,
      `/api/link-preview?url=${encodeURIComponent(props.link.url)}`,
    );
    if (!endpoint) return;

    let cancelled = false;
    const authHeaders: Record<string, string> | undefined = bearerToken
      ? { Authorization: `Bearer ${bearerToken}` }
      : undefined;

    void (async () => {
      try {
        const res = await fetch(endpoint, {
          headers: { Accept: "application/json", ...authHeaders },
        });
        if (!res.ok) return;
        const preview = (await res.json()) as SparkLinkPreview;
        const heroImageUrl = preview.hasImage
          ? buildApiUrl(
              httpBaseUrl,
              `/api/link-preview/image?url=${encodeURIComponent(props.link.url)}`,
            )
          : null;
        const next: MobileLinkPreviewState = {
          preview,
          heroImageUrl,
          headers: authHeaders,
        };
        if (previewCache.size >= 80) {
          const oldest = previewCache.keys().next().value;
          if (oldest !== undefined) previewCache.delete(oldest);
        }
        previewCache.set(cacheKey, next);
        if (!cancelled) setResolved(next);
      } catch {
        // Leave compact fallback card.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [bearerToken, cacheKey, httpBaseUrl, props.link.url]);

  const title = resolved?.preview?.title?.trim() || props.link.label?.trim() || props.link.host;
  const siteName = resolved?.preview?.siteName?.trim();
  const subtitle =
    siteName &&
    siteName.toLowerCase() !== title.toLowerCase() &&
    siteName.toLowerCase() !== props.link.host.toLowerCase()
      ? `${siteName} · ${props.link.host}`
      : props.link.host;
  const heroUrl = !imageFailed ? (resolved?.heroImageUrl ?? null) : null;

  return (
    <Pressable
      onPress={() => props.onOpenUrl(props.link.url)}
      accessibilityRole="link"
      accessibilityLabel={`${title}, ${props.link.host}`}
      className="max-w-[264px] overflow-hidden rounded-[16px] border border-border bg-surface-subtle"
    >
      {heroUrl ? (
        <View>
          <Image
            source={resolved?.headers ? { uri: heroUrl, headers: resolved.headers } : heroUrl}
            style={{ width: 264, height: 136 }}
            contentFit="cover"
            onError={() => setImageFailed(true)}
          />
          <View className="border-t border-border px-3 py-2">
            <Text numberOfLines={2} className="font-t3-semibold text-[13px] text-foreground">
              {title}
            </Text>
            <Text numberOfLines={1} className="mt-0.5 text-[11px] text-foreground-muted">
              {subtitle}
            </Text>
          </View>
        </View>
      ) : (
        <View className="flex-row items-center gap-2.5 px-3 py-2.5">
          <View className="min-w-0 flex-1">
            <Text numberOfLines={2} className="font-t3-semibold text-[13px] text-foreground">
              {title}
            </Text>
            <Text numberOfLines={1} className="mt-0.5 text-[11px] text-foreground-muted">
              {subtitle}
            </Text>
          </View>
          <View className="h-9 w-9 items-center justify-center rounded-[10px] bg-surface-muted">
            <SymbolView name="safari" size={16} tintColor={mutedIcon} type="monochrome" />
          </View>
        </View>
      )}
    </Pressable>
  );
});

export const MessageLinkPreviews = memo(function MessageLinkPreviews(props: {
  readonly environmentId: EnvironmentId;
  readonly links: ReadonlyArray<ReferencedLink>;
  readonly onOpenUrl: (url: string) => void;
}) {
  if (props.links.length === 0) return null;
  return (
    <View className="mt-2 gap-1.5">
      {props.links.map((link) => (
        <MobileLinkPreviewCard
          key={link.url}
          environmentId={props.environmentId}
          link={link}
          onOpenUrl={props.onOpenUrl}
        />
      ))}
    </View>
  );
});
