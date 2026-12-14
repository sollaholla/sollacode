import { VibeReviewId, VibeReviewSubmission, type VibeReviewEvidence } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { VibeSubmitReviewInput } from "../mcp/toolkits/vibe/types.ts";
import { describe, expect, it } from "vite-plus/test";
import {
  evidencePrompt,
  releaseBlockers,
  reviewBlockers,
  reviewRevision,
  reviewCriteria,
} from "./reviewEvidence.ts";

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
  it("names the check fields and separates accepted values from passing evidence", () => {
    const prompt = evidencePrompt(item, round);
    const check = VibeReviewSubmission.fields.checks.value.fields;
    expect(prompt).toContain(`evidence.revision = ${reviewRevision(item, round)}`);
    for (const field of Object.keys(check)) expect(prompt).toContain(field);
    expect(prompt).toContain(check.source.literals.join("|"));
    expect(prompt).toContain(check.status.literals.join("|"));
    expect(prompt).toContain("Use status unavailable");
    expect(prompt).toContain("reviewer|builder|runner|attested-ci");
    expect(prompt).toContain(
      "Only passed reviewer checks, runner checks citing a receipt Solla proved for this commit, or verified, eligible attested-ci passes count",
    );
    expect(prompt).toContain("Builder reports never count");
    expect(prompt).toContain("vibe_ci_receipts to list receipts, then inspect each by criterion");
    expect(prompt).toContain("suite steps, counts as result and digest as artifact");
    expect(prompt).toContain("Graphics require reviewer captures");
  });

  it("keeps attested CI out of the allowed sources for graphics views", () => {
    const decode = Schema.decodeUnknownSync(VibeSubmitReviewInput);
    const view = { ...fountain.views[0], source: "attested-ci" };
    const input = {
      grades: round.grades,
      summary: "Checked the fountain",
      evidence: {
        ...complete,
        graphics: { ...graphics, pieces: [{ ...fountain, views: [view] }] },
      },
    };
    expect(() => decode(input)).toThrow(
      "evidence.graphics.pieces[0].views[0].source: expected reviewer|builder.",
    );
  });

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

it("requires nested and repeated acceptance sections at submission and release", () => {
  const brief = {
    title: "Delivery",
    description:
      "# Acceptance\n## Mobile\n- Verify Resume\n## Server\n- Verify Stop\n# Notes\nContext\n# Acceptance criteria\n- Verify Retry",
  };
  expect(reviewCriteria(brief).map((c) => c.text)).toEqual([
    "Mobile / Verify Resume",
    "Server / Verify Stop",
    "Verify Retry",
  ]);
  const review = {
    ...round,
    status: "passed" as const,
    evidence: { revision: reviewRevision(brief, round), checks: checks.slice(0, 1) },
  };
  for (const validate of [reviewBlockers, releaseBlockers]) {
    expect(validate(brief, review).join(" ")).toContain("Verify Stop");
    expect(
      validate(brief, {
        ...review,
        evidence: {
          ...review.evidence,
          checks: reviewCriteria(brief).map(({ id }) => ({ ...checks[0]!, criterion: id })),
        },
      }),
    ).toEqual([]);
    for (const description of [
      "# Acceptance\n## Mobile",
      "# Acceptance\n- Resume\n## Server\n# Notes",
      "# Acceptance\n- [ ]",
      "#Acceptance: missing content",
      "# Acceptance\n" + "- Check\n".repeat(257),
      "## Acceptance\n- Resume\n## Acceptance",
    ]) {
      expect(validate({ ...brief, description }, review).join(" ")).toContain("Clarify");
    }
  }
});

it("blocks legacy passing reviews without a snapshot from automatic release", () => {
  const folder = { ...round, workspaceFingerprint: null, reviewedCommit: null };
  expect(
    releaseBlockers(item, {
      ...folder,
      status: "passed",
      evidence: { ...complete, revision: reviewRevision(item, folder) },
    }).join(" "),
  ).toContain("No verifiable revision");
});

describe("runner evidence", () => {
  const brief = { title: "Fix the parser", description: "## Acceptance\n- Unit tests pass" };
  const receiptId = "0123456789abcdef0123456789abcdef";
  const submission = (check: Partial<VibeReviewEvidence["checks"][number]>) => ({
    ...round,
    grades: [{ discipline: "Testing", grade: "A+" as const, findings: "" }],
    evidence: {
      revision: reviewRevision(brief, round),
      checks: [
        {
          criterion: "C1",
          source: "runner" as const,
          status: "passed" as const,
          steps: "vibe_verification run unit-tests",
          result: "Ran 12 tests, OK",
          artifact: `receipt:${receiptId}`,
          ...check,
        },
      ],
    },
  });
  const proven = { provenReceipts: new Set([receiptId]), blockers: [] };

  it("accepts a check that cites a receipt Solla proved for this commit", () => {
    expect(reviewBlockers(brief, submission({}), proven)).toEqual([]);
    expect(reviewBlockers(brief, submission({ artifact: receiptId }), proven)).toEqual([]);
  });

  it("refuses runner checks without a proven receipt, whatever the text says", () => {
    // A valid citation, but this commit has no proven receipt.
    expect(
      reviewBlockers(brief, submission({}), { provenReceipts: new Set(), blockers: [] }),
    ).not.toEqual([]);
    for (const check of [
      { artifact: "receipt:ffffffffffffffffffffffffffffffff" },
      { artifact: "Ran all tests on my machine, all green" },
      { status: "skipped" as const },
    ])
      expect(reviewBlockers(brief, submission(check), proven)).not.toEqual([]);
    // With no runner at all, nothing a reviewer writes can pass as a runner check.
    expect(reviewBlockers(brief, submission({}))).not.toEqual([]);
  });

  it("rechecks runner evidence against the current gate at release", () => {
    const passed = { ...submission({}), status: "passed" as const };
    expect(releaseBlockers(brief, passed, proven)).toEqual([]);
    // Without the gate a receipt citation proves nothing, so release must be given it.
    expect(releaseBlockers(brief, passed)).not.toEqual([]);
    const required = { provenReceipts: new Set([receiptId]), blockers: ["Required check x"] };
    expect(releaseBlockers(brief, passed, required)).toContain("Required check x");
  });

  it("blocks approval while a required runner command has no passed receipt", () => {
    const reviewerChecked = {
      ...round,
      grades: [{ discipline: "Testing", grade: "A+" as const, findings: "" }],
      evidence: {
        revision: reviewRevision(brief, round),
        checks: [
          {
            criterion: "C1",
            source: "reviewer" as const,
            status: "passed" as const,
            steps: "Read the diff and compared blob ids",
            result: "Consistent",
            artifact: "review notes",
          },
        ],
      },
    };
    const blocked = reviewBlockers(brief, reviewerChecked, {
      provenReceipts: new Set(),
      blockers: ["Required runner check unit-tests has no passed receipt for abc"],
    });
    expect(blocked).toContain("Required runner check unit-tests has no passed receipt for abc");
  });
});
