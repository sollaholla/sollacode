// @vitest-environment happy-dom
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  configs: new Map([["env", { vibeBoards: true }]]),
  overview: {} as unknown,
  add: vi.fn(() => "warning"),
  close: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === fixture.configs ? atom : fixture.overview),
}));
vi.mock("@tanstack/react-router", () => ({
  useLocation: () => "/chat",
  useNavigate: () => vi.fn(),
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

it.each([true, false])("withdraws resolved alerts on reconnect (focused %s)", async (focused) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(document, "hasFocus").mockReturnValue(focused);
  const notify = vi.fn();
  const dismiss = vi.fn();
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      constructor() {
        notify();
      }
      addEventListener = vi.fn();
      close = dismiss;
    },
  );
  const root = createRoot(document.createElement("div"));
  const render = async (blocked: boolean | null) => {
    fixture.overview =
      blocked === null
        ? AsyncResult.initial()
        : AsyncResult.success({
            boards: [
              {
                projectId: "project",
                attentionItems: blocked
                  ? [
                      {
                        itemId: "item",
                        kind: "dispatch-failed",
                        at: "2026-01-01T00:00:00.000Z",
                        title: "Example",
                        message: "Check the chat and retry.",
                      },
                    ]
                  : [],
              },
            ],
          });
    await act(async () => root.render(<VibeNotificationHost />));
  };
  try {
    await render(false);
    await render(true);
    await render(null);
    await render(true);
    expect(fixture.add).toHaveBeenCalledTimes(focused ? 1 : 0);
    expect(notify).toHaveBeenCalledTimes(focused ? 0 : 1);
    const close = focused ? fixture.close : dismiss;
    expect(close).not.toHaveBeenCalled();
    await render(false);
    await render(false);
    expect(close).toHaveBeenCalledTimes(1);
    if (focused) expect(close).toHaveBeenCalledWith("warning");
  } finally {
    await act(async () => root.unmount());
  }
});
