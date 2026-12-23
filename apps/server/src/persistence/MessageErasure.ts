/**
 * Erasing one message from the database: reading back what it said, so the
 * provider transcripts can be scrubbed, and then blanking every stored copy.
 *
 * Event rows are kept and their text blanked, never deleted: other reads find
 * events by message id, and a replay then rebuilds an empty message that the
 * erase marker removes again.
 */
import {
  ACTION_APPROVAL_CHOICE,
  ACTION_APPROVAL_DENY_CHOICE,
  ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX,
} from "@t3tools/shared/actionApproval";
import {
  CREDENTIAL_DECLINE_CHOICE,
  CREDENTIAL_PASSKEYS_ON_ANSWER,
  CREDENTIAL_SAVED_ANSWER,
  CREDENTIAL_SIGNED_IN_CHOICE,
  CREDENTIAL_USED_ONCE_ANSWER,
  CREDENTIAL_USERNAME_ANSWER,
} from "@t3tools/shared/credentialRequest";
import { USER_INPUT_RESPONSE_ID_PREFIX } from "@t3tools/shared/userMessagePresentation";
import { USER_QUESTION_RESPONSE_MESSAGE_ID_PREFIX } from "@t3tools/shared/userQuestionPrompt";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ownerDecisionNoteId } from "./ownerDecisionNote.ts";
import { findTranscriptMatches, transcriptNeedles } from "../provider/transcriptScrub.ts";

export interface MessageErasureTarget {
  readonly threadId: string;
  readonly messageId: string;
}

export interface ErasedMessageContent {
  /** The message's text as stored, in full: what the transcripts may hold. */
  readonly texts: ReadonlyArray<string>;
  /** Answers the person typed to the request this message carried back, if it is one. */
  readonly answers: ReadonlyArray<string>;
  /** The request whose answer this message carried, for answer messages. */
  readonly requestId: string | null;
  /** When the message was written; nothing older than this can hold it. */
  readonly createdAt: string | null;
  /** The first event that carried the message or its answer: later copies come after it. */
  readonly fromSequence: number | null;
  /** The answer's own event, which its "answered" activity closely follows. */
  readonly answerSequence: number | null;
}

/**
 * How many events past the answer its "answered" activity may land: the
 * server appends it in direct reply, and this keeps that search off the
 * thread's whole history.
 */
const ANSWERED_ACTIVITY_SEQUENCE_WINDOW = 20_000;

/** Answer values shorter than this are choices ("Approve"), not something typed. */
const TYPED_ANSWER_MIN_CHARS = 6;
/**
 * The cards' own fixed answers. Ordinary words like "Not now" appear all over
 * other transcripts, which must never be masked for them.
 */
const FIXED_ANSWERS = new Set<string>([
  ACTION_APPROVAL_CHOICE,
  ACTION_APPROVAL_DENY_CHOICE,
  CREDENTIAL_DECLINE_CHOICE,
  CREDENTIAL_PASSKEYS_ON_ANSWER,
  CREDENTIAL_SAVED_ANSWER,
  CREDENTIAL_SIGNED_IN_CHOICE,
  CREDENTIAL_USED_ONCE_ANSWER,
  CREDENTIAL_USERNAME_ANSWER,
]);

export const readErasedMessageContent = Effect.fn("MessageErasure.read")(function* (
  target: MessageErasureTarget,
) {
  const sql = yield* SqlClient.SqlClient;
  // Seeks idx_orch_events_stream_type_sequence: this thread's messages only.
  const rows = yield* sql<{
    readonly sequence: number;
    readonly text: string | null;
    readonly streaming: number | null;
    readonly textMode: string | null;
    readonly createdAt: string | null;
  }>`
    SELECT
      sequence AS "sequence",
      json_extract(payload_json, '$.text') AS "text",
      json_extract(payload_json, '$.streaming') AS "streaming",
      json_extract(payload_json, '$.textMode') AS "textMode",
      json_extract(payload_json, '$.createdAt') AS "createdAt"
    FROM orchestration_events
    WHERE aggregate_kind = 'thread'
      AND stream_id = ${target.threadId}
      AND event_type = 'thread.message-sent'
      AND json_extract(payload_json, '$.messageId') = ${target.messageId}
    ORDER BY sequence
  `;
  // Streamed text arrives in pieces; the transcripts hold it whole.
  let whole = "";
  const texts = new Set<string>();
  for (const row of rows) {
    const text = row.text ?? "";
    if (text.length === 0) continue;
    if (row.streaming === 1 && row.textMode !== "replace") {
      whole += text;
    } else {
      whole = text;
      texts.add(text);
    }
  }
  if (whole.length > 0) texts.add(whole);

  const requestId = target.messageId.startsWith(ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX)
    ? target.messageId.slice(ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX.length)
    : null;
  const answers = new Set<string>();
  let answerSequence: number | null = null;
  if (requestId !== null) {
    const answerRows = yield* sql<{ readonly sequence: number; readonly answers: string | null }>`
      SELECT sequence AS "sequence", json_extract(payload_json, '$.answers') AS "answers"
      FROM orchestration_events
      WHERE aggregate_kind = 'thread'
        AND stream_id = ${target.threadId}
        AND event_type = 'thread.user-input-response-requested'
        AND json_extract(payload_json, '$.requestId') = ${requestId}
      ORDER BY sequence
    `;
    for (const row of answerRows) {
      answerSequence ??= row.sequence;
      for (const value of typedAnswerValues(row.answers)) answers.add(value);
    }
  }
  const sequences = [rows[0]?.sequence, answerSequence].filter(
    (value): value is number => typeof value === "number",
  );
  return {
    texts: [...texts],
    answers: [...answers],
    requestId,
    createdAt: rows.find((row) => row.createdAt !== null)?.createdAt ?? null,
    fromSequence: sequences.length > 0 ? Math.min(...sequences) : null,
    answerSequence,
  } satisfies ErasedMessageContent;
});

/** What the person typed in an answer: string values long enough not to be a choice. */
export function typedAnswerValues(answersJson: string | null): ReadonlyArray<string> {
  if (answersJson === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(answersJson);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  return Object.entries(parsed as Record<string, unknown>).flatMap(([key, value]) =>
    // Ids (a vault entry's) are opaque references, not what was typed.
    typeof value === "string" &&
    !key.endsWith("_id") &&
    !FIXED_ANSWERS.has(value.trim()) &&
    value.trim().length >= TYPED_ANSWER_MIN_CHARS
      ? [value]
      : [],
  );
}

/** Masks every match of the needles; null when nothing matched or the result is not valid JSON. */
const maskedJson = (json: string, needles: ReadonlyArray<Buffer>): string | null => {
  const buffer = Buffer.from(json, "utf8");
  const matches = findTranscriptMatches(buffer, needles);
  if (matches.length === 0) return null;
  for (const match of matches) buffer.fill(0x2a, match.offset, match.offset + match.length);
  const masked = buffer.toString("utf8");
  try {
    JSON.parse(masked);
  } catch {
    return null;
  }
  return masked;
};

const maskText = (text: string, secrets: ReadonlyArray<string>): string =>
  secrets.reduce((current, secret) => current.split(secret).join("*".repeat(secret.length)), text);

/** The texts to look for: each as stored and trimmed, long enough to be told apart. */
const secretTexts = (content: ErasedMessageContent): ReadonlyArray<string> =>
  [...new Set([...content.texts, ...content.answers].flatMap((text) => [text, text.trim()]))]
    .filter((text) => text.trim().length >= 4)
    .toSorted((left, right) => right.length - left.length);

/** The card whose answer a message carries back to the chat that asked, if it is one. */
const answeredRequestId = (messageId: string) => {
  const prefix = [USER_QUESTION_RESPONSE_MESSAGE_ID_PREFIX, USER_INPUT_RESPONSE_ID_PREFIX].find(
    (entry) => messageId.startsWith(entry),
  );
  return prefix === undefined ? null : messageId.slice(prefix.length);
};

/** Removes the Vibe owner decision a message carried, with its activity note. */
const eraseOwnerDecisions = Effect.fn("MessageErasure.eraseOwnerDecisions")(function* (
  target: MessageErasureTarget,
) {
  const sql = yield* SqlClient.SqlClient;
  const erased = yield* sql<{ readonly id: string }>`
    DELETE FROM vibe_item_decisions
    WHERE thread_id = ${target.threadId}
      AND (message_id = ${target.messageId} OR request_id = ${answeredRequestId(target.messageId)})
    RETURNING decision_id AS "id"
  `;
  for (const { id } of erased)
    yield* sql`DELETE FROM vibe_item_notes WHERE note_id = ${ownerDecisionNoteId(id)}`;
});

/**
 * Blanks every database copy of the message and of any answer it carried, and
 * masks the same text where later rows of the thread repeat it (an agent's
 * tool call that typed it, an echo, a reply's quote). Freed pages are zeroed
 * (secure_delete) and the write-ahead log is checkpointed, so the text does
 * not linger in the files. Marks the erasure finished.
 */
export const blankErasedMessage = Effect.fn("MessageErasure.blank")(function* (
  target: MessageErasureTarget,
  content: ErasedMessageContent,
) {
  const sql = yield* SqlClient.SqlClient;
  const completedAt = DateTime.formatIso(yield* DateTime.now);
  const secrets = secretTexts(content);
  const needles = transcriptNeedles(secrets);
  const { requestId } = content;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      // Per connection, so set on the one this transaction holds, and put back.
      const previous = yield* sql<{ readonly secure_delete: number }>`PRAGMA secure_delete`;
      yield* sql`PRAGMA secure_delete = ON`;
      yield* Effect.gen(function* () {
        yield* sql`
          UPDATE orchestration_events
          SET payload_json = json_set(payload_json, '$.text', '')
          WHERE aggregate_kind = 'thread'
            AND stream_id = ${target.threadId}
            AND event_type = 'thread.message-sent'
            AND json_extract(payload_json, '$.messageId') = ${target.messageId}
        `;
        if (requestId !== null) {
          yield* sql`
            UPDATE orchestration_events
            SET payload_json = json_set(payload_json, '$.answers', json('{}'))
            WHERE aggregate_kind = 'thread'
              AND stream_id = ${target.threadId}
              AND event_type = 'thread.user-input-response-requested'
              AND json_extract(payload_json, '$.requestId') = ${requestId}
          `;
          if (content.answerSequence !== null) {
            yield* sql`
              UPDATE orchestration_events
              SET payload_json = json_set(payload_json, '$.activity.payload.answers', json('{}'))
              WHERE aggregate_kind = 'thread'
                AND stream_id = ${target.threadId}
                AND event_type = 'thread.activity-appended'
                AND sequence BETWEEN ${content.answerSequence}
                  AND ${content.answerSequence + ANSWERED_ACTIVITY_SEQUENCE_WINDOW}
                AND json_extract(payload_json, '$.activity.kind') = 'user-input.resolved'
                AND json_extract(payload_json, '$.activity.payload.requestId') = ${requestId}
            `;
          }
          yield* sql`
            UPDATE projection_thread_activities
            SET payload_json = json_set(payload_json, '$.answers', json('{}'))
            WHERE thread_id = ${target.threadId}
              AND kind = 'user-input.resolved'
              AND json_extract(payload_json, '$.requestId') = ${requestId}
          `;
        }
        if (needles.length > 0 && content.fromSequence !== null) {
          // Later rows that repeat the text, found by a substring test over
          // this thread from the message on, then masked row by row.
          for (const needle of needles) {
            const body = needle.toString("utf8");
            const events = yield* sql<{ readonly sequence: number; readonly payload: string }>`
              SELECT sequence AS "sequence", payload_json AS "payload"
              FROM orchestration_events
              WHERE aggregate_kind = 'thread'
                AND stream_id = ${target.threadId}
                AND sequence >= ${content.fromSequence}
                AND instr(payload_json, ${body}) > 0
            `;
            for (const event of events) {
              const masked = maskedJson(event.payload, needles);
              if (masked === null) continue;
              yield* sql`
                UPDATE orchestration_events SET payload_json = ${masked}
                WHERE sequence = ${event.sequence}
              `;
            }
          }
        }
        if (needles.length > 0 && content.createdAt !== null) {
          for (const needle of needles) {
            const body = needle.toString("utf8");
            const activities = yield* sql<{ readonly id: string; readonly payload: string }>`
              SELECT activity_id AS "id", payload_json AS "payload"
              FROM projection_thread_activities
              WHERE thread_id = ${target.threadId}
                AND created_at >= ${content.createdAt}
                AND instr(payload_json, ${body}) > 0
            `;
            for (const activity of activities) {
              const masked = maskedJson(activity.payload, needles);
              if (masked === null) continue;
              yield* sql`
                UPDATE projection_thread_activities SET payload_json = ${masked}
                WHERE activity_id = ${activity.id}
              `;
            }
          }
          for (const secret of secrets) {
            const messages = yield* sql<{
              readonly id: string;
              readonly text: string;
              readonly excerpt: string | null;
            }>`
              SELECT message_id AS "id", text AS "text", reply_to_excerpt AS "excerpt"
              FROM projection_thread_messages
              WHERE thread_id = ${target.threadId}
                AND created_at >= ${content.createdAt}
                AND (instr(text, ${secret}) > 0 OR instr(COALESCE(reply_to_excerpt, ''), ${secret}) > 0)
            `;
            for (const message of messages) {
              yield* sql`
                UPDATE projection_thread_messages
                SET text = ${maskText(message.text, secrets)},
                    reply_to_excerpt = ${message.excerpt === null ? null : maskText(message.excerpt, secrets)}
                WHERE message_id = ${message.id}
              `;
            }
          }
        }
        yield* sql`
          DELETE FROM projection_thread_messages
          WHERE thread_id = ${target.threadId} AND message_id = ${target.messageId}
        `;
        yield* eraseOwnerDecisions(target);
        // Nothing writes this table since the Spark phone app was retired, but its
        // old rows still hold rewritten message text, so erasing must reach them.
        yield* sql`DELETE FROM spark_message_summaries WHERE message_id = ${target.messageId}`;
        // Upserted: the scrub may finish before the projection recorded it.
        yield* sql`
          INSERT INTO message_erasures (message_id, thread_id, requested_at, completed_at)
          VALUES (${target.messageId}, ${target.threadId}, ${completedAt}, ${completedAt})
          ON CONFLICT (message_id) DO UPDATE SET completed_at = excluded.completed_at
        `;
      }).pipe(
        Effect.ensuring(
          (previous[0]?.secure_delete === 1
            ? sql`PRAGMA secure_delete = ON`
            : sql`PRAGMA secure_delete = OFF`
          ).pipe(Effect.ignore),
        ),
      );
    }),
  );
  yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`.pipe(Effect.ignore);
});

/** Erasures a restart cut short, oldest first. */
export const listUnfinishedMessageErasures = Effect.fn("MessageErasure.listUnfinished")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<MessageErasureTarget>`
      SELECT thread_id AS "threadId", message_id AS "messageId"
      FROM message_erasures
      WHERE completed_at IS NULL
      ORDER BY requested_at
    `;
  },
);
