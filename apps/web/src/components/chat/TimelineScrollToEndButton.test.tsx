// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { TimelineScrollToEndButton } from "./TimelineScrollToEndButton";

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
  vi.unstubAllGlobals();
});

async function renderButton() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onScrollToEnd = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<TimelineScrollToEndButton onScrollToEnd={onScrollToEnd} />));
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  const button = container.querySelector<HTMLButtonElement>('button[aria-label="Scroll to end"]')!;
  const pointer = (type: string, x: number, y: number) =>
    act(() => {
      button.dispatchEvent(
        new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerType: "touch" }),
      );
    });
  const click = (x: number, y: number, detail = 1) =>
    act(() => {
      button.dispatchEvent(
        new MouseEvent("click", { bubbles: true, clientX: x, clientY: y, detail }),
      );
    });
  return { button, onScrollToEnd, pointer, click };
}

it("scrolls to the end on a tap", async () => {
  const { onScrollToEnd, pointer, click } = await renderButton();
  await pointer("pointerdown", 200, 700);
  await pointer("pointermove", 201, 702);
  await pointer("pointerup", 201, 702);
  await click(201, 702);
  expect(onScrollToEnd).toHaveBeenCalledTimes(1);
});

it("ignores a gentle drag that started on the pill, which Safari still reports as a click", async () => {
  const { onScrollToEnd, pointer, click } = await renderButton();
  await pointer("pointerdown", 200, 700);
  await pointer("pointermove", 200, 706);
  await pointer("pointerup", 200, 708);
  await click(200, 708);
  expect(onScrollToEnd).not.toHaveBeenCalled();

  // The next real tap still works.
  await pointer("pointerdown", 200, 700);
  await pointer("pointerup", 200, 700);
  await click(200, 700);
  expect(onScrollToEnd).toHaveBeenCalledTimes(1);
});

it("works from the keyboard, which has no press to measure", async () => {
  const { onScrollToEnd, click } = await renderButton();
  await click(0, 0, 0);
  expect(onScrollToEnd).toHaveBeenCalledTimes(1);
});

it("lets touches through to the chat while the timeline is scrolling", async () => {
  const { button } = await renderButton();
  expect(button.className).toContain("[[data-timeline-scrolling=true]~*_&]:pointer-events-none");
});
