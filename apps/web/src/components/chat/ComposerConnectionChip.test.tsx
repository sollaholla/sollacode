// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { CONNECTION_CHIP_SHOW_AFTER_MS, useConnectionChipShown } from "./ComposerConnectionChip";

describe("connection chip timing", () => {
  let shown = false;
  let root: ReturnType<typeof createRoot>;

  function Probe(props: { readonly unavailable: boolean; readonly needsAction: boolean }) {
    shown = useConnectionChipShown(props.unavailable, props.needsAction);
    return null;
  }

  const render = async (unavailable: boolean, needsAction = false) => {
    await act(async () => {
      root.render(<Probe unavailable={unavailable} needsAction={needsAction} />);
    });
  };
  const wait = async (ms: number) => {
    await act(async () => {
      vi.advanceTimersByTime(ms);
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(document.createElement("div"));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("stays hidden through a short reconnect", async () => {
    await render(true);
    expect(shown).toBe(false);
    await wait(CONNECTION_CHIP_SHOW_AFTER_MS - 100);
    await render(false);
    expect(shown).toBe(false);
    // Down again: the wait starts over rather than carrying the earlier one.
    await render(true);
    await wait(CONNECTION_CHIP_SHOW_AFTER_MS - 100);
    expect(shown).toBe(false);
  });

  it("shows once the connection has been down a while, and leaves when it is back", async () => {
    await render(true);
    await wait(CONNECTION_CHIP_SHOW_AFTER_MS);
    expect(shown).toBe(true);
    await render(false);
    expect(shown).toBe(false);
  });

  it("shows at once when the connection gave up and needs the person", async () => {
    await render(true, true);
    expect(shown).toBe(true);
  });
});
