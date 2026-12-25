// @vitest-environment happy-dom

import {
  NonNegativeInt,
  VIBE_MAX_ITEM_ATTACHMENTS,
  type ChatImageAttachment,
  type ProjectId,
  type ThreadId,
  type VibeItem,
  type VibeItemId,
} from "@t3tools/contracts";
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

function makePngFile(name: string, content = "png-bytes"): File {
  return new File([content], name, { type: "image/png" });
}

function dispatchImagePaste(target: HTMLElement, files: ReadonlyArray<File>): Event {
  const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(pasteEvent, "clipboardData", {
    value: {
      files,
      items: files.map((file) => ({
        kind: "file",
        type: file.type,
        getAsFile: () => file,
      })),
    },
  });
  target.dispatchEvent(pasteEvent);
  return pasteEvent;
}

async function flushAsync() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function SteerHarness({
  item,
  onSteer,
  onParentClick,
  onParentPaste,
  variant = "card",
}: {
  readonly item: VibeItem;
  readonly onSteer?: VibeItemSteerHandler;
  readonly onParentClick?: () => void;
  readonly onParentPaste?: () => void;
  readonly variant?: "card" | "detail";
}) {
  const steer = useVibeItemSteer({ item, onSteer });
  return (
    <div onClick={onParentClick} onPaste={onParentPaste}>
      <VibeItemSteerTrigger item={item} steer={steer} variant={variant} />
      <VibeItemSteerPanel item={item} steer={steer} variant={variant} />
    </div>
  );
}

async function renderHarness(props: {
  readonly item: VibeItem;
  readonly onSteer?: VibeItemSteerHandler;
  readonly onParentClick?: () => void;
  readonly onParentPaste?: () => void;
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

    // A recovery whose fix merged has no work left, only a deploy to retry.
    const recovery = makeItem({
      status: "needs-you",
      deployRecovery: {
        releaseId: "release-v2" as never,
        targetBranch: "main",
        deployThreadId: null,
        failedAt: "2026-12-14T10:00:00.000Z",
        reason: "The build broke.",
        manual: true,
      },
    });
    expect(canSteerVibeItem(recovery)).toBe(true);
    expect(canSteerVibeItem({ ...recovery, mergedCommit: "abc1234" })).toBe(false);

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
      expect(trigger.className).toContain("text-caption");
      expect(trigger.className).toContain("sm:text-caption");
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
      expect(submitBtn.className).toContain("sm:text-caption");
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

  it("returns focus without scrolling the page, and on touch leaves the keyboard down after an error", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) => ({ matches: query === "(pointer: coarse)", media: query }) as MediaQueryList,
    );
    const onSteer = vi
      .fn<VibeItemSteerHandler>()
      .mockResolvedValueOnce({ ok: false, error: "Temporary network error." })
      .mockResolvedValueOnce({ ok: true, delivery: "queued" });
    const { container, unmount } = await renderHarness({ item: makeItem(), onSteer });
    const trigger = container.querySelector<HTMLButtonElement>("button")!;
    const triggerFocus = vi.spyOn(trigger, "focus");
    const field = () => container.querySelector<HTMLTextAreaElement>("textarea");
    const submit = () =>
      act(async () => {
        container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      });
    try {
      // Opening still focuses the field inside the tap, which is what shows the iOS keyboard.
      await act(async () => trigger.click());
      expect(document.activeElement).toBe(field());
      await act(async () => {
        field()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(field()).toBeNull();
      expect(document.activeElement).toBe(trigger);

      await act(async () => trigger.click());
      await act(async () => setTextareaValue(field()!, "Check the phone layout"));
      const fieldFocus = vi.spyOn(field()!, "focus");
      await submit();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("Temporary network");
      expect(fieldFocus).not.toHaveBeenCalled();

      await submit();
      expect(field()).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(triggerFocus.mock.calls).toEqual([
        [{ preventScroll: true }],
        [{ preventScroll: true }],
      ]);
    } finally {
      await unmount();
      vi.restoreAllMocks();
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

  it("pastes images without junk text or parent bubbling, previews & removes chips, submits with attachments, and revokes object URLs", async () => {
    const createdUrls: Array<string> = [];
    const revokedUrls: Array<string> = [];
    const createObjectURLSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:item-steer-${createdUrls.length + 1}`;
      createdUrls.push(url);
      return url;
    });
    const revokeObjectURLSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revokedUrls.push(url);
    });

    const onSteer = vi
      .fn<VibeItemSteerHandler>()
      .mockResolvedValueOnce({ ok: false, error: "Worker busy." })
      .mockResolvedValueOnce({ ok: true, delivery: "thread" });
    const onParentClick = vi.fn();
    const onParentPaste = vi.fn();

    const { container, unmount } = await renderHarness({
      item: makeItem(),
      onSteer,
      onParentClick,
      onParentPaste,
      variant: "card",
    });

    try {
      const trigger = container.querySelector<HTMLButtonElement>("button")!;
      await act(async () => {
        trigger.click();
      });

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      const submitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      const attachBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Attach images"]',
      )!;
      expect(attachBtn.className).toContain("h-6");
      expect(attachBtn.className).toContain("text-caption");
      expect(attachBtn.className).not.toMatch(/\b(?:min-h-11|h-11|min-w-11|size-11)\b/);
      expect(submitBtn.disabled).toBe(true);

      // Plain text paste leaves event untouched (and bubbles normally).
      let textPaste!: Event;
      await act(async () => {
        textPaste = dispatchImagePaste(textarea, []);
      });
      expect(textPaste.defaultPrevented).toBe(false);
      onParentPaste.mockClear();

      // Image paste prevents default & stops propagation so parent detail/card paste never fires.
      let imagePaste!: Event;
      await act(async () => {
        imagePaste = dispatchImagePaste(textarea, [
          makePngFile("card-mockup.png"),
          makePngFile("hover-diff.png"),
        ]);
      });
      await flushAsync();

      expect(imagePaste.defaultPrevented).toBe(true);
      expect(onParentPaste).not.toHaveBeenCalled();
      expect(textarea.value).toBe("");
      expect(submitBtn.disabled).toBe(false);

      const chips = container.querySelectorAll('[data-slot="vibe-steer-attachment-chip"]');
      expect(chips).toHaveLength(2);
      expect(chips[0]!.querySelector("img")?.getAttribute("src")).toBe("blob:item-steer-1");
      expect(
        container.querySelector('[data-slot="vibe-steer-attachment-count"]')?.textContent,
      ).toBe(`2/${VIBE_MAX_ITEM_ATTACHMENTS}`);

      // Removing a chip stops propagation and revokes its object URL.
      const removeBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove card-mockup.png"]',
      )!;
      await act(async () => {
        removeBtn.click();
      });
      expect(onParentClick).not.toHaveBeenCalled();
      expect(container.querySelectorAll('[data-slot="vibe-steer-attachment-chip"]')).toHaveLength(
        1,
      );
      expect(revokedUrls).toEqual(["blob:item-steer-1"]);

      // Failed submit keeps remaining attachment and does not revoke its object URL.
      await act(async () => {
        setTextareaValue(textarea, "Match this hover state");
      });
      await act(async () => {
        submitBtn.click();
      });
      expect(onSteer).toHaveBeenCalledTimes(1);
      expect(onSteer.mock.calls[0]?.[0]).toBe("Match this hover state");
      expect(onSteer.mock.calls[0]?.[1]).toHaveLength(1);
      expect(onSteer.mock.calls[0]?.[1]?.[0]?.name).toBe("hover-diff.png");
      expect(container.querySelector('[role="alert"]')?.textContent).toBe("Worker busy.");
      expect(container.querySelectorAll('[data-slot="vibe-steer-attachment-chip"]')).toHaveLength(
        1,
      );
      expect(revokedUrls).toEqual(["blob:item-steer-1"]);

      // Retry succeeds -> clears pending attachments, revokes remaining object URL, closes composer.
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      });
      expect(onSteer).toHaveBeenCalledTimes(2);
      expect(container.querySelector("textarea")).toBeNull();
      expect(new Set(revokedUrls)).toEqual(new Set(createdUrls));
      expect(container.querySelector('[role="status"]')?.textContent).toContain(
        "Steering sent to builder",
      );
    } finally {
      await unmount();
      createObjectURLSpy.mockRestore();
      revokeObjectURLSpy.mockRestore();
    }
  });

  it("enforces remaining per-item attachment limit for queued items and revokes object URLs on item switch", async () => {
    const createdUrls: Array<string> = [];
    const revokedUrls: Array<string> = [];
    const createObjectURLSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:queued-steer-${createdUrls.length + 1}`;
      createdUrls.push(url);
      return url;
    });
    const revokeObjectURLSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revokedUrls.push(url);
    });

    const existingAttachments: ReadonlyArray<ChatImageAttachment> = Array.from(
      { length: VIBE_MAX_ITEM_ATTACHMENTS - 1 },
      (_, index) => ({
        type: "image",
        id: `vibe-item-1-existing-${index}` as ChatImageAttachment["id"],
        name: `existing-${index}.png` as ChatImageAttachment["name"],
        mimeType: "image/png" as ChatImageAttachment["mimeType"],
        sizeBytes: NonNegativeInt.make(64),
      }),
    );

    const onSteer = vi.fn<VibeItemSteerHandler>(async () => ({ ok: true, delivery: "queued" }));
    const { container, rerender, unmount } = await renderHarness({
      item: makeItem({
        status: "queued",
        workerThreadId: null,
        attachments: existingAttachments,
      }),
      onSteer,
      variant: "detail",
    });

    try {
      const trigger = container.querySelector<HTMLButtonElement>("button")!;
      await act(async () => {
        trigger.click();
      });

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      // Only 1 slot remains out of VIBE_MAX_ITEM_ATTACHMENTS; pasting 2 keeps 1 and shows inline error.
      await act(async () => {
        dispatchImagePaste(textarea, [makePngFile("fits.png"), makePngFile("overflow.png")]);
      });
      await flushAsync();

      expect(container.querySelectorAll('[data-slot="vibe-steer-attachment-chip"]')).toHaveLength(
        1,
      );
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        `At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments per item.`,
      );
      expect(
        container.querySelector<HTMLButtonElement>('button[aria-label="Attach images"]')?.disabled,
      ).toBe(true);

      // Switching to another item clears pending attachments and revokes object URLs cleanly.
      await rerender({
        item: makeItem({ itemId: "item-2" as VibeItemId, status: "working" }),
        onSteer,
        variant: "detail",
      });
      expect(new Set(revokedUrls)).toEqual(new Set(createdUrls));
    } finally {
      await unmount();
      createObjectURLSpy.mockRestore();
      revokeObjectURLSpy.mockRestore();
    }
  });

  it("locks the card's image strip to sideways scrolling and leaves the detail strip wrapping", async () => {
    const stripClasses = async (variant: "card" | "detail") => {
      const { container, unmount } = await renderHarness({
        item: makeItem(),
        onSteer: async () => ({ ok: true, delivery: "thread" }),
        variant,
      });
      try {
        await act(async () => {
          container.querySelector<HTMLButtonElement>("button")!.click();
        });
        await act(async () => {
          dispatchImagePaste(container.querySelector("textarea")!, [makePngFile("mockup.png")]);
        });
        await flushAsync();
        const strip = container.querySelector('[data-slot="vibe-steer-attachments"]')!;
        return [...strip.classList];
      } finally {
        await unmount();
      }
    };

    const card = await stripClasses("card");
    expect(card).toEqual(
      expect.arrayContaining([
        "flex-nowrap",
        "overflow-x-auto",
        "overflow-y-hidden",
        "overscroll-x-contain",
      ]),
    );
    // Either of these would stop a vertical swipe that starts on the strip from scrolling the list.
    expect(card).not.toContain("touch-pan-x");
    expect(card).not.toContain("overscroll-y-none");

    const detail = await stripClasses("detail");
    expect(detail).toEqual(
      expect.arrayContaining([
        "overflow-x-auto",
        "sm:max-h-24",
        "sm:flex-wrap",
        "sm:overflow-y-auto",
      ]),
    );
    expect(detail).not.toContain("flex-nowrap");
    expect(detail).not.toContain("overflow-y-hidden");
  });
});
