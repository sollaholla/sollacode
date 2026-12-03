import * as Schema from "effect/Schema";

import { AgentCall } from "./agentCall.ts";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthRelayReadScope,
  AuthVmOperateScope,
} from "./auth.ts";
import { IsoDateTime, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { UploadChatImageAttachment } from "./orchestration.ts";
import { VmAgentId } from "./vm.ts";

/**
 * Spark: the native iPhone app for texting agents. It talks to an environment
 * over plain HTTP with the bearer token it got from pairing, through the
 * routes under `SPARK_API_PREFIX`, so it needs none of the web client's
 * RPC machinery. Everything here is a compact projection of the thread
 * model: messages only, no tool activity.
 *
 * Channels: each agent's own chat is a direct channel; `#team` gathers the
 * person's @-mention posts, the replies they got, and agents messaging each
 * other (`SparkTeamEntry`).
 */
export const SPARK_API_PREFIX = "/api/spark";
/**
 * What a Spark pairing may do: read and write in chats and place calls. It
 * gets no terminals and no review edits, unlike a full client.
 */
export const SPARK_CLIENT_SCOPES = [
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthVmOperateScope,
  AuthRelayReadScope,
] as const;
/** Team posts are ordinary messages in each mentioned agent's chat, marked by this id prefix. */
export const SPARK_TEAM_MESSAGE_ID_PREFIX = "spark-team:";
/**
 * Messages the person sends from a Spark channel carry this id prefix. Spark
 * shows only these on the person's side of a conversation: not what they typed
 * elsewhere, texts the Messages bridge relays, or other chats' messages.
 */
export const SPARK_MESSAGE_ID_PREFIX = "spark:";
/** How many messages one page of a channel carries. */
export const SPARK_PAGE_MESSAGES = 60;
/** Longest message text one Spark message carries; longer text is cut with "…". */
export const SPARK_MESSAGE_MAX_CHARS = 16_000;

export const SparkAgentStatus = Schema.Literals(["working", "waiting", "idle", "stopped"]);
export type SparkAgentStatus = typeof SparkAgentStatus.Type;

export const SparkAuthor = Schema.Struct({
  kind: Schema.Literals(["you", "agent", "chat"]),
  name: Schema.String,
  /** The author's chat, when it is a chat (an agent's or any other). */
  threadId: Schema.NullOr(ThreadId),
  vmAgentId: Schema.NullOr(VmAgentId),
  avatarColor: Schema.NullOr(Schema.Number),
});
export type SparkAuthor = typeof SparkAuthor.Type;

export const SparkMessageAttachment = Schema.Struct({
  kind: Schema.Literals(["image", "audio"]),
  name: Schema.String,
});
export type SparkMessageAttachment = typeof SparkMessageAttachment.Type;

/**
 * A picture on the host that an agent's reply points at by its full path.
 * The phone loads image N of a message from
 * `/threads/:threadId/messages/:messageId/images/:N`, never by path.
 */
export const SparkMessageImage = Schema.Struct({ name: Schema.String });
export type SparkMessageImage = typeof SparkMessageImage.Type;

/**
 * A document on the host (currently PDF) that an agent's reply points at by its
 * full path. Loaded by position from `/threads/:threadId/messages/:messageId/files/:N`.
 */
export const SparkMessageFile = Schema.Struct({
  kind: Schema.Literals(["pdf"]),
  name: Schema.String,
});
export type SparkMessageFile = typeof SparkMessageFile.Type;

/**
 * A web address an agent's reply points at. Spark asks the host for its preview
 * card by position at `/threads/:threadId/messages/:messageId/links/:N/preview`.
 */
export const SparkMessageLink = Schema.Struct({
  url: Schema.String,
  host: Schema.String,
  label: Schema.optional(Schema.String),
});
export type SparkMessageLink = typeof SparkMessageLink.Type;

/** Open Graph / HTML preview metadata for a referenced URL card. */
export const SparkLinkPreview = Schema.Struct({
  url: Schema.String,
  host: Schema.String,
  title: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  siteName: Schema.NullOr(Schema.String),
  hasImage: Schema.Boolean,
});
export type SparkLinkPreview = typeof SparkLinkPreview.Type;

export const SparkMessage = Schema.Struct({
  id: Schema.String,
  threadId: ThreadId,
  author: SparkAuthor,
  text: Schema.String,
  createdAt: IsoDateTime,
  streaming: Schema.Boolean,
  /**
   * A short, text-message version of a long agent update that was not a
   * reply to the person. Spark shows it in place of `text`, which stays one
   * tap away. Absent until the host has written it.
   */
  summary: Schema.optional(Schema.NullOr(Schema.String)),
  /** Photos and voice notes sent with the message, by name. Absent when none. */
  attachments: Schema.optional(Schema.Array(SparkMessageAttachment)),
  /** Pictures an agent's finished reply names, in order. Absent when none. */
  images: Schema.optional(Schema.Array(SparkMessageImage)),
  /** Documents (such as PDFs) an agent's finished reply names, in order. Absent when none. */
  files: Schema.optional(Schema.Array(SparkMessageFile)),
  /** Web URLs an agent's finished reply references, in order. Absent when none. */
  links: Schema.optional(Schema.Array(SparkMessageLink)),
  /** An agent's reply to one of the person's messages: which, and its start. */
  replyTo: Schema.optional(Schema.Struct({ messageId: Schema.String, excerpt: Schema.String })),
});
export type SparkMessage = typeof SparkMessage.Type;

export const SparkQuestion = Schema.Struct({
  id: Schema.String,
  header: Schema.String,
  question: Schema.String,
  options: Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.String })),
  multiSelect: Schema.Boolean,
});

/**
 * Agent mode's countdown on a question: the host answers it with the
 * recommended choice when `remainingMs` runs out, counted from when the phone
 * received it. Paused while `held` (someone is on the question).
 */
export const SparkAutoAnswer = Schema.Struct({
  remainingMs: Schema.Number,
  held: Schema.Boolean,
  /** By the host's clock; null while held. */
  answerAt: Schema.NullOr(IsoDateTime),
});
export type SparkAutoAnswer = typeof SparkAutoAnswer.Type;

/** One proposed contact field for Spark's privacy-blurred contact approval card. */
export const SparkContactChangeField = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  value: Schema.String,
  previousValue: Schema.optional(Schema.NullOr(Schema.String)),
  /** True for personal details besides Name (blurred until explicitly revealed). */
  sensitive: Schema.Boolean,
});
export type SparkContactChangeField = typeof SparkContactChangeField.Type;

/** Structured contact add/update recommendation mirrored to Spark securely. */
export const SparkContactChange = Schema.Struct({
  action: Schema.Literals(["add", "update"]),
  displayName: Schema.String,
  reason: Schema.String,
  fields: Schema.Array(SparkContactChangeField),
});
export type SparkContactChange = typeof SparkContactChange.Type;

/** Something the agent is waiting on the person for. */
export const SparkPending = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("question"),
    requestId: Schema.String,
    questions: Schema.Array(SparkQuestion),
    createdAt: IsoDateTime,
    /** Present while Agent mode is counting down to answer it. */
    autoAnswer: Schema.optional(Schema.NullOr(SparkAutoAnswer)),
    /** Present when this request is an agent contact add/update recommendation. */
    contactChange: Schema.optional(Schema.NullOr(SparkContactChange)),
  }),
  Schema.Struct({
    kind: Schema.Literal("approval"),
    requestId: Schema.String,
    summary: Schema.String,
    detail: Schema.NullOr(Schema.String),
    createdAt: IsoDateTime,
  }),
]);
export type SparkPending = typeof SparkPending.Type;

/** Replies counted toward an agent's unread badge; past this it reads "99+". */
export const SPARK_RECENT_REPLY_LIMIT = 99;

export const SparkAgent = Schema.Struct({
  vmAgentId: VmAgentId,
  name: Schema.String,
  handle: Schema.String,
  purpose: Schema.String,
  threadId: ThreadId,
  avatarColor: Schema.NullOr(Schema.Number),
  status: SparkAgentStatus,
  /** What the agent is doing right now, in a few words, while it works. */
  activity: Schema.NullOr(Schema.String),
  lastMessage: Schema.NullOr(SparkMessage),
  /**
   * When the agent's latest finished replies were written, newest first, at
   * most `SPARK_RECENT_REPLY_LIMIT`. The phone keeps when you last read each
   * chat, so it counts the ones after that as waiting for review. Missing from
   * older hosts.
   */
  recentReplyTimes: Schema.optional(Schema.Array(IsoDateTime)),
  /** Whether a call can be placed: the host has the voice key this agent needs. */
  callable: Schema.Boolean,
});
export type SparkAgent = typeof SparkAgent.Type;

export const SparkHome = Schema.Struct({
  environmentId: Schema.String,
  label: Schema.String,
  agents: Schema.Array(SparkAgent),
  /** Newest `#team` entry, for the channel list's preview. */
  latestTeamEntryAt: Schema.NullOr(IsoDateTime),
  /** Newest message one chat sent another, for `#team`'s unread mark (your posts don't count). */
  latestTeamChatterAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  calls: Schema.Array(AgentCall),
  serverTime: IsoDateTime,
});
export type SparkHome = typeof SparkHome.Type;

export const SparkThreadPage = Schema.Struct({
  threadId: ThreadId,
  /** Oldest first. */
  messages: Schema.Array(SparkMessage),
  /** Pass as `before` for the page above; null at the start of the chat. */
  olderCursor: Schema.NullOr(Schema.String),
  status: SparkAgentStatus,
  activity: Schema.NullOr(Schema.String),
  pending: Schema.Array(SparkPending),
});
export type SparkThreadPage = typeof SparkThreadPage.Type;

/**
 * One `#team` entry: something said to agents' chats, either a post the person
 * made in `#team` (or a ping from a direct channel) or a message one chat sent
 * another, with the reply each recipient gave.
 */
export const SparkTeamEntry = Schema.Struct({
  id: Schema.String,
  createdAt: IsoDateTime,
  from: SparkAuthor,
  text: Schema.String,
  recipients: Schema.Array(
    Schema.Struct({
      to: SparkAuthor,
      messageId: Schema.String,
      reply: Schema.NullOr(SparkMessage),
    }),
  ),
});
export type SparkTeamEntry = typeof SparkTeamEntry.Type;

export const SparkTeamPage = Schema.Struct({
  /** Oldest first. */
  entries: Schema.Array(SparkTeamEntry),
  olderCursor: Schema.NullOr(Schema.String),
});
export type SparkTeamPage = typeof SparkTeamPage.Type;

/**
 * An id the phone picks for a message, so sending it again after a lost
 * response delivers it once. It becomes the message's id in the chat.
 */
export const SparkClientMessageId = Schema.String.check(Schema.isPattern(/^[0-9A-Za-z-]{16,64}$/));

/** Photos a message can carry from the phone. */
export const SPARK_MAX_ATTACHMENTS = 4;

export const SparkSendInput = Schema.Struct({
  /** May be empty when the message carries photos. */
  text: Schema.String.check(Schema.isMaxLength(20_000)),
  /** Photos, already shrunk on the phone to fit the image limit. */
  attachments: Schema.optional(
    Schema.Array(UploadChatImageAttachment).check(Schema.isMaxLength(SPARK_MAX_ATTACHMENTS)),
  ),
  /** Agents to ping: each also gets the message in its own chat. */
  mentions: Schema.optional(Schema.Array(VmAgentId)),
  clientId: Schema.optional(SparkClientMessageId),
});
export type SparkSendInput = typeof SparkSendInput.Type;

export const SparkTeamPostInput = Schema.Struct({
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
  mentions: Schema.Array(VmAgentId).check(Schema.isMinLength(1)),
  clientId: Schema.optional(SparkClientMessageId),
});
export type SparkTeamPostInput = typeof SparkTeamPostInput.Type;

export const SparkSendResult = Schema.Struct({
  /** One per chat the message went to. */
  delivered: Schema.Array(Schema.Struct({ threadId: ThreadId, messageId: Schema.String })),
});
export type SparkSendResult = typeof SparkSendResult.Type;

export const SparkRespondInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("question"),
    requestId: TrimmedNonEmptyString,
    answers: Schema.Record(
      Schema.String,
      Schema.Union([Schema.String, Schema.Array(Schema.String)]),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("approval"),
    requestId: TrimmedNonEmptyString,
    decision: Schema.Literals(["accept", "decline"]),
  }),
]);
export type SparkRespondInput = typeof SparkRespondInput.Type;

export const SparkNotificationPreferences = Schema.Struct({
  /** An agent finished replying to something you sent. */
  replies: Schema.Boolean,
  /** Questions, approvals and agents' own notifications. */
  requests: Schema.Boolean,
  /** Agents ringing you. */
  calls: Schema.Boolean,
  /** Agents whose replies never notify. */
  mutedAgents: Schema.Array(VmAgentId),
});
export type SparkNotificationPreferences = typeof SparkNotificationPreferences.Type;

export const SparkDeviceRegisterInput = Schema.Struct({
  /** The APNs device token, hex. */
  token: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32,400}$/)),
  apnsEnvironment: Schema.Literals(["sandbox", "production"]),
  bundleId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  preferences: SparkNotificationPreferences,
});
export type SparkDeviceRegisterInput = typeof SparkDeviceRegisterInput.Type;

export const SparkDevice = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  bundleId: Schema.String,
  apnsEnvironment: Schema.Literals(["sandbox", "production"]),
  createdAt: IsoDateTime,
  lastSeenAt: IsoDateTime,
  /** `ready` once a push reached it; `rejected` when Apple refused its token. */
  pushState: Schema.Literals(["pending", "ready", "rejected", "unconfigured"]),
  preferences: SparkNotificationPreferences,
});
export type SparkDevice = typeof SparkDevice.Type;

export const SparkDeviceRegisterResult = Schema.Struct({
  device: SparkDevice,
  /** Whether the host can send push notifications to Spark. */
  pushConfigured: Schema.Boolean,
});

/** A browser session for the call page Spark shows in a web view. */
export const SparkWebSession = Schema.Struct({
  cookieName: Schema.String,
  cookieValue: Schema.String,
  expiresAt: IsoDateTime,
});
export type SparkWebSession = typeof SparkWebSession.Type;

/**
 * One line of the `/stream` NDJSON feed (blank lines are keep-alives). After
 * `hello`, a client refetches what it shows: events missed while it was away
 * are not replayed.
 *
 * - `message`: with `mode: "append"` the text is the next piece of a reply
 *   being written; with `"replace"` it is the whole message.
 * - `agent`: an agent's status, activity or latest message changed.
 * - `team`: `#team` changed; refetch its newest page if it is on screen.
 * - `calls`: every open call, as the host has them.
 */
export const SparkStreamEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("hello"), serverTime: IsoDateTime }),
  Schema.Struct({
    type: Schema.Literal("message"),
    mode: Schema.Literals(["append", "replace"]),
    message: SparkMessage,
  }),
  Schema.Struct({ type: Schema.Literal("agent"), agent: SparkAgent }),
  Schema.Struct({ type: Schema.Literal("team") }),
  Schema.Struct({ type: Schema.Literal("calls"), calls: Schema.Array(AgentCall) }),
  /** Something waiting on the person changed somewhere: refetch `/inbox` (and an open chat). */
  Schema.Struct({ type: Schema.Literal("inbox") }),
]);
export type SparkStreamEvent = typeof SparkStreamEvent.Type;

/**
 * One thing waiting on the person anywhere on the host: a question, a
 * provider approval, or an action approval card, from an agent's chat or any
 * other chat. Answer it with `POST /threads/:threadId/respond`.
 */
export const SparkInboxItem = Schema.Struct({
  threadId: ThreadId,
  kind: Schema.Literals(["question", "approval", "actionApproval", "contactChange"]),
  chatTitle: Schema.String,
  projectTitle: Schema.NullOr(Schema.String),
  /** The custom agent whose chat this is; null for an ordinary chat. */
  agent: Schema.NullOr(
    Schema.Struct({
      vmAgentId: Schema.NullOr(VmAgentId),
      name: Schema.String,
      avatarColor: Schema.NullOr(Schema.Number),
    }),
  ),
  pending: SparkPending,
});
export type SparkInboxItem = typeof SparkInboxItem.Type;

/** `GET /inbox`: everything waiting on the person, oldest first. */
export const SparkInbox = Schema.Struct({
  items: Schema.Array(SparkInboxItem),
  serverTime: IsoDateTime,
});
export type SparkInbox = typeof SparkInbox.Type;

/**
 * `POST /threads/:threadId/hold`: the person is touching a question card, so
 * Agent mode's countdown waits. Repeat every few seconds while they are on
 * it; `held: false` lets go.
 */
export const SparkHoldInput = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  holderId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  held: Schema.Boolean,
});
export type SparkHoldInput = typeof SparkHoldInput.Type;

// ---------------------------------------------------------------------------
// Host settings (Settings → Spark, over the WebSocket RPC)
// ---------------------------------------------------------------------------

export const SparkStatus = Schema.Struct({
  /** Retained as null for mixed-version clients; Spark push notifications are not configured via host keys. */
  apns: Schema.NullOr(Schema.Struct({ teamId: Schema.String, keyId: Schema.String })),
  devices: Schema.Array(SparkDevice),
  /** Whether Spark has taken over the note-to-self chat in Settings → Messages (Mac). */
  takesOverNoteToSelf: Schema.Boolean,
});
export type SparkStatus = typeof SparkStatus.Type;

export const SparkDeviceRemoveInput = Schema.Struct({ id: Schema.String });

/** Shortest and longest a Spark summary may be asked to be, in characters. */
export const SPARK_SUMMARY_MIN_CHARS = 60;
export const SPARK_SUMMARY_MAX_CHARS = 280;
export const DEFAULT_SPARK_SUMMARY_CHARS = 120;
export const SparkSummaryChars = Schema.Int.check(
  Schema.isBetween({ minimum: SPARK_SUMMARY_MIN_CHARS, maximum: SPARK_SUMMARY_MAX_CHARS }),
);

/** Whether long agent updates are summarized for Spark, and how short. */
export const SparkSummarySettings = Schema.Struct({
  enabled: Schema.Boolean,
  maxChars: SparkSummaryChars,
});
export type SparkSummarySettings = typeof SparkSummarySettings.Type;

export const SparkSummarySettingsPatch = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  maxChars: Schema.optional(SparkSummaryChars),
});

export class SparkError extends Schema.TaggedErrorClass<SparkError>()("SparkError", {
  message: Schema.String,
}) {}
