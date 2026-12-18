// @vitest-environment happy-dom

import { describe, expect, it } from "vite-plus/test";

import { extractTransferImages, readClipboardFiles } from "./clipboardFiles";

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

function makeTransferData(options: {
  readonly files?: ReadonlyArray<File>;
  readonly items?: ReadonlyArray<DataTransferItem>;
}): Pick<DataTransfer, "files" | "items"> {
  return {
    files: (options.files ?? []) as unknown as FileList,
    items: (options.items ?? []) as unknown as DataTransferItemList,
  };
}

describe("readClipboardFiles / extractTransferImages", () => {
  it("hydrates an untyped File in non-empty files from items without duplicating it", () => {
    const untypedFromFiles = new File([new Uint8Array([1, 2, 3, 4])], "image.png", {
      type: "",
      lastModified: 1_700_000_000_000,
    });
    const fileFromItems = new File([new Uint8Array([1, 2, 3, 4])], "image.png", {
      type: "image/png",
      lastModified: 1_700_000_000_014,
    });

    const data = makeTransferData({
      files: [untypedFromFiles],
      items: [makeClipboardItem(fileFromItems, "image/png")],
    });

    const files = readClipboardFiles(data);
    expect(files).toHaveLength(1);
    expect(files[0]?.type).toBe("image/png");
    expect(files[0]?.name).toBe("image.png");
    expect(files[0]?.lastModified).toBe(1_700_000_000_000);

    const images = extractTransferImages(data);
    expect(images).toHaveLength(1);
    expect(images[0]?.type).toBe("image/png");
  });

  it("preserves native typed File instances when files is populated without touching items", () => {
    const typedFile = new File([new Uint8Array([9, 8, 7])], "shot.png", {
      type: "image/png",
      lastModified: 1_700_000_001_000,
    });
    const data = {
      files: [typedFile] as unknown as FileList,
      get items(): DataTransferItemList {
        throw new Error("items should not be accessed when all files already have MIME types");
      },
    };

    const images = extractTransferImages(data);
    expect(images).toEqual([typedFile]);
    expect(images[0]).toBe(typedFile);
  });

  it("hydrates only untyped image files in a mixed files list while leaving typed files intact", () => {
    const typedPdf = new File(["pdf"], "doc.pdf", { type: "application/pdf" });
    const untypedShot = new File([new Uint8Array([1, 2, 3])], "clip.png", { type: "" });
    const data = makeTransferData({
      files: [typedPdf, untypedShot],
      items: [
        makeClipboardItem(null, "text/plain", "string"),
        makeClipboardItem(typedPdf, "application/pdf", "file"),
        makeClipboardItem(untypedShot, "image/png", "file"),
      ],
    });

    const allFiles = readClipboardFiles(data);
    expect(allFiles).toHaveLength(2);
    expect(allFiles[0]).toBe(typedPdf);
    expect(allFiles[1]?.type).toBe("image/png");

    const images = extractTransferImages(data);
    expect(images).toHaveLength(1);
    expect(images[0]?.name).toBe("clip.png");
    expect(images[0]?.type).toBe("image/png");
  });

  it("returns empty array when data is null or restricted", () => {
    expect(extractTransferImages(null)).toEqual([]);
    const throwingData = {
      get files(): FileList {
        throw new Error("blocked");
      },
      get items(): DataTransferItemList {
        throw new Error("blocked");
      },
    };
    expect(extractTransferImages(throwingData)).toEqual([]);
  });
});
