import { PREVIEW_USER_CONTROL_WAIT_MS } from "@t3tools/contracts";

export function previewForeignAgentTabErrorMessage(tabId: string, operation: string): string {
  return `Tab ${tabId} belongs to another thread and cannot be used for ${operation}. Use only tabs listed by preview_status for the current thread. Omit tabId to use this thread's current tab, or call preview_open without that tabId to create or reuse a tab inside this thread.`;
}

/**
 * Formats the refusal message when a user holds control of a preview tab.
 * `controlReturned` is what the broker's wait found: true once the person
 * handed the tab back, false when they still held it after the wait, and
 * undefined where no wait ran (the desktop's own refusal, before the broker).
 */
export function previewUserInControlErrorMessage(
  tabId: string | undefined,
  operation: string,
  userControlUntil: string | undefined,
  interrupted = false,
  controlReturned?: boolean,
): string {
  const tab = tabId ? `tab ${tabId}` : "this tab";
  const what = interrupted
    ? `The person took control of ${tab} while ${operation} was queued or running, so it was stopped; part of it may already have reached the page.`
    : `The person has taken control of ${tab}, so ${operation} was not run and nothing on the page changed.`;
  if (controlReturned === true) {
    return `${what} They have handed it back now, so carry on in this tab: take a preview_snapshot first, since they may have changed the page, then retry.`;
  }
  const seconds = PREVIEW_USER_CONTROL_WAIT_MS / 1000;
  const stillUsing =
    controlReturned === false ? ` They were still using it after a ${seconds}-second wait.` : "";
  const until = userControlUntil
    ? ` Control returns to agents at ${userControlUntil} if they stop using the page, or sooner if they give it back.`
    : " Control returns when they give it back.";
  const retry = interrupted
    ? "Keep waiting for this tab: once control returns, take a preview_snapshot before retrying, since part of it may have run. Calling a page action again waits up to"
    : "Keep waiting for this tab: call the same action again, and it waits up to";
  return `${what}${stillUsing}${until} ${retry} ${seconds} seconds for the tab to come back. Do not open a new tab (preview_open) or reach this page another way to redo this work, and do not give up, end your turn or reply AGENT_STOP while the person has the tab: they expect you to carry on in it once they hand it back. The one exception is a page waiting on them because you asked (a sign-in, verification or download answer): then end your turn as that request said. A new tab for unrelated work, or one you were going to open anyway, is fine. preview_status and preview_snapshot keep working meanwhile.`;
}
