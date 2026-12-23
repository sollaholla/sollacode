/**
 * What a call says of what the chat behind it writes, and when.
 *
 * A chat can write an answer and carry on for minutes, or keep one message open
 * for the whole turn, so a call that waits for the turn to end leaves the
 * person asking again for something already written. Its text is said once it is
 * written instead, exactly once, while notes between steps stay quiet.
 */
import type { MessageId, OrchestrationEvent, ThreadId } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  plainSpoken,
  SPOKEN_REPLY_MAX_CHARS,
  spokenReplies,
} from "../vm/agentCall/instructionsAndSpeech.ts";

/**
 * Text up to this long that is followed straight away by a step of work is a
 * working note ("I'll check the log now."); longer text answers something.
 */
export const WORKING_NOTE_MAX_CHARS = 200;
/** Text that has not grown for this long is finished, even in a message still open. */
export const TEXT_SETTLES_AFTER = Duration.millis(1_500);
/**
 * How long before a delegation reaches the host the device may already have
 * stopped reading the one before it: it switches as GPT-Live starts the new
 * delegation, then waits for trailing words (350 ms) and the network. What an
 * older delegation's stream sent in that window may never have been heard.
 */
export const HEARD_GRACE_MS = 2_500;

/** A long step sends nothing for minutes, so the chat is read again this often for how it stands. */
const READ_AGAIN_EVERY = Duration.seconds(30);

/** A message the chat wrote, oldest first. */
export interface WrittenMessage {
  readonly id: MessageId;
  readonly text: string;
  readonly streaming: boolean;
  readonly updatedAt: string;
  /** Set when the chat answered one of the person's messages by name. */
  readonly replyTo?: unknown;
}

/** One call's memory of what its chat wrote. */
export interface CallSpeech {
  /** Per message, how much of its spoken text the call is done with. */
  readonly done: Map<MessageId, number>;
  /** What was said and to which delegation, so it can be taken back. */
  said: ReadonlyArray<{
    readonly id: MessageId;
    readonly from: number;
    readonly delegationId: string;
    readonly at: number;
  }>;
  /** The latest working note left unsaid. */
  note: string;
  /** Nothing was said since the chat was last asked something: even a note is worth saying. */
  owed: boolean;
  /** The approval or question the call last read out, and to whom. */
  asked: (SpeechListener & { readonly requestId: string }) | null;
  /** Who heard that the chat's work for the call is over; null while it is not. */
  ended: SpeechListener | null;
}

/** A call about to ask the chat something; what the chat wrote before is not the call's to say. */
export const startCallSpeech = (written: ReadonlyArray<WrittenMessage>): CallSpeech => ({
  done: new Map(written.map((message) => [message.id, plainSpoken(message.text).length])),
  said: [],
  note: "",
  owed: true,
  asked: null,
  ended: null,
});

/** The delegation hearing what is said, or null for one a newer delegation replaced. */
export interface SpeechListener {
  readonly delegationId: string;
  readonly at: number;
}

/**
 * A delegation arrived, or was asked again: what older ones said just before,
 * and what it said itself, is still to say, since the device may never have
 * played it.
 */
export const takeBackUnheard = (speech: CallSpeech, delegationId: string, arrivedAt: number) => {
  const heard = (entry: SpeechListener) =>
    entry.delegationId !== delegationId && entry.at < arrivedAt - HEARD_GRACE_MS;
  for (const entry of speech.said) {
    if (heard(entry)) continue;
    speech.done.set(entry.id, Math.min(entry.from, speech.done.get(entry.id) ?? entry.from));
    speech.owed = true;
  }
  speech.said = speech.said.filter(heard);
  if (speech.asked !== null && !heard(speech.asked)) speech.asked = null;
  if (speech.ended !== null && !heard(speech.ended)) speech.ended = null;
};

/** Whether an approval or question is still to be read out: each is, once. */
export const askOnce = (speech: CallSpeech, requestId: string, listener: SpeechListener) => {
  if (speech.asked?.requestId === requestId) return false;
  speech.asked = { ...listener, requestId };
  return true;
};

const unsaidParts = (speech: CallSpeech, messages: ReadonlyArray<WrittenMessage>) =>
  messages.flatMap((message) => {
    const text = plainSpoken(message.text);
    const from = speech.done.get(message.id) ?? 0;
    const unsaid = text.slice(from).trim();
    return unsaid ? [{ message, from, to: text.length, unsaid }] : [];
  });

const isNote = ({ message, unsaid }: ReturnType<typeof unsaidParts>[number]) =>
  !message.streaming && message.replyTo === undefined && unsaid.length <= WORKING_NOTE_MAX_CHARS;

/**
 * More words are about to go to a chat still at work for the call, so the next
 * text is owed to the person. The notes it wrote while nothing followed it
 * stay unsaid, all but the latest. Once the work is over (`ended`) the next
 * request starts anew with `startCallSpeech` instead: what the chat wrote in
 * between is not an answer to it.
 */
export const expectReply = (speech: CallSpeech, messages: ReadonlyArray<WrittenMessage>) => {
  if (!speech.owed)
    for (const part of unsaidParts(speech, messages).slice(0, -1))
      if (isNote(part)) speech.done.set(part.message.id, part.to);
  speech.note = "";
  speech.owed = true;
};

const say = (
  speech: CallSpeech,
  parts: ReturnType<typeof unsaidParts>,
  listener: SpeechListener | null,
  maxChars: number | undefined,
) => {
  if (listener !== null) {
    for (const { message, to } of parts) speech.done.set(message.id, to);
    speech.said = [
      ...speech.said,
      ...parts.map(({ message, from }) => ({ id: message.id, from, ...listener })),
    ];
    speech.note = "";
    speech.owed = false;
  }
  return spokenReplies(
    parts.map(({ unsaid }) => unsaid),
    maxChars ?? SPOKEN_REPLY_MAX_CHARS,
  );
};

/**
 * What to say now of a chat that is not done, or "" to keep quiet: text that
 * has settled, and at once a closed message that answers something. With
 * `step` the chat has just started or finished a step of work, so a short
 * closed message is a note on it; with `asking` it waits on the person, who
 * hears what it wrote before its question.
 */
export function speakWhileWorking(
  speech: CallSpeech,
  messages: ReadonlyArray<WrittenMessage>,
  listener: SpeechListener,
  { step, asking = false }: { readonly step: boolean; readonly asking?: boolean },
): string {
  const parts = unsaidParts(speech, messages);
  const settledBefore = listener.at - Duration.toMillis(TEXT_SETTLES_AFTER);
  const last = parts.findLastIndex(
    (part) =>
      Date.parse(part.message.updatedAt) <= settledBefore ||
      (!part.message.streaming && (speech.owed || asking || !isNote(part))),
  );
  if (last >= 0) return say(speech, parts.slice(0, last + 1), listener, undefined);
  if (step)
    for (const part of parts)
      if (isNote(part)) {
        speech.done.set(part.message.id, part.to);
        speech.note = part.unsaid;
      }
  return "";
}

/**
 * What is left to say once the chat is done: everything not said yet, else the
 * note it stopped on. "" when the person has already heard it all.
 */
export function speakWhenDone(
  speech: CallSpeech,
  messages: ReadonlyArray<WrittenMessage>,
  listener: SpeechListener | null,
  maxChars?: number,
): string {
  const { note } = speech;
  return say(speech, unsaidParts(speech, messages), listener, maxChars) || note;
}

/**
 * When to read a chat again to speak for it: at once on an event `wakes` picks,
 * on a message it closes and on each step of its work, once its text has
 * settled, and every so often through a long step. Each value is whether a step
 * happened since the last one. The first comes at once. Subscribes before
 * returning, so nothing in between is missed.
 */
export const chatReads = Effect.fnUntraced(function* (
  events: Stream.Stream<OrchestrationEvent>,
  threadId: ThreadId,
  wakes: (event: OrchestrationEvent) => boolean,
) {
  const reads = yield* Queue.sliding<void>(1);
  const written = yield* Queue.sliding<void>(1);
  let step = false;
  const read = Queue.offer(reads, undefined);
  yield* events.pipe(
    Stream.filter((event) => event.aggregateKind === "thread" && event.aggregateId === threadId),
    Stream.runForEach((event) => {
      if (event.type === "thread.message-sent" && event.payload.role === "assistant") {
        if (event.payload.voiceTranscript === true) return Effect.void;
        const text = Queue.offer(written, undefined);
        return event.payload.streaming ? text : Effect.andThen(text, read);
      }
      if (
        event.type === "thread.activity-appended" &&
        /^(?:tool\.(?:started|completed)|task\.started)$/u.test(event.payload.activity.kind)
      ) {
        step = true;
        return read;
      }
      return wakes(event) ? read : Effect.void;
    }),
    Effect.forkScoped({ startImmediately: true }),
  );
  // Also covers text written just before this started.
  yield* Queue.offer(written, undefined);
  yield* Stream.fromQueue(written).pipe(
    Stream.debounce(TEXT_SETTLES_AFTER),
    Stream.runForEach(() => read),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* read.pipe(
    Effect.delay(READ_AGAIN_EVERY),
    Effect.forever,
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* read;
  return Stream.fromQueue(reads).pipe(
    Stream.map(() => {
      const stepped = step;
      step = false;
      return stepped;
    }),
  );
});
