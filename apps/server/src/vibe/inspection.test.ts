// @effect-diagnostics nodeBuiltinImport:off - Isolated folder fixture.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { describe, it, expect } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  Inspection,
  Observation,
  NO_OWNER_CARDS,
  type OwnerCards,
  contentRevision,
  folderStamp,
  independentGuide,
  inspectionFor,
  inspectionAsk,
  inspectionStatus,
  noVisibleChangeClaims,
  recordChecks,
  reconciled,
} from "./inspection.ts";
import { reviewCriteria } from "./reviewCriteria.ts";

const decodeInspection = Schema.decodeUnknownSync(Inspection);
/** Reads a row the way the store does. */
const decodeSavedRow = Schema.decodeUnknownSync(Schema.fromJsonString(Inspection));
const item = {
  title: "Reload preferences",
  description: "Restore the selected language",
  reviewRound: 0,
};
const empty = inspectionFor(item);
// The digest that version 3 of the scope gives the saved row's title and brief.
const SAVED_SCOPE = "92a55aa3446df461bf117c1a";
const criteria = [
  { id: "C1", text: item.description, required: "execution" },
  { id: "C2", text: "Confirm the translation", required: "owner" },
];
const check: typeof Observation.Type = {
  criterion: "C1",
  kind: "behavior",
  expected: "French remains selected after reload",
  risk: "The default language replaces the selection",
  steps: "Choose French then reopen preferences",
  observed: "The menu still shows French",
  artifact: "preferences.test.ts:22",
  status: "passed",
};
function record(
  state: Inspection,
  revision: string,
  changes: Partial<typeof Observation.Type> = {},
  brief = "",
  cards: OwnerCards = NO_OWNER_CARDS,
) {
  return recordChecks(
    state,
    { action: "record", revision, checks: [{ ...check, ...changes }] },
    revision,
    criteria,
    brief,
    cards,
  );
}
function accepted(value: Inspection | string) {
  if (typeof value === "string") throw new Error(value);
  return value;
}

describe("reviewer guide", () => {
  it("opens with the reviewer's own observation, because status is refused before it", () => {
    expect(independentGuide.indexOf("{action:'review'")).toBeGreaterThan(-1);
    expect(independentGuide).toContain(
      "Make this your first inspection call, since status is refused until it is saved.",
    );
    expect(independentGuide).toContain("before reading builder claims");
    expect(independentGuide).toContain("On resume use status to recover your observation.");
  });
});

describe("builder inspection", () => {
  it.each([
    "All 12 tests passed",
    "All unit tests passed.",
    "The release build succeeded.",
    "The score reached 100 percent.",
    "The notification badge disappeared.",
    "All French tests passed.",
    "All French translation tests passed.",
    "The French translation score reached 100 percent.",
    "The French translation works perfectly.",
    "Everything looks good",
    "No issues found",
    "The build succeeded",
    "Average FPS was 90",
    "Latency was 12 ms",
    "It works as expected",
  ])("rejects %s as proof", (observed) => {
    expect(record(empty, "rev", { observed })).toMatch(/distinct observed/);
  });
  it("accepts a specific outcome alongside a test summary", () => {
    expect(
      accepted(record(empty, "a", { observed: "All tests passed. The menu opened in French." }))
        .records,
    ).toHaveLength(1);
  });
  it("inherits motion scope from the task while keeping unrelated checks nonvisual", () => {
    const text = "Keep the stock clear of the wrist while reloading.";
    const pose = {
      ...check,
      expected: "The guard stays outside the wrist",
      risk: "The guard intersects the glove",
      steps: "Watch the guard through the full reload",
      observed: "The guard clears the glove on both sides",
      artifact: "pose.log:12",
    };
    const run = (title: string, description: string, criterion = text, row = pose) => {
      const state = inspectionFor({ ...item, title, description });
      return recordChecks(
        state,
        { action: "record", revision: "a", checks: [row] },
        "a",
        [{ id: "C1", text: criterion, required: "execution" }],
        description,
        NO_OWNER_CARDS,
      );
    };
    const task = "Fix the reload animation";
    expect(run(task, text)).toMatch(/player footage/);
    expect(run("Fix the guard", task + "\n## Acceptance\n- " + text)).toMatch(/player footage/);
    expect(accepted(run(task, text, "Check language persistence", check)).records).toHaveLength(1);
    expect(
      accepted(run("Reload preferences", item.description, item.description, check)).records,
    ).toHaveLength(1);
    expect(accepted(run(task, "Design work only.")).records).toHaveLength(1);
    expect(
      accepted(
        run(
          "Update workflow",
          "For visible motion inspect the player camera.",
          item.description,
          check,
        ),
      ).records,
    ).toHaveLength(1);
  });
  describe("a reason in place of footage", () => {
    const line = "- Fix the reload animation";
    const marked = {
      ...item,
      description: "Restore the selected language\n" + line,
    };
    const reason = "The diff only edits the language table and its tests";
    const run = (
      changes: Partial<typeof Observation.Type> = {},
      state = inspectionFor(marked),
      text = item.description,
      required = "standard",
    ) =>
      recordChecks(
        state,
        { action: "record", revision: "a", checks: [{ ...check, ...changes }] },
        "a",
        [{ id: "C1", text, required }],
        marked.description,
        NO_OWNER_CARDS,
      );
    const motion = {
      playerCameraClip: "player.mp4 at 1x",
      criticalFrames: "32, 34 and 42",
      zoomedContacts: "At frame 34 the menu covers the wrist",
      rigsPosesLighting: "Both rigs reaching under bright and dim light",
      displayedImage: "agent-image:menu",
    };

    const guardrail =
      "**No generic AI slop or visual churn**: Do not introduce glows, hue gradients, decorative badges/emojis, arbitrary one-off font sizes outside the app's type scale, off-grid spacing, or continuously repainting animations that tax the GPU.";
    const auditWithRule = (rule: string) => ({
      ...item,
      title: "Correct a region key",
      description: `- ${rule}\n## Acceptance criteria\n- C8: ${rule}`,
    });
    const audit = auditWithRule(guardrail);
    const auditCriteria = reviewCriteria(audit);
    const dataCheck: typeof Observation.Type = {
      criterion: "C8",
      kind: "static",
      status: "passed",
      expected: "The data correction leaves the presentation unchanged",
      risk: "A decorative badge or repaint loop could be added to the view",
      steps: "Compare the region table diff with the component, style and animation files",
      observed:
        "The region table only changes a lookup key. The presentation files and repaint callbacks are unchanged.",
      artifact: "region-table.diff",
      noVisibleChange:
        "Only a lookup key in the region table changed. No components, styles or animation callbacks changed.",
    };
    const recordAudit = (
      state: Inspection,
      changes: Partial<typeof Observation.Type> = {},
      brief = audit,
    ) =>
      recordChecks(
        state,
        { action: "record", revision: "a", checks: [{ ...dataCheck, ...changes }] },
        "a",
        reviewCriteria(brief),
        brief.description,
        NO_OWNER_CARDS,
      );

    it("requires the audit guardrail and passes the static explanation to independent review", () => {
      const state = inspectionFor(audit);
      expect(auditCriteria).toEqual([{ id: "C8", text: guardrail, required: "standard" }]);
      const status = inspectionStatus(state, "a", auditCriteria, NO_OWNER_CARDS);
      expect(status).not.toHaveProperty("motionMark");
      expect(status.missing).toEqual(["C8 missing"]);
      expect(recordAudit(state, { observed: "All tests passed" })).toMatch(/distinct observed/);
      const saved = accepted(recordAudit(state));
      expect(saved.records[0]).toMatchObject(dataCheck);
      expect(inspectionStatus(saved, "a", auditCriteria, NO_OWNER_CARDS).ready).toBe(true);
      expect(noVisibleChangeClaims(saved)).toContain(
        "- C8: " + JSON.stringify(dataCheck.noVisibleChange),
      );
    });

    it.each([
      "**No generic AI slop or visual churn**: Do not introduce glows, decorative badges/emojis, arbitrary one-off font sizes outside the app's type scale, off-grid spacing, continuously repainting animations that tax the GPU, or hue gradients.",
      "Do not introduce continuously repainting animations, hue gradients, decorative badges.",
      "Do not introduce decorative badges, hue gradients, continuously repainting animations.",
      ...[
        "glows",
        "hue gradients",
        "decorative badges",
        "decorative badges/emojis",
        "arbitrary one-off font sizes outside the app's type scale",
        "off-grid spacing",
      ].flatMap((detail) => [
        `Do not introduce ${detail} or continuously repainting animations.`,
        `Do not introduce continuously repainting animations or ${detail}.`,
      ]),
    ])("keeps the same C8 evidence requirement in either order: %s", (rule) => {
      const brief = auditWithRule(rule);
      const listed = reviewCriteria(brief);
      const state = inspectionFor(brief);
      expect(listed).toEqual([{ id: "C8", text: rule, required: "standard" }]);
      expect(inspectionStatus(state, "a", listed, NO_OWNER_CARDS)).not.toHaveProperty("motionMark");
      const saved = accepted(recordAudit(state, {}, brief));
      expect(saved.records[0]).toMatchObject(dataCheck);
      expect(inspectionStatus(saved, "a", listed, NO_OWNER_CARDS).ready).toBe(true);
    });

    it.each([
      "halve animation speed",
      "shorten animation timing",
      "double animation speed",
      "triple animation speed",
      "reverse animations",
      "reverse playback",
      "reverse playback or add decorative badges",
    ])("rejects static evidence when the rule also asks to %s", (action) => {
      const mixed = {
        ...audit,
        description: `## Acceptance criteria\n- C8: No new animations, and ${action}.`,
      };
      const state = inspectionFor(mixed);
      expect(state.motionLine).toBeUndefined();
      expect(recordAudit(state, {}, mixed)).toMatch(/C8.*player footage.*cannot replace footage/);
    });

    it("still requires a reason on a marked ticket and behavior for an execution guardrail", () => {
      expect(run({}, undefined, guardrail)).toMatch(/specifically why in noVisibleChange/);
      const evidence = { noVisibleChange: reason };
      expect(run({ ...evidence, kind: "static" }, undefined, guardrail, "execution")).toMatch(
        /behavioral check/,
      );
      expect(accepted(run(evidence, undefined, guardrail, "execution")).records[0]?.kind).toBe(
        "behavior",
      );
    });

    it("drops a stale audit mark without losing C8's motion history through a block", () => {
      const previous = { ...inspectionFor(audit), motionLine: "- " + guardrail };
      const filmed = accepted(recordAudit(previous, { kind: "motion", motion }));
      const blocked = accepted(
        recordAudit(filmed, { status: "blocked", observed: "The capture device is offline" }),
      );
      for (const saved of [filmed, blocked]) {
        const state = inspectionFor({
          ...audit,
          inspection: decodeSavedRow(JSON.stringify(saved)),
        });
        expect(state.motionLine).toBeUndefined();
        expect(contentRevision(state, "tree")).toBe(contentRevision(saved, "tree"));
        expect(recordAudit(state)).toMatch(/cannot replace footage/);
      }
    });

    it.each(["behavior", "static"] as const)(
      "accepts %s evidence when only the ticket asks for motion",
      (kind) => {
        const state = accepted(run({ kind, noVisibleChange: reason }));
        expect(state.records[0]).toMatchObject({ kind, noVisibleChange: reason });
        expect(run({ kind, noVisibleChange: reason }, state)).toBe(state);
      },
    );

    it.each([undefined, "n/a", "not applicable", "All unit tests passed", "No change"])(
      "refuses the reason %s and names both ways forward",
      (noVisibleChange) => {
        const refusal = run(noVisibleChange === undefined ? {} : { noVisibleChange });
        expect(refusal).toContain(JSON.stringify(line));
        expect(refusal).toMatch(
          /player footage.*display_image.*specifically why in noVisibleChange/s,
        );
      },
    );

    it("names both ways forward when footage on such a check is incomplete", () => {
      const poor = { ...motion, criticalFrames: "the usual ones" };
      expect(run({ kind: "motion", motion: poor, noVisibleChange: reason })).toMatch(
        /player footage.*in noVisibleChange/s,
      );
      expect(run({ kind: "motion", motion: poor }, empty)).toMatch(/player footage/);
      expect(accepted(run({ kind: "motion", motion })).records).toHaveLength(1);
    });

    it("refuses a check without footage or a reason on a ticket that also protects something", () => {
      const title = "Rework reload animations, everything else stays the same";
      const state = inspectionFor({ ...item, title });
      const criterion = "Keep the stock clear of the wrist while reloading.";
      const row = {
        expected: "The guard stays outside the wrist",
        risk: "The guard intersects the glove",
        steps: "Watch the guard through the full reload",
        observed: "The guard clears the glove on both sides",
        artifact: "pose.log:12",
      };
      expect(run(row, state, criterion)).toMatch(/player footage.*in noVisibleChange/s);
      expect(inspectionStatus(state, "a", criteria, NO_OWNER_CARDS).motionMark?.line).toBe(title);
    });

    it("still needs behavior evidence for an execution criterion", () => {
      expect(
        run({ kind: "static", noVisibleChange: reason }, undefined, undefined, "execution"),
      ).toMatch(/behavioral check/);
    });

    it.each([
      "The menu animation keeps the selected language",
      guardrail.replace("Do not introduce", "Introduce"),
      guardrail + " Smooth the menu animation.",
      guardrail + " Retime them.",
    ])("never replaces footage for a motion criterion: %s", (text) => {
      expect(run({}, undefined, text)).not.toContain("noVisibleChange");
      for (const state of [inspectionFor(marked), empty]) {
        expect(run({ noVisibleChange: reason }, state, text)).toMatch(
          /player footage.*cannot replace footage.*Only an owner waiver/s,
        );
      }
    });

    it.each(["passed", "failed"] as const)(
      "never replaces footage after a %s motion record, even past a block",
      (status) => {
        const observed =
          status === "passed" ? check.observed : "English replaces French after reopening";
        const filmed = accepted(run({ kind: "motion", motion, status, observed }));
        const blocked = accepted(
          run({ status: "blocked", observed: "The capture device is offline" }, filmed),
        );
        const resumed = decodeInspection(JSON.parse(JSON.stringify(blocked)));
        for (const state of [filmed, resumed]) {
          expect(run({ kind: "static", noVisibleChange: reason }, state)).toMatch(
            /cannot replace footage/,
          );
        }
      },
    );

    it("names the marking line in status only on tickets that have one", () => {
      const status = inspectionStatus(inspectionFor(marked), "a", criteria, NO_OWNER_CARDS);
      expect(status.motionMark?.line).toBe(line);
      expect(status.motionMark?.options).toMatch(/kind motion.*noVisibleChange/s);
      expect(inspectionStatus(empty, "a", criteria, NO_OWNER_CARDS)).not.toHaveProperty(
        "motionMark",
      );
    });

    it("keeps a very long marking line short", () => {
      const long = inspectionFor({ ...item, title: line + " again".repeat(200) });
      expect(long.motionLine).toHaveLength(300);
      expect(decodeInspection(JSON.parse(JSON.stringify(long)))).toEqual(long);
    });

    it("tells the Reviewer each reason in use, and none of the evidence behind it", () => {
      const claims = noVisibleChangeClaims(accepted(run({ noVisibleChange: reason })));
      expect(claims).toContain("- C1: " + JSON.stringify(reason));
      expect(claims).toMatch(
        /unverified.*own initial observation first.*against the diff.*fail that criterion/s,
      );
      expect(claims).not.toContain(check.observed);
      expect(noVisibleChangeClaims(accepted(record(empty, "a")))).toBe("");
      const blocked = accepted(
        record(empty, "a", {
          status: "blocked",
          observed: "The capture device is offline",
          noVisibleChange: reason,
        }),
      );
      expect(noVisibleChangeClaims(blocked)).toBe("");
    });
  });
  it("corrects a wrong mark on a saved row and keeps its checks, retries and revision", () => {
    // As an earlier version saved it, with the mark set by a line that only protects something.
    const brief = {
      ...item,
      description: "Restore the selected language.\nLeave the walk animation unchanged.",
    };
    const token = "0123456789abcdef01234567";
    const saved = decodeSavedRow(
      `{"scope":"SCOPE","round":0,"motionTask":true,"records":[${JSON.stringify({
        ...check,
        revision: "a",
        token,
      })}],"retries":1,"started":{"revision":"a","at":"2026-12-01T00:00:00.000Z"}}`.replace(
        "SCOPE",
        SAVED_SCOPE,
      ),
    );
    const state = inspectionFor({ ...brief, inspection: saved });
    expect(state).toEqual({
      scope: SAVED_SCOPE,
      round: 0,
      records: [{ ...check, revision: "a", token }],
      retries: 1,
      started: { revision: "a", at: "2026-12-01T00:00:00.000Z" },
    });
    expect(contentRevision(state, "tree")).toBe(contentRevision(saved, "tree"));
    expect(inspectionStatus(state, "a", criteria, NO_OWNER_CARDS)).toEqual({
      revision: "a",
      missing: [],
      blocked: [],
      ready: true,
    });
    // A stored line is never trusted either, whichever way it is wrong.
    expect(
      inspectionFor({ ...brief, inspection: { ...saved, motionLine: "Old line" } }),
    ).not.toHaveProperty("motionLine");
    const task = { ...item, title: "Fix the reload animation" };
    const { motionLine: _line, ...unmarked } = inspectionFor(task);
    expect(inspectionFor({ ...task, inspection: unmarked }).motionLine).toBe(task.title);
  });
  it("persists matching proof across handoff and rejects stale results", () => {
    const rev = contentRevision(empty, "tree");
    const saved = accepted(record(empty, rev));
    const state = inspectionFor({
      ...item,
      inspection: decodeInspection(JSON.parse(JSON.stringify(saved))),
    });
    expect(record(state, rev)).toBe(state);
    expect(inspectionStatus(state, rev, criteria, NO_OWNER_CARDS).ready).toBe(true);
    expect(
      inspectionStatus(state, contentRevision(state, "changed"), criteria, NO_OWNER_CARDS).missing,
    ).toEqual(["C1 stale"]);
    expect(
      recordChecks(
        state,
        { action: "record", revision: rev, checks: [check] },
        "changed",
        criteria,
        "",
        NO_OWNER_CARDS,
      ),
    ).toMatch(/Stale/);
    for (const changes of [
      { description: "A different language" },
      { reviewRound: 1 },
      { scheduleRunCount: 2 },
    ]) {
      expect(inspectionFor({ ...item, ...changes, inspection: state }).records).toHaveLength(0);
    }
  });
  it("passes on the Builder's own sentence for the owner when it covers every blocked check", () => {
    const two = [criteria[0]!, { ...criteria[0]!, id: "C2" }];
    const block = (state: Inspection, criterion: string, ask?: string) => {
      const blockedCheck = {
        ...check,
        criterion,
        status: "blocked" as const,
        observed: "The preferences service is offline",
        ...(ask === undefined ? {} : { ask }),
      };
      const input = { action: "record" as const, revision: "a", checks: [blockedCheck] };
      return accepted(recordChecks(state, input, "a", two, "", NO_OWNER_CARDS));
    };
    const ask = "Start the preferences service, then retry.";

    const without = block(empty, "C1");
    // A check saved before the field existed keeps its token.
    expect(without.records[0]).not.toHaveProperty("ask");
    const one = block(empty, "C1", ask);
    expect(one.records[0]!.token).not.toBe(without.records[0]!.token);

    expect(inspectionAsk(empty)).toBeNull();
    expect(inspectionAsk(without)).toBeNull();
    expect(inspectionAsk(one)).toBe(ask);
    expect(inspectionAsk(block(one, "C2", ask))).toBe(ask);
    expect(inspectionAsk(block(one, "C2"))).toBeNull();
    expect(inspectionAsk(block(one, "C2", "Connect a phone, then retry."))).toBeNull();
    // Only what the Builder said last about a check counts, and only for the newest attempt.
    expect(inspectionAsk(block(one, "C1"))).toBeNull();
    const [row] = one.records;
    expect(
      inspectionAsk({
        records: [row!, { ...row!, criterion: "C2", revision: "b", ask: "Plug it in." }],
      }),
    ).toBe("Plug it in.");
    expect(inspectionAsk({ records: [row!, { ...row!, status: "passed" }] })).toBeNull();
  });
  it("retains the original failure through a block and a fix that fails again", () => {
    const failed = accepted(
      record(empty, "a", { status: "failed", observed: "English replaces French after reopening" }),
    );
    const blocked = accepted(
      record(failed, "a", { status: "blocked", observed: "The preferences service is offline" }),
    );
    expect(inspectionStatus(blocked, "a", criteria, NO_OWNER_CARDS).ready).toBe(false);
    expect(inspectionStatus(blocked, "a", criteria, NO_OWNER_CARDS).blocked).toEqual([
      "C1 · The preferences service is offline",
    ]);
    expect(inspectionStatus(blocked, "b", criteria, NO_OWNER_CARDS).blocked).toEqual([]);
    expect(record(blocked, "b")).toMatch(/retestOf/);
    const retest = {
      retestOf: failed.records[0]!.token,
      fix: "Persist the selected locale before closing",
      control: "German remains selected when switching tabs",
    };
    expect(record(blocked, "a", retest)).toMatch(/Change approach/);
    expect(record(blocked, "b", { ...retest, steps: "Open a different menu" })).toMatch(
      /original risk/,
    );
    const again = accepted(
      record(blocked, "b", {
        ...retest,
        status: "failed",
        observed: "The selection still resets to English",
      }),
    );
    const latest = { ...retest, retestOf: again.records.at(-1)!.token };
    expect(record(again, "c", latest)).toMatch(/Change approach/);
    const fixed = accepted(
      record(again, "c", { ...latest, fix: "Restore preferences before constructing the menu" }),
    );
    expect(fixed.records.map((r) => r.revision)).toEqual(["a", "b", "c"]);
    expect(inspectionStatus(fixed, "c", criteria, NO_OWNER_CARDS).ready).toBe(true);
  });
  it("keeps an unchanged failure open until a different outcome is observed", () => {
    const observed = "The guard intersects the wrist during reload";
    const row = {
      expected: "The guard clears the wrist during reload",
      risk: "The wrist clips through the guard",
      steps: "Reload with the right glove in view",
      observed,
    };
    const failed = accepted(record(empty, "a", { ...row, status: "failed" }));
    const retest = {
      ...row,
      retestOf: failed.records[0]!.token,
      fix: "Shift the guard forward away from the wrist",
      control: "The holster still opens on release",
    };
    for (const copy of [
      observed,
      "THE guard  intersects the wrist during reload!",
      observed + ". All tests passed.",
    ]) {
      expect(record(failed, "b", { ...retest, observed: copy })).toMatch(/failure observation/);
    }
    const multi = observed + ". The guard pushes the hand back.";
    const detailed = accepted(record(empty, "a", { ...row, status: "failed", observed: multi }));
    expect(
      record(detailed, "b", { ...retest, retestOf: detailed.records[0]!.token, observed: multi }),
    ).toMatch(/failure observation/);
    const stillFailed = accepted(record(failed, "b", { ...retest, status: "failed" }));
    const blocked = accepted(
      record(stillFailed, "b", { status: "blocked", observed: "The capture device is offline" }),
    );
    const resumed = decodeInspection(JSON.parse(JSON.stringify(blocked)));
    expect(inspectionStatus(resumed, "c", criteria, NO_OWNER_CARDS).ready).toBe(false);
    const latest = {
      ...retest,
      retestOf: stillFailed.records.at(-1)!.token,
      fix: "Constrain the wrist instead of the guard",
    };
    expect(record(resumed, "c", latest)).toMatch(/failure observation/);
    const recovered = accepted(
      record(resumed, "c", {
        ...latest,
        observed: "The guard now clears the wrist through the reload",
      }),
    );
    expect(inspectionStatus(recovered, "c", criteria, NO_OWNER_CARDS).ready).toBe(true);
    expect(recovered.records.map((r) => r.status)).toEqual(["failed", "failed", "passed"]);
  });
  it("accepts a corrected count, but not a restated failure with a passing label", () => {
    const failure = accepted(
      record(empty, "a", { status: "failed", observed: "The language menu listed 2 locales" }),
    );
    const fixed = {
      retestOf: failure.records[0]!.token,
      fix: "Restore the missing entry in the language table",
      control: "The other language menu keeps all entries",
    };
    expect(
      record(failure, "b", { ...fixed, observed: "Passed: the language menu listed 2 locales." }),
    ).toMatch(/failure observation/);
    expect(
      accepted(
        record(failure, "b", { ...fixed, observed: "The language menu listed 3 locales" }),
      ).records.at(-1)?.status,
    ).toBe("passed");
  });
  it("allows rejection and an explained correction of the original interpretation", () => {
    const first = {
      reviewId: "r",
      revision: "a",
      criterion: "C1",
      expected: "The heading appears for editors",
      observation: "The heading was missing on first load",
      artifact: "guest.png",
      discrepancy: true,
    };
    const evidence = {
      revision: "a",
      reconciliation: first.observation,
      resolution: {
        criterion: "C1",
        initialArtifact: first.artifact,
        retestArtifact: "editor.png",
        outcome: "resolved" as const,
      },
      checks: [
        {
          criterion: "C1",
          status: "passed" as const,
          source: "reviewer" as const,
          kind: "execution" as const,
          artifact: "editor.png",
          steps: "Open in each role",
          result: "The heading appears only for editors",
        },
      ],
    };
    expect(reconciled(first, evidence, true)).toBe(false);
    expect(
      reconciled(
        first,
        { ...evidence, resolution: { ...evidence.resolution, outcome: "unresolved" } },
        false,
      ),
    ).toBe(true);
    expect(
      reconciled(
        first,
        {
          ...evidence,
          reconciliation:
            first.observation +
            ". The guest role hides the heading by design and the editor sees it.",
        },
        true,
      ),
    ).toBe(true);
  });
  it("honors scoped waivers without impersonating a human or downgrading execution", () => {
    expect(record(empty, "a", { criterion: "C2" })).toMatch(/owner/);
    expect(record(empty, "a", { kind: "static" })).toMatch(/behavioral/);
    const waived = { status: "waived" as const, waiver: "Skip C1 language testing" };
    expect(record(empty, "a", waived)).toMatch(/explicit owner/);
    expect(
      record(
        empty,
        "a",
        { ...waived, waiver: "Skip C2 language testing" },
        "Skip C2 language testing",
      ),
    ).toMatch(/explicit owner/);
    expect(
      inspectionStatus(
        accepted(record(empty, "a", waived, waived.waiver)),
        "a",
        criteria,
        NO_OWNER_CARDS,
      ).ready,
    ).toBe(true);
  });
  it.each([
    "Skip the intro animation when Escape is pressed.",
    "Skip the language selector.",
    "Do not skip C1 language testing",
    "Skip C1 language testing if the network is down.",
    "Skip C1 language testing?",
    "Skip C2, but verify C1.",
    "Skip C1 animation.",
    "Skip French language testing",
  ])("does not treat %s as an owner exemption", (quote) => {
    const waived = { ...check, status: "waived" as const, waiver: quote };
    const subject = quote.startsWith("Skip the") ? quote : item.description;
    expect(
      recordChecks(
        empty,
        { action: "record", revision: "a", checks: [waived] },
        "a",
        [{ id: "C1", text: subject, required: "execution" }],
        quote,
        NO_OWNER_CARDS,
      ),
    ).toMatch(/explicit owner/);
  });
  it.each([
    "Skip C1 for this device.",
    "Owner: Skip language testing.",
    "C1 verification is waived.",
  ])("honors an explicit exemption %s", (waiver) => {
    const state = accepted(record(empty, "a", { status: "waived", waiver }, waiver));
    expect(inspectionStatus(state, "a", criteria, NO_OWNER_CARDS).ready).toBe(true);
  });
  it("applies a quoted waiver to the criterion the brief gives that ID", () => {
    const description = [
      "Skip C19",
      "## Acceptance",
      "From this ticket:",
      "- C19: Restore the selected language",
      "- C1: Remember the language after reload",
    ].join("\n");
    const waive = (criterion: string) =>
      recordChecks(
        empty,
        {
          action: "record",
          revision: "a",
          checks: [{ ...check, criterion, status: "waived", waiver: "Skip C19" }],
        },
        "a",
        reviewCriteria({ title: item.title, description }),
        description,
        NO_OWNER_CARDS,
      );
    expect(accepted(waive("C19")).records).toHaveLength(1);
    expect(waive("C1")).toMatch(/explicit owner/);
    expect(waive("C2")).toMatch(/Record only the listed/);
  });
  it("keeps a ticket's earlier records ready when it stays on line numbers", () => {
    const description =
      "## Acceptance\nLanguage menu:\n- C2: French stays selected after reload\n- C1: The menu still shows French";
    const saved = { ...item, description, lineNumberedCriteria: true };
    const revision = contentRevision(inspectionFor(saved), "tree");
    const listed = reviewCriteria(saved);
    const state = accepted(
      recordChecks(
        inspectionFor(saved),
        {
          action: "record",
          revision,
          checks: ["C1", "C2", "C3"].map((criterion) => ({ ...check, criterion })),
        },
        revision,
        listed,
        description,
        NO_OWNER_CARDS,
      ),
    );
    const after = inspectionFor({ ...saved, inspection: state });
    expect(contentRevision(after, "tree")).toBe(revision);
    expect(inspectionStatus(after, revision, listed, NO_OWNER_CARDS).ready).toBe(true);
  });
  it("requires a fresh displayed frame after a failed motion check", () => {
    const motion = {
      playerCameraClip: "player.mp4 at 1x",
      criticalFrames: "32, 34 and 42",
      zoomedContacts: "At frame 34 the handle crosses the palm",
      rigsPosesLighting: "Both rigs reaching under bright and dim light",
      displayedImage: "agent-image:before",
    };
    const run = (state: Inspection, revision: string, row: Partial<typeof Observation.Type>) =>
      recordChecks(
        state,
        {
          action: "record",
          revision,
          checks: [
            {
              ...check,
              expected: "The handle seats inside the palm",
              risk: "The handle crosses the fingers",
              steps: "Play the pickup through release",
              observed: "The handle intersects the left palm",
              ...row,
            },
          ],
        },
        revision,
        [{ id: "C1", required: "standard", text: "Fix pickup animation" }],
        "",
        NO_OWNER_CARDS,
      );
    expect(run(empty, "a", {})).toMatch(/player footage/);
    const failed = accepted(run(empty, "a", { kind: "motion", motion, status: "failed" }));
    const fixed = {
      kind: "motion" as const,
      motion,
      retestOf: failed.records[0]!.token,
      fix: "Constrain the palm at the wrist",
      control: "The right grip stays seated",
      observed: "The handle clears the left fingers",
    };
    expect(run(failed, "b", fixed)).toMatch(/fresh evidence/);
    expect(
      accepted(
        run(failed, "b", {
          ...fixed,
          motion: {
            ...motion,
            zoomedContacts: "The handle rests against the palm",
            displayedImage: "agent-image:after",
          },
        }),
      ).records,
    ).toHaveLength(2);
  });
  describe("answered owner cards", () => {
    const [A, B] = ["a".repeat(16), "b".repeat(16)] as const;
    const card = (
      state: OwnerCards["waivers"][number]["state"],
      text = "Waives C1.",
      id: string = A,
    ) => ({ card: id, criterion: "C1", state, text });
    const cards = (...waivers: OwnerCards["waivers"]): OwnerCards => ({ ids: [A, B], waivers });
    const whole = cards(card("whole"));
    const part = cards(card("part", "Waives the part of C1 about icons."));
    const cite = "card:" + A;
    const failedRow = {
      status: "failed" as const,
      observed: "English replaces French after reopening",
    };

    it("records a whole waiver from the cited card and drops it when it is taken back", () => {
      const state = accepted(record(empty, "a", { status: "waived", waiver: cite }, "", whole));
      expect(inspectionStatus(state, "a", criteria, whole).ready).toBe(true);
      for (const later of [cards(card("withdrawn")), cards(card("changed")), NO_OWNER_CARDS]) {
        expect(inspectionStatus(state, "a", criteria, later).missing).toEqual([
          "C1 waiver no longer holds",
        ]);
      }
      expect(
        record(state, "a", { status: "waived", waiver: cite }, "", cards(card("withdrawn"))),
      ).toMatch(/took that waiver back/);
    });

    it("needs evidence for the rest of a criterion waived in part", () => {
      expect(record(empty, "a", { status: "waived", waiver: cite }, "", part)).toMatch(
        /only part.*icons.*record it as passed/s,
      );
      expect(inspectionStatus(empty, "a", criteria, part).missing).toEqual(["C1 missing"]);
      expect(record(empty, "a", { waiver: cite, observed: "All tests passed" }, "", part)).toMatch(
        /distinct observed/,
      );
      const state = accepted(record(empty, "a", { waiver: cite }, "", part));
      expect(inspectionStatus(state, "a", criteria, part).ready).toBe(true);
      expect(inspectionStatus(state, "a", criteria, cards(card("withdrawn"))).ready).toBe(false);
    });

    it("lets a part waived after a failure pass without a fix, but not a newer failure", () => {
      const failed = accepted(record(empty, "a", failedRow));
      const token = failed.records[0]!.token;
      const rest = { waiver: cite, steps: "Choose French with the keyboard then reopen" };
      expect(record(failed, "a", rest, "", part)).toMatch(/Supply retestOf/);
      const state = accepted(record(failed, "a", { ...rest, retestOf: token }, "", part));
      expect(state.records.map((row) => row.status)).toEqual(["failed", "passed"]);
      expect(inspectionStatus(state, "a", criteria, part).ready).toBe(true);
      // Without the card, the original failure still needs its fix.
      expect(record(failed, "a", { ...rest, waiver: cite, retestOf: token })).toMatch(/No card/);
      const back = cards(card("withdrawn"));
      expect(record(state, "a", { observed: "The menu shows French again" }, "", back)).toMatch(
        /retestOf/,
      );
      // A failure found once the part was already waived concerns the rest.
      const later = accepted(record(empty, "a", failedRow, "", part));
      expect(record(later, "a", { ...rest, retestOf: later.records[0]!.token }, "", part)).toMatch(
        /original risk and steps/,
      );
    });

    it("checks a citation at every status and against the cited criterion", () => {
      const other = cards({ ...card("whole"), criterion: "C3" });
      for (const status of ["waived", "passed", "blocked"] as const) {
        expect(record(empty, "a", { status, waiver: "card:made-up" }, "", whole)).toMatch(
          /No card made-up/,
        );
        expect(record(empty, "a", { status, waiver: cite }, "", other)).toMatch(
          /does not say it waives/,
        );
      }
      expect(
        record(empty, "a", { status: "waived", waiver: cite }, "", cards(card("changed"))),
      ).toMatch(/earlier wording/);
    });

    it("never lets a card waive an owner criterion", () => {
      const forged: OwnerCards = { ids: [A], waivers: [{ ...card("whole"), criterion: "C2" }] };
      expect(
        record(empty, "a", { criterion: "C2", status: "waived", waiver: cite }, "", forged),
      ).toMatch(/owner attestations/);
    });

    it("says which card wording works, and points at a card that already does", () => {
      const quoted = { status: "waived" as const, waiver: "The owner agreed" };
      const refusal = record(empty, "a", quoted);
      expect(refusal).toContain('"Waives C1."');
      expect(refusal).toContain('"Waives the part of C1 about …"');
      expect(refusal).toMatch(/ask once.*Never ask them to type a phrase or open another surface/s);
      expect(record(empty, "a", quoted, "", whole)).toContain("cite waiver " + cite);
    });
  });
  it("invalidates a folder edit but ignores disposable evidence", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "inspection-"));
    try {
      const file = NodePath.join(root, "notes.txt");
      await NodeFSP.writeFile(file, "one");
      const first = await folderStamp(root);
      await NodeFSP.mkdir(NodePath.join(root, ".solla-cache"));
      expect(await folderStamp(root)).toBe(first);
      await NodeFSP.writeFile(file, "longer");
      expect(await folderStamp(root)).not.toBe(first);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
