// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { readImageToolOutputPath, toolResultImageAttachmentId } from "@t3tools/shared/filePreview";
import { normalizeEmbeddedWindowsAbsolutePath } from "@t3tools/shared/path";
import { claudeReadImagePath, normalizeToolActivityPayload } from "@t3tools/shared/toolActivity";
import { createContentAttachmentId, writeContentAttachmentFile } from "../attachmentStore.ts";
import {
  decodeBase64RasterImage,
  detectImageMimeFromBytes,
  inferImageExtension,
} from "../imageMime.ts";

/**
 * Images a tool returns are kept as attachment files.
 *
 * A tool result can carry an image: a `preview_snapshot` page, or the picture
 * a Read tool handed the model. Left in the activity it was cut by the payload
 * caps (stored strings at 16 KB, client snapshots at 2 KB), so the timeline
 * drew the top of a page over grey (2026-10-10: 7,830 of 8,268 Codex
 * snapshots) and a Read image row had nothing to show once the agent deleted
 * its scratch file (2026-11-10). Written once to the attachments directory,
 * the block keeps only `{ type: "image", mimeType, attachmentId }`: the row
 * stays small everywhere and a client fetches the picture only when it shows
 * it. It expires with the attachment retention setting, like every
 * attachment.
 */

export interface SnapshotImageFile {
  readonly relativePath: string;
  readonly bytes: Uint8Array;
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;
const MAX_DISK_READ_IMAGE_BYTES = 25 * 1024 * 1024;
const RASTER_MIME_BY_EXTENSION: Record<string, string> = {
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

function rasterMimeTypeForPath(filePath: string): string | null {
  const ext = NodePath.extname(filePath).toLowerCase();
  return Object.hasOwn(RASTER_MIME_BY_EXTENSION, ext) ? RASTER_MIME_BY_EXTENSION[ext]! : null;
}

function isImageGenerationItem(item: Record<string, unknown> | null): boolean {
  return item?.type === "imageGeneration" || item?.type === "image_generation_call";
}

function stripInlineImageGenerationResult(data: Record<string, unknown>): Record<string, unknown> {
  const item = asRecord(data.item);
  if (!isImageGenerationItem(item) || typeof item?.result !== "string") {
    return data;
  }
  const { result: _rawBase64, ...restItem } = item;
  return {
    ...data,
    item: restItem,
  };
}

function attachStoredImageBlock(
  payload: Record<string, unknown>,
  data: Record<string, unknown>,
  block: { readonly type: "image"; readonly mimeType: string; readonly attachmentId: string },
): Record<string, unknown> {
  const nextData = stripInlineImageGenerationResult(data);
  const existingResult = asRecord(nextData.result);
  const existingContent = Array.isArray(existingResult?.content) ? existingResult.content : [];
  return {
    ...payload,
    data: {
      ...nextData,
      result: {
        ...existingResult,
        content: [...existingContent, block],
      },
    },
  };
}

async function persistSnapshotFiles(
  attachmentsDir: string,
  files: ReadonlyArray<SnapshotImageFile>,
  nowSeconds: number,
): Promise<void> {
  await NodeFSP.mkdir(attachmentsDir, { recursive: true });
  for (const file of files) {
    await writeContentAttachmentFile({
      filePath: NodePath.join(attachmentsDir, file.relativePath),
      bytes: file.bytes,
      nowSeconds,
    });
  }
}

class SnapshotImageStoreError extends Schema.TaggedErrorClass<SnapshotImageStoreError>()(
  "SnapshotImageStoreError",
  { cause: Schema.Defect() },
) {}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The snapshot's payload with each inline image swapped for a reference, and
 * the files to write; null when there is nothing to move.
 */
export function externalizeSnapshotImages(input: {
  readonly payload: unknown;
  readonly threadId: string;
}): { readonly payload: unknown; readonly files: ReadonlyArray<SnapshotImageFile> } | null {
  const payload = asRecord(input.payload);
  const data = asRecord(payload?.data);
  if (!payload || !data) return null;

  const files: Array<SnapshotImageFile> = [];
  const moveImages = (result: unknown): unknown => {
    const record = asRecord(result);
    if (!record || !Array.isArray(record.content)) return result;
    let changed = false;
    const content = record.content.map((block) => {
      const image = asRecord(block);
      if (image?.type !== "image") return block;
      // MCP and ACP: { data, mimeType }. Anthropic: { source: { data, media_type } }.
      const source = asRecord(image.source) ?? image;
      const mimeType = [source.mimeType, source.media_type].find(
        (value): value is string => typeof value === "string",
      );
      const base64 = typeof source.data === "string" ? source.data.replace(/\s+/gu, "") : "";
      if (!mimeType || base64.length === 0 || !BASE64_PATTERN.test(base64)) return block;
      const bytes = new Uint8Array(Buffer.from(base64, "base64"));
      const attachmentId = createContentAttachmentId(input.threadId, bytes);
      if (!attachmentId) return block;
      files.push({
        relativePath: `${attachmentId}${inferImageExtension({ mimeType })}`,
        bytes,
      });
      changed = true;
      return { type: "image", mimeType, attachmentId };
    });
    return changed ? { ...record, content } : result;
  };

  const result = moveImages(data.result);
  const item = asRecord(data.item);
  const itemResult = item ? moveImages(item.result) : undefined;
  if (files.length === 0) return null;
  return {
    payload: {
      ...payload,
      data: {
        ...data,
        ...(result !== data.result ? { result } : {}),
        ...(item && itemResult !== item.result ? { item: { ...item, result: itemResult } } : {}),
      },
    },
    files,
  };
}

/**
 * Writes a snapshot activity's images to the attachments directory and
 * returns the activity referencing them. For providers that report an image
 * read or generation by file path (e.g. Antigravity `read_file` or Codex
 * `image_view` / `imageGeneration`) or inline base64 `imageGeneration` result,
 * snapshots the raster image at ingestion time so previews survive temporary
 * file cleanup and deduplicate with `display_image`. Any failure leaves the
 * activity as it was: the row must still land.
 */
export const storeSnapshotImages = Effect.fn("storeSnapshotImages")(function* <
  A extends { readonly payload: unknown },
>(input: {
  readonly activity: A;
  readonly threadId: string;
  readonly attachmentsDir: string;
  readonly workspaceRoot?: string;
}) {
  const externalized = externalizeSnapshotImages({
    payload: input.activity.payload,
    threadId: input.threadId,
  });
  const nowSeconds = (yield* Clock.currentTimeMillis) / 1000;
  if (externalized !== null) {
    return yield* Effect.tryPromise({
      try: async () => {
        await persistSnapshotFiles(input.attachmentsDir, externalized.files, nowSeconds);
        return { ...input.activity, payload: externalized.payload };
      },
      catch: (cause) => new SnapshotImageStoreError({ cause }),
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("snapshot image could not be stored as an attachment", {
          threadId: input.threadId,
          cause: String(cause),
        }).pipe(Effect.as(input.activity)),
      ),
    );
  }

  const rawPayload = asRecord(input.activity.payload);
  const rawData = asRecord(rawPayload?.data);
  if (!rawPayload || !rawData) return input.activity;
  if (toolResultImageAttachmentId(rawPayload) !== null) return input.activity;
  // Claude returns the picture itself, stored above. Until it does, the call may
  // not have run or been allowed, so its file is not ours to copy.
  if (claudeReadImagePath(rawPayload) !== null) return input.activity;

  const normalizedPayload = asRecord(normalizeToolActivityPayload(rawPayload)) ?? rawPayload;
  const readPath = readImageToolOutputPath(normalizedPayload);
  const resolvedPath = readPath
    ? (() => {
        const normalizedPath = normalizeEmbeddedWindowsAbsolutePath(readPath);
        return NodePath.isAbsolute(normalizedPath)
          ? normalizedPath
          : input.workspaceRoot
            ? NodePath.resolve(input.workspaceRoot, normalizedPath)
            : null;
      })()
    : null;
  const diskMimeType = resolvedPath ? rasterMimeTypeForPath(resolvedPath) : null;

  const rawItem = asRecord(rawData.item);
  const inlineGeneratedBase64 =
    isImageGenerationItem(rawItem) && typeof rawItem?.result === "string" ? rawItem.result : null;

  if (!diskMimeType && !inlineGeneratedBase64) return input.activity;

  return yield* Effect.tryPromise({
    try: async () => {
      let bytes: Uint8Array | null = null;
      let mimeType: string | null = null;

      if (resolvedPath && diskMimeType) {
        try {
          const stats = await NodeFSP.stat(resolvedPath);
          if (stats.isFile() && stats.size > 0 && stats.size <= MAX_DISK_READ_IMAGE_BYTES) {
            const diskBytes = new Uint8Array(await NodeFSP.readFile(resolvedPath));
            if (diskBytes.byteLength > 0 && diskBytes.byteLength <= MAX_DISK_READ_IMAGE_BYTES) {
              bytes = diskBytes;
              // Sniff magic bytes first so extension matches display_image even if
              // the saved filename extension differs from the encoded image format.
              mimeType = detectImageMimeFromBytes(diskBytes) ?? diskMimeType;
            }
          }
        } catch (cause) {
          const code = (cause as { readonly code?: unknown }).code;
          if (!inlineGeneratedBase64 && code !== "ENOENT" && code !== "ENOTDIR") throw cause;
        }
      }

      if (!bytes && inlineGeneratedBase64) {
        const decoded = decodeBase64RasterImage(inlineGeneratedBase64, MAX_DISK_READ_IMAGE_BYTES);
        if (decoded) {
          bytes = decoded.bytes;
          mimeType = decoded.mimeType;
        }
      }

      if (!bytes || !mimeType) return input.activity;
      const attachmentId = createContentAttachmentId(input.threadId, bytes);
      if (!attachmentId) return input.activity;
      await persistSnapshotFiles(
        input.attachmentsDir,
        [{ relativePath: `${attachmentId}${inferImageExtension({ mimeType })}`, bytes }],
        nowSeconds,
      );
      return {
        ...input.activity,
        payload: attachStoredImageBlock(rawPayload, rawData, {
          type: "image",
          mimeType,
          attachmentId,
        }),
      };
    },
    catch: (cause) => new SnapshotImageStoreError({ cause }),
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("read image could not be stored as an attachment", {
        threadId: input.threadId,
        cause: String(cause),
      }).pipe(Effect.as(input.activity)),
    ),
  );
});
