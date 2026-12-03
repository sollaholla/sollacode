import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { INLINE_TERMINAL_CONTEXT_PLACEHOLDER } from "~/lib/terminalContext";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

/** A beat after a reply settles, so a person already typing never pays for a draft. */
export const FOLLOW_UP_REQUEST_DELAY_MS = 700;
const FOLLOW_UP_CACHE_ENTRIES = 200;

/**
 * Keep the suggestion visible while the draft is still an exact prefix. The
 * caret and selection can move without changing the editor's surrounding layout.
 */
export function resolveFollowUpSuggestionPreview(input: {
  readonly value: string;
  readonly suggestion: string | null;
}): string | null {
  const { value, suggestion } = input;
  if (suggestion === null || suggestion.length === 0) return null;
  if (value.length === 0) return suggestion;
  if (
    value.includes("\n") ||
    value.includes("@") ||
    value.includes("$") ||
    value.includes(INLINE_TERMINAL_CONTEXT_PLACEHOLDER)
  ) {
    return null;
  }
  return suggestion.length > value.length && suggestion.startsWith(value) ? suggestion : null;
}

/** Whether a key press accepts the draft: plain Tab, outside an input method. */
export function acceptsFollowUpWithKey(event: {
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly isComposing: boolean;
  readonly keyCode: number;
  readonly target?: EventTarget | null;
}): boolean {
  const target = event.target;
  const hasSelection =
    target != null &&
    (target instanceof HTMLTextAreaElement
      ? target.selectionStart !== target.selectionEnd
      : target instanceof HTMLElement &&
        target.ownerDocument.getSelection()?.isCollapsed === false);
  return (
    !hasSelection &&
    !event.shiftKey &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.isComposing &&
    event.keyCode !== 229
  );
}

// Drafts already fetched, by `${environmentId}:${threadId}:${replyId}`, so
// switching chats and back never asks the host again.
const drafts = new Map<string, string | null>();

function rememberDraft(key: string, suggestion: string | null) {
  drafts.delete(key);
  drafts.set(key, suggestion);
  while (drafts.size > FOLLOW_UP_CACHE_ENTRIES) {
    const oldest = drafts.keys().next().value;
    if (oldest === undefined) break;
    drafts.delete(oldest);
  }
}

/**
 * The drafted next message for the agent reply `replyId`, once the host has
 * written it. Pass a null `replyId` while the chat is not waiting on the
 * person. A draft is only requested while the composer is empty; one already
 * fetched still shows as the person types its start.
 */
export function useFollowUpSuggestion(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly replyId: MessageId | null;
  readonly enabled: boolean;
  readonly composerEmpty: boolean;
}): string | null {
  const { environmentId, threadId, replyId, enabled, composerEmpty } = input;
  const request = useAtomCommand(serverEnvironment.followUpSuggestion, {
    reportFailure: false,
    reportDefect: false,
  });
  const key =
    enabled && threadId !== null && replyId !== null
      ? `${environmentId}:${threadId}:${replyId}`
      : null;
  const [loaded, setLoaded] = useState<{ key: string; suggestion: string | null } | null>(null);

  useEffect(() => {
    if (key === null || threadId === null) return;
    if (drafts.has(key)) {
      setLoaded({ key, suggestion: drafts.get(key) ?? null });
      return;
    }
    if (!composerEmpty) return;
    let current = true;
    const timer = window.setTimeout(() => {
      void request({ environmentId, input: { threadId } }).then((result) => {
        if (result._tag !== "Success" || result.value.messageId === null) return;
        const answeredKey = `${environmentId}:${threadId}:${result.value.messageId}`;
        rememberDraft(answeredKey, result.value.suggestion);
        if (current && answeredKey === key) {
          setLoaded({ key, suggestion: result.value.suggestion });
        }
      });
    }, FOLLOW_UP_REQUEST_DELAY_MS);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [composerEmpty, environmentId, key, request, threadId]);

  return loaded !== null && loaded.key === key ? loaded.suggestion : null;
}
