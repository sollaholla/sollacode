// @vitest-environment happy-dom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { clearWebLinkPreviewCache, MessageLinkPreviews } from "./MessageLinkPreviews";

vi.mock("../../state/session", () => ({
  usePreparedConnection: () =>
    Option.some({
      httpBaseUrl: "http://127.0.0.1:3773",
      httpAuthorization: null,
    }),
}));
vi.mock("../../state/preview", () => ({ previewEnvironment: { open: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../previewStateStore", () => ({ isPreviewSupportedInRuntime: () => false }));

const mounted: Array<() => Promise<void>> = [];

function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted.push(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  return { container, root };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clearWebLinkPreviewCache();
});

afterEach(async () => {
  for (const cleanup of mounted.splice(0)) await cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("renders a Messages-style hero card when og:image exists and collapses cleanly when absent", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("with-hero")) {
      return new Response(
        JSON.stringify({
          url: "https://example.com/with-hero",
          host: "example.com",
          title: "Acme Release Notes",
          description: "Everything new",
          siteName: "Acme",
          hasImage: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        url: "https://docs.example.org/plain",
        host: "docs.example.org",
        title: "Plain Guide",
        description: null,
        siteName: null,
        hasImage: false,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", fetchMock);

  const { container, root } = mount();
  const threadRef = {
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make("thread-1"),
  };
  await act(async () => {
    root.render(
      <MessageLinkPreviews
        threadRef={threadRef}
        links={[
          { url: "https://example.com/with-hero", host: "example.com" },
          { url: "https://docs.example.org/plain", host: "docs.example.org" },
        ]}
      />,
    );
  });
  // Let preview fetch microtasks settle.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const cards = Array.from(
    container.querySelectorAll<HTMLAnchorElement>('[data-link-preview-card="true"]'),
  );
  expect(cards).toHaveLength(2);
  expect(cards[0]?.dataset.linkPreviewHero).toBe("true");
  expect(cards[0]?.querySelector("img")?.getAttribute("src")).toContain(
    "/api/link-preview/image?url=",
  );
  expect(cards[0]?.textContent).toContain("Acme Release Notes");
  expect(cards[1]?.dataset.linkPreviewHero).toBe("false");
  expect(cards[1]?.querySelector("img")).toBeNull();
  expect(cards[1]?.textContent).toContain("Plain Guide");
});

it("aborts in-flight preview fetches when unmounted", async () => {
  let observedSignal: AbortSignal | undefined;
  const fetchMock = vi.fn(
    (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        observedSignal = init?.signal ?? undefined;
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          {
            once: true,
          },
        );
      }),
  );
  vi.stubGlobal("fetch", fetchMock);

  const { root } = mount();
  const threadRef = {
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make("thread-1"),
  };
  await act(async () => {
    root.render(
      <MessageLinkPreviews
        threadRef={threadRef}
        links={[{ url: "https://example.com/slow", host: "example.com" }]}
      />,
    );
  });

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(observedSignal?.aborted).toBe(false);

  await act(async () => {
    root.unmount();
  });
  expect(observedSignal?.aborted).toBe(true);
});
