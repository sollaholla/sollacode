import {
  classifyAgentLoopReplyFailure,
  isProviderAuthenticationFailure,
  isTerminalProviderRefusal,
} from "@t3tools/shared/agentMode";
import { classifyThreadPause, isUsageLockedError } from "@t3tools/shared/threadPause";

import { isLowDiskErrorText } from "./vibeStorage.ts";

/**
 * How often in a row Vibe tells a stopped Builder to carry on before it asks the owner. A hand-in
 * or an owner's retry starts the count again.
 */
export const VIBE_MAX_BUILDER_NUDGES = 2;

/** Requests and models a provider turned down. Asking again gets the same answer. */
const REJECTED_REQUEST_PATTERN =
  /^Provider (?:rejected the request as invalid|switch failed|validation failed)\b|\binvalid[_ ]request|\bmodel_not_found\b|\bmodel:?\s+(?:[`'"]?[\w.:/@-]+[`'"]?\s+)?(?:is\s+)?(?:does not exist|not found|not supported)\b|\b(?:api error|http|status|code|error)"?\s*[:=(]?\s*4(?:00|04|13|22)\b/iu;

/** Whether a provider failure can pass by itself, unlike a sign-in, a limit or a refusal. */
export function isPassingProviderFailure(detail: string): boolean {
  if (isProviderAuthenticationFailure(detail) || isTerminalProviderRefusal(detail)) return false;
  const pause = classifyThreadPause(detail);
  return pause === "stopped" || pause === "provider-unavailable";
}

/** Whether a Builder whose turn ended with `error` could carry on if it were asked to. */
export const nudgeCanHelp = (error: string | null): boolean =>
  error === null ||
  (isPassingProviderFailure(error) &&
    !isLowDiskErrorText(error) &&
    !REJECTED_REQUEST_PATTERN.test(error));

/** A limit notice opens with the limit or says when it ends. A report about one does neither. */
const LIMIT_NOTICE_PATTERN =
  /^(?:⚠️?\s*)?(?:(?:api )?error\b|http \d|(?:you['’]?re |you are )?out of\b|you(?:['’]?ve| have) (?:hit|reached|exceeded)\b|(?:[\w-]+ ){0,3}(?:limit|quota|credits?|balance) (?:is |has been )?(?:reached|exceeded|exhausted|too low)\b)|\bresets?\b.{0,40}\d/iu;

/**
 * Reads a last reply that is the provider's own refusal, sent as if the Builder had written it.
 * Null for the Builder's own words, also when those mention something that looks like one.
 */
export function refusalInReply(reply: string): "usage-limit" | "other" | null {
  const text = reply.trim();
  const fatal = classifyAgentLoopReplyFailure(text) === "fatal";
  if (!fatal && !isTerminalProviderRefusal(text)) return null;
  if (isUsageLockedError(text) && LIMIT_NOTICE_PATTERN.test(text)) return "usage-limit";
  // Perhaps a limit in words not known here. A needless question beats nudging a used-up account.
  if (fatal) return "other";
  // The other refusals ("is not installed", "session limit") are ordinary words in a report.
  const pause = classifyThreadPause(text);
  return pause === "signed-out" || pause === "access-refused" || pause === "model-unavailable"
    ? "other"
    : null;
}
