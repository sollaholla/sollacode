// @vitest-environment happy-dom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { parseVibeBoardSearch } from "./vibeBoardAction";

const seen = vi.hoisted(() => [] as Array<string | undefined>);

vi.mock("./VibeBoardPage", () => ({
  VibeBoardPage: function Board({
    requestedAction,
    onActionConsumed,
  }: {
    readonly requestedAction?: string;
    readonly onActionConsumed: () => void;
  }) {
    seen.push(requestedAction);
    useEffect(() => {
      if (requestedAction) onActionConsumed();
    }, [onActionConsumed, requestedAction]);
    return null;
  },
}));

import { Route } from "../../routes/_chat.vibe.$environmentId.$projectId";

describe("board links that open a panel", () => {
  beforeEach(() => {
    seen.length = 0;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps known actions and drops anything else", () => {
    expect(parseVibeBoardSearch({ action: "new-request", other: 1 })).toEqual({
      action: "new-request",
    });
    expect(parseVibeBoardSearch({ action: "settings" })).toEqual({ action: "settings" });
    for (const action of [undefined, null, "", "delete", "toString", ["settings"], { a: 1 }]) {
      expect(parseVibeBoardSearch({ action })).toEqual({});
    }
  });

  it("clears the action in place, so Back returns to the page before the board", async () => {
    const root = createRootRoute();
    const board = Route.update({
      id: "/_chat/vibe/$environmentId/$projectId",
      path: "/vibe/$environmentId/$projectId",
      getParentRoute: () => root,
    } as never);
    const history = createMemoryHistory({ initialEntries: ["/vibe/env-1/proj-0"] });
    const router = createRouter({ routeTree: root.addChildren([board as never]), history });
    const container = document.createElement("div");
    const app = createRoot(container);
    try {
      await act(async () => app.render(<RouterProvider router={router as never} />));
      await act(async () => {
        history.push("/vibe/env-1/proj-acme?action=settings");
        await router.load();
      });
      expect(seen).toContain("settings");
      expect(seen.at(-1)).toBeUndefined();
      expect(history.location.pathname).toBe("/vibe/env-1/proj-acme");
      expect(history.location.search).toBe("");
      expect(history.length).toBe(2);
    } finally {
      await act(async () => app.unmount());
    }
  });
});
