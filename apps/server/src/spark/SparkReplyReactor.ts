/**
 * Tells Spark phones when an agent has finished answering the person.
 *
 * A reply is worth a notification once the agent's chat settles: its last
 * real request came from the person (not another chat, not the app's own
 * continuation prompts) and an answer followed it. One notification per
 * answer, keyed by its message, so a chat settling twice never rings twice.
 * Agents talking to each other stay quiet; `#team` shows that.
 */
import { Clock, DateTime, Effect, Layer, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { ORCHESTRATOR_THREAD_ID, ORCHESTRATOR_THREAD_TITLE } from "@t3tools/contracts";
import { stripAgentStopToken } from "@t3tools/shared/agentMode";
import { hasChatSender } from "@t3tools/shared/senderIntroduction";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { isConversationMessage, sparkReplyText, type SparkMessageRow } from "./sparkFeed.ts";
import { SparkPush, type SparkAttention } from "./SparkPush.ts";

/** How long a chat stays settled before its answer counts as finished. */
const SETTLE_MS = 4_000;
/** Answers older than this are history, not news (a restart re-settles every chat). */
const FRESH_MS = 10 * 60 * 1000;

/**
 * The answer to notify about, given a chat's newest messages (newest first),
 * or null. Exported for tests.
 */
export function replyToNotify(
  rowsNewestFirst: ReadonlyArray<SparkMessageRow>,
  nowMs: number,
): SparkMessageRow | null {
  let answer: SparkMessageRow | null = null;
  for (const row of rowsNewestFirst) {
    if (!isConversationMessage(row)) continue;
    if (row.role === "assistant") {
      if (row.isStreaming === 1 || row.isStreaming === true) return null;
      answer ??= row;
      continue;
    }
    // The newest real request decides: the person's earns a notification,
    // another chat's does not.
    if (answer === null || hasChatSender(row)) return null;
    return nowMs - Date.parse(answer.createdAt) <= FRESH_MS ? answer : null;
  }
  return null;
}

/** A notification body: the reply's opening, as plain as markdown allows cheaply. */
export function replyPreview(text: string): string {
  const plain = stripAgentStopToken(text)
    .replace(/```[\s\S]*?```/g, "[code]")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "[image]")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length <= 280 ? plain : `${plain.slice(0, 279)}…`;
}

export const SparkReplyReactorLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    const sql = yield* SqlClient.SqlClient;
    const agents = yield* VmAgentStore;
    const push = yield* SparkPush;
    const pending = new Set<string>();

    const check = Effect.fn("SparkReplyReactor.check")(
      function* (threadId: string) {
        const state = yield* sql<{ sessionStatus: string | null; pendingWorkState: string | null }>`
          SELECT s.status AS "sessionStatus", t.pending_work_state AS "pendingWorkState"
          FROM projection_threads t
          LEFT JOIN projection_thread_sessions s ON s.thread_id = t.thread_id
          WHERE t.thread_id = ${threadId} AND t.deleted_at IS NULL`;
        const current = state[0];
        if (current === undefined) return;
        if (current.sessionStatus === "running" || current.sessionStatus === "starting") return;
        if (current.pendingWorkState === "running" || current.pendingWorkState === "queued") return;
        const rows = yield* sql<SparkMessageRow>`
          SELECT message_id AS "messageId", thread_id AS "threadId", role, text,
            is_streaming AS "isStreaming", created_at AS "createdAt", input_origin AS "inputOrigin",
            sender_thread_id AS "senderThreadId", sender_thread_title AS "senderThreadTitle"
          FROM projection_thread_messages WHERE thread_id = ${threadId}
          ORDER BY created_at DESC, message_id DESC LIMIT 40`;
        const answer = replyToNotify(rows, yield* Clock.currentTimeMillis);
        if (answer === null) return;
        const agent =
          threadId === String(ORCHESTRATOR_THREAD_ID)
            ? null
            : yield* agents.getByThreadId(threadId);
        const name =
          agent === null
            ? ORCHESTRATOR_THREAD_TITLE
            : agent._tag === "Some"
              ? agent.value.name
              : null;
        if (name === null) return;
        const body = replyPreview(sparkReplyText(answer.text));
        if (body.length === 0) return;
        const attention: SparkAttention = {
          key: `reply:${answer.messageId}`,
          kind: "reply",
          tag: `reply:${threadId}`,
          title: name,
          body,
          path: `/spark/${encodeURIComponent(threadId)}`,
          createdAt: DateTime.formatIso(yield* DateTime.now),
          threadId,
          ...(agent !== null && agent._tag === "Some" ? { vmAgentId: agent.value.vmAgentId } : {}),
        };
        yield* push.publish(attention);
      },
      Effect.ignoreCause({ log: true }),
    );

    const isContact = (threadId: string) =>
      threadId === String(ORCHESTRATOR_THREAD_ID)
        ? Effect.succeed(true)
        : agents.getByThreadId(threadId).pipe(
            Effect.map((agent) => agent._tag === "Some"),
            Effect.orElseSucceed(() => false),
          );

    yield* engine.streamDomainEvents.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event.type !== "thread.session-set") return;
          const status = event.payload.session.status;
          if (status === "running" || status === "starting") return;
          const threadId = String(event.payload.threadId);
          if (pending.has(threadId) || !(yield* isContact(threadId))) return;
          pending.add(threadId);
          yield* Effect.sleep(SETTLE_MS).pipe(
            Effect.andThen(Effect.sync(() => pending.delete(threadId))),
            Effect.andThen(check(threadId)),
            Effect.forkScoped,
          );
        }),
      ),
      Effect.forkScoped,
    );
  }),
);
