import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import {
  Sidebar,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuSubButton,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
} from "./sidebar";
import { resolveSidebarState } from "./sidebarState";

function renderSidebarButton(className?: string) {
  return renderToStaticMarkup(
    <SidebarProvider>
      <SidebarMenuButton className={className}>Projects</SidebarMenuButton>
    </SidebarProvider>,
  );
}

describe("sidebar interactive cursors", () => {
  it("uses mobile sheet visibility for the shared responsive state", () => {
    expect(resolveSidebarState({ isMobile: true, open: true, openMobile: false })).toBe(
      "collapsed",
    );
    expect(resolveSidebarState({ isMobile: true, open: false, openMobile: true })).toBe("expanded");
    expect(resolveSidebarState({ isMobile: false, open: true, openMobile: false })).toBe(
      "expanded",
    );
  });

  it("exposes collapsed state for shared titlebar inset styling", () => {
    const html = renderToStaticMarkup(
      <SidebarProvider defaultOpen={false}>
        <div />
      </SidebarProvider>,
    );

    expect(html).toContain('data-sidebar-state="collapsed"');
  });

  it("keeps the sidebar trigger interactive inside Electron drag regions and allows caller size overrides", () => {
    const html = renderToStaticMarkup(
      <SidebarProvider>
        <SidebarTrigger />
      </SidebarProvider>,
    );

    expect(html).toContain("[-webkit-app-region:no-drag]");
    expect(html).toContain("size-[var(--workspace-titlebar-control-size)]");
    expect(html).toContain("sm:size-[var(--workspace-titlebar-control-size)]");
    expect(html).not.toContain("size-[var(--workspace-titlebar-control-size)]!");

    const mobileHtml = renderToStaticMarkup(
      <SidebarProvider>
        <SidebarTrigger className="size-11 sm:size-11" />
      </SidebarProvider>,
    );
    expect(mobileHtml).toContain("size-11");
    expect(mobileHtml).toContain("sm:size-11");
    expect(mobileHtml).not.toContain("size-[var(--workspace-titlebar-control-size)]");
  });

  it("uses shared geometry and icon constraints for menu buttons by default", () => {
    const html = renderSidebarButton();

    expect(html).toContain('data-slot="sidebar-menu-button"');
    expect(html).toContain("h-8");
    expect(html).toContain("rounded-md");
    expect(html).toContain("px-2");
    expect(html).toContain("py-1.5");
    expect(html).toContain("]:size-4");
    expect(html).toContain("]:shrink-0");
    expect(html).toContain("cursor-pointer");
  });

  it("applies the shared default treatment to icon-only menu buttons", () => {
    const html = renderToStaticMarkup(
      <SidebarProvider>
        <SidebarMenuButton size="icon">
          <span>+</span>
        </SidebarMenuButton>
      </SidebarProvider>,
    );

    expect(html).toContain("size-8");
    expect(html).toContain("justify-center");
    expect(html).toContain("p-0");
    expect(html).toContain("font-medium");
    expect(html).toContain("text-sidebar-muted-foreground");
  });

  it("lets project drag handles override the default pointer cursor", () => {
    const html = renderSidebarButton("cursor-grab");

    expect(html).toContain("cursor-grab");
    expect(html).not.toContain("cursor-pointer");
  });

  it("uses a pointer cursor for menu actions", () => {
    const html = renderToStaticMarkup(
      <SidebarMenuAction aria-label="Create thread">
        <span>+</span>
      </SidebarMenuAction>,
    );

    expect(html).toContain('data-slot="sidebar-menu-action"');
    expect(html).toContain("cursor-pointer");
  });

  it("uses a pointer cursor for submenu buttons", () => {
    const html = renderToStaticMarkup(
      <SidebarMenuSubButton render={<button type="button" />}>Show more</SidebarMenuSubButton>,
    );

    expect(html).toContain('data-slot="sidebar-menu-sub-button"');
    expect(html).toContain("cursor-pointer");
    expect(html).toContain("max-md:h-11");
    expect(html).toContain("pointer-coarse:after:min-h-11");
  });

  it("enforces 44px mobile and coarse-pointer hit targets on sidebar menu buttons", () => {
    const defaultHtml = renderSidebarButton();
    expect(defaultHtml).toContain("max-md:h-11");
    expect(defaultHtml).toContain("pointer-coarse:after:min-h-11");
    expect(defaultHtml).toContain("pointer-coarse:after:min-w-11");

    const iconHtml = renderToStaticMarkup(
      <SidebarProvider>
        <SidebarMenuButton size="icon" aria-label="New thread">
          <span>+</span>
        </SidebarMenuButton>
      </SidebarProvider>,
    );
    expect(iconHtml).toContain("max-md:size-11");
    expect(iconHtml).toContain("pointer-coarse:after:min-h-11");
    expect(iconHtml).toContain("pointer-coarse:after:min-w-11");
  });

  it("renders a focusable div[role=separator] for resizable sidebar rails instead of button[role=separator]", () => {
    const resizableHtml = renderToStaticMarkup(
      <SidebarProvider defaultOpen>
        <Sidebar resizable={{ minWidth: 240, maxWidth: 480 }}>
          <SidebarRail />
        </Sidebar>
      </SidebarProvider>,
    );
    expect(resizableHtml).toMatch(/<div[^>]*role="separator"[^>]*tabindex="0"/i);
    expect(resizableHtml).not.toMatch(/<button[^>]*role="separator"/i);

    const staticHtml = renderToStaticMarkup(
      <SidebarProvider defaultOpen={false}>
        <Sidebar resizable={{ minWidth: 240, maxWidth: 480 }}>
          <SidebarRail />
        </Sidebar>
      </SidebarProvider>,
    );
    expect(staticHtml).toMatch(/<button[^>]*data-slot="sidebar-rail"/i);
    expect(staticHtml).not.toContain('role="separator"');
  });
});
