/**
 * Turns a transcript selection or message excerpt into a markdown blockquote in
 * the composer and parks the cursor on a blank line beneath it, so the user can
 * start typing a reply right away.
 */

/** Trailing blank line the cursor lands on, after the quote block. */
const QUOTE_TRAILER = "\n\n";

/** Default character ceiling when replying to a whole non-self message. */
export const REPLY_QUOTE_MAX_CHARS = 240;

/**
 * Truncates message text for a one-click Reply quote, capping at `maxChars`
 * with a clean word-boundary break and trailing `...`.
 */
export function truncateReplyQuote(text: string, maxChars: number = REPLY_QUOTE_MAX_CHARS): string {
  const normalized = text
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (normalized.length === 0) return "";
  if (normalized.length <= maxChars) return normalized;
  const budget = Math.max(1, maxChars - 3);
  let slice = normalized.slice(0, budget);
  // Avoid chopping the final word in half when a whitespace boundary is nearby.
  const nextChar = normalized[budget];
  if (nextChar !== undefined && !/\s/.test(nextChar)) {
    const lastBreak = Math.max(slice.lastIndexOf(" "), slice.lastIndexOf("\n"));
    if (lastBreak > Math.max(0, budget - 40)) {
      slice = slice.slice(0, lastBreak);
    }
  }
  return `${slice.trimEnd()}...`;
}

export function formatQuoteBlock(selection: string): string {
  // Normalise line endings first so CRLF input cannot produce stray `> \r` rows.
  const normalized = selection.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
  if (normalized.length === 0) return "";
  return (
    normalized
      .split("\n")
      // A blank line inside a quote must stay `>` rather than `> `, otherwise the
      // trailing space renders as an unwanted hard break in some markdown parsers.
      .map((line) => (line.trim().length === 0 ? ">" : `> ${line}`))
      .join("\n")
  );
}

/**
 * Appends a quote to whatever is already drafted. Returns the new prompt and
 * the cursor offset, which is always the very end — the blank line under the
 * quote.
 */
export function buildQuotedPrompt(input: { readonly prompt: string; readonly selection: string }): {
  readonly prompt: string;
  readonly cursor: number;
} {
  const quote = formatQuoteBlock(input.selection);
  if (quote.length === 0) {
    return { prompt: input.prompt, cursor: input.prompt.length };
  }
  const existing = input.prompt.replace(/\s+$/, "");
  // Separate an existing draft from the quote by a blank line so the two do not
  // merge into one paragraph.
  const prefix = existing.length > 0 ? `${existing}\n\n` : "";
  const prompt = `${prefix}${quote}${QUOTE_TRAILER}`;
  return { prompt, cursor: prompt.length };
}
