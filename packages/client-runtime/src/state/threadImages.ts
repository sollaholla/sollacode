import { EventId, type AssetResource, type ThreadId } from "@t3tools/contracts";

import type { WorkLogImage } from "./workLogImages.ts";

/** Where a viewer gets an image the conversation shows: bytes in hand, or an asset to fetch. */
export type ThreadImageSource =
  | { readonly kind: "src"; readonly src: string }
  | {
      readonly kind: "asset";
      readonly resource: AssetResource;
      /** Changes when the same path is read again, so a client can fetch the new bytes. */
      readonly revision: string;
      /**
       * Fetched when `resource` can't be: a read image's file, behind the copy
       * the host kept of what the agent saw, which expires with attachments.
       */
      readonly fallbackResource?: AssetResource;
      /** The copy a read tool returned, shown when the asset can't be fetched. */
      readonly fallbackSrc?: string;
    };

/** One image in a conversation's gallery, which a viewer pages through oldest first. */
export interface ThreadImage {
  readonly id: string;
  readonly name: string;
  readonly source: ThreadImageSource;
}

const MESSAGE_IMAGE_ID_PREFIX = "message-attachment:";
const ATTACHMENT_IMAGE_ID_PREFIX = "attachment:";

/** How a gallery names an image someone attached to a message. */
export function messageImageId(attachmentId: string): string {
  return `${MESSAGE_IMAGE_ID_PREFIX}${attachmentId}`;
}

/**
 * Extracts the host attachment id from a gallery image id when one is encoded,
 * across both message attachments (`message-attachment:<id>`) and work-log
 * attachment images (`attachment:<id>`).
 */
export function attachmentIdFromImageId(imageId: string): string | null {
  if (imageId.startsWith(MESSAGE_IMAGE_ID_PREFIX)) {
    const id = imageId.slice(MESSAGE_IMAGE_ID_PREFIX.length);
    return id.length > 0 ? id : null;
  }
  if (imageId.startsWith(ATTACHMENT_IMAGE_ID_PREFIX)) {
    const id = imageId.slice(ATTACHMENT_IMAGE_ID_PREFIX.length);
    return id.length > 0 ? id : null;
  }
  return null;
}

/**
 * Returns the canonical host attachment id backing a `ThreadImage`, if any.
 * Separate images with identical filenames have distinct attachment ids and
 * are never merged.
 */
export function threadImageAttachmentId(image: ThreadImage): string | null {
  if (image.source.kind === "asset" && image.source.resource._tag === "attachment") {
    return image.source.resource.attachmentId;
  }
  return attachmentIdFromImageId(image.id);
}

/**
 * Canonical deduplication key for a conversation image: collapses entries that
 * refer to the exact same host attachment across inline `display_image`
 * messages and work-log/preview receipts, while keeping distinct images with
 * matching filenames separate.
 */
export function threadImageDedupKey(image: ThreadImage): string {
  const attachmentId = threadImageAttachmentId(image);
  return attachmentId !== null ? `${ATTACHMENT_IMAGE_ID_PREFIX}${attachmentId}` : image.id;
}

/**
 * Whether `image` matches a requested `imageId`, accounting for canonical
 * attachment-id deduplication between `message-attachment:<id>` and
 * `attachment:<id>`.
 */
export function matchesThreadImageId(image: ThreadImage, imageId: string): boolean {
  if (image.id === imageId) return true;
  const targetAttachmentId = attachmentIdFromImageId(imageId);
  if (targetAttachmentId === null) return false;
  return threadImageAttachmentId(image) === targetAttachmentId;
}

/**
 * Whether `image` is marked unavailable in `unavailableIds`, matching either
 * its exact id or its canonical attachment id alias.
 */
export function isThreadImageUnavailable(
  image: ThreadImage,
  unavailableIds: ReadonlySet<string> | undefined,
): boolean {
  if (!unavailableIds || unavailableIds.size === 0) return false;
  if (unavailableIds.has(image.id)) return true;
  const attachmentId = threadImageAttachmentId(image);
  if (attachmentId === null) return false;
  return (
    unavailableIds.has(messageImageId(attachmentId)) ||
    unavailableIds.has(`${ATTACHMENT_IMAGE_ID_PREFIX}${attachmentId}`)
  );
}

/**
 * A work-log image as the gallery shows it. A read file needs its thread to be
 * fetched, so without one only the copy the tool returned can stand in.
 */
export function workLogThreadImage(
  image: WorkLogImage,
  threadId: ThreadId | null,
): ThreadImage | null {
  const { id, name } = image;
  if (image.kind === "stored") return { id, name, source: { kind: "src", src: image.src } };
  if (image.kind === "attachment") {
    return {
      id,
      name,
      source: {
        kind: "asset",
        resource: { _tag: "attachment", attachmentId: image.attachmentId },
        revision: image.revision,
      },
    };
  }
  if (threadId === null) {
    if (image.attachmentId) {
      return {
        id,
        name,
        source: {
          kind: "asset",
          resource: { _tag: "attachment", attachmentId: image.attachmentId },
          revision: image.revision,
          ...(image.inlineSrc ? { fallbackSrc: image.inlineSrc } : {}),
        },
      };
    }
    return image.inlineSrc ? { id, name, source: { kind: "src", src: image.inlineSrc } } : null;
  }
  const file: AssetResource = {
    _tag: "workspace-file",
    threadId,
    path: image.path,
    sourceActivityId: EventId.make(image.sourceActivityId),
  };
  // The tile shows the copy the host kept of what the agent saw, so opening it
  // must too: the file may have been overwritten since, and showing that
  // would open a different picture from the one tapped.
  return {
    id,
    name,
    source: {
      kind: "asset",
      ...(image.attachmentId
        ? {
            resource: { _tag: "attachment", attachmentId: image.attachmentId },
            fallbackResource: file,
          }
        : { resource: file }),
      revision: image.revision,
      ...(image.inlineSrc ? { fallbackSrc: image.inlineSrc } : {}),
    },
  };
}

/** Collects a conversation's images in the order given, deduplicating by canonical attachment id (never by filename). */
export function collectThreadImages(images: Iterable<ThreadImage | null>): ThreadImage[] {
  const byKey = new Map<string, ThreadImage>();
  for (const image of images) {
    if (image === null) continue;
    const key = threadImageDedupKey(image);
    if (!byKey.has(key)) byKey.set(key, image);
  }
  return [...byKey.values()];
}
