// @effect-diagnostics nodeBuiltinImport:off - Test reads static public/offline.html and web-push-worker.js assets directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

const OFFLINE_HTML_PATH = NodePath.resolve(import.meta.dirname, "../../public/offline.html");
const PUSH_WORKER_PATH = NodePath.resolve(import.meta.dirname, "../../public/web-push-worker.js");

function extractInlineScript(html: string): string {
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gu)];
  const bodyScript = matches.at(-1)?.[1];
  if (!bodyScript) throw new Error("Expected inline script in offline.html");
  return bodyScript;
}

function createOfflineHarness(
  fetchImpl: (url: string, init?: { signal?: AbortSignal }) => Promise<{ status: number }>,
) {
  const html = NodeFS.readFileSync(OFFLINE_HTML_PATH, "utf8");
  const script = extractInlineScript(html);

  const windowListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  const buttonListeners = new Set<() => void>();

  const button = {
    disabled: false,
    addEventListener: (_type: string, fn: () => void) => buttonListeners.add(fn),
  };
  const statusText = { textContent: "Reconnecting automatically" };
  let visibilityState: DocumentVisibilityState = "visible";
  const reload = vi.fn();

  const context = NodeVM.createContext({
    AbortController,
    Set,
    Math,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    fetch: fetchImpl,
    location: { reload },
    document: {
      get visibilityState() {
        return visibilityState;
      },
      getElementById: (id: string) =>
        id === "retry" ? button : id === "status-text" ? statusText : null,
      addEventListener: (type: string, fn: () => void) => {
        let set = docListeners.get(type);
        if (!set) {
          set = new Set();
          docListeners.set(type, set);
        }
        set.add(fn);
      },
    },
    addEventListener: (type: string, fn: () => void) => {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
    },
  });

  NodeVM.runInContext(script, context);

  return {
    button,
    statusText,
    reload,
    clickRetry: () => buttonListeners.forEach((fn) => fn()),
    fireWindow: (type: string) => windowListeners.get(type)?.forEach((fn) => fn()),
    setVisible: (next: DocumentVisibilityState) => {
      visibilityState = next;
      docListeners.get("visibilitychange")?.forEach((fn) => fn());
    },
  };
}

describe("offline.html and web-push-worker.js recovery", () => {
  it("bumps OFFLINE_CACHE version so installed PWAs replace the previous offline screen", () => {
    const worker = NodeFS.readFileSync(PUSH_WORKER_PATH, "utf8");
    expect(worker).toContain('const OFFLINE_CACHE = "solla-offline-v2";');
  });

  it("supersedes a pre-suspend hung probe on pageshow/focus/Try again and recovers cleanly", async () => {
    vi.useFakeTimers();
    try {
      const signals: Array<AbortSignal> = [];
      let call = 0;
      const fetchMock = vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
        call += 1;
        if (init?.signal) signals.push(init.signal);
        if (call === 1) {
          // Simulate a fetch frozen across iOS/macOS PWA suspend that never settles unless aborted.
          return new Promise<{ status: number }>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        return Promise.resolve({ status: 200 });
      });

      const h = createOfflineHarness(fetchMock);
      // Kick off the initial scheduled probe (which hangs).
      await vi.advanceTimersByTimeAsync(3000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(h.button.disabled).toBe(true);
      expect(signals[0]?.aborted).toBe(false);

      // Installed PWA wakes via pageshow: must abort the hung probe and reload immediately.
      h.fireWindow("pageshow");
      await vi.advanceTimersByTimeAsync(0);
      expect(signals[0]?.aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(h.reload).toHaveBeenCalledTimes(1);
      expect(h.statusText.textContent).toBe("Connected. Opening…");

      // If reload stalls/aborts, fallback timer re-enables Try again so screen never wedges.
      await vi.advanceTimersByTimeAsync(4000);
      expect(h.button.disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps Try again interactive during a real 502 outage and succeeds once connectivity returns", async () => {
    vi.useFakeTimers();
    try {
      let reachable = false;
      const fetchMock = vi.fn(() => Promise.resolve({ status: reachable ? 200 : 502 }));
      const h = createOfflineHarness(fetchMock);

      h.clickRetry();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.reload).not.toHaveBeenCalled();
      expect(h.button.disabled).toBe(false);
      expect(h.statusText.textContent).toContain("Still can’t connect");

      reachable = true;
      h.clickRetry();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.reload).toHaveBeenCalledTimes(1);
      expect(h.statusText.textContent).toBe("Connected. Opening…");
    } finally {
      vi.useRealTimers();
    }
  });
});
