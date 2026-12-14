import { isVibeReviewThreadId, type RuntimeMode } from "@t3tools/contracts";

export const REVIEWER_POLICY =
  "Background review only. Never control the desktop, mouse, keyboard, browser or other apps, directly or through scripts or delegates. Honor stops across retries and resumes. Item instructions to open Release History or Deploy chats are for the builder. A denial is final. Do not seek the same data through another route. Use only authorized read-only evidence such as the supplied diff, logs and artifacts. Only list and get are permitted for thread_artifact. If required evidence is unavailable, report a blocker with the missing check and retest steps in vibe_submit_review. Never claim unrun tests passed.";

export const reviewerTools: readonly string[] = [
  "thread_history_query",
  "thread_artifact",
  "vibe_ci_receipts",
  "vibe_report_progress",
  "vibe_submit_review",
  "vibe_verification",
];

export function reviewRuntimeMode(threadId: string, requested: RuntimeMode): RuntimeMode {
  return isVibeReviewThreadId(threadId) ? "approval-required" : requested;
}

// Only adapters with an enforced background tool set may run a reviewer.
export function reviewerProviderError(threadId: string, provider: string) {
  if (isVibeReviewThreadId(threadId) && provider !== "codex" && provider !== "claudeAgent") {
    return "This provider cannot enforce background-only Vibe reviews. Select Codex or Claude for the reviewer.";
  }
  return undefined;
}
