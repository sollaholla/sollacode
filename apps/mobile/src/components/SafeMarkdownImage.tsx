import { isSafePublicHttpsImageUrl } from "@t3tools/shared/publicImageUrl";
import { Image, Text as NativeText, View } from "react-native";

export interface SafeMarkdownImageProps {
  readonly uri?: string | undefined;
  readonly alt?: string | undefined;
  readonly title?: string | undefined;
  readonly backgroundColor: string;
  readonly textColor: string;
  readonly fontFamily?: string | undefined;
}

/**
 * Renders markdown images for `react-native-nitro-markdown` only when the URL
 * passes the shared credential-free public `https:` gate. Local `file:` /
 * `content:` URIs, unencrypted `http:`, IP literals, `localhost`, and
 * LAN/Tailscale hosts degrade to plain text without issuing any image probe.
 */
export function SafeMarkdownImage(props: SafeMarkdownImageProps) {
  const caption = props.alt?.trim() || props.title?.trim() || "";
  if (!isSafePublicHttpsImageUrl(props.uri)) {
    if (caption.length === 0) {
      return null;
    }
    return (
      <NativeText
        selectable
        style={{
          color: props.textColor,
          fontFamily: props.fontFamily,
          fontSize: 13,
          lineHeight: 18,
        }}
      >
        {caption}
      </NativeText>
    );
  }

  return (
    <View style={{ gap: 6, marginVertical: 6 }}>
      <Image
        source={{ uri: props.uri }}
        resizeMode="contain"
        accessibilityLabel={caption || undefined}
        style={{
          width: "100%",
          aspectRatio: 16 / 9,
          backgroundColor: props.backgroundColor,
          borderRadius: 10,
        }}
      />
      {caption.length > 0 ? (
        <NativeText
          selectable
          style={{
            color: props.textColor,
            fontFamily: props.fontFamily,
            fontSize: 12,
            lineHeight: 16,
          }}
        >
          {caption}
        </NativeText>
      ) : null}
    </View>
  );
}
