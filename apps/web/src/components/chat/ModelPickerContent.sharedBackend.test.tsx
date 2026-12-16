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
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ModelPickerContent } from "./ModelPickerContent";
import { ProviderModelPicker } from "./ProviderModelPicker";
import type { SharedBackendModelPickerConfig } from "./SharedBackendModelPickerView";

const ENV_ID = EnvironmentId.make("env-local");
const AGY_ID = ProviderInstanceId.make("antigravity");
const CLAUDE_ID = ProviderInstanceId.make("claudeAgent");
const NOW = IsoDateTime.make("2026-12-15T12:00:00.000Z");

const agyModels = [
  {
    slug: "gemini-4-neon",
    name: "Gemini 4 Neon",
    shortName: "Neon",
    isDefault: true,
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "effort",
          label: "Effort",
          type: "select" as const,
          options: [
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
          ],
        },
      ],
    },
  },
  {
    slug: "gemini-4-flash",
    name: "Gemini 4 Flash",
    shortName: "Flash",
    isCustom: false,
    capabilities: null,
  },
];

const claudeModels = [
  {
    slug: "claude-opus-5",
    name: "Claude Opus 5",
    shortName: "Opus 5",
    isDefault: true,
    isCustom: false,
    capabilities: null,
  },
];

const agyProvider: ServerProvider = {
  instanceId: AGY_ID,
  driver: ProviderDriverKind.make("antigravity"),
  displayName: "Antigravity",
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
    sharedBackend: true,
  },
  models: agyModels,
  slashCommands: [],
  skills: [],
};

const claudeProvider: ServerProvider = {
  instanceId: CLAUDE_ID,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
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
  models: claudeModels,
  slashCommands: [],
  skills: [],
};

const entries = deriveProviderInstanceEntries([agyProvider, claudeProvider]);
const modelOptionsByInstance = new Map<
  ProviderInstanceId,
  ReadonlyArray<(typeof agyModels)[number] | (typeof claudeModels)[number]>
>([
  [AGY_ID, agyModels],
  [CLAUDE_ID, claudeModels],
]);

const liveSnapshot: SharedBackendStatusSnapshot = {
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
      completedTurns: 12,
      contextTokens: 140_000,
      contextLimitTokens: 300_000,
      cacheHitRate: 0.84,
      anchorCwd: "/Users/me/acme",
      activeWorktreeCount: 2,
      startedAt: NOW,
      updatedAt: NOW,
      lastError: null,
    },
  ],
  threads: [],
};

function makeSharedBackendConfig(
  overrides: Partial<SharedBackendModelPickerConfig> = {},
): SharedBackendModelPickerConfig {
  return {
    environmentId: ENV_ID,
    settings: {
      chatMode: "shared-backend",
      sharedBackend: {
        ...DEFAULT_SERVER_SETTINGS.sharedBackend,
        maxActiveThreads: 4,
        instances: {
          [AGY_ID]: {
            modelSelection: {
              instanceId: AGY_ID,
              model: "gemini-4-neon",
              options: [{ id: "effort", value: "high" }],
            },
          },
        },
      },
    },
    snapshot: liveSnapshot,
    onUpdateInstanceModel: vi.fn(),
    onSetConcurrency: vi.fn(),
    onOpenSettings: vi.fn(),
    ...overrides,
  };
}

describe("ProviderModelPicker & ModelPickerContent in Shared Backend mode", () => {
  it("keeps Standard mode and non-chat callers completely unchanged", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <ProviderModelPicker
          activeInstanceId={AGY_ID}
          model="gemini-4-neon"
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={modelOptionsByInstance}
          onInstanceModelChange={() => undefined}
        />,
      );
    });

    expect(container.querySelector('[data-shared-backend-trigger-badge="true"]')).toBeNull();
    expect(container.querySelector('[data-shared-backend-mode="true"]')).toBeNull();

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("renders compact Shared pool badge on supporting provider and Dedicated badge on unsupported provider", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const sharedBackend = makeSharedBackendConfig();

    act(() => {
      root.render(
        <ProviderModelPicker
          environmentId={ENV_ID}
          activeInstanceId={AGY_ID}
          model="gemini-4-neon"
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={modelOptionsByInstance}
          sharedBackend={sharedBackend}
          onInstanceModelChange={() => undefined}
        />,
      );
    });

    const badge = container.querySelector('[data-shared-backend-trigger-badge="true"]');
    expect(badge?.textContent).toBe("Shared · 2/4 · +1q");

    act(() => {
      root.render(
        <ProviderModelPicker
          environmentId={ENV_ID}
          activeInstanceId={CLAUDE_ID}
          model="claude-opus-5"
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={modelOptionsByInstance}
          sharedBackend={sharedBackend}
          onInstanceModelChange={() => undefined}
        />,
      );
    });

    const dedicatedBadge = container.querySelector('[data-shared-backend-trigger-badge="true"]');
    expect(dedicatedBadge?.textContent).toBe("Dedicated");

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("renders Shared Backend picker banner, live pool status, dedicated indicator, concurrency stepping, and pool-scoped model updates", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onInstanceModelChange = vi.fn();
    const onUpdateInstanceModel = vi.fn();
    const onSetConcurrency = vi.fn();
    const onOpenSettings = vi.fn();
    const sharedBackend = makeSharedBackendConfig({
      onUpdateInstanceModel,
      onSetConcurrency,
      onOpenSettings,
    });

    act(() => {
      root.render(
        <ModelPickerContent
          environmentId={ENV_ID}
          activeInstanceId={CLAUDE_ID}
          model="claude-opus-5"
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={modelOptionsByInstance}
          terminalOpen={false}
          sharedBackend={sharedBackend}
          onInstanceModelChange={onInstanceModelChange}
        />,
      );
    });

    expect(container.querySelector('[data-model-picker-mode="shared-backend"]')).not.toBeNull();
    expect(container.textContent).toContain("Shared Backend");
    expect(container.textContent).toContain("2/4 active");
    expect(container.textContent).toContain("1 queued");
    expect(container.textContent).toContain("84% cache hit");
    expect(container.textContent).toContain("2 worktrees");
    expect(container.textContent).toContain("Dedicated session");

    // The highlighted option is exposed to assistive tech, and the pool-scoped
    // "Change shared model" action is not nested inside an option.
    const combobox = container.querySelector('input[role="combobox"]');
    const activeId = combobox?.getAttribute("aria-activedescendant");
    expect(activeId).toBeTruthy();
    expect(container.querySelector(`[id="${activeId}"]`)?.getAttribute("role")).toBe("option");
    expect(
      container.querySelector('[role="option"] [data-shared-backend-change-model]'),
    ).toBeNull();

    // Stepping concurrency calls onSetConcurrency(5).
    const incButton = container.querySelector(
      'button[aria-label="Increase shared backend concurrency"]',
    ) as HTMLButtonElement;
    expect(incButton).not.toBeNull();
    await act(async () => {
      incButton.click();
    });
    expect(onSetConcurrency).toHaveBeenCalledWith(5);

    // Selecting supporting provider switches chat directly to its shared model.
    const agyRowButton = container.querySelector(
      `[data-shared-backend-provider-row="${AGY_ID}"] button`,
    ) as HTMLButtonElement;
    act(() => {
      agyRowButton.click();
    });
    expect(onInstanceModelChange).toHaveBeenCalledWith(AGY_ID, "gemini-4-neon");

    // Clicking "Change shared model" shows explicit pool-scope copy and updates shared config.
    const changeModelButton = container.querySelector(
      `[data-shared-backend-change-model="${AGY_ID}"]`,
    ) as HTMLButtonElement;
    act(() => {
      changeModelButton.click();
    });

    const warning = container.querySelector('[data-shared-backend-pool-scope-warning="true"]');
    expect(warning?.textContent).toContain(
      "Updates the shared backend model for all chats using Antigravity. Active turns finish before rotating.",
    );

    const flashOption = container.querySelector(
      '[data-shared-backend-model-option="gemini-4-flash"]',
    ) as HTMLButtonElement;
    act(() => {
      flashOption.click();
    });

    // Picking a model only stages it; the pool changes on Apply.
    expect(onUpdateInstanceModel).not.toHaveBeenCalled();
    expect(
      container.querySelector(`[data-shared-backend-pending-change="${AGY_ID}"]`)?.textContent,
    ).toContain("Gemini");
    act(() => {
      (
        container.querySelector('[data-shared-backend-apply-model="true"]') as HTMLButtonElement
      ).click();
    });

    expect(onUpdateInstanceModel).toHaveBeenCalledWith(
      AGY_ID,
      expect.objectContaining({ instanceId: AGY_ID, model: "gemini-4-flash" }),
    );
    // Pool-scoped: this chat is on Claude, so it must not be moved to Antigravity.
    expect(onInstanceModelChange).toHaveBeenCalledTimes(1);
    expect(onInstanceModelChange).not.toHaveBeenCalledWith(AGY_ID, "gemini-4-flash");
    // The picker returns to the pool list so the user can pick a row deliberately.
    expect(container.querySelector('[data-shared-backend-pool-scope-warning="true"]')).toBeNull();
    expect(
      container.querySelector(`[data-shared-backend-provider-row="${AGY_ID}"]`),
    ).not.toBeNull();

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("keeps a chat already on the pool in step with a Change shared model update", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onInstanceModelChange = vi.fn();
    const onUpdateInstanceModel = vi.fn();

    act(() => {
      root.render(
        <ModelPickerContent
          environmentId={ENV_ID}
          activeInstanceId={AGY_ID}
          model="gemini-4-neon"
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={modelOptionsByInstance}
          terminalOpen={false}
          sharedBackend={makeSharedBackendConfig({ onUpdateInstanceModel })}
          onInstanceModelChange={onInstanceModelChange}
        />,
      );
    });

    act(() => {
      (
        container.querySelector(
          `[data-shared-backend-change-model="${AGY_ID}"]`,
        ) as HTMLButtonElement
      ).click();
    });
    act(() => {
      (
        container.querySelector(
          '[data-shared-backend-model-option="gemini-4-flash"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(onUpdateInstanceModel).not.toHaveBeenCalled();
    expect(onInstanceModelChange).not.toHaveBeenCalled();
    act(() => {
      (
        container.querySelector('[data-shared-backend-apply-model="true"]') as HTMLButtonElement
      ).click();
    });

    expect(onUpdateInstanceModel).toHaveBeenCalledWith(
      AGY_ID,
      expect.objectContaining({ instanceId: AGY_ID, model: "gemini-4-flash" }),
    );
    expect(onInstanceModelChange).toHaveBeenCalledWith(AGY_ID, "gemini-4-flash");

    act(() => {
      root.unmount();
    });
    container.remove();
  });
});
