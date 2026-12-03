// @vitest-environment happy-dom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { ComposerCommandMenu, type ComposerCommandItem } from "./ComposerCommandMenu";

const { canHover } = vi.hoisted(() => ({ canHover: { current: true } }));
vi.mock("../../hooks/useMediaQuery", () => ({ useMediaQuery: () => canHover.current }));
vi.mock("./ComposerTabThumbnail", () => ({
  ComposerTabThumbnail: ({ tabId }: { tabId: string }) => <div data-thumbnail={tabId} />,
}));

const tab = {
  id: "tab:first",
  type: "tab",
  label: "Example",
  description: "Browser tab",
  reference: { kind: "tab", id: "first", threadId: "thread-1", environmentId: null },
} satisfies ComposerCommandItem;

Element.prototype.getAnimations ??= () => [];

afterEach(() => vi.unstubAllGlobals());

it.each([true, false])(
  "only shows a pointer-following preview for a hovered tab when mouse hover is supported (%s)",
  async (hasMouse) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    canHover.current = hasMouse;
    const element = document.createElement("div");
    document.body.appendChild(element);
    const root = createRoot(element);
    const onSelect = vi.fn();

    try {
      await act(async () =>
        root.render(
          <ComposerCommandMenu
            environmentId={EnvironmentId.make("env-1")}
            items={[tab]}
            activeItemId={tab.id}
            resolvedTheme="dark"
            triggerKind="path"
            isLoading={false}
            onHighlightedItemChange={vi.fn()}
            onSelect={onSelect}
          />,
        ),
      );
      const row = element.querySelector<HTMLElement>("[data-composer-item-id]")!;
      expect(element.querySelector("[data-thumbnail]")).toBeNull();
      const movePointer = (pointerType: string, clientX: number) =>
        act(async () => {
          row.dispatchEvent(
            new PointerEvent("pointermove", { bubbles: true, pointerType, clientX, clientY: 60 }),
          );
        });

      await movePointer("touch", 60);
      expect(element.querySelector("[data-thumbnail]")).toBeNull();

      await movePointer("mouse", 60);
      const preview = element.querySelector("[data-thumbnail]");
      if (!hasMouse) {
        expect(preview).toBeNull();
        return;
      }
      expect(preview?.getAttribute("data-thumbnail")).toBe("first");
      const popup = preview?.parentElement;
      expect(popup?.style.left).toBe("72px");
      expect(popup?.classList.contains("pointer-events-none")).toBe(true);
      expect(row.closest("[data-slot=command-list]")?.contains(popup ?? null)).toBe(false);
      await movePointer("mouse", 120);
      expect(popup?.style.left).toBe("132px");
      expect(element.querySelector("[data-thumbnail]")).toBe(preview);
      expect(onSelect).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      element.remove();
    }
  },
);
