import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";

const files = new Map<string, { base64: string; deleted: boolean }>();

vi.mock("expo-file-system", () => ({
  File: class {
    readonly uri: string;

    constructor(uri: string) {
      this.uri = uri;
    }

    get exists(): boolean {
      return files.has(this.uri) && files.get(this.uri)?.deleted === false;
    }

    async base64(): Promise<string> {
      const entry = files.get(this.uri);
      if (!entry || entry.deleted) {
        throw new Error("missing file");
      }
      return entry.base64;
    }

    delete(): void {
      const entry = files.get(this.uri);
      if (entry) {
        entry.deleted = true;
      }
    }
  },
}));

const clipboardMock = {
  hasImageAsync: vi.fn(),
  hasStringAsync: vi.fn(),
  getImageAsync: vi.fn(),
  getStringAsync: vi.fn(),
};

vi.mock("expo-clipboard", () => clipboardMock);

const imagePickerMock = {
  requestMediaLibraryPermissionsAsync: vi.fn(),
  launchImageLibraryAsync: vi.fn(),
};

vi.mock("expo-image-picker", () => imagePickerMock);

vi.mock("./uuid", () => ({
  uuidv4: () => "attachment-id",
}));

import {
  convertPastedImagesToAttachments,
  isOwnedPastedImageUri,
  pasteComposerClipboard,
  pickComposerImages,
  toUploadChatImageAttachments,
} from "./composerImages";

describe("toUploadChatImageAttachments", () => {
  it("strips client draft id and previewUri for the startTurn wire shape", () => {
    expect(
      toUploadChatImageAttachments([
        {
          id: "client-draft-id",
          type: "image",
          name: "pasted-image.png",
          mimeType: "image/png",
          sizeBytes: 12,
          dataUrl: "data:image/png;base64,AA==",
          previewUri: "file:///tmp/preview.png",
        },
      ]),
    ).toEqual([
      {
        type: "image",
        name: "pasted-image.png",
        mimeType: "image/png",
        sizeBytes: 12,
        dataUrl: "data:image/png;base64,AA==",
      },
    ]);
  });
});

describe("native pasted image cleanup", () => {
  beforeEach(() => {
    files.clear();
  });

  it("recognizes only files created in the native composer paste directory", () => {
    expect(
      isOwnedPastedImageUri(
        "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/id.png",
      ),
    ).toBe(true);
    expect(isOwnedPastedImageUri("file:///private/var/mobile/photos/id.png")).toBe(false);
    expect(isOwnedPastedImageUri("https://example.com/t3-composer-paste/id.png")).toBe(false);
  });

  it("converts owned files to data-backed previews and deletes the source", async () => {
    const uri =
      "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/id.png";
    files.set(uri, { base64: "aGVsbG8=", deleted: false });

    const attachments = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
    });

    expect(attachments).toEqual([
      expect.objectContaining({
        dataUrl: "data:image/png;base64,aGVsbG8=",
        previewUri: "data:image/png;base64,aGVsbG8=",
      }),
    ]);
    expect(files.get(uri)?.deleted).toBe(true);
  });

  it("deletes rejected and overflow owned files without deleting user-owned files", async () => {
    const rejected =
      "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/bad.png";
    const overflow =
      "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/overflow.png";
    const userOwned = "file:///private/var/mobile/photos/library.png";
    files.set(rejected, { base64: "", deleted: false });
    files.set(overflow, { base64: "aGVsbG8=", deleted: false });
    files.set(userOwned, { base64: "aGVsbG8=", deleted: false });

    await convertPastedImagesToAttachments({
      uris: [rejected, overflow, userOwned],
      existingCount: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
    });

    expect(files.get(rejected)?.deleted).toBe(true);
    expect(files.get(overflow)?.deleted).toBe(true);
    expect(files.get(userOwned)?.deleted).toBe(false);
  });
});

describe("pasteComposerClipboard", () => {
  beforeEach(() => {
    clipboardMock.hasImageAsync.mockReset();
    clipboardMock.hasStringAsync.mockReset();
    clipboardMock.getImageAsync.mockReset();
    clipboardMock.getStringAsync.mockReset();
  });

  it("returns both the image and text when the clipboard carries both representations", async () => {
    clipboardMock.hasImageAsync.mockResolvedValue(true);
    clipboardMock.hasStringAsync.mockResolvedValue(true);
    clipboardMock.getImageAsync.mockResolvedValue({ data: "data:image/png;base64,aGVsbG8=" });
    clipboardMock.getStringAsync.mockResolvedValue("move this draft");

    const result = await pasteComposerClipboard({ existingCount: 0 });

    expect(result.error).toBeNull();
    expect(result.text).toBe("move this draft");
    expect(result.images).toHaveLength(1);
    expect(result.images[0]?.dataUrl).toBe("data:image/png;base64,aGVsbG8=");
  });
});

describe("HEIC/HEIF mobile support", () => {
  beforeEach(() => {
    files.clear();
    imagePickerMock.requestMediaLibraryPermissionsAsync.mockReset();
    imagePickerMock.launchImageLibraryAsync.mockReset();
  });

  it("preserves image/heic and image/heif MIME types for pasted URIs (including query strings)", async () => {
    const heicUri = "file:///private/var/mobile/photos/IMG_0001.heic";
    const heifUri = "file:///private/var/mobile/photos/IMG_0002.HEIF?rev=1";
    files.set(heicUri, { base64: "aGVsbG8=", deleted: false });
    files.set(heifUri, { base64: "aGVsbG8=", deleted: false });

    const attachments = await convertPastedImagesToAttachments({
      uris: [heicUri, heifUri],
      existingCount: 0,
    });

    expect(attachments).toHaveLength(2);
    expect(attachments[0]?.mimeType).toBe("image/heic");
    expect(attachments[1]?.mimeType).toBe("image/heif");
  });

  it("infers image/heic and image/heif in pickComposerImages when asset.mimeType is omitted", async () => {
    imagePickerMock.requestMediaLibraryPermissionsAsync.mockResolvedValue({ granted: true });
    imagePickerMock.launchImageLibraryAsync.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: "file:///photos/IMG_0100.heic",
          fileName: "IMG_0100.heic",
          mimeType: undefined,
          base64: "aGVsbG8=",
          fileSize: 5,
        },
        {
          uri: "file:///photos/IMG_0101.heif",
          fileName: "IMG_0101.heif",
          mimeType: "",
          base64: "aGVsbG8=",
          fileSize: 5,
        },
      ],
    });

    const result = await pickComposerImages({ existingCount: 0 });

    expect(result.error).toBeNull();
    expect(result.images).toHaveLength(2);
    expect(result.images[0]?.mimeType).toBe("image/heic");
    expect(result.images[1]?.mimeType).toBe("image/heif");
  });
});
