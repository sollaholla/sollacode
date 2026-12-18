/**
 * Pure rules for the agent Messages bridge: reading rows of the macOS
 * Messages history (`~/Library/Messages/chat.db`), deciding which agent a new
 * text belongs to, and what the agent is told. Kept free of Effect and the
 * host so every rule is unit-testable with made-up handles.
 *
 * Shape of the history this relies on (macOS 14–26):
 * - `message` rows carry `is_from_me`, the sender `handle_id`, `date` in
 *   nanoseconds since 2001-01-01 (beyond a JavaScript number, so the query
 *   converts it), and the text either in `text` or, for many
 *   newer rows, only inside `attributedBody` (an NSAttributedString archive).
 * - `chat.style` 45 is a one-to-one chat, 43 a group. `chat.chat_identifier`
 *   is the other person's address, or the user's own for note-to-self.
 * - A note-to-self text lands as a sent row plus one or more received copies
 *   of it with the same timestamp (sometimes a copy arrives much later with
 *   its original date). Received copies are what the bridge listens to.
 */

import type { VmAgentMessagesSettings } from "@t3tools/contracts";
import {
  CHATLESS_ROW_GRACE_MS,
  GROUP_CHAT_STYLE,
  MAX_DELIVERY_AGE_MS,
  ONE_TO_ONE_CHAT_STYLE,
  agentSignature,
  attachmentNamesKey,
  buildContactHandleAliases,
  comparableText,
  contactHandleKeys,
  correlateGroupParticipants,
  correlateHandle,
  decodeAttributedBody,
  findContact,
  formatGroupChatLabel,
  formatSpeakerLabel,
  isNoteToSelfChat,
  normalizeHandle,
  noteToSelfReply,
  resolveGroupChatAuthorization,
  rowText,
  type ContactHandleAliases,
  type GroupChatParticipant,
  type InboundRoute,
  type MessagesRow,
  type MessagesSender,
} from "./messagesPrimitives.ts";
import {
  TEXT_BATCH_MAX_CHARS,
  TEXT_BATCH_MAX_TEXTS,
  TEXT_BATCH_MAX_WAIT_MS,
  TEXT_BATCH_QUIET_MS,
  TextBatcher,
  inboundBatchPrompt,
  inboundPrompt,
  type BatchedText,
  type PendingText,
  type TextBatch,
} from "./messagesPrompting.ts";
import {
  matchesTextSearch,
  parseTextSearch,
  searchTextExcerpts,
  type TextExcerpt,
  type TextLine,
  type TextSearchQuery,
} from "./messagesSearch.ts";

export {
  CHATLESS_ROW_GRACE_MS,
  GROUP_CHAT_STYLE,
  MAX_DELIVERY_AGE_MS,
  ONE_TO_ONE_CHAT_STYLE,
  TEXT_BATCH_MAX_CHARS,
  TEXT_BATCH_MAX_TEXTS,
  TEXT_BATCH_MAX_WAIT_MS,
  TEXT_BATCH_QUIET_MS,
  TextBatcher,
  agentSignature,
  attachmentNamesKey,
  buildContactHandleAliases,
  comparableText,
  contactHandleKeys,
  correlateGroupParticipants,
  correlateHandle,
  decodeAttributedBody,
  formatGroupChatLabel,
  formatSpeakerLabel,
  inboundBatchPrompt,
  inboundPrompt,
  isNoteToSelfChat,
  matchesTextSearch,
  normalizeHandle,
  noteToSelfReply,
  parseTextSearch,
  resolveGroupChatAuthorization,
  rowText,
  searchTextExcerpts,
  type BatchedText,
  type ContactHandleAliases,
  type GroupChatParticipant,
  type InboundRoute,
  type MessagesRow,
  type MessagesSender,
  type PendingText,
  type TextBatch,
  type TextExcerpt,
  type TextLine,
  type TextSearchQuery,
};

/**
 * Which agent, if any, hears a new row. Only the note-to-self chat (received
 * copies, over iMessage, whose sender cannot be spoofed the way an SMS
 * sender can) speaks as the user; a one-to-one text from an authorized
 * contact reaches the agent that authorized them. Everything else — group
 * chats, reactions, auto-replies, the user's own outgoing texts, strangers —
 * is ignored.
 */
/** An agent the user can text, for picking one by name. */
export interface AgentAddressee {
  readonly vmAgentId: VmAgentMessagesSettings["vmAgentId"];
  readonly name: string;
  readonly handle: string;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Which of the agents that text with the user a text is for: one whose name
 * or @handle starts it ("Errand Runner, book a table", "@errand-runner book…"),
 * with the name taken off; otherwise the first of them. Longer names are
 * tried first, so "Inbox Helper Pro" wins over "Inbox Helper".
 */
/** Matches only when the text explicitly starts with an agent's name or @handle. */
export const pickExplicitAddressee = (
  text: string,
  agents: ReadonlyArray<AgentAddressee>,
): { readonly agent: AgentAddressee; readonly text: string } | null => {
  if (agents.length === 0) return null;
  const candidates = agents
    .flatMap((agent) => [
      { agent, label: agent.name },
      { agent, label: `@${agent.handle}` },
    ])
    .toSorted((left, right) => right.label.length - left.label.length);
  for (const { agent, label } of candidates) {
    const match = new RegExp(
      `^\\s*${escapeRegExp(label)}(?=$|[\\s,:;.!?—-])[\\s,:;.!?—-]*`,
      "i",
    ).exec(text);
    if (match) return { agent, text: text.slice(match[0].length).trim() || text.trim() };
  }
  return null;
};

export const pickAddressee = (
  text: string,
  agents: ReadonlyArray<AgentAddressee>,
): { readonly agent: AgentAddressee; readonly text: string } | null => {
  if (agents.length === 0) return null;
  return pickExplicitAddressee(text, agents) ?? { agent: agents[0]!, text };
};

export const routeInboundRow = (
  row: MessagesRow,
  context: {
    readonly settings: ReadonlyArray<VmAgentMessagesSettings>;
    readonly ownAddresses: ReadonlySet<string>;
    readonly nowMs: number;
    /** The agents' inbox address, when the user set one. */
    readonly inboxAddress?: string | null;
    /** Names of the agents that text with the user, in creation order. */
    readonly addressees?: ReadonlyArray<AgentAddressee>;
    /** Names from macOS Contacts keyed by `normalizeHandle`, for group-chat speaker correlation. */
    readonly contactNames?: ReadonlyMap<string, string>;
    /** Unified macOS Contact handle groups keyed by `normalizeHandle`. */
    readonly contactHandleAliases?: ContactHandleAliases;
  },
): InboundRoute => {
  if (row.chatGuid === null) return { kind: "ignore", reason: "no-chat" };
  if (row.itemType !== 0 || row.associatedMessageType !== 0) {
    return { kind: "ignore", reason: "not-a-text" };
  }
  if (row.isAutoReply) return { kind: "ignore", reason: "auto-reply" };
  const sentAtMs = row.sentAtMs;
  if (context.nowMs - sentAtMs > MAX_DELIVERY_AGE_MS) return { kind: "ignore", reason: "stale" };
  const text = rowText(row);
  if (text.length === 0 && row.attachments.length === 0) {
    return { kind: "ignore", reason: "empty" };
  }
  const enabled = context.settings.filter((settings) => settings.enabled);
  const service = row.service ?? "iMessage";
  const ownAddresses = new Set(context.ownAddresses);
  if (row.ownAddress !== null) ownAddresses.add(normalizeHandle(row.ownAddress));

  if (row.chatStyle === GROUP_CHAT_STYLE) {
    const rawParticipants = [
      ...(row.chatParticipants ?? []),
      ...(row.sender !== null && !row.isFromMe ? [row.sender] : []),
    ];
    if (rawParticipants.length === 0)
      return { kind: "ignore", reason: "group-chat-no-participants" };
    if (row.isFromMe) {
      // In an authorized group chat, the user can address an agent directly by
      // starting their message with the agent's name or @handle; ordinary user
      // messages in the group are ignored so they don't trigger unsolicited turns.
      const enabledAddressees = (context.addressees ?? []).filter((agent) =>
        enabled.some((settings) => settings.vmAgentId === agent.vmAgentId),
      );
      const addressed = pickExplicitAddressee(text, enabledAddressees);
      if (addressed === null) return { kind: "ignore", reason: "from-me" };
      const targetSettings = enabled.find(
        (settings) => settings.vmAgentId === addressed.agent.vmAgentId,
      );
      if (targetSettings === undefined) return { kind: "ignore", reason: "not-authorized" };
      const auth = resolveGroupChatAuthorization(
        targetSettings,
        rawParticipants,
        ownAddresses,
        context.contactHandleAliases,
      );
      if (auth === null) return { kind: "ignore", reason: "group-chat-not-authorized" };
      const participants = correlateGroupParticipants(
        rawParticipants,
        targetSettings.contacts,
        ownAddresses,
        context.contactNames,
        context.contactHandleAliases,
      );
      const instructions = auth.matchedContacts
        .filter((contact) => (contact.instructions?.trim().length ?? 0) > 0)
        .map((contact) => ({
          name: contact.name?.trim() || contact.handle,
          text: contact.instructions!.trim(),
        }));
      return {
        kind: "deliver",
        vmAgentId: targetSettings.vmAgentId,
        chatGuid: row.chatGuid,
        from: {
          kind: "group",
          chatName: row.chatName?.trim() || null,
          senderIsUser: true,
          senderHandle: null,
          senderName: "the user",
          senderKnown: true,
          senderAuthorized: true,
          mode: auth.mode,
          participants,
          instructions,
        },
        text: addressed.text,
        service,
        attachments: row.attachments,
        sentAtMs,
      };
    }
    const senderHandle = row.sender?.trim() || null;
    if (senderHandle === null) return { kind: "ignore", reason: "no-sender" };
    for (const settings of enabled) {
      const auth = resolveGroupChatAuthorization(
        settings,
        rawParticipants,
        ownAddresses,
        context.contactHandleAliases,
      );
      if (auth === null) continue;
      const participants = correlateGroupParticipants(
        rawParticipants,
        settings.contacts,
        ownAddresses,
        context.contactNames,
        context.contactHandleAliases,
      );
      const speaker = correlateHandle(
        senderHandle,
        settings.contacts,
        context.contactNames,
        context.contactHandleAliases,
        ownAddresses,
      );
      const instructions = auth.matchedContacts
        .filter((contact) => (contact.instructions?.trim().length ?? 0) > 0)
        .map((contact) => ({
          name: contact.name?.trim() || contact.handle,
          text: contact.instructions!.trim(),
        }));
      return {
        kind: "deliver",
        vmAgentId: settings.vmAgentId,
        chatGuid: row.chatGuid,
        from: {
          kind: "group",
          chatName: row.chatName?.trim() || null,
          senderIsUser: false,
          senderHandle: speaker.handle,
          senderName: speaker.name,
          senderKnown: speaker.known,
          senderAuthorized: speaker.authorized,
          mode: auth.mode,
          participants,
          instructions,
        },
        text,
        service,
        attachments: row.attachments,
        sentAtMs,
      };
    }
    return { kind: "ignore", reason: "group-chat" };
  }

  if (row.chatStyle !== ONE_TO_ONE_CHAT_STYLE) return { kind: "ignore", reason: "group-chat" };
  // The agents that text with the user, in the order names are matched.
  const talking = enabled.filter((settings) => settings.noteToSelf);
  const addressees = (context.addressees ?? []).filter((agent) =>
    talking.some((settings) => settings.vmAgentId === agent.vmAgentId),
  );
  const toUser = (channel: "note-to-self" | "inbox"): InboundRoute => {
    if (talking.length === 0) return { kind: "ignore", reason: "no-self-agent" };
    const picked = pickAddressee(text, addressees);
    return {
      kind: "deliver",
      vmAgentId: picked?.agent.vmAgentId ?? talking[0]!.vmAgentId,
      chatGuid: row.chatGuid!,
      from: { kind: "self", channel },
      text: picked?.text ?? text,
      service,
      attachments: row.attachments,
      sentAtMs,
    };
  };
  if (isNoteToSelfChat({ style: row.chatStyle, identifier: row.chatIdentifier }, ownAddresses)) {
    // The user's own sent row is heard too: when the Mac gets no received copy
    // (it often doesn't), it is the only trace of the text. A copy that does
    // arrive has the same second and text, and the bridge delivers it once.
    if (service !== "iMessage") return { kind: "ignore", reason: "self-not-imessage" };
    // An agent's own signed reply coming back, even after a restart.
    if (
      text.startsWith("[Solla · ") ||
      (context.addressees ?? []).some((agent) => text.startsWith(agentSignature(agent.name)))
    ) {
      return { kind: "ignore", reason: "agent-echo" };
    }
    return toUser("note-to-self");
  }
  // The agents' inbox: what the user sends it, from any of their devices, is
  // their own sent copy here. Replies from that address (a bridge, later)
  // are not the user.
  const inbox = context.inboxAddress?.trim() ?? "";
  if (
    inbox.length > 0 &&
    row.chatIdentifier !== null &&
    normalizeHandle(row.chatIdentifier) === normalizeHandle(inbox)
  ) {
    if (!row.isFromMe) return { kind: "ignore", reason: "inbox-reply" };
    if (service !== "iMessage") return { kind: "ignore", reason: "inbox-not-imessage" };
    return toUser("inbox");
  }
  if (row.isFromMe) return { kind: "ignore", reason: "from-me" };
  const sender = row.sender ?? row.chatIdentifier;
  if (sender === null) return { kind: "ignore", reason: "no-sender" };
  for (const settings of enabled) {
    const contact = findContact(
      settings.contacts,
      sender,
      context.contactHandleAliases,
      ownAddresses,
    );
    if (contact === undefined) continue;
    return {
      kind: "deliver",
      vmAgentId: settings.vmAgentId,
      chatGuid: row.chatGuid,
      from: {
        kind: "contact",
        handle: sender,
        name: contact.name?.trim() || null,
        mode: contact.mode,
        instructions: contact.instructions?.trim() || null,
      },
      text,
      service,
      attachments: row.attachments,
      sentAtMs,
    };
  }
  return { kind: "ignore", reason: "not-authorized" };
};

/**
 * Remembers what the bridge recently delivered and sent, so one text reaches
 * its agent once (a note-to-self text can land as several received copies)
 * and an agent never hears its own note-to-self reply come back.
 */
export class RecentTexts {
  private readonly delivered = new Map<string, number>();
  private readonly sent = new Map<string, number>();

  private readonly windowMs: number;

  constructor(windowMs: number = MAX_DELIVERY_AGE_MS * 2) {
    this.windowMs = windowMs;
  }

  private prune(nowMs: number): void {
    for (const map of [this.delivered, this.sent]) {
      for (const [key, at] of map) if (nowMs - at > this.windowMs) map.delete(key);
    }
  }

  /** Records a delivery; false when the same text in the same chat at the same second already went. */
  markDelivered(
    input: {
      chatGuid: string;
      text: string;
      sentAtMs: number;
      guid: string;
      attachments?: ReadonlyArray<string>;
    },
    nowMs: number,
  ): boolean {
    this.prune(nowMs);
    const byGuid = `guid:${input.guid}`;
    // Two photos sent together are two rows of the same second and no text.
    const byContent = `${input.chatGuid}\u0000${Math.floor(input.sentAtMs / 1000)}\u0000${comparableText(input.text)}\u0000${attachmentNamesKey(input.attachments ?? [])}`;
    if (this.delivered.has(byGuid) || this.delivered.has(byContent)) return false;
    this.delivered.set(byGuid, nowMs);
    this.delivered.set(byContent, nowMs);
    return true;
  }

  markSent(chatGuid: string, text: string, nowMs: number): void {
    this.prune(nowMs);
    this.sent.set(`${chatGuid}\u0000${comparableText(text)}`, nowMs);
  }

  isEcho(chatGuid: string, text: string, nowMs: number): boolean {
    this.prune(nowMs);
    return this.sent.has(`${chatGuid}\u0000${comparableText(text)}`);
  }

  /**
   * Records a file an agent sent, by its staged name, which is its own: the
   * same name never comes from the user. Not keyed by chat, since a send may
   * go out without one.
   */
  markSentFile(name: string, nowMs: number): void {
    this.prune(nowMs);
    this.sent.set(`file\u0000${name}`, nowMs);
  }

  /** Whether every one of these attachment paths is a file an agent just sent. */
  areSentFiles(paths: ReadonlyArray<string>, nowMs: number): boolean {
    this.prune(nowMs);
    return (
      paths.length > 0 &&
      paths.every((path) => this.sent.has(`file\u0000${path.slice(path.lastIndexOf("/") + 1)}`))
    );
  }
}

/** A sliding-window counter per key: at most `limit` events in `windowMs`. */
export class RateLimiter {
  private readonly events = new Map<string, Array<number>>();

  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  /**
   * Records `count` events and returns true, or records none and returns
   * false when they would put the key over its limit.
   */
  take(key: string, nowMs: number, count: number = 1): boolean {
    const recent = (this.events.get(key) ?? []).filter((at) => nowMs - at < this.windowMs);
    if (recent.length + count > this.limit) {
      this.events.set(key, recent);
      return false;
    }
    for (let index = 0; index < count; index += 1) recent.push(nowMs);
    this.events.set(key, recent);
    return true;
  }
}

/** Texts delivered to an agent per chat: a runaway auto-responder stops here. */
export const INBOUND_LIMIT = { count: 20, windowMs: 5 * 60_000 } as const;
/** Texts an agent may send per chat. */
export const OUTBOUND_LIMIT = { count: 12, windowMs: 5 * 60_000 } as const;
export const MAX_OUTBOUND_TEXT_LENGTH = 4_000;
