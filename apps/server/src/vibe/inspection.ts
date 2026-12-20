// @effect-diagnostics nodeBuiltinImport:off - Local revision identity and folder metadata.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";
import { VIBE_MAX_REVIEW_CHECKS } from "@t3tools/contracts";

const field = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(600));
const id = Schema.String.check(Schema.isPattern(/^C[1-9][0-9]{0,2}$/u));
const motion = Schema.Struct({
  playerCameraClip: field,
  criticalFrames: field,
  zoomedContacts: field,
  rigsPosesLighting: field,
  displayedImage: field,
});
export const Observation = Schema.Struct({
  criterion: id,
  expected: field,
  risk: field,
  steps: field,
  observed: field,
  artifact: field,
  status: Schema.Literals(["passed", "failed", "blocked", "waived"]),
  kind: Schema.Literals(["static", "behavior", "motion"]),
  motion: Schema.optionalKey(motion),
  fix: Schema.optionalKey(field),
  control: Schema.optionalKey(field),
  retestOf: Schema.optionalKey(field),
  waiver: Schema.optionalKey(field),
});
const normalizeObservation = Schema.decodeUnknownSync(Observation);
const entry = Schema.Struct({ ...Observation.fields, revision: field, token: field });
export const Inspection = Schema.Struct({
  round: Schema.Number,
  scope: field,
  records: Schema.Array(entry).check(Schema.isMaxLength(VIBE_MAX_REVIEW_CHECKS * 3)),
  review: Schema.optionalKey(
    Schema.Struct({
      reviewId: field,
      revision: field,
      observation: field,
      artifact: field,
      discrepancy: Schema.Boolean,
    }),
  ),
  started: Schema.optionalKey(Schema.Struct({ revision: field, at: field })),
  retries: Schema.Number,
});
export type Inspection = typeof Inspection.Type;
export const InspectionAction = Schema.Union([
  Schema.Struct({ action: Schema.Literal("status") }),
  Schema.Struct({
    action: Schema.Literal("record"),
    revision: field,
    checks: Schema.Array(Observation).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  }),
  Schema.Struct({
    action: Schema.Literal("review"),
    revision: field,
    observation: field,
    artifact: field,
    discrepancy: Schema.Boolean,
  }),
]);
export type InspectionAction = typeof InspectionAction.Type;

type Brief = {
  title: string;
  description: string;
  reviewRound: number;
  scheduleRunCount?: number | null;
  inspection?: Inspection;
};
type Criteria = ReadonlyArray<{ id: string; text: string; required: string }>;
const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
export function inspectionFor(item: Brief): Inspection {
  const scope = digest([item.title, item.description, item.scheduleRunCount ?? 0]);
  const prior = item.inspection;
  return prior?.scope === scope && prior.round === item.reviewRound
    ? prior
    : { scope, round: item.reviewRound, records: [], retries: 0 };
}
export const contentRevision = (inspection: Inspection, tree: string) =>
  digest([inspection.scope, inspection.round, tree]);
// Folders still require manual acceptance. Detect ordinary edits between inspection
// and hand-in without following links or reading arbitrary file contents.
export async function folderStamp(root: string) {
  const hash = NodeCrypto.createHash("sha256");
  let remaining = 20000;
  async function visit(path: string) {
    const entries = await NodeFSP.readdir(path, { withFileTypes: true });
    if ((remaining -= entries.length) < 0)
      throw new Error("Folder inspection exceeds 20000 entries");
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if ([".git", ".solla-cache", "node_modules", ".t3"].includes(entry.name)) continue;
      const file = NodePath.join(path, entry.name);
      const stat = await NodeFSP.lstat(file, { bigint: true });
      if (stat.isDirectory()) await visit(file);
      else
        hash.update(
          JSON.stringify([file, String(stat.size), String(stat.ctimeNs), String(stat.mtimeNs)]),
        );
    }
  }
  try {
    await visit(root);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "ENOENT" ||
      (error as NodeJS.ErrnoException).path !== root
    )
      throw error;
    hash.update("unavailable");
  }
  return hash.digest("hex");
}
// Counts, units and verdicts alone do not describe what happened.
const verdictWords = new Set(
  (
    "a across all and are as at average build builds built cases check checks clean compilation compile compiled complete completed " +
    "defects detected done errors everything expected failed failures fine found fps good green has in is it issues look looks " +
    "metric metrics ms no ok passed passing problems ran result results run runs s seconds succeeded successful successfully " +
    "suite suites test tests the verified was were with without work working works"
  ).split(" "),
);
const generic = (value: string) => {
  const words = value.toLowerCase().match(/\p{L}+/gu) ?? [];
  return (
    !words.some((word) => !verdictWords.has(word)) ||
    /^(?:none|n\/a|unknown|pending|tbd|not applicable)$/iu.test(value)
  );
};
const metricOnly =
  /^(?:(?:the |average |peak )?(?:fps|latency|frame time|memory|score|draw calls?)\s*(?:is|was|of|:|=)?\s*)?[\d.,]+\s*(?:ms|fps|%|mib|mb|seconds?)?[.!]?$/iu;
export const specific = (value: string) =>
  value.trim().length >= 12 &&
  !generic(value) &&
  !metricOnly.test(value) &&
  new Set(value.toLowerCase().split(/\s+/u)).size >= 3;
const last = (state: Inspection, criterion: string) =>
  state.records.findLast((r) => r.criterion === criterion);
const motionTask =
  /\b(?:animations?|animated|player camera|first.person (?:rig|hands)|weapon motion|moving (?:rig|prop)|wrist clipping)\b/iu;
const unconditionalMotion = (text: string, brief: string) =>
  motionTask.test(text) &&
  !/\b(?:design (?:work )?only|documentation only)\b/iu.test(brief) &&
  !/\b(?:if|for|when) (?:there is )?(?:visible motion|the change affects|visual changes)\b/iu.test(
    text,
  );

function waiverApplies(quote: string, brief: string, criterion: Criteria[number]) {
  if (
    !brief
      .split(/\r?\n/u)
      .some(
        (line) =>
          line.replace(/^\s*(?:[-*+] |\d+[.)] )?/u, "").trim() === quote || line.trim() === quote,
      ) ||
    !/\b(?:waiv(?:e|ed)|skip|out of scope|do not (?:run|test)|not required)\b/iu.test(quote) ||
    /\b(?:never|cannot|don’t|don't|do not) (?:skip|waive)\b/iu.test(quote)
  )
    return false;
  const ids = quote.match(/\bC\d+\b/gu);
  if (ids) return ids.includes(criterion.id);
  if (criterion.text.includes(quote)) return true;
  const words = new Set(criterion.text.toLowerCase().match(/\p{L}{3,}/gu));
  return (quote.toLowerCase().match(/\p{L}{3,}/gu) ?? []).some(
    (w) =>
      words.has(w) &&
      !/^(?:the|and|for|skip|test|run|check|this|not|with|owner|required|waived)$/u.test(w),
  );
}
export function recordChecks(
  state: Inspection,
  input: Extract<InspectionAction, { action: "record" }>,
  revision: string,
  criteria: Criteria,
  brief: string,
): Inspection | string {
  if (input.revision !== revision)
    return "Stale inspection. Read status and recheck the changed content.";
  if (new Set(input.checks.map((row) => row.criterion)).size !== input.checks.length)
    return "Send one observation per criterion at a time.";
  let next = state;
  for (const check of input.checks) {
    const criterion = criteria.find((c) => c.id === check.criterion);
    if (!criterion || criterion.required === "owner")
      return "Record only the listed builder checks. Leave owner attestations to the owner.";
    const token = digest([revision, normalizeObservation(check)]);
    const prior = last(next, check.criterion);
    if (prior?.token === token) continue;
    const related = next.records.filter((r) => r.criterion === check.criterion);
    const failure = related.findLast((r) => r.status === "failed");
    const unresolved = failure && (prior?.status === "blocked" || prior?.status === "failed");
    const issue = (reason: string) => check.criterion + " · " + reason;
    if (
      ![check.expected, check.risk, check.observed, check.steps].every(specific) ||
      new Set(
        [check.expected, check.risk, check.steps, check.observed].map((v) =>
          v.toLowerCase().trim(),
        ),
      ).size !== 4 ||
      check.artifact.length < 3 ||
      generic(check.artifact)
    )
      return issue(
        "Describe expected behavior, a plausible failure, reproduction steps and a distinct observed result with a source reference. A build or clean claim is insufficient.",
      );
    if (check.status === "waived") {
      if (!check.waiver || !waiverApplies(check.waiver, brief, criterion))
        return issue(
          "Quote the explicit owner waiver for this criterion from the brief or owner steering. Otherwise record a blocker.",
        );
    } else if (check.status !== "blocked") {
      if (check.kind === "static" && criterion.required === "execution")
        return issue("Record a behavioral check for this execution criterion.");
      if (
        (check.kind === "motion" ||
          related.some((r) => r.kind === "motion") ||
          unconditionalMotion(criterion.text, brief)) &&
        (check.kind !== "motion" ||
          !check.motion ||
          !check.motion.displayedImage.startsWith("agent-image:") ||
          check.motion.playerCameraClip.length < 4 ||
          generic(check.motion.playerCameraClip) ||
          !/\d/u.test(check.motion.criticalFrames) ||
          !specific(check.motion.zoomedContacts) ||
          !specific(check.motion.rigsPosesLighting))
      )
        return issue(
          "Inspect normal-speed player footage, frames and enlarged contacts across affected rigs, poses and lighting. Show a marked image with display_image and cite it.",
        );
    }
    if (check.status === "passed" || check.status === "failed") {
      if (
        check.motion &&
        next.records.some(
          (r) =>
            r.revision !== revision && r.motion?.displayedImage === check.motion?.displayedImage,
        )
      )
        return issue("Show fresh evidence for this revision. Do not reuse a previous image.");
      if (unresolved) {
        if (
          check.retestOf !== failure.token ||
          !check.fix ||
          !specific(check.fix) ||
          !check.control ||
          !specific(check.control) ||
          check.steps !== failure.steps ||
          check.risk !== failure.risk ||
          check.control === check.observed
        )
          return issue(
            "Keep the original risk and steps. Supply retestOf " +
              failure.token +
              ", the fix and a nearby working control.",
          );
        if (failure.revision === revision || failure.fix === check.fix)
          return issue(
            "The defect persists. Change approach and record fresh evidence on the fixed revision.",
          );
      }
    }
    // A blocked attempt cannot erase a defect. Keep its original proof and latest retest.
    const first = related.find((r) => r.status === "failed");
    const keep = next.records.filter(
      (r) => r.criterion !== check.criterion || r === first || r === failure,
    );
    next = { ...state, retries: 0, records: [...keep, { ...check, revision, token }] };
  }
  if (Buffer.byteLength(JSON.stringify(next)) > 512 * 1024)
    return "Shorten observations and use artifact references. The inspection exceeds 512 KiB.";
  return next;
}
export function inspectionStatus(state: Inspection, revision: string, criteria: Criteria) {
  const missing: string[] = [];
  const blocked: string[] = [];
  for (const c of criteria) {
    if (c.required === "owner") continue;
    const row = last(state, c.id);
    if (row?.status === "blocked" && row.revision === revision)
      blocked.push(c.id + " · " + row.observed);
    if (!row) missing.push(c.id + " missing");
    else if (row.status === "failed" || row.status === "blocked")
      missing.push(c.id + " " + row.status + " " + row.token);
    else if (row.revision !== revision) missing.push(c.id + " stale");
  }
  return { revision, missing, blocked, ready: missing.length === 0 };
}
export const inspectionGuide =
  "Before standard hand-in use vibe_report_progress with inspection {action: 'status'} for the current revision and remaining criteria. Identify the expected result and plausible failure for each affected path. Inspect it, then record {action: 'record', revision, checks:[{criterion,kind,status,expected,risk,steps,observed,artifact}]}. Use static or behavior proof for nonvisual work. A green build, metric or blanket claim proves nothing. For visible motion use kind motion. Watch normal speed in the actual player camera, inspect critical frames individually, zoom contacts, clearance and transitions across affected rigs, poses and lighting. Mark defects. Immediately show representative before and after via display_image in this chat. Use its returned messageId for displayedImage and include numbered frames in motion {playerCameraClip,criticalFrames,zoomedContacts,rigsPosesLighting,displayedImage}. Preserve failure evidence. Record failed before fixing. Repeat the identical risk and steps with retestOf, fix and a nearby working control. Change approach if it persists. Continue automatically until clear or honestly blocked. Use static proof to explain an inapplicable condition. Quote the full line of an explicit owner waiver in waiver with status waived. Mark blockers blocked and leave owner checks to the owner. On resume reuse current records and do only missing work. Submit once with inspectionRevision from status.";
export const independentGuide =
  "Inspect the revision independently before reading builder claims. Save your own initial observation via vibe_report_progress with inspection {action:'review',revision,observation,artifact,discrepancy} using the review revision. Then compare the returned claims with direct evidence. Include evidence.reconciliation with your specific comparison. To clear a discrepancy cite both the original artifact and the new passing check artifact there. Reject remaining defects. On resume use status to recover your observation. Never substitute builder evidence.";
