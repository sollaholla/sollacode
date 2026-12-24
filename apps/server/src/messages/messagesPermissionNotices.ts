/**
 * One-shot notices telling a custom agent when the user changed its Messages
 * permissions in Settings › Messages (Mac).
 *
 * Nothing is front-loaded onto startup or ordinary turns: a notice is queued
 * only when the user actively modifies an agent's Messages settings, collapsed
 * against the pre-edit baseline if several toggles are clicked before the next
 * turn, and consumed once when that turn is sent to the provider.
 *
 * Turning Messages on or off for a running agent is told at once instead, as a
 * chat message (see textingNudge.ts). A notice covers that change only when the
 * agent is stopped or the message couldn't be sent.
 *
 * @module messages/messagesPermissionNotices
 */
import type { ThreadId, VmAgentMessagesContact, VmAgentMessagesSettings } from "@t3tools/contracts";

import { normalizeHandle } from "./messagesLogic.ts";

interface PendingPermissionNotice {
  readonly baseline: VmAgentMessagesSettings | null;
  readonly summary: string;
}

export interface MessagesPermissionNoticeStore {
  readonly pending: Map<ThreadId, PendingPermissionNotice>;
}

export const processMessagesPermissionNotices: MessagesPermissionNoticeStore = {
  pending: new Map(),
};

const contactLabel = (contact: VmAgentMessagesContact): string =>
  contact.name?.trim() || contact.handle;

const contactSummary = (contact: VmAgentMessagesContact): string =>
  contact.allowGroupChats === true ? `${contact.mode}, group chats on` : contact.mode;

/**
 * Concise one-line description of what changed between two Messages settings
 * snapshots for one agent, or null when nothing effective changed.
 */
export function summarizeMessagesSettingsDelta(
  previous: VmAgentMessagesSettings | null,
  next: VmAgentMessagesSettings,
): string | null {
  const prevEnabled = previous?.enabled ?? false;
  if (!next.enabled) {
    return prevEnabled
      ? "[Messages settings updated by the user: Messages is now turned off for this agent.]"
      : null;
  }

  const changes: Array<string> = [];
  if (!prevEnabled) {
    changes.push("Messages enabled");
  }
  if ((previous?.noteToSelf ?? false) !== next.noteToSelf) {
    changes.push(next.noteToSelf ? "note-to-self enabled" : "note-to-self disabled");
  }

  const prevContacts = new Map(
    (previous?.contacts ?? []).map(
      (contact) => [normalizeHandle(contact.handle), contact] as const,
    ),
  );
  const nextContacts = new Map(
    next.contacts.map((contact) => [normalizeHandle(contact.handle), contact] as const),
  );

  for (const [key, contact] of nextContacts) {
    const before = prevContacts.get(key);
    if (before === undefined) {
      changes.push(`added ${contactLabel(contact)} (${contactSummary(contact)})`);
      continue;
    }
    const parts: Array<string> = [];
    if (before.mode !== contact.mode) {
      parts.push(`mode is now ${contact.mode}`);
    }
    const beforeGroups = before.allowGroupChats === true;
    const nextGroups = contact.allowGroupChats === true;
    if (beforeGroups !== nextGroups) {
      parts.push(nextGroups ? "group chats enabled" : "group chats disabled");
    }
    if ((before.instructions ?? null) !== (contact.instructions ?? null)) {
      parts.push("instructions updated");
    }
    if (parts.length > 0) {
      changes.push(`${contactLabel(contact)} (${parts.join(", ")})`);
    }
  }

  for (const [key, before] of prevContacts) {
    if (!nextContacts.has(key)) {
      changes.push(`removed ${contactLabel(before)}`);
    }
  }

  if (changes.length === 0) return null;
  return `[Messages settings updated by the user: ${changes.join("; ")}. Call agent_workspace list_chats to see current authorized chats.]`;
}

export function recordMessagesPermissionChange(
  threadId: ThreadId,
  previous: VmAgentMessagesSettings | null,
  next: VmAgentMessagesSettings,
  store: MessagesPermissionNoticeStore = processMessagesPermissionNotices,
): void {
  const existing = store.pending.get(threadId);
  const baseline = existing ? existing.baseline : previous;
  const summary = summarizeMessagesSettingsDelta(baseline, next);
  if (summary === null) {
    store.pending.delete(threadId);
    return;
  }
  store.pending.set(threadId, { baseline, summary });
}

export function peekMessagesPermissionNotice(
  threadId: ThreadId,
  store: MessagesPermissionNoticeStore = processMessagesPermissionNotices,
): string | null {
  return store.pending.get(threadId)?.summary ?? null;
}

export function clearMessagesPermissionNotice(
  threadId: ThreadId,
  store: MessagesPermissionNoticeStore = processMessagesPermissionNotices,
): void {
  store.pending.delete(threadId);
}

export function consumeMessagesPermissionNotice(
  threadId: ThreadId,
  store: MessagesPermissionNoticeStore = processMessagesPermissionNotices,
): string | null {
  const entry = store.pending.get(threadId);
  if (entry === undefined) return null;
  store.pending.delete(threadId);
  return entry.summary;
}
