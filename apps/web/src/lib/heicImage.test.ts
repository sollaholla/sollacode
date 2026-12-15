// @vitest-environment happy-dom

import { IMAGE_CONVERT_MAX_INPUT_BYTES, IMAGE_CONVERT_ROUTE_PATH } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  convertHeicImageFile,
  convertedHeicJpegName,
  isHeicImageFile,
  isSupportedImageFile,
} from "./heicImage";

const originalCreateImageBitmap = globalThis.createImageBitmap;
const originalOffscreenCanvas = globalThis.OffscreenCanvas;

function makeJpegBytes(): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
}

afterEach(() => {
  vi.unstubAllGlobals();
  globalThis.createImageBitmap = originalCreateImageBitmap;
  globalThis.OffscreenCanvas = originalOffscreenCanvas;
});

describe("heicImage helpers", () => {
  it("recognizes HEIC/HEIF files with explicit, empty, or octet-stream MIME types", () => {
    expect(isHeicImageFile(new File(["x"], "IMG_0001.heic", { type: "image/heic" }))).toBe(true);
    expect(isHeicImageFile(new File(["x"], "IMG_0002.HEIF", { type: "image/heif" }))).toBe(true);
    expect(isHeicImageFile(new File(["x"], "burst.heic", { type: "image/heic-sequence" }))).toBe(
      true,
    );
    expect(isHeicImageFile(new File(["x"], "export.heic", { type: "" }))).toBe(true);
    expect(
      isHeicImageFile(new File(["x"], "export.heif", { type: "application/octet-stream" })),
    ).toBe(true);
    expect(isHeicImageFile(new File(["x"], "photo.jpg", { type: "image/jpeg" }))).toBe(false);
    expect(isHeicImageFile(new File(["x"], "notes.txt", { type: "text/plain" }))).toBe(false);
  });

  it("treats untyped .heic/.heif files as supported image files", () => {
    expect(isSupportedImageFile(new File(["x"], "photo.heic", { type: "" }))).toBe(true);
    expect(isSupportedImageFile(new File(["x"], "photo.heif", { type: "" }))).toBe(true);
    expect(isSupportedImageFile(new File(["x"], "photo.png", { type: "image/png" }))).toBe(true);
    expect(isSupportedImageFile(new File(["x"], "notes.md", { type: "" }))).toBe(false);
  });

  it("rewrites .heic/.heif filenames to .jpg", () => {
    expect(convertedHeicJpegName("01E73460.heic")).toBe("01E73460.jpg");
    expect(convertedHeicJpegName("FullSizeRender.HEIF")).toBe("FullSizeRender.jpg");
    expect(convertedHeicJpegName("clipboard")).toBe("clipboard.jpg");
  });
});

describe("convertHeicImageFile", () => {
  it("uses native browser decoding when available without calling the server", async () => {
    const close = vi.fn();
    const fetchImpl = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 2000, height: 1000, close })),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(
          public width: number,
          public height: number,
        ) {}
        getContext() {
          return {
            fillStyle: "",
            fillRect: vi.fn(),
            drawImage: vi.fn(),
          };
        }
        async convertToBlob({ type }: { type: string }) {
          return new Blob([makeJpegBytes()], { type });
        }
      },
    );

    const file = new File([new Uint8Array([1, 2, 3, 4])], "safari-photo.heic", {
      type: "image/heic",
    });
    const result = await convertHeicImageFile(file, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.file.name).toBe("safari-photo.jpg");
    expect(result.file.type).toBe("image/jpeg");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it("falls back to the server conversion route when browser decoding fails (Chromium/Electron)", async () => {
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => {
        throw new DOMException("The source image could not be decoded.", "EncodingError");
      }),
    );
    const jpegBytes = makeJpegBytes();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      expect(url).toContain(IMAGE_CONVERT_ROUTE_PATH);
      expect(url).toContain("name=IMG_4021.heic");
      expect(init?.method).toBe("POST");
      const headers = init?.headers as Record<string, string> | undefined;
      expect(headers?.["Content-Type"]).toBe("image/heic");
      return new Response(jpegBytes, {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    });

    const file = new File([new Uint8Array(64).fill(3)], "IMG_4021.heic", { type: "image/heic" });
    const result = await convertHeicImageFile(file, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.file.name).toBe("IMG_4021.jpg");
    expect(result.file.type).toBe("image/jpeg");
    expect(result.file.size).toBe(jpegBytes.byteLength);
  });

  it("normalizes image/x-heic and image/x-heif to canonical Content-Type before POSTing", async () => {
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => {
        throw new Error("cannot decode");
      }),
    );
    const seenContentTypes: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      seenContentTypes.push(headers?.["Content-Type"] ?? "");
      return new Response(makeJpegBytes(), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    });

    const xHeic = await convertHeicImageFile(
      new File([new Uint8Array(16).fill(1)], "photo.heic", { type: "image/x-heic" }),
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    const xHeif = await convertHeicImageFile(
      new File([new Uint8Array(16).fill(1)], "photo.heif", { type: "image/x-heif-sequence" }),
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );

    expect(xHeic.ok).toBe(true);
    expect(xHeif.ok).toBe(true);
    expect(seenContentTypes).toEqual(["image/heic", "image/heif"]);
  });

  it("surfaces unreadable on 422 corrupt HEIC, empty files, or non-JPEG responses", async () => {
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => {
        throw new Error("cannot decode");
      }),
    );

    const emptyResult = await convertHeicImageFile(
      new File([], "empty.heic", { type: "image/heic" }),
    );
    expect(emptyResult).toEqual({ ok: false, reason: "unreadable" });

    const corruptResult = await convertHeicImageFile(
      new File([new Uint8Array([1, 2, 3])], "corrupt.heic", { type: "image/heic" }),
      {
        fetchImpl: vi.fn(
          async () => new Response("Could not decode", { status: 422 }),
        ) as unknown as typeof fetch,
      },
    );
    expect(corruptResult).toEqual({ ok: false, reason: "unreadable" });

    const badPayloadResult = await convertHeicImageFile(
      new File([new Uint8Array([1, 2, 3])], "weird.heic", { type: "image/heic" }),
      {
        fetchImpl: vi.fn(
          async () => new Response("not-a-jpeg", { status: 200 }),
        ) as unknown as typeof fetch,
      },
    );
    expect(badPayloadResult).toEqual({ ok: false, reason: "unreadable" });
  });

  it("surfaces too-large on > 25 MiB inputs or HTTP 413 responses and respects AbortSignal", async () => {
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => {
        throw new Error("cannot decode");
      }),
    );

    const oversized = {
      name: "massive.heic",
      type: "image/heic",
      size: IMAGE_CONVERT_MAX_INPUT_BYTES + 1,
    } as File;
    const fetchImpl = vi.fn();
    expect(
      await convertHeicImageFile(oversized, { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).toEqual({ ok: false, reason: "input-too-large" });
    expect(fetchImpl).not.toHaveBeenCalled();

    const http413InputLimit = await convertHeicImageFile(
      new File([new Uint8Array([1, 2, 3])], "huge.heic", { type: "image/heic" }),
      {
        fetchImpl: vi.fn(
          async () => new Response("Image exceeds the 25 MiB conversion limit.", { status: 413 }),
        ) as unknown as typeof fetch,
      },
    );
    expect(http413InputLimit).toEqual({ ok: false, reason: "input-too-large" });

    const http413OutputLimit = await convertHeicImageFile(
      new File([new Uint8Array([1, 2, 3])], "huge.heic", { type: "image/heic" }),
      {
        fetchImpl: vi.fn(
          async () =>
            new Response("Image 'huge.heic' could not be compressed below 2 MiB.", { status: 413 }),
        ) as unknown as typeof fetch,
      },
    );
    expect(http413OutputLimit).toEqual({ ok: false, reason: "too-large" });

    const controller = new AbortController();
    controller.abort();
    const aborted = await convertHeicImageFile(
      new File([new Uint8Array([1, 2, 3])], "cancelled.heic", { type: "image/heic" }),
      { signal: controller.signal },
    );
    expect(aborted).toEqual({ ok: false, reason: "aborted" });
  });
});
