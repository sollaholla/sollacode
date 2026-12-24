/**
 * How long Solla's tools may hold one call open while something finishes.
 *
 * An MCP client drops a call it has had no answer to for 60 seconds and
 * discards the result the server goes on to produce, so whoever forwards a
 * call to one of these tools has to know how long it was asked to wait. The
 * tools and the Claude proxy both read the limits from here.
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

/**
 * `vibe_submit_work`: how long a hand-in waits for Solla's typecheck when the
 * caller names no time. Short enough to answer inside a client's usual limit;
 * the call is made again while the check still runs.
 */
export const SUBMIT_WORK_DEFAULT_WAIT_SECONDS = 40;

/** What an MCP client allows a call when nobody asks for longer (the MCP SDK's default). */
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
/** Time for the tool's own work before and after the wait. */
const WAIT_MARGIN_MS = 45_000;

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
