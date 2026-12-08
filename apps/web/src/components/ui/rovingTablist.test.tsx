// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { handleRovingTabListKeyDown } from "./rovingTablist";

const HORIZONTAL_TABS = ["console", "network", "storage"] as const;
const VERTICAL_TABS = ["files", "search", "git"] as const;

function DemoTabList(props: { readonly orientation: "horizontal" | "vertical" }) {
  const tabs = props.orientation === "vertical" ? VERTICAL_TABS : HORIZONTAL_TABS;
  const [active, setActive] = useState<string>(tabs[0]);
  return (
    <div
      role="tablist"
      aria-orientation={props.orientation === "vertical" ? "vertical" : undefined}
    >
      {tabs.map((tab) => (
        <button
          key={tab}
          type="button"
          role="tab"
          tabIndex={active === tab ? 0 : -1}
          aria-selected={active === tab}
          onKeyDown={(event) =>
            handleRovingTabListKeyDown({
              event,
              tabs,
              currentTab: active,
              orientation: props.orientation,
              onSelect: setActive,
            })
          }
          onClick={() => setActive(tab)}
        >
          {tab}
        </button>
      ))}
    </div>
  );
}

describe("handleRovingTabListKeyDown", () => {
  beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
  afterEach(() => vi.unstubAllGlobals());

  it("moves selection and focus across horizontal tabs with ArrowRight, ArrowLeft, Home, and End", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<DemoTabList orientation="horizontal" />));
      const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      tabs()[0]!.focus();

      await act(async () => {
        tabs()[0]!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
        );
      });
      expect(tabs()[1]!.getAttribute("aria-selected")).toBe("true");
      expect(tabs()[1]!.tabIndex).toBe(0);
      expect(tabs()[0]!.tabIndex).toBe(-1);
      expect(document.activeElement).toBe(tabs()[1]);

      await act(async () => {
        tabs()[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      });
      expect(tabs()[2]!.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(tabs()[2]);

      await act(async () => {
        tabs()[2]!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
        );
      });
      expect(tabs()[0]!.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(tabs()[0]);

      await act(async () => {
        tabs()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      });
      expect(tabs()[2]!.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(tabs()[2]);

      await act(async () => {
        tabs()[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      });
      expect(tabs()[0]!.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(tabs()[0]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("moves selection and focus across vertical tabs with ArrowDown and ArrowUp", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<DemoTabList orientation="vertical" />));
      const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      tabs()[0]!.focus();

      await act(async () => {
        tabs()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      });
      expect(tabs()[1]!.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(tabs()[1]);

      await act(async () => {
        tabs()[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      });
      expect(tabs()[0]!.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(tabs()[0]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("does not invoke onSelect when Home or End stays on the already-selected boundary tab", async () => {
    const onSelect = vi.fn();
    function BoundaryList(props: { readonly current: (typeof VERTICAL_TABS)[number] }) {
      return (
        <div role="tablist" aria-orientation="vertical">
          {VERTICAL_TABS.map((tab) => (
            <button
              key={tab}
              type="button"
              role="tab"
              tabIndex={props.current === tab ? 0 : -1}
              aria-selected={props.current === tab}
              onKeyDown={(event) =>
                handleRovingTabListKeyDown({
                  event,
                  tabs: VERTICAL_TABS,
                  currentTab: props.current,
                  orientation: "vertical",
                  onSelect,
                })
              }
            >
              {tab}
            </button>
          ))}
        </div>
      );
    }

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<BoundaryList current="files" />));
      const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      tabs()[0]!.focus();

      const homeEvent = new KeyboardEvent("keydown", {
        key: "Home",
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        tabs()[0]!.dispatchEvent(homeEvent);
      });
      expect(homeEvent.defaultPrevented).toBe(true);
      expect(onSelect).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(tabs()[0]);

      await act(async () => root.render(<BoundaryList current="git" />));
      tabs()[2]!.focus();
      const endEvent = new KeyboardEvent("keydown", {
        key: "End",
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        tabs()[2]!.dispatchEvent(endEvent);
      });
      expect(endEvent.defaultPrevented).toBe(true);
      expect(onSelect).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(tabs()[2]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
