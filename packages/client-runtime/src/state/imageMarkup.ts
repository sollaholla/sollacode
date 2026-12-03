export type MarkupPoint = { readonly x: number; readonly y: number };
export type MarkupCrop = {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
};
export type CropHandle = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se";
export type MarkupTool = "crop" | "paint" | "erase";
export type MarkupStroke = {
  readonly tool: "paint" | "erase";
  readonly width: number;
  readonly points: readonly MarkupPoint[];
};
export const FULL_IMAGE_CROP: MarkupCrop = { left: 0, top: 0, right: 1, bottom: 1 };
export const CROP_HANDLES: readonly CropHandle[] = ["nw", "n", "ne", "w", "e", "sw", "s", "se"];
export const MARKUP_COLOR = "#ff496c";
export const MARKUP_OPACITY = 0.65;
export const MARKUP_EXPORT_EDGE = 1600;

function clamp(value: number, min = 0, max = 1): number {
  return Math.min(max, Math.max(min, value));
}

export function markupPoint(x: number, y: number, width: number, height: number): MarkupPoint {
  return { x: clamp(x / Math.max(1, width)), y: clamp(y / Math.max(1, height)) };
}

export function moveCropHandle(
  crop: MarkupCrop,
  handle: CropHandle,
  delta: MarkupPoint,
): MarkupCrop {
  const minimum = 0.025;
  return {
    left: handle.includes("w") ? clamp(crop.left + delta.x, 0, crop.right - minimum) : crop.left,
    right: handle.includes("e") ? clamp(crop.right + delta.x, crop.left + minimum) : crop.right,
    top: handle.includes("n") ? clamp(crop.top + delta.y, 0, crop.bottom - minimum) : crop.top,
    bottom: handle.includes("s") ? clamp(crop.bottom + delta.y, crop.top + minimum) : crop.bottom,
  };
}

export function isFullImageCrop(crop: MarkupCrop): boolean {
  return crop.left === 0 && crop.top === 0 && crop.right === 1 && crop.bottom === 1;
}

export function markupStrokePath(stroke: MarkupStroke, width: number, height: number): string {
  const coordinates = stroke.points.map(({ x, y }) => `${x * width} ${y * height}`);
  if (coordinates.length === 0) return "";
  const start = coordinates[0]!;
  // A stationary press makes a round dot with a round line cap.
  const end =
    coordinates.length > 1
      ? coordinates.slice(1).join(" L")
      : `${stroke.points[0]!.x * width + 0.01} ${stroke.points[0]!.y * height}`;
  return `M${start} L${end}`;
}

export function annotatedImageName(original: string, extension: "jpg" | "png"): string {
  const base =
    original
      .split(/[/\\]/u)
      .at(-1)
      ?.replace(/\.[^.]+$/u, "")
      .trim() || "image";
  return `${base.slice(0, 180)}-annotated.${extension}`;
}

export function appendImageFeedback(current: string, prompt: string): string {
  const feedback = prompt.trim();
  return feedback ? [current, feedback].filter(Boolean).join("\n\n") : current;
}
