/**
 * Short, text-message versions of long agent updates for Spark.
 *
 * Spark reads like texting, and a page of Markdown from an Agent-mode loop or
 * a chat working for another chat does not. When an agent finishes a long
 * message that was not a reply to the person, a fast model rewrites it as the
 * text the agent would send; Spark shows that, with the full message a tap
 * away. Replies to the person stay exactly as written.
 *
 * Each message is summarized at most once (an empty row records "tried"), only
 * while a Spark phone is paired and the setting is on, one at a time.
 */
import { defaultInstanceIdForDriver } from "@t3tools/shared/providerDriver";
import {
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  ORCHESTRATOR_THREAD_ID,
  ORCHESTRATOR_THREAD_TITLE,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
} from "@t3tools/contracts";
import { hasChatSender } from "@t3tools/shared/senderIntroduction";
import { Clock, Context, DateTime, Effect, Layer, PubSub, Schema, Semaphore, Stream } from "effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { SqlClient } from "effect/unstable/sql";

import { ServerConfig } from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { ProviderInstanceRegistry } from "../provider/Services/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import { isConversationMessage, sparkReplyText, type SparkMessageRow } from "./sparkFeed.ts";

/** Updates shorter than this already read like a text. */
export const SUMMARY_MIN_CHARS = 320;
/** Older updates are history: a restart must not summarize a backlog. */
const FRESH_MS = 30 * 60 * 1000;
/** Lets a burst of finished messages in one chat become one look. */
const CHECK_DELAY_MS = 1_500;
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");
const ANTIGRAVITY = ProviderDriverKind.make("antigravity");

const isAutomaticSummaryDriver = (
  driver: ProviderDriverKind | null,
): driver is ProviderDriverKind => driver === CLAUDE || driver === CODEX || driver === ANTIGRAVITY;

/**
 * The agent messages to summarize among a chat's newest rows (newest first):
 * finished, long, recent, and answering something other than the person (the
 * app's continue prompts, a scheduled task, another chat). A message whose
 * request is out of view is left alone.
 */
export function messagesToSummarize(
  rowsNewestFirst: ReadonlyArray<SparkMessageRow>,
  nowMs: number,
): ReadonlyArray<SparkMessageRow> {
  const chosen: SparkMessageRow[] = [];
  let answers: SparkMessageRow[] = [];
  for (const row of rowsNewestFirst) {
    if (row.role === "assistant") {
      const finished = !(row.isStreaming === 1 || row.isStreaming === true);
      if (
        finished &&
        sparkReplyText(row.text).trim().length >= SUMMARY_MIN_CHARS &&
        nowMs - Date.parse(row.createdAt) <= FRESH_MS
      ) {
        answers.push(row);
      }
      continue;
    }
    if (row.role !== "user") continue;
    const fromPerson = isConversationMessage(row) && !hasChatSender(row);
    if (!fromPerson) chosen.push(...answers);
    answers = [];
  }
  return chosen;
}

/**
 * The fast model for a chat when the person left the choice to Spark: the
 * agent's own provider when it is Claude, OpenAI, or Antigravity (the Utility
 * AI model when that is the same provider, since the person already picked it
 * as their fast model), else the Utility AI model when that is Claude, OpenAI,
 * or Antigravity, else Claude.
 */
export function automaticSummaryModel(input: {
  readonly chatInstanceId: ProviderInstanceId | null;
  readonly chatDriver: ProviderDriverKind | null;
  readonly utility: ModelSelection;
  readonly utilityDriver: ProviderDriverKind | null;
}): ModelSelection {
  const fast = (instanceId: ProviderInstanceId, driver: ProviderDriverKind): ModelSelection => ({
    instanceId,
    model: DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[driver] ?? "",
  });
  if (input.chatInstanceId !== null && isAutomaticSummaryDriver(input.chatDriver)) {
    return input.utilityDriver === input.chatDriver
      ? input.utility
      : fast(input.chatInstanceId, input.chatDriver);
  }
  if (isAutomaticSummaryDriver(input.utilityDriver)) return input.utility;
  return fast(defaultInstanceIdForDriver(CLAUDE), CLAUDE);
}

/** A summarized message, for live Spark feeds. */
export interface SparkSummaryChange {
  readonly row: SparkMessageRow;
}

export class SparkSummaries extends Context.Service<
  SparkSummaries,
  {
    readonly changes: PubSub.PubSub<SparkSummaryChange>;
  }
>()("t3/spark/SparkSummaries") {}

const ChatModel = Schema.Struct({ instanceId: Schema.String });
const decodeChatModel = Schema.decodeUnknownOption(Schema.fromJsonString(ChatModel));

export const makeSparkSummaries = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* OrchestrationEngineService;
  const settingsService = yield* ServerSettingsService;
  const textGeneration = yield* TextGeneration;
  const registry = yield* ProviderInstanceRegistry;
  const agents = yield* VmAgentStore;
  const config = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const changes = yield* PubSub.unbounded<SparkSummaryChange>();
  const oneAtATime = yield* Semaphore.make(1);
  const scheduled = new Set<string>();
  const inFlight = new Set<string>();
  const cwd = path.join(config.baseDir, "maintenance", "spark-summaries");

  const driverOf = (instanceId: ProviderInstanceId) =>
    registry.getInstance(instanceId).pipe(Effect.map((instance) => instance?.driverKind ?? null));

  const phonePaired = Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* sql<{ readonly one: number }>`
      SELECT 1 AS one FROM auth_sessions
      WHERE client_label = 'Spark' AND revoked_at IS NULL AND expires_at > ${now}
      LIMIT 1`;
    return rows.length > 0;
  });

  const modelFor = Effect.fn("SparkSummaries.modelFor")(function* (threadId: string) {
    const settings = yield* settingsService.getSettings;
    if (settings.sparkSummaryModelSelection !== null) return settings.sparkSummaryModelSelection;
    const thread = yield* sql<{ readonly model: string | null }>`
      SELECT model_selection_json AS model FROM projection_threads WHERE thread_id = ${threadId}`;
    const chatModel = decodeChatModel(thread[0]?.model ?? "");
    const chatInstanceId =
      chatModel._tag === "Some" ? ProviderInstanceId.make(chatModel.value.instanceId) : null;
    return automaticSummaryModel({
      chatInstanceId,
      chatDriver: chatInstanceId === null ? null : yield* driverOf(chatInstanceId),
      utility: settings.textGenerationModelSelection,
      utilityDriver: yield* driverOf(settings.textGenerationModelSelection.instanceId),
    });
  });

  const agentNameOf = Effect.fn("SparkSummaries.agentNameOf")(function* (threadId: string) {
    if (threadId === String(ORCHESTRATOR_THREAD_ID)) return ORCHESTRATOR_THREAD_TITLE;
    const agent = yield* agents.getByThreadId(threadId);
    return agent._tag === "Some" ? agent.value.name : null;
  });

  const summarize = Effect.fn("SparkSummaries.summarize")(function* (
    row: SparkMessageRow,
    agentName: string,
  ) {
    const modelSelection = yield* modelFor(row.threadId);
    const { sparkSummaryMaxChars } = yield* settingsService.getSettings;
    yield* fs.makeDirectory(cwd, { recursive: true });
    const summary = yield* textGeneration
      .generateMessageSummary({
        cwd,
        agentName,
        message: sparkReplyText(row.text),
        maxChars: sparkSummaryMaxChars,
        modelSelection,
      })
      .pipe(
        Effect.map((result) => result.summary),
        Effect.catchCause((cause) =>
          Effect.logWarning("Spark summary failed", { messageId: row.messageId, cause }).pipe(
            Effect.as(""),
          ),
        ),
      );
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT OR IGNORE INTO spark_message_summaries (message_id, thread_id, summary, created_at)
      VALUES (${row.messageId}, ${row.threadId}, ${summary}, ${createdAt})`;
    if (summary.length > 0) yield* PubSub.publish(changes, { row: { ...row, summary } });
  });

  const check = Effect.fn("SparkSummaries.check")(
    function* (threadId: string) {
      const settings = yield* settingsService.getSettings;
      if (!settings.sparkSummariesEnabled) return;
      const agentName = yield* agentNameOf(threadId);
      if (agentName === null || !(yield* phonePaired)) return;
      const rows = yield* sql<SparkMessageRow & { readonly summarized: number }>`
        SELECT m.message_id AS "messageId", m.thread_id AS "threadId", m.role, m.text,
          m.is_streaming AS "isStreaming", m.created_at AS "createdAt",
          m.input_origin AS "inputOrigin", m.sender_thread_id AS "senderThreadId",
          m.sender_thread_title AS "senderThreadTitle",
          EXISTS (SELECT 1 FROM spark_message_summaries s WHERE s.message_id = m.message_id)
            AS summarized
        FROM projection_thread_messages m WHERE m.thread_id = ${threadId}
        ORDER BY m.created_at DESC, m.message_id DESC LIMIT 40`;
      const due = messagesToSummarize(rows, yield* Clock.currentTimeMillis).filter(
        (row) => !(rows.find((r) => r.messageId === row.messageId)?.summarized ?? 0),
      );
      for (const row of due.toReversed()) {
        if (inFlight.has(row.messageId)) continue;
        inFlight.add(row.messageId);
        yield* oneAtATime
          .withPermits(1)(summarize(row, agentName))
          .pipe(Effect.ensuring(Effect.sync(() => inFlight.delete(row.messageId))));
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  yield* engine.streamDomainEvents.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        if (event.type !== "thread.message-sent") return;
        if (event.payload.role !== "assistant" || event.payload.streaming) return;
        const threadId = String(event.payload.threadId);
        if (scheduled.has(threadId)) return;
        scheduled.add(threadId);
        yield* Effect.sleep(CHECK_DELAY_MS).pipe(
          Effect.andThen(Effect.sync(() => scheduled.delete(threadId))),
          Effect.andThen(check(threadId)),
          Effect.forkScoped,
        );
      }),
    ),
    Effect.forkScoped,
  );

  return SparkSummaries.of({ changes });
});

export const SparkSummariesLive = Layer.effect(SparkSummaries, makeSparkSummaries);
