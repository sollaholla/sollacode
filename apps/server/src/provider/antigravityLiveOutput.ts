/**
 * Live output for an Antigravity command that is still running.
 *
 * `agy`'s stream says a command started and, when it ends, what it printed;
 * a build that takes ten minutes is ten minutes of nothing in between. The
 * CLI does keep the output as it arrives, in a log beside its conversation:
 * `<home>/.gemini/antigravity-cli/brain/<conversation>/.system_generated/tasks/task-<step>.log`
 * (the file appears once a command outlives the CLI's short wait, and the
 * number is the step's index: verified against agy 1.5.12 on 2026-11-19).
 * This reads the end of that file so the row can show what the command is
 * doing.
 *
 * The path is built here from the conversation id and step index Solla
 * already holds, never from text the CLI or the model printed.
 *
 * @module provider/antigravityLiveOutput
 */
import {
  antigravityLiveOutputTail,
  parseAntigravityTranscriptThought,
  type AntigravityTranscriptThought,
} from "@t3tools/shared/antigravityTools";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

/** Bytes read from the end of the log: a screen of output with room to spare. */
const TAIL_READ_BYTES = 8_192;

const CONVERSATION_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** The log AGY writes for one running command, or null when the ids are not ones to build a path from. */
export function antigravityTaskLogPath(
  path: Path.Path,
  input: { readonly home: string; readonly conversationId: string; readonly stepIndex: number },
): string | null {
  if (!CONVERSATION_ID_SHAPE.test(input.conversationId)) return null;
  if (!Number.isSafeInteger(input.stepIndex) || input.stepIndex < 0) return null;
  return path.join(
    input.home,
    ".gemini",
    "antigravity-cli",
    "brain",
    input.conversationId,
    ".system_generated",
    "tasks",
    `task-${input.stepIndex}.log`,
  );
}

export interface AntigravityTaskLogRead {
  /** The file's size at this read, for the next call's `sinceSize`. */
  readonly size: bigint;
  /** The last lines, cleaned for display. */
  readonly tail: string;
}

/**
 * The end of a task log, or null when there is nothing new: no file yet, an
 * unreadable one, or one that has not grown since `sinceSize`.
 */
export const readAntigravityTaskLogTail = Effect.fn("readAntigravityTaskLogTail")(function* (
  logPath: string,
  sinceSize: bigint | null,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(logPath, { flag: "r" });
      const info = yield* file.stat;
      if (info.type !== "File" || info.size === sinceSize) return null;
      const budget = BigInt(TAIL_READ_BYTES);
      const readSize = info.size > budget ? budget : info.size;
      const offset = info.size - readSize;
      if (offset > 0n) yield* file.seek(offset, "start");
      const chunks: Uint8Array[] = [];
      let remaining = Number(readSize);
      while (remaining > 0) {
        const next = yield* file.readAlloc(remaining);
        if (Option.isNone(next) || next.value.byteLength === 0) break;
        chunks.push(next.value);
        remaining -= next.value.byteLength;
      }
      // `fatal: false` turns a code point cut by the read into U+FFFD, and the
      // first line is dropped below whenever the read began mid-file.
      const text = new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
      const read: AntigravityTaskLogRead = {
        size: info.size,
        tail: antigravityLiveOutputTail(text, offset === 0n),
      };
      return read;
    }),
  ).pipe(Effect.orElseSucceed(() => null));
});

/**
 * How long to wait between published updates for a command of this age.
 * Every update is a stored event, so a long build settles to a slower beat
 * once its first minute, when someone is most likely watching it start, is
 * over.
 */
export function antigravityLiveOutputIntervalMillis(runningForMillis: number): number {
  return runningForMillis < 60_000 ? 2_000 : 5_000;
}

/**
 * The model's thinking, which the stream never carries (agy 1.5.12 sends text
 * and tool calls only). The CLI appends one JSON line per finished step to
 * this file beside the conversation, and a model response's line holds its
 * thinking.
 */
export function antigravityTranscriptPath(
  path: Path.Path,
  input: { readonly home: string; readonly conversationId: string },
): string | null {
  if (!CONVERSATION_ID_SHAPE.test(input.conversationId)) return null;
  return path.join(
    input.home,
    ".gemini",
    "antigravity-cli",
    "brain",
    input.conversationId,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
}

/** Where the last read of a transcript stopped. */
export interface AntigravityTranscriptCursor {
  readonly offset: bigint;
  /** The read stopped inside a line too long to hold; skip to its end. */
  readonly skippingLine: boolean;
}

/** Most bytes one read takes. A line longer than this is skipped, not parsed. */
const TRANSCRIPT_READ_BYTES = 1_048_576;
const NEWLINE = 0x0a;

/** The transcript's size now, so a resumed conversation's earlier turns are not read again. */
export const antigravityTranscriptEnd = Effect.fn("antigravityTranscriptEnd")(function* (
  transcriptPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* fileSystem.stat(transcriptPath).pipe(Effect.orElseSucceed(() => null));
  const cursor: AntigravityTranscriptCursor = {
    offset: info !== null && info.type === "File" ? info.size : 0n,
    skippingLine: false,
  };
  return cursor;
});

/**
 * Complete lines written since `cursor`, and where to read from next. One
 * bounded read per call; a missing or unreadable file yields nothing and
 * leaves the cursor where it was.
 */
export const readAntigravityTranscriptLines = Effect.fn("readAntigravityTranscriptLines")(
  function* (transcriptPath: string, cursor: AntigravityTranscriptCursor) {
    const fileSystem = yield* FileSystem.FileSystem;
    const unchanged = { cursor, lines: [] as ReadonlyArray<string> };
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(transcriptPath, { flag: "r" });
        const info = yield* file.stat;
        if (info.type !== "File" || info.size <= cursor.offset) return unchanged;
        const available = info.size - cursor.offset;
        const budget = BigInt(TRANSCRIPT_READ_BYTES);
        const readSize = Number(available > budget ? budget : available);
        if (cursor.offset > 0n) yield* file.seek(cursor.offset, "start");
        const chunks: Uint8Array[] = [];
        let remaining = readSize;
        while (remaining > 0) {
          const next = yield* file.readAlloc(remaining);
          if (Option.isNone(next) || next.value.byteLength === 0) break;
          chunks.push(next.value);
          remaining -= next.value.byteLength;
        }
        const bytes = Buffer.concat(chunks);
        const lastNewline = bytes.lastIndexOf(NEWLINE);
        if (lastNewline === -1) {
          // No line ends in this read. A full read means the line is longer
          // than a read holds: step past it. A short one is a line still
          // being written: wait for the rest.
          return bytes.byteLength < TRANSCRIPT_READ_BYTES
            ? unchanged
            : {
                cursor: { offset: cursor.offset + BigInt(bytes.byteLength), skippingLine: true },
                lines: [],
              };
        }
        const lines = bytes.subarray(0, lastNewline).toString("utf8").split("\n");
        // The first piece is the tail of the over-long line being skipped.
        if (cursor.skippingLine) lines.shift();
        return {
          cursor: { offset: cursor.offset + BigInt(lastNewline + 1), skippingLine: false },
          lines,
        };
      }),
    ).pipe(Effect.orElseSucceed(() => unchanged));
  },
);

/**
 * The thoughts on the complete lines written since `cursor`, and where to
 * read from next. One bounded read per call; a missing or unreadable file
 * yields nothing and leaves the cursor where it was.
 */
export const readAntigravityTranscriptThoughts = Effect.fn("readAntigravityTranscriptThoughts")(
  function* (transcriptPath: string, cursor: AntigravityTranscriptCursor) {
    const read = yield* readAntigravityTranscriptLines(transcriptPath, cursor);
    const thoughts: AntigravityTranscriptThought[] = [];
    for (const line of read.lines) {
      const thought = parseAntigravityTranscriptThought(line);
      if (thought !== null) thoughts.push(thought);
    }
    return { cursor: read.cursor, thoughts };
  },
);
