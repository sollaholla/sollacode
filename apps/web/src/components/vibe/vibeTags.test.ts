// @vitest-environment happy-dom

import { VIBE_DEFAULT_TAGS, VIBE_TAG_COLORS, type VibeTag } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  collectBoardLegacyTags,
  defaultColorForCustomTag,
  extractClipboardImages,
  readImageFilesToUploads,
  resolveCustomTagPresentation,
  VIBE_DEFAULT_TAG_COLORS,
} from "./vibeTags";

function makeClipboardItem(
  file: File | null,
  type = file?.type ?? "",
  kind = "file",
): DataTransferItem {
  return {
    kind,
    type,
    getAsFile: () => file,
    getAsString: () => {},
    webkitGetAsEntry: () => null,
  } as unknown as DataTransferItem;
}

function makeClipboardData(options: {
  readonly files?: ReadonlyArray<File>;
  readonly items?: ReadonlyArray<DataTransferItem>;
}): Pick<DataTransfer, "files" | "items"> {
  return {
    files: (options.files ?? []) as unknown as FileList,
    items: (options.items ?? []) as unknown as DataTransferItemList,
  };
}

describe("extractClipboardImages", () => {
  it("returns an empty array for null or empty clipboard data", () => {
    expect(extractClipboardImages(null)).toEqual([]);
    expect(extractClipboardImages(makeClipboardData({}))).toEqual([]);
  });

  it("returns one image when both files and items expose the same screenshot with different lastModified timestamps", () => {
    const fileFromFiles = new File([new Uint8Array([1, 2, 3, 4])], "image.png", {
      type: "image/png",
      lastModified: 1_700_000_000_000,
    });
    const fileFromItems = new File([new Uint8Array([1, 2, 3, 4])], "image.png", {
      type: "image/png",
      lastModified: 1_700_000_000_012,
    });

    const result = extractClipboardImages(
      makeClipboardData({
        files: [fileFromFiles],
        items: [makeClipboardItem(fileFromItems, "image/png")],
      }),
    );

    expect(result).toHaveLength(1);
    expect(result[0]).toBe(fileFromFiles);
  });

  it("falls back to items when files is empty and restores missing image MIME type from item.type", () => {
    const untypedFile = new File([new Uint8Array([5, 6, 7])], "screenshot.png", {
      type: "",
      lastModified: 1_700_000_001_000,
    });

    const result = extractClipboardImages(
      makeClipboardData({
        files: [],
        items: [makeClipboardItem(untypedFile, "image/png")],
      }),
    );

    expect(result).toHaveLength(1);
    expect(result[0]?.name).toBe("screenshot.png");
    expect(result[0]?.type).toBe("image/png");
  });

  it("preserves multiple distinct images in one clipboard action", () => {
    const first = new File([new Uint8Array([1, 2, 3])], "shot.png", {
      type: "image/png",
      lastModified: 1_700_000_002_000,
    });
    const second = new File([new Uint8Array([4, 5, 6])], "shot.png", {
      type: "image/png",
      lastModified: 1_700_000_002_000,
    });

    const result = extractClipboardImages(
      makeClipboardData({
        files: [first, second],
        items: [makeClipboardItem(first), makeClipboardItem(second)],
      }),
    );

    expect(result).toEqual([first, second]);
  });

  it("filters out non-image files while matching image MIME types case-insensitively", () => {
    const textFile = new File(["hello"], "notes.txt", { type: "text/plain" });
    const uppercasePng = new File([new Uint8Array([9, 8, 7])], "CAPTURE.PNG", {
      type: "IMAGE/PNG",
    });

    const result = extractClipboardImages(
      makeClipboardData({
        files: [textFile, uppercasePng],
      }),
    );

    expect(result).toEqual([uppercasePng]);
  });

  it("includes untyped .heic and .heif files in extracted transfer images", () => {
    const heic = new File([new Uint8Array([1, 2, 3])], "photo.heic", { type: "" });
    const heif = new File([new Uint8Array([4, 5, 6])], "photo.HEIF", {
      type: "application/octet-stream",
    });
    const text = new File(["hello"], "notes.txt", { type: "text/plain" });

    expect(
      extractClipboardImages(
        makeClipboardData({
          files: [heic, heif, text],
        }),
      ),
    ).toEqual([heic, heif]);
  });

  it("falls back to items when enumerating clipboardData.files throws", () => {
    const screenshot = new File([new Uint8Array([1, 2, 3])], "clip.png", {
      type: "image/png",
    });
    const restrictedClipboard = {
      get files(): FileList {
        throw new Error("Restricted clipboard");
      },
      items: [makeClipboardItem(screenshot)] as unknown as DataTransferItemList,
    };

    expect(extractClipboardImages(restrictedClipboard)).toEqual([screenshot]);
  });
});

describe("readImageFilesToUploads", () => {
  it("normalizes uppercase image MIME types to lowercase", async () => {
    const file = new File([new Uint8Array([1, 2, 3, 4])], "capture.png", {
      type: "IMAGE/PNG",
    });

    const { uploads, rejectedReason } = await readImageFilesToUploads([file]);

    expect(rejectedReason).toBeNull();
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.mimeType).toBe("image/png");
    expect(uploads[0]?.name).toBe("capture.png");
    expect(uploads[0]?.sizeBytes).toBe(4);
  });

  it("converts valid HEIC/HEIF files to JPEG uploads and rejects corrupt HEIC files cleanly", async () => {
    const heic = new File([new Uint8Array(3_000_000).fill(5)], "export.heic", {
      type: "image/heic",
    });
    const corrupt = new File([new Uint8Array([1, 2, 3])], "corrupt.heif", {
      type: "",
    });

    const { uploads, rejectedReason } = await readImageFilesToUploads([heic, corrupt], 4, {
      convertHeic: async (file) =>
        file.name === "export.heic"
          ? {
              ok: true,
              file: new File([Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])], "export.jpg", {
                type: "image/jpeg",
              }),
            }
          : { ok: false, reason: "unreadable" },
    });

    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.name).toBe("export.jpg");
    expect(uploads[0]?.mimeType).toBe("image/jpeg");
    expect(uploads[0]?.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(rejectedReason).toContain("corrupt.heif");
  });
});

describe("curated tag helpers", () => {
  it("assigns deterministic curated colors for default canonical tags", () => {
    for (const tag of VIBE_DEFAULT_TAGS) {
      expect(defaultColorForCustomTag(tag)).toBe(VIBE_DEFAULT_TAG_COLORS[tag]);
      expect(defaultColorForCustomTag(tag.toUpperCase())).toBe(VIBE_DEFAULT_TAG_COLORS[tag]);
    }
  });

  it("safely hashes Object.prototype property names like constructor and __proto__ without crashing", () => {
    for (const protoTag of ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"]) {
      const color = defaultColorForCustomTag(protoTag);
      expect(VIBE_TAG_COLORS).toContain(color);
      const presentation = resolveCustomTagPresentation(protoTag);
      expect(presentation.color).toBe(color);
      expect(presentation.badgeClassName.length).toBeGreaterThan(0);
    }
  });

  it("collects and sorts legacy tags outside the board's curated list", () => {
    const items = [
      { tags: ["ui", "collision", "qa"] as ReadonlyArray<VibeTag> },
      { tags: ["collision", "testing", "hygiene"] as ReadonlyArray<VibeTag> },
    ];
    expect(collectBoardLegacyTags(items, null)).toEqual([
      { lower: "collision", display: "collision", count: 2 },
      { lower: "hygiene", display: "hygiene", count: 1 },
      { lower: "qa", display: "qa", count: 1 },
    ]);

    expect(collectBoardLegacyTags(items, ["collision", "ui"])).toEqual([
      { lower: "hygiene", display: "hygiene", count: 1 },
      { lower: "qa", display: "qa", count: 1 },
      { lower: "testing", display: "testing", count: 1 },
    ]);
  });
});
