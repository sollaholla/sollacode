// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

let pathname = "/";
let portraitSettingsLayout = false;
let routeParams: Record<string, string> = {};

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    replace: _replace,
    to,
    ...props
  }: React.PropsWithChildren<Record<string, unknown>>) => (
    <a href={typeof to === "string" ? to : undefined} {...props}>
      {children}
    </a>
  ),
  useLocation: () => ({ pathname }),
  useParams: () => routeParams,
  useCanGoBack: () => true,
  useNavigate: () => () => Promise.resolve(),
  useRouter: () => ({
    history: { location: { state: { __TSR_index: 1 } }, go: () => {} },
    navigate: () => Promise.resolve(),
  }),
}));
vi.mock("../NotificationBell", () => ({
  NotificationBell: () => <button type="button">Notifications</button>,
}));
vi.mock("../chat/HostVitalsChip", () => ({
  HostVitalsChip: ({ environmentId }: { environmentId: string }) => (
    <span data-host-vitals-chip={environmentId} />
  ),
}));
vi.mock("../../composerDraftStore", () => ({
  DraftId: { make: (id: string) => id },
  useComposerDraftStore: () => null,
}));
vi.mock("../ui/sidebar", () => ({
  SidebarTrigger: ({ closedIcon, ...props }: Record<string, unknown>) => (
    <button type="button" data-closed-icon={closedIcon ? "custom" : "default"} {...props} />
  ),
}));
vi.mock("../settings/SettingsMobileTabs", () => ({
  useSettingsMobileTabs: () => portraitSettingsLayout,
}));

const { MobileTopBar } = await import("./MobileTopBar.tsx");

describe("MobileTopBar", () => {
  beforeEach(() => {
    pathname = "/";
    portraitSettingsLayout = false;
    routeParams = {};
  });

  it("stays a phone-only row", () => {
    expect(renderToStaticMarkup(<MobileTopBar />)).toContain("md:hidden");
  });

  it("places notifications after the Solla mark", () => {
    const markup = renderToStaticMarkup(<MobileTopBar />);
    expect(markup.indexOf("Notifications")).toBeGreaterThan(markup.indexOf("solla-code-mark"));
    expect(markup.indexOf("Notifications")).toBeLessThan(
      markup.indexOf("data-mobile-top-bar-trailing"),
    );
  });

  it("keeps a slot at the right edge for a screen's folded-away header", () => {
    const markup = renderToStaticMarkup(<MobileTopBar />);
    const slot = markup.indexOf("data-mobile-top-bar-trailing");
    expect(slot).toBeGreaterThan(markup.indexOf("Solla"));
    // The slot is the last thing in a group pinned to the right edge.
    expect(markup.lastIndexOf("ml-auto", slot)).toBeGreaterThan(markup.indexOf("Solla"));
    expect(markup.slice(slot)).not.toContain("<button");
  });

  it("puts the remote machine's battery and disk at the far right, left of the slot", () => {
    routeParams = { environmentId: "remote-1", agentId: "agent-1" };
    const markup = renderToStaticMarkup(<MobileTopBar />);
    const chip = markup.indexOf('data-host-vitals-chip="remote-1"');
    expect(chip).toBeGreaterThan(markup.indexOf("Solla"));
    // Before the slot, so an agent's avatar portaled there lands to its right.
    expect(chip).toBeLessThan(markup.indexOf("data-mobile-top-bar-trailing"));
  });

  it("never hides the slot, because the agent fold drag measures it", () => {
    // display:none reads as a 0x0 rect at the top-left, so the avatar was
    // steered away from the top right and a drag could never fold the card.
    for (const params of [{}, { environmentId: "remote-1", agentId: "agent-1" }]) {
      routeParams = params;
      const markup = renderToStaticMarkup(<MobileTopBar />);
      const slotTag = /<div[^>]*data-mobile-top-bar-trailing[^>]*>/.exec(markup)?.[0] ?? "";
      expect(slotTag).not.toBe("");
      expect(slotTag).not.toMatch(/(^|[\s"])(empty:)?hidden([\s"]|$)/);
      expect(slotTag).not.toMatch(/display:\s*none/);
    }
  });

  it("shows no chip where no thread is on screen", () => {
    expect(renderToStaticMarkup(<MobileTopBar />)).not.toContain("data-host-vitals-chip");
  });

  it("omits the chip on Vibe routes so Vibe headers never duplicate it", () => {
    pathname = "/vibe/remote-1/proj-1";
    routeParams = { environmentId: "remote-1", projectId: "proj-1" };
    expect(renderToStaticMarkup(<MobileTopBar />)).not.toContain("data-host-vitals-chip");

    pathname = "/vibe";
    routeParams = {};
    expect(renderToStaticMarkup(<MobileTopBar />)).not.toContain("data-host-vitals-chip");
  });

  it("offers the way into navigation everywhere else", () => {
    const markup = renderToStaticMarkup(<MobileTopBar />);
    expect(markup).toContain('aria-label="Open navigation"');
    expect(markup).not.toContain('aria-label="Close settings"');
  });

  it("shows a back button and one-tap close in a portrait settings section, and Back on settings home", () => {
    portraitSettingsLayout = true;
    pathname = "/settings/general";
    const onSection = renderToStaticMarkup(<MobileTopBar />);
    expect(onSection).toContain('<a href="/settings" aria-label="Back to Settings"');
    expect(onSection).toContain("General");
    expect(onSection).toContain('aria-label="Close settings"');
    expect(onSection).toContain("-mr-2.5");
    expect(onSection).toContain("empty:-ml-2");
    expect(onSection).not.toContain('aria-label="Open navigation"');

    // Nested detail routes step back to their parent section instead of Settings home,
    // yield the sole <h1> to the detail view, and omit the host vitals chip to avoid truncation.
    pathname = "/settings/projects/env-1/proj-1";
    routeParams = { environmentId: "env-1", projectId: "proj-1" };
    const onProjectDetail = renderToStaticMarkup(<MobileTopBar />);
    expect(onProjectDetail).toContain('aria-label="Back to Projects"');
    expect(onProjectDetail).toContain("Project details");
    expect(onProjectDetail).not.toContain("<h1");
    expect(onProjectDetail).not.toContain("data-host-vitals-chip");
    expect(onProjectDetail).toContain('aria-label="Close settings"');

    // Unknown settings routes show "Not found" without repeating "Settings" or duplicating <h1>.
    pathname = "/settings/does-not-exist";
    routeParams = {};
    const onUnknown = renderToStaticMarkup(<MobileTopBar />);
    expect(onUnknown).toContain('aria-label="Back to Settings"');
    expect(onUnknown).toContain("Not found");
    expect(onUnknown).not.toContain("<h1");

    pathname = "/settings";
    const onMenu = renderToStaticMarkup(<MobileTopBar />);
    expect(onMenu).toContain('aria-label="Close settings"');
    expect(onMenu).toContain("lucide-arrow-left");
    expect(onMenu).toContain("Settings");
    expect(onMenu).not.toContain("lucide-menu");
  });

  it("keeps the drawer and adds a direct close button on landscape/narrow settings", () => {
    // Landscape and wider still list sections in the drawer, and a direct close
    // button lets users exit settings without opening the drawer first.
    pathname = "/settings/general";
    portraitSettingsLayout = false;
    const markup = renderToStaticMarkup(<MobileTopBar />);
    expect(markup).toContain('aria-label="Open navigation"');
    expect(markup).toContain('data-closed-icon="custom"');
    expect(markup).toContain("General");
    expect(markup).toContain('aria-label="Close settings"');
  });
});
