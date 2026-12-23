/**
 * Which questions a Vibe Builder, Reviewer or Advisor asks may be answered by
 * Agent mode, and the bounded copy of an open question the board shows.
 *
 * Agent mode's answerer has no model of its own: it picks the option the
 * asking agent marked "(Recommended)", and it cannot read the item's brief.
 * So the gate is an allowlist, and it fails closed. A card is answered only
 * when all three hold:
 *
 * 1. Every question carries {@link VIBE_IN_BRIEF_MARKER} in its header or
 *    text: the role asserts the brief and acceptance criteria already settle
 *    it. Anything else (a product or scope choice the brief leaves open, say)
 *    is the owner's, however it is worded.
 * 2. Every question has a recommended option, so nothing is guessed.
 * 3. Nothing in the card (headers, questions, option labels and descriptions)
 *    names a location, data store or credential, or touches the rest of the
 *    boundary: destructive changes, consequential external actions, or the
 *    owner's own decisions and `[owner]` criteria. These words decline even a
 *    marked card, because the marker is the asking agent's own claim.
 */
import {
  isVibeAdvisorThreadId,
  isVibeReviewThreadId,
  isVibeWorkerThreadId,
  VIBE_ADVISOR_THREAD_ID_PREFIX,
  VIBE_DEPLOY_THREAD_ID_PREFIX,
  VIBE_ITEM_QUESTION_HEADER_MAX_LENGTH,
  VIBE_ITEM_QUESTION_OPTION_DESCRIPTION_MAX_LENGTH,
  VIBE_ITEM_QUESTION_OPTION_LABEL_MAX_LENGTH,
  VIBE_ITEM_QUESTION_OPTIONS_MAX,
  VIBE_ITEM_QUESTION_PROMPTS_MAX,
  VIBE_ITEM_QUESTION_TEXT_MAX_LENGTH,
  VIBE_RELEASE_THREAD_ID_PREFIX,
  VIBE_REVIEW_THREAD_ID_PREFIX,
  VIBE_WORKER_THREAD_ID_PREFIX,
  type VibeItemQuestionPrompt,
  type VibeQuestionOwnerReason,
  type VibeQuestionRole,
} from "@t3tools/contracts";
import {
  isActionApprovalQuestion,
  isActionApprovalRequestId,
} from "@t3tools/shared/actionApproval";
import { agentModeAnswersForRequest, selectRecommendedOption } from "@t3tools/shared/agentMode";
import { isPersonOnlyQuestionRequestId } from "@t3tools/shared/userQuestionPrompt";

/** The role whose chat this is, or null for any other chat. */
export function vibeQuestionRole(threadId: string): VibeQuestionRole | null {
  if (isVibeWorkerThreadId(threadId)) return "builder";
  if (isVibeReviewThreadId(threadId)) return "reviewer";
  if (isVibeAdvisorThreadId(threadId)) return "advisor";
  return null;
}

/**
 * The item a Vibe role chat belongs to, or "" when it has none. Builder,
 * Reviewer, Advisor and Release chat IDs all lead with the item ID; Deploy
 * chats belong to a release.
 */
export function itemIdOfVibeThread(threadId: string): string {
  if (threadId.startsWith(VIBE_DEPLOY_THREAD_ID_PREFIX)) return "";
  const prefix =
    [
      VIBE_REVIEW_THREAD_ID_PREFIX,
      VIBE_ADVISOR_THREAD_ID_PREFIX,
      VIBE_RELEASE_THREAD_ID_PREFIX,
    ].find((entry) => threadId.startsWith(entry)) ?? VIBE_WORKER_THREAD_ID_PREFIX;
  return threadId.slice(prefix.length).split(":", 1)[0] ?? "";
}

/** Text longer than this is not read for the boundary at all; it goes to the owner. */
const POLICY_TEXT_MAX_LENGTH = 16_000;

/** The role's claim that the brief settles a question; required on every question. */
export const VIBE_IN_BRIEF_MARKER = "(In brief)";
const IN_BRIEF = /\(in brief\)/u;

type BoundaryReason = Exclude<
  VibeQuestionOwnerReason,
  "auto-answer-off" | "no-recommendation" | "outside-brief" | "unsupported"
>;

/**
 * The boundary, checked in this order; the first category that matches is the
 * reason shown. Patterns run on lower-cased, NFKC-normalised, single-spaced
 * text, and deliberately over-match: a false decline costs the owner one
 * click, a false answer can widen what the agent does.
 */
const BOUNDARY: ReadonlyArray<readonly [BoundaryReason, ReadonlyArray<RegExp>]> = [
  [
    "secrets",
    [
      /\b(?:secrets?|credentials?|passwords?|passphrases?|passcodes?|keys?|api[ _-]?keys?|(?:access|auth|bearer|refresh)[ _-]?tokens?|private[ _-]?keys?|ssh[ _-]?keys?|keychain|vaults?|tokens?|certificates?|certs?|env file|oauth|2fa|mfa|otp|one-time code|sign(?:ing)?[ -]?(?:in|on)|log(?:ging)?[ -]?in|login)\b/u,
      /(?:^|[\s"'`/\\])\.env\b/u,
    ],
  ],
  [
    "external-action",
    [
      /\b(?:push|pushes|pushing|pushed|publish|publishes|publishing|deploy|deploys|deploying|release|releases|releasing|ship|ships|shipping|upload|uploads|uploading)\b/u,
      /\b(?:merge|merging) (?:it |this |the branch )?(?:into|to)\b|\bpull request\b|\bopen (?:a |the )?pr\b/u,
      /\b(?:spend|spending|purchase|purchasing|buy|buying|pay|paying|payment|billing|invoice|subscription|subscribe|charge|credit card|upgrade (?:the |our |my )?plan)\b/u,
      /\b(?:send|sends|sending) (?:an? |the )?(?:email|e-mail|message|text|sms|notification|invite|dm)\b|\be-?mail (?:the|to)\b|\bpost (?:to|on|in) /u,
      /(?<!into )\baccounts?\b/u,
    ],
  ],
  [
    "destructive",
    [
      /\b(?:delete|deletes|deleting|remove|removes|removing|wipe|wipes|wiping|purge|purges|purging|erase|erases|erasing|overwrite|overwrites|overwriting|truncate|truncating|discard|discarding|destroy|destroying|clear|clears|clearing|replace|replaces|replacing|reset|resets|resetting)\b/u,
      /\bdrop(?:ping)? (?:the |a )?(?:table|database|db|schema|branch|stash)\b/u,
      /\brm -[a-z]*[rf]|\breset --hard\b|\bclean -[a-z]*f|\bforce[- ]?push|--force\b/u,
      /\buserdata\b|\bstate\.sqlite\b|\blive (?:data|database|db|install|installation|state|app)\b|\bproduction\b|\bprod (?:data|db|database)\b|\.solla-code\b/u,
    ],
  ],
  [
    "write-scope",
    [
      // A drive letter on its own or in a path (D:, D:\scratch), a drive named
      // outright, or a UNC share.
      /(?<![\w])[a-z]:(?=$|[\s\\/,.;:)"'`])|\b[a-z]:? drive\b|\\\\[\w.$-]+\\/u,
      // Any rooted path, a home or environment-variable path with either
      // separator, or a step out of the checkout.
      /(?:^|[\s"'`([{=,])\/[\w.@-]/u,
      /(?:~|\$home|\$\{home\}|%[a-z_]+%)[\\/]/u,
      /(?:^|[\s"'`([{=,/\\])\.\.[\\/]/u,
      /\b(?:outside|beyond) (?:of )?(?:the |this |its |my |your |our )?(?:assigned )?(?:worktree|checkout|repo|repository|workspace|project|sandbox)\b/u,
      /\b(?:another|different|separate|second|external|other) (?:drive|disk|volume|partition|folder|directory|location|path|machine|host|checkout|worktree)\b/u,
      /\bwrite (?:scope|access|permission)|\ballow-?list(?:ed)?\b|\bwhitelist(?:ed)?\b/u,
      // Any place to put things is a location choice, wherever it is.
      /\b(?:folders?|director(?:y|ies)|dirs?|caches?|cached|scratch|drives?|volumes?|disks?|partitions?|paths?|mounts?|locations?|box(?:es)?|machines?|servers?|hosts?|buckets?|shares?|storage)\b/u,
      /\b(?:instead of|rather than|other than|in place of)\b[^.?!]*\b(?:checkout|worktree|repo|repository|workspace)\b/u,
      /\b(?:shared|common|team(?:'s)?|global|system-wide)\b[^.?!]*\b(?:folder|director|cache|location|area|space|outputs?|artifacts?|build)/u,
    ],
  ],
  [
    "owner-decision",
    [
      /\[owner\]|\bacceptance criteri(?:on|a)\b/u,
      /\bowner(?:'s)? (?:decision|call|approval|choice|sign[- ]?off|answer|preference)\b/u,
      /\b(?:waive|waives|waived|waiving|waivers?|descope|de-scope|scope|defer|deferring|postpone|postponing)\b/u,
      /\b(?:grant|grants|granting|permission|permissions|authori[sz]e|authori[sz]ation|approve|approval|allowed to|allow me|may i|am i allowed)\b/u,
      /\b(?:accept|pause|cancel|abandon|stop) (?:the |this )?(?:item|ticket|work|review|build)\b/u,
      /\b(?:reverse|revert|override|overrule|contradict)\w* (?:the |your |an? )?(?:owner|decision|criteri|requirement|brief|instruction)/u,
      /\b(?:product|design|ux) (?:decision|choice|direction)\b|\brequirements?\b/u,
      /\bnot (?:covered|specified|mentioned|stated) (?:by|in) the (?:brief|item|spec|criteria)\b/u,
    ],
  ],
];

/** One question as asked, with its text trimmed and malformed entries dropped. */
export interface ParsedQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>;
  readonly multiSelect: boolean;
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export function parseQuestions(payload: unknown): ReadonlyArray<ParsedQuestion> {
  if (typeof payload !== "object" || payload === null) return [];
  const { questions } = payload as Record<string, unknown>;
  if (!Array.isArray(questions)) return [];
  return questions.flatMap((entry): ReadonlyArray<ParsedQuestion> => {
    if (typeof entry !== "object" || entry === null) return [];
    const record = entry as Record<string, unknown>;
    const id = text(record.id);
    if (!id) return [];
    const options = (Array.isArray(record.options) ? record.options : []).flatMap((option) => {
      if (typeof option !== "object" || option === null) return [];
      const label = text((option as Record<string, unknown>).label);
      const description = text((option as Record<string, unknown>).description);
      return label ? [{ label, description }] : [];
    });
    return [
      {
        id,
        header: text(record.header),
        question: text(record.question),
        options,
        multiSelect: record.multiSelect === true,
      },
    ];
  });
}

export type VibeQuestionDecision =
  | {
      readonly kind: "answer";
      readonly requestId: string;
      readonly answers: Record<string, string | string[]>;
    }
  | { readonly kind: "owner"; readonly reason: VibeQuestionOwnerReason };

/**
 * What Agent mode may do with a Vibe role's `user-input.requested` payload:
 * answer it with the recommended choices, or leave it to the owner and why.
 * Pure, so the answerer and the board always agree.
 */
export function vibeQuestionDecision(payload: unknown): VibeQuestionDecision {
  const requestId =
    typeof payload === "object" && payload !== null
      ? (payload as Record<string, unknown>).requestId
      : undefined;
  if (typeof requestId !== "string") return { kind: "owner", reason: "unsupported" };
  const questions = parseQuestions(payload);
  // Action approvals are consequential external actions by definition.
  if (isActionApprovalRequestId(requestId) || questions.some(isActionApprovalQuestion)) {
    return { kind: "owner", reason: "external-action" };
  }
  // A person-only card or a scoped decision is explicitly addressed to the
  // owner, even if the recommended option looks routine to Agent mode.
  if (
    isPersonOnlyQuestionRequestId(requestId) ||
    (typeof payload === "object" && payload !== null && "decisionScope" in payload)
  ) {
    return { kind: "owner", reason: "owner-decision" };
  }
  // Sign-in, contact and response-approval cards, or a card with no questions.
  const agentAnswer = agentModeAnswersForRequest(payload);
  if (agentAnswer === null || questions.length === 0) {
    return { kind: "owner", reason: "unsupported" };
  }
  const corpus = questions
    .flatMap((question) => [
      question.header,
      question.question,
      ...question.options.flatMap((option) => [option.label, option.description]),
    ])
    .join("\n");
  if (corpus.length > POLICY_TEXT_MAX_LENGTH) return { kind: "owner", reason: "unsupported" };
  const normalized = corpus.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
  for (const [reason, patterns] of BOUNDARY) {
    if (patterns.some((pattern) => pattern.test(normalized))) return { kind: "owner", reason };
  }
  // Free text, or choices with none recommended: answering would be a guess.
  if (questions.some((question) => selectRecommendedOption(question.options) === null)) {
    return { kind: "owner", reason: "no-recommendation" };
  }
  // Only what the role marks as settled by the brief; option text cannot carry the marker.
  const inBrief = (question: ParsedQuestion) =>
    IN_BRIEF.test(`${question.header}\n${question.question}`.normalize("NFKC").toLowerCase());
  if (!questions.every(inBrief)) return { kind: "owner", reason: "outside-brief" };
  // Never answer a partial card or choose between conflicting recommendations.
  // The wire response is keyed by the original question ID.
  const raw = (payload as { questions: unknown[] }).questions;
  const ids = new Set<string>();
  if (!requestId.trim() || raw.length !== questions.length)
    return { kind: "owner", reason: "unsupported" };
  for (const [index, question] of questions.entries()) {
    const original = raw[index] as Record<string, unknown>;
    if (
      original.id !== question.id ||
      ids.has(question.id) ||
      !Object.hasOwn(agentAnswer.answers, question.id) ||
      !Array.isArray(original.options) ||
      original.options.length !== question.options.length ||
      question.options.filter((option) => selectRecommendedOption([option])).length !== 1
    )
      return { kind: "owner", reason: "unsupported" };
    ids.add(question.id);
  }
  return { kind: "answer", requestId, answers: agentAnswer.answers };
}

const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;

/**
 * The questions a card asks, bounded for the board. Question text and headers
 * are clipped; an option whose label is too long to answer by is dropped with
 * the rest of that question's options (free text still answers it), since a
 * clipped label would not match the choice the agent offered. Options past
 * the cap are left out the same way.
 */
export function vibeQuestionPrompts(payload: unknown): {
  readonly prompts: ReadonlyArray<VibeItemQuestionPrompt>;
  readonly truncated: boolean;
} {
  const questions = parseQuestions(payload);
  const prompts = questions.slice(0, VIBE_ITEM_QUESTION_PROMPTS_MAX).map((question) => {
    const header = question.header || question.question || "Question";
    const options = question.options.some(
      (option) => option.label.length > VIBE_ITEM_QUESTION_OPTION_LABEL_MAX_LENGTH,
    )
      ? []
      : question.options.slice(0, VIBE_ITEM_QUESTION_OPTIONS_MAX).map((option) => ({
          label: option.label,
          description: clip(option.description, VIBE_ITEM_QUESTION_OPTION_DESCRIPTION_MAX_LENGTH),
        }));
    return {
      id: clip(question.id, VIBE_ITEM_QUESTION_HEADER_MAX_LENGTH),
      header: clip(header, VIBE_ITEM_QUESTION_HEADER_MAX_LENGTH),
      question: clip(question.question || header, VIBE_ITEM_QUESTION_TEXT_MAX_LENGTH),
      options,
      multiSelect: question.multiSelect,
    } satisfies VibeItemQuestionPrompt;
  });
  return {
    prompts,
    // Answers are keyed by question id, so a card the board cannot carry whole
    // is read here and answered in the chat.
    truncated:
      questions.length > prompts.length ||
      questions.some((question) => question.id.length > VIBE_ITEM_QUESTION_HEADER_MAX_LENGTH),
  };
}

export const VIBE_PREPARATION_POLICY =
  "Finish authorized reversible preparation and verification with sensible defaults and summarize briefly. Never invent a plan signoff. Preparing an isolated candidate does not authorize changing a live pin, migration, publishing, destructive actions, external sends, credentials or human signoff. Honor explicit approvals and stops.";
