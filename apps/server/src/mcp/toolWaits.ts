/**
 * How long Solla's tools may hold one call open while something finishes.
 *
 * An MCP client drops a call it has had no answer to for too long and discards
 * the result the server goes on to produce. How long that is depends on the
 * client, and each is handled in one of two ways:
 *
 * - Solla sets the client's limit (Claude, Codex, newer OpenCode, the shell
 *   bridge): it is raised to cover the wait. Where that would also let a hung
 *   tool run longer, the connection names its usual limit in a header and
 *   Solla's endpoint ends such a call itself.
 * - The limit is fixed or unknown (Cursor, Antigravity, Muse, older OpenCode):
 *   the connection names it in a header and a longer wait is shortened, so the
 *   call answers "still running" in time.
 *
 * Every number and both headers live here. Where each limit comes from is in
 * docs/architecture/providers.md.
 */

/** `workspace_consult` ask: how long it waits for the other chat. */
export const CONSULT_DEFAULT_WAIT_MS = 60_000;
export const CONSULT_MAX_WAIT_MS = 120_000;

/** `vibe_verification`: an argv run waits this long when the caller names no time. */
export const VERIFICATION_DEFAULT_WAIT_SECONDS = 120;
/**
 * The most `vibe_verification` waits in one call. Node's `fetch` gives up on a
 * response after 300 seconds, so a wait near that would lose its result.
 */
export const VERIFICATION_MAX_WAIT_SECONDS = 240;

/** What an MCP client allows a call when nobody asks for longer (the MCP SDK's default). */
export const DEFAULT_CALL_TIMEOUT_MS = 60_000;
/** Time for the tool's own work before and after the wait. */
const WAIT_MARGIN_MS = 45_000;
/**
 * The same, taken out of a limit Solla can't raise. It covers the 15 seconds
 * `workspace_consult` adds to its wait for a chat on another computer.
 */
const FIXED_LIMIT_MARGIN_MS = 20_000;
/** The least a wait is shortened to: `waitMs: 0` would mean "send and don't wait". */
const MIN_CAPPED_WAIT_MS = 1_000;

/** The longest any call to these tools may take: what to set as a client's limit. */
export const MAX_TOOL_CALL_TIMEOUT_MS = VERIFICATION_MAX_WAIT_SECONDS * 1_000 + WAIT_MARGIN_MS;

/** Cursor drops a tool call after this long, and offers no setting for it. */
export const CURSOR_TOOL_CALL_LIMIT_MS = 60_000;
/** Antigravity has a limit it doesn't document and we haven't measured, so this is the usual one. */
export const ANTIGRAVITY_TOOL_CALL_LIMIT_MS = DEFAULT_CALL_TIMEOUT_MS;
/** Muse moves a tool call to the background after this long. */
export const MUSE_TOOL_CALL_LIMIT_MS = 240_000;
/** OpenCode's shell tool ends a command after this long, and the shell bridge with it. */
export const OPENCODE_SHELL_COMMAND_LIMIT_MS = 120_000;
/** The shell bridge's limit on every request that is not a waiting tool call. */
export const SHELL_BRIDGE_REQUEST_TIMEOUT_MS = 180_000;

/**
 * `vibe_submit_work`: how long a hand-in waits for Solla's typecheck when the
 * caller names no time. Short enough to answer inside a client's usual limit;
 * the call is made again while the check still runs.
 */
export const SUBMIT_WORK_DEFAULT_WAIT_SECONDS =
  (DEFAULT_CALL_TIMEOUT_MS - FIXED_LIMIT_MARGIN_MS) / 1_000;

/** A wait kept between 0 and `maximum`; anything that is not a number counts as unset. */
const boundedWait = (requested: unknown, fallback: number, maximum: number): number => {
  // `workspace_consult` accepts numbers sent as text, such as "5000.0".
  const given = typeof requested === "string" ? Number.parseFloat(requested) : requested;
  const wanted = typeof given === "number" && !Number.isNaN(given) ? given : fallback;
  return Math.min(maximum, Math.max(0, Math.trunc(wanted)));
};

/** Seconds a `vibe_verification` call waits; `fallback` applies when the caller names no time. */
export const verificationWaitSeconds = (requested: unknown, fallback = 0): number =>
  boundedWait(requested, fallback, VERIFICATION_MAX_WAIT_SECONDS);

/** Seconds a `vibe_submit_work` call waits for the typecheck. */
export const submitWorkWaitSeconds = (requested: unknown): number =>
  boundedWait(requested, SUBMIT_WORK_DEFAULT_WAIT_SECONDS, VERIFICATION_MAX_WAIT_SECONDS);

/** Milliseconds a call asks its tool to wait, or 0 for a tool that answers right away. */
const requestedWaitMs = (name: string, args: Readonly<Record<string, unknown>>): number => {
  if (name === "vibe_verification") {
    if (args.action !== "run" && args.action !== "get") return 0;
    const adHoc = args.action === "run" && Array.isArray(args.argv) && args.argv.length > 0;
    return (
      verificationWaitSeconds(args.waitSeconds, adHoc ? VERIFICATION_DEFAULT_WAIT_SECONDS : 0) *
      1000
    );
  }
  if (name === "vibe_submit_work") return submitWorkWaitSeconds(args.waitSeconds) * 1000;
  if (name === "workspace_consult" && args.action === "ask")
    return boundedWait(args.waitMs, CONSULT_DEFAULT_WAIT_MS, CONSULT_MAX_WAIT_MS);
  return 0;
};

/**
 * How long to allow a forwarded tool call, or undefined for the client's own
 * default. Only a call that asks its tool to wait gets longer, so any other
 * tool that hangs still fails at the usual time.
 */
export const toolCallTimeoutMs = (
  name: string,
  args: Readonly<Record<string, unknown>> = {},
): number | undefined => {
  const needed = requestedWaitMs(name, args) + WAIT_MARGIN_MS;
  return needed > DEFAULT_CALL_TIMEOUT_MS ? needed : undefined;
};

/**
 * `args` with its wait shortened to fit a client that ends every call at
 * `limitMs`, whether the caller named the wait or it is the tool's default.
 * Unchanged without a limit or when the wait already fits.
 */
export const capToolCallWait = <Args extends Readonly<Record<string, unknown>>>(
  name: "vibe_verification" | "vibe_submit_work" | "workspace_consult",
  args: Args,
  limitMs: number | undefined,
): Args => {
  if (limitMs === undefined) return args;
  const longest = Math.max(MIN_CAPPED_WAIT_MS, limitMs - FIXED_LIMIT_MARGIN_MS);
  if (requestedWaitMs(name, args) <= longest) return args;
  return name === "workspace_consult"
    ? { ...args, waitMs: longest }
    : { ...args, waitSeconds: Math.floor(longest / 1_000) };
};

/**
 * When Solla itself ends a call whose client would hold on for longer:
 * `usualMs`, or later when the call asked its tool to wait.
 */
export const toolCallDeadlineMs = (
  name: string,
  args: Readonly<Record<string, unknown>> | undefined,
  usualMs: number,
): number => Math.max(usualMs, toolCallTimeoutMs(name, args) ?? 0);

/** What a connection tells Solla's MCP endpoint about its client, on every request. */
export interface ToolCallLimits {
  /** The client ends every call at this point and Solla can't raise it. */
  readonly limitMs?: number | undefined;
  /** Solla raised the client's limit; a call that did not ask to wait ends here. */
  readonly usualMs?: number | undefined;
}

const LIMIT_HEADER = "x-solla-tool-call-limit-ms";
const USUAL_HEADER = "x-solla-tool-call-usual-ms";

export const toolCallLimitHeaders = (limits: ToolCallLimits): Record<string, string> => ({
  ...(limits.limitMs !== undefined ? { [LIMIT_HEADER]: String(limits.limitMs) } : {}),
  ...(limits.usualMs !== undefined ? { [USUAL_HEADER]: String(limits.usualMs) } : {}),
});

/** Whole milliseconds, up to a day; anything else counts as not sent. */
const headerMs = (value: string | undefined): number | undefined => {
  if (value === undefined || !/^[1-9]\d{0,8}$/u.test(value)) return undefined;
  const ms = Number(value);
  return ms <= 86_400_000 ? ms : undefined;
};

export const readToolCallLimits = (
  headers: Readonly<Record<string, string | undefined>>,
): ToolCallLimits => ({
  limitMs: headerMs(headers[LIMIT_HEADER]),
  usualMs: headerMs(headers[USUAL_HEADER]),
});
