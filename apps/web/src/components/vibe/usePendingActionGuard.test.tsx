// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { usePendingActionGuard } from "./usePendingActionGuard";

describe("usePendingActionGuard", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("synchronously blocks duplicate triggers for the same key until the in-flight promise settles", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    let guardApi!: ReturnType<typeof usePendingActionGuard>;
    function Harness() {
      guardApi = usePendingActionGuard();
      return (
        <div>
          <span data-testid="save-pending">{String(guardApi.isPending("save"))}</span>
          <span data-testid="other-pending">{String(guardApi.isPending("other"))}</span>
          <span data-testid="any-pending">{String(guardApi.hasAnyPending)}</span>
        </div>
      );
    }

    try {
      await act(async () => {
        root.render(<Harness />);
      });
      expect(container.querySelector('[data-testid="save-pending"]')?.textContent).toBe("false");
      expect(container.querySelector('[data-testid="any-pending"]')?.textContent).toBe("false");

      let resolveFirst!: (value: string) => void;
      const firstWork = vi.fn(
        () =>
          new Promise<string>((resolve) => {
            resolveFirst = resolve;
          }),
      );
      const duplicateWork = vi.fn(async () => "dup");
      const otherWork = vi.fn(async () => "other-ok");

      // Fire two rapid triggers for the same key synchronously before React re-renders.
      let p1!: Promise<string | undefined>;
      let p2!: Promise<string | undefined>;
      let pOther!: Promise<string | undefined>;
      await act(async () => {
        p1 = guardApi.run("save", firstWork);
        p2 = guardApi.run("save", duplicateWork);
        pOther = guardApi.run("other", otherWork);
      });

      expect(await p2).toBeUndefined();
      expect(await pOther).toBe("other-ok");
      expect(firstWork).toHaveBeenCalledTimes(1);
      expect(duplicateWork).not.toHaveBeenCalled();
      expect(otherWork).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-testid="save-pending"]')?.textContent).toBe("true");
      expect(container.querySelector('[data-testid="other-pending"]')?.textContent).toBe("false");
      expect(container.querySelector('[data-testid="any-pending"]')?.textContent).toBe("true");

      await act(async () => {
        resolveFirst("first-ok");
        await p1;
      });

      expect(await p1).toBe("first-ok");
      expect(container.querySelector('[data-testid="save-pending"]')?.textContent).toBe("false");
      expect(container.querySelector('[data-testid="any-pending"]')?.textContent).toBe("false");

      // After failure, the lock must also release cleanly so retry is allowed.
      const failingWork = vi.fn(async () => {
        throw new Error("boom");
      });
      await expect(
        act(async () => {
          await guardApi.run("save", failingWork);
        }),
      ).rejects.toThrow("boom");
      expect(container.querySelector('[data-testid="save-pending"]')?.textContent).toBe("false");

      const retryWork = vi.fn(async () => "retry-ok");
      let retryResult: string | undefined;
      await act(async () => {
        retryResult = await guardApi.run("save", retryWork);
      });
      expect(retryResult).toBe("retry-ok");
      expect(retryWork).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
