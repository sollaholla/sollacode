// @vitest-environment happy-dom

import { EnvironmentId, VibeItemId, type VibeItem } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

type Saved = { readonly skipReview?: boolean; readonly updatedAt: string };

const fixture = vi.hoisted(() => ({
  updateItem: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.updateItem }));
vi.mock("../ui/toast", () => ({ toastManager: { add: fixture.toast } }));

import {
  VibeItemSkipReviewSection,
  canEditVibeSkipReview,
  showsVibeSkipReviewBadge,
} from "./VibeSkipReview";

const ENV_ID = EnvironmentId.make("env-1");
const ITEM_ID = VibeItemId.make("item-1");

function saves(updatedAt: string) {
  fixture.updateItem.mockImplementation(
    async (args: { readonly input: { readonly skipReview: boolean } }) => ({
      _tag: "Success" as const,
      value: {
        ...(args.input.skipReview ? { skipReview: true } : {}),
        updatedAt,
      } satisfies Saved,
    }),
  );
}

async function renderSection(
  item: Partial<Pick<VibeItem, "status" | "skipReview" | "updatedAt">> = {},
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (fields: typeof item) =>
    act(async () =>
      root.render(
        <VibeItemSkipReviewSection
          environmentId={ENV_ID}
          item={{
            itemId: ITEM_ID,
            status: "queued",
            updatedAt: "2026-12-27T00:00:00.000Z",
            ...fields,
          }}
        />,
      ),
    );
  await render(item);
  const control = () => container.querySelector<HTMLElement>('[role="switch"]')!;
  return {
    container,
    render,
    control,
    on: () => control().getAttribute("aria-checked") === "true",
    disabled: () =>
      control().getAttribute("aria-disabled") === "true" || control().hasAttribute("disabled"),
    toggle: () => act(async () => control().click()),
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("VibeItemSkipReviewSection", () => {
  afterEach(() => {
    fixture.updateItem.mockReset();
    fixture.toast.mockClear();
  });

  it("names and explains the switch, and saves it on and off", async () => {
    saves("2026-12-27T00:00:01.000Z");
    const view = await renderSection();
    try {
      const control = view.control();
      expect(view.container.querySelector("label")?.textContent).toBe("Skip review");
      expect(
        document.getElementById(control.getAttribute("aria-describedby") ?? "")?.textContent,
      ).toContain("straight to Staged");
      expect(view.on()).toBe(false);
      expect(view.disabled()).toBe(false);

      await view.toggle();
      expect(fixture.updateItem).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, skipReview: true },
      });
      expect(view.on()).toBe(true);

      await view.toggle();
      expect(fixture.updateItem).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, skipReview: false },
      });
      expect(view.on()).toBe(false);

      await view.render({
        skipReview: true,
        updatedAt: "2026-12-27T00:00:05.000Z",
      });
      expect(view.on()).toBe(true);
    } finally {
      await view.cleanup();
    }
  });

  it("returns to the saved choice and shows an error toast when saving fails", async () => {
    fixture.updateItem.mockResolvedValue({ _tag: "Failure" });
    const view = await renderSection({ skipReview: true });
    try {
      await view.toggle();
      expect(view.on()).toBe(true);
      expect(fixture.toast).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
    } finally {
      await view.cleanup();
    }
  });

  it("locks the switch when the item is merging or done and stays editable while reviewing", async () => {
    saves("2026-12-27T00:00:01.000Z");
    const view = await renderSection({ status: "reviewing" });
    try {
      expect(view.disabled()).toBe(false);
      expect(view.container.textContent).toContain("current review round finishes");

      await view.render({ status: "merging", skipReview: true });
      expect(view.disabled()).toBe(true);
      await view.toggle();
      expect(fixture.updateItem).not.toHaveBeenCalled();

      await view.render({ status: "done", skipReview: true });
      expect(view.disabled()).toBe(true);
    } finally {
      await view.cleanup();
    }
  });
});

describe("VibeSkipReview helpers", () => {
  it("shows the badge only on non-done tickets with skipReview enabled", () => {
    expect(showsVibeSkipReviewBadge({ status: "queued", skipReview: true })).toBe(true);
    expect(showsVibeSkipReviewBadge({ status: "ready-to-release", skipReview: true })).toBe(true);
    expect(showsVibeSkipReviewBadge({ status: "done", skipReview: true })).toBe(false);
    expect(showsVibeSkipReviewBadge({ status: "queued" })).toBe(false);
  });

  it("allows editing only when status is not merging or done", () => {
    expect(canEditVibeSkipReview("queued")).toBe(true);
    expect(canEditVibeSkipReview("working")).toBe(true);
    expect(canEditVibeSkipReview("reviewing")).toBe(true);
    expect(canEditVibeSkipReview("ready-to-release")).toBe(true);
    expect(canEditVibeSkipReview("needs-you")).toBe(true);
    expect(canEditVibeSkipReview("merging")).toBe(false);
    expect(canEditVibeSkipReview("done")).toBe(false);
  });
});
