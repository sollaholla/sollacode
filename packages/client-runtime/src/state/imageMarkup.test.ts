import { describe, expect, it } from "vite-plus/test";

import {
  appendImageFeedback,
  FULL_IMAGE_CROP,
  isFullImageCrop,
  moveCropHandle,
} from "./imageMarkup.ts";

describe("chat image markup", () => {
  it("can resize a crop from its edge and drag back out to the original bounds", () => {
    const crop = moveCropHandle(FULL_IMAGE_CROP, "e", { x: -0.3, y: 0.6 });
    expect(crop).toEqual({ ...FULL_IMAGE_CROP, right: 0.7 });
    expect(isFullImageCrop(moveCropHandle(crop, "e", { x: 0.5, y: 0 }))).toBe(true);
  });

  it("keeps both sides of a corner crop inside the image without collapsing it", () => {
    const crop = moveCropHandle(FULL_IMAGE_CROP, "nw", { x: 2, y: 2 });
    expect(crop).toEqual({ ...FULL_IMAGE_CROP, left: 0.975, top: 0.975 });
    expect(isFullImageCrop(moveCropHandle(crop, "nw", { x: -2, y: -2 }))).toBe(true);
  });

  it("adds optional feedback after the existing draft", () => {
    expect(appendImageFeedback("Existing draft", "  ")).toBe("Existing draft");
    expect(appendImageFeedback("Existing draft", " Change this. ")).toBe(
      "Existing draft\n\nChange this.",
    );
  });
});
