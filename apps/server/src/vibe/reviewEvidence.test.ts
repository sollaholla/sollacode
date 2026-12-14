import { VibeReviewId, VibeReviewSubmission, type VibeReviewEvidence } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { VibeSubmitReviewInput } from "../mcp/toolkits/vibe/types.ts";
import { describe, expect, it } from "vite-plus/test";
import {
  evidencePrompt,
  releaseBlockers,
  reviewBlockers,
  reviewIssues,
  reviewRevision,
  reviewCriteria,
  verificationOnlyGaps,
} from "./reviewEvidence.ts";

const item = {
  title: "Improve 2D and 3D art",
  description:
    "## Acceptance\n- [inspection] Inspect the fountain\n- [inspection] Inspect the button states\n## Assets\n- Fountain\n- Button",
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
    title: "Inspection only: Delivery",
    description:
      "# Acceptance\n## Mobile\n- Inspect Resume source\n## Server\n- Inspect Stop source\n# Notes\nContext\n# Acceptance criteria\n- Inspect Retry source",
  };
  expect(reviewCriteria(brief).map((c) => c.text)).toEqual([
    "Mobile / Inspect Resume source",
    "Server / Inspect Stop source",
    "Inspect Retry source",
  ]);
  const review = {
    ...round,
    status: "passed" as const,
    evidence: { revision: reviewRevision(brief, round), checks: checks.slice(0, 1) },
  };
  for (const validate of [reviewBlockers, releaseBlockers]) {
    expect(validate(brief, review).join(" ")).toContain("Inspect Stop source");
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
          kind: "execution" as const,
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

  it("treats a proven receipt as the only runner proof of execution, in either order", () => {
    const two = {
      title: "Fix the parser",
      description: "## Acceptance\n- [inspection] Compare the diff\n- Unit tests pass",
    };
    const reviewerCheck = {
      criterion: "C1",
      source: "reviewer" as const,
      kind: "inspection" as const,
      status: "passed" as const,
      steps: "Read the diff",
      result: "Matches the brief",
      artifact: "review notes",
    };
    const runnerCheck = {
      criterion: "C2",
      source: "runner" as const,
      status: "passed" as const,
      steps: "vibe_verification run unit-tests",
      result: "Ran 12 tests, OK",
      artifact: `receipt:${receiptId}`,
    };
    const run = (kind: "inspection" | "execution" | undefined, gate = proven) =>
      [false, true].map((reverse) => {
        const ordered = [reviewerCheck, { ...runnerCheck, ...(kind ? { kind } : {}) }];
        return reviewBlockers(
          two,
          {
            ...round,
            evidence: {
              revision: reviewRevision(two, round),
              checks: reverse ? ordered.toReversed() : ordered,
            },
          },
          gate,
        );
      });
    for (const issues of run("execution")) expect(issues).toEqual([]);
    for (const kind of ["inspection", undefined] as const)
      for (const issues of run(kind))
        expect(issues).toEqual(["C2 requires kind execution for a runner receipt"]);
    for (const issues of run("execution", { provenReceipts: new Set(), blockers: [] }))
      expect(issues).toEqual(["C2 cites no runner receipt that passed at this commit (passed)"]);
    // A reviewer cannot borrow a proven receipt by describing it.
    const claimed = reviewBlockers(
      two,
      {
        ...round,
        evidence: {
          revision: reviewRevision(two, round),
          checks: [
            reviewerCheck,
            {
              ...runnerCheck,
              source: "reviewer",
              kind: "execution",
              steps: `Ran unit tests, see receipt:${receiptId}`,
            },
          ],
        },
      },
      proven,
    );
    expect(claimed.join()).toContain("C2 requires Solla-attested execution");
  });

  it("accepts a proven runner receipt on an inspection-only criterion", () => {
    const brief = { title: "Docs only: Typos", description: "## Acceptance\n- Update the README" };
    expect(
      reviewBlockers(
        brief,
        {
          ...submission({}),
          evidence: { ...submission({}).evidence, revision: reviewRevision(brief, round) },
        },
        proven,
      ),
    ).toEqual([]);
  });

  it("names the check kind values when a submitted kind is invalid", () => {
    const decode = Schema.decodeUnknownSync(VibeSubmitReviewInput);
    const input = {
      grades: round.grades,
      summary: "Checked",
      evidence: { ...complete, checks: [{ ...checks[0]!, kind: "runtime" }] },
    };
    expect(() => decode(input)).toThrow("evidence.checks[0].kind: expected inspection|execution.");
  });
});

describe("runtime evidence", () => {
  for (const validate of [reviewBlockers, releaseBlockers]) {
    it.each([
      ["[inspection] Update the README to explain latency", true],
      ["[inspection] Compare exported signatures with main", true],
      ["Update the README to explain input and output", true],
      ["Update the README to explain input and verify a draft survives a power cycle", false],
      ["[inspection] Compare exported signatures with main and run tests", false],
      ["Verify a saved draft survives a power cycle", false],
      ["Move a card into Done", false],
      ["Inspect whether a saved draft survives a power cycle", false],
      ["Compare exported signatures with main", true],
      ["[inspection] Measure latency", false],
      ["Update the README to measure latency", false],
      ["Update the README to verify a draft survives a power cycle", false],
      ["Update the README; verify a draft survives a power cycle", false],
      ["Update the README and verify a saved draft survives a power cycle", false],
      ["Verify a saved draft survives a power cycle and update the README", false],
      ["[execution] Update the README to explain latency", false],
      ["[inspection] Update the README to explain latency, then measure it", false],
      ["[inspection] Fix typos in the README", true],
      ["Fix typos in the README", true],
      ["[inspection] Update the changelog for 1.4", true],
      ["Update the README and verify a draft survives a power cycle", false],
      ["[inspection] Update the docs for restart", false],
      ["[inspection] Fix typos in the README and run tests", false],
    ] as const)(`${validate.name} checks glossary scope for %s`, (line, allowed) => {
      const brief = { title: "Docs only: Glossary", description: "## Acceptance\n- " + line };
      const evidence = {
        revision: reviewRevision(brief, round),
        checks: [{ ...checks[0]!, kind: "inspection" as const }],
      };
      const issues = validate(brief, { ...round, status: "passed", evidence });
      if (allowed) expect(issues).toEqual([]);
      else expect(issues.join()).toContain("C1 requires Solla-attested execution");
    });
    it.each(["inspection", "execution", undefined] as const)(
      `${validate.name} rejects %s for behavior in either order`,
      (kind) => {
        for (const reverse of [false, true]) {
          const lines = ["[inspection] Compare the diff", "A saved draft survives a power cycle"];
          if (reverse) lines.reverse();
          const brief = { title: "Drafts", description: "## Acceptance\n" + lines.join("\n") };
          const runtime = reverse ? "C1" : "C2";
          const reported = checks.map((c) => ({
            ...c,
            ...(c.criterion === runtime && kind ? { kind } : {}),
            steps: "Compared blob IDs and read the supplied log",
            result: "Metadata consistent with successful execution",
            artifact: "ci/results.log",
            attested: true,
          }));
          for (const order of [reported, reported.toReversed()]) {
            const issues = validate(brief, {
              ...round,
              status: "passed",
              evidence: { revision: reviewRevision(brief, round), checks: order },
            });
            expect(issues).toHaveLength(1);
            expect(issues[0]).toContain(runtime + " requires Solla-attested execution");
            expect(issues[0]).toContain(kind === "execution" ? "unverified" : "inspection alone");
          }
        }
      },
    );
    it.each([
      "Update the README",
      "The README explains latency",
      "Update the README to explain latency",
      "[inspection] Compare exported signatures",
      "[inspection] Compare exported signatures with main",
      "Update the README to explain input and output",
      "Pure refactor: extract a helper",
      "[inspection] Fix typos in the README",
      "[inspection] Update the changelog for 1.4",
      "Fix typos in the README.",
      ["Docs only: Typos", "## Acceptance\n- Fix typos in the README"] as const,
    ])(`${validate.name} accepts inspection for %s`, (entry) => {
      const brief =
        typeof entry === "string"
          ? { title: "Maintenance", description: entry }
          : { title: entry[0], description: entry[1] };
      const review = {
        ...round,
        status: "passed" as const,
        evidence: {
          revision: reviewRevision(brief, round),
          checks: [{ ...checks[0]!, kind: "inspection" as const }],
        },
      };
      expect(validate(brief, review)).toEqual([]);
      expect(
        validate(brief, {
          ...review,
          evidence: { ...review.evidence, checks: [{ ...checks[0]!, kind: "execution" }] },
        }).join(" "),
      ).toContain("unverified");
    });
  }
  it("keeps unscoped edits with a non-document target at execution", () => {
    for (const line of ["Update the changelog for 1.4", "Fix typos in the startup flow"])
      expect(reviewCriteria({ title: "Setup", description: line })[0]?.required).toBe("execution");
  });
  it("shows requirements from the brief in the prompt and binds them to the revision", () => {
    const brief = {
      title: "Change",
      description:
        "## Acceptance\n### Source\n- [inspection] Compare signatures\n- [execution] Verify output",
    };
    const prompt = evidencePrompt(brief, round);
    expect(prompt).toContain("C1 [requires inspection]");
    expect(prompt).toContain("C2 [requires execution]");
    const edited = {
      ...brief,
      description: brief.description.replace("[execution]", "[inspection]"),
    };
    expect(reviewRevision(edited, round)).not.toBe(reviewRevision(brief, round));
  });
  it("keeps execution requirements in nested sections and ambiguous title-only briefs", () => {
    expect(
      reviewCriteria({
        title: "Docs only",
        description:
          "## Acceptance\n### [execution] Smoke check\n- Verify output\n- [inspection] Launch the app",
      }).map((c) => c.required),
    ).toEqual(["execution", "execution"]);
    expect(
      reviewCriteria({ title: "Saved changes survive a power cycle", description: "" })[0]
        ?.required,
    ).toBe("execution");
  });
});

describe("verification-only classification", () => {
  const brief = {
    title: "Typed settings",
    description: "## Acceptance\n- [execution] Targeted typecheck and lint pass",
  };
  const review = (
    check: Partial<VibeReviewEvidence["checks"][number]>,
    findings = "[blocker] C1 unavailable: no runner receipt for this commit",
  ) => ({
    ...round,
    targetGrade: "A" as const,
    grades: [{ discipline: "Programming", grade: "A-" as const, findings }],
    evidence: {
      revision: reviewRevision(brief, { ...round, targetGrade: "A" }),
      checks: [
        {
          criterion: "C1",
          source: "reviewer" as const,
          kind: "execution" as const,
          status: "unavailable" as const,
          steps: "Listed runner commands",
          result: "No runner on this host",
          artifact: "vibe_verification listing",
          ...check,
        },
      ],
    },
  });
  const none = { runner: false, ci: false };
  const classify = (submission: ReturnType<typeof review>, paths = none) =>
    verificationOnlyGaps(reviewIssues(brief, submission), submission, paths);

  it("keeps every gate text unchanged", () => {
    const submission = review({});
    expect(reviewIssues(brief, submission).map((issue) => issue.text)).toEqual(
      reviewBlockers(brief, submission),
    );
  });

  it("names unattestable runtime criteria when no runner or CI path exists", () => {
    expect(classify(review({}))).toMatchObject({ runtimeCriteria: ["C1"], unattestable: true });
    // An inspection the reviewer reported passing still cannot prove runtime behaviour.
    expect(classify(review({ kind: "inspection", status: "passed" }), none)).toMatchObject({
      unattestable: true,
    });
  });

  it("is attestable when a runner or attested CI path is available", () => {
    expect(classify(review({}), { runner: true, ci: false })?.unattestable).toBe(false);
    expect(classify(review({}), { runner: false, ci: true })?.unattestable).toBe(false);
  });

  it("treats failed checks and code findings as code, never as verification", () => {
    expect(classify(review({ status: "failed" }))).toBeNull();
    expect(classify(review({}, "[blocker] The save handler drops the last field."))).toBeNull();
    expect(classify(review({}, "The save button has no label."))).toBeNull();
    expect(classify(review({}, ""))).toBeNull();
  });

  it("reads multi-line verification findings with retest steps as missing proof", () => {
    const findings = [
      "[Blocker] C1 (typecheck and lint) could not be verified on this host.",
      "Retest:",
      "1. Open a Windows host with the verification runner.",
      "2. Run the typecheck command and cite its receipt.",
      "[Nit] Rename the helper for clarity.",
    ].join("\n");
    expect(classify(review({}, findings))).toMatchObject({ unattestable: true });
    expect(
      classify(review({}, "[Major] No passing runner receipt for C1 at this commit.")),
    ).not.toBeNull();
  });

  it("keeps defects that name the runner, CI or receipts as code findings", () => {
    for (const findings of [
      "[Blocker] The runner receipt parser accepts a truncated CI receipt, so evidence from another commit passes.",
      "[Major] Execution of the attested CI step crashes when the receipt is missing.",
      "[Blocker] C1 could not be verified on this host.\n[Major] The save handler drops the last field.",
      "C1 unavailable: no runner receipt (untagged).",
    ])
      expect(classify(review({}, findings))).toBeNull();
  });

  it("treats stale evidence as something another round can fix", () => {
    const stale = review({});
    expect(classify({ ...stale, evidence: { ...stale.evidence, revision: "stale" } })).toBeNull();
  });
});
