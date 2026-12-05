import { SymbolView } from "../components/AppSymbol";
import { Image, Pressable, ScrollView, View } from "react-native";
import ImageViewing from "react-native-image-viewing";
import { useThemeColor } from "../lib/useThemeColor";

import type { DraftComposerImageAttachment } from "../lib/composerImages";

export interface ComposerAttachmentStripProps {
  /** Attachment images to display. */
  readonly attachments: ReadonlyArray<DraftComposerImageAttachment>;
  /** Called when the user taps the remove button on an image. */
  readonly onRemove: (imageId: string) => void;
  /** Called when the user taps on an image thumbnail to preview it. */
  readonly onPressImage?: (previewUri: string) => void;
  /** Image thumbnail size in points.  Defaults to 72. */
  readonly imageSize?: number;
  /** Border radius of each image thumbnail.  Defaults to 16. */
  readonly imageBorderRadius?: number;
  /** Whether the remove button should sit in its own gutter instead of overlapping the image. */
  readonly removeButtonPlacement?: "overlay" | "gutter";
}

/**
 * A horizontally-scrollable strip of image attachment thumbnails with remove
 * buttons.  Used by both the thread composer and the new-task draft screen.
 */
export function ComposerAttachmentStrip(props: ComposerAttachmentStripProps) {
  const subtleBg = useThemeColor("--color-subtle");
  const size = props.imageSize ?? 72;
  const radius = props.imageBorderRadius ?? 16;
  const removeButtonPlacement = props.removeButtonPlacement ?? "overlay";
  const removeButtonGutter = removeButtonPlacement === "gutter" ? 10 : 0;

  if (props.attachments.length === 0) {
    return null;
  }

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="always"
      className="grow-0"
    >
      <View className="flex-row gap-2.5">
        {props.attachments.map((image) => (
          <View
            key={image.id}
            className="relative"
            style={{
              paddingTop: removeButtonGutter,
              paddingRight: removeButtonGutter,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Preview attachment ${image.name ?? "image"}`}
              onPress={props.onPressImage ? () => props.onPressImage!(image.previewUri) : undefined}
            >
              <Image
                source={{ uri: image.previewUri }}
                style={{
                  width: size,
                  height: size,
                  borderRadius: radius,
                  backgroundColor: subtleBg,
                }}
                resizeMode="cover"
              />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Remove attachment ${image.name ?? "image"}`}
              className="absolute h-[22px] w-[22px] items-center justify-center rounded-[11px] bg-black/55"
              style={{
                top: removeButtonPlacement === "gutter" ? 0 : 4,
                right: removeButtonPlacement === "gutter" ? 0 : 4,
              }}
              hitSlop={11}
              onPress={() => props.onRemove(image.id)}
            >
              <SymbolView
                name="xmark"
                size={9}
                tintColor="#ffffff"
                type="monochrome"
                weight="bold"
              />
            </Pressable>
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

/** The full-screen view of a draft's images, opened on the one tapped; swipe for the others. */
export function DraftImagesViewer(props: {
  readonly attachments: ReadonlyArray<DraftComposerImageAttachment>;
  /** The tapped image's preview, or null while closed. */
  readonly openUri: string | null;
  readonly onClose: () => void;
}) {
  const index = props.attachments.findIndex((image) => image.previewUri === props.openUri);
  const images =
    index < 0
      ? props.openUri === null
        ? []
        : [{ uri: props.openUri }]
      : props.attachments.map((image) => ({ uri: image.previewUri }));
  return (
    <ImageViewing
      images={images}
      keyExtractor={(_image, at) => props.attachments[at]?.id ?? String(at)}
      imageIndex={Math.max(0, index)}
      visible={props.openUri !== null}
      onRequestClose={props.onClose}
      swipeToCloseEnabled
      doubleTapToZoomEnabled
    />
  );
}
