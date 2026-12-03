// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  useScrollResilientRowPress,
  type RowPressActivationEvent,
} from "./useScrollResilientRowPress";

let root: Root;
let container: HTMLDivElement;

function TestRow(props: {
  readonly disabled?: boolean;
  readonly suppressFallback?: boolean;
  readonly onActivate: (source: "click" | "fallback", metaKey: boolean) => void;
  readonly onNestedButtonClick?: () => void;
}) {
  const press = useScrollResilientRowPress({
    ...(props.disabled !== undefined ? { disabled: props.disabled } : {}),
    shouldSuppressFallback: () => props.suppressFallback === true,
    onFallbackActivate: (event: RowPressActivationEvent) => {
      props.onActivate("fallback", event.metaKey);
    },
  });

  return (
    <div
      role="button"
      tabIndex={0}
      data-testid="row"
      onPointerDown={press.onPointerDown}
      onClick={(event) => {
        if (press.consumeNativeClick(event)) return;
        props.onActivate("click", event.metaKey);
      }}
    >
      <span>Thread title</span>
      <button
        type="button"
        data-testid="nested-btn"
        onClick={(event) => {
          event.stopPropagation();
          props.onNestedButtonClick?.();
        }}
      >
        Action
      </button>
    </div>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useScrollResilientRowPress", () => {
  it("activates on the first press when inertial scroll drops the native click on the row", async () => {
    const activations: Array<{ source: string; metaKey: boolean }> = [];
    await act(async () => {
      root.render(
        <TestRow onActivate={(source, metaKey) => activations.push({ source, metaKey })} />,
      );
    });
    const row = container.querySelector<HTMLElement>('[data-testid="row"]')!;

    // Pointer down hits the row, then inertial scroll moves the row away so
    // pointerup lands on another element (window) and no click fires on the row.
    act(() => {
      row.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          isPrimary: true,
          clientX: 120,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          isPrimary: true,
          clientX: 120,
          clientY: 201,
        }),
      );
    });

    await act(async () => vi.runAllTimersAsync());
    expect(activations).toEqual([{ source: "fallback", metaKey: false }]);
  });

  it("defers to the normal native click without firing twice when stationary", async () => {
    const activations: Array<{ source: string; metaKey: boolean }> = [];
    await act(async () => {
      root.render(
        <TestRow onActivate={(source, metaKey) => activations.push({ source, metaKey })} />,
      );
    });
    const row = container.querySelector<HTMLElement>('[data-testid="row"]')!;

    act(() => {
      row.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          isPrimary: true,
          clientX: 120,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          isPrimary: true,
          clientX: 120,
          clientY: 200,
        }),
      );
      row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await act(async () => vi.runAllTimersAsync());
    expect(activations).toEqual([{ source: "click", metaKey: false }]);
  });

  it("does not activate when the pointer moved more than 10px (drag/scroll/swipe)", async () => {
    const activations: Array<{ source: string; metaKey: boolean }> = [];
    await act(async () => {
      root.render(
        <TestRow onActivate={(source, metaKey) => activations.push({ source, metaKey })} />,
      );
    });
    const row = container.querySelector<HTMLElement>('[data-testid="row"]')!;

    act(() => {
      row.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          isPrimary: true,
          clientX: 120,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          clientX: 120,
          clientY: 224,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          isPrimary: true,
          clientX: 120,
          clientY: 224,
        }),
      );
    });

    await act(async () => vi.runAllTimersAsync());
    expect(activations).toEqual([]);
  });

  it("ignores presses on nested buttons and respects suppression/cancel", async () => {
    const activations: Array<{ source: string; metaKey: boolean }> = [];
    await act(async () => {
      root.render(
        <TestRow onActivate={(source, metaKey) => activations.push({ source, metaKey })} />,
      );
    });
    const nested = container.querySelector<HTMLElement>('[data-testid="nested-btn"]')!;

    act(() => {
      nested.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          isPrimary: true,
          clientX: 120,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          isPrimary: true,
          clientX: 120,
          clientY: 200,
        }),
      );
    });

    await act(async () => vi.runAllTimersAsync());
    expect(activations).toEqual([]);
  });

  it("preserves modifier keys on fallback activation and suppresses late duplicate clicks", async () => {
    const activations: Array<{ source: string; metaKey: boolean }> = [];
    await act(async () => {
      root.render(
        <TestRow onActivate={(source, metaKey) => activations.push({ source, metaKey })} />,
      );
    });
    const row = container.querySelector<HTMLElement>('[data-testid="row"]')!;

    act(() => {
      row.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          isPrimary: true,
          metaKey: true,
          clientX: 120,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          isPrimary: true,
          metaKey: true,
          clientX: 120,
          clientY: 200,
        }),
      );
    });

    await act(async () => vi.runAllTimersAsync());
    act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true }));
    });
    expect(activations).toEqual([{ source: "fallback", metaKey: true }]);
  });
});
