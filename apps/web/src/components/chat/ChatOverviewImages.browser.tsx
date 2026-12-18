import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { messageImageId, type ThreadImage } from "@t3tools/client-runtime/state/thread-images";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "../../index.css";
import { ChatOverviewPanel } from "./ChatOverviewPanel";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";

const THREAD_REF: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-local"),
  threadId: ThreadId.make("chat-visual"),
};

// Tiny inline 1x1 PNG data URLs with distinct colors so Chromium decodes real images offline.
const PNG_BLUE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PNG_GREEN =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("ChatOverviewPanel Images sidebar browser geometry", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
  });

  afterEach(() => {
    document.documentElement.classList.remove("dark");
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders proportional non-overlapping thumbnails in light and dark modes with zero clipping and accurate click selection", async () => {
    const images: ThreadImage[] = [
      {
        id: messageImageId("att-1"),
        name: "screenshot.png",
        source: { kind: "src", src: PNG_BLUE },
      },
      {
        id: messageImageId("att-2"),
        name: "screenshot.png",
        source: { kind: "src", src: PNG_GREEN },
      },
      { id: "attachment:preview-3", name: "preview.png", source: { kind: "src", src: PNG_BLUE } },
      { id: messageImageId("att-4"), name: "detail.png", source: { kind: "src", src: PNG_GREEN } },
    ];
    const onOpenImage = vi.fn<(imageId: string, fallback: ExpandedImagePreview) => void>();
    const root = createRoot(container);

    try {
      for (const theme of ["light", "dark"] as const) {
        document.documentElement.classList.toggle("dark", theme === "dark");
        for (const panelWidth of [220, 268] as const) {
          await page.viewport(Math.max(420, panelWidth + 80), 640);
          await act(async () => {
            root.render(
              <div className="relative h-[560px] w-full bg-background text-foreground">
                <ChatOverviewPanel
                  threadRef={THREAD_REF}
                  isServerThread={false}
                  resolvedTheme={theme}
                  panelWidth={panelWidth}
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
                  messageCount={2}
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
                  onOpenImage={onOpenImage}
                />
              </div>,
            );
          });
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );

          const aside = container.querySelector<HTMLElement>('[data-chat-overview-panel="true"]')!;
          const section = aside.querySelector<HTMLElement>('[data-chat-overview-images="true"]')!;
          const tiles = Array.from(
            section.querySelectorAll<HTMLButtonElement>("[data-chat-overview-image]"),
          );
          expect(tiles).toHaveLength(4);
          expect(aside.scrollWidth).toBeLessThanOrEqual(aside.clientWidth + 1);
          expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth + 1);

          const asideRect = aside.getBoundingClientRect();
          for (const tile of tiles) {
            const rect = tile.getBoundingClientRect();
            expect(rect.width).toBeGreaterThanOrEqual(48);
            expect(Math.abs(rect.width - rect.height)).toBeLessThanOrEqual(2);
            expect(rect.left).toBeGreaterThanOrEqual(asideRect.left - 1);
            expect(rect.right).toBeLessThanOrEqual(asideRect.right + 1);
          }

          // First three tiles sit side by side on row 1 without overlap; 4th wraps cleanly to row 2.
          const r0 = tiles[0]!.getBoundingClientRect();
          const r1 = tiles[1]!.getBoundingClientRect();
          const r2 = tiles[2]!.getBoundingClientRect();
          const r3 = tiles[3]!.getBoundingClientRect();
          expect(r0.right).toBeLessThanOrEqual(r1.left + 1);
          expect(r1.right).toBeLessThanOrEqual(r2.left + 1);
          expect(r3.top).toBeGreaterThanOrEqual(r0.bottom - 1);
        }
      }

      // Clicking the second matching-filename tile opens att-2 specifically.
      const secondTile = container.querySelector<HTMLButtonElement>(
        `[data-chat-overview-image="${messageImageId("att-2")}"]`,
      )!;
      await act(async () => {
        secondTile.click();
      });
      expect(onOpenImage).toHaveBeenCalledTimes(1);
      expect(onOpenImage.mock.calls[0]?.[0]).toBe(messageImageId("att-2"));
    } finally {
      await act(async () => root.unmount());
    }
  });
});
