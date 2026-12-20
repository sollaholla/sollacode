import type { ThreadId, TurnId } from "@t3tools/contracts";
import type { ActiveSharedRequestRecord, SharedRequestReceiptRef } from "./sharedContextState.ts";
import {
  getSharedRequestContext,
  recordSharedRequestReceipt,
} from "./sharedConversationRegistry.ts";

export const visualPolicy =
  "For your own visual work, proactively use display_image inline with a short caption in the owning chat at the first meaningful result, significant revisions or unresolved visible defects, and final appearance before submission or final. Respect opt-outs and select representative views. Skip unchanged duplicates, excessive captures and nonvisual tasks. Paths, promises and tool previews don't deliver. Inspect first. Never post arbitrary files, private captures, secrets or another chat's work. Use the exact chatId on native shared-host calls or that chat's bound client. Verify displayed in that chat. If unavailable or failed, disclose the gap and continue.";

export const visualReminder =
  "No confirmed inline image for this request. Respect opt-outs. Check for prior delivery before retrying. If safe, use display_image now for a representative view of your own work with a short caption. Check the owning chat and result. If unavailable, failed or unsafe, explain briefly and finish without looping.";

const visualSubject =
  /\b(?:ui|ux|screen(?:shot)?s?|layouts?|dashboards?|landing page|websites?|web pages?|mockups?|renders?|visuals?|illustrations?|images?|charts?|animations?|sprites?|logos?|designs?|posters?|interfaces?)\b/i;
const visualAction =
  /\b(?:build|make|create|redesign|style|design|update|implement|draw|fix|change|render|generate|improve|polish|adjust)\b/i;
const visualResult =
  /\b(?:rendered|drew|styled|redesigned|captured|generated|created|built|implemented|updated|painted|finished|fixed|reworked|revised)\b.{0,75}\b(?:ui|layouts?|dashboards?|landing page|websites?|web pages?|mockups?|illustrations?|screenshots?|renders?|animations?|sprites?|logos?|posters?|charts?)\b|\b(?:screenshot|render|mockup|visual preview) (?:shows|is ready|saved)\b/i;

export function visualEvidence(record: ActiveSharedRequestRecord, result?: string) {
  // A browser snapshot alone is also common during research and sign-in.
  const visualTask = [record.originalIntent, ...record.latestSteering].some(
    (text) =>
      visualAction.test(text) &&
      visualSubject.test(text) &&
      !/\b(?:api|database|backend|metadata|credentials?|sign[- ]?in)\b/i.test(text),
  );
  if (result !== undefined)
    return (
      // "Fixed the chart API" and "updated the dashboard database" are
      // not evidence of pixels. Only explicit capture/render statements stand alone.
      (visualTask && visualResult.test(result)) ||
      /\b(?:rendered|captured|exported|drew)\s+(?:(?:an?|the|new|updated|final|first|revised)\s+){0,4}(?:screenshots?|mockups?|charts?|layouts?|dashboard|posters?|logos?|illustrations?|sprites?|ui)\b(?!\s+(?:api|metadata|database|backend|schema|query)\b)/i.test(
        result,
      ) ||
      (/\b(?:screenshot|render|mockup|preview)\b/i.test(result) &&
        /\.(?:png|jpe?g|webp|gif)\b/i.test(result) &&
        visualTask)
    );
  return visualTask;
}

export function reportsUnavailable(text: string) {
  return /(?:display_image|inline (?:image|post|delivery)|screenshot).{0,48}(?:unavailable|failed|unsafe|missing|not available|not supported|disabled|private)|(?:cannot|couldn.t|unable to|can.t|no access to).{0,40}(?:display_image|inline|screenshot)/i.test(
    text,
  );
}

export function canRemind(record: ActiveSharedRequestRecord) {
  if (
    record.parked ||
    record.receipts.some((r) => r.kind === "recorded_submission" || r.kind.startsWith("pending_"))
  )
    return false;
  if (
    [record.originalIntent, ...record.latestSteering, ...record.constraints].some((text) =>
      /\b(?:stop|cancel)\b.{0,20}\b(?:work|task|request)\b|^(?:stop|cancel)\b|\b(?:no|never|don't|do not|without|skip)\s+(?:(?:send|post|share|show|display|take|use)\w*\s+)?(?:any\s+)?(?:screenshots?|images?|visuals?|display_image)\b|\btext.only\b/i.test(
        text,
      ),
    )
  )
    return false;
  return record.receipts.some((r) => r.kind === "visual_progress" && r.receiptId === "observed");
}

// A single durable slot per request. Never retain file paths, pixels or captions.
// Late attempts cannot undo a post, or re-arm a spent reminder.
export function noteVisualProgress(
  chatId: ThreadId,
  requestId: TurnId,
  state: "observed" | "reminded" | "displayed",
  recordedAt: number,
  messageId?: string,
) {
  const record = getSharedRequestContext(chatId, requestId);
  if (!record) return;
  const prior = record.receipts.find((r) => r.kind === "visual_progress");
  if (state === "observed" && prior) return;
  if (state === "reminded" && !canRemind(record)) return;
  if (state === "displayed" && !messageId) return;
  const receipt: SharedRequestReceiptRef = {
    kind: "visual_progress",
    toolName: "display_image",
    receiptId: messageId ?? state,
    summary:
      state === "displayed"
        ? "Inline image delivered. Skip unchanged views."
        : state === "reminded"
          ? "Inline delivery unconfirmed. Reminder already issued."
          : "Visual work observed. Inline delivery unconfirmed.",
    recordedAt,
  };
  recordSharedRequestReceipt(chatId, requestId, receipt);
}
