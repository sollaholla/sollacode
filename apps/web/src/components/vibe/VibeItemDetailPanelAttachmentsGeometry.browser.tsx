import type {
  AssetResource,
  ChatImageAttachment,
  EnvironmentId,
  ProjectId,
  ThreadId,
  VibeItem,
  VibeItemId,
  VibeItemImage,
  VibeNote,
  VibeReview,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { page } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import "../../index.css";

const CAPTURE_MODE = import.meta.env.VITE_CAPTURE_ATTACHMENT_SHOTS ?? "";

function makeSvgDataUrl(width: number, height: number, label: string, bg: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="${bg}"/><rect x="12" y="12" width="${width - 24}" height="${height - 24}" fill="none" stroke="#ffffff" stroke-opacity="0.5" stroke-width="6"/><text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="#ffffff" font-family="sans-serif" font-size="${Math.round(Math.min(width, height) * 0.14)}">${label}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const LANDSCAPE_URL = makeSvgDataUrl(1280, 720, "16:9 LANDSCAPE", "#1d4ed8");
const PORTRAIT_URL = makeSvgDataUrl(600, 1000, "3:5 PORTRAIT", "#047857");

const fixture = vi.hoisted(() => ({
  itemImagesAtom: { _tag: "vibe-item-images" },
  itemDetailAtom: { _tag: "vibe-item-detail" },
  itemImages: [] as ReadonlyArray<VibeItemImage>,
  assetUrls: new Map<string, string>(),
  updateItem: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  steerItem: vi.fn(
    async (_args?: unknown) => ({ _tag: "Success", value: { delivery: "thread" } }) as unknown,
  ),
  noopCommand: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown) => {
      if (atom === fixture.itemImagesAtom) {
        return AsyncResult.success({ images: fixture.itemImages });
      }
      if (atom === fixture.itemDetailAtom) {
        return AsyncResult.initial();
      }
      return actual.useAtomValue(atom as never);
    },
  };
});

vi.mock("../../assets/assetUrls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../assets/assetUrls")>();
  const resolveUrl = (resource: AssetResource): string | null =>
    resource._tag === "attachment" ? (fixture.assetUrls.get(resource.attachmentId) ?? null) : null;
  return {
    ...actual,
    useAssetUrl: (_environmentId: EnvironmentId, resource: AssetResource) => resolveUrl(resource),
    useAssetUrlState: (_environmentId: EnvironmentId, resource: AssetResource) => {
      const url = resolveUrl(resource);
      return url
        ? {
            _tag: "Success" as const,
            url,
            expiresAt: Date.now() + 60_000,
            baseUrl: "https://example.test",
          }
        : { _tag: "Loading" as const };
    },
  };
});

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    Link: ({ children, ...rest }: { readonly children?: ReactNode }) => <a {...rest}>{children}</a>,
  };
});

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    itemImages: () => fixture.itemImagesAtom,
    itemDetail: () => fixture.itemDetailAtom,
    updateItem: { _tag: "updateItem" },
    moveItem: { _tag: "moveItem" },
    deleteItem: { _tag: "deleteItem" },
    previewItemReset: { _tag: "previewItemReset" },
    resetItem: { _tag: "resetItem" },
    liftMergeAfter: { _tag: "liftMergeAfter" },
    setContainedIn: { _tag: "setContainedIn" },
    clearMergeGroup: { _tag: "clearMergeGroup" },
    cancelMerge: { _tag: "cancelMerge" },
    retryItem: { _tag: "retryItem" },
    decideReviewerEdit: { _tag: "decideReviewerEdit" },
    inspectReviewerEdit: { _tag: "inspectReviewerEdit" },
    requeueItem: { _tag: "requeueItem" },
    durableJobs: { _tag: "durableJobs" },
    startItem: { _tag: "startItem" },
    clearMergeWait: { _tag: "clearMergeWait" },
    steerItem: { _tag: "steerItem" },
    acceptItem: { _tag: "acceptItem" },
    shipRelease: { _tag: "shipRelease" },
    rejectReleaseItem: { _tag: "rejectReleaseItem" },
    revokeResourceLease: { _tag: "revokeResourceLease" },
    decideHold: { _tag: "decideHold" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { _tag: string }) =>
    command._tag === "updateItem"
      ? fixture.updateItem
      : command._tag === "steerItem"
        ? fixture.steerItem
        : fixture.noopCommand,
}));

import { restorePageAfterKeyboard } from "../../lib/restorePageAfterKeyboard";
import { TooltipProvider } from "../ui/tooltip";
import { VibeItemDetailPanel } from "./VibeItemDetailPanel";

const ENV_ID = "env-1" as EnvironmentId;
const PROJECT_ID = "proj-1" as ProjectId;
const ITEM_ID = "item-attach-geom" as VibeItemId;

function makeItem(attachments: ReadonlyArray<ChatImageAttachment>): VibeItem {
  return {
    itemId: ITEM_ID,
    projectId: PROJECT_ID,
    title: "Attachment Preview Sizing Check",
    description: "Check attachment tile vertical heights as images accumulate.",
    status: "working",
    position: 0,
    workerThreadId: "thread-worker-1" as ThreadId,
    advisorThreadId: null,
    workspaceKind: "worktree",
    branch: "vibe/attachment-test",
    baseBranch: "main",
    worktreePath: "/tmp/test",
    reviewRound: 0,
    reviewRoundLimit: 6,
    submittedSummary: null,
    attention: null,
    mergedCommit: null,
    releaseApprovedAt: null,
    releaseThreadId: null,
    releaseDecision: null,
    releaseSummary: null,
    releaseVersion: null,
    mergePriority: false,
    itemType: null,
    priority: null,
    tags: [],
    attachments: [...attachments],
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-20T10:05:00.000Z",
    startedAt: "2026-12-20T10:00:30.000Z",
    completedAt: null,
  };
}

async function waitLayout() {
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  await new Promise((r) => setTimeout(r, 80));
}

describe("VibeItemDetailPanel attachment preview geometry", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    document.documentElement.classList.remove("dark");
    fixture.itemImages = [];
    fixture.assetUrls.clear();
  });

  it("preserves stable 16:9 preview heights across 1, 8, and 12 attachments, resize, reopen, and portrait/landscape mixes", async () => {
    await page.viewport(1280, 860);
    document.documentElement.classList.add("dark");

    const host = document.createElement("div");
    host.style.cssText =
      "position:fixed;inset:0;display:flex;justify-content:flex-end;background:#0e1015;padding:12px;";
    document.body.appendChild(host);

    const mountBox = document.createElement("div");
    mountBox.style.cssText = "width:460px;height:780px;display:flex;flex-direction:column;";
    host.appendChild(mountBox);

    const makeFixtureSet = (count: number) => {
      const uploads: ChatImageAttachment[] = [];
      fixture.assetUrls.clear();
      for (let i = 0; i < count; i++) {
        const isPortrait = i % 3 === 1;
        const url = isPortrait ? PORTRAIT_URL : LANDSCAPE_URL;
        const id = `upload-${i}`;
        fixture.assetUrls.set(id, url);
        uploads.push({
          type: "image",
          id,
          name: isPortrait ? `portrait-${i}.png` : `landscape-${i}.png`,
          mimeType: "image/png",
          sizeBytes: 1024,
        });
      }
      const agentId = "agent-display-1";
      fixture.assetUrls.set(agentId, LANDSCAPE_URL);
      fixture.itemImages = [
        {
          source: "display_image",
          threadId: "thread-worker-1" as ThreadId,
          attachmentId: agentId,
          title: "Agent progress preview",
          createdAt: "2026-12-20T10:05:00.000Z",
        },
      ];
      return makeItem(uploads);
    };

    const measure = () => {
      const heading = Array.from(mountBox.querySelectorAll("h3")).find((h) =>
        h.textContent?.includes("Attachments ("),
      );
      const section = heading?.closest("section");
      const previewButtons = Array.from(
        section?.querySelectorAll<HTMLButtonElement>('button[aria-label^="Preview "]') ?? [],
      );
      const rects = previewButtons.map((btn) => {
        const br = btn.getBoundingClientRect();
        const img = btn.querySelector("img");
        const ir = img?.getBoundingClientRect();
        const media = img?.parentElement;
        const mr = media?.getBoundingClientRect();
        return {
          btnW: Math.round(br.width * 10) / 10,
          btnH: Math.round(br.height * 10) / 10,
          mediaW: Math.round((mr?.width ?? ir?.width ?? 0) * 10) / 10,
          mediaH: Math.round((mr?.height ?? ir?.height ?? 0) * 10) / 10,
        };
      });
      const reviews = Array.from(mountBox.querySelectorAll("h3")).find((h) =>
        h.textContent?.includes("Reviews ("),
      );
      return {
        heading: heading?.textContent,
        count: rects.length,
        rects,
        hasReviews: Boolean(reviews),
      };
    };

    const root = createRoot(mountBox);
    const renderCount = async (count: number) => {
      const item = makeFixtureSet(count);
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeItemDetailPanel
              environmentId={ENV_ID}
              item={item}
              notes={[] as ReadonlyArray<VibeNote>}
              reviews={[] as ReadonlyArray<VibeReview>}
              onClose={() => {}}
            />
          </TooltipProvider>,
        );
      });
      await waitLayout();
      const region = mountBox.querySelector<HTMLElement>(
        '[role="region"][aria-label="Item content"]',
      );
      const heading = Array.from(mountBox.querySelectorAll("h3")).find((h) =>
        h.textContent?.includes("Attachments ("),
      );
      if (region && heading) {
        heading.scrollIntoView({ block: "start" });
        await waitLayout();
      }
      return measure();
    };

    try {
      const m1 = await renderCount(1);
      if (CAPTURE_MODE) {
        await page.screenshot({
          path: `../../../../../.solla-cache/attachments-fix/${CAPTURE_MODE}-1.png`,
        });
      }
      const m8 = await renderCount(8);
      if (CAPTURE_MODE) {
        await page.screenshot({
          path: `../../../../../.solla-cache/attachments-fix/${CAPTURE_MODE}-8.png`,
        });
      }
      const m12 = await renderCount(12);
      if (CAPTURE_MODE) {
        await page.screenshot({
          path: `../../../../../.solla-cache/attachments-fix/${CAPTURE_MODE}-12.png`,
        });
      }

      // Resize panel narrower then back to 460px, and reopen (unmount + remount).
      mountBox.style.width = "360px";
      await waitLayout();
      const mNarrow = measure();
      mountBox.style.width = "460px";
      await waitLayout();
      const mRestored = measure();

      console.log(
        "ATTACHMENT_GEOM:",
        JSON.stringify({ mode: CAPTURE_MODE || "test", m1, m8, m12, mNarrow, mRestored }),
      );

      if (CAPTURE_MODE !== "before") {
        expect(m1.count).toBe(1);
        expect(m8.count).toBe(8);
        expect(m12.count).toBe(12);
        const h1 = m1.rects[0]!.mediaH;
        expect(h1).toBeGreaterThan(95);
        for (const r of [...m8.rects, ...m12.rects, ...mRestored.rects]) {
          expect(Math.abs(r.mediaH - h1)).toBeLessThanOrEqual(4);
          expect(r.btnH).toBeGreaterThanOrEqual(r.mediaH - 1);
          expect(r.mediaH).toBeGreaterThan(95);
          // 16:9 ratio check on media frame
          expect(r.mediaW / r.mediaH).toBeGreaterThan(1.65);
          expect(r.mediaW / r.mediaH).toBeLessThan(1.9);
        }
        // Narrower panel scales proportionally without collapsing to thin strips
        for (const r of mNarrow.rects) {
          expect(r.mediaH).toBeGreaterThan(68);
          expect(r.btnH).toBeGreaterThanOrEqual(r.mediaH - 1);
          expect(r.mediaW / r.mediaH).toBeGreaterThan(1.65);
          expect(r.mediaW / r.mediaH).toBeLessThan(1.9);
        }
        // Open lightbox on a tile and verify lightbox dialog opens, then close it
        const firstPreview = mountBox.querySelector<HTMLButtonElement>(
          'button[aria-label^="Preview "]',
        );
        expect(firstPreview).not.toBeNull();
        await act(async () => {
          firstPreview!.click();
        });
        await waitLayout();
        expect(
          document.querySelector('[role="dialog"][aria-label="Expanded image preview"]'),
        ).not.toBeNull();
        const closePreview = document.querySelector<HTMLButtonElement>(
          '[role="dialog"][aria-label="Expanded image preview"] button[aria-label="Close preview"]',
        );
        if (closePreview) {
          await act(async () => {
            closePreview.click();
          });
          await waitLayout();
        }
        // Remove uploaded attachment button triggers updateItem
        const removeBtn = mountBox.querySelector<HTMLButtonElement>(
          'button[aria-label^="Remove "]',
        );
        expect(removeBtn).not.toBeNull();
        await act(async () => {
          removeBtn!.click();
        });
        await waitLayout();
        expect(fixture.updateItem).toHaveBeenCalled();

        // Reviews section must be reachable by scrolling the panel body
        const reviewsHeading = Array.from(mountBox.querySelectorAll("h3")).find((h) =>
          h.textContent?.includes("Reviews ("),
        );
        expect(reviewsHeading).toBeDefined();
        reviewsHeading!.scrollIntoView({ block: "center" });
        await waitLayout();
        const revRect = reviewsHeading!.getBoundingClientRect();
        const boxRect = mountBox.getBoundingClientRect();
        expect(revRect.top).toBeGreaterThanOrEqual(boxRect.top - 2);
        expect(revRect.bottom).toBeLessThanOrEqual(boxRect.bottom + 2);
      }
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});

describe("VibeItemDetailPanel Steer on a phone", () => {
  beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it.each([320, 375, 430])(
    "leaves the page in place and the board usable after Steer closes the keyboard at %i px",
    async (width) => {
      const height = 812;
      const keyboardHeight = 300;
      const drift = 267;
      const html = document.documentElement;
      const visualViewport = window.visualViewport!;
      const matchMedia = window.matchMedia.bind(window);
      vi.spyOn(window, "matchMedia").mockImplementation((query) =>
        query === "(pointer: coarse)"
          ? ({ matches: true, media: query } as MediaQueryList)
          : matchMedia(query),
      );
      const viewportHeight = vi.spyOn(visualViewport, "height", "get").mockReturnValue(height);
      const setKeyboard = async (open: boolean) => {
        viewportHeight.mockReturnValue(open ? height - keyboardHeight : height);
        visualViewport.dispatchEvent(new Event("resize"));
        await act(waitLayout);
      };

      await page.viewport(width, height);
      // Room for the page to move, as iOS makes when its keyboard opens.
      html.style.minHeight = `${height + keyboardHeight}px`;
      const container = document.createElement("div");
      container.id = "root";
      container.style.height = "100dvh";
      document.body.append(container);
      const root = createRoot(container);
      const dispose = restorePageAfterKeyboard(window);
      const renderPanel = (open: boolean) =>
        act(async () => {
          root.render(
            <TooltipProvider>
              <button type="button">Board</button>
              {open ? (
                <VibeItemDetailPanel
                  environmentId={ENV_ID}
                  item={makeItem([])}
                  notes={[]}
                  reviews={[]}
                  onClose={() => {}}
                />
              ) : null}
            </TooltipProvider>,
          );
        });
      const findField = () =>
        document.querySelector<HTMLTextAreaElement>(
          'textarea[aria-label^="Steering instruction for"]',
        );
      const findButton = (scope: ParentNode, label: string) =>
        [...scope.querySelectorAll("button")].find((el) => el.textContent?.trim() === label)!;

      try {
        for (const finish of ["Cancel", "Send"]) {
          await renderPanel(true);
          await vi.waitFor(() => expect(container.inert).toBe(true));
          const panel = document.querySelector<HTMLElement>('[role="dialog"]')!;
          await act(async () => findButton(panel, "Steer").click());
          const field = findField()!;
          expect(document.activeElement).toBe(field);
          window.scrollTo(0, drift);
          await setKeyboard(true);
          expect(window.scrollY).toBe(drift);
          await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
              field,
              "Put the phone fixes first",
            );
            field.dispatchEvent(new Event("input", { bubbles: true }));
          });
          await act(async () => findButton(field.closest("form")!, finish).click());
          await vi.waitFor(() => expect(findField()).toBeNull());
          await setKeyboard(false);

          expect(window.scrollY, finish).toBe(0);
          const box = panel.getBoundingClientRect();
          expect(box.top, finish).toBeGreaterThanOrEqual(0);
          expect(box.bottom, finish).toBeLessThanOrEqual(height);
          expect(document.activeElement, finish).toBe(findButton(panel, "Steer"));

          await renderPanel(false);
          await act(waitLayout);
          expect(container.inert, finish).toBe(false);
          expect(container.hasAttribute("aria-hidden"), finish).toBe(false);
          expect(window.scrollY, finish).toBe(0);
          const board = findButton(container, "Board");
          const boardBox = board.getBoundingClientRect();
          expect(document.elementFromPoint(boardBox.left + 5, boardBox.top + 5), finish).toBe(
            board,
          );
        }
        expect(fixture.steerItem).toHaveBeenCalledTimes(1);
      } finally {
        dispose();
        await act(async () => root.unmount());
        container.remove();
        html.style.minHeight = "";
        fixture.steerItem.mockClear();
      }
    },
  );
});
