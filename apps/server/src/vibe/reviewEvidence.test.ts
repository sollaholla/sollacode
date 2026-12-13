import { VibeReviewId, type VibeReviewEvidence } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { reviewBlockers, reviewRevision, reviewCriteria } from "./reviewEvidence.ts";

const item = {
  title: "Improve 2D and 3D art",
  description:
    "## Acceptance\n- Inspect the fountain\n- Verify the button states\n## Assets\n- Fountain\n- Button",
};
const round = {
  reviewId: VibeReviewId.make("round"),
  reviewedCommit: "abc",
  workspaceFingerprint: "snapshot",
  targetGrade: "A+" as const,
  grades: [{ discipline: "Art", grade: "A+" as const, findings: "" }],
};
const passed = {
  source: "reviewer",
  status: "passed",
  grade: "A+",
  findings: "Contours clean and materials consistent",
} as const;
const checks = reviewCriteria(item).map(({ id }) => ({
  criterion: id,
  ...passed,
  steps: "Run the demo and open the plaza",
  result: "No clipping at either scale",
  artifact: "demo.log",
}));
function capture(name: string) {
  return {
    source: "reviewer" as const,
    grade: "A+" as const,
    capture: name + ".png",
    before: name + "-base.png",
  };
}
const fountain = {
  ...passed,
  asset: "Fountain",
  kind: "3D" as const,
  views: [
    { ...capture("overview"), scale: "scene" as const },
    { ...capture("front"), scale: "detail" as const, angle: "front", lighting: "sun" },
    { ...capture("back"), scale: "detail" as const, angle: "rear", lighting: "shade" },
  ],
};
const states = ["normal", "pressed"];
const backgrounds = ["light", "dark"];
const button = {
  ...passed,
  asset: "Button",
  kind: "2D" as const,
  states,
  backgrounds,
  views: states.flatMap((state) =>
    backgrounds.flatMap((background) =>
      (["native", "intended"] as const).map((scale) => ({
        ...capture(state + background + scale),
        state,
        background,
        scale,
      })),
    ),
  ),
};
const graphics = {
  run: "Open plaza in demo",
  improvement: true,
  inventory: ["Fountain", "Button"],
  pieces: [fountain, button],
};
const complete = { revision: reviewRevision(item, round), checks, graphics };
const blockers = (evidence: VibeReviewEvidence) => reviewBlockers(item, { ...round, evidence });
const pieces = (entries: typeof graphics.pieces) =>
  blockers({ ...complete, graphics: { ...graphics, pieces: entries } }).join(" ");

describe("review evidence", () => {
  it("requires each listed criterion exactly once on this revision", () => {
    expect(checks.map((c) => c.criterion)).toEqual(["C1", "C2"]);
    expect(blockers({ ...complete, revision: "old" }).join(" ")).toContain("stale");
    expect(blockers({ ...complete, checks: [checks[0]!, checks[0]!] }).join(" ")).toContain("C2");
    expect(
      reviewBlockers(item, { ...round, workspaceFingerprint: "changed", evidence: complete }),
    ).not.toEqual([]);
  });
  it.each(["skipped", "failed", "unavailable"] as const)("blocks %s checks", (status) => {
    expect(
      blockers({ ...complete, checks: checks.map((c) => ({ ...c, status })) }).join(" "),
    ).toContain("C1");
  });
  it("rejects builder-only checks, omitted inventory and borrowed captures", () => {
    expect(
      blockers({ ...complete, checks: checks.map((c) => ({ ...c, source: "builder" })) }),
    ).not.toEqual([]);
    expect(blockers({ revision: complete.revision, checks })).not.toEqual([]);
    expect(
      blockers({
        ...complete,
        graphics: {
          ...graphics,
          pieces: [
            button,
            { ...fountain, views: fountain.views.map((v) => ({ ...v, source: "builder" })) },
          ],
        },
      }).join(" "),
    ).toContain("reviewer");
  });
  it("rejects distant-only, single-light, missing and below-target assets", () => {
    expect(pieces([{ ...fountain, views: fountain.views.slice(0, 1) }, button])).toContain(
      "close detail",
    );
    expect(
      pieces([
        { ...fountain, views: fountain.views.map((v) => ({ ...v, lighting: "sun" })) },
        button,
      ]),
    ).toContain("lighting");
    expect(pieces([button])).toContain("fountain");
    expect(
      blockers({
        ...complete,
        graphics: { ...graphics, pieces: [button, { ...fountain, grade: "A" }] },
      }).join(" "),
    ).toContain("Fountain");
  });
  it("requires all state, background and scale combinations and matched baselines", () => {
    expect(pieces([fountain, { ...button, views: button.views.slice(1) }])).toContain(
      "native for normal on light",
    );
    expect(
      pieces([
        fountain,
        { ...button, views: button.views.map((v) => ({ ...v, before: v.capture })) },
      ]),
    ).toContain("matched");
  });
  it("accepts independent full coverage at the requested bar", () =>
    expect(blockers(complete)).toEqual([]));
});
