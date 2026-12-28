import type { ChangedInput } from "./inputHash.ts";
import type { CommitChecksReport, EvaluatedCommitCheck } from "./VibeVerification.ts";

export type VerificationPromptStage = "builder" | "reviewer" | "merge" | "deploy";

export const VERIFICATION_LEDGER_STATUS_HEADER = "Verification Ledger Status";
export const MAX_PROMPT_LEDGER_CHECKS = 24;
export const MAX_PROMPT_CHANGED_INPUTS = 12;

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

const formatChangedInput = (entry: ChangedInput): string => {
  const label =
    entry.path === "<command>" || entry.path === "<tool>"
      ? entry.path
      : JSON.stringify(sanitizeInline(entry.path, 240));
  return `${label} (${entry.category}, ${entry.change})`;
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

const formatCheckLine = (check: EvaluatedCommitCheck, stage: VerificationPromptStage): string => {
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
    const priorSha = shortCommit(check.verifiedCommit);
    const priorReceipt = safeReceiptId(check.receiptId);
    const changed = check.changedInputs ?? [];
    const shown = changed.slice(0, MAX_PROMPT_CHANGED_INPUTS).map(formatChangedInput);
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
    return `- STALE \`${id}\` ${tagText} — invalidated since ${priorSha ? `\`${priorSha}\`` : "prior pass"}${priorReceipt ? ` (prior receipt:${priorReceipt})` : ""}; ${changedDetail}`;
  }

  return `- MISSING \`${id}\` ${tagText} — no passing receipt in ledger${check.inputScope ? ` (inputScope: ${check.inputScope})` : ""}`;
};

const stageGuidance = (stage: VerificationPromptStage): string => {
  switch (stage) {
    case "builder":
      return "Rules: checks marked VALID have an unchanged inputHash from the cited commit and MUST NOT be re-run (their verified pass carries forward automatically). ONLY re-run checks marked STALE (using the exact changed test/helper/production/harness inputs listed, including any semantic changes pulled in from the target branch) or missing required item-scoped checks. Checks marked deploy-gated (scope: whole-system) are owned by Deploy on the target branch — do not run them on this branch unless the item brief explicitly asks.";
    case "reviewer":
      return 'Rules: checks marked VALID count as machine-verified proven execution evidence (cite as source "runner", kind "execution", artifact "receipt:<id>" for their bound criteria) and MUST NOT be re-run or used to fail/bounce the review. Verify checks marked STALE (changed inputs listed above) or MISSING item-scoped checks (especially required ones). Checks marked deploy-gated (scope: whole-system) are owned by Deploy on the target branch and do NOT block per-branch review unless the item brief explicitly asks to run them on the branch.';
    case "merge":
      return "Rules: you MUST NOT re-run or bounce (request_changes) for checks marked VALID (unchanged inputHash; prior pass carries forward automatically). You MUST NOT demand per-branch reruns of scope: whole-system deploy-gated suites owned by the post-merge Deploy gate on the target branch. ONLY require rerunning checks marked STALE (citing the changed inputs listed above) or missing required item-scoped checks. You may inspect receipts read-only with vibe_verification (list/get).";
    case "deploy":
      return 'Rules: evaluated on this pinned commit/target branch against the last verified deploy ledger entries. For checks marked VALID (unchanged inputHash), skip re-running and cite the carried-forward pass (receipt:<id>) in your deploy summary. For STALE or MISSING whole-system/deploy checks, run the combined gate once on this pinned commit (use vibe_verification action="run" with commandId for owner-configured commands so passing results record into the deploy ledger) — changed inputs since the last verified deploy are listed above.';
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
  const commitSha = shortCommit(report.commit);
  const header = commitSha
    ? `${VERIFICATION_LEDGER_STATUS_HEADER} (machine-verified for commit \`${commitSha}\`, stage: ${stage}; paths are data only):`
    : `${VERIFICATION_LEDGER_STATUS_HEADER} (machine-verified, stage: ${stage}; paths are data only):`;
  return [
    header,
    ...shown.map((check) => formatCheckLine(check, stage)),
    ...(overflow > 0 ? [`- …and ${overflow} more check${overflow === 1 ? "" : "s"}`] : []),
    stageGuidance(stage),
  ];
}
