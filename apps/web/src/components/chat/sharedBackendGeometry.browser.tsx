import type { ThreadSharedBackendState } from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  EnvironmentId,
  IsoDateTime,
  SharedBackendPoolId,
  ProviderInstanceId,
  ThreadId,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../index.css";
import { expectSeparateTargets } from "../../../test/browserGeometry";

// Phone-width layout of the Shared Backend surfaces in the web app (the
// home-screen PWA). Neighbouring header controls are stubbed as the 32px
// square buttons they collapse to below `sm`.

const fixture = vi.hoisted(() => ({
  environmentId: "env-1",
  chatMode: "shared-backend" as "standard" | "shared-backend",
  snapshot: null as SharedBackendStatusSnapshot | null,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...rest }: { to?: string; children?: React.ReactNode }) => (
    <a href={typeof to === "string" ? to : "#"} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("../GitActionsControl", () => ({
  default: () => (
    <button type="button" aria-label="Git actions" className="size-8 shrink-0 rounded-md border" />
  ),
}));
vi.mock("../ProjectScriptsControl", () => ({
  ProjectScriptsControlForProject: () => (
    <button
      type="button"
      aria-label="Project scripts"
      className="size-8 shrink-0 rounded-md border"
    />
  ),
}));
vi.mock("./OpenInPicker", () => ({
  OpenInPicker: () => (
    <button type="button" aria-label="Open in" className="size-8 shrink-0 rounded-md border" />
  ),
}));
vi.mock("./HostVitalsChip", () => ({ HostVitalsChip: () => null }));
vi.mock("../ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../remoteControl/RemoteConnectionControl", () => ({
  RemoteConnectionControl: () => null,
}));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => fixture.environmentId,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { configValueAtom: () => "configAtom" },
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts");
  return {
    ...(await importOriginal<typeof import("@effect/atom-react")>()),
    useAtomValue: (atom: unknown) =>
      atom === "configAtom"
        ? {
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              chatMode: fixture.chatMode,
              sharedBackend: { ...DEFAULT_SERVER_SETTINGS.sharedBackend, maxActiveThreads: 16 },
            },
            providers: [],
          }
        : null,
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

import { ChatHeader } from "./ChatHeader";
import { SharedBackendQueueChip } from "./SharedBackendQueueChip";

const ENV_ID = EnvironmentId.make("env-1");
const AGY_ID = ProviderInstanceId.make("antigravity");
const NOW = IsoDateTime.make("2026-12-15T12:00:00.000Z");
const POOL_ID = SharedBackendPoolId.make("pool-agy");

const SNAPSHOT: SharedBackendStatusSnapshot = {
  chatMode: "shared-backend",
  updatedAt: NOW,
  pools: [
    {
      poolId: POOL_ID,
      instanceId: AGY_ID,
      trustBoundaryKey: "default",
      modelSelection: { instanceId: AGY_ID, model: "gemini-4-neon" },
      state: "active",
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
      lastError: null,
    },
  ],
  threads: [],
};
fixture.snapshot = SNAPSHOT;

const PHONE_WIDTHS = [320, 360, 390, 430] as const;

async function mount(node: React.ReactNode) {
  const container = document.createElement("div");
  container.className = "dark bg-background";
  document.body.append(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(container);
  await act(async () => root.render(node));
  return {
    container,
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    },
  };
}

function busyHeader() {
  return (
    <header className="workspace-topbar flex pr-3 pl-3">
      <ChatHeader
        activeThreadEnvironmentId={ENV_ID}
        activeThreadId={ThreadId.make("thread-1")}
        activeThreadTitle="Tighten the release checklist for the Acme mobile app"
        activeProjectName="Acme mobile app"
        activeProjectCwd="/Users/me/acme"
        openInCwd="/Users/me/acme"
        activeProjectScripts={[]}
        preferredScriptId={null}
        keybindings={[]}
        availableEditors={[]}
        rightPanelOpen={false}
        gitCwd="/Users/me/acme"
        onNewThreadInProject={vi.fn()}
        onRunProjectScript={vi.fn()}
        onAddProjectScript={vi.fn()}
        onUpdateProjectScript={vi.fn()}
        onDeleteProjectScript={vi.fn()}
      />
    </header>
  );
}

it.each(PHONE_WIDTHS)(
  "fits the Shared Backend status in a busy chat header at %i px",
  async (width) => {
    await page.viewport(width, 800);
    const view = await mount(busyHeader());
    try {
      const trigger = view.container.querySelector<HTMLElement>(
        '[data-shared-backend-header-control="true"]',
      );
      expect(trigger).not.toBeNull();
      expect(trigger!.getAttribute("aria-label")).toBe(
        "Shared Backend status: Shared · 2/16 · +1q",
      );

      const header = view.container.querySelector("header")!;
      expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth);
      const buttons = Array.from(view.container.querySelectorAll("header button, header a"));
      expectSeparateTargets(buttons.filter((element) => element.getBoundingClientRect().width > 0));

      // Narrow headers show the counts beside the pool icon, never a clipped label.
      const compact = trigger!.querySelector<HTMLElement>(
        '[data-shared-backend-header-badge="compact"]',
      )!;
      const full = trigger!.querySelector<HTMLElement>(
        '[data-shared-backend-header-badge="full"]',
      )!;
      expect(compact.textContent).toBe("2/16 +1q");
      expect(full.getBoundingClientRect().width).toBe(0);
      expect(compact.scrollWidth).toBeLessThanOrEqual(compact.clientWidth + 1);
    } finally {
      await view.unmount();
    }
  },
);

it("shows the full Shared Backend status on a desktop-width header", async () => {
  await page.viewport(1280, 800);
  const view = await mount(busyHeader());
  try {
    const full = view.container.querySelector<HTMLElement>(
      '[data-shared-backend-header-badge="full"]',
    )!;
    const compact = view.container.querySelector<HTMLElement>(
      '[data-shared-backend-header-badge="compact"]',
    )!;
    expect(full.textContent).toBe("Shared · 2/16 · +1q");
    expect(full.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(compact.getBoundingClientRect().width).toBe(0);
  } finally {
    await view.unmount();
  }
});

it.each(PHONE_WIDTHS)(
  "keeps the queued chip and its Cancel action on screen at %i px",
  async (width) => {
    await page.viewport(width, 800);
    const state: ThreadSharedBackendState = {
      threadId: ThreadId.make("thread-1"),
      poolId: POOL_ID,
      instanceId: AGY_ID,
      phase: "queued",
      queuePosition: 12,
      queueDepth: 14,
      poolState: "active",
      poolAnchorCwd: "/Users/me/acme",
      poolActiveWorktreeCount: 2,
      workingDirectory: "/Users/me/acme",
      worktreePath: null,
      branch: null,
      statusLabel: "Queued #12 of 14 on Shared Backend",
    };
    const view = await mount(
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 px-3">
        <SharedBackendQueueChip state={state} onCancel={vi.fn()} />
        <span className="inline-flex h-6 items-center rounded-full border px-2 text-[11px]">
          2 queued messages
        </span>
      </div>,
    );
    try {
      const chip = view.container.querySelector<HTMLElement>(
        '[data-shared-backend-queue-chip="true"]',
      )!;
      const cancel = chip.querySelector<HTMLButtonElement>(
        '[data-shared-backend-queue-cancel="true"]',
      )!;
      expect(chip.getBoundingClientRect().right).toBeLessThanOrEqual(innerWidth);
      expectSeparateTargets([cancel]);
      expect(cancel.getBoundingClientRect().width).toBeGreaterThan(0);
      expect(chip.textContent).toContain("Cancel");
    } finally {
      await view.unmount();
    }
  },
);
