// @vitest-environment happy-dom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("~/components/files/FileBrowserPanel", () => ({
  default: () => <div data-testid="mock-file-browser" />,
}));

vi.mock("~/state/queries", () => ({
  useProjectContentSearch: () => ({
    hasQuery: false,
    isPending: false,
    error: null,
    invalidRegex: false,
    truncated: false,
    matches: [],
  }),
}));

import { CodeIdeSidebar, OutlinePane, WorkspaceSearchPane } from "./CodeIdeSidebar";
import type { CodeSidebarView } from "./codeIdeStore";

const ENV_ID = EnvironmentId.make("env-test");
const THREAD_REF = {
  environmentId: ENV_ID,
  threadId: ThreadId.make("thread-test"),
};

function SidebarHarness(props: { readonly initialView?: CodeSidebarView }) {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarView, setSidebarView] = useState<CodeSidebarView>(props.initialView ?? "explorer");

  return (
    <CodeIdeSidebar
      environmentId={ENV_ID}
      cwd="/Users/me/acme"
      projectName="Acme"
      threadRef={THREAD_REF}
      theme="dark"
      openTabs={["src/index.ts"]}
      activeTabPath="src/index.ts"
      dirtyPaths={new Set()}
      sidebarOpen={sidebarOpen}
      sidebarView={sidebarView}
      sidebarWidth={260}
      symbols={[{ name: "main", kind: "function", line: 1 }]}
      vcsStatus={{
        isRepo: true,
        hasPrimaryRemote: false,
        isDefaultRef: true,
        refName: "main",
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [{ path: "src/index.ts", insertions: 2, deletions: 1 }],
          insertions: 2,
          deletions: 1,
        },
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      }}
      onSelectSidebarView={(view) => {
        setSidebarOpen(true);
        setSidebarView(view);
      }}
      onToggleSidebarView={(view) => {
        if (sidebarOpen && sidebarView === view) {
          setSidebarOpen(false);
        } else {
          setSidebarOpen(true);
          setSidebarView(view);
        }
      }}
      onSidebarWidthChange={() => {}}
      onOpenFile={() => {}}
      onCloseTab={() => {}}
    />
  );
}

describe("CodeIdeSidebar", () => {
  beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the sidebar open when Home or End is pressed on boundary activity tabs", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<SidebarHarness initialView="explorer" />));
      const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      const explorerTab = tabs()[0]!;
      await act(async () => {
        explorerTab.focus();
      });
      expect(explorerTab.getAttribute("aria-selected")).toBe("true");
      expect(container.querySelector('[role="separator"]')?.getAttribute("aria-label")).toBe(
        "Resize code sidebar",
      );

      await act(async () => {
        explorerTab.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      });
      expect(explorerTab.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(explorerTab);
      expect(container.querySelector('[role="separator"]')).not.toBeNull();

      await act(async () => {
        explorerTab.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      });
      const debugTab = tabs().at(-1)!;
      expect(debugTab.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(debugTab);

      await act(async () => {
        debugTab.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      });
      expect(debugTab.getAttribute("aria-selected")).toBe("true");
      expect(container.querySelector('[role="separator"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("exposes aria-expanded on Open Editors and Changed toggles and accessible labels in sub-panes", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<SidebarHarness initialView="explorer" />));
      const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
      const openEditorsToggle = buttons.find((b) => b.textContent?.includes("Open Editors"));
      const changedToggle = buttons.find((b) => b.textContent?.includes("Changed"));
      expect(openEditorsToggle?.getAttribute("aria-expanded")).toBe("true");
      expect(changedToggle?.getAttribute("aria-expanded")).toBe("true");

      await act(async () => {
        openEditorsToggle!.click();
        changedToggle!.click();
      });
      expect(openEditorsToggle?.getAttribute("aria-expanded")).toBe("false");
      expect(changedToggle?.getAttribute("aria-expanded")).toBe("false");

      await act(async () =>
        root.render(
          <WorkspaceSearchPane
            environmentId={ENV_ID}
            cwd="/Users/me/acme"
            theme="dark"
            onOpenFile={() => {}}
          />,
        ),
      );
      for (const label of ["Match case", "Match whole word", "Use regular expression"]) {
        const toggle = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
        expect(toggle, label).not.toBeNull();
        expect(toggle?.getAttribute("aria-pressed")).toBe("false");
        expect(toggle?.className).toContain("min-h-6");
        expect(toggle?.className).toContain("min-w-6");
        await act(async () => {
          toggle!.click();
        });
        expect(toggle?.getAttribute("aria-pressed")).toBe("true");
      }

      await act(async () =>
        root.render(
          <OutlinePane
            activeTabPath="src/index.ts"
            symbols={[{ name: "main", kind: "function", line: 1 }]}
            onJumpToLine={() => {}}
          />,
        ),
      );
      const filterInput = container.querySelector<HTMLInputElement>('input[type="search"]');
      expect(filterInput?.getAttribute("aria-label")).toBe("Filter symbols");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
