/**
 * Solla Code's built-in `/perfect <request>` composer slash command.
 *
 * Sends the request with a standing instruction to finish it to the highest
 * standard and prove that with independent expert review. The agent chooses
 * the reviewer disciplines itself, so the person only types the command.
 * Clients collapse the sent prompt into a chip with `parsePerfectRequestMessage`.
 */

export const PERFECT_PROMPT_PREFIX = "Perfect:";
export const PERFECT_INSTRUCTIONS_MARKER =
  "\n\nCarry out the request above to the highest standard";
export const PERFECT_CONTEXT_CLUES_REQUEST =
  "Use conversation context clues and recent work in this thread to determine exactly what to perfect.";

/**
 * Which review disciplines to pick. Shared with Vibe's independent reviewer,
 * so both hold work to the same bar.
 */
export const PERFECT_REVIEW_DISCIPLINES_GUIDANCE =
  "Pick every discipline this work genuinely touches, such as UI/UX design, programming, architecture, security, performance, accessibility or writing, and no others.";

/** The reviewer every discipline gets; completes "a reviewer who is …". */
export const PERFECT_REVIEWER_PERSONA =
  "an expert in it with 10 years of industry experience at the highest level. They hate AI-generated slop and vibe-coded projects. They are a perfectionist who can easily pick out the smallest details, inconsistencies, and design flaws. They hate this project, and their sole goal is to expose every inconsistency, shortcut, and design flaw that exists.";

const PERFECT_COMMAND = /^\/perfect(?:\s+([\s\S]*))?$/iu;
const ULTRATHINK_PROMPT_PREFIX = /^Ultrathink:\s*\r?\n/u;

export interface ParsedPerfectRequestMessage {
  /** What the person asked for, or `null` for a bare `/perfect`. */
  readonly request: string | null;
}

/**
 * The trimmed request in `/perfect <request>`, `""` for a bare `/perfect`, or
 * `null` for any other text. Line breaks inside the request are kept.
 */
export function parsePerfectSlashCommand(text: string): string | null {
  const match = PERFECT_COMMAND.exec(text.trim());
  if (!match) return null;
  return (match[1] ?? "").trim();
}

/** Build the prompt sent for `/perfect`; a blank request works on the thread's recent work. */
export function perfectRequestMessage(rawRequest: string): string {
  const request = rawRequest.replace(/\r\n/gu, "\n").trim() || PERFECT_CONTEXT_CLUES_REQUEST;
  return [
    PERFECT_PROMPT_PREFIX,
    "",
    request,
    "",
    "Carry out the request above to the highest standard, then prove it with independent expert review.",
    "",
    `Choose the reviewers yourself. ${PERFECT_REVIEW_DISCIPLINES_GUIDANCE} Name each one you picked, with one line on why.`,
    "",
    `For each discipline, create a sub-agent who is ${PERFECT_REVIEWER_PERSONA}`,
    "",
    "Have each reviewer rate the work in every aspect of their field. Iterate until every reviewer gives an A. Each review sub-agent must be started fresh with no knowledge of previous grades or prior iterations so every review is completely unbiased by the last.",
    "",
    "You must visually verify everything that can be visually verified and verify behavior with unit tests. The reviewer sub-agents should also visually verify anything that can be visually verified and inspect or run unit tests. A reviewer does not need visual proof or a new test just to raise a concern or flaw, but you must provide concrete visual verification (where visually verifiable) and unit-test evidence in order to prove any finding is untrue or genuinely fixed.",
    "",
    "You must iterate completely autonomously without human intervention until complete.",
  ].join("\n");
}

/** Detect an app-authored `/perfect` prompt, including one with an `Ultrathink:` prefix. */
export function parsePerfectRequestMessage(text: string): ParsedPerfectRequestMessage | null {
  const normalized = text.replace(/\r\n/gu, "\n").replace(ULTRATHINK_PROMPT_PREFIX, "");
  const head = `${PERFECT_PROMPT_PREFIX}\n\n`;
  if (!normalized.startsWith(head)) return null;
  const markerIndex = normalized.indexOf(PERFECT_INSTRUCTIONS_MARKER, head.length);
  if (markerIndex < 0) return null;
  const request = normalized.slice(head.length, markerIndex).trim();
  return {
    request: request.length > 0 && request !== PERFECT_CONTEXT_CLUES_REQUEST ? request : null,
  };
}
