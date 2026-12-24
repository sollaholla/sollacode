import source from "../../public/web-push-worker.js?raw";
import * as NodeVM from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

const origin = "https://my-host.ts.net";
interface OfflineEnv {
  readonly fetch?: (request: unknown) => Promise<unknown>;
  readonly caches?: unknown;
}

function worker(
  windows: unknown[] = [],
  notifications?: ReadonlyArray<{ data?: unknown }>,
  env: OfflineEnv = {},
) {
  const handlers = new Map<string, (event: unknown) => void>();
  const showNotification = vi.fn().mockResolvedValue(undefined);
  const shown = { close: vi.fn() };
  const getNotifications = vi.fn().mockResolvedValue(notifications ?? [shown]);
  const openWindow = vi.fn().mockResolvedValue({});
  const timers: Array<{ readonly ms: number; readonly run: () => void }> = [];
  NodeVM.runInNewContext(source, {
    URL,
    // A worker resolves relative URLs against its own origin; Node needs it said.
    Request: class extends Request {
      constructor(input: string, init?: RequestInit) {
        super(new URL(input, origin), init);
      }
    },
    Response,
    Promise,
    fetch: env.fetch ?? (() => Promise.reject(new TypeError("offline"))),
    caches: env.caches,
    // Recorded, and run only when a test says so.
    setTimeout: (run: () => void, ms: number) => {
      timers.push({ ms, run });
      return timers.length;
    },
    clearTimeout: () => undefined,
    self: {
      location: { origin },
      addEventListener: (kind: string, handler: (event: unknown) => void) =>
        handlers.set(kind, handler),
      registration: { showNotification, getNotifications },
      clients: { matchAll: async () => windows, openWindow, claim: async () => undefined },
      skipWaiting: () => undefined,
    },
  });
  const dispatch = async (kind: string, event: object) => {
    let completion: Promise<unknown> | undefined;
    handlers.get(kind)?.({
      ...event,
      waitUntil: (value: Promise<unknown>) => {
        completion = value;
      },
    });
    await completion;
  };
  return { handlers, dispatch, showNotification, getNotifications, shown, timers, openWindow };
}

describe("push service worker", () => {
  it("displays incoming pushes even with no page open, without caching the app", async () => {
    const w = worker();
    await w.dispatch("push", {
      data: {
        json: () => ({
          title: "Approval needed",
          body: "Review this request",
          path: "/host/thread",
          tag: "request1",
        }),
      },
    });
    expect(w.showNotification).toHaveBeenCalledWith(
      "Approval needed",
      expect.objectContaining({
        body: "Review this request",
        data: { url: `${origin}/host/thread` },
        tag: "request1",
      }),
    );
  });
  it("keeps an agent's call ringing until handled, and leaves other pushes quiet", async () => {
    const w = worker();
    await w.dispatch("push", {
      data: {
        json: () => ({
          kind: "call",
          title: "Nova is calling",
          body: "The deploy needs approval",
          path: "/call/host/call-1",
          tag: "call:call-1",
        }),
      },
    });
    expect(w.showNotification).toHaveBeenCalledWith(
      "Nova is calling",
      expect.objectContaining({
        tag: "call:call-1",
        requireInteraction: true,
        renotify: true,
        vibrate: [500, 250, 500, 250, 500, 250, 500],
        data: { url: `${origin}/call/host/call-1`, kind: "call" },
      }),
    );
    await w.dispatch("push", {
      data: { json: () => ({ title: "Approval needed", path: "/host/thread", tag: "request1" }) },
    });
    const [, options] = w.showNotification.mock.lastCall!;
    expect(options).not.toHaveProperty("requireInteraction");
    expect(options).not.toHaveProperty("vibrate");
  });
  it("replaces a stopped ring quietly under the same tag, then clears it after the push settles", async () => {
    const w = worker();
    await w.dispatch("push", {
      data: {
        json: () => ({
          kind: "call-ended",
          title: "Call with Nova answered",
          body: "Answered on iPhone",
          path: "/agents/host/agent-1",
          tag: "call:call-1",
        }),
      },
    });
    const [title, options] = w.showNotification.mock.lastCall!;
    expect(title).toBe("Call with Nova answered");
    expect(options).toMatchObject({ tag: "call:call-1", silent: true });
    expect(options).not.toHaveProperty("requireInteraction");
    expect(options).not.toHaveProperty("renotify");
    expect(options).not.toHaveProperty("vibrate");
    // The push event settles with the notice still on screen: browsers count
    // a push that leaves nothing up as silent.
    expect(w.getNotifications).not.toHaveBeenCalledWith({ tag: "call:call-1" });
    expect(w.shown.close).not.toHaveBeenCalled();
    expect(w.timers.map((timer) => timer.ms)).toEqual([4000]);
    w.timers[0]!.run();
    await vi.waitFor(() => expect(w.shown.close).toHaveBeenCalledOnce());
    expect(w.getNotifications).toHaveBeenCalledWith({ tag: "call:call-1" });
  });
  it("leaves every other notification up", async () => {
    const w = worker();
    await w.dispatch("push", {
      data: { json: () => ({ kind: "call", title: "Nova is calling", tag: "call:call-1" }) },
    });
    await w.dispatch("push", {
      data: { json: () => ({ title: "Approval needed", tag: "request1" }) },
    });
    expect(w.timers).toEqual([]);
    expect(w.shown.close).not.toHaveBeenCalled();
  });
  it("keeps a ring's kind and expiry, and clears rings stranded past it on the next push", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();
    const stranded = { data: { kind: "call", expiresAt: past }, close: vi.fn() };
    const ringing = { data: { kind: "call", expiresAt: future }, close: vi.fn() };
    const missed = { data: { kind: "missed-call", expiresAt: past }, close: vi.fn() };
    const older = { data: { url: `${origin}/` }, close: vi.fn() };
    const w = worker([], [stranded, ringing, missed, older]);
    await w.dispatch("push", {
      data: {
        json: () => ({
          kind: "call",
          title: "Nova is calling",
          path: "/call/host/call-2",
          tag: "call:call-2",
          expiresAt: future,
        }),
      },
    });
    expect(w.showNotification).toHaveBeenCalledWith(
      "Nova is calling",
      expect.objectContaining({
        data: { url: `${origin}/call/host/call-2`, kind: "call", expiresAt: future },
      }),
    );
    expect(stranded.close).toHaveBeenCalledOnce();
    expect(ringing.close).not.toHaveBeenCalled();
    expect(missed.close).not.toHaveBeenCalled();
    expect(older.close).not.toHaveBeenCalled();
  });
  it("always displays a fallback for malformed pushes and rejects external links", async () => {
    const w = worker();
    await w.dispatch("push", {
      data: {
        json: () => {
          throw new Error("bad json");
        },
      },
    });
    expect(w.showNotification).toHaveBeenCalledWith(
      "Solla Code",
      expect.objectContaining({ data: { url: `${origin}/` } }),
    );
    await w.dispatch("push", { data: { json: () => ({ path: "https://evil.test/path" }) } });
    expect(w.showNotification).toHaveBeenLastCalledWith(
      "Solla Code",
      expect.objectContaining({ data: { url: `${origin}/` } }),
    );
  });
  it("asks an open Solla window to route itself when the notification is tapped, without reloading it", async () => {
    const client = {
      url: `${origin}/agents/host/other`,
      navigate: vi.fn().mockResolvedValue({}),
      postMessage: vi.fn(),
      focus: vi.fn().mockResolvedValue({}),
    };
    const w = worker([client]);
    const close = vi.fn();
    await w.dispatch("notificationclick", {
      notification: { close, data: { url: `${origin}/call/host/call-1` } },
    });
    expect(close).toHaveBeenCalledOnce();
    // Navigating would reload the page and drop a call in progress.
    expect(client.navigate).not.toHaveBeenCalled();
    expect(client.postMessage).toHaveBeenCalledWith({
      type: "solla-navigate",
      url: `${origin}/call/host/call-1`,
    });
    expect(client.focus).toHaveBeenCalledOnce();
    expect(w.openWindow).not.toHaveBeenCalled();
  });
  it("skips same-origin windows the server serves itself, which do not run the app", async () => {
    const file = {
      url: `${origin}/api/view/tmp/a.png`,
      postMessage: vi.fn(),
      focus: vi.fn().mockResolvedValue({}),
    };
    const app = {
      url: `${origin}/agents/host/other`,
      postMessage: vi.fn(),
      focus: vi.fn().mockResolvedValue({}),
    };
    const w = worker([file, app]);
    await w.dispatch("notificationclick", {
      notification: { close() {}, data: { url: `${origin}/call/host/call-1` } },
    });
    expect(file.postMessage).not.toHaveBeenCalled();
    expect(file.focus).not.toHaveBeenCalled();
    expect(app.postMessage).toHaveBeenCalledWith({
      type: "solla-navigate",
      url: `${origin}/call/host/call-1`,
    });
    expect(app.focus).toHaveBeenCalledOnce();
    expect(w.openWindow).not.toHaveBeenCalled();

    const alone = worker([file]);
    await alone.dispatch("notificationclick", {
      notification: { close() {}, data: { url: `${origin}/call/host/call-1` } },
    });
    expect(alone.openWindow).toHaveBeenCalledWith(`${origin}/call/host/call-1`);
  });
  it("opens the target when no window exists or the previous window is closing", async () => {
    const w = worker([
      {
        url: `${origin}/`,
        postMessage: vi.fn(),
        focus: vi.fn().mockRejectedValue(new Error("gone")),
      },
    ]);
    await w.dispatch("notificationclick", {
      notification: { close() {}, data: { url: `${origin}/host/thread` } },
    });
    expect(w.openWindow).toHaveBeenCalledWith(`${origin}/host/thread`);
  });
});

describe("offline screen", () => {
  const screen = new Response("<h1>Can't reach your computer</h1>", {
    headers: { "content-type": "text/html" },
  });
  function savedScreen(saved: Response | null = screen) {
    const add = vi.fn().mockResolvedValue(undefined);
    return {
      add,
      caches: {
        match: vi.fn(async () => saved?.clone() ?? undefined),
        open: vi.fn(async () => ({ add })),
        keys: vi.fn(async () => [
          "solla-offline-v0",
          "solla-offline-v1",
          "solla-offline-v2",
          "other",
        ]),
        delete: vi.fn(async () => true),
      },
    };
  }
  function navigation(overrides: Record<string, unknown> = {}) {
    let responded: Promise<Response> | undefined;
    const waited: Promise<unknown>[] = [];
    const event = {
      request: {
        method: "GET",
        mode: "navigate",
        destination: "document",
        url: `${origin}/host/thread`,
        ...overrides,
      },
      preloadResponse: Promise.resolve(undefined),
      respondWith: (value: Promise<Response>) => {
        responded = value;
      },
      waitUntil: (value: Promise<unknown>) => waited.push(value),
    };
    return { event, responded: () => responded, waited };
  }

  it("leaves assets, API calls, frames and other sites to the network", () => {
    const w = worker([], undefined, savedScreen());
    for (const overrides of [
      { mode: "cors", destination: "script" },
      { mode: "navigate", destination: "iframe" },
      { method: "POST" },
      { url: "https://elsewhere.test/" },
    ]) {
      const n = navigation(overrides);
      w.handlers.get("fetch")?.(n.event);
      expect(n.responded()).toBeUndefined();
    }
  });

  it("passes a page that loads straight through, uncached", async () => {
    const page = new Response("app", { status: 200 });
    const env = savedScreen();
    const w = worker([], undefined, { ...env, fetch: async () => page });
    const n = navigation();
    w.handlers.get("fetch")?.(n.event);
    expect(await n.responded()).toBe(page);
    expect(env.add).not.toHaveBeenCalled();
  });

  it("shows the saved screen when the computer can't be reached", async () => {
    const w = worker([], undefined, savedScreen());
    const n = navigation();
    w.handlers.get("fetch")?.(n.event);
    expect(await (await n.responded())?.text()).toContain("Can't reach your computer");
  });

  it("treats a proxy's bad-gateway answer as unreachable, but not the app's own errors", async () => {
    for (const [status, offline] of [
      [502, true],
      [504, true],
      [503, false],
      [404, false],
    ] as const) {
      const w = worker([], undefined, {
        ...savedScreen(),
        fetch: async () => new Response("x", { status }),
      });
      const n = navigation();
      w.handlers.get("fetch")?.(n.event);
      const response = await n.responded();
      expect(response?.status === 200, `status ${status}`).toBe(offline);
    }
  });

  it("gives up on a page load that hangs, as a dropped tailnet does", async () => {
    const w = worker([], undefined, { ...savedScreen(), fetch: () => new Promise(() => {}) });
    const n = navigation();
    w.handlers.get("fetch")?.(n.event);
    const timeout = w.timers.at(-1);
    expect(timeout?.ms).toBe(12_000);
    timeout?.run();
    expect(await (await n.responded())?.text()).toContain("Can't reach your computer");
  });

  it("falls back to the browser's own error when nothing was saved yet", async () => {
    const w = worker([], undefined, savedScreen(null));
    const n = navigation();
    w.handlers.get("fetch")?.(n.event);
    expect((await n.responded())?.type).toBe("error");
  });

  it("saves the screen on install, and an install never fails for lack of it", async () => {
    const env = savedScreen();
    const w = worker([], undefined, env);
    await w.dispatch("install", {});
    expect(env.add).toHaveBeenCalledOnce();
    const broken = worker([], undefined, {
      caches: { open: () => Promise.reject(new Error("quota")) },
    });
    await expect(broken.dispatch("install", {})).resolves.toBeUndefined();
  });

  it("drops screens saved by older versions when it activates", async () => {
    const env = savedScreen();
    const w = worker([], undefined, env);
    await w.dispatch("activate", {});
    expect(env.caches.delete).toHaveBeenCalledWith("solla-offline-v0");
    expect(env.caches.delete).toHaveBeenCalledWith("solla-offline-v1");
    expect(env.caches.delete).toHaveBeenCalledTimes(2);
  });
});

describe("saved app files", () => {
  const immutable = { "cache-control": "public, max-age=31536000, immutable" };
  function assetCaches(broken = false) {
    const files = new Map<string, Response>();
    const cache = {
      match: async (request: { url: string }) => files.get(request.url)?.clone(),
      put: async (request: { url: string }, response: Response) => {
        await response.clone().text();
        files.set(request.url, response);
      },
      keys: async () => [...files.keys()].map((url) => ({ url })),
      delete: async (request: { url: string }) => files.delete(request.url),
      add: async () => undefined,
    };
    return {
      files,
      caches: {
        open: async () => {
          if (broken) throw new Error("quota");
          return cache;
        },
        match: async () => new Response("offline"),
        keys: async () => ["solla-assets-v1", "solla-offline-v2"],
        delete: async () => true,
      },
    };
  }
  function fileResponse(body: BodyInit, init: ResponseInit) {
    const response = new Response(body, init);
    // Same-origin answers are "basic", which Node's constructor can't produce.
    Object.defineProperty(response, "type", { value: "basic" });
    return response;
  }
  function load(w: ReturnType<typeof worker>, path: string, overrides = {}) {
    let responded: Promise<Response> | undefined;
    const waited: Promise<unknown>[] = [];
    w.handlers.get("fetch")?.({
      request: {
        method: "GET",
        mode: "cors",
        destination: "script",
        url: `${origin}${path}`,
        ...overrides,
      },
      preloadResponse: Promise.resolve(undefined),
      respondWith: (value: Promise<Response>) => {
        responded = value;
      },
      waitUntil: (value: Promise<unknown>) => waited.push(value),
    });
    return { responded, settled: () => Promise.all(waited) };
  }

  it("downloads each file once, so a load cut short keeps what had arrived", async () => {
    const saved = assetCaches();
    const fetch = vi.fn(async () => fileResponse("code", { headers: immutable }));
    const w = worker([], undefined, { caches: saved.caches, fetch });
    const first = load(w, "/assets/index-abc.js");
    expect(await (await first.responded)?.text()).toBe("code");
    await first.settled();
    expect(await (await load(w, "/assets/index-abc.js").responded)?.text()).toBe("code");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("never saves a failed answer or one that may change", async () => {
    const saved = assetCaches();
    for (const [status, headers] of [
      [404, immutable],
      [502, immutable],
      [200, { "cache-control": "no-cache" }],
    ] as const) {
      const w = worker([], undefined, {
        caches: saved.caches,
        fetch: async () => fileResponse("x", { status, headers }),
      });
      const file = load(w, "/assets/index-abc.js");
      expect((await file.responded)?.status).toBe(status);
      await file.settled();
    }
    expect(saved.files.size).toBe(0);
  });

  it("leaves everything but the app's own scripts, styles and fonts to the network", () => {
    const w = worker([], undefined, assetCaches());
    for (const [path, overrides] of [
      ["/assets/intro-abc.mp4", {}],
      ["/assets/nested/file.js", {}],
      ["/assets/index-abc.js?token=1", {}],
      ["/api/assets/secret.js", {}],
      ["/boot-splash.js", {}],
      ["/assets/index-abc.js", { method: "POST" }],
      ["", { url: "https://elsewhere.test/assets/index-abc.js" }],
    ] as const) {
      expect(load(w, path, overrides).responded, path).toBeUndefined();
    }
  });

  it("still loads files when the phone's storage is unavailable", async () => {
    const w = worker([], undefined, {
      caches: assetCaches(true).caches,
      fetch: async () => fileResponse("code", { headers: immutable }),
    });
    expect(await (await load(w, "/assets/index-abc.js").responded)?.text()).toBe("code");
  });

  it("drops the oldest files once a page has loaded", async () => {
    const saved = assetCaches();
    for (let index = 0; index < 503; index += 1)
      saved.files.set(`${origin}/assets/f-${index}.js`, new Response("x"));
    const w = worker([], undefined, { caches: saved.caches, fetch: async () => new Response("") });
    const page = load(w, "/", { mode: "navigate", destination: "document" });
    await page.responded;
    await page.settled();
    expect(saved.files.size).toBe(500);
    expect(saved.files.has(`${origin}/assets/f-2.js`)).toBe(false);
    expect(saved.files.has(`${origin}/assets/f-3.js`)).toBe(true);
  });
});
