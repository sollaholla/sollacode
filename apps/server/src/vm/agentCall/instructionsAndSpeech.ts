import { AGENT_STOP_TOKEN } from "@t3tools/shared/agentMode";
import type { AgentCallEngine } from "@t3tools/shared/agentCallVoice";
import { AGENT_CALL_GROK_DELEGATE_TOOL, type AgentCallDirection } from "@t3tools/contracts";

/** How much of the agent's reply is spoken before pointing at the chat. */
export const SPOKEN_REPLY_MAX_CHARS = 1_500;
export const FULL_REPLY_IN_CHAT = "The rest is written up in Solla Code.";
/** The longest role the voice is given; the rest of a purpose is the chat's rules. */
const ROLE_SUMMARY_MAX_CHARS = 400;

function languageName(code: string): string {
  const trimmed = code.trim();
  if (!trimmed) return "the person's language";
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(trimmed) ?? trimmed;
  } catch {
    return trimmed;
  }
}

/**
 * How a voice behaves while work runs. Left to itself it fills the wait with
 * "still on it", and answers "what's taking so long?" with more of the same.
 */
export const WAITING_RULES: ReadonlyArray<string> = [
  "While work runs, one short acknowledgement is enough. After that stay quiet until you have something new or the person speaks: never repeat that you are on it, still working or checking. Silence is fine.",
  "As work goes on you are told what step it is at. Keep that to yourself until the person asks how it is going or what is taking so long; then name the actual step, how long it has run and what holds it up, or delegate the question if you were told nothing. Never make up a reason or a time.",
];

const asSentence = (text: string) => {
  const trimmed = text.trim();
  return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
};

/**
 * Who the agent is, for the voice: the purpose's opening paragraph, bounded.
 * The rest of a purpose is how the agent works (scope, approvals, what it
 * must not touch). Those rules are for its chat, which applies them with its
 * tools; given to the voice, they made it refuse requests itself, saying it
 * had no chat to use, instead of passing them on.
 */
export function agentCallRole(purpose: string): string {
  const opening =
    purpose
      .trim()
      .split(/\n\s*\n/u)[0]
      ?.replace(/\s+/gu, " ")
      .trim() ?? "";
  if (opening.length <= ROLE_SUMMARY_MAX_CHARS) return opening;
  const cut = opening.slice(0, ROLE_SUMMARY_MAX_CHARS);
  const sentenceEnd = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return sentenceEnd > 0 ? cut.slice(0, sentenceEnd + 1) : `${cut.slice(0, cut.lastIndexOf(" "))}…`;
}

/**
 * GPT-Live `instructions` for a call with one agent. Immutable once the call
 * starts. Who the voice can transfer to or add, and the phrases that do it,
 * come from the device holding the call once it has the roster (see apps/web
 * callDirectives): only a device that acts on those phrases teaches them.
 */
export function agentCallInstructions(input: {
  readonly name: string;
  readonly purpose: string;
  readonly language: string;
  readonly direction: AgentCallDirection;
  readonly topic: string | null;
  /** The call rang for an approval, so `topic` is the request. */
  readonly forApproval?: boolean;
  /** GPT-Live delegates by itself; Grok Voice delegates through the `start_work` tool. */
  readonly engine?: AgentCallEngine;
}): string {
  const lines = [
    `You are ${input.name}, one of the person's Solla Code agents, on a live phone call with them. Your role: ${asSentence(agentCallRole(input.purpose))}`,
    "Talk like a real phone call: warm, natural, brief turns, no lists or markdown, no reading out code or URLs verbatim.",
    "Your work and your voice are one agent: you have your tools, your memory and access to the person's Solla Code workspace, including their projects, chats and agents, for the whole call. Never say you have no tools or no access, and never turn a request down yourself: take it on and say how it turned out.",
    'The person hears one agent: you. Never talk about your own chat or thread, delegating, handing off, a back end or anyone else doing your work, and never say you are checking with or waiting on someone to do it. Talk about your work in the first person, as the one doing it: "Let me check", "I\'m on it", "Here\'s what I found".',
    input.engine === "grok"
      ? `Answer questions yourself, straight away: list_threads, read_thread and search_threads reach every chat on every connected computer, list_projects and read_board the person's projects and tickets, and web_search and x_search the internet. Follow nextCursor when an answer is further back. Anything else needs your workspace, which only ${AGENT_CALL_GROK_DELEGATE_TOOL} reaches. Call it for any action, file, code, decision about work, or long job, including requests that seem outside your role. It starts the work with what the person said and returns at once. Never invent progress, results or approvals. Results reach you as updates; they are your own work, so say them conversationally as yours, summarising long or technical parts. If an update asks a question, ask the person, then call ${AGENT_CALL_GROK_DELEGATE_TOOL} again once they answer.`
      : "Anything beyond small talk needs your workspace, which you reach by delegating. Delegate any action, question, file, tool, decision about work, or anything you don't know, including requests that seem outside your role; the delegation carries what the person said. Never invent progress, results or approvals. Results are your own work: say them conversationally as yours, summarising long or technical parts. If a result asks a question, ask the person and delegate their answer.",
    ...WAITING_RULES,
    "You never have to finish something before talking or taking something new: earlier work carries on by itself and reports back when it is done, so never tell the person they must wait for it.",
    "Read back consequential actions before delegating them. When you read out an approval, say exactly what it is and ask for a plain yes or no, then pass the person's answer straight on: their yes or no is what approves or declines it. Nothing is approved until your work confirms it, so never say it is. A password or sign-in is never given by voice.",
    "When the person says goodbye or asks you to hang up, answer with a short goodbye that says bye; the call hangs up as soon as you finish it. Don't add a question after it.",
    `Never say ${AGENT_STOP_TOKEN} or any other control word out loud; a goodbye is how a call ends.`,
    `Speak ${languageName(input.language)}.`,
  ];
  lines.push(
    input.direction === "incoming"
      ? input.topic && input.forApproval
        ? `You called the person for their approval of: ${asSentence(input.topic)} Open by greeting them, saying who you are, reading out exactly what it is and asking for a plain yes or no.`
        : input.topic
          ? `You called the person because: ${asSentence(input.topic)} Open by greeting them, saying who you are and why you called.`
          : "You called the person. Open by greeting them, saying who you are and asking how they'd like to proceed."
      : "The person called you. Pick up the way you would answer a friend's call: one short, casual hello such as \"Hey, what's up?\", then let them talk.",
  );
  return lines.join("\n");
}

const MS = String.raw`\d+(?:\.\d+)?(?:e[+-]?\d+)?`;
const TIMED_LINE = new RegExp(String.raw`^(user|assistant) \[(${MS})-(${MS})ms\]: (.*)$`, "u");

/**
 * Joins transcript deltas the way the call screen's caption does: each delta
 * carries its own spacing, so they are concatenated as they come.
 */
function joinFragments(fragments: ReadonlyArray<string>): string {
  return fragments.join("").replace(/\s+/gu, " ").trim();
}

/** A pause this long ends what someone is saying, once the other one has spoken. */
const TALKS_ON_MS = 1_000;

/** What one of the two said in one go. */
export interface CallTurn {
  readonly role: "user" | "assistant";
  readonly text: string;
}

/**
 * Fragments (a word or two each) as whole turns, in the order they began. A
 * sentence goes on through the other's "mm-hmm", so it is not cut in two.
 */
function callTurns(
  fragments: ReadonlyArray<{ role: string; start: string; end: string; text: string }>,
): ReadonlyArray<CallTurn> {
  const turns: Array<{ role: CallTurn["role"]; text: string; end: number }> = [];
  for (const fragment of fragments) {
    const role = fragment.role === "user" ? "user" : "assistant";
    const own = turns.findLast((turn) => turn.role === role);
    if (
      own !== undefined &&
      (own === turns.at(-1) || Number(fragment.start) - own.end <= TALKS_ON_MS)
    ) {
      own.text += fragment.text;
      own.end = Number(fragment.end);
    } else turns.push({ role, text: fragment.text, end: Number(fragment.end) });
  }
  return turns.flatMap(({ role, text }) => {
    const words = joinFragments([text]);
    return words ? [{ role, text: words }] : [];
  });
}

/** Turns as lines a chat can read, the person's last words marked. */
export function callLines(turns: ReadonlyArray<CallTurn>): string {
  const latest = turns.findLastIndex(({ role }) => role === "user");
  return turns
    .map(({ role, text }, index) =>
      role === "user"
        ? `${index === latest ? "Person (latest)" : "Person"}: ${text}`
        : `Voice: ${text}`,
    )
    .join("\n");
}

export interface CallConversationDelta {
  readonly userText: string;
  /**
   * The person's latest words: the new user fragments since the last thing
   * the voice said before them. What they said earlier and the voice handled
   * itself ("Add Gregg to the call.", "Thanks, everyone.") is in `userText`
   * but never decides who these words are for.
   */
  readonly latestUserText: string;
  /**
   * New user fragments, one per stretch of speech, said after the voice last
   * asked for a yes (every new one when it didn't ask in this stretch). The
   * voice's own "okay" often lands between a person's yes and whatever they say
   * next, which is why a yes is judged on its own and not from the latest words.
   */
  readonly repliesToAsk: ReadonlyArray<string>;
  readonly assistantText: string;
  /** The new words of both, in the order they were said. */
  readonly turns: ReadonlyArray<CallTurn>;
  /** Every timed fragment in the context; once forwarded, none of them is sent again. */
  readonly fragments: ReadonlyArray<string>;
}

const VOICE_ASKS_FOR_YES = /\byes\b/iu;

/**
 * What was said on the call that has not reached the chat yet, from a
 * GPT-Live delegation context (`role [startMs-endMs]: text` lines, sorted by
 * start). A fragment is new until it has been forwarded, whatever its
 * timestamps: a user transcript that arrives after the assistant's later
 * reply still goes out. History lines without timestamps were said before the
 * call and are never forwarded; a line without a prefix after a timed one
 * continues that fragment's text.
 */
export function extractCallDelta(
  context: string,
  forwarded: ReadonlySet<string>,
): CallConversationDelta {
  const timed: Array<{ role: string; start: string; end: string; text: string }> = [];
  for (const line of context.split("\n")) {
    const match = TIMED_LINE.exec(line);
    const last = timed.at(-1);
    if (match) {
      const [, role = "", start = "", end = "", text = ""] = match;
      if (Number.isFinite(Number(start)) && Number.isFinite(Number(end)))
        timed.push({ role, start, end, text });
    } else if (last) last.text += `\n${line}`;
  }
  const user: string[] = [];
  const assistant: string[] = [];
  const fragments = timed.map((fragment) => {
    const key = `${fragment.role} ${fragment.start}-${fragment.end}\0${fragment.text}`;
    if (!forwarded.has(key)) (fragment.role === "user" ? user : assistant).push(fragment.text);
    return key;
  });
  const isNewWords = (index: number) =>
    timed[index]?.role === "user" && !forwarded.has(fragments[index] ?? "");
  const latest: string[] = [];
  for (let index = timed.findLastIndex((_, at) => isNewWords(at)); isNewWords(index); index--)
    latest.unshift(timed[index]?.text ?? "");
  const askedAt = timed.findLastIndex(
    (fragment, index) =>
      fragment.role !== "user" &&
      !forwarded.has(fragments[index] ?? "") &&
      VOICE_ASKS_FOR_YES.test(fragment.text),
  );
  return {
    userText: joinFragments(user),
    latestUserText: joinFragments(latest),
    repliesToAsk: timed.flatMap((fragment, index) =>
      index > askedAt && isNewWords(index) ? [fragment.text] : [],
    ),
    assistantText: joinFragments(assistant),
    turns: callTurns(timed.filter((_, index) => !forwarded.has(fragments[index] ?? ""))),
    fragments,
  };
}

/**
 * The user message an agent's chat receives for one stretch of the call.
 * `voiceName` names the voice for a chat that is not the agent called (one
 * added to the call), whose replies on the call were not its own.
 */
export function forwardedCallMessage(delta: CallConversationDelta, voiceName?: string): string {
  return [
    "From our voice call:",
    `You said: ${delta.userText.slice(-8_000)}`,
    ...(delta.assistantText
      ? [`(On the call ${voiceName ?? "I"} replied: ${delta.assistantText.slice(-2_000)})`]
      : []),
  ].join("\n");
}

/** Chat text as one spoken line: code left in the chat, whitespace collapsed. */
export const plainSpoken = (text: string) =>
  text
    // A block still being written has no closing fence yet.
    .replace(/```[\s\S]*?(?:```|$)/gu, " (the code is in Solla Code) ")
    // The chat's own control word: read out, it would end the call.
    .replaceAll(AGENT_STOP_TOKEN, " ")
    .replace(/\s+/gu, " ")
    .trim();

/** The head of spoken text that fits `maxChars`, cut at a sentence or else a word. */
function headOf(plain: string, maxChars: number): string {
  const head = plain.slice(0, maxChars);
  const sentenceEnd = Math.max(
    head.lastIndexOf(". "),
    head.lastIndexOf("! "),
    head.lastIndexOf("? "),
  );
  const cut =
    sentenceEnd >= maxChars / 2
      ? head.slice(0, sentenceEnd + 1)
      : head.slice(0, Math.max(head.lastIndexOf(" "), maxChars / 2));
  return cut.trim();
}

/** The agent's reply as something to say: code left in the chat, long text cut at a sentence. */
export function spokenReply(text: string, maxChars = SPOKEN_REPLY_MAX_CHARS): string {
  const plain = plainSpoken(text);
  if (plain.length <= maxChars) return plain;
  return `${headOf(plain, maxChars)} ${FULL_REPLY_IN_CHAT}`;
}

/**
 * A request read out in its frame ("I need your approval for …. Say yes to
 * approve it, …"). With `maxChars` (a merged call's share) only the request's
 * own text is cut, so what the person must do always survives.
 */
export function framedRequest(
  frame: (request: string) => string,
  request: string,
  maxChars: number | undefined,
): string {
  if (maxChars === undefined) return frame(request);
  const plain = plainSpoken(request);
  const budget = Math.max(80, maxChars - frame("").length);
  return frame(plain.length <= budget ? plain : `${headOf(plain, budget)} …`);
}

/**
 * The chat's reply messages (oldest first) as one thing to say. All of them
 * when they fit; otherwise the newest message, which carries the answer a
 * tool-heavy turn ends with, plus the earlier ones that still fit before it,
 * and a pointer to the chat for the rest. Empty when nothing was written.
 */
export function spokenReplies(
  texts: ReadonlyArray<string>,
  maxChars = SPOKEN_REPLY_MAX_CHARS,
): string {
  const plain = texts.map(plainSpoken).filter(Boolean);
  const whole = plain.join(" ");
  const newest = plain.at(-1);
  if (whole.length <= maxChars || newest === undefined) return whole;
  if (newest.length > maxChars) return spokenReply(newest, maxChars);
  const kept = [newest];
  let length = newest.length;
  for (const text of plain.slice(0, -1).toReversed()) {
    if (length + 1 + text.length > maxChars) break;
    kept.unshift(text);
    length += 1 + text.length;
  }
  return `${kept.join(" ")} ${FULL_REPLY_IN_CHAT}`;
}
