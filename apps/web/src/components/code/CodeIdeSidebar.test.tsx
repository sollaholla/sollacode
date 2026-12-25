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

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: undefined,
    isPending: false,
    error: null,
  }),
}));

import { RightPanelResizeHandle } from "~/components/preview/RightPanelResizeHandle";
import { CodeDebugConsole, CodeDebugSidebar } from "./CodeDebugPanel";
import { CodeGitHistorySidebar, CodeRevisionDiffViewer } from "./CodeGitHistoryPanel";
import { CodeIdeSidebar, OutlinePane, WorkspaceSearchPane } from "./CodeIdeSidebar";
import { CodeMobileStatusBar } from "./CodeMobileChrome";
import { CodeMobileDrawerSheet } from "./CodeMobileDrawerSheet";
import { CodeSelectionToolbar } from "./CodeSelectionToolbar";
import type { CodeSidebarView } from "./codeIdeStore";
import { getCodeLanguageSpec } from "./languageRegistry";
import {
  CodeBreakpointConditionDialog,
  CodeSurfaceBottomPanel,
  CodeSurfaceConflictBanner,
  CodeSurfaceDesktopStatusBar,
  CodeSurfaceTabBar,
  SaveStatusBadge,
} from "./surface/CodeSurfaceChrome";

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
      const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]');
      expect(searchInput?.getAttribute("aria-label")).toBe("Search workspace contents");
      expect(searchInput?.className).toContain("h-7");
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

  it("exposes accessible states and keyboard tablist navigation across sibling Code IDE panels", async () => {
    function BottomPanelHarness() {
      const [activeTab, setActiveTab] = useState<"problems" | "console">("problems");
      return (
        <CodeSurfaceBottomPanel
          height={180}
          activeTab={activeTab}
          errorCount={1}
          warningCount={2}
          diagnosticsItems={[]}
          debugConsoleSlot={null}
          onStartResize={() => {}}
          onSelectTab={setActiveTab}
          onClose={() => {}}
          onOpenDiagnostic={() => {}}
          onAskChatToFixDiagnostic={() => {}}
        />
      );
    }

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<BottomPanelHarness />));
      const separator = container.querySelector('[role="separator"]');
      expect(separator?.getAttribute("aria-label")).toBe("Resize code bottom panel");
      const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      expect(tabs().map((t) => t.getAttribute("aria-selected"))).toEqual(["true", "false"]);
      await act(async () => {
        tabs()[0]!.focus();
        tabs()[0]!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
        );
      });
      expect(tabs().map((t) => t.getAttribute("aria-selected"))).toEqual(["false", "true"]);
      expect(document.activeElement).toBe(tabs()[1]);

      await act(async () =>
        root.render(
          <CodeDebugSidebar
            environmentId={ENV_ID}
            cwd="/Users/me/acme"
            activeTabPath="src/index.ts"
            session={null}
            breakpoints={[
              {
                id: "bp-1",
                relativePath: "src/index.ts",
                line: 12,
                enabled: true,
              },
            ]}
            busy={false}
            onStartSession={() => {}}
            onControl={() => {}}
            onToggleBreakpointEnabled={() => {}}
            onRemoveBreakpoint={() => {}}
            onClearBreakpoints={() => {}}
            onJumpToLocation={() => {}}
            onSendDebugStateToChat={() => {}}
          />,
        ),
      );
      const debugButtons = [...container.querySelectorAll<HTMLButtonElement>("button")];
      const launchBtn = debugButtons.find((b) => b.textContent?.trim() === "Launch");
      const attachBtn = debugButtons.find((b) => b.textContent?.trim() === "Attach Port");
      const callStackBtn = debugButtons.find((b) => b.textContent?.includes("Call Stack"));
      const variablesBtn = debugButtons.find((b) => b.textContent?.includes("Variables"));
      const breakpointsBtn = debugButtons.find((b) => b.textContent?.includes("Breakpoints"));
      const bpCheckbox = container.querySelector<HTMLButtonElement>('button[role="checkbox"]');
      const removeBpBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove breakpoint at index.ts:12"]',
      );
      expect(launchBtn?.getAttribute("aria-pressed")).toBe("true");
      expect(attachBtn?.getAttribute("aria-pressed")).toBe("false");
      expect(callStackBtn?.getAttribute("aria-expanded")).toBe("true");
      expect(variablesBtn?.getAttribute("aria-expanded")).toBe("true");
      expect(breakpointsBtn?.getAttribute("aria-expanded")).toBe("true");
      expect(bpCheckbox?.getAttribute("aria-checked")).toBe("true");
      expect(bpCheckbox?.className).toContain("size-6");
      expect(removeBpBtn?.className).toContain("size-6");
      expect(removeBpBtn?.className).toContain("focus-visible:opacity-100");

      await act(async () =>
        root.render(
          <CodeGitHistorySidebar
            environmentId={ENV_ID}
            cwd="/Users/me/acme"
            activeTabPath="src/index.ts"
            selectedCommitHash={null}
            blameEnabled={true}
            blameDisplayMode="inline"
            onToggleBlame={() => {}}
            onSetBlameMode={() => {}}
            onSelectCommit={() => {}}
          />,
        ),
      );
      const gitButtons = [...container.querySelectorAll<HTMLButtonElement>("button")];
      const inlineBtn = gitButtons.find((b) => b.textContent?.trim() === "Inline");
      const gutterBtn = gitButtons.find((b) => b.textContent?.trim() === "Gutter");
      const offBtn = gitButtons.find((b) => b.textContent?.trim() === "Off");
      const fileScopeBtn = gitButtons.find((b) => b.textContent?.trim() === "Active File");
      const repoScopeBtn = gitButtons.find((b) => b.textContent?.trim() === "Repository");
      expect(inlineBtn?.getAttribute("aria-pressed")).toBe("true");
      expect(gutterBtn?.getAttribute("aria-pressed")).toBe("false");
      expect(offBtn?.getAttribute("aria-pressed")).toBe("false");
      expect(fileScopeBtn?.getAttribute("aria-pressed")).toBe("true");
      expect(repoScopeBtn?.getAttribute("aria-pressed")).toBe("false");
      expect(inlineBtn?.className).toContain("min-h-6");

      await act(async () =>
        root.render(
          <CodeSurfaceDesktopStatusBar
            isExternalRoot={false}
            effectiveCwd="/Users/me/acme"
            effectiveWorkspaceName="Acme Studio"
            vcsRefName="main"
            errorCount={2}
            warningCount={3}
            breakpointCount={1}
            activeBlameLine={null}
            activeTabPath="src/index.ts"
            cursorInfo={{ line: 1, column: 1, selectionLength: 0, selectedLines: 0 }}
            activeLanguageSpec={getCodeLanguageSpec("typescript")}
            activeLanguageOverride={undefined}
            lspEngineLabel="TypeScript"
            lspStatusData={null}
            onOpenExternalFolder={() => {}}
            onOpenGitSidebar={() => {}}
            onToggleProblemsPanel={() => {}}
            onOpenDebugSidebar={() => {}}
            onOpenGoToLine={() => {}}
            onSelectLanguageOverride={() => {}}
          />,
        ),
      );
      const problemsBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Problems: 2 errors, 3 warnings"]',
      );
      const breakpointsStatusBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Breakpoints: 1"]',
      );
      const statusBar = container.querySelector<HTMLElement>("[data-code-status-bar]");
      expect(statusBar?.className).toContain("h-[26px]");
      expect(problemsBtn).not.toBeNull();
      expect(problemsBtn?.className).toContain("h-full");
      expect(breakpointsStatusBtn?.className).toContain("text-red-700");

      await act(async () =>
        root.render(<CodeDebugConsole session={null} onEvaluate={async () => {}} />),
      );
      const debugInput = container.querySelector<HTMLInputElement>('input[type="text"]');
      expect(debugInput?.getAttribute("aria-label")).toBe("Evaluate debug expression");
      expect(debugInput?.className).toContain("h-7");
      expect(debugInput?.className).toContain("focus:ring-2");

      await act(async () =>
        root.render(
          <>
            <CodeRevisionDiffViewer
              environmentId={ENV_ID}
              cwd="/Users/me/acme"
              relativePath="src/index.ts"
              commitHash="4c27aca012345678"
              onClose={() => {}}
              onRestoreRevision={() => {}}
              onReferenceRevisionInChat={() => {}}
            />
            <RightPanelResizeHandle
              handlers={{
                onPointerDown: () => {},
                onPointerMove: () => {},
                onPointerUp: () => {},
                onPointerCancel: () => {},
              }}
            />
          </>,
        ),
      );
      const revisionButtons = [...container.querySelectorAll<HTMLButtonElement>("button")];
      const patchBtn = revisionButtons.find((b) => b.textContent?.trim() === "Commit Patch");
      const workingBtn = revisionButtons.find((b) => b.textContent?.trim() === "vs Working Tree");
      const fileBtn = revisionButtons.find((b) => b.textContent?.trim() === "File at Commit");
      expect(patchBtn?.getAttribute("aria-pressed")).toBe("true");
      expect(workingBtn?.getAttribute("aria-pressed")).toBe("false");
      expect(fileBtn?.getAttribute("aria-pressed")).toBe("false");
      expect(patchBtn?.className).toContain("min-h-6");
      const resizeHandle = container.querySelector('[role="separator"]');
      expect(resizeHandle?.getAttribute("aria-label")).toBe("Resize right panel");

      await act(async () =>
        root.render(
          <>
            <CodeMobileStatusBar
              workspaceName="Acme Studio"
              isExternalRoot={true}
              vcsBranch="main"
              errorCount={2}
              warningCount={3}
              cursorInfo={{ line: 4, column: 9, selectionLength: 0, selectedLines: 0 }}
              activeTabPath="src/index.ts"
              activeLanguageLabel="TypeScript"
              onOpenExternalFolder={() => {}}
              onOpenGit={() => {}}
              onOpenProblems={() => {}}
              onOpenGoToLine={() => {}}
            />
            <CodeMobileDrawerSheet
              openTab="files"
              environmentId={ENV_ID}
              cwd="/Users/me/acme"
              projectName="Acme Studio"
              isExternalRoot={false}
              threadRef={THREAD_REF}
              theme="light"
              openTabs={["src/index.ts"]}
              activeTabPath="src/index.ts"
              dirtyPaths={new Set()}
              symbols={[]}
              vcsStatus={{
                isRepo: true,
                hasPrimaryRemote: false,
                isDefaultRef: true,
                refName: "main",
                hasWorkingTreeChanges: true,
                workingTree: {
                  files: [{ path: "src/index.ts", insertions: 2, deletions: 0 }],
                  insertions: 2,
                  deletions: 0,
                },
                hasUpstream: false,
                aheadCount: 0,
                behindCount: 0,
                pr: null,
              }}
              diagnosticsItems={[]}
              gitHistorySlot={null}
              debugSlot={null}
              debugConsoleSlot={null}
              onSelectDrawerTab={() => {}}
              onClose={() => {}}
              onOpenFile={() => {}}
              onCloseTab={() => {}}
              onOpenExternalFolder={() => {}}
              onResetExternalFolder={() => {}}
              onAskChatToFixDiagnostic={() => {}}
            />
            <SaveStatusBadge
              status={{ kind: "error", message: "disk full" }}
              onSaveNow={() => {}}
              onRetry={() => {}}
            />
          </>,
        ),
      );

      for (const label of [
        "External folder: Acme Studio",
        "Open Git history (main)",
        "Problems: 2 errors, 3 warnings",
        "Go to line 4, column 9",
      ]) {
        const mobileBtn = container.querySelector<HTMLButtonElement>(
          `button[aria-label="${label}"]`,
        );
        expect(mobileBtn, label).not.toBeNull();
        expect(mobileBtn?.className).toContain("min-h-6");
        expect(mobileBtn?.className).toContain("h-full");
      }
      const openFileChipBtn = [
        ...container.querySelectorAll<HTMLButtonElement>(
          '[data-code-mobile-drawer="files"] button',
        ),
      ].find((b) => b.textContent?.includes("index.ts") && !b.getAttribute("aria-label"));
      expect(openFileChipBtn?.className).toContain("min-h-6");
      expect(openFileChipBtn?.className).toContain("h-full");
      const modifiedBadge = container.querySelector<HTMLElement>(
        '[data-code-mobile-drawer="files"] span.text-amber-800',
      );
      expect(modifiedBadge?.textContent).toBe("A");
      const retryBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (b) => b.textContent?.trim() === "Retry",
      );
      expect(retryBtn?.className).toContain("min-h-6");
      expect(retryBtn?.className).toContain("focus-visible:ring-2");

      await act(async () =>
        root.render(
          <>
            <CodeSurfaceConflictBanner
              activeSaveStatus={{ kind: "conflict", message: "Modified on disk" }}
              onReloadFromDisk={() => {}}
              onOverwriteDisk={() => {}}
            />
            <CodeBreakpointConditionDialog
              dialog={{ relativePath: "src/index.ts", line: 12, value: "" }}
              onClose={() => {}}
              onChangeValue={() => {}}
              onSubmit={() => {}}
            />
            <CodeSelectionToolbar
              compactMobile={false}
              floatingSelection={{
                top: 20,
                left: 20,
                startLine: 1,
                endLine: 3,
                selectedText: "const x = 1;",
              }}
              relativePath="src/index.ts"
              noteMode={true}
              noteText=""
              interactingWithSelectionBarRef={{ current: false }}
              onNoteTextChange={() => {}}
              onToggleNoteMode={() => {}}
              onCloseNoteMode={() => {}}
              onDismissMobileSelection={() => {}}
              onClearSelection={() => {}}
              onClearSelectionAndNote={() => {}}
              onReferenceInChat={() => {}}
              onInsertMentionInChat={() => {}}
            />
          </>,
        ),
      );
      expect(container.querySelector(".text-amber-800")?.textContent).toContain("Modified on disk");
      expect(
        document.querySelector('input[aria-label="Breakpoint condition expression"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('input[aria-label="Note about selected code"]'),
      ).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("gives CodeMobileDrawerSheet nested modal semantics, isolates outer Sheet siblings, and traps capture-phase Escape", async () => {
    const outerPortal = document.createElement("div");
    outerPortal.id = "_r_mobile_sheet_";
    const outerSheet = document.createElement("div");
    outerSheet.setAttribute("role", "dialog");
    outerSheet.setAttribute("aria-modal", "true");
    const outerToolbar = document.createElement("div");
    const triggerBtn = document.createElement("button");
    triggerBtn.textContent = "Open files and tools";
    outerToolbar.append(triggerBtn);
    const drawerHost = document.createElement("div");
    outerSheet.append(outerToolbar, drawerHost);
    outerPortal.append(outerSheet);
    document.body.append(outerPortal);

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("role") === "dialog") {
          return {
            width: 390,
            height: 700,
            top: 0,
            left: 0,
            bottom: 700,
            right: 390,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          };
        }
        return {
          width: 0,
          height: 0,
          top: 0,
          left: 0,
          bottom: 0,
          right: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      });

    const root = createRoot(drawerHost);
    const onClose = vi.fn();
    const outerSheetEscapeSpy = vi.fn();
    document.addEventListener("keydown", outerSheetEscapeSpy);

    try {
      triggerBtn.focus();
      await act(async () =>
        root.render(
          <CodeMobileDrawerSheet
            openTab="files"
            environmentId={ENV_ID}
            cwd="/Users/me/acme"
            projectName="Acme Studio"
            isExternalRoot={false}
            threadRef={THREAD_REF}
            theme="dark"
            openTabs={["src/index.ts"]}
            activeTabPath="src/index.ts"
            dirtyPaths={new Set()}
            symbols={[]}
            vcsStatus={null}
            diagnosticsItems={[]}
            gitHistorySlot={null}
            debugSlot={null}
            debugConsoleSlot={null}
            onSelectDrawerTab={() => {}}
            onClose={onClose}
            onOpenFile={() => {}}
            onCloseTab={() => {}}
            onOpenExternalFolder={() => {}}
            onResetExternalFolder={() => {}}
            onAskChatToFixDiagnostic={() => {}}
          />,
        ),
      );

      const drawer = drawerHost.querySelector<HTMLElement>('[data-code-mobile-drawer="files"]')!;
      expect(drawer.getAttribute("role")).toBe("dialog");
      expect(drawer.getAttribute("aria-modal")).toBe("true");
      expect(drawer.getAttribute("aria-label")).toBe("Workspace files and tools");
      const drawerTabs = [...drawer.querySelectorAll<HTMLElement>('[role="tab"]')];
      const drawerPanel = drawer.querySelector<HTMLElement>('[role="tabpanel"]');
      expect(drawerPanel).not.toBeNull();
      expect(drawerTabs.length).toBeGreaterThanOrEqual(6);
      const activeDrawerTab = drawerTabs.find(
        (tab) => tab.getAttribute("aria-selected") === "true",
      )!;
      expect(activeDrawerTab.id).toBeTruthy();
      expect(activeDrawerTab.getAttribute("aria-controls")).toBe(drawerPanel?.id);
      expect(drawerPanel?.getAttribute("aria-labelledby")).toBe(activeDrawerTab.id);
      expect(outerToolbar.inert).toBe(true);
      expect(outerToolbar.getAttribute("aria-hidden")).toBe("true");
      expect(drawer.contains(document.activeElement)).toBe(true);

      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(outerSheetEscapeSpy).not.toHaveBeenCalled();

      await act(async () => root.unmount());
      expect(outerToolbar.inert).toBe(false);
      expect(outerToolbar.getAttribute("aria-hidden")).toBeNull();
      expect(document.activeElement).toBe(triggerBtn);
    } finally {
      document.removeEventListener("keydown", outerSheetEscapeSpy);
      rectSpy.mockRestore();
      outerPortal.remove();
    }
  });

  it("locks the selection toolbar and open-file tabs to sideways scrolling", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const noop = () => {};

    try {
      await act(async () => {
        root.render(
          <>
            <CodeSelectionToolbar
              compactMobile={true}
              floatingSelection={{
                top: 20,
                left: 20,
                startLine: 1,
                endLine: 3,
                selectedText: "const x = 1;",
              }}
              relativePath="src/index.ts"
              noteMode={false}
              noteText=""
              interactingWithSelectionBarRef={{ current: false }}
              onNoteTextChange={noop}
              onToggleNoteMode={noop}
              onCloseNoteMode={noop}
              onDismissMobileSelection={noop}
              onClearSelection={noop}
              onClearSelectionAndNote={noop}
              onReferenceInChat={noop}
              onInsertMentionInChat={noop}
            />
            <CodeSurfaceTabBar
              environmentId={ENV_ID}
              primaryEnvironmentId={null}
              effectiveCwd="/Users/me/acme"
              resolvedTheme="dark"
              openTabs={["src/index.ts", "src/router.ts"]}
              activeTabPath="src/index.ts"
              dirtyPaths={new Set()}
              sidebarOpen={true}
              bottomPanelOpen={false}
              blameEnabled={false}
              effectiveWordWrap={false}
              activeSaveStatus={{ kind: "idle" }}
              enclosingSymbol={null}
              keybindings={[]}
              availableEditors={[]}
              onToggleSidebar={noop}
              onSelectTab={noop}
              onCloseTab={noop}
              onCloseOtherTabs={noop}
              onCloseAllTabs={noop}
              onOpenQuickOpen={noop}
              onOpenSymbols={noop}
              onToggleBottomPanel={noop}
              onSaveNow={noop}
              onRetrySave={noop}
              onReferenceWholeFile={noop}
              onToggleBlame={noop}
              onToggleWordWrap={noop}
            />
          </>,
        );
      });

      const selectionStrip = container.querySelector(
        '[aria-label="Dismiss selection actions"]',
      )?.parentElement;
      const tabStrip = container.querySelector('[title="src/index.ts"]')?.parentElement;
      for (const strip of [selectionStrip, tabStrip]) {
        expect([...(strip?.classList ?? [])]).toEqual(
          expect.arrayContaining([
            "flex-nowrap",
            "overflow-x-auto",
            "overflow-y-hidden",
            "overscroll-x-contain",
            "overscroll-y-none",
            "touch-pan-x",
          ]),
        );
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("cancels prior interaction-reset timers on rapid taps and on unmount in CodeSelectionToolbar", async () => {
    vi.useFakeTimers();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const interactingRef = { current: false };

    try {
      await act(async () => {
        root.render(
          <CodeSelectionToolbar
            compactMobile={true}
            floatingSelection={{
              top: 20,
              left: 20,
              startLine: 1,
              endLine: 3,
              selectedText: "const x = 1;",
            }}
            relativePath="src/index.ts"
            noteMode={false}
            noteText=""
            interactingWithSelectionBarRef={interactingRef}
            onNoteTextChange={() => {}}
            onToggleNoteMode={() => {}}
            onCloseNoteMode={() => {}}
            onDismissMobileSelection={() => {}}
            onClearSelection={() => {}}
            onClearSelectionAndNote={() => {}}
            onReferenceInChat={() => {}}
            onInsertMentionInChat={() => {}}
          />,
        );
      });

      const bar = container.querySelector<HTMLElement>(
        '[data-code-selection-toolbar="mobile-docked"]',
      )!;
      expect(bar).not.toBeNull();

      // Tap 1 at t=0, Tap 2 at t=200ms: first timer must be cancelled so flag stays true at t=360ms.
      await act(async () => {
        bar.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      });
      expect(interactingRef.current).toBe(true);
      vi.advanceTimersByTime(200);
      await act(async () => {
        bar.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      });
      vi.advanceTimersByTime(160);
      expect(interactingRef.current).toBe(true);

      // Clears 350ms after Tap 2.
      vi.advanceTimersByTime(200);
      expect(interactingRef.current).toBe(false);

      // Unmounting while a timer is active cancels it and resets the shared ref to false
      // so CodeEditorViewport never gets stranded unable to dismiss future selections.
      await act(async () => {
        bar.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      });
      expect(interactingRef.current).toBe(true);
      await act(async () => root.unmount());
      expect(interactingRef.current).toBe(false);
      vi.advanceTimersByTime(500);
      expect(interactingRef.current).toBe(false);
    } finally {
      vi.useRealTimers();
      container.remove();
    }
  });
});
