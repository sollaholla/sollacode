import { randomUUID } from "./utils";

const COMPOSER_IMAGE_DRAG_TYPE = "application/x-solla-composer-image";
const MAX_IMAGE_DROP_BYTES = 25 * 1024 * 1024;
const MAX_DRAG_HTML_LENGTH = 1024 * 1024;
const IMAGE_EXTENSION = /\.(?:avif|bmp|gif|heic|heif|ico|jpe?g|png|svg|tiff?|webp)(?:[?#]|$)/i;

interface ImageDropSource {
  readonly src: string;
  readonly name?: string;
  readonly fallbackSrc?: string;
  readonly internal?: true;
}

let internalDrag: { token: string; source: ImageDropSource } | null = null;

export function beginComposerImageDrag(data: DataTransfer, image: HTMLImageElement): void {
  const displayed = image.currentSrc || image.src;
  if (!displayed) return;
  const token = randomUUID();
  const full = image.dataset.composerImageSource || displayed;
  internalDrag = {
    token,
    source: { src: full, fallbackSrc: displayed, name: image.alt, internal: true },
  };
  data.effectAllowed = "copy";
  data.setData(COMPOSER_IMAGE_DRAG_TYPE, token);
}

export function endComposerImageDrag(): void {
  internalDrag = null;
}

export function canDropComposerFiles(data: DataTransfer): boolean {
  return data.types.some(
    (type) =>
      type === "Files" ||
      type === COMPOSER_IMAGE_DRAG_TYPE ||
      type === "text/html" ||
      type === "text/uri-list",
  );
}

export function readComposerImageDrop(data: DataTransfer): ImageDropSource | null {
  if (internalDrag && data.getData(COMPOSER_IMAGE_DRAG_TYPE) === internalDrag.token) {
    return internalDrag.source;
  }
  const html = data.getData("text/html");
  if (html && html.length <= MAX_DRAG_HTML_LENGTH) {
    // Template contents are inert. Only read the image attributes.
    const template = document.createElement("template");
    template.innerHTML = html;
    const image = template.content.querySelector("img[src]");
    const src = image?.getAttribute("src");
    if (src) return { src, name: image?.getAttribute("alt") ?? "" };
  }
  const uri = data
    .getData("text/uri-list")
    .split(/\r?\n/)
    .find((line) => line.trim() && !line.startsWith("#"))
    ?.trim();
  return uri && IMAGE_EXTENSION.test(uri) ? { src: uri } : null;
}

function imageDropUrl(src: string): URL {
  const url = new URL(src, document.baseURI);
  const isDesktopAsset =
    url.protocol === "sollacode:" &&
    url.host === window.location.host &&
    window.location.protocol === url.protocol;
  if (
    !isDesktopAsset &&
    url.protocol !== "https:" &&
    url.protocol !== "http:" &&
    url.protocol !== "blob:" &&
    !(url.protocol === "data:" && url.href.startsWith("data:image/"))
  ) {
    throw new Error("This image format could not be read.");
  }
  if (url.username || url.password) throw new Error("This image link could not be read.");
  return url;
}

async function fetchDroppedImage(
  src: string,
  name: string | undefined,
  signal: AbortSignal | undefined,
): Promise<File> {
  const url = imageDropUrl(src);
  const response = await fetch(url, {
    credentials: "same-origin",
    referrerPolicy: "no-referrer",
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      : AbortSignal.timeout(15_000),
  });
  const type = response.headers.get("content-type")?.split(";")[0]?.trim();
  if (!response.ok || !type?.startsWith("image/") || !response.body) {
    await response.body?.cancel();
    throw new Error("The image could not be read.");
  }
  if (Number(response.headers.get("content-length")) > MAX_IMAGE_DROP_BYTES) {
    await response.body.cancel();
    throw new Error("The image exceeds the 25 MB drop limit.");
  }
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_IMAGE_DROP_BYTES) {
        await reader.cancel();
        throw new Error("The image exceeds the 25 MB drop limit.");
      }
      chunks.push(new Uint8Array(value));
    }
  } finally {
    reader.releaseLock();
  }
  const base = url.protocol === "data:" ? "" : url.pathname.split("/").at(-1);
  const label = (name?.trim() || base || "dropped-image").replace(/[/\\]/g, "_").slice(0, 160);
  const subtype = type.slice("image/".length).split("+")[0] || "png";
  const filename = IMAGE_EXTENSION.test(label)
    ? label
    : `${label}.${subtype === "jpeg" ? "jpg" : subtype}`;
  return new File(chunks, filename, { type });
}

export async function fileFromComposerImageDrop(
  source: ImageDropSource,
  signal?: AbortSignal,
): Promise<File> {
  try {
    return await fetchDroppedImage(source.src, source.name, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (!source.fallbackSrc || source.fallbackSrc === source.src) throw error;
    return fetchDroppedImage(source.fallbackSrc, source.name, signal);
  }
}
