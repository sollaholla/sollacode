// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { STARTUP_AUTO_RESUME_STALL_MS } from "../StartupResumeCoordinator.logic";
import { useStartupAutoResumeStalled } from "./useChatViewTimers";

describe("useStartupAutoResumeStalled", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("flips once at the stall deadline without intermediate periodic re-renders", () => {
    let renders = 0;
    let latestStalled = false;

    function Probe({ startedAt }: { readonly startedAt: string | null }) {
      renders += 1;
      latestStalled = useStartupAutoResumeStalled(startedAt);
      return <span>{String(latestStalled)}</span>;
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const startedAt = new Date().toISOString();

    act(() => {
      root.render(<Probe startedAt={startedAt} />);
    });
    const initialRenders = renders;
    expect(latestStalled).toBe(false);

    // Advance well past multiple 5s windows (up to 85s): zero extra renders.
    act(() => {
      vi.advanceTimersByTime(STARTUP_AUTO_RESUME_STALL_MS - 5_000);
    });
    expect(renders).toBe(initialRenders);
    expect(latestStalled).toBe(false);

    // Cross the exact 90s stall deadline: flips cleanly in a single render.
    act(() => {
      vi.advanceTimersByTime(5_010);
    });
    expect(latestStalled).toBe(true);
    expect(renders).toBe(initialRenders + 1);

    act(() => {
      root.unmount();
    });
    host.remove();
  });
});
