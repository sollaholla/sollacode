import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";

import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  StageBackdropArt,
  StageBackdropButtonArt,
  stageBackdropBellClassName,
  stageBackdropBrandTextClassName,
  stageBackdropTriggerClassName,
} from "./SidebarStageBackdrop";

describe("SidebarStageBackdrop", () => {
  it("resolves stage artwork only when enabled", () => {
    expect(resolveSidebarStageBackdropVariant("Dev")).toBe("dev");
    expect(resolveSidebarStageBackdropVariant("Nightly")).toBe("nightly");
    expect(resolveSidebarStageBackdropVariant("Dev", false)).toBeNull();
    expect(resolveSidebarStageBackdropVariant("Alpha")).toBeNull();
  });

  it("resolves supported environment pill labels", () => {
    expect(resolveEnvironmentIdentificationPillLabel("Dev")).toBe("Dev");
    expect(resolveEnvironmentIdentificationPillLabel("nightly")).toBe("Nightly");
    expect(resolveEnvironmentIdentificationPillLabel("Latest")).toBeNull();
    expect(resolveEnvironmentIdentificationPillLabel("Alpha")).toBeNull();
  });

  it.each(["nightly", "dev"] as const)(
    "uses unique SVG definition ids when %s artwork is rendered more than once",
    (variant) => {
      const markup = renderToStaticMarkup(
        <>
          <StageBackdropArt variant={variant} />
          <StageBackdropButtonArt variant={variant} />
        </>,
      );
      const ids = Array.from(markup.matchAll(/\sid="([^"]+)"/g), (match) => match[1]);

      expect(ids.length).toBeGreaterThan(0);
      expect(new Set(ids).size).toBe(ids.length);
    },
  );

  it("uses dark-ink controls on Light Mode dev backdrops and white-ink controls on Nightly or Dark Mode", () => {
    expect(stageBackdropTriggerClassName("dev")).toContain("stroke-sidebar-foreground");
    expect(stageBackdropTriggerClassName("dev")).toContain("dark:[&_svg]:stroke-white/90!");
    expect(stageBackdropBellClassName("dev")).toContain("text-sidebar-foreground/90");
    expect(stageBackdropBellClassName("dev")).toContain("dark:text-white/90");
    expect(stageBackdropBrandTextClassName("dev")).toBe("text-sidebar-foreground dark:text-white");

    expect(stageBackdropTriggerClassName("nightly")).toContain("[&_svg]:stroke-white/90!");
    expect(stageBackdropBellClassName("nightly")).toContain("text-white/90");
    expect(stageBackdropBrandTextClassName("nightly")).toBe("text-white");

    expect(stageBackdropTriggerClassName(null)).toBeUndefined();
    expect(stageBackdropBellClassName(null)).toBeUndefined();
    expect(stageBackdropBrandTextClassName(null)).toBe("text-sidebar-foreground");
  });
});
