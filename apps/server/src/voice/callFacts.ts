/**
 * What is happening right now, as a live voice's fast model is told it before
 * every request. Most of what a waiting person asks ("what's taking so long?",
 * "is it done?") is answered here, so it needs neither a lookup nor the chat.
 */
import type { ThreadId } from "@t3tools/contracts";

import { type ChatNow, spokenAge, spokenChatNow } from "./chatNow.ts";

/** Another chat that is working or waiting for the person. */
export interface ChatAtWork {
  readonly title: string;
  readonly project: string | null;
  readonly since: string | null;
  readonly waitsForPerson: boolean;
  /** A side chat of the one the voice speaks for. */
  readonly own: boolean;
}

export interface CallFacts {
  readonly nowMs: number;
  /** The person's local time, in words. */
  readonly clock: string;
  readonly threadId: ThreadId;
  /** Null when the chat could not be read. */
  readonly chat: ChatNow | null;
  readonly others: ReadonlyArray<ChatAtWork>;
  /** How many more are at work than `others` lists. */
  readonly moreAtWork: number;
  /** What the voice did itself on this call. */
  readonly done: ReadonlyArray<string>;
  /** The chat it asked whether to stop, waiting for a yes. */
  readonly askedToStop: string | null;
  /** The person turned news of other chats off for this call. */
  readonly otherNewsOff: boolean;
}

export function describeCallFacts(facts: CallFacts): string {
  const { chat, nowMs } = facts;
  const lines = [`It is ${facts.clock}.`, `Your chat (threadId ${facts.threadId}):`];
  if (chat === null) lines.push("- It could not be read just now.");
  else {
    lines.push(
      chat.working
        ? `- Working${chat.workingSince === null ? "" : `, for ${spokenAge(chat.workingSince, nowMs)}`}. ${spokenChatNow(chat, nowMs)}`.trimEnd()
        : `- Not working on anything. ${spokenChatNow(chat, nowMs)}`.trimEnd(),
    );
    if (chat.step?.detail) lines.push(`- That step in full: ${chat.step.detail}`);
    for (const { text, at } of chat.wrote)
      lines.push(`- You wrote there ${spokenAge(at, nowMs)} ago: "${text}"`);
  }
  if (facts.others.length === 0) lines.push("No other chat is working.");
  else {
    lines.push("Other chats at work or waiting for the person:");
    for (const other of facts.others)
      lines.push(
        `- "${other.title}"${other.project === null ? "" : ` in ${other.project}`}${other.own ? ", a side chat of yours" : ""}: ${other.waitsForPerson ? "waiting for the person" : "working"}${other.since === null ? "" : `, for ${spokenAge(other.since, nowMs)}`}`,
      );
    if (facts.moreAtWork > 0) lines.push(`- and ${facts.moreAtWork} more`);
  }
  if (facts.done.length > 0)
    lines.push("Already done by you on this call:", ...facts.done.map((said) => `- ${said}`));
  if (facts.askedToStop !== null)
    lines.push(
      `You asked the person whether to stop "${facts.askedToStop}". If their latest words say yes, call stop_chat for it now.`,
    );
  if (facts.otherNewsOff) lines.push("News of the person's other chats is off for this call.");
  return lines.join("\n");
}
