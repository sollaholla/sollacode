// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { TOUCH_LONG_PRESS_MS, useTouchLongPress } from "./useTouchLongPress";

let container: HTMLDivElement;
let root: Root;
const opened: Array<{ x: number; y: number }> = [];
const activated = vi.fn();

/** A tab: its own click activates it, and its menu opens from a right-click or a held finger. */
function Tab() {
  const longPress = useTouchLongPress((point) => opened.push(point));
  return (
    <div
      data-testid="tab"
      onPointerDown={longPress.onPointerDown}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}
      onPointerCancel={longPress.onPointerCancel}
      onKeyDownCapture={longPress.onKeyDownCapture}
      onClickCapture={longPress.onClickCapture}
      onContextMenu={(event) => {
        event.preventDefault();
        if (longPress.claimContextMenu()) return;
        opened.push({ x: event.clientX, y: event.clientY });
      }}
    >
      <button type="button" onClick={activated}>
        Tab
      </button>
    </div>
  );
}

const tab = () => container.querySelector('[data-testid="tab"]')!;
const button = () => container.querySelector("button")!;
const pointer = (type: string, pointerType: string, x = 20, y = 10) =>
  act(() => {
    button().dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType, clientX: x, clientY: y }),
    );
  });

describe("useTouchLongPress", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => root.render(<Tab />));
    opened.length = 0;
    activated.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("opens the menu where a finger is held, and the lift does not also activate", () => {
    pointer("pointerdown", "touch", 30, 12);
    act(() => vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS - 1));
    expect(opened).toEqual([]);
    act(() => vi.advanceTimersByTime(1));
    expect(opened).toEqual([{ x: 30, y: 12 }]);

    pointer("pointerup", "touch", 30, 12);
    act(() => button().click());
    expect(activated).not.toHaveBeenCalled();
    // The next plain tap activates as usual.
    pointer("pointerdown", "touch");
    pointer("pointerup", "touch");
    act(() => button().click());
    expect(activated).toHaveBeenCalledTimes(1);
  });

  it("lets the keyboard activate when a menu's backdrop took the click that ended the hold", () => {
    pointer("pointerdown", "touch");
    act(() => vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS));
    act(() => {
      button().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      button().click();
    });
    expect(activated).toHaveBeenCalledTimes(1);
  });

  it("lets a swipe scroll instead, and a quick tap activate", () => {
    pointer("pointerdown", "touch", 20, 10);
    pointer("pointermove", "touch", 60, 10);
    act(() => vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS));
    expect(opened).toEqual([]);

    pointer("pointerdown", "touch");
    pointer("pointerup", "touch");
    act(() => vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS));
    act(() => button().click());
    expect(opened).toEqual([]);
    expect(activated).toHaveBeenCalledTimes(1);
  });

  it("opens one menu when Android also sends its own contextmenu", () => {
    pointer("pointerdown", "touch", 30, 12);
    act(() => vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS));
    act(() => {
      tab().dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, clientX: 31, clientY: 13 }),
      );
    });
    expect(opened).toEqual([{ x: 30, y: 12 }]);
  });

  it("leaves the mouse to its own right-click", () => {
    pointer("pointerdown", "mouse");
    act(() => vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS * 2));
    expect(opened).toEqual([]);
    act(() => {
      tab().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 5, clientY: 6 }));
    });
    expect(opened).toEqual([{ x: 5, y: 6 }]);
  });

  it("cancels a sidebar row swipe when a long press opens the context menu", async () => {
    const { useSidebarRowSwipe } = await import("../components/useSidebarRowSwipe");
    const committed: string[] = [];
    function SwipeableRow() {
      const swipe = useSidebarRowSwipe<"settle">({
        enabled: true,
        resolveAction: () => "settle",
        onCommit: (action) => committed.push(action),
      });
      const longPress = useTouchLongPress((point) => {
        swipe.cancel();
        opened.push(point);
      });
      return (
        <div
          data-testid="swipe-row"
          onPointerDown={(event) => {
            swipe.handlers.onPointerDown(event);
            longPress.onPointerDown(event);
          }}
          onPointerMove={(event) => {
            longPress.onPointerMove(event);
            swipe.handlers.onPointerMove(event);
          }}
          onPointerUp={(event) => {
            longPress.onPointerUp();
            swipe.handlers.onPointerUp(event);
          }}
          onPointerCancel={(event) => {
            longPress.onPointerCancel();
            swipe.handlers.onPointerCancel(event);
          }}
          onClickCapture={longPress.onClickCapture}
          onClick={activated}
        />
      );
    }

    act(() => root.render(<SwipeableRow />));
    const row = container.querySelector('[data-testid="swipe-row"]')!;
    act(() => {
      row.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          pointerType: "touch",
          clientX: 40,
          clientY: 20,
        }),
      );
    });
    act(() => vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS));
    expect(opened).toEqual([{ x: 40, y: 20 }]);

    // Even if the finger drifts sideways while lifting after the menu opened,
    // the cancelled swipe must not commit and the lift must not open the chat.
    act(() => {
      row.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          pointerType: "touch",
          clientX: 200,
          clientY: 20,
        }),
      );
      row.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 1,
          pointerType: "touch",
          clientX: 200,
          clientY: 20,
        }),
      );
      (row as HTMLElement).click();
    });
    expect(committed).toEqual([]);
    expect(activated).not.toHaveBeenCalled();
  });
});
