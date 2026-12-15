// @vitest-environment happy-dom
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId, TurnId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { navigateMock, toastAddMock, toastCloseMock, isBrowserPushEnabledMock, stateRef } =
  vi.hoisted(() => ({
    navigateMock: vi.fn(),
    toastAddMock: vi.fn(() => "toast-1"),
    toastCloseMock: vi.fn(),
    isBrowserPushEnabledMock: vi.fn(() => false),
    stateRef: {
      bootstrapped: false,
      threads: [] as EnvironmentThreadShell[],
      pathname: "/studio/other",
    },
  }));

vi.mock("@tanstack/react-router", () => ({
  useLocation: (options?: { select?: (location: { pathname: string }) => string }) =>
    options?.select
      ? options.select({ pathname: stateRef.pathname })
      : { pathname: stateRef.pathname },
  useNavigate: () => navigateMock,
}));

vi.mock("../../state/entities", () => ({
  useAllEnvironmentShellsBootstrapped: () => stateRef.bootstrapped,
  useThreadShells: () => stateRef.threads,
}));

vi.mock("../../browser/webPush", () => ({
  isBrowserPushEnabled: isBrowserPushEnabledMock,
}));

vi.mock("../ui/toast", () => ({
  toastManager: {
    add: toastAddMock,
    close: toastCloseMock,
  },
}));

import { newUsageLimitNotices, UsageLimitNotificationHost } from "./UsageLimitNotificationHost";

const envId = EnvironmentId.make("studio");

function makeThread(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: envId,
    id: ThreadId.make(id),
    projectId: ProjectId.make("project"),
    title: `Chat ${id}`,
    modelSelection: {
      instanceId: ProviderInstanceId.make("claude_2"),
      model: "claude-opus-5-5",
    },
    runtimeMode: "full-access",
    interactionMode: "agent",
    branch: null,
    worktreePath: null,
    latestTurn: {
      turnId: TurnId.make(`turn-${id}-1`),
      state: "error",
      requestedAt: "2026-11-30T10:00:00.000Z",
      startedAt: "2026-11-30T10:00:00.000Z",
      completedAt: "2026-11-30T10:00:01.000Z",
      assistantMessageId: null,
    },
    createdAt: "2026-11-30T09:00:00.000Z",
    updatedAt: "2026-11-30T10:00:01.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    session: {
      threadId: ThreadId.make(id),
      status: "error",
      providerName: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claude_2"),
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: "You've hit your weekly limit · resets Dec 5 at 1am · out of usage credits",
      updatedAt: "2026-11-30T10:00:01.000Z",
    },
    latestUserMessageAt: "2026-11-30T10:00:00.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  };
}

describe("UsageLimitNotificationHost", () => {
  let container: HTMLDivElement;
  let root: Root;
  let shownNotifications: Array<{
    readonly title: string;
    readonly options: NotificationOptions | undefined;
    readonly listeners: Map<string, () => void>;
    readonly close: ReturnType<typeof vi.fn>;
  }>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stateRef.bootstrapped = false;
    stateRef.threads = [];
    stateRef.pathname = "/studio/other";
    navigateMock.mockReset();
    toastAddMock.mockClear();
    toastCloseMock.mockClear();
    isBrowserPushEnabledMock.mockReset().mockReturnValue(false);
    shownNotifications = [];

    class FakeNotification {
      static permission: NotificationPermission = "granted";
      readonly close = vi.fn();
      private readonly listeners = new Map<string, () => void>();
      constructor(title: string, options?: NotificationOptions) {
        shownNotifications.push({ title, options, listeners: this.listeners, close: this.close });
      }
      addEventListener(event: string, listener: () => void) {
        this.listeners.set(event, listener);
      }
    }
    vi.stubGlobal("Notification", FakeNotification);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("extracts only unseen usage-locked notices ordered newest first", () => {
    const older = makeThread("a", {
      session: {
        ...makeThread("a").session!,
        updatedAt: "2026-11-30T09:00:00.000Z",
      },
    });
    const newer = makeThread("b", {
      session: {
        ...makeThread("b").session!,
        status: "stopped",
        updatedAt: "2026-11-30T10:00:00.000Z",
      },
    });
    const outage = makeThread("c", {
      session: {
        ...makeThread("c").session!,
        lastError: "API error: 503 overloaded",
      },
    });
    const acpHandshake = makeThread("d", {
      session: {
        ...makeThread("d").session!,
        lastError:
          'logout":{}},"_meta":{"antigravity":{"tier":true,"turnUsage":true}}},"agentInfo":{"name":"Antigravity ACP Server"},"authMethods":[]}\nI1214 22:43:51.655360 84 auth.go:322] applyAuthResult: email=work@example.com, quotaProject=',
      },
    });
    const vibeDeploy = makeThread("vibe-deploy:release-1", { title: "Deploy main" });
    const vibeBuilder = makeThread("vibe-item:item-1:worker", { title: "Builder" });
    const settled = makeThread("settled-1", {
      title: "Settled thread",
      settledOverride: "settled",
      settledAt: "2026-11-30T10:05:00.000Z",
    });
    const notices = newUsageLimitNotices(
      [older, newer, outage, acpHandshake, vibeDeploy, vibeBuilder, settled],
      new Set(),
    );
    expect(notices.map((notice) => notice.thread.id)).toEqual(["b", "a"]);
  });

  it("seeds existing pauses silently on boot and announces new pauses with a toast in foreground", async () => {
    const existing = makeThread("existing");
    stateRef.bootstrapped = true;
    stateRef.threads = [existing];

    await act(async () => {
      root.render(<UsageLimitNotificationHost />);
    });
    expect(toastAddMock).not.toHaveBeenCalled();
    expect(shownNotifications).toHaveLength(0);

    const fresh = makeThread("fresh", { title: "Acme API" });
    stateRef.threads = [existing, fresh];
    await act(async () => {
      root.render(<UsageLimitNotificationHost />);
    });

    expect(toastAddMock).toHaveBeenCalledTimes(1);
    expect(toastAddMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "warning",
        title: "Paused on a usage limit",
        description: "Acme API paused on a usage limit. Open to switch models or accounts.",
      }),
    );

    // Reaping the same pause must not fire a second toast.
    stateRef.threads = [
      existing,
      {
        ...fresh,
        session: {
          ...fresh.session!,
          status: "stopped",
          updatedAt: "2026-11-30T10:35:00.000Z",
        },
      },
    ];
    await act(async () => {
      root.render(<UsageLimitNotificationHost />);
    });
    expect(toastAddMock).toHaveBeenCalledTimes(1);
  });

  it("sends a coalesced native desktop notification in the background unless web push is enabled", async () => {
    stateRef.bootstrapped = true;
    stateRef.threads = [];
    await act(async () => {
      root.render(<UsageLimitNotificationHost />);
    });

    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    stateRef.threads = [
      makeThread("one", { title: "Acme API" }),
      makeThread("two", { title: "Studio Docs" }),
    ];
    await act(async () => {
      root.render(<UsageLimitNotificationHost />);
    });

    expect(toastAddMock).not.toHaveBeenCalled();
    expect(shownNotifications).toHaveLength(1);
    expect(shownNotifications[0]?.title).toBe("2 chats paused on a usage limit");
    expect(shownNotifications[0]?.options?.tag).toBe("usage-limit:studio:claude_2");

    // Clicking the notification focuses and navigates to the lead chat.
    shownNotifications[0]?.listeners.get("click")?.();
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(shownNotifications[0]?.close).toHaveBeenCalledTimes(1);

    // When browser web push is active for this environment, skip native Notification.
    isBrowserPushEnabledMock.mockReturnValue(true);
    stateRef.threads = [...stateRef.threads, makeThread("three", { title: "Third" })];
    await act(async () => {
      root.render(<UsageLimitNotificationHost />);
    });
    expect(shownNotifications).toHaveLength(1);
  });
});
