import type {
  EnvironmentId,
  ProjectId,
  VibeBoard,
  VibeItem,
  VibeItemId,
  VibeItemResetPreview,
} from "@t3tools/contracts";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import "../../index.css";

const fixture = vi.hoisted(() => ({
  previewItemReset: vi.fn<(args: unknown) => Promise<unknown>>(),
  resetItem: vi.fn<(args: unknown) => Promise<unknown>>(),
  noopCommand: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
}));

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    previewItemReset: { _tag: "previewItemReset" },
    resetItem: { _tag: "resetItem" },
    updateItem: { _tag: "updateItem" },
    moveItem: { _tag: "moveItem" },
    switchPausedModel: { _tag: "switchPausedModel" },
    requeueItem: { _tag: "requeueItem" },
    deleteItem: { _tag: "deleteItem" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { _tag: string }) => {
    if (command._tag === "previewItemReset") return fixture.previewItemReset;
    if (command._tag === "resetItem") return fixture.resetItem;
    return fixture.noopCommand;
  },
}));

import { centerOf, createPointer, settle } from "../../../test/browserGeometry";
import { TooltipProvider } from "../ui/tooltip";
import { VibeBulkBar } from "./VibeBulkSelect";
import { VibeItemReset } from "./VibeItemReset";
import { VibeSearchableLane } from "./VibeLaneSearch";
import { useVibeBulkSelect } from "./useVibeBulkSelect";

const ENV_ID = "env-1" as EnvironmentId;
const PROJECT_ID = "proj-acme" as ProjectId;
const LONG_NESTED_NOTE =
  "Contains another Git repository (vendor/packages/deeply-nested-third-party-repository/example-subproject), whose files and history will also be deleted.";

const makeQueuedItem = (id: string, title: string, position: number): VibeItem => ({
  itemId: id as VibeItemId,
  projectId: PROJECT_ID,
  title,
  description: "Work on the feature.",
  status: "queued",
  position,
  workerThreadId: null,
  advisorThreadId: null,
  workspaceKind: "worktree",
  branch: `vibe/${id}`,
  baseBranch: "main",
  worktreePath: `/Users/me/worktrees/acme/vibe-${id}`,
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
  attachments: [],
  createdAt: "2026-12-20T10:00:00.000Z",
  updatedAt: "2026-12-20T10:05:00.000Z",
  startedAt: null,
  completedAt: null,
});

const ITEM_A = makeQueuedItem("item-a", "Rebuild export pipeline", 0);
const ITEM_B = makeQueuedItem("item-b", "Trim build artifacts", 1);

const BOARD = {
  projectId: PROJECT_ID,
  status: "running",
  maxConcurrentAgents: 2,
  targetGrade: "A",
  maxReviewRounds: 6,
  modelSelection: null,
  createdAt: "2026-12-20T10:00:00.000Z",
  updatedAt: "2026-12-20T10:05:00.000Z",
} as unknown as VibeBoard;

function BulkResetHarness({ items }: { readonly items: ReadonlyArray<VibeItem> }) {
  const bulk = useVibeBulkSelect({
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    items,
    lanes: { queue: items, "needs-you": [], done: [] },
    shownLane: null,
    allowedTags: null,
    heldDeployItemIds: new Set(),
  });
  useEffect(() => {
    if (bulk.lane === null) {
      bulk.enter("queue");
    } else if (bulk.selectedItems.length === 0) {
      bulk.selectAll();
    }
    // Select all queued items as soon as bulk mode enters the Queue lane.
  }, [bulk.lane]);
  return (
    <TooltipProvider>
      <VibeSearchableLane
        boardKey={`${ENV_ID}:${PROJECT_ID}:queue`}
        lane="Queue"
        searchItems={items}
        tagStyles={undefined}
        className="p-3"
      >
        <VibeBulkBar
          bulk={bulk}
          lane="queue"
          lists={[items]}
          environmentId={ENV_ID}
          board={BOARD}
        />
      </VibeSearchableLane>
    </TooltipProvider>
  );
}

const expectInsideViewport = (popup: HTMLElement, width: number) => {
  const frame = popup.getBoundingClientRect();
  expect(frame.left).toBeGreaterThanOrEqual(0);
  expect(frame.right).toBeLessThanOrEqual(width + 1);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width + 1);
  for (const element of popup.querySelectorAll<HTMLElement>("h2, p, li, button")) {
    const rect = element.getBoundingClientRect();
    if (rect.width === 0) continue;
    expect(rect.left).toBeGreaterThanOrEqual(frame.left - 1);
    expect(rect.right).toBeLessThanOrEqual(frame.right + 1);
    expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
  }
};

describe("Vibe Reset dialogs geometry", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.previewItemReset.mockReset();
    fixture.resetItem.mockReset();
    fixture.resetItem.mockResolvedValue({
      _tag: "Success",
      value: { worktreeRemoved: true, savedWorkRef: null, notes: [] },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
    document.documentElement.classList.remove("dark");
  });

  it.each([1280, 430, 375, 320])(
    "single Reset dialog states permanent loss and wraps long nested paths cleanly at %ipx",
    async (width) => {
      await page.viewport(width, 760);
      document.documentElement.classList.toggle("dark", width === 1280 || width === 320);
      fixture.previewItemReset.mockResolvedValue({
        _tag: "Success",
        value: {
          refusal: null,
          uncommittedFiles: 3,
          unmergedCommits: 2,
          worktreeBytes: 12 * 1024 ** 2,
          keepWorktree: true,
          unsavedWorkNote: LONG_NESTED_NOTE,
        } satisfies VibeItemResetPreview,
      });
      const container = document.createElement("div");
      container.style.cssText = "padding: 16px;";
      document.body.append(container);
      const root = createRoot(container);
      const pointer = await createPointer();
      try {
        await act(async () => root.render(<VibeItemReset environmentId={ENV_ID} item={ITEM_A} />));
        await settle(150);
        const trigger = container.querySelector<HTMLButtonElement>("button")!;
        expect(trigger.getBoundingClientRect().height).toBeLessThanOrEqual(32);
        await pointer.click(centerOf(trigger));
        const popup = () =>
          document.querySelector<HTMLElement>('[data-testid="vibe-item-reset-dialog"]');
        await vi.waitFor(() => expect(popup()).not.toBeNull());
        await vi.waitFor(() =>
          expect(popup()!.textContent).toContain(
            "3 uncommitted files and 2 unmerged commits will be deleted for good.",
          ),
        );
        await settle(200);
        expect(popup()!.textContent).toContain(LONG_NESTED_NOTE);
        expect(popup()!.textContent).not.toContain("hidden copy");
        expect(popup()!.querySelector('[role="checkbox"]')).toBeNull();
        expectInsideViewport(popup()!, width);
        if (import.meta.env.VITE_CAPTURE_RESET_SHOTS === "1" && (width === 1280 || width === 320)) {
          await page.screenshot({
            path: `../../../../../.solla-cache/vibe-reset-shots/single-${width}.png`,
          });
        }

        await act(async () => userEvent.keyboard("{Escape}"));
        await vi.waitFor(() => expect(popup()).toBeNull());
        expect(fixture.resetItem).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
      } finally {
        await act(async () => root.unmount());
      }
    },
  );

  it.each([1280, 430, 375, 320])(
    "bulk Reset dialog states combined permanent loss and wraps long nested paths cleanly at %ipx",
    async (width) => {
      await page.viewport(width, 760);
      document.documentElement.classList.toggle("dark", width === 430 || width === 375);
      fixture.previewItemReset.mockImplementation(async (args: unknown) => {
        const { itemId } = (args as { readonly input: { readonly itemId: string } }).input;
        return {
          _tag: "Success",
          value: (itemId === ITEM_A.itemId
            ? {
                refusal: null,
                uncommittedFiles: 2,
                unmergedCommits: 1,
                worktreeBytes: 8 * 1024 ** 2,
                keepWorktree: false,
                unsavedWorkNote: LONG_NESTED_NOTE,
              }
            : {
                refusal: null,
                uncommittedFiles: 1,
                unmergedCommits: 1,
                worktreeBytes: 4 * 1024 ** 2,
                keepWorktree: true,
                unsavedWorkNote: null,
              }) satisfies VibeItemResetPreview,
        };
      });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      const pointer = await createPointer();
      try {
        await act(async () => root.render(<BulkResetHarness items={[ITEM_A, ITEM_B]} />));
        await settle(200);
        await vi.waitFor(() =>
          expect(
            [...document.querySelectorAll<HTMLButtonElement>("button")].find(
              (entry) => entry.textContent?.trim() === "Reset…",
            ),
          ).toBeDefined(),
        );
        const resetTrigger = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
          (entry) => entry.textContent?.trim() === "Reset…",
        )!;
        resetTrigger.scrollIntoView({ inline: "center", block: "center" });
        await settle(100);
        await pointer.click(centerOf(resetTrigger));
        const popup = () =>
          document.querySelector<HTMLElement>('[data-testid="vibe-bulk-reset-dialog"]');
        await vi.waitFor(() => expect(popup()).not.toBeNull());
        await vi.waitFor(() =>
          expect(popup()!.textContent).toContain(
            "3 uncommitted files and 2 unmerged commits will be deleted for good.",
          ),
        );
        await settle(200);
        expect(popup()!.textContent).toContain(`${ITEM_A.title}: ${LONG_NESTED_NOTE}`);
        expect(popup()!.textContent).not.toContain("hidden copy");
        expect(popup()!.querySelector('[role="checkbox"]')).toBeNull();
        expectInsideViewport(popup()!, width);
        if (import.meta.env.VITE_CAPTURE_RESET_SHOTS === "1" && (width === 1280 || width === 320)) {
          await page.screenshot({
            path: `../../../../../.solla-cache/vibe-reset-shots/bulk-${width}.png`,
          });
        }

        await act(async () => userEvent.keyboard("{Escape}"));
        await vi.waitFor(() => expect(popup()).toBeNull());
        expect(fixture.resetItem).not.toHaveBeenCalled();
      } finally {
        await act(async () => root.unmount());
      }
    },
  );
});
