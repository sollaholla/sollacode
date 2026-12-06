import {
  VmAgentMessagesContact,
  VmAgentMessagesError,
  VmAgentNotFoundError,
  type ContactsChangeApprovalMode,
  type MessagesConversationsResult,
  type MessagesOverview,
  type MessagesPrivacyPane,
  type MessagesRemoteAgentSetInput,
  type VmAgentId,
  type VmAgentMessagesSetInput,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { MessagesChat } from "../MessagesHost.ts";
import {
  contactHandleKeys,
  isNoteToSelfChat,
  type ContactHandleAliases,
  type GroupChatParticipant,
} from "../messagesLogic.ts";

export interface AgentTextLine {
  readonly from: string;
  readonly sentAt: string;
  readonly text: string;
}

export interface AgentChatSummary {
  readonly chatId: string;
  readonly label: string;
  readonly isGroup: boolean;
  readonly mode: "reply" | "listen";
  readonly service: string | null;
  readonly lastAt: string | null;
  readonly participants: ReadonlyArray<GroupChatParticipant>;
}

export interface AgentTextExcerpt {
  readonly chat: string;
  readonly lines: ReadonlyArray<AgentTextLine & { readonly match: boolean }>;
}

export interface AgentTextSearchResult {
  readonly excerpts: ReadonlyArray<AgentTextExcerpt>;
  /** How many texts were looked through. */
  readonly scanned: number;
  /** The range held more texts than one search reads; narrow the dates. */
  readonly truncated: boolean;
}

export interface SentText {
  readonly to: string;
  /** Files Messages reported sent. */
  readonly filesSent: number;
  /** Files still uploading when the send returned. */
  readonly filesSending: number;
  /** The other Mac will send this text once it pulls its queue. */
  readonly queued?: boolean;
  /** Participant handles in a group chat that aren't saved in Contacts yet. */
  readonly unknownParticipants?: ReadonlyArray<string>;
}

/** Where an agent's files may come from and where their copies go. */
export interface AgentMessagesFiles {
  /** The folders this agent may text files from. */
  readonly roots: (
    agentThreadId: string | null,
  ) => Promise<ReadonlyArray<string>> | ReadonlyArray<string>;
}

export interface AgentMessagesShape {
  /** What Settings › Messages (Mac) shows. */
  readonly overview: Effect.Effect<MessagesOverview>;
  /**
   * Connects Messages, checking both permissions (macOS shows its prompt to
   * control Messages the first time), or disconnects it. Nothing is read or
   * sent while it is disconnected.
   */
  readonly connect: (connected: boolean) => Effect.Effect<MessagesOverview, VmAgentMessagesError>;
  /** The rules every agent is given with each text. */
  readonly setRules: (rules: string) => Effect.Effect<MessagesOverview, VmAgentMessagesError>;
  /** The address the user texts to reach their agents; null clears it. */
  readonly setInbox: (
    address: string | null,
  ) => Effect.Effect<MessagesOverview, VmAgentMessagesError>;
  /** Sets how agent contact add/update recommendations are approved on this Mac. */
  readonly setContactsApprovalMode: (
    mode: ContactsChangeApprovalMode,
  ) => Effect.Effect<MessagesOverview, VmAgentMessagesError>;
  /** Current contact-change approval policy configured in Settings › Messages (Mac). */
  readonly contactsApprovalMode: Effect.Effect<ContactsChangeApprovalMode>;
  /** Clears the cached macOS Contacts names map after a contact is added or updated. */
  readonly invalidateContactNamesCache: Effect.Effect<void>;
  /** Lists every 1:1 and authorized group chat this agent may read or text. */
  readonly listChats: (
    vmAgentId: VmAgentId,
  ) => Effect.Effect<ReadonlyArray<AgentChatSummary>, VmAgentMessagesError>;
  readonly openPrivacySettings: (
    pane: MessagesPrivacyPane,
  ) => Effect.Effect<void, VmAgentMessagesError>;
  /** Recent one-to-one conversations and matching macOS Contacts, for picking people. */
  readonly conversations: (
    query?: string,
    refreshContacts?: boolean,
  ) => Effect.Effect<MessagesConversationsResult, VmAgentMessagesError>;
  /** Texts the note-to-self chat from an agent, so the user sees the loop work. */
  readonly sendTest: (
    vmAgentId: VmAgentId,
  ) => Effect.Effect<MessagesOverview, VmAgentNotFoundError | VmAgentMessagesError>;
  /** Authorizes an agent (or not) and sets the people it hears and texts. */
  readonly setAgent: (
    input: VmAgentMessagesSetInput,
  ) => Effect.Effect<MessagesOverview, VmAgentNotFoundError | VmAgentMessagesError>;
  readonly setRemoteAgent: (
    input: MessagesRemoteAgentSetInput,
  ) => Effect.Effect<MessagesOverview, VmAgentMessagesError>;
  /**
   * Texts `target` for the agent: "self" (the note-to-self chat), a chat id
   * the agent was given, or an authorized contact's handle. Anyone else is
   * refused.
   */
  readonly sendText: (input: {
    readonly vmAgentId: VmAgentId;
    readonly agentName: string;
    readonly target: string;
    /** May be empty when there are attachments. */
    readonly text: string;
    /**
     * Absolute paths of images or videos, each sent as its own bubble after
     * the text, from the agent's working folder or the temp folder.
     */
    readonly attachments?: ReadonlyArray<string>;
  }) => Effect.Effect<SentText, VmAgentMessagesError>;
  /**
   * Searches every chat the agent may read (the note-to-self chat and its
   * people, on every service), or one person's, across all of history or a
   * date range, returning each match with the texts around it.
   */
  readonly searchTexts: (input: {
    readonly vmAgentId: VmAgentId;
    readonly agentName: string;
    readonly query: string;
    readonly person: string | null;
    readonly since: string | null;
    readonly until: string | null;
    readonly limit: number;
    readonly context: number;
  }) => Effect.Effect<AgentTextSearchResult, VmAgentMessagesError>;
  /** The latest texts of one chat the agent is authorized for, oldest first. */
  readonly readTexts: (input: {
    readonly vmAgentId: VmAgentId;
    readonly agentName: string;
    readonly target: string;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<AgentTextLine>, VmAgentMessagesError>;
}

const ContactsJson = Schema.fromJsonString(Schema.Array(VmAgentMessagesContact));
export const decodeContacts = Schema.decodeUnknownOption(ContactsJson);
export const encodeContacts = Schema.encodeSync(ContactsJson);

export const CURSOR_KEY = "cursor";
export const CONNECTED_KEY = "connected";
export const RULES_KEY = "rules";
export const INBOX_KEY = "inbox";
export const CONTACTS_APPROVAL_MODE_KEY = "contacts-approval-mode";
export const BRIDGE_UPDATED_KEY = "bridge-updated-at";

export const parseContactsApprovalMode = (raw: string | null): ContactsChangeApprovalMode =>
  raw === "always-ask" || raw === "disabled" || raw === "full-access-auto"
    ? raw
    : "full-access-auto";

/** On first start there is no history to catch up on; later starts catch up this far at most. */
export const MAX_CATCH_UP_ROWS = 2_000;
export const READ_BATCH = 200;
export const OWN_ADDRESSES_TTL_MS = 10 * 60_000;
export const WAKE_DEBOUNCE = Duration.millis(40);
export const MAX_READ_LIMIT = 40;
/** One search reads at most this many texts; narrower dates reach further back. */
export const SEARCH_SCAN_LIMIT = 25_000;
export const MAX_SEARCH_EXCERPTS = 30;
export const MAX_SEARCH_CONTEXT = 15;
export const ACTIVITY_LIMIT = 20;
export const ACTIVITY_PREVIEW = 140;
export const MAX_CONVERSATIONS = 60;
export const TEST_TEXT = "Messages is connected. Text me here any time.";

export const SELF_TARGETS = new Set(["self", "me", "note-to-self", "user"]);

export const fail = (detail: string) => new VmAgentMessagesError({ detail });

/** Trims, drops blanks, and keeps the first handle for each person/unified contact. */
export const cleanContacts = (
  contacts: ReadonlyArray<VmAgentMessagesContact>,
  aliases?: ContactHandleAliases,
  ownAddresses?: ReadonlySet<string>,
): ReadonlyArray<VmAgentMessagesContact> => {
  const seen = new Set<string>();
  const cleaned: Array<VmAgentMessagesContact> = [];
  for (const contact of contacts) {
    const handle = contact.handle.trim();
    if (handle.length === 0) continue;
    const keys = contactHandleKeys(handle, aliases, ownAddresses);
    if ([...keys].some((key) => seen.has(key))) continue;
    for (const key of keys) seen.add(key);
    const name = contact.name?.trim() ?? "";
    const instructions = contact.instructions?.trim() ?? "";
    cleaned.push({
      handle,
      name: name.length > 0 ? name : null,
      mode: contact.mode,
      ...(contact.allowGroupChats === true ? { allowGroupChats: true } : {}),
      instructions: instructions.length > 0 ? instructions : null,
    });
  }
  return cleaned;
};

export const newestChat = (chats: ReadonlyArray<MessagesChat>, prefer?: string | null) =>
  chats.toSorted(
    (left, right) =>
      Number(right.service === prefer) - Number(left.service === prefer) ||
      right.lastDate - left.lastDate,
  )[0];

export const selfDestination = (
  chats: ReadonlyArray<MessagesChat>,
  addresses: ReadonlySet<string>,
  target?: string,
) => {
  // Sending to the Apple Account email produces one incoming notification
  // on the phone. The phone number can show the Mac's sent copy as well.
  const selfChats = chats.filter(
    (chat) => chat.service === "iMessage" && isNoteToSelfChat(chat, addresses),
  );
  const ownEmailChat = newestChat(selfChats.filter((chat) => chat.identifier?.includes("@")));
  if (ownEmailChat !== undefined) {
    return { chatGuid: ownEmailChat.guid, handle: ownEmailChat.identifier };
  }
  const ownEmail = [...addresses].find((address) => address.includes("@"));
  if (ownEmail !== undefined) return { chatGuid: null, handle: ownEmail };
  const chat = selfChats.find((entry) => entry.guid === target) ?? newestChat(selfChats);
  return chat === undefined ? null : { chatGuid: chat.guid, handle: null };
};

export const parseDate = (value: string | null, field: string) => {
  if (value === null || value.trim() === "") return Effect.succeed(null);
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms)
    ? Effect.succeed(ms)
    : Effect.fail(fail(`${field} isn't a date. Use a form like 2025-03-14 or 2025-03-14T18:00.`));
};
