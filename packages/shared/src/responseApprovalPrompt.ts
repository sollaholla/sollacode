import { MessageId, type UserInputQuestion } from "@t3tools/contracts";

import { AGENT_STOP_TOKEN, stripAgentStopToken } from "./agentMode.ts";

/**
 * Automatic "waiting for approval" prompt captured from an assistant response
 * that asks a user-directed question or explicitly waits for their input.
 *
 * Carried on a durable `user-input.requested` activity so desktop, web,
 * and push notifications surface the full preceding context
 * automatically without requiring an explicit approval tool call.
 */
export const RESPONSE_APPROVAL_QUESTION_ID = "t3_response_approval";
export const RESPONSE_APPROVAL_REQUEST_ID_PREFIX = "response-approval:";
export const RESPONSE_APPROVAL_APPROVE_CHOICE = "Approve";
export const RESPONSE_APPROVAL_DISMISS_CHOICE = "Dismiss";
export const RESPONSE_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX = "response-approval-response:";
export const RESPONSE_REQUEST_NUDGE_MESSAGE_ID_PREFIX = "response-request-nudge:";

export function responseRequestNudgeMessageId(messageId: string): MessageId {
  return MessageId.make(`${RESPONSE_REQUEST_NUDGE_MESSAGE_ID_PREFIX}${messageId}`);
}

export function isResponseRequestNudgeMessageId(messageId: string): boolean {
  return messageId.startsWith(RESPONSE_REQUEST_NUDGE_MESSAGE_ID_PREFIX);
}

/**
 * Builds the automated follow-up nudge sent when an assistant reply appears to
 * ask the user for input, approval, a choice, or a sign-in in plain prose.
 * Collapsed to a chip in the timeline; the agent can either call the right
 * structured card tool or dismiss a false positive.
 */
export function buildResponseRequestNudgePrompt(input: {
  readonly detectedKind: "sign-in" | "waiting-on-you" | "question";
  readonly excerpt: string;
  readonly agentMode?: boolean;
  readonly isCustomAgent?: boolean;
}): string {
  const excerpt = input.excerpt.trim();
  const detectedLead =
    input.detectedKind === "sign-in"
      ? `Solla auto-detected what looks like a sign-in request for the user in your last reply${excerpt ? ` ("${excerpt}")` : ""}.`
      : `Solla auto-detected what looks like a question, choice, or request for the user in your last reply${excerpt ? ` ("${excerpt}")` : ""}.`;

  const toolLines = [
    "- Multiple-choice, multi-select, or free-text question card: prefer your provider's native structured question tool when available (for example `AskUserQuestion`, `ask_question`, or `request_user_input`). If a native question tool is missing or unsupported in this session, fall back to the Solla host tool `ask_user_question` so the user still gets clean selectable options or a focused prompt card.",
    "- Action approval card: call `request_action_approval` when you need confirmation or corrections before a consequential external action (sending an email/message, posting/publishing, making a purchase, or changing an account), with the exact destination and content in `preview`.",
    '- Browser sign-in / credential card: if the browser profile already has a signed-in Google session on a Google sign-in / "Continue with Google" flow, try clicking through the account chooser / Continue flow first; otherwise call `preview_request_credentials` on the open sign-in tab when the user needs to sign in, enter a password/username/code, enable passkeys, or complete a manual/Google login (`kind: "password" | "username" | "code" | "passkey" | "person"`).',
    ...(input.isCustomAgent === true
      ? [
          '- Waiting-on-you blocker card: call `agent_workspace` with `action: "report_blocker"` (include `blockerUrl` and `blockerDetail`) when work is blocked on a standing user action.',
        ]
      : []),
    "- Contact change card: call `recommend_contact_change` when proposing to add or edit a contact.",
  ];

  const closingLines = [
    "If you want to send the user a structured follow-up card, call the appropriate tool now instead of leaving the request or numbered options only in prose. If a native tool is missing or rejected, fall back to the matching Solla host tool above.",
    "If this was a false positive (for example a status update, rhetorical question, or polite closing that does not need a card or user action), simply dismiss this nudge briefly without opening any card or repeating your previous reply.",
    ...(input.agentMode === true
      ? [
          `In Agent mode: if you raised a pending card or nothing else remains, end your message with \`${AGENT_STOP_TOKEN}\` on a new line by itself so Solla waits for the user instead of auto-continuing.`,
        ]
      : []),
  ];

  return [detectedLead, "Available user-card options:", ...toolLines, ...closingLines].join("\n");
}

/** Maximum characters preserved in the captured approval card context. */
export const MAX_RESPONSE_APPROVAL_CONTEXT_CHARS = 4_000;
/** Maximum characters for the single-line question preview. */
export const MAX_RESPONSE_APPROVAL_QUESTION_CHARS = 240;

export interface ResponseApprovalPrompt {
  readonly messageId: string;
  /** Concise question sentence extracted from the reply (used in notification previews). */
  readonly question: string;
  /** Full captured context: the previous prose paragraph and drafts/options up through the question. */
  readonly context: string;
  readonly kind?: "waiting-on-you";
}

export type ResponseApprovalAnswer =
  | { readonly status: "approved" }
  | { readonly status: "dismissed" }
  | { readonly status: "reply"; readonly text: string };

export function responseApprovalRequestId(messageId: string): string {
  return `${RESPONSE_APPROVAL_REQUEST_ID_PREFIX}${messageId}`;
}

export function isResponseApprovalRequestId(requestId: string): boolean {
  return requestId.startsWith(RESPONSE_APPROVAL_REQUEST_ID_PREFIX);
}

export function isResponseApprovalResponseMessageId(messageId: string): boolean {
  return messageId.startsWith(RESPONSE_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX);
}

export function isResponseApprovalQuestion(
  question: Pick<UserInputQuestion, "id"> | null | undefined,
): boolean {
  return question?.id === RESPONSE_APPROVAL_QUESTION_ID;
}

export function parseResponseApprovalPrompt(payload: unknown): ResponseApprovalPrompt | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }
  const raw = (payload as Record<string, unknown>).responseApproval;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (
    typeof record.messageId !== "string" ||
    record.messageId.trim().length === 0 ||
    typeof record.question !== "string" ||
    record.question.trim().length === 0 ||
    typeof record.context !== "string" ||
    record.context.trim().length === 0
  ) {
    return null;
  }
  return {
    messageId: record.messageId,
    question: record.question,
    context: record.context,
    ...(record.kind === "waiting-on-you" ? { kind: record.kind } : {}),
  };
}

export function responseApprovalTitle(
  prompt: Pick<ResponseApprovalPrompt, "kind"> | null | undefined,
): string {
  return prompt?.kind === "waiting-on-you" ? "Waiting on you" : "Waiting for approval";
}

export function buildResponseApprovalQuestion(prompt: ResponseApprovalPrompt): UserInputQuestion {
  return {
    id: RESPONSE_APPROVAL_QUESTION_ID,
    header: responseApprovalTitle(prompt),
    question: prompt.context,
    options: [
      ...(prompt.kind === "waiting-on-you"
        ? []
        : [
            {
              label: RESPONSE_APPROVAL_APPROVE_CHOICE,
              description: "Approve and let the agent proceed.",
            },
          ]),
      {
        label: RESPONSE_APPROVAL_DISMISS_CHOICE,
        description: "Dismiss this card without sending a reply.",
      },
    ],
    multiSelect: false,
  };
}

export function responseApprovalAnswerFromUnknown(
  answers: Readonly<Record<string, unknown>>,
): ResponseApprovalAnswer {
  const raw = answers[RESPONSE_APPROVAL_QUESTION_ID];
  if (typeof raw !== "string") return { status: "dismissed" };
  const answer = raw.trim();
  if (answer.length === 0) return { status: "dismissed" };
  if (answer.toLowerCase() === RESPONSE_APPROVAL_DISMISS_CHOICE.toLowerCase()) {
    return { status: "dismissed" };
  }
  if (answer.toLowerCase() === RESPONSE_APPROVAL_APPROVE_CHOICE.toLowerCase()) {
    return { status: "approved" };
  }
  return { status: "reply", text: answer };
}

type MarkdownBlockKind = "prose" | "leadin" | "list" | "quote" | "code" | "heading" | "hr";

interface MarkdownBlock {
  readonly raw: string;
  readonly kind: MarkdownBlockKind;
}

const HR_LINE_RE = /^(?:[-*_]\s*){3,}$/u;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/u;
const LIST_LINE_RE = /^\s*(?:[-*+•]|\d+[.)]|\[[ xX]\])\s+/u;
const QUOTE_LINE_RE = /^\s*>/u;
const HEADING_LINE_RE = /^\s*#{1,6}\s+/u;
const STANDALONE_BOLD_TITLE_RE = /^\*\*[^*\n]+\*\*:?$/u;

function parseMarkdownBlocks(text: string): ReadonlyArray<MarkdownBlock> {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    while (i < lines.length && lines[i]!.trim().length === 0) {
      i += 1;
    }
    if (i >= lines.length) break;

    const firstLine = lines[i]!;
    const fenceMatch = FENCE_OPEN_RE.exec(firstLine);
    if (fenceMatch) {
      const fenceMarker = fenceMatch[1]!;
      const fenceChar = fenceMarker[0]!;
      const fenceLen = fenceMarker.length;
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}\\s*$`, "u");
      const chunk = [firstLine];
      i += 1;
      while (i < lines.length) {
        chunk.push(lines[i]!);
        if (closeRe.test(lines[i]!)) {
          i += 1;
          break;
        }
        i += 1;
      }
      blocks.push({ raw: chunk.join("\n").trim(), kind: "code" });
      continue;
    }

    const chunk: string[] = [];
    while (i < lines.length && lines[i]!.trim().length > 0) {
      if (chunk.length > 0 && FENCE_OPEN_RE.test(lines[i]!)) {
        break;
      }
      chunk.push(lines[i]!);
      i += 1;
    }

    const raw = chunk.join("\n").trim();
    if (raw.length === 0) continue;
    blocks.push({ raw, kind: classifyBlock(chunk, raw) });
  }

  return blocks;
}

function classifyBlock(lines: ReadonlyArray<string>, raw: string): MarkdownBlockKind {
  const nonEmpty = lines.map((line) => line.trim()).filter((line) => line.length > 0);
  if (nonEmpty.length === 0) return "hr";
  if (nonEmpty.every((line) => HR_LINE_RE.test(line))) return "hr";
  if (nonEmpty.every((line) => HEADING_LINE_RE.test(line))) return "heading";
  if (nonEmpty.every((line) => QUOTE_LINE_RE.test(line))) return "quote";

  const listLineCount = nonEmpty.filter((line) => LIST_LINE_RE.test(line)).length;
  if (listLineCount > 0) {
    const firstIsLeadIn =
      nonEmpty.length >= 2 && !LIST_LINE_RE.test(nonEmpty[0]!) && nonEmpty[0]!.endsWith(":");
    const allRemainingListOrContinuation = lines
      .slice(firstIsLeadIn ? 1 : 0)
      .every((line) => LIST_LINE_RE.test(line) || /^\s{2,}\S/u.test(line));
    if (allRemainingListOrContinuation) {
      return "list";
    }
  }

  if (
    nonEmpty.length <= 2 &&
    raw.length <= 160 &&
    raw.endsWith(":") &&
    !maskNonQuestionContent(raw).includes("?")
  ) {
    return "leadin";
  }

  if (nonEmpty.length === 1 && STANDALONE_BOLD_TITLE_RE.test(nonEmpty[0]!)) {
    return "heading";
  }

  return "prose";
}

function maskRangeWithSpaces(match: string): string {
  return " ".repeat(match.length);
}

/**
 * Replaces URLs, code spans, and markdown link targets with spaces of the same
 * length so character indices stay aligned while `?` in URLs or code is ignored.
 */
function maskNonQuestionContent(text: string): string {
  return (
    text
      // Fenced code blocks
      .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/gu, maskRangeWithSpaces)
      // Inline code spans
      .replace(/`[^`\n]+`/gu, maskRangeWithSpaces)
      // Markdown link URLs: keep visible label, mask URL target
      .replace(/(\[[^\]]*\]\()([^)\s]+)(\))/gu, (_m, open: string, url: string, close: string) => {
        return `${open}${" ".repeat(url.length)}${close}`;
      })
      // Bare URLs
      .replace(/\b(?:https?:\/\/|www\.)\S+/giu, maskRangeWithSpaces)
      // Query-string path references like /api/items?page=2
      .replace(/(?:^|[\s(])\/[A-Za-z0-9._/-]+\?[A-Za-z0-9=&_%+.#-]+/gu, maskRangeWithSpaces)
  );
}

/**
 * Masks double/smart-quoted spans that sit inside a sentence so reported
 * questions (`They asked "Are you free?" and left.`) do not trigger false
 * positives, while preserving direct outer questions that end with a quote
 * (`Should I send "Will it catch up?"`).
 */
function maskEmbeddedQuotes(text: string): string {
  return text.replace(/(?:"[^"\n]{1,280}"|“[^”\n]{1,280}”)/gu, maskRangeWithSpaces);
}

const EXPLICIT_APPROVAL_QUESTION_RE =
  /^(?:(?:may|can|could|should|shall) i|(?:would you like|(?:do you )?want) me to)\b/iu;

const EXPLICIT_APPROVAL_OFFER_CUE = String.raw`(?:let\s+me\s+know|tell\s+me|say\s+the\s+word|ping\s+me|reply|message\s+me)`;
const EXPLICIT_APPROVAL_OFFER_WORDS_RE = new RegExp(
  String.raw`\b${EXPLICIT_APPROVAL_OFFER_CUE}\b`,
  "iu",
);
const EXPLICIT_APPROVAL_OFFER_RE = new RegExp(
  [
    String.raw`^(?:(?:just|please)\s+)?(?:`,
    // "Let me know if you want me to ...", "Tell me whether you'd like me to ...", "Let me know if I should ..."
    String.raw`${EXPLICIT_APPROVAL_OFFER_CUE}\s+(?:(?:if|whether)\s+(?:you(?:\s*['’]d|\s+would)?\s+(?:want|like|prefer)\s+(?:me|us)\s+to\b|(?:i|we)\s+should\b|you\s+(?:want|prefer)\s+(?:option|draft|version|choice|approach|path|plan)\b|you\s+approve\b)|(?:which|what|how)\b[^.!?\n]*\b(?:you(?:\s*['’]d|\s+would)\s+(?:like|prefer|want)|you\s+(?:want|prefer)|(?:i|we)\s+should)\b)|`,
    // Inverted form: "If you want me to ..., (just) let me know / say the word."
    String.raw`if\s+you(?:\s*['’]d|\s+would)?\s+(?:want|like|prefer)\s+(?:me|us)\s+to\b[^.!?\n]*,\s*(?:just\s+|please\s+)?${EXPLICIT_APPROVAL_OFFER_CUE}\b`,
    String.raw`)`,
  ].join(""),
  "iu",
);
const GENERIC_CLOSING_OFFER_RE = new RegExp(
  String.raw`\b(?:anything|something)\s+(?:else|further|more)\b|\b(?:do|change|adjust|tweak|modify|fix|check|update|add|revisit|help\s+with|look\s+(?:at|into))\s+anything(?:\s+(?:else|further|more|here|there))?(?:\s*,\s*(?:just\s+|please\s+)?${EXPLICIT_APPROVAL_OFFER_CUE})?[.!?:;\s]*$`,
  "iu",
);

function isExplicitApprovalOffer(sentence: string): boolean {
  return EXPLICIT_APPROVAL_OFFER_RE.test(sentence) && !GENERIC_CLOSING_OFFER_RE.test(sentence);
}

const DIRECT_USER_QUESTION_RE =
  /^(?:(?:can|could|would|will|should) you|do you (?:want|need|have|prefer|approve|agree|think)|(?:okay|ok) (?:to|if)|(?:is|would|does) (?:it|that) (?:okay|ok|work))\b/iu;
const DECISION_QUESTION_RE =
  /^(?:which|what|how|when|where)\b[^?]*\b(?:(?:do|would) you (?:want|need|like|prefer|choose|pick|think)|should (?:i|we))\b/iu;

const SENTENCE_BOUNDARY_RE = /[.!?][*_~"'”’)\]}>]*(?=\s|$)|\n/gu;
const CLOSING_WRAPPER_RE = /^[\s*_~)\]}>]*$/u;
const QUOTE_CLOSE_RE = /^[.!?]["”]/u;
const SIGN_IN_WORDS_RE = /\b(?:sign|log)(?:\s+back)?[ -]+in/iu;
const SIGN_IN_REQUEST_RE =
  /^(?:(?:to (?:continue|proceed|finish|resume),\s+)?please\s+(?:sign|log)(?:\s+back)?[ -]+in(?:to)?\b|(?:sign|log)(?:\s+back)?[ -]+(?:into|in\s+to)\s+your\b)/iu;

/** Find a direct request for the person to sign in, with no destination or secret fields. */
export function extractResponseSignInReason(rawText: string): string | null {
  if (!SIGN_IN_WORDS_RE.test(rawText)) return null;
  for (const block of parseMarkdownBlocks(stripAgentStopToken(rawText))) {
    if (block.kind === "code" || block.kind === "quote" || block.kind === "heading") continue;
    const masked = maskEmbeddedQuotes(maskNonQuestionContent(block.raw));
    for (const line of masked.split("\n")) {
      if (QUOTE_LINE_RE.test(line) || HEADING_LINE_RE.test(line)) continue;
      for (const sentence of line.split(SENTENCE_BOUNDARY_RE)) {
        const reason = formatQuestionPreview(sentence.trim().replace(LIST_LINE_RE, ""));
        if (SIGN_IN_REQUEST_RE.test(reason)) return reason;
      }
    }
  }
  return null;
}

interface QuestionMatch {
  readonly question: string;
  readonly end: number;
}

/** Scan the original Markdown at the same offsets as the masked text. */
function findQuestionsInBlock(block: MarkdownBlock): {
  readonly direct: QuestionMatch | null;
  readonly closing: QuestionMatch | null;
} {
  let direct: QuestionMatch | null = null;
  let closing: QuestionMatch | null = null;
  if (block.kind === "code" || block.kind === "hr" || block.kind === "quote") {
    return { direct, closing };
  }

  const masked = maskNonQuestionContent(block.raw);
  const mayContainOffer = EXPLICIT_APPROVAL_OFFER_WORDS_RE.test(masked);
  if (!masked.includes("?") && !mayContainOffer) return { direct, closing };
  const unquoted = maskEmbeddedQuotes(masked);

  const inspectSegment = (
    start: number,
    end: number,
    punctuation: string | undefined,
    lineStart: number,
    insideQuote: boolean,
  ) => {
    const line = block.raw.slice(lineStart, end);
    if (QUOTE_LINE_RE.test(line) || HEADING_LINE_RE.test(line)) return;
    const question = block.raw.slice(start, end).trim().replace(LIST_LINE_RE, "");
    if (question.length === 0) return;
    const opening = formatQuestionPreview(question);
    const unquotedOpening = formatQuestionPreview(
      unquoted.slice(start, end).trim().replace(LIST_LINE_RE, ""),
    );
    const isOffer =
      mayContainOffer &&
      block.kind !== "heading" &&
      unquotedOpening.length > 0 &&
      isExplicitApprovalOffer(unquotedOpening);

    if (punctuation === "?") {
      const isDirect =
        EXPLICIT_APPROVAL_QUESTION_RE.test(opening) ||
        DIRECT_USER_QUESTION_RE.test(opening) ||
        DECISION_QUESTION_RE.test(opening) ||
        isOffer;
      if (isDirect) {
        direct = { question, end };
      } else if (
        !insideQuote &&
        block.kind !== "heading" &&
        opening.length > 1 &&
        CLOSING_WRAPPER_RE.test(block.raw.slice(end))
      ) {
        closing = { question, end };
      }
    } else if (isOffer) {
      direct = { question, end };
    }
  };

  let sentenceStart = 0;
  let lineStart = 0;
  for (const boundary of masked.matchAll(SENTENCE_BOUNDARY_RE)) {
    const index = boundary.index;
    const punctuation = boundary[0][0];
    const insideQuote = unquoted[index] === " " && punctuation !== "\n";
    if (insideQuote && !QUOTE_CLOSE_RE.test(boundary[0])) continue;

    const boundaryEnd = index + boundary[0].length;
    const end = punctuation === "\n" ? index : boundaryEnd;
    inspectSegment(sentenceStart, end, punctuation, lineStart, insideQuote);
    sentenceStart = boundaryEnd;
    if (punctuation === "\n") lineStart = boundaryEnd;
  }

  if (mayContainOffer && sentenceStart < block.raw.length) {
    inspectSegment(sentenceStart, block.raw.length, undefined, lineStart, false);
  }

  return { direct, closing };
}

function captureThroughQuestion(block: MarkdownBlock, question: QuestionMatch): string {
  const lines = block.raw.slice(question.end).split("\n");
  const options: string[] = [];
  // Keep a list or draft that starts on the next line of the same block.
  for (const line of lines.slice(1)) {
    const isOption = LIST_LINE_RE.test(line) || QUOTE_LINE_RE.test(line);
    if (!isOption && !(options.length > 0 && /^\s{2,}\S/u.test(line))) break;
    options.push(line);
  }
  return [block.raw.slice(0, question.end), ...options].join("\n");
}

function formatQuestionPreview(question: string): string {
  const compact = question
    .replace(/[*_`#>]+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (compact.length <= MAX_RESPONSE_APPROVAL_QUESTION_CHARS) return compact;
  return `${compact.slice(0, MAX_RESPONSE_APPROVAL_QUESTION_CHARS - 1).trimEnd()}…`;
}

function boundCapturedContext(blocks: ReadonlyArray<string>): string {
  const joined = blocks.join("\n\n").trim();
  if (joined.length <= MAX_RESPONSE_APPROVAL_CONTEXT_CHARS) return joined;

  // Preserve the newest blocks (drafts/options + question) and trim the
  // earliest block from the front if needed.
  const kept: string[] = [];
  let used = 0;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const part = blocks[i]!;
    const separatorLen = kept.length > 0 ? 2 : 0;
    const remaining = MAX_RESPONSE_APPROVAL_CONTEXT_CHARS - used - separatorLen;
    if (remaining <= 0) break;
    if (part.length <= remaining) {
      kept.unshift(part);
      used += part.length + separatorLen;
    } else if (kept.length === 0) {
      // Even the final block alone is oversized: keep its tail up to the question.
      const slice = part.slice(-(remaining - 1)).trimStart();
      kept.unshift(`…${slice}`);
      break;
    } else if (remaining >= 80) {
      const tail = part.slice(-(remaining - 1));
      const wordBreak = tail.search(/\s/u);
      const cleanTail = wordBreak > 0 && wordBreak < 40 ? tail.slice(wordBreak + 1) : tail;
      kept.unshift(`…${cleanTail.trimStart()}`);
      break;
    } else {
      break;
    }
  }
  return kept.join("\n\n").trim();
}

const MAX_SUPPORTING_BLOCKS_BEFORE_QUESTION = 6;
const WAITING_ON_YOU_WORDS_RE =
  /\b(?:wait(?:ing)?|awaiting|standing by|blocked|blockers?|need(?:s|ed)?|require[ds]?|requiring|owe|your\s+(?:turn|call)|over\s+to\s+you|for\s+you|from\s+you|tell\s+me|let\s+me\s+know|ping\s+me|reply|message\s+me|say\s+the\s+word|give\s+me\s+a\s+shout|confirm(?:ation)?|approve|decide|choose|advise)\b/iu;
const CONFIG_ITEM = String.raw`(?:(?:(?:access|api|auth|bearer|refresh|session)[ -])?tokens?|passwords?|credentials?|secrets?|(?:api|access|private|public|ssh(?:[ -]public)?)[ -]keys?|environment variables?|config(?:uration)? files?)`;
const FORMATTED_CONFIG_ITEM_RE = new RegExp("([`*_]{1,3})" + CONFIG_ITEM + "\\1", "giu");
/** Exclude compounds like "your verification token" where the action word modifies a setting. */
const OWED_BY_YOU = String.raw`(?:input|action|decision|approval|confirmation|reply|response|answer|attention|help|eyes?|look|review|check|call|choice|pick|word|feedback|signature|blessing|take|verification|go[- ]ahead|green light|ok(?:ay)?|sign[- ]?(?:in|off)|log[- ]?in)(?!(?:\*\*|__)?[\s-]+${CONFIG_ITEM}\b)`;
const NEEDS_YOU = String.raw`needs\s+(?:you|your\s+${OWED_BY_YOU})`;
const WAITING_TIME = String.raw`(?:today|tonight|tomorrow|(?:right\s+)?now|here|(?:this|next)\s+(?:morning|afternoon|evening|week|month))`;
const WAITING_SCOPE = String.raw`(?:to|for|before|on|about|in|at|of|by|from|with)`;
const SHORT_LABEL = String.raw`[\p{L}\p{N}][\p{L}\p{N} '’/-]{0,63}`;
// An open label can have modifiers before the technical noun. Stop checking at the label colon.
const ACTION_LABEL = String.raw`(?![^:\n]{0,63}\b${CONFIG_ITEM}\b)${SHORT_LABEL}`;
const HEADING_PARENTHETICAL = String.raw`(?:\s*\([^()\n]{1,64}\))?`;
/** Consume short qualifiers in a heading so its separator still introduces the preview. */
const WAITING_HEADING_END = String.raw`(?:\s+${WAITING_TIME})?(?:\s+${WAITING_SCOPE}\s+${SHORT_LABEL})?${HEADING_PARENTHETICAL}(?:\*\*|__)?(?=$|\s*[:–—-])`;
/** Where a waiting status ends: a separator, the sentence end, or a linking word. */
const WAITING_STATUS_END = String.raw`(?:\*\*|__)?(?=$|\s*[:–—(\-]|[.,;?!](?:\s|$)|\s+(?:${WAITING_TIME}|${WAITING_SCOPE}|whether|if|so|and|since|because|once)\b)`;
/**
 * Any subject for a "... is waiting on you" / "... needs your go-ahead" claim,
 * as long as it does not negate it ("nothing", "no longer"), describe a
 * category ("which of those items are waiting on you") or open a condition
 * ("if the heading needs your OK, it asks first"). Keep Markdown prefixes
 * outside the subject so backtracking cannot hide a leading "No" or "If".
 */
const WAITING_SUBJECT = String.raw`(?![\s*#>‘'"]|__|[-+•]\s)(?!(?:no|nothing|nobody|none|no\s+one|if|when|whenever|unless|once|whether)\b)(?:(?!\b(?:not|never|no\s+longer|nothing|nobody|which|whichever|what|whatever)\b)(?:[^.!?:;()\n]|\.(?=\S))){1,120}?`;
const WAITING_ON_YOU_STATUS_RE = new RegExp(
  [
    String.raw`^([ \t]*(?:(?:#{1,6}|[-*+•]|\d+[.)])\s+)?)(?:\*\*|__)?`,
    String.raw`(?:`,
    // "You still need ..." / "You still owe ..."
    String.raw`you\s+still\s+(?:need|owe)\b(?!(?:\*\*|__)?[ \t]+(?:no|not|nothing|zero)\b)(?:\*\*|__)?|`,
    // "What I/we (still) need from you: ..."
    String.raw`what\s+(?:i|we)\s+(?:still\s+)?need\s+from\s+you(?:\s+(?:now|next|here))?(?:\*\*|__)?(?=$|\s*[:–—(\-]|[.,;?!](?:\s|$)|\s+(?:is|now|next|before|to)\b)|`,
    // "What still needs your eye today (Thu Dec 31):" or "Still needs you".
    String.raw`(?:what\s+)?(?:still\s+)?${NEEDS_YOU}${WAITING_HEADING_END}|`,
    // Broader phrases like "What needs your final say" require a colon or a bold heading.
    String.raw`(?:what\s+(?:still\s+)?|still\s+)needs\s+your\s+${ACTION_LABEL}${HEADING_PARENTHETICAL}(?:(?:\*\*|__)(?=$|\s*:)|(?=\s*:))|`,
    String.raw`(?:still\s+)?${NEEDS_YOU}(?:\*\*|__)?(?=[.,!?]?(?:\s|$))|`,
    String.raw`(?:this|it|the\s+(?:work|task))\s+(?:still\s+)?needs\s+(?:you\s+to\b|your\s+${OWED_BY_YOU}\b)(?:\*\*|__)?|`,
    // Explicit human-action lead-ins / labels ("Action needed from you:", "One decision for you", "Needs you:", "Your turn:")
    String.raw`your\s+call(?:\*\*|__)?(?=\s*(?:[:–—-]|$))|`,
    String.raw`(?:(?:the\s+)?(?:(?:one|only|single|next|last|final|remaining)\s+)?(?:step|thing|action|input|help|decision|approval|confirmation|sign[- ]?in|log[- ]?in)\s+(?:(?:still\s+)?(?:needed|required)\s+from\s+you|(?:i|we)\s+(?:still\s+)?need\s+from\s+you|for\s+you\s+to\s+(?:do|take|complete|finish))|(?:needed|required)\s+from\s+you|(?:(?:the\s+)?(?:(?:one|a|only|single|next|last|final|remaining|open)\s+)?(?:quick\s+)?(?:(?:step|thing|action)\s+from\s+you|(?:decision|decisions|question|questions)\s+(?:for|from)\s+you))(?=(?:\*\*|__)?(?:\s*[:–—-]|\s*$))|your\s+(?:action|input|help|decision|approval|confirmation|sign[- ]?in|log[- ]?in|attention)\s+(?:is\s+)?(?:needed|required)|(?:your\s+turn|over\s+to\s+you)(?=(?:\*\*|__)?\s*[:–—-]|(?:\*\*|__)?[.,!?]?(?:\s|$)))(?:\*\*|__)?|`,
    // Broadened "waiting on / blocked on / awaiting / standing by" for you or a step from you
    String.raw`(?:(?:I(?:['’]m| am|['’]ll| will)|We(?:['’]re| are|['’]ll| will)|(?:The\s+)?(?:work|task|job|build|deploy(?:ment)?|release|update|download|upload|install(?:ation)?|process|rest|thread|agent|app|script|setup|migration|fix|pr|check|pipeline)|This|It|Everything)(?:\s+(?:is|remains)|['’]s)?\s+)?`,
    String.raw`(?:still\s+|currently\s+|now\s+)?`,
    String.raw`(?:(?:wait(?:ing)?\s+(?:on|for)|blocked\s+(?:on|by))\s+(?:you|(?:(?:a|one|this|that|some|the)\s+)?(?:(?:quick|manual|final|single|remaining|last|next)\s+)?(?:step|action|thing|change|sign[- ]?in|log[- ]?in|confirmation|input|reply|response|answer|decision|approval|go[- ]ahead|green light|ok(?:ay)?)\s+from\s+you)|(?:wait(?:ing)?\s+(?:on|for)|blocked\s+(?:on|by)|awaiting|standing\s+by\s+for)\s+your\s+(?:call|go[- ]ahead|go(?:/|[- ]or[- ])no[- ]go|green light|decision|approval|confirmation|input|reply|response|answer|sign[- ]off|sign[- ]in|log[- ]?in|direction|instructions?|help|action|turn|next\s+step))`,
    String.raw`(?:\*\*|__)?(?=$|\s*[:–—(\-]|[.,;?!](?:\s|$)|\s+(?:to|for|before|on|about|whether|if|so|and)\b)|`,
    // A stated blocker. Agent mode tells models to stop only for "a concrete
    // blocker [that] truly requires user input", and they echo it back:
    // "Concrete blocker requiring your input: ...".
    String.raw`(?:(?:the|a|one|my)\s+)?(?:(?:concrete|current|remaining|only|last|final|open|hard|single)\s+)?blockers?\s+(?:that\s+)?(?:requir(?:es|e|ing)|need(?:s|ing)?)\s+your\s+${OWED_BY_YOU}${WAITING_STATUS_END}|`,
    // Any subject that is waiting on the person: "Windows is still waiting on
    // your go-ahead", "Two things are waiting on you:", "Going to production
    // needs your go-ahead." Not a relative clause ("anything that needs your
    // decision"). Keep "still" with the verb so it cannot hide a preceding "that".
    String.raw`${WAITING_SUBJECT}(?<!\s|\b(?:that|which|what|whatever|anything|something|everything|still))\s+(?:(?:is|are|remains?)\s+(?:still\s+|currently\s+|now\s+)?(?:(?:waiting|blocked)\s+(?:on|for)\s+(?:you\b|your\s+${OWED_BY_YOU})|awaiting\s+your\s+${OWED_BY_YOU})|(?:still\s+)?(?:needs|requires)\s+your\s+${OWED_BY_YOU})${WAITING_STATUS_END}|`,
    // A request put to the person outright: "**Please confirm:** ...",
    // "Confirmation needed: ...", "Please approve the plan.", "Please decide
    // which ...". Past tense ("Confirmed:") and mid-sentence uses do not match.
    String.raw`(?:please\s+(?:confirm|approve|decide|choose|advise)\b|(?:please\s+)?confirm(?:ation(?:\s+(?:needed|required))?)?(?=(?:\*\*|__)?\s*(?:[:–—-]|$)))(?:\*\*|__)?|`,
    // Direct imperative request ("I need you to ...", "I'll need you to ...")
    String.raw`(?:I|We)(?:['’]ll|\s+will|\s+still|\s+just)?\s+need\s+you\s+to\b(?!(?:\*\*|__)?[ \t]+(?:do\s+nothing|ignore)\b)(?:\*\*|__)?|`,
    // Explicit completion handoff ("Tell me when that's done", "Let me know once you've signed back in")
    String.raw`((?:tell\s+me|let\s+me\s+know|ping\s+me|reply|message\s+me|say\s+the\s+word|give\s+me\s+a\s+shout)\s+(?:when|once|as\s+soon\s+as)\s+(?:(?:that|it)['’]?s|this\s+is|you(?:['’]?re|\s+are)|you(?:['’]?ve|\s+have))\s+(?:done|finished|complete|completed|ready|signed(?:\s+back)?\s+in|logged(?:\s+back)?\s+in|back\s+in|switched|approved|confirmed|updated|saved|uploaded|installed|unlocked|set|good\s+to\s+go|clicked|tapped|entered|submitted|sent|run|restarted|chosen|picked|decided)\b)(?:\*\*|__)?`,
    String.raw`)`,
  ].join(""),
  "iu",
);
const WAITING_ON_YOU_SEPARATOR_RE = /^\s*[:–—-](?:\*\*|__)?\s*/u;
const CLOCK_COLON_RE = /(?<=\b(?:[01]?\d|2[0-3])):(?=[0-5]\d(?!\d))/gu;

function findWaitingStatus(block: MarkdownBlock) {
  if (block.kind === "quote" || block.kind === "code") return null;
  const lines = block.raw.split("\n");
  for (const [lineIndex, line] of lines.entries()) {
    if (QUOTE_LINE_RE.test(line) || !WAITING_ON_YOU_WORDS_RE.test(line)) continue;
    // Keep configuration nouns visible to both guards before masking inline code.
    const normalized = line.replace(FORMATTED_CONFIG_ITEM_RE, (item) =>
      item.replace(/[`*_]/gu, " "),
    );
    // Hide the colon inside "by 5:00 PM:" while keeping offsets into the original line.
    const masked = maskEmbeddedQuotes(maskNonQuestionContent(normalized)).replace(
      CLOCK_COLON_RE,
      " ",
    );
    for (const boundary of masked.matchAll(
      /(?:^|[.!?][ \t]+|[,;][ \t]+(?:and[ \t]+)?(?=it(?:['’]s| is)\s)|\((?=(?<aside>[^()]*)\)))/gu,
    )) {
      const start = boundary.index + boundary[0].length;
      const aside = boundary.groups?.aside;
      const end = aside === undefined ? line.length : start + aside.length;
      const status = WAITING_ON_YOU_STATUS_RE.exec(masked.slice(start, end));
      if (status === null) continue;
      const tail = line.slice(start + status[0].length, end);
      const separator = WAITING_ON_YOU_SEPARATOR_RE.exec(tail);
      const details = separator === null ? tail : tail.slice(separator[0].length);
      const emptyDetails = /^[\s.!?*_]*$/u.test(details);
      // Both a plain list lead-in and a bold heading can share a block with their details.
      if (lineIndex === 0 && start === 0 && emptyDetails && lines.length > 1) {
        return { prompt: lines.slice(1).join("\n"), standalone: false };
      }
      const matchedHandoffOnly = status[2] !== undefined && start > 0;
      return {
        prompt:
          separator !== null
            ? details
            : matchedHandoffOnly
              ? line.trim()
              : line.slice(start + status[1]!.length, end),
        standalone: block.kind === "leadin" || emptyDetails,
      };
    }
  }
  return null;
}

/**
 * Inspects a completed assistant reply and returns the captured context (from
 * the previous prose paragraph up through the question, including any
 * intervening drafts/options) when the reply asks the person for a decision or
 * approval; otherwise returns `null`.
 */
export function extractResponseApprovalPrompt(rawText: string): {
  readonly question: string;
  readonly context: string;
  readonly kind?: "waiting-on-you";
} | null {
  const cleaned = stripAgentStopToken(rawText).trim();
  const mayContainWaitingStatus = WAITING_ON_YOU_WORDS_RE.test(cleaned);
  if (cleaned.length < 4 || (!cleaned.includes("?") && !mayContainWaitingStatus)) {
    return null;
  }

  const allBlocks = parseMarkdownBlocks(cleaned);
  let lastIdx = allBlocks.length - 1;
  while (lastIdx >= 0 && allBlocks[lastIdx]!.kind === "hr") {
    lastIdx -= 1;
  }
  if (lastIdx < 0) return null;

  const blocks = allBlocks.slice(0, lastIdx + 1);
  let waitingIndex = -1;
  let waitingStatus: ReturnType<typeof findWaitingStatus> = null;
  if (mayContainWaitingStatus) {
    for (let i = lastIdx; i >= 0; i -= 1) {
      waitingStatus = findWaitingStatus(blocks[i]!);
      if (waitingStatus !== null) {
        waitingIndex = i;
        break;
      }
    }
  }
  let questionBlockIdx = -1;
  let match: QuestionMatch | null = null;
  let closing: QuestionMatch | null = null;
  for (let i = lastIdx; i >= 0; i -= 1) {
    const questions = findQuestionsInBlock(blocks[i]!);
    if (i === lastIdx) closing = questions.closing;
    if (questions.direct !== null) {
      questionBlockIdx = i;
      match = questions.direct;
      break;
    }
  }
  if (match === null && closing !== null) {
    questionBlockIdx = lastIdx;
    match = closing;
  }

  if (match === null && waitingStatus === null) return null;
  const firstPromptIndex =
    waitingIndex < 0
      ? questionBlockIdx
      : Math.min(waitingIndex, questionBlockIdx < 0 ? waitingIndex : questionBlockIdx);
  let questionContextEnd = Math.max(questionBlockIdx, waitingIndex);
  while (questionContextEnd >= 0 && questionContextEnd < lastIdx) {
    const next = blocks[questionContextEnd + 1]!;
    if (next.kind !== "list" && next.kind !== "quote") break;
    questionContextEnd += 1;
  }
  const end = Math.max(questionContextEnd, waitingIndex + (waitingStatus?.standalone ? 1 : 0));

  // Walk backwards from the question block past any supporting blocks
  // (lists, lead-ins, quotes, code snippets, headings) to capture the
  // preceding prose paragraph along with the drafts/options leading up to the
  // question.
  let captureStartIdx = firstPromptIndex;
  if (firstPromptIndex > 0) {
    let supportingCount = 0;
    for (let i = firstPromptIndex - 1; i >= 0; i -= 1) {
      const block = blocks[i]!;
      if (block.kind === "hr") {
        break;
      }
      captureStartIdx = i;
      if (block.kind === "prose") {
        break;
      }
      supportingCount += 1;
      if (supportingCount >= MAX_SUPPORTING_BLOCKS_BEFORE_QUESTION) {
        break;
      }
    }
  }

  const capturedBlocks = blocks
    .slice(captureStartIdx, end + 1)
    .map((block, offset) =>
      match !== null &&
      captureStartIdx + offset === questionBlockIdx &&
      questionBlockIdx > waitingIndex
        ? captureThroughQuestion(block, match)
        : block.raw,
    );
  const context = boundCapturedContext(capturedBlocks);
  let preview = match?.question;
  if (preview !== undefined && waitingStatus !== null) {
    const statusInQuestion = findWaitingStatus({ raw: preview, kind: "prose" });
    if (statusInQuestion !== null) preview = statusInQuestion.prompt;
  }
  const standaloneFollowup =
    waitingStatus?.standalone && waitingIndex + 1 < blocks.length
      ? blocks[waitingIndex + 1]?.raw
      : undefined;
  const question = formatQuestionPreview(
    preview || waitingStatus?.prompt || standaloneFollowup || "Waiting on you",
  );
  if (context.length === 0 || question.length === 0) {
    return null;
  }
  return { question, context, ...(waitingStatus === null ? {} : { kind: "waiting-on-you" }) };
}

/**
 * True when an assistant reply explicitly asks the person to sign in or states
 * that work is waiting on a step from them. Used to prevent Agent-mode
 * continuation and browser-tab cleanup from stomping over a human handoff.
 */
export function hasResponseWaitingOnPerson(rawText: string): boolean {
  if (extractResponseSignInReason(rawText) !== null) return true;
  return extractResponseApprovalPrompt(rawText)?.kind === "waiting-on-you";
}

/** Only explicit requests should interrupt the person while the agent is still working. */
export function isLiveResponseApprovalPrompt(
  prompt: Pick<ResponseApprovalPrompt, "kind" | "question">,
) {
  return (
    prompt.kind === "waiting-on-you" ||
    EXPLICIT_APPROVAL_QUESTION_RE.test(prompt.question) ||
    isExplicitApprovalOffer(prompt.question)
  );
}
