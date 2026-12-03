// @vitest-environment happy-dom
import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { CONNECTION_LOSS_SHOW_AFTER_MS, useConnectionLossShown } from "./useConnectionLossShown";

type Connection = Pick<EnvironmentConnectionPresentation, "phase" | "lostConnectionAt">;

describe("useConnectionLossShown", () => {
  let shown = false;
  let root: ReturnType<typeof createRoot>;

  function Probe(props: { readonly connection: Connection | null }) {
    shown = useConnectionLossShown(props.connection);
    return null;
  }

  const render = async (connection: Connection | null) => {
    await act(async () => {
      root.render(<Probe connection={connection} />);
    });
  };
  const remount = async (connection: Connection | null) => {
    await act(async () => root.unmount());
    root = createRoot(document.createElement("div"));
    await render(connection);
  };
  const wait = async (ms: number) => {
    await act(async () => {
      vi.advanceTimersByTime(ms);
    });
  };
  const lostNow = (): Connection => ({ phase: "reconnecting", lostConnectionAt: Date.now() });

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00.000Z") });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(document.createElement("div"));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reads a brief reconnect of a live connection as reachable", async () => {
    await render({ phase: "connected" });
    expect(shown).toBe(false);
    const lost = lostNow();
    await render(lost);
    await wait(CONNECTION_LOSS_SHOW_AFTER_MS - 100);
    expect(shown).toBe(false);
    await render({ phase: "connected" });
    expect(shown).toBe(false);
  });

  it("shows a reconnect that keeps failing, and clears when it is back", async () => {
    const lost = lostNow();
    await render(lost);
    await wait(CONNECTION_LOSS_SHOW_AFTER_MS / 2);
    // A later attempt keeps the original loss time.
    await render({ ...lost, phase: "connecting" });
    await wait(CONNECTION_LOSS_SHOW_AFTER_MS / 2);
    expect(shown).toBe(true);
    await render({ phase: "connected" });
    expect(shown).toBe(false);
  });

  it("times the wait from the loss, so a row mounted mid-outage shows it at once", async () => {
    const lost = lostNow();
    await wait(CONNECTION_LOSS_SHOW_AFTER_MS + 500);
    await remount(lost);
    expect(shown).toBe(true);
  });

  it("shows a first connection attempt, offline and failed environments at once", async () => {
    await render({ phase: "connecting" });
    expect(shown).toBe(true);
    await render({ phase: "offline" });
    expect(shown).toBe(true);
    await render({ phase: "error" });
    expect(shown).toBe(true);
    await render({ phase: "available" });
    expect(shown).toBe(true);
  });

  it("treats an unknown environment as reachable", async () => {
    await render(null);
    expect(shown).toBe(false);
  });
});
