// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  event: null as unknown,
  listeners: new Set<() => void>(),
  add: vi.fn(() => "toast-1"),
  close: vi.fn(),
}));

vi.mock("@effect/atom-react", async () => {
  const React = await import("react");
  return {
    useAtomValue: () =>
      React.useSyncExternalStore(
        (listener) => {
          fixture.listeners.add(listener);
          return () => fixture.listeners.delete(listener);
        },
        () => fixture.event,
      ),
  };
});
vi.mock("../state/server", () => ({ primaryServerConfigEventAtom: {} }));
vi.mock("./ui/toast", () => ({ toastManager: fixture }));

import {
  CodexResetTweetNotificationHost,
  isSafeCodexResetTweetUrl,
} from "./CodexResetTweetNotification";

afterEach(() => {
  fixture.event = null;
  fixture.listeners.clear();
  vi.clearAllMocks();
});

it("validates strict HTTPS X/Twitter status URLs", () => {
  expect(isSafeCodexResetTweetUrl("https://x.com/OpenAI/status/123456789")).toBe(true);
  expect(isSafeCodexResetTweetUrl("https://twitter.com/OpenAI/status/123456789")).toBe(true);
  expect(isSafeCodexResetTweetUrl("javascript:alert(1)")).toBe(false);
  expect(isSafeCodexResetTweetUrl("https://example.com/OpenAI/status/123456789")).toBe(false);
  expect(isSafeCodexResetTweetUrl("https://x.com/OpenAI/status/notanumber")).toBe(false);
});

it("shows a clickable reset tweet toast, deduplicates by tweetId, and opens/closes the lightbox", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  const emit = async (event: unknown) => {
    fixture.event = event;
    await act(async () => {
      for (const listener of fixture.listeners) listener();
      root.render(<CodexResetTweetNotificationHost />);
    });
  };

  try {
    await emit(null);
    expect(fixture.add).not.toHaveBeenCalled();

    const alert = {
      tweetId: "9876543210",
      handle: "OpenAI",
      authorName: "OpenAI",
      text: "Codex usage limits have been reset for Plus and Pro users.",
      url: "https://x.com/OpenAI/status/9876543210",
      publishedAt: "2026-12-18T18:00:00.000Z",
      detectedAt: "2026-12-18T18:01:00.000Z",
    };

    await emit({ version: 1, type: "codexResetTweet", payload: { alert } });
    expect(fixture.add).toHaveBeenCalledTimes(1);

    // Duplicate event with the same tweetId is ignored.
    await emit({ version: 1, type: "codexResetTweet", payload: { alert: { ...alert } } });
    expect(fixture.add).toHaveBeenCalledTimes(1);

    // Clicking the toast action closes the toast and opens the lightbox.
    const toastOptions = (fixture.add.mock.calls[0] as ReadonlyArray<unknown> | undefined)?.[0] as {
      readonly actionProps: { readonly onClick: () => void };
    };
    await act(async () => {
      toastOptions.actionProps.onClick();
    });
    expect(fixture.close).toHaveBeenCalledWith("toast-1");

    const dialog = container.querySelector('[data-testid="codex-reset-tweet-lightbox"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("OpenAI (@OpenAI)");
    expect(dialog?.textContent).toContain(alert.text);
    const link = dialog?.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://x.com/OpenAI/status/9876543210");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");

    // Pressing Escape dismisses the lightbox cleanly.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(container.querySelector('[data-testid="codex-reset-tweet-lightbox"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
