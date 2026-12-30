// @vitest-environment happy-dom

// happy-dom lacks Element.getAnimations, which @base-ui/react's ScrollArea (inside DialogPanel) calls.
if (typeof Element !== "undefined" && typeof Element.prototype.getAnimations !== "function") {
  Element.prototype.getAnimations = () => [];
}

import { formatVibeMergeStopped, VIBE_COMPUTER_BUSY_PREFIX } from "@t3tools/shared/vibe";
import { describeVibeAttention } from "@t3tools/shared/vibeAttention";
import { VibeInvalidRequestError, VibeReviewerEditStaleError } from "@t3tools/contracts";
import type {
  AssetResource,
  EnvironmentId,
  ProjectId,
  ThreadId,
  VibeItem,
  VibeItemId,
  VibeMergeGroupId,
  VibeItemImage,
  VibeItemWait,
  VibeMergeAfter,
  VibeNote,
  VibeNoteId,
  VibeReview,
  VibeReviewId,
  VibeTag,
  VibeTagStylesMap,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import * as Cause from "effect/Cause";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  itemImagesAtom: { _tag: "vibe-item-images" },
  itemDetailAtom: { _tag: "vibe-item-detail" },
  itemDetail: null as null | {
    readonly item: VibeItem;
    readonly notes: ReadonlyArray<VibeNote>;
    readonly reviews: ReadonlyArray<VibeReview>;
  },
  narrow: false,
  durableJobs: vi.fn(),
  inspectReviewerEdit: vi.fn(),
  retryItem: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  requeueItem: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  moveItem: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  deleteItem: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  startItem: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  clearMergeWait: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  continueAnyway: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  setMergeAfter: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  liftMergeAfter: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  setContainedIn: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  clearMergeGroup: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  shipRelease: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  rejectReleaseItem: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  cancelMerge: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  decideHold: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  markReleaseDeployed: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  steerItem: vi.fn(
    async (_args?: unknown) =>
      ({
        _tag: "Success",
        value: { delivery: "thread", threadId: "vibe-item:item-1" },
      }) as unknown,
  ),
  acceptItem: vi.fn(
    async (_args?: unknown) => ({ _tag: "Success", value: { status: "merging" } }) as unknown,
  ),
  itemImages: [] as ReadonlyArray<VibeItemImage>,
  assetUrls: new Map<string, string>(),
  noopCommand: vi.fn(async (_args?: unknown) => ({ _tag: "Success" })),
  decideReviewerEdit:
    vi.fn<
      (
        args: unknown,
      ) => Promise<{ _tag: "Success" } | { _tag: "Failure"; cause: Cause.Cause<unknown> }>
    >(),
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
        return fixture.itemDetail ? AsyncResult.success(fixture.itemDetail) : AsyncResult.initial();
      }
      return actual.useAtomValue(atom as never);
    },
  };
});

vi.mock("../../assets/assetUrls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../assets/assetUrls")>();
  const resolveMockUrl = (resource: AssetResource): string | null =>
    resource._tag === "attachment" ? (fixture.assetUrls.get(resource.attachmentId) ?? null) : null;
  return {
    ...actual,
    useAssetUrl: (_environmentId: EnvironmentId, resource: AssetResource) =>
      resolveMockUrl(resource),
    useAssetUrlState: (_environmentId: EnvironmentId, resource: AssetResource) => {
      const url = resolveMockUrl(resource);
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
    setMergeAfter: { _tag: "setMergeAfter" },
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
    continueAnyway: { _tag: "continueAnyway" },
    steerItem: { _tag: "steerItem" },
    acceptItem: { _tag: "acceptItem" },
    shipRelease: { _tag: "shipRelease" },
    rejectReleaseItem: { _tag: "rejectReleaseItem" },
    revokeResourceLease: { _tag: "revokeResourceLease" },
    decideHold: { _tag: "decideHold" },
    markReleaseDeployed: { _tag: "markReleaseDeployed" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { _tag: string }) =>
    (
      ({
        durableJobs: fixture.durableJobs,
        decideReviewerEdit: fixture.decideReviewerEdit,
        inspectReviewerEdit: fixture.inspectReviewerEdit,
        retryItem: fixture.retryItem,
        requeueItem: fixture.requeueItem,
        moveItem: fixture.moveItem,
        deleteItem: fixture.deleteItem,
        setMergeAfter: fixture.setMergeAfter,
        liftMergeAfter: fixture.liftMergeAfter,
        setContainedIn: fixture.setContainedIn,
        clearMergeGroup: fixture.clearMergeGroup,
        shipRelease: fixture.shipRelease,
        rejectReleaseItem: fixture.rejectReleaseItem,
        cancelMerge: fixture.cancelMerge,
        decideHold: fixture.decideHold,
        markReleaseDeployed: fixture.markReleaseDeployed,
        startItem: fixture.startItem,
        clearMergeWait: fixture.clearMergeWait,
        continueAnyway: fixture.continueAnyway,
        steerItem: fixture.steerItem,
        acceptItem: fixture.acceptItem,
      }) as Record<string, unknown>
    )[command._tag] ?? fixture.noopCommand,
}));

vi.mock("../../hooks/useMediaQuery", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../hooks/useMediaQuery")>();
  return {
    ...original,
    useIsMobile: () => fixture.narrow || original.useIsMobile(),
  };
});

vi.mock("./VibeOwnerAttestation", () => ({
  VibeOwnerAttestation: () => <section aria-label="Owner attestation" />,
}));

import { TooltipProvider } from "../ui/tooltip";
import { selectVibeAttentionItem, stripMarkdownPreview } from "./VibeBoardPage";
import { vibeAddSlotOffer } from "./VibeAddSlot";
import { VibeItemDetailPanel } from "./VibeItemDetailPanel";
import { vibeItemCanHoldMerge } from "./VibeMergeHold";

const ENV_ID = "env-1" as EnvironmentId;
const PROJECT_ID = "proj-1" as ProjectId;
const ITEM_ID = "item-1" as VibeItemId;

function makeItem(overrides: Partial<VibeItem> = {}): VibeItem {
  return {
    itemId: ITEM_ID,
    projectId: PROJECT_ID,
    title: "Render Markdown in Activity feed",
    description: "### Brief\n\nRender **formatted** notes.",
    status: "reviewing",
    position: 0,
    workerThreadId: "thread-worker-1" as ThreadId,
    advisorThreadId: null,
    workspaceKind: "worktree",
    branch: "vibe/render-markdown",
    baseBranch: "main",
    worktreePath: "/Users/me/acme",
    reviewRound: 1,
    reviewRoundLimit: 6,
    submittedSummary: "Updated **Activity** cards with `ChatMarkdown`.",
    attention: null,
    mergedCommit: null,
    releaseApprovedAt: null,
    releaseThreadId: null,
    releaseDecision: null,
    releaseSummary: "### Release Audit\n\nReady to ship **cleanly**.",
    releaseVersion: "v1.2.3",
    mergePriority: false,
    itemType: null,
    priority: null,
    tags: [],
    attachments: [],
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:05:00.000Z",
    startedAt: "2026-12-10T10:00:30.000Z",
    completedAt: null,
    ...overrides,
  };
}

function makeNote(
  overrides: Omit<Partial<VibeNote>, "noteId"> & { readonly noteId: string; readonly text: string },
): VibeNote {
  return {
    itemId: ITEM_ID,
    kind: "progress",
    createdAt: "2026-12-10T10:01:00.000Z",
    ...overrides,
    noteId: overrides.noteId as VibeNoteId,
  };
}

function makeReview(overrides: Partial<VibeReview> = {}): VibeReview {
  return {
    reviewId: "review-1" as VibeReviewId,
    itemId: ITEM_ID,
    round: 1,
    status: "passed",
    targetGrade: "A",
    reviewerThreadId: "thread-reviewer-1" as ThreadId,
    reviewedCommit: null,
    summary: "### Summary\n\nLooks **solid**.",
    grades: [
      {
        discipline: "Frontend",
        grade: "A",
        findings: "- Verified `ChatMarkdown` formatting",
      },
    ],
    createdAt: "2026-12-10T10:04:00.000Z",
    completedAt: "2026-12-10T10:05:00.000Z",
    ...overrides,
  };
}

async function renderPanel({
  item = makeItem(),
  notes = [],
  reviews = [],
  onClose = () => {},
  fallbackFocus,
  onOpenRelease,
  onOpenDeployHistory,
  nowMs,
  activationHold,
  acceptHold,
  releaseApproval,
  targetBranch,
  activeMergeCount,
  activeDeployCount,
  autoDequeue,
  slotsFull,
  capacityLabel,
  swappableActiveItems,
  addSlotOffer,
  stuckWait,
  onUnblock,
  onEditMergeAfter,
  onEditContainedIn,
  onEditMergeGroup,
  canContinueAnyway,
  onEnableAutoDequeue,
  tagStyles,
  allowedTags,
  recentReleases,
  heldDeployReleaseIds,
  mobileLayoutOverride,
  onSwitchModel,
}: {
  readonly item?: VibeItem;
  readonly nowMs?: number;
  readonly notes?: ReadonlyArray<VibeNote>;
  readonly reviews?: ReadonlyArray<VibeReview>;
  readonly onClose?: () => void;
  readonly fallbackFocus?: { current: HTMLElement | null };
  readonly onOpenRelease?: ComponentProps<typeof VibeItemDetailPanel>["onOpenRelease"];
  readonly onOpenDeployHistory?: ComponentProps<typeof VibeItemDetailPanel>["onOpenDeployHistory"];
  readonly activationHold?: string | null;
  readonly acceptHold?: string | null;
  readonly releaseApproval?: ComponentProps<typeof VibeItemDetailPanel>["releaseApproval"];
  readonly targetBranch?: string | null;
  readonly activeMergeCount?: number;
  readonly activeDeployCount?: number;
  readonly autoDequeue?: boolean;
  readonly slotsFull?: boolean;
  readonly capacityLabel?: string;
  readonly swappableActiveItems?: ComponentProps<
    typeof VibeItemDetailPanel
  >["swappableActiveItems"];
  readonly addSlotOffer?: ComponentProps<typeof VibeItemDetailPanel>["addSlotOffer"];
  readonly stuckWait?: ComponentProps<typeof VibeItemDetailPanel>["stuckWait"];
  readonly onUnblock?: ComponentProps<typeof VibeItemDetailPanel>["onUnblock"];
  readonly onEditContainedIn?: ComponentProps<typeof VibeItemDetailPanel>["onEditContainedIn"];
  readonly onEditMergeAfter?: ComponentProps<typeof VibeItemDetailPanel>["onEditMergeAfter"];
  readonly onEditMergeGroup?: ComponentProps<typeof VibeItemDetailPanel>["onEditMergeGroup"];
  readonly canContinueAnyway?: boolean;
  readonly onEnableAutoDequeue?: () => void;
  readonly tagStyles?: VibeTagStylesMap;
  readonly allowedTags?: ReadonlyArray<VibeTag> | null;
  readonly recentReleases?: ComponentProps<typeof VibeItemDetailPanel>["recentReleases"];
  readonly heldDeployReleaseIds?: ComponentProps<
    typeof VibeItemDetailPanel
  >["heldDeployReleaseIds"];
  readonly mobileLayoutOverride?: boolean;
  readonly onSwitchModel?: ComponentProps<typeof VibeItemDetailPanel>["onSwitchModel"];
}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const renderWith = async (next: {
    readonly item?: VibeItem;
    readonly notes?: ReadonlyArray<VibeNote>;
    readonly reviews?: ReadonlyArray<VibeReview>;
  }) => {
    await act(async () => {
      root.render(
        <TooltipProvider>
          <VibeItemDetailPanel
            environmentId={ENV_ID}
            workspaceRoot="/Users/me/acme"
            item={next.item ?? item}
            notes={next.notes ?? notes}
            reviews={next.reviews ?? reviews}
            {...(fallbackFocus ? { fallbackFocus } : {})}
            onClose={onClose}
            onOpenRelease={onOpenRelease}
            onOpenDeployHistory={onOpenDeployHistory}
            nowMs={nowMs}
            activationHold={activationHold ?? null}
            {...(acceptHold !== undefined ? { acceptHold } : {})}
            releaseApproval={releaseApproval}
            targetBranch={targetBranch}
            activeMergeCount={activeMergeCount}
            activeDeployCount={activeDeployCount}
            autoDequeue={autoDequeue}
            slotsFull={slotsFull}
            capacityLabel={capacityLabel}
            swappableActiveItems={swappableActiveItems}
            addSlotOffer={addSlotOffer}
            stuckWait={stuckWait}
            onUnblock={onUnblock}
            onEditMergeAfter={onEditMergeAfter}
            onEditContainedIn={onEditContainedIn}
            onEditMergeGroup={onEditMergeGroup}
            canContinueAnyway={canContinueAnyway}
            onEnableAutoDequeue={onEnableAutoDequeue}
            tagStyles={tagStyles}
            allowedTags={allowedTags}
            recentReleases={recentReleases}
            heldDeployReleaseIds={heldDeployReleaseIds}
            mobileLayoutOverride={mobileLayoutOverride}
            onSwitchModel={onSwitchModel}
          />
        </TooltipProvider>,
      );
    });
  };
  await renderWith({ item, notes, reviews });
  return {
    container,
    rerender: renderWith,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function findActivitySection(container: HTMLElement): HTMLElement {
  const heading = Array.from(container.querySelectorAll("h3")).find((node) =>
    node.textContent?.trim().startsWith("Activity ("),
  );
  const section = heading?.closest("section");
  if (!section) {
    throw new Error("Could not find Activity section");
  }
  return section;
}

function findReviewsSection(container: HTMLElement): HTMLElement {
  const heading = Array.from(container.querySelectorAll("h3")).find((node) =>
    node.textContent?.trim().startsWith("Reviews ("),
  );
  const section = heading?.closest("section");
  if (!section) {
    throw new Error("Could not find Reviews section");
  }
  return section;
}

describe("VibeItemDetailPanel reviewer edit actions", () => {
  const checkoutToken = `tree-v1:${"1".repeat(40)}:${"2".repeat(40)}:${"3".repeat(40)}`;
  const inspection = {
    diff: "before\n+after",
    against: "check-start",
    truncated: false,
    checkoutToken,
  };
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.narrow = false;
    fixture.inspectReviewerEdit.mockReset();
    fixture.inspectReviewerEdit.mockResolvedValue({ _tag: "Success", value: inspection });
    fixture.decideReviewerEdit.mockReset();
    fixture.decideReviewerEdit.mockResolvedValue({ _tag: "Success" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function pausedItem(source: "review" | "release") {
    return makeItem({
      status: "needs-you",
      releaseDecision: source === "release" ? "approved" : null,
      attention: {
        kind: "reviewer-edited",
        message: "Files changed during the check.",
        at: "2026-12-10T10:05:00.000Z",
        reviewerEditPause: { id: "pause-1", source },
      },
    });
  }

  function button(container: HTMLElement, label: string) {
    const control = [...container.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === label,
    );
    if (!control) throw new Error(`Missing button "${label}".`);
    return control;
  }

  it("loads jobs only on expansion and targets the displayed job", async () => {
    const item = makeItem({ status: "working" });
    fixture.durableJobs.mockResolvedValue({
      _tag: "Success",
      value: {
        enabled: true,
        requests: [
          { id: "asked", requested: "2026-12-10T10:00:00Z", command: '["/usr/bin/make","test"]' },
        ],
        jobs: [
          {
            id: "job-a",
            status: "running",
            exitCode: null,
            pending: null,
            command: "[]",
            output: "",
            started: "2026-12-10T10:05:00Z",
          },
        ],
      },
    });
    const { container, unmount } = await renderPanel({ item });
    try {
      expect(fixture.durableJobs).not.toHaveBeenCalled();
      const panel = [...container.querySelectorAll("details")].find(
        (node) => node.querySelector("summary")?.textContent === "Durable verification jobs",
      )!;
      await act(async () => {
        panel.open = true;
        panel.dispatchEvent(new Event("toggle"));
      });
      expect(panel.textContent).toContain("On for this project");
      await act(async () => button(container, "Pause").click());
      expect(fixture.durableJobs).toHaveBeenLastCalledWith(
        expect.objectContaining({
          input: { itemId: item.itemId, request: { action: "pause", jobId: "job-a" } },
        }),
      );
      expect(panel.textContent).toContain('["/usr/bin/make","test"]');
      await act(async () => button(container, "Approve and start").click());
      expect(fixture.durableJobs).toHaveBeenLastCalledWith(
        expect.objectContaining({
          input: {
            itemId: item.itemId,
            request: { action: "approve", jobId: "asked", command: '["/usr/bin/make","test"]' },
          },
        }),
      );
      // Cancelling a long job takes a second, in-app confirmation.
      const calls = fixture.durableJobs.mock.calls.length;
      await act(async () => button(container, "Cancel job…").click());
      expect(fixture.durableJobs.mock.calls.length).toBe(calls);
      await act(async () => button(container, "Keep running").click());
      await act(async () => button(container, "Cancel job…").click());
      await act(async () => button(container, "Cancel job").click());
      expect(fixture.durableJobs).toHaveBeenLastCalledWith(
        expect.objectContaining({
          input: { itemId: item.itemId, request: { action: "cancel", jobId: "job-a" } },
        }),
      );
    } finally {
      await unmount();
    }
  });

  it("resumes the exact review pause and disables both decisions while saving", async () => {
    type DecisionFailure = { _tag: "Failure"; cause: Cause.Cause<unknown> };
    let resolve!: (value: DecisionFailure) => void;
    const promise = new Promise<DecisionFailure>((complete) => {
      resolve = complete;
    });
    fixture.decideReviewerEdit.mockReturnValueOnce(promise);
    const { container, unmount } = await renderPanel({
      item: pausedItem("review"),
      reviews: [makeReview()],
    });
    try {
      expect(container.querySelector("h3")?.textContent).toBe(
        "Files changed during the review, so look at them and decide whether to go on.",
      );
      expect(container.textContent).not.toMatch(/Retry now|Move to end of queue|Accept as-is/iu);
      const resume = button(container, "Resume anyway");
      const cancel = button(container, "Cancel");
      expect(resume.disabled).toBe(true);
      await act(async () => button(container, "Inspect checkout changes").click());
      expect(resume.disabled).toBe(false);
      await act(async () => resume.click());
      expect(resume.disabled).toBe(true);
      expect(cancel.disabled).toBe(true);
      expect(fixture.decideReviewerEdit).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, pauseId: "pause-1", decision: "resume", checkoutToken },
      });
      await act(async () =>
        resolve({
          _tag: "Failure",
          cause: Cause.fail(new Error("This pause has changed.")),
        }),
      );
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        "This pause has changed.",
      );
      expect(resume.disabled).toBe(false);
      expect(cancel.disabled).toBe(false);
    } finally {
      await unmount();
    }
  });

  it("offers Reset only while the item is queued with a worktree", async () => {
    const queued = makeItem({ status: "queued" });
    const { container, rerender, unmount } = await renderPanel({ item: queued });
    const actions = () => container.querySelector('[aria-label="Item actions"]')?.textContent ?? "";
    try {
      expect(actions()).toContain("Reset…");
      for (const status of ["working", "reviewing", "merging", "needs-you", "done"] as const) {
        await rerender({ item: makeItem({ status }) });
        expect(actions()).not.toContain("Reset…");
      }
      await rerender({
        item: makeItem({ status: "queued", workspaceKind: null, worktreePath: null, branch: null }),
      });
      expect(actions()).not.toContain("Reset…");
    } finally {
      await unmount();
    }
  });

  it("offers the switch first on a ticket that ran out of usage, and only there", async () => {
    const onSwitchModel = vi.fn();
    const outOfUsage = makeItem({
      status: "needs-you",
      attention: {
        kind: "usage-limit",
        message: "Merge Agent paused on provider usage limit.",
        at: "2026-12-10T10:05:00.000Z",
      },
      usagePause: { role: "release", instanceId: null, model: null },
    });
    const { container, rerender, unmount } = await renderPanel({ item: outOfUsage, onSwitchModel });
    try {
      expect(container.textContent).toContain(
        "The Merge Agent is out of usage, so switch its model or account to go on.",
      );
      const control = button(container, "Switch model or account…");
      await act(async () => control.click());
      expect(onSwitchModel).toHaveBeenCalledExactlyOnceWith(control);
      // A server without the switch names no pause, so nothing here offers it.
      const { usagePause: _, ...older } = outOfUsage;
      await rerender({ item: older });
      expect(container.textContent).not.toContain("Switch model or account…");
    } finally {
      await unmount();
    }
  });

  it("cancels the exact release pause and exposes Retry now after the board updates", async () => {
    const { container, rerender, unmount } = await renderPanel({ item: pausedItem("release") });
    try {
      expect(container.textContent).toContain("during the merge check, so look at");
      await act(async () => button(container, "Cancel").click());
      expect(fixture.decideReviewerEdit).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, pauseId: "pause-1", decision: "cancel" },
      });
      await rerender({
        item: makeItem({
          status: "needs-you",
          attention: {
            kind: "reviewer-edit-cancelled",
            at: "2026-12-10T10:06:00.000Z",
            message: "You cancelled the paused release.",
          },
        }),
      });
      const retry = button(container, "Retry now");
      expect(retry.disabled).toBe(false);
      expect(document.activeElement).toBe(retry);
      expect(container.querySelector('[role="status"]')?.textContent).toContain(
        "Attempt cancelled",
      );
      expect(container.textContent).not.toContain("Resume anyway");
    } finally {
      await unmount();
    }
  });

  it("inspects the exact pause and renders its checkout diff", async () => {
    const { container, unmount } = await renderPanel({ item: pausedItem("release") });
    try {
      await act(async () => button(container, "Inspect checkout changes").click());
      expect(fixture.inspectReviewerEdit).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, pauseId: "pause-1" },
      });
      expect(
        container.querySelector('pre[role="region"][aria-label="Checkout diff"]')?.textContent,
      ).toContain("+after");
    } finally {
      await unmount();
    }
  });

  it("ignores out-of-order inspect responses and exposes disabled Resume guidance", async () => {
    const tokenA = checkoutToken.replace(/3/gu, "a");
    const tokenB = checkoutToken.replace(/3/gu, "b");
    let resolveFirst!: (value: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    fixture.inspectReviewerEdit
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSecond = resolve;
        }),
      );
    const { container, unmount } = await renderPanel({ item: pausedItem("release") });
    try {
      const resume = button(container, "Resume anyway");
      expect(resume.disabled).toBe(true);
      const hintId = resume.getAttribute("aria-describedby");
      expect(hintId).toBeTruthy();
      expect(container.querySelector(`#${hintId}`)?.textContent).toContain(
        "Inspect checkout changes",
      );
      expect(resume.className).not.toContain("max-md:min-h-11");

      await act(async () => button(container, "Inspect checkout changes").click());
      await act(async () => button(container, "Hide changes").click());
      await act(async () => button(container, "Inspect checkout changes").click());
      await act(async () =>
        resolveSecond({
          _tag: "Success",
          value: { ...inspection, checkoutToken: tokenB, diff: "+newer diff" },
        }),
      );
      expect(container.querySelector('pre[role="region"]')?.textContent).toBe("+newer diff");
      // Late first response must not overwrite the newer diff or checkoutToken.
      await act(async () =>
        resolveFirst({
          _tag: "Success",
          value: { ...inspection, checkoutToken: tokenA, diff: "+stale diff" },
        }),
      );
      expect(container.querySelector('pre[role="region"]')?.textContent).toBe("+newer diff");
      await act(async () => resume.click());
      expect(fixture.decideReviewerEdit).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, pauseId: "pause-1", decision: "resume", checkoutToken: tokenB },
      });
    } finally {
      await unmount();
    }
  });

  it("keeps manual Retry separate from Start after a queued snapshot and refresh", async () => {
    fixture.retryItem.mockClear();
    fixture.startItem.mockClear();
    const item = makeItem({
      status: "needs-you",
      attention: {
        kind: "dispatch-failed",
        at: "2026-12-10T10:06:00.000Z",
        message: "Startup stalled.",
      },
    });
    const queued = { ...item, status: "queued" as const, attention: null };
    const panel = await renderPanel({ item, autoDequeue: false, mobileLayoutOverride: false });
    const target = { environmentId: ENV_ID, input: { itemId: item.itemId } };
    try {
      await act(async () => button(panel.container, "Retry now").click());
      expect(fixture.retryItem).toHaveBeenCalledExactlyOnceWith(target);
      await panel.rerender({ item: queued });
      expect(button(panel.container, "Start now").disabled).toBe(false);
      expect(panel.container.textContent).not.toContain("Retry now");
    } finally {
      await panel.unmount();
    }
    const refreshed = await renderPanel({
      item: queued,
      autoDequeue: false,
      mobileLayoutOverride: false,
    });
    try {
      expect(fixture.startItem).not.toHaveBeenCalled();
      await act(async () => button(refreshed.container, "Start now").click());
      expect(fixture.startItem).toHaveBeenCalledExactlyOnceWith(target);
    } finally {
      await refreshed.unmount();
    }
  });

  it("surfaces server capacity error details when Retry fails", async () => {
    fixture.retryItem.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("All 1 agent slot is currently busy on this board.")),
    });
    const { container, unmount } = await renderPanel({
      item: makeItem({
        status: "needs-you",
        attention: {
          kind: "review-commit-blocked",
          at: "2026-12-10T10:06:00.000Z",
          message: "Could not save the reviewed checkout.",
        },
      }),
    });
    try {
      await act(async () => button(container, "Retry now").click());
      expect(container.textContent).toContain("All 1 agent slot is currently busy on this board.");
      expect(button(container, "Move to end of queue")).toBeTruthy();
    } finally {
      await unmount();
    }
  });

  it("renders HEAD-only mutation details when working-tree diff is empty and hides collapsed diff panel", async () => {
    fixture.inspectReviewerEdit.mockResolvedValueOnce({
      _tag: "Success",
      value: {
        diff: "",
        truncated: false,
        against: "check-start",
        checkoutToken,
        headChanged: true,
        indexChanged: false,
        baselineHead: "1".repeat(40),
        currentHead: "2".repeat(40),
      },
    });
    const { container, unmount } = await renderPanel({ item: pausedItem("review") });
    try {
      const diffPanel = container.querySelector<HTMLElement>(`#vibe-diff-panel-${ITEM_ID}`);
      expect(diffPanel?.hidden).toBe(true);
      await act(async () => button(container, "Inspect checkout changes").click());
      expect(diffPanel?.hidden).toBe(false);
      expect(diffPanel?.textContent).toContain("HEAD commit changed");
      expect(diffPanel?.textContent).toContain("without changing working-tree files.");
      const resume = button(container, "Resume anyway");
      expect(resume.disabled).toBe(false);
      expect(resume.getAttribute("aria-describedby")).toBe(`vibe-resume-hint-${ITEM_ID}`);
    } finally {
      await unmount();
    }
  });

  it("announces commit-blocked failure and moves focus to Retry now across intermediate reviewing state", async () => {
    fixture.inspectReviewerEdit.mockResolvedValueOnce({
      _tag: "Success",
      value: {
        diff: "+file edit",
        truncated: false,
        against: "check-start",
        checkoutToken,
        headChanged: true,
        indexChanged: false,
        baselineHead: "1".repeat(40),
        currentHead: "2".repeat(40),
      },
    });
    const { container, rerender, unmount } = await renderPanel({ item: pausedItem("review") });
    try {
      await act(async () => button(container, "Inspect checkout changes").click());
      const diffPanel = container.querySelector<HTMLElement>(`#vibe-diff-panel-${ITEM_ID}`);
      expect(diffPanel?.textContent).toContain("HEAD commit changed");
      expect(diffPanel?.querySelector('pre[role="region"]')?.textContent).toBe("+file edit");
      await act(async () => button(container, "Resume anyway").click());
      // Step 1: immediate post-RPC broadcast while scheduler runs commitAcknowledgedVibeCheckout.
      await rerender({
        item: makeItem({
          status: "reviewing",
          attention: null,
        }),
      });
      expect(
        [...container.querySelectorAll('[role="status"]')].map((n) => n.textContent),
      ).toContain("Work resumed with the accepted checkout.");
      // Step 2: scheduler asynchronously reports commit hook failure.
      await rerender({
        item: makeItem({
          status: "needs-you",
          attention: {
            kind: "review-commit-blocked",
            at: "2026-12-10T10:07:00.000Z",
            message: "Could not save the reviewed checkout: hook rejected",
          },
        }),
      });
      expect(
        [...container.querySelectorAll('[role="status"]')].map((n) => n.textContent),
      ).toContain(
        "Could not commit the accepted checkout. Fix the issue and retry, or move the item to the end of the queue.",
      );
      expect(document.activeElement).toBe(button(container, "Retry now"));
    } finally {
      await unmount();
    }
  });

  it("discards a stale diff and requires a fresh confirmation before resuming", async () => {
    const newToken = checkoutToken.replace(/3/gu, "4");
    fixture.decideReviewerEdit.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(
        new VibeReviewerEditStaleError({ detail: "Refresh the changes before resuming." }),
      ),
    });
    const { container, unmount } = await renderPanel({ item: pausedItem("release") });
    try {
      await act(async () => button(container, "Inspect checkout changes").click());
      expect(
        [...container.querySelectorAll('[role="status"]')].map((node) => node.textContent),
      ).toContain("Checkout diff ready.");
      await act(async () => button(container, "Hide changes").click());
      await act(async () => button(container, "Inspect checkout changes").click());
      expect(fixture.inspectReviewerEdit).toHaveBeenCalledTimes(1);
      const resume = button(container, "Resume anyway");
      await act(async () => resume.click());
      expect(resume.disabled).toBe(true);
      expect(container.querySelector("pre")).toBeNull();
      expect(container.textContent).toContain("The previous diff is out of date.");
      // Collapsing the diff after a stale error must keep a visible role="alert" explaining why Resume is disabled.
      await act(async () => button(container, "Hide changes").click());
      expect(
        [...container.querySelectorAll('[role="alert"]')].some(
          (node) => !node.closest("[hidden]") && (node.textContent?.length ?? 0) > 0,
        ),
      ).toBe(true);
      fixture.inspectReviewerEdit.mockResolvedValueOnce({
        _tag: "Success",
        value: { ...inspection, checkoutToken: newToken, diff: "+fresh changes" },
      });
      await act(async () => button(container, "Inspect checkout changes").click());
      expect(container.querySelector("pre")?.textContent).toBe("+fresh changes");
      await act(async () => resume.click());
      expect(fixture.decideReviewerEdit).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, pauseId: "pause-1", decision: "resume", checkoutToken: newToken },
      });
      // Buttons must stay disabled after decideReviewerEdit resolves until the board snapshot updates.
      expect(resume.disabled).toBe(true);
      expect(button(container, "Cancel").disabled).toBe(true);
      expect(button(container, "Hide changes").disabled).toBe(true);
      expect(button(container, "Delete item").disabled).toBe(true);
    } finally {
      await unmount();
    }
  });

  it("resets decision and inspection state cleanly when switching items mid-request", async () => {
    let resolveInspect!: (value: { _tag: "Success"; value: typeof inspection }) => void;
    fixture.inspectReviewerEdit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInspect = resolve;
        }),
    );
    const first = pausedItem("review");
    const second = {
      ...pausedItem("review"),
      itemId: "vibe-item-2" as VibeItemId,
      title: "Second paused item",
    };
    const { container, rerender, unmount } = await renderPanel({ item: first });
    try {
      await act(async () => button(container, "Inspect checkout changes").click());
      await rerender({ item: second });
      await act(async () => {
        resolveInspect({ _tag: "Success", value: { ...inspection, diff: "+stale first item" } });
      });
      // First item's late inspection response must not populate the second item.
      expect(container.querySelector("pre")).toBeNull();
      expect(button(container, "Inspect checkout changes").disabled).toBe(false);
      expect(button(container, "Cancel").disabled).toBe(false);
    } finally {
      await unmount();
    }
  });

  it("shows specific Resume anyway outcome guidance and labels no-decision release-commit-blocked as Retry now", async () => {
    const baseReview = {
      reviewId: "review-1" as VibeReview["reviewId"],
      itemId: ITEM_ID,
      round: 1,
      reviewerThreadId: "thread-r1" as ThreadId,
      status: "paused" as const,
      targetGrade: "A-" as const,
      grades: [] as VibeReview["grades"],
      summary: null,
      reviewedCommit: null,
      createdAt: "2026-12-10T11:00:00.000Z",
      completedAt: null,
    };
    const cases: ReadonlyArray<{
      readonly item: VibeItem;
      readonly reviews?: ReadonlyArray<VibeReview>;
      readonly expectedHint: string;
    }> = [
      {
        item: { ...pausedItem("review"), reviewRound: 1 },
        reviews: [
          {
            ...baseReview,
            grades: [{ discipline: "Programming", grade: "A", findings: "" }],
          },
        ],
        expectedHint: "advances the passing review",
      },
      {
        item: { ...pausedItem("review"), reviewRound: 1 },
        reviews: [
          {
            ...baseReview,
            grades: [{ discipline: "Programming", grade: "C", findings: "Fix bug." }],
          },
        ],
        expectedHint: "sends the review findings to the Builder",
      },
      {
        item: { ...pausedItem("review"), reviewRound: 1 },
        reviews: [baseReview],
        expectedHint: "returns to the Builder to verify the work again before a fresh review",
      },
      {
        item: { ...pausedItem("release"), releaseDecision: "approved" },
        expectedHint: "finishes merging the approved changes",
      },
      {
        item: { ...pausedItem("release"), releaseDecision: "changes-requested" },
        expectedHint: "sends the merge feedback to the Builder",
      },
      {
        item: { ...pausedItem("release"), releaseDecision: null },
        expectedHint: "restarts the merge audit",
      },
    ];
    for (const testCase of cases) {
      const { container, unmount } = await renderPanel({
        item: testCase.item,
        ...(testCase.reviews ? { reviews: testCase.reviews } : {}),
      });
      try {
        expect(container.textContent).toContain(testCase.expectedHint);
      } finally {
        await unmount();
      }
    }

    // release-commit-blocked without an approved release should say "Retry now", not "Retry merge".
    const blockedRestart: VibeItem = {
      ...pausedItem("release"),
      releaseDecision: null,
      attention: {
        kind: "release-commit-blocked",
        message: "Could not commit the acknowledged worktree changes.",
        at: "2026-12-10T11:10:00.000Z",
      },
    };
    const { container, rerender, unmount } = await renderPanel({ item: blockedRestart });
    try {
      expect(button(container, "Retry now")).toBeTruthy();
      await rerender({ item: { ...blockedRestart, releaseDecision: "approved" } });
      expect(button(container, "Retry merge")).toBeTruthy();
    } finally {
      await unmount();
    }
  });

  it("focuses the narrow modal on open and returns focus to its trigger on close", async () => {
    fixture.narrow = true;
    const opener = document.createElement("button");
    opener.textContent = "Inspect item";
    document.body.appendChild(opener);
    opener.focus();
    const { unmount } = await renderPanel({ item: pausedItem("release") });
    try {
      const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
      expect(dialog).not.toBeNull();
      await vi.waitFor(() => expect(dialog?.contains(document.activeElement)).toBe(true));
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");
    } finally {
      await unmount();
      fixture.narrow = false;
    }
    try {
      await vi.waitFor(() => expect(document.activeElement).toBe(opener));
    } finally {
      opener.remove();
    }
  });

  it("returns focus to the selected column when cancelling removes the last alert opener", async () => {
    fixture.narrow = true;
    const opener = document.createElement("button");
    const hiddenCard = document.createElement("button");
    const tab = document.createElement("button");
    opener.textContent = "Inspect item";
    hiddenCard.id = `vibe-item-card-${ITEM_ID}`;
    hiddenCard.hidden = true;
    tab.textContent = "Queue";
    tab.setAttribute("role", "tab");
    // Happy DOM does not calculate geometry.
    vi.spyOn(tab, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
    document.body.append(opener, tab, hiddenCard);
    opener.focus();
    const { rerender, unmount } = await renderPanel({
      item: pausedItem("review"),
      fallbackFocus: { current: tab },
    });
    try {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      await vi.waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
      await act(async () => button(dialog, "Cancel").click());
      opener.remove();
      await rerender({
        item: makeItem({
          status: "needs-you",
          attention: {
            kind: "reviewer-edit-cancelled",
            at: "2026-12-10T10:06:00.000Z",
            message: "Attempt cancelled.",
          },
        }),
      });
      expect(document.activeElement).toBe(button(dialog, "Retry now"));
      await unmount();
      await vi.waitFor(() => expect(document.activeElement).toBe(tab));
    } finally {
      tab.remove();
      hiddenCard.remove();
    }
  });

  it("features pending decisions ahead of other alerts and leaves cancelled items off the alert", () => {
    const cancelled = makeItem({
      status: "needs-you",
      attention: {
        kind: "reviewer-edit-cancelled",
        message: "Cancelled",
        at: "2026-12-10T10:06:00Z",
      },
    });
    const other = makeItem({
      status: "needs-you",
      attention: { kind: "usage-limit", message: "Limit", at: "2026-12-10T10:06:00Z" },
    });
    const pending = pausedItem("release");
    expect(selectVibeAttentionItem([cancelled, other, pending])).toBe(pending);
    expect(selectVibeAttentionItem([cancelled, other])).toBe(other);
    expect(selectVibeAttentionItem([cancelled])).toBeNull();
  });
});

describe("VibeItemDetailPanel Activity Markdown rendering", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("resolves the detail close button when the Release action disappears", async () => {
    const onOpenRelease = vi.fn<(resolveTarget: () => HTMLButtonElement | null) => void>();
    const { container, rerender, unmount } = await renderPanel({
      item: makeItem({ status: "ready-to-release" }),
      onOpenRelease,
    });
    try {
      const inspect = [...container.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Inspect diff in Merge",
      );
      expect(inspect).toBeDefined();
      await act(async () => inspect?.click());
      const resolveTarget = onOpenRelease.mock.calls[0]?.[0];
      expect(resolveTarget?.()).toBe(inspect);

      await rerender({ item: makeItem({ status: "done" }) });
      expect(inspect?.isConnected).toBe(false);
      expect(resolveTarget?.()).toBe(container.querySelector('button[aria-label="Close"]'));
    } finally {
      await unmount();
    }
  });

  it("bounds long worktree and customized metadata labels while keeping the tag field editable", async () => {
    const branch = `vibe/${"responsive-worktree".repeat(12)}`;
    const baseBranch = `release/${"integration-branch".repeat(12)}`;
    const typeLabel = "CustomizedTypeWithALongLabel" as VibeTag;
    const priorityLabel = "CustomizedHighPriorityLabel" as VibeTag;
    const item = makeItem({
      status: "ready-to-release",
      branch,
      baseBranch,
      itemType: "bug",
      priority: "high",
      tags: ["road", "props"],
    });
    const { container, unmount } = await renderPanel({
      item,
      tagStyles: { "type:bug": { label: typeLabel }, "priority:high": { label: priorityLabel } },
    });
    try {
      expect(container.querySelector(`[title="${branch}"]`)?.classList.contains("truncate")).toBe(
        true,
      );
      const branchReferences = Array.from(container.querySelectorAll("code")).filter(
        (code) => code.textContent === branch || code.textContent === baseBranch,
      );
      expect(branchReferences.map((code) => code.textContent)).toEqual([branch, baseBranch]);
      expect(branchReferences.every((code) => code.classList.contains("wrap-anywhere"))).toBe(true);
      for (const [name, label] of [
        ["Item type", typeLabel],
        ["Item priority", priorityLabel],
      ]) {
        const trigger = container.querySelector(`[aria-label="${name}"]`);
        expect(trigger?.classList.contains("min-h-11")).toBe(false);
        expect(trigger?.classList.contains("h-11")).toBe(false);
        expect(trigger?.querySelector(".truncate")?.textContent).toBe(label);
      }
      const removeRoadBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove tag road"]',
      );
      expect(removeRoadBtn).not.toBeNull();
      expect(removeRoadBtn?.classList.contains("size-4")).toBe(true);
      expect(removeRoadBtn?.classList.contains("size-11")).toBe(false);
      for (const label of ["Add image", "Delete item", "Approve & Merge"]) {
        const btn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((el) =>
          el.textContent?.includes(label),
        );
        expect(btn).toBeDefined();
        expect(btn?.className).not.toMatch(
          /\b(min-h-11|h-11|max-md:min-h-11|pointer-coarse:min-h-11)\b/,
        );
      }
      const addTagTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Add tag"]',
      );
      expect(addTagTrigger).not.toBeNull();
      expect(addTagTrigger?.classList.contains("rounded-full")).toBe(true);
      expect(addTagTrigger?.classList.contains("text-micro/4")).toBe(true);
      expect(addTagTrigger?.classList.contains("text-base")).toBe(false);
      expect(addTagTrigger?.className).not.toMatch(/\b(min-h-11|h-11|size-11)\b/);
      expect(container.querySelector('input[aria-label="Add custom tag"]')).toBeNull();

      await act(async () => {
        addTagTrigger!.click();
      });
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Add custom tag"]',
      )!;
      expect(input).not.toBeNull();
      expect(document.activeElement).toBe(input);
      expect(input.classList.contains("text-base")).toBe(true);
      expect(input.classList.contains("h-8")).toBe(true);
      expect(input.classList.contains("h-11")).toBe(false);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          "phone",
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () =>
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
      );
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, tags: ["road", "props", "phone"] },
      });
      expect(container.querySelector('input[aria-label="Add custom tag"]')).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("renders headings (at h4+ under h3 sections), emphasis, nested lists, inline code, code blocks, links, file:// links, tables, hr, and details", async () => {
    const markdownNote = makeNote({
      noteId: "note-md",
      kind: "system",
      text: [
        "Reviewer summary: Submitted via `vibe_submit_review` for commit `abc1234`.",
        "",
        "### Grades & Key Findings",
        "",
        "- **Programming — A-** with *clean* structure",
        "  - Nested detail pointing to [Panel.tsx](file:///Users/me/acme/src/Panel.tsx)",
        "- Checked [Example Report](https://example.com/reports/2026/12/10/very-long-segment-that-must-wrap-cleanly)",
        "",
        "---",
        "",
        "| Area | Grade |",
        "| --- | --- |",
        "| UI | A |",
        "",
        "<details><summary>Inspect details</summary>",
        "",
        "Collapsed body content.",
        "</details>",
        "",
        "```ts",
        "const ok = true;",
        "```",
      ].join("\n"),
    });

    const { container, unmount } = await renderPanel({ notes: [markdownNote] });
    try {
      const activitySection = findActivitySection(container);
      const markdownRoot = activitySection.querySelector<HTMLElement>(".chat-markdown");
      expect(markdownRoot).not.toBeNull();
      expect(markdownRoot?.className).toContain("chat-markdown-compact");

      // Heading inside <h3>Activity</h3> must render at <h4> (not <h2>/<h3>) while keeping data-md-heading="3".
      const heading = activitySection.querySelector<HTMLElement>("h4[data-md-heading='3']");
      expect(heading?.textContent).toBe("Grades & Key Findings");
      expect(activitySection.querySelector(".chat-markdown h2")).toBeNull();
      expect(activitySection.querySelector(".chat-markdown h3")).toBeNull();

      expect(activitySection.querySelector("strong")?.textContent).toBe("Programming — A-");
      expect(activitySection.querySelector("em")?.textContent).toBe("clean");

      // Nested bullet lists render inside ul > li > ul > li.
      expect(activitySection.querySelectorAll("ul > li").length).toBeGreaterThanOrEqual(3);
      expect(activitySection.querySelector("ul ul > li")).not.toBeNull();

      // Inline code & file link chip
      const inlineCodes = Array.from(activitySection.querySelectorAll(":not(pre) > code")).map(
        (node) => node.textContent,
      );
      expect(inlineCodes).toEqual(["vibe_submit_review", "abc1234"]);
      expect(activitySection.querySelector("a.chat-markdown-file-link")).not.toBeNull();

      // External link, hr, table, details (rehype-raw loads lazily), and fenced code block
      const link = activitySection.querySelector<HTMLAnchorElement>(
        "a[href^='https://example.com/']",
      );
      expect(link?.textContent).toContain("Example Report");
      expect(activitySection.querySelector("hr")).not.toBeNull();
      expect(activitySection.querySelector("table")).not.toBeNull();
      await vi.waitFor(() => {
        expect(activitySection.querySelector("[data-markdown-details-summary]")).not.toBeNull();
      });
      expect(activitySection.querySelector("pre code")?.textContent).toContain("const ok = true;");

      // Raw Markdown tokens should be parsed, not printed literally.
      expect(activitySection.textContent).not.toContain("### Grades");
      expect(activitySection.textContent).not.toContain("**Programming");
    } finally {
      await unmount();
    }
  });

  it("preserves line breaks in plain-text Activity notes", async () => {
    const plainNote = makeNote({
      noteId: "note-plain",
      kind: "progress",
      text: "First line of progress\nSecond line of progress",
    });

    const { container, unmount } = await renderPanel({ notes: [plainNote] });
    try {
      const activitySection = findActivitySection(container);
      const paragraph = activitySection.querySelector(".chat-markdown p");
      expect(paragraph).not.toBeNull();
      expect(paragraph?.querySelectorAll("br").length).toBe(1);
      expect(paragraph?.textContent).toContain("First line of progress");
      expect(paragraph?.textContent).toContain("Second line of progress");
    } finally {
      await unmount();
    }
  });

  it("uses semantic list markup, keyboard-scrollable container, and non-color differentiation for system vs progress notes", async () => {
    const notes = [
      makeNote({
        noteId: "note-1",
        kind: "system",
        text: "System note with `code`",
      }),
      makeNote({
        noteId: "note-2",
        kind: "progress",
        text: "Progress note with **bold** text",
      }),
    ];

    const { container, unmount } = await renderPanel({ notes });
    try {
      const activitySection = findActivitySection(container);
      const list = activitySection.querySelector<HTMLOListElement>("ol[aria-label='Activity']");
      expect(list).not.toBeNull();
      expect(list?.tabIndex).toBe(0);
      expect(list?.className).toContain("overflow-x-hidden");
      expect(list?.className).toContain("overflow-y-auto");
      expect(list?.className).toContain("min-w-0");

      const items = Array.from(list?.querySelectorAll<HTMLLIElement>(":scope > li") ?? []);
      expect(items).toHaveLength(2);

      // Newest note (note-2, progress) renders first without System badge.
      expect(items[0]?.getAttribute("aria-label")).toBe("Progress note");
      expect(items[0]?.textContent).toContain("Progress note with bold text");
      expect(items[0]?.textContent).not.toContain("System");
      expect(items[0]?.className).toContain("min-w-0");
      expect(items[0]?.className).toContain("shrink-0");
      expect(items[0]?.className).toContain("bg-background/80");
      expect(items[0]?.className).toContain("text-foreground");
      const progressMarkdown = items[0]?.querySelector<HTMLElement>(".chat-markdown");
      expect(progressMarkdown?.className).toContain("chat-markdown-compact");
      expect(progressMarkdown?.className).toContain("text-foreground");

      // Older note (note-1, system) renders second with explicit System badge.
      expect(items[1]?.getAttribute("aria-label")).toBe("System note");
      expect(items[1]?.textContent).toContain("System");
      expect(items[1]?.textContent).toContain("System note with code");
      expect(items[1]?.className).toContain("min-w-0");
      expect(items[1]?.className).toContain("shrink-0");
      expect(items[1]?.className).toContain("bg-muted/30");
      expect(items[1]?.className).toContain("text-muted-foreground");
      const systemMarkdown = items[1]?.querySelector<HTMLElement>(".chat-markdown");
      expect(systemMarkdown?.className).toContain("chat-markdown-compact");
      expect(systemMarkdown?.className).toContain("text-muted-foreground");
    } finally {
      await unmount();
    }
  });

  it("paginates long Activity feeds and loads older notes on demand", async () => {
    const notes = Array.from({ length: 14 }, (_, index) =>
      makeNote({
        noteId: `note-${index + 1}`,
        text: `Progress step ${index + 1}`,
      }),
    );

    const { container, unmount } = await renderPanel({ notes });
    try {
      const activitySection = findActivitySection(container);
      expect(activitySection.textContent).toContain("Showing 10 of 14");
      expect(activitySection.querySelectorAll(".chat-markdown")).toHaveLength(10);

      const loadOlderButton = Array.from(activitySection.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Load older (4 remaining)"),
      );
      expect(loadOlderButton).not.toBeUndefined();

      await act(async () => {
        loadOlderButton?.click();
      });

      expect(activitySection.textContent).toContain("Showing 14 of 14");
      expect(activitySection.querySelectorAll(".chat-markdown")).toHaveLength(14);
    } finally {
      await unmount();
    }
  });

  it.each([false, true])(
    "keeps static Markdown in the panel scroll region (narrow: %s)",
    async (narrow) => {
      fixture.narrow = narrow;
      const { unmount } = await renderPanel({
        item: makeItem({
          description: "Brief paragraph.\n\n".repeat(40),
          submittedSummary: "Summary paragraph.\n\n".repeat(40),
          attachments: [
            {
              type: "image",
              id: "att-1",
              name: "sample.png",
              mimeType: "image/png",
              sizeBytes: 128,
            },
          ],
        }),
        reviews: [makeReview()],
      });
      try {
        const body = document.querySelector<HTMLElement>(
          '[data-vibe-detail-panel] [role="region"][aria-label="Item content"]',
        )!;
        expect(body.tabIndex).toBe(0);
        expect(body.classList.contains("overflow-y-auto")).toBe(true);
        expect(body.querySelector('[aria-label="Preview sample.png"]')).not.toBeNull();
        const blocks = body.querySelectorAll(".chat-markdown");
        expect(blocks).toHaveLength(5);
        for (const block of blocks) {
          expect(
            block.closest(".overflow-y-auto, .overflow-auto, .overflow-y-scroll, .overflow-scroll"),
          ).toBe(body);
          expect(block.parentElement?.className).not.toMatch(/\bmax-h-/);
        }
      } finally {
        await unmount();
        fixture.narrow = false;
      }
    },
  );

  it("uses compact Markdown styling and h4+ headings across all sibling detail-panel sections including Release summary", async () => {
    const { container, unmount } = await renderPanel({
      notes: [makeNote({ noteId: "note-1", text: "Done" })],
      reviews: [makeReview()],
    });
    try {
      const markdownRoots = Array.from(container.querySelectorAll<HTMLElement>(".chat-markdown"));
      // Brief, Builder summary, Release summary, Review summary, Review findings, Activity note = 6 surfaces
      expect(markdownRoots).toHaveLength(6);
      for (const root of markdownRoots) {
        expect(root.className).toContain("chat-markdown-compact");
        expect(root.querySelector("h2, h3")).toBeNull();
      }
      expect(container.textContent).toContain("Release Audit");
    } finally {
      await unmount();
    }
  });

  it("uploads a single attachment when pasting a screenshot exposed via both files and items and ignores duplicate concurrent pastes", async () => {
    fixture.noopCommand.mockClear();
    let resolveUpdate: ((value: { readonly _tag: "Success" }) => void) | null = null;
    fixture.noopCommand.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        }),
    );

    const { container, unmount } = await renderPanel({
      item: makeItem({ status: "queued" }),
    });
    try {
      const panel = container.querySelector<HTMLElement>('aside[aria-label="Item details"]');
      expect(panel).not.toBeNull();

      // Plain text paste passes through without preventDefault or upload.
      const textPaste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(textPaste, "clipboardData", {
        value: {
          files: [],
          items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
        },
      });
      await act(async () => {
        panel!.dispatchEvent(textPaste);
      });
      expect(textPaste.defaultPrevented).toBe(false);
      expect(fixture.noopCommand).not.toHaveBeenCalled();

      const fileFromFiles = new File([new Uint8Array([1, 2, 3, 4])], "screenshot.png", {
        type: "image/png",
        lastModified: 1_700_000_000_000,
      });
      const fileFromItems = new File([new Uint8Array([1, 2, 3, 4])], "screenshot.png", {
        type: "image/png",
        lastModified: 1_700_000_000_020,
      });

      const makePasteEvent = () => {
        const event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", {
          value: {
            files: [fileFromFiles],
            items: [{ kind: "file", type: "image/png", getAsFile: () => fileFromItems }],
          },
        });
        return event;
      };

      const outerPasteSpy = vi.fn();
      document.body.addEventListener("paste", outerPasteSpy);
      try {
        const firstPaste = makePasteEvent();
        const duplicatePaste = makePasteEvent();

        await act(async () => {
          panel!.dispatchEvent(firstPaste);
          // Second paste fires before React commits uploadingAttachments state.
          panel!.dispatchEvent(duplicatePaste);
        });

        await vi.waitFor(() => {
          expect(fixture.noopCommand).toHaveBeenCalledTimes(1);
        });

        expect(firstPaste.defaultPrevented).toBe(true);
        expect(outerPasteSpy).not.toHaveBeenCalled();
        const callArgs = fixture.noopCommand.mock.calls[0]?.[0] as {
          readonly input: { readonly addAttachments?: ReadonlyArray<{ readonly name: string }> };
        };
        expect(callArgs.input.addAttachments).toHaveLength(1);
        expect(callArgs.input.addAttachments?.[0]?.name).toBe("screenshot.png");

        await act(async () => {
          resolveUpdate?.({ _tag: "Success" });
        });

        // Already defaultPrevented paste events are ignored.
        const preventedEvent = makePasteEvent();
        preventedEvent.preventDefault();
        await act(async () => {
          panel!.dispatchEvent(preventedEvent);
        });
        expect(fixture.noopCommand).toHaveBeenCalledTimes(1);
      } finally {
        document.body.removeEventListener("paste", outerPasteSpy);
      }
    } finally {
      fixture.noopCommand.mockReset();
      fixture.noopCommand.mockImplementation(async () => ({ _tag: "Success" }));
      await unmount();
    }
  });

  it("ignores paste and drop when item status is done, cancels non-image drops, catches FileReader errors, and isolates item switches", async () => {
    fixture.noopCommand.mockClear();
    const { container, rerender, unmount } = await renderPanel({
      item: makeItem({ status: "done" }),
    });
    try {
      const panel = container.querySelector<HTMLElement>('aside[aria-label="Item details"]');
      expect(panel).not.toBeNull();

      // Done items cannot edit attachments: paste and drop are ignored.
      const shot = new File([new Uint8Array([1, 2, 3])], "done.png", { type: "image/png" });
      const donePaste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(donePaste, "clipboardData", {
        value: { files: [shot], items: [] },
      });
      const doneDrop = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(doneDrop, "dataTransfer", {
        value: { files: [shot], items: [] },
      });
      await act(async () => {
        panel!.dispatchEvent(donePaste);
        panel!.dispatchEvent(doneDrop);
      });
      expect(donePaste.defaultPrevented).toBe(false);
      expect(doneDrop.defaultPrevented).toBe(false);
      expect(fixture.noopCommand).not.toHaveBeenCalled();

      // Switch to editable queued item.
      await rerender({ item: makeItem({ itemId: "item-a" as VibeItemId, status: "queued" }) });

      // Dropping a non-image file calls preventDefault + stopPropagation and surfaces an error.
      const outerDropSpy = vi.fn();
      document.body.addEventListener("drop", outerDropSpy);
      try {
        const textDrop = new Event("drop", { bubbles: true, cancelable: true });
        Object.defineProperty(textDrop, "dataTransfer", {
          value: { files: [new File(["hello"], "notes.txt", { type: "text/plain" })], items: [] },
        });
        await act(async () => {
          panel!.dispatchEvent(textDrop);
        });
        expect(textDrop.defaultPrevented).toBe(true);
        expect(outerDropSpy).not.toHaveBeenCalled();
        await vi.waitFor(() => {
          expect(container.textContent).toContain(
            "Only image attachments are supported right now.",
          );
        });
      } finally {
        document.body.removeEventListener("drop", outerDropSpy);
      }

      // FileReader rejection is caught cleanly and releases the upload lock.
      const originalFileReader = globalThis.FileReader;
      class FailingFileReader {
        error = new DOMException("Read aborted", "AbortError");
        result: string | null = null;
        private listeners = new Map<string, Array<() => void>>();
        addEventListener(type: string, listener: () => void) {
          const list = this.listeners.get(type) ?? [];
          list.push(listener);
          this.listeners.set(type, list);
        }
        readAsDataURL() {
          queueMicrotask(() => {
            for (const listener of this.listeners.get("error") ?? []) listener();
          });
        }
      }
      vi.stubGlobal("FileReader", FailingFileReader);
      try {
        const badPaste = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(badPaste, "clipboardData", {
          value: { files: [shot], items: [] },
        });
        await act(async () => {
          panel!.dispatchEvent(badPaste);
        });
        await vi.waitFor(() => {
          expect(container.textContent).toContain("Read aborted");
        });
      } finally {
        vi.stubGlobal("FileReader", originalFileReader);
      }

      // Switching items while Item A's upload is in-flight resets the lock and does not bleed errors onto Item B.
      let resolveItemA: ((value: { readonly _tag: "Failure" }) => void) | null = null;
      fixture.noopCommand.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveItemA = resolve;
          }),
      );
      const itemAPaste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(itemAPaste, "clipboardData", {
        value: { files: [shot], items: [] },
      });
      await act(async () => {
        panel!.dispatchEvent(itemAPaste);
      });
      await vi.waitFor(() => {
        expect(fixture.noopCommand).toHaveBeenCalledTimes(1);
      });

      // Switch to Item B before Item A's upload finishes.
      await rerender({
        item: makeItem({ itemId: "item-b" as VibeItemId, title: "Item B", status: "queued" }),
      });

      // Item A's failure must not bleed onto Item B.
      await act(async () => {
        resolveItemA?.({ _tag: "Failure" });
      });
      expect(container.textContent).not.toContain("Could not add attachment.");

      // Item B is not blocked by Item A's in-flight upload lock.
      fixture.noopCommand.mockImplementationOnce(async () => ({ _tag: "Success" }));
      const itemBPaste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(itemBPaste, "clipboardData", {
        value: { files: [shot], items: [] },
      });
      await act(async () => {
        panel!.dispatchEvent(itemBPaste);
      });
      await vi.waitFor(() => {
        expect(fixture.noopCommand).toHaveBeenCalledTimes(2);
      });
      const itemBCall = fixture.noopCommand.mock.calls[1]?.[0] as {
        readonly input: { readonly itemId: string };
      };
      expect(itemBCall.input.itemId).toBe("item-b");
    } finally {
      fixture.noopCommand.mockReset();
      fixture.noopCommand.mockImplementation(async () => ({ _tag: "Success" }));
      await unmount();
    }
  });

  it("prevents concurrent attachment removal and recovers the lock when remove fails", async () => {
    fixture.noopCommand.mockClear();
    let rejectRemove: ((reason: Error) => void) | null = null;
    fixture.noopCommand.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRemove = reject;
        }),
    );

    const { container, unmount } = await renderPanel({
      item: makeItem({
        status: "queued",
        attachments: [
          {
            type: "image",
            id: "att-1",
            name: "first.png",
            mimeType: "image/png",
            sizeBytes: 128,
          },
        ],
      }),
    });
    try {
      const removeButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove first.png"]',
      );
      expect(removeButton).not.toBeNull();

      // Two synchronous clicks only fire one remove request.
      await act(async () => {
        removeButton!.click();
        removeButton!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledTimes(1);

      // Even if updateItem rejects, try/finally releases the lock and surfaces an error.
      await act(async () => {
        rejectRemove?.(new Error("Network offline"));
      });
      await vi.waitFor(() => {
        expect(container.textContent).toContain("Network offline");
      });

      // Subsequent remove succeeds because the lock was released.
      fixture.noopCommand.mockImplementationOnce(async () => ({ _tag: "Success" }));
      await act(async () => {
        removeButton!.click();
      });
      await vi.waitFor(() => {
        expect(fixture.noopCommand).toHaveBeenCalledTimes(2);
      });
    } finally {
      fixture.noopCommand.mockReset();
      fixture.noopCommand.mockImplementation(async () => ({ _tag: "Success" }));
      await unmount();
    }
  });
});

describe("VibeItemDetailPanel image preview lightbox", () => {
  const originalMatchMedia = window.matchMedia;

  function evaluateMediaQuery(
    query: string,
    viewport: { readonly width: number; readonly height: number; readonly coarsePointer: boolean },
  ): boolean {
    const evalClause = (clause: string): boolean => {
      const checks: boolean[] = [];
      for (const match of clause.matchAll(/\(\s*max-width\s*:\s*(\d+)px\s*\)/g)) {
        checks.push(viewport.width <= Number(match[1]));
      }
      for (const match of clause.matchAll(/\(\s*min-width\s*:\s*(\d+)px\s*\)/g)) {
        checks.push(viewport.width >= Number(match[1]));
      }
      for (const match of clause.matchAll(/\(\s*max-height\s*:\s*(\d+)px\s*\)/g)) {
        checks.push(viewport.height <= Number(match[1]));
      }
      if (clause.includes("orientation: portrait")) {
        checks.push(viewport.height >= viewport.width);
      }
      if (clause.includes("orientation: landscape")) {
        checks.push(viewport.width > viewport.height);
      }
      if (clause.includes("pointer: coarse")) {
        checks.push(viewport.coarsePointer);
      }
      return checks.length > 0 && checks.every(Boolean);
    };
    return query.split(",").some((clause) => evalClause(clause));
  }

  function mockViewport(viewport: {
    readonly width: number;
    readonly height: number;
    readonly coarsePointer: boolean;
  }) {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: evaluateMediaQuery(query, viewport),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })),
    });
  }

  function createFakeImageLoader() {
    const loading: Array<{ src: string; listeners: Map<string, () => void> }> = [];
    class FakeImage {
      readonly listeners = new Map<string, () => void>();
      src = "";
      addEventListener(type: string, listener: () => void) {
        this.listeners.set(type, listener);
        if (type === "load") loading.push(this);
      }
    }
    vi.stubGlobal("Image", FakeImage);
    return {
      loading,
      load: async (src: string) => {
        await act(async () => {
          for (const entry of loading) {
            if (entry.src === src) entry.listeners.get("load")?.();
          }
        });
      },
    };
  }

  function sizeElement(element: Element, width: number, height: number) {
    for (const [key, value] of Object.entries({
      offsetWidth: width,
      offsetHeight: height,
      clientWidth: width,
      clientHeight: height,
    })) {
      Object.defineProperty(element, key, { configurable: true, value });
    }
  }

  function dispatchPointer(
    target: Element,
    type: "pointerdown" | "pointermove" | "pointerup",
    pointerId: number,
    clientX: number,
    clientY: number,
    pointerType: "touch" | "mouse",
  ) {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerId,
        pointerType,
        clientX,
        clientY,
        button: 0,
      }),
    );
  }

  function parseTranslate3d(transform: string): { x: number; y: number; scale: number } | null {
    const match = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0(?:px)?\)\s*scale\(([-\d.]+)\)/.exec(
      transform,
    );
    if (!match) return null;
    return { x: Number(match[1]), y: Number(match[2]), scale: Number(match[3]) };
  }

  async function renderInAppRoot(options: {
    readonly item?: VibeItem;
    readonly notes?: ReadonlyArray<VibeNote>;
    readonly reviews?: ReadonlyArray<VibeReview>;
    readonly onClose?: () => void;
  }) {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    document.body.appendChild(appRoot);
    const root = createRoot(appRoot);
    let current = {
      item: options.item ?? makeItem(),
      notes: options.notes ?? [],
      reviews: options.reviews ?? [],
    };
    const renderWith = async (next: {
      readonly item?: VibeItem;
      readonly notes?: ReadonlyArray<VibeNote>;
      readonly reviews?: ReadonlyArray<VibeReview>;
    }) => {
      current = {
        item: next.item ?? current.item,
        notes: next.notes ?? current.notes,
        reviews: next.reviews ?? current.reviews,
      };
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeItemDetailPanel
              environmentId={ENV_ID}
              workspaceRoot="/Users/me/acme"
              item={current.item}
              notes={current.notes}
              reviews={current.reviews}
              onClose={options.onClose ?? (() => {})}
            />
          </TooltipProvider>,
        );
      });
    };
    await renderWith(current);
    return {
      container: appRoot,
      rerender: renderWith,
      unmount: async () => {
        await act(async () => {
          root.unmount();
        });
        appRoot.remove();
      },
    };
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    HTMLElement.prototype.setPointerCapture ??= () => {};
    fixture.itemImages = [];
    fixture.assetUrls.clear();
  });

  afterEach(() => {
    fixture.itemImages = [];
    fixture.assetUrls.clear();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("routes agent-generated and display_image outputs to Verification screenshots while keeping user uploads in Attachments", async () => {
    fixture.noopCommand.mockClear();
    mockViewport({ width: 1280, height: 800, coarsePointer: false });
    createFakeImageLoader();
    const item = makeItem({
      attachments: [
        { type: "image", id: "manual", name: "Brief.png", mimeType: "image/png", sizeBytes: 64 },
      ],
    });
    const displayedExisting: VibeItemImage = {
      source: "display_image",
      threadId: item.workerThreadId!,
      attachmentId: "shown-existing",
      title: "Existing UI capture",
      createdAt: "2026-12-21T10:02:00.000Z",
    };
    const generatedShot: VibeItemImage = {
      threadId: item.workerThreadId!,
      attachmentId: "generated-1",
      title: "generated-banner.png",
      createdAt: "2026-12-21T10:01:00.000Z",
    };
    for (const id of ["manual", "shown-existing", "generated-1"])
      fixture.assetUrls.set(id, `https://example.test/${id}.png`);
    const panel = await renderInAppRoot({ item });
    const attachmentsHeading = () =>
      Array.from(document.querySelectorAll("h3")).find((heading) =>
        heading.textContent?.startsWith("Attachments ("),
      )?.textContent;
    const verificationHeading = () =>
      Array.from(document.querySelectorAll("h3")).find((heading) =>
        heading.textContent?.startsWith("Verification screenshots ("),
      )?.textContent;
    const displayedTile = () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Preview Existing UI capture"]');
    const generatedTile = () =>
      document.querySelector<HTMLButtonElement>(
        'button[aria-label="Preview generated-banner.png"]',
      );
    try {
      expect(attachmentsHeading()).toBe("Attachments (1)");
      expect(verificationHeading()).toBeUndefined();
      // Include a duplicate of generated-1 (e.g. if both sources ever surfaced) and a manual ID collision.
      fixture.itemImages = [
        displayedExisting,
        { ...displayedExisting, attachmentId: "manual" },
        generatedShot,
        { ...generatedShot, source: "display_image" },
      ];
      await panel.rerender({});
      expect(attachmentsHeading()).toBe("Attachments (1)");
      expect(verificationHeading()).toBe("Verification screenshots (2)");
      expect(displayedTile()?.closest("section")?.textContent).toContain(
        "Verification screenshots (2)",
      );
      expect(generatedTile()?.closest("section")?.textContent).toContain(
        "Verification screenshots (2)",
      );
      expect(
        document.querySelector('button[aria-label="Preview Brief.png"]')?.closest("section")
          ?.textContent,
      ).toContain("Attachments (1)");
      expect(
        document.querySelectorAll('button[aria-label="Preview Existing UI capture"]'),
      ).toHaveLength(1);
      expect(
        document.querySelectorAll('button[aria-label="Preview generated-banner.png"]'),
      ).toHaveLength(1);
      expect(document.querySelector('button[aria-label*="Remove Existing"]')).toBeNull();
      expect(fixture.noopCommand).not.toHaveBeenCalled();

      await act(async () => {
        displayedTile()!.click();
      });
      expect(
        document.querySelector('[role="dialog"][aria-label="Expanded image preview"]')?.textContent,
      ).toContain("Existing UI capture (1/2)");
    } finally {
      await panel.unmount();
    }
    const reopened = await renderInAppRoot({ item });
    try {
      expect(attachmentsHeading()).toBe("Attachments (1)");
      expect(verificationHeading()).toBe("Verification screenshots (2)");
      expect(displayedTile()?.closest("section")?.textContent).toContain(
        "Verification screenshots (2)",
      );
      expect(generatedTile()?.closest("section")?.textContent).toContain(
        "Verification screenshots (2)",
      );
    } finally {
      await reopened.unmount();
    }
  });

  it("keeps the attachment grid separated from the vertical scroll container and marks attachment frames non-shrinking across 1, 4, and 8+ images", async () => {
    mockViewport({ width: 1280, height: 800, coarsePointer: false });
    createFakeImageLoader();
    const makeUploads = (n: number) =>
      Array.from({ length: n }, (_, index) => {
        const id = `upload-${index + 1}`;
        fixture.assetUrls.set(id, `https://example.test/${id}.png`);
        return {
          type: "image" as const,
          id,
          name: `Shot ${index + 1}.png`,
          mimeType: "image/png",
          sizeBytes: 64,
        };
      });

    const panel = await renderInAppRoot({ item: makeItem({ attachments: makeUploads(4) }) });
    try {
      const scroll4 = document.querySelector<HTMLElement>(
        '[data-testid="vibe-attachments-scroll"]',
      );
      const grid4 = document.querySelector<HTMLElement>('[data-testid="vibe-attachments-grid"]');
      expect(scroll4).not.toBeNull();
      expect(grid4).not.toBeNull();
      expect(scroll4).not.toBe(grid4);
      expect(scroll4!.className).not.toContain("overflow-y-auto");
      expect(grid4!.className).toContain("auto-rows-max");
      expect(grid4!.className).toContain("items-start");
      expect(grid4!.closest("section")?.className).toContain("shrink-0");

      await panel.rerender({ item: makeItem({ attachments: makeUploads(8) }) });
      const scroll8 = document.querySelector<HTMLElement>(
        '[data-testid="vibe-attachments-scroll"]',
      );
      const grid8 = document.querySelector<HTMLElement>('[data-testid="vibe-attachments-grid"]');
      expect(scroll8!.className).toContain("overflow-y-auto");
      expect(scroll8!.className).toContain("max-h-[22rem]");
      expect(grid8!.className).not.toContain("overflow-y-auto");
      expect(grid8!.className).not.toContain("max-h-");
      const mediaFrames = document.querySelectorAll<HTMLElement>(
        '[data-testid="vibe-attachment-media"]',
      );
      expect(mediaFrames).toHaveLength(8);
      for (const frame of mediaFrames) {
        expect(frame.className).toContain("aspect-video");
        expect(frame.className).toContain("shrink-0");
      }
    } finally {
      await panel.unmount();
    }
  });

  it("opens Attachments in a centered zoomable lightbox with progressive loading, controls/keyboard/wheel zoom, clamped pan, inert isolation, and clean dismissal on desktop", async () => {
    mockViewport({ width: 1280, height: 800, coarsePointer: false });
    const fakeImages = createFakeImageLoader();
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("role") === "dialog") {
          return {
            width: 1280,
            height: 800,
            top: 0,
            left: 0,
            bottom: 800,
            right: 1280,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          };
        }
        return {
          width: 0,
          height: 0,
          top: 0,
          left: 0,
          bottom: 0,
          right: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      });

    const fullUrl = "https://example.test/api/assets/att-desktop/design.png";
    fixture.assetUrls.set("att-desktop", fullUrl);
    const onClose = vi.fn();

    const { container, unmount } = await renderInAppRoot({
      item: makeItem({
        attachments: [
          {
            type: "image",
            id: "att-desktop",
            name: "design.png",
            mimeType: "image/png",
            sizeBytes: 1024,
          },
        ],
      }),
      onClose,
    });

    try {
      const aside = container.querySelector<HTMLElement>('aside[aria-label="Item details"]')!;
      const tileButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Preview design.png"]',
      )!;
      expect(tileButton).not.toBeNull();
      const tileImg = tileButton.querySelector<HTMLImageElement>("img")!;
      expect(tileImg.getAttribute("alt")).toBe("");
      expect(tileImg.getAttribute("src")).toBe(`${fullUrl}?thumbnail=1`);

      await act(async () => {
        tileImg.dispatchEvent(new Event("load"));
      });

      tileButton.focus();
      await act(async () => {
        tileButton.click();
      });

      const dialog = document.querySelector<HTMLElement>(
        '[role="dialog"][aria-label="Expanded image preview"]',
      )!;
      expect(dialog).not.toBeNull();
      expect(dialog.className).toContain("flex items-center justify-center");
      expect(dialog.querySelector('[data-slot="dialog-popup"]')).toBeNull();
      // Background panel is isolated via inert while lightbox is open.
      expect(aside.inert).toBe(true);

      // Progressive loading: cached tile thumbnail displays immediately while screen copy loads.
      const lightboxSurface = dialog.querySelector<HTMLElement>("[data-zoomable-image]")!;
      const lightboxImg = lightboxSurface.querySelector<HTMLImageElement>("img")!;
      expect(lightboxImg.getAttribute("src")).toBe(`${fullUrl}?thumbnail=1`);
      expect(fakeImages.loading.some((entry) => entry.src === `${fullUrl}?thumbnail=2048`)).toBe(
        true,
      );
      await fakeImages.load(`${fullUrl}?thumbnail=2048`);
      expect(lightboxImg.getAttribute("src")).toBe(`${fullUrl}?thumbnail=2048`);

      sizeElement(lightboxSurface, 800, 600);
      sizeElement(lightboxImg, 800, 450);

      // Visible zoom controls & keyboard shortcuts work cleanly.
      const zoomInBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!;
      const zoomOutBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Zoom out"]')!;
      expect(zoomOutBtn.disabled).toBe(true);

      await act(async () => {
        zoomInBtn.click();
      });
      expect(lightboxSurface.getAttribute("data-zoomable-image")).toBe("zoomed");
      expect(dialog.textContent).toContain("150%");
      const afterZoomIn = parseTranslate3d(lightboxImg.style.transform);
      expect(afterZoomIn?.scale).toBeCloseTo(1.5, 2);

      // Keyboard '+' zooms in further, '-' zooms back, '0' resets to fit.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }));
      });
      expect(parseTranslate3d(lightboxImg.style.transform)?.scale).toBeCloseTo(2.25, 2);

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "-", bubbles: true }));
      });
      expect(parseTranslate3d(lightboxImg.style.transform)?.scale).toBeCloseTo(1.5, 2);

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true }));
      });
      expect(lightboxSurface.getAttribute("data-zoomable-image")).toBe("fit");
      expect(lightboxImg.style.transform).toBe("");

      // Plain wheel zoom works on desktop without Ctrl and does NOT churn window keydown listeners.
      const addWindowListenerSpy = vi.spyOn(window, "addEventListener");
      try {
        for (const deltaY of [-40, -60, -100]) {
          const plainWheel = new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            deltaY,
          });
          Object.defineProperties(plainWheel, {
            clientX: { value: 400 },
            clientY: { value: 300 },
          });
          await act(async () => {
            lightboxSurface.dispatchEvent(plainWheel);
          });
        }
        const keydownReattachments = addWindowListenerSpy.mock.calls.filter(
          ([eventName]) => String(eventName) === "keydown",
        ).length;
        expect(keydownReattachments).toBe(0);
      } finally {
        addWindowListenerSpy.mockRestore();
      }
      expect(lightboxSurface.getAttribute("data-zoomable-image")).toBe("zoomed");
      expect(zoomOutBtn.disabled).toBe(false);
      const beforeDrag = parseTranslate3d(lightboxImg.style.transform)!;
      expect(beforeDrag.scale).toBeGreaterThan(1.4);

      // Moderate drag updates translate3d; excessive drag clamps strictly to maxX/maxY bounds.
      await act(async () => {
        dispatchPointer(lightboxSurface, "pointerdown", 1, 0, 0, "mouse");
        dispatchPointer(lightboxSurface, "pointermove", 1, 30, 10, "mouse");
        dispatchPointer(lightboxSurface, "pointerup", 1, 30, 10, "mouse");
      });
      const afterModerateDrag = parseTranslate3d(lightboxImg.style.transform)!;
      expect(afterModerateDrag.x).toBeGreaterThan(beforeDrag.x);

      const expectedMaxX = (800 * afterModerateDrag.scale - 800) / 2;
      const expectedMaxY = Math.max(0, (450 * afterModerateDrag.scale - 600) / 2);
      await act(async () => {
        dispatchPointer(lightboxSurface, "pointerdown", 1, 0, 0, "mouse");
        dispatchPointer(lightboxSurface, "pointermove", 1, 5000, 5000, "mouse");
        dispatchPointer(lightboxSurface, "pointerup", 1, 5000, 5000, "mouse");
      });
      const afterClampedDrag = parseTranslate3d(lightboxImg.style.transform)!;
      expect(afterClampedDrag.x).toBeCloseTo(expectedMaxX, 2);
      expect(afterClampedDrag.y).toBeCloseTo(expectedMaxY, 2);

      // Escape dismisses only the lightbox, releases inert, and restores focus to the trigger tile.
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(
        document.querySelector('[role="dialog"][aria-label="Expanded image preview"]'),
      ).toBeNull();
      expect(aside.inert).toBe(false);
      expect(document.activeElement).toBe(tileButton);
      expect(onClose).not.toHaveBeenCalled();

      // Reopen and verify Close (X) button dismissal.
      await act(async () => {
        tileButton.click();
      });
      const closeBtn = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Close image preview"]',
      )!;
      expect(closeBtn).not.toBeNull();
      await act(async () => {
        closeBtn.click();
      });
      expect(
        document.querySelector('[role="dialog"][aria-label="Expanded image preview"]'),
      ).toBeNull();
      expect(onClose).not.toHaveBeenCalled();

      // Reopen and verify backdrop click dismissal via semantic attribute.
      await act(async () => {
        tileButton.click();
      });
      const backdrop = document.querySelector<HTMLElement>("[data-lightbox-backdrop]")!;
      expect(backdrop).not.toBeNull();
      await act(async () => {
        backdrop.click();
      });
      expect(
        document.querySelector('[role="dialog"][aria-label="Expanded image preview"]'),
      ).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      rectSpy.mockRestore();
      await unmount();
    }
  });

  it("opens Verification screenshots centered full-screen on narrow portrait and mobile landscape with pinch/double-tap zoom, real gallery navigation, and abort cleanup on close", async () => {
    // Narrow non-coarse viewport (like a device preview preset) still enters full-screen darkroom mode.
    mockViewport({ width: 390, height: 844, coarsePointer: false });
    const fakeImages = createFakeImageLoader();

    const shot1Url = "https://example.test/api/assets/shot-1/downtown.png";
    const shot2Url = "https://example.test/api/assets/shot-2/uptown.png";
    fixture.assetUrls.set("shot-1", shot1Url);
    fixture.assetUrls.set("shot-2", shot2Url);
    fixture.itemImages = [
      {
        threadId: "thread-worker-1" as ThreadId,
        attachmentId: "shot-1",
        title: "Downtown view",
        createdAt: "2026-12-10T10:02:00.000Z",
      },
      {
        threadId: "thread-worker-1" as ThreadId,
        attachmentId: "shot-2",
        title: "Uptown view",
        createdAt: "2026-12-10T10:01:00.000Z",
      },
    ];

    const onClose = vi.fn();
    const { unmount } = await renderInAppRoot({ onClose });

    try {
      const panel = document.querySelector('[role="dialog"][aria-label="Item details"]')!;
      const tileButton = panel.querySelector<HTMLButtonElement>(
        'button[aria-label="Preview Downtown view"]',
      )!;
      expect(tileButton).not.toBeNull();
      const tileImg = tileButton.querySelector<HTMLImageElement>("img")!;
      expect(tileImg.getAttribute("alt")).toBe("");
      await act(async () => {
        tileImg.dispatchEvent(new Event("load"));
      });

      await act(async () => {
        tileButton.click();
      });

      const dialog = document.querySelector<HTMLElement>(
        '[role="dialog"][aria-label="Expanded image preview"]',
      )!;
      expect(dialog).not.toBeNull();
      expect(dialog.hasAttribute("data-mobile-fullscreen-image-viewer")).toBe(true);
      expect(dialog.className).toContain("fixed inset-0");
      expect(dialog.className).toContain("h-[100dvh]");
      expect(dialog.textContent).toContain("Downtown view (1/2)");

      // Starts on cached tile thumbnail while requesting the compact 1024px mobile screen copy.
      const surface = dialog.querySelector<HTMLElement>("[data-zoomable-image]")!;
      const img = surface.querySelector<HTMLImageElement>("img")!;
      expect(img.getAttribute("src")).toBe(`${shot1Url}?thumbnail=1`);
      const activeLoader = fakeImages.loading.find(
        (entry) => entry.src === `${shot1Url}?thumbnail=1024`,
      );
      expect(activeLoader).toBeDefined();

      // Pinch-to-zoom and single-finger pan update transform cleanly.
      sizeElement(surface, 390, 700);
      sizeElement(img, 390, 220);

      await act(async () => {
        dispatchPointer(surface, "pointerdown", 1, -40, 0, "touch");
        dispatchPointer(surface, "pointerdown", 2, 40, 0, "touch");
        dispatchPointer(surface, "pointermove", 2, 120, 0, "touch");
        dispatchPointer(surface, "pointerup", 2, 120, 0, "touch");
        dispatchPointer(surface, "pointerup", 1, -40, 0, "touch");
      });
      expect(surface.getAttribute("data-zoomable-image")).toBe("zoomed");
      expect(parseTranslate3d(img.style.transform)?.scale).toBeCloseTo(2, 2);

      // Navigating to the next gallery slide switches image and resets zoom to fit.
      const nextButton = dialog.querySelector<HTMLButtonElement>(
        'button[aria-label="Next image"]',
      )!;
      await act(async () => {
        nextButton.click();
      });
      expect(dialog.textContent).toContain("Uptown view (2/2)");
      const slide2Surface = dialog.querySelector<HTMLElement>("[data-zoomable-image]")!;
      expect(slide2Surface.getAttribute("data-zoomable-image")).toBe("fit");

      // ArrowLeft navigates back to slide 1.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      });
      expect(dialog.textContent).toContain("Downtown view (1/2)");

      // Double-tap zooms in and second double-tap resets to fit.
      const slide1Surface = dialog.querySelector<HTMLElement>("[data-zoomable-image]")!;
      const slide1Img = slide1Surface.querySelector<HTMLImageElement>("img")!;
      sizeElement(slide1Surface, 390, 700);
      sizeElement(slide1Img, 390, 220);
      await act(async () => {
        dispatchPointer(slide1Surface, "pointerdown", 3, 20, 0, "touch");
        dispatchPointer(slide1Surface, "pointerup", 3, 20, 0, "touch");
        dispatchPointer(slide1Surface, "pointerdown", 4, 20, 0, "touch");
        dispatchPointer(slide1Surface, "pointerup", 4, 20, 0, "touch");
      });
      expect(slide1Surface.getAttribute("data-zoomable-image")).toBe("zoomed");
      await act(async () => {
        dispatchPointer(slide1Surface, "pointerdown", 5, 20, 0, "touch");
        dispatchPointer(slide1Surface, "pointerup", 5, 20, 0, "touch");
        dispatchPointer(slide1Surface, "pointerdown", 6, 20, 0, "touch");
        dispatchPointer(slide1Surface, "pointerup", 6, 20, 0, "touch");
      });
      expect(slide1Surface.getAttribute("data-zoomable-image")).toBe("fit");
      expect(slide1Img.style.transform).toBe("");

      // Closing while high-res load is still pending aborts the loader and releases img src.
      const backButton = dialog.querySelector<HTMLButtonElement>(
        'button[aria-label="Back from image preview"]',
      )!;
      await act(async () => {
        backButton.click();
      });
      if (document.querySelector('[role="dialog"][aria-label="Expanded image preview"]')) {
        await act(async () => {
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
      }
      expect(
        document.querySelector('[role="dialog"][aria-label="Expanded image preview"]'),
      ).toBeNull();
      expect(activeLoader?.src).toBe("");
      expect(slide1Img.getAttribute("src")).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      await unmount();
    }

    // Mobile landscape (844x390) also stays in full-screen darkroom mode with safe-area classes.
    mockViewport({ width: 844, height: 390, coarsePointer: true });
    const landscapeRender = await renderInAppRoot({});
    try {
      const tileButton = landscapeRender.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Preview Downtown view"]',
      )!;
      await act(async () => {
        tileButton.click();
      });
      const dialog = document.querySelector<HTMLElement>(
        '[role="dialog"][aria-label="Expanded image preview"]',
      )!;
      expect(dialog.hasAttribute("data-mobile-fullscreen-image-viewer")).toBe(true);
      expect(dialog.className).toContain("pt-safe");
      expect(dialog.className).toContain("pl-safe");
    } finally {
      await landscapeRender.unmount();
    }
  });

  it("isolates ExpandedImageDialog from live panel updates and cleanly dismisses mobile history on item switch", async () => {
    mockViewport({ width: 390, height: 844, coarsePointer: true });
    createFakeImageLoader();
    const url = "https://example.test/api/assets/att-switch/shot.png";
    fixture.assetUrls.set("att-switch", url);

    const addListenerSpy = vi.spyOn(window, "addEventListener");
    const historyBackSpy = vi.spyOn(window.history, "back").mockImplementation(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    const itemA = makeItem({
      itemId: "item-a" as VibeItemId,
      attachments: [
        {
          type: "image",
          id: "att-switch",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 512,
        },
      ],
    });
    const { rerender, unmount } = await renderInAppRoot({ item: itemA, notes: [] });

    try {
      const panel = document.querySelector('[role="dialog"][aria-label="Item details"]')!;
      const tileButton = panel.querySelector<HTMLButtonElement>(
        'button[aria-label="Preview shot.png"]',
      )!;
      await act(async () => {
        tileButton.click();
      });
      expect(
        document.querySelector('[role="dialog"][aria-label="Expanded image preview"]'),
      ).not.toBeNull();

      const popstateCallsBefore = addListenerSpy.mock.calls.filter(
        ([eventName]) => String(eventName) === "popstate",
      ).length;
      expect(popstateCallsBefore).toBe(1);

      // Incoming live notes re-render VibeItemDetailPanel but must NOT re-register popstate on ExpandedImageDialog.
      await rerender({
        item: itemA,
        notes: [makeNote({ noteId: "note-live-1", text: "Live update while inspecting image" })],
      });
      const popstateCallsAfter = addListenerSpy.mock.calls.filter(
        ([eventName]) => String(eventName) === "popstate",
      ).length;
      expect(popstateCallsAfter).toBe(1);

      // Switching to another item dismisses the lightbox cleanly and pops the mobile history entry.
      await rerender({
        item: makeItem({ itemId: "item-b" as VibeItemId, title: "Item B" }),
      });
      expect(historyBackSpy).toHaveBeenCalledTimes(1);
      expect(
        document.querySelector('[role="dialog"][aria-label="Expanded image preview"]'),
      ).toBeNull();
    } finally {
      addListenerSpy.mockRestore();
      historyBackSpy.mockRestore();
      await unmount();
    }
  });

  it("renders Verification screenshots Load more in an unclipped footer outside the scroll region and paginates via click and guarded scroll-to-load", async () => {
    const makeShots = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, index) => {
        const id = `${prefix}-${index + 1}`;
        fixture.assetUrls.set(id, `https://example.test/api/assets/${id}/shot.png`);
        return {
          threadId: "thread-worker-1" as ThreadId,
          attachmentId: id,
          title: `Capture ${index + 1}`,
          createdAt: `2026-12-10T10:${String(20 - index).padStart(2, "0")}:00.000Z`,
        };
      });

    fixture.itemImages = makeShots(14, "paged-shot");

    const itemA = makeItem({ itemId: "item-shots-a" as VibeItemId, title: "Shots item A" });
    const { container, rerender, unmount } = await renderPanel({ item: itemA });

    try {
      const scrollRegion = container.querySelector<HTMLElement>(
        '[role="region"][aria-label="Verification screenshots"]',
      )!;
      expect(scrollRegion).not.toBeNull();
      expect(scrollRegion.className).toContain("max-h-[16.5rem]");
      expect(scrollRegion.className).toContain("overflow-y-auto");
      expect(scrollRegion.querySelectorAll('button[aria-label^="Preview "]')).toHaveLength(4);

      const section = scrollRegion.closest("section")!;
      expect(section.textContent).toContain("Verification screenshots (14)");
      expect(section.textContent).toContain("Showing 4 of 14");

      const loadMoreButton = Array.from(section.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Load more (10 remaining)"),
      );
      expect(loadMoreButton).not.toBeUndefined();
      // Keep the Load more action outside the bounded scroll viewport so it is never sliced off.
      expect(scrollRegion.contains(loadMoreButton!)).toBe(false);
      expect(loadMoreButton!.parentElement?.previousElementSibling).toBe(scrollRegion);

      // Clicking Load more advances by one page (4 -> 8).
      await act(async () => {
        loadMoreButton!.click();
      });
      expect(section.textContent).toContain("Showing 8 of 14");
      expect(scrollRegion.querySelectorAll('button[aria-label^="Preview "]')).toHaveLength(8);
      expect(section.textContent).toContain("Load more (6 remaining)");

      // Rapid back-to-back scroll events near the bottom only advance a single page (8 -> 12).
      Object.defineProperty(scrollRegion, "scrollHeight", { value: 600, configurable: true });
      Object.defineProperty(scrollRegion, "clientHeight", { value: 264, configurable: true });
      Object.defineProperty(scrollRegion, "scrollTop", { value: 300, configurable: true });

      await act(async () => {
        scrollRegion.dispatchEvent(new Event("scroll", { bubbles: false }));
        scrollRegion.dispatchEvent(new Event("scroll", { bubbles: false }));
      });
      expect(section.textContent).toContain("Showing 12 of 14");
      expect(scrollRegion.querySelectorAll('button[aria-label^="Preview "]')).toHaveLength(12);
      expect(section.textContent).toContain("Load more (2 remaining)");

      // Scrolling again after commit loads the final remaining screenshots and removes the footer.
      await act(async () => {
        scrollRegion.dispatchEvent(new Event("scroll", { bubbles: false }));
      });
      expect(section.textContent).toContain("Showing 14 of 14");
      expect(scrollRegion.querySelectorAll('button[aria-label^="Preview "]')).toHaveLength(14);
      expect(section.textContent).not.toContain("Load more");

      // Switching items resets pagination and omits the footer when <= 4 screenshots exist.
      fixture.itemImages = makeShots(4, "small-shot");
      await rerender({
        item: makeItem({ itemId: "item-shots-b" as VibeItemId, title: "Shots item B" }),
      });
      const updatedRegion = container.querySelector<HTMLElement>(
        '[role="region"][aria-label="Verification screenshots"]',
      )!;
      const updatedSection = updatedRegion.closest("section")!;
      expect(updatedSection.textContent).toContain("Verification screenshots (4)");
      expect(updatedSection.textContent).not.toContain("Showing ");
      expect(updatedSection.textContent).not.toContain("Load more");
      expect(updatedRegion.querySelectorAll('button[aria-label^="Preview "]')).toHaveLength(4);
    } finally {
      await unmount();
    }
  });
});

describe("VibeItemDetailPanel deploy recovery & activation holds", () => {
  it("shows readable failure reason, routes to Release History without a deploy chat, and disables Accept as-is under a hold", async () => {
    const onOpenDeployHistory = vi.fn();
    const reason = "The Deploy Agent prompt state was lost.";
    const recovery = await renderPanel({
      item: makeItem({
        title: "Resolve failed deploy for v1.4.0",
        description: `${reason}\n\nUse the matching Release History entry to diagnose the failure.`,
        deployRecovery: {
          releaseId: "release-v1.4.0" as never,
          targetBranch: "release/1.4",
          deployThreadId: null,
          failedAt: "2026-12-10T10:10:00.000Z",
          reason,
          manual: false,
        },
      }),
      onOpenDeployHistory,
    });
    try {
      const recoverySection = recovery.container.querySelector(
        'section[aria-label="Deploy recovery"]',
      );
      expect(recoverySection?.textContent).toContain(reason);
      expect(recoverySection?.textContent).not.toContain("Open Deploy chat");
      const historyButton = Array.from(
        recoverySection?.querySelectorAll<HTMLButtonElement>("button") ?? [],
      ).find((button) => button.textContent?.includes("Open Merge History"));
      expect(historyButton).toBeDefined();
      await act(async () => {
        historyButton!.click();
      });
      expect(onOpenDeployHistory).toHaveBeenCalledTimes(1);
    } finally {
      await recovery.unmount();
    }

    const capacity = await renderPanel({
      item: makeItem({
        status: "needs-you",
        deployRecovery: {
          releaseId: "release-v1.5.0" as never,
          targetBranch: "main",
          deployThreadId: "thread-deploy-1" as ThreadId,
          failedAt: "2026-12-10T10:15:00.000Z",
          reason: "The release build failed.",
          manual: true,
          capacityHold: true,
        },
      }),
      onOpenDeployHistory,
    });
    try {
      const recoverySection = capacity.container.querySelector(
        'section[aria-label="Deploy recovery"]',
      );
      expect(recoverySection?.textContent).toContain("View unresolved merges");
      expect(recoverySection?.textContent).not.toContain("Open Deploy chat");
    } finally {
      await capacity.unmount();
    }

    const heldNeedsYou = await renderPanel({
      item: makeItem({
        status: "needs-you",
        attention: {
          kind: "turn-failed",
          message: "Provider error",
          at: "2026-12-10T10:20:00.000Z",
        },
      }),
      activationHold: "Resolve the priority blocker before starting other work on this board.",
    });
    try {
      const acceptButton = Array.from(
        heldNeedsYou.container.querySelectorAll<HTMLButtonElement>("button"),
      ).find((button) => button.textContent?.includes("Accept as Staged"));
      expect(acceptButton).toBeDefined();
      expect(acceptButton!.disabled).toBe(true);
      expect(heldNeedsYou.container.textContent).toContain("Resolve the priority blocker");
    } finally {
      await heldNeedsYou.unmount();
    }

    const longAttentionMessage = [
      "Could not fast-forward main because local changes in the base checkout overlap:",
      "- apps/server/src/vibe/VibeScheduler.ts",
      "- apps/server/src/vibe/vibeGit.ts",
      "- apps/web/src/components/vibe/VibeItemDetailPanel.tsx",
      "Please commit or stash those edits before retrying.",
    ].join("\n");
    const longAttentionPanel = await renderPanel({
      item: makeItem({
        status: "needs-you",
        attention: {
          kind: "merge-blocked",
          message: longAttentionMessage,
          at: "2026-12-10T10:25:00.000Z",
        },
      }),
    });
    try {
      const note = longAttentionPanel.container.querySelector(
        '[data-testid="vibe-detail-technical-note"]',
      )!;
      const [toggleButton, copyButton] = [...note.querySelectorAll("button")];
      expect(toggleButton?.textContent).toBe("Technical note");
      expect(toggleButton?.getAttribute("aria-expanded")).toBe("false");
      expect(longAttentionPanel.container.textContent).not.toContain("VibeScheduler.ts");

      await act(async () => toggleButton!.click());
      expect(toggleButton?.getAttribute("aria-expanded")).toBe("true");
      expect(note.querySelector('[role="region"]')?.textContent).toBe(longAttentionMessage);

      const writeText = vi.fn(async (_text: string) => {});
      vi.stubGlobal("navigator", { ...window.navigator, clipboard: { writeText } });
      try {
        await act(async () => copyButton!.click());
        expect(writeText).toHaveBeenCalledExactlyOnceWith(longAttentionMessage);
        expect(copyButton?.textContent).toBe("Copied");
      } finally {
        vi.unstubAllGlobals();
      }

      await act(async () => toggleButton!.click());
      expect(longAttentionPanel.container.textContent).not.toContain("VibeScheduler.ts");
    } finally {
      await longAttentionPanel.unmount();
    }
  });

  it("displays curated tag quick-picks, marks legacy tags gracefully, and keeps tag pills compact", async () => {
    const item = makeItem({
      itemType: "bug",
      priority: "high",
      tags: ["collision", "ui"] as ReadonlyArray<VibeTag>,
    });
    const { container, unmount } = await renderPanel({
      item,
      allowedTags: ["ui", "backend", "testing"] as ReadonlyArray<VibeTag>,
    });
    try {
      // Legacy tag renders with dashed border and remains removable without any retired Auto-tag prompt.
      const legacyChip = Array.from(container.querySelectorAll("span")).find(
        (el) =>
          el.getAttribute("title")?.includes("Legacy tag") && el.textContent?.includes("collision"),
      );
      expect(legacyChip).toBeDefined();
      expect(legacyChip?.classList.contains("border-dashed")).toBe(true);
      expect(container.querySelector('button[aria-label="Remove tag collision"]')).not.toBeNull();
      expect(container.querySelector('button[aria-label="Auto-tag item"]')).toBeNull();

      // Curated quick-pick strip lists remaining allowed tags (excluding already-applied "ui") without 44px bloat.
      const curatedGroup = container.querySelector('[role="group"][aria-label="Curated tags"]');
      expect(curatedGroup).not.toBeNull();
      const quickButtons = Array.from(curatedGroup!.querySelectorAll<HTMLButtonElement>("button"));
      expect(quickButtons.map((btn) => btn.getAttribute("aria-label"))).toEqual([
        "Add tag backend",
        "Add tag testing",
      ]);
      for (const btn of quickButtons) {
        expect(btn.className).not.toMatch(/\b(min-h-11|h-11|size-11)\b/);
      }

      // Clicking a curated quick-pick chip adds it immediately.
      await act(async () => {
        quickButtons[0]!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, tags: ["collision", "ui", "backend"] },
      });

      // Clicking the compact "+ Add tag" pill opens the input, and typing an uppercase curated tag normalizes to canonical lowercase casing.
      fixture.noopCommand.mockClear();
      const addTagTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Add tag"]',
      );
      expect(addTagTrigger).not.toBeNull();
      expect(addTagTrigger?.classList.contains("text-micro/4")).toBe(true);
      expect(addTagTrigger?.className).not.toMatch(/\b(min-h-11|h-11|size-11)\b/);
      await act(async () => {
        addTagTrigger!.click();
      });
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Add custom tag"]',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          "TESTING",
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, tags: ["collision", "ui", "testing"] },
      });
      expect(container.querySelector('input[aria-label="Add custom tag"]')).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("renders a Low disk badge for low-disk pauses and hydrates full findings for Done items", async () => {
    const lowDiskItem = makeItem({
      status: "needs-you",
      attention: {
        kind: "low-disk",
        message: "Only 1.50 GiB of disk space is free.",
        at: "2026-12-10T12:00:00.000Z",
      },
    });
    const first = await renderPanel({ item: lowDiskItem });
    try {
      expect(first.container.textContent).toContain("Low disk");
    } finally {
      await first.unmount();
    }

    const doneItem = makeItem({ status: "done", completedAt: "2026-12-10T12:00:00.000Z" });
    const compactedReview: VibeReview = {
      ...makeReview(),
      status: "passed",
      grades: [{ discipline: "Programming", grade: "A", findings: "" }],
    };
    const fullReview: VibeReview = {
      ...makeReview(),
      status: "passed",
      grades: [{ discipline: "Programming", grade: "A", findings: "Hydrated full finding text." }],
    };
    fixture.itemDetail = {
      item: doneItem,
      notes: [
        makeNote({ noteId: "n-1" as VibeNote["noteId"], text: "Earlier hydrated note" }),
        makeNote({ noteId: "n-2" as VibeNote["noteId"], text: "Latest hydrated note" }),
      ],
      reviews: [fullReview],
    };
    const second = await renderPanel({
      item: doneItem,
      notes: [makeNote({ noteId: "n-2" as VibeNote["noteId"], text: "Latest hydrated note" })],
      reviews: [compactedReview],
    });
    try {
      expect(second.container.textContent).toContain("Staged");
      expect(second.container.textContent).not.toContain("Done");
      expect(second.container.textContent).toContain("Hydrated full finding text.");
      expect(second.container.textContent).toContain("Earlier hydrated note");
    } finally {
      fixture.itemDetail = null;
      await second.unmount();
    }
  });
});

describe("VibeItemDetailPanel review cards", () => {
  it("labels external evidence separately from reviewer findings", async () => {
    const { container, unmount } = await renderPanel({
      reviews: [
        makeReview({
          reportedChecks: [
            { criterion: "C1", kind: "execution", source: "attested-ci", status: "passed" },
            { criterion: "C2", kind: "execution", source: "attested-ci", status: "unavailable" },
            { criterion: "C3", kind: "inspection", source: "reviewer", status: "passed" },
            { criterion: "C4", kind: "inspection", source: "reviewer", status: "waived" },
          ],
          ciReceipts: ["C1", "C256"].map((criterion) => ({
            criterion,
            keySha256: "1e2c7a79b340".repeat(6).slice(0, 64),
          })),
        }),
      ],
    });
    try {
      const list = container.querySelector('[aria-label="Attested CI receipts"]');
      expect(container.textContent).toContain("C1 · Execution (attested) · attested-ci · passed");
      expect(container.textContent).toContain(
        "C2 · Execution (unverified) · attested-ci · unavailable",
      );
      expect(container.textContent).toContain("C3 · Inspection · reviewer · passed");
      expect(container.textContent).toContain("C4 · Waived · reviewer · waived");
      expect(list?.textContent).toContain("Attested CI · C1");
      expect(list?.textContent).toContain("Ed25519 key 1e2c7a79b340");
      expect(list?.textContent).toContain("Attested CI · C256");
      expect(list?.querySelectorAll("li")).toHaveLength(2);
    } finally {
      await unmount();
    }
  });

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it.each(["snapshot", "detail"])(
    "labels %s checks without asserting execution or displaying arbitrary IDs",
    async (surface) => {
      const checks = [
        { criterion: "C1", kind: "inspection", source: "reviewer", status: "passed" },
        { criterion: "C2", kind: "execution", source: "reviewer", status: "passed" },
        { criterion: "private text", source: "reviewer", status: "skipped" },
      ] as const;
      const review = makeReview({
        status: "failed",
        summary: null,
        grades: [],
        ...(surface === "snapshot"
          ? { reportedChecks: checks }
          : {
              evidence: {
                revision: "current",
                checks: checks.map((check) => ({
                  ...check,
                  steps: "Read the diff",
                  result: "Matched",
                  artifact: "review.diff",
                })),
              },
            }),
      });
      const { container, unmount } = await renderPanel({ reviews: [review] });
      try {
        const section = findReviewsSection(container);
        const list = section.querySelector('ul[aria-label="Reported checks"]');
        expect(Array.from(list!.children, (row) => row.textContent)).toEqual([
          "C1 · Inspection · reviewer · passed",
          "C2 · Execution (reviewer) · reviewer · passed",
          "Unknown check · Unspecified (legacy) · reviewer · skipped",
        ]);
        const toggle = section.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
        expect(toggle.getAttribute("aria-expanded")).toBe("true");
        await act(async () => toggle.click());
        expect(section.textContent).not.toContain("Execution");
      } finally {
        await unmount();
      }
    },
  );

  it("renders empty running and whitespace-only review cards without a toggle button, chevron, or blank body", async () => {
    const runningReview = makeReview({
      reviewId: "review-2" as VibeReviewId,
      round: 2,
      status: "running",
      summary: null,
      grades: [],
      completedAt: null,
    });
    const whitespacePausedReview = makeReview({
      reviewId: "review-1" as VibeReviewId,
      round: 1,
      status: "paused",
      summary: "   \n\t  ",
      grades: [],
      completedAt: null,
    });

    const { container, unmount } = await renderPanel({
      item: makeItem({ status: "reviewing", reviewRound: 2 }),
      reviews: [whitespacePausedReview, runningReview],
    });
    try {
      const reviewsSection = findReviewsSection(container);
      const cards = Array.from(reviewsSection.querySelectorAll<HTMLElement>(":scope > div > div"));
      expect(cards).toHaveLength(2);

      // Newest review (Round 2 · running) has defaultExpanded=true, yet must not be expandable or render a blank body.
      const round2Card = cards[0]!;
      expect(round2Card.children).toHaveLength(1);
      expect(round2Card.textContent).toContain("Round 2 · running");
      expect(round2Card.querySelector("button")).toBeNull();
      expect(round2Card.querySelector("[aria-expanded]")).toBeNull();
      expect(round2Card.querySelector(".border-t")).toBeNull();
      // Only the Review chat link's ExternalLinkIcon SVG is present; no chevron SVG in the header label.
      const round2HeaderLabel = round2Card.firstElementChild?.firstElementChild as HTMLElement;
      expect(round2HeaderLabel.tagName).toBe("DIV");
      expect(round2HeaderLabel.querySelectorAll("svg")).toHaveLength(0);
      expect(round2Card.querySelector("a")?.textContent).toContain("Review chat");

      // Older review (Round 1 · paused) with whitespace-only summary keeps its status icon, has no chevron/toggle, and renders no body.
      const round1Card = cards[1]!;
      expect(round1Card.children).toHaveLength(1);
      expect(round1Card.textContent).toContain("Round 1 · paused");
      expect(round1Card.querySelector("button")).toBeNull();
      expect(round1Card.querySelector("[aria-expanded]")).toBeNull();
      expect(round1Card.querySelector(".border-t")).toBeNull();
      const round1HeaderLabel = round1Card.firstElementChild?.firstElementChild as HTMLElement;
      expect(round1HeaderLabel.tagName).toBe("DIV");
      // Exactly one SVG for the paused AlertTriangleIcon (no chevron).
      expect(round1HeaderLabel.querySelectorAll("svg")).toHaveLength(1);
      expect(round1Card.querySelector("a")?.textContent).toContain("Review chat");
    } finally {
      await unmount();
    }
  });

  it("transitions an empty running review into an expanded card once summary or grades arrive and respects user toggling", async () => {
    const runningRound2 = makeReview({
      reviewId: "review-2" as VibeReviewId,
      round: 2,
      status: "running",
      summary: null,
      grades: [],
      completedAt: null,
    });
    const failedRound1 = makeReview({
      reviewId: "review-1" as VibeReviewId,
      round: 1,
      status: "failed",
      summary: "Needs stronger test coverage.",
      grades: [
        {
          discipline: "Testing",
          grade: "B",
          findings: "Add coverage for empty review states.",
        },
      ],
    });

    const { container, rerender, unmount } = await renderPanel({
      item: makeItem({ status: "reviewing", reviewRound: 2 }),
      reviews: [failedRound1, runningRound2],
    });
    try {
      const reviewsSection = findReviewsSection(container);
      const getCards = () =>
        Array.from(reviewsSection.querySelectorAll<HTMLElement>(":scope > div > div"));

      // Initially Round 2 is non-expandable and Round 1 is collapsed (index=1 -> defaultExpanded=false).
      const initialRound2 = getCards()[0]!;
      expect(initialRound2.querySelector("button")).toBeNull();
      expect(initialRound2.children).toHaveLength(1);

      const initialRound1 = getCards()[1]!;
      const round1Toggle = initialRound1.querySelector<HTMLButtonElement>("button[aria-expanded]");
      expect(round1Toggle).not.toBeNull();
      expect(round1Toggle?.getAttribute("aria-expanded")).toBe("false");
      expect(round1Toggle?.getAttribute("aria-controls")).toBeNull();
      expect(initialRound1.textContent).not.toContain("Needs stronger test coverage.");

      // User can expand and collapse populated Round 1.
      await act(async () => {
        round1Toggle!.click();
      });
      expect(round1Toggle?.getAttribute("aria-expanded")).toBe("true");
      const round1ControlsId = round1Toggle?.getAttribute("aria-controls");
      expect(round1ControlsId).toBeTruthy();
      expect(
        initialRound1.querySelector(`#${CSS.escape(round1ControlsId!)}`)?.textContent,
      ).toContain("Needs stronger test coverage.");

      await act(async () => {
        round1Toggle!.click();
      });
      expect(round1Toggle?.getAttribute("aria-expanded")).toBe("false");
      expect(initialRound1.textContent).not.toContain("Needs stronger test coverage.");

      // Round 2 finishes and receives summary + grades on the same reviewId.
      const completedRound2 = makeReview({
        ...runningRound2,
        status: "passed",
        summary: "All review card states look clean.",
        grades: [
          {
            discipline: "Frontend",
            grade: "A",
            findings: "Verified empty and populated states.",
          },
        ],
        completedAt: "2026-12-10T10:12:00.000Z",
      });
      await rerender({
        item: makeItem({ status: "done", reviewRound: 2 }),
        reviews: [failedRound1, completedRound2],
      });

      // Round 2 now renders expanded (respecting defaultExpanded=true) with chevron, aria-expanded, and body.
      const updatedRound2 = getCards()[0]!;
      const round2Toggle = updatedRound2.querySelector<HTMLButtonElement>("button[aria-expanded]");
      expect(round2Toggle).not.toBeNull();
      expect(round2Toggle?.getAttribute("aria-expanded")).toBe("true");
      const round2ControlsId = round2Toggle?.getAttribute("aria-controls");
      expect(round2ControlsId).toBeTruthy();
      expect(updatedRound2.textContent).toContain("Round 2 · passed (min A / target A)");
      expect(updatedRound2.textContent).toContain("All review card states look clean.");
      expect(updatedRound2.textContent).toContain("Verified empty and populated states.");

      // User can collapse and re-expand the newly populated Round 2 card.
      await act(async () => {
        round2Toggle!.click();
      });
      expect(round2Toggle?.getAttribute("aria-expanded")).toBe("false");
      expect(round2Toggle?.getAttribute("aria-controls")).toBeNull();
      expect(updatedRound2.textContent).not.toContain("All review card states look clean.");

      await act(async () => {
        round2Toggle!.click();
      });
      expect(round2Toggle?.getAttribute("aria-expanded")).toBe("true");
      expect(updatedRound2.textContent).toContain("All review card states look clean.");
    } finally {
      await unmount();
    }
  });

  it("supports summary-only and grades-only reviews while omitting blank summary and findings boxes", async () => {
    const gradesOnlyReview = makeReview({
      reviewId: "review-2" as VibeReviewId,
      round: 2,
      status: "failed",
      summary: "   \n  ",
      grades: [
        {
          discipline: "UX",
          grade: "B+",
          findings: "   ",
        },
      ],
    });
    const summaryOnlyReview = makeReview({
      reviewId: "review-1" as VibeReviewId,
      round: 1,
      status: "invalid",
      summary: "Review exited before submitting structured grades.",
      grades: [],
    });

    const { container, unmount } = await renderPanel({
      item: makeItem({ status: "working", reviewRound: 2 }),
      reviews: [summaryOnlyReview, gradesOnlyReview],
    });
    try {
      const reviewsSection = findReviewsSection(container);
      const cards = Array.from(reviewsSection.querySelectorAll<HTMLElement>(":scope > div > div"));
      expect(cards).toHaveLength(2);

      // Round 2 (grades-only, whitespace summary + whitespace findings): expanded, renders grade without blank summary/findings markdown containers.
      const gradesOnlyCard = cards[0]!;
      const gradesToggle = gradesOnlyCard.querySelector<HTMLButtonElement>("button[aria-expanded]");
      expect(gradesToggle?.getAttribute("aria-expanded")).toBe("true");
      expect(gradesOnlyCard.textContent).toContain("UX");
      expect(gradesOnlyCard.textContent).toContain("B+");
      expect(gradesOnlyCard.querySelectorAll(".chat-markdown")).toHaveLength(0);
      expect(
        Array.from(gradesOnlyCard.querySelectorAll("button")).some(
          (btn) => btn.textContent?.trim() === "Accept",
        ),
      ).toBe(true);

      // Round 1 (summary-only, no grades): expandable, collapsed initially, shows interrupted label and summary when toggled.
      const summaryOnlyCard = cards[1]!;
      expect(summaryOnlyCard.textContent).toContain("Round 1 · interrupted (not counted)");
      expect(summaryOnlyCard.textContent).not.toContain("· invalid");
      const summaryToggle =
        summaryOnlyCard.querySelector<HTMLButtonElement>("button[aria-expanded]");
      expect(summaryToggle?.getAttribute("aria-expanded")).toBe("false");
      await act(async () => {
        summaryToggle!.click();
      });
      expect(summaryToggle?.getAttribute("aria-expanded")).toBe("true");
      expect(summaryOnlyCard.textContent).toContain(
        "Review exited before submitting structured grades.",
      );
      expect(summaryOnlyCard.querySelectorAll(".chat-markdown")).toHaveLength(1);
    } finally {
      await unmount();
    }
  });

  it("offers only Retry deploy when a merged recovery could not be deployed again", async () => {
    fixture.retryItem.mockClear();
    const findButton = (container: HTMLElement, label: string) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (entry) => entry.textContent?.trim() === label,
      );
    const recovery = {
      status: "needs-you" as const,
      attention: {
        kind: "turn-failed" as const,
        message: "The fix is merged at abc1234, but v2.0.0 could not be deployed again.",
        at: "2026-12-11T10:00:00.000Z",
      },
      deployRecovery: {
        releaseId: "release-v2" as never,
        targetBranch: "main",
        deployThreadId: null,
        failedAt: "2026-12-10T10:10:00.000Z",
        reason: "The build broke.",
        manual: true,
      },
    };
    const merged = await renderPanel({ item: makeItem({ ...recovery, mergedCommit: "abc1234" }) });
    try {
      expect(merged.container.textContent).toContain("retry the deploy.");
      expect(merged.container.textContent).not.toMatch(/Retry recovery|Move to end of queue/u);
      await act(async () => findButton(merged.container, "Retry deploy")?.click());
      expect(fixture.retryItem).toHaveBeenCalledTimes(1);
    } finally {
      await merged.unmount();
    }

    const unmerged = await renderPanel({ item: makeItem(recovery) });
    try {
      expect(findButton(unmerged.container, "Retry recovery")).toBeTruthy();
      expect(findButton(unmerged.container, "Move to end of queue")).toBeTruthy();
    } finally {
      await unmerged.unmount();
    }
  });

  it("offers Stash local changes & retry and Move to end of queue for local-change merge-blocked items", async () => {
    fixture.retryItem.mockClear();
    fixture.requeueItem.mockClear();

    const localChangePanel = await renderPanel({
      item: makeItem({
        status: "needs-you",
        attention: {
          kind: "merge-blocked",
          message:
            "Cannot merge into main: the checked-out workspace has uncommitted local changes in src/shader.cginc. Commit, stash, or discard them in the target checkout, then retry.",
          at: "2026-12-11T10:00:00.000Z",
        },
      }),
    });
    try {
      const buttons = Array.from(
        localChangePanel.container.querySelectorAll<HTMLButtonElement>("button"),
      );
      const retryButton = buttons.find((btn) => btn.textContent?.includes("Retry merge"));
      const stashRetryButton = buttons.find((btn) =>
        btn.textContent?.includes("Stash local changes & retry"),
      );
      const requeueButton = buttons.find((btn) =>
        btn.textContent?.includes("Move to end of queue"),
      );
      expect(retryButton).toBeDefined();
      expect(stashRetryButton).toBeDefined();
      expect(requeueButton).toBeDefined();
      expect(stashRetryButton?.getAttribute("title")).toContain("git stash pop");

      await act(async () => {
        stashRetryButton!.click();
      });
      expect(fixture.retryItem).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: "item-1", stashTargetChanges: true },
      });

      await act(async () => {
        requeueButton!.click();
      });
      expect(fixture.requeueItem).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: "item-1" },
      });
    } finally {
      await localChangePanel.unmount();
    }

    // Non-local-change merge-blocked items still offer Retry merge + Move to end of queue, without the stash action.
    const nonLocalPanel = await renderPanel({
      item: makeItem({
        status: "needs-you",
        attention: {
          kind: "merge-blocked",
          message: "The Release Agent chat was archived repeatedly.",
          at: "2026-12-11T10:00:00.000Z",
        },
      }),
    });
    try {
      const buttons = Array.from(
        nonLocalPanel.container.querySelectorAll<HTMLButtonElement>("button"),
      );
      expect(buttons.some((btn) => btn.textContent?.includes("Retry merge"))).toBe(true);
      expect(buttons.some((btn) => btn.textContent?.includes("Move to end of queue"))).toBe(true);
      expect(buttons.some((btn) => btn.textContent?.includes("Stash local changes & retry"))).toBe(
        false,
      );
      // Only a release-gate retest lets the owner override the review with Accept as-is.
      expect(buttons.some((btn) => btn.textContent?.includes("Accept as Staged"))).toBe(false);
    } finally {
      await nonLocalPanel.unmount();
    }

    const retestPanel = await renderPanel({
      item: makeItem({
        status: "needs-you",
        reviewInvalidatedThroughRound: 1,
        attention: {
          kind: "merge-blocked",
          message:
            "Retest before release. Files in the worktree changed after the passing review, so it no longer covers what would ship.",
          at: "2026-12-11T10:00:00.000Z",
        },
      }),
    });
    try {
      const buttons = Array.from(
        retestPanel.container.querySelectorAll<HTMLButtonElement>("button"),
      );
      expect(buttons.some((btn) => btn.textContent?.includes("Retry merge"))).toBe(true);
      expect(buttons.some((btn) => btn.textContent?.includes("Move to end of queue"))).toBe(true);
      expect(buttons.some((btn) => btn.textContent?.includes("Accept as Staged"))).toBe(true);
    } finally {
      await retestPanel.unmount();
    }
  });

  it("says calmly that an item waits for a busy computer, and offers Retry now and Accept", async () => {
    fixture.retryItem.mockClear();
    const since = "2026-12-11T10:00:00.000Z";
    const graded = makeReview({
      status: "paused",
      targetGrade: "A-",
      grades: [{ discipline: "Engineering", grade: "A", findings: "Good." }],
      completedAt: null,
    });
    const panel = await renderPanel({
      item: makeItem({
        status: "reviewing",
        reviewRound: graded.round,
        computerWait: { since },
      }),
      nowMs: Date.parse(since) + 12 * 60_000,
      reviews: [graded],
    });
    try {
      const section = panel.container.querySelector('[data-testid="vibe-detail-computer-wait"]')!;
      expect(section.textContent).toBe(
        "Waiting for this computer to have time to check the work. It will carry on by itself. Waiting 12 min.Retry now",
      );
      // Nothing is wrong, so nothing looks like a warning, and its round is not called paused.
      expect(panel.container.innerHTML).not.toContain("lucide-triangle-alert");
      expect(section.outerHTML).not.toMatch(/amber|rose|destructive/u);
      expect(panel.container.textContent).toContain(`Round ${graded.round} · waiting`);
      const button = (label: string) =>
        [...panel.container.querySelectorAll("button")].find((entry) =>
          entry.textContent?.includes(label),
        );
      expect(button(`Accept Round ${graded.round} (A)`)?.disabled).toBe(false);
      await act(async () => button("Retry now")!.click());
      expect(fixture.retryItem).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID },
      });
    } finally {
      await panel.unmount();
    }

    const merging = await renderPanel({
      item: makeItem({ status: "merging", computerWait: { since } }),
    });
    try {
      expect(merging.container.textContent).toContain("Waiting to merge");
      expect(merging.container.textContent).toContain("Accept as Staged");
    } finally {
      await merging.unmount();
    }
  });

  it("offers Retry now but no queue move on a pause an older version made for a busy computer", async () => {
    const panel = await renderPanel({
      item: makeItem({
        status: "needs-you",
        attention: {
          kind: "scheduler-timeout",
          message: `${VIBE_COMPUTER_BUSY_PREFIX} to finish checking this item.`,
          at: "2026-12-11T10:00:00.000Z",
          resumeStatus: "merging",
        },
      }),
    });
    try {
      const labels = Array.from(panel.container.querySelectorAll("button")).map(
        (button) => button.textContent ?? "",
      );
      expect(labels.some((label) => label.includes("Retry now"))).toBe(true);
      expect(labels.some((label) => label.includes("Move to end of queue"))).toBe(false);
    } finally {
      await panel.unmount();
    }
  });

  it("hides Accept on reviews before or at a merge conflict and only targets eligible post-conflict reviews", async () => {
    fixture.acceptItem.mockClear();
    const round1 = makeReview({
      reviewId: "review-1" as VibeReviewId,
      round: 1,
      status: "failed",
      grades: [{ discipline: "Engineering", grade: "D", findings: "Early draft." }],
      reviewedCommit: "1111111111111111111111111111111111111111",
    });
    const round2 = makeReview({
      reviewId: "review-2" as VibeReviewId,
      round: 2,
      status: "failed",
      grades: [{ discipline: "Engineering", grade: "C+", findings: "Needs fixes." }],
      reviewedCommit: "2222222222222222222222222222222222222222",
    });
    const round3 = makeReview({
      reviewId: "review-3" as VibeReviewId,
      round: 3,
      status: "passed",
      targetGrade: "A-",
      grades: [{ discipline: "Engineering", grade: "A-", findings: "Passed before conflict." }],
      reviewedCommit: "3333333333333333333333333333333333333333",
    });
    const round4 = makeReview({
      reviewId: "review-4" as VibeReviewId,
      round: 4,
      status: "failed",
      targetGrade: "A-",
      grades: [{ discipline: "Engineering", grade: "C+", findings: "Post-conflict round." }],
      reviewedCommit: "4444444444444444444444444444444444444444",
    });
    const round5 = makeReview({
      reviewId: "review-5" as VibeReviewId,
      round: 5,
      status: "running",
      grades: [],
      summary: null,
      completedAt: null,
    });

    const panel = await renderPanel({
      item: makeItem({
        status: "reviewing",
        reviewRound: 5,
        reviewInvalidatedThroughRound: 3,
      }),
      reviews: [round1, round2, round3, round4, round5],
    });
    try {
      const reviewsSection = findReviewsSection(panel.container);
      expect(reviewsSection.textContent).toContain(
        "Reviews from before or at a merge conflict, deploy error, or failed merge check cannot be accepted.",
      );
      const cards = Array.from(reviewsSection.querySelectorAll<HTMLElement>(":scope > div > div"));
      expect(cards).toHaveLength(5);

      const hasAcceptButton = (card: HTMLElement) =>
        Array.from(card.querySelectorAll("button")).some(
          (btn) => btn.textContent?.trim() === "Accept",
        );

      // Ordered newest first: Round 5 (running), Round 4 (post-conflict), Round 3 (at conflict), Round 2, Round 1.
      expect(cards[0]!.textContent).toContain("Round 5 · running");
      expect(hasAcceptButton(cards[0]!)).toBe(false);

      expect(cards[1]!.textContent).toContain("Round 4 · failed");
      expect(hasAcceptButton(cards[1]!)).toBe(true);

      expect(cards[2]!.textContent).toContain("Round 3 · passed");
      expect(hasAcceptButton(cards[2]!)).toBe(false);

      expect(cards[3]!.textContent).toContain("Round 2 · failed");
      expect(hasAcceptButton(cards[3]!)).toBe(false);

      expect(cards[4]!.textContent).toContain("Round 1 · failed");
      expect(hasAcceptButton(cards[4]!)).toBe(false);

      // Top-level Accept button targets post-conflict Round 4, not Round 3.
      const topAccept = Array.from(
        panel.container.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.includes("Accept Round 4"));
      expect(topAccept).toBeDefined();

      await act(async () => {
        topAccept!.click();
      });
      const confirmButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.includes("Reset & Accept"));
      expect(confirmButton).toBeDefined();
      await act(async () => {
        confirmButton!.click();
      });
      expect(fixture.acceptItem).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, reviewId: "review-4" },
      });
    } finally {
      await panel.unmount();
    }
  });

  it("does not target pre-conflict or pre-deploy-error reviews from the top-level Accept action when no post-fix review exists", async () => {
    fixture.acceptItem.mockClear();
    const preConflictPassed = makeReview({
      reviewId: "review-3" as VibeReviewId,
      round: 3,
      status: "passed",
      grades: [{ discipline: "Engineering", grade: "A", findings: "Passed before conflict." }],
      reviewedCommit: "3333333333333333333333333333333333333333",
      createdAt: "2026-12-10T10:03:00.000Z",
    });

    const conflictPanel = await renderPanel({
      item: makeItem({
        status: "working",
        reviewRound: 3,
        reviewInvalidatedThroughRound: 3,
      }),
      reviews: [preConflictPassed],
    });
    try {
      const reviewsSection = findReviewsSection(conflictPanel.container);
      expect(
        Array.from(reviewsSection.querySelectorAll("button")).some(
          (btn) => btn.textContent?.trim() === "Accept",
        ),
      ).toBe(false);

      const topAccept = Array.from(
        conflictPanel.container.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.includes("Accept as Staged"));
      expect(topAccept).toBeDefined();
      expect(conflictPanel.container.textContent).not.toContain("Accept Round 3");

      await act(async () => {
        topAccept!.click();
      });
      const confirmButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.trim() === "Accept");
      expect(confirmButton).toBeDefined();
      await act(async () => {
        confirmButton!.click();
      });
      // Must omit reviewId so the server accepts current work rather than rolling back to Round 3.
      expect(fixture.acceptItem).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID },
      });
    } finally {
      await conflictPanel.unmount();
    }

    // Deploy recovery fallback: reviews created before deployRecovery.failedAt are disallowed while newer ones are allowed.
    const postDeployReview = makeReview({
      reviewId: "review-4" as VibeReviewId,
      round: 4,
      status: "failed",
      grades: [{ discipline: "Engineering", grade: "B+", findings: "Post-deploy review." }],
      createdAt: "2026-12-10T10:15:00.000Z",
    });
    const deployPanel = await renderPanel({
      item: makeItem({
        status: "working",
        reviewRound: 4,
        deployRecovery: {
          releaseId: "release-v2" as never,
          targetBranch: "main",
          deployThreadId: null,
          failedAt: "2026-12-10T10:10:00.000Z",
          reason: "Smoke test failed.",
          manual: false,
        },
      }),
      reviews: [preConflictPassed, postDeployReview],
    });
    try {
      const reviewsSection = findReviewsSection(deployPanel.container);
      const cards = Array.from(reviewsSection.querySelectorAll<HTMLElement>(":scope > div > div"));
      expect(cards).toHaveLength(2);
      const cardHasAccept = (card: HTMLElement) =>
        Array.from(card.querySelectorAll("button")).some(
          (btn) => btn.textContent?.trim() === "Accept",
        );
      expect(cards[0]!.textContent).toContain("Round 4 · failed");
      expect(cardHasAccept(cards[0]!)).toBe(true);
      expect(cards[1]!.textContent).toContain("Round 3 · passed");
      expect(cardHasAccept(cards[1]!)).toBe(false);
      expect(deployPanel.container.textContent).toContain("Accept Round 4 (B+)");
    } finally {
      await deployPanel.unmount();
    }
  });

  it("hides top-level and per-review Accept buttons for merging and mergePriority items across statuses", async () => {
    fixture.acceptItem.mockClear();
    const gradedReview = makeReview({
      reviewId: "review-2" as VibeReviewId,
      round: 2,
      status: "failed",
      grades: [{ discipline: "Engineering", grade: "B+", findings: "Almost there." }],
      reviewedCommit: "2222222222222222222222222222222222222222",
    });

    const cases: ReadonlyArray<Partial<VibeItem>> = [
      { status: "merging", mergePriority: false },
      { status: "merging", mergePriority: true },
      { status: "working", mergePriority: true },
      { status: "reviewing", mergePriority: true },
      { status: "waiting-resource", mergePriority: true },
      { status: "waiting-merge", mergePriority: true },
      {
        status: "needs-you",
        mergePriority: true,
        attention: {
          kind: "review-cap",
          message: "Reached limit.",
          at: "2026-12-10T10:20:00.000Z",
        },
      },
      { status: "queued", mergePriority: true },
    ];

    for (const overrides of cases) {
      const panel = await renderPanel({
        item: makeItem({ reviewRound: 2, ...overrides }),
        reviews: [gradedReview],
      });
      try {
        const allButtons = Array.from(
          panel.container.querySelectorAll<HTMLButtonElement>("button"),
        );
        expect(
          allButtons.some(
            (btn) =>
              btn.textContent?.includes("Accept Round") ||
              btn.textContent?.includes("Accept as Staged") ||
              btn.textContent?.trim() === "Accept",
          ),
        ).toBe(false);
      } finally {
        await panel.unmount();
      }
    }
  });

  it("closes open top-level and per-review Accept confirmations if the item transitions into merging or mergePriority", async () => {
    fixture.acceptItem.mockClear();
    const gradedReview = makeReview({
      reviewId: "review-2" as VibeReviewId,
      round: 2,
      status: "failed",
      grades: [{ discipline: "Engineering", grade: "B+", findings: "Almost there." }],
      reviewedCommit: "2222222222222222222222222222222222222222",
    });

    for (const nextTransition of [
      { status: "merging" as const, mergePriority: false },
      { status: "working" as const, mergePriority: true },
    ]) {
      const eligibleItem = makeItem({
        status: "working",
        reviewRound: 2,
        mergePriority: false,
      });
      const panel = await renderPanel({
        item: eligibleItem,
        reviews: [gradedReview],
      });
      try {
        // 1. Open top-level Accept confirmation, then transition item -> dialog closes.
        const topAccept = Array.from(
          panel.container.querySelectorAll<HTMLButtonElement>("button"),
        ).find((btn) => btn.textContent?.includes("Accept Round 2"));
        expect(topAccept).toBeDefined();
        await act(async () => {
          topAccept!.click();
        });
        expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(
          "Accept Round 2",
        );

        await panel.rerender({
          item: { ...eligibleItem, ...nextTransition },
          reviews: [gradedReview],
        });
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();

        // 2. Restore eligibility, open per-review Accept confirmation, then transition -> dialog closes.
        await panel.rerender({
          item: eligibleItem,
          reviews: [gradedReview],
        });
        const reviewsSection = findReviewsSection(panel.container);
        const reviewAccept = Array.from(
          reviewsSection.querySelectorAll<HTMLButtonElement>("button"),
        ).find((btn) => btn.textContent?.trim() === "Accept");
        expect(reviewAccept).toBeDefined();
        await act(async () => {
          reviewAccept!.click();
        });
        expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(
          "Accept Round 2",
        );

        await panel.rerender({
          item: { ...eligibleItem, ...nextTransition },
          reviews: [gradedReview],
        });
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        expect(fixture.acceptItem).not.toHaveBeenCalled();
      } finally {
        await panel.unmount();
      }
    }
  });
});

describe("VibeItemDetailPanel action buttons, chat links, and git metadata", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.narrow = false;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  function expectUnifiedCompactButtonControl(element: HTMLElement) {
    expect(element.getAttribute("data-slot")).toBe("button");
    const tokens = element.className.split(/\s+/u);
    expect(tokens).toEqual(
      expect.arrayContaining([
        "h-7",
        "sm:h-6",
        "rounded-md",
        "text-xs",
        "sm:text-xs",
        "px-2.5",
        "gap-1.5",
      ]),
    );
    expect(element.className).not.toMatch(/\b(min-h-11|h-11|min-w-11|size-11)\b/u);
    expect(element.className).not.toContain("dark:bg-input/32");
    expect(element.className).not.toContain("rounded-lg");
    for (const svg of element.querySelectorAll("svg")) {
      expect(svg.getAttribute("aria-hidden")).toBe("true");
    }
  }

  it("unifies action buttons and chat links on shared Button primitives with clear hierarchy and separated git metadata", async () => {
    const review = makeReview({
      reviewId: "review-3" as VibeReviewId,
      round: 3,
      status: "failed",
      grades: [{ discipline: "Frontend", grade: "A-", findings: "Polish alignment." }],
    });
    const { container, unmount } = await renderPanel({
      item: makeItem({
        status: "reviewing",
        reviewRound: 4,
        workerThreadId: "thread-builder-1" as ThreadId,
        advisorThreadId: "thread-advisor-1" as ThreadId,
        branch: "vibe/allow-selecting-a-git-repository-path-673a1b",
      }),
      reviews: [review],
    });
    try {
      const actionsGroup = container.querySelector<HTMLElement>(
        '[role="group"][aria-label="Item actions"]',
      );
      const chatsGroup = container.querySelector<HTMLElement>(
        '[role="group"][aria-label="Agent chats"]',
      );
      const gitGroup = container.querySelector<HTMLElement>(
        '[role="group"][aria-label="Git metadata"]',
      );
      expect(actionsGroup).not.toBeNull();
      expect(chatsGroup).not.toBeNull();
      expect(gitGroup).not.toBeNull();

      const actionButtons = Array.from(actionsGroup!.querySelectorAll<HTMLElement>("button"));
      expect(actionButtons.map((el) => el.textContent?.trim())).toEqual([
        "Accept Round 3 (A-)",
        "Return to queue",
        "Steer",
      ]);
      const [acceptButton, returnButton, steerButton] = actionButtons as [
        HTMLButtonElement,
        HTMLButtonElement,
        HTMLButtonElement,
      ];
      expectUnifiedCompactButtonControl(acceptButton);
      expectUnifiedCompactButtonControl(returnButton);
      expectUnifiedCompactButtonControl(steerButton);

      // Positive primary action uses subtle semantic emerald styling; secondary action uses calm neutral surface.
      expect(acceptButton.className).toContain("bg-emerald-500/10");
      expect(acceptButton.className).toContain("dark:bg-emerald-400/12");
      expect(returnButton.className).toContain("bg-secondary");
      expect(returnButton.className).not.toContain("bg-emerald");

      const chatLinks = Array.from(chatsGroup!.querySelectorAll<HTMLAnchorElement>("a"));
      expect(chatLinks.map((el) => el.textContent?.trim())).toEqual([
        "Builder chat",
        "Advisor chat",
        "Review chat R3",
      ]);
      for (const link of chatLinks) {
        expectUnifiedCompactButtonControl(link);
        expect(link.getAttribute("type")).toBeNull();
        expect(link.className).toContain("bg-secondary");
        expect(link.className).not.toContain("bg-violet-500/10");
      }

      // Git branch metadata is kept separate from clickable controls and does not use button chrome.
      expect(gitGroup!.querySelector('[data-slot="button"]')).toBeNull();
      expect(gitGroup!.querySelector("button, a")).toBeNull();
      expect(gitGroup!.textContent).toContain("vibe/allow-selecting-a-git-repository-path-673a1b");
    } finally {
      await unmount();
    }
  });

  it("renders Start now with refined sky styling for queued items and omits empty chat and metadata groups", async () => {
    const { container, unmount } = await renderPanel({
      item: makeItem({
        status: "queued",
        workerThreadId: null,
        advisorThreadId: null,
        branch: null,
        mergedCommit: null,
        reviewRound: 0,
      }),
    });
    try {
      const actionsGroup = container.querySelector<HTMLElement>(
        '[role="group"][aria-label="Item actions"]',
      );
      expect(actionsGroup).not.toBeNull();
      expect(container.querySelector('[role="group"][aria-label="Agent chats"]')).toBeNull();
      expect(container.querySelector('[role="group"][aria-label="Git metadata"]')).toBeNull();

      const startButton = actionsGroup!.querySelector<HTMLButtonElement>("button");
      expect(startButton?.textContent?.trim()).toBe("Start now");
      expectUnifiedCompactButtonControl(startButton!);
      expect(startButton!.className).toContain("bg-sky-500/10");
      expect(startButton!.className).toContain("dark:bg-sky-400/12");
    } finally {
      await unmount();
    }
  });

  it("separates merged commit metadata on done items and unifies Open Deploy chat on the shared Button primitive", async () => {
    const { container, unmount } = await renderPanel({
      item: makeItem({
        status: "done",
        workerThreadId: "thread-builder-done" as ThreadId,
        branch: "vibe/compact-controls",
        mergedCommit: "abcdef1234567890",
        completedAt: "2026-12-11T12:00:00.000Z",
        deployRecovery: {
          releaseId: "release-v1.6.0" as never,
          targetBranch: "main",
          deployThreadId: "thread-deploy-1" as ThreadId,
          failedAt: "2026-12-11T12:05:00.000Z",
          reason: "Deploy verification failed.",
          manual: false,
        },
      }),
      onOpenDeployHistory: () => {},
    });
    try {
      expect(container.querySelector('[role="group"][aria-label="Item actions"]')).toBeNull();
      const chatsGroup = container.querySelector<HTMLElement>(
        '[role="group"][aria-label="Agent chats"]',
      );
      const gitGroup = container.querySelector<HTMLElement>(
        '[role="group"][aria-label="Git metadata"]',
      );
      expect(chatsGroup?.textContent).toContain("Builder chat");
      expect(gitGroup?.textContent).toContain("vibe/compact-controls");
      expect(gitGroup?.textContent).toContain("Merged abcdef1");
      expect(gitGroup?.querySelector('[data-slot="button"]')).toBeNull();

      const recoverySection = container.querySelector<HTMLElement>(
        'section[aria-label="Deploy recovery"]',
      );
      const historyButton = recoverySection?.querySelector<HTMLButtonElement>("button");
      const deployChatLink = recoverySection?.querySelector<HTMLAnchorElement>("a");
      expect(historyButton?.textContent?.trim()).toBe("Open Merge History");
      expect(deployChatLink?.textContent?.trim()).toBe("Open Deploy chat");
      expectUnifiedCompactButtonControl(historyButton!);
      expectUnifiedCompactButtonControl(deployChatLink!);
      // Same order as every "Open <role> chat" button: role icon, label, muted external glyph.
      const [roleIcon, label, externalIcon] = [...deployChatLink!.children];
      expect([...deployChatLink!.children].map((child) => child.tagName.toLowerCase())).toEqual([
        "svg",
        "span",
        "svg",
      ]);
      expect(roleIcon!.classList.contains("lucide-cloud-upload")).toBe(true);
      expect(roleIcon!.getAttribute("aria-hidden")).toBe("true");
      expect(label!.textContent).toBe("Open Deploy chat");
      expect(externalIcon!.classList.contains("lucide-external-link")).toBe(true);
      expect(externalIcon!.classList.contains("opacity-70")).toBe(true);
      expect(externalIcon!.getAttribute("aria-hidden")).toBe("true");
    } finally {
      await unmount();
    }
  });

  it("marks a merge or deploy blocker beside the status, and no other ticket", async () => {
    const mergeResolution = {
      source: "release-kickback",
      targetBranch: "main",
      conflictFiles: [],
      reviewedCommit: null,
      detail: null,
      since: "2026-12-11T12:05:00.000Z",
    } satisfies VibeItem["mergeResolution"];
    const deployRecovery = {
      releaseId: "release-v1.6.0" as never,
      targetBranch: "main",
      deployThreadId: null,
      failedAt: "2026-12-11T12:05:00.000Z",
      manual: false,
    } satisfies VibeItem["deployRecovery"];
    const holdVetoedAt = "2026-12-11T12:30:00.000Z";
    const merge = makeItem({ status: "needs-you", mergePriority: true, mergeResolution });
    const { container, rerender, unmount } = await renderPanel({ item: merge });
    const tag = () => container.querySelector<HTMLElement>('[data-testid^="vibe-item-blocker-"]');
    try {
      expect(tag()?.title).toBe("Merge blocker: other work on this board waits for this ticket");
      expect(tag()?.previousElementSibling?.getAttribute("data-vibe-status")).toBe("needs-you");
      await rerender({ item: makeItem({ status: "queued", mergePriority: true, deployRecovery }) });
      expect(tag()?.title).toBe("Deploy blocker: other work on this board waits for this ticket");
      for (const other of [
        makeItem({ status: "queued", deployRecovery: { ...deployRecovery, holdVetoedAt } }),
        makeItem({ status: "queued", mergeResolution: { ...mergeResolution, holdVetoedAt } }),
        makeItem({ status: "queued", priority: "blocker" }),
        { ...merge, status: "done" as const },
      ]) {
        await rerender({ item: other });
        expect(container.querySelector(`[data-vibe-status="${other.status}"]`)).not.toBeNull();
        expect(tag()).toBeNull();
      }
    } finally {
      await unmount();
    }
  });

  it("offers the hold decisions in Deploy recovery and parks a vetoed hold", async () => {
    const recovery = {
      releaseId: "release-v1.6.0" as never,
      targetBranch: "main",
      deployThreadId: null,
      failedAt: "2026-12-11T12:05:00.000Z",
      manual: false,
    };
    const held = await renderPanel({
      item: makeItem({ status: "queued", mergePriority: true, deployRecovery: recovery }),
      onOpenDeployHistory: () => {},
    });
    try {
      const section = held.container.querySelector<HTMLElement>(
        'section[aria-label="Deploy recovery"]',
      );
      const group = section?.querySelector('[role="group"][aria-label="Board hold decisions"]');
      expect(
        Array.from(group?.querySelectorAll("button") ?? []).map((b) => b.textContent?.trim()),
      ).toEqual(["Escalate", "Veto hold", "Cancel blocker"]);
    } finally {
      await held.unmount();
    }

    const vetoed = await renderPanel({
      item: makeItem({
        status: "queued",
        mergePriority: false,
        deployRecovery: { ...recovery, holdVetoedAt: "2026-12-11T12:30:00.000Z" },
      }),
      onOpenDeployHistory: () => {},
    });
    try {
      const section = vetoed.container.querySelector<HTMLElement>(
        'section[aria-label="Deploy recovery"]',
      );
      expect(section?.textContent).toContain("Hold vetoed by owner");
      expect(
        Array.from(section?.querySelectorAll("button") ?? []).map((b) => b.textContent?.trim()),
      ).toContain("Reinstate hold");
      // A parked item is resumed through Escalate or Reinstate, never Start now.
      expect(
        Array.from(vetoed.container.querySelectorAll("button")).some(
          (b) => b.textContent?.trim() === "Start now",
        ),
      ).toBe(false);
    } finally {
      await vetoed.unmount();
    }
  });

  it("hides Accept on irrelevant or blocked error states and disables both top-level and review-card Accept under board holds", async () => {
    const gradedReview = makeReview({
      reviewId: "review-b-plus" as VibeReviewId,
      round: 1,
      status: "failed",
      grades: [{ discipline: "Engineering", grade: "B+", findings: "Nearly there." }],
      reviewedCommit: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
    });

    const hiddenCases: ReadonlyArray<Partial<VibeItem>> = [
      { status: "queued" },
      { status: "ready-to-release" },
      { status: "merging" },
      { status: "done" },
      {
        status: "needs-you",
        attention: {
          kind: "merge-blocked",
          message: "Merge conflict on target branch.",
          at: "2026-12-10T10:30:00.000Z",
        },
      },
      {
        status: "needs-you",
        worktreePath: null,
        attention: {
          kind: "setup-failed",
          message: "Could not create worktree.",
          at: "2026-12-10T10:30:00.000Z",
        },
      },
      {
        status: "needs-you",
        worktreePath: null,
        attention: {
          kind: "low-disk",
          message: "Low disk space.",
          at: "2026-12-10T10:30:00.000Z",
        },
      },
      {
        status: "needs-you",
        deployRecovery: {
          releaseId: "release-cap" as never,
          targetBranch: null,
          deployThreadId: null,
          failedAt: "2026-12-10T10:30:00.000Z",
          reason: "At item limit.",
          manual: false,
          capacityHold: true,
        },
        attention: {
          kind: "turn-failed",
          message: "Held due to board capacity.",
          at: "2026-12-10T10:30:00.000Z",
        },
      },
    ];

    for (const overrides of hiddenCases) {
      const panel = await renderPanel({
        item: makeItem(overrides),
        reviews: [gradedReview],
      });
      try {
        const acceptButtons = Array.from(
          panel.container.querySelectorAll<HTMLButtonElement>("button"),
        ).filter((btn) => btn.textContent?.includes("Accept"));
        expect(acceptButtons, JSON.stringify(overrides)).toHaveLength(0);
      } finally {
        await panel.unmount();
      }
    }

    // Under a board-level activation hold, both top-level and review-card Accept stay disabled with the hold reason shown.
    const heldPanel = await renderPanel({
      item: makeItem({
        status: "needs-you",
        attention: {
          kind: "review-cap",
          message: "Reached max review rounds.",
          at: "2026-12-10T10:30:00.000Z",
        },
      }),
      reviews: [gradedReview],
      activationHold: "Other board work is paused until the blocker is resolved.",
    });
    try {
      const topAccept = Array.from(
        heldPanel.container.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.includes("Accept Round 1"));
      const reviewAccept = Array.from(
        findReviewsSection(heldPanel.container).querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.trim() === "Accept");
      expect(topAccept?.disabled).toBe(true);
      expect(reviewAccept?.disabled).toBe(true);
      expect(heldPanel.container.textContent).toContain(
        "Other board work is paused until the blocker is resolved.",
      );
    } finally {
      await heldPanel.unmount();
    }

    // When only another priority blocker holds activation (acceptHold=null, no pending interrupts),
    // both top-level Accept and review-card Accept stay enabled while the activation hold message remains shown.
    const blockerOnlyPanel = await renderPanel({
      item: makeItem({
        status: "needs-you",
        attention: {
          kind: "review-cap",
          message: "Reached max review rounds.",
          at: "2026-12-10T10:30:00.000Z",
        },
      }),
      reviews: [gradedReview],
      activationHold: "Other board work is paused until the blocker is resolved.",
      acceptHold: null,
    });
    try {
      const topAccept = Array.from(
        blockerOnlyPanel.container.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.includes("Accept Round 1"));
      const reviewCardAccept = Array.from(
        findReviewsSection(blockerOnlyPanel.container).querySelectorAll<HTMLButtonElement>(
          "button",
        ),
      ).find((btn) => btn.textContent?.trim() === "Accept");
      expect(topAccept?.disabled).toBe(false);
      expect(reviewCardAccept?.disabled).toBe(false);
      expect(blockerOnlyPanel.container.textContent).toContain(
        "Other board work is paused until the blocker is resolved.",
      );
    } finally {
      await blockerOnlyPanel.unmount();
    }
  });

  it("explains snapshot reset, Auto-merge vs Manual release destination, and active merge/deploy safety in Accept confirmation", async () => {
    const gradedReview = makeReview({
      reviewId: "review-2" as VibeReviewId,
      round: 2,
      status: "failed",
      grades: [{ discipline: "UX", grade: "B+", findings: "Minor copy polish." }],
      reviewedCommit: "1234567890abcdef1234567890abcdef12345678",
    });

    const autoPanel = await renderPanel({
      item: makeItem({
        status: "needs-you",
        workspaceKind: "worktree",
        branch: "vibe/demo-feature",
        baseBranch: "main",
        attention: {
          kind: "review-cap",
          message: "Reached max review rounds.",
          at: "2026-12-10T10:30:00.000Z",
        },
      }),
      reviews: [gradedReview],
      releaseApproval: "auto",
      targetBranch: "main",
      activeMergeCount: 1,
      activeDeployCount: 1,
    });
    try {
      const topAccept = Array.from(
        autoPanel.container.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.includes("Accept Round 2"));
      expect(topAccept).toBeDefined();
      await act(async () => {
        topAccept!.click();
      });
      const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((el) =>
        el.textContent?.includes("Accept Round 2"),
      );
      expect(dialog).toBeDefined();
      const autoAcceptPanel = dialog!.querySelector<HTMLElement>('[data-slot="dialog-panel"]');
      expect(autoAcceptPanel).not.toBeNull();
      expect(dialog!.textContent).toContain("12345678");
      expect(autoAcceptPanel!.textContent).toContain(
        "Safely queues behind the active merge to auto-merge into main.",
      );
      expect(autoAcceptPanel!.textContent).toContain(
        "Safe for the board: the active merge, the active deployment, and other queued items will not be interrupted.",
      );
      expect(dialog!.textContent).not.toContain("You are going to lose all in-progress work");
    } finally {
      await autoPanel.unmount();
    }

    const manualPanel = await renderPanel({
      item: makeItem({
        status: "working",
        workspaceKind: "worktree",
        branch: "vibe/demo-feature",
        baseBranch: "release/v2",
      }),
      reviews: [],
      releaseApproval: "manual",
      targetBranch: "release/v2",
      activeMergeCount: 0,
      activeDeployCount: 2,
    });
    try {
      const topAccept = Array.from(
        manualPanel.container.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.includes("Accept as Staged"));
      expect(topAccept).toBeDefined();
      await act(async () => {
        topAccept!.click();
      });
      const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((el) =>
        el.textContent?.includes("Accept current work as Staged?"),
      );
      expect(dialog).toBeDefined();
      const manualAcceptPanel = dialog!.querySelector<HTMLElement>('[data-slot="dialog-panel"]');
      expect(manualAcceptPanel).not.toBeNull();
      expect(dialog!.textContent).toContain("Stops this item's active Builder turn");
      expect(manualAcceptPanel!.textContent).toContain(
        "Stages on vibe/demo-feature in the Staged lane (Ready to merge) until you merge into release/v2 from Merge.",
      );
      expect(manualAcceptPanel!.textContent).toContain(
        "Safe for the board: 2 active deployments and other queued items will not be interrupted.",
      );
    } finally {
      await manualPanel.unmount();
    }
  });

  it("passes pauseAutoDequeue=true when returning an active item to queue with Auto enabled", async () => {
    fixture.moveItem.mockClear();
    const { container, unmount } = await renderPanel({
      item: makeItem({ status: "working" }),
      autoDequeue: true,
    });
    try {
      const returnButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "Return to queue",
      );
      expect(returnButton).toBeDefined();
      await act(async () => returnButton!.click());
      expect(fixture.moveItem).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, beforeItemId: null, pauseAutoDequeue: true },
      });
    } finally {
      await unmount();
    }
  });

  it("shows Waiting to merge and the priority blocker hold when a merging item is held", async () => {
    const holdText = 'Waiting for priority blocker "Fix frame times" to finish first.';
    const { container, unmount } = await renderPanel({
      item: makeItem({ status: "merging" }),
      activationHold: holdText,
    });
    try {
      expect(container.textContent).toContain("Waiting to merge");
      expect(container.textContent).toContain(holdText);
      expect(container.textContent).not.toContain("Shipping");
    } finally {
      await unmount();
    }
  });

  it("offers a swap menu on Start now when all concurrency slots are full", async () => {
    fixture.startItem.mockClear();
    const activeId = "active-item-1" as VibeItemId;
    const { container, unmount } = await renderPanel({
      item: makeItem({ status: "queued" }),
      slotsFull: true,
      capacityLabel: "1/1",
      swappableActiveItems: [{ itemId: activeId, title: "Active feature", status: "working" }],
    });
    try {
      const startTrigger = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.includes("Start now"),
      );
      expect(startTrigger).toBeDefined();
      await act(async () => startTrigger!.click());

      const swapOption = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((el) => el.textContent?.includes("Active feature"));
      expect(swapOption).toBeDefined();
      await act(async () => swapOption!.click());

      expect(fixture.startItem).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, replaceItemId: activeId },
      });
    } finally {
      await unmount();
    }
  });

  it("offers to add a slot below the items to swap, and shows why the server refused", async () => {
    fixture.startItem.mockClear();
    fixture.startItem.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("Resume the board before starting queued items.")),
    });
    const { container, unmount } = await renderPanel({
      item: makeItem({ status: "queued" }),
      slotsFull: true,
      capacityLabel: "1/1",
      swappableActiveItems: [
        { itemId: "active-item-1" as VibeItemId, title: "Active feature", status: "working" },
      ],
      addSlotOffer: vibeAddSlotOffer({
        usesWorktrees: true,
        maxConcurrentAgents: 1,
        activeAgents: 1,
      }),
    });
    try {
      const trigger = [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) =>
        entry.textContent?.includes("Start now"),
      );
      await act(async () => trigger!.click());
      const entry = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].at(-1)!;
      expect(entry.textContent).toBe("Add a slot and start (1 → 2)");
      await act(async () => entry.click());
      expect(fixture.startItem.mock.calls).toEqual([
        [{ environmentId: ENV_ID, input: { itemId: ITEM_ID, addSlotFrom: 1 } }],
      ]);
      expect(container.textContent).toContain("Resume the board before starting queued items.");
    } finally {
      await unmount();
    }
  });

  it("explains why one more slot would not be enough", () => {
    const board = { usesWorktrees: true, maxConcurrentAgents: 2 };
    expect(vibeAddSlotOffer({ ...board, activeAgents: 1 })).toBeNull();
    expect(vibeAddSlotOffer({ ...board, activeAgents: 3 })).toEqual({
      from: 2,
      label: "Add a slot and start",
      blockedReason: "3 agents are running, so one more slot is not enough.",
    });
  });

  it("surfaces all workflow chats (Builder, Advisor, Review, Release, Deploy) at the top and collapses suggested tags on mobile", async () => {
    const review = makeReview({
      reviewId: "review-2" as VibeReviewId,
      round: 2,
      reviewerThreadId: "vibe-review:round-2" as ThreadId,
      status: "passed",
    });
    const { container, unmount } = await renderPanel({
      item: makeItem({
        status: "done",
        workerThreadId: "vibe-item:builder-1" as ThreadId,
        advisorThreadId: "vibe-advisor:advisor-1" as ThreadId,
        releaseThreadId: "vibe-release:release-1" as ThreadId,
        reviewRound: 2,
      }),
      reviews: [review],
      recentReleases: [
        {
          releaseId: "release-1" as never,
          projectId: PROJECT_ID,
          baseBranch: "main",
          releaseVersion: "v1.2.0",
          status: "shipped",
          autoApproved: true,
          itemIds: [ITEM_ID],
          itemTitles: ["Test item"],
          landedCommits: ["abcdef12"],
          createdAt: "2026-12-10T10:00:00.000Z",
          shippedAt: "2026-12-10T10:05:00.000Z",
          deployStatus: "succeeded",
          deployThreadId: "vibe-deploy:deploy-1" as ThreadId,
          deploySummary: "Deployed cleanly.",
          deployError: null,
          deployStartedAt: "2026-12-10T10:06:00.000Z",
          deployCompletedAt: "2026-12-10T10:08:00.000Z",
          deployFailureAcknowledgedAt: null,
        },
      ],
      mobileLayoutOverride: true,
    });
    try {
      const dialog =
        document.body.querySelector<HTMLElement>('[data-vibe-detail-panel=""]') ?? container;
      const chatsGroup = dialog.querySelector<HTMLElement>(
        '[role="group"][aria-label="Agent chats"]',
      );
      expect(chatsGroup).not.toBeNull();
      const chatLinks = Array.from(chatsGroup!.querySelectorAll<HTMLAnchorElement>("a"));
      expect(chatLinks.map((link) => link.textContent?.trim())).toEqual([
        "Builder chat",
        "Advisor chat",
        "Review chat R2",
        "Merge chat",
        "Deploy chat",
      ]);

      // Suggested tags are collapsed behind progressive disclosure on mobile.
      expect(dialog.querySelector('[role="group"][aria-label="Curated tags"]')).toBeNull();
      const browseTagsBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.includes("Browse suggested tags"),
      );
      expect(browseTagsBtn).toBeDefined();
      await act(async () => browseTagsBtn!.click());
      expect(dialog.querySelector('[role="group"][aria-label="Curated tags"]')).not.toBeNull();
    } finally {
      await unmount();
    }
  });

  it("steers an active item inline from the detail header and hides Steer on completed items", async () => {
    fixture.steerItem.mockReset();
    fixture.steerItem.mockResolvedValue({
      _tag: "Success",
      value: { delivery: "thread", threadId: "vibe-item:item-1" },
    });

    const activePanel = await renderPanel({
      item: makeItem({
        status: "working",
        workerThreadId: "vibe-item:item-1" as ThreadId,
      }),
    });
    try {
      const steerTrigger = Array.from(
        activePanel.container.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.trim() === "Steer");
      expect(steerTrigger).toBeDefined();
      expect(steerTrigger!.querySelectorAll('svg[data-vibe-action-icon="steer"]')).toHaveLength(1);

      await act(async () => steerTrigger!.click());
      const textarea = activePanel.container.querySelector<HTMLTextAreaElement>("textarea")!;
      expect(textarea).not.toBeNull();

      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
          textarea,
          "Verify dark mode contrast as well.",
        );
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });

      const sendBtn =
        activePanel.container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      await act(async () => sendBtn.click());

      expect(fixture.steerItem).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, message: "Verify dark mode contrast as well." },
      });
      const statusTexts = Array.from(
        activePanel.container.querySelectorAll<HTMLElement>('[role="status"]'),
      ).map((el) => el.textContent);
      expect(statusTexts.some((text) => text?.includes("Steering sent to builder"))).toBe(true);
    } finally {
      await activePanel.unmount();
    }

    const donePanel = await renderPanel({
      item: makeItem({ status: "done" }),
    });
    try {
      const doneSteerTrigger = Array.from(
        donePanel.container.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.trim() === "Steer");
      expect(doneSteerTrigger).toBeUndefined();
    } finally {
      await donePanel.unmount();
    }
  });

  it("omits Review chat links when reviewerThreadExists is false and shows Starting review for pending rounds", async () => {
    const panel = await renderPanel({
      item: makeItem({
        status: "reviewing",
        reviewRound: 1,
        workerThreadId: "vibe-item:item-1" as ThreadId,
      }),
      reviews: [
        makeReview({
          round: 1,
          status: "running",
          reviewerThreadId: "vibe-review:pending-1" as ThreadId,
          reviewerThreadExists: false,
          grades: [],
          summary: null,
          completedAt: null,
        }),
      ],
    });
    try {
      const links = Array.from(panel.container.querySelectorAll<HTMLAnchorElement>("a"));
      expect(links.some((link) => link.textContent?.includes("Review chat"))).toBe(false);
      expect(panel.container.textContent).toContain("Starting review…");
      expect(links.some((link) => link.textContent?.includes("Builder chat"))).toBe(true);
    } finally {
      await panel.unmount();
    }

    const abandonedPanel = await renderPanel({
      item: makeItem({
        status: "working",
        reviewRound: 1,
        workerThreadId: "vibe-item:item-1" as ThreadId,
      }),
      reviews: [
        makeReview({
          round: 1,
          status: "invalid",
          reviewerThreadId: "vibe-review:abandoned-1" as ThreadId,
          reviewerThreadExists: false,
          grades: [],
          summary: "Interrupted when the owner steered the builder.",
        }),
      ],
    });
    try {
      const links = Array.from(abandonedPanel.container.querySelectorAll<HTMLAnchorElement>("a"));
      expect(links.some((link) => link.textContent?.includes("Review chat"))).toBe(false);
      expect(abandonedPanel.container.textContent).not.toContain("Starting review…");
    } finally {
      await abandonedPanel.unmount();
    }
  });

  it("explains that a cancelled review comes next and what sends it to the Builder", async () => {
    for (const reviewNext of [true, undefined]) {
      const panel = await renderPanel({
        item: makeItem({ status: "queued", ...(reviewNext ? { reviewNext } : {}) }),
      });
      try {
        const text = panel.container.querySelector(
          '[data-testid="vibe-detail-review-next"]',
        )?.textContent;
        if (reviewNext) expect(text).toContain("the Builder gets it first");
        else expect(text).toBeUndefined();
      } finally {
        await panel.unmount();
      }
    }
  });

  it("displays waiting-merge details with target title, reason, and the owner's Resume without it", async () => {
    fixture.clearMergeWait.mockClear();
    const panel = await renderPanel({
      item: makeItem({
        status: "waiting-merge",
        mergeWait: {
          targetItemId: "item-dep-1" as VibeItemId,
          targetItemTitle: "Add shared schema",
          reason: "Needs the updated RPC contract first",
          state: "waiting",
          resolution: null,
          requestedAt: "2026-12-10T10:00:00.000Z",
          readyAt: null,
        },
      }),
    });
    try {
      const section = panel.container.querySelector<HTMLElement>(
        '[data-testid="vibe-detail-merge-wait"]',
      );
      expect(section).not.toBeNull();
      expect(section?.textContent).toContain("Add shared schema");
      expect(section?.textContent).toContain("Needs the updated RPC contract first");

      const clearBtn = panel.container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-detail-clear-merge-wait"]',
      );
      expect(clearBtn).not.toBeNull();
      await act(async () => clearBtn!.click());

      expect(fixture.clearMergeWait).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID },
      });
    } finally {
      await panel.unmount();
    }
  });

  describe("a wait for something no person has to do", () => {
    const chatWait: VibeItemWait = {
      target: { kind: "chat", threadId: "scans" as ThreadId, title: "Test results" },
      sentence: "ten scans are still running",
      setBy: { kind: "builder" },
      setAt: "2026-12-10T10:00:00.000Z",
      latestAt: "2026-12-11T10:00:00.000Z",
      criteria: [
        { id: "C7", text: "All ten scans pass." },
        { id: "C9", text: "The scan report is attached." },
      ],
      state: "waiting",
    };
    const open = (overrides: Partial<VibeItem>, canContinueAnyway = true) =>
      renderPanel({ item: makeItem(overrides), canContinueAnyway });
    const find = (testId: string) =>
      document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
    const section = () => find("vibe-detail-merge-wait")!;
    const dialog = () => find("vibe-continue-anyway-dialog");
    const button = (scope: ParentNode, label: string) =>
      [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
        (entry) => entry.textContent === label,
      )!;

    beforeEach(() => {
      fixture.clearMergeWait.mockClear();
      fixture.continueAnyway.mockClear();
    });

    it("says what it waits for, why, since when, who set it and what ends it", async () => {
      const panel = await open({ status: "waiting-merge", wait: chatWait });
      try {
        const text = section().textContent!;
        expect(text).toContain("Waiting for Test results chat");
        expect(text).toContain("ten scans are still running");
        expect(text).toMatch(/Since .*Dec.* · set by the Builder/u);
        expect(text).toContain("All ten scans pass.");
        expect(text).toContain("Once that chat writes to this item, this item goes on by itself.");
        expect(text).toMatch(/If nothing comes by .*, it goes to Needs you\./u);
        expect(panel.container.textContent).not.toContain("Waiting on merge");

        await act(async () => button(section(), "End the wait").click());
        expect(fixture.clearMergeWait).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: { itemId: ITEM_ID },
        });
        expect(fixture.continueAnyway).not.toHaveBeenCalled();
      } finally {
        await panel.unmount();
      }
    });

    it("names every check it skips before it continues anyway", async () => {
      const panel = await open({ status: "waiting-merge", wait: chatWait });
      try {
        await act(async () => button(section(), "Continue anyway…").click());
        const text = dialog()!.textContent!;
        expect(text).toContain("waits for Test results chat: ten scans are still running");
        expect(text).toContain("These 2 checks will be skipped:");
        expect(text).toContain("All ten scans pass.");
        expect(text).toContain("The scan report is attached.");
        expect(text).toContain("the Reviewer is told");
        expect(fixture.continueAnyway).not.toHaveBeenCalled();

        await act(async () => button(dialog()!, "Continue anyway").click());
        expect(fixture.continueAnyway).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: { itemId: ITEM_ID, expectedSetAt: chatWait.setAt, criteria: ["C7", "C9"] },
        });
        await vi.waitFor(() => expect(dialog()).toBeNull());
      } finally {
        await panel.unmount();
      }
    });

    it("shows a wait that changed meanwhile before anyone can continue", async () => {
      const panel = await open({ status: "waiting-merge", wait: chatWait });
      const latest: VibeItemWait = {
        ...chatWait,
        setAt: "2026-12-10T12:00:00.000Z",
        criteria: [{ id: "C8", text: "The totals match." }],
      };
      try {
        await act(async () => button(section(), "Continue anyway…").click());
        await panel.rerender({ item: makeItem({ status: "waiting-merge", wait: latest }) });
        expect(dialog()!.textContent).toContain("This wait was changed while you were reading.");
        await act(async () => button(dialog()!, "Show new wait").click());
        expect(fixture.continueAnyway).not.toHaveBeenCalled();
        expect(dialog()!.textContent).toContain("This check will be skipped:");
        expect(dialog()!.textContent).toContain("The totals match.");

        await panel.rerender({ item: makeItem({ status: "working" }) });
        expect(dialog()!.textContent).toContain("its wait has ended");
        expect(button(dialog()!, "Continue anyway")).toBeUndefined();
      } finally {
        await panel.unmount();
      }
    });

    it("keeps the dialog open and says why when the server refuses", async () => {
      fixture.continueAnyway.mockResolvedValueOnce(
        AsyncResult.failure(
          Cause.fail(new VibeInvalidRequestError({ detail: "End the wait instead." })),
        ),
      );
      const panel = await open({ status: "waiting-merge", wait: { ...chatWait, criteria: [] } });
      try {
        await act(async () => button(section(), "Continue anyway…").click());
        expect(dialog()!.textContent).toContain("This wait names no checks, so none is skipped.");
        await act(async () => button(dialog()!, "Continue anyway").click());
        await vi.waitFor(() =>
          expect(dialog()!.querySelector('[role="alert"]')?.textContent).toContain(
            "End the wait instead.",
          ),
        );
      } finally {
        await panel.unmount();
      }
    });

    it("offers no skipping where the board's computer cannot do it", async () => {
      const panel = await open({ status: "waiting-merge", wait: chatWait }, false);
      try {
        expect(button(section(), "Continue anyway…")).toBeUndefined();
        expect(button(section(), "End the wait")).toBeDefined();
      } finally {
        await panel.unmount();
      }
    });

    it("shows the wait of a queued item in place of Start now", async () => {
      const panel = await open({
        status: "queued",
        workerThreadId: null,
        wait: {
          target: { kind: "time", at: "2099-12-28T14:00:00.000Z" },
          sentence: "the nightly export is done by then",
          setBy: { kind: "chat", threadId: "steer" as ThreadId, title: "Release planning" },
          setAt: chatWait.setAt,
          criteria: [],
          state: "waiting",
        },
      });
      try {
        const text = section().textContent!;
        expect(text).toMatch(/Waiting until .*2099/u);
        expect(text).toContain('set by the chat "Release planning"');
        expect(text).toContain("It keeps its place in the queue");
        expect(panel.container.textContent).not.toContain("Start now");
        await panel.rerender({ item: makeItem({ status: "queued", workerThreadId: null }) });
        expect(section()).toBeNull();
        expect(panel.container.textContent).toContain("Start now");
      } finally {
        await panel.unmount();
      }
    });
  });

  it("shows who holds a merge and what follows, and offers no change where it cannot be made", async () => {
    const held = (mergeWhenMet: boolean) =>
      makeItem({
        status: "ready-to-release",
        workspaceKind: "worktree",
        mergeAfter: {
          condition: { kind: "release" },
          reason: "Wait for the launch",
          mergeWhenMet,
          setBy: { kind: "owner" },
          setAt: "2026-12-10T10:00:00.000Z",
        },
      });
    for (const [mergeWhenMet, releaseApproval, outcome] of [
      [false, "manual", "Once the hold ends, it waits in Staged for your approval."],
      [true, "manual", "Once the hold ends, it merges by itself."],
      [false, "auto", "Once the hold ends, it merges by itself."],
    ] as const) {
      const panel = await renderPanel({ item: held(mergeWhenMet), releaseApproval });
      try {
        const section = panel.container.querySelector<HTMLElement>(
          '[data-testid="vibe-detail-merge-hold"]',
        )!;
        expect(section.textContent).toContain("Merge held until released");
        expect(section.textContent).toContain("Wait for the launch");
        expect(section.textContent).toContain("Set by you.");
        expect(section.textContent).toContain(outcome);
        expect(section.querySelector("button")).toBeNull();
        expect(panel.container.textContent).not.toContain("Ready to merge");
      } finally {
        await panel.unmount();
      }
    }
  });

  it("shows which ticket contains this one, what follows, and how to undo it", async () => {
    const contained = (
      item: Partial<VibeItem>,
      condition: Partial<Extract<VibeMergeAfter["condition"], { kind: "contained" }>> = {},
      brokenAt?: string,
    ) =>
      makeItem({
        workspaceKind: "worktree",
        worktreePath: "/tmp/rename-the-field",
        mergeAfter: {
          condition: {
            kind: "contained",
            target: {
              itemId: "item-dep-1" as VibeItemId,
              title: "Add shared schema",
              state: condition.landed ? "landed" : "waiting",
            },
            ...condition,
          },
          mergeWhenMet: false,
          setBy: { kind: "owner" },
          setAt: "2026-12-10T10:00:00.000Z",
          ...(brokenAt ? { brokenAt } : {}),
        },
        ...item,
      });
    const landed = { commit: "a".repeat(40), branch: "main" };
    const at = "2026-12-10T11:00:00.000Z";
    const stopped = (resumeStatus: "queued" | "merging") => ({
      status: "needs-you" as const,
      attention: { kind: "merge-blocked" as const, message: "Part is missing.", at, resumeStatus },
    });
    const everyButton = new Set([
      "Start now",
      "Merge after…",
      "Contained in…",
      "Reset",
      "Retry now",
      "Retry merge",
      "Change",
      "Undo",
    ]);
    for (const [item, text, buttons] of [
      [
        contained({ status: "queued" }),
        "Contained in Add shared schemaSet by you. When that ticket lands with all of this one's commits, this one closes by itself.",
        ["Change", "Undo"],
      ],
      [
        contained({ status: "ready-to-release" }, { landed, checkFailed: { at, attempts: 1 } }),
        "Nothing is closed until Git can confirm that all its commits came along.",
        ["Change", "Undo"],
      ],
      [
        contained(stopped("queued"), { landed }, at),
        "Retry now puts it back in the queue.",
        ["Retry now", "Change"],
      ],
      [
        contained(stopped("merging"), { landed }, at),
        "Retry merge merges it as usual.",
        ["Merge after…", "Retry merge", "Change"],
      ],
    ] as const) {
      const panel = await renderPanel({
        item,
        ...(vibeItemCanHoldMerge(item) ? { onEditMergeAfter: () => {} } : {}),
        onEditContainedIn: () => {},
      });
      try {
        const section = panel.container.querySelector('[data-testid="vibe-detail-contained-in"]')!;
        expect(section.textContent).toContain(text);
        expect(panel.container.querySelector('[data-testid="vibe-detail-merge-hold"]')).toBeNull();
        expect(
          [...panel.container.querySelectorAll("button")]
            .map((button) => button.textContent ?? "")
            .filter((label) => everyButton.has(label))
            .toSorted(),
        ).toEqual(buttons.toSorted());
      } finally {
        await panel.unmount();
      }
    }

    fixture.setContainedIn.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("This ticket no longer waits.")),
    });
    const panel = await renderPanel({
      item: contained({ status: "queued" }),
      onEditContainedIn: () => {},
    });
    try {
      const undo = () =>
        act(async () =>
          [...panel.container.querySelectorAll("button")]
            .find((button) => button.textContent === "Undo")!
            .click(),
        );
      await undo();
      expect(fixture.setContainedIn).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, containedInItemId: null },
      });
      expect(panel.container.textContent).toContain("This ticket no longer waits.");
      await undo();
      expect(panel.container.textContent).not.toContain("This ticket no longer waits.");
    } finally {
      await panel.unmount();
    }
  });

  it("shows a merge group, who is ready, and ships or undoes it as a whole", async () => {
    const mate = "item-mate" as VibeItemId;
    const grouped = (ready: boolean) =>
      makeItem({
        status: "ready-to-release",
        workspaceKind: "worktree",
        mergeGroup: {
          groupId: "group-1" as VibeMergeGroupId,
          members: [
            { itemId: ITEM_ID, title: "Show the new field", ready: true },
            { itemId: mate, title: "Add shared schema", ready },
          ],
          reason: "One release",
          setBy: { kind: "owner" },
          setAt: "2026-12-10T10:00:00.000Z",
        },
      });
    const panel = await renderPanel({
      item: grouped(false),
      releaseApproval: "manual",
      onEditMergeGroup: () => {},
    });
    const button = (label: string) =>
      [...panel.container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === label,
      );
    try {
      const section = panel.container.querySelector<HTMLElement>(
        '[data-testid="vibe-detail-merge-group"]',
      )!;
      expect(section.textContent).toContain("Add shared schemaNot ready yet");
      expect(section.textContent).not.toContain("Show the new field");
      expect(section.textContent).toContain("Set by you.");
      expect(section.textContent).toContain("you merge them together");
      expect(panel.container.textContent).toContain("Waits for its group");
      expect(panel.container.textContent).not.toContain("Ready to merge");
      expect(button("Merge together")).toBeUndefined();
      // The owner can point at this one when the combined check failed.
      fixture.rejectReleaseItem.mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(new Error("These tickets are landing together right now.")),
      });
      await act(async () => button("Send back")!.click());
      expect(fixture.rejectReleaseItem).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID },
      });
      expect(panel.container.textContent).toContain("landing together right now");

      await panel.rerender({ item: grouped(true) });
      expect(section.textContent).toContain("Add shared schemaReady");
      fixture.shipRelease.mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(new Error("Merge the whole group, or undo the group first.")),
      });
      await act(async () => button("Merge together")!.click());
      expect(fixture.shipRelease).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: expect.objectContaining({ itemIds: [ITEM_ID, mate] }),
      });
      expect(panel.container.textContent).toContain(
        "Merge the whole group, or undo the group first.",
      );
      await act(async () => button("Undo group")!.click());
      expect(fixture.clearMergeGroup).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID },
      });
    } finally {
      await panel.unmount();
    }
  });

  it("says why when lifting a hold fails", async () => {
    fixture.liftMergeAfter.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("This hold already ended.")),
    });
    const panel = await renderPanel({
      item: makeItem({
        status: "working",
        workspaceKind: "worktree",
        mergeAfter: {
          condition: { kind: "release" },
          mergeWhenMet: false,
          setBy: { kind: "owner" },
          setAt: "2026-12-10T10:00:00.000Z",
        },
      }),
      onEditMergeAfter: () => {},
    });
    try {
      const lift = [...panel.container.querySelectorAll("button")].find(
        (button) => button.textContent === "Lift hold",
      )!;
      await act(async () => lift.click());
      expect(fixture.liftMergeAfter).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID },
      });
      expect(panel.container.textContent).toContain("This hold already ended.");
    } finally {
      await panel.unmount();
    }
  });

  it("says which ticket a wait needs, offers it, and says what Resume without it gives up", async () => {
    const stuckWait = {
      itemId: "item-dep-1" as VibeItemId,
      title: "Add shared schema",
      reason: "needs-start",
      action: "start",
      startable: true,
      pending: false,
    } as const;
    const onUnblock = vi.fn();
    const waiting = await renderPanel({
      item: makeItem({
        status: "waiting-merge",
        mergeWait: {
          targetItemId: stuckWait.itemId,
          targetItemTitle: stuckWait.title,
          reason: null,
          state: "waiting",
          resolution: null,
          requestedAt: "2026-12-10T10:00:00.000Z",
          readyAt: null,
        },
      }),
      stuckWait,
      onUnblock,
    });
    try {
      const section = waiting.container.querySelector<HTMLElement>(
        '[data-testid="vibe-detail-merge-wait"]',
      )!;
      expect(section.textContent).toContain(
        "Waiting on Add shared schema, which is queued and needs Start.",
      );
      expect(section.textContent).toContain(
        'this item goes on without the work from "Add shared schema"',
      );
      const start = section.querySelector("button")!;
      expect(start.textContent).toBe("Start Add shared schema");
      await act(async () => start.click());
      expect(onUnblock).toHaveBeenCalledExactlyOnceWith(stuckWait, start);
    } finally {
      await waiting.unmount();
    }

    const parked = await renderPanel({
      item: makeItem({ status: "merging", workspaceKind: "worktree" }),
      activationHold: "The ordinary hold text",
      stuckWait: { ...stuckWait, startable: false },
      onUnblock,
    });
    try {
      const section = parked.container.querySelector<HTMLElement>(
        '[data-testid="vibe-detail-stuck-wait"]',
      )!;
      expect(section.textContent).toContain(
        "Waiting to merge, held up by Add shared schema, which is queued and needs Start.",
      );
      expect(section.querySelector("button")?.textContent).toBe("Open Add shared schema");
      expect(parked.container.textContent).not.toContain("The ordinary hold text");
    } finally {
      await parked.unmount();
    }
  });

  it("renders unrecognized future item statuses cleanly with raw status metadata and read-only action gating", async () => {
    const panel = await renderPanel({
      item: makeItem({
        status: "waiting-deploy",
      }),
    });
    try {
      const badge = panel.container.querySelector<HTMLElement>(
        '[data-vibe-status="waiting-deploy"]',
      );
      expect(badge).not.toBeNull();
      expect(badge?.textContent).toBe("Waiting deploy");
      expect(badge?.title).toContain("waiting-deploy");

      const notice = panel.container.querySelector<HTMLElement>(
        '[data-testid="vibe-detail-unknown-status"]',
      );
      expect(notice).not.toBeNull();
      expect(notice?.textContent).toContain("waiting-deploy");
      expect(notice?.textContent).toContain("Update this app");

      const buttons = [...panel.container.querySelectorAll("button")].map(
        (button) => button.textContent?.trim() ?? "",
      );
      expect(buttons).not.toContain("Return to queue");
      expect(buttons).not.toContain("Delete");
      expect(buttons).not.toContain("Steer");
      expect(buttons.some((label) => label.includes("Accept as Staged"))).toBe(false);
    } finally {
      await panel.unmount();
    }
  });
});

describe("VibeItemDetailPanel ways out of a stuck merge or deploy hold", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.narrow = false;
    fixture.deleteItem.mockClear();
    fixture.cancelMerge.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const buttonLabels = (container: HTMLElement) =>
    [...container.querySelectorAll("button")].map((node) => node.textContent?.trim() ?? "");
  const click = async (container: HTMLElement, label: string) => {
    const control = [...container.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === label,
    );
    if (!control) throw new Error(`Missing button "${label}".`);
    await act(async () => {
      control.click();
    });
  };

  it("offers Cancel merge, not Delete, while an item is merging", async () => {
    const panel = await renderPanel({
      item: makeItem({ status: "merging", releaseApprovedAt: "2026-12-10T10:06:00.000Z" }),
      targetBranch: "main",
    });
    try {
      expect(buttonLabels(panel.container)).not.toContain("Delete item");
      await click(panel.container, "Cancel merge");
      const confirm = panel.container.querySelector('[aria-label="Confirm cancelling the merge"]');
      expect(confirm?.textContent).toContain("Stop merging into main?");
      expect(confirm?.textContent).toContain("Retry merge");
      expect(confirm?.textContent).toContain("worktree is kept");
      expect(fixture.cancelMerge).not.toHaveBeenCalled();

      await click(panel.container, "Keep merging");
      expect(panel.container.querySelector('[aria-label="Confirm cancelling the merge"]')).toBe(
        null,
      );

      await click(panel.container, "Cancel merge");
      const confirmButton = [
        ...(panel.container
          .querySelector('[aria-label="Confirm cancelling the merge"]')
          ?.querySelectorAll("button") ?? []),
      ].find((node) => node.textContent?.trim() === "Cancel merge");
      await act(async () => {
        confirmButton?.click();
      });
      expect(fixture.cancelMerge).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID },
      });

      // Once the board shows the cancelled merge, focus lands on Retry merge.
      await panel.rerender({
        item: makeItem({
          status: "needs-you",
          releaseApprovedAt: "2026-12-10T10:06:00.000Z",
          attention: {
            kind: "merge-blocked",
            message:
              "You cancelled the merge into main. Nothing landed. Retry merge to try again, or delete the item.",
            at: "2026-12-10T10:07:00.000Z",
          },
        }),
      });
      expect(document.activeElement?.textContent?.trim()).toBe("Retry merge");
      expect(panel.container.querySelector('p[role="status"]')?.textContent).toContain(
        "Merge cancelled",
      );
    } finally {
      await panel.unmount();
    }
  });

  const confirmCancelMerge = async (container: HTMLElement) => {
    await click(container, "Cancel merge");
    const confirmButton = [
      ...(container
        .querySelector('[aria-label="Confirm cancelling the merge"]')
        ?.querySelectorAll("button") ?? []),
    ].find((node) => node.textContent?.trim() === "Cancel merge");
    await act(async () => {
      confirmButton?.click();
    });
  };

  it("explains a cancel the board's computer cannot run yet", async () => {
    // How an older server answers a method it does not have.
    fixture.cancelMerge.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.die("Unknown request tag: vibe.item.cancelMerge"),
    });
    const panel = await renderPanel({ item: makeItem({ status: "merging" }) });
    try {
      await confirmCancelMerge(panel.container);
      expect(panel.container.textContent).toContain("update Solla Code there");
      expect(document.activeElement?.textContent?.trim()).not.toBe("Retry merge");
    } finally {
      await panel.unmount();
    }
  });

  it("shows the board's own refusal when a cancel is refused", async () => {
    fixture.cancelMerge.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(
        new VibeInvalidRequestError({
          detail: "Only a merging item can have its merge cancelled. This item is not merging.",
        }),
      ),
    });
    const panel = await renderPanel({ item: makeItem({ status: "merging" }) });
    try {
      await confirmCancelMerge(panel.container);
      expect(panel.container.textContent).toContain(
        "Only a merging item can have its merge cancelled.",
      );
      expect(panel.container.textContent).not.toContain("update Solla Code there");
    } finally {
      await panel.unmount();
    }
  });

  it("offers Retry merge whoever stopped the merge, and says when a ticket it waited for is gone", async () => {
    const at = "2026-12-10T10:07:00.000Z";
    const chat = {
      kind: "chat",
      threadId: "chat-planning" as ThreadId,
      title: "Plan the spring release",
    } as const;
    const gone =
      'This merge was held until "Add shared schema" landed, but that ticket was deleted.';
    for (const [item, message, held] of [
      [
        {
          attention: {
            kind: "merge-blocked",
            message: formatVibeMergeStopped(chat, "main"),
            at,
            stoppedBy: chat,
          },
        },
        'The chat "Plan the spring release" stopped the merge into main',
        false,
      ],
      // Saved before the app recorded who stopped it.
      [
        {
          attention: {
            kind: "merge-blocked",
            message: "You cancelled the merge into main. Nothing landed.",
            at,
          },
        },
        "You cancelled the merge into main",
        false,
      ],
      [
        {
          attention: { kind: "merge-blocked", message: gone, at },
          mergeAfter: {
            condition: {
              kind: "items",
              targets: [
                { itemId: "schema" as VibeItemId, title: "Add shared schema", state: "gone" },
              ],
            },
            mergeWhenMet: false,
            setBy: chat,
            setAt: at,
            brokenAt: at,
          },
        },
        gone,
        true,
      ],
    ] satisfies ReadonlyArray<readonly [Partial<VibeItem>, string, boolean]>) {
      const panel = await renderPanel({
        item: makeItem({ status: "needs-you", workspaceKind: "worktree", ...item }),
        onEditMergeAfter: () => {},
      });
      try {
        const labels = [...panel.container.querySelectorAll("button")].map((button) =>
          button.textContent?.trim(),
        );
        const note = panel.container.querySelector('[data-testid="vibe-detail-technical-note"]')!;
        await act(async () => note.querySelector("button")!.click());
        expect(note.textContent).toContain(message);
        expect(labels).toContain("Retry merge");
        // Lifting a hold on a ticket that is gone is what Retry merge does.
        expect(labels).not.toContain("Lift hold");
        expect(labels.includes("Change")).toBe(held);
        expect(labels.includes("Merge after…")).toBe(!held);
        if (item.attention.stoppedBy) {
          expect(panel.container.textContent).not.toContain("You cancelled");
        }
      } finally {
        await panel.unmount();
      }
    }
  });

  it("keeps focus in the drawer when Retry merge is held after a cancel", async () => {
    const panel = await renderPanel({
      item: makeItem({ status: "merging" }),
      activationHold: "Waiting for the interrupted chats to stop.",
    });
    try {
      await confirmCancelMerge(panel.container);
      await panel.rerender({
        item: makeItem({
          status: "needs-you",
          attention: {
            kind: "merge-blocked",
            message: "You cancelled the merge into main. Nothing landed.",
            at: "2026-12-10T10:07:00.000Z",
          },
        }),
      });
      const retry = [...panel.container.querySelectorAll("button")].find(
        (node) => node.textContent?.trim() === "Retry merge",
      );
      expect(retry?.disabled).toBe(true);
      expect(document.activeElement?.tagName).toBe("H2");
      expect(document.activeElement?.textContent).toContain("Render Markdown in Activity feed");
    } finally {
      await panel.unmount();
    }
  });

  it("deletes an item holding a failed deploy only as Abandon deploy & delete", async () => {
    const releaseId = "rel-acme-0117";
    const panel = await renderPanel({
      item: makeItem({
        status: "needs-you",
        mergePriority: true,
        keepWorktree: false,
        attention: {
          kind: "merge-blocked",
          message: "You cancelled the merge into main. Nothing landed.",
          at: "2026-12-10T10:06:00.000Z",
        },
        deployRecovery: {
          releaseId: releaseId as never,
          targetBranch: "main",
          deployThreadId: null,
          failedAt: "2026-12-10T09:00:00.000Z",
          reason: "The deployment rollout failed.",
          manual: false,
        },
      }),
      heldDeployReleaseIds: [releaseId as never],
      recentReleases: [
        {
          releaseId: releaseId as never,
          projectId: PROJECT_ID,
          baseBranch: "main",
          releaseVersion: "v1.0.17" as never,
          status: "shipped",
          autoApproved: false,
          itemIds: [],
          itemTitles: [],
          landedCommits: [],
          createdAt: "2026-12-10T08:00:00.000Z",
          shippedAt: "2026-12-10T08:00:00.000Z",
          deployStatus: "failed",
          deployThreadId: null,
          deploySummary: null,
          deployError: "Exit code 1",
          deployStartedAt: null,
          deployCompletedAt: "2026-12-10T09:00:00.000Z",
          deployFailureAcknowledgedAt: "2026-12-10T09:30:00.000Z",
        },
      ],
    });
    try {
      expect(buttonLabels(panel.container)).not.toContain("Delete item");
      await click(panel.container, "Abandon deploy & delete");
      const confirm = panel.container.querySelector('[aria-label="Confirm deleting this item"]');
      expect(confirm?.textContent).toContain(
        "Abandon the failed deploy of v1.0.17 and delete this item?",
      );
      expect(confirm?.textContent).toContain("Nothing is redeployed.");
      expect(confirm?.textContent).toContain("including commits that never merged");
      await click(panel.container, "Abandon deploy & delete");
      expect(fixture.deleteItem).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, abandonDeploy: true },
      });
    } finally {
      await panel.unmount();
    }
  });

  it("records the failed deploy a recovery item repairs as deployed", async () => {
    fixture.markReleaseDeployed.mockClear();
    const releaseId = "rel-acme-0118" as never;
    const deployRecovery = {
      releaseId,
      targetBranch: "main",
      deployThreadId: "vibe-deploy:acme" as ThreadId,
      failedAt: "2026-12-10T09:00:00.000Z",
      reason: "The Deploy Agent stopped before it reported a result.",
      manual: false,
    };
    const release = {
      releaseId,
      projectId: PROJECT_ID,
      baseBranch: "main",
      releaseVersion: "v1.0.18" as never,
      status: "shipped" as const,
      autoApproved: false,
      itemIds: [],
      itemTitles: [],
      landedCommits: [],
      createdAt: "2026-12-10T08:00:00.000Z",
      shippedAt: "2026-12-10T08:00:00.000Z",
      deployStatus: "failed" as const,
      deployThreadId: "vibe-deploy:acme" as ThreadId,
      deploySummary: null,
      deployError: "Exit code 1",
      deployStartedAt: "2026-12-10T08:30:00.000Z",
      deployCompletedAt: "2026-12-10T09:00:00.000Z",
      deployFailureAcknowledgedAt: null,
      deployedCommit: "d".repeat(40) as never,
      canMarkDeployed: true,
    };
    const item = makeItem({ status: "working", mergePriority: true, deployRecovery });
    const panel = await renderPanel({
      item,
      recentReleases: [release],
      onOpenDeployHistory: () => {},
    });
    try {
      const section = panel.container.querySelector<HTMLElement>('[aria-label="Deploy recovery"]')!;
      expect(buttonLabels(section)).toEqual(
        expect.arrayContaining(["Open Merge History", "Mark as deployed"]),
      );
      await click(section, "Mark as deployed");
      const dialog = document.body.querySelector<HTMLElement>(
        "[data-testid='vibe-mark-deployed-dialog']",
      )!;
      expect(dialog.textContent).toContain("Mark v1.0.18 as deployed?");
      expect(dialog.textContent).toContain("d".repeat(40));
      await click(dialog, "Mark as deployed");
      expect(fixture.markReleaseDeployed).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          releaseId,
          deployCompletedAt: release.deployCompletedAt,
          deployThreadId: release.deployThreadId,
        },
      });

      // Merge History keeps the choice for a shared hold, and a finished item needs none.
      await panel.rerender({
        item: { ...item, deployRecovery: { ...deployRecovery, capacityHold: true } },
      });
      expect(buttonLabels(panel.container)).not.toContain("Mark as deployed");
      await panel.rerender({ item: { ...item, status: "done" } });
      expect(buttonLabels(panel.container)).not.toContain("Mark as deployed");
    } finally {
      await panel.unmount();
    }
  });

  it("offers Delete item on a finished ticket, which the storage dialog sends its owner to", async () => {
    const panel = await renderPanel({
      item: makeItem({ status: "done", completedAt: "2026-12-10T10:06:00.000Z" }),
      // The board lists no deploy holds for finished tickets.
      heldDeployReleaseIds: [],
    });
    try {
      expect(buttonLabels(panel.container)).toContain("Delete item");
      expect(buttonLabels(panel.container)).not.toContain("Abandon deploy & delete");
    } finally {
      await panel.unmount();
    }
  });

  it("deletes an ordinary item without abandoning anything", async () => {
    const panel = await renderPanel({
      item: makeItem({
        status: "needs-you",
        keepWorktree: true,
        attention: { kind: "stopped", message: "Stopped.", at: "2026-12-10T10:06:00.000Z" },
      }),
    });
    try {
      await click(panel.container, "Delete item");
      const confirm = panel.container.querySelector('[aria-label="Confirm deleting this item"]');
      expect(confirm?.textContent).toContain("Delete item and keep its worktree?");
      expect(confirm?.textContent).not.toContain("Abandon");
      await click(panel.container, "Delete");
      expect(fixture.deleteItem).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID },
      });
    } finally {
      await panel.unmount();
    }
  });
});

describe("VibeItemDetailPanel footer Delete", () => {
  // What servers from before Abandon deploy answer, whatever the request asked.
  const OLDER_SERVER_REFUSAL = "Resolve the deploy hold before deleting this item.";
  const ACTIVE_DEPLOY_REFUSAL =
    "A deploy of v3.2.1 is running. Wait for it to finish, then abandon the failure.";
  const HELD = ["release-v3.2.1" as never];

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.narrow = false;
    fixture.deleteItem.mockReset();
    fixture.deleteItem.mockResolvedValue({ _tag: "Success" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  // The failed-deploy recovery blocker from the report: stopped, returned to the
  // queue under manual dequeue, with merge priority and a failed second review.
  function makeRequeuedBlocker(overrides: Partial<VibeItem> = {}): VibeItem {
    return makeItem({
      title: "Resolve failed deploy for v3.2.1",
      status: "queued",
      mergePriority: true,
      priority: "blocker",
      reviewRound: 2,
      submittedSummary: null,
      deployRecovery: {
        releaseId: "release-v3.2.1" as never,
        targetBranch: "main",
        deployThreadId: null,
        failedAt: "2026-12-10T10:10:00.000Z",
        reason: "The release build failed.",
        manual: true,
      },
      ...overrides,
    });
  }

  function findButton(scope: ParentNode, label: string) {
    const control = [...scope.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === label,
    );
    if (!control) throw new Error(`Missing button "${label}".`);
    return control;
  }

  function footerOf(container: HTMLElement, label = "Delete item"): HTMLElement {
    const footer = findButton(container, label).parentElement;
    if (!footer) throw new Error("Missing Delete footer.");
    return footer;
  }

  async function click(control: HTMLElement) {
    await act(async () => {
      control.click();
    });
  }

  it("tells the owner when an older server cannot abandon the deploy, vetoed or not", async () => {
    fixture.deleteItem.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error(OLDER_SERVER_REFUSAL)),
    });
    const vetoed = makeRequeuedBlocker({ mergePriority: false });
    const { container, unmount } = await renderPanel({
      item: {
        ...vetoed,
        deployRecovery: { ...vetoed.deployRecovery!, holdVetoedAt: "2026-12-10T11:00:00.000Z" },
      },
      onOpenDeployHistory: vi.fn(),
      heldDeployReleaseIds: HELD,
    });
    try {
      const footer = footerOf(container, "Abandon deploy & delete");
      await click(findButton(footer, "Abandon deploy & delete"));
      await click(findButton(footer, "Abandon deploy & delete"));
      const alert = footer.querySelector('[data-testid="vibe-detail-delete-error"]');
      expect(alert?.textContent).toContain("on an older Solla Code that cannot abandon a deploy");
      expect(alert?.textContent).not.toContain(OLDER_SERVER_REFUSAL);
      // The other way out it names is on screen in this panel.
      expect(alert?.textContent).toContain("choose Cancel blocker under Deploy recovery");
      const recovery = container.querySelector('section[aria-label="Deploy recovery"]');
      expect(findButton(recovery as HTMLElement, "Cancel blocker")).toBeDefined();
    } finally {
      await unmount();
    }
  });

  it("shows a deploy-hold rejection beside the footer action and keeps the item", async () => {
    fixture.deleteItem.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error(ACTIVE_DEPLOY_REFUSAL)),
    });
    const onClose = vi.fn();
    const onOpenDeployHistory = vi.fn();
    const { container, unmount } = await renderPanel({
      item: makeRequeuedBlocker(),
      reviews: [
        makeReview({ round: 2, status: "failed", reviewId: "review-2" as VibeReviewId }),
        makeReview(),
      ],
      onClose,
      onOpenDeployHistory,
      heldDeployReleaseIds: HELD,
      activationHold: "Resolve the priority blocker before starting other work on this board.",
    });
    try {
      const footer = footerOf(container, "Abandon deploy & delete");
      await click(findButton(footer, "Abandon deploy & delete"));
      await click(findButton(footer, "Abandon deploy & delete"));

      expect(fixture.deleteItem).toHaveBeenCalledTimes(1);
      expect(fixture.deleteItem.mock.calls[0]?.[0]).toEqual({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, abandonDeploy: true },
      });
      expect(onClose).not.toHaveBeenCalled();

      const alert = footer.querySelector('[data-testid="vibe-detail-delete-error"]');
      expect(alert?.getAttribute("role")).toBe("alert");
      expect(alert?.textContent).toContain(ACTIVE_DEPLOY_REFUSAL);
      expect(alert?.textContent).toContain(
        "To keep this item instead, choose Cancel blocker under Deploy recovery.",
      );
      // Only beside the action: the top banner in the scrolling content stays empty.
      const content = container.querySelector('[role="region"][aria-label="Item content"]');
      expect(content?.querySelector('[role="alert"]')).toBeNull();
      expect(content?.textContent).not.toContain(ACTIVE_DEPLOY_REFUSAL);

      // The confirmation stays open, so the next step and a retry are in reach.
      expect(footer.textContent).toContain("Abandon the failed deploy of");
      const retry = findButton(footer, "Abandon deploy & delete");
      expect(retry.disabled).toBe(false);
      expect(document.activeElement).toBe(retry);

      await click(findButton(alert as HTMLElement, "Open Merge History"));
      expect(onOpenDeployHistory).toHaveBeenCalledTimes(1);

      // Cancel closes the confirmation and clears the stale rejection.
      await click(findButton(footer, "Cancel"));
      expect(footer.querySelector('[data-testid="vibe-detail-delete-error"]')).toBeNull();
      expect(findButton(footer, "Abandon deploy & delete")).toBeDefined();
      expect(fixture.deleteItem).toHaveBeenCalledTimes(1);
    } finally {
      await unmount();
    }
  });

  it("shows progress, sends one request while pending, then closes on success", async () => {
    let resolveDelete: (value: unknown) => void = () => {};
    fixture.deleteItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const onClose = vi.fn();
    const { container, unmount } = await renderPanel({
      item: makeRequeuedBlocker(),
      onClose,
    });
    try {
      const footer = footerOf(container);
      await click(findButton(footer, "Delete item"));
      const confirm = findButton(footer, "Delete");
      // Two clicks in one tick, before React can disable the button.
      await act(async () => {
        confirm.click();
        confirm.click();
      });
      expect(fixture.deleteItem).toHaveBeenCalledTimes(1);
      expect(footer.textContent).toContain("Deleting this item…");
      const pending = findButton(footer, "Deleting…");
      expect(pending.disabled).toBe(true);
      expect(pending.getAttribute("aria-busy")).toBe("true");
      expect(findButton(footer, "Cancel").disabled).toBe(true);
      expect(onClose).not.toHaveBeenCalled();

      await act(async () => {
        resolveDelete({ _tag: "Success" });
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(fixture.deleteItem).toHaveBeenCalledTimes(1);
      expect(footer.querySelector('[data-testid="vibe-detail-delete-error"]')).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("explains a failed request without deploy-hold advice when the item holds no deploy", async () => {
    fixture.deleteItem.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.die("socket closed"),
    });
    const onClose = vi.fn();
    const { container, unmount } = await renderPanel({
      item: makeItem({ status: "queued", submittedSummary: null }),
      onClose,
    });
    try {
      const footer = footerOf(container);
      await click(findButton(footer, "Delete item"));
      await click(findButton(footer, "Delete"));
      const alert = footer.querySelector('[data-testid="vibe-detail-delete-error"]');
      expect(alert?.textContent).toContain(
        "Could not delete this item. Check your connection and try again.",
      );
      expect(alert?.textContent).not.toContain("The hold clears");
      expect(alert?.querySelector("button")).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      await unmount();
    }
  });

  it("leaves the item untouched when the confirmation is cancelled", async () => {
    const onClose = vi.fn();
    const { container, unmount } = await renderPanel({
      item: makeRequeuedBlocker(),
      onClose,
      heldDeployReleaseIds: HELD,
    });
    try {
      const footer = footerOf(container, "Abandon deploy & delete");
      await click(findButton(footer, "Abandon deploy & delete"));
      expect(footer.textContent).toContain("Abandon the failed deploy of");
      await click(findButton(footer, "Cancel"));
      expect(findButton(footer, "Abandon deploy & delete")).toBeDefined();
      expect(fixture.deleteItem).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      await unmount();
    }
  });

  it("still clears the selection when the board drops the card before the delete answers", async () => {
    let resolveDelete: (value: unknown) => void = () => {};
    fixture.deleteItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const onClose = vi.fn();
    const { container, unmount } = await renderPanel({ item: makeRequeuedBlocker(), onClose });
    const footer = footerOf(container);
    await click(findButton(footer, "Delete item"));
    await click(findButton(footer, "Delete"));
    await unmount();
    await act(async () => {
      resolveDelete({ _tag: "Success" });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("scrolls back to the shared error banner when another panel action fails", async () => {
    const scrollTo = vi.fn();
    vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(scrollTo);
    fixture.requeueItem.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("This item changed. Refresh and try again.")),
    });
    const { container, unmount } = await renderPanel({
      item: makeItem({
        status: "needs-you",
        attention: {
          kind: "turn-failed",
          message: "Provider error",
          at: "2026-12-10T10:20:00.000Z",
        },
      }),
    });
    try {
      await click(findButton(container, "Move to end of queue"));
      const content = container.querySelector('[role="region"][aria-label="Item content"]');
      const banner = content?.querySelector('[role="alert"]');
      expect(banner?.textContent).toContain("This item changed. Refresh and try again.");
      expect(scrollTo).toHaveBeenCalledWith({ top: 0 });
      expect(scrollTo.mock.contexts.at(-1)).toBe(content);
    } finally {
      await unmount();
    }
  });
});

describe("stripMarkdownPreview", () => {
  it("strips headings, emphasis, code fences, inline code, links, and details tags for Kanban card previews", () => {
    const raw = [
      "### Grades & Key Findings",
      "- **Programming — A** (`Panel.tsx`) with *clean* [Report](file:///Users/me/acme/report.md)",
      "<details><summary>More</summary>Hidden</details>",
    ].join("\n");

    expect(stripMarkdownPreview(raw)).toBe(
      "Grades & Key Findings Programming — A (Panel.tsx) with clean Report More Hidden",
    );
  });
});

describe("VibeItemDetailPanel merge resolution", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  const resolution = {
    source: "release-kickback",
    targetBranch: "main",
    conflictFiles: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"],
    reviewedCommit: "0123456789abcdef0123456789abcdef01234567",
    detail: "Merging conflicts with main.",
    since: "2026-12-16T10:00:00.000Z",
  } satisfies NonNullable<VibeItem["mergeResolution"]>;

  it("says why a held merge came back, that retries resume only the merge, and offers its hold decisions", async () => {
    const view = await renderPanel({
      item: makeItem({
        status: "needs-you",
        mergePriority: true,
        mergeResolution: resolution,
        attention: { kind: "turn-failed", message: "Provider error.", at: resolution.since },
      }),
    });
    const section = document.querySelector(`[data-testid="vibe-merge-resolution-${ITEM_ID}"]`);
    expect(section?.getAttribute("aria-label")).toBe("Merge resolution");
    expect(section?.textContent).toContain(
      "Sent back by the Merge Agent to finish its merge into main.",
    );
    expect(section?.textContent).toContain("It holds the board until it lands.");
    expect(section?.textContent).toContain(
      "Retry and requeue resume only the merge; they do not start the item again.",
    );
    expect(section?.textContent).toContain("Conflicts: a.ts, b.ts, c.ts, d.ts, e.ts and 2 more");
    const decisions = section?.querySelector('[role="group"][aria-label="Board hold decisions"]');
    expect(
      [...(decisions?.querySelectorAll("button") ?? [])].map((b) => b.textContent?.trim()),
    ).toEqual(["Escalate", "Veto hold", "Cancel blocker"]);
    await view.unmount();
  });

  it("names a merge conflict without hold controls when the item does not hold the board", async () => {
    const view = await renderPanel({
      item: makeItem({
        status: "working",
        mergePriority: false,
        mergeResolution: { ...resolution, source: "merge-conflict", conflictFiles: [] },
      }),
    });
    const section = document.querySelector(`[data-testid="vibe-merge-resolution-${ITEM_ID}"]`);
    expect(section?.textContent).toContain("Merging into main conflicted.");
    expect(section?.textContent).not.toContain("holds the board");
    expect(section?.textContent).not.toContain("Conflicts:");
    expect(section?.querySelector('[role="group"]')).toBeNull();
    await view.unmount();
  });

  it("blocks same-tick double-clicks across Return to queue, Retry, Requeue, and Start now", async () => {
    fixture.moveItem.mockClear();
    fixture.retryItem.mockClear();
    fixture.startItem.mockClear();
    let resolveMove!: (value: unknown) => void;
    fixture.moveItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMove = resolve;
        }),
    );
    const workingView = await renderPanel({
      item: makeItem({ status: "working" }),
    });
    const returnBtn = Array.from(workingView.container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Return to queue"),
    )!;
    expect(returnBtn).toBeDefined();
    await act(async () => {
      returnBtn.click();
      returnBtn.click();
    });
    expect(fixture.moveItem).toHaveBeenCalledTimes(1);
    expect(returnBtn.disabled).toBe(true);
    await act(async () => {
      resolveMove({ _tag: "Success" });
    });
    await workingView.unmount();

    let resolveRetry!: (value: unknown) => void;
    fixture.retryItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRetry = resolve;
        }),
    );
    const needsYouView = await renderPanel({
      item: makeItem({
        status: "needs-you",
        attention: { kind: "turn-failed", message: "Provider error.", at: resolution.since },
      }),
    });
    const retryBtn = Array.from(needsYouView.container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Retry"),
    )!;
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn.click();
      retryBtn.click();
    });
    expect(fixture.retryItem).toHaveBeenCalledTimes(1);
    expect(retryBtn.disabled).toBe(true);
    await act(async () => {
      resolveRetry({ _tag: "Success" });
    });
    await needsYouView.unmount();

    let resolveStart!: (value: unknown) => void;
    fixture.startItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    );
    const queuedView = await renderPanel({
      item: makeItem({ status: "queued" }),
    });
    const startBtn = Array.from(queuedView.container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Start now"),
    )!;
    expect(startBtn).toBeDefined();
    await act(async () => {
      startBtn.click();
      startBtn.click();
    });
    expect(fixture.startItem).toHaveBeenCalledTimes(1);
    expect(startBtn.disabled).toBe(true);
    await act(async () => {
      resolveStart({ _tag: "Success" });
    });
    await queuedView.unmount();
  });

  it("renders carried-release provenance in Deploy recovery detail section and omits it for standalone recoveries", async () => {
    const withCarried = await renderPanel({
      item: makeItem({
        status: "working",
        mergePriority: true,
        deployRecovery: {
          releaseId: "rel-1136" as never,
          targetBranch: "main",
          deployThreadId: null,
          failedAt: "2026-12-18T12:05:00.000Z",
          manual: false,
          carriedReleases: [
            { releaseId: "rel-1133" as never, label: "v0.1.1133", releaseVersion: "v0.1.1133" },
            { releaseId: "rel-1134" as never, label: "v0.1.1134", releaseVersion: "v0.1.1134" },
            { releaseId: "rel-1135" as never, label: "v0.1.1135", releaseVersion: "v0.1.1135" },
          ],
          earliestUncertifiedRelease: {
            releaseId: "rel-1133" as never,
            label: "v0.1.1133",
            releaseVersion: "v0.1.1133",
          },
          earliestFailedRelease: {
            releaseId: "rel-1134" as never,
            label: "v0.1.1134",
            releaseVersion: "v0.1.1134",
          },
        },
      }),
      recentReleases: [
        {
          releaseId: "rel-1136" as never,
          projectId: PROJECT_ID,
          baseBranch: "main",
          workspaceRoot: null,
          releaseVersion: "v0.1.1136",
          status: "shipped",
          autoApproved: true,
          itemIds: [],
          itemTitles: ["Item"],
          landedCommits: ["abcdef1234567890"],
          createdAt: "2026-12-18T12:00:00.000Z",
          shippedAt: "2026-12-18T12:01:00.000Z",
          deployStatus: "failed",
          deployThreadId: null,
          deploySummary: null,
          deployError: "Failed",
          deployStartedAt: null,
          deployCompletedAt: null,
          deployFailureAcknowledgedAt: null,
        },
      ],
    });
    const detailProvenance = withCarried.container.querySelector(
      '[data-slot="vibe-detail-carried-provenance"]',
    );
    expect(detailProvenance).not.toBeNull();
    expect(detailProvenance?.textContent).toContain("v0.1.1136");
    expect(detailProvenance?.textContent).toContain(
      "Carries 3 uncertified (v0.1.1133 → v0.1.1135)",
    );
    expect(detailProvenance?.textContent).toContain("Earliest uncertified:");
    expect(detailProvenance?.textContent).toContain("v0.1.1133");
    expect(detailProvenance?.textContent).toContain("Earliest failed:");
    expect(detailProvenance?.textContent).toContain("v0.1.1134");
    await withCarried.unmount();

    const standalone = await renderPanel({
      item: makeItem({
        status: "working",
        mergePriority: true,
        deployRecovery: {
          releaseId: "rel-1136" as never,
          targetBranch: "main",
          deployThreadId: null,
          failedAt: "2026-12-18T12:05:00.000Z",
          manual: false,
        },
      }),
    });
    expect(
      standalone.container.querySelector('[data-slot="vibe-detail-carried-provenance"]'),
    ).toBeNull();
    await standalone.unmount();
  });

  it("shows live worker activity separately from updatedAt, escalates stalled alerts, and rolls up repeated interrupts with expandable timestamps", async () => {
    const now = Date.now();
    const twoMinAgo = new Date(now - 2 * 60_000).toISOString();
    const fourMinAgo = new Date(now - 4 * 60_000).toISOString();
    const eightMinAgo = new Date(now - 8 * 60_000).toISOString();
    const twoHoursAgo = new Date(now - 2 * 60 * 60_000).toISOString();

    const { container, unmount } = await renderPanel({
      item: makeItem({
        status: "needs-you",
        workerActivityState: "stalled",
        lastWorkerActivityAt: twoMinAgo,
        consecutiveInterruptCount: 3,
        updatedAt: twoHoursAgo,
        attention: {
          kind: "dispatch-failed",
          message: "Worker turn interrupted 3 times without making progress.",
          at: twoMinAgo,
        },
      }),
      notes: [
        makeNote({
          noteId: "note-progress",
          kind: "progress",
          text: "Completed initial schema wiring.",
          createdAt: eightMinAgo,
        }),
        makeNote({
          noteId: "note-rollup",
          kind: "system",
          text: "Builder turn was interrupted before finishing. Retrying automatically.",
          createdAt: twoMinAgo,
          repeatCount: 3,
          firstCreatedAt: eightMinAgo,
          lastOccurredAt: twoMinAgo,
          recentTimestamps: [eightMinAgo, fourMinAgo, twoMinAgo],
        }),
      ],
    });

    try {
      const activityBadge = container.querySelector('[data-testid="vibe-detail-worker-activity"]');
      expect(activityBadge?.textContent).toContain("Stalled");
      expect(activityBadge?.getAttribute("data-worker-activity-state")).toBe("stalled");

      const timestamps = container.querySelector('[data-testid="vibe-detail-activity-timestamps"]');
      expect(timestamps?.textContent).toContain("Last worker activity:");
      expect(timestamps?.textContent).toContain("2m ago");
      expect(timestamps?.textContent).toContain("Lane updated:");
      expect(timestamps?.textContent).toContain("2h ago");

      const stalledAlert = container.querySelector('[data-testid="vibe-detail-stalled-alert"]');
      expect(stalledAlert?.textContent).toContain("so retry");
      expect(stalledAlert?.textContent).toContain("3 times in a row");

      const rollupRow = container.querySelector('[data-testid="vibe-activity-interrupt-rollup"]');
      expect(rollupRow).not.toBeNull();
      expect(rollupRow?.textContent).toContain("Interrupted 3x, last 2m ago");
      // Progress note remains distinct and visible alongside the roll-up.
      expect(container.textContent).toContain("Completed initial schema wiring.");

      // Disclosure is collapsed by default and toggles cleanly via click.
      const toggleBtn = rollupRow!.querySelector<HTMLButtonElement>("button[aria-expanded]");
      expect(toggleBtn?.getAttribute("aria-expanded")).toBe("false");
      expect(rollupRow?.textContent).not.toContain("Recent occurrences (3)");

      await act(async () => {
        toggleBtn!.click();
      });
      expect(toggleBtn?.getAttribute("aria-expanded")).toBe("true");
      expect(rollupRow?.textContent).toContain("Recent occurrences (3)");
      expect(rollupRow?.textContent).toContain(
        "Builder turn was interrupted before finishing. Retrying automatically.",
      );
    } finally {
      await unmount();
    }
  });
});

describe("VibeItemDetailPanel answer to a pause", () => {
  const at = "2026-12-10T10:25:00.000Z";
  const pausedPanel = (
    attention: Pick<NonNullable<VibeItem["attention"]>, "kind" | "message">,
    overrides: Partial<VibeItem> = {},
    props: Partial<Parameters<typeof renderPanel>[0]> = {},
  ) =>
    renderPanel({
      item: makeItem({ status: "needs-you", attention: { ...attention, at }, ...overrides }),
      ...props,
    });
  /** The controls below the sentence, in order. A filled button is the main one. */
  const answers = (container: HTMLElement) => {
    const box = container
      .querySelector('[data-testid="vibe-detail-attention"]')!
      .closest(".rounded-xl")!;
    const note = box.querySelector('[data-testid="vibe-detail-technical-note"]')!;
    const controls = [...box.querySelectorAll<HTMLElement>('[data-slot="button"], a')].filter(
      (control) => !note.contains(control),
    );
    return {
      all: controls.map((control) => control.textContent?.trim()),
      main: controls
        .filter((control) => control.className.split(" ").includes("bg-primary"))
        .map((control) => control.textContent?.trim()),
    };
  };

  it.each([
    [
      "a blocked check",
      { kind: "no-submit", message: "Inspection blocked. C1 (The file opens) · no device" },
      ["Open Builder chat", "Retry now", "Move to end of queue"],
    ],
    [
      "an unknown reason",
      { kind: "stopped", message: "The builder was interrupted. No reason was recorded." },
      ["Open Builder chat", "Retry now", "Move to end of queue"],
    ],
    [
      "an error",
      { kind: "turn-failed", message: "API Error: overloaded" },
      ["Retry now", "Move to end of queue"],
    ],
    [
      "a merge the target's own changes block",
      {
        kind: "merge-blocked",
        message: "The checked-out workspace has uncommitted local changes in /Users/me/acme.",
      },
      ["Stash local changes & retry", "Retry merge", "Move to end of queue"],
    ],
    [
      "work the review no longer covers",
      { kind: "merge-blocked", message: "Retest before release. C1 needs a check" },
      ["Move to end of queue", "Retry merge"],
    ],
    [
      "checks this computer cannot prove",
      { kind: "review-cap", message: "Review stopped: C1 require execution proof." },
      ["Accept this work…", "Retry now", "Move to end of queue"],
    ],
  ] as const)("puts the button that answers %s first", async (_name, attention, labels) => {
    const { container, unmount } = await pausedPanel(attention);
    try {
      expect(answers(container)).toEqual({ all: labels, main: [labels[0]] });
      expect(container.querySelector('[data-testid="vibe-detail-attention"]')?.textContent).toBe(
        describeVibeAttention(attention).sentence,
      );
    } finally {
      await unmount();
    }
  });

  it("falls back to Retry when the ticket has no chat to open", async () => {
    const { container, unmount } = await pausedPanel(
      { kind: "stopped", message: "No reason was recorded." },
      { workerThreadId: null },
    );
    try {
      expect(answers(container).main).toEqual(["Retry now"]);
    } finally {
      await unmount();
    }
  });

  it("offers no main button that would only bring the pause back", async () => {
    const held = await pausedPanel(
      { kind: "review-not-submitted", message: "No verifiable checkout snapshot. Inspect it." },
      {},
      { activationHold: "Resolve the priority blocker first." },
    );
    try {
      expect(answers(held.container)).toEqual({
        all: ["Retry now", "Move to end of queue"],
        main: [],
      });
    } finally {
      await held.unmount();
    }
    const attestation = await pausedPanel({
      kind: "owner-attestation",
      message: "Review passed. Only owner-attested criteria remain: C1 ([owner] It opens).",
    });
    try {
      const { all, main } = answers(attestation.container);
      expect(all).toContain("Send back to Builder");
      expect(main).not.toContain("Send back to Builder");
    } finally {
      await attestation.unmount();
    }
  });

  it("sends a recovery with nothing to run to Release History once", async () => {
    const onOpenDeployHistory = vi.fn();
    const { container, unmount } = await pausedPanel(
      {
        kind: "turn-failed",
        message: "Vibe requires a Git target branch before recovery can run.",
      },
      {
        deployRecovery: {
          releaseId: "release-v2" as never,
          targetBranch: null,
          deployThreadId: null,
          failedAt: at,
          reason: "The build broke.",
          manual: true,
        },
      },
      { onOpenDeployHistory },
    );
    try {
      const history = [...container.querySelectorAll("button")].filter(
        (button) => button.textContent?.trim() === "Open Merge History",
      );
      expect(history).toHaveLength(1);
      expect(answers(container)).toEqual({
        all: ["Open Merge History"],
        main: ["Open Merge History"],
      });
      await act(async () => history[0]!.click());
      expect(onOpenDeployHistory).toHaveBeenCalledTimes(1);
    } finally {
      await unmount();
    }
  });

  it("shows the Skip review badge, editable/locked switch, and skipped-review notice in Reviews", async () => {
    const staged = await renderPanel({
      item: makeItem({
        status: "ready-to-release",
        skipReview: true,
        workspaceKind: "worktree",
      }),
      reviews: [],
    });
    try {
      expect(
        staged.container.querySelector('[data-slot="vibe-skip-review-badge"]')?.textContent,
      ).toContain("Skip review");
      expect(staged.container.textContent).toContain("Review skipped on");
      expect(staged.container.textContent).toContain("(no Reviewer grades)");
      expect(staged.container.textContent).not.toContain("Passed independent review");
      const sw = staged.container.querySelector<HTMLElement>(
        '[data-slot="vibe-item-skip-review-section"] [role="switch"]',
      );
      expect(sw?.getAttribute("aria-checked")).toBe("true");
      expect(sw?.getAttribute("aria-disabled")).not.toBe("true");
      const labelId = sw?.getAttribute("aria-labelledby");
      expect(
        labelId ? staged.container.querySelector(`#${CSS.escape(labelId)}`)?.textContent : null,
      ).toBe("Skip review");
      expect(
        staged.container.querySelector('[data-slot="vibe-detail-review-skipped"]')?.textContent,
      ).toContain("without Reviewer grades");
    } finally {
      await staged.unmount();
    }

    const done = await renderPanel({
      item: makeItem({
        status: "done",
        skipReview: true,
        workspaceKind: "worktree",
      }),
      reviews: [],
    });
    try {
      expect(done.container.querySelector('[data-slot="vibe-skip-review-badge"]')).toBeNull();
      const sw = done.container.querySelector<HTMLElement>(
        '[data-slot="vibe-item-skip-review-section"] [role="switch"]',
      );
      expect(sw?.getAttribute("aria-disabled") === "true" || sw?.hasAttribute("disabled")).toBe(
        true,
      );
      expect(
        done.container.querySelector('[data-slot="vibe-detail-review-skipped"]')?.textContent,
      ).toContain("without Reviewer grades");
    } finally {
      await done.unmount();
    }
  });
});
