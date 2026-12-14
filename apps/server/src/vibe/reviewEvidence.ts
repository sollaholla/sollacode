import { readCi } from "./attestedCi.ts";
import { reviewChoices } from "./reviewSubmission.ts";
import { REVIEWER_POLICY } from "./reviewerPolicy.ts";
import * as NodeCrypto from "node:crypto";
import {
  VIBE_MAX_REVIEW_CHECKS,
  type VibeItem,
  type VibeReview,
  type VibeReviewEvidence,
} from "@t3tools/contracts";
import { vibeGradeMeetsTarget, vibeReviewPasses } from "@t3tools/shared/vibe";
import type { VibeReviewRecord } from "../persistence/Services/VibeStore.ts";
import { noRunnerGate, type RunnerGate } from "./verification/VibeVerification.ts";

export const evidenceBytes = (evidence: VibeReviewEvidence) =>
  Buffer.byteLength(JSON.stringify(evidence));

type Brief = Pick<VibeItem, "title" | "description"> & { readonly projectId?: string };
type Round = Pick<
  VibeReviewRecord,
  "reviewId" | "reviewedCommit" | "workspaceFingerprint" | "targetGrade"
>;
type Submission = Round & Pick<VibeReview, "grades" | "evidence">;

// Only the revision-bound brief sets the requirement. Unknown work needs execution.
// A runtime instruction takes precedence over an inspection label or docs scope.
const inspectionScope =
  /^(?:\[inspection\]|(?:docs?[- ]only|documentation[- ]only|inspection[- ]only|pure refactor|refactor[- ]only)(?:\s*[:-]|$))/iu;
// Only consume the edit prefix if the remainder is empty or a complete explanation.
const documentEdit =
  /^(?:update|edit|fix|clarify|correct|revise|add) (?:the )?(?:readme(?:\.md)?|docs?|documentation|changelog|typos?)\b/iu;
const editTarget =
  /^(?:in|for|of|on|within|under) (?:the |a |an )?([\p{L}\p{N}._/#-]+(?: [\p{L}\p{N}._/#-]+){0,2})$/iu;
const documentTarget =
  /^(?:readme(?:\.md)?|docs?|documentation|changelog|glossary|[\w./-]+\.(?:md|mdx|rst|txt))$/iu;
const documentSubject = /^(?:the )?(?:readme(?:\.md)?|docs?|documentation|changelog)\b/iu;
// A comparison can have a reference ("with main"). Only explanatory prose
// permits a conjunction, and then only for a list of terms, not another clause.
const compound =
  /\b(?:or|then|also|plus|while|before|after|by|followed|including)\b|[;,&+!?]|\.\s|[–—]/iu;
const inspectionAction = /^(?:compare|inspect|read|review)\s+\S/iu;
const staticTarget =
  /\b(?:source|code|diff|patch|signatures?|exports?|readme(?:\.md)?|documentation|glossary|changelog|comments?)(?: (?:with|against) [\w.-]+)?\.?$/iu;
const refactorAction =
  /^(?:rename|extract|move|reorganize) (?:a |an |the )?(?:helpers?|functions?|methods?|classes|class|modules?|imports?|types?|variables?)\b/iu;

const runtimeInstruction =
  /\b(?:runtime|at run time|run(?:s|ning)? (?:the |a )?(?:tests?|app|suite|demo|command)|execute|launch|restart|click|tap|reload|refresh|persist\w*|renders?|returns?|responds?|measure|latency|fps|tests? pass|typecheck|lint)\b/iu;

function explainsTerms(task: string) {
  const topics = task.replace(
    /^(?:explain|define|describe|explains|describes|lists?|covers?|includes?) /iu,
    "",
  );
  if (topics === task) return false;
  const [first = "", ...rest] = topics.replace(/\.$/u, "").split(/\band\b/iu);
  return (
    /^[\p{L}\p{N}-]+(?: [\p{L}\p{N}-]+)*$/u.test(first.trim()) &&
    rest.every((term) => /^[\p{L}\p{N}-]+$/u.test(term.trim()) && !runtimeInstruction.test(term))
  );
}

function requiredKind(text: string, title: string, leaf: string) {
  if (/\[(?:execution|runtime)\]/iu.test(text) || /^\[(?:execution|runtime)\]/iu.test(title))
    return "execution";
  const task = leaf.replace(inspectionScope, "").trim();
  const headings = text.slice(0, text.length - leaf.length);
  if (runtimeInstruction.test(headings)) return "execution";
  if (compound.test(task)) return "execution";
  const scoped =
    inspectionScope.test(text) || inspectionScope.test(leaf) || inspectionScope.test(title);
  // A glossary topic can name a metric without requiring a measurement.
  const edit = documentEdit.exec(task);
  if (edit) {
    const rest = task.slice(edit[0].length).trim().replace(/\.$/u, "");
    if (!rest) return "inspection";
    if (/^to /iu.test(rest)) return explainsTerms(rest.slice(3)) ? "inspection" : "execution";
    // A location or target ("in the README", "for 1.4") keeps the edit static. Without
    // an inspection tag or docs scope, the target must itself be a document.
    const target = editTarget.exec(rest)?.[1];
    if (!target || /\band\b/iu.test(target) || runtimeInstruction.test(target)) return "execution";
    return scoped || documentTarget.test(target) ? "inspection" : "execution";
  }
  const subject = documentSubject.exec(task);
  if (subject)
    return explainsTerms(task.slice(subject[0].length).trim()) ? "inspection" : "execution";
  // Scope can qualify a static action, but never turns an unknown assertion
  // into an inspection. Evaluate every leaf independently of its siblings.
  if (!scoped) return "execution";
  if (explainsTerms(task)) return "inspection";
  if (/\band\b/iu.test(task) || runtimeInstruction.test(task)) return "execution";
  if (refactorAction.test(task)) return "inspection";
  if (!inspectionAction.test(task)) return "execution";
  // A title alone cannot authorize inspection of an arbitrary workflow.
  return inspectionScope.test(leaf) || staticTarget.test(task) ? "inspection" : "execution";
}

export function reviewCriteria(item: Brief) {
  const all: string[] = [];
  const selected: { text: string; leaf: string }[] = [];
  const path: { depth: number; label: string }[] = [];
  let acceptanceDepth = 0;
  // An empty section or leaf cannot safely be replaced by the title or a sibling.
  let awaitingContent = false;
  for (const raw of item.description.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line) continue;
    const heading = /^(#{1,6})(?:\s+|(?=acceptance\b))(.+)$/iu.exec(line);
    const label = (heading?.[2] ?? line).replace(/\s+#+$/u, "");
    const acceptance = /^acceptance(?: criteria)?\s*:?$/iu.test(label);
    if (heading && !acceptance && /^acceptance(?: criteria)?\s*:/iu.test(label)) return [];
    if (heading || acceptance) {
      const depth = heading?.[1]?.length ?? 1;
      if (awaitingContent && depth <= (path.at(-1)?.depth ?? acceptanceDepth)) return [];
      while (path.length && path[path.length - 1]!.depth >= depth) path.pop();
      if (depth <= acceptanceDepth) acceptanceDepth = 0;
      if (acceptance && !acceptanceDepth) acceptanceDepth = depth;
      if (acceptanceDepth) {
        if (depth > acceptanceDepth) path.push({ depth, label });
        awaitingContent = true;
      }
      continue;
    }
    const text = line.replace(/^(?:[-*+]\s+(?:\[[ xX]\]\s*)?|\d+[.)]\s+)/u, "").trim();
    if (acceptanceDepth) {
      if (!text || /^([-*+]|\d+[.)])$/u.test(text)) return [];
      // Bound expansion of long headings across many short checklist entries.
      if (selected.length >= VIBE_MAX_REVIEW_CHECKS) return [];
      selected.push({
        text: [...path.map((section) => section.label), text].join(" / "),
        leaf: text,
      });
      awaitingContent = false;
    }
    if (text) all.push(text);
  }
  if (awaitingContent) return [];
  if (!selected.length) {
    if (all.length > VIBE_MAX_REVIEW_CHECKS) return [];
    for (const text of all.length ? all : [item.title]) selected.push({ text, leaf: text });
  }
  return selected.map(({ text, leaf }, i) => ({
    id: `C${i + 1}`,
    text,
    required: requiredKind(text, item.title, leaf),
  }));
}

export function reviewRevision(item: Brief, review: Round) {
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        review.reviewId,
        review.reviewedCommit,
        review.workspaceFingerprint,
        item.title,
        item.description,
        review.targetGrade,
      ]),
    )
    .digest("hex")
    .slice(0, 24);
}

export function inspectCi(item: Brief, review: Round) {
  return readCi({
    project: item.projectId ?? "",
    commit: review.reviewedCommit,
    revision: reviewRevision(item, review),
  });
}

export function attachCi(
  item: Brief,
  review: Round,
  evidence: VibeReviewEvidence,
): VibeReviewEvidence {
  const { attestations: _discarded, ...submission } = evidence;
  const claims = submission.checks.filter((c) => c.source === "attested-ci");
  if (!claims.length) return submission;
  const report = inspectCi(item, review);
  if ("error" in report) return submission;
  const attestations = report.receipts
    .filter((r) => claims.some((c) => c.criterion === r.criterion && c.artifact === r.digest))
    .map(({ criterion, keySha256, envelope }) => ({ criterion, keySha256, envelope }));
  return { ...submission, attestations };
}

export function releaseBlockers(
  item: Brief,
  review: (Submission & Pick<VibeReviewRecord, "status">) | null,
  runner: RunnerGate = noRunnerGate,
) {
  if (review && !review.workspaceFingerprint && !review.reviewedCommit)
    return ["No verifiable revision. Inspect the folder and accept manually."];
  return review?.status === "passed"
    ? reviewBlockers(item, review, runner)
    : ["No passing review for this revision"];
}

const graphicsScope =
  /\b(?:2d|3d|aaa|sprites?|textures?|meshes|mesh|game art|game assets?|game props?|3d props?|asset inventory|visual fidelity|environment art|illustrations?|artwork|pixel art|graphic design|graphics|materials? art)\b/iu;
const improvement =
  /\b(?:improv\w*|redo|enhanc\w*|upgrad\w*|polish\w*|better|before\s*(?:and|\/)\s*after)\b/iu;
const key = (value: string) => value.trim().toLowerCase();
const missing = (value: string) =>
  /^(?:n\/?a|none|unknown|todo|skipped|unavailable|not (?:run|tested|verified|available)|pending|-+)?[.!]?$/iu.test(
    value.trim(),
  );

export function evidencePrompt(item: Brief, review: Round) {
  return [
    REVIEWER_POLICY,
    "Independently verify every acceptance check on this revision within the background review limits, including on re-review. Inspecting code, a queue acknowledgement, a mock or a builder report cannot prove a live workflow. Use status unavailable when required client or provider access is missing. Record exact reproduction steps, expected and observed results and a durable artifact path or log reference per criterion.",
    `Submit evidence.revision = ${reviewRevision(item, review)} and one evidence.checks entry per ID below. Use criterion (the listed ID, e.g. C1), source (${reviewChoices.source}), kind (${reviewChoices.checkKind}), status (${reviewChoices.status}), steps, result and artifact. Verify HEAD and the checkout before and after testing.`,
    "Only passed reviewer checks, runner checks citing a receipt Solla proved for this commit, or verified, eligible attested-ci passes count. Builder reports never count. Use source reviewer for your own checks.",
    "Reading files, diffs, logs or captures is inspection. A reviewer report cannot prove execution. A criterion marked [requires execution] passes only with a runner receipt or an attested-ci receipt, both with kind execution. Without one mark it unavailable and grade below target.",
    "For licensed CI, use vibe_ci_receipts to list receipts, then inspect each by criterion. Only for a verified matching pass without blockers use source attested-ci, kind execution, status passed, suite steps, counts as result and digest as artifact.",
    ...reviewCriteria(item).map(({ id, text, required }) => `${id} [requires ${required}] ${text}`),
    `Graphics require reviewer captures. Use kind ${reviewChoices.kind} and view scale ${reviewChoices.scale}. Require independent background captures of the reviewed revision. In evidence.graphics give run instructions, inventory every in-scope asset by unique name from the brief and project, and submit one piece per asset. Grade each piece and each view against the requested quality bar and record defects and retests in findings. Use distinct reviewer captures with paths for every view. For 3D include scene and close detail from multiple angles under varied lighting. For 2D enumerate relevant states and backgrounds and capture each combination at native and intended scene scale. For improvement claims set improvement true and include a matched baseline before for each capture, with identical framing, scale, state and lighting.`,
    "When vibe_verification lists runner commands, run them or reuse their receipts, then cite a passing receipt as source runner, kind execution, with artifact receipt:<id>. Solla checks the receipt itself; required runner commands block approval until one passed at this commit.",
    "Missing, stale, failed, skipped or unavailable verification or any below-target piece blocks approval. Submit a below-target grade with exact retest instructions if blocked. Never claim a check you could not perform.",
  ].join("\n");
}

/** A runner check names its receipt as `receipt:<id>` (or the bare id) in `artifact`. */
const receiptIdOf = (artifact: string) =>
  /^(?:receipt:)?([0-9a-f]{32})$/u.exec(artifact.trim())?.[1];

/**
 * What kind of problem a gate issue is. `evidence` is a verification gap the
 * code cannot fix (no receipt, unavailable check, missing attestation);
 * `finding` is a defect in the work; `grade` is a below-target grade, which
 * the other issues explain; `other` is anything else, such as stale evidence.
 */
export type ReviewIssueKind = "evidence" | "finding" | "grade" | "other";

export interface ReviewIssue {
  readonly text: string;
  readonly kind: ReviewIssueKind;
  /** Set when the gap is a runtime criterion that lacks Solla-attested execution. */
  readonly runtimeCriterion?: string;
  /** Set when the gap is a runner check required by the owner. */
  readonly runnerCheck?: true;
  /** Set when the issue is a grade's blocker or major findings about verification. */
  readonly fromFindings?: true;
}

const taggedLine = /\[(?:blocker|major)\]/iu;
// Wording that says proof is missing, not that the work is wrong. Naming a
// subsystem (runner, CI, receipts) is not enough: that can describe a defect.
const missingProof =
  /\b(?:unavailable|unverified|unattested|not (?:been )?(?:run|tested|verified|executed|attested)|could ?n[o']t (?:be )?(?:run|tested|verified|executed)|cannot (?:be )?(?:run|tested|verified|executed)|no (?:(?:passed|passing|runner|ci|attested(?:-ci)?) )*(?:receipts?|attestation|runtime proof|runner(?: or attested ci)?(?: path)?|attested ci)\b|missing (?:(?:runtime|runner|ci|solla-attested) )*(?:evidence|proof|receipts?|attestation|execution)|lacks? (?:solla-)?attested|requires solla-attested)/iu;

/**
 * A grade's findings split into entries: each starts at a severity tag and
 * keeps its continuation lines (such as retest steps). Text before the first
 * tag is an untagged entry.
 */
const findingEntries = (findings: string) => {
  const entries: { tag: string | null; text: string }[] = [];
  for (const line of findings.split(/\r?\n/u)) {
    const tag = /\[(blocker|major|nit)\]/iu.exec(line)?.[1]?.toLowerCase() ?? null;
    const last = entries.at(-1);
    if (tag !== null || !last) entries.push({ tag, text: line });
    else last.text += "\n" + line;
  }
  return entries.filter((entry) => entry.text.trim());
};

/**
 * Whether every blocker or major finding says only that proof is missing.
 * Untagged findings never qualify: the rubric requires a severity tag.
 */
const onlyMissingProof = (findings: string) => {
  const blocking = findingEntries(findings).filter(
    (entry) => entry.tag === "blocker" || entry.tag === "major",
  );
  return blocking.length > 0 && blocking.every((entry) => missingProof.test(entry.text));
};

/**
 * Why a review cannot approve its item yet. `runner` holds the receipts Solla
 * verified for the reviewed commit; a reviewer's text can never stand in for
 * one, and required runner checks block until they pass.
 */
export function reviewBlockers(
  item: Brief,
  review: Submission,
  runner: RunnerGate = noRunnerGate,
): string[] {
  return reviewIssues(item, review, runner).map((issue) => issue.text);
}

/** `reviewBlockers` with each issue classified. The texts are identical. */
export function reviewIssues(
  item: Brief,
  review: Submission,
  runner: RunnerGate = noRunnerGate,
): ReviewIssue[] {
  const evidence = review.evidence;
  const criteria = reviewCriteria(item);
  if (!criteria.length)
    return [
      {
        text: `Clarify empty or unparsed acceptance criteria and limit the brief to ${VIBE_MAX_REVIEW_CHECKS} checks before review`,
        kind: "other",
      },
    ];
  if (!evidence || evidence.revision !== reviewRevision(item, review)) {
    return [
      {
        text: `Missing or stale evidence for ${criteria.map((c) => c.id).join(", ")} at ${reviewRevision(item, review)}`,
        kind: "other",
      },
    ];
  }
  const issues: ReviewIssue[] = runner.blockers.map((text) => ({
    text,
    kind: "evidence",
    runnerCheck: true,
  }));
  if (!vibeReviewPasses(review.grades, review.targetGrade))
    issues.push({ text: "Discipline grades are missing or below target", kind: "grade" });
  const pending = new Map(criteria.map((c) => [c.id, c]));
  const ci = evidence.checks.some((c) => c.source === "attested-ci")
    ? inspectCi(item, review)
    : null;
  for (const check of evidence.checks) {
    const criterion = pending.get(check.criterion);
    if (!criterion) {
      issues.push({ text: "Unknown or duplicate criterion", kind: "other" });
      continue;
    }
    pending.delete(check.criterion);
    // A check the reviewer ran and saw fail is a defect in the work.
    const gap = (text: string, runtime = false): ReviewIssue =>
      check.status === "failed"
        ? { text, kind: "finding" }
        : runtime
          ? { text, kind: "evidence", runtimeCriterion: criterion.id }
          : { text, kind: "evidence" };
    // A receipt Solla proved for this commit is the other attested form of execution.
    if (check.source === "runner") {
      const receiptId = receiptIdOf(check.artifact);
      if (check.status !== "passed" || !receiptId || !runner.provenReceipts.has(receiptId))
        issues.push(
          gap(
            `${check.criterion} cites no runner receipt that passed at this commit (${check.status})`,
            criterion.required === "execution",
          ),
        );
      else if (check.kind !== "execution")
        issues.push(gap(`${check.criterion} requires kind execution for a runner receipt`));
      continue;
    }
    if (check.source === "attested-ci" && ci) {
      const block = (reason: string) =>
        issues.push(gap(check.criterion + " " + reason, criterion.required === "execution"));
      if ("error" in ci) {
        block(ci.error);
        continue;
      }
      const receipt = ci.receipts.find((r) => r.criterion === check.criterion);
      if (!receipt) {
        block("missing CI receipt for this criterion");
        continue;
      }
      if (receipt.blocker) {
        block(receipt.blocker);
        continue;
      }
      if (check.artifact !== receipt.digest) {
        block("CI receipt digest mismatch");
        continue;
      }
      const saved = evidence.attestations?.filter((r) => r.criterion === check.criterion);
      if (
        saved?.length !== 1 ||
        saved[0]?.envelope !== receipt.envelope ||
        saved[0].keySha256 !== receipt.keySha256
      ) {
        block("missing or changed CI provenance");
        continue;
      }
      if (check.kind !== "execution") block("requires kind execution for attested CI");
    } else if (criterion.required === "execution") {
      const reported =
        check.kind === "execution"
          ? "reviewer-reported execution is unverified"
          : "inspection alone is insufficient";
      issues.push(
        gap(
          `${criterion.id} requires Solla-attested execution for runtime proof (${reported})`,
          true,
        ),
      );
    } else if (check.kind === "execution") {
      issues.push(
        gap(`${criterion.id} reports unverified execution. Provide an independent inspection`),
      );
    }
    if (
      (check.source !== "reviewer" && check.source !== "attested-ci") ||
      check.status !== "passed" ||
      missing(check.steps) ||
      missing(check.result) ||
      missing(check.artifact)
    )
      issues.push(
        gap(
          `${check.criterion} needs an independent passing check with steps, result and artifact (${check.source}, ${check.status})`,
          criterion.required === "execution",
        ),
      );
  }
  for (const [id, { text }] of pending)
    issues.push({ text: `${id} has no result for ${text.slice(0, 100)}`, kind: "other" });
  for (const grade of review.grades)
    if (taggedLine.test(grade.findings))
      issues.push({
        text: `${grade.discipline} has unresolved findings`,
        ...(onlyMissingProof(grade.findings)
          ? { kind: "evidence" as const, fromFindings: true as const }
          : { kind: "finding" as const }),
      });
  const scope = [item.title, item.description, ...review.grades.map((g) => g.discipline)].join(
    "\n",
  );
  const graphics = evidence.graphics;
  if (!graphics) {
    if (graphicsScope.test(scope))
      issues.push({ text: "Inventory and independently capture all graphics", kind: "other" });
    return issues;
  }
  const expected = new Set(graphics.inventory.map(key));
  if (missing(graphics.run) || !expected.size || expected.size !== graphics.inventory.length)
    issues.push({ text: "Provide run steps and a unique asset inventory", kind: "other" });
  const listed = /^#{1,6}\s+(?:in-scope )?assets?\s*\n((?:[ \t]*[-*+] .+(?:\n|$))+)/imu.exec(
    item.description,
  )?.[1];
  for (const line of listed?.trim().split("\n") ?? []) expected.add(key(line.trim().slice(1)));
  for (const kind of ["2D", "3D"]) {
    if (
      new RegExp(`\\b${kind}\\b`, "iu").test(scope) &&
      !graphics.pieces.some((p) => p.kind === kind)
    )
      issues.push({ text: `Missing ${kind} coverage`, kind: "other" });
  }
  const compare = graphics.improvement || improvement.test(scope);
  for (const piece of graphics.pieces) {
    const problem = (reason: string) =>
      issues.push({ text: `${piece.asset} needs ${reason}`, kind: "other" });
    if (!expected.delete(key(piece.asset))) problem("one unique inventory entry");
    if (
      piece.status !== "passed" ||
      !vibeGradeMeetsTarget(piece.grade, review.targetGrade) ||
      missing(piece.findings)
    )
      problem(`retesting at ${review.targetGrade} or better (${piece.grade}, ${piece.status})`);
    const captures = new Set<string>();
    const baselines = new Set<string>();
    for (const view of piece.views) {
      if (!vibeGradeMeetsTarget(view.grade, review.targetGrade))
        problem(`${view.scale} at ${review.targetGrade} or better`);
      if (view.source !== "reviewer" || missing(view.capture) || captures.has(view.capture))
        problem(`a distinct reviewer ${view.scale} capture`);
      captures.add(view.capture);
      if (
        compare &&
        (!view.before ||
          missing(view.before) ||
          baselines.has(view.before) ||
          view.before === view.capture)
      )
        problem(`a matched before/after ${view.scale} pair`);
      if (view.before) baselines.add(view.before);
    }
    if (piece.kind === "3D") {
      const detail = piece.views.filter((v) => v.scale === "detail" && v.angle && v.lighting);
      if (!piece.views.some((v) => v.scale === "scene")) problem("a scene view");
      if (
        new Set(detail.map((v) => key(v.angle!))).size < 2 ||
        new Set(detail.map((v) => key(v.lighting!))).size < 2
      )
        problem("close detail from multiple angles and lighting setups");
    } else {
      if (!piece.states?.length || !piece.backgrounds?.length) problem("states and backgrounds");
      const pairs = new Set(
        piece.views.map((v) => JSON.stringify([v.state, v.background, v.scale])),
      );
      if ((piece.states?.length ?? 0) * (piece.backgrounds?.length ?? 0) * 2 > 128) {
        problem("smaller state groups");
        continue;
      }
      for (const state of piece.states ?? [])
        for (const background of piece.backgrounds ?? [])
          for (const scale of ["native", "intended"]) {
            if (!pairs.has(JSON.stringify([state, background, scale])))
              problem(`${scale} for ${state} on ${background}`);
          }
    }
  }
  for (const asset of expected) issues.push({ text: `${asset} is unreviewed`, kind: "other" });
  // Repeated texts collapse to their first occurrence.
  const seen = new Set<string>();
  return issues.filter((issue) => !seen.has(issue.text) && Boolean(seen.add(issue.text)));
}

/** Whether attested CI could ever produce a receipt for this review on this server. */
export function attestedCiAvailable(item: Brief, review: Round) {
  const report = inspectCi(item, review);
  return !("error" in report) || !report.error.startsWith("unsupported");
}

export interface VerificationGaps {
  /** Runtime criteria still lacking Solla-attested execution, e.g. `C2`. */
  readonly runtimeCriteria: ReadonlyArray<string>;
  /** Every gate issue, for the owner. */
  readonly issues: ReadonlyArray<string>;
  /** No runner or attested-CI path can close the remaining gaps on this host. */
  readonly unattestable: boolean;
}

/**
 * The remaining verification gaps when nothing else blocks the review: no
 * failed check, no code finding, no below-target grade for another reason and
 * nothing stale or missing. Null when any
 * blocker is something the Builder or the Reviewer could act on.
 */
export function verificationOnlyGaps(
  issues: ReadonlyArray<ReviewIssue>,
  review: Pick<Submission, "grades" | "targetGrade">,
  paths: { readonly runner: boolean; readonly ci: boolean },
): VerificationGaps | null {
  if (issues.some((issue) => issue.kind === "finding" || issue.kind === "other")) return null;
  // A below-target grade must be explained by verification alone, not by any other finding.
  if (
    review.grades.some(
      (grade) =>
        !vibeGradeMeetsTarget(grade.grade, review.targetGrade) && !onlyMissingProof(grade.findings),
    )
  )
    return null;
  const gaps = issues.filter((issue) => issue.kind === "evidence");
  if (!gaps.length) return null;
  const runtimeCriteria = [
    ...new Set(gaps.flatMap((issue) => (issue.runtimeCriterion ? [issue.runtimeCriterion] : []))),
  ];
  return {
    runtimeCriteria,
    issues: issues.map((issue) => issue.text),
    unattestable:
      !paths.runner &&
      !paths.ci &&
      runtimeCriteria.length + gaps.filter((issue) => issue.runnerCheck).length > 0 &&
      gaps.every((issue) => issue.runtimeCriterion || issue.runnerCheck || issue.fromFindings),
  };
}
