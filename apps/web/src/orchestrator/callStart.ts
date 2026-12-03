import { randomUUID } from "../lib/utils";

/** Tries of a call's start request before the call gives up. */
export const CALL_START_ATTEMPTS = 3;
/** Wait before the second try; the third waits twice as long. */
export const CALL_START_RETRY_MS = 1_000;
/** Shown instead of the browser's bare "Load failed" / "Failed to fetch". */
export const CALL_START_UNREACHABLE =
  "Couldn't reach your computer to start the call. Check your connection and call again.";

/** One start attempt's id, sent with every try of it (`AgentCallStartAttemptId`). */
export const newCallStartAttemptId = (): string => randomUUID();

/**
 * Sends a call's start request, trying again when the network loses it.
 *
 * On a phone's mobile link the host can claim the call and answer while the
 * answer never arrives, and fetch rejects with a bare network error. Every
 * try carries the same `attemptId`, so the host hands this device the call
 * again instead of refusing it as answered elsewhere. Only network failures
 * are retried: an HTTP answer, even an error, reached the device.
 */
export async function sendCallStart(
  send: () => Promise<Response>,
  isCancelled: () => boolean,
): Promise<Response> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send();
    } catch (cause) {
      if (isCancelled() || !(cause instanceof TypeError)) throw cause;
      if (attempt >= CALL_START_ATTEMPTS) throw new Error(CALL_START_UNREACHABLE, { cause });
      await new Promise((resolve) => setTimeout(resolve, CALL_START_RETRY_MS * attempt));
      if (isCancelled()) throw cause;
    }
  }
}
