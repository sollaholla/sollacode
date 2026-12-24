// @vitest-environment happy-dom

import type { EnvironmentId, VibeItem, VibeItemId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  decideHold: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: { decideHold: { _tag: "decideHold" } },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => fixture.decideHold,
}));

vi.mock("../ui/toast", () => ({
  toastManager: { add: fixture.toast },
}));

import { VibeHoldDecisionControls, type VibeHoldSwapOption } from "./VibeHoldDecisionControls";

// happy-dom has no Element.getAnimations, and the dialog's ScrollArea calls it
// from a timeout after the test ends. Module scope so it outlives teardown.
if (typeof Element.prototype.getAnimations !== "function") {
  Element.prototype.getAnimations = () => [];
}

const environmentId = "env-1" as EnvironmentId;
const failedAt = "2026-12-16T09:00:00.000Z";

const recoveryItem = (overrides: Partial<VibeItem> = {}): VibeItem =>
  ({
    itemId: "deploy-resolution-1" as VibeItemId,
    title: "Resolve failed deploy for v2.3.0",
    status: "queued",
    attention: null,
    mergePriority: true,
    deployRecovery: {
      releaseId: "release-1",
      targetBranch: "main",
      deployThreadId: null,
      failedAt,
      manual: false,
    },
    ...overrides,
  }) as unknown as VibeItem;

async function render(props: {
  item: VibeItem;
  variant: "banner" | "panel";
  slotsFull?: boolean;
  swappable?: ReadonlyArray<VibeHoldSwapOption>;
}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <VibeHoldDecisionControls
        environmentId={environmentId}
        item={props.item}
        variant={props.variant}
        slotsFull={props.slotsFull ?? false}
        swappableActiveItems={props.swappable ?? []}
      />,
    );
  });
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (element) => element.textContent?.trim() === label,
  );
const labels = (container: HTMLElement) =>
  [...container.querySelectorAll("button")].map((element) => element.textContent?.trim());
const click = async (element: HTMLElement | undefined) => {
  expect(element).toBeDefined();
  await act(async () => {
    element!.click();
  });
};
const dialog = () => document.querySelector('[role="dialog"]');

describe("VibeHoldDecisionControls", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.decideHold.mockReset();
    fixture.toast.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("offers Escalate, Veto hold and Cancel blocker on a queued hold", async () => {
    const { container, unmount } = await render({ item: recoveryItem(), variant: "banner" });
    expect(labels(container)).toEqual(["Escalate", "Veto hold", "Cancel blocker"]);
    await unmount();
  });

  it("confirms the veto's consequence and submits it once", async () => {
    let resolve!: (value: unknown) => void;
    fixture.decideHold.mockReturnValue(new Promise((done) => (resolve = done)));
    const { unmount } = await render({ item: recoveryItem(), variant: "banner" });

    await click(button("Veto hold"));
    expect(dialog()?.textContent).toContain("Veto this hold?");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // Keyboard users land inside the confirmation, not behind it.
    expect(dialog()?.contains(document.activeElement)).toBe(true);
    expect(dialog()?.textContent).toContain(
      "Other items can start, accept and ship while “Resolve failed deploy for v2.3.0” stays on the board, marked Hold vetoed. Running items carry on.",
    );

    const confirm = document.querySelector<HTMLButtonElement>('[data-testid="vibe-hold-confirm"]')!;
    await click(confirm);
    await click(confirm);
    expect(confirm.textContent).toBe("Vetoing…");
    expect(confirm.disabled).toBe(true);
    expect(fixture.decideHold).toHaveBeenCalledTimes(1);
    expect(fixture.decideHold).toHaveBeenCalledWith({
      environmentId,
      input: { itemId: "deploy-resolution-1", decision: "veto", expectedFailedAt: failedAt },
    });

    await act(async () => {
      resolve({ _tag: "Success", value: { item: null, detail: "Vetoed the hold." } });
    });
    expect(fixture.toast).toHaveBeenCalledWith({
      type: "success",
      title: "Hold vetoed",
      description: "Vetoed the hold.",
    });
    expect(dialog()).toBeNull();
    await unmount();
  });

  it("keeps the dialog open with the server's reason when a decision is refused", async () => {
    fixture.decideHold.mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new Error("A newer deploy failure updated this hold. Review it first.")),
    });
    const { unmount } = await render({ item: recoveryItem(), variant: "panel" });

    await click(button("Cancel blocker"));
    expect(dialog()?.textContent).toContain("Cancel this blocker?");
    expect(dialog()?.textContent).toContain(
      "ordinary item at the end of the queue. New starts and merges can go ahead, and running items carry on.",
    );
    await click(document.querySelector<HTMLElement>('[data-testid="vibe-hold-confirm"]')!);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "A newer deploy failure updated this hold. Review it first.",
    );
    expect(dialog()).not.toBeNull();
    expect(fixture.toast).not.toHaveBeenCalled();
    await unmount();
  });

  it("shows a vetoed hold with its time and a way to reinstate it", async () => {
    const vetoedAt = "2026-12-16T10:30:00.000Z";
    const item = recoveryItem({
      mergePriority: false,
      deployRecovery: {
        ...recoveryItem().deployRecovery!,
        holdVetoedAt: vetoedAt,
      },
    });
    const { container, unmount } = await render({ item, variant: "panel" });
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Hold vetoed by owner",
    );
    expect(container.querySelector("time")?.getAttribute("dateTime")).toBe(vetoedAt);
    expect(labels(container)).toEqual(["Escalate", "Reinstate hold", "Cancel blocker"]);

    fixture.decideHold.mockResolvedValue({
      _tag: "Success",
      value: { item: null, detail: "Reinstated the hold." },
    });
    await click(button("Reinstate hold"));
    expect(dialog()?.textContent).toContain(
      "holds the board again: new starts and merges wait until it is resolved. Items already running carry on.",
    );
    await click(document.querySelector<HTMLElement>('[data-testid="vibe-hold-confirm"]')!);
    expect(fixture.decideHold.mock.calls[0]?.[0].input.decision).toBe("reinstate");
    await unmount();
  });

  it("asks which running item to pause when Escalate needs a slot", async () => {
    fixture.decideHold.mockResolvedValue({
      _tag: "Success",
      value: { item: null, detail: "Escalated." },
    });
    const item = recoveryItem({
      status: "needs-you",
      attention: { kind: "review-cap", message: "Reached the limit.", at: failedAt },
    } as Partial<VibeItem>);
    const { unmount } = await render({
      item,
      variant: "banner",
      slotsFull: true,
      swappable: [{ itemId: "item-busy" as VibeItemId, title: "Busy work" }],
    });

    await click(button("Escalate"));
    expect(dialog()?.textContent).toContain("gets more review rounds");
    expect(dialog()?.textContent).toContain(
      "Only the item you pick is paused; other running items carry on. New starts and merges wait until it finishes.",
    );
    const confirm = document.querySelector<HTMLElement>('[data-testid="vibe-hold-confirm"]')!;
    await click(confirm);
    expect(fixture.decideHold).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "Choose which running item to pause.",
    );

    await click(document.querySelector<HTMLElement>('[role="radio"]')!);
    await click(confirm);
    expect(fixture.decideHold.mock.calls[0]?.[0].input).toEqual({
      itemId: "deploy-resolution-1",
      decision: "escalate",
      expectedFailedAt: failedAt,
      replaceItemId: "item-busy",
    });
    await unmount();
  });

  it("says running items carry on when Escalate finds a free slot", async () => {
    const { unmount } = await render({ item: recoveryItem(), variant: "banner" });
    await click(button("Escalate"));
    expect(dialog()?.textContent).toContain(
      "Running items carry on; new starts and merges wait until it finishes.",
    );
    expect(dialog()?.textContent).not.toContain("Pause one");
    await unmount();
  });

  it("offers no Escalate on a capacity hold and words Cancel as removal", async () => {
    const item = recoveryItem({
      deployRecovery: { ...recoveryItem().deployRecovery!, capacityHold: true },
    });
    const { container, unmount } = await render({ item, variant: "panel" });
    expect(labels(container)).toEqual(["Veto hold", "Cancel blocker"]);
    await click(button("Cancel blocker"));
    expect(dialog()?.textContent).toContain("Remove this capacity hold?");
    expect(dialog()?.textContent).toContain("failed deploys stay in Release History");
    await unmount();
  });

  it("explains in the panel, and stays out of the banner, while the hold is running", async () => {
    const item = recoveryItem({ status: "working" });
    const banner = await render({ item, variant: "banner" });
    expect(banner.container.textContent).toBe("");
    await banner.unmount();
    const panel = await render({ item, variant: "panel" });
    expect(panel.container.textContent).toContain("Move it back to Queue first.");
    expect(labels(panel.container)).toEqual([]);
    await panel.unmount();
  });

  it("renders nothing for a recovery that never held the board", async () => {
    const { container, unmount } = await render({
      item: recoveryItem({ mergePriority: false }),
      variant: "panel",
    });
    expect(container.textContent).toBe("");
    await unmount();
  });

  describe("merge-priority holds", () => {
    const since = "2026-12-16T11:00:00.000Z";
    const mergeItem = (overrides: Partial<VibeItem> = {}): VibeItem =>
      ({
        itemId: "merge-blocker-1" as VibeItemId,
        title: "Fix auth race",
        status: "needs-you",
        attention: { kind: "turn-failed", message: "Provider error.", at: since },
        mergePriority: true,
        mergeResolution: {
          source: "release-kickback",
          targetBranch: "main",
          conflictFiles: ["src/auth.ts"],
          reviewedCommit: "0123456789abcdef0123456789abcdef01234567",
          detail: "Resolve the conflict.",
          since,
        },
        ...overrides,
      }) as unknown as VibeItem;

    it("offers the same decisions, worded for a merge, and names the resolution it saw", async () => {
      fixture.decideHold.mockResolvedValue({
        _tag: "Success",
        value: { item: null, detail: "Escalated." },
      });
      const { container, unmount } = await render({ item: mergeItem(), variant: "banner" });
      expect(labels(container)).toEqual(["Escalate", "Veto hold", "Cancel blocker"]);

      await click(button("Escalate"));
      expect(dialog()?.textContent).toContain("Escalate this merge?");
      expect(dialog()?.textContent).toContain("Resumes “Fix auth race”'s merge now");
      expect(dialog()?.textContent).toContain("it does not start the item again");
      await click(document.querySelector<HTMLElement>('[data-testid="vibe-hold-confirm"]')!);
      expect(fixture.decideHold).toHaveBeenCalledWith({
        environmentId,
        input: { itemId: "merge-blocker-1", decision: "escalate", expectedFailedAt: since },
      });
      expect(fixture.toast).toHaveBeenCalledWith({
        type: "success",
        title: "Merge escalated",
        description: "Escalated.",
      });
      await unmount();
    });

    it("words Cancel blocker as leaving the merge priority", async () => {
      const { unmount } = await render({ item: mergeItem(), variant: "panel" });
      await click(button("Cancel blocker"));
      expect(dialog()?.textContent).toContain("stops being a priority merge");
      expect(dialog()?.textContent).toContain("goes through a normal build round");
      expect(dialog()?.textContent).not.toContain("Release History");
      await unmount();
    });

    it("offers only a way back to a build round for a resolution that never held the board", async () => {
      fixture.decideHold.mockResolvedValue({
        _tag: "Success",
        value: { item: null, detail: "Sent back." },
      });
      const item = mergeItem({ mergePriority: false });
      const banner = await render({ item, variant: "banner" });
      expect(banner.container.textContent).toBe("");
      await banner.unmount();
      const working = await render({
        item: mergeItem({ mergePriority: false, status: "working" }),
        variant: "panel",
      });
      expect(working.container.textContent).toBe("");
      await working.unmount();

      const { container, unmount } = await render({ item, variant: "panel" });
      expect(labels(container)).toEqual(["Back to a build round"]);
      await click(button("Back to a build round"));
      expect(dialog()?.textContent).toContain("Return to a build round?");
      expect(dialog()?.textContent).toContain("goes back to a normal build round");
      await click(document.querySelector<HTMLElement>('[data-testid="vibe-hold-confirm"]')!);
      expect(fixture.decideHold.mock.calls[0]?.[0].input).toEqual({
        itemId: "merge-blocker-1",
        decision: "cancel",
        expectedFailedAt: since,
      });
      expect(fixture.toast.mock.calls[0]?.[0].title).toBe("Back to a build round");
      await unmount();
    });

    it("shows a vetoed merge hold with its time and Reinstate", async () => {
      const vetoedAt = "2026-12-16T11:30:00.000Z";
      const item = mergeItem({
        mergePriority: false,
        mergeResolution: { ...mergeItem().mergeResolution!, holdVetoedAt: vetoedAt },
      });
      const { container, unmount } = await render({ item, variant: "panel" });
      expect(container.querySelector("time")?.getAttribute("dateTime")).toBe(vetoedAt);
      expect(labels(container)).toEqual(["Escalate", "Reinstate hold", "Cancel blocker"]);
      await unmount();
    });
  });
});
