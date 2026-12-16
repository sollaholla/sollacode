// @vitest-environment happy-dom

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  SharedBackendPoolId,
  ThreadId,
  type ServerProvider,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const settingsFixture = vi.hoisted(() => ({
  chatMode: "standard" as "standard" | "shared-backend",
  maxActiveThreads: 4,
  instances: {} as Record<string, { modelSelection: null; maxActiveThreads?: number }>,
  providers: [] as ServerProvider[],
  snapshot: null as SharedBackendStatusSnapshot | null,
  updateSettings: vi.fn(async () => true),
  setChatMode: vi.fn(async () => ({ _tag: "Success" })),
  setConcurrency: vi.fn(async () => ({ _tag: "Success" })),
  setInstanceModel: vi.fn(async () => ({ _tag: "Success" })),
  rotatePool: vi.fn(async () => ({ _tag: "Success" })),
  stopPool: vi.fn(async () => ({ _tag: "Success" })),
  blocker: null as null | {
    readonly disabled?: boolean;
    readonly shouldBlockFn: (args: {
      current: { pathname: string };
      next: { pathname: string };
    }) => Promise<boolean>;
  },
  choice: "cancel" as "confirm" | "alternate" | "cancel",
}));

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => settingsFixture.providers,
}));

vi.mock("../../../state/environments", () => ({
  usePrimaryEnvironmentId: () => EnvironmentId.make("env-primary"),
}));

vi.mock("../../../state/server", () => ({
  primaryServerProvidersAtom: {},
}));

vi.mock("../../../state/sharedBackend", () => ({
  useSharedBackendSnapshot: () => settingsFixture.snapshot,
  useSharedBackendCommands: () => ({
    setChatMode: settingsFixture.setChatMode,
    setConcurrency: settingsFixture.setConcurrency,
    setInstanceModel: settingsFixture.setInstanceModel,
    rotatePool: settingsFixture.rotatePool,
    stopPool: settingsFixture.stopPool,
  }),
}));

vi.mock("../../../hooks/useSettings", () => ({
  usePrimarySettings: () => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    chatMode: settingsFixture.chatMode,
    sharedBackend: {
      ...DEFAULT_SERVER_SETTINGS.sharedBackend,
      maxActiveThreads: settingsFixture.maxActiveThreads,
      instances: settingsFixture.instances,
    },
  }),
  useUpdatePrimarySettings: () => settingsFixture.updateSettings,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...rest }: { to?: string; children?: React.ReactNode }) => (
    <a href={to ?? "#"} {...rest}>
      {children}
    </a>
  ),
  useBlocker: (opts: NonNullable<typeof settingsFixture.blocker>) => {
    settingsFixture.blocker = opts;
  },
}));

vi.mock("../../ui/appConfirm", () => ({
  chooseInApp: async () => settingsFixture.choice,
}));

vi.mock("../../../state/entities", () => ({
  useThreadShellsWhen: () => [],
}));

// Component-local draft so each render starts clean.
vi.mock("../../../state/sharedBackendDraft", async () => {
  const { useState } = await import("react");
  const { EMPTY_SHARED_BACKEND_DRAFT } =
    await import("@t3tools/client-runtime/state/shared-backend-selectors");
  return { useSharedBackendDraft: () => useState(EMPTY_SHARED_BACKEND_DRAFT) };
});

import { GeneralModelsSection } from "./GeneralModelsAndVoiceSections";

const AGY_ID = ProviderInstanceId.make("antigravity");
const CODEX_ID = ProviderInstanceId.make("codex");
const NOW = IsoDateTime.make("2026-12-15T12:00:00.000Z");

const agyProvider: ServerProvider = {
  instanceId: AGY_ID,
  driver: ProviderDriverKind.make("antigravity"),
  displayName: "Antigravity",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", email: "work@example.com" },
  checkedAt: NOW,
  runtimeCapabilities: {
    taskStop: true,
    textGeneration: true,
    threadRollback: true,
    threadFork: false,
    modelSwitchRequiresNewThread: false,
    sharedBackend: true,
  },
  models: [
    {
      slug: "gemini-4-neon",
      name: "Gemini 4 Neon",
      shortName: "Neon",
      isDefault: true,
      isCustom: false,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
};

const codexProvider: ServerProvider = {
  instanceId: CODEX_ID,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: NOW,
  runtimeCapabilities: {
    taskStop: true,
    textGeneration: true,
    threadRollback: true,
    threadFork: false,
    modelSwitchRequiresNewThread: false,
    sharedBackend: false,
  },
  models: [
    {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      shortName: "GPT-5.4",
      isDefault: true,
      isCustom: false,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
};

function confirmButton(label: string): HTMLButtonElement {
  const popup = document.querySelector('[data-slot="alert-dialog-popup"]');
  const button = Array.from(popup?.querySelectorAll("button") ?? []).find(
    (candidate) => candidate.textContent === label,
  );
  if (!button) throw new Error(`No "${label}" button in the confirmation dialog`);
  return button;
}

describe("GeneralModelsSection Shared Backend settings", () => {
  it("hides Shared Backend pool settings in Standard mode and leaves Utility AI picker unaffected", () => {
    settingsFixture.chatMode = "standard";
    settingsFixture.providers = [agyProvider, codexProvider];
    settingsFixture.snapshot = null;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<GeneralModelsSection />);
    });

    expect(
      container.querySelector('[data-settings-chat-mode-select="true"]')?.textContent,
    ).toContain("Standard (Dedicated sessions)");
    expect(container.querySelector('[data-settings-shared-backend-concurrency="true"]')).toBeNull();
    expect(container.querySelector('[data-settings-shared-backend-providers="true"]')).toBeNull();
    // Utility AI model picker remains non-shared-backend
    expect(container.querySelector('[data-shared-backend-mode="true"]')).toBeNull();

    act(() => root.unmount());
    container.remove();
  });

  it("reveals concurrency scaling, per-provider pools, multi-worktree count, Rotate/Stop, dedicated badge, and redacts emails in Shared Backend mode", async () => {
    settingsFixture.chatMode = "shared-backend";
    settingsFixture.maxActiveThreads = 4;
    settingsFixture.providers = [agyProvider, codexProvider];
    settingsFixture.snapshot = {
      chatMode: "shared-backend",
      updatedAt: NOW,
      pools: [
        {
          poolId: SharedBackendPoolId.make("pool-agy"),
          instanceId: AGY_ID,
          trustBoundaryKey: "default",
          modelSelection: { instanceId: AGY_ID, model: "gemini-4-neon" },
          state: "active",
          maxActiveThreads: 4,
          activeThreadIds: [ThreadId.make("t1"), ThreadId.make("t2")],
          queuedThreadIds: [ThreadId.make("t3")],
          completedTurns: 8,
          contextTokens: 100_000,
          contextLimitTokens: 300_000,
          cacheHitRate: 0.82,
          anchorCwd: "/Users/me/acme",
          activeWorktreeCount: 3,
          startedAt: NOW,
          updatedAt: NOW,
          lastError: null,
        },
      ],
      threads: [],
    };
    settingsFixture.setConcurrency.mockClear();
    settingsFixture.rotatePool.mockClear();
    settingsFixture.stopPool.mockClear();

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<GeneralModelsSection />);
    });

    expect(
      container.querySelector('[data-settings-shared-backend-concurrency="true"]')?.textContent,
    ).toBe("4");
    expect(container.textContent).toContain("3 worktrees");
    expect(container.textContent).toContain("82% cache hit");
    expect(container.textContent).toContain("Dedicated sessions only");
    // Email address must never render in plain text when redacted
    expect(container.textContent).not.toContain("work@example.com");
    // Utility AI model picker still stays non-shared-backend
    expect(container.querySelector('[data-shared-backend-mode="true"]')).toBeNull();

    const incButton = container.querySelector(
      'button[aria-label="Increase backend concurrency"]',
    ) as HTMLButtonElement;
    await act(async () => {
      incButton.click();
    });
    expect(settingsFixture.setConcurrency).toHaveBeenCalledWith({ maxActiveThreads: 5 });

    // Rotate and Drain & Stop act only after the in-app confirmation.
    const rotateButton = container.querySelector(
      'button[aria-label="Rotate Antigravity shared pool"]',
    ) as HTMLButtonElement;
    await act(async () => {
      rotateButton.click();
    });
    expect(settingsFixture.rotatePool).not.toHaveBeenCalled();
    await act(async () => {
      confirmButton("Rotate").click();
    });
    expect(settingsFixture.rotatePool).toHaveBeenCalledWith({ instanceId: AGY_ID });

    const stopButton = container.querySelector(
      'button[aria-label="Drain and stop Antigravity shared pool"]',
    ) as HTMLButtonElement;
    await act(async () => {
      stopButton.click();
    });
    expect(settingsFixture.stopPool).not.toHaveBeenCalled();
    await act(async () => {
      confirmButton("Drain & Stop").click();
    });
    expect(settingsFixture.stopPool).toHaveBeenCalledWith({ instanceId: AGY_ID });

    act(() => root.unmount());
    container.remove();
  });

  it("stages provider edits until Apply, and Discard leaves the saved settings untouched", async () => {
    settingsFixture.chatMode = "shared-backend";
    settingsFixture.maxActiveThreads = 4;
    settingsFixture.instances = { [AGY_ID]: { modelSelection: null, maxActiveThreads: 8 } };
    settingsFixture.providers = [agyProvider, codexProvider];
    settingsFixture.snapshot = null;
    settingsFixture.updateSettings.mockClear();
    settingsFixture.setConcurrency.mockClear();
    settingsFixture.setInstanceModel.mockClear();

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(<GeneralModelsSection />);
    });

    const applyBar = () =>
      container.querySelector('[data-settings-shared-backend-apply-bar="true"]');
    const resetProviders = () =>
      container.querySelector(
        'button[aria-label="Reset Shared Backend providers to default"]',
      ) as HTMLButtonElement;
    const slotTrigger = () =>
      container.querySelector('[aria-label="Concurrency override for Antigravity"]');

    expect(applyBar()).toBeNull();
    expect(slotTrigger()?.textContent).toContain("Limit: 8 slots");

    // Reset stages the defaults: the controls preview them, nothing is written.
    await act(async () => {
      resetProviders().click();
    });
    expect(applyBar()).not.toBeNull();
    expect(slotTrigger()?.textContent).toContain("Default (4 slots)");
    expect(
      container.querySelector(`[data-shared-backend-unapplied="true"]`)?.textContent,
    ).toContain("Unapplied");
    expect(
      container.querySelector(`[data-settings-shared-backend-preview="${AGY_ID}"]`)?.textContent,
    ).toContain("It will run up to 4 turns at once.");
    expect(settingsFixture.updateSettings).not.toHaveBeenCalled();
    expect(settingsFixture.setConcurrency).not.toHaveBeenCalled();
    expect(settingsFixture.setInstanceModel).not.toHaveBeenCalled();

    // Discard returns to the saved values without a write.
    const discard = Array.from(applyBar()!.querySelectorAll("button")).find(
      (button) => button.textContent === "Discard",
    )!;
    await act(async () => {
      discard.click();
    });
    expect(applyBar()).toBeNull();
    expect(slotTrigger()?.textContent).toContain("Limit: 8 slots");
    expect(settingsFixture.updateSettings).not.toHaveBeenCalled();

    // Apply sends one settings update carrying only the staged change.
    await act(async () => {
      resetProviders().click();
    });
    await act(async () => {
      (
        container.querySelector('[data-settings-shared-backend-apply="true"]') as HTMLButtonElement
      ).click();
    });
    expect(settingsFixture.updateSettings).toHaveBeenCalledTimes(1);
    expect(settingsFixture.updateSettings).toHaveBeenCalledWith({
      sharedBackend: { instances: { [AGY_ID]: { maxActiveThreads: null } } },
    });
    expect(applyBar()).toBeNull();

    settingsFixture.instances = {};
    act(() => root.unmount());
    container.remove();
  });

  it("asks before leaving with staged changes: keep editing, discard, or apply", async () => {
    settingsFixture.chatMode = "shared-backend";
    settingsFixture.instances = { [AGY_ID]: { modelSelection: null, maxActiveThreads: 8 } };
    settingsFixture.providers = [agyProvider, codexProvider];
    settingsFixture.snapshot = null;
    settingsFixture.updateSettings.mockClear();

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(<GeneralModelsSection />);
    });
    const leave = () =>
      settingsFixture.blocker!.shouldBlockFn({
        current: { pathname: "/settings/providers" },
        next: { pathname: "/settings/general" },
      });
    const stageReset = async () => {
      await act(async () => {
        (
          container.querySelector(
            'button[aria-label="Reset Shared Backend providers to default"]',
          ) as HTMLButtonElement
        ).click();
      });
    };
    const applyBar = () =>
      container.querySelector('[data-settings-shared-backend-apply-bar="true"]');

    expect(settingsFixture.blocker?.disabled).toBe(true);
    await stageReset();
    expect(settingsFixture.blocker?.disabled).toBe(false);

    settingsFixture.choice = "cancel";
    let blocked = false;
    await act(async () => {
      blocked = await leave();
    });
    expect(blocked).toBe(true);
    expect(applyBar()).not.toBeNull();

    settingsFixture.choice = "alternate";
    await act(async () => {
      blocked = await leave();
    });
    expect(blocked).toBe(false);
    expect(applyBar()).toBeNull();
    expect(settingsFixture.updateSettings).not.toHaveBeenCalled();

    await stageReset();
    settingsFixture.choice = "confirm";
    await act(async () => {
      blocked = await leave();
    });
    expect(blocked).toBe(false);
    expect(settingsFixture.updateSettings).toHaveBeenCalledTimes(1);
    expect(applyBar()).toBeNull();

    settingsFixture.instances = {};
    settingsFixture.choice = "cancel";
    act(() => root.unmount());
    container.remove();
  });
});
