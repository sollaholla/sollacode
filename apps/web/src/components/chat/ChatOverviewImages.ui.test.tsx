// @vitest-environment happy-dom
import {
  EnvironmentId,
  ThreadId,
  type AssetResource,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { messageImageId } from "@t3tools/client-runtime/state/thread-images";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { TimelineEntry, WorkLogEntry } from "../../session-logic";
import type { ChatImageAttachment } from "../../types";
import { ChatOverviewPanel } from "./ChatOverviewPanel";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { collectTimelineImages, timelineImagePreview } from "./timelineImageGallery";

const assetFixture = vi.hoisted(() => ({
  urlsByAttachmentId: new Map<string, string>(),
  notFoundAttachmentIds: new Set<string>(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomRefresh: () => vi.fn(),
}));

vi.mock("~/assets/assetUrls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/assets/assetUrls")>();
  return {
    ...actual,
    useAssetUrlState: (_environmentId: EnvironmentId, resource: AssetResource) => {
      if (resource._tag === "attachment") {
        if (assetFixture.notFoundAttachmentIds.has(resource.attachmentId)) {
          return { _tag: "Failure" as const, notFound: true };
        }
        const url = assetFixture.urlsByAttachmentId.get(resource.attachmentId);
        if (url) {
          return { _tag: "Success" as const, url };
        }
      }
      return { _tag: "Initial" as const };
    },
  };
});

const ENV_ID = EnvironmentId.make("env-local");
const CHAT_A: ScopedThreadRef = { environmentId: ENV_ID, threadId: ThreadId.make("chat-a") };
const CHAT_B: ScopedThreadRef = { environmentId: ENV_ID, threadId: ThreadId.make("chat-b") };
const AT = "2026-12-18T10:00:00.000Z";

function makeAssistantImageEntry(
  messageId: string,
  attachments: ChatImageAttachment[],
): TimelineEntry {
  return {
    id: messageId,
    kind: "message",
    createdAt: AT,
    message: {
      id: messageId as never,
      role: "assistant",
      text: "",
      turnId: null,
      createdAt: AT,
      updatedAt: AT,
      streaming: false,
      attachments,
    },
  };
}

function makeWorkEntry(entry: Partial<WorkLogEntry> & { readonly id: string }): TimelineEntry {
  return {
    id: entry.id,
    kind: "work",
    createdAt: AT,
    entry: { createdAt: AT, label: "Tool", tone: "tool", ...entry },
  };
}

function SidebarHarness(props: {
  readonly threadRef: ScopedThreadRef;
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly onExpand: (preview: ExpandedImagePreview) => void;
}) {
  const [unavailableByThread, setUnavailableByThread] = useState<
    Readonly<Record<string, ReadonlySet<string>>>
  >({});
  const key = `${props.threadRef.environmentId}:${props.threadRef.threadId}`;
  const unavailableIds = unavailableByThread[key] ?? new Set<string>();
  const images = collectTimelineImages(props.entries, props.threadRef.threadId, unavailableIds);

  return (
    <ChatOverviewPanel
      threadRef={props.threadRef}
      isServerThread={false}
      resolvedTheme="dark"
      panelWidth={260}
      gitStatus={null}
      isGitRepo={false}
      isWorktree={false}
      sideChats={[]}
      sideChatAvailable={false}
      artifactsOverride={[]}
      discoveredPortsOverride={[]}
      taskList={null}
      hasProposedPlan={false}
      planSidebarLabel="Tasks"
      runningBackgroundTasks={[]}
      images={images}
      terminals={[]}
      browserTabs={[]}
      filesAvailable={false}
      diffAvailable={false}
      remoteEnvironmentLabel={null}
      messageCount={1}
      checkpointCount={0}
      onCollapse={vi.fn()}
      onOpenDiff={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenFiles={vi.fn()}
      onOpenSideChat={vi.fn()}
      onAddSideChat={vi.fn()}
      onOpenPlan={vi.fn()}
      onOpenArtifact={vi.fn()}
      onOpenTerminal={vi.fn()}
      onOpenPort={vi.fn()}
      onOpenBrowserTab={vi.fn()}
      onOpenImage={(imageId, fallback) => {
        props.onExpand(
          timelineImagePreview(
            props.entries,
            { environmentId: props.threadRef.environmentId, threadId: props.threadRef.threadId },
            imageId,
            fallback,
            unavailableIds,
          ),
        );
      }}
      onImageUnavailable={(imageId) => {
        setUnavailableByThread((prev) => {
          const current = prev[key] ?? new Set<string>();
          if (current.has(imageId)) return prev;
          const next = new Set(current);
          next.add(imageId);
          return { ...prev, [key]: next };
        });
      }}
    />
  );
}

describe("ChatOverviewPanel Images sidebar interactions", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    assetFixture.urlsByAttachmentId.clear();
    assetFixture.notFoundAttachmentIds.clear();
    container = document.createElement("div");
    document.body.append(container);
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
  });

  it("shows live display_image results immediately, deduplicates previews, distinguishes matching filenames, isolates chats, and drops expired images", async () => {
    assetFixture.urlsByAttachmentId.set("att-a1", "https://host/api/attachments/att-a1");
    assetFixture.urlsByAttachmentId.set("att-a2", "https://host/api/attachments/att-a2");
    assetFixture.urlsByAttachmentId.set("att-b1", "https://host/api/attachments/att-b1");

    const chatAEntries: TimelineEntry[] = [
      // Immediate live display_image (no previewUrl yet) + matching work-log receipt -> 1 entry.
      makeWorkEntry({
        id: "wl-a1",
        displayedImageAttachmentId: "att-a1",
        displayedImageName: "screenshot.png",
      }),
      makeAssistantImageEntry("msg-a1", [
        {
          type: "image",
          id: "att-a1",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 128,
        },
      ]),
      // Second distinct display_image with the exact same filename.
      makeAssistantImageEntry("msg-a2", [
        {
          type: "image",
          id: "att-a2",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 256,
          previewUrl: "https://host/api/attachments/att-a2",
        },
      ]),
      // Preview path reporting att-a2 must not create a duplicate thumbnail.
      makeWorkEntry({ id: "wl-a2-dup", snapshotAttachmentId: "att-a2" }),
      // Expired image that returns 404 notFound from host asset resolver.
      makeAssistantImageEntry("msg-a-gone", [
        {
          type: "image",
          id: "att-a-gone",
          name: "expired.png",
          mimeType: "image/png",
          sizeBytes: 64,
        },
      ]),
    ];
    assetFixture.notFoundAttachmentIds.add("att-a-gone");

    const chatBEntries: TimelineEntry[] = [
      makeAssistantImageEntry("msg-b1", [
        {
          type: "image",
          id: "att-b1",
          name: "other-chat.png",
          mimeType: "image/png",
          sizeBytes: 99,
        },
      ]),
    ];

    const onExpand = vi.fn<(preview: ExpandedImagePreview) => void>();
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <SidebarHarness threadRef={CHAT_A} entries={chatAEntries} onExpand={onExpand} />,
        );
      });

      // Expired att-a-gone was pruned via onImageUnavailable; 2 distinct screenshot.png tiles remain.
      const tilesA = Array.from(
        container.querySelectorAll<HTMLButtonElement>("[data-chat-overview-image]"),
      );
      expect(tilesA).toHaveLength(2);
      expect(tilesA.map((tile) => tile.getAttribute("data-chat-overview-image"))).toEqual([
        "attachment:att-a1",
        messageImageId("att-a2"),
      ]);

      // Clicking the second screenshot.png opens index 1 (att-a2), not att-a1.
      await act(async () => {
        tilesA[1]!.click();
      });
      expect(onExpand).toHaveBeenCalledTimes(1);
      expect(onExpand.mock.calls[0]?.[0]).toMatchObject({
        index: 1,
        images: [
          {
            name: "screenshot.png",
            asset: { resource: { _tag: "attachment", attachmentId: "att-a1" } },
          },
          {
            name: "screenshot.png",
            src: "https://host/api/attachments/att-a2",
          },
        ],
      });

      // Clicking the first tile opens index 0 (att-a1).
      await act(async () => {
        tilesA[0]!.click();
      });
      expect(onExpand).toHaveBeenCalledTimes(2);
      expect(onExpand.mock.calls[1]?.[0].index).toBe(0);

      // Switching to Chat B strictly isolates images — zero Chat A images remain.
      await act(async () => {
        root.render(
          <SidebarHarness threadRef={CHAT_B} entries={chatBEntries} onExpand={onExpand} />,
        );
      });
      const tilesB = Array.from(
        container.querySelectorAll<HTMLButtonElement>("[data-chat-overview-image]"),
      );
      expect(tilesB).toHaveLength(1);
      expect(tilesB[0]?.getAttribute("data-chat-overview-image")).toBe(messageImageId("att-b1"));

      // Reopening Chat A with persisted hydrated previewUrls restores retained images cleanly.
      const reopenedChatAEntries: TimelineEntry[] = [
        makeAssistantImageEntry("msg-a1", [
          {
            type: "image",
            id: "att-a1",
            name: "screenshot.png",
            mimeType: "image/png",
            sizeBytes: 128,
            previewUrl: "https://host/api/attachments/att-a1",
          },
        ]),
        makeAssistantImageEntry("msg-a2", [
          {
            type: "image",
            id: "att-a2",
            name: "screenshot.png",
            mimeType: "image/png",
            sizeBytes: 256,
            previewUrl: "https://host/api/attachments/att-a2",
          },
        ]),
        makeAssistantImageEntry("msg-a-gone", [
          {
            type: "image",
            id: "att-a-gone",
            name: "expired.png",
            mimeType: "image/png",
            sizeBytes: 64,
            previewUnavailable: true,
          },
        ]),
      ];
      await act(async () => {
        root.render(
          <SidebarHarness threadRef={CHAT_A} entries={reopenedChatAEntries} onExpand={onExpand} />,
        );
      });
      const reopenedTiles = Array.from(
        container.querySelectorAll<HTMLButtonElement>("[data-chat-overview-image]"),
      );
      expect(reopenedTiles).toHaveLength(2);
      expect(reopenedTiles.map((tile) => tile.getAttribute("data-chat-overview-image"))).toEqual([
        messageImageId("att-a1"),
        messageImageId("att-a2"),
      ]);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
