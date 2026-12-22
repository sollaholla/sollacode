import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  FILL_PREVIEW_VIEWPORT,
  ProviderDriverKind,
  ThreadId,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { reorderSurfaces, type RightPanelSurface } from "~/rightPanelStore";
import { resolveHostedBrowserWebviewWrapperStyle } from "~/browser/hostedBrowserWebviewStyle";

import {
  isPointerOverTabStrip,
  rightPanelNewSurfaceKinds,
  resolveEnteringTabIds,
  resolveHorizontalTabWheelDelta,
  resolveRightPanelSurfaceTitle,
  rightPanelTabContextMenuItems,
  rightPanelTabDomId,
  RightPanelEmptyState,
  RIGHT_PANEL_HEADER_Z_INDEX,
  RightPanelTabs,
  routeCapturedHorizontalTabWheel,
  routeHorizontalTabWheel,
  shouldShowFloatingPreviewIcon,
  shouldShowSideChatProviderIcon,
} from "./RightPanelTabs";
import { pinHorizontalTabTransform } from "./rightPanelTabs/SortableTab";

describe("right-panel artifact access", () => {
  it("leaves closing the sheet to the one control in the header", () => {
    // The sheet header used to carry a "Close panel" X on the left while the
    // layout controls on the right already held "Toggle right panel", which
    // runs the identical close path when the panel is open. Two controls, one
    // job, on the layout with the least room for either.
    const markup = renderToStaticMarkup(
      <RightPanelTabs
        mode="sheet"
        surfaces={[]}
        activeSurfaceId={null}
        pendingSurfaceIds={new Set()}
        previewSessions={{}}
        floatingPreviewTabIds={undefined}
        terminalLabelsById={new Map()}
        sideChatStatusByThreadId={new Map()}
        onActivate={vi.fn()}
        onCloseSurface={vi.fn()}
        onCloseOtherSurfaces={vi.fn()}
        onCloseSurfacesToRight={vi.fn()}
        onCloseAllSurfaces={vi.fn()}
        onRenameSurface={vi.fn()}
        onReorderSurface={vi.fn()}
        onCopyFilePath={vi.fn()}
        onCopySideChatId={vi.fn()}
        onAddBrowser={vi.fn()}
        onAddTerminal={vi.fn()}
        onAddDiff={vi.fn()}
        onAddFiles={vi.fn()}
        onAddSideChat={vi.fn()}
        browserAvailable
        diffAvailable
        filesAvailable
        sideChatAvailable
        layoutControls={<button type="button" aria-label="Toggle right panel" />}
      >
        <div />
      </RightPanelTabs>,
    );

    expect(markup).not.toContain('aria-label="Close panel"');
    // The remaining way out has to actually be rendered — dropping the X
    // without it would trap the sheet open.
    expect(markup).toContain('aria-label="Toggle right panel"');
  });

  it("pins the add-surface button outside the scrolling tab strip so overflow cannot clip it", () => {
    const surfaces: RightPanelSurface[] = [
      { id: "files", kind: "files" },
      { id: "diff", kind: "diff" },
    ];
    const markup = renderToStaticMarkup(
      <RightPanelTabs
        mode="sheet"
        surfaces={surfaces}
        activeSurfaceId={surfaces[0]!.id}
        pendingSurfaceIds={new Set()}
        previewSessions={{}}
        floatingPreviewTabIds={undefined}
        terminalLabelsById={new Map()}
        sideChatStatusByThreadId={new Map()}
        onActivate={vi.fn()}
        onCloseSurface={vi.fn()}
        onCloseOtherSurfaces={vi.fn()}
        onCloseSurfacesToRight={vi.fn()}
        onCloseAllSurfaces={vi.fn()}
        onRenameSurface={vi.fn()}
        onReorderSurface={vi.fn()}
        onCopyFilePath={vi.fn()}
        onCopySideChatId={vi.fn()}
        onAddBrowser={vi.fn()}
        onAddTerminal={vi.fn()}
        onAddDiff={vi.fn()}
        onAddFiles={vi.fn()}
        onAddSideChat={vi.fn()}
        browserAvailable
        diffAvailable
        filesAvailable
        sideChatAvailable
        layoutControls={<button type="button" aria-label="Close workspace panel" />}
      >
        <div />
      </RightPanelTabs>,
    );

    const tabListIndex = markup.indexOf("data-right-panel-tab-list");
    const addButtonIndex = markup.indexOf('aria-label="Add panel surface"');
    const closeButtonIndex = markup.indexOf('aria-label="Close workspace panel"');
    expect(tabListIndex).toBeGreaterThan(-1);
    expect(addButtonIndex).toBeGreaterThan(tabListIndex);
    expect(closeButtonIndex).toBeGreaterThan(addButtonIndex);
    // Verify the scroll-area root closed before AddSurfaceMenu was rendered.
    const betweenTabListAndAdd = markup.slice(tabListIndex, addButtonIndex);
    const openDivs = (betweenTabListAndAdd.match(/<div\b/g) ?? []).length;
    const closeDivs = (betweenTabListAndAdd.match(/<\/div>/g) ?? []).length;
    expect(closeDivs).toBe(openDivs + 1);
  });

  it("adds an Artifacts picker to the new-surface menu when choices are available", () => {
    expect(rightPanelNewSurfaceKinds(true)).toEqual([
      "browser",
      "simulator",
      "terminal",
      "code",
      "files",
      "artifact",
      "diff",
      "side-chat",
    ]);
    expect(rightPanelNewSurfaceKinds(false)).toEqual([
      "browser",
      "simulator",
      "terminal",
      "code",
      "files",
      "diff",
      "side-chat",
    ]);
  });
});

describe("right-panel tab entrance", () => {
  it("eases in a tab added beside tabs that were already there", () => {
    expect([...resolveEnteringTabIds(["files"], ["files", "diff"])]).toEqual(["diff"]);
  });

  it("eases in the first tab of an empty panel", () => {
    expect([...resolveEnteringTabIds([], ["files"])]).toEqual(["files"]);
  });

  it("stays still when every tab is replaced, which is a thread switch", () => {
    expect(resolveEnteringTabIds(["files", "diff"], ["terminal"]).size).toBe(0);
  });

  it("has nothing to ease in when a tab closes or moves", () => {
    expect(resolveEnteringTabIds(["files", "diff"], ["diff"]).size).toBe(0);
    expect(resolveEnteringTabIds(["files", "diff"], ["diff", "files"]).size).toBe(0);
  });
});

describe("right-panel tab naming", () => {
  it("repairs page-title punctuation while preserving explicit tab names", () => {
    const previewSurface: RightPanelSurface = {
      id: "browser:tab-1",
      kind: "preview",
      resourceId: "tab-1",
    };
    const snapshot: PreviewSessionSnapshot = {
      threadId: ThreadId.make("thread-1"),
      tabId: "tab-1",
      navStatus: {
        _tag: "Success",
        url: "http://localhost:5931/.music-design.html",
        title: "Patient music \u00c2\u00b7 layout preview",
      },
      canGoBack: false,
      canGoForward: false,
      viewport: FILL_PREVIEW_VIEWPORT,
      updatedAt: "2026-10-03T12:00:00.000Z",
    };
    const sessions = { "tab-1": snapshot };
    expect(resolveRightPanelSurfaceTitle(previewSurface, sessions, new Map())).toBe(
      "Patient music · layout preview",
    );
    expect(
      resolveRightPanelSurfaceTitle(
        { ...previewSurface, customTitle: "Encoding example: \u00c2\u00b7" },
        sessions,
        new Map(),
      ),
    ).toBe("Encoding example: \u00c2\u00b7");
    expect(snapshot.navStatus).toMatchObject({
      title: "Patient music \u00c2\u00b7 layout preview",
    });
  });

  const terminalSurface: RightPanelSurface = {
    id: "terminal:thread",
    kind: "terminal",
    resourceId: "term-1",
    terminalIds: ["term-1", "term-2"],
    activeTerminalId: "term-1",
  };

  it("offers Rename and Reset name for renamable tabs, and omits them for the fixed Terminal tab", () => {
    const previewSurface: RightPanelSurface = {
      id: "browser:tab-1",
      kind: "preview",
      resourceId: "tab-1",
    };
    expect(rightPanelTabContextMenuItems(previewSurface, 0, 2).map((item) => item.id)).toEqual([
      "rename",
      "close",
      "close-others",
      "close-to-right",
      "close-all",
    ]);
    expect(
      rightPanelTabContextMenuItems({ ...previewSurface, customTitle: "Build logs" }, 0, 2).map(
        (item) => item.id,
      ),
    ).toEqual(["rename", "reset-name", "close", "close-others", "close-to-right", "close-all"]);
    expect(rightPanelTabContextMenuItems(terminalSurface, 0, 2).map((item) => item.id)).toEqual([
      "close",
      "close-others",
      "close-to-right",
      "close-all",
    ]);
    expect(
      rightPanelTabContextMenuItems({ ...terminalSurface, customTitle: "Legacy" }, 0, 2).map(
        (item) => item.id,
      ),
    ).toEqual(["close", "close-others", "close-to-right", "close-all"]);
  });

  it("offers Copy chat ID only for a side chat, whose id is otherwise unreachable", () => {
    const sideChat: RightPanelSurface = {
      id: "side-chat:thread-7",
      kind: "side-chat",
      resourceId: "thread-7",
      title: "Research",
    };
    expect(rightPanelTabContextMenuItems(sideChat, 0, 2).map((item) => item.id)).toEqual([
      "toggle-pin",
      "copy-chat-id",
      "rename",
      "close",
      "close-others",
      "close-to-right",
      "close-all",
    ]);
    expect(
      rightPanelTabContextMenuItems({ ...sideChat, customTitle: "Stale local" }, 0, 2).map(
        (item) => item.id,
      ),
    ).toEqual([
      "toggle-pin",
      "copy-chat-id",
      "rename",
      "close",
      "close-others",
      "close-to-right",
      "close-all",
    ]);
    expect(resolveRightPanelSurfaceTitle({ ...sideChat, customTitle: "Stale local" }, {})).toBe(
      "Research",
    );
    expect(rightPanelTabContextMenuItems(terminalSurface, 0, 2)).not.toContainEqual(
      expect.objectContaining({ id: "copy-chat-id" }),
    );
  });

  it("force-names the shared Terminal tab 'Terminal' regardless of live shell labels or customTitle", () => {
    const liveLabels = new Map([
      ["term-1", "codex"],
      ["term-2", "pnpm dev"],
    ]);
    expect(resolveRightPanelSurfaceTitle(terminalSurface, {}, liveLabels)).toBe("Terminal");
    expect(
      resolveRightPanelSurfaceTitle(
        { ...terminalSurface, activeTerminalId: "term-2" },
        {},
        liveLabels,
      ),
    ).toBe("Terminal");
    expect(
      resolveRightPanelSurfaceTitle(
        { ...terminalSurface, customTitle: "Deployment" },
        {},
        liveLabels,
      ),
    ).toBe("Terminal");
  });
});

describe("floating browser tab indicator", () => {
  const previewSurface: RightPanelSurface = {
    id: "browser:tab-2",
    kind: "preview",
    resourceId: "tab-2",
  };

  it("marks only an inactive tab whose floating window is open", () => {
    const floating = new Set(["tab-2"]);
    expect(shouldShowFloatingPreviewIcon(previewSurface, false, floating)).toBe(true);
    expect(shouldShowFloatingPreviewIcon(previewSurface, true, floating)).toBe(false);
    expect(shouldShowFloatingPreviewIcon(previewSurface, false, new Set())).toBe(false);
  });

  it("never marks non-browser surfaces", () => {
    expect(
      shouldShowFloatingPreviewIcon({ id: "diff", kind: "diff" }, false, new Set(["tab-2"])),
    ).toBe(false);
  });
});

describe("RightPanelEmptyState", () => {
  it.each([true, false])(
    "offers all right-panel surfaces with descriptions and side-chat availability %s",
    (sideChatAvailable) => {
      const markup = renderToStaticMarkup(
        <RightPanelEmptyState
          onAddBrowser={vi.fn()}
          onAddSimulator={vi.fn()}
          onAddTerminal={vi.fn()}
          onAddCode={vi.fn()}
          onAddFiles={vi.fn()}
          onAddDiff={vi.fn()}
          onAddSideChat={vi.fn()}
          browserAvailable
          simulatorAvailable
          codeAvailable
          diffAvailable
          filesAvailable
          sideChatAvailable={sideChatAvailable}
        />,
      );

      expect(markup.match(/<button/g)).toHaveLength(7);
      expect(markup).toContain("Browser");
      expect(markup).toContain("Simulator");
      expect(markup).toContain("Run and interact with iOS or Android simulators.");
      expect(markup).toContain("Terminal");
      expect(markup).toContain("Code");
      expect(markup).toContain("IDE with explorer, autocomplete, git blame, and debugging.");
      expect(markup).toContain("Files");
      expect(markup).toContain("Diff");
      expect(markup).toContain("Side Chat");
      expect(markup).toContain("Fork an isolated, disposable sub-agent.");
      const sideChatButton = markup
        .match(/<button\b[^>]*>[\s\S]*?<\/button>/g)
        ?.find((button) => button.includes("Side Chat"));
      expect(sideChatButton).toBeDefined();
      expect(sideChatButton?.includes('aria-disabled="true"')).toBe(!sideChatAvailable);
    },
  );

  it("offers artifacts as a surface only when there is a menu to open", () => {
    const render = (artifactMenu?: ReactNode) =>
      renderToStaticMarkup(
        <RightPanelEmptyState
          onAddBrowser={vi.fn()}
          onAddSimulator={vi.fn()}
          onAddTerminal={vi.fn()}
          onAddCode={vi.fn()}
          onAddFiles={vi.fn()}
          onAddDiff={vi.fn()}
          onAddSideChat={vi.fn()}
          browserAvailable
          simulatorAvailable
          codeAvailable
          diffAvailable
          filesAvailable
          sideChatAvailable
          artifactMenu={artifactMenu}
        />,
      );

    const withMenu = render(<div>Feature tour</div>);
    expect(withMenu).toContain("Artifacts");
    expect(withMenu).toContain("Open or request an artifact for this thread.");
    expect(withMenu.match(/<button/g)).toHaveLength(8);
    // The choices wait in the popup until the card is pressed.
    expect(withMenu).not.toContain("Feature tour");

    expect(render()).not.toContain("Artifacts");
  });
});

describe("right-panel tab-strip wheel routing", () => {
  it("keeps the complete scrolling viewport out of Electron drag hit-testing", () => {
    const noop = vi.fn();
    const markup = renderToStaticMarkup(
      <RightPanelTabs
        mode="inline"
        layoutControls={<button type="button" aria-label="Toggle right panel" />}
        surfaces={[]}
        activeSurfaceId={null}
        pendingSurfaceIds={new Set()}
        previewSessions={{}}
        floatingPreviewTabIds={undefined}
        terminalLabelsById={new Map()}
        sideChatStatusByThreadId={new Map()}
        onActivate={noop}
        onCloseSurface={noop}
        onCloseOtherSurfaces={noop}
        onCloseSurfacesToRight={noop}
        onCloseAllSurfaces={noop}
        onRenameSurface={noop}
        onReorderSurface={noop}
        onCopyFilePath={noop}
        onCopySideChatId={noop}
        onAddBrowser={noop}
        onAddTerminal={noop}
        onAddDiff={noop}
        onAddFiles={noop}
        onAddSideChat={noop}
        browserAvailable
        diffAvailable
        filesAvailable
        sideChatAvailable
      >
        <div />
      </RightPanelTabs>,
    );

    expect(markup).toContain("[-webkit-app-region:no-drag]");
    expect(markup).toContain("overflow-y-hidden!");
    expect(markup).toContain("overscroll-y-none!");
    expect(markup).toContain("touch-pan-x!");
    expect(markup).toContain('data-right-panel-tab-list="true"');
    const previewStyle = resolveHostedBrowserWebviewWrapperStyle({
      active: true,
      rect: { x: 320, y: 0, width: 960, height: 800 },
      hiddenSize: { width: 1280, height: 800 },
    });
    expect(RIGHT_PANEL_HEADER_Z_INDEX).toBeGreaterThan(previewStyle.zIndex);
    expect(markup).toContain(`style="z-index:${RIGHT_PANEL_HEADER_Z_INDEX}"`);
    expect(markup).toContain("pointer-events-auto relative isolate");
    expect(markup).toContain('aria-label="Toggle right panel"');
  });

  it("pins tab drag transforms strictly to the horizontal axis (y === 0)", () => {
    expect(pinHorizontalTabTransform(null)).toBeNull();
    expect(
      pinHorizontalTabTransform({
        x: 64,
        y: -120,
        scaleX: 1,
        scaleY: 1,
      }),
    ).toEqual({
      x: 64,
      y: 0,
      scaleX: 1,
      scaleY: 1,
    });
  });

  it("uses native horizontal trackpad movement even when a child control owns the pointer", () => {
    expect(
      resolveHorizontalTabWheelDelta({
        deltaX: 42,
        deltaY: 3,
        deltaMode: 0,
        viewportWidth: 500,
      }),
    ).toBe(42);
  });

  it("translates a mouse wheel into horizontal tab movement", () => {
    expect(
      resolveHorizontalTabWheelDelta({
        deltaX: 0,
        deltaY: -3,
        deltaMode: 1,
        viewportWidth: 500,
      }),
    ).toBe(-48);
  });

  it("scales page-mode wheel movement to the visible strip width", () => {
    expect(
      resolveHorizontalTabWheelDelta({
        deltaX: 0,
        deltaY: 1,
        deltaMode: 2,
        viewportWidth: 640,
      }),
    ).toBe(640);
  });

  it("uses the dominant axis instead of tiny trackpad cross-axis noise", () => {
    expect(
      resolveHorizontalTabWheelDelta({
        deltaX: 0.25,
        deltaY: 18,
        deltaMode: 0,
        viewportWidth: 500,
      }),
    ).toBe(18);
  });

  it("routes the gesture even when a nested close control is the event target", () => {
    const viewport = { clientWidth: 400, scrollWidth: 1_000, scrollLeft: 100 };
    const event = {
      deltaX: 0,
      deltaY: 24,
      deltaMode: 0,
      target: { tagName: "BUTTON", ariaLabel: "Close Side Chat" },
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };

    expect(routeHorizontalTabWheel(viewport, event)).toBe(true);
    expect(viewport.scrollLeft).toBe(124);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
    expect(event.stopImmediatePropagation).toHaveBeenCalledOnce();
  });

  it("claims a close-button gesture from window capture before document scroll locks", () => {
    const viewport = { clientWidth: 400, scrollWidth: 1_000, scrollLeft: 100 };
    const closeButton = { tagName: "BUTTON", ariaLabel: "Close Side Chat" };
    const event = {
      deltaX: 32,
      deltaY: 0,
      deltaMode: 0,
      clientX: 120,
      clientY: 20,
      composedPath: () => [closeButton, { role: "tab" }, viewport, { role: "document" }],
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };

    expect(routeCapturedHorizontalTabWheel(viewport, event)).toBe(true);
    expect(viewport.scrollLeft).toBe(132);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
    expect(event.stopImmediatePropagation).toHaveBeenCalledOnce();
  });

  it("ignores window-captured wheel gestures from outside the tab strip", () => {
    const viewport = { clientWidth: 400, scrollWidth: 1_000, scrollLeft: 100 };
    const event = {
      deltaX: 32,
      deltaY: 0,
      deltaMode: 0,
      clientX: 900,
      clientY: 600,
      composedPath: () => [{ role: "conversation" }, { role: "document" }],
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };

    expect(routeCapturedHorizontalTabWheel(viewport, event)).toBe(false);
    expect(viewport.scrollLeft).toBe(100);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).not.toHaveBeenCalled();
  });

  const STRIP_BOX = { left: 0, top: 0, right: 400, bottom: 44 };

  it("keeps scrolling when a hovered child retargets the gesture off the viewport", () => {
    const viewport = { clientWidth: 400, scrollWidth: 1_000, scrollLeft: 100 };
    const event = {
      deltaX: 32,
      deltaY: 0,
      deltaMode: 0,
      clientX: 180,
      clientY: 20,
      // A label span, close glyph, or overlay can leave the viewport out of the
      // composed path entirely; the pointer is still over the strip.
      composedPath: () => [{ tagName: "SPAN" }, { role: "document" }],
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };

    expect(routeCapturedHorizontalTabWheel(viewport, event, () => STRIP_BOX)).toBe(true);
    expect(viewport.scrollLeft).toBe(132);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it("still declines a retargeted gesture whose pointer is outside the strip", () => {
    const viewport = { clientWidth: 400, scrollWidth: 1_000, scrollLeft: 100 };
    const event = {
      deltaX: 32,
      deltaY: 0,
      deltaMode: 0,
      clientX: 180,
      clientY: 500,
      composedPath: () => [{ tagName: "SPAN" }, { role: "document" }],
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };

    expect(routeCapturedHorizontalTabWheel(viewport, event, () => STRIP_BOX)).toBe(false);
    expect(viewport.scrollLeft).toBe(100);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it("reads the strip box only when the composed path misses", () => {
    const viewport = { clientWidth: 400, scrollWidth: 1_000, scrollLeft: 100 };
    const readBox = vi.fn(() => STRIP_BOX);
    const event = {
      deltaX: 32,
      deltaY: 0,
      deltaMode: 0,
      clientX: 180,
      clientY: 20,
      composedPath: () => [viewport],
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };

    expect(routeCapturedHorizontalTabWheel(viewport, event, readBox)).toBe(true);
    expect(readBox).not.toHaveBeenCalled();
  });

  it("treats the strip box edges as inside", () => {
    expect(isPointerOverTabStrip(STRIP_BOX, { clientX: 0, clientY: 0 })).toBe(true);
    expect(isPointerOverTabStrip(STRIP_BOX, { clientX: 400, clientY: 44 })).toBe(true);
    expect(isPointerOverTabStrip(STRIP_BOX, { clientX: 401, clientY: 44 })).toBe(false);
    expect(isPointerOverTabStrip(STRIP_BOX, { clientX: 400, clientY: 45 })).toBe(false);
  });

  it("leaves the wheel available to an ancestor when the strip cannot move farther", () => {
    const viewport = { clientWidth: 400, scrollWidth: 1_000, scrollLeft: 600 };
    const event = {
      deltaX: 0,
      deltaY: 24,
      deltaMode: 0,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };

    expect(routeHorizontalTabWheel(viewport, event)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).not.toHaveBeenCalled();
    expect(event.stopImmediatePropagation).not.toHaveBeenCalled();
  });
});

describe("right-panel tab reordering", () => {
  const surfaces = [
    { id: "diff", kind: "diff" },
    { id: "files", kind: "files" },
    { id: "plan", kind: "plan" },
  ] as const;

  it("moves a tab forward into the slot it was dropped on", () => {
    expect(reorderSurfaces(surfaces, "diff", "plan").map((surface) => surface.id)).toEqual([
      "files",
      "plan",
      "diff",
    ]);
  });

  it("moves a tab backward into the slot it was dropped on", () => {
    expect(reorderSurfaces(surfaces, "plan", "diff").map((surface) => surface.id)).toEqual([
      "plan",
      "diff",
      "files",
    ]);
  });

  it("returns the same array for a no-op drop so the store skips a write", () => {
    expect(reorderSurfaces(surfaces, "files", "files")).toBe(surfaces);
    expect(reorderSurfaces(surfaces, "files", "missing")).toBe(surfaces);
    expect(reorderSurfaces(surfaces, "missing", "files")).toBe(surfaces);
  });
});

describe("side-chat tab icon", () => {
  const provider = {
    driverKind: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
  };

  it("replaces the generic chat icon only after the first side-chat message", () => {
    expect(
      shouldShowSideChatProviderIcon({ hasConversation: false, isWorking: false, provider }),
    ).toBe(false);
    expect(
      shouldShowSideChatProviderIcon({ hasConversation: true, isWorking: false, provider }),
    ).toBe(true);
  });

  it("keeps the generic icon when provider identity has not arrived yet", () => {
    expect(
      shouldShowSideChatProviderIcon({ hasConversation: true, isWorking: true, provider: null }),
    ).toBe(false);
  });
});

describe("right-panel split controls", () => {
  it("adds split context menu actions when split options are supplied", () => {
    const diffSurface: RightPanelSurface = { id: "diff", kind: "diff" };
    expect(
      rightPanelTabContextMenuItems(diffSurface, 1, 2, {
        canSplit: true,
        activeSurfaceId: "browser:tab-1",
        secondarySurfaceId: null,
      }).map((item) => item.id),
    ).toContain("open-in-split");

    expect(
      rightPanelTabContextMenuItems(diffSurface, 1, 2, {
        canSplit: true,
        activeSurfaceId: "browser:tab-1",
        secondarySurfaceId: "diff",
      }).map((item) => item.id),
    ).toEqual(expect.arrayContaining(["swap-split", "close-split"]));
  });

  it("marks both primary and secondary active tabs and renders the split toggle inline", () => {
    const surfaces: RightPanelSurface[] = [
      { id: "browser:tab-1", kind: "preview", resourceId: "tab-1" },
      { id: "diff", kind: "diff" },
    ];
    const markup = renderToStaticMarkup(
      <RightPanelTabs
        mode="inline"
        surfaces={surfaces}
        activeSurfaceId="browser:tab-1"
        secondarySurfaceId="diff"
        pendingSurfaceIds={new Set()}
        previewSessions={{}}
        floatingPreviewTabIds={undefined}
        terminalLabelsById={new Map()}
        sideChatStatusByThreadId={new Map()}
        onActivate={vi.fn()}
        onToggleSplit={vi.fn()}
        onCloseSurface={vi.fn()}
        onCloseOtherSurfaces={vi.fn()}
        onCloseSurfacesToRight={vi.fn()}
        onCloseAllSurfaces={vi.fn()}
        onRenameSurface={vi.fn()}
        onReorderSurface={vi.fn()}
        onCopyFilePath={vi.fn()}
        onCopySideChatId={vi.fn()}
        onAddBrowser={vi.fn()}
        onAddTerminal={vi.fn()}
        onAddDiff={vi.fn()}
        onAddFiles={vi.fn()}
        onAddSideChat={vi.fn()}
        browserAvailable
        diffAvailable
        filesAvailable
        sideChatAvailable
      >
        <div />
      </RightPanelTabs>,
    );

    expect(markup).toContain('data-secondary-active-tab="true"');
    expect(markup).toContain("data-right-panel-split-toggle");
    expect(markup).toContain('role="tablist"');
    expect(markup).toContain('role="tab"');
    expect(markup).toContain('aria-selected="true"');
    expect(markup).toContain('aria-selected="false"');
    expect(markup).toContain('role="tabpanel"');
    // Tablist owns only valid whitespace-free `role="tab"` ids via `aria-owns`,
    // never dnd-kit's `role="status"` live region or close buttons, and tabs
    // never inherit invalid `aria-pressed` / `aria-roledescription="sortable"`.
    const expectedOwned = `${rightPanelTabDomId("browser:tab-1")} ${rightPanelTabDomId("diff")}`;
    expect(markup).toContain(`aria-owns="${expectedOwned}"`);
    expect(markup).toContain(`aria-labelledby="${rightPanelTabDomId("browser:tab-1")}"`);
    const tabTags = markup.match(/<button[^>]*role="tab"[^>]*>/g) ?? [];
    expect(tabTags).toHaveLength(2);
    for (const tabTag of tabTags) {
      expect(tabTag).not.toContain("aria-pressed=");
      expect(tabTag).not.toContain("aria-roledescription=");
    }
    expect(markup).toMatch(
      /<div role="tablist" aria-label="Open workspace tabs" aria-owns="[^"]+" class="pointer-events-none absolute inset-0"><\/div>/,
    );
  });

  it("encodes spaces in file-tab DOM ids so aria-owns and aria-labelledby remain valid IDREFs", () => {
    const spacedId = "file:docs/Release Notes.md";
    const domId = rightPanelTabDomId(spacedId);
    expect(domId).not.toMatch(/\s/);
    expect(domId).toBe("right-panel-tab-file%3Adocs%2FRelease%20Notes.md");
  });

  it("offers Pin/Unpin in the side-chat tab menu and renders a pin badge when pinned", () => {
    const surface: RightPanelSurface = {
      id: "side-chat:side-1",
      kind: "side-chat",
      resourceId: ThreadId.make("side-1"),
      title: "Scheduled audit",
    };
    const unpinnedItems = rightPanelTabContextMenuItems(surface, 0, 1, undefined, {
      pinned: false,
    });
    const pinnedItems = rightPanelTabContextMenuItems(surface, 0, 1, undefined, {
      pinned: true,
    });
    expect(unpinnedItems.find((item) => item.id === "toggle-pin")?.label).toBe("Pin side chat");
    expect(pinnedItems.find((item) => item.id === "toggle-pin")?.label).toBe("Unpin side chat");

    const markup = renderToStaticMarkup(
      <RightPanelTabs
        mode="inline"
        surfaces={[surface]}
        activeSurfaceId={surface.id}
        pendingSurfaceIds={new Set()}
        previewSessions={{}}
        floatingPreviewTabIds={undefined}
        terminalLabelsById={new Map()}
        sideChatStatusByThreadId={
          new Map([
            [
              surface.resourceId,
              {
                hasConversation: true,
                isWorking: false,
                pinnedAt: "2026-10-01T10:00:00.000Z",
                provider: null,
              },
            ],
          ])
        }
        onActivate={vi.fn()}
        onCloseSurface={vi.fn()}
        onCloseOtherSurfaces={vi.fn()}
        onCloseSurfacesToRight={vi.fn()}
        onCloseAllSurfaces={vi.fn()}
        onRenameSurface={vi.fn()}
        onReorderSurface={vi.fn()}
        onCopyFilePath={vi.fn()}
        onCopySideChatId={vi.fn()}
        onTogglePinSideChat={vi.fn()}
        onAddBrowser={vi.fn()}
        onAddTerminal={vi.fn()}
        onAddDiff={vi.fn()}
        onAddFiles={vi.fn()}
        onAddSideChat={vi.fn()}
        browserAvailable
        diffAvailable
        filesAvailable
        sideChatAvailable
      >
        <div />
      </RightPanelTabs>,
    );
    expect(markup).toContain('aria-label="Pinned"');
  });
});
