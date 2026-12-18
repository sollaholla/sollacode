// @vitest-environment happy-dom

import { EnvironmentId, VibeItemId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  updatedAt: 0,
  updateItem: vi.fn(async (args: { readonly input: { readonly fastMode?: boolean | null } }) => {
    fixture.updatedAt += 1;
    return {
      _tag: "Success" as const,
      value: {
        fastMode: args.input.fastMode ?? null,
        updatedAt: `2026-12-15T00:00:0${fixture.updatedAt}.000Z`,
      },
    };
  }),
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => fixture.updateItem,
}));

import { VibeBoardFastModeProvider, VibeItemFastModeSection } from "./VibeFastMode";

const ENV_ID = EnvironmentId.make("env-1");
const ITEM_ID = VibeItemId.make("item-1");

async function renderSection(fastMode: boolean | null, boardFast: boolean) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <VibeBoardFastModeProvider value={boardFast}>
        <VibeItemFastModeSection
          environmentId={ENV_ID}
          item={{ itemId: ITEM_ID, fastMode, updatedAt: "2026-12-15T00:00:00.000Z" }}
        />
      </VibeBoardFastModeProvider>,
    );
  });
  const radios = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
  return {
    container,
    radios,
    checked: () => radios().find((radio) => radio.getAttribute("aria-checked") === "true"),
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("VibeItemFastModeSection", () => {
  afterEach(() => fixture.updateItem.mockClear());

  it("names the board's mode on the inherit option and labels the group", async () => {
    const view = await renderSection(null, true);
    try {
      expect(view.radios().map((radio) => radio.textContent)).toEqual([
        "Board default (Fast)",
        "Fast",
        "Standard",
      ]);
      expect(view.checked()?.textContent).toBe("Board default (Fast)");
      const group = view.container.querySelector('[role="radiogroup"]');
      const label = document.getElementById(group?.getAttribute("aria-labelledby") ?? "");
      expect(label?.textContent).toBe("Build & review mode");
      expect(view.container.textContent).toContain("Fast mode skips test runs");
    } finally {
      await view.cleanup();
    }
  });

  it("saves an explicit override and clears it back to the board default", async () => {
    const view = await renderSection(null, false);
    try {
      await act(async () => view.radios()[2]?.click());
      expect(fixture.updateItem).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, fastMode: false },
      });
      await act(async () => view.radios()[1]?.click());
      expect(fixture.updateItem).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, fastMode: true },
      });
      // The saved choice stays selected until the board subscription catches up.
      expect(view.checked()?.textContent).toBe("Fast");
      await act(async () => view.radios()[0]?.click());
      expect(fixture.updateItem).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { itemId: ITEM_ID, fastMode: null },
      });
      expect(view.checked()?.textContent).toBe("Board default (Standard)");
    } finally {
      await view.cleanup();
    }
  });
});
