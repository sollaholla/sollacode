import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  MODEL_MAX_IMAGE_EDGE,
  SEND_IMAGE_MAX_BYTES,
  SEND_IMAGE_PAYLOAD_LIMIT_BYTES,
  SEND_IMAGE_TARGET_BYTES,
  SendImagePreparationError,
  prepareImageAttachmentsForSend,
  prepareImageForSend,
} from "./sendImageCompression";

const originalCreateImageBitmap = globalThis.createImageBitmap;
const originalOffscreenCanvas = globalThis.OffscreenCanvas;

function makeFile(sizeBytes: number, type = "image/jpeg", name = "photo.jpg"): File {
  return new File([new Uint8Array(sizeBytes).fill(7)], name, { type });
}

function stubCanvasPipeline(
  sizeForEncoding: (input: {
    readonly type: string;
    readonly quality: number;
    readonly width: number;
  }) => number,
  options?: {
    readonly supportsWebp?: boolean;
    /** The pixels read back: opaque, transparent, or (when omitted) unreadable. */
    readonly pixels?: "opaque" | "transparent";
    readonly bitmap?: { readonly width: number; readonly height: number };
  },
) {
  const close = vi.fn();
  const fillRect = vi.fn();
  const drawImage = vi.fn();
  const encodings: Array<{ type: string; quality: number; width: number }> = [];
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ ...(options?.bitmap ?? { width: 6000, height: 4000 }), close })),
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        const pixels = options?.pixels;
        const width = this.width;
        const height = this.height;
        return {
          fillStyle: "",
          fillRect,
          drawImage,
          ...(pixels
            ? {
                getImageData: () => {
                  const data = new Uint8ClampedArray(width * height * 4).fill(255);
                  if (pixels === "transparent") data[data.length - 1] = 0;
                  return { data };
                },
              }
            : {}),
        };
      }
      async convertToBlob({ type, quality }: { type: string; quality: number }) {
        encodings.push({ type, quality, width: this.width });
        if (type === "image/webp" && options?.supportsWebp === false) {
          return new Blob([new Uint8Array(16)], { type: "image/png" });
        }
        return new Blob([new Uint8Array(sizeForEncoding({ type, quality, width: this.width }))], {
          type,
        });
      }
    },
  );
  return { close, drawImage, encodings, fillRect };
}

afterEach(() => {
  vi.unstubAllGlobals();
  globalThis.createImageBitmap = originalCreateImageBitmap;
  globalThis.OffscreenCanvas = originalOffscreenCanvas;
});

describe("prepareImageForSend", () => {
  it("keeps an image at the highest valid byte count without decoding it", async () => {
    const bitmap = vi.fn();
    vi.stubGlobal("createImageBitmap", bitmap);

    const result = await prepareImageForSend(makeFile(SEND_IMAGE_MAX_BYTES));

    expect(result.ok).toBe(true);
    expect(result.ok && result.image.sizeBytes).toBe(SEND_IMAGE_PAYLOAD_LIMIT_BYTES - 1);
    expect(result.ok && result.image.recompressed).toBe(false);
    expect(bitmap).not.toHaveBeenCalled();
  });

  it("does not admit an exact 2 MiB encoding and continues until strictly below it", async () => {
    const { encodings } = stubCanvasPipeline(({ quality }) =>
      quality === 0.85 ? SEND_IMAGE_PAYLOAD_LIMIT_BYTES : SEND_IMAGE_MAX_BYTES,
    );

    const result = await prepareImageForSend(
      makeFile(SEND_IMAGE_PAYLOAD_LIMIT_BYTES, "image/jpeg"),
    );

    expect(result.ok).toBe(true);
    expect(result.ok && result.image.sizeBytes).toBe(SEND_IMAGE_MAX_BYTES);
    expect(result.ok && result.image.sizeBytes).toBeLessThan(SEND_IMAGE_PAYLOAD_LIMIT_BYTES);
    expect(encodings.map(({ quality }) => quality).slice(0, 2)).toEqual([0.85, 0.8]);
  });

  it("lowers the quality before the size to land near the target", async () => {
    const { encodings } = stubCanvasPipeline(({ quality, width }) =>
      width === MODEL_MAX_IMAGE_EDGE && quality <= 0.65 ? 590_000 : 900_000,
    );

    const result = await prepareImageForSend(makeFile(5_000_000, "image/jpeg"));

    expect(result.ok && result.image.sizeBytes).toBe(590_000);
    expect(encodings.map(({ quality }) => quality)).toEqual([0.85, 0.8, 0.75, 0.7, 0.65]);
    expect(new Set(encodings.map(({ width }) => width))).toEqual(new Set([MODEL_MAX_IMAGE_EDGE]));
  });

  it("takes one step smaller when no quality reaches the target, then the smallest that fits", async () => {
    const { encodings } = stubCanvasPipeline(({ quality, width }) =>
      width < MODEL_MAX_IMAGE_EDGE ? 700_000 + quality * 100_000 : 1_500_000,
    );

    const result = await prepareImageForSend(makeFile(5_000_000, "image/jpeg"));

    // Nothing reached the target: the smallest under the ceiling is sent,
    // not something shrunk until text is unreadable.
    expect(result.ok && result.image.sizeBytes).toBe(760_000);
    expect(Math.min(...encodings.map(({ width }) => width))).toBe(
      Math.floor(MODEL_MAX_IMAGE_EDGE * 0.75),
    );
  });

  it("sends an opaque screenshot PNG as JPEG, and one with transparency as WebP", async () => {
    const opaque = stubCanvasPipeline(() => 400_000, {
      pixels: "opaque",
      bitmap: { width: 1179, height: 2556 },
    });
    const screenshot = await prepareImageForSend(makeFile(1_900_000, "image/png", "IMG_0001.PNG"));
    expect(screenshot.ok && screenshot.image).toMatchObject({
      name: "IMG_0001.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 400_000,
    });
    expect(opaque.fillRect).toHaveBeenCalled();
    expect(opaque.encodings[0]?.width).toBe(Math.round(1179 * (MODEL_MAX_IMAGE_EDGE / 2556)));

    vi.unstubAllGlobals();
    const clear = stubCanvasPipeline(() => 400_000, { pixels: "transparent" });
    const overlay = await prepareImageForSend(makeFile(3_000_000, "image/png", "overlay.png"));
    expect(overlay.ok && overlay.image.mimeType).toBe("image/webp");
    expect(clear.fillRect).not.toHaveBeenCalled();
  });

  it("re-encodes an in-spec image above the target, and leaves one below it alone", async () => {
    const { encodings } = stubCanvasPipeline(() => 300_000, {
      pixels: "opaque",
      bitmap: { width: 1200, height: 800 },
    });

    const large = await prepareImageForSend(makeFile(1_500_000, "image/png", "render.png"));
    expect(large.ok && large.image).toMatchObject({ mimeType: "image/jpeg", sizeBytes: 300_000 });

    const encoded = encodings.length;
    const small = await prepareImageForSend(
      makeFile(SEND_IMAGE_TARGET_BYTES, "image/png", "small.png"),
    );
    expect(small.ok && small.image.recompressed).toBe(false);
    expect(encodings.length).toBe(encoded);
  });

  it("sends a GIF within the limits as it is, keeping its motion", async () => {
    const { encodings } = stubCanvasPipeline(() => 100_000, {
      bitmap: { width: 480, height: 270 },
    });

    const result = await prepareImageForSend(makeFile(1_500_000, "image/gif", "loop.gif"));

    expect(result.ok && result.image.recompressed).toBe(false);
    expect(encodings).toEqual([]);
  });

  it("compresses an oversized JPEG, applies orientation at decode, and updates its payload", async () => {
    const { close, fillRect } = stubCanvasPipeline(() => 700_000);

    const result = await prepareImageForSend(makeFile(12_000_000, "image/jpeg", "camera.JPG"));

    expect(result.ok).toBe(true);
    expect(result.ok && result.image).toMatchObject({
      name: "camera.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 700_000,
      recompressed: true,
    });
    expect(globalThis.createImageBitmap).toHaveBeenCalledWith(expect.any(File), {
      imageOrientation: "from-image",
    });
    expect(fillRect).toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it("preserves alpha-capable PNG input by encoding WebP without a matte", async () => {
    const { fillRect, encodings } = stubCanvasPipeline(() => 650_000);

    const result = await prepareImageForSend(makeFile(7_000_000, "image/png", "transparent.png"));

    expect(result.ok).toBe(true);
    expect(result.ok && result.image.mimeType).toBe("image/webp");
    expect(result.ok && result.image.name).toBe("transparent.webp");
    expect(fillRect).not.toHaveBeenCalled();
    expect(encodings[0]?.type).toBe("image/webp");
  });

  it("falls back to PNG when WebP is unavailable so alpha is not flattened", async () => {
    const { fillRect, encodings } = stubCanvasPipeline(() => 500_000, {
      supportsWebp: false,
    });

    const result = await prepareImageForSend(makeFile(5_000_000, "image/png", "overlay.png"));

    expect(result.ok).toBe(true);
    expect(result.ok && result.image.mimeType).toBe("image/png");
    expect(encodings.some(({ type }) => type === "image/png")).toBe(true);
    expect(fillRect).not.toHaveBeenCalled();
  });

  it("downscales iteratively and reports too-large when no valid payload can be produced", async () => {
    const { encodings, close } = stubCanvasPipeline(() => 3_000_000);

    const result = await prepareImageForSend(makeFile(8_000_000, "image/jpeg"));

    expect(result).toEqual({ ok: false, reason: "too-large" });
    expect(new Set(encodings.map(({ width }) => width)).size).toBeGreaterThan(1);
    expect(close).toHaveBeenCalled();
  });
});

describe("prepareImageAttachmentsForSend", () => {
  it("applies the same final gate to every attachment and preserves order", async () => {
    stubCanvasPipeline(() => 400_000);

    const images = await prepareImageAttachmentsForSend([
      { name: "upload.jpg", file: makeFile(3_000_000, "image/jpeg", "upload.jpg") },
      { name: "paste.png", file: makeFile(4_000_000, "image/png", "paste.png") },
      { name: "drop.jpg", file: makeFile(5_000_000, "image/jpeg", "drop.jpg") },
    ]);

    expect(images.map(({ name }) => name)).toEqual(["upload.jpg", "paste.webp", "drop.jpg"]);
    expect(images.every(({ sizeBytes }) => sizeBytes < SEND_IMAGE_PAYLOAD_LIMIT_BYTES)).toBe(true);
  });

  it("fails the whole send with a user-facing error instead of returning an oversized image", async () => {
    stubCanvasPipeline(() => 4_000_000);

    await expect(
      prepareImageAttachmentsForSend([
        { name: "cannot-fit.png", file: makeFile(8_000_000, "image/png", "cannot-fit.png") },
      ]),
    ).rejects.toEqual(
      new SendImagePreparationError(
        "Image 'cannot-fit.png' could not be compressed below 2 MiB. It was not sent.",
      ),
    );
  });
});

describe("model pixel spec", () => {
  it("downscales a huge-pixel image even when its bytes already fit", async () => {
    // The reported failure: a screenshot with an enormous pixel count that
    // happened to compress under the byte ceiling took the untouched fast
    // path and was refused several hops later as "too large".
    const stubs = stubCanvasPipeline(() => 1024);
    const small = makeFile(64 * 1024, "image/png", "screenshot.png");

    const result = await prepareImageForSend(small);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.image.recompressed).toBe(true);
    // 6000x4000 stub bitmap must come back within the model's long edge.
    expect(stubs.encodings[0]?.width).toBeLessThanOrEqual(MODEL_MAX_IMAGE_EDGE);
  });

  it("still forwards a small image that is already within spec untouched", async () => {
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 800, height: 600, close: vi.fn() })),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(
          public width: number,
          public height: number,
        ) {}
        getContext() {
          return { fillStyle: "", fillRect: vi.fn(), drawImage: vi.fn() };
        }
        async convertToBlob() {
          throw new Error("must not re-encode an image that is already in spec");
        }
      },
    );

    const result = await prepareImageForSend(makeFile(32 * 1024, "image/png", "small.png"));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.image.recompressed).toBe(false);
  });
});

describe("HEIC/HEIF attachments", () => {
  it("converts an oversized HEIC attachment via fallback when Chromium cannot decode it", async () => {
    const close = vi.fn();
    const convertHeic = vi.fn(async (source: File) => ({
      ok: true as const,
      file: makeFile(380_000, "image/jpeg", source.name.replace(/\.heic$/i, ".jpg")),
    }));

    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async (blob: Blob) => {
        if (blob instanceof File && blob.type === "image/heic") {
          throw new DOMException("The source image could not be decoded.", "EncodingError");
        }
        return { width: 1200, height: 900, close };
      }),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(
          public width: number,
          public height: number,
        ) {}
        getContext() {
          return { fillStyle: "", fillRect: vi.fn(), drawImage: vi.fn() };
        }
        async convertToBlob({ type }: { type: string }) {
          return new Blob([new Uint8Array(300_000)], { type });
        }
      },
    );

    const images = await prepareImageAttachmentsForSend(
      [
        {
          name: "01E73460-0C18-456D-8497-F3B99B3EDB5E.heic",
          file: makeFile(4_200_000, "image/heic", "01E73460-0C18-456D-8497-F3B99B3EDB5E.heic"),
        },
      ],
      { convertHeic },
    );

    expect(convertHeic).toHaveBeenCalledTimes(1);
    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({
      name: "01E73460-0C18-456D-8497-F3B99B3EDB5E.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 380_000,
      recompressed: true,
    });
    expect(images[0]?.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
  });

  it("converts a small untyped .heif file to JPEG instead of forwarding raw HEIF", async () => {
    const convertHeic = vi.fn(async () => ({
      ok: true as const,
      file: makeFile(120_000, "image/jpeg", "apple-photo.jpg"),
    }));
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async (blob: Blob) => {
        if (blob instanceof File && blob.name.endsWith(".heif")) {
          throw new Error("unsupported format");
        }
        return { width: 800, height: 600, close: vi.fn() };
      }),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(
          public width: number,
          public height: number,
        ) {}
        getContext() {
          return { fillStyle: "", fillRect: vi.fn(), drawImage: vi.fn() };
        }
        async convertToBlob({ type }: { type: string }) {
          return new Blob([new Uint8Array(120_000)], { type });
        }
      },
    );

    const result = await prepareImageForSend(
      makeFile(180_000, "", "apple-photo.heif"),
      SEND_IMAGE_MAX_BYTES,
      { convertHeic },
    );

    expect(convertHeic).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.image.mimeType).toBe("image/jpeg");
    expect(result.image.name).toBe("apple-photo.jpg");
    expect(result.image.recompressed).toBe(true);
  });

  it("re-encodes natively decoded HEIC (Safari) to JPEG rather than sending raw HEIC", async () => {
    stubCanvasPipeline(() => 250_000, { bitmap: { width: 1000, height: 750 } });

    const result = await prepareImageForSend(makeFile(200_000, "image/heic", "safari.heic"));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.image.mimeType).toBe("image/jpeg");
    expect(result.image.name).toBe("safari.jpg");
    expect(result.image.recompressed).toBe(true);
  });

  it("rejects genuinely corrupt HEIC files with a clear unreadable error even when small", async () => {
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => {
        throw new Error("decode failed");
      }),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(
          public width: number,
          public height: number,
        ) {}
        getContext() {
          return null;
        }
      },
    );

    await expect(
      prepareImageAttachmentsForSend(
        [{ name: "corrupt.heic", file: makeFile(4_096, "image/heic", "corrupt.heic") }],
        { convertHeic: async () => ({ ok: false, reason: "unreadable" }) },
      ),
    ).rejects.toEqual(
      new SendImagePreparationError(
        "Image 'corrupt.heic' could not be read or decoded. It was not sent.",
      ),
    );

    await expect(
      prepareImageAttachmentsForSend(
        [{ name: "massive.heic", file: makeFile(4_096, "image/heic", "massive.heic") }],
        { convertHeic: async () => ({ ok: false, reason: "input-too-large" }) },
      ),
    ).rejects.toEqual(
      new SendImagePreparationError(
        "Image 'massive.heic' exceeds the 25 MiB limit. It was not sent.",
      ),
    );
  });
});
