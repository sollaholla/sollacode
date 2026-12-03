// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { readImageToolOutputPath, toolResultImageAttachmentId } from "@t3tools/shared/filePreview";
import { normalizeEmbeddedWindowsAbsolutePath } from "@t3tools/shared/path";
import { normalizeToolActivityPayload } from "@t3tools/shared/toolActivity";
import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import { inferImageExtension } from "../imageMime.ts";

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

function attachStoredImageBlock(
  payload: Record<string, unknown>,
  data: Record<string, unknown>,
  block: { readonly type: "image"; readonly mimeType: string; readonly attachmentId: string },
): Record<string, unknown> {
  const existingResult = asRecord(data.result);
  const existingContent = Array.isArray(existingResult?.content) ? existingResult.content : [];
  return {
    ...payload,
    data: {
      ...data,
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
    const filePath = NodePath.join(attachmentsDir, file.relativePath);
    try {
      await NodeFSP.writeFile(filePath, file.bytes, { flag: "wx" });
    } catch (cause) {
      if ((cause as { readonly code?: unknown }).code !== "EEXIST") throw cause;
      // The same picture again: restart its retention clock instead.
      await NodeFSP.utimes(filePath, nowSeconds, nowSeconds);
    }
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
 * Named by the bytes' hash, so the started, updated and completed rows of one
 * call, and an unchanged page snapshotted twice, share a file.
 */
function attachmentIdFor(threadSegment: string, bytes: Uint8Array): string {
  const hash = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  return `${threadSegment}-${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

/**
 * The snapshot's payload with each inline image swapped for a reference, and
 * the files to write; null when there is nothing to move.
 */
export function externalizeSnapshotImages(input: {
  readonly payload: unknown;
  readonly threadId: string;
}): { readonly payload: unknown; readonly files: ReadonlyArray<SnapshotImageFile> } | null {
  const threadSegment = toSafeThreadAttachmentSegment(input.threadId);
  const payload = asRecord(input.payload);
  const data = asRecord(payload?.data);
  if (!threadSegment || !payload || !data) return null;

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
      const attachmentId = attachmentIdFor(threadSegment, bytes);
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
 * read by file path without embedding base64 bytes (e.g. Antigravity
 * `read_file` or Codex `image_view`), snapshots the raster file from disk at
 * ingestion time so previews survive temporary file cleanup. Any failure
 * leaves the activity as it was: the row must still land.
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

  const threadSegment = toSafeThreadAttachmentSegment(input.threadId);
  const rawPayload = asRecord(input.activity.payload);
  const rawData = asRecord(rawPayload?.data);
  if (!threadSegment || !rawPayload || !rawData) return input.activity;
  if (toolResultImageAttachmentId(rawPayload) !== null) return input.activity;

  const normalizedPayload = asRecord(normalizeToolActivityPayload(rawPayload)) ?? rawPayload;
  const readPath = readImageToolOutputPath(normalizedPayload);
  if (!readPath) return input.activity;

  const normalizedPath = normalizeEmbeddedWindowsAbsolutePath(readPath);
  const resolvedPath = NodePath.isAbsolute(normalizedPath)
    ? normalizedPath
    : input.workspaceRoot
      ? NodePath.resolve(input.workspaceRoot, normalizedPath)
      : null;
  if (!resolvedPath) return input.activity;

  const mimeType = rasterMimeTypeForPath(resolvedPath);
  if (!mimeType) return input.activity;

  return yield* Effect.tryPromise({
    try: async () => {
      let stats: Awaited<ReturnType<typeof NodeFSP.stat>>;
      try {
        stats = await NodeFSP.stat(resolvedPath);
      } catch (cause) {
        const code = (cause as { readonly code?: unknown }).code;
        if (code === "ENOENT" || code === "ENOTDIR") return input.activity;
        throw cause;
      }
      if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_DISK_READ_IMAGE_BYTES) {
        return input.activity;
      }
      const bytes = new Uint8Array(await NodeFSP.readFile(resolvedPath));
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_DISK_READ_IMAGE_BYTES) {
        return input.activity;
      }
      const attachmentId = attachmentIdFor(threadSegment, bytes);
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
