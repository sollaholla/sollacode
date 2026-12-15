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

/**
 * Leading `[owner]` or `[owner-attested]` marker on the criterion line itself
 * (optionally combined with leading `[execution]`/`[runtime]`/`[inspection]`
 * tags in either order). Anchored to the start of `leaf` so quoting `` `[owner]` ``
 * in prose never classifies a criterion as `owner`.
 */
const ownerMarker =
  /^(?:\[(?:execution|runtime|inspection)\]\s*)*\[owner(?:-attested)?\](?=$|\s|[:-])/iu;

export type VibeCriterionKind = "execution" | "inspection" | "owner";

function requiredKind(text: string, title: string, leaf: string): VibeCriterionKind {
  // The owner marker wins over [execution]: no runner or CI receipt can satisfy it.
  if (ownerMarker.test(leaf)) return "owner";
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
    .map(({ criterion, text }) => {
      const leaf = text.split(" / ").at(-1) ?? text;
      return `${criterion} (${leaf.length > 120 ? `${leaf.slice(0, 119)}…` : leaf})`;
    })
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

type HostPlatformFamily = "win32" | "darwin" | "linux";

const PLATFORM_LABELS: Record<HostPlatformFamily, string> = {
  win32: "Windows",
  darwin: "macOS",
  linux: "Linux",
};

const PLATFORM_PATTERNS: Record<HostPlatformFamily, RegExp> = {
  win32:
    /\b(?:windows(?:\s+(?:10|11|server|host|box|machine|runner|ci|only|native|wrapper|job|path|paths|long\s+paths?|tests?))?|win32|msbuild|powershell|pwsh\.exe|cmd\.exe|ntfs|max_path|ftk1011|nsis|winget|winrt|mxc|createprocessw|openjobobject|jobobject)\b/iu,
  darwin:
    /\b(?:macos|mac\s+os|os\s+x|darwin|xcode|xcodebuild|ios\s+simulator|simctl|cocoa|appkit|coreaudio|metal\s+shader|apple\s+silicon|seatbelt)\b/iu,
  linux:
    /\b(?:linux(?:\s+(?:only|host|server|runner|ci|native|kernel|sandbox))?|systemd|cgroups?|bubblewrap|bwrap|landlock|appimage|ubuntu|debian|fedora|rhel)\b/iu,
};

const HOST_RUNNABLE_STATIC_OR_UNIT =
  /\b(?:lint|oxlint|eslint|fmt|format(?:ting)?|prettier|typecheck|tsc|tsgo|public[- ]safety|unit tests?)\b/iu;

function normalizePlatformFamily(platform: string): HostPlatformFamily | null {
  if (platform === "win32" || platform === "darwin" || platform === "linux") return platform;
  return null;
}

function mentionedPlatforms(text: string): HostPlatformFamily[] {
  const found: HostPlatformFamily[] = [];
  for (const family of ["win32", "darwin", "linux"] as const) {
    if (PLATFORM_PATTERNS[family].test(text)) found.push(family);
  }
  return found;
}

/**
 * Returns foreign OS platform(s) that a criterion requires executing on when
 * that OS differs from `hostPlatform`. Returns empty whenever the criterion
 * targets the current host OS or is a generic host-runnable static/unit check.
 */
export function requiredForeignPlatforms(
  criterionText: string,
  item: Brief,
  hostPlatform: string = HostProcessPlatform.defaultValue(),
): HostPlatformFamily[] {
  const host = normalizePlatformFamily(hostPlatform);
  if (!host) return [];
  const direct = mentionedPlatforms(criterionText);
  const directForeign = direct.filter((family) => family !== host);
  if (directForeign.length > 0) return directForeign;
  if (direct.includes(host)) return [];
  if (HOST_RUNNABLE_STATIC_OR_UNIT.test(criterionText)) return [];
  const titlePlatforms = mentionedPlatforms(item.title);
  const titleForeign = titlePlatforms.filter((family) => family !== host);
  if (titleForeign.length > 0) return titleForeign;
  const descPlatforms = mentionedPlatforms(item.description);
  const descForeign = descPlatforms.filter((family) => family !== host);
  if (descForeign.length > 0 && !descPlatforms.includes(host) && !titlePlatforms.includes(host)) {
    return descForeign;
  }
  return [];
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
  const hostFamily = normalizePlatformFamily(hostPlatform);
  const hostLabel = hostFamily ? PLATFORM_LABELS[hostFamily] : hostPlatform;
  return [
    REVIEWER_POLICY,
    "Independently verify every acceptance check on this revision within the background review limits, including on re-review. Inspecting code, a queue acknowledgement, a mock or a builder report cannot prove a live workflow. Use status unavailable when required client or provider access is missing. Record exact reproduction steps, expected and observed results and a durable artifact path or log reference per criterion.",
    `Submit evidence.revision = ${reviewRevision(item, review)} and one evidence.checks entry per ID below. Use criterion (the listed ID, e.g. C1), source (${reviewChoices.source}), kind (${reviewChoices.checkKind}), status (${reviewChoices.status}), steps, result and artifact. Verify HEAD and the checkout before and after testing.`,
    "Only passed reviewer checks, runner checks citing a receipt Solla proved for this commit, or verified, eligible attested-ci passes count. Builder reports never count. Use source reviewer for your own checks.",
    "Reading files, diffs, logs or captures is inspection. A reviewer report cannot prove execution. A criterion marked [requires execution] passes only with a runner receipt or an attested-ci receipt, both with kind execution. Without one mark it unavailable and grade below target.",
    "For licensed CI, use vibe_ci_receipts to list receipts, then inspect each by criterion. Only for a verified matching pass without blockers use source attested-ci, kind execution, status passed, suite steps, counts as result and digest as artifact.",
    ...ownerPromptLines(item),
    ...reviewCriteria(item).map(({ id, text, required }) =>
      required === "owner"
        ? `${id} [awaiting owner attestation] ${text}`
        : `${id} [requires ${required}] ${text}`,
    ),
    `Graphics require reviewer captures. Use kind ${reviewChoices.kind} and view scale ${reviewChoices.scale}. Require independent background captures of the reviewed revision. In evidence.graphics give run instructions, inventory every in-scope asset by unique name from the brief and project, and submit one piece per asset. Grade each piece and each view against the requested quality bar and record defects and retests in findings. Use distinct reviewer captures with paths for every view. For 3D include scene and close detail from multiple angles under varied lighting. For 2D enumerate relevant states and backgrounds and capture each combination at native and intended scene scale. For improvement claims set improvement true and include a matched baseline before for each capture, with identical framing, scale, state and lighting.`,
    "When vibe_verification is enabled, run listed commands by commandId (or request checks directly with argv and the criteria they prove when ad-hoc verification is supported), reuse matching passed receipts, and cite each passing receipt as source runner, kind execution, with artifact receipt:<id>. A receipt counts only for the criteria its command is bound to: the owner's criteria for a listed command, or the criteria given with an argv run. Solla runs commands in an isolated checkout of the exact reviewed commit without touching the Builder's worktree; required runner commands block approval until one passed at this commit.",
    "Missing, stale, failed, skipped or unavailable verification or any below-target piece blocks approval. Submit a below-target grade with exact retest instructions if blocked. Never claim a check you could not perform.",
    `When a criterion's only gap is attested proof that could not be produced here, mark its check unavailable and write the finding as \`${VERIFICATION_ONLY_TAG} C<n>: …\` followed by retest steps. Anything wrong in the work itself, including bugs in runner, CI or receipt code, stays a plain [Blocker] or [Major].`,
    `Cross-platform veto (last resort): if all code checks pass at or above target grade with zero code defects, zero failed checks, and every runnable local vibe_verification check green (at least one passed local runner receipt when vibe_verification is available), and an execution criterion genuinely requires a different OS than this host (${hostLabel}) with no cross-platform runner, remote SSH host, or attested CI available, you may waive only that cross-platform criterion with source reviewer, kind inspection, status waived (explaining in steps and result why cross-platform execution is unavailable and citing the local runner receipts or static proof in artifact) and pass the review instead of blocking.`,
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
 * Why a review cannot approve its item yet. `runner` holds the receipts Solla
 * verified for the reviewed commit; a reviewer's text can never stand in for
 * one, and required runner checks block until they pass. `[owner]` criteria
 * need no check and refuse any check cited against them; whether the owner
 * attested them is `outstandingOwnerCriteria`'s concern.
 */
export function reviewBlockers(
  item: Brief,
  review: Submission,
  runner: RunnerGate = noRunnerGate,
  hostPlatform: string = HostProcessPlatform.defaultValue(),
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
  const issues: string[] = [...runner.blockers, ...ownerCriterionCitations(item, evidence)];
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
  const hostFamily = normalizePlatformFamily(hostPlatform);
  const hostLabel = hostFamily ? PLATFORM_LABELS[hostFamily] : hostPlatform;
  for (const check of evidence.checks) {
    if (ownerIds.has(check.criterion)) continue;
    const criterion = pending.get(check.criterion);
    if (!criterion) {
      issues.push("Unknown or duplicate criterion");
      continue;
    }
    pending.delete(check.criterion);
    if (check.status === "waived") {
      const foreign = requiredForeignPlatforms(criterion.text, item, hostPlatform);
      if (check.source !== "reviewer") {
        issues.push(`${check.criterion} cross-platform waiver must come from reviewer`);
      } else if (criterion.required !== "execution") {
        issues.push(
          `${check.criterion} is a non-execution (${criterion.required}) criterion and cannot use a cross-platform waiver`,
        );
      } else if (foreign.length === 0) {
        issues.push(
          `${check.criterion} cannot be waived on ${hostLabel}: criterion does not require an unavailable foreign OS`,
        );
      } else if (ciAvailableForWaiver) {
        issues.push(
          `${check.criterion} cannot be waived while attested CI is available on this server`,
        );
      } else if (hasFailedChecks) {
        issues.push(`${check.criterion} cannot be waived while another check failed`);
      } else if (runner.available === true && runner.provenReceipts.size === 0) {
        issues.push(
          `${check.criterion} cannot be waived before running available local checks via vibe_verification`,
        );
      } else if (missing(check.steps) || missing(check.result) || missing(check.artifact)) {
        issues.push(
          `${check.criterion} cross-platform waiver must document why execution is unavailable and cite local proof in steps, result and artifact`,
        );
      }
      continue;
    }
    // A receipt Solla proved for this commit is the other attested form of execution.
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
    } else if (criterion.required === "execution") {
      const reported =
        check.kind === "execution"
          ? "reviewer-reported execution is unverified"
          : "inspection alone is insufficient";
      issues.push(
        `${criterion.id} requires Solla-attested execution for runtime proof (${reported})`,
      );
    } else if (check.kind === "execution") {
      issues.push(
        `${criterion.id} reports unverified execution. Provide an independent inspection`,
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
        `${check.criterion} needs an independent passing check with steps, result and artifact (${check.source}, ${check.status})`,
      );
  }
  for (const [id, { text }] of pending)
    issues.push(`${id} has no result for ${text.slice(0, 100)}`);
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
 *    unavailable/unverified execution evidence or verification-only findings).
 * 2) Unattestable host: execution criteria marked unavailable while neither
 *    the verification runner nor attested CI is available, and no code defects remain.
 */
export function classifyVerificationOnlyFailure(input: {
  readonly item: Brief;
  readonly review: Submission;
  readonly previousFailed: Pick<VibeReviewRecord, "reviewedCommit" | "workspaceFingerprint"> | null;
  readonly attestationAvailable: boolean;
}): VerificationOnlyStop | null {
  const { item, review, previousFailed, attestationAvailable } = input;
  const criteria = reviewCriteria(item);
  const executionIds = new Set(
    criteria.filter((criterion) => criterion.required === "execution").map((c) => c.id),
  );
  const checks = review.evidence?.checks ?? [];
  if (checks.some((check) => check.status === "failed")) return null;

  const unavailableExecutionIds = checks
    .filter(
      (check) =>
        executionIds.has(check.criterion) &&
        (check.status === "unavailable" ||
          check.status === "skipped" ||
          (check.source === "reviewer" && check.kind === "execution")),
    )
    .map((check) => check.criterion);
  const missingExecutionIds = criteria
    .filter(
      (criterion) =>
        criterion.required === "execution" &&
        !checks.some((check) => check.criterion === criterion.id && check.status === "passed"),
    )
    .map((criterion) => criterion.id);
  const unresolvedIds = [
    ...new Set(unavailableExecutionIds.length ? unavailableExecutionIds : missingExecutionIds),
  ];

  const unchanged = previousFailed !== null && sameReviewedRevision(review, previousFailed);
  const codeDefects = hasCodeDefectFinding(
    review.grades,
    review.targetGrade,
    new Set(unavailableExecutionIds),
  );
  const criteriaLabel = unresolvedIds.length > 0 ? unresolvedIds.join(", ") : "runtime criteria";

  if (
    !attestationAvailable &&
    executionIds.size > 0 &&
    unavailableExecutionIds.length > 0 &&
    !codeDefects
  ) {
    return {
      kind: "unattestable-host",
      criteriaIds: unresolvedIds,
      message:
        `Review stopped: ${criteriaLabel} require execution proof, but neither the verification runner nor attested CI is available on this host. ` +
        OWNER_OPTIONS,
    };
  }

  if (
    unchanged &&
    !codeDefects &&
    (unavailableExecutionIds.length > 0 || checks.some((c) => c.status === "unavailable"))
  ) {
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
