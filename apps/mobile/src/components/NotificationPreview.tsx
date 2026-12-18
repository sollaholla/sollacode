import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { memo, useMemo, useState } from "react";
import { View, useWindowDimensions } from "react-native";
import {
  Markdown,
  type CustomRenderers,
  type MarkdownNode,
  type NodeStyleOverrides,
  type PartialMarkdownTheme,
} from "react-native-nitro-markdown";

import { useFontFamily } from "../lib/useFontFamily";
import { useThemeColor } from "../lib/useThemeColor";
import { AppText } from "./AppText";
import { MarkdownErrorBoundary } from "./MarkdownErrorBoundary";

const options = { gfm: true };
const renderers: CustomRenderers = {
  link: ({ children }) => (
    <AppText className="text-xs text-foreground-muted underline">{children}</AppText>
  ),
  image: () => null,
};

function redactMarkdownText(node: MarkdownNode): MarkdownNode {
  return {
    ...node,
    ...(node.content ? { content: notificationDisplayText(node.content) } : {}),
    ...(node.children ? { children: node.children.map(redactMarkdownText) } : {}),
  };
}

export const NotificationPreview = memo(function NotificationPreview({
  text,
  inChat = false,
  expanded = false,
  tone = "muted",
}: {
  readonly text: string;
  readonly inChat?: boolean;
  readonly expanded?: boolean;
  readonly tone?: "muted" | "body";
}) {
  const isBody = tone === "body";
  const foreground = String(
    useThemeColor(isBody ? "--color-foreground" : "--color-foreground-muted"),
  );
  const background = String(useThemeColor("--color-sheet"));
  const codeBackground = String(useThemeColor("--color-subtle"));
  const fontFamily = useFontFamily("regular");
  const boldFontFamily = useFontFamily("bold");
  const { fontScale } = useWindowDimensions();
  const [contentHeight, setContentHeight] = useState(0);
  const maxHeight = (inChat ? 64 : 48) * fontScale;
  const fontSize = isBody ? 14 : 12;
  const lineHeight = isBody ? 20 : 16;

  const theme = useMemo<PartialMarkdownTheme>(
    () => ({
      colors: { text: foreground, heading: foreground, code: foreground, codeBackground },
      fontSizes: {
        xs: fontSize,
        s: fontSize,
        m: fontSize,
        l: fontSize,
        xl: fontSize,
        h1: fontSize,
        h2: fontSize,
        h3: fontSize,
        h4: fontSize,
        h5: fontSize,
        h6: fontSize,
      },
      fontFamilies: { regular: fontFamily, heading: boldFontFamily },
      spacing: { xs: isBody ? 4 : 2, s: isBody ? 6 : 4, m: isBody ? 8 : 4 },
    }),
    [boldFontFamily, codeBackground, fontFamily, fontSize, foreground, isBody],
  );
  const styles = useMemo<NodeStyleOverrides>(
    () => ({
      text: { fontSize, lineHeight },
      heading: { fontSize, lineHeight },
      bold: { fontFamily: boldFontFamily },
    }),
    [boldFontFamily, fontSize, lineHeight],
  );

  const redactedFallbackText = useMemo(() => notificationDisplayText(text), [text]);
  const fallbackStyle = useMemo(
    () => ({ color: foreground, fontFamily, fontSize, lineHeight }),
    [fontFamily, fontSize, foreground, lineHeight],
  );

  if (expanded) {
    return (
      <View className="shrink-0">
        <MarkdownErrorBoundary
          fallbackText={redactedFallbackText}
          fallbackStyle={fallbackStyle}
          selectable
        >
          <Markdown
            astTransform={redactMarkdownText}
            options={options}
            renderers={renderers}
            styles={styles}
            stylingStrategy="minimal"
            theme={theme}
          >
            {text}
          </Markdown>
        </MarkdownErrorBoundary>
      </View>
    );
  }

  return (
    <View pointerEvents="none" className="mt-0.5 overflow-hidden" style={{ maxHeight }}>
      <View
        className="shrink-0"
        onLayout={(event) => setContentHeight(event.nativeEvent.layout.height)}
      >
        <MarkdownErrorBoundary
          fallbackText={redactedFallbackText}
          fallbackStyle={fallbackStyle}
          selectable={false}
        >
          <Markdown
            astTransform={redactMarkdownText}
            options={options}
            renderers={renderers}
            styles={styles}
            stylingStrategy="minimal"
            theme={theme}
          >
            {text}
          </Markdown>
        </MarkdownErrorBoundary>
      </View>
      {contentHeight > maxHeight + 0.5 ? (
        <View
          className="absolute inset-x-0 bottom-0 h-3"
          style={{
            experimental_backgroundImage: `linear-gradient(to bottom, transparent, ${background})`,
          }}
        />
      ) : null}
    </View>
  );
});
