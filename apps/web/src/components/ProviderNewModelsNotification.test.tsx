// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  IsoDateTime,
  ProviderDriverKind,
  TrimmedNonEmptyString,
  type ProviderNewModelsAlert,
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
    alerts: [] as ReadonlyArray<ProviderNewModelsAlert>,
    listeners: new Set<() => void>(),
    add: vi.fn((options: Record<string, unknown>) => {
      fixture.lastAdded = options;
      fixture.toastCounter += 1;
      return `toast-${fixture.toastCounter}`;
    }),
    update: vi.fn((id: string, options: Record<string, unknown>) => {
      fixture.lastUpdated = { id, options };
    }),
    close: vi.fn(),
    toastCounter: 0,
    lastAdded: null as Record<string, unknown> | null,
    lastUpdated: null as { id: string; options: Record<string, unknown> } | null,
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
vi.mock("../state/server", () => ({ primaryProviderNewModelAlertsAtom: {} }));
vi.mock("./ui/toast", () => ({
  toastManager: fixture,
  stackedThreadToast: (options: Record<string, unknown>) => options,
}));

import { PROVIDER_NEW_MODELS_DISMISSALS_STORAGE_KEY } from "../providerNewModelsDismissal";
import { ProviderNewModelsNotificationHost } from "./ProviderNewModelsNotification";
import {
  formatProviderNewModelsToastDescription,
  formatProviderNewModelsToastTitle,
} from "./ProviderNewModelsNotification.logic";

function makeAlert(input: {
  readonly id: string;
  readonly driver: string;
  readonly providerName: string;
  readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
}): ProviderNewModelsAlert {
  return {
    id: TrimmedNonEmptyString.make(input.id),
    providerDriver: ProviderDriverKind.make(input.driver),
    providerName: TrimmedNonEmptyString.make(input.providerName),
    models: input.models.map((model) => ({
      slug: TrimmedNonEmptyString.make(model.slug),
      name: TrimmedNonEmptyString.make(model.name),
    })),
    detectedAt: IsoDateTime.make("2026-12-18T12:00:00.000Z"),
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
  fixture.lastUpdated = null;
  fixture.storage.removeItem(PROVIDER_NEW_MODELS_DISMISSALS_STORAGE_KEY);
  vi.clearAllMocks();
});

describe("ProviderNewModelsNotification", () => {
  it("formats clear single, multiple, and truncated model notification copy", () => {
    expect(
      formatProviderNewModelsToastTitle("Codex", [
        {
          slug: TrimmedNonEmptyString.make("gpt-5.4"),
          name: TrimmedNonEmptyString.make("GPT-5.4"),
        },
      ]),
    ).toBe("New Codex model available");
    expect(
      formatProviderNewModelsToastDescription([
        {
          slug: TrimmedNonEmptyString.make("gpt-5.4"),
          name: TrimmedNonEmptyString.make("GPT-5.4"),
        },
      ]),
    ).toBe("GPT-5.4 is now available in your model list.");

    const fourModels = ["A", "B", "C", "D"].map((label) => ({
      slug: TrimmedNonEmptyString.make(label.toLowerCase()),
      name: TrimmedNonEmptyString.make(`Model ${label}`),
    }));
    expect(formatProviderNewModelsToastTitle("Claude", fourModels)).toBe(
      "4 new Claude models available",
    );
    expect(formatProviderNewModelsToastDescription(fourModels)).toBe(
      "Model A, Model B, Model C, and 1 more are now available in your model list.",
    );
  });

  it("displays a persistent timeout:0 toast, merges updates per provider, persists dismissal across remounts, and surfaces newer models", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    let root = createRoot(container);

    const emit = async (alerts: ReadonlyArray<ProviderNewModelsAlert>) => {
      fixture.alerts = alerts;
      await act(async () => {
        for (const listener of fixture.listeners) listener();
        root.render(<ProviderNewModelsNotificationHost />);
      });
    };

    try {
      await emit([]);
      expect(fixture.add).not.toHaveBeenCalled();

      const firstAlert = makeAlert({
        id: "codex:gpt-5.4",
        driver: "codex",
        providerName: "Codex",
        models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
      });
      await emit([firstAlert]);

      expect(fixture.add).toHaveBeenCalledTimes(1);
      expect(fixture.lastAdded?.timeout).toBe(0);
      expect(fixture.lastAdded?.title).toBe("New Codex model available");
      expect(fixture.lastAdded?.description).toBe("GPT-5.4 is now available in your model list.");

      // A second new model for the same provider updates the active persistent toast instead of spamming.
      const secondAlert = makeAlert({
        id: "codex:gpt-5.4-mini",
        driver: "codex",
        providerName: "Codex",
        models: [{ slug: "gpt-5.4-mini", name: "GPT-5.4 Mini" }],
      });
      await emit([firstAlert, secondAlert]);
      expect(fixture.add).toHaveBeenCalledTimes(1);
      expect(fixture.update).toHaveBeenCalledTimes(1);
      expect(fixture.lastUpdated?.options.timeout).toBe(0);
      expect(fixture.lastUpdated?.options.title).toBe("2 new Codex models available");
      expect(fixture.lastUpdated?.options.description).toBe(
        "GPT-5.4 and GPT-5.4 Mini are now available in your model list.",
      );

      // Clicking Dismiss closes the toast and persists both model keys in localStorage.
      const updatedAction = fixture.lastUpdated?.options.actionProps as {
        readonly onClick: () => void;
      };
      await act(async () => {
        updatedAction.onClick();
      });
      expect(fixture.close).toHaveBeenCalledWith("toast-1");

      // Remount (simulated reload) and replay the previously dismissed alerts -> stays hidden.
      await act(async () => root.unmount());
      root = createRoot(container);
      await emit([firstAlert, secondAlert]);
      expect(fixture.add).toHaveBeenCalledTimes(1);

      // When a third genuinely new model arrives later, only that new model surfaces persistently.
      const thirdAlert = makeAlert({
        id: "codex:gpt-5.5",
        driver: "codex",
        providerName: "Codex",
        models: [{ slug: "gpt-5.5", name: "GPT-5.5" }],
      });
      await emit([firstAlert, secondAlert, thirdAlert]);
      expect(fixture.add).toHaveBeenCalledTimes(2);
      expect(fixture.lastAdded?.timeout).toBe(0);
      expect(fixture.lastAdded?.title).toBe("New Codex model available");
      expect(fixture.lastAdded?.description).toBe("GPT-5.5 is now available in your model list.");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("renders batched multi-provider alerts simultaneously and persists dismissal via the close button callback", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    let root = createRoot(container);

    const emit = async (alerts: ReadonlyArray<ProviderNewModelsAlert>) => {
      fixture.alerts = alerts;
      await act(async () => {
        for (const listener of fixture.listeners) listener();
        root.render(<ProviderNewModelsNotificationHost />);
      });
    };

    try {
      const codexAlert = makeAlert({
        id: "codex:gpt-5.6",
        driver: "codex",
        providerName: "Codex",
        models: [{ slug: "gpt-5.6", name: "GPT-5.6" }],
      });
      const claudeAlert = makeAlert({
        id: "claudeAgent:claude-opus-4-7",
        driver: "claudeAgent",
        providerName: "Claude",
        models: [{ slug: "claude-opus-4-7", name: "Claude Opus 4.7" }],
      });
      await emit([codexAlert, claudeAlert]);

      expect(fixture.add).toHaveBeenCalledTimes(2);
      const addedTitles = fixture.add.mock.calls.map((call) => call[0]?.title);
      expect(addedTitles).toEqual(["New Codex model available", "New Claude model available"]);

      // Closing the Claude toast via the corner X button (data.onClose) persists its dismissal.
      const claudeData = fixture.add.mock.calls[1]?.[0]?.data as {
        readonly onClose: () => void;
      };
      await act(async () => {
        claudeData.onClose();
      });
      expect(fixture.close).toHaveBeenCalledWith("toast-2");

      // Remounting replays only the still-undismissed Codex alert.
      await act(async () => root.unmount());
      root = createRoot(container);
      await emit([codexAlert, claudeAlert]);
      expect(fixture.add).toHaveBeenCalledTimes(3);
      expect(fixture.lastAdded?.title).toBe("New Codex model available");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
