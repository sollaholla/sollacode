import { isAgentContinuePrompt } from "./agentMode.ts";
import { isResumePrompt } from "./resumePrompt.ts";
import { SETTINGS_UPDATE_MESSAGE_PREFIX } from "./settingsPrompt.ts";

/**
 * "Auto" reasoning effort.
 *
 * A chat on Extra High spends that much thought on every step, including the
 * reply to "Status?". With Auto, each message runs at a level picked for it,
 * and the agent can ask for a different one with the `set_effort` tool.
 *
 * The provider only lets the level change between messages, never in the
 * middle of a turn, so this is a choice per message: it is made once, before
 * the message is sent, and holds until the next one.
 */
export const AUTO_EFFORT_VALUE = "auto";

export const AUTO_EFFORT_LEVELS = ["low", "medium", "high", "xhigh"] as const;
export type AutoEffortLevel = (typeof AUTO_EFFORT_LEVELS)[number];

/** What a turn runs at when nothing about the message says otherwise. */
export const AUTO_EFFORT_DEFAULT_LEVEL: AutoEffortLevel = "medium";

/** The MCP tool an agent on Auto calls to ask for a level. */
export const SET_EFFORT_TOOL_NAME = "set_effort";

export function isAutoEffortLevel(value: unknown): value is AutoEffortLevel {
  return typeof value === "string" && (AUTO_EFFORT_LEVELS as ReadonlyArray<string>).includes(value);
}

export type AutoEffortReason =
  /** The agent asked for this level with `set_effort`. */
  | "agent"
  /** A resume or keep-going prompt: the work in hand is unchanged. */
  | "continuation"
  /** The person asked for deep thought in so many words. */
  | "explicit"
  | "plan"
  | "deep"
  | "brief"
  | "default";

export interface AutoEffortChoice {
  readonly level: AutoEffortLevel;
  readonly reason: AutoEffortReason;
  /**
   * True when the message brings new work. The agent's own request was made
   * for the work before it, so it ends here; the level also becomes the one
   * later resume and keep-going prompts carry on at.
   */
  readonly newWork: boolean;
}

export interface AutoEffortInput {
  /** The message as it is sent to the provider. */
  readonly text: string;
  readonly attachmentCount?: number | undefined;
  readonly interactionMode?: string | undefined;
  /** The level of the work in hand: what the last turn that was not a brief aside ran at. */
  readonly previous?: AutoEffortLevel | undefined;
  /** A level the agent asked for; it holds for the work in hand. */
  readonly requested?: AutoEffortLevel | undefined;
}

// Text Solla wraps around what the person typed. It says nothing about how
// hard their request is, and it is long enough to look like a hard one.
const APP_BLOCKS = [
  /\[Solla [^\]\n]+\][\s\S]*?\[\/Solla [^\]\n]+\]/gu,
  /<solla_initialization>[\s\S]*?<\/solla_initialization>/gu,
  /<system-reminder>[\s\S]*?<\/system-reminder>/gu,
];

// "Go ahead" approves the work in hand; it is not a small task of its own.
const PROCEED =
  /^(?:ok(?:ay)?|yes|yep|yeah|sure|go(?: ahead| on)?|proceed|continue|resume|keep going|carry on|do it|ship it|lgtm|sounds good|please do)[\s.!?]*$/iu;
const ASIDE =
  /^(?:no|nope|thanks?(?: you)?|ty|great|nice|perfect|stop|wait|cancel|never ?mind)[\s.!?]*$/iu;
// Anchored at the start: "Status on the audit?" asks where things stand, while
// "Audit the status page" asks for work.
const STATUS_QUESTION =
  /^(?:(?:what(?:'s| is) the |any )?(?:status|progress|eta|update)\b|how(?:'s| is) it going|are you (?:done|stuck|still))/iu;
const BRIEF_CUE =
  /\b(?:quick(?:ly)?|brief(?:ly)?|tl;?dr|one[- ]liner?|in (?:a|one) sentence|short answer|just (?:tell|say))\b/iu;
const EXPLICIT_DEPTH =
  /\b(?:ultrathink|think (?:very |really |extra )?hard(?:er)?|max(?:imum)? effort|extra high|xhigh|take your time)\b/iu;
const DEEP_WORK =
  /\b(?:debug|investigat\w*|root cause|diagnos\w*|figure out|why (?:is|does|did|are|isn't|doesn't|won't)|design|architect\w*|audit|refactor\w*|migrat\w*|race condition|deadlock|memory leak|performance|optimi[sz]\w*|security|vulnerab\w*|review (?:the|this|my|these|all)|plan (?:out|the|a|how)|prove|algorithm|trade-?offs?|carefully|thorough\w*|in depth|end[- ]to[- ]end)\b/iu;
const ERROR_TRACE =
  /(?:Traceback \(most recent call last\)|^\s+at \S+ \(.+:\d+:\d+\)|\bError: .+)/mu;

const BRIEF_MAX_CHARS = 120;
const LONG_MESSAGE_CHARS = 1_500;

/** What the person typed, without the blocks Solla adds around it. */
export function autoEffortMessageText(text: string): string {
  return APP_BLOCKS.reduce((rest, block) => rest.replaceAll(block, " "), text).trim();
}

/** A prompt that carries on with work already under way, from Solla or the person. */
function isContinuation(text: string): boolean {
  return (
    isResumePrompt(text) ||
    isAgentContinuePrompt(text) ||
    text.startsWith(SETTINGS_UPDATE_MESSAGE_PREFIX) ||
    (text.length <= BRIEF_MAX_CHARS && PROCEED.test(text))
  );
}

/**
 * The level one message should run at. Deliberately a fixed set of rules, not
 * a model call: it runs before every message, and must never cost a request
 * or send the text anywhere.
 */
export function chooseAutoEffort(input: AutoEffortInput): AutoEffortChoice {
  const text = autoEffortMessageText(input.text);
  if (isContinuation(text)) {
    return input.requested !== undefined
      ? { level: input.requested, reason: "agent", newWork: false }
      : {
          level: input.previous ?? AUTO_EFFORT_DEFAULT_LEVEL,
          reason: "continuation",
          newWork: false,
        };
  }
  if (EXPLICIT_DEPTH.test(text)) return { level: "xhigh", reason: "explicit", newWork: true };

  // Before the hard-work test: a status check on hard work is still a status
  // check. It is an aside, so the work in hand keeps its level for later.
  const short = text.length <= BRIEF_MAX_CHARS && !text.includes("```");
  if (short && (ASIDE.test(text) || STATUS_QUESTION.test(text))) {
    return { level: "low", reason: "brief", newWork: false };
  }

  if (input.interactionMode === "plan") return { level: "high", reason: "plan", newWork: true };
  const deep =
    DEEP_WORK.test(text) ||
    ERROR_TRACE.test(text) ||
    text.length > LONG_MESSAGE_CHARS ||
    (input.attachmentCount ?? 0) >= 3;
  if (deep) return { level: "high", reason: "deep", newWork: true };

  if (BRIEF_CUE.test(text)) return { level: "low", reason: "brief", newWork: true };

  return { level: AUTO_EFFORT_DEFAULT_LEVEL, reason: "default", newWork: true };
}

const LEVEL_RANK: Record<AutoEffortLevel, number> = { low: 0, medium: 1, high: 2, xhigh: 3 };

/** True when `to` asks for more thought than `from`. */
export function isAutoEffortRaise(from: AutoEffortLevel, to: AutoEffortLevel): boolean {
  return LEVEL_RANK[to] > LEVEL_RANK[from];
}

/**
 * What an agent on Auto is told about its own effort. Fixed text, because it
 * goes in the system prompt, where anything that changes per turn would throw
 * away the cached conversation. `canRequest` is false when the session has no
 * `set_effort` tool to offer.
 */
export function autoEffortSystemPrompt(canRequest: boolean): string {
  return [
    "<reasoning_effort>",
    "Your reasoning effort in this chat is set to Auto. Each message from the user runs at a level chosen for it: low for status checks and asides, medium for ordinary work, high for debugging, design, audits and other hard problems.",
    ...(canRequest
      ? [
          `You may choose the level yourself with the ${SET_EFFORT_TOOL_NAME} tool (low, medium, high or xhigh). Ask for more when the work in front of you is harder than routine and a wrong answer would be costly; ask for less when what remains is mechanical. Your choice holds while you carry on with the same work, and ends when the user brings new work or you pass "auto".`,
          "A level cannot change in the middle of a turn: it takes effect with the next message. In Agent mode, end the turn after calling the tool and you are continued at the new level. Outside Agent mode do not stop work just to change level; ask the user to confirm only when the task clearly needs more thought than this turn can give it.",
        ]
      : []),
    "Within a level, think as much as each step needs and no more: do not deliberate at length over routine steps.",
    "</reasoning_effort>",
  ].join("\n");
}
