import {
  VM_AGENT_MESSAGES_MAX_CONTACTS,
  VmAgentId,
  VmAgentMessagesContactMode,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { MAX_OUTBOUND_TEXT_LENGTH } from "./messagesLogic.ts";

export const REMOTE_MESSAGES_CONTACT_PREFIX = "remote-contact:";
export const REMOTE_MESSAGES_PATH = "/api/messages/remote";
export const REMOTE_MESSAGES_BATCH_SIZE = 10;
export const REMOTE_MESSAGES_LEASE_MS = 24 * 60 * 60 * 1_000;
export const REMOTE_MESSAGES_MAX_PENDING = 50;
export const REMOTE_MESSAGES_MAX_INPUT_LENGTH = 8_000;
export const REMOTE_MESSAGES_MAX_REPLACED_ROUTES = 20;
export const REMOTE_MESSAGES_MAX_IMAGES = 4;
export const REMOTE_MESSAGES_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const REMOTE_MESSAGES_MAX_IMAGE_DATA_URL_LENGTH = 14 * 1024 * 1024;
export const REMOTE_MESSAGES_MAX_BODY_BYTES = 20 * 1024 * 1024;

export const RemoteMessagesImage = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  mimeType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  dataUrl: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(REMOTE_MESSAGES_MAX_IMAGE_DATA_URL_LENGTH),
  ),
});
export type RemoteMessagesImage = typeof RemoteMessagesImage.Type;
export const RemoteMessagesImages = Schema.Array(RemoteMessagesImage).check(
  Schema.isMaxLength(REMOTE_MESSAGES_MAX_IMAGES),
);

const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
const RouteId = Schema.String.check(Schema.isUUID());
const Route = { routeId: RouteId, vmAgentId: VmAgentId };
/** Says that this build tells agents when their texting changes. Absent: it is too old to. */
const TextingNudge = Schema.optional(Schema.Literal(true));
const Text = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(REMOTE_MESSAGES_MAX_INPUT_LENGTH),
);
const Sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const RemoteMessagesAgent = Schema.Struct({
  vmAgentId: VmAgentId,
  name: Schema.String,
  handle: Schema.String,
});
export type RemoteMessagesAgent = typeof RemoteMessagesAgent.Type;

export const RemoteMessagesContact = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  label: Schema.String.check(Schema.isMaxLength(120)),
  mode: VmAgentMessagesContactMode,
});
export const RemoteMessagesContacts = Schema.Array(RemoteMessagesContact).check(
  Schema.isMaxLength(VM_AGENT_MESSAGES_MAX_CONTACTS),
);

export const RemoteMessagesNotificationCursor = Schema.Struct({
  createdAt: Schema.String.check(Schema.isMaxLength(32)),
  id: Schema.String.check(Schema.isMaxLength(200)),
});
export type RemoteMessagesNotificationCursor = typeof RemoteMessagesNotificationCursor.Type;

const ContactId = RemoteMessagesContact.fields.id;
const HistoryId = Schema.String.check(Schema.isUUID());
const HistoryQuery = Schema.String.check(Schema.isMaxLength(2_000));
const HistoryDate = Schema.NullOr(Schema.String.check(Schema.isMaxLength(64)));
export const RemoteMessagesHistoryQuery = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("read"),
    contactId: ContactId,
    limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 })),
  }),
  Schema.Struct({
    kind: Schema.Literal("search"),
    contactId: Schema.NullOr(ContactId),
    query: HistoryQuery,
    since: HistoryDate,
    until: HistoryDate,
    limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
    context: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 })),
  }),
]);
export type RemoteMessagesHistoryQuery = typeof RemoteMessagesHistoryQuery.Type;

const HistoryRequest = Schema.Struct({ id: HistoryId, query: RemoteMessagesHistoryQuery });
export type RemoteMessagesHistoryRequest = typeof HistoryRequest.Type;
const HistoryLine = {
  from: Schema.String.check(Schema.isMaxLength(120)),
  sentAt: Schema.String.check(Schema.isMaxLength(32)),
  text: HistoryQuery,
};

const HistoryAnswer = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("read"),
    texts: Schema.Array(Schema.Struct(HistoryLine)).check(Schema.isMaxLength(40)),
  }),
  Schema.Struct({
    kind: Schema.Literal("search"),
    excerpts: Schema.Array(
      Schema.Struct({
        chat: HistoryLine.from,
        lines: Schema.Array(Schema.Struct({ ...HistoryLine, match: Schema.Boolean })).check(
          Schema.isMaxLength(31),
        ),
      }),
    ).check(Schema.isMaxLength(30)),
    scanned: Sequence,
    truncated: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("error"),
    detail: Schema.String.check(Schema.isMaxLength(500)),
  }),
]);
export type RemoteMessagesHistoryAnswer = typeof HistoryAnswer.Type;

export const RemoteMessagesRequest = Schema.Union([
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({
    action: Schema.Literal("sync"),
    ...Route,
    afterText: Sequence,
    contacts: Schema.optional(RemoteMessagesContacts),
    historyBridge: Schema.optional(Schema.Literal(true)),
    /** The Mac's earlier routes for this agent, ended without a word: this one takes over. */
    replaces: Schema.optional(
      Schema.Array(RouteId).check(Schema.isMaxLength(REMOTE_MESSAGES_MAX_REPLACED_ROUTES)),
    ),
    /** The Mac doesn't know that the agent was told about this route. Telling it twice is harmless. */
    announce: Schema.optional(Schema.Literal(true)),
    afterNotification: RemoteMessagesNotificationCursor,
  }),
  Schema.Struct({
    action: Schema.Literal("history-result"),
    ...Route,
    id: HistoryId,
    answer: HistoryAnswer,
  }),
  Schema.Struct({ action: Schema.Literal("revoke"), ...Route }),
  Schema.Struct({
    action: Schema.Literal("deliver"),
    ...Route,
    id: Id,
    text: Text,
    contactId: Schema.optional(RemoteMessagesContact.fields.id),
    images: Schema.optional(RemoteMessagesImages),
  }),
]);
export type RemoteMessagesRequest = typeof RemoteMessagesRequest.Type;

export const RemoteMessagesResponse = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("agents"),
    agents: Schema.Array(RemoteMessagesAgent),
  }),
  Schema.Struct({
    kind: Schema.Literal("updates"),
    contactBridge: Schema.optional(Schema.Literal(true)),
    imageBridge: Schema.optional(Schema.Literal(true)),
    textingNudge: TextingNudge,
    history: Schema.optional(Schema.Array(HistoryRequest).check(Schema.isMaxLength(4))),
    agent: RemoteMessagesAgent,
    texts: Schema.Array(
      Schema.Struct({
        sequence: Sequence,
        contactId: Schema.optional(RemoteMessagesContact.fields.id),
        text: Schema.String.check(Schema.isMaxLength(MAX_OUTBOUND_TEXT_LENGTH)),
        images: Schema.optional(RemoteMessagesImages),
      }),
    ).check(Schema.isMaxLength(REMOTE_MESSAGES_BATCH_SIZE)),
    notifications: Schema.Array(
      Schema.Struct({
        cursor: RemoteMessagesNotificationCursor,
        text: Schema.String.check(Schema.isMaxLength(MAX_OUTBOUND_TEXT_LENGTH)),
      }),
    ).check(Schema.isMaxLength(REMOTE_MESSAGES_BATCH_SIZE)),
  }),
  // `textingNudge` answers a `revoke` only.
  Schema.Struct({ kind: Schema.Literal("ok"), textingNudge: TextingNudge }),
  Schema.Struct({ kind: Schema.Literal("error"), detail: Schema.String }),
]);
export type RemoteMessagesResponse = typeof RemoteMessagesResponse.Type;
