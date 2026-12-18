/**
 * Answers typed into a question card that have not reached the agent yet.
 *
 * Kept in sessionStorage so a page reload does not wipe them: a phone reloads
 * on a new web bundle, after WebKit drops the page, or after a lost link. On
 * 2026-12-09 an answer typed while the Mac restarted was gone when the card
 * came back, and the person had to write it again. sessionStorage belongs to
 * the tab and dies with it, so nothing here outlives the session.
 */
const PREFIX = "solla:pending-answer:";
// One answer is prose, not a document. Anything larger is not worth a
// storage quota error.
const MAX_STORED_CHARS = 64_000;

function key(environmentId: string, threadId: string, requestId: string): string {
  return `${PREFIX}${environmentId}:${threadId}:${requestId}`;
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

export function readPendingAnswerDraft<T>(
  environmentId: string,
  threadId: string,
  requestId: string,
): T | null {
  const raw = storage()?.getItem(key(environmentId, threadId, requestId));
  if (!raw || raw.length > MAX_STORED_CHARS) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" ? (parsed as T) : null;
  } catch {
    return null;
  }
}

export function writePendingAnswerDraft(
  environmentId: string,
  threadId: string,
  requestId: string,
  answers: unknown,
): void {
  const store = storage();
  if (!store) return;
  const id = key(environmentId, threadId, requestId);
  try {
    const raw = JSON.stringify(answers);
    if (raw.length > MAX_STORED_CHARS || raw === "{}") store.removeItem(id);
    else store.setItem(id, raw);
  } catch {
    // Full or unavailable storage only loses the reload safety net.
  }
}

export function clearPendingAnswerDraft(
  environmentId: string,
  threadId: string,
  requestId: string,
): void {
  try {
    storage()?.removeItem(key(environmentId, threadId, requestId));
  } catch {
    // Nothing to clear.
  }
}
