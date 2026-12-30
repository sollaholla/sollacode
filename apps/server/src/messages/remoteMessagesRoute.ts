// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  AuthOrchestrationOperateScope,
  AuthVmOperateScope,
  CommandId,
  MessageId,
  type ChatAttachment,
  type VmAgent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/unstable/http";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { authenticateRawRouteWithScope, readBoundedJson } from "../http.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { MAX_OUTBOUND_TEXT_LENGTH } from "./messagesLogic.ts";
import { persistBridgeImagesForThread } from "./remoteMessagesImages.ts";
import {
  REMOTE_MESSAGES_BATCH_SIZE,
  REMOTE_MESSAGES_MAX_BODY_BYTES,
  REMOTE_MESSAGES_PATH,
  RemoteMessagesImages,
  RemoteMessagesRequest,
  RemoteMessagesResponse,
} from "./remoteMessagesProtocol.ts";
import { makeRemoteMessagesStore } from "./RemoteMessagesStore.ts";
import { RemoteMessagesHistory } from "./RemoteMessagesHistory.ts";
import {
  dispatchTextingNudge,
  findTextingNudgeTarget,
  remoteTextingNudgeText,
} from "./textingNudge.ts";

const decodeStoredImages = Schema.decodeUnknownOption(Schema.fromJsonString(RemoteMessagesImages));

const refusal = (detail: string): RemoteMessagesResponse => ({ kind: "error", detail });

/**
 * Tells the agent that a Mac turned its texting on or off. The route id names
 * the change: each time the Mac turns texting on it makes a new route, so a
 * repeated registration, or a Mac back after its lease ran out, is not news.
 * Call it outside any transaction: the engine commits on the same connection.
 */
const nudgeRemoteAgent = Effect.fn("RemoteMessages.nudgeAgent")(function* (
  agent: VmAgent,
  routeId: string,
  enabled: boolean,
) {
  const target = yield* findTextingNudgeTarget(yield* ProjectionSnapshotQuery, agent);
  if (target === null) return;
  yield* dispatchTextingNudge(yield* OrchestrationEngineService, target, {
    enabled,
    id: routeId,
    text: remoteTextingNudgeText(enabled, target.interactionMode),
  });
});

export const handleRemoteMessages = Effect.fn("RemoteMessages.handle")(function* (
  input: RemoteMessagesRequest,
) {
  const agents = yield* VmAgentStore;
  if (input.action === "list") {
    const all = yield* agents.list();
    return {
      kind: "agents" as const,
      agents: all
        .filter((agent) => agent.threadId !== null)
        .map(({ vmAgentId, handle, name }) => ({ vmAgentId, handle, name })),
    };
  }

  const sql = yield* SqlClient.SqlClient;
  const store = makeRemoteMessagesStore(sql);
  if (input.action === "revoke") {
    if (yield* store.revoke(input.vmAgentId, input.routeId)) {
      const revoked = yield* agents
        .getById(input.vmAgentId)
        .pipe(Effect.orElseSucceed(Option.none));
      if (Option.isSome(revoked)) yield* nudgeRemoteAgent(revoked.value, input.routeId, false);
    }
    return { kind: "ok" as const, textingNudge: true as const };
  }
  const agent = yield* agents.getById(input.vmAgentId);
  if (Option.isNone(agent) || agent.value.threadId === null) {
    return refusal("This agent is no longer available.");
  }

  const now = yield* Clock.currentTimeMillis;
  if (input.action === "sync") {
    const history = yield* RemoteMessagesHistory;
    const { news, response } = yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const routeId of input.replaces ?? []) yield* store.revoke(input.vmAgentId, routeId);
        const previousSender = yield* store.sender(input.vmAgentId, now);
        yield* store.register(input.vmAgentId, input.routeId, now);
        if ((yield* store.sender(input.vmAgentId, now)) !== input.routeId) {
          return {
            news: false,
            response: refusal("This agent already uses Messages through another Mac."),
          };
        }
        if (input.contacts !== undefined)
          yield* store.setContacts(input.vmAgentId, input.routeId, input.contacts);
        yield* store.prune(now);
        if (input.afterText > 0)
          yield* store.removeThrough("to-mac", input.routeId, input.afterText);
        const queued = yield* store.pending("to-mac", input.routeId, now);
        const texts =
          input.contacts === undefined ? queued.filter((item) => item.contactId === null) : queued;
        const after = input.afterNotification;
        const notifications = yield* sql<{
          readonly id: string;
          readonly createdAt: string;
          readonly title: string;
          readonly body: string;
        }>`
        SELECT notification_id AS id, created_at AS "createdAt", title, body
        FROM vm_agent_notifications
        WHERE vm_agent_id = ${input.vmAgentId}
          AND created_at >= ${after.createdAt}
          AND (created_at > ${after.createdAt} OR notification_id > ${after.id})
        ORDER BY created_at, notification_id
        LIMIT ${REMOTE_MESSAGES_BATCH_SIZE}
      `;
        const updates: RemoteMessagesResponse = {
          kind: "updates" as const,
          contactBridge: true as const,
          imageBridge: true as const,
          textingNudge: true as const,
          ...(input.historyBridge
            ? { history: history.pending(input.routeId, input.vmAgentId) }
            : {}),
          agent: {
            vmAgentId: agent.value.vmAgentId,
            name: agent.value.name,
            handle: agent.value.handle,
          },
          texts: texts.map(({ sequence, text, contactId, attachmentsJson }) => {
            const images =
              attachmentsJson === null
                ? []
                : Option.getOrElse(decodeStoredImages(attachmentsJson), () => []);
            return {
              sequence,
              text,
              ...(contactId === null ? {} : { contactId }),
              ...(images.length > 0 ? { images } : {}),
            };
          }),
          notifications: notifications.map(({ id, createdAt, title, body }) => ({
            cursor: { id, createdAt },
            text: [title, body]
              .filter((part) => part.trim() !== "")
              .join("\n")
              .slice(0, MAX_OUTBOUND_TEXT_LENGTH),
          })),
        };
        return { news: previousSender === null || input.announce === true, response: updates };
      }),
    );
    if (news) yield* nudgeRemoteAgent(agent.value, input.routeId, true);
    return response;
  }

  if ((yield* store.sender(input.vmAgentId, now)) !== input.routeId) {
    return refusal("Enable Messages for this agent on the Mac first.");
  }
  if (input.action === "history-result") {
    const history = yield* RemoteMessagesHistory;
    yield* history.complete(input.routeId, input.vmAgentId, input.id, input.answer);
    return { kind: "ok" as const };
  }
  const contact =
    input.contactId === undefined
      ? undefined
      : (yield* store.getContacts(input.vmAgentId, now))?.find(
          (entry) => entry.id === input.contactId,
        );
  if (input.contactId !== undefined && contact === undefined) {
    return refusal("This contact is no longer shared with the agent.");
  }
  if (agent.value.status !== "running") return refusal("This agent is stopped.");
  const threadId = agent.value.threadId;
  const projection = yield* ProjectionSnapshotQuery;
  const shell = yield* projection.getThreadShellById(threadId);
  if (Option.isNone(shell)) return refusal("This agent's chat is unavailable.");
  const engine = yield* OrchestrationEngineService;
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const attachmentsDir = Option.isSome(serverConfig)
    ? serverConfig.value.attachmentsDir
    : NodePath.join(NodeOS.tmpdir(), "solla-remote-messages-attachments");
  const persistedAttachments: ReadonlyArray<ChatAttachment> =
    input.images !== undefined && input.images.length > 0
      ? yield* Effect.tryPromise({
          try: () =>
            persistBridgeImagesForThread({
              threadId,
              attachmentsDir,
              images: input.images!,
            }),
          catch: () => [] as ReadonlyArray<ChatAttachment>,
        }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ChatAttachment>))
      : [];
  const deliveryId = `remote-messages:${input.routeId}:${input.id}`;
  yield* engine.dispatch({
    type: "thread.turn.start",
    commandId: CommandId.make(deliveryId),
    threadId,
    message: {
      messageId: MessageId.make(deliveryId),
      role: "user",
      text: input.text,
      senderThreadId: threadId,
      senderThreadTitle: contact === undefined ? "Messages" : `${contact.label} · Messages`,
      attachments: [...persistedAttachments],
    },
    runtimeMode: shell.value.runtimeMode,
    interactionMode: shell.value.interactionMode,
    createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
  });
  return { kind: "ok" as const };
});

const encode = Schema.encodeSync(RemoteMessagesResponse);

export const remoteMessagesRouteLayer = HttpRouter.add(
  "POST",
  REMOTE_MESSAGES_PATH,
  Effect.gen(function* () {
    const auth = yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
      requireJsonContentType: true,
    });
    if (!auth.scopes.includes(AuthOrchestrationOperateScope)) {
      return HttpServerResponse.text("This connection cannot operate agent chats.", {
        status: 403,
      });
    }
    const request = yield* HttpServerRequest.HttpServerRequest;
    const parsed = yield* readBoundedJson(
      request,
      RemoteMessagesRequest,
      REMOTE_MESSAGES_MAX_BODY_BYTES,
    ).pipe(
      Effect.match({
        onSuccess: (value) => ({ ok: true as const, value }),
        onFailure: (reason) => ({ ok: false as const, reason }),
      }),
    );
    if (!parsed.ok) {
      return parsed.reason === "too_large"
        ? HttpServerResponse.text("Request body is too large.", { status: 413 })
        : HttpServerResponse.text("Invalid Messages request.", { status: 400 });
    }
    const response = yield* handleRemoteMessages(parsed.value).pipe(
      Effect.orElseSucceed(() => refusal("Couldn't process the Messages request.")),
    );
    return HttpServerResponse.jsonUnsafe(encode(response));
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      HttpRequestSecurityError: HttpServerRespondable.toResponse,
    }),
  ),
);
