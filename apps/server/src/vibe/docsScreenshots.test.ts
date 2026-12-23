import { describe, expect, it } from "vite-plus/test";
import {
  filterUnrequestedVibeDocsScreenshots,
  formatUnrequestedVibeDocsScreenshotsDetail,
  isDocsScreenshotPath,
} from "./docsScreenshots.ts";

describe("isDocsScreenshotPath", () => {
  it("matches raster screenshots under root and nested docs directories", () => {
    expect(isDocsScreenshotPath("docs/check.png")).toBe(true);
    expect(isDocsScreenshotPath("docs/road-check/new-far.png")).toBe(true);
    expect(isDocsScreenshotPath("Engine/docs/road-capture/old-low.png")).toBe(true);
    expect(isDocsScreenshotPath("packages/web/doc/before.jpg")).toBe(true);
    expect(isDocsScreenshotPath("Documentation/verify/travel.WEBP")).toBe(true);
    expect(isDocsScreenshotPath("apps/example/docs/demo.gif")).toBe(true);
    expect(isDocsScreenshotPath("Engine\\docs\\capture\\moving.png")).toBe(true);
  });

  it("ignores non-docs assets, vector diagrams, text docs, and .solla-cache scratch", () => {
    expect(isDocsScreenshotPath("apps/marketing/public/screenshot.webp")).toBe(false);
    expect(isDocsScreenshotPath("apps/desktop/resources/icon.png")).toBe(false);
    expect(isDocsScreenshotPath("Assets/Textures/road.png")).toBe(false);
    expect(isDocsScreenshotPath("tools/motion/captures/agents.png")).toBe(false);
    expect(isDocsScreenshotPath("src/docs.png")).toBe(false);
    expect(isDocsScreenshotPath("docs/user/vibe.md")).toBe(false);
    expect(isDocsScreenshotPath("docs/architecture/diagram.svg")).toBe(false);
    expect(isDocsScreenshotPath(".solla-cache/verify/docs/new-far.png")).toBe(false);
    expect(isDocsScreenshotPath("docs/capture/")).toBe(false);
    expect(isDocsScreenshotPath("docs/.png")).toBe(false);
  });
});

describe("filterUnrequestedVibeDocsScreenshots", () => {
  it("blocks unrequested verification screenshots even when the brief asks to verify with screenshots", () => {
    const added = [
      "Engine/docs/road-capture/new-far.png",
      "Engine/docs/road-capture/new-low.png",
      "Engine/docs/road-capture/old-low.png",
      "Engine/docs/road-capture/moving.png",
    ];
    expect(
      filterUnrequestedVibeDocsScreenshots(added, {
        title: "Fix road patch seams",
        description:
          "Fix the road patch blend seam. Verify visually with before/after screenshots and attach proof.",
        itemType: "bug",
      }),
    ).toEqual([
      "Engine/docs/road-capture/moving.png",
      "Engine/docs/road-capture/new-far.png",
      "Engine/docs/road-capture/new-low.png",
      "Engine/docs/road-capture/old-low.png",
    ]);
  });

  it("blocks ad-hoc screenshots even when the brief updates a markdown doc and asks for screenshot verification", () => {
    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/user/verify-after.png"], {
        title: "Update docs/user/vibe.md with retry flag",
        description:
          "Update docs/user/vibe.md with the new retry flag and verify with a screenshot.",
        itemType: "feature",
      }),
    ).toEqual(["docs/user/verify-after.png"]);
  });

  it("does not treat negated instructions or negative examples as permission to commit docs screenshots", () => {
    expect(
      filterUnrequestedVibeDocsScreenshots(["Engine/docs/road-capture/new-far.png"], {
        title: "Prevent stale verification screenshots in repo docs",
        description:
          "Older items left screenshots (for example, Engine/docs/road-capture/new-far.png). Never commit verification PNGs into docs/ folders; use .solla-cache/ instead of committing screenshots to docs/.",
        itemType: "bug",
      }),
    ).toEqual(["Engine/docs/road-capture/new-far.png"]);

    // Parenthetical and inline `e.g. ` (with period-space) listing multiple filenames must stay blocked.
    const multiExamplePaths = [
      "Engine/docs/road-capture/new-far.png",
      "Engine/docs/road-capture/old-low.png",
      "Engine/docs/road-capture/moving.png",
    ];
    expect(
      filterUnrequestedVibeDocsScreenshots(multiExamplePaths, {
        title: "Clean up verification captures",
        description:
          "Older items left screenshots in Engine/docs/road-capture/ (e.g. Engine/docs/road-capture/new-far.png, Engine/docs/road-capture/old-low.png, and moving.png that showed pre-fix patches). Put captures in .solla-cache/ instead.",
        itemType: "bug",
      }),
    ).toEqual([
      "Engine/docs/road-capture/moving.png",
      "Engine/docs/road-capture/new-far.png",
      "Engine/docs/road-capture/old-low.png",
    ]);

    expect(
      filterUnrequestedVibeDocsScreenshots(multiExamplePaths, {
        title: "Keep verification PNGs out of docs",
        description:
          "Do not commit verification PNGs, e.g. Engine/docs/road-capture/new-far.png, Engine/docs/road-capture/old-low.png, or Engine/docs/road-capture/moving.png.",
        itemType: "bug",
      }),
    ).toEqual([
      "Engine/docs/road-capture/moving.png",
      "Engine/docs/road-capture/new-far.png",
      "Engine/docs/road-capture/old-low.png",
    ]);
  });

  it("still blocks unrequested docs PNGs on UI/game briefs mentioning dashboard or user-facing visuals without repo docs", () => {
    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/verify/before.png"], {
        title: "Improve user-facing visuals on the analytics dashboard",
        description:
          "Add charts to the dashboard, update dashboard visuals, and refresh user-facing visuals for mobile and desktop.",
        itemType: "feature",
      }),
    ).toEqual(["docs/verify/before.png"]);

    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/verify/screenshot.png"], {
        title: "Fix button spacing",
        description: "Add the spacing fix shown in screenshot.png.",
        itemType: "bug",
      }),
    ).toEqual(["docs/verify/screenshot.png"]);
  });

  it("still blocks unrequested docs PNGs when updating markdown docs about screenshot/image features", () => {
    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/user/verify-capture.png"], {
        title: "Document screenshot uploads in docs/user/vibe.md",
        description:
          "Update docs/user/vibe.md with the new screenshot upload feature and image gallery documentation.",
        itemType: "docs",
      }),
    ).toEqual(["docs/user/verify-capture.png"]);

    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/user/verify-capture.png"], {
        title: "Update docs/user/vibe.md",
        description:
          "Update docs/user/vibe.md with instructions for adding screenshots and document adding image attachments in docs/user/vibe.md.",
        itemType: "docs",
      }),
    ).toEqual(["docs/user/verify-capture.png"]);

    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/user/verify-capture.png"], {
        title: "Document image cropper and screenshot diffing",
        description:
          "Update docs/user/vibe.md with the new image cropper, screenshot diffing, and screenshot mode.",
        itemType: "docs",
      }),
    ).toEqual(["docs/user/verify-capture.png"]);
  });

  it("allows docs screenshots explicitly named or requested as deliverables in the brief", () => {
    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/media/readme/vibe-board.png"], {
        title: "Refresh README board screenshot",
        description: "Add updated product screenshot at docs/media/readme/vibe-board.png.",
        itemType: "docs",
      }),
    ).toEqual([]);

    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/dashboards/overview.png"], {
        title: "Publish dashboard snapshot",
        description: "Create a visual dashboard report with PNG charts in docs/dashboards/.",
        itemType: "feature",
      }),
    ).toEqual([]);

    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/user/settings-mobile.png"], {
        title: "Document mobile settings",
        description: "Update docs/user/settings.md with new UI screenshots.",
        itemType: "docs",
      }),
    ).toEqual([]);

    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/operations/store-1.png"], {
        title: "Store screenshots",
        description: "Commit the store screenshots into docs/operations/.",
        itemType: "chore",
      }),
    ).toEqual([]);
  });

  it("allows docs screenshots when replacing stale docs and explicitly adding a new deliverable", () => {
    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/media/new-hero.png"], {
        title: "Replace hero image",
        description: "Remove stale docs/media/old-hero.png and add docs/media/new-hero.png.",
        itemType: "docs",
      }),
    ).toEqual([]);

    // Inline example clauses must stop at the sentence-ending period so a following deliverable sentence still counts.
    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/dashboards/new.png"], {
        title: "Update docs",
        description:
          "Avoid ad-hoc screenshots, e.g. Engine/docs/old.png. Add docs/dashboards/new.png.",
        itemType: "docs",
      }),
    ).toEqual([]);

    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/media/new.png"], {
        title: "Update docs",
        description: "Remove stale captures such as docs/old.png. Add docs/media/new.png.",
        itemType: "docs",
      }),
    ).toEqual([]);
  });

  it("honors explicit positive owner steering while ignoring prohibitive steering", () => {
    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/report/chart.png"], {
        title: "Benchmark memory usage",
        description: "Measure peak memory usage.",
        ownerSteering: "Keep the screenshots in docs/ for the release report.",
      }),
    ).toEqual([]);

    expect(
      filterUnrequestedVibeDocsScreenshots(["docs/report/chart.png"], {
        title: "Benchmark memory usage",
        description: "Measure peak memory usage.",
        ownerSteering: "Do not commit screenshots to docs/.",
      }),
    ).toEqual(["docs/report/chart.png"]);
  });

  it("formats a bounded actionable error detail naming paths and scratch alternatives", () => {
    const detail = formatUnrequestedVibeDocsScreenshotsDetail([
      "Engine/docs/road-capture/a.png",
      "Engine/docs/road-capture/b.png",
      "Engine/docs/road-capture/c.png",
      "Engine/docs/road-capture/d.png",
    ]);
    expect(detail).toContain("Engine/docs/road-capture/a.png");
    expect(detail).toContain("and 1 more");
    expect(detail).toContain(".solla-cache/<task>/");
    expect(detail).toContain("$SOLLA_SCRATCH_DIR");
    expect(detail).toContain("display_image");
    expect(detail).toContain("git rm");
  });
});
