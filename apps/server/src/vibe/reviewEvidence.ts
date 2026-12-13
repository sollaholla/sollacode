import * as NodeCrypto from "node:crypto";
import type { VibeItem, VibeReview, VibeReviewEvidence } from "@t3tools/contracts";
import { vibeGradeMeetsTarget, vibeReviewPasses } from "@t3tools/shared/vibe";
import type { VibeReviewRecord } from "../persistence/Services/VibeStore.ts";

export const evidenceBytes = (evidence: VibeReviewEvidence) =>
  Buffer.byteLength(JSON.stringify(evidence));

type Brief = Pick<VibeItem, "title" | "description">;
type Round = Pick<
  VibeReviewRecord,
  "reviewId" | "reviewedCommit" | "workspaceFingerprint" | "targetGrade"
>;
type Submission = Round & Pick<VibeReview, "grades" | "evidence">;

export function reviewCriteria(item: Brief) {
  const lines = item.description.split(/\r?\n/u);
  const start = lines.findIndex((line) =>
    /^\s*#*\s*acceptance(?: criteria)?\s*:?\s*$/iu.test(line),
  );
  const criteria: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*#/u.test(line)) {
      if (start >= 0 && /^\s*#{1,2}\s/u.test(line)) break;
      continue;
    }
    const text = line.replace(/^\s*(?:[-*+]\s+(?:\[[ xX]\]\s*)?|\d+[.)]\s+)/u, "").trim();
    if (text) criteria.push(text);
  }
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

export function releaseBlockers(item: Brief, review: VibeReviewRecord | null) {
  return review?.status === "passed"
    ? reviewBlockers(item, review)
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
    "Independently run every acceptance check again on this checkout, including on re-review. Inspecting code, a queue acknowledgement, a mock or a builder report cannot prove a live workflow. Exercise each requested client, provider and state. Record exact reproduction steps, expected and observed results and a durable artifact path or log reference per criterion.",
    `Submit evidence.revision = ${reviewRevision(item, review)} and evidence.checks with criterion IDs below, source reviewer, status, steps, result and artifact. Verify HEAD and the checkout before and after testing.`,
    ...reviewCriteria(item).map(({ id, text }) => `${id} ${text}`),
    "For graphics, independently run and capture the reviewed revision. In evidence.graphics give run instructions, inventory every in-scope asset by unique name from the brief and project, and submit one piece per asset. Grade each piece and each view against the requested quality bar and record defects and retests in findings. Use distinct reviewer captures with paths for every view. For 3D include scene and close detail from multiple angles under varied lighting. For 2D enumerate relevant states and backgrounds and capture each combination at native and intended scene scale. For improvement claims set improvement true and include a matched baseline before for each capture, with identical framing, scale, state and lighting.",
    "Missing, stale, failed, skipped or unavailable verification or any below-target piece blocks approval. Submit a below-target grade with exact retest instructions if blocked. Never claim a check you could not perform.",
  ].join("\n");
}

export function reviewBlockers(item: Brief, review: Submission): string[] {
  const evidence = review.evidence;
  const criteria = reviewCriteria(item);
  if (!evidence || evidence.revision !== reviewRevision(item, review)) {
    return [
      `Missing or stale evidence for ${criteria.map((c) => c.id).join(", ")} at ${reviewRevision(item, review)}`,
    ];
  }
  const issues: string[] = [];
  if (!vibeReviewPasses(review.grades, review.targetGrade))
    issues.push("Discipline grades are missing or below target");
  const pending = new Map(criteria.map((c) => [c.id, c.text]));
  for (const check of evidence.checks) {
    if (!pending.delete(check.criterion))
      issues.push(`Unknown or duplicate criterion ${check.criterion}`);
    if (
      check.source !== "reviewer" ||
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
