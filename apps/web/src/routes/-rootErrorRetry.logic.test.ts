import { describe, expect, it, vi } from "vite-plus/test";

import { installRootErrorAutoRetry, ROOT_ERROR_RETRY_INTERVAL_MS } from "./-rootErrorRetry.logic";

function makeTargets(visibilityState: DocumentVisibilityState) {
  const windowListeners = new Map<string, Set<() => void>>();
  const documentListeners = new Set<() => void>();
  const testDocument = {
    visibilityState,
    addEventListener: (_type: "visibilitychange", listener: () => void) =>
      documentListeners.add(listener),
    removeEventListener: (_type: "visibilitychange", listener: () => void) =>
      documentListeners.delete(listener),
  };
  const testWindow = {
    addEventListener: (type: "online" | "pageshow" | "focus", listener: () => void) => {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener: (type: "online" | "pageshow" | "focus", listener: () => void) => {
      windowListeners.get(type)?.delete(listener);
    },
    setInterval: (handler: () => void, timeout: number) =>
      globalThis.setInterval(handler, timeout) as unknown as number,
    clearInterval: (id: number) => globalThis.clearInterval(id),
  };
  const fireWindow = (type: "online" | "pageshow" | "focus") => {
    windowListeners.get(type)?.forEach((listener) => listener());
  };
  return {
    testWindow,
    testDocument,
    goOnline: () => fireWindow("online"),
    pageShow: () => fireWindow("pageshow"),
    focus: () => fireWindow("focus"),
    show: () => {
      testDocument.visibilityState = "visible";
      documentListeners.forEach((listener) => listener());
    },
    listenerCount: () =>
      [...windowListeners.values()].reduce((sum, set) => sum + set.size, 0) +
      documentListeners.size,
  };
}

describe("installRootErrorAutoRetry", () => {
  it("retries on its own while the page is on screen, and at once when the connection or PWA resumes", () => {
    vi.useFakeTimers();
    const targets = makeTargets("visible");
    const retry = vi.fn();
    const cleanup = installRootErrorAutoRetry({
      window: targets.testWindow,
      document: targets.testDocument,
      retry,
    });

    vi.advanceTimersByTime(ROOT_ERROR_RETRY_INTERVAL_MS);
    expect(retry).toHaveBeenCalledTimes(1);
    targets.goOnline();
    expect(retry).toHaveBeenCalledTimes(2);
    targets.pageShow();
    expect(retry).toHaveBeenCalledTimes(3);
    targets.focus();
    expect(retry).toHaveBeenCalledTimes(4);

    cleanup();
    vi.advanceTimersByTime(ROOT_ERROR_RETRY_INTERVAL_MS * 3);
    targets.goOnline();
    targets.pageShow();
    targets.focus();
    expect(retry).toHaveBeenCalledTimes(4);
    expect(targets.listenerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("waits for a hidden page to come back instead of retrying in the background", () => {
    vi.useFakeTimers();
    const targets = makeTargets("hidden");
    const retry = vi.fn();
    const cleanup = installRootErrorAutoRetry({
      window: targets.testWindow,
      document: targets.testDocument,
      retry,
    });

    vi.advanceTimersByTime(ROOT_ERROR_RETRY_INTERVAL_MS * 3);
    targets.goOnline();
    targets.pageShow();
    targets.focus();
    expect(retry).not.toHaveBeenCalled();
    targets.show();
    expect(retry).toHaveBeenCalledTimes(1);
    cleanup();
    vi.useRealTimers();
  });
});
