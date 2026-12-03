import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { RightPanelSplitLayout } from "./RightPanelSplitLayout";

describe("RightPanelSplitLayout", () => {
  it("keeps primary mounted cleanly when not split", () => {
    const markup = renderToStaticMarkup(
      <RightPanelSplitLayout
        isSplit={false}
        direction="horizontal"
        ratio={0.5}
        primaryContent={<div>Primary browser</div>}
        secondaryContent={null}
        secondarySurfaceId={null}
        availableSurfaces={[{ id: "browser:tab-1", title: "Preview", isPrimary: true }]}
        onRatioChange={vi.fn()}
        onSelectSecondarySurface={vi.fn()}
        onToggleDirection={vi.fn()}
        onSwapPanes={vi.fn()}
        onCloseSplit={vi.fn()}
      />,
    );

    expect(markup).toContain('data-right-panel-split="single"');
    expect(markup).toContain("Primary browser");
    expect(markup).not.toContain('role="separator"');
  });

  it("renders primary and secondary panes with a z-40 accessible resize separator", () => {
    const markup = renderToStaticMarkup(
      <RightPanelSplitLayout
        isSplit
        direction="horizontal"
        ratio={0.55}
        primaryContent={<div>Primary browser</div>}
        secondaryContent={<div>Secondary diff</div>}
        secondarySurfaceId="diff"
        availableSurfaces={[
          { id: "browser:tab-1", title: "Preview", isPrimary: true },
          { id: "diff", title: "Diff", isPrimary: false },
        ]}
        onRatioChange={vi.fn()}
        onSelectSecondarySurface={vi.fn()}
        onToggleDirection={vi.fn()}
        onSwapPanes={vi.fn()}
        onCloseSplit={vi.fn()}
      />,
    );

    expect(markup).toContain('data-right-panel-split="horizontal"');
    expect(markup).toContain("Primary browser");
    expect(markup).toContain("Secondary diff");
    expect(markup).toContain('role="separator"');
    expect(markup).toContain("z-40");
    expect(markup).toContain('aria-valuenow="55"');
    expect(markup).toContain('aria-label="Stack split panes vertically"');
    expect(markup).toContain('aria-label="Swap split panes"');
    expect(markup).toContain('aria-label="Close split pane"');
  });

  it("switches orientation metadata for vertical splits", () => {
    const markup = renderToStaticMarkup(
      <RightPanelSplitLayout
        isSplit
        direction="vertical"
        ratio={0.4}
        primaryContent={<div>Top pane</div>}
        secondaryContent={<div>Bottom pane</div>}
        secondarySurfaceId="terminal:thread"
        availableSurfaces={[
          { id: "browser:tab-1", title: "Preview", isPrimary: true },
          { id: "terminal:thread", title: "Terminal", isPrimary: false },
        ]}
        onRatioChange={vi.fn()}
        onSelectSecondarySurface={vi.fn()}
        onToggleDirection={vi.fn()}
        onSwapPanes={vi.fn()}
        onCloseSplit={vi.fn()}
      />,
    );

    expect(markup).toContain('data-right-panel-split="vertical"');
    expect(markup).toContain('aria-orientation="horizontal"');
    expect(markup).toContain('aria-label="Arrange split panes side by side"');
  });
});
