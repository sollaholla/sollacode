// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const memoryStorage = vi.hoisted(() => {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key) {
      return map.get(key) ?? null;
    },
    key(index) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key) {
      map.delete(key);
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
  };
  Object.defineProperty(window, "localStorage", {
    value: storage,
    configurable: true,
  });
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
  });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return storage;
});

import { useResizableWidth } from "./useResizableWidth";

function TestHarness(props: {
  storageKey?: string | undefined;
  persistedWidth?: number | undefined;
  onWidthCommit?: ((width: number) => void) | undefined;
  defaultWidth?: number | undefined;
  minWidth?: number | undefined;
  maxWidth?: number | undefined;
}) {
  const { width, handlers } = useResizableWidth({
    storageKey: props.storageKey,
    persistedWidth: props.persistedWidth,
    onWidthCommit: props.onWidthCommit,
    defaultWidth: props.defaultWidth ?? 540,
    minWidth: props.minWidth ?? 360,
    maxWidth: props.maxWidth ?? 1200,
    edge: "left",
  });
  return (
    <div data-testid="panel" data-width={width}>
      <div data-testid="handle" {...handlers} />
    </div>
  );
}

describe("useResizableWidth", () => {
  afterEach(() => {
    memoryStorage.clear();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("isolates externally persisted widths from legacy global localStorage and commits on drag end", async () => {
    memoryStorage.setItem("t3code:preview-panel-width", JSON.stringify(960));
    const onCommitA = vi.fn();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <TestHarness
          storageKey="t3code:preview-panel-width"
          persistedWidth={undefined}
          onWidthCommit={onCommitA}
        />,
      );
    });

    const panel = container.querySelector<HTMLElement>("[data-testid='panel']")!;
    expect(panel.dataset.width).toBe("540");

    await act(async () => {
      root.render(
        <TestHarness
          storageKey="t3code:preview-panel-width"
          persistedWidth={800}
          onWidthCommit={onCommitA}
        />,
      );
    });
    expect(panel.dataset.width).toBe("800");

    const handle = container.querySelector<HTMLElement>("[data-testid='handle']")!;
    handle.setPointerCapture = vi.fn();
    handle.hasPointerCapture = vi.fn(() => true);
    handle.releasePointerCapture = vi.fn();

    await act(async () => {
      handle.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: 600 }),
      );
      handle.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 480 }),
      );
      handle.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, pointerId: 1, clientX: 480 }),
      );
    });

    expect(onCommitA).toHaveBeenCalledTimes(1);
    expect(onCommitA).toHaveBeenCalledWith(920);
    // Global localStorage key must remain untouched in per-thread controlled mode.
    expect(memoryStorage.getItem("t3code:preview-panel-width")).toBe(JSON.stringify(960));

    // Cancelling a drag reverts without committing.
    await act(async () => {
      handle.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 2, clientX: 600 }),
      );
      handle.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, pointerId: 2, clientX: 400 }),
      );
      handle.dispatchEvent(
        new PointerEvent("pointercancel", { bubbles: true, pointerId: 2, clientX: 400 }),
      );
    });

    expect(onCommitA).toHaveBeenCalledTimes(1);
    expect(panel.dataset.width).toBe("800");

    await act(async () => {
      root.unmount();
    });
  });

  it("still reads and writes storageKey in standalone uncontrolled mode", async () => {
    memoryStorage.setItem("t3code:standalone-width", JSON.stringify(700));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<TestHarness storageKey="t3code:standalone-width" />);
    });

    const panel = container.querySelector<HTMLElement>("[data-testid='panel']")!;
    expect(panel.dataset.width).toBe("700");

    const handle = container.querySelector<HTMLElement>("[data-testid='handle']")!;
    handle.setPointerCapture = vi.fn();
    handle.hasPointerCapture = vi.fn(() => true);
    handle.releasePointerCapture = vi.fn();

    await act(async () => {
      handle.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 3, clientX: 500 }),
      );
      handle.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, pointerId: 3, clientX: 420 }),
      );
      handle.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, pointerId: 3, clientX: 420 }),
      );
    });

    expect(panel.dataset.width).toBe("780");
    expect(memoryStorage.getItem("t3code:standalone-width")).toBe(JSON.stringify(780));

    await act(async () => {
      root.unmount();
    });
  });
});
