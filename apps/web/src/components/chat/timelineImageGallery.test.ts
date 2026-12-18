import { messageImageId } from "@t3tools/client-runtime/state/thread-images";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { TimelineEntry, WorkLogEntry } from "../../session-logic";
import type { ChatImageAttachment } from "../../types";
import {
  collectTimelineImages,
  timelineImagePreview,
  type TimelineImageContext,
} from "./timelineImageGallery";

const at = "2026-10-11T00:00:00Z";
const context: TimelineImageContext = {
  environmentId: EnvironmentId.make("host"),
  threadId: ThreadId.make("thread"),
};

function image(id: string, previewUrl?: string): ChatImageAttachment {
  return {
    type: "image",
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 10,
    ...(previewUrl ? { previewUrl } : {}),
  };
}

function message(id: string, attachments: ChatImageAttachment[]): TimelineEntry {
  return {
    id,
    kind: "message",
    createdAt: at,
    message: {
      id: id as never,
      role: "user",
      text: "",
      turnId: null,
      createdAt: at,
      updatedAt: at,
      streaming: false,
      attachments,
    },
  };
}

function work(entry: Partial<WorkLogEntry> & { readonly id: string }): TimelineEntry {
  return {
    id: entry.id,
    kind: "work",
    createdAt: at,
    entry: { createdAt: at, label: "Tool", tone: "tool", ...entry },
  };
}

const entries: TimelineEntry[] = [
  message("ask", [image("mock", "blob:mock"), image("unsent")]),
  work({
    id: "read",
    readImagePath: "/repo/shot.png",
    readImageInlineSrc: "data:image/png;base64,AA",
  }),
  // A tool row merged from the same activity names the same image again.
  work({ id: "read-update", readImagePath: "/repo/shot.png", readImageSourceActivityId: "read" }),
  work({ id: "snap", snapshotAttachmentId: "page" }),
  work({ id: "old-snap", snapshotImageSrc: "data:image/jpeg;base64,/9j/" }),
];

describe("timeline image gallery", () => {
  it("lists every image in the conversation once, oldest first", () => {
    expect(collectTimelineImages(entries, context.threadId).map((entry) => entry.id)).toEqual([
      messageImageId("mock"),
      "file:read:/repo/shot.png",
      "attachment:page",
      "stored:old-snap",
    ]);
  });

  it("opens an overwritten read image as the agent saw it, the file behind it", () => {
    const rewritten = [
      work({ id: "first", readImagePath: "/repo/shot.png", readImageAttachmentId: "saw-first" }),
    ];
    const fallback = { images: [{ name: "alone", src: "blob:alone" }], index: 0 };
    const preview = timelineImagePreview(rewritten, context, "file:first:/repo/shot.png", fallback);
    expect(preview.images[0]).toEqual({
      name: "shot.png",
      asset: {
        environmentId: context.environmentId,
        resource: { _tag: "attachment", attachmentId: "saw-first" },
        fallbackResource: {
          _tag: "workspace-file",
          threadId: context.threadId,
          path: "/repo/shot.png",
          sourceActivityId: "first",
        },
        revision: "first",
      },
    });
  });

  it("opens on the chosen image with the rest either side", () => {
    const fallback = { images: [{ name: "alone", src: "blob:alone" }], index: 0 };
    const preview = timelineImagePreview(entries, context, "attachment:page", fallback);
    expect(preview).toEqual({
      index: 2,
      images: [
        { name: "mock.png", src: "blob:mock" },
        {
          name: "shot.png",
          asset: {
            environmentId: context.environmentId,
            resource: {
              _tag: "workspace-file",
              threadId: context.threadId,
              path: "/repo/shot.png",
              sourceActivityId: "read",
            },
            revision: "read",
            fallbackSrc: "data:image/png;base64,AA",
          },
        },
        {
          name: "Browser snapshot",
          asset: {
            environmentId: context.environmentId,
            resource: { _tag: "attachment", attachmentId: "page" },
            revision: "snap",
          },
        },
        { name: "Browser snapshot", src: "data:image/jpeg;base64,/9j/" },
      ],
    });
    expect(timelineImagePreview(entries, context, "attachment:gone", fallback)).toBe(fallback);
  });

  it("omits unavailable and expired images from the gallery", () => {
    const expiredAttachment: ChatImageAttachment = {
      ...image("expired", "blob:expired"),
      previewUnavailable: true,
    };
    const withExpired: TimelineEntry[] = [
      message("ask-expired", [image("alive", "blob:alive"), expiredAttachment]),
      work({ id: "snap", snapshotAttachmentId: "page" }),
    ];
    expect(collectTimelineImages(withExpired, context.threadId).map((entry) => entry.id)).toEqual([
      messageImageId("alive"),
      "attachment:page",
    ]);

    const fallback = { images: [{ name: "alone", src: "blob:alone" }], index: 0 };
    const unavailableIds = new Set(["attachment:page"]);
    const preview = timelineImagePreview(
      withExpired,
      context,
      messageImageId("alive"),
      fallback,
      unavailableIds,
    );
    expect(preview).toEqual({
      index: 0,
      images: [{ name: "alive.png", src: "blob:alive" }],
    });
    expect(
      timelineImagePreview(withExpired, context, "attachment:page", fallback, unavailableIds),
    ).toBe(fallback);
  });

  it("includes assistant display_image results immediately without previewUrl, deduplicates across work-log receipts, and distinguishes matching filenames", () => {
    const assistantMessage = (id: string, attachments: ChatImageAttachment[]): TimelineEntry => ({
      id,
      kind: "message",
      createdAt: at,
      message: {
        id: id as never,
        role: "assistant",
        text: "",
        turnId: null,
        createdAt: at,
        updatedAt: at,
        streaming: false,
        attachments,
      },
    });
    const sameNameImage = (id: string, previewUrl?: string): ChatImageAttachment => ({
      type: "image",
      id,
      name: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: 42,
      ...(previewUrl ? { previewUrl } : {}),
    });

    const displayEntries: TimelineEntry[] = [
      // Live display_image before signed previewUrl hydrates, plus matching work-log receipt.
      work({
        id: "wl-display-1",
        displayedImageAttachmentId: "att-live-1",
        displayedImageName: "screenshot.png",
      }),
      assistantMessage("msg-live-1", [sameNameImage("att-live-1")]),
      // Second distinct display_image with the exact same filename.
      assistantMessage("msg-live-2", [
        sameNameImage("att-live-2", "https://host/api/attachments/att-live-2"),
      ]),
      // Preview path reporting the same attachmentId as the second image must deduplicate.
      work({ id: "wl-preview-dup", snapshotAttachmentId: "att-live-2" }),
      // Expired assistant display_image on reopen is hidden via previewUnavailable.
      assistantMessage("msg-expired", [
        { ...sameNameImage("att-expired"), previewUnavailable: true },
      ]),
    ];

    const collected = collectTimelineImages(displayEntries, context.threadId);
    expect(collected).toHaveLength(2);
    expect(collected.map((entry) => entry.name)).toEqual(["screenshot.png", "screenshot.png"]);
    expect(collected[0]?.source).toEqual({
      kind: "asset",
      resource: { _tag: "attachment", attachmentId: "att-live-1" },
      revision: "wl-display-1",
    });
    expect(collected[1]?.source).toEqual({
      kind: "src",
      src: "https://host/api/attachments/att-live-2",
    });

    // Clicking either canonical form (message-attachment:<id> or attachment:<id>) opens the exact image.
    const fallback = { images: [{ name: "alone", src: "blob:alone" }], index: 0 };
    const firstOpened = timelineImagePreview(
      displayEntries,
      context,
      messageImageId("att-live-1"),
      fallback,
    );
    expect(firstOpened.index).toBe(0);
    expect(firstOpened.images).toHaveLength(2);

    const secondOpened = timelineImagePreview(
      displayEntries,
      context,
      "attachment:att-live-2",
      fallback,
    );
    expect(secondOpened.index).toBe(1);
    expect(secondOpened.images[1]).toEqual({
      name: "screenshot.png",
      src: "https://host/api/attachments/att-live-2",
    });

    // Marking one canonical ID unavailable removes it from both sidebar and gallery lookup.
    const afterExpiry = collectTimelineImages(
      displayEntries,
      context.threadId,
      new Set([messageImageId("att-live-1")]),
    );
    expect(afterExpiry.map((entry) => entry.id)).toEqual([messageImageId("att-live-2")]);
  });
});
