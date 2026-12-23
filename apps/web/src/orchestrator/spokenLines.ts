import type { VoiceTranscriptEntry } from "./session/threadSnapshot";

/**
 * Captions of one sentence follow each other within this long: one appears once
 * the person has paused for a moment, so a sentence with pauses in it makes several.
 */
export const SAME_SENTENCE_MS = 4_000;

/** Joins a caption to the one before it; punctuation follows its word. */
const joined = (before: string, next: string) =>
  /^[.,!?;:…)]/u.test(next) ? `${before}${next}` : `${before} ${next}`;

/**
 * Records what was said on a call, each sentence of the person's as one
 * message even when they pause in it. What the voice says ends a sentence, so
 * the order they spoke in stays.
 */
export function createSpokenLines(record: (entry: VoiceTranscriptEntry, at: Date) => void) {
  let held: { readonly text: string; readonly at: Date } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Records the sentence being held at once: something that relies on it comes next. */
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    const line = held;
    held = null;
    if (line !== null) record({ role: "user", text: line.text }, line.at);
  };
  return {
    add: (entry: VoiceTranscriptEntry) => {
      const at = new Date();
      if (entry.role !== "user") {
        flush();
        record(entry, at);
        return;
      }
      held = { text: held === null ? entry.text : joined(held.text, entry.text), at };
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, SAME_SENTENCE_MS);
    },
    flush,
  };
}
