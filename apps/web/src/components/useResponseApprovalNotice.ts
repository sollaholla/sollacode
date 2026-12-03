import type { PendingUserInput } from "../session-logic";
import { responseApprovalTitle } from "@t3tools/shared/responseApprovalPrompt";

const MAX_NOTIFICATION_BODY_CHARS = 280;

export interface ResponseApprovalNotice {
  readonly requestId: string;
  readonly title: string;
  readonly body: string;
  readonly summary: string;
  readonly context: string;
}

/** Newly arrived response-approval cards not yet announced on this thread. */
export function newResponseApprovalNotices(
  pendingUserInputs: ReadonlyArray<PendingUserInput>,
  seen: ReadonlySet<string>,
  threadTitle?: string | null,
): ReadonlyArray<ResponseApprovalNotice> {
  const notices: Array<ResponseApprovalNotice> = [];
  const normalizedTitle = threadTitle?.trim() ?? "";
  for (const prompt of pendingUserInputs) {
    const responseApproval = prompt.responseApproval;
    if (!responseApproval) continue;
    const requestId = String(prompt.requestId);
    if (seen.has(requestId)) continue;
    const bodyText = responseApproval.context.trim();
    const label = responseApprovalTitle(responseApproval);
    const question = responseApproval.question.trim();
    const body =
      bodyText.length <= MAX_NOTIFICATION_BODY_CHARS
        ? bodyText
        : `${bodyText.slice(0, MAX_NOTIFICATION_BODY_CHARS - 1).trimEnd()}…`;
    notices.push({
      requestId,
      title: normalizedTitle ? `${normalizedTitle} — ${label}` : label,
      body,
      summary: question.length <= 100 ? question : `${question.slice(0, 99).trimEnd()}…`,
      context: bodyText,
    });
  }
  return notices;
}
