// @vitest-environment happy-dom

import { EnvironmentId, VibeItemId, type VibeItem } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

type Saved = { readonly priorityResourceAllocation: boolean; readonly updatedAt: string };

const fixture = vi.hoisted(() => ({
  updateItem: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.updateItem }));
vi.mock("../ui/toast", () => ({ toastManager: { add: fixture.toast } }));

import {
  VibeItemPriorityAllocationSection,
  showsVibePriorityAllocationBadge,
} from "./VibePriorityAllocation";

const ENV_ID = EnvironmentId.make("env-1");
const ITEM_ID = VibeItemId.make("item-1");
const prioritySchedule = {
  kind: "once",
  timezone: "UTC",
  runAt: "2026-12-30T09:00:00.000Z",
  priority: true,
} as const;

function saves(updatedAt: string) {
  fixture.updateItem.mockImplementation(
    async (args: { readonly input: { readonly priorityResourceAllocation: boolean } }) => ({
      _tag: "Success" as const,
      value: {
        priorityResourceAllocation: args.input.priorityResourceAllocation,
        updatedAt,
      } satisfies Saved,
    }),
  );
}

async function renderSection(
  item: Partial<Pick<VibeItem, "priorityResourceAllocation" | "schedule">> = {},
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (fields: typeof item & { readonly updatedAt?: string }) =>
    act(async () =>
      root.render(
        <VibeItemPriorityAllocationSection
          environmentId={ENV_ID}
          item={{ itemId: ITEM_ID, updatedAt: "2026-12-26T00:00:00.000Z", ...fields }}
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
    toggle: () => act(async () => control().click()),
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("VibeItemPriorityAllocationSection", () => {
  afterEach(() => {
    fixture.updateItem.mockReset();
    fixture.toast.mockClear();
  });

  it("names and explains the switch, and saves it on and off", async () => {
    saves("2026-12-26T00:00:01.000Z");
    const view = await renderSection();
    try {
      const control = view.control();
      expect(view.container.querySelector("label")?.textContent).toBe(
        "Priority resource allocation",
      );
      expect(
        document.getElementById(control.getAttribute("aria-describedby") ?? "")?.textContent,
      ).toContain("ahead of ordinary tickets");
      expect(view.on()).toBe(false);

      await view.toggle();
      expect(fixture.updateItem).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, priorityResourceAllocation: true },
      });
      // The saved choice stays on until the board subscription catches up.
      expect(view.on()).toBe(true);

      await view.toggle();
      expect(fixture.updateItem).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, priorityResourceAllocation: false },
      });
      expect(view.on()).toBe(false);

      // A newer change from somewhere else replaces the choice made here.
      await view.render({
        priorityResourceAllocation: true,
        updatedAt: "2026-12-26T00:00:05.000Z",
      });
      expect(view.on()).toBe(true);
    } finally {
      await view.cleanup();
    }
  });

  it("returns to the saved choice and says so when the change fails", async () => {
    fixture.updateItem.mockResolvedValue({ _tag: "Failure" });
    const view = await renderSection({ priorityResourceAllocation: true });
    try {
      await view.toggle();
      expect(view.on()).toBe(true);
      expect(fixture.toast).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
    } finally {
      await view.cleanup();
    }
  });

  it("shows when a priority schedule grants it, and still toggles the ticket's own flag", async () => {
    saves("2026-12-26T00:00:01.000Z");
    const view = await renderSection({ schedule: prioritySchedule });
    try {
      expect(view.on()).toBe(false);
      expect(view.container.textContent).toContain("By schedule");
      expect(view.container.textContent).toContain("schedule grants this once a run is due");
      await view.toggle();
      expect(view.on()).toBe(true);
      expect(view.container.textContent).toContain(
        "grants this too once a run is due, even with the switch off",
      );
    } finally {
      await view.cleanup();
    }
  });
});

describe("showsVibePriorityAllocationBadge", () => {
  it("marks open tickets that go first, unless the schedule chip already says so", () => {
    const own = { status: "queued", priorityResourceAllocation: true } as const;
    const scheduled = { status: "working", schedule: prioritySchedule } as const;
    expect(showsVibePriorityAllocationBadge(own, false)).toBe(true);
    expect(showsVibePriorityAllocationBadge({ ...own, status: "done" }, false)).toBe(false);
    expect(showsVibePriorityAllocationBadge({ status: "queued" }, false)).toBe(false);
    expect(showsVibePriorityAllocationBadge(scheduled, true)).toBe(false);
    // The schedule has no chip on the card, such as a one-time run started early.
    expect(showsVibePriorityAllocationBadge(scheduled, false)).toBe(true);
  });
});
