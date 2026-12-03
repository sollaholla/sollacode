// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  beginComposerImageDrag,
  endComposerImageDrag,
  fileFromComposerImageDrop,
  readComposerImageDrop,
} from "./composerImageDrop";

afterEach(() => {
  endComposerImageDrag();
  vi.unstubAllGlobals();
});

it("keeps the full-size work image URL inside Solla during the drag", async () => {
  const transfer = new DataTransfer();
  const image = document.createElement("img");
  image.src = "https://example.com/shot.png?thumbnail=1";
  image.alt = "shot.png";
  image.dataset.composerImageSource = "https://example.com/shot.png";
  beginComposerImageDrag(transfer, image);

  expect(transfer.effectAllowed).toBe("copy");
  expect(transfer.types.map((type) => transfer.getData(type))).not.toContain(
    image.dataset.composerImageSource,
  );
  const source = readComposerImageDrop(transfer);
  expect(source).toMatchObject({ src: image.dataset.composerImageSource, internal: true });
  const fetch = vi
    .fn()
    .mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }),
    );
  vi.stubGlobal("fetch", fetch);
  const file = await fileFromComposerImageDrop(source!);
  expect(file).toMatchObject({ name: "shot.png", type: "image/png", size: 3 });
  expect(String(fetch.mock.calls[0]?.[0])).toBe("https://example.com/shot.png");
  endComposerImageDrag();
  expect(readComposerImageDrop(transfer)).toBeNull();
});

it("cancels a pending attachment without also downloading its thumbnail", async () => {
  const controller = new AbortController();
  const fetch = vi.fn(
    (_url: URL, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }),
  );
  vi.stubGlobal("fetch", fetch);
  const file = fileFromComposerImageDrop(
    {
      src: "https://example.com/full.png",
      fallbackSrc: "https://example.com/thumbnail.png",
    },
    controller.signal,
  );
  controller.abort();
  await expect(file).rejects.toMatchObject({ name: "AbortError" });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("recognizes dragged browser images and leaves ordinary text drops alone", async () => {
  const transfer = new DataTransfer();
  transfer.setData("text/html", "<strong>Text</strong>");
  expect(readComposerImageDrop(transfer)).toBeNull();

  transfer.setData("text/html", '<img src="https://example.com/photo.png" alt="Photo">');
  expect(readComposerImageDrop(transfer)).toEqual({
    src: "https://example.com/photo.png",
    name: "Photo",
  });
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(fileFromComposerImageDrop({ src: "file:///tmp/photo.png" })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
