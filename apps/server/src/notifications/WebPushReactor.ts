import { DateTime, Effect, Layer, Option, Schema, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql";
import {
  isVibeThreadId,
  PROJECT_ACTION_SAVED_ACTIVITY_KIND,
  type EnvironmentId,
  type OrchestrationEvent,
} from "@t3tools/contracts";
import { parseResponseApprovalPrompt } from "@t3tools/shared/responseApprovalPrompt";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { isUsageLockedError } from "@t3tools/shared/threadPause";
import { describeVibeAttention } from "@t3tools/shared/vibeAttention";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { VibeBoards } from "../vibe/VibeBoards.ts";
import { MISSED_CALL_NOTIFICATION_PREFIX } from "../vm/AgentCalls.ts";
import { VmAgentWorkspace } from "../vm/VmAgentWorkspace.ts";
import { WebPush, type PushAttention } from "./WebPush.ts";

const decodeProjectActionSaved = Schema.decodeUnknownOption(
  Schema.Struct({ projectTitle: Schema.String }),
);

const decodeRequestPayload = Schema.decodeUnknownOption(
  Schema.Struct({ requestId: Schema.String }),
);

const DEFAULT_REQUEST_PUSH_BODY = "Open Solla Code to review and respond.";
const MAX_REQUEST_PUSH_BODY_CHARS = 500;

function requestPushBody(payload: unknown): string {
  const responseApproval = parseResponseApprovalPrompt(payload);
  if (responseApproval !== null) {
    const body = responseApproval.context.trim();
    if (body.length > 0) {
      return body.length <= MAX_REQUEST_PUSH_BODY_CHARS
        ? body
        : `${body.slice(0, MAX_REQUEST_PUSH_BODY_CHARS - 1).trimEnd()}…`;
    }
  }
  return DEFAULT_REQUEST_PUSH_BODY;
}

function safeParseJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** The device notification slot an agent's alerts share. */
export const agentAlertPushTag = (agentId: string): string => `agent-alert:${agentId}`;

const USAGE_LIMIT_PUSH_TITLE = "Paused on a usage limit";
const USAGE_LIMIT_PUSH_BODY = "Open Solla Code to switch models or accounts.";

function usageLimitPushAttention(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly updatedAt: string;
}): PushAttention {
  return {
    key: `usage:${input.threadId}:${input.updatedAt}`,
    // One slot per chat so repeated usage-limit pauses on the same thread replace in place.
    tag: `usage-limit:${input.threadId}`,
    kind: "request",
    title: USAGE_LIMIT_PUSH_TITLE,
    body: USAGE_LIMIT_PUSH_BODY,
    path: `/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`,
    createdAt: input.updatedAt,
  };
}

export function pushActionForEvent(
  event: OrchestrationEvent,
  environmentId: EnvironmentId,
): { readonly publish: PushAttention } | { readonly cancel: string } | null {
  if (event.type === "thread.session-set") {
    const { threadId, session } = event.payload;
    if (
      !isVibeThreadId(threadId) &&
      session.status === "error" &&
      session.activeTurnId === null &&
      isUsageLockedError(session.lastError)
    ) {
      return {
        publish: usageLimitPushAttention({
          environmentId,
          threadId,
          updatedAt: session.updatedAt,
        }),
      };
    }
    return null;
  }
  if (event.type !== "thread.activity-appended") return null;
  const { threadId, activity } = event.payload;
  if (activity.kind === PROJECT_ACTION_SAVED_ACTIVITY_KIND) {
    const saved = decodeProjectActionSaved(activity.payload);
    return {
      publish: {
        key: `project-action:${threadId}:${activity.id}`,
        // One slot per chat: a newer saved action replaces the older notice.
        tag: `project-action:${threadId}`,
        kind: "agent",
        title: activity.summary,
        body: Option.isSome(saved)
          ? `Run it from Actions in ${saved.value.projectTitle}.`
          : "Run it from the Actions button.",
        path: `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`,
        createdAt: activity.createdAt,
      },
    };
  }
  if (
    ![
      "approval.requested",
      "approval.resolved",
      "user-input.requested",
      "user-input.resolved",
    ].includes(activity.kind)
  )
    return null;
  const payload = decodeRequestPayload(activity.payload);
  if (Option.isNone(payload)) return null;
  const family = activity.kind.startsWith("approval.") ? "approval" : "input";
  const key = `${family}:${threadId}:${payload.value.requestId}`;
  if (activity.kind.endsWith(".resolved")) return { cancel: key };
  return {
    publish: {
      key,
      kind: "request",
      title: activity.summary,
      body: requestPushBody(activity.payload),
      path: `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`,
      createdAt: activity.createdAt,
    },
  };
}

/** Producers only enqueue durable work; the push worker owns all network delivery. */
export const WebPushReactorLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const push = yield* WebPush;
    const workspace = yield* VmAgentWorkspace;
    const engine = yield* OrchestrationEngineService;
    const sql = yield* SqlClient.SqlClient;
    const environmentId = yield* (yield* ServerEnvironment).getEnvironmentId;
    const agentPath = (agentId: string) =>
      `/agents/${encodeURIComponent(environmentId)}/${encodeURIComponent(agentId)}`;
    const threadPath = (threadId: string) =>
      `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;

    // A missed call's inbox entry is never pushed on its own: the call's
    // missed-call push already replaced its ringing notification in place.
    const missedCallIds = `${MISSED_CALL_NOTIFICATION_PREFIX}%`;

    const captureAgentAttention = Effect.fn("WebPush.captureAgentAttention")(
      function* () {
        const cutoff = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { hours: 24 }));
        const rows = yield* sql<{
          key: string;
          kind: "agent" | "request";
          agentId: string;
          title: string;
          body: string;
          createdAt: string;
        }>`
      SELECT 'notification:' || notification_id AS key, 'agent' AS kind, vm_agent_id AS "agentId", title, body, created_at AS "createdAt"
      FROM vm_agent_notifications WHERE read_at IS NULL AND archived_at IS NULL AND created_at >= ${cutoff}
        AND notification_id NOT LIKE ${missedCallIds}
      UNION ALL
      SELECT 'blocker:' || blocker_id, 'request', vm_agent_id, title, detail, created_at
      FROM vm_agent_blockers WHERE resolved_at IS NULL AND created_at >= ${cutoff}
      ORDER BY "createdAt" DESC LIMIT 1000`;
        // Oldest first, and one notification slot per agent: each newer alert
        // replaces the one before it on the device, so an agent that sends a
        // hundred alerts leaves one notification to clear, not a hundred.
        // Waiting-on-you requests keep a slot each; every one needs an answer.
        for (const row of rows.toReversed()) {
          yield* push.publish({
            ...row,
            path: agentPath(row.agentId),
            ...(row.kind === "agent" ? { tag: agentAlertPushTag(row.agentId) } : {}),
          });
        }
      },
      Effect.ignoreCause({ log: true }),
    );

    yield* Effect.acquireRelease(
      workspace.subscribeAttention(() => captureAgentAttention()),
      (unsubscribe) => Effect.sync(unsubscribe),
    );
    yield* Effect.acquireRelease(
      workspace.subscribeBlockers((event) =>
        event.type === "resolved"
          ? push
              .cancel(`blocker:${event.blocker.blockerId}`)
              .pipe(Effect.ignoreCause({ log: true }))
          : Effect.void,
      ),
      (unsubscribe) => Effect.sync(unsubscribe),
    );
    const activeUsageAlertKeys = new Map<string, string>();
    yield* engine.streamDomainEvents.pipe(
      Stream.runForEach(
        Effect.fn("WebPush.onEvent")(
          function* (event) {
            if (event.type === "thread.session-set") {
              const { threadId, session } = event.payload;
              if (
                session.status === "running" ||
                session.status === "starting" ||
                session.activeTurnId !== null
              ) {
                const staleKey = activeUsageAlertKeys.get(threadId);
                if (staleKey !== undefined) {
                  activeUsageAlertKeys.delete(threadId);
                  yield* push.cancel(staleKey);
                }
                return;
              }
            }
            const action = pushActionForEvent(event, environmentId);
            if (!action) return;
            if (event.type === "thread.session-set" && "publish" in action) {
              const threadRows = yield* sql<{
                readonly settledOverride: string | null;
                readonly pendingWorkKind: string | null;
              }>`
                SELECT settled_override AS "settledOverride",
                       pending_work_kind AS "pendingWorkKind"
                FROM projection_threads
                WHERE thread_id = ${event.payload.threadId}
                LIMIT 1`;
              if (
                threadRows[0]?.settledOverride === "settled" ||
                threadRows[0]?.pendingWorkKind !== null
              ) {
                return;
              }
              activeUsageAlertKeys.set(event.payload.threadId, action.publish.key);
            }
            // Questions Agent mode will answer still notify: its countdown is
            // the person's chance to answer, and the alert clears when it lands.
            yield* "publish" in action ? push.publish(action.publish) : push.cancel(action.cancel);
          },
          Effect.ignoreCause({ log: true }),
        ),
      ),
      Effect.forkScoped,
    );

    const vibeBoards = yield* Effect.serviceOption(VibeBoards);
    if (Option.isSome(vibeBoards)) {
      const activeVibeAlertKeys = new Map<string, string>();
      yield* vibeBoards.value.overviewStream.pipe(
        Stream.runForEach(
          Effect.fn("WebPush.onVibeOverview")(
            function* (event) {
              const currentKeys = new Map<string, string>();
              for (const board of event.overview.boards) {
                for (const item of board.attentionItems ?? []) {
                  if (item.kind === "reviewer-edit-cancelled") continue;
                  const tag = `vibe-item:${item.itemId}`;
                  const key = `vibe:${item.itemId}:${item.at}`;
                  currentKeys.set(tag, key);
                  yield* push.publish({
                    key,
                    tag,
                    kind: "request",
                    title:
                      item.kind === "usage-limit"
                        ? "Vibe board paused on usage limit"
                        : "Vibe board needs attention",
                    body: `${item.title}: ${describeVibeAttention(item).sentence}`,
                    path: `/vibe/${encodeURIComponent(environmentId)}/${encodeURIComponent(board.projectId)}`,
                    createdAt: item.at,
                  });
                }
                for (const paused of board.pausedDeploys ?? []) {
                  const tag = `vibe-deploy-paused:${paused.releaseId}`;
                  const key = `vibe-deploy-paused:${paused.releaseId}:${paused.at}`;
                  currentKeys.set(tag, key);
                  const releaseLabel = paused.releaseVersion
                    ? `Merge ${paused.releaseVersion}`
                    : "Deploy";
                  const message = redactSensitiveTextInline(paused.message).trim();
                  const clippedMessage =
                    message.length <= MAX_REQUEST_PUSH_BODY_CHARS
                      ? message
                      : `${message.slice(0, MAX_REQUEST_PUSH_BODY_CHARS - 1).trimEnd()}…`;
                  yield* push.publish({
                    key,
                    tag,
                    kind: "request",
                    title: "Deploy paused on usage limit",
                    body: `${releaseLabel}: ${clippedMessage}`,
                    path: `/vibe/${encodeURIComponent(environmentId)}/${encodeURIComponent(board.projectId)}`,
                    createdAt: paused.at,
                  });
                }
              }
              for (const [tag, previousKey] of activeVibeAlertKeys) {
                if (currentKeys.get(tag) !== previousKey) {
                  yield* push.cancel(previousKey);
                }
              }
              activeVibeAlertKeys.clear();
              for (const [tag, key] of currentKeys) activeVibeAlertKeys.set(tag, key);
            },
            Effect.ignoreCause({ log: true }),
          ),
        ),
        Effect.forkScoped,
      );
    }

    // Catch requests that were persisted just before a restart. Older alerts are
    // excluded by each device's subscription time and the delivery dedupe key.
    const cutoff = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { hours: 24 }));
    const approvals = yield* sql<{ requestId: string; threadId: string; createdAt: string }>`
    SELECT request_id AS "requestId", thread_id AS "threadId", created_at AS "createdAt"
    FROM projection_pending_approvals WHERE status = 'pending' AND created_at >= ${cutoff}`;
    for (const row of approvals)
      yield* push.publish({
        key: `approval:${row.threadId}:${row.requestId}`,
        kind: "request",
        title: "Approval needed",
        body: "Open Solla Code to review and respond.",
        path: threadPath(row.threadId),
        createdAt: row.createdAt,
      });
    const inputs = yield* sql<{
      requestId: string;
      threadId: string;
      createdAt: string;
      title: string;
      payloadJson: string | null;
    }>`
    SELECT requestId, threadId, createdAt, title, payloadJson FROM (
      SELECT json_extract(a.payload_json, '$.requestId') AS requestId, a.thread_id AS threadId,
        a.created_at AS createdAt, a.summary AS title, a.payload_json AS payloadJson, a.kind,
        ROW_NUMBER() OVER (PARTITION BY a.thread_id, json_extract(a.payload_json, '$.requestId')
          ORDER BY a.created_at DESC, a.activity_id DESC) AS rank
      FROM projection_threads t
        -- CROSS JOIN keeps the few waiting threads as the outer loop. Joined the
        -- other way, SQLite scanned every activity of every thread: 47 s with
        -- the server blocked, at every startup (2026-10-14).
        CROSS JOIN projection_thread_activities a
          INDEXED BY idx_projection_thread_activities_thread_kind_created_id
      WHERE a.thread_id = t.thread_id
        AND t.pending_user_input_count > 0 AND a.created_at >= ${cutoff} AND json_valid(a.payload_json)
        AND json_extract(a.payload_json, '$.requestId') IS NOT NULL
        AND a.kind IN ('user-input.requested', 'user-input.resolved')
    ) WHERE rank = 1 AND kind = 'user-input.requested'`;
    for (const row of inputs)
      yield* push.publish({
        key: `input:${row.threadId}:${row.requestId}`,
        kind: "request",
        title: row.title,
        body: requestPushBody(safeParseJson(row.payloadJson)),
        path: threadPath(row.threadId),
        createdAt: row.createdAt,
      });
    const usageLockedSessions = yield* sql<{
      threadId: string;
      lastError: string;
      updatedAt: string;
    }>`
    SELECT s.thread_id AS "threadId", s.last_error AS "lastError", s.updated_at AS "updatedAt"
    FROM projection_thread_sessions s
    JOIN projection_threads t ON t.thread_id = s.thread_id
    WHERE t.archived_at IS NULL
      AND t.deleted_at IS NULL
      AND (t.settled_override IS NULL OR t.settled_override != 'settled')
      AND t.pending_work_kind IS NULL
      AND s.status IN ('error', 'stopped', 'interrupted')
      AND s.active_turn_id IS NULL
      AND s.last_error IS NOT NULL
      AND s.updated_at >= ${cutoff}`;
    for (const row of usageLockedSessions) {
      if (isVibeThreadId(row.threadId)) continue;
      if (!isUsageLockedError(row.lastError)) continue;
      const attention = usageLimitPushAttention({
        environmentId,
        threadId: row.threadId,
        updatedAt: row.updatedAt,
      });
      activeUsageAlertKeys.set(row.threadId, attention.key);
      yield* push.publish(attention);
    }
  }),
);
