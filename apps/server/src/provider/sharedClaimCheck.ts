import {
  isVibeDeployThreadId,
  isVibeReleaseThreadId,
  isVibeReviewThreadId,
  isVibeWorkerThreadId,
  type ThreadId,
} from "@t3tools/contracts";

import type { ActiveSharedRequestRecord } from "./sharedContextState.ts";

/** The hand-in each Vibe chat makes. Its receipt is the only proof Solla has that it happened. */
function submissionTool(chatId: ThreadId): string | undefined {
  if (isVibeReviewThreadId(chatId)) return "vibe_submit_review";
  if (isVibeReleaseThreadId(chatId)) return "vibe_submit_release_decision";
  if (isVibeDeployThreadId(chatId)) return "vibe_submit_deploy_result";
  return isVibeWorkerThreadId(chatId) ? "vibe_submit_work" : undefined;
}

const DONE = /\b(?:submitted|handed (?:it |this |the work )?in)\b/iu;
const NOT_DONE =
  /\b(?:not|never|cannot|un(?:able|submitted)|before|until|once|when|if|after|should|must|will|would|to be|fail(?:ed|s)?|refused|rejected)\b|n['’]t\b/iu;
const MAX_CHECKED_CHARS = 8_000;

/**
 * The hand-in a final reply says it made although this request has no receipt for it. Reads one
 * sentence at a time, so "not submitted yet" and "once it is submitted" are not claims.
 */
export function unrecordedSubmission(
  record: ActiveSharedRequestRecord,
  reply: string,
): string | undefined {
  const tool = submissionTool(record.chatId);
  if (
    !tool ||
    record.receipts.some(
      (receipt) =>
        receipt.kind === "recorded_submission" && receipt.toolName === tool && !receipt.earlier,
    )
  ) {
    return undefined;
  }
  // Hand-ins are reported at the end of a reply, so a very long one is checked from there.
  const claimed = reply
    .slice(-MAX_CHECKED_CHARS)
    .split(/[.!?;]\s+|\n/u)
    .some((sentence) => DONE.test(sentence) && !NOT_DONE.test(sentence));
  return claimed ? tool : undefined;
}

export const unrecordedSubmissionNote = (tool: string) =>
  `Your reply says this was submitted. No receipt is recorded here for ${tool} in this request. Check the current state, submit only if it is missing, then send a final that says what you found.`;
