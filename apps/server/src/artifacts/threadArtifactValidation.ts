import {
  type ThreadArtifactId,
  type ThreadArtifactKey,
  type ThreadArtifactKind,
  ThreadArtifactInvalidInputError,
  ThreadArtifactQuotaExceededError,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { SaxesParser } from "saxes";

import { deriveArtifactMimeType } from "./ArtifactManifest.ts";

export const THREAD_ARTIFACT_REVISION_MAX_BYTES = 20 * 1024 * 1024;
export const THREAD_ARTIFACT_NORMAL_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const THREAD_ARTIFACT_LARGE_FILE_MAX_BYTES = 20 * 1024 * 1024;
export const THREAD_ARTIFACT_MAX_FILES = 256;
export const THREAD_ARTIFACT_MAX_REVISIONS = 20;
export const THREAD_ARTIFACT_THREAD_MAX_BYTES = 200 * 1024 * 1024;
export const THREAD_ARTIFACT_ICON_MAX_BYTES = 16 * 1024;
export const THREAD_ARTIFACT_ICON_MAX_NODES = 64;

const SAFE_WEB_EXTENSIONS = new Set([
  ".avif",
  ".css",
  ".gif",
  ".html",
  ".htm",
  ".ico",
  ".jpeg",
  ".jpg",
  ".js",
  ".json",
  ".m4a",
  ".m4v",
  ".mov",
  ".mp3",
  ".mp4",
  ".ogg",
  ".png",
  ".svg",
  ".ttf",
  ".wav",
  ".webm",
  ".webp",
  ".woff",
  ".woff2",
]);

const LARGE_FILE_CONTENT_TYPES = new Set([
  "application/pdf",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "video/mp4",
  "video/quicktime",
  "video/webm",
]);

const SAFE_SVG_ELEMENTS = new Set([
  "svg",
  "g",
  "path",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "rect",
  "title",
  "desc",
]);

const SAFE_SVG_ATTRIBUTES = new Set([
  "aria-hidden",
  "cx",
  "cy",
  "d",
  "fill",
  "fill-opacity",
  "fill-rule",
  "height",
  "id",
  "opacity",
  "points",
  "preserveAspectRatio",
  "r",
  "role",
  "rx",
  "ry",
  "stroke",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-opacity",
  "stroke-width",
  "transform",
  "viewBox",
  "width",
  "x",
  "x1",
  "x2",
  "y",
  "y1",
  "y2",
]);

const decodeStructuredJson = Schema.decodeUnknownOption(Schema.UnknownFromJsonString);

const escapeXml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/** Parse and reserialize only the tiny SVG subset used by artifact icons. */
export function sanitizeArtifactIconSvg(svg: string): string | null {
  if (Buffer.byteLength(svg, "utf8") > THREAD_ARTIFACT_ICON_MAX_BYTES) return null;
  const output: string[] = [];
  const stack: string[] = [];
  let nodes = 0;
  let rootSeen = false;
  let invalid = false;
  try {
    const parser = new SaxesParser({ xmlns: false });
    parser.on("opentag", (tag) => {
      nodes += 1;
      if (nodes > THREAD_ARTIFACT_ICON_MAX_NODES || !SAFE_SVG_ELEMENTS.has(tag.name)) {
        invalid = true;
        return;
      }
      if (!rootSeen) {
        rootSeen = true;
        if (tag.name !== "svg") invalid = true;
      }
      const attributes = Object.entries(tag.attributes)
        .filter(([name, value]) => {
          if (!SAFE_SVG_ATTRIBUTES.has(name)) return false;
          const normalized = String(value).toLowerCase();
          return !normalized.includes("url(") && !normalized.includes("javascript:");
        })
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, value]) => ` ${name}="${escapeXml(String(value))}"`)
        .join("");
      output.push(
        tag.name === "svg"
          ? `<svg xmlns="http://www.w3.org/2000/svg"${attributes}>`
          : `<${tag.name}${attributes}>`,
      );
      stack.push(tag.name);
    });
    parser.on("text", (text) => {
      if (stack.at(-1) === "title" || stack.at(-1) === "desc") {
        output.push(escapeXml(text.slice(0, 256)));
      } else if (text.trim().length > 0) {
        invalid = true;
      }
    });
    parser.on("closetag", (tag) => {
      const name = typeof tag === "string" ? tag : tag.name;
      if (stack.pop() !== name) invalid = true;
      output.push(`</${name}>`);
    });
    parser.on("doctype", () => {
      invalid = true;
    });
    parser.write(svg).close();
  } catch {
    return null;
  }
  if (invalid || !rootSeen || stack.length !== 0) return null;
  return output.join("");
}

/** The icon an artifact gets when its publisher supplies none or one that fails sanitizing. */
export const DEFAULT_ARTIFACT_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img"><rect width="64" height="64" rx="14" fill="#3f3f46"></rect><g transform="translate(10 10) scale(1.8333)" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"></path><circle cx="12" cy="12" r="3"></circle></g></svg>';

export interface ThreadArtifactPublishFile {
  readonly path: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

export interface ThreadArtifactPublishInput {
  readonly threadId: ThreadId;
  readonly artifactId?: ThreadArtifactId;
  readonly key: ThreadArtifactKey;
  readonly title: string;
  readonly description?: string | null;
  readonly kind: ThreadArtifactKind;
  readonly entryPath: string;
  readonly files: ReadonlyArray<ThreadArtifactPublishFile>;
  readonly iconSvg?: string;
}

export interface ValidatedPublishInput {
  readonly title: string;
  readonly description: string | null;
  readonly normalizedFiles: ReadonlyArray<ThreadArtifactPublishFile>;
  readonly byteLength: number;
  readonly entryPath: string;
  readonly entry: ThreadArtifactPublishFile;
}

export function isSafeArtifactDirectoryName(pathService: Path.Path, artifactId: string): boolean {
  return (
    artifactId === pathService.basename(artifactId) &&
    artifactId !== "." &&
    artifactId !== ".." &&
    !artifactId.startsWith(".")
  );
}

function safeRelativePath(pathService: Path.Path, value: string): string | null {
  const normalized = value.trim().replaceAll("\\", "/");
  if (
    normalized.length === 0 ||
    normalized.length > 512 ||
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    pathService.isAbsolute(normalized) ||
    normalized
      .split("/")
      .some(
        (segment) =>
          segment === "" || segment === "." || segment === ".." || segment.startsWith("."),
      )
  ) {
    return null;
  }
  return normalized;
}

function validateClassicWebFile(file: ThreadArtifactPublishFile): boolean {
  if (!file.path.toLowerCase().endsWith(".html") && !file.path.toLowerCase().endsWith(".htm")) {
    if (!file.path.toLowerCase().endsWith(".js")) return true;
    const source = new TextDecoder().decode(file.bytes);
    return !/(?:^|[;\n}]\s*)(?:import\s*(?:\(|["'{*])|export\s+(?:default|const|function|class|\{))/mu.test(
      source,
    );
  }
  const html = new TextDecoder().decode(file.bytes);
  return (
    !/<script\b[^>]*\btype\s*=\s*["']?module\b/iu.test(html) &&
    !/<base\b/iu.test(html) &&
    !/<meta\b[^>]*http-equiv\s*=\s*["']?refresh/iu.test(html)
  );
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function validateKindShape(
  kind: ThreadArtifactKind,
  files: ReadonlyArray<ThreadArtifactPublishFile>,
  entryPath: string,
): string | null {
  const entry = files.find((file) => file.path === entryPath);
  if (!entry) return "entryPath must name one published file";
  switch (kind) {
    case "structured": {
      const json = decodeUtf8(entry.bytes);
      return files.length === 1 &&
        entry.contentType === "application/json" &&
        json !== null &&
        Option.isSome(decodeStructuredJson(json))
        ? null
        : "structured artifacts require one valid UTF-8 JSON file";
    }
    case "markdown":
      return files.length === 1 && entry.contentType === "text/markdown"
        ? null
        : "markdown artifacts require one Markdown file";
    case "image":
      return files.length === 1 &&
        entry.contentType.startsWith("image/") &&
        entry.contentType !== "image/svg+xml"
        ? null
        : "image artifacts require one validated raster image";
    case "pdf":
      return files.length === 1 && entry.contentType === "application/pdf"
        ? null
        : "PDF artifacts require one validated PDF file";
    case "web":
      return /[.]html?$/iu.test(entryPath) && entry.contentType === "text/html"
        ? null
        : "web artifacts must enter through an HTML file";
  }
}

export const validatePublishInput = Effect.fn("ThreadArtifactService.validatePublishInput")(
  function* (pathService: Path.Path, input: ThreadArtifactPublishInput) {
    const title = input.title.trim();
    if (title.length === 0 || title.length > 160) {
      return yield* new ThreadArtifactInvalidInputError({
        field: "title",
        reason: "must contain 1 to 160 characters",
      });
    }
    const description = input.description?.trim() || null;
    if (description !== null && description.length > 2_000) {
      return yield* new ThreadArtifactInvalidInputError({
        field: "description",
        reason: "must contain at most 2,000 characters",
      });
    }
    if (input.files.length === 0 || input.files.length > THREAD_ARTIFACT_MAX_FILES) {
      return yield* new ThreadArtifactQuotaExceededError({
        quota: "file-count",
        actual: input.files.length,
        maximum: THREAD_ARTIFACT_MAX_FILES,
      });
    }
    const normalizedFiles: ThreadArtifactPublishFile[] = [];
    const seenPaths = new Set<string>();
    let byteLength = 0;
    for (const file of input.files) {
      const normalizedPath = safeRelativePath(pathService, file.path);
      if (!normalizedPath || seenPaths.has(normalizedPath)) {
        return yield* new ThreadArtifactInvalidInputError({
          field: "files.path",
          reason: `unsafe or duplicate path: ${file.path}`,
        });
      }
      const extension = pathService.extname(normalizedPath).toLowerCase();
      if (input.kind === "web" && !SAFE_WEB_EXTENSIONS.has(extension)) {
        return yield* new ThreadArtifactInvalidInputError({
          field: "files.path",
          reason: `unsupported web bundle extension: ${extension || "none"}`,
        });
      }
      const derivedContentType = deriveArtifactMimeType(normalizedPath, file.bytes);
      if (
        !derivedContentType ||
        file.contentType.toLowerCase().split(";", 1)[0]?.trim() !== derivedContentType
      ) {
        return yield* new ThreadArtifactInvalidInputError({
          field: `files.${file.path}.contentType`,
          reason: "must match the file extension and validated bytes",
        });
      }
      if (
        (derivedContentType.startsWith("text/") ||
          derivedContentType === "application/json" ||
          derivedContentType === "image/svg+xml") &&
        decodeUtf8(file.bytes) === null
      ) {
        return yield* new ThreadArtifactInvalidInputError({
          field: `files.${file.path}`,
          reason: "text files must contain valid UTF-8",
        });
      }
      const maximum = LARGE_FILE_CONTENT_TYPES.has(derivedContentType)
        ? THREAD_ARTIFACT_LARGE_FILE_MAX_BYTES
        : THREAD_ARTIFACT_NORMAL_FILE_MAX_BYTES;
      if (file.bytes.byteLength > maximum) {
        return yield* new ThreadArtifactQuotaExceededError({
          quota: "file-bytes",
          actual: file.bytes.byteLength,
          maximum,
        });
      }
      if (input.kind === "web" && !validateClassicWebFile({ ...file, path: normalizedPath })) {
        return yield* new ThreadArtifactInvalidInputError({
          field: "files",
          reason: "web artifacts must be self-contained classic-script bundles",
        });
      }
      seenPaths.add(normalizedPath);
      byteLength += file.bytes.byteLength;
      normalizedFiles.push({ ...file, path: normalizedPath, contentType: derivedContentType });
    }
    if (byteLength > THREAD_ARTIFACT_REVISION_MAX_BYTES) {
      return yield* new ThreadArtifactQuotaExceededError({
        quota: "revision-bytes",
        actual: byteLength,
        maximum: THREAD_ARTIFACT_REVISION_MAX_BYTES,
      });
    }
    const entryPath = safeRelativePath(pathService, input.entryPath);
    const entry = normalizedFiles.find((file) => file.path === entryPath);
    if (!entryPath || !entry) {
      return yield* new ThreadArtifactInvalidInputError({
        field: "entryPath",
        reason: "must name one published file",
      });
    }
    const kindShapeError = validateKindShape(input.kind, normalizedFiles, entryPath);
    if (kindShapeError) {
      return yield* new ThreadArtifactInvalidInputError({
        field: "files",
        reason: kindShapeError,
      });
    }
    return {
      title,
      description,
      normalizedFiles,
      byteLength,
      entryPath,
      entry,
    } satisfies ValidatedPublishInput;
  },
);

export const validatePendingRequestText = Effect.fn(
  "ThreadArtifactService.validatePendingRequestText",
)(function* (input: { readonly title?: string | null | undefined; readonly description: string }) {
  const prompt = input.description.trim();
  if (prompt.length === 0 || prompt.length > 4_000) {
    return yield* new ThreadArtifactInvalidInputError({
      field: "description",
      reason: "must contain 1 to 4,000 characters",
    });
  }
  const rawTitle = input.title?.trim() ?? "";
  if (rawTitle.length > 160) {
    return yield* new ThreadArtifactInvalidInputError({
      field: "title",
      reason: "must contain at most 160 characters",
    });
  }
  return {
    prompt,
    requestedTitle: rawTitle.length > 0 ? rawTitle : null,
  };
});
