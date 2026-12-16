import {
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
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../index.css";
import { expectSeparateTargets } from "../../../test/browserGeometry";

// Phone-width layout of Settings → Chat Mode and the per-provider shared model
// rows in the web app (the home-screen PWA).

const fixture = vi.hoisted(() => ({
  environmentId: "env-1",
  providers: [] as ServerProvider[],
  snapshot: null as SharedBackendStatusSnapshot | null,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...rest }: { to?: string; children?: React.ReactNode }) => (
    <a href={typeof to === "string" ? to : "#"} {...rest}>
      {children}
    </a>
  ),
  useBlocker: () => undefined,
}));
vi.mock("../../state/entities", () => ({ useThreadShellsWhen: () => [] }));
vi.mock("../../state/sharedBackendDraft", async () => {
  const { EMPTY_SHARED_BACKEND_DRAFT } =
    await import("@t3tools/client-runtime/state/shared-backend-selectors");
  return { useSharedBackendDraft: () => [EMPTY_SHARED_BACKEND_DRAFT, () => undefined] };
});
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => fixture.environmentId,
}));
vi.mock("../../state/server", () => ({ primaryServerProvidersAtom: "providersAtom" }));
vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) => (atom === "providersAtom" ? fixture.providers : null),
}));
vi.mock("../../hooks/useSettings", async () => {
  const { DEFAULT_UNIFIED_SETTINGS } = await import("@t3tools/contracts/settings");
  return {
    usePrimarySettings: () => ({
      ...DEFAULT_UNIFIED_SETTINGS,
      chatMode: "shared-backend",
      sharedBackend: { ...DEFAULT_UNIFIED_SETTINGS.sharedBackend, maxActiveThreads: 16 },
    }),
    useUpdatePrimarySettings: () => () => undefined,
  };
});
vi.mock("../../state/sharedBackend", () => ({
  useSharedBackendSnapshot: () => fixture.snapshot,
  useSharedBackendCommands: () => ({
    setChatMode: vi.fn(),
    setConcurrency: vi.fn(),
    rotatePool: vi.fn(),
    stopPool: vi.fn(),
    setInstanceModel: vi.fn(),
  }),
}));

import {
  GeneralChatModeRow,
  SharedBackendModelsSettings,
} from "./panels/SharedBackendSettingsSection";

const ENV_ID = EnvironmentId.make("env-1");
const AGY_ID = ProviderInstanceId.make("antigravity");
const CLAUDE_ID = ProviderInstanceId.make("claudeAgent");
const NOW = IsoDateTime.make("2026-12-15T12:00:00.000Z");

const capabilities = {
  taskStop: true,
  textGeneration: true,
  threadRollback: true,
  threadFork: false,
  modelSwitchRequiresNewThread: false,
} as const;
const effort = {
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
};
const provider = (
  instanceId: ProviderInstanceId,
  driver: string,
  displayName: string,
  sharedBackend: boolean,
  model: { slug: string; name: string },
): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make(driver),
  displayName,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", email: "work@example.com" },
  checkedAt: NOW,
  runtimeCapabilities: { ...capabilities, sharedBackend },
  models: [{ ...model, isDefault: true, isCustom: false, capabilities: effort }],
  slashCommands: [],
  skills: [],
});

fixture.providers = [
  provider(AGY_ID, "antigravity", "Antigravity", true, {
    slug: "gemini-4-neon-extended-context",
    name: "Gemini 4 Neon (Extended Context Preview)",
  }),
  provider(CLAUDE_ID, "claudeAgent", "Claude", false, {
    slug: "claude-sonnet",
    name: "Claude Sonnet",
  }),
];
fixture.snapshot = {
  chatMode: "shared-backend",
  updatedAt: NOW,
  pools: [
    {
      poolId: SharedBackendPoolId.make("pool-agy"),
      instanceId: AGY_ID,
      trustBoundaryKey: "default",
      modelSelection: { instanceId: AGY_ID, model: "gemini-4-neon-extended-context" },
      state: "error",
      maxActiveThreads: 16,
      activeThreadIds: [ThreadId.make("t1"), ThreadId.make("t2")],
      queuedThreadIds: [ThreadId.make("t3")],
      completedTurns: 6,
      contextTokens: 90_000,
      contextLimitTokens: 300_000,
      cacheHitRate: 0.91,
      anchorCwd: "/Users/me/acme",
      activeWorktreeCount: 2,
      startedAt: NOW,
      updatedAt: NOW,
      lastError:
        "agy exited: connect ECONNREFUSED 10.0.0.12:8443 via build-proxy.internal:3128 " +
        "for work@example.com at Socket.connect (node:net:1:1) at TCPConnectWrap.afterConnect",
    },
  ],
  threads: [],
};

it.each([320, 360, 390, 430])(
  "keeps Chat Mode and shared model controls on screen at %i px",
  async (width) => {
    // Tall enough to hold the whole section, so every control can be hit-tested.
    await page.viewport(width, 1800);
    const container = document.createElement("div");
    container.className = "dark bg-background px-4";
    document.body.append(container);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <div className="flex flex-col gap-4">
            <GeneralChatModeRow />
            <SharedBackendModelsSettings environmentId={ENV_ID} />
          </div>,
        ),
      );
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
      // Reveal buttons inside the clamped pool error may sit on a hidden line;
      // the clamp itself is asserted below.
      const controls = Array.from(
        container.querySelectorAll("button, [role='combobox'], a, input"),
      ).filter(
        (element) =>
          element.getBoundingClientRect().width > 1 &&
          !element.closest("[data-shared-backend-pool-error]"),
      );
      expect(controls.length).toBeGreaterThan(0);
      expectSeparateTargets(controls);
      for (const element of container.querySelectorAll<HTMLElement>("*")) {
        const rect = element.getBoundingClientRect();
        if (!rect.width) continue;
        expect(rect.right, element.className.toString().slice(0, 60)).toBeLessThanOrEqual(
          innerWidth + 0.5,
        );
      }
      // The pool error is clamped to two lines, however long the stack dump.
      const poolError = container.querySelector<HTMLElement>("[data-shared-backend-pool-error]")!;
      // A line holding a reveal button is taller than plain text; size by the tallest box.
      const lineHeight = Math.max(
        Number.parseFloat(getComputedStyle(poolError).lineHeight),
        ...Array.from(poolError.children, (child) => child.getBoundingClientRect().height),
      );
      expect(poolError.getBoundingClientRect().height).toBeLessThanOrEqual(2 * lineHeight + 1);
      // Unclamped, this error wraps to several more lines at phone width.
      expect(poolError.scrollHeight).toBeGreaterThan(poolError.clientHeight);
      // The raw pool error never reaches the screen with its host, IP or email.
      expect(container.textContent).not.toContain("10.0.0.12");
      expect(container.textContent).not.toContain("build-proxy.internal");
      expect(container.textContent).not.toContain("work@example.com");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);
