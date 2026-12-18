/**
 * Attachments an agent points at in a reply, so Spark can show them the way
 * Messages shows a photo, PDF, or link someone sent you.
 *
 * Host files (images including GIFs, and PDFs) only count when written out in
 * full: absolute, `~/`, or a Windows drive path, whether linked, in inline
 * code, or in plain text. The phone never sends a path back — it asks for
 * item N of message M, and the host extracts the list again from the stored
 * message.
 */
import * as NodeOS from "node:os";

import { extractReferencedLinks, type ReferencedLink } from "@t3tools/shared/referencedLinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import {
  detectWorkspaceRasterMimeType,
  WORKSPACE_RASTER_IMAGE_MAX_BYTES,
} from "../assets/AssetAccess.ts";
import { hasGitMetadataSegment, isHardDeniedSensitiveHostPath, isUncPath } from "../fileView.ts";

import {
  expandHostHomePath,
  markdownPathReferences,
  messageAuthorizesExternalFilePath,
} from "../assets/ThreadAssetAuthorization.ts";

/** Most pictures one message shows; more than this is a gallery, not a text. */
export const SPARK_MESSAGE_IMAGE_LIMIT = 4;
/** Most PDFs one message attaches directly. */
export const SPARK_MESSAGE_FILE_LIMIT = 4;
/** Most web link preview cards one message attaches directly. */
export const SPARK_MESSAGE_LINK_LIMIT = 4;
/** Largest PDF Spark serves from the host (50 MB). */
export const SPARK_MESSAGE_PDF_MAX_BYTES = 50 * 1024 * 1024;

/** Image formats iOS ImageIO decodes and the host can recognise by their bytes. */
const IMAGE_PATH = /\.(?:avif|bmp|gif|heic|heif|jpe?g|jpe|png|tiff?|webp)$/iu;
const PDF_PATH = /\.pdf$/iu;
const FULL_PATH = /^(?:~[\\/]|\/(?!\/)|[A-Za-z]:[\\/])/u;
// A path in running text starts a word: not the tail of a URL or a longer path.
const PLAIN_IMAGE_PATH =
  /(?<=^|[\s([<"'*_])(?:~[\\/]|\/(?!\/)|[A-Za-z]:[\\/])[^\s`"'<>()[\]{}|*]*?\.(?:avif|bmp|gif|heic|heif|jpe?g|jpe|png|tiff?|webp)(?=$|[\s)\]>"'.,;:!?*_])/giu;
const PLAIN_PDF_PATH =
  /(?<=^|[\s([<"'*_])(?:~[\\/]|\/(?!\/)|[A-Za-z]:[\\/])[^\s`"'<>()[\]{}|*]*?\.pdf(?=$|[\s)\]>"'.,;:!?*_])/giu;

/** The text without fenced code blocks, where a path is output, not an attachment to show. */
function withoutFencedCode(text: string): string {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const opener = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence === null) {
      if (opener) fence = opener;
      else kept.push(line);
    } else if (opener && opener[0] === fence[0] && opener.length >= fence.length) {
      fence = null;
    }
  }
  return kept.join("\n");
}

function stripLineSuffix(path: string): string {
  return path.replace(/:\d+(?::\d+)?$/u, "");
}

function extractAuthorizedHostPaths(input: {
  readonly text: string;
  readonly homeDirectory: string;
  readonly extensionPattern: RegExp;
  readonly plainPathPattern: RegExp;
  readonly limit: number;
}): ReadonlyArray<string> {
  if (input.text.length === 0) return [];
  const prose = withoutFencedCode(input.text);
  const candidates = [
    ...markdownPathReferences(prose).map(stripLineSuffix),
    ...Array.from(prose.matchAll(input.plainPathPattern), (match) => match[0]),
  ];
  const message = { role: "assistant" as const, text: input.text };
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const candidate of candidates) {
    const path = candidate.trim();
    if (!FULL_PATH.test(path) || !input.extensionPattern.test(path)) continue;
    const key = expandHostHomePath(path, input.homeDirectory);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!messageAuthorizesExternalFilePath(message, path, input.homeDirectory)) continue;
    paths.push(path);
    if (paths.length === input.limit) break;
  }
  return paths;
}

/**
 * The pictures a reply names, as written (`~/` kept), in the order they
 * appear, without repeats, at most `SPARK_MESSAGE_IMAGE_LIMIT`. Each one is
 * a path the same message would let a desktop client preview.
 */
export function sparkMessageImagePaths(
  text: string,
  homeDirectory: string = NodeOS.homedir(),
): ReadonlyArray<string> {
  return extractAuthorizedHostPaths({
    text,
    homeDirectory,
    extensionPattern: IMAGE_PATH,
    plainPathPattern: PLAIN_IMAGE_PATH,
    limit: SPARK_MESSAGE_IMAGE_LIMIT,
  });
}

/**
 * The PDF documents a reply names, as written (`~/` kept), in order, without
 * repeats, at most `SPARK_MESSAGE_FILE_LIMIT`.
 */
export function sparkMessagePdfPaths(
  text: string,
  homeDirectory: string = NodeOS.homedir(),
): ReadonlyArray<string> {
  return extractAuthorizedHostPaths({
    text,
    homeDirectory,
    extensionPattern: PDF_PATH,
    plainPathPattern: PLAIN_PDF_PATH,
    limit: SPARK_MESSAGE_FILE_LIMIT,
  });
}

/** Web URLs referenced in an assistant reply, in order, capped for Spark cards. */
export function sparkMessageLinks(text: string): ReadonlyArray<ReferencedLink> {
  return extractReferencedLinks(text, SPARK_MESSAGE_LINK_LIMIT);
}

function startsWithAscii(bytes: Uint8Array, ascii: string, offset = 0): boolean {
  if (bytes.byteLength < offset + ascii.length) return false;
  for (let i = 0; i < ascii.length; i += 1) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

/** Detect MIME type from raster/animated image magic bytes (never SVG or HTML). */
export function detectSparkImageMimeType(bytes: Uint8Array): string | null {
  const raster = detectWorkspaceRasterMimeType(bytes);
  if (raster !== null) return raster;
  if (bytes.byteLength >= 12 && startsWithAscii(bytes, "ftyp", 4)) {
    const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
    if (
      brand === "heic" ||
      brand === "heix" ||
      brand === "hevc" ||
      brand === "hevx" ||
      brand === "mif1" ||
      brand === "msf1"
    ) {
      return "image/heic";
    }
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  if (
    bytes.byteLength >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  ) {
    return "image/tiff";
  }
  return null;
}

export function isPdfBytes(bytes: Uint8Array): boolean {
  // PDF spec allows `%PDF-` anywhere in the first 1024 bytes (e.g. leading BOM/whitespace).
  const limit = Math.min(bytes.byteLength, 1024);
  for (let i = 0; i <= limit - 5; i += 1) {
    if (
      bytes[i] === 0x25 &&
      bytes[i + 1] === 0x50 &&
      bytes[i + 2] === 0x44 &&
      bytes[i + 3] === 0x46 &&
      bytes[i + 4] === 0x2d
    ) {
      return true;
    }
  }
  return false;
}

export interface SparkImageFile {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export interface SparkPdfFile {
  readonly bytes: Uint8Array;
  readonly contentType: "application/pdf";
}

export interface SparkPdfFileMeta {
  readonly canonicalPath: string;
  readonly size: number;
  readonly contentType: "application/pdf";
}

const SPARK_PDF_HEADER_PROBE_BYTES = 1024;

const readBoundedPrefix = (
  fileSystem: FileSystem.FileSystem,
  canonical: string,
  maxBytes: number,
) =>
  Effect.scoped(
    Effect.flatMap(fileSystem.open(canonical, { flag: "r" }), (file) => file.readAlloc(maxBytes)),
  ).pipe(Effect.map(Option.getOrElse(() => new Uint8Array(0))));

export interface SparkHostPathOptions {
  readonly homeDirectory?: string;
  readonly stateDir?: string;
  readonly baseDir?: string;
}

const resolveCanonicalDir = (fileSystem: FileSystem.FileSystem, dir: string) =>
  fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir));

const checkSensitiveSparkPath = (
  fileSystem: FileSystem.FileSystem,
  canonical: string,
  options?: SparkHostPathOptions,
) =>
  Effect.gen(function* () {
    const homeDir = yield* resolveCanonicalDir(
      fileSystem,
      options?.homeDirectory ?? NodeOS.homedir(),
    );
    const stateDir = options?.stateDir
      ? yield* resolveCanonicalDir(fileSystem, options.stateDir)
      : undefined;
    const baseDir = options?.baseDir
      ? yield* resolveCanonicalDir(fileSystem, options.baseDir)
      : undefined;
    return isHardDeniedSensitiveHostPath(canonical, {
      homeDir,
      ...(stateDir ? { stateDir } : {}),
      ...(baseDir ? { baseDir } : {}),
    });
  });

/**
 * The picture at a host path, or none when it is gone, sensitive, not a regular
 * file, over the size limit, or not a picture by its bytes. The bytes decide
 * the type: a PNG saved as `.jpg` still shows, and a script renamed `.png`
 * never goes out as anything.
 */
export const readSparkImage = (path: string, options?: SparkHostPathOptions) =>
  Effect.gen(function* () {
    if (isUncPath(path) || hasGitMetadataSegment(path)) {
      return Option.none<SparkImageFile>();
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const canonical = yield* fileSystem.realPath(path);
    if (yield* checkSensitiveSparkPath(fileSystem, canonical, options)) {
      return Option.none<SparkImageFile>();
    }
    const info = yield* fileSystem.stat(canonical);
    if (info.type !== "File" || Number(info.size) > WORKSPACE_RASTER_IMAGE_MAX_BYTES) {
      return Option.none<SparkImageFile>();
    }
    // Cap the actual read so a file growing after stat cannot cause unbounded buffering.
    const bytes = yield* readBoundedPrefix(
      fileSystem,
      canonical,
      WORKSPACE_RASTER_IMAGE_MAX_BYTES + 1,
    );
    if (bytes.byteLength > WORKSPACE_RASTER_IMAGE_MAX_BYTES) return Option.none<SparkImageFile>();
    const contentType = detectSparkImageMimeType(bytes);
    return contentType === null || contentType === "image/vnd.microsoft.icon"
      ? Option.none<SparkImageFile>()
      : Option.some<SparkImageFile>({ bytes, contentType });
  }).pipe(Effect.orElseSucceed(() => Option.none<SparkImageFile>()));

/**
 * Validates a host PDF without buffering its full body into memory: checks
 * sensitive host paths, regular file size limit, and the `%PDF-` header prefix
 * so routes can stream it directly with HTTP Range support.
 */
export const resolveSparkPdfFile = (path: string, options?: SparkHostPathOptions) =>
  Effect.gen(function* () {
    if (isUncPath(path) || hasGitMetadataSegment(path)) {
      return Option.none<SparkPdfFileMeta>();
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const canonical = yield* fileSystem.realPath(path);
    if (yield* checkSensitiveSparkPath(fileSystem, canonical, options)) {
      return Option.none<SparkPdfFileMeta>();
    }
    const info = yield* fileSystem.stat(canonical);
    const size = Number(info.size);
    if (info.type !== "File" || !Number.isSafeInteger(size) || size > SPARK_MESSAGE_PDF_MAX_BYTES) {
      return Option.none<SparkPdfFileMeta>();
    }
    const head = yield* readBoundedPrefix(fileSystem, canonical, SPARK_PDF_HEADER_PROBE_BYTES);
    if (!isPdfBytes(head)) {
      return Option.none<SparkPdfFileMeta>();
    }
    return Option.some<SparkPdfFileMeta>({
      canonicalPath: canonical,
      size,
      contentType: "application/pdf",
    });
  }).pipe(Effect.orElseSucceed(() => Option.none<SparkPdfFileMeta>()));

/**
 * The PDF at a host path, or none when it is gone, sensitive, not a regular
 * file, over `SPARK_MESSAGE_PDF_MAX_BYTES`, or does not carry a `%PDF-` header.
 */
export const readSparkPdf = (path: string, options?: SparkHostPathOptions) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const resolved = yield* resolveSparkPdfFile(path, options);
    if (Option.isNone(resolved)) return Option.none<SparkPdfFile>();
    const bytes = yield* readBoundedPrefix(
      fileSystem,
      resolved.value.canonicalPath,
      SPARK_MESSAGE_PDF_MAX_BYTES + 1,
    );
    if (bytes.byteLength > SPARK_MESSAGE_PDF_MAX_BYTES || !isPdfBytes(bytes)) {
      return Option.none<SparkPdfFile>();
    }
    return Option.some<SparkPdfFile>({ bytes, contentType: "application/pdf" });
  }).pipe(Effect.orElseSucceed(() => Option.none<SparkPdfFile>()));
