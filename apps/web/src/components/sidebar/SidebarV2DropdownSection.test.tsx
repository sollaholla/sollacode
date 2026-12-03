import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { SidebarV2DropdownSection, SidebarV2ScrollPane } from "./SidebarV2DropdownSection";

describe("SidebarV2 scroll modes", () => {
  it("uses localized scroll panes on desktop (default scrollable=true)", () => {
    const dropdownMarkup = renderToStaticMarkup(
      <SidebarV2DropdownSection
        label="Working"
        count={2}
        expanded
        onToggle={vi.fn()}
        toggleTestId="toggle"
        sectionTestId="section"
      >
        <div>Row 1</div>
      </SidebarV2DropdownSection>,
    );
    expect(dropdownMarkup).toContain('data-slot="scroll-area-viewport"');
    expect(dropdownMarkup).toContain("min-h-0 flex-1 max-h-fit");

    const paneMarkup = renderToStaticMarkup(
      <SidebarV2ScrollPane testId="active-pane">
        <div>Row 1</div>
      </SidebarV2ScrollPane>,
    );
    expect(paneMarkup).toContain('data-slot="scroll-area-viewport"');
    expect(paneMarkup).toContain("min-h-0 flex-1 max-h-fit");
  });

  it("renders natural-height non-nested content for mobile full-sidebar scroll (scrollable=false)", () => {
    const dropdownMarkup = renderToStaticMarkup(
      <SidebarV2DropdownSection
        label="Working"
        count={2}
        expanded
        scrollable={false}
        onToggle={vi.fn()}
        toggleTestId="toggle"
        sectionTestId="section"
      >
        <div>Row 1</div>
      </SidebarV2DropdownSection>,
    );
    expect(dropdownMarkup).not.toContain('data-slot="scroll-area-viewport"');
    expect(dropdownMarkup).not.toContain("max-h-fit");
    expect(dropdownMarkup).toContain("Row 1");

    const paneMarkup = renderToStaticMarkup(
      <SidebarV2ScrollPane testId="active-pane" scrollable={false}>
        <div>Row 1</div>
      </SidebarV2ScrollPane>,
    );
    expect(paneMarkup).not.toContain('data-slot="scroll-area-viewport"');
    expect(paneMarkup).not.toContain("max-h-fit");
    expect(paneMarkup).toContain("Row 1");
  });
});
