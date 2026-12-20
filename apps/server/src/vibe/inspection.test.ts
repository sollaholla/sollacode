// @effect-diagnostics nodeBuiltinImport:off - Isolated folder fixture.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { describe, it, expect } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  Inspection,
  Observation,
  contentRevision,
  folderStamp,
  inspectionFor,
  inspectionStatus,
  recordChecks,
} from "./inspection.ts";

const decodeInspection = Schema.decodeUnknownSync(Inspection);
const item = {
  title: "Reload preferences",
  description: "Restore the selected language",
  reviewRound: 0,
};
const empty = inspectionFor(item);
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
) {
  return recordChecks(
    state,
    { action: "record", revision, checks: [{ ...check, ...changes }] },
    revision,
    criteria,
    brief,
  );
}
function accepted(value: Inspection | string) {
  if (typeof value === "string") throw new Error(value);
  return value;
}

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
  it("persists matching proof across handoff and rejects stale results", () => {
    const rev = contentRevision(empty, "tree");
    const saved = accepted(record(empty, rev));
    const state = inspectionFor({
      ...item,
      inspection: decodeInspection(JSON.parse(JSON.stringify(saved))),
    });
    expect(record(state, rev)).toBe(state);
    expect(inspectionStatus(state, rev, criteria).ready).toBe(true);
    expect(inspectionStatus(state, contentRevision(state, "changed"), criteria).missing).toEqual([
      "C1 stale",
    ]);
    expect(
      recordChecks(
        state,
        { action: "record", revision: rev, checks: [check] },
        "changed",
        criteria,
        "",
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
  it("retains the original failure through a block and a fix that fails again", () => {
    const failed = accepted(
      record(empty, "a", { status: "failed", observed: "English replaces French after reopening" }),
    );
    const blocked = accepted(
      record(failed, "a", { status: "blocked", observed: "The preferences service is offline" }),
    );
    expect(inspectionStatus(blocked, "a", criteria).ready).toBe(false);
    expect(inspectionStatus(blocked, "a", criteria).blocked).toEqual([
      "C1 · The preferences service is offline",
    ]);
    expect(inspectionStatus(blocked, "b", criteria).blocked).toEqual([]);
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
    expect(inspectionStatus(fixed, "c", criteria).ready).toBe(true);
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
      inspectionStatus(accepted(record(empty, "a", waived, waived.waiver)), "a", criteria).ready,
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
      ),
    ).toMatch(/explicit owner/);
  });
  it.each([
    "Skip C1 for this device.",
    "Owner: Skip language testing.",
    "C1 verification is waived.",
  ])("honors an explicit exemption %s", (waiver) => {
    const state = accepted(record(empty, "a", { status: "waived", waiver }, waiver));
    expect(inspectionStatus(state, "a", criteria).ready).toBe(true);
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
