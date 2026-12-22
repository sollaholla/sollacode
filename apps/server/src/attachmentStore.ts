// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type { ChatAttachment } from "@t3tools/contracts";

import {
  normalizeAttachmentRelativePath,
  resolveAttachmentRelativePath,
} from "./attachmentPaths.ts";
import { inferImageExtension, SAFE_IMAGE_FILE_EXTENSIONS } from "./imageMime.ts";

const ATTACHMENT_FILENAME_EXTENSIONS = [...SAFE_IMAGE_FILE_EXTENSIONS, ".wav", ".bin"];
const ATTACHMENT_ID_THREAD_SEGMENT_MAX_CHARS = 80;
const ATTACHMENT_ID_THREAD_SEGMENT_PATTERN = "[a-z0-9_]+(?:-[a-z0-9_]+)*";
const ATTACHMENT_ID_UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ATTACHMENT_ID_PATTERN = new RegExp(
  `^(${ATTACHMENT_ID_THREAD_SEGMENT_PATTERN})-(${ATTACHMENT_ID_UUID_PATTERN})$`,
  "i",
);

export function toSafeThreadAttachmentSegment(threadId: string): string | null {
  const segment = threadId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gi, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, ATTACHMENT_ID_THREAD_SEGMENT_MAX_CHARS)
    .replace(/[-_]+$/g, "");
  if (segment.length === 0) {
    return null;
  }
  return segment;
}

export function createAttachmentId(threadId: string): string | null {
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  if (!threadSegment) {
    return null;
  }
  return `${threadSegment}-${NodeCrypto.randomUUID()}`;
}

/**
 * Content-addressed attachment ID scoped to a thread.
 * Uses the same UUID-shaped format as `createAttachmentId` so identical bytes
 * stored by tool-result snapshotting and `display_image` in one thread share
 * a file and deduplicate.
 */
export function createContentAttachmentId(threadId: string, bytes: Uint8Array): string | null {
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  if (!threadSegment) {
    return null;
  }
  const hash = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  return `${threadSegment}-${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

/**
 * Stores bytes under their content-addressed name and returns whether this call
 * created the file, so a caller that later fails only removes its own. A file
 * already holding the bytes just has its retention clock restarted; one cut
 * short by a crash or a full disk is written again.
 */
export async function writeContentAttachmentFile(input: {
  readonly filePath: string;
  readonly bytes: Uint8Array;
  readonly nowSeconds: number;
}): Promise<boolean> {
  try {
    await NodeFSP.writeFile(input.filePath, input.bytes, { flag: "wx" });
    return true;
  } catch (cause) {
    if ((cause as { readonly code?: unknown }).code !== "EEXIST") throw cause;
  }
  const { size } = await NodeFSP.stat(input.filePath);
  if (size === input.bytes.byteLength) {
    await NodeFSP.utimes(input.filePath, input.nowSeconds, input.nowSeconds);
  } else {
    await NodeFSP.writeFile(input.filePath, input.bytes);
  }
  return false;
}

export function parseThreadSegmentFromAttachmentId(attachmentId: string): string | null {
  const normalizedId = normalizeAttachmentRelativePath(attachmentId);
  if (!normalizedId || normalizedId.includes("/") || normalizedId.includes(".")) {
    return null;
  }
  const match = normalizedId.match(ATTACHMENT_ID_PATTERN);
  if (!match) {
    return null;
  }
  return match[1]?.toLowerCase() ?? null;
}

export function attachmentRelativePath(attachment: ChatAttachment): string {
  switch (attachment.type) {
    case "audio":
      return `${attachment.id}.wav`;
    case "image": {
      const extension = inferImageExtension({
        mimeType: attachment.mimeType,
        fileName: attachment.name,
      });
      return `${attachment.id}${extension}`;
    }
  }
}

/** Images are removed with the chat that owns their persisted attachment ID. */
export function ownedChatImagePath(
  ownerSegment: string,
  attachment: ChatAttachment,
): string | null {
  return attachment.type === "image" &&
    parseThreadSegmentFromAttachmentId(attachment.id) === ownerSegment
    ? attachmentRelativePath(attachment)
    : null;
}

export function resolveAttachmentPath(input: {
  readonly attachmentsDir: string;
  readonly attachment: ChatAttachment;
}): string | null {
  return resolveAttachmentRelativePath({
    attachmentsDir: input.attachmentsDir,
    relativePath: attachmentRelativePath(input.attachment),
  });
}

export const resolveAttachmentPathByIdEffect = Effect.fn(
  "attachmentStore.resolveAttachmentPathByIdEffect",
)(function* (input: { readonly attachmentsDir: string; readonly attachmentId: string }) {
  const normalizedId = normalizeAttachmentRelativePath(input.attachmentId);
  if (!normalizedId || normalizedId.includes("/") || normalizedId.includes(".")) {
    return null;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  for (const extension of ATTACHMENT_FILENAME_EXTENSIONS) {
    const maybePath = resolveAttachmentRelativePath({
      attachmentsDir: input.attachmentsDir,
      relativePath: `${normalizedId}${extension}`,
    });
    if (!maybePath) continue;
    const exists = yield* fileSystem.exists(maybePath).pipe(Effect.orElseSucceed(() => false));
    if (exists) {
      return maybePath;
    }
  }
  return null;
});
