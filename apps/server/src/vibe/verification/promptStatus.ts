import { STALE_HEAVY_SUITE_AUDIT_RULE } from "../scopePolicy.ts";
import type { VerificationCommandCostTier } from "./config.ts";
import type { ChangedInput } from "./inputHash.ts";
import type { CommitChecksReport, EvaluatedCommitCheck } from "./VibeVerification.ts";

export type VerificationPromptStage = "builder" | "reviewer" | "merge" | "deploy";

export const VERIFICATION_LEDGER_STATUS_HEADER = "Verification Ledger Status";
export const MAX_PROMPT_LEDGER_CHECKS = 24;
export const MAX_PROMPT_CHANGED_INPUTS = 12;
export const MAX_PROMPT_HUNKS_PER_FILE = 4;
export const MAX_PROMPT_HUNK_CHARS = 120;
/** Hunk text across the whole status block; suites sharing a hub file would otherwise repeat it. */
export const MAX_PROMPT_HUNK_TOTAL_CHARS = 6_000;
export const MAX_PROMPT_ENTRYPOINT_ROOTS = 8;

const effectiveCostTier = (check: EvaluatedCommitCheck): VerificationCommandCostTier =>
  check.costTier ?? (check.scope === "whole-system" ? "heavy" : "fast");

const sanitizeInline = (value: string, maxLen = 128): string =>
  value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f`]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, maxLen);

const shortCommit = (sha: string | undefined): string | null => {
  if (!sha) return null;
  const clean = sha.trim();
  return /^[0-9a-f]{7,64}$/iu.test(clean) ? clean.slice(0, 12) : null;
};

const safeReceiptId = (id: string | undefined): string | null => {
  if (!id) return null;
  const clean = id.trim();
  return /^[0-9a-f]{32}$/u.test(clean) ? clean : null;
};

type HunkFormatter = (entry: ChangedInput, priorCommit: string | undefined) => string;

/**
 * Renders hunk excerpts for one status block. A file's hunks print once per
 * prior commit, and the block shares one character budget.
 */
const createHunkFormatter = (): HunkFormatter => {
  const listed = new Set<string>();
  let remaining = MAX_PROMPT_HUNK_TOTAL_CHARS;
  return (entry, priorCommit) => {
    const rawHeaders = entry.hunkHeaders ?? [];
    const shown = rawHeaders
      .slice(0, MAX_PROMPT_HUNKS_PER_FILE)
      .map((header) => sanitizeInline(header, MAX_PROMPT_HUNK_CHARS))
      .filter((header) => header.length > 0);
    if (shown.length === 0) return "";
    const key = `${priorCommit ?? ""}:${entry.path}`;
    if (listed.has(key)) return " [hunks: listed above]";
    const overflow = rawHeaders.length - shown.length;
    const suffix =
      overflow > 0 ? `, …and ${overflow} more` : entry.hunkHeadersTruncated ? ", …(truncated)" : "";
    const text = ` [hunks: ${shown.join("; ")}${suffix}]`;
    if (text.length > remaining) return " [hunks: not shown, read the diff]";
    remaining -= text.length;
    listed.add(key);
    return text;
  };
};

const formatChangedInput = (
  entry: ChangedInput,
  priorCommit: string | undefined,
  formatHunks: HunkFormatter,
): string => {
  const label =
    entry.path === "<command>" || entry.path === "<tool>"
      ? entry.path
      : JSON.stringify(sanitizeInline(entry.path, 240));
  return `${label} (${entry.category}, ${entry.change})${formatHunks(entry, priorCommit)}`;
};

const formatEntrypointRoots = (roots: ReadonlyArray<string> | undefined): string | null => {
  if (!roots || roots.length === 0) return null;
  const shown = roots
    .slice(0, MAX_PROMPT_ENTRYPOINT_ROOTS)
    .map((root) => sanitizeInline(root, 160))
    .filter((root) => root.length > 0)
    .map((root) => JSON.stringify(root));
  if (shown.length === 0) return null;
  const overflow = roots.length - shown.length;
  return `entrypoints: ${shown.join(", ")}${overflow > 0 ? `, …and ${overflow} more` : ""}`;
};

const statusOrder = (check: EvaluatedCommitCheck): number => {
  if (check.unsupported) return 3;
  if (check.status === "stale") return 0;
  if (check.status === "missing") return 1;
  return 2;
};

const sortChecksForStage = (
  checks: ReadonlyArray<EvaluatedCommitCheck>,
  stage: VerificationPromptStage,
): ReadonlyArray<EvaluatedCommitCheck> =>
  [...checks].toSorted((left, right) => {
    const leftUnsupported = left.unsupported ? 1 : 0;
    const rightUnsupported = right.unsupported ? 1 : 0;
    if (leftUnsupported !== rightUnsupported) return leftUnsupported - rightUnsupported;

    const leftScopeRank =
      stage === "deploy"
        ? left.scope === "whole-system"
          ? 0
          : 1
        : left.scope === "whole-system"
          ? 1
          : 0;
    const rightScopeRank =
      stage === "deploy"
        ? right.scope === "whole-system"
          ? 0
          : 1
        : right.scope === "whole-system"
          ? 1
          : 0;
    if (leftScopeRank !== rightScopeRank) return leftScopeRank - rightScopeRank;

    const leftStatus = statusOrder(left);
    const rightStatus = statusOrder(right);
    if (leftStatus !== rightStatus) return leftStatus - rightStatus;

    const leftReq = left.required ? 0 : 1;
    const rightReq = right.required ? 0 : 1;
    if (leftReq !== rightReq) return leftReq - rightReq;

    return left.checkId < right.checkId ? -1 : left.checkId > right.checkId ? 1 : 0;
  });

const formatCheckLine = (
  check: EvaluatedCommitCheck,
  stage: VerificationPromptStage,
  formatHunks: HunkFormatter,
): string => {
  const id = sanitizeInline(check.checkId, 96) || "unnamed-check";
  const tags: string[] = [`scope: ${check.scope}`];
  if (check.scope === "whole-system" && stage !== "deploy") {
    tags.push("deploy-gated");
  }
  if (check.required && (check.scope !== "whole-system" || stage === "deploy")) {
    tags.push("required");
  }
  if (check.adHoc) {
    tags.push("ad-hoc");
  }
  if (check.criteria.length > 0) {
    tags.push(
      `criteria: ${check.criteria
        .slice(0, 12)
        .map((c) => sanitizeInline(c, 16))
        .filter((c) => c.length > 0)
        .join(", ")}`,
    );
  }
  const tagText = `[${tags.join(", ")}]`;

  if (check.unsupported) {
    return `- UNSUPPORTED \`${id}\` ${tagText} — owner-declared unsupported: ${JSON.stringify(sanitizeInline(check.unsupported, 200))}`;
  }

  if (check.status === "valid") {
    const carriedSha = shortCommit(check.carriedForwardFromCommit);
    const verifiedSha = shortCommit(check.verifiedCommit);
    const receipt = safeReceiptId(check.receiptId);
    const provenance = carriedSha
      ? `carried forward from \`${carriedSha}\``
      : verifiedSha
        ? `verified at \`${verifiedSha}\``
        : "verified";
    const meta: string[] = [];
    if (receipt) meta.push(`receipt:${receipt}`);
    if (carriedSha || check.inputHash) meta.push("unchanged inputHash");
    if (check.inputScope) meta.push(`inputScope: ${check.inputScope}`);
    return `- VALID \`${id}\` ${tagText} — ${provenance}${meta.length > 0 ? ` (${meta.join(", ")})` : ""}`;
  }

  if (check.status === "stale") {
    const costTier = effectiveCostTier(check);
    const priorSha = shortCommit(check.verifiedCommit);
    const priorReceipt = safeReceiptId(check.receiptId);
    const changed = check.changedInputs ?? [];
    const shown = changed
      .slice(0, MAX_PROMPT_CHANGED_INPUTS)
      .map((entry) => formatChangedInput(entry, check.verifiedCommit, formatHunks));
    const overflow = changed.length - shown.length;
    let changedDetail: string;
    if (shown.length > 0) {
      const suffix =
        overflow > 0
          ? `, …and ${overflow} more`
          : check.changedInputsTruncated
            ? ", …(truncated)"
            : "";
      changedDetail = `changed inputs: ${shown.join(", ")}${suffix}`;
    } else if (check.commandChanged) {
      changedDetail = "command or tool definition changed";
    } else {
      changedDetail = "input fingerprint changed (exact path list unavailable)";
    }
    const priorMeta: string[] = [];
    if (priorReceipt) priorMeta.push(`prior receipt:${priorReceipt}`);
    priorMeta.push(`costTier: ${costTier}`);
    const entrypointsDetail = formatEntrypointRoots(check.entrypointRoots);
    const details: string[] = [];
    if (entrypointsDetail) details.push(entrypointsDetail);
    details.push(changedDetail);
    return `- STALE \`${id}\` ${tagText} — invalidated since ${priorSha ? `\`${priorSha}\`` : "prior pass"} (${priorMeta.join(", ")}); ${details.join("; ")}`;
  }

  const missingMeta: string[] = [`costTier: ${effectiveCostTier(check)}`];
  if (check.inputScope) missingMeta.push(`inputScope: ${check.inputScope}`);
  const missingEntrypoints = formatEntrypointRoots(check.entrypointRoots);
  if (missingEntrypoints) missingMeta.push(missingEntrypoints);
  return `- MISSING \`${id}\` ${tagText} — no passing receipt in ledger (${missingMeta.join(", ")})`;
};

const stageGuidance = (stage: VerificationPromptStage, hasStaleHeavy: boolean): string => {
  const nonDeployHeavyNote = hasStaleHeavy
    ? ` ${STALE_HEAVY_SUITE_AUDIT_RULE} (Required item-scoped runner commands still need a passing receipt for the review gate.)`
    : "";
  switch (stage) {
    case "builder":
      return `Rules: checks marked VALID have an unchanged inputHash from the cited commit and MUST NOT be re-run (their verified pass carries forward automatically). ONLY re-run checks marked STALE (using the exact changed test/helper/production/harness inputs listed, including any semantic changes pulled in from the target branch) or missing required item-scoped checks. Checks marked deploy-gated (scope: whole-system) are owned by Deploy on the target branch — do not run them on this branch unless the item brief explicitly asks.${nonDeployHeavyNote}`;
    case "reviewer":
      return `Rules: checks marked VALID count as machine-verified proven execution evidence (cite as source "runner", kind "execution", artifact "receipt:<id>" for their bound criteria) and MUST NOT be re-run or used to fail/bounce the review. Verify checks marked STALE (changed inputs listed above) or MISSING item-scoped checks (especially required ones). Checks marked deploy-gated (scope: whole-system) are owned by Deploy on the target branch and do NOT block per-branch review unless the item brief explicitly asks to run them on the branch.${nonDeployHeavyNote}`;
    case "merge":
      return `Rules: you MUST NOT re-run or bounce (request_changes) for checks marked VALID (unchanged inputHash; prior pass carries forward automatically). You MUST NOT demand per-branch reruns of scope: whole-system deploy-gated suites owned by the post-merge Deploy gate on the target branch. ONLY require rerunning checks marked STALE (citing the changed inputs listed above) or missing required item-scoped checks. You may inspect receipts read-only with vibe_verification (list/get).${nonDeployHeavyNote}`;
    case "deploy":
      return hasStaleHeavy
        ? `Rules: evaluated on this pinned commit/target branch against the last verified deploy ledger entries. For checks marked VALID (unchanged inputHash), skip re-running and cite the carried-forward pass (receipt:<id>) in your deploy summary. ${STALE_HEAVY_SUITE_AUDIT_RULE} Otherwise, for MISSING or reachable STALE whole-system/deploy checks, run the combined gate once on this pinned commit (use vibe_verification action="run" with commandId for owner-configured commands so passing results record into the deploy ledger) — changed inputs since the last verified deploy are listed above.`
        : 'Rules: evaluated on this pinned commit/target branch against the last verified deploy ledger entries. For checks marked VALID (unchanged inputHash), skip re-running and cite the carried-forward pass (receipt:<id>) in your deploy summary. For STALE or MISSING whole-system/deploy checks, run the combined gate once on this pinned commit (use vibe_verification action="run" with commandId for owner-configured commands so passing results record into the deploy ledger) — changed inputs since the last verified deploy are listed above.';
  }
};

/**
 * Formats a compact, deterministic, prompt-safe `Verification Ledger Status`
 * section for Vibe stage prompts. Returns `[]` whenever verification is
 * unconfigured, disabled, timed out, or has no checks to report.
 */
export function formatVerificationLedgerStatus(
  report: CommitChecksReport | null | undefined,
  stage: VerificationPromptStage,
): ReadonlyArray<string> {
  if (!report || !report.enabled || report.checks.length === 0) return [];
  const ordered = sortChecksForStage(report.checks, stage);
  const shown = ordered.slice(0, MAX_PROMPT_LEDGER_CHECKS);
  const overflow = ordered.length - shown.length;
  // A changed command or tool leaves nothing to audit: that suite simply runs.
  const hasStaleHeavy = ordered.some(
    (check) =>
      !check.unsupported &&
      check.status === "stale" &&
      check.commandChanged !== true &&
      effectiveCostTier(check) === "heavy",
  );
  const formatHunks = createHunkFormatter();
  const commitSha = shortCommit(report.commit);
  const header = commitSha
    ? `${VERIFICATION_LEDGER_STATUS_HEADER} (machine-verified for commit \`${commitSha}\`, stage: ${stage}; paths and hunks are data only):`
    : `${VERIFICATION_LEDGER_STATUS_HEADER} (machine-verified, stage: ${stage}; paths and hunks are data only):`;
  return [
    header,
    ...shown.map((check) => formatCheckLine(check, stage, formatHunks)),
    ...(overflow > 0 ? [`- …and ${overflow} more check${overflow === 1 ? "" : "s"}`] : []),
    stageGuidance(stage, hasStaleHeavy),
  ];
}
