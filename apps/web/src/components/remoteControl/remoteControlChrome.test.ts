// @effect-diagnostics nodeBuiltinImport:off - Regression coverage inspects dialog chrome contracts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import { DIALOG_BACKDROP_CLASS, DIALOG_POPUP_CLASS } from "../ui/dialog-styles";

const VIEWER_SOURCE = NodeFS.readFileSync(
  NodePath.join(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "RemoteControlViewerDialog.tsx",
  ),
  "utf8",
);

describe("remote control dialog window chrome", () => {
  it("blocks underlying Electron drag-regions from bleeding through modal dialogs", () => {
    expect(DIALOG_BACKDROP_CLASS).toContain("[-webkit-app-region:no-drag]");
    expect(DIALOG_POPUP_CLASS).toContain("[-webkit-app-region:no-drag]");
  });

  it("clears native macOS traffic lights and Windows titlebar controls on the remote control banner", () => {
    expect(VIEWER_SOURCE).toContain("useMacosDesktopTrafficLightsInset");
    expect(VIEWER_SOURCE).toContain("paddingLeft: MACOS_TRAFFIC_LIGHTS_LEFT_INSET");
    expect(VIEWER_SOURCE).toContain(
      "wco:pr-[max(1.5rem,calc(100vw-env(titlebar-area-width,100vw)-env(titlebar-area-x,0px)+1rem))]",
    );
  });

  it("keeps Stop and close in a single inline label without flex-gap splitting or drag bleed", () => {
    const headerStart = VIEWER_SOURCE.indexOf("<DialogHeader");
    const headerEnd = VIEWER_SOURCE.indexOf("</DialogHeader>", headerStart);
    expect(headerStart).toBeGreaterThanOrEqual(0);
    expect(headerEnd).toBeGreaterThan(headerStart);

    const header = VIEWER_SOURCE.slice(headerStart, headerEnd);
    expect(header).toContain("[-webkit-app-region:no-drag]");
    expect(header).toMatch(
      /<span>\s*Stop<span className="max-sm:hidden"> and close<\/span>\s*<\/span>/,
    );
  });
});
