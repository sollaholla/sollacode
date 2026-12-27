import { readCi } from "./attestedCi.ts";
import { reviewChoices } from "./reviewSubmission.ts";
import { REVIEWER_POLICY } from "./reviewerPolicy.ts";
import * as NodeCrypto from "node:crypto";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import {
  VIBE_MAX_REVIEW_CHECKS,
  VIBE_OWNER_CRITERION_TEXT_MAX_LENGTH,
  type VibeItem,
  type VibeOwnerAttestation,
  type VibeOwnerCriterion,
  type VibeReview,
  type VibeReviewEvidence,
} from "@t3tools/contracts";
import { vibeGradeMeetsTarget, vibeReviewPasses } from "@t3tools/shared/vibe";
import type { VibeReviewRecord } from "../persistence/Services/VibeStore.ts";
import {
  noRunnerGate,
  type ProvenReceipt,
  type RunnerGate,
} from "./verification/VibeVerification.ts";

export const evidenceBytes = (evidence: VibeReviewEvidence) =>
  Buffer.byteLength(JSON.stringify(evidence));

type Brief = Pick<VibeItem, "title" | "description"> & { readonly projectId?: string };
type Round = Pick<
  VibeReviewRecord,
  "reviewId" | "reviewedCommit" | "workspaceFingerprint" | "targetGrade" | "fastMode"
>;
type Submission = Round & Pick<VibeReview, "grades" | "evidence">;

/**
 * Leading `[owner]` or `[owner-attested]` marker on the criterion line itself
 * (optionally combined with leading `[execution]`/`[runtime]`/`[inspection]`
 * tags in either order). Anchored to the start of `leaf` so quoting `` `[owner]` ``
 * in prose never classifies a criterion as `owner`.
 */
const ownerMarker =
  /^(?:\[(?:execution|runtime|inspection)\]\s*)*\[owner(?:-attested)?\](?=$|\s|[:-])/iu;
const executionMarker = /^(?:\[inspection\]\s*)*\[(?:execution|runtime)\](?=$|\s|[:-])/iu;
const inspectionMarker = /^\[inspection\](?=$|\s|[:-])/iu;

export type VibeCriterionKind = "standard" | "execution" | "inspection" | "owner";

function requiredKind(text: string, title: string, leaf: string): VibeCriterionKind {
  // Explicit bracket markers only — never guess requirements from English prose.
  // The owner marker wins over [execution]: no runner or CI receipt can satisfy it.
  if (ownerMarker.test(leaf)) return "owner";
  if (
    executionMarker.test(leaf) ||
    /\[(?:execution|runtime)\]/iu.test(text) ||
    /^\[(?:execution|runtime)\]/iu.test(title)
  ) {
    return "execution";
  }
  if (inspectionMarker.test(leaf) || /^\[inspection\]/iu.test(title)) {
    return "inspection";
  }
  return "standard";
}

/**
 * Above this line count, an unstructured brief with no `## Acceptance` heading is
 * treated as prose rather than a line-by-line checklist, falling back to the title
 * plus any explicit `[owner]` lines.
 */
const MAX_UNSTRUCTURED_CRITERIA = 32;

/**
 * Extracts review criteria from the item brief.
 *
 * Uses an explicit `## Acceptance` / `## Acceptance Criteria` section when present
 * (capped at `VIBE_MAX_REVIEW_CHECKS`); otherwise uses brief lines up to
 * `MAX_UNSTRUCTURED_CRITERIA` or falls back to the item title (preserving any
 * explicit `[owner]` lines) so valid long briefs never deadlock review.
 */
export function reviewCriteria(item: Brief) {
  return readCriteria(item).map(({ id, text, required }) => ({ id, text, required }));
}

/** The criteria, each with the line it stands on, without the headings above it. */
function readCriteria(item: Brief) {
  const all: { text: string; leaf: string }[] = [];
  const selected: { text: string; leaf: string }[] = [];
  const path: { depth: number; label: string }[] = [];
  let acceptanceDepth = 0;
  let fence: { char: "`" | "~"; length: number } | null = null;
  for (const raw of item.description.split(/\r?\n/u)) {
    const line = raw.trim();
    if (fence) {
      const close = /^(`{3,}|~{3,})\s*$/u.exec(line);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
        fence = null;
      }
      continue;
    }
    const open = /^(`{3,}|~{3,})(.*)$/u.exec(line);
    if (open) {
      const marker = open[1]!;
      const char = marker[0] as "`" | "~";
      // Backtick info strings cannot contain backticks (CommonMark fenced code block).
      if (char === "~" || !open[2]!.includes("`")) {
        fence = { char, length: marker.length };
        continue;
      }
    }
    if (!line) continue;
    const heading = /^(#{1,6})(?:\s+|(?=acceptance\b))(.+)$/iu.exec(line);
    const label = (heading?.[2] ?? line).replace(/\s+#+$/u, "");
    const acceptance = /^acceptance(?: criteria)?\s*:?$/iu.test(label);
    const inlineAcceptance = heading
      ? /^acceptance(?: criteria)?\s*:\s*(.+)$/iu.exec(label)?.[1]?.trim()
      : undefined;
    if (inlineAcceptance) {
      if (selected.length < VIBE_MAX_REVIEW_CHECKS) {
        selected.push({ text: inlineAcceptance, leaf: inlineAcceptance });
      }
      all.push({ text: inlineAcceptance, leaf: inlineAcceptance });
      continue;
    }
    if (heading || acceptance) {
      const depth = heading?.[1]?.length ?? 1;
      while (path.length && path[path.length - 1]!.depth >= depth) path.pop();
      if (depth <= acceptanceDepth) acceptanceDepth = 0;
      if (acceptance && !acceptanceDepth) acceptanceDepth = depth;
      if (acceptanceDepth && depth > acceptanceDepth) {
        path.push({ depth, label });
      }
      continue;
    }
    const text = line.replace(/^(?:[-*+]\s+(?:\[[ xX]\]\s*)?|\d+[.)]\s+)/u, "").trim();
    if (!text || /^([-*+]|\d+[.)])$/u.test(text)) continue;
    if (acceptanceDepth && selected.length < VIBE_MAX_REVIEW_CHECKS) {
      selected.push({
        text: [...path.map((section) => section.label), text].join(" / "),
        leaf: text,
      });
    }
    all.push({ text, leaf: text });
  }
  const resolved: { text: string; leaf: string }[] = [...selected];
  if (!resolved.length) {
    if (all.length > 0 && all.length <= MAX_UNSTRUCTURED_CRITERIA) {
      resolved.push(...all);
    } else {
      const title = item.title.trim() || "Complete the requested work";
      const explicitOwners = all.filter(({ leaf }) => ownerMarker.test(leaf));
      if (explicitOwners.length > 0) {
        resolved.push(...explicitOwners.slice(0, VIBE_MAX_REVIEW_CHECKS - 1));
      }
      if (resolved.length < VIBE_MAX_REVIEW_CHECKS) {
        resolved.unshift({ text: title, leaf: title });
      }
    }
  }
  return resolved.slice(0, VIBE_MAX_REVIEW_CHECKS).map(({ text, leaf }, i) => ({
    id: `C${i + 1}`,
    text,
    leaf,
    required: requiredKind(text, item.title, leaf),
  }));
}

const namedCriterion = (id: string, leaf: string, max: number) =>
  `${id} (${leaf.length > max ? `${leaf.slice(0, max - 1).trimEnd()}…` : leaf})`;

const CRITERION_NAME_MAX_LENGTH = 60;

/**
 * Puts the start of a criterion's text beside its id, for messages a person reads. Solla numbers
 * criteria by position, so the brief may call the same check something else.
 */
export function criterionNames(item: Brief) {
  const leaves = new Map(readCriteria(item).map(({ id, leaf }) => [id, leaf]));
  const name = (id: string) => {
    const leaf = leaves.get(id);
    return leaf === undefined ? id : namedCriterion(id, leaf, CRITERION_NAME_MAX_LENGTH);
  };
  return {
    name,
    /** Names only the id a line opens with: ids further on may be the author's own numbering. */
    lead: (line: string) => line.replace(/^C\d+(?=\s)/u, name),
    /** Names each id once, in a line Solla wrote itself. */
    all: (line: string) => {
      // This one quotes the criterion already.
      if (/^C\d+ has no result for /u.test(line)) return line;
      const named = new Set<string>();
      return line.replace(/\bC\d+(?=[\s,;]|$)/gu, (id) => {
        if (named.has(id)) return id;
        named.add(id);
        return name(id);
      });
    },
  };
}

/**
 * True when a passed review's proof only holds for its exact commit: `[owner]`
 * criteria, owner attestations, runner receipts or attested CI. A merge
 * resolution built on such a review gets a full review round instead of
 * skipping it, so that proof is produced again for the commit that lands.
 */
export function reviewProofBoundToCommit(
  item: Brief,
  review: Pick<VibeReview, "evidence">,
): boolean {
  if (reviewCriteria(item).some((criterion) => criterion.required === "owner")) return true;
  const evidence = review.evidence;
  if (!evidence) return false;
  return (
    (evidence.ownerAttestations?.length ?? 0) > 0 ||
    (evidence.attestations?.length ?? 0) > 0 ||
    evidence.checks.some((check) => check.source === "runner" || check.source === "attested-ci")
  );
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

/** Hash of a criterion's wording, so a reworded criterion needs attesting again. */
export const ownerCriterionDigest = (text: string) =>
  NodeCrypto.createHash("sha256").update(text).digest("hex");

/**
 * What an owner attestation is bound to: the reviewed commit, or the checkout
 * fingerprint for a folder item without Git. Null when neither is known.
 */
export const ownerAttestationCommit = (
  review: Pick<VibeReviewRecord, "reviewedCommit" | "workspaceFingerprint">,
) => review.reviewedCommit ?? review.workspaceFingerprint ?? null;

/** Whether an attestation still holds for this criterion on this reviewed revision. */
const attests = (
  attestation: VibeOwnerAttestation,
  criterion: { readonly id: string; readonly text: string },
  commit: string | null,
) =>
  commit !== null &&
  attestation.criterion === criterion.id &&
  attestation.commit === commit &&
  attestation.textSha256 === ownerCriterionDigest(criterion.text);

/**
 * The brief's `[owner]` criteria, each with the attestation that holds for the
 * review's commit, or null. A review on a new commit starts with none.
 */
export function ownerCriteriaStatus(
  item: Brief,
  review:
    | (Pick<VibeReviewRecord, "reviewedCommit" | "workspaceFingerprint"> & {
        readonly evidence?: VibeReviewEvidence | null;
      })
    | null,
): VibeOwnerCriterion[] {
  const commit = review ? ownerAttestationCommit(review) : null;
  const attestations = review?.evidence?.ownerAttestations ?? [];
  return reviewCriteria(item)
    .filter((criterion) => criterion.required === "owner")
    .map((criterion) => ({
      criterion: criterion.id,
      text: criterion.text.slice(0, VIBE_OWNER_CRITERION_TEXT_MAX_LENGTH),
      attestation: attestations.find((entry) => attests(entry, criterion, commit)) ?? null,
    }));
}

/** IDs of `[owner]` criteria still waiting for the owner on this review's commit. */
export const outstandingOwnerCriteria = (
  item: Brief,
  review: Parameters<typeof ownerCriteriaStatus>[1],
) =>
  ownerCriteriaStatus(item, review)
    .filter((entry) => entry.attestation === null)
    .map((entry) => entry.criterion);

/**
 * Attestations from earlier reviews that still hold for this review: same
 * commit and same criterion wording. Retrying review on an unchanged commit
 * keeps the owner's word. A new commit drops it.
 */
export function carriedOwnerAttestations(
  item: Brief,
  review: Pick<VibeReviewRecord, "reviewedCommit" | "workspaceFingerprint">,
  earlier: ReadonlyArray<{ readonly evidence?: VibeReviewEvidence | null }>,
): VibeOwnerAttestation[] {
  const commit = ownerAttestationCommit(review);
  const carried: VibeOwnerAttestation[] = [];
  for (const criterion of reviewCriteria(item)) {
    if (criterion.required !== "owner") continue;
    const match = earlier
      .flatMap((entry) => entry.evidence?.ownerAttestations ?? [])
      .findLast((entry) => attests(entry, criterion, commit));
    if (match) carried.push(match);
  }
  return carried;
}

/** The Needs-you message for a passed review waiting on owner attestation. */
export function ownerAttestationMessage(outstanding: ReadonlyArray<VibeOwnerCriterion>) {
  const named = outstanding
    .map(({ criterion, text }) => namedCriterion(criterion, text.split(" / ").at(-1) ?? text, 120))
    .join("; ");
  const tail =
    ". Attest each one from this item with what you ran and the result, or choose Send back to Builder or Accept as-is.";
  const room = 1500 - tail.length - 60;
  return `Review passed. Only owner-attested criteria remain: ${named.length > room ? `${named.slice(0, room - 1)}…` : named}${tail}`;
}

/**
 * A reviewer, runner or CI check cited against an `[owner]` criterion. Such a
 * check is refused whatever its status or grade: only the owner can attest.
 */
export function ownerCriterionCitations(
  item: Brief,
  evidence: Pick<VibeReviewEvidence, "checks"> | null | undefined,
): string[] {
  const owner = new Set(
    reviewCriteria(item)
      .filter((criterion) => criterion.required === "owner")
      .map((criterion) => criterion.id),
  );
  return (evidence?.checks ?? [])
    .filter((check) => owner.has(check.criterion))
    .map(
      (check) =>
        `${check.criterion} is an [owner] criterion. Only the owner can attest it, so a ${check.source} check cannot satisfy it. Leave it out of evidence.checks and the grades`,
    );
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
  // Only Solla attaches CI provenance and only the owner's client records an
  // owner attestation, so a submission can never carry either.
  const { attestations: _discarded, ownerAttestations: _owner, ...submission } = evidence;
  const claims = submission.checks.filter((c) => c.source === "attested-ci");
  if (!claims.length) return submission;
  const report = inspectCi(item, review);
  if ("error" in report) return submission;
  const attestations = report.receipts
    .filter((r) => claims.some((c) => c.criterion === r.criterion && c.artifact === r.digest))
    .map(({ criterion, keySha256, envelope }) => ({ criterion, keySha256, envelope }));
  return { ...submission, attestations };
}

/**
 * Why a reviewed item cannot be released. Outstanding `[owner]` criteria are
 * not listed here: a passed review only reaches Release after the scheduler
 * finds them attested, and Accept as-is is the owner's own override.
 */
export function releaseBlockers(
  item: Brief,
  review: (Submission & Pick<VibeReviewRecord, "status">) | null,
  runner: RunnerGate = noRunnerGate,
  hostPlatform: string = HostProcessPlatform.defaultValue(),
) {
  if (review && !review.workspaceFingerprint && !review.reviewedCommit)
    return ["No verifiable revision. Inspect the folder and accept manually."];
  return review?.status === "passed"
    ? reviewBlockers(item, review, runner, hostPlatform)
    : ["No passing review for this revision"];
}

const PLATFORM_LABELS: Record<string, string> = {
  win32: "Windows",
  darwin: "macOS",
  linux: "Linux",
};

const key = (value: string) => value.trim().toLowerCase();
const missing = (value: string) =>
  /^(?:n\/?a|none|unknown|todo|skipped|unavailable|not (?:run|tested|verified|available)|pending|-+)?[.!]?$/iu.test(
    value.trim(),
  );

/**
 * The severity tag a reviewer uses when a criterion's only gap is attested
 * proof that could not be produced on this host. The reviewer prompt and the
 * parser both use it, so they cannot drift. `[Major - verification only]` is
 * accepted too. The tag can never make anything pass: the cited check stays
 * unavailable and the gate still blocks.
 */
export const VERIFICATION_ONLY_TAG = "[Blocker - verification only]";

export function evidencePrompt(
  item: Brief,
  review: Round,
  hostPlatform: string = HostProcessPlatform.defaultValue(),
) {
  if (review.fastMode === true) return fastEvidencePrompt(item, review);
  const hostLabel = PLATFORM_LABELS[hostPlatform] ?? hostPlatform;
  return [
    REVIEWER_POLICY,
    "Independently verify every acceptance check on this revision in your own disposable review worktree (which is deleted automatically when the review completes — never modify the Builder's worktree or the main checkout). Inspecting code, a queue acknowledgement, a mock or a builder report cannot prove a live workflow. Use status unavailable when required client or provider access is missing. Record exact commands/reproduction steps, expected and observed results, and a durable artifact path, commit SHA, or log reference per criterion.",
    `Submit evidence.revision = ${reviewRevision(item, review)} and one evidence.checks entry per ID below. Use criterion (the listed ID, e.g. C1), source (${reviewChoices.source}), kind (${reviewChoices.checkKind}), status (${reviewChoices.status}), steps, result and artifact. Verify HEAD before testing.`,
    "Run tests, linters, builds, scripts, or remote/SSH checks directly via your shell in your disposable review worktree (or use vibe_verification / vibe_ci_receipts if listed or required by the repository). Builder reports never count (source builder is rejected). Use source reviewer for your own checks.",
    "Run each check once per revision, in one place: a check whose receipt you will cite belongs in vibe_verification alone, not in your shell as well. Repeat one only after a failure, a changed input or an unreliable result. The same check on the base branch is a different check.",
    "Run execution checks (kind execution) for any behavior, test, build, or runtime criterion; use kind inspection only for genuinely static criteria (docs, code structure, config or diff inspection). Criteria explicitly marked [requires execution] require kind execution (from reviewer, runner, or attested-ci).",
    'A conditional criterion whose trigger is absent from the reviewed change ("when touching X, do Y" and this change does not touch X) is satisfied by inspection: source reviewer, kind inspection, status passed, with the diff as artifact and a result stating the condition does not apply — do not run the unrelated suite or stage its inputs. This never applies to criteria marked [requires execution]. When the owner has explicitly waived a criterion for this item (in the brief or in owner steering above), record it as source reviewer, status waived, citing the owner\'s exact waiver in steps and result; never claim a waived or skipped check passed.',
    "For licensed CI, use vibe_ci_receipts to list receipts, then inspect each by criterion. Only for a verified matching pass without blockers use source attested-ci, kind execution, status passed, suite steps, counts as result and digest as artifact.",
    ...ownerPromptLines(item),
    ...reviewCriteria(item).map(({ id, text, required }) =>
      required === "owner"
        ? `${id} [awaiting owner attestation] ${text}`
        : required === "execution"
          ? `${id} [requires execution] ${text}`
          : `${id} ${text}`,
    ),
    "Visual and graphics verification: when the change actually affects UI layout, visual rendering, or 2D/3D art assets, independently capture and inspect the rendered output (including matched before/after comparisons for visual quality improvements) and cite the capture paths in evidence.checks (and optionally evidence.graphics). Do not fabricate graphics captures for non-visual code (such as memory management, physics, SLAM/navigation, shader compilation, or backend logic).",
    "When vibe_verification is enabled, run listed commands by commandId (or request checks directly with argv and the criteria they prove when ad-hoc verification is supported), set waitSeconds so the finished result comes back in the same call, reuse matching passed receipts, and cite each passing receipt as source runner, kind execution, with artifact receipt:<id>. A receipt counts only for the criteria its command is bound to: the owner's criteria for a listed command, or the criteria given with an argv run. Solla runs commands in an isolated checkout of the exact reviewed commit without touching the Builder's worktree; required runner commands block approval until one passed at this commit.",
    "Missing, stale, failed, skipped or unavailable verification blocks approval. Submit a below-target grade with exact retest instructions if blocked. Never claim a check you could not perform.",
    `When a criterion's only gap is proof that could not be produced here, mark its check unavailable and write the finding as \`${VERIFICATION_ONLY_TAG} C<n>: …\` followed by retest steps. Anything wrong in the work itself, including bugs in runner, CI or receipt code, stays a plain [Blocker] or [Major].`,
    `Unavailable-environment waiver (last resort; an explicit owner waiver above is a separate, independent case): if all code checks pass at or above target grade with zero code defects, zero failed checks, and every locally runnable check green, and a criterion genuinely requires an OS, physical device/hardware, or external environment unavailable from this host (${hostLabel}) with no reachable SSH host, runner, or attested CI, you may waive only that criterion with source reviewer, kind inspection, status waived (explaining in steps and result why execution is unavailable and citing the local verification results in artifact) and pass the review instead of blocking.`,
  ].join("\n");
}

/**
 * Evidence instructions for a round started in fast (expedited) mode. The
 * Reviewer judges the change statically: it still grades every discipline and
 * accounts for every criterion, but runs no tests, builds or visual captures.
 */
function fastEvidencePrompt(item: Brief, review: Round) {
  return [
    REVIEWER_POLICY,
    "Fast mode: the owner opted this item into fast (expedited) review. This overrides the instruction above to run tests, builds or other checks. Do not run tests, builds, browsers or visual captures, and do not ask for them. Review the change statically: read the diff and the surrounding code, trace the affected code paths, and judge whether each criterion is met.",
    "Grade every discipline as you would in a standard review: correctness, security, architecture, performance, accessibility, UX and code quality all count. Give concrete feedback on what you think is best. Do not fail the work for missing test runs or screenshots; grade the tests the change adds or should add by reading them.",
    `Submit evidence.revision = ${reviewRevision(item, review)} and one evidence.checks entry per ID below. Use criterion (the listed ID, e.g. C1), source reviewer, kind inspection, status passed when the code statically satisfies the criterion or failed when it does not, steps (what you inspected), result (what you concluded) and artifact (the file:line references you relied on).`,
    "Execution markers are relaxed in fast mode: static inspection satisfies a criterion marked [requires execution]. Never claim a test, build or check passed that you did not run.",
    ...ownerPromptLines(item),
    ...reviewCriteria(item).map(({ id, text, required }) =>
      required === "owner" ? `${id} [awaiting owner attestation] ${text}` : `${id} ${text}`,
    ),
  ].join("\n");
}

function ownerPromptLines(item: Brief) {
  const ids = reviewCriteria(item)
    .filter((criterion) => criterion.required === "owner")
    .map((criterion) => criterion.id);
  if (!ids.length) return [];
  return [
    `${ids.join(", ")} ${ids.length === 1 ? "is" : "are"} marked [awaiting owner attestation]. The owner verifies these personally and attests them from the item. Do not submit an evidence.checks entry for them: a reviewer, runner or attested-ci check cited against one is rejected. Leave them out of every grade, Testing included, and list them in your summary as awaiting owner attestation. Still review the code that implements them; defects in that code are ordinary findings.`,
  ];
}

/** A runner check names its receipt as `receipt:<id>` (or the bare id) in `artifact`. */
const receiptIdOf = (artifact: string) =>
  /^(?:receipt:)?([0-9a-f]{32})$/u.exec(artifact.trim())?.[1];

/** Why a proven receipt cannot stand for a criterion its command is not bound to. */
const runnerBindingMismatch = (criterion: string, receiptId: string, proven: ProvenReceipt) => {
  const source = proven.adHoc
    ? `ad-hoc runner check ${proven.commandId}`
    : `runner command ${proven.commandId}`;
  const scope = proven.criteria.length
    ? `which is bound to ${proven.criteria.join(", ")}, not ${criterion}`
    : proven.adHoc
      ? `which was run without criteria; rerun it with criteria including ${criterion}`
      : "which proves no criterion until the owner binds it in vibe-verification.json";
  return `${criterion} cites receipt ${receiptId} from ${source}, ${scope}`;
};

/**
 * Blockers that stand whatever the verification runner says, for a gate that
 * gave no answer: every cited receipt is taken at its word here, so this may
 * send a review back but never approves one.
 */
export function reviewBlockersWithoutRunner(item: Brief, review: Submission): string[] {
  const cited = new Map<string, ProvenReceipt>();
  for (const check of review.evidence?.checks ?? []) {
    const receiptId = check.source === "runner" ? receiptIdOf(check.artifact) : null;
    if (!receiptId) continue;
    const criteria = [...(cited.get(receiptId)?.criteria ?? []), check.criterion];
    cited.set(receiptId, { commandId: "unread", adHoc: false, criteria });
  }
  return reviewBlockers(item, review, { ...noRunnerGate, provenReceipts: cited });
}

/**
 * Why a review cannot approve its item yet.
 *
 * Enforces objective structural and owner invariants (revision binding, target
 * grades, `[owner]` criteria, configured `vibe-verification.json` runner gates,
 * cited runner/CI receipt provenance, independent non-builder checks, and
 * non-contradictory blocking findings) without brittle keyword heuristics that
 * override the Reviewer's judgment.
 */
export function reviewBlockers(
  item: Brief,
  review: Submission,
  runner: RunnerGate = noRunnerGate,
  _hostPlatform: string = HostProcessPlatform.defaultValue(),
): string[] {
  const evidence = review.evidence;
  const criteria = reviewCriteria(item);
  if (!criteria.length) {
    return [
      `Clarify empty or unparsed acceptance criteria and limit the brief to ${VIBE_MAX_REVIEW_CHECKS} checks before review`,
    ];
  }
  if (!evidence || evidence.revision !== reviewRevision(item, review)) {
    return [
      `Missing or stale evidence for ${criteria.length === 1 ? "the acceptance check" : `all ${criteria.length} acceptance checks`} at ${reviewRevision(item, review)}`,
    ];
  }
  // Fast rounds are reviewed statically, so required runner commands do not gate them.
  const fast = review.fastMode === true;
  const issues: string[] = [
    ...(fast ? [] : runner.blockers),
    ...ownerCriterionCitations(item, evidence),
  ];
  if (!vibeReviewPasses(review.grades, review.targetGrade))
    issues.push("Discipline grades are missing or below target");
  // The owner attests [owner] criteria from the item. They take no check here;
  // outstandingOwnerCriteria tracks them separately.
  const ownerIds = new Set(criteria.filter((c) => c.required === "owner").map((c) => c.id));
  const pending = new Map(criteria.filter((c) => !ownerIds.has(c.id)).map((c) => [c.id, c]));
  const ci = evidence.checks.some((c) => c.source === "attested-ci")
    ? inspectCi(item, review)
    : null;
  const hasWaivedChecks = evidence.checks.some((c) => c.status === "waived");
  const hasFailedChecks = evidence.checks.some((c) => c.status === "failed");
  const ciAvailableForWaiver = hasWaivedChecks ? attestedCiAvailableFor(item, review) : false;
  for (const check of evidence.checks) {
    if (ownerIds.has(check.criterion)) continue;
    const criterion = pending.get(check.criterion);
    if (!criterion) {
      issues.push("Unknown or duplicate criterion");
      continue;
    }
    pending.delete(check.criterion);
    if (check.status === "waived") {
      if (check.source !== "reviewer") {
        issues.push(`${check.criterion} waiver must come from reviewer`);
      } else if (ciAvailableForWaiver) {
        issues.push(
          `${check.criterion} cannot be waived while attested CI is available on this server`,
        );
      } else if (hasFailedChecks) {
        issues.push(`${check.criterion} cannot be waived while another check failed`);
      } else if (missing(check.steps) || missing(check.result) || missing(check.artifact)) {
        issues.push(
          `${check.criterion} waiver must document why execution is unavailable and cite local proof in steps, result and artifact`,
        );
      }
      continue;
    }
    // A receipt Solla proved for this commit is an attested form of execution.
    if (check.source === "runner") {
      const receiptId = receiptIdOf(check.artifact);
      const proven = receiptId ? runner.provenReceipts.get(receiptId) : undefined;
      if (check.status !== "passed" || !receiptId || !proven)
        issues.push(
          `${check.criterion} cites no runner receipt that passed at this commit (${check.status})`,
        );
      else if (check.kind !== "execution")
        issues.push(`${check.criterion} requires kind execution for a runner receipt`);
      else if (!proven.criteria.includes(check.criterion))
        issues.push(runnerBindingMismatch(check.criterion, receiptId, proven));
      continue;
    }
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
      if (check.kind !== "execution") block("requires kind execution for attested CI");
    } else if (criterion.required === "execution" && !fast) {
      if (check.source !== "reviewer" || check.kind !== "execution") {
        issues.push(
          `${criterion.id} requires independent execution proof (inspection alone is insufficient)`,
        );
      }
    }
    if (
      (check.source !== "reviewer" && check.source !== "attested-ci") ||
      check.status !== "passed" ||
      missing(check.steps) ||
      missing(check.result) ||
      missing(check.artifact)
    )
      issues.push(
        `${check.criterion} needs an independent passing check with steps, result and artifact (${check.source}, ${check.status})`,
      );
  }
  for (const [id, { text }] of pending)
    issues.push(`${id} has no result for ${text.slice(0, 100)}`);
  for (const grade of review.grades) {
    if (findingEntries(grade.findings).some((entry) => entry.blocking))
      issues.push(`${grade.discipline} has unresolved findings`);
  }
  const graphics = evidence.graphics;
  if (!graphics) {
    return [...new Set(issues)];
  }
  const expected = new Set(graphics.inventory.map(key));
  if (missing(graphics.run) || !expected.size || expected.size !== graphics.inventory.length)
    issues.push("Provide run steps and a unique asset inventory");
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
        graphics.improvement &&
        (!view.before ||
          missing(view.before) ||
          baselines.has(view.before) ||
          view.before === view.capture)
      )
        problem(`a matched before/after ${view.scale} pair`);
      if (view.before) baselines.add(view.before);
    }
  }
  for (const asset of expected) issues.push(`${asset} is unreviewed`);
  return [...new Set(issues)];
}

export interface VerificationOnlyStop {
  readonly kind: "unattestable-host" | "unchanged-commit";
  readonly criteriaIds: ReadonlyArray<string>;
  readonly message: string;
}

const sameReviewedRevision = (
  current: Pick<VibeReviewRecord, "reviewedCommit" | "workspaceFingerprint">,
  previous: Pick<VibeReviewRecord, "reviewedCommit" | "workspaceFingerprint">,
) => {
  if (current.reviewedCommit !== null && previous.reviewedCommit !== null) {
    return (
      current.reviewedCommit === previous.reviewedCommit &&
      (current.workspaceFingerprint === null ||
        previous.workspaceFingerprint === null ||
        current.workspaceFingerprint === previous.workspaceFingerprint)
    );
  }
  return (
    current.workspaceFingerprint !== null &&
    current.workspaceFingerprint === previous.workspaceFingerprint
  );
};

// A tag opens an entry only at the start of a line, after an optional bullet or number.
const findingTag = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?\[(blocker|major|nit)\b([^\]]*)\]/iu;
const verificationOnlySuffix = /^\s*[-–—:]\s*verification[- ]only\s*$/iu;
const criterionIds = /\bC[1-9]\d{0,2}\b/gu;

/**
 * A grade's findings split into entries: each starts at a severity tag and
 * keeps its continuation lines (such as retest steps). Text before the first
 * tag is an untagged entry.
 */
const findingEntries = (findings: string) => {
  const entries: { blocking: boolean; verificationOnly: boolean; text: string }[] = [];
  for (const line of findings.split(/\r?\n/u)) {
    const tag = findingTag.exec(line);
    const last = entries.at(-1);
    if (tag || !last) {
      const severity = tag?.[1]?.toLowerCase();
      entries.push({
        blocking: severity === "blocker" || severity === "major",
        verificationOnly: tag !== null && verificationOnlySuffix.test(tag[2] ?? ""),
        text: line,
      });
    } else last.text += "\n" + line;
  }
  return entries.filter((entry) => entry.text.trim());
};

/**
 * Whether a below-target grade reports anything other than missing attested
 * proof. It does unless every blocker or major entry carries the
 * verification-only tag and cites only criteria whose execution proof is
 * unavailable. Untagged prose, a tag without a criterion, or a below-target
 * grade with no blocker or major entry all count as defects.
 */
const hasCodeDefectFinding = (
  grades: VibeReview["grades"],
  targetGrade: VibeReview["targetGrade"],
  unattestedIds: ReadonlySet<string>,
) =>
  grades.some((entry) => {
    if (vibeGradeMeetsTarget(entry.grade, targetGrade)) return false;
    const blocking = findingEntries(entry.findings).filter((finding) => finding.blocking);
    return (
      blocking.length === 0 ||
      blocking.some((finding) => {
        if (!finding.verificationOnly) return true;
        const cited = finding.text.match(criterionIds) ?? [];
        return cited.length === 0 || cited.some((id) => !unattestedIds.has(id));
      })
    );
  });

/**
 * Whether attested CI could ever produce a receipt for this review on this
 * server. A missing or failed bundle on a configured server is still a path.
 */
export function attestedCiAvailableFor(item: Brief, review: Round): boolean {
  const report = inspectCi(item, review);
  return !("error" in report) || !report.error.startsWith("unsupported");
}

const OWNER_OPTIONS =
  "Accept the work manually, supply owner-side evidence, or review it on a host with a verification runner or attested CI. Retry starts another round.";

/**
 * Detects failed reviews that cannot be fixed by another Builder/Reviewer loop:
 * 1) Unchanged reviewed commit/fingerprint with zero failed checks (only
 *    unavailable/skipped verification evidence or verification-only findings).
 * 2) Unattestable host: criteria marked unavailable while neither the
 *    verification runner nor attested CI is available, and no code defects remain.
 */
export function classifyVerificationOnlyFailure(input: {
  readonly item: Brief;
  readonly review: Submission;
  readonly previousFailed: Pick<VibeReviewRecord, "reviewedCommit" | "workspaceFingerprint"> | null;
  readonly attestationAvailable: boolean;
}): VerificationOnlyStop | null {
  const { item, review, previousFailed, attestationAvailable } = input;
  const criteria = reviewCriteria(item);
  const verifiableIds = new Set(
    criteria.filter((criterion) => criterion.required !== "owner").map((c) => c.id),
  );
  const checks = review.evidence?.checks ?? [];
  if (checks.some((check) => check.status === "failed")) return null;

  const unavailableIds = checks
    .filter(
      (check) =>
        verifiableIds.has(check.criterion) &&
        (check.status === "unavailable" || check.status === "skipped"),
    )
    .map((check) => check.criterion);
  const missingIds = criteria
    .filter(
      (criterion) =>
        criterion.required !== "owner" &&
        !checks.some(
          (check) =>
            check.criterion === criterion.id &&
            (check.status === "passed" || check.status === "waived"),
        ),
    )
    .map((criterion) => criterion.id);
  const unresolvedIds = [...new Set(unavailableIds.length ? unavailableIds : missingIds)];

  const unchanged = previousFailed !== null && sameReviewedRevision(review, previousFailed);
  const codeDefects = hasCodeDefectFinding(
    review.grades,
    review.targetGrade,
    new Set(unavailableIds),
  );
  const names = criterionNames(item);
  const criteriaLabel =
    unresolvedIds.length > 0 ? unresolvedIds.map(names.name).join(", ") : "runtime criteria";

  if (!attestationAvailable && unavailableIds.length > 0 && !codeDefects) {
    return {
      kind: "unattestable-host",
      criteriaIds: unresolvedIds,
      message:
        `Review stopped: ${criteriaLabel} require execution proof, but neither the verification runner nor attested CI is available on this host. ` +
        OWNER_OPTIONS,
    };
  }

  if (unchanged && !codeDefects && unavailableIds.length > 0) {
    return {
      kind: "unchanged-commit",
      criteriaIds: unresolvedIds,
      message:
        `Review stopped: commit is unchanged since the previous round and only verification findings remain (${criteriaLabel}). ` +
        OWNER_OPTIONS,
    };
  }

  return null;
}
