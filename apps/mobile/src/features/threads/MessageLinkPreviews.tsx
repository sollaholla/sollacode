import type { EnvironmentId, SparkLinkPreview } from "@t3tools/contracts";
import {
  createLinkPreviewLoader,
  fetchLinkPreviewMetadata,
  formatLinkPreviewLabels,
  linkPreviewCacheKey,
  resolveLinkPreviewApiUrl,
} from "@t3tools/client-runtime/state/link-previews";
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

const mobileLinkPreviewLoader = createLinkPreviewLoader<MobileLinkPreviewState>({
  maxEntries: 80,
});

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
  const cacheKey = linkPreviewCacheKey(httpBaseUrl, props.link.url);
  const [resolved, setResolved] = useState<MobileLinkPreviewState | null>(
    () => mobileLinkPreviewLoader.cache.get(cacheKey) ?? null,
  );
  const [imageFailed, setImageFailed] = useState(false);
  const mutedIcon = useThemeColor("--color-icon-muted");

  useEffect(() => {
    setImageFailed(false);
  }, [props.link.url]);

  useEffect(() => {
    const cached = mobileLinkPreviewLoader.cache.get(cacheKey);
    if (cached) {
      setResolved(cached);
      return;
    }
    setResolved(null);
    if (!httpBaseUrl) return;

    const controller = new AbortController();
    const authHeaders: Record<string, string> | undefined = bearerToken
      ? { Authorization: `Bearer ${bearerToken}` }
      : undefined;

    void mobileLinkPreviewLoader
      .load(
        cacheKey,
        async (signal) => {
          const meta = await fetchLinkPreviewMetadata({
            fetchImpl: globalThis.fetch,
            httpBaseUrl,
            url: props.link.url,
            bearerToken,
            signal,
          });
          if (signal.aborted || meta.status !== "ok") {
            return null;
          }
          const heroImageUrl = meta.preview.hasImage
            ? resolveLinkPreviewApiUrl(
                httpBaseUrl,
                `/api/link-preview/image?url=${encodeURIComponent(props.link.url)}`,
              )
            : null;
          return {
            preview: meta.preview,
            heroImageUrl,
            headers: authHeaders,
          };
        },
        controller.signal,
      )
      .then((next) => {
        if (!controller.signal.aborted && next !== null) {
          setResolved(next);
        }
      });

    return () => {
      controller.abort();
    };
  }, [bearerToken, cacheKey, httpBaseUrl, props.link.url]);

  const { title, subtitle } = formatLinkPreviewLabels({
    preview: resolved?.preview,
    label: props.link.label,
    host: props.link.host,
  });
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
