import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { Sidebar, SidebarProvider } from "./sidebar";

describe("Sidebar offcanvas accessibility", () => {
  it("marks collapsed offcanvas desktop sidebar container as inert and aria-hidden", () => {
    const collapsedMarkup = renderToStaticMarkup(
      <SidebarProvider defaultOpen={false}>
        <Sidebar collapsible="offcanvas">
          <button type="button">Sidebar Action</button>
        </Sidebar>
      </SidebarProvider>,
    );

    const containerMatch = collapsedMarkup.match(/<div\b[^>]*data-slot="sidebar-container"[^>]*>/);
    expect(containerMatch).not.toBeNull();
    expect(containerMatch![0]).toContain('aria-hidden="true"');
    expect(containerMatch![0]).toContain("inert");
  });

  it("keeps expanded desktop sidebar interactive and exposed to assistive tech", () => {
    const expandedMarkup = renderToStaticMarkup(
      <SidebarProvider defaultOpen>
        <Sidebar collapsible="offcanvas">
          <button type="button">Sidebar Action</button>
        </Sidebar>
      </SidebarProvider>,
    );

    const containerMatch = expandedMarkup.match(/<div\b[^>]*data-slot="sidebar-container"[^>]*>/);
    expect(containerMatch).not.toBeNull();
    expect(containerMatch![0]).not.toContain('aria-hidden="true"');
    expect(containerMatch![0]).not.toContain("inert");
  });
});
