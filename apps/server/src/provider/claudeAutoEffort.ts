import {
  AUTO_EFFORT_DEFAULT_LEVEL,
  AUTO_EFFORT_VALUE,
  SET_EFFORT_TOOL_NAME,
  isAutoEffortLevel,
  isAutoEffortRaise,
  type AutoEffortLevel,
} from "@t3tools/shared/autoEffort";

/**
 * Auto effort for Claude sessions: the parts that decide whether a level may
 * change, and that keep a change from discarding the cached conversation.
 *
 * Ground truth, captured from Claude Code 2.1.322 against a local mock:
 * on Fable 5.2, Fable 5.1 and Opus 5.5 a level set with `applyFlagSettings`
 * rides in the conversation as an effort-only `system` message after the next
 * user message, which the API takes without touching the prompt cache. The CLI
 * also rewrites the request's own `output_config.effort`, and a change there
 * restarts the cache. Opus 5 and older get only the request-level change.
 */

/** The tool as the agent sees it: Solla's MCP server is mounted as `t3-code`. */
export const CLAUDE_SET_EFFORT_TOOL = `mcp__t3-code__${SET_EFFORT_TOOL_NAME}`;

/**
 * The request-level effort every request of an Auto session carries. It is a
 * constant so that it is the same before and after a restart; the level a turn
 * actually runs at comes from the effort messages inside the conversation.
 */
export const CLAUDE_AUTO_EFFORT_REQUEST_LEVEL: AutoEffortLevel = "high";

/** How long a prompt cache can outlive its last request (the subscription lifetime). */
const CACHE_LIFETIME_MS = 60 * 60_000;
/** Shorter than the shortest cache lifetime, so a miss inside it is not an expiry. */
const JUDGE_WINDOW_MS = 4 * 60_000;
/**
 * Below this a restart is hard to tell from a hit: the system prompt and tools
 * are cached apart from the conversation and make up most of a small prompt.
 */
const JUDGE_MIN_PROMPT_TOKENS = 100_000;
const JUDGE_KEPT_SHARE = 0.7;

/** One request of the main conversation, as the provider billed it. */
export interface ClaudePromptReading {
  /** Everything the request sent: fresh input, cache reads and cache writes. */
  readonly promptTokens: number;
  readonly cacheReadTokens: number;
  readonly atMs: number;
}

export interface ClaudeAutoEffortState {
  /** The level the session runs at now. */
  level: AutoEffortLevel;
  /**
   * The level of the work in hand: what the last turn that was not a brief
   * aside ran at. Resume and keep-going prompts carry on at it, so a status
   * check answered at low does not drag the work down after it.
   */
  workLevel: AutoEffortLevel;
  /** A level the agent asked for with `set_effort`; it holds for the work in hand. */
  requested: AutoEffortLevel | undefined;
  lastPrompt: ClaudePromptReading | undefined;
  /** Set when the level changed with a warm cache; the next request is judged against it. */
  switchedAfter: ClaudePromptReading | undefined;
  /** True when the session picked up a conversation this process has not seen a request for. */
  readonly resumed: boolean;
}

export function makeClaudeAutoEffortState(input: {
  readonly resumedLevel: unknown;
  readonly resumed: boolean;
}): ClaudeAutoEffortState {
  const level = isAutoEffortLevel(input.resumedLevel)
    ? input.resumedLevel
    : AUTO_EFFORT_DEFAULT_LEVEL;
  return {
    level,
    workLevel: level,
    requested: undefined,
    lastPrompt: undefined,
    switchedAfter: undefined,
    resumed: input.resumed,
  };
}

/**
 * The level the next turn runs at, given the one that was chosen for it.
 *
 * A change is free when it rides in the conversation, or when there is no warm
 * cache to lose. Otherwise it costs a rewrite of the whole conversation, which
 * is worth paying to think harder about hard work and never worth paying to
 * think less about one message.
 */
export function resolveClaudeAutoEffortLevel(input: {
  readonly current: AutoEffortLevel;
  readonly wanted: AutoEffortLevel;
  readonly changeKeepsCache: boolean;
  readonly lastPrompt: ClaudePromptReading | undefined;
  readonly resumed: boolean;
  readonly nowMs: number;
}): AutoEffortLevel {
  if (input.wanted === input.current || input.changeKeepsCache) return input.wanted;
  const warmCache =
    input.lastPrompt === undefined
      ? input.resumed
      : input.nowMs - input.lastPrompt.atMs < CACHE_LIFETIME_MS;
  if (!warmCache) return input.wanted;
  return isAutoEffortRaise(input.current, input.wanted) ? input.wanted : input.current;
}

/**
 * Whether the cached conversation survived a level change, from the request
 * before it and the first one after. Undefined when the pair cannot tell.
 */
export function claudeEffortChangeKeptCache(
  before: ClaudePromptReading,
  after: ClaudePromptReading,
): boolean | undefined {
  if (after.atMs - before.atMs > JUDGE_WINDOW_MS) return undefined;
  if (before.promptTokens < JUDGE_MIN_PROMPT_TOKENS) return undefined;
  // A smaller prompt means compaction or a rewind rebuilt the conversation.
  if (after.promptTokens < before.promptTokens) return undefined;
  return after.cacheReadTokens >= before.promptTokens * JUDGE_KEPT_SHARE;
}

export type ClaudeSetEffortRequest =
  | { readonly ok: true; readonly requested: AutoEffortLevel | undefined }
  | { readonly ok: false; readonly message: string };

/** Reads the `level` argument of a `set_effort` call. */
export function readClaudeSetEffortRequest(args: unknown): ClaudeSetEffortRequest {
  const level =
    args !== null && typeof args === "object" && "level" in args ? args.level : undefined;
  if (level === AUTO_EFFORT_VALUE) return { ok: true, requested: undefined };
  if (isAutoEffortLevel(level)) return { ok: true, requested: level };
  return {
    ok: false,
    message: `level must be one of low, medium, high, xhigh or ${AUTO_EFFORT_VALUE}.`,
  };
}

/** What the agent is told after a `set_effort` call. */
export function claudeSetEffortReply(input: {
  readonly requested: AutoEffortLevel | undefined;
  readonly current: AutoEffortLevel;
}): string {
  if (input.requested === undefined) {
    return "Effort is back on Auto: each message runs at a level chosen for it.";
  }
  if (input.requested === input.current) {
    return `Effort stays at ${input.current} while you carry on with this work.`;
  }
  const lowering = !isAutoEffortRaise(input.current, input.requested);
  return [
    `Effort is requested at ${input.requested}. This turn still runs at ${input.current}: the new level takes effect with the next message.`,
    ...(lowering
      ? ["A lower level can be held back while switching would discard the cached conversation."]
      : []),
  ].join(" ");
}

/** JSON Schema for the `set_effort` tool. */
export const CLAUDE_SET_EFFORT_TOOL_DEFINITION = {
  name: SET_EFFORT_TOOL_NAME,
  description:
    "Choose the reasoning effort for the rest of the work in hand in this chat, which runs on Auto effort. Pass low, medium, high or xhigh to hold a level, or auto to hand the choice back. It cannot change the turn in progress: the level takes effect with the next message.",
  inputSchema: {
    type: "object" as const,
    properties: {
      level: {
        type: "string",
        enum: ["low", "medium", "high", "xhigh", AUTO_EFFORT_VALUE],
        description: "The level to run at from the next message on.",
      },
      reason: {
        type: "string",
        description: "One short sentence on why this level fits the work ahead.",
      },
    },
    required: ["level"],
    additionalProperties: false,
  },
};

const OUTPUT_CONFIG_KEY = Buffer.from('"output_config"');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function effortOf(value: unknown): string | undefined {
  if (!isRecord(value) || !isRecord(value.output_config)) return undefined;
  const effort = value.output_config.effort;
  return typeof effort === "string" ? effort : undefined;
}

export interface PinnedClaudeRequest {
  /** The body to send: the one given, unless the request-level effort had to change. */
  readonly body: Buffer;
  /** True when the conversation itself carries effort messages. */
  readonly perMessageEffort: boolean;
}

/**
 * Holds a Messages request's own effort at `level` when the conversation
 * carries its effort in `system` messages, so that a level change reaches the
 * API only in the form that keeps the prompt cache.
 *
 * A request with no effort message is returned untouched: there the
 * request-level value is the only one, and overriding it would change what the
 * turn runs at.
 */
export function pinClaudeRequestEffort(body: Buffer, level: string): PinnedClaudeRequest {
  // Unescaped quotes only occur in JSON structure, so fewer than two keys means
  // no message has one and the body need not be parsed.
  const first = body.indexOf(OUTPUT_CONFIG_KEY);
  if (first === -1 || body.indexOf(OUTPUT_CONFIG_KEY, first + 1) === -1) {
    return { body, perMessageEffort: false };
  }
  let request: unknown;
  try {
    request = JSON.parse(body.toString("utf8"));
  } catch {
    return { body, perMessageEffort: false };
  }
  if (!isRecord(request) || !Array.isArray(request.messages)) {
    return { body, perMessageEffort: false };
  }
  const perMessageEffort = request.messages.some(
    (message) => isRecord(message) && message.role === "system" && effortOf(message) !== undefined,
  );
  const current = effortOf(request);
  if (!perMessageEffort || current === undefined || current === level) {
    return { body, perMessageEffort };
  }
  (request.output_config as Record<string, unknown>).effort = level;
  return { body: Buffer.from(JSON.stringify(request)), perMessageEffort };
}

/** True for the Messages endpoint itself, not token counting or batches. */
export function isClaudeMessagesRequest(method: string | undefined, url: string | undefined) {
  if (method !== "POST" || url === undefined) return false;
  const path = url.split("?", 1)[0];
  return path === "/v1/messages";
}
