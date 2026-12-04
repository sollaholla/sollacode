import { ApprovalRequestId, CommandId, EventId, ThreadId } from "@t3tools/contracts";
import { parseCredentialRequest } from "@t3tools/shared/credentialRequest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { SqlClient } from "effect/unstable/sql";

import { ActionApprovalBroker } from "../mcp/toolkits/actionApproval/ActionApprovalBroker.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { openUserInputActivityIds } from "../persistence/OpenUserInputActivities.ts";
import { PreviewManager } from "./Manager.ts";

type ReconcileScope =
  | { readonly kind: "request"; readonly threadId: string }
  | { readonly kind: "closed"; readonly threadId: string; readonly tabId: string };

/** A legacy request has no tab ID. Only settle it when its browser has no tabs. */
export const findOrphanedCredentialRequests = Effect.fn("PreviewCredentialRequests.find")(
  function* (scope?: ReconcileScope) {
    const sql = yield* SqlClient.SqlClient;
    const closedTab = scope?.kind === "closed" ? scope : undefined;
    const threads = yield* sql<{ threadId: string; browserThreadId: string }>`
      SELECT t.thread_id AS "threadId",
        CASE WHEN t.is_side_chat = 1 AND parent.thread_id IS NOT NULL
          THEN parent.thread_id ELSE t.thread_id END AS "browserThreadId"
      FROM projection_threads t
      LEFT JOIN projection_threads parent ON parent.thread_id = t.side_chat_parent_thread_id
      WHERE t.pending_user_input_count > 0 AND t.deleted_at IS NULL
        ${scope?.kind === "request" ? sql`AND t.thread_id = ${scope.threadId}` : sql``}
        ${
          closedTab
            ? sql`AND (t.thread_id = ${closedTab.threadId} OR
          (t.is_side_chat = 1 AND parent.thread_id = ${closedTab.threadId}))`
            : sql``
        }
    `;
    const requests: Array<{ threadId: string; requestId: string }> = [];
    for (const { threadId, browserThreadId } of threads) {
      const orphaned = yield* sql<{ requestId: string }>`
        SELECT json_extract(a.payload_json, '$.requestId') AS "requestId"
        FROM projection_thread_activities a
        WHERE a.activity_id IN (${openUserInputActivityIds(sql, threadId)})
          AND json_type(a.payload_json, '$.credentialRequest.origin') = 'text'
          ${
            closedTab
              ? sql`AND (
            json_extract(a.payload_json, '$.credentialRequest.tabId') IS NULL
            OR json_extract(a.payload_json, '$.credentialRequest.tabId') = ${closedTab.tabId}
          )`
              : sql``
          }
          AND NOT EXISTS (
            SELECT 1 FROM preview_sessions tab
            WHERE tab.thread_id = ${browserThreadId}
              AND (json_extract(a.payload_json, '$.credentialRequest.tabId') IS NULL
                OR tab.tab_id = json_extract(a.payload_json, '$.credentialRequest.tabId'))
          )
      `;
      for (const { requestId } of orphaned) requests.push({ threadId, requestId });
    }
    return requests;
  },
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const manager = yield* PreviewManager;
    const engine = yield* OrchestrationEngineService;
    const broker = yield* ActionApprovalBroker;
    const events = yield* manager.subscribeEvents;
    const reconcile = Effect.fn("PreviewCredentialRequests.reconcile")(
      function* (scope?: ReconcileScope) {
        for (const { threadId, requestId } of yield* findOrphanedCredentialRequests(scope)) {
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          const id = `credential-preview-closed:${requestId}`;
          yield* engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(`server:${id}`),
            threadId: ThreadId.make(threadId),
            activity: {
              id: EventId.make(id),
              tone: "info",
              kind: "user-input.resolved",
              summary: "Sign-in request cleared because its browser tab closed",
              payload: { requestId },
              turnId: null,
              createdAt,
            },
            createdAt,
          });
          yield* broker.retire({
            threadId: ThreadId.make(threadId),
            requestId: ApprovalRequestId.make(requestId),
          });
        }
      },
      Effect.catch((error) =>
        Effect.logWarning("preview.credential-request-reconcile-failed", error),
      ),
    );
    yield* reconcile();
    // Check new cards too, since a tab can close as its request is being written.
    const changes = Stream.merge(
      Stream.fromSubscription(events).pipe(
        Stream.filterMap((event) =>
          event.type === "closed"
            ? Result.succeed({
                kind: "closed",
                threadId: event.threadId,
                tabId: event.tabId,
              } as const)
            : Result.fail(undefined),
        ),
      ),
      engine.streamDomainEvents.pipe(
        Stream.filterMap((event) =>
          event.type === "thread.activity-appended" &&
          event.payload.activity.kind === "user-input.requested" &&
          parseCredentialRequest(event.payload.activity.payload)?.origin
            ? Result.succeed({ kind: "request", threadId: event.payload.threadId } as const)
            : Result.fail(undefined),
        ),
      ),
    );
    yield* changes.pipe(Stream.runForEach(reconcile), Effect.forkScoped);
  }),
);
