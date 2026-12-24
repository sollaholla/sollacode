import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";

import type { OrchestratorEvent, OrchestratorEventKind, OrchestratorWorld } from "./events";

/**
 * When a voice call tells the person news of their other chats.
 *
 * News used to be spoken the moment it happened, so someone waiting for an
 * answer heard about everything except what they had asked for (2026-12-23). It
 * now waits until they have their answer and the call has gone quiet, and is
 * then offered in one sentence rather than read out. Work they asked for on this
 * call is never held, and they can turn the rest off for the call.
 */

/** How long nobody has spoken before news may come up. */
export const QUIET_MS = 4_000;
/** The same while the call still works on something the person asked for. */
export const QUIET_WHILE_WORKING_MS = 60_000;
/** More chats than this are counted, not named. */
const MAX_NAMED = 2;

type News = Pick<OrchestratorEvent, "kind" | "title" | "threadKey" | "outcome">;

/** What to do with a piece of news: say it, keep it for later, or leave it out of the call. */
export type NewsVerdict = "say" | "hold" | "drop";

const NEWS_ORDER: Record<OrchestratorEventKind, number> = {
  "approval-needed": 0,
  "input-needed": 1,
  "thread-failed": 2,
  "auto-resume-stuck": 3,
  "thread-finished": 4,
  "task-completed": 5,
};

function newsPhrase({ kind, title, outcome }: News): string {
  switch (kind) {
    case "approval-needed":
      return `"${title}" needs an approval`;
    case "input-needed":
      return `"${title}" has a question`;
    case "thread-failed":
      return `"${title}" hit an error`;
    case "auto-resume-stuck":
      return `"${title}" is stuck waiting to resume`;
    case "task-completed":
      return `a background task in "${title}" finished`;
    case "thread-finished":
      return outcome === "partial" ? `"${title}" stopped early` : `"${title}" finished`;
  }
}

/** One sentence offering the held news, for the voice to say in its own words. */
export function offerNews(items: ReadonlyArray<News>): string {
  const ordered = items.toSorted((left, right) => NEWS_ORDER[left.kind] - NEWS_ORDER[right.kind]);
  const more = ordered.length - MAX_NAMED;
  const parts = [
    ...ordered.slice(0, MAX_NAMED).map(newsPhrase),
    ...(more > 0 ? [`${more} other chat${more === 1 ? " has" : "s have"} news`] : []),
  ];
  const list =
    parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  return `News of the person's other chats: ${list}. Offer it in one short sentence and ask whether they want to hear more. Give no details unless they do.`;
}

/**
 * Whether a chat is doing something the person asked for on this call: the
 * orchestrator, or a side chat of it, started the chat since the call began.
 */
export function isWorkOfCall(
  world: OrchestratorWorld,
  threadKey: string,
  callStartedAtMs: number | null,
): boolean {
  const thread = world.get(threadKey);
  if (thread === undefined || callStartedAtMs === null) return false;
  if (!(Date.parse(thread.createdAt) >= callStartedAtMs)) return false;
  const startedBy = thread.sideChatParentThreadId ?? thread.startedByThreadId;
  if (startedBy === null) return false;
  const parent = world.get(`${thread.environmentId}:${startedBy}`)?.sideChatParentThreadId;
  return isOrchestratorThreadId(startedBy) || (parent != null && isOrchestratorThreadId(parent));
}

export interface CallNews {
  /** The person started voice. A reconnect calls it too, and changes nothing. */
  readonly begin: () => void;
  /** The call is over; what is still held stays visible in the app only. */
  readonly end: () => void;
  /** When the call began, or null outside one. */
  readonly startedAtMs: () => number | null;
  /** The person asked something and has not heard anything back yet. */
  readonly setAwaitingAnswer: (awaiting: boolean) => void;
  readonly setWorking: (working: boolean) => void;
  readonly setSpeaking: (speaking: boolean) => void;
  /** Either side just said something. */
  readonly heard: () => void;
  /** The person turned news of other chats off or on for this call. */
  readonly setWanted: (wanted: boolean) => void;
  /** Decides on one piece of news, and keeps it when it has to wait. */
  readonly take: (news: News, isCallWork: boolean) => NewsVerdict;
}

export function createCallNews(options: {
  /** Says it in the live session; false when there is none to say it in. */
  readonly say: (text: string) => boolean;
  /** Whether held news is still true, such as an approval nobody has given yet. */
  readonly stillTrue: (news: News) => boolean;
}): CallNews {
  let startedAt: number | null = null;
  let wanted = true;
  let awaitingAnswer = false;
  let working = false;
  let speaking = false;
  let lastWordsAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** The latest news of each chat. */
  const held = new Map<string, News>();

  /** How long until news may come up; null while the person waits or someone speaks. */
  const quietIn = () =>
    awaitingAnswer || speaking
      ? null
      : Math.max(0, lastWordsAt + (working ? QUIET_WHILE_WORKING_MS : QUIET_MS) - Date.now());

  const offer = () => {
    timer = null;
    const items = [...held.values()].filter(options.stillTrue);
    // With no session to say it in, it waits for the next sign of life.
    if (items.length > 0 && !options.say(offerNews(items))) return;
    held.clear();
    if (items.length > 0) lastWordsAt = Date.now();
  };
  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const delay = held.size === 0 ? null : quietIn();
    if (delay !== null) timer = setTimeout(offer, delay);
  };
  const heard = () => {
    lastWordsAt = Date.now();
    schedule();
  };

  return {
    begin: () => {
      startedAt ??= Date.now();
      heard();
    },
    end: () => {
      startedAt = null;
      wanted = true;
      awaitingAnswer = false;
      working = false;
      speaking = false;
      held.clear();
      schedule();
    },
    startedAtMs: () => startedAt,
    setAwaitingAnswer: (next) => {
      awaitingAnswer = next;
      schedule();
    },
    setWorking: (next) => {
      if (working === next) return;
      working = next;
      schedule();
    },
    setSpeaking: (next) => {
      if (speaking === next) return;
      speaking = next;
      heard();
    },
    heard,
    setWanted: (next) => {
      wanted = next;
      if (!next) held.clear();
      schedule();
    },
    take: (news, isCallWork) => {
      if (isCallWork) return "say";
      if (!wanted) return "drop";
      if (held.size === 0 && quietIn() === 0) return "say";
      held.set(news.threadKey, news);
      schedule();
      return "hold";
    },
  };
}
