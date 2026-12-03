/**
 * Which of the person's messages a reply answers.
 *
 * An agent names the message by id, or by quoting it. A quote is matched
 * against the person's own messages only, never by bare substring: a short
 * quote ("no", "do it") must be a whole message, because inside longer
 * messages it would match words like "know" or "not"; a longer quote must
 * appear on word boundaries. When more than one message fits, nothing is
 * chosen: the candidates go back to the agent, each with the agent message it
 * followed, so it can tell which "no" answered what and pass that id.
 */

/** A message of the chat, oldest first, as the resolver sees it. */
export interface ReplyThreadMessage {
  readonly messageId: string;
  readonly role: string;
  readonly text: string;
  readonly createdAt: string;
  /** Written by the person: not app-authored, not from another chat. */
  readonly fromPerson: boolean;
}

export interface ReplyCandidate {
  readonly messageId: string;
  readonly createdAt: string;
  readonly preview: string;
  /** The start of the agent message it followed, to tell short answers apart. */
  readonly after: string | null;
}

export type ReplyTargetResolution =
  | { readonly _tag: "Found"; readonly messageId: string; readonly text: string }
  | { readonly _tag: "Ambiguous"; readonly candidates: ReadonlyArray<ReplyCandidate> }
  | { readonly _tag: "NotFound"; readonly reason: string };

/** A quote shorter than this, or a single word, must be the whole message. */
export const MIN_PARTIAL_QUOTE_CHARS = 12;
const MAX_CANDIDATES = 6;
const PREVIEW_CHARS = 120;
const AFTER_CHARS = 100;

/** Folds the differences a model's copy of a message tends to introduce. */
export function normalizeForMatch(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[‘’‛]/gu, "'")
    .replace(/[“”‟]/gu, '"')
    .replace(/[–—]/gu, "-")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

/** A quote as the agent wrote it, without the quote marks or ellipses around it. */
function cleanQuote(quote: string): string {
  return normalizeForMatch(quote)
    .replace(/^(?:["'`]|\.{3}|…)+/u, "")
    .replace(/(?:["'`]|\.{3}|…)+$/u, "")
    .trim();
}

const isWordChar = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}_]/u.test(char);

/** Whether `needle` appears in `haystack` without starting or ending mid-word. */
export function containsAsWords(haystack: string, needle: string): boolean {
  if (needle.length === 0) return false;
  for (let from = 0; ; ) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return false;
    const startsClean = !isWordChar(needle[0]) || !isWordChar(haystack[at - 1]);
    const endsClean = !isWordChar(needle.at(-1)) || !isWordChar(haystack[at + needle.length]);
    if (startsClean && endsClean) return true;
    from = at + 1;
  }
}

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
};

/** The start of a message, as a reply's "replying to" line shows it. */
export function replyExcerpt(text: string, maxChars: number): string {
  return clip(text, maxChars);
}

function candidatesFrom(
  messages: ReadonlyArray<ReplyThreadMessage>,
  matches: ReadonlyArray<ReplyThreadMessage>,
): ReadonlyArray<ReplyCandidate> {
  const ids = new Set(matches.map((message) => message.messageId));
  const candidates: ReplyCandidate[] = [];
  let lastAgent: ReplyThreadMessage | null = null;
  for (const message of messages) {
    if (ids.has(message.messageId)) {
      candidates.push({
        messageId: message.messageId,
        createdAt: message.createdAt,
        preview: clip(message.text, PREVIEW_CHARS),
        after: lastAgent === null ? null : clip(lastAgent.text, AFTER_CHARS),
      });
    }
    if (message.role === "assistant" && message.text.trim().length > 0) lastAgent = message;
  }
  return candidates.toReversed().slice(0, MAX_CANDIDATES);
}

export function resolveReplyTarget(
  messages: ReadonlyArray<ReplyThreadMessage>,
  target: { readonly messageId?: string | undefined; readonly quote?: string | undefined },
): ReplyTargetResolution {
  const fromPerson = messages.filter((message) => message.fromPerson);
  if (target.messageId !== undefined) {
    const message = fromPerson.find((entry) => entry.messageId === target.messageId);
    return message === undefined
      ? {
          _tag: "NotFound",
          reason: `No message from the person in this chat has id ${target.messageId}.`,
        }
      : { _tag: "Found", messageId: message.messageId, text: message.text };
  }
  const wanted = cleanQuote(target.quote ?? "");
  if (wanted.length === 0) {
    return { _tag: "NotFound", reason: "Pass messageId, or a quote copied from the message." };
  }
  const pick = (matches: ReadonlyArray<ReplyThreadMessage>): ReplyTargetResolution | null => {
    if (matches.length === 0) return null;
    if (matches.length === 1) {
      const [only] = matches;
      return { _tag: "Found", messageId: only!.messageId, text: only!.text };
    }
    return { _tag: "Ambiguous", candidates: candidatesFrom(messages, matches) };
  };
  const exact = pick(fromPerson.filter((message) => normalizeForMatch(message.text) === wanted));
  if (exact !== null) return exact;
  const isShort = wanted.length < MIN_PARTIAL_QUOTE_CHARS || !wanted.includes(" ");
  if (isShort) {
    return {
      _tag: "NotFound",
      reason: `No message from the person is exactly "${clip(wanted, 60)}". A quote this short must be the whole message; quote more of it, or pass messageId.`,
    };
  }
  return (
    pick(
      fromPerson.filter((message) => containsAsWords(normalizeForMatch(message.text), wanted)),
    ) ?? {
      _tag: "NotFound",
      reason: `No message from the person contains "${clip(wanted, 60)}". Copy the words exactly, or pass messageId.`,
    }
  );
}
