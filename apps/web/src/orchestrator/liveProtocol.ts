import { pastConversationNote } from "@t3tools/shared/pastConversation";
import * as Predicate from "effect/Predicate";
import type { RecentConversationEntry } from "./realtimeProtocol";

export interface LiveTranscriptDelta {
  role: "user" | "assistant";
  text: string;
  startMs: number;
  endMs: number;
}

export function parseLiveTranscript(event: unknown): LiveTranscriptDelta | null {
  if (
    !Predicate.isObject(event) ||
    (event.type !== "session.input_transcript.delta" &&
      event.type !== "session.output_transcript.delta") ||
    typeof event.delta !== "string" ||
    event.delta.length > 8_000 ||
    typeof event.start_ms !== "number" ||
    !Number.isFinite(event.start_ms) ||
    event.start_ms < 0 ||
    typeof event.end_ms !== "number" ||
    !Number.isFinite(event.end_ms) ||
    event.end_ms < event.start_ms
  )
    return null;
  return {
    role: event.type === "session.input_transcript.delta" ? "user" : "assistant",
    text: event.delta,
    startMs: event.start_ms,
    endMs: event.end_ms,
  };
}

/** UTF-8 bytes of one append chunk; see `liveAppendChunks`. */
export const LIVE_APPEND_CHUNK_BYTES = 480;

/** Appends contain at most 500 tokens. A UTF-8 byte ceiling is conservative
 * for every tokenizer, including scripts where one character spans many tokens. */
export function liveAppendChunks(text: string, maxChunks = 8): string[] {
  const chunks: string[] = [];
  const encoder = new TextEncoder();
  let chunk = "";
  let bytes = 0;
  for (const character of text) {
    const length = encoder.encode(character).length;
    if (bytes + length > LIVE_APPEND_CHUNK_BYTES) {
      chunks.push(chunk);
      chunk = "";
      bytes = 0;
    }
    if (chunks.length === maxChunks) return chunks;
    chunk += character;
    bytes += length;
  }
  if (chunk.trim()) chunks.push(chunk);
  return chunks;
}

/**
 * Opening history as a GPT-Live start request may carry it: the newest 24
 * entries, each cut to its last 4,000 characters (the start contracts'
 * limits, which the host enforces with a 400), and only what fits the host's
 * 6,000-byte opening budget, newest first (createGptLiveSession drops the
 * rest the same way).
 */
export function trimLiveHistory(
  entries: ReadonlyArray<RecentConversationEntry>,
): RecentConversationEntry[] {
  const encoder = new TextEncoder();
  let remainingBytes = 6_000;
  const kept: RecentConversationEntry[] = [];
  for (const entry of entries.slice(-24).toReversed()) {
    const text = entry.text.slice(-4_000);
    const bytes = encoder.encode(text).length;
    if (bytes > remainingBytes) continue;
    remainingBytes -= bytes;
    kept.push({ ...entry, text });
  }
  return kept.toReversed();
}

/** Earlier conversation as context for a call: one line each, dated, and closed off. */
function earlierConversation(history: readonly RecentConversationEntry[]): string[] {
  const entries = history.slice(-12);
  if (entries.length === 0) return [];
  return [
    `--- Earlier conversation, before this call. ${pastConversationNote(entries.at(-1)?.createdAt, Date.now())} ---`,
    // A quoted transcript line inside an entry must not read as said on this call.
    ...entries.map(
      (entry) => `${entry.role}: ${entry.text.replace(/\s+/gu, " ").trim().slice(0, 600)}`,
    ),
    "--- End of the earlier conversation. This call: ---",
  ];
}

/** Retains timing and both speakers; a fragment alone never starts work. */
export function createLiveTranscriptContext(history: readonly RecentConversationEntry[] = []) {
  const earlier = earlierConversation(history);
  const fragments: LiveTranscriptDelta[] = [];
  let characters = 0;
  return {
    append: (fragment: LiveTranscriptDelta) => {
      fragments.push(fragment);
      characters += fragment.text.length;
      // A fragment is a word or two; the context below holds some 600 of them.
      while (fragments.length > 1_024 || characters > 64_000)
        characters -= fragments.shift()!.text.length;
    },
    hasUserSpeech: () =>
      fragments.some((fragment) => fragment.role === "user" && fragment.text.trim().length > 0),
    context: () =>
      [
        ...earlier,
        ...[...fragments]
          .sort((a, b) => a.startMs - b.startMs)
          .map((entry) => `${entry.role} [${entry.startMs}-${entry.endMs}ms]: ${entry.text}`),
      ]
        .join("\n")
        .slice(-24_000),
  };
}
