import { describe, expect, it } from "vite-plus/test";

import { composerImageDedupKey } from "./composerDrafts.ts";

describe("composerImageDedupKey", () => {
  it("identifies an image by its type, size and name", () => {
    const image = { mimeType: "image/png", sizeBytes: 123, name: "shot.png" };
    expect(composerImageDedupKey(image)).toBe("image/png\u0000123\u0000shot.png");
    expect(composerImageDedupKey({ ...image, sizeBytes: 124 })).not.toBe(
      composerImageDedupKey(image),
    );
  });
});
