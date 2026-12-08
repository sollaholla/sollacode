// @effect-diagnostics nodeBuiltinImport:off
/**
 * Image attachments carried across the remote Messages bridge:
 * - Inbound (Mac → remote agent): reads image attachments from Messages, converts
 *   HEIC/HEIF to model-compatible JPEG, and encodes bounded base64 data URLs.
 * - Outbound (remote agent → Mac): validates image files inside the agent's
 *   allowed folders before queueing them for the Mac to stage and send.
 */
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ChatAttachment } from "@t3tools/contracts";
import { isPathWithinCanonicalRoot, isUncPath } from "@t3tools/shared/fileView";

import { createAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import { inferImageExtension, parseBase64DataUrl } from "../imageMime.ts";
import { prepareModelCompatibleImage } from "../modelImageCompatibility.ts";
import {
  AttachmentRefusedError,
  pruneStagedAttachments,
  type StagedAttachment,
} from "./messagesAttachments.ts";
import {
  REMOTE_MESSAGES_MAX_IMAGE_BYTES,
  REMOTE_MESSAGES_MAX_IMAGE_DATA_URL_LENGTH,
  REMOTE_MESSAGES_MAX_IMAGES,
  type RemoteMessagesImage,
} from "./remoteMessagesProtocol.ts";

const BRIDGE_IMAGE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const BRIDGE_IMAGE_TYPES_LABEL = "PNG, JPEG, HEIC, GIF, or WebP";
/** Combined data-URL budget per bridged message so HTTP bodies stay well below 20 MiB. */
const REMOTE_MESSAGES_MAX_TOTAL_DATA_URL_LENGTH = 16 * 1024 * 1024;
/** Allow larger raw HEIC files up to 25 MiB before JPEG conversion shrinks them under 10 MiB. */
const REMOTE_MESSAGES_MAX_RAW_HEIC_BYTES = 25 * 1024 * 1024;

const realPath = async (filePath: string): Promise<string | null> => {
  if (isUncPath(filePath)) return null;
  try {
    return await NodeFSP.realpath(filePath);
  } catch {
    return null;
  }
};

const isInside = (file: string, root: string): boolean => isPathWithinCanonicalRoot(file, root);

const expandHome = (filePath: string): string =>
  filePath === "~" || filePath.startsWith("~/")
    ? NodePath.join(NodeOS.homedir(), filePath.slice(1))
    : filePath;

const sanitizeFileName = (raw: string, fallback = "image"): string => {
  const base = NodePath.basename(raw.trim()).replace(/[^\p{L}\p{N}._ -]+/gu, "-");
  return base.slice(0, 120) || fallback;
};

const toDataUrl = (mimeType: string, bytes: Uint8Array): string =>
  `data:${mimeType};base64,${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")}`;

export async function prepareInboundBridgeImages(paths: ReadonlyArray<string>): Promise<{
  readonly images: ReadonlyArray<RemoteMessagesImage>;
  readonly omitted: ReadonlyArray<string>;
}> {
  const images: Array<RemoteMessagesImage> = [];
  const omitted: Array<string> = [];
  let totalDataUrlLength = 0;

  for (const rawPath of paths) {
    const filePath = expandHome(rawPath.trim());
    const name = sanitizeFileName(filePath, "attachment");
    if (isUncPath(filePath)) {
      omitted.push(`${name} (network share path refused)`);
      continue;
    }
    const extension = NodePath.extname(filePath).toLowerCase();
    const mimeType = BRIDGE_IMAGE_MIME_BY_EXTENSION[extension];
    if (mimeType === undefined) {
      omitted.push(`${name} (non-image attachment)`);
      continue;
    }
    if (images.length >= REMOTE_MESSAGES_MAX_IMAGES) {
      omitted.push(`${name} (more than ${REMOTE_MESSAGES_MAX_IMAGES} images in one text)`);
      continue;
    }
    let stat: NodeFS.Stats;
    try {
      stat = await NodeFSP.stat(filePath);
    } catch {
      omitted.push(`${name} (file unavailable on Mac)`);
      continue;
    }
    if (!stat.isFile() || stat.size === 0) {
      omitted.push(`${name} (empty file)`);
      continue;
    }
    const maxRawBytes =
      extension === ".heic" || extension === ".heif"
        ? REMOTE_MESSAGES_MAX_RAW_HEIC_BYTES
        : REMOTE_MESSAGES_MAX_IMAGE_BYTES;
    if (stat.size > maxRawBytes) {
      omitted.push(`${name} (too large for bridge)`);
      continue;
    }
    try {
      const rawBytes = await NodeFSP.readFile(filePath);
      const prepared = await prepareModelCompatibleImage({
        bytes: rawBytes,
        mimeType,
        name,
        maxOutputBytes: REMOTE_MESSAGES_MAX_IMAGE_BYTES,
      });
      const dataUrl = toDataUrl(prepared.mimeType, prepared.bytes);
      if (
        dataUrl.length > REMOTE_MESSAGES_MAX_IMAGE_DATA_URL_LENGTH ||
        totalDataUrlLength + dataUrl.length > REMOTE_MESSAGES_MAX_TOTAL_DATA_URL_LENGTH
      ) {
        omitted.push(`${name} (too large for bridge)`);
        continue;
      }
      totalDataUrlLength += dataUrl.length;
      images.push({
        name: sanitizeFileName(prepared.name, "image.jpg"),
        mimeType: prepared.mimeType,
        dataUrl,
      });
    } catch {
      omitted.push(`${name} (could not process image)`);
    }
  }

  return { images, omitted };
}

export async function prepareOutboundBridgeImages(input: {
  readonly paths: ReadonlyArray<string>;
  readonly roots: ReadonlyArray<string>;
}): Promise<ReadonlyArray<RemoteMessagesImage>> {
  if (input.paths.length > REMOTE_MESSAGES_MAX_IMAGES) {
    throw new AttachmentRefusedError(
      `The Messages bridge to the Mac can send at most ${REMOTE_MESSAGES_MAX_IMAGES} images per text; send the rest in another send_text.`,
    );
  }
  const checked: Array<{
    readonly real: string;
    readonly name: string;
    readonly mimeType: string;
  }> = [];
  for (const raw of input.paths) {
    const shown = raw.trim();
    const expanded = expandHome(shown);
    if (expanded.length === 0) {
      throw new AttachmentRefusedError("An attachment path is empty.");
    }
    if (isUncPath(expanded)) {
      throw new AttachmentRefusedError(`${shown} is a network share path, which cannot be sent.`);
    }
    if (!NodePath.isAbsolute(expanded)) {
      throw new AttachmentRefusedError(`${shown} isn't an absolute path. Give the full path.`);
    }
    const extension = NodePath.extname(expanded).toLowerCase();
    const mimeType = BRIDGE_IMAGE_MIME_BY_EXTENSION[extension];
    if (mimeType === undefined) {
      throw new AttachmentRefusedError(
        `${shown} isn't an image type the Mac bridge supports. Send ${BRIDGE_IMAGE_TYPES_LABEL}.`,
      );
    }
    const real = await realPath(expanded);
    if (real === null) {
      throw new AttachmentRefusedError(`There's no file at ${shown}.`);
    }
    if (isUncPath(real)) {
      throw new AttachmentRefusedError(`${shown} is a network share path, which cannot be sent.`);
    }
    if (!input.roots.some((root) => isInside(real, root))) {
      throw new AttachmentRefusedError(
        `${shown} is outside the folders an agent may text files from: its own working folder and the temp folder. Copy the file into your working folder first, then send that copy.`,
      );
    }
    const stat = await NodeFSP.stat(real);
    if (!stat.isFile()) {
      throw new AttachmentRefusedError(`${shown} isn't a file.`);
    }
    if (stat.size === 0) {
      throw new AttachmentRefusedError(`${shown} is empty.`);
    }
    const maxRawBytes =
      extension === ".heic" || extension === ".heif"
        ? REMOTE_MESSAGES_MAX_RAW_HEIC_BYTES
        : REMOTE_MESSAGES_MAX_IMAGE_BYTES;
    if (stat.size > maxRawBytes) {
      throw new AttachmentRefusedError(
        `${shown} is ${Math.ceil(stat.size / (1024 * 1024))} MB; bridged images are limited to ${REMOTE_MESSAGES_MAX_IMAGE_BYTES / (1024 * 1024)} MB.`,
      );
    }
    checked.push({ real, name: sanitizeFileName(real, "image"), mimeType });
  }

  const images: Array<RemoteMessagesImage> = [];
  let totalDataUrlLength = 0;
  for (const entry of checked) {
    const rawBytes = await NodeFSP.readFile(entry.real);
    const prepared = await prepareModelCompatibleImage({
      bytes: rawBytes,
      mimeType: entry.mimeType,
      name: entry.name,
      maxOutputBytes: REMOTE_MESSAGES_MAX_IMAGE_BYTES,
    });
    const dataUrl = toDataUrl(prepared.mimeType, prepared.bytes);
    if (
      dataUrl.length > REMOTE_MESSAGES_MAX_IMAGE_DATA_URL_LENGTH ||
      totalDataUrlLength + dataUrl.length > REMOTE_MESSAGES_MAX_TOTAL_DATA_URL_LENGTH
    ) {
      throw new AttachmentRefusedError(
        `${entry.name} is too large to send together through the Mac Messages bridge. Send fewer or smaller images.`,
      );
    }
    totalDataUrlLength += dataUrl.length;
    images.push({
      name: sanitizeFileName(prepared.name, "image.jpg"),
      mimeType: prepared.mimeType,
      dataUrl,
    });
  }
  return images;
}

export async function stageReceivedBridgeImages(input: {
  readonly images: ReadonlyArray<RemoteMessagesImage>;
  readonly stagingDir: string;
  readonly nowMs: number;
}): Promise<ReadonlyArray<StagedAttachment>> {
  if (input.images.length === 0) return [];
  await pruneStagedAttachments(input.stagingDir, input.nowMs);
  const directory = NodePath.join(
    input.stagingDir,
    `${input.nowMs}-${NodeCrypto.randomBytes(4).toString("hex")}`,
  );
  await NodeFSP.mkdir(directory, { recursive: true });
  const staged: Array<StagedAttachment> = [];
  for (const image of input.images) {
    const parsed = parseBase64DataUrl(image.dataUrl);
    if (!parsed || !parsed.mimeType.startsWith("image/")) continue;
    const bytes = Buffer.from(parsed.base64, "base64");
    if (bytes.byteLength === 0 || bytes.byteLength > REMOTE_MESSAGES_MAX_IMAGE_BYTES) continue;
    const extension = inferImageExtension({ mimeType: parsed.mimeType, fileName: image.name });
    if (extension === ".bin") continue;
    const stem =
      NodePath.basename(image.name, NodePath.extname(image.name))
        .replace(/[^\p{L}\p{N}._ -]+/gu, "-")
        .slice(0, 60) || "image";
    const name = `${stem}-${NodeCrypto.randomBytes(3).toString("hex")}${extension}`;
    const filePath = NodePath.join(directory, name);
    await NodeFSP.writeFile(filePath, bytes);
    staged.push({ path: filePath, name });
  }
  return staged;
}

export async function persistBridgeImagesForThread(input: {
  readonly threadId: string;
  readonly attachmentsDir: string;
  readonly images: ReadonlyArray<RemoteMessagesImage>;
}): Promise<ReadonlyArray<ChatAttachment>> {
  const persisted: Array<ChatAttachment> = [];
  for (const image of input.images) {
    const parsed = parseBase64DataUrl(image.dataUrl);
    if (!parsed || !parsed.mimeType.startsWith("image/")) continue;
    const bytes = Buffer.from(parsed.base64, "base64");
    if (bytes.byteLength === 0 || bytes.byteLength > REMOTE_MESSAGES_MAX_IMAGE_BYTES) continue;
    const prepared = await prepareModelCompatibleImage({
      bytes,
      mimeType: parsed.mimeType,
      name: sanitizeFileName(image.name, "image"),
      maxOutputBytes: REMOTE_MESSAGES_MAX_IMAGE_BYTES,
    });
    const attachmentId = createAttachmentId(input.threadId);
    if (!attachmentId) continue;
    const attachment = {
      type: "image" as const,
      id: attachmentId,
      name: prepared.name,
      mimeType: prepared.mimeType,
      sizeBytes: prepared.bytes.byteLength,
    };
    const filePath = resolveAttachmentPath({
      attachmentsDir: input.attachmentsDir,
      attachment,
    });
    if (!filePath) continue;
    await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
    await NodeFSP.writeFile(filePath, prepared.bytes);
    persisted.push(attachment);
  }
  return persisted;
}
