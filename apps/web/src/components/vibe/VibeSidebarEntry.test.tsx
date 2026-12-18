// @vitest-environment happy-dom

import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  pathname: "/env-1/thread-1",
  navigate: vi.fn(),
  configs: new Map<string, { readonly vibeBoards?: boolean }>(),
  projects: [] as Array<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }>,
}));

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => fixture.configs,
}));
vi.mock("@tanstack/react-router", () => ({
  useLocation: ({ select }: { readonly select: (loc: { pathname: string }) => string }) =>
    select({ pathname: fixture.pathname }),
  useRouter: () => ({ navigate: fixture.navigate }),
}));
vi.mock("../../state/entities", () => ({ useProjects: () => fixture.projects }));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: {} }));

import { useVibeNavigationStore } from "../../vibeStore";
import { SidebarProvider } from "../ui/sidebar";
import { VibeSidebarEntry } from "./VibeSidebarEntry";

describe("VibeSidebarEntry", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.pathname = "/env-1/thread-1";
    fixture.navigate.mockReset();
    fixture.configs = new Map([["env-1", { vibeBoards: true }]]);
    fixture.projects = [{ environmentId: "env-1" as EnvironmentId, id: "proj-1" as ProjectId }];
    useVibeNavigationStore.setState({ lastBoard: null, returnPath: null });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders nothing when no environment advertises vibeBoards", async () => {
    fixture.configs = new Map([["env-1", { vibeBoards: false }]]);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeSidebarEntry />
          </SidebarProvider>,
        ),
      );
      expect(container.querySelector('[data-testid="vibe-sidebar-entry"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("opens overview when no last board is stored, restores last board when valid, and stays open when clicked again", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeSidebarEntry />
          </SidebarProvider>,
        ),
      );
      const button = container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-sidebar-entry"]',
      )!;
      expect(button).not.toBeNull();

      await act(async () => button.click());
      expect(fixture.navigate).toHaveBeenLastCalledWith({ to: "/vibe" });
      expect(useVibeNavigationStore.getState().returnPath).toBe("/env-1/thread-1");

      // With a saved lastBoard that exists, clicking Vibe restores it directly.
      await act(async () => {
        useVibeNavigationStore.setState({
          lastBoard: { environmentId: "env-1" as EnvironmentId, projectId: "proj-1" as ProjectId },
        });
      });
      await act(async () => button.click());
      expect(fixture.navigate).toHaveBeenLastCalledWith({
        to: "/vibe/$environmentId/$projectId",
        params: { environmentId: "env-1", projectId: "proj-1" },
      });

      // Clicking while already on a Vibe route keeps Vibe open (no toggle-close).
      fixture.navigate.mockClear();
      fixture.pathname = "/vibe/env-1/proj-1";
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeSidebarEntry />
          </SidebarProvider>,
        ),
      );
      const activeButton = container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-sidebar-entry"]',
      )!;
      expect(activeButton.getAttribute("aria-pressed")).toBeNull();
      expect(activeButton.getAttribute("aria-current")).toBe("page");
      await act(async () => activeButton.click());
      expect(fixture.navigate).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
