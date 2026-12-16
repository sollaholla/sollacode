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
  providers: [] as ServerProvider[],
  snapshot: null as SharedBackendStatusSnapshot | null,
  updateSettings: vi.fn(),
  setChatMode: vi.fn(async () => ({ _tag: "Success" })),
  setConcurrency: vi.fn(async () => ({ _tag: "Success" })),
  setInstanceModel: vi.fn(async () => ({ _tag: "Success" })),
  rotatePool: vi.fn(async () => ({ _tag: "Success" })),
  stopPool: vi.fn(async () => ({ _tag: "Success" })),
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
}));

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

    const rotateButton = container.querySelector(
      'button[aria-label="Rotate Antigravity shared pool"]',
    ) as HTMLButtonElement;
    await act(async () => {
      rotateButton.click();
    });
    expect(settingsFixture.rotatePool).toHaveBeenCalledWith({ instanceId: AGY_ID });

    const stopButton = container.querySelector(
      'button[aria-label="Drain and stop Antigravity shared pool"]',
    ) as HTMLButtonElement;
    await act(async () => {
      stopButton.click();
    });
    expect(settingsFixture.stopPool).toHaveBeenCalledWith({ instanceId: AGY_ID });

    act(() => root.unmount());
    container.remove();
  });
});
