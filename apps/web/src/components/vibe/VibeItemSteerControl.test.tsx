// @vitest-environment happy-dom

import type { ProjectId, ThreadId, VibeItem, VibeItemId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  canSteerVibeItem,
  useVibeItemSteer,
  vibeItemSteerWillQueue,
  VibeItemSteerPanel,
  VibeItemSteerTrigger,
  type VibeItemSteerHandler,
  type VibeItemSteerOutcome,
} from "./VibeItemSteerControl";

function makeItem(overrides: Partial<VibeItem> = {}): VibeItem {
  return {
    itemId: "item-1" as VibeItemId,
    projectId: "proj-1" as ProjectId,
    title: "Refactor auth hook",
    description: "Keep session refresh clean.",
    status: "working",
    position: 1,
    workerThreadId: "vibe-item:item-1" as ThreadId,
    advisorThreadId: null,
    workspaceKind: "worktree",
    branch: "vibe/refactor-auth",
    baseBranch: "main",
    worktreePath: "/Users/me/acme-wt",
    reviewRound: 0,
    reviewRoundLimit: 6,
    submittedSummary: null,
    attention: null,
    mergedCommit: null,
    releaseThreadId: null,
    releaseDecision: null,
    releaseSummary: null,
    releaseVersion: null,
    mergePriority: false,
    createdAt: "2026-12-14T10:00:00.000Z",
    updatedAt: "2026-12-14T10:00:00.000Z",
    startedAt: "2026-12-14T10:01:00.000Z",
    completedAt: null,
    ...overrides,
  };
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
    textarea,
    value,
  );
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

function SteerHarness({
  item,
  onSteer,
  onParentClick,
  variant = "card",
}: {
  readonly item: VibeItem;
  readonly onSteer?: VibeItemSteerHandler;
  readonly onParentClick?: () => void;
  readonly variant?: "card" | "detail";
}) {
  const steer = useVibeItemSteer({ item, onSteer });
  return (
    <div onClick={onParentClick}>
      <VibeItemSteerTrigger item={item} steer={steer} variant={variant} />
      <VibeItemSteerPanel item={item} steer={steer} variant={variant} />
    </div>
  );
}

async function renderHarness(props: {
  readonly item: VibeItem;
  readonly onSteer?: VibeItemSteerHandler;
  readonly onParentClick?: () => void;
  readonly variant?: "card" | "detail";
}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  async function rerender(nextProps: typeof props) {
    await act(async () => {
      root.render(<SteerHarness {...nextProps} />);
    });
  }

  await rerender(props);

  return {
    container,
    rerender,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

describe("VibeItemSteerControl", () => {
  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("classifies item eligibility and queued vs live-thread delivery accurately", () => {
    expect(canSteerVibeItem(makeItem({ status: "working" }))).toBe(true);
    expect(canSteerVibeItem(makeItem({ status: "waiting-resource" }))).toBe(true);
    expect(canSteerVibeItem(makeItem({ status: "waiting-merge" }))).toBe(true);
    expect(canSteerVibeItem(makeItem({ status: "queued", workerThreadId: null }))).toBe(true);
    expect(canSteerVibeItem(makeItem({ status: "reviewing" }))).toBe(true);
    expect(canSteerVibeItem(makeItem({ status: "needs-you" }))).toBe(true);
    expect(canSteerVibeItem(makeItem({ status: "done" }))).toBe(false);
    expect(canSteerVibeItem(makeItem({ status: "ready-to-release" }))).toBe(false);
    expect(canSteerVibeItem(makeItem({ status: "merging" }))).toBe(false);
    expect(canSteerVibeItem(makeItem({ status: "waiting-deploy" }))).toBe(false);
    expect(
      canSteerVibeItem(
        makeItem({
          status: "needs-you",
          attention: {
            kind: "reviewer-edited",
            message: "Checkout changed",
            at: "2026-12-14T10:00:00.000Z",
          },
        }),
      ),
    ).toBe(false);
    expect(
      canSteerVibeItem(
        makeItem({
          status: "needs-you",
          attention: {
            kind: "reviewer-edit-cancelled",
            message: "Cancelled",
            at: "2026-12-14T10:00:00.000Z",
          },
        }),
      ),
    ).toBe(false);

    expect(vibeItemSteerWillQueue(makeItem({ status: "working" }))).toBe(false);
    expect(
      vibeItemSteerWillQueue(
        makeItem({
          status: "working",
          advisorThreadId: "vibe-advisor:item-1" as ThreadId,
          reviewRound: 0,
        }),
      ),
    ).toBe(true);
    expect(vibeItemSteerWillQueue(makeItem({ status: "queued", workerThreadId: null }))).toBe(true);
    expect(vibeItemSteerWillQueue(makeItem({ status: "queued" }))).toBe(true);
    expect(vibeItemSteerWillQueue(makeItem({ status: "working", workerThreadId: null }))).toBe(
      true,
    );
  });

  it("hides the Steer trigger for completed items", async () => {
    const onSteer = vi.fn<VibeItemSteerHandler>();
    const { container, unmount } = await renderHarness({
      item: makeItem({ status: "done" }),
      onSteer,
    });
    try {
      expect(container.querySelector("button")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("opens inline composer without triggering parent clicks, supports Escape to cancel, and keeps compact chrome", async () => {
    const onSteer = vi.fn<VibeItemSteerHandler>();
    const onParentClick = vi.fn();
    const { container, unmount } = await renderHarness({
      item: makeItem(),
      onSteer,
      onParentClick,
    });
    try {
      const trigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Steer Refactor auth hook"]',
      )!;
      expect(trigger).not.toBeNull();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      // Compact control styling must stay on the unified 11px/24px scale and never bloat to 44px or leak sm:text-sm.
      expect(trigger.className).toContain("h-6");
      expect(trigger.className).toContain("text-[11px]");
      expect(trigger.className).toContain("sm:text-[11px]");
      expect(trigger.className).toContain("leading-none");
      expect(trigger.className).not.toMatch(/\bsm:text-sm\b/);
      expect(trigger.className).not.toMatch(/\b(?:min-h-11|h-11|min-w-11|size-11)\b/);

      await act(async () => {
        trigger.click();
      });
      expect(onParentClick).not.toHaveBeenCalled();
      expect(trigger.getAttribute("aria-expanded")).toBe("true");

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      expect(textarea).not.toBeNull();
      expect(document.activeElement).toBe(textarea);

      await act(async () => {
        textarea.click();
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(onParentClick).not.toHaveBeenCalled();
      expect(container.querySelector("textarea")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      await unmount();
    }
  });

  it("blocks empty submissions, supports Shift+Enter newline and Enter submit, and shows sending + sent states", async () => {
    let resolveSteer!: (outcome: VibeItemSteerOutcome) => void;
    const onSteer = vi.fn<VibeItemSteerHandler>(
      () =>
        new Promise<VibeItemSteerOutcome>((resolve) => {
          resolveSteer = resolve;
        }),
    );
    const { container, unmount } = await renderHarness({
      item: makeItem(),
      onSteer,
    });
    try {
      const trigger = container.querySelector<HTMLButtonElement>("button")!;
      await act(async () => {
        trigger.click();
      });

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      const submitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(submitBtn.disabled).toBe(true);
      expect(submitBtn.className).toContain("sm:text-[11px]");
      expect(submitBtn.className).not.toMatch(/\bsm:text-sm\b/);

      // Whitespace-only input must remain blocked on click and Enter.
      await act(async () => {
        setTextareaValue(textarea, "   \n  ");
      });
      expect(submitBtn.disabled).toBe(true);
      await act(async () => {
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(onSteer).not.toHaveBeenCalled();

      // Shift+Enter does not submit.
      await act(async () => {
        setTextareaValue(textarea, "Keep focus intact");
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
        );
      });
      expect(onSteer).not.toHaveBeenCalled();

      // Enter submits trimmed text and shows Sending… state.
      await act(async () => {
        setTextareaValue(textarea, "  Keep focus intact  ");
      });
      expect(submitBtn.disabled).toBe(false);

      await act(async () => {
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(onSteer).toHaveBeenCalledTimes(1);
      expect(onSteer).toHaveBeenCalledWith("Keep focus intact");
      expect(textarea.disabled).toBe(true);
      expect(submitBtn.disabled).toBe(true);
      expect(submitBtn.textContent).toContain("Sending…");

      await act(async () => {
        resolveSteer({ ok: true, delivery: "thread" });
      });

      expect(container.querySelector("textarea")).toBeNull();
      expect(document.activeElement).toBe(trigger);
      const status = container.querySelector<HTMLElement>('[role="status"]');
      expect(status?.textContent).toContain("Steering sent to builder");
    } finally {
      await unmount();
    }
  });

  it("shows queued confirmation copy for queued items and keeps draft open on error for retry", async () => {
    const onSteer = vi
      .fn<VibeItemSteerHandler>()
      .mockResolvedValueOnce({ ok: false, error: "Temporary network error." })
      .mockResolvedValueOnce({ ok: true, delivery: "queued" });

    const { container, unmount } = await renderHarness({
      item: makeItem({ status: "queued", workerThreadId: null }),
      onSteer,
    });
    try {
      const trigger = container.querySelector<HTMLButtonElement>("button")!;
      await act(async () => {
        trigger.click();
      });

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      expect(textarea.placeholder).toContain("when this starts");

      await act(async () => {
        setTextareaValue(textarea, "Check mobile layout first");
      });
      const submitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      await act(async () => {
        submitBtn.click();
      });

      // On error, composer stays open with draft intact, renders role="alert", and restores textarea focus.
      const alert = container.querySelector<HTMLElement>('[role="alert"]');
      expect(alert?.textContent).toContain("Temporary network error.");
      const retryTextarea = container.querySelector<HTMLTextAreaElement>("textarea");
      expect(retryTextarea?.value).toBe("Check mobile layout first");
      expect(document.activeElement).toBe(retryTextarea);

      // Retry succeeds with queued confirmation and restores trigger focus.
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      });
      expect(onSteer).toHaveBeenCalledTimes(2);
      expect(container.querySelector("textarea")).toBeNull();
      expect(document.activeElement).toBe(trigger);
      const status = container.querySelector<HTMLElement>('[role="status"]');
      expect(status?.textContent).toContain("Steering note saved for start");
    } finally {
      await unmount();
    }
  });

  it("explains that steering an in-review item interrupts review and sends to the builder", async () => {
    const onSteer = vi.fn<VibeItemSteerHandler>();
    const { container, unmount } = await renderHarness({
      item: makeItem({ status: "reviewing", reviewRound: 1 }),
      onSteer,
    });
    try {
      const trigger = container.querySelector<HTMLButtonElement>("button")!;
      expect(trigger.title).toContain("Interrupt review");
      await act(async () => {
        trigger.click();
      });
      expect(container.textContent).toContain("Interrupts review and sends to builder");
    } finally {
      await unmount();
    }
  });
});
