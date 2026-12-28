import { VibeReviewId, VibeReviewSubmission, type VibeReviewEvidence } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { VibeSubmitReviewInput } from "../mcp/toolkits/vibe/types.ts";
import { describe, expect, it, vi } from "vite-plus/test";
import * as attestedCi from "./attestedCi.ts";
import {
  attachCi,
  attestedCiAvailableFor,
  carriedOwnerAttestations,
  citedRunnerChecks,
  classifyVerificationOnlyFailure,
  criterionNames,
  outstandingOwnerCriteria,
  ownerAttestationMessage,
  ownerCriteriaStatus,
  ownerCriterionCitations,
  ownerCriterionDigest,
  VERIFICATION_ONLY_TAG,
  evidencePrompt,
  releaseBlockers,
  reviewBlockers,
  reviewRevision,
  reviewCriteria,
  reviewProofBoundToCommit,
  reviewProofStrictlyBoundToCommit,
} from "./reviewEvidence.ts";
import type { ProvenReceipt, RunnerGate } from "./verification/VibeVerification.ts";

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
    expect(prompt).toContain("Run tests, linters, builds, scripts, or remote/SSH checks directly");
    expect(prompt).toContain("Builder reports never count");
    expect(prompt).toContain("vibe_ci_receipts to list receipts, then inspect each by criterion");
    expect(prompt).toContain("suite steps, counts as result and digest as artifact");
    expect(prompt).toContain("Visual and graphics verification");
  });

  it("asks for each check once per revision without dropping independent verification", () => {
    const prompt = evidencePrompt(item, round);
    expect(prompt).toContain("Run each check once per revision, in one place");
    expect(prompt).toContain("Repeat one only after a failure, a changed input or an unreliable");
    expect(prompt).toContain("The same check on the base branch is a different check");
    expect(prompt).toContain("set waitSeconds so the finished result comes back in the same call");
    // Fewer repeats, same proof: every criterion is still checked by the reviewer itself.
    expect(prompt).toContain("Independently verify every acceptance check on this revision");
    expect(prompt).toContain("Builder reports never count");
    expect(prompt).toContain("required runner commands block approval until one passed");
    expect(evidencePrompt(item, { ...round, fastMode: true })).not.toContain("Run each check once");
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
  it("rejects builder-only checks and borrowed captures while never forcing graphics on non-visual briefs", () => {
    expect(
      blockers({ ...complete, checks: checks.map((c) => ({ ...c, source: "builder" })) }),
    ).not.toEqual([]);
    // Omitting evidence.graphics never hard-blocks even when the brief mentions words like 2D/3D/mesh/texture.
    expect(blockers({ revision: complete.revision, checks })).toEqual([]);
    for (const nonVisual of [
      {
        title: "Prevent 8 GB Jetson swap exhaustion freeze with swap-aware watchdog",
        description:
          "## Acceptance\n- Recycle working-mesh buffers cleanly under memory pressure\n- Improve low-memory watchdog accuracy on Linux",
      },
      {
        title: "Make simulator 3D lockstep deterministic across host speed",
        description:
          "## Acceptance\n- 2D and 3D physics stepping stay deterministic with better timing telemetry",
      },
    ]) {
      const nonVisualChecks = reviewCriteria(nonVisual).map(({ id }) => ({
        criterion: id,
        source: "reviewer" as const,
        kind: "execution" as const,
        status: "passed" as const,
        steps: "Ran targeted unit suite in disposable review worktree",
        result: "77/77 tests passed",
        artifact: "commit:abc",
      }));
      expect(
        reviewBlockers(nonVisual, {
          ...round,
          grades: [{ discipline: "Engineering", grade: "A+", findings: "" }],
          evidence: { revision: reviewRevision(nonVisual, round), checks: nonVisualChecks },
        }),
      ).toEqual([]);
    }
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
  it("validates structural integrity of submitted graphics pieces and matched improvement baselines", () => {
    expect(pieces([button])).toContain("fountain");
    expect(
      blockers({
        ...complete,
        graphics: { ...graphics, pieces: [button, { ...fountain, grade: "A" }] },
      }).join(" "),
    ).toContain("Fountain");
    expect(
      pieces([
        fountain,
        { ...button, views: button.views.map((v) => ({ ...v, before: v.capture })) },
      ]),
    ).toContain("matched");
    // When improvement is false, before baselines are not forced even if the brief contains "Improve".
    expect(
      blockers({
        ...complete,
        graphics: {
          ...graphics,
          improvement: false,
          pieces: [
            {
              ...fountain,
              views: [{ source: "reviewer", grade: "A+", scale: "scene", capture: "overview.png" }],
            },
            {
              ...button,
              views: [
                { source: "reviewer", grade: "A+", scale: "native", capture: "button-native.png" },
              ],
            },
          ],
        },
      }),
    ).toEqual([]);
  });
  it("accepts independent full coverage at the requested bar", () =>
    expect(blockers(complete)).toEqual([]));
});

it("parses nested and repeated acceptance sections and never deadlocks on long or informal briefs", () => {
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
  }
  // Long briefs, inline acceptance headings, and empty subheadings still produce valid criteria.
  for (const description of [
    "# Acceptance\n## Mobile",
    "# Acceptance\n- Resume\n## Server\n# Notes",
    "# Acceptance\n- [ ]",
    "# Acceptance: inline criterion",
    "# Acceptance\n" + "- Check\n".repeat(300),
    "Paragraph line\n".repeat(40),
  ]) {
    const parsed = reviewCriteria({ ...brief, description });
    expect(parsed.length).toBeGreaterThanOrEqual(1);
    expect(parsed.length).toBeLessThanOrEqual(256);
  }
  expect(reviewCriteria({ ...brief, description: "Paragraph line\n".repeat(40) })).toHaveLength(1);
  // Long briefs without an acceptance section preserve explicit [owner] lines alongside the title.
  const longWithOwner = {
    title: "Hardware calibration pass",
    description: `${"Background detail line\n".repeat(35)}- [owner] Verify calibration on physical device`,
  };
  const ownerParsed = reviewCriteria(longWithOwner);
  expect(ownerParsed.map((c) => c.required)).toEqual(["standard", "owner"]);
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
  const gateWith = (
    criteria: ReadonlyArray<string>,
    proof: Partial<ProvenReceipt> = {},
    blockers: ReadonlyArray<string> = [],
  ): RunnerGate => ({
    provenReceipts: new Map([
      [receiptId, { commandId: "unit-tests", adHoc: false, criteria, ...proof }],
    ]),
    blockers,
  });
  const nothingProven: RunnerGate = { provenReceipts: new Map(), blockers: [] };
  const proven = gateWith(["C1", "C2"]);

  it("accepts a check that cites a receipt Solla proved for this commit", () => {
    expect(reviewBlockers(brief, submission({}), proven)).toEqual([]);
    expect(reviewBlockers(brief, submission({ artifact: receiptId }), proven)).toEqual([]);
  });

  it("refuses runner checks without a proven receipt, whatever the text says", () => {
    // A valid citation, but this commit has no proven receipt.
    expect(reviewBlockers(brief, submission({}), nothingProven)).not.toEqual([]);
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
    const required = gateWith(["C1"], {}, ["Required check x"]);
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
      provenReceipts: new Map(),
      blockers: ["Required runner check unit-tests has no passed receipt for abc"],
    });
    expect(blocked).toContain("Required runner check unit-tests has no passed receipt for abc");
  });

  it("treats a proven receipt as the only runner proof of execution, in either order", () => {
    const two = {
      title: "Fix the parser",
      description: "## Acceptance\n- [inspection] Compare the diff\n- [execution] Unit tests pass",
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
    for (const issues of run("execution", nothingProven))
      expect(issues).toEqual(["C2 cites no runner receipt that passed at this commit (passed)"]);
    // A builder report cannot satisfy execution proof, even when citing a proven receipt.
    const builderClaimed = reviewBlockers(
      two,
      {
        ...round,
        evidence: {
          revision: reviewRevision(two, round),
          checks: [
            reviewerCheck,
            {
              ...runnerCheck,
              source: "builder",
              kind: "execution",
              steps: `Ran unit tests, see receipt:${receiptId}`,
            },
          ],
        },
      },
      proven,
    );
    expect(builderClaimed.join()).toContain("C2 requires independent execution proof");
  });

  describe("criterion binding", () => {
    const two = {
      title: "Keep drafts",
      description:
        "## Acceptance\n- [execution] Unit tests pass\n- [execution] A saved draft survives a power cycle",
    };
    const cite = (criterion: string, gate: RunnerGate, status?: "passed") => {
      const review = {
        ...round,
        grades: [{ discipline: "Testing", grade: "A+" as const, findings: "" }],
        evidence: {
          revision: reviewRevision(two, round),
          checks: ["C1", "C2"].map((id) => ({
            criterion: id,
            source: "runner" as const,
            kind: "execution" as const,
            status: "passed" as const,
            steps: "vibe_verification run unit-tests",
            result: "Ran 12 tests, OK",
            artifact: `receipt:${receiptId}`,
          })),
        },
      };
      const only = review.evidence.checks.filter((c) => c.criterion === criterion);
      const single = { ...review, evidence: { ...review.evidence, checks: only } };
      const issues = (blockers: string[]) => blockers.filter((b) => b.startsWith(criterion));
      return {
        submission: issues(reviewBlockers(two, single, gate)),
        release: issues(releaseBlockers(two, { ...single, status: status ?? "passed" }, gate)),
      };
    };
    const mismatch =
      `C2 cites receipt ${receiptId} from runner command unit-tests, ` +
      "which is bound to C1, not C2";

    it("accepts a receipt for a command bound to the cited criterion", () => {
      expect(cite("C1", gateWith(["C1"]))).toEqual({ submission: [], release: [] });
      expect(cite("C2", gateWith(["C1", "C2"]))).toEqual({ submission: [], release: [] });
    });

    it("rejects the same receipt against another criterion, naming the mismatch at submission and release", () => {
      expect(cite("C2", gateWith(["C1"]))).toEqual({
        submission: [mismatch],
        release: [mismatch],
      });
    });

    it("rejects a receipt whose owner command is bound to no criterion", () => {
      const reason =
        `C1 cites receipt ${receiptId} from runner command unit-tests, ` +
        "which proves no criterion until the owner binds it in vibe-verification.json";
      expect(cite("C1", gateWith([]))).toEqual({ submission: [reason], release: [reason] });
    });

    it("binds ad-hoc receipts to the criteria their run was started for", () => {
      const adHoc = { commandId: "adhoc-0123456789abcdef", adHoc: true };
      expect(cite("C1", gateWith(["C1"], adHoc))).toEqual({ submission: [], release: [] });
      expect(cite("C2", gateWith(["C1"], adHoc)).submission).toEqual([
        `C2 cites receipt ${receiptId} from ad-hoc runner check adhoc-0123456789abcdef, which is bound to C1, not C2`,
      ]);
      // Receipts from before binding carry no criteria and prove none.
      expect(cite("C1", gateWith([], adHoc)).submission).toEqual([
        `C1 cites receipt ${receiptId} from ad-hoc runner check adhoc-0123456789abcdef, which was run without criteria; rerun it with criteria including C1`,
      ]);
    });

    it("keeps the proven-receipt, status and kind checks ahead of the binding", () => {
      const unproven = cite("C2", nothingProven).submission;
      expect(unproven).toEqual(["C2 cites no runner receipt that passed at this commit (passed)"]);
      const review = {
        ...round,
        grades: [{ discipline: "Testing", grade: "A+" as const, findings: "" }],
        evidence: {
          revision: reviewRevision(two, round),
          checks: [
            {
              criterion: "C1",
              source: "runner" as const,
              kind: "inspection" as const,
              status: "passed" as const,
              steps: "s",
              result: "r",
              artifact: `receipt:${receiptId}`,
            },
            {
              criterion: "C2",
              source: "runner" as const,
              kind: "execution" as const,
              status: "failed" as const,
              steps: "s",
              result: "r",
              artifact: `receipt:${receiptId}`,
            },
          ],
        },
      };
      expect(reviewBlockers(two, review, gateWith(["C1", "C2"]))).toEqual([
        "C1 requires kind execution for a runner receipt",
        "C2 cites no runner receipt that passed at this commit (failed)",
      ]);
    });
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
    it.each(["inspection", undefined] as const)(
      `${validate.name} rejects %s for explicit [execution] criteria in either order`,
      (kind) => {
        for (const reverse of [false, true]) {
          const lines = [
            "[inspection] Compare the diff",
            "[execution] A saved draft survives a power cycle",
          ];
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
            expect(issues[0]).toContain(runtime + " requires independent execution proof");
            expect(issues[0]).toContain("inspection alone");
          }
        }
      },
    );
    it(`${validate.name} accepts independent reviewer execution proof for runtime behavior`, () => {
      const brief = {
        title: "Drafts",
        description:
          "## Acceptance\n- [inspection] Compare the diff\n- [execution] A saved draft survives a power cycle",
      };
      const reported = [
        { ...checks[0]!, kind: "inspection" as const },
        {
          ...checks[1]!,
          source: "reviewer" as const,
          kind: "execution" as const,
          status: "passed" as const,
          steps: "Ran `vp test run apps/web/src/drafts.test.ts` in disposable review worktree",
          result: "5/5 tests passed",
          artifact: "commit:abc",
        },
      ];
      expect(
        validate(brief, {
          ...round,
          status: "passed",
          evidence: { revision: reviewRevision(brief, round), checks: reported },
        }),
      ).toEqual([]);
    });
    it(`${validate.name} does not use brittle prose heuristics to reject inspection on untagged criteria`, () => {
      for (const line of [
        "Update the README and verify no hardcoded paths remain, including in config.ts",
        "Check what the helper returns before refactoring",
        "[inspection] Compare exported signatures with main",
        "Fix typos in the startup flow",
      ]) {
        const brief = { title: "Maintenance", description: "## Acceptance\n- " + line };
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
          }),
        ).toEqual([]);
      }
    });
    it(`${validate.name} blocks real line-start [Blocker]/[Major] findings without false-triggering on resolved-finding prose`, () => {
      const brief = { title: "Widget", description: "## Acceptance\n- Widget works" };
      const base = {
        ...round,
        status: "passed" as const,
        evidence: {
          revision: reviewRevision(brief, round),
          checks: [{ ...checks[0]!, kind: "execution" as const }],
        },
      };
      expect(
        validate(brief, {
          ...base,
          grades: [
            {
              discipline: "Engineering",
              grade: "A+",
              findings: "Fixed the Round 1 [Blocker] and [Major] issues; all 77 tests pass.",
            },
          ],
        }),
      ).toEqual([]);
      expect(
        validate(brief, {
          ...base,
          grades: [
            {
              discipline: "Engineering",
              grade: "A+",
              findings: "- [Blocker] Null pointer dereference in handler.",
            },
          ],
        }),
      ).toContain("Engineering has unresolved findings");
    });
  }
  it("shows explicit [execution] markers in the prompt and binds brief edits to the revision", () => {
    const brief = {
      title: "Change",
      description:
        "## Acceptance\n### Source\n- [inspection] Compare signatures\n- [execution] Verify output",
    };
    const prompt = evidencePrompt(brief, round);
    expect(prompt).toContain("C1 Source / [inspection] Compare signatures");
    expect(prompt).toContain("C2 [requires execution]");
    const edited = {
      ...brief,
      description: brief.description.replace("[execution]", "[inspection]"),
    };
    expect(reviewRevision(edited, round)).not.toBe(reviewRevision(brief, round));
  });
  it("honors explicit [execution] in nested section headings without guessing on untagged title-only briefs", () => {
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
    ).toBe("standard");
  });

  it("ignores fenced code blocks so embedded metadata never becomes acceptance criteria", () => {
    const criteria = reviewCriteria({
      title: "Resolve failed deploy for v1.2.3",
      description: [
        "The release build failed.",
        "Deployment metadata for the latest failure",
        "```json",
        "{",
        '  "releaseId": "rel-1",',
        '  "status": "failed"',
        "}",
        "```",
        "~~~bash",
        "echo ignored",
        "~~~",
      ].join("\n"),
    });
    const texts = criteria.map((entry) => entry.text).join("\n");
    expect(texts).not.toContain("releaseId");
    expect(texts).not.toContain("echo ignored");
    expect(texts).not.toContain("```");
  });

  it("classifies verification-only failures on unattestable hosts or unchanged commits while preserving real defects", () => {
    const brief = {
      title: "Fix widget",
      description: "## Acceptance\n- [execution] Widget test passes",
    };
    const baseReview = {
      ...round,
      round: 1,
      status: "failed" as const,
      reviewedCommit: "1".repeat(40),
      grades: [
        {
          discipline: "Testing",
          grade: "B" as const,
          findings:
            "[Blocker - verification only] C1 requires Solla-attested execution; no runner available on this host.",
        },
      ],
      evidence: {
        revision: reviewRevision(brief, { ...round, reviewedCommit: "1".repeat(40) }),
        checks: [
          {
            criterion: "C1",
            source: "reviewer" as const,
            kind: "execution" as const,
            status: "unavailable" as const,
            steps: "vibe_verification",
            result: "Runner unavailable",
            artifact: "n/a",
          },
        ],
      },
    };
    const hostStop = classifyVerificationOnlyFailure({
      item: brief,
      review: baseReview,
      previousFailed: null,
      attestationAvailable: false,
    });
    expect(hostStop?.kind).toBe("unattestable-host");

    const unchangedStop = classifyVerificationOnlyFailure({
      item: brief,
      review: baseReview,
      previousFailed: baseReview,
      attestationAvailable: true,
    });
    expect(unchangedStop?.kind).toBe("unchanged-commit");

    // Real code defect must still loop back to Builder.
    expect(
      classifyVerificationOnlyFailure({
        item: brief,
        review: {
          ...baseReview,
          grades: [
            {
              discipline: "Programming",
              grade: "B" as const,
              findings: "[Major] Missing null check in widget handler.",
            },
          ],
        },
        previousFailed: baseReview,
        attestationAvailable: false,
      }),
    ).toBeNull();

    // A genuinely failing test check must still loop back to Builder.
    expect(
      classifyVerificationOnlyFailure({
        item: brief,
        review: {
          ...baseReview,
          evidence: {
            ...baseReview.evidence,
            checks: [{ ...baseReview.evidence.checks[0]!, status: "failed" as const }],
          },
        },
        previousFailed: baseReview,
        attestationAvailable: false,
      }),
    ).toBeNull();

    // A passed reviewer execution check must NEVER be misclassified as unavailable.
    expect(
      classifyVerificationOnlyFailure({
        item: brief,
        review: {
          ...baseReview,
          evidence: {
            ...baseReview.evidence,
            checks: [
              {
                ...baseReview.evidence.checks[0]!,
                source: "reviewer" as const,
                kind: "execution" as const,
                status: "passed" as const,
              },
            ],
          },
        },
        previousFailed: baseReview,
        attestationAvailable: false,
      }),
    ).toBeNull();
  });
});

describe("verification-only findings as reviewers write them", () => {
  const brief = {
    title: "Typed settings",
    description:
      "## Acceptance\n- [execution] Targeted typecheck and lint pass\n- [inspection] Inspect the settings source",
  };
  const commit = "2".repeat(40);
  const graded = (findings: string) => ({
    ...round,
    targetGrade: "A" as const,
    reviewedCommit: commit,
    grades: [
      { discipline: "Programming", grade: "A" as const, findings: "" },
      { discipline: "Testing", grade: "A-" as const, findings },
    ],
    evidence: {
      revision: reviewRevision(brief, { ...round, targetGrade: "A", reviewedCommit: commit }),
      checks: [
        {
          criterion: "C1",
          source: "reviewer" as const,
          kind: "execution" as const,
          status: "unavailable" as const,
          steps: "Listed runner commands",
          result: "The sandbox refused the snapshot",
          artifact: "vibe_verification listing",
        },
        {
          criterion: "C2",
          source: "reviewer" as const,
          kind: "inspection" as const,
          status: "passed" as const,
          steps: "Read the settings source",
          result: "Matches the brief",
          artifact: "review.diff",
        },
      ],
    },
  });
  const classify = (findings: string, attestationAvailable: boolean, previous: boolean) =>
    classifyVerificationOnlyFailure({
      item: brief,
      review: graded(findings),
      previousFailed: previous ? graded(findings) : null,
      attestationAvailable,
    })?.kind ?? null;

  const stops: ReadonlyArray<[string, string]> = [
    [
      "the tag with multi-line retest steps",
      `${VERIFICATION_ONLY_TAG} C1: the sandbox refused the snapshot, so typecheck has no receipt.\nRetest:\n1. Fix the snapshot on this host.\n2. Run the typecheck command and cite its receipt.`,
    ],
    ["the Major form", "[Major - verification only] C1: no attested run was possible."],
    ["a bulleted tag", `- ${VERIFICATION_ONLY_TAG} C1: no attested run was possible.`],
    [
      "a continuation line that mentions an earlier [Major]",
      `${VERIFICATION_ONLY_TAG} C1: still no attested run.\nThe case my previous [Major] asked for now has a test.`,
    ],
    [
      "a tag next to nits",
      `${VERIFICATION_ONLY_TAG} C1: still no attested run.\n[Nit] Rename the helper.`,
    ],
  ];
  for (const [name, findings] of stops)
    it(`stops for ${name}`, () => {
      expect(classify(findings, false, false)).toBe("unattestable-host");
      // A host with a runner path still stops when the commit did not change (case 2).
      expect(classify(findings, true, true)).toBe("unchanged-commit");
      expect(classify(findings, true, false)).toBeNull();
    });

  const keeps: ReadonlyArray<[string, string]> = [
    [
      "a defect that says the host has no runner path",
      "[Major] The availability check reports no runner path on hosts where ad-hoc runs work.",
    ],
    [
      "a defect that accepts unverified receipts",
      "[Blocker] The gate accepts unverified runner receipts.",
    ],
    ["an untested retry path", "[Major] The retry path is not tested and drops the last round."],
    [
      "a wrong unavailable result",
      "[Blocker] attestedCiAvailable returns true when the attester is unavailable.",
    ],
    ["a crash on missing evidence", "[Major] Missing evidence handling crashes the scheduler."],
    [
      "a verification gap written as a plain [Blocker]",
      "[Blocker] C1 still has no Solla-attested execution because every sandbox run was refused.",
    ],
    [
      "another plain verification gap",
      "[Blocker] C1 is still not independently verifiable on this host.",
    ],
    ["a tag without a criterion", `${VERIFICATION_ONLY_TAG} The typecheck could not run here.`],
    [
      "a tag citing a criterion that is not an unavailable execution check",
      `${VERIFICATION_ONLY_TAG} C2: could not run the inspection.`,
    ],
    [
      "a tag next to a plain [Major]",
      `${VERIFICATION_ONLY_TAG} C1: no attested run.\n[Major] The save handler drops the last field.`,
    ],
    ["a below-target grade with only prose", "C1 unavailable here."],
    ["an empty below-target grade", ""],
    ["a tag that is not at the start of a line", `See ${VERIFICATION_ONLY_TAG} C1 above.`],
  ];
  for (const [name, findings] of keeps)
    it(`keeps the loop for ${name}`, () => {
      expect(classify(findings, false, true)).toBeNull();
    });

  it("names all three owner options", () => {
    const stop = classifyVerificationOnlyFailure({
      item: brief,
      review: graded(`${VERIFICATION_ONLY_TAG} C1: no attested run.`),
      previousFailed: null,
      attestationAvailable: false,
    });
    for (const option of [
      "Accept the work manually",
      "supply owner-side evidence",
      "host with a verification runner or attested CI",
    ])
      expect(stop?.message).toContain(option);
  });

  it("teaches reviewers the tag the classifier reads", () => {
    expect(evidencePrompt(brief, graded(""))).toContain(`${VERIFICATION_ONLY_TAG} C<n>`);
  });

  it("treats a configured CI server without a receipt yet as an available path", () => {
    const review = graded("");
    const read = vi.spyOn(attestedCi, "readCi");
    try {
      read.mockReturnValue({ error: "missing or unreadable CI receipt bundle (check UTF-8)" });
      expect(attestedCiAvailableFor(brief, review)).toBe(true);
      read.mockReturnValue({ error: "unsupported: attested CI requires a Linux server" });
      expect(attestedCiAvailableFor(brief, review)).toBe(false);
    } finally {
      read.mockRestore();
    }
  });
});

const decodeSubmitReview = Schema.decodeUnknownSync(VibeSubmitReviewInput);

describe("owner-attested criteria", () => {
  const brief = {
    title: "Ship the level streaming fix",
    description: [
      "## Acceptance",
      "- [execution] Unit tests pass",
      "- [inspection] Read the loader source",
      "- [owner] The level renders correctly in the engine on a GPU machine",
    ].join("\n"),
  };
  const receiptId = "0123456789abcdef0123456789abcdef";
  const gateWith = (criteria: ReadonlyArray<string>): RunnerGate => ({
    provenReceipts: new Map([[receiptId, { commandId: "unit-tests", adHoc: false, criteria }]]),
    blockers: [],
  });
  const proven = gateWith(["C1"]);
  const testing = [{ discipline: "Testing", grade: "A+" as const, findings: "" }];
  const runnerCheck = {
    criterion: "C1",
    source: "runner" as const,
    kind: "execution" as const,
    status: "passed" as const,
    steps: "vibe_verification run unit-tests",
    result: "Ran 12 tests, OK",
    artifact: `receipt:${receiptId}`,
  };
  const inspectionCheck = {
    criterion: "C2",
    source: "reviewer" as const,
    kind: "inspection" as const,
    status: "passed" as const,
    steps: "Read src/loader.ts",
    result: "Streams chunks in order",
    artifact: "src/loader.ts:12",
  };
  const review = (extra: Partial<VibeReviewEvidence> = {}, commit = round.reviewedCommit) => {
    const reviewed = { ...round, reviewedCommit: commit, grades: testing };
    return {
      ...reviewed,
      evidence: {
        revision: reviewRevision(brief, reviewed),
        checks: [runnerCheck, inspectionCheck],
        ...extra,
      },
    };
  };
  const attestation = (commit: string, text = reviewCriteria(brief)[2]!.text) => ({
    criterion: "C3",
    textSha256: ownerCriterionDigest(text),
    commit,
    attestedBy: "Owner (Studio Mac, session 1234abcd)",
    attestedAt: "2026-12-14T10:00:00.000Z",
    note: "Ran the level on my GPU machine; it renders with no missing chunks.",
  });

  it("classifies only the explicit [owner] and [owner-attested] markers as owner", () => {
    const kinds = (lines: string[]) =>
      reviewCriteria({ title: "Brief", description: ["## Acceptance", ...lines].join("\n") }).map(
        (criterion) => criterion.required,
      );
    expect(
      kinds([
        "- [owner] The level renders in the engine",
        "- [Owner-Attested] Frame pacing feels right on hardware",
        "- [OWNER] [execution] Visual check of the boss fight",
        "- [execution] [owner] Visual check with combined leading markers",
        "- [inspection] [owner-attested] Visual check overrides leading inspection tag",
        "- [owner]: Colon-delimited marker on the criterion line",
      ]),
    ).toEqual(["owner", "owner", "owner", "owner", "owner", "owner"]);
    // Wording alone or quoting `[owner]` in prose never makes a criterion the owner's.
    expect(
      kinds([
        "- The owner verifies the level renders in the engine",
        "- Owner-attested: the level renders",
        "- owner attestation of the boss fight",
        "- [inspection] Read the owner guide",
        "- [execution] `reviewCriteria` classifies `[owner]` and `[owner-attested]` lines as `owner`, and never infers `owner` from wording alone.",
        "- [inspection] Inspect the `[owner]` section in the documentation",
        "- [inspection] docs/user/vibe.md explains the `[owner]` marker and the attest flow.",
        "- [execution] Rejects checks cited against [owner] criteria",
        "- Verify `[owner]` handling in unit tests",
      ]),
    ).toEqual([
      "standard",
      "standard",
      "standard",
      "inspection",
      "execution",
      "inspection",
      "inspection",
      "execution",
      "standard",
    ]);
    // The marker belongs on the criterion line; a heading does not pass it down.
    expect(kinds(["### [owner] Visual checks", "- Unit tests pass"])).toEqual(["standard"]);
  });

  it("lists owner criteria as awaiting attestation and tells the reviewer not to grade them", () => {
    const prompt = evidencePrompt(brief, round);
    expect(prompt).toContain(
      "C3 [awaiting owner attestation] [owner] The level renders correctly in the engine on a GPU machine",
    );
    expect(prompt).not.toContain("[requires owner]");
    expect(prompt).toContain("Do not submit an evidence.checks entry for them");
    expect(prompt).toContain("Leave them out of every grade, Testing included");
    expect(evidencePrompt(item, round)).not.toContain("awaiting owner attestation");
  });

  it("grades the other criteria as usual and leaves the owner criterion outstanding", () => {
    expect(reviewBlockers(brief, review(), proven)).toEqual([]);
    expect(outstandingOwnerCriteria(brief, review())).toEqual(["C3"]);
    // Other criteria are still enforced.
    expect(
      reviewBlockers(brief, review({ checks: [inspectionCheck] }), proven).join(" "),
    ).toContain("C1 has no result");
    // An owner criterion never lowers the grade gate by itself, but a low grade still blocks.
    expect(
      reviewBlockers(
        brief,
        { ...review(), grades: [{ discipline: "Testing", grade: "B+", findings: "" }] },
        proven,
      ),
    ).toContain("Discipline grades are missing or below target");
  });

  it("still reviews an item whose criteria are all owner", () => {
    const allOwner = {
      title: "Visual pass",
      description:
        "## Acceptance\n- [owner] Looks right in the engine\n- [owner-attested] Audio in sync",
    };
    const reviewed = {
      ...round,
      grades: testing,
      evidence: { revision: reviewRevision(allOwner, round), checks: [] },
    };
    expect(reviewBlockers(allOwner, reviewed)).toEqual([]);
    expect(outstandingOwnerCriteria(allOwner, reviewed)).toEqual(["C1", "C2"]);
    // Attestation never stands in for review: stale or missing evidence and findings still block.
    expect(reviewBlockers(allOwner, { ...reviewed, evidence: null })).not.toEqual([]);
    expect(
      reviewBlockers(allOwner, {
        ...reviewed,
        grades: [{ discipline: "Code", grade: "A+", findings: "[Major] Leaks the handle" }],
      }),
    ).toContain("Code has unresolved findings");
  });

  it("rejects a reviewer, runner or attested-CI check cited against an owner criterion", () => {
    const cited = [
      { ...inspectionCheck, criterion: "C3" },
      { ...runnerCheck, criterion: "C3" },
      { ...runnerCheck, criterion: "C3", source: "attested-ci" as const, artifact: "sha256:x" },
    ];
    // Even a runner receipt whose criteria explicitly includes C3 cannot satisfy an [owner] criterion.
    const c3BoundGate = gateWith(["C1", "C3"]);
    for (const check of cited) {
      const withCheck = review({ checks: [runnerCheck, inspectionCheck, check] });
      const reason = `C3 is an [owner] criterion. Only the owner can attest it, so a ${check.source} check cannot satisfy it`;
      expect(ownerCriterionCitations(brief, withCheck.evidence)[0]).toContain(reason);
      // At submission (the review gate) ...
      for (const gate of [proven, c3BoundGate]) {
        expect(reviewBlockers(brief, withCheck, gate).join(" ")).toContain(reason);
        // ... and again at release, even with the owner's own attestation on file.
        const attested = review({
          checks: [runnerCheck, inspectionCheck, check],
          ownerAttestations: [attestation(round.reviewedCommit)],
        });
        expect(
          releaseBlockers(brief, { ...attested, status: "passed" as const }, gate).join(" "),
        ).toContain(reason);
      }
    }
  });

  it("binds an attestation to the reviewed commit and the criterion's wording", () => {
    const onX = review({ ownerAttestations: [attestation("abc")] });
    expect(outstandingOwnerCriteria(brief, onX)).toEqual([]);
    expect(ownerCriteriaStatus(brief, onX)[0]?.attestation?.note).toContain("GPU machine");
    // A new Builder commit Y: the same attestation no longer holds.
    const onY = review({ ownerAttestations: [attestation("abc")] }, "def");
    expect(outstandingOwnerCriteria(brief, onY)).toEqual(["C3"]);
    // A reworded criterion needs attesting again.
    expect(
      outstandingOwnerCriteria(
        brief,
        review({ ownerAttestations: [attestation("abc", "[owner] Something else")] }),
      ),
    ).toEqual(["C3"]);
    // A folder item without Git binds to its checkout fingerprint.
    const folder = { ...onX, reviewedCommit: null, evidence: { ...onX.evidence } };
    expect(outstandingOwnerCriteria(brief, folder)).toEqual(["C3"]);
    expect(
      outstandingOwnerCriteria(brief, {
        ...folder,
        evidence: { ...folder.evidence, ownerAttestations: [attestation("snapshot")] },
      }),
    ).toEqual([]);
    // With no known revision nothing can be attested.
    expect(outstandingOwnerCriteria(brief, { ...folder, workspaceFingerprint: null })).toEqual([
      "C3",
    ]);
  });

  it("carries attestations from earlier rounds only on the same commit", () => {
    const earlier = [
      { evidence: { ...review().evidence, ownerAttestations: [attestation("abc")] } },
    ];
    expect(carriedOwnerAttestations(brief, review(), earlier)).toEqual([attestation("abc")]);
    expect(carriedOwnerAttestations(brief, review({}, "def"), earlier)).toEqual([]);
  });

  it("never lets a reviewer submission carry an owner attestation", () => {
    const submitted = { ...review().evidence, ownerAttestations: [attestation("abc")] };
    expect(attachCi(brief, round, submitted)).not.toHaveProperty("ownerAttestations");
    const decoded = decodeSubmitReview({
      grades: testing,
      summary: "Reviewed",
      evidence: submitted,
    });
    expect(decoded.evidence).not.toHaveProperty("ownerAttestations");
  });

  it("names the outstanding criteria in the Needs-you message", () => {
    const message = ownerAttestationMessage(ownerCriteriaStatus(brief, review()));
    expect(message).toContain(
      "Review passed. Only owner-attested criteria remain: C3 ([owner] The level renders",
    );
    expect(message).toContain("Attest each one from this item");
    const many = Array.from({ length: 40 }, (_, i) => ({
      criterion: `C${i + 1}`,
      text: "x".repeat(200),
      attestation: null,
    }));
    const long = ownerAttestationMessage(many);
    expect(long.length).toBeLessThanOrEqual(1500);
    expect(long).toContain("or choose Send back to Builder or Accept as-is.");
  });
});

describe("criteria a brief numbers itself", () => {
  const brief = {
    title: "Ship saved drafts",
    description: [
      "## Acceptance",
      "From this ticket:",
      "- C19: [owner] Drafts look right on the phone",
      "- C2: [execution] Drafts save",
      "From the long scans:",
      "- C1: Scans end",
      "- C3: [owner] Scans look right on the phone",
    ].join("\n"),
  };
  const receiptId = "0123456789abcdef0123456789abcdef";
  const gate: RunnerGate = {
    provenReceipts: new Map([
      [receiptId, { commandId: "unit-tests", adHoc: false, criteria: ["C2"] }],
    ]),
    blockers: [],
  };
  const receiptFor = (criterion: string) => ({
    ...checks[0]!,
    criterion,
    source: "runner" as const,
    kind: "execution" as const,
    artifact: `receipt:${receiptId}`,
  });
  const reviewerCheck = (criterion: string) => ({
    ...checks[0]!,
    criterion,
    kind: "execution" as const,
  });

  it("counts a runner receipt for the criterion the brief gives its ID, and no other", () => {
    const blockersFor = (cited: ReadonlyArray<VibeReviewEvidence["checks"][number]>) =>
      reviewBlockers(
        brief,
        { ...round, evidence: { revision: reviewRevision(brief, round), checks: [...cited] } },
        gate,
      ).join(" ");
    expect(blockersFor([receiptFor("C2"), reviewerCheck("C1")])).toBe("");
    // C1 is the third line of the list and C2 the second, and neither position counts.
    expect(blockersFor([reviewerCheck("C2"), receiptFor("C1")])).toContain("bound to C2, not C1");
    expect(blockersFor([receiptFor("C2")])).toContain(
      "C1 has no result for From the long scans / Scans end",
    );
  });

  it("holds an owner attestation for the criterion the brief gives its ID, and no other", () => {
    const attested = {
      ...round,
      evidence: {
        revision: reviewRevision(brief, round),
        checks: [],
        ownerAttestations: [
          {
            criterion: "C19",
            textSha256: ownerCriterionDigest(
              "From this ticket / [owner] Drafts look right on the phone",
            ),
            commit: round.reviewedCommit,
            attestedBy: "Owner (Studio Mac)",
            attestedAt: "2026-12-26T10:00:00.000Z",
            note: "Opened three drafts on my phone.",
          },
        ],
      },
    };
    expect(outstandingOwnerCriteria(brief, attested)).toEqual(["C3"]);
    // Swapping the two numbers moves the ID to another check, so the owner is asked again.
    const swapped = brief.description
      .replace("C19:", "C0:")
      .replace("C3:", "C19:")
      .replace("C0:", "C3:");
    expect(outstandingOwnerCriteria({ ...brief, description: swapped }, attested)).toEqual([
      "C3",
      "C19",
    ]);
  });

  it("shows the reviewer the brief's own numbers", () => {
    const prompt = evidencePrompt(brief, round);
    expect(prompt).toContain(
      "\nC2 [requires execution] From this ticket / [execution] Drafts save",
    );
    expect(prompt).toContain(
      "\nC19 [awaiting owner attestation] From this ticket / [owner] Drafts",
    );
    expect(prompt).not.toContain("C4");
  });

  it("keeps a review that passed under the earlier numbering", () => {
    const reported = {
      title: "Ship saved drafts",
      description:
        "## Acceptance criteria\nFrom this ticket:\n- C2: Save works\n- C1: Load works\n  even when offline\n\nFrom the long scans:\n1. C3: Scan ends\nThe page must also print.",
      lineNumberedCriteria: true,
    };
    const review = {
      ...round,
      status: "passed" as const,
      evidence: {
        revision: reviewRevision(reported, round),
        checks: ["C1", "C2", "C3", "C4", "C5", "C6", "C7"].map(reviewerCheck),
      },
    };
    expect(releaseBlockers(reported, review)).toEqual([]);
    const { lineNumberedCriteria: _, ...renumbered } = reported;
    expect(releaseBlockers(renumbered, review)).toContain("Unknown or duplicate criterion");
  });
});

describe("criterionNames", () => {
  const selfNumbered = {
    title: "Ship saved drafts",
    description:
      "## Acceptance\nFrom this ticket:\n- C2: Save works\n- C1: Load works\n  even when offline\n\nFrom the long scans:\n1. C3: Scan ends",
  };
  const long = "The export keeps every layer, its name and its order when the file is opened again";
  const names = criterionNames({
    title: "Acme export",
    description: `## Acceptance\n### Desktop\n- The file opens / closes\n- ${long}`,
  });

  it("puts the start of the criterion's own line beside the id", () => {
    expect(names.name("C1")).toBe("C1 (The file opens / closes)");
    expect(names.name("C2")).toBe(
      "C2 (The export keeps every layer, its name and its order when t…)",
    );
    expect(names.name("C9")).toBe("C9");
  });

  it("names only the leading id in a line that holds someone else's words", () => {
    expect(names.lead("C1 · the brief calls this C2")).toBe(
      "C1 (The file opens / closes) · the brief calls this C2",
    );
    expect(names.lead("No id here, not even C1")).toBe("No id here, not even C1");
  });

  it("names every id once in a line Solla wrote", () => {
    const first = "C1 (The file opens / closes)";
    expect(names.all("C1 cites a receipt bound to C2, not C1")).toBe(
      `${first} cites a receipt bound to ${names.name("C2")}, not C1`,
    );
    const quoted = "C1 has no result for The file opens / closes";
    expect(names.all(quoted)).toBe(quoted);
  });

  it("uses the brief's own numbers, without lead-in lines", () => {
    const { name } = criterionNames(selfNumbered);
    expect(name("C1")).toBe("C1 (Load works even when offline)");
    expect(name("C2")).toBe("C2 (Save works)");
    expect(name("C3")).toBe("C3 (Scan ends)");
    expect(name("C4")).toBe("C4");
  });

  it("shows a label the brief wrote when positions are used", () => {
    const { name } = criterionNames({
      title: "Ship saved drafts",
      description: "## Acceptance\n- C2: Save\n- Load",
    });
    expect(name("C1")).toBe("C1 (C2: Save)");
    expect(name("C2")).toBe("C2 (Load)");
  });

  it("keeps the line-by-line names of a ticket from before briefs had their own numbers", () => {
    const { name } = criterionNames({ ...selfNumbered, lineNumberedCriteria: true });
    expect(["C1", "C2", "C3", "C4", "C5", "C6"].map(name)).toEqual([
      "C1 (From this ticket:)",
      "C2 (C2: Save works)",
      "C3 (C1: Load works)",
      "C4 (even when offline)",
      "C5 (From the long scans:)",
      "C6 (C3: Scan ends)",
    ]);
  });
});

describe("change-scoped criteria", () => {
  // A scoped visual fix whose brief carries a conditional suite requirement:
  // the gate accepts an inspection check saying the condition does not apply,
  // and still demands execution when the criterion is explicitly [execution].
  const visualItem = {
    title: "Fix median hedge clipping",
    description:
      "## Acceptance\n- Hedges show no clipped faces on medians\n- When a change touches the crowd simulation, run the crowd suite",
  };
  const inspectionNotApplicable = {
    criterion: "C2",
    source: "reviewer" as const,
    kind: "inspection" as const,
    status: "passed" as const,
    steps: "Inspected the full reviewed diff for crowd simulation changes",
    result: "The change touches only median vegetation; the crowd condition does not apply",
    artifact: "git diff main..HEAD",
  };
  const hedgeExecution = {
    criterion: "C1",
    source: "reviewer" as const,
    kind: "execution" as const,
    status: "passed" as const,
    steps: "Rendered medians before/after at close and far range",
    result: "No clipped hedge faces at any distance",
    artifact: "captures/medians.png",
  };

  it("accepts an inspection pass for a conditional criterion whose trigger is absent from the change", () => {
    const review = {
      ...round,
      evidence: {
        revision: reviewRevision(visualItem, round),
        checks: [hedgeExecution, inspectionNotApplicable],
      },
    };
    expect(reviewBlockers(visualItem, review)).toEqual([]);
    expect(releaseBlockers(visualItem, { ...review, status: "passed" })).toEqual([]);
  });

  it("still requires execution when the conditional criterion is explicitly [execution]", () => {
    const tagged = {
      ...visualItem,
      description:
        "## Acceptance\n- Hedges show no clipped faces on medians\n- [execution] When a change touches the crowd simulation, run the crowd suite",
    };
    const issues = reviewBlockers(tagged, {
      ...round,
      evidence: {
        revision: reviewRevision(tagged, round),
        checks: [hedgeExecution, inspectionNotApplicable],
      },
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("C2 requires independent execution proof");
  });

  it("accepts an owner-waived criterion recorded as waived with the steering citation", () => {
    const read = vi.spyOn(attestedCi, "readCi").mockReturnValue({
      error: "unsupported: attested CI requires a Linux server",
    });
    try {
      const waived = {
        criterion: "C2",
        source: "reviewer" as const,
        kind: "inspection" as const,
        status: "waived" as const,
        steps: "Owner steering waived the crowd suite for this item as unrelated to the change",
        result: "Waived per the owner's explicit steering note; hedge criteria verified in full",
        artifact: "item steering note: skip the crowd suite for this item",
      };
      const review = {
        ...round,
        evidence: {
          revision: reviewRevision(visualItem, round),
          checks: [hedgeExecution, waived],
        },
      };
      expect(reviewBlockers(visualItem, review)).toEqual([]);
      // A waiver never stands while another check failed.
      expect(
        reviewBlockers(visualItem, {
          ...review,
          evidence: {
            ...review.evidence,
            checks: [{ ...hedgeExecution, status: "failed" as const }, waived],
          },
        }),
      ).not.toEqual([]);
    } finally {
      read.mockRestore();
    }
  });

  it("teaches both legal paths in the evidence prompt", () => {
    const prompt = evidencePrompt(visualItem, round);
    expect(prompt).toContain("A conditional criterion whose trigger is absent");
    expect(prompt).toContain("do not run the unrelated suite or stage its inputs");
    expect(prompt).toContain("This never applies to criteria marked [requires execution]");
    expect(prompt).toContain("record it as source reviewer, status waived");
    expect(prompt).toContain("never claim a waived or skipped check passed");
  });
});

describe("cross-platform reviewer verification veto", () => {
  const receiptId = "a".repeat(32);
  const localRunner: RunnerGate = {
    available: true,
    blockers: [],
    provenReceipts: new Map<string, ProvenReceipt>([
      [receiptId, { commandId: "adhoc-1", adHoc: true, criteria: ["C1"] }],
    ]),
  };
  const winItem = {
    title: "Fix Windows named job object lifetime",
    description:
      "## Acceptance\n- Unit tests and lint pass\n- Native job test passes on Windows 11",
  };
  const allWinItem = {
    title: "processHost.native retained-session test fails on Windows",
    description:
      "Observed on a Windows 11 host.\n- stops both retained-session descendants after launcher exit",
  };
  const makeReview = (
    brief: { title: string; description: string },
    checks: VibeReviewEvidence["checks"],
    overrides?: Partial<typeof round>,
  ) => {
    const r = { ...round, ...overrides };
    return {
      ...r,
      evidence: {
        revision: reviewRevision(brief, r),
        checks,
      },
    };
  };
  const waivedCheck = (
    criterion: string,
    overrides?: Partial<VibeReviewEvidence["checks"][number]>,
  ) => ({
    criterion,
    source: "reviewer" as const,
    kind: "inspection" as const,
    status: "waived" as const,
    steps: "No Windows runner, remote SSH host, or attested CI is available from this macOS host",
    result:
      "Waived Windows execution after verifying C# compile, unit tests, and macOS native suite",
    artifact: `receipt:${receiptId}`,
    ...overrides,
  });
  const runnerPassCheck = (criterion: string) => ({
    criterion,
    source: "runner" as const,
    kind: "execution" as const,
    status: "passed" as const,
    steps: "Ran local unit tests and lint via vibe_verification",
    result: "All local checks passed",
    artifact: `receipt:${receiptId}`,
  });

  it("allows waiving a Windows execution criterion on macOS when local runner checks pass", () => {
    const read = vi.spyOn(attestedCi, "readCi").mockReturnValue({
      error: "unsupported: attested CI requires a Linux server",
    });
    try {
      const mixed = makeReview(winItem, [runnerPassCheck("C1"), waivedCheck("C2")]);
      expect(reviewBlockers(winItem, mixed, localRunner, "darwin")).toEqual([]);
      expect(
        releaseBlockers(winItem, { ...mixed, status: "passed" }, localRunner, "darwin"),
      ).toEqual([]);

      const allWin = makeReview(allWinItem, [waivedCheck("C1"), waivedCheck("C2")]);
      expect(reviewBlockers(allWinItem, allWin, localRunner, "darwin")).toEqual([]);
    } finally {
      read.mockRestore();
    }
  });

  it("allows waiving criteria requiring unavailable OS or physical hardware without brittle platform regexes", () => {
    const read = vi.spyOn(attestedCi, "readCi").mockReturnValue({
      error: "unsupported: attested CI requires a Linux server",
    });
    try {
      const macItem = {
        title: "Fix Xcode iOS Simulator boot",
        description: "## Acceptance\n- Boot simulator via simctl on macOS",
      };
      expect(
        reviewBlockers(macItem, makeReview(macItem, [waivedCheck("C1")]), localRunner, "win32"),
      ).toEqual([]);

      const hardwareItem = {
        title: "Verify 8 GB embedded board swap watchdog",
        description:
          "## Acceptance\n- Unit tests pass\n- Confirm watchdog threshold on physical 8 GB board",
      };
      expect(
        reviewBlockers(
          hardwareItem,
          makeReview(hardwareItem, [runnerPassCheck("C1"), waivedCheck("C2")]),
          localRunner,
          "win32",
        ),
      ).toEqual([]);
    } finally {
      read.mockRestore();
    }
  });

  it("enforces no attested CI, no failures, no code defects, non-empty explanation, and reviewer source for waivers", () => {
    const read = vi.spyOn(attestedCi, "readCi").mockReturnValue({
      error: "unsupported: attested CI requires a Linux server",
    });
    try {
      // Builder cannot waive
      expect(
        reviewBlockers(
          winItem,
          makeReview(winItem, [runnerPassCheck("C1"), waivedCheck("C2", { source: "builder" })]),
          localRunner,
          "darwin",
        ).join(" "),
      ).toContain("must come from reviewer");

      // Missing explanation text
      expect(
        reviewBlockers(
          winItem,
          makeReview(winItem, [runnerPassCheck("C1"), waivedCheck("C2", { result: "n/a" })]),
          localRunner,
          "darwin",
        ).join(" "),
      ).toContain("must document why execution is unavailable");

      // Another check failed
      expect(
        reviewBlockers(
          winItem,
          makeReview(winItem, [{ ...runnerPassCheck("C1"), status: "failed" }, waivedCheck("C2")]),
          localRunner,
          "darwin",
        ).join(" "),
      ).toContain("while another check failed");

      // Code defect or below-target grade
      expect(
        reviewBlockers(
          winItem,
          makeReview(winItem, [runnerPassCheck("C1"), waivedCheck("C2")], {
            grades: [{ discipline: "Engineering", grade: "A+", findings: "[Major] Fix race" }],
          }),
          localRunner,
          "darwin",
        ).length,
      ).toBeGreaterThan(0);

      // Configured attested CI forbids waiving
      read.mockReturnValue({ error: "missing or unreadable CI receipt bundle (check UTF-8)" });
      expect(
        reviewBlockers(
          winItem,
          makeReview(winItem, [runnerPassCheck("C1"), waivedCheck("C2")]),
          localRunner,
          "darwin",
        ).join(" "),
      ).toContain("while attested CI is available");

      // [owner] criteria can never be waived by a reviewer
      read.mockReturnValue({ error: "unsupported: attested CI requires a Linux server" });
      const ownerWin = {
        title: "Windows GPU pass",
        description: "## Acceptance\n- [owner] Verify rendering on Windows 11",
      };
      expect(
        reviewBlockers(
          ownerWin,
          makeReview(ownerWin, [waivedCheck("C1")]),
          localRunner,
          "darwin",
        ).join(" "),
      ).toContain("Only the owner can attest it");
    } finally {
      read.mockRestore();
    }
  });

  it("documents the unavailable-environment waiver and visual guidance in evidencePrompt", () => {
    const prompt = evidencePrompt(winItem, round, "darwin");
    expect(prompt).toContain(
      "Unavailable-environment waiver (last resort; an explicit owner waiver above is a separate, independent case)",
    );
    expect(prompt).toContain("this host (macOS)");
    expect(prompt).toContain("status waived");
    expect(prompt).toContain("Visual and graphics verification");
    expect(prompt).toContain("Do not fabricate graphics captures for non-visual code");
  });

  it("carries the change-scoped and pre-existing failure policy in standard and fast evidence prompts", () => {
    for (const prompt of [
      evidencePrompt(item, round),
      evidencePrompt(item, { ...round, fastMode: true }),
    ]) {
      expect(prompt).toContain(
        "Scope verification to the reviewed revision's diff against its base",
      );
      expect(prompt).toContain(
        'Apply conditional project rules ("when touching X, do Y") only when touching X.',
      );
      expect(prompt).toContain("Distinguish pre-existing failures from regressions");
      expect(prompt).toContain("never fix, rerun, block, or downgrade for it.");
      expect(prompt).toContain("Honor explicit owner waivers");
    }
  });
});

describe("fast (expedited) review rounds", () => {
  const brief = {
    title: "Rename the save button",
    description:
      "## Acceptance\n- [execution] The save button reads Save draft\n- Docs mention the new label\n- [owner] Looks right on my phone",
  };
  const inspected = (criterion: string) => ({
    criterion,
    source: "reviewer" as const,
    kind: "inspection" as const,
    status: "passed" as const,
    steps: "Read the diff and the button component",
    result: "Label changed in one place, no other references",
    artifact: "src/SaveButton.tsx:12",
  });
  const submission = (fastMode: boolean) => ({
    ...round,
    ...(fastMode ? { fastMode: true } : {}),
    grades: [{ discipline: "Code quality", grade: "A+" as const, findings: "" }],
    evidence: {
      revision: reviewRevision(brief, round),
      checks: [inspected("C1"), inspected("C2")],
    },
  });
  const requiredRunner: RunnerGate = {
    provenReceipts: new Map(),
    blockers: ["Required runner check unit-tests has no passed receipt for abc"],
  };

  it("accepts static inspection for execution criteria and skips required runner commands", () => {
    expect(reviewBlockers(brief, submission(true), requiredRunner)).toEqual([]);
    expect(
      releaseBlockers(brief, { ...submission(true), status: "passed" }, requiredRunner),
    ).toEqual([]);
  });

  it("leaves standard rounds gated exactly as before", () => {
    const issues = reviewBlockers(brief, submission(false), requiredRunner);
    expect(issues).toContain("Required runner check unit-tests has no passed receipt for abc");
    expect(issues.join()).toContain("C1 requires independent execution proof");
  });

  it("still grades normally and refuses owner criteria, missing checks and blocking findings", () => {
    const fast = submission(true);
    expect(
      reviewBlockers(brief, {
        ...fast,
        grades: [
          { discipline: "Code quality", grade: "B" as const, findings: "[Major] Dead code" },
        ],
      }),
    ).toEqual(
      expect.arrayContaining([
        "Discipline grades are missing or below target",
        "Code quality has unresolved findings",
      ]),
    );
    expect(
      reviewBlockers(brief, {
        ...fast,
        evidence: { ...fast.evidence, checks: [...fast.evidence.checks, inspected("C3")] },
      }).join(),
    ).toContain("C3 is an [owner] criterion");
    expect(
      reviewBlockers(brief, {
        ...fast,
        evidence: { ...fast.evidence, checks: [inspected("C1")] },
      }).join(),
    ).toContain("C2 has no result");
    expect(
      reviewBlockers(brief, {
        ...fast,
        evidence: { ...fast.evidence, revision: "stale" },
      }).join(),
    ).toContain("Missing or stale evidence");
  });

  it("tells a fast reviewer to review statically and keeps the standard prompt intact", () => {
    const fastPrompt = evidencePrompt(brief, { ...round, fastMode: true }, "linux");
    expect(fastPrompt).toContain(
      "Fast mode: the owner opted this item into fast (expedited) review",
    );
    expect(fastPrompt).toContain("Do not run tests, builds, browsers or visual captures");
    expect(fastPrompt).toContain("source reviewer, kind inspection");
    expect(fastPrompt).toContain(`evidence.revision = ${reviewRevision(brief, round)}`);
    expect(fastPrompt).toContain("C3 [awaiting owner attestation]");
    expect(fastPrompt).not.toContain("C1 [requires execution]");

    const standard = evidencePrompt(brief, round, "linux");
    expect(standard).not.toContain("Fast mode");
    expect(standard).toContain("C1 [requires execution]");
    expect(standard).toContain("Independently verify every acceptance check");
  });
});

describe("review proof bound to its commit", () => {
  const evidence = (overrides: Partial<VibeReviewEvidence> = {}): VibeReviewEvidence => ({
    revision: "rev",
    checks: checks.map(({ grade: _grade, findings: _findings, ...check }) => ({
      ...check,
      kind: "inspection" as const,
    })),
    ...overrides,
  });

  it("lets a reviewer-inspected review carry over to a merge resolution", () => {
    expect(reviewProofBoundToCommit(item, { evidence: evidence() })).toBe(false);
    expect(reviewProofBoundToCommit(item, {})).toBe(false);
  });

  it("binds owner criteria, owner attestations, runner receipts and attested CI to the reviewed commit", () => {
    const ownerItem = {
      ...item,
      description: "## Acceptance\n- [inspection] Inspect the fountain\n- [owner] Play the level",
    };
    expect(reviewProofBoundToCommit(ownerItem, { evidence: evidence() })).toBe(true);
    const runnerChecks = evidence().checks.map((check, index) =>
      index === 0 ? { ...check, source: "runner" as const, artifact: "receipt:r1" } : check,
    );
    expect(reviewProofBoundToCommit(item, { evidence: evidence({ checks: runnerChecks }) })).toBe(
      true,
    );
    const ciChecks = evidence().checks.map((check, index) =>
      index === 0 ? { ...check, source: "attested-ci" as const } : check,
    );
    expect(reviewProofBoundToCommit(item, { evidence: evidence({ checks: ciChecks }) })).toBe(true);
    expect(
      reviewProofBoundToCommit(item, {
        evidence: evidence({
          ownerAttestations: [
            {
              criterion: "C1",
              textSha256: "0".repeat(64),
              commit: "abc",
              attestedBy: "Owner",
              attestedAt: "2026-12-16T10:00:00.000Z",
              note: "Played it.",
            },
          ],
        }),
      }),
    ).toBe(true);
  });

  it("distinguishes strictly commit-bound proof (owner/attested-ci) from runner checks and formats ledger status in evidencePrompt", () => {
    const ownerItem = {
      ...item,
      description: "## Acceptance\n- [inspection] Inspect the fountain\n- [owner] Play the level",
    };
    const runnerChecks = evidence().checks.map((check, index) =>
      index === 0
        ? { ...check, source: "runner" as const, artifact: `receipt:${"a".repeat(32)}` }
        : check,
    );
    const ciChecks = evidence().checks.map((check, index) =>
      index === 0 ? { ...check, source: "attested-ci" as const } : check,
    );
    expect(
      reviewProofStrictlyBoundToCommit(item, { evidence: evidence({ checks: runnerChecks }) }),
    ).toBe(false);
    expect(
      reviewProofStrictlyBoundToCommit(ownerItem, { evidence: evidence({ checks: runnerChecks }) }),
    ).toBe(true);
    expect(
      reviewProofStrictlyBoundToCommit(item, { evidence: evidence({ checks: ciChecks }) }),
    ).toBe(true);
    expect(citedRunnerChecks({ evidence: evidence({ checks: runnerChecks }) })).toEqual([
      { criterion: "C1", receiptId: "a".repeat(32) },
    ]);

    const promptWithLedger = evidencePrompt(item, round, "darwin", {
      enabled: true,
      commit: "1".repeat(40),
      stage: "review",
      checks: [
        {
          checkId: "unit-tests",
          scope: "item",
          adHoc: false,
          required: true,
          criteria: ["C1"],
          status: "valid",
          inputHash: "2".repeat(64),
          inputScope: "traced",
          receiptId: "a".repeat(32),
          verifiedCommit: "3".repeat(40),
          carriedForwardFromCommit: "3".repeat(40),
        },
        {
          checkId: "api-tests",
          scope: "item",
          adHoc: false,
          required: false,
          criteria: ["C2"],
          status: "stale",
          verifiedCommit: "4".repeat(40),
          changedInputs: [{ path: "src/api.ts", category: "production", change: "modified" }],
        },
      ],
    });
    expect(promptWithLedger).toContain("Verification Ledger Status");
    expect(promptWithLedger).toContain("VALID `unit-tests`");
    expect(promptWithLedger).toContain(`receipt:${"a".repeat(32)}`);
    expect(promptWithLedger).toContain("STALE `api-tests`");
    expect(promptWithLedger).toContain('"src/api.ts" (production, modified)');
  });
});
