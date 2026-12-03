/**
 * Drafts the person's likely next message after an agent replies, in their own
 * voice, for the composer to show as ghost text they accept with Tab.
 *
 * Each draft costs one utility-model call, so it is made at most once per
 * agent reply: the result (empty or failed included) is cached under the
 * reply it follows, concurrent askers share one generation, and only a couple
 * run at a time on the host. Reads are bounded, indexed queries on the
 * projection tables; nothing here loads a whole thread.
 */
import {
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  type FollowUpSuggestionResult,
  type ModelSelection,
  type ThreadId,
} from "@t3tools/contracts";
import { extractAgentStopSignoff, shouldAgentContinueAfterReply } from "@t3tools/shared/agentMode";
import { stripSenderIntroduction } from "@t3tools/shared/senderIntroduction";
import { resolveUtilityAiModelSelection } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { SqlClient } from "effect/unstable/sql";

import { ServerConfig } from "../config.ts";
import { ProviderInstanceRegistry } from "../provider/Services/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";

/** Newest rows read for the conversation the draft answers. */
const CONVERSATION_ROWS = 16;
/** Turns of the conversation shown to the model, newest last. */
const CONVERSATION_ENTRIES = 10;
const OLDER_ENTRY_MAX_CHARS = 600;
const LATEST_REPLY_HEAD_CHARS = 1_000;
const LATEST_REPLY_TAIL_CHARS = 2_000;
/** The person's own messages used as a style reference. */
const VOICE_SAMPLES = 12;
const VOICE_SAMPLE_MAX_CHARS = 400;
/** Other recent chats read for style when this one has few messages from the person. */
const VOICE_FALLBACK_THREADS = 4;
const CACHE_ENTRIES = 256;
const CONCURRENT_GENERATIONS = 2;

const NO_SUGGESTION: FollowUpSuggestionResult = { messageId: null, suggestion: null };

interface ConversationRow {
  readonly messageId: string;
  readonly role: string;
  readonly text: string;
  readonly isStreaming: number;
  readonly inputOrigin: string | null;
  readonly senderThreadId: string | null;
  readonly senderThreadTitle: string | null;
  readonly delegationId: string | null;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const clip = (text: string, maxChars: number) =>
  text.length <= maxChars ? text : `${text.slice(0, maxChars - 1).trimEnd()}…`;

/** Keeps the start and the end of a long reply: questions usually close it. */
const clipLatestReply = (text: string) =>
  text.length <= LATEST_REPLY_HEAD_CHARS + LATEST_REPLY_TAIL_CHARS
    ? text
    : `${text.slice(0, LATEST_REPLY_HEAD_CHARS).trimEnd()} … ${text.slice(-LATEST_REPLY_TAIL_CHARS).trimStart()}`;

/**
 * The pieces of a message this helper may have written into its own provider
 * session: collapsed onto one line, then clipped. Erasing a message scrubs
 * these too, since its transcripts are on the same computer.
 */
export const followUpSuggestionCopies = (text: string): ReadonlyArray<string> => {
  const line = oneLine(text);
  const clipped = clip(line, OLDER_ENTRY_MAX_CHARS);
  return [
    line,
    clipped.endsWith("…") ? clipped.slice(0, -1) : clipped,
    ...(line.length > LATEST_REPLY_HEAD_CHARS + LATEST_REPLY_TAIL_CHARS
      ? [
          line.slice(0, LATEST_REPLY_HEAD_CHARS).trimEnd(),
          line.slice(-LATEST_REPLY_TAIL_CHARS).trimStart(),
        ]
      : []),
  ];
};

/** Whether a user-role row was typed or dictated by the person in this chat. */
export const isPersonMessage = (row: {
  readonly inputOrigin: string | null;
  readonly senderThreadId: string | null;
  readonly delegationId: string | null;
}) =>
  (row.inputOrigin === null || row.inputOrigin === "transcription") &&
  row.senderThreadId === null &&
  row.delegationId === null;

/**
 * Whether a message of the person's says something about how they write.
 * Slash commands and long pastes (app-written prompts, logs, specs) do not.
 */
export const isVoiceSample = (text: string) => {
  const trimmed = text.trim();
  return (
    trimmed.length >= 2 && trimmed.length <= VOICE_SAMPLE_MAX_CHARS && !trimmed.startsWith("/")
  );
};

/** The conversation the draft answers, oldest first, one labelled line per message. */
export const formatFollowUpConversation = (rowsNewestFirst: ReadonlyArray<ConversationRow>) => {
  const lines: string[] = [];
  for (const [index, row] of rowsNewestFirst.entries()) {
    if (lines.length >= CONVERSATION_ENTRIES) break;
    if (row.inputOrigin === "agent-loop") continue;
    const text = oneLine(
      row.senderThreadId !== null
        ? stripSenderIntroduction(row.text)
        : row.role === "assistant"
          ? extractAgentStopSignoff(row.text).text
          : row.text,
    );
    if (text.length === 0) continue;
    const label =
      row.role === "assistant"
        ? "Agent"
        : row.role !== "user"
          ? "System"
          : row.senderThreadId !== null
            ? `Message from "${row.senderThreadTitle ?? "another chat"}"`
            : row.delegationId !== null
              ? "Delegated task"
              : "Person";
    lines.push(
      `${label}: ${index === 0 ? clipLatestReply(text) : clip(text, OLDER_ENTRY_MAX_CHARS)}`,
    );
  }
  return lines.toReversed().join("\n");
};

const FAST_FOLLOW_UP_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set([
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("codex"),
  ProviderDriverKind.make("antigravity"),
]);

const ChatModelSelection = Schema.Struct({ instanceId: ProviderInstanceId });
const decodeChatModelSelection = Schema.decodeUnknownOption(
  Schema.fromJsonString(ChatModelSelection),
);

/**
 * Ordered model candidates for drafting a chat's follow-up suggestion.
 *
 * Prefers a dedicated fast model from the chat's own enabled provider when it
 * is Claude (`claude-haiku-4-5`), Codex (`gpt-5.6-luna`), or Antigravity
 * (`gemini-3.8-flash-low`), honoring the user's Utility AI model when it points
 * at that same provider instance. Falls back to an available Utility AI model
 * when the chat uses another provider or if the primary attempt fails.
 */
export function resolveFollowUpModelCandidates(input: {
  readonly chatInstance: {
    readonly instanceId: ProviderInstanceId;
    readonly driverKind: ProviderDriverKind;
    readonly enabled: boolean;
    readonly supportsTextGeneration: boolean;
  } | null;
  readonly utility: ModelSelection;
  readonly utilityAvailable: boolean;
}): ReadonlyArray<ModelSelection> {
  const chat = input.chatInstance;
  const chatDefaultModel =
    chat !== null &&
    chat.enabled &&
    chat.supportsTextGeneration &&
    FAST_FOLLOW_UP_DRIVERS.has(chat.driverKind)
      ? DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[chat.driverKind]
      : undefined;
  if (chat !== null && chatDefaultModel !== undefined && chatDefaultModel.length > 0) {
    const primary: ModelSelection =
      input.utility.instanceId === chat.instanceId
        ? input.utility
        : { instanceId: chat.instanceId, model: chatDefaultModel };
    if (input.utilityAvailable && input.utility.instanceId !== primary.instanceId) {
      return [primary, input.utility];
    }
    return [primary];
  }
  return input.utilityAvailable ? [input.utility] : [];
}

export class FollowUpSuggestions extends Context.Service<
  FollowUpSuggestions,
  {
    /**
     * The drafted next message for a chat whose latest message is a finished
     * agent reply, or nulls when the chat is not waiting on the person.
     */
    readonly suggest: (threadId: ThreadId) => Effect.Effect<FollowUpSuggestionResult>;
  }
>()("t3/composer/FollowUpSuggestions") {}

export const makeFollowUpSuggestions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const textGeneration = yield* TextGeneration;
  const registry = yield* ProviderInstanceRegistry;
  const serverSettings = yield* ServerSettingsService;
  const config = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const permits = yield* Semaphore.make(CONCURRENT_GENERATIONS);
  // Keyed by `${threadId}:${replyMessageId}`; insertion order doubles as LRU order.
  const cache = new Map<string, Deferred.Deferred<string>>();
  // A neutral folder, so the CLI does not load a project's agent instructions
  // into a prompt that never needs them.
  const cwd = path.join(config.baseDir, "maintenance", "follow-up-suggestions");

  const voiceSamples = Effect.fn("FollowUpSuggestions.voiceSamples")(function* (
    threadId: ThreadId,
  ) {
    const personRows = (id: string, limit: number) =>
      sql<{ readonly text: string }>`
        SELECT text FROM projection_thread_messages
        WHERE thread_id = ${id}
          AND role = 'user'
          AND (input_origin IS NULL OR input_origin = 'transcription')
          AND sender_thread_id IS NULL
          AND delegation_id IS NULL
        ORDER BY created_at DESC, message_id DESC
        LIMIT ${limit}
      `;
    const samples: string[] = [];
    const add = (rows: ReadonlyArray<{ readonly text: string }>) => {
      for (const { text } of rows) {
        if (samples.length >= VOICE_SAMPLES) return;
        const sample = oneLine(text);
        if (isVoiceSample(sample) && !samples.includes(sample)) samples.push(sample);
      }
    };
    add(yield* personRows(threadId, VOICE_SAMPLES * 2));
    if (samples.length >= VOICE_SAMPLES / 2) return samples;
    const others = yield* sql<{ readonly threadId: string }>`
      SELECT thread_id AS "threadId" FROM projection_threads
      WHERE thread_id != ${threadId}
        AND deleted_at IS NULL
        AND latest_user_message_at IS NOT NULL
      ORDER BY latest_user_message_at DESC
      LIMIT ${VOICE_FALLBACK_THREADS}
    `;
    for (const other of others) add(yield* personRows(other.threadId, 6));
    return samples;
  });

  const generate = Effect.fn("FollowUpSuggestions.generate")(function* (
    threadId: ThreadId,
    modelSelectionJson: string | null,
    rowsNewestFirst: ReadonlyArray<ConversationRow>,
  ) {
    const settings = yield* serverSettings.getSettings;
    const utility = resolveUtilityAiModelSelection(settings);
    const decodedChatModel = decodeChatModelSelection(modelSelectionJson ?? "");
    const chatInstanceId =
      decodedChatModel._tag === "Some" ? decodedChatModel.value.instanceId : null;
    const chatInstance =
      chatInstanceId === null ? undefined : yield* registry.getInstance(chatInstanceId);
    const utilityInstance = yield* registry.getInstance(utility.instanceId);
    const candidates = resolveFollowUpModelCandidates({
      chatInstance: chatInstance
        ? {
            instanceId: chatInstance.instanceId,
            driverKind: chatInstance.driverKind,
            enabled: chatInstance.enabled,
            supportsTextGeneration: chatInstance.adapter.capabilities.textGeneration !== false,
          }
        : null,
      utility,
      utilityAvailable:
        utilityInstance !== undefined &&
        utilityInstance.enabled &&
        utilityInstance.adapter.capabilities.textGeneration !== false,
    });

    yield* fs.makeDirectory(cwd, { recursive: true });
    const conversation = formatFollowUpConversation(rowsNewestFirst);
    const samples = yield* voiceSamples(threadId);
    const [primary, fallback] = candidates;
    if (primary === undefined) return "";
    const runAttempt = (modelSelection: ModelSelection) =>
      textGeneration
        .generateFollowUpSuggestion({
          cwd,
          conversation,
          voiceSamples: samples,
          modelSelection,
        })
        .pipe(Effect.map((result) => result.suggestion));

    if (fallback === undefined) {
      return yield* runAttempt(primary);
    }

    return yield* runAttempt(primary).pipe(
      Effect.catch((error) =>
        Effect.logDebug(
          "follow-up suggestion primary model failed; falling back to utility model",
          {
            threadId,
            primaryInstanceId: primary.instanceId,
            primaryModel: primary.model,
            fallbackInstanceId: fallback.instanceId,
            fallbackModel: fallback.model,
            detail: error.detail,
          },
        ).pipe(Effect.andThen(runAttempt(fallback))),
      ),
    );
  });

  /** Shares one generation per reply; failures settle as "no suggestion". */
  const cached = (
    key: string,
    threadId: ThreadId,
    modelSelectionJson: string | null,
    rowsNewestFirst: ReadonlyArray<ConversationRow>,
  ) =>
    Effect.gen(function* () {
      const existing = cache.get(key);
      if (existing !== undefined) {
        cache.delete(key);
        cache.set(key, existing);
        return yield* Deferred.await(existing);
      }
      const deferred = yield* Deferred.make<string>();
      cache.set(key, deferred);
      while (cache.size > CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      // Runs in the service's scope, so a window that stops asking does not
      // strand everyone else waiting on the same reply.
      yield* permits
        .withPermits(1)(generate(threadId, modelSelectionJson, rowsNewestFirst))
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("follow-up suggestion failed", { threadId, cause }).pipe(
              Effect.as(""),
            ),
          ),
          Effect.flatMap((suggestion) => Deferred.succeed(deferred, suggestion)),
          Effect.forkIn(scope),
        );
      return yield* Deferred.await(deferred);
    });

  const suggest = Effect.fn("FollowUpSuggestions.suggest")(function* (threadId: ThreadId) {
    const threads = yield* sql<{
      readonly pendingApprovals: number;
      readonly pendingInputs: number;
      readonly latestTurnState: string | null;
      readonly pendingWorkState: string | null;
      readonly interactionMode: string;
      readonly modelSelectionJson: string | null;
    }>`
      SELECT
        t.pending_approval_count AS "pendingApprovals",
        t.pending_user_input_count AS "pendingInputs",
        turn.state AS "latestTurnState",
        t.pending_work_state AS "pendingWorkState",
        t.interaction_mode AS "interactionMode",
        t.model_selection_json AS "modelSelectionJson"
      FROM projection_threads t
      LEFT JOIN projection_turns turn
        ON turn.thread_id = t.thread_id AND turn.turn_id = t.latest_turn_id
      WHERE t.thread_id = ${threadId} AND t.deleted_at IS NULL
    `;
    const thread = threads[0];
    if (
      thread === undefined ||
      thread.pendingApprovals > 0 ||
      thread.pendingInputs > 0 ||
      thread.latestTurnState === "running" ||
      thread.pendingWorkState === "queued" ||
      thread.pendingWorkState === "running"
    ) {
      return NO_SUGGESTION;
    }
    const rows = yield* sql<ConversationRow>`
      SELECT
        message_id AS "messageId",
        role,
        text,
        is_streaming AS "isStreaming",
        input_origin AS "inputOrigin",
        sender_thread_id AS "senderThreadId",
        sender_thread_title AS "senderThreadTitle",
        delegation_id AS "delegationId"
      FROM projection_thread_messages
      WHERE thread_id = ${threadId}
      ORDER BY created_at DESC, message_id DESC
      LIMIT ${CONVERSATION_ROWS}
    `;
    const latest = rows[0];
    if (
      latest === undefined ||
      latest.role !== "assistant" ||
      latest.isStreaming !== 0 ||
      latest.text.trim().length === 0 ||
      // Agent mode is about to send its own "Continue": nobody reads a draft.
      (thread.interactionMode === "agent" && shouldAgentContinueAfterReply(latest.text))
    ) {
      return NO_SUGGESTION;
    }
    const suggestion = yield* cached(
      `${threadId}:${latest.messageId}`,
      threadId,
      thread.modelSelectionJson,
      rows,
    );
    return {
      messageId: MessageId.make(latest.messageId),
      suggestion: suggestion.length > 0 ? suggestion : null,
    } satisfies FollowUpSuggestionResult;
  });

  return FollowUpSuggestions.of({
    suggest: (threadId) =>
      suggest(threadId).pipe(
        // Reads that fail mean "nothing to suggest", never a broken composer.
        Effect.catchCause((cause) =>
          Effect.logWarning("follow-up suggestion lookup failed", { threadId, cause }).pipe(
            Effect.as(NO_SUGGESTION),
          ),
        ),
      ),
  });
});

export const FollowUpSuggestionsLive = Layer.effect(FollowUpSuggestions, makeFollowUpSuggestions);
