// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  IsoDateTime,
  NonNegativeInt,
  ProviderDriverKind,
  TrimmedNonEmptyString,
  type CodexResetFeedStatus,
  type CodexResetTweetAlert,
} from "@t3tools/contracts";

const fixture = vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  if (typeof window !== "undefined") {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: storage,
    });
  }
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: storage,
  });
  return {
    storage,
    alerts: [] as ReadonlyArray<CodexResetTweetAlert>,
    listeners: new Set<() => void>(),
    toastCounter: 0,
    lastAdded: null as Record<string, unknown> | null,
    add: vi.fn((options: Record<string, unknown>) => {
      fixture.lastAdded = options;
      fixture.toastCounter += 1;
      return `toast-${fixture.toastCounter}`;
    }),
    close: vi.fn(),
  };
});

vi.mock("@effect/atom-react", async () => {
  const React = await import("react");
  return {
    useAtomValue: () =>
      React.useSyncExternalStore(
        (listener) => {
          fixture.listeners.add(listener);
          return () => fixture.listeners.delete(listener);
        },
        () => fixture.alerts,
      ),
  };
});
vi.mock("../state/server", () => ({ primaryCodexResetTweetAlertsAtom: {} }));
vi.mock("./ui/toast", () => ({
  toastManager: fixture,
  stackedThreadToast: (options: Record<string, unknown>) => options,
}));

import { CODEX_RESET_TWEET_DISMISSALS_STORAGE_KEY } from "../codexResetTweetDismissal";
import {
  CodexResetTweetNotificationHost,
  isSafeCodexResetTweetUrl,
} from "./CodexResetTweetNotification";
import { CodexResetFeedStatusView } from "./settings/CodexResetFeedStatus";
import { ProviderSettingsForm } from "./settings/ProviderSettingsForm";
import { DRIVER_OPTION_BY_VALUE } from "./settings/providerDriverMeta";

function makeAlert(overrides: Partial<CodexResetTweetAlert> = {}): CodexResetTweetAlert {
  return {
    tweetId: TrimmedNonEmptyString.make("9876543210"),
    handle: TrimmedNonEmptyString.make("OpenAI"),
    authorName: TrimmedNonEmptyString.make("OpenAI"),
    text: TrimmedNonEmptyString.make("Codex usage limits have been reset for Plus and Pro users."),
    url: TrimmedNonEmptyString.make("https://x.com/OpenAI/status/9876543210"),
    publishedAt: IsoDateTime.make("2026-12-28T18:00:00.000Z"),
    detectedAt: IsoDateTime.make("2026-12-28T18:01:00.000Z"),
    ...overrides,
  };
}

beforeEach(() => {
  fixture.storage.clear();
});

afterEach(() => {
  fixture.alerts = [];
  fixture.listeners.clear();
  fixture.toastCounter = 0;
  fixture.lastAdded = null;
  fixture.storage.removeItem(CODEX_RESET_TWEET_DISMISSALS_STORAGE_KEY);
  vi.clearAllMocks();
});

it("validates strict HTTPS X/Twitter status URLs", () => {
  expect(isSafeCodexResetTweetUrl("https://x.com/OpenAI/status/123456789")).toBe(true);
  expect(isSafeCodexResetTweetUrl("https://twitter.com/OpenAI/status/123456789")).toBe(true);
  expect(isSafeCodexResetTweetUrl("javascript:alert(1)")).toBe(false);
  expect(isSafeCodexResetTweetUrl("https://example.com/OpenAI/status/123456789")).toBe(false);
  expect(isSafeCodexResetTweetUrl("https://x.com/OpenAI/status/notanumber")).toBe(false);
  expect(isSafeCodexResetTweetUrl("https://user:pass@x.com/OpenAI/status/123456789")).toBe(false);
});

it("shows a persistent timeout:0 toast, opens/closes the lightbox, and persists dismissal across remounts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root = createRoot(container);

  const emit = async (alerts: ReadonlyArray<CodexResetTweetAlert>) => {
    fixture.alerts = alerts;
    await act(async () => {
      for (const listener of fixture.listeners) listener();
      root.render(<CodexResetTweetNotificationHost />);
    });
  };

  try {
    await emit([]);
    expect(fixture.add).not.toHaveBeenCalled();

    const firstAlert = makeAlert();
    await emit([firstAlert]);
    expect(fixture.add).toHaveBeenCalledTimes(1);
    expect(fixture.lastAdded?.timeout).toBe(0);
    expect(fixture.lastAdded?.title).toBe("Codex reset update from @OpenAI");

    // Re-rendering with the same accumulated alert does not duplicate the toast.
    await emit([{ ...firstAlert }]);
    expect(fixture.add).toHaveBeenCalledTimes(1);

    // Clicking "View post" closes the toast, persists dismissal, and opens the lightbox.
    const toastOptions = fixture.lastAdded as {
      readonly actionProps: { readonly onClick: () => void };
      readonly data: {
        readonly secondaryActionProps: { readonly children: string; readonly onClick: () => void };
        readonly onClose: () => void;
      };
    };
    expect(toastOptions.data.secondaryActionProps.children).toBe("Dismiss");

    await act(async () => {
      toastOptions.actionProps.onClick();
    });
    expect(fixture.close).toHaveBeenCalledWith("toast-1");

    const dialog = container.querySelector('[data-testid="codex-reset-tweet-lightbox"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("OpenAI (@OpenAI)");
    expect(dialog?.textContent).toContain(firstAlert.text);
    const link = dialog?.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://x.com/OpenAI/status/9876543210");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");

    // Pressing Escape dismisses the lightbox cleanly.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(container.querySelector('[data-testid="codex-reset-tweet-lightbox"]')).toBeNull();

    // Remounting (simulated reload/reconnect) with the same replayed alert stays dismissed.
    await act(async () => root.unmount());
    root = createRoot(container);
    await emit([firstAlert]);
    expect(fixture.add).toHaveBeenCalledTimes(1);

    // A brand-new alert still displays persistently, and clicking Dismiss persists its dismissal.
    const secondAlert = makeAlert({
      tweetId: TrimmedNonEmptyString.make("9876543211"),
      text: TrimmedNonEmptyString.make("Resetting Codex limits again for the holidays."),
      url: TrimmedNonEmptyString.make("https://x.com/OpenAI/status/9876543211"),
    });
    await emit([firstAlert, secondAlert]);
    expect(fixture.add).toHaveBeenCalledTimes(2);
    expect(fixture.lastAdded?.timeout).toBe(0);

    const secondOptions = fixture.lastAdded as {
      readonly data: {
        readonly secondaryActionProps: { readonly onClick: () => void };
      };
    };
    await act(async () => {
      secondOptions.data.secondaryActionProps.onClick();
    });
    expect(fixture.close).toHaveBeenCalledWith("toast-2");
    expect(container.querySelector('[data-testid="codex-reset-tweet-lightbox"]')).toBeNull();

    // After another remount, both dismissed alerts remain suppressed.
    await act(async () => root.unmount());
    root = createRoot(container);
    await emit([firstAlert, secondAlert]);
    expect(fixture.add).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("renders Codex-only reset feed switch, handle input, and health status without showing them for non-Codex providers", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")];
  const claude = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("claudeAgent")];
  expect(codex).toBeDefined();
  expect(claude).toBeDefined();

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const onChange = vi.fn();

  try {
    await act(async () => {
      root.render(
        <ProviderSettingsForm
          definition={codex!}
          value={{ resetFeedEnabled: false, resetFeedHandle: "@OpenAI" }}
          idPrefix="test-codex"
          variant="card"
          onChange={onChange}
        />,
      );
    });

    const resetSwitch = container.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label="Watch X feed for usage resets"]',
    );
    expect(resetSwitch).not.toBeNull();
    expect(resetSwitch?.getAttribute("aria-checked")).toBe("false");

    const handleInput = container.querySelector<HTMLInputElement>("#test-codex-resetFeedHandle");
    expect(handleInput).not.toBeNull();
    expect(handleInput?.value).toBe("@OpenAI");

    await act(async () => {
      resetSwitch?.click();
    });
    expect(onChange).toHaveBeenCalledWith({
      resetFeedEnabled: true,
      resetFeedHandle: "@OpenAI",
    });

    // Non-Codex providers must not render the Codex reset feed fields.
    await act(async () => {
      root.render(
        <ProviderSettingsForm
          definition={claude!}
          value={{}}
          idPrefix="test-claude"
          variant="card"
          onChange={onChange}
        />,
      );
    });
    expect(
      container.querySelector('[role="switch"][aria-label="Watch X feed for usage resets"]'),
    ).toBeNull();
    expect(container.querySelector("#test-claude-resetFeedHandle")).toBeNull();

    // Codex reset feed health view surfaces healthy/error states and triggers Check now.
    const onCheckNow = vi.fn();
    const okStatus: CodexResetFeedStatus = {
      state: "ok",
      handles: [TrimmedNonEmptyString.make("thsottiaux")],
      lastCheckedAt: IsoDateTime.make("2026-12-28T18:00:00.000Z"),
      lastSuccessAt: IsoDateTime.make("2026-12-28T18:00:00.000Z"),
      lastSource: TrimmedNonEmptyString.make("nitter.perennialte.ch"),
      consecutiveFailures: NonNegativeInt.make(0),
    };
    await act(async () => {
      root.render(
        <CodexResetFeedStatusView
          providerEnabled
          feedEnabled
          handle="@thsottiaux"
          status={okStatus}
          onCheckNow={onCheckNow}
        />,
      );
    });
    const statusBox = container.querySelector('[data-testid="codex-reset-feed-status"]');
    expect(statusBox?.getAttribute("data-state")).toBe("ok");
    expect(statusBox?.textContent).toContain("Reset feed healthy");
    expect(statusBox?.textContent).toContain("nitter.perennialte.ch");
    const checkButton = statusBox?.querySelector<HTMLButtonElement>("button");
    expect(checkButton?.textContent).toContain("Check now");
    await act(async () => {
      checkButton?.click();
    });
    expect(onCheckNow).toHaveBeenCalledTimes(1);

    const errorStatus: CodexResetFeedStatus = {
      state: "error",
      handles: [TrimmedNonEmptyString.make("thsottiaux")],
      lastCheckedAt: IsoDateTime.make("2026-12-28T18:05:00.000Z"),
      lastSuccessAt: IsoDateTime.make("2026-12-28T18:00:00.000Z"),
      lastError: TrimmedNonEmptyString.make(
        "All feed sources failed (nitter.perennialte.ch: HTTP 429)",
      ),
      consecutiveFailures: NonNegativeInt.make(3),
    };
    await act(async () => {
      root.render(
        <CodexResetFeedStatusView
          providerEnabled
          feedEnabled
          handle="@thsottiaux"
          status={errorStatus}
          onCheckNow={onCheckNow}
        />,
      );
    });
    const errBox = container.querySelector('[data-testid="codex-reset-feed-status"]');
    expect(errBox?.getAttribute("data-state")).toBe("error");
    expect(errBox?.textContent).toContain("Reset feed error (3 failed checks)");
    const alertEl = errBox?.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("HTTP 429");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
