// @vitest-environment happy-dom
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../agents/AgentStackSidebarEntry", () => ({
  AgentStackSidebarEntry: () => null,
}));
vi.mock("../../orchestrator/OrchestratorSidebarEntry", () => ({
  OrchestratorSidebarEntry: () => null,
}));
vi.mock("../../vibe/VibeSidebarEntry", () => ({
  VibeSidebarEntry: () => null,
}));
vi.mock("../../ProjectFavicon", () => ({
  ProjectFavicon: () => <span data-testid="favicon" />,
}));

import type { SidebarProjectSnapshot } from "../../../sidebarProjectGrouping";
import { SidebarProvider } from "../../ui/sidebar";
import { SidebarV2TopControls } from "./SidebarV2TopControls";

const SAMPLE_PROJECT: SidebarProjectSnapshot = {
  projectKey: "env-1:proj-1",
  displayName: "Acme Studio",
  environmentId: "env-1" as EnvironmentId,
  projectId: "proj-1" as ProjectId,
  workspaceRoot: "/Users/me/acme-studio",
  memberProjects: [],
  memberProjectRefs: [
    { environmentId: "env-1" as EnvironmentId, projectId: "proj-1" as ProjectId },
  ],
  primaryProject: {
    environmentId: "env-1" as EnvironmentId,
    id: "proj-1" as ProjectId,
    title: "Acme Studio",
    workspaceRoot: "/Users/me/acme-studio",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  },
} as unknown as SidebarProjectSnapshot;

describe("SidebarV2TopControls project filter menu", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders project actions as a sibling menuitem with zero nested interactive controls inside menuitemradio", async () => {
    const onProjectActions = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <SidebarProvider>
            <SidebarV2TopControls
              commandPaletteShortcutLabel={null}
              newThreadShortcutLabel={null}
              hasProjects
              projectGroups={[SAMPLE_PROJECT]}
              scopedProjectGroup={null}
              projectScopeKey={null}
              onProjectScopeKeyChange={() => undefined}
              projectScopeMenuOpen
              onProjectScopeMenuOpenChange={() => undefined}
              primaryEnvironmentId={"env-1" as EnvironmentId}
              isMobile={false}
              onCloseMobileSidebar={() => undefined}
              onNewThreadClick={() => undefined}
              onOpenAddProject={() => undefined}
              onProjectActions={onProjectActions}
            />
          </SidebarProvider>,
        );
      });

      const radioItems = Array.from(document.body.querySelectorAll('[role="menuitemradio"]'));
      expect(radioItems.length).toBeGreaterThanOrEqual(2);
      for (const radio of radioItems) {
        const nestedInteractive = radio.querySelectorAll(
          'button, a, input, [role="button"], [role="menuitem"]',
        );
        expect(nestedInteractive.length).toBe(0);
      }

      const actionsItem = document.body.querySelector<HTMLElement>(
        '[aria-label="Project actions for Acme Studio"]',
      );
      expect(actionsItem).not.toBeNull();
      expect(actionsItem?.getAttribute("role")).toBe("menuitem");
      expect(actionsItem?.closest('[role="menuitemradio"]')).toBeNull();

      await act(async () => {
        actionsItem?.click();
      });
      expect(onProjectActions).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
