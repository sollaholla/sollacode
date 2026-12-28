import { ACTION_APPROVAL_CHOICE, isActionApprovalQuestion } from "./actionApproval.ts";
import { AGENT_FALLBACK_ANSWER } from "./agentModeAnswer.ts";
import { parseContactChangeRequest } from "./contactChangeRequest.ts";
import { parseCredentialRequest } from "./credentialRequest.ts";
import { parseResponseApprovalPrompt } from "./responseApprovalPrompt.ts";
import { isPersonOnlyQuestionRequestId } from "./userQuestionPrompt.ts";

export { AGENT_FALLBACK_ANSWER };

/** Shared Agent-mode protocol used by both the server owner and clients. */

export const AGENT_STOP_TOKEN = "AGENT_STOP";

const AGENT_STOP_TRAILING_WRAPPER_PATTERN = /[\s.!?,;:…*_`~'"“”‘’)\]}>]*/u;
const AGENT_STOP_LINE_PREFIX_PATTERN = /^[\t *_`~'"“”‘’([{<]*$/u;
const AGENT_STOP_PREFIX_WRAPPER_PATTERN = /[\t *_`~'"“”‘’([{<]*$/u;
const AGENT_STOP_INLINE_PREFIX_PATTERN = /[.!?…—–]$/u;
const AGENT_STOP_STREAM_CONTEXT_CHARS = 96;

const AGENT_TRAILING_HIDDEN_METADATA_PATTERN =
  /\s*<oai-mem-citation\b[^>]*>[\s\S]*?<\/oai-mem-citation>\s*$/u;

/**
 * The message that advances Agent mode. Short on purpose: the stop rules live
 * in session instructions ({@link AGENT_MODE_RULES}) for providers that have
 * them, and every unanswered copy stays in the provider's context. Others get
 * {@link AGENT_CONTINUE_PROMPT_WITH_RULES} in its place.
 */
export const AGENT_CONTINUE_PROMPT = `Continue. The Agent-mode rules for \`${AGENT_STOP_TOKEN}\` still apply.`;

/** The Agent-mode completion contract, for session-level instructions. */
export const AGENT_MODE_RULES = [
  "<solla_agent_mode>",
  `While a chat is in Agent mode, Solla starts your next turn automatically with the message "${AGENT_CONTINUE_PROMPT}" until you end a reply with \`${AGENT_STOP_TOKEN}\` on a line by itself. The app honors that token immediately, so it is a strict completion signal, not a pause button.`,
  "Before using it, re-read the user's full request and your plan or checklist, and verify that every requested deliverable and acceptance criterion is actually complete. A finished sweep, phase or milestone, diminishing returns, wanting feedback, or an inconvenient context, time or token budget are not reasons to stop. If any requested work, known defect, failed check, unverified claim, or planned step remains, take the next concrete action, and do not stop to ask questions you can resolve yourself.",
  "Stop only when all requested work is finished and verified; when a concrete blocker truly requires user input after you have exhausted safe alternatives; or when every remaining item belongs to an active scheduled task that will start a fresh turn on its own and nothing useful remains before it runs, in which case say what is scheduled and when instead of sending repeated waiting updates. The person taking over a browser tab you are working in is not a reason to stop: wait for them to hand it back and carry on there. Before stopping, summarize the final state.",
  `When you stop on a blocker, raise it before \`${AGENT_STOP_TOKEN}\`: ask with your question tool (or \`ask_user_question\`), naming the one thing the user must do, or use \`report_blocker\` if you are a custom agent. A blocker stated only in prose never reaches their waiting-on-you list.`,
  "Agent mode may answer a question card by itself after a while. Such an answer says so and is not the person's decision. When only the person may decide, above all for anything that can't be undone, ask with `ask_user_question` and `personOnly: true`, even if you have a native question tool: that card waits for them.",
  "</solla_agent_mode>",
].join("\n");

/**
 * The continue message for providers without session-level Agent-mode rules,
 * and the text older builds stored for every continue message.
 */
export const AGENT_CONTINUE_PROMPT_WITH_RULES =
  "The user wants you to continue working autonomously without returning control to them. " +
  `\`${AGENT_STOP_TOKEN}\` is a strict completion signal, not a pause button. Before using it, ` +
  "re-read the user's full request and your plan or checklist, then verify that every requested " +
  "deliverable and acceptance criterion is actually complete. Do not use it because a sweep, " +
  "iteration, phase, or milestone ended; because further work has diminishing returns; because " +
  "you want feedback; or because context, time, or token budget is inconvenient. If any requested " +
  "work, known defect, failed check, unverified claim, or planned step remains, keep working on the " +
  "next concrete action. Stop only when all requested work is fully finished and verified; a concrete " +
  "blocker truly requires user input after you have exhausted safe alternatives; or every remaining item " +
  "is assigned to an active scheduled task whose next run is already configured to start a fresh turn " +
  "automatically and there is no useful work to do before it runs. In that scheduled case, state what is " +
  "scheduled and when instead of sending repeated waiting updates. Before stopping, summarize the final state " +
  `and end your message with \`${AGENT_STOP_TOKEN}\` on a new line by itself. Otherwise continue, and do not stop to ask ` +
  "questions you can resolve yourself. The app honors that stop signal immediately, so never emit it until " +
  "this completion check is genuinely satisfied.";

/** True only for the app-authored prompt that advances Agent mode, in either form. */
export function isAgentContinuePrompt(text: string): boolean {
  return text === AGENT_CONTINUE_PROMPT || text === AGENT_CONTINUE_PROMPT_WITH_RULES;
}

/** True when the assistant uses the terminal Agent-mode signoff. */
export function containsAgentStopToken(text: string): boolean {
  return extractAgentStopSignoff(text).hasStop;
}

export interface AgentStopSignoff {
  readonly hasStop: boolean;
  readonly text: string;
}

export interface AgentStopStreamState {
  readonly tail: string;
  readonly canStartSignoffAtTail: boolean;
  readonly stopped: boolean;
}

export interface AgentStopStreamResult {
  readonly delta: string;
  readonly emittedStop: boolean;
  readonly state: AgentStopStreamState;
}

export const INITIAL_AGENT_STOP_STREAM_STATE: AgentStopStreamState = {
  tail: "",
  canStartSignoffAtTail: true,
  stopped: false,
};

/**
 * A control token must look like a signoff, not like a protocol name inside
 * ordinary progress prose. A standalone line is unambiguous. For older
 * providers that append the token to their closing sentence, accept it only
 * after sentence-ending punctuation. In particular, a path-like mention such
 * as `queued follow-ups/AGENT_STOP` is not a stop command.
 */
function hasAgentStopControlPrefix(
  text: string,
  tokenIndex: number,
  canStartSignoffAtOffsetZero = true,
): boolean {
  const previousCharacter = text[tokenIndex - 1];
  if (previousCharacter !== undefined && /[A-Za-z0-9_]/u.test(previousCharacter)) {
    return false;
  }

  const lineStart =
    Math.max(text.lastIndexOf("\n", tokenIndex - 1), text.lastIndexOf("\r", tokenIndex - 1)) + 1;
  const linePrefix = text.slice(lineStart, tokenIndex);
  return (
    ((lineStart > 0 || canStartSignoffAtOffsetZero) &&
      AGENT_STOP_LINE_PREFIX_PATTERN.test(linePrefix)) ||
    AGENT_STOP_INLINE_PREFIX_PATTERN.test(linePrefix.replace(AGENT_STOP_PREFIX_WRAPPER_PATTERN, ""))
  );
}

/**
 * Finds the Agent control token while assistant text is still streaming.
 *
 * Providers may split the token across deltas or immediately concatenate more
 * prose (`AGENT_STOPI'll ...`). Once the token is complete, it owns the stream
 * boundary: retain the token itself, discard anything after it, and suppress
 * later deltas while the provider interruption settles.
 */
export function consumeAgentStopStreamDelta(
  state: AgentStopStreamState,
  delta: string,
): AgentStopStreamResult {
  if (state.stopped || delta.length === 0) {
    return {
      delta: state.stopped ? "" : delta,
      emittedStop: false,
      state,
    };
  }

  const combined = `${state.tail}${delta}`;
  // Only evaluate tokens that finish in this delta. An earlier mention cannot
  // become a signoff as its surrounding prose falls out of the retained tail.
  let searchFrom = Math.max(0, state.tail.length - AGENT_STOP_TOKEN.length + 1);
  while (searchFrom < combined.length) {
    const tokenIndex = combined.indexOf(AGENT_STOP_TOKEN, searchFrom);
    if (tokenIndex < 0) break;
    if (hasAgentStopControlPrefix(combined, tokenIndex, state.canStartSignoffAtTail)) {
      const deltaStop = Math.max(
        0,
        Math.min(delta.length, tokenIndex + AGENT_STOP_TOKEN.length - state.tail.length),
      );
      return {
        delta: delta.slice(0, deltaStop),
        emittedStop: true,
        state: { ...INITIAL_AGENT_STOP_STREAM_STATE, stopped: true },
      };
    }
    searchFrom = tokenIndex + AGENT_STOP_TOKEN.length;
  }

  const tailStart = Math.max(0, combined.length - AGENT_STOP_STREAM_CONTEXT_CHARS);
  const discarded = combined.slice(0, tailStart);
  const discardedLineStart = Math.max(discarded.lastIndexOf("\n"), discarded.lastIndexOf("\r")) + 1;
  return {
    delta,
    emittedStop: false,
    state: {
      tail: combined.slice(tailStart),
      canStartSignoffAtTail:
        (discardedLineStart > 0 || state.canStartSignoffAtTail) &&
        AGENT_STOP_LINE_PREFIX_PATTERN.test(discarded.slice(discardedLineStart)),
      stopped: false,
    },
  };
}

/**
 * Keeps a terminal Agent control token separate when a provider later resumes
 * the same assistant segment after a tool call. Some providers stream the
 * token, run more tools, then begin the next prose chunk without a leading
 * newline. A raw string append turns that into `AGENT_STOPNext`, which is
 * neither readable nor recognizable as the control token the model emitted.
 */
export function appendAgentStreamText(existingText: string, delta: string): string {
  const metadataMatch = AGENT_TRAILING_HIDDEN_METADATA_PATTERN.exec(existingText);
  const visibleText = metadataMatch
    ? existingText.slice(0, metadataMatch.index).trimEnd()
    : existingText.trimEnd();
  if (
    existingText.length === 0 ||
    delta.length === 0 ||
    /^[\r\n]/u.test(delta) ||
    !extractTerminalStopSignoff(visibleText, existingText, (body) => body).hasStop
  ) {
    return `${existingText}${delta}`;
  }
  return `${existingText}\n\n${delta}`;
}

/**
 * Removes only a terminal Agent stop control token while preserving the rest
 * of the reply. Providers commonly wrap the token in Markdown, quotes, or
 * brackets, so those adjacent wrappers are treated as part of the signoff.
 */
export function extractAgentStopSignoff(text: string): AgentStopSignoff {
  const metadataMatch = AGENT_TRAILING_HIDDEN_METADATA_PATTERN.exec(text);
  const metadata = metadataMatch?.[0] ?? "";
  const visibleText = metadataMatch ? text.slice(0, metadataMatch.index).trimEnd() : text.trimEnd();
  const withMetadata = (body: string): string =>
    metadata.length > 0 ? `${body}${body.length > 0 ? "\n" : ""}${metadata.trimStart()}` : body;

  const terminal = extractTerminalStopSignoff(visibleText, text, withMetadata);
  if (terminal.hasStop) return terminal;
  return extractStandaloneStopLine(visibleText, text, withMetadata);
}

// Matches standalone/paired-wrapped or standalone-token occurrences of
// `AGENT_STOP` without ever touching compound identifiers (`MY_AGENT_STOPWATCH`,
// `AGENT_STOP_TOKEN`), path segments (`follow-ups/AGENT_STOP`), or eating
// unbalanced surrounding quotes, parentheses, or Markdown delimiters.
const NOTIFICATION_AGENT_STOP_STANDALONE_LINE_PATTERN = new RegExp(
  `^[ \\t]*(?:[*_\`~"'\u201C\u2018(\\[{]*)${AGENT_STOP_TOKEN}(?:[\\s.!?,;:…*_\`~"'\u201D\u2019)\\]}]*)[ \\t]*$`,
  "gmu",
);
const NOTIFICATION_AGENT_STOP_PAIRED_WRAPPERS = [
  new RegExp(`\\*\\*\\s*${AGENT_STOP_TOKEN}\\s*\\*\\*`, "gu"),
  new RegExp(`__\\s*${AGENT_STOP_TOKEN}\\s*__`, "gu"),
  new RegExp("`\\s*" + AGENT_STOP_TOKEN + "\\s*`", "gu"),
  new RegExp(`\\(\\s*${AGENT_STOP_TOKEN}\\s*\\)`, "gu"),
  new RegExp(`\\[\\s*${AGENT_STOP_TOKEN}\\s*\\]`, "gu"),
  new RegExp(`"\\s*${AGENT_STOP_TOKEN}\\s*"`, "gu"),
  new RegExp(`'\\s*${AGENT_STOP_TOKEN}\\s*'`, "gu"),
  new RegExp(`\\*${AGENT_STOP_TOKEN}\\*`, "gu"),
  new RegExp(`~${AGENT_STOP_TOKEN}~`, "gu"),
] as const;
const NOTIFICATION_AGENT_STOP_TOKEN_PATTERN = new RegExp(
  `([ \\t]*)(?<![A-Za-z0-9_/\\\\-])${AGENT_STOP_TOKEN}(?![A-Za-z0-9_])([ \\t]*)`,
  "gu",
);

/**
 * Removes any `AGENT_STOP` control token from notification titles or bodies so
 * protocol signoffs never leak into desktop or web push alerts while
 * preserving identifiers, paths, balanced punctuation, and Markdown structure.
 */
export function stripAgentStopToken(text: string): string {
  const withoutSignoff = extractAgentStopSignoff(text).text;
  if (!withoutSignoff.includes(AGENT_STOP_TOKEN)) return withoutSignoff.trim();
  let cleaned = withoutSignoff.replace(NOTIFICATION_AGENT_STOP_STANDALONE_LINE_PATTERN, "");
  for (const pattern of NOTIFICATION_AGENT_STOP_PAIRED_WRAPPERS) {
    cleaned = cleaned.replace(pattern, "");
  }
  cleaned = cleaned.replace(
    NOTIFICATION_AGENT_STOP_TOKEN_PATTERN,
    (_match, leadingSpace: string, trailingSpace: string) =>
      leadingSpace.length > 0 && trailingSpace.length > 0 ? " " : "",
  );
  return cleaned
    .replace(/[ \t]+([.,!?;:)\]}\u201D\u2019])/gu, "$1")
    .replace(/([([{\u201C\u2018])[ \t]+/gu, "$1")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n[ \t]+/gu, "\n")
    .replace(/[ \t]{2,}/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function extractTerminalStopSignoff(
  visibleText: string,
  text: string,
  withMetadata: (body: string) => string,
): AgentStopSignoff {
  const tokenIndex = visibleText.lastIndexOf(AGENT_STOP_TOKEN);
  if (tokenIndex < 0) return { hasStop: false, text };

  if (!hasAgentStopControlPrefix(visibleText, tokenIndex)) {
    return { hasStop: false, text };
  }
  const trailing = visibleText.slice(tokenIndex + AGENT_STOP_TOKEN.length);
  if (
    trailing.replace(AGENT_STOP_TRAILING_WRAPPER_PATTERN, "").length > 0 ||
    !AGENT_STOP_TRAILING_WRAPPER_PATTERN.test(trailing)
  ) {
    return { hasStop: false, text };
  }

  let signoffStart = tokenIndex;
  while (signoffStart > 0 && /[*_`~'"“‘([{<]/u.test(visibleText[signoffStart - 1] ?? "")) {
    signoffStart -= 1;
  }
  return { hasStop: true, text: withMetadata(visibleText.slice(0, signoffStart).trimEnd()) };
}

/** A stop token alone on its own line, optionally wrapped in Markdown or quotes. */
const AGENT_STOP_STANDALONE_LINE_PATTERN = new RegExp(
  `^[*_\`~'"“”‘’([{<]*${AGENT_STOP_TOKEN}[\\s.!?,;:…*_\`~'"“”‘’)\\]}>]*$`,
  "u",
);

/**
 * A stop token on a line of its own, with something still following it.
 *
 * The terminal rule only fires when nothing at all comes after the token,
 * which is exactly what one stray trailing line breaks. Observed live on
 * 2026-08-16: the provider's page footer ("ChatGPT is AI and can make
 * mistakes.") was read as the reply's last line, so a signoff the agent really
 * had emitted lost its badge and rendered to the user as the raw word
 * AGENT_STOP. The Agent loop had already stopped on it — only the display
 * disagreed.
 *
 * A token occupying a line by itself is never prose: a reply that *discusses*
 * the protocol keeps it inside a sentence, and that case still falls through
 * untouched. Scoped to the same trailing window the loop uses, so display and
 * behaviour cannot disagree about whether the agent stopped.
 */
function extractStandaloneStopLine(
  visibleText: string,
  text: string,
  withMetadata: (body: string) => string,
): AgentStopSignoff {
  const windowStart = Math.max(0, visibleText.length - AGENT_STOP_LENIENT_WINDOW_CHARS);
  const lines = visibleText.split("\n");
  const starts: number[] = [];
  let cursor = 0;
  for (const line of lines) {
    starts.push(cursor);
    cursor += line.length + 1;
  }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if ((starts[index] ?? 0) < windowStart) break;
    if (!AGENT_STOP_STANDALONE_LINE_PATTERN.test((lines[index] ?? "").trim())) continue;
    const body = [...lines.slice(0, index), ...lines.slice(index + 1)]
      .join("\n")
      .replace(/\n{3,}/gu, "\n\n")
      .trim();
    return { hasStop: true, text: withMetadata(body) };
  }
  return { hasStop: false, text };
}

/**
 * How far back from the end of a reply a bare stop token still reads as a
 * signoff rather than as prose that merely mentions the token.
 */
const AGENT_STOP_LENIENT_WINDOW_CHARS = 300;

/**
 * Deliberately lenient stop detector used only to gate Agent continuation.
 * The strict `extractAgentStopSignoff` still governs display stripping; here
 * a false positive merely ends the loop (the user can continue it), while a
 * false negative kept the agent running straight over an explicit stop —
 * models wrap the token, add a closing sentence after it, or append a footer,
 * and every one of those continued the loop.
 */
export function emittedAgentStop(text: string): boolean {
  if (containsAgentStopToken(text)) return true;
  const visibleText = text.trimEnd();
  let searchFrom = Math.max(0, visibleText.length - AGENT_STOP_LENIENT_WINDOW_CHARS);
  while (searchFrom < visibleText.length) {
    const tokenIndex = visibleText.indexOf(AGENT_STOP_TOKEN, searchFrom);
    if (tokenIndex < 0) return false;
    if (hasAgentStopControlPrefix(visibleText, tokenIndex)) return true;
    searchFrom = tokenIndex + AGENT_STOP_TOKEN.length;
  }
  return false;
}

const PROVIDER_AUTHENTICATION_FAILURE_SIGNATURES = [
  /\bfailed to authenticate\b/i,
  /\bnot logged in\b/i,
  /\bplease run\s+\/login\b/i,
  // Proximity to "session expired" requires a provider-credential noun, not
  // any auth-flavored word. The old alternation (`log ?in|sign ?in|auth\w*|
  // token|credential`) matched the product name "Auth0" and the prose word
  // "login", so an agent REPORTING that a website's dashboard session expired
  // ("Auth0 dashboard session expired. Rather than block on a login, …") was
  // classified as a logged-out provider — the pause then stopped a healthy
  // session mid-settle and stamped that prose as the thread error (observed
  // 2026-08-30). Real provider failures name the credential
  // ("OAuth session expired") or arrive as the standalone shapes below.
  /\b(oauth|api key|credentials?)\b[\s\S]{0,80}\bsession (has )?expired\b/i,
  /\bsession (has )?expired\b[\s\S]{0,80}\b(oauth|api key|credentials?)\b/i,
  // Deliberately NOT a bare "unauthorized": this heuristic also scans
  // assistant prose, and an agent discussing ADB devices, HTTP APIs, or
  // permissions says "unauthorized" constantly. A real credential failure
  // arrives as a status-shaped phrase.
  /\b(401|http)\s*unauthorized\b/i,
  // Google/Antigravity ACP surfaces expired OAuth credentials with this status prefix.
  /^\s*(?:⚠️?\s*)?unauthenticated\s*\(code 401\)\s*:/i,
  // Anchored to the start: a terse provider error leads with the status word,
  // prose about unauthorized devices/requests does not.
  /^unauthorized\b[:.]?(\s|$)/i,
  /^(your )?session (has )?expired\b/i,
  /\bauthentication (failed|required)\b/i,
  /\binvalid api key\b/i,
];

/**
 * Real provider credential failures are short, status-shaped strings. Anything
 * longer is prose — an agent *talking about* authentication — and matching it
 * once stopped a healthy session mid-turn because its answer contained the
 * word "unauthorized" (an ADB device state).
 */
const PROVIDER_AUTHENTICATION_FAILURE_MAX_CHARS = 300;

export const ANTIGRAVITY_QUOTA_WARNINGS = [
  "Individual quota reached. Please upgrade your subscription to increase your limits.",
  "Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits.",
] as const;

function isAntigravityQuotaWarning(text: string): boolean {
  const notice = text.replace(/^⚠️?\s*/u, "").toLowerCase();
  return ANTIGRAVITY_QUOTA_WARNINGS.some((warning) => notice.startsWith(warning.toLowerCase()));
}

const AGENT_LOOP_FATAL_SIGNATURES = [
  ...PROVIDER_AUTHENTICATION_FAILURE_SIGNATURES,
  /\bcredits? balance is too low\b/i,
  /\bout of usage credits\b/i,
  /\busage credits? (?:are )?required for fast mode\b/i,
  /\bfast mode\b[^.]*\busage credits? exhausted\b/i,
  /\b(quota|rate limit) exceeded\b/i,
  /^(?:⚠️?\s*)?individual quota reached\./iu,
];

const AGENT_LOOP_TRANSIENT_SIGNATURES = [
  /\bapi error\b/i,
  /\bserver-side issue\b/i,
  /\binference gateway\b/i,
  /\b(bad gateway|service unavailable|gateway time-?out)\b/i,
  /\b(overloaded|temporarily unavailable)\b/i,
  /\b5\d{2}\b[^.]*\bterminated\b/i,
];

const AGENT_LOOP_BLOCKING_MAX_CHARS = 200;

export type AgentLoopReplyFailure = "transient" | "fatal";

/** True when provider output says its login or OAuth credentials are unusable. */
export function isProviderAuthenticationFailure(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= PROVIDER_AUTHENTICATION_FAILURE_MAX_CHARS &&
    PROVIDER_AUTHENTICATION_FAILURE_SIGNATURES.some((pattern) => pattern.test(trimmed))
  );
}

/** Classifies a short provider failure that arrived as assistant prose. */
export function classifyAgentLoopReplyFailure(text: string): AgentLoopReplyFailure | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > AGENT_LOOP_BLOCKING_MAX_CHARS) return null;
  if (
    isAntigravityQuotaWarning(trimmed) ||
    AGENT_LOOP_FATAL_SIGNATURES.some((pattern) => pattern.test(trimmed))
  ) {
    return "fatal";
  }
  if (AGENT_LOOP_TRANSIENT_SIGNATURES.some((pattern) => pattern.test(trimmed))) return "transient";
  return null;
}

/** Whether a cleanly completed assistant reply asks the Agent loop to continue. */
export function shouldAgentContinueAfterReply(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length > 0 &&
    classifyAgentLoopReplyFailure(trimmed) === null &&
    !emittedAgentStop(trimmed)
  );
}

/**
 * A provider refusing to start any further turn until a human intervenes.
 *
 * Distinct from a transient upstream wobble: the provider is not failing at
 * random, it has tripped its own circuit breaker and is stating that retrying
 * cannot work. Feeding that into the ordinary failure-retry path re-attempts
 * it every 15 seconds, so the thread emits "Provider turn start failed" on a
 * loop while showing "Auto-resuming thread…", and the user has nothing to
 * cancel because each attempt is a fresh one. Reported 2026-08-15 against a
 * provider bridge ("this session has failed 5 turns in a row; refusing to start
 * another until the cause is fixed").
 *
 * Retirement is the honest response: the resume stops, the thread pauses with
 * its choices on screen, and the next real user message starts a turn normally.
 */
const PROVIDER_TERMINAL_REFUSAL_SIGNATURES = [
  // The shared host already asked for the missing final once. Replaying the entire
  // request under a fresh ID can repeat completed actions in the original chat.
  /\bthe provider did not return an addressed JSON reply\b/i,
  /\brefus(?:es|ing|ed) to start\b/i,
  /\buntil the cause is fixed\b/i,
  /\bfailed \d+ turns? in a row\b/i,
  /\bis disabled by the operator\b/i,
  /\bisn't installed\b/i,
  /\bis not installed\b/i,
  /\bnative binary not found\b/i,
  // The folder has to come back first. The server words this itself (`missingFolderMessage`).
  /\bfolder is missing, so the provider could not start\b/i,
  // OpenCode Zen's gateway 402: the account has no credit for the model.
  // Retrying re-bills nothing and re-fails the same way (2026-09-17).
  /\bHTTP 402 Payment Required\b/i,
  // Grok Build's own 402, reported verbatim by the CLI (2026-09-18).
  /\busage balance exhausted\b/i,
  // Muse relays the Meta API's typed billing refusal, e.g. "API error 402
  // […]: Billing verification failed. Please check your payment method.
  // (billing_error)". Only the account owner can clear it (2026-10-12).
  /\bbilling_error\b/i,
  // Usage limits. Claude and Codex name the limit in these words; a refusal
  // lasts until the window resets, so the thread pauses for the person.
  /\byou(?:'|\u2019)?ve hit your\b.*\b(?:limit|quota|cap)\b/is,
  /\bsession limit\b/i,
  /\busage limit\b.*\bpurchase more credits\b/is,
  /\brejected by Google with RESOURCE_EXHAUSTED \(429\)/i,
  /\bno credit left\b/i,
  // Claude Code with no plan usage or extra credits left. The Agent loop kept
  // nudging through it, and every unanswered nudge stayed in the request
  // (observed 2026-11-11).
  /\bout of usage credits\b/i,
  /\bpayment required\b/i,
  // The same request fails the same way every time.
  /\bstream idle timeout after \d+\s*ms\b/i,
  /\bmodel not found\b/i,
  /\bmodel is (?:no longer |not )available\b/i,
  /\binvalid params\b/i,
  /\binvalid request\b/i,
  /\bmethod not found\b/i,
  /\battachments are not supported\b/i,
  /\bcould not resolve the attached image paths\b/i,
  // Deep Code's own stall watchdog stopped a wedged request.
  /\bthe stalled request was stopped\b/i,
  // A stalled Muse turn is not here: it restarts on a fresh host, and stays
  // silent until that gives up.
];

/** Cap for the same reason as the authentication check: prose is not a status. */
const PROVIDER_TERMINAL_REFUSAL_MAX_CHARS = 400;

/** The adapter can wrap this typed failure in a longer process diagnostic. */
export function isReviewerIsolationFailure(text: string): boolean {
  return (
    text.includes("ReviewerIsolationError:") ||
    text.includes("Codex could not verify the connected Solla review tools") ||
    text.includes("Codex did not apply the read-only review sandbox")
  );
}

export function isTerminalProviderRefusal(text: string): boolean {
  if (isReviewerIsolationFailure(text)) return true;
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > PROVIDER_TERMINAL_REFUSAL_MAX_CHARS) return false;
  return (
    isAntigravityQuotaWarning(trimmed) ||
    PROVIDER_TERMINAL_REFUSAL_SIGNATURES.some((pattern) => pattern.test(trimmed))
  );
}

/**
 * The live provider process has tripped and will keep refusing until it is
 * replaced. Reusing that process on the next send is how a dismissed banner
 * comes straight back.
 */
export function sessionNeedsProviderReset(
  session:
    | {
        readonly status: string;
        readonly lastError: string | null;
      }
    | null
    | undefined,
): boolean {
  if (!session) return false;
  return session.status === "error" || isTerminalProviderRefusal(session.lastError ?? "");
}

const RECOMMENDED_MARKER = /\(recommended\)/iu;

/**
 * Picks the option a question marks as recommended.
 *
 * The marker is a literal "(Recommended)" in the option label, which is the
 * convention these prompts already follow. When nothing is marked, callers fall
 * back to free text rather than guessing an option, because an arbitrary first
 * choice can be destructive.
 */
export function selectRecommendedOption<T extends { readonly label: string }>(
  options: ReadonlyArray<T>,
): T | null {
  return options.find((option) => RECOMMENDED_MARKER.test(option.label)) ?? null;
}

/**
 * The answer Agent mode gives on the user's behalf: the recommended option when
 * one is marked, otherwise free text asking for the recommended answer.
 */
export function agentAnswerForQuestion<T extends { readonly label: string }>(
  options: ReadonlyArray<T>,
):
  | { readonly kind: "option"; readonly option: T }
  | { readonly kind: "text"; readonly text: string } {
  const recommended = selectRecommendedOption(options);
  if (recommended) return { kind: "option", option: recommended };
  return { kind: "text", text: AGENT_FALLBACK_ANSWER };
}

/**
 * Answers every question in a request on the user's behalf.
 *
 * Matches the answer shape the composer produces: an option label, or an array
 * of labels for multi-select questions. Questions with nothing marked
 * recommended get free text asking for the recommended answer rather than an
 * arbitrary option, which could be the destructive one.
 */
export function buildAgentAnswers(
  questions: ReadonlyArray<{
    readonly id: string;
    readonly options: ReadonlyArray<{ readonly label: string }>;
    readonly multiSelect?: boolean | undefined;
  }>,
): Record<string, string | string[]> {
  const answers: Record<string, string | string[]> = {};
  for (const question of questions) {
    // An approval card takes one word. Anything else reads as a correction, and
    // "use the recommended answer" sent the agent back to ask again, forever.
    if (isActionApprovalQuestion(question)) {
      answers[question.id] = ACTION_APPROVAL_CHOICE;
      continue;
    }
    const answer = agentAnswerForQuestion(question.options);
    if (answer.kind === "option") {
      answers[question.id] = question.multiSelect ? [answer.option.label] : answer.option.label;
    } else {
      answers[question.id] = answer.text;
    }
  }
  return answers;
}

/**
 * What Agent mode answers to a `user-input.requested` payload, or null when
 * only the person can: a sign-in request, a question its agent marked for the
 * person only, or a payload with no questions.
 */
export function agentModeAnswersForRequest(payload: unknown): {
  readonly requestId: string;
  readonly answers: Record<string, string | string[]>;
} | null {
  if (typeof payload !== "object" || payload === null) return null;
  if (parseCredentialRequest(payload) !== null) return null;
  if (parseContactChangeRequest(payload) !== null) return null;
  if (parseResponseApprovalPrompt(payload) !== null) return null;
  const { requestId, questions } = payload as Record<string, unknown>;
  if (typeof requestId !== "string" || !Array.isArray(questions)) return null;
  if (isPersonOnlyQuestionRequestId(requestId)) return null;
  const parsed = questions.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const { id, options, multiSelect } = entry as Record<string, unknown>;
    if (typeof id !== "string") return [];
    const labels = (Array.isArray(options) ? options : []).flatMap((option) => {
      const label =
        typeof option === "object" && option !== null
          ? (option as Record<string, unknown>).label
          : null;
      return typeof label === "string" ? [{ label }] : [];
    });
    return [{ id, options: labels, multiSelect: multiSelect === true }];
  });
  if (parsed.length === 0) return null;
  return { requestId, answers: buildAgentAnswers(parsed) };
}
