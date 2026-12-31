// @effect-diagnostics nodeBuiltinImport:off - Local revision identity and folder metadata.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";
import { VIBE_MAX_REVIEW_CHECKS, type VibeReviewEvidence } from "@t3tools/contracts";
import { VIBE_ATTENTION_ASK_MAX_LENGTH } from "@t3tools/shared/vibeAttention";
import {
  conditionalMotion,
  documentsOnly,
  isMotionWork,
  motionMark,
  nonvisual,
} from "./motionWork.ts";
import { cardWaiverWording } from "./waiverWording.ts";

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
  // These two come last, so that a check without them keeps the token it was saved with.
  noVisibleChange: Schema.optionalKey(
    Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(300)).annotate({
      description:
        "Why nothing visible changes for this criterion. Can replace footage inherited from a motionMark only if the criterion itself does not request motion and has no motion record. The Reviewer checks it against the diff.",
    }),
  ),
  ask: Schema.optionalKey(
    Schema.Trimmed.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(VIBE_ATTENTION_ASK_MAX_LENGTH),
    ).annotate({
      description:
        "Blocked checks only. One plain sentence for the owner's card that says what they have to do, such as \"Connect the test phone to this computer, then retry.\" No check ids, commits, paths, links or code, or the card shows Solla's own sentence instead.",
    }),
  ),
});
const normalizeObservation = Schema.decodeUnknownSync(Observation);
const entry = Schema.Struct({ ...Observation.fields, revision: field, token: field });
export const Inspection = Schema.Struct({
  round: Schema.Number,
  scope: field,
  // Worked out from the title and brief on every read, never trusted from storage.
  // Unbounded here: a limit would make a saved row unreadable instead of short.
  motionLine: Schema.optionalKey(Schema.String),
  records: Schema.Array(entry).check(Schema.isMaxLength(VIBE_MAX_REVIEW_CHECKS * 3)),
  review: Schema.optionalKey(
    Schema.Struct({
      reviewId: field,
      revision: field,
      criterion: Schema.optionalKey(id),
      expected: Schema.optionalKey(field),
      observation: field,
      artifact: field,
      discrepancy: Schema.Boolean,
    }),
  ),
  started: Schema.optionalKey(Schema.Struct({ revision: field, at: field })),
  retries: Schema.Number,
  /** When Solla asked the Builder whether a blocked check needs a person. It asks once a round. */
  blockedAskedAt: Schema.optionalKey(field),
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
    criterion: id,
    expected: field,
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
  const scope = digest([3, item.title, item.description, item.scheduleRunCount ?? 0]);
  const prior = item.inspection;
  const { motionLine: _stored, ...state }: Inspection =
    prior?.scope === scope && prior.round === item.reviewRound
      ? prior
      : { scope, round: item.reviewRound, records: [], retries: 0 };
  const line = motionMark(item.title, item.description);
  return line === undefined ? state : { ...state, motionLine: line.slice(0, 300) };
}
/**
 * Whether Solla may still send this round back to its Builder by itself. After
 * two returns something else has to decide, so an item never goes in circles.
 */
export const mayReturnToBuilder = (item: Brief) => inspectionFor(item).retries < 2;
/** The criteria whose latest check says something outside the Builder's reach holds them up. */
export const blockedCriteria = (state: Inspection): ReadonlyArray<string> => [
  ...new Set(
    state.records.flatMap(({ criterion }) =>
      last(state, criterion)?.status === "blocked" ? [criterion] : [],
    ),
  ),
];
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
    "suite suites test tests the verified was were with without work working works " +
    "unit integration release debug regression smoke ci end to score percent reached coverage percentiles " +
    "total of on this that now still an for by from after before during when then through every been have perfectly correct correctly normal normally great"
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
// Require a shared subject and an observed detail. Judge the behavior separately
// from any test summary or performance reading included alongside it.
function outcomeWords(value: string) {
  return (value.toLowerCase().match(/\p{L}+/gu) ?? []).filter(
    (word) => word.length > 1 && !verdictWords.has(word),
  );
}
// A feature name in a suite title or benchmark does not turn its verdict into evidence.
const summaryOnly =
  /\b(?:(?:tests?|suites?|checks?|builds?|compilation) (?:all )?(?:have |has |were |was )?(?:pass(?:ed|ing)?|succeed(?:ed)?|green|successful|clean|failed)|(?:works?|looks?|behaves?) (?:as expected|perfectly|fine|correctly|normally|great)|(?:score|coverage|latency|frame time|fps|memory)\s*(?:reached|is|was|of|:|=|hit|at)?\s*[\d.,]+\s*(?:percent|ms|fps|%|mib|mb|seconds?)?)\s*$/iu;
const statements = (value: string) => value.split(/[!?;\n]+|\.(?:\s+|$)/u);
function concreteOutcome(value: string, ...context: string[]) {
  if (!specific(value)) return false;
  const subjects = new Set(outcomeWords(context.join(" ")));
  return statements(value).some((part) => {
    if (summaryOnly.test(part)) return false;
    const words = new Set(outcomeWords(part));
    return words.size >= 2 && [...words].some((word) => subjects.has(word));
  });
}
export function validObservation(
  input: Extract<InspectionAction, { action: "review" }>,
  criteria: Criteria,
) {
  const target = criteria.find((c) => c.id === input.criterion);
  return (
    target &&
    specific(input.expected) &&
    input.expected.toLowerCase() !== input.observation.toLowerCase() &&
    concreteOutcome(input.observation, target.text, input.expected) &&
    input.artifact.length >= 3 &&
    !generic(input.artifact)
  );
}

// A fresh token, file or label cannot turn the same observation into a fix.
// Remove quoted failures before looking for a new outcome. This still permits
// a comparison that quotes the earlier evidence and explains what changed.
function normalizedObservation(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}
function newOutcome(value: string, previous: readonly string[], ...subjects: string[]) {
  // Keep negation, order and quantities. Removing “not” or restoring a count
  // can be the entire change in a valid observation.
  const facts = (text: string) =>
    normalizedObservation(text)
      .split(" ")
      .filter((word) => word === "no" || !verdictWords.has(word))
      .join(" ");
  const priorStatements = previous.flatMap((text) => [text, ...statements(text)]);
  const oldFacts = new Set(priorStatements.map(facts));
  if (oldFacts.has(facts(value))) return false;
  const normalized = new Set(priorStatements.map(normalizedObservation).filter(Boolean));
  return statements(value).some((part) => {
    let remainder = " " + normalizedObservation(part) + " ";
    for (const prior of normalized) remainder = remainder.replaceAll(" " + prior + " ", " ");
    return concreteOutcome(remainder.trim(), ...subjects) && !oldFacts.has(facts(remainder));
  });
}

const unresolvedClaim =
  /\b(?:unresolved|unfixed|not (?:yet )?(?:resolved|fixed|cleared)|still (?:fails?|missing|disagree\w*|broken|present)|remains? (?:open|broken|missing)|discrepancy persists)\b/iu;
export function reconciled(
  first: NonNullable<Inspection["review"]>,
  evidence: VibeReviewEvidence | undefined,
  passing: boolean,
) {
  if (!evidence || !specific(evidence.reconciliation ?? "")) return false;
  if (!passing) return true;
  const { resolution, reconciliation = "" } = evidence;
  if (unresolvedClaim.test(reconciliation) || resolution?.outcome === "unresolved") return false;
  if (!first.discrepancy && !resolution) return true;
  if (
    !first.criterion ||
    !first.expected ||
    resolution?.outcome !== "resolved" ||
    resolution.criterion !== first.criterion ||
    resolution.initialArtifact !== first.artifact ||
    resolution.retestArtifact === first.artifact ||
    evidence.revision !== first.revision
  )
    return false;
  const retest = evidence.checks.find((c) => c.criterion === first.criterion);
  return (
    retest?.status === "passed" &&
    retest.source !== "builder" &&
    retest.artifact === resolution.retestArtifact &&
    !generic(retest.artifact) &&
    !unresolvedClaim.test(retest.result) &&
    newOutcome(retest.result, [first.observation], first.expected, first.observation) &&
    newOutcome(reconciliation, [first.observation], first.expected, first.observation)
  );
}

const last = (state: Inspection, criterion: string) =>
  state.records.findLast((r) => r.criterion === criterion);
/** The criterion itself asks for visible motion, so only an owner waiver replaces footage. */
const namesMotion = (text: string, brief: string) =>
  !documentsOnly.test(brief) && isMotionWork(text);
/** Only the ticket asks for visible motion. Footage is the default, a specific reason may replace it. */
const inheritsMotion = (state: Inspection, text: string, brief: string) =>
  state.motionLine !== undefined &&
  !documentsOnly.test(brief) &&
  !conditionalMotion.test(text) &&
  !nonvisual.test(text) &&
  !/^(?:\[inspection\]\s*)?(?:document|write docs|update (?:the )?(?:docs|readme)|add (?:unit )?tests? for)\b/iu.test(
    text,
  ) &&
  !/\b(?:database|persistence|serialization|telemetry|logging|server-side)\b/iu.test(text);
const hasFootage = ({ kind, motion }: typeof Observation.Type) =>
  kind === "motion" &&
  motion !== undefined &&
  motion.displayedImage.startsWith("agent-image:") &&
  motion.playerCameraClip.length >= 4 &&
  !generic(motion.playerCameraClip) &&
  /\d/u.test(motion.criticalFrames) &&
  specific(motion.zoomedContacts) &&
  specific(motion.rigsPosesLighting);
const FOOTAGE_NEEDED =
  "Inspect normal-speed player footage, frames and enlarged contacts across affected rigs, poses and lighting. Show a marked image with display_image and cite it.";

/** Whether a quoted line of owner text waives this criterion outright. */
export function waiverApplies(quote: string, brief: string, criterion: Criteria[number]) {
  const clean = (line: string) => line.replace(/^\s*(?:[-*+] |\d+[.)] )?/u, "").trim();
  const directive = clean(quote);
  if (
    !brief.split(/\r?\n/u).some((line) => clean(line) === directive) ||
    /\b(?:unless|if|when|never|except|but|cannot|don’t|don't|must not|should not|not waived)\b|\?/iu.test(
      directive,
    )
  )
    return false;

  // Only direct verification instructions can exempt a check. Feature verbs
  // such as “skip the intro” and incidental mentions of an ID are not grants.
  const body = directive.replace(/^(?:owner(?: waiver)?|waiver)\s*:\s*/iu, "");
  const target =
    /^(?:please )?(?:waive|skip|do not run|do not test)\s+(.+?)\.?$/iu.exec(body)?.[1] ??
    /^(.+?) (?:is |are )?(?:waived|out of scope|not required)\.?$/iu.exec(body)?.[1];
  if (!target) return false;
  const ids = target.match(/\bC\d+\b/gu);
  if (ids) {
    const scoped =
      /^(?:(?:the )?(?:checks?|verification|tests?) (?:for )?)?(C\d+(?:(?:,\s*(?:and )?| and )C\d+)*)(.*)$/iu.exec(
        target,
      );
    if (!scoped || !scoped[1]!.split(/,\s*(?:and )?| and /iu).includes(criterion.id)) return false;
    // Accept an ID alone, a test label or a scope qualifier. A second directive
    // or a feature name following an ID is not a blanket exemption.
    return /^(?:\s+for (?:this|the) [\w -]+|\s+(?:[\w-]+ )*(?:checks?|verification|tests?|testing|profiling))?$/iu.test(
      scoped[2]!,
    );
  }

  // A named exemption must identify the whole check, not just one word
  // shared with a feature. Do not match a directive against itself.
  const name = /^(?:the )?(.+?) (?:checks?|verification|testing|tests?|profiling)$/iu.exec(
    target,
  )?.[1];
  if (!name || name.length < 3) return false;
  const subject = criterion.text.replace(directive, "").toLowerCase();
  return (" " + subject.replace(/[^\p{L}\p{N}]+/gu, " ") + " ").includes(
    " " + name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ") + " ",
  );
}
/** What one answered owner card says about one criterion, as the server read it. */
export interface CardWaiver {
  readonly card: string;
  readonly criterion: string;
  /**
   * `whole` and `part` hold. `changed` waived earlier wording of the criterion,
   * and `withdrawn` was taken back by a later owner instruction.
   */
  readonly state: "whole" | "part" | "changed" | "withdrawn";
  /** The chosen option's sentence, or the owner's typed line. */
  readonly text: string;
}
/**
 * The owner's answered cards on this item, oldest first. Passed apart from the
 * brief because a role writes the question and its options: quoting that text
 * back must never count as an owner directive.
 */
export interface OwnerCards {
  readonly ids: ReadonlyArray<string>;
  readonly waivers: ReadonlyArray<CardWaiver>;
}
export const NO_OWNER_CARDS: OwnerCards = { ids: [], waivers: [] };

const CARD_CITATION = /^card:\s*(.*)$/iu;
/** The card a `waiver` field cites (`card:<id>`), or null for a quoted directive. */
const citedCard = (waiver: string | undefined) =>
  waiver === undefined ? null : (CARD_CITATION.exec(waiver)?.[1]?.toLowerCase() ?? null);
const holds = (waiver: CardWaiver) => waiver.state === "whole" || waiver.state === "part";

const askOnce = (criterion: string) =>
  "If the owner has not decided, ask once with your question tool and put the waiver in the option itself: " +
  cardWaiverWording(criterion) +
  " with no condition. When they pick it, cite waiver card:<id> from inspection status. Never ask them to type a phrase or open another surface.";

/** The cited card's waiver of this criterion, or why the citation does not count. */
function verifyCard(cards: OwnerCards, card: string, criterion: string): CardWaiver | string {
  if (!cards.ids.includes(card))
    return "No card " + card + " answered by the owner exists on this item. " + askOnce(criterion);
  const waiver = cards.waivers.find((w) => w.card === card && w.criterion === criterion);
  if (!waiver)
    return "The answer on that card does not say it waives this criterion. " + askOnce(criterion);
  if (waiver.state === "changed")
    return (
      "That card was asked about earlier wording of this criterion, so it no longer applies. " +
      askOnce(criterion)
    );
  if (waiver.state === "withdrawn")
    return "A later owner instruction took that waiver back. Do the work, or record a blocker.";
  return waiver;
}

export function recordChecks(
  state: Inspection,
  input: Extract<InspectionAction, { action: "record" }>,
  revision: string,
  criteria: Criteria,
  brief: string,
  cards: OwnerCards,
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
    const issue = (reason: string) => check.criterion + " · " + reason;
    const active = cards.waivers.filter((w) => w.criterion === check.criterion && holds(w));
    const card = citedCard(check.waiver);
    const cited = card === null ? null : verifyCard(cards, card, check.criterion);
    if (typeof cited === "string") return issue(cited);
    if (check.status === "waived" && cited?.state === "part")
      return issue(
        "That card waives only part of this criterion: " +
          JSON.stringify(cited.text) +
          ". Check the rest and record it as passed with the same waiver citation.",
      );
    const token = digest([revision, normalizeObservation(check)]);
    const prior = last(next, check.criterion);
    if (prior?.token === token) continue;
    const related = next.records.filter((r) => r.criterion === check.criterion);
    const hadMotion = related.some((r) => r.kind === "motion");
    const failure = related.findLast((r) => r.status === "failed");
    // A pass that leaned on a card settles an earlier failure only while cited.
    const excused = !cited && citedCard(prior?.waiver) !== null;
    const unresolved =
      failure && (prior?.status === "blocked" || prior?.status === "failed" || excused);
    // A part the owner waived after this failure needs no fix. Newer failures
    // carry the waiver they already allowed for, so they concern the rest.
    const failureWaived =
      check.status === "passed" &&
      cited?.state === "part" &&
      cards.ids.indexOf(cited.card) > cards.ids.indexOf(citedCard(failure?.waiver) ?? "");
    if (
      ![check.expected, check.risk, check.observed, check.steps].every(specific) ||
      ((check.status === "passed" || check.status === "failed") &&
        !concreteOutcome(check.observed, criterion.text, check.expected, check.risk)) ||
      new Set(
        [check.expected, check.risk, check.steps, check.observed].map((v) =>
          v.toLowerCase().trim(),
        ),
      ).size !== 4 ||
      check.artifact.length < 3 ||
      generic(check.artifact)
    )
      return issue(
        "Describe expected behavior, a plausible failure, reproduction steps and a distinct observed result naming the affected subject and what happened, with a source reference. A build or clean claim is insufficient.",
      );
    if (check.status === "waived") {
      if (!cited && (!check.waiver || !waiverApplies(check.waiver, brief, criterion))) {
        const answered = active.at(-1);
        return issue(
          "Quote the explicit owner waiver for this criterion from the brief or owner steering. Otherwise record a blocker. " +
            (answered
              ? "The owner's answered card already waives " +
                (answered.state === "whole" ? "it" : "part of it") +
                ": cite waiver card:" +
                answered.card +
                "."
              : askOnce(check.criterion)),
        );
      }
    } else if (check.status !== "blocked") {
      if (check.kind === "static" && criterion.required === "execution")
        return issue("Record a behavioral check for this execution criterion.");
      if (!hasFootage(check)) {
        const inherits = inheritsMotion(state, criterion.text, brief);
        if (hadMotion || namesMotion(criterion.text, brief))
          return issue(
            FOOTAGE_NEEDED +
              (check.noVisibleChange
                ? " noVisibleChange cannot replace footage here, because this check requests visible motion or already has a motion record. Only an owner waiver can."
                : ""),
          );
        if (check.kind === "motion" && !inherits) return issue(FOOTAGE_NEEDED);
        if (inherits && (check.kind === "motion" || !specific(check.noVisibleChange ?? "")))
          return issue(
            "This ticket asks for visible motion: " +
              JSON.stringify(state.motionLine) +
              ". Either record kind motion: " +
              FOOTAGE_NEEDED +
              " Or, if nothing visible changes for this criterion, keep static or behavior evidence and say specifically why in noVisibleChange. The Reviewer checks that reason against the diff.",
          );
      }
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
        const failures = related.filter((r) => r.status === "failed").map((r) => r.observed);
        if (
          check.status === "passed" &&
          (unresolvedClaim.test(check.observed) ||
            !newOutcome(check.observed, failures, failure.expected, failure.risk, criterion.text))
        )
          return issue(
            "The failure observation is unchanged. Record failed if it persists, or describe the changed behavior on retest.",
          );
        if (failureWaived) {
          if (check.retestOf !== failure.token)
            return issue(
              "Supply retestOf " + failure.token + " with evidence for the part still in force.",
            );
        } else if (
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
        else if (failure.revision === revision || failure.fix === check.fix)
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
    const allowedFor = active.findLast((w) => w.state === "part");
    const row = {
      ...check,
      // A block or waiver replaces the motion record, but not the need for footage later.
      ...(hadMotion ? { kind: "motion" as const } : {}),
      ...(check.status === "failed" && allowedFor ? { waiver: "card:" + allowedFor.card } : {}),
      revision,
      token,
    };
    next = { ...state, retries: 0, records: [...keep, row] };
  }
  if (Buffer.byteLength(JSON.stringify(next)) > 512 * 1024)
    return "Shorten observations and use artifact references. The inspection exceeds 512 KiB.";
  return next;
}
const MOTION_OPTIONS =
  "This line makes player footage the default for every check. Record kind motion with footage. If nothing visible changes and the criterion neither requests motion nor has a motion record, record static or behavior evidence with a specific reason in noVisibleChange. The Reviewer checks that reason against the diff.";
/** `cards` is required so a waiver the owner took back can never hold a hand-in open. */
export function inspectionStatus(
  state: Inspection,
  revision: string,
  criteria: Criteria,
  cards: OwnerCards,
) {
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
    else {
      const card = citedCard(row.waiver);
      const cited = card === null ? null : verifyCard(cards, card, c.id);
      if (typeof cited === "string" || (row.status === "waived" && cited?.state === "part"))
        missing.push(c.id + " waiver no longer holds");
    }
  }
  return {
    revision,
    missing,
    blocked,
    ready: missing.length === 0,
    ...(state.motionLine === undefined
      ? {}
      : { motionMark: { line: state.motionLine, options: MOTION_OPTIONS } }),
  };
}
/**
 * What the Builder asks of the owner while checks are blocked, in its own words. Null unless
 * every check it is stuck on now asks for the same thing, since the card shows one sentence.
 */
export function inspectionAsk({ records }: Pick<Inspection, "records">): string | null {
  const latest = new Map(records.map((row) => [row.criterion, row]));
  const blocked = [...latest.values()].filter((row) => row.status === "blocked");
  const revision = records.findLast((row) => row.status === "blocked")?.revision;
  const asks = new Set(blocked.filter((row) => row.revision === revision).map((row) => row.ask));
  const [ask] = asks.size === 1 ? asks : [];
  return ask ?? null;
}
/**
 * The Builder's reasons for passing a check without footage, for the Reviewer's
 * prompt. Shown before the first observation, so it leaves out the evidence and
 * summary that the prompt keeps back. Empty when no check relies on a reason.
 */
export function noVisibleChangeClaims(state: Inspection) {
  const claims = [...new Set(state.records.map((r) => r.criterion))].flatMap((criterion) => {
    const row = last(state, criterion);
    return row?.status === "passed" && row.kind !== "motion" && row.noVisibleChange
      ? ["- " + criterion + ": " + JSON.stringify(row.noVisibleChange)]
      : [];
  });
  return claims.length === 0
    ? ""
    : "\nThe Builder passed these checks without motion footage, claiming that nothing visible changes. The claims are unverified. Save your own initial observation first. Then check each reason against the diff, and fail that criterion if something visible does change:\n" +
        claims.join("\n");
}
/** Sent in every standard Builder prompt. `promptTokenBudget.test.ts` caps the total length, so trim here when adding. */
export const inspectionGuide =
  "Use vibe_report_progress inspection {action:'status'} for revision and missing checks. Reuse current records. Inspect each affected path against expected behavior and risks. Send {action:'record',revision,checks:[{criterion,kind,status,expected,risk,steps,observed,artifact}]}. Name the same subject in expected/observed. Use static or behavior evidence, never just builds or metrics. For visible motion use kind motion. Watch normal speed in actual player camera, inspect numbered critical frames, zoom contacts, clearance and transitions across rigs, poses and lighting. Mark defects and display_image representative before/after here. Fill every motion field, with the returned messageId in displayedImage. Preserve evidence and record failed before fixing. Retest identical risk/steps with retestOf, fix, nearby working control and changed outcome. If still failed record again and change approach until clear or blocked. If nothing visible changes, say why in noVisibleChange. For waived quote full owner directive naming check or ID in waiver, or cite the owner's answered card from status as waiver card:<id>. If it waives only part, check the rest and record passed citing it. Mark blockers blocked and say in ask what the owner must do. Leave owner checks to owner. Submit with inspectionRevision from status.";
export const independentGuide =
  "Inspect the revision independently before reading builder claims. Save your own initial observation via vibe_report_progress with inspection {action:'review',revision,criterion,expected,observation,artifact,discrepancy} using the review revision and criterion ID. Make this your first inspection call, since status is refused until it is saved. Name the affected subject and describe what actually happened. Then compare the returned claims with direct evidence. Include evidence.reconciliation with your specific comparison. For a discrepancy, explain what changed on retest and include evidence.resolution {criterion,initialArtifact,retestArtifact,outcome:'resolved'|'unresolved'}. Approval requires a concrete passing retest of that criterion with a distinct artifact matching retestArtifact. Describe the new behavior or explain with fresh evidence why the original observation met the expectation. Reject remaining defects. On resume use status to recover your observation. Never substitute builder evidence.";
