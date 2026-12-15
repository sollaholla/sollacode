import { describe, expect, it } from "vite-plus/test";

import { HEIC_FIXTURE_BASE64 } from "./modelImageCompatibility.test-fixture.ts";
import {
  isHeicImageBytes,
  ModelImageConversionError,
  prepareModelCompatibleImage,
  UnsupportedModelImageTypeError,
} from "./modelImageCompatibility.ts";

describe("prepareModelCompatibleImage", () => {
  it("converts HEIC uploads to model-compatible JPEG bytes and names", async () => {
    const converted = await prepareModelCompatibleImage({
      bytes: Buffer.from(HEIC_FIXTURE_BASE64, "base64"),
      mimeType: "image/heic",
      name: "FullSizeRender.heic",
      maxOutputBytes: 2 * 1024 * 1024,
    });

    expect(converted.converted).toBe(true);
    expect(converted.mimeType).toBe("image/jpeg");
    expect(converted.name).toBe("FullSizeRender.jpg");
    expect(Array.from(converted.bytes.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
  });

  it("converts HEIF uploads with maxDimension and octet-stream/empty MIME types", async () => {
    const converted = await prepareModelCompatibleImage({
      bytes: Buffer.from(HEIC_FIXTURE_BASE64, "base64"),
      mimeType: "application/octet-stream",
      name: "AppleExport.HEIF",
      maxOutputBytes: 2 * 1024 * 1024,
      maxDimension: 1568,
    });

    expect(converted.converted).toBe(true);
    expect(converted.mimeType).toBe("image/jpeg");
    expect(converted.name).toBe("AppleExport.jpg");
    expect(Array.from(converted.bytes.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
  });

  it("converts HEIC via the cross-platform heic-convert worker on non-macOS hosts", async () => {
    const converted = await prepareModelCompatibleImage({
      bytes: Buffer.from(HEIC_FIXTURE_BASE64, "base64"),
      mimeType: "image/heic",
      name: "LinuxHostPhoto.heic",
      maxOutputBytes: 2 * 1024 * 1024,
      maxDimension: 1568,
      platform: "linux",
    });

    expect(converted.converted).toBe(true);
    expect(converted.mimeType).toBe("image/jpeg");
    expect(converted.name).toBe("LinuxHostPhoto.jpg");
    expect(Array.from(converted.bytes.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
  });

  it("converts image/x-heic and image/x-heif MIME variants to JPEG", async () => {
    const heicBytes = Buffer.from(HEIC_FIXTURE_BASE64, "base64");
    const xHeic = await prepareModelCompatibleImage({
      bytes: heicBytes,
      mimeType: "image/x-heic",
      name: "legacy.heic",
      maxOutputBytes: 2 * 1024 * 1024,
    });
    expect(xHeic.converted).toBe(true);
    expect(xHeic.mimeType).toBe("image/jpeg");
    expect(xHeic.name).toBe("legacy.jpg");
    expect(Array.from(xHeic.bytes.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);

    const xHeif = await prepareModelCompatibleImage({
      bytes: heicBytes,
      mimeType: "image/x-heif",
      name: "legacy.heif",
      maxOutputBytes: 2 * 1024 * 1024,
    });
    expect(xHeif.converted).toBe(true);
    expect(xHeif.mimeType).toBe("image/jpeg");
    expect(xHeif.name).toBe("legacy.jpg");
    expect(Array.from(xHeif.bytes.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
  });

  it("rejects non-HEIC files (such as PDF) disguised as image/heic before invoking sips", async () => {
    const minimalPdf = Buffer.from(
      "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 612 792]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n190\n%%EOF\n",
      "utf8",
    );
    await expect(
      prepareModelCompatibleImage({
        bytes: minimalPdf,
        mimeType: "image/heic",
        name: "disguised.heic",
        maxOutputBytes: 2 * 1024 * 1024,
      }),
    ).rejects.toBeInstanceOf(ModelImageConversionError);
  });

  it("rejects genuinely corrupt HEIC payloads with ModelImageConversionError", async () => {
    await expect(
      prepareModelCompatibleImage({
        bytes: Buffer.from("not-a-valid-heic-payload"),
        mimeType: "image/heic",
        name: "corrupt.heic",
        maxOutputBytes: 2 * 1024 * 1024,
      }),
    ).rejects.toBeInstanceOf(ModelImageConversionError);
  });

  it("rejects empty HEIC payloads with ModelImageConversionError", async () => {
    await expect(
      prepareModelCompatibleImage({
        bytes: new Uint8Array(0),
        mimeType: "image/heic",
        name: "empty.heic",
        maxOutputBytes: 2 * 1024 * 1024,
      }),
    ).rejects.toBeInstanceOf(ModelImageConversionError);
  });

  it("detects HEIC/HEIF ISO BMFF containers by magic bytes", () => {
    const heicBytes = Buffer.from(HEIC_FIXTURE_BASE64, "base64");
    expect(isHeicImageBytes(heicBytes)).toBe(true);
    expect(isHeicImageBytes(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))).toBe(false);
    expect(isHeicImageBytes(Buffer.from("%PDF-1.4\n1 0 obj"))).toBe(false);
    expect(isHeicImageBytes(Buffer.from("plain text"))).toBe(false);
  });

  it("leaves already-compatible images unchanged", async () => {
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
    const prepared = await prepareModelCompatibleImage({
      bytes,
      mimeType: "image/png",
      name: "diagram.png",
      maxOutputBytes: 2 * 1024 * 1024,
    });

    expect(prepared).toEqual({
      bytes,
      mimeType: "image/png",
      name: "diagram.png",
      converted: false,
    });
  });

  it("rejects unsupported formats before they reach a provider", async () => {
    await expect(
      prepareModelCompatibleImage({
        bytes: Uint8Array.from([1, 2, 3]),
        mimeType: "image/tiff",
        name: "scan.tiff",
        maxOutputBytes: 2 * 1024 * 1024,
      }),
    ).rejects.toBeInstanceOf(UnsupportedModelImageTypeError);
  });
});
