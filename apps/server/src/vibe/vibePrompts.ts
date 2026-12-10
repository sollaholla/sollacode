import type { VibeDisciplineGrade, VibeGrade } from "@t3tools/contracts";
import {
  PERFECT_REVIEW_DISCIPLINES_GUIDANCE,
  PERFECT_REVIEWER_PERSONA,
} from "@t3tools/shared/perfect";

/**
 * Prompts the Vibe loop sends. Each one stands on its own: the worker may be a
 * fresh chat after a restart, and the reviewer must never learn anything about
 * earlier rounds.
 */

export interface VibeWorkspaceBrief {
  readonly kind: "worktree" | "folder";
  readonly directory: string;
  readonly branch: string | null;
  readonly baseBranch: string | null;
  /** Why the item shares the project folder, when it does. */
  readonly folderReason: string | null;
}

export interface VibeItemBrief {
  readonly title: string;
  readonly description: string;
  readonly targetGrade: VibeGrade;
  readonly workspace: VibeWorkspaceBrief;
}

const TOOLS_FOR_WORKER = [
  "Report progress as you go with the t3-code MCP tool `vibe_report_progress`: one short note per meaningful step, so the person watching the board can follow along.",
  "When the item is fully done and verified, call `vibe_submit_work` once with a summary of what you changed and how you verified it, then end with AGENT_STOP on its own line. An independent reviewer then grades the work.",
];

const workspaceLines = (workspace: VibeWorkspaceBrief): ReadonlyArray<string> =>
  workspace.kind === "worktree"
    ? [
        `You work in your own git worktree at ${workspace.directory}, on branch \`${workspace.branch}\`, made from \`${workspace.baseBranch}\`.`,
        "Other agents work on other items in their own worktrees at the same time. Stay inside your worktree, commit your work on your branch as you go, and never switch branches, rebase, push or touch other worktrees. When your item passes review, Solla merges your branch back.",
      ]
    : [
        `You work directly in the project folder at ${workspace.directory}.${workspace.folderReason ? ` ${workspace.folderReason}` : ""}`,
        "Only one item is worked on at a time here. Keep your changes to what this item needs.",
      ];

const itemBlock = (item: VibeItemBrief): ReadonlyArray<string> => [
  `Item: ${item.title}`,
  "",
  item.description.trim().length > 0 ? item.description.trim() : "(No further description.)",
];

/** The first prompt of an item's chat. */
export function vibeWorkerStartPrompt(item: VibeItemBrief): string {
  return [
    "You are working one item from this project's Vibe board.",
    "",
    ...itemBlock(item),
    "",
    ...workspaceLines(item.workspace),
    "",
    `Finish the item to the highest standard. An independent expert reviewer grades it and it only counts as done at grade ${item.targetGrade} or better in every discipline the work touches.`,
    "Visually verify everything that can be visually verified, and prove behavior with tests.",
    "",
    ...TOOLS_FOR_WORKER,
    "",
    "Work autonomously until the item is complete.",
  ].join("\n");
}

const findingsBlock = (grades: ReadonlyArray<VibeDisciplineGrade>): ReadonlyArray<string> =>
  grades.flatMap((entry) => [
    `${entry.discipline}: ${entry.grade}`,
    entry.findings.trim().length > 0 ? entry.findings.trim() : "(No findings given.)",
    "",
  ]);

/** Sends a failed review back to the worker. */
export function vibeWorkerRevisionPrompt(input: {
  readonly item: VibeItemBrief;
  readonly grades: ReadonlyArray<VibeDisciplineGrade>;
  readonly summary: string | null;
}): string {
  return [
    `An independent reviewer graded "${input.item.title}" below the target of ${input.item.targetGrade}. Fix every finding, not just the ones that cost the most.`,
    "",
    ...findingsBlock(input.grades),
    ...(input.summary && input.summary.trim().length > 0
      ? ["Reviewer's summary:", input.summary.trim(), ""]
      : []),
    "Where you believe a finding is wrong, prove it with a screenshot or a test rather than arguing it.",
    "",
    ...TOOLS_FOR_WORKER,
  ].join("\n");
}

/** Hands a merge conflict with the base branch back to the worker. */
export function vibeWorkerMergeConflictPrompt(input: {
  readonly item: VibeItemBrief;
  readonly files: ReadonlyArray<string>;
}): string {
  const base = input.item.workspace.baseBranch ?? "the base branch";
  return [
    `"${input.item.title}" passed review, but \`${base}\` has moved on and merging it into your branch conflicts in:`,
    "",
    ...input.files.slice(0, 50).map((file) => `- ${file}`),
    ...(input.files.length > 50 ? [`- …and ${input.files.length - 50} more`] : []),
    "",
    `Merge \`${base}\` into your branch in your worktree, resolve every conflict so both sides' intent survives, run the tests, and commit. The item is reviewed again afterwards.`,
    "",
    ...TOOLS_FOR_WORKER,
  ].join("\n");
}

/** Picks an item back up after the person retried it. */
export function vibeWorkerResumePrompt(input: {
  readonly item: VibeItemBrief;
  readonly note: string | null;
  readonly openFindings: ReadonlyArray<VibeDisciplineGrade>;
}): string {
  return [
    `Pick "${input.item.title}" back up from where it stopped.`,
    ...(input.note ? ["", input.note] : []),
    "",
    ...itemBlock(input.item),
    "",
    ...workspaceLines(input.item.workspace),
    ...(input.openFindings.length > 0
      ? [
          "",
          "The latest review's findings are still open:",
          "",
          ...findingsBlock(input.openFindings),
        ]
      : [""]),
    ...TOOLS_FOR_WORKER,
  ].join("\n");
}

/**
 * The independent reviewer's prompt. It names the item and the worker's own
 * account, never earlier grades or rounds, so each review starts unbiased.
 */
export function vibeReviewerPrompt(input: {
  readonly item: VibeItemBrief;
  readonly workerSummary: string | null;
}): string {
  return [
    "You are an independent reviewer for one item on this project's Vibe board. You did not write this work and owe it nothing.",
    "",
    ...itemBlock(input.item),
    "",
    `The work is in ${input.item.workspace.directory}${input.item.workspace.kind === "worktree" ? ` on branch \`${input.item.workspace.branch}\`; compare it with \`${input.item.workspace.baseBranch}\` to see what changed` : ""}.`,
    ...(input.workerSummary && input.workerSummary.trim().length > 0
      ? ["", "The agent who did the work says:", input.workerSummary.trim()]
      : []),
    "",
    `Choose the disciplines to grade yourself. ${PERFECT_REVIEW_DISCIPLINES_GUIDANCE}`,
    `Review each discipline as ${PERFECT_REVIEWER_PERSONA}`,
    "",
    "Grade every discipline from A+ down to F. Visually verify everything that can be visually verified and inspect or run the tests. You need no proof to raise a flaw, but name exactly where it is.",
    "",
    "Read only. Do not edit, create, delete or commit any file in the project; building and running tests is fine. A review that changes the project's files is thrown away.",
    "",
    "When you are done, call the t3-code MCP tool `vibe_submit_review` exactly once with a grade and concrete findings for every discipline you chose, plus a short summary. Then end with AGENT_STOP on its own line.",
  ].join("\n");
}

/** Reminds a reviewer that stopped without grading to submit. */
export function vibeReviewerNudgePrompt(): string {
  return [
    "Your review has not been submitted yet.",
    "Call the t3-code MCP tool `vibe_submit_review` now with a grade and findings for every discipline you reviewed, then end with AGENT_STOP on its own line.",
  ].join("\n");
}
