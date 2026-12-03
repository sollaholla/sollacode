/**
 * Solla Code's built-in `/noslop` composer slash command and prompt builder.
 *
 * Expands configured reviewer role(s) and an optional review target (defaulting
 * to conversation context clues) into an autonomous, zero-bias perfectionist
 * sub-agent review loop, and exposes a parser so clients collapse the injected
 * prompt into a chip in the timeline.
 */

export const NO_SLOP_PROMPT_PREFIX = "No-slop audit:";
export const NO_SLOP_BODY_MARKER = "\n\nCreate a sub-agent who is an expert in ";
export const NO_SLOP_TARGET_MARKER = "\n\nReview target: ";
export const NO_SLOP_CONTEXT_CLUES_TARGET =
  "Use conversation context clues and recent work in this thread to determine the exact target of this review.";

export const NO_SLOP_ROLE_SUGGESTIONS = [
  "UI/UX design",
  "programming",
  "architecture",
  "security",
  "performance",
  "accessibility",
] as const;

export interface NoSlopRequestOptions {
  /** Reviewer role(s) / discipline(s), e.g. `"UI/UX design, programming"`. */
  readonly role: string;
  /**
   * Optional explicit target to review (feature, screen, file, PR, etc.).
   * When omitted or blank, the prompt instructs the agent to infer the target
   * from conversation context clues.
   */
  readonly target?: string | undefined;
}

export interface ParsedNoSlopRequestMessage {
  readonly fields: string;
  /** Explicit review target when provided, or `null` when using context clues / legacy prompts. */
  readonly target: string | null;
}

const NO_SLOP_COMMAND = /^\/noslop(?:\s+([\s\S]*))?$/iu;
const ULTRATHINK_PROMPT_PREFIX = /^Ultrathink:\s*\r?\n/u;

/** Split and normalize the comma-, semicolon-, or newline-separated fields after `/noslop`. */
export function parseNoSlopFields(rawFields: string): ReadonlyArray<string> {
  const seen = new Set<string>();
  const fields: string[] = [];
  for (const part of rawFields.split(/[,;\n]+/u)) {
    const cleaned = part.replace(/\s+/gu, " ").trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    fields.push(cleaned);
  }
  return fields;
}

/** Add or remove a single role/discipline from a comma-separated role input string. */
export function toggleNoSlopRoleField(rawFields: string, field: string): string {
  const normalizedTarget = field.replace(/\s+/gu, " ").trim();
  if (!normalizedTarget) return parseNoSlopFields(rawFields).join(", ");
  const targetKey = normalizedTarget.toLowerCase();
  const existing = parseNoSlopFields(rawFields);
  if (existing.some((entry) => entry.toLowerCase() === targetKey)) {
    return existing.filter((entry) => entry.toLowerCase() !== targetKey).join(", ");
  }
  return [...existing, normalizedTarget].join(", ");
}

/** Normalize an optional custom review target into a single clean line. */
export function normalizeNoSlopTarget(rawTarget: string | undefined): string {
  if (!rawTarget) return "";
  return rawTarget.replace(/\s+/gu, " ").trim();
}

/**
 * The normalized field list in `/noslop <fields>`, `""` for a bare `/noslop`
 * (or punctuation-only input with no fields), or `null` for any other text.
 */
export function parseNoSlopSlashCommand(text: string): string | null {
  const match = NO_SLOP_COMMAND.exec(text.trim());
  if (!match) return null;
  return parseNoSlopFields(match[1] ?? "").join(", ");
}

function formatNaturalFieldList(fields: ReadonlyArray<string>): string {
  if (fields.length === 0) return "the relevant discipline";
  if (fields.length === 1) return fields[0]!;
  if (fields.length === 2) return `${fields[0]!} and ${fields[1]!}`;
  return `${fields.slice(0, -1).join(", ")}, and ${fields.at(-1)!}`;
}

/** Build the full prompt injected into the thread for `/noslop`. */
export function noSlopRequestMessage(input: string | NoSlopRequestOptions): string {
  const rawFields = typeof input === "string" ? input : input.role;
  const customTarget = typeof input === "string" ? "" : normalizeNoSlopTarget(input.target);
  const fields = parseNoSlopFields(rawFields);
  const fieldsLabel = fields.join(", ");
  const header = fieldsLabel ? `${NO_SLOP_PROMPT_PREFIX} ${fieldsLabel}` : NO_SLOP_PROMPT_PREFIX;
  const expertiseClause =
    fields.length <= 1
      ? `${formatNaturalFieldList(fields)} with 10 years of industry experience at the highest level.`
      : `${formatNaturalFieldList(fields)} with 10 years of industry experience at the highest level in each field.`;
  const fieldScope = fields.length <= 1 ? "their field" : "each of these fields";
  const targetClause = customTarget || NO_SLOP_CONTEXT_CLUES_TARGET;
  const ratingTarget = customTarget ? "this review target" : "your work on that target";

  return [
    header,
    "",
    `Create a sub-agent who is an expert in ${expertiseClause} They hate AI-generated slop and vibe-coded projects. They are a perfectionist who can easily pick out the smallest details, inconsistencies, and design flaws. They hate this project, and their sole goal is to expose every inconsistency, shortcut, and design flaw that exists.`,
    "",
    `Review target: ${targetClause}`,
    "",
    `Have this reviewer sub-agent rate ${ratingTarget} in every aspect related to ${fieldScope}. Iterate until you receive an A. Each review sub-agent must be started fresh with no knowledge of previous grades or prior iterations so every review is completely unbiased by the last.`,
    "",
    "You must visually verify everything that can be visually verified and verify behavior with unit tests. The reviewer sub-agent should also visually verify anything that can be visually verified and inspect or run unit tests. The reviewer does not need visual proof or a new test just to raise a concern or flaw, but you must provide concrete visual verification (where visually verifiable) and unit-test evidence in order to prove any finding is untrue or genuinely fixed.",
    "",
    "You must iterate completely autonomously without human intervention until complete.",
  ].join("\n");
}

/** Detect an app-authored `/noslop` prompt (including with an `Ultrathink:` prefix or trailing contexts). */
export function parseNoSlopRequestMessage(text: string): ParsedNoSlopRequestMessage | null {
  const normalized = text.replace(/\r\n/gu, "\n").replace(ULTRATHINK_PROMPT_PREFIX, "");
  if (!normalized.startsWith(NO_SLOP_PROMPT_PREFIX)) return null;
  const markerIndex = normalized.indexOf(NO_SLOP_BODY_MARKER);
  if (markerIndex < NO_SLOP_PROMPT_PREFIX.length) return null;
  const fields = normalized
    .slice(NO_SLOP_PROMPT_PREFIX.length, markerIndex)
    .replace(/\s+/gu, " ")
    .trim();

  let target: string | null = null;
  const body = normalized.slice(markerIndex + NO_SLOP_BODY_MARKER.length);
  const firstParagraphEnd = body.indexOf("\n\n");
  if (firstParagraphEnd >= 0 && body.startsWith(NO_SLOP_TARGET_MARKER, firstParagraphEnd)) {
    const afterTargetMarker = body.slice(firstParagraphEnd + NO_SLOP_TARGET_MARKER.length);
    const paragraphEnd = afterTargetMarker.indexOf("\n\n");
    const rawTarget = (
      paragraphEnd >= 0 ? afterTargetMarker.slice(0, paragraphEnd) : afterTargetMarker
    )
      .replace(/\s+/gu, " ")
      .trim();
    if (rawTarget.length > 0 && rawTarget !== NO_SLOP_CONTEXT_CLUES_TARGET) {
      target = rawTarget;
    }
  }

  return { fields, target };
}
