/**
 * Reader for prompts sent by the retired `/noslop` command, which `/perfect`
 * replaced (see `perfect.ts`). Old chats still hold them, and clients collapse
 * them into a chip.
 */

export const NO_SLOP_PROMPT_PREFIX = "No-slop audit:";
export const NO_SLOP_BODY_MARKER = "\n\nCreate a sub-agent who is an expert in ";
export const NO_SLOP_TARGET_MARKER = "\n\nReview target: ";
export const NO_SLOP_CONTEXT_CLUES_TARGET =
  "Use conversation context clues and recent work in this thread to determine the exact target of this review.";

export interface ParsedNoSlopRequestMessage {
  readonly fields: string;
  /** Explicit review target when provided, or `null` when using context clues / legacy prompts. */
  readonly target: string | null;
}

const ULTRATHINK_PROMPT_PREFIX = /^Ultrathink:\s*\r?\n/u;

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
