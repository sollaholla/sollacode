/**
 * What Spark reads and does on a host: the agents and their state, a
 * conversation page, `#team`, sending, answering, stopping, calls, and the
 * browser session its call screen uses. Reads go straight to the projection
 * tables with bounded queries, so a phone on a slow link costs the host one
 * small query per screen.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import { Context, DateTime, Duration, Effect, Layer, Option, Schema, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql";
import {
  ApprovalRequestId,
  AuthOrchestrationReadScope,
  AuthVmOperateScope,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ORCHESTRATOR_THREAD_ID,
  ORCHESTRATOR_THREAD_TITLE,
  ProviderInteractionMode,
  RuntimeMode,
  SPARK_PAGE_MESSAGES,
  SPARK_RECENT_REPLY_LIMIT,
  SPARK_TEAM_MESSAGE_ID_PREFIX,
  SparkError,
  ThreadId,
  VmAgentId,
  type AgentCall,
  type AgentCallId,
  type AuthEnvironmentScope,
  type AuthSessionId,
  type SparkAgent,
  type SparkHome,
  type SparkMessage,
  type SparkPending,
  type SparkRespondInput,
  type SparkSendResult,
  type SparkTeamEntry,
  type SparkTeamPage,
  type SparkThreadPage,
  type SparkWebSession,
  type VmAgent,
  SPARK_MESSAGE_ID_PREFIX,
  type ChatAttachment,
} from "@t3tools/contracts";
import { agentCallEngineFor } from "@t3tools/shared/agentCallVoice";
import {
  contactChangeDisplayFields,
  parseContactChangeRequest,
} from "@t3tools/shared/contactChangeRequest";
import { hasChatSender } from "@t3tools/shared/senderIntroduction";

import * as SessionStore from "../auth/SessionStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { SPARK_ANSWER_COMMAND_ID_PREFIX } from "../vibe/ownerDecisions.ts";
import { AgentCalls } from "../vm/AgentCalls.ts";
import { expandHostHomePath } from "../assets/ThreadAssetAuthorization.ts";
import { sparkMessageImagePaths, sparkMessageLinks, sparkMessagePdfPaths } from "./sparkImages.ts";
import {
  ACTIVITY_KINDS,
  activityLabel,
  agentStatusOf,
  chatAuthor,
  isShownInSpark,
  isTeamPostId,
  toSparkMessage,
  type SparkAgentLookup,
  type SparkMessageRow,
} from "./sparkFeed.ts";

/** Rows scanned for one page: app-written prompts and tool-only turns are skipped. */
const PAGE_SCAN_ROWS = 240;
const TEAM_PAGE_ROWS = 40;

const failure = (message: string) => new SparkError({ message });
const isSparkError = Schema.is(SparkError);
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeInteractionMode = Schema.decodeUnknownOption(ProviderInteractionMode);
const decodeApprovalRequestId = Schema.decodeUnknownOption(ApprovalRequestId);
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const randomId = () => NodeCrypto.randomUUID();

/** `created_at|message_id`, the keyset position of a page edge. */
const encodeCursor = (row: { readonly createdAt: string; readonly messageId: string }) =>
  Buffer.from(`${row.createdAt}|${row.messageId}`).toString("base64url");
const decodeCursor = (cursor: string | undefined) => {
  if (cursor === undefined || cursor.length === 0) return null;
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  const split = decoded.indexOf("|");
  return split <= 0
    ? null
    : { createdAt: decoded.slice(0, split), messageId: decoded.slice(split + 1) };
};

interface ThreadStateRow {
  readonly threadId: string;
  readonly title: string;
  readonly runtimeMode: string;
  readonly interactionMode: string;
  readonly pendingApprovals: number;
  readonly pendingInputs: number;
  readonly pendingWorkState: string | null;
  readonly backgroundTasks: number;
  readonly sessionStatus: string | null;
  readonly deletedAt: string | null;
}

const MESSAGE_COLUMNS = `message_id AS "messageId", thread_id AS "threadId", role, text,
  is_streaming AS "isStreaming", created_at AS "createdAt", input_origin AS "inputOrigin",
  sender_thread_id AS "senderThreadId", sender_thread_title AS "senderThreadTitle",
  attachments_json AS "attachmentsJson",
  reply_to_message_id AS "replyToMessageId", reply_to_excerpt AS "replyToExcerpt",
  (SELECT s.summary FROM spark_message_summaries s
    WHERE s.message_id = projection_thread_messages.message_id) AS "summary"`;
/** The same columns from `projection_thread_messages m` in a join. */
const JOINED_MESSAGE_COLUMNS = `m.message_id AS "messageId", m.thread_id AS "threadId", m.role,
  m.text, m.is_streaming AS "isStreaming", m.created_at AS "createdAt",
  m.input_origin AS "inputOrigin", m.sender_thread_id AS "senderThreadId",
  m.sender_thread_title AS "senderThreadTitle", m.attachments_json AS "attachmentsJson",
  m.reply_to_message_id AS "replyToMessageId", m.reply_to_excerpt AS "replyToExcerpt",
  (SELECT s.summary FROM spark_message_summaries s WHERE s.message_id = m.message_id) AS "summary"`;

export class SparkService extends Context.Service<
  SparkService,
  {
    readonly home: Effect.Effect<SparkHome, SparkError>;
    readonly agent: (threadId: string) => Effect.Effect<Option.Option<SparkAgent>, SparkError>;
    readonly page: (
      threadId: string,
      before?: string,
    ) => Effect.Effect<SparkThreadPage, SparkError>;
    readonly team: (before?: string) => Effect.Effect<SparkTeamPage, SparkError>;
    /** `clientId` makes a resend deliver once: see `SparkClientMessageId`. */
    readonly send: (
      threadId: string,
      text: string,
      mentions: ReadonlyArray<string>,
      clientId?: string,
      /** Already stored for `threadId`; mention pings get the words only. */
      attachments?: ReadonlyArray<ChatAttachment>,
    ) => Effect.Effect<SparkSendResult, SparkError>;
    /** Whether a message sent with `clientId` already reached `threadId`, so a resend stores nothing. */
    readonly delivered: (threadId: string, clientId: string) => Effect.Effect<boolean, SparkError>;
    readonly postToTeam: (
      text: string,
      mentions: ReadonlyArray<string>,
      clientId?: string,
    ) => Effect.Effect<SparkSendResult, SparkError>;
    readonly respond: (
      threadId: string,
      input: SparkRespondInput,
    ) => Effect.Effect<void, SparkError>;
    readonly stop: (threadId: string) => Effect.Effect<void, SparkError>;
    readonly placeCall: (
      vmAgentId: string,
      deviceLabel: string,
    ) => Effect.Effect<AgentCall, SparkError>;
    readonly declineCall: (callId: string) => Effect.Effect<void, SparkError>;
    readonly endCall: (callId: string) => Effect.Effect<void, SparkError>;
    /** A short browser session for the call screen, replacing the phone's last one. */
    readonly webSession: (session: {
      readonly sessionId: AuthSessionId;
      readonly subject: string;
      readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    }) => Effect.Effect<SparkWebSession, SparkError>;
    /** Signs a phone out: its pairing session and its call screen's. */
    readonly signOut: (sessionId: AuthSessionId) => Effect.Effect<void, SparkError>;
    /** Who writes in each chat, for the live stream. */
    readonly lookup: Effect.Effect<
      SparkAgentLookup & { readonly agents: ReadonlyArray<VmAgent> },
      SparkError
    >;
    /** A stored message as Spark shows it, or none when it isn't part of a conversation. */
    readonly message: (messageId: string) => Effect.Effect<Option.Option<SparkMessage>, SparkError>;
    /**
     * The host path of picture `index` in an agent's finished reply, found
     * again from the stored text (see `sparkMessageImagePaths`), with `~/`
     * expanded. None when the chat, message or picture isn't there.
     */
    readonly messageImagePath: (
      threadId: string,
      messageId: string,
      index: number,
    ) => Effect.Effect<Option.Option<string>, SparkError>;
    /** Host path of PDF file `index` referenced by an agent's finished reply. */
    readonly messageFilePath: (
      threadId: string,
      messageId: string,
      index: number,
    ) => Effect.Effect<Option.Option<string>, SparkError>;
    /** Web URL `index` referenced by an agent's finished reply. */
    readonly messageLinkUrl: (
      threadId: string,
      messageId: string,
      index: number,
    ) => Effect.Effect<Option.Option<string>, SparkError>;
  }
>()("t3/spark/SparkService") {}

const SPARK_CALL_SCREEN_SCOPES: ReadonlySet<AuthEnvironmentScope> = new Set([
  AuthOrchestrationReadScope,
  AuthVmOperateScope,
]);

export function attenuateSparkCallScreenScopes(
  callerScopes: ReadonlyArray<AuthEnvironmentScope>,
): ReadonlyArray<AuthEnvironmentScope> {
  return callerScopes.filter((scope) => SPARK_CALL_SCREEN_SCOPES.has(scope));
}

export const makeSparkService = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const agentsStore = yield* VmAgentStore;
  const engine = yield* OrchestrationEngineService;
  const calls = yield* AgentCalls;
  const settings = yield* ServerSettingsService;
  const sessions = yield* SessionStore.SessionStore;
  const environment = yield* ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;

  const hidden = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapCause((cause) => Effect.logWarning("spark request failed", { cause })),
      Effect.mapError((error) =>
        isSparkError(error) ? error : failure("Spark couldn't load that. Try again."),
      ),
    );

  /** The host's agents with a chat, plus the orchestrator's when it is on. */
  const lookup = Effect.gen(function* () {
    const all = yield* agentsStore.list();
    const agents = all.filter((agent) => agent.threadId !== null);
    const byThread = new Map(agents.map((agent) => [String(agent.threadId), agent]));
    return {
      agents,
      byThreadId: (threadId: string) => byThread.get(threadId),
    };
  });

  const threadStates = (threadIds: ReadonlyArray<string>) =>
    threadIds.length === 0
      ? Effect.succeed([] as ReadonlyArray<ThreadStateRow>)
      : sql<ThreadStateRow>`
        SELECT t.thread_id AS "threadId", t.title, t.runtime_mode AS "runtimeMode",
          t.interaction_mode AS "interactionMode", t.pending_approval_count AS "pendingApprovals",
          t.pending_user_input_count AS "pendingInputs", t.pending_work_state AS "pendingWorkState",
          t.background_task_count AS "backgroundTasks", s.status AS "sessionStatus",
          t.deleted_at AS "deletedAt"
        FROM projection_threads t
        LEFT JOIN projection_thread_sessions s ON s.thread_id = t.thread_id
        WHERE t.thread_id IN ${sql.in(threadIds)}`;

  const threadState = (threadId: string) =>
    threadStates([threadId]).pipe(Effect.map((rows) => rows[0]));

  const latestActivity = (threadId: string) =>
    sql<{ kind: string; summary: string }>`
      SELECT kind, summary FROM projection_thread_activities
      WHERE thread_id = ${threadId} AND kind IN ${sql.in(ACTIVITY_KINDS)}
      ORDER BY created_at DESC LIMIT 1`.pipe(
      Effect.map((rows) => (rows[0] ? activityLabel(rows[0].kind, rows[0].summary) : "Working")),
    );

  /** Newest messages of one chat, newest first. */
  const recentRows = (threadId: string, limit: number, before: ReturnType<typeof decodeCursor>) =>
    before === null
      ? sql<SparkMessageRow>`SELECT ${sql.literal(MESSAGE_COLUMNS)} FROM projection_thread_messages
          WHERE thread_id = ${threadId}
          ORDER BY created_at DESC, message_id DESC LIMIT ${limit}`
      : sql<SparkMessageRow>`SELECT ${sql.literal(MESSAGE_COLUMNS)} FROM projection_thread_messages
          WHERE thread_id = ${threadId}
            AND (created_at < ${before.createdAt}
              OR (created_at = ${before.createdAt} AND message_id < ${before.messageId}))
          ORDER BY created_at DESC, message_id DESC LIMIT ${limit}`;

  const ownerOf = (threadId: string, title: string | null, agents: SparkAgentLookup) =>
    threadId === String(ORCHESTRATOR_THREAD_ID)
      ? {
          kind: "agent" as const,
          name: ORCHESTRATOR_THREAD_TITLE,
          threadId: ORCHESTRATOR_THREAD_ID,
          vmAgentId: null,
          avatarColor: null,
        }
      : chatAuthor(threadId, title, agents);

  const lastMessageOf = (threadId: string, title: string, agents: SparkAgentLookup) =>
    recentRows(threadId, 12, null).pipe(
      Effect.map((rows) => {
        const row = rows.find(isShownInSpark);
        return row === undefined
          ? null
          : toSparkMessage(row, ownerOf(threadId, title, agents), agents);
      }),
    );

  // Only what the badge needs: times of finished, non-empty replies, which
  // the thread/created_at index serves without reading message text.
  const recentReplyTimesOf = (threadId: string) =>
    sql<{ createdAt: string }>`SELECT created_at AS "createdAt" FROM projection_thread_messages
      WHERE thread_id = ${threadId} AND role = 'assistant' AND is_streaming = 0
        AND length(trim(text)) > 0
      ORDER BY created_at DESC LIMIT ${SPARK_RECENT_REPLY_LIMIT}`.pipe(
      Effect.map((rows) => rows.map((row) => row.createdAt)),
    );

  const callable = (agent: VmAgent) =>
    settings.getSettings.pipe(
      Effect.map((current) =>
        agentCallEngineFor(agent) === "grok"
          ? current.orchestrator.xaiApiKeyConfigured !== false
          : current.orchestrator.openAiApiKeyConfigured !== false,
      ),
      Effect.orElseSucceed(() => false),
    );

  const toAgent = (agent: VmAgent, state: ThreadStateRow | undefined, agents: SparkAgentLookup) =>
    Effect.gen(function* () {
      const threadId = String(agent.threadId);
      const status = agentStatusOf({
        agentStatus: agent.status,
        sessionStatus: state?.sessionStatus ?? null,
        pendingApprovals: state?.pendingApprovals ?? 0,
        pendingInputs: state?.pendingInputs ?? 0,
        pendingWorkState: state?.pendingWorkState ?? null,
        backgroundTasks: state?.backgroundTasks ?? 0,
      });
      return {
        vmAgentId: agent.vmAgentId,
        name: agent.name,
        handle: agent.handle,
        purpose: agent.purpose,
        threadId: ThreadId.make(threadId),
        avatarColor: agent.avatarColor ?? null,
        status,
        activity: status === "working" ? yield* latestActivity(threadId) : null,
        lastMessage: yield* lastMessageOf(threadId, agent.name, agents),
        recentReplyTimes: yield* recentReplyTimesOf(threadId),
        callable: agent.status !== "stopped" && (yield* callable(agent)),
      } satisfies SparkAgent;
    });

  /** The orchestrator as a contact: text only, since its voice is the desktop's own. */
  const orchestratorAgent = (state: ThreadStateRow | undefined, agents: SparkAgentLookup) =>
    Effect.gen(function* () {
      if (state === undefined || state.deletedAt !== null) return null;
      const current = yield* settings.getSettings.pipe(Effect.option);
      if (Option.isSome(current) && !current.value.orchestrator.enabled) return null;
      const status = agentStatusOf({
        agentStatus: "running",
        sessionStatus: state.sessionStatus,
        pendingApprovals: state.pendingApprovals,
        pendingInputs: state.pendingInputs,
        pendingWorkState: state.pendingWorkState,
        backgroundTasks: state.backgroundTasks,
      });
      const threadId = String(ORCHESTRATOR_THREAD_ID);
      return {
        vmAgentId: VmAgentId.make(threadId),
        name: ORCHESTRATOR_THREAD_TITLE,
        handle: "orchestrator",
        purpose: "Runs your workspace: starts chats, checks on work, and talks to every agent.",
        threadId: ORCHESTRATOR_THREAD_ID,
        avatarColor: null,
        status,
        activity: status === "working" ? yield* latestActivity(threadId) : null,
        lastMessage: yield* lastMessageOf(threadId, ORCHESTRATOR_THREAD_TITLE, agents),
        recentReplyTimes: yield* recentReplyTimesOf(threadId),
        callable: false,
      } satisfies SparkAgent;
    });

  const latestTeamEntryAt = sql<{ createdAt: string }>`
    SELECT created_at AS "createdAt" FROM projection_thread_messages
    WHERE (sender_thread_id IS NOT NULL OR message_id LIKE 'spark-team:%')
    ORDER BY created_at DESC LIMIT 1`.pipe(Effect.map((rows) => rows[0]?.createdAt ?? null));

  // Uses the covering partial index `idx_projection_thread_messages_team_chatter`
  // so SQLite resolves the newest agent chatter timestamp with a single index probe.
  // Texts the Messages bridge records ("<name> · Messages") are from people.
  const latestTeamChatterAt = sql<{ createdAt: string }>`
    SELECT created_at AS "createdAt" FROM projection_thread_messages
    WHERE sender_thread_id IS NOT NULL
      AND (sender_thread_title IS NULL OR substr(sender_thread_title, -11) <> ' · Messages')
    ORDER BY created_at DESC LIMIT 1`.pipe(Effect.map((rows) => rows[0]?.createdAt ?? null));

  const home = hidden(
    Effect.gen(function* () {
      const agents = yield* lookup;
      const states = yield* threadStates([
        ...agents.agents.map((agent) => String(agent.threadId)),
        String(ORCHESTRATOR_THREAD_ID),
      ]);
      const stateOf = new Map(states.map((row) => [row.threadId, row]));
      const list = yield* Effect.forEach(
        agents.agents.filter((agent) => stateOf.get(String(agent.threadId))?.deletedAt == null),
        (agent) => toAgent(agent, stateOf.get(String(agent.threadId)), agents),
        { concurrency: 4 },
      );
      const orchestrator = yield* orchestratorAgent(
        stateOf.get(String(ORCHESTRATOR_THREAD_ID)),
        agents,
      );
      const snapshot = yield* calls.snapshot;
      return {
        environmentId: String(environmentId),
        label: yield* environment.getDescriptor.pipe(
          Effect.map((descriptor) => descriptor.label),
          Effect.orElseSucceed(() => "Solla Code"),
        ),
        agents: orchestrator === null ? list : [orchestrator, ...list],
        latestTeamEntryAt: yield* latestTeamEntryAt,
        latestTeamChatterAt: yield* latestTeamChatterAt,
        calls: snapshot.calls,
        serverTime: yield* nowIso,
      } satisfies SparkHome;
    }),
  );

  const agent = (threadId: string) =>
    hidden(
      Effect.gen(function* () {
        const agents = yield* lookup;
        const state = yield* threadState(threadId);
        if (threadId === String(ORCHESTRATOR_THREAD_ID)) {
          return Option.fromNullishOr(yield* orchestratorAgent(state, agents));
        }
        const owner = agents.byThreadId(threadId);
        if (owner === undefined) return Option.none();
        return Option.some(yield* toAgent(owner, state, agents));
      }),
    );

  const pendingOf = (threadId: string, state: ThreadStateRow | undefined) =>
    Effect.gen(function* () {
      const pending: Array<SparkPending> = [];
      if ((state?.pendingInputs ?? 0) > 0) {
        const rows = yield* sql<{ kind: string; payload: string; createdAt: string }>`
          SELECT kind, payload_json AS payload, created_at AS "createdAt"
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND kind IN ('user-input.requested', 'user-input.resolved')
          ORDER BY created_at DESC LIMIT 20`;
        const resolved = new Set<string>();
        for (const row of rows) {
          const payload = safeJson(row.payload) as {
            requestId?: unknown;
            questions?: ReadonlyArray<Record<string, unknown>>;
          } | null;
          const requestId = typeof payload?.requestId === "string" ? payload.requestId : null;
          if (requestId === null) continue;
          if (row.kind === "user-input.resolved") {
            resolved.add(requestId);
            continue;
          }
          if (resolved.has(requestId) || !Array.isArray(payload?.questions)) continue;
          resolved.add(requestId);
          const parsedContactChange = parseContactChangeRequest(payload);
          const contactChange =
            parsedContactChange !== null
              ? {
                  action: parsedContactChange.action,
                  displayName: parsedContactChange.displayName,
                  reason: parsedContactChange.reason,
                  fields: contactChangeDisplayFields(parsedContactChange).map((field) => ({
                    key: field.key,
                    label: field.label,
                    value: field.value,
                    ...(field.previousValue !== undefined
                      ? { previousValue: field.previousValue }
                      : {}),
                    sensitive: field.sensitive,
                  })),
                }
              : null;
          pending.push({
            kind: "question",
            requestId,
            createdAt: row.createdAt,
            ...(contactChange !== null ? { contactChange } : {}),
            questions: payload.questions.map((question) => ({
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
          });
        }
      }
      if ((state?.pendingApprovals ?? 0) > 0) {
        const rows = yield* sql<{
          requestId: string;
          createdAt: string;
          summary: string | null;
          payload: string | null;
        }>`
          SELECT p.request_id AS "requestId", p.created_at AS "createdAt",
            a.summary AS summary,
            a.payload_json AS payload
          FROM projection_pending_approvals p
          LEFT JOIN projection_thread_activities a ON a.activity_id = (
            SELECT a2.activity_id FROM projection_thread_activities a2
            WHERE a2.thread_id = p.thread_id AND a2.kind = 'approval.requested'
              AND json_extract(a2.payload_json, '$.requestId') = p.request_id
            ORDER BY a2.created_at DESC, a2.activity_id DESC
            LIMIT 1
          )
          WHERE p.thread_id = ${threadId} AND p.status = 'pending'
          ORDER BY p.created_at`;
        for (const row of rows) {
          const payload = safeJson(row.payload ?? "") as { detail?: unknown } | null;
          pending.push({
            kind: "approval",
            requestId: row.requestId,
            createdAt: row.createdAt,
            summary: row.summary ?? "Approval needed",
            detail: typeof payload?.detail === "string" ? payload.detail.slice(0, 4_000) : null,
          });
        }
      }
      return pending.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    });

  const page = (threadId: string, before?: string) =>
    hidden(
      Effect.gen(function* () {
        const agents = yield* lookup;
        const state = yield* threadState(threadId);
        if (state === undefined || state.deletedAt !== null) {
          return yield* failure("That chat is gone.");
        }
        const rows = yield* recentRows(threadId, PAGE_SCAN_ROWS, decodeCursor(before));
        const owner = ownerOf(threadId, state.title, agents);
        const kept: Array<SparkMessageRow> = [];
        let edge: SparkMessageRow | undefined;
        for (const row of rows) {
          edge = row;
          if (!isShownInSpark(row)) continue;
          kept.push(row);
          if (kept.length === SPARK_PAGE_MESSAGES) break;
        }
        const exhausted = rows.length < PAGE_SCAN_ROWS && edge === rows.at(-1);
        const ownerAgent = agents.byThreadId(threadId);
        const status = agentStatusOf({
          agentStatus: ownerAgent?.status ?? "running",
          sessionStatus: state.sessionStatus,
          pendingApprovals: state.pendingApprovals,
          pendingInputs: state.pendingInputs,
          pendingWorkState: state.pendingWorkState,
          backgroundTasks: state.backgroundTasks,
        });
        return {
          threadId: ThreadId.make(threadId),
          messages: kept.toReversed().map((row) => toSparkMessage(row, owner, agents)),
          olderCursor: exhausted || edge === undefined ? null : encodeCursor(edge),
          status,
          activity: status === "working" ? yield* latestActivity(threadId) : null,
          pending: yield* pendingOf(threadId, state),
        } satisfies SparkThreadPage;
      }),
    );

  /**
   * Batches reply lookups across a `#team` page into one SQL query instead of
   * an N+1 loop. For each target message, finds the last answer of the turn
   * that took it up (or, for answers without a turn, the last one before the
   * chat's next real request).
   */
  const repliesByMessageId = (targets: ReadonlyArray<SparkMessageRow>) => {
    if (targets.length === 0) {
      return Effect.succeed(new Map<string, SparkMessageRow>());
    }
    const targetUnion = sql.join(
      " UNION ALL ",
      false,
    )(
      targets.map(
        (target) =>
          sql`SELECT ${target.messageId} AS message_id, ${target.threadId} AS thread_id, ${target.createdAt} AS created_at`,
      ),
    );
    return sql<SparkMessageRow & { readonly targetMessageId: string }>`
      WITH targets AS (${targetUnion}),
      next_requests AS (
        SELECT
          t.message_id AS target_message_id,
          t.thread_id,
          t.created_at AS target_created_at,
          COALESCE(
            (SELECT MIN(u.created_at) FROM projection_thread_messages u
             WHERE u.thread_id = t.thread_id AND u.role = 'user' AND u.created_at > t.created_at
               AND (u.input_origin IS NULL OR u.input_origin != 'agent-loop')),
            '9999'
          ) AS next_at
        FROM targets t
      ),
      answered AS (
        SELECT
          nr.target_message_id,
          nr.thread_id,
          nr.target_created_at,
          nr.next_at,
          COALESCE(
            (SELECT pt.turn_id FROM projection_turns pt
             WHERE pt.thread_id = nr.thread_id AND pt.requested_at >= nr.target_created_at
               AND pt.pending_message_id = nr.target_message_id AND pt.turn_id IS NOT NULL
             ORDER BY pt.requested_at LIMIT 1),
            (SELECT am.turn_id FROM projection_thread_messages am
             WHERE am.thread_id = nr.thread_id AND am.role = 'assistant' AND am.turn_id IS NOT NULL
               AND am.created_at >= nr.target_created_at AND am.created_at < nr.next_at
             ORDER BY am.created_at, am.message_id LIMIT 1)
          ) AS turn_id
        FROM next_requests nr
      ),
      reply_ids AS (
        SELECT
          a.target_message_id,
          (SELECT rm.message_id FROM projection_thread_messages rm
           WHERE rm.thread_id = a.thread_id AND rm.role = 'assistant'
             AND rm.created_at >= a.target_created_at
             AND (length(rm.text) > 0 OR rm.is_streaming = 1)
             AND CASE WHEN a.turn_id IS NULL
               THEN rm.created_at < a.next_at
               ELSE rm.turn_id = a.turn_id END
           ORDER BY rm.created_at DESC, rm.message_id DESC LIMIT 1) AS reply_message_id
        FROM answered a
      )
      SELECT r.target_message_id AS "targetMessageId", ${sql.literal(JOINED_MESSAGE_COLUMNS)}
      FROM reply_ids r
      JOIN projection_thread_messages m ON m.message_id = r.reply_message_id`.pipe(
      Effect.map(
        (replyRows) =>
          new Map<string, SparkMessageRow>(
            replyRows.map(({ targetMessageId, ...message }) => [targetMessageId, message]),
          ),
      ),
    );
  };

  const team = (before?: string) =>
    hidden(
      Effect.gen(function* () {
        const agents = yield* lookup;
        const cursor = decodeCursor(before);
        const rows = yield* cursor === null
          ? sql<SparkMessageRow & { threadTitle: string }>`
            SELECT ${sql.literal(JOINED_MESSAGE_COLUMNS)},
              t.title AS "threadTitle"
            FROM projection_thread_messages m JOIN projection_threads t ON t.thread_id = m.thread_id
            WHERE (m.sender_thread_id IS NOT NULL OR m.message_id LIKE 'spark-team:%')
              AND t.deleted_at IS NULL
            ORDER BY m.created_at DESC, m.message_id DESC LIMIT ${TEAM_PAGE_ROWS}`
          : sql<SparkMessageRow & { threadTitle: string }>`
            SELECT ${sql.literal(JOINED_MESSAGE_COLUMNS)},
              t.title AS "threadTitle"
            FROM projection_thread_messages m JOIN projection_threads t ON t.thread_id = m.thread_id
            WHERE (m.sender_thread_id IS NOT NULL OR m.message_id LIKE 'spark-team:%')
              AND t.deleted_at IS NULL
              AND (m.created_at < ${cursor.createdAt}
                OR (m.created_at = ${cursor.createdAt} AND m.message_id < ${cursor.messageId}))
            ORDER BY m.created_at DESC, m.message_id DESC LIMIT ${TEAM_PAGE_ROWS}`;
        const orderedRows = rows
          .toReversed()
          .filter((row) => isTeamPostId(row.messageId) || hasChatSender(row));
        const replies = yield* repliesByMessageId(orderedRows);
        const entries: Array<SparkTeamEntry> = [];
        const byPost = new Map<string, number>();
        for (const row of orderedRows) {
          const teamPost = isTeamPostId(row.messageId);
          const owner = ownerOf(row.threadId, row.threadTitle, agents);
          const replyRow = replies.get(row.messageId);
          const recipient = {
            to: owner,
            messageId: row.messageId,
            reply: replyRow ? toSparkMessage(replyRow, owner, agents) : null,
          };
          const postId = teamPost ? teamPostIdOf(row.messageId) : null;
          const existing = postId === null ? undefined : byPost.get(postId);
          if (existing !== undefined) {
            const entry = entries[existing]!;
            entries[existing] = { ...entry, recipients: [...entry.recipients, recipient] };
            continue;
          }
          const message = toSparkMessage(row, owner, agents);
          if (postId !== null) byPost.set(postId, entries.length);
          entries.push({
            id: postId ?? row.messageId,
            createdAt: row.createdAt,
            from: message.author,
            text: message.text,
            recipients: [recipient],
          });
        }
        const oldest = rows.at(-1);
        return {
          entries,
          olderCursor:
            rows.length < TEAM_PAGE_ROWS || oldest === undefined ? null : encodeCursor(oldest),
        } satisfies SparkTeamPage;
      }),
    );

  const startTurn = (
    threadId: string,
    messageId: string,
    text: string,
    attachments: ReadonlyArray<ChatAttachment> = [],
  ) =>
    Effect.gen(function* () {
      const state = yield* threadState(threadId);
      if (state === undefined || state.deletedAt !== null) {
        return yield* failure("That chat is gone.");
      }
      // A phone sending again after a lost response: the message is already there.
      const existing = yield* sql<{ threadId: string }>`
        SELECT thread_id AS "threadId" FROM projection_thread_messages WHERE message_id = ${messageId}`;
      if (existing[0] !== undefined) {
        if (existing[0].threadId !== threadId) {
          return yield* failure("That message id belongs to another chat.");
        }
        return { threadId: ThreadId.make(threadId), messageId };
      }
      const runtimeMode = Option.getOrElse(
        decodeRuntimeMode(state.runtimeMode),
        () => "approval-required" as const,
      );
      const interactionMode = Option.getOrElse(
        decodeInteractionMode(state.interactionMode),
        () => DEFAULT_PROVIDER_INTERACTION_MODE,
      );
      yield* engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(randomId()),
        threadId: ThreadId.make(threadId),
        message: {
          messageId: MessageId.make(messageId),
          role: "user",
          text,
          attachments: [...attachments],
        },
        runtimeMode,
        interactionMode,
        createdAt: yield* nowIso,
      });
      return { threadId: ThreadId.make(threadId), messageId };
    });

  /** The agents' chats a mention list names, without duplicates or unknown ids. */
  const mentionedThreads = (
    mentions: ReadonlyArray<string>,
    agents: SparkAgentLookup & { readonly agents: ReadonlyArray<VmAgent> },
  ) => {
    const threads: Array<{ readonly vmAgentId: string; readonly threadId: string }> = [];
    for (const vmAgentId of new Set(mentions)) {
      if (vmAgentId === String(ORCHESTRATOR_THREAD_ID)) {
        threads.push({ vmAgentId, threadId: String(ORCHESTRATOR_THREAD_ID) });
        continue;
      }
      const agent = agents.agents.find((candidate) => candidate.vmAgentId === vmAgentId);
      if (agent?.threadId) threads.push({ vmAgentId, threadId: String(agent.threadId) });
    }
    return threads;
  };

  const send = (
    threadId: string,
    text: string,
    mentions: ReadonlyArray<string>,
    clientId?: string,
    attachments: ReadonlyArray<ChatAttachment> = [],
  ) =>
    hidden(
      Effect.gen(function* () {
        const agents = yield* lookup;
        const delivered = [
          yield* startTurn(
            threadId,
            `${SPARK_MESSAGE_ID_PREFIX}${clientId ?? randomId()}`,
            text,
            attachments,
          ),
        ];
        // A photo with no words has nothing to pass on to the agents it mentions.
        const pings =
          text.trim().length === 0
            ? []
            : mentionedThreads(mentions, agents).filter((ping) => ping.threadId !== threadId);
        if (pings.length > 0) {
          const postId = clientId ?? randomId();
          for (const ping of pings) {
            delivered.push(
              yield* startTurn(ping.threadId, teamMessageId(postId, ping.vmAgentId), text),
            );
          }
        }
        return { delivered };
      }),
    );

  const delivered = (threadId: string, clientId: string) =>
    hidden(
      Effect.gen(function* () {
        const rows = yield* sql<{ threadId: string }>`
          SELECT thread_id AS "threadId" FROM projection_thread_messages
          WHERE message_id = ${`${SPARK_MESSAGE_ID_PREFIX}${clientId}`}`;
        return rows[0]?.threadId === threadId;
      }),
    );

  const postToTeam = (text: string, mentions: ReadonlyArray<string>, clientId?: string) =>
    hidden(
      Effect.gen(function* () {
        const agents = yield* lookup;
        const targets = mentionedThreads(mentions, agents);
        if (targets.length === 0) return yield* failure("Mention at least one agent with @.");
        const postId = clientId ?? randomId();
        const delivered = [];
        for (const target of targets) {
          delivered.push(
            yield* startTurn(target.threadId, teamMessageId(postId, target.vmAgentId), text),
          );
        }
        return { delivered };
      }),
    );

  const respond = (threadId: string, input: SparkRespondInput) =>
    hidden(
      Effect.gen(function* () {
        const requestId = decodeApprovalRequestId(input.requestId);
        if (Option.isNone(requestId)) {
          return yield* failure("That request id is invalid.");
        }
        const createdAt = yield* nowIso;
        if (input.kind === "question") {
          yield* engine.dispatch({
            type: "thread.user-input.respond",
            commandId: CommandId.make(`${SPARK_ANSWER_COMMAND_ID_PREFIX}${randomId()}`),
            threadId: ThreadId.make(threadId),
            requestId: requestId.value,
            answers: input.answers,
            createdAt,
          });
          return;
        }
        yield* engine.dispatch({
          type: "thread.approval.respond",
          commandId: CommandId.make(randomId()),
          threadId: ThreadId.make(threadId),
          requestId: requestId.value,
          decision: input.decision,
          createdAt,
        });
      }),
    );

  const stop = (threadId: string) =>
    hidden(
      Effect.gen(function* () {
        yield* engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make(randomId()),
          threadId: ThreadId.make(threadId),
          createdAt: yield* nowIso,
        });
      }),
    );

  const placeCall = (vmAgentId: string, deviceLabel: string) =>
    calls
      .place({ vmAgentId: VmAgentId.make(vmAgentId), deviceLabel })
      .pipe(Effect.mapError((error) => failure(error.detail)));

  const declineCall = (callId: string) => calls.decline(callId as AgentCallId);
  const endCall = (callId: string) =>
    calls.end(callId as AgentCallId, { ifRinging: false }).pipe(Effect.asVoid);

  /** Revokes the call screen session minted from a phone's session, if there is one. */
  const endCallScreen = (parent: AuthSessionId) =>
    Effect.gen(function* () {
      const rows = yield* sql<{ sessionId: AuthSessionId }>`
        DELETE FROM spark_call_sessions WHERE parent_session_id = ${parent}
        RETURNING session_id AS "sessionId"`;
      for (const row of rows) yield* sessions.revoke(row.sessionId);
    });

  // A phone's session ending any way (Spark's Remove, Settings → Spark or
  // Settings → Connections) takes its call screen with it.
  const sessionChanges = yield* sessions.subscribeChanges;
  yield* Stream.fromSubscription(sessionChanges).pipe(
    Stream.runForEach((change) =>
      change.type === "clientRemoved"
        ? endCallScreen(change.sessionId).pipe(
            Effect.andThen(
              sql`DELETE FROM spark_call_sessions WHERE session_id = ${change.sessionId}`,
            ),
            Effect.ignoreCause({ log: true }),
          )
        : Effect.void,
    ),
    Effect.forkScoped,
  );

  const webSession = (session: {
    readonly sessionId: AuthSessionId;
    readonly subject: string;
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  }) =>
    hidden(
      Effect.gen(function* () {
        yield* endCallScreen(session.sessionId);
        const issued = yield* sessions.issue({
          method: "browser-session-cookie",
          subject: session.subject,
          scopes: attenuateSparkCallScreenScopes(session.scopes),
          // Long enough for a call and its reconnects; each call mints its own.
          ttl: Duration.hours(4),
          client: { label: "Spark call screen", deviceType: "mobile", os: "iOS" },
        });
        yield* sql`INSERT INTO spark_call_sessions (parent_session_id, session_id, created_at)
          VALUES (${session.sessionId}, ${issued.sessionId}, ${DateTime.formatIso(yield* DateTime.now)})
          ON CONFLICT (parent_session_id) DO UPDATE SET
            session_id = excluded.session_id, created_at = excluded.created_at`;
        return {
          cookieName: sessions.cookieName,
          cookieValue: issued.token,
          expiresAt: DateTime.formatIso(issued.expiresAt),
        } satisfies SparkWebSession;
      }),
    );

  const signOut = (sessionId: AuthSessionId) =>
    hidden(
      endCallScreen(sessionId).pipe(Effect.andThen(sessions.revoke(sessionId)), Effect.asVoid),
    );

  const message = (messageId: string) =>
    hidden(
      Effect.gen(function* () {
        const rows = yield* sql<SparkMessageRow & { threadTitle: string }>`
          SELECT ${sql.literal(JOINED_MESSAGE_COLUMNS)},
            t.title AS "threadTitle"
          FROM projection_thread_messages m JOIN projection_threads t ON t.thread_id = m.thread_id
          WHERE m.message_id = ${messageId}`;
        const row = rows[0];
        if (row === undefined || !isShownInSpark(row)) return Option.none();
        const agents = yield* lookup;
        return Option.some(
          toSparkMessage(row, ownerOf(row.threadId, row.threadTitle, agents), agents),
        );
      }),
    );

  const finishedAssistantMessageText = (threadId: string, messageId: string) =>
    Effect.gen(function* () {
      const state = yield* threadState(threadId);
      if (state === undefined || state.deletedAt !== null) return Option.none<string>();
      const rows = yield* sql<{ text: string }>`
        SELECT text FROM projection_thread_messages
        WHERE thread_id = ${threadId} AND message_id = ${messageId}
          AND role = 'assistant' AND is_streaming = 0`;
      return Option.fromNullishOr(rows[0]?.text);
    });

  const messageImagePath = (threadId: string, messageId: string, index: number) =>
    hidden(
      finishedAssistantMessageText(threadId, messageId).pipe(
        Effect.map((text) =>
          Option.flatMap(text, (body) => {
            const path = sparkMessageImagePaths(body)[index];
            return path === undefined
              ? Option.none<string>()
              : Option.some(expandHostHomePath(path, NodeOS.homedir()));
          }),
        ),
      ),
    );

  const messageFilePath = (threadId: string, messageId: string, index: number) =>
    hidden(
      finishedAssistantMessageText(threadId, messageId).pipe(
        Effect.map((text) =>
          Option.flatMap(text, (body) => {
            const path = sparkMessagePdfPaths(body)[index];
            return path === undefined
              ? Option.none<string>()
              : Option.some(expandHostHomePath(path, NodeOS.homedir()));
          }),
        ),
      ),
    );

  const messageLinkUrl = (threadId: string, messageId: string, index: number) =>
    hidden(
      finishedAssistantMessageText(threadId, messageId).pipe(
        Effect.map((text) =>
          Option.flatMap(text, (body) => Option.fromNullishOr(sparkMessageLinks(body)[index]?.url)),
        ),
      ),
    );

  return SparkService.of({
    home,
    agent,
    page,
    team,
    send,
    delivered,
    postToTeam,
    respond,
    stop,
    placeCall,
    declineCall,
    endCall,
    webSession,
    signOut,
    lookup: hidden(lookup),
    message,
    messageImagePath,
    messageFilePath,
    messageLinkUrl,
  });
});

/** `spark-team:<post>:<agent>`: one post, one message per mentioned agent's chat. */
export const teamMessageId = (postId: string, vmAgentId: string) =>
  `${SPARK_TEAM_MESSAGE_ID_PREFIX}${postId}:${vmAgentId}`;

export const teamPostIdOf = (messageId: string) =>
  messageId.slice(SPARK_TEAM_MESSAGE_ID_PREFIX.length).split(":")[0] ?? messageId;

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export const SparkServiceLive = Layer.effect(SparkService, makeSparkService);
