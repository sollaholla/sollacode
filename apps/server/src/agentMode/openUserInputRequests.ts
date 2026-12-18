/**
 * Every question still waiting on the person across the host, read from the
 * projection. Agent mode uses it at startup to restart countdowns; Spark's
 * "Waiting on you" lists it. Bounded: only chats the projection flags as
 * waiting are scanned, and only their newest question activity.
 */
import { isActionApprovalRequestId } from "@t3tools/shared/actionApproval";
import { isContactChangeRequestId } from "@t3tools/shared/contactChangeRequest";
import { isCredentialRequestId } from "@t3tools/shared/credentialRequest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { openUserInputActivityIds } from "../persistence/OpenUserInputActivities.ts";

/** Question rows read per waiting chat; older questions are long settled. */
const ROWS_PER_THREAD = 40;

export interface OpenUserInputRequest {
  readonly threadId: string;
  readonly requestId: string;
  readonly createdAt: string;
  /** The `user-input.requested` payload as stored. */
  readonly payload: Record<string, unknown>;
}

const parse = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};

/**
 * The open questions in one chat, oldest first. Bounded to the newest
 * {@link ROWS_PER_THREAD} question rows, read through the user-input index.
 */
export const loadOpenUserInputRequestsForThread = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Share the exact same open-request predicate as ProjectionPipeline so Spark,
    // Agent mode, Vibe, and the chat UI never disagree on superseded pre-restart prompts.
    const rows = yield* sql<{ payload: string; createdAt: string }>`
      SELECT payload_json AS payload, created_at AS "createdAt"
      FROM projection_thread_activities
      WHERE activity_id IN (${openUserInputActivityIds(sql, threadId)})
      ORDER BY created_at DESC, activity_id DESC LIMIT ${ROWS_PER_THREAD}`;
    const seen = new Set<string>();
    const open: Array<OpenUserInputRequest> = [];
    for (const row of rows) {
      const payload = parse(row.payload);
      if (typeof payload !== "object" || payload === null) continue;
      const requestId = (payload as { requestId?: unknown }).requestId;
      if (typeof requestId !== "string" || seen.has(requestId)) continue;
      seen.add(requestId);
      open.push({
        threadId,
        requestId,
        createdAt: row.createdAt,
        payload: payload as Record<string, unknown>,
      });
    }
    return open.toReversed();
  });

/** Open questions, oldest first, from chats that are not deleted. */
export const loadOpenUserInputRequests = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* sql<{ threadId: string }>`
    SELECT thread_id AS "threadId" FROM projection_threads
    WHERE pending_user_input_count > 0 AND deleted_at IS NULL`;
  const open: Array<OpenUserInputRequest> = [];
  for (const { threadId } of threads) {
    open.push(...(yield* loadOpenUserInputRequestsForThread(threadId)));
  }
  return open.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
});

/**
 * The question text a request asks, one question per line, or null when the
 * payload carries none (a sign-in request, say). Untrusted agent text: the
 * caller bounds and redacts it where it is shown.
 */
export function userInputRequestText(payload: Record<string, unknown>): string | null {
  const { questions } = payload;
  if (!Array.isArray(questions)) return null;
  const lines = questions.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const { question, header } = entry as Record<string, unknown>;
    const text = typeof question === "string" && question.trim() ? question : header;
    return typeof text === "string" && text.trim() ? [text.trim().replace(/\s+/gu, " ")] : [];
  });
  return lines.length > 0 ? lines.join("\n") : null;
}

/**
 * Whether a `user-input.requested` card represents an ordinary question that a
 * direct human chat reply or inline Vibe steer supersedes (as opposed to an
 * external action approval, credential sign-in prompt, or contact change).
 */
export function isChatReplySupersedeableUserInputRequestId(requestId: string): boolean {
  return (
    !isActionApprovalRequestId(requestId) &&
    !isCredentialRequestId(requestId) &&
    !isContactChangeRequestId(requestId)
  );
}
