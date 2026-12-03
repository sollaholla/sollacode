import { IconBrush, IconCheck, IconCrop, IconEraser, IconX } from "@tabler/icons-react-native";
import {
  CROP_HANDLES,
  type CropHandle,
  FULL_IMAGE_CROP,
  isFullImageCrop,
  MARKUP_COLOR,
  MARKUP_EXPORT_EDGE,
  MARKUP_OPACITY,
  markupPoint,
  markupStrokePath,
  type MarkupCrop,
  type MarkupStroke,
  type MarkupTool,
  moveCropHandle,
} from "@t3tools/client-runtime/state/image-markup";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  type GestureResponderEvent,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  type ViewStyle,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Svg, { Defs, G, Image as SvgImage, Mask, Path, Rect } from "react-native-svg";

import { AppText as Text } from "../../components/AppText";
import { estimateBase64ByteSize } from "../../lib/base64";

type Size = { width: number; height: number };
type Origin = { x: number; y: number };
type CropDrag = Origin & { handle: CropHandle; crop: MarkupCrop };
type NativeStroke = MarkupStroke & { id: number };

const TOOLS = [
  { tool: "crop", label: "Crop", Icon: IconCrop },
  { tool: "paint", label: "Paint", Icon: IconBrush },
  { tool: "erase", label: "Erase", Icon: IconEraser },
] as const;

function fitImage(size: Size, bounds: Size): Size {
  const scale = Math.min(bounds.width / size.width, bounds.height / size.height);
  return { width: size.width * scale, height: size.height * scale };
}

function cropHandleStyle(handle: CropHandle): ViewStyle {
  const vertical = handle.includes("n") ? { top: -15 } : { bottom: -15 };
  const horizontal = handle.includes("w") ? { left: -15 } : { right: -15 };
  if (handle.length === 2) return { ...vertical, ...horizontal, width: 30, height: 30 };
  if (handle === "n" || handle === "s") return { ...vertical, left: 15, right: 15, height: 30 };
  return { ...horizontal, top: 15, bottom: 15, width: 30 };
}

function paintLayers(strokes: readonly NativeStroke[]) {
  const layers: { id: number; paint: NativeStroke[]; erase: NativeStroke[] }[] = [];
  let painting = false;
  for (const stroke of strokes) {
    if (stroke.tool === "erase") {
      for (const layer of layers) layer.erase.push(stroke);
      painting = false;
    } else {
      if (!painting) layers.push({ id: stroke.id, paint: [], erase: [] });
      layers.at(-1)?.paint.push(stroke);
      painting = true;
    }
  }
  return layers;
}

export function NativeChatImageMarkup(props: {
  readonly uri: string;
  readonly name: string;
  readonly onCancel: () => void;
  readonly onAttach: (base64: string, prompt: string) => void;
}) {
  const svg = useRef<Svg>(null);
  const drag = useRef<CropDrag | null>(null);
  const touchOrigin = useRef<Origin | null>(null);
  const nextStrokeId = useRef(0);
  const mounted = useRef(false);
  const [size, setSize] = useState<Size | null>(null);
  const [bounds, setBounds] = useState<Size>({ width: 0, height: 0 });
  const [imageReady, setImageReady] = useState(Platform.OS === "android");
  const [tool, setTool] = useState<MarkupTool>("crop");
  const [crop, setCrop] = useState(FULL_IMAGE_CROP);
  const [strokes, setStrokes] = useState<readonly NativeStroke[]>([]);
  const [activeStroke, setActiveStroke] = useState<NativeStroke | null>(null);
  const [review, setReview] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    mounted.current = true;
    Image.getSize(props.uri).then(
      ({ width, height }) => {
        if (mounted.current) {
          setSize(
            fitImage(
              { width, height },
              {
                width: Math.min(width, MARKUP_EXPORT_EDGE),
                height: Math.min(height, MARKUP_EXPORT_EDGE),
              },
            ),
          );
        }
      },
      () => {
        if (mounted.current) setError("This image could not be opened for editing.");
      },
    );
    return () => {
      mounted.current = false;
    };
  }, [props.uri]);

  const layers = useMemo(
    () => paintLayers(activeStroke ? [...strokes, activeStroke] : strokes),
    [activeStroke, strokes],
  );
  const shownCrop = review ? crop : FULL_IMAGE_CROP;
  const viewWidth = size ? (shownCrop.right - shownCrop.left) * size.width : 0;
  const viewHeight = size ? (shownCrop.bottom - shownCrop.top) * size.height : 0;
  const stage = size ? fitImage({ width: viewWidth, height: viewHeight }, bounds) : null;

  const startPainting = ({ nativeEvent }: GestureResponderEvent) => {
    if (!stage || tool === "crop") return;
    touchOrigin.current = {
      x: nativeEvent.pageX - nativeEvent.locationX,
      y: nativeEvent.pageY - nativeEvent.locationY,
    };
    setActiveStroke({
      id: nextStrokeId.current++,
      tool,
      width: (tool === "paint" ? 16 : 28) / Math.min(stage.width, stage.height),
      points: [
        markupPoint(nativeEvent.locationX, nativeEvent.locationY, stage.width, stage.height),
      ],
    });
  };
  const movePaint = ({ nativeEvent }: GestureResponderEvent) => {
    const origin = touchOrigin.current;
    if (!origin || !stage) return;
    const next = markupPoint(
      nativeEvent.pageX - origin.x,
      nativeEvent.pageY - origin.y,
      stage.width,
      stage.height,
    );
    setActiveStroke((current) =>
      current ? { ...current, points: [...current.points, next] } : null,
    );
  };
  const stopPainting = () => {
    if (activeStroke) setStrokes((previous) => [...previous, activeStroke]);
    touchOrigin.current = null;
    setActiveStroke(null);
  };

  const attach = () => {
    if (!svg.current || !size || !imageReady || exporting) return;
    setExporting(true);
    setError("");
    const exportAt = (edge: number) => {
      const scale = Math.min(1, edge / Math.max(viewWidth, viewHeight));
      svg.current?.toDataURL(
        (base64) => {
          if (!mounted.current) return;
          const bytes = estimateBase64ByteSize(base64);
          if (bytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES && edge > 900) {
            exportAt(900);
            return;
          }
          try {
            if (bytes === 0 || bytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
              throw new Error("Could not attach the edited image.");
            }
            props.onAttach(base64, prompt);
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : "Could not attach the edited image.");
            setExporting(false);
          }
        },
        {
          width: Math.max(1, Math.round(viewWidth * scale)),
          height: Math.max(1, Math.round(viewHeight * scale)),
        },
      );
    };
    exportAt(1400);
  };

  const canEdit = !review && imageReady;
  return (
    <Modal
      visible
      animationType="none"
      presentationStyle="fullScreen"
      onRequestClose={props.onCancel}
    >
      <SafeAreaView className="flex-1 bg-black">
        <KeyboardAvoidingView
          className="flex-1"
          behavior={Platform.OS === "ios" ? "padding" : undefined}
        >
          <View className="min-h-0 flex-1 px-5 py-5">
            <View
              className="flex-1 items-center justify-center"
              onLayout={(event) => setBounds(event.nativeEvent.layout)}
            >
              {size && stage && stage.width > 0 && stage.height > 0 ? (
                <View
                  style={stage}
                  onStartShouldSetResponder={() => canEdit && tool !== "crop"}
                  onResponderGrant={startPainting}
                  onResponderMove={movePaint}
                  onResponderRelease={stopPainting}
                  onResponderTerminate={() => {
                    touchOrigin.current = null;
                    setActiveStroke(null);
                  }}
                >
                  <View pointerEvents="none" style={stage}>
                    <Svg
                      ref={svg}
                      width={stage.width}
                      height={stage.height}
                      viewBox={`${shownCrop.left * size.width} ${shownCrop.top * size.height} ${viewWidth} ${viewHeight}`}
                      preserveAspectRatio="none"
                    >
                      <SvgImage
                        href={{ uri: props.uri }}
                        width={size.width}
                        height={size.height}
                        preserveAspectRatio="none"
                        onLoad={() => setImageReady(true)}
                      />
                      <Defs>
                        {layers.map(
                          (layer) =>
                            layer.erase.length > 0 && (
                              <Mask
                                key={layer.id}
                                id={`ink${layer.id}`}
                                x={0}
                                y={0}
                                width={size.width}
                                height={size.height}
                                maskUnits="userSpaceOnUse"
                              >
                                <Rect width={size.width} height={size.height} fill="white" />
                                {layer.erase.map((stroke) => (
                                  <Path
                                    key={stroke.id}
                                    d={markupStrokePath(stroke, size.width, size.height)}
                                    fill="none"
                                    stroke="black"
                                    strokeWidth={stroke.width * Math.min(size.width, size.height)}
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                  />
                                ))}
                              </Mask>
                            ),
                        )}
                      </Defs>
                      {layers.map((layer) => (
                        <G
                          key={layer.id}
                          mask={layer.erase.length > 0 ? `url(#ink${layer.id})` : undefined}
                        >
                          {layer.paint.map((stroke) => (
                            <Path
                              key={stroke.id}
                              d={markupStrokePath(stroke, size.width, size.height)}
                              fill="none"
                              stroke={MARKUP_COLOR}
                              strokeOpacity={MARKUP_OPACITY}
                              strokeWidth={stroke.width * Math.min(size.width, size.height)}
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          ))}
                        </G>
                      ))}
                    </Svg>
                  </View>
                  {canEdit && (tool === "crop" || !isFullImageCrop(crop)) ? (
                    <View
                      pointerEvents={tool === "crop" ? "box-none" : "none"}
                      className="absolute inset-0"
                    >
                      <View
                        className="absolute inset-x-0 top-0 bg-black/55"
                        style={{ height: crop.top * stage.height }}
                      />
                      <View
                        className="absolute inset-x-0 bottom-0 bg-black/55"
                        style={{ height: (1 - crop.bottom) * stage.height }}
                      />
                      <View
                        className="absolute left-0 bg-black/55"
                        style={{
                          width: crop.left * stage.width,
                          top: crop.top * stage.height,
                          bottom: (1 - crop.bottom) * stage.height,
                        }}
                      />
                      <View
                        className="absolute right-0 bg-black/55"
                        style={{
                          width: (1 - crop.right) * stage.width,
                          top: crop.top * stage.height,
                          bottom: (1 - crop.bottom) * stage.height,
                        }}
                      />
                      <View
                        pointerEvents={tool === "crop" ? "box-none" : "none"}
                        className="absolute border border-white"
                        style={{
                          left: crop.left * stage.width,
                          right: (1 - crop.right) * stage.width,
                          top: crop.top * stage.height,
                          bottom: (1 - crop.bottom) * stage.height,
                        }}
                      >
                        {tool === "crop" &&
                          CROP_HANDLES.map((handle) => (
                            <View
                              key={handle}
                              accessible
                              accessibilityLabel={`Resize crop ${handle}`}
                              accessibilityRole="adjustable"
                              accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
                              onAccessibilityAction={(event) => {
                                const step =
                                  event.nativeEvent.actionName === "increment" ? 0.04 : -0.04;
                                setCrop((current) =>
                                  moveCropHandle(current, handle, {
                                    x: handle.includes("w") ? -step : step,
                                    y: handle.includes("n") ? -step : step,
                                  }),
                                );
                              }}
                              className="absolute items-center justify-center"
                              style={cropHandleStyle(handle)}
                              onStartShouldSetResponder={() => true}
                              onResponderGrant={(event) => {
                                drag.current = {
                                  crop,
                                  handle,
                                  x: event.nativeEvent.pageX,
                                  y: event.nativeEvent.pageY,
                                };
                              }}
                              onResponderMove={(event) => {
                                const start = drag.current;
                                if (!start) return;
                                setCrop(
                                  moveCropHandle(start.crop, start.handle, {
                                    x: (event.nativeEvent.pageX - start.x) / stage.width,
                                    y: (event.nativeEvent.pageY - start.y) / stage.height,
                                  }),
                                );
                              }}
                              onResponderRelease={() => {
                                drag.current = null;
                              }}
                              onResponderTerminate={() => {
                                drag.current = null;
                              }}
                            >
                              <View
                                pointerEvents="none"
                                className={
                                  handle.length === 2
                                    ? "size-2.5 rounded-full bg-white"
                                    : handle === "n" || handle === "s"
                                      ? "h-1 w-6 rounded-full bg-white"
                                      : "h-6 w-1 rounded-full bg-white"
                                }
                              />
                            </View>
                          ))}
                      </View>
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          </View>
          {error ? (
            <Text accessibilityRole="alert" className="px-4 text-center text-sm text-red-300">
              {error}
            </Text>
          ) : null}
          {review ? (
            <View className="mx-3 mb-3 gap-2 rounded-2xl border border-white/20 bg-white/10 p-3">
              <TextInput
                accessibilityLabel="Optional prompt"
                className="min-h-12 max-h-24 rounded-lg border border-white/20 bg-black px-3 py-2 text-base text-white"
                placeholder="Add a prompt (optional)"
                placeholderTextColor="#a3a3a3"
                value={prompt}
                onChangeText={setPrompt}
                multiline
              />
              <View className="flex-row justify-between gap-2">
                <Pressable
                  accessibilityRole="button"
                  className="min-h-11 justify-center px-3"
                  onPress={props.onCancel}
                >
                  <Text className="text-white">Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  className="min-h-11 justify-center rounded-xl bg-white px-3 disabled:opacity-50"
                  disabled={exporting || !imageReady}
                  onPress={attach}
                >
                  <Text className="text-black">{exporting ? "Adding…" : "Add to composer"}</Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <View className="mb-3 flex-row items-center gap-1 self-center rounded-2xl border border-white/20 bg-white/10 p-1.5">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Cancel markup"
                className="size-11 items-center justify-center"
                onPress={props.onCancel}
              >
                <IconX size={22} color="#fff" />
              </Pressable>
              {TOOLS.map(({ tool: value, label, Icon }) => (
                <Pressable
                  key={value}
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  accessibilityState={{ selected: tool === value }}
                  className={
                    tool === value
                      ? "size-11 items-center justify-center rounded-lg bg-white/20"
                      : "size-11 items-center justify-center"
                  }
                  onPress={() => {
                    if (value === "crop" && !isFullImageCrop(crop)) setCrop(FULL_IMAGE_CROP);
                    setTool(value);
                  }}
                >
                  <Icon size={21} color="#fff" />
                </Pressable>
              ))}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Confirm markup"
                className="size-11 items-center justify-center disabled:opacity-45"
                disabled={!size || !imageReady}
                onPress={() => setReview(true)}
              >
                <IconCheck size={22} color="#fff" />
              </Pressable>
            </View>
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}
