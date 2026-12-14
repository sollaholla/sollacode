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

export function reviewCriteria(item: Brief) {
  const all: string[] = [];
  const selected: string[] = [];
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
      selected.push([...path.map((section) => section.label), text].join(" / "));
      awaitingContent = false;
    }
    if (text) all.push(text);
  }
  if (awaitingContent) return [];
  const criteria = selected.length ? selected : all;
  if (criteria.length > VIBE_MAX_REVIEW_CHECKS) return [];
  return (criteria.length ? criteria : [item.title]).map((text, i) => ({ id: `C${i + 1}`, text }));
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
    `Submit evidence.revision = ${reviewRevision(item, review)} and one evidence.checks entry per ID below. Use criterion (the listed ID, e.g. C1), source (${reviewChoices.source}), status (${reviewChoices.status}), steps, result and artifact. Verify HEAD and the checkout before and after testing.`,
    "Only passed reviewer checks, runner checks citing a receipt Solla proved for this commit, or verified, eligible attested-ci passes count. Builder reports never count. Use source reviewer for your own checks.",
    "For licensed CI, use vibe_ci_receipts to list receipts, then inspect each by criterion. Only for a verified matching pass without blockers use source attested-ci, status passed, suite steps, counts as result and digest as artifact.",
    ...reviewCriteria(item).map(({ id, text }) => `${id} ${text}`),
    `Graphics require reviewer captures. Use kind ${reviewChoices.kind} and view scale ${reviewChoices.scale}. Require independent background captures of the reviewed revision. In evidence.graphics give run instructions, inventory every in-scope asset by unique name from the brief and project, and submit one piece per asset. Grade each piece and each view against the requested quality bar and record defects and retests in findings. Use distinct reviewer captures with paths for every view. For 3D include scene and close detail from multiple angles under varied lighting. For 2D enumerate relevant states and backgrounds and capture each combination at native and intended scene scale. For improvement claims set improvement true and include a matched baseline before for each capture, with identical framing, scale, state and lighting.`,
    "When vibe_verification lists runner commands, run them or reuse their receipts, then cite a passing receipt as source runner with artifact receipt:<id>. Solla checks the receipt itself; required runner commands block approval until one passed at this commit.",
    "Missing, stale, failed, skipped or unavailable verification or any below-target piece blocks approval. Submit a below-target grade with exact retest instructions if blocked. Never claim a check you could not perform.",
  ].join("\n");
}

/** A runner check names its receipt as `receipt:<id>` (or the bare id) in `artifact`. */
const receiptIdOf = (artifact: string) =>
  /^(?:receipt:)?([0-9a-f]{32})$/u.exec(artifact.trim())?.[1];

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
  const evidence = review.evidence;
  const criteria = reviewCriteria(item);
  if (!criteria.length)
    return [
      `Clarify empty or unparsed acceptance criteria and limit the brief to ${VIBE_MAX_REVIEW_CHECKS} checks before review`,
    ];
  if (!evidence || evidence.revision !== reviewRevision(item, review)) {
    return [
      `Missing or stale evidence for ${criteria.map((c) => c.id).join(", ")} at ${reviewRevision(item, review)}`,
    ];
  }
  const issues: string[] = [...runner.blockers];
  if (!vibeReviewPasses(review.grades, review.targetGrade))
    issues.push("Discipline grades are missing or below target");
  const pending = new Map(criteria.map((c) => [c.id, c.text]));
  const ci = evidence.checks.some((c) => c.source === "attested-ci")
    ? inspectCi(item, review)
    : null;
  for (const check of evidence.checks) {
    if (!pending.delete(check.criterion))
      issues.push(`Unknown or duplicate criterion ${check.criterion}`);
    if (check.source === "attested-ci" && ci) {
      const block = (reason: string) => issues.push(check.criterion + " " + reason);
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
    }
    if (check.source === "runner") {
      const receiptId = receiptIdOf(check.artifact);
      if (check.status !== "passed" || !receiptId || !runner.provenReceipts.has(receiptId))
        issues.push(
          `${check.criterion} cites no runner receipt that passed at this commit (${check.status})`,
        );
      continue;
    }
    if (
      (check.source !== "reviewer" && check.source !== "attested-ci") ||
      check.status !== "passed" ||
      missing(check.steps) ||
      missing(check.result) ||
      missing(check.artifact)
    )
      issues.push(
        `${check.criterion} needs an independent passing run with steps, result and artifact (${check.source}, ${check.status})`,
      );
  }
  for (const [id, text] of pending) issues.push(`${id} has no result for ${text.slice(0, 100)}`);
  for (const grade of review.grades)
    if (/\[(?:blocker|major)\]/iu.test(grade.findings))
      issues.push(`${grade.discipline} has unresolved findings`);
  const scope = [item.title, item.description, ...review.grades.map((g) => g.discipline)].join(
    "\n",
  );
  const graphics = evidence.graphics;
  if (!graphics) {
    if (graphicsScope.test(scope)) issues.push("Inventory and independently capture all graphics");
    return issues;
  }
  const expected = new Set(graphics.inventory.map(key));
  if (missing(graphics.run) || !expected.size || expected.size !== graphics.inventory.length)
    issues.push("Provide run steps and a unique asset inventory");
  const listed = /^#{1,6}\s+(?:in-scope )?assets?\s*\n((?:[ \t]*[-*+] .+(?:\n|$))+)/imu.exec(
    item.description,
  )?.[1];
  for (const line of listed?.trim().split("\n") ?? []) expected.add(key(line.trim().slice(1)));
  for (const kind of ["2D", "3D"]) {
    if (
      new RegExp(`\\b${kind}\\b`, "iu").test(scope) &&
      !graphics.pieces.some((p) => p.kind === kind)
    )
      issues.push(`Missing ${kind} coverage`);
  }
  const compare = graphics.improvement || improvement.test(scope);
  for (const piece of graphics.pieces) {
    const problem = (reason: string) => issues.push(`${piece.asset} needs ${reason}`);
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
  for (const asset of expected) issues.push(`${asset} is unreviewed`);
  return [...new Set(issues)];
}
