// @vitest-environment happy-dom
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  configs: new Map([["env", { vibeBoards: true }]]),
  overview: {} as unknown,
  listeners: new Set<() => void>(),
  add: vi.fn(() => "warning"),
  close: vi.fn(),
  update: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@effect/atom-react", async () => {
  const React = await import("react");
  return {
    useAtomValue: (atom: unknown) =>
      React.useSyncExternalStore(
        (listener) => {
          fixture.listeners.add(listener);
          return () => fixture.listeners.delete(listener);
        },
        () => (atom === fixture.configs ? atom : fixture.overview),
      ),
  };
});
vi.mock("@tanstack/react-router", () => ({
  useLocation: () => "/chat",
  useNavigate: () => fixture.navigate,
}));
vi.mock("../../state/entities", () => ({ useProjects: () => [] }));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: fixture.configs }));
vi.mock("../../state/vibe", () => ({ vibeEnvironment: { overview: () => ({}) } }));
vi.mock("../../browser/webPush", () => ({ isBrowserPushEnabled: () => false }));
vi.mock("../ui/toast", () => ({ toastManager: fixture }));

import { VibeNotificationHost } from "./VibeNotificationHost";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([true, false])(
  "keeps unresolved group members and retargets their action on reconnect (focused %s)",
  async (focused) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(document, "hasFocus").mockReturnValue(focused);
    const notify = vi.fn();
    const dismiss = vi.fn();
    let click: (() => void) | undefined;
    vi.spyOn(window, "focus").mockImplementation(() => {});
    vi.stubGlobal(
      "Notification",
      class {
        static permission = "granted";
        constructor(title: string, options: NotificationOptions) {
          notify(title, options);
        }
        private onClose?: () => void;
        addEventListener(event: string, listener: () => void) {
          if (event === "close") this.onClose = listener;
          if (event === "click") click = listener;
        }
        close() {
          dismiss();
          this.onClose?.();
        }
      },
    );
    const root = createRoot(document.createElement("div"));
    const render = async (projects: string[] | null) => {
      fixture.overview =
        projects === null
          ? AsyncResult.initial()
          : AsyncResult.success({
              boards: projects.map((projectId) => ({
                projectId,
                attentionItems: [
                  {
                    itemId: projectId,
                    kind: "dispatch-failed",
                    at: "2026-01-01T00:00:00.000Z",
                    title: projectId,
                    message: "Check the chat and retry.",
                  },
                ],
              })),
            });
      await act(async () => {
        for (const listener of fixture.listeners) listener();
        root.render(<VibeNotificationHost />);
      });
    };
    try {
      await render([]);
      await render(["first", "second"]);
      await render(null);
      await render(["first", "second"]);
      expect(fixture.add).toHaveBeenCalledTimes(focused ? 1 : 0);
      expect(notify).toHaveBeenCalledTimes(focused ? 0 : 1);
      expect(fixture.close).not.toHaveBeenCalled();
      expect(dismiss).not.toHaveBeenCalled();
      await render(null);
      await render(["second"]);
      await render(["second"]);
      const description =
        "second: The agent could not start, so retry, or switch its model if it happens again.";
      if (focused) {
        expect(fixture.update).toHaveBeenCalledTimes(1);
        expect(fixture.update).toHaveBeenCalledWith(
          "warning",
          expect.objectContaining({ description }),
        );
        expect(fixture.close).not.toHaveBeenCalled();
      } else {
        expect(notify).toHaveBeenCalledTimes(2);
        expect(notify).toHaveBeenLastCalledWith(
          expect.stringContaining("needs attention"),
          expect.objectContaining({ body: description, silent: true }),
        );
      }
      await render([]);
      await render([]);
      if (focused) {
        expect(fixture.close).toHaveBeenCalledTimes(1);
        expect(fixture.close).toHaveBeenCalledWith("warning");
      } else {
        expect(dismiss).toHaveBeenCalledTimes(2);
      }

      // A single warning still closes directly without a replacement.
      await render(["single"]);
      await render(null);
      await render([]);
      expect(fixture.update).toHaveBeenCalledTimes(focused ? 1 : 0);
      expect(fixture.close).toHaveBeenCalledTimes(focused ? 2 : 0);
      expect(dismiss).toHaveBeenCalledTimes(focused ? 0 : 3);

      // Repeat with fresh keys to exercise the surviving action before dismissal.
      await render(["third", "fourth"]);
      await render(["fourth"]);
      if (focused) fixture.update.mock.lastCall?.[1].actionProps.onClick();
      else click?.();
      expect(fixture.navigate).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { environmentId: "env", projectId: "fourth" },
        }),
      );
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it.each([true, false])(
  "immediately dismisses stale stop/unaddressed alerts on resume while keeping genuine terminal stops (focused %s)",
  async (focused) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(document, "hasFocus").mockReturnValue(focused);
    const notify = vi.fn();
    const dismiss = vi.fn();
    vi.spyOn(window, "focus").mockImplementation(() => {});
    vi.stubGlobal(
      "Notification",
      class {
        static permission = "granted";
        constructor(title: string, options: NotificationOptions) {
          notify(title, options);
        }
        private onClose?: () => void;
        addEventListener(event: string, listener: () => void) {
          if (event === "close") this.onClose = listener;
        }
        close() {
          dismiss();
          this.onClose?.();
        }
      },
    );
    const root = createRoot(document.createElement("div"));
    const renderItems = async (
      attentionItems: ReadonlyArray<{
        itemId: string;
        kind: string;
        at: string;
        title: string;
        message: string;
      }>,
    ) => {
      fixture.overview = AsyncResult.success({
        boards: [{ projectId: "proj-1", attentionItems }],
      });
      await act(async () => {
        for (const listener of fixture.listeners) listener();
        root.render(<VibeNotificationHost />);
      });
    };
    try {
      await renderItems([]);

      // Reviewer-edit cancellation never surfaces an on-screen alert.
      await renderItems([
        {
          itemId: "cancelled-item",
          kind: "reviewer-edit-cancelled",
          at: "2026-01-01T00:00:00.000Z",
          title: "Cancelled",
          message: "Cancelled automatically.",
        },
      ]);
      expect(fixture.add).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();

      // If a stopped/unaddressed notice lands right before auto-resume clears it, dismiss immediately.
      await renderItems([
        {
          itemId: "item-1",
          kind: "turn-failed",
          at: "2026-01-01T00:01:00.000Z",
          title: "Item One",
          message: "Shared provider ended without an addressed reply.",
        },
      ]);
      expect(fixture.add).toHaveBeenCalledTimes(focused ? 1 : 0);
      expect(notify).toHaveBeenCalledTimes(focused ? 0 : 1);

      // Item resumes and disappears from attentionItems -> stale toast / desktop notification closes.
      await renderItems([]);
      if (focused) {
        expect(fixture.close).toHaveBeenCalledTimes(1);
        expect(fixture.close).toHaveBeenCalledWith("warning");
      } else {
        expect(dismiss).toHaveBeenCalledTimes(1);
      }

      // Genuine terminal stop (exhausted retries / manual stop) still notifies normally.
      await renderItems([
        {
          itemId: "item-2",
          kind: "stopped",
          at: "2026-01-01T00:02:00.000Z",
          title: "Item Two",
          message: "A stop was requested for this builder turn.",
        },
      ]);
      expect(fixture.add).toHaveBeenCalledTimes(focused ? 2 : 0);
      expect(notify).toHaveBeenCalledTimes(focused ? 0 : 2);
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it("closes an active deploy failure toast when the overview drops the cleared deploy failure", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const root = createRoot(document.createElement("div"));
  const renderFailures = async (
    deployFailures: ReadonlyArray<{
      releaseId: string;
      releaseVersion: string | null;
      error: string;
      at: string;
    }>,
  ) => {
    fixture.overview = AsyncResult.success({
      boards: [
        {
          projectId: "proj-1",
          ...(deployFailures.length > 0 ? { deployFailures } : {}),
        },
      ],
    });
    await act(async () => {
      for (const listener of fixture.listeners) listener();
      root.render(<VibeNotificationHost />);
    });
  };
  try {
    await renderFailures([]);
    await renderFailures([
      {
        releaseId: "rel-1",
        releaseVersion: "v0.1.1234",
        error: "Build failed",
        at: "2026-12-27T09:53:00.000Z",
      },
    ]);
    expect(fixture.add).toHaveBeenCalledTimes(1);
    expect(fixture.add).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Vibe · Vibe board deploy failed",
        type: "error",
      }),
    );
    await renderFailures([]);
    expect(fixture.close).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("announces paused deploys on usage limit as warning toasts and closes them once resumed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const root = createRoot(document.createElement("div"));
  const renderPaused = async (
    pausedDeploys: ReadonlyArray<{
      releaseId: string;
      releaseVersion: string | null;
      deployThreadId: string | null;
      reason: "usage-limit";
      message: string;
      at: string;
    }>,
  ) => {
    fixture.overview = AsyncResult.success({
      boards: [
        {
          projectId: "proj-1",
          ...(pausedDeploys.length > 0 ? { pausedDeploys } : {}),
        },
      ],
    });
    await act(async () => {
      for (const listener of fixture.listeners) listener();
      root.render(<VibeNotificationHost />);
    });
  };
  try {
    await renderPaused([]);
    await renderPaused([
      {
        releaseId: "rel-paused-1",
        releaseVersion: "v0.1.99",
        deployThreadId: "vibe-deploy:proj-1",
        reason: "usage-limit",
        message: "Deploy Agent paused on a provider usage limit.",
        at: "2026-12-28T15:00:00.000Z",
      },
    ]);
    expect(fixture.add).toHaveBeenCalledTimes(1);
    expect(fixture.add).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Vibe · Vibe board deploy paused on usage limit",
        type: "warning",
      }),
    );
    await renderPaused([]);
    expect(fixture.close).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});
