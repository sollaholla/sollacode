import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { resolveHostedBrowserWebviewWrapperStyle } from "../../browser/hostedBrowserWebviewStyle";
import {
  SETTINGS_ROUTE_SURFACE_Z_INDEX,
  SettingsRouteLayout,
  SettingsRoutePending,
} from "./SettingsRouteLayout";

let currentPathname = "/settings/appearance";

vi.mock("@tanstack/react-router", () => ({
  Outlet: () => <div data-testid="settings-outlet" />,
  useLocation: () => ({ pathname: currentPathname }),
  useRouter: () => ({
    history: { location: { state: { __TSR_index: 0 } }, go: () => {} },
    navigate: () => Promise.resolve(),
  }),
}));

vi.mock("../../env", () => ({ isElectron: false }));

vi.mock("./SettingsPanels", () => ({
  useSettingsRestore: () => ({
    changedSettingLabels: [],
    restoreDefaults: () => Promise.resolve(),
  }),
}));

describe("SettingsRouteLayout", () => {
  it("renders the settings shell while its panel is still loading", () => {
    currentPathname = "/settings/appearance";
    const markup = renderToStaticMarkup(<SettingsRoutePending />);
    expect(markup).toContain("Settings");
    expect(markup).toContain("Loading settings");
    expect(markup).not.toContain('data-testid="settings-outlet"');
  });

  it("layers the rendered settings surface above a still-presented preview webview", () => {
    currentPathname = "/settings/appearance";
    const previewStyle = resolveHostedBrowserWebviewWrapperStyle({
      active: true,
      rect: { x: 320, y: 0, width: 960, height: 800 },
      hiddenSize: { width: 1280, height: 800 },
    });
    const markup = renderToStaticMarkup(<SettingsRouteLayout />);

    expect(SETTINGS_ROUTE_SURFACE_Z_INDEX).toBeGreaterThan(previewStyle.zIndex);
    expect(markup).toContain('data-slot="sidebar-inset"');
    expect(markup).toContain(`style="z-index:${SETTINGS_ROUTE_SURFACE_Z_INDEX}"`);
    expect(markup).toContain("<h1");
  });

  it("demotes the section header out of h1 on nested project detail subpages", () => {
    currentPathname = "/settings/projects/env-1/proj-1";
    const markup = renderToStaticMarkup(<SettingsRouteLayout />);

    expect(markup).toContain("Projects");
    expect(markup).not.toContain("<h1");
  });
});
