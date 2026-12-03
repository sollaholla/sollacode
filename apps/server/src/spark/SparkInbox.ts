/**
 * Spark's "Waiting on you": every question, provider approval and action
 * approval card open anywhere on the host, from agents' chats and ordinary
 * chats alike, with Agent mode's countdown where one runs. Answers go through
 * the same `respond` as a chat's own cards, so nothing here decides anything.
 */
import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql";
import {
  ORCHESTRATOR_THREAD_ID,
  ORCHESTRATOR_THREAD_TITLE,
  SparkError,
  ThreadId,
  type AgentModeAutoAnswer,
  type AgentModeAutoAnswersSnapshot,
  type SparkAutoAnswer,
  type SparkHoldInput,
  type SparkInbox as SparkInboxPayload,
  type SparkInboxItem,
  type SparkPending,
  type SparkThreadPage,
} from "@t3tools/contracts";
import { ACTION_APPROVAL_QUESTION_ID } from "@t3tools/shared/actionApproval";
import {
  contactChangeDisplayFields,
  parseContactChangeRequest,
} from "@t3tools/shared/contactChangeRequest";
import { parseCredentialRequest } from "@t3tools/shared/credentialRequest";
import {
  parseResponseApprovalPrompt,
  RESPONSE_APPROVAL_QUESTION_ID,
} from "@t3tools/shared/responseApprovalPrompt";
import * as DateTime from "effect/DateTime";

import { AgentModeAutoAnswers } from "../agentMode/AgentModeAnswerReactor.ts";
import { loadOpenUserInputRequests } from "../agentMode/openUserInputRequests.ts";
import { SparkService } from "./SparkService.ts";

/** Approvals listed at most; a host with more has bigger problems than a phone list. */
const MAX_APPROVALS = 200;

const safeJson = (json: string | null): unknown => {
  if (json === null) return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};

/** A countdown as Spark carries it. */
export const sparkAutoAnswer = (entry: AgentModeAutoAnswer | null): SparkAutoAnswer | null =>
  entry === null
    ? null
    : { remainingMs: entry.remainingMs, held: entry.held, answerAt: entry.answerAt };

export function sparkContactChangeOf(payload: unknown) {
  const parsed = parseContactChangeRequest(payload);
  if (parsed === null) return null;
  return {
    action: parsed.action,
    displayName: parsed.displayName,
    reason: parsed.reason,
    fields: contactChangeDisplayFields(parsed).map((field) => ({
      key: field.key,
      label: field.label,
      value: field.value,
      ...(field.previousValue !== undefined ? { previousValue: field.previousValue } : {}),
      sensitive: field.sensitive,
    })),
  };
}

/** A stored `user-input.requested` payload as a Spark question card. */
export function sparkQuestionPending(
  requestId: string,
  createdAt: string,
  payload: Record<string, unknown>,
  autoAnswer: SparkAutoAnswer | null,
): Extract<SparkPending, { kind: "question" }> | null {
  const questions = payload.questions;
  if (!Array.isArray(questions)) return null;
  const contactChange = sparkContactChangeOf(payload);
  return {
    kind: "question",
    requestId,
    createdAt,
    autoAnswer,
    ...(contactChange !== null ? { contactChange } : {}),
    questions: (questions as ReadonlyArray<Record<string, unknown>>).map((question) => ({
      id: String(question.id ?? ""),
      header: String(question.header ?? ""),
      question: String(question.question ?? ""),
      multiSelect: question.multiSelect === true,
      options: Array.isArray(question.options)
        ? (question.options as ReadonlyArray<Record<string, unknown>>).map((option) => ({
            label: String(option.label ?? ""),
            description: String(option.description ?? ""),
          }))
        : [],
    })),
  };
}

/** A chat page's question cards with the countdowns running on them. */
export function withAutoAnswers(
  page: SparkThreadPage,
  snapshot: AgentModeAutoAnswersSnapshot | null,
): SparkThreadPage {
  if (snapshot === null || snapshot.entries.length === 0) return page;
  return {
    ...page,
    pending: page.pending.map((pending) => {
      if (pending.kind !== "question") return pending;
      const entry = snapshot.entries.find((candidate) => candidate.requestId === pending.requestId);
      return entry === undefined ? pending : { ...pending, autoAnswer: sparkAutoAnswer(entry) };
    }),
  };
}

export class SparkInbox extends Context.Service<
  SparkInbox,
  {
    /** Everything waiting on the person, oldest first. */
    readonly inbox: Effect.Effect<SparkInboxPayload, SparkError>;
    /** The countdowns now, or null on a host without Agent mode answers. */
    readonly autoAnswers: Effect.Effect<AgentModeAutoAnswersSnapshot | null>;
    /** Holds or releases a question's countdown while the person touches its card. */
    readonly hold: (threadId: string, input: SparkHoldInput) => Effect.Effect<void>;
  }
>()("t3/spark/SparkInbox") {}

export const makeSparkInbox = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const spark = yield* SparkService;
  const countdowns = yield* Effect.serviceOption(AgentModeAutoAnswers);

  const autoAnswers = Option.match(countdowns, {
    onNone: () => Effect.succeed(null),
    onSome: (service) => service.snapshot,
  });

  const inbox = Effect.gen(function* () {
    const snapshot = yield* autoAnswers;
    const countdownFor = (requestId: string) =>
      snapshot?.entries.find((entry) => entry.requestId === requestId) ?? null;

    const pending: Array<{
      readonly threadId: string;
      readonly kind: SparkInboxItem["kind"];
      readonly pending: SparkPending;
    }> = [];
    const open = yield* loadOpenUserInputRequests.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    for (const request of open) {
      // Only the person can sign in, and only where Solla's browser is.
      if (parseCredentialRequest(request.payload) !== null) continue;
      const card = sparkQuestionPending(
        request.requestId,
        request.createdAt,
        request.payload,
        sparkAutoAnswer(countdownFor(request.requestId)),
      );
      if (card === null || card.questions.length === 0) continue;
      const isContactChange = card.contactChange != null;
      const isActionApproval =
        parseResponseApprovalPrompt(request.payload) !== null ||
        card.questions.some(
          (question) =>
            question.id === ACTION_APPROVAL_QUESTION_ID ||
            question.id === RESPONSE_APPROVAL_QUESTION_ID,
        );
      pending.push({
        threadId: request.threadId,
        kind: isContactChange ? "contactChange" : isActionApproval ? "actionApproval" : "question",
        pending: card,
      });
    }

    const approvals = yield* sql<{
      threadId: string;
      requestId: string;
      createdAt: string;
      summary: string | null;
      payload: string | null;
    }>`
      SELECT p.thread_id AS "threadId", p.request_id AS "requestId", p.created_at AS "createdAt",
        (SELECT a.summary FROM projection_thread_activities a
          WHERE a.thread_id = p.thread_id AND a.kind = 'approval.requested'
            AND json_extract(a.payload_json, '$.requestId') = p.request_id LIMIT 1) AS summary,
        (SELECT a.payload_json FROM projection_thread_activities a
          WHERE a.thread_id = p.thread_id AND a.kind = 'approval.requested'
            AND json_extract(a.payload_json, '$.requestId') = p.request_id LIMIT 1) AS payload
      FROM projection_pending_approvals p
      JOIN projection_threads t ON t.thread_id = p.thread_id
      WHERE p.status = 'pending' AND t.deleted_at IS NULL
      ORDER BY p.created_at LIMIT ${MAX_APPROVALS}`;
    for (const row of approvals) {
      const payload = safeJson(row.payload) as { detail?: unknown } | null;
      pending.push({
        threadId: row.threadId,
        kind: "approval",
        pending: {
          kind: "approval",
          requestId: row.requestId,
          createdAt: row.createdAt,
          summary: row.summary ?? "Approval needed",
          detail: typeof payload?.detail === "string" ? payload.detail.slice(0, 4_000) : null,
        },
      });
    }

    const threadIds = [...new Set(pending.map((item) => item.threadId))];
    const chats =
      threadIds.length === 0
        ? []
        : yield* sql<{ threadId: string; title: string; projectTitle: string | null }>`
            SELECT t.thread_id AS "threadId", t.title, p.title AS "projectTitle"
            FROM projection_threads t
            LEFT JOIN projection_projects p ON p.project_id = t.project_id
            WHERE t.thread_id IN ${sql.in(threadIds)}`;
    const chatById = new Map(chats.map((chat) => [chat.threadId, chat]));
    const agents = yield* spark.lookup.pipe(
      Effect.orElseSucceed(() => ({ agents: [], byThreadId: () => undefined })),
    );

    const items: Array<SparkInboxItem> = pending.map((item) => {
      const chat = chatById.get(item.threadId);
      const owner = agents.byThreadId(item.threadId);
      const agent =
        item.threadId === String(ORCHESTRATOR_THREAD_ID)
          ? { vmAgentId: null, name: ORCHESTRATOR_THREAD_TITLE, avatarColor: null }
          : owner === undefined
            ? null
            : {
                vmAgentId: owner.vmAgentId,
                name: owner.name,
                avatarColor: owner.avatarColor ?? null,
              };
      return {
        threadId: ThreadId.make(item.threadId),
        kind: item.kind,
        chatTitle: chat?.title ?? "Chat",
        projectTitle: chat?.projectTitle ?? null,
        agent,
        pending: item.pending,
      };
    });
    items.sort((a, b) => a.pending.createdAt.localeCompare(b.pending.createdAt));
    return { items, serverTime: DateTime.formatIso(yield* DateTime.now) };
  }).pipe(
    Effect.tapCause((cause) => Effect.logWarning("spark inbox failed", { cause })),
    Effect.mapError(
      () => new SparkError({ message: "Spark couldn't load what's waiting. Try again." }),
    ),
  );

  const hold = (threadId: string, input: SparkHoldInput) =>
    Option.match(countdowns, {
      onNone: () => Effect.void,
      onSome: (service) =>
        service.hold({
          threadId: ThreadId.make(threadId),
          requestId: input.requestId,
          holderId: `spark:${input.holderId}`,
          held: input.held,
        }),
    });

  return SparkInbox.of({ inbox, autoAnswers, hold });
});

export const SparkInboxLive = Layer.effect(SparkInbox, makeSparkInbox);
