// @vitest-environment happy-dom

import { EventId, type OrchestrationThreadActivity } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  newProjectActionNotices,
  useProjectActionReadyNotice,
} from "./useProjectActionReadyNotice";
import { toastManager } from "./ui/toast";

vi.mock("./ui/toast", () => ({ toastManager: { add: vi.fn(), close: vi.fn() } }));
vi.mock("../browser/webPush", () => ({ isBrowserPushEnabled: () => true }));

describe("newProjectActionNotices", () => {
  it("returns unseen action-ready notices only", () => {
    const activities = [
      { id: EventId.make("a"), kind: "project-action.saved", summary: "Action ready: Dev server" },
      { id: EventId.make("b"), kind: "tool.completed", summary: "Ran a command" },
      { id: EventId.make("c"), kind: "project-action.saved", summary: "Action updated: Test" },
    ] as const;
    expect(newProjectActionNotices(activities, new Set(["a"]))).toEqual([
      { id: "c", summary: "Action updated: Test" },
    ]);
  });
});

function actionSaved(id: string, name: string): OrchestrationThreadActivity {
  return {
    id: EventId.make(id),
    kind: "project-action.saved",
    tone: "info",
    summary: `Action ready: ${name}`,
    payload: null,
    turnId: null,
    createdAt: "2026-01-01T00:00:00Z",
  };
}

function Notice({
  activities,
  threadKey,
}: {
  activities: ReadonlyArray<OrchestrationThreadActivity> | undefined;
  threadKey: string;
}) {
  useProjectActionReadyNotice({ environmentId: "local", threadKey, activities });
  return null;
}

it("announces live saves once and keeps historical saves quiet across reconnects and remounts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const add = vi.mocked(toastManager.add);
  const previous = actionSaved("old", "Old action");
  const saved = actionSaved("new", "Dev server");
  const missedWhileOffline = actionSaved("offline", "Offline action");
  const updated = { ...actionSaved("update", "Dev server"), summary: "Action updated: Dev server" };

  async function show(
    activities: ReadonlyArray<OrchestrationThreadActivity> | undefined,
    threadKey = "local:side-chat",
  ) {
    await act(async () =>
      root.render(<Notice key={threadKey} activities={activities} threadKey={threadKey} />),
    );
  }

  try {
    await show(undefined);
    await show([previous]);
    expect(add).not.toHaveBeenCalled();

    await show([previous, saved]);
    expect(add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Action ready: Dev server" }),
    );

    await show([previous, saved]);
    await show(undefined);
    await show([previous, saved, missedWhileOffline]);
    await show([], "local:other-chat");
    await show(undefined);
    await show([previous, saved, missedWhileOffline]);
    expect(add).toHaveBeenCalledTimes(1);

    await show([previous, saved, missedWhileOffline, updated]);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Action updated: Dev server" }),
    );
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
