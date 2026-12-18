import {
  annotatedImageName,
  CROP_HANDLES,
  type CropHandle,
  FULL_IMAGE_CROP,
  isFullImageCrop,
  MARKUP_COLOR,
  MARKUP_EXPORT_EDGE,
  MARKUP_OPACITY,
  markupPoint,
  type MarkupCrop,
  type MarkupStroke,
  type MarkupTool,
  moveCropHandle,
} from "@t3tools/client-runtime/state/image-markup";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import { CheckIcon, CropIcon, EraserIcon, PaintbrushIcon, XIcon } from "lucide-react";
import { type CSSProperties, type PointerEvent, useLayoutEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  useModalEscapeDismiss,
  useModalFocusTrap,
  useModalInertBackground,
} from "../ui/modalInert";
import { resolveVisualViewportTopInRectSpace } from "./mobileComposerViewport";

export type ImageMarkupAction = "attach" | "send";

export interface ImageMarkupProps {
  readonly src: string | null;
  readonly name: string;
  readonly loadFailed?: boolean;
  readonly onImageError?: () => void;
  readonly onCancel: () => void;
  readonly onDone: () => void;
  readonly onApply: (file: File, prompt: string, action: ImageMarkupAction) => void | Promise<void>;
}

const TOOLS = [
  { tool: "crop", label: "Crop", Icon: CropIcon },
  { tool: "paint", label: "Paint", Icon: PaintbrushIcon },
  { tool: "erase", label: "Erase", Icon: EraserIcon },
] as const satisfies readonly { tool: MarkupTool; label: string; Icon: typeof CropIcon }[];

const HANDLE_CLASSES: Record<CropHandle, string> = {
  nw: "left-0 top-0 -translate-x-1/2 -translate-y-1/2 cursor-nwse-resize",
  n: "inset-x-4 top-0 w-auto -translate-y-1/2 cursor-ns-resize",
  ne: "right-0 top-0 translate-x-1/2 -translate-y-1/2 cursor-nesw-resize",
  w: "inset-y-4 left-0 h-auto -translate-x-1/2 cursor-ew-resize",
  e: "inset-y-4 right-0 h-auto translate-x-1/2 cursor-ew-resize",
  sw: "bottom-0 left-0 -translate-x-1/2 translate-y-1/2 cursor-nesw-resize",
  s: "inset-x-4 bottom-0 w-auto translate-y-1/2 cursor-ns-resize",
  se: "bottom-0 right-0 translate-x-1/2 translate-y-1/2 cursor-nwse-resize",
};

type PaintStroke = Omit<MarkupStroke, "points"> & { points: { x: number; y: number }[] };
type ImageSize = { width: number; height: number };
type CropDrag = { handle: CropHandle; crop: MarkupCrop; x: number; y: number };

function drawInk(canvas: HTMLCanvasElement, strokes: readonly PaintStroke[]) {
  const context = canvas.getContext("2d");
  if (!context) return;
  const { width, height } = canvas;
  context.clearRect(0, 0, width, height);
  context.strokeStyle = MARKUP_COLOR;
  context.lineJoin = "round";
  context.lineCap = "round";
  for (const stroke of strokes) {
    const first = stroke.points[0];
    if (!first) continue;
    context.globalCompositeOperation = stroke.tool === "erase" ? "destination-out" : "source-over";
    context.globalAlpha = stroke.tool === "erase" ? 1 : MARKUP_OPACITY;
    context.lineWidth = stroke.width * Math.min(width, height);
    context.beginPath();
    context.moveTo(first.x * width, first.y * height);
    if (stroke.points.length === 1) context.lineTo(first.x * width + 0.01, first.y * height);
    for (const point of stroke.points.slice(1)) context.lineTo(point.x * width, point.y * height);
    context.stroke();
  }
}

function cropImage(
  image: HTMLImageElement,
  ink: HTMLCanvasElement,
  size: ImageSize,
  crop: MarkupCrop,
): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  const cropWidth = crop.right - crop.left;
  const cropHeight = crop.bottom - crop.top;
  canvas.width = Math.max(1, Math.round(cropWidth * size.width));
  canvas.height = Math.max(1, Math.round(cropHeight * size.height));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Image editing is unavailable.");
  context.drawImage(
    image,
    crop.left * image.naturalWidth,
    crop.top * image.naturalHeight,
    cropWidth * image.naturalWidth,
    cropHeight * image.naturalHeight,
    0,
    0,
    canvas.width,
    canvas.height,
  );
  context.drawImage(
    ink,
    crop.left * ink.width,
    crop.top * ink.height,
    cropWidth * ink.width,
    cropHeight * ink.height,
    0,
    0,
    canvas.width,
    canvas.height,
  );
  return canvas;
}

function encodeImage(canvas: HTMLCanvasElement, type: "image/png" | "image/jpeg"): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Could not export this image."))),
      type,
      0.87,
    );
  });
}

const DARKROOM_GHOST_BUTTON_CLASS =
  "text-white hover:bg-white/15 hover:text-white [:hover,[data-pressed]]:bg-white/15";

export function ChatImageMarkup({
  src,
  name,
  loadFailed,
  onImageError,
  onCancel,
  onDone,
  onApply,
}: ImageMarkupProps) {
  const root = useRef<HTMLDivElement>(null);
  const reviewForm = useRef<HTMLFormElement>(null);
  const applying = useRef(false);
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const ink = useRef<HTMLCanvasElement>(null);
  const strokes = useRef<PaintStroke[]>([]);
  const stroke = useRef<PaintStroke | null>(null);
  const drag = useRef<CropDrag | null>(null);
  const frame = useRef<number | null>(null);
  const [size, setSize] = useState<ImageSize | null>(null);
  const [tool, setTool] = useState<MarkupTool>("crop");
  const [crop, setCrop] = useState(FULL_IMAGE_CROP);
  const [review, setReview] = useState<{ file: File; url: string } | null>(null);
  useModalInertBackground();
  useModalFocusTrap(root);
  useModalEscapeDismiss(
    root,
    () => {
      if (review) setReview(null);
      else onCancel();
    },
    true,
  );
  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);
  const [sending, setSending] = useState(false);

  // Keep the preview and its prompt inside the visible area while iOS pans to the field.
  useLayoutEffect(() => {
    const element = root.current;
    const viewport = window.visualViewport;
    if (!element || !viewport) return;
    const update = () => {
      const top = resolveVisualViewportTopInRectSpace({
        visualViewportOffsetTop: viewport.offsetTop,
        documentTop: document.documentElement.getBoundingClientRect().top,
        scrollY: window.scrollY,
      });
      element.style.top = `${top}px`;
      element.style.height = `${viewport.height}px`;
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, []);
  useLayoutEffect(
    () => () => {
      if (frame.current !== null) window.cancelAnimationFrame(frame.current);
      if (ink.current) {
        ink.current.width = 0;
        ink.current.height = 0;
      }
    },
    [],
  );
  useLayoutEffect(() => {
    if (review) {
      reviewForm.current?.focus({ preventScroll: true });
      return () => URL.revokeObjectURL(review.url);
    }
  }, [review]);

  const applyMarkup = async (action: ImageMarkupAction) => {
    if (!review || applying.current) return;
    applying.current = true;
    setSending(action === "send");
    setError("");
    try {
      await onApply(review.file, prompt, action);
      if (root.current) onDone();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not submit this image.");
    } finally {
      applying.current = false;
      setSending(false);
    }
  };

  const redraw = () => {
    if (frame.current !== null) return;
    frame.current = window.requestAnimationFrame(() => {
      frame.current = null;
      if (ink.current) drawInk(ink.current, strokes.current);
    });
  };

  const startStroke = (event: PointerEvent<HTMLDivElement>) => {
    if (tool === "crop" || !event.isPrimary || event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = markupPoint(
      event.clientX - rect.left,
      event.clientY - rect.top,
      rect.width,
      rect.height,
    );
    const next = {
      tool,
      width: (tool === "paint" ? 16 : 28) / Math.min(rect.width, rect.height),
      points: [point],
    };
    stroke.current = next;
    strokes.current.push(next);
    redraw();
  };
  const moveStroke = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || !stroke.current) return;
    const rect = event.currentTarget.getBoundingClientRect();
    stroke.current.points.push(
      markupPoint(event.clientX - rect.left, event.clientY - rect.top, rect.width, rect.height),
    );
    redraw();
  };
  const moveHandle = (event: PointerEvent<HTMLButtonElement>) => {
    const start = drag.current;
    const rect = stage.current?.getBoundingClientRect();
    if (!event.isPrimary || !start || !rect) return;
    setCrop(
      moveCropHandle(start.crop, start.handle, {
        x: (event.clientX - start.x) / rect.width,
        y: (event.clientY - start.y) / rect.height,
      }),
    );
  };

  const confirm = async () => {
    if (exporting || !image.current || !ink.current || !size) return;
    setExporting(true);
    setError("");
    let output: HTMLCanvasElement | null = null;
    try {
      drawInk(ink.current, strokes.current);
      output = cropImage(image.current, ink.current, size, crop);
      let extension: "png" | "jpg" = "png";
      let blob = await encodeImage(output, "image/png");
      if (blob.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
        extension = "jpg";
        const context = output.getContext("2d");
        if (context) {
          context.globalCompositeOperation = "destination-over";
          context.fillStyle = "#fff";
          context.fillRect(0, 0, output.width, output.height);
        }
        blob = await encodeImage(output, "image/jpeg");
      }
      if (blob.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)
        throw new Error("This edit is too large to attach.");
      if (!root.current) return;
      const file = new File([blob], annotatedImageName(name, extension), { type: blob.type });
      setReview({ file, url: URL.createObjectURL(file) });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not export this image.");
    } finally {
      if (output) {
        output.width = 0;
        output.height = 0;
      }
      setExporting(false);
    }
  };

  return (
    <div
      ref={root}
      role="dialog"
      aria-modal="true"
      aria-label="Annotate image"
      className="dark fixed inset-x-0 top-0 z-[9000] flex h-[100dvh] flex-col overflow-hidden bg-black px-3 pt-safe pb-safe text-white [-webkit-app-region:no-drag]"
    >
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden px-4 py-5">
        {review ? (
          <img
            className="max-h-full max-w-full object-contain"
            src={review.url}
            alt={review.file.name}
          />
        ) : (
          <div className="flex size-full items-center justify-center [container-type:size]">
            {src ? (
              <div
                ref={stage}
                className={cn(
                  "relative touch-none",
                  size &&
                    "aspect-[var(--markup-aspect)] w-[min(100cqw,calc(100cqh*var(--markup-aspect)))]",
                )}
                style={
                  size
                    ? ({ "--markup-aspect": size.width / size.height } as CSSProperties)
                    : undefined
                }
                onPointerDown={startStroke}
                onPointerMove={moveStroke}
                onLostPointerCapture={() => {
                  stroke.current = null;
                }}
              >
                <img
                  ref={image}
                  src={src}
                  crossOrigin="anonymous"
                  alt={name}
                  draggable={false}
                  className={cn(
                    "pointer-events-none select-none",
                    size ? "size-full" : "invisible h-0",
                  )}
                  onError={() => {
                    setSize(null);
                    if (onImageError) onImageError();
                    else setError("This image could not be opened for editing.");
                  }}
                  onLoad={(event) => {
                    setError("");
                    const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
                    const scale = Math.min(1, MARKUP_EXPORT_EDGE / Math.max(width, height));
                    setSize({
                      width: Math.max(1, Math.round(width * scale)),
                      height: Math.max(1, Math.round(height * scale)),
                    });
                    redraw();
                  }}
                />
                {size && (
                  <canvas
                    ref={ink}
                    width={size.width}
                    height={size.height}
                    className="pointer-events-none absolute inset-0 size-full"
                  />
                )}
                {size && (tool === "crop" || !isFullImageCrop(crop)) && (
                  <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden>
                    <div
                      className="absolute border border-white shadow-[0_0_0_9999px_rgba(0,0,0,0.55)]"
                      style={{
                        inset: `${crop.top * 100}% ${(1 - crop.right) * 100}% ${(1 - crop.bottom) * 100}% ${crop.left * 100}%`,
                      }}
                    />
                  </div>
                )}
                {size && tool === "crop" && (
                  <div
                    className="pointer-events-none absolute"
                    style={{
                      inset: `${crop.top * 100}% ${(1 - crop.right) * 100}% ${(1 - crop.bottom) * 100}% ${crop.left * 100}%`,
                    }}
                  >
                    {CROP_HANDLES.map((handle) => (
                      <button
                        key={handle}
                        type="button"
                        aria-label={`Resize crop ${handle}`}
                        className={cn(
                          "pointer-events-auto absolute grid size-8 touch-none place-items-center",
                          HANDLE_CLASSES[handle],
                        )}
                        onPointerDown={(event) => {
                          if (!event.isPrimary || event.button !== 0) return;
                          event.currentTarget.setPointerCapture(event.pointerId);
                          drag.current = { handle, crop, x: event.clientX, y: event.clientY };
                        }}
                        onPointerMove={moveHandle}
                        onLostPointerCapture={() => {
                          drag.current = null;
                        }}
                        onKeyDown={(event) => {
                          const x =
                            Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft");
                          const y =
                            Number(event.key === "ArrowDown") - Number(event.key === "ArrowUp");
                          if (!x && !y) return;
                          event.preventDefault();
                          setCrop((current) =>
                            moveCropHandle(current, handle, { x: x * 0.02, y: y * 0.02 }),
                          );
                        }}
                      >
                        <span
                          className={cn(
                            "rounded-full bg-white shadow",
                            handle.length === 2
                              ? "size-2.5"
                              : handle === "n" || handle === "s"
                                ? "h-1 w-6"
                                : "h-6 w-1",
                          )}
                        />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        )}
      </div>
      {error || loadFailed ? (
        <p role="alert" className="shrink-0 text-center text-sm text-red-300">
          {error || "This image could not be opened for editing."}
        </p>
      ) : null}
      {review ? (
        <form
          ref={reviewForm}
          tabIndex={-1}
          aria-label="Image feedback"
          aria-keyshortcuts="Alt+Enter Meta+Enter"
          className="mx-auto mb-3 flex w-full max-w-xl shrink-0 flex-col gap-2 rounded-2xl border border-white/20 bg-white/10 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void applyMarkup("attach");
          }}
          onKeyDown={(event) => {
            if (
              event.defaultPrevented ||
              event.key !== "Enter" ||
              event.ctrlKey ||
              event.shiftKey ||
              (!event.altKey && !event.metaKey) ||
              event.nativeEvent.isComposing ||
              event.nativeEvent.keyCode === 229
            )
              return;
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) void applyMarkup("send");
          }}
        >
          <textarea
            aria-label="Optional prompt"
            placeholder="Add a prompt (optional)"
            value={prompt}
            readOnly={sending}
            onChange={(event) => setPrompt(event.target.value)}
            className="min-h-12 max-h-[25dvh] w-full resize-none rounded-lg border border-white/20 bg-black/45 px-3 py-2 text-base text-white placeholder:text-white/60 outline-none focus-visible:ring-2"
            rows={2}
          />
          <div className="flex items-center justify-between gap-2">
            <Button
              type="button"
              variant="ghost"
              className={DARKROOM_GHOST_BUTTON_CLASS}
              onClick={onCancel}
              disabled={sending}
            >
              Cancel
            </Button>
            <span className="hidden text-xs text-white/75 sm:block">
              Alt + Enter or ⌘ + Enter to send
            </span>
            <Button type="submit" disabled={sending}>
              {sending ? "Sending…" : "Add to composer"}
            </Button>
          </div>
        </form>
      ) : (
        <div
          role="group"
          aria-label="Image markup tools"
          className="mx-auto mb-3 flex shrink-0 items-center gap-1 rounded-2xl border border-white/20 bg-white/10 p-1.5"
        >
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className={DARKROOM_GHOST_BUTTON_CLASS}
            aria-label="Cancel markup"
            onClick={onCancel}
          >
            <XIcon className="text-current opacity-100" />
          </Button>
          {TOOLS.map(({ tool: value, label, Icon }) => (
            <Button
              key={value}
              type="button"
              size="icon"
              variant="ghost"
              className={cn(DARKROOM_GHOST_BUTTON_CLASS, tool === value && "bg-white/25")}
              title={label}
              aria-label={label}
              aria-pressed={tool === value}
              onClick={() => {
                if (value === "crop" && !isFullImageCrop(crop)) setCrop(FULL_IMAGE_CROP);
                setTool(value);
              }}
            >
              <Icon className="text-current opacity-100" />
            </Button>
          ))}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className={DARKROOM_GHOST_BUTTON_CLASS}
            aria-label="Confirm markup"
            disabled={!size || exporting}
            onClick={() => void confirm()}
          >
            <CheckIcon className="text-current opacity-100" />
          </Button>
        </div>
      )}
    </div>
  );
}
